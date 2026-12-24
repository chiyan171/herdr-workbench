// The changes of one turn of an agent (git-diff/turns.mjs): taking a snapshot changes nothing of the person's, and a turn
// that is taken back and put back again leaves the checkout byte for byte as it was. With real Git, in real folders.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE = path.join(ROOT, "overlay/mods/git-diff/turns.mjs");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-turns-")));
after(() => { execFileSync("chmod", ["-R", "u+rwX", tmp]); fs.rmSync(tmp, { recursive: true, force: true }); });
const posix = { skip: process.platform === "win32" && "needs POSIX names and modes" };
const env = { ...process.env, LC_ALL: "C", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" };

const sha = (b) => createHash("sha1").update(b).digest("hex");
const run = (root, args, input) => execFileSync("git", args, { cwd: root, env, input: input && Buffer.from(input), stdio: ["pipe", "pipe", "pipe"] }).toString("utf8").trim();

let count = 0;
function repo(files = {}, { commit = true, dir } = {}) {
  const root = dir ?? path.join(tmp, `r${++count}`);
  fs.mkdirSync(root, { recursive: true });
  const r = {
    root,
    git: (...args) => run(root, args),
    at: (name) => path.join(root, name),
    put: (name, text, mode) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); if (mode) fs.chmodSync(path.join(root, name), mode); },
    text: (name) => { try { return fs.readFileSync(path.join(root, name), "utf8"); } catch { return null; } },
    store: () => path.resolve(root, run(root, ["rev-parse", "--absolute-git-dir"]), "herdr-turns"),
  };
  if (!dir) r.git("init", "-q", "-b", "main");
  for (const [name, text] of Object.entries(files)) r.put(name, text);
  if (commit && !dir) { r.git("add", "-A"); r.git("commit", "-q", "--allow-empty", "-m", "base"); }
  return r;
}

// Windows is played by a node that says it is on Windows.
const AS_WINDOWS = `data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" });')}`;
const tell = (command, data, { windows, more } = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, [...(windows ? ["--import", AS_WINDOWS] : []), ENGINE, command, JSON.stringify(data)], { env: { ...env, ...more } });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  child.on("close", () => { try { resolve(JSON.parse(out)); } catch { resolve({ error: `${out}${err}` }); } });
});
const ask = async (...a) => { const r = await tell(...a); assert.ok(!r.error, r.error); return r; };

const begin = async (r, o = {}) => (await ask("start", { cwd: r.root, terminal: "t7", agent: "Claude Code", title: "a task", ...o.data }, o)).id;
const finish = (r, id, o) => ask("end", { root: r.root, id }, o);
const plan = (r, id, agents = [], o) => ask("plan", { root: r.root, id, agents }, o);
const kept = async (r, o) => (await ask("list", { cwd: r.root }, o)).turns;
async function takeBack(r, id, o) {
  const p = await plan(r, id, [], o);
  assert.deepEqual([p.refused, p.blocked], [null, []]);
  return { ...await ask("back", { root: r.root, id, agents: [], sure: p.sure }, o), plan: p };
}
async function turn(r, work, o) {
  const id = await begin(r, o);
  await work();
  return { id, ...await finish(r, id, o) };
}

// Every file of the checkout: its kind, who may read it and its bytes.
function files(r) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(Buffer.from(dir), { withFileTypes: true, encoding: "buffer" })) {
      const full = Buffer.concat([Buffer.from(`${dir}/`), e.name]), key = full.toString("latin1").slice(r.root.length + 1);
      if (key === ".git") continue;
      if (e.isDirectory()) walk(full.toString());
      else if (e.isSymbolicLink()) out[key] = `link ${fs.readlinkSync(full)}`;
      else { const mode = fs.lstatSync(full).mode & 0o777; out[key] = `${mode.toString(8)} ${(mode & 0o400) ? sha(fs.readFileSync(full)) : "closed"}`; }
    }
  };
  walk(r.root);
  return out;
}

// What the person has in Git: the index byte for byte, HEAD, branches, stashes, the status, and every file in .git but the snapshots.
function theirs(r) {
  const dir = path.dirname(r.store()), all = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const full = path.join(d, e.name); if (e.name.startsWith("herdr-turns")) continue; if (e.isDirectory()) walk(full); else all[path.relative(dir, full)] = sha(fs.readFileSync(full)); } };
  walk(dir);
  return { all, status: run(r.root, ["--no-optional-locks", "status", "--porcelain=v2", "-z", "--ignored", "-uall", "--branch"]), stash: r.git("stash", "list"), refs: r.git("for-each-ref"), log: r.git("log", "--all", "--oneline") };
}

function random(seed) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, int: (n) => Math.floor(next() * n), pick: (l) => l[Math.floor(next() * l.length)], chance: (p) => next() < p };
}

// ---- random work

const ODD = ["with space.txt", "名字.md", "quote\"s.txt", "tab\there.txt", "new\nline.txt", "-dash.txt", ":colon", "star*[a].txt", "back\\slash", "dir with space/in ner.txt", "#hash", "~tilde", "é.txt", "deep/er/than/that.js", "%25.txt", "$HOME.txt", "a'b.txt"];
const text = (rnd) => Array.from({ length: rnd.int(30) }, () => `line ${rnd.int(1000)}`).join("\n") + (rnd.chance(0.7) ? "\n" : "");

// One change of the kinds an agent or a person makes, `free` for the names it may touch.
function change(r, rnd, free, nth) {
  const now = Object.keys(files(r)).map((n) => Buffer.from(n, "latin1").toString("utf8")).filter((n) => free(n) && !n.startsWith("ignored") && n !== ".gitignore"), name = now.length ? rnd.pick(now) : null;
  const act = rnd.int(9);
  if (act === 0 || !name) r.put(`made${nth}/${rnd.pick(ODD)}`, text(rnd), rnd.chance(0.2) ? 0o755 : rnd.chance(0.2) ? 0o600 : 0);
  else if (act === 1) fs.unlinkSync(r.at(name));
  else if (act === 2) { const to = `moved${nth}/${path.basename(name)}`; fs.mkdirSync(path.dirname(r.at(to)), { recursive: true }); fs.renameSync(r.at(name), r.at(to)); }
  else if (act === 3 && !fs.lstatSync(r.at(name)).isSymbolicLink()) fs.chmodSync(r.at(name), fs.lstatSync(r.at(name)).mode & 0o100 ? 0o644 : 0o755);
  else if (act === 4) { fs.unlinkSync(r.at(name)); fs.symlinkSync(`to ${rnd.int(9)}`, r.at(name)); }
  else if (act === 5) { fs.unlinkSync(r.at(name)); r.put(`${name}/inside.txt`, text(rnd)); }
  else if (act === 6) fs.writeFileSync(r.at(`bin${nth}`), Buffer.from([0, 255, rnd.int(256), 0, 10]));
  else if (!fs.lstatSync(r.at(name)).isSymbolicLink()) fs.writeFileSync(r.at(name), text(rnd));
  if (rnd.chance(0.2)) r.put(`ignored/${rnd.int(5)}`, text(rnd));
}

function randomRepo(rnd) {
  const r = repo({}, { commit: false });
  r.put(".gitignore", "ignored/\n*.log\n");
  for (const name of [...ODD, "src/a.js", "src/b.js", "src/lib/c.js", "run.sh"]) if (rnd.chance(0.7)) r.put(name, text(rnd), rnd.chance(0.2) ? 0o755 : 0);
  if (rnd.chance(0.9)) { r.git("add", "-A"); r.git("commit", "-q", "--allow-empty", "-m", "base"); }
  for (let i = 0; i < 8; i++) change(r, rnd, () => true, `-own${i}`);
  // Some of it is staged, some of that has changed again since.
  for (const name of run(r.root, ["ls-files", "-z", "-m", "-o", "--exclude-standard"]).split("\0").filter(Boolean)) if (rnd.chance(0.5)) try { run(r.root, ["--literal-pathspecs", "add", "-A", "--", name]); } catch { /* it is gone, never having been added */ }
  for (let i = 0; i < 4; i++) change(r, rnd, () => true, `-own-later${i}`);
  if (rnd.chance(0.4) && run(r.root, ["for-each-ref"])) { r.put("stashed.txt", "s\n"); r.git("stash", "push", "-q", "-u", "--", "stashed.txt"); }
  return r;
}

// The files that a snapshot has to have, read from the disk without the code under test.
const visible = (r) => Object.fromEntries(run(r.root, ["-c", "core.quotePath=false", "ls-files", "-z", "-c", "-o", "--exclude-standard"]).split("\0").filter(Boolean).flatMap((name) => {
  const all = files(r), key = Buffer.from(name).toString("latin1");
  return key in all ? [[name, all[key]]] : [];
}));
const asGit = (entry) => (entry?.startsWith("link") ? entry : entry?.replace(/^(\d+)/, (m) => (parseInt(m, 8) & 0o100 ? "755" : "644")));

async function round(seed, o = {}) {
  const rnd = random(seed), r = randomRepo(rnd);
  let mine = theirs(r), disk = files(r);
  const id = await begin(r, o);
  assert.deepEqual(theirs(r), mine, "the start changed something of the person's in Git");
  assert.deepEqual(files(r), disk, "the start changed a file");

  const first = visible(r), was = files(r), index = sha(fs.existsSync(r.at(".git/index")) ? fs.readFileSync(r.at(".git/index")) : "");
  for (let i = 0; i < 6; i++) change(r, rnd, () => true, `-turn${i}`);
  mine = theirs(r); disk = files(r);
  await finish(r, id, o);
  assert.deepEqual(theirs(r), mine, "the end changed something of the person's in Git");
  assert.deepEqual(files(r), disk, "the end changed a file");

  const last = visible(r), names = [...new Set([...Object.keys(first), ...Object.keys(last)])].filter((n) => asGit(first[n]) !== asGit(last[n])).sort();
  const [t] = await kept(r, o);
  if (!names.length) { assert.equal(t, undefined, "a turn that changed nothing is not kept"); return; }
  const shown = run(r.root, [`--git-dir=${t ? r.store() : ""}`, "diff", "--name-only", "--no-renames", "-z", t.start, t.end]).split("\0").filter(Boolean).sort();
  assert.deepEqual(shown, names, "the turn names the files that changed in it, and no other");
  assert.equal(t.files, names.length);

  // The person goes on, in files the turn did not touch.
  for (let i = 0; i < 4; i++) change(r, rnd, (n) => !names.some((m) => m === n || m.startsWith(`${n}/`) || n.startsWith(`${m}/`)), `-after${i}`);
  mine = theirs(r); disk = files(r);
  const done = await takeBack(r, id, o);
  const now = files(r), want = { ...disk };
  for (const n of names) { const key = Buffer.from(n).toString("latin1"); if (first[n]) want[key] = was[key]; else delete want[key]; }
  // Git keeps whether a file can be run, and this keeps a closed file closed. Who else may read a file that is made again is not known.
  assert.deepEqual(Object.fromEntries(Object.entries(now).map(([k, v]) => [k, asGit(v)])), Object.fromEntries(Object.entries(want).map(([k, v]) => [k, asGit(v)])), "the files of the turn are as they were, and all others as they are");
  assert.deepEqual(Object.keys(now).filter((k) => !names.includes(Buffer.from(k, "latin1").toString("utf8")) && now[k] !== disk[k]), []);
  assert.deepEqual([theirs(r).all, theirs(r).refs, theirs(r).stash], [mine.all, mine.refs, mine.stash], "taking back leaves the index, HEAD and the stashes");
  assert.equal(sha(fs.existsSync(r.at(".git/index")) ? fs.readFileSync(r.at(".git/index")) : ""), index);

  await takeBack(r, done.id, o);
  const seen = (l) => (o.windows ? Object.fromEntries(Object.entries(l).map(([k, v]) => [k, asGit(v)])) : l);
  assert.deepEqual(seen(files(r)), seen(disk), "undone, every file is as it was before the turn was taken back");
  assert.deepEqual(theirs(r), mine);
}

test("TU1: a snapshot changes nothing of the person's, and a turn taken back and put back leaves every byte as it was", { ...posix, timeout: 300000 }, async () => {
  const seeds = Array.from({ length: Number(process.env.TURN_ROUNDS) || 16 }, (_, i) => Number(process.env.TURN_SEED ?? 100) + i);
  await Promise.all([0, 1, 2].map(async (lane) => {
    for (const seed of seeds.filter((_, i) => i % 3 === lane)) await round(seed).catch((e) => { e.message = `seed ${seed}: ${e.message}`; throw e; });
  }));
});

// ---- one rule at a time

const same = (r, before) => assert.deepEqual([files(r), theirs(r)], before);
const all = (r) => [files(r), theirs(r)];
// Every object of a repository, unpacked. `own`: the snapshots.
const objects = (r, own) => {
  const dir = own ? r.store() : path.dirname(r.store());
  const ids = run(r.root, [`--git-dir=${dir}`, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]).split("\n");
  // With `alternates` the snapshots also list what they borrow.
  const here = own ? ids.filter((id) => fs.existsSync(path.join(dir, "objects", id.slice(0, 2), id.slice(2)))) : ids;
  return run(r.root, [`--git-dir=${dir}`, "cat-file", "--batch"], here.join("\n") + "\n");
};

test("TU2: a change made in the same second as the last `git add`, of the same length, is seen", posix, async () => {
  const r = repo({ "a.txt": "1111\n" });
  r.git("config", "core.trustctime", "false");
  const second = Math.floor(Date.now() / 1000) - 10;
  r.put("a.txt", "2222\n"); fs.utimesSync(r.at("a.txt"), second, second);
  r.git("add", "a.txt");
  fs.utimesSync(r.at(".git/index"), second, second);
  r.put("a.txt", "3333\n"); fs.utimesSync(r.at("a.txt"), second, second);
  const t = await turn(r, () => r.put("a.txt", "4444\n"));
  const [{ start }] = await kept(r);
  assert.equal(run(r.root, [`--git-dir=${r.store()}`, "show", `${start}:a.txt`]), "3333");
  assert.equal(t.files, 1);
});

test("TU2b: in a new worktree Git reads every file only once, not at each snapshot, and still sees each change", posix, async () => {
  const r = repo({ "a.txt": "1111\n", "b.txt": "1111\n", ".gitattributes": "*.txt filter=count\n" });
  const log = `${r.root}.log`, reads = () => { const n = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").length - 1 : 0; fs.rmSync(log, { force: true }); return n; };
  r.git("config", "filter.count.clean", `echo read >> '${log}'; cat`);
  r.git("config", "core.trustctime", "false");
  const second = Math.floor(Date.now() / 1000) - 10, old = (name, at = second) => fs.utimesSync(r.at(name), at, at), index = fs.readFileSync(r.at(".git/index"));
  for (const name of ["a.txt", "b.txt"]) old(name); // not as the index has them, like files as new as the index
  await begin(r);
  assert.ok(reads() >= 2);
  await finish(r, await begin(r));
  assert.equal(reads(), 0);
  // A change of the same length, in the second in which the copy was made, is seen.
  const copy = fs.readdirSync(r.store()).filter((name) => name.startsWith("seen-"));
  assert.equal(copy.length, 1);
  assert.equal(fs.statSync(path.join(r.store(), copy[0])).mtimeMs % 1000, 0, "the start of the second in which Git wrote it, not the time of the copying");
  fs.utimesSync(path.join(r.store(), copy[0]), second, second);
  const t = await turn(r, () => { r.put("a.txt", "2222\n"); old("a.txt"); });
  assert.equal(t.files, 1);
  assert.deepEqual(fs.readFileSync(r.at(".git/index")), index);
  // What the person adds makes another index: the copy is not used for that one, and does not stay.
  r.git("add", "a.txt"); r.git("rm", "-q", "--cached", "b.txt"); r.put(".gitignore", "b.txt\n");
  assert.equal((await turn(r, () => r.put("b.txt", "ignored now\n"))).empty, true);
  assert.notDeepEqual(fs.readdirSync(r.store()).filter((name) => name.startsWith("seen-")), copy);
  assert.equal(fs.readdirSync(r.store()).filter((name) => name.startsWith("seen-")).length, 1);
});

test("TU2c: a start that took long says so: what the agent changed meanwhile can be missing", posix, async () => {
  const r = repo({ "a.txt": "1\n", ".gitattributes": "a.txt filter=slow\n" });
  assert.equal((await turn(r, () => r.put("b.txt", "1\n"))).files, 1);
  r.git("config", "filter.slow.clean", "sleep 3.1; cat");
  fs.utimesSync(r.at("a.txt"), 1, 1);
  await turn(r, () => r.put("b.txt", "2\n"));
  const [slow, quick] = await kept(r);
  assert.ok(slow.took >= 3100, `took ${slow.took}`);
  assert.equal(quick.took, undefined);
});

test("TU3: what was changed since stays, also in the same file. Where that is not possible nothing is touched", posix, async () => {
  const lines = (edit = {}) => Array.from({ length: 30 }, (_, i) => edit[i] ?? `line ${i}`).join("\n") + "\n";
  const r = repo({ "a.txt": lines(), "b.txt": lines(), "gone.txt": "x\n" });
  const one = await turn(r, () => { r.put("a.txt", lines({ 2: "first turn" })); r.put("one.txt", "1\n"); });
  const two = await turn(r, () => { r.put("a.txt", lines({ 2: "first turn", 27: "second turn" })); r.put("two.txt", "2\n"); fs.unlinkSync(r.at("gone.txt")); });
  r.put("b.txt", lines({ 5: "mine" })); r.put("mine.txt", "mine\n");
  // The first turn goes, the second and the person's own work stay.
  await takeBack(r, one.id);
  assert.deepEqual([r.text("a.txt"), r.text("one.txt"), r.text("two.txt"), r.text("gone.txt"), r.text("b.txt"), r.text("mine.txt")],
    [lines({ 27: "second turn" }), null, "2\n", null, lines({ 5: "mine" }), "mine\n"]);

  // A folder the turn renamed has a file of the person's by now: it stays where they put it.
  r.put("old/x.txt", lines()); r.put("old/y.txt", lines({ 1: "y" }));
  const moved = await turn(r, () => fs.renameSync(r.at("old"), r.at("new")));
  r.put("new/mine.txt", "mine\n");
  const there = await takeBack(r, moved.id);
  assert.deepEqual([r.text("old/x.txt"), r.text("new/x.txt"), r.text("new/mine.txt"), r.text("old/mine.txt")], [lines(), null, "mine\n", null]);
  await takeBack(r, there.id);

  // A change of the same line, a file of the turn that was changed since, and one that it deleted and is there again.
  for (const work of [() => r.put("a.txt", lines({ 27: "mine now" })), () => r.put("two.txt", "2 and mine\n"), () => r.put("gone.txt", "another\n")]) {
    const before = files(r);
    work();
    const was = all(r), p = await plan(r, two.id);
    assert.equal(p.blocked.length, 1, JSON.stringify(p.blocked));
    const answer = await ask("back", { root: r.root, id: two.id, agents: [], sure: p.sure });
    assert.equal(answer.again.blocked.length, 1);
    same(r, was);
    for (const name of ["a.txt", "two.txt", "gone.txt"]) if (before[name]) r.put(name, name === "a.txt" ? lines({ 27: "second turn" }) : "2\n"); else fs.rmSync(r.at(name), { force: true });
  }

  // The list the person agreed to is no longer what would happen.
  const p = await plan(r, two.id);
  r.put("b.txt", lines({ 5: "mine", 9: "and more" }));
  const was = all(r);
  assert.ok((await ask("back", { root: r.root, id: two.id, agents: [], sure: p.sure })).again);
  same(r, was);
});

test("TU4: a turn is taken back only where one agent is alone, idle, and nothing else is under way", posix, async () => {
  const r = repo({ "a.txt": "a\n", "sub/x": "x\n" }), other = repo({ "z": "z\n" });
  const t = await turn(r, () => r.put("a.txt", "turn\n")), was = all(r);
  const refused = async (agents) => { const p = await plan(r, t.id, agents); same(r, was); const b = await ask("back", { root: r.root, id: t.id, agents, sure: p.sure }); if (p.refused) assert.equal(b.again.refused, p.refused); return p.refused; };
  const me = { address: "t7", name: "Claude Code", cwd: r.root };
  assert.match(await refused([me, { address: "t8", name: "Codex", cwd: r.at("sub") }]), /还有别的 agent：Codex（t8）/);
  assert.match(await refused([{ address: "t8", name: "Codex", cwd: r.root }]), /还有别的 agent/, "also when the agent of the turn has left");
  assert.match(await refused([{ ...me, busy: true }]), /还在工作/);
  same(r, was);
  // One in another repository, one in a worktree inside this folder, one whose folder is gone: none of them is here.
  r.git("worktree", "add", "-q", r.at("sub/wt"), "-b", "side");
  assert.equal((await plan(r, t.id, [me, { address: "t9", name: "x", cwd: other.root, busy: true }, { address: "t10", name: "x", cwd: r.at("sub/wt"), busy: true }, { address: "t11", name: "x", cwd: "/no/such" }])).refused, null);
  r.git("worktree", "remove", "--force", r.at("sub/wt"));
  // It starts to work after the question was asked. One in another folder may work.
  const hc = path.join(tmp, "hc"), p = await plan(r, t.id, [me]), elsewhere = { address: "t9", name: "x", cwd: other.root, busy: true };
  fs.writeFileSync(hc, '#!/bin/sh\necho \'{"address":"t7","status":{"state":"working"}}\'\n', { mode: 0o755 });
  const before = all(r);
  assert.match((await tell("back", { root: r.root, id: t.id, agents: [me], sure: p.sure, hc })).error, /刚开始工作/);
  same(r, before);
  assert.equal((await kept(r)).length, 1, "nothing was taken back, so nothing is listed");
  fs.writeFileSync(hc, '#!/bin/sh\n[ "$3" = t9 ] && echo \'{"status":{"state":"working"}}\' || echo \'{"status":{"state":"idle"}}\'\n', { mode: 0o755 });
  assert.equal((await ask("back", { root: r.root, id: t.id, agents: [me, elsewhere], sure: p.sure, hc })).files, 1);
  await turn(r, () => r.put("a.txt", "turn\n"));
  // A lock of another Git command, then a merge.
  for (const name of ["index.lock", "MERGE_HEAD"]) { fs.writeFileSync(r.at(`.git/${name}`), ""); assert.match((await plan(r, t.id, [me])).refused, /还没结束/); fs.unlinkSync(r.at(`.git/${name}`)); }

  const shared = await begin(r, { data: { terminal: "t8", agent: "Codex" } });
  const mixed = await turn(r, () => r.put("a.txt", "both\n"));
  await finish(r, shared);
  assert.match((await plan(r, mixed.id, [me])).refused, /Codex（t8）.*分不清/);
  assert.deepEqual((await kept(r)).find((x) => x.id === mixed.id).beside, ["Codex（t8）"]);

  const moved = await turn(r, () => { r.git("stash"); r.git("switch", "-q", "-c", "elsewhere"); r.put("a.txt", "there\n"); });
  assert.match((await plan(r, moved.id, [me])).refused, /切换过分支/);
});

test("TU5: ignored files are never stored, others only beside the repository, and none of them is lost", posix, async () => {
  const r = repo({ ".gitignore": "*.key\nout/\n", "a.txt": "a\n", "logs/keep.key": "never-stored-1" }, {});
  r.put("top.key", "never-stored-2"); r.put("out/x", "never-stored-3"); r.put(".env", "PASSWORD=only-beside", 0o600);
  const t = await turn(r, () => {
    r.put(".env", "PASSWORD=changed-secret", 0o600); r.put("logs/new.txt", "new\n");
    r.put(".gitignore", ".env\n"); // now .env is ignored, and what was ignored is not
  });
  const own = objects(r, true), repository = objects(r);
  for (const secret of ["never-stored-1", "never-stored-2", "never-stored-3", "changed-secret"]) assert.ok(!own.includes(secret) && !repository.includes(secret), secret);
  assert.ok(own.includes("only-beside"), "a file that is only not added yet is part of the snapshot");
  assert.ok(!repository.includes("only-beside"), "and it is not in the repository");
  assert.equal(fs.statSync(r.store()).mode & 0o777, 0o700);
  const why = Object.fromEntries(t.left.map((l) => [l.path, l.why]));
  assert.deepEqual(why, { ".env": "ignored", "logs/keep.key": "before", "out/x": "before", "top.key": "before" });
  assert.equal(t.files, 2, "neither .env nor the files that were there before are called changed");
  // An ignored file that the agent adds by force was there before, too.
  const forced = await turn(r, () => { r.put("logs/new.txt", "newer\n"); r.git("add", "-f", ".env"); });
  assert.deepEqual([forced.files, forced.left.find((l) => l.path === ".env").why], [1, "before"]);
  await takeBack(r, forced.id);
  r.git("rm", "-q", "--cached", ".env");
  await takeBack(r, t.id);
  assert.deepEqual([r.text("logs/keep.key"), r.text("top.key"), r.text("out/x"), r.text(".env"), r.text("logs/new.txt"), r.text(".gitignore")],
    ["never-stored-1", "never-stored-2", "never-stored-3", "PASSWORD=changed-secret", null, "*.key\nout/\n"]);

  // The turn deleted a file, and there is an ignored one in its place now, which no snapshot has.
  const over = repo({ "a.txt": "a\n", "conf": "old\n", "dir/x": "x\n", "plain": "p\n" });
  const o = await turn(over, () => { for (const n of ["conf", "dir/x", "plain"]) fs.unlinkSync(over.at(n)); fs.rmdirSync(over.at("dir")); over.put(".gitignore", "conf\ndir\n*.o\n"); });
  over.put("conf", "mine, ignored\n"); over.put("dir", "mine too\n"); over.put("plain/built.o", "and mine\n");
  const now = all(over), stands = await plan(over, o.id);
  assert.deepEqual(stands.blocked.map((b) => b.path).sort(), ["conf", "dir/x", "plain"]);
  assert.ok((await ask("back", { root: over.root, id: o.id, agents: [], sure: stands.sure })).again);
  same(over, now);
  for (const n of ["conf", "dir", "plain"]) fs.rmSync(over.at(n), { recursive: true });
  await takeBack(over, o.id);
  assert.deepEqual([over.text("conf"), over.text("dir/x"), over.text("plain")], ["old\n", "x\n", "p\n"]);

  // One the turn deleted comes back as closed as it was.
  const gone = await turn(r, () => fs.unlinkSync(r.at(".env")));
  await takeBack(r, gone.id);
  assert.equal(fs.statSync(r.at(".env")).mode & 0o777, 0o600);
});

test("TU6: big files, other repositories and files that cannot be read are left out, named, and left alone", posix, async () => {
  const r = repo({ "a.txt": "a\n", "data.bin": "small" }), big = Buffer.alloc(11 * 1048576, 1);
  r.put("model.bin", big);
  r.git("init", "-q", "nested"); r.put("nested/inner.txt", "inner\n");
  r.put("closed.txt", "closed", 0o200);
  const t = await turn(r, () => { r.put("a.txt", "b\n"); r.put("data.bin", big); r.put("made.bin", big); });
  assert.deepEqual(t.left.map((l) => [l.path, l.why, l.changed]).sort(), [["closed.txt", "closed", false], ["data.bin", "big", true], ["made.bin", "big", true], ["model.bin", "big", false], ["nested/", "repo", undefined]]);
  assert.equal(t.files, 1);
  await takeBack(r, t.id);
  assert.deepEqual([r.text("a.txt"), fs.statSync(r.at("made.bin")).size, fs.statSync(r.at("data.bin")).size, r.text("nested/inner.txt")], ["a\n", big.length, big.length, "inner\n"]);
  // Too much to read at every turn: said, and nothing kept.
  for (let i = 0; i < 21; i++) r.put(`heap/${i}`, Buffer.alloc(10 * 1048576, i));
  assert.match((await tell("start", { cwd: r.root, terminal: "t7" })).error, /文件太多/);
  assert.deepEqual(fs.readdirSync(r.store()).filter((n) => n.startsWith("index-")), []);
});

test("TU7: a checkout in any state", posix, async () => {
  const check = async (r, work, want) => { const was = theirs(r).all, t = await turn(r, work); await takeBack(r, t.id); want(); assert.deepEqual(theirs(r).all, was); };
  // No commit, and nothing was ever added.
  let r = repo({}, { commit: false });
  r.put("mine.txt", "mine\n");
  await check(r, () => r.put("a.txt", "a\n"), () => assert.deepEqual([r.text("a.txt"), r.text("mine.txt"), fs.existsSync(r.at(".git/index"))], [null, "mine\n", false]));

  // A merge with a conflict, whose file the agent resolves.
  r = repo({ "a.txt": "a\n" });
  r.git("switch", "-q", "-c", "x"); r.put("a.txt", "x\n"); r.git("commit", "-qam", "x"); r.git("switch", "-q", "main"); r.put("a.txt", "m\n"); r.git("commit", "-qam", "m");
  assert.throws(() => r.git("merge", "x"));
  const marked = r.text("a.txt"), was = theirs(r), t = await turn(r, () => r.put("a.txt", "resolved\n"));
  assert.deepEqual([t.files, theirs(r).all], [1, was.all], "the conflict is as it was in the index");
  assert.match((await plan(r, t.id)).refused, /合并/);
  assert.equal(run(r.root, [`--git-dir=${r.store()}`, "show", `${(await kept(r))[0].start}:a.txt`]), marked.trim());

  // A sparse checkout, with a file outside of it.
  r = repo({ "in/a": "a\n", "out/b": "b\n", "top": "t\n" });
  r.git("sparse-checkout", "set", "in");
  r.put("out/mine", "mine\n");
  await check(r, () => { r.put("in/a", "changed\n"); r.put("out/new", "new\n"); }, () => assert.deepEqual([r.text("in/a"), r.text("out/new"), r.text("out/mine"), r.text("out/b"), r.text("top")], ["a\n", null, "mine\n", null, "t\n"]));

  // A split index: nothing new beside the person's own.
  r = repo({ "a.txt": "a\n", "b.txt": "b\n" });
  r.git("config", "core.splitIndex", "true"); r.put("a.txt", "a2\n"); r.git("add", "a.txt");
  await check(r, () => r.put("b.txt", "b2\n"), () => assert.deepEqual([r.text("a.txt"), r.text("b.txt")], ["a2\n", "b\n"]));

  // A submodule: its commit is seen, what is changed in it is not, and it is not taken back.
  const lib = repo({ "l.txt": "l\n" });
  r = repo({ "a.txt": "a\n" });
  r.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", lib.root, "lib"); r.git("commit", "-qm", "sub");
  fs.utimesSync(r.at("lib/l.txt"), 1, 1); // a `git status` in there would note that, in the index of the submodule
  const inside = fs.readFileSync(r.at(".git/modules/lib/index"));
  assert.ok((await turn(r, () => {})).empty);
  assert.deepEqual(fs.readFileSync(r.at(".git/modules/lib/index")), inside);
  let s = await turn(r, () => r.put("lib/l.txt", "changed inside\n"));
  assert.ok(s.empty);
  s = await turn(r, () => { r.put("a.txt", "b\n"); run(r.at("lib"), ["commit", "-qam", "new"]); });
  assert.deepEqual([s.files, s.left], [2, [{ path: "", why: "sub" }]]);
  assert.deepEqual((await plan(r, s.id)).blocked, [{ path: "lib", why: "是子模块" }]);

  // Commits of the turn stay, and HEAD too.
  r = repo({ "a.txt": "a\n" });
  const c = await turn(r, () => { r.put("a.txt", "b\n"); r.git("commit", "-qam", "agent"); });
  const head = r.git("rev-parse", "HEAD");
  assert.equal((await kept(r))[0].moved, true);
  await takeBack(r, c.id);
  assert.deepEqual([r.text("a.txt"), r.git("rev-parse", "HEAD"), r.git("status", "--porcelain")], ["a\n", head, "M a.txt"]);

  // A repository with SHA-256.
  const dir = path.join(tmp, "sha256");
  fs.mkdirSync(dir); run(dir, ["init", "-q", "--object-format=sha256"]);
  r = repo({ "a.txt": "a\n" }, { dir });
  r.git("add", "-A"); r.git("commit", "-qm", "base");
  await check(r, () => { r.put("a.txt", "b\n"); r.put("n", "n\n"); }, () => assert.deepEqual([r.text("a.txt"), r.text("n")], ["a\n", null]));
});

test("TU8: line endings are put back as they were, and a file a filter makes is left alone", posix, async () => {
  const r = repo({ ".gitattributes": "*.txt text eol=crlf\n*.bin filter=lfs\n", "a.txt": "one\r\ntwo\r\n", "b.txt": "x\r\n" });
  // An agent writes plain line feeds where the checkout has CRLF, and mixes them.
  r.put("lf.txt", "mine\nmine\n");
  const t = await turn(r, () => { r.put("a.txt", "one\nTWO\n"); r.put("new.txt", "a\r\nb\nc\r\n"); r.put("lf.txt", "turn\nturn\n"); fs.unlinkSync(r.at("b.txt")); });
  const was = files(r), back = await takeBack(r, t.id);
  assert.deepEqual([r.text("a.txt"), r.text("b.txt"), r.text("new.txt")], ["one\r\ntwo\r\n", "x\r\n", null]);
  await takeBack(r, back.id);
  assert.deepEqual(files(r), was);
  // Edited in between: Git's own merge counts, and the kept copy is not laid over it.
  const again = await takeBack(r, t.id);
  r.put("lf.txt", "mine\nmine\nand more\n");
  assert.deepEqual((await plan(r, again.id)).blocked.map((b) => b.path), ["lf.txt"]);

  r.git("config", "filter.lfs.clean", "sed s/big/pointer/"); r.git("config", "filter.lfs.smudge", "sed s/pointer/big/");
  const f = await turn(r, () => r.put("m.bin", "big\n"));
  const p = await plan(r, f.id);
  assert.match(p.blocked[0].why, /过滤器 lfs/);
});

test("TU9: no hook runs, nothing is signed, and no name is asked for", posix, async () => {
  const r = repo({ "a.txt": "a\n" }), ran = path.join(tmp, "hook-ran"), config = path.join(tmp, "gitconfig"), hook = `#!/bin/sh\necho "$0" >> '${ran}'\n`;
  for (const name of ["pre-commit", "post-commit", "post-index-change", "reference-transaction", "post-checkout", "fsmonitor"]) r.put(`.git/hooks/${name}`, hook, 0o755);
  fs.mkdirSync(path.join(tmp, "template/hooks"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "template/hooks/reference-transaction"), hook, { mode: 0o755 });
  fs.writeFileSync(config, `[init]\n templateDir = ${tmp}/template\n[commit]\n gpgSign = true\n[gpg]\n program = /no/such/gpg\n[user]\n useConfigOnly = true\n[core]\n fsmonitor = ${r.root}/.git/hooks/fsmonitor\n`
    + ["post-index-change", "reference-transaction"].map((e, i) => `[hook "set in ${i}=config"]\n event = ${e}\n command = echo config-${i} >> '${ran}'\n`).join(""));
  const more = { GIT_CONFIG_GLOBAL: config };
  for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) more[k] = "";
  const t = await turn(r, () => r.put("a.txt", "b\n"), { more });
  await takeBack(r, t.id, { more });
  assert.equal(r.text("a.txt"), "a\n");
  assert.ok(!fs.existsSync(ran), fs.existsSync(ran) && fs.readFileSync(ran, "utf8"));
  // They do run for the person, so the check above means something.
  execFileSync("git", ["update-index", "--refresh", "--really-refresh"], { cwd: r.root, env: { ...env, ...more } });
  r.put("n", "n"); execFileSync("git", ["add", "n"], { cwd: r.root, env: { ...env, ...more } });
  assert.match(fs.readFileSync(ran, "utf8"), /post-index-change/);
});

test("TU10: no log, branch list, push or clone of the person shows a snapshot, and none is left with the worktree", posix, async () => {
  const r = repo({ "a.txt": "a\n" }), bare = path.join(tmp, "mirror.git"), wt = path.join(tmp, "linked");
  run(tmp, ["init", "-q", "--bare", bare]);
  r.git("worktree", "add", "-q", wt, "-b", "side");
  const w = repo({}, { dir: wt }), before = theirs(r);
  await turn(r, () => r.put("a.txt", "b\n"));
  await turn(w, () => w.put("secret.env", "in the worktree\n"));
  assert.deepEqual([theirs(r).refs, theirs(r).log], [before.refs, before.log]);
  r.git("push", "-q", "--mirror", bare);
  assert.deepEqual(run(bare, ["for-each-ref", "--format=%(refname)"]).split("\n"), ["refs/heads/main", "refs/heads/side"]);
  assert.ok(!r.git("fsck", "--unreachable", "--no-reflogs").includes("unreachable"), "nothing is in the repository for Git to clean up");
  assert.ok(fs.existsSync(w.store()) && w.store() !== r.store());
  const gone = w.store();
  r.git("worktree", "remove", "--force", wt);
  assert.ok(!fs.existsSync(gone));
  assert.equal((await kept(r)).length, 1, "the other worktree keeps its own");

  // `git gc` of the person: a turn is still whole.
  r.git("add", "-A"); r.git("commit", "-qm", "b"); r.git("gc", "-q", "--prune=now");
  const [t] = await kept(r);
  assert.match(run(r.root, [`--git-dir=${r.store()}`, "diff", t.start, t.end]), /^\+b$/m);
  await takeBack(r, t.id);
  assert.equal(r.text("a.txt"), "a\n");
});

test("TU11: old turns go, by number and by age, and what only they had goes with them", { ...posix, timeout: 120000 }, async () => {
  const r = repo({ "a.txt": "a\n" });
  const own = (...a) => run(r.root, [`--git-dir=${r.store()}`, ...a]);
  await turn(r, () => r.put("a.txt", "the very first\n"));
  // Sixty more, made by hand from the first one.
  const tip = own("for-each-ref", "--format=%(objectname)", "refs/turns"), now = Date.now();
  for (let i = 0; i < 60; i++) own("update-ref", `refs/turns/${now - 60000 + i}-t1`, tip);
  own("update-ref", `refs/turns/${now - 8 * 86400000}-t1`, tip);
  await turn(r, () => r.put("a.txt", "newest\n"));
  const names = () => own("for-each-ref", "--format=%(refname:lstrip=2)", "refs/turns").split("\n").filter(Boolean);
  assert.equal(names().length, 50);
  assert.ok(!names().some((n) => Number(n.slice(0, 13)) < now - 7 * 86400000));

  // A day later the objects that only the dropped ones had are deleted, but nothing of the last hour.
  const lost = own("hash-object", "-w", "--stdin"), old = new Date(now - 2 * 3600000), blob = (id) => path.join(r.store(), "objects", id.slice(0, 2), id.slice(2));
  const fresh = run(r.root, [`--git-dir=${r.store()}`, "hash-object", "-w", "--stdin"], "a snapshot under way");
  fs.utimesSync(blob(lost), old, old);
  fs.utimesSync(path.join(r.store(), "pruned"), new Date(now - 90000000), new Date(now - 90000000));
  await turn(r, () => r.put("a.txt", "newer\n"));
  assert.deepEqual([fs.existsSync(blob(lost)), fs.existsSync(blob(fresh))], [false, true]);

  // Nobody works there any more: the last turns go by age, and the folder with them.
  for (const n of names()) own("update-ref", "-d", `refs/turns/${n}`);
  own("update-ref", `refs/turns/${now - 8 * 86400000}-t1`, tip);
  assert.deepEqual(await kept(r), []);
  assert.deepEqual(await ask("trim", { root: r.root }), { left: 0 });
  assert.ok(!fs.existsSync(r.store()));
});

test("TU12: started or ended twice, by two windows or after a restart, a turn is kept once", posix, async () => {
  const r = repo({ "a.txt": "a\n" }), data = { cwd: r.root, terminal: "t7", agent: "x", title: "" };
  const ids = await Promise.all([ask("start", data), ask("start", data), ask("start", data)]);
  r.put("a.txt", "b\n");
  await Promise.all([...ids, ...ids].map(({ id }) => finish(r, id)));
  assert.deepEqual(await finish(r, ids[0].id), { none: true });
  assert.deepEqual((await kept(r)).map((t) => [t.kind, t.files]), [["turn", 1]]);
  // A turn whose end nobody saw goes when the same terminal begins the next.
  await begin(r); const id = await begin(r);
  assert.equal(r.git(`--git-dir=${r.store()}`, "for-each-ref", "--format=%(refname)").split("\n").length, 2);
  await finish(r, id);
});

test("TU12b: taken back, put back and taken back again: the list says what is so now", posix, async () => {
  const r = repo({ "a.txt": "a\n" }), t = await turn(r, () => r.put("a.txt", "b\n"));
  const says = async () => (await kept(r)).map((x) => [x.kind, Boolean(x.undo), x.undone]);
  const one = await takeBack(r, t.id);
  assert.deepEqual(one.plan.files, [{ path: "a.txt", mark: "M", add: 1, del: 1 }]);
  assert.deepEqual(await says(), [["back", false, false], ["turn", false, true]]);
  await takeBack(r, one.id);
  assert.deepEqual(await says(), [["back", true, false], ["back", false, true], ["turn", false, false]]);
  await takeBack(r, t.id);
  assert.deepEqual(await says(), [["back", false, false], ["back", true, false], ["back", false, true], ["turn", false, true]]);
  assert.equal(r.text("a.txt"), "a\n");
});

test("TU13: when it fails it says why, and the checkout is as it was", posix, async () => {
  const r = repo({ "a.txt": "a\n", "dir/x": "x\n", "dir/y": "y\n" }), bin = path.join(tmp, "old-git");
  assert.deepEqual(await ask("start", { cwd: tmp, terminal: "t1" }), { none: true });
  assert.deepEqual(await ask("start", { cwd: r.at("no/such"), terminal: "t1" }), { none: true });
  assert.ok((await tell("start", { cwd: r.root, terminal: "../../x" })).error, "a name that is no name of a ref");
  fs.chmodSync(r.at(".git"), 0o500);
  assert.match((await tell("start", { cwd: r.root, terminal: "t1" })).error, /EACCES/);
  fs.chmodSync(r.at(".git"), 0o755);

  const t = await turn(r, () => { r.put("a.txt", "b\n"); r.put("dir/x", "turn\n"); fs.unlinkSync(r.at("dir/y")); });
  // A Git that does not know `merge-tree --write-tree`.
  fs.mkdirSync(bin); const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfor a; do [ "$a" = merge-tree ] && { echo usage >&2; exit 129; }; done\nexec '${real}' "$@"\n`, { mode: 0o755 });
  assert.match((await tell("plan", { root: r.root, id: t.id, agents: [] }, { more: { PATH: `${bin}:${env.PATH}` } })).error, /Git 2\.40/);

  // A folder that cannot be written: part of it is done, it says so, and putting it back makes the start again.
  const was = files(r), p = await plan(r, t.id);
  fs.chmodSync(r.at("dir"), 0o500);
  const b = await tell("back", { root: r.root, id: t.id, agents: [], sure: p.sure });
  fs.chmodSync(r.at("dir"), 0o755);
  if (b.error) assert.deepEqual(files(r), was);
  else { assert.match(b.partly, /dir\/x/); await takeBack(r, b.id); assert.deepEqual(files(r), was); }
});

test("TU14: on Windows the same, with names and paths as they are there", { ...posix, timeout: 120000 }, async () => {
  for (const seed of [7, 8, 9]) await round(seed, { windows: true }).catch((e) => { e.message = `seed ${seed}: ${e.message}`; throw e; });
  const r = repo({ "名字.txt": "a\r\n" });
  r.git("config", "core.autocrlf", "true");
  const t = await turn(r, () => { r.put("名字.txt", "b\n"); r.put("新.txt", "n\n"); }, { windows: true }), was = files(r);
  const back = await takeBack(r, t.id, { windows: true });
  assert.deepEqual([r.text("名字.txt"), r.text("新.txt")], ["a\r\n", null]);
  await takeBack(r, back.id, { windows: true });
  assert.deepEqual(files(r), was);
});
