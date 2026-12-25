// Two Herdr processes on one data folder, each with the real controller of agent-orchestrator, its own memory and the same disk and
// terminals. Nothing says which of them owns the queue. When this fails, the gap is closed: turn it into a proof.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./state-search.mjs";

const G = globalThis.__two = {}, FILE = "/h/data/agent-orchestrator/queues.json";
globalThis[Symbol.for("herdr.nodeBin.v1")] = "node";
globalThis[Symbol.for("herdr.toolBins.v1")] = new Map([["hc", "hc"]]);
const kit = `const el = () => new Proxy(() => {}, { get: (_t, k) => k === "then" ? undefined : () => el(), apply: () => el() });
  export class View {} class F { value() { return ""; } set_value() {} on() {} focus() {} release() {} }
  export const div = el, v_flex = el, h_flex = el, svg = el, Scrollbar = { vertical: el, horizontal: el }, ScrollHandle = { new: el }, Input = { new: el }, Textarea = Input, InputState = { new: () => new F() }, TextareaState = InputState, v_virtual_list = el;`;
const stubs = (me) => ({
  "gpui-kit": kit, "gpui-base": kit,
  herdr: `const W = () => globalThis.__two.w, mine = {};
    export const appHome = () => "/h", home = () => "/home", checking = () => false, keys = () => [], theme = () => ({}), focused = () => null, props = () => ({}), panes = () => [], window = () => ({ platform: "macos" }), spaces = () => [], machines = () => [{ name: null, layout: "ready" }];
    export const terminals = () => W().terminals(), shared = (k) => mine[k] ?? null, setShared = (k, v) => { mine[k] = v; }, notify = () => {}, run = () => {}, openOverlay = () => {}, closeOverlay = () => {}, nextCommand = () => new Promise(() => {});
    export const exec = (...a) => W().exec("${me}", ...a), hc = (a) => W().exec("${me}", "hc", a);
    export const writeTextFile = async (p, text, was) => { if ((W().disk.get(p) ?? null) !== was) throw new Error("the file changed"); W().disk.set(p, text); };`,
  "fs/promises": `const W = () => globalThis.__two.w, gone = (p) => { if (!W().disk.has(p)) throw new Error("ENOENT " + p); };
    export const mkdir = async () => {}, access = async (p) => gone(p), readFile = async (p) => { gone(p); return W().disk.get(p); }, unlink = async (p) => { W().disk.delete(p); }, writeFile = async (p, text) => { W().disk.set(p, text); };`,
  globals: "const R = globalThis.Date; export class Date extends R { constructor(...a) { if (a.length) super(...a); else super(globalThis.__two.w.now); } static now() { return globalThis.__two.w.now; } }",
});

test("PW2: two processes on one data folder both send a prompt that waits, and the one that saves last drops what the other added", async (t) => {
  const item = (id) => ({ id, text: `do ${id}`, createdAt: 1 }), sends = [];
  const w = G.w = { now: 1.8e12, disk: new Map([[FILE, JSON.stringify({ v: 1, byTerminal: { t1: { items: [item("a")], paused: false } } })]]), timers: [], status: "idle",
    terminals: () => [{ address: "t1", title: "t1", created_ms: 1, state: "live", status: w.status, turn: 1, pid: 1, foreground: { pid: 2, name: "claude", argv: ["claude"] }, agent: { app: "claude-code" } }],
    async exec(who, cmd, args = []) {
      if (args.some((a) => String(a).endsWith("agent-send.mjs"))) { if (args.length > 6 || args.at(-1).startsWith("do")) sends.push([who, args.at(-1)]); return { code: 0, stdout: '{"started":true}', stderr: "" }; }
      return { code: 0, stdout: args.includes("get") ? JSON.stringify({ address: "t1", state: "live", status: { state: w.status }, turn: 1, foreground: { name: "claude" } }) : "done\n❯ \n", stderr: "" };
    } };
  const calm = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate); };
  const apps = [];
  for (const me of ["A", "B"]) {
    const { default: Orchestrator } = await load("overlay/mods/agent-orchestrator/main.js", { stubs: stubs(me), globals: "Date" });
    const cx = { notify() {}, focus_handle: () => ({ focus() {} }), bind_keys() {}, sleep: (ms) => new Promise((r) => w.timers.push({ at: w.now + ms, fn: r })),
      spawn: (fn) => { Promise.resolve().then(() => fn(cx)).catch(() => {}); }, timer: { after() {}, every: (ms, fn) => w.timers.push({ at: w.now + ms, every: ms, fn: () => fn(cx) }) } };
    const app = new Orchestrator();
    app.init({}, cx);
    apps.push(app);
  }
  await calm();
  const pass = async (ms) => { for (const end = w.now + ms; w.now < end;) { w.now += 250; for (const x of [...w.timers]) if (x.at <= w.now) { if (x.every) x.at = w.now + x.every; else w.timers.splice(w.timers.indexOf(x), 1); x.fn(); } await calm(); } };
  await pass(8000);
  t.diagnostic(`sent: ${JSON.stringify(sends)}`);
  assert.deepEqual(sends.filter(([, text]) => text === "do a").map(([who]) => who).sort(), ["A", "B"], "each of them sends it");

  w.status = "working"; // nothing goes out now
  await pass(1000);
  for (const [app, id] of [[apps[0], "from-a"], [apps[1], "from-b"]]) { app.queueStore.byTerminal.t1 = { items: [item(id)], paused: true }; await app.saveQueuesDisk(); }
  assert.deepEqual(JSON.parse(w.disk.get(FILE)).byTerminal.t1.items.map((x) => x.id), ["from-b"], "what A added is only in A's memory");
});
