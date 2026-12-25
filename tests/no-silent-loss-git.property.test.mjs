// A person's work is never lost without a question: finishing a merge from the Git panel,
// loading a file that changed on disk, the AI commit message, and removing a worktree. And what
// others wrote in a pull request never runs in a person's shell.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { mulberry32 } from "./fuzz-rng.mjs";

const W = globalThis.__noLossGit = { folder: null, overlays: [], shared: {}, exec: null, panes: [], terminals: [], notes: [], props: {}, ran: [] };

// Runs the git a mod asks for, for real, in the folder it names. Nothing else is found: not an
// agent's or a forge's program of whoever runs the tests.
let busy = 0;
const env = { ...process.env, LC_ALL: "C", GIT_CONFIG_GLOBAL: os.devNull };
W.run = (cmd, args, opts = {}) => new Promise((resolve, reject) => {
  if (!["git", "sh", "env"].includes(cmd)) return resolve({ code: 127, stdout: "", stderr: `${cmd}: not found` });
  const child = spawn(cmd, args, { cwd: opts.cwd, env });
  busy++;
  child.on("close", () => { busy--; });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  child.on("error", reject);
  child.on("close", (code) => resolve({ code, stdout, stderr }));
});

// An element that remembers its children and handlers, so a test can press a button by its id.
W.el = () => {
  const node = { id: null, kids: [], click: null, text: [] };
  const self = new Proxy(node, {
    get(t, k) {
      if (k === "node") return t;
      if (typeof k === "symbol" || k === "then") return undefined;
      return (...a) => {
        if (k === "id") t.id = a[0];
        else if (k === "child") t.kids.push(a[0]);
        else if (k === "children") t.kids.push(...a[0]);
        else if (k === "when") { if (a[0]) a[1](self); }
        else if (k === "on_click") t.click = a[0];
        else if (k === "on_key_down") t.key = a[0];
        return self;
      };
    },
  });
  return self;
};

const kit = `
  const W = globalThis.__noLossGit;
  export class View { spawn(fn) { W.cx.spawn(fn); } }
  export const div = W.el, svg = W.el, image = W.el, v_flex = W.el, h_flex = W.el, v_virtual_list = (_id, n, _h, _key, rows) => W.el().children(rows({ start: 0, end: n }));
  const wrap = { new: W.el }, handle = { new: () => ({ scroll_to_item() {}, release() {} }) };
  export const PathBuilder = wrap, Input = wrap, Textarea = wrap, Editor = wrap, TextView = wrap, Checkbox = wrap, Scrollbar = { vertical: W.el, horizontal: W.el };
  export const VirtualListScrollHandle = handle, ScrollHandle = handle;
  export const InputState = W.Text, TextareaState = W.Text, EditorState = W.Text;`;
const herdr = `
  const W = globalThis.__noLossGit, no = () => null;
  export const exec = (...a) => (W.exec ?? W.run)(...a), hc = async () => ({ code: 1, stdout: "", stderr: "" });
  export const spaces = () => (W.folder ? [{ id: "s1", active: true, folder: W.folder, machine: null, tabs: [{ id: "t1", active: true }] }] : []);
  export const panes = () => W.panes, terminals = () => W.terminals, agents = () => [], terminalRows = no, layoutOptions = no, setAgentOrder = no, updates = no, machines = () => [], focused = () => ({ tab: "t1" }), layout = () => ({}), keys = () => [];
  export const shared = (k) => W.shared[k] ?? null, setShared = (k, v) => { W.shared[k] = v; };
  export const openOverlay = (o) => { W.overlays.push(o); }, closeOverlay = no, run = (...a) => { W.ran.push(a); }, notify = (n) => { W.notes.push(n); }, nextCommand = () => new Promise(() => {}), watchFolder = nextCommand;
  export const props = () => W.props, settings = () => ({}), checking = () => false;
  export const theme = () => W.theme;
  export const home = () => W.home, appHome = () => W.home, window = () => ({ active: true, visible: true, platform: process.platform === "win32" ? "windows" : "macos" });
  export const readTextFile = async (p) => W.read(p), writeTextFile = async (p, text, base) => W.write(p, text, base);`;

// The text field and the editor: typing and replace() are undo steps.
W.Text = class Text {
  static new(o = {}) { return new Text(o.value ?? ""); }
  constructor(text) { this.text = text; this.sel = { start: text.length, end: text.length }; this.past = []; this.future = []; this.on_ = {}; }
  on(event, fn) { this.on_[event] = fn; return true; }
  value() { return this.text; }
  selected_range() { return this.sel; }
  set_selected_range(range) { this.sel = range; }
  put(text) { this.text = text; this.sel = { start: text.length, end: text.length }; this.on_.change?.({}, cx); }
  replace(text) {
    this.past.push(this.text); this.future = [];
    this.put(this.text.slice(0, this.sel.start) + text + this.text.slice(this.sel.end));
  }
  type(text) { this.replace(text); }
  // Herdr drops the undo history here.
  set_value(text) { this.past = []; this.future = []; this.put(text); }
  undo() { if (this.past.length) { this.future.push(this.text); this.put(this.past.pop()); } }
  redo() { if (this.future.length) { this.past.push(this.text); this.put(this.future.pop()); } }
  set_auto_grow() {} set_tab_size() {} set_soft_wrap() {} focus() {} blur() {} release() { return true; }
};

const cx = W.cx = {
  bind_keys() {}, notify() {}, stop_propagation() {}, open_url() {}, write_to_clipboard() {},
  focus_handle: () => ({ focus() {} }),
  sleep: () => new Promise((r) => setTimeout(r, 0)),
  timer: { every: () => ({ cancel() {} }), after: (_ms, fn) => { const t = setTimeout(() => fn(cx), 0); t.unref(); return { cancel: () => clearTimeout(t) }; } },
  spawn: (fn) => { Promise.resolve().then(() => fn(cx)); },
};
// Waits until no program runs and none was started for a while.
const settle = async () => {
  for (let calm = 0; calm < 10; calm = busy ? 0 : calm + 1) await new Promise((r) => setTimeout(r, 3));
};

const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
registerHooks({
  resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base") ? { url: url(kit), shortCircuit: true }
    : spec === "herdr" ? { url: url(herdr), shortCircuit: true } : next(spec, ctx),
});
const kept = new Map();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, String(v)); }, removeItem: (k) => { kept.delete(k); },
} });

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-no-loss-")));
W.home = tmp;
W.read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };
// Herdr writes a file only while it is still what the writer read.
W.write = (p, text, base) => {
  if (W.read(p) !== base) throw new Error("The file changed");
  fs.writeFileSync(p, text);
};
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

W.theme = new Proxy({}, { get: () => "#808080" });
const { default: GitPanel } = await import("../overlay/mods/git-panel/main.js");
const { perform } = await import("../overlay/mods/git-panel/ops.js");
const { default: Confirm } = await import("../overlay/mods/git-panel/confirm.js");
const { default: Menu } = await import("../overlay/mods/git-panel/menu.js");
const { default: Orchestrator } = await import("../overlay/mods/agent-orchestrator/main.js");
const { evaluateWorktreeCleanup } = await import("../overlay/mods/agent-orchestrator/worktree-core.js");
const { default: GitDiff } = await import("../overlay/mods/git-diff/main.js");
const { default: ReviewNotes } = await import("../overlay/mods/git-diff/notes.js");
const { default: FileEditor } = await import("../overlay/mods/file-editor/main.js");

const find = (el, id) => {
  const n = el?.node;
  if (!n) return null;
  if (n.id === id) return n;
  for (const kid of n.kids) { const hit = find(kid, id); if (hit) return hit; }
  return null;
};
const click = async (el, id) => {
  const n = find(el, id);
  assert.ok(n?.click, `no button ${id}`);
  n.click({}, cx);
  await settle();
};

const words = (el) => typeof el === "string" ? el : (el?.node?.kids ?? []).map(words).join("\n");

let made = 0;
// A repository where `main` and `side` both changed the same line of src/app.js, and `side`
// another file too. `more` adds to a side's commit.
function repo(more = () => {}) {
  const root = path.join(tmp, `r${++made}`);
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env });
    return { ...r, out: r.stdout.trimEnd() };
  };
  const put = (file, text) => fs.writeFileSync(path.join(root, file), text);
  const commit = (subject) => { git("add", "-A"); git("commit", "-q", "-m", subject); };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T"); git("config", "user.email", "t@example.invalid"); git("config", "commit.gpgsign", "false"); git("config", "core.autocrlf", "false");
  put("src/app.js", "one\ntwo\nthree\n"); more("base", put); commit("base");
  git("switch", "-q", "-c", "side");
  put("src/app.js", "one\nSIDE\nthree\n"); put("side.txt", "side\n"); more("side", put, git); commit("side work");
  git("switch", "-q", "main");
  put("src/app.js", "one\nMAIN\nthree\n"); more("main", put, git); commit("main work");
  return { root, git, put, read: (file) => fs.readFileSync(path.join(root, file), "utf8"), status: () => git("status", "--short").out };
}

const start = {
  Merge: (r) => r.git("merge", "side"),
  "Cherry-pick": (r) => r.git("cherry-pick", "side"),
  Rebase: (r) => { r.git("switch", "-q", "side"); r.git("rebase", "main"); },
};
const inConflict = (r) => /^(UU|AA) src\/app\.js$/m.test(r.status());

for (const state of Object.keys(start)) {
  test(`NLG1: a ${state} with a conflict is finished from the panel, and a file with conflict marks is never staged unasked`, async () => {
    const r = repo();
    r.git("config", "color.grep", "always"); // colours in what is read would leave every file unresolved
    start[state](r);
    assert.ok(inConflict(r), r.status());
    const ask = (op, more = {}) => perform({ op, root: r.root, on: null, state, ...more });
    const before = [r.status(), r.git("rev-parse", "HEAD").out, r.git("stash", "list").out];

    // Nothing passes while the marks are there, and each answer names the file.
    for (const [op, more] of [["stage"], ["stage", { paths: ["src/app.js"] }], ["state-continue"]]) {
      const said = await ask(op, more);
      assert.match(said.error ?? "", /src\/app\.js/, `${op}: ${JSON.stringify(said)}`);
    }
    // What would leave or lose the operation stays refused, and the way out is in the panel.
    for (const [op, more] of [["switch", { branch: "main" }], ["pull"], ["merge", { ref: "side" }], ["reset-soft", { sha: "HEAD~1" }], ["reset-mixed", { sha: "HEAD~1" }],
      ["stash"], ["discard", { path: "src/app.js" }], ["discard-all"], ["commit", { message: "x", all: true }], ["unstage"]]) {
      const said = await ask(op, more);
      assert.match(said.error ?? "", /Continue or Abort/, `${op}: ${JSON.stringify(said)}`);
    }
    assert.deepEqual([r.status(), r.git("rev-parse", "HEAD").out, r.git("stash", "list").out], before);

    // Resolved: Stage all works, and unstaging the file puts the conflict back, text untouched.
    r.put("src/app.js", "one\nBOTH\nthree\n");
    assert.match((await ask("state-continue")).error ?? "", /src\/app\.js/);
    assert.deepEqual(await ask("stage"), {});
    assert.equal(inConflict(r), false);
    assert.deepEqual(await ask("unstage", { paths: ["src/app.js"] }), {});
    assert.ok(inConflict(r), r.status());
    assert.equal(r.read("src/app.js"), "one\nBOTH\nthree\n");
    assert.deepEqual(await ask("stage", { paths: ["src/app.js"] }), {});
    assert.deepEqual(await ask("state-continue"), {});

    assert.equal(r.status(), "");
    assert.equal(r.git("show", "HEAD:src/app.js").out, "one\nBOTH\nthree");
    assert.equal(r.git("show", "HEAD:side.txt").out, "side");
    const parents = r.git("log", "-1", "--format=%P").out.split(" ");
    assert.equal(parents.length, state === "Merge" ? 2 : 1);
    assert.equal(r.git("log", "-1", "--format=%s").out, state === "Merge" ? "Merge branch 'side'" : "side work");
    assert.match(r.git("status").out, /nothing to commit/);
    assert.doesNotMatch(r.git("status").out, /merg|rebas|cherry/i);
  });
}

test("NLG2: Stage all names a file git could not merge or one with a stray mark, and staging one by itself asks first", async () => {
  const r = repo((who, put, git) => {
    put("logo.bin", `\0${who}`);
    if (who === "base") put("gone.txt", "a\n");
    if (who === "side") git("rm", "-q", "-f", "gone.txt");
    if (who === "main") put("gone.txt", "a\nmine\n");
  });
  r.git("merge", "side");
  // The sides are chosen, but one line of git's was left behind.
  r.put("src/app.js", "one\nMAIN\n=======\nthree\n");
  const ask = (paths, more) => perform({ op: "stage", root: r.root, on: null, paths, ...more });
  const left = () => r.git("diff", "--name-only", "--diff-filter=U").out.split("\n").filter(Boolean);
  assert.match((await ask()).error, /gone\.txt.*logo\.bin.*src\/app\.js/);
  assert.equal(left().length, 3);
  for (const file of ["gone.txt", "logo.bin", "src/app.js"]) {
    const { confirm } = await ask([file]);
    assert.ok(confirm.detail.includes(file));
    assert.ok(left().includes(file), "nothing is staged before the answer");
    assert.deepEqual(await perform(confirm.request), {});
    assert.ok(!left().includes(file));
  }
  assert.deepEqual(await perform({ op: "state-continue", state: "Merge", root: r.root, on: null }), {});
  assert.equal(r.status(), "");
});

test("NLG3: a conflict from a stash can be committed once it is resolved, and not before", async () => {
  const r = repo();
  r.put("src/app.js", "one\nSTASHED\nthree\n"); r.git("stash");
  r.put("src/app.js", "one\nNEWER\nthree\n"); r.git("commit", "-qam", "newer");
  r.git("stash", "pop");
  const commit = () => perform({ op: "commit", all: true, message: "done", root: r.root, on: null });
  assert.match((await commit()).error, /src\/app\.js/);
  assert.equal(r.git("log", "-1", "--format=%s").out, "newer");
  r.put("src/app.js", "one\nBOTH\nthree\n");
  assert.deepEqual(await commit(), {});
  assert.equal(r.git("show", "HEAD:src/app.js").out, "one\nBOTH\nthree");
});

// The panel on a real repository, read as it reads it.
async function panel(root) {
  W.folder = root; W.overlays = []; W.props = {};
  const p = new GitPanel();
  p.init({}, cx);
  await settle();
  p.refresh(cx); await settle();
  assert.equal(p.root, root, p.error ?? "the panel reads the repository");
  return p;
}

test("NLG4: the + of a file in conflict asks in the panel's dialog, and its yes stages the file", async () => {
  const r = repo();
  r.git("merge", "side");
  const p = await panel(r.root);
  const row = p.getWorkFilePlan().rows.find((x) => x.file?.path === "src/app.js");
  p.handleWorkRowClick(row, true, { branch: "main" }, cx); await settle();
  const asked = W.overlays.at(-1);
  assert.equal(asked?.kind, "dialog");
  assert.ok(inConflict(r));
  p.ask(asked.props.confirm.request, cx); await settle();
  assert.equal(inConflict(r), false);
});

test("NLG4b: a push goes to the branch's own place, and to another branch only when the person said so", async () => {
  const r = repo(), bare = `${r.root}.git`, there = (name) => r.git("ls-remote", bare, `refs/heads/${name}`).out.split("\t")[0];
  r.git("clone", "-q", "--bare", r.root, bare); r.git("remote", "add", "origin", bare);
  for (const name of ["develop", "alice/own"]) r.git("push", "-q", bare, `main:refs/heads/${name}`);
  r.git("fetch", "-q", "origin");
  const was = there("develop"), work = (name, from) => { r.git("checkout", "-q", "-b", name, from); r.put(`${name}.txt`, "x\n"); r.git("add", "-A"); r.git("commit", "-qm", name); };

  work("feat", "origin/develop");
  let p = await panel(r.root);
  p.push(cx); await settle();
  assert.deepEqual([there("develop"), there("feat")], [was, ""], "nothing goes out before the answer");
  let { confirm } = W.overlays.at(-1).props;
  assert.match(confirm.title + confirm.detail, /推送到 origin\/feat[^]*origin\/develop 是别的分支，不会推到那里/);
  p.ask(confirm.request, cx); await settle();
  assert.deepEqual([there("develop"), there("feat")], [was, r.git("rev-parse", "HEAD").out]);
  assert.equal(r.git("rev-parse", "--abbrev-ref", "feat@{upstream}").out, "origin/feat");

  // Chosen by name in the branch's menu, and still said first.
  work("next-try", "origin/develop");
  p = await panel(r.root);
  p.ask({ op: "push", branch: "next-try", remote: "origin", remoteBranch: "develop", track: false }, cx); await settle();
  assert.equal(there("develop"), was);
  ({ confirm } = W.overlays.at(-1).props);
  assert.match(confirm.detail, /next-try 的提交会直接进入 origin\/develop/);
  p.ask(confirm.request, cx); await settle();
  assert.equal(there("develop"), r.git("rev-parse", "HEAD").out);

  work("own", "origin/alice/own");
  p = await panel(r.root); W.overlays = [];
  p.push(cx); await settle();
  assert.deepEqual([W.overlays, there("alice/own"), there("own")], [[], r.git("rev-parse", "HEAD").out, ""], "its own name with a prefix is no question");
});

test("NLG4c: whatever a branch was made from, no push reaches another branch before the person said yes to that one", async () => {
  const r = repo(), bare = `${r.root}.git`, main = r.git("rev-parse", "HEAD").out;
  r.git("clone", "-q", "--bare", r.root, bare); r.git("remote", "add", "origin", bare);
  r.git("commit", "-q", "--allow-empty", "-m", "more");
  const head = r.git("rev-parse", "HEAD").out, rand = mulberry32(1), of = (list) => list[Math.floor(rand() * list.length)];
  const heads = () => Object.fromEntries(r.git("--git-dir", bare, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads").out.split("\n").map((l) => l.slice(11).split(" ")));
  // What it follows, and whether that is its own place: its name with somebody's in front, or a branch that it was only made from.
  const cases = Array.from({ length: 7 }, (_, i) => {
    const name = of([`feat-${i}`, `ann/fix-${i}`]), [there, own] = [[of(["develop", "release/2.0", "main", "qa", "Next"]), false], [`bob/other-${i}`, false], [`x${name}`, false], [`bob/${name}`, true], [name, true]][i % 5];
    return { name, there, own };
  });
  const refs = (list, sha) => [...new Set(list)].map((n) => `update refs/heads/${n} ${sha}\n`).join("");
  spawnSync("git", ["--git-dir", bare, "update-ref", "--stdin"], { env, input: refs(cases.map((c) => c.there), main) });
  spawnSync("git", ["update-ref", "--stdin"], { cwd: r.root, env, input: refs(cases.map((c) => c.name), head) });
  fs.appendFileSync(path.join(r.root, ".git/config"), cases.map((c) => `[branch "${c.name}"]\n\tremote = origin\n\tmerge = refs/heads/${c.there}\n`).join(""));
  r.git("fetch", "-q", "origin");
  // Sent there by name, as the menu of a branch asks for it: first all of them, then the yes to each that asked.
  let was = heads();
  const [{ name, there }] = cases.splice(1, 1), rest = cases; // one that follows the branch of somebody else: for the button
  const asked = await Promise.all(rest.map((c) => perform({ op: "push", root: r.root, on: null, branch: c.name, remote: "origin", remoteBranch: c.there, track: false })));
  rest.forEach((c, i) => assert.equal(asked[i].confirm?.title.includes(c.there) ?? false, !c.own, `${c.name} to ${c.there}: ${JSON.stringify(asked[i])}`));
  assert.deepEqual(heads(), was = { ...was, ...Object.fromEntries(rest.filter((c) => c.own).map((c) => [c.there, head])) }, JSON.stringify(rest));
  await Promise.all(asked.map(({ confirm }) => confirm && perform(confirm.request)));
  assert.deepEqual(heads(), was = { ...was, ...Object.fromEntries(rest.map((c) => [c.there, head])) }, `after the yes: ${JSON.stringify(rest)}`);
  // The push button of the panel names the branch's own place instead.
  r.git("symbolic-ref", "HEAD", `refs/heads/${name}`);
  const p = await panel(r.root);
  p.push(cx); await settle();
  const { confirm } = W.overlays[0].props;
  assert.ok(confirm.title.includes(`origin/${name}`), `${name} follows ${there}: ${confirm.title}`);
  assert.deepEqual(heads(), was);
  p.ask(confirm.request, cx); await settle();
  assert.deepEqual(heads(), { ...was, [name]: head });
});

test("NLG5: a hunk of a file that is not in conflict can be staged from the diff during a merge", async () => {
  const r = repo((who, put) => { if (who === "base") put("notes.txt", "a\nb\n"); });
  r.put("notes.txt", "a\nB\n");
  r.git("merge", "side");
  const d = new GitDiff();
  d.init({}, cx);
  d.take({ root: r.root, on: null, source: { kind: "work" }, path: "notes.txt", group: "unstaged" }, cx); await settle();
  d.stageHunk(d.doc, 0, cx); await settle();
  assert.equal(d.actionError, null);
  assert.equal(r.git("show", ":notes.txt").out, "a\nB");
  assert.ok(inConflict(r));
});

// The diff of one uncommitted file, with a scroll position that a test can read.
async function diffOf(r, path) {
  const d = new GitDiff();
  W.props = {};
  d.init({}, cx);
  d.top = 0;
  d.scroll = { offset: () => ({ y: d.top * d.drawn.height }), scroll_to_item: (i) => { d.top = i; } };
  d.size = { width: 1400, height: 600 };
  d.wrap = false;
  d.take({ root: r.root, on: null, source: { kind: "work" }, path, group: "unstaged" }, cx); await settle();
  return d;
}
const cmd = async (d, name) => { d.command(name, cx); await settle(); d.render(cx); };

test("GD7: while whitespace is ignored no hunk can be staged, and a viewed file stays viewed", async () => {
  const r = repo((who, put) => { if (who === "base") { put("a.js", "if (x) {\n  one();\n  two();\n}\n"); put("b.js", "one\n"); } });
  r.put("a.js", "if (x) {\n      one();\n  TWO();\n}\n");
  r.put("b.js", "  one\n");
  const d = await diffOf(r, "a.js"), changed = () => d.getRows(d.doc, false).filter((x) => x.kind === "+").map((x) => x.text.trim());
  await cmd(d, "space");
  assert.deepEqual(changed(), ["TWO();"]);
  assert.doesNotMatch(words(d.render(cx)), /Stage hunk/);
  d.stageHunk(d.doc, 0, cx); await settle();
  assert.equal(r.git("diff", "--cached", "--name-only").out, "");
  d.toggleViewedFile(d.file(), cx);
  await cmd(d, "space");
  assert.deepEqual(changed(), ["one();", "TWO();"]);
  assert.ok(d.isViewed(d.file()), "the mark is for the whole change, however it is shown");
  assert.match(words(d.render(cx)), /Stage hunk/);
  d.stageHunk(d.doc, 0, cx); await settle();
  assert.equal(r.git("diff", "--cached", "--name-only").out, "a.js", "and with whitespace shown it is staged");

  const only = await diffOf(r, "b.js");
  await cmd(only, "space");
  assert.match(words(only.render(cx)), /只改了空白，已忽略/);
  r.put("b.js", "    one\n"); // more of it, with the diff open
  await only.open(cx, false);
  only.toggleViewedFile(only.file(), cx);
  await only.open(cx, false);
  assert.ok(only.isViewed(only.file()), "marked as it is now, not as it was read first");
});

test("GD8: find goes through a diff cut at 6000 lines, in both layouts, and types nothing into the pane's keys", async () => {
  const r = repo((who, put) => { if (who === "base") put("big.txt", Array.from({ length: 4000 }, (_, i) => `old ${i}`).join("\n") + "\n"); });
  r.put("big.txt", Array.from({ length: 4000 }, (_, i) => `new ${i}${i % 1000 === 7 ? " needle" : ""}`).join("\n") + "\n");
  const d = await diffOf(r, "big.txt");
  assert.ok(d.doc.cut);
  let keys = "pane"; // what has the keyboard
  d.handle = { focus() { keys = "pane"; }, is_focused: () => keys === "pane" };
  d.query.focus = () => { keys = "field"; };
  const press = (key, shift = false) => { d.render(cx).node.key({ key, modifiers: { shift } }, cx); };
  const enter = (shift) => { d.query.on_.submit({ shift }, cx); };
  for (const mode of ["unified", "split"]) {
    await cmd(d, mode);
    d.top = 0;
    await cmd(d, "find");
    const row = () => { const x = d.drawn.rows[d.top]; return (x.right ?? x).text; };
    d.query.set_value("NEEDLE"); d.render(cx);
    assert.equal(row(), "new 7 needle", mode);
    const bar = () => words({ node: find(d.render(cx), "gd-find") });
    assert.match(bar(), /1\/2 行[^]*只查了前 6000 行/, "two of the four are in the part that is shown");
    enter(false); assert.equal(row(), "new 1007 needle");
    enter(false); assert.equal(row(), "new 7 needle", "round to the first");
    enter(true); assert.equal(row(), "new 1007 needle", "and back");
    const at = d.cur.path, hidden = d.noSpace, viewed = JSON.stringify(d.viewed);
    for (const key of ["i", "v", "n", "s"]) press(key);
    assert.deepEqual([d.cur.path, d.noSpace, JSON.stringify(d.viewed), row()], [at, hidden, viewed, "new 1007 needle"], "a letter typed in the bar is no command");
    d.handle.focus();
    press("n"); assert.equal(row(), "new 7 needle");
    press("n", true); assert.equal(row(), "new 1007 needle");
    await click(d.render(cx), "gd-search");
    assert.equal(keys, "field", "the button leaves the keyboard in the field");
    d.query.set_value("nowhere"); assert.match(bar(), /没有找到/);
    press("escape");
    assert.equal(find(d.render(cx), "gd-find"), null);
  }
});

function editor() {
  const e = new FileEditor();
  e.init({}, cx);
  return e;
}
const pressNotice = (e, d, id) => click(e.notice(W.theme, d), `${id}-${d.n}`);

test("NLG6: loading the file from disk is one undo step, and a save after the undo asks again", async () => {
  const pairs = [
    ["one\ntwo\nthree\n", "one\n2\nthree\n"], ["a\r\nb \u{1f600}\r\n", "a\r\nb \u{1f601}\r\nc\r\n"],
    ["\n\nx", "y\n\nx"], ["", "new\n"], ["gone\n", ""], ["same", "same\n"],
  ];
  for (const [i, [old, theirs]] of pairs.entries()) {
    const file = path.join(tmp, `edited-${i}.js`);
    fs.writeFileSync(file, old);
    const e = editor();
    e.load({ path: file }, cx); await settle();
    const d = e.doc();
    d.state.type("// mine");
    const mine = d.state.value();
    assert.equal(mine, `${old}// mine`);
    fs.writeFileSync(file, theirs);
    e.look(d, cx); await settle();
    assert.equal(d.notice, "changed");
    assert.equal(d.state.value(), mine);

    await pressNotice(e, d, "fe-n-theirs");
    assert.equal(d.state.value(), theirs);
    assert.deepEqual([d.dirty, d.notice], [false, null]);

    d.state.undo();
    assert.equal(d.state.value(), mine, "undo brings the person's text back");
    assert.deepEqual([d.dirty, d.notice], [true, "changed"]);
    e.save(d, cx); await settle();
    assert.equal(W.read(file), theirs, "a save does not replace the file unasked");
    assert.deepEqual([d.dirty, d.notice], [true, "changed"]);

    d.state.redo();
    assert.equal(d.state.value(), theirs);
    assert.deepEqual([d.dirty, d.notice], [false, null]);

    d.state.undo();
    await pressNotice(e, d, "fe-n-mine");
    e.save(d, cx); await settle();
    assert.equal(W.read(file), mine, "kept on purpose, it is saved");
    assert.deepEqual([d.dirty, d.notice], [false, null]);
  }
});

test("NLG7: saved text that another program replaced comes back with undo, unsaved, also after a restart", async () => {
  kept.clear();
  const file = path.join(tmp, "saved.js");
  fs.writeFileSync(file, "start\n");
  let e = editor();
  e.load({ path: file }, cx); await settle();
  let d = e.doc();
  d.state.type("mine\n");
  e.save(d, cx); await settle();
  fs.writeFileSync(file, "agent\n");
  e.look(d, cx); await settle();
  assert.equal(d.state.value(), "agent\n");
  assert.deepEqual([d.dirty, d.notice], [false, null], "nothing was unsaved: it is shown without a question");

  const back = () => {
    assert.equal(d.state.value(), "start\nmine\n");
    assert.deepEqual([d.dirty, d.notice], [true, "changed"]);
  };
  d.state.undo(); back();
  e.save(d, cx); await settle();
  assert.equal(W.read(file), "agent\n");
  back();

  e = editor(); await settle();
  d = e.doc();
  back();
});

test("NLG8: a generated commit message never replaces what a person wrote, and undo takes back using it", async () => {
  const r = repo();
  r.put("src/app.js", "one\nCHANGED\nthree\n");
  const p = await panel(r.root), field = p.input;
  let answer, meanwhile = () => {};
  W.exec = async (cmd, ...rest) => (["git", "sh", "env"].includes(cmd) ? W.run(cmd, ...rest) : (meanwhile(), { code: 0, stdout: `${answer}\n`, stderr: "" }));
  const generate = async (text) => { answer = text; await click(p.work(W.theme), "git-write"); };
  const write = (text) => { field.set_selected_range({ start: 0, end: field.value().length }); field.type(text); };
  const offered = () => Boolean(find(p.work(W.theme), "git-use-generated"));
  try {
    await generate("feat: one");
    assert.equal(field.value(), "feat: one", "an empty field is filled");
    await generate("feat: two");
    assert.equal(field.value(), "feat: two", "so is one that still holds the last generated message");
    assert.equal(offered(), false);

    write("my own words");
    await generate("feat: three");
    assert.equal(field.value(), "my own words");
    assert.equal(p.message, "my own words", "what Commit would use");
    await click(p.work(W.theme), "git-use-generated");
    assert.equal(field.value(), "feat: three");
    assert.equal(p.message, "feat: three");
    assert.equal(offered(), false);
    await generate("feat: four");
    assert.equal(field.value(), "feat: four");
    field.undo(); field.undo();
    assert.equal(field.value(), "my own words", "what was written is still there to undo to");
    await generate("feat: five");
    assert.equal(field.value(), "my own words");

    write("");
    meanwhile = () => write("typed during the run");
    await generate("feat: six");
    assert.equal(field.value(), "typed during the run");
    assert.equal(offered(), true);
  } finally { W.exec = null; }
});

test("NLG9: a typed comment stays until it is sent", async () => {
  const r = repo();
  r.git("remote", "add", "origin", "https://github.com/o/r.git");
  const p = await panel(r.root), f = p.ghForge, sent = [];
  let meanwhile = () => {};
  // Only git is real here: what would reach GitHub is kept, and answered.
  W.exec = async (cmd, args, opts) => {
    if (cmd === "git") return W.run(cmd, args, opts);
    const said = args.join(" ");
    if (/pr comment/.test(said)) { sent.push(said); meanwhile(); }
    return { code: 0, stdout: /pr list/.test(said) ? "[]" : "https://github.com/o/r/pull/7", stderr: "" };
  };
  const ctx = { root: r.root, on: null, branch: "main", remotes: p.forgeRemotes, onGitChanged() {} };
  const press = (id) => click(f.render(W.theme, ctx, true, cx), id);
  try {
    f.render(W.theme, ctx, true, cx); await settle(); // the list comes in
    f.items = [{ key: "github:7", number: 7, title: "PR", state: "open", author: "a", repo: "o/r", updatedAt: "2026-01-01T00:00:00Z" }];
    f.selectedKey = "github:7"; f.detail = { ...f.items[0], body: "", files: [], discussions: [] };
    f.render(W.theme, ctx, true, cx); // it is on screen before it is typed in
    f.commentInput.set_value("first");
    meanwhile = () => f.commentInput.set_value("second, typed while the first was sent");
    await press("fg-send-cm-github:7");
    assert.match(sent.at(-1), /first/);
    assert.equal(f.commentInput.value(), "second, typed while the first was sent");
  } finally { W.exec = null; }
});

test("a pull request opens in a worktree from the remote its own repository is, and not at all when there is none", async () => {
  const r = repo();
  r.git("remote", "add", "origin", "https://github.com/me/r.git");
  r.git("remote", "add", "upstream", "https://github.com/org/r.git");
  const p = await panel(r.root), f = p.ghForge;
  W.exec = async (cmd, args, opts) => (cmd === "git" ? W.run(cmd, args, opts) : { code: 0, stdout: "[]", stderr: "" });
  try {
    p.render(cx); await settle(); // the first draw reads the remotes
    const ctx = { root: r.root, on: null, branch: "main", remotes: p.forgeRemotes, onGitChanged() {} };
    f.render(W.theme, ctx, true, cx); await settle();
    for (const [of, remote] of [["org/r", "upstream"], ["me/r", "origin"], ["stranger/r", null]]) {
      f.items = [{ key: "github:7", provider: "github", number: 7, refLabel: "#7", title: "PR", state: "open", author: "a", repo: of, sourceBranch: "x", targetBranch: "main", updatedAt: "2026-01-01T00:00:00Z" }];
      f.selectedKey = "github:7"; f.detail = { ...f.items[0], body: "", files: [], discussions: [] };
      W.shared["agent-orchestrator.open"] = null;
      await click(f.render(W.theme, ctx, true, cx), "fg-wt-github:7");
      const asked = W.shared["agent-orchestrator.open"];
      assert.deepEqual(asked && [asked.mode, asked.folder, asked.on, asked.prNumber, asked.prRemote, asked.prRepo], remote && ["worktree-create", r.root, null, 7, remote, of], of);
    }
  } finally { W.exec = null; W.shared["agent-orchestrator.open"] = null; }
});

// `hc` as Herdr has it: with --if it types only while the program reports that status. A shell reports none, but one that
// an agent was started from inside another shell keeps the agent's. W.real says what runs in each terminal.
const hcFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "no-loss-hc-")), "hc");
after(() => fs.rmSync(path.dirname(hcFile), { recursive: true, force: true }));
fs.writeFileSync(hcFile, `#!${process.execPath}
const fs = require("node:fs"), [verb, , ...args] = process.argv.slice(2), only = args[0] === "--if" ? args.splice(0, 2)[1] : null, [to, text] = args.filter((x) => x !== "--");
const [status, runs] = JSON.parse(fs.readFileSync(__filename + ".real", "utf8"))[to];
if (verb === "get") return console.log(JSON.stringify({ state: "live", status: status && { state: status }, foreground: { name: runs } }));
if (only && status !== only) { console.error(JSON.stringify({ error: { kind: "status_mismatch", message: "x" } })); process.exit(10); }
fs.appendFileSync(__filename + ".typed", JSON.stringify([to, text]) + "\\n");
`, { mode: 0o755 });
const agentSend = (args) => new Promise((resolve) => {
  fs.writeFileSync(`${hcFile}.real`, JSON.stringify(W.real)); fs.writeFileSync(`${hcFile}.typed`, "");
  const child = spawn(process.execPath, [path.resolve("overlay/mods", args[0].split("/mods/")[1]), hcFile, ...args.slice(2)]);
  busy++;
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  child.on("close", (code) => { W.typed = fs.readFileSync(`${hcFile}.typed`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); resolve({ code, stdout: "", stderr }); busy--; });
});
const QUIT = [null, "zsh"], NESTED = ["idle", "zsh"], IDLE = ["idle", "claude"], WORKING = ["working", "claude"];

test("NLG10: a pull request goes to an agent, never into a shell, and the person is told when nothing was sent", async () => {
  const r = repo();
  r.git("remote", "add", "origin", "https://github.com/o/r.git");
  const p = await panel(r.root), f = p.ghForge;
  const ctx = { root: r.root, on: null, branch: "main", remotes: p.forgeRemotes, onGitChanged() {} };
  const shell = (terminal, tab) => ({ terminal, tab, cwd: r.root, status: null, program: { key: "shell", shell: true, agent: false } });
  const agent = (terminal, tab, status) => ({ terminal, tab, cwd: r.root, title: "Claude Code", status, program: { key: "claude", shell: false, agent: true } });
  W.exec = async (cmd, args, opts) => (args[0]?.endsWith("agent-send.mjs") ? agentSend(args) : cmd === "git" ? W.run(cmd, args, opts) : { code: 0, stdout: "[]", stderr: "" });
  try {
    f.render(W.theme, ctx, true, cx); await settle(); // the list is read first: it is empty
    f.items = [{ key: "github:7", provider: "github", number: 7, refLabel: "#7", title: "Fix $(touch pwned)", state: "open", ciState: "fail", author: "a", repo: "o/r", sourceBranch: "x", targetBranch: "main", updatedAt: "2026-01-01T00:00:00Z" }];
    f.selectedKey = "github:7"; f.detail = { ...f.items[0], body: "", files: [], discussions: [] };
    for (const button of ["fg-ag-rev-github:7", "fg-ag-ci-github:7"]) {
      for (const [what, panes, now, to] of [
        ["only a shell in this space", [shell("s1", "t1")], {}, null],
        ["only a shell in another space", [shell("s2", "t9")], {}, null],
        ["an agent that has just quit, still listed as one", [agent("a1", "t1", "done")], { a1: QUIT }, null],
        ["the same, and Herdr still calls the terminal idle", [agent("a1", "t1", "idle")], { a1: NESTED }, null],
        ["the same, listed as working", [agent("a1", "t1", "working")], { a1: QUIT }, null],
        ["an agent beside the shell", [shell("s1", "t1"), agent("a1", "t1", "idle")], { a1: IDLE }, "a1"],
        ["an agent whose answer was not read yet", [agent("a1", "t1", "done")], { a1: IDLE }, "a1"],
        ["an agent at work", [agent("a1", "t1", "working")], { a1: WORKING }, "a1"],
      ]) {
        W.panes = panes; W.real = now; W.typed = []; W.notes = [];
        await click(f.render(W.theme, ctx, true, cx), button);
        assert.deepEqual(W.typed.map(([terminal]) => terminal), to ? [to] : [], `${button}, ${what}`);
        assert.equal(W.notes.length, 1, what);
        if (to) { assert.match(W.typed[0][1], /#7 \(Fix \$\(touch pwned\)\)/); assert.match(W.notes[0].title, /成功/); continue; }
        assert.equal(W.notes[0].level, "error", what);
        assert.match(W.notes[0].body, /没有发[送出].*请先.*(Agent|它)/, `${what}: says what to do`);
        assert.ok(W.notes[0].body.length <= 30, "the toast cuts it off after one line");
        assert.doesNotMatch(W.notes[0].body, /[{}]/, "in words");
      }
    }
  } finally { W.exec = null; W.panes = []; }
});

test("NLG14: a note on a diff goes to an agent, never into a shell", async () => {
  const r = repo();
  // As Herdr lists them: `program` says what runs there, and a shell has no status.
  const shell = (address) => ({ address, state: "running", cwd: r.root, status: null, program: { key: "shell", name: "zsh", shell: true, agent: false } });
  const agent = (address, status) => ({ address, state: "running", cwd: "/elsewhere", title: "Claude Code", status, program: { key: "claude", name: "Claude Code", shell: false, agent: true } });
  W.exec = async (_cmd, args) => agentSend(args);
  try {
    for (const [what, terminals, now, to] of [
      ["only shells", [shell("s1"), shell("s2")], {}, null],
      ["an agent that has just quit, still listed", [agent("a1", "idle")], { a1: QUIT }, null],
      ["the same, and Herdr still calls the terminal idle", [agent("a1", "idle")], { a1: NESTED }, null],
      ["the same, listed as working", [agent("a1", "working")], { a1: QUIT }, null],
      ["an agent beside a shell in the folder of the diff", [shell("s1"), agent("a1", "idle")], { a1: IDLE }, "a1"],
      ["an agent whose answer was not read yet", [agent("a1", "done")], { a1: IDLE }, "a1"],
      ["an agent at work", [agent("a1", "working")], { a1: WORKING }, "a1"],
    ]) {
      W.terminals = terminals; W.real = now; W.typed = []; W.notes = [];
      const d = new ReviewNotes();
      d.init({ overlay: "o", reviewNotes: { key: "k", root: r.root, on: null, source: { kind: "work" }, path: "a.js", choices: [{ side: "new", line: 1, text: "x" }] } }, null, cx);
      d.input.type("run $(touch pwned)");
      d.save(cx, true); await settle(); // what the button "保存并直发 Agent" does
      assert.deepEqual(W.typed.map(([terminal]) => terminal), to ? [to] : [], what);
      assert.equal(W.notes.length, 1, what);
      if (to) assert.match(W.typed[0][1], /touch pwned/);
      else assert.doesNotMatch(d.feedback.text, /[{}]/, `${what}: told in words`);
      assert.equal(d.feedback?.ok ?? true, Boolean(to), what);
    }
  } finally { W.exec = null; W.terminals = []; }
});

test("NLG14b: of two agents of one name a note says which is which, and of others only the name", () => {
  const agent = (address, title) => ({ address, title, state: "running", cwd: "/w", status: "idle", program: { key: "claude", name: "Claude Code", agent: true } });
  W.terminals = [agent("a1", "Claude Code"), agent("a2", "Claude Code"), agent("a3", "fix the parser")];
  W.panes = W.terminals.map(({ address }) => ({ terminal: address, tab: "t1" }));
  try {
    const d = new ReviewNotes();
    d.init({ overlay: "o", reviewNotes: { key: "k", root: "/w", on: null, source: { kind: "work" }, path: "a.js", choices: [{ side: "new", line: 1, text: "x" }] } }, null, cx);
    const label = (id) => words({ node: find(d.render(cx), `gd-ag-${id}`) }).trim();
    assert.deepEqual(["a1", "a2", "a3"].map(label), ["Claude Code\n终端 a1", "Claude Code\n终端 a2", "fix the parser"]);
  } finally { W.terminals = []; W.panes = []; }
});

test("NLG15: a note on uncommitted changes is sent with the line where its text is now, or not at all", async () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`), text = (list) => list.join("\n") + "\n";
  const edited = lines.with(9, "TEN");
  const at = async (r, group = "unstaged") => {
    const d = new GitDiff();
    W.props = {};
    d.init({}, cx);
    d.take({ root: r.root, on: null, source: { kind: "work" }, path: "a.txt", group }, cx); await settle();
    return d;
  };
  const dialog = () => { W.props = { overlay: "o", ...W.overlays.at(-1).props }; const d = new GitDiff(); d.init({}, cx); return d.notes; };
  W.exec = async (cmd, args, opts) => (args[0]?.endsWith("agent-send.mjs") ? agentSend(args) : W.run(cmd, args, opts));
  W.terminals = [{ address: "a1", state: "running", cwd: "/elsewhere", title: "Claude Code", status: "idle", program: { key: "claude", agent: true } }];
  W.real = { a1: IDLE };
  try {
    // `mark`: the line that has the note's mark in the diff, which shows the index for a staged file.
    for (const [what, group, before, after, line, mark = line] of [
      ["nothing changed", "unstaged", null, null, 10],
      ["lines came above it", "unstaged", null, (r) => r.put("a.txt", text(["new", "new", ...edited])), 12],
      ["the line after it was edited", "unstaged", null, (r) => r.put("a.txt", text(["new", ...edited.with(10, "ELEVEN")])), 11],
      ["it was staged, and lines came above it", "staged", (r) => r.git("add", "a.txt"), (r) => r.put("a.txt", text(["new", ...edited])), 11, 10],
      ["it was committed, and lines came above it", "unstaged", null, (r) => { r.git("commit", "-qam", "x"); r.put("a.txt", text(["new", ...edited])); }, 11, null],
      ["the line itself was edited", "unstaged", null, (r) => r.put("a.txt", text(lines.with(9, "OTHER"))), null],
      ["the change was taken back", "unstaged", null, (r) => r.put("a.txt", text(lines)), null],
      ["it is there twice now", "unstaged", null, (r) => r.put("a.txt", text(["new", ...edited, "line 9", "TEN", "line 11"])), null],
    ]) {
      const r = repo((who, put) => { if (who === "base") put("a.txt", text(lines)); });
      W.folder = r.root; W.shared = {}; W.overlays = []; W.typed = [];
      r.put("a.txt", text(edited));
      before?.(r);
      const d = await at(r, group);
      d.noteLine(d.getRows(d.doc, false).find((row) => row.kind === "+"), false);
      const note = dialog();
      note.input.type("why?");
      note.save(cx, false);
      after?.(r);
      const seen = await at(r, group);
      seen.render(cx);
      assert.deepEqual([...seen._lineNoteCounts ?? []], mark ? [[`new${mark}`, 1]] : [], `${what}: its mark in the diff`);
      seen.reviewNotes();
      const list = dialog();
      list.render(cx); await settle();
      if (line) {
        await click(list.render(cx), "send-agent");
        assert.match(W.typed[0][1], new RegExp(`\`a\\.txt:${line}\` \\(added/new\\)\\n> TEN\\nwhy\\?`), what);
      } else {
        assert.equal(find(list.render(cx), "send-agent").click, null, `${what}: it can't be sent`);
        assert.match(words(list.render(cx)), /已过期[^]*why\?/, `${what}: said, and the text is still there`);
      }
    }
  } finally { W.exec = null; W.terminals = []; }
});

// A linked worktree of a repository, and the two places a person removes one from. Each has what it
// says (`says`), its red button (`go`), and what it told afterwards (`error`).
function worktree(r, ...how) {
  const at = `${r.root}-wt`;
  assert.equal(r.git("worktree", "add", "-q", ...how, at).status, 0);
  const put = (file, text = "x\n") => { fs.mkdirSync(path.dirname(path.join(at, file)), { recursive: true }); fs.writeFileSync(path.join(at, file), text); };
  return { at, put, git: (...args) => r.git("-C", at, ...args), there: () => fs.existsSync(at) };
}
const choose = (menu, label) => {
  const rows = (function deep(k) { return k?.node?.click ? [k.node] : (k?.node?.kids ?? []).flatMap(deep); })(menu);
  rows.find((n) => n.kids.some((k) => words(k) === label)).click({}, cx);
};
async function cleanupDialog(r, w) {
  W.props = { mode: "worktree-close", folder: w.at, space: "sp-wt", overlay: "o" };
  const d = new Orchestrator();
  d.init({}, cx); await settle();
  const view = () => d.renderWorktreeClose(W.theme, cx);
  return { says: () => words(view()), error: () => d.error ?? "", go: () => click(view(), "ao-wt-rm"), can: () => Boolean(find(view(), "ao-wt-rm").click), tick: () => click(view(), "ao-wt-force") };
}
async function panelMenu(r, w, label = "移除 Worktree…") {
  const p = await panel(r.root);
  const item = p.worktrees.find((x) => x.path === w.at);
  W.shared = {}; W.overlays = [];
  W.props = { overlay: "m", menu: { ...p.about(), remotes: [], kind: "worktree", ...item } };
  const menu = new Menu(); menu.init(cx);
  choose(menu.render(), label);
  let dialog = W.overlays.at(-1)?.props ?? null;
  const carryOut = async () => {
    const asked = W.shared["git-panel.request"]; W.shared = {}; W.overlays = []; p.note = null;
    if (asked) { p.ask(asked, cx); await settle(); }
    dialog = W.overlays.at(-1)?.props ?? null;
  };
  if (!dialog) await carryOut();
  const view = () => { W.props = { overlay: "c", ...dialog }; const c = new Confirm(); c.init(cx); return c.render(); };
  return {
    says: () => dialog ? words(view()) : "", error: () => p.note?.error ?? "", asks: () => Boolean(dialog),
    go: async () => { await click(view(), "yes"); await carryOut(); },
    enter: async () => { view().node.key({ key: "enter" }, cx); await carryOut(); },
  };
}

test("NLG11: a worktree with files git ignores is not called clean, and the dialog lists each before it deletes them", async () => {
  const r = repo((who, put) => { if (who === "base") put(".gitignore", ".env*\n*.db\nnode_modules/\ndist/\n"); });
  const real = [".env", "本地 1.db", "node_modules/", "dist/"];
  for (const open of [cleanupDialog, panelMenu]) {
    const w = worktree(r, "--detach");
    w.put(".env"); w.put("数据/本地 1.db"); w.put("node_modules/a/index.js"); w.put("dist/app.js");
    let d = await open(r, w);
    for (const name of real) assert.ok(d.says().split("\n").includes(name), `${open.name} lists ${name}: ${d.says()}`);
    assert.doesNotMatch(d.says(), /✓ 工作区干净|保障安全/);
    assert.match(d.says(), /永久删除/);
    assert.ok(w.there());
    if (d.enter) { await d.enter(); assert.ok(w.there(), "Enter is no"); d = await open(r, w); }

    // Something more to lose since the dialog opened: it asks again and shows it.
    w.put(".env.local");
    await d.go();
    assert.ok(w.there(), `${open.name}: what was not shown is not deleted`);
    assert.match(d.says(), /\.env\.local/);
    await d.go();
    assert.equal(w.there(), false, d.error());
  }

  // Nobody who can't show the list may take such a worktree for one that can go.
  const info = { exists: true, isWorktree: true, isLinked: true, top: "/w", branch: "", commits: [], changes: [], ignored: [] };
  assert.equal(evaluateWorktreeCleanup(info).allowed, true);
  assert.equal(evaluateWorktreeCleanup({ ...info, ignored: [".env"] }).allowed, false);
});

test("NLG11: Remove worktree in the menu of a space opens the dialog that lists what is lost", async () => {
  const r = repo(), w = worktree(r, "--detach");
  const { default: Mod } = await import("../overlay/mods/menu-names/main.js");
  W.folder = w.at; W.props = { overlay: "m", tab: "space", target: { id: "s1" } }; W.shared = {}; W.overlays = [];
  const menu = new Mod(); menu.init({}, cx); await settle();
  choose(menu.render(cx), "Remove worktree");
  const { mode, space, folder } = W.shared["agent-orchestrator.open"] ?? {};
  assert.deepEqual([mode, space, folder, W.overlays], ["worktree-close", "s1", w.at, []]);
});

test("NLG12: a worktree with nothing to lose goes at one yes, one with uncommitted work only when forced, and one whose folder is gone still goes", async () => {
  const r = repo();
  r.git("config", "status.showUntrackedFiles", "no"); // git itself then deletes a new file without a word
  let w = worktree(r, "--detach");
  let d = await cleanupDialog(r, w);
  assert.match(d.says(), /✓ 工作区干净/);
  await d.go();
  assert.equal(w.there(), false, d.error());

  w = worktree(r, "--detach");
  d = await panelMenu(r, w);
  assert.match(d.says(), /没有会丢失的内容/);
  await d.go();
  assert.equal(w.there(), false, d.error());

  w = worktree(r, "--detach");
  w.put("new file.txt");
  d = await cleanupDialog(r, w);
  assert.match(d.says(), /new file\.txt/);
  assert.equal(d.can(), false, "not before the tick for it");
  d = await panelMenu(r, w);
  assert.equal(d.asks(), false);
  assert.match(d.error(), /1 项改动未提交/);
  d = await panelMenu(r, w, "强制移除 Worktree (-f)…");
  assert.match(d.says(), /new file\.txt/);
  assert.ok(w.there());
  await d.go();
  assert.equal(w.there(), false, d.error());

  w = worktree(r, "--detach");
  w.put("new file.txt");
  d = await cleanupDialog(r, w);
  await d.tick(); await d.go();
  assert.equal(w.there(), false, d.error());

  w = worktree(r, "--detach");
  fs.rmSync(w.at, { recursive: true });
  d = await panelMenu(r, w);
  await d.go();
  assert.doesNotMatch(r.git("worktree", "list").out, /-wt/, d.error());
});

test("NLG12b: a worktree with submodules or a lock goes when forced, after the person has read what is in them and why it is locked", async (t) => {
  const lib = repo(), r = repo(), file = ["-c", "protocol.file.allow=always"], limits = [];
  W.exec = (cmd, args, opts) => { if (args.includes("remove")) limits.push(opts.timeout); return W.run(cmd, args, opts); };
  t.after(() => { W.exec = null; });
  r.git(...file, "submodule", "add", "-q", lib.root, "my lib"); r.git("commit", "-qm", "a submodule");
  const populated = () => { const w = worktree(r, "--detach"); assert.equal(w.git(...file, "submodule", "update", "-q", "--init").status, 0); return w; };
  // Nothing to lose, but git wants to be forced.
  let w = populated(), d = await cleanupDialog(r, w);
  assert.match(d.says(), /没有会丢失的文件或提交[^]*里面有子模块，Git 只肯强制清理/);
  assert.equal(d.can(), false, "not before the tick for it");
  await d.tick(); await d.go();
  assert.equal(w.there(), false, d.error());
  w = populated(); d = await panelMenu(r, w);
  assert.match(d.error(), /没有移除.*子模块.*强制移除/);
  d = await panelMenu(r, w, "强制移除 Worktree (-f)…");
  assert.match(d.says(), /没有会丢失的内容/);
  await d.go();
  assert.equal(w.there(), false, d.error());

  // Work that is in a submodule only.
  for (const open of [cleanupDialog, panelMenu]) {
    w = populated();
    const sub = (...args) => w.git("-C", path.join(w.at, "my lib"), "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args);
    w.put("my lib/src/app.js", "stashed\n"); sub("stash", "push", "-q", "-m", "put aside");
    w.put("my lib/new.js"); sub("add", "."); sub("commit", "-qm", "not pushed yet"); w.put("my lib/untracked.js");
    d = await open(r, w, "强制移除 Worktree (-f)…");
    for (const name of ["not pushed yet", "On (no branch): put aside", "untracked.js"]) assert.ok(d.says().split("\n").includes(name), `${open.name} lists ${name}: ${d.says()}`);
    if (d.tick) { assert.equal(d.can(), false); await d.tick(); }
    await d.go();
    assert.equal(w.there(), false, d.error());
  }

  // Locked: why, and gone with one yes.
  for (const open of [cleanupDialog, panelMenu]) {
    w = worktree(r, "--detach");
    r.git("worktree", "lock", "--reason", "an agent works here (pid 1)", w.at);
    if (open === panelMenu) {
      d = await open(r, w);
      assert.match(d.error(), /没有移除：已锁定（an agent works here \(pid 1\)）。先解锁/);
    }
    d = await open(r, w, "强制移除 Worktree (-f)…");
    assert.match(d.says(), /已锁定.*an agent works here \(pid 1\).*可能有人或程序/);
    if (d.tick) { assert.equal(d.can(), false); await d.tick(); }
    await d.go();
    assert.equal(w.there(), false, d.error());
  }
  assert.ok(limits.length >= 6 && limits.every((ms) => ms >= 600000), `cut off, git leaves half a folder: ${limits}`);
});

test("NLG13: commits that only a worktree without a branch has are named before it goes, also in the bulk cleanup", async () => {
  const r = repo();
  const subjects = ["feat: a/b only here", "修复 half of it"];
  const commit = (w, m) => assert.equal(w.git("commit", "-q", "--allow-empty", "-m", m).status, 0);
  const detached = () => { const w = worktree(r, "--detach"); for (const m of subjects) commit(w, m); return w; };
  const named = (d, w, what) => {
    const lines = d.says().split("\n"), short = w.git("log", "--format=%h", "-2").out.trim().split("\n");
    for (const x of [...subjects, ...short]) assert.ok(lines.includes(x), `${what} names ${x}: ${d.says()}`);
    assert.match(d.says(), /先建分支/, "and how to keep them");
    assert.doesNotMatch(d.says(), /✓ 工作区干净|没有会丢失的内容/);
  };
  const listed = () => r.git("worktree", "list").out.includes("-wt");

  let w = detached(), d = await cleanupDialog(r, w);
  named(d, w, "the cleanup dialog");
  assert.equal(d.can(), false, "like uncommitted work: not before the tick for it");
  await d.tick();
  commit(w, "after the dialog opened");
  await d.go();
  assert.ok(w.there(), "what was not shown is not dropped");
  assert.match(d.says(), /after the dialog opened/);
  await d.go();
  assert.equal(w.there(), false, d.error());

  w = detached(); d = await panelMenu(r, w);
  named(d, w, "the panel");
  await d.enter(); assert.ok(w.there(), "Enter is no");
  d = await panelMenu(r, w); await d.go();
  assert.equal(w.there(), false, d.error());

  // The folder is gone and git still knows the commits: this is the last moment to keep them.
  for (const label of ["移除 Worktree…", "清理失效 Worktree (prune)"]) {
    w = detached();
    const short = w.git("log", "--format=%h", "-2");
    fs.rmSync(w.at, { recursive: true });
    d = await panelMenu(r, w, label);
    assert.ok(d.asks(), `${label} asks`);
    named(d, { git: () => short }, label);
    await d.enter(); assert.ok(listed(), "Enter is no");
    d = await panelMenu(r, w, label); await d.go();
    assert.equal(listed(), false, d.error());
  }

  // Git before 2.31 doesn't mark the ones whose folder is gone. What it can't say is not dropped.
  w = detached(); fs.rmSync(w.at, { recursive: true });
  W.exec = async (...a) => { const x = await W.run(...a); return { ...x, stdout: x.stdout.replace(/^prunable.*\n/gm, "") }; };
  try {
    d = await panelMenu(r, w, "清理失效 Worktree (prune)");
    assert.match(d.error(), /没有清理/);
    assert.ok(listed());
  } finally { W.exec = null; }
  r.git("worktree", "prune");

  // Kept by a branch, a tag or a remote: nothing is lost and nothing is asked twice.
  for (const keep of [["branch", "keep"], ["tag", "v1"], ["update-ref", "refs/remotes/origin/pr"]]) {
    w = detached();
    r.git(...keep, w.git("rev-parse", "HEAD").out.trim());
    d = await cleanupDialog(r, w);
    assert.match(d.says(), /✓ 工作区干净/, keep[0]);
    fs.rmSync(w.at, { recursive: true });
    d = await panelMenu(r, w, "清理失效 Worktree (prune)");
    assert.equal(d.asks(), false, keep[0]);
    assert.equal(listed(), false, d.error());
    r.git(...(keep[0] === "update-ref" ? ["update-ref", "-d", keep[1]] : [keep[0], "-D", keep[1]]));
  }
  w = worktree(r, "-b", "topic"); commit(w, "on a branch");
  d = await cleanupDialog(r, w);
  assert.match(d.says(), /✓ 工作区干净/);
  await d.go(); assert.equal(w.there(), false, d.error());

  const info = { exists: true, isWorktree: true, isLinked: true, top: "/w", branch: "", commits: ["abc1234 x"], changes: [], ignored: [] };
  assert.equal(evaluateWorktreeCleanup(info, { ignoredSeen: true }).allowed, false, "no automatic cleanup either");
});
