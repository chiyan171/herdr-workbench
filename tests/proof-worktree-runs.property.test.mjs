// New worktrees on their way to an agent with a task (worktree-runs.js), with every command that can fail, every moment Herdr can be
// killed at, and a person who retries or skips. The real class runs; git, Herdr and the disk are an object.
import { test } from "node:test";
import { BIG, Wrong, finds, holds, load, search } from "./state-search.mjs";

const G = globalThis.__runs = { W: null }, FILE = "overlay/mods/agent-orchestrator/worktree-runs.js", W = "const W = () => globalThis.__runs.W;";
const STUBS = {
  herdr: `${W} export const exec = (...a) => W().exec(...a), notify = (n) => { W().told.push(n.title); }, setShared = () => {}, spaces = () => W().spaces.map((id) => ({ id, active: true })), terminals = () => W().terms.map((address) => ({ address })), machines = () => [], window = () => ({ platform: "darwin" });`,
};
const calm = () => new Promise(setImmediate);
const copy = (x) => structuredClone(x);

/** What is outside of Herdr stays when it is killed: the worktrees, spaces, terminals, queued tasks and the file. */
class World {
  constructor(module, runs) {
    Object.assign(this, { module, file: null, spaces: [], terms: [], told: [], made: {}, agents: {}, setups: {}, tasks: {}, waiting: [], full: false, runs });
  }
  start() {
    const life = this.life = {}, cx = { spawn: (fn) => { fn(cx); }, notify() {}, sleep: () => new Promise((r) => setImmediate(r)) };
    this.cx = cx;
    this.waiting = [];
    const alive = () => (life === this.life ? null : new Promise(() => {})); // what a killed Herdr still wanted to do never comes
    this.host = { unread: new Set(), profilesStore: { profiles: [{ id: "p", name: "Claude", command: "claude", args: [] }] },
      saveStore: async (_name, get) => { await alive(); if (this.full) return { ok: false, error: "ENOSPC" }; this.file = JSON.stringify(get()); return { ok: true }; },
      queueTask: (run) => this.command(`task ${run.id}`, () => { this.tasks[run.id] = (this.tasks[run.id] ?? 0) + 1; }) };
    this.ctl = new this.module.WorktreeRuns(this.host);
    this.ctl.store = this.module.parseWorktrees(this.file);
  }
  /** One that changes something waits until the search says how it goes. */
  command(name, effect) { return new Promise((resolve, reject) => { const c = { name, go: (how) => { this.waiting.splice(this.waiting.indexOf(c), 1); if (how === "fails") return reject(new Error(`${name} failed`)); const out = effect(); if (how === "goes well") resolve(out); } }; this.waiting.push(c); }); }
  exec(bin, args) {
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const failed = (p) => p.catch((e) => ({ code: 1, stdout: "", stderr: e.message }));
    if (bin === "herdr-app") {
      const { space, folder, argv, name } = JSON.parse(args[2]), id = folder.slice(1);
      return failed(this.command(`${args[1]}${argv ? (name === "Claude" ? " for the agent" : " for the setup") : ""} ${id}`, () => {
        const made = { space: space ?? `s${this.spaces.length}`, terminal: `t${this.terms.length}` };
        if (!space) this.spaces.push(made.space);
        this.terms.push(made.terminal);
        const what = argv && (name === "Claude" ? this.agents : this.setups);
        if (what) what[id] = (what[id] ?? 0) + 1;
        return ok(JSON.stringify(made));
      }));
    }
    if (args.includes("symbolic-ref")) { const id = args[2].slice(1); return ok(this.made[id] ? id : ""); }
    if (args.includes("add")) { const at = args.indexOf("add"), dir = args.slice(at).find((a) => a.startsWith("/")), id = dir.slice(1); return failed(this.command(`worktree add ${id}`, () => { this.made[id] = (this.made[id] ?? 0) + 1; return ok(); })); }
    if (args.includes("--get")) return ok("0");
    if (args.includes("rev-parse")) return ok(args.includes("--git-path") ? "/f" : args.at(-1).startsWith("refs/heads/r") && !this.made[args.at(-1).slice(11).split("^")[0]] ? "" : "c0");
    return ok();
  }
}

function model(module, { runs = 1, group = false, setup = true, can }) {
  async function play(steps) {
    const w = G.W = new World(module, runs), used = {}, asked = {};
    w.start();
    if (setup) w.ctl.store.setups[module.setupKey("/main", null)] = "npm i";
    w.ctl.op({ act: "new", runs: Array.from({ length: runs }, (_, i) => ({ id: `r${i}`, branch: `r${i}`, path: `/r${i}`, cwd: "/main", main: "/main", on: null, name: "Claude", profile: "p", task: "do it", step: "new", base: "main", ...(group && { group: "g" }) })) }, w.cx);
    await settle(w);
    for (const step of steps) {
      const fail = (why) => { throw new Wrong(why, step); }, [what, id] = step.split(": "), command = w.waiting.find((c) => c.name === id);
      used[what] = (used[what] ?? 0) + 1;
      if (["goes well", "fails"].includes(what)) command.go(what);
      else if (what === "killed") w.start();
      else if (what === "killed as it ends") { command.go("unseen"); w.start(); }
      else if (what === "disk") w.full = !w.full;
      else {
        const run = w.ctl.store.runs.find((r) => r.id === id);
        (asked[id] ??= []).push(run.step);
        w.ctl.op({ act: what, id }, w.cx);
        if (what === "again") w.ctl.op({ act: what, id }, w.cx); // a double click
      }
      if (what.startsWith("killed")) w.ctl.resume(w.cx);
      await settle(w);
      for (let i = 0; i < runs; i++) {
        const r = `r${i}`, again = (s) => (asked[r] ?? []).filter((x) => x === s).length;
        if ((w.made[r] ?? 0) > 1) fail(`${r} has two worktrees`);
        if ((w.agents[r] ?? 0) > 1 + again("agent")) fail(`${r} has two agents`);
        if ((w.tasks[r] ?? 0) > 1 + again("task")) fail(`the task of ${r} is sent twice`);
        if ((w.setups[r] ?? 0) > 1 + again("setup")) fail(`the setup of ${r} runs twice`);
        const run = w.ctl.store.runs.find((x) => x.id === r);
        if (!run) { if (w.made[r]) fail(`${r} was made and is not in the list`); continue; }
        if (run.step === "done" && !(w.made[r] && w.agents[r] && w.tasks[r])) fail(`${r} counts as done and is not`);
        if (!w.waiting.length && run.step !== "done" && !run.error) fail(`${r} stands still at "${run.step}", and nothing says so`);
      }
    }
    return { w, used, asked };
  }
  // Until it waits for a command, or for nothing.
  async function settle(w) { for (let i = 0; i < 12; i++) await calm(); }
  async function next({ steps, used, waits, wrongs, full }) {
    const all = [], left = (k) => (used[k] ?? 0) < (can[k] ?? 0);
    for (const name of new Set(waits)) { all.push(`goes well: ${name}`); for (const k of ["fails", "killed as it ends"]) if (left(k)) all.push(`${k}: ${name}`); }
    if (left("killed")) all.push("killed");
    if (left("disk")) all.push("disk");
    for (const [id, step] of wrongs) { if (left("again")) all.push(`again: ${id}`); if (left("skip") && step === "setup") all.push(`skip: ${id}`); }
    const out = [];
    for (const step of all) {
      const to = [...steps, step], { w, used: u, asked } = await play(to);
      out.push([step, { steps: to, used: u, waits: w.waiting.map((c) => c.name), wrongs: w.ctl.store.runs.filter((r) => r.error).map((r) => [r.id, r.step]),
        state: [w.file?.replace(/setup\.r\w+/g, ""), JSON.stringify(w.ctl.store.runs).replace(/setup\.r\w+/g, ""), w.waiting.map((c) => c.name), w.made, w.agents, w.setups, w.tasks, w.spaces.length, w.full, u, asked] }]);
    }
    return out;
  }
  return { start: { steps: [], used: {}, waits: ["worktree add r0"], wrongs: [], state: [] }, next, key: (s) => JSON.stringify(s.state) };
}

const REAL = await load(FILE, { stubs: STUBS });
const ONE = { can: { fails: 2, killed: 1, "killed as it ends": 1, again: 3, skip: 1 } };
const DISK = { can: { fails: 1, "killed as it ends": 1, disk: 2, again: 2 } };
const TWO = { runs: 2, group: true, setup: false, can: { fails: 1, killed: 1, "killed as it ends": 1, again: 2 } };
const run = (module, bounds, depth) => search({ ...model(module, bounds), depth });

test("PT1: one worktree: it is made once, and its setup, agent and task come once, unless the person asks again", async (t) => {
  holds(t, "one", await run(REAL, ONE, BIG ? 11 : 7));
});
test("PT2: the same with a disk that is full at times", async (t) => {
  holds(t, "a full disk", await run(REAL, DISK, BIG ? 10 : 7));
});
test("PT3: two agents with one task", async (t) => {
  holds(t, "two", await run(REAL, TWO, BIG ? 8 : 5));
});
test("PT0: each of these rules, broken on purpose, is noticed", async () => {
  const broken = async (what, from, to, bounds, depth) => finds(what, await run(await load(FILE, { stubs: STUBS, change: [[from, to]] }), bounds, depth));
  await broken("a step goes on by itself after a kill", "if (run.doing) this.failed(", "if (false) this.failed(", ONE, 7);
  await broken("a double click on retry begins twice", "if (run.error) this.again(run, cx);\n    } else if (act === \"again\" && run?.error) {", "if (run.error) this.again(run, cx);\n    } else if (act === \"again\") {", ONE, 7);
  await broken("a step begins that could not be noted", "if (!saved.ok && !this.host.unread", "if (false && !this.host.unread", DISK, 7);
});
