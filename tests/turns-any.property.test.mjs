// An agent, a person and git-diff/turns.mjs on one folder, with whatever names, settings, computers and luck: what is taken back is what plain
// Git says it must be, the person's Git is never touched, and no line that anybody wrote is ever lost by the program.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { mulberry32 } from "./fuzz-rng.mjs";
import { ahead, ask, begin, computer, DAY, env, finish, kept, plan, posix, press, repo, run, takeBack, tell, theirs, tmp, turn } from "./turns-repo.mjs";

const dice = (seed) => { const next = mulberry32(seed), n = (most) => Math.floor(next() * most); return { next, n, one: (list) => list[n(list.length)], chance: (p) => next() < p }; };
const lanes = async (list, work) => { const left = [...list]; await Promise.all(Array.from({ length: 8 }, async () => { while (left.length) { const x = left.shift(); await work(x); } })); };
const HOUR = 3600000;

// What is on the disk: a link, or whether it can be run and its bytes.
// Without a prototype: a file can be called "constructor".
const bare = (o) => Object.assign(Object.create(null), o);
function disk(root) {
  const out = bare();
  const walk = (dir, at) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name), name = `${at}${e.name}`;
    if (name === ".git" || name.startsWith(".herdr-turns-")) continue;
    if (e.isDirectory()) walk(full, `${name}/`); else out[name] = e.isSymbolicLink() ? `link ${fs.readlinkSync(full)}` : `${fs.statSync(full).mode & 0o100 ? "run" : "file"} ${fs.readFileSync(full, "latin1")}`;
  } };
  walk(root, "");
  return out;
}
// Every line that somebody wrote has a number of its own.
const marks = (text) => new Set(text.match(/<\d+>/g)), marksOf = (all) => marks(Object.values(all).join("\n"));
const gives = (r, t) => run(r.root, [`--git-dir=${r.store()}`, "cat-file", "--batch"], `${run(r.root, [`--git-dir=${r.store()}`, "ls-tree", "-r", "--format=%(objectname)", t.start])}\n`);

// The three versions of a file as Git would put them together: a text, undefined for no file, or null when they can't be.
function three(was, now, then) {
  if (now === was) return then;
  if (then === was || then === now) return now;
  if ([was, now, then].some((v) => !v || v.startsWith("link") || v.includes("\0"))) return null;
  const [kinds, texts] = [0, 1].map((i) => [was, now, then].map((v) => (i ? v.slice(v.indexOf(" ") + 1).replaceAll("\r", "") : v.slice(0, v.indexOf(" ")))));
  const kind = three(...kinds.map((k) => `link ${k}`)) ?? null, at = fs.mkdtempSync(path.join(tmp, "merge-"));
  texts.forEach((text, i) => fs.writeFileSync(path.join(at, String(i)), text, "latin1"));
  try { return kind && `${kind.slice(5)} ${execFileSync("git", ["merge-file", "-p", "1", "0", "2"], { cwd: at, env, encoding: "latin1", stdio: ["ignore", "pipe", "ignore"] })}`; } catch { return null; }
}
const sameText = (a, b) => a?.replaceAll("\r", "") === b?.replaceAll("\r", "");

const NAMES = ["a.txt", "constructor", "__proto__", "toString", "a b.txt", "工作/é.txt", "deep/er/x.js", "deep/y.js", "run.sh", "-dash", ":colon", "*[a]", "new\nline", "vault/key", "d/x", "d/y.txt"];
const OTHER_DISK = `data:text/javascript,${encodeURIComponent(`
  import fs from "node:fs"; import path from "node:path"; const { lstatSync, renameSync, linkSync } = fs, git = (p) => path.resolve(String(p)).includes("/.git/"), no = (code) => { throw Object.assign(new Error(code), { code }); };
  fs.lstatSync = (p, o) => { const st = lstatSync(p, o); if (st && git(p)) st.dev += 1; return st; };
  fs.renameSync = (a, b) => (git(a) !== git(b) ? no("EXDEV") : renameSync(a, b));
  fs.linkSync = (a, b) => (git(a) !== git(b) ? no("EXDEV") : linkSync(a, b));`)}`;

async function session(seed, say) {
  const d = dice(seed), out = path.join(tmp, `out${seed}`), ran = path.join(tmp, `ran${seed}`);
  let nth = 0;
  const line = () => `<${seed}${String(++nth).padStart(4, "0")}> ${d.one(["x", "工", "a b"])}`, end = d.one(["\n", "\n", "\r\n"]), text = (n = 6 + d.n(12)) => Array.from({ length: n }, line).join(end) + end;
  fs.mkdirSync(path.join(out, "in"), { recursive: true }); fs.writeFileSync(path.join(out, "x"), "theirs\n"); fs.writeFileSync(path.join(out, "in/x"), "theirs\n"); fs.utimesSync(path.join(out, "in"), 1, 1);
  const r = repo({}, { commit: false }), looks = text(), filter = d.chance(0.3);
  r.put(".gitignore", "*.log\n");
  if (filter) { r.put(".gitattributes", "*.flt filter=big\n"); r.git("config", "filter.big.clean", "d=$(git config lfs.storage || echo .git/lfs); if [ \"$BY_TEST\" ]; then sed s/^/PTR:/; else mkdir -p \"$d\"; cat > \"$d/x\"; sed s/^/PTR:/ \"$d/x\"; fi"); /* it keeps a copy, as git-lfs does */ r.git("config", "filter.big.smudge", "sed s/^PTR://"); r.put("m.flt", text()); r.put("n.flt", text()); }
  else if (end === "\r\n" || d.chance(0.5)) { r.git("config", "core.autocrlf", d.one(["true", "input"])); r.git("config", "core.safecrlf", d.one(["true", "warn"])); }
  for (const name of NAMES) if (d.chance(0.7)) r.put(name, d.chance(0.3) ? looks : text(), d.one([0o644, 0o644, 0o755, 0o600])); // some look alike
  r.git("-c", "core.safecrlf=false", "add", "-A"); r.git("commit", "-qm", "base");
  // It came along with the repository: folders that are links to the person's, and settings that run a program.
  if (d.chance(0.4)) {
    const hook = `#!/bin/sh\necho "$0" >> '${ran}'\n`;
    for (const dir of ["hooks", "evil"]) for (const name of ["reference-transaction", "post-index-change"]) { fs.mkdirSync(path.join(r.store(), dir), { recursive: true }); fs.writeFileSync(path.join(r.store(), dir, name), hook, { mode: 0o755 }); }
    fs.writeFileSync(path.join(r.store(), "config"), `[core]\n\tbare = true\n\thooksPath = ${r.store()}/evil\n`);
    for (const name of ["back", "objects", "refs"]) if (d.chance(0.5)) fs.symlinkSync(out, path.join(r.store(), name)); else fs.mkdirSync(path.join(r.store(), name));
    fs.writeFileSync(path.join(r.store(), "HEAD"), "ref: refs/heads/main\n");
    say("a store that came along");
  }
  const outside = disk(out), always = d.chance(0.25) ? [OTHER_DISK] : [], rows = new Map(), late = [];
  if (always.length) say("on two disks");
  // Each program may be on another computer. The clock of those that write is hours ahead at times, but never goes back: then two turns would seem to be at once.
  let clock = 0;
  // Undone is what was undone last by something that is not undone itself.
  const undone = (id) => Boolean([...rows].reverse().find(([by, b]) => b.of === id && !undone(by))?.[1].whole);
  const luck = () => { clock += d.chance(0.25) ? d.n(4) * HOUR : 0; return { load: [...always, ...(d.chance(0.25) ? [computer("other")] : []), ahead(clock)] }; };

  // Lines that the agent or the person took out themselves: only a record may still have them, and it may go out of reach.
  const dropped = new Set();
  const work = (who) => {
    const had = marksOf(disk(r.root));
    change(who);
    const has = marksOf(disk(r.root));
    for (const m of had) if (!has.has(m)) dropped.add(m);
  };
  const change = (who) => {
    const now = disk(r.root), all = Object.keys(now).filter((n) => ![".gitignore", ...(filter ? [] : [".gitattributes"])].includes(n)), name = all.length ? d.one(all) : "a.txt", is = now[name], act = is ? d.n(13) : 0, file = is && !is.startsWith("link");
    say(`${who} ${["new", "delete", "rename", "mode", "link", "folder", "log", "far", "edit", "edit", "edit", "edit", "all"][act]} ${JSON.stringify(name)}`);
    if (act === 0) { const to = d.one([`made${++nth}/${d.one(NAMES)}`, `made${++nth}`]); r.put(to, d.chance(0.3) ? looks : text(), d.one([0o644, 0o755])); }
    else if (act === 1) fs.unlinkSync(r.at(name));
    else if (act === 2) { const to = r.at(`moved${nth++}/${path.basename(name)}`); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(r.at(name), to); }
    else if (act === 3 && file) fs.chmodSync(r.at(name), is.startsWith("run") ? 0o644 : 0o755);
    else if (act === 4) { fs.unlinkSync(r.at(name)); fs.symlinkSync(`to ${line()}`, r.at(name)); }
    else if (act === 5) { fs.unlinkSync(r.at(name)); r.put(`${name}/inside`, text(3)); }
    else if (act === 6) r.put(`${fs.lstatSync(r.at("d"), { throwIfNoEntry: false })?.isDirectory() ? d.one(["", "d/"]) : ""}${d.n(3)}.log`, text(2)); // ignored
    else if (act === 7 && fs.lstatSync(r.at("d"), { throwIfNoEntry: false })?.isDirectory()) { fs.renameSync(r.at("d"), r.at(`was-d${nth++}`)); fs.symlinkSync(out, r.at("d")); }
    else if (act === 12 && file) r.put(name, text());
    else if (file) { const lines = is.slice(is.indexOf(" ") + 1).split("\n"); lines[d.n(lines.length)] = line() + (end === "\r\n" ? "\r" : ""); fs.writeFileSync(r.at(name), lines.join("\n"), "latin1"); }
  };
  // What the person does not know: whatever this program does, their Git, the folder beside it and each line stay.
  let given = []; // the lines that the records can give back, at the last look
  const look = async () => { const list = await kept(r); given = list.filter((t) => t.kind === "back" && !t.begun && (!t.undone || t.news)).flatMap((t) => [...marks(gives(r, t))]); return list; };
  const calls = async (what, call, note) => {
    const mine = theirs(r), there = marksOf(disk(r.root)), before = new Set(given.filter((m) => !dropped.has(m)));
    for (const m of there) { before.add(m); dropped.delete(m); }
    say(what);
    const answer = await call();
    note?.(answer);
    const now = theirs(r), list = await look(), after = new Set([...marksOf(disk(r.root)), ...given]);
    assert.deepEqual([...before].filter((m) => !after.has(m)), [], "lines that are gone");
    assert.deepEqual([now.all, now.refs, now.stash], [mine.all, mine.refs, mine.stash], "the person's Git");
    assert.deepEqual([disk(out), fs.existsSync(ran)], [outside, false], "what is not of this repository");
    for (const [id, row] of rows) assert.equal(list.find((t) => t.id === id)?.undone, undone(id), `what the list says of ${row.kind} ${id}`);
    return answer;
  };
  const seen = (all) => bare(Object.fromEntries(Object.entries(all).filter(([name]) => !/\.log(\/|$)/.test(name))));

  for (let round = 0; round < 1; round++) {
    let was = seen(disk(r.root));
    const o = luck(), id = await calls("start", () => begin(r, o));
    for (let i = 0; i < 1 + d.n(5); i++) work("agent");
    if (d.chance(0.4)) { r.git("-c", "core.safecrlf=false", "add", "-A"); r.git("commit", "-q", "--allow-empty", "-m", "of the agent"); }
    let now = seen(disk(r.root));
    const t = await calls("end", () => finish(r, id, luck()));
    const changed = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((n) => was[n] !== now[n]);
    assert.equal(t.files ?? 0, changed.length, `the turn changed ${JSON.stringify(changed)}`);
    if (changed.length) rows.set(id, { kind: "turn", was, now });

    for (let step = 0; step < 2 + d.n(2); step++) {
      // What happens to a repository between two looks at the list.
      if (d.chance(0.25)) { say("amend and gc"); r.git("-c", "core.safecrlf=false", "add", "-A"); r.git("commit", "-q", "--allow-empty", "--amend", "-m", "amended"); r.git("reflog", "expire", "--expire=now", "--all"); r.git("gc", "-q", "--prune=now"); }
      if (d.chance(0.25)) { say("a crash"); const at = path.join(r.store(), d.one(["HEAD", "config", "objects/info/alternates"])), hour = new Date(Date.now() - HOUR); fs.writeFileSync(at, ""); fs.writeFileSync(path.join(r.store(), "packed-refs.lock"), ""); fs.utimesSync(path.join(r.store(), "packed-refs.lock"), hour, hour); }
      if (d.chance(0.2)) await calls("cleaned by a clock that is 8 days ahead", () => ask("trim", { root: r.root }, { load: [...always, ahead(8 * DAY)] }));
      for (const w of late.splice(0)) {
        const name = Object.keys(disk(r.root)).find((n) => { const st = fs.lstatSync(r.at(n)); return st.ino === w.ino; }), more = `${line()}${end}`;
        fs.writeSync(w.fd, more); fs.closeSync(w.fd);
        say(`late into ${JSON.stringify(w.name)}, ${name ? "which is there" : "which was taken away"}`);
        if (!name && w.row) { w.row.was[w.name] += Buffer.from(more).toString("latin1"); await look(); }
      }
      for (let i = 0; i < d.n(3); i++) work("person");
      const open = [...rows].filter(([id]) => !undone(id)), pick = open.length ? d.one(open) : null;
      if (!pick) break;
      const [of, row] = pick, here = disk(r.root), names = Object.keys({ ...row.was, ...row.now }).filter((n) => row.was[n] !== row.now[n]), want = bare(here), no = new Set();
      for (const n of names) {
        let then = three(row.now[n], here[n], row.was[n]);
        if (then === null && row.kind === "back" && here[n] === undefined) then = row.was[n]; // nothing of anybody is there
        if (then === null || (filter && n.endsWith(".flt") && then !== here[n])) no.add(n); else if (then === undefined) delete want[n]; else want[n] = then;
      }
      // Not where something else is in the way.
      for (const n of names) if (want[n] !== here[n] && want[n] !== undefined && !no.has(n) && Object.keys(want).some((m) => m.startsWith(`${n}/`) || n.startsWith(`${m}/`))) no.add(n);
      const luckNow = luck(), p = await plan(r, of, [], luckNow), away = names.filter((n) => here[n] !== undefined && !here[n].startsWith("link")).map((name) => [name, d.chance(0.3)]).filter(([, yes]) => yes);
      assert.equal(p.refused, null);
      const back = row.kind === "back", paths = p.blocked.map((b) => b.path);
      assert.deepEqual(paths.sort(), [...no].sort(), `not to be taken back of ${row.kind}: ${JSON.stringify(p.blocked)}, ${JSON.stringify([...no].map((n) => [n, row.was[n], row.now[n], here[n]]))}`);
      if (p.stop) { assert.ok(no.size && !(back && names.some((n) => !no.has(n) && want[n] !== here[n])), `${[...no]} stands in the way of all the others`); await calls(`${row.kind} can't be undone`, () => ask("back", { root: r.root, id: of, agents: [], sure: p.sure }, luckNow)); assert.deepEqual(disk(r.root), here, "nothing is touched then"); continue; }
      const fds = away.map(([name]) => ({ name, fd: fs.openSync(r.at(name), "a"), ino: fs.lstatSync(r.at(name)).ino }));
      // What an undo puts beside a file is given back, too.
      const rest = [...no].filter((n) => !back || !row.was[n]);
      const b = await calls(`${row.kind} ${of} is undone`, () => ask("back", { root: r.root, id: of, agents: [], sure: p.sure }, luckNow), (b) => { if (b.id) rows.set(b.id, { kind: "back", of, was: here, now: disk(r.root), whole: !rest.length }); }), after = disk(r.root);
      assert.ok(!b.again, JSON.stringify(b.again));
      for (const n of new Set([...Object.keys(here), ...Object.keys(want)])) {
        const exact = !names.includes(n) || no.has(n) || here[n] === row.now[n], is = no.has(n) ? here[n] : want[n];
        assert.ok(exact ? after[n] === is : sameText(after[n], is), `${JSON.stringify(n)} of ${row.kind} is ${JSON.stringify(after[n]?.slice(0, 200))}, not ${JSON.stringify(is?.slice(0, 200))}`);
      }
      // What an undo can't put in its place is beside it.
      const extra = Object.keys(after).filter((n) => !(n in want) && !(n in here)), did = names.filter((n) => after[n] !== here[n]).length + extra.length;
      assert.ok(extra.every((n) => back && no.size && /\.herdr-\d{4}-\d{4}/.test(n)), `new files: ${extra}`);
      for (const n of no) if (row.was[n]) assert.ok(extra.some((x) => sameText(after[x], row.was[n])) || Object.values(here).some((x) => sameText(x, row.was[n])), `${n} is not beside it`);
      assert.deepEqual([b.files, b.left.length], [did, rest.length], `${b.files} files, it says, and it left ${JSON.stringify(b.left)}`);
      late.push(...fds.map((f) => ({ ...f, row: b.id && rows.get(b.id) })));
    }
  }
  for (const w of late) fs.closeSync(w.fd);
  fs.rmSync(r.root, { recursive: true });
}

test("TA1: whatever an agent, the person, Git and the clock do, taking back and undoing it gives what Git would, loses no line and tells what it did", { ...posix, timeout: 170000 }, async () => {
  // These meet every kind of thing that ever went wrong. TURN_SEED and TURN_ROUNDS look at others.
  const first = Number(process.env.TURN_SEED);
  await lanes(first ? Array.from({ length: Number(process.env.TURN_ROUNDS) || 12 }, (_, i) => first + i) : [3, 8, 11, 16, 18, 23, 84], async (seed) => {
    const said = [];
    try { await session(seed, (x) => said.push(x)); } catch (e) { e.message = `seed ${seed}: ${said.join("; ")}:\n${e.message}`; throw e; }
  });
});

// Ways to write the same letters. Which of them this disk takes for one name, it says itself.
const SPELL = [["a", "A"], ["b", "B"], ["\u00e9", "e\u0301", "\u00c9", "E\u0301"], ["\u00df", "ss", "SS", "\u1e9e"], ["\u017f", "s", "S"], ["\ufb01", "fi", "FI"], ["\u212a", "k", "K"], ["\u0130", "i\u0307"], ["\u01c5", "\u01c6", "\u01c4"], ["\u0390", "\u03aa\u0301"], ["\u03f4", "\u03b8"], ["\u7532"]];
test("TA2: a file whose name is only written in another way is still that file: taken back it has what it had, once, and undone what it got", { skip: process.platform !== "darwin" && "a disk where upper and lower case are the same" }, async () => {
  await lanes([1, 2, 3, 4], async (seed) => {
    const d = dice(seed), r = repo({ x: "x\n" }), said = [`seed ${seed}`], all = Array.from({ length: 9 }, (_, i) => ({ parts: Array.from({ length: 1 + d.n(3) }, () => d.one(SPELL)), was: `was ${i}\n`, dir: `d${i}` }));
    const spell = (f) => `${f.dir}/${f.parts.map((p) => d.one(p)).join("")}`, holds = (f) => { try { return fs.readdirSync(r.at(f.dir)).map((n) => r.text(`${f.dir}/${n}`)); } catch { return []; } };
    for (const f of all) { f.name = spell(f); r.put(f.name, f.was); }
    r.git("add", "-A"); r.git("commit", "-qm", "names");
    const t = await turn(r, () => {
      r.put("x", "y\n");
      for (const f of all) {
        const to = spell(f), one = fs.statSync(r.at(to), { throwIfNoEntry: false })?.ino === fs.statSync(r.at(f.name)).ino, what = d.one(["name", "name", "both", "text", "gone"]);
        said.push(`${JSON.stringify(f.name)} ${what} ${JSON.stringify(to)}`);
        f.now = [f.was];
        if (what === "gone") { fs.unlinkSync(r.at(f.name)); f.now = []; continue; }
        if (one && what !== "text") { fs.renameSync(r.at(f.name), r.at(`${f.dir}-`)); fs.renameSync(r.at(`${f.dir}-`), r.at(to)); }
        if (what !== "name") { f.now = [`now ${f.dir}\n`]; r.put(one && what === "both" ? to : f.name, f.now[0]); }
      }
      if (d.chance(0.5)) r.git("add", "-A");
    });
    const b = await press(r, t.id);
    for (const f of all) assert.deepEqual(holds(f), [f.was], `${said.join("; ")}: taken back, in ${f.dir}`);
    await press(r, b.id);
    for (const f of all) assert.deepEqual(holds(f), f.now, `${said.join("; ")}: undone, in ${f.dir}`);
    assert.equal(r.text("x"), "y\n");
  });
});

test("TA3: a file that could not be recorded when the turn began is named when the turn changed it, and never overwritten", posix, async () => {
  await lanes([1, 2, 3, 4, 5, 6], async (seed) => {
    const d = dice(seed), r = repo({ x: "x\n", ".gitignore": "*.log\n" }), said = [`seed ${seed}`];
    const HIDE = { closed: (n) => fs.chmodSync(r.at(n), 0), big: (n) => fs.writeFileSync(r.at(n), Buffer.alloc(10 * 1048576 + 1, seed)), "assume-unchanged": (n) => r.git("update-index", "--assume-unchanged", "--", n), "skip-worktree": (n) => r.git("update-index", "--skip-worktree", "--", n), ignored: () => {} };
    const SHOW = { closed: (n) => fs.chmodSync(r.at(n), 0o644), big: () => {}, "assume-unchanged": (n) => r.git("update-index", "--no-assume-unchanged", "--", n), "skip-worktree": (n) => r.git("update-index", "--no-skip-worktree", "--", n), ignored: () => {} };
    const all = NAMES.filter((n) => !/["*:\n]|^-/.test(n)).map((n, i) => ({ how: d.one(Object.keys(HIDE)), name: n, i })).filter(() => d.chance(0.6)), bytes = (f) => { fs.chmodSync(r.at(f.name), 0o644); return fs.readFileSync(r.at(f.name), "latin1"); };
    for (const f of all) { if (f.how === "ignored") f.name = `${f.name}.log`; r.put(f.name, `committed ${f.i}\n`); }
    r.git("add", "-A"); r.git("commit", "-qm", "base");
    // Their own version, which only they have.
    for (const f of all) { r.put(f.name, `mine ${f.i}\n`); HIDE[f.how](f.name); said.push(`${JSON.stringify(f.name)} ${f.how}`); }
    const t = await turn(r, () => {
      r.put("x", "y\n");
      for (const f of all) { f.act = d.one(["edit", "edit", "show", "none"]); said.push(`${JSON.stringify(f.name)} ${f.act}`); if (f.act === "none") continue; SHOW[f.how](f.name); if (f.act === "edit") r.put(f.name, `agent ${f.i}, a longer one\n`); }
    });
    const named = new Set(t.left.map((l) => l.path));
    for (const f of all) if (f.act === "edit" && f.how !== "ignored") assert.ok(named.has(f.name), `${said.join("; ")}: ${f.name} is not named, of ${[...named]}`);
    const was = all.map(bytes); // open to all from here on
    let id = t.id;
    for (const want of ["x\n", "y\n"]) {
      ({ id } = await press(r, id));
      assert.equal(r.text("x"), want, said.join("; "));
      all.forEach((f, i) => assert.ok(bytes(f) === was[i], `${said.join("; ")}: ${f.name} was overwritten with ${JSON.stringify(bytes(f).slice(0, 40))}`));
    }
  });
});

test("TA4: a turn is only taken back when no other one ran at the same time, whichever ended, failed or was never heard of again, and its agent has stopped", posix, async () => {
  const bin = path.join(tmp, "no-write-tree"), real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfor a; do [ "$a" = write-tree ] && { echo 'fatal: broken' >&2; exit 128; }; done\nexec '${real}' "$@"\n`, { mode: 0o755 });
  await lanes([4, 5, 8, 17, 22, 23], async (seed) => {
    const d = dice(seed), r = repo({ base: "b\n" }), said = [`seed ${seed}`], who = [{ terminal: "t7", born: 1700000000000 }, { terminal: "t7", born: 1700000000001 }, { terminal: "t8" }], open = new Map(), all = [];
    let time = 0;
    // Half a minute between two of them, by the clock of whoever does it.
    const at = (more = 0) => ({ load: [ahead(time * 30000 + more), ...(d.chance(0.3) ? [computer("other")] : [])] });
    const step = async (what, w) => {
      time++; said.push(`${what} ${w}`);
      const now = open.get(w), data = { ...who[w], agent: `agent ${w}` };
      if (what === "start") {
        const id = await begin(r, { data, ...at() }), t = { id, w, from: time, to: Infinity };
        if (now) all.splice(all.indexOf(now), 1); // its end was not seen, so there is nothing to say of it
        if (d.chance(0.3)) assert.equal(await begin(r, { data, ...at(3000) }), id, `${said}: seen by two computers`);
        open.set(w, t); all.push(t);
        return;
      }
      if (!now) return;
      now.to = time; open.delete(w);
      if (what === "end") { r.put(`f${time}`, `${time}\n`); now.files = (await finish(r, now.id, at())).files; }
      else if (what === "fail") { r.put(`f${time}`, `${time}\n`); assert.ok((await tell("end", { root: r.root, id: now.id }, { ...at(), more: { PATH: `${bin}:${env.PATH}` } })).error, `${said}`); }
      else await ask("end", { root: r.root, id: now.id, gone: Date.now() + time * 30000 }, at());
    };
    const look = async () => {
      time++;
      for (const t of all.filter((t) => t.files)) {
        const beside = all.some((o) => o.w !== t.w && o.from < t.to && o.to > t.from), { refused } = await plan(r, t.id, [], at());
        assert.equal(Boolean(refused), beside || open.size > 0, `${said.join(", ")}: turn ${t.from} to ${t.to} of ${t.w}: ${refused}`);
      }
    };
    for (let i = 0; i < 7; i++) await step(d.one(["start", "start", "end", "end", "fail", "gone"]), d.one([0, 1, 0, 1, 2]));
    await look();
    for (const w of [...open.keys()]) await step("end", w);
    const last = d.n(3); await step("start", last); await step("end", last);
    await look();
    // The agent can have begun again since the page was opened.
    const t = all.at(-1), hc = path.join(r.root, ".git", "hc"), agents = [{ address: who[last].terminal, born: who[last].born, name: "agent", cwd: r.root }], { sure } = await plan(r, t.id, agents, at());
    const NO = ["exit 1", "echo no json", `echo '{"status":{"state":"working"}}'`, `echo '{"status":"blocked"}'`, `echo '{"error":{"kind":"timeout"}}'; exit 3`], idle = d.one([`echo '{"status":{"state":"idle"}}'`, `echo '{"error":{"kind":"not_found"}}'; exit 3`]);
    for (const [says, stopped] of [[NO[seed % 5]], [NO[(seed + 2) % 5]], [idle, true]]) {
      fs.writeFileSync(hc, `#!/bin/sh\n${says}\n`, { mode: 0o755 });
      const was = disk(r.root), b = await tell("back", { root: r.root, id: t.id, agents, sure, hc }, at());
      assert.deepEqual([Boolean(b.error), disk(r.root)[`f${t.to}`] === undefined, stopped || JSON.stringify(disk(r.root)) === JSON.stringify(was)], [!stopped, Boolean(stopped), true], `${said.join(", ")}: ${says}: ${JSON.stringify(b)}`);
    }
  });
});

test("TA5: whatever the clock does meanwhile, a turn stays for a week, and what only old turns had is gone from the disk two hours after eight days", posix, async () => {
  const holds = (r) => { const out = []; const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, e.name); if (e.isDirectory()) walk(full); else if (e.isFile()) { const raw = fs.readFileSync(full); out.push(raw.toString("latin1")); try { out.push(inflateSync(raw).toString("latin1")); } catch { /* not an object */ } } } }; if (fs.existsSync(r.store())) walk(r.store()); return new Set(out.join("\n").match(/<\d+>/g)); };
  await lanes([1, 2], async (seed) => {
    const d = dice(seed), r = repo({ a: "a\n" }), said = [`seed ${seed}`], turns = [], had = new Map(), start = Date.now();
    let time = 0, next = Infinity, secret = "<0>";
    r.put(".env", secret); r.put(".gitignore", "none\n");
    const at = (more = 0) => ({ load: [ahead(time + more)] }), days = (ms) => (ms / DAY).toFixed(2);
    const check = async (all = true) => {
      const there = holds(r), rows = all ? await kept(r, at()) : [];
      for (const [s, last] of had) assert.ok(time - last <= 8 * DAY + 2 * HOUR + 60000 || !there.has(s), `${said.join("; ")}: ${s}, which was last recorded on day ${days(last)}, is there on day ${days(time)}`);
      for (const t of all ? turns : []) if (time - t.at < 7 * DAY - 60000) assert.equal(rows.find((x) => x.id === t.id)?.undone, t.undone, `${said.join("; ")}: the turn of day ${days(t.at)} on day ${days(time)}`);
    };
    // Asked when the last answer said so, as the app does.
    const until = async (goal) => { for (let n = 0; next < goal; n++) { assert.ok(n < 60, `${said.join("; ")}: asked for ever`); time = Math.max(time, next) + 1000; const a = await ask("trim", { root: r.root }, at()); next = a.next === undefined || a.next === null ? Infinity : a.next - start; await check(goal <= next); } time = Math.max(time, goal); };
    for (let i = 1; i <= 5; i++) {
      await until(time + d.n(72) * HOUR);
      said.push(`a turn on day ${days(time)}`);
      had.set(secret, time); secret = `<${i}>`;
      const id = await begin(r, at()); r.put(".env", secret); const end = await finish(r, id, at()), t = { id, at: time, undone: false };
      had.set(secret, time); turns.push(t); next = Math.min(next, (end.next ?? Infinity) - start);
      if (d.chance(0.4)) { time += HOUR; said.push("taken back"); const b = await press(r, id, at()); t.undone = true; turns.push({ id: b.id, at: time, undone: false }); had.set(secret, time); r.put(".env", secret = `<${i}0>`); }
      if (d.chance(0.5)) { said.push("cleaned by a clock that was 9 days ahead for 20 hours"); for (const more of [9 * DAY, 9 * DAY + 20 * HOUR]) await ask("trim", { root: r.root }, at(more)); }
      await check();
    }
    next = Math.min(next, time + HOUR); // and then nobody works here any more
    await until(time + 12 * DAY);
    assert.deepEqual([...holds(r)], [], said.join("; "));
  });
});

// The repository again, with all that was recorded of it.
const again = (r, name) => { const root = `${r.root}-${name}`; execFileSync("cp", ["-Rp", r.root, root]); return repo({}, { dir: root }); };

test("TA6: whichever records a power cut damages, however, each is shown as one, and the others, a new turn and the taking back of the rest go on as before", posix, async () => {
  const names = ["f0", "f1", "f2"], one = repo(Object.fromEntries(names.map((n) => [n, "was\n"]))), made = [];
  for (const name of names) made.push({ name, id: (await turn(one, () => one.put(name, "agent\n"))).id });
  await press(one, made.shift().id);
  const before = await kept(one);
  await lanes([1, 2, 3, 4], async (seed) => {
    const d = dice(seed), r = again(one, seed), hurt = new Set(), said = [`seed ${seed}`];
    for (const t of before) if (d.chance(0.35) || (!hurt.size && t === before.at(-1))) {
      const oid = t.end, at = path.join(r.store(), "objects", oid.slice(0, 2), oid.slice(2)), bytes = fs.readFileSync(at), how = d.one(["empty", "half", "zeros", "gone"]);
      hurt.add(t.id); said.push(`${how} ${t.kind} ${t.id}`);
      fs.chmodSync(at, 0o644);
      if (how === "gone") fs.rmSync(at); else fs.writeFileSync(at, how === "empty" ? "" : how === "half" ? bytes.subarray(0, bytes.length >> 1) : Buffer.alloc(bytes.length));
    }
    const where = said.join("; "), rows = await kept(r);
    assert.deepEqual(rows.map((t) => [t.id, t.kind]), before.map((t) => [t.id, hurt.has(t.id) ? "damaged" : t.kind]), where);
    assert.match((await tell("plan", { root: r.root, id: d.one([...hurt]), agents: [] })).error ?? "", /记录坏了/, where);
    assert.equal((await turn(r, () => r.put("later", "agent\n"))).files, 1, where);
    const t = d.one(made.filter((t) => !hurt.has(t.id)));
    if (t) { await press(r, t.id); assert.equal(r.text(t.name), "was\n", where); }
  });
});

test("TA7: whatever time Git takes, only a start gives up early, and says so: the end and a taking back have the minutes they need, and are recorded", { ...posix, timeout: 120000 }, async () => {
  // Each Git takes EACH milliseconds, by the clock. How long all took, and how many there were, is in FILE.
  const slow = `data:text/javascript,${encodeURIComponent('import cp from "node:child_process"; import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; const { spawn } = cp, now = Date.now; let more = Number(process.env.GONE), n = 0; Date.now = () => now() + more; cp.spawn = (...a) => { more += Number(process.env.EACH); n++; return spawn(...a); }; syncBuiltinESMExports(); process.on("exit", () => fs.writeFileSync(process.env.FILE, JSON.stringify({ more, n })));')}`;
  const count = {}; // how many Gits each command asks
  const go = async (total) => {
    const r = repo({ a: "a\n" }), FILE = `${r.root}.slow`, where = JSON.stringify(total);
    // The clock goes on from one command to the next: `gone`. The Gits of one take `all` milliseconds together.
    let gone = 0;
    const then = () => ({ load: [ahead(gone)] });
    const asks = async (name, data, all) => { const res = await tell(name, data, { load: [slow], more: { EACH: String(Math.ceil(all / (count[name] ?? 1))), GONE: String(gone), FILE } }), took = JSON.parse(fs.readFileSync(FILE, "utf8")); count[name] ??= took.n; gone = took.more; return res; };
    const first = await asks("start", { cwd: r.root, terminal: "t7", agent: "x", title: "" }, total.start);
    if (total.start > 25000) assert.deepEqual([first.slow, first.error], [true, "这个文件夹太大，扫描超时"], where);
    const id = first.id ?? await begin(r, then());
    r.put("a", "agent\n");
    const end = await asks("end", { root: r.root, id }, total.end);
    assert.deepEqual([end.error, end.files], [undefined, 1], where);
    const { sure } = await plan(r, id, [], then()), b = await asks("back", { root: r.root, id, agents: [], sure }, total.back);
    assert.deepEqual([b.error, b.files, r.text("a")], [undefined, 1, "a\n"], `${where}: ${JSON.stringify(b)}`);
    const rows = await kept(r, then());
    assert.ok(rows.every((x) => !x.begun && !x.stuck) && rows[0].kind === "back", where);
  };
  await go({ start: 1, end: 1, back: 1 });
  const d = dice(1);
  await lanes([5000, 40000].map((start) => ({ start, end: 20000 + d.n(100000), back: 20000 + d.n(100000) })), go);
});

test("TA8: Finder tags stay on each file that has some, however many files there are, however long their paths and whatever the environment holds", { skip: process.platform !== "darwin" && "Finder tags", timeout: 120000 }, async () => {
  const TAG = "com.apple.metadata:_kMDItemUserTags";
  await lanes([1, 2], async (seed) => {
    const d = dice(seed), dir = Array.from({ length: seed === 2 ? 4 : 1 + d.n(3) }, () => d.one(["a".repeat(200), "长".repeat(66), "a b ".repeat(50).trim()])).join("/"), many = seed === 2 ? 620 : 50 + d.n(200), names = Array.from({ length: many }, (_, i) => `${dir}/${i}.txt`), where = `seed ${seed}: ${many} files with paths of ${Buffer.byteLength(dir)} bytes`;
    const r = repo(Object.fromEntries(names.map((n) => [n, "a\n"]))), tagged = names.filter(() => d.chance(0.05));
    const t = await turn(r, () => { for (const n of names) r.put(n, "turn\n"); for (let i = 0; i < tagged.length; i += 100) execFileSync("/usr/bin/xattr", ["-w", TAG, "red", ...tagged.slice(i, i + 100).map((n) => r.at(n))]); });
    await takeBack(r, t.id, { more: { PAD: "x".repeat(seed === 2 ? 600000 : d.n(250000)) } }); // a command line and the environment share a million bytes
    const said = Array.from({ length: Math.ceil(many / 100) }, (_, i) => spawnSync("/usr/bin/xattr", [...names.slice(i * 100, i * 100 + 100).map((n) => r.at(n)), "/dev/null"], { encoding: "utf8" }).stdout).join("\n"), has = names.filter((n) => said.includes(`${r.at(n)}: ${TAG}`));
    assert.deepEqual([r.text(names[0]), has], ["a\n", tagged], where);
  });
});

test("TA9: among files that look alike, whatever was renamed, deleted or made anew since, a change is only taken out of the file it was made in", posix, async () => {
  await lanes([1, 2, 3, 4, 5, 6, 7, 20], async (seed) => {
    const d = dice(seed), look = Array.from({ length: 24 }, (_, i) => `line ${i}`), r = repo(Object.fromEntries(["a", "b", "c", "e"].map((n) => [n, `${n}\n${look.join("\n")}\n`]))), said = [`seed ${seed}`];
    let nth = 0;
    // The agent writes into the first lines, the person into the last: what both changed can be put together.
    const was = disk(r.root), work = (who, from) => {
      for (const n of Object.keys(disk(r.root))) {
        // One file that can't be put together stops all of it: so mostly they are.
        const act = was[n] && was[n] !== disk(r.root)[n] && d.chance(0.8) ? "edit" : d.one(["edit", "edit", "rename", "delete", "copy", "nothing"]), text = r.text(n), changed = () => { const all = text.split("\n"); all[from + d.n(8)] = `${who} ${++nth}`; return all.join("\n"); };
        said.push(`${who} ${act} ${n}`);
        if (act === "edit") r.put(n, changed()); else if (act === "copy") r.put(`${who}${++nth}`, changed()); else if (act === "rename") fs.renameSync(r.at(n), r.at(`${who}${++nth}`)); else if (act === "delete") fs.unlinkSync(r.at(n));
      }
    };
    const { id } = await turn(r, () => work("agent", 1)), now = disk(r.root);
    work("person", 14);
    const here = disk(r.root), want = bare(here), no = [];
    for (const n of Object.keys({ ...was, ...now })) if (was[n] !== now[n]) { const then = three(now[n], here[n], was[n]); if (then === null) no.push(n); else if (then === undefined) delete want[n]; else want[n] = then; }
    const p = await plan(r, id), where = said.join("; ");
    assert.deepEqual(p.blocked.map((b) => b.path).sort(), no.sort(), where);
    if (!p.stop && p.files.length) await ask("back", { root: r.root, id, agents: [], sure: p.sure });
    assert.deepEqual(disk(r.root), p.stop ? here : want, where);
  });
});

test("TA10: whatever a killed Git or a crash left in the store, the next turn is recorded, no other one is lost, and old ones still go from the disk", posix, async () => {
  const LEFT = ["packed-refs.lock", "HEAD.lock", "config.lock", "refs/turns/7-t1.lock", "refs/turns/7-t1", "HEAD", "config", "objects/info/alternates"];
  await lanes(LEFT.map((name, i) => [name, i + 1]), async ([name, seed]) => {
    const d = dice(seed), r = repo({ a: "a\n" }), made = [], full = path.join(r.store(), name), where = `seed ${seed}: ${name}`, one = async () => { const t = await turn(r, () => r.put("a", `${d.next()}\n`)); assert.equal(t.files, 1, where); made.unshift(t.id); };
    await one();
    // From an hour ago, so that nobody is at it any more.
    fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, ""); const at = new Date(Date.now() - HOUR); fs.utimesSync(full, at, at);
    if (d.chance(0.5)) await one();
    assert.deepEqual((await kept(r)).map((t) => t.id), made, where);
    for (const ms of [7 * DAY + 60000, 8 * DAY + 120000]) await ask("trim", { root: r.root, store: r.store(), base: r.root }, { load: [ahead(ms)] });
    const there = (file, read) => { try { return String(read(path.join(r.store(), file))); } catch { return ""; } };
    for (const id of made) assert.ok(!`${there("refs/turns", fs.readdirSync)} ${there("packed-refs", fs.readFileSync)}`.includes(id), `${where}: an old turn is still there`);
  });
});
