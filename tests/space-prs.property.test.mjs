// The pull request on a space's row: the one of its branch and no other, many in one request, none while nobody looks, and
// nothing at all when it could not be asked. Real git repositories and the real program; gh, glab and hc are stand-ins.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { mulberry32 } from "./fuzz-rng.mjs";

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "space-prs-"))), at = (...p) => path.join(HOME, ...p);
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const NO_SH = process.platform === "win32" && "the stand-ins are for sh";
const STUB = fileURLToPath(new URL("../.claude/skills/verify-herdr-workbench/stub-forge.mjs", import.meta.url));
const PROGRAM = fileURLToPath(new URL("../overlay/mods/git-panel/space-prs.mjs", import.meta.url));
for (const d of ["bin", "app/data/herdr-workbench", "app/data/git-panel"]) fs.mkdirSync(at(d), { recursive: true });
for (const name of ["gh", "glab"]) fs.writeFileSync(at("bin", name), `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "${HOME}" ${name} "$@"\n`, { mode: 0o755 });
// The SSH machine: everything after -- runs in the folder that --cwd names, unless it is away.
fs.writeFileSync(at("bin/hc"), `#!/bin/sh\n[ -e "${at("away")}" ] && { echo unreachable >&2; exit 1; }\necho "$*" | tr '\\n' ' ' >> "${at("hc.log")}"; echo >> "${at("hc.log")}"\ncd "$5" || exit 1\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
const tools = (more) => fs.writeFileSync(at("app/data/herdr-workbench/runtime-env.json"), JSON.stringify({ node: process.execPath, gh: at("bin/gh"), glab: at("bin/glab"), hc: at("bin/hc"), ...more }));
tools();
const env = { ...process.env, HOME, PATH: `${at("bin")}${path.delimiter}${process.env.PATH}`, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
for (const k of Object.keys(env)) if (/^(GH|GITHUB|GITLAB|GL)_|^OAUTH_TOKEN$/.test(k)) delete env[k];
const world = (repos, more) => fs.writeFileSync(at("forge.json"), JSON.stringify({ repos, ...more }));
const accounts = (config) => fs.writeFileSync(at("app/data/git-panel/forge-config.json"), JSON.stringify(config));
accounts({});
const calls = () => { const s = fs.existsSync(at("forge.log")) ? fs.readFileSync(at("forge.log"), "utf8") : ""; fs.rmSync(at("forge.log"), { force: true }); return s.split("\n").filter(Boolean); };
const ask = (job, more = {}) => new Promise((resolve, reject) => execFile(process.execPath, [PROGRAM, at("app"), JSON.stringify(job)], { env: { ...env, ...more } }, (e, out, err) => (e ? reject(new Error(err)) : resolve(JSON.parse(out)))));

let made = 0;
function repo(remotes) {
  const dir = at(`r${++made}`);
  const git = (...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  fs.mkdirSync(dir);
  git("init", "-q", "-b", "main"); git("config", "user.name", "T"); git("config", "user.email", "t@example.invalid");
  const commit = () => { git("commit", "-q", "--allow-empty", "-m", "x"); return git("rev-parse", "HEAD"); };
  const tip = commit();
  for (const [name, url] of Object.entries(remotes)) { git("remote", "add", name, url); git("update-ref", `refs/remotes/${name}/main`, tip); }
  // Its branch, as somebody made it: from, and what git remembers of it.
  const branch = (name, { from = "main", ...config } = {}) => { git("branch", "--no-track", name, from); for (const [k, v] of Object.entries(config)) git("config", `branch.${name}.${k}`, v); };
  const refs = (...names) => execFileSync("git", ["update-ref", "--stdin"], { cwd: dir, env, input: names.map((b) => `create refs/heads/${b} ${tip}\n`).join("") });
  const place = (...branches) => ({ id: dir, on: null, cwd: dir, branches });
  return { dir, git, commit, tip, branch, refs, place, async prs(...branches) { return (await ask({ places: [place(...branches)] })).places[dir] ?? {}; } };
}
const refs = (prs) => Object.fromEntries(Object.entries(prs).map(([b, p]) => [b, p.ref]));

test("SP1: a branch gets its own pull request", { skip: NO_SH }, async () => {
  const r = repo({ origin: "git@github.com:acme/app.git" });
  world({ "acme/app": { 1: { head: "feat" }, 2: { head: "main", at: "2026-05-01T00:00:00Z" }, 3: { head: "remote-name" }, 4: { head: "feat", from: "stranger/app", at: "2026-06-01T00:00:00Z" }, 5: { head: "other" }, 6: { head: "fix-7" } } });
  r.branch("feat");
  r.git("branch", "--track", "made-from-main", "origin/main");
  r.branch("local-name", { remote: "origin", merge: "refs/heads/remote-name" });
  r.git("update-ref", "refs/remotes/origin/remote-name", r.tip);
  r.branch("nothing");
  assert.deepEqual(refs(await r.prs("feat", "main", "made-from-main", "nothing", "local-name")), { feat: "#1", main: "#2" });
  r.git("config", "push.default", "upstream");
  assert.deepEqual(refs(await r.prs("local-name")), { "local-name": "#3" }, "under the name that git pushes it to");
});

test("SP2: one from a fork, and never a stranger's with the same name", { skip: NO_SH }, async () => {
  const r = repo({ origin: "https://github.com/me/app.git", upstream: "https://github.com/acme/app.git" });
  world({ "me/app": {}, "acme/app": { 8: { head: "feat", from: "Me/App" }, 9: { head: "feat", from: "stranger/app", at: "2026-06-01T00:00:00Z" } } });
  r.branch("feat");
  assert.deepEqual(refs(await r.prs("feat")), { feat: "#8" });
  r.git("config", "branch.feat.pushRemote", "upstream"); r.git("config", "push.default", "current"); r.git("update-ref", "refs/remotes/upstream/feat", r.tip);
  assert.deepEqual(refs(await r.prs("feat")), {}, "it is pushed to another repository");
});

test("SP2b: the newer ones of strangers with the same name do not hide it", { skip: NO_SH }, async () => {
  const r = repo({ origin: "https://github.com/me/app.git", upstream: "https://github.com/acme/app.git" });
  const others = Array.from({ length: 6 }, (_, i) => [20 + i, { head: "patch-1", from: `stranger${i}/app`, at: `2026-06-0${i + 1}T00:00:00Z` }]);
  world({ "me/app": {}, "acme/app": { 8: { head: "patch-1", from: "me/app" }, ...Object.fromEntries(others) } });
  r.branch("patch-1");
  assert.deepEqual(refs(await r.prs("patch-1")), { "patch-1": "#8" });
});

test("SP2c: a check that failed is seen, also when the required ones passed", { skip: NO_SH }, async () => {
  const r = repo({ origin: "https://github.com/acme/app.git", lab: "https://gitlab.com/g/p.git" });
  world({ "acme/app": { 1: { head: "a", checks: [{ state: "pass", required: true }, { state: "fail" }] } }, "g/p": { 2: { head: "b", checks: [{ state: "pass" }, { state: "fail", may: true }] }, 3: { head: "c", checks: [{ state: "pass" }] } } });
  r.refs("a", "b", "c");
  const got = await r.prs("a", "b", "c");
  assert.deepEqual([got.a.ci, got.b.ci, got.c.ci], ["fail", "part", "pass"]);
});

test("SP2d: however many strangers use the name, a branch shows its own one, with what became of its checks", { skip: NO_SH }, async () => {
  for (let seed = 1; seed <= 4; seed++) {
    const rand = mulberry32(seed * 9973), of = (list) => list[Math.floor(rand() * list.length)], gitlab = seed % 2 === 0, [mine, up] = gitlab ? ["me/p", "g/p"] : ["me/app", "acme/app"], host = gitlab ? "gitlab.com" : "github.com";
    const r = repo({ origin: `https://${host}/${mine}.git`, upstream: `https://${host}/${up}.git` }), prs = {}, want = {};
    let n = 10;
    const branches = Array.from({ length: 10 }, (_, i) => `patch-${i}`);
    for (const head of branches) {
      const checks = Array.from({ length: of([0, 1, 2, 3]) }, () => ({ state: of(["pass", "pass", "fail", "fail", "running"]), may: gitlab && rand() < 0.7, required: rand() < 0.5 })), is = (state, may) => checks.some((c) => c.state === state && (!gitlab || c.may === may));
      if (rand() < 0.8) {
        prs[++n] = { head, from: of([mine, mine.toUpperCase()]), checks };
        // GitHub says that one failed before it says that another one runs, GitLab the other way round.
        const runs = checks.some((c) => c.state === "running"), failed = is("fail", false);
        want[head] = [`${gitlab ? "!" : "#"}${n}`, !checks.length ? "" : gitlab && runs ? "pending" : failed ? "fail" : runs ? "pending" : is("fail", true) && gitlab ? "part" : "pass"];
      }
      // All newer than its own.
      for (let k = Math.floor(rand() * (gitlab ? 5 : 10)); k > 0; k--) prs[++n] = { head, from: `stranger${k}/app`, at: `2026-06-${String(10 + k)}T00:00:00Z`, checks: [{ state: "pass" }] };
    }
    world({ [mine]: {}, [up]: prs });
    r.refs(...branches);
    const got = await r.prs(...branches);
    assert.deepEqual(Object.fromEntries(Object.entries(got).map(([b, p]) => [b, [p.ref, p.ci]])), want, `seed ${seed}`);
  }
});

test("SP3: the branches that a worktree of a pull request makes, and what gh follows", { skip: NO_SH }, async () => {
  const r = repo({ origin: "https://github.com/me/app.git", "up-stream": "https://github.com/acme/app.git", lab: "https://gitlab.com/g/sub/p.git" });
  world({ "me/app": { 7: {}, 70: { head: "pr-7-fix" } }, "acme/app": { 7: { state: "merged" }, 12: {} }, "g/sub/p": { 7: { draft: true, checks: [{ state: "running" }] } } });
  for (const b of ["pr-7", "pr-7-up-stream", "mr-7-lab", "pr-7-lab", "pr-7-fix", "pr-99"]) r.branch(b);
  r.branch("contributor", { remote: "up-stream", merge: "refs/pull/12/head" });
  const got = await r.prs("pr-7", "pr-7-up-stream", "mr-7-lab", "pr-7-lab", "pr-7-fix", "pr-99", "contributor");
  assert.deepEqual(Object.fromEntries(Object.entries(got).map(([b, p]) => [b, p.url])), {
    "pr-7": "https://github.com/me/app/pull/7", "pr-7-up-stream": "https://github.com/acme/app/pull/7", "mr-7-lab": "https://gitlab.com/g/sub/p/-/merge_requests/7",
    "pr-7-fix": "https://github.com/me/app/pull/70", contributor: "https://github.com/acme/app/pull/12",
  });
  assert.deepEqual([got["pr-7-up-stream"].state, got["mr-7-lab"].draft, got["mr-7-lab"].ci], ["merged", true, "pending"]);
});

test("SP4: a merged or closed one is told only while the branch is at its commits; an open one goes first", { skip: NO_SH }, async () => {
  const r = repo({ origin: "https://github.com/acme/app.git" });
  r.branch("done"); r.branch("again");
  world({ "acme/app": { 1: { head: "done", state: "merged", sha: "later", shas: [r.tip] }, 2: { head: "again", state: "closed", sha: r.tip, at: "2026-09-01T00:00:00Z" }, 3: { head: "again", checks: [{ state: "pass" }] } } });
  const got = await r.prs("done", "again");
  assert.deepEqual([got.done.state, got.again.ref, got.again.ci], ["merged", "#3", "pass"]);
  world({ "acme/app": { 1: { head: "done", state: "merged", sha: r.tip }, 2: { head: "again", state: "closed", sha: r.tip } } });
  assert.deepEqual(Object.values(await r.prs("done", "again")).map((p) => p.state), ["merged", "closed"]);
  r.git("checkout", "-q", "done"); r.commit();
  assert.deepEqual(refs(await r.prs("done", "again")), { again: "#2" }, "new work under an old name");
});

const profile = (id, host = "github.com") => ({ id, host, token: `tok-${id}` });

test("SP5: 30 spaces in 10 repositories of two accounts are two requests, each with its own token", { skip: NO_SH }, async (t) => {
  accounts({ github: { activeProfileId: "me", profiles: [profile("me"), profile("work")], bindings: { "github.com/acme": "work" } } });
  const repos = {}, places = [];
  for (let i = 0; i < 10; i++) {
    const name = `${i % 2 ? "acme" : "me"}/app${i}`, r = repo({ origin: `https://github.com/${name}.git` });
    repos[name] = {};
    r.refs("a", "b", "c");
    for (const [n, b] of ["a", "b", "c"].entries()) repos[name][n + 1] = { head: b };
    places.push(r.place("a", "b", "c"));
  }
  world(repos); calls();
  const { places: got } = await ask({ places });
  assert.equal(Object.values(got).flatMap((p) => Object.values(p)).length, 30);
  const asked = calls();
  t.diagnostic(`requests for 30 spaces in 10 repositories, two accounts: ${asked.length}`);
  assert.equal(asked.length, 2, asked.join("\n"));
  for (const line of asked) assert.doesNotMatch(line, line.startsWith("gh tok-work ") ? / me\// : / acme\//);
  assert.deepEqual(asked.map((l) => l.split(" ")[1]).sort(), ["tok-me", "tok-work"]);
  assert.doesNotMatch(asked.map((l) => l.split(" ").slice(2).join(" ")).join(), /tok-/);

  const big = repo({ origin: "https://github.com/me/big.git" }), many = Array.from({ length: 90 }, (_, i) => `b${i}`);
  big.refs(...many);
  world({ "me/big": Object.fromEntries(many.map((b, i) => [i + 1, { head: b }])) });
  assert.equal(Object.keys(await big.prs(...many)).length, 90);
  assert.equal(calls().length, 3, "no request is longer than a command line may be");
  accounts({});
});

test("SP6: a token of the surroundings goes to no server that a repository names", { skip: NO_SH }, async () => {
  const evil = repo({ origin: "https://gitlab.evil.test/g/p.git" }), good = repo({ origin: "https://gitlab.com/g/p.git" });
  world({ "g/p": { 1: { head: "feat" } } });
  evil.branch("feat"); good.branch("feat"); calls();
  await ask({ places: [evil.place("feat"), good.place("feat")] }, { GITLAB_TOKEN: "tok-loose" });
  assert.deepEqual(calls().map((l) => l.replace(/ -f .*/, "")).sort(), ["glab - api graphql --hostname gitlab.evil.test", "glab tok-loose api graphql --hostname gitlab.com"]);
  await ask({ places: [evil.place("feat")] }, { GITLAB_TOKEN: "tok-loose", GITLAB_HOST: "https://gitlab.evil.test" });
  assert.match(calls()[0], /^glab tok-loose /, "it is that server's");
});

test("SP7: whoever does not answer is left alone, and the others are asked", { skip: NO_SH }, async () => {
  const r = repo({ origin: "https://github.com/acme/app.git", lab: "https://gitlab.com/g/p.git" });
  r.branch("feat"); calls();
  const job = { places: [r.place("feat")] }, soon = (until, min) => assert.ok(Math.abs(until - Date.now() - min * 60000) < 20000, String(until - Date.now()));
  const repos = { "acme/app": { 1: { head: "feat" } }, "g/p": {} };
  for (const [mode, min] of [["limit", 30], ["auth", 15]]) {
    world(repos, { mode });
    const { places, wait, failed } = await ask(job);
    assert.deepEqual([places, Object.keys(wait).sort(), failed], [{}, ["github:github.com:default", "gitlab:gitlab.com:default"], false]);
    Object.values(wait).forEach((until) => soon(until, min));
    calls();
    world(repos);
    const again = await ask({ ...job, wait });
    assert.deepEqual([again, calls()], [{ places: {}, wait, failed: false }, []], "not asked before its time");
  }
  world(repos, { mode: "net" });
  assert.deepEqual(await ask(job), { places: {}, wait: {}, failed: true });
  tools({ gh: at("bin/none") });
  world(repos);
  fs.renameSync(at("bin/gh"), at("bin/gh-away"));
  try { assert.deepEqual(Object.keys((await ask(job, { PATH: "/usr/bin:/bin" })).wait), ["github:github.com:default"], "no gh"); } finally { fs.renameSync(at("bin/gh-away"), at("bin/gh")); tools(); }
  // Few requests are left for the person: this is the last one until the hour is over.
  const resetAt = new Date(Date.now() + 20 * 60000).toISOString();
  world(repos, { remaining: 499, resetAt });
  const last = await ask(job);
  assert.deepEqual([refs(last.places[r.dir]), last.wait], [{ feat: "#1" }, { "github:github.com:default": Date.parse(resetAt) }]);
  // One repository that this account can't see, or a folder that is gone, takes nothing from the others.
  const hidden = repo({ origin: "https://github.com/acme/secret.git" });
  hidden.branch("feat"); world(repos); calls();
  const some = await ask({ places: [hidden.place("feat"), { ...r.place("feat"), id: "gone", cwd: at("gone") }, r.place("feat")] });
  assert.deepEqual([Object.keys(some.places), some.failed, some.wait], [[r.dir], false, {}]);
  assert.equal(calls().length, 2);
});

test("SP8: a repository on an SSH machine is read there with one command, and asked about from here", { skip: NO_SH }, async () => {
  const r = repo({ origin: "https://github.com/acme/app.git" });
  world({ "acme/app": { 1: { head: "feat" }, 7: {} } });
  accounts({ github: { profiles: [profile("me")] } });
  r.branch("feat"); r.branch("pr-7"); calls();
  const there = { ...r.place("feat", "pr-7"), on: "box" };
  assert.deepEqual(refs((await ask({ places: [there] })).places[r.dir]), { feat: "#1", "pr-7": "#7" });
  const log = fs.readFileSync(at("hc.log"), "utf8").trim().split("\n");
  assert.equal(log.length, 1);
  assert.match(log[0], /^exec --on box --cwd .* refs\/heads\/feat refs\/heads\/pr-7$/);
  assert.doesNotMatch(log[0], /tok-/);
  assert.equal(calls().length, 1);
  fs.writeFileSync(at("away"), "");
  assert.deepEqual(await ask({ places: [there] }), { places: {}, wait: {}, failed: false });
  assert.deepEqual(calls(), []);
  accounts({});
});

// The sidebar's part. Elements record their calls; handlers can then be run.
const S = globalThis.__spacePrs = { shared: {}, runs: [], visible: true, platform: "macos", width: 268, spaces: [], execs: [], answer: async () => ({ code: 1, stdout: "", stderr: "" }) };
const kit = `
  const el = (tag) => new Proxy({ tag, kids: [], handlers: {}, props: {} }, { get(o, k, me) {
    if (k in o) return o[k];
    if (typeof k === "symbol" || k === "then") return undefined;
    return (...a) => {
      if (k === "when") return a[0] ? a[1](me) : me;
      if (k === "child") o.kids.push(a[0]); else if (k === "children") o.kids.push(...a[0]);
      else if (k === "hover") a[0](el("style"));
      else if (k.startsWith("on_")) o.handlers[k + (typeof a[0] === "string" ? ":" + a[0] : "")] = a.at(-1);
      else o.props[k] = a[0];
      return me;
    };
  } });
  const made = { new: () => el("state") };
  export class View {}
  export const div = () => el("div"), svg = (p) => el(p), image = (p) => el(p), v_flex = div, h_flex = div;
  export const ScrollHandle = made, InputState = made, Input = made, Scrollbar = { vertical: div, horizontal: div }, VirtualListScrollHandle = made;`;
const herdr = `
  const S = globalThis.__spacePrs, none = () => null, list = () => [];
  export const spaces = () => S.spaces, panes = list, agents = list, terminals = list, machines = () => [{ name: null, layout: "ready" }];
  export const shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.shared[k] = v; }, run = (...a) => { S.runs.push(a); }, openOverlay = none, theme = () => new Proxy({}, { get: (_, k) => String(k) });
  export const window = () => ({ visible: S.visible, active: S.visible, platform: S.platform }), layout = () => ({ id: "root", children: [{ id: "sidebar", size: { px: S.width } }] });
  export const layoutOptions = () => ({}), props = () => ({}), home = () => S.home ?? "/Users/me", appHome = () => S.app ?? "/none", checking = () => true, keys = list, settings = () => ({});
  export const notify = (n) => { S.runs.push(["notify", n]); }, closeOverlay = none, focused = none, watchFolder = none, nextCommand = none, readTextFile = async () => null, writeTextFile = none, pickFolder = none;
  export const exec = (...a) => { S.execs.push(a); return S.answer(...a); }, hc = async () => ({ code: 1, stdout: "", stderr: "" }), knownAgents = async () => [], app = window;`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : next(spec, ctx)) });
globalThis.localStorage ??= { getItem: () => null, setItem() {} };
globalThis[Symbol.for("herdr.nodeBin.v1")] = "/bin/node";
const { SpacePrs } = await import("../overlay/mods/spaces-sidebar/space-prs.js");
const { default: Sidebar } = await import("../overlay/mods/spaces-sidebar/main.js");

const MIN = 60000, START = Date.parse("2027-03-01T09:00:00Z"), NONE = new Set();
const g = (repo, branch, more) => ({ repo: JSON.stringify([null, `/w/${repo}/.git`]), top: `/w/${repo}`, name: repo, branch, ahead: 0, behind: 0, ...more });
const thirty = () => Array.from({ length: 30 }, (_, i) => g(`r${i % 10}`, `b${i}`));
// A sidebar on a clock that is set. `pr(repo, branch)` is what the servers know; every run of the program is one round of requests.
function clock(t) {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  Object.assign(S, { visible: true, shared: {}, runs: [], platform: "macos" });
  const w = { now: START, prs: new SpacePrs(), git: thirty(), folded: NONE, drawn: 0, rounds: [], said: {}, pr: () => ({ ref: "#1", state: "open", draft: false, ci: "", url: "https://x.test/1" }) };
  S.answer = async (_node, [, , job]) => {
    const { places, wait } = JSON.parse(job);
    w.rounds.push({ places, wait, branches: places.flatMap((p) => p.branches) });
    if (!w.said) return { code: 1, stdout: "", stderr: "broken" };
    return { code: 0, stderr: "", stdout: JSON.stringify({ places: Object.fromEntries(places.map((p) => [p.id, Object.fromEntries(p.branches.map((b) => [b, w.pr(p.id, b)]).filter(([, x]) => x))])), wait: {}, failed: false, ...w.said }) };
  };
  const cx = { notify: () => { w.drawn++; }, spawn: (fn) => { w.running = fn(cx); } };
  w.pass = async (ms) => { for (let i = 0; i < ms; i += 5000) { t.mock.timers.setTime(w.now += 5000); w.prs.look(cx, w.git, w.folded); await w.running; } };
  w.count = async (ms) => { const from = w.rounds.length; await w.pass(ms); return w.rounds.length - from; };
  w.shown = (x = w.git[0]) => { const [el] = w.prs.badge(x, new Proxy({}, { get: (_, k) => k }), "s"); return el ? words(el) : null; };
  return w;
}
const words = (n) => (typeof n === "string" ? n : (n?.kids ?? []).map(words).filter(Boolean).join(" "));

test("SP9: how often it asks: at rest, while checks run, while everything changes, and never while hidden", async (t) => {
  const w = clock(t);
  await w.pass(MIN);
  assert.deepEqual([w.rounds.length, w.rounds[0].places.length, w.rounds[0].branches.length], [1, 10, 30], "all repositories at once");
  await w.pass(60 * MIN);
  const rest = await w.count(60 * MIN);
  w.pr = () => ({ ref: "#1", state: "open", draft: false, ci: "pending", url: "" });
  await w.pass(20 * MIN);
  const checks = await w.count(60 * MIN);
  let n = 0;
  w.pr = () => ({ ref: `#${++n}`, state: "open", draft: false, ci: "", url: "" });
  await w.pass(20 * MIN);
  const busy = await w.count(60 * MIN);
  S.visible = false;
  const hidden = await w.count(180 * MIN);
  t.diagnostic(`rounds an hour for 30 spaces in 10 repositories: ${rest} at rest, ${checks} while checks run, ${busy} while something changes each time, ${hidden} hidden. A round is one request for each server and account.`);
  assert.deepEqual([rest <= 4, checks <= 15, busy <= 30, hidden], [true, true, true, 0]);
  assert.ok(rest > 0 && checks > 10 && busy > 25);
  assert.equal(S.runs.length, 0);
});

test("SP10: what is old is not drawn: after the window was hidden, and when nobody answers any more", async (t) => {
  const w = clock(t);
  await w.pass(MIN);
  assert.equal(w.shown(), "#1");
  S.visible = false;
  await w.pass(30 * MIN);
  S.visible = true;
  assert.equal(w.shown(), null, "half an hour old");
  await w.pass(5000);
  assert.equal(w.shown(), "#1", "asked at once");

  w.said = null;
  await w.pass(5 * MIN);
  assert.equal(w.shown(), null, "the program failed");
  assert.ok(await w.count(60 * MIN) <= 16);
  w.said = {};
  await w.pass(5 * MIN);
  assert.equal(w.shown(), "#1", "back within some minutes");
  w.said = { places: {}, failed: true };
  await w.pass(17 * MIN);
  assert.equal(w.shown(), null, "offline");
  assert.deepEqual(S.runs, [], "and nobody is told");
});

test("SP11: a new branch, a push and another account are asked about soon, a folded machine not at all", async (t) => {
  const w = clock(t);
  await w.pass(90 * MIN);
  w.git = [...w.git, g("r1", "new"), g("r2", "(detached)"), null];
  assert.equal(await w.count(15000), 1);
  assert.ok(w.rounds.at(-1).branches.includes("new"));
  w.git.push(g("r3", "newer"));
  assert.equal(await w.count(15000), 1);
  assert.deepEqual(w.rounds.at(-1).branches, ["newer"], "it alone, as the others were asked about just now");
  assert.equal(w.shown(w.git[30]), "#1");
  assert.equal(w.shown(g("r2", "(detached)")), null);
  await w.pass(90 * MIN);
  w.git[0] = { ...w.git[0], ahead: 1 };
  await w.pass(5000);
  w.git[0] = { ...w.git[0], ahead: 0 };
  assert.ok(await w.count(2.2 * MIN) >= 1, "the checks begin anew after a push");
  await w.pass(90 * MIN);
  w.said = { places: {}, wait: { "github:github.com:default": START + 1e9 } };
  await w.pass(20 * MIN);
  assert.ok(w.rounds.at(-1).wait["github:github.com:default"], "it is told again whom not to ask");
  S.shared["git-panel.accounts"] = 2;
  assert.equal(await w.count(10000), 1);
  assert.deepEqual(w.rounds.at(-1).wait, {});

  w.git.push({ ...g("r9", "there"), repo: JSON.stringify(["box", "/w/.git"]) });
  w.folded = new Set(["box"]);
  await w.pass(20 * MIN);
  assert.ok(!w.rounds.at(-1).branches.includes("there"));
  w.folded = NONE;
  await w.pass(15000);
  assert.deepEqual(w.rounds.at(-1).places.filter((p) => p.on).map((p) => [p.on, p.cwd, p.branches]), [["box", "/w/r9", ["there"]]]);
});

test("SP12: the program is found on Windows too, and gets no shell", async (t) => {
  const w = clock(t);
  S.platform = "windows"; S.home = S.app = "C:\\Users\\me";
  globalThis[Symbol.for("herdr.nodeBin.v1")] = "C:\\Program Files\\nodejs\\node.exe";
  S.execs = [];
  try {
    await w.pass(MIN);
    const [cmd, [script, app, job], opts] = S.execs[0];
    assert.deepEqual([S.execs.length, cmd, script, app, opts.cwd], [1, "C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\me/mods/git-panel/space-prs.mjs", "C:\\Users\\me", "C:\\Users\\me"]);
    assert.ok(JSON.parse(job).places.length === 10 && job.length < 30000);
    assert.equal(w.shown(), "#1");
  } finally { S.home = S.app = undefined; S.platform = "macos"; globalThis[Symbol.for("herdr.nodeBin.v1")] = "/bin/node"; }
});

test("SP13: every state can be read without its color, and a click opens the page and not the space", async (t) => {
  const w = clock(t);
  await w.pass(MIN);
  S.spaces = [{ id: "a", name: "alpha", folder: "/w/r0", tabs: [] }, { id: "b", name: "beta", folder: "/w/none", tabs: [] }];
  const opened = [], cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() { cx.stopped = true; }, spawn() {}, timer: { every() {} }, open_url: (u) => opened.push(u) };
  const view = new Sidebar();
  view.init({}, cx);
  view.git = { [JSON.stringify([null, "/w/r0"])]: g("r0", "b0"), [JSON.stringify([null, "/w/none"])]: g("r5", "none") };
  const row = (id) => { let hit; (function walk(n) { if (n?.props?.id === id) hit = n; n?.kids?.forEach(walk); })(view.render(cx)); return hit; };
  const bare = words(row("space-a")), size = (n) => 1 + (n?.kids ?? []).reduce((sum, k) => sum + size(k), 0), before = size(row("space-a"));
  view.prs = w.prs;
  const seen = {};
  for (const [name, pr] of Object.entries({
    plain: {}, pass: { ci: "pass" }, part: { ci: "part" }, fail: { ci: "fail" }, pending: { ci: "pending" }, draft: { draft: true, ci: "fail" }, merged: { state: "merged", ci: "pass" }, closed: { state: "closed", draft: true }, gitlab: { ref: "!4" },
  })) {
    w.prs.prs.set(`${g("r0").repo}\0b0`, { ref: "#12", state: "open", draft: false, ci: "", url: "https://github.com/o/r/pull/12", ...pr });
    const el = row("pr-a");
    seen[name] = [words(el), el.props.tooltip];
  }
  assert.deepEqual(seen, {
    plain: ["#12", "PR #12。点击在浏览器打开"], pass: ["#12 ✓", "PR #12：检查通过。点击在浏览器打开"], fail: ["#12 ✕", "PR #12：检查没有通过。点击在浏览器打开"], pending: ["#12 ●", "PR #12：检查还在跑。点击在浏览器打开"],
    part: ["#12 !", "PR #12：必需的检查通过，有的任务失败。点击在浏览器打开"],
    draft: ["#12 草稿 ✕", "PR #12：草稿，检查没有通过。点击在浏览器打开"], merged: ["#12 已合并", "PR #12：已合并。点击在浏览器打开"], closed: ["#12 已关闭", "PR #12：已关闭。点击在浏览器打开"], gitlab: ["!4", "MR !4。点击在浏览器打开"],
  });
  assert.equal(new Set(Object.values(seen).map(([text]) => text)).size, 9);

  const button = row("pr-a");
  cx.stopped = false; button.handlers["on_mouse_down:left"]({}, cx);
  assert.ok(cx.stopped, "the row is not pressed");
  cx.stopped = false; button.handlers.on_click({}, cx);
  assert.deepEqual([opened, cx.stopped, S.runs], [["https://github.com/o/r/pull/12"], true, []]);
  await w.pass(90 * MIN);
  button.handlers.on_click({}, cx);
  assert.equal(await w.count(5000), 1, "who opened it may have changed it");
  w.prs.prs.set(`${g("r0").repo}\0b0`, { ref: "#12", state: "open", draft: false, ci: "", url: "file:///etc/passwd" });
  row("pr-a").handlers.on_click({}, cx);
  assert.equal(opened.length, 2, "only a web page");

  // Without one the row is what it was, and the name keeps its room: both texts have a least width, and give way in proportion.
  const room = (n) => [n?.props?.min_w === 48 ? n.props.flex_shrink ?? 1 : [], ...(n?.kids ?? []).map(room)].flat();
  assert.deepEqual([room(row("space-a")), room(row("space-b"))], [[100], [1, 1]]);
  assert.equal(row("pr-b"), undefined);
  w.prs.prs.clear();
  assert.deepEqual(room(row("space-a")), [1, 1]);
  assert.deepEqual([words(row("space-a")), size(row("space-a"))], [bare, before]);
});
