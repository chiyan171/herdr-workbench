// What a person typed is never dropped without a question, and a delete can be undone or asks properly.
// The mods run whole here, on elements that record their handlers: a test clicks what a person clicks
// and reads what the panel then draws.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";

const S = globalThis.__loss = {};
const appHome = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-loss-"));
fs.mkdirSync(path.join(appHome, "data/scheduler"), { recursive: true });
fs.writeFileSync(path.join(appHome, "data/scheduler/daemon.json"), JSON.stringify({ v: 1, port: 1, token: "t" }));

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
    set_value(v) { this.text = String(v); this.on_.change?.({}, globalThis.__loss.cx); }
    on(e, fn) { this.on_[e] = fn; return true; }
    focus() { globalThis.__loss.focused = this; this.on_.focus?.({}, globalThis.__loss.cx); }
    replace(v) { this.set_value(this.text + v); }
    release() {}
  }
  const field = { new: (o) => new Field(o) }, made = { new: () => el("state") };
  export class View {}
  export const div = () => el("div"), svg = (p) => el(p), v_flex = div, h_flex = div;
  export const InputState = field, TextareaState = field;
  export const TextView = { markdown: (_id, text) => { const e = el("text"); e.kids.push(String(text)); return e; } };
  export const Input = { new: (state) => { const e = el("input"); e.props.state = state; return e; } }, Textarea = Input;
  export const ScrollHandle = made, VirtualListScrollHandle = made, Scrollbar = { vertical: div, horizontal: div };
  export const v_virtual_list = (id, n, _h, _key, rows) => { const e = el("list"); e.props.id = id; e.kids.push(...rows({ start: 0, end: n })); return e; };`;
const herdr = `
  const S = globalThis.__loss, none = () => null, list = () => [];
  export const appHome = () => ${JSON.stringify(appHome)}, home = () => "/Users/me", checking = () => false, settings = () => ({}), keys = list;
  export const app = () => ({ platform: S.platform, visible: true, active: true }), window = app, theme = () => new Proxy({}, { get: () => "#112233" });
  export const spaces = list, panes = list, terminals = () => S.terminals, focused = none, props = () => S.props;
  export const shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.shared[k] = v; };
  export const notify = (n) => { S.notes.push(n); }, run = (...a) => { S.runs.push(a); };
  export const openOverlay = (o) => { S.opened.push(o); }, closeOverlay = (id) => { S.closed.push(id); };
  export const nextCommand = () => new Promise(() => {}), knownAgents = async () => [], pickFiles = async () => [], pickFolder = async () => null, watchFolder = none;
  export const readTextFile = async (p) => S.files[p] ?? null, writeTextFile = async (p, t) => { if (S.diskFull) throw new Error("disk full"); S.files[p] = t; };
  export const exec = (cmd, args) => S.exec(cmd, args ?? []), hc = async () => ({ code: 1, stdout: "", stderr: "" });`;
const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const hooks = registerHooks({ resolve: (spec, ctx, next) =>
  spec === "gpui-kit" || spec === "gpui-base" ? { url: url(kit), shortCircuit: true } : spec === "herdr" ? { url: url(herdr), shortCircuit: true } : next(spec, ctx) });
after(() => { hooks.deregister(); fs.rmSync(appHome, { recursive: true, force: true }); });

const prompt = (id, title, extra = {}) => ({ id, title, prompt: `body of ${id}`, category: "general", updated_at: "2026-01-01", ...extra });
const PROMPTS = () => ({ revision: 1, categories: [{ id: "general", label: "General" }, { id: "work", label: "Work" }], prompts: [prompt("P-01", "First"), prompt("P-02", "Second", { category: "work" })] });

const localStore = {};
globalThis.localStorage = { getItem: (k) => localStore[k] ?? null, setItem: (k, v) => { localStore[k] = String(v); }, removeItem: (k) => { delete localStore[k]; } };

beforeEach(() => {
  // What every copy of a mod shares in the app, as after a start.
  Object.assign(globalThis.__herdrPromptManagerCache ?? {}, { store: null, loaded: false, rev: 0 });
  Object.assign(globalThis[Symbol.for("scheduler.cache.v1")] ?? {}, { jobs: [], loaded: false });
  Object.assign(S, {
    platform: "macos", shared: {}, notes: [], runs: [], opened: [], closed: [], files: {}, terminals: [], props: {}, focused: null, diskFull: false,
    store: PROMPTS(), jobs: [],
    cx: {
      notify() {}, stop_propagation() {}, bind_keys() {}, write_to_clipboard() {}, sleep: async () => {},
      focus_handle: () => ({ focus() { S.focused = "panel"; } }),
      spawn(fn) { fn(S.cx); },
      timer: { after() {}, every: () => ({ cancel() {} }) },
    },
    // The prompt store's own script, and the node it runs in.
    exec: async (_cmd, args) => {
      const [verb] = args.slice(2);
      if (verb === "load") return { code: 0, stdout: JSON.stringify({ ok: true, store: S.store }) };
      if (verb === "save") {
        if (S.diskFull) return { code: 1, stdout: "", stderr: "disk full" };
        S.store = { ...JSON.parse(S.files[args[args.indexOf("--in") + 1]]), revision: S.store.revision + 1 };
        return { code: 0, stdout: JSON.stringify({ ok: true, revision: S.store.revision }) };
      }
      return { code: 0, stdout: "/usr/local/bin/node", stderr: "" };
    },
  });
  // The scheduler's daemon.
  globalThis.fetch = async (at, init) => {
    const ep = new URL(at).pathname, body = init?.body ? JSON.parse(init.body) : {};
    if (ep === "/jobs/save") {
      if (S.diskFull) return new Response(JSON.stringify({ error: "disk full" }), { status: 500 });
      const job = { enabled: true, ...body, id: body.id ?? `job${S.jobs.length + 1}` };
      S.jobs = [...S.jobs.filter((j) => j.id !== job.id), job];
      return Response.json({ job });
    }
    return Response.json(ep === "/jobs" ? { jobs: S.jobs } : ep === "/jobs/runs" ? { runs: [] } : { ok: true });
  };
  // Everything that was started has ended, except the loops that wait for a command.
  // A read of our own ends after the reads the mods began before it.
  S.settle = async () => {
    for (let i = 0; i < 8; i++) {
      await fs.promises.readFile(new URL(import.meta.url));
      for (let k = 0; k < 5; k++) await new Promise((r) => setImmediate(r));
    }
  };
});

/** Opens a mod and drives it the way a person does. */
async function open(mod, { props = {}, width = 1300 } = {}) {
  S.props = props;
  const { default: Mod } = await import(`../overlay/mods/${mod}/main.js`);
  const view = new Mod();
  view.init(props, S.cx);
  const draw = () => {
    const byId = new Map(), texts = [];
    const root = view.render(S.cx);
    (function walk(n) {
      if (typeof n === "string") texts.push(n);
      if (n?.tag === "input") { texts.push(n.props.state.value()); if (n.props.state.value()) byId.set(n.props.state.value(), n); }
      if (!n?.kids) return;
      if (n.props.id) byId.set(n.props.id, n);
      n.kids.forEach(walk);
    })(root);
    return { root, byId, texts };
  };
  const size = () => draw().root.handlers.on_size_change?.({ width, height: 800 }, S.cx);
  size();
  await S.settle();
  const ui = {
    view,
    shows: (text) => draw().texts.some((x) => x.includes(text)),
    has: (id) => draw().byId.has(id),
    asks: () => draw().byId.has("leave-form"),
    async click(id, event = {}) {
      const el = draw().byId.get(id);
      assert.ok(el, `${id} is on the screen`);
      el.handlers.on_click(event, S.cx);
      await S.settle();
    },
    async row(list, id) { draw().byId.get(list).handlers.on_item_click(id, S.cx, {}); await S.settle(); },
    /** Types over the text field that reads `was`. */
    type(was, now) { const f = draw().byId.get(was).props.state; f.focus(); f.set_value(now); },
    /** In a dialog Esc comes as the action that leave-guard.js binds it to. */
    async key(key) {
      const on = draw().root.handlers, bound = key === "escape" && Object.keys(on).find((k) => k.endsWith(".leave-form"));
      on[bound || "on_key_down"]({ key }, S.cx);
      await S.settle();
    },
    async close() { view.close?.(S.cx); await S.settle(); },
  };
  await S.settle();
  return ui;
}

test("Prompts: another prompt, a list, batch mode, Cancel and Esc all ask before typed text goes", async () => {
  const ui = await open("prompt-manager", { props: { standalone: true } });
  const edit = async () => { await ui.row("pm-vlist", "P-01"); await ui.click("pm-d-edit"); };
  await edit();
  // Nothing changed: it goes at once.
  await ui.click("pm-ed-cancel");
  assert.ok(!ui.asks() && !ui.has("pm-ed-save"), "an untouched editor closes without a question");

  for (const [what, leave, there] of [
    ["another prompt", () => ui.row("pm-vlist", "P-02"), () => ui.shows("body of P-02")],
    ["batch mode", () => ui.click("pm-batch"), () => ui.shows("已选 0 条")],
    ["Cancel", () => ui.click("pm-ed-cancel"), () => !ui.has("pm-ed-save")],
    ["Esc", () => ui.key("escape"), () => !ui.has("pm-ed-save")],
    ["a new prompt", () => ui.click("pm-new"), () => ui.shows("新建 Prompt") && ui.has("pm-ed-save")],
  ]) {
    if (ui.has("pm-ed-save")) await ui.click("pm-ed-cancel");
    if (ui.shows("已选")) await ui.click("pm-batch");
    await edit();
    ui.type("First", `First, typed before ${what}`);
    await leave();
    assert.ok(ui.asks(), `${what} asks`);
    assert.ok(["放弃修改", "保存", "继续编辑"].every(ui.shows));
    await ui.key("enter");
    assert.ok(!ui.asks() && ui.shows(`First, typed before ${what}`), `${what}: Enter keeps editing`);
    await leave();
    await ui.click("leave-drop");
    assert.ok(there() && !ui.asks(), `${what}: discarding carries on with it`);
  }
  assert.equal(S.store.prompts.find((p) => p.id === "P-01").title, "First", "nothing discarded was saved");
});

test("Prompts: saving from the question carries on, and an empty field keeps the editor", async () => {
  const ui = await open("prompt-manager", { props: { standalone: true } });
  await ui.row("pm-vlist", "P-01");
  await ui.click("pm-d-edit");
  ui.type("body of P-01", "");
  await ui.row("pm-vlist", "P-02");
  await ui.click("leave-save");
  assert.ok(ui.has("pm-ed-save") && !ui.asks() && ui.shows("First"), "an empty body is refused and the editor stays");
  await ui.key("escape");
  await ui.click("leave-drop");
  await ui.click("pm-d-edit");
  ui.type("body of P-01", "a better body");
  await ui.row("pm-vlist", "P-02");
  await ui.click("leave-save");
  assert.ok(ui.shows("body of P-02") && !ui.has("pm-ed-save"), "the prompt that was clicked opens");
  assert.equal(S.store.prompts.find((p) => p.id === "P-01").prompt, "a better body");
});

test("Prompts: a scope or a category that covers the editor asks too, beside three panes it does not", async () => {
  for (const leave of [(ui) => ui.click("pm-sc-recent"), (ui) => ui.row("pm-cat-vlist", "work")]) {
    const ui = await open("prompt-manager", { width: 800 });
    await ui.row("pm-vlist", "P-01");
    await ui.click("pm-d-edit");
    ui.type("First", "typed in two panes");
    await leave(ui);
    assert.ok(ui.asks() && ui.shows("typed in two panes"));
    await ui.click("leave-drop");
    assert.ok(!ui.has("pm-ed-save"));
  }
  const wide = await open("prompt-manager", { props: { standalone: true } });
  await wide.row("pm-vlist", "P-01");
  await wide.click("pm-d-edit");
  wide.type("First", "typed in three panes");
  await wide.row("pm-cat-vlist", "work");
  assert.ok(!wide.asks() && wide.shows("typed in three panes") && wide.shows("Second"));
});

test("Prompts: the text survives closing the tab, and a failed save", async () => {
  let ui = await open("prompt-manager", { props: { standalone: true } });
  await ui.row("pm-vlist", "P-01");
  await ui.click("pm-d-edit");
  ui.type("First", "typed, then the tab was closed");
  await ui.close();
  ui = await open("prompt-manager", { width: 380 }); // the dock is another copy with its own storage
  await S.settle();
  assert.ok(ui.has("pm-ed-save") && ui.shows("typed, then the tab was closed"), "the next copy opens the editor with it");
  await ui.close();
  ui = await open("prompt-manager", { props: { standalone: true } });
  assert.ok(ui.shows("typed, then the tab was closed"));
  S.diskFull = true;
  await ui.click("pm-ed-save");
  assert.ok(ui.has("pm-ed-save") && ui.shows("typed, then the tab was closed"), "a save that failed opens it again");
  S.diskFull = false;
  await ui.click("pm-ed-save");
  assert.equal(S.store.prompts.find((p) => p.id === "P-01").title, "typed, then the tab was closed");
  await ui.close();
  ui = await open("prompt-manager", { props: { standalone: true } });
  assert.ok(!ui.has("pm-ed-save"), "once it is saved nothing opens by itself");
});

test("Prompts: deleting the prompt being edited does not ask, and undo brings the text back", async () => {
  const ui = await open("prompt-manager", { props: { standalone: true } });
  await ui.row("pm-vlist", "P-01");
  await ui.click("pm-d-edit");
  ui.type("First", "typed before the delete");
  ui.view.deleteImmediate(ui.view.byId.get("P-01"), S.cx);
  await S.settle();
  assert.ok(!ui.asks() && !ui.has("pm-ed-save"));
  await ui.click("pm-undo-run");
  assert.ok(ui.has("pm-ed-save") && ui.shows("typed before the delete"));
  // A new prompt that is being written is not the one that was selected before it.
  await ui.key("escape");
  await ui.click("leave-drop");
  await ui.row("pm-vlist", "P-02");
  await ui.click("pm-new");
  ui.view.deleteImmediate(ui.view.byId.get("P-02"), S.cx);
  assert.ok(ui.has("pm-ed-save"), "deleting another prompt leaves the new one open");
});

test("Scheduler: Cancel, Esc, another task and a new one ask; saving carries on; closing keeps the text", async () => {
  let ui = await open("scheduler");
  await ui.click("sc-new");
  await ui.click("sc-ed-cancel");
  assert.ok(!ui.asks() && !ui.has("sc-ed-save"), "an untouched form closes without a question");
  S.jobs = [{ id: "job1", name: "Morning", prompt: "say hi", enabled: true, agent: "claude", schedule: { mode: "times", times: ["09:00"], daysOfWeek: [1] } }];
  await ui.click("sc-ref");
  for (const leave of [() => ui.click("sc-ed-cancel"), () => ui.key("escape"), () => ui.row("sc-jobs-vlist", "job1"), () => ui.click("sc-new")]) {
    await ui.click("sc-new");
    ui.view.edPrompt.set_value("typed for a new task");
    await leave();
    assert.ok(ui.asks() && ui.shows("typed for a new task"));
    await ui.key("escape");
    assert.ok(!ui.asks() && ui.shows("typed for a new task"), "Esc keeps editing");
    await leave();
    await ui.click("leave-drop");
    assert.ok(!ui.asks() && !ui.shows("typed for a new task"));
    if (ui.has("sc-ed-cancel")) await ui.click("sc-ed-cancel");
  }
  assert.equal(S.jobs.length, 1);

  await ui.click("sc-new");
  ui.view.edName.set_value("Evening");
  await ui.click("sc-ed-cancel");
  await ui.click("leave-save");
  assert.ok(ui.has("sc-ed-save") && !ui.asks() && ui.shows("Evening"), "without a prompt it is refused and the form stays");
  ui.view.edPrompt.set_value("say bye");
  S.diskFull = true;
  await ui.row("sc-jobs-vlist", "job1");
  await ui.click("leave-save");
  assert.ok(ui.has("sc-ed-save") && !ui.asks() && ui.shows("say bye"), "a save that failed keeps the form");
  S.diskFull = false;
  await ui.row("sc-jobs-vlist", "job1");
  await ui.click("leave-save");
  assert.deepEqual(S.jobs.map((j) => j.name), ["Morning", "Evening"]);
  assert.ok(!ui.has("sc-ed-save") && ui.shows("Morning · 运行记录"), "the task that was clicked opens");

  await ui.click("sc-new");
  ui.view.edPrompt.set_value("typed, then the tab was closed");
  await ui.close();
  ui = await open("scheduler", { width: 380 });
  assert.ok(ui.has("sc-ed-save") && ui.shows("typed, then the tab was closed"));
});

test("Launch Profiles: Cancel, another profile, launch, close and Esc ask; a click beside the dialog keeps the text", async () => {
  const dialog = { mode: "profiles", overlay: "o1" };
  let ui = await open("agent-orchestrator", { props: dialog });
  await ui.click("ao-pf-ed-claude-opus");
  await ui.click("ao-prof-cancel");
  assert.ok(!ui.asks() && !ui.has("ao-prof-save"));
  for (const leave of [() => ui.click("ao-prof-cancel"), () => ui.click("ao-pf-ed-claude-default"), () => ui.click("ao-pf-run-codex-default"), () => ui.click("ao-prof-new"), () => ui.click("ao-close"), () => ui.key("escape")]) {
    await ui.click("ao-pf-ed-claude-opus");
    ui.type("--model opus", "--model opus --effort high");
    await leave();
    assert.ok(ui.asks() && ui.shows("--effort high"));
    assert.deepEqual([S.runs, S.closed], [[], []], "nothing was launched or closed yet");
    await ui.key("escape");
    assert.ok(!ui.asks() && ui.shows("--effort high"), "Esc on the question keeps editing");
    await ui.click("ao-prof-cancel");
    await ui.click("leave-drop");
  }
  await ui.click("ao-pf-ed-claude-opus");
  ui.type("--model opus", "--model opus --effort high");
  await ui.click("ao-pf-run-claude-opus");
  await ui.click("leave-save");
  assert.deepEqual(S.runs.at(-1)[1].argv.slice(-2), ["--effort", "high"], "it launches what was just saved");
  assert.deepEqual(S.closed, ["o1"]);

  ui = await open("agent-orchestrator", { props: dialog });
  await ui.click("ao-prof-new");
  ui.view.inName.set_value("Typed, then a click beside the dialog");
  await ui.close();
  ui = await open("agent-orchestrator", { props: dialog });
  assert.ok(ui.has("ao-prof-save") && ui.shows("Typed, then a click beside the dialog"));
  // The command being written for the queue has no save: it waits in the dialog.
  ui = await open("agent-orchestrator", { props: { mode: "queue", overlay: "o2", terminal: "t1" } });
  ui.view.inQueueText.set_value("a long command");
  await ui.close();
  ui = await open("agent-orchestrator", { props: { mode: "queue", overlay: "o3", terminal: "t1" } });
  assert.ok(ui.shows("a long command"));
});

test("Quick Actions: Cancel, Back, Esc and the × ask; closing or a failed save keeps the form", async () => {
  const props = { overlay: "o1" };
  let ui = await open("quick-actions", { props });
  await ui.click("qa-new");
  await ui.click("qa-cancel");
  assert.ok(!ui.asks() && !ui.has("qa-save"));
  for (const leave of [() => ui.click("qa-cancel"), () => ui.click("qa-back"), () => ui.click("qa-close"), () => ui.key("escape")]) {
    await ui.click("qa-new");
    ui.view.script.set_value("git pull");
    await leave();
    assert.ok(ui.asks() && ui.shows("git pull") && ui.shows("Keep editing"));
    await ui.key("enter");
    assert.ok(!ui.asks() && ui.shows("git pull"));
    assert.deepEqual(S.closed, []);
    await ui.click("qa-cancel");
    await ui.click("leave-drop");
    assert.ok(!ui.has("qa-save"));
  }
  const saved = () => JSON.parse(S.files[`${appHome}/data/quick-actions.json`] ?? '{"actions":[]}').actions.map((a) => a.name);
  await ui.click("qa-new");
  ui.view.script.set_value("git pull");
  await ui.click("qa-close");
  await ui.click("leave-save");
  assert.ok(ui.has("qa-save") && !ui.asks() && ui.shows("Write a name."), "without a name it is refused and the form stays");
  ui.view.f.name.set_value("Sync");
  S.diskFull = true;
  await ui.click("qa-close");
  await ui.click("leave-save");
  assert.ok(ui.has("qa-save") && ui.shows("git pull") && !ui.asks(), "a save that failed opens the form again");
  assert.deepEqual([S.closed, saved()], [[], []]);
  S.diskFull = false;
  await ui.click("qa-close");
  await ui.click("leave-save");
  assert.deepEqual([S.closed, saved()], [["o1"], ["Sync"]], "it is saved before the dialog closes");

  ui = await open("quick-actions", { props });
  await ui.click("qa-new");
  ui.view.f.name.set_value("Typed, then a click beside the dialog");
  await ui.close();
  ui = await open("quick-actions", { props });
  assert.ok(ui.has("qa-save") && ui.shows("Typed, then a click beside the dialog"));
});

test("A note on a diff line and a custom launcher ask on Cancel, and keep their text when the dialog just goes", async () => {
  const note = { overlay: "o1", reviewNotes: { key: "notes", path: "src/app.js", root: "/w", tip: "HEAD", source: { kind: "work" }, choices: [{ side: "new", line: 3, text: "let a" }] } };
  let ui = await open("git-diff", { props: note });
  ui.view.notes.input.set_value("this can be null");
  await ui.click("cancel");
  assert.ok(ui.asks() && ui.shows("this can be null"));
  assert.deepEqual(S.closed, []);
  await ui.click("leave-stay");
  await ui.close();
  ui = await open("git-diff", { props: note });
  assert.ok(ui.shows("this can be null"), "the next note starts with it");
  await ui.click("cancel");
  await ui.click("leave-save");
  await ui.close();
  assert.deepEqual([S.shared.notes.notes.map((n) => n.body), S.closed], [["this can be null"], ["o1"]]);
  assert.ok(!(await open("git-diff", { props: note })).shows("this can be null"), "a saved note is not offered again");

  const props = { overlay: "o2" };
  S.closed = [];
  ui = await open("powertools-settings", { props });
  await ui.click("add-launcher");
  await ui.click("cancel-launcher");
  assert.ok(!ui.asks() && !ui.has("save-launcher"));
  await ui.click("add-launcher");
  ui.view.form.program.set_value("/opt/zed");
  await ui.click("close-settings");
  assert.ok(ui.asks() && ui.shows("/opt/zed"));
  await ui.click("leave-save");
  assert.ok(ui.has("save-launcher") && !ui.asks() && ui.shows("/opt/zed"), "without a name it is refused and the form stays");
  await ui.close();
  ui = await open("powertools-settings", { props });
  assert.ok(ui.shows("/opt/zed"));
  ui.view.form.label.set_value("Zed");
  ui.view.form.id.set_value("zed");
  await ui.click("close-settings");
  await ui.click("leave-save");
  assert.deepEqual([S.closed, JSON.parse(S.files[`${appHome}/external-apps.json`]).apps.at(-1).label], [["o2"], "Zed"]);
});
