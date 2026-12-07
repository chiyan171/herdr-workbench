import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import {
  BROWSER_BIN,
  isHtmlFile,
  shouldOpenLiveHtml,
  htmlBrowserTabKey,
  buildLiveHtmlArgv,
  parseFileTabKey,
  claimPendingHtmlTab,
  activeHtmlForTab,
  pruneFileTabs,
} from "./html-browser-core.mjs";

function randStr(n = 8) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789-_";
  let s = "";
  for (let i = 0; i < n; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

test("P11 [I6]: shouldOpenLiveHtml strictly enforces local-only, no-select, HTML-only, browser-available invariants", () => {
  const htmlExts = [".html", ".HTML", ".htm", ".HtM"];
  const otherExts = [".md", ".js", ".docx", ".xlsx", ".pdf", ".css", ".html.bak", ""];
  for (let i = 0; i < 80; i++) {
    const ext = htmlExts[i % htmlExts.length];
    const p = `/Users/test/${randStr()}/${randStr()}${ext}`;
    assert.equal(isHtmlFile(p), true);
    assert.equal(shouldOpenLiveHtml({ path: p, on: null, spaceMachine: null, select: null, hasBrowser: true }), true);
    assert.equal(shouldOpenLiveHtml({ path: p, on: "remote-a", spaceMachine: null, select: null, hasBrowser: true }), false);
    assert.equal(shouldOpenLiveHtml({ path: p, on: null, spaceMachine: "remote-b", select: null, hasBrowser: true }), false);
    assert.equal(shouldOpenLiveHtml({ path: p, on: null, spaceMachine: null, select: { line: 42, start: 0, end: 0 }, hasBrowser: true }), false);
    assert.equal(shouldOpenLiveHtml({ path: p, on: null, spaceMachine: null, select: null, hasBrowser: false }), false);
  }
  for (const ext of otherExts) {
    const p = `/Users/test/${randStr()}${ext}`;
    assert.equal(isHtmlFile(p), false);
    assert.equal(shouldOpenLiveHtml({ path: p, on: null, spaceMachine: null, select: null, hasBrowser: true }), false);
  }
});

test("P12 [I3/I7]: buildLiveHtmlArgv forces telemetry off, avoids PIXEL_* buildStamp drift, and avoids shell interpolation", () => {
  const trickyPaths = [
    "/tmp/demo-workspace/outputs/report.html",
    "/tmp/a b; rm -rf /; $(whoami).html",
    "/tmp/single'quote\"double.htm",
  ];
  for (const p of trickyPaths) {
    const argv = buildLiveHtmlArgv(p);
    assert.equal(argv[0], "/usr/bin/env");
    assert.equal(argv[1], "TERMINAL_BROWSER_NO_TELEMETRY=1");
    assert.equal(argv[2], BROWSER_BIN);
    assert.equal(argv[3], "open");
    assert.equal(argv[4], p);
    // Invariant I3: ZERO varying PIXEL_* env vars so terminal-browser daemon buildStamp() stays warm (60ms open)
    assert.equal(argv.some((a) => a.startsWith("PIXEL_")), false);
  }
});

test("P13 [I4]: claimPendingHtmlTab deterministically binds new tab ID across 200 randomized tab lists", () => {
  for (let i = 0; i < 200; i++) {
    const beforeIds = Array.from({ length: 1 + (i % 6) }, () => `tb_${randStr(8)}`);
    const newId = `tb_new_${randStr(8)}`;
    const name = `doc-${i}.html`;
    const sp = {
      id: `sp_${i}`,
      tabs: [
        ...beforeIds.map((id, idx) => ({ id, name: idx === 0 ? name : `tab-${idx}` })),
        { id: newId, name },
      ],
    };
    const key = htmlBrowserTabKey(sp.id, `/tmp/${name}`);
    assert.equal(key.includes("\0"), false);

    // Valid claim picks newId (never an ID from beforeIds, even if name collides!)
    const claimed = claimPendingHtmlTab({ space: sp.id, key, name, before: beforeIds, at: 1000 }, sp, 1050);
    assert.deepEqual(claimed, { key, tabId: newId });

    // Expired claim (>10s) returns null
    assert.equal(claimPendingHtmlTab({ space: sp.id, key, name, before: beforeIds, at: 1000 }, sp, 12000), null);

    // Wrong space returns null
    assert.equal(claimPendingHtmlTab({ space: "other_space", key, name, before: beforeIds, at: 1000 }, sp, 1050), null);
  }
});

test("P14 [I5]: activeHtmlForTab and pruneFileTabs accurately resolve local/remote HTML tabs and drop closed tabs", () => {
  const cjkPath = "/tmp/demo-workspace/outputs/中文 报告:v2.html";
  const remotePath = "/home/user/report.htm";
  const mdPath = "/tmp/demo-workspace/README.md";
  const fileTabs = {
    [htmlBrowserTabKey("sp1", cjkPath)]: "t_live",
    ["sp1\nfile-editor\n\n" + cjkPath]: "t_edit_local",
    ["sp2\nfile-editor\nremote-a\n" + remotePath]: "t_edit_remote",
    ["sp1\nfile-editor\n\n" + mdPath]: "t_md",
    ["sp1\ndocview\n\n/tmp/a.docx"]: "t_docx",
  };

  assert.deepEqual(activeHtmlForTab(fileTabs, "t_live"), { path: cjkPath, on: null, mode: "html-browser" });
  assert.deepEqual(activeHtmlForTab(fileTabs, "t_edit_local"), { path: cjkPath, on: null, mode: "file-editor" });
  assert.deepEqual(activeHtmlForTab(fileTabs, "t_edit_remote"), { path: remotePath, on: "remote-a", mode: "file-editor" });
  assert.equal(activeHtmlForTab(fileTabs, "t_md"), null);
  assert.equal(activeHtmlForTab(fileTabs, "t_docx"), null);
  assert.equal(activeHtmlForTab(fileTabs, "t_unknown"), null);

  assert.equal(parseFileTabKey("invalid-key"), null);

  const pruned = pruneFileTabs(fileTabs, new Set(["t_live", "t_edit_remote"]));
  assert.deepEqual(Object.values(pruned).sort(), ["t_edit_remote", "t_live"]);
});

test("P15 [I1/I2/I7]: terminal-browser persistent config pins inline+patched+tiles+60fps and disables telemetry/updates", () => {
  if (!fs.existsSync(BROWSER_BIN)) return;
  const out = execFileSync(BROWSER_BIN, ["config", "list"], {
    encoding: "utf8",
    env: { ...process.env, TERMINAL_BROWSER_NO_TELEMETRY: "1" },
  });
  const cfg = Object.fromEntries(out.trim().split("\n").map((l) => l.split("=")));
  assert.equal(cfg["render.transport"], "inline");
  assert.equal(cfg["render.presenter"], "patched");
  assert.equal(cfg["render.tiles"], "on");
  assert.equal(cfg["render.fps"], "60");
  assert.equal(cfg["updates.check"], "off");
  assert.equal(cfg["agent.glow"], "off");
  assert.equal(cfg["telemetry.usage"], "off");
  assert.equal(cfg["telemetry.crashReports"], "off");
});
