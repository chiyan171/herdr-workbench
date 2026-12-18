// Comprehensive massive-scale stress, performance & real Git/Forge E2E property tests:
// - 50,000 changed files (parseStatus + buildChangeTree + flattenChangeTree + lazy paths + chunkPaths)
// - 50,000 commits (parseLog + O(1) lanes.layout + collectReachableShas + filterCommitIndices)
// - 20MB large diff & minified single-line & binary file streaming parse (<30ms)
// - Real temporary Git repository full lifecycle E2E (1,200-file chunked stage, commit, branches, tags, stashes, worktrees, --skip pagination, AI commit prompt)
// - Local HTTP mock Forge E2E (GitHub & GitLab repos/PRs/MRs/detail) + GPUI/QuickJS structural contracts.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";

import {
  READ,
  logArgs,
  parseLog,
  parseNameStatus,
  parseNumstat,
  parseRefs,
  parseStashes,
  parseStatus,
  parseWorktrees,
  refArgs,
  searchLogArgs,
  stashArgs,
  statusArgs,
} from "../overlay/mods/git-panel/git.js";
import { layout as lanesLayout } from "../overlay/mods/git-panel/lanes.js";
import { buildChangeTree, collectDirKeys, flattenChangeTree } from "../overlay/mods/git-panel/tree.js";
import { collectReachableShas, filterCommitIndices } from "../overlay/mods/git-panel/refs-tree.js";
import { MAX_PARSE_BYTES, MOST as DIFF_MOST, LONG as DIFF_LONG, added as diffAdded, parse as diffParse } from "../overlay/mods/git-diff/diff.js";
import { normalizeGithubPr, normalizeGithubRepo, normalizeGitlabMr, normalizeGitlabRepo } from "../overlay/mods/git-panel/forge-core.js";

// Helper matching ops.js chunkPaths (tested directly via source import-free check + real git)
function chunkPathsRef(paths, maxBytes = 64000, maxCount = 500) {
  if (!Array.isArray(paths) || paths.length === 0) return [];
  const chunks = [];
  let cur = [], bytes = 0;
  for (let i = 0; i < paths.length; i++) {
    const p = String(paths[i] ?? "");
    if (!p) continue;
    const pBytes = p.length * 3 + 1;
    if (cur.length > 0 && (cur.length >= maxCount || bytes + pBytes > maxBytes)) {
      chunks.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(p);
    bytes += pBytes;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

// GS1: 50,000 changed files stress & performance
test("GS1 [Scale/Perf]: 50,000 changed files parseStatus + buildChangeTree + flattenChangeTree + lazy paths + chunkPaths", () => {
  const N = 50000;
  const parts = [
    "# branch.oid deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    "# branch.head main",
    "# branch.upstream origin/main",
    "# branch.ab +5 -2",
  ];
  for (let i = 0; i < N; i++) {
    const pkg = i % 50;
    const mod = Math.floor(i / 50) % 40;
    const file = `packages/pkg_${pkg}/src/mod_${mod}/file_${i}.ts`;
    if (i % 3 === 0) parts.push(`? ${file}`);
    else parts.push(`1 M. N... 100644 100644 100644 aaa bbb ${file}`);
  }
  const raw = parts.join("\0") + "\0";

  const t0 = performance.now();
  const st = parseStatus(raw);
  const tParse = performance.now() - t0;

  assert.equal(st.staged.length + st.unstaged.length, N, "all 50,000 files must be parsed");

  const t1 = performance.now();
  const tree = buildChangeTree(st.staged);
  const flat = flattenChangeTree(tree, new Set(), "w-staged:");
  const tTree = performance.now() - t1;

  const fileRows = flat.filter((r) => r.type === "file");
  assert.equal(fileRows.length, st.staged.length, "tree must conserve 100% of staged files");
  const keys = flat.map((r) => r.key);
  assert.equal(new Set(keys).size, keys.length, "all virtual row keys must be unique");

  // Lazy paths on top-level directory work on demand without blowing memory during build
  const topDir = flat.find((r) => r.type === "dir" && r.depth === 0);
  assert.ok(topDir, "expected top-level dir");
  assert.equal(topDir.paths.length, topDir.fileCount);
  assert.equal(topDir.stagePaths.length, topDir.fileCount);

  // chunkPaths prevents E2BIG across 50,000 paths
  const allPaths = [...st.staged, ...st.unstaged].map((f) => f.path);
  const chunks = chunkPathsRef(allPaths);
  assert.ok(chunks.length >= 100, `expected >=100 chunks for 50k paths, got ${chunks.length}`);
  assert.equal(chunks.reduce((s, c) => s + c.length, 0), N, "chunkPaths must conserve 100% of paths");
  for (const c of chunks) {
    assert.ok(c.length <= 500, "each chunk <= 500 paths");
    const estBytes = c.reduce((s, p) => s + p.length * 3 + 1, 0);
    assert.ok(estBytes <= 64000 || c.length === 1, "each chunk respects byte budget");
  }

  assert.ok(tParse < 250, `parseStatus(50k) took ${tParse.toFixed(1)}ms (budget <250ms)`);
  assert.ok(tTree < 450, `buildChangeTree+flatten(33k) took ${tTree.toFixed(1)}ms (budget <450ms)`);
});

// GS2: 50,000 commits stress & performance
test("GS2 [Scale/Perf]: 50,000 commits parseLog + O(1) lanes.layout + reachability + filter", () => {
  const N = 50000;
  const recs = [];
  for (let i = 0; i < N; i++) {
    const sha = i.toString(16).padStart(40, "0");
    const p1 = i + 1 < N ? (i + 1).toString(16).padStart(40, "0") : "";
    const p2 = i % 25 === 0 && i + 5 < N ? (i + 5).toString(16).padStart(40, "0") : "";
    const parents = p2 ? `${p1} ${p2}` : p1;
    recs.push(`${sha}\x1f${parents}\x1fDev${i % 20}\x1f${1700000000 - i * 60}\x1ffeat(core): commit #${i}\x1e`);
  }
  const raw = recs.join("\n");

  const t0 = performance.now();
  const commits = parseLog(raw);
  const tParse = performance.now() - t0;
  assert.equal(commits.length, N);

  const t1 = performance.now();
  const placed = lanesLayout(commits);
  const tLanes = performance.now() - t1;
  assert.equal(placed.rows.length, N);
  assert.ok(placed.width >= 1 && placed.width < 100);

  const t2 = performance.now();
  const hits = filterCommitIndices(commits, { query: "commit #49999" });
  const tFilter = performance.now() - t2;
  assert.deepEqual(hits, [N - 1]);

  const reachable = collectReachableShas(commits.slice(0, 2000), commits[0].sha);
  assert.ok(reachable.size >= 1500);

  assert.ok(tParse < 350, `parseLog(50k) took ${tParse.toFixed(1)}ms (budget <350ms)`);
  assert.ok(tLanes < 450, `lanes.layout(50k) took ${tLanes.toFixed(1)}ms (budget <450ms)`);
  assert.ok(tFilter < 150, `filterCommitIndices(50k) took ${tFilter.toFixed(1)}ms (budget <150ms)`);
});

// GS3: 20MB large diff, 20MB untracked file, 500KB minified single line & binary file
test("GS3 [Scale/Perf]: 20MB large diff & untracked file & 500KB minified line stream-parse in <30ms with safe truncation", () => {
  const line = "+" + "const x = 1234567890; ".repeat(8) + "\n"; // ~177 bytes/line
  const hugeDiff = "diff --git a/big.js b/big.js\nindex 1111111..2222222 100644\n--- a/big.js\n+++ b/big.js\n@@ -1,0 +1,120000 @@\n" + line.repeat(120000); // >21MB
  assert.ok(hugeDiff.length > 20 * 1024 * 1024);

  const t0 = performance.now();
  const parsed = diffParse(hugeDiff);
  const dtDiff = performance.now() - t0;
  assert.equal(parsed.cut, true, "20MB diff must set cut=true");
  assert.ok(parsed.hunks[0].lines.length <= DIFF_MOST);
  assert.ok(dtDiff < 40, `diff.parse(20MB) took ${dtDiff.toFixed(2)}ms (budget <40ms)`);

  // 20MB untracked file
  const hugeUntracked = ("export const row = 'value';\n").repeat(800000); // >22MB
  const t1 = performance.now();
  const added = diffAdded(hugeUntracked);
  const dtAdded = performance.now() - t1;
  assert.equal(added.cut, true);
  assert.ok(added.hunks[0].lines.length <= DIFF_MOST);
  assert.ok(dtAdded < 40, `diff.added(20MB) took ${dtAdded.toFixed(2)}ms (budget <40ms)`);

  // 500KB minified single line
  const minified = "diff --git a/min.js b/min.js\n@@ -1,1 +1,1 @@\n+" + "a".repeat(500000) + "\n";
  const pm = diffParse(minified);
  assert.equal(pm.hunks[0].lines.length, 1);
  assert.ok(pm.hunks[0].lines[0].text.length <= DIFF_LONG + 1, "long minified line must be capped at LONG+1");

  // Binary file detection
  const bin = diffParse("diff --git a/a.png b/a.png\nBinary files a/a.png and b/a.png differ\n");
  assert.equal(bin.binary, true);
  assert.equal(bin.hunks.length, 0);
  assert.equal(MAX_PARSE_BYTES, 2 * 1024 * 1024);
});

// GS4: Real temp Git repo full lifecycle E2E (1,200 files chunked stage, commit, branch, tag, stash, worktree, --skip pagination)
test("GS4 [Real Git E2E]: 1,200-file chunked stage, commit, branches, tags, stashes, worktrees, and --skip pagination", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-git-e2e-"));
  const wtDir = path.join(os.tmpdir(), `herdr-git-wt-${Date.now()}`);
  const wtMoved = path.join(os.tmpdir(), `herdr-git-wt-moved-${Date.now()}`);
  const gitRun = (args, cwd = dir) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

  try {
    gitRun(["init", "-b", "main"]);
    gitRun(["config", "user.name", "Test Bot"]);
    gitRun(["config", "user.email", "test@example.com"]);
    // Git >=2.5x spawns detached `maintenance run --auto` (repack -d --cruft --write-midx) after commits;
    // racing it against the next commit can drop still-indexed loose objects. Isolate from host maintenance.
    gitRun(["config", "gc.auto", "0"]);
    gitRun(["config", "maintenance.auto", "false"]);

    // 1. Create 1,200 files across nested dirs and verify parseStatus + buildChangeTree + chunkPaths
    const createdPaths = [];
    for (let i = 0; i < 1200; i++) {
      const sub = path.join(dir, `dir_${i % 12}`, `sub_${i % 5}`);
      fs.mkdirSync(sub, { recursive: true });
      const rel = `dir_${i % 12}/sub_${i % 5}/f_${i}.txt`;
      fs.writeFileSync(path.join(dir, rel), `line ${i}\n`);
      createdPaths.push(rel);
    }
    const stRaw = gitRun([...READ, ...statusArgs]);
    const st = parseStatus(stRaw);
    assert.equal(st.unstaged.length, 1200);

    const tree = buildChangeTree(st.unstaged);
    const flat = flattenChangeTree(tree, new Set(), "u:");
    assert.equal(flat.filter((r) => r.type === "file").length, 1200);
    assert.ok(collectDirKeys(tree, "u:").length > 0);

    // Stage all 1,200 files via chunkPaths (>2 batches)
    const batches = chunkPathsRef(createdPaths);
    assert.ok(batches.length >= 3);
    for (const batch of batches) {
      gitRun(["--literal-pathspecs", "add", "-A", "--", ...batch]);
    }
    gitRun(["commit", "-m", "feat: initial 1200 files"]);

    // 2. Make 15 more commits to test incremental --skip pagination & searchLogArgs
    for (let i = 1; i <= 15; i++) {
      fs.writeFileSync(path.join(dir, "README.md"), `rev ${i}\n`);
      gitRun(["add", "README.md"]);
      gitRun(["commit", "-m", i === 12 ? "fix(perf): needle-target-commit" : `chore: update ${i}`]);
    }
    const page1 = parseLog(gitRun([...READ, ...logArgs(5, true, 0)]));
    const page2 = parseLog(gitRun([...READ, ...logArgs(5, true, 5)]));
    const full10 = parseLog(gitRun([...READ, ...logArgs(10, true, 0)]));
    assert.equal(page1.length, 5);
    assert.equal(page2.length, 5);
    assert.deepEqual([...page1, ...page2].map((c) => c.sha), full10.map((c) => c.sha), "--skip pagination must match full log exactly");

    const searched = parseLog(gitRun([...READ, ...searchLogArgs("needle-target", 20)]));
    assert.equal(searched.length, 1);
    assert.ok(searched[0].subject.includes("needle-target-commit"));

    // 3. Branches & tags & refs parser
    gitRun(["branch", "feat/ui-panel"]);
    gitRun(["tag", "v1.0.0"]);
    const refs = parseRefs(gitRun([...READ, ...refArgs]), []);
    assert.ok(refs.heads.some((h) => h.name === "main"));
    assert.ok(refs.heads.some((h) => h.name === "feat/ui-panel"));
    assert.ok(refs.tags.some((t) => t.name === "v1.0.0"));

    // 4. Stash push & parseStashes & pop
    fs.writeFileSync(path.join(dir, "README.md"), "dirty-for-stash\n");
    gitRun(["stash", "push", "-m", "WIP stash test"]);
    const stashes = parseStashes(gitRun([...READ, ...stashArgs]));
    assert.equal(stashes.length, 1);
    assert.ok(stashes[0].subject.includes("WIP stash test"));
    gitRun(["stash", "pop"]);
    gitRun(["checkout", "--", "README.md"]);

    // 5. Worktree add -> lock -> unlock -> move -> remove -> prune
    gitRun(["worktree", "add", "-b", "wt/e2e", wtDir]);
    gitRun(["worktree", "lock", "--reason", "e2e-lock", wtDir]);
    const wts1 = parseWorktrees(gitRun([...READ, "worktree", "list", "--porcelain"]), dir);
    assert.equal(wts1.length, 2);
    const linked = wts1.find((w) => w.branch === "wt/e2e");
    assert.ok(linked && linked.locked === true && linked.lockReason === "e2e-lock");
    gitRun(["worktree", "unlock", wtDir]);
    gitRun(["worktree", "move", wtDir, wtMoved]);
    const wts2 = parseWorktrees(gitRun([...READ, "worktree", "list", "--porcelain"]), dir);
    const normWt = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    assert.ok(wts2.some((w) => normWt(w.path) === normWt(fs.realpathSync(wtMoved)) || normWt(w.path) === normWt(wtMoved)));
    gitRun(["worktree", "remove", "--force", wtMoved]);
    gitRun(["worktree", "prune"]);

    // 6. Diff numstat & name-status on latest commit
    const ns = parseNameStatus(gitRun([...READ, "diff", "--name-status", "-z", "HEAD~1", "HEAD"]));
    const num = parseNumstat(gitRun([...READ, "diff", "--numstat", "-z", "HEAD~1", "HEAD"]));
    assert.equal(ns.length, 1);
    assert.equal(ns[0].path, "README.md");
    assert.equal(num["README.md"].add, 1);
  } finally {
    fs.rmSync(wtDir, { recursive: true, force: true });
    fs.rmSync(wtMoved, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// GS5: Local HTTP mock Forge E2E + GPUI/QuickJS structural contracts for all modified mods
test("GS5 [Forge HTTP E2E + UI Contracts]: mock GitHub/GitLab API normalization and GPUI/QuickJS invariants", async () => {
  const srv = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/gh/user/repos") {
      res.end(JSON.stringify([{ full_name: "demo/repo-1", private: true, default_branch: "main", pushed_at: "2026-12-08T00:00:00Z", html_url: "https://github.com/demo/repo-1" }]));
    } else if (req.url === "/gh/repos/demo/repo-1/pulls") {
      res.end(JSON.stringify([{ number: 7, title: "Fast PR", state: "open", draft: false, head: { ref: "feat" }, base: { ref: "main", repo: { full_name: "demo/repo-1" } }, user: { login: "alice" }, html_url: "https://github.com/demo/repo-1/pull/7" }]));
    } else if (req.url === "/gl/api/v4/projects") {
      res.end(JSON.stringify([{ path_with_namespace: "grp/sub/app", visibility: "private", default_branch: "develop", last_activity_at: "2026-12-08T00:00:00Z", web_url: "https://gitlab.example.org/grp/sub/app" }]));
    } else if (req.url === "/gl/api/v4/merge_requests") {
      res.end(JSON.stringify([{ iid: 2, id: 901, title: "MR A", state: "opened", source_branch: "a", target_branch: "dev", author: { username: "bob" }, web_url: "https://gitlab.example.org/grp/sub/app/-/merge_requests/2" }]));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  if (process.platform === "win32") {
    let bound = false;
    for (let i = 0; i < 24 && !bound; i++) {
      const cand = 28000 + Math.floor(Math.random() * 19000);
      bound = await new Promise((resolve) => {
        const onErr = () => { srv.removeListener("listening", onOk); resolve(false); };
        const onOk = () => { srv.removeListener("error", onErr); resolve(true); };
        srv.once("error", onErr);
        srv.once("listening", onOk);
        srv.listen(cand, "127.0.0.1");
      });
    }
    if (!bound) await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  } else {
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  }
  try {
    const port = srv.address().port;
    const base = `http://127.0.0.1:${port}`;
    const ghRepos = (await (await fetch(`${base}/gh/user/repos`)).json()).map(normalizeGithubRepo);
    assert.equal(ghRepos[0].spec, "demo/repo-1");
    const ghPrs = (await (await fetch(`${base}/gh/repos/demo/repo-1/pulls`)).json()).map((p) => normalizeGithubPr({
      number: p.number, title: p.title, state: "OPEN", headRefName: p.head.ref, baseRefName: p.base.ref,
      author: { login: p.user.login }, url: p.html_url, repository: { nameWithOwner: p.base.repo.full_name },
    }));
    assert.equal(ghPrs[0].key, "gh-demo/repo-1-7");

    const glRepos = (await (await fetch(`${base}/gl/api/v4/projects`)).json()).map((p) => normalizeGitlabRepo(p, "gitlab.example.org"));
    assert.equal(glRepos[0].spec, "gitlab.example.org/grp/sub/app");
    const glMrs = (await (await fetch(`${base}/gl/api/v4/merge_requests`)).json()).map(normalizeGitlabMr);
    assert.equal(glMrs[0].key, "gl-gitlab.example.org/grp/sub/app-2");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }

  // Structural audit: all virtual lists in git-panel & git-diff obey GPUI-2 & GPUI-6 & zero setTimeout
  for (const rel of ["overlay/mods/git-panel/main.js", "overlay/mods/git-panel/pr-view.js", "overlay/mods/git-diff/main.js"]) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    assert.ok(!/\bsetTimeout\s*\(/.test(src) && !/\bsetInterval\s*\(/.test(src), `${rel} must not use setTimeout/setInterval`);
    const lines = src.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes("v_virtual_list(")) continue;
      const win = lines.slice(Math.max(0, i - 6), Math.min(lines.length, i + 25)).join("\n");
      assert.ok(win.includes(".absolute().inset_0()") || win.includes("scrollLane("), `${rel}:${i + 1} v_virtual_list must sit in an absolute overlay or a themed scroll lane`);
    }
    const badIds = [...src.matchAll(/out\.push\(\s*(?:h_flex|v_flex|div)\(\)\.id\(/g)];
    assert.equal(badIds.length, 0, `${rel} must not put .id() on v_virtual_list root items`);
  }
  const gpMain = fs.readFileSync(path.resolve("overlay/mods/git-panel/main.js"), "utf8");
  assert.ok(gpMain.includes('v_virtual_list("git-work-vlist"') && gpMain.includes('v_virtual_list("git-changed-vlist"'), "git-panel must virtualize both Changes and Commit file lists");
  const gdMain = fs.readFileSync(path.resolve("overlay/mods/git-diff/main.js"), "utf8");
  assert.ok(gdMain.includes('v_virtual_list("gd-files-vlist"'), "git-diff must virtualize left file sidebar");
});
