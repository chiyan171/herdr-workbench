// Git-history-derived adversarial property & fuzz tests (05e30e7..eab1efa).
// Distills recurring failure modes across all 44 commits into explicit system invariants
// and hammers them with deterministic seeded PRNG edge cases.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveLogicalWidth, shouldNotifySizeChange } from "../overlay/mods/git-panel/git-state.js";
import {
  buildForgeEnvPairs,
  extractForgeImportSources,
  filterForgeItems,
  parseRemoteUrl,
} from "../overlay/mods/git-panel/forge-core.js";
import { resolveRevealInFinderCommand, revealInFinderLabel } from "../overlay/mods/editor-links/link-router.js";
import { normalizeTargetUrl, parseAgentTerminals } from "../overlay/mods/browser-annotator/annotator-core.js";
import { colIndex, columnName, resolveZipPath } from "../overlay/mods/docview/ooxml.mjs";
import { extractVariables, renderPromptTemplate } from "../overlay/mods/prompt-manager/core.js";
import { computeNextRuns, parseCronField } from "../overlay/mods/scheduler/schedule-engine.js";
import { HC_CALLER_ENV_KEYS, sanitizeHcEnv } from "../overlay/mods/session-manager/session-ops.mjs";
import {
  buildInPlaceReconnectCommand,
  buildSpaceOriginLookup,
  buildSpacePickerItems,
  canReconnectLiveTerminal,
  captureLiveSessionOrigins,
  pickDefaultTargetSpaceId,
  reconcileLiveTerminals,
  recordSessionOrigin,
  resolveSessionOriginView,
  sessionItemKey,
} from "../overlay/mods/session-manager/core.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// HI-1 [I-WIDTH-FINITE-POSITIVE]: Frame-1 width resolution & size-change suppression never produce 0/NaN/Infinity (seed=0x28faa651)
test("HI-1 [I-WIDTH-FINITE-POSITIVE]: resolveLogicalWidth & shouldNotifySizeChange reject non-finite zoom/sizes across 500 fuzz rounds", () => {
  const SEED = 0x28faa651;
  const rng = makeRng(SEED);
  const weirdNums = [NaN, Infinity, -Infinity, -0, 0, -1, -500, null, undefined, "bad", 0.5, 0.8, 1, 1.25, 2, 320, 1280, 2560];
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  // Explicit adversarial counterexample probes (zoom=Infinity, width=Infinity)
  const wInfZoom = resolveLogicalWidth({ measuredPx: 1000, zoom: Infinity, isStandalone: true, cachedWide: 1200 });
  assert.ok(Number.isFinite(wInfZoom) && wInfZoom > 0, `zoom=Infinity must fall back to zoom=1, got ${wInfZoom}`);
  assert.equal(wInfZoom, 1000);
  assert.equal(shouldNotifySizeChange(1280, 800, { width: Infinity, height: 800 }, 1), false, "non-finite nextSize.width must never trigger redraw");
  assert.equal(shouldNotifySizeChange(1280, 800, { width: 1280, height: 800 }, Infinity), false, "zoom=Infinity must fall back to zoom=1 and suppress identical 1280x800 redraw");
  assert.equal(shouldNotifySizeChange(1280, 800, { width: 1280, height: Infinity }, 1), false, "non-finite height must never trigger bogus height redraw");

  for (let i = 0; i < 500; i++) {
    const measuredPx = pick(weirdNums);
    const zoom = pick(weirdNums);
    const cachedWide = pick(weirdNums);
    const isStandalone = rng() < 0.5;
    const resolved = resolveLogicalWidth({ measuredPx, zoom, isStandalone, cachedWide });
    assert.ok(Number.isFinite(resolved) && resolved > 0, `round ${i} (seed=${SEED}): resolved width must be finite > 0, got ${resolved}`);

    const prevW = pick(weirdNums);
    const prevH = pick(weirdNums);
    const nextSize = rng() < 0.1 ? null : { width: pick(weirdNums), height: pick(weirdNums) };
    const notify = shouldNotifySizeChange(prevW, prevH, nextSize, zoom);
    assert.equal(typeof notify, "boolean");
    if (!nextSize || !Number.isFinite(nextSize.width) || nextSize.width <= 0) {
      assert.equal(notify, false, `round ${i}: invalid nextSize.width=${nextSize?.width} must not notify`);
    }
    if (Number.isFinite(prevW) && prevW > 0 && Number.isFinite(prevH) && prevH > 0 && Number.isFinite(zoom) && zoom > 0) {
      const subPxW = (prevW + (rng() * 1.8 - 0.9)) * zoom;
      const subPxH = (prevH + (rng() * 1.8 - 0.9)) * zoom;
      assert.equal(
        shouldNotifySizeChange(prevW, prevH, { width: subPxW, height: subPxH }, zoom),
        false,
        `round ${i}: sub-1px jitter must stay suppressed`,
      );
    }
  }
});

// HI-2 [I-LRU-PLAN-NO-THRASH]: 12-entry LRU plan caches across 4 mods survive filter/tab switches and refresh recency (seed=0x28faa652)
test("HI-2 [I-LRU-PLAN-NO-THRASH]: all 4 mod planLru caches survive filter switches (only clear on rev) and maintain true LRU recency", () => {
  const mods = [
    { rel: "overlay/mods/prompt-manager/main.js", lru: "this.planLru", badClear: /if\s*\(\s*!this\.planCache\s*\)\s*this\.planLru\.clear\s*\(\)/ },
    { rel: "overlay/mods/session-manager/main.js", lru: "this.planLru", badClear: /if\s*\(\s*!this\.planCache\s*\)\s*this\.planLru\.clear\s*\(\)/ },
    { rel: "overlay/mods/git-panel/main.js", lru: "this.refPlanLru", badClear: /if\s*\(\s*!this\.refPlanCache\s*\)\s*this\.refPlanLru\.clear\s*\(\)/ },
    { rel: "overlay/mods/file-explorer/main.js", lru: "d.planLru", badClear: null },
  ];
  for (const m of mods) {
    const src = fs.readFileSync(path.join(REPO_ROOT, m.rel), "utf8");
    assert.ok(src.includes(m.lru), `${m.rel} must maintain ${m.lru}`);
    if (m.badClear) {
      assert.doesNotMatch(src, m.badClear, `${m.rel} must NOT wipe ${m.lru} whenever single-entry planCache=null (defeats 12-entry LRU on every filter click!)`);
    }
    // Verify true LRU touch on hit (delete + set)
    const hitRe = new RegExp(`${m.lru.replace(".", "\\.")}\\.delete\\(key\\);\\s*${m.lru.replace(".", "\\.")}\\.set\\(key,\\s*hit\\)`);
    assert.match(src, hitRe, `${m.rel} must refresh LRU recency on hit (${m.lru}.delete(key); ${m.lru}.set(key, hit))`);
  }
});

// HI-3 [I-HC-NO-CALLER-LEAK]: sanitizeHcEnv + repo-wide hc send & hc run --bg isolation (seed=0x5f520093)
test("HI-3 [I-HC-NO-CALLER-LEAK]: sanitizeHcEnv strips all caller env keys across 300 adversarial dicts and all hc run --bg isolate parent/notify", () => {
  const SEED = 0x5f520093;
  const rng = makeRng(SEED);
  const vals = ["t80", "", "0", "build-box/t1", "/tmp/a.sock", undefined, null];
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  for (let i = 0; i < 300; i++) {
    const raw = Object.freeze({
      PATH: `/custom/${i}:/usr/bin`,
      HOME: "/home/demo",
      HC_SESSION: `s-${i}`,
      HC_SOCKET: `/tmp/sock-${i}`,
      HC_TERMINAL_ID: pick(vals),
      HC_SCOPE: pick(vals),
      HC_TERMINAL_SOCKET: pick(vals),
    });
    const out = sanitizeHcEnv(raw);
    for (const k of HC_CALLER_ENV_KEYS) {
      assert.equal(Object.prototype.hasOwnProperty.call(out, k), false, `round ${i}: leaked ${k}`);
    }
    assert.equal(out.PATH, raw.PATH);
    assert.equal(out.HC_SESSION, raw.HC_SESSION);
    assert.equal(out.HC_SOCKET, raw.HC_SOCKET);
  }
  assert.deepEqual(sanitizeHcEnv(null), {});
  assert.deepEqual(sanitizeHcEnv(undefined), {});

  // Every background `hc run --bg` in overlay/mods must pass --no-parent and --no-notify
  const schedSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/scheduler/scheduler-daemon.mjs"), "utf8");
  const runBgMatch = schedSrc.match(/runSpawnCapture\("hc",\s*\[([^\]]*"run"[^\]]*"--bg"[^\]]*)\]/);
  assert.ok(runBgMatch, "scheduler-daemon.mjs must spawn hc run --bg");
  assert.ok(runBgMatch[1].includes('"--no-parent"') && runBgMatch[1].includes('"--no-notify"'), "scheduler-daemon.mjs hc run --bg must pass --no-parent and --no-notify");
});

// HI-4 [I-REVEAL-IN-FINDER-SAFE]: Adversarial paths, file:// URIs, option injection, Windows drive roots & 4-copy byte-identity (seed=0xec57a0c4)
test("HI-4 [I-REVEAL-IN-FINDER-SAFE]: resolveRevealInFinderCommand safely handles 400 adversarial paths across platforms and all 4 copies stay identical", () => {
  const SEED = 0xec57a0c4;
  const rng = makeRng(SEED);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  // Byte-identity across all 4 link-router.js copies
  const copies = [
    "overlay/mods/editor-links/link-router.js",
    "overlay/mods/file-editor/link-router.js",
    "overlay/mods/docview/link-router.js",
    "overlay/mods/git-panel/link-router.js",
  ].map((rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"));
  for (let i = 1; i < copies.length; i++) {
    assert.equal(copies[i], copies[0], `link-router.js copy #${i} drifted from canonical`);
  }

  // Adversarial rejections: control chars (\0, \r, \n), empty, leading-dash option injection
  for (const bad of ["", "   ", "\t\n", "/tmp/a\0b", "/tmp/a\nb", "/tmp/a\rb", "-R", "-a", "--args", "-foo.txt", null, undefined, 123]) {
    for (const plat of ["macos", "windows", "linux"]) {
      assert.equal(resolveRevealInFinderCommand(bad, plat), null, `expected null for ${JSON.stringify(bad)} on ${plat}`);
    }
  }

  // file:// URI normalization (percent-decoded to filesystem path, never raw file:// passed to open -R)
  const macUri = resolveRevealInFinderCommand("file:///home/demo/my%20doc%20%E6%B5%8B%E8%AF%95.pdf", "macos");
  assert.deepEqual(macUri, { command: "open", args: ["-R", "/home/demo/my doc 测试.pdf"] });
  const linUri = resolveRevealInFinderCommand("file:///home/demo/sub/report%201.pdf", "linux");
  assert.deepEqual(linUri, { command: "xdg-open", args: ["/home/demo/sub"] });

  // Windows drive roots must open directly without broken /select,C:\
  assert.deepEqual(resolveRevealInFinderCommand("C:\\", "windows").args.at(-1), "Start-Process -FilePath 'C:\\'");
  assert.deepEqual(resolveRevealInFinderCommand("D:/", "windows").args.at(-1), "Start-Process -FilePath 'D:\\'");

  // 400 randomized adversarial path trials
  const prefixes = ["/home/demo/My Docs", "/home/demo/个人/项目 2026", "/tmp/a'b\"c", "/tmp/$(id)/`uname`", "file:///home/demo/encoded%20dir"];
  const tails = ["file 1.md", "报告-v2.pdf", "a;b&c|d.txt", "it's \"quoted\".html", "nested/leaf.json"];
  for (let i = 0; i < 400; i++) {
    const raw = `${pick(prefixes)}/${pick(tails)}`;
    const mac = resolveRevealInFinderCommand(raw, "macos");
    assert.ok(mac && mac.command === "open" && mac.args[0] === "-R");
    assert.ok(!mac.args[1].startsWith("file://"), `round ${i}: macOS open -R must decode file:// URI`);
    assert.ok(!mac.args[1].startsWith("-"), `round ${i}: macOS open -R arg must never start with '-'`);

    const win = resolveRevealInFinderCommand(raw, "windows");
    assert.ok(win && win.command === "powershell.exe" && win.args.length === 4);
    assert.ok(!win.args[3].includes("file://"));

    const lin = resolveRevealInFinderCommand(raw, "linux");
    assert.ok(lin && lin.command === "xdg-open" && lin.args[0].startsWith("/"));
  }
  assert.equal(revealInFinderLabel("macos"), "Reveal in Finder");
  assert.equal(revealInFinderLabel("windows"), "Show in File Explorer");
  assert.equal(revealInFinderLabel("linux"), "Show in File Manager");
});

// HI-5 [I-ORIGIN-SPACE-PINNED-HARDENED]: Adversarial corruption, cross-machine folder leaks, prototype keys & cold-start guard (seed=0xeab1efa5)
test("HI-5 [I-ORIGIN-SPACE-PINNED-HARDENED]: origin tracking resists corrupted inputs, prototype keys, cross-machine folder leaks & 300 fuzz ops", () => {
  const SEED = 0xeab1efa5;
  const rng = makeRng(SEED);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const homeDir = "/home/demo";
  const dir = "/home/demo/records";

  const spacesList = [
    { id: "sp-a", name: "跳板机", folder: dir, machine: null, active: false },
    { id: "sp-b", name: "内网维护", folder: dir, machine: null, active: true },
    { id: "sp-c", name: "日常琐事", folder: dir, machine: null, active: false },
    { id: "remote-1/sp-a", name: "远端跳板机", folder: "/srv/records", machine: "remote-1", active: false },
  ];
  // Adversarial foldersModel with non-string items, objects, nulls, and cross-machine folder mismatch
  const hostileFolders = {
    root: [
      null,
      42,
      { id: "fd-bad", name: "BadRemoteFolder", on: "remote-1", spaces: ["sp-a", {}, null, 123, "remote-1/sp-a"] },
      { id: "fd-rec", name: "Records", on: null, spaces: [null, {}, "sp-a", "sp-b", "sp-c"] },
    ],
  };

  const lookup = buildSpaceOriginLookup(spacesList, hostileFolders, homeDir);
  assert.equal(lookup.get("sp-a")?.folderName, "Records", "local sp-a must NOT be claimed by remote-1 folder");
  assert.equal(lookup.get("remote-1/sp-a")?.folderName, "BadRemoteFolder", "remote-1/sp-a matches remote-1 folder");
  assert.equal(lookup.has("[object Object]"), false, "non-string garbage in entry.spaces must be ignored");

  // Corrupted existingOrigins (numeric spaceId, whitespace spaceId, __proto__ key) must NOT block capture or throw
  const hostileExisting = JSON.parse('{"antigravity:s1":{"spaceId":"   "},"antigravity:s2":{"spaceId":123},"__proto__":{"polluted":true}}');
  const s1 = { id: "s1", agent: "antigravity", machine: "", directory: dir };
  const s2 = { id: "s2", agent: "antigravity", machine: "", directory: dir };
  const cap = captureLiveSessionOrigins({
    sessions: [s1, s2],
    spaceIdBySessionId: new Map([["s1", "sp-a"], ["s2", "sp-c"]]),
    spacesList,
    foldersModel: hostileFolders,
    existingOrigins: hostileExisting,
    homeDir,
    nowMs: 1000,
  });
  assert.equal(({}).polluted, undefined, "prototype must never be polluted");
  assert.equal(cap.origins[sessionItemKey(s1)]?.spaceId, "sp-a", "whitespace corrupted spaceId must be healed on live capture");
  assert.equal(cap.origins[sessionItemKey(s2)]?.spaceId, "sp-c", "numeric corrupted spaceId must be healed on live capture");

  // 300-round state-machine fuzz: origin stays pinned across arbitrary wrong-Space runs/restores, only changes on force=true
  let origins = cap.origins;
  const allLocalIds = ["sp-a", "sp-b", "sp-c"];
  let expectedS1 = "sp-a";
  for (let i = 0; i < 300; i++) {
    const cand = pick(allLocalIds);
    const op = i % 4;
    if (op === 0) {
      const r = captureLiveSessionOrigins({
        sessions: [s1],
        spaceIdBySessionId: new Map([["s1", cand]]),
        spacesList,
        foldersModel: hostileFolders,
        existingOrigins: origins,
        homeDir,
        nowMs: 2000 + i,
      });
      origins = r.origins;
      assert.equal(origins[sessionItemKey(s1)].spaceId, expectedS1, `round ${i}: live capture must never overwrite pinned origin`);
    } else if (op === 1) {
      const r = recordSessionOrigin({
        session: s1,
        spaceId: cand,
        spacesList,
        foldersModel: hostileFolders,
        existingOrigins: origins,
        homeDir,
        nowMs: 2000 + i,
        force: false,
      });
      origins = r.origins;
      assert.equal(origins[sessionItemKey(s1)].spaceId, expectedS1, `round ${i}: force=false restore must never overwrite pinned origin`);
    } else if (op === 2) {
      const items = buildSpacePickerItems(spacesList, hostileFolders, dir, homeDir, "");
      assert.equal(pickDefaultTargetSpaceId(items, expectedS1), expectedS1, `round ${i}: picker must always pre-select pinned origin`);
    } else if (rng() < 0.15) {
      const r = recordSessionOrigin({
        session: s1,
        spaceId: cand,
        spacesList,
        foldersModel: hostileFolders,
        existingOrigins: origins,
        homeDir,
        nowMs: 2000 + i,
        force: true,
      });
      origins = r.origins;
      expectedS1 = cand;
      assert.equal(origins[sessionItemKey(s1)].spaceId, expectedS1);
    }
  }

  // Cold-start race guard in session-manager/main.js: auto-selected targetSpaceId must refresh once space-origins.json loads
  const smSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/session-manager/main.js"), "utf8");
  assert.ok(smSrc.includes("this.targetSpaceManual"), "session-manager/main.js must track targetSpaceManual to prevent cold-start pre-selection race");
  const badView = resolveSessionOriginView({ spaceId: "   " }, spacesList, hostileFolders, homeDir);
  assert.equal(badView.recorded, false, "whitespace-only spaceId must resolve as recorded=false");
});

// HI-6 [I-RECONNECT-AND-RECONCILE-FUZZ]: 300-round fuzz on reconnect shell quoting, safety gates & live terminal reconciliation (seed=0x6cab5ff6)
test("HI-6 [I-RECONNECT-AND-RECONCILE-FUZZ]: buildInPlaceReconnectCommand & canReconnectLiveTerminal uphold quoting and busy/shell gates across 300 rounds", () => {
  const SEED = 0x6cab5ff6;
  const rng = makeRng(SEED);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const dirs = [
    "/home/demo/proj",
    "/home/demo/个人/带空格 路径",
    "/tmp/it's/a'quote",
    "/tmp/$(whoami)/`id`;rm -rf /",
  ];
  const cmds = [
    ["agy", "--conversation", "246597af-3993-48af-897b-23a004ace654"],
    ["claude", "--resume", "sess-with space'quote"],
    ["codex", "resume", "cx-99"],
    ["opencode", "-s", "ses_abc123"],
  ];

  for (let i = 0; i < 300; i++) {
    const dir = pick(dirs);
    const termCwd = pick(dirs);
    const resume = pick(cmds);
    const out = buildInPlaceReconnectCommand(resume, dir, termCwd);
    assert.ok(out && !out.includes("\n") && !out.includes("\r"), `round ${i}: reconnect command must be single-line`);
    assert.ok(!out.includes("<hc "), `round ${i}: reconnect command must never contain <hc tag`);
    if (resume[0] === "codex") {
      assert.ok(out.includes("codex --no-daemon"), `round ${i}: codex reconnect must inject --no-daemon`);
    }

    const busyState = pick(["working", "blocked", "idle", "done", null]);
    const fgName = pick(["agy", "claude", "codex", "zsh", "bash"]);
    const wrapped = rng() < 0.7;
    const termInfo = {
      state: "live",
      argv: wrapped ? ["/bin/zsh", "-l"] : [resume[0], ...resume.slice(1)],
      pid: 100,
      cwd: termCwd,
      foreground: { name: fgName, pid: fgName === "zsh" || fgName === "bash" ? 100 : 200, cwd: termCwd },
      status: busyState ? { app: "antigravity", state: busyState } : null,
    };
    const check = canReconnectLiveTerminal(termInfo, { resume_command: resume, directory: dir, machine: "" });
    if (busyState === "working" || busyState === "blocked") {
      assert.equal(check.ok, false, `round ${i}: MUST refuse reconnect when status=${busyState}`);
      assert.equal(check.code, "busy");
    } else if (fgName === "zsh" || fgName === "bash") {
      assert.equal(check.ok, false, `round ${i}: MUST refuse reconnect when already at shell ${fgName}`);
      assert.equal(check.code, "already-shell");
    } else if (!wrapped) {
      assert.equal(check.ok, false, `round ${i}: MUST refuse reconnect on non-shell-wrapped terminal`);
      assert.equal(check.code, "not-shell-wrapped");
    } else {
      assert.equal(check.ok, true, `round ${i}: idle shell-wrapped agent must be allowed to reconnect`);
    }
  }

  // Reconcile 20 concurrent local + remote terminals with colliding titles & dirs
  const sessions = [];
  const terminalsList = [];
  const panesList = [];
  const tabs = [];
  for (let i = 0; i < 20; i++) {
    const m = i % 2 === 0 ? "" : "build-box";
    const id = `id-${i}`;
    sessions.push({ id, agent: "antigravity", machine: m, directory: "/home/demo/shared", title: `SameTitle-${i % 3}` });
    const addr = m ? `${m}/t${i}` : `t${i}`;
    terminalsList.push({ address: addr, state: "live", cwd: "/home/demo/shared", foreground: { argv: ["agy", "--conversation", id] } });
    tabs.push({ id: `tb-${i}`, name: `SameTitle-${i % 3}`, named: true });
    panesList.push({ pane: `p-${i}`, tab: `tb-${i}`, terminal: addr });
  }
  const r = reconcileLiveTerminals({
    sessions,
    terminalsList,
    panesList,
    spacesList: [{ id: "sp-local", machine: null, tabs: tabs.filter((_, idx) => idx % 2 === 0) }, { id: "build-box/sp-rem", machine: "build-box", tabs: tabs.filter((_, idx) => idx % 2 === 1) }],
    homeDir: "/home/demo",
    includeRemote: true,
  });
  assert.equal(r.liveMap.size, 20, "all 20 local+remote sessions must reconcile 1-to-1 without collision");
  assert.equal(r.spaceIdBySessionId.size, 20, "all 20 sessions must resolve exact spaceId");
});

// HI-7 [I-FORGE-CORE-HARDENED]: git-panel forge-core CRLF/linear YAML parse, env control-char strip, null-safe filtering (seed=0x63f0a9e7)
test("HI-7 [I-FORGE-CORE-HARDENED]: forge-core handles CRLF glab configs in O(N), strips env control chars, and survives 300 hostile inputs", () => {
  const SEED = 0x63f0a9e7;
  const rng = makeRng(SEED);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  // 1. CRLF glab config + linear O(N) scan (no dynamic RegExp [\s\S]*?)
  const crlfGlab = "host: gitlab.example.com\r\nhosts:\r\n  gitlab.example.com:\r\n    api_protocol: https\r\n    token: glpat-crlf-token-123\r\n  other.example.com:\r\n    token: glpat-other\r\n";
  const srcCrlf = extractForgeImportSources({ glabConfigYml: crlfGlab });
  assert.equal(srcCrlf.gitlab.cli.host, "gitlab.example.com");
  assert.equal(srcCrlf.gitlab.cli.token, "glpat-crlf-token-123", "CRLF glab config must extract exact host token");

  const forgeSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/git-panel/forge-core.js"), "utf8");
  assert.ok(!forgeSrc.includes("[\\\\s\\\\S]*?"), "forge-core.js must NOT hide [\\s\\S]*? inside new RegExp()");

  // 50KB adversarial glab YAML stays strictly O(N) (<15ms)
  const hugeGlab = `host: gitlab.example.com\nhosts:\n  gitlab.example.com:\n${"    k: v\n".repeat(4000)}    token: glpat-big-ok\n`;
  const t0 = performance.now();
  const bigRes = extractForgeImportSources({ glabConfigYml: hugeGlab });
  assert.equal(bigRes.gitlab.cli.token, "glpat-big-ok");
  assert.ok(performance.now() - t0 < 20, "extractForgeImportSources must stay O(N) <20ms on 50KB config");

  // 2. buildForgeEnvPairs strips CR/LF/NUL control chars so pasted multiline tokens cannot break env
  const dirtyPairs = buildForgeEnvPairs("gitlab", {
    host: "gitlab.example.com\r\nEVIL=1",
    token: "glpat-abc\nmalicious\0tail",
    proxy: "http://127.0.0.1:7897\r\n",
  });
  for (const p of dirtyPairs) {
    assert.ok(!/[\0\r\n]/.test(p), `env pair must never contain CR/LF/NUL: ${JSON.stringify(p)}`);
  }

  // 3. 300-round fuzz on filterForgeItems (with null/undefined rows) & parseRemoteUrl
  const hosts = ["github.com", "gitlab.com", "gitlab.internal.test", "enterprise.github.test", "bitbucket.org"];
  const paths = ["org/repo", "group/sub/repo.git", "a/b/c/", "", "single-segment"];
  for (let i = 0; i < 300; i++) {
    const u = i % 2 === 0
      ? `https://${pick(hosts)}/${pick(paths)}`
      : `git@${pick(hosts)}:${pick(paths)}`;
    const parsed = parseRemoteUrl(u);
    if (parsed) {
      assert.ok(parsed.provider === "github" || parsed.provider === "gitlab");
      assert.ok(parsed.repoPath.includes("/") && !parsed.repoPath.endsWith(".git"));
    }
    const items = [
      null,
      undefined,
      { refLabel: `#${i}`, number: i, title: `Fix bug ${i}`, author: "alice", draft: i % 2 === 0, reviewers: ["bob"], assignees: ["alice"], sourceBranch: "feat/x", targetBranch: "main", labels: ["bug"] },
    ];
    const filtered = filterForgeItems(items, { role: pick(["all", "draft", "authored", "review", "assigned"]), query: pick(["", "fix", "alice", "nope"]), me: "alice" });
    assert.ok(Array.isArray(filtered) && filtered.every((x) => x && typeof x === "object"));
  }
});

// HI-8 [I-SCHEDULER-CRON-MONOTONIC]: Strict cron parsing (no ""->0 coercion) + bounded strictly-future computeNextRuns (seed=0x5c4ed008)
test("HI-8 [I-SCHEDULER-CRON-MONOTONIC]: parseCronField rejects malformed ranges & computeNextRuns stays bounded and strictly > fromMs across 300 rounds", () => {
  const SEED = 0x5c4ed008;
  const rng = makeRng(SEED);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  // 1. Adversarial malformed cron fields that previously coerced "" -> 0 or ignored extra dashes
  const badFields = [
    "", "   ", "-", "-5", "0-", "1-", "1-5-9", "0-10-20", "*/", "*/0", "*/-1",
    "1/0", "1/2/3", "1.5", "0-5.5", "1-a", "a-5", "1,,2", ",1", "1,", "60", "0-60",
  ];
  for (const bad of badFields) {
    assert.equal(parseCronField(bad, 0, 59), null, `malformed cron field ${JSON.stringify(bad)} must return null`);
  }

  // 2. Bounded count & non-finite fromMs safety (Infinity must NOT freeze or allocate 527k entries)
  const everyMin = { mode: "interval", everyMinutes: 1, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] };
  assert.deepEqual(computeNextRuns(everyMin, NaN, 5), []);
  assert.deepEqual(computeNextRuns(everyMin, Infinity, 5), []);
  assert.deepEqual(computeNextRuns(everyMin, Date.now(), 0), []);
  assert.deepEqual(computeNextRuns(everyMin, Date.now(), -5), []);
  const tInf = performance.now();
  const infRuns = computeNextRuns(everyMin, Date.UTC(2026, 11, 10, 0, 0, 0), Infinity);
  assert.ok(performance.now() - tInf < 50, "computeNextRuns(..., Infinity) must stay bounded and fast");
  assert.ok(infRuns.length <= 500, `count=Infinity must clamp <= 500, got ${infRuns.length}`);

  // 3. mode="once" sub-minute strict monotonicity: returned timestamp MUST be strictly > fromMs!
  const onceAt = "2026-12-10 10:00:30";
  const fromSubMin = new Date(2026, 11, 10, 10, 0, 10, 0).getTime();
  const onceRuns = computeNextRuns({ mode: "once", at: onceAt }, fromSubMin, 1);
  assert.equal(onceRuns.length, 1);
  assert.ok(onceRuns[0] > fromSubMin, `mode="once" returned ${onceRuns[0]} <= fromMs ${fromSubMin}!`);

  // 4. 300-round fuzz: every computeNextRuns result is strictly increasing and strictly > fromMs
  const modes = [
    { mode: "interval", everyMinutes: 15, daysOfWeek: [1, 3, 5] },
    { mode: "times", daysOfWeek: [0, 1, 2, 3, 4, 5, 6], daysOfMonth: [], times: ["09:00", "17:30"] },
    { mode: "windows", daysOfWeek: [1, 2, 3, 4, 5], windows: [{ start: "09:00", end: "11:00" }], everyMinutes: 30, extraTimes: ["21:15"] },
    { mode: "cron", expr: "*/20 9-17 * * 1-5" },
  ];
  for (let i = 0; i < 300; i++) {
    const baseMs = Date.UTC(2026, 0, 1) + Math.floor(rng() * 300 * 86400 * 1000);
    const count = 1 + Math.floor(rng() * 6);
    const runs = computeNextRuns(pick(modes), baseMs, count);
    assert.ok(runs.length <= count);
    for (let j = 0; j < runs.length; j++) {
      assert.ok(runs[j] > baseMs, `round ${i}: run[${j}]=${runs[j]} must be > fromMs=${baseMs}`);
      if (j > 0) assert.ok(runs[j] > runs[j - 1], `round ${i}: runs must be strictly increasing`);
    }
  }
});

// HI-9 [I-ANNOTATOR-URL-AND-AGENTS-SAFE]: Case-insensitive file://, dangerous scheme rejection & null-safe terminal parsing (seed=0xba210009)
test("HI-9 [I-ANNOTATOR-URL-AND-AGENTS-SAFE]: normalizeTargetUrl & parseAgentTerminals handle uppercase FILE://, hostile schemes, and null rows across 300 rounds", () => {
  const SEED = 0xba210009;
  const rng = makeRng(SEED);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  // Case-insensitive FILE:// must classify as kind="file"
  assert.deepEqual(normalizeTargetUrl("FILE:///tmp/demo.html"), { kind: "file", target: "FILE:///tmp/demo.html" });
  assert.deepEqual(normalizeTargetUrl("File:///tmp/index.htm"), { kind: "file", target: "File:///tmp/index.htm" });

  // Dangerous schemes & control-char URLs must be rejected with null
  for (const bad of ["javascript:alert(1)", "JAVASCRIPT:void(0)", "data:text/html,<script>", "vbscript:msgbox(1)", "http://a\nb", "http://a\0b"]) {
    assert.equal(normalizeTargetUrl(bad), null, `hostile target ${JSON.stringify(bad)} must return null`);
  }

  // parseAgentTerminals must survive null/undefined entries & classify fish/sh/nu/pwsh as non-agent shells
  const parsed = parseAgentTerminals({
    spaces: [
      null,
      {
        id: "sp1",
        name: "Work",
        active: true,
        tabs: [
          null,
          {
            id: "tb1",
            name: "Shell",
            active: true,
            terminals: [
              null,
              { terminal: "t1", app: "fish", status: "idle" },
              { terminal: "t2", app: "sh", status: "idle" },
              { terminal: "t3", app: "nu", status: "idle" },
              { terminal: "t4", app: "pwsh", status: "idle" },
              { terminal: "t5", app: "claude", status: "idle" },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(parsed.length, 5);
  assert.equal(parsed[0].terminal, "t5", "active agent claude must sort ahead of shells");
  assert.equal(parsed[0].isAgent, true);
  for (const sh of parsed.slice(1)) {
    assert.equal(sh.isAgent, false, `${sh.app} must NOT be classified as isAgent=true`);
  }

  // 200-round fuzz on normalizeTargetUrl
  const samples = ["localhost:3000", "127.0.0.1:8080/a", "devbox.local:9000", ":5173", "./preview.html", "/tmp/a.html", "example.com/path", "https://example.org", "FILE:///tmp/x.html"];
  for (let i = 0; i < 200; i++) {
    const res = normalizeTargetUrl(pick(samples), "/home/demo/proj");
    assert.ok(res && (res.kind === "file" || res.kind === "url") && typeof res.target === "string" && res.target.length > 0);
  }
});

// HI-10 [I-OOXML-TOTAL-AND-BOUNDED]: columnName/colIndex total functions (no Infinity hang, no null crash) & zip path hygiene (seed=0xd0c20010)
test("HI-10 [I-OOXML-TOTAL-AND-BOUNDED]: columnName never hangs on Infinity/NaN, colIndex handles null, and 500 round-trips + 400 zip paths hold", () => {
  const SEED = 0xd0c20010;
  const rng = makeRng(SEED);

  // Explicit adversarial non-finite / negative / fractional checks (previously columnName(Infinity) hung forever!)
  for (const bad of [Infinity, -Infinity, NaN, -1, -999, null, undefined, "bad"]) {
    const out = columnName(bad);
    assert.equal(typeof out, "string", `columnName(${String(bad)}) must terminate and return string`);
  }
  assert.equal(columnName(Infinity), "");
  assert.equal(columnName(1.9), "B", "fractional index must floor cleanly without corrupt char code");
  assert.equal(colIndex(null), 0);
  assert.equal(colIndex(undefined), 0);
  assert.equal(colIndex(""), 0);

  // 500-round exact bijective round-trip across Excel's full 0..16383 column range (A..XFD)
  for (let i = 0; i < 500; i++) {
    const n = Math.floor(rng() * 16384);
    const name = columnName(n);
    assert.match(name, /^[A-Z]+$/, `round ${i}: columnName(${n})=${name} must be A-Z only`);
    assert.equal(colIndex(`${name}${1 + (i % 999)}`), n, `round ${i}: colIndex(${name}) must equal ${n}`);
  }

  // 400-round zip path traversal normalization
  const bases = ["xl/workbook.xml", "ppt/slides/slide1.xml", "word/document.xml", ""];
  const segs = ["..", ".", "media", "sheet1.xml", "a\\b", "/xl/styles.xml", "../theme/theme1.xml"];
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  for (let i = 0; i < 400; i++) {
    const target = `${pick(segs)}/${pick(segs)}/${pick(segs)}`;
    const resolved = resolveZipPath(pick(bases), target);
    assert.ok(!resolved.startsWith("/"), `resolved must never start with /: ${resolved}`);
    assert.ok(!resolved.includes("\\"), `resolved must never contain backslash: ${resolved}`);
    assert.ok(!resolved.split("/").includes(".."), `resolved must never retain ..: ${resolved}`);
  }
});

// HI-11 [I-PROMPT-TEMPLATE-LINEAR-SAFE]: 300-round template fuzz with prototype keys & 50KB ReDoS budget (seed=0x90010011)
test("HI-11 [I-PROMPT-TEMPLATE-LINEAR-SAFE]: extractVariables & renderPromptTemplate resist prototype pollution and stay <20ms on 50KB adversarial inputs", () => {
  const SEED = 0x90010011;
  const rng = makeRng(SEED);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  // Prototype keys must never resolve Object.prototype methods (toString / constructor / __proto__)
  const protoTpl = "Check {{toString}} and {{constructor}} and {{__proto__}} and {{real_var}} and 【中文变量】.";
  const renderedProto = renderPromptTemplate(protoTpl, { real_var: "OK", 中文变量: "已填" });
  assert.ok(renderedProto.includes("{{toString}}"), "inherited Object.prototype.toString must NOT substitute");
  assert.ok(renderedProto.includes("{{constructor}}"), "inherited constructor must NOT substitute");
  assert.ok(renderedProto.includes("{{__proto__}}"), "__proto__ must NOT substitute");
  assert.ok(renderedProto.includes("OK") && renderedProto.includes("已填"));

  // 50KB pathological unclosed braces/brackets stay strictly O(N) (<20ms)
  const hostile50k = `${"{{".repeat(8000)}${"【".repeat(8000)}{{target}}【目标】`;
  const t0 = performance.now();
  const vars = extractVariables(hostile50k);
  const out50k = renderPromptTemplate(hostile50k, { target: "DONE", 目标: "完成" });
  assert.ok(performance.now() - t0 < 20, "50KB unclosed brace storm must run <20ms");
  assert.deepEqual(vars, ["target", "目标"]);
  assert.ok(out50k.endsWith("DONE完成"));

  // 300-round fuzz: extractVariables & renderPromptTemplate consistency
  const keys = ["MODULE_PATH", "SCOPE", "目标目录", "branch_name", "arg-1"];
  for (let i = 0; i < 300; i++) {
    const k1 = pick(keys), k2 = pick(keys);
    const tpl = `Audit {{${k1}}} with 【${k2}】 and {{${k1}}} again.`;
    const extracted = extractVariables(tpl);
    assert.ok(extracted.includes(k1) && extracted.includes(k2));
    assert.equal(new Set(extracted).size, extracted.length, "extractVariables must deduplicate");
    const rendered = renderPromptTemplate(tpl, { [k1]: "VAL1", [k2]: "VAL2" });
    assert.ok(!rendered.includes(`{{${k1}}}`) && !rendered.includes(`【${k2}】`));
    assert.equal(renderPromptTemplate(rendered, { [k1]: "VAL1", [k2]: "VAL2" }), rendered, "renderPromptTemplate must be idempotent");
  }
});
