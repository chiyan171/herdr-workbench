// HB1-HB4: in the hopback pop-up a key acts on the session the person means, whenever the answer to a search arrives.
// The real pop-up in a stubbed window, with an `hb` that answers when the test says so.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const W = (globalThis.__hopback = { sessions: [], waiting: [], calls: [], opened: [], inputs: [] });
const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const KIT = url(`
  const W = globalThis.__hopback;
  const el = () => { const kids = [], p = new Proxy({ kids }, { get: (n, k) => (k === "kids" || k === "then" || typeof k === "symbol" ? n[k] : (...a) => {
    if (k === "child") kids.push(a[0]); else if (k === "children") kids.push(...(a[0] ?? [])); else if (k === "when" && a[0]) return a[1](p) ?? p;
    return p; }) }); return p; };
  export class View {}
  export const div = el, svg = el, image = el, v_flex = el, h_flex = el, Input = { new: el };
  export const InputState = { new: () => { const on = {}, i = { text: "", on: (k, f) => { on[k] = f; }, value: () => i.text, set_value: (t) => { i.text = t; }, focus() {}, fire: (k, cx) => on[k]({}, cx) }; W.inputs.push(i); return i; } };`);
const HERDR = url(`
  const W = globalThis.__hopback;
  export const spaces = () => [{ id: "s1", name: "work", folder: "/w", active: true, tabs: [] }], panes = () => [], terminals = () => [], knownAgents = async () => [];
  export const theme = () => new Proxy({}, { get: () => "#112233" }), props = () => ({}), closeOverlay = () => {}, notify = () => {}, home = () => "/home", window = () => ({ platform: "macos" });
  export const checking = () => false, shared = () => null, setShared = () => {};
  export const run = (what, a) => { if (what === "tab.new") W.opened.push(a.argv.at(-1)); };
  export const exec = (cmd, args) => (cmd === "test" ? Promise.resolve({ code: 0, stdout: "", stderr: "" }) : W.hb(args));`);
const hooks = registerHooks({ resolve: (spec, ctx, next) => (/^gpui/.test(spec) ? { url: KIT, shortCircuit: true } : spec === "herdr" ? { url: HERDR, shortCircuit: true } : next(spec, ctx)) });
after(() => hooks.deregister());

// A search takes what `hb` knows when it starts, and answers at the next `W.answer()`.
W.hb = (args) => {
  const say = (v) => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify(v), stderr: "" });
  if (args[0] === "--version") return Promise.resolve(say("hb 0.2.3"));
  if (args[0] === "config") return Promise.resolve(say("ask"));
  if (args[0] !== "--json") {
    W.calls.push(args);
    const s = W.sessions.find((x) => `claude:${x.id}` === args[args.indexOf("--") + 1]);
    if (args[0] === "rename") s.title = args.at(-1);
    return Promise.resolve(say({}));
  }
  const q = args.includes("--") ? args.at(-1) : "", found = say({ sessions: W.sessions.filter((s) => s.title.includes(q)) });
  return args.includes("--all") ? Promise.resolve(found) : new Promise((r) => W.waiting.push(() => r(found)));
};
const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));
W.answer = async () => { for (const f of W.waiting.splice(0)) f(); await tick(); };

async function open() {
  const session = (id, title) => ({ agent: "claude", id, title, directory: "/w", timestamp: new Date().toISOString(), resume_command: ["claude", "--resume", id] });
  Object.assign(W, { sessions: [session("a1", "alpha one"), session("b1", "beta two"), session("b2", "beta three")], waiting: [], calls: [], opened: [], inputs: [] });
  const { default: Hopback } = await import("../overlay/mods/hopback/main.js");
  const cx = { notify() {}, stop_propagation() {}, write_to_clipboard() {}, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5)).unref()), timer: { after: (ms, f) => setTimeout(() => f(cx), Math.min(ms, 5)).unref() }, spawn: (f) => { f(cx); } };
  const view = new Hopback();
  view.init({}, cx);
  const [search, title] = W.inputs;
  await tick();
  await W.answer();
  const words = (n) => (typeof n === "string" ? [n] : (n?.kids ?? []).flatMap(words));
  return {
    shows: () => words(view.render(cx)),
    type: (text) => { const i = view.mode === "rename" ? title : search; i.text = text; if (i === search) i.fire("change", cx); },
    key: (key, control = false) => { view.onKey({ key, modifiers: { control } }, cx); if (key === "enter") (view.mode === "rename" ? title : search).fire("submit", cx); },
  };
}

test("HB1: Enter right after typing opens the first session that matches, not the row of the search before", async () => {
  const p = await open();
  p.type("beta");
  p.key("enter");
  await tick();
  assert.deepEqual(W.opened, [], "nothing opens before the answer");
  await W.answer();
  assert.deepEqual(W.opened, ["b1"]);
});

test("HB2: an Enter still waiting for its answer is dropped by anything the person does next", async () => {
  for (const next of [(p) => p.type("alp"), (p) => { p.key("o", true); p.key("o", true); }, (p) => p.key("down")]) {
    const p = await open();
    p.type("beta");
    p.key("enter");
    next(p);
    await tick();
    await W.answer();
    assert.deepEqual(W.opened, []);
  }
});

test("HB3: a rename, and the menu, stay with the row they were opened on when the answer arrives meanwhile", async () => {
  const p = await open();
  p.type("beta");
  p.key("r", true);
  await tick();
  await W.answer();
  p.type("New name");
  p.key("enter");
  await tick();
  assert.deepEqual(W.calls.map((c) => c.slice(-2)), [["claude:a1", "New name"]]);
  // Then the rows of the search are there.
  await W.answer();
  assert.ok(p.shows().includes("beta two") && !p.shows().includes("New name"));

  const menu = await open();
  menu.type("beta");
  menu.key("o", true);
  await tick();
  await W.answer();
  assert.ok(menu.shows().includes("alpha one"));
  menu.key("enter");
  await tick();
  assert.deepEqual(W.opened, ["a1"]);
});

test("HB4: a row picked with the arrows is the one Enter opens, before and after the answer", async () => {
  for (const answered of [false, true]) {
    const p = await open();
    p.type("beta");
    p.key("down");
    p.key("down");
    await tick();
    if (answered) await W.answer();
    p.key("enter");
    await tick();
    assert.deepEqual(W.opened, ["b2"]);
  }
  // The usual way: wait, pick, Enter.
  const p = await open();
  p.type("beta");
  await tick();
  await W.answer();
  p.key("down");
  p.key("enter");
  await tick();
  assert.deepEqual(W.opened, ["b2"]);
});
