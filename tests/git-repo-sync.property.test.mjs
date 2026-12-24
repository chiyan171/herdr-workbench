import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  deleteForgeProfile,
  maskForgeToken,
  normalizeForgeConfig,
  normalizeGitlabRepo,
  recordSyncDirectory,
  resolveRepoCloneUrl,
  selectForgeProfile,
  upsertForgeProfile,
} from "../overlay/mods/git-panel/forge-core.js";
import {
  buildGitAuthEnv,
  executeRepoSync,
  inspectSyncTarget,
  sanitizeSecret,
} from "../overlay/mods/git-panel/repo-sync.mjs";

function gitSync(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 15000 }).trim();
}

function createTempBareRemote() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-repo-sync-test-"));
  const bare = path.join(base, "remote.git");
  const seed = path.join(base, "seed");
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(seed, { recursive: true });
  gitSync(bare, ["init", "--bare", "--initial-branch=master"]);
  gitSync(seed, ["init", "--initial-branch=master"]);
  gitSync(seed, ["config", "user.email", "test@example.com"]);
  gitSync(seed, ["config", "user.name", "Test User"]);
  fs.writeFileSync(path.join(seed, "README.md"), "# demo\n", "utf8");
  gitSync(seed, ["add", "README.md"]);
  gitSync(seed, ["commit", "-m", "init master"]);
  gitSync(seed, ["remote", "add", "origin", bare]);
  gitSync(seed, ["push", "-u", "origin", "master"]);

  gitSync(seed, ["checkout", "-b", "dev"]);
  fs.writeFileSync(path.join(seed, "dev.txt"), "dev-v1\n", "utf8");
  gitSync(seed, ["add", "dev.txt"]);
  gitSync(seed, ["commit", "-m", "dev v1"]);
  gitSync(seed, ["push", "-u", "origin", "dev"]);

  gitSync(seed, ["checkout", "-b", "feat/sync-ui"]);
  fs.writeFileSync(path.join(seed, "feat.txt"), "feat-v1\n", "utf8");
  gitSync(seed, ["add", "feat.txt"]);
  gitSync(seed, ["commit", "-m", "feat v1"]);
  gitSync(seed, ["push", "-u", "origin", "feat/sync-ui"]);

  gitSync(seed, ["checkout", "master"]);
  return { base, bare, seed };
}

test("RS1: v1->v2 multi-profile config migration, CRUD, switching, token masking, and sync history", () => {
  const fakeGlA = ["glpat", "secret1234567890"].join("-");
  const fakeGlB = ["glpat", "client99998888"].join("-");
  // Legacy v1 migration preserves all fields and synthesizes profile 0
  const v1 = normalizeForgeConfig({
    v: 1,
    gitlab: { host: "https://gitlab.example.com/", token: fakeGlA, proxy: "socks5://127.0.0.1:10880", defaultMergeMethod: "squash" },
  });
  assert.equal(v1.v, 2);
  assert.equal(v1.gitlab.host, "gitlab.example.com");
  assert.equal(v1.gitlab.token, fakeGlA);
  assert.equal(v1.gitlab.profiles.length, 1);
  assert.equal(v1.gitlab.activeProfileId, v1.gitlab.profiles[0].id);

  // Add second GitLab profile and switch between them
  const added = upsertForgeProfile(v1.gitlab, {
    id: "client-gl",
    name: "客户 GitLab",
    host: "git.client.example",
    token: fakeGlB,
    preferredProtocol: "ssh",
  });
  assert.equal(added.profiles.length, 2);
  assert.equal(added.activeProfileId, "client-gl");
  assert.equal(added.host, "git.client.example");
  assert.equal(added.token, fakeGlB);
  assert.equal(added.preferredProtocol, "ssh");

  // Switch back to first profile
  const switched = selectForgeProfile(added, v1.gitlab.profiles[0].id);
  assert.equal(switched.host, "gitlab.example.com");
  assert.equal(switched.token, fakeGlA);

  // Delete profiles never leaves 0 profiles
  const afterDel1 = deleteForgeProfile(switched, "client-gl");
  assert.equal(afterDel1.profiles.length, 1);
  const afterDelLast = deleteForgeProfile(afterDel1, afterDel1.profiles[0].id);
  assert.equal(afterDelLast.profiles.length, 1);
  assert.equal(afterDelLast.token, "");

  // Token masking never leaks full secret
  assert.equal(maskForgeToken(fakeGlA), "glpat-••••••7890");
  assert.equal(maskForgeToken("short"), "••••••");
  assert.equal(maskForgeToken(""), "");

  // Sync directory history dedupes and caps at 6
  let h = switched;
  for (let i = 1; i <= 8; i++) h = recordSyncDirectory(h, `/tmp/ws-${i}/`);
  assert.equal(h.defaultSyncDir, "/tmp/ws-8");
  assert.equal(h.syncHistory.length, 6);
  assert.equal(h.syncHistory[0], "/tmp/ws-8");
});

test("RS2: buildGitAuthEnv injects ephemeral GIT_CONFIG_COUNT only for HTTPS and sanitizeSecret strips raw & base64 tokens", () => {
  const secret = ["glpat", "SuperSecretToken98765"].join("-");
  const envHttps = buildGitAuthEnv({
    provider: "gitlab",
    host: "gitlab.example.com",
    token: secret,
    proxy: "socks5://127.0.0.1:10880",
    cloneUrl: "https://gitlab.example.com/group/app.git",
  });
  assert.equal(envHttps.GIT_TERMINAL_PROMPT, "0");
  assert.equal(envHttps.GIT_CONFIG_COUNT, "1");
  assert.equal(envHttps.GIT_CONFIG_KEY_0, "http.https://gitlab.example.com/.extraHeader");
  assert.ok(envHttps.GIT_CONFIG_VALUE_0.startsWith("Authorization: Basic "));
  assert.equal(envHttps.HTTPS_PROXY, "socks5://127.0.0.1:10880");

  // SSH URL must NOT inject HTTP extraHeader
  const envSsh = buildGitAuthEnv({
    provider: "gitlab",
    host: "gitlab.example.com",
    token: secret,
    cloneUrl: "git@gitlab.example.com:group/app.git",
  });
  assert.equal(envSsh.GIT_CONFIG_COUNT, undefined);

  // sanitizeSecret redacts raw token and base64 encoding
  const b64 = Buffer.from(`oauth2:${secret}`, "utf8").toString("base64");
  const red = sanitizeSecret(`fatal: ${secret} header=${b64}`, secret);
  assert.ok(!red.includes(secret));
  assert.ok(!red.includes(b64));

  // Repo clone URL resolution
  const repo = normalizeGitlabRepo({
    path_with_namespace: "group/sub/app",
    name: "app",
    default_branch: "master",
    web_url: "https://gitlab.example.com/group/sub/app",
    http_url_to_repo: "https://gitlab.example.com/group/sub/app.git",
    ssh_url_to_repo: "git@gitlab.example.com:group/sub/app.git",
  }, "gitlab.example.com");
  assert.equal(resolveRepoCloneUrl(repo, {}, "https"), "https://gitlab.example.com/group/sub/app.git");
  assert.equal(resolveRepoCloneUrl(repo, {}, "ssh"), "git@gitlab.example.com:group/sub/app.git");

  // Of the repository in front only its name is known. It says the server, whatever server the active account is for.
  for (const [provider, spec, host, https, ssh] of [
    ["github", "o/r", "ghe.example.com", "https://github.com/o/r.git", "git@github.com:o/r.git"],
    ["github", "ghe.example.com/o/r", "github.com", "https://ghe.example.com/o/r.git", "git@ghe.example.com:o/r.git"],
    ["gitlab", "gitlab.com/a/b/c", "gitlab.example.com", "https://gitlab.com/a/b/c.git", "git@gitlab.com:a/b/c.git"],
    ["gitlab", "gitlab.example.com:8443/a/b", "", "https://gitlab.example.com:8443/a/b.git", "git@gitlab.example.com:a/b.git"],
    ["gitlab", "a/b", "", "https://gitlab.com/a/b.git", "git@gitlab.com:a/b.git"],
  ]) {
    assert.deepEqual(["https", "ssh"].map((p) => resolveRepoCloneUrl({ provider, spec, name: "x" }, { host }, p)), [https, ssh], spec);
  }
  assert.equal(resolveRepoCloneUrl({ provider: "github", spec: "" }, {}), "");
});

test("RS3: real Git E2E — default sync (--single-branch) then upgrade same folder to full sync (all local branches)", async () => {
  const { base, bare } = createTempBareRemote();
  const destRoot = path.join(base, "local-root");
  try {
    // 1. Default sync (single branch: master)
    const r1 = await executeRepoSync({
      provider: "gitlab",
      cloneUrl: bare,
      parentDir: destRoot,
      folderName: "my-app",
      mode: "default",
      branch: "master",
    });
    assert.equal(r1.ok, true, r1.error);
    assert.equal(r1.action, "clone");
    assert.equal(r1.currentBranch, "master");
    assert.equal(r1.localBranchCount, 1);

    // 2. Upgrade the SAME local repo to full sync -> all 3 remote branches become local branches
    const r2 = await executeRepoSync({
      provider: "gitlab",
      cloneUrl: bare,
      parentDir: destRoot,
      folderName: "my-app",
      mode: "full",
    });
    assert.equal(r2.ok, true, r2.error);
    assert.equal(r2.action, "update");
    assert.equal(r2.localBranchCount, 3);
    assert.ok(r2.createdBranches.includes("dev"));
    assert.ok(r2.createdBranches.includes("feat/sync-ui"));

    // Verify local checkout of synced branch works immediately without network
    const localBranches = gitSync(r2.targetDir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split(/\r?\n/);
    assert.deepEqual(localBranches.sort(), ["dev", "feat/sync-ui", "master"]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("RS4: real Git E2E — protects dirty worktree on current branch while fast-forwarding clean branches & blocks non-git conflict", async () => {
  const { base, bare, seed } = createTempBareRemote();
  const destRoot = path.join(base, "local-root");
  try {
    // Initial full clone
    const r1 = await executeRepoSync({
      provider: "gitlab",
      cloneUrl: bare,
      parentDir: destRoot,
      folderName: "safe-app",
      mode: "full",
    });
    assert.equal(r1.ok, true, r1.error);
    assert.equal(r1.localBranchCount, 3);

    // Push new commits to remote master & dev
    gitSync(seed, ["checkout", "master"]);
    fs.writeFileSync(path.join(seed, "README.md"), "# demo v2\n", "utf8");
    gitSync(seed, ["add", "README.md"]);
    gitSync(seed, ["commit", "-m", "master v2"]);
    gitSync(seed, ["push", "origin", "master"]);

    gitSync(seed, ["checkout", "dev"]);
    fs.writeFileSync(path.join(seed, "dev.txt"), "dev-v2\n", "utf8");
    gitSync(seed, ["add", "dev.txt"]);
    gitSync(seed, ["commit", "-m", "dev v2"]);
    gitSync(seed, ["push", "origin", "dev"]);

    // Make local uncommitted change on master
    const localReadme = path.join(r1.targetDir, "README.md");
    fs.writeFileSync(localReadme, "# LOCAL UNCOMMITTED WORK\n", "utf8");

    // Run full incremental sync
    const r2 = await executeRepoSync({
      provider: "gitlab",
      cloneUrl: bare,
      parentDir: destRoot,
      folderName: "safe-app",
      mode: "full",
    });
    assert.equal(r2.ok, true, r2.error);
    assert.ok(r2.updatedBranches.includes("dev"), "clean non-current branch dev must fast-forward");
    assert.ok(r2.skippedBranches.some((s) => s.branch === "master" && s.reason === "dirty-worktree"), "dirty master must be skipped safely");
    assert.equal(fs.readFileSync(localReadme, "utf8"), "# LOCAL UNCOMMITTED WORK\n", "uncommitted work must remain intact");

    // Non-empty non-git directory conflict guard
    const conflictDir = path.join(destRoot, "not-a-repo");
    fs.mkdirSync(conflictDir, { recursive: true });
    fs.writeFileSync(path.join(conflictDir, "important.txt"), "keep me", "utf8");
    const insp = await inspectSyncTarget(destRoot, "not-a-repo");
    assert.equal(insp.status, "conflict");
    const blocked = await executeRepoSync({
      provider: "gitlab",
      cloneUrl: bare,
      parentDir: destRoot,
      folderName: "not-a-repo",
      mode: "default",
    });
    assert.equal(blocked.ok, false);
    assert.equal(fs.readFileSync(path.join(conflictDir, "important.txt"), "utf8"), "keep me");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("RS5: pr-view wires masked token input, multi-profile switcher, folder picker, and post-sync Space open", () => {
  const src = fs.readFileSync(path.resolve("overlay/mods/git-panel/pr-view.js"), "utf8");
  assert.ok(src.includes("this.cfgToken.set_masked?.(true)"), "Token input must default to masked");
  assert.ok(src.includes("switchProfile(ctx, p.id, cx)"), "Multi-profile quick switcher must be wired");
  assert.ok(src.includes("pickSyncParentDir(cx)"), "Native folder picker must be wired");
  assert.ok(src.includes('run("space.new", { folder: res.targetDir, focus: true })'), "Post-sync open-as-Space must be wired");
});
