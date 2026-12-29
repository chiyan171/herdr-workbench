// SE1-SE11: the names, pins, archive and trash of sessions, and the transcripts themselves, on this computer and on an SSH
// machine: what a person did stays, at any moment, with any failure, and only the session that was meant is erased.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { buildSessionRows } from "../overlay/mods/session-manager/core.js";
import { applySessionOp, pruneTrashDir } from "../overlay/mods/session-manager/session-ops.mjs";
import { collectSessions } from "../overlay/mods/session-manager/session-index.mjs";
import { runBatchDelete, runClose, runDelete } from "../overlay/mods/session-manager/space-sessions.mjs";
import { runSaveStateAction } from "../overlay/mods/session-manager/session-suspend.mjs";
import { AGENTS, NAMES, makeDesk, noTime } from "./agent-desk.mjs";
import { dice } from "./fuzz-rng.mjs";

const SM = path.join(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/session-manager");
const posix = { skip: process.platform === "win32" };
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-files-")));
process.on("exit", () => { open(ROOT); fs.rmSync(ROOT, { recursive: true, force: true }); });
/** Every folder can be written again. */
function open(dir) { try { fs.chmodSync(dir, 0o755); for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) open(path.join(dir, e.name)); } catch {} }
const run = (cmd, args, env) => new Promise((done) => execFile(cmd, args, { env: { PATH: process.env.PATH, ...env }, timeout: 60000 }, (e, stdout, stderr) => done({ code: e ? 1 : 0, stdout, stderr })));

let homes = 0;
/** A home with `n` Claude sessions, and how the lists of this computer and of an SSH machine are changed and read. */
function home(d, n = 0) {
  const at = path.join(ROOT, `h${++homes}`), app = path.join(at, ".config/herdr-app"), data = path.join(app, "data/session-manager"), ids = Array.from({ length: n }, () => d.uuid());
  fs.mkdirSync(data, { recursive: true });
  const h = {
    at, data, ids, file: {},
    claude(id, dir = d.pick(["-w-app", "-w-my-app", "-home-me"])) {
      const file = path.join(at, ".claude/projects", dir, `${id}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ type: "user", cwd: `/${dir.slice(1).replace("-", "/")}`, sessionId: id, entrypoint: "cli", message: { role: "user", content: `about ${id}` } })}\n`);
      // Beside some of them stands a folder with what the subagents did.
      if (d.chance(0.5)) { fs.mkdirSync(file.slice(0, -6)); fs.writeFileSync(path.join(file.slice(0, -6), "sub.json"), id); }
      return (h.file[id] = file);
    },
  };
  for (const id of ids) h.claude(id);
  const cache = path.join(data, "cache.json"), records = path.join(data, "overrides.json"), py = [path.join(SM, "remote-agent.py")], env = { HOME: at };
  h.here = {
    records, trash: path.join(data, "trash"),
    op: (action, items, more) => applySessionOp({ overridesPath: records, cachePath: cache, action, payload: { items, ...more }, homeDir: at }),
    apart: async (action, items, more) => { const r = await run(process.execPath, [path.join(SM, "session-ops.mjs"), records, cache, action, JSON.stringify({ items, ...more })], env); if (r.code) throw new Error(r.stderr.trim().split("\n").pop()); return JSON.parse(r.stdout); },
    list: () => collectSessions({ homeDir: at, outJsonPath: cache, force: true }),
  };
  const remote = async (...args) => { const r = await run("python3", [...py, ...args], env); if (r.code) throw new Error(r.stderr.trim().split("\n").pop()); return JSON.parse(r.stdout); };
  h.ssh = { records: path.join(at, ".config/herdr-session-manager/overrides.json"), trash: path.join(at, ".config/herdr-session-manager/trash"), op: (action, items, more) => remote("op", action, JSON.stringify({ items, ...more })), list: () => remote("index", "box", "2000") };
  h.ssh.apart = h.ssh.op;
  return h;
}
const SIDES = ["here", "ssh"];
/** All files under `dir` with what is in them. */
const tree = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort().map((f) => [path.relative(dir, f), fs.readFileSync(f, "utf8")]) : []);
const claude = (ids) => ids.map((id) => ({ agent: "claude", id }));
/** What a person sees of each session. */
const seen = ({ sessions, trashed }, ids) => Object.fromEntries(ids.map((id) => { const s = sessions.find((x) => x.id === id), t = trashed.find((x) => x.id === id), r = s ?? t; return [id, r && { title: r._hasCustomTitle || /^N\d/.test(r.title) ? r.title : "", pinned: Boolean(r.pinned), archived: Boolean(r.archived), trash: Boolean(t) }]; }));
/** The same by the rules, for the sessions `m`. */
function act(m, action, ids, title) {
  for (const id of ids) {
    const s = m[id];
    if (action === "rename") s.title = title;
    if (/^(un)?pin$/.test(action)) s.pinned = action === "pin";
    if (/^(un)?archive$/.test(action)) s.archived = action === "archive";
    if (action === "delete") s.trash = true;
    if (action === "restore") s.trash = false;
  }
}

for (const side of SIDES) test(`SE1: (${side}) whatever is renamed, pinned, archived, deleted and put back in whatever order, each session is listed as it was left, and its file is back in its place`, posix, async () => {
  for (let i = 0; i < (side === "here" ? 12 : 1); i++) {
    const seed = 20274000 + i, d = dice(seed), h = home(d, 5), m = h[side], model = Object.fromEntries(h.ids.map((id) => [id, { title: "", pinned: false, archived: false, trash: false }])), log = [];
    const before = tree(path.join(h.at, ".claude/projects")).map(([f]) => f);
    for (let k = 0; k < (side === "here" ? 14 : 7); k++) {
      const action = d.pick(["rename", "pin", "unpin", "archive", "unarchive", "delete", "delete", "restore"]), can = h.ids.filter((id) => model[id].trash === (action === "restore")), ids = d.some(can).slice(0, 3), title = `N${k} name`;
      if (!ids.length) continue;
      log.push([action, ...ids.map((id) => h.ids.indexOf(id))].join(" "));
      assert.deepEqual((await m.op(action, claude(ids), { title })).failed, [], `seed ${seed}: ${log}`);
      act(model, action, ids, title);
      assert.deepEqual(seen(await m.list(), h.ids), model, `seed ${seed}: ${log}`);
    }
    // One id came to be there again: a restore does not write over it.
    const gone = h.ids.filter((id) => model[id].trash), [again] = gone;
    if (again) {
      fs.writeFileSync(h.file[again], "newer");
      assert.deepEqual((await m.op("restore", claude([again]))).failed, claude([again]), `seed ${seed}: ${log}`);
      assert.equal(fs.readFileSync(h.file[again], "utf8"), "newer", `seed ${seed}: ${log}`);
      fs.rmSync(h.file[again]);
    }
    // Put back one by one: that of one leaves the others in the trash.
    for (const id of d.shuffle(gone)) {
      await m.op("restore", claude([id]));
      model[id].trash = false;
      assert.deepEqual(seen(await m.list(), h.ids), model, `seed ${seed}: ${log}, then back ${h.ids.indexOf(id)}`);
    }
    assert.deepEqual(tree(path.join(h.at, ".claude/projects")).map(([f]) => f), before, `seed ${seed}: ${log}`);
  }
});

for (const side of SIDES) test(`SE2: (${side}) of actions at the same moment none undoes another`, posix, async () => {
  for (let i = 0; i < 2; i++) {
    const seed = 20274100 + i, d = dice(seed), h = home(d, 8), m = h[side], model = Object.fromEntries(h.ids.map((id) => [id, { title: "", pinned: false, archived: false, trash: false }]));
    const jobs = h.ids.map((id, k) => [d.pick(["rename", "pin", "archive", "delete"]), id, `N${k} name`]);
    await Promise.all(jobs.map(([action, id, title]) => m.apart(action, claude([id]), { title })));
    for (const [action, id, title] of jobs) act(model, action, [id], title);
    assert.deepEqual(seen(await m.list(), h.ids), model, `seed ${seed}: ${jobs.map((j) => j[0])}`);
  }
});

for (const side of SIDES) test(`SE3: (${side}) damaged records are named and never written over, and all is there once they are repaired`, posix, async () => {
  for (let i = 0; i < (side === "here" ? 25 : 2); i++) {
    const seed = 20274200 + i, d = dice(seed), h = home(d, 4), m = h[side];
    await m.op("rename", claude([h.ids[0]]), { title: "N1 name" });
    await m.op("pin", claude([h.ids[1]]));
    await m.op("delete", claude([h.ids[2]]));
    const good = fs.readFileSync(m.records, "utf8"), was = seen(await m.list(), h.ids);
    const bad = d.pick([good.slice(0, d.int(good.length - 2)), good.slice(1 + d.int(9)), "", "[]", "null", good.replace(/"(titles|pinned|deleted|archived)": \{/, '"$1": 3, "x": {'), "\0".repeat(good.length)]);
    fs.writeFileSync(m.records, bad);
    const told = `seed ${seed}: ${JSON.stringify(bad.slice(0, 80))}`, l = await m.list();
    assert.ok(l.damaged.includes(m.records), told);
    assert.equal(l.sessions.length, 3, `${told}: the sessions themselves are listed`);
    for (const action of side === "here" ? ["rename", "pin", "archive", "delete", "restore"] : [d.pick(["rename", "pin", "delete"])]) {
      await assert.rejects(async () => m.op(action, claude([h.ids[3]]), { title: "x" }), (e) => e.message.includes(m.records), `${told}, ${action}`);
      assert.equal(fs.readFileSync(m.records, "utf8"), bad, `${told}, ${action}`);
    }
    fs.writeFileSync(m.records, good);
    assert.deepEqual(seen(await m.list(), h.ids), was, told);
  }
});

/** The databases and files of the five agents, with a session `id` of `agent` in them. */
function store(h, agent, id) {
  const p = (...x) => path.join(h.at, ...x), put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, text); return f; };
  const db = (file, sql, ...params) => { fs.mkdirSync(path.dirname(file), { recursive: true }); const c = new DatabaseSync(file); for (const s of sql) c.exec(s); const [q, ...v] = params; if (q) c.prepare(q).run(...v); c.close(); return file; };
  if (agent === "claude") { put(p(".claude/history.jsonl"), `{"sessionId":"${id}"}\n`); h.claude(id); return { dir: path.dirname(h.file[id]), files: [h.file[id]] }; }
  if (agent === "pi") { const f = put(p(".pi/agent/sessions/--w-app--", `2026_${id}.jsonl`), `{"type":"session","id":"${id}","cwd":"/w/app"}\n`); return { dir: path.dirname(f), files: [f] }; }
  if (agent === "codex") {
    const f = put(p(".codex/sessions/2026", `rollout-${id}.jsonl`), "{}\n");
    put(p(".codex/session_index.jsonl"), `{"id":"${id}"}\n`);
    return { dir: path.dirname(f), files: [f], db: db(p(".codex/state_5.sqlite"), ["CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT)"], "INSERT INTO threads VALUES (?, ?)", id, f), table: ["threads", "id"] };
  }
  if (agent === "antigravity") {
    const f = put(p(".gemini/antigravity-cli/conversations", `${id}.pb`), "x");
    return { dir: path.dirname(f), files: [f], db: db(p(".gemini/antigravity-cli/conversation_summaries.db"), ["CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT, title TEXT)"], "INSERT INTO conversation_summaries VALUES (?, 't')", id), table: ["conversation_summaries", "conversation_id"] };
  }
  return { files: [], db: db(p(".local/share/opencode/opencode.db"), ["CREATE TABLE IF NOT EXISTS session_v2 (id TEXT PRIMARY KEY, title TEXT)", "CREATE TABLE IF NOT EXISTS session_message (session_id TEXT, data TEXT)"], "INSERT INTO session_v2 VALUES (?, 't')", id), table: ["session_v2", "id"] };
}
const rows = (s, id) => { if (!s.db) return 0; const c = new DatabaseSync(s.db, { readOnly: true }); try { return c.prepare(`SELECT count(*) AS n FROM ${s.table[0]} WHERE ${s.table[1]} = ?`).get(id).n; } finally { c.close(); } };

for (const side of SIDES) test(`SE4: (${side}) a session is erased whole, or it says why and can be erased later; the others stay`, posix, async () => {
  // At once: a database that is in use is waited for, for seconds.
  await Promise.all(Array.from({ length: side === "here" ? 6 : 5 }, async (_, i) => {
    const seed = 20274300 + i, d = dice(seed), h = home(d), m = h[side], agent = NAMES[i % NAMES.length], id = d.uuid(), other = d.uuid(), s = store(h, agent, id), o = store(h, agent, other);
    const why = !s.dir || i === 1 ? "busy" : "folder", trashed = agent === "claude" && (i > 0 || side === "ssh"), told = `seed ${seed}: ${agent}, ${why}${trashed ? ", in the trash" : ""}`;
    if (trashed) await m.op("delete", claude([id]));
    const purge = () => m.op("purge", [{ agent, id, source_path: trashed ? "" : s.files[0] ?? "" }]);
    // Its transcript, what its subagents did, its rows: wherever they are by now.
    const left = () => tree(h.at).filter(([f]) => f.includes(id)).length + rows(s, id);
    let lock = null, shut = "";
    if (why === "busy") { lock = new DatabaseSync(s.db); lock.exec("BEGIN IMMEDIATE"); }
    else { shut = trashed ? path.dirname(path.join(m.trash, tree(m.trash).find(([f]) => f.endsWith(".jsonl"))[0])) : s.dir; fs.chmodSync(shut, 0o555); }
    const bad = await purge();
    if (lock) { lock.exec("ROLLBACK"); lock.close(); } else fs.chmodSync(shut, 0o755);
    assert.equal(bad.ok, false, told);
    assert.ok(rows(s, id) + s.files.filter((f) => fs.existsSync(f)).length + tree(m.trash).filter(([f]) => f.endsWith(`${id}.jsonl`)).length >= (s.db ? 1 : 0) + s.files.length, `${told}: what it is listed by is still there`);
    const good = await purge();
    assert.equal(good.ok, true, `${told}: ${JSON.stringify(good)}`);
    assert.equal(left(), 0, told);
    assert.equal(o.files.filter((f) => fs.existsSync(f)).length + rows(o, other), o.files.length + (o.db ? 1 : 0), `${told}: the other one`);
  }));
});

test("SE5: deleting an open session erases what the agent says it had open, and nothing when that is another one or unknown", posix, async () => {
  await noTime(() => Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const seed = 20274400 + i, d = dice(seed), h = home(d), agent = d.pick(["claude", "codex", "pi"]), a = AGENTS[agent], [now, old, other] = [d.uuid(), d.uuid(), d.uuid()], at = Object.fromEntries([now, old, other].map((id) => [id, store(h, agent, id)]));
    const desk = makeDesk(), silent = d.chance(0.2), launch = d.pick(["", old, now]), t = desk.add({ address: "t1", agent, argv: [a.bin, ...(launch ? a.resume(launch) : [])], id: silent ? "" : now, busy: d.chance(0.3), direct: d.chance(0.3), rc: d.int(3) });
    const asked = d.pick([now, old, ""]), told = `seed ${seed}: ${agent} started as ${launch || "new"}, now ${silent ? "nothing" : "another"}, asked for ${asked === now ? "that" : asked ? "the one before" : "none"}`;
    const item = { address: "t1", agent, id: asked, key: asked ? `${agent}:${asked}` : "", hasSpaceGuard: true }, more = { dataDir: h.data, homeDir: h.at, runner: desk.runner, killFn: desk.kill };
    const batch = d.chance(0.5), r = batch ? await runBatchDelete({ ...more, payload: { items: [item] } }) : await runDelete({ ...more, payload: item });
    const there = (id) => at[id].files.every((f) => fs.existsSync(f)), yes = !silent && (!asked || asked === now);
    assert.equal(batch ? r.deleted.length === 1 : r.ok, yes, `${told}: ${JSON.stringify(r)}`);
    assert.deepEqual([there(now), there(old), there(other)], [!yes, true, true], told);
    assert.equal(t.fg, null, told);
    // It is named, so that the person can be asked about that one.
    if (!yes && !silent) assert.equal((batch ? r.failed[0] : r).now.id, now, told);
  })));
});

test("SE6: the trash gives back space, oldest first, and never what was deleted in the last ten minutes", () => {
  for (let i = 0; i < 60; i++) {
    const seed = 20274500 + i, d = dice(seed), dir = path.join(ROOT, `trash-${seed}`), now = 1.9e12, MIN = 60000, max = 50 + d.int(400);
    const ages = Array.from({ length: d.int(12) }, () => d.pick([d.int(10), 11 + d.int(3000), 9000 + d.int(5000)]) * MIN), size = new Map();
    for (const age of new Set(ages)) { const f = path.join(dir, String(now - age)); fs.mkdirSync(f, { recursive: true }); size.set(age, d.int(150)); fs.writeFileSync(path.join(f, "s.jsonl"), "x".repeat(size.get(age))); }
    pruneTrashDir(dir, { now, maxBytes: max });
    const left = new Set(fs.existsSync(dir) ? fs.readdirSync(dir).map((n) => now - Number(n)) : []), all = [...size.keys()].sort((a, b) => a - b), told = `seed ${seed}: ${all.map((a) => `${a / MIN}m ${size.get(a)}b`)}, at most ${max}; left ${[...left].map((a) => a / MIN)}`;
    const sum = (xs) => xs.reduce((n, a) => n + size.get(a), 0);
    for (const a of all) if (a < 10 * MIN) assert.ok(left.has(a), told);
    for (const a of left) assert.ok(a <= 7 * 24 * 60 * MIN, told);
    if (sum([...left]) > max) assert.ok([...left].every((a) => a < 10 * MIN), told);
    // Nothing went for want of space that would have had some.
    for (const a of all) if (!left.has(a) && a <= 7 * 24 * 60 * MIN) assert.ok(sum(all.filter((b) => b <= a)) > max, told);
  }
});

test("SE7: putting the list in order reads each session a few times, however many there are", () => {
  for (let i = 0; i < 6; i++) {
    const seed = 20274600 + i, d = dice(seed), n = 200 + d.int(1500);
    let reads = 0;
    const sessions = Array.from({ length: n }, () => { const at = new Date(1.7e12 + d.int(1e10)).toISOString(); return { id: d.uuid(), agent: "claude", title: `about ${d.int(99)}`, directory: `/w/${d.int(5)}`, turns: 3, get timestamp() { reads++; return at; } }; });
    buildSessionRows({ sessions, scope: "all" });
    assert.ok(reads <= 8 * n, `seed ${seed}: ${n} sessions, ${reads} reads`);
  }
});

test("SE8: a power cut right after any change leaves the records whole", async () => {
  const { writeFileSync, renameSync } = fs, unsaved = new Set(), lost = [];
  // Until it is flushed, what was written is in memory only; the new name may be on the disk before it.
  fs.writeFileSync = (f, data, how) => { if (how?.flush && typeof data !== "string") unsaved.delete(f); else unsaved.add(f); return writeFileSync(f, data, how); };
  fs.renameSync = (a, b) => { if (unsaved.has(a)) lost.push(path.basename(b)); return renameSync(a, b); };
  try {
    for (let i = 0; i < 10; i++) {
      const seed = 20274700 + i, d = dice(seed), h = home(d, 3), log = [];
      for (let k = 0; k < 6; k++) {
        log.push(d.pick(["rename", "pin", "archive", "delete", "restore"]));
        await h.here.op(log.at(-1), claude(d.some(h.ids)), { title: `N${k}` });
        assert.ok(!lost.includes("overrides.json"), `seed ${seed}: ${log}`);
      }
      runSaveStateAction({ suspendedPath: path.join(h.data, "suspended.json"), payload: { machine: d.pick(["", "box"]), snapshot: { entries: [{ address: "t1", sessionId: d.uuid(), resumeCommand: "claude" }] } } });
      assert.ok(!lost.includes("suspended.json"), `seed ${seed}`);
    }
  } finally { Object.assign(fs, { writeFileSync, renameSync }); }
});

test("SE9: each program does the same through folders that are links as by its real path", posix, async () => {
  const names = fs.readdirSync(SM).filter((n) => n.endsWith(".mjs") && /process\.argv\[1\]/.test(fs.readFileSync(path.join(SM, n), "utf8")) && n !== "session-daemon.mjs");
  assert.ok(names.length >= 6, names.join());
  await Promise.all(names.map(async (name, i) => {
    const seed = 20274700 + i, d = dice(seed), h = home(d, 1), links = path.join(ROOT, `links${i}`), top = path.join(links, d.hex(4));
    fs.mkdirSync(links);
    // A link to the folder itself, to one above it, or a link to a link.
    const up = d.pick(["", "..", "../.."]), rest = path.relative(path.join(SM, up), SM);
    fs.symlinkSync(path.join(SM, up), top);
    const by = d.chance(0.5) ? `${top}-2` : top;
    if (by !== top) fs.symlinkSync(top, by);
    const args = name === "session-index.mjs" ? ["out.json", "50"] : d.pick([["a"], ["a", "b", "c"], ["a", "list", "{}", "{}"]]);
    const does = async (program, k) => {
      const cwd = path.join(links, `cwd${k}`);
      fs.mkdirSync(cwd);
      const r = await new Promise((done) => execFile(process.execPath, [program, ...args], { cwd, env: { PATH: process.env.PATH, HOME: h.at }, timeout: 60000 }, (e, stdout, stderr) => done({ code: e?.code ?? 0, stdout, stderr })));
      const stderr = r.stderr.replace(/^\(node:\d+\) (\[MODULE_TYPELESS_PACKAGE_JSON\])/gm, "(node:0) $1");
      return { ...r, stdout: r.stdout.replace(/\d+/g, "0"), stderr, files: tree(cwd).map(([f]) => path.basename(f)) };
    };
    const real = await does(path.join(SM, name), 1), linked = await does(path.join(by, rest, name), 2), told = `seed ${seed}: ${name} ${args} through ${path.join(path.relative(links, by), rest)}`;
    assert.ok(real.code || real.stdout + real.stderr + real.files.join(""), `${told}: it says or does something`);
    assert.deepEqual(linked, real, told);
  }));
});

test("SE10: the queues of machines that are suspended at the same moment are all kept", posix, async () => {
  const d = dice(20274750), h = home(d), file = path.join(h.data, "suspended.json"), on = ["", ...Array.from({ length: 7 }, (_, k) => `box${k}`)];
  await Promise.all(on.map((machine, k) => {
    const id = d.uuid(), req = path.join(h.data, `req${k}.json`);
    fs.writeFileSync(req, JSON.stringify({ machine, snapshot: { suspendedAt: 1, entries: [{ sessionId: id, agent: "claude", address: `t${k}`, resumeCommand: `claude --resume ${id}`, resumeArgv: ["claude", "--resume", id] }] } }));
    return run(process.execPath, [path.join(SM, "session-suspend.mjs"), file, "save-state", req], { HOME: h.at });
  }));
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).byMachine).sort(), [...on].sort());
});

test("SE11: a session that is closed is remembered in its space as the conversation that was on the screen, also after /clear", async () => {
  await noTime(() => Promise.all(Array.from({ length: 60 }, async (_, i) => {
    const seed = 20274850 + i, d = dice(seed), h = home(d), agent = d.pick(NAMES), a = AGENTS[agent], machine = d.pick(["", "box"]), at = machine ? "box/t1" : "t1", [now, old] = [d.uuid(), d.uuid()], launch = d.pick(["", old, now]);
    const desk = makeDesk(), t = desk.add({ address: at, agent, argv: [a.bin, ...(launch ? a.resume(launch) : [])], id: now, above: d.chance(0.3) ? a.exit(d.uuid()) : [] });
    // The sidebar knows it by its start, or not at all; an agent sent back to its shell is asked to quit, one closed for good is ended at once.
    const key = (id) => `${machine ? `${machine}:` : ""}${agent}:${id}`, given = launch && d.chance(0.7) ? key(launch) : "", keepShell = d.chance(0.6), told = `seed ${seed}: ${agent} started as ${launch === now ? "this one" : launch ? "the one before" : "new"}, ${keepShell ? "to its shell" : "closed"}`;
    const r = await runClose({ dataDir: h.data, homeDir: h.at, runner: desk.runner, killFn: desk.kill, payload: { address: at, machine, key: given, space: "s1", force: true, keepShell, title: "Talk" } });
    assert.equal(r.ok, true, `${told}: ${JSON.stringify(r)}`);
    assert.equal(t.fg, null, told);
    const homes = JSON.parse(fs.readFileSync(path.join(h.data, "space-homes.json"), "utf8")).homes;
    assert.deepEqual([Object.keys(homes), r.key], [[key(now)], key(now)], told);
  })));
});
