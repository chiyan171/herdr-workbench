// Which account a repository uses, and that its token reaches nobody else: no other repository, no other server, no list of
// processes. The rule is asked as the panel and as the programs without it ask it, with stand-ins for gh, glab, hc and ps.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { accountEnv, envFor, readForgeConfig } from "../overlay/mods/git-panel/account-env.mjs";
import { buildLaunchArgv } from "../overlay/mods/agent-orchestrator/profiles-core.js";
import { accountFor, accountHosts, accountOf, bindAccount, bindPlaces, withFound } from "../overlay/mods/git-panel/forge-account.js";
import { buildForgeEnvPairs, deleteForgeProfile, detectRemotes, extractLocalForgeDefaults, hostTrouble, normalizeForgeConfig, repoMatchesConfiguredHost, selectForgeProfile, tokenGoesTo, upsertForgeProfile } from "../overlay/mods/git-panel/forge-core.js";
import { mulberry32 } from "./fuzz-rng.mjs";
import { certificate } from "./tls.mjs";

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-account-"))), at = (...p) => path.join(HOME, ...p);
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
// In every token here, so that nothing else on this computer looks like one.
const MARK = `z${Math.random().toString(36).slice(2)}`, TOK = { me: `tok-me-${MARK}`, work: `tok-work-${MARK}` };
const NO_SH = process.platform === "win32" && "the stand-ins are for sh";
const APP = at("app"), CONFIG = path.join(APP, "data/git-panel/forge-config.json"), MODS = new URL("../overlay/mods/", import.meta.url);
fs.mkdirSync(path.join(APP, "data/git-panel"), { recursive: true });
fs.mkdirSync(path.join(APP, "data/herdr-workbench"), { recursive: true });
fs.mkdirSync(at("bin"));
if (!NO_SH) fs.symlinkSync(fileURLToPath(new URL(".", MODS)), path.join(APP, "mods"));

// gh and glab write down the account they were given, what they were asked, and whether anybody could read a token meanwhile.
fs.writeFileSync(at("cli.mjs"), `
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const { GH_TOKEN, GH_ENTERPRISE_TOKEN, GH_HOST, GITLAB_TOKEN, GITLAB_HOST, HTTPS_PROXY } = process.env, args = process.argv.slice(2);
const seen = execFileSync("ps", ["-axww", "-o", "args="], { encoding: "utf8" }).split("\\n").filter((l) => l.includes(${JSON.stringify(MARK)}));
fs.appendFileSync(${JSON.stringify(at("calls"))}, JSON.stringify({ token: GH_TOKEN ?? GH_ENTERPRISE_TOKEN ?? GITLAB_TOKEN ?? null, host: GH_HOST ?? GITLAB_HOST ?? null, proxy: HTTPS_PROXY ?? null, args, seen }) + "\\n");
const said = args.join(" "), pr = { number: 7, title: "T", state: "OPEN", updatedAt: "2026-01-01T00:00:00Z", headRefOid: "a", url: "https://x.test/7" };
console.log(said.includes("graphql") ? JSON.stringify({ data: { viewer: { login: "me" }, rateLimit: { remaining: 9, resetAt: "" }, repository: { isPrivate: true, pullRequest: { ...pr, comments: { nodes: [] }, reviews: { nodes: [] }, commits: { nodes: [] } } } } })
  : said.startsWith("repo view") ? JSON.stringify({ nameWithOwner: "acme/app", url: "https://github.com/acme/app" })
  : said.includes("list") ? JSON.stringify([pr]) : said.includes("--jq") ? "me" : JSON.stringify({ username: "me", login: "me" }));
`);
// A machine: it runs what follows \`--\` here, and keeps what everybody there could read.
fs.writeFileSync(at("hc.mjs"), `
import fs from "node:fs";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2), [program, ...rest] = args.slice(args.indexOf("--") + 1), input = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(at("there"))}, JSON.stringify({ args, input }) + "\\n");
process.exit(spawnSync(program, rest, { input, stdio: ["pipe", "inherit", "inherit"] }).status);
`);
for (const [name, file] of [["gh", "cli.mjs"], ["glab", "cli.mjs"], ["hc", "hc.mjs"]]) fs.writeFileSync(at("bin", name), `#!/bin/sh\nexec "${process.execPath}" "${at(file)}" "$@"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(APP, "data/herdr-workbench/runtime-env.json"), JSON.stringify({ node: process.execPath, gh: at("bin/gh"), glab: at("bin/glab"), hc: at("bin/hc") }));
const env = { ...process.env, HOME, PATH: `${at("bin")}${path.delimiter}${process.env.PATH}` };
for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN", "GH_HOST", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]) delete env[k];

const W = globalThis.__account = { home: HOME, app: APP, platform: "macos", ran: [] };
W.exec = async (cmd, args, opts = {}) => {
  W.ran.push([cmd, ...args]);
  if (W.answer) return W.answer(cmd, args, opts);
  if (cmd === "git") return { code: 0, stdout: `origin\thttps://github.com/${/me\/app$/.test(opts.cwd) ? "me" : "acme"}/app.git (fetch)\n`, stderr: "" };
  return new Promise((resolve) => execFile(cmd, args, { cwd: opts.cwd, env, timeout: opts.timeout }, (e, stdout, stderr) => resolve({ code: e ? e.code ?? 1 : 0, stdout, stderr })));
};
const herdr = `const W = globalThis.__account;
  export const exec = (...a) => W.exec(...a), home = () => W.home, appHome = () => W.app, window = () => ({ platform: W.platform }), shared = () => null, setShared = () => {};`;
registerHooks({ resolve: (spec, ctx, next) => (spec === "herdr" ? { url: `data:text/javascript,${encodeURIComponent(herdr)}`, shortCircuit: true } : next(spec, ctx)) });
const cli = await import("../overlay/mods/git-panel/forge-cli.js"), hub = await import("../overlay/mods/git-panel/hub.js");
const lines = (f) => (fs.existsSync(at(f)) ? fs.readFileSync(at(f), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const left = () => fs.readdirSync(path.join(APP, "data/git-panel")).filter((f) => /^(env|curl|sync-job)-/.test(f));
const realFetch = globalThis.fetch;
beforeEach(async () => {
  for (const f of ["calls", "there"]) fs.rmSync(at(f), { force: true });
  globalThis.fetch = realFetch;
  Object.assign(W, { answer: null, platform: "macos" });
  if (!NO_SH) await cli.saveForgeConfig({});
  W.ran = [];
});

const person = { id: "me", name: "Private", host: "github.com", token: TOK.me }, work = { id: "work", name: "Work", host: "github.com", token: TOK.work };
const two = (bindings, more = {}) => ({ github: { activeProfileId: "me", profiles: [{ ...person, ...more }, { ...work, ...more }], bindings } });
const pick = (config, provider, repo) => accountOf(normalizeForgeConfig(config)[provider], provider, repo).id;

test("FA1: the most exact binding wins, and only on its own server", () => {
  assert.deepEqual(bindPlaces("github", "Acme/App"), ["github.com/acme/app", "github.com/acme"]);
  assert.deepEqual(bindPlaces("gitlab", "gitlab.work.test:8443/team/sub/app.git"), ["gitlab.work.test:8443/team/sub/app", "gitlab.work.test:8443/team/sub", "gitlab.work.test:8443/team"]);
  assert.deepEqual([bindPlaces("github", ""), bindPlaces("github", "alone")], [[], []]);

  const github = two({ "github.com/acme": "work", "github.com/acme/mine": "me", "ghes.test/acme": "work" });
  assert.equal(pick(github, "github", "acme/app"), "work");
  assert.equal(pick(github, "github", "ACME/App"), "work");
  assert.equal(pick(github, "github", "acme/mine"), "me");
  assert.equal(pick(github, "github", "other/app"), "me");
  assert.equal(pick(github, "github", "acme-labs/app"), "me", "another owner whose name begins the same");
  assert.equal(pick(github, "github", "ghes.test/acme/app"), "me", "an account for another server is no choice");

  const at = "gitlab.work.test", profile = (id) => ({ id, host: at, token: `glpat-${id}` });
  const gitlab = { gitlab: { profiles: ["a", "b", "c"].map(profile), bindings: { [`${at}/team`]: "b", [`${at}/team/sub`]: "c" } } };
  assert.equal(pick(gitlab, "gitlab", `${at}/team/app`), "b");
  assert.equal(pick(gitlab, "gitlab", `${at}/team/sub/deep/app`), "c", "the nearest group");
  assert.equal(pick(gitlab, "gitlab", `${at}/else/app`), "a");
});

test("FA2: without a binding every repository gets what it got before", () => {
  // As it was, in pr-look.mjs and in forge-cli.js.
  const before = (raw, provider, repo) => {
    const config = normalizeForgeConfig(raw)[provider], found = extractLocalForgeDefaults({})[provider];
    const host = config.host || found.host, token = config.token || (config.host ? "" : found.token);
    return buildForgeEnvPairs(provider, repoMatchesConfiguredHost(repo, host, provider) ? { ...config, host, token } : { ...config, host: "", token: "" });
  };
  const hosts = { github: ["", "github.com", "ghes.test", "GitHub.com", "acme.ghe.com"], gitlab: ["", "gitlab.com", "gitlab.work.test", "gitlab.work.test:8443"] };
  let checked = 0;
  for (const provider of ["github", "gitlab"]) for (const a of hosts[provider]) for (const b of hosts[provider]) for (const activeProfileId of ["a", "b", "gone"]) {
    const raw = { [provider]: { activeProfileId, profiles: [{ id: "a", host: a, token: "tok-a" }, { id: "b", host: b, token: "tok-b", proxy: "http://p.test:1" }] } };
    for (const repo of ["", "o/r", ...hosts[provider].filter(Boolean).map((h) => `${h}/o/r`)]) {
      const now = buildForgeEnvPairs(provider, accountFor(normalizeForgeConfig(raw)[provider], provider, repo));
      assert.deepEqual(now, before(raw, provider, repo), JSON.stringify([raw, repo]));
      checked++;
    }
  }
  assert.ok(checked > 400, String(checked));
});

test("FA3: a binding ends with its account, and survives everything else that is done to the accounts", () => {
  let github = normalizeForgeConfig(two({ "github.com/acme": "work" })).github;
  github = bindAccount(github, "github.com/acme/mine", "me");
  github = selectForgeProfile(upsertForgeProfile(github, { id: "work", token: "tok-new" }), "me");
  assert.deepEqual(github.bindings, { "github.com/acme": "work", "github.com/acme/mine": "me" });
  assert.equal(accountOf(github, "github", "acme/app").token, "tok-new");
  assert.deepEqual(bindAccount(github, "github.com/acme", null).bindings, { "github.com/acme/mine": "me" });
  github = deleteForgeProfile(github, "work");
  assert.deepEqual(github.bindings, { "github.com/acme/mine": "me" });
  assert.equal(accountOf(github, "github", "acme/app").token, TOK.me);
  for (const bad of [null, 3, "x", [], { "github.com/acme": { a: 1 } }]) assert.deepEqual(normalizeForgeConfig(two(bad)).github.bindings, {});
  // The account was moved to another server: its token must not follow the old binding.
  const moved = normalizeForgeConfig(two({ "github.com/acme": "work" }));
  moved.github.profiles[1].host = "ghes.test";
  assert.deepEqual(accountEnv(moved, "github", "acme/app").GH_TOKEN, TOK.me);
});

test("FA4: a remote on the server of any account is known, not only of the active one", () => {
  const config = normalizeForgeConfig({ gitlab: { profiles: [{ id: "a", host: "gitlab.com" }, { id: "b", host: "code.work.test:8443" }] }, github: { profiles: [{ id: "a" }, { id: "b", host: "git.corp.test" }] } });
  const { byName } = detectRemotes("origin\tssh://git@code.work.test:2222/team/app.git (fetch)\nup\thttps://git.corp.test/o/r.git (fetch)\nx\thttps://unknown.test/o/r.git (fetch)\n", accountHosts(config));
  assert.deepEqual([byName.origin.fetch[0].provider, byName.origin.fetch[0].spec], ["gitlab", "code.work.test:8443/team/app"]);
  assert.deepEqual([byName.up.fetch[0].provider, byName.up.fetch[0].spec], ["github", "git.corp.test/o/r"]);
  assert.equal(byName.x.fetch[0].unparsed, true);
});

const LOOK = fileURLToPath(new URL("git-panel/pr-look.mjs", MODS));
const look = (job) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [LOOK, APP], { env, stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; }).on("end", () => { try { resolve(JSON.parse(out)); } catch (e) { reject(e); } });
  child.stdin.end(JSON.stringify({ op: "look", provider: "github", number: 7, own: [], mark: "", ...job }));
});
const checkCalls = (owners) => {
  const calls = lines("calls");
  for (const c of calls) {
    const about = c.args.join(" "), [owner, token] = Object.entries(owners).find(([o]) => about.includes(`owner=${o}`) || about.includes(`${o}/app`)) ?? [];
    assert.ok(owner, about);
    assert.equal(c.token, token, about);
    assert.deepEqual(c.seen, [], "a token in the list of processes");
  }
  return calls.length;
};

test("FA5: two accounts with two repositories do not mix, also in the same moment: without the panel", { skip: NO_SH }, async () => {
  fs.writeFileSync(CONFIG, JSON.stringify(two({ "github.com/acme": "work" })));
  const seen = await Promise.all([...Array(4)].flatMap(() => ["acme/app", "me/app"].map((repo) => look({ repo }))));
  assert.ok(seen.every((r) => r.ok), JSON.stringify(seen[0]));
  assert.equal(checkCalls({ acme: TOK.work, me: TOK.me }), 8);
});

test("FA5b: a review is sent as the account of its repository, and not at all when the accounts cannot be read", { skip: NO_SH }, async () => {
  const dir = path.join(APP, "data/git-panel/reviews"), viewed = (repo) => new Promise((resolve) => {
    const job = at(`job-${repo.replace("/", "-")}`);
    fs.writeFileSync(job, JSON.stringify({ op: "viewed", dir, id: repo.replace("/", "-"), pr: { provider: "github", repo, number: 7 }, bin: at("bin/gh"), nodeId: `${repo}#7`, path: "a.txt", on: true }));
    execFile(process.execPath, [fileURLToPath(new URL("git-panel/review-cli.mjs", MODS)), job], { env }, (_e, stdout) => resolve(JSON.parse(stdout)));
  });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(two({ "github.com/acme": "work" })));
  await viewed("acme/app"); await viewed("me/app");
  assert.deepEqual(lines("calls").map((c) => c.token), [TOK.work, TOK.me]);
  fs.writeFileSync(CONFIG, "{ half");
  assert.equal((await viewed("acme/app")).error.kind, "refused");
  assert.equal(lines("calls").length, 2);
});

test("FA6: … and in the panel, over https, over gh, and in what it remembers", { skip: NO_SH }, async () => {
  const asked = [];
  globalThis.fetch = async (url, { headers }) => {
    asked.push([/repos\/(\w+)\//.exec(url)?.[1], headers.Authorization]);
    await new Promise((r) => setTimeout(r, Math.random() * 20));
    return { ok: true, status: 200, json: async () => [{ number: 1, title: `seen by ${headers.Authorization}`, state: "open", updated_at: "", html_url: url }], text: async () => "", headers: { get: () => null } };
  };
  await cli.saveForgeConfig(two({ "github.com/acme": "work" }));
  const both = (more) => Promise.all(["acme/app", "me/app"].map((repo) => cli.listItems("github", { cwd: HOME, repo, ...more })));
  const lists = await both();
  assert.deepEqual(asked.sort(), [["acme", `Bearer ${TOK.work}`], ["me", `Bearer ${TOK.me}`]]);
  assert.deepEqual(lists.map((l) => l[0].title), [`seen by Bearer ${TOK.work}`, `seen by Bearer ${TOK.me}`]);
  const keys = ["acme/app", "me/app"].map((repo) => cli.listCacheKey("github", { repo, state: "open" }));
  assert.notEqual(keys[0].split("#")[1].slice(0, 10), keys[1].split("#")[1].slice(0, 10), "kept under two accounts");
  assert.deepEqual(keys.map((k) => cli.peekCached(k)[0].title), lists.map((l) => l[0].title));
  // The other account does not find what this one saw.
  await cli.bindForgeAccount("github", "github.com/acme", null);
  assert.equal(cli.peekCached(cli.listCacheKey("github", { repo: "acme/app", state: "open" })), null);
  assert.deepEqual((await both())[0][0].title, `seen by Bearer ${TOK.me}`);

  // With a proxy the panel asks gh.
  await cli.saveForgeConfig(two({ "github.com/acme": "work" }, { proxy: `http://u:${MARK}@proxy.test:1` }));
  W.ran = [];
  await Promise.all([both({ force: true }), cli.commentItem("github", 7, "hello", { cwd: HOME, repo: "acme/app" }), cli.setCloseState("github", 7, true, { cwd: HOME, repo: "me/app" }), cli.checkoutItem("github", 7, { cwd: HOME, repo: "acme/app" })]);
  assert.ok(checkCalls({ acme: TOK.work, me: TOK.me }) >= 5);
  assert.ok(lines("calls").every((c) => c.proxy === `http://u:${MARK}@proxy.test:1`));
  assert.doesNotMatch(JSON.stringify(W.ran), new RegExp(MARK));
  assert.deepEqual(left(), []);
});

test("FA6b: the marks beside the branches, and the log of a failed run, are read as the account of the repository", { skip: NO_SH }, async () => {
  const look = async (cwd, on) => {
    fs.rmSync(at("calls"), { force: true });
    const { spec } = await hub.repo(cwd, on), marks = await hub.read(cwd, on, spec);
    assert.equal(marks.prs.length, 1);
    await hub.failedJobs({ id: 5 }, cwd, on, "github.com/acme/app");
    assert.match(await hub.failedLog("9", cwd, on, "github.com/acme/app"), /me/);
    const calls = lines("calls");
    assert.deepEqual(calls.flatMap((c) => c.seen), []);
    return { calls, tokens: [...new Set(calls.map((c) => c.token))] };
  };
  const mine = at("acme-app");
  fs.mkdirSync(mine);
  assert.deepEqual((await look(mine)).tokens, [null], "without an account gh answers with its own login");
  await cli.saveForgeConfig(two({ "github.com/acme": "work" }));
  assert.deepEqual((await look(mine)).tokens, [TOK.work]);
  // A machine is not given the token: this computer asks, and says of which repository.
  const { calls, tokens } = await look(mine, "box");
  assert.deepEqual(tokens, [TOK.work]);
  assert.ok(calls.every((c) => c.args.includes("--repo")));
  assert.deepEqual(lines("there"), []);
  // An account of another server is not asked, and the machine answers itself.
  await cli.saveForgeConfig({ github: { activeProfileId: "ghes", profiles: [{ ...work, id: "ghes", host: "ghes.test" }] } });
  assert.deepEqual((await look(mine, "box")).tokens, [null]);
  assert.deepEqual(left(), []);
});

test("FA7: the account of a call that is not saved yet, and one on an SSH machine, stay out of the arguments too", { skip: NO_SH }, async () => {
  const tried = await cli.testForgeConnection("github", { ...work, proxy: "http://127.0.0.1:9" }, { cwd: HOME });
  assert.equal(tried.ok, true, tried.detail);
  await cli.saveForgeConfig(two({ "github.com/acme": "work" }, { proxy: "http://127.0.0.1:9" }));
  await cli.checkoutItem("github", 7, { cwd: "/there/it's mine", on: "box", repo: "acme/app" });
  assert.deepEqual(lines("calls").map((c) => [c.token, c.proxy, c.seen]), [[TOK.work, "http://127.0.0.1:9", []], [TOK.work, null, []]], "the proxy of this computer is not one there");
  const [{ args, input }] = lines("there");
  assert.deepEqual(args.slice(0, 6), ["exec", "--stdin", "--on", "box", "--cwd", "/there/it's mine"]);
  assert.doesNotMatch(args.join(" "), /tok-/);
  assert.match(input, new RegExp(`^GH_TOKEN=${TOK.work}$`, "m"));
  assert.doesNotMatch(JSON.stringify(W.ran), /tok-/);
  assert.deepEqual(left(), []);
  // A program that is not there says so, as before.
  W.app = APP;
  const run = await cli.accountExec("github", { repo: "acme/app" });
  const r = await run("no-such-program", [], { cwd: HOME, timeout: 5000 });
  assert.equal(r.code, 127);
  assert.match(r.stderr, /command not found/);
});

test("FA7b: a clone gets the token of its own server, and none when the account is for another one", { skip: NO_SH }, async () => {
  const jobs = [];
  W.answer = (_cmd, args) => { if (args[1] === "--job") jobs.push(JSON.parse(fs.readFileSync(args[2], "utf8"))); return { code: 0, stdout: "{}", stderr: "" }; };
  await cli.saveForgeConfig({ github: { activeProfileId: "ghes", profiles: [{ ...work, id: "ghes", host: "ghes.test" }, person], bindings: { "github.com/me": "me" } } });
  const { github } = await cli.loadForgeConfig();
  for (const spec of ["ghes.test/acme/app", "acme/app", "me/app"]) await cli.syncRepoToLocal({ provider: "github", repo: { provider: "github", spec, name: "app" }, parentDir: "/p", folderName: "app", profile: github });
  assert.deepEqual(jobs.map((j) => [j.cloneUrl, j.token]), [["https://ghes.test/acme/app.git", TOK.work], ["https://github.com/acme/app.git", ""], ["https://github.com/me/app.git", TOK.me]]);
});

test("FA8: on Windows no shell sees the account", async () => {
  Object.assign(W, { platform: "windows", home: "C:\\Users\\me" });
  const jobs = [];
  W.answer = async (cmd, args) => {
    if (/env-run\.mjs$/.test(args[0])) jobs.push(JSON.parse(fs.readFileSync(args[1], "utf8")));
    return { code: 0, stdout: "[]", stderr: "" };
  };
  try {
    await cli.saveForgeConfig(two({ "github.com/acme": "work" }, { proxy: "http://127.0.0.1:9" }));
    await cli.listItems("github", { cwd: "C:\\code\\app", repo: "acme/app" });
    const call = W.ran.find((r) => r[1]?.endsWith("env-run.mjs"));
    assert.deepEqual(call.slice(3, 6), [call[3], "pr", "list"]);
    await hub.read("C:\\code\\app", null, "github.com/acme/app");
    assert.equal(jobs.length, 4);
    assert.ok(jobs.every((j) => j.env.includes(`GH_TOKEN=${TOK.work}`)), JSON.stringify(jobs));
    assert.doesNotMatch(JSON.stringify(W.ran), /tok-|chmod/);
    assert.deepEqual(left(), []);
  } finally { W.home = HOME; }
});

test("FA9: an attachment is fetched as the account of its repository, and only that account's own server gets the token", { skip: NO_SH }, async (t) => {
  const got = [], tls = certificate(at(".")), serve = async (name, secure, answer) => {
    const said = (q, r) => { got.push([name, q.headers.authorization ?? null]); answer(r); }, s = secure ? https.createServer(tls, said) : http.createServer(said);
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    t.after(() => s.close());
    return s.address().port;
  };
  fs.writeFileSync(at(".curlrc"), "insecure\n");
  t.after(() => fs.rmSync(at(".curlrc")));
  const store = await serve("store", true, (r) => r.end("picture"));
  const forge = await serve("forge", true, (r) => r.writeHead(302, { location: `https://127.0.0.1:${store}/x` }).end());
  const plain = await serve("plain", false, (r) => r.end("picture")), own = `127.0.0.1:${forge}`;
  const accounts = (host) => ({ gitlab: { activeProfileId: "a", profiles: [{ id: "a", host, token: "glpat-a" }, { id: "b", host, token: "glpat-b" }], bindings: { [`${host}/team`]: "b" } } });
  const fetched = async (url, name, host) => {
    got.length = 0;
    const { localPath } = await cli.downloadForgeAttachment("gitlab", { url, name, ext: "png" }, { repo: `${host}/team/app` });
    assert.equal(fs.readFileSync(localPath, "utf8"), "picture");
    return got.map((g) => [...g]);
  };
  await cli.saveForgeConfig(accounts(own));
  assert.deepEqual(await fetched(`https://${own}/x.png`, "x", own), [["forge", "Bearer glpat-b"], ["store", null]], "not to the server it is sent on to, which is only another port");
  assert.deepEqual(await fetched(`https://127.0.0.1:${store}/y.png`, "y", own), [["store", null]], "another port is another server");
  assert.ok((await fetched(`https://127.0.0.1:x@127.0.0.1:${store}/z.png`, "z", own)).every(([, a]) => !/glpat/.test(a)), "the name of the server as a user name");
  await cli.saveForgeConfig(accounts(`127.0.0.1:${plain}`));
  assert.deepEqual(await fetched(`http://127.0.0.1:${plain}/p.png`, "p", `127.0.0.1:${plain}`), [["plain", null]], "not over plain http");
  assert.doesNotMatch(JSON.stringify(W.ran), /glpat-/);
  assert.deepEqual(left(), []);
});

test("FA9b: whose server an address is", () => {
  for (const [provider, host, address, goes] of [
    ["github", "", "https://github.com/user-attachments/assets/1", true], ["github", "github.com", "https://raw.githubusercontent.com/o/r/main/a.png", true], ["github", "GitHub.com", "https://api.github.com/x", true],
    ["github", "ghe.corp", "https://ghe.corp/a.png", true], ["github", "ghe.corp", "https://raw.githubusercontent.com/o/r/main/a.png", false], ["github", "ghe.corp", "https://github.com/a", false], ["github", "ghe.corp", "https://api.github.com/a", false],
    ["github", "ghe.corp", "http://ghe.corp/a.png", false], ["github", "ghe.corp", "https://ghe.corp:x@evil.test/a.png", false], ["github", "ghe.corp", "https://ghe.corp@evil.test/a.png", false], ["github", "ghe.corp", "https://me@ghe.corp/a.png", false],
    ["github", "ghe.corp", "https://evil.test\\@ghe.corp/a.png", false], ["github", "ghe.corp", "https://ghe.corp.evil.test/a", false], ["github", "ghe.corp", "https://evil.test/ghe.corp", false], ["github", "ghe.corp", "https://ghe.corp:8443/a", false],
    ["gitlab", "gitlab.corp:8443", "https://gitlab.corp:8443/a", true], ["gitlab", "gitlab.corp:8443", "https://gitlab.corp/a", false], ["gitlab", "gitlab.corp", "https://GITLAB.corp:443/a", true], ["gitlab", "", "https://gitlab.com/a", true],
    ["gitlab", "", "https://github.com/a", false], ["gitlab", "gitlab.corp", "ssh://gitlab.corp/a", false], ["gitlab", "gitlab.corp", "", false], ["gitlab", "gitlab.corp", "/uploads/a", false],
  ]) assert.equal(tokenGoesTo(address, provider, host), goes, `${host || provider}: ${address}`);
});

test("FA9c: a GitLab server is asked with the one header that is dropped when it sends the question on", { skip: NO_SH }, async () => {
  const seen = [];
  globalThis.fetch = async (url, { headers }) => { seen.push([new URL(url).origin, headers]); return Response.json([]); };
  await cli.saveForgeConfig({ gitlab: { activeProfileId: "a", profiles: [{ id: "a", host: "gitlab.corp", token: "glpat-a" }] } });
  await cli.listItems("gitlab", { cwd: HOME, repo: "gitlab.corp/o/r" });
  await cli.listRepos("gitlab", { cwd: HOME });
  await cli.readMe("gitlab", { cwd: HOME, repo: "gitlab.corp/o/r" });
  assert.equal(seen.length, 3);
  for (const one of seen) assert.deepEqual(one, ["https://gitlab.corp", { Authorization: "Bearer glpat-a" }]);
});

test("FA10: accounts that are being written are waited for, and are never taken for none", { skip: NO_SH }, async () => {
  fs.writeFileSync(CONFIG, "");
  setTimeout(() => fs.writeFileSync(CONFIG, JSON.stringify(two({ "github.com/acme": "work" }))), 150);
  assert.equal(accountEnv(await readForgeConfig(CONFIG, HOME), "github", "acme/app").GH_TOKEN, TOK.work);
  fs.writeFileSync(CONFIG, '{ "github": { "token": "tok-half');
  await assert.rejects(readForgeConfig(CONFIG, HOME), (e) => /cannot be read/.test(e.message) && !/tok-/.test(e.message));
  fs.rmSync(CONFIG);
  assert.equal(accountEnv(await readForgeConfig(CONFIG, HOME), "github", "acme/app").GH_TOKEN, undefined, "no file is no account");
});

test("FA11: the server that glab knows goes to the active account only", async () => {
  fs.mkdirSync(at(".config/glab-cli"), { recursive: true });
  fs.writeFileSync(at(".config/glab-cli/config.yml"), "host: gitlab.work.test\nhosts:\n    gitlab.work.test:\n        token: glpat-found\n        api_host: gitlab.work.test\n");
  fs.writeFileSync(CONFIG, JSON.stringify({ gitlab: { activeProfileId: "b", profiles: [{ id: "a", host: "gitlab.com", token: "glpat-a" }, { id: "b" }], bindings: { "gitlab.com/g": "a" } } }));
  const config = await readForgeConfig(CONFIG, HOME);
  assert.deepEqual(config.gitlab.profiles.map((p) => [p.host, p.token]), [["gitlab.com", "glpat-a"], ["gitlab.work.test", "glpat-found"]]);
  assert.equal(accountEnv(config, "gitlab", "gitlab.com/g/p").GITLAB_TOKEN, "glpat-a");
  assert.equal(accountEnv(config, "gitlab", "gitlab.work.test/g/p").GITLAB_TOKEN, "glpat-found");
  assert.equal(accountEnv(config, "gitlab", "gitlab.com/x/p").GITLAB_TOKEN, undefined);
  if (!NO_SH) assert.deepEqual((await cli.loadForgeConfig(true)).gitlab.profiles.map((p) => [p.host, p.token]), config.gitlab.profiles.map((p) => [p.host, p.token]), "the panel finds the same");
});

test("FA11b: a GitLab token saved without a server is for gitlab.com, and never for the server that glab knows", { skip: NO_SH }, async () => {
  const found = { github: { host: "ghes.test", token: "" }, gitlab: { host: "gitlab.corp", token: "" } };
  for (const [provider, home] of [["gitlab", "gitlab.com"], ["github", "github.com"]]) {
    const raw = { [provider]: { activeProfileId: "a", profiles: [{ id: "a", host: "", token: "tok-a" }] } }, config = withFound(normalizeForgeConfig(raw), found)[provider];
    assert.equal(accountFor(config, provider, `${found[provider].host}/o/r`).token, "", provider);
    assert.equal(accountFor(config, provider, `${home}/o/r`).token, "tok-a", provider);
  }
  assert.equal(withFound(normalizeForgeConfig({}), found).gitlab.host, "gitlab.corp", "an account without a token is still that of glab");
  await cli.testForgeConnection("gitlab", { host: "", token: "tok-a", proxy: "http://127.0.0.1:9" }, { cwd: HOME });
  assert.deepEqual(lines("calls").map((c) => [c.token, c.host]), [["tok-a", "gitlab.com"]]);
});

test("FA11c: a GitLab under a path is not supported, and that is said", async () => {
  for (const host of ["corp.com/gitlab", "https://corp.com/gitlab/", "corp.com:8443/gitlab"]) assert.match(hostTrouble(host), /不能带路径.*装在子路径下的 GitLab 还不支持/, host);
  for (const host of ["", "gitlab.com", "https://corp.com/", "corp.com:8443", null]) assert.equal(hostTrouble(host), "", String(host));
  const said = await cli.testForgeConnection("gitlab", { host: "https://corp.com/gitlab", token: "tok-a" }, { cwd: HOME });
  assert.deepEqual([said.ok, /还不支持/.test(said.detail)], [false, true]);
  W.answer = () => ({ code: 1, stdout: "", stderr: "GET https://corp.com/api/v4/projects/gitlab%2Fg%2Fp/merge_requests: 404 {message: 404 Project Not Found}" });
  await assert.rejects(cli.runCli("gitlab", ["mr", "list"], { cwd: HOME, repo: "corp.com/gitlab/g/p" }), /如果 corp\.com 的 GitLab 装在子路径下，面板还不支持它/);
  await assert.rejects(cli.runCli("gitlab", ["mr", "list"], { cwd: HOME, repo: "gitlab.com/a/g/p" }), (e) => !/子路径/.test(e.message));
});

test("FA12: a token of the surroundings goes to the server that is named with it, whoever asks", { skip: NO_SH }, async (t) => {
  const clean = () => { for (const k of ["GITLAB_TOKEN", "GITLAB_HOST", "GH_ENTERPRISE_TOKEN", "GH_HOST"]) delete env[k]; };
  t.after(clean);
  const dir = path.join(APP, "data/git-panel/reviews"), job = at("job-loose");
  fs.mkdirSync(dir, { recursive: true });
  const ways = {
    "pr-look.mjs": (provider, repo) => look({ provider, repo }),
    "pr-look.mjs, for the agent": (provider, repo) => look({ op: "who", provider, repo }),
    "review-cli.mjs": (provider, repo) => new Promise((done) => {
      fs.writeFileSync(job, JSON.stringify({ op: "load", dir, id: "x", pr: { provider, repo, number: 1 }, bin: at("bin", provider === "gitlab" ? "glab" : "gh") }));
      execFile(process.execPath, [fileURLToPath(new URL("git-panel/review-cli.mjs", MODS)), job], { env }, done);
    }),
    "the panel": (provider, repo) => cli.runCli(provider, ["api", "user"], { cwd: HOME, repo }),
    "the panel, an account that is not saved": (provider, repo) => cli.runCli(provider, ["api", "user"], { cwd: HOME, cfg: { host: repo.split("/")[0], token: "" } }),
  };
  for (const [provider, own, more] of [["gitlab", "gitlab.corp", { GITLAB_TOKEN: "tok-loose", GITLAB_HOST: "https://gitlab.corp/" }], ["github", "ghe.corp", { GH_ENTERPRISE_TOKEN: "tok-loose", GH_HOST: "ghe.corp" }]]) {
    clean(); Object.assign(env, more);
    for (const [name, ask] of Object.entries(ways)) for (const [server, token] of [[own, "tok-loose"], ["other.test", null]]) {
      fs.rmSync(at("calls"), { force: true });
      await ask(provider, `${server}/o/r`);
      const got = lines("calls");
      assert.ok(got.length, name);
      for (const c of got) assert.equal(c.token, token, `${name}: ${provider} on ${server}`);
    }
  }
});

test("FA13: on Windows a comment arrives as it was written, whoever is logged in", { skip: NO_SH }, async () => {
  W.platform = "windows";
  for (const body of ['Rename "foo" to "bar"', 'say "a b" twice', 'x " --repo "other/repo', "it's $env:PATH `n %PATH% \\", "two\nlines"]) {
    fs.rmSync(at("calls"), { force: true });
    await cli.commentItem("github", 7, body, { cwd: HOME, repo: "acme/app" });
    const { args } = lines("calls")[0];
    assert.equal(args[args.indexOf("--body") + 1], body);
    assert.equal(args[args.indexOf("--repo") + 1], "acme/app");
  }
  assert.ok(!W.ran.some(([cmd]) => /powershell/i.test(cmd)));
});

// ---- the same as rules over made-up accounts

const dice = (seed) => { const r = mulberry32(seed), n = (k) => Math.floor(r() * k); return { r, n, of: (list) => list[n(list.length)], yes: (p = 0.5) => r() < p }; };
const SERVERS = { github: ["github.com", "ghe.corp", "ghe.corp:8443"], gitlab: ["gitlab.com", "gl.corp", "gl.corp:8443"] };
const nameOf = (server, place) => (["github.com", "gitlab.com"].includes(server) && place.split("/").length === 2 ? place : `${server}/${place}`);
// Accounts of one provider, bound to some places, and repositories: { spec, server, place }.
function people(d, provider) {
  const places = (deep) => ["acme/app", "acme/site", "me/app", ...(deep ? ["acme/team/app", "acme/team/sub/app"] : [])];
  const repos = SERVERS[provider].flatMap((server) => places(provider === "gitlab").map((place) => ({ server, place, spec: nameOf(server, place) })));
  const profiles = Array.from({ length: 1 + d.n(4) }, (_, i) => ({ id: `p${i}`, host: d.of(SERVERS[provider]), token: d.yes(0.75) ? `tok-${provider}-${i}-${MARK}` : "", proxy: d.yes(0.3) ? `http://u:${MARK}@proxy.test:1` : "" }));
  const bindings = {};
  for (let i = d.n(6); i > 0; i--) { const { server, place } = d.of(repos), parts = place.split("/"); bindings[[server, ...parts.slice(0, 1 + d.n(parts.length))].join("/")] = d.of(profiles).id; }
  return { config: { activeProfileId: d.of(profiles).id, profiles, bindings }, repos };
}
// Whose token goes along, worked out in another way than forge-account.js does it: the longest binding that covers the
// repository and whose account is of its server, else the active account if that is of its server, else nobody's.
function tokenOf({ activeProfileId, profiles, bindings }, { server, place }) {
  const by = (id) => profiles.find((p) => p.id === id), covers = Object.entries(bindings).filter(([k, id]) => `${server}/${place}/`.startsWith(`${k}/`) && by(id).host === server).sort((a, b) => b[0].length - a[0].length)[0];
  const who = covers ? by(covers[1]) : by(activeProfileId);
  return who.host === server && who.token ? who.token : null;
}
const saved = (provider, config) => ({ github: { profiles: [{ id: "none", host: "github.com" }] }, gitlab: { profiles: [{ id: "none", host: "gitlab.com" }] }, [provider]: config });
const SHA = "a".repeat(40);
// What gh or glab was run with, wherever: { on, token, args }. Everything is answered at once.
function listen() {
  const calls = [];
  W.answer = async (cmd, args, opts) => {
    const job = /env-run\.mjs$/.test(args[0] ?? "") ? JSON.parse(fs.readFileSync(args[1], "utf8")) : null, line = [cmd, ...args], i = line.findIndex((a) => /(^|\/)(gh|glab)$/.test(a));
    if (cmd === "git") return { code: 0, stdout: args[0] === "remote" ? `origin\thttps://${opts.cwd.slice(3)}.git (fetch)\norigin\thttps://${opts.cwd.slice(3)}.git (push)\n` : "", stderr: "" };
    if (i < 0) return { code: 1, stdout: "", stderr: "" };
    const pairs = job ? job.env : line.slice(0, i), token = pairs.find((p) => /^\w*TOKEN=/.test(p))?.replace(/^\w+=/, "") ?? null, rest = line.slice(i + 1), said = rest.join(" ");
    calls.push({ on: (job ? job.on : opts.on) ?? null, token, args: rest, ...(job && { server: job.server }) });
    const pr = { number: 7, iid: 7, title: "T", state: "OPEN", url: "https://github.com/acme/app/pull/7" };
    return { code: 0, stderr: "", stdout: line.includes("job-log") ? "BEGIN_LOG\nmine\n\n0\n" : /diff 7/.test(said) ? "diff" : /\.head\.sha/.test(said) ? SHA : /--log-failed/.test(said) ? "mine" : /--jq|auth status/.test(said) ? "me" : /^api user/.test(said) ? '{"username":"me"}' : / list |projects\?/.test(` ${said}`) ? JSON.stringify([pr]) : JSON.stringify(pr) };
  };
  return calls;
}
const ASKS = {
  list: [(p, r, at) => cli.listItems(p, { ...at, repo: r }), (x) => x[0].number === 7],
  view: [(p, r, at) => cli.viewItem(p, 7, { ...at, repo: r }), (x) => x.number === 7],
  diff: [(p, r, at) => cli.readItemDiff(p, 7, { ...at, repo: r }), (x) => x === "diff"],
  comment: [(p, r, at) => cli.commentItem(p, 7, "hello", { ...at, repo: r })],
  review: [(p, r, at) => cli.reviewItem(p, 7, { action: "approve", sha: SHA, body: "fine" }, { ...at, repo: r }), (x) => x === null],
  close: [(p, r, at) => cli.setCloseState(p, 7, true, { ...at, repo: r })],
  draft: [(p, r, at) => cli.setDraftState(p, 7, false, { ...at, repo: r })],
  update: [(p, r, at) => cli.updateBranch(p, 7, { ...at, repo: r })],
  checkout: [(p, r, at) => cli.checkoutItem(p, 7, { ...at, repo: r })],
  marks: [async (_p, r, at) => hub.read(at.cwd, at.on, r), (x) => x.prs[0].number === 7],
  jobs: [(_p, r, at) => hub.failedJobs({ id: 5 }, at.cwd, at.on, r)],
  log: [(_p, r, at) => hub.failedLog("9", at.cwd, at.on, r), (x) => x.includes("mine")],
};

test("FA20: whatever the panel asks gh or glab, the account of the repository asks it, from here, and nobody can read a token in it", { skip: NO_SH }, async () => {
  globalThis.fetch = async () => { throw new Error("offline"); };
  const unsaid = [];
  for (let seed = 1; seed <= 150; seed++) {
    const d = dice(seed), provider = d.of(["github", "gitlab"]), { config, repos } = people(d, provider), known = repos.filter((r) => tokenOf(config, r)), repo = d.of(known.length && d.yes() ? known : repos), on = d.yes(0.4) ? "box" : null, asked = Object.keys(ASKS)[seed % (provider === "github" ? 12 : 9)];
    // A remote on a server that no account names is not known, so nothing is checked out from it.
    const op = asked === "checkout" && ![`${provider}.com`, ...config.profiles.map((p) => p.host)].includes(repo.server) ? "view" : asked;
    W.platform = d.of(["macos", "linux", "windows"]);
    await cli.saveForgeConfig(saved(provider, config));
    W.ran = [];
    const calls = listen(), want = tokenOf(config, repo), said = `seed ${seed}: ${op} of ${repo.spec}${on ? " on a machine" : ""}, ${W.platform}`, [ask, right = () => true] = ASKS[op];
    let got;
    await assert.doesNotReject(async () => { got = await ask(provider, repo.spec, { cwd: `/w/${repo.server}/${repo.place}`, on }); }, said);
    assert.ok(right(got), `${said}: ${JSON.stringify(got)}`);
    assert.ok(calls.length, said);
    for (const c of calls) {
      assert.equal(c.token, want, said);
      if (c.server !== undefined && c.server !== repo.server && !/^api user/.test(c.args.join(" "))) unsaid.push(said);
      // The working tree is there. The marks come from there only without a token here.
      assert.equal(c.on, op === "checkout" || (["marks", "jobs", "log"].includes(op) && !want) ? on : null, said);
    }
    assert.equal(W.ran.flat().filter((a) => String(a).includes(MARK)).length, 0, `seed ${seed}: arguments with a secret in them, ${op}${on ? " on a machine" : ""}`);
    assert.deepEqual(left(), [], said);
  }
  assert.deepEqual(unsaid, [], "env-run.mjs must know whom is asked, to keep a token of the surroundings back");
});

test("FA21: a server that sends a question on to another one gives it no token", { skip: NO_SH }, async () => {
  for (let seed = 1; seed <= 120; seed++) {
    const d = dice(seed), provider = d.of(["github", "gitlab"]), { config, repos } = people(d, provider), repo = d.of(repos), op = d.of(["list", "view", "diff", "me", "repos", "test"]), account = config.profiles.find((p) => p.id === config.activeProfileId);
    const own = new Set(config.profiles.flatMap((p) => (p.host === "github.com" ? ["github.com", "api.github.com"] : [p.host]))), seen = [];
    globalThis.fetch = async (url, { headers = {} } = {}) => {
      const { host, protocol } = new URL(url);
      seen.push({ host, protocol, headers });
      return Response.json(/user$/.test(url) ? { login: "me", username: "me" } : []);
    };
    await cli.saveForgeConfig(saved(provider, config));
    listen();
    const at = { cwd: "/w/x", on: null };
    await ({ me: () => cli.readMe(provider, { ...at, repo: repo.spec }), repos: () => cli.listRepos(provider, at), test: () => cli.testForgeConnection(provider, account, at) }[op] ?? (() => ASKS[op][0](provider, repo.spec, at)))();
    for (const { host, protocol, headers } of seen) {
      // As fetch follows a redirect to another server: this one header is dropped, the others go along.
      const there = Object.keys(headers).filter((k) => k.toLowerCase() !== "authorization" && headers[k].includes(MARK));
      assert.deepEqual(there, [], `seed ${seed}: ${op}, headers that go along with the token in them`);
      assert.ok(own.has(host) && protocol === "https:", `seed ${seed}: ${host}`);
      const mine = config.profiles.find((p) => p.token && JSON.stringify(headers).includes(p.token));
      assert.ok(host === mine.host || host === `api.${mine.host}`, `seed ${seed}: the token for ${mine.host} went to ${host}`);
    }
  }
});

test("FA22: a token goes to an address only when its server, its port and https are the account's own, however the address is written", () => {
  for (let seed = 1; seed <= 3000; seed++) {
    const d = dice(seed), provider = d.of(["github", "gitlab"]), home = `${provider}.com`, account = d.of(["", home, "forge.corp", "forge.corp:8443"]), [own, port = "443"] = (account || home).split(":");
    // An address built from parts, so that it is known whose it is.
    const host = d.of([own, own, own, `${own}.evil.test`, `evil.test`, `x${own}`, own.replace(".", "-")]), at = d.of([port, port, port, "443", "8443", "444"]), scheme = d.of(["https", "https", "https", "HTTPS", "http", "ftp"]), user = d.of(["", "", "", `${own}@`, `${own}:${port}@`, "me:x@", "@"]);
    const written = d.yes(0.2) ? host.toUpperCase() : host, tail = d.of(["", "/a.png", `/${own}/a`, `?x=${own}`, `#@${own}/`, `/@${own}`, "/\\@x"]), address = `${scheme}://${user}${written}${at === "443" && d.yes() ? "" : `:${at}`}${tail}`;
    assert.equal(tokenGoesTo(address, provider, account), scheme.toLowerCase() === "https" && user.length < 2 && host === own && at === port, `seed ${seed}: ${address} with an account on ${account || "nowhere named"}`);
  }
  // GitHub's two other servers are github.com's alone.
  for (const host of ["", "github.com", "ghe.corp"]) for (const other of ["api.github.com", "raw.githubusercontent.com"]) assert.equal(tokenGoesTo(`https://${other}/x`, "github", host), host !== "ghe.corp", `${host} ${other}`);
});

test("FA23: a clone carries the token of its own server only, wherever its address points", { skip: NO_SH }, async () => {
  const jobs = [];
  for (let seed = 1; seed <= 120; seed++) {
    const d = dice(seed), provider = d.of(["github", "gitlab"]), { config, repos } = people(d, provider), repo = d.of(repos);
    await cli.saveForgeConfig(saved(provider, config));
    W.answer = (_cmd, args) => { if (args[1] === "--job") jobs.push(JSON.parse(fs.readFileSync(args[2], "utf8"))); return { code: 0, stdout: "{}", stderr: "" }; };
    await cli.syncRepoToLocal({ provider, repo: { provider, spec: repo.spec, name: "app" }, parentDir: "/p", folderName: "app", profile: (await cli.loadForgeConfig())[provider] });
    const job = jobs.at(-1), said = `seed ${seed}: ${repo.spec}`;
    assert.equal(job.token || null, tokenOf(config, repo), said);
    assert.equal(job.cloneUrl.replace(/^\w+:\/\//, "").split("/")[0], repo.server, said);
    assert.ok(!JSON.stringify(W.ran).includes(MARK), said);
    W.ran = [];
  }
});

test("FA24: accounts that are switched show at once what each of them saw before, and never what another one saw", { skip: NO_SH }, async () => {
  for (let seed = 1; seed <= 15; seed++) {
    const d = dice(seed), profiles = [0, 1, 2].slice(0, 2 + d.n(2)).map((i) => ({ id: `p${i}`, host: "github.com", token: `tok-${seed}-${i}-${MARK}` })), had = new Set();
    globalThis.fetch = async (_url, { headers }) => Response.json([{ number: 1, title: headers.Authorization, state: "open", html_url: "https://github.com/acme/app/pull/1" }]);
    listen();
    await cli.saveForgeConfig(saved("github", { activeProfileId: "p0", profiles }));
    let now = "p0";
    for (let step = 0; step < 12; step++) {
      const shown = cli.peekCached(cli.listCacheKey("github", { repo: "acme/app" })), said = `seed ${seed}, step ${step}: ${now} after ${[...had]}`;
      assert.equal(shown?.[0].title ?? null, had.has(now) ? `Bearer ${profiles.find((p) => p.id === now).token}` : null, said);
      if (d.yes(0.6)) { await cli.listItems("github", { cwd: "/w/x", repo: "acme/app" }); had.add(now); }
      if (d.yes(0.8)) await cli.switchForgeProfile("github", now = d.of(profiles).id);
    }
  }
});

test("FA25: a token without a server goes to the public one, whatever server this computer knows", { skip: NO_SH }, async () => {
  for (let seed = 1; seed <= 300; seed++) {
    const d = dice(seed), provider = d.of(["github", "gitlab"]), home = `${provider}.com`, found = { github: { host: d.of(["", "ghe.corp"]), token: d.of(["", "tok-found"]) }, gitlab: { host: d.of(["", "gl.corp"]), token: d.of(["", "tok-found"]) } };
    const token = d.of(["", "tok-a"]), config = withFound(normalizeForgeConfig({ [provider]: { activeProfileId: "a", profiles: [{ id: "b", host: "third.test", token: "tok-b" }, { id: "a", host: "", token }] } }), found)[provider];
    for (const server of [home, "ghe.corp", "gl.corp", "other.test"]) {
      const env = buildForgeEnvPairs(provider, accountFor(config, provider, `${server}/o/r`)), sent = env.find((p) => /TOKEN=/.test(p))?.split("=")[1] ?? null;
      // A token of its own is the public server's; without one the account is the one that this computer knows.
      const want = token ? (server === home ? token : null) : server === found[provider].host && found[provider].token ? "tok-found" : null;
      assert.equal(sent, want, `seed ${seed}: ${provider} ${server} ${JSON.stringify([token, found[provider]])}`);
    }
    // An account that is only tried has no repository: glab must be told the server.
    const tried = buildForgeEnvPairs("gitlab", { host: "", token: "tok-a", proxy: d.of(["", "http://p"]) });
    assert.ok(tried.includes("GITLAB_HOST=gitlab.com"), `seed ${seed}: ${tried}`);
  }
});

test("FA26: a server under a path is refused before anything is asked, any other address is taken, and a project that is not there says why", { skip: NO_SH }, async () => {
  for (let seed = 1; seed <= 200; seed++) {
    const d = dice(seed), server = d.of(["corp.com", "gl.corp", "203.0.113.7", "localhost"]) + d.of(["", ":8443"]), deep = d.yes(), host = d.of(["", "https://", "http://", "HTTPS://"]) + server + (deep ? `/${d.of(["gitlab", "a/b", "x"])}` : "") + d.of(["", "/", " "]);
    assert.equal(Boolean(hostTrouble(host)), deep, `seed ${seed}: ${host}`);
    let asked = 0;
    globalThis.fetch = async () => { asked++; return Response.json({ username: "me" }); };
    W.answer = async (_c, args) => { if (args.some((a) => /glab$/.test(a))) asked++; return { code: 0, stdout: '{"username":"me"}', stderr: "" }; };
    const said = await cli.testForgeConnection("gitlab", { host: host.trim().replace(/\/$/, ""), token: "tok-a" }, { cwd: HOME });
    assert.deepEqual([said.ok, asked > 0], [!deep, !deep], `seed ${seed}: ${host} ${said.detail}`);
    // host/path/group/project: it looks like a group in a group.
    const parts = 2 + d.n(3), repo = [d.of(["gitlab.com", "corp.com"]), ...Array.from({ length: parts }, (_, i) => `g${i}`)].join("/");
    W.answer = async (_c, args) => (args.some((a) => /glab$/.test(a)) ? { code: 1, stdout: "", stderr: "404 {message: 404 Project Not Found}" } : { code: 1, stdout: "", stderr: "" });
    await assert.rejects(cli.runCli("gitlab", ["mr", "list"], { cwd: HOME, repo }), (e) => /子路径/.test(e.message) === (parts > 2 && repo.startsWith("corp.com")), `seed ${seed}: ${repo}`);
  }
});

// The programs without the panel, with a home of their own and a gh and a glab that only write down whose token they got.
const ALONE = at("alone"), ASKED = at("asked");
if (!NO_SH) {
  fs.mkdirSync(path.join(ALONE, "data/git-panel/reviews"), { recursive: true });
  fs.mkdirSync(path.join(ALONE, "data/herdr-workbench"), { recursive: true });
  for (const name of ["gh", "glab"]) fs.writeFileSync(path.join(ALONE, name), `#!/bin/sh\nfor a; do case $a in user|graphql|repos/*|projects/*|/*) where=$a;; esac; done\necho "$RUN \${GH_TOKEN}\${GH_ENTERPRISE_TOKEN}\${GITLAB_TOKEN}" >> '${ASKED}'\necho '{}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(ALONE, "data/herdr-workbench/runtime-env.json"), JSON.stringify({ node: process.execPath, gh: path.join(ALONE, "gh"), glab: path.join(ALONE, "glab") }));
}
const alone = (run, program, { provider, spec, config }, more = {}) => new Promise((done) => {
  const app = path.join(ALONE, String(run)), dir = path.join(app, "data/git-panel/reviews"), file = path.join(app, "job.json");
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(path.join(ALONE, "data/herdr-workbench"), path.join(app, "data/herdr-workbench"), { recursive: true });
  fs.writeFileSync(path.join(app, "data/git-panel/forge-config.json"), config);
  const op = { "review-cli.mjs": "load", "pr-cli.mjs": "state", "pr-look.mjs": "look" }[program], job = JSON.stringify({ op, dir, id: "x", provider, repo: spec, number: 7, own: [], mark: "", pr: { provider, repo: spec, number: 7 }, bin: path.join(ALONE, provider === "github" ? "gh" : "glab"), ...more });
  fs.writeFileSync(file, job);
  const child = execFile(process.execPath, [fileURLToPath(new URL(`git-panel/${program}`, MODS)), program === "pr-look.mjs" ? app : file], { env: { ...env, RUN: String(run), ...more.env } }, (_e, stdout) => done(stdout));
  child.stdin.on("error", () => {}).end(job);
});
const askedBy = (run) => (fs.existsSync(ASKED) ? fs.readFileSync(ASKED, "utf8").split("\n").filter((l) => l.startsWith(`${run} `)).map((l) => l.slice(String(run).length + 1) || null) : []);
const PROGRAMS = ["review-cli.mjs", "pr-cli.mjs", "pr-look.mjs"];

test("FA27: a review, a merge and a look go out as the account of the repository, and with no token of the surroundings that is for another server", { skip: NO_SH }, async () => {
  fs.rmSync(ASKED, { force: true });
  await Promise.all([...Array(12)].map(async (_, i) => {
    const d = dice(1000 + i), provider = d.of(["github", "gitlab"]), { config, repos } = people(d, provider), repo = d.of(repos), program = PROGRAMS[i % 3], run = `r${i}`;
    // What the person's shell has: a token, and the server that it is for.
    const its = d.of(SERVERS[provider].slice(1)), loose = provider === "github" ? { GH_ENTERPRISE_TOKEN: "tok-loose", GH_HOST: its } : { GITLAB_TOKEN: "tok-loose", GITLAB_HOST: d.of([its, `https://${its}/`]) };
    await alone(run, program, { provider, spec: repo.spec, config: JSON.stringify(saved(provider, config)) }, { env: loose });
    const got = askedBy(run), want = tokenOf(config, repo) ?? (repo.server === its ? "tok-loose" : null), said = `seed ${1000 + i}: ${program} on ${repo.spec}, the shell's is for ${its}`;
    assert.ok(got.length, `${said}: nothing was asked`);
    // GitHub's own token and that of the surroundings have two names, and gh takes the one for the server.
    for (const token of got) assert.equal(token?.replace(repo.server === "github.com" ? "tok-loose" : /(?<=.)tok-loose$/, "") || null, want, said);
  }));
});

test("FA28: accounts that are cut off in the middle send nothing, wherever they are cut", { skip: NO_SH }, async () => {
  fs.rmSync(ASKED, { force: true });
  await Promise.all([...Array(6)].map(async (_, i) => {
    const d = dice(2000 + i), provider = d.of(["github", "gitlab"]), { config, repos } = people(d, provider), whole = JSON.stringify(saved(provider, config)), cut = d.n(whole.length), run = `c${i}`;
    const said = await alone(run, d.of(PROGRAMS.slice(0, 2)), { provider, spec: d.of(repos).spec, config: whole.slice(0, cut) });
    assert.deepEqual([askedBy(run).length, JSON.parse(said).error?.kind], [0, "refused"], `seed ${2000 + i}, cut at ${cut}: ${said}`);
  }));
});

test("FA29: a token of the surroundings is given only for the server that is named with it", () => {
  const LOOSE = { github: [["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"], ["GH_HOST"]], gitlab: [["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"], ["GITLAB_HOST", "GITLAB_URI", "GL_HOST"]] };
  const before = { ...process.env };
  try {
    for (let seed = 1; seed <= 400; seed++) {
      const d = dice(seed), provider = d.of(["github", "gitlab"]), [tokens, names] = LOOSE[provider], home = `${provider}.com`, its = d.of(["", "own.corp", home]), about = d.of(["own.corp", home, "evil.test", "own.corp:8443"]);
      for (const k of [...tokens, ...names]) delete process.env[k];
      const token = d.of(tokens);
      process.env[token] = "tok-loose";
      if (its) process.env[d.of(names)] = d.of(["", "https://"]) + its;
      const config = normalizeForgeConfig(saved(provider, { profiles: [{ id: "a", host: "third.test", token: "tok-a" }] }));
      // Without a server named the program takes it for its public one.
      assert.equal(envFor(config, provider, `${about}/o/r`)[token], about === (its || home) ? "tok-loose" : undefined, `seed ${seed}: ${token} for ${its || "nobody"}, asked about ${about}`);
    }
  } finally { for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k]; Object.assign(process.env, before); }
});

test("FA30: the login that this computer has is asked for by the server it is kept for", { skip: NO_SH }, async (t) => {
  const files = { github: at(".config/gh/hosts.yml"), gitlab: at(".config/glab-cli/config.yml") }, was = fs.existsSync(files.gitlab) ? fs.readFileSync(files.gitlab) : null;
  t.after(() => { fs.rmSync(files.github, { force: true }); if (was) fs.writeFileSync(files.gitlab, was); else fs.rmSync(files.gitlab, { force: true }); });
  for (const f of Object.values(files)) fs.mkdirSync(path.dirname(f), { recursive: true });
  // As gh and glab: without a server they tell the login of whatever server is their default.
  W.answer = async (_cmd, args) => {
    const line = /env-run\.mjs$/.test(args[0]) ? args.slice(2) : args, server = line.includes("--hostname") ? line[line.indexOf("--hostname") + 1] : "default.test";
    return { code: 0, stdout: line.includes("status") ? "" : `tok@${server}\n`, stderr: line.includes("status") ? `${server}\n  ✓ Token: tok@${server}\n` : "" };
  };
  for (let seed = 1; seed <= 60; seed++) {
    const d = dice(seed), gh = d.of(["github.com", "ghe.corp", "git.example.org"]), gl = d.of(["gitlab.com", "gl.corp"]);
    fs.writeFileSync(files.github, `${gh}:\n    user: me\n    git_protocol: https\n`);
    fs.writeFileSync(files.gitlab, `host: ${gl}\nhosts:\n    ${gl}:\n        api_host: ${gl}\n`);
    for (const [provider, host] of [["github", gh], ["gitlab", gl]]) {
      const { cli: found } = await cli.detectForgeImportSources(provider, { force: true });
      assert.deepEqual([found.host, found.token], [host, `tok@${host}`], `seed ${seed}: ${provider}`);
    }
  }
});

// What a program gets from a line for Windows PowerShell 5.1: its strings, then the one command line that it makes of them
// (it puts quotes around white space and escapes none), then how a C program reads that line.
function powershell(line) {
  const strings = [], last = line.slice(line.lastIndexOf("& '") + 2), q = "'\u2018\u2019\u201a\u201b";
  for (let i = 0; i < last.length; i++) {
    if (!q.includes(last[i])) { assert.equal(last[i], " ", `outside of a string: ${last.slice(i)}`); continue; }
    let s = "";
    for (i++; !(q.includes(last[i]) && !q.includes(last[i + 1] ?? "x")); i++) { assert.ok(i < last.length, "a string without an end"); s += last[i]; if (q.includes(last[i])) i++; }
    strings.push(s);
  }
  const quotes = (a) => { let n = 0, need = false; for (let i = 0; i < a.length; i++) { if (a[i] === '"' && a[i - 1] !== "\\") n++; else if (/\s/.test(a[i]) && n % 2 === 0) need = true; } return need; };
  const raw = strings.slice(1).map((a) => (quotes(a) ? `"${a}"` : a)).join(" "), out = [];
  let cur = "", inside = false, any = false;
  for (let i = 0; i <= raw.length; i++) {
    if (i === raw.length || (/[ \t]/.test(raw[i]) && !inside)) { if (any) out.push(cur); cur = ""; any = false; continue; }
    any = true;
    let n = 0;
    while (raw[i] === "\\") { n++; i++; }
    if (raw[i] !== '"') { cur += "\\".repeat(n); if (n) { i--; continue; } cur += raw[i] ?? ""; continue; }
    cur += "\\".repeat(n >> 1);
    if (n % 2) cur += '"'; else inside = !inside;
  }
  return [strings[0], ...out];
}
// Words with everything that a shell or a command line has a use for. No backslash at the end, which this PowerShell loses by itself.
const nasty = (d, many) => `x${Array.from({ length: 1 + d.n(many) }, () => d.of(['"', '""', "'", "\u2019", "\\", '\\"', " ", "a", "é", "$env:PATH", "`n", "%PATH%", "--repo", "| & ;", "$(1)"])).join("")}z`;

test("FA31: on Windows a comment arrives as it was written, whatever is in it", { skip: NO_SH }, async () => {
  W.platform = "windows";
  const got = [];
  W.answer = (cmd, args) => {
    const line = /powershell/i.test(cmd) ? powershell(args.at(-1)) : /env-run\.mjs$/.test(args[0]) ? args.slice(2) : [cmd, ...args];
    if (line.includes("comment") || line.includes("note")) got.push(line);
    return { code: 0, stdout: "", stderr: "" };
  };
  for (let seed = 1; seed <= 200; seed++) {
    const d = dice(seed), provider = d.of(["github", "gitlab"]), body = nasty(d, 12), repo = `${provider}.com/acme/app`;
    await cli.commentItem(provider, 7, body, { cwd: HOME, repo });
    assert.deepEqual(got.at(-1).slice(1), provider === "github" ? ["pr", "comment", "7", "--body", body, "--repo", repo] : ["mr", "note", "7", "-m", body, "-R", repo], `seed ${seed}`);
  }
  // And env-run.mjs hands them on.
  W.answer = null;
  for (let seed = 1; seed <= 3; seed++) {
    fs.rmSync(at("calls"), { force: true });
    const body = nasty(dice(seed), 30);
    await cli.commentItem("github", 7, body, { cwd: HOME, repo: "acme/app" });
    assert.equal(lines("calls")[0]?.args[4], body, `seed ${seed}`);
  }
});

test("FA32: on Windows an agent gets its own arguments as they are in its profile, also when that sets variables", () => {
  for (let seed = 1; seed <= 500; seed++) {
    const d = dice(seed), args = Array.from({ length: 1 + d.n(4) }, () => nasty(d, 8)), launch = buildLaunchArgv({ id: "a", name: "A", command: "C:\\Program Files\\it's\\agent.exe", args, env: d.yes(0.8) ? { KEY: nasty(d, 4).replaceAll("&", "") } : {} }, { platform: "windows" });
    assert.deepEqual(/powershell/.test(launch[0]) ? powershell(launch.at(-1)) : launch, ["C:\\Program Files\\it's\\agent.exe", ...args], `seed ${seed}: ${JSON.stringify(launch)}`);
  }
});

test("FA33: a picture is fetched with the token only from the account's own server, in the one header that is dropped when it is sent on", { skip: NO_SH }, async () => {
  for (let seed = 1; seed <= 100; seed++) {
    const d = dice(seed), provider = d.of(["github", "gitlab"]), { config, repos } = people(d, provider), repo = d.of(repos), [host, port] = d.of(["github.com", "gitlab.com", "ghe.corp:8443", "gl.corp", "gl.corp:8443", "evil.test"]).split(":");
    const address = `${d.of(["https", "https", "http"])}://${d.of(["", "", `${repo.server.split(":")[0]}@`])}${host}${port ? `:${port}` : ""}/pic-${seed}.png`, said = `seed ${seed}: ${address} in ${repo.spec}`, seen = [];
    W.ran = [];
    W.answer = (_cmd, args) => { const k = args.indexOf("-K"); if (k >= 0) seen.push(...fs.readFileSync(args[k + 1], "utf8").split("\n")); if (args.includes("-o")) fs.writeFileSync(args[args.indexOf("-o") + 1], "x"); return { code: args.includes("-s") ? 1 : 0, stdout: "", stderr: "" }; };
    await cli.saveForgeConfig(saved(provider, config));
    await cli.downloadForgeAttachment(provider, { url: address, name: "a", ext: "png" }, { repo: repo.spec }).catch(() => {});
    assert.ok(!JSON.stringify(W.ran).includes(MARK), `${said}: in the list of processes`);
    const header = seen.filter((l) => l.startsWith("header")), all = header.join();
    assert.deepEqual(header.map((l) => l.split(":")[0]).filter((l) => l !== 'header = "Authorization'), [], `seed ${seed}`);
    // Whose account asks is accountOf's; whatever it is, its own server is the only one that may hear its token.
    for (const p of config.profiles) if (p.token && all.includes(p.token)) assert.equal(address.startsWith(`https://${p.host}/`), true, `${said}: ${all}`);
    const active = config.profiles.find((p) => p.id === config.activeProfileId);
    if (!Object.keys(config.bindings).length && active.token && address.startsWith(`https://${active.host}/`)) assert.ok(all.includes(active.token), `${said}: its own server gets it`);
  }
});

test("FA34: a gh that does not know a field still shows the pull request when it can do without it, and names the field when not", async () => {
  await cli.saveForgeConfig({});
  for (let seed = 1; seed <= 60; seed++) {
    const d = dice(seed), missing = [...(d.yes() ? ["autoMergeRequest"] : []), ...(d.yes(0.3) ? [d.of(["title", "reviews", "headRefOid", "statusCheckRollup"])] : [])], said = `seed ${seed}: without ${missing}`;
    W.answer = (_cmd, args) => {
      if (!args.includes("--json")) return { code: 0, stdout: "me", stderr: "" };
      const no = args[args.indexOf("--json") + 1].split(",").find((f) => missing.includes(f));
      return no ? { code: 1, stdout: "", stderr: `Unknown JSON field: "${no}"\nAvailable fields:\n  author\n  url` }
        : { code: 0, stdout: JSON.stringify({ number: seed, title: `T${seed}`, state: "OPEN", author: { login: "a" }, ...(!missing.length && { autoMergeRequest: { enabledBy: { login: "bob" } } }) }), stderr: "" };
    };
    const [other] = missing.filter((f) => f !== "autoMergeRequest"), got = await cli.viewItem("github", seed, { cwd: HOME, repo: "acme/app", force: true }).then((x) => [x.title, x.autoMerge?.by ?? null], (e) => e.message);
    if (other) assert.ok(String(got).includes(other), `${said}: ${got}`);
    else assert.deepEqual(got, [`T${seed}`, missing.length ? null : "bob"], said);
  }
  W.answer = null;
});
