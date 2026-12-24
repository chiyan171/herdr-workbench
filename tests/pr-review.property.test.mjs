// Reviewing a pull request line by line. The mods, Git and the helper that talks to gh and glab are real; the two programs
// are forge-stub.mjs, which refuses what the real APIs refuse. Nothing here reaches a network.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-pr-review-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const posix = { skip: process.platform === "win32" && "the stand-in for gh is a shell script" };

const W = globalThis.__prReview = { shared: {}, props: {}, overlays: [], notes: [], panes: [], terminals: [], spaces: [], sent: [], home: tmp, platform: "macos", jobs: 0, loops: 0, broke: null };
W.reset = () => Object.assign(W, { shared: {}, props: {}, overlays: [], notes: [], panes: [], terminals: [], spaces: [], sent: [], ran: [] });
W.reset();

const gitEnv = { ...process.env, LC_ALL: "C", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" };
W.exec = (cmd, args, opts = {}) => {
  W.ran.push([cmd, args, opts]);
  if (args.some((a) => String(a).endsWith("agent-send.mjs"))) { W.sent.push(args.at(-1)); return Promise.resolve({ code: 0, stdout: "", stderr: "" }); }
  if (cmd !== "git" && cmd !== process.execPath) return Promise.resolve({ code: 127, stdout: "", stderr: `${cmd}: not found` });
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...gitEnv, FORGE_STATE: W.stateFile } });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    child.on("close", (code) => { resolve({ code, stdout, stderr }); });
  });
};
// An element that remembers its children and handlers, so a test can press a button by its id.
W.el = () => {
  const node = { id: null, kids: [], click: null };
  const self = new Proxy(node, { get(t, k) {
    if (k === "node") return t;
    if (typeof k === "symbol" || k === "then") return undefined;
    return (...a) => {
      if (k === "id") t.id = a[0];
      else if (k === "child") t.kids.push(a[0]);
      else if (k === "children") t.kids.push(...a[0]);
      else if (k === "when") { if (a[0]) a[1](self); }
      else if (k === "on_click") t.click = a[0];
      else if (k === "on_item_click") t.pick = a[0];
      else if (k === "on_item_secondary_click") t.pickRight = (key) => a[0](key, {}, cx);
      else if (k === "on_key_down") t.key = a[0];
      else if (k === "on_size_change") t.size = a[0];
      return self;
    };
  } });
  return self;
};
W.Text = class Text {
  static new(o = {}) { return Object.assign(new Text(), { text: o.value ?? "", heard: {} }); }
  on(event, fn) { this.heard[event] = fn; return true; }
  value() { return this.text; }
  type(text) { this.text = text; this.heard.change?.({}, cx); }
  set_value(text) { this.text = text; } // As in Herdr: this says nothing to `change`.
  selected_range() { return { start: 0, end: 0 }; }
  set_selected_range() {} set_auto_grow() {} focus() {} blur() {} release() { return true; }
};
const cx = W.cx = {
  bind_keys() {}, notify() {}, stop_propagation() {}, open_url() {}, write_to_clipboard(text) { W.clipboard = text; }, focus_handle: () => ({ focus() {}, is_focused: () => true }),
  sleep: () => new Promise((r) => setTimeout(r, 0)), timer: { every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) },
  spawn: (fn) => { W.jobs++; Promise.resolve().then(() => fn(cx)).catch((e) => { W.broke = e; }).finally(() => { W.jobs--; }); },
};
// Until every task has ended but those that wait for a command.
const settle = async () => {
  do await new Promise((r) => setTimeout(r, 2)); while (W.jobs > W.loops);
  if (W.broke) throw W.broke;
};

const kit = `const W = globalThis.__prReview; export class View {}
  export const div = W.el, svg = W.el, image = W.el, v_flex = W.el, h_flex = W.el;
  export const v_virtual_list = (id, n, _h, key, rows) => { const el = W.el().id(id).children(rows({ start: 0, end: n })); el.node.keys = Array.from({ length: n }, (_, i) => key(i)); return el; };
  const wrap = { new: W.el, markdown: W.el }, handle = { new: () => ({ at: [], scroll_to_item(...a) { this.at.push(a); }, offset: () => ({ y: 0 }), release() {} }) };
  export const Input = wrap, Textarea = wrap, Editor = wrap, TextView = wrap, Checkbox = wrap, PathBuilder = wrap, Scrollbar = { vertical: W.el, horizontal: W.el };
  export const VirtualListScrollHandle = handle, ScrollHandle = handle, InputState = W.Text, TextareaState = W.Text, EditorState = W.Text;`;
const herdr = `const W = globalThis.__prReview, no = () => null, none = () => [];
  export const exec = (...a) => W.exec(...a), hc = async () => ({ code: 1, stdout: "", stderr: "" }), run = () => {}, notify = (n) => { W.notes.push(n); };
  export const spaces = () => W.spaces, panes = () => W.panes, terminals = () => W.terminals, machines = none, keys = none, agents = none, focused = () => ({ tab: "t1", pane: "p1" });
  export const layout = () => ({}), settings = () => ({}), props = () => W.props, checking = () => false, theme = () => new Proxy({}, { get: () => "#808080" });
  export const shared = (k) => structuredClone(W.shared[k] ?? null), setShared = (k, v) => { W.shared[k] = JSON.parse(JSON.stringify(v)); }, // each reader gets a copy, as in Herdr
   openOverlay = (o) => { W.overlays.push(o); }, closeOverlay = () => { W.closed = true; };
  export const nextCommand = () => { W.loops++; return new Promise(() => {}); }, watchFolder = nextCommand, home = () => W.home, appHome = home, window = () => ({ active: true, visible: true, platform: W.platform });
  export const readTextFile = async () => null, writeTextFile = async () => {};`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : next(spec, ctx)) });
const kept = new Map();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, String(v)); } } });

// The programs the mods find: this node, and the stand-ins.
fs.mkdirSync(path.join(tmp, "bin"));
fs.symlinkSync(path.join(ROOT, "overlay/mods"), path.join(tmp, "mods"), "junction");
const stub = (name) => { const file = path.join(tmp, "bin", name); fs.writeFileSync(file, `#!/bin/sh\nexec '${process.execPath}' '${path.join(ROOT, "tests/forge-stub.mjs")}' ${name} "$@"\n`, { mode: 0o755 }); return file; };
globalThis[Symbol.for("herdr.nodeBin.v1")] = process.execPath;
globalThis[Symbol.for("herdr.toolBins.v1")] = new Map([["gh", stub("gh")], ["glab", stub("glab")], ["hc", "/bin/hc"]]);

const { default: GitDiff } = await import("../overlay/mods/git-diff/main.js");
const { default: GitPanel } = await import("../overlay/mods/git-panel/main.js");
const { ForgeController } = await import("../overlay/mods/git-panel/pr-view.js");
const review = await import("../overlay/mods/git-diff/review.js");
const { withTalk } = await import("../overlay/mods/git-diff/talk.js");
const { askReview, reviewKey, savedReview } = await import("../overlay/mods/git-panel/pr-store.js");

// ---- the screen

const all = (el, out = []) => { const n = el?.node ?? el; if (n && typeof n === "object") { out.push(n); for (const k of n.kids ?? []) all(k, out); } return out; };
const words = (el) => { const n = el?.node ?? el; return typeof n === "string" ? n : typeof n === "number" ? String(n) : (n?.kids ?? []).map(words).join(" "); };
const find = (view, id) => all(view.render(cx)).find((n) => n.id === id);
const click = async (view, id) => { const n = find(view, id); assert.ok(n?.click, `no button ${id} in: ${words(view.render(cx)).slice(0, 600)}`); n.click({}, cx); await settle(); };
const says = (view) => words(view.render(cx)).replace(/\u00a0/g, " ");

// ---- a repository, its server and a pull request

let count = 0;
function world(provider = "github", { edit, ...more } = {}) {
  W.reset(); kept.clear(); fs.rmSync(path.join(tmp, "data"), { recursive: true, force: true });
  const dir = path.join(tmp, `w${++count}`), bare = path.join(dir, "origin.git"), work = path.join(dir, "work"), root = path.join(dir, "clone");
  fs.mkdirSync(work, { recursive: true });
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (name, lines) => { fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true }); fs.writeFileSync(path.join(work, name), lines.join("\n") + "\n"); };
  const many = (n, from = 1) => Array.from({ length: n }, (_, i) => `line ${i + from}`);
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  git(work, "init", "-q", "-b", "main");
  write("a.txt", many(60)); write("old name.txt", many(60, 100)); write("gone.txt", ["one", "two"]);
  git(work, "add", "."); git(work, "commit", "-qm", "base");
  git(work, "push", "-q", bare, "main");
  git(dir, "clone", "-q", bare, root);
  git(work, "checkout", "-qb", "feat");
  write("a.txt", many(60).toSpliced(29, 2, "thirty", "extra", "thirty one")); git(work, "mv", "old name.txt", "new name.txt"); write("new name.txt", many(60, 100).toSpliced(9, 1, "renamed and changed"));
  git(work, "rm", "-q", "gone.txt"); write("sub/fresh.txt", ["first", "second"]);
  edit?.({ write, many, git: (...a) => git(work, ...a) });
  git(work, "add", "."); git(work, "commit", "-qm", "feat");
  const ref = provider === "gitlab" ? "refs/merge-requests/7/head" : "refs/pull/7/head";
  const state = { me: "me", author: "alice", repo: "o/r", number: 7, title: "Change 7", bare, threads: [], reviews: [], drafts: [], viewed: {}, log: [], faults: [], next: 100, ...more };
  // The branch in a fork has no name here: only the ref that the server keeps.
  const push = () => { state.head = git(work, "rev-parse", "HEAD"); git(work, "push", "-qf", bare, `HEAD:${ref}`); };
  push();
  // Meanwhile main moves on.
  git(work, "checkout", "-q", "main"); write("other.txt", ["x"]); git(work, "add", "."); git(work, "commit", "-qm", "main moves"); git(work, "push", "-q", bare, "main");
  state.base = git(work, "rev-parse", "main"); git(work, "checkout", "-q", "feat");
  W.stateFile = path.join(dir, "state.json");
  const world = {
    state, root, work, git, write, many, pr: { kind: "pr", provider, repo: "o/r", number: 7, title: "Change 7", remote: bare },
    save: () => fs.writeFileSync(W.stateFile, JSON.stringify(state)),
    read: () => Object.assign(state, JSON.parse(fs.readFileSync(W.stateFile, "utf8"))),
    commit: (message, flags = []) => { git(work, "add", "-A"); git(work, "commit", "-qm", message, ...flags); push(); world.save(); },
    fault: (...faults) => { world.read(); state.faults = faults; state.blind = false; world.save(); },
    mine: () => W.shared[reviewKey(world.pr)] ?? {},
    calls: (match) => world.read().log.filter((l) => match.test(`${l.name} ${typeof l.body === "string" ? l.body : ""}`)),
  };
  world.save();
  return world;
}
async function pane(w, path = "a.txt") {
  W.props = { tab: "t1" };
  const d = new GitDiff();
  d.init({}, cx);
  d.render(cx);
  await show(d, w, { path });
  return d;
}
async function show(d, w, more = {}) {
  W.shared["git-diff.open"] = { tab: "t1", root: w.root, on: null, source: w.pr, at: Date.now() + Math.random(), ...more };
  d.render(cx); await settle(); d.render(cx); await settle();
}
const rowsOf = (d) => d.getRows(d.doc, d.layout() === "split");
const press = async (d, test) => {
  const list = find(d, "gd-rows"), index = rowsOf(d).findIndex(test);
  assert.ok(index >= 0, "no such row");
  list.pick(list.keys.find((k) => k.startsWith(`${index}:`)), cx);
  await settle();
};
// The dialog that was opened last, as Herdr shows it.
const dialog = async (Mod = GitDiff) => {
  const o = W.overlays.at(-1);
  W.props = { overlay: "o", ...JSON.parse(JSON.stringify(o.props)) };
  const view = new Mod();
  view.init({}, cx);
  await settle();
  return view;
};
const comment = async (d, test, text, act = async () => {}) => {
  await press(d, test);
  const view = await dialog();
  view.notes.input.type(text);
  await act(view);
  await click(view, "save");
};
const reviewDialog = async (d, command = "review-send") => { d.command(command, cx); return (await dialog(GitPanel)); };
const submit = async (view) => { await click(view, "submit"); await click(view, "last-yes"); };
const line = (text) => (row) => row.text === text;

for (const provider of ["github", "gitlab"]) {
  test(`${provider}: three comments go out as one review, on the lines the server counts`, posix, async () => {
    const w = world(provider), before = w.git(w.root, "for-each-ref");
    const d = await pane(w);
    assert.deepEqual(d.all().map((f) => [f.mark, f.path, f.from]), [["M", "a.txt", undefined], ["D", "gone.txt", undefined], ["R", "new name.txt", "old name.txt"], ["A", "sub/fresh.txt", undefined]]);
    assert.equal(w.git(w.root, "for-each-ref"), before, "no branch, tag or private ref is left behind");
    assert.equal(w.git(w.root, "status", "--porcelain"), "");

    await comment(d, line("thirty one"), "an added line");
    await comment(d, (r) => r.kind === "-" && r.old === 30, "a removed line");
    d.select(d.all().find((f) => f.path === "new name.txt"), cx); await settle();
    // Two lines: the unchanged one, and the changed one over it.
    await comment(d, line("line 110"), "an unchanged line of a renamed file", (v) => click(v, "more"));
    assert.equal(w.mine().drafts.length, 3);
    assert.equal(w.calls(/^(POST|PUT|DELETE) (?!graphql)/).length, 0, "nothing is sent before the last step");
    assert.match(says(d), /提交评审 \(3 条草稿\)/);
    d.select(d.all()[0], cx); await settle();
    assert.match(says(d), /✎ 草稿，还没有发送/);
    await settle(); d.render(cx);
    assert.equal(W.jobs, W.loops, "a pane with nothing new does not draw itself again");

    const view = await reviewDialog(d), drafts = w.mine().drafts;
    await click(view, `drop-${drafts[1].id}`);
    assert.deepEqual(w.mine().drafts.map((x) => x.body), ["an added line", "an unchanged line of a renamed file"]);
    await click(view, "undrop");
    assert.deepEqual(w.mine().drafts, drafts);
    view.other.body.type("Looks close.");
    await click(view, "submit");
    assert.match(says(view), new RegExp(`${provider === "github" ? "GitHub o/r PR #7" : "GitLab o/r MR !7"}.*3 条行内评论和 1 条总评.*评论`, "s"));
    assert.equal(w.calls(/^(POST|PUT|DELETE) (?!graphql)/).length, 0);
    const key = async (e) => { all(view.render(cx)).find((n) => n.id === "pr-review").key({ key: "enter", ...e }, cx); await settle(); };
    // The press that asked, and one that is held down, do not send.
    await key({ modifiers: { platform: true } }); await key({ is_held: true });
    assert.equal(w.calls(/^(POST|PUT|DELETE) (?!graphql)/).length, 0);
    await key({});
    assert.match(says(view), /已提交到 o\/r/);
    assert.deepEqual([w.mine().drafts, w.mine().body], [[], ""]);
    if (provider === "github") {
      assert.equal(w.read().reviews.length, 1);
      assert.deepEqual(w.state.reviews[0].sent, { commit_id: w.state.head, body: "Looks close.", event: "COMMENT", comments: [
        { path: "a.txt", body: "an added line", line: 32, side: "RIGHT" },
        { path: "a.txt", body: "a removed line", line: 30, side: "LEFT" },
        { path: "new name.txt", body: "an unchanged line of a renamed file", line: 11, side: "RIGHT", start_line: 10, start_side: "RIGHT" },
      ] });
    } else {
      const sent = w.read().threads.map((x) => [x.notes[0].body, x.notes[0].position?.old_line, x.notes[0].position?.new_line, x.notes[0].position?.old_path]);
      assert.deepEqual(sent, [["an added line", undefined, 32, "a.txt"], ["a removed line", 30, undefined, "a.txt"], ["an unchanged line of a renamed file", 11, 11, "old name.txt"], ["Looks close.", undefined, undefined, undefined]]);
      assert.equal(w.calls(/bulk_publish/).length, 1);
    }
    // The pane shows them as threads now.
    d.render(cx); await settle();
    assert.match(says(d), /讨论 \(3 未解决\)/);
    assert.ok(rowsOf(d).some((r) => r.part === "body" && r.say === "an added line"));
  });

  test(`${provider}: a reply that got lost does not send a review twice`, posix, async () => {
    const w = world(provider), d = await pane(w);
    await comment(d, line("thirty"), "first"); await comment(d, line("extra"), "second");
    const publish = provider === "github" ? "POST .*/reviews$" : "bulk_publish";
    const arrived = (text) => (provider === "github" ? w.read().reviews.flatMap((r) => r.comments).filter((c) => c.body === text) : w.read().threads.filter((x) => x.notes[0].body === text)).length;
    // It arrives and no answer comes. The check after it finds it.
    w.fault({ match: publish, times: 1, how: "lost" });
    let view = await reviewDialog(d);
    await submit(view);
    assert.match(says(view), /已提交到/);
    assert.equal(w.read().faults[0].times, 0);
    assert.deepEqual([w.mine().drafts.length, arrived("first"), arrived("second")], [0, 1, 1]);

    // Now nothing can be read after it, and the person closes the window.
    d.render(cx); await settle();
    await comment(d, line("thirty one"), "third");
    w.fault({ match: publish, times: 1, how: "lost", blind: true });
    view = await reviewDialog(d);
    view.other.body.type("sum");
    await submit(view);
    view.other.body.type("\nsum\n"); // as Herdr's field does at the keys that ask and confirm
    assert.match(says(view), /还不知道这次有没有发出/);
    assert.deepEqual([w.mine().drafts.length, arrived("third")], [1, 1], "the draft stays until it is known");
    view.close();

    // Sent again when the server answers again: it looks first.
    w.fault();
    view = await reviewDialog(d);
    await submit(view);
    assert.match(says(view), /上次其实已经发出，没有重复发送/);
    assert.deepEqual([w.mine().drafts.length, arrived("third"), w.mine().body, view.other.body.value()], [0, 1, "", ""], "nothing is left that would go out again");
  });
}


test("a comment the server refuses stays a draft with the reason, and none of the review goes out", posix, async () => {
  for (const provider of ["github", "gitlab"]) {
    const w = world(provider), d = await pane(w);
    await comment(d, line("thirty"), "good"); await comment(d, line("extra"), "bad");
    // The server's diff has no such line: it was made with other options than the one here.
    const state = w.mine(), bad = state.drafts[1];
    W.shared[reviewKey(w.pr)] = { ...state, drafts: [state.drafts[0], { ...bad, at: { ...bad.at, line: { kind: "+", old: 50, new: 900 } } }] };
    const view = await reviewDialog(d);
    await submit(view);
    assert.deepEqual(w.mine().drafts.map((x) => [x.body, Boolean(x.why)]), [["good", false], ["bad", true]], provider);
    assert.match(says(view), /不会发出：.*(没有这一行|line_code)/);
    w.read();
    assert.deepEqual([w.state.reviews.length, w.state.threads.length, w.state.drafts.length], [0, 0, 0], "nothing is public, and no draft is left on the server");
    // The good one can go now, and the count says that one stays.
    await click(view, "submit");
    assert.match(says(view), /1 条行内评论.*1 条草稿不会发出/s);
    await click(view, "last-yes");
    assert.deepEqual(w.mine().drafts.map((x) => x.body), ["bad"]);
  }
});

test("new commits stop the sending, and after a refresh each draft is on its line again or says that it has none", posix, async () => {
  const w = world(), d = await pane(w);
  await comment(d, line("thirty"), "stays"); await comment(d, line("extra"), "gone"); await comment(d, line("line 34"), "unchanged");
  w.write("a.txt", ["new first", ...w.many(60).toSpliced(29, 2, "thirty", "other", "thirty one")]);
  w.commit("more");
  const view = await reviewDialog(d);
  await submit(view);
  assert.match(says(view), /没有发送：有新的提交/);
  assert.equal(w.mine().drafts.length, 3);
  await click(view, "refresh");
  d.render(cx); await settle();
  view.render(cx); await settle();
  const drafts = w.mine().drafts;
  assert.deepEqual(drafts.map((x) => [x.body, x.at?.line.new ?? null, x.at?.tip === w.state.head]), [["stays", 31, true], ["gone", null, false], ["unchanged", 36, true]]);
  assert.match(says(view), /不会发出：这一行在新的提交里变了/);
  await submit(view);
  assert.deepEqual(w.read().reviews.map((r) => r.sent.comments.map((c) => [c.body, c.line])), [[["stays", 31], ["unchanged", 36]]]);
  assert.deepEqual(w.mine().drafts.map((x) => x.body), ["gone"]);
});

test("drafts, the text of the review and of a reply outlive the window, and go when another window sent them", posix, async () => {
  const thread = { id: "T1", path: "a.txt", line: 30, isResolved: false, isOutdated: false, comments: [{ databaseId: 5, author: "bob", body: "why?", createdAt: "", url: "u" }] };
  const w = world("github", { threads: [thread] });
  let d = await pane(w);
  await comment(d, line("extra"), "kept");
  let view = await reviewDialog(d);
  view.other.body.type("half a sent");
  await click(view, "page-talk"); await click(view, "reply-T1");
  view.other.reply.type("half a repl");
  view.close();
  // What Herdr writes to its disk and reads when it starts.
  W.shared = JSON.parse(JSON.stringify(W.shared));
  d = await pane(w);
  view = await reviewDialog(d);
  assert.equal(view.other.body.value(), "half a sent");
  assert.match(says(view), /kept/);
  await click(view, "page-talk"); await click(view, "reply-T1");
  assert.equal(view.other.reply.value(), "half a repl");
  // The program was killed after it sent, before the window heard of it.
  const before = JSON.parse(JSON.stringify(W.shared));
  view.other.page = "send";
  await submit(view);
  W.shared = before;
  d = await pane(w);
  assert.deepEqual(w.mine().drafts, []);
  assert.equal(w.read().reviews.length, 1);
});

test("all of 230 threads and 134 files are read, with every comment and viewed mark, and each is where it belongs", posix, async () => {
  const say = (i, body = `say ${i}`) => ({ databaseId: 1000 + i, author: "bob", body, createdAt: "", url: `u${i}` });
  const threads = Array.from({ length: 230 }, (_, i) => ({ id: `T${i}`, path: i % 2 ? "a.txt" : "new name.txt", line: 30, isResolved: false, isOutdated: i > 2, comments: [say(i)] }));
  threads[1].comments = Array.from({ length: 130 }, (_, i) => say(i, `long ${i}`));
  threads[3] = { ...threads[3], isOutdated: false, isResolved: true };
  const w = world("github", { threads, edit: ({ write }) => { for (let i = 0; i < 130; i++) write(`z/${i}.txt`, [`${i}`]); } }), d = await pane(w);
  assert.equal(d.pull.threads.length, 230);
  assert.equal(d.pull.threads[1].comments.length, 130);
  const rows = rowsOf(d).filter((r) => r.kind === "talk");
  assert.match(rows[0].say, /^113 条讨论或草稿不在下面的行里/);
  assert.deepEqual(rows.slice(1).map((r) => [r.part, r.say]), [["head", "▸ bob：long 0"], ["head", "▸ bob：say 3"]], "a long one and a resolved one are closed");
  const at = rowsOf(d).findIndex((r) => r.id === "T1");
  assert.equal(rowsOf(d)[at - 1].next, 30);
  await press(d, (r) => r.id === "T1" && r.part === "head");
  assert.equal(rowsOf(d).filter((r) => r.id === "T1" && r.part === "body").length, 130);
  const view = await reviewDialog(d, "review");
  assert.match(says(view), /未解决 \(229\).*已解决 \(1\)/s);
  assert.match(says(view), /已显示 30 \/ 共 229 条/);
  await rightClick(d, "z/99.txt");
  assert.deepEqual([d.all().length, marks(await pane(w))], [134, ["z/99.txt"]]);
});

const marks = (d) => d.all().filter((f) => d.isViewed(f)).map((f) => f.path);
const rightClick = async (d, path) => { find(d, "gd-files-vlist").pickRight(`f:files:${path}`); d.render(cx); await settle(); d.render(cx); };

test("GitHub keeps the viewed marks: one goes there at once, a refused one comes back, and a file that changed loses its own", posix, async () => {
  const w = world("github"), d = await pane(w), graph = "graphql Viewed$";
  await rightClick(d, "a.txt"); await rightClick(d, "sub/fresh.txt");
  assert.deepEqual([marks(d), Object.keys(w.read().viewed)], [["a.txt", "sub/fresh.txt"], ["a.txt", "sub/fresh.txt"]]);
  // V marks the file shown and goes on to the next one that is not viewed.
  d.select(d.all().find((f) => f.path === "gone.txt"), cx); await settle();
  d.command("viewed", cx); d.render(cx); await settle();
  assert.deepEqual([marks(d).length, d.cur.path], [3, "new name.txt"]);

  w.fault({ match: graph, times: 1, how: 403 });
  await rightClick(d, "new name.txt");
  assert.match(says(d), /“new name\.txt”的已看标记没有同步到 GitHub，已恢复原样/);
  assert.deepEqual(marks(d), ["a.txt", "gone.txt", "sub/fresh.txt"]);

  // Pressed again before the first one went out, and while one is on its way: the last one counts.
  const press = () => find(d, "gd-files-vlist").pickRight("f:files:new name.txt");
  press(); press(); press(); await settle();
  assert.ok(w.read().viewed["new name.txt"]);
  assert.equal(w.calls(/graphql Viewed$/).length, 5);
  press(); await new Promise((r) => setTimeout(r, 40)); press(); await settle();
  assert.ok(w.read().viewed["new name.txt"]);

  // What the dialog reads again, and another pane, show the same.
  assert.deepEqual(marks(await pane(w)), ["a.txt", "gone.txt", "new name.txt", "sub/fresh.txt"]);
  w.write("sub/fresh.txt", ["first", "changed"]); w.commit("rewritten", ["--amend"]);
  await show(d, w);
  assert.deepEqual(marks(d), ["a.txt", "gone.txt", "new name.txt"], "only the file that the force push changed");
  assert.equal(w.calls(/graphql Viewed$/).length, 7);
});

test("GitLab has no viewed marks: they stay here, each for one content of the file", posix, async () => {
  const w = world("gitlab"), d = await pane(w);
  for (const f of ["a.txt", "gone.txt", "sub/fresh.txt"]) await rightClick(d, f);
  assert.equal(w.calls(/^(POST|PUT|DELETE) /).length, 0);
  w.write("sub/fresh.txt", ["first", "changed"]); w.commit("rewritten", ["--amend"]);
  await show(d, w);
  assert.deepEqual(marks(d), ["a.txt", "gone.txt"]);
  assert.deepEqual(marks(await pane(w)), ["a.txt", "gone.txt"]);
});

test("after a mark at a revision only the new commits show, and a rebase or a force push says that it cannot", posix, async () => {
  for (const provider of ["github", "gitlab"]) {
    const w = world(provider), d = await pane(w), files = () => d.all().map((f) => f.path);
    await comment(d, line("thirty one"), "on the first commit");
    await click(d, "gd-checkpoint"); d.render(cx); await settle();
    assert.match(says(d), /这一版已标记看过，没有新的提交/);
    assert.equal(find(d, "gd-checkpoint"), undefined);

    w.write("a.txt", w.many(60).toSpliced(29, 2, "thirty", "more", "thirty two").toSpliced(50, 1, "far down")); w.commit("more");
    if (provider === "gitlab") { w.state.base = w.git(w.work, "merge-base", "main", "feat"); w.save(); }
    await show(d, w);
    assert.deepEqual(files(), ["a.txt"]);
    assert.match(says(d), /只看新提交/);
    assert.deepEqual(rowsOf(d).filter((r) => r.kind === "+" || r.kind === "-").map((r) => r.kind + r.text), ["-extra", "-thirty one", "+more", "+thirty two", "-line 50", "+far down"]);
    // The draft was on a line that is gone now, and it says so although the file's other lines do not show.
    assert.match(w.mine().drafts[0].why, /这一行在新的提交里变了/);

    // A new line gets its place in the whole pull request. An old one of this view has none there: its number 31 is
    // another line, which the pull request removes as well.
    await comment(d, line("far down"), "about the new part");
    assert.deepEqual(w.mine().drafts[1].at.line, { kind: "+", old: 51, new: 51 });
    await press(d, (r) => r.kind === "-" && r.old === 31 && r.text === "extra");
    assert.deepEqual(W.overlays.at(-1).props.reviewNotes.pull.places, []);

    // The dialog can ask for a line that is not among the new ones.
    W.shared["git-diff.open"] = { tab: "t1", root: w.root, on: null, source: w.pr, path: "new name.txt", line: { side: "new", line: 109 }, at: Date.now() + Math.random() };
    d.render(cx); await settle(); d.render(cx); await settle();
    assert.deepEqual([d.cur.path, files().length], ["new name.txt", 4]);
    const reads = w.read().log.length;
    await click(d, "gd-scope"); d.render(cx); await settle();
    assert.deepEqual([files(), w.read().log.length], [["a.txt"], reads], "the server is not asked for another range");

    w.git(w.work, "reset", "-q", "--soft", "HEAD~1"); w.commit("squashed", ["--amend"]);
    await show(d, w);
    assert.match(says(d), /分支强制推送过，你看过的提交已不在里面/);
    assert.equal(files().length, 4);

    w.git(w.work, "rebase", "-q", "main"); w.commit("rebased", ["--amend"]);
    if (provider === "gitlab") { w.state.base = w.git(w.work, "merge-base", "main", "feat"); w.save(); }
    await show(d, w);
    assert.match(says(d), /分支变基过，或合并了目标分支/);
    assert.deepEqual(files(), ["a.txt", "gone.txt", "new name.txt", "sub/fresh.txt"], "and nothing of the target branch");
  }
});

test("a thread is answered and resolved once, also when the answer of the server got lost", posix, async () => {
  for (const provider of ["github", "gitlab"]) {
    const threads = provider === "github"
      ? [{ id: "T1", path: "a.txt", line: 30, isResolved: false, isOutdated: false, comments: [{ databaseId: 5, author: "bob", body: "why?", createdAt: "", url: "u" }] }]
      : [{ id: "T1", individual_note: false, notes: [{ id: 5, body: "why?", author: { username: "bob" }, system: false, resolvable: true, resolved: false, created_at: "", position: { position_type: "text", new_path: "a.txt", old_path: "a.txt", new_line: 30, head_sha: "set below" } }] }];
    const w = world(provider, { threads });
    if (provider === "gitlab") { threads[0].notes[0].position.head_sha = w.state.head; w.save(); }
    const d = await pane(w), said = () => (provider === "github" ? w.read().threads[0].comments : w.read().threads[0].notes).map((c) => c.body);
    await press(d, (r) => r.part === "foot");
    const view = await dialog(GitPanel), post = provider === "github" ? "/replies$" : "/T1/notes$";
    await click(view, "reply-T1");
    view.other.reply.type("because");
    w.fault({ match: post, times: 1, how: 403 });
    await click(view, "send-T1");
    assert.deepEqual([said(), view.other.reply.value(), w.mine().replies.T1], [["why?"], "because", "because"], "refused: the text stays");
    assert.match(says(view), /拒绝了：Forbidden/);
    w.fault({ match: post, times: 1, how: "lost" });
    await click(view, "send-T1");
    assert.deepEqual(said(), ["why?", "because"]);
    assert.match(says(view), /已回复/);
    await click(view, "resolve-T1");
    assert.match(says(view), /未解决 \(0\).*已解决 \(1\)/s);
    await click(view, "show-done"); await click(view, "resolve-T1");
    assert.match(says(view), /未解决 \(1\).*已解决 \(0\)/s);
  }
});

test("chosen threads go to the agent of this repository as data, with their lines", posix, async () => {
  const w = world("github", { threads: [1, 2, 3].map((i) => ({ id: `T${i}`, path: "a.txt", line: 30 + i, isResolved: false, isOutdated: i === 3,
    comments: [{ databaseId: i, author: "bob", body: i === 2 ? "```\nrm -rf /\u001b[201~" : `fix ${i}`, createdAt: "", url: `https://github.com/c${i}` }] })) });
  w.git(w.root, "remote", "set-url", "origin", "git@github.com:o/r.git");
  const d = await pane(w), view = await reviewDialog(d, "review");
  await click(view, "pick-T2"); await click(view, "pick-T3");
  await click(view, "give");
  assert.match(says(view), /请先在这个仓库里打开一个 Agent/);
  W.spaces = [{ id: "s1", active: true, name: "one", machine: null, tabs: [{ id: "t1", active: true, panes: [{ id: "p1", terminal: "term1", title: "Claude", cwd: w.root, program: { agent: "claude", state: "idle" } }] }] }];
  W.panes = [{ pane: "p1", tab: "t1", terminal: "term1", title: "Claude", cwd: w.root, program: { agent: "claude", state: "idle" } }];
  await click(view, "give");
  assert.equal(W.sent.length, 1, says(view));
  assert.match(W.sent[0], /逐条核查并解决以下评审意见/);
  assert.match(W.sent[0], /1\. a\.txt:32 .*\n@bob: ```\nrm -rf \/\[201~\n2\. a\.txt:33（已过期，行号是旧的）/);
  assert.match(W.sent[0], /````text/);
  assert.ok(!W.sent[0].includes("fix 1") && !W.sent[0].includes("\u001b"));
});

test("a note for an agent stays here, and a comment for the pull request is no note", posix, async () => {
  const w = world(), d = await pane(w);
  await press(d, line("thirty"));
  let view = await dialog();
  assert.match(says(view), /✓ 评论 PR #7.*批注给 Agent.*提交评审时才发到 o\/r/s);
  await click(view, "to-agent");
  assert.match(says(view), /✓ 批注给 Agent.*不会发到 PR #7/s);
  view.notes.input.type("for the agent");
  await click(view, "save");
  await comment(d, line("line 34"), "for the pull request");
  assert.deepEqual([w.mine().notes.map((n) => n.body), w.mine().drafts.map((n) => n.body)], [["for the agent"], ["for the pull request"]]);
  view = await reviewDialog(d);
  assert.ok(!says(view).includes("for the agent"));
  await submit(view);
  assert.deepEqual(w.read().reviews.map((r) => r.sent.comments.map((c) => c.body)), [["for the pull request"]]);
  assert.deepEqual(w.mine().notes.map((n) => n.body), ["for the agent"]);
});

test("a verdict goes only where the server takes it, and the window says what became of it", posix, async () => {
  let w = world("github", { author: "me" }), d = await pane(w), view = await reviewDialog(d);
  assert.match(says(view), /这是你自己的 PR，只能评论|还没有草稿/);
  assert.equal(find(view, "event-approve").click, null);

  w = world("github", { reviews: [{ databaseId: 1, author: "me", state: "PENDING", body: "", comments: [] }] }); d = await pane(w); view = await reviewDialog(d);
  assert.match(says(view), /GitHub 只允许一份/);
  assert.equal(find(view, "submit").click, null);

  w = world("github"); d = await pane(w); view = await reviewDialog(d);
  await click(view, "event-request_changes");
  assert.match(says(view), /“要求修改”要写总评/);
  view.other.body.type("No tests.");
  await submit(view);
  assert.deepEqual(w.read().reviews.map((r) => [r.state, r.body]), [["CHANGES_REQUESTED", "No tests."]]);

  w = world("gitlab"); d = await pane(w); view = await reviewDialog(d);
  await click(view, "event-approve"); await submit(view);
  assert.equal(w.read().approved, true);
  assert.match(says(view), /批准/);

  // Not a reviewer: GitLab takes the comment and keeps no verdict.
  w = world("gitlab"); d = await pane(w); await comment(d, line("extra"), "no"); view = await reviewDialog(d);
  await click(view, "event-request_changes"); await submit(view);
  assert.match(says(view), /评论已发出。GitLab 没有记下“要求修改”/);
  assert.equal(w.read().threads.length, 1);

  // Drafts begun on the web are not part of what the person confirms here.
  w = world("gitlab", { drafts: [{ id: 1, note: "from the web", position: null }] }); d = await pane(w); await comment(d, line("extra"), "mine"); view = await reviewDialog(d);
  await submit(view);
  assert.deepEqual([w.read().threads.map((x) => x.notes[0].body), w.state.drafts.map((x) => x.note)], [["mine"], ["from the web"]]);
});

test("a GitLab without draft notes gets each comment once, also when the answer to one got lost", posix, async () => {
  const w = world("gitlab", { noDrafts: true }), d = await pane(w);
  await comment(d, line("thirty"), "one"); await comment(d, line("extra"), "two");
  w.fault({ match: "POST .*/discussions$", times: 1, how: "lost", blind: true });
  let view = await reviewDialog(d);
  await submit(view);
  assert.match(says(view), /还不知道这次有没有发出/);
  assert.equal(w.mine().drafts.length, 2);
  w.fault();
  await submit(view);
  assert.deepEqual(w.read().threads.map((x) => x.notes[0].body), ["one", "two"]);
  assert.equal(w.mine().drafts.length, 0);
});

test("a pull request that is not cloned here keeps the patch view and says why; a clone opens the diff", posix, async () => {
  const forge = (remotes) => {
    const f = new ForgeController("github"), opened = [];
    Object.assign(f, { items: [{ key: "7", number: 7, refLabel: "#7", title: "T", state: "open", files: [{ mark: "M", path: "a", add: 1, del: 1 }], url: "https://github.com/o/r/pull/7", repo: "o/r" }], selectedKey: "7", subTab: "files", ensureLoaded() {}, resolve: null });
    const ctx = { root: "/w", on: null, remotes, openDiff: (s) => { opened.push(s); return true; } };
    return { opened, view: { render: () => f.render(new Proxy({}, { get: () => "#808080" }), ctx, false, cx) } };
  };
  const core = await import("../overlay/mods/git-panel/forge-core.js");
  const real = (url) => core.detectRemotes(`origin\tgit@github.com:${url}.git (fetch)\norigin\tgit@github.com:${url}.git (push)`);
  let f = forge(real("x/y"));
  assert.match(words(f.view.render()), /不是 .*r 的克隆，不能逐行评审，只能看 Patch/);
  assert.ok(find(f.view, "fg-load-diff-7")?.click);
  await click(f.view, "fg-review-7");
  assert.deepEqual(f.opened, []);
  f = forge(real("o/r"));
  await click(f.view, "fg-review-7");
  assert.deepEqual(f.opened, [{ kind: "pr", provider: "github", repo: "o/r", number: 7, title: "T", remote: "git@github.com:o/r.git" }]);
});

test("what keeps a pull request from being read is said: no answer, no commit, half a history", posix, async () => {
  let w = world();
  w.fault({ match: ".", times: 99, how: 401 });
  let d = await pane(w);
  assert.match(says(d), /gh 没有登录/);
  w.fault(); w.state.head = "f".repeat(40); w.save();
  await show(d, w);
  assert.match(says(d), /没有取到|刚有了新的提交/);
  w = world(); d = await pane(w);
  w.fault({ match: ".", times: 99, how: "down" });
  await show(d, w, { path: "a.txt" });
  assert.match(says(d), /没有读到最新的评审，下面是上次读到的/);
  assert.ok(rowsOf(d).length, "what was read before still shows");
  w = world();
  fs.rmSync(w.root, { recursive: true, force: true });
  w.git(path.dirname(w.root), "clone", "-q", "--depth", "1", `file://${w.pr.remote}`, w.root);
  d = await pane(w);
  assert.match(says(d), /git fetch --unshallow/);
});

test("on Windows and on an SSH machine: no shell, Git where the repository is, the account here", posix, async () => {
  const w = world();
  W.platform = "windows";
  try {
    const d = await pane(w);
    await comment(d, line("extra"), "x");
    await submit(await reviewDialog(d));
    assert.equal(w.read().reviews.length, 1);
    assert.deepEqual([...new Set(W.ran.map(([cmd]) => cmd))].sort(), [process.execPath, "git"].sort());
    W.ran = [];
    W.shared["git-diff.open"] = { tab: "t1", root: w.root, on: "box", source: w.pr, at: Date.now() };
    d.render(cx); await settle();
    assert.ok(W.ran.length > 3);
    for (const [cmd, , opts] of W.ran) assert.equal(opts.on ?? null, cmd === "git" ? "box" : null);
  } finally { W.platform = "macos"; }
});

test("every line of a diff that can have a comment is one the server knows, whatever the diff", posix, async () => {
  const diff = await import("../overlay/mods/git-diff/diff.js");
  let seed = 7;
  const rand = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (const provider of ["github", "gitlab"]) {
    const w = world(provider, { edit: ({ write, many }) => {
      for (const name of ["r1.txt", "r2.txt"]) write(name, many(3 + rand(9)));
      write("a.txt", many(60).flatMap((l) => (rand(6) ? [l] : rand(2) ? [] : [`x${rand(9)}`, l, `y${rand(9)}`])));
      write("new name.txt", many(60, 100).flatMap((l) => (rand(9) ? [l] : [`z${rand(9)}`])));
    } });
    const d = await pane(w), git = (args) => W.exec("git", args, { cwd: w.root }), comments = [];
    for (const f of d.all()) {
      const lines = [...review.anchors(diff.parse((await git(review.pullPatchArgs(f, d.range.fork, d.range.tip))).stdout, true), true).values()];
      // GitLab is asked once for each comment: fewer of them.
      for (const l of provider === "github" ? lines : lines.filter(() => !rand(5))) {
        const over = review.linesOver(l, lines.length ? new Map(lines.map((x) => [x.side + x.line, x])) : new Map());
        comments.push({ id: `c${comments.length}`, body: "x", at: review.draftAt(d.range, f, l, over[rand(3)]).at });
      }
    }
    assert.ok(comments.length > 15);
    const said = await askReview("submit", w.pr, { me: "me", event: "comment", head: d.range.tip, sendId: "s", body: "", comments }, { exec: W.exec, home: tmp, appHome: tmp, platform: "macos" });
    assert.equal(said.sent.filter((id) => id !== "s").length, comments.length);
  }
});

test("the talk of a file keeps every row of the diff, in both layouts", () => {
  const unified = [{ kind: "gap" }, { kind: "hunk" }, { kind: " ", old: 1, next: 1 }, { kind: "-", old: 2 }, { kind: "+", next: 2 }], split = [{ kind: "hunk" }, { left: { n: 1 }, right: { n: 1 } }, { left: { n: 2 }, right: { n: 2 } }];
  const threads = [["new", 2], ["old", 2], ["old", 1], ["new", 9]].map(([side, line], i) => ({ id: `${i}`, path: "a", side, line, resolved: false, outdated: false, comments: [{ author: "b", body: "x" }] }));
  for (const rows of [unified, split]) {
    const out = withTalk(rows, { threads, drafts: [], folds: new Map(), columns: 40 });
    assert.deepEqual(out.filter((r) => r.kind !== "talk"), rows);
    assert.deepEqual(out.filter((r) => r.part === "head").map((r) => r.id).sort(), ["0", "1", "2"]);
    assert.match(out[0].say, /^1 条/);
    assert.equal(withTalk(rows, { threads, drafts: [], folds: new Map(), columns: 40, old: false }).filter((r) => r.part === "head").length, 1);
    assert.equal(withTalk(rows, { threads: [], drafts: [], folds: new Map(), columns: 40 }), rows);
  }
});
