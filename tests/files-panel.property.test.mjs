// The Files panel itself, on real folders with the real git, taken through random steps: what it shows is what is on the disk.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { mulberry32 } from "./fuzz-rng.mjs";

const rnd = (seed) => { const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)]; return { r, int, pick, some: (n, f) => Array.from({ length: n }, (_, i) => f(i)) }; };
const posix = { skip: process.platform === "win32" && "POSIX shell" };
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "files-panel-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
fs.mkdirSync(`${tmp}/app`); fs.symlinkSync(fileURLToPath(new URL("../overlay/mods", import.meta.url)), `${tmp}/app/mods`, "junction");

// An element keeps its id, its children, what a list draws and each on_… it was given.
const W = globalThis.__filesPanel = { drawn: 0 };
W.el = (kind) => {
  const node = { kind, id: null, kids: [], on: {}, said: {} }; W.drawn++;
  const self = new Proxy(node, { get(_t, k) {
    if (k === "node") return node;
    if (typeof k === "symbol" || k === "then") return undefined;
    return (...a) => {
      if (k === "id") node.id = a[0];
      else if (k === "child") node.kids.push(a[0]);
      else if (k === "children") node.kids.push(...a[0]);
      else if (k === "when") { if (a[0]) a[1](self); }
      else if (k === "hover") { const under = W.el("style"); a[0](under); node.hover = under.node; }
      else if (k.startsWith("on_")) node.on[k] = a.at(-1);
      else node.said[k] = a;
      return self;
    };
  } });
  return self;
};
// A list draws what is in sight only.
W.list = (id, count, _h, key, draw) => { const el = W.el("list").id(id); el.node.list = { count, key }; el.children(draw({ start: 0, end: Math.min(count, 30) })); return el; };
W.find = (el, id) => { const n = el?.node ?? el; if (n?.id === id) return n; for (const k of n?.kids ?? []) { const hit = W.find(k, id); if (hit) return hit; } return null; };
W.Text = class { static new(o) { return Object.assign(new W.Text(), { text: o?.value ?? "", heard: {} }); } on(e, f) { this.heard[e] = f; } value() { return this.text; } set_value(t) { this.text = t; } type(t) { this.text = t; this.heard.change?.({}, W.cx); } set_selected_range() {} focus() {} release() {} };
const kit = `const W = globalThis.__filesPanel; export class View {}
  export const div = () => W.el("div"), svg = () => W.el("svg"), image = svg, v_flex = div, h_flex = div, v_virtual_list = W.list, PathBuilder = {};
  export const Input = { new: svg }, Textarea = Input, Editor = Input, TextView = { markdown: svg }, Checkbox = Input, Scrollbar = { vertical: (id) => W.el("scrollbar").id(id), horizontal: (id) => W.el("scrollbar").id(id) };
  export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }, ScrollHandle = VirtualListScrollHandle, InputState = W.Text, TextareaState = W.Text, EditorState = W.Text;`;
// The panel warms up a daemon for documents: a real one would outlive these tests.
const herdr = `const W = globalThis.__filesPanel, none = () => [];
  export const exec = (...a) => (String(a[1]).includes("-daemon.mjs") ? Promise.resolve({ code: 0, stdout: "", stderr: "" }) : W.exec(...a)), hc = exec, run = (...a) => W.run(...a), notify = (n) => { W.notes.push(n); }, openOverlay = (o) => { W.overlays.push(o); }, closeOverlay = () => {};
  export const spaces = () => W.spaces, panes = () => W.panes, focused = () => W.focused, machines = () => W.machines, terminals = none, keys = none, agents = none, layout = () => W.layout, settings = () => ({}), props = () => W.props ?? {}, checking = () => false, theme = () => new Proxy({}, { get: (_t, k) => k });
  export const shared = (k) => W.shared[k] ?? null, setShared = (k, v) => { if (W.drawing) W.wrote.push(k); W.shared[k] = v; }, nextCommand = () => W.next(), watchFolder = () => new Promise(() => {}), home = () => W.home, appHome = () => W.app, window = () => W.window;
  export const readTextFile = async () => null, writeTextFile = async () => {}, pickFiles = async () => W.picked;`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : next(spec, ctx)) });
const kept = new Map();
globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v); }, removeItem: (k) => { kept.delete(k); } };
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
let busy = 0;
// A pause of Herdr's own is cut short, but for the ones that are there to give up.
const cx = W.cx = {
  drawn: 0, notify() { cx.drawn++; }, stop_propagation() {}, focus_handle: () => { let on = false; return { focus() { on = true; }, is_focused: () => on }; },
  sleep: (ms) => new Promise((done) => { const t = setTimeout(done, ms >= 1000 ? ms : Math.min(ms, 1)); if (ms >= 1000) t.unref(); }),
  timer: { every: (_ms, f) => { W.ticks.push(f); return { cancel() {} }; }, after: (_ms, f) => { setTimeout(() => f(cx), 0); } },
  spawn: (f) => { busy++; Promise.resolve().then(() => f(cx)).catch((e) => { W.failed.push(e); }).finally(() => { busy--; }); return { is_done: () => false, cancel() {} }; },
};
const settle = async () => { for (let quiet = 0, last = -1; quiet < 4; await sleep(2)) { quiet = W.running === 0 && busy === last ? quiet + 1 : 0; last = busy; } };
function world(folder, more = {}) {
  kept.clear(); W.ticks = []; W.failed = []; W.notes = []; W.overlays = []; W.ran = []; W.asked = []; W.wrote = []; W.waiting = []; W.running = 0;
  Object.assign(W, { app: `${tmp}/app`, home: `${tmp}/home`, shared: {}, props: {}, machines: [], layout: { children: [{ id: "wide-files-panel", hidden: true }] }, window: { active: true, visible: true, platform: "macos" }, panes: [{ pane: "p1", tab: "t1", terminal: "x", cwd: folder }], focused: { space: "s1", tab: "t1", pane: "p1", cwd: folder },
    spaces: [{ id: "s1", active: true, folder, machine: null, tabs: [{ id: "t1", name: "zsh", active: true }] }], next: () => new Promise((done) => { W.waiting.push(done); }), run: (...a) => { W.ran.push(a); },
    exec: (cmd, args, o = {}) => { W.asked.push([cmd, args, o]); W.running++; return new Promise((done) => { execFile(cmd, args, { cwd: o.cwd, encoding: "utf8", maxBuffer: 1 << 26 }, (e, stdout, stderr) => { W.running--; done({ code: e ? (typeof e.code === "number" ? e.code : 127) : 0, stdout, stderr }); }); }); }, ...more });
}
const { default: Files } = await import("../overlay/mods/file-explorer/main.js");
const ops = await import("../overlay/mods/file-explorer/ops.js");
const { default: Naming } = await import("../overlay/mods/file-explorer/naming.js");
const { default: Menu } = await import("../overlay/mods/file-explorer/menu.js");
function start() { const f = new Files(); f.init({}, cx); return f; }
const draw = (f) => { W.drawing = true; try { return f.render(cx); } finally { W.drawing = false; } };
const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });

const NAME = ["a", "b c", "中文", "it's", "x.y", "p\\q", "-n", "$(id)", "z\"", "#1", "é"];
const label = (seed, did) => `seed ${seed}: ${did.join("; ")}`;

test("FPN1: after any renames, moves, new and removed files the tree, its marks and the stars are those of the disk", posix, async () => {
  for (let seed = 1; seed <= 3; seed++) {
    const g = rnd(seed), root = `${tmp}/tree ${seed}`, did = [];
    const folders = ["", ...new Set(g.some(5, (i) => `${g.pick(["", "d1/", "d\\2/"])}${g.pick(NAME)}${i}`))];
    for (const d of folders) for (const n of g.some(2, (i) => `${g.pick(NAME)}${i}.md`)) { fs.mkdirSync(path.join(root, d), { recursive: true }); fs.writeFileSync(path.join(root, d, n), "x"); }
    git(root, "init", "-q"); git(root, "add", "-A"); git(root, "commit", "-qm", "one");
    world(root, { exec: ((real) => (cmd, args, o) => (cmd === "/usr/bin/trash" ? (fs.renameSync(args[1], `${tmp}/trash-${W.asked.length}-${seed}`), Promise.resolve({ code: 0, stdout: `# Moved "${args[1]}" to "/T/x"\n`, stderr: "" })) : real(cmd, args, o)))((...a) => W.real(...a)) });
    W.real = (cmd, args, o = {}) => { W.running++; return new Promise((done) => { execFile(cmd, args, { cwd: o.cwd, encoding: "utf8" }, (e, stdout, stderr) => { W.running--; done({ code: e ? e.code : 0, stdout, stderr }); }); }); };
    const f = start(); draw(f); await settle();
    const disk = () => { const out = []; const walk = (d) => { const here = fs.readdirSync(path.join(root, d), { withFileTypes: true }).filter((e) => e.name !== ".git"); for (const e of here) { const p = d ? `${d}/${e.name}` : e.name; out.push(p); if (e.isDirectory() && f.folders.has(p)) walk(p); } }; walk(""); return out.sort(); };
    const files = () => execFileSync("find", [".", "-name", ".git", "-prune", "-o", "-type", "f", "-print0"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean).map((p) => p.slice(2));
    for (const p of files()) if (g.int(2)) f.toggleDocFav(p);
    for (let step = 0; step < 6; step++) {
      const all = files(), from = g.pick(all), dirs = [...new Set(["", ...all.map((p) => path.posix.dirname(p)).filter((d) => d !== ".")])], stars = [...f.docFavList()], name = `${g.pick(NAME)}-${step}.md`;
      await g.pick([
        () => { // The rename dialog, as its own copy of the mod.
          W.props = { naming: { root, on: null, path: from } }; const n = new Naming(); n.init(cx); const was = n.text; n.input.type(name); n.submit(); W.props = {};
          did.push(`rename ${from} to ${name}`); assert.equal(was, path.posix.basename(from), label(seed, did));
        },
        () => { const to = ops.join(g.pick(dirs), name); did.push(`move ${from} to ${to}`); ops.request({ op: "move", root, on: null, from, to }); },
        () => { const to = ops.join(g.pick(dirs), g.pick(["new", name])); did.push(`make ${to}`); ops.request({ op: "make", root, on: null, to, dir: g.int(2) === 0 }); },
        () => { did.push(`trash ${from}`); if (all.length > 3) ops.request({ op: "trash", root, on: null, from }); },
        () => { did.push(`open or close a folder`); const d = g.pick(f.tree.filter((p) => f.entry(p)?.dir)); if (d) f.toggle(d, cx); },
        () => { did.push(`star ${from}`); f.toggleDocFav(from); },
        // Taken by another program first: it fails, and nothing may look as if it had not.
        () => { const to = g.pick(all); did.push(`move ${from} to ${to}, which is taken`); if (to !== from) ops.request({ op: "move", root, on: null, from, to }); },
      ])();
      draw(f); await settle(); draw(f); await settle(); draw(f);
      assert.equal(ops.waiting(), false, `taken, ${label(seed, did)}`);
      assert.deepEqual([...f.tree].sort(), disk(), label(seed, did));
      const now = files(), moved = all.filter((p) => !now.includes(p))[0], made = now.filter((p) => !all.includes(p))[0];
      const want = did.at(-1).startsWith("star") ? f.docFavList() : stars.map((p) => (p === moved ? made : p)).filter(Boolean);
      assert.deepEqual(f.docFavList(), want, `the stars, ${label(seed, did)}`);
      assert.deepEqual(W.failed, [], label(seed, did));
      const marks = Object.fromEntries(git(root, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all").split("\0").filter(Boolean).map((l) => [`${root}/${l.slice(3)}`, l.startsWith("??") ? "A" : l.slice(0, 2).includes("D") ? "D" : "M"]));
      assert.deepEqual(Object.fromEntries(Object.entries(f.git.marks).map(([p, m]) => [p, m.mark])), marks, `the marks, ${label(seed, did)}`);
    }
    f.close();
  }
});

// Presses a key or a button that was drawn.
const press = (f, key, modifiers = {}) => { const e = { key, modifiers }; W.find(draw(f), "files").on.on_key_down(e, cx); };
const click = (f, id) => { const el = W.find(draw(f), id); el?.on.on_click({}, cx); return Boolean(el); };
const listed = (f) => W.find(draw(f), "files-docs-list");

test("FPN2: in Docs any mix of categories, words, stars, opened files and keys lists the documents of that choice as they are now", posix, async () => {
  const CATS = { md: ["md", "mdx"], html: ["html", "htm"], sheet: ["csv", "xlsx"], pdf: ["pdf"], image: ["png", "svg"], office: ["docx", "rtf"] }, all = Object.values(CATS).flat();
  for (let seed = 1; seed <= 4; seed++) {
    const g = rnd(seed), root = `${tmp}/docs ${seed}`, did = []; fs.mkdirSync(`${root}/sub`, { recursive: true });
    const names = g.some(24, (i) => `${g.pick(["", "sub/"])}${g.pick(["note", "plan", "b c", "中文"])}${i}.${g.pick(all)}`);
    names.forEach((n, i) => { fs.writeFileSync(`${root}/${n}`, "x"); fs.utimesSync(`${root}/${n}`, 1e9 + i * 60, 1e9 + i * 60); });
    world(root); const f = start(); draw(f); await settle();
    assert.ok(click(f, "files-mode-docs")); await settle();
    for (let i = 0; i < 100 && !f.doc.index.items.length; i++) await sleep(20);
    let cat = "all", word = "", stars = [], opened = [];
    // The first of the ones opened comes first; with none, the newest files stand in.
    const want = () => {
      const has = names.filter((n) => n.toLowerCase().includes(word));
      if (cat === "fav") return stars.filter((n) => has.includes(n));
      if (cat === "recent") return opened.length ? opened.filter((n) => has.includes(n)) : has;
      return cat === "all" ? has : has.filter((n) => CATS[cat].includes(n.split(".").pop()));
    };
    for (let step = 0; step < 40; step++) {
      const n = g.pick(names), before = cx.drawn, plan = f.doc.index.items.length && f.getDocView().plan;
      const what = g.pick([
        () => { const c = g.pick(["all", "fav", "recent", ...Object.keys(CATS)]); if (!click(f, `docs-cat-${c}`)) return "no such button"; const same = c === cat; cat = c; if (same) assert.equal(cx.drawn, before, `drawn again for nothing, seed ${seed}`); return `category ${c}`; },
        () => { const c = cat; click(f, "docs-cat-all"); click(f, `docs-cat-${c}`); assert.equal(f.getDocView().plan, plan, `there and back made the list anew, seed ${seed}, ${c}`); return "there and back"; },
        () => { word = g.pick(["note", "pl", "sub/", "nothing", ".md", ""]); f.doc.input.type(word); return `type "${word}"`; },
        () => { ops.request({ op: "fav", root, on: null, path: n }); stars = stars.includes(n) ? stars.filter((x) => x !== n) : [n, ...stars]; return `star ${n}`; },
        () => { f.open(n); opened = [n, ...opened.filter((x) => x !== n)]; return `open ${n}`; },
        // Esc empties the field first, and only then leaves the panel.
        () => { W.ran = []; press(f, "escape"); assert.equal(W.ran.length > 0, word === "", `Esc leaves, seed ${seed}: ${did.join("; ")}, "${word}"`); word = ""; assert.equal(f.doc.input.value(), "", `seed ${seed}`); return "Esc"; },
        () => { click(f, `docs-sort-${g.pick(["name", "size", "mtime"])}`); return "sort"; },
      ])();
      did.push(what); draw(f); await settle();
      const el = listed(f), codes = f.getDocView().plan.codes, got = [...codes].filter((c) => c >= 0).map((c) => f.doc.index.items[c][0]), w = want();
      assert.deepEqual([...got].sort(), [...w].sort(), `${cat} "${word}", ${label(seed, did)}`);
      assert.equal(Boolean(el), w.length > 0, `the list, ${label(seed, did)}`);
      if (!w.length) { const said = []; const walk = (k) => { if (typeof k === "string") said.push(k); for (const x of k?.node?.kids ?? []) walk(x); }; walk(W.find(draw(f), "files-docs").kids.at(-1)); walk(W.find(draw(f), "files-docs").kids.at(-2)); assert.ok(said.some((x) => x.length > 3), `an empty list says why, ${label(seed, did)}`); }
    }
    f.close();
  }
});

test("FPN12: the lists of documents looked at last are kept, whichever they are, so going back to one makes nothing anew", posix, async () => {
  const root = `${tmp}/looked`; fs.mkdirSync(root); for (const n of ["a.md", "b.html", "c.csv", "d.pdf", "e.png", "f.docx"]) fs.writeFileSync(`${root}/${n}`, "x");
  world(root); const f = start(); draw(f); await settle(); click(f, "files-mode-docs"); await settle();
  for (let i = 0; i < 100 && !f.doc.index.items.length; i++) await sleep(20);
  for (let seed = 1; seed <= 20; seed++) {
    const g = rnd(seed), seen = new Map(), did = [], cats = ["all", "md", "html", "sheet", "pdf", "image", "office"], words = ["", "a", "b"]; let back = 0;
    const look = (key) => {
      did.push(key); const { plan } = f.getDocView(), before = [...seen.keys()].reverse().indexOf(key);
      if (before >= 0 && before < 10) { back++; assert.equal(plan, seen.get(key), `seed ${seed}: ${key}, ${before} lists ago, is made anew, after ${did.join(" ")}`); }
      seen.delete(key); seen.set(key, plan);
    };
    for (let step = 0; step < 60; step++) {
      // Now and then one of those before, so that the order of use is not that of the first look.
      const [cat, word] = seen.size && g.int(2) ? g.pick([...seen.keys()]).split("/") : [g.pick(cats), g.pick(words)];
      f.doc.input.type(word); look(`${f.doc.cat}/${word}`); click(f, `docs-cat-${cat}`); look(`${cat}/${word}`);
    }
    assert.ok(back > 10, `seed ${seed}: ${back} times back`);
  }
  f.close();
});

test("FPN3: from Search the panel shows the view asked for in its first draw, on its own ground, and a draw writes nothing for others", posix, async () => {
  const root = `${tmp}/modes`; fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(`${root}/a.md`, "x");
  for (let seed = 1; seed <= 30; seed++) {
    const g = rnd(seed); world(root); W.props = { bare: g.int(2) === 0 }; const f = start(); draw(f); await settle();
    for (let step = 0; step < 6; step++) {
      const mode = g.pick(["docs", "tree"]), asks = 1 + g.int(4);
      W.shared["file-explorer.switchMode"] = { mode, at: Date.now() + step + 1 };
      if (g.int(2)) ops.request({ op: "fav", root, on: null, path: "a.md" });
      const tasks = busy; W.wrote = [];
      for (let i = 0; i < asks; i++) {
        const top = W.find(draw(f), "files");
        assert.deepEqual([Boolean(W.find(top, "files-docs")), Boolean(W.find(top, "files-tree"))], [mode === "docs", mode === "tree"], `seed ${seed}, step ${step}, draw ${i}: ${mode}`);
        assert.deepEqual(top.said.bg, ["background"], `seed ${seed}: its ground, bare ${W.props.bare}`);
      }
      assert.deepEqual(W.wrote, [], `seed ${seed}: written while drawing`);
      assert.ok(busy - tasks <= 2, `seed ${seed}: ${asks} draws began ${busy - tasks} tasks`);
      await settle(); assert.equal(ops.waiting(), false, `seed ${seed}`); assert.deepEqual(W.failed, [], `seed ${seed}`);
    }
    f.close();
  }
});

test("FPN4: a command that fails ends no loop, a hidden window asks for nothing, and a closed panel leaves no clock", posix, async () => {
  const root = `${tmp}/loops`; fs.mkdirSync(root, { recursive: true });
  for (let seed = 1; seed <= 20; seed++) {
    const g = rnd(seed); let clocks = 0; const every = cx.timer.every;
    cx.timer.every = (_ms, fn) => { clocks++; W.ticks.push(fn); return { cancel() { clocks--; } }; };
    world(root); const f = start(); cx.timer.every = every; draw(f); await settle();
    const done = [];
    for (const c of ["undo", "reveal", "focus"]) { const old = c === "focus" ? null : f[c].bind(f); if (old) f[c] = () => { done.push(c); if (g.int(2)) throw new Error("no"); }; }
    f.handle = { focus() { done.push("focus"); if (g.int(2)) throw new Error("no"); }, is_focused: () => false };
    const sent = g.some(8, () => g.pick(["undo", "focus", "reveal"]));
    for (const c of sent) { for (let i = 0; i < 50 && !W.waiting.length; i++) await sleep(1); assert.ok(W.waiting.length, `seed ${seed}: nobody listens after ${done.join(" ")}`); W.waiting.shift()(c); await sleep(1); }
    assert.deepEqual(done, sent, `seed ${seed}`);
    f.context.catchUp = true; W.window.visible = false; W.asked = []; for (let i = 0; i < 5; i++) for (const t of W.ticks) t(cx); await settle();
    assert.equal(W.asked.length, 0, `seed ${seed}: asked while hidden: ${JSON.stringify(W.asked[0])}`);
    W.window.visible = true; f.context.catchUp = true; f.context.at = 0; for (const t of W.ticks) t(cx); await settle();
    f.close(); assert.equal(clocks, 0, `seed ${seed}: clocks left`);
  }
});

test("FPN5: the row chosen in a menu stays the row chosen while the programs of this computer come in, and the arrows go round for ever", posix, async () => {
  const { default: SearchMenu } = await import("../overlay/mods/project-search/menu.js");
  for (const [name, M, menu] of [["Files", Menu, (g) => ({ root: "/w/p", on: null, path: `a.${g.pick(["md", "csv", "html", "ts"])}`, dir: false, project: "/w", tab: "t1", isDoc: true, diff: g.int(2) ? { path: "a" } : null })], ["Search", SearchMenu, (g) => ({ root: "/w/p", on: null, path: "a.ts", id: g.pick([null, "1"]), line: 1, text: "x", replace: g.int(2) === 0 })]]) for (let seed = 1; seed <= 25; seed++) {
    const g = rnd(seed), slow = [];
    world("/w", { exec: () => new Promise((done) => { slow.push(() => done({ code: 0, stdout: "/Applications/X.app", stderr: "" })); }), next: () => new Promise(() => {}) });
    const p = W.props = { menu: menu(g), overlay: "o1" }, m = new M(); m.init(cx);
    const chosen = () => { const out = []; const walk = (k) => { const n = k?.node ?? k; if (/^mi-/.test(n?.id ?? "") && n.said.bg?.[0] === "selected") out.push(n.kids.at(-1).node.kids[0]); for (const x of n?.kids ?? []) walk(x); }; walk(m.render(cx)); return out; };
    const key = (k) => W.find(m.render(cx), "menu").on.on_key_down({ key: k, modifiers: {} }, cx);
    for (let i = g.int(9); i > 0; i--) key(g.pick(["down", "down", "up"]));
    const was = chosen(); assert.equal(was.length, 1, `${name}, seed ${seed}`);
    for (let i = 0; i < 40 && (busy || slow.length); i++) { for (const go of slow.splice(0)) go(); await sleep(1); assert.deepEqual(chosen(), was, `${name}, seed ${seed}, after ${i + 1} answers`); }
    m.close?.(); W.props = {}; void p;
  }
});

test("FPN6: files opened in any quick order make one Files tab for each Space, and each file asked for gets there", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const g = rnd(seed), made = {}, asked = [], did = [];
    world("/w"); W.spaces = ["s1", "s2"].map((id) => ({ id, active: id === "s1", folder: "/w", machine: null, tabs: [{ id: `${id}-t`, name: "zsh", terminals: ["x"] }] }));
    // A tab of that name that holds a terminal, or a file of the same name, is not the Files tab.
    if (g.int(2)) W.spaces[0].tabs.push({ id: "x1", name: g.pick(["Files", "a.md"]), terminals: ["y"] });
    let late = []; W.panes = [];
    W.run = (name, a) => { if (name === "tab.new") { made[a.space] = (made[a.space] ?? 0) + 1; late.push(a.space); } };
    for (let i = 0; i < 8; i++) {
      const sp = W.spaces[g.int(2)]; for (const s of W.spaces) s.active = s === sp;
      const path = `/w/${g.pick(["one", "two", "three"])}/${g.pick(["a.md", "b.ts", "c.pdf", "d.csv"])}`; did.push(`${sp.id} ${path}`);
      ops.openWorkspaceFile({ path, on: null }); asked.push(`${sp.id} ${path}`);
      const q = W.shared["herdr.fileOpenQueue"] ?? [], o = W.shared["file-editor.open"];
      assert.ok(q.some((x) => x.space === sp.id && x.path === path) || (o?.path === path && o.space === sp.id), `seed ${seed}: ${did.join("; ")}`);
      // Herdr makes the tab a while after it was asked to.
      if (g.int(2)) { for (const id of late) { const s = W.spaces.find((x) => x.id === id); s.tabs.push({ id: `${id}-f`, name: "Files", terminals: [] }); W.panes.push({ pane: `${id}-p`, tab: `${id}-f`, mod: "file-editor" }); } late = []; }
    }
    for (const [sp, n] of Object.entries(made)) assert.equal(n, 1, `seed ${seed}: ${n} tabs in ${sp}: ${did.join("; ")}`);
  }
});

test("FPN7: a tree of thousands of entries is walked once for each change, and a draw makes only what is in sight", posix, async () => {
  for (let seed = 1; seed <= 6; seed++) {
    const g = rnd(seed), root = `${tmp}/big`; fs.mkdirSync(root, { recursive: true }); world(root); const f = start(); draw(f); await settle();
    const list = g.some(3000 + g.int(1500), (i) => ({ name: `${g.pick(NAME)}${i}.ts`, dir: false })); let read = 0;
    f.entries.set("", new Proxy(list, { get(t, k) { if (typeof k === "string" && /^\d+$/.test(k)) read++; return Reflect.get(t, k); } })); f.treeRev++;
    draw(f); const once = read, small = (() => { W.drawn = 0; draw(f); return W.drawn; })();
    assert.ok(once >= list.length && once <= list.length * 3, `seed ${seed}: ${once} reads`);
    for (let i = 0; i < 10; i++) draw(f);
    assert.ok(read - once < list.length, `seed ${seed}: read again ${read - once} times without a change`);
    assert.ok(small < 1500, `seed ${seed}: ${small} elements for ${list.length} entries`);
    assert.equal(W.find(draw(f), "files-tree-vlist").list.count, list.length, `seed ${seed}`); f.close();
  }
});

test("FPN8: a name is one step of its path, whatever letters it has; only in a path of Windows does a backslash part folders", async () => {
  const search = await import("../overlay/mods/project-search/ops.js");
  for (let seed = 1; seed <= 400; seed++) {
    const g = rnd(seed), name = () => g.some(1 + g.int(4), () => g.pick([...NAME, "\\", ":", "~", ".", " "])).join("") || "x";
    const top = g.pick(["", "/w", "~", "/"]), steps = g.some(1 + g.int(4), name), rel = steps.slice(0, -1).join("/"), last = steps.at(-1);
    // A name under the folder shown can look like a drive only on Windows.
    if (!top && /^[a-z]:|^\\\\/i.test(steps[0])) continue;
    const dir = !top ? rel : top === "/" ? `/${rel}` : rel ? `${top}/${rel}` : top, path = dir === "/" ? `/${last}` : ops.join(dir, last);
    for (const [who, o] of [["Files", ops], ["Search", search]]) assert.deepEqual([o.base(path), o.parent(path)], [last, dir], `${who}, seed ${seed}: ${JSON.stringify(path)}`);
    assert.deepEqual([ops.within(path, dir || last), ops.within(`${path}x`, path), ops.within(`${path}\\x`, path)], [true, false, false], `seed ${seed}: ${JSON.stringify(path)}`);
    const win = ["C:", ...g.some(1 + g.int(3), () => g.pick(["Users", "b c", "中文", "x.y"]))], sep = g.pick(["\\", "/"]);
    assert.deepEqual([ops.base(win.join(sep)), ops.parent(win.join(sep))], [win.at(-1), win.length === 2 ? "C:/" : win.slice(0, -1).join("/")], `seed ${seed}: ${win.join(sep)}`);
  }
});

test("FPN9: what the panel says of each thing it did or could not do is that thing, whatever the file is called", async () => {
  const VERB = { download: /download/i, "open-local": /open it locally/, upload: /upload/i, clip: /clipboard/, trash: /Trash/, copy: /duplicate/, make: /create the (file|folder)/, restore: /put it back/, rename: /rename/, move: /move/, add: /copy/i };
  for (let seed = 1; seed <= 150; seed++) {
    const g = rnd(seed), name = `${g.pick(NAME)}${seed}`, what = g.pick(Object.keys(VERB)), fails = g.int(2) === 0, on = ["download", "open-local", "upload"].includes(what) ? "box" : null;
    world("/w", { exec: async () => (fails ? { code: g.pick([1, 5, 127]), stdout: "", stderr: `no luck ${seed}` } : { code: 0, stdout: what === "clip" ? "true" : what === "restore" ? "" : `/x/${name}`, stderr: "" }) });
    W.home = "/home/me"; const f = start(); f.root = "/w"; f.on = on; f.refresh = () => {}; W.notes = [];
    const base = { root: "/w", on }, r = { rename: { op: "move", from: name, to: `${name}2` }, move: { op: "move", from: name, to: `d/${name}` }, make: { op: "make", to: name, dir: g.int(2) === 0 }, restore: { op: "restore", trashed: "/T/x", to: name, undo: true }, upload: { op: "add", to: "", sources: [`/s/${name}`] }, add: { op: "add", to: "", sources: [`/s/${name}`] } }[what] ?? { op: what, from: name };
    f.act({ ...base, ...r }, cx); await sleep(0); for (let i = 0; i < 20 && !W.notes.length; i++) await sleep(1);
    const said = W.notes.map((n) => `${n.title}: ${n.body}`).join(" | ");
    if (fails) { assert.match(W.notes[0]?.title ?? "", VERB[what], `seed ${seed}, ${what}: ${said}`); if (what !== "download") assert.match(said, /no luck/, `seed ${seed}, ${what}: ${said}`); for (const [other, verb] of Object.entries(VERB)) if (!["move", "rename", "add", "copy", "clip", "trash"].includes(other) && other !== what) assert.doesNotMatch(W.notes[0].title, verb, `seed ${seed}, ${what}: ${said}`); }
    else if (what === "upload" || what === "add") assert.match(said, what === "upload" ? /^Uploaded/ : /^Copied/, `seed ${seed}: ${said}`);
    else assert.doesNotMatch(said, /Couldn't/, `seed ${seed}, ${what}: ${said}`);
    f.close();
  }
});

test("FPN10: whatever is made, renamed, moved, copied, thrown away and put back, on Windows without a shell too, lands under its name and loses no file", { skip: process.platform === "win32" && "runs both ways of a Mac" }, async () => {
  let done = 0, recased = 0;
  for (let seed = 1; seed <= 6; seed++) {
    const g = rnd(seed), platform = seed % 4 ? "windows" : "linux", root = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "ops-"))), house = `${root}-home`, did = []; let serial = 0;
    fs.mkdirSync(`${root}/Dir/in`, { recursive: true }); fs.mkdirSync(house);
    const files = (dir, at = "") => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [[`${at}${e.name}/`, ""], ...files(`${dir}/${e.name}`, `${at}${e.name}/`)] : [[`${at}${e.name}`, fs.readFileSync(`${dir}/${e.name}`, "utf8")]])).sort();
    const real = (list) => list.map((f) => f[1]).filter(Boolean).sort(), there = (p) => { try { fs.lstatSync(`${root}/${p}`); return true; } catch { return false; } }, dirs = () => ["", ...files(root).filter((f) => f[0].endsWith("/")).map((f) => f[0].slice(0, -1))];
    const name = () => `${g.pick(["a", "b c", "中文", "it's", "x.y.txt", "Read Me.md", "$(id)", "é"])}${g.pick(["", "1"])}`, under = (d, n) => (d ? `${d}/${n}` : n);
    const run = (r) => { const cmds = []; W.window = { platform, visible: true, active: true }; W.app = path.resolve("overlay"); W.home = house;
      W.exec = (cmd, args, o = {}) => { cmds.push(cmd); if (platform === "windows" && !args[0]?.endsWith?.(".mjs")) return Promise.resolve({ code: 0, stdout: process.execPath, stderr: "" }); return new Promise((ok) => execFile(cmd, args, { cwd: o.cwd, encoding: "utf8" }, (e, stdout, stderr) => ok({ code: e ? (typeof e.code === "number" ? e.code : 127) : 0, stdout, stderr }))); };
      const p = ops.perform({ root, on: null, ...r }); return { p, cmds }; };
    const trashed = [];
    for (let step = 0; step < 9; step++) {
      const before = files(root), old = before.length ? g.pick(before)[0].replace(/\/$/, "") : "none", own = old.split("/").pop(), dir = old.split("/").slice(0, -1).join("/");
      const flip = [...own].map((c) => (g.int(2) ? c.toUpperCase() : c.toLowerCase())).join(""), what = g.pick(["make", "make", "move", "recase", "copy", ...(platform === "windows" ? ["trash", "restore"] : [])]);
      const r = what === "make" ? { op: "make", to: under(g.pick(dirs()), name()), dir: g.int(4) === 0 } : what === "move" ? { op: "move", from: old, to: under(g.pick(dirs().filter((d) => d !== old && !d.startsWith(`${old}/`))), g.pick([name(), own])) }
        : what === "recase" ? { op: "move", from: old, to: under(dir, flip) } : what === "copy" ? { op: "copy", from: old, dir: fs.statSync(`${root}/${old}`).isDirectory() } : what === "trash" ? { op: "trash", from: old } : trashed.length ? { op: "restore", ...trashed.pop(), undo: true } : null;
      if (!r || r.from === r.to) continue;
      // Another spelling of a name is the same file where the disk says so.
      const same = what === "recase" && there(r.to) && fs.lstatSync(`${root}/${r.to}`).ino === fs.lstatSync(`${root}/${r.from}`).ino, free = !r.to || same || !there(r.to);
      const { p, cmds } = await run(r), got = await p, now = files(root); did.push(`${r.op} ${r.from ?? r.trashed ?? ""} → ${r.to ?? ""}: ${got.error ?? "done"}`); const say = `seed ${seed}, ${platform}: ${did.join("; ")}`;
      if (platform === "windows") assert.ok(!cmds.some((c) => /(^|\/)(sh|bash|zsh)$/.test(c)), `${say}: ran ${cmds}`);
      if (free) assert.equal(got.error, undefined, say); else assert.ok(got.error, `it was taken, ${say}`);
      if (got.error) { assert.deepEqual(now, before, say); if (r.op === "restore") trashed.push(r); continue; }
      done++; recased += same;
      if (r.to) assert.ok(now.some((f) => f[0].replace(/\/$/, "") === r.to), `it is not under its name, ${say}`);
      if (r.op === "make" && !r.dir) fs.writeFileSync(`${root}/${r.to}`, `text ${++serial}`);
      if (r.op === "trash") { assert.ok(got.trashed.startsWith(`${house}/`) && fs.existsSync(got.trashed), say); trashed.push({ trashed: got.trashed, to: r.from }); assert.deepEqual(real(now).concat(real(fs.statSync(got.trashed).isDirectory() ? files(got.trashed) : [["", fs.readFileSync(got.trashed, "utf8")]])).sort(), real(before), say); }
      else if (r.op === "move") assert.deepEqual(real(now), real(before), say);
      else if (r.op === "copy") { assert.ok(before.every((b) => now.some((n) => n[0] === b[0] && n[1] === b[1])), say); assert.ok(now.length > before.length, say); }
    }
  }
  assert.ok(done > 20 && (recased > 0 || process.platform !== "darwin"), `${done} done, ${recased} in other letters`);
});

test("FPN11: a file that only another program opens is brought here first when it is on a machine, and any other opens in Files with its machine", async () => {
  for (let seed = 1; seed <= 200; seed++) {
    const g = rnd(seed), on = g.pick([null, "box", "box"]), end = g.pick(["zip", "mp4", "dmg", "ts", "md", "pdf", "xlsx", "psd", "png"]), alone = ["zip", "mp4", "dmg", "psd"].includes(end), name = `${g.pick(["", "d/"])}${g.pick(["a", "b c", "中文", "it's", "-n"])}${seed}.${end}`;
    const ran = []; world("/w", { exec: async (cmd, args, o = {}) => { ran.push({ cmd, args: args.map(String), on: o.on ?? null }); return { code: 0, stdout: "", stderr: "" }; } });
    const f = start(); f.root = "/w"; f.on = on; f.refresh = () => {}; ran.length = 0; W.shared = {};
    f.open(name); const before = ran.length; for (let i = 0; i < 6; i++) await sleep(0);
    const say = `seed ${seed}, ${on ?? "here"}, ${name}: ${JSON.stringify(ran)}`, opened = ran.filter((r) => r.cmd === "open" || r.args[0] === "open"), last = opened.at(-1)?.args.at(-1), asked = W.shared["herdr.fileOpenQueue"]?.at(-1) ?? W.shared["file-editor.open"];
    if (!alone) { assert.equal(before, 0, `it waits for a program, ${say}`); assert.equal(opened.length, 0, say); assert.deepEqual([asked?.path, asked?.on ?? null], [`/w/${name}`, on], say); }
    else { assert.ok(!asked, say); assert.equal(opened.length, 1, say); assert.equal(opened[0].on, null, say);
      if (on) { assert.ok(last.startsWith(W.app) && last.endsWith(`.${end}`), say); assert.ok(ran.slice(0, ran.indexOf(opened[0])).some((r) => r.args.includes(`/w/${name}`) && r.args.includes(last) && r.args.includes("box")), `it was not brought here, ${say}`); }
      else assert.equal(last, `/w/${name}`, say); }
    f.close();
  }
});

test("FPN13: however often the panel warms the documents up, it does so once at a time, and again once that is over", async () => {
  const real = globalThis.fetch;
  world("/w"); const f = start(), at = `${W.app}/data/docview`; fs.mkdirSync(at, { recursive: true });
  // The panel warms up by itself as well: that is over first.
  draw(f); await settle(); for (let i = 0; f._prewarmBusy && i < 500; i++) await sleep(10);
  fs.writeFileSync(`${at}/daemon.json`, JSON.stringify({ v: 1, port: 4001, token: "t" }));
  try {
    for (let seed = 1; seed <= 100; seed++) {
      const g = rnd(seed), waiting = [];
      let sent = 0, calls = 0, over = true;
      globalThis.fetch = (u) => new Promise((ok) => { sent += String(u).endsWith("/prewarm"); waiting.push(Object.assign(() => ok(g.int(5) || String(u).endsWith("/health") ? { ok: true, status: 200, json: async () => ({}) } : { ok: false, status: 500, json: async () => ({}) }), { url: u })); });
      for (let step = 0; step < 12; step++) {
        if (g.int(2)) { const was = over; over = false; calls += was; f.prewarmDocview({ ...cx, sleep: () => new Promise(() => {}), spawn: () => {} }, "/w", [["a.pdf", 2, 0, 9]], null).then(() => { if (was) over = true; }); }
        else waiting.shift()?.();
        await sleep(0); assert.ok(waiting.length <= 1, `seed ${seed}, step ${step}: ${waiting.map((w) => w.url)} at once`);
      }
      for (let i = 0; !over && i < 500; i++) { waiting.shift()?.(); await sleep(1); }
      assert.equal(sent, calls, `seed ${seed}: sent for each time that began`);
    }
  } finally { globalThis.fetch = real; f.close(); }
});

test("FPN14: whatever ripgrep does, or if it never ends, Docs lists every document of the folder", posix, async () => {
  // ripgrep is played, and so is the time: one that never ends uses up what it was given, and the panel ends an indexer that is over its own time.
  const play = `${tmp}/play-rg.mjs`; fs.writeFileSync(play, `import cp from "node:child_process"; import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    const real = cp.spawnSync, { RG, GIVEN, LIST } = process.env, some = (n) => Buffer.from(LIST.split("|").slice(0, n).join("\\0"));
    cp.spawnSync = (cmd, args, o = {}) => {
      if (!/rg(\\.exe)?$/.test(cmd)) return real(cmd, args, o);
      if (RG === "is fine") return { status: 0, stdout: some() };
      if (RG === "is not there") return { status: null, stdout: null, error: new Error("ENOENT") };
      if (RG === "fails half-way") return { status: 2, stdout: some(3) };
      if (!((o.timeout || Infinity) + 2000 <= GIVEN)) process.exit(143); // the walk needs a while too
      return { status: null, signal: "SIGTERM", stdout: some(3), error: new Error("ETIMEDOUT") };
    };
    syncBuiltinESMExports();`);
  for (let seed = 1; seed <= 8; seed++) {
    const g = rnd(seed), root = `${tmp}/rg ${seed}`, rg = ["is fine", "is not there", "fails half-way", "never ends"][seed % 4]; let indexed = 0;
    const names = g.some(4 + g.int(20), (i) => `${g.pick(["", "sub/", "b c/中文/"])}${g.pick(NAME)}${i}.${g.pick(["md", "PDF", "csv", "docx"])}`);
    for (const n of names) { fs.mkdirSync(path.dirname(`${root}/${n}`), { recursive: true }); fs.writeFileSync(`${root}/${n}`, "x"); } fs.writeFileSync(`${root}/no.xyz`, "x");
    world(root); const real = W.exec;
    W.exec = (cmd, args, o = {}) => { if (!String(args?.[0]).endsWith("doc-index.mjs")) return real(cmd, args, o); indexed++; return real("env", [`RG=${rg}`, `GIVEN=${o.timeout}`, `LIST=${names.map((n) => `./${n}`).join("|")}`, cmd, "--import", play, ...args], o); };
    const f = start(); draw(f); await settle(); click(f, "files-mode-docs"); await settle();
    assert.ok(indexed > 0, `seed ${seed}`); assert.deepEqual([f.doc.index.items.map((x) => x[0] ?? x.path).sort(), f.doc.error], [[...names].sort(), null], `seed ${seed}: ripgrep ${rg}`);
    f.close();
  }
});

test("FPN15: every scrollbar of the panel and its menus is a thin, faint one over what scrolls, and shows itself under the pointer", posix, async () => {
  const seen = new Set();
  const look = (el, over, say) => { const n = el?.node ?? el; for (const k of n?.kids ?? []) { const c = k?.node ?? k; if (c?.kind === "scrollbar") { seen.add(c.id); assert.ok(n.said.opacity?.[0] <= 0.5 && n.said.w?.[0] <= 12 && n.said.absolute && n.hover.said.opacity[0] > 0.5, `${c.id}: ${JSON.stringify(n.said)}, ${say}`); } look(k, n, say); } };
  for (let seed = 1; seed <= 4; seed++) {
    const g = rnd(seed), root = `${tmp}/bars ${seed}`, count = 1 + g.int(80); fs.mkdirSync(root);
    for (let i = 0; i < count; i++) fs.writeFileSync(`${root}/${i}.${g.pick(["md", "js"])}`, "x");
    world(root); const f = start(); draw(f); await settle();
    for (const mode of ["files-mode-docs", "files-mode-tree"]) { click(f, mode); await settle(); look(draw(f), null, `seed ${seed}, ${count} files, ${mode}`); }
    f.close();
  }
  assert.deepEqual([...seen].sort(), ["files-docs-list", "files-tree-vlist"]);
});
