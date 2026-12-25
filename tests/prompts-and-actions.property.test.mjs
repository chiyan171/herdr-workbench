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
import { mulberry32 } from "./fuzz-rng.mjs";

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
  export const window = () => ({ platform: S.platform, visible: true, active: true }), app = window, theme = () => new Proxy({}, { get: () => "#112233" });
  export const spaces = () => S.spaces, panes = () => S.panes, focused = () => S.focused, terminals = list, agents = list, machines = list, layout = none, props = () => S.props;
  export const shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.shared[k] = v; };
  export const notify = (n) => { S.notes.push(n); }, run = (...a) => S.run(...a), openOverlay = none, closeOverlay = none;
  export const nextCommand = () => S.next(), knownAgents = async () => [], pickFiles = async () => [], pickFolder = async () => null;
  export const readTextFile = (p) => S.read(p), writeTextFile = (p, t, was) => S.write(p, t, was);
  export const exec = (cmd, args) => S.exec(cmd, args ?? []), hc = (args) => S.hc(args);`;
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
    platform: process.platform === "win32" ? "windows" : "macos", next: () => new Promise(() => {}), hc: async () => ({ code: 1, stdout: "", stderr: "" }),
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
    draw, has: (id) => draw().byId.has(id),
    /** In a dialog Esc comes as the action that leave-guard.js binds it to. */
    key(key) { const on = draw().root.handlers; (key === "escape" && on["on_action:quick-actions.leave-form"] || on.on_key_down)({ key }, S.cx); },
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

/** The list file in memory, and what the mod began has ended. */
function fakeFile(text) {
  const disk = { text, full: false };
  S.read = async (p) => (p === ACTIONS ? disk.text : null);
  S.write = async (p, now, was) => {
    if (disk.full) throw new Error("disk full");
    if (was !== disk.text) throw new Error("the file changed on disk");
    disk.text = now;
  };
  return disk;
}
const settled = async () => { for (let i = 0; i < 2; i++) { await fs.promises.mkdir(DATA, { recursive: true }); for (let k = 0; k < 8; k++) await new Promise(setImmediate); } };

const WORDS = ["Deploy", "日本", "a\"b\\c", "x y", "-1", "git pull\n  make", "{folder}"], ID = "abcXYZ019-_";
/** One action as a person writes it: some of the keys, values and keys this mod does not know, any id it takes. */
function handWritten(rng, i) {
  const pick = (list) => list[Math.floor(rng() * list.length)], some = (k, v) => (rng() < 0.5 ? { [k]: v } : {});
  return {
    ...(rng() < 0.8 ? { id: `${i}${Array.from({ length: rng() * 62 }, () => pick(ID)).join("")}` } : {}),
    name: pick(WORDS), script: pick(WORDS), ...some("shell", pick(["fish", "ps", "auto"])), ...some("icon", pick(["rocket", "zap"])), ...some("where", pick(["terminal", "tab", "background"])),
    ...some("pinned", pick([true, false, "yes"])), ...some("confirm", pick([true, 1])), ...some("source", pick(["inline", "url"])), ...some("owner", { name: pick(WORDS) }), ...some("filter", pick(["", "D:/x"])),
  };
}

test("Quick Actions: whatever a person wrote in the list file, no save loses any of it, and one that can't be used is named, never written, and read again once it is repaired", async () => {
  const rng = mulberry32(1401), pick = (list) => list[Math.floor(rng() * list.length)], yes = (p) => rng() < p, at = (list) => Math.floor(rng() * list.length);
  const damage = [
    (j) => JSON.stringify(j.actions), (j) => JSON.stringify({ Actions: j.actions }), (j) => JSON.stringify({ actions: Object.fromEntries(j.actions.entries()) }), () => "null", () => "", () => "7",
    (j) => { const t = JSON.stringify(j); return t.slice(0, 1 + Math.floor(rng() * (t.length - 1))); },
    (j) => { j.actions.splice(at(j.actions), 0, pick(["git pull", null, 3, ["ls"]])); return JSON.stringify(j); },
    (j) => { pick(j.actions)[pick(["name", "script", "file", "filter"])] = pick([["a", "b"], 7, { a: 1 }, true]); return JSON.stringify(j); },
    (j) => { j.actions.push({ ...pick(j.actions), id: "same" }, { name: "x", id: "same" }); return JSON.stringify(j); },
    (j) => { pick(j.actions).id = pick(["my deploy", "", "é", "a".repeat(65), 5, "a.b"]); return JSON.stringify(j); },
  ];
  for (let i = 0; i < 250; i++) {
    const mine = { ...(yes(0.5) ? { note: pick(WORDS), "for": [1, { a: null }] } : {}), actions: Array.from({ length: 1 + rng() * 4 }, (_, k) => handWritten(rng, k)) };
    const broken = yes(0.5) && pick(damage)(structuredClone(mine)), disk = fakeFile(broken === false ? JSON.stringify(mine) : broken), said = `seed 1401 case ${i}: ${disk.text}`;
    S.shared = { "quick-actions.runner": { at: Date.now() } };
    const ui = await open("quick-actions");
    await settled();
    if (broken !== false) {
      assert.ok(ui.shows(DATA) && !ui.shows("No actions yet"), `the file is not named, or passes for an empty list. ${said}`);
      ui.click("qa-new");
      ui.view.f.name.set_value(`New ${i}`);
      ui.view.script.set_value("echo 1");
      ui.click("qa-save");
      await settled();
      assert.equal(disk.text, broken, `a save wrote over what the person left. ${said}`);
      assert.equal(ui.view.f?.name.value(), `New ${i}`, `what was typed is gone. ${said}`);
      disk.text = JSON.stringify(mine);
      ui.tick();
      await settled();
      ui.view.endForm();
      assert.ok(!ui.shows(DATA) && ui.view.list.length === mine.actions.length, `the repaired file is not read again. ${said}`);
    }
    const n = at(mine.actions), it = ui.view.list[n], what = pick(["pin", "edit", "remove", "add"]), want = structuredClone(mine);
    if (what === "pin") { ui.view.pin(S.cx, it); want.actions[n].pinned = !(mine.actions[n].pinned === true); }
    if (what === "remove") { ui.view.remove(S.cx, it); want.actions.splice(n, 1); }
    if (what === "add") want.actions.push({ name: "Added", script: "ls" });
    if (what === "edit") want.actions[n].script = "make x";
    if (what === "add" || what === "edit") {
      ui.view.edit(S.cx, what === "edit" ? it : null);
      if (what === "add") ui.view.f.name.set_value("Added");
      ui.view.script.set_value(want.actions.at(what === "add" ? -1 : n).script);
      ui.click("qa-save");
    }
    await settled();
    const now = JSON.parse(disk.text), ids = now.actions.map((a) => a.id);
    // Each id a person gave is still there, each action has one, and only the time of the change is new.
    assert.equal(new Set(ids.filter(Boolean)).size, ids.length, `${what}: an id is missing or there twice. ${said}`);
    now.actions.forEach((a, k) => { const w = want.actions[k]; delete a.updatedAt; if (w && !w.id) delete a.id; if (what === "add" && k === want.actions.length - 1) for (const key of Object.keys(a)) if (!(key in w)) delete a[key]; });
    if (what === "edit") for (const key of ["name", "script"]) now.actions[n][key] = now.actions[n][key].trim(), want.actions[n][key] = want.actions[n][key].trim();
    assert.deepEqual(now, want, `${what} changed something else. ${said}`);
  }
});

test("Quick Actions: whatever is clicked, typed and refused, a typed action is in the form, asked about, kept or saved; Esc answers a question before it closes anything", async () => {
  for (let seed = 1; seed <= 30; seed++) {
    const rng = mulberry32(1500 + seed), pick = (list) => list[Math.floor(rng() * list.length)], log = [], disk = fakeFile(null), closed = [];
    S.shared = { "quick-actions.runner": { at: Date.now() * (seed % 2) } };
    const start = async () => { S.ticks = []; const ui = await open("quick-actions", { overlay: "o1" }); ui.view.close_ = () => { closed.push(1); }; await settled(); return ui; };
    let ui = await start(), n = 0;
    const typed = new Set(); // the texts that are nowhere saved and that nobody agreed to drop
    const saved = () => JSON.parse(disk.text ?? '{"actions":[]}').actions.map((a) => a.script);
    for (let step = 0; step < 45; step++) {
      const v = ui.view, form = ui.has("qa-save"), asks = ui.has("leave-form"), question = v.confirmDelete, said = () => `seed ${1500 + seed} step ${step}: ${log.join(" ")}`;
      const does = {
        new: !asks && ui.has("qa-new") && (() => ui.click("qa-new")),
        edit: !form && v.list.length && (() => v.edit(S.cx, pick(v.list))),
        type: form && !asks && (() => {
          typed.delete(v.script.value());
          const text = `echo #${++n}#`;
          if (rng() < 0.7) v.f.name.set_value(`A${n}`);
          v.script.set_value(text);
          typed.add(text);
        }),
        save: form && (() => ui.click(asks ? "leave-save" : "qa-save")),
        drop: asks && (() => { typed.delete(v.script.value()); ui.click("leave-drop"); }),
        esc: () => ui.key("escape"),
        enter: asks && (() => ui.key("enter")),
        cancel: form && !asks && (() => ui.click(pick(["qa-cancel", "qa-back", "qa-close"]))),
        // The two clicks of a delete, of which the second may never come.
        delete: !form && v.list.length && (() => { const row = pick(v.list); if (v.confirmDelete === row.id && rng() < 0.3) { v.confirmDelete = null; v.remove(S.cx, row); } else v.confirmDelete = row.id; }),
        disk: () => { disk.full = !disk.full; },
        gone: async () => { v.close(S.cx); await settled(); ui = await start(); },
      };
      const what = pick(Object.keys(does).filter((k) => does[k]));
      log.push(what);
      const shut = closed.length, had = form ? v.script.value() : null;
      await does[what]();
      await settled();
      if (what === "esc" && question && !form && !asks) assert.ok(!ui.view.confirmDelete && closed.length === shut, `Esc closed the dialog over a delete question. ${said()}`);
      if (typed.has(had) && ["esc", "cancel", "new", "enter"].includes(what)) assert.ok(ui.has("qa-save") && closed.length === shut, `the form went without a question. ${said()}`);
      const kept = [ui.view.draft && ui.view.script.value(), ...(S.shared["quick-actions.drafts"] ?? []).map((d) => d.draft.script)];
      for (const text of saved()) typed.delete(text);
      for (const text of typed) assert.ok(kept.includes(text), `${text} is gone. ${said()}`);
      if (!ui.view.saving) assert.deepEqual(ui.view.list.map((a) => a.script), saved(), `the list shows what is not in the file. ${said()}`);
    }
  }
});

test("Quick Actions: a command that fails takes no later one with it, in the status item and in the dialog", async (t) => {
  t.mock.method(console, "log", () => {}); // what the mod says of each
  for (let seed = 1; seed <= 60; seed++) {
    const rng = mulberry32(1600 + seed), wait = [], opened = [];
    let bad = false;
    fakeFile(null);
    S.shared = {};
    S.next = () => new Promise((go) => wait.push(go));
    S.run = (...a) => { if (bad) throw new Error("no window"); opened.push(a[0]); };
    S.cx.spawn = (fn) => { fn(S.cx).catch(() => {}); }; // as in Herdr: a loop that throws just ends
    const ui = await open("quick-actions", { part: seed % 2 ? "status" : "dialog", overlay: "o1" });
    await settled();
    const after = ui.view.search && { ...S.cx.timer };
    if (after) S.cx.timer.after = () => { if (bad) throw new Error("the view is gone"); };
    for (let i = 0; i < 12; i++) {
      bad = rng() < 0.4;
      const go = wait.shift(), said = `seed ${1600 + seed} command ${i}`;
      assert.ok(go, `nobody waits for a command any more. ${said}`);
      const had = opened.length;
      if (seed % 2) go("open"); else { ui.view.endForm(); go("new"); }
      await new Promise(setImmediate);
      if (!bad) assert.ok(seed % 2 ? opened.length > had : ui.has("qa-save"), `the command did nothing. ${said}`);
    }
    if (after) S.cx.timer = after;
  }
});

test("Quick Actions: a script on any machine starts with a program that is there", async () => {
  const rng = mulberry32(1701), yes = (p) => rng() < p, V = await import("../overlay/mods/quick-actions/vars.js"), { runAction } = await import("../overlay/mods/quick-actions/run.js");
  fakeFile(null);
  for (let i = 0; i < 120; i++) {
    const on = `m${i}`, unix = yes(0.3), has = new Set(unix ? ["sh", "bash", "git"] : ["pwsh", "powershell"].filter(() => yes(0.6))), home = unix ? "/home/me" : "C:\\Users\\me", said = `seed 1701 case ${i}: ${on} has ${[...has]}`;
    const ran = [];
    S.exec = async (cmd, args) => {
      if (!has.has(cmd)) { if (yes(0.5)) throw new Error(`${cmd}: not found`); return { code: 127, stdout: "", stderr: "" }; }
      return { code: 0, stdout: cmd === "sh" ? `Linux\n${home}\n` : args.at(-1) === "$HOME" ? `${home}\r\n` : "bash=C:\\Git\\bin\\bash.exe\r\npython=py\r\n", stderr: "" };
    };
    S.hc = async (args) => { if (args[0] === "run") ran.push(args.slice(args.indexOf("--") + 1)); return { code: 0, stdout: JSON.stringify({ address: "t9", path: unix ? "/tmp/x.ps1" : "C:/x.ps1" }), stderr: "" }; };
    S.spaces = [{ id: "sp", active: true, machine: on, tabs: [{ id: "tab", index: 1, name: "1" }] }];
    S.panes = [{ pane: "p", terminal: "t1", tab: "tab", cwd: unix ? "/w" : "C:/w", program: { name: "zsh" } }];
    const target = { space: "sp", tab: "tab", terminal: "t1", machine: on, folder: S.panes[0].cwd, branch: null };
    if (!has.size) continue; // a Windows machine without any PowerShell can't say what it is
    assert.deepEqual(await V.machineInfo(on), { windows: !unix, home: home.replaceAll("\\", "/") }, said);
    if (unix) continue; // Unix scripts run with the person's own shell
    await runAction(S.cx, { id: `a${i}`, name: "x", source: "inline", script: "ls", where: "background", shell: "auto", filter: "" }, target);
    assert.ok(ran.length === 1 && has.has(ran[0][0]), `it starts ${ran[0]?.[0]}. ${said}`);
  }
});

test("Quick Actions: a notice that comes and goes moves nothing on the screen", async () => {
  const rng = mulberry32(1801), flow = (n) => (typeof n === "string" ? n : n?.kids && !("absolute" in n.props) ? [n.tag, n.props.id, n.kids.map(flow).filter((x) => x !== null)] : null);
  for (let i = 0; i < 60; i++) {
    fakeFile(JSON.stringify({ actions: Array.from({ length: rng() * 5 }, (_, k) => handWritten(rng, k)) }));
    S.shared = {};
    const ui = await open("quick-actions");
    await settled();
    const has = () => ui.has("qa-notice-toast"), was = flow(ui.draw().root);
    assert.ok(has(), `seed 1801 case ${i}: without a runner it says so`);
    S.shared["quick-actions.runner"] = { at: Date.now() };
    assert.ok(!has(), `seed 1801 case ${i}`);
    assert.deepEqual(flow(ui.draw().root), was, `seed 1801 case ${i}: the rows move when the notice goes`);
  }
});

// ---- Prompts: where a prompt goes -------------------------------------------------------------

const LIBRARY = `${DATA}/prompt-manager/prompts.json`;
const terminal = (id, tab, name = "zsh") => ({ pane: `pane-${id}`, terminal: id, tab, name: null, title: id, program: { name } });

/**
 * A window with these tabs, the prompt panel in one of its own, and Herdr's rules: a paste goes to
 * whatever has the focus. `S.pasted` holds [terminal, text] of each.
 */
async function promptPanel(tabs, { last = null, prompts = { "P-01": "echo one" }, dock = false } = {}) {
  Object.assign(globalThis.__herdrPromptManagerCache ?? {}, { store: null, loaded: false, rev: 0 });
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

test("Prompts: whatever tabs and splits are open, the named terminal gets the text whole or nobody does, and it never runs", async () => {
  const LINES_IN = ["\n", "\r", "\r\n", "\t", "\x07"], OK = (stdout) => Promise.resolve({ code: 0, stdout, stderr: "" });
  for (let seed = 3400; seed < 3480; seed++) {
    const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)], tabs = {}, takes = {};
    for (let i = int(4) + (seed % 8 > 0); i > 0; i--) tabs[`tab${i}`] = Array.from({ length: 1 + int(3) }, (_, k) => terminal(`t${i}${k}`, `tab${i}`, pick(["zsh", "bash", "Claude Code"])));
    const here = Object.values(tabs).flat(), dock = here.length > 0 && r() < 0.4, last = r() < 0.15 ? "t9" : here.length ? pick(here).terminal : null;
    const words = pick(["echo one", "- a point", "正文"]), prompt = r() < 0.5 ? words : `${words}${pick(LINES_IN)}rm -rf build`, lines = prompt !== words;
    const lib = { ok: true, store: { revision: 1, categories: [{ id: "general", label: "General" }], prompts: [{ id: "P-01", title: "One", prompt, category: "general" }] } }, { exec } = S;
    S.exec = (_cmd, args) => (args.includes("load") ? OK(JSON.stringify(lib)) : args.includes("save") ? OK('{"ok":true,"revision":2}') : args.some((a) => String(a).endsWith("paste-mode.mjs")) ? OK(takes[args.at(-1)] ? "1" : "0") : OK(process.execPath));
    for (const x of here) takes[x.terminal] = r() < 0.5;
    const ui = await promptPanel(tabs, { last: dock && last === "t9" ? here[0].terminal : last, prompts: { "P-01": prompt }, dock });
    const start = S.focused, used = S.shared["quick-actions.target"] = last && { terminal: last, space: "sp", tab: here.find((x) => x.terminal === last)?.tab };
    ui.view.selectDetail("P-01", S.cx);
    if (here.length > 1 && r() < 0.25) S.close(pick(here.filter((x) => x.pane !== start.pane)).terminal);
    const open_ = here.filter((x) => S.panes.includes(x)), named = ui.text(/^填入到|^当前 Space/), case_ = `seed ${seed}: ${JSON.stringify({ tabs: open_.map((x) => x.terminal), last: used?.terminal, dock, prompt })}, "${named}"`;
    const called = (x) => { const split = open_.filter((y) => y.tab === x.tab), name = `标签 ${Object.keys(tabs).indexOf(x.tab) + 1} · ${x.program.name}`; return `填入到 ${name}${split.length > 1 ? `（第 ${split.indexOf(x) + 1} 个终端，共 ${split.length} 个）` : ""}`; };
    // Beside a terminal it is the one that has the focus, else the one that was used last.
    const target = dock ? open_.find((x) => x.pane === start.pane) : open_.find((x) => x.terminal === last) ?? open_[0];
    if (!target) assert.match(named, /只复制到剪贴板/, case_);
    else if (dock || open_.some((x) => x.terminal === last)) assert.equal(named, called(target), `the terminal is named before the click (${case_})`);
    const gets = open_.find((x) => called(x) === named), goes = gets && !dock && r() < 0.2;
    if (goes) { const { run } = S; S.run = (...a) => { if (a[0] === "tab.select" || a[0] === "pane.focus") S.close(gets.terminal); return run(...a); }; }
    S.clipboard = null;
    const note = await ui.fill();
    const may = gets && !goes && (!lines || takes[gets.terminal]);
    assert.deepEqual(S.pasted, may ? [[gets.terminal, prompt]] : [], case_);
    assert.equal(S.clipboard, prompt, `the text is on the clipboard as it was written (${case_})`);
    assert.match(note.title, may ? /^已填入/ : /已复制到剪贴板/, case_);
    if (gets && lines && !takes[gets.terminal]) assert.equal(S.focused, start, `the person stays where they were (${case_})`);
    S.exec = exec;
  }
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

test("Prompts: whatever the size and the words of a library, Herdr lets it load, draw and search, and all of it is saved", async () => {
  const WORDS = ["plan", "Review", "正文", "Ｆｕｌｌ", "“quoted”", "code，and", "why", "number"], { write, exec } = S;
  for (let seed = 3500; seed < 3503; seed++) {
    const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)], n = 900 + int(700), size = 1000 + int(2000), saved = [];
    const body = (i) => { let s = `#${i}# `; while (s.length < size) s += `${pick(WORDS)} ${pick(WORDS)}${i % 7} `.repeat(8); return s; };
    const ui = await promptPanel({ one: [terminal("t1", "one")] }, { last: "t1", prompts: Object.fromEntries(Array.from({ length: n }, (_, i) => [`P-${i + 1}`, body(i + 1)])) });
    // What Herdr's writeTextFile takes, and a script that notes what it was given.
    const files = {};
    S.write = async (p, text) => { if (Buffer.byteLength(text) > 1 << 20) throw new Error("Text file exceeds 1 MiB"); files[p] = text; };
    S.exec = async (_cmd, args) => { if (args.includes("save")) saved.push(args.flatMap((a, i) => (args[i - 1] === "--in" ? [files[a]] : [])).join("")); return { code: 0, stdout: '{"ok":true,"revision":2}', stderr: "" }; };
    const at = `seed ${seed}: ${n} prompts of ${size}`;
    assert.ok(engineMs(() => ui.view.rebuildPrepared()) < WORK, `${at}: Herdr lets the load finish`);
    const dock = await open("prompt-manager"), id = `P-${1 + int(n)}`;
    ui.view.togglePin(ui.view.byId.get(id), S.cx);
    assert.ok(engineMs(() => dock.view.render(S.cx)) < DRAW, `${at}: Herdr lets the other view draw`);
    assert.equal(dock.view.byId.get(id).pinned, true, `${at}: and it shows the edit`);
    await ui.view.saveQueue;
    assert.ok(saved.length && JSON.parse(saved.at(-1)).prompts.every((p) => p.prompt === ui.view.byId.get(p.id).prompt) && !S.notes.some((x) => x.level === "error"), `${at}: all of it is saved`);
    const fold = (s) => s.normalize("NFKC").toLowerCase().replace(/[“”]/g, '"').replace(/[，]/g, ",");
    for (let q = 0; q < 4; q++) {
      const query = [`#${1 + int(n)}#`, pick(WORDS), pick(WORDS)].slice(q % 2, 2 + (q > 1)).join(" ");
      ui.view.searchInput.set_value(query);
      assert.ok(engineMs(() => ui.view.render(S.cx)) < DRAW, `${at}: Herdr lets the search for ${query} draw`);
      assert.deepEqual(ui.view.getPlan().items.map((p) => p.id).sort(), [...ui.view.byId.values()].filter((p) => fold(query).split(" ").every((w) => fold(`${p.title} ${p.prompt} general`).includes(w))).map((p) => p.id).sort(), `${at}: ${query} finds them all`);
    }
    // Hundreds go at once, over what was deleted before, and undo gives back those and nothing else.
    const { view } = ui, all = [...view.byId.values()], ids = (list) => list.map((p) => p.id).sort(), first = all.slice(0, 1 + int(5)), more = all.slice(20), older = { ...more[0], prompt: "another text that had this number" };
    view.store.trash.push(older);
    view.deleteImmediate(first, S.cx);
    view.undoBanner = null; // it goes after some seconds
    view.deleteImmediate(more, S.cx);
    assert.deepEqual(ids(view.store.trash), ids([older, ...first, ...more]), `${at}: 回收站 has every one of ${more.length}`);
    const banner = view.undoBanner;
    view.switchScope("trash", { isThreePane: true });
    assert.ok(engineMs(() => view.render(S.cx)) < DRAW, `${at}: Herdr lets 回收站 draw`);
    const { spawn } = S.cx;
    let beside = null; // work that a draw leaves for after it
    S.cx.spawn = (fn) => { beside = fn; };
    view.searchInput.set_value(`#${more[0].id.slice(2)}#`);
    assert.ok(engineMs(() => view.render(S.cx)) < DRAW, `${at}: Herdr lets a search in 回收站 draw`);
    S.cx.spawn = spawn;
    await beside?.(S.cx);
    assert.deepEqual([view.render(S.cx) && ids(view.getPlan().items)], [[more[0].id]], `${at}: and it finds the one`);
    view.searchInput.set_value("");
    view.switchScope("all", { isThreePane: true });
    view.undoBanner = banner;
    view.executeUndo(S.cx);
    assert.deepEqual([ids(view.store.trash), view.store.trash.find((p) => p.id === older.id)?.prompt, view.store.prompts.length], [ids([older, ...first]), older.prompt, n - first.length], `${at}: undo gives back what went last, and only that`);
    // The bin of another day: nobody has read those texts since the app began.
    view.store.trash.push(...Array.from({ length: n }, (_, i) => ({ ...older, id: `P-${n + 1 + i}`, prompt: body(n + 1 + i) })));
    view.switchScope("trash", { isThreePane: true });
    assert.ok(engineMs(() => view.render(S.cx)) < DRAW, `${at}: Herdr lets a 回收站 of ${n} more draw`);
    view.switchScope("all", { isThreePane: true });
    await view.saveQueue;
    await new Promise(setImmediate); // it hears of its save before the next library is there
    Object.assign(S, { write, exec });
  }
});

test("Prompts: it opens as wide as it was, a hair's breadth draws nothing again, and ✕ empties the search and nothing else", async () => {
  const shape = (root) => { const out = []; (function walk(n) { if (!n?.kids) return; if (n.props.id || n.props.w) out.push([n.props.id, n.props.w]); n.kids.forEach(walk); })(root); return JSON.stringify(out); };
  for (let seed = 3600; seed < 3614; seed++) {
    const r = mulberry32(seed), int = (n) => Math.floor(r() * n), width = 300 + int(1300), wide = r() < 0.5, props = wide ? { standalone: true } : {}, n = 3 + int(9);
    const ui = await promptPanel({ one: [terminal("t1", "one")] }, { last: "t1", dock: !wide, prompts: Object.fromEntries(Array.from({ length: n }, (_, i) => [`P-${i + 1}`, `text ${i % 3} number ${i}`])) });
    let drew = 0, stopped = 0, at = null, typing = 0;
    S.cx.notify = () => { drew++; };
    S.cx.stop_propagation = () => { stopped++; };
    const size = (v, w) => { drew = 0; v.render(S.cx).handlers.on_size_change({ width: w, height: 800 }, S.cx); return drew; }, said = `seed ${seed}: ${width} px${wide ? ", in a tab" : ""}`;
    size(ui.view, width);
    // Herdr tells a new view its width only after the first draw.
    const { default: Mod } = await import("../overlay/mods/prompt-manager/main.js"), next = new Mod();
    S.props = props;
    next.init(props, S.cx);
    const first = shape(next.render(S.cx));
    assert.equal(size(next, width), 0, `nothing is drawn twice (${said})`);
    assert.equal(shape(next.render(S.cx)), first, `it jumps as it opens (${said})`);
    assert.equal(size(next, width + 0.1 + r() * 0.8), 0, `a part of a pixel (${said})`);
    assert.equal(size(next, width + 40), 1, `another width (${said})`);

    const { view } = ui, listed = () => view.getPlan().items.map((p) => p.id), all = listed(), one = `P-${1 + int(n)}`;
    if (width > 900) view.selectDetail(one, S.cx); // a narrow panel shows either the list or one prompt
    const beside = view.detailId;
    assert.ok(!ui.has("pm-q-clr"), `nothing to empty (${said})`);
    view.searchInput.set_value(`${["number", "text", "nothing like it", " "][int(4)]} ${int(4)}`);
    Object.assign(view, { scroll: { scroll_to_item(i) { at = i; }, release() {} } });
    view.searchInput.focus = () => { typing++; };
    [drew, stopped] = [0, 0];
    ui.click("pm-q-clr");
    assert.deepEqual([view.searchInput.value(), listed(), view.detailId, ui.has("pm-q-clr")], ["", all, beside, false], `the whole list again, and the same prompt beside it (${said})`);
    assert.equal(stopped, 1, `the click goes through to what is below (${said})`);
    assert.deepEqual([at, typing, drew > 0], [0, 1, true], `the list begins at its top, and the person types on (${said})`);
    await view.saveQueue;
  }
});
