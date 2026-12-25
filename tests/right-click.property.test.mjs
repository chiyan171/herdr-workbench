// Herdr calls on_item_secondary_click with (key, event, cx) and on_item_click with (key, cx).
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { mulberry32 } from "./fuzz-rng.mjs";

const W = globalThis.__rightClick = { overlays: [], notes: [] };
W.el = () => {
  const node = { id: null, kids: [] };
  const self = new Proxy(node, { get(t, k) {
    if (k === "node") return t;
    if (typeof k === "symbol" || k === "then") return undefined;
    return (...a) => {
      if (k === "id") t.id = a[0];
      else if (k === "child") t.kids.push(a[0]);
      else if (k === "children") t.kids.push(...a[0]);
      else if (k === "when") { if (a[0]) a[1](self); }
      else if (k === "on_item_secondary_click") t.right = a[0];
      return self;
    };
  } });
  return self;
};
const kit = `const W = globalThis.__rightClick; export class View {}
  export const div = W.el, svg = W.el, image = W.el, v_flex = W.el, h_flex = W.el, v_virtual_list = (id) => W.el().id(id);
  const wrap = { new: W.el, markdown: W.el };
  export const Input = wrap, Textarea = wrap, Editor = wrap, TextView = wrap, Checkbox = wrap, PathBuilder = wrap, Scrollbar = { vertical: W.el, horizontal: W.el };
  export const VirtualListScrollHandle = wrap, ScrollHandle = wrap, InputState = wrap, TextareaState = wrap, EditorState = wrap;`;
const herdr = `const W = globalThis.__rightClick, no = () => null, none = () => [];
  export const exec = async () => ({ code: 0, stdout: "", stderr: "" }), hc = exec, run = no, notify = (n) => { W.notes.push(n); }, openOverlay = (o) => { W.overlays.push(o); }, closeOverlay = no;
  export const spaces = none, panes = none, terminals = none, machines = none, keys = none, agents = none, focused = no, layout = () => ({}), settings = () => ({}), props = () => ({}), checking = () => false, theme = () => new Proxy({}, { get: () => "#808080" });
  export const shared = no, setShared = no, nextCommand = () => new Promise(() => {}), watchFolder = nextCommand, home = () => "/h", appHome = home, window = () => ({ active: true, visible: true, platform: "macos" });
  export const readTextFile = async () => null, writeTextFile = no;`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : next(spec, ctx)) });

const of = async (mod, state) => { const { default: Mod } = await import(`../overlay/mods/${mod}/main.js`); return Object.assign(Object.create(Mod.prototype), state); };
const lists = (el, out = []) => { const n = el?.node ?? el; if (n?.right) out.push(n); for (const k of n?.kids ?? []) lists(k, out); return out; };
const right = (el, id, key) => { const did = { spawned: 0, drawn: 0, copied: null }; const list = lists(el).find((n) => n.id === id); assert.ok(list, `no list ${id}`);
  list.right(key, { button: "right", position: { x: 1, y: 1 } }, { spawn: () => { did.spawned++; }, notify: () => { did.drawn++; }, write_to_clipboard: (text) => { did.copied = text; } }); return did; };

test("a right click acts on its row in the search results, the browser lists and the folders of the Git panel", async () => {
  const f = { path: "a/b.txt", matches: [] }, search = await of("project-search", { result: { root: "/r", files: [f], o: {}, revision: 1 }, folded: new Set(), foldedRev: 0, fresh: () => false });
  assert.equal(right(search.list({}), "ps-results-vlist", search.rows()[0].key).drawn, 1);
  assert.equal(W.overlays.at(-1).props.menu.path, "a/b.txt");

  const browser = await of("browser-annotator", { size: { width: 900 }, tabs: [{ id: "tab", url: "u" }], history: [{ id: "h", prompt: "the prompt" }], agents: [], loading: false, error: null, handle: {} });
  assert.equal(right(browser.render({}), "ba-tabs-vlist", "tab").spawned, 1);
  assert.equal(right(browser.render({}), "ba-hist-vlist", "h").copied, "the prompt");

  // Any row of any list, and nothing but that row.
  const rnd = mulberry32(1);
  for (let i = 0; i < 100; i++) {
    const n = 1 + Math.floor(rnd() * 9), at = Math.floor(rnd() * n), captured = [];
    const b = await of("browser-annotator", { size: { width: 900 }, tabs: Array.from({ length: n }, (_, k) => ({ id: `tab ${k}`, url: "u" })), history: Array.from({ length: n }, (_, k) => ({ id: `h ${k}`, prompt: `prompt ${rnd()}` })), agents: [], loading: false, error: null, handle: {}, captureTab(tab, cx) { captured.push(tab.id); cx.spawn(); } });
    assert.equal(right(b.render({}), "ba-tabs-vlist", `tab ${at}`).spawned, 1, `case ${i}: a picture of tab ${at} of ${n}`);
    assert.deepEqual(captured, [`tab ${at}`], `case ${i}`);
    assert.equal(right(b.render({}), "ba-hist-vlist", `h ${at}`).copied, b.history[at].prompt, `case ${i}: the prompt of note ${at} of ${n}`);
  }

  const git = await of("git-panel", {
    root: "/r", on: null, status: { branch: "main", staged: [], unstaged: [{ path: "a/b.txt", mark: "M" }], ahead: 0 }, stats: {}, statusRev: 0, statsRev: 0, treeFoldRev: 0, fileView: "tree",
    treeFolded: new Set(), workFolded: new Set(), workFileQuery: "", workFilterInput: { value: () => "" }, message: "", heads: [], remoteNames: [], drafts: new Map(), writers: new Map(), stagedSet: new Set(), unstagedSet: new Set(),
  });
  const folder = git.getWorkFilePlan().rows.find((r) => r.type === "dir").key;
  assert.equal(right(git.work({}), "git-work-vlist", folder).spawned, 1);
  assert.equal(right(git.workDetail({}), "git-changed-vlist", folder).spawned, 1);
});
