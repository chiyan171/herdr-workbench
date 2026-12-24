// A prompt goes to the terminal the person last used and runs nothing by itself, and hand-written quick
// actions are never wiped. The mods run whole here, on real files, with elements that record their handlers.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const S = globalThis.__fill = {};
const appHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-fill-"))).replace(/\\/g, "/");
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
  export const v_virtual_list = (id, n, _h, _key, rows) => { const e = el("list"); e.props.id = id; e.kids.push(...rows({ start: 0, end: Math.min(n, 30) })); return e; };`;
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
fs.cpSync(fileURLToPath(new URL("../overlay/mods/prompt-manager", import.meta.url)), `${appHome}/mods/prompt-manager`, { recursive: true });
after(() => { hooks.deregister(); fs.rmSync(appHome, { recursive: true, force: true }); });

globalThis[Symbol.for("herdr.nodeBin.v1")] = process.execPath;
// A stand-in for hc: draws a terminal as `hc attach --observe` does (recorded from zsh and bash 3.2), then waits like it.
globalThis[Symbol.for("herdr.toolBins.v1")] = new Map([["hc", `${appHome}/hc`]]);
const NO_SH = process.platform === "win32" && "the stand-in for hc is a shell script";
const MODES = "\x18\x1b[!p\x1b[?2026l\x1b[?1004h\x1b[?2004l\x1b[?1l\x1b[?1049l\x1b[H\x1b[2J";
const DRAWN = { zsh: `${MODES}\x1b[?2004h\x1b[3g\x1b[H% `, bash: `${MODES}\x1b[3g\x1b[Hbash-3.2$ `, "Claude Code": `${MODES}\x1b[?1004h\x1b[?2004h\x1b[H> `, sleep: `${MODES}\x1b[H% sleep 60` };
fs.writeFileSync(`${appHome}/hc`, `#!/bin/sh\n[ "$1 $2" = "attach --observe" ] && cat "${appHome}/drawn-$3" || exit 3\nexec sleep 30\n`, { mode: 0o755 });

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
    exec: (cmd, args) => new Promise((done) => execFile(cmd, args, { maxBuffer: 64e6 }, (e, stdout, stderr) => done({ code: e ? 1 : 0, stdout, stderr }))),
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
    text: (re) => draw().texts.find((x) => re.test(x)),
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

// ---- Prompts: where a prompt goes -------------------------------------------------------------

const LIBRARY = `${DATA}/prompt-manager/prompts.json`;
const terminal = (id, tab, name = "zsh") => ({ pane: `pane-${id}`, terminal: id, tab, name: null, title: id, program: { name } });

/**
 * A window with these tabs, the prompt panel in one of its own, and Herdr's rules: a paste goes to
 * whatever has the focus. `S.pasted` holds [terminal, text] of each.
 */
async function promptPanel(tabs, { last = null, prompts = { "P-01": "echo one" }, dock = false } = {}) {
  fs.mkdirSync(path.dirname(LIBRARY), { recursive: true });
  fs.writeFileSync(LIBRARY, JSON.stringify({ revision: 1, categories: [{ id: "general", label: "General" }], prompts: Object.entries(prompts).map(([id, prompt]) => ({ id, title: `title of ${id}`, prompt, category: "general" })) }));
  const list = Object.keys(tabs).map((id, i) => ({ id, index: i + 1, name: String(i + 1), named: false, active: false }));
  if (!dock) list.push({ id: "prompts", index: list.length + 1, name: "Prompts", named: true, active: false });
  S.spaces = [{ id: "sp", active: true, tabs: list }, { id: "other", active: false, tabs: [{ id: "far", index: 1, name: "1", named: false, active: true }] }];
  S.panes = [...Object.values(tabs).flat(), terminal("t9", "far"), ...(dock ? [] : [{ pane: "pane-prompts", terminal: null, mod: "prompt-manager", tab: "prompts" }])];
  S.pasted = [];
  const show = (tab) => { for (const t of list) t.active = t.id === tab; };
  const focus = (p) => { show(p.tab); S.focused = { space: "sp", tab: p.tab, pane: p.pane, terminal: p.terminal, shown: null }; };
  S.run = (name, args) => {
    if (name === "tab.select") { const p = S.panes.find((x) => x.tab === args.id); if (p) focus(p); }
    if (name === "pane.focus") { const p = S.panes.find((x) => x.pane === args.pane); if (p) focus(p); }
    if (name === "terminal.paste") S.pasted.push([S.focused.terminal, S.clipboard]);
  };
  for (const p of S.panes) if (DRAWN[p.program?.name]) fs.writeFileSync(`${appHome}/drawn-${p.terminal}`, DRAWN[p.program.name]);
  S.close = (id) => { S.panes = S.panes.filter((x) => x.terminal !== id); };
  if (last) S.shared["quick-actions.target"] = { terminal: last, space: "sp", tab: S.panes.find((x) => x.terminal === last)?.tab };
  focus(dock ? S.panes.find((x) => x.terminal === last) : S.panes.at(-1));
  const ui = await open("prompt-manager", dock ? {} : { standalone: true });
  await until("the library shows", () => ui.view.byId.has(Object.keys(prompts)[0]));
  ui.fill = async (id = "P-01") => {
    ui.view.selectDetail(id, S.cx);
    const seen = S.notes.length;
    ui.click("pm-d-paste");
    await until("the fill ends", () => S.notes.length > seen);
    await ui.view.saveQueue; // the count of uses: it must not end in the next test
    return S.notes[seen];
  };
  ui.target = () => { ui.view.selectDetail("P-01", S.cx); return ui.text(/^填入到|^当前 Space/); };
  return ui;
}

test("Prompts: the text goes to the terminal last used in a split, and the panel names it first", async () => {
  const tabs = () => ({ one: [terminal("t1", "one"), terminal("t2", "one", "Claude Code")], two: [terminal("t3", "two")] });
  for (const [last, says] of [["t2", "标签 1 · Claude Code（第 2 个终端，共 2 个）"], ["t1", "标签 1 · zsh（第 1 个终端，共 2 个）"], ["t3", "标签 2 · zsh"]]) {
    const ui = await promptPanel(tabs(), { last });
    ui.view.selectDetail("P-01", S.cx);
    const named = ui.shows(`填入到 ${says}`);
    const note = await ui.fill();
    assert.deepEqual(S.pasted, [[last, "echo one"]]);
    assert.ok(named, `${last} is named before the click`);
    assert.ok(note.title.includes(says), "and after it");
  }
});

test("Prompts: beside a terminal in the dock, the text goes to the one with the focus", async () => {
  const ui = await promptPanel({ one: [terminal("t1", "one"), terminal("t2", "one")] }, { last: "t2", dock: true });
  S.shared["quick-actions.target"] = { terminal: "t1", space: "sp", tab: "one" }; // half a second old
  await ui.fill();
  assert.deepEqual(S.pasted, [["t2", "echo one"]]);
});

test("Prompts: a closed terminal gets nothing, and the panel says so or names the next one", async () => {
  let ui = await promptPanel({ one: [terminal("t1", "one"), terminal("t2", "one")] }, { last: "t2" });
  assert.match(ui.target(), /第 2 个终端/);
  S.close("t2");
  assert.equal(ui.target(), "填入到 标签 1 · zsh");
  await ui.fill();
  assert.deepEqual(S.pasted, [["t1", "echo one"]]);

  // It closes after the click, before the text is there: no other terminal may get it.
  ui = await promptPanel({ one: [terminal("t1", "one"), terminal("t2", "one")] }, { last: "t2" });
  const { run } = S;
  S.run = (...a) => { if (a[0] === "tab.select") S.close("t2"); return run(...a); };
  S.clipboard = null;
  const note = await ui.fill();
  assert.deepEqual(S.pasted, []);
  assert.equal(S.clipboard, "echo one");
  assert.match(note.title, /没有填入，已复制到剪贴板/);

  // The last used one is in another space, and this one has none.
  ui = await promptPanel({}, { last: "t9" });
  assert.match(ui.target(), /只复制到剪贴板/);
  await ui.fill();
  assert.deepEqual(S.pasted, []);
});

const LINES = "echo one\necho two\necho three";

test("Prompts: several lines are put in only where they can't run, else they wait on the clipboard", { skip: NO_SH }, async () => {
  for (const [program, takes] of [["zsh", true], ["Claude Code", true], ["bash", false], ["sleep", false], ["unknown to hc", false]]) {
    const ui = await promptPanel({ one: [terminal("t1", "one", program)] }, { last: "t1", prompts: { "P-01": "echo one", "P-02": LINES, "P-03": "echo one\recho two" } });
    for (const [id, text] of [["P-02", LINES], ["P-03", "echo one\recho two"]]) {
      S.pasted = [];
      S.clipboard = null;
      const note = await ui.fill(id);
      assert.deepEqual(S.pasted, takes ? [["t1", text]] : [], `${program}: ${JSON.stringify(text)}`);
      assert.equal(S.clipboard, text, `${program}: the text is as it was written`);
      assert.match(note.title, takes ? /^已填入/ : /没有填入，已复制到剪贴板/);
      if (!takes) assert.equal(S.focused.tab, "prompts", "the person stays where they were");
    }
    await ui.fill("P-01");
    assert.deepEqual(S.pasted.at(-1), ["t1", "echo one"], `${program}: one line runs nowhere`);
    fs.rmSync(`${appHome}/drawn-t1`, { force: true });
  }
});

// ---- Prompts: a large library -----------------------------------------------------------------

/**
 * How long `work` keeps Herdr's engine busy with text. V8 is too fast to show it, so this counts the characters
 * at the speed measured there: 0.2 µs for each one a loop reads, 0.035 µs for each one a replace goes over.
 * Herdr stops a draw after 50 ms and other work after about 500 ms, without an error a mod could catch.
 */
function engineMs(work) {
  const { charCodeAt, replace } = String.prototype;
  let us = 0;
  String.prototype.charCodeAt = function (...a) { us += 0.2; return charCodeAt.apply(this, a); };
  String.prototype.replace = function (...a) { us += this.length * 0.035; return replace.apply(this, a); };
  try { work(); } finally { Object.assign(String.prototype, { charCodeAt, replace }); }
  return us / 1000;
}
const DRAW = 50, WORK = 500;

const long = (n) => `Check 「number ${n}」 of the plan. `.padEnd(2500, "Say what you Changed，and why. ");
const many = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`P-${i + 1}`, long(i + 1)]));

test("Prompts: 1500 long prompts load, and a second view keeps up with an edit", async () => {
  const ui = await promptPanel({ one: [terminal("t1", "one")] }, { last: "t1", prompts: many(1500) });
  assert.ok(engineMs(() => ui.view.rebuildPrepared()) < WORK, "Herdr lets the load finish");
  const dock = await open("prompt-manager");
  ui.view.togglePin(ui.view.byId.get("P-7"), S.cx);
  assert.ok(engineMs(() => dock.view.render(S.cx)) < DRAW, "Herdr lets the other view draw");
  assert.equal(dock.view.byId.get("P-7").pinned, true);
  await ui.view.saveQueue;
});

test("Prompts: a search of two words fits in a draw, in 1500 long prompts and in a bin of 1500", async () => {
  const ui = await promptPanel({ one: [terminal("t1", "one")] }, { last: "t1", prompts: many(1500) });
  const search = (query) => { ui.view.searchInput.set_value(query); return engineMs(() => ui.view.render(S.cx)); };
  assert.ok(search("NUMBER 1234") < DRAW, "Herdr lets the list draw");
  assert.deepEqual(ui.view.getPlan().items.map((p) => p.id), ["P-1234"]);

  search("");
  ui.view.deleteImmediate([...ui.view.byId.values()], S.cx);
  ui.view.switchScope("trash", { isThreePane: true });
  let beside = null; // work that a draw leaves for after it
  S.cx.spawn = (fn) => { beside = fn; };
  assert.ok(search("NUMBER 1234") < DRAW, "Herdr lets the bin draw");
  assert.ok(ui.shows("正在搜索…"));
  assert.equal(ui.shows("未找到匹配"), false, "nobody has looked yet");
  await beside(S.cx);
  assert.ok(search("NUMBER 1234") < DRAW, "Herdr lets the hits draw");
  assert.deepEqual(ui.view.getPlan().items.map((p) => p.id), ["P-1234"]);
  search("number absent");
  assert.ok(ui.shows("未找到匹配"));
  await ui.view.saveQueue;
});
