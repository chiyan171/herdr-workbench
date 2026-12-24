// A prompt goes to the terminal the person last used and runs nothing by itself, and hand-written quick
// actions are never wiped. The mods run whole here, on real files, with elements that record their handlers.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";

const S = globalThis.__fill = {};
const appHome = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-fill-")).replace(/\\/g, "/");
const DATA = `${appHome}/data`, ACTIONS = `${DATA}/quick-actions.json`;

const kit = `
  const el = (tag) => new Proxy({ tag, kids: [], handlers: {}, props: {} }, { get(o, k, me) {
    if (k in o) return o[k];
    if (typeof k === "symbol" || k === "then") return undefined;
    return (...a) => {
      if (k === "when") return a[0] ? a[1](me) : me;
      if (k === "child") o.kids.push(a[0]); else if (k === "children") o.kids.push(...a[0]);
      else if (k === "hover") a[0](el("style"));
      else if (k.startsWith("on_")) o.handlers[k + (typeof a[0] === "string" ? ":" + a[0] : "")] = a.at(-1);
      else o.props[k] = a[0];
      return me;
    };
  } });
  class Field {
    constructor(o) { this.text = o?.value ?? ""; this.on_ = {}; }
    value() { return this.text; }
    set_value(v) { this.text = String(v); this.on_.change?.({}, globalThis.__fill.cx); }
    on(e, fn) { this.on_[e] = fn; return true; }
    focus() {}
    release() {}
  }
  const field = { new: (o) => new Field(o) }, made = { new: () => el("state") };
  export class View {}
  export const div = () => el("div"), svg = (p) => el(p), image = svg, v_flex = div, h_flex = div;
  export const InputState = field, TextareaState = field, Checkbox = { new: div };
  export const TextView = { markdown: (_id, text) => { const e = el("text"); e.kids.push(String(text)); return e; } };
  export const Input = { new: (state) => { const e = el("input"); e.props.state = state; return e; } }, Textarea = Input;
  export const ScrollHandle = made, VirtualListScrollHandle = made, Scrollbar = { vertical: div, horizontal: div };
  export const v_virtual_list = (id, n, _h, _key, rows) => { const e = el("list"); e.props.id = id; e.kids.push(...rows({ start: 0, end: n })); return e; };`;
const herdr = `
  const S = globalThis.__fill, none = () => null, list = () => [];
  export const appHome = () => ${JSON.stringify(appHome)}, home = () => ${JSON.stringify(os.homedir())}, checking = () => false, settings = () => ({}), keys = list;
  export const window = () => ({ platform: process.platform === "win32" ? "windows" : "macos", visible: true, active: true }), app = window, theme = () => new Proxy({}, { get: () => "#112233" });
  export const spaces = () => S.spaces, panes = () => S.panes, focused = () => S.focused, terminals = list, agents = list, machines = list, layout = none, props = () => S.props;
  export const shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.shared[k] = v; };
  export const notify = (n) => { S.notes.push(n); }, run = (...a) => S.run(...a), openOverlay = none, closeOverlay = none;
  export const nextCommand = () => new Promise(() => {}), knownAgents = async () => [], pickFiles = async () => [], pickFolder = async () => null;
  export const readTextFile = (p) => S.read(p), writeTextFile = (p, t, was) => S.write(p, t, was);
  export const exec = (cmd, args) => S.exec(cmd, args ?? []), hc = async () => ({ code: 1, stdout: "", stderr: "" });`;
const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const hooks = registerHooks({ resolve: (spec, ctx, next) =>
  spec === "gpui-kit" || spec === "gpui-base" ? { url: url(kit), shortCircuit: true } : spec === "herdr" ? { url: url(herdr), shortCircuit: true } : next(spec, ctx) });
after(() => { hooks.deregister(); fs.rmSync(appHome, { recursive: true, force: true }); });

const localStore = {};
globalThis.localStorage = { getItem: (k) => localStore[k] ?? null, setItem: (k, v) => { localStore[k] = String(v); }, removeItem: (k) => { delete localStore[k]; } };

beforeEach(() => {
  fs.rmSync(`${appHome}/data`, { recursive: true, force: true });
  Object.assign(globalThis.__herdrPromptManagerCache ?? {}, { store: null, loaded: false, rev: 0 });
  Object.assign(S, {
    shared: {}, notes: [], ticks: [], props: {}, spaces: [], panes: [], focused: null, run() {},
    // As Herdr: null for no file, and a write only over the text that was read.
    read: async (p) => { try { return fs.readFileSync(p, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; } },
    write: async (p, text, was) => {
      if ((await S.read(p)) !== was) throw new Error("the file changed on disk");
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
      return null;
    },
    exec: (cmd, args) => new Promise((done) => execFile(cmd, args, (e, stdout, stderr) => done({ code: e ? 1 : 0, stdout, stderr }))),
    cx: {
      notify() {}, stop_propagation() {}, bind_keys() {}, write_to_clipboard(text) { S.clipboard = text; }, sleep: async () => {},
      focus_handle: () => ({ focus() {} }), spawn(fn) { fn(S.cx); },
      timer: { after() {}, every: (_ms, fn) => { S.ticks.push(fn); return { cancel() {} }; } },
    },
  });
});

async function until(what, ok) {
  for (const end = Date.now() + 15000; !ok();) {
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Opens a mod and drives it the way a person does. */
async function open(mod, props = {}) {
  S.props = props;
  const { default: Mod } = await import(`../overlay/mods/${mod}/main.js`);
  const view = new Mod();
  view.init(props, S.cx);
  const draw = () => {
    const byId = new Map(), texts = [];
    const root = view.render(S.cx);
    (function walk(n) {
      if (typeof n === "string") texts.push(n);
      if (!n?.kids) return;
      if (n.props.id) byId.set(n.props.id, n);
      if (n.props.tooltip) texts.push(n.props.tooltip);
      n.kids.forEach(walk);
    })(root);
    return { root, byId, texts };
  };
  draw().root.handlers.on_size_change?.({ width: 1300, height: 800 }, S.cx);
  return {
    view,
    shows: (text) => draw().texts.some((x) => x.includes(text)),
    has: (id) => draw().byId.has(id),
    click(id) { const el = draw().byId.get(id); assert.ok(el, `${id} is on the screen`); el.handlers.on_click({}, S.cx); },
    tick() { for (const fn of S.ticks) fn(S.cx); },
  };
}

// ---- Quick Actions ---------------------------------------------------------------------------

const deploy = { id: "deploy", name: "Deploy", script: "make deploy" };
const writeActions = (text) => { fs.mkdirSync(path.dirname(ACTIONS), { recursive: true }); fs.writeFileSync(ACTIONS, text); };
const readActions = () => fs.readFileSync(ACTIONS, "utf8");

/** Types a new action into the form and saves it. */
async function addAction(ui, name) {
  ui.click("qa-new");
  ui.view.f.name.set_value(name);
  ui.view.script.set_value("echo 1");
  ui.click("qa-save");
  await until("the save ends", () => !ui.view.saving);
}

test("Quick Actions: a list file that can't be used is named on the screen and never saved over", async () => {
  const damaged = {
    "a bare list": [[deploy], '{ "actions": [ … ] }'],
    "another key": [{ Actions: [deploy] }, '{ "actions": [ … ] }'],
    "no list": [{ actions: { deploy } }, '{ "actions": [ … ] }'],
    "an entry that is not an action": [{ actions: [deploy, "git pull"] }, "action 2"],
    "a script in lines": [{ actions: [{ ...deploy, script: ["git pull", "make deploy"] }] }, '"script" of action 1'],
    "a copied action with the same id": [{ actions: [deploy, { ...deploy, script: "make rollback" }] }, 'the id "deploy"'],
    "an id the mod would replace": [{ actions: [{ ...deploy, id: "my deploy" }] }, '"my deploy"'],
    "cut JSON": ['{ "actions": [ { "name": "Deploy", "scr', "JSON"],
    "an empty file": ["", "JSON"],
  };
  for (const [what, [content, reason]] of Object.entries(damaged)) {
    const text = typeof content === "string" ? content : JSON.stringify(content);
    writeActions(text);
    const ui = await open("quick-actions");
    await until(`${what}: the file is named`, () => ui.shows(DATA));
    assert.ok(ui.shows(reason), `${what}: the reason is on the screen`);
    assert.equal(ui.shows("No actions yet"), false, `${what}: it is not called an empty list`);
    await addAction(ui, "New one");
    assert.equal(readActions(), text, `${what}: the file is as the person left it`);
    assert.ok(S.notes.at(-1).body.includes(DATA), `${what}: the refused save says where the file is`);
    assert.equal(ui.view.f?.name.value(), "New one", `${what}: the form comes back with what was typed`);
  }
});

test("Quick Actions: a repaired or moved list works again without opening the panel anew", async () => {
  writeActions(JSON.stringify([deploy]));
  const ui = await open("quick-actions");
  await until("the file is named", () => ui.shows(DATA));
  writeActions(JSON.stringify({ actions: [deploy] }));
  ui.tick();
  await until("the repaired list shows", () => ui.shows("Deploy") && !ui.shows(DATA));

  writeActions("broken");
  const again = await open("quick-actions");
  await until("the file is named again", () => again.shows(DATA));
  fs.renameSync(ACTIONS, `${ACTIONS}.old`);
  again.tick();
  await until("an empty list", () => again.shows("No actions yet"));
  await addAction(again, "New one");
  assert.deepEqual(JSON.parse(readActions()).actions.map((a) => a.name), ["New one"]);
});

test("Quick Actions: a save changes one action and leaves everything else a person wrote", async () => {
  const mine = {
    note: "for the team",
    actions: [
      { ...deploy, id: "Deploy_1", shell: "fish", icon: "rocket", where: "terminal", owner: { name: "ops" } }, // values this mod has no choice for
      { id: "logs", name: "Logs", script: "tail -f log" },
      { name: "No id", script: "echo 1" },
    ],
  };
  writeActions(JSON.stringify(mine));
  const ui = await open("quick-actions");
  await until("the list shows", () => ui.shows("Logs"));
  ui.view.pin(S.cx, ui.view.list.find((a) => a.id === "logs"));
  await until("the save", () => readActions().includes("pinned"));
  const { updatedAt: _at, ...logs } = JSON.parse(readActions()).actions[1];
  assert.deepEqual(logs, { ...mine.actions[1], pinned: true });
  const { id, ...unnamed } = JSON.parse(readActions()).actions[2];
  assert.ok(id, "an action without an id gets one");
  assert.deepEqual(unnamed, { name: "No id", script: "echo 1" });
  assert.equal(JSON.parse(readActions()).note, mine.note);
  assert.deepEqual(JSON.parse(readActions()).actions[0], mine.actions[0]);

  ui.view.edit(S.cx, ui.view.list.find((a) => a.id === "Deploy_1"));
  ui.view.script.set_value("make deploy ENV=prod");
  ui.click("qa-save");
  await until("the edit", () => readActions().includes("ENV=prod"));
  const { updatedAt: _, ...edited } = JSON.parse(readActions()).actions[0];
  assert.deepEqual(edited, { ...mine.actions[0], script: "make deploy ENV=prod" });
});
