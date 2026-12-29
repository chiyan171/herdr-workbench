// Taking a turn back (git-diff/turns.mjs) never loses a file and says what it did: stopped at any step, with a full disk, and with the
// person saving at the same time. TURN_STEPS=all takes every step, TURN_ATTACK=300 so many random rounds.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ahead, ask, computer, DAY, env, files, kept, offered, plan, posix, press, repo, run, takeBack, tell, tmp, turn } from "./turns-repo.mjs";

const lines = (edit = {}, n = 30) => Array.from({ length: n }, (_, i) => edit[i] ?? `line ${i}`).join("\n") + "\n";
const all = process.env.TURN_STEPS === "all";

// ---- stopped, or disturbed, at any step

// Loaded before turns.mjs: counts each call that changes the disk or starts Git from the moment the record of the taking back is written, or
// AT_ONCE, and at number STEP does what DO says. `kill`: as `kill -9`. `full`: from there on there is no room. `late`: a long time has gone by.
// `hang`: from there on no Git that writes a record ends before its time is over, but the first one has done its work. Anything else is code.
const AT_STEP = `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs"; import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module";
const real = { ...fs }, now = Date.now, { STEP, DO, STEPS, FOLDER } = process.env;
let n = 0, on = Boolean(process.env.AT_ONCE), full = false, hang = 0;
const step = (name, a) => {
  if (!on) return;
  if (++n === Number(STEP)) {
    if (DO === "kill") process.kill(process.pid, "SIGKILL"); else if (DO === "full") full = true; else if (DO === "late") Date.now = () => now() + 90000; else if (DO === "hang") hang = 1;
    else new Function("fs", "root", DO)(real, FOLDER);
  }
  if (full && name === "copyFileSync") real.writeFileSync(a[1], "", { flag: "wx" }); // the disk is full after it was made
  if (full && !["renameSync", "rmSync", "rmdirSync"].includes(name)) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
};
for (const name of ["renameSync", "linkSync", "symlinkSync", "rmSync", "rmdirSync", "mkdirSync", "copyFileSync", "chmodSync", "writeFileSync"]) fs[name] = (...a) => { step(name, a); return real[name](...a); };
const { spawn, spawnSync } = cp;
cp.spawn = (cmd, args, o) => {
  const record = args.includes("update-ref") && args.some((a) => /^refs\\/turns/.test(a));
  step("git"); if (record) on = true;
  if (!hang || !record) return spawn(cmd, args, o);
  if (hang++ === 1) spawnSync(cmd, args, o);
  return spawn("sleep", ["20"], { ...o, timeout: 50 });
};
syncBuiltinESMExports();
process.on("exit", () => { if (STEPS) real.writeFileSync(STEPS, String(n)); });
`)}`;

// A turn that changes a file, a closed one, a link and a mode, one whose line ends Git would write in another way, deletes one with its folder,
// and makes one in a new folder. `undo`: it was
// taken back, and that is what is to be undone. `before` is what the files become, `after` what they are.
const scenes = [];
const scene = (undo = false) => (scenes[Number(undo)] ??= made(undo)); // each test works on copies of it
async function made(undo) {
  const r = repo({ "a.txt": lines(), "gone/x.txt": "x\n", "run.sh": "#!/bin/sh\n", "win/w.bat": "w\n", ".gitattributes": "*.bat text eol=crlf\n" });
  r.put(".env", "KEY=1\n", 0o600); fs.symlinkSync("one", r.at("link"));
  let before = files(r), { id } = await turn(r, () => {
    r.put("a.txt", lines({ 2: "turn" })); r.put(".env", "KEY=2\n"); fs.unlinkSync(r.at("link")); fs.symlinkSync("two", r.at("link")); fs.chmodSync(r.at("run.sh"), 0o755);
    fs.rmSync(r.at("gone"), { recursive: true }); r.put("new/n.txt", "n\n"); r.put("win/w.bat", "turn\n");
  });
  if (undo) { before = files(r); ({ id } = await takeBack(r, id)); }
  const p = await plan(r, id);
  assert.equal(p.files.length, 7);
  let copies = 0;
  const copy = () => { const root = `${r.root}-${++copies}`; execFileSync("cp", ["-Rp", r.root, root]); return repo({}, { dir: root }); };
  const back = (c, o = {}, load = []) => tell("back", { root: c.root, id, agents: [], sure: p.sure }, { load: [AT_STEP, ...load], more: { FOLDER: c.root, ...o } });
  const counted = copy(), log = `${r.root}.steps`;
  assert.equal((await back(counted, { STEPS: log })).files, 7);
  assert.ok(Number(fs.readFileSync(log, "utf8")) > 25);
  return { r, id, sure: p.sure, before, after: files(r), names: p.files.map((f) => f.path), copy, back, steps: Number(fs.readFileSync(log, "utf8")) };
}
const steps = (s) => Array.from({ length: s.steps }, (_, i) => i + 1);
async function lanes(list, work) {
  const left = [...list];
  await Promise.all(Array.from({ length: 8 }, async () => { while (left.length) { const x = left.shift(); await work(x).catch((e) => { e.message = `step ${JSON.stringify(x)}: ${e.message}`; throw e; }); } }));
}

// What is in `r` and what the list says must be the same thing, and both ways out must work: putting back, and going on.
async function told(s, c) {
  const [top] = await kept(c), now = files(c), done = s.names.filter((n) => now[n] !== s.after[n]); // the list first: it gives back a file that hung between
  for (const n of Object.keys({ ...now, ...s.before, ...s.after })) assert.ok(now[n] === s.after[n] || (s.names.includes(n) && now[n] === s.before[n]), `${n} is neither as before nor as after: ${now[n]}`);
  if (top.id === s.id) { assert.deepEqual([done, top.undone, top.part], [[], false, false], "nothing is listed, so nothing was done"); return null; }
  const turnOf = (await kept(c)).find((t) => t.id === s.id);
  assert.deepEqual([top.files, top.begun, turnOf.undone, turnOf.part], [done.length, false, done.length === s.names.length, done.length < s.names.length]);
  assert.deepEqual((top.partly ?? []).map((l) => l.path).sort(), s.names.filter((n) => !done.includes(n)).sort());
  return { top, now, done };
}
async function consistent(s, c) {
  const { top, now, done } = await told(s, c) ?? {};
  if (!top) return;
  if (done.length < s.names.length) {
    const on = await takeBack(c, s.id);
    assert.deepEqual(files(c), s.before, "going on with it does the rest");
    await takeBack(c, on.id);
    assert.deepEqual(files(c), now);
  }
  await takeBack(c, top.id);
  assert.deepEqual(files(c), s.after, "putting it back");
}

test("TS1: killed at any step, the list says what was done, no file is half or more open than it was, and it can be put back or gone on with", { ...posix, timeout: 900000 }, async () => {
  for (const undo of [false, true]) {
    const s = await scene(undo);
    await lanes(steps(s).filter((i) => all || i % 4 === (undo ? 1 : 3)), async (step) => {
      const c = s.copy();
      assert.ok((await s.back(c, { STEP: String(step), DO: "kill" })).error !== undefined);
      await consistent(s, c);
      fs.rmSync(c.root, { recursive: true });
    });
  }
});

test("TS1e: when Git writes a record and is cut off, at any step, or fails while a killed one is put right, the list says what was done or that nobody knows", { ...posix, timeout: 900000 }, async () => {
  const s = await scene(), bin = path.join(tmp, "one-git-fails"), real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfor a; do [ "$a" = "$NO" ] && { echo 'fatal: No space left on device' >&2; exit 128; }; done\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const work = [...steps(s).filter((i) => all || i % 10 === 6).map((i) => [i, "hang", 1]), ...steps(s).filter((i) => all || i % 6 === 2).map((i) => [i, "kill"])];
  // The first record is written before the first step that is counted.
  await lanes([[0, "hang", 1], ...work], async ([step, what]) => {
    const c = s.copy(), b = await s.back(c, { STEP: String(step || 1), DO: what, ...(step ? {} : { AT_ONCE: "1" }) });
    if (what === "hang") assert.equal(b.error, undefined, "it was done, and it says that it was not"); else {
      const no = ["write-tree", "update-index", "hash-object", "update-ref", "diff-tree"][step % 5], { turns } = await tell("list", { cwd: c.root }, { more: { PATH: `${bin}:${env.PATH}`, NO: no } }), now = files(c);
      const top = turns?.[0], done = s.names.filter((n) => now[n] !== s.after[n]).length;
      if (top?.kind === "back") assert.ok(top.stuck || (!top.begun && top.files === done), `without ${no} it says ${JSON.stringify([top.files, top.begun, top.stuck])}, and ${done} files were done`);
    }
    await told(s, c);
    fs.rmSync(c.root, { recursive: true });
  });
});

test("TS1f: when a killed one is found by the cleaning of old turns only, no file goes with it", { ...posix, timeout: 900000 }, async () => {
  const s = await scene();
  await lanes(steps(s).filter((i) => all || i % 6 === 2), async (step) => {
    const c = s.copy();
    await s.back(c, { STEP: String(step), DO: "kill" });
    for (const ms of [7 * DAY + 60000, 8 * DAY + 120000]) await ask("trim", { root: c.root, store: c.store(), base: c.root }, { load: [ahead(ms)] });
    const now = files(c);
    for (const n of s.names) assert.ok(now[n] === s.after[n] || now[n] === s.before[n], `${n} is ${now[n]}, not ${s.after[n]} or ${s.before[n]}`);
    fs.rmSync(c.root, { recursive: true });
  });
});

test("TS1g: killed after any file, with half a letter written later into one that Git has to read, all files are there and the next taking back goes on", { ...posix, timeout: 900000 }, async () => {
  const wide = (text) => Buffer.from(`\ufeff${text}`, "utf16le"), names = ["a.txt", "b", "c.txt", "d", "e.txt"], r = repo({ ".gitattributes": "*.txt working-tree-encoding=UTF-16LE-BOM text\n" });
  const put = (name, text) => fs.writeFileSync(r.at(name), name.endsWith(".txt") ? wide(text) : text), half = Buffer.from([0x41]);
  for (const name of names) put(name, "was\n");
  r.git("add", "-A"); r.git("commit", "-qm", "x");
  const { id } = await turn(r, () => names.forEach((name) => put(name, "was\nagent\n"))), { sure } = await plan(r, id);
  const kill = `data:text/javascript,${encodeURIComponent('import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; const { renameSync } = fs; let n = 0; fs.renameSync = (a, b) => { renameSync(a, b); if (/\\/back\\/[^/]+\\/old\\//.test(b) && ++n === Number(process.env.AT)) process.kill(process.pid, "SIGKILL"); }; syncBuiltinESMExports();')}`;
  await lanes([1, 2, 3, 4, 5], async (at) => {
    const root = `${r.root}-half${at}`; execFileSync("cp", ["-Rp", r.root, root]);
    const c = repo({}, { dir: root }), open = names.filter((n) => n.endsWith(".txt")).map((n) => fs.openSync(c.at(n), "a"));
    await tell("back", { root, id, agents: [], sure }, { load: [kill], more: { AT: String(at) } });
    for (const f of open) { fs.writeSync(f, half); fs.closeSync(f); }
    const rows = await kept(c);
    assert.deepEqual(rows.map((x) => x.stuck ?? null), rows.map(() => null));
    for (const name of names) { const is = fs.readFileSync(c.at(name)).toString("latin1"), can = ["was\n", "was\nagent\n"].flatMap((t) => { const b = Buffer.from(name.endsWith(".txt") ? wide(t) : t); return [b.toString("latin1"), Buffer.concat([b, half]).toString("latin1")]; }); assert.ok(can.includes(is), `${name}: ${JSON.stringify(is)}`); }
    if (names.every((n) => !n.endsWith(".txt") || !fs.readFileSync(c.at(n)).subarray(-1).equals(half))) await ask("plan", { root, id, agents: [] });
    fs.rmSync(root, { recursive: true });
  });
});

test("TS1h: killed at any step, or with a folder that is closed, each file that the turn renamed is under one of its two names", { ...posix, timeout: 900000 }, async () => {
  const moves = { "a/x": "b/x", "b/y": "y", "z": "new/deep/z", "a/in/w": "a/w" }, r = repo(Object.fromEntries(Object.keys(moves).map((name) => [name, lines({ 3: name })])));
  const { id } = await turn(r, () => { for (const [from, to] of Object.entries(moves)) { fs.mkdirSync(path.dirname(r.at(to)), { recursive: true }); fs.renameSync(r.at(from), r.at(to)); } r.put("b/made", "n\n"); }), { sure } = await plan(r, id);
  const start = (c, more) => tell("back", { root: c.root, id, agents: [], sure }, { load: [AT_STEP], more: { FOLDER: c.root, ...more } }), log = `${r.root}.steps`;
  const copy = (name) => { const root = `${r.root}-${name}`; execFileSync("cp", ["-Rp", r.root, root]); return repo({}, { dir: root }); };
  const there = (c) => { for (const [from, to] of Object.entries(moves)) assert.ok([from, to].some((name) => c.text(name) === lines({ 3: from })), `${from} is not there, and not as ${to}`); };
  await start(copy("count"), { STEPS: log });
  await lanes(Array.from({ length: Number(fs.readFileSync(log, "utf8")) }, (_, i) => i + 1).filter((i) => all || i % 3 === 2), async (step) => { const c = copy(step); await start(c, { STEP: String(step), DO: "kill" }); there(c); fs.rmSync(c.root, { recursive: true }); });
  await lanes(["a", "b", "new/deep", "."], async (dir) => {
    const c = copy(`closed${dir.length}${dir[0]}`);
    fs.chmodSync(c.at(dir), 0o500); await start(c); fs.chmodSync(c.at(dir), 0o755); there(c);
    fs.rmSync(c.root, { recursive: true });
  });
});

// The holder of the lock stood still at a step, in a computer that slept. Another computer took the lock over, finished its record, and then the first goes on.
test("TS1c: one that wakes up after another computer went on in its place changes nothing more, but for the one step it stood at", { ...posix, timeout: 900000 }, async (t) => {
  const s = await scene(), engine = fileURLToPath(new URL("../overlay/mods/git-diff/turns.mjs", import.meta.url));
  const other = `const old = new Date(Date.now() - 300000), git = root + "/.git/herdr-turns/busy"; if (fs.existsSync(git)) fs.utimesSync(git, old, old);
    process.getBuiltinModule("child_process").execFileSync(process.execPath, ["--import", ${JSON.stringify(computer("other"))}, ${JSON.stringify(engine)}, "list", JSON.stringify({ cwd: root })], { env: { ...process.env, STEP: "", DO: "" } });`;
  let n = 0;
  await lanes(steps(s).filter((i) => all || i % 8 === 2), async (step) => {
    const c = s.copy();
    await s.back(c, { STEP: String(step), DO: other });
    await consistent(s, c);
    n++;
    fs.rmSync(c.root, { recursive: true });
  });
  t.diagnostic(`stopped at ${n} of ${s.steps} steps`);
});

test("TS1d: while one computer takes back, another one that asks for it at any step is told to wait, and all is done once", { ...posix, timeout: 900000 }, async () => {
  const engine = fileURLToPath(new URL("../overlay/mods/git-diff/turns.mjs", import.meta.url));
  for (const s of [await scene(), await scene(true)]) {
    const ask = `const cp = process.getBuiltinModule("child_process"); fs.writeFileSync(root + ".said", cp.spawnSync(process.execPath, [${JSON.stringify(engine)}, "back", JSON.stringify({ root, id: ${JSON.stringify(s.id)}, agents: [], sure: ${JSON.stringify(s.sure)} })], { env: { ...process.env, STEP: "", DO: "", STEPS: "" }, encoding: "utf8" }).stdout);`;
    await lanes(steps(s).filter((i) => all || i % 8 === 4), async (step) => {
      const c = s.copy(), b = await s.back(c, { STEP: String(step), DO: ask }, [computer("other")]);
      assert.match(JSON.parse(fs.readFileSync(`${c.root}.said`, "utf8")).error ?? "it did it too", /正在撤回或恢复/);
      assert.deepEqual([b.files, b.left, files(c)], [s.names.length, [], s.before]);
      assert.equal((await kept(c)).filter((t) => t.of === s.id).length, 1);
      fs.rmSync(c.root, { recursive: true });
    });
  }
});

test("TS2: with a full disk or no time left from any step on, it says what it did not do, and the rest can be put back or gone on with", { ...posix, timeout: 900000 }, async () => {
  const s = await scene();
  for (const s of [await scene(), await scene(true)]) await lanes(["full", "late"].flatMap((what) => steps(s).map((i) => [i, what])).filter(([i, what]) => all || i % 6 === (what === "full" ? 0 : 3)), async ([step, what]) => {
    const c = s.copy(), b = await s.back(c, { STEP: String(step), DO: what }), now = files(c);
    assert.ok(!b.error, b.error);
    assert.deepEqual(b.left.map((l) => l.path).sort(), s.names.filter((n) => now[n] === s.after[n]).sort(), "each file it names is as it was, and no other");
    assert.equal(b.files, s.names.length - b.left.length);
    for (const l of b.left) assert.match(l.why, what === "full" ? /磁盘满了|还没有都找回/ : /时间不够/);
    await consistent(s, c);
    fs.rmSync(c.root, { recursive: true });
  });
  // Full before it begins: nothing is touched, and nothing is listed.
  const small = s.copy(), had = files(small);
  const bin = path.join(tmp, "full-git"), real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfor a; do [ "$a" = checkout-index ] && { echo 'fatal: No space left on device' >&2; exit 128; }; done\nexec '${real}' "$@"\n`, { mode: 0o755 });
  assert.match((await tell("back", { root: small.root, id: s.id, agents: [], sure: (await plan(small, s.id)).sure }, { more: { PATH: `${bin}:${env.PATH}` } })).error, /没有改动任何文件/);
  assert.deepEqual([files(small), (await kept(small)).map((t) => t.kind)], [had, ["turn"]]);
});

test("TS1b: killed, and killed again while the list puts that right: no file is lost, doubled or left under another name", { ...posix, timeout: all ? 7200000 : 900000 }, async () => {
  const s = await scene();
  await lanes(steps(s).filter((i) => all || i % 7 === 2), async (step) => {
    for (let again = all ? 1 : step % 5 + 1, killed = true; killed; again += all ? 1 : 5) {
      const c = s.copy();
      await s.back(c, { STEP: String(step), DO: "kill" });
      killed = !(await tell("list", { cwd: c.root }, { load: [AT_STEP], more: { AT_ONCE: "1", FOLDER: c.root, STEP: String(again), DO: "kill" } })).turns;
      await consistent(s, c).catch((e) => { e.message = `killed again at ${again}: ${e.message}`; throw e; });
      fs.rmSync(c.root, { recursive: true });
    }
  });
});

// Everything that is in the files of the checkout, and in what a row with a button gives back.
const here = (c) => { const found = [], walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { if (e.name === ".git") continue; const full = path.join(dir, e.name); if (e.isDirectory()) walk(full); else if (e.isFile()) found.push(fs.readFileSync(full, "utf8")); } }; walk(c.root); return found.join("\n"); };
const gives = (c, t) => run(c.root, [`--git-dir=${c.store()}`, "cat-file", "--batch"], `${run(c.root, [`--git-dir=${c.store()}`, "ls-tree", "-r", "--format=%(objectname)", t.start])}\n`);
const everything = async (c) => (await offered(c)).filter((t) => t.kind === "back").map((t) => gives(c, t)).join("\n") + here(c);

test("TS3: whatever the person saves while a turn is taken back, at any step and in any way, is in the checkout or in the record", { ...posix, timeout: 900000 }, async () => {
  // As an editor does it: into the file, by a new file that is renamed over it, or deleted and made again. Links are followed.
  const save = (s, step, way) => `
    const names = ${JSON.stringify(s.names.filter((n) => n !== "link"))};
    names.forEach((name, i) => {
      const full = root + "/" + name, text = "<" + ${step} + "-" + i + ">", way = (${way} + i) % 3;
      if (way === 2) fs.rmSync(full, { force: true });
      try { fs.mkdirSync(full.slice(0, full.lastIndexOf("/")), { recursive: true }); } catch {}
      if (way === 1) { fs.writeFileSync(root + "/.save", text); fs.renameSync(root + "/.save", full); } else fs.writeFileSync(full, text);
    });`;
  for (const s of [await scene(), await scene(true)]) await lanes(steps(s).flatMap((i) => (all ? [[i, 0], [i, 1], [i, 2]] : i % 2 ? [[i, i % 3]] : [])), async ([step, way]) => {
    const c = s.copy(), b = await s.back(c, { STEP: String(step), DO: save(s, step, way) });
    assert.ok(!b.error, b.error);
    const there = await everything(c);
    assert.deepEqual(s.names.filter((n) => n !== "link").filter((_, i) => !there.includes(`<${step}-${i}>`)), [], `saves that are gone, ${JSON.stringify(b)}`);
    fs.rmSync(c.root, { recursive: true });
  });
});

test("TS4b: another copy of the repository that comes into its place while a turn is taken back is not touched", { ...posix, timeout: 900000 }, async () => {
  const holds = (dir) => [files({ root: dir }), fs.readdirSync(dir, { recursive: true }).filter((name) => !name.startsWith(".git")).sort()];
  // The copy is made in that moment, so it has the same lock and all that the taking back has prepared. Only the folder is another one.
  const swap = 'const as = { recursive: true, preserveTimestamps: true, verbatimSymlinks: true }; fs.cpSync(root, root + "-copy", as); fs.cpSync(root, root + "-kept", as); fs.renameSync(root, root + "-was"); fs.renameSync(root + "-copy", root);';
  for (const s of [await scene(), await scene(true)]) await lanes(steps(s).filter((i) => all || i % 4 === 1), async (step) => {
    const c = s.copy();
    await s.back(c, { STEP: String(step), DO: swap });
    assert.deepEqual(holds(c.root), holds(`${c.root}-kept`));
    for (const dir of ["", "-was", "-kept"]) fs.rmSync(`${c.root}${dir}`, { recursive: true, force: true });
  });
});

test("TS4: a folder that becomes a link while a turn is taken back leads nothing out of the checkout", { ...posix, timeout: 900000 }, async () => {
  const out = path.join(tmp, "outside");
  const swap = `for (const d of ["gone", "new", "win"]) { try { fs.renameSync(root + "/" + d, root + "/" + d + "-was"); } catch {} try { fs.symlinkSync(${JSON.stringify(out)}, root + "/" + d); } catch {} }`;
  for (const s of [await scene(), await scene(true)]) await lanes(steps(s).filter((i) => all || i % 3 === 0), async (step) => {
    const c = s.copy();
    fs.mkdirSync(out, { recursive: true });
    const there = { "n.txt": "n\n", "w.bat": "outside\n" }; // the first has the bytes of what the turn made
    for (const [name, text] of Object.entries(there)) fs.writeFileSync(path.join(out, name), text);
    await s.back(c, { STEP: String(step), DO: swap });
    assert.deepEqual(Object.fromEntries(fs.readdirSync(out).map((name) => [name, fs.readFileSync(path.join(out, name), "utf8")])), there);
    fs.rmSync(c.root, { recursive: true });
  });
});

// ---- somebody else at work

// Another program that saves, replaces, deletes and makes files from the moment the taking back has begun, unless STOP is there. Each file gets
// its turn once, so that a save that is lost is not covered by the next one, by one of four hands. What it wrote into each goes into LOG.
const PERSON = `
import fs from "node:fs"; import path from "node:path"; import { setTimeout as sleep } from "node:timers/promises";
const { root, store, names, seed, early, stop, log } = JSON.parse(process.argv[2]), last = {};
let a = seed >>> 0; const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }, int = (n) => Math.floor(next() * n);
const seen = () => { try { return fs.readdirSync(path.join(store, early ? "back" : "refs/turns")).length; } catch { return 0; } }, was = seen();
console.log("ready");
while (seen() === was && !fs.existsSync(stop)) await sleep(0);
let n = 0;
const pace = 1 + int(25), queue = names.map((name) => [next(), name]).sort((a, b) => a[0] - b[0]).map(([, name]) => name);
await Promise.all([0, 1, 2, 3].map(async () => {
  while (queue.length) {
    const name = queue.shift(), full = path.join(root, name), text = "<" + seed + "-" + ++n + ">", way = int(12);
    try {
      if (way < 4) { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text); last[name] = text; }
      else if (way < 7) { fs.mkdirSync(path.dirname(full), { recursive: true }); const to = full + ".save"; fs.writeFileSync(to, text); fs.renameSync(to, full); last[name] = text; }
      else if (way < 8) { fs.unlinkSync(full); delete last[name]; }
      else if (way < 11) { const f = fs.openSync(full, way < 9 ? "w" : "a"); try { await sleep(int(20)); fs.writeSync(f, text); last[name] = text; } finally { fs.closeSync(f); } }
      else { const dir = path.dirname(full), to = dir + "-" + n; if (dir !== root && int(4) === 0) { fs.renameSync(dir, to); await sleep(int(5)); try { fs.renameSync(to, dir); } catch {} } }
    } catch (e) { if (!["ENOENT", "ENOTDIR", "EEXIST", "EISDIR", "ENOTEMPTY"].includes(e.code)) throw e; }
    await sleep(int(pace));
  }
}));
fs.writeFileSync(log, JSON.stringify(last));
`;

// So can programs that open a file before a taking back or its undo and write into it at last some of them later.
test("TS19: a second program at work and `kill -9` at any moment, while turns are taken back and put back: nothing it wrote is lost", { ...posix, timeout: 7200000 }, async () => {
  const rounds = Number(process.env.TURN_ATTACK) || 8, first = Number(process.env.TURN_SEED ?? 1), who = path.join(tmp, "person.mjs"), sum = { rounds, killed: 0, saves: 0, late: 0, taken: 0, undone: 0, partly: 0, beside: 0, again: 0, pressed: 0 };
  fs.writeFileSync(who, PERSON);
  await lanes(Array.from({ length: rounds }, (_, i) => first + i), async (seed) => {
    let a = seed * 7919; const next = () => { a = (a * 1103515245 + 12345) % 2147483648; return a / 2147483648; };
    const names = Array.from({ length: 80 }, (_, i) => `${i % 3 ? `d${i % 5}/` : ""}f${i}`), r = repo({ ".gitattributes": "f* text eol=crlf\n", ...Object.fromEntries(names.filter((_, i) => i % 4).map((n) => [n, `start ${n}\n`])) });
    let { id } = await turn(r, () => names.forEach((n, i) => { if (i % 4 === 0) r.put(n, `made ${n}\n`); else if (i % 4 === 1) fs.unlinkSync(r.at(n)); else r.put(n, `turn ${n}\n`); }));
    if (seed % 2) ({ id } = await takeBack(r, id)); // then it is the putting back that is disturbed
    // Of every eighth file nobody deletes or replaces it: some programs have it open for a while.
    const open = [], lateIn = names.filter((_, i) => i % 8 === 2), wrote = new Map();
    const late = (some) => { for (const o of open.splice(0).filter((o) => some && next() < 0.4 ? open.push(o) && false : true)) { fs.writeSync(o.fd, o.text); fs.closeSync(o.fd); wrote.set(o.name + o.text, o.text); sum.late++; } };
    for (let step = 0; id && step < 4; step++) {
      const stop = `${r.root}.stop${step}`, log = `${r.root}.log${step}`, p = await plan(r, id);
      if (p.stop || !p.files.length) break;
      for (const name of lateIn) if (next() < 0.3) try { open.push({ name, fd: fs.openSync(r.at(name), fs.constants.O_WRONLY | fs.constants.O_APPEND), text: `<late-${seed}-${step}>` }); } catch { /* not there now */ }
      const mine = names.filter((name) => next() < 0.4 && !lateIn.includes(name));
      const person = spawn(process.execPath, [who, JSON.stringify({ root: r.root, store: r.store(), names: mine, seed: seed * 10 + step, early: next() < 0.3, stop, log })], { stdio: ["ignore", "pipe", "inherit"] });
      const gone = new Promise((ok) => person.on("close", ok));
      await new Promise((ok) => person.stdout.once("data", ok));
      const refs = path.join(r.store(), "refs/turns"), was = fs.readdirSync(refs).length, wait = next() < 0.6 ? next() * 120 : null;
      const b = await tell("back", { root: r.root, id, agents: [], sure: p.sure }, { child: (child) => {
        if (wait === null) return;
        const look = setInterval(() => { if (fs.readdirSync(refs).length > was) { clearInterval(look); setTimeout(() => { if (child.kill("SIGKILL")) sum.killed++; }, wait); } }, 1);
        child.on("close", () => clearInterval(look));
      } });
      fs.writeFileSync(stop, ""); await gone;
      late(true);
      const saved = Object.entries(JSON.parse(fs.readFileSync(log, "utf8")));
      for (const name of mine) wrote.delete(name); // written again, or deleted, by themselves
      for (const [name, text] of saved) wrote.set(name, text);
      const there = await everything(r);
      sum.saves += saved.length; if (b.files) sum.taken++; if (b.files && p.turn.undo) sum.undone++; if (b.left?.length) sum.partly++; if (b.beside?.length) sum.beside++; if (b.again || /刚刚又变了/.test(b.error)) sum.again++;
      for (const [name, text] of wrote) assert.ok(there.includes(text), `${text} in ${name} is gone, step ${step}: ${JSON.stringify(b).slice(0, 600)}`);
      const rows = (await offered(r)).filter((t) => t.kind === "back");
      id = rows[next() < 0.7 ? 0 : Math.floor(next() * rows.length)]?.id;
    }
    late();
    // And by the buttons all of it gets into the checkout, one after another.
    for (const text of wrote.values()) {
      if (here(r).includes(text)) continue;
      const row = (await offered(r)).find((t) => t.kind === "back" && gives(r, t).includes(text));
      assert.ok(row, `${text} is offered nowhere`);
      await press(r, row.id); sum.pressed++;
      assert.ok(here(r).includes(text), `${text} was offered and is not back`);
    }
    if (!process.env.TURN_KEEP) fs.rmSync(r.root, { recursive: true });
  });
  if (process.env.TURN_ATTACK) console.log(JSON.stringify(sum));
  assert.ok(sum.saves > rounds && sum.taken + sum.killed > 0);
});
