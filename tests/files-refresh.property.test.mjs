// Property tests for the Files ↻ refresh button (local header + SSH path bar).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = fs.readFileSync(path.join(REPO, "overlay/mods/file-explorer/main.js"), "utf8");

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The real method body, run against a fake panel.
function methodBody(name) {
  const start = SRC.indexOf(`\n  ${name}(cx) {`);
  assert.ok(start >= 0, `${name}(cx) must exist`);
  let i = SRC.indexOf("{", start), depth = 0;
  const open = i;
  for (; i < SRC.length; i++) {
    if (SRC[i] === "{") depth++;
    else if (SRC[i] === "}" && --depth === 0) break;
  }
  return SRC.slice(open + 1, i);
}

test("FR1: ↻ forces exactly one re-read of the shown folder and never changes the path, over 400 random states", () => {
  const manualRefresh = new Function("cx", methodBody("manualRefresh"));
  const rng = makeRng(2026121901);
  const names = ["a", "a/b", "a/b/c", "d", "d/e", "f", "g/h"];
  for (let round = 0; round < 400; round++) {
    const on = rng() < 0.5 ? "devbox" : null;
    const root = rng() < 0.9 ? "/r" : null;
    const entries = new Map([["", [{ name: "a", dir: true }]]]);
    const folders = new Set(), entryTimes = new Map([["", 1]]);
    for (const n of names) {
      if (rng() < 0.7) { entries.set(n, []); entryTimes.set(n, round + 1); }
      if (rng() < 0.4) folders.add(n);
    }
    const overrides = rng() < 0.5 ? { sp: "/x" } : {};
    const calls = [];
    let notified = 0;
    const panel = {
      on, root, entries, folders, entryTimes, loading: rng() < 0.3,
      spacePathOverrides: overrides,
      refresh: (_cx, force) => calls.push(force),
      finishRefreshNote() {},
    };
    const before = { overrides: JSON.stringify(overrides), shown: [...entries.keys()].filter(k => !k || folders.has(k)) };
    manualRefresh.call(panel, { notify: () => notified++ });
    if (!root) { assert.deepEqual(calls, []); continue; }
    assert.deepEqual(calls, [true], "one forced refresh");
    assert.equal(notified, 1);
    assert.equal(JSON.stringify(panel.spacePathOverrides), before.overrides, "↻ must not record a path override (unlike 跳转)");
    for (const k of before.shown) assert.ok(panel.entries.has(k), `shown folder '${k}' keeps its rows while re-reading`);
    if (on) {
      assert.equal(panel.entryTimes.size, 0, "SSH: every listing time is expired so a later expand re-reads");
      assert.equal(panel.entries.size, entries.size, "SSH: cached rows stay for instant expand");
    } else {
      for (const k of panel.entries.keys()) assert.ok(!k || folders.has(k), `local: collapsed '${k}' drops stale rows`);
    }
  }
});

test("FR2: ↻ is wired in the local header (tree mode) and the SSH path bar, both through manualRefresh", () => {
  assert.match(SRC, /\.when\(!this\.on && !isDocs && Boolean\(this\.root\), el => el\.child\(this\.refreshButton\(t, "files-refresh"\)\)\)/);
  // The path bar also shows locally after 进入/跳转; its ↻ only over SSH (the local header has one).
  assert.match(SRC, /\.child\("跳转"\)\)\n(\s*\/\/[^\n]*\n)?\s*\.when\(Boolean\(this\.on\), x => x\.child\(this\.refreshButton\(t, "fe-remote-refresh"\)\)\)/);
  const btn = SRC.slice(SRC.indexOf("\n  refreshButton(t, id) {"), SRC.indexOf("\n  resetSpaceDir(spaceId, cx) {"));
  assert.ok(btn.includes(".on_click((_e, cx) => this.manualRefresh(cx))"));
  assert.ok(!/setSpaceDir|spacePathOverrides/.test(btn));
});

test("FR3: ↻ always ends in visible feedback (✓ 已刷新 / 刷新失败) for the last click only, over 600 random load timelines", async () => {
  const manualRefresh = new Function("cx", methodBody("manualRefresh"));
  const finishRefreshNote = new Function("checking", "cx", methodBody("finishRefreshNote"));
  const rng = makeRng(2026121904);
  for (let round = 0; round < 600; round++) {
    const timers = [];
    const cx = { notify() {}, spawn: (fn) => { timers.push(fn); } };
    const panel = {
      on: rng() < 0.5 ? "devbox" : null, root: "/r", entries: new Map(), folders: new Set(), entryTimes: new Map(),
      loading: false, error: null, refreshNote: null,
      // A load either ends at once (local, fast) or stays running until finished below.
      refresh() { if (rng() < 0.6) this.loading = true; },
      finishRefreshNote(cx) { return finishRefreshNote.call(this, () => false, cx); },
    };
    const clicks = 1 + Math.floor(rng() * 3);
    for (let c = 0; c < clicks; c++) {
      manualRefresh.call(panel, cx);
      assert.ok(panel.refreshNote, "a click is acknowledged at once");
      if (panel.loading) {
        assert.equal(panel.refreshNote.state, "running", "running while the load runs");
        // The load ends (refresh()'s finally): loading off, then finishRefreshNote.
        panel.error = rng() < 0.25 ? "ssh: timeout" : null;
        panel.loading = false;
        panel.finishRefreshNote(cx);
      }
      const want = panel.error ? "error" : "done";
      assert.equal(panel.refreshNote.state, want);
      if (want === "error") assert.equal(panel.refreshNote.error, panel.error, "the error is kept for the tooltip");
      panel.error = null;
    }
    const last = panel.refreshNote;
    // Earlier timers fire late: only the last click's note may clear itself.
    for (const fn of timers.slice(0, -1)) await fn({ sleep: async () => {}, notify() {} });
    assert.equal(panel.refreshNote, last, "an earlier click's timer never clears the latest feedback");
    await timers.at(-1)({ sleep: async () => {}, notify() {} });
    assert.equal(panel.refreshNote, null, "feedback goes back to ↻");
  }
});

test("FR4: refresh() ends the ↻ feedback after its last load and drops it when the folder shown changes", () => {
  assert.match(SRC, /this\.refresh\(cx, forced\); \}\n\s*this\.finishRefreshNote\(cx\);\n\s*\}/);
  assert.match(SRC, /this\.loading = false; this\.again = false;\n\s*this\.refreshNote = null;/);
  const btn = SRC.slice(SRC.indexOf("\n  refreshButton(t, id) {"), SRC.indexOf("\n  resetSpaceDir(spaceId, cx) {"));
  for (const s of ['"✓ 已刷新"', '"刷新失败"', '"正在刷新…"', "this.refreshNote.error"]) assert.ok(btn.includes(s), s);
});
