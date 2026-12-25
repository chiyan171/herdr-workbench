import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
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
} from "../overlay/mods/git-panel/forge-core.js";
import {
  buildGitAuthEnv,
  executeRepoSync,
  inspectSyncTarget,
  sanitizeSecret,
} from "../overlay/mods/git-panel/repo-sync.mjs";
import { mulberry32 } from "./fuzz-rng.mjs";
import { certificate } from "./tls.mjs";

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

  // Two GitLab profiles, and switching between them
  const second = { id: "client-gl", name: "客户 GitLab", host: "git.client.example", token: fakeGlB, preferredProtocol: "ssh" };
  const added = selectForgeProfile(normalizeForgeConfig({ v: 2, gitlab: { ...v1.gitlab, profiles: [...v1.gitlab.profiles, second] } }).gitlab, "client-gl");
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
  // As git reads it: whose name and password it has for an address, without asking a person.
  const asked = (env, host) => spawnSync("git", ["credential", "fill"], { input: `protocol=https\nhost=${host}\n\n`, encoding: "utf8", env: { ...env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_ASKPASS: "" } }).stdout;
  assert.match(asked(envHttps, "gitlab.example.com"), new RegExp(`^username=oauth2\\npassword=${secret}$`, "m"));
  assert.equal(asked(envHttps, "gitlab.example.com:8443"), "");
  assert.equal(asked(envHttps, "evil.test"), "");
  assert.equal(envHttps.HTTPS_PROXY, "socks5://127.0.0.1:10880");

  // An address that only looks like the server's
  for (const cloneUrl of ["https://gitlab.example.com:x@evil.test/a.git", "https://evil.test/a.git", "https://gitlab.example.com:8443/a.git", "http://evil.test/a.git"]) {
    const env = buildGitAuthEnv({ provider: "gitlab", host: "gitlab.example.com", token: secret, cloneUrl });
    assert.ok(!Object.values(env).some((v) => v.includes(secret)), cloneUrl);
  }

  // SSH URL must NOT inject the token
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

test("RS2b: git asks the account's server over https, and a server it is sent on to gets no token", async (t) => {
  const { base, bare } = createTempBareRemote();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const got = [], tls = certificate(base), serve = async (name, answer) => {
    const s = https.createServer(tls, (q, r) => { got.push([name, q.method, q.headers.authorization ? Buffer.from(q.headers.authorization.slice(6), "base64").toString() : null]); answer(q, r); });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    t.after(() => { s.close(); s.closeAllConnections(); });
    return `127.0.0.1:${s.address().port}`;
  };
  const repo = (q, r) => {
    const refs = q.url.includes("info/refs"), p = spawn("git", ["upload-pack", "--stateless-rpc", ...(refs ? ["--advertise-refs"] : []), bare]);
    r.writeHead(200, { "content-type": `application/x-git-upload-pack-${refs ? "advertisement" : "result"}` });
    if (refs) r.write("001e# service=git-upload-pack\n0000");
    q.pipe(p.stdin); p.stdout.pipe(r);
  };
  const other = await serve("other", repo);
  const own = await serve("own", (q, r) => (q.url.startsWith("/moved") ? r.writeHead(302, { location: `https://${other}${q.url}` }).end()
    : q.headers.authorization ? repo(q, r) : r.writeHead(401, { "www-authenticate": "Basic realm=x" }).end()));
  process.env.GIT_SSL_NO_VERIFY = "1";
  t.after(() => { delete process.env.GIT_SSL_NO_VERIFY; });
  const sync = (cloneUrl, folderName) => { got.length = 0; return executeRepoSync({ provider: "gitlab", host: own, token: "FAKE-TOKEN", cloneUrl, parentDir: base, folderName }); };

  const moved = await sync(`https://${own}/moved.git`, "moved");
  assert.equal(moved.ok, true, moved.error);
  assert.ok(got.some(([name, method]) => name === "other" && method === "POST"));
  assert.ok(got.every(([name, , who]) => name === "own" || !who), JSON.stringify(got));
  // A server behind a proxy that calls itself http.
  const plain = await sync(`http://${own}/app.git`, "plain");
  assert.equal(plain.ok, true, plain.error);
  assert.equal((await sync(`http://${own}/app.git`, "plain")).action, "update");
  assert.deepEqual([...new Set(got.map(([, , who]) => who))], [null, "oauth2:FAKE-TOKEN"]);
  assert.ok(!fs.readFileSync(path.join(base, "plain/.git/config"), "utf8").includes("FAKE"));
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

test("RS6: for a clone git itself gives the token to the account's server and nobody else, and to no server in a header", async () => {
  const fill = (env, address) => new Promise((done) => {
    const { protocol, host } = new URL(address), child = spawn("git", ["credential", "fill"], { env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_ASKPASS: "true" }, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (b) => { out += b; });
    child.on("close", () => done(/^password=(.*)$/m.exec(out)?.[1] || ""));
    child.stdin.end(`protocol=${protocol.slice(0, -1)}\nhost=${host}\n\n`);
  });
  await Promise.all([...Array(14)].map(async (_, seed) => {
    const r = mulberry32(seed + 1), of = (list) => list[Math.floor(r() * list.length)], provider = of(["github", "gitlab"]), servers = [`${provider}.com`, "forge.corp", "forge.corp:8443", "evil.test"];
    const host = of(servers), to = r() < 0.6 ? host : of(servers), asked = r() < 0.5 ? to : of(servers), token = `tok'"$x-${seed}`, env = buildGitAuthEnv({ provider, host, token, cloneUrl: `https://${to}/a/b.git` });
    const said = `seed ${seed + 1}: account of ${host}, clone from ${to}, git asks ${asked}`;
    assert.equal(await fill(env, `https://${asked}/a/b.git`), host === to && to === asked ? token : "", said);
    // git sends a header on to wherever it is redirected.
    for (const [k, v] of Object.entries(env)) if (/^GIT_CONFIG_KEY/.test(k)) assert.doesNotMatch(v, /extraheader/i, said);
  }));
});
