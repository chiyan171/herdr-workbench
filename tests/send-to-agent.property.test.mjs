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
  export const InputState = W.Text, TextareaState = W.Text, FocusHandle = Input, Editor = Input, EditorState = W.Text, TextView = Input, image = el;`;
const herdr = `const W = globalThis.__sendToAgent;
  export const appHome = () => "/app", home = () => "/home/me", checking = () => false, settings = () => ({}), keys = () => [], layout = () => ({});
  export const props = () => W.props, spaces = () => W.spaces, panes = () => W.panes, terminals = () => W.terminals, focused = () => W.focused;
  export const theme = () => ({}), window = () => ({ visible: true, platform: W.platform });
  export const shared = (k) => W.shared.get(k), setShared = (k, v) => { W.shared.set(k, v); };
  export const nextCommand = () => new Promise(() => {}), watchFolder = nextCommand, hc = async () => ({});
  export const run = (...a) => { W.did.push(["run", ...a]); }, notify = (n) => { W.notes.push(n); }, openOverlay = (o) => { W.did.push(["overlay", o]); return "ov"; }, closeOverlay = (id) => { W.did.push(["close", id]); };
  export const exec = (...a) => W.exec(...a), sessions = () => [];
  export const readTextFile = async (p) => W.files.get(p) ?? null, writeTextFile = async () => {}, listFolder = async () => [];`;
const files = `const W = globalThis.__sendToAgent, no = async () => { throw new Error("ENOENT"); };
  export const readFile = async (p) => W.files.get(p) ?? no(), stat = no, readdir = no, access = no, exists = async (p) => W.files.has(p);
  export const unlink = no, writeFile = no, mkdir = no, rename = no, rm = no, rmdir = no, lstat = no, copyFile = no;
  export default { readFile, stat, readdir, access, exists, unlink, writeFile, mkdir, rename, rm };`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
const FAKES = { "gpui-kit": kit, "gpui-base": kit, herdr, "fs/promises": files };
registerHooks({ resolve: (spec, ctx, next) => (FAKES[spec] ? url(FAKES[spec]) : next(spec, ctx)) });

const jobs = new Set();
const settled = async () => { while (jobs.size) await Promise.all(jobs); };
const cx = {
  notify() {}, stop_propagation() {}, bind_keys() {}, focus_handle: () => ({ focus() {} }), timer: { every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) },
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

globalThis[Symbol.for("herdr.toolBins.v1")] = new Map([["pdftotext", "pdftotext"], ["hc", "hc"]]);
const terminal = (id, agent, more = {}) => ({ address: id, terminal: id, program: agent ? { name: "claude", agent: "claude" } : { name: "zsh" }, state: "live", status: "idle", title: id, ...more });
const { default: FileEditor } = await import("../overlay/mods/file-editor/main.js");
const { default: DocView } = await import("../overlay/mods/docview/main.js");
const { default: GitDiff } = await import("../overlay/mods/git-diff/main.js");
/** The dialog that was opened, as Herdr would open it. */
function dialog() {
  const spec = W.did.findLast(([what]) => what === "overlay")?.[1];
  if (!spec) return null;
  assert.equal(spec.mod, "git-diff");
  W.props = { ...spec.props, overlay: "ov" };
  const view = new GitDiff();
  view.init(null, cx);
  view.render(cx);
  return view.notes;
}
const sends = () => W.did.filter(([what, , args]) => what === "exec" && args[0]?.endsWith("agent-send.mjs")).map(([, , args]) => ({ to: args[4], text: args[5] }));
const PAGE = { kind: "pages", page: 2, pages: 3, path: "/cache/p2.png", pdf: "/cache/a.pdf" };
const ASK = {
  editor: (on) => new FileEditor().docViewAct({ path: "/w/doc/a.pdf", name: "a.pdf", on, dv: { preview: PAGE } }, "agent", cx),
  docview: (on) => Object.assign(new DocView(), { file: { path: "/w/doc/a.pdf", on }, preview: PAGE, agent: { terminal: { pane: "p1", terminal: "t1" } } }).act("agent", cx),
};
const answers = (put = { code: 0, stdout: '{"path":"/tmp/on-box/p2.png"}', stderr: "" }) => async (cmd, args) => {
  W.did.push(["exec", cmd, args]);
  if (args[0] === "put") return put;
  return { code: 0, stdout: cmd === "pdftotext" ? "the words\x1b[201~ of page 2" : "", stderr: "" };
};

for (const [from, ask] of Object.entries(ASK)) {
  test(`"Ask agent" in ${from} reaches the agent beside the shell, with the person's question, and never a shell`, async () => {
    W.spaces = [{ id: "s1", active: true, machine: null, tabs: [{ id: "tab1", active: true }] }];
    W.panes = [{ pane: "p1", tab: "tab1", terminal: "t1" }, { pane: "p2", tab: "tab1", terminal: "t2", program: { agent: "claude" } }];
    W.exec = answers();
    W.terminals = [terminal("t1", false, { tab: "tab1", space: "s1" })];
    ask(null);
    await settled();
    assert.equal(dialog(), null);
    assert.match(`${W.notes.at(-1).title} ${W.notes.at(-1).body}`, /没有正在运行的 Agent/);

    W.terminals = [W.terminals[0], terminal("t2", true, { tab: "tab1", space: "s1" })];
    ask(null);
    await settled();
    const box = dialog();
    box.input.set_value("What is on this page?");
    box.input.heard.submit({}, cx);
    await settled();
    const [sent, ...more] = sends();
    assert.deepEqual([sent.to, more], ["t2", []]);
    assert.match(sent.text, /a\.pdf — page 2 of 3\nfile: \/w\/doc\/a\.pdf[^]*picture: \/cache\/p2\.png[^]*\n\nWhat is on this page\?$/);
    assert.ok(sent.text.includes("text:\nthe words[201~ of page 2"), "an escape sequence in the document can't end the paste");
    assert.equal(W.clipboard, "the person's own");
    assert.deepEqual(W.did.filter(([what, name]) => what === "run" && name === "terminal.paste"), []);
    assert.deepEqual(W.did.at(-1), ["close", "ov"]);
  });

  test(`the picture of ${from} goes to the agent's machine first, or nothing is sent`, async () => {
    W.spaces = [{ id: "s1", active: true, machine: "box", tabs: [] }];
    W.terminals = [terminal("box/t6", true, { machine: "box", space: "s1" })];
    W.exec = answers();
    ask("box");
    await settled();
    dialog().input.heard.submit({}, cx);
    await settled();
    assert.match(sends()[0].text, /on machine "box"[^]*picture: \/tmp\/on-box\/p2\.png/);

    W.did = [];
    W.exec = answers({ code: 1, stdout: "", stderr: "no route" });
    ask("box");
    await settled();
    const box = dialog();
    box.input.set_value("What is this?");
    box.input.heard.submit({}, cx);
    await settled();
    assert.deepEqual(sends(), []);
    assert.match(box.feedback.text, /没有发送。图片传不到 box：no route/);
    assert.deepEqual([box.input.value(), box.unsaved()], ["What is this?", true], "what was typed is still there");
  });
}

test("the dialog sends nothing to an agent that waits for a yes, nor when the last agent has gone", async () => {
  W.terminals = [terminal("t2", true, { status: "blocked" })];
  W.exec = answers();
  ASK.editor(null);
  await settled();
  const box = dialog();
  box.input.heard.submit({}, cx);
  assert.match(box.feedback.text, /没有发送/);
  W.terminals = [terminal("t2", false)];
  box.input.heard.submit({}, cx);
  await settled();
  assert.deepEqual([sends(), W.clipboard], [[], "the person's own"]);
});
