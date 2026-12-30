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
W.said = new Set(); W.ids = []; W.wrote = [];
W.el = new Proxy(() => W.el, {
  get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : k === "id" ? (id) => { W.ids.push(id); return W.el; } : k === "on_item_click" ? (fn) => { W.clickItem = fn; return W.el; } : k === "when" ? (yes, then) => (yes ? then(W.el) : W.el) : W.el),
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

// A short pause is waited for by `settle`, a long one is not.
let pauses = 0;
const pause = (ms, fn) => { const short = ms <= 12; if (short) pauses++; return setTimeout(() => { if (short) pauses--; fn(); }, ms); };
const cx = {
  notify() {}, focus_handle: () => W.el,
  sleep: (ms) => new Promise((done) => { pause(ms, done).unref(); }),
  timer: { every: () => W.el, after: (_ms, fn) => { pause(0, () => fn(cx)); return W.el; } },
  spawn: (fn) => { Promise.resolve().then(() => fn(cx)); },
};
const settle = async () => { for (let quiet = 0; quiet < 3; quiet = pauses ? 0 : quiet + 1) await new Promise((done) => { setImmediate(done); }); };

const head = "const W = globalThis.__filesRestart, no = () => null, el = W.el;";
const kit = `${head}
  export class View {}
  export { el as div, el as svg, el as image, el as v_flex, el as h_flex, el as v_virtual_list, el as PathBuilder, el as Input, el as Textarea, el as Editor,
    el as TextView, el as Checkbox, el as Button, el as Scrollbar, el as VirtualListScrollHandle, el as ScrollHandle };
  export const InputState = W.Text, TextareaState = W.Text, EditorState = W.Text;`;
const herdr = `${head}
  export const props = () => W.props, spaces = () => W.spaces, panes = () => W.panes, exec = (...a) => W.exec(...a), run = (...a) => W.run(...a);
  export const shared = (k) => W.shared[k] ?? null, setShared = (k, v) => { if (W.drawing) W.wrote.push(k); W.shared[k] = v; };
  export const focused = () => ({ space: "s1", tab: "t1" }), layout = () => ({}), layoutOptions = layout, settings = layout, keys = () => [], terminals = keys, machines = keys;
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
const { default: Tabs } = await import(`${mods}/tabs-names/main.js`);
const { default: Scheduler } = await import(`${mods}/scheduler/main.js`);
const { handleLink } = await import(`${mods}/editor-links/link.js`);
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
// The ids of one draw, which says nothing to others: Herdr would draw them all again, and so on without end.
function draw(e, say = "") {
  W.ids = []; W.wrote = []; W.drawing = true; try { e.render(cx); } finally { W.drawing = false; }
  assert.deepEqual(W.wrote, [], `said to others by a draw, ${say}`);
  assert.deepEqual(W.ids.filter((id, i) => W.ids.indexOf(id) !== i), [], `ids drawn twice, ${say}`);
  return W.ids;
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
  "the file tree": { go: (on, name = "a.js") => openWorkspaceFile({ path: `/w/${name}`, on }) },
  "the file tree, at a line": { go: (on, name = "a.js") => openWorkspaceFile({ path: `/w/${name}`, on, select: LINE2, forceEditor: true }), selected: "two" },
  "Go to File": { go: (on, name = "a.js") => Object.assign(new GoToFile(), { root: "/w", on, project: "w", input: W.Text.new({ value: name }) }).pick({ path: name }) },
  "Go to File, at a line": { go: (on, name = "a.js") => Object.assign(new GoToFile(), { root: "/w", on, project: "w", input: W.Text.new({ value: `${name}:2:2` }) }).pick({ path: name }), cursor: 5 },
  "project search": { go: (on, name = "a.js") => Object.assign(new ProjectSearch(), { result: { root: "/w", on }, query: W.Text.new({}) }).open({ path: name }, { id: "m", ...LINE2 }), selected: "two" },
  "the Git panel": { go: (on, name = "a.js") => Object.assign(new GitPanel(), { root: "/w", on }).edit(name) },
  "a link in a pull request": { go: (on, name = "a.js") => Object.create(ForgeController.prototype).openRichLink(`/w/${name}`, [], { root: "/w", on }, cx) },
  "a link in a terminal": { go: (on, name = "a.js") => handleLink({ link: { kind: "file", raw: `/w/${name}:2:2` }, source: { tab: "t1", cwd: "/w", machine: on } }), cursor: 5 },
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
  for (let seed = 1; seed <= 12; seed++) {
    const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)], did = [], say = () => `seed ${seed}: ${did.join("; ")}`; W.later += 1000;
    const some = () => Array.from({ length: 1 + int(6) }, () => pick(["one", "två", "中文", "😀", "", "\t}", "\\"]) + pick(["\n", "\r\n", " "])).join("");
    const on = pick([null, null, "box"]), big = seed % 3 === 0; if (big) large++;
    space(on);
    // Up to the 400,000 characters that can be changed here.
    for (const n of ["a.js", "b.js"]) { const line = big ? pick(["这是一行很长很长的中文文字\n", "这是一行很长很长的中文文字\n", "😀\n"]) : ""; W.files.set(at(`/w/${n}`, on), big ? line.repeat((395000 - int(9000)) / line.length) : TEXT + some()); }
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

test("FR12: files opened in several Spaces, however fast the person goes from one to another, make one Files tab in each, and every file gets there", async () => {
  const clock = Date.now; let now = clock(), again = 0, closed = 0; Date.now = () => now;
  const ways = { ...openers, "a run of the scheduler": { go: (_on, name) => {
    Object.assign(new Scheduler(), { jobs: [{ id: "j", name: "j", schedule: {} }], runs: [{ ts: 1, output: `/w/${name}` }] }).runsPane(W.theme, true); W.clickItem("1-0");
  } } };
  const button = () => Object.assign(new Tabs(), { lastReturnTab: new Map(), pendingTools: new Map() }).openToolTab("editor", null, cx);
  try {
    for (let seed = 1; seed <= 30; seed++) {
      const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)], did = [], say = () => `seed ${seed}: ${did.join("; ")}`;
      space(null); now += 60000;
      W.spaces = ["s1", "s2", "s3"].map((id) => ({ id, active: false, folder: "/w", machine: null, tabs: [{ id: `${id} zsh`, name: "zsh" }] })); W.panes = [];
      const asked = {}, wanted = { s1: [], s2: [], s3: [] }, tabs = {};
      const inTab = async (sp, act) => { W.props = tabs[sp].props; await act(tabs[sp].e); await settle(); };
      // Herdr makes the tab a while after it was asked to, and draws it.
      const arrive = async (sp) => {
        const { props, name } = asked[sp], id = `${sp} files ${did.length}`; delete asked[sp]; did.push(`the tab of ${sp} is there`);
        W.spaces.find((s) => s.id === sp).tabs.push({ id, name }); W.panes.push({ pane: id, tab: id, mod: "file-editor" });
        tabs[sp] = { props, id, e: new FileEditor() }; await inTab(sp, (e) => { e.init({}, cx); draw(e, say()); });
      };
      for (let step = 0; step < 12; step++) {
        const sp = pick(W.spaces), who = pick(Object.keys(ways)), file = `f${step}.js`; for (const s of W.spaces) s.active = s === sp;
        W.files.set(at(`/w/${file}`), TEXT); W.runs = []; did.push(`${who}, ${file} in ${sp.id}`);
        // A tab that did not come for long is asked for again.
        const late = asked[sp.id] && now - asked[sp.id].at >= 1500; if (late) again++;
        if (!tabs[sp.id] && int(4) === 0) { button(); did.push("by the Files button"); } else { ways[who].go(null, file); wanted[sp.id].push(`/w/${file}`); }
        await settle();
        const made = W.runs.filter(([name]) => name === "tab.new").map(([, a]) => a);
        assert.deepEqual(made.map((a) => [a.space, a.mod]), tabs[sp.id] || (asked[sp.id] && !late) ? [] : [[sp.id, "file-editor"]], say());
        if (made.length) asked[sp.id] = { ...made[0], at: now };
        for (const id of Object.keys(tabs)) await inTab(id, (e) => { draw(e, say()); });
        now += int(8) ? 1 + int(150) : 1600;
        if (int(3) === 0) for (const id of Object.keys(asked)) if (int(2)) await arrive(id);
        const shut = pick(Object.keys(tabs)); // one that is closed is made again at once
        if (shut && int(6) === 0) {
          did.push(`the tab of ${shut} is closed`); closed++; await inTab(shut, (e) => e.close());
          for (const s of W.spaces) s.tabs = s.tabs.filter((t) => t.id !== tabs[shut].id); W.panes = W.panes.filter((p) => p.tab !== tabs[shut].id); delete tabs[shut];
        }
      }
      for (const id of Object.keys(asked)) await arrive(id);
      for (const [id, { e }] of Object.entries(tabs)) assert.deepEqual(e.docs.map((d) => d.path).sort(), wanted[id].sort(), `the files of ${id}, ${say()}`);
      for (const id of Object.keys(tabs)) await inTab(id, (e) => e.close());
    }
  } finally { Date.now = clock; }
  assert.ok(again > 5 && closed > 5, `${again} again, ${closed} closed`);
});

test("FR13: whichever files are shown on the two sides, each side has one status bar and one bar of links, the same from file to file", async () => {
  let two = 0, links = 0;
  for (let seed = 1; seed <= 25; seed++) {
    const r = mulberry32(seed), int = (n) => Math.floor(r() * n), did = [], say = () => `seed ${seed}: ${did.join("; ")}`;
    space(null); const names = Array.from({ length: 5 }, (_, i) => `${i}.${["js", "svg"][int(2)]}`);
    for (const n of names) W.files.set(at(`/w/${n}`), `<svg><a href="https://${n}.example.com/">x</a></svg>\n`);
    openWorkspaceFile({ path: `/w/${names[0]}` }); const e = await start(made().props);
    for (let step = 0; step < 14; step++) {
      const name = names[int(5)], aside = int(3) === 0; did.push(`${name}${aside ? " on the other side" : ""}`);
      W.shared["file-editor.open"] = { space: "s1", tab: "t2", path: `/w/${name}`, on: null, aside, at: Date.now() + seed * 100 + step };
      e.render(cx); await settle();
      const shown = e.sides.map((side) => [side.k, e.doc(side) ?? null]);
      // The picture of an SVG is there: its links stand over it.
      for (const [, d] of shown) if (d?.path.endsWith("svg")) { d.preview = true; d.media = { asset: "x.svg", width: 9, height: 9 }; d.mediaError = null; }
      const ids = draw(e, say()), bars = (what) => ids.filter((id) => id.startsWith(what)).sort();
      assert.deepEqual(bars("fe-status-"), shown.map(([k]) => `fe-status-${k}`).sort(), say());
      const linked = shown.filter(([, d]) => d?.path.endsWith("svg")).map(([k]) => `fe-source-links-${k}`).sort(); links += linked.length;
      assert.deepEqual(bars("fe-source-links-"), linked, say());
      if (shown.length > 1) two++;
    }
    await e.close();
  }
  assert.ok(two > 50 && links > 50, `${two} with two sides, ${links} bars of links`);
});

const UNSAVED = "file-editor.unsaved";
test("FR14: the editor says how many files are unsaved and how many of those are lost with the tab, never from a draw, and takes it back when they are saved or it closes", async () => {
  space(null);
  openWorkspaceFile({ path: "/w/a.js" });
  const { props } = made();
  let e = await start(props);
  const says = async (want, why) => { draw(e, why); await settle(); assert.deepEqual(W.shared[UNSAVED]?.t2, want, why); };
  await says(undefined, "nothing is unsaved");
  shows(e, "/w/a.js", null).type("mine "); await settle();
  await says({ count: 1, lost: 0 }, "a draft that comes back");
  const same = W.shared[UNSAVED];
  shows(e, "/w/a.js", null).type("more "); await settle();
  await says({ count: 1, lost: 0 }, "as before");
  assert.equal(W.shared[UNSAVED], same, "it is written only when it changes");
  // The draft is really there in a new Files tab of this space, as the question says.
  await e.close(); await settle();
  assert.deepEqual(W.shared[UNSAVED], {}, "a closed tab says nothing");
  e = await start(props);
  assert.equal(shows(e, "/w/a.js", null).value(), `more mine ${TEXT}`);
  await says({ count: 1, lost: 0 }, "it is unsaved again");
  e.doc().unkept = true;
  await says({ count: 1, lost: 1 }, "too much to keep");
  e.doc().unkept = false;
  e.command("save", cx); await settle();
  await says(undefined, "saved");
  await e.close();

  // What a Herdr that crashed left behind is corrected, and nothing is said of the tabs of others.
  space(null);
  W.shared[UNSAVED] = { t2: { count: 4, lost: 0 }, t9: { count: 1, lost: 0 } };
  e = await start({ workspace: "s1" });
  await says(undefined, "a new editor with nothing unsaved");
  assert.deepEqual(W.shared[UNSAVED], { t9: { count: 1, lost: 0 } });
  await e.close();

  // An editor with other props has a localStorage of its own: a new Files tab does not find its drafts.
  for (const own of [{ open: { path: "/w/a.js", on: null }, workspace: "s1" }, { file: "/w/a.js" }]) {
    space(null);
    e = await start(own);
    shows(e, "/w/a.js", null).type("mine "); await settle();
    await says({ count: 1, lost: 1 }, JSON.stringify(own));
    await e.close(); await settle();
    e = await start({ workspace: "s1" });
    assert.deepEqual(e.docs, [], `${JSON.stringify(own)}: it is lost indeed`);
    await e.close();
  }
});

test("FR15: Close in the editor closes the file it shows, and with no file open the tab, by way of the title bar", async () => {
  space(null);
  openWorkspaceFile({ path: "/w/a.js" });
  const e = await start(made().props), closes = () => W.runs.filter(([name]) => /close/.test(name));
  shows(e, "/w/a.js", null);
  e.command("close", cx); await settle();
  assert.deepEqual([e.docs.length, closes()], [0, []]);
  e.command("close", cx); await settle();
  assert.deepEqual(closes().map(([name]) => name), ["tabs-names.close-tab"]);
  await e.close();
});
