// The Files tab after a restart: the open files and the unsaved text are still there, whichever
// part of the app made the tab.
//
// Herdr picks a mod's localStorage by its props as they are written, key order included, and
// gives a saved tab its props back with the keys sorted. Both are faked here.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const W = globalThis.__filesRestart = {};
const at = W.at = (path, on) => `${on ?? ""}\n${path}`;
const TEXT = "one\ntwo\nthree\n";

// Every element and handle: any call on it gives itself back.
W.el = new Proxy(() => W.el, { get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : W.el) });
W.theme = new Proxy({}, { get: () => "#808080" });
W.Text = class {
  static new(o) { return Object.assign(new W.Text(), { text: o.value ?? "", sel: { start: 0, end: 0 }, heard: {} }); }
  on(event, fn) { this.heard[event] = fn; }
  value() { return this.text; }
  selected_range() { return this.sel; }
  set_selected_range(range) { this.sel = range; }
  type(text) { this.text = this.text.slice(0, this.sel.start) + text + this.text.slice(this.sel.end); this.heard.change({}, cx); }
  focus() {} release() {} set_tab_size() {} set_soft_wrap() {}
};
W.exec = async (cmd, args, { on } = {}) => {
  // A machine with no `sh` (Windows): its files are read by Herdr itself.
  if (on && cmd === "sh") throw new Error("cannot start sh");
  return { code: cmd === "test" && W.files.has(at(args[1], on)) ? 0 : 1, stdout: "", stderr: "" };
};
W.run = (name, args) => { W.runs.push([name, args]); };

const cx = {
  notify() {}, focus_handle: () => W.el,
  sleep: (ms) => new Promise((done) => { setTimeout(done, ms).unref(); }),
  timer: { every: () => W.el, after: (_ms, fn) => { setTimeout(() => fn(cx), 0); return W.el; } },
  spawn: (fn) => { Promise.resolve().then(() => fn(cx)); },
};
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((done) => setTimeout(done, 1)); };

const head = "const W = globalThis.__filesRestart, no = () => null, el = W.el;";
const kit = `${head}
  export class View {}
  export { el as div, el as svg, el as image, el as v_flex, el as h_flex, el as v_virtual_list, el as PathBuilder, el as Input, el as Textarea, el as Editor,
    el as TextView, el as Checkbox, el as Scrollbar, el as VirtualListScrollHandle, el as ScrollHandle };
  export const InputState = W.Text, TextareaState = W.Text, EditorState = W.Text;`;
const herdr = `${head}
  export const props = () => W.props, spaces = () => W.spaces, panes = () => W.panes, exec = (...a) => W.exec(...a), run = (...a) => W.run(...a);
  export const shared = (k) => W.shared[k] ?? null, setShared = (k, v) => { W.shared[k] = v; };
  export const focused = () => ({ space: "s1", tab: "t1" }), layout = () => ({}), settings = layout, keys = () => [], terminals = keys, machines = keys;
  export const theme = () => W.theme, checking = () => false, home = () => "/home/me", appHome = () => "/no/such/folder", window = () => ({ active: true, visible: true, platform: "macos" });
  export const readTextFile = async (path, o) => { await W.disk; return W.files.get(W.at(path, o?.on)) ?? null; }, writeTextFile = no;
  export const nextCommand = () => new Promise(() => {}), watchFolder = nextCommand, openOverlay = no, closeOverlay = no, notify = no, hc = no;`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : next(spec, ctx)) });

const stores = new Map();
const store = () => stores.get(JSON.stringify(W.props)) ?? stores.set(JSON.stringify(W.props), new Map()).get(JSON.stringify(W.props));
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k) => store().get(k) ?? null, setItem: (k, v) => { store().set(k, v); } } });
const sorted = (v) => (v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

const mods = "../overlay/mods";
const { default: FileEditor } = await import(`${mods}/file-editor/main.js`);
const { openWorkspaceFile } = await import(`${mods}/file-explorer/ops.js`);
const { default: GoToFile } = await import(`${mods}/go-to-file/main.js`);
const { default: ProjectSearch } = await import(`${mods}/project-search/main.js`);
const { default: GitPanel } = await import(`${mods}/git-panel/main.js`);
const { ForgeController } = await import(`${mods}/git-panel/pr-view.js`);
const { handleLink } = await import(`${mods}/editor-links/link.js`);
const { default: DocView } = await import(`${mods}/docview/main.js`);
const { decideToolAction } = await import(`${mods}/tabs-names/tab-tools.js`);

// A space on `on`, with one terminal tab, and the files a.js and b.js.
function space(on) {
  stores.clear();
  W.props = {}; W.shared = {}; W.runs = [];
  W.files = new Map(["a.js", "b.js"].map((name) => [at(`/w/${name}`, on), TEXT]));
  W.spaces = [{ id: "s1", active: true, folder: "/w", machine: on, tabs: [{ id: "t1", name: "zsh", active: true }] }];
  W.panes = [{ pane: "p1", tab: "t1", terminal: "x1", cwd: "/w" }];
}
// What Herdr was told to make, once.
const made = () => {
  const tabs = W.runs.filter(([name]) => name === "tab.new").map(([, args]) => args);
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].mod, "file-editor");
  return tabs[0];
};
// The tab is there, and its editor starts and is drawn.
async function start(props, name = "Files") {
  W.props = props;
  W.spaces[0].tabs = [{ id: "t1", name: "zsh" }, { id: "t2", name, active: true }];
  W.panes = [{ pane: "p2", tab: "t2", mod: "file-editor", focused: true }];
  const e = new FileEditor();
  e.init({}, cx); e.render(cx);
  await settle();
  return e;
}
async function restart(e, name) {
  await e.close(); await settle();
  W.shared = {};
  return start(sorted(W.props), name);
}
const shows = (e, path, on) => {
  const d = e.doc();
  assert.deepEqual([d?.path, d?.on, d?.error], [path, on, null]);
  return d.state;
};

// Each way to ask for /w/a.js (`go`), and what is selected in it then, or where the cursor is.
const LINE2 = { line: 2, start: 0, end: 3 };
const openers = {
  "the file tree": { go: (on) => openWorkspaceFile({ path: "/w/a.js", on }) },
  "the file tree, at a line": { go: (on) => openWorkspaceFile({ path: "/w/a.js", on, select: LINE2, forceEditor: true }), selected: "two" },
  "Go to File": { go: (on) => Object.assign(new GoToFile(), { root: "/w", on, project: "w", input: W.Text.new({ value: "a.js" }) }).pick({ path: "a.js" }) },
  "Go to File, at a line": { go: (on) => Object.assign(new GoToFile(), { root: "/w", on, project: "w", input: W.Text.new({ value: "a.js:2:2" }) }).pick({ path: "a.js" }), cursor: 5 },
  "project search": { go: (on) => Object.assign(new ProjectSearch(), { result: { root: "/w", on }, query: W.Text.new({}) }).open({ path: "a.js" }, { id: "m", ...LINE2 }), selected: "two" },
  "the Git panel": { go: (on) => Object.assign(new GitPanel(), { root: "/w", on }).edit("a.js") },
  "a link in a pull request": { go: (on) => Object.create(ForgeController.prototype).openRichLink("/w/a.js", [], { root: "/w", on }, cx) },
  "a link in a terminal": { go: (on) => handleLink({ link: { kind: "file", raw: "/w/a.js:2:2" }, source: { tab: "t1", cwd: "/w", machine: on } }), cursor: 5 },
  // A tab of that one file, named after it.
  "a link in a document": { go: (on) => Object.assign(new DocView(), { file: { path: "/w/read.md", on } }).openMarkdownLink("/w/a.js:2:2", cx), cursor: 5 },
};

for (const on of [null, "box"]) {
  for (const [who, { go, selected, cursor }] of Object.entries(openers)) {
    test(`FR1: ${who}, ${on ? "remote" : "local"}: the file it opens and unsaved text survive the first restart`, async () => {
      space(on);
      go(on); await settle();
      const { props, name } = made();
      let e = await start(props, name);
      const text = shows(e, "/w/a.js", on), { start: from, end: to } = text.selected_range();
      assert.equal(text.value(), TEXT);
      if (selected) assert.equal(TEXT.slice(from, to), selected);
      if (cursor) assert.deepEqual([from, to], [cursor, cursor]);
      text.type("mine "); await settle();
      const mine = `${TEXT.slice(0, from)}mine ${TEXT.slice(to)}`;

      for (const time of ["first", "second"]) {
        e = await restart(e, name);
        assert.equal(shows(e, "/w/a.js", on).value(), mine, `after the ${time} restart`);
        assert.equal(e.doc().dirty, true);
      }
      await e.close();
    });
  }

  test(`FR2: the Files button, ${on ? "remote" : "local"}: a file opened in its tab and unsaved text survive the first restart`, async () => {
    space(on);
    const { props, name } = decideToolAction({ kind: "editor", space: W.spaces[0], selectedTabId: "t1", allPanes: W.panes, focus: { tab: "t1", pane: "p1" } });
    let e = await start(props, name);
    assert.equal(e.doc(), null);
    openWorkspaceFile({ path: "/w/a.js", on });
    e.render(cx); await settle();
    shows(e, "/w/a.js", on).type("mine "); await settle();
    e = await restart(e);
    assert.equal(shows(e, "/w/a.js", on).value(), `mine ${TEXT}`);
    await e.close();
  });

  test(`FR3: ${on ? "remote" : "local"}: a second file asked for while the tab is being made opens too, and both survive a restart`, async () => {
    space(on);
    openWorkspaceFile({ path: "/w/a.js", on });
    openWorkspaceFile({ path: "/w/b.js", on });
    let e = await start(made().props);
    const both = () => assert.deepEqual(e.docs.map((d) => [d.path, d.on]), [["/w/a.js", on], ["/w/b.js", on]]);
    both();
    shows(e, "/w/b.js", on).type("mine "); await settle();
    e = await restart(e);
    both();
    assert.equal(shows(e, "/w/b.js", on).value(), `mine ${TEXT}`);
    await e.close();
  });

  test(`FR4: ${on ? "remote" : "local"}: a tab saved by an older version still shows its file and keeps unsaved text`, async () => {
    space(on);
    const open = { path: "/w/a.js", on, select: null, forceEditor: false };
    let e = await start(sorted({ workspace: "s1", open, ...(on ? { on } : {}), root: "/w" }));
    shows(e, "/w/a.js", on).type("mine "); await settle();
    e = await restart(e);
    assert.equal(shows(e, "/w/a.js", on).value(), `mine ${TEXT}`);
    await e.close();
  });

  test(`FR5: ${on ? "remote" : "local"}: a line asked for while the tab still reads its files again is gone to`, async () => {
    // a.js is the file the tab shows, then one behind it.
    for (const names of [["a.js"], ["a.js", "b.js"]]) {
      space(on);
      for (const name of names) openWorkspaceFile({ path: `/w/${name}`, on });
      let e = await start(made().props), read;
      W.disk = new Promise((done) => { read = done; });
      e = await restart(e);
      openWorkspaceFile({ path: "/w/a.js", on, select: LINE2, forceEditor: true });
      e.render(cx); await settle();
      read(); await settle();
      const { start: from, end: to } = shows(e, "/w/a.js", on).selected_range();
      assert.equal(TEXT.slice(from, to), "two");
      await e.close();
    }
  });
}
