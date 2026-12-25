// What lies around a taking back (git-diff/turns.mjs): what is written after it, giving it back when the files have changed since, two
// computers on one folder, a clock that jumps, a damaged record, and folders that are not ours.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DAY, ahead, ask, begin, computer, env, files, finish, kept, offered, plan, posix, press, repo, run, takeBack, tell, tmp, turn } from "./turns-repo.mjs";

const lines = (edit = {}, n = 30) => Array.from({ length: n }, (_, i) => edit[i] ?? `line ${i}`).join("\n") + "\n";
const mac = { skip: process.platform !== "darwin" && "a disk where upper and lower case are the same" };
const load = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const beside = (r, name) => Object.keys(files(r)).filter((n) => n.startsWith(`${name}.herdr-`));

test("TS21: an undo gives back all it can. What was saved since stays, and what was there before goes beside it", posix, async () => {
  const r = repo({ "a.js": "a\n", "pic.bin": "v1\0", "notes.txt": "n\n", "gone.txt": "x\n", "sub/f": "f\n" });
  const t = await turn(r, () => { r.put("a.js", "agent\n"); r.put("pic.bin", "hours of work\0"); r.put("notes.txt", "my notes\n"); fs.unlinkSync(r.at("gone.txt")); r.put("sub/f", "turn\n"); }), b = await takeBack(r, t.id);
  // Saved again, deleted, made a folder, and its folder made a file. One is there again that the turn had deleted, with something new in it.
  r.put("pic.bin", "v1 saved again\0"); fs.unlinkSync(r.at("a.js")); fs.unlinkSync(r.at("notes.txt")); r.put("notes.txt/more", "m\n"); fs.rmSync(r.at("sub"), { recursive: true }); r.put("sub", "a file now\n"); r.put("gone.txt", "mine\n");
  const was = files(r), p = await plan(r, b.id);
  assert.deepEqual([p.stop, p.blocked.map((l) => l.path).sort()], [false, ["gone.txt", "notes.txt", "pic.bin", "sub/f"]]);
  const u = await press(r, b.id), [pic] = beside(r, "pic.bin"), [notes] = beside(r, "notes.txt"), [sub] = beside(r, "sub");
  assert.deepEqual([r.text("a.js"), r.text("pic.bin"), r.text(pic), r.text("notes.txt/more"), r.text(notes), r.text("sub"), r.text(sub), r.text("gone.txt")],
    ["agent\n", "v1 saved again\0", "hours of work\0", "m\n", "my notes\n", "a file now\n", "turn\n", "mine\n"]);
  assert.match(pic, /^pic\.bin\.herdr-\d{4}-\d{4}$/);
  assert.deepEqual([u.beside.sort(), u.left.map((l) => l.path)], [[notes, pic, sub].sort(), ["gone.txt"]], "it says what lies beside, and what it left");
  // Once more: the copies are there, so nothing is made twice, and that is said.
  const again = await plan(r, b.id);
  assert.deepEqual([again.stop, again.files, again.blocked.filter((l) => /已经在它旁边/.test(l.why)).length], [true, [], 3]);
  // The undo is undone as anything else is.
  await takeBack(r, u.id);
  assert.deepEqual(files(r), was);
});

test("TS22: what a program goes on writing into a file that was taken away is offered, after a taking back, its undo, and the undo of that", posix, async () => {
  const offers = async (r, text) => { for (const t of await offered(r)) if (t.kind === "back" && run(r.root, [`--git-dir=${r.store()}`, "grep", "-c", "", t.start]) && (() => { try { return run(r.root, [`--git-dir=${r.store()}`, "grep", "-h", text, t.start]); } catch { return ""; } })()) return t.id; };
  const r = repo({ "app.log": "start\n", "doc.txt": lines() });
  const t = await turn(r, () => { fs.appendFileSync(r.at("app.log"), "turn\n"); r.put("doc.txt", lines({ 3: "turn" })); });
  const one = fs.openSync(r.at("app.log"), "a"), b = await takeBack(r, t.id);
  fs.writeSync(one, "PRECIOUS-1\n");
  assert.equal(await offers(r, "PRECIOUS-1"), b.id);
  // Opened after the taking back: that file goes away with the undo.
  const two = fs.openSync(r.at("app.log"), "a"), u = await press(r, b.id);
  assert.match(r.text("app.log"), /PRECIOUS-1/);
  fs.writeSync(two, "PRECIOUS-2\n");
  assert.equal(await offers(r, "PRECIOUS-2"), u.id);
  // Changed since, so the undo merges, and the file that was in the store stays there.
  const m = repo({ "doc.txt": lines() }), x = await turn(m, () => m.put("doc.txt", lines({ 3: "turn" }))), three = fs.openSync(m.at("doc.txt"), "a"), y = await takeBack(m, x.id);
  m.put("doc.txt", lines({ 25: "mine" }));
  await press(m, y.id);
  assert.equal(m.text("doc.txt"), lines({ 3: "turn", 25: "mine" }));
  assert.deepEqual((await kept(m)).map((t) => [t.undo ?? null, t.undone, t.news]), [[true, false, false], [false, true, false], [null, false, false]]);
  fs.writeSync(three, "PRECIOUS-3\n");
  assert.deepEqual((await kept(m)).map((t) => [t.undone, t.news, Boolean(t.late)]), [[false, false, false], [true, true, true], [false, false, false]]);
  assert.equal(await offers(m, "PRECIOUS-3"), y.id);
  await press(m, y.id);
  assert.ok([m.text("doc.txt"), ...beside(m, "doc.txt").map(m.text)].some((text) => text.includes("PRECIOUS-3")));
  assert.deepEqual((await kept(m)).filter((t) => t.news), [], "then it is no news any more");
  for (const f of [one, two, three]) fs.closeSync(f);
});

test("TS23: a link or a folder that is not ours is left alone, in the checkout and in the store", posix, async () => {
  const out = path.join(tmp, "uploads"), mine = `${1700000000000}-holiday`, holds = () => fs.readdirSync(out, { recursive: true }).sort();
  fs.mkdirSync(path.join(out, mine), { recursive: true }); fs.writeFileSync(path.join(out, mine, "photo"), "mine\n"); fs.writeFileSync(path.join(out, ".gitignore"), "theirs\n");
  fs.utimesSync(path.join(out, mine), 1, 1);
  const was = holds();
  const r = repo({ "a": "a\n" });
  fs.symlinkSync("../uploads", r.at(".herdr-turns"));
  const far = load('import fs from "node:fs"; const { lstatSync } = fs; fs.lstatSync = (p, o) => { const st = lstatSync(p, o); if (st && String(p).includes("/.git/")) st.dev += 1; return st; };');
  for (const o of [{}, { load: [far] }]) { const t = await turn(r, () => r.put("a", `${was.length}\n`), o); await takeBack(r, t.id, o); }
  // A folder of the person's with such a name.
  const f = repo({ "a": "a\n" });
  f.put(`.herdr-turns/${mine}/photo`, "mine\n"); f.put(".herdr-turns/.gitignore", "photo\n"); fs.utimesSync(f.at(`.herdr-turns/${mine}`), 1, 1);
  for (const o of [{}, { load: [far] }]) { const t = await turn(f, () => f.put("a", "b\n"), o); await takeBack(f, t.id, o); }
  assert.deepEqual([f.text(`.herdr-turns/${mine}/photo`), f.text(".herdr-turns/.gitignore")], ["mine\n", "photo\n"]);
  // The store came along with the repository, and its folders are links.
  for (const name of ["back", "objects", "refs/turns", "refs", "objects/info"]) {
    const s = repo({ "a": "a\n" }); await turn(s, () => s.put("a", "b\n"));
    fs.rmSync(path.join(s.store(), name), { recursive: true }); fs.symlinkSync(out, path.join(s.store(), name));
    const t = await turn(s, () => s.put("a", "c\n"));
    assert.equal(t.files, 1, name); await takeBack(s, t.id);
    assert.deepEqual(holds(), was, name);
  }
  assert.deepEqual([holds(), fs.readFileSync(path.join(out, ".gitignore"), "utf8")], [was, "theirs\n"]);
});

test("TS24: two computers on one folder: while one takes back, the other waits, also when it does not know its program", posix, async () => {
  const r = repo({ "a": "a\n", "b": "b\n" }), t = await turn(r, () => { r.put("a", "A\n"); r.put("b", "B\n"); }), p = await plan(r, t.id), o = { load: [computer("other")] };
  // The other one stops for a second right before its first change.
  const slow = load('import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module"; const { spawn } = cp; cp.spawn = (cmd, args, o) => { if (args.includes("update-ref")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500); return spawn(cmd, args, o); }; syncBuiltinESMExports();');
  const there = ask("back", { root: r.root, id: t.id, agents: [], sure: p.sure }, { load: [...o.load, slow] }), busy = path.join(r.store(), "busy");
  while (!fs.existsSync(busy)) await new Promise((ok) => setTimeout(ok, 5));
  assert.match((await tell("back", { root: r.root, id: t.id, agents: [], sure: p.sure })).error, /正在撤回或恢复/);
  assert.match((await plan(r, t.id)).refused, /正在撤回或恢复/);
  assert.equal((await there).files, 2);
  assert.deepEqual([r.text("a"), r.text("b"), fs.existsSync(busy)], ["a\n", "b\n", false]);
  // It was switched off in the middle: after four minutes that does not count any more.
  const [b] = await kept(r);
  fs.writeFileSync(busy, "4999999 other "); 
  assert.match((await plan(r, b.id)).refused, /正在撤回或恢复/);
  fs.utimesSync(busy, new Date(Date.now() - 200000), new Date(Date.now() - 200000));
  assert.match((await plan(r, b.id)).refused, /正在撤回或恢复/, "a taking back can last three minutes");
  fs.utimesSync(busy, new Date(Date.now() - 241000), new Date(Date.now() - 241000));
  await takeBack(r, b.id);
  assert.equal(r.text("a"), "A\n");
});

test("TS24b: two computers that show the same terminal are one turn: the first start is that of both, and either can end it", posix, async () => {
  for (const ends of [0, 1]) {
    const r = repo({ "a": "a\n" }), one = await begin(r, { data: { born: 5 } });
    r.put("a", "agent\n");
    const two = await begin(r, { data: { born: 5 }, load: [computer("other")] });
    r.put("a", "agent, more\n");
    assert.equal((await finish(r, [one, two][ends])).files, 1, "the other one is away by now");
    const [t] = await kept(r);
    await takeBack(r, t.id);
    assert.equal(r.text("a"), "a\n", "from the first start on");
  }
  // One whose end nobody saw is another turn.
  const r = repo({ "a": "a\n" }), old = await begin(r, { data: { born: 5 }, load: [ahead(-60000)] });
  r.put("a", "between\n");
  const id = await begin(r, { data: { born: 5 } });
  assert.notEqual(id, old);
  assert.equal((await finish(r, id)).empty, true);
});

test("TS25: letters whose upper and lower case are written in other ways: the only copy is never deleted", mac, async () => {
  const pairs = [["stra\u00dfe", "STRASSE"], ["\u00df", "\u1e9e"], ["\u017fa", "sa"], ["\ufb01n", "FIN"], ["\u0390", "\u03aa\u0301"], ["\u212aelvin", "kelvin"], ["\u03f4", "\u03b8"], ["\u01c5", "\u01c6"], ["i\u0307x", "\u0130x"]], r = repo({ "x": "x\n" });
  const dirs = pairs.map((names, i) => names.map((name) => `d${i}/${name}`));
  for (const [from] of dirs) r.put(from, `the only copy of ${from}\n`);
  r.git("add", "-A"); r.git("commit", "-qm", "names");
  const one = dirs.filter(([a, b]) => { const x = fs.statSync(r.at(a)), y = fs.statSync(r.at(b), { throwIfNoEntry: false }); return x.ino === y?.ino; });
  assert.ok(one.length >= 5, "this disk takes them for the same name");
  const t = await turn(r, () => { for (const [a, b] of one) { fs.renameSync(r.at(a), r.at(`${a}-`)); fs.renameSync(r.at(`${a}-`), r.at(b)); } r.put("x", "y\n"); r.git("add", "-A"); });
  const b = await press(r, t.id);
  for (const [a] of one) assert.equal(r.text(a), `the only copy of ${a}\n`);
  assert.deepEqual([r.text("x"), b.files], ["x\n", 1], "a name alone is no change that is counted");
  await press(r, b.id);
  for (const [a] of one) assert.equal(r.text(a), `the only copy of ${a}\n`);
});

test("TS27: `core.safecrlf` of the person stops neither a snapshot nor an undo", posix, async () => {
  for (const [crlf, text] of [["true", "a\nb\n"], ["input", "a\r\nb\r\n"]]) {
    const r = repo({ "a.txt": "x\n" });
    r.git("config", "core.autocrlf", crlf); r.git("config", "core.safecrlf", "true");
    const t = await turn(r, () => r.put("a.txt", text));
    assert.equal(t.files, 1);
    const f = fs.openSync(r.at("a.txt"), "a"), b = await takeBack(r, t.id);
    fs.writeSync(f, "late\n"); fs.closeSync(f);
    await takeBack(r, b.id);
    assert.equal(r.text("a.txt"), `${text}late\n`);
  }
});

test("TS28: after an amend, `reflog expire` and `gc --prune=now`, an undo needs nothing but its own files", posix, async () => {
  const r = repo({ "a.txt": "a\n", "dir/b.txt": "b\n", "other/c.txt": "c\n" });
  const t = await turn(r, () => { r.put("a.txt", "agent\n"); r.put("dir/b.txt", "agent\n"); });
  r.put("other/c.txt", "one\n"); r.git("commit", "-qam", "one"); // a folder that only this commit has
  const b = await takeBack(r, t.id);
  r.put("other/c.txt", "two\n"); r.git("commit", "-qa", "--amend", "-m", "two"); r.git("reflog", "expire", "--expire=now", "--all"); r.git("gc", "-q", "--prune=now");
  await takeBack(r, b.id);
  assert.deepEqual([r.text("a.txt"), r.text("dir/b.txt"), r.text("other/c.txt")], ["agent\n", "agent\n", "two\n"]);
});

test("TS29: a damaged record is shown as one, and stops neither the list, nor another undo, nor the recording", posix, async () => {
  const r = repo({ "a": "a\n" }), one = await turn(r, () => r.put("a", "b\n")), b = await takeBack(r, one.id), two = await turn(r, () => r.put("z", "z\n"));
  const git = (...a) => run(r.root, [`--git-dir=${r.store()}`, ...a]), oid = git("rev-parse", `refs/turns/${two.id}`), at = path.join(r.store(), "objects", oid.slice(0, 2), oid.slice(2));
  // What was dropped before, and would go by now.
  const loose = run(r.root, [`--git-dir=${r.store()}`, "hash-object", "-w", "--stdin"], "x"), old = path.join(r.store(), "objects", loose.slice(0, 2), loose.slice(2));
  fs.utimesSync(old, 1, 1);
  fs.chmodSync(at, 0o644); fs.writeFileSync(at, "");
  assert.deepEqual((await kept(r)).map((t) => [t.kind, t.id]), [["damaged", two.id], ["back", b.id], ["turn", one.id]]);
  await takeBack(r, b.id);
  assert.equal(r.text("a"), "b\n");
  assert.equal((await turn(r, () => r.put("a", "c\n"))).files, 1);
  assert.ok(fs.existsSync(old), "nothing goes from the disk while one cannot be read");
  assert.match((await tell("plan", { root: r.root, id: two.id, agents: [] })).error, /这条记录坏了/);
  // It goes with its time, and then the rest is cleaned.
  for (const ms of [7 * DAY + 60000, 8 * DAY + 120000]) await ask("trim", { root: r.root }, { load: [ahead(ms)] });
  assert.ok(!fs.existsSync(old));
});

test("TS30: what could not be mended is said, with the reason, and no planned number is shown as done", posix, async () => {
  const r = repo({ "a": "a\n", "b": "b\n" }), t = await turn(r, () => { r.put("a", "A\n"); r.put("b", "B\n"); }), p = await plan(r, t.id);
  // Killed right after its first file.
  const kill = load('import fs from "node:fs"; const { renameSync } = fs; fs.renameSync = (a, b) => { renameSync(a, b); if (/\\/back\\/[^/]+\\/old\\//.test(b)) process.kill(process.pid, "SIGKILL"); };');
  await tell("back", { root: r.root, id: t.id, agents: [], sure: p.sure }, { load: [kill] });
  const bin = path.join(tmp, "no-tree"), real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfor a; do [ "$a" = write-tree ] && { echo 'fatal: No space left on device' >&2; exit 128; }; done\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const [top] = await kept(r, { more: { PATH: `${bin}:${env.PATH}` } });
  assert.match(top.stuck, /中途停下了，不知道做了哪些：磁盘满了$/);
  assert.match((await tell("plan", { root: r.root, id: t.id, agents: [] }, { more: { PATH: `${bin}:${env.PATH}` } })).error, /中途停下了/);
  assert.ok((await kept(r)).every((t) => !t.stuck));
  assert.deepEqual([r.text("a"), r.text("b")], ["A\n", "B\n"]);
});

test("TS31: what a dropped turn held goes from the disk an hour later, also when nobody works there any more", posix, async () => {
  const r = repo({ "a": "a\n" }), holds = () => { for (const two of fs.readdirSync(path.join(r.store(), "objects")).filter((n) => n.length === 2)) for (const name of fs.readdirSync(path.join(r.store(), "objects", two))) if (run(r.root, [`--git-dir=${r.store()}`, "cat-file", "-p", two + name]).includes("SECRET")) return true; return false; };
  await turn(r, () => r.put(".env", "SECRET=1\n"));
  r.put(".env", "KEY=2\n");
  // A turn six days later, and what the watcher asks from then on, each time when it was told to.
  const start = Date.now();
  let at = 6 * DAY;
  let { next } = await turn(r, () => r.put("a", "b\n"), { load: [ahead(at)] });
  const asked = [];
  while (holds()) { at = next - start; asked.push(at / DAY); assert.ok(asked.length < 6 && at < 9 * DAY, `${asked}`); ({ next } = await ask("trim", { root: r.root }, { load: [ahead(at + 1000)] })); }
  assert.ok(asked.at(-1) <= 8 + 2 / 24, `${asked}`);
  assert.equal((await kept(r, { load: [ahead(at)] })).length, 1, "the later turn is still there");
});

test("TS32: a clock that jumps drops no record, and the list goes on saying what is so", posix, async () => {
  const says = async (r) => (await kept(r)).map((t) => [t.kind, t.undone]);
  // Eight days ahead for one turn, and for hours of cleaning.
  const r = repo({ "a": "a\n" }), t = await turn(r, () => r.put("a", "PRECIOUS\n")), b = await takeBack(r, t.id), o = { load: [ahead(8 * DAY)] };
  await turn(r, () => r.put("z", "z\n"), o); await ask("trim", { root: r.root }, { load: [ahead(8 * DAY + 20 * 3600000)] });
  assert.deepEqual(await says(r), [["turn", false], ["back", false], ["turn", true]]);
  await takeBack(r, b.id);
  assert.equal(r.text("a"), "PRECIOUS\n");
  // An hour back between a taking back and its undo.
  const h = repo({ "a": "a\n" }), hour = { load: [ahead(3600000)] }, u = await turn(h, () => h.put("a", "b\n"), hour), c = await takeBack(h, u.id, hour);
  await takeBack(h, c.id);
  assert.deepEqual(await says(h), [["back", false], ["back", true], ["turn", false]]);
  await takeBack(h, u.id);
  assert.deepEqual((await says(h)).map(([, undone]) => undone), [false, false, true, true]);
  // An hour back while a turn whose end nobody saw was open.
  const n = repo({ "a": "a\n" }); await begin(n, hour); n.put("a", "between\n");
  assert.equal((await turn(n, () => n.put("b", "b\n"))).files, 1);
  // Fifty turns from the time when it was ahead: a taking back now is the newest all the same.
  const f = repo({ "a": "a\n" }), first = await turn(f, () => f.put("a", "b\n"), hour), git = (...a) => run(f.root, [`--git-dir=${f.store()}`, ...a]), oid = git("rev-parse", `refs/turns/${first.id}`);
  for (let i = 1; i <= 48; i++) git("update-ref", `refs/turns/${Number(first.id.slice(0, 13)) + i}-t7`, oid);
  const d = await takeBack(f, first.id); await turn(f, () => f.put("z", "z\n"));
  assert.ok((await kept(f)).some((t) => t.id === d.id));
});

test("TS33: a file that the turn renamed is under one of its names at any time, and the page says what was not done", posix, async () => {
  const r = repo({ "a/x.txt": lines(), "k": "k\n" }), t = await turn(r, () => { r.put("b/y", "y\n"); fs.renameSync(r.at("a/x.txt"), r.at("b/x.txt")); r.put("a/new", "n\n"); r.put("k", "turn\n"); });
  fs.chmodSync(r.at("a"), 0o500);
  const b = await press(r, t.id);
  fs.chmodSync(r.at("a"), 0o755);
  assert.equal(r.text("b/x.txt"), lines());
  assert.deepEqual(b.left.map((l) => [l.path, l.why]).sort(), [["a/new", "要找回的文件还没有都找回，先留着"], ["a/x.txt", "没有权限"], ["b/x.txt", "要找回的文件还没有都找回，先留着"], ["b/y", "要找回的文件还没有都找回，先留着"]]);
  await press(r, t.id);
  assert.deepEqual([r.text("a/x.txt"), r.text("b/x.txt"), r.text("k")], [lines(), null, "k\n"]);
});

test("TS33b: a Git that wrote the record and then ran out of time: the taking back is done, or nothing is listed", posix, async () => {
  // The first `update-ref` does its work, or not, and then hangs until it is killed. With AGAIN every later one hangs too.
  const hang = load('import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module"; const { spawn, spawnSync } = cp; let n = 0; cp.spawn = (cmd, args, o) => { if (!args.includes("update-ref") || (n++ && !process.env.AGAIN)) return spawn(cmd, args, o); if (process.env.WROTE && n === 1) spawnSync(cmd, args, o); return spawn("sleep", ["20"], { ...o, timeout: 50 }); }; syncBuiltinESMExports();');
  for (const [more, wrote] of [[{ WROTE: "1" }, true], [{ WROTE: "1", AGAIN: "1" }, true], [{}, false], [{ AGAIN: "1" }, false]]) {
    const r = repo({ "a": "a\n" }), t = await turn(r, () => r.put("a", "b\n")), p = await plan(r, t.id), b = await tell("back", { root: r.root, id: t.id, agents: [], sure: p.sure }, { load: [hang], more });
    if (!wrote) assert.match(b.error, /没有改动任何文件/);
    assert.deepEqual([(await kept(r)).map((t) => [t.kind, t.files]), r.text("a")], wrote ? [[["back", 1], ["turn", 1]], "a\n"] : [[["turn", 1]], "b\n"], JSON.stringify([more, b]));
  }
});

test("TS33c: a file, a link or a mode that two kills left in two places is not doubled, and not told as done", posix, async () => {
  // Killed before the new one is put in its place, and again when the old one is back there and still in the store.
  const kill = load('import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; const { linkSync, symlinkSync, rmSync } = fs, die = () => process.kill(process.pid, "SIGKILL"), into = (at) => Buffer.isBuffer(at) && !process.env.AGAIN && die(); fs.linkSync = (a, b) => { into(b); linkSync(a, b); }; fs.symlinkSync = (a, b) => { into(b); symlinkSync(a, b); }; fs.rmSync = (at, o) => { if (process.env.AGAIN && /\\/old\\/[0-9a-f]{40}$/.test(String(at))) die(); rmSync(at, o); }; syncBuiltinESMExports();');
  for (const [make, is] of [[(r, text) => r.put("x", text), (r) => r.text("x")], [(r, text) => { fs.rmSync(r.at("x"), { force: true }); fs.symlinkSync(text, r.at("x")); }, (r) => fs.readlinkSync(r.at("x"))],
    [(r, text) => { if (text === "one") r.put("x", "x\n"); fs.chmodSync(r.at("x"), text === "one" ? 0o644 : 0o755); }, (r) => (fs.statSync(r.at("x")).mode & 0o100 ? "two" : "one")]]) {
    const r = repo({ "k": "k\n" }); make(r, "one"); r.git("add", "-A"); r.git("commit", "-qm", "x");
    const t = await turn(r, () => make(r, "two")), p = await plan(r, t.id);
    assert.match((await tell("back", { root: r.root, id: t.id, agents: [], sure: p.sure }, { load: [kill] })).error, /^$/);
    assert.match((await tell("list", { cwd: r.root }, { load: [kill], more: { AGAIN: "1" } })).error, /^$/);
    assert.deepEqual([(await kept(r)).map((x) => x.kind), fs.readdirSync(r.root).sort(), is(r)], [["turn"], [".git", "k", "x"], "two"]);
  }
});

test("TS34: all but the start of a turn has three minutes: only for that an agent waits", posix, async () => {
  // Every Git takes EACH milliseconds, by the clock.
  const slow = load('import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module"; const { spawn } = cp, now = Date.now; let more = 0; Date.now = () => now() + more; cp.spawn = (...a) => { more += Number(process.env.EACH); return spawn(...a); }; syncBuiltinESMExports();');
  const r = repo({ "a": "a\n" }), late = await tell("start", { cwd: r.root, terminal: "t7", agent: "x", title: "" }, { load: [slow], more: { EACH: "2000" } });
  assert.deepEqual([late.slow, late.error], [true, "这个文件夹太大，扫描超时"]);
  const id = await begin(r); r.put("a", "b\n");
  assert.equal((await finish(r, id, { load: [slow], more: { EACH: "7000" } })).files, 1);
  await takeBack(r, id, { load: [slow], more: { EACH: "3000" } });
  assert.equal(r.text("a"), "a\n");
  assert.doesNotMatch(run(r.root, [`--git-dir=${r.store()}`, "for-each-ref", "--format=%(contents)", "refs/turns"]), /"begun"/, "the record was finished too");
});

test("TS35: Finder tags stay on files with long paths, many of them in one turn, also with a large environment", { ...mac, timeout: 120000 }, async () => {
  const dir = Array.from({ length: 4 }, (_, i) => `${i}`.repeat(200)).join("/"), names = Array.from({ length: 1100 }, (_, i) => `${dir}/${i}.txt`), r = repo(Object.fromEntries(names.map((n) => [n, "a\n"])));
  const tagged = names[700], t = await turn(r, () => { for (const n of names) r.put(n, "turn\n"); execFileSync("/usr/bin/xattr", ["-w", "com.apple.metadata:_kMDItemUserTags", "red", r.at(tagged)]); });
  await takeBack(r, t.id, { more: { PAD: "x".repeat(250000) } }); // a command line and the environment share a million bytes
  assert.deepEqual([r.text(tagged), execFileSync("/usr/bin/xattr", ["-p", "com.apple.metadata:_kMDItemUserTags", r.at(tagged)], { encoding: "utf8" }).trim()], ["a\n", "red"]);
});

test("TS36: a folder that the turn made into a link comes back, whatever lies where the link leads. What the person put there since is left alone, and named", posix, async () => {
  const out = path.join(tmp, "elsewhere"), made = (r) => { fs.renameSync(r.at("d"), path.join(tmp, `away-${path.basename(r.root)}`)); fs.symlinkSync(out, r.at("d")); };
  fs.mkdirSync(out); fs.writeFileSync(path.join(out, "x"), "theirs\n");
  const r = repo({ "d/x": "x\n", "k": "k\n" }), was = files(r), t = await turn(r, () => made(r)), after = files(r), b = await takeBack(r, t.id);
  assert.deepEqual(files(r), was);
  await takeBack(r, b.id);
  assert.deepEqual(files(r), after);
  const o = repo({ "d/x": "x\n" }), u = await turn(o, () => o.put("d/x", "agent\n"));
  made(o);
  const p = await plan(o, u.id);
  assert.deepEqual([p.stop, p.blocked], [true, [{ path: "d/x", why: "它所在的文件夹现在是链接或文件" }]]);
  assert.equal(fs.readFileSync(path.join(out, "x"), "utf8"), "theirs\n");
  const f = repo({ "f": "f\n", "g": "g\n", ".gitignore": "*.log\n" }), v = await turn(f, () => { for (const name of ["f", "g"]) { fs.rmSync(f.at(name)); f.put(`${name}/in`, "in\n"); } });
  f.put("f/mine", "mine\n"); f.put("g/mine.log", "mine\n");
  assert.deepEqual((await plan(f, v.id)).blocked, ["f", "g"].map((name) => ({ path: name, why: "那里现在是文件夹，里面有别的文件" })));
});

test("TS37: a computer that slept in the middle of a taking back, and wakes when another one has gone on, takes nothing with it", { ...posix, timeout: 300000 }, async () => {
  // It stops right before or after its N-th file is taken away or put in its place. When it wakes, five minutes have gone.
  const sleep = load('import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; const { writeFileSync } = fs; let n = 0; const stop = () => { if (++n !== Number(process.env.AT)) return; writeFileSync(process.env.FLAG, ""); process.kill(process.pid, "SIGSTOP"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30); const now = Date.now; Date.now = () => now() + 300000; }; for (const f of ["renameSync", "linkSync"]) { const real = fs[f]; fs[f] = (a, b) => { const ours = Buffer.isBuffer(a) || Buffer.isBuffer(b); if (ours) stop(); const is = real(a, b); if (ours) stop(); return is; }; } syncBuiltinESMExports();');
  let at = 0, done = false;
  while (!done) {
    const r = repo({ "a": "a\n", "b": "b\n", "gone": "g\n" }), t = await turn(r, () => { r.put("a", "MY-A\n"); r.put("b", "MY-B\n"); r.put("new", "MY-NEW\n"); fs.rmSync(r.at("gone")); });
    const p = await plan(r, t.id), flag = path.join(tmp, `slept-${++at}`), lock = path.join(r.store(), "busy");
    let child;
    const first = tell("back", { root: r.root, id: t.id, agents: [], sure: p.sure }, { load: [sleep], more: { AT: String(at), FLAG: flag }, child: (c) => { child = c; } }).then((d) => { done = !fs.existsSync(flag); return d; });
    while (!done && !fs.existsSync(flag)) await new Promise((go) => setTimeout(go, 5));
    if (done) break;
    fs.utimesSync(lock, Date.now() / 1000 - 300, Date.now() / 1000 - 300);
    await ask("list", { cwd: r.root }, { load: [computer("other")] });
    child.kill("SIGCONT");
    await first;
    const rows = await offered(r), there = Object.keys(files(r)).map(r.text).join("");
    const has = (text) => there.includes(text) || rows.some((row) => { try { return run(r.root, [`--git-dir=${r.store()}`, "grep", "-h", text, row.start]); } catch { return false; } });
    assert.deepEqual(["MY-A", "MY-B", "MY-NEW"].filter((text) => !has(text)), [], `step ${at}`);
  }
  assert.ok(at > 10, `it slept at ${at - 1} steps`);
});

// Killed right after the N-th file was taken away.
const killAfter = load('import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; const { renameSync } = fs; let n = 0; fs.renameSync = (a, b) => { renameSync(a, b); if (/\\/back\\/[^/]+\\/old\\//.test(b) && ++n === Number(process.env.AT)) process.kill(process.pid, "SIGKILL"); }; syncBuiltinESMExports();');
const killed = async (r, id, at) => { const p = await plan(r, id); assert.match((await tell("back", { root: r.root, id, agents: [], sure: p.sure }, { load: [killAfter], more: { AT: String(at) } })).error, /^$/); };

test("TS38: the cleaning that nobody sees puts a file back that a killed taking back holds, and never deletes it", posix, async () => {
  const r = repo({ "a": "a\n", "novel.txt": "one\n" }), t = await turn(r, () => r.put("novel.txt", "one\nMY EVENING\n"));
  await killed(r, t.id, 1);
  assert.equal(r.text("novel.txt"), null);
  for (const ms of [7 * DAY + 60000, 8 * DAY + 120000]) await ask("trim", { root: r.root, store: r.store(), base: r.root }, { load: [ahead(ms)] });
  assert.equal(r.text("novel.txt"), "one\nMY EVENING\n");
});

test("TS39: a file that Git cannot read does not keep the others from coming back after a kill, nor stop the next taking back", posix, async () => {
  const wide = (text) => Buffer.from(`\ufeff${text}`, "utf16le"), r = repo({ ".gitattributes": "*.txt working-tree-encoding=UTF-16LE-BOM text\n", "z": "z\n" });
  fs.writeFileSync(r.at("a.txt"), wide("one\n")); r.git("add", "-A"); r.git("commit", "-qm", "x");
  const t = await turn(r, () => { fs.writeFileSync(r.at("a.txt"), wide("one\nagent\n")); r.put("z", "MINE\n"); }), open = fs.openSync(r.at("a.txt"), "a");
  await killed(r, t.id, 2);
  fs.writeSync(open, Buffer.from([0x41])); fs.closeSync(open); // half a letter
  const rows = await kept(r);
  assert.deepEqual([r.text("z"), rows.map((x) => x.stuck ?? null), rows[0].late], ["MINE\n", [null, null], true]);
  await takeBack(r, t.id);
  assert.equal(r.text("z"), "z\n");
});
