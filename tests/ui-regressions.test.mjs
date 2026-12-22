// Regressions found by driving the installed app: each test asserts what the user sees or what leaves the mod.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveHandoffDestination } from "../overlay/mods/agent-orchestrator/queue-core.js";
import * as dock from "../overlay/mods/tabs-names/dock-core.js";
import * as tabTools from "../overlay/mods/tabs-names/tab-tools.js";

const MODS = fileURLToPath(new URL("../overlay/mods", import.meta.url));
const json = (rel) => JSON.parse(fs.readFileSync(path.join(MODS, rel), "utf8"));
const sources = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? sources(p) : /\.(js|mjs|swift)$/.test(p) ? [p] : [];
});

test("launching a background service releases the caller's output pipe while the service keeps running", async (t) => {
  const files = sources(MODS);
  // `a && nohup b &` puts the whole list in a subshell that keeps the caller's pipe for the service's lifetime.
  for (const f of files) assert.doesNotMatch(fs.readFileSync(f, "utf8"), /&&\s*nohup/, path.relative(MODS, f));
  if (process.platform === "win32") { t.skip("sh only"); return; }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "launch-"));
  const bin = path.join(tmp, "service");
  fs.writeFileSync(bin, "#!/bin/sh\nexec sleep 3\n", { mode: 0o755 });
  try {
    const launches = files.filter((f) => f.endsWith(".js")).flatMap((f) => fs.readFileSync(f, "utf8").split("\n").flatMap((line, i) =>
      [...line.matchAll(/'((?:[^'\\]|\\.)*nohup "\$(\d)"(?:[^'\\]|\\.)*)'/g)]
        .map((m) => ({ at: `${path.relative(MODS, f)}:${i + 1}`, sh: m[1].replace(/\\'/g, "'"), slot: Number(m[2]) }))));
    assert.ok(launches.length >= 8, `found ${launches.length} launch commands`);
    await Promise.all(launches.map(({ at, sh, slot }, i) => new Promise((resolve, reject) => {
      const dir = path.join(tmp, String(i));
      fs.mkdirSync(dir);
      const args = Array(6).fill(dir);
      args[slot - 1] = bin;
      const began = Date.now();
      const child = spawn("sh", ["-c", sh, "launch", ...args], { stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.resume(); child.stderr.resume();
      child.on("close", () => {
        const ms = Date.now() - began;
        ms < 2000 ? resolve() : reject(new Error(`${at} held the pipe for ${ms}ms`));
      });
    })));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("Files and Git stay in the dock after the welcome page saved an empty panel list", () => {
  const layout = JSON.parse(fs.readFileSync(path.join(MODS, "../layouts/herdr-powertools.json"), "utf8"));
  const find = (n, id) => n?.id === id ? n : (n?.children ?? []).reduce((hit, c) => hit ?? find(c, id), null);
  const body = find(layout.root ?? layout, "panel-body");
  const enabled = dock.layoutSlots(body);
  assert.deepEqual(tabTools.resolveTopRightTools({ enabled, git: true }), ["files", "git"]);
  assert.deepEqual(dock.layoutSlots({ children: [{ id: "files" }, { id: "other" }] }), ["files"]);
  assert.deepEqual(dock.layoutSlots(null), []);
});

test("every palette entry is listed by the app and reaches its module, on screen or not", () => {
  const mods = fs.readdirSync(MODS).filter((m) => fs.existsSync(path.join(MODS, m, "mod.json")));
  const dockMods = new Set(Object.entries(tabTools.TOOL_SPEC).filter(([kind]) => kind !== "editor").map(([, s]) => s.mod));
  let told = 0;
  for (const mod of mods) for (const { title, command } of json(`${mod}/mod.json`).palette ?? []) {
    const owner = command.split(".")[0];
    // Herdr drops an entry for another mod's command, and drops a command for a module off screen.
    if (mods.includes(owner)) assert.equal(owner, mod, `${title}: not listed`);
    assert.ok(!dockMods.has(owner), `${title}: lost while ${owner} is off screen`);
    if (tabTools.parseTell(command.slice(owner.length + 1))) told++;
  }
  assert.equal(told, 11);
  assert.deepEqual(tabTools.parseTell("tell-browser-open-url"), { kind: "browser", command: "browser-annotator.open-url" });
  assert.equal(tabTools.parseTell("tell-bogus-refresh"), null);
  assert.equal(tabTools.parseTell("toggle-git"), null);
});

test("handoff only reaches agents, never a plain shell", () => {
  const shell = { address: "t2", state: "live", program: { shell: true, agent: false } };
  const agent = { address: "t3", state: "live", status: "idle", program: { shell: false, agent: true } };
  // As the app reports Claude Code before its first status, and an editor.
  const booting = { address: "t4", state: "live", status: null, program: { key: "claude", shell: false, agent: false }, foreground: { name: "node" } };
  const editor = { address: "t5", state: "live", status: null, program: { key: "nvim", shell: false, agent: false }, foreground: { name: "nvim" } };
  assert.equal(resolveHandoffDestination({ targets: [shell, editor] }).code, "no-targets");
  assert.equal(resolveHandoffDestination({ targets: [shell, agent] }).destAddr, "t3");
  assert.equal(resolveHandoffDestination({ targets: [booting] }).destAddr, "t4");
  // The agent picked earlier has exited back to its shell.
  const exited = { ...shell, status: "done" };
  assert.equal(resolveHandoffDestination({ targets: [exited, agent], wantedTarget: "t2" }).code, "target-missing");
});

test("RTF preview shows the document's text without its hidden groups", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rtf-"));
  const state = path.join(tmp, "daemon.json"), rtf = path.join(tmp, "a.rtf");
  fs.writeFileSync(rtf, String.raw`{\rtf1\ansi{\fonttbl\f0 Helvetica;}{\colortbl;\red255\green255\blue255;}{\*\expandedcolortbl;;}{\*\generator Msftedit 5.41;}\f0 Hello {\b bold} text}`);
  const child = spawn(process.execPath, [path.join(MODS, "docview/docview-daemon.mjs"), state, path.join(tmp, "data")], { stdio: "ignore" });
  try {
    let st = null;
    for (let i = 0; i < 100 && !st; i++) {
      try { st = JSON.parse(fs.readFileSync(state, "utf8")); } catch { await new Promise((r) => setTimeout(r, 50)); }
    }
    assert.ok(st, "service started");
    const res = await fetch(`http://127.0.0.1:${st.port}/fast`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-docview-token": st.token }, body: JSON.stringify({ path: rtf }),
    });
    assert.equal((await res.json()).text, "Hello bold text");
  } finally { child.kill(); fs.rmSync(tmp, { recursive: true, force: true }); }
});
