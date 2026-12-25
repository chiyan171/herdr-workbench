// What an agent changed in one turn: a snapshot of a checkout as the turn begins and one as it ends, what is between
// them, and taking it back.
// usage: node turns.mjs <command> <JSON>, which prints one JSON value, { error } when it failed
//   start { cwd, terminal, born, agent, title } { none } outside a repository, else { root, id, where }
//   end   { root, id, late, gone }              { empty } when no file changed, else { files, add, del, left }, and `next`:
//                                               when the oldest turn that is kept is too old
//   list  { cwd }                               the turns that are kept, the newest first
//   plan  { root, id, agents }                  what taking `id` back would change, and what stands in the way
//   back  { root, id, agents, sure, hc }        takes it back, if that is still what plan() said (`sure`)
//                                               { id, files, left: [{ path, why }], late, empty, beside }, or { again }: what plan() says now
//   trim  { root, ...where }                    drops what is too old, also when the folder is gone or was moved. { left, next, gone }
//
// The snapshots are not in the repository. `herdr-turns` in the Git folder of the checkout is a small repository of its
// own, which borrows the objects of the checkout (objects/info/alternates). So no log, branch list or push of the person
// has them, no file that was never added gets into their object store, and `git worktree remove` deletes them too.
//   refs/turns/<id>   the end of a turn, a commit on top of its start. While the turn runs, the start alone.
//   at-<id>           the index of that start, for how long each file was
//   back/<id>/old     the files a taking back took away, themselves, by key(). `new`: what it has yet to put in their place.
//   desk-*            what one run of this program works with
// The message of each commit is JSON: `meta` here. Taking back is a turn as well (kind "back"), so it is undone the same way. Its
// two trees have only the files that it changed.
//
// Taking back goes file by file. What a file is to hold is made first, all of it, so that a full disk stops it before the
// first change. Then each file is renamed into `old`, looked at, and the new one put where it was, never over something.
// So a save of the person at any moment is where they saved it or in `old`, and settle() reads from the two folders what was done.
//
// It also runs on SSH machines, as text given to the Node.js there, which may be as old as version 16.
// Names of files are the bytes Git gives, one letter each (latin1): a name need not be UTF-8.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

const FILE_MOST = 10 * 1048576, ALL_MOST = 200 * 1048576, FILES_MOST = 20000;
const LONG = 3000; // a start that takes this long may already have the first changes of the agent in it
const KEEP = 50, HOUR = 3600000, DAY = 24 * HOUR, KEEP_FOR = 7 * DAY;
const begun = (id) => Number(id.slice(0, 13)), tooOld = (r) => Date.now() - r.at > KEEP_FOR;
const WIN = process.platform === "win32", MAC = process.platform === "darwin";
const [command, given] = process.argv.slice(-2);
let until = Date.now() + (command === "start" ? 15000 : 180000); // an agent is at work while it starts

// A Mac app has a short PATH, and `git add` runs filters such as git-lfs.
const env = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0",
  PATH: [process.env.PATH ?? process.env.Path, ...(WIN ? [] : [path.join(os.homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"])].join(path.delimiter) };
for (const name of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX|NAMESPACE|ATTR_SOURCE|QUARANTINE_PATH|DEFAULT_\w+|\w+_PATHSPECS)$/.test(name)) delete env[name];

const bytes = (name) => Buffer.from(name, "latin1");
const show = (name) => bytes(name).toString("utf8");
const list = (out) => out.split("\0").filter(Boolean);
const lines = (names) => names.map((name) => `${name}\0`).join("");
const stat = (full) => { try { return fs.lstatSync(full, { throwIfNoEntry: false }); } catch { return undefined; } };
const inside = (dir) => { try { return stat(dir).isDirectory() ? fs.readdirSync(dir) : []; } catch { return []; } }; // not by way of a link
const text = (full) => { try { return fs.readFileSync(full, "utf8"); } catch { return ""; } };
const age = (full) => Date.now() - (stat(full)?.mtimeMs ?? Date.now());
const remove = (full) => fs.rmSync(full, { recursive: true, force: true });
// How a name reads where upper and lower case, and the two ways to write é, are the same. In both directions: ß is SS, and ẞ is ß.
const fold = (name) => show(name).normalize("NFD").toLowerCase().toUpperCase().normalize("NFD");
const folded = (names) => new Map(names.map((name) => [fold(name), name]));
const sha1 = (text) => createHash("sha1").update(text).digest("hex");
const key = (name) => sha1(bytes(name));

const running = new Set();
function git(args, { cwd, more, input = "", ok = [0] }) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.fsmonitor=false", "-c", "core.safecrlf=false", ...args], { cwd, env: { ...env, ...more }, windowsHide: true, timeout: Math.max(1, until - Date.now()), killSignal: "SIGKILL" });
    const out = [], err = [];
    running.add(child);
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) => reject(new Error(e.code !== "ENOENT" ? e.message : fs.existsSync(cwd) ? "没有找到 Git" : "这个文件夹刚刚被移走了")));
    child.on("close", (code, signal) => {
      running.delete(child);
      const said = Buffer.concat(err).toString("utf8").trim();
      if (signal) reject(Object.assign(new Error("这个文件夹太大，扫描超时"), { slow: true }));
      else if (/(unable to read|bad|missing|invalid) (blob |tree |commit )?object|unable to read (tree|[0-9a-f]{40})|object .* is (corrupt|empty)/.test(said) && !ok.includes(code)) reject(Object.assign(new Error("这一轮要用的内容已经不在仓库里了（可能运行过 git gc --prune=now，或者断过电），不能再查看或撤回"), { code }));
      else if (!ok.includes(code)) reject(Object.assign(new Error(/No space left on device/.test(said) ? REASON.ENOSPC : said || `git ${args.find((a) => /^[a-z]/.test(a))}: ${code}`), { code }));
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
  if (!common) { if (said.includes("dubious ownership")) throw new Error(said); return null; } // no repository, or one without a checkout
  if (!path.isAbsolute(dir)) throw new Error("文件夹的路径里有换行，不能记录");
  return { root: path.resolve(root), at: stat(path.resolve(root)), dir: path.resolve(dir), common: path.resolve(cwd, common), store: path.join(path.resolve(dir), "herdr-turns"), format,
    none: "0".repeat(format === "sha256" ? 64 : 40), head: /^[0-9a-f]{40,}$/.test(head) ? head : null, branch: branch || null };
}

const file = (repo, name) => (WIN ? path.join(repo.root, show(name)) : Buffer.concat([Buffer.from(`${repo.root}/`), bytes(name)]));
const look = (repo, name) => stat(file(repo, name));
const same = (a, b) => Boolean(a && b) && a.ino === b.ino && a.dev === b.dev;

// Its own repository, written by hand: `git init` follows the settings of the person. What a crash cut off, or came along from elsewhere, is written
// again. Only this user may read it: it can hold a file that only they may. Without `common` it is only cleaned.
function openStore(repo) {
  for (const dir of ["", "objects", "objects/info", "refs", "refs/turns", "back"]) {
    const full = path.join(repo.store, dir);
    if (stat(full) && !stat(full).isDirectory()) remove(full); // a link leads to files that are not ours. What cannot be looked at now stays
    fs.mkdirSync(full, { recursive: true, mode: 0o700 });
    for (const e of fs.readdirSync(full, { withFileTypes: true })) {
      // A Git that was killed leaves its lock, or half a file, which would stop every later one. Nothing here takes a minute.
      const dead = e.name.endsWith(".lock") || (dir === "refs/turns" && !stat(path.join(full, e.name))?.size);
      if (e.isSymbolicLink() || (dead && age(path.join(full, e.name)) > 60000)) remove(path.join(full, e.name));
    }
  }
  if (!WIN) fs.chmodSync(repo.store, 0o700);
  const long = repo.format === "sha256", borrowed = repo.common && path.relative(path.join(repo.store, "objects"), path.join(repo.common, "objects")).split(path.sep).join("/");
  for (const [name, said] of borrowed ? [["HEAD", "ref: refs/heads/none\n"], ["objects/info/alternates", `${borrowed}\n`],
    ["config", `[core]\n\trepositoryformatversion = ${long ? 1 : 0}\n\tbare = true\n${long ? "[extensions]\n\tobjectformat = sha256\n" : ""}`]] : []) {
    const full = path.join(repo.store, name);
    if (text(full) === said) continue;
    fs.writeFileSync(`${full}.${process.pid}`, said);
    fs.renameSync(`${full}.${process.pid}`, full);
  }
  repo.desk = path.join(repo.store, `desk-${process.pid}-${Date.now()}`);
  fs.mkdirSync(repo.desk);
  process.on("exit", () => { try { process.chdir(os.tmpdir()); remove(repo.desk); } catch { /* trim() takes it */ } });
  return repo;
}

const find = async (root) => { const repo = await open(root); return repo && fs.existsSync(repo.store) ? openStore(repo) : null; };

// Git in that repository, without the person's settings: no hooks, no signing, no name asked for. HEAD is a file, so no hook is in it.
const ALONE = { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
const noHook = (repo) => ["-c", `core.hooksPath=${path.join(repo.store, "HEAD")}`];
const own = (repo, args, o) => git([`--git-dir=${repo.store}`, ...noHook(repo), ...args], { cwd: repo.store, ...o, more: { ...ALONE, ...o?.more } });

const OURS = /^\d{13}-(?!.*\.(\.|lock$|$))[\w.-]+$/;
const ref = (id) => { if (!OURS.test(id ?? "")) throw new Error("没有这一轮"); return `refs/turns/${id}`; };
// The name of a new record. Their order is the one in which they were made, also when the clock went back.
const nameNew = (all, at, tail) => { const id = `${Math.max(at, ...all.map((r) => begun(r.id) + 1))}-${tail}`; ref(id); return id; };

async function commit(repo, tree, parent, meta) {
  const who = `Herdr <herdr> ${Math.floor(meta.at / 1000)} +0000`;
  const text = `tree ${tree}\n${parent ? `parent ${parent}\n` : ""}author ${who}\ncommitter ${who}\n\n${JSON.stringify(meta)}\n`;
  return (await own(repo, ["hash-object", "-t", "commit", "-w", "--stdin"], { input: Buffer.from(text).toString("latin1") })).out.trim();
}

// The record of a turn goes from the commit `was` to `to`, null to delete it. When somebody else was first, theirs stays.
async function move(repo, id, was, to) {
  await own(repo, ["update-ref", ...(to ? [ref(id), to] : ["-d", ref(id)]), was]).catch(async (e) => {
    until = Math.max(until, Date.now() + 5000); // a Git that ran out of time can have done it all the same
    if (((await read(repo, ref(id)))?.oid ?? repo.none) === was) throw e;
  });
}

const parsed = (text) => { try { return JSON.parse(text); } catch { return null; } };
async function read(repo, name) {
  const { out } = await own(repo, ["cat-file", "--batch"], { input: `${name}^{commit}\n` });
  if (!/^\w+ commit /.test(out)) return null;
  const at = out.indexOf("\n\n"), head = out.slice(0, at), meta = parsed(bytes(out.slice(at)).toString("utf8"));
  return meta && { oid: out.slice(0, out.indexOf(" ")), tree: /^tree (\S+)/m.exec(head)[1], parent: /^parent (\S+)/m.exec(head)?.[1] ?? null, meta: { marks: [], dirs: [], ignored: [], ...meta } };
}

// Every turn that is kept, the newest first. One that cannot be read any more, as after a power cut, is of the kind "damaged".
async function records(repo) {
  const every = async (from) => {
    const { out } = await own(repo, ["for-each-ref", "--sort=-refname", "--format=%(refname:lstrip=2)%00%(objectname)%00%(parent)%00%(contents)%00", from]), all = [];
    const fields = bytes(out).toString("utf8").split("\0");
    for (let i = 0; i + 3 < fields.length; i += 4) all.push({ marks: [], left: [], ...(parsed(fields[i + 3]) ?? { kind: "damaged", at: begun(fields[i].trim()) }), id: fields[i].trim(), end: fields[i + 1], start: fields[i + 2] || null });
    return all.filter((r) => OURS.test(r.id));
  };
  try { return await every("refs/turns"); } catch { /* one after another then */ }
  const names = (await own(repo, ["for-each-ref", "--sort=-refname", "--format=%(refname:lstrip=2)", "refs/turns"])).out.split("\n").filter((id) => OURS.test(id));
  return (await Promise.all(names.map((id) => every(ref(id)).catch((e) => { if (typeof e.code !== "number") throw e; return [{ id, kind: "damaged", at: begun(id), marks: [], left: [] }]; })))).flat();
}

// What `git update-index` is told: [name, mode, object], or [name] for one that goes.
const entries = (repo, all) => lines(all.map(([name, mode, id]) => `${id ? mode : 0} ${id ?? repo.none}\t${name}`));
// A tree with these files and no other.
let trees = 0;
async function treeOf(repo, all) {
  const more = { GIT_INDEX_FILE: path.join(repo.desk, `tree-${++trees}`) };
  await own(repo, ["update-index", "-z", "--index-info"], { more, input: entries(repo, all) });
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
  const { out } = await own(repo, ["diff-tree", "-r", "-t", "-z", "--raw", "--no-abbrev", "--no-renames", a, b]), ids = new Set([a, b]), now = new Date();
  for (const [, mode, nextMode, old, next] of out.matchAll(/:(\d+) (\d+) (\w+) (\w+) \w\0/g)) { if (mode !== "160000") ids.add(old); if (nextMode !== "160000") ids.add(next); }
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

// The checkout as it is now, as `git add -A` would take it, with an index of its own. `left`: what is not in it, as [name, why, size, time].
// `hidden`: what was there and ignored. With `before`, the snapshot it is compared with, `files` is the difference, and what only one of the two
// could take is made the same in both: a difference is always a change of the file. `count`: with the number of lines.
async function snapshot(repo, before) {
  const index = path.join(repo.desk, "index"), real = path.join(repo.dir, "index"), known = fs.statSync(real, { throwIfNoEntry: false, bigint: true }); // none: nothing was ever added
  // In a new worktree most files are as new as the index, and Git reads them all again each time, until something writes the index. The person's is
  // not ours to write: a copy in which Git noted what it saw is kept for as long as theirs is the same.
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

  const marks = new Map(), gone = [], add = [], left = [], secret = [], paths = tracked.map((line) => line.slice(2));
  // Git was told not to look at these, so it does not say when they change. In a sparse checkout they are not on the disk.
  for (const line of tracked) if (/^[a-zS]/.test(line)) { const name = line.slice(2), st = look(repo, name); if (st) left.push([name, "flag", st.size, st.mtimeMs]); }
  // One file can have two names for Git, as é can be written in two ways: it is the one that was added.
  const spelled = folded(fresh.length && (MAC || WIN) ? paths : []);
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
  const fix = [], why = new Set(left.map(([name]) => name)), made = files.filter((f) => !f.old), added = new Set(made.map((f) => f.name)), one = new Set();
  // Made, and on the disk the same file as another name: only the name is written in another way. It stays the file that it was.
  const names = folded(made.length && (MAC || WIN) ? [...paths, ...files.filter((f) => !f.next).map((f) => f.name)].filter((name) => !added.has(name)) : []);
  for (const { name, nextMode, next } of made) {
    const other = twin(repo, names, name);
    if (!other) continue;
    fix.push([name], [other, nextMode, next]);
    left.push([name, "case"]);
    one.add(name).add(other);
  }
  for (const f of files) {
    if (one.has(f.name)) continue;
    const known = !why.has(f.name) && !wasThere(before.hidden, f.name), ignored = known && !f.next && here(repo, f.name, f.mode); // on the disk, but no longer for Git
    if (known && !ignored) continue;
    fix.push(f.old ? [f.name, f.mode, f.old] : [f.name]);
    if (!why.has(f.name)) left.push([f.name, ignored ? "ignored" : "before"]);
  }
  if (fix.length) {
    await run(["update-index", "-z", "--index-info"], entries(repo, fix));
    tree = (await run(["write-tree"])).out.trim();
    files = await changes(repo, before.tree, tree, before.count);
  }
  return { tree, files, left, hidden, secret, dirs: modes(repo, [...paths, ...add]), index, run };
}

function readable(repo, name) { try { fs.accessSync(file(repo, name), fs.constants.R_OK); return true; } catch { return false; } }
// Whether the disk still has `name`, itself and not by way of a link.
const direct = (repo, name) => above(name).every((dir) => look(repo, dir.slice(0, -1))?.isDirectory()), here = (repo, name, mode) => direct(repo, name) && look(repo, name)?.isDirectory() === (mode === "160000");
// The folders a file is in, "a/" and "a/b/" for "a/b/c", and "a/b/" for that itself.
const above = (name) => Array.from(name.matchAll(/\//g), (m) => name.slice(0, m.index + 1));
const wasThere = (hidden, name) => hidden.has(name) || above(name).some((dir) => hidden.has(dir));

// The folders of these files that others may do less, or more, in than in a new one: [name, mode].
function modes(repo, names) {
  const dirs = new Set(WIN ? [] : names.flatMap(above)), usual = 0o777 & ~process.umask();
  return [...dirs].map((dir) => [dir.slice(0, -1), (look(repo, dir.slice(0, -1))?.mode ?? usual) & 0o7777]).filter(([, mode]) => mode !== usual);
}

// Which one of `names`, a map by fold(), is the same file on the disk as `name`: they differ in upper and lower case, or in how é is written.
function twin(repo, names, name) { const other = names.get(fold(name)); return other !== undefined && same(look(repo, name), look(repo, other)) ? other : undefined; }

// What a start keeps for the end, and for whoever takes the turn back. `ignored`: how some ignored files were, only to tell that they changed.
const asStart = (repo, snap) => ({ head: repo.head, branch: repo.branch, left: snap.left, hidden: snap.hidden, secret: snap.secret, dirs: snap.dirs,
  ignored: snap.hidden.filter((name) => !name.endsWith("/")).slice(0, 1000).map((name) => { const st = look(repo, name); return [name, st?.size, st?.mtimeMs]; }) });

// The files between two trees: { name, mode, old, nextMode, next, add, del }, without `old` when made, without `next` when deleted. To `count` the
// lines Git reads every file.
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
const named = (why) => why.map(([name, why]) => ({ path: show(name), why }));
const total = (files) => ({ files: files.length, add: files.reduce((n, f) => n + f.add, 0), del: files.reduce((n, f) => n + f.del, 0) });
const said = (files) => files.map((f) => ({ path: show(f.name), mark: !f.old ? "A" : !f.next ? "D" : "M", add: f.add, del: f.del, ...(f.binary && { binary: true }) }));

// ---- a turn

// Two cores can both have a terminal t7. When it was made tells them apart.
const who = (r) => `${r.terminal} ${r.born ?? ""}`;

async function start({ cwd, terminal, born, agent, title }) {
  const repo = await open(cwd);
  if (!repo) return { none: true };
  const at = Date.now();
  if (shops(openStore(repo)).some((dir) => inside(dir).some((id) => stat(path.join(dir, id, "new"))))) await mend(repo).catch(() => {});
  const [snap, all] = await Promise.all([snapshot(repo), records(repo)]), took = Date.now() - at, id = nameNew(all, at, `${terminal}${born ? `-${Number(born).toString(36)}` : ""}`);
  const made = await commit(repo, snap.tree, null, { kind: "open", terminal, born, agent, title, at, ...(took > LONG && { took }), ...asStart(repo, snap) });
  fs.renameSync(snap.index, path.join(repo.store, `at-${id}`));
  await move(repo, id, repo.none, made);
  // Two computers can see the same turn begin: the first start is that of both, and either can end it. The end of an older one was not seen.
  const going = (await records(repo)).filter((r) => r.kind === "open" && who(r) === who({ terminal, born })), [first] = going.filter((r) => Math.abs(at - r.at) < 10000).slice(-1);
  for (const r of going) if (r !== first) await move(repo, r.id, r.end, null);
  return { root: repo.root, id: first?.id ?? id, where: { store: repo.store, base: path.dirname(repo.common) } };
}

// `gone`: since when nobody could ask here. Then the end is not recorded, only that there was one.
async function end({ root, id, late, gone }) {
  const repo = await find(root), was = repo && await read(repo, ref(id));
  if (was?.meta.kind !== "open") return { none: true };
  const { terminal, born, agent, title, at, took } = was.meta;
  const close = async (tree, meta) => move(repo, id, was.oid, await commit(repo, tree, was.oid, { terminal, born, agent, title, at, ...meta }));
  try {
    if (gone) { await close(was.tree, { kind: "lost", to: gone }); return { none: true }; }
    const [snap, sizes] = await Promise.all([snapshot(repo, { tree: was.tree, hidden: new Set([...was.meta.hidden, ...was.meta.left.map(([name]) => name)]), count: true }), sizesAt(repo, id)]), to = Date.now(), { files } = snap;
    // What could not be kept, and whether it is another file than when the turn began. Of a repository in the checkout that is not known.
    const same = new Set(was.meta.left.map((l) => JSON.stringify(l))), left = snap.left.map((l) => ({ path: show(l[0]), why: l[1], ...(l.length > 2 && { size: l[2], changed: !same.has(JSON.stringify(l)) }) }));
    const sum = total(files), any = files.length > 0 || left.some((l) => l.changed || ["ignored", "before", "case"].includes(l.why));
    for (const [name, size, time] of was.meta.ignored) {
      const st = look(repo, name);
      if ((st?.size !== size || st?.mtimeMs !== time) && !left.some((l) => l.path === show(name))) left.push({ path: show(name), why: "hidden", changed: true });
    }
    if (any) {
      const told = left.filter((l) => l.changed !== false), made = await filters(snap.run, files);
      const meta = { kind: "turn", to, ...sum, ...few("left", told), sizes: files.flatMap(({ name }) => (sizes.has(name) ? [[name, sizes.get(name)]] : [])), ...(made.length && { filters: made }), ...(late && { late: true }), ...(took && { took }),
        ...(was.meta.head !== repo.head && { moved: true }), ...(was.meta.branch !== repo.branch && { switched: true }) };
      // Adopted for as long as there is time: without it the turn is whole until a `git gc`.
      await Promise.all([close(snap.tree, meta), adopt(repo, was.tree, snap.tree).catch(() => {})]);
    } else await move(repo, id, was.oid, null);
    const { next } = await trim(repo).catch(() => ({})); // or the next time. Not before the end is written: by a clock that is ahead it looks old
    return any ? { ...sum, left, next } : { empty: true, next };
  } catch (e) {
    // It is over all the same. Left open, it would stand in the way of every later turn of the others here.
    until = Date.now() + 3000;
    await close(was.tree, { kind: "lost", to: Date.now() }).catch(() => {});
    throw e;
  } finally { remove(path.join(repo.store, `at-${id}`)); }
}

// How long each file was at the start of a turn, by name: that tells which line ends it had, which Git does not keep.
async function sizesAt(repo, id) {
  const { out } = await git(["ls-files", "-z", "--debug"], { cwd: repo.root, more: { GIT_INDEX_FILE: path.join(repo.store, `at-${id}`) } });
  return new Map(Array.from(out.matchAll(/([^\0]+)\0[^\0]*?\n {2}size: (\d+)\tflags: \w+\n/g), ([, name, size]) => [name, Number(size)]));
}

// Drops the turns that are too many or too old, and what only they had. A clock can be days ahead for a while: a turn goes when it has been too old
// for a day. Until then it is only not listed.
async function trim(repo) {
  const at = Date.now(), file = path.join(repo.store, "old");
  if (command !== "trim" && stat(file) && Math.abs(age(file)) < HOUR) return { next: at + HOUR }; // it reads every folder of every turn
  const was = parsed(text(file)) ?? {}, all = await (repo.root ? mend(repo) : records(repo)), old = Object.fromEntries(all.filter(tooOld).map((r) => [r.id, Math.min(was[r.id] ?? at, at)]));
  // A taking back that is not finished can hold the only copy of a file, for as long as there is a place to put it back.
  const kept = all.filter((r, i) => (r.begun && repo.root) || (i < KEEP && !(at - old[r.id] >= DAY))), ids = new Set(kept.map((r) => r.id));
  fs.writeFileSync(file, JSON.stringify(old));
  if (kept.length < all.length) await own(repo, ["update-ref", "--stdin"], { input: all.filter((r) => !ids.has(r.id)).map((r) => `delete ${ref(r.id)}\n`).join("") });
  const used = [path.basename(repo.desk), ...[...ids].map((id) => `at-${id}`)], loose = inside(repo.store).filter((name) => /^(desk|at)-/.test(name) && !used.includes(name)).map((name) => path.join(repo.store, name));
  for (const dir of shops(repo)) loose.push(...inside(dir).filter((id) => OURS.test(id) && !ids.has(id)).map((id) => path.join(dir, id)));
  const unused = kept.every((r) => r.kind !== "damaged") && await prune(repo, kept).catch(() => null); // one may only be damaged for a moment
  // What is left of the last hour can be in use: the next time then.
  const more = !unused || [...loose, ...unused].filter((full) => { if (age(full) > HOUR) remove(full); return stat(full); }).length > 0;
  return { left: kept.length || Number(more), next: Math.min(...kept.map((r) => (r.id in old ? old[r.id] + DAY : r.at + KEEP_FOR)), more ? at + HOUR : Infinity) };
}

// The objects that no turn has. `git prune` gives up when one is missing that a turn borrowed, and then nothing would ever go.
async function prune(repo, kept) {
  const dir = path.join(repo.store, "objects"), used = new Set(kept.length ? (await own(repo, ["rev-list", "--objects", "--no-object-names", "--missing=allow-any", ...kept.map((r) => ref(r.id))])).out.split("\n") : []);
  return inside(dir).filter((name) => /^[0-9a-f]{2}$/.test(name)).flatMap((two) => inside(path.join(dir, two)).filter((name) => !used.has(two + name)).map((name) => path.join(dir, two, name)));
}

// For a folder where no agent works any more. `base` is the folder of the repository, which has the store of a worktree that was deleted.
async function tidy({ root, store, base }) {
  const repo = await open(root) ?? {};
  repo.store = [repo.store, store].find((dir) => dir && fs.existsSync(path.join(dir, "refs/turns")));
  if (!repo.store) return { left: 0, gone: Boolean(store) && !fs.existsSync(base) };
  const kept = await trim(openStore(repo));
  if (!kept.left) for (const dir of [...shops(repo).slice(1), repo.store]) remove(dir);
  return kept;
}

async function turns({ cwd }) {
  const repo = await open(cwd);
  if (!repo) return { none: true };
  if (!fs.existsSync(repo.store)) return { root: repo.root, store: repo.store, turns: [] };
  const all = await mend(openStore(repo)), now = atIt(repo);
  // What was done last with a turn, or with a taking back, and is not itself undone. It counts for all of it, or for a part.
  const stands = (r) => all.find((b) => b.kind === "back" && b.of === r.id && !undone(b)), undone = (r) => { const b = stands(r); return Boolean(b) && !b.partly && !b.begun; };
  return { root: repo.root, store: repo.store, turns: all.filter((r, i) => i < KEEP && ["turn", "back", "damaged"].includes(r.kind) && !tooOld(r)).map((r) => {
    const { marks, dirs, sizes, filters, saw, from, ...shown } = r, b = stands(r);
    // `news`: written since it was undone, into a file that a program still had open.
    return { ...shown, begun: Boolean(r.begun) && now, undone: undone(r), part: Boolean(b) && !undone(r), news: Boolean(b?.saw) && b.saw !== r.end, beside: beside(r, all) };
  }) };
}

// The others that changed files here at the same time. An agent whose end nobody saw counts for a day.
const over = (r) => r.to ?? r.at + DAY;
const beside = (r, all) => (r.kind !== "turn" ? [] : [...new Set(all.filter((o) => o.kind !== "damaged" && (o.kind === "back" || who(o) !== who(r)) && o.at < r.to && over(o) > r.at)
  .map((o) => (o.kind === "back" ? "一次撤回或恢复" : `${o.agent}（${o.terminal}）`)))]);

// ---- taking it back: what it would do

const UNDER_WAY = { "rebase-merge": "rebase", "rebase-apply": "rebase", MERGE_HEAD: "合并", CHERRY_PICK_HEAD: "cherry-pick", REVERT_HEAD: "revert", BISECT_LOG: "bisect", "index.lock": "另一条 Git 命令" };

// The agents whose own folder is in this checkout. A worktree or a repository of its own can be in it, too.
async function agentsIn(repo, agents) {
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } }, root = real(repo.root);
  const is = await Promise.all(agents.map(async ({ cwd }) => `${real(cwd) ?? ""}${path.sep}`.startsWith(root + path.sep) && real((await open(cwd))?.root) === root));
  return agents.filter((_, i) => is[i]);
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

// Works out the checkout without the turn `id`: what is here now, less what is between its start and its end. What was changed since stays, or the
// file is in `blocked`, and then nothing is done. But a taking back that is undone gives back all it can, and the rest beside it.
async function without({ id, agents }, repo) {
  if (!repo) throw new Error("这里没有每轮改动的记录");
  const all = await mend(repo), turn = all.find((r) => r.id === id), stuck = all.find((r) => r.stuck && r.begun);
  if (stuck) throw new Error(`有一次撤回或恢复${stuck.stuck}`);
  if (turn?.kind === "damaged") throw new Error("这条记录坏了，读不出来");
  const last = turn && await read(repo, turn.end);
  if (!last?.parent) throw new Error("这一轮的记录已经不在了");
  const first = await read(repo, last.parent), living = await agentsIn(repo, agents), refused = refusal(repo, turn, all, agents, living);
  const was = new Map((await changes(repo, last.tree, first.tree)).map((f) => [f.name, f])), now = await snapshot(repo);
  const there = new Map(list((await now.run(["ls-files", "-s", "-z"])).out).map((line) => { const tab = line.indexOf("\t"); return [line.slice(tab + 1), line.slice(0, line.lastIndexOf(" ", tab))]; }));
  const names = folded(MAC || WIN ? [...there.keys()] : []), away = new Set(now.left.map(([name]) => name)), [filters, index] = await filtered(repo, now, [...was.values()], turn.filters);
  const why = new Map(), kept = new Set(), from = new Map(), goes = new Map(), put = [], both = [], changed = `${turn.kind === "back" ? "那" : "这一轮"}之后又改过同样的地方`;
  // Whether something that does not go itself is where `name` has to be made, and what is there in place of a folder of it.
  const wall = (name) => above(name).map((dir) => dir.slice(0, -1)).find((dir) => look(repo, dir)?.isDirectory() === false && !twin(repo, goes, dir));
  const taken = (name) => Boolean(wall(name) || (direct(repo, name) && (look(repo, name)?.isDirectory() ? fs.readdirSync(file(repo, name), { encoding: "latin1" }).some((n) => taken(`${name}/${n}`)) : look(repo, name) && !twin(repo, goes, name))));
  const three = (was, now, then) => (now === was ? then : then === was || then === now ? now : undefined);
  // What goes comes first: after that its place is free.
  for (const f of [...was.values()].sort((a, b) => Boolean(a.next) - Boolean(b.next))) {
    const name = there.has(f.name) ? f.name : twin(repo, names, f.name) ?? f.name, mine = there.get(name) ?? "";
    const versions = [f.old ? `${f.mode} ${f.old}` : "", mine, f.next ? `${f.nextMode} ${f.next}` : ""], [old, , then] = versions, result = three(...versions) ?? (turn.kind === "back" && !mine ? then : undefined);
    if (name !== f.name) from.set(name, f.name);
    if (away.has(name) || (!mine && (then ? taken(name) : here(repo, name)))) why.set(name, wall(name) ? "它所在的文件夹现在是链接或文件" : !away.has(name) && look(repo, name)?.isDirectory() ? "那里现在是文件夹，里面有别的文件" : "那里现在的文件没有记录（被忽略、太大或读不了）");
    else if (result === mine) continue;
    else if (versions.some((v) => v.startsWith("160000"))) why.set(name, "是子模块");
    else if (filters.has(f.name)) why.set(name, `由过滤器 ${show(filters.get(f.name))}（如 Git LFS）管理`);
    else if (above(name).some((dir) => Buffer.from(show(dir)).toString("latin1") !== dir)) why.set(name, "它所在文件夹的名字不是 UTF-8");
    else if (result !== undefined) {
      put.push([name, ...result.split(" ")]);
      if (!result) goes.set(fold(name), name);
    } else if (versions.every((v) => v.startsWith("100"))) {
      const [mode, id] = [0, 1].map((i) => three(...versions.map((v) => v.split(" ")[i])));
      if (id) put.push([name, mode, id]); else both.push({ name, mode, ids: versions.map((v) => v.split(" ")[1]) });
    } else why.set(name, changed);
  }
  if (both.length) {
    // Git merges what both changed. Each of these files is in all three trees: so Git sees no renames, and puts no change into another file.
    const [base, mine, then] = await Promise.all([0, 1, 2].map(async (i) => commit(repo, await treeOf(repo, both.map((f) => [f.name, "100644", f.ids[i]])), null, { at: Date.now() })));
    const { out } = await own(repo, ["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", `--merge-base=${base}`, mine, then], { ok: [0, 1] })
      .catch((e) => { throw e.code === 129 ? new Error("这台机器的 Git 太旧。有文件在这一轮之后又改过，要合并才能撤回，这需要 Git 2.40 或更新的版本") : e; });
    const [tree, ...clash] = list(out), merged = new Map((await changes(repo, mine, tree)).map((f) => [f.name, f.next]));
    for (const { name, mode, ids } of both) if (clash.includes(name)) why.set(name, changed); else put.push([name, mode, merged.get(name) ?? ids[1]]);
  }
  const day = new Date(turn.at - new Date(turn.at).getTimezoneOffset() * 60000).toISOString().replace(/^.{5}(..)-(..)T(..):(..).*/, "$1$2-$3$4");
  if (turn.kind === "back") for (const [name, reason] of why) {
    const f = was.get(from.get(name) ?? name), at = wall(name) ?? name, copy = (n) => `${at}.herdr-${day}${n > 1 ? `-${n}` : ""}${name.slice(at.length)}`, is = (n) => there.get(copy(n)) === `${f.nextMode} ${f.next}`;
    if (!f.next || f.nextMode === "160000" || Buffer.from(show(name)).toString("latin1") !== name) continue;
    let n = 1;
    while (!is(n) && taken(copy(n))) n++;
    if (!is(n)) { put.push([copy(n), f.nextMode, f.next]); from.set(copy(n), f.name); }
    why.set(name, `${reason}，那时的内容${is(n) ? "已经" : "会放"}在它旁边`);
    kept.add(name);
  }
  const mine = await treeOf(repo, put.flatMap(([name]) => (there.has(name) ? [[name, ...there.get(name).split(" ")]] : []))), target = await treeOf(repo, put.filter(([, , id]) => id));
  const files = (await changes(repo, mine, target, true)).map((f) => ({ ...f, from: from.get(f.name) }));
  return { repo, all, turn, first, last, now, index, mine, target, put, files, was, living, refused, blocked: named([...why]), rest: named([...why].filter(([name]) => !kept.has(name))), stop: Boolean(refused) || (why.size > 0 && !(turn.kind === "back" && files.length)), sure: `${mine}:${target}` };
}

// The files that a filter makes, such as Git LFS, each with its name.
async function filters(run, files, at = [], index) {
  const fields = list((await run(["check-attr", ...at, "-z", "--stdin", "filter"], lines(files.map((f) => f.name)), [0], index)).out), all = [];
  for (let i = 0; i + 2 < fields.length; i += 3) if (!["unspecified", "unset"].includes(fields[i + 2])) all.push([fields[i], fields[i + 2]]);
  return all;
}

// Those now, with the .gitattributes of then, or when the turn was recorded: `known`. And an index with the files as they were then.
async function filtered(repo, now, files, known = []) {
  const index = { GIT_INDEX_FILE: path.join(repo.desk, "then") };
  fs.copyFileSync(now.index, index.GIT_INDEX_FILE);
  await now.run(["update-index", "-z", "--index-info"], entries(repo, files.map((f) => [f.name, f.nextMode, f.next])), [0], index);
  return [new Map([...known, ...await filters(now.run, files, [], index), ...await filters(now.run, files, ["--cached"], index)]), index];
}

// Makes what the files are to hold in `dir`/new, before any of them is touched.
async function prepare(w, dir) {
  const { repo, files, was, first, last, turn, now } = w, fresh = path.join(dir, "new"), made = path.join(fresh, "made"), unsure = [];
  for (const d of [path.join(dir, "old"), fresh, made]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  // What each file is now, and after that the word of Git that it is still what was merged.
  const marks = new Map(files.filter((f) => f.old).map((f) => { const st = look(repo, f.name); return [f.name, { id: idOf(repo, file(repo, f.name)), sign: sign(st), mode: st?.mode & 0o777 }]; }));
  const moved = new Set(list((await now.run(["diff-files", "-z", "--name-only", "--ignore-submodules=dirty"])).out));
  if (files.some((f) => moved.has(f.name))) throw new Error("文件刚刚又变了，再看一遍");

  const asks = files.filter((f) => {
    const name = f.from ?? f.name, before = was.get(name), kept = path.join(shop(repo, turn.id), "old", key(name));
    // It goes back to what it was: then the file itself is still here, with all that Git does not keep of it.
    if (!f.next || turn.kind !== "back" || before?.next !== f.next || before.nextMode !== f.nextMode || !stat(kept)) return Boolean(f.next);
    clone(kept, path.join(fresh, key(f.name)));
    return false;
  });
  if (asks.length) {
    // Git writes them as it would into the checkout, with the .gitattributes of then.
    await now.run(["update-index", "-z", "--index-info"], entries(repo, w.put), [0], w.index);
    const out = list((await now.run(["checkout-index", "--temp", "-z", "--stdin"], lines(asks.map((f) => f.name)), [0], { ...w.index, GIT_DIR: repo.dir, GIT_WORK_TREE: made, cwd: made })).out);
    const wrote = new Map(out.map((l) => [l.slice(l.indexOf("\t") + 1), path.join(made, l.slice(0, l.indexOf("\t")))]));
    const links = (await git(["config", "--type=bool", "core.symlinks"], { cwd: repo.root, ok: [0, 1] })).out.trim() !== "false";
    const swaps = new Set(asks.filter((f) => f.old && f.mode.startsWith("100") && f.nextMode.startsWith("100"))), tagged = tags(repo, [...swaps]), secret = new Set(first.meta.secret), sizes = new Map(last.meta.sizes);
    // Git writes line ends as it is set to, not as they were. A file that is again as at the start is looked at when it had another length then, a
    // merged one when Git keeps other bytes of it than there are.
    const again = (f) => was.get(f.from ?? f.name)?.next === f.next, long = (f) => sizes.get(f.from ?? f.name);
    const odd = new Set(asks.filter((f) => f.nextMode !== "120000" && stat(wrote.get(f.name)).size <= FILE_MOST
      && (again(f) ? long(f) !== stat(wrote.get(f.name)).size : swaps.has(f) && (marks.get(f.name).id !== f.old || idOf(repo, wrote.get(f.name)) !== f.next))));
    const blobs = await objects(repo, [...new Set([...odd].flatMap((f) => (again(f) ? [f.next] : [f.next, f.old])))], true), text = (full) => fs.readFileSync(full).toString("latin1");
    for (const f of asks) {
      const git = wrote.get(f.name), to = path.join(fresh, key(f.name));
      if (f.nextMode === "120000" && links) { fs.symlinkSync(fs.readFileSync(git), to); continue; }
      if (odd.has(f)) fs.writeFileSync(git, ends(f, text(git)), "latin1");
      // A copy of the file that goes has its Finder tags, and what it holds is written over.
      if (tagged.has(f.name) && !spawnSync("/bin/cp", [file(repo, f.name).toString(), to], { timeout: 5000 }).status) { fs.chmodSync(to, 0o600); fs.writeFileSync(to, fs.readFileSync(git)); } else fs.renameSync(git, to);
      const mode = f.old && f.mode.startsWith("100") ? marks.get(f.name).mode : secret.has(f.from ?? f.name) ? 0o600 : 0o666 & ~process.umask();
      fs.chmodSync(to, f.old && f.mode === f.nextMode ? mode : f.nextMode === "100755" ? mode | ((mode & 0o444) >> 2) : mode & ~0o111);
    }
    function ends(f, wrote) {
      const blob = blobs.get(f.next).text, crlf = (text) => text.replace(/\r?\n/g, "\r\n");
      if (again(f)) {
        const found = [blob, crlf(blob)].find((text) => text.length === long(f));
        if (found === undefined && wrote !== blob) unsure.push(f.name);
        return found ?? wrote;
      }
      const old = blobs.get(f.old).text, is = text(file(repo, f.name));
      return is === old ? blob : is === crlf(old) ? crlf(blob) : wrote;
    }
  }
  return { marks, unsure, dirs: modes(repo, files.filter((f) => !f.next).map((f) => f.name)) };
}

// Which of these files have Finder tags, or anything else beside what they hold. macOS itself marks nearly every file. Where nobody can say, all.
function tags(repo, files) {
  const all = new Set(), step = Math.floor(400000 / Math.max(1, ...files.map((f) => f.name.length + 9))); // a command line has room for a million bytes
  for (let i = 0; MAC && i < files.length; i += step) {
    const some = files.slice(i, i + step), { stdout, error } = spawnSync("/usr/bin/xattr", [...some.map((f) => `./${show(f.name)}`), "/dev/null"], { cwd: repo.root, encoding: "latin1", timeout: 10000, maxBuffer: 1e8 });
    if (error) for (const f of some) all.add(f.name);
    else for (const line of stdout.split("\n")) if (line.startsWith("./") && !line.endsWith(": com.apple.provenance")) all.add(line.slice(2, line.lastIndexOf(": ")));
  }
  return all;
}

const answer = (w) => { const { marks, dirs, sizes, filters, ...turn } = w.turn; return { refused: w.refused, blocked: w.blocked, stop: w.stop, ...total(w.files), files: said(w.files), sure: w.sure, turn }; };
async function plan(o) {
  const w = await without(o, await find(o.root)), { repo, files } = w;
  if (w.stop || !files.length) return answer(w);
  const { unsure } = await prepare(w, path.join(repo.desk, "plan"));
  return { ...answer(w), unsure: unsure.map(show), linked: files.filter((f) => f.old && f.next && look(repo, f.name)?.nlink > 1).map((f) => show(f.name)) };
}

// ---- taking it back: doing it

// Where a taking back has its files. They are only renamed, so that is in the store, or, on another disk, in the checkout. The name of that folder is
// made up, and only the store knows it: no other folder is ever taken for it.
const shops = (repo) => { const name = text(path.join(repo.store, "beside")); return [path.join(repo.store, "back"), ...(repo.root && /^[\da-f-]{36}$/.test(name) ? [path.join(repo.root, `.herdr-turns-${name}`)] : [])]; };
const shop = (repo, id) => { const all = shops(repo).filter((dir) => stat(dir)?.isDirectory()).map((dir) => path.join(dir, id)); return all.find(stat) ?? all[0]; };
function shopNew(repo, id) {
  let [dir] = shops(repo), far = repo.at.dev !== stat(dir).dev;
  // The same disk, mounted twice, is another one to rename(). Nothing is ever renamed to a dot, but that is said first.
  if (!far && !WIN) try { fs.renameSync(dir, `${repo.root}/.`); } catch (e) { far = e.code === "EXDEV"; }
  if (far) {
    if (!shops(repo)[1]) fs.writeFileSync(path.join(repo.store, "beside"), randomUUID());
    dir = shops(repo)[1];
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, ".gitignore"), "*\n");
  }
  fs.mkdirSync(path.join(dir, id), { mode: 0o700 });
  return path.join(dir, id);
}

// One at a time. A lock whose program is gone does not count. Another computer or a container can have the same folder, and the number of a program
// means nothing there: that lock counts for as long as a taking back can take, by the clock of the disk.
const SPACE = (() => { try { return fs.readlinkSync("/proc/self/ns/pid"); } catch { return ""; } })(), CARDS = Object.values(os.networkInterfaces()).flat().map((card) => card.mac);
const HERE = sha1(JSON.stringify([os.hostname(), SPACE, [...new Set(CARDS)].sort()])), MINE = `${process.pid} ${HERE}`;
const lockOf = (repo) => path.join(repo.store, "busy"), BUSY = "这里正在撤回或恢复。等它做完";
function lock(repo) {
  // Only an old one is removed: of two that find none, the second would remove the lock of the first.
  for (const last of [false, true]) {
    try { fs.writeFileSync(lockOf(repo), MINE, { flag: "wx" }); return; } catch (e) { if (e.code !== "EEXIST") throw e; }
    if (last || atIt(repo)) throw new Error(BUSY);
    remove(lockOf(repo));
  }
}
function atIt(repo) {
  const held = text(lockOf(repo)), pid = Number(held.split(" ")[0]);
  if (!held || held === MINE || stat(repo.desk).mtimeMs - (stat(lockOf(repo))?.mtimeMs ?? 0) > 240000) return false;
  if (held !== `${pid} ${HERE}`) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

async function back(o) {
  const at = Date.now(), repo = await find(o.root);
  until -= 5000; // some time is left for the record, whatever happens
  if (repo) lock(repo);
  try {
    const w = await without(o, repo), { files, turn } = w;
    if (w.stop || w.sure !== o.sure) return { again: answer(w) };
    if (!files.length) return { files: 0, left: [] };
    const id = nameNew(w.all, at, turn.terminal);
    let made, ready, dir;
    try {
      dir = shopNew(repo, id);
      ready = await prepare(w, dir);
      for (const agent of o.hc ? w.living : []) stopped(o.hc, agent);
      const first = await commit(repo, w.mine, null, { at, secret: w.now.secret, dirs: w.now.dirs });
      made = await commit(repo, w.target, first, { kind: "back", begun: true, of: o.id, saw: turn.end, terminal: turn.terminal, born: turn.born, agent: turn.agent, title: turn.title, about: turn.about ?? turn.at, undo: turn.kind === "back" && !turn.undo, at, to: at, ...total(files), left: [], skip: w.rest,
        from: files.filter((f) => f.from).map((f) => [f.name, f.from]), marks: [...ready.marks].map(([name, { id, sign }]) => [name, id, sign]), dirs: ready.dirs });
      await adopt(repo, w.mine, w.target);
      if (text(lockOf(repo)) !== MINE) throw new Error(BUSY); // two found the same old lock
      // The record comes first: whatever happens from here on, it can be undone.
      await move(repo, id, repo.none, made);
    } catch (e) {
      until = Date.now() + 5000;
      // Git can have written the record right before its time was over. If that stays, mend() needs the folder.
      const kept = made && await move(repo, id, made, null).then(() => false, () => true);
      if (dir && !kept) remove(dir);
      throw new Error(`没有改动任何文件。${reason(e)}`);
    }
    const { why, empty } = write(w, ready, dir);
    until = Math.max(until, Date.now() + 10000);
    const done = (text(lockOf(repo)) === MINE ? await settle(repo, id, made, why).catch(() => null) : null) ?? { left: [...w.rest, ...named([...why])], late: [] };
    return { id, files: files.length + w.rest.length - done.left.length, left: done.left, late: done.late, empty, beside: files.filter((f) => f.from && !f.old && !why.has(f.name)).map((f) => show(f.name)) };
  } finally { if (repo && text(lockOf(repo)) === MINE) remove(lockOf(repo)); }
}

// An agent can have begun since the page was opened. Without an hc on this machine, what the app said has to do.
function stopped(hc, { address, name }) {
  const got = spawnSync(hc, ["get", "--json", address], { env, encoding: "utf8", timeout: 5000, windowsHide: true });
  if (got.error?.code === "ENOENT") return;
  const said = parsed(got.stdout) ?? parsed(got.stderr) ?? { error: {} };
  if (said.error && said.error.kind !== "not_found") throw new Error(`没能确认 ${name}（${address}）停下了：hc 没有回应。再试一次`);
  if (!said.error && ["working", "blocked"].includes(String(said.status?.state ?? said.status ?? "").toLowerCase())) throw new Error(`${name}（${address}）刚开始工作。等它停下再撤回`);
}

const REASON = { ENOSPC: "磁盘满了", EDQUOT: "磁盘配额用完了", EROFS: "磁盘是只读的", EACCES: "没有权限", EPERM: "没有权限", EEXIST: "这个位置刚刚有了别的文件", ENOENT: "刚刚被删掉或移走了", ENOTDIR: "它所在的文件夹刚刚变了", EXDEV: "在另一个磁盘上",
  ...(WIN && { EBUSY: "被别的程序打开着", EACCES: "被别的程序打开着，或没有权限", EPERM: "被别的程序打开着，或没有权限" }) };
const reason = (e) => REASON[e.code] ?? e.message, fault = (code) => Object.assign(new Error(code), { code });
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
  try { return fs.linkSync(from, to); } catch (e) { if (["EEXIST", "ENOENT", "ENOSPC", "EDQUOT"].includes(e.code)) throw e; }
  try { fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL); } catch (e) { if (!["EEXIST", "ENOENT", "EACCES", "EPERM"].includes(e.code)) remove(to); throw e; } // what was written so far, never a file that was there
}
function place(from, to) {
  const link = (full) => (stat(full)?.isSymbolicLink() ? fs.readlinkSync(full, "latin1") : null);
  if (same(stat(from), stat(to)) || (link(from) !== null && link(from) === link(to))) return remove(from); // it was killed between the two
  if (stat(from).isDirectory()) { if (stat(to)) throw fault("EEXIST"); return fs.renameSync(from, to); }
  clone(from, to);
  remove(from);
}

// Goes into the folder that `name` is in, and answers how to call it from there. A path can lead somewhere else a moment later, through a folder that
// has become a link. The folder that a program is in cannot. On Windows it is the path, looked at just before.
function enter(repo, name, dirs) {
  const parts = name.split("/"), base = parts.pop(), exact = MAC ? fold : (s) => s;
  let dir = "";
  if (!WIN) process.chdir(repo.root);
  if (!same(stat(WIN ? repo.root : "."), repo.at)) throw new Error("这个文件夹刚刚被换成了另一个");
  const real = fs.realpathSync.native(repo.root);
  for (const part of parts) {
    dir += dir ? `/${part}` : part;
    const at = WIN ? path.join(repo.root, show(dir)) : show(part);
    if (dirs) try { fs.mkdirSync(at); if (dirs.has(dir)) fs.chmodSync(at, dirs.get(dir)); } catch (e) { if (e.code !== "EEXIST") throw e; }
    if (!stat(at)?.isDirectory()) throw fault("ENOTDIR");
    if (WIN) continue;
    process.chdir(at);
    if (exact(Buffer.from(process.cwd()).toString("latin1")) !== exact(Buffer.from(path.join(real, show(dir))).toString("latin1"))) throw fault("ENOTDIR");
  }
  return WIN ? path.join(repo.root, show(name)) : bytes(base);
}

// Writes the files, one after another. `why`: those that were not done. `empty`: folders that are empty now and stay.
function write({ repo, files, turn, first, last }, { marks }, dir) {
  let lacks = false;
  const why = new Map(), empty = new Set(), dirs = new Map([...first.meta.dirs, ...(last.meta.dirs ?? [])]), wanted = new Set(files.filter((f) => f.next).map((f) => f.name)), folders = new Set([...wanted].flatMap(above));
  // What goes is last, and only when all that comes back is there: a renamed file has one of its two names at any time. A file where a folder has to
  // be, or in one where a file has to be, goes first.
  const goes = files.filter((f) => !f.next), blocks = (f) => folders.has(`${f.name}/`) || above(f.name).some((up) => wanted.has(up.slice(0, -1)));
  for (const f of [...goes.filter(blocks), ...files.filter((f) => f.next), ...goes.filter((f) => !blocks(f))]) {
    const old = path.join(dir, "old", key(f.name));
    let name, away = false;
    // This program stood still for so long, in a computer that slept, that another one went on here.
    const held = () => { if (text(lockOf(repo)) !== MINE) throw new Error(BUSY); };
    const check = (full) => { const { id, sign: seen } = marks.get(f.name); if (sign(stat(full)) !== seen && idOf(repo, full) !== id) throw new Error("刚刚又改过"); };
    try {
      if (Date.now() > until) throw new Error("时间不够了");
      held();
      if (!f.next && lacks && !blocks(f)) throw new Error("要找回的文件还没有都找回，先留着");
      name = enter(repo, f.name, f.next && dirs);
      if (f.old) { check(name); rename(name, old); away = true; check(old); held(); }
      if (f.next) {
        if (stat(name)?.isDirectory()) hollow(name);
        place(path.join(dir, "new", key(f.name)), name);
      }
    } catch (e) {
      const to = away ? putBack(repo, f.name, old) : "";
      lacks ||= !f.old;
      why.set(f.name, reason(e) + (to === null ? "，原来那份没能放回去，在最上面那条里，点它的按钮能拿回来" : to && `，原来那份放在 ${show(f.name)}${to}`));
    }
    if (!f.next || why.has(f.name)) clear(repo, f.name, turn.at, wanted, why.has(f.name) ? new Set() : empty);
  }
  if (!WIN) process.chdir(repo.store);
  return { why, empty: [...empty].filter((name) => look(repo, name) && !inside(file(repo, name)).length).map(show) };
}

// The file `old` goes back to where it was. That place can be taken by now: then beside it. If that fails too it stays, and is in the record.
function putBack(repo, name, old) {
  if (!stat(old)) return ""; // someone has put it back already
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

// Finishes the record of a taking back that was killed, and notes what was written since into a file that was taken away, by a program that had it
// open. `stuck`: why one could not be finished. Answers all records.
async function mend(repo) {
  let all = await records(repo);
  const stuck = new Map(), late = (r) => { const old = path.join(shop(repo, r.id), "old"); return inside(old).length > 0 && r.marks.some(([name, , seen]) => { const st = stat(path.join(old, key(name))); return st && sign(st) !== seen; }); };
  const todo = atIt(repo) ? [] : all.filter((r) => r.kind === "back" && (r.begun || late(r)));
  // Two that finish one at once would take the file from each other.
  const mine = todo.some((r) => r.begun) && text(lockOf(repo)) !== MINE;
  if (mine) try { lock(repo); } catch { return all; }
  try {
    for (const r of todo) await settle(repo, r.id).catch((e) => stuck.set(r.id, `${r.begun ? "中途停下了，不知道做了哪些" : "以后收起来的文件又被写过，没能记下"}：${reason(e)}`));
  } finally { if (mine && text(lockOf(repo)) === MINE) remove(lockOf(repo)); }
  if (todo.length) all = await records(repo);
  return all.map((r) => (stuck.has(r.id) ? { ...r, stuck: stuck.get(r.id) } : r));
}

// Makes the record of a taking back say what it did. The file that was there is in `old` once it was taken away, and what replaces it is in `new`
// until it is in its place: that can be read at any time. `made`: the record it began with, `why`: what is known of the files it did not do. For a
// finished one, only whether a file in `old` was written to since.
async function settle(repo, id, made, why = new Map()) {
  const tip = await read(repo, made ?? ref(id));
  if (tip?.meta.kind !== "back") return null;
  const first = await read(repo, tip.parent), dir = shop(repo, id), { begun: open, skip = [], ...meta } = tip.meta, marks = new Map(meta.marks.map(([name, ...mark]) => [name, mark])), from = [], to = [], left = [...skip], late = [];
  const placed = (name, next) => { try { const at = enter(repo, name), is = stat(at), to = stat(next); return same(is, to) || (is.mode === to.mode && idOf(repo, at) === idOf(repo, next)); } catch { return false; } };
  const all = await changes(repo, first.tree, tip.tree), undone = new Set();
  // What hangs between goes back before anything is read: that can fail.
  for (const f of open ? all : []) {
    const old = path.join(dir, "old", key(f.name)), next = path.join(dir, "new", key(f.name));
    if (stat(old) && !stat(old).isFile() && !stat(old).isSymbolicLink()) putBack(repo, f.name, old); // a folder came in its place, right before a kill
    const waits = Boolean(stat(next)) && !placed(f.name, next);
    if (waits && stat(old)) putBack(repo, f.name, old); // it stopped between the two
    if (!waits && (!f.old || stat(old))) continue;
    undone.add(f.name);
    left.push({ path: show(f.name), why: why.get(f.name) ?? "中途停下了" });
  }
  for (const f of all) {
    const old = path.join(dir, "old", key(f.name)), did = !undone.has(f.name);
    let had = [f.name, f.mode, f.old];
    // What it holds is read once more by Git: what is written in between counts the next time.
    const st = stat(old), [id, seen] = marks.get(f.name) ?? [], is = st && sign(st) !== seen ? idOf(repo, old) : id;
    if (is !== id) {
      const link = st.isSymbolicLink(), raw = link ? ["--stdin"] : ["--", old];
      const write = (...how) => git([...noHook(repo), "hash-object", "-w", ...how, ...raw], { cwd: repo.root, more: { GIT_OBJECT_DIRECTORY: path.join(repo.store, "objects") }, input: link ? fs.readlinkSync(old, "latin1") : "" });
      // Its filter can fail, on half a letter or without its program: then as it is.
      const { out } = await (link ? write("--no-filters") : write(`--path=${show(f.name)}`).catch(() => write("--no-filters")));
      had = [f.name, link ? "120000" : f.mode.startsWith("100") ? f.mode : "100644", out.trim()];
      marks.set(f.name, [is, sign(st)]);
      late.push(show(f.name));
    }
    if (!did && !st) continue; // it is as it was
    if (f.old) from.push(had);
    if (did && f.next) to.push([f.name, f.nextMode, f.next]);
  }
  if (!open && !late.length) return null;
  const a = await treeOf(repo, from), b = await treeOf(repo, to);
  if (open && a === b) { // nothing was done
    await move(repo, id, tip.oid, null);
    remove(dir);
    return { left, late };
  }
  await adopt(repo, a, b);
  const tree = await commit(repo, b, await commit(repo, a, null, first.meta), { ...meta, ...(open && { to: Date.now(), ...(left.length && few("partly", left)) }), ...((a !== first.tree || b !== tip.tree) && total(await changes(repo, a, b, true))), marks: [...marks].map(([name, mark]) => [name, ...mark]), ...(late.length && { late: true }) });
  await move(repo, id, tip.oid, tree);
  remove(path.join(dir, "new"));
  // A file that is itself in its place again is not to be in `old` of the taking back that this one undid: it would change with it.
  const was = new Map(meta.from);
  for (const [name] of to) { const kept = path.join(shop(repo, meta.of), "old", key(was.get(name) ?? name)); if (same(stat(kept), look(repo, name))) remove(kept); }
  return { left, late };
}

try {
  console.log(JSON.stringify(await { start, end, list: turns, plan, back, trim: tidy }[command](JSON.parse(given))));
} catch (e) {
  for (const child of running) child.kill("SIGKILL");
  console.log(JSON.stringify({ error: e.code === "ENOSPC" ? reason(e) : e.message, ...(e.slow && { slow: true }) }));
  process.exitCode = 1;
}
