// The locks that are files. Each function is taken from the real source, and every call to the disk is made a step of its own, so
// that two or three programs can be put in every order. For finish-work.mjs also on two machines, whose disks Mutagen makes alike some time later.
// Some of these find what the lock does NOT keep apart. Such a test fails when the gap is closed: then turn it into a proof.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { finds, holds, search } from "./state-search.mjs";

const G = globalThis.__lock = {};
/** Functions of a module, with a pause before each call to the disk. `given`: what else they use. */
async function steps(file, names, given = "", change = (s) => s) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const text = names.map((name) => source.match(new RegExp(`^(async )?function ${name}\\([^]*?^}`, "m"))[0]).join("\n");
  const slow = change(text).replace(/^(async )?function/gm, "async function").replace(/return \(\) => /g, "return async () => ").replace(/\b(fs\.\w+|process\.kill)\(/g, "await $1(")
    .replace(new RegExp(`(?<!function )\\b(${["text", "stat", "remove", ...names].join("|")})\\(`, "g"), (m, name) => name === "stat" ? "(await stat)(" : `await ${name}(`).replace(/\(await stat\)\(([^)]*\)?)\)\??\.mtimeMs/g, "(await stat($1))?.mtimeMs");
  return import(`data:text/javascript,${encodeURIComponent(`const path = { resolve: (...p) => p.at(-1), dirname: () => "/", join: (...p) => p.join("/") }, now = (name) => new Proxy({}, { get: (_, k) => globalThis.__lock[name][k] }), fs = now("fs"), process = now("process"), Date = now("Date"), os = now("os"), [text, stat, remove] = ["text", "stat", "remove"].map((name) => (...a) => globalThis.__lock[name](...a));\n${given}\n${slow}\nexport { ${names.join(", ")} };`)}`);
}

const gone = (code) => Object.assign(new Error(code), { code });
/** Runs programs, each named by a pid, one step at a time in the order given. `machine(pid)`: which disk is its own. */
class Computers {
  constructor(disks, machine, dead) { Object.assign(this, { disks, machine, dead, now: 1e6, at: new Map(), done: new Map(), pid: 0 }); }
  use() {
    const disk = () => this.disks[this.machine(this.pid)];
    const step = (fn) => (...a) => { const pid = this.pid; return new Promise((resolve, reject) => { this.at.set(pid, () => { this.pid = pid; try { resolve(fn(...a)); } catch (e) { reject(e); } }); }); };
    const read = (f) => disk().get(f) ?? (() => { throw gone("ENOENT"); })();
    const make = (f, text) => { if (disk().has(f)) throw gone("EEXIST"); disk().set(f, { text, mtimeMs: this.now }); };
    const kill = (pid) => { if (this.dead.has(pid)) throw gone("ESRCH"); };
    G.fs = { mkdirSync: step(() => {}), openSync: step((f) => { make(f, ""); return f; }), writeSync: step((f, text) => { disk().get(f) && (disk().get(f).text = text); }), closeSync: step(() => {}), writeFileSync: step(make), readFileSync: step((f) => read(f).text),
      statSync: step((f) => read(f)), unlinkSync: step((f) => { read(f); disk().delete(f); }), rmSync: step((f) => { disk().delete(f); }) };
    G.text = step((f) => disk().get(f)?.text ?? ""); G.stat = step((f) => disk().get(f) ?? { mtimeMs: this.now }); G.remove = G.fs.rmSync;
    const self = this;
    G.process = { get pid() { return self.pid; }, kill: step(kill) };
    G.Date = { now: () => this.now }; G.os = { hostname: () => `host${this.machine(this.pid)}` };
  }
  async calm() { await new Promise((r) => { setImmediate(r); }); }
  start(pid, fn) { this.pid = pid; fn().then((v) => this.done.set(pid, v ?? null), (e) => this.done.set(pid, e)); }
}

/** `take(pid)`: takes the lock and gives a function that lets it go, or fails. Which orders have two at work at once? */
function race({ take, pids, machine = () => 0, dead = [], left = null, sync = false, release = true }) {
  async function play(way) {
    const disks = sync ? [new Map(), new Map()] : [new Map()];
    if (left) for (const d of disks) d.set(left.file, { text: left.text, mtimeMs: 0 });
    const c = new Computers(disks, machine, new Set(dead)), holding = new Set(), release1 = new Map();
    let last = left ? JSON.stringify(left.text) : "null";
    c.use();
    for (const pid of pids) c.start(pid, async () => {
      const free = await take(pid);
      if (!free) return "refused";
      holding.add(pid);
      release1.set(pid, free);
      return "holds";
    });
    await c.calm();
    for (const move of way) {
      if (move === "sync") { // each side that changed since the last time goes to the other; where both did, the first machine's stays
        const now = disks.map((d) => JSON.stringify(d.get(sync)?.text ?? null)), from = now[0] !== last ? 0 : 1;
        if (disks[from].has(sync)) disks[1 - from].set(sync, { ...disks[from].get(sync) }); else disks[1 - from].delete(sync);
        last = now[from];
      } else if (move.startsWith("lets go ")) { const pid = Number(move.slice(8)); holding.delete(pid); c.start(pid, async () => { await release1.get(pid)(); return "ended"; }); release1.delete(pid); }
      else { const go = c.at.get(Number(move)); c.at.delete(Number(move)); go(); }
      await c.calm();
    }
    return { c, holding, release1, disks, last };
  }
  async function next({ way }) {
    const { c, release1 } = await play(way), out = [];
    const moves = [...[...c.at.keys()].map(String), ...(release ? [...release1.keys()].map((pid) => `lets go ${pid}`) : []), ...(sync ? ["sync"] : [])];
    for (const move of moves) {
      const to = [...way, move], after = await play(to);
      const errors = [...after.c.done.values()].filter((e) => e instanceof Error && !e.refused);
      if (errors.length) throw errors[0];
      out.push([move, { way: to, holding: [...after.holding], state: [[...after.holding], after.disks.map((d) => [...d]), after.last, [...after.c.done].map(([p, v]) => [p, v?.refused ? "refused" : v]), pids.map((p) => to.filter((m) => m === String(p)).length)] }]);
    }
    return out;
  }
  return { start: { way: [], holding: [], state: [] }, next, key: (s) => JSON.stringify(s.state), wrong: (s) => (s.holding.length > 1 ? `${s.holding.join(" and ")} both hold the lock` : "") };
}

const BOOT = await steps("overlay/mods/scheduler/scheduler-daemon.mjs", ["acquireBootLock"]);
const boot = { take: () => BOOT.acquireBootLock("/state"), pids: [1, 2, 3] };
const HOST = "const root = '/', must = () => '', stop = (why) => { throw Object.assign(new Error(why), { refused: true }); };";
const FINISH = await steps("scripts/finish-work.mjs", ["takeLock"], HOST);
const LOCK = "herdr-finish.lock", finish = { take: () => FINISH.takeLock(), pids: [1, 2] };
const TURNS = "const HERE = 'here', lockOf = () => '/busy', BUSY = 'busy', repo = { desk: '/desk' }; const Mine = () => `${process.pid} ${HERE}`;";
const turnsOf = (change = (s) => s) => steps("overlay/mods/git-diff/turns.mjs", ["lock", "atIt"], TURNS, (s) => change(s).replaceAll("MINE", "Mine()").replaceAll("throw new Error(BUSY)", "throw Object.assign(new Error(BUSY), { refused: true })"));

test("PL1: the boot lock of the scheduler: one at a time, when nobody left an old one", async (t) => {
  holds(t, "three start at once", await search(race({ ...boot, release: false })));
  // A daemon that was killed while it started leaves its lock. Two that then start at the same moment both take it. PS6 has what comes of it.
  finds("an old lock lets two in", await search(race({ ...boot, pids: [1, 2], left: { file: "/state.boot.lock", text: "9" } })));
});

test("PL2: the finish lock on one machine: one at a time, when nobody left an old one", async (t) => {
  holds(t, "two on one machine", await search(race(finish)));
  finds("an old lock lets two in", await search(race({ ...finish, dead: [9], left: { file: LOCK, text: JSON.stringify({ pid: 9, host: "host0" }) } })));
});

test("PL3: the finish lock on two machines does not keep them apart: each takes it before the other's has arrived", async (t) => {
  const r = await search(race({ ...finish, machine: (pid) => pid - 1, sync: LOCK }));
  finds("two machines hold it", r);
  t.diagnostic(`${r.violation.why}: ${r.violation.steps.join(", ")}`);
});

test("PL4: taking back a turn: one at a time, when nobody left an old lock, and whoever lost it sees that", async (t) => {
  const TURN = await turnsOf(), take = async () => { await TURN.lock({ store: "", desk: "/desk" }); return async () => {}; };
  holds(t, "three at once", await search(race({ take, pids: [1, 2, 3], release: false })));
  const old = race({ take, pids: [1, 2], dead: [9], left: { file: "/busy", text: "9 here" }, release: false });
  finds("an old lock lets two in", await search(old));
  // The file names one of them, and held() compares it before every rename: the other one stops there.
  holds(t, "the lock names whoever is last", await search({ ...old, wrong: (s) => { const file = s.state[1]?.[0]?.[0]; return s.holding.length === 2 && !/^[12] here$/.test(file?.[1].text) ? "no one holds it" : ""; } }));
});

test("PL0: a lock that is not made in one step is noticed", async () => {
  // As it was: two that found no lock both took it.
  const was = await turnsOf((s) => s.replace("for (const last", "if (!atIt(repo)) remove(lockOf(repo));\n  for (const last"));
  finds("a lock is removed that is not old", await search(race({ take: async () => { await was.lock({ store: "", desk: "/desk" }); return async () => {}; }, pids: [1, 2], release: false })));
  const loose = await steps("scripts/finish-work.mjs", ["takeLock"], `${HOST}`, (s) => s.replace("if (alive) stop(", "if (false) stop("));
  finds("a living owner is not respected", await search(race({ take: () => loose.takeLock(), pids: [1, 2] })));
});
