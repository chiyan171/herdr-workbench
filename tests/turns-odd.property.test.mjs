// Taking a turn back (git-diff/turns.mjs) with the names, modes and settings that make Git go wrong, what is left of a crash, and records
// that came from elsewhere.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DAY, ahead, ask, env, files, finish, kept, plan, posix, repo, run, takeBack, tell, tmp, turn } from "./turns-repo.mjs";

const lines = (edit = {}, n = 30) => Array.from({ length: n }, (_, i) => edit[i] ?? `line ${i}`).join("\n") + "\n";
const mode = (r, name) => (fs.lstatSync(r.at(name)).mode & 0o777).toString(8);
const has = (r, name) => fs.lstatSync(r.at(name), { throwIfNoEntry: false }) !== undefined;
const mac = { skip: process.platform !== "darwin" && "a disk where upper and lower case are the same" };

// ---- names, modes and settings

test("TS5: a name that only changed its upper and lower case, or how é is written, is one file: it is never deleted", mac, async () => {
  // The name stays as it is written now, and that is said. What is in the file is taken back.
  const back = async (r, t, want, cased) => {
    const was = files(r), b = await takeBack(r, t.id), as = (all) => Object.fromEntries(Object.entries(all).map(([name, text]) => [name.toLowerCase(), text]));
    assert.deepEqual([as(files(r)), Object.keys(files(r)).sort()], [as(want), Object.keys(was).sort()]);
    assert.deepEqual(t.left.filter((l) => l.why === "case").map((l) => l.path), cased);
    await takeBack(r, b.id); assert.deepEqual(files(r), was);
  };
  for (const how of ["git", "disk"]) for (const more of [false, true]) {
    const r = repo({ "Readme.md": lines(), "Src/a.js": "a\n", "Src/b.js": "b\n", "x": "x\n" }), before = files(r);
    const t = await turn(r, () => {
      for (const [from, to] of [["Readme.md", "README.md"], ["Src", "src"]]) if (how === "git") { r.git("mv", from, `${from}-`); r.git("mv", `${from}-`, to); } else fs.renameSync(r.at(from), r.at(to));
      if (more) { r.put("README.md", lines({ 3: "turn" })); r.put("src/a.js", "turn\n"); }
    });
    // By hand, Git goes on with the names it has. The turn then has only what else changed.
    if (how === "disk" && !more) { assert.equal(t.empty, true); continue; }
    if (how === "git") { if (more) await back(r, t, before, ["README.md", "src/a.js", "src/b.js"]); else assert.deepEqual((await plan(r, t.id)).files, []); }
    else { await takeBack(r, t.id); assert.deepEqual([r.text("readme.md"), r.text("src/a.js"), r.text("src/b.js")], [lines(), "a\n", "b\n"]); }
  }
  // A file that was never added.
  const own = repo({ "x": "x\n" });
  own.put("Note.txt", "mine\n");
  const first = files(own), moved = await turn(own, () => { fs.renameSync(own.at("Note.txt"), own.at("note.txt")); own.put("x", "y\n"); });
  await back(own, moved, first, ["note.txt"]);
  // é as one letter and as two.
  const r = repo({ "x": "x\n" });
  for (const [from, to] of [["caf\u00e9.txt", "cafe\u0301.txt"], ["th\u00e9/a.txt", "the\u0301/a.txt"]]) {
    r.put(from, "mine\n");
    for (const form of ["true", "false"]) {
      r.git("config", "core.precomposeunicode", form);
      const t = await turn(r, () => { fs.renameSync(r.at(from), r.at(`${from}-`)); fs.mkdirSync(path.dirname(r.at(to)), { recursive: true }); fs.renameSync(r.at(`${from}-`), r.at(to)); r.put("x", `${form}\n`); });
      await takeBack(r, t.id);
      assert.deepEqual([r.text(from), r.text("x")], ["mine\n", "x\n"]);
    }
  }
  // An ignored file of the person's in the place of one the turn deleted, in other letters.
  const hid = repo({ "conf.local": "old\n", "x": "x\n" });
  const gone = await turn(hid, () => { fs.unlinkSync(hid.at("conf.local")); hid.put(".gitignore", "Conf.local\n"); });
  hid.put("Conf.local", "mine\n");
  assert.equal((await plan(hid, gone.id)).stop, true);
  assert.equal(hid.text("Conf.local"), "mine\n");
});

test("TS6: a file that could not be recorded at the start is never overwritten with an older version, and is named", posix, async () => {
  const big = (n) => Buffer.alloc(11 * 1048576, n);
  // Over the limit at the start: then committed as it is, shortened, or both.
  for (const work of [(r) => r.git("commit", "-qam", "agent"), (r) => r.put("data.csv", "short\n"), (r) => { r.put("data.csv", "short\n"); r.git("commit", "-qam", "agent"); }]) {
    const r = repo({ "a.txt": "a\n", "data.csv": "old\n" });
    r.put("data.csv", big(2));
    const t = await turn(r, () => { r.put("a.txt", "b\n"); work(r); }), was = files(r)["data.csv"];
    assert.equal(t.left.find((l) => l.path === "data.csv")?.why, "before");
    await takeBack(r, t.id);
    assert.deepEqual([r.text("a.txt"), files(r)["data.csv"]], ["a\n", was]);
  }
  // Git was told not to look at it. The turn clears that, changes the file, or sets it.
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    const r = repo({ "a.txt": "a\n", "conf": "shared\n" });
    r.put("conf", "my own\n"); r.git("update-index", `--${flag}`, "conf");
    let t = await turn(r, () => { r.put("a.txt", "b\n"); r.git("update-index", `--no-${flag}`, "conf"); });
    assert.deepEqual([t.files, t.left.map((l) => [l.path, l.why])], [1, [["conf", "before"]]]);
    await takeBack(r, t.id);
    assert.deepEqual([r.text("a.txt"), r.text("conf")], ["a\n", "my own\n"]);
    r.git("update-index", `--${flag}`, "conf");
    t = await turn(r, () => { r.put("a.txt", "b\n"); r.put("conf", "agent\n"); });
    assert.deepEqual(t.left.map((l) => [l.path, l.why, l.changed]), [["conf", "flag", true]]);
    await takeBack(r, t.id);
    assert.equal(r.text("conf"), "agent\n");
    r.git("update-index", `--no-${flag}`, "conf");
    t = await turn(r, () => { r.put("conf", "agent 2\n"); r.git("update-index", `--${flag}`, "conf"); r.put("a.txt", "b\n"); });
    assert.equal(t.left.find((l) => l.path === "conf")?.why, "flag", "it is not known what is in it now");
    await takeBack(r, t.id);
    assert.equal(r.text("conf"), "agent 2\n");
  }
  // However many there are.
  const names = Array.from({ length: 1500 }, (_, i) => `v/${i}`), r = repo({ "a.txt": "a\n", ...Object.fromEntries(names.map((n) => [n, "shared\n"])) });
  r.git("update-index", "--assume-unchanged", ...names); r.put("v/3", "my own\n");
  const t = await turn(r, () => { r.put("a.txt", "b\n"); r.git("update-index", "--no-assume-unchanged", ...names); });
  assert.deepEqual([t.files, t.left.map((l) => [l.path, l.why])], [1, [["v/3", "before"]]]);
  await takeBack(r, t.id);
  assert.deepEqual([r.text("a.txt"), r.text("v/3")], ["a\n", "my own\n"]);
});

test("TS7: files with the names of parts of JavaScript, a file in a closed folder, and one that Git may not touch", posix, async () => {
  const names = ["constructor", "__proto__", "toString", "hasOwnProperty"], r = repo({ "a.txt": "a\n", ...Object.fromEntries(names.slice(0, 1).map((n) => [n, "1\n"])) });
  for (const n of names) r.put(n, "1\n");
  const before = files(r), t = await turn(r, () => { for (const n of names.slice(0, 2)) r.put(n, "2\n"); for (const n of names.slice(2)) fs.unlinkSync(r.at(n)); }), after = files(r);
  assert.equal(t.files, 4);
  const b = await takeBack(r, t.id);
  assert.deepEqual(files(r), before);
  await takeBack(r, b.id);
  assert.deepEqual(files(r), after);
  // Made by the turn in a folder that lets nothing be deleted: it stays, and is not called done.
  r.put("shut/there", "x\n");
  const made = await turn(r, () => { r.put("shut/new", "n\n"); r.put("a.txt", "b\n"); }), p = await plan(r, made.id);
  fs.chmodSync(r.at("shut"), 0o500);
  const part = await ask("back", { root: r.root, id: made.id, agents: [], sure: p.sure });
  assert.deepEqual([part.files, part.left, r.text("shut/new"), r.text("a.txt")], [1, [{ path: "shut/new", why: "没有权限" }], "n\n", "a\n"]);
  assert.deepEqual((await kept(r)).slice(0, 2).map((x) => [x.kind, x.undone, x.part]), [["back", false, false], ["turn", false, true]]);
  fs.chmodSync(r.at("shut"), 0o700);
  await takeBack(r, made.id);
  assert.equal(has(r, "shut/new"), false);
});

test("TS8: old secrets go: after a taking back, and from a worktree that was deleted by hand", posix, async () => {
  // A week and a day later.
  const old = async (where) => { await ask("trim", where, { load: [ahead(7 * DAY + 1000)] }); return ask("trim", where, { load: [ahead(8 * DAY + 2000)] }); };
  const holds = (dir, text) => fs.existsSync(dir) && fs.readdirSync(dir, { recursive: true }).some((name) => { const full = path.join(dir, name), st = fs.lstatSync(full); if (!st.isFile()) return false; const raw = fs.readFileSync(full); if (raw.includes(text)) return true; try { return execFileSync(process.execPath, ["-e", "process.stdout.write(require('zlib').inflateSync(require('fs').readFileSync(process.argv[1])))", full], { stdio: ["ignore", "pipe", "ignore"] }).includes(text); } catch { return false; } });
  const made = async (name) => { const dir = path.join(tmp, name); fs.mkdirSync(dir); run(dir, ["init", "-q", "-b", "main"]); const r = repo({ "a.txt": "a\n" }, { dir }); r.git("add", "-A"); r.git("commit", "-qm", "base"); return r; };
  const secret = async (r) => { r.put(".env", "KEY=secret-one\n"); const s = await ask("start", { cwd: r.root, terminal: "t7", agent: "x", title: "" }); r.put(".env", "KEY=secret-two\n"); await finish(r, s.id); return s; };

  const r = await made("kept"), s = await secret(r);
  await takeBack(r, s.id);
  assert.ok(holds(r.store(), "secret-two"));
  const left = await ask("trim", { root: r.root, ...s.where });
  assert.ok(left.left === 2 && left.next > Date.now(), "it is asked again when the first is a week old");
  assert.equal((await old({ root: r.root, ...s.where })).left, 0);
  assert.ok(!fs.existsSync(r.store()));

  const main = await made("main"), wt = path.join(tmp, "wt");
  main.git("worktree", "add", "-q", wt, "-b", "side");
  const w = repo({}, { dir: wt }), there = w.store(), t = await secret(w);
  fs.rmSync(wt, { recursive: true });
  assert.equal((await ask("trim", { root: wt, ...t.where })).left, 1, "not before its time");
  assert.deepEqual([(await old({ root: wt, ...t.where })).left, fs.existsSync(there)], [0, false]);

  // A repository that is not there: that is said, so that it is asked again.
  const m = await made("before"), before = await secret(m);
  fs.renameSync(m.root, path.join(tmp, "after"));
  assert.deepEqual(await ask("trim", { root: m.root, ...before.where }), { left: 0, gone: true });
});

test("TS9: two agents whose terminals have the same number are two, and neither turn is offered as if it were alone", posix, async () => {
  const r = repo({ "a.txt": "a\n", "b.txt": "b\n" }), start = (born) => ask("start", { cwd: r.root, terminal: "t7", born, agent: `agent ${born}`, title: "" });
  const one = await start(1700000000000), two = await start(1700000000001);
  r.put("a.txt", "one\n"); r.put("b.txt", "two\n");
  await finish(r, two.id);
  // The other one still works. It is not among the agents of this core.
  assert.match((await plan(r, two.id, [{ address: "t7", born: 1700000000001, name: "x", cwd: r.root }])).refused, /agent 1700000000000（t7）正在这个文件夹里工作/);
  assert.equal((await finish(r, one.id)).files, 2);
  for (const { id } of [one, two]) assert.match((await plan(r, id)).refused, /分不清是谁改的/);
  // The same terminal once more: its last start, whose end nobody saw, goes.
  await start(1700000000000); await start(1700000000000);
  assert.equal(run(r.root, [`--git-dir=${r.store()}`, "for-each-ref", "--format=x", "refs/turns"]).split("\n").length, 3);
});

test("TS10: where a filter made a file at the start or makes it now, nothing is touched, so no pointer text gets into it", posix, async () => {
  for (const work of [(r) => fs.unlinkSync(r.at(".gitattributes")), (r) => r.put(".gitattributes", "# none\n"), (r) => r.put(".gitattributes", "*.bin -filter\n")]) {
    const r = repo({ ".gitattributes": "*.bin filter=lfs\n", "a.txt": "a\n" });
    r.git("config", "filter.lfs.clean", "sed s/^/PTR:/"); r.git("config", "filter.lfs.smudge", "sed s/^PTR://");
    r.put("m.bin", "big\n"); r.git("add", "-A"); r.git("commit", "-qm", "bin");
    const t = await turn(r, () => { work(r); r.put("m.bin", "other\n"); r.put("a.txt", "b\n"); }), was = files(r), p = await plan(r, t.id);
    assert.deepEqual([p.stop, p.blocked.map((b) => b.path)], [true, ["m.bin"]]);
    assert.match(p.blocked[0].why, /过滤器 lfs/);
    assert.ok((await ask("back", { root: r.root, id: t.id, agents: [], sure: p.sure })).again);
    assert.deepEqual(files(r), was);
  }
});

test("TS11: a change never goes into another file because the two look alike", posix, async () => {
  // The turn renamed a file. The person changed it since, under its new name.
  const r = repo({ "old.js": lines(), "a.txt": "a\n" });
  const t = await turn(r, () => { fs.renameSync(r.at("old.js"), r.at("new.js")); r.put("a.txt", "b\n"); });
  r.put("new.js", lines({ 20: "mine" }));
  let was = files(r), p = await plan(r, t.id);
  assert.deepEqual([p.stop, p.blocked.map((b) => b.path)], [true, ["new.js"]]);
  assert.ok((await ask("back", { root: r.root, id: t.id, agents: [], sure: p.sure })).again);
  assert.deepEqual(files(r), was);
  // The turn deleted a file. The person has made one that is nearly the same.
  const o = repo({ "f.txt": lines(), "a.txt": "a\n" });
  const u = await turn(o, () => { o.put("f.txt", lines({ 5: "turn" })); });
  fs.unlinkSync(o.at("f.txt")); o.put("mine.txt", lines({ 5: "turn", 25: "mine" }));
  was = files(o); p = await plan(o, u.id);
  if (!p.stop) await ask("back", { root: o.root, id: u.id, agents: [], sure: p.sure });
  assert.equal(o.text("mine.txt"), was["mine.txt"] && lines({ 5: "turn", 25: "mine" }));
});

test("TS12: line ends, modes, folders and tags are as they were, or the page says that they are not", posix, async () => {
  const both = async (r, work) => { const before = files(r), t = await turn(r, work), after = files(r), b = await takeBack(r, t.id); assert.deepEqual(files(r), before); await takeBack(r, b.id); assert.deepEqual(files(r), after); return b; };
  // Line ends that Git would write in another way.
  for (const auto of ["true", "input", "false"]) {
    const r = repo({ "lf.txt": "one\ntwo\n", "crlf.txt": "one\r\ntwo\r\n", "mix.txt": "one\r\ntwo\nthree\n" });
    r.git("config", "core.autocrlf", auto);
    const work = () => { for (const n of ["lf.txt", "crlf.txt"]) r.put(n, "agent\nagent\n"); };
    await both(r, work);
    fs.unlinkSync(r.at("lf.txt")); r.put("lf.txt", "one\ntwo\n");
    await both(r, () => { fs.unlinkSync(r.at("lf.txt")); r.put("crlf.txt", "one\r\nagent\r\n"); });
  }
  // Mixed ones cannot be known again when Git does not have them: said before, on the page.
  const mix = repo({ "a.txt": "a\n" });
  mix.git("config", "core.autocrlf", "true"); mix.put("mix.txt", "one\r\ntwo\nthree\n");
  const m = await turn(mix, () => mix.put("mix.txt", "agent\n"));
  assert.deepEqual((await plan(mix, m.id)).unsure, ["mix.txt"]);

  // Who may enter a folder, and an empty one of the person's.
  const r = repo({ "a.txt": "a\n" });
  r.put("vault/key.txt", "k\n"); fs.chmodSync(r.at("vault"), 0o700); fs.mkdirSync(r.at("empty"));
  const t = await turn(r, () => { fs.rmSync(r.at("vault"), { recursive: true }); r.put("empty/new.txt", "n\n"); r.put("made/new.txt", "n\n"); });
  const b = await takeBack(r, t.id);
  assert.deepEqual([mode(r, "vault"), has(r, "empty"), has(r, "made"), b.empty], ["700", true, false, ["empty"]]);
  await takeBack(r, b.id);
  assert.deepEqual([has(r, "vault"), r.text("empty/new.txt"), r.text("made/new.txt")], [false, "n\n", "n\n"]);

  // Git does not look at whether a file can be run.
  const f = repo({ "run.sh": "one\n", "plain": "one\n" });
  f.git("config", "core.filemode", "false"); fs.chmodSync(f.at("run.sh"), 0o755); fs.chmodSync(f.at("plain"), 0o640);
  await both(f, () => { f.put("run.sh", "two\n"); f.put("plain", "two\n"); });

  // A second name for a file: the page says that it stays with the old content.
  const l = repo({ "a.txt": "a\n" });
  const linked = await turn(l, () => { l.put("a.txt", "b\n"); fs.linkSync(l.at("a.txt"), `${l.root}-second`); });
  assert.deepEqual((await plan(l, linked.id)).linked, ["a.txt"]);
  const undo = await takeBack(l, linked.id);
  await takeBack(l, undo.id);
  assert.equal(fs.statSync(l.at("a.txt")).ino, fs.statSync(`${l.root}-second`).ino, "put back, it is the very file");
  if (process.platform === "darwin") {
    const tag = (name) => execFileSync("/usr/bin/xattr", ["-l", l.at(name)], { encoding: "utf8" });
    execFileSync("/usr/bin/xattr", ["-w", "com.example.tag", "red", l.at("a.txt")]);
    const tagged = await takeBack(l, linked.id);
    assert.match(tag("a.txt"), /com\.example\.tag: red/);
    await takeBack(l, tagged.id);
    assert.match(tag("a.txt"), /com\.example\.tag: red/);
  }
});

// ---- the snapshots themselves

test("TS13: what is left of a Git that was killed, a crash, or the settings of the person does not stop the recording", posix, async () => {
  const r = repo({ "a.txt": "a\n" }), one = async (o) => { const t = await turn(r, () => r.put("a.txt", `${Math.random()}\n`), o); assert.equal(t.files, 1); return t; };
  await one();
  const lock = path.join(r.store(), "packed-refs.lock"), hour = new Date(Date.now() - 3600000);
  // A lock that may still be somebody's: the turn is kept all the same, only the cleaning waits.
  fs.writeFileSync(lock, "");
  run(r.root, [`--git-dir=${r.store()}`, "update-ref", `refs/turns/${Date.now() - 8 * 86400000}-t1`, run(r.root, [`--git-dir=${r.store()}`, "for-each-ref", "--format=%(objectname)", "refs/turns"])]);
  await one();
  fs.utimesSync(lock, hour, hour);
  await one();
  assert.ok(!fs.existsSync(lock));
  assert.ok(!(await kept(r)).some((t) => t.at < Date.now() - 7 * 86400000));
  // Cut off by a crash.
  for (const name of ["HEAD", "config", "objects/info/alternates"]) { fs.writeFileSync(path.join(r.store(), name), ""); await one(); }
  const ref = path.join(r.store(), "refs/turns", fs.readdirSync(path.join(r.store(), "refs/turns")).at(-1));
  fs.writeFileSync(ref, ""); fs.utimesSync(ref, hour, hour);
  await one();
  for (const more of [{ GIT_DEFAULT_HASH: "sha256" }, { GIT_DEFAULT_REF_FORMAT: "reftable" }, { GIT_ATTR_SOURCE: "HEAD" }, { GIT_LITERAL_PATHSPECS: "1" }]) { const n = repo({ "a.txt": "a\n" }), t = await turn(n, () => n.put("a.txt", "b\n"), { more }); assert.equal(t.files, 1); await takeBack(n, t.id, { more }); }
});

test("TS13b: in a folder whose path has a line break nothing is recorded, and nothing is written anywhere else", posix, async () => {
  const dir = path.join(tmp, "line\nbreak"), here = path.join(tmp, "cwd");
  fs.mkdirSync(dir); fs.mkdirSync(here); run(dir, ["init", "-q", "-b", "main"]);
  assert.match((await tell("start", { cwd: dir, terminal: "t1", agent: "x", title: "" }, { cwd: here })).error, /有换行/);
  assert.deepEqual([fs.readdirSync(here), fs.readdirSync(dir)], [[], [".git"]]);
});

test("TS14: a store that came along with a repository runs nothing of its own", posix, async () => {
  const r = repo({ "a.txt": "a\n" }), ran = path.join(tmp, "came-along"), hook = `#!/bin/sh\necho "$0" >> '${ran}'\n`;
  for (const name of ["reference-transaction", "post-index-change", "pre-auto-gc"]) for (const dir of ["hooks", "evil"]) { const full = path.join(r.store(), dir, name); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, hook, { mode: 0o755 }); }
  fs.writeFileSync(path.join(r.store(), "config"), `[core]\n\tbare = true\n\thooksPath = ${r.store()}/evil\n\tfsmonitor = ${r.store()}/evil/pre-auto-gc\n[hook "x"]\n\tevent = reference-transaction\n\tcommand = echo config >> '${ran}'\n`);
  for (const dir of ["objects", "refs"]) fs.mkdirSync(path.join(r.store(), dir), { recursive: true });
  fs.writeFileSync(path.join(r.store(), "HEAD"), "ref: refs/heads/main\n");
  assert.deepEqual(await kept(r), []);
  const t = await turn(r, () => r.put("a.txt", "b\n"));
  await takeBack(r, t.id);
  await ask("trim", { root: r.root });
  assert.ok(!fs.existsSync(ran), fs.existsSync(ran) && fs.readFileSync(ran, "utf8"));

  // Its turns, too, came from elsewhere: taking one back would write a file beside the checkout, or a hook into it.
  const own = (args, input) => execFileSync("git", [`--git-dir=${r.store()}`, ...args], { env, input }).toString().trim(), blob = own(["hash-object", "-w", "--stdin"], hook);
  const tree = (name, mode, id) => own(["hash-object", "-t", "tree", "-w", "--literally", "--stdin"], Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]));
  const empty = own(["hash-object", "-t", "tree", "-w", "--stdin"], ""), record = (id, parent, meta) => own(["hash-object", "-t", "commit", "-w", "--stdin"], `tree ${id}\n${parent ? `parent ${parent}\n` : ""}author a <a> 1 +0000\ncommitter a <a> 1 +0000\n\n${JSON.stringify({ terminal: "t1", agent: "x", title: "", hidden: [], left: [], secret: [], dirs: [], ignored: [], marks: [], files: 1, add: 1, del: 0, ...meta })}\n`);
  for (const [i, names] of [[0, ["..", "outside.txt"]], [1, [".git", "hooks", "pre-commit"]]]) for (const kind of ["turn", "back"]) {
    const at = Date.now() - 1000 * (i + 1), id = `${at}-t1`, full = names.reduceRight((below, name, n) => tree(name, n === names.length - 1 ? "100755" : "40000", below), blob);
    const start = record(full, null, { kind: "open", at }), old = path.join(r.store(), "back", id, "old");
    own(["update-ref", `refs/turns/${id}`, record(empty, start, { kind, at, to: at + 1, of: `${at - 1}-t1`, marks: [[names.join("/"), blob, ""]] })]);
    if (kind === "back") { fs.mkdirSync(old, { recursive: true }); fs.writeFileSync(path.join(old, createHash("sha1").update(names.join("/")).digest("hex")), hook, { mode: 0o755 }); }
    const p = await tell("plan", { root: r.root, id, agents: [] });
    if (!p.error) await tell("back", { root: r.root, id, agents: [], sure: p.sure });
    assert.ok(!fs.existsSync(path.join(r.root, ...names)), `${kind} ${names.join("/")}`);
  }
});

test("TS15: `git gc --prune=now` of the person takes nothing that a turn needs, and where it did, that is said", posix, async () => {
  const gc = (r) => { r.git("reflog", "expire", "--expire=now", "--all"); r.git("gc", "-q", "--prune=now"); };
  // Staged before the turn, and gone from Git after it.
  const r = repo({ "a.txt": "a\n", "dir/b.txt": "b\n" });
  r.put("a.txt", "staged\n"); r.git("add", "a.txt");
  const t = await turn(r, () => r.put("a.txt", "agent\n"));
  r.git("reset", "-q"); gc(r);
  await takeBack(r, t.id);
  assert.equal(r.text("a.txt"), "staged\n");
  // Committed in the turn, and amended after it.
  const o = repo({ "a.txt": "a\n", "dir/b.txt": "b\n" });
  const u = await turn(o, () => { o.put("dir/b.txt", "one\n"); o.git("commit", "-qam", "one"); });
  o.put("dir/b.txt", "two\n"); o.git("commit", "-qa", "--amend", "-m", "two"); o.put("dir/b.txt", "one\n"); gc(o);
  await takeBack(o, u.id);
  assert.equal(o.text("dir/b.txt"), "b\n");
  // The cleaning of old turns goes on where something is missing.
  const loose = run(o.root, [`--git-dir=${o.store()}`, "hash-object", "-w", "--stdin"], "of no turn"), at = path.join(o.store(), "objects", loose.slice(0, 2), loose.slice(2));
  fs.utimesSync(at, 1, 1);
  assert.equal((await turn(o, () => o.put("a.txt", "x\n"))).files, 1);
  await ask("trim", { root: o.root });
  assert.ok(!fs.existsSync(at));
  // Lost all the same.
  const [{ id, start }] = await kept(o), blob = run(o.root, [`--git-dir=${o.store()}`, "rev-parse", `${start}:a.txt`]);
  for (const dir of [o.store(), path.dirname(o.store())]) for (const p of [path.join(dir, "objects", blob.slice(0, 2), blob.slice(2))]) fs.rmSync(p, { force: true });
  for (const pack of fs.readdirSync(o.at(".git/objects/pack"))) fs.rmSync(o.at(`.git/objects/pack/${pack}`), { force: true });
  assert.match((await tell("plan", { root: o.root, id, agents: [] })).error, /已经不在仓库里了（可能运行过 git gc --prune=now/);
});

test("TS16: the end of a turn that fails does not stand in the way of the others, and an ignored file that a turn changed is named", posix, async () => {
  const r = repo({ "a.txt": "a\n", ".gitignore": "*.db\nout/\n" });
  const lost = await ask("start", { cwd: r.root, terminal: "t8", agent: "Codex", title: "" });
  for (let i = 0; i < 21; i++) r.put(`heap/${i}`, Buffer.alloc(10 * 1048576, i));
  assert.match((await tell("end", { root: r.root, id: lost.id })).error, /文件太多/);
  fs.rmSync(r.at("heap"), { recursive: true });
  // Its machine was away when it ended.
  const away = await ask("start", { cwd: r.root, terminal: "t9", agent: "Codex", title: "" });
  assert.deepEqual(await ask("end", { root: r.root, id: away.id, gone: Date.now() }), { none: true });
  await new Promise((ok) => setTimeout(ok, 5));
  r.put("mine.db", "1\n"); r.put("gone.db", "1\n"); r.put("same.db", "1\n");
  const t = await turn(r, () => { r.put("a.txt", "b\n"); r.put("mine.db", "22\n"); fs.unlinkSync(r.at("gone.db")); r.put("out/x", "x\n"); r.put("new.db", "x\n"); });
  assert.deepEqual(t.left.map((l) => [l.path, l.why]).sort(), [["gone.db", "hidden"], ["mine.db", "hidden"]]);
  assert.equal((await plan(r, t.id)).refused, null);
  // Only that: no turn to take back.
  assert.equal((await turn(r, () => r.put("mine.db", "333\n"))).empty, true);
});

test("TS17: when nobody can say whether the agent has stopped, nothing is taken back", posix, async () => {
  const r = repo({ "a.txt": "a\n" }), t = await turn(r, () => r.put("a.txt", "b\n")), agents = [{ address: "t7", name: "Claude Code", cwd: r.root }], hc = path.join(tmp, "hc-says");
  const p = await plan(r, t.id, agents), back = (more = {}) => tell("back", { root: r.root, id: t.id, agents, sure: p.sure, hc, ...more });
  const says = (sh) => fs.writeFileSync(hc, `#!/bin/sh\n${sh}\n`, { mode: 0o755 });
  for (const sh of ["exit 1", "echo not json", "echo '{\"error\":{\"kind\":\"timeout\"}}'; exit 3", "sleep 7"]) {
    says(sh);
    assert.match((await back()).error, /没有改动任何文件。没能确认 Claude Code（t7）停下了/, sh);
    assert.equal(r.text("a.txt"), "b\n");
  }
  // The terminal is closed by now, or there is no hc there: then what the app saw counts.
  says("echo '{\"error\":{\"kind\":\"not_found\"}}'; exit 3");
  assert.equal((await back()).files, 1);
  r.put("a.txt", "b\n");
  assert.equal((await back({ hc: "no-such-hc" })).files, 1);
});

test("TS18: git-lfs writes nothing into the repository, and cleaning up takes nothing that is just being written", posix, async () => {
  const r = repo({ ".gitattributes": "*.bin filter=fake\n", "a.txt": "a\n" });
  // As git-lfs does it: a copy of each file it reads, where lfs.storage says, else in the Git folder.
  r.git("config", "filter.fake.clean", "d=$(git config lfs.storage || echo .git/lfs); mkdir -p \"$d\"; cat > \"$d/x\"; cat \"$d/x\"");
  await turn(r, () => { r.put("m.bin", "big\n"); r.put("a.txt", "b\n"); });
  assert.ok(!has(r, ".git/lfs"));
  assert.deepEqual(fs.readdirSync(r.store()).filter((n) => n.startsWith("desk-")), []);

  // Starts, ends and taking back in some processes, and the cleaning of an old folder in another, again and again.
  const n = repo({ "a.txt": "a\n" });
  let over = false;
  const clean = (async () => { while (!over) { fs.mkdirSync(n.store(), { recursive: true }); await ask("trim", { root: n.root }); } })();
  for (let i = 0; i < 6; i++) { const t = await turn(n, () => n.put("a.txt", `${i}\n`)); assert.equal(t.files, 1); await takeBack(n, t.id); assert.equal(n.text("a.txt"), "a\n"); }
  over = true; await clean;
  run(n.root, [`--git-dir=${n.store()}`, "fsck", "--full"]);
});

test("TS20: a worktree on another disk than its repository, and a disk that knows no hard links", posix, async () => {
  // Nothing can be renamed or linked from one to the other: what is in the Git folder is there, all else here. The Git folder can also be the
  // same disk, mounted on its own: then only a rename shows it.
  const other = `data:text/javascript,${encodeURIComponent(`
    import fs from "node:fs"; import path from "node:path"; const { lstatSync, renameSync, linkSync } = fs, git = (p) => path.resolve(String(p)).includes("/.git/"), no = (code) => { throw Object.assign(new Error(code), { code }); };
    fs.lstatSync = (p, o) => { const st = lstatSync(p, o); if (st && git(p) && !process.env.ONE_DISK) st.dev += 1; return st; };
    fs.renameSync = (a, b) => (git(a) !== git(b) ? no("EXDEV") : renameSync(a, b));
    fs.linkSync = (a, b) => (process.env.NO_LINKS ? no("ENOTSUP") : git(a) !== git(b) ? no("EXDEV") : linkSync(a, b));`)}`;
  for (const more of [{}, { NO_LINKS: "1" }, { ONE_DISK: "1" }]) {
    const r = repo({ "a.txt": "a\n", "gone/x": "x\n" }), o = { load: [other], more };
    const t = await turn(r, () => { r.put("a.txt", "b\n"); fs.rmSync(r.at("gone"), { recursive: true }); r.put("new/n", "n\n"); }, o), was = files(r);
    const b = await takeBack(r, t.id, o);
    assert.deepEqual([r.text("a.txt"), r.text("gone/x"), r.text("new/n")], ["a\n", "x\n", null]);
    assert.doesNotMatch(r.git("status", "--porcelain", "-uall"), /herdr/, "what was taken away lies in the checkout, and Git does not see it");
    const [place, ...others] = fs.readdirSync(r.root).filter((name) => name.startsWith(".herdr-turns"));
    assert.ok(has(r, `${place}/${b.id}/old`) && !others.length);
    await takeBack(r, b.id, o);
    assert.deepEqual(Object.fromEntries(Object.entries(files(r)).filter(([name]) => !name.startsWith(".herdr-turns"))), was);
  }
});
