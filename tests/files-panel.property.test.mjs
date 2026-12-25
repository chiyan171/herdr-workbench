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
      else if (k === "hover") a[0](W.el("style"));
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
  export const Input = { new: svg }, Textarea = Input, Editor = Input, TextView = { markdown: svg }, Checkbox = Input, Scrollbar = { vertical: svg, horizontal: svg };
  export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }, ScrollHandle = VirtualListScrollHandle, InputState = W.Text, TextareaState = W.Text, EditorState = W.Text;`;
const herdr = `const W = globalThis.__filesPanel, none = () => [];
  export const exec = (...a) => W.exec(...a), hc = exec, run = (...a) => W.run(...a), notify = (n) => { W.notes.push(n); }, openOverlay = (o) => { W.overlays.push(o); }, closeOverlay = () => {};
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
  for (let seed = 1; seed <= 5; seed++) {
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
