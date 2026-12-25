// What a hand does in the viewer, the sheet, the menus and the lists, played on the real modules with Herdr's window recorded.
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { mulberry32 } from "./fuzz-rng.mjs";

const W = globalThis.__viewer = { zoom: 1, shared: {}, exec: async () => ({ code: 0, stdout: "", stderr: "" }), app: fs.mkdtempSync(path.join(os.tmpdir(), "docs-viewer-")) };
fs.mkdirSync(path.join(W.app, "data/docview"), { recursive: true });
after(() => fs.rmSync(W.app, { recursive: true, force: true }));
W.el = () => {
  const node = { id: null, kids: [], on: {}, said: {} };
  const self = new Proxy(node, { get(t, k) {
    if (k === "node") return t;
    if (typeof k === "symbol" || k === "then") return undefined;
    return (...a) => {
      if (k === "id") t.id = a[0]; else if (k === "child") t.kids.push(a[0]); else if (k === "children") t.kids.push(...a[0]);
      else if (k === "when") { if (a[0]) a[1](self); } else if (k.startsWith("on_")) t.on[a.length > 1 ? `${k} ${a[0]}` : k] = a.at(-1); else t.said[k] = a;
      return self;
    };
  } });
  return self;
};
W.input = () => { const on = {}; let text = ""; return { on: (k, fn) => { on[k] = fn; }, value: () => text, set_value: (v) => { text = v; }, type: (v, cx) => { text = v; on.change?.({}, cx); }, focus() {}, release() {}, is_focused: () => false }; };
W.scroll = () => ({ scroll_to_item() {}, offset: () => ({ x: 0, y: 0 }), release() {} });
const kit = `const W = globalThis.__viewer; export class View {}
  export const div = W.el, svg = W.el, image = W.el, v_flex = W.el, h_flex = W.el, v_virtual_list = (id) => W.el().id(id);
  const wrap = { new: W.el, markdown: W.el, vertical: W.el, horizontal: W.el }, state = { new: W.input }, roll = { new: W.scroll };
  export const Input = wrap, Textarea = wrap, Editor = wrap, TextView = wrap, Checkbox = wrap, PathBuilder = wrap, Scrollbar = wrap;
  export const VirtualListScrollHandle = roll, ScrollHandle = roll, InputState = state, TextareaState = state, EditorState = state;`;
const herdr = `const W = globalThis.__viewer, no = () => null, none = () => [];
  export const exec = (...a) => W.exec(...a), hc = exec, run = (...a) => { W.ran?.push(a); }, notify = no, openOverlay = (o) => { W.overlays?.push(o); }, closeOverlay = () => { W.closed = true; }, app = () => ({ platform: "macos" }), pickFiles = no;
  export const spaces = none, panes = none, terminals = () => W.terminals ?? [], machines = none, keys = none, agents = none, focused = no, layout = () => ({}), settings = () => ({ zoom: W.zoom, font_family: "m" }), props = () => ({}), checking = () => false, theme = () => new Proxy({}, { get: (_, k) => String(k) });
  export const shared = (k) => W.shared[k] ?? null, setShared = (k, v) => { W.shared[k] = v; }, nextCommand = () => new Promise(() => {}), watchFolder = nextCommand, home = () => "/h", appHome = () => W.app, window = () => ({ active: true, visible: true, platform: "macos" });
  export const readTextFile = async () => null, writeTextFile = no, formatShortcut = String;`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : next(spec, ctx)) });

const mod = (p) => import(`../overlay/mods/${p}`);
const { default: Editor } = await mod("file-editor/main.js");
const of = (Mod, state) => Object.assign(Object.create(Mod.prototype), state);
const find = (el, id) => { const n = el?.node ?? el; if (n?.id === id) return n; for (const k of n?.kids ?? []) { const hit = find(k, id); if (hit) return hit; } return null; };
const texts = (el) => { const n = el?.node ?? el; return typeof n === "string" ? n : (n?.kids ?? []).map(texts).join(" ").trim(); };
const hand = () => { const cx = { drawn: 0, stopped: 0, timers: [], notify: () => { cx.drawn++; }, stop_propagation: () => { cx.stopped++; }, spawn: (fn) => fn(cx), sleep: async () => {} }; cx.timer = { after: (ms, fn) => { cx.timers.push([ms, fn]); } }; return cx; };
const rnd = (seed) => { const r = mulberry32(seed), int = (n) => Math.floor(r() * n); return { r, int, pick: (list) => list[int(list.length)] }; };

test("VW1: a page follows the hand only while the button is down, wherever it is let go", async () => {
  const { Viewer } = await mod("file-editor/docview-viewer.js");
  let moved = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const g = rnd(seed), v = new Viewer(0, "0"), cx = hand(), did = []; W.zoom = g.pick([0.8, 1, 1.5]);
    v.layers.a = { rel: "x", width: 200 + g.int(3000), height: 200 + g.int(3000) }; v.box = { width: 100 + g.int(900), height: 100 + g.int(700) };
    v.zoomTo(1, null, cx); const at = () => { const p = v.place(v.shown()); return `${p.x} ${p.y}`; };
    let down = false;
    for (let step = 0; step < 30; step++) {
      const e = { position: { x: g.int(1500), y: g.int(1200) }, local_position: { x: g.int(100), y: g.int(100) }, click_count: 1 }, before = at(), what = g.pick(["press", "move", "move", "move", "let go", "let go outside"]);
      did.push(what);
      if (what === "press") { v.press({ ...e, button: "left" }, cx); down = true; }
      else if (what === "move") { v.move({ ...e, pressed_button: down ? "left" : g.pick([null, undefined, "right"]) }, cx); if (down) moved += at() !== before; else assert.equal(at(), before, `seed ${seed}: ${did.join(", ")}`); }
      else { down = false; const el = v.render(true, null, false); const up = find(el, "docview-picture") ?? el.node; if (what === "let go") Object.entries(up.on).find(([k]) => k === "on_mouse_up left")?.[1]({}, cx); }
    }
  }
  assert.ok(moved > 500, `${moved} moves`);
  W.zoom = 1;
});

test("VW2: the pages' strip is on the side that leaves the page larger", async () => {
  const { stripPlacement, renderStrip } = await mod("file-editor/docview-viewer.js");
  const room = (where) => { const el = renderStrip({ pages: 1, page: 1 }, { scroll: W.scroll(), go() {}, thumbs: [] }, where, "0").node; return where === "beside" ? el.said.w?.[0] : el.said.h?.[0]; };
  const across = room("beside"), under = room("below"); let sides = new Set();
  for (let seed = 1; seed <= 3000; seed++) {
    const g = rnd(seed), page = { width: 1 + g.int(3000), height: 1 + g.int(3000) }, box = { width: 150 + g.int(2000), height: 150 + g.int(1500) };
    const size = { beside: Math.min((box.width - across) / page.width, box.height / page.height), below: Math.min(box.width / page.width, (box.height - under) / page.height) };
    const got = stripPlacement(box, page), other = got === "beside" ? "below" : "beside"; sides.add(got);
    assert.ok(size[got] >= size[other] * 0.93, `seed ${seed}: ${got} shows ${JSON.stringify(page)} in ${JSON.stringify(box)} at ${size[got]}, not ${size[other]}`);
  }
  assert.equal(sides.size, 2);
  // The window is not measured yet: a tall page has the strip beside it, where it stays in a window that is wide.
  for (let seed = 1; seed <= 300; seed++) { const g = rnd(seed), page = { width: 100 + g.int(900), height: 100 + g.int(900) }; assert.equal(stripPlacement(null, page), page.height >= page.width ? "beside" : "below", `seed ${seed}`); }
});

test("VW3: in a sheet the keys keep one cell picked, and Esc picks none and goes no further", async () => {
  const { SheetView } = await mod("file-editor/docview-sheet.js"), editor = of(Editor, {});
  for (let seed = 1; seed <= 300; seed++) {
    const g = rnd(seed), rows = 1 + g.int(40), cols = 1 + g.int(9), sheet = new SheetView("0"), sh = { widths: Array(cols).fill(80), rows: Array.from({ length: rows }, () => Array.from({ length: cols }, () => ({ text: "x" }))) };
    const d = { dv: { sheet, viewer: {}, preview: { state: "ready", kind: "sheet", sheet: 0, loaded: { 0: sh } } } }, did = [];
    for (let step = 0; step < 25; step++) {
      const cx = hand(), key = g.pick(["left", "right", "up", "down", "pageup", "pagedown", "tab", "enter", "escape", "escape", "a", "f5"]), had = sheet.sel; did.push(key);
      const took = editor.docViewKey(d, { key }, cx), say = `seed ${seed}: ${did.join(" ")}`;
      if (key === "escape") { assert.equal(sheet.sel, null, say); assert.equal(took, Boolean(had), say); assert.equal(cx.stopped, had ? 1 : 0, say); }
      else if (key === "a" || key === "f5") { assert.equal(took, false, say); assert.equal(sheet.sel, had, say); }
      else assert.ok(took && cx.stopped === 1 && sheet.sel.row >= 0 && sheet.sel.row < rows && sheet.sel.col >= 0 && sheet.sel.col < cols, say);
    }
  }
});

test("VW4: the keys of a tab's menu come to an end whatever can be chosen, and only that is chosen", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const g = rnd(seed), list = Array.from({ length: 1 + g.int(9) }, (_, i) => [`do-${i}`, `Do ${i}`, g.int(3) === 0]), some = list.some((x) => x[2]); let looks = 0;
    const items = new Proxy(list, { get: (t, k) => { if (typeof k === "string" && /^\d+$/.test(k)) { looks++; assert.ok(looks < 2000, `seed ${seed}: one key looks at the rows for ever, ${JSON.stringify(list)}`); } const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
    const editor = of(Editor, { menu: { editor: "e", tab: 1, items }, menuAt: g.int(list.length), handle: {} });
    for (let step = 0; step < 12; step++) {
      const cx = hand(), key = g.pick(["up", "down", "enter"]), was = editor.menuAt; looks = 0; W.shared = {};
      editor.renderTabMenu().node.on.on_key_down({ key }, cx);
      if (key === "enter") assert.equal(W.shared["file-editor.tabAction"]?.name ?? Object.values(W.shared)[0]?.name ?? null, list[was][2] ? list[was][0] : null, `seed ${seed}`);
      else if (some) { assert.ok(list[editor.menuAt][2], `seed ${seed}: ${key} stops at a row that can be chosen`); const by = key === "up" ? -1 : 1; let at = was; do at = (at + by + list.length) % list.length; while (!list[at][2]); assert.equal(editor.menuAt, at, `seed ${seed}: ${key}`); }
    }
  }
});

test("VW5: a size that changes by less than half a point draws nothing, any other is kept", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const g = rnd(seed), side = { k: 1, mediaSize: null }, d = { n: 1, kind: "image", side, media: { asset: "x", width: 1 + g.int(4000), height: 1 + g.int(3000) } }, editor = of(Editor, { viewPrefs: {} }); W.zoom = g.pick([0.8, 1, 1.25, 1.5]);
    let width = 200 + g.int(800), height = 200 + g.int(600);
    for (let step = 0; step < 15; step++) {
      const small = step > 0 && g.int(2) === 0, by = () => (small ? (g.r() - 0.5) * 0.9 : g.pick([-1, 1]) * (1 + g.int(60)));
      const next = { width: width + by(), height: height + by() }, cx = hand(), kept = side.mediaSize;
      find(editor.previewContent({}, d, W.el), "fe-media-frame-1").on.on_size_change({ width: next.width * W.zoom, height: next.height * W.zoom }, cx);
      const say = `seed ${seed}, step ${step}: ${JSON.stringify([width, height, next])}`;
      if (small) { assert.equal(cx.drawn, 0, `drawn for nothing, ${say}`); assert.equal(side.mediaSize, kept, say); }
      else { assert.equal(cx.drawn, 1, say); assert.ok(Math.abs(side.mediaSize.width - next.width) < 1e-6 && Math.abs(side.mediaSize.height - next.height) < 1e-6, say); ({ width, height } = next); }
    }
  }
  W.zoom = 1;
});

test("VW6: words typed fast into Find search a large text once they stop, a small one at each key, and what is found is for the last words", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const g = rnd(seed), large = g.int(2) === 0, d = { text: "ab ".repeat(large ? 17000 + g.int(9000) : g.int(9000)), state: {} }, did = [], cx = hand();
    const editor = of(Editor, { doc: () => d }); editor.search = (_reveal, side) => { did.push(side.query.value()); }; const side = editor.newSide();
    const typed = []; let bursts = 0;
    for (let b = 0, n = 1 + g.int(4); b < n; b++) {
      bursts++; for (let i = 0, m = 1 + g.int(8); i < m; i++) { typed.push(`${typed.length} ${g.int(99)}`); side.query.type(typed.at(-1), cx); }
      if (large) assert.equal(did.length, bursts - 1, `seed ${seed}: a search while the words are typed`);
      for (const [ms, fn] of cx.timers.splice(0)) { assert.ok(ms > 20 && ms <= 200, `seed ${seed}: ${ms} ms`); fn(cx); }
      assert.equal(did.at(-1), typed.at(-1), `seed ${seed}`);
    }
    assert.equal(did.length, large ? bursts : typed.length, `seed ${seed}`);
  }
});

test("VW7: Go to File is as high with no file as with many, and an empty search says why", async () => {
  const { default: Go } = await mod("go-to-file/main.js"), { default: Search } = await mod("project-search/main.js");
  const high = (el) => { const list = find(el, "gtf-list"), up = (n) => { n = n?.node ?? n; for (const k of n?.kids ?? []) { if ((k?.node ?? k) === list) return n; const u = up(k); if (u) return u; } return null; }; return list.said.h?.[0] ?? up(el).said.h?.[0]; };
  const seen = new Set();
  for (let seed = 1; seed <= 200; seed++) {
    const g = rnd(seed), n = g.pick([0, 0, 1, 2, g.int(60)]), input = W.input(); input.set_value(g.pick(["", "a", "b:12"]));
    const rows = Array.from({ length: n }, (_, i) => ({ path: `d/f${i}`, dir: "d", pieces: [{ text: `f${i}` }] }));
    const go = of(Go, { rows, input, scroll: W.scroll(), handle: { is_focused: () => false }, at: 0, root: "/r", on: null, error: g.int(4) ? null : "no such folder", loading: g.int(4) === 0, ix: g.int(4) ? {} : null, total: n, cut: false });
    seen.add(high(go.render(hand())));
  }
  assert.equal(seen.size, 1, `heights: ${[...seen]}`); assert.ok(Number([...seen][0]) > 0);
  for (const ctx of [null, { auto: true }, { auto: false }]) for (const words of ["", "x"]) for (const running of [false, true]) for (const error of [null, { text: "bad (", pattern: true }, { text: "gone" }]) for (const result of [null, { root: "/r", files: [], o: {}, revision: 1 }]) {
    const query = W.input(); query.set_value(words);
    const said = texts(of(Search, { ctx, placed: true, query, running, error, result, folded: new Set(), foldedRev: 0, fresh: () => false }).list({})), state = JSON.stringify({ ctx, words, running, error, result: Boolean(result) });
    assert.ok(said.length > 3, `nothing is said for ${state}`);
    if (ctx && error) assert.ok(said.includes(error.text), `${said} for ${state}`);
    if (ctx && !error && !running && words && result) assert.match(said, /no .*found/i, state);
    if (ctx && !error && running) assert.match(said, /searching/i, state);
  }
});

test("VW8: the state file of a document daemon that lives is never removed, whatever it answers, and a dead one is started again", async () => {
  const at = path.join(W.app, "data/docview/daemon.json"), alive = { v: 1, port: 4001, token: "t" }, next = { v: 1, port: 4002, token: "u" }, real = globalThis.fetch;
  let serial = 0, again = 0;
  try {
    for (let seed = 1; seed <= 400; seed++) {
      const g = rnd(seed), status = 200 + g.int(400), full = g.int(4) === 0, lives = full || g.int(3) > 0, engine = await mod(`file-editor/docview-engine.js?n=${serial++ % 40}`), asked = [];
      W.shared = { "docview.daemon": alive }; fs.writeFileSync(at, JSON.stringify(alive)); let started = 0;
      W.exec = async (_cmd, args) => { if (args.join(" ").includes("boot.lock")) { started++; fs.writeFileSync(at, JSON.stringify(next)); } return { code: 0, stdout: "/usr/bin/node", stderr: "" }; };
      globalThis.fetch = async (u) => {
        const { port, pathname } = new URL(u); asked.push(`${port}${pathname}`);
        // Herdr's own limit on what one mod does at a time: nothing goes out, though the daemon is well.
        if (full) throw new Error("host task limit reached");
        if (Number(port) === next.port) return { ok: true, status: 200, json: async () => ({ local: "/new" }) };
        if (!lives) { if (pathname === "/health") throw new Error("refused"); return { ok: false, status, json: async () => ({ error: "x" }) }; }
        return pathname === "/health" ? { ok: true, status: 200, json: async () => ({}) } : { ok: status < 300, status, json: async () => (status < 300 ? { local: "/old" } : { error: "x" }) };
      };
      let got = null, error = null; try { got = await engine.localCopy({ path: "/a", on: "box" }, null); } catch (e) { error = e; }
      const say = `seed ${seed}: ${full ? "at the limit" : `${status}, ${lives ? "alive" : "dead"}`}, asked ${asked.join(" ")}, ${got ?? error?.message}`;
      if (lives) { assert.deepEqual(JSON.parse(fs.readFileSync(at, "utf8")), alive, say); assert.equal(started, 0, say); assert.equal(asked.filter((a) => a.endsWith("/fetch")).length, 1, say); if (full) assert.equal(asked.length, 1, say); }
      else if ([502, 503, 504, 401, 403].includes(status)) { again++; assert.equal(got, "/new", say); assert.equal(started, 1, say); }
    }
    assert.ok(again > 0);
  } finally { globalThis.fetch = real; }
});

test("VW9: what is asked about a document goes to the box that sends to an agent, never into a terminal, and only while an agent runs", async () => {
  for (let seed = 1; seed <= 200; seed++) {
    const g = rnd(seed), cell = g.pick(["words", "$(rm x)", "a\nrm -rf b\n", "\u001b[201~", "`id`"]), cx = hand();
    W.terminals = Array.from({ length: g.int(4) }, () => ({ pane: "p", terminal: "x", state: g.pick(["running", "exited"]), program: g.pick([null, { name: "zsh" }, { name: "vim" }, { agent: "claude" }, { agent: "codex" }]) }));
    W.overlays = []; W.ran = []; cx.write_to_clipboard = () => { W.ran.push(["clipboard"]); };
    const agent = W.terminals.some((t) => t.program?.agent && t.state !== "exited"), sheet = { sel: g.int(2) ? { row: 0, col: 0 } : null }, preview = { state: "ready", kind: "sheet", sheet: 0, sheets: [{ name: "One" }], loaded: { 0: { name: "One", widths: [80], rows: [[{ text: cell }]] } } }, file = { path: "/w/a b.xlsx", name: "a b.xlsx", on: g.pick([null, "box"]) };
    const say = `seed ${seed}: ${JSON.stringify(W.terminals)}`;
    const d = { ...file, n: 1, dv: { preview, sheet, busy: null } }; of(Editor, { docs: [d] }).docViewAct(d, "agent", cx); for (let i = 0; i < 5; i++) await null; await new Promise((r) => setImmediate(r));
    assert.deepEqual(W.ran, [], say); assert.equal(W.overlays.length, agent ? 1 : 0, say);
    if (agent) { const ask = W.overlays[0].props.reviewNotes?.ask; assert.ok(ask?.prompt.includes("/w/a b.xlsx") && (!sheet.sel || ask.prompt.includes(cell)), say); }
  }
  W.terminals = null;
});

test("VW10: a daemon that stops answering at any request ends in a message, not in a wait without end", async () => {
  const at = path.join(W.app, "data/docview/daemon.json"), real = globalThis.fetch; let hung = 0;
  try {
    for (let seed = 1; seed <= 60; seed++) {
      const g = rnd(seed), engine = await mod(`file-editor/docview-engine.js?quiet=${seed}`), good = g.int(4), on = g.pick([null, "box"]); let asked = 0, last = null, waits = 0;
      W.shared = {}; fs.writeFileSync(at, JSON.stringify({ v: 1, port: 4001, token: "t" })); W.exec = async () => ({ code: 0, stdout: "/usr/bin/node", stderr: "" });
      globalThis.fetch = (u) => (asked++ < good ? Promise.resolve({ ok: true, status: 200, json: async () => (u.endsWith("/open") ? { state: "ready", kind: "sheet", sheets: [{ name: "One", index: 0 }], sheet: 0, loaded: { 0: { name: "One", widths: [1], rows: [[{ text: "x" }]] } } } : { state: "none" }) }) : new Promise(() => {}));
      // Herdr's clock, gone through at once.
      const sleep = (ms) => { assert.ok(++waits < 5000, `seed ${seed}: it asks for ever`); assert.ok(ms <= 700000, `seed ${seed}: waits ${ms} ms`); return new Promise((r) => setImmediate(r)); };
      const ended = await Promise.race([engine.loadPreview({ path: "/w/a.xlsx", on }, { alive: () => true, fresh: true, sleep, update: (p) => { last = p; } }).then(() => true, () => true), new Promise((r) => setTimeout(() => r(false), 1500))]);
      const say = `seed ${seed}, ${on ?? "here"}, silent after ${good} of ${asked}: ${JSON.stringify(last)?.slice(0, 200)}`;
      assert.ok(ended, say); assert.ok(last?.state === "ready" || last?.state === "error" && last.message, say); hung += last.state === "error";
    }
    assert.ok(hung > 10, `${hung} ended in a message`);
  } finally { globalThis.fetch = real; }
});

test("VW11: in the results of a search a right click is for the row under it, and a click opens that file, as text only at a match", async () => {
  const { default: Search } = await mod("project-search/main.js"), ends = ["js", "md", "pdf", "xlsx", "png", "docx", "csv", "html"];
  for (let seed = 1; seed <= 150; seed++) {
    const g = rnd(seed), files = Array.from({ length: 1 + g.int(6) }, (_, i) => ({ path: `${g.pick(["", "d/", "a b/é/"])}f${i}.${g.pick(ends)}`, matches: Array.from({ length: g.int(4) }, (_, k) => ({ id: `m${i}-${k}`, line: 1 + g.int(900), start: g.int(9), end: 9 + g.int(9), pieces: [] })) }));
    const on = g.pick([null, "box"]), view = of(Search, { ctx: {}, result: { root: "/r", on, files, o: {}, revision: seed }, folded: new Set(files.filter(() => g.int(4) === 0).map((f) => f.path)), foldedRev: seed, fresh: () => false, scroll: W.scroll(), query: W.input(), remember() {}, canReplace: () => false }), list = find(view.list({}), "ps-results-vlist");
    for (const row of [g.pick(view.rows()), g.pick(view.rows())]) {
      W.overlays = []; const cx = hand(), say = `seed ${seed}: ${row.key} of ${row.f.path}`;
      list.on.on_item_secondary_click(row.key, { button: "right", position: { x: g.int(300), y: g.int(300) } }, cx);
      assert.equal(W.overlays.length, 1, say); assert.equal(W.overlays[0].props.menu.path, row.f.path, say);
      W.shared = {}; W.ran = []; view.open(row.f, row.m); const asked = W.shared["herdr.fileOpenQueue"]?.at(-1) ?? W.shared["file-editor.open"];
      assert.ok(asked, `nothing is opened, ${say}`); assert.equal(asked.path, `/r/${row.f.path}`, say); assert.equal(asked.on ?? null, on, say);
      assert.equal(Boolean(asked.forceEditor), Boolean(row.m), `opened as text, ${say}`); assert.equal(asked.select?.line ?? null, row.m?.line ?? null, say);
    }
  }
});

test("VW12: once a document was saved, no answer about the text before it is shown or kept, in whatever order answers come", async () => {
  const at = path.join(W.app, "data/docview/daemon.json"), real = globalThis.fetch, quiet = () => new Promise((r) => setImmediate(r)); let late = 0;
  W.shared = {}; W.exec = async () => ({ code: 0, stdout: "/usr/bin/node", stderr: "" }); fs.writeFileSync(at, JSON.stringify({ v: 1, port: 4001, token: "t" }));
  try {
    for (let seed = 1; seed <= 100; seed++) {
      const g = rnd(seed), engine = await mod("file-editor/docview-engine.js?late"), src = { path: `/w/${seed}.xlsx`, on: g.pick([null, "box"]) }, under = [], did = []; let version = 1;
      globalThis.fetch = (u) => { const ep = new URL(u).pathname, seen = version; if (ep === "/health") return Promise.resolve({ ok: true, status: 200, json: async () => ({}) }); if (ep !== "/open") return Promise.resolve({ ok: true, status: 200, json: async () => ({ state: "none" }) });
        return new Promise((done) => under.push(() => { did.push(`answer ${seen}`); if (seen < version) late++; done({ ok: true, status: 200, json: async () => ({ state: "ready", kind: "sheet", key: `k${seen}`, sheet: 0, sheets: [{ name: "One", index: 0 }], loaded: { 0: { name: "One", widths: [1], rows: [[{ text: `v${seen}` }]] } } }) }); })); };
      const text = (p) => p?.loaded?.[0]?.rows[0][0].text, say = () => `seed ${seed}: ${did.join(", ")}`;
      for (let step = 0; step < 14 || under.length; step++) {
        const what = step >= 14 ? "answer" : g.pick(["load", "load", "save", "answer", "answer"]);
        if (what === "load") { did.push(`load at ${version}`); engine.loadPreview(src, { alive: () => true, fresh: g.int(3) === 0, sleep: () => new Promise(() => {}), update: (p) => { if (p.state === "ready") assert.equal(text(p), `v${version}`, `shown, ${say()}`); else did.push(p.message); } }).catch((e) => did.push(`WRONG ${e.message}`)); }
        else if (what === "save") { version++; did.push(`save ${version}`); engine.invalidatePreviewCache(src.on, src.path); }
        else if (under.length) under.splice(g.int(under.length), 1)[0]();
        for (let i = 0; i < 4; i++) await quiet();
        const kept = engine.cachedDocPreviewSync(src.on, src.path); if (kept) assert.equal(text(kept), `v${version}`, `kept, ${say()}`);
        assert.ok(!did.some((d) => d?.startsWith("WRONG")), say());
      }
    }
    assert.ok(late > 100, `${late} answers came late`);
  } finally { globalThis.fetch = real; }
});

test("VW13: a web host that is only slow, as on a busy computer, is never replaced", async () => {
  const real = globalThis.fetch, at = path.join(W.app, "data/web-viewer"), src = fs.readFileSync(new URL("../overlay/mods/file-editor/webview-bridge.js", import.meta.url), "utf8"); fs.mkdirSync(at, { recursive: true });
  const state = path.join(at, "daemon.json");
  try {
    for (let seed = 1; seed <= 60; seed++) {
      const g = rnd(seed), bridge = await mod(`file-editor/webview-bridge.js?slow=${seed}`), delay = g.int(7900), ran = []; let clock = 0; const due = [];
      // Time that is gone through at once: what is due first comes first.
      const wait = (ms, value) => new Promise((done) => { due.push([clock + ms, () => done(value)]); }), turn = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); due.sort((a, b) => a[0] - b[0]); const next = due.shift(); if (next) { clock = next[0]; next[1](); } };
      const st = { v: g.v, port: 4101, token: "t", pid: process.pid }; st.v = Number(/HOST_VERSION = (\d+)/.exec(src)[1]); W.shared = {}; fs.writeFileSync(state, JSON.stringify(st));
      W.exec = async (cmd, args) => { ran.push([cmd, ...args].join(" ").slice(0, 80)); return { code: 0, stdout: "", stderr: "" }; };
      globalThis.fetch = () => wait(delay, { ok: true, status: 200, json: async () => ({ ok: true }) });
      let got = null; bridge.ensureWebViewDaemon((ms) => wait(ms)).then((s) => { got = s; }, (e) => { got = { error: e.message }; });
      for (let i = 0; i < 40 && !got; i++) await turn();
      const say = `seed ${seed}: answers after ${delay} ms, ${JSON.stringify(got)}, ran ${ran}`;
      assert.equal(got?.port, 4101, say); assert.deepEqual(ran, [], say); assert.ok(fs.existsSync(state), say);
    }
  } finally { globalThis.fetch = real; }
});

test("VW14: the rows of a search are those of its files and what is folded now, and are made once for however many draws", async () => {
  const { default: Search } = await mod("project-search/main.js");
  for (let seed = 1; seed <= 200; seed++) {
    const g = rnd(seed); let walked = 0;
    const results = (n) => ({ root: "/r", revision: n, files: Array.from({ length: g.int(8) }, (_, i) => { const matches = Array.from({ length: 1 + g.int(4) }, (_, k) => ({ id: `${n}-${i}-${k}` })); return { path: `f${i}`, get matches() { walked++; return matches; } }; }) });
    const view = of(Search, { result: results(1), folded: new Set(), foldedRev: 0, _rowsCache: null }), did = [];
    for (let step = 0; step < 15; step++) {
      const what = g.pick(["fold", "search", "draw", "draw"]), files = view.result.files; did.push(what);
      if (what === "search") view.result = results(step + 2);
      if (what === "fold" && files.length) { const f = g.pick(files); view.fold(f, !view.folded.has(f.path)); }
      const say = `seed ${seed}: ${did.join(", ")}`, rows = view.rows().map((r) => r.m?.id ?? r.f.path), from = walked;
      for (let i = 0; i < 3; i++) view.rows();
      assert.equal(walked, from, `walked again, ${say}`);
      assert.deepEqual(rows, view.result.files.flatMap((f) => [f.path, ...(view.folded.has(f.path) ? [] : f.matches.map((m) => m.id))]), say);
    }
  }
});
