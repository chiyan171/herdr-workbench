// The scheduler's daemon (scheduler-daemon.mjs) in every order its clock, its tasks, the person and crashes can come in. The real
// program runs, with a clock, a disk and processes of its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { BIG, Wrong, finds, holds, load, search } from "./state-search.mjs";

const MIN = 60000, START = Date.UTC(2027, 0, 5, 10, 1), EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const RealDate = Date;
/** Until every promise that can go on has gone on. */
const calm = () => new Promise(process.nextTick);
const G = globalThis.__proof = { W: null };

const W = "const W = () => globalThis.__proof.W;";
const STUBS = {
  "node:fs": `${W}
    const no = (code, p) => { throw Object.assign(new Error(code + " " + p), { code }); }, under = (p) => [...W().files.keys()].filter((f) => f.startsWith(p + "/"));
    const write = (p, data) => { if (p.includes("running.json")) W().blind = W().full; if (W().full) no("ENOSPC", p); W().files.set(p, String(data)); };
    export default { mkdirSync() {}, chmodSync() {}, utimesSync() {}, writeFileSync: write, readFileSync: (p) => W().files.has(p) ? W().files.get(p) : no("ENOENT", p),
      existsSync: (p) => W().files.has(p) || under(p).length > 0, readdirSync: (p) => [...new Set(under(p).map((f) => f.slice(p.length + 1).split("/")[0]))],
      renameSync: (a, b) => { const t = W().files.get(a); if (t === undefined) no("ENOENT", a); W().files.delete(a); W().files.set(b, t); },
      unlinkSync: (p) => W().files.delete(p) || no("ENOENT", p), rmSync: (p) => { W().files.delete(p); }, rm: (p, o, done) => done(), statSync: (p) => no("ENOENT", p) };`,
  "node:http": `${W} export default { createServer: (handler) => (W().handler = handler, { listen: (port, host, done) => done(), address: () => ({ port: 1 }), close() {} }) };`,
  "node:child_process": `${W} export const spawn = (...a) => W().spawn(...a), spawnSync = (...a) => W().spawnSync(...a);`,
  globals: `${W} const R = globalThis.Date, P = globalThis.process;
    export class Date extends R { constructor(...a) { if (a.length) super(...a); else super(W().now); } static now() { return W().now; } }
    export const setTimeout = (fn, ms, ...a) => W().timer(fn, ms, a), clearTimeout = (t) => { if (t) t.off = true; }, setImmediate = (fn) => W().timer(fn, 0, []), setInterval = () => ({ unref() {} }), clearInterval = () => {};
    export const process = { __proto__: P, env: {}, argv: ["node", "test"], execPath: "/node", platform: "linux", get pid() { return W().me; }, on() {}, exit() { W().quit.push(W().me); }, kill: (pid, sig) => W().kill(pid, sig) };`,
};
const daemon = (change = []) => load("overlay/mods/scheduler/scheduler-daemon.mjs", { stubs: STUBS, globals: "Date, setTimeout, clearTimeout, setImmediate, setInterval, clearInterval, process",
  change: [["const running = new Map();", "const running = globalThis.__proof.W.running = new Map();"], ["const held = new Set();", "const held = globalThis.__proof.W.held = new Set();"], ...change] });

const JOB = { id: "j", name: "j", agent: "shell", prompt: "work", cwd: "/", enabled: true, sessionMode: "ephemeral", yolo: true, missedRunGraceMinutes: 7, createdAt: START - 9 * MIN, updatedAt: START - 9 * MIN,
  schedule: { mode: "interval", everyMinutes: 5, daysOfWeek: EVERY_DAY } };
const two = (n) => String(n).padStart(2, "0"), local = (ms) => { const d = new RealDate(ms); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };

class World {
  constructor(module, job) {
    Object.assign(this, { module, me: 7, quit: [], now: START, files: new Map(), timers: [], procs: new Map(), pid: 1000, full: false, log: [], starts: 0, manual: false });
    this.files.set("/d/s/jobs.json", JSON.stringify({ v: 1, jobs: [{ ...JOB, ...job }] }));
    this.once = job.schedule?.mode === "once" ? Math.floor(new RealDate(job.schedule.at.replace(" ", "T")).getTime() / MIN) : 0;
  }
  timer(fn, ms, a) { const t = { at: this.now + ms, fn, a, unref: () => t }; this.timers.push(t); return t; }
  async settle() {
    await calm();
    for (let t; (t = this.timers.find((x) => x.at <= this.now && !x.off));) { this.timers.splice(this.timers.indexOf(t), 1); t.fn(...t.a); await calm(); }
  }
  async boot(stateFile = null) {
    if (this.blind) this.procs.clear(); // on a full disk nothing tells the next daemon what runs, and the tasks run all the same: said in scheduler-daemon.mjs
    this.timers = []; for (const p of this.procs.values()) p.removeAllListeners();
    this.d = await this.module.createSchedulerDaemon({ stateFile, dataRoot: "/d/s", disableTick: true }); await this.settle(); }
  spawn(bin) {
    if (bin !== "sh") return new EventEmitter(); // a notice of the system
    if (this.dies) throw new Dead();
    if ([...this.procs.values()].length) throw this.broken ??= new Wrong("two runs of one task at once");
    const p = Object.assign(new EventEmitter(), { pid: ++this.pid, exitCode: null, signalCode: null, born: this.now, stdin: null });
    for (const s of ["stdout", "stderr"]) p[s] = Object.assign(new EventEmitter(), { setEncoding() {} });
    this.procs.set(p.pid, p);
    this.starts++;
    this.began?.();
    return p;
  }
  spawnSync(bin, args) { const p = this.procs.get(Number(args.at(-1))); return { stdout: p ? new RealDate(p.born).toUTCString().replace(" GMT", "") : "" }; }
  kill(pid, sig) { if (pid >= 7 && pid <= 10) return; // the daemons
    if (!this.procs.has(Math.abs(pid))) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); if (sig === "SIGTERM") this.timer(() => this.gone(1), 10, []).dies = true; }
  gone(code) {
    const [p] = this.procs.values();
    if (!p) return;
    this.procs.delete(p.pid);
    p.exitCode = code; p.emit("exit", code); p.emit("close", code);
  }
  async end(code) {
    this.gone(code);
    this.now += 1000; // whoever polls sees it
    await this.settle();
  }
  async ask(path, body) {
    const res = { writeHead() {}, end() { this.writableEnded = true; } }, data = Buffer.from(JSON.stringify(body));
    await this.handler({ method: "POST", url: path, headers: { host: "127.0.0.1", "x-sched-token": this.d.token }, on: (e, fn) => { if (e === "data") fn(data); else if (e === "end") fn(); } }, res);
    await this.settle();
  }
  get job() { return JSON.parse(this.files.get("/d/s/jobs.json")).jobs[0]; }
  records() { return (this.files.get("/d/s/runs/j.jsonl") ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l)); }
  due(slot) { return this.once ? slot === this.once : new RealDate(slot * MIN).getUTCMinutes() % 5 === 0; }
}
class Dead extends Error {}

/** `can`: the actions besides ticks, and how often each at most. */
function model(module, { job = {}, ticks = [1, 4, 20], can = {} }) {
  /** What must hold of the program's answer to a step. `g` is what an onlooker knows. */
  async function play(steps) {
    const w = G.W = new World(module, job), g = { on: true, since: Math.floor(JOB.updatedAt / MIN), served: 0, ran: {}, last: 0, queued: null, used: {}, back: 0 };
    let from = "";
    // Also kept: the program catches what a spawn throws.
    const fail = (why) => { throw w.broken ??= new Wrong(why, steps.at(-1)); };
    w.began = () => {
      if (from === "person") return;
      if (from === "end" && g.queued === -1) return; // the person clicked
      if (!g.on) fail("a task that is switched off runs");
      if (from === "end" && g.queued == null) fail("a run nobody asked for");
      const cur = Math.floor(w.now / MIN);
      let slot = from === "end" ? g.queued : cur;
      if (from !== "end") while (!w.due(slot)) if (--slot < cur - 200) fail("a run for no time of the schedule");
      if (from === "end") { delete g.ran[slot]; g.queued = null; }
      if (g.ran[slot]) fail(`the run of ${local(slot * MIN).slice(-5)} starts a second time`);
      g.ran[slot] = "yes";
    };
    await w.boot();
    for (const step of steps) {
      const [kind, arg] = step.split(" "), n = Number(arg);
      g.used[kind] = (g.used[kind] ?? 0) + 1;
      if (["tick", "back", "dies"].includes(kind)) {
        w.now += (kind === "back" ? -n : n) * MIN;
        const cur = Math.floor(w.now / MIN);
        // The clock was wrong: the times after now come anew, and what ran before now nobody can tell, so nothing is owed.
        if (g.last > cur + 5) { g.ran = {}; g.last = g.served = cur - 1; g.since = cur; }
        else if (kind === "back") g.served = Math.max(g.served, g.last); // set right by a few minutes: they are not run again
        from = "end"; // of a run whose time was over meanwhile
        await w.settle();
        const was = [w.starts, w.records().length, Boolean(w.running.get("j")?.queued)];
        w.dies = kind === "dies";
        from = "tick";
        try { w.d.tick(); } catch (e) { if (!(e instanceof Dead)) throw e; }
        from = "end";
        await w.settle();
        w.dies = false;
        const queued = Boolean(w.running.get("j")?.queued), did = w.starts > was[0] || w.records().length > was[1] || queued !== was[2];
        if (queued && !was[2]) { g.queued = cur; while (!w.due(g.queued)) g.queued--; g.ran[g.queued] = "queued"; }
        if (did) g.last = g.served = cur;
        const waits = w.once && (w.running.has("j") || was[2]) || w.running.get("j")?.queued;
        if (kind !== "dies" && !did && !w.full && !waits && g.on && w.job.enabled) for (let s = cur; s >= Math.max(cur - JOB.missedRunGraceMinutes, g.since, g.served + 1); s--) if (w.due(s) && !g.ran[s]) fail(`nothing says what became of the run of ${local(s * MIN).slice(-5)}`);
        if (kind === "dies") { g.served = Math.max(g.served, w.job.lastTriggeredSlot); await w.boot(); g.last = w.job.lastTriggeredSlot; } // it is gone, and starts nothing twice
      } else if (kind === "ends") {
        from = "end";
        const q = g.queued;
        await w.end(n);
        if (q != null && !g.on) g.queued = null;
        if (q > 0 && g.on && g.ran[q] !== "yes") fail("a run that was queued never starts");
        g.queued = null;
      } else if (kind === "crash" || kind === "quit") {
        const q = w.running.get("j")?.queued, told = w.records().length, ending = w.timers.some((x) => x.dies && !x.off); // out of time at this very moment
        if (arg === "all") w.procs.clear();
        if (kind === "quit") { from = "quit"; await w.ask("/shutdown", {}); for (let i = 0; i < 5; i++) { w.now += 100; await w.settle(); } }
        await w.boot();
        g.last = w.job.lastTriggeredSlot;
        g.served = Math.max(g.served, g.last);
        if (w.procs.size) { from = "end"; } else if (q && !w.full && !ending && !/排/.test(w.records().slice(told).map((r) => r.summary).join())) fail("a run that was queued is gone, and nothing says so");
        if (!w.procs.size) g.queued = null;
      } else if (kind === "switch") { g.on = !g.on; g.since = Math.floor(w.now / MIN); await w.ask("/jobs/toggle", { id: "j", enabled: g.on }); }
      else if (kind === "run") { from = "person"; await w.ask("/jobs/run", { id: "j" }); if (w.running.get("j")?.queued) g.queued ??= -1; }
      else if (kind === "full") w.full = !w.full;
      if (w.broken) throw Object.assign(w.broken, { step });
    }
    return { w, g };
  }
  const left = (g, kind) => (g.used[kind] ?? 0) < (can[kind] ?? 0);
  async function next({ steps, g, alive }) {
    const all = [...ticks.map((n) => `tick ${n}`), ...(alive ? ["ends 0", "ends 1"] : [])];
    if (left(g, "back")) all.push("back 3", "back 10");
    if (left(g, "dies")) all.push("dies 4");
    if (left(g, "quit")) all.push("quit");
    if (left(g, "crash")) all.push("crash", ...(alive ? ["crash all"] : []));
    for (const kind of ["switch", "run", "full"]) if (left(g, kind)) all.push(kind);
    const out = [];
    for (const step of all) {
      const to = [...steps, step], { w, g } = await play(to);
      const { lastTriggeredSlot, enabled, updatedAt, noticedAt } = w.job;
      out.push([step, { steps: to, g, alive: w.procs.size, state: [w.now, lastTriggeredSlot, enabled, updatedAt, noticedAt, w.procs.size, [...w.running].map(([id, r]) => [r.queued, r.manual, r.until, Boolean(r.proc?.leftOver)]), [...w.held], w.full, g] }]);
    }
    return out;
  }
  return { start: { steps: [], g: { used: {} }, alive: 0, state: [] }, next, key: (s) => JSON.stringify(s.state) };
}

const REAL = await daemon();
const RUNS = { can: { crash: 1, dies: 1, quit: 1, full: 2 } }, SKIP = { ...RUNS, job: { overlapPolicy: "skip" } }, QUEUE = { ...RUNS, job: { overlapPolicy: "queue" } };
const PERSON = { job: { overlapPolicy: "queue" }, ticks: [1, 4], can: { switch: 2, run: 1 } };
const CLOCK = { ticks: [1, 4, 20], can: { back: 2, crash: 1 } };
const ONCE = { job: { schedule: { mode: "once", at: local(START + 3 * MIN) } }, ticks: [1, 20], can: { crash: 1, dies: 1, run: 1, full: 2, back: 1 } };
const run = (module, bounds, depth) => search({ ...model(module, bounds), depth });

for (const [id, what, bounds, deep] of [["PS1", "overlap skipped", SKIP, 5], ["PS2", "overlap queued", QUEUE, 5], ["PS3", "switched off and on, and run by hand", PERSON, 6], ["PS4", "the clock put back", CLOCK, 5], ["PS5", "a one-time task", ONCE, 5]]) {
  test(`${id}: each time of a task runs once at most, and what does not run is said (${what})`, async (t) => {
    holds(t, what, await run(REAL, bounds, BIG ? deep + 2 : deep));
  });
}

/** Daemons at work on the same files, as the race for an old boot lock allows (PL1), that tick in the order `order`: the runs of one time, and who is left. */
async function daemons(module, order) {
  const w = G.W = new World(module, {}), all = new Map();
  for (let pid = 7; pid < 7 + order.length; pid++) { w.me = pid; await w.boot("/d/s/daemon.json"); all.set(pid, w.d); }
  let runs = 0;
  w.spawn = (bin) => { if (bin === "sh") runs++; return Object.assign(new EventEmitter(), { pid: 0, stdout: new EventEmitter(), stderr: new EventEmitter() }); };
  w.now = START + 4 * MIN;
  for (const i of order) { w.me = 7 + i; if (!w.quit.includes(w.me)) all.get(w.me).tick(); await w.settle(); }
  return { runs, left: [...all.keys()].filter((pid) => !w.quit.includes(pid)) };
}
const orders = (list) => (list.length < 2 ? [list] : list.flatMap((x) => orders(list.filter((y) => y !== x)).map((rest) => [x, ...rest])));
test("PS6: of two to four daemons that all started, in whatever order they tick, only the last one stays, and a time runs once", async () => {
  for (const n of [2, 3, 4]) for (const order of orders([...Array(n).keys()])) assert.deepEqual(await daemons(REAL, order), { runs: 1, left: [6 + n] }, `order ${order}`);
  assert.equal((await daemons(await daemon([["if (replaced()) { close(true); return; }", ""]]), [0, 1])).runs, 2, "without that each time runs twice");
});
test("PS0: each of these rules, broken on purpose, is noticed", async () => {
  const broken = async (what, from, to, bounds, depth) => finds(what, await run(await daemon([[from, to]]), bounds, depth));
  await broken("a time is not noted before its run starts", "for (const { job } of due) job.lastTriggeredSlot = curSlot;", "", SKIP, 4);
  await broken("a run starts although nothing can be saved", "for (const { job, before } of due) job.lastTriggeredSlot = before;\n      return;", "", SKIP, 6);
  await broken("a missed time is not caught up", "for (let s = curSlot - 1; s >= oldest; s--)", "for (; false;)", SKIP, 4);
  await broken("a few minutes back run a time again", "if (job.lastTriggeredSlot > curSlot + 5)", "if (job.lastTriggeredSlot > curSlot)", CLOCK, 5);
  await broken("a task that is switched off still runs", "(job?.enabled || queued === \"person\")", "true", PERSON, 4);
  await broken("a run that was queued goes without a word", "for (const [jobId, { queued }] of running) stopRun", "const queued = false; for (const jobId of running.keys()) stopRun", QUEUE, 3);
  await broken("a full disk leaves the task running for good", "} finally { if (watched) endRun(jobId); }", "if (watched) endRun(jobId); } finally {}", QUEUE, 4);
  await broken("a one-time task that failed runs again", " || at <= job.lastTriggeredSlot", "", ONCE, 5);
});
