// Runs the real controller of agent-orchestrator (queue, restarts, worktrees) in a world of its own: a clock, a disk, agents,
// git and Herdr that are slow, fail, close and come back, and a person and other mods who click twice, late and out of order.
// One seed gives one run, always the same. What a run must never show is in World.check() and World.settle().
//   FUZZ_CASES=5000 FUZZ_FROM=1 node --test tests/agent-orchestrator-fuzz.property.test.mjs   more runs, from that seed on
//   FUZZ_SEED=123 node --test …                                                               one run, with its actions, sends and queues
// A run that failed is made as short as it goes and printed. Put its seed into REPLAY when it is fixed.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mulberry32 } from "./fuzz-rng.mjs";

// Seeds that once failed. They give the same run as long as script() and World take their random numbers in the same order.
const REPLAY = [8, 18, 20, 41, 53, 63, 75, 99, 109, 132, 141, 179, 181, 244, 389, 391, 418, 440, 482, 696, 1047, 1056, 1258, 1446, 1478, 1684, 1747, 2073, 2548, 3819, 4619, 4983, 5369, 7549, 7775, 9858,
  15173, 17907, 18921, 19833, 25428, 32758, 37474, 40105, 42032, 53940, 54542, 55874, 62901, 63225, 76389, 89853, 97446, 126141, 136283, 165641, 190120, 242665, 441312, 1000027, 1000104, 1000172, 1000290, 1000590, 1001188, 1001484, 1001844, 1002030, 1005408, 1007554, 1028437, 1065227, 1085395, 1087146, 1123061, 1151646, 1174928, 1233480, 3001166, 3002202, 3004917, 3005758];
const CASES = Number(process.env.FUZZ_CASES || 300), FROM = Number(process.env.FUZZ_FROM || 1_000_001);
const LIMITS = 1_000_000; // runs with a seed above it have usage limits too; those below stay as they were
const TYPING = 4_000_000; // above this one the person also types for a long time, and agents draw a suggestion into an empty box

const G = globalThis.__aoFuzz = { w: null };
globalThis[Symbol.for("herdr.nodeBin.v1")] = "node";
globalThis[Symbol.for("herdr.toolBins.v1")] = new Map([["hc", "hc"]]);
const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const w = "const W = () => globalThis.__aoFuzz.w;";
const herdr = `${w}
  export const appHome = () => "/h", home = () => "/home", checking = () => false, keys = () => [], theme = () => ({}), focused = () => null, props = () => ({}), panes = () => [];
  export const window = () => ({ platform: "macos" }), terminals = () => W().terminals(), machines = () => W().machines, spaces = () => W().spaces;
  export const shared = (k) => W().shared[k] ?? null, setShared = (k, v) => { W().shared[k] = v; }, notify = (n) => { W().notes.push(n); }, run = () => {};
  export const openOverlay = () => {}, closeOverlay = () => {}, nextCommand = () => new Promise(() => {}), exec = (...a) => W().exec(...a), hc = (a) => W().exec("hc", a);
  export const writeTextFile = (p, text, was) => W().io(() => { if ((W().disk.get(p) ?? null) !== was) throw new Error("the file changed"); W().write(p, text); });`;
const kit = `const el = () => new Proxy(() => {}, { get: (_t, k) => k === "then" ? undefined : () => el(), apply: () => el() });
  export class View {} class F { value() { return ""; } set_value() {} on() {} focus() {} release() {} }
  export const div = el, v_flex = el, h_flex = el, svg = el, Scrollbar = { vertical: el, horizontal: el }, ScrollHandle = { new: el }, Input = { new: el }, Textarea = Input, InputState = { new: () => new F() }, TextareaState = InputState, v_virtual_list = el;`;
const fsp = `${w}
  const gone = (p) => { if (!W().disk.has(p)) throw new Error("ENOENT " + p); };
  export const mkdir = async () => {}, access = (p) => W().io(() => gone(p)), readFile = (p) => W().io(() => { gone(p); if (W().locked === p) throw new Error("EACCES"); return W().disk.get(p); });
  export const unlink = (p) => W().io(() => { W().disk.delete(p); }), writeFile = async (p, text) => { await W().io(() => W().write(p, text.slice(0, text.length / 2))); await W().io(() => W().write(p, text)); }; // not at once, as on a real disk`;
const stubs = { herdr, "gpui-kit": kit, "gpui-base": kit, "fs/promises": fsp };
const hooks = registerHooks({ resolve: (spec, ctx, next) => (stubs[spec] && ctx.parentURL?.includes("/overlay/") ? { url: url(stubs[spec]), shortCircuit: true } : next(spec, ctx)) });
after(() => hooks.deregister());
const { default: Orchestrator } = await import("../overlay/mods/agent-orchestrator/main.js");
const { aheadOf, beforeRemoval, isWholeQueueStore } = await import("../overlay/mods/agent-orchestrator/queue-core.js");
const { setupKey } = await import("../overlay/mods/agent-orchestrator/worktree-runs.js");

const QUEUES = "/h/data/agent-orchestrator/queues.json", QOP = "agent-orchestrator.queue-op", LOCKS = "session-manager.restarting";
const START = 1_800_000_000_000, ADDRS = ["t1", "t2", "box/t1"];
const MAIN = "/r/demo", token = (text) => /#\d+#/.exec(text)?.[0];
/** Until every promise that can go on has gone on. Asked for from a promise, a tick comes after all of them; setImmediate takes ten times as long. */
const calm = () => new Promise(process.nextTick);
class Broken extends assert.AssertionError { constructor(message) { super({ message }); } }
/** Kept in the world as well: thrown out of an exec(), it lands in a catch of the app and looks like a send that failed. */
const must = (ok, what) => { if (!ok) throw G.w.broken ??= new Broken(what); };

class World {
  constructor(seed) {
    this.rng = mulberry32(seed ^ 0x5bd1e995);
    this.now = START; this.gen = 0; this.seq = 0; this.events = []; this.trace = [];
    this.disk = new Map(); this.shared = {}; this.notes = []; this.crashes = [];
    this.slow = this.rng() < 0.3; this.full = false; this.faults = true;
    this.machines = [{ name: null, layout: "ready" }, { name: "box", layout: "ready" }];
    this.limits = seed > LIMITS; this.typing = seed > TYPING; this.pids = 0;
    this.terms = new Map(ADDRS.map((a) => [a, this.agent()]));
    this.texts = 0; this.items = new Map(); // what became of each prompt, by the #n# in its text
    this.paused = new Map(); this.pausedAt = new Map(); this.wasPaused = new Set(); this.holds = []; this.undo = null;
    this.clicked = {}; this.spaces = []; this.trees = new Map(); this.runs = new Map(); this.config = new Map(); this.made = 0; this.starts = {};
  }
  // `stop`: until when a limit cuts its turns off. `says`: until when its session file says so, since `saidAt`. `mute`: until when nothing can be read.
  agent() { return { created: this.now, state: "live", status: "idle", draft: "", shell: false, turn: 1, got: [], pid: 10 * ++this.pids, stop: 0, says: 0, saidAt: 0, mute: 0 }; }
  terminals() { return [...this.terms].filter(([a]) => this.layout(a) === "ready").map(([address, t]) => ({ address, title: address, created_ms: t.created, state: t.state, status: t.shell ? "" : t.status, turn: t.turn, pid: t.pid, foreground: { pid: t.busy ? t.pid + 1 : t.pid }, program: { agent: !t.shell, shell: t.shell, ...(this.limits && !t.shell && { key: "claude" }) } })); }
  layout(a) { return this.machines.find((m) => m.name === (a.includes("/") ? a.slice(0, a.lastIndexOf("/")) : null))?.layout; }

  // ---- time
  at(ms, fn, gen = null) {
    const e = { t: this.now + ms, n: ++this.seq, fn, gen };
    let i = this.events.length;
    while (i > 0 && (this.events[i - 1].t < e.t || (this.events[i - 1].t === e.t && this.events[i - 1].n < e.n))) i--;
    this.events.splice(i, 0, e); // the next one is last
  }
  later(ms, fn = () => {}) { const gen = this.gen; return new Promise((ok, no) => this.at(ms, () => { try { ok(fn()); } catch (e) { no(e); } }, gen)); }
  io(fn) { return this.later(this.faults && this.rng() < (this.slow ? 0.2 : 0.02) ? 500 + this.rng() * 4000 : 1 + this.rng() * 8, fn); }
  write(p, text) { if (this.full) throw new Error("ENOSPC"); this.disk.set(p, text); }
  async to(t) {
    while (this.events.length && this.events.at(-1).t <= t) {
      const e = this.events.pop();
      this.now = Math.max(this.now, e.t);
      if (e.gen !== null && e.gen !== this.gen) continue; // it belonged to an app that is gone
      e.fn();
      await calm();
      this.check();
    }
    this.now = t;
  }

  // ---- the app
  boot() {
    const gen = this.gen, cx = {
      notify() {}, focus_handle: () => ({ focus() {} }), bind_keys() {}, sleep: (ms) => this.later(ms),
      spawn: (fn) => { Promise.resolve().then(() => fn(cx)).catch((e) => { if (gen === this.gen) this.crashes.push(e); }); },
      timer: { after() {}, every: (ms, fn) => { const beat = () => { fn(cx); this.at(ms, beat, gen); }; this.at(ms, beat, gen); } },
    };
    this.app = new Orchestrator();
    this.app.init({}, cx);
  }
  store() { return this.app.queueStore.byTerminal; }
  onDisk() {
    const text = this.disk.get(QUEUES);
    if (text !== this.readText) {
      const all = JSON.parse(text ?? '{"byTerminal":{}}');
      must(isWholeQueueStore(all), "the app wrote a queue file that it takes for a damaged one");
      Object.assign(this, { readText: text, readAs: all.byTerminal });
    }
    return this.readAs ?? {};
  }
  say(...what) { this.log?.push(`${((this.now - START) / 1000).toFixed(2)}   ${what.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ")}`); }
  op(op) {
    this.say("op", op);
    this.shared[QOP] = [...(this.shared[QOP] ?? []), { ...op, seq: this.now }];
  }

  // ---- hc, git and Herdr
  exec(cmd, args = []) {
    const quick = 5 + this.rng() * 40, slow = this.faults && this.rng() < 0.05 ? 3000 * this.rng() : 0;
    if (args.some((a) => String(a).endsWith("agent-send.mjs"))) return this.send(args.slice(2), quick + slow);
    if (cmd === "git") return this.later(quick + slow, () => this.git(args));
    must(cmd !== "hc" || ["get", "read", "ls"].includes(args[0]), `keys go to a terminal one by one: hc ${args.join(" ")}`); // its command menu would take them
    if (args[2] === "limits") return this.later(quick + slow, () => {
      const t = [...this.terms.values()].find((x) => x.pid === Number(args[3]));
      if (!t || t.mute > this.now) { if (t && this.rng() < 0.5) throw new Error("took longer than 15 s"); return { code: 0, stdout: "", stderr: "" }; }
      const quota = t.says ? JSON.stringify({ type: "assistant", quotaLimits: { status: "rejected", resetsAt: Math.ceil(t.says / 1000) } }) : "", cut = t.stop > this.now;
      return { code: 0, stdout: `${quota}\n${t.known ? JSON.stringify({ fiveHour: cut ? 100 : 20, fiveHourResets: cut ? t.stop : this.now + 90000, sevenDay: 30, sevenDayResets: this.now + 9e8 }) : ""}`, stderr: "" };
    });
    if (cmd === "herdr-app") return this.herdr(args[1], JSON.parse(args[2]), quick + slow);
    return this.later(quick + slow, () => {
      const read = args.includes("read") || args.some((a) => String(a).endsWith("typed-screen.mjs")), addr = args.find((a) => this.terms.has(a)), t = this.terms.get(addr);
      if (!t || this.layout(addr) !== "ready") return { code: 1, stdout: "", stderr: "no such terminal" };
      if (read) return { code: 0, stdout: `done\n❯ ${t.draft || (args.includes("read") && t.hint) || ""}\n`, stderr: "" }; // only typed-screen.mjs knows a suggestion
      return { code: 0, stdout: JSON.stringify({ address: addr, state: t.state, status: t.shell ? null : { state: t.status }, turn: t.turn, foreground: { name: t.shell ? "zsh" : "claude" } }), stderr: "" };
    });
  }
  async send([limit, states, addr, text], ms) {
    const no = (kind) => ({ code: 1, stdout: "", stderr: JSON.stringify({ error: { kind, message: kind, said: kind } }) });
    const refused = () => { const t = this.terms.get(addr); return !t || t.shell || !states.split(",").includes(t.status) ? no("status_mismatch") : null; };
    if (text === undefined) return this.later(ms, () => refused() ?? { code: 0, stdout: "", stderr: "" }); // it only looks
    this.say("send to", addr, text);
    const item = this.items.get(token(text)), held = this.store()[addr], claimed = held?.inFlightItem?.dispatchedAt ?? this.now;
    if (item) {
      const since = Math.max(item.asked, item.uncertain ?? 0);
      must(!item.uncertain || item.asked > item.uncertain, `${item.id} is sent again although nobody knows whether it had arrived, and nobody asked for it`);
      must(!item.got || item.asked > item.gotAt, `${item.id} is sent a second time`);
      const byHand = item.asked >= claimed - 30000 && item.now;
      must(byHand || !(this.paused.get(addr) < claimed), `${item.id} is sent by itself from a queue the person has paused`);
      must(byHand || !item.created || item.asked > item.moved || this.terms.get(addr)?.created === item.created, `${item.id} is sent to another terminal than it was queued for`);
    }
    must(!item || item.state !== "removed" || claimed <= item.removedAt + 1000, `${item?.id} was deleted and is sent`);
    const to = this.terms.get(addr), flight = held?.inFlightItem;
    if (item && this.limits && !item.now) {
      const waits = item.wait && item.waitAt < claimed - 1000; // a click that comes too late is said, see main.js
      must(!waits || flight?.wait?.at + 60000 <= this.now, `${item.id} waits for the limit, and is sent although it has not reset (${JSON.stringify(flight?.wait)})`);
      must(!waits || !(to?.stop > this.now) || !(to.known || to.says === to.stop) || to.cutAt > flight.wait.seen || to.mute > flight.wait.seen, `${item.id} waits for the limit, and is sent although a look would have shown another one`);
      must(item.wait || !(to?.says > this.now) || to.saidAt > claimed - 20000 || to.mute > claimed - 20000 || held.toldLimit === Math.ceil(to.says / 1000) * 1000, `${item.id} is sent into a limit that the session's file names`);
    }
    const roll = this.faults ? this.rng() : 1;
    if (item) item.out = true;
    const cut = this.now + Number(limit);
    // Herdr's core holds a text back until 60 s after the person's last key, also when they have deleted theirs, and types it behind what is there then.
    const typed = () => {
      const t = this.terms.get(addr), free = this.typing && t?.key ? t.key + 60000 : 0;
      if (free > this.now) return free < cut ? this.later(free - this.now, typed) : this.later(cut - this.now, () => { if (item) item.out = false; return no("held_up"); });
      must(!this.typing || !t?.draft, `${text.slice(0, 20)} is sent together with what the person was typing in ${addr}`);
      return arrive();
    };
    const arrive = () => {
      if (item) item.out = false;
      const t = this.terms.get(addr), not = refused();
      if (not) return not;
      if (roll < 0.05) return no("held_up"); // the person typed all the time, and nothing arrived
      const arrives = roll > 0.16 || this.rng() < 0.5;
      if (arrives) { t.got.push(text); if (item) { item.got = (item.got ?? 0) + 1; item.gotAt = this.now; } this.turn(t); }
      if (roll < 0.16) { if (item) item.uncertain = this.now; return no(roll < 0.1 ? "timeout" : "agent_left"); } // nobody can tell
      return { code: 0, stdout: '{"started":true}', stderr: "" };
    };
    return this.later(ms + (roll < 0.1 ? 50000 : this.quiet ?? 300), typed);
  }
  turn(t) {
    t.status = "working"; t.turn++; const n = t.turn;
    if (t.stop > this.now) return this.at(300, () => { if (t.turn === n) Object.assign(t, { status: t.quiet ? "idle" : "error", says: t.stop, saidAt: this.now }); });
    if (this.limits) this.at(200, () => { if (t.turn === n) t.says = 0; });
    this.at(500 + this.rng() * 8000, () => { if (t.turn === n && t.status === "working") t.status = "idle"; });
  }
  git(args) {
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" }), no = (stderr = "fatal") => ({ code: 1, stdout: "", stderr }), after_ = (x) => args[args.indexOf(x) + 1];
    if (this.faults && this.rng() < 0.03) return no("fatal: the disk is busy");
    if (args.includes("symbolic-ref")) return this.trees.has(after_("-C")) ? ok(`${this.trees.get(after_("-C"))}\n`) : no();
    if (args.at(-1) === "HEAD^{commit}") return ok(`c${this.trees.size}\n`); // somebody commits all the time
    if (args.includes("--verify")) return no();
    if (args.includes("worktree")) {
      const at = args.indexOf(args.includes("-b") ? "-b" : "add") + 1, path = args.includes("-b") ? args[at + 1] : args[at], from = args[at + 2], r = this.runs.get(path);
      if (r?.group) must((this.starts[r.group] ??= from) === from && from, `the agents of ${r.group} begin at ${this.starts[r.group]} and ${from}`);
      must(!this.trees.has(path) || this.runs.get(path)?.again, `git worktree add runs twice for ${path}`);
      if (this.trees.has(path)) return no("fatal: already exists");
      this.trees.set(path, args.includes("-b") ? args[at] : args[at + 1]);
      return ok();
    }
    if (args.includes("--git-path")) return ok("/r/demo/.git/worktrees/x/herdr-setup\n");
    if (args.includes("--get")) return this.config.has(args.at(-1)) ? ok(`${this.config.get(args.at(-1))}\n`) : no("");
    return ok();
  }
  async herdr(command, args, ms) {
    const r = this.runs.get(args.folder), agent = args.argv?.[0] === "claude";
    return this.later(ms, () => {
      if (this.faults && this.rng() < 0.04) return { code: 1, stdout: '{"error":"no window"}', stderr: "" };
      const address = `n${++this.made}`, space = args.space ?? `sp${this.made}`, t = { ...this.agent(), shell: !agent };
      if (!args.space) this.spaces.push({ id: space, name: args.name, folder: args.folder, machine: null, active: false, tabs: [] });
      this.terms.set(address, t);
      if (agent) {
        must(r.setup === 0 || r.skip || !r.command, `the agent of ${args.folder} starts although its setup has not succeeded (${r.setup})`);
        r.agents = (r.agents ?? 0) + 1;
        must(r.agents <= 1 + (r.again ?? 0), `${args.folder} has ${r.agents} agents after ${r.again ?? 0} retries`);
      } else if (args.argv) {
        const n = r.setups = (r.setups ?? 0) + 1; r.setup = "running"; t.busy = true;
        must(r.setups <= 1 + (r.again ?? 0), `the setup of ${args.folder} runs ${r.setups} times after ${r.again ?? 0} retries`);
        const key = args.argv.find((a) => /^setup\.r/.test(a));
        this.config.set(key, "running");
        const code = this.faults && this.rng() < 0.3 ? 3 : 0;
        this.say("setup of", args.folder, key, "starts, and will end with", code);
        this.at(200 + this.rng() * 20000, () => { t.busy = false; if (this.faults && this.rng() < 0.1) return; this.say("setup of", args.folder, key, "ends"); if (r.setups === n) r.setup = code; this.config.set(key, String(code)); });
      }
      return { code: 0, stdout: JSON.stringify({ space, tab: `tab${this.made}`, terminal: address }), stderr: "" };
    });
  }

  // ---- the person, the agents, the other mods. `a`, `b`, `c`: numbers of the action itself, so that leaving out another one changes nothing here.
  act({ kind, a, b, c, at }) {
    const addr = at ?? ADDRS[Math.floor(a * ADDRS.length)], t = this.terms.get(addr), q = this.store()[addr], shown = q?.items ?? [], item = shown[Math.floor(b * shown.length)];
    const known = (x) => this.items.get(token(x?.text ?? "")), fresh = this.fresh(addr);
    const clicked = (x) => this.shared[QOP]?.some((o) => o.kind === "send-now" && this.store()[o.terminal]?.items.some((i) => i.id === o.itemId && known(i) === x)); // not taken yet: the app is still starting
    const asked = (xs, now = false) => [...xs.map(known), ...(now ? [] : fresh)].filter(Boolean).forEach((x) => Object.assign(x, { now: now || Boolean(x.now) && (this.now - x.asked < 1000 || clicked(x) || Object.values(this.store()).some((e) => known(e.inFlightItem) === x)), asked: this.now, moved: Math.min(x.moved, this.now - 1) }));
    const send = (op) => { this.op(op); if (c < 0.15) this.op({ ...op }); }; // a double click, or the same request a second time
    switch (kind) {
      case "add": {
        const id = `#${++this.texts}#`;
        this.items.set(id, { id, state: "new", created: t?.created, asked: 0, moved: 0 });
        const wait = this.limits && b < 0.2;
        if (wait) Object.assign(this.items.get(id), { wait: true, waitAt: 0 });
        return this.op({ kind: "enqueue", terminal: addr, text: `${c < 0.2 ? "- " : ""}do ${id}`, created: t?.created, wait });
      }
      case "remove": if (item) { this.undo = { terminal: addr, items: [item], ahead: aheadOf(q, shown.indexOf(item)), was: beforeRemoval(q) }; const k = known(item); if (k) Object.assign(k, { state: "removed", removedAt: this.now }); send({ kind: "remove", terminal: addr, itemId: item.id }); } return;
      case "clear": if (shown.length) {
        this.undo = { terminal: addr, items: [...shown], ahead: aheadOf(q, 0), was: beforeRemoval(q) };
        for (const x of shown.map(known)) if (x) Object.assign(x, { state: "removed", removedAt: this.now });
        send({ kind: "clear", terminal: addr, ids: shown.map((x) => x.id) });
      } return;
      case "undo": if (this.undo) { const u = this.undo; this.undo = null; for (const x of u.items.map(known)) if (x) x.state = "back"; for (const x of u.items) if (known(x)) known(x).wait &&= Boolean(x.wait); if (u.was.paused && !u.was.lastError && !this.store()[u.terminal] && !this.fresh(u.terminal).length) this.pause(u.terminal); send({ kind: "put-back", ...u }); } return;
      case "edit": if (item) send({ kind: "edit", terminal: addr, itemId: item.id, text: `${item.text} v${Math.floor(c * 9)}` }); return;
      case "editing": if (item) { this.op({ kind: "editing", terminal: addr, itemId: item.id }); this.at(b * 9000, () => this.op({ kind: "editing", terminal: addr, itemId: null })); } return;
      case "move": if (item) send({ kind: "move", terminal: addr, itemId: item.id, delta: b < 0.5 ? -1 : 1 }); return;
      case "pause": this.pause(addr); return send({ kind: "pause", terminal: addr, paused: true });
      case "resume": if (!q?.paused) return; this.paused.delete(addr); asked([...shown, q.inFlightItem]); return send({ kind: "pause", terminal: addr, paused: false, seen: q.lastError });
      case "sendNow": if (item) { asked([item], true); send({ kind: "send-now", terminal: addr, itemId: item.id, seen: q.lastError }); } return;
      case "give": { const to = ADDRS[Math.floor(b * ADDRS.length)]; if (shown.length && to !== addr) { asked([...shown, q.inFlightItem]); this.paused.delete(addr); send({ kind: "move-queue", terminal: addr, to, seen: q.lastError }); } return; }
      case "compact": return send({ kind: "compact", terminal: addr, preset: "default" });
      case "restart": { // pane-names: a lock, a hold, and a release that may be late, wrong, come twice or never
        const tok = `r${this.seq}`, hold = { addr, tok };
        this.shared[LOCKS] = { ...this.shared[LOCKS], [addr]: { token: tok, expiresAt: this.now + 120000 } };
        this.op({ kind: "restart-hold", terminal: addr, token: tok, ttlMs: 120000 });
        this.holds.push(hold);
        const release = () => {
          const { [addr]: _gone, ...rest } = this.shared[LOCKS] ?? {};
          this.shared[LOCKS] = rest;
          send({ kind: "restart-release", terminal: addr, token: b > 0.95 ? "someone-else" : tok, sameSession: c < 0.7, newTerminal: c > 0.5 && c < 0.7 ? "t2" : null });
          hold.over = b <= 0.95;
          const from = (this.app.ready ? this.store() : this.onDisk())[addr];
          const next = this.shared[QOP]?.find((o) => o.kind === "restart-hold" && o.terminal === addr)?.token; // the app has not seen it yet
          const active = from?.restartHold?.expiresAt > this.now + 1000 ? from.restartHold.token : next ?? from?.restartHold?.token;
          if (hold.over && c > 0.5 && c < 0.7 && addr !== "t2" && active === tok) { // the queue goes with its session, and so does its pause
            for (const x of [...(from?.items ?? []).map(known), ...this.fresh(addr)]) if (x) x.created = null;
            if (this.paused.delete(addr)) this.pause("t2");
            if (this.wasPaused.has(addr)) this.wasPaused.add("t2");
          }
        };
        if (b < 0.1) return; // the mod that restarts is reloaded in the middle
        return this.at(b < 0.8 ? b * 20000 : 100000 + b * 60000, release);
      }
      case "replay": { const h = this.holds.findLast((x) => x.over); if (h) this.op({ kind: "restart-release", terminal: h.addr, token: h.tok, sameSession: b < 0.7, newTerminal: null }); return; }
      case "wait": if (item) { const k = known(item), on = !item.wait; if (k) { Object.assign(k, { wait: on, waitAt: this.now }); (this.clicked[addr] ??= []).push(k); } send({ kind: "wait", terminal: addr, itemId: item.id, on }); } return;
      case "limit": if (t && !t.shell) { // the agent is cut off, for longer than its file says when the week is used up too
        const ms = 20000 + b * 240000;
        Object.assign(t, { stop: this.now + ms, cutAt: this.now, quiet: c < 0.4, known: c < 0.7, mute: c > 0.85 ? this.now + b * 400000 : Math.min(t.mute, this.now) });
        if (c > 0.3 && c < 0.5) this.at(ms, () => { if (this.faults && t.stop <= this.now) Object.assign(t, { stop: this.now + ms, cutAt: this.now }); });
        if (a < 0.7) this.turn(t);
      } return;
      case "work": if (t && !t.shell && t.status !== "working") this.turn(t); return;
      case "ask": if (t && !t.shell) { t.status = "blocked"; t.turn++; this.at(2000 + b * 9000, () => { if (t.status === "blocked") t.status = "idle"; }); } return;
      case "type": if (t && this.typing) {
        if (c < 0.3) { t.hint = "Try fixing the tests"; return; }
        Object.assign(t, { draft: "half a thought", key: this.now });
        return this.at(b * 90000, () => { // they send it, or delete it, which is a key too
          if (!t.draft) return;
          Object.assign(t, { draft: "", key: c < 0.6 ? 0 : this.now });
          if (c < 0.6 && !t.shell) this.turn(t);
        });
      }
        if (t) { t.draft = "half a thought"; this.at(b * 20000, () => { t.draft = ""; }); } return;
      case "quit": if (t) { t.shell = true; this.at(b * 20000, () => { t.shell = false; t.status = "idle"; }); } return;
      case "close": this.terms.delete(addr); if (b < 0.6) this.at(b * 30000, () => { if (!this.terms.has(addr)) this.terms.set(addr, c < 0.5 && t ? t : this.agent()); }); return;
      case "away": this.machines[1].layout = b < 0.5 ? "loading" : "unavailable"; return this.at(c * 30000, () => { this.machines[1].layout = "ready"; });
      case "full": this.full = true; return this.at(b * 6000 * (c < 0.2 ? 20 : 1), () => { this.full = false; });
      case "crash": case "reload": {
        // What is on the disk is what the next start knows. A request nobody has taken yet goes with the app, but not with a reload of the mod.
        this.gen++;
        for (const x of this.items.values()) if (x.state !== "removed" && !x.got && !this.holdsText(this.onDisk(), x.id) && !(kind === "reload" && this.shared[QOP]?.some((o) => o.kind === "enqueue" && o.text.includes(x.id)))) x.state = "never";
        for (const x of this.items.values()) if (x.out) Object.assign(x, { out: false, uncertain: this.now });
        for (const x of this.items.values()) if (x.state === "removed" && (this.holdsText(this.onDisk(), x.id) || this.shared[QOP]?.length)) x.state = "gone";
        const kept = Object.values(this.onDisk()).flatMap((e) => [...e.items, e.inFlightItem].filter(Boolean));
        for (const x of kept) if (known(x)) known(x).wait = Boolean(x.wait);
        if (kind === "reload") for (const o of this.shared[QOP] ?? []) if (o.kind === "wait") { const x = kept.find((y) => y.id === o.itemId); if (x && known(x)) known(x).wait = o.on; }
        if (kind === "crash") this.shared = {};
        // The last clicks go with the app. A disk that takes nothing is a different matter, see check().
        this.paused.clear();
        for (const a of this.wasPaused) if (this.onDisk()[a]?.restartHold?.prevPaused ?? this.onDisk()[a]?.paused) if (!this.onDisk()[a].limited) this.pause(a);
        if (kind === "reload") for (const o of this.shared[QOP] ?? []) {
          if (o.kind === "pause" && o.paused) this.pause(o.terminal);
          else if (o.kind === "pause" || o.kind === "move-queue") this.paused.delete(o.terminal);
          else if (o.kind === "restart-release" && o.newTerminal && o.terminal !== "t2" && this.onDisk()[o.terminal]?.restartHold?.token === o.token && this.paused.delete(o.terminal)) this.pause("t2");
        }
        for (const r of this.runs.values()) if (r.state === "new" && !this.disk.get("/h/data/agent-orchestrator/worktrees.json")?.includes(r.id)) r.state = "never";
        this.undo = null;
        return this.boot();
      }
      case "tree": {
        const command = b < 0.7 ? "make setup" : "", n = this.runs.size + 1, path = `/r/demo-wt-${n}`, id = `wt-${n}`;
        const profile = this.app.profilesStore.profiles.find((p) => p.command === "claude").id;
        // The command is one setting for the repository. It goes along each time: a crash may have taken the first one.
        if (n === 1) this.command = command;
        if (this.command) { this.op({ kind: "worktree", act: "command", key: setupKey(MAIN, null), text: this.command }); }
        const run = (id, path) => ({ id, at: this.now, step: "new", main: MAIN, cwd: MAIN, on: null, pr: null, branch: path.slice(6), path, profile, name: "Claude" });
        if (c < 0.6) {
          this.runs.set(path, { id, state: "new", command: this.command });
          return send({ kind: "worktree", act: "new", runs: [run(id, path)] });
        }
        const runs = Array.from({ length: c < 0.8 ? 2 : 3 }, (_, i) => { // one task for several agents, each with a number of its own here
          const task = `#${++this.texts}#`, at = `${path}-${i}`;
          this.items.set(task, { id: task, state: "new", asked: 0, moved: 0 });
          this.runs.set(at, { id: `${id}-${i}`, state: "new", command: this.command, group: id, task });
          return { ...run(`${id}-${i}`, at), group: id, base: "none", task: `do ${task}`, quiet: i > 0 };
        });
        return send({ kind: "worktree", act: "new", runs });
      }
      case "again": case "skip": case "forget": {
        const list = this.app.worktrees.store.runs, wt = list[Math.floor(b * list.length)], r = wt && this.runs.get(wt.path);
        if (!r) return;
        if (kind === "again") r.again = (r.again ?? 0) + 1; if (kind === "again" && r.task) { const k = this.items.get(r.task); if (k) k.asked = this.now; }
        if (kind === "skip") { r.skip = true; if (wt.error) r.again = (r.again ?? 0) + 1; }
        if (kind === "forget") { if (!wt.error && wt.step !== "done") return; r.state = "forgotten"; }
        return send({ kind: "worktree", act: kind, id: wt.id });
      }
    }
  }

  /** The prompts that are on their way into a queue. */
  fresh(addr) { return (this.shared[QOP] ?? []).filter((o) => o.terminal === addr).flatMap((o) => (o.kind === "enqueue" ? [o] : o.kind === "put-back" ? o.items : [])).map((x) => this.items.get(token(x.text))).filter(Boolean); }

  /** The person wants it to stand still. The app knows with its next tick. */
  pause(addr) { if (this.terms.has(addr)) { this.paused.set(addr, this.now + 1000); this.pausedAt.set(addr, this.terms.get(addr).created); } this.wasPaused.add(addr); }

  // ---- what must always hold
  holdsText(store, id) { return Object.values(store).some((e) => [...(e.items ?? []), e.inFlightItem].some((x) => x?.text.includes(id))); }
  check() {
    if (this.broken) throw this.broken;
    if (this.log) { const now = JSON.stringify(this.store()); if (now !== this.logged) this.say("queues", this.logged = now); }
    if (this.crashes.length) throw new Broken(`an error nobody catches: ${this.crashes[0].stack?.split("\n").slice(0, 3).join(" | ")}`);
    for (this.heard = Math.min(this.heard ?? 0, this.notes.length); this.heard < this.notes.length; this.heard++) {
      const { title, body } = this.notes[this.heard], late = title.startsWith("来不及等了") ? this.clicked[body] ?? [] : [], there = this.store()[body]?.items.map((x) => this.items.get(token(x.text)));
      for (const x of late) if (!there?.includes(x)) x.wait = false;
    }
    const seen = new Set(), store = this.store();
    for (const [addr, e] of Object.entries(store)) {
      must(Boolean(e.inFlight) === Boolean(e.inFlightItem), `${addr}: in flight without an item, or an item without a flight`);
      for (const x of [...e.items, e.inFlightItem].filter(Boolean)) {
        must(!seen.has(x.id), `the item ${x.text} is there twice`);
        seen.add(x.id);
        const k = this.items.get(token(x.text));
        if (k?.state === "new" || k?.state === "never") Object.assign(k, { state: "queued", since: this.now });
      }
    }
    // The pause of an empty queue goes with a terminal that was closed.
    if (this.app.ready && !this.shared[QOP]?.length) for (const [a, at] of this.paused) if (this.now > at && !store[a] && (this.terms.get(a)?.created !== this.pausedAt.get(a) || this.layout(a) === "loading")) this.paused.delete(a);
    for (const wt of this.app.worktrees.store.runs) if (wt.step === "done" && this.runs.has(wt.path)) this.runs.get(wt.path).done = true;
    const disk = this.onDisk();
    for (const x of this.items.values()) if (x.state === "queued" && !x.got) {
      const kept = this.holdsText(disk, x.id);
      must(kept || this.holdsText(store, x.id), `the prompt ${x.id} is gone, and nobody took it away`);
      must(kept || !this.app.ready || this.now - x.since < 30000 || this.shared["agent-orchestrator.files"]?.["queues-unsaved"], `the prompt ${x.id} is not on the disk, and nobody was told`);
    }
  }

  /** The storm is over: everything ends its turn, the person looks at each queue and resumes it. Then every prompt has gone out once, and nothing is left behind. */
  async settle() {
    this.faults = false; this.slow = false; this.full = false;
    this.machines[1].layout = "ready";
    await this.to(this.now + 60000);
    for (const [addr, t] of this.terms) if (!t.shell || ADDRS.includes(addr)) Object.assign(t, { shell: false, status: t.status === "error" && this.store()[addr]?.items[0]?.wait ? "error" : "idle", draft: "", stop: 0, says: 0, mute: 0, known: true });
    for (const a of ADDRS) if (!this.terms.has(a)) this.terms.set(a, { ...this.agent(), known: true });
    await this.to(this.now + 140000); // every lock has run out
    this.shared[LOCKS] = {};
    for (const [addr, e] of Object.entries(this.store())) must(!e.items.length || !e.paused || e.lastError || this.wasPaused.has(addr), `the queue of ${addr} has stopped and does not say why`);
    this.paused.clear();
    for (const at in this.store()) this.act({ kind: "resume", at, c: 1 });
    for (const [addr, t] of this.terms) if (t.status === "error" && !this.store()[addr]?.items[0]?.wait) t.status = "idle"; // the person had a look
    if (this.limits) await this.to(this.now + 500000); // the next look, the reset, and the look after it
    await this.to(this.now + 20000 + this.items.size * 14000);
    for (const [addr, e] of Object.entries(this.store())) must(!e.inFlight && !e.items.length, `the queue of ${addr} never empties: ${JSON.stringify({ inFlight: e.inFlight, items: e.items.length, paused: e.paused, why: e.lastError ?? e.waiting, status: e.lastStatus })}`);
    for (const x of this.items.values()) if (["queued", "back"].includes(x.state)) { must(x.got, `the prompt ${x.id} (${x.state}) never went out`); must(x.got === 1 || x.asked || x.uncertain, `the prompt ${x.id} went out ${x.got} times`); }
    must(!this.app.looking.size && !this.app.compactSending.size, "the controller still waits for a send that is over");
    must(!this.app.unsaved.size && !this.shared["agent-orchestrator.files"]?.["queues-unsaved"], "the disk works again, and the app still says that it does not");
    assert.deepEqual(Object.keys(this.onDisk()).filter((a) => this.onDisk()[a].items.length), [], "the file still has prompts that went out");
    for (const r of this.runs.values()) {
      if (r.state !== "new") continue;
      const wt = this.app.worktrees.store.runs.find((x) => x.id === r.id);
      if (!wt && r.done) continue; // the list keeps the last ones only
      must(wt, `the worktree ${r.id} is not in the list any more, and nobody was told`);
      if (r.task && !wt.error) must(this.items.get(r.task).got, `the agent of ${r.id} never got its task, and the list says that it has`);
      must(wt.error || (wt.step === "done" && r.agents), `the worktree ${r.id} stands still at ${wt.step}, agents ${r.agents ?? 0}, and says nothing`);
    }
  }
}

const KINDS = Object.entries({ add: 24, remove: 4, clear: 3, undo: 4, edit: 3, editing: 3, move: 3, pause: 4, resume: 6, sendNow: 5, give: 3, compact: 3, restart: 6, replay: 3, work: 6, ask: 3, type: 4, quit: 5, close: 4, away: 3, full: 2, crash: 3, reload: 3, tree: 5, again: 4, skip: 3, forget: 2 })
  .flatMap(([kind, n]) => Array(n).fill(kind));
const WITH_LIMITS = [...KINDS, ...Array(8).fill("limit"), ...Array(10).fill("wait")];
function script(seed) {
  const rng = mulberry32(seed);
  let t = rng() < 0.5 ? 0 : 1500; // also before the app has read its files
  const kinds = rng() < 0.04 ? ["tree", "tree", "tree", "again", "skip"] : seed > LIMITS ? WITH_LIMITS : KINDS, most = kinds.length > 9 ? 60 : 120; // more worktrees at once than the list keeps
  return Array.from({ length: 5 + Math.floor(rng() * most) }, () => ({ t: t += rng() < 0.4 ? rng() * 120 : rng() * 9000, kind: kinds[Math.floor(rng() * kinds.length)], a: rng(), b: rng(), c: rng() }));
}

const real = { now: Date.now, random: Math.random };
/** Runs the actions and returns what was broken, or null. */
async function play(seed, actions = script(seed), trace = null) {
  const world = G.w = new World(seed);
  world.log = trace && process.env.FUZZ_SEED ? trace : null;
  Date.now = () => world.now; Math.random = mulberry32(seed + 1);
  try {
    world.boot();
    for (const x of actions) {
      await world.to(START + x.t);
      trace?.push(`${((world.now - START) / 1000).toFixed(1)} s ${x.kind} ${ADDRS[Math.floor(x.a * 3)]} b=${x.b.toFixed(2)} c=${x.c.toFixed(2)}`);
      world.act(x);
      await calm();
      world.check();
    }
    await world.settle();
    return null;
  } catch (e) {
    return e instanceof Broken || e.code === "ERR_ASSERTION" ? e.message : e.stack;
  } finally {
    world.gen++;
    Object.assign(Date, { now: real.now }); Math.random = real.random;
  }
}

const same = (why) => String(why).replace(/#\d+#|\d+/g, "N").slice(0, 60);
/** The shortest list of actions that still breaks the same rule. */
async function shorten(seed, why) {
  let list = script(seed);
  for (let size = Math.ceil(list.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let i = 0; i < list.length;) {
      const less = [...list.slice(0, i), ...list.slice(i + size)], got = await play(seed, less);
      if (got && same(got) === same(why)) list = less; else i += size;
    }
  }
  const trace = [];
  await play(seed, list, trace);
  return trace;
}

test(`Controller: ${CASES} runs of random and hostile actions lose nothing, send nothing twice or unasked, and never stop without a word`, { timeout: 3_600_000 }, async () => {
  const seeds = process.env.FUZZ_SEED ? [Number(process.env.FUZZ_SEED)] : [...REPLAY, ...Array.from({ length: CASES }, (_, i) => FROM + i), ...Array.from({ length: Math.ceil(CASES / 3) }, (_, i) => FROM + TYPING + i)];
  const broken = new Map();
  let actions = 0;
  const heap = [];
  for (const [i, seed] of seeds.entries()) {
    actions += script(seed).length;
    const why = await play(seed);
    if (why) { const k = same(why); broken.set(k, [...(broken.get(k) ?? []), { seed, why }]); }
    if (globalThis.gc && i % 500 === 499) { globalThis.gc(); heap.push(Math.round(process.memoryUsage().heapUsed / 1e6)); }
  }
  console.log(`${seeds.length} runs, ${actions} actions, seeds ${seeds[0]} to ${seeds.at(-1)}${heap.length ? `, heap in MB every 500 runs: ${heap.join(" ")}` : ""}`);
  const lines = [];
  for (const list of broken.values()) {
    const { seed, why } = list[0];
    lines.push(`${list.length} run(s), first seed ${seed}: ${why}\n    ${(await shorten(seed, why)).join("\n    ")}`);
  }
  assert.equal(lines.length, 0, `\n${lines.join("\n")}`);
});

/** A world without faults, for one thing at a time. */
async function calmWorld(run) {
  const world = G.w = new World(1);
  Object.assign(world, { faults: false, slow: false });
  Date.now = () => world.now;
  try { world.boot(); await run(world, (ms) => world.to(world.now + ms)); } finally { world.gen++; Date.now = real.now; }
}
const add = (w, terminal, text) => w.op({ kind: "enqueue", terminal, text, created: w.terms.get(terminal)?.created });

test("Controller: a save that fails is said once, stays in the dialog, and is made up for when the disk works again", () => calmWorld(async (w, pass) => {
  await pass(1000);
  Object.assign(w.terms.get("t1"), { status: "working" });
  w.full = true;
  add(w, "t1", "kept in memory only");
  await pass(12000);
  const note = () => w.shared["agent-orchestrator.files"]?.["queues-unsaved"];
  assert.match(note(), /没有存下来.*ENOSPC/);
  assert.equal(w.notes.filter((n) => /没有存下来/.test(n.title)).length, 1);
  w.full = false;
  await pass(7000);
  assert.equal(note(), null);
  assert.equal(w.onDisk().t1.items[0].text, "kept in memory only");
}));

test("Controller: the list of worktrees keeps the task of a new agent until its queue is on the disk", () => calmWorld(async (w, pass) => {
  await pass(1000);
  const write = w.write.bind(w), run = { id: "wt-1", at: w.now, step: "new", main: "/r/demo", cwd: "/r/demo", on: null, pr: null, branch: "b", path: "/r/b", profile: "claude-default", name: "Claude", task: "typed by hand" };
  let full = true;
  w.write = (p, text) => { if (full && p === QUEUES) throw new Error("ENOSPC"); write(p, text); };
  w.runs.set(run.path, { id: run.id, state: "new" });
  w.op({ kind: "worktree", act: "new", runs: [run] });
  await pass(12000);
  const there = () => JSON.parse([...w.disk].find(([p]) => p.endsWith("worktrees.json"))[1]).runs[0];
  assert.deepEqual([there().step, there().task], ["task", "typed by hand"]);
  full = false;
  await pass(8000);
  assert.equal(there().step, "done");
}));

test("Controller: what is asked for before the files are read waits, and a hundred changes on a slow disk are few writes", () => calmWorld(async (w, pass) => {
  await pass(1000);
  Object.assign(w.terms.get("t1"), { status: "working" });
  add(w, "t1", "from yesterday");
  await pass(2000);
  w.gen++;
  let writes = 0;
  const write = w.write.bind(w);
  w.io = (fn) => w.later(3000, fn);
  w.write = (...a) => { writes++; write(...a); };
  add(w, "t1", "typed while it starts");
  w.boot();
  let spawned = 0;
  const cx = { spawn: () => { spawned++; } };
  w.app.render(cx);
  assert.equal(spawned, 0, "it draws in a loop until the files are read");
  await pass(20000);
  add(w, "t1", "now at once");
  w.app.render(cx);
  assert.equal(spawned, 1);
  w.app._busScheduled = false;
  for (let i = 0; i < 100; i++) { add(w, "t1", `n${i}`); await pass(100); }
  await pass(900000);
  assert.deepEqual(w.onDisk().t1.items.map((x) => x.text), ["from yesterday", "typed while it starts", "now at once", ...Array.from({ length: 100 }, (_, i) => `n${i}`)]);
  assert.ok(writes < 8, `${writes} writes`);
}));

test("Controller: however many changes come while the disk writes, it writes once at a time and all of them at the next, and loses none", async () => {
  const rng = mulberry32(537);
  for (let i = 0; i < 12; i++) await calmWorld(async (w, pass) => {
    await pass(1000);
    Object.assign(w.terms.get("t1"), { status: "working" });
    await pass(2000);
    const many = 20 + Math.floor(rng() * 100), gap = 20 + rng() * 100, slow = 500 + rng() * 4000, write = w.write.bind(w);
    let writes = 0;
    w.io = (fn) => w.later(slow, fn);
    w.write = (...a) => { writes++; write(...a); };
    for (let k = 0; k < many; k++) { add(w, "t1", `n${k}`); await pass(gap); }
    const most = Math.ceil(many * gap / slow) + 2;
    await pass(slow * 20);
    assert.deepEqual(w.onDisk().t1.items.map((x) => x.text), Array.from({ length: many }, (_, k) => `n${k}`), `case ${i}`);
    assert.ok(writes <= most, `case ${i}: ${writes} writes for ${many} changes in ${Math.round(many * gap)} ms, ${Math.round(slow)} ms each`);
  });
});

test("Controller: a click on a queue that has stopped since does nothing, and says why", () => calmWorld(async (w, pass) => {
  await pass(1000);
  Object.assign(w.terms.get("t1"), { status: "working" });
  add(w, "t1", "maybe sent");
  await pass(2000);
  Object.assign(w.store().t1, { paused: true, lastError: "nobody knows whether it arrived" });
  const id = w.store().t1.items[0].id;
  w.terms.get("t1").status = "idle";
  for (const op of [{ kind: "pause", paused: false }, { kind: "send-now", itemId: id }, { kind: "move-queue", to: "t2" }]) {
    w.notes = [];
    w.op({ ...op, terminal: "t1", seen: null });
    await pass(4000);
    assert.deepEqual([w.terms.get("t1").got, w.store().t1.items.length, w.store().t1.paused], [[], 1, true], op.kind);
    assert.match(w.notes[0].body, /nobody knows/);
  }
  // The same words a second time, after the click.
  w.op({ kind: "pause", paused: false, terminal: "t1", seen: "nobody knows whether it arrived" });
  w.store().t1.failedAt = w.now + 1;
  await pass(4000);
  assert.deepEqual([w.terms.get("t1").got, w.store().t1.paused], [[], true]);
  w.op({ kind: "pause", paused: false, terminal: "t1", seen: "nobody knows whether it arrived" });
  await pass(6000);
  assert.deepEqual(w.terms.get("t1").got, ["maybe sent"]);
}));

test("Controller: a prompt never reaches a terminal that took the place of its own while it was on its way", async () => {
  for (const slow of ["get", "read"]) await calmWorld(async (w, pass) => {
    await pass(1000);
    add(w, "t1", "for the first one");
    const exec = w.exec.bind(w);
    w.exec = (cmd, args) => (args?.includes(slow) && w.store().t1.inFlight ? w.later(3000).then(() => { w.terms.set("t1", { ...w.agent(), created: w.now }); return exec(cmd, args); }) : exec(cmd, args));
    await pass(20000);
    assert.deepEqual([w.terms.get("t1").got, w.store().t1.items.length, w.store().t1.paused], [[], 1, true], slow);
  });
});

test("Controller: a queue that is cleared while its agent's screen is read is not reported as a send that failed", () => calmWorld(async (w, pass) => {
  await pass(1000);
  add(w, "t1", "taken back");
  const exec = w.exec.bind(w);
  w.exec = (cmd, args) => (args?.includes("read") ? w.later(3000).then(() => exec(cmd, args)) : exec(cmd, args));
  await pass(2500);
  w.op({ kind: "clear", terminal: "t1" });
  await pass(10000);
  assert.deepEqual([w.terms.get("t1").got, w.store().t1.paused, w.notes], [[], false, []]);
}));

test("Controller: what the person types never becomes one message with a prompt or a compact, whenever they type, and the prompt goes out once", async () => {
  const rng = mulberry32(512);
  for (let i = 0; i < 90; i++) await calmWorld(async (w, pass) => {
    Object.assign(w, { typing: true, quiet: rng() * 6000 }); // the core looks at the box for some seconds first
    const t = w.terms.get("t1"), compact = rng() < 0.3;
    if (rng() < 0.3) t.hint = "Try fixing the tests";
    await pass(1000);
    const ask = () => (compact ? w.op({ kind: "compact", terminal: "t1", preset: "default" }) : add(w, "t1", "do it")), late = compact && i % 2; // asked for when the words stand there already
    if (!late) ask();
    await pass(rng() * 9000);
    Object.assign(t, { draft: ["half a thought", "Ask Claude", 'try "npm test"'][Math.floor(rng() * 3)], key: w.now }); // it can read like an agent's own hint
    if (late) { await pass(61000); ask(); }
    await pass(rng() * 130000);
    Object.assign(t, { draft: "", key: rng() < 0.5 ? 0 : w.now }); // sent, or deleted, which is a key too
    await pass(200000);
    assert.ok(t.got.length === 1 || (compact && !t.got.length), `case ${i}: sent ${t.got.length} times; ${JSON.stringify(w.store().t1)}`);
  });
});

test("Controller: a prompt that can't be sent at all is tried once, says why, and keeps its place and all behind it", async () => {
  const rng = mulberry32(513), int = (n) => Math.floor(rng() * n);
  for (let i = 0; i < 40; i++) await calmWorld(async (w, pass) => {
    const texts = Array.from({ length: 1 + int(4) }, (_, k) => `prompt ${k}`), bad = int(texts.length), kind = ["unavailable", "failed", "unread", "not_found"][int(4)], send = w.send.bind(w);
    let tries = 0;
    w.send = (args, ms) => (args[3] === texts[bad] ? (tries++, w.later(ms, () => ({ code: 1, stdout: "", stderr: JSON.stringify({ error: { kind, message: kind, said: `it says ${kind}` } }) }))) : send(args, ms));
    await pass(1000);
    for (const x of texts) add(w, "t1", x);
    await pass(400000);
    const q = w.store().t1, said = `case ${i}: ${kind} for ${bad} of ${texts.length}, ${JSON.stringify(q)}`;
    assert.equal(tries, 1, `it is tried again and again. ${said}`);
    assert.deepEqual([w.terms.get("t1").got, q.items.map((x) => x.text), q.paused], [texts.slice(0, bad), texts.slice(bad), true], said);
    assert.ok(w.notes.some((n) => `${n.title} ${n.body}`.includes(`it says ${kind}`)), `nobody is told why. ${said}`);
  });
});

/** What a crash, a merge or a hand leaves of a file. */
function damage(text, rng) {
  const at = Math.floor(rng() * text.length), some = 1 + Math.floor(rng() * 40);
  return [text.slice(0, at), "", "null", "[]", text.slice(0, at) + text.slice(at + some), `${text.slice(0, at)}\n<<<<<<< HEAD\n${text.slice(at)}`, text.replace(/"(byTerminal|profiles|runs)"/, '"old"'), text.replace(/\{\s*"id"/, 'null, {"id"'), text.replace(/"(text|command|path)"/, '"was"'), "\0".repeat(at)][Math.floor(rng() * 10)];
}
const FILES = {
  queues: [(ids) => ({ v: 1, byTerminal: { t1: { paused: true, items: ids.map((x) => ({ id: x, text: `text ${x}`, createdAt: 1 })) } } }), (w) => add(w, "t1", "a new one")],
  profiles: [(ids) => ({ v: 1, defaultId: ids[0], profiles: ids.map((x) => ({ id: x, name: `name ${x}`, command: "claude", args: [], env: {}, badge: "" })) }), (w) => w.op({ kind: "profiles-save", store: { ...w.app.profilesStore, profiles: [...w.app.profilesStore.profiles, { id: "new", name: "a new one", command: "codex" }] } })],
  worktrees: [(ids) => ({ v: 1, setups: {}, runs: ids.map((x) => ({ id: x, step: "done", path: `/r/${x}`, branch: x })) }), (w) => w.op({ kind: "worktree", act: "command", key: "k", text: "a new one" })],
};
const fileOf = (kind) => `/h/data/agent-orchestrator/${kind}.json`;

test("Controller: whatever has happened to a file, before the start or while the app runs, no save replaces what it holds, and the person is told", async () => {
  const rng = mulberry32(77);
  for (let i = 0; i < 240; i++) await calmWorld(async (w, pass) => {
    const kind = Object.keys(FILES)[i % 3], file = fileOf(kind), [make, change] = FILES[kind], ids = Array.from({ length: 1 + Math.floor(rng() * 4) }, (_, k) => `own-${k}-${i}`);
    const good = JSON.stringify(make(ids), null, 2), running = rng() < 0.4, locked = rng() < 0.15, bad = locked ? good : damage(good, rng), said = `case ${i}, ${kind}${running ? ", while it runs" : ""}: ${JSON.stringify(bad.slice(0, 300))}`;
    const names = ids.filter((x) => bad.includes(x)), broken = (() => { try { JSON.parse(bad); return false; } catch { return true; } })();
    w.check = () => {}; // it takes a damaged file for a fault of the app
    if (locked) w.locked = file;
    w.terms.get("t1").status = "working"; // so that nothing goes out
    w.gen++;
    w.disk.set(file, running ? good : bad);
    w.boot();
    await pass(3000);
    if (running && !locked) w.disk.set(file, bad);
    for (let k = 0; k < 3; k++) { change(w); await pass(4000); w.locked = null; }
    const told = w.shared["agent-orchestrator.files"]?.[kind] ?? "", kept = [...w.disk].filter(([, text]) => text === bad).map(([p]) => p);
    for (const x of names) assert.ok([...w.disk.values()].some((text) => text.includes(x)), `${x} is on no disk any more. ${said}`);
    if (locked) return assert.ok(w.disk.get(file) === bad && told.includes("不会保存"), `a file nobody could read was saved over. ${said}`);
    assert.ok(w.disk.get(file)?.includes("a new one"), `the app goes on. ${said}`);
    if (broken) assert.ok(kept.some((p) => told.includes(p)), `the damaged file is not kept, or nobody is told where. ${said}`);
  });
});

test("Controller: a save that is cut off at any moment leaves the file as it was or as it is to be", async () => {
  const rng = mulberry32(78);
  for (let i = 0; i < 120; i++) await calmWorld(async (w, pass) => {
    const kind = Object.keys(FILES)[i % 3], file = fileOf(kind), [make, change] = FILES[kind];
    w.gen++;
    w.disk.set(file, JSON.stringify(make([`own-${i}`])));
    w.boot();
    await pass(2000);
    change(w);
    await pass(700 + rng() * 60); // the tick that takes it, and the save
    w.gen++;
    const text = w.disk.get(file);
    assert.doesNotThrow(() => JSON.parse(text), `case ${i}, ${kind}: ${text}`);
    assert.ok(text.includes(`own-${i}`), `case ${i}, ${kind}`);
  });
});

test("Controller: a queue whose terminal was away for a while is all there and waits for the person, and goes on by itself after a moment's gap only", async () => {
  const rng = mulberry32(79);
  for (let i = 0; i < 100; i++) await calmWorld(async (w, pass) => {
    const addr = rng() < 0.5 ? "t1" : "box/t1", far = addr !== "t1" && rng() < 0.6, t = w.terms.get(addr), n = 1 + Math.floor(rng() * 3), long = rng() < 0.7, away = long ? 7000 + rng() * 200000 : rng() * 2500;
    await pass(1000);
    t.status = "working";
    for (let k = 0; k < n; k++) add(w, addr, `do ${k}`);
    await pass(2000);
    if (far) w.machines[1].layout = "unavailable"; else w.terms.delete(addr);
    await pass(away / 2);
    if (rng() < 0.3) { w.gen++; w.boot(); } // the app is started again meanwhile
    await pass(away / 2);
    t.status = "idle";
    w.machines[1].layout = "ready"; w.terms.set(addr, t);
    await pass(30000);
    const q = w.store()[addr], said = `case ${i}: ${addr} away for ${away} ms, ${JSON.stringify([t.got, q])}`;
    if (!long) return assert.equal(t.got.length + (q?.items.length ?? 0), n, said);
    assert.deepEqual([t.got, q?.items.map((x) => x.text), q?.paused, Boolean(q?.lastError)], [[], Array.from({ length: n }, (_, k) => `do ${k}`), true, true], said);
    w.op({ kind: "pause", terminal: addr, paused: false, seen: q.lastError });
    await pass(60000);
    assert.equal(t.got.length, n, said);
  });
});
