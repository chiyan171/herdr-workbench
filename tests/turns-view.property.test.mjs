// The turns of an agent as the app runs them: when a snapshot is asked for (agent-orchestrator/turn-watch.js), the list, the
// page that takes one back, and the diff pane (git-diff). The mods, Git and turns.mjs are real; Herdr is a stand-in.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { mulberry32 } from "./fuzz-rng.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-turns-view-")));
const posix = { skip: process.platform === "win32" && "a stand-in hc in sh", timeout: 120000 };
// Another machine finds its `hc` in PATH: the stand-in, not the one of the person.
const env = { ...process.env, PATH: `${tmp}${path.delimiter}${process.env.PATH}`, LC_ALL: "C", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" };

const W = globalThis.__turns = { jobs: 0, loops: 0 };
const real = (cmd, args, opts = {}) => {
  W.ran.push([cmd, args, opts]);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...env, ...W.env } });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
};
const reset = (more) => Object.assign(W, { shared: {}, props: {}, overlays: [], panes: [{ pane: "p1", tab: "tab", focused: true, terminal: "t1" }], runs: [], terminals: [], machines: [{ name: null, layout: "ready" }], ran: [], logs: [], closed: 0, platform: "macos", env: {}, exec: real }, more);
reset();
W.el = () => {
  const node = { id: null, kids: [], click: null };
  const self = new Proxy(node, { get(t, k) {
    if (k === "node") return t;
    if (typeof k === "symbol" || k === "then") return undefined;
    return (...a) => {
      if (k === "id") t.id = a[0]; else if (k === "child") t.kids.push(a[0]); else if (k === "children") t.kids.push(...a[0]);
      else if (k === "when") { if (a[0]) a[1](self); } else if (k === "on_click") t.click = a[0];
      return self;
    };
  } });
  return self;
};
const cx = W.cx = {
  bind_keys() {}, notify() {}, stop_propagation() {}, focus_handle: () => ({ focus() {}, is_focused: () => true }),
  sleep: () => new Promise((r) => setTimeout(r, 0)), timer: { every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) },
  spawn: (fn) => { W.jobs++; Promise.resolve().then(() => fn(cx)).catch((e) => { W.broke = e; }).finally(() => { W.jobs--; }); },
};
const settle = async () => {
  do await new Promise((r) => setTimeout(r, 3)); while (W.jobs > W.loops);
  if (W.broke) throw W.broke;
};
const kit = `const W = globalThis.__turns; export class View {}
  export const div = W.el, svg = W.el, v_flex = W.el, h_flex = W.el;
  export const v_virtual_list = (id, n, _h, _key, rows) => W.el().id(id).children(rows({ start: 0, end: n }));
  const wrap = { new: W.el }, handle = { new: () => ({ scroll_to_item() {}, offset: () => ({ y: 0 }), release() {} }) };
  const text = { new: () => ({ on() {}, value: () => "", focus() {}, release() {}, set_selected_range() {} }) };
  export const Input = wrap, Textarea = wrap, Scrollbar = { vertical: W.el, horizontal: W.el }, VirtualListScrollHandle = handle, ScrollHandle = handle, InputState = text, TextareaState = text;`;
const herdr = `const W = globalThis.__turns, none = () => [];
  export const exec = (...a) => W.exec(...a), run = (...a) => { W.runs.push(a); }, notify = (n) => { throw new Error("a notice: " + JSON.stringify(n)); };
  export const spaces = none, panes = () => W.panes, terminals = () => W.terminals, machines = () => W.machines, keys = none, focused = () => ({ tab: "tab", pane: "p1" });
  export const settings = () => ({}), props = () => W.props, checking = () => false, theme = () => new Proxy({}, { get: () => "#808080" });
  export const shared = (k) => structuredClone(W.shared[k] ?? null), setShared = (k, v) => { W.shared[k] = JSON.parse(JSON.stringify(v)); };
  export const openOverlay = (o) => { W.overlays.push(o); }, closeOverlay = () => { W.closed++; };
  export const nextCommand = () => { W.loops++; return new Promise(() => {}); }, watchFolder = nextCommand, home = () => ${JSON.stringify(tmp)}, appHome = home, window = () => ({ active: true, visible: true, platform: W.platform });
  export const readTextFile = async () => null;`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
const hooks = registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : next(spec, ctx)) });
after(() => { hooks.deregister(); fs.rmSync(tmp, { recursive: true, force: true }); });
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {} } });

fs.symlinkSync(path.join(ROOT, "overlay/mods"), path.join(tmp, "mods"), "junction");
fs.writeFileSync(path.join(tmp, "hc"), "#!/bin/sh\necho '{\"status\":{\"state\":\"idle\"}}'\n", { mode: 0o755 });
globalThis[Symbol.for("herdr.nodeBin.v1")] = process.execPath;
globalThis[Symbol.for("herdr.toolBins.v1")] = new Map([["hc", path.join(tmp, "hc")]]);
const { TurnWatch } = await import("../overlay/mods/agent-orchestrator/turn-watch.js");
const { default: GitDiff } = await import("../overlay/mods/git-diff/main.js");
const review = await import("../overlay/mods/git-diff/review.js");

const every = (el, out = []) => { const n = el?.node ?? el; if (n && typeof n === "object") { out.push(n); for (const k of n.kids ?? []) every(k, out); } return out; };
const words = (el) => { const n = el?.node ?? el; return typeof n === "string" ? n : typeof n === "number" ? String(n) : (n?.kids ?? []).map(words).join(" "); };
const says = (view) => words(view.render(cx)).replace(/\u00a0/g, " ");
const button = (view, id) => every(view.render(cx)).find((n) => (typeof id === "string" ? n.id === id : id.test(n.id ?? "")));
const click = async (view, id) => { const n = button(view, id); assert.ok(n?.click, `no button ${id} in: ${says(view)}`); n.click({}, cx); await settle(); };
const mount = async (props) => { W.props = props; const view = new GitDiff(); view.init(props, cx); await settle(); return view; };

let count = 0;
function repo(files) {
  const root = path.join(tmp, `r${++count}`), git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  const put = (name, text) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); };
  fs.mkdirSync(root); git("init", "-q", "-b", "main");
  for (const [name, text] of Object.entries(files)) put(name, text);
  git("add", "-A"); git("commit", "-qm", "base");
  return { root, git, put, text: (name) => { try { return fs.readFileSync(path.join(root, name), "utf8"); } catch { return null; } } };
}

// A terminal as Herdr lists it. The time of its status is from when the list was read, long ago.
const agent = (address, cwd, status, o = {}) => ({ address, status, state: "live", title: "Fix it", program: { agent: true, name: "Claude Code" }, cwd: "/", foreground: { cwd }, status_ms: 1000, ...o });
const see = async (watch, list, now) => { W.terminals = list; watch.tick(new Map(list.map((t) => [t.address, t])), cx, now); await settle(); };
async function turn(watch, r, work, o = {}) {
  const address = o.address ?? "t1";
  await see(watch, [agent(address, r.root, "idle", o)]);
  await see(watch, [agent(address, r.root, "working", o)]);
  await work();
  await see(watch, [agent(address, r.root, "done", o)]);
}
// Answers for turns.mjs, and what it was asked.
const stub = (answers = {}) => { const asked = []; W.exec = async (cmd, args, opts) => { const [command, given] = args.slice(-2), a = answers[command] ?? { start: { root: "/r", id: `id${asked.length}` }, end: {}, trim: { left: 0 } }[command]; asked.push([command, JSON.parse(given), opts.on ?? null]); return typeof a === "function" ? a() : { code: a.error ? 1 : 0, stdout: JSON.stringify(a), stderr: "" }; }; return asked; };

test("TV1: a turn goes from the first work to the last answer, and the snapshot of its end comes before the next start", async () => {
  reset();
  let free, slow = new Promise((r) => { free = r; });
  const asked = stub({ start: async () => { await slow; return { code: 0, stdout: '{"root":"/r","id":"one"}', stderr: "" }; } }), watch = new TurnWatch();
  const tick = (status, o) => watch.tick(new Map([["box/t7", agent("box/t7", "/w", status, o)]]), cx);
  W.machines.push({ name: "box", layout: "ready" });
  tick("idle"); tick("working", { title: "Fix\u001b]0;x\u0007 it" }); tick("blocked"); tick("working"); tick("blocked"); tick("done"); tick("idle"); tick("working"); tick("idle");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(asked, [["start", { cwd: "/w", terminal: "t7", agent: "Claude Code", title: "Fix ]0;x  it" }, "box"]], "nothing overtakes the first");
  free(); await settle();
  assert.deepEqual(asked.map(([c, d, on]) => [c, d.id, d.late, on]), [["start", undefined, undefined, "box"], ["end", "one", false, "box"], ["start", undefined, undefined, "box"], ["end", "one", false, "box"]]);
  assert.deepEqual(W.shared["git-diff.turns"].open, {});
  // A shell that is busy, and an agent that quits in the middle.
  asked.length = 0;
  await see(watch, [agent("t1", "/w", "idle", { program: { shell: true } })]); await see(watch, [agent("t1", "/w", "working", { program: { shell: true } })]);
  assert.deepEqual(asked, []);
  await see(watch, [agent("t1", "/w", "working")]); await see(watch, [agent("t1", "/w", undefined, { program: { shell: true } })]);
  assert.deepEqual(asked.map(([c]) => c), ["start", "end"]);
});

test("TV2: a turn that runs while Herdr closes, or its machine is away, ends later and says so. One seen in the middle is not recorded", async () => {
  reset();
  const asked = stub(), commands = () => asked.splice(0).map(([c, d]) => (d.late ? `${c} late` : c));
  let watch = new TurnWatch();
  await see(watch, [agent("t1", "/w", "idle"), agent("t2", "/w", "idle")]); await see(watch, [agent("t1", "/w", "working"), agent("t2", "/w", "working")]);
  assert.deepEqual(commands(), ["start", "start"]);
  watch = new TurnWatch(); // Herdr opens again: one still works, the other is done, a third works for long, a fourth just began
  await see(watch, [agent("t1", "/w", "working"), agent("t2", "/w", "idle"), agent("t3", "/w", "working"), agent("t4", "/w", "working", { status_ms: Date.now() - 1000 })]);
  assert.deepEqual(commands(), ["end late", "start"]);
  await see(watch, [agent("t1", "/w", "idle"), agent("t3", "/w", "idle"), agent("t4", "/w", "idle")]);
  assert.deepEqual(commands(), ["end late", "end"]);

  // Herdr shows the terminals of a machine that is away as they were. The time of the status, read again, says how long ago it ended.
  const clock = Date.now;
  for (const [ago, says] of [[20000, "end late"], [1000, "end"], [90000, "end"]]) {
    await see(watch, [agent("t1", "/w", "working")]); commands();
    Date.now = () => clock() + 60000;
    await see(watch, [agent("t1", "/w", "idle", { status_ms: Date.now() - ago })]);
    Date.now = clock;
    assert.deepEqual(commands(), [says]);
  }

  // Its terminal is closed: the turn ends, once that is certain.
  await see(watch, [agent("t1", "/w", "working")]); commands();
  const now = Date.now();
  await see(watch, [], now); await see(watch, [], now + 4000);
  assert.deepEqual(commands(), []);
  await see(watch, [], now + 6000); await see(watch, [], now + 7000);
  assert.deepEqual(commands(), ["end"]);

  // The machine is away: nothing is asked there, and the turn goes on when it is back.
  W.machines.push({ name: "box", layout: "ready" });
  await see(watch, [agent("box/t1", "/w", "idle")]); await see(watch, [agent("box/t1", "/w", "working")]); commands();
  W.machines[1].layout = "unavailable";
  for (const later of [0, 6000, 60000]) await see(watch, [], now + later);
  W.machines[1].layout = "loading"; await see(watch, [], now + 90000);
  assert.deepEqual(commands(), []);
  W.machines[1].layout = "ready"; await see(watch, [agent("box/t1", "/w", "idle", { status_ms: now + 1000 })], now + 90000);
  assert.deepEqual(commands(), ["end late"]);
});

test("TV3: switched off, too slow or failing, nothing is asked for in vain, and the reason is kept for the list", async () => {
  reset();
  const asked = stub({ start: { error: "扫描超时", slow: true } }), watch = new TurnWatch(), kept = () => W.shared["git-diff.turns"];
  const once = async (now, cwd = "/w") => { await see(watch, [agent("t1", cwd, "idle")], now); await see(watch, [agent("t1", cwd, "working")], now); const n = asked.length; asked.length = 0; await see(watch, [agent("t1", cwd, "idle")], now); return n; };
  assert.equal(await once(), 1);
  assert.deepEqual(Object.values(kept().trouble).map((t) => [t.cwd, t.error, t.slow]), [["/w", "扫描超时", true]]);
  assert.equal(await once(Date.now() + 590000), 0, "not again for ten minutes");
  assert.equal(await once(undefined, "/other"), 1, "another folder is not that slow");
  Object.values(watch.state.trouble)[0].at -= 610000;
  W.shared["git-diff.turns-off"] = true;
  assert.equal(await once(), 0);
  W.shared["git-diff.turns-off"] = false;
  stub(); await once();
  assert.deepEqual(Object.values(kept().trouble).map((t) => t.cwd), ["/other"], "it worked, so the reason goes");
  for (const [answer, why] of [[() => Promise.reject(new Error("box is away")), "box is away"], [() => ({ code: 127, stdout: "", stderr: "" }), /Node\.js/], [() => ({ code: 1, stdout: "", stderr: "a\nSyntaxError" }), "SyntaxError"]]) {
    stub({ start: answer }); await once(undefined, "/third");
    const { error } = Object.values(kept().trouble).at(-1);
    if (typeof why === "string") assert.equal(error, why); else assert.match(error, why);
  }
  // Forty folders that fail do not pile up.
  for (let i = 0; i < 40; i++) await once(undefined, `/f${i}`);
  assert.equal(Object.keys(kept().trouble).length, 20);
});

test("TV4: a folder no agent used for a week loses its old turns, also while the recording is off", async () => {
  const now = Date.now(), week = 7 * 86400000 + 1000;
  reset({ shared: { "git-diff.turns-off": true, "git-diff.turns": { open: {}, trouble: {}, roots: { a: { on: null, root: "/old", at: now - week }, b: { on: null, root: "/new", at: now }, c: { on: "box", root: "/there", at: now - week } } } }, machines: [{ name: null, layout: "ready" }, { name: "box", layout: "unavailable" }] });
  const asked = stub(), watch = new TurnWatch();
  await see(watch, [], now); await see(watch, [], now + 1000);
  assert.deepEqual(asked, [["trim", { root: "/old" }, null]]);
  W.machines[1].layout = "ready"; await see(watch, [], now + 3700000);
  assert.deepEqual(asked.slice(1), [["trim", { root: "/there" }, "box"]]);
  assert.deepEqual(Object.keys(W.shared["git-diff.turns"].roots), ["b"]);
});

for (const [where, on, platform] of [["here", null, "macos"], ["on an SSH machine", "box", "macos"], ["on Windows", null, "windows"], ["on an SSH machine, from Windows", "box", "windows"]]) test(`TV5: the turns ${where}: listed, shown in the diff pane, taken back and put back`, posix, async () => {
  reset({ platform, machines: [{ name: null, layout: "ready" }, { name: "box", layout: "ready" }], shared: {} });
  const many = (edit = {}) => Array.from({ length: 60 }, (_, i) => edit[i] ?? `line ${i}`).join("\n") + "\n";
  const r = repo({ "a.txt": many(), "gone.txt": "g\n" }), watch = new TurnWatch(), address = on ? `${on}/t1` : "t1";
  await turn(watch, r, () => { r.put("a.txt", many({ 3: "first" })); r.put("名 字.txt", "new\n"); }, { address });
  await turn(watch, r, () => { r.put("a.txt", many({ 3: "first", 50: "second" })); fs.unlinkSync(path.join(r.root, "gone.txt")); }, { address });
  r.put("mine.txt", "mine\n");
  const before = r.git("status", "--porcelain");

  let list = await mount({ overlay: "o", turns: { root: r.root, on, tab: "tab" } });
  assert.match(says(list), /2 个文件 \+1 −2 .*Claude Code（t1） · Fix it .*2 个文件 \+2 −1/);
  await click(list, /^turn-\d+-t1$/);
  assert.equal(W.closed, 1);
  assert.deepEqual(W.runs, [["pane.split", { pane: "p1", direction: "right", mod: "git-diff", props: { tab: "tab" } }]]);
  const pane = await mount({ tab: "tab" });
  pane.render(cx); await settle();
  assert.match(says(pane), /你自己改的内容分不出来，也算在内/);
  assert.deepEqual(pane.all().map((f) => [f.path, f.mark]), [["a.txt", "M"], ["gone.txt", "D"]]);
  assert.match(says(pane), /line 50 .*second/);
  const gap = pane.getRows(pane.doc, false).find((row) => row.kind === "gap");
  pane.expand(pane.doc, gap, cx); await settle();
  assert.equal(pane.actionError, null);
  assert.match(says(pane), /line 46/, "the lines around it are read from the snapshots, too");
  assert.match(review.formatReviewPrompt(pane.req.source, "", []), /一轮改动.*Claude Code（t1）/);

  await click(pane, "gd-turn-back");
  list = await mount({ overlay: "o", ...W.overlays.at(-1).props });
  assert.match(says(list), /会一起撤回.*找回 gone\.txt|找回 gone\.txt/);
  assert.equal(r.git("status", "--porcelain"), before, "so far nothing has changed");
  await click(list, "turn-yes");
  assert.deepEqual([r.text("a.txt"), r.text("gone.txt"), r.text("名 字.txt"), r.text("mine.txt")], [many({ 3: "first" }), "g\n", "new\n", "mine\n"]);
  assert.match(says(list), /已撤回 2 个文件.*已撤回/);
  assert.equal(W.shared["git-panel.index-changed"].root, r.root);
  await click(list, /^back-/);
  assert.match(says(list), /恢复撤回的改动.*恢复 2 个文件/);
  await click(list, "turn-yes");
  assert.equal(r.git("status", "--porcelain"), before);
  assert.deepEqual([r.text("a.txt"), r.text("gone.txt")], [many({ 3: "first", 50: "second" }), null]);

  const here = [...new Set(W.ran.filter(([, , opts]) => !opts.on).map(([cmd]) => cmd))].sort();
  if (platform === "windows") assert.deepEqual(here, (on ? [process.execPath] : ["git", process.execPath]).sort(), "no shell and no other program");
  else if (on) assert.deepEqual(here, [], "nothing is needed on this computer");
  // Windows has room for 32,000 characters, and a quote takes two.
  if (platform === "windows") for (const [cmd, args] of W.ran) assert.ok([cmd, ...args].join(" ").replaceAll('"', '\\"').length < 28000, "a command line on Windows holds it");
});

test("TV6: what cannot be taken back has no button, and says why", posix, async () => {
  reset();
  const r = repo({ "a.txt": "a\n" }), watch = new TurnWatch();
  await turn(watch, r, () => r.put("a.txt", "b\n"));
  r.put("a.txt", "mine\n");
  const list = await mount({ overlay: "o", turns: { root: r.root, on: null, tab: "tab" } });
  await click(list, /^back-/);
  assert.match(says(list), /有 1 个文件不能撤回，所以一个文件都不会动.*a\.txt.*又改过同样的地方/);
  assert.equal(button(list, "turn-yes"), undefined);
  await click(list, "turn-no");
  r.put("a.txt", "b\n");
  W.terminals = [agent("t1", r.root, "working")];
  await click(list, /^back-/);
  assert.match(says(list), /Claude Code（t1）还在工作/);
  assert.equal(button(list, "turn-yes"), undefined);
  // It was idle when the page came, and is not any more: the page says so and nothing is changed.
  W.terminals = [agent("t1", r.root, "idle")];
  await click(list, "turn-no"); await click(list, /^back-/);
  W.terminals = [agent("t1", r.root, "working"), agent("box/t9", r.root, "working")];
  await click(list, "turn-yes");
  assert.match(says(list), /什么都没有改.*还在工作/);
  assert.equal(r.text("a.txt"), "b\n");
  // Herdr was closed as the turn ended: the page that asks says what may be in it, before anything is taken back.
  await see(watch, [agent("t1", r.root, "idle")]); await see(watch, [agent("t1", r.root, "working")]);
  r.put("a.txt", "c\n");
  await see(new TurnWatch(), [agent("t1", r.root, "idle")]);
  const late = await mount({ overlay: "o", turns: { root: r.root, on: null, tab: "tab" } });
  await click(late, /^back-/);
  assert.match(says(late), /之后的改动可能也算在内/);
  assert.ok(button(late, "turn-yes"));
});

test("TV7: the list says what is missing: no repository, no turn yet, switched off, and what went wrong", posix, async () => {
  reset();
  const r = repo({ "a.txt": "a\n" }), open = (root) => mount({ overlay: "o", turns: { root, on: null, tab: "tab" } });
  assert.match(says(await open(tmp)), /不在 Git 仓库里/);
  const list = await open(r.root);
  assert.match(says(list), /还没有记录。Agent 下一轮/);
  await click(list, "turns-switch");
  assert.equal(W.shared["git-diff.turns-off"], true);
  assert.match(says(list), /记录已关闭.*开始记录/);
  W.shared["git-diff.turns"] = { trouble: { x: { on: null, cwd: path.join(r.root, "sub"), at: Date.now(), error: "太多文件" }, y: { on: "box", cwd: r.root, at: 1, error: "elsewhere" } } };
  assert.match(says(list), /没有记录下来：太多文件/);
  assert.doesNotMatch(says(list), /elsewhere/);

  // A turn that is gone, or whose files Git has cleaned up, is an error and not an empty list.
  reset();
  const watch = new TurnWatch();
  await turn(watch, r, () => r.put("a.txt", "b\n"));
  await click(await open(r.root), /^turn-\d+-t1$/);
  const source = W.shared["git-diff.open"], show = async () => { W.shared["git-diff.open"] = { ...source, at: Date.now() }; const pane = await mount({ tab: "tab" }); pane.render(cx); await settle(); return pane; };
  assert.equal((await show()).all().length, 1);
  fs.rmSync(path.join(r.root, ".git/herdr-turns/objects"), { recursive: true });
  fs.mkdirSync(path.join(r.root, ".git/herdr-turns/objects"));
  assert.match(says(await show()), /这一轮的记录已经不在了/);
});

test("TV4b: a folder is asked again when its oldest turn is a week old, until nothing is left, and a turn whose end was not told is told later", async () => {
  const now = Date.now(), day = 86400000, where = { store: "/w/.git/herdr-turns", base: "/w", node: "1:2" };
  reset({ machines: [{ name: null, layout: "ready" }, { name: "box", layout: "ready" }] });
  const kept = () => W.shared["git-diff.turns"], root = (on = null) => Object.values(kept().roots).find((r) => r.on === on);
  let asked = stub({ start: { root: "/w", id: "id1", where }, end: { files: 1, next: now + 2 * day } }), watch = new TurnWatch();
  await see(watch, [agent("t1", "/w", "idle", { created_ms: 77 })], now); await see(watch, [agent("t1", "/w", "working", { created_ms: 77 })], now); await see(watch, [agent("t1", "/w", "idle", { created_ms: 77 })], now);
  assert.equal(asked[0][1].born, 77, "two cores can both have a t1");
  assert.equal(root().due, now + 2 * day, "the oldest turn there is from five days ago");
  // Taken back in the meantime or not: what counts is what is left.
  asked = stub({ trim: { left: 2, next: now + 6 * day } });
  await see(watch, [], now + 2 * day - 1000);
  assert.deepEqual(asked, []);
  await see(watch, [], now + 2 * day + 3700000);
  assert.deepEqual(asked, [["trim", { root: "/w", ...where }, null]]);
  assert.equal(root().due, now + 6 * day);
  // The folder is gone: it may have been moved, or be on a disk that is away. For a month it is asked each day.
  asked = stub({ trim: { left: 0, gone: true } });
  await see(watch, [], now + 7 * day); await see(watch, [], now + 7 * day + 3700000);
  assert.equal(asked.length, 1);
  await see(watch, [], now + 31 * day);
  assert.equal(root(), undefined);

  // Its machine does not answer as the turn ends. While it counts as under way nothing can be taken back there.
  asked = stub({ start: { root: "/w", id: "id2", where }, end: { error: "box is away" } }); watch = new TurnWatch();
  await see(watch, [agent("box/t1", "/w", "idle")]); await see(watch, [agent("box/t1", "/w", "working")]); await see(watch, [agent("box/t1", "/w", "idle")]);
  assert.deepEqual(kept().lost.map((t) => [t.id, t.on]), [["id2", "box"]]);
  watch = new TurnWatch();
  W.machines[1].layout = "unavailable"; asked = stub(); await see(watch, []);
  assert.deepEqual([asked, kept().lost.length], [[], 1]);
  W.machines[1].layout = "ready"; await see(watch, [], Date.now() + 3700000);
  assert.deepEqual(asked.map(([c, d, on]) => [c, d.id, typeof d.gone, on]), [["end", "id2", "number", "box"]]);
  assert.deepEqual(kept().lost, []);
});

test("TV9: what was not taken back is told file by file, after it, in the list, and on the page that goes on with it", posix, async () => {
  const { backSaid } = await import("../overlay/mods/git-diff/turns.js");
  assert.match(backSaid({ kind: "turn" }, { files: 0, left: [{ path: "a", why: "被别的程序打开着" }] }).text, /一个文件都没有撤回：a（被别的程序打开着）/);
  assert.equal(backSaid({ kind: "turn" }, { files: 0, left: [] }).ok, undefined);
  const much = backSaid({ kind: "back", undo: false }, { files: 2, left: [], late: ["b"], empty: ["dir"], beside: ["a.herdr-1224-1030"] });
  assert.ok(much.ok);
  assert.match(much.text, /已恢复 2 个文件。那时的内容放在旁边的 a\.herdr-1224-1030。b 在这时候又被保存过.*空文件夹 dir 留着.*最上面那条的“撤回…”/);

  reset();
  // Of many files a record names only a hundred. How many there were is said all the same.
  const m = repo({ "a.txt": "a\n", ...Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`dir/${i}`, "x\n"])) }), many = new TurnWatch();
  await turn(many, m, () => { m.put("a.txt", "b\n"); for (let i = 0; i < 101; i++) m.put(`dir/${i}`, "y\n"); });
  const long = await mount({ overlay: "o", turns: { root: m.root, on: null, tab: "tab" } });
  await click(long, /^back-/);
  fs.chmodSync(path.join(m.root, "dir"), 0o500);
  await click(long, "turn-yes");
  fs.chmodSync(path.join(m.root, "dir"), 0o700);
  assert.match(says(long), /撤回了 1 个文件，101 个没有做成.*等 101 个.*101 个没有做成：.*等 101 个/);

  const r = repo({ "a.txt": "a\n", "dir/x.txt": "x\n" }), watch = new TurnWatch(), dir = path.join(r.root, "dir");
  await turn(watch, r, () => { r.put("a.txt", "b\n"); r.put("dir/x.txt", "turn\n"); });
  const list = await mount({ overlay: "o", turns: { root: r.root, on: null, tab: "tab" } });
  await click(list, /^back-/);
  fs.chmodSync(dir, 0o500);
  await click(list, "turn-yes");
  assert.match(says(list), /撤回了 1 个文件，1 个没有做成：dir\/x\.txt（没有权限）.*会接着做/);
  assert.match(says(list), /撤回了一部分/);
  assert.match(says(list), /1 个没有做成：dir\/x\.txt/);
  fs.chmodSync(dir, 0o700);
  await click(list, /^back-\d+-t1$/); // the newest: putting back what was taken back
  assert.match(says(list), /恢复 1 个文件/);
  await click(list, "turn-no");
  const ids = every(list.render(cx)).map((n) => n.id).filter((id) => /^back-/.test(id ?? ""));
  assert.equal(ids.length, 2, "the taking back can be undone, and the turn can be gone on with");
  await click(list, ids[1]);
  assert.match(says(list), /撤回 1 个文件/);
  await click(list, "turn-yes");
  assert.deepEqual([r.text("a.txt"), r.text("dir/x.txt")], ["a\n", "x\n"]);
  assert.match(says(list), /已撤回 1 个文件/);
});

test("TV8: a turn says what may be missing in it, and what is not the agent's", async () => {
  const { turnSaid } = await import("../overlay/mods/git-diff/turns.js");
  const plain = { kind: "turn", at: 0, to: 60000, agent: "Codex", terminal: "t1", left: [], beside: [] }, warn = (o) => turnSaid({ ...plain, ...o }).warn;
  assert.match(turnSaid(plain).note, /Codex（t1）.*你自己改的内容分不出来/);
  assert.deepEqual(warn({ left: [{ path: "old.bin", why: "big", changed: false }] }), [], "a file that is as it was is not worth a word");
  for (const [o, says] of [[{ took: 4200 }, /用了 4 秒.*没有算在内.*不会被撤回/], [{ late: true }, /没能马上记录/], [{ beside: ["Claude Code（t2）"] }, /Claude Code（t2） 也在这个文件夹里工作/],
    [{ left: [{ path: "new.bin", why: "big", changed: true }] }, /没有记录：new\.bin（超过 10 MB）/], [{ left: [{ path: "", why: "sub" }] }, /子模块/]]) {
    assert.equal(warn(o).length, 1);
    assert.match(warn(o)[0], says);
  }
});

test("TV10: an undo from the page: what was saved since stays, the rest lies beside it, and what a program writes later is offered", posix, async () => {
  reset();
  const lines = (edit = {}) => Array.from({ length: 30 }, (_, i) => edit[i] ?? `line ${i}`).join("\n") + "\n";
  const r = repo({ "a.txt": "a\n", "pic.bin": "v1\0", "doc.txt": lines() }), watch = new TurnWatch(), open = () => mount({ overlay: "o", turns: { root: r.root, on: null, tab: "tab" } });
  await turn(watch, r, () => { r.put("a.txt", "agent\n"); r.put("pic.bin", "hours of work\0"); r.put("doc.txt", lines({ 3: "turn" })); });
  const held = fs.openSync(path.join(r.root, "doc.txt"), "a");
  let list = await open();
  await click(list, /^back-/); await click(list, "turn-yes");
  assert.match(says(list), /已撤回 3 个文件。想反悔，点最上面那条的“恢复…”/);
  r.put("pic.bin", "v1, saved again\0"); r.put("doc.txt", lines({ 25: "mine" }));
  await click(list, /^back-/);
  assert.match(says(list), /1 个文件不动：pic\.bin（那之后又改过同样的地方，那时的内容会放在它旁边）.*找回 pic\.bin\.herdr-\d{4}-\d{4}.*恢复 3 个文件/);
  await click(list, "turn-yes");
  assert.match(says(list), /已恢复 3 个文件。那时的内容放在旁边的 pic\.bin\.herdr-\d{4}-\d{4}。想反悔，点最上面那条的“撤回…”/);
  const copy = fs.readdirSync(r.root).find((name) => name.startsWith("pic.bin."));
  assert.deepEqual([r.text("a.txt"), r.text("pic.bin"), r.text(copy), r.text("doc.txt")], ["agent\n", "v1, saved again\0", "hours of work\0", lines({ 3: "turn", 25: "mine" })]);
  // Where the page says a button is, there is one. A row that is undone has none.
  const row = (text) => every(list.render(cx)).find((n) => /^turn-\d/.test(n.id ?? "") && words(n).includes(text)), has = (n) => every(n).some((k) => /^back-/.test(k.id ?? ""));
  assert.deepEqual([has(row("恢复了")), has(row("撤回了"))], [true, false]);
  fs.writeSync(held, "written much later\n"); fs.closeSync(held);
  list = await open();
  assert.match(words(row("撤回了")).replace(/\u00a0/g, " "), /已恢复，之后又有新内容.*恢复…/);
  await click(list, every(row("撤回了")).find((n) => /^back-/.test(n.id ?? "")).id); await click(list, "turn-yes");
  assert.ok(fs.readdirSync(r.root).some((name) => r.text(name)?.includes("written much later")));
});

test("TV11: a row and a page say what is so: a file too big to be recorded, a damaged record, and one that could not be mended", posix, async () => {
  reset();
  const big = repo({ "data.csv": "v0\n" }), watch = new TurnWatch(), open = (r) => mount({ overlay: "o", turns: { root: r.root, on: null, tab: "tab" } });
  big.put("data.csv", Buffer.alloc(11 * 1048576, 65));
  await turn(watch, big, () => big.put("data.csv", "short\n"));
  let list = await open(big);
  await click(list, /^back-/);
  assert.match(says(list), /这一轮没有能撤回的内容 没有记录：data\.csv（开始时没有记录到它）/);
  assert.doesNotMatch(says(list), /已经是那时的样子/);

  const r = repo({ "a.txt": "a\n", "b.txt": "b\n" });
  await turn(watch, r, () => { r.put("a.txt", "1\n"); r.put("b.txt", "1\n"); });
  list = await open(r); await click(list, /^back-/); await click(list, "turn-yes");
  await turn(watch, r, () => r.put("a.txt", "2\n"));
  const git = (...a) => r.git(`--git-dir=${path.join(r.root, ".git/herdr-turns")}`, ...a), [newest, back] = git("for-each-ref", "--sort=-refname", "--format=%(refname) %(objectname)", "refs/turns").split("\n").map((l) => l.split(" "));
  const at = path.join(r.root, ".git/herdr-turns/objects", newest[1].slice(0, 2), newest[1].slice(2));
  fs.chmodSync(at, 0o644); fs.writeFileSync(at, "");
  // The one before it, as it is when it was killed and cannot be mended.
  const meta = JSON.parse(git("cat-file", "commit", back[1]).split("\n\n")[1]), tree = git("rev-parse", `${back[1]}^{tree}`), begun = execFileSync("git", [`--git-dir=${path.join(r.root, ".git/herdr-turns")}`, "commit-tree", tree, "-p", `${back[1]}^`], { env, encoding: "utf8", input: JSON.stringify({ ...meta, begun: true }) }).trim();
  git("update-ref", back[0], begun);
  const bin = path.join(tmp, "no-tree"), where = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfor a; do [ "$a" = write-tree ] && { echo 'fatal: No space left on device' >&2; exit 128; }; done\nexec '${where}' "$@"\n`, { mode: 0o755 });
  W.env = { PATH: `${bin}:${env.PATH}` };
  list = await open(r);
  assert.match(says(list), /的记录坏了，读不出来，可能是断过电。别的记录不受影响.*没有整理好.*中途停下了，不知道做了哪些：磁盘满了/);
  W.env = {};
  assert.match(says(await open(r)), /撤回了 .* 2 个文件/);
});

test("TV12: a clock that was ahead does not keep old turns, and a turn that began before the last one was recorded is told", async () => {
  const now = Date.now(), day = 86400000, where = { store: "/w/.git/herdr-turns", base: "/w" };
  reset();
  let asked = stub({ start: { root: "/w", id: "id1", where }, end: { files: 1, next: now + 30 * day }, trim: { left: 1, next: now + day } }), watch = new TurnWatch();
  const see1 = (status, at) => see(watch, [agent("t1", "/w", status)], at);
  await see1("idle", now); await see1("working", now); await see1("idle", now);
  await see(watch, [], now + 3700000);
  assert.deepEqual(asked.map(([c]) => c), ["start", "end", "trim"], "no turn is kept for a month: that was another clock");
  // The clock goes back by weeks: the next look is not that far away.
  asked = stub({ trim: { left: 1, next: now + day } });
  await see(watch, [], now - 20 * day);
  assert.deepEqual(asked.map(([c]) => c), ["trim"]);

  reset();
  let free; const slow = new Promise((ok) => { free = ok; }), clock = Date.now;
  asked = stub({ start: { root: "/w", id: "id1", where }, end: async () => { await slow; return { code: 0, stdout: '{"files":1}', stderr: "" }; } }); watch = new TurnWatch();
  const { exec } = W, limits = {}; W.exec = (cmd, args, opts) => { limits[args.at(-2)] = opts.timeout; return exec(cmd, args, opts); };
  await see1("idle"); await see1("working");
  const tick = (status) => watch.tick(new Map([["t1", agent("t1", "/w", status)]]), cx);
  tick("idle"); tick("working");
  Date.now = () => clock() + 6000; free(); await settle(); Date.now = clock;
  assert.deepEqual(asked.map(([c]) => c), ["start", "end"]);
  assert.match(Object.values(W.shared["git-diff.turns"].trouble)[0].error, /上一轮还没有记录完/);
  assert.deepEqual(limits, { start: 20000, end: 190000 }, "a little more than turns.mjs gives itself, which then says why");
});

test("TV13: when the line drops during a taking back, or right after it, the page says so and shows no list from before", posix, async () => {
  const cut = (...commands) => async (...a) => { const c = a[1].at(-2); if (c === "back") { const done = await real(...a); if (!commands.includes(c)) return done; } if (commands.includes(c)) throw new Error("connection closed"); return real(...a); };
  for (const [gone, said] of [[["back", "list"], /撤回中途断了.*列表也没有读到/], [["list"], /已撤回 1 个文件。.*没有读到每轮改动/]]) {
    reset();
    const r = repo({ "a.txt": "a\n" }), watch = new TurnWatch();
    await turn(watch, r, () => r.put("a.txt", "agent\n"));
    const list = await mount({ overlay: "o", turns: { root: r.root, on: null, tab: "tab" } });
    await click(list, /^back-/);
    W.exec = cut(...gone);
    await click(list, "turn-yes");
    assert.equal(r.text("a.txt"), "a\n");
    assert.match(says(list), said);
    assert.ok(!every(list.render(cx)).some((n) => /^back-/.test(n.id ?? "")), "no button for what may be done already");
  }
});

test("TV14: whatever could not be taken back, is not recorded, was written late or was lost with the line, the page says so, and has a button for what can be undone and for nothing else", posix, async () => {
  for (const [seed, steps] of [[1, 1], [3, 2]]) {
    reset();
    const next = mulberry32(seed), n = (most) => Math.floor(next() * most), one = (list) => list[n(list.length)], some = (list, p) => list.filter(() => next() < p), said = [`seed ${seed}`];
    const text = (first, last = "") => `${first}\n${"-\n".repeat(12)}${last}\n${"-\n".repeat(12)}`;
    const names = ["top.txt", ...["d0", "d1", "d2"].flatMap((dir) => Array.from({ length: 1 + n(3) }, (_, i) => `${dir}/${i}.txt`))], r = repo(Object.fromEntries(names.map((name) => [name, text("was")]))), watch = new TurnWatch();
    const list = () => mount({ overlay: "o", turns: { root: r.root, on: null, tab: "tab" } }), all = () => names.map((name) => r.text(name)), where = () => said.join("; ");
    // What the page has: each row with its words, and whether it has a button.
    const rows = (view) => every(view.render(cx)).filter((x) => /^turn-\d/.test(x.id ?? "")).map((x) => ({ id: x.id.slice(5), text: words(x).replace(/\u00a0/g, " "), button: every(x).some((k) => /^back-/.test(k.id ?? "")) }));
    r.put("big.csv", Buffer.alloc(11 * 1048576, 65));
    const big = next() < 0.5, changed = [names[0], ...some(names.slice(1), 0.7)];
    await turn(watch, r, () => { for (const name of changed) r.put(name, text(`agent ${name}`)); if (big) r.put("big.csv", "short\n"); });
    const held = new Map(some(changed, 0.6).map((name) => [name, fs.openSync(path.join(r.root, name), "a")])), inode = new Map([...held.keys()].map((name) => [name, fs.statSync(path.join(r.root, name)).ino]));
    let view = await list();
    for (let step = 0; step < steps; step++) {
      // The person goes on in the middle of some: what both changed is put together, in a new file.
      for (const name of some(names, 0.4)) if (r.text(name)) { const all = r.text(name).split("\n"); all[15] = `mine ${step}`; fs.writeFileSync(path.join(r.root, name), all.join("\n")); said.push(`${name} is edited`); }
      const open = rows(view).filter((x) => x.button);
      if (!open.length) break;
      const pick = one(open), shut = some(["d0", "d1", "d2"], 0.4), cut = one([[], [], ["list"], ["back"], ["back", "list"]]), before = all();
      said.push(`${pick.text} is pressed${shut.length ? `, ${shut} closed` : ""}${cut.length ? `, no answer to ${cut}` : ""}`);
      await click(view, `back-${pick.id}`);
      if (step === 0 && big) assert.match(says(view), /没有记录：big\.csv/, where());
      if (!button(view, "turn-yes")) { assert.match(says(view), /不能|已经是那时的样子|没有能撤回的内容/, where()); view = await list(); continue; }
      const planned = every(view.render(cx)).filter((x) => /^turn-file-/.test(x.id ?? "")).map((x) => words(x)).filter((x) => !x.includes(".herdr-")).map((x) => names.find((name) => x.includes(name))).filter(Boolean);
      for (const dir of shut) fs.chmodSync(path.join(r.root, dir), 0o500);
      // The line drops after the other end did it: the answer is lost, not the work.
      W.exec = async (...a) => { const command = a[1].at(-2), answer = await real(...a); if (cut.includes(command)) throw new Error("connection closed"); return answer; };
      try { await click(view, "turn-yes"); } finally { W.exec = real; for (const dir of shut) fs.chmodSync(path.join(r.root, dir), 0o700); }
      const now = all(), same = planned.filter((name) => now[names.indexOf(name)] === before[names.indexOf(name)]), copies = fs.readdirSync(r.root, { recursive: true }).filter((name) => /\.herdr-\d/.test(name)), left = same.filter((name) => !copies.some((copy) => copy.startsWith(`${name}.`))), told = says(view), named = left.filter((name) => told.includes(name));
      if (cut.includes("back")) assert.match(told, /中途断了/, where());
      else if (left.length < same.length) assert.match(told, /旁边/, where()); // what an undo can't put in its place is beside it
      else if (left.length) { assert.match(told, left.length === planned.length ? /一个文件都没有/ : new RegExp(`${left.length} 个没有做成`), where()); assert.ok(named.length >= Math.min(3, left.length), `${where()}: ${left} were left, it says: ${told}`); } else assert.match(told, /已(撤回|恢复) \d+ 个文件/, where());
      if (cut.includes("list")) { assert.match(told, /没有读到/, where()); assert.deepEqual(rows(view), [], `${where()}: rows from before`); }
      view = await list();
      if (left.length && left.length === same.length && left.length < planned.length) assert.ok(rows(view).some((x) => x.text.includes(`${left.length} 个没有做成`) && left.some((name) => x.text.includes(name))), `${where()}: no row says what was left: ${JSON.stringify(rows(view))}`);
      // A program that still has a file open that was taken away.
      const name = [...held.keys()].find((name) => { try { return fs.statSync(path.join(r.root, name)).ino !== inode.get(name); } catch { return true; } });
      if (name) {
        fs.writeSync(held.get(name), `late ${name}\n`); fs.closeSync(held.get(name)); held.delete(name); said.push(`late into ${name}`);
        view = await list();
        // One that was only undone in part is offered as that.
        const fresh = rows(view).filter((x) => /又有新内容|一部分/.test(x.text));
        assert.ok(fresh.length && fresh.every((x) => x.button), `${where()}: nothing offers it: ${JSON.stringify(rows(view))}`);
      }
    }
    for (const fd of held.values()) fs.closeSync(fd);
    if (steps === 1) continue; // each step is some seconds of Git
    // A turn with only what is not recorded, and a record that a power cut damaged.
    r.put("big.csv", Buffer.alloc(11 * 1048576, 65));
    await turn(watch, r, () => r.put("big.csv", "short\n"));
    view = await list();
    await click(view, `back-${rows(view)[0].id}`);
    assert.match(says(view), /没有能撤回的内容 没有记录：big\.csv/, where());
    view = await list();
    const was = rows(view), hurt = one(was), store = path.join(r.root, ".git/herdr-turns"), oid = r.git(`--git-dir=${store}`, "rev-parse", `refs/turns/${hurt.id}`), at = path.join(store, "objects", oid.slice(0, 2), oid.slice(2));
    fs.chmodSync(at, 0o644); fs.writeFileSync(at, "");
    for (const x of rows(await list())) if (x.id === hurt.id) assert.deepEqual([x.button, /记录坏了/.test(x.text)], [false, true], where()); else assert.ok(!/坏了/.test(x.text) && (x.button || !was.find((y) => y.id === x.id).button || /撤回了|恢复了/.test(hurt.text)), `${where()}: ${x.text}`);
  }
});

test("TV15: old turns are cleaned within a day of their time, whatever a clock that was wrong for a while said, and no folder is asked more than once an hour", async () => {
  const HOUR = 3600000, DAY = 24 * HOUR;
  for (let seed = 1; seed <= 12; seed++) {
    reset();
    const next = mulberry32(seed), n = (most) => Math.floor(next() * most), where = { store: "/w/.git/herdr-turns", base: "/w" }, said = [`seed ${seed}`];
    const asked = []; let now = Date.now(), off = 0;
    // What is told by the machine that has the folder: when the oldest one is a week old, by the clock it had then.
    const due = () => now + off + n(7 * 24) * HOUR;
    stub({ start: { root: "/w", id: "id1", where }, end: () => ({ code: 0, stdout: JSON.stringify({ files: 1, next: due() }), stderr: "" }), trim: () => { asked.push(now); return { code: 0, stdout: JSON.stringify({ left: 1, next: due() }), stderr: "" }; } });
    const watch = new TurnWatch(), clock = Date.now, look = async (list) => { Date.now = () => now + off; try { await see(watch, list, now + off); } finally { Date.now = clock; } };
    off = n(3) ? 0 : (n(60) - 30) * DAY; said.push(`the clock is ${off / DAY} days off`);
    for (const status of ["idle", "working", "idle"]) await look([agent("t1", "/w", status)]);
    off = 0;
    asked.push(now); // it was new then
    for (let hour = 0; hour < 20 * 24; hour += 12) { now += 12 * HOUR; if (n(20) === 0) { off = (n(40) - 20) * DAY; said.push(`for 12 hours at ${hour} h ${off / DAY} days off`); } const before = asked.length; await look([]); off = 0; assert.ok(asked.length - before <= 1, said.join("; ")); }
    asked.push(now);
    for (let i = 1; i < asked.length; i++) assert.ok(asked[i] - asked[i - 1] <= 8 * DAY, `${said.join("; ")}: not cleaned for ${(asked[i] - asked[i - 1]) / DAY} days`);
  }
});
