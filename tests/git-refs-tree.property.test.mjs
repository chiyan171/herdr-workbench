// Property-based tests for JetBrains-style Git Refs Tree & fast commit graph filtering.
import test from "node:test";
import assert from "node:assert/strict";
import { buildRefRows, collectReachableShas, computeGitLayout, filterCommitIndices } from "../overlay/mods/git-panel/refs-tree.js";
import { parseWorktrees } from "../overlay/mods/git-panel/git.js";

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];

// RT1: Current branch is always pinned first in Local, prefix grouping preserves all branches & unique keys
test("RT1: buildRefRows pins current branch first, groups slash prefixes with compaction, and guarantees unique keys", () => {
  const heads = [
    { name: "main", sha: "a1", time: 100, ahead: 0, behind: 0 },
    { name: "feat/ui/dark", sha: "a2", time: 200, ahead: 2, behind: 0 },
    { name: "feat/ui/light", sha: "a3", time: 150, ahead: 1, behind: 1 },
    { name: "fix/crash", sha: "a4", time: 300, ahead: 0, behind: 3 },
  ];
  const remotes = [
    { name: "origin/main", remote: "origin", branch: "main", sha: "a1", time: 100 },
    { name: "origin/feat/ui/dark", remote: "origin", branch: "feat/ui/dark", sha: "a2", time: 200 },
  ];
  const tags = [
    { name: "v2.0.0", sha: "a4", time: 300 },
    { name: "v1.0.0", sha: "a1", time: 100 },
  ];
  const stashes = [
    { index: 0, ref: "stash@{0}", sha: "s0", time: 400, subject: "WIP on fix/crash" },
    { index: 1, ref: "stash@{1}", sha: "s1", time: 350, subject: "WIP on main" },
  ];

  const plan = buildRefRows({
    heads, remotes, remoteNames: ["origin"], tags, stashes,
    currentBranch: "feat/ui/dark", groupByPrefix: true, folded: {},
  });
  // Unique keys
  const keys = plan.rows.map((r) => r.key);
  assert.equal(new Set(keys).size, keys.length, "every ref row must have a unique key");

  // Current branch pinned right after Local section header
  const localIdx = plan.rows.findIndex((r) => r.type === "section" && r.section === "local");
  assert.equal(plan.rows[localIdx + 1].type, "head");
  assert.equal(plan.rows[localIdx + 1].item.name, "feat/ui/dark");
  assert.equal(plan.rows[localIdx + 1].current, true);

  // Single-child prefix chain `feat/ui` compacted cleanly
  const featDir = plan.rows.find((r) => r.type === "dir" && r.scopeKey === "local" && r.path === "feat/ui");
  assert.ok(featDir, "feat/ui should be compacted into a single folder node");
  assert.equal(featDir.name, "feat/ui");
  assert.equal(featDir.count, 1);
  assert.equal(featDir.ahead, 1);
  assert.equal(featDir.behind, 1);

  // Conservation of counts
  assert.deepEqual(plan.counts, { all: 10, local: 4, remote: 2, tags: 2, stashes: 2, worktrees: 0 });
});

// RT2: Search auto-expands folded sections & folders and matches across branches, tags, and stashes
test("RT2: search query auto-expands folded sections/folders and filters accurately", () => {
  const heads = [
    { name: "main", sha: "a1", time: 100 },
    { name: "feat/pdf-viewer", sha: "a2", time: 200 },
  ];
  const tags = [{ name: "v1.0-pdf", sha: "a2", time: 200 }];
  const stashes = [{ index: 0, ref: "stash@{0}", sha: "s0", time: 300, subject: "pdf layout fix" }];
  const folded = { heads: true, tags: true, stashes: true, "dir:local:feat": true };

  const plan = buildRefRows({ heads, remotes: [], remoteNames: [], tags, stashes, currentBranch: "main", query: "pdf", groupByPrefix: true, folded });
  assert.equal(plan.counts.local, 1);
  assert.equal(plan.counts.tags, 1);
  assert.equal(plan.counts.stashes, 1);
  assert.ok(plan.rows.some((r) => r.type === "head" && r.item.name === "feat/pdf-viewer"));
  assert.ok(plan.rows.some((r) => r.type === "tag" && r.item.name === "v1.0-pdf"));
  assert.ok(plan.rows.some((r) => r.type === "stash" && r.item.sha === "s0"));
});

// RT3: Performance SLO — 2,000 refs (branches + remotes + tags + stashes) build & filter in < 15ms
test("RT3 [Perf]: buildRefRows handles 2,000 refs (branches/remotes/tags/stashes) with unique keys in <15ms", () => {
  const rng = makeRng(8003);
  const prefixes = ["feat/ui", "feat/core", "fix/mac", "release/2026", "hotfix", "chore/ci"];
  const heads = Array.from({ length: 500 }, (_, i) => ({
    name: i === 0 ? "main" : `${pick(rng, prefixes)}/branch-${i}`,
    sha: `h${i}`, time: 1700000000 + i, ahead: i % 4, behind: i % 3,
  }));
  const remotes = Array.from({ length: 500 }, (_, i) => {
    const br = `${pick(rng, prefixes)}/rem-${i}`;
    return { name: `origin/${br}`, remote: "origin", branch: br, sha: `r${i}`, time: 1700000000 + i };
  });
  const tags = Array.from({ length: 500 }, (_, i) => ({ name: `v1.${i}.0`, sha: `t${i}`, time: 1700000000 + i }));
  const stashes = Array.from({ length: 500 }, (_, i) => ({ index: i, ref: `stash@{${i}}`, sha: `s${i}`, time: 1700000000 + i, subject: `WIP task ${i}` }));

  const t0 = performance.now();
  const plan = buildRefRows({ heads, remotes, remoteNames: ["origin"], tags, stashes, currentBranch: "main", groupByPrefix: true, folded: {} });
  const elapsed = performance.now() - t0;

  assert.equal(plan.counts.all, 2000);
  const keys = plan.rows.map((r) => r.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(elapsed < 15, `buildRefRows(2000) took ${elapsed.toFixed(2)}ms (budget <15ms)`);
});

// RT4: collectReachableShas & filterCommitIndices fast graph filtering
test("RT4: collectReachableShas and filterCommitIndices filter branch history and search commits accurately", () => {
  const commits = [
    { sha: "WORK", parents: ["c4"], subject: "Uncommitted changes", author: "" },
    { sha: "c4", parents: ["c3", "c2"], subject: "Merge feat/search", author: "Alice" },
    { sha: "c3", parents: ["c1"], subject: "Add search bar", author: "Bob" },
    { sha: "c2", parents: ["c1"], subject: "Fix memory leak", author: "Alice" },
    { sha: "c1", parents: [], subject: "Initial commit", author: "Carol" },
  ];
  const fromC3 = collectReachableShas(commits, "c3");
  assert.deepEqual([...fromC3].sort(), ["c1", "c3"]);

  const idxBranch = filterCommitIndices(commits, { allowedShas: fromC3 });
  assert.deepEqual(idxBranch.map((i) => commits[i].sha), ["c3", "c1"]);

  const idxSearch = filterCommitIndices(commits, { query: "alice leak" });
  assert.deepEqual(idxSearch.map((i) => commits[i].sha), ["c2"]);

  const idxAll = filterCommitIndices(commits, {});
  assert.equal(idxAll.length, commits.length);
});

// RT5: parseWorktrees, Worktrees section in buildRefRows, and draggable Commit column layout conservation
test("RT5: parseWorktrees, Worktrees refs section, and customWorkWidth drag resizing preserve all invariants", () => {
  const porcelain = [
    "worktree /tmp/repo-main",
    "HEAD 1111111111111111111111111111111111111111",
    "branch refs/heads/main",
    "",
    "worktree /tmp/repo-wt-feat",
    "HEAD 2222222222222222222222222222222222222222",
    "branch refs/heads/feat/ui",
    "locked working on usb",
    "",
    "worktree /tmp/repo-wt-old",
    "HEAD 3333333333333333333333333333333333333333",
    "detached",
    "prunable gitdir file points to non-existent location",
  ].join("\n");

  const wts = parseWorktrees(porcelain, "/tmp/repo-wt-feat/");
  assert.equal(wts.length, 3);
  assert.equal(wts[0].isMain, true);
  assert.equal(wts[0].isCurrent, false);
  assert.equal(wts[0].branch, "main");
  assert.equal(wts[1].isCurrent, true);
  assert.equal(wts[1].locked, true);
  assert.equal(wts[1].lockReason, "working on usb");
  assert.equal(wts[2].detached, true);
  assert.equal(wts[2].prunable, true);

  const plan = buildRefRows({ heads: [{ name: "main", sha: "111" }], worktrees: wts, scope: "all", folded: {} });
  assert.equal(plan.counts.worktrees, 3);
  assert.equal(plan.counts.all, 4);
  const keys = plan.rows.map((r) => r.key);
  assert.equal(new Set(keys).size, keys.length, "worktree keys must be unique");
  assert.ok(plan.rows.some((r) => r.type === "worktree" && r.item.path === "/tmp/repo-wt-feat"));

  const filtered = buildRefRows({ worktrees: wts, scope: "worktrees", query: "feat", folded: {} });
  assert.equal(filtered.counts.worktrees, 1);

  // Dual-resizer (Left Refs + Right Commit) width conservation & clamping across all combinations
  for (const w of [760, 900, 1040, 1280, 1600, 2200]) {
    for (const refSidebar of [true, false]) {
      for (const dragWork of [100, 280, 420, 650, 1200]) {
        for (const dragRef of [null, 80, 170, 260, 420, 900]) {
          const lay = computeGitLayout(w, refSidebar, dragWork, dragRef);
          assert.equal(lay.showWorkColumn, true);
          assert.equal(lay.refWidth + lay.graphWidth + lay.workWidth, w, `conservation failed at w=${w}, dragWork=${dragWork}, dragRef=${dragRef}`);
          assert.ok(lay.workWidth >= 280, `workWidth=${lay.workWidth} < 280`);
          assert.ok(lay.graphWidth >= 280, `graphWidth=${lay.graphWidth} < 280`);
          if (w >= 1040 && refSidebar) {
            assert.ok(lay.refWidth >= 170 && lay.refWidth <= 460, `refWidth=${lay.refWidth} out of [170, 460]`);
          } else {
            assert.equal(lay.refWidth, 0);
          }
        }
      }
    }
  }
});
