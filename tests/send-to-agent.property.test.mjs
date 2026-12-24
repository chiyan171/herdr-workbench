// What the mods send to an agent, and to whom. The mods are the real ones; Herdr's own modules are faked here.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";

const W = globalThis.__sendToAgent = {};
// Every element and handle: any call on it gives itself back. The texts it was given are in `said`, a click handler under its id.
W.el = new Proxy(() => W.el, {
  get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : k === "when" ? (yes, then) => (yes ? then(W.el) : W.el) : W.el),
  apply: () => W.el,
});
W.Text = class {
  static new(o) { return Object.assign(new W.Text(), { text: o.value ?? "", heard: {} }); }
  on(event, fn) { this.heard[event] = fn; }
  value() { return this.text; }
  set_value(text) { this.text = text; }
  focus() {} release() {}
};
const kit = `const W = globalThis.__sendToAgent, el = () => W.el;
  export class View {}
  export const div = el, svg = el, img = el, canvas = el, image_cache = el, uniform_list = el, anchored = el, deferred = el, v_flex = el, h_flex = el, v_virtual_list = el;
  export const Input = { new: el, vertical: el, horizontal: el }, Textarea = Input, Scrollbar = Input, ScrollHandle = Input, UniformListScrollHandle = Input, VirtualListScrollHandle = Input;
  export const InputState = W.Text, TextareaState = W.Text, FocusHandle = Input;`;
const herdr = `const W = globalThis.__sendToAgent;
  export const appHome = () => "/app", home = () => "/home/me", checking = () => false, settings = () => ({}), keys = () => ({}), layout = () => ({});
  export const props = () => W.props, spaces = () => W.spaces, panes = () => W.panes, terminals = () => W.terminals, focused = () => W.focused;
  export const theme = () => ({}), window = () => ({ visible: true, platform: W.platform });
  export const shared = (k) => W.shared.get(k), setShared = (k, v) => { W.shared.set(k, v); };
  export const nextCommand = () => new Promise(() => {}), watchFolder = nextCommand, hc = async () => ({});
  export const run = (...a) => { W.did.push(["run", ...a]); }, notify = (n) => { W.notes.push(n); }, openOverlay = (o) => { W.did.push(["overlay", o]); return "ov"; }, closeOverlay = (id) => { W.did.push(["close", id]); };
  export const exec = (...a) => W.exec(...a), sessions = () => [];`;
const files = `const W = globalThis.__sendToAgent, no = async () => { throw new Error("ENOENT"); };
  export const readFile = async (p) => W.files.get(p) ?? no(), stat = no, readdir = no, access = no, exists = async (p) => W.files.has(p);
  export const unlink = no, writeFile = no, mkdir = no, rename = no, rm = no;
  export default { readFile, stat, readdir, access, exists, unlink, writeFile, mkdir, rename, rm };`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
const FAKES = { "gpui-kit": kit, "gpui-base": kit, herdr, "fs/promises": files };
registerHooks({ resolve: (spec, ctx, next) => (FAKES[spec] ? url(FAKES[spec]) : next(spec, ctx)) });

const jobs = new Set();
const settled = async () => { while (jobs.size) await Promise.all(jobs); };
const cx = {
  notify() {}, stop_propagation() {}, focus_handle: () => ({ focus() {} }), timer: { every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) },
  sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  spawn(fn) { const job = Promise.resolve(fn(cx)).finally(() => jobs.delete(job)); jobs.add(job); },
  write_to_clipboard: (text) => { W.clipboard = text; },
};
beforeEach(() => {
  Object.assign(W, { platform: "macos", props: {}, spaces: [], panes: [], terminals: [], focused: null, shared: new Map(), files: new Map(), did: [], notes: [], clipboard: "the person's own", exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
});

const { default: BrowserAnnotator } = await import("../overlay/mods/browser-annotator/main.js");

test("an old annotation goes back to the agent it went to, else to one in this space, and is asked for once", async () => {
  const asked = [];
  W.files.set("/app/data/browser-annotator/daemon.json", JSON.stringify({ v: 2, port: 1, token: "t" }));
  const agents = [{ terminal: "t9", spaceActive: true }, { terminal: "t2", spaceActive: false }];
  let slow = false;
  const real = globalThis.fetch;
  globalThis.fetch = async (at, init) => {
    const ep = new URL(at).pathname;
    if (ep === "/resend") { asked.push(JSON.parse(init.body)); if (slow) throw new Error("fetch timeout"); }
    return { ok: true, status: 200, json: async () => ({ agents }) };
  };
  try {
    const view = Object.assign(new BrowserAnnotator(), { agents });
    view.resendHistory({ id: "a1", terminal: "t2" }, cx);
    view.resendHistory({ id: "a2", terminal: "gone" }, cx);
    await settled();
    assert.deepEqual(asked.splice(0), [{ id: "a1", terminal: "t2" }, { id: "a2", terminal: "t9" }]);
    view.agents = [agents[1]];
    view.resendHistory({ id: "a2", terminal: "gone" }, cx);
    await settled();
    assert.deepEqual([asked.length, W.notes.at(-1).title], [0, "未找到可用 Agent 终端"], "not to an agent of another project");
    slow = true;
    view.resendHistory({ id: "a1", terminal: "t2" }, cx);
    await settled();
    assert.deepEqual([asked.length, W.notes.at(-1).title], [1, "重发失败"], "a send that is only slow must not arrive twice");
  } finally { globalThis.fetch = real; }
});
