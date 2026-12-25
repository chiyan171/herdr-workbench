// What the mods send to an agent, and to whom. The mods are the real ones; Herdr's own modules are faked here.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { mulberry32 } from "./fuzz-rng.mjs";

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
  export const unlink = async (p) => { W.files.delete(p); }, writeFile = async (p, text) => { W.files.set(p, text); W.wrote.set(p, text); }, mkdir = async () => {}, rename = no, rm = no, rmdir = no, lstat = no, copyFile = no;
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
  Object.assign(W, { platform: "macos", props: {}, spaces: [], panes: [], terminals: [], focused: null, shared: new Map(), files: new Map(), wrote: new Map(), did: [], notes: [], clipboard: "the person's own", exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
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

test("a screenshot that takes long is taken once", async () => {
  let asked = 0;
  W.files.set("/app/data/browser-annotator/daemon.json", JSON.stringify({ v: 2, port: 1, token: "t" }));
  const real = globalThis.fetch;
  globalThis.fetch = async (at) => {
    if (new URL(at).pathname === "/capture") { asked++; throw new Error("fetch timeout (5000ms)"); }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  try {
    new BrowserAnnotator().captureTab({ id: "p1" }, cx);
    await settled();
    assert.deepEqual([asked, W.notes.at(-1).title], [1, "截图失败"]);
  } finally { globalThis.fetch = real; }
});

test("whatever the annotator's daemon does: what only reads is asked again until it answers, what sends or takes a picture is asked once", async () => {
  W.files.set("/app/data/browser-annotator/daemon.json", JSON.stringify({ v: 2, port: 1, token: "t" }));
  const real = globalThis.fetch, sleeps = cx.sleep;
  try {
    for (let seed = 1; seed <= 200; seed++) {
      const rnd = mulberry32(seed), pick = (all) => all[Math.floor(rnd() * all.length)], asked = {}, view = new BrowserAnnotator();
      const drops = Object.fromEntries(["/tabs", "/agents", "/history", "/capture", "/resend"].map((ep) => [ep, Math.floor(rnd() * 4)]));
      const how = pick(["fetch timeout (5000ms)", "fetch failed", "error sending request"]);
      globalThis.fetch = async (at) => {
        const ep = new URL(at).pathname;
        if (ep === "/health") return { ok: true, status: 200, json: async () => ({}) };
        asked[ep] = (asked[ep] ?? 0) + 1;
        if (asked[ep] <= drops[ep]) throw new Error(how);
        return { ok: true, status: 200, json: async () => ({ tabs: [{ id: "p" }], agents: [{ terminal: "t" }], history: [{ id: "h" }] }) };
      };
      cx.sleep = async (ms) => { if (ms > 1000) await new Promise(() => {}); };
      Object.assign(view, { tabs: [], agents: [], history: [] });
      view.refresh(cx);
      await settled();
      const at = `seed ${seed}, ${how}: ${JSON.stringify(drops)}`;
      assert.deepEqual([view.tabs.length, view.agents.length, view.history.length, view.error], [1, 1, 1, null], at);
      view.captureTab({ id: "p" }, cx);
      view.resendHistory({ id: "h", terminal: "t" }, cx);
      await settled();
      assert.deepEqual([asked["/capture"], asked["/resend"]], [1, 1], at);
    }
  } finally { globalThis.fetch = real; cx.sleep = sleeps; }
});

test("a note sent again goes to the agent that had it, else to one of this space, else to nobody", async () => {
  const real = globalThis.fetch;
  W.files.set("/app/data/browser-annotator/daemon.json", JSON.stringify({ v: 2, port: 1, token: "t" }));
  try {
    for (let seed = 1; seed <= 200; seed++) {
      const rnd = mulberry32(seed), to = [], agents = Array.from({ length: Math.floor(rnd() * 5) }, (_, i) => ({ terminal: `t${i}`, spaceActive: rnd() < 0.4 })), had = `t${Math.floor(rnd() * 6)}`;
      globalThis.fetch = async (at, init) => { if (new URL(at).pathname === "/resend") to.push(JSON.parse(init.body).terminal); return { ok: true, status: 200, json: async () => ({}) }; };
      const view = Object.assign(new BrowserAnnotator(), { agents });
      view.resendHistory({ id: "h", terminal: had }, cx);
      await settled();
      const here = agents.filter((a) => a.spaceActive).map((a) => a.terminal), fits = agents.some((a) => a.terminal === had) ? [had] : here;
      assert.ok(fits.length ? to.length === 1 && fits.includes(to[0]) : to.length === 0, `seed ${seed}: it was for ${had}, there are ${JSON.stringify(agents)}, and it went to ${to}`);
    }
  } finally { globalThis.fetch = real; }
});

test("starting the annotator's daemon ends at once, in any folder, and the daemon goes on", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "annot-boot-")), node = path.join(dir, "node"), rnd = mulberry32(5);
  fs.writeFileSync(node, "#!/bin/sh\necho $$ > \"$3/pid\"\nexec sleep 3\n", { mode: 0o755 });
  const real = globalThis.fetch, boots = [];
  W.exec = async (cmd, args) => { if (args[2] === "ba-boot") boots.push([cmd, args]); return { code: 0, stdout: node, stderr: "" }; };
  globalThis.fetch = async () => { throw new Error("refused"); };
  try {
    const view = new BrowserAnnotator();
    view.captureTab({ id: "p" }, cx); // no daemon there: it starts one
    await settled();
    const [[cmd, args]] = boots;
    for (let i = 0; i < 6; i++) {
      const root = path.join(dir, Array.from({ length: 6 }, () => " a'\"$()中&"[Math.floor(rnd() * 10)]).join("") + i, "data");
      const was = Date.now(), { code } = await new Promise((r) => execFile(cmd, [...args.slice(0, 3), node, args[4], path.join(root, "daemon.json"), root], (e) => r({ code: e?.code ?? 0 })));
      const at = `folder ${JSON.stringify(root)}`;
      assert.ok(code === 0 && Date.now() - was < 2000, `${at}: whoever starts it goes on, after ${Date.now() - was} ms`);
      let pid; for (let n = 0; n < 100 && !pid; n++) { await new Promise((r) => setTimeout(r, 10)); try { pid = Number(fs.readFileSync(path.join(root, "pid"), "utf8")); } catch {} }
      assert.doesNotThrow(() => process.kill(pid, "SIGKILL"), `${at}: it runs`);
    }
  } finally { globalThis.fetch = real; fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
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
const sends = () => W.did.filter(([what, , args]) => what === "exec" && args[0]?.endsWith("agent-send.mjs")).map(([, , args]) => ({ to: args[4], text: args[5] === "--file" ? W.wrote.get(args[6]) : args[5] }));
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
    assert.ok(sent.text.includes("text:\nthe words\x1b[201~ of page 2"), "agent-send.mjs takes out what could end the paste");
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

test("the selected lines go to the agent with their place, and say when they are not saved", async () => {
  W.spaces = [{ id: "s1", active: true, machine: null, tabs: [] }];
  W.terminals = [terminal("t1", false, { space: "s1" }), terminal("t2", true, { space: "s1" })];
  W.exec = answers();
  const text = "one\ntwo\n  three\nfour ``` four\nfive\n", at = (words) => text.indexOf(words);
  /** What the agent gets for this selection, and what the person reads before it is sent. */
  async function sent(start, end, more = {}, note = "") {
    W.did = [];
    const d = { name: "a.js", path: "/w/src/a.js", on: null, text, state: { selected_range: () => ({ start, end }) }, ...more };
    Object.assign(new FileEditor(), { cur: {}, doc: () => d }).command("ask-agent", cx);
    const box = dialog();
    box.input.set_value(note);
    box.input.heard.submit({}, cx);
    await settled();
    assert.deepEqual(sends().map((s) => s.to), ["t2"]);
    return { text: sends()[0].text, detail: box.info.ask.detail };
  }
  assert.equal((await sent(at("wo"), at("three") + 2, {}, "Why three?")).text, '[editor] a.js — lines 2-3\nfile: /w/src/a.js:2-3 (on this computer)\n\n```\ntwo\n  three\n```\n\nWhy three?');
  const windows = text.replaceAll("\n", "\r\n");
  assert.equal((await sent(windows.indexOf("wo"), windows.indexOf("three") + 2, { text: windows }, "Why three?")).text.replaceAll("\r\n", "\n"), '[editor] a.js — lines 2-3\nfile: /w/src/a.js:2-3 (on this computer)\n\n```\ntwo\n  three\n```\n\nWhy three?', "a file with CRLF has the same lines; agent-send.mjs takes out the CR");
  assert.match((await sent(at("two"), at("  three"))).text, /line 2\nfile: \/w\/src\/a\.js:2 [^]*```\ntwo\n```$/, "the line after the last line break is not selected");
  assert.match((await sent(at("four") + 2, at("four") + 2)).text, /a\.js:4 [^]*\n````\nfour ``` four\n````$/, "a cursor is its line, and the text can't end its own block");
  assert.match((await sent(0, 0)).text, /a\.js:1 [^]*```\none\n```$/);

  const box = await sent(0, text.length, { on: "box", dirty: true });
  assert.match(box.text, /lines 1-5\nfile: \/w\/src\/a\.js:1-5 \(on machine "box"\)\nunsaved: /);
  assert.match(box.detail, /未保存/);
  assert.doesNotMatch((await sent(0, 0)).text, /unsaved|cut/);

  const long = await sent(0, 40000, { text: "x".repeat(40000) });
  assert.ok(long.text.length < 12400 && /\ncut: /.test(long.text) && /太长/.test(long.detail));
  assert.ok(W.wrote.size === 1 && !W.files.has([...W.wrote.keys()][0]), "a long text goes through a file, and the file goes");
});

test("without an agent or a text, the editor says so and opens nothing", () => {
  const d = { name: "a.js", path: "/w/a.js", text: "one", state: { selected_range: () => ({ start: 0, end: 0 }) } };
  W.terminals = [terminal("t1", false)];
  Object.assign(new FileEditor(), { cur: {}, doc: () => d }).command("ask-agent", cx);
  assert.match(W.notes.at(-1).title, /没有正在运行的 Agent/);
  W.terminals = [terminal("t2", true)];
  for (const none of [null, { ...d, state: null }, { ...d, preview: true }]) {
    W.notes = [];
    Object.assign(new FileEditor(), { cur: {}, doc: () => none }).command("ask-agent", cx);
    assert.match(W.notes[0].title, /没有可以发的内容/);
  }
  assert.equal(dialog(), null);
});

test("a right click in the text offers the lines to an agent", async () => {
  W.terminals = [terminal("t2", true)];
  const d = { n: 7, name: "a.js", path: "/w/a.js", text: "one\ntwo", state: { selected_range: () => ({ start: 4, end: 7 }) } };
  const e = Object.assign(new FileEditor(), { editor: "e1", sides: [], docs: [d] });
  e.openTextMenu(d);
  const { tabMenu } = W.did.at(-1)[1].props;
  W.shared.set("file-editor.tab-action", { editor: tabMenu.editor, tab: tabMenu.tab, name: tabMenu.items[0][0] }); // as a press in the menu does
  W.did = [];
  e.seen = {};
  e.requests(cx);
  await settled();
  assert.match(dialog().info.ask.prompt, /a\.js:2 [^]*\ntwo\n/);
});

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
