// Adversarial & property-based tests for Git Panel invariants (GI1-GI9).
// Every historical & newly uncovered Git Panel bug is locked down here against randomized inputs.
import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import {
  buildRemoteMenuPayload,
  hydrateRepoSnap,
  isStageBadgeHit,
  resolveDiffSource,
  resolveWideSelection,
  resolveWorkspaceLocation,
  serializeRepoSnap,
} from "../overlay/mods/git-panel/git-state.js";
import { buildChangeTree, flattenChangeTree } from "../overlay/mods/git-panel/tree.js";
import { extractForgeAttachments, normalizeForgeMarkdown } from "../overlay/mods/git-panel/forge-core.js";
import { layout as layoutLanes } from "../overlay/mods/git-panel/lanes.js";

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// GI1: Repo snapshot round-trip + dirty flips NEVER wipe baseCommits/commits or lose staged/unstaged Sets
test("GI1: serializeRepoSnap/hydrateRepoSnap preserves baseCommits & staged/unstaged across 100 random switches", () => {
  const rng = mulberry32(0x51a9c0de);
  for (let trial = 0; trial < 100; trial++) {
    const n = 1 + Math.floor(rng() * 40);
    const baseCommits = Array.from({ length: n }, (_, i) => ({
      sha: `sha_${trial}_${i}`,
      parents: i + 1 < n ? [`sha_${trial}_${i + 1}`] : [],
      subject: `commit ${i}`,
      author: "dev",
      time: 1700000000 - i * 60,
    }));
    const hadWork = rng() > 0.5;
    const commits = hadWork
      ? [{ sha: "WORK", parents: [baseCommits[0].sha], loose: true, subject: "Uncommitted changes", time: 0, author: "" }, ...baseCommits]
      : baseCommits.slice();
    const staged = Array.from({ length: Math.floor(rng() * 5) }, (_, i) => ({ path: `src/s${i}.js`, mark: "M" }));
    const unstaged = Array.from({ length: Math.floor(rng() * 5) }, (_, i) => ({ path: `src/u${i}.js`, mark: "M" }));
    const src = {
      root: `/tmp/repo-${trial}`,
      on: null,
      common: `/tmp/repo-${trial}/.git`,
      state: null,
      status: { branch: "main", oid: baseCommits[0].sha, staged, unstaged },
      stats: { staged: {}, unstaged: {} },
      remoteNames: ["origin"],
      heads: [],
      remotes: [],
      tags: [],
      stashes: [],
      worktrees: [],
      commits,
      baseCommits,
      rows: [],
      pills: new Map(),
      index: new Map(commits.map((c, i) => [c.sha, i])),
      width: 1,
      more: false,
      paged: 200,
      stamp: `st-${trial}`,
      stashStamp: "0",
      wtStamp: "0",
    };

    const snap = serializeRepoSnap(src);
    // Simulate reset() + hydrateSnap()
    const restored = { baseCommits: [], commits: [], stagedSet: new Set(), unstagedSet: new Set(), statusRev: 0, refsRev: 0 };
    assert.equal(hydrateRepoSnap(restored, snap), true);
    assert.equal(restored.baseCommits.length, n, `trial ${trial}: baseCommits lost after hydrate`);
    assert.equal(restored.stagedSet.size, staged.length);
    assert.equal(restored.unstagedSet.size, unstaged.length);
    for (const f of staged) assert.ok(restored.stagedSet.has(f.path));
    for (const f of unstaged) assert.ok(restored.unstagedSet.has(f.path));

    // Simulate updateWorkRow(dirty = !hadWork): must never wipe commits
    const next = restored.baseCommits.slice();
    if (!hadWork) next.unshift({ sha: "WORK", parents: [baseCommits[0].sha], loose: true });
    assert.equal(next.length, !hadWork ? n + 1 : n);
    assert.ok(next.filter((c) => c.sha !== "WORK").length === n);
  }
});

// GI2: buildRemoteMenuPayload satisfies menu.js (`short` + `local`) across 50 random remotes
test("GI2: buildRemoteMenuPayload always provides non-empty short and boolean local (never undefined)", () => {
  const rng = mulberry32(0x7e301e);
  const remotes = ["origin", "upstream", "team/origin", "fork-2"];
  const branches = ["main", "develop", "feat/ui/nav", "fix/123-edge", "release/v2.1"];
  for (let i = 0; i < 50; i++) {
    const remote = remotes[Math.floor(rng() * remotes.length)];
    const branch = branches[Math.floor(rng() * branches.length)];
    const hasMatch = rng() > 0.5;
    const heads = hasMatch ? [{ name: branch }, { name: "other" }] : [{ name: "unrelated" }];
    const payload = buildRemoteMenuPayload({ name: `${remote}/${branch}`, remote, branch, sha: "abc1234" }, heads);
    assert.equal(payload.kind, "remote");
    assert.equal(payload.short, branch);
    assert.equal(payload.local, hasMatch);
    assert.equal(typeof payload.short, "string");
    assert.ok(payload.short.length > 0 && !payload.short.includes("undefined"));
    assert.equal(typeof payload.local, "boolean");
  }
});

// GI3: tree.js lazy paths/stagePaths getters are non-enumerable and safe under object spread on 5,000 files
test("GI3: tree.js lazy getters stay non-enumerable under spread across 5,000 files (<15ms)", () => {
  const files = [];
  for (let i = 0; i < 5000; i++) {
    const a = `pkg${i % 20}`;
    const b = `sub${(i >> 2) % 15}`;
    const c = `leaf${(i >> 5) % 10}`;
    files.push({ path: `${a}/${b}/${c}/file_${i}.js`, mark: i % 10 === 0 ? "!" : "M", add: 3, del: 1 });
  }
  const tree = buildChangeTree(files);
  const flat = flattenChangeTree(tree, null, "w-unstaged:");
  const dirRows = flat.filter((r) => r.type === "dir");
  assert.ok(dirRows.length > 50);

  // Spread MUST NOT enumerate or trigger lazy getters
  for (let i = 0; i < dirRows.length; i++) {
    const keys = Object.keys(dirRows[i]);
    assert.ok(!keys.includes("paths"), "paths getter must be non-enumerable");
    assert.ok(!keys.includes("stagePaths"), "stagePaths getter must be non-enumerable");
  }
  const t0 = performance.now();
  let lastCopy = null;
  for (let i = 0; i < dirRows.length; i++) {
    lastCopy = { ...dirRows[i], group: "unstaged" };
  }
  const spreadMs = performance.now() - t0;
  assert.equal(Object.prototype.hasOwnProperty.call(lastCopy, "paths"), false);
  assert.ok(spreadMs < 15, `spread over ${dirRows.length} dirs took ${spreadMs.toFixed(1)}ms (expected <15ms)`);

  // Direct access still returns exact paths and excludes conflicts ("!") from stagePaths
  const firstDir = dirRows[0];
  assert.ok(Array.isArray(firstDir.paths) && firstDir.paths.length === firstDir.fileCount);
  assert.ok(Array.isArray(firstDir.stagePaths) && firstDir.stagePaths.length === firstDir.stageableCount);
  assert.ok(firstDir.stagePaths.length < firstDir.paths.length);
});

// GI4: forge-core.js linear O(N) markdown & attachment scanners stay well under QuickJS 50ms budget on 64KB adversarial input
test("GI4: forge-core.js normalizeForgeMarkdown & extractForgeAttachments beat QuickJS 50ms budget on 64KB adversarial HTML", () => {
  const adversarial = [
    '<a href="https://example.com/a.pdf">'.repeat(400),
    '<img src="https://example.com/pic.png" alt="x" '.repeat(300),
    '<summary>'.repeat(400),
    '['.repeat(2000) + '](' + 'a'.repeat(500),
    'https://example.com/uploads/file_0.png '.repeat(300),
    '<a href="https://example.com/ok.pdf"><b>Report</b></a>',
    '<img src="/uploads/abc/demo.png" alt="Demo">',
    '<details><summary>Details</summary><br/>Body</details>',
  ].join("\n");
  assert.ok(adversarial.length > 40000);

  const t0 = performance.now();
  const norm = normalizeForgeMarkdown(adversarial);
  const atts = extractForgeAttachments(adversarial, { provider: "gitlab", host: "gitlab.example.com", repo: "grp/proj" });
  const elapsed = performance.now() - t0;

  assert.ok(elapsed < 25, `adversarial 64KB scan took ${elapsed.toFixed(2)}ms (must be <25ms)`);
  assert.ok(norm.includes("[Report](https://example.com/ok.pdf)"));
  assert.ok(norm.includes("![Demo](/uploads/abc/demo.png)"));
  assert.ok(norm.includes("**Details**"));
  assert.ok(atts.some((a) => a.url === "https://example.com/ok.pdf" && a.kind === "doc"));
  assert.ok(atts.some((a) => a.url === "https://gitlab.example.com/grp/proj/uploads/abc/demo.png" && a.isImage));
});

// GI5: resolveWorkspaceLocation remembers last-focused terminal per space for standalone Git tabs in $HOME spaces
test("GI5: resolveWorkspaceLocation uses last-focused terminal repo in space when switching to standalone Git tab", () => {
  const heldByTab = new Map();
  const heldBySpace = new Map();
  const space = {
    id: "sp-home",
    folder: "/Users/me",
    machine: null,
    tabs: [
      { id: "tab-0", active: false },
      { id: "tab-git", active: false },
      { id: "tab-work", active: true },
    ],
  };
  const allPanes = [
    { pane: "p0", tab: "tab-0", terminal: "t0", cwd: "/Users/me", mod: null },
    { pane: "pg", tab: "tab-git", terminal: null, cwd: null, mod: "git-panel" },
    { pane: "pw", tab: "tab-work", terminal: "tw", cwd: "/Users/me/projects/demo-repo", mod: null },
  ];

  // Step 1: User is working in tab-work (inside demo-repo)
  const atWork = resolveWorkspaceLocation({ space, allPanes, focused: { pane: "pw", tab: "tab-work", cwd: "/Users/me/projects/demo-repo" }, heldByTab, heldBySpace });
  assert.equal(atWork.cwd, "/Users/me/projects/demo-repo");

  // Step 2: User switches to standalone Git tab (tab-git has no terminal of its own)
  const atGit = resolveWorkspaceLocation({ space, allPanes, focused: { pane: "pg", tab: "tab-git", cwd: null }, heldByTab, heldBySpace });
  assert.equal(atGit.cwd, "/Users/me/projects/demo-repo", "standalone Git tab must remember last-focused terminal repo, not tab-0 /Users/me");
});

// GI6: lanes.js formal graph invariants across 200 randomized DAGs (linear, merges, octopus, multi-root, WORK)
test("GI6: lanes.js preserves lane/width/index invariants across 200 randomized commit DAGs", () => {
  const rng = mulberry32(0x1a9e5);
  for (let trial = 0; trial < 200; trial++) {
    const n = 2 + Math.floor(rng() * 60);
    const commits = [];
    for (let i = 0; i < n; i++) {
      const remaining = n - 1 - i;
      const pCount = remaining === 0 ? 0 : Math.min(remaining, rng() < 0.7 ? 1 : rng() < 0.92 ? 2 : 3);
      const parents = [];
      for (let k = 0; k < pCount; k++) {
        const target = i + 1 + Math.floor(rng() * Math.min(remaining, 8));
        const sha = `c_${target}`;
        if (!parents.includes(sha)) parents.push(sha);
      }
      commits.push({ sha: i === 0 && rng() < 0.3 ? "WORK" : `c_${i}`, parents, loose: i === 0 && rng() < 0.3 });
    }
    const res = layoutLanes(commits);
    assert.equal(res.rows.length, commits.length);
    assert.ok(Number.isInteger(res.width) && res.width >= 1);
    for (let i = 0; i < res.rows.length; i++) {
      const r = res.rows[i];
      assert.ok(Number.isInteger(r.lane) && r.lane >= 0 && r.lane < res.width, `row ${i} lane ${r.lane} out of [0, ${res.width})`);
      assert.ok(Number.isInteger(r.color) && r.color >= 0);
      for (const [a, ay, b, by, col, loose] of r.lines) {
        assert.ok(a >= 0 && a < res.width && b >= 0 && b < res.width, `line [${a}->${b}] exceeds width ${res.width}`);
        assert.ok([0, 1, 2].includes(ay) && [0, 1, 2].includes(by));
        assert.ok(Number.isInteger(col) && col >= 0);
        assert.ok(loose === 0 || loose === 1);
      }
    }
  }
});

// GI7: resolveWideSelection NEVER overwrites `{ kind: "work" }` back to HEAD in 3-column wide mode
test("GI7: resolveWideSelection preserves { kind: 'work' } and only auto-picks HEAD when sel is null", () => {
  const rng = mulberry32(0x91d3e1);
  for (let i = 0; i < 100; i++) {
    const headSha = `head_${i}`;
    const fallbackSha = `fb_${i}`;
    const detailClosed = rng() > 0.5;
    const workSel = { kind: "work" };
    assert.deepEqual(
      resolveWideSelection({ sel: workSel, detailClosed, headSha, fallbackSha }),
      workSel,
      "clicking Uncommitted changes row must stay selected in wide mode",
    );
    const commitSel = { kind: "commit", sha: `c_${i}` };
    assert.deepEqual(resolveWideSelection({ sel: commitSel, detailClosed, headSha, fallbackSha }), commitSel);
    const stashSel = { kind: "stash", sha: `st_${i}` };
    assert.deepEqual(resolveWideSelection({ sel: stashSel, detailClosed, headSha, fallbackSha }), stashSel);
    const fromNull = resolveWideSelection({ sel: null, detailClosed, headSha, fallbackSha });
    if (detailClosed) assert.equal(fromNull, null);
    else assert.deepEqual(fromNull, { kind: "commit", sha: headSha });
  }
  assert.deepEqual(
    resolveWideSelection({ sel: null, detailClosed: false, headSha: null, fallbackSha: "fb_only" }),
    { kind: "commit", sha: "fb_only" },
  );
});

// GI8: resolveDiffSource with forceWork: true ALWAYS routes to { kind: "work" } regardless of center selection
test("GI8: resolveDiffSource with forceWork: true always returns { kind: 'work' } even when commit/stash/compare is selected", () => {
  const commits = [
    { sha: "c1", parents: ["c0"], subject: "first", author: "dev", time: 1700000000 },
    { sha: "c0", parents: [], subject: "init", author: "dev", time: 1699999000 },
  ];
  const index = new Map([["c1", 0], ["c0", 1]]);
  const stashes = [{ sha: "s1", subject: "WIP", ref: "stash@{0}" }];
  const cases = [
    { sel: null, pair: null },
    { sel: { kind: "work" }, pair: null },
    { sel: { kind: "commit", sha: "c1" }, pair: null },
    { sel: { kind: "stash", sha: "s1" }, pair: null },
    { sel: { kind: "commit", sha: "c1", other: "c0" }, pair: { from: commits[1], to: commits[0] } },
  ];
  for (const c of cases) {
    assert.deepEqual(
      resolveDiffSource({ ...c, commits, index, stashes, forceWork: true }),
      { kind: "work" },
    );
  }
  // Without forceWork, commit / stash / compare keep exact routing
  assert.equal(resolveDiffSource({ sel: { kind: "commit", sha: "c1" }, commits, index, stashes }).kind, "commit");
  assert.equal(resolveDiffSource({ sel: { kind: "stash", sha: "s1" }, commits, index, stashes }).kind, "stash");
  assert.equal(resolveDiffSource({ sel: { kind: "commit", sha: "c1", other: "c0" }, pair: { from: commits[1], to: commits[0] }, commits, index, stashes }).kind, "compare");
});

// GI9: isStageBadgeHit accurately detects rightmost stage/unstage badge zone across zoom levels & widths
test("GI9: isStageBadgeHit handles zoom scaling, boundaries, and invalid inputs across 100 random trials", () => {
  const rng = mulberry32(0x57a9e);
  const zooms = [0.7, 0.8, 1.0, 1.25, 1.5];
  assert.equal(isStageBadgeHit(0, 0, 1), false);
  assert.equal(isStageBadgeHit(300, -1, 1), false);
  assert.equal(isStageBadgeHit(NaN, 100, 1), false);
  for (let i = 0; i < 100; i++) {
    const zoom = zooms[i % zooms.length];
    const width = 200 + Math.floor(rng() * 600);
    // Inside rightmost 28 logical px -> true
    const insideX = width - 14 * zoom;
    assert.equal(isStageBadgeHit(width, insideX, zoom), true, `zoom=${zoom} width=${width} x=${insideX}`);
    // Clearly left of badge zone -> false
    const outsideX = width - 40 * zoom;
    assert.equal(isStageBadgeHit(width, outsideX, zoom), false, `zoom=${zoom} width=${width} x=${outsideX}`);
  }
});
