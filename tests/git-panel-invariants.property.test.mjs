// Adversarial & property-based tests for Git Panel invariants (GI1-GI9).
// Every historical & newly uncovered Git Panel bug is locked down here against randomized inputs.
import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import {
  buildRemoteMenuPayload,
  computeGitHeaderState,
  formatRepoIdentity,
  hydrateRepoSnap,
  isGitPanelVisible,
  isStageBadgeHit,
  resolveDiffSource,
  resolveEmptyRepoLabel,
  resolveLogicalWidth,
  resolveWideSelection,
  resolveWorkspaceLocation,
  serializeRepoSnap,
  shouldNotifySizeChange,
} from "../overlay/mods/git-panel/git-state.js";
import { buildChangeTree, flattenChangeTree } from "../overlay/mods/git-panel/tree.js";
import { extractForgeAttachments, normalizeForgeMarkdown } from "../overlay/mods/git-panel/forge-core.js";
import { layout as layoutLanes } from "../overlay/mods/git-panel/lanes.js";
import { mulberry32 } from "./fuzz-rng.mjs";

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

// GI10: searchLogArgs fixed-strings/unborn safety & git-diff syntax extensionless guard
test("GI10: searchLogArgs uses --fixed-strings + optional HEAD and syntax.language ignores extensionless names", async () => {
  const { searchLogArgs } = await import("../overlay/mods/git-panel/git.js");
  const { language } = await import("../overlay/mods/git-diff/syntax.js");

  const argsWithHead = searchLogArgs("fix(ui): [crash]", 100, true);
  assert.ok(argsWithHead.includes("--fixed-strings"));
  assert.ok(argsWithHead.includes("HEAD"));
  const argsUnborn = searchLogArgs("init", 50, false);
  assert.ok(argsUnborn.includes("--fixed-strings"));
  assert.equal(argsUnborn.includes("HEAD"), false);

  assert.equal(language("Makefile"), null);
  assert.equal(language("src/go"), null);
  assert.equal(language("dir/.gitignore"), null);
  assert.ok(language("src/main.ts") !== null);
  assert.ok(language("cmd/app.go") !== null);
});

// GI11: resolveEmptyRepoLabel never flashes "No folder" during initial/stale/loading repo reads,
// and refs-tree composite scopes ("branches", "tags-stashes") partition refs cleanly for the 5-tab sidebar.
test("GI11: resolveEmptyRepoLabel prevents 'No folder' flash and refs-tree composite scopes partition cleanly", async () => {
  const { buildRefRows } = await import("../overlay/mods/git-panel/refs-tree.js");

  // Explicit error always wins
  assert.equal(resolveEmptyRepoLabel({ error: "Not a git repository", loading: true, stale: true, contextChanged: true }), "Not a git repository");
  assert.equal(resolveEmptyRepoLabel({ error: "No folder", loading: false, stale: false, contextChanged: false }), "No folder");
  // Any pending read state must show loading indicator, never "No folder"
  for (const [loading, stale, contextChanged] of [
    [true, false, false],
    [false, true, false],
    [false, false, true],
    [true, true, true],
  ]) {
    assert.equal(
      resolveEmptyRepoLabel({ error: null, loading, stale, contextChanged }),
      "Reading the repository…",
      `loading=${loading} stale=${stale} contextChanged=${contextChanged}`,
    );
  }
  assert.equal(resolveEmptyRepoLabel({ error: null, loading: false, stale: false, contextChanged: false }), "No folder");

  // Composite sidebar scopes
  const sample = {
    heads: [{ name: "main", head: true, oid: "a1" }],
    remotes: [{ name: "origin/main", remote: "origin", branch: "main", oid: "a1" }],
    tags: [{ name: "v1.0.0", oid: "a1" }],
    stashes: [{ ref: "stash@{0}", subject: "WIP", sha: "s1" }],
    worktrees: [{ path: "/tmp/wt1", branch: "feat", head: "a1", main: false }],
    folded: {},
    query: "",
  };
  const brSections = buildRefRows({ ...sample, scope: "branches" }).rows.filter((r) => r.type === "section").map((r) => r.key);
  assert.deepEqual(brSections, ["sec:heads", "sec:remote:origin", "sec:worktrees"]);
  const tsSections = buildRefRows({ ...sample, scope: "tags-stashes" }).rows.filter((r) => r.type === "section").map((r) => r.key);
  assert.deepEqual(tsSections, ["sec:tags", "sec:stashes"]);
});

// GI12: isGitPanelVisible detects active standalone Git tab even when tab.new props were dropped across reload
test("GI12: isGitPanelVisible handles docked sidebar, active standalone tab with dropped props, and hidden background", () => {
  const spOnGit = { id: "sp1", active: true, tabs: [{ id: "t-term", active: false }, { id: "t-git", active: true }] };
  const spOnTerm = { id: "sp1", active: true, tabs: [{ id: "t-term", active: true }, { id: "t-git", active: false }] };
  const allPanes = [
    { pane: "p1", tab: "t-term", terminal: "t1", mod: null },
    { pane: "p2", tab: "t-git", terminal: null, mod: "git-panel" },
  ];

  // Reloaded standalone tab where props.standalone was lost & right sidebar is hidden -> MUST be visible
  assert.equal(isGitPanelVisible({ pin: null, standalone: false, layoutVisible: false, activeSpace: spOnGit, allPanes }), true);
  // Hidden right sidebar while on terminal tab -> MUST NOT poll in background
  assert.equal(isGitPanelVisible({ pin: null, standalone: false, layoutVisible: false, activeSpace: spOnTerm, allPanes }), false);
  // Open right sidebar on changes while on terminal tab -> visible
  assert.equal(isGitPanelVisible({ pin: null, standalone: false, layoutVisible: true, activeSpace: spOnTerm, allPanes }), true);
  // Explicit standalone with ownTab matching / mismatching
  assert.equal(isGitPanelVisible({ pin: null, standalone: true, ownTab: "t-git", layoutVisible: false, activeSpace: spOnGit, allPanes }), true);
  assert.equal(isGitPanelVisible({ pin: null, standalone: true, ownTab: "t-git", layoutVisible: false, activeSpace: spOnTerm, allPanes }), false);
  // Pinned test window -> always visible
  assert.equal(isGitPanelVisible({ pin: { cwd: "/tmp/repo", on: null }, standalone: false, layoutVisible: false, activeSpace: null, allPanes: [] }), true);
});

// GI13: formatRepoIdentity extracts repo name & non-truncated full absolute path across POSIX/CJK/remote/edge inputs
test("GI13: formatRepoIdentity normalizes local, CJK/space, trailing-slash, root, remote, and empty repo paths", () => {
  assert.deepEqual(
    formatRepoIdentity({ root: "/workspace/projects/demo-app", on: null }),
    { name: "demo-app", fullPath: "/workspace/projects/demo-app", machine: null, copyText: "/workspace/projects/demo-app" },
  );
  assert.deepEqual(
    formatRepoIdentity({ root: "/workspace/工作区/产品 文档/my-repo///", on: "" }),
    { name: "my-repo", fullPath: "/workspace/工作区/产品 文档/my-repo", machine: null, copyText: "/workspace/工作区/产品 文档/my-repo" },
  );
  assert.deepEqual(
    formatRepoIdentity({ root: "/", on: null }),
    { name: "/", fullPath: "/", machine: null, copyText: "/" },
  );
  assert.deepEqual(
    formatRepoIdentity({ root: "/srv/repos/app/", on: "build-box" }),
    { name: "app", fullPath: "/srv/repos/app", machine: "build-box", copyText: "/srv/repos/app" },
  );
  assert.equal(formatRepoIdentity({ root: "", on: null }), null);
  assert.equal(formatRepoIdentity({ root: "   ", on: "build-box" }), null);
  assert.equal(formatRepoIdentity({ root: null }), null);
  assert.equal(formatRepoIdentity(), null);
});

// GI14 [I-GIT-HEADER-WIDE-BTN]: Behavior-level fuzz for B-07 (wide-tab button visible in BOTH narrow & wide headers when !standalone; compact clamp)
test("GI14 [I-GIT-HEADER-WIDE-BTN]: computeGitHeaderState enforces wide-tab/dock mutual exclusion & compact clamp across 300 trials", () => {
  const rng = mulberry32(0x9170b07);
  for (let i = 0; i < 300; i++) {
    const isStandalone = rng() < 0.5;
    const showWorkColumn = rng() < 0.5;
    const wide = i % 10 === 0 ? 0 : Math.floor(rng() * 1600);
    const st = computeGitHeaderState({ isStandalone, showWorkColumn, wide });
    assert.equal(st.showWideTabBtn, !isStandalone, `trial ${i}: docked header must ALWAYS expose wide-tab button`);
    assert.equal(st.showDockSidebarBtn, isStandalone, `trial ${i}: standalone header must ALWAYS expose dock-sidebar button`);
    assert.notEqual(st.showWideTabBtn, st.showDockSidebarBtn, `trial ${i}: wide-tab & dock-sidebar buttons are strictly mutually exclusive`);
    const expectCompact = !showWorkColumn && wide > 0 && wide < 350;
    assert.equal(st.compactHeader, expectCompact, `trial ${i}: compactHeader mismatch for showWorkColumn=${showWorkColumn} wide=${wide}`);
    assert.equal(st.wideTabLabel, expectCompact ? "↗" : "↗ 宽屏");
    assert.equal(st.dockSidebarLabel, expectCompact ? "↙" : "↙ 侧边栏");
  }
});

// GI15 [I-TAB-ZERO-FLICKER]: Frame-1 logical width prediction & Frame-2 jitter suppression + cross-mod zero-flicker invariants
test("GI15 [I-TAB-ZERO-FLICKER]: resolveLogicalWidth & shouldNotifySizeChange eliminate Frame-1 wide->narrow bounce across 300 trials", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const rng = mulberry32(0x7ab0f11c);

  for (let i = 0; i < 300; i++) {
    const zoom = 0.7 + rng() * 0.8;
    const isStandalone = rng() < 0.5;
    const cachedWide = rng() < 0.5 ? (isStandalone ? 1100 + rng() * 700 : 320 + rng() * 200) : 0;

    // Frame 1 (measuredPx === null): MUST NEVER collapse to 0 or paint narrow layout inside standalone tab
    const w1 = resolveLogicalWidth({ measuredPx: null, zoom, isStandalone, cachedWide });
    assert.ok(w1 > 0, `trial ${i}: Frame-1 width must be > 0`);
    if (isStandalone) assert.ok(w1 >= 960, `trial ${i}: standalone Frame-1 width (${w1}) must start in wide mode, never narrow`);

    // Frame 2 with subpixel jitter (<1 logical px) MUST NOT trigger redundant cx.notify()
    const jitterPx = (w1 + (rng() - 0.5) * 0.9) * zoom;
    assert.equal(shouldNotifySizeChange(w1, 700, { width: jitterPx, height: 700 * zoom }, zoom), false);

    // Frame 2 with genuine resize (>= 2 logical px) MUST trigger cx.notify()
    const resizedPx = (w1 + 40) * zoom;
    assert.equal(shouldNotifySizeChange(w1, 700, { width: resizedPx, height: 700 * zoom }, zoom), true);
  }

  // Structural contracts across all 6 tab-switching mods (zero Frame-1 width=0 bounce, synchronous switchMode, same-tick auto-hide, uniform opaque bg)
  const modsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods");
  const tn = fs.readFileSync(path.join(modsDir, "tabs-names/main.js"), "utf8");
  assert.ok(tn.includes("if (!curPanel || curPanel.hidden) run(\"layout.show\""), "tabs-names must skip redundant layout.show when sidebar already visible");
  assert.ok(tn.includes("shouldAutoHidePanelOnTab") && tn.indexOf("shouldAutoHidePanelOnTab") < tn.indexOf("run(\"tab.select\", { id: c.id })"), "tabs-names release() must hide conflicting sidebar synchronously BEFORE tab.select");

  const fe = fs.readFileSync(path.join(modsDir, "file-explorer/main.js"), "utf8");
  assert.ok(fe.includes("d.planLru"), "file-explorer must use multi-entry LRU cache for Docs tab switching");
  assert.ok(fe.includes('if (this.doc.mode === mode) return;'), "file-explorer setViewMode must no-op on active tab click");
  assert.ok(fe.includes('.id("files")') && fe.includes(".overflow_hidden().bg(t.background)"), "file-explorer must paint opaque t.background in sidebar");

  const ps = fs.readFileSync(path.join(modsDir, "project-search/main.js"), "utf8");
  assert.ok(ps.includes('.id("project-search")') && ps.includes(".overflow_hidden().bg(t.background)"), "project-search must paint opaque t.background in sidebar");

  for (const [mod, token] of [
    ["git-panel/main.js", "gitSizeCache"],
    ["session-manager/main.js", "cacheState.sizeByMode"],
    ["prompt-manager/main.js", "cacheState.sizeByMode"],
    ["scheduler/main.js", "schedCache.sizeByMode"],
  ]) {
    const src = fs.readFileSync(path.join(modsDir, mod), "utf8");
    assert.ok(src.includes(token), `${mod} must seed Frame-1 width from ${token}`);
    assert.ok(!src.includes("wide = (this.size?.width ?? 0) / zoom"), `${mod} must not default Frame-1 width to 0`);
  }
});

// GI16: a terminal sitting in bare $HOME inside a repo space must follow the space's project folder
// so Git Panel matches the sidebar instead of falsely showing "Not a git repository".
test("GI16: resolveWorkspaceLocation falls back to sibling project cwd when active pane is in bare $HOME", () => {
  const repoDir = "/Users/me/projects/demo-repo";
  const space = {
    id: "sp-home-repo",
    folder: "/Users/me",
    machine: null,
    tabs: [
      { id: "tab-shell", active: false },
      { id: "tab-agent-repo", active: false },
      { id: "tab-agent-home", active: true },
    ],
  };
  const allPanes = [
    { pane: "p-shell", tab: "tab-shell", terminal: "t1", cwd: repoDir, mod: null },
    { pane: "p-agent-repo", tab: "tab-agent-repo", terminal: "t2", cwd: repoDir, mod: null },
    { pane: "p-agent-home", tab: "tab-agent-home", terminal: "t3", cwd: "/Users/me", mod: null },
  ];
  const heldByTab = new Map();
  const heldBySpace = new Map();

  // Exact live repro: active terminal is in $HOME, sibling terminals are in demo-repo.
  const atHomeAgent = resolveWorkspaceLocation({
    space,
    allPanes,
    focused: { pane: "p-agent-home", tab: "tab-agent-home", cwd: "/Users/me" },
    heldByTab,
    heldBySpace,
    homeDir: "/Users/me",
  });
  assert.equal(atHomeAgent.on, null);
  assert.equal(atHomeAgent.cwd, repoDir, "terminal in bare $HOME must resolve to sibling repo cwd in same space");

  // Genuine $HOME-only space stays at $HOME (shows "Not a git repository", never leaks from another space).
  const homeOnlySpace = { id: "sp-plain", folder: "/Users/me", machine: null, tabs: [{ id: "tab-only", active: true }] };
  const homeOnlyPanes = [
    { pane: "p-only", tab: "tab-only", terminal: "t9", cwd: "/Users/me", mod: null },
    { pane: "p-other", tab: "tab-shell", terminal: "t1", cwd: repoDir, mod: null },
  ];
  const atPlain = resolveWorkspaceLocation({
    space: homeOnlySpace,
    allPanes: homeOnlyPanes,
    focused: { pane: "p-only", tab: "tab-only", cwd: "/Users/me" },
    heldByTab: new Map(),
    heldBySpace: new Map(),
    homeDir: "/Users/me",
  });
  assert.equal(atPlain.cwd, "/Users/me", "must not leak sibling cwd across spaces");

  // Explicit non-broad non-repo directory (e.g. /tmp/plain) stays as-is.
  const atTmp = resolveWorkspaceLocation({
    space,
    allPanes: [
      { pane: "p-shell", tab: "tab-shell", terminal: "t1", cwd: repoDir, mod: null },
      { pane: "p-agent-home", tab: "tab-agent-home", terminal: "t3", cwd: "/tmp/plain", mod: null },
    ],
    focused: { pane: "p-agent-home", tab: "tab-agent-home", cwd: "/tmp/plain" },
    heldByTab: new Map(),
    heldBySpace: new Map(),
    homeDir: "/Users/me",
  });
  assert.equal(atTmp.cwd, "/tmp/plain", "explicit non-home directory must not be overridden by sibling");

  // Custom homeDir (not matching /Users/<x>) is honored for local spaces only.
  const customLoc = resolveWorkspaceLocation({
    space: { id: "sp-custom", folder: "/srv/dev", machine: null, tabs: [{ id: "ta" }, { id: "tb" }] },
    allPanes: [
      { pane: "pa", tab: "ta", terminal: "t1", cwd: "/srv/dev/app", mod: null },
      { pane: "pb", tab: "tb", terminal: "t2", cwd: "/srv/dev", mod: null },
    ],
    focused: { pane: "pb", tab: "tb", cwd: "/srv/dev" },
    homeDir: "/srv/dev",
  });
  assert.equal(customLoc.cwd, "/srv/dev/app");

  // Remote SSH space in /Users/<remote> also falls back to same-space sibling repo without using local homeDir.
  const remoteLoc = resolveWorkspaceLocation({
    space: { id: "box/sp1", folder: "/Users/remote", machine: "box", tabs: [{ id: "box/t1" }, { id: "box/t2" }] },
    allPanes: [
      { pane: "box/p1", tab: "box/t1", terminal: "box/t1", cwd: "/Users/remote/work/repo", mod: null },
      { pane: "box/p2", tab: "box/t2", terminal: "box/t2", cwd: "/Users/remote", mod: null },
    ],
    focused: { pane: "box/p2", tab: "box/t2", cwd: "/Users/remote" },
    homeDir: "",
  });
  assert.equal(remoteLoc.on, "box");
  assert.equal(remoteLoc.cwd, "/Users/remote/work/repo");
});
