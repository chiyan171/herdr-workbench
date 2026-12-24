// What an agent changed in one turn: a snapshot of a checkout as the turn begins and one as it ends, what is between
// them, and taking it back.
// usage: node turns.mjs <command> <JSON>, which prints one JSON value, { error } when it failed
//   start { cwd, terminal, agent, title }       { none } outside a repository, else { root, id }
//   end   { root, id, late }                    { empty } when no file changed, else { files, add, del, left }
//   list  { cwd }                               the turns that are kept, the newest first
//   plan  { root, id, agents }                  what taking `id` back would change, and what stands in the way
//   back  { root, id, agents, sure, hc }        takes it back, if that is still what plan() said (`sure`)
//   trim  { root }                              drops what is too old
//
// The snapshots are not in the repository. `herdr-turns` in the Git folder of the checkout is a small repository of its
// own, which borrows the objects of the checkout (objects/info/alternates). So no log, branch list or push of the person
// has them, no file that was never added gets into their object store, and `git worktree remove` deletes them too.
//   refs/turns/<id>   the end of a turn, a commit on top of its start. While the turn runs, the start alone.
// The message of each commit is JSON: `meta` here. Taking back is a turn as well (kind "back"), so it is undone the same way.
//
// It also runs on SSH machines, as text given to the Node.js there, which may be as old as version 16.
// Names of files are the bytes Git gives, one letter each (latin1): a name need not be UTF-8.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FILE_MOST = 10 * 1048576, ALL_MOST = 200 * 1048576, FILES_MOST = 20000;
const LONG = 3000; // a start that takes this long may already have the first changes of the agent in it
const KEEP = 50, KEEP_FOR = 7 * 86400000, HOUR = 3600000;
const tooOld = (id) => Date.now() - Number(id.slice(0, 13)) > KEEP_FOR;
const WIN = process.platform === "win32";
const [command, given] = process.argv.slice(-2);
const until = Date.now() + (command === "start" || command === "end" ? 15000 : 60000);

// A Mac app has a short PATH, and `git add` runs filters such as git-lfs.
const env = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0",
  PATH: [process.env.PATH ?? process.env.Path, ...(WIN ? [] : [path.join(os.homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"])].join(path.delimiter) };
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_NAMESPACE"]) delete env[name];

const bytes = (name) => Buffer.from(name, "latin1");
const show = (name) => bytes(name).toString("utf8");
const list = (out) => out.split("\0").filter(Boolean);
const lines = (names) => names.map((name) => `${name}\0`).join("");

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
  return { root: path.resolve(root), dir: path.resolve(dir), common: path.resolve(cwd, common), store: path.join(path.resolve(dir), "herdr-turns"), format,
    none: "0".repeat(format === "sha256" ? 64 : 40), head: /^[0-9a-f]{40,}$/.test(head) ? head : null, branch: branch || null };
}

const file = (repo, name) => (WIN ? path.join(repo.root, show(name)) : Buffer.concat([Buffer.from(`${repo.root}/`), bytes(name)]));
const look = (repo, name) => { try { return fs.lstatSync(file(repo, name)); } catch { return null; } };

// Its own repository. Only this user may read it: it can hold a file that only they may read.
async function makeStore(repo) {
  if (fs.existsSync(path.join(repo.store, "HEAD"))) return;
  const made = `${repo.store}.${process.pid}`;
  fs.mkdirSync(made, { mode: 0o700 });
  await git(["init", "-q", "--bare", "--template=", ...(repo.format === "sha256" ? ["--object-format=sha256"] : []), made], { cwd: made, more: ALONE });
  fs.mkdirSync(path.join(made, "objects/info"), { recursive: true });
  const borrowed = path.relative(path.join(repo.store, "objects"), path.join(repo.common, "objects")).split(path.sep).join("/");
  fs.writeFileSync(path.join(made, "objects/info/alternates"), `${borrowed}\n`);
  try { fs.renameSync(made, repo.store); } catch (e) {
    fs.rmSync(made, { recursive: true, force: true });
    if (!fs.existsSync(path.join(repo.store, "HEAD"))) throw e; // else another turn made it just now
  }
}

// Git in that repository, without the person's settings: no hooks, no signing, no name asked for.
const ALONE = { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
const own = (repo, args, o) => git([`--git-dir=${repo.store}`, ...args], { cwd: repo.store, more: ALONE, ...o });

const ref = (id) => {
  if (!/^\d{13}-[\w.-]+$/.test(id ?? "") || /\.\.|\.lock$|\.$/.test(id)) throw new Error("没有这一轮");
  return `refs/turns/${id}`;
};

async function commit(repo, tree, parent, meta) {
  const who = `Herdr <herdr> ${Math.floor(meta.at / 1000)} +0000`;
  const text = `tree ${tree}\n${parent ? `parent ${parent}\n` : ""}author ${who}\ncommitter ${who}\n\n${JSON.stringify(meta)}\n`;
  return (await own(repo, ["hash-object", "-t", "commit", "-w", "--stdin"], { input: Buffer.from(text).toString("latin1") })).out.trim();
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
  if (!fs.existsSync(repo.store)) return [];
  const { out } = await own(repo, ["for-each-ref", "--sort=-refname", "--format=%(refname:lstrip=2)%00%(objectname)%00%(parent)%00%(contents)%00", "refs/turns"]);
  const fields = bytes(out).toString("utf8").split("\0"), all = [];
  for (let i = 0; i + 3 < fields.length; i += 4) if (parsed(fields[i + 3])) all.push({ ...parsed(fields[i + 3]), id: fields[i].trim(), end: fields[i + 1], start: fields[i + 2] || null });
  return all;
}

// ---- a snapshot

// Hooks that are set in the config run whenever an index is written, also a copy of it. They are switched off by name.
async function noHooks(repo) {
  const { out } = await git(["config", "--null", "--name-only", "--get-regexp", "^hook\\..*\\.event$"], { cwd: repo.root, ok: [0, 1] });
  const names = [...new Set(list(out))].map((name) => show(name).replace(/event$/, "enabled")), from = Number(env.GIT_CONFIG_COUNT ?? 0);
  return names.length ? Object.fromEntries([["GIT_CONFIG_COUNT", String(from + names.length)], ...names.flatMap((name, i) => [[`GIT_CONFIG_KEY_${from + i}`, name], [`GIT_CONFIG_VALUE_${from + i}`, "false"]])]) : {};
}

// The checkout as it is now, as `git add -A` would take it, with an index of its own. `left`: what is not in it, as
// [name, why, size, time]. `hidden`: what was there and ignored. With `before`, the snapshot it is compared with,
// `files` is the difference, and a file that only one of the two could take is made the same in both: a difference is
// always a change of the file.
async function snapshot(repo, before) {
  const index = path.join(repo.store, `index-${process.pid}-${Date.now()}`);
  try { return await take(repo, index, before); } catch (e) { fs.rmSync(index, { force: true }); throw e; }
}

// Git looks closer at files as new as the index. A copy with its own time would hide a change made in the same second as the last `git add`.
function copyIndex(from, to) {
  const second = Math.floor(fs.statSync(from).mtimeMs / 1000);
  fs.copyFileSync(from, to);
  fs.utimesSync(to, second, second);
}

async function take(repo, index, before) {
  const real = path.join(repo.dir, "index"), known = fs.statSync(real, { throwIfNoEntry: false, bigint: true }); // none: nothing was ever added
  // In a new worktree most files are as new as the index, and Git reads them all again each time, until something writes the
  // index. The person's is not ours to write, so a copy in which Git noted what it saw is kept for as long as theirs is the same.
  const seen = known && path.join(repo.store, `seen-${known.ino}-${known.size}-${known.mtimeNs}-${known.ctimeNs}`), again = known && fs.existsSync(seen);
  if (known) try { copyIndex(again ? seen : real, index); } catch (e) { if (!again) throw e; copyIndex(real, index); }
  const more = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: path.join(repo.store, "objects") };
  const run = (args, input, ok) => git(["-c", "core.splitIndex=false", "-c", `core.hooksPath=${path.join(repo.store, "no-hooks")}`, ...args], { cwd: repo.root, more, input, ok });
  const note = async () => {
    Object.assign(more, await noHooks(repo));
    if (!known || again) return;
    await run(["update-index", "-q", "--ignore-submodules", "--refresh"], "", [0, 1]);
    copyIndex(index, `${index}-seen`);
    fs.renameSync(`${index}-seen`, seen);
    for (const name of fs.readdirSync(repo.store)) if (name.startsWith("seen-") && name !== path.basename(seen)) fs.rmSync(path.join(repo.store, name), { force: true });
  };
  const [changed, fresh, hidden] = await Promise.all([
    note().then(() => run(["diff-files", "-z", "--name-status", "--no-renames", "--ignore-submodules=dirty"])).then((r) => list(r.out)),
    run(["ls-files", "-z", "--others", "--exclude-standard"]).then((r) => list(r.out)),
    run(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]).then((r) => list(r.out))
      // A folder is named too when all that is in it is ignored, right before what is in it. A new file there is new.
      .then((names) => names.filter((name, i) => !(name.endsWith("/") && names[i + 1]?.startsWith(name)))),
  ]);

  const marks = new Map(), gone = [], add = [], left = [], secret = [];
  for (let i = 0; i + 1 < changed.length; i += 2) marks.set(changed[i + 1], changed[i]);
  let size = 0;
  for (const name of [...marks.keys(), ...fresh]) {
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

  let files = before && tree !== before.tree ? await changes(repo, before.tree, tree) : [];
  const fix = [], why = new Map(left);
  for (const f of files) {
    if (!f.next && here(repo, f.name, f.mode)) {
      fix.push(`${f.mode} ${f.old}\t${f.name}`);
      if (!why.has(f.name)) left.push([f.name, "ignored"]);
    } else if (!f.old && wasThere(before.hidden, f.name)) {
      fix.push(`0 ${repo.none}\t${f.name}`);
      left.push([f.name, "before"]);
    }
  }
  if (fix.length) {
    await run(["update-index", "-z", "--index-info"], lines(fix));
    tree = (await run(["write-tree"])).out.trim();
    files = await changes(repo, before.tree, tree);
  }
  return { tree, files, left, hidden, secret, index, run };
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

const wasThere = (hidden, name) => hidden.has(name) || above(name).some((dir) => hidden.has(dir));

// What a start keeps for the end, and for whoever takes the turn back.
const asStart = (repo, snap) => ({ head: repo.head, branch: repo.branch, left: snap.left, hidden: snap.hidden, secret: snap.secret });
const startOf = (r) => ({ tree: r.tree, hidden: new Set([...r.meta.hidden, ...r.meta.left.map(([name]) => name)]) });

// The files between two trees: { name, mode, old, nextMode, next, add, del }, without `old` when made, without `next` when deleted.
async function changes(repo, a, b) {
  const { out } = await own(repo, ["diff-tree", "-r", "-z", "--raw", "--numstat", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", a, b]);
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

const total = (files) => ({ files: files.length, add: files.reduce((n, f) => n + f.add, 0), del: files.reduce((n, f) => n + f.del, 0) });
const said = (files) => files.map((f) => ({ path: show(f.name), mark: !f.old ? "A" : !f.next ? "D" : "M", add: f.add, del: f.del, ...(f.binary && { binary: true }) }));

// ---- a turn

async function start({ cwd, terminal, agent, title }) {
  const repo = await open(cwd);
  if (!repo) return { none: true };
  const at = Date.now(), id = `${at}-${terminal}`;
  ref(id);
  await makeStore(repo);
  const snap = await snapshot(repo), took = Date.now() - at;
  fs.rmSync(snap.index, { force: true });
  const made = await commit(repo, snap.tree, null, { kind: "open", terminal, agent, title, at, ...(took > LONG && { took }), ...asStart(repo, snap) });
  await own(repo, ["update-ref", ref(id), made, repo.none], { ok: [0, 128] });
  // Of one terminal the newest start counts. The end of an older one was not seen, or two computers saw the same turn begin.
  const [, ...older] = (await records(repo)).filter((r) => r.kind === "open" && r.terminal === terminal);
  for (const r of older) await own(repo, ["update-ref", "-d", ref(r.id), r.end], { ok: [0, 1, 128] });
  return { root: repo.root, id };
}

async function end({ root, id, late }) {
  const repo = await open(root);
  if (!repo || !fs.existsSync(repo.store)) return { none: true };
  const was = await read(repo, ref(id));
  if (was?.meta.kind !== "open") return { none: true };
  const snap = await snapshot(repo, startOf(was)), at = Date.now(), { files } = snap;
  fs.rmSync(snap.index, { force: true });
  // What could not be kept, and whether it is another file than when the turn began. Of a repository in the checkout that is not known.
  const same = new Set(was.meta.left.map((l) => JSON.stringify(l)));
  const left = snap.left.map((l) => ({ path: show(l[0]), why: l[1], ...(l.length > 2 && { size: l[2], changed: !same.has(JSON.stringify(l)) }) }));
  const sum = total(files), any = files.length > 0 || left.some((l) => l.changed || l.why === "ignored" || l.why === "before");
  if (any) {
    const { terminal, agent, title } = was.meta;
    const made = await commit(repo, snap.tree, was.oid, { kind: "turn", terminal, agent, title, at: was.meta.at, to: at, ...sum, left: left.slice(0, 100), ...(late && { late: true }), ...(was.meta.took && { took: was.meta.took }),
      ...(was.meta.head !== repo.head && { moved: true }), ...(was.meta.branch !== repo.branch && { switched: true }) });
    await own(repo, ["update-ref", ref(id), made, was.oid], { ok: [0, 128] });
  } else await own(repo, ["update-ref", "-d", ref(id), was.oid], { ok: [0, 1, 128] });
  await trim(repo);
  return any ? { ...sum, left } : { empty: true };
}

// Drops the turns that are too old or too many, and once a day the objects that no turn has any more. Those of the last
// hour stay: a snapshot can be under way.
async function trim(repo) {
  const names = list((await own(repo, ["for-each-ref", "--sort=-refname", "--format=%(refname:lstrip=2)%00", "refs/turns"])).out).map((n) => n.trim()).filter(Boolean);
  const drop = names.filter((id, i) => i >= KEEP || tooOld(id));
  if (drop.length) await own(repo, ["update-ref", "--stdin"], { input: drop.map((id) => `delete ${ref(id)}\n`).join("") });
  for (const name of fs.readdirSync(repo.store)) {
    const full = path.join(repo.store, name);
    if (name.startsWith("index-") && Date.now() - fs.statSync(full).mtimeMs > HOUR) fs.rmSync(full, { force: true });
  }
  const raw = path.join(repo.store, "raw"), kept = new Set(names.filter((id) => !drop.includes(id)));
  for (const id of fs.existsSync(raw) ? fs.readdirSync(raw) : []) {
    if (!kept.has(id) && Date.now() - Number(id.slice(0, 13)) > HOUR) fs.rmSync(path.join(raw, id), { recursive: true, force: true });
  }
  const stamp = path.join(repo.store, "pruned");
  if (!fs.existsSync(stamp)) fs.writeFileSync(stamp, "");
  else if (Date.now() - fs.statSync(stamp).mtimeMs > 24 * HOUR) {
    fs.writeFileSync(stamp, "");
    await own(repo, ["prune", "--expire=1.hour.ago"]);
  }
  return names.length - drop.length;
}

async function tidy({ root }) {
  const repo = await open(root);
  if (!repo || !fs.existsSync(repo.store)) return { left: 0 };
  const left = await trim(repo);
  if (left) return { left };
  await own(repo, ["prune", "--expire=now"]); // Git's objects are read-only files, which Node.js may not delete on Windows
  fs.rmSync(repo.store, { recursive: true, force: true });
  return { left };
}

async function turns({ cwd }) {
  const repo = await open(cwd);
  if (!repo) return { none: true };
  const all = await records(repo), back = new Map(all.filter((r) => r.kind === "back").reverse().map((r) => [r.of, r]));
  // A turn is taken back while the last taking back of it is not itself undone.
  const undone = (id) => { const b = back.get(id); return Boolean(b) && !undone(b.id); };
  return { root: repo.root, store: repo.store, turns: all.filter((r) => r.kind !== "open" && !tooOld(r.id))
    .map(({ kept, hidden, secret, ...r }) => ({ ...r, undone: undone(r.id), beside: beside(r, all) })) };
}

// The other agents that had a turn here at the same time.
const beside = (r, all) => (r.kind === "back" ? [] : [...new Set(all.filter((o) => o.kind !== "back" && o.terminal !== r.terminal && o.at < r.to && (o.to ?? Infinity) > r.at).map((o) => `${o.agent}（${o.terminal}）`))]);

// ---- taking it back

const UNDER_WAY = { "rebase-merge": "rebase", "rebase-apply": "rebase", MERGE_HEAD: "合并", CHERRY_PICK_HEAD: "cherry-pick", REVERT_HEAD: "revert", BISECT_LOG: "bisect", "index.lock": "另一条 Git 命令" };

// The agents whose own folder is in this checkout.
async function living(repo, agents) {
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
  const root = real(repo.root), inside = [];
  for (const a of agents) {
    const cwd = real(a.cwd);
    if (!cwd || (cwd !== root && !cwd.startsWith(root + path.sep))) continue;
    // A worktree or a repository of its own can be in this folder.
    if (real((await open(cwd))?.root) === root) inside.push(a);
  }
  return inside;
}

// Why nothing can be taken back here now, or null.
function refusal(repo, turn, all, inside) {
  const more = inside.filter((a) => a.address !== turn.terminal), busy = inside.find((a) => a.busy);
  if (more.length) return `这个文件夹里还有别的 agent：${more.map((a) => `${a.name}（${a.address}）`).join("、")}。只有做这一轮的 agent 独占的 worktree 才能撤回，不然会动到别人正在改的文件。先关掉别的 agent`;
  if (busy) return `${busy.name}（${busy.address}）还在工作。等它停下再撤回`;
  const others = beside(turn, all);
  if (others.length) return `这一轮进行时，${others.join("、")} 也在这个文件夹里改文件，分不清是谁改的`;
  if (turn.switched) return "这一轮里切换过分支，撤回会把两个分支的内容混在一起";
  const way = Object.keys(UNDER_WAY).find((name) => fs.existsSync(path.join(repo.dir, name)));
  return way ? `这里有${/^[a-z]/.test(UNDER_WAY[way]) ? " " : ""}${UNDER_WAY[way]} 还没结束。先完成或取消它` : null;
}

// Works out the checkout without the turn `id`: what is here now, less what is between the start and the end of the turn.
// Git merges that, so what was changed since stays, or the file is in `blocked`.
async function without({ root, id, agents }) {
  const repo = await open(root);
  if (!repo || !fs.existsSync(repo.store)) throw new Error("这里没有每轮改动的记录");
  const last = await read(repo, ref(id));
  if (!last?.parent) throw new Error("这一轮的记录已经不在了");
  const first = await read(repo, last.parent), all = await records(repo), turn = all.find((r) => r.id === id);
  const inside = await living(repo, agents), refused = refusal(repo, turn, all, inside);
  const now = await snapshot(repo, { tree: last.tree, hidden: new Set() });
  const mine = await commit(repo, now.tree, null, { at: Date.now(), ...asStart(repo, now) });
  const merged = await own(repo, ["-c", "merge.directoryRenames=false", "merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", `--merge-base=${turn.end}`, mine, last.parent], { ok: [0, 1] })
    .catch((e) => { throw e.code === 129 ? new Error("这台机器的 Git 太旧。撤回需要 Git 2.40 或更新的版本，查看不受影响") : e; });
  const [target, ...clash] = list(merged.out);
  const files = await changes(repo, now.tree, target), away = new Set(now.left.map(([name]) => name));
  // Git writes over an ignored file without a word. What is on the disk and not in the snapshot must not be in the way.
  const unseen = new Set([...now.hidden, ...away]), around = new Set([...unseen].flatMap((name) => above(name)));
  const inTheWay = ({ name }) => unseen.has(name) || around.has(`${name}/`) || above(name).some((dir) => unseen.has(dir.slice(0, -1)) || (unseen.has(dir) && look(repo, name)));
  const why = new Map(clash.map((name) => [name, "这一轮之后又改过同样的地方"]));
  for (const f of files) {
    if (why.has(f.name)) continue;
    if (f.mode === "160000" || f.nextMode === "160000") why.set(f.name, "是子模块");
    else if (away.has(f.name)) why.set(f.name, "现在被忽略、太大或读不了，不知道它有没有再改过");
    else if (!f.old && inTheWay(f)) why.set(f.name, "这个位置现在有一个没有记录的文件");
  }
  const filters = files.length ? list((await git(["check-attr", "-z", "--stdin", "filter"], { cwd: repo.root, input: lines(files.map((f) => f.name)) })).out) : [];
  for (let i = 0; i + 2 < filters.length; i += 3) if (!["unspecified", "unset"].includes(filters[i + 2]) && !why.has(filters[i])) why.set(filters[i], `由过滤器 ${show(filters[i + 2])}（如 Git LFS）管理`);
  return { repo, turn, first, last, now, mine, target, files, inside, refused, blocked: [...why].map(([name, reason]) => ({ path: show(name), why: reason })), sure: `${now.tree}:${target}` };
}

const answer = (w) => ({ refused: w.refused, blocked: w.blocked, ...total(w.files), files: said(w.files), sure: w.sure, turn: { ...w.turn, kept: undefined } });

async function plan(o) {
  const w = await without(o);
  fs.rmSync(w.now.index, { force: true });
  return answer(w);
}

async function back(o) {
  const w = await without(o), { repo, now, files } = w;
  try {
    if (w.refused || w.blocked.length || w.sure !== o.sure) return { again: answer(w) };
    if (!files.length) return { files: 0 };
    const at = Date.now(), id = `${at}-${w.turn.terminal}`, kept = keep(repo, files, id);
    const made = await commit(repo, w.target, w.mine, { kind: "back", of: o.id, terminal: w.turn.terminal, agent: w.turn.agent, title: w.turn.title, about: w.turn.about ?? w.turn.at, undo: w.turn.kind === "back", at, to: at, ...total(files), left: [], kept });
    const busy = o.hc && w.inside.map((a) => a.address).find((address) => atWork(o.hc, address));
    if (busy) throw new Error(`${busy} 刚开始工作。没有改动任何文件，等它停下再撤回`);
    // The record comes first: whatever happens from here on, it can be undone.
    await own(repo, ["update-ref", ref(id), made, repo.none]);
    // Git checks every file first, and changes none when one is not as it is in the snapshot, or would be written over.
    const wrote = await now.run(["read-tree", "-m", "-u", "--no-sparse-checkout", now.tree, w.target]).catch((e) => e);
    if (wrote instanceof Error) {
      const after = await snapshot(repo, { tree: now.tree, hidden: new Set() });
      fs.rmSync(after.index, { force: true });
      if (after.tree !== now.tree) return { id, partly: wrote.message, ...total(files) };
      await own(repo, ["update-ref", "-d", ref(id), made]);
      throw new Error(`没有改动任何文件。${wrote.message}`);
    }
    await finish(w, kept);
    return { id, start: w.mine, end: made, at, ...total(files) };
  } finally { fs.rmSync(now.index, { force: true }); }
}

function atWork(hc, address) {
  const got = spawnSync(hc, ["get", "--json", address], { encoding: "utf8", timeout: 5000, windowsHide: true });
  try {
    const { status } = JSON.parse(got.stdout);
    return ["working", "blocked"].includes(String(status?.state ?? status ?? "").toLowerCase());
  } catch { return false; } // it is gone, or the core is: then nothing works there
}

const hash = (text, like) => createHash(like.length === 64 ? "sha256" : "sha1").update(`blob ${text.length}\0`).update(text).digest("hex");

// What Git does not keep of the files that go or change: who may read them, and their own bytes where Git stores others
// (line endings). By name: [mode, the number of its copy].
function keep(repo, files, id) {
  const kept = {}, dir = path.join(repo.store, "raw", id);
  files.forEach((f, i) => {
    if (!f.old || !f.mode.startsWith("100")) return;
    const text = fs.readFileSync(file(repo, f.name));
    kept[f.name] = [look(repo, f.name).mode & 0o777];
    if (hash(text, f.old) === f.old) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, String(i)), text);
    kept[f.name].push(i);
  });
  return kept;
}

// `now`: keep() of the files as they were a moment ago.
async function finish({ repo, files, first, last, turn }, now) {
  const kept = last.meta.kept ?? {}, secret = new Set(first.meta.secret);
  const whole = new Map((await changes(repo, last.tree, first.tree)).map((f) => [f.name, f.next]));
  for (const f of files) {
    if (!f.next || !f.nextMode.startsWith("100")) continue;
    const [mode, copy] = kept[f.name] ?? [];
    // Git writes line endings as it is set to, not as they were. Only for a file that is again as it was, not one that Git merged.
    if (kept[f.name] && whole.get(f.name) === f.next) {
      if (copy !== undefined) fs.writeFileSync(file(repo, f.name), fs.readFileSync(path.join(repo.store, "raw", turn.id, String(copy))));
      else if (hash(fs.readFileSync(file(repo, f.name)), f.next) !== f.next) fs.writeFileSync(file(repo, f.name), bytes((await own(repo, ["cat-file", "blob", f.next])).out));
    }
    const wanted = now[f.name]?.[0] ?? mode ?? (secret.has(f.name) ? 0o600 : null);
    if (!WIN && wanted !== null) fs.chmodSync(file(repo, f.name), f.nextMode === "100755" ? wanted | ((wanted & 0o444) >> 2) : wanted & ~0o111);
  }
}

try {
  console.log(JSON.stringify(await { start, end, list: turns, plan, back, trim: tidy }[command](JSON.parse(given))));
} catch (e) {
  for (const child of running) child.kill("SIGKILL");
  console.log(JSON.stringify({ error: e.message, ...(e.slow && { slow: true }) }));
  process.exitCode = 1;
}
