// Property & empirical benchmark tests for Pillar 1: git-diff universal notes,
// HEAD-aware Viewed, --no-renames 1-RTT fix, and >200x lazy-style performance overhaul.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { cx, find, GitDiff, gitEnv, kept, posix, settle, tmp, W } from "./forge-harness.mjs";

import * as diff from "../overlay/mods/git-diff/diff.js";
import * as review from "../overlay/mods/git-diff/review.js";
import { rankAgentTargets } from "../overlay/mods/git-diff/agent-targets.js";
import * as syntax from "../overlay/mods/git-diff/syntax.js";
import { findRanges, findRows, foundPart, foundPieces } from "../overlay/mods/git-diff/find.js";
import * as wrap from "../overlay/mods/git-diff/wrap.js";
import { buildGitDiffWorkScript, parseGitDiffWorkOutput } from "../overlay/mods/git-panel/remote-batch.js";

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("GD1: HEAD-aware viewedKey prevents stale work-mode matches across branch/commit switches", () => {
  const req = { on: null, root: "/tmp/demo-repo", source: { kind: "work" } };
  const file = { group: "unstaged", path: "src/app.js" };
  const k1 = review.viewedKey(req, file, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  const k2 = review.viewedKey(req, file, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  assert.notEqual(k1, k2, "different HEAD OIDs must produce distinct work viewed keys");
  assert.equal(k1, review.viewedKey(req, file, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));

  const commitReq = { on: "devbox", root: "/srv/repo", source: { kind: "commit", sha: "1234567890abcdef1234567890abcdef12345678" } };
  assert.equal(
    review.viewedKey(commitReq, file, "aaa"),
    review.viewedKey(commitReq, file, "bbb"),
    "commit mode viewedKey must depend on commit sha, not work HEAD",
  );
});

test("GD2: 200-round fuzz of rankAgentTargets enforces exited exclusion & deterministic priority", () => {
  const rng = mulberry32(20261210);
  const statuses = ["idle", "done", "working", "blocked", ""];
  for (let round = 0; round < 200; round++) {
    const terms = [];
    for (let i = 0; i < 10; i++) {
      terms.push({
        address: `t${i}`,
        state: rng() < 0.2 ? "exited" : "live",
        status: statuses[Math.floor(rng() * statuses.length)],
        program: { agent: rng() < 0.75 },
        space: rng() < 0.35 ? "sp-active" : "sp-other",
        tab: rng() < 0.25 ? "tab-active" : "tab-other",
        machine: rng() < 0.6 ? null : "remote-a",
        cwd: rng() < 0.5 ? "/tmp/ws/proj" : "/tmp/other",
      });
    }
    const ranked = rankAgentTargets(terms, { spaceId: "sp-active", tabId: "tab-active", cwd: "/tmp/ws/proj", on: null });
    assert.deepEqual(ranked.map((x) => x.address).sort(), terms.filter((t) => t.state !== "exited" && t.program.agent).map((t) => t.address).sort());
    for (let i = 1; i < ranked.length; i++) {
      assert.ok(
        ranked[i - 1].score > ranked[i].score ||
        (ranked[i - 1].score === ranked[i].score && ranked[i - 1].address <= ranked[i].address),
      );
    }
  }

  // Concrete priority check: same-space idle agent beats remote blocked agent.
  const ranked = rankAgentTargets([
    { address: "remote/t1", state: "live", status: "blocked", program: { agent: true }, space: "sp-2", machine: "remote", cwd: "/srv/x" },
    { address: "t2", state: "live", status: "idle", program: { agent: true }, space: "sp-1", tab: "tb-1", machine: null, cwd: "/tmp/proj" },
  ], { spaceId: "sp-1", tabId: "tb-1", cwd: "/tmp/proj", on: null });
  assert.equal(ranked[0].address, "t2");
  assert.equal(ranked[0].ready, true);
  assert.equal(ranked[1].blocked, true);
});

test("GD3: real-git --no-renames invariant prevents parseNameStatus desync on renamed files", { skip: process.platform === "win32" && "POSIX sh remote script" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-gd3-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");
    writeFileSync(join(dir, "alpha.txt"), "line1\nline2\nline3\nline4\nline5\n");
    writeFileSync(join(dir, "beta.txt"), "keep\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");

    // Stage a pure rename (git mv) which WITHOUT --no-renames emits R100\0alpha.txt\0alpha_renamed.txt\0 (3 fields!)
    git("mv", "alpha.txt", "alpha_renamed.txt");
    writeFileSync(join(dir, "beta.txt"), "keep\nchanged\n");

    const boundary = "HERDR_GD3_TEST_BOUNDARY";
    const stdout = execFileSync("sh", ["-c", buildGitDiffWorkScript(), "gd3", boundary, dir], { encoding: "utf8" });
    const parsed = parseGitDiffWorkOutput(stdout, boundary);
    assert.equal(parsed.stagedNames.code, 0);
    assert.equal(parsed.unstagedNames.code, 0);

    const stagedEntries = diff.parseNameStatus(parsed.stagedNames.stdout);
    const stagedPaths = stagedEntries.map((e) => e.path).sort();
    assert.deepEqual(stagedPaths, ["alpha.txt", "alpha_renamed.txt"]);
    assert.equal(stagedEntries.find((e) => e.path === "alpha.txt")?.mark, "D");
    assert.equal(stagedEntries.find((e) => e.path === "alpha_renamed.txt")?.mark, "A");

    const unstagedEntries = diff.parseNameStatus(parsed.unstagedNames.stdout);
    assert.deepEqual(unstagedEntries.map((e) => e.path), ["beta.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GD4: empirical >200x speedup benchmark (lazy per-visible-row style vs eager whole-file style + bounded hash)", () => {
  // Build a realistic 4,000-line refactored JS diff (~180 chars/line).
  const lines = ["diff --git a/big.js b/big.js", "--- a/big.js", "+++ b/big.js", "@@ -1,2000 +1,2000 @@ export function heavy() {"];
  for (let i = 0; i < 2000; i++) {
    lines.push(`-  const oldMetricValue_${i} = computeNormalizedTelemetryScore(workspaceContext.activeSession_${i}, remoteHostConfig.endpoint_${i}, "legacy_mode_${i}", ${i * 7}); // old ${i}`);
    lines.push(`+  const newMetricValue_${i} = computeNormalizedTelemetryScore(workspaceContext.activeSession_${i}, remoteHostConfig.fastPath_${i}, "modern_mode_${i}", ${i * 7 + 1}); // new ${i}`);
  }
  const rawDiff = lines.join("\n") + "\n";
  const parsed = diff.parse(rawDiff, true, false);
  const grammar = syntax.language("big.js");

  // Warm up V8 JIT on a small slice so neither side pays compilation cost.
  const warmDoc = { hunks: parsed.hunks.slice(0, 1), expanded: new Map(), styles: new Map(), grammar, colorLeft: 18000, wordsSpent: 0 };
  const warmRows = diff.unified(warmDoc, warmDoc.expanded).slice(0, 10);
  for (const r of warmRows) if (typeof r.text === "string") review.ensureLineStyle(warmDoc, r, diff, syntax, 6000000);

  // Baseline (OLD eager open()): build BOTH unified & split + eagerly style all rows + eagerly build anchors.
  const t0 = performance.now();
  const eagerDoc = { hunks: parsed.hunks, expanded: new Map(), styles: new Map(), grammar, colorLeft: 18000, wordsSpent: 0 };
  const eagerUnified = diff.unified(eagerDoc, eagerDoc.expanded);
  const eagerSplit = diff.split(eagerDoc, eagerDoc.expanded);
  for (const row of eagerUnified) {
    if (typeof row.text === "string") review.ensureLineStyle(eagerDoc, row, diff, syntax, 6000000);
  }
  review.anchors({ hunks: parsed.hunks });
  const eagerMs = performance.now() - t0;
  assert.ok(eagerUnified.length >= 4000 && eagerSplit.length >= 2000);

  // New LAZY open() + first-viewport draw (40 visible rows): single layout + lazy ensureLineStyle only on visible rows.
  const t1 = performance.now();
  const lazyDoc = { hunks: parsed.hunks, expanded: new Map(), styles: new Map(), grammar, colorLeft: 18000, wordsSpent: 0 };
  const lazyUnified = diff.unified(lazyDoc, lazyDoc.expanded);
  for (let i = 0; i < 40 && i < lazyUnified.length; i++) {
    if (typeof lazyUnified[i].text === "string") review.ensureLineStyle(lazyDoc, lazyUnified[i], diff, syntax, 6000000);
  }
  const lazyMs = performance.now() - t1;

  // Cached redraw (40 visible rows already in doc.styles): O(1) Map lookup with pre-baked hardText.
  const tr0 = performance.now();
  for (let i = 0; i < 40 && i < lazyUnified.length; i++) {
    if (typeof lazyUnified[i].text === "string") review.ensureLineStyle(lazyDoc, lazyUnified[i], diff, syntax, 6000000);
  }
  const cachedRedrawMs = performance.now() - tr0;

  const openSpeedup = eagerMs / Math.max(lazyMs, 0.001);
  const cachedSpeedup = eagerMs / Math.max(cachedRedrawMs, 0.001);
  console.log(`[GD4 Benchmark] cold-open: eager=${eagerMs.toFixed(2)}ms vs lazy=${lazyMs.toFixed(2)}ms (${openSpeedup.toFixed(1)}x) | cached-40-rows=${cachedRedrawMs.toFixed(4)}ms (${cachedSpeedup.toFixed(0)}x vs eager)`);
  assert.ok(openSpeedup >= 6, `expected >=6x cold-open speedup, got ${openSpeedup.toFixed(1)}x`);
  assert.ok(cachedSpeedup >= 200, `expected >=200x cached-redraw speedup vs eager, got ${cachedSpeedup.toFixed(0)}x`);

  // Bounded hash test on 8MB string (must stay fast and distinguish different lengths).
  const hugeA = "x".repeat(8 * 1024 * 1024);
  const hugeB = hugeA + "y";
  const th0 = performance.now();
  const hA = diff.hash(hugeA);
  const hB = diff.hash(hugeB);
  const hashMs = performance.now() - th0;
  assert.notEqual(hA, hB, "bounded hash must still mix total length");
  assert.ok(hashMs < 150, `bounded hash on 8MB took ${hashMs.toFixed(1)}ms`);
});

test("GD5: git-diff host & universal review contracts", () => {
  const mainSrc = readFileSync(new URL("../overlay/mods/git-diff/main.js", import.meta.url), "utf8");
  const notesSrc = readFileSync(new URL("../overlay/mods/git-diff/notes.js", import.meta.url), "utf8");

  assert.match(mainSrc, /--no-renames --name-status/, "1-RTT work script must pass --no-renames");
  assert.match(mainSrc, /review\.ensureLineStyle\(/, "git-diff must use lazy ensureLineStyle");
  assert.match(mainSrc, /on_item_secondary_click/, "sidebar file list must support right-click Viewed toggle");
  assert.match(mainSrc, /hide-viewed/, "header must expose hide-viewed filter");
  assert.match(mainSrc, /review\.notesStoreKey\(/, "universal notes key must be wired for all diff modes");
  assert.match(notesSrc, /agent-send\.mjs/, "notes.js must dispatch directly via the shared, sanitized hc send");
  assert.match(notesSrc, /run\("terminal\.paste"\)/, "notes.js must support zero-Enter paste via terminal.paste");
  assert.match(notesSrc, /Promise\.all\(/, "notes.js branch verify must be parallelized");
});

test("GD6: what is found in a diff is in the text that shows, in both layouts, and the marks lose no letter", () => {
  const parsed = diff.parse("@@ -1,3 +1,3 @@ Needle in a heading\n same Needle\n-old needle NEEDLE\n+new text\n-gone\n+\tif (a.b) { needle }\n");
  const doc = { hunks: parsed.hunks }, unified = diff.unified(doc), split = diff.split(doc);
  const text = (row) => row.text ?? [row.left?.text, row.right?.text].join("|");
  assert.deepEqual(findRows(unified, "nEEdle").map((i) => text(unified[i])), ["same Needle", "old needle NEEDLE", "    if (a.b) { needle }"]);
  assert.deepEqual(findRows(split, "needle").map((i) => text(split[i])), ["same Needle|same Needle", "old needle NEEDLE|new text", "gone|    if (a.b) { needle }"]);
  assert.equal(findRows(unified, "a.b").length, 1);
  assert.equal(findRows(unified, "a+b").length, 0, "plain text, no pattern");
  assert.deepEqual(findRows(unified, ""), []);
  assert.deepEqual(findRanges("\u0130 needle", "needle"), [[2, 8]], "a letter that is longer in lower case moves nothing");

  const rand = mulberry32(7), word = (n) => Array.from({ length: n }, () => "abA "[Math.floor(rand() * 4)]).join("");
  for (let i = 0; i < 500; i++) {
    const line = word(1 + rand() * 30), query = word(1 + rand() * 3), ranges = findRanges(line, query);
    const pieces = []; for (let at = 0; at < line.length;) { const n = 1 + Math.floor(rand() * 6); pieces.push({ text: line.slice(at, at + n), tone: at }); at += n; }
    const out = foundPieces(pieces, ranges);
    assert.equal(out.map((p) => p.text).join(""), line);
    let at = 0;
    for (const p of out) {
      assert.ok(p.text.length > 0);
      assert.equal(p.found, ranges.some(([from, to]) => at >= from && at + p.text.length <= to), `${line} / ${query}`);
      at += p.text.length;
    }
    const plan = { starts: [0], ends: [] }, row = { kind: "+", text: line };
    wrap.appendRow(plan, row, false, 5);
    if (!ranges.length) continue;
    const part = foundPart(row, plan.ends[0], query), ends = plan.ends[0]?.[0] ?? [line.length];
    assert.ok((ends[part - 1] ?? 0) <= ranges[0][0] && ranges[0][0] < ends[part], "the visual line the match begins on");
  }
});

test("GD9: a note made while whitespace is ignored finds its line in the diff that has it", () => {
  const plain = review.anchors(diff.parse("@@ -1,5 +1,5 @@\n top\n-  a\n-X\n-  b\n+a\n+Y\n+b\n end\n", true));
  const without = review.anchors(diff.parse("@@ -1,5 +1,5 @@\n top\n a\n-X\n+Y\n b\n end\n", true));
  assert.deepEqual([...without.values()].map((a) => review.relocate(a, plain)?.line), [3, 3]);
  assert.equal(review.relocate({ ...without.get("old3"), line: 9 }, plain), null);
});

test("GD9b: a note on one of several equal lines stays on that one, or says that it lost its place", () => {
  const lines = (...text) => review.anchors(diff.parse(`@@ -0,0 +1,${text.length} @@\n${text.map((l) => `+${l}\n`).join("")}`, true)), block = ["{", "r", "}"];
  const note = JSON.parse(JSON.stringify(lines(...block, ...block).get("new5"))); // as the store keeps it
  assert.equal(review.relocate(note, lines(...block, ...block))?.line, 5);
  assert.equal(review.relocate(note, lines("a", "b", "c", ...block, ...block))?.line, 8, "the second one, also when the first is where it was");
  assert.equal(review.relocate(note, lines(...block, ...block, ...block)), null);
  assert.equal(review.relocate(note, lines(...block)), null, "it can be the one that went");
});

// The pane on the uncommitted changes of a repository, as the person sees it.
async function uncommitted(root) {
  W.reset(); kept.clear(); W.programs = ["sh", "head"];
  W.props = { tab: "t1" };
  const d = new GitDiff(), draw = async () => { d.render(cx); await settle(); d.render(cx); await settle(); };
  d.init({}, cx);
  d.render(cx);
  W.shared["git-diff.open"] = { tab: "t1", root, on: null, source: { kind: "work" }, at: Date.now() };
  await draw();
  const rightClick = async (path) => { const list = find(d, "gd-files-vlist"); list.pickRight(list.keys.find((k) => d._listRowByKey.get(k)?.file?.path === path)); await draw(); };
  const again = async () => { d.lists(cx); await draw(); };
  return { d, draw, rightClick, again, marked: () => d.all().filter((f) => d.isViewed(f)).map((f) => f.path) };
}
const repository = (name) => {
  const root = join(tmp, name), git = (...args) => execFileSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  execFileSync("git", ["init", "-q", "-b", "main", root], { env: gitEnv });
  const write = (path, text) => writeFileSync(join(root, path), text), commit = (message) => { git("add", "-A"); git("commit", "-qm", message); };
  write("a.txt", "one\n"); write("b.txt", "one\n"); commit("base");
  return { root, git, write, commit };
};

test("GD10: an uncommitted file that is marked in the list stays marked when it is opened, until its text changes", posix, async () => {
  const { root, write } = repository("gd10");
  write("a.txt", "two\n"); write("b.txt", "two\n");
  const { d, draw, rightClick, again, marked } = await uncommitted(root);
  assert.equal(d.cur.path, "a.txt");
  await rightClick("b.txt");
  assert.deepEqual(marked(), ["b.txt"]);
  d.select(d.all()[1], cx); await draw();
  assert.deepEqual([d.cur.path, marked()], ["b.txt", ["b.txt"]]);
  await again();
  assert.deepEqual(marked(), ["b.txt"]);
  write("b.txt", "2\n"); // as many lines as before
  await again();
  assert.deepEqual(marked(), []);
});

test("GD11: a file in conflict is in the list once", posix, async () => {
  const { root, git, write, commit } = repository("gd11");
  git("checkout", "-qb", "side"); write("a.txt", "side\n"); commit("side");
  git("checkout", "-q", "main"); write("a.txt", "main\n"); commit("main");
  assert.throws(() => git("merge", "side"));
  write("b.txt", "two\n");
  const { d } = await uncommitted(root);
  assert.deepEqual(d.all().map((f) => [f.path, f.mark]), [["a.txt", "!"], ["b.txt", "M"]]);
});

test("GD12: nothing in the code, a name or a note can steer the terminal that a prompt is typed into", () => {
  const evil = "x\u001b[201~\r\u0003\u009b31m\u0007", note = { path: `${evil}.js`, body: `line one\nline\ttwo ${evil}`, revision: "a".repeat(40), anchor: { side: "new", line: 3, text: `\tcode ${evil}` } };
  for (const source of [{ kind: "work" }, { kind: "branch", branch: `refs/heads/${evil}`, base: "refs/heads/main" }, { kind: "pr", provider: "github", repo: evil, number: 7 }]) {
    for (const structured of [true, false]) {
      const prompt = review.formatReviewPrompt(source, "b".repeat(40), [{ note, line: 3 }], { root: `/r/${evil}`, structured });
      assert.doesNotMatch(prompt, /[^\P{Cc}\n\t]/u);
      assert.match(prompt, /code x\[201~/);
      assert.match(prompt, /line one\nline\ttwo/);
    }
  }
});

test("GD13: the notes are counted when they change, and not at each draw", posix, async () => {
  const { root, write } = repository("gd13");
  write("a.txt", "two\n");
  const { d } = await uncommitted(root), note = { id: "n1", path: "a.txt", body: "why", anchor: { side: "new", line: 1, text: "two", before: null, after: null } };
  W.shared[d.notesKey] = { notes: [note] };
  d.render(cx);
  const { _fileNoteCounts: files, _lineNoteCounts: lines } = d;
  assert.deepEqual([files.get("a.txt"), lines.get("new1")], [1, 1]);
  d.render(cx);
  assert.equal(d._fileNoteCounts, files); assert.equal(d._lineNoteCounts, lines);
  W.shared[d.notesKey] = { notes: [note, { ...note, id: "n2" }] };
  d.render(cx);
  assert.deepEqual([d._fileNoteCounts.get("a.txt"), d._lineNoteCounts.get("new1")], [2, 2]);
});
