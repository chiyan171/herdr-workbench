// Property tests for the Git panel's ↻ refresh (no network) beside Fetch.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = fs.readFileSync(path.join(REPO, "overlay/mods/git-panel/main.js"), "utf8");

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function methodBody(signature) {
  const start = SRC.indexOf(`\n  ${signature} {`);
  assert.ok(start >= 0, `${signature} must exist`);
  let i = SRC.indexOf("{", start + signature.length), depth = 0;
  const open = i;
  for (; i < SRC.length; i++) {
    if (SRC[i] === "{") depth++;
    else if (SRC[i] === "}" && --depth === 0) break;
  }
  return SRC.slice(open + 1, i);
}

// The real refresh()-completion step for the ↻ part, as written in main.js.
const COMPLETION = /this\.loading = false; this\.cost = Date\.now\(\) - this\.last;\n\s*\/\/ A ↻ that came during this read reads again now, not at a throttled tick\.\n\s*if \(this\.again\) \{ this\.again = false; this\.stale = true; if \(this\.refreshNote\?\.state === "running"\) this\.refresh\(cx\); \}\n\s*this\.finishRefreshNote\(cx\);/;

test("GR1: ↻ always ends in ✓ 已刷新 / 刷新失败 after the last read it caused, counting only that read's errors (800 timelines)", async () => {
  assert.match(SRC, COMPLETION, "refresh() completion re-reads at once for ↻ and then ends its feedback");
  const manualRefresh = new Function("cx", methodBody("manualRefresh(cx)"));
  const finishRefreshNote = new Function("checking", "cx", methodBody("finishRefreshNote(cx)"));
  const rng = makeRng(2026121905);
  for (let round = 0; round < 800; round++) {
    const timers = [];
    const cx = { notify() {}, spawn: (fn) => { timers.push(fn); } };
    let reads = 0;
    const olderNote = rng() < 0.4 ? { error: "The push failed", at: 1 } : null;
    const p = {
      cwd: rng() < 0.95 ? "/repo" : null,
      loading: rng() < 0.4, again: false, error: null, note: olderNote, refreshNote: null,
      where() { return { cwd: this.cwd }; },
      refresh() { if (this.loading) { this.again = true; return; } reads++; this.loading = true; },
      finishRefreshNote(cx) { return finishRefreshNote.call(this, () => false, cx); },
    };
    const inFlightBefore = p.loading;
    manualRefresh.call(p, cx);
    if (!p.cwd) { assert.equal(p.refreshNote, null, "no folder: nothing to refresh"); continue; }
    assert.equal(p.refreshNote.state, "running");
    assert.equal(reads, inFlightBefore ? 0 : 1);
    // Reads finish, as refresh()'s completion does, until none is left.
    let readError = null;
    for (let guard = 0; p.loading && guard < 5; guard++) {
      if (rng() < 0.2) { p.note = { error: "git snapshot failed", at: 2 }; readError = p.note.error; }
      p.loading = false;
      if (p.again) { p.again = false; if (p.refreshNote?.state === "running") p.refresh(cx); }
      p.finishRefreshNote(cx);
    }
    assert.equal(reads, 1, "exactly one fresh read starts after the click, even when one was already running");
    if (readError) {
      assert.equal(p.refreshNote.state, "error");
      assert.equal(p.refreshNote.error, readError);
    } else {
      assert.equal(p.refreshNote.state, "done", "an older failure note is not blamed on this refresh");
    }
    const last = p.refreshNote;
    await timers.at(-1)({ sleep: async () => {}, notify() {} });
    assert.equal(p.refreshNote, null, "feedback goes back to ↻");
    assert.ok(last);
  }
});

test("GR2: ↻ sits before a distinct Fetch in both header layouts; Fetch says it uses the network", () => {
  const pairs = SRC.match(/\.child\(this\.refreshButton\(t\)\)\n\s*\.child\(this\.button\(t, "git-fetch", ICON\("fetch"\), "Fetch：从所有远端拉取最新提交（联网，git fetch --all --prune）"/g) ?? [];
  assert.equal(pairs.length, 2, "narrow sidebar header and wide header both get ↻ + Fetch");
  assert.ok(!SRC.includes('"Fetch every remote"'));
  const btn = methodBody("refreshButton(t)");
  for (const s of ['"✓ 已刷新"', '"刷新失败"', '"正在刷新…"', "（不联网）", 'ICON("refresh")', "this.manualRefresh(cx)"]) assert.ok(btn.includes(s), s);
  assert.ok(!/ask\(\{ op: "fetch" \}/.test(btn), "↻ never fetches");
  assert.match(methodBody("reset()"), /this\.refreshNote = null;/);
  const dir = path.join(REPO, "overlay/mods/git-panel");
  const refresh = fs.readFileSync(path.join(dir, "refresh.svg"), "utf8"), fetch = fs.readFileSync(path.join(dir, "fetch.svg"), "utf8");
  assert.notEqual(refresh, fetch, "refresh and fetch must not look the same");
});
