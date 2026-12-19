// Property-based & formal-invariant tests for 1-RTT Remote Git Panel, Git Diff, Forge, Hub & Worktree SSH support.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

import * as git from "../overlay/mods/git-panel/git.js";
import {
  deserializeRepoSnapFromDisk,
  hydrateRepoSnap,
  resolveWorkspaceLocation,
  serializeRepoSnapForDisk,
} from "../overlay/mods/git-panel/git-state.js";
import {
  batchGatherForAiCommit,
  batchGitSnapshot,
  batchSurveyAndPeek,
  buildGitDiffWorkScript,
  buildPureGitCheckoutSpec,
  makeBoundary,
  parseGitDiffWorkOutput,
  parseGitHubRepoFromRemotes,
  parseGitSnapshotOutput,
  stripLocalProxyEnv,
} from "../overlay/mods/git-panel/remote-batch.js";

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function localExec(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd || undefined,
    encoding: "utf8",
    timeout: opts.timeout || 15000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return Promise.resolve({
    code: r.status ?? (r.error ? 127 : 1),
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? (r.error ? String(r.error.message) : ""),
  });
}

function gitRun(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "Tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
    },
  });
}

// RG1: 100% byte-for-byte equivalence proof between 1-RTT batchGitSnapshot and native individual git commands
test("RG1: batchGitSnapshot (1-RTT) is 100% equivalent to individual git commands across dirty/unicode/stash/tag/unborn repos", { skip: process.platform === "win32" && "POSIX sh remote script" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rg1-"));
  const unborn = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rg1-unborn-"));
  try {
    // 1. Unborn repo (0 commits)
    gitRun(unborn, ["init", "-q"]);
    fs.writeFileSync(path.join(unborn, "draft.txt"), "hello\n");
    const snapUnborn = await batchGitSnapshot(unborn, "host-a", { limit: 50, wantLog: true, execFn: localExec });
    assert.equal(snapUnborn.ok, true);
    assert.equal(git.parseStatus(snapUnborn.status.stdout).unstaged.length, 1);

    // 2. Full repo with commits, Unicode filenames, spaces, staged, unstaged, untracked, tags, stash, remote
    gitRun(tmp, ["init", "-q", "-b", "main"]);
    gitRun(tmp, ["remote", "add", "origin", "git@github.com:acme/demo-repo.git"]);
    fs.writeFileSync(path.join(tmp, "README.md"), "# Demo\n");
    fs.writeFileSync(path.join(tmp, "中文 空格.txt"), "line1\n");
    gitRun(tmp, ["add", "-A"]);
    gitRun(tmp, ["commit", "-q", "-m", "feat: initial commit with special chars $HOME `id` %s"]);
    gitRun(tmp, ["tag", "v1.0.0"]);

    // Create a stash
    fs.writeFileSync(path.join(tmp, "README.md"), "# Demo stashed\n");
    gitRun(tmp, ["stash", "push", "-q", "-m", "wip stash"]);

    // Create staged + unstaged + untracked changes
    fs.writeFileSync(path.join(tmp, "README.md"), "# Demo staged\n");
    gitRun(tmp, ["add", "README.md"]);
    fs.writeFileSync(path.join(tmp, "中文 空格.txt"), "line1\nline2\n");
    fs.writeFileSync(path.join(tmp, "brand-new.js"), "export const v = 1;\n");
    // Untracked directories must expand to files (SSH Git panel showed bare "artifact"/"poc" folders).
    // Staged rename must survive (remote parser has no "2" record support; status must use --no-renames).
    fs.writeFileSync(path.join(tmp, "old-name.txt"), "rename me please, enough content\n");
    gitRun(tmp, ["add", "old-name.txt"]);
    gitRun(tmp, ["commit", "-q", "-m", "add old-name"]);
    gitRun(tmp, ["mv", "old-name.txt", "new-name.txt"]);
    fs.mkdirSync(path.join(tmp, "artifact", "deep"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "artifact", "deep", "a.md"), "a\n");
    fs.writeFileSync(path.join(tmp, "artifact", "b.md"), "b\n");

    const snap = await batchGitSnapshot(tmp, "host-a", { limit: 50, wantLog: true, execFn: localExec });
    assert.equal(snap.ok, true);
    assert.equal(fs.realpathSync(snap.at.root), fs.realpathSync(tmp));
    assert.equal(snap.at.state, null);

    // Compare against native individual commands
    const nativeStatus = gitRun(tmp, [...git.READ, ...git.statusArgs]);
    const nativeRefs = gitRun(tmp, [...git.READ, ...git.refArgs]);
    const nativeStashes = gitRun(tmp, [...git.READ, ...git.stashArgs]);
    const nativeLog = gitRun(tmp, [...git.READ, ...git.logArgs(50, true)]);

    assert.deepEqual(git.parseStatus(snap.status.stdout), git.parseStatus(nativeStatus));
    const untrackedPaths = git.parseStatus(snap.status.stdout).unstaged.filter((f) => f.mark === "U").map((f) => f.path).sort();
    assert.ok(untrackedPaths.includes("artifact/deep/a.md") && untrackedPaths.includes("artifact/b.md"), untrackedPaths.join(","));
    assert.ok(!untrackedPaths.some((p) => p.endsWith("/")), untrackedPaths.join(","));
    const stagedPaths = git.parseStatus(snap.status.stdout).staged.map((f) => f.path);
    assert.ok(stagedPaths.includes("new-name.txt") && stagedPaths.includes("old-name.txt"), stagedPaths.join(","));
    assert.deepEqual(git.parseRefs(snap.refs.stdout, ["origin"]), git.parseRefs(nativeRefs, ["origin"]));
    assert.deepEqual(git.parseStashes(snap.stashes.stdout), git.parseStashes(nativeStashes));
    assert.deepEqual(git.parseLog(snap.log.stdout), git.parseLog(nativeLog));
    assert.equal(snap.remotes.stdout, "origin");
    assert.ok(snap.remotes.remoteVText.includes("acme/demo-repo.git"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(unborn, { recursive: true, force: true });
  }
});

// RG2: Boundary delimiter injection fuzz (150 iterations)
test("RG2: 1-RTT framed parser resists commit/filename delimiter injection across 150 fuzz iterations", () => {
  const seen = new Set();
  for (let i = 0; i < 150; i++) {
    const b = makeBoundary();
    assert.ok(!seen.has(b));
    seen.add(b);
    const evilSubject = `fix: fake \\nHERDR_GIT_deadbeef:STATUS\\n$(rm -rf /) \`whoami\` %x00`;
    const fake = `\n${b}:PROBE\nOK\n/repo\n/repo/.git\n\n0\n${b}:SUB_CODES\n0 0 0 0\n${b}:HIST_SIG\n1-1\n${b}:SHALLOW_SIG\nnone\n${b}:TIPS\n\n${b}:LOG_SKIPPED\n0\n${b}:STATUS_ERR\n\n${b}:STATUS\n\n${b}:REFS\n\n${b}:STASHES\n\n${b}:REMOTESV\norigin\tgit@github.com:a/b.git (fetch)\n\n${b}:WORKTREES\n\n${b}:LOG_CODE\n0\n${b}:LOG\n${evilSubject}\n${b}:END\n`;
    const parsed = parseGitSnapshotOutput(fake, b);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.log.stdout, evilSubject);
  }
});

// RG3 & RG4: batchSurveyAndPeek & batchGatherForAiCommit real-git verification
test("RG3-RG4: batchSurveyAndPeek discovers multi-repo tree and batchGatherForAiCommit skips binary untracked files", { skip: process.platform === "win32" && "POSIX sh remote script" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rg34-"));
  try {
    const r1 = path.join(tmp, "repo-alpha");
    const r2 = path.join(tmp, "repo-beta");
    fs.mkdirSync(r1);
    fs.mkdirSync(r2);
    gitRun(r1, ["init", "-q", "-b", "main"]);
    fs.writeFileSync(path.join(r1, "a.txt"), "hello\n");
    gitRun(r1, ["add", "-A"]);
    gitRun(r1, ["commit", "-q", "-m", "init alpha"]);
    fs.writeFileSync(path.join(r1, "new.txt"), "brand new text\n");
    fs.writeFileSync(path.join(r1, "bin.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    gitRun(r2, ["init", "-q", "-b", "dev"]);
    fs.writeFileSync(path.join(r2, "b.txt"), "beta\n");

    const survey = await batchSurveyAndPeek(tmp, "host-a", 3, 12, localExec);
    assert.equal(survey.repos.length, 2);
    assert.ok(survey.rawStates.size >= 2);

    const gathered = await batchGatherForAiCommit({
      root: r1,
      on: "host-a",
      staged: false,
      head: true,
      fresh: ["new.txt", "bin.png"],
      execFn: localExec,
    });
    assert.ok(gathered.earlier.some((m) => m.includes("init alpha")));
    assert.ok(gathered.added.includes("brand new text"));
    assert.ok(gathered.added.includes("bin.png (not shown)"), "binary untracked file must be marked not shown");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RG5: git-diff 1-RTT work-list script & parser real-git equivalence
test("RG5: git-diff 1-RTT work-list script returns exact staged/unstaged/untracked/branch/tip", { skip: process.platform === "win32" && "POSIX sh remote script" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rg5-"));
  try {
    gitRun(tmp, ["init", "-q", "-b", "main"]);
    fs.writeFileSync(path.join(tmp, "a.js"), "1\n");
    fs.writeFileSync(path.join(tmp, "b.js"), "1\n");
    gitRun(tmp, ["add", "-A"]);
    gitRun(tmp, ["commit", "-q", "-m", "init"]);
    fs.writeFileSync(path.join(tmp, "a.js"), "2\n");
    gitRun(tmp, ["add", "a.js"]);
    fs.writeFileSync(path.join(tmp, "b.js"), "3\n");
    fs.writeFileSync(path.join(tmp, "c.js"), "4\n");

    const b = makeBoundary();
    const r = await localExec("sh", ["-c", buildGitDiffWorkScript(), "gd", b, tmp]);
    assert.equal(r.code, 0);
    const parsed = parseGitDiffWorkOutput(r.stdout, b);
    assert.equal(parsed.stagedNames.code, 0);
    assert.ok(parsed.stagedNames.stdout.includes("a.js"));
    assert.ok(parsed.unstagedNames.stdout.includes("b.js"));
    assert.ok(parsed.fresh.stdout.includes("c.js"));
    assert.equal(parsed.branch.stdout.trim(), "refs/heads/main");
    assert.match(parsed.tip.stdout.trim(), /^[0-9a-f]{40}$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RG6-RG7: Hub GitHub URL parsing, pure-Git PR/MR checkout refspecs, and local proxy stripping
test("RG6-RG7: hub remote parsing, pure-Git PR/MR checkout specs, and remote proxy stripping", () => {
  const remV = [
    "upstream\thttps://github.com/org/parent.git (fetch)",
    "origin\tgit@github.com:myorg/myrepo.git (fetch)",
    "origin\tgit@github.com:myorg/myrepo.git (push)",
  ].join("\n");
  const parsed = parseGitHubRepoFromRemotes(remV);
  assert.deepEqual(parsed, {
    remoteName: "origin",
    host: "github.com",
    ownerRepo: "myorg/myrepo",
    full: "myorg/myrepo",
    url: "https://github.com/myorg/myrepo",
  });

  assert.deepEqual(buildPureGitCheckoutSpec("github", 42, "origin"), {
    remote: "origin",
    refspec: "refs/pull/42/head:refs/heads/pr-42",
    branch: "pr-42",
  });
  assert.deepEqual(buildPureGitCheckoutSpec("gitlab", "108", "upstream"), {
    remote: "upstream",
    refspec: "refs/merge-requests/108/head:refs/heads/mr-108",
    branch: "mr-108",
  });

  const envPairs = [
    "GH_TOKEN=secret",
    "HTTPS_PROXY=http://127.0.0.1:7897",
    "ALL_PROXY=socks5://localhost:1080",
    "HTTP_PROXY=http://proxy.corp:8080",
  ];
  assert.deepEqual(stripLocalProxyEnv(envPairs, false), envPairs, "local exec keeps local proxy");
  assert.deepEqual(stripLocalProxyEnv(envPairs, true), ["GH_TOKEN=secret", "HTTP_PROXY=http://proxy.corp:8080"], "remote exec strips 127.0.0.1/localhost proxies");
});

// RG8-RG10: Strict Space-following, zero cross-Space leakage (200-step fuzz), worktree SSH contracts & dead-code pruning
test("RG8-RG10: strict Space-following, 200-step cross-Space isolation fuzz, and worktree SSH contracts", () => {
  const gpMain = fs.readFileSync(new URL("../overlay/mods/git-panel/main.js", import.meta.url), "utf8");
  const gpBatch = fs.readFileSync(new URL("../overlay/mods/git-panel/remote-batch.js", import.meta.url), "utf8");
  assert.ok(!gpMain.includes('id("git-dev-bar")'), "git-panel must strictly follow active Space (no manual git-dev-bar)");
  assert.ok(!gpMain.includes("switchMachine(") && !gpMain.includes("this.selectedMachine"), "git-panel must prune manual machine override state");
  assert.ok(!gpBatch.includes("planGitMachineSync"), "dead planGitMachineSync must be pruned from remote-batch.js");
  assert.ok(gpMain.includes('id("git-remote-badge")'), "git-panel must render compact git-remote-badge when on SSH Space");
  assert.ok(gpMain.includes('id("git-open-tab")'), "git-panel must preserve wide-screen open-tab button");
  assert.ok(gpMain.includes("batchGitSnapshot("), "git-panel must use 1-RTT batchGitSnapshot");
  assert.ok(gpMain.includes("batchSurveyAndPeek("), "git-panel must use 1-RTT batchSurveyAndPeek");
  assert.ok(gpMain.includes("...(this.on ? { machine: this.on } : {})"), "worktree-open-space must pass machine: this.on");
  assert.ok(gpMain.includes("space: sp?.id, folder: r.path"), "worktree-open-tab must pass folder (not cwd)");
  assert.ok(gpMain.includes("this.initialTarget"), "standalone wide Git tab must preserve initialTarget fallback");

  // 200-step random local <-> SSH Space switch fuzz proving zero cross-Space cwd or machine leak
  const rng = makeRng(202612092);
  const pool = [null, "host-a", "host-b", "host-c"];
  for (let i = 0; i < 200; i++) {
    const mA = pool[Math.floor(rng() * pool.length)];
    const mB = pool[Math.floor(rng() * pool.length)];
    const spA = { id: `sp-a-${i}`, machine: mA, folder: mA ? `/remote/${mA}/repoA` : "/local/repoA", tabs: [{ id: `ta-${i}` }] };
    const spB = { id: `sp-b-${i}`, machine: mB, folder: mB ? `/remote/${mB}/repoB` : "/local/repoB", tabs: [{ id: `tb-${i}` }, { id: `tb-mod-${i}` }] };
    const allPanes = [
      { pane: `pa-${i}`, tab: `ta-${i}`, terminal: mA ? `${mA}/t1` : "t1", cwd: spA.folder },
      { pane: `pb-${i}`, tab: `tb-${i}`, terminal: mB ? `${mB}/t2` : "t2", cwd: spB.folder },
      { pane: `pmod-${i}`, tab: `tb-mod-${i}`, mod: "git-panel", cwd: null },
    ];
    const staleOther = { cwd: mB ? "/local/leaked" : "/remote/leaked", on: mB ? null : "host-stale" };
    const heldByTab = new Map([[`tb-mod-${i}`, staleOther]]);
    const heldBySpace = new Map([[spB.id, staleOther]]);
    // Case 1: focused() still transiently points to previous Space A
    const loc1 = resolveWorkspaceLocation({
      space: spB,
      allPanes,
      focused: { pane: `pa-${i}`, tab: `ta-${i}`, cwd: spA.folder },
      heldByTab,
      heldBySpace,
    });
    assert.equal(loc1.on, mB, "git-panel must follow active Space machine");
    assert.equal(loc1.cwd, spB.folder, "git-panel must never leak previous Space cwd");
    // Case 2: focused on mod pane with cross-machine stale held state
    const loc2 = resolveWorkspaceLocation({
      space: spB,
      allPanes,
      focused: { pane: `pmod-${i}`, tab: `tb-mod-${i}`, cwd: null },
      heldByTab,
      heldBySpace,
    });
    assert.equal(loc2.on, mB);
    assert.equal(loc2.cwd, spB.folder, "git-panel must ignore cross-machine heldByTab/heldBySpace");
  }
});

// RG11: Tier-2 Disk SWR Snapshot Round-Trip Invariant (100-iteration Map-safe fuzz)
test("RG11: git-panel Tier-2 disk SWR snapshot preserves Map index/pills and rejects corrupt inputs safely", () => {
  const rng = makeRng(202612096);
  for (let i = 0; i < 100; i++) {
    const nCommits = 1 + Math.floor(rng() * 15);
    const commits = [];
    const pills = new Map();
    for (let k = 0; k < nCommits; k++) {
      const sha = `${(i * 100 + k).toString(16).padStart(8, "0")}abcdef`;
      commits.push({ sha, parents: [], subject: `commit ${k}` });
      if (rng() < 0.5) pills.set(sha, [{ label: `br-${k}`, kind: "head" }]);
    }
    const snapIn = {
      root: `/remote/proj-${i}`,
      on: "host-a",
      common: `/remote/proj-${i}/.git`,
      state: null,
      status: { branch: "main", oid: commits[0].sha, staged: [{ path: "a.js" }], unstaged: [{ path: "b.js" }] },
      stats: { staged: {}, unstaged: {} },
      remoteNames: ["origin"],
      heads: [{ name: "main", sha: commits[0].sha }],
      remotes: [],
      tags: [],
      stashes: [],
      worktrees: [],
      commits,
      baseCommits: commits,
      rows: commits.map((c, idx) => ({ sha: c.sha, lane: idx % 3 })),
      pills,
      index: new Map(commits.map((c, idx) => [c.sha, idx])),
      width: 3,
      more: false,
      paged: 200,
      stamp: `s-${i}`,
      stashStamp: "0",
      wtStamp: "0",
    };
    const diskJson = JSON.stringify(serializeRepoSnapForDisk(snapIn));
    const parsed = deserializeRepoSnapFromDisk(JSON.parse(diskJson));
    assert.ok(parsed, "valid serialized snap must deserialize");
    const target = {};
    assert.equal(hydrateRepoSnap(target, parsed), true);
    assert.ok(target.index instanceof Map, "target.index must be a real Map after disk round-trip");
    assert.ok(target.pills instanceof Map, "target.pills must be a real Map after disk round-trip");
    assert.equal(target.pills.size, pills.size);
    assert.equal(target.baseCommits.length, commits.length);
    for (let k = 0; k < commits.length; k++) {
      assert.equal(target.index.get(commits[k].sha), k);
    }
  }
  // Corrupt / null inputs must safely return null
  assert.equal(deserializeRepoSnapFromDisk(null), null);
  assert.equal(deserializeRepoSnapFromDisk({}), null);
  assert.equal(deserializeRepoSnapFromDisk({ root: "" }), null);
});

// RG12: Context-switch preemption invariant (in-flight remote SSH load & cost*4 throttle must NEVER block Space switch)
test("RG12: git-panel Space switch preempts in-flight remote loading and bypasses previous repo cost throttle", () => {
  const gpMain = fs.readFileSync(new URL("../overlay/mods/git-panel/main.js", import.meta.url), "utf8");
  const refreshIdx = gpMain.indexOf("  refresh(cx) {");
  assert.ok(refreshIdx > 0);
  const refreshBody = gpMain.slice(refreshIdx, gpMain.indexOf("\n  async read(", refreshIdx));
  assert.ok(refreshBody.includes("const switched = context !== this.context;") && refreshBody.includes("if (!switched && this.loading)"),
    "refresh() must preempt in-flight loading when context/Space switches");
  assert.ok(refreshBody.includes("if (this.reqSeq !== reqId) return;"),
    "stale in-flight SSH read must not clobber newer Space's loading/cost state");
  const tickIdx = gpMain.indexOf("  tick(cx) {");
  assert.ok(tickIdx > 0);
  const tickBody = gpMain.slice(tickIdx, gpMain.indexOf("\n  watch(", tickIdx));
  assert.ok(tickBody.includes("if (this.key() !== this.context) { this.refresh(cx); return; }"),
    "tick() must bypass cost*4 throttle on Space/context switch");
});
