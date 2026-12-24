// What an agent changed in one turn: a snapshot of a checkout as the turn begins and one as it ends, what is between
// them, and taking it back.
// usage: node turns.mjs <command> <JSON>, which prints one JSON value, { error } when it failed
//   start { cwd, terminal, born, agent, title } { none } outside a repository, else { root, id, where }
//   end   { root, id, late, gone }              { empty } when no file changed, else { files, add, del, left }, and `next`:
//                                               when the oldest turn that is kept is too old
//   list  { cwd }                               the turns that are kept, the newest first
//   plan  { root, id, agents }                  what taking `id` back would change, and what stands in the way
//   back  { root, id, agents, sure, hc }        takes it back, if that is still what plan() said (`sure`)
//                                               { id, files, left: [{ path, why }], late, empty }, or { again }: what plan() says now
//   trim  { root, ...where }                    drops what is too old, also when the folder is gone or was moved. { left, next, gone }
//
// The snapshots are not in the repository. `herdr-turns` in the Git folder of the checkout is a small repository of its
// own, which borrows the objects of the checkout (objects/info/alternates). So no log, branch list or push of the person
// has them, no file that was never added gets into their object store, and `git worktree remove` deletes them too.
//   refs/turns/<id>   the end of a turn, a commit on top of its start. While the turn runs, the start alone.
//   at-<id>           the index of that start, for how long each file was
//   back/<id>/old     the files a taking back took away, themselves, by key(). `new`: what it has yet to put in their place.
//   desk-*            what one run of this program works with
// The message of each commit is JSON: `meta` here. Taking back is a turn as well (kind "back"), so it is undone the same way.
//
// Taking back goes file by file. What a file is to hold is made first, all of it, so that a full disk stops it before the
// first change. Then each file is renamed into `old`, looked at, and the new one put where it was, never over something.
// So a save of the person at any moment is where they saved it or in `old`, and what happened can be read from the two folders
// however it ended: settle().
//
// It also runs on SSH machines, as text given to the Node.js there, which may be as old as version 16.
// Names of files are the bytes Git gives, one letter each (latin1): a name need not be UTF-8.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

const FILE_MOST = 10 * 1048576, ALL_MOST = 200 * 1048576, FILES_MOST = 20000;
const LONG = 3000; // a start that takes this long may already have the first changes of the agent in it
const KEEP = 50, HOUR = 3600000, DAY = 24 * HOUR, KEEP_FOR = 7 * DAY;
const begun = (id) => Number(id.slice(0, 13)), tooOld = (id) => Date.now() - begun(id) > KEEP_FOR;
const WIN = process.platform === "win32", MAC = process.platform === "darwin";
const [command, given] = process.argv.slice(-2);
let until = Date.now() + (command === "start" || command === "end" ? 15000 : 60000);

// A Mac app has a short PATH, and `git add` runs filters such as git-lfs.
const env = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0",
  PATH: [process.env.PATH ?? process.env.Path, ...(WIN ? [] : [path.join(os.homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"])].join(path.delimiter) };
for (const name of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX|NAMESPACE|ATTR_SOURCE|QUARANTINE_PATH|DEFAULT_\w+|\w+_PATHSPECS)$/.test(name)) delete env[name];

const bytes = (name) => Buffer.from(name, "latin1");
const show = (name) => bytes(name).toString("utf8");
const list = (out) => out.split("\0").filter(Boolean);
const lines = (names) => names.map((name) => `${name}\0`).join("");
const inside = (dir, encoding) => { try { return fs.readdirSync(dir, encoding); } catch { return []; } };
const stat = (full) => { try { return fs.lstatSync(full, { throwIfNoEntry: false }); } catch { return undefined; } };
const age = (full) => Date.now() - (stat(full)?.mtimeMs ?? Date.now());
const remove = (full) => fs.rmSync(full, { recursive: true, force: true });
// How a name reads where upper and lower case, and the two ways to write é, are the same.
const fold = (name) => show(name).normalize("NFC").toLowerCase();
const sha1 = (text) => createHash("sha1").update(text).digest("hex");
const key = (name) => sha1(bytes(name));

const running = new Set();
function git(args, { cwd, more, input = "", ok = [0] }) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.fsmonitor=false", ...args], { cwd, env: { ...env, ...more }, windowsHide: true, timeout: Math.max(1, until - Date.now()), killSignal: "SIGKILL" });
    const out = [], err = [];
    running.add(child);
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) => reject(new Error(e.code === "ENOENT" ? "没有找到 Git" : e.message)));
    child.on("close", (code, signal) => {
      running.delete(child);
      const said = Buffer.concat(err).toString("utf8").trim();
      if (signal) reject(Object.assign(new Error("这个文件夹太大，扫描超时"), { slow: true }));
      else if (/(unable to read|bad|missing) (blob |tree |commit )?object|unable to read (tree|[0-9a-f]{40})/.test(said) && !ok.includes(code)) reject(new Error("这一轮要用的内容已经不在仓库里了（可能运行过 git gc --prune=now），不能再查看或撤回"));
      else if (!ok.includes(code)) reject(Object.assign(new Error(said || `git ${args.find((a) => /^[a-z]/.test(a))}: ${code}`), { code }));
      else resolve({ code, out: Buffer.concat(out).toString("latin1"), said });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(bytes(input));
  });
}

// ---- where things are

async function open(cwd) {
  if (!fs.existsSync(cwd)) return null;
  const { out, said } = await git(["rev-parse", "--show-object-format", "--show-toplevel", "--absolute-git-dir", "--git-common-dir", "HEAD", "--symbolic-full-name", "HEAD"], { cwd, ok: [0, 128] });
  const [format, root, dir, common, head, branch] = bytes(out).toString("utf8").split("\n");
  if (!common && said.includes("dubious ownership")) throw new Error(said);
  if (!common) return null; // no repository, or one without a checkout
  if (!path.isAbsolute(dir)) throw new Error("文件夹的路径里有换行，不能记录");
  return { root: path.resolve(root), dir: path.resolve(dir), common: path.resolve(cwd, common), store: path.join(path.resolve(dir), "herdr-turns"), format,
    none: "0".repeat(format === "sha256" ? 64 : 40), head: /^[0-9a-f]{40,}$/.test(head) ? head : null, branch: branch || null };
}

const file = (repo, name) => (WIN ? path.join(repo.root, show(name)) : Buffer.concat([Buffer.from(`${repo.root}/`), bytes(name)]));
const look = (repo, name) => stat(file(repo, name));
const same = (a, b) => Boolean(a && b) && a.ino === b.ino && a.dev === b.dev;

// Its own repository, written by hand: `git init` follows the settings of the person. What a crash cut off, or what came along with a
// repository from elsewhere, is written again. Only this user may read it: it can hold a file that only they may read.
function makeStore(repo) {
  for (const dir of ["objects/info", "refs/turns"]) fs.mkdirSync(path.join(repo.store, dir), { recursive: true, mode: 0o700 });
  if (!WIN) fs.chmodSync(repo.store, 0o700);
  const long = repo.format === "sha256", borrowed = path.relative(path.join(repo.store, "objects"), path.join(repo.common, "objects")).split(path.sep).join("/");
  for (const [name, text] of [["HEAD", "ref: refs/heads/none\n"], ["objects/info/alternates", `${borrowed}\n`],
    ["config", `[core]\n\trepositoryformatversion = ${long ? 1 : 0}\n\tbare = true\n${long ? "[extensions]\n\tobjectformat = sha256\n" : ""}`]]) {
    const full = path.join(repo.store, name);
    try { if (fs.readFileSync(full, "utf8") === text) continue; } catch { /* not there yet */ }
    fs.writeFileSync(`${full}.${process.pid}`, text);
    fs.renameSync(`${full}.${process.pid}`, full);
  }
  return enterStore(repo);
}

function enterStore(repo) {
  // A Git that was killed leaves its lock, or half a file, which would stop every later one. Nothing here takes a minute.
  for (const dir of [repo.store, path.join(repo.store, "refs/turns")]) for (const name of inside(dir)) {
    const full = path.join(dir, name);
    if ((name.endsWith(".lock") || (dir !== repo.store && !stat(full)?.size)) && age(full) > 60000) remove(full);
  }
  repo.desk = path.join(repo.store, `desk-${process.pid}-${Date.now()}`);
  fs.mkdirSync(repo.desk);
  process.on("exit", () => { try { process.chdir(os.tmpdir()); remove(repo.desk); } catch { /* trim() takes it */ } });
  return repo;
}

async function find(root) {
  const repo = await open(root);
  return repo && fs.existsSync(repo.store) ? makeStore(repo) : null;
}

// Git in that repository, without the person's settings: no hooks, no signing, no name asked for. HEAD is a file, so no hook is in it.
const ALONE = { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
const noHook = (repo) => ["-c", `core.hooksPath=${path.join(repo.store, "HEAD")}`];
const own = (repo, args, o) => git([`--git-dir=${repo.store}`, ...noHook(repo), ...args], { cwd: repo.store, ...o, more: { ...ALONE, ...o?.more } });

const ref = (id) => {
  if (!/^\d{13}-[\w.-]+$/.test(id ?? "") || /\.\.|\.lock$|\.$/.test(id)) throw new Error("没有这一轮");
  return `refs/turns/${id}`;
};

async function commit(repo, tree, parent, meta) {
  const who = `Herdr <herdr> ${Math.floor(meta.at / 1000)} +0000`;
  const text = `tree ${tree}\n${parent ? `parent ${parent}\n` : ""}author ${who}\ncommitter ${who}\n\n${JSON.stringify(meta)}\n`;
  return (await own(repo, ["hash-object", "-t", "commit", "-w", "--stdin"], { input: Buffer.from(text).toString("latin1") })).out.trim();
}

// The record of a turn goes from the commit `was` to `to`, null to delete it. When somebody else was first, theirs stays.
async function move(repo, id, was, to) {
  const { code, said } = await own(repo, ["update-ref", ...(to ? [ref(id), to] : ["-d", ref(id)]), was], { ok: [0, 1, 128] });
  if (code && ((await read(repo, ref(id)))?.oid ?? repo.none) === was) throw new Error(said);
}

const parsed = (text) => { try { return JSON.parse(text); } catch { return null; } };

async function read(repo, name) {
  const { out } = await own(repo, ["cat-file", "--batch"], { input: `${name}^{commit}\n` });
  if (!/^\w+ commit /.test(out)) return null;
  const at = out.indexOf("\n\n"), head = out.slice(0, at), meta = parsed(bytes(out.slice(at)).toString("utf8"));
  return meta && { oid: out.slice(0, out.indexOf(" ")), tree: /^tree (\S+)/m.exec(head)[1], parent: /^parent (\S+)/m.exec(head)?.[1] ?? null, meta };
}

// Every turn that is kept, the newest first.
async function records(repo) {
  const { out } = await own(repo, ["for-each-ref", "--sort=-refname", "--format=%(refname:lstrip=2)%00%(objectname)%00%(parent)%00%(contents)%00", "refs/turns"]);
  const fields = bytes(out).toString("utf8").split("\0"), all = [];
  for (let i = 0; i + 3 < fields.length; i += 4) if (parsed(fields[i + 3])) all.push({ ...parsed(fields[i + 3]), id: fields[i].trim(), end: fields[i + 1], start: fields[i + 2] || null });
  return all;
}

// The tree with some entries changed: [name, mode, object], or [name] for one that goes.
async function edit(repo, tree, entries) {
  if (!entries.length) return tree;
  const more = { GIT_INDEX_FILE: path.join(repo.desk, "edit") }, order = [...entries].sort((a, b) => Boolean(a[2]) - Boolean(b[2]));
  await own(repo, ["read-tree", tree], { more });
  await own(repo, ["update-index", "-z", "--index-info"], { more, input: lines(order.map(([name, mode, id]) => `${id ? mode : 0} ${id ?? repo.none}\t${name}`)) });
  return (await own(repo, ["write-tree"], { more })).out.trim();
}

// What kind each object is and how long, by its id. With `text`, also what it holds.
async function objects(repo, ids, text) {
  const all = new Map();
  if (!ids.length) return all;
  const { out } = await own(repo, ["cat-file", text ? "--batch" : "--batch-check"], { input: `${ids.join("\n")}\n` });
  for (let i = 0; i < out.length;) {
    const end = out.indexOf("\n", i), [id, type, size] = out.slice(i, end).split(" ");
    i = end + 1;
    if (type === "missing") continue;
    all.set(id, { type, size: Number(size), ...(text && { text: out.slice(i, i + Number(size)) }) });
    if (text) i += Number(size) + 1;
  }
  return all;
}

// `git gc --prune=now` of the person also deletes what a turn borrows. So a turn has everything of its own that is between its two trees.
async function adopt(repo, a, b) {
  const fields = list((await own(repo, ["diff-tree", "-r", "-t", "-z", "--raw", "--no-abbrev", "--no-renames", a, b])).out), ids = new Set([a, b]), now = new Date();
  for (let i = 0; i < fields.length; i += 2) {
    const [mode, nextMode, old, next] = fields[i].slice(1).split(" ");
    if (mode !== "160000") ids.add(old);
    if (nextMode !== "160000") ids.add(next);
  }
  ids.delete(repo.none);
  const loose = (id) => path.join(repo.store, "objects", id.slice(0, 2), id.slice(2));
  const lacking = [...ids].filter((id) => { try { fs.utimesSync(loose(id), now, now); return false; } catch { return true; } }); // now new to prune(), too
  let room = ALL_MOST;
  const small = [...await objects(repo, lacking)].filter(([, { size }]) => size <= FILE_MOST && (room -= size) >= 0).map(([id]) => id);
  for (const [id, { type, size, text }] of await objects(repo, small, true)) {
    if (Date.now() > until - 1000) return;
    fs.mkdirSync(path.dirname(loose(id)), { recursive: true });
    fs.writeFileSync(path.join(repo.desk, id), deflateSync(Buffer.concat([Buffer.from(`${type} ${size}\0`), bytes(text)]), { level: 1 }), { mode: 0o444 });
    rename(path.join(repo.desk, id), loose(id));
  }
}

// On Windows a virus scanner holds a new file for a moment.
function rename(from, to) {
  for (let more = WIN ? 5 : 0; ; more--) {
    try { return fs.renameSync(from, to); } catch (e) { if (!more || !["EBUSY", "EPERM", "EACCES"].includes(e.code)) throw e; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

// ---- a snapshot

// Hooks that are set in the config run whenever an index is written, also a copy of it. They are switched off by name.
async function noHooks(repo) {
  const { out } = await git(["config", "--null", "--name-only", "--get-regexp", "^hook\\..*\\.event$"], { cwd: repo.root, ok: [0, 1] });
  const names = [...new Set(list(out))].map((name) => show(name).replace(/event$/, "enabled")), from = Number(env.GIT_CONFIG_COUNT ?? 0);
  return names.length ? Object.fromEntries([["GIT_CONFIG_COUNT", String(from + names.length)], ...names.flatMap((name, i) => [[`GIT_CONFIG_KEY_${from + i}`, name], [`GIT_CONFIG_VALUE_${from + i}`, "false"]])]) : {};
}

// Git looks closer at files as new as the index. A copy with its own time would hide a change made in the same second as the last `git add`.
function copyIndex(from, to) {
  const second = Math.floor(fs.statSync(from).mtimeMs / 1000);
  fs.copyFileSync(from, to);
  fs.utimesSync(to, second, second);
}

// The checkout as it is now, as `git add -A` would take it, with an index of its own. `left`: what is not in it, as
// [name, why, size, time]. `hidden`: what was there and ignored. With `before`, the snapshot it is compared with,
// `files` is the difference, and a file that only one of the two could take is made the same in both: a difference is
// always a change of the file. `count`: with the number of lines.
async function snapshot(repo, before) {
  const index = path.join(repo.desk, "index"), real = path.join(repo.dir, "index"), known = fs.statSync(real, { throwIfNoEntry: false, bigint: true }); // none: nothing was ever added
  // In a new worktree most files are as new as the index, and Git reads them all again each time, until something writes the
  // index. The person's is not ours to write, so a copy in which Git noted what it saw is kept for as long as theirs is the same.
  const seen = known && path.join(repo.store, `seen-${known.ino}-${known.size}-${known.mtimeNs}-${known.ctimeNs}`), again = known && fs.existsSync(seen);
  if (known) try { copyIndex(again ? seen : real, index); } catch (e) { if (!again) throw e; copyIndex(real, index); }
  const more = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: path.join(repo.store, "objects") };
  // git-lfs keeps a copy of what it reads: not in the folder of the person.
  const run = (args, input, ok, { cwd = repo.root, ...other } = {}) => git(["-c", "core.splitIndex=false", "-c", `lfs.storage=${path.join(repo.desk, "lfs")}`, ...noHook(repo), ...args], { cwd, more: { ...more, ...other }, input, ok });
  const note = async () => {
    Object.assign(more, await noHooks(repo));
    if (!known || again) return;
    await run(["update-index", "-q", "--ignore-submodules", "--refresh"], "", [0, 1]);
    copyIndex(index, `${index}-seen`);
    fs.renameSync(`${index}-seen`, seen);
    for (const name of inside(repo.store)) if (name.startsWith("seen-") && name !== path.basename(seen)) remove(path.join(repo.store, name));
  };
  const [changed, tracked, fresh, hidden] = await Promise.all([
    note().then(() => run(["diff-files", "-z", "--name-status", "--no-renames", "--ignore-submodules=dirty"])).then((r) => list(r.out)),
    run(["ls-files", "-z", "-v"]).then((r) => list(r.out)),
    run(["ls-files", "-z", "--others", "--exclude-standard"]).then((r) => list(r.out)),
    run(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]).then((r) => list(r.out))
      // A folder is named too when all that is in it is ignored, right before what is in it. A new file there is new.
      .then((names) => names.filter((name, i) => !(name.endsWith("/") && names[i + 1]?.startsWith(name)))),
  ]);

  const marks = new Map(), gone = [], add = [], left = [], secret = [];
  // Git was told not to look at these, so it does not say when they change. In a sparse checkout they are not on the disk.
  const flagged = tracked.filter((line) => /^[a-zS]/.test(line)).map((line) => line.slice(2));
  for (const name of flagged) { const st = look(repo, name); if (st) left.push([name, "flag", st.size, st.mtimeMs]); }
  // One file can have two names for Git, as é can be written in two ways: it is the one that was added.
  const spelled = new Map(fresh.length && (MAC || WIN) ? tracked.map((line) => [fold(line.slice(2)), line.slice(2)]) : []);
  for (let i = 0; i + 1 < changed.length; i += 2) marks.set(changed[i + 1], changed[i]);
  let size = 0;
  for (const name of [...marks.keys(), ...fresh.filter((name) => !twin(repo, spelled, name))]) {
    const mark = marks.get(name), st = look(repo, name);
    if (name.endsWith("/")) left.push([name, "repo"]);
    else if (!st || mark === "D") { if (mark) gone.push(name); }
    else if (st.isDirectory() || st.isSymbolicLink()) add.push(name);
    else if (!st.isFile()) left.push([name, "special"]);
    else if (st.size > FILE_MOST) left.push([name, "big", st.size, st.mtimeMs]);
    else if (!readable(repo, name)) left.push([name, "closed", st.size, st.mtimeMs]);
    else if (!mark && before && wasThere(before.hidden, name)) left.push([name, "before"]);
    else {
      add.push(name);
      size += st.size;
      if (!WIN && !(st.mode & 0o077)) secret.push(name);
    }
  }
  if (fs.existsSync(path.join(repo.root, ".gitmodules"))) left.push(["", "sub"]);
  if (add.length > FILES_MOST || size > ALL_MOST) throw new Error(`没有提交的文件太多（${add.length} 个，${Math.round(size / 1048576)} MB），没有记录。请把生成的文件加进 .gitignore`);
  if (gone.length) await run(["update-index", "-z", "--force-remove", "--stdin"], lines(gone));
  if (add.length) await run(["update-index", "-z", "--add", "--remove", "--replace", "--stdin"], lines(add));
  let tree = (await run(["write-tree"])).out.trim();

  let files = before && tree !== before.tree ? await changes(repo, before.tree, tree, before.count) : [];
  const fix = [], why = new Set(left.map(([name]) => name)), made = new Map(files.filter((f) => !f.old).map((f) => [fold(f.name), f.name]));
  for (const f of files) {
    const known = !why.has(f.name) && !wasThere(before.hidden, f.name);
    // Still on the disk, but no longer for Git. Not so when it is there under another spelling of its name.
    const ignored = known && !f.next && here(repo, f.name, f.mode) && !twin(repo, made, f.name);
    if (known && !ignored) continue;
    fix.push(`${f.old ? f.mode : 0} ${f.old ?? repo.none}\t${f.name}`);
    if (!why.has(f.name)) left.push([f.name, ignored ? "ignored" : "before"]);
  }
  if (fix.length) {
    await run(["update-index", "-z", "--index-info"], lines(fix));
    tree = (await run(["write-tree"])).out.trim();
    files = await changes(repo, before.tree, tree, before.count);
  }
  return { tree, files, left, hidden, secret, dirs: modes(repo, [...tracked.map((line) => line.slice(2)), ...add]), index, run };
}

function readable(repo, name) { try { fs.accessSync(file(repo, name), fs.constants.R_OK); return true; } catch { return false; } }

// Whether the disk still has `name`, itself and not by way of a link.
function here(repo, name, mode) {
  if (above(name).some((dir) => !look(repo, dir.slice(0, -1))?.isDirectory())) return false;
  const st = look(repo, name);
  return Boolean(st) && st.isDirectory() === (mode === "160000");
}

// The folders a file is in, "a/" and "a/b/" for "a/b/c", and "a/b/" for that itself.
function above(name) {
  const all = [];
  for (let i = name.indexOf("/"); i > 0; i = name.indexOf("/", i + 1)) all.push(name.slice(0, i + 1));
  return all;
}

// The folders of these files that others may do less, or more, in than in a new one: [name, mode].
function modes(repo, names) {
  const dirs = new Set(WIN ? [] : names.flatMap(above)), usual = 0o777 & ~process.umask();
  return [...dirs].map((dir) => [dir.slice(0, -1), (look(repo, dir.slice(0, -1))?.mode ?? usual) & 0o7777]).filter(([, mode]) => mode !== usual);
}

// Whether the disk has `name` as another one of `names`, a map by fold(): they differ in upper and lower case, or in how é is written.
function twin(repo, names, name) { const other = names.get(fold(name)); return other !== undefined && same(look(repo, name), look(repo, other)); }

const wasThere = (hidden, name) => hidden.has(name) || above(name).some((dir) => hidden.has(dir));

// What a start keeps for the end, and for whoever takes the turn back. `ignored`: how some ignored files were, only to tell that they changed.
const asStart = (repo, snap) => ({ head: repo.head, branch: repo.branch, left: snap.left, hidden: snap.hidden, secret: snap.secret, dirs: snap.dirs,
  ignored: snap.hidden.filter((name) => !name.endsWith("/")).slice(0, 1000).map((name) => { const st = look(repo, name); return [name, st?.size, st?.mtimeMs]; }) });
const startOf = (r) => ({ tree: r.tree, hidden: new Set([...r.meta.hidden, ...r.meta.left.map(([name]) => name)]) });

// The files between two trees: { name, mode, old, nextMode, next, add, del }, without `old` when made, without `next` when deleted. The
// lines are counted only when asked for: Git reads every file for that.
async function changes(repo, a, b, count) {
  const { out } = await own(repo, ["diff-tree", "-r", "-z", "--raw", ...(count ? ["--numstat"] : []), "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", a, b]);
  const fields = list(out), all = new Map();
  for (let i = 0; i < fields.length; i++) {
    if (fields[i][0] === ":") {
      const [mode, nextMode, old, next] = fields[i].slice(1).split(" "), name = fields[++i];
      all.set(name, { name, mode, nextMode, old: /[1-9a-f]/.test(old) ? old : null, next: /[1-9a-f]/.test(next) ? next : null, add: 0, del: 0 });
    } else {
      const [add, del, ...name] = fields[i].split("\t"), f = all.get(name.join("\t"));
      if (f) Object.assign(f, add === "-" ? { binary: true } : { add: Number(add), del: Number(del) });
    }
  }
  return [...all.values()];
}

// A list that is only shown is kept short, with how long it was.
const few = (name, list) => ({ [name]: list.slice(0, 100), ...(list.length > 100 && { [`${name}All`]: list.length }) });
const total = (files) => ({ files: files.length, add: files.reduce((n, f) => n + f.add, 0), del: files.reduce((n, f) => n + f.del, 0) });
const said = (files) => files.map((f) => ({ path: show(f.name), mark: !f.old ? "A" : !f.next ? "D" : "M", add: f.add, del: f.del, ...(f.binary && { binary: true }) }));

// ---- a turn

// Two cores can both have a terminal t7. When it was made tells them apart.
const who = (r) => `${r.terminal} ${r.born ?? ""}`;

async function start({ cwd, terminal, born, agent, title }) {
  const repo = await open(cwd);
  if (!repo) return { none: true };
  const at = Date.now(), id = `${at}-${terminal}${born ? `-${Number(born).toString(36)}` : ""}`;
  ref(id);
  makeStore(repo);
  await recover(repo).catch(() => {});
  const snap = await snapshot(repo), took = Date.now() - at;
  const made = await commit(repo, snap.tree, null, { kind: "open", terminal, born, agent, title, at, ...(took > LONG && { took }), ...asStart(repo, snap) });
  fs.renameSync(snap.index, path.join(repo.store, `at-${id}`));
  await move(repo, id, repo.none, made);
  // Of one terminal the newest start counts. The end of an older one was not seen, or two computers saw the same turn begin.
  const [, ...older] = (await records(repo)).filter((r) => r.kind === "open" && who(r) === who({ terminal, born }));
  for (const r of older) await move(repo, r.id, r.end, null);
  const base = path.dirname(repo.common);
  return { root: repo.root, id, where: { store: repo.store, base, node: nodeOf(base) } };
}

// `gone`: since when nobody could ask here. Then the end is not recorded, only that there was one.
async function end({ root, id, late, gone }) {
  const repo = await find(root), was = repo && await read(repo, ref(id));
  if (was?.meta.kind !== "open") return { none: true };
  const { terminal, born, agent, title, at, took } = was.meta, base = { terminal, born, agent, title, at };
  const close = async (tree, meta) => move(repo, id, was.oid, await commit(repo, tree, was.oid, { ...base, ...meta }));
  try {
    if (gone) { await close(was.tree, { kind: "lost", to: gone }); return { none: true }; }
    const [snap, sizes] = await Promise.all([snapshot(repo, { ...startOf(was), count: true }), sizesAt(repo, id)]), to = Date.now(), { files } = snap;
    // What could not be kept, and whether it is another file than when the turn began. Of a repository in the checkout that is not known.
    const same = new Set(was.meta.left.map((l) => JSON.stringify(l)));
    const left = snap.left.map((l) => ({ path: show(l[0]), why: l[1], ...(l.length > 2 && { size: l[2], changed: !same.has(JSON.stringify(l)) }) }));
    const sum = total(files), any = files.length > 0 || left.some((l) => l.changed || l.why === "ignored" || l.why === "before");
    for (const [name, size, time] of was.meta.ignored) {
      const st = look(repo, name);
      if ((st?.size !== size || st?.mtimeMs !== time) && !left.some((l) => l.path === show(name))) left.push({ path: show(name), why: "hidden", changed: true });
    }
    const cleaned = () => trim(repo).catch(() => ({})); // what is too old goes the next time
    if (any) {
      const told = left.filter((l) => l.changed !== false);
      const meta = { kind: "turn", to, ...sum, ...few("left", told), sizes: files.flatMap(({ name }) => (sizes.has(name) ? [[name, sizes.get(name)]] : [])), ...(late && { late: true }), ...(took && { took }),
        ...(was.meta.head !== repo.head && { moved: true }), ...(was.meta.branch !== repo.branch && { switched: true }) };
      // Adopted for as long as there is time: without it the turn is whole until a `git gc`.
      const [{ next }] = await Promise.all([cleaned(), close(snap.tree, meta), adopt(repo, was.tree, snap.tree).catch(() => {})]);
      return { ...sum, left, next };
    }
    await move(repo, id, was.oid, null);
    return { empty: true, next: (await cleaned()).next };
  } catch (e) {
    // It is over all the same. Left open, it would stand in the way of every later turn of the others here.
    until = Date.now() + 3000;
    await close(was.tree, { kind: "lost", to: Date.now() }).catch(() => {});
    throw e;
  } finally { remove(path.join(repo.store, `at-${id}`)); }
}

// How long each file was at the start of a turn, by name: that tells which line ends it had, which Git does not keep.
async function sizesAt(repo, id) {
  const index = path.join(repo.store, `at-${id}`);
  if (!fs.existsSync(index)) return new Map();
  const { out } = await git(["ls-files", "-z", "--debug"], { cwd: repo.root, more: { GIT_INDEX_FILE: index } });
  return new Map(Array.from(out.matchAll(/([^\0]+)\0[^\0]*?\n {2}size: (\d+)\tflags: \w+\n/g), ([, name, size]) => [name, Number(size)]));
}

// Drops the turns that are too old or too many, and once a day, or an hour after the last time, the objects that no turn has any more.
async function trim(repo, now) {
  const names = list((await own(repo, ["for-each-ref", "--sort=-refname", "--format=%(refname:lstrip=2)%00", "refs/turns"])).out).map((n) => n.trim()).filter(Boolean);
  const drop = names.filter((id, i) => i >= KEEP || tooOld(id)), kept = names.filter((id) => !drop.includes(id));
  if (drop.length) await own(repo, ["update-ref", "--stdin"], { input: drop.map((id) => `delete ${ref(id)}\n`).join("") });
  for (const name of inside(repo.store)) {
    const full = path.join(repo.store, name);
    if ((name.startsWith("desk-") || (name.startsWith("at-") && !kept.includes(name.slice(3)))) && age(full) > HOUR) remove(full);
  }
  for (const dir of shops(repo)) for (const id of inside(dir)) if (/^\d{13}-/.test(id) && !kept.includes(id) && Date.now() - begun(id) > HOUR) remove(path.join(dir, id));
  const stamp = path.join(repo.store, "pruned");
  const due = now || age(stamp) > (drop.length ? HOUR : DAY);
  if (due) await prune(repo);
  if (due || !fs.existsSync(stamp)) fs.writeFileSync(stamp, "");
  return { left: kept.length, next: kept.length ? begun(kept.at(-1)) + KEEP_FOR : 0 };
}

// Deletes the objects that no turn has. Those of the last hour stay: a snapshot can be under way. `git prune` gives up when one is
// missing that a turn borrowed, and then nothing would ever go.
async function prune(repo) {
  const used = new Set((await own(repo, ["rev-list", "--objects", "--no-object-names", "--missing=allow-any", "--all"])).out.split("\n"));
  for (const dir of inside(path.join(repo.store, "objects")).filter((name) => /^[0-9a-f]{2}$/.test(name))) {
    for (const name of inside(path.join(repo.store, "objects", dir))) {
      const full = path.join(repo.store, "objects", dir, name);
      if (!used.has(dir + name) && age(full) > HOUR) remove(full);
    }
  }
}

// The number of a folder stays when it is renamed.
function nodeOf(full) { try { const st = fs.lstatSync(full, { bigint: true }); return `${st.dev}:${st.ino}`; } catch { return null; } }

// For a folder where no agent works any more. `base` is the folder of the repository, which has the store of a worktree that was deleted.
async function tidy({ root, store, base, node }) {
  const repo = await open(root) ?? {}, has = (dir) => dir && fs.existsSync(path.join(dir, "refs/turns"));
  // Renamed, it is still beside where it was. Farther away nobody looks for it.
  const renamed = () => { const name = node && nodeOf(base) !== node && inside(path.dirname(base)).find((n) => nodeOf(path.join(path.dirname(base), n)) === node); return name && path.join(path.dirname(base), name, path.relative(base, store)); };
  repo.store = [repo.store, store].find(has) ?? [store && renamed()].find(has);
  if (!repo.store) return { left: 0, gone: Boolean(store) && !fs.existsSync(base) };
  enterStore(repo);
  const kept = await trim(repo, true);
  if (kept.left) return kept;
  // Someone may be at work in it, or have been a moment ago: the next time then.
  if (inside(repo.store).some((name) => name.startsWith("desk-") && name !== path.basename(repo.desk)) || inside(path.join(repo.store, "objects")).some((name) => /^[0-9a-f]{2}$/.test(name) && inside(path.join(repo.store, "objects", name)).length)) return { left: 1, next: Date.now() + HOUR };
  remove(repo.store);
  if (repo.root) remove(shops(repo)[1]);
  return kept;
}

async function turns({ cwd }) {
  const repo = await open(cwd);
  if (!repo) return { none: true };
  if (!fs.existsSync(repo.store)) return { root: repo.root, store: repo.store, turns: [] };
  await recover(makeStore(repo)).catch(() => {}); // plan() says why
  const all = await records(repo), now = atIt(repo), back = new Map(all.filter((r) => r.kind === "back").reverse().map((r) => [r.of, r]));
  // A turn is taken back while the last taking back of it is not itself undone. `part`: only some of its files were.
  const stands = (id) => { const b = back.get(id); return b && !undone(b.id) ? b : null; }, undone = (id) => { const b = stands(id); return Boolean(b) && !b.partly && !b.begun; };
  return { root: repo.root, store: repo.store, turns: all.filter((r) => ["turn", "back"].includes(r.kind) && !tooOld(r.id))
    .map(({ marks, dirs, sizes, ...r }) => ({ ...r, begun: Boolean(r.begun) && now, undone: undone(r.id), part: Boolean(stands(r.id)?.partly), beside: beside(r, all) })) };
}

// The others that changed files here at the same time. An agent whose end nobody saw counts for a day.
const over = (r) => r.to ?? r.at + DAY;
const beside = (r, all) => (r.kind === "back" ? [] : [...new Set(all.filter((o) => (o.kind === "back" || who(o) !== who(r)) && o.at < r.to && over(o) > r.at)
  .map((o) => (o.kind === "back" ? "一次撤回或恢复" : `${o.agent}（${o.terminal}）`)))]);

// ---- taking it back: what it would do

const UNDER_WAY = { "rebase-merge": "rebase", "rebase-apply": "rebase", MERGE_HEAD: "合并", CHERRY_PICK_HEAD: "cherry-pick", REVERT_HEAD: "revert", BISECT_LOG: "bisect", "index.lock": "另一条 Git 命令" };

// The agents whose own folder is in this checkout.
async function agentsIn(repo, agents) {
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
  const root = real(repo.root), all = [];
  for (const a of agents) {
    const cwd = real(a.cwd);
    if (!cwd || (cwd !== root && !cwd.startsWith(root + path.sep))) continue;
    // A worktree or a repository of its own can be in this folder.
    if (real((await open(cwd))?.root) === root) all.push(a);
  }
  return all;
}

// Why nothing can be taken back here now, or null.
function refusal(repo, turn, all, agents, living) {
  const is = (a, r) => a.address === r.terminal && (!a.born || !r.born || a.born === r.born);
  const more = living.filter((a) => !is(a, turn)), busy = living.find((a) => a.busy);
  if (more.length) return `这个文件夹里还有别的 agent：${more.map((a) => `${a.name}（${a.address}）`).join("、")}。只有做这一轮的 agent 独占的 worktree 才能撤回，不然会动到别人正在改的文件。先关掉别的 agent`;
  if (busy) return `${busy.name}（${busy.address}）还在工作。等它停下再撤回`;
  // An agent of another core is not among `agents`.
  const other = all.find((o) => o.kind === "open" && over(o) > Date.now() && !agents.some((a) => is(a, o) && !a.busy));
  if (other) return `${other.agent}（${other.terminal}）正在这个文件夹里工作。等它停下再撤回`;
  if (atIt(repo)) return BUSY;
  const others = beside(turn, all);
  if (others.length) return `这一轮进行时，${others.join("、")} 也在这个文件夹里改文件，分不清是谁改的`;
  if (turn.switched) return "这一轮里切换过分支，撤回会把两个分支的内容混在一起";
  const way = Object.keys(UNDER_WAY).find((name) => fs.existsSync(path.join(repo.dir, name)));
  return way ? `这里有${/^[a-z]/.test(UNDER_WAY[way]) ? " " : ""}${UNDER_WAY[way]} 还没结束。先完成或取消它` : null;
}

// Where upper and lower case are the same, Git goes on with the spelling of its index when a file is spelled another way on the disk. For
// the names that the turn spelled both ways, the disk is right.
async function respell(repo, tree, names) {
  const count = new Map();
  for (const name of names) count.set(fold(name), (count.get(fold(name)) ?? 0) + 1);
  const twice = new Set(names.filter((name) => count.get(fold(name)) > 1));
  if (!twice.size) return tree;
  const real = (name) => name.split("/").reduce((dir, part) => { const all = inside(file(repo, dir), "latin1"); return `${dir}${dir && "/"}${all.includes(part) ? part : all.find((n) => fold(n) === fold(part)) ?? part}`; }, "");
  const entries = list((await own(repo, ["ls-tree", "-r", "-z", tree])).out).map((line) => [line.slice(line.indexOf("\t") + 1), ...line.split(/[ \t]/, 3)]).filter(([name]) => twice.has(name) && real(name) !== name);
  return edit(repo, tree, entries.flatMap(([name, mode, , id]) => [[name], [real(name), mode, id]]));
}

// Works out the checkout without the turn `id`: what is here now, less what is between the start and the end of the turn.
// Git merges that, so what was changed since stays, or the file is in `blocked`. Then nothing is done, but for a taking back that was
// not finished: there the files that can be are put back, and what cannot go to its place goes beside it.
async function without({ root, id, agents }) {
  const repo = await find(root);
  if (!repo) throw new Error("这里没有每轮改动的记录");
  await recover(repo);
  await settle(repo, id); // a program that had a file open when it was taken away may have written to it since
  const last = await read(repo, ref(id));
  if (!last?.parent || !["turn", "back"].includes(last.meta.kind)) throw new Error("这一轮的记录已经不在了");
  const first = await read(repo, last.parent), all = await records(repo), turn = all.find((r) => r.id === id), living = await agentsIn(repo, agents);
  const refused = refusal(repo, turn, all, agents, living);
  const now = await snapshot(repo, { tree: last.tree, hidden: new Set() }), was = new Map((await changes(repo, last.tree, first.tree)).map((f) => [f.name, f]));
  now.tree = await respell(repo, now.tree, [...was.keys()]);
  const mine = await commit(repo, now.tree, null, { at: Date.now(), ...asStart(repo, now) });
  // Without renames: Git guesses them, and then puts a change into another file.
  const merged = await own(repo, ["-c", "merge.renames=false", "-c", "merge.directoryRenames=false", "merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", `--merge-base=${turn.end}`, mine, last.parent], { ok: [0, 1] })
    .catch((e) => { throw e.code === 129 ? new Error("这台机器的 Git 太旧。撤回需要 Git 2.40 或更新的版本，查看不受影响") : e; });
  const [tree, ...clash] = list(merged.out);
  const why = new Map(clash.flatMap((name) => [name, name.replace(/~[0-9a-f]{40,}$/, "")]).map((name) => [name, "这一轮之后又改过同样的地方"]));
  let files = (await changes(repo, now.tree, tree, true)).filter((f) => !why.has(f.name)), target = tree;
  const from = new Map();
  if (turn.partly) for (const name of clash) {
    const f = was.get(name), d = new Date(turn.at), two = (n) => String(n).padStart(2, "0"), copy = `${name}.herdr-${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
    if (f?.next) { from.set(copy, name); files.push({ name: copy, mode: "000000", nextMode: f.nextMode, old: null, next: f.next }); }
  }
  const away = new Set(now.left.map(([name]) => name)), goes = new Map(files.filter((f) => !f.next).map((f) => [fold(f.name), f.name]));
  // Whether something is where `name` has to be made that does not go itself.
  const taken = (name) => {
    const up = above(name).map((dir) => dir.slice(0, -1)).find((dir) => { const st = look(repo, dir); return st && !st.isDirectory(); }), st = up ?? look(repo, name);
    if (up || !st) return Boolean(up) && !twin(repo, goes, up);
    return st.isDirectory() ? fs.readdirSync(file(repo, name), { encoding: "latin1" }).some((n) => taken(`${name}/${n}`)) : !twin(repo, goes, name);
  };
  for (const f of files) {
    if (f.mode === "160000" || f.nextMode === "160000") why.set(f.name, "是子模块");
    else if (away.has(f.name)) why.set(f.name, "现在被忽略、太大或读不了，不知道它有没有再改过");
    else if (!f.old && taken(f.name)) why.set(f.name, "这个位置现在有一个没有记录的文件");
    else if (above(f.name).some((dir) => Buffer.from(show(dir)).toString("latin1") !== dir)) why.set(f.name, "它所在文件夹的名字不是 UTF-8");
  }
  // What the file will be ruled by counts as well: the turn can have changed .gitattributes.
  const more = { GIT_OBJECT_DIRECTORY: path.join(repo.store, "objects") }, input = lines(files.map((f) => f.name));
  for (const source of files.length ? [[], [`--source=${tree}`], [`--source=${now.tree}`]] : []) {
    const filters = list((await git(["check-attr", ...source, "-z", "--stdin", "filter"], { cwd: repo.root, more, input })).out);
    for (let i = 0; i + 2 < filters.length; i += 3) if (!["unspecified", "unset"].includes(filters[i + 2]) && !why.has(filters[i])) why.set(filters[i], `由过滤器 ${show(filters[i + 2])}（如 Git LFS）管理`);
  }
  if (turn.partly) {
    target = await edit(repo, now.tree, files.filter((f) => !why.has(f.name)).map((f) => [f.name, f.nextMode, f.next]));
    files = (await changes(repo, now.tree, target, true)).map((f) => ({ ...f, from: from.get(f.name) }));
  }
  const blocked = [...why].filter(([name]) => !/~[0-9a-f]{40,}$/.test(name)).map(([name, reason]) => ({ path: show(name), why: from.size && was.get(name)?.next ? `${reason}，那时的内容会放在它旁边` : reason }));
  return { repo, turn, first, last, now, mine, target, files, was, living, refused, blocked, stop: Boolean(refused) || (blocked.length > 0 && !(turn.partly && files.length)), sure: `${now.tree}:${target}` };
}

// Makes what the files are to hold in `dir`/new, before any of them is touched.
async function prepare(w, dir) {
  const { repo, files, was, first, last, turn, now } = w, fresh = path.join(dir, "new"), made = path.join(fresh, "made"), unsure = [];
  for (const d of [path.join(dir, "old"), fresh, made]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  // What each file is now, and after that the word of Git that it is still what was merged.
  const marks = new Map(files.filter((f) => f.old).map((f) => { const st = look(repo, f.name); return [f.name, { id: idOf(repo, file(repo, f.name)), sign: sign(st), mode: st?.mode & 0o777 }]; }));
  const moved = new Set(list((await now.run(["diff-files", "-z", "--name-only", "--ignore-submodules=dirty"])).out));
  if (files.some((f) => moved.has(f.name))) throw new Error("文件刚刚又变了，再看一遍");
  // Git refuses a name that leads out of the checkout or into .git: a record can have come along with a repository from elsewhere.
  await now.run(["read-tree", "--no-sparse-checkout", w.target]);

  const asks = files.filter((f) => {
    const name = f.from ?? f.name, before = was.get(name), kept = path.join(shop(repo, turn.id), "old", key(name));
    // It goes back to what it was: then the file itself is still here, with all that Git does not keep of it.
    if (!f.next || turn.kind !== "back" || before?.next !== f.next || before.nextMode !== f.nextMode || !stat(kept)) return Boolean(f.next);
    clone(kept, path.join(fresh, key(f.name)));
    return false;
  });
  if (asks.length) {
    // Git writes them as it would into the checkout, with the .gitattributes of then.
    const out = list((await now.run(["checkout-index", "--temp", "-z", "--stdin"], lines(asks.map((f) => f.name)), [0], { GIT_DIR: repo.dir, GIT_WORK_TREE: made, cwd: made })).out);
    const wrote = new Map(out.map((l) => [l.slice(l.indexOf("\t") + 1), path.join(made, l.slice(0, l.indexOf("\t")))]));
    const links = (await git(["config", "--type=bool", "core.symlinks"], { cwd: repo.root, ok: [0, 1] })).out.trim() !== "false";
    const swaps = asks.filter((f) => f.old && f.mode.startsWith("100") && f.nextMode.startsWith("100")), tagged = tags(repo, swaps), secret = new Set(first.meta.secret), sizes = new Map(last.meta.sizes);
    // Git writes line ends as it is set to, not as they were. A file that is again as at the start is looked at when it had another length then,
    // a merged one when Git keeps other bytes of it than there are.
    const again = (f) => was.get(f.name)?.next === f.next;
    const odd = new Set(asks.filter((f) => f.nextMode !== "120000" && stat(wrote.get(f.name)).size <= FILE_MOST
      && (again(f) ? sizes.get(f.name) !== stat(wrote.get(f.name)).size : swaps.includes(f) && (marks.get(f.name).id !== f.old || idOf(repo, wrote.get(f.name)) !== f.next))));
    const blobs = await objects(repo, [...new Set([...odd].flatMap((f) => (again(f) ? [f.next] : [f.next, f.old])))], true), text = (full) => fs.readFileSync(full).toString("latin1");
    for (const f of asks) {
      const git = wrote.get(f.name), to = path.join(fresh, key(f.name));
      if (f.nextMode === "120000" && links) { fs.symlinkSync(fs.readFileSync(git), to); continue; }
      if (odd.has(f)) fs.writeFileSync(git, ends(f, text(git)), "latin1");
      // A copy of the file that goes has its Finder tags, and what it holds is written over.
      if (tagged.has(f.name) && !spawnSync("/bin/cp", [file(repo, f.name).toString(), to], { timeout: 5000 }).status) { fs.chmodSync(to, 0o600); fs.writeFileSync(to, fs.readFileSync(git)); } else fs.renameSync(git, to);
      const mode = f.old && f.mode.startsWith("100") ? marks.get(f.name).mode : secret.has(f.name) ? 0o600 : 0o666 & ~process.umask();
      fs.chmodSync(to, f.old && f.mode === f.nextMode ? mode : f.nextMode === "100755" ? mode | ((mode & 0o444) >> 2) : mode & ~0o111);
    }
    function ends(f, wrote) {
      const blob = blobs.get(f.next).text, crlf = (text) => text.replace(/\r?\n/g, "\r\n");
      if (again(f)) {
        const found = [blob, crlf(blob)].find((text) => text.length === sizes.get(f.name));
        if (found === undefined && wrote !== blob) unsure.push(f.name);
        return found ?? wrote;
      }
      const old = blobs.get(f.old).text, is = text(file(repo, f.name));
      return is === old ? blob : is === crlf(old) ? crlf(blob) : wrote;
    }
  }
  return { marks, unsure, dirs: modes(repo, files.filter((f) => !f.next).map((f) => f.name)) };
}

// Which of these files have Finder tags, or anything else beside what they hold. macOS itself marks nearly every file.
function tags(repo, files) {
  const all = new Set();
  for (let i = 0; MAC && i < files.length; i += 1000) {
    const { stdout } = spawnSync("/usr/bin/xattr", [...files.slice(i, i + 1000).map((f) => `./${show(f.name)}`), "/dev/null"], { cwd: repo.root, encoding: "latin1", timeout: 10000 });
    for (const line of (stdout ?? "").split("\n")) if (line.startsWith("./") && !line.endsWith(": com.apple.provenance")) all.add(line.slice(2, line.lastIndexOf(": ")));
  }
  return all;
}

const answer = (w) => { const { marks, dirs, sizes, ...turn } = w.turn; return { refused: w.refused, blocked: w.blocked, stop: w.stop, ...total(w.files), files: said(w.files), sure: w.sure, turn }; };

async function plan(o) {
  const w = await without(o), { repo, files } = w;
  if (w.stop || !files.length) return answer(w);
  const linked = files.filter((f) => f.old && f.next && look(repo, f.name)?.nlink > 1);
  const { unsure } = await prepare(w, path.join(repo.desk, "plan"));
  return { ...answer(w), unsure: unsure.map(show), linked: linked.map((f) => show(f.name)) };
}

// ---- taking it back: doing it

// Where a taking back has its files. They are only renamed, so it is on the disk of the checkout: in there, under a name that Git
// ignores, when the repository is on another one.
const shops = (repo) => [path.join(repo.store, "back"), ...(repo.root ? [path.join(repo.root, ".herdr-turns")] : [])];
const shop = (repo, id) => ref(id) && path.join(shops(repo)[fs.statSync(repo.root).dev === fs.statSync(repo.store).dev ? 0 : 1], id);

// One at a time. A lock whose program is gone does not count.
const lockOf = (repo) => path.join(repo.store, "busy"), BUSY = "这里正在撤回或恢复。等它做完";
function lock(repo) {
  if (atIt(repo)) throw new Error(BUSY);
  remove(lockOf(repo));
  try { fs.writeFileSync(lockOf(repo), String(process.pid), { flag: "wx" }); } catch (e) { throw e.code === "EEXIST" ? new Error(BUSY) : e; }
}
function atIt(repo) {
  try {
    const pid = Number(fs.readFileSync(lockOf(repo), "utf8"));
    if (pid === process.pid || age(lockOf(repo)) > 120000) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) { return e.code === "EPERM"; }
}

async function back(o) {
  const at = Date.now(), here = await find(o.root);
  if (!here) throw new Error("这里没有每轮改动的记录");
  until -= 5000; // some time is left for the record, whatever happens
  lock(here);
  try {
    const w = await without(o), { repo, files, turn } = w;
    if (w.stop || w.sure !== o.sure) return { again: answer(w) };
    if (!files.length) return { files: 0, left: [] };
    const id = `${at}-${turn.terminal}`, dir = shop(repo, id);
    let made, ready;
    try {
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
      if (path.dirname(dir) !== shops(repo)[0]) fs.writeFileSync(path.join(path.dirname(dir), ".gitignore"), "*\n");
      ready = await prepare(w, dir);
      for (const { address, name } of o.hc ? w.living : []) {
        const works = atWork(o.hc, address);
        if (works !== false) throw new Error(works ? `${name}（${address}）刚开始工作。等它停下再撤回` : `没能确认 ${name}（${address}）停下了：hc 没有回应。再试一次`);
      }
      made = await commit(repo, w.target, w.mine, { kind: "back", begun: true, of: o.id, terminal: turn.terminal, born: turn.born, agent: turn.agent, title: turn.title, about: turn.about ?? turn.at, undo: turn.kind === "back" && !turn.undo, at, to: at, ...total(files), left: [], marks: [...ready.marks].map(([name, { id, sign }]) => [name, id, sign]), dirs: ready.dirs });
      await adopt(repo, w.now.tree, w.target);
      if (fs.readFileSync(lockOf(repo), "utf8") !== String(process.pid)) throw new Error(BUSY); // two found the same old lock
      // The record comes first: whatever happens from here on, it can be undone.
      await move(repo, id, repo.none, made);
    } catch (e) { remove(dir); throw new Error(`没有改动任何文件。${reason(e)}`); }
    const { why, empty } = write(w, ready, dir);
    until = Date.now() + 10000;
    const done = await settle(repo, id, made, why).catch(() => ({ done: files.length - why.size, left: [...why].map(([name, why]) => ({ path: show(name), why })), late: [] }));
    return { id, files: done.done, left: done.left, late: done.late, empty };
  } finally { remove(lockOf(here)); }
}

// Whether an agent works, null when its core did not say.
function atWork(hc, address) {
  const got = spawnSync(hc, ["get", "--json", address], { env, encoding: "utf8", timeout: 5000, windowsHide: true });
  if (got.error?.code === "ENOENT") return false; // no hc on this machine: then what the app said has to do
  const said = parsed(got.stdout) ?? parsed(got.stderr);
  if (!said || said.error) return said?.error?.kind === "not_found" ? false : null;
  return ["working", "blocked"].includes(String(said.status?.state ?? said.status ?? "").toLowerCase());
}

const REASON = { ENOSPC: "磁盘满了", EDQUOT: "磁盘配额用完了", EROFS: "磁盘是只读的", EACCES: "没有权限", EPERM: "没有权限", EEXIST: "这个位置刚刚有了别的文件", ENOENT: "刚刚被删掉或移走了", ENOTDIR: "它所在的文件夹刚刚变了", EXDEV: "在另一个磁盘上",
  ...(WIN && { EBUSY: "被别的程序打开着", EACCES: "被别的程序打开着，或没有权限", EPERM: "被别的程序打开着，或没有权限" }) };
const reason = (e) => REASON[e.code] ?? e.message;

// How a file looks from outside. Renamed, it is the same, and written to, it is not.
const sign = (st) => st && `${st.ino} ${st.size} ${st.mtimeMs}`;

// The id that Git gives to what a file holds, as it is. A big one is not read.
function idOf(repo, full) {
  const st = stat(full);
  if (!st?.isSymbolicLink() && (!st?.isFile() || st.size > FILE_MOST)) return st ? sign(st) : null;
  const text = st.isFile() ? fs.readFileSync(full) : fs.readlinkSync(full, "buffer");
  return createHash(repo.format === "sha256" ? "sha256" : "sha1").update(`blob ${text.length}\0`).update(text).digest("hex");
}

// The file `from` also at `to`, where nothing may be. It is the same file, not a copy, where the disk can do that.
function clone(from, to) {
  if (stat(from).isSymbolicLink()) return fs.symlinkSync(fs.readlinkSync(from, "buffer"), to);
  try { return fs.linkSync(from, to); } catch (e) { if (["EEXIST", "ENOSPC", "EDQUOT"].includes(e.code)) throw e; }
  try { fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL); } catch (e) { if (e.code !== "EEXIST") remove(to); throw e; } // what was written so far
}
function place(from, to) {
  if (stat(from).isDirectory()) { if (stat(to)) throw Object.assign(new Error(), { code: "EEXIST" }); return fs.renameSync(from, to); }
  clone(from, to);
  remove(from);
}

// Goes into the folder that `name` is in, and answers how to call it from there. A path can lead somewhere else a moment later, through
// a folder that has become a link. The folder that a program is in cannot. On Windows it is the path, looked at just before.
function enter(repo, name, make) {
  const parts = name.split("/"), base = parts.pop(), real = fs.realpathSync.native(repo.root), exact = MAC ? fold : (s) => s;
  let dir = "";
  if (!WIN) process.chdir(repo.root);
  for (const part of parts) {
    dir += dir ? `/${part}` : part;
    const at = WIN ? path.join(repo.root, show(dir)) : show(part);
    if (make) {
      try { fs.mkdirSync(at); if (make.dirs.has(dir)) fs.chmodSync(at, make.dirs.get(dir)); } catch (e) { if (e.code !== "EEXIST") throw e; }
      // Its name was written with other upper and lower case in the turn.
      const is = path.basename(fs.realpathSync.native(at));
      if (is !== show(part) && make.files.some((f) => !f.next && show(f.name).startsWith(`${show(dir.slice(0, dir.length - part.length))}${is}/`))) fs.renameSync(WIN ? path.join(path.dirname(at), is) : is, at);
    }
    if (!stat(at)?.isDirectory()) throw Object.assign(new Error(), { code: "ENOTDIR" });
    if (WIN) continue;
    process.chdir(at);
    if (exact(Buffer.from(process.cwd()).toString("latin1")) !== exact(Buffer.from(path.join(real, show(dir))).toString("latin1"))) throw Object.assign(new Error(), { code: "ENOTDIR" });
  }
  return WIN ? path.join(repo.root, show(name)) : bytes(base);
}

// Writes the files, one after another. `why`: those that were left as they are. `empty`: folders that are empty now and stay.
function write({ repo, files, turn, first, last }, { marks }, dir) {
  const why = new Map(), empty = new Set(), make = { files, dirs: new Map([...first.meta.dirs, ...(last.meta.dirs ?? [])]) }, wanted = new Set(files.filter((f) => f.next).map((f) => f.name));
  // First what goes: a new name can be the old one with other upper and lower case.
  for (const f of [...files.filter((f) => !f.next), ...files.filter((f) => f.next)]) {
    const old = path.join(dir, "old", key(f.name));
    let name, away = false;
    const check = (full) => { const { id, sign: seen } = marks.get(f.name); if (sign(stat(full)) !== seen && idOf(repo, full) !== id) throw new Error("刚刚又改过"); };
    try {
      if (Date.now() > until) throw new Error("时间不够了");
      name = enter(repo, f.name, f.next && make);
      if (f.old) { check(name); rename(name, old); away = true; check(old); }
      if (f.next) {
        if (stat(name)?.isDirectory()) hollow(name);
        place(path.join(dir, "new", key(f.name)), name);
      }
    } catch (e) {
      const to = away ? putBack(repo, f.name, old) : "";
      why.set(f.name, reason(e) + (to === null ? "，原来那份没能放回去，在最上面那条的“恢复…”里" : to && `，原来那份放在 ${show(f.name)}${to}`));
    }
    if (!f.next && !why.has(f.name)) clear(repo, f.name, turn.at, wanted, empty);
  }
  if (!WIN) process.chdir(repo.store);
  return { why, empty: [...empty].filter((name) => look(repo, name) && !inside(file(repo, name)).length).map(show) };
}

// The file `old` goes back to where it was. That place can be taken by now: then beside it, and if that fails too it stays where it is, and is
// in the record.
function putBack(repo, name, old) {
  for (const more of ["", ".herdr"]) try {
    const to = enter(repo, name + more);
    try { place(old, to); } catch (e) { if (stat(to)) throw e; rename(old, to); } // a full disk has no room for a link
    return more;
  } catch { /* the next */ }
  return null;
}

// Takes away a folder that has nothing but folders in it.
function hollow(dir) {
  for (const name of fs.readdirSync(dir, { encoding: "buffer" })) { const full = Buffer.concat([Buffer.from(dir), Buffer.from("/"), name]); if (stat(full)?.isDirectory()) hollow(full); }
  fs.rmdirSync(dir);
}

// Folders that are empty now go, as in Git. Not one that is older than the turn: that can be an empty folder of the person's.
function clear(repo, name, since, wanted, empty) {
  for (const dir of above(name).reverse().map((d) => d.slice(0, -1))) try {
    const at = enter(repo, dir);
    if (fs.readdirSync(at).length) return;
    if (stat(at).birthtimeMs < since && !wanted.has(dir)) { empty.add(dir); return; }
    fs.rmdirSync(at);
  } catch { return; }
}

// Finishes the record of a taking back that was killed.
async function recover(repo) {
  if (shops(repo).some((dir) => inside(dir).some((id) => stat(path.join(dir, id, "new")))) && !atIt(repo)) for (const r of await records(repo)) if (r.begun) await settle(repo, r.id);
}

// Makes the record of a taking back say what it did. The file that was there is in `old` once it was taken away, and what replaces it is in
// `new` until it is in its place: so that can be read at any time, also after a kill. `made`: the record it began with, `why`: what is
// known of the files it did not do. For a finished one, only whether a file in `old` was written to since.
async function settle(repo, id, made, why = new Map()) {
  const tip = await read(repo, made ?? ref(id));
  if (tip?.meta.kind !== "back") return null;
  const first = await read(repo, tip.parent), dir = shop(repo, id), marks = new Map(tip.meta.marks.map(([name, ...mark]) => [name, mark])), before = [], after = [], left = [], late = [];
  const placed = (name, next) => { try { return idOf(repo, enter(repo, name)) === idOf(repo, next); } catch { return false; } };
  let done = 0;
  for (const f of await changes(repo, first.tree, tip.tree)) {
    const old = path.join(dir, "old", key(f.name)), next = path.join(dir, "new", key(f.name));
    if (stat(old) && !stat(old).isFile() && !stat(old).isSymbolicLink()) putBack(repo, f.name, old); // a folder came in its place, right before a kill
    const waits = Boolean(stat(next)) && !placed(f.name, next);
    if (waits && stat(old)) putBack(repo, f.name, old); // it stopped between the two
    const st = stat(old), taken = Boolean(st), [id, seen] = marks.get(f.name) ?? [];
    if (f.old && taken && sign(st) !== seen && idOf(repo, old) !== id) {
      const link = st.isSymbolicLink(), args = link ? ["--no-filters", "--stdin"] : [`--path=${show(f.name)}`, "--", old];
      const { out } = await git([...noHook(repo), "hash-object", "-w", ...args], { cwd: repo.root, more: { GIT_OBJECT_DIRECTORY: path.join(repo.store, "objects") }, input: link ? fs.readlinkSync(old, "latin1") : "" });
      before.push([f.name, link ? "120000" : f.mode.startsWith("100") ? f.mode : "100644", out.trim()]);
      marks.set(f.name, [idOf(repo, old), sign(st)]);
      late.push(show(f.name));
    }
    if (!tip.meta.begun) continue;
    if (f.old ? taken && !waits : !waits) { done++; continue; }
    after.push(taken ? [f.name] : [f.name, f.mode, f.old]);
    left.push({ path: show(f.name), why: why.get(f.name) ?? "中途停下了" });
  }
  if (!tip.meta.begun && !before.length) return null;
  const from = await edit(repo, first.tree, before), to = await edit(repo, tip.tree, after);
  if (from === to) { // nothing was done
    await move(repo, id, tip.oid, null);
    remove(dir);
    return { done, left, late };
  }
  await adopt(repo, from, to);
  const { begun: _, ...meta } = tip.meta;
  const tree = await commit(repo, to, from === first.tree ? tip.parent : await commit(repo, from, null, first.meta), { ...meta, ...(tip.meta.begun && { to: Date.now(), ...(left.length && few("partly", left)) }), ...(before.length || after.length ? total(await changes(repo, from, to, true)) : {}), marks: [...marks].map(([name, mark]) => [name, ...mark]), ...(late.length && { late: true }) });
  await move(repo, id, tip.oid, tree);
  remove(path.join(dir, "new"));
  // A file that is itself in its place again is not to be in `old` of the taking back that this one undid: it would change with it.
  for (const f of await changes(repo, from, to)) { const kept = path.join(shop(repo, tip.meta.of), "old", key(f.name)); if (same(stat(kept), look(repo, f.name))) remove(kept); }
  return { done, left, late };
}

try {
  console.log(JSON.stringify(await { start, end, list: turns, plan, back, trim: tidy }[command](JSON.parse(given))));
} catch (e) {
  for (const child of running) child.kill("SIGKILL");
  console.log(JSON.stringify({ error: e.code === "ENOSPC" ? reason(e) : e.message, ...(e.slow && { slow: true }) }));
  process.exitCode = 1;
}
