/** A stubbed Herdr window to run a mod for real in Node: what it draws can be read and clicked, what it asks Herdr is kept. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";

/** What the window holds (`D`), what the mod was given (`shared`, `store`) and what it did (`runs`, `notifies`, `overlays`...). */
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mod-window-"));
process.on("exit", () => fs.rmSync(HOME, { recursive: true, force: true }));
export const W = globalThis.__modWindow = { D: {}, home: HOME };
const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const KIT = url(`
  const el = () => { const n = { on: {}, kids: [], st: {} }; const p = new Proxy(n, { get: (_t, k) => {
    if (k in n || k === "then" || typeof k === "symbol") return n[k];
    return (...a) => {
      if (k === "id") n.idName = String(a[0]);
      else if (k === "child") n.kids.push(a[0]);
      else if (k === "children") n.kids.push(...(a[0] ?? []));
      else if (k === "when") { if (a[0]) return a[1](p) ?? p; }
      else if (k.startsWith("on_")) n.on[k + (typeof a[0] === "string" ? ":" + a[0] : "")] = a.at(-1);
      else n.st[k] = a.length > 1 ? a : a[0] ?? true;
      return p;
    };
  } }); return p; };
  const W = globalThis.__modWindow;
  export class View {}
  export const div = el, v_flex = el, h_flex = el, svg = (src) => el().src(src), image = (src) => el().src(src);
  export const v_virtual_list = (id, count, size, key, draw) => { const e = el().id(id); (W.lists ??= {})[id] = { count, size }; draw({ start: 0, end: count }).forEach((row, i) => { row.rowKey = key(i); e.child(row); }); return e; };
  class Scroll { static new() { const s = new Scroll(); W.made.push(s); return s; } scroll_to_item(i) { W.scrolls.push(i); } release() { W.released.push(this); } }
  export const ScrollHandle = Scroll, VirtualListScrollHandle = Scroll;
  export class InputState { static new(o) { const s = new InputState(); s.v = o?.value ?? ""; s.fns = {}; W.made.push(s); return s; } on(k, f) { this.fns[k] = f; } value() { return this.v ?? ""; } set_value(v) { this.v = v; } focus() { W.focus = this; } select_all() {} release() { W.released.push(this); } }
  export const Input = { new: (s) => { const e = el(); e.input = s; return e; } }, Button = { new: el }, Textarea = Input, TextareaState = InputState, Scrollbar = { vertical: el, horizontal: el };
  export const TextView = { html: (_id, s) => el().child(String(s)), markdown: (_id, s) => el().child(String(s)) };`);
const HERDR = url(`
  const W = globalThis.__modWindow, D = W.D;
  const list = (k) => { W.reads[k] = (W.reads[k] ?? 0) + 1; return D[k] ?? []; };
  export const spaces = () => list("spaces"), panes = () => list("panes"), terminals = () => list("terminals"), agents = () => list("agents"), keys = () => list("keys");
  export const machines = () => D.machines ?? [{ name: null, layout: "ready" }], focused = () => D.focused ?? null, props = () => D.props ?? {};
  export const shared = (k) => W.shared[k] ?? null, setShared = (k, v) => { W.shared[k] = v; W.wrote.push(k); };
  export const run = (...a) => { W.runs.push(a); return W.onRun?.(...a); }, notify = (n) => { W.notifies.push(n); };
  export const openOverlay = (o) => { W.overlays.push(o); return W.overlays.length; }, closeOverlay = (id) => { W.closed.push(id); };
  export const exec = (...a) => W.exec(...a), hc = (...a) => W.hc(...a), nextCommand = () => new Promise((r) => { W.waiting.push(r); });
  export const home = () => W.home, appHome = () => W.appHome ?? W.home + "/app", checking = () => D.checking ?? false, settings = () => D.settings ?? {};
  export const terminalRows = (...a) => D.terminalRows?.(...a) ?? [], setAgentOrder = (o) => { W.order = o; }, updates = () => D.updates ?? { app: {} };
  export const window = () => ({ visible: true, platform: "macos", width: 1400, height: 900, ...D.window }), app = window;
  export const theme = () => new Proxy({}, { get: (_t, k) => D.theme?.[k] ?? "#112233" }), layout = () => D.layout ?? {}, layoutOptions = () => D.layoutOptions ?? {};
  export const readTextFile = async (f) => W.files?.[f] ?? null, writeTextFile = async (f, v) => { (W.files ??= {})[f] = v; }, watchFolder = () => Object.assign(new Promise((r) => { W.changed = r; }), { cancel() {} }), knownAgents = async () => [];`);

/** Loads mods with the stubs in place of the host modules; the returned hooks are for `after(() => hooks.deregister())`. */
export const install = () => registerHooks({
  resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base") ? { url: KIT, shortCircuit: true }
    : spec === "herdr" ? { url: HERDR, shortCircuit: true } : next(spec, ctx),
});
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (k) => { W.asked.add(k); return W.store[k] ?? null; }, setItem: (k, v) => { W.store[k] = String(v); }, removeItem: (k) => { delete W.store[k]; },
} });

/** A new, empty window. */
export function reset(over = {}) {
  for (const k of Object.keys(W.D)) delete W.D[k];
  Object.assign(W, {
    shared: {}, store: {}, runs: [], notifies: [], overlays: [], closed: [], wrote: [], waiting: [], crash: null, scrolls: [], made: [], released: [], asked: new Set(), timers: [], reads: {}, redraws: 0, stopped: 0, focus: null,
    clip: null, files: {}, onRun: null, appHome: null, home: HOME,
    exec: async () => ({ code: 1, stdout: "", stderr: "" }), hc: async () => ({ code: 1, stdout: "", stderr: "" }), ...over,
  });
}
reset();

/** The mod context. `idle()` resolves once what it spawned is done or only waits. */
export function makeCx() {
  const jobs = new Set();
  const cx = {
    notify() { W.redraws++; }, focus_handle: () => ({ focus() { W.focus = this; }, is_focused() { return W.focus === this; } }), write_to_clipboard: (t) => { W.clip = t; }, stop_propagation() { W.stopped++; },
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms ?? 0, 2))),
    timer: { every: (ms, fn) => { const t = { ms, fn, every: true, cancel() { t.off = true; } }; W.timers.push(t); return t; }, after: (ms, fn) => { const t = { ms, fn, cancel() { t.off = true; } }; W.timers.push(t); return t; } },
    spawn: (fn) => { const p = Promise.resolve().then(() => fn(cx)).finally(() => jobs.delete(p)); jobs.add(p); p.catch((e) => { W.crash = e; }); return p; },
    idle: async () => {
      // A loop that waits (for a command, for a folder to change) never ends: 25 ms without a job starting or ending is rest.
      for (let was = -1, since = Date.now(); jobs.size > 0 && Date.now() - since < 25; ) {
        if (jobs.size !== was) { was = jobs.size; since = Date.now(); }
        await new Promise((r) => setTimeout(r, 1));
      }
    },
  };
  return cx;
}

/** Every element drawn, outermost first. */
export function* all(node) {
  if (!node || typeof node !== "object") return;
  yield node;
  for (const k of node.kids ?? []) yield* all(k);
}
export const find = (node, id) => [...all(node)].find((n) => n.idName === id) ?? null;
/** The text drawn in an element. */
export const words = (node) => (node && typeof node === "object" ? (node.kids ?? []).map(words).join("") : node == null || node === false || node === true ? "" : String(node));
