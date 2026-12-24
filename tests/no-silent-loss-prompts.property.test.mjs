// What a person typed is never dropped without a question, and a delete can be undone or asks properly.
// The mods run whole here, on elements that record their handlers: a test clicks what a person clicks
// and reads what the panel then draws.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { formatExportMarkdown } from "../overlay/mods/prompt-manager/core.js";

const S = globalThis.__loss = {}, realFetch = globalThis.fetch;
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
  export const div = () => el("div"), svg = (p) => el(p), image = svg, v_flex = div, h_flex = div;
  export const InputState = field, TextareaState = field, Checkbox = { new: div }, Editor = made, EditorState = made, PathBuilder = made;
  export const TextView = { markdown: (_id, text) => { const e = el("text"); e.kids.push(String(text)); return e; } };
  export const Input = { new: (state) => { const e = el("input"); e.props.state = state; return e; } }, Textarea = Input;
  export const ScrollHandle = made, VirtualListScrollHandle = made, Scrollbar = { vertical: div, horizontal: div };
  export const v_virtual_list = (id, n, _h, _key, rows) => { const e = el("list"); e.props.id = id; e.kids.push(...rows({ start: 0, end: n })); return e; };`;
const herdr = `
  const S = globalThis.__loss, none = () => null, list = () => [];
  export const appHome = () => ${JSON.stringify(appHome)}, home = () => "/Users/me", checking = () => false, settings = () => ({}), keys = list;
  export const app = () => ({ platform: S.platform, visible: true, active: true }), window = app, theme = () => new Proxy({}, { get: () => "#112233" });
  export const spaces = list, panes = list, agents = list, machines = list, layout = none, layoutOptions = () => ({}), terminals = () => S.terminals, focused = none, props = () => S.props;
  export const shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.shared[k] = v; };
  export const notify = (n) => { S.notes.push(n); }, run = (...a) => { S.runs.push(a); };
  export const openOverlay = (o) => { S.opened.push(o); }, closeOverlay = (id) => { S.closed.push(id); };
  export const nextCommand = () => new Promise(() => {}), knownAgents = async () => [], pickFiles = async () => [], pickFolder = async () => null, watchFolder = none;
  export const readTextFile = async (p) => S.files[p] ?? null, writeTextFile = async (p, t) => { if (S.diskFull) throw new Error("disk full"); if (new TextEncoder().encode(t).length > 1 << 20) throw new Error("Text file exceeds 1 MiB"); S.files[p] = t; };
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
    const byId = new Map(), texts = [], clicks = [], held = new Map();
    const root = view.render(S.cx);
    (function walk(n, down) {
      if (typeof n === "string") texts.push(n);
      if (n?.tag === "input") { texts.push(n.props.state.value()); if (n.props.state.value()) byId.set(n.props.state.value(), n); }
      if (!n?.kids) return;
      if (n.props.id) byId.set(n.props.id, n);
      if (n.handlers.on_click) clicks.push(n);
      const near = n.handlers["on_mouse_down:left"] ?? down;
      held.set(n, near);
      n.kids.forEach((k) => walk(k, near));
    })(root);
    return { root, byId, texts, clicks, held };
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
    /** The button at a row's right end, which the row draws and the list handles. */
    async rowEnd(list, id) {
      const { byId, held } = draw(), el = byId.get(list);
      held.get(el)({ bounds: { width: 300 }, local_position: { x: 280 } }, S.cx);
      el.handlers.on_item_click(id, S.cx, {});
      await S.settle();
    },
    async choose(label) {
      const text = (n) => (typeof n === "string" ? n : (n?.kids ?? []).map(text).join(""));
      const el = draw().clicks.find((n) => text(n) === label);
      assert.ok(el, `${label} is on the screen`);
      el.handlers.on_click({}, S.cx);
      await S.settle();
    },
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

test("Scheduler: a damaged task file is named on the screen, not shown as no tasks, and a save leaves it alone", async () => {
  const dir = path.join(appHome, "data/scheduler"), jobsFile = path.join(dir, "jobs.json"), state = fs.readFileSync(path.join(dir, "daemon.json"));
  const until = async (ok, what) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok(), what); };
  const good = JSON.stringify({ v: 1, jobs: [{ id: "job1", name: "Morning", agent: "shell", prompt: "say hi", schedule: { mode: "times", times: ["09:00"], daysOfWeek: [1] } }] });
  fs.writeFileSync(jobsFile, good.slice(0, 60));
  globalThis.fetch = realFetch;
  S.cx.sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());
  const { createSchedulerDaemon } = await import("../overlay/mods/scheduler/scheduler-daemon.mjs");
  const daemon = await createSchedulerDaemon({ stateFile: path.join(dir, "daemon.json"), dataRoot: dir, disableTick: true });
  try {
    // The list from before the daemon was started again is not what runs now.
    await import("../overlay/mods/scheduler/main.js");
    globalThis[Symbol.for("scheduler.cache.v1")].jobs = JSON.parse(good).jobs;
    const ui = await open("scheduler");
    await until(() => ui.shows(jobsFile), "the panel names the file");
    assert.ok(!ui.shows("暂无定时任务") && !ui.shows("Morning"));
    await ui.click("sc-new");
    ui.view.edPrompt.set_value("typed for a new task");
    await ui.click("sc-ed-save");
    await until(() => S.notes.length > 0, "the save answers");
    assert.ok(S.notes.at(-1).title === "保存失败" && S.notes.at(-1).body.includes(jobsFile));
    assert.ok(ui.has("sc-ed-save") && ui.shows("typed for a new task"), "the form stays with its text");
    assert.equal(fs.readFileSync(jobsFile, "utf8"), good.slice(0, 60));

    fs.writeFileSync(jobsFile, good);
    await ui.click("sc-ref");
    await until(() => ui.shows("Morning") && !ui.shows(jobsFile), "repaired, the tasks are back");
    // Damaged while they are loaded: the save works, and the panel says where the damaged file is.
    fs.writeFileSync(jobsFile, "{");
    await until(() => !ui.view.saving);
    await ui.click("sc-ed-save");
    await until(() => S.notes.some((n) => /data\/scheduler\/jobs\.json\.damaged-\d+$/.test(n.body)), "the panel says where the damaged file is");
    assert.equal(JSON.parse(fs.readFileSync(jobsFile, "utf8")).jobs.length, 2);
  } finally {
    daemon.close();
    fs.rmSync(jobsFile, { force: true });
    fs.writeFileSync(path.join(dir, "daemon.json"), state);
  }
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

test("Launch Profiles: undo puts deleted ones back in their places, with the default mark", async () => {
  const ui = await open("agent-orchestrator", { props: { mode: "profiles", overlay: "o1" } });
  const saved = () => { const { defaultId, profiles } = S.shared["agent-orchestrator.queue-op"].at(-1).store; return [defaultId, ...profiles.map((p) => p.id)]; };
  const all = ["claude-default", "claude-opus", "claude-sonnet", "codex-default", "agy-default", "opencode-default"];
  await ui.click("ao-pf-ed-claude-default");
  ui.view.inArgs.set_value("--typed");
  await ui.click("ao-pf-del-claude-default");
  assert.ok(!ui.has("ao-pf-ed-claude-default") && ui.shows("已删除「Claude Code」"));
  await ui.click("ao-pf-del-claude-sonnet");
  assert.deepEqual(saved(), ["claude-opus", "claude-opus", "codex-default", "agy-default", "opencode-default"]);
  await ui.click("ao-undo-ok");
  assert.deepEqual(saved(), ["claude-default", ...all]);
  assert.ok(!ui.has("ao-pf-def-claude-default") && ui.shows("--typed") && !ui.has("ao-undo-ok"), "it is the default again, and the unsaved text is back");
  await ui.click("ao-prof-cancel");
  await ui.click("leave-drop");

  // Without any left the built-in ones come back, and undo knows that they are not his.
  await ui.click("ao-prof-new");
  ui.view.inName.set_value("Mine");
  ui.view.inCmd.set_value("mine");
  await ui.click("ao-prof-save");
  const mine = saved().at(-1);
  for (const id of all) await ui.click(`ao-pf-del-${id}`);
  await ui.click("ao-undo-x");
  await ui.click(`ao-pf-del-${mine}`);
  assert.deepEqual(saved(), ["claude-default", ...all]);
  await ui.click("ao-undo-ok");
  assert.deepEqual(saved(), [mine, mine]);
});

test("Prompt Queue: undo puts back what was deleted or cleared, in order", async () => {
  const controller = await open("agent-orchestrator");
  S.terminals = [{ address: "t1", title: "zsh" }];
  const ui = await open("agent-orchestrator", { props: { mode: "queue", overlay: "o1" } });
  const step = async (id) => { await ui.click(id); controller.view.drainSharedBus(S.cx); };
  const queued = () => S.shared["agent-orchestrator.queues-state"].byTerminal.t1.items;
  for (const text of ["alpha", "beta", "gamma"]) {
    ui.view.inQueueText.set_value(text);
    await step("ao-q-enq");
  }
  await step(`ao-qr-${queued()[1].id}`);
  await step(`ao-qr-${queued()[0].id}`);
  assert.ok(!ui.shows("alpha") && !ui.shows("beta") && ui.shows("已删除 2 条指令"));
  await step("ao-undo-ok");
  assert.deepEqual(queued().map((x) => x.text), ["alpha", "beta", "gamma"]);
  await step("ao-q-clear");
  assert.ok(ui.shows("当前队列为空") && ui.shows("已删除 3 条指令"));
  await step("ao-undo-ok");
  assert.deepEqual(queued().map((x) => x.text), ["alpha", "beta", "gamma"]);
});

test("Prompts: what was deleted is in 回收站 after the undo bar is gone, and 恢复 puts it back", async () => {
  let ui = await open("prompt-manager", { props: { standalone: true } });
  assert.ok(!ui.has("pm-sc-trash"), "no row for an empty trash");
  for (const id of ["P-01", "P-02"]) {
    await ui.row("pm-vlist", id);
    await ui.click("pm-d-del");
  }
  await ui.close();
  Object.assign(globalThis.__herdrPromptManagerCache, { store: null, loaded: false });
  ui = await open("prompt-manager", { props: { standalone: true } });
  assert.ok(!ui.shows("Second"));
  await ui.click("pm-sc-trash");
  assert.ok(["回收站 2/2", "First", "Second", "Work", "恢复"].every(ui.shows) && !ui.has("pm-batch"));
  ui.view.searchInput.set_value("second");
  ui.shows("正在搜索…"); // this draw asks for the search, the next one has it
  await new Promise(setImmediate);
  assert.ok(ui.shows("回收站 1/2") && !ui.shows("First"), "it can be searched");
  ui.view.searchInput.set_value("");
  await ui.row("pm-vlist", "P-02");
  assert.equal(S.store.trash.length, 2, "only the button restores");
  await ui.rowEnd("pm-vlist", "P-02");
  assert.deepEqual(S.store.prompts.map((p) => [p.id, p.category]), [["P-02", "work"]]);
  assert.ok(ui.shows("回收站 1/1") && S.notes.at(-1).body.includes("Work"));

  // A category that was deleted meanwhile, and a number that is in use again.
  S.store = { ...S.store, trash: [{ ...prompt("P-02", "Third"), category: "gone" }] };
  Object.assign(globalThis.__herdrPromptManagerCache, { store: null, loaded: false });
  ui = await open("prompt-manager", { width: 380 });
  await ui.click("pm-n-trash");
  await ui.rowEnd("pm-vlist", "P-02");
  assert.deepEqual(S.store.prompts.map((p) => [p.id, p.title, p.category]), [["P-03", "Third", "general"], ["P-02", "Second", "work"]]);
  assert.ok(!ui.has("pm-n-trash") && ui.shows("Second"), "the empty trash gives way to the whole list");
});

/** The panel on a real file, through the store's own script. `S.pick` is the file chosen for an import. */
function realStore(data) {
  const file = path.join(appHome, "data/prompt-manager/prompts.json");
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
  const script = fileURLToPath(new URL("../overlay/mods/prompt-manager/store.mjs", import.meta.url));
  S.exec = async (cmd, args) => {
    if (cmd === "osascript") return { code: 0, stdout: S.pick, stderr: "" };
    if (!args[1]?.endsWith("store.mjs")) return { code: 0, stdout: "/usr/local/bin/node", stderr: "" };
    for (const sent of args.filter((_, i) => args[i - 1] === "--in")) if (S.files[sent] != null) fs.writeFileSync(sent, S.files[sent]);
    return { code: 0, stdout: execFileSync(process.execPath, ["--no-warnings", script, ...args.slice(2)], { encoding: "utf8", maxBuffer: 1 << 28 }), stderr: "" };
  };
  return () => JSON.parse(fs.readFileSync(file, "utf8"));
}

for (const type of ["json", "md"]) test(`Prompts: importing someone's ${type} file never loses your own text`, async () => {
  const saved = realStore({
    categories: [{ id: "general", label: "Mine", description: "my note" }, { id: "work", label: "work" }],
    prompts: [prompt("P-84", "My checklist", { prompt: "MY LIST TEXT", tags: ["mine"] }), prompt("P-85", "Same", { use_count: 3 })],
    trash: [prompt("P-86", "My deleted one", { prompt: "MY DELETED TEXT" }), prompt("P-87", "My old draft", { prompt: "MY BINNED TEXT" })],
  });
  const theirs = {
    categories: [{ id: "general", label: "Theirs", description: "their note" }, { id: "work", label: "Work", description: "their work" }],
    prompts: [prompt("P-84", "Their helper"), prompt("P-85", "Same", { use_count: 9 }), prompt("P-86", "Their other one")],
    trash: [prompt("P-87", "Their deleted one")],
  };
  S.pick = path.join(appHome, `friend.${type}`);
  fs.writeFileSync(S.pick, type === "json" ? JSON.stringify(theirs) : formatExportMarkdown(theirs));

  const ui = await open("prompt-manager", { props: { standalone: true } });
  await ui.choose("↑ 导入");
  assert.ok(ui.shows("Their helper") && ui.shows("Their other one"));
  await ui.click("pm-sc-trash");
  for (const title of ["My checklist", "My deleted one", "My old draft"]) assert.ok(ui.shows(title), `${title} is in 回收站`);
  assert.match(S.notes.at(-1).body, /更新 2 条（1 条旧内容在回收站）/);
  assert.ok(!ui.shows("Same"), "a prompt that only has another count is not an old text");
  assert.deepEqual(saved().categories, [{ id: "general", label: "Mine", description: "my note" }, { id: "work", label: "Work", description: "their work" }], "a category keeps the name and note you wrote");

  // The same file again changes nothing, and so does deleting theirs and taking that back.
  const once = saved();
  await ui.choose("↑ 导入");
  assert.deepEqual(saved(), once);
  await ui.click("pm-sc-all");
  await ui.row("pm-vlist", "P-84");
  await ui.click("pm-d-del");
  await ui.click("pm-undo-run");
  ui.view.overlayClickGuardUntil = 0; // a click right after the undo bar's is ignored
  await ui.click("pm-sc-trash");
  const old = saved().trash.find((p) => p.title === "My checklist");
  await ui.rowEnd("pm-vlist", old.id);
  assert.deepEqual(["My checklist", "Their helper"].map((t) => saved().prompts.find((p) => p.title === t)?.prompt), ["MY LIST TEXT", "body of P-84"], "restored, it is beside theirs");
});

test("Prompts: a delete of any size fits in 回收站, pushes nothing out of it, and undo takes back only that delete", async () => {
  // More than writeTextFile takes at once, in characters that must not be cut in half.
  const many = Array.from({ length: 260 }, (_, i) => prompt(`P-${100 + i}`, `Mine ${i}`, { prompt: `${i} ${"👍中".repeat(800)}` }));
  const older = [prompt("P-01", "Deleted last month"), prompt("P-100", "An older text of Mine 0")];
  const saved = realStore({ prompts: many, trash: older });
  const texts = (list) => list.map((p) => `${p.id} ${p.title} ${p.prompt}`).sort();
  let ui = await open("prompt-manager", { props: { standalone: true } });
  const deleteAll = async () => {
    await ui.click("pm-batch");
    await ui.choose("全选");
    await ui.choose("删除 (260)");
    assert.ok(ui.shows("移入回收站（可撤销）"));
    await ui.choose("确认删除 260 条？");
    await ui.choose("完成");
  };
  await deleteAll();
  assert.equal(saved().prompts.length, 0);
  assert.equal(saved().trash.length, 262);
  assert.deepEqual(texts(saved().trash), texts([...older, ...many]));
  await ui.click("pm-undo-run");
  assert.deepEqual([texts(saved().prompts), texts(saved().trash)], [texts(many), texts(older)]);

  // Long after the undo bar: the list shows them all, also the ones that the old limit dropped first.
  await deleteAll();
  await ui.close();
  Object.assign(globalThis.__herdrPromptManagerCache, { store: null, loaded: false });
  ui = await open("prompt-manager", { props: { standalone: true } });
  await ui.click("pm-sc-trash");
  assert.ok(["回收站 261/261", "Deleted last month", "Mine 0", "Mine 259"].every(ui.shows));
  await ui.rowEnd("pm-vlist", "P-100");
  await ui.rowEnd("pm-vlist", "P-01");
  assert.deepEqual(saved().prompts.map((p) => p.title), ["Deleted last month", "Mine 0"]);
  assert.ok(ui.shows("An older text of Mine 0"));

  // An import that replaces more than that keeps every old text too.
  realStore({ prompts: many });
  S.pick = path.join(appHome, "friend.json");
  fs.writeFileSync(S.pick, JSON.stringify({ prompts: many.map((p) => ({ ...p, prompt: "theirs" })) }));
  Object.assign(globalThis.__herdrPromptManagerCache, { store: null, loaded: false });
  ui = await open("prompt-manager", { props: { standalone: true } });
  await ui.choose("↑ 导入");
  assert.deepEqual(saved().trash.map((p) => p.prompt).sort(), many.map((p) => p.prompt).sort());
  assert.deepEqual(fs.readdirSync(path.join(appHome, "data/prompt-manager")).filter((f) => f.startsWith(".save")), [], "the parts of a save are cleaned up");
});

test("Enter cancels in a dialog for what can't be undone, and goes on in the others", async () => {
  const branch = { kind: "branch", name: "old", branch: "main", sha: "a1", remotes: ["origin"] };
  const file = { kind: "file", path: "a.txt", work: true, mark: "M" };
  for (const [menu, label, forever] of [
    [branch, "Force Delete Branch (-D)…", true], [branch, "Delete Branch…", false],
    [{ kind: "remote", name: "origin/old", short: "old", remote: "origin" }, "Delete Remote Branch…", true],
    [{ kind: "tag", name: "v1", sha: "a1" }, "Delete Tag…", true],
    [{ kind: "stash", ref: "stash@{0}", sha: "a1" }, "Drop Stash…", true],
    [file, "Discard Changes…", false], [file, "Discard All…", false],
    [{ kind: "commit", sha: "b2", head: "a1", branches: [] }, "Reset Current Branch Here (Mixed)…", false],
  ]) {
    await (await open("git-panel", { props: { overlay: "m", menu: { root: "/w", ...menu } } })).choose(label);
    S.shared = {};
    S.closed = [];
    const props = { overlay: "c", ...S.opened.at(-1).props };
    let ui = await open("git-panel", { props });
    assert.equal(ui.shows("Enter / Esc cancels"), forever, label);
    await ui.key("enter");
    assert.deepEqual(S.closed, ["c"]);
    const actionKeys = () => Object.keys(S.shared).filter((k) => k !== "herdr.openOverlays");
    assert.equal(actionKeys().length, forever ? 0 : 1, `${label}: ${forever ? "nothing was asked for" : "it is carried out"}`);
    assert.ok(S.shared["herdr.openOverlays"]?.c, `${label}: open confirm dialog registers overlay id`);
    ui.view?.close?.();
    assert.equal(S.shared["herdr.openOverlays"] ?? null, null, `${label}: closing confirm dialog clears overlay id`);
    if (!forever) continue;
    S.shared = {};
    ui = await open("git-panel", { props });
    await ui.click("yes");
    assert.equal(actionKeys().length, 1);
    ui.view?.close?.();
    assert.equal(S.shared["herdr.openOverlays"] ?? null, null, `${label}: closing confirm dialog clears overlay id`);
  }

  const { SpaceSessions } = await import("../overlay/mods/spaces-sidebar/space-sessions.js");
  const sessions = new SpaceSessions();
  for (const [ask, title] of [
    [() => sessions.remove({ item: { key: "claude:c1", id: "c1", agent: "claude", title: "Old one" } }, S.cx), "彻底删除会话「Old one」？"],
    [() => sessions.confirm({ address: "t1" }, "Busy one", "busy"), "关闭会话「Busy one」？"],
  ]) {
    ask();
    S.shared = {};
    const ui = await open("spaces-sidebar", { props: { overlay: "c", ...S.opened.at(-1).props } });
    assert.ok(ui.shows(title) && ui.shows("Enter / Esc 取消"));
    await ui.key("enter");
    assert.deepEqual(
      Object.fromEntries(Object.entries(S.shared).filter(([k]) => k !== "herdr.openOverlays")),
      {},
      "the session stays",
    );
    assert.ok(S.shared["herdr.openOverlays"]?.c, "open confirm dialog registers overlay id");
    ui.view?.close?.();
    assert.equal(S.shared["herdr.openOverlays"] ?? null, null, "closing confirm dialog clears overlay id");
  }
});

test("A deleted diff note can be put back", async () => {
  const note = (id) => ({ id, body: `note ${id}`, path: "a.js", revision: "HEAD", fork: null, anchor: { side: "new", line: 1, text: "x" } });
  S.shared.notes = { notes: ["a", "b", "c"].map(note) };
  const ui = await open("git-diff", { props: { overlay: "o1", reviewNotes: { key: "notes", root: "/w", tip: "HEAD", source: { kind: "work" } } } });
  await ui.click("remove-b");
  await ui.click("remove-a");
  await ui.click("undo-remove");
  await ui.click("undo-remove");
  assert.deepEqual(S.shared.notes.notes.map((n) => n.id), ["a", "b", "c"]);
  assert.ok(!ui.has("undo-remove"));
});

test("A sidebar folder that holds spaces is removed only after a click in the dialog", async () => {
  const folder = (id, spaces) => ({ id, name: id, on: null, folded: false, spaces });
  const menu = (id) => open("spaces-sidebar", { props: { overlay: "m", menu: "folder", target: { id } } });
  const left = () => S.shared["space.folders"].root.map((e) => e.id ?? e);
  S.shared["space.folders"] = { root: [folder("work", ["s1", "s2"]), folder("empty", [])], projects: {} };
  await (await menu("empty")).choose("Remove folder");
  assert.deepEqual(left(), ["work"], "an empty one holds nothing to lose");
  const ui = await menu("work");
  await ui.choose("Remove folder…spaces stay");
  assert.deepEqual(left(), ["work"]);
  const props = { overlay: "c", ...S.opened.at(-1).props };
  await (await open("spaces-sidebar", { props })).key("enter");
  assert.deepEqual(left(), ["work"], "Enter keeps it");
  await (await open("spaces-sidebar", { props })).click("yes");
  assert.deepEqual(left(), ["s1", "s2"], "its spaces stay");
});
