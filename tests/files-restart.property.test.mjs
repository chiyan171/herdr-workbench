// The Files tab after a restart: the open files and the unsaved text are still there, whichever
// part of the app made the tab.
//
// Herdr picks a mod's localStorage by its props as they are written, key order included, and
// gives a saved tab its props back with the keys sorted. It refuses a value over 1 MiB, more than
// 8 MiB in one localStorage, and more than 4096 keys. All are faked here.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { mulberry32 } from "./fuzz-rng.mjs";

const W = globalThis.__filesRestart = {};
const at = W.at = (path, on) => `${on ?? ""}\n${path}`;
const TEXT = "one\ntwo\nthree\n";

// Every element and handle: any call on it gives itself back. The words it was given are in `said`.
W.said = new Set();
W.el = new Proxy(() => W.el, {
  get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : k === "when" ? (yes, then) => (yes ? then(W.el) : W.el) : W.el),
  apply: (_t, _self, args) => { for (const word of args) if (typeof word === "string") W.said.add(word); return W.el; },
});
W.theme = new Proxy({}, { get: () => "#808080" });
W.Text = class {
  static new(o) { return Object.assign(new W.Text(), { text: o.value ?? "", sel: { start: 0, end: 0 }, heard: {} }); }
  on(event, fn) { this.heard[event] = fn; }
  value() { return this.text; }
  selected_range() { return this.sel; }
  set_selected_range(range) { this.sel = range; }
  type(text) { this.back.push(this.text); this.ahead = []; this.text = this.text.slice(0, this.sel.start) + text + this.text.slice(this.sel.end); this.heard.change({}, cx); }
  // Herdr's own: the text set as a whole empties the history, a change of a part is one step of it.
  back = []; ahead = [];
  replace(text) { this.type(text); }
  set_value(text) { this.text = text; this.back = []; this.ahead = []; }
  undo() { if (this.back.length) { this.ahead.push(this.text); this.text = this.back.pop(); this.heard.change({}, cx); } }
  redo() { if (this.ahead.length) { this.back.push(this.text); this.text = this.ahead.pop(); this.heard.change({}, cx); } }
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
  export const readTextFile = async (path, o) => { await W.disk; return W.files.get(W.at(path, o?.on)) ?? null; }, writeTextFile = async (path, text, was) => { if (was !== undefined && (W.files.get(W.at(path)) ?? null) !== was) throw new Error("The file changed"); W.files.set(W.at(path), text); };
  export const nextCommand = () => new Promise(() => {}), watchFolder = nextCommand, openOverlay = no, closeOverlay = no, notify = no, hc = no;`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : next(spec, ctx)) });

const stores = new Map();
const store = () => stores.get(JSON.stringify(W.props)) ?? stores.set(JSON.stringify(W.props), new Map()).get(JSON.stringify(W.props));
const bytes = (v) => Buffer.byteLength(JSON.stringify(v));
// What is on disk after each write: where a crash can leave it.
let writes = [];
const wrote = (map) => { stores.set(JSON.stringify(W.props), map); writes.push(map); };
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  get length() { return store().size; },
  key: (i) => [...store().keys()][i] ?? null,
  getItem: (k) => store().get(k) ?? null,
  setItem: (k, v) => {
    if (!v.isWellFormed()) throw new TypeError("invalid utf-8 sequence");
    if (bytes(v) > 1048576) throw new Error(`store value ${k} is over the 1048576-byte per-value limit`);
    const next = new Map(store()).set(k, v);
    if (next.size > 4096) throw new Error("store exceeded the 4096-key limit");
    if ([...next].reduce((n, [name, value]) => n + bytes(name) + bytes(value) + 2, 2) > 8388608) throw new Error("store is over the 8388608-byte limit");
    wrote(next);
  },
  removeItem: (k) => { const next = new Map(store()); if (next.delete(k)) wrote(next); },
} });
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

  // The largest a file can be here (400,000 characters), in three bytes a character; and one of
  // characters that are two units each, which must not be cut in half.
  for (const [what, text] of [["Chinese", "这是一行中文\n".repeat(57142)], ["emoji", `a${"😀".repeat(199999)}`]]) {
    test(`FR6: ${on ? "remote" : "local"}: unsaved text in a large file (${what}) survives a restart`, async () => {
      space(on);
      W.files.set(at("/w/a.js", on), text);
      openWorkspaceFile({ path: "/w/a.js", on });
      let e = await start(made().props);
      shows(e, "/w/a.js", on).type("mine "); await settle();
      e = await restart(e);
      const d = shows(e, "/w/a.js", on);
      assert.ok(d.value() === `mine ${text}`, "after a line was typed");
      d.set_selected_range({ start: 0, end: d.value().length });
      d.type(`${text}${text}`); await settle();
      e = await restart(e);
      assert.ok(shows(e, "/w/a.js", on).value() === `${text}${text}`, "after all of it was replaced");
      assert.equal(e.doc().notice, null);
      await e.close();
    });
  }

  test(`FR7: ${on ? "remote" : "local"}: unsaved text in several large files survives a restart`, async () => {
    space(on);
    const names = ["1", "2", "3", "4", "5"], text = "这是一行中文\n".repeat(57142);
    for (const name of names) W.files.set(at(`/w/${name}`, on), text);
    openWorkspaceFile({ path: "/w/1", on });
    let e = await start(made().props);
    for (const name of names) {
      openWorkspaceFile({ path: `/w/${name}`, on });
      e.render(cx); await settle();
      shows(e, `/w/${name}`, on).type(`mine ${name}`); await settle();
    }
    e = await restart(e);
    assert.deepEqual(e.docs.map((d) => [d.path, d.on, d.state?.value() === `mine ${d.name}${text}`]), names.map((name) => [`/w/${name}`, on, true]));
    await e.close();
  });

  test(`FR8: ${on ? "remote" : "local"}: unsaved text an older version left is read, and nothing of it stays once there is none`, async () => {
    space(on);
    const id = `${on ?? ""}\n/w/a.js`, old = { path: "/w/a.js", on, preview: false, wrap: true, pinned: false, temporary: false, draft: `mine ${TEXT}`, base: TEXT };
    W.props = { workspace: "s1" };
    localStorage.setItem("state:s1", JSON.stringify({ active: id, open: [old, { ...old, path: "/w/b.js" }] }));
    let e = await start(W.props);
    for (let i = 0; i < 9; i++) { shows(e, "/w/a.js", on).type("x"); await settle(); }
    e = await restart(e);
    assert.deepEqual(e.docs.map((d) => [d.state.value(), d.notice]), [[`xxxxxxxxxmine ${TEXT}`, null], [`mine ${TEXT}`, null]]);
    assert.ok(localStorage.length < 9, `${localStorage.length} keys`);
    for (const d of e.docs) { d.state.set_selected_range({ start: 0, end: d.state.value().length }); d.state.type(TEXT); }
    await settle();
    assert.deepEqual([...store().keys()], ["state:s1"]);
    await e.close();
  });
}

test("FR9: a crash between any two writes leaves the unsaved text as it was before or after, whole", async () => {
  space(null);
  const line = "这是一行中文\n", texts = [`${line.repeat(57142)}`, "mine\n".repeat(80000), `${"其他内容\n".repeat(80000)}`, "short"];
  W.files.set(at("/w/a.js"), texts[0]);
  openWorkspaceFile({ path: "/w/a.js" });
  const e = await start(made().props), text = shows(e, "/w/a.js", null);
  for (const [i, next] of texts.entries()) {
    if (!i) continue;
    writes = [];
    text.set_selected_range({ start: 0, end: text.value().length });
    text.type(next); await settle();
    assert.ok(writes.length > 0);
    const now = store(), seen = new Set();
    for (const disk of writes) {
      stores.set(JSON.stringify(W.props), disk);
      const again = await start(W.props);
      seen.add(texts.indexOf(shows(again, "/w/a.js", null).value()));
    }
    stores.set(JSON.stringify(W.props), now);
    assert.deepEqual([...seen].filter((n) => n !== i - 1), [i], `texts seen after a crash in change ${i}`);
  }
  await e.close();
});

test("FR10: unsaved text that cannot be kept is said to be, until there is room; the rest is kept", async () => {
  space(null);
  const names = ["1", "2", "3", "4", "5", "6", "7", "8"], text = "这是一行中文\n".repeat(57142);
  for (const name of names) W.files.set(at(`/w/${name}`), text);
  openWorkspaceFile({ path: "/w/1" });
  let e = await start(made().props);
  const open = async (name) => { openWorkspaceFile({ path: `/w/${name}` }); e.render(cx); await settle(); return shows(e, `/w/${name}`, null); };
  const warned = () => { W.said.clear(); e.render(cx); return [...W.said].some((word) => word.startsWith("Too much unsaved text to keep.")); };
  let fit = 0;
  for (const name of names) {
    (await open(name)).type(`mine ${name}`); await settle();
    if (warned()) break;
    fit++;
  }
  assert.ok(fit >= 5 && fit < names.length, `${fit} fit`);
  const last = names[fit];
  await open("1");
  assert.equal(warned(), false, "a file whose text is kept");
  await open(last);
  assert.equal(warned(), true, "still not kept");
  e = await restart(e);
  assert.deepEqual(e.docs.map((d) => d.state?.value() === `mine ${d.name}${text}`), [...names.slice(0, fit).map(() => true), false]);

  (await open(last)).type(`mine ${last}`); await settle();
  assert.equal(warned(), true);
  await open("1"); e.save(e.doc(), cx); await settle();
  await open(last);
  assert.equal(warned(), false, "another file was saved");
  e = await restart(e);
  assert.ok(shows(e, `/w/${last}`, null).value() === `mine ${last}${text}`);

  const second = await open("2");
  second.set_selected_range({ start: 0, end: second.value().length });
  second.type("其他内容\n".repeat(80000)); await settle();
  assert.equal(warned(), true, "a kept file whose new text does not fit");
  e = await restart(e);
  assert.ok((await open("2")).value() === `mine 2${text}`, "what was kept of it before is still there");
  await e.close();
});

// The person, other programs and restarts in any order. The model knows for each file only what the person has typed and what is on disk.
test("FR11: whoever opened the file and whatever is typed, saved, undone, changed by others and restarted, no text of the person is lost or written over another's", async () => {
  const size = (v) => Buffer.byteLength(v);
  let restarts = 0, loaded = 0, large = 0;
  // One press of a link opens it once: the next seed's is a second later.
  const clock = Date.now; Date.now = () => clock() + W.later; W.later = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)], did = [], say = () => `seed ${seed}: ${did.join("; ")}`; W.later += 1000;
    const some = () => Array.from({ length: 1 + int(6) }, () => pick(["one", "två", "中文", "😀", "", "\t}", "\\"]) + pick(["\n", "\r\n", " "])).join("");
    const on = pick([null, null, "box"]), big = int(5) === 0; if (big) large++;
    space(on);
    // Up to the 400,000 characters that can be changed here.
    for (const n of ["a.js", "b.js"]) { const line = pick(["这是一行中文\n", "😀\n", "some line\n"]); W.files.set(at(`/w/${n}`, on), big ? line.repeat((390000 - int(150000)) / line.length) : TEXT + some()); }
    const who = pick(Object.keys(openers)); did.push(who);
    openers[who].go(on); await settle();
    const { props, name } = made(); let e = await start(props, name);
    shows(e, "/w/a.js", on);
    for (let step = 0; step < 14; step++) {
      const d = e.doc(), key = at(d.path, on), text = d.state, disk = W.files.get(key);
      const type = (what, from, to) => { text.set_selected_range({ start: from, end: to }); text.type(what); };
      const cut = (n) => { let i = int(n + 1); if (/[\udc00-\udfff]/.test(text.value()[i] ?? "")) i--; return i; };
      const before = text.value();
      const [what, check] = await pick([
        () => { const p = cut(before.length), q = big && int(3) === 0 ? before.length : Math.min(before.length, p); type(some(), p, Math.max(p, q)); return ["type"]; },
        () => { const all = some(); type(all, 0, before.length); return ["replace all", () => assert.ok(text.value() === all, say())]; },
        async () => {
          if (on) return ["nothing"];
          const asked = d.notice === "changed", stale = !asked && d.dirty && disk !== d.base; e.save(d, cx); await settle();
          return ["save", () => { const now = W.files.get(key); if (asked && now !== disk) assert.ok(now === before, say()); if (stale) assert.ok(now === disk, `written over what another program wrote, ${say()}`); assert.ok(text.value() === before, say()); }];
        },
        // Another program writes the file, and the editor looks: with something unsaved it asks, and the person takes the file's text.
        async () => {
          if (on || d.notice === "changed") return ["nothing"];
          const theirs = some(); W.files.set(key, theirs); e.look(d, cx); await settle();
          const asked = d.notice === "changed";
          if (asked) { assert.ok(text.value() === before, say()); e.take(d, d.disk, cx); await settle(); }
          loaded++;
          return [`another program writes ${asked ? "over unsaved text" : ""}`, () => {
            assert.ok(text.value() === theirs && !d.dirty, `the file's text, ${say()}`);
            if (before === theirs) return;
            text.undo(); assert.ok(text.value() === before && d.dirty, `undo brings the person's text back, ${say()}`);
            e.save(d, cx); assert.ok(W.files.get(key) === theirs, `a save after it asks, ${say()}`);
            if (int(2)) { text.redo(); assert.ok(text.value() === theirs && !d.dirty, say()); }
          }];
        },
        () => { const was = text.value(); if (text.back.length) { text.undo(); text.redo(); } return ["undo and redo", () => assert.ok(text.value() === was, say())]; },
        async () => { const other = pick(["a.js", "b.js"]); openWorkspaceFile({ path: `/w/${other}`, on }); e.render(cx); await settle(); return [`open ${other}`, () => shows(e, `/w/${other}`, on)]; },
        async () => {
          await settle(); const was = e.docs.map((x) => [x.path, x.on, x.state?.value() ?? null, x.dirty]), front = who === "a link in a document" ? "/w/a.js" : e.doc().path; // that tab is of the one file it is named after
          e = await restart(e, name); restarts++;
          return ["restart", () => {
            assert.equal(e.doc()?.path, front, say());
            assert.deepEqual(e.docs.map((x) => [x.path, x.on, x.dirty]), was.map(([p, o, , dirty]) => [p, o, dirty]), say());
            // A file behind the one shown is read when it is shown.
            for (const [i, x] of e.docs.entries()) if (was[i][3] || x.path === front) assert.ok((x.state?.value() ?? x.text ?? x.draft) === was[i][2], `${x.path} has ${size(x.state?.value() ?? "")} of ${size(was[i][2] ?? "")} bytes, ${say()}`);
          }];
        },
      ])();
      did.push(what); await settle(); check?.(); await settle();
    }
    await e.close();
  }
  Date.now = clock;
  assert.ok(restarts > 3 && loaded > 3 && large > 0, `${restarts} restarts, ${loaded} changes of others, ${large} large`);
});
