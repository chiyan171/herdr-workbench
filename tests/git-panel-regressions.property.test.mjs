// What a person types in the Git panel stays with the thing it was written for.
//
// The real mod runs on real git repositories. What would reach GitHub is kept and answered here.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const W = globalThis.__gitPanel = { spaces: [], panes: [], shared: {}, props: {}, layout: {}, overlays: [], runs: [], notes: [], forge: null };
const tmp = W.home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-git-panel-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let busy = 0;
const env = { ...process.env, LC_ALL: "C", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
W.exec = async (cmd, args, opts = {}) => {
  const gh = args.findIndex((a) => /(^|\/)(gh|glab)$/.test(a));
  if (cmd !== "git" && (gh >= 0 || !["sh", "env"].includes(cmd))) {
    return W.forge && gh >= 0 ? { code: 0, stderr: "", stdout: await W.forge(args.slice(gh + 1), opts) } : { code: 127, stdout: "", stderr: `${cmd}: not found` };
  }
  busy++;
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { cwd: opts.cwd, env }), out = { stdout: [], stderr: [] };
      for (const k of ["stdout", "stderr"]) child[k].on("data", (d) => { out[k].push(d); });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out.stdout).toString(), stderr: Buffer.concat(out.stderr).toString() }));
      child.stdin.on("error", () => {});
      child.stdin.end(opts.stdin ?? "");
    });
  } finally { busy--; }
};

// An element that remembers its children and handlers, so a test can press a button by its id.
W.el = () => {
  const node = { id: null, kids: [], click: null };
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
        return self;
      };
    },
  });
  return self;
};
W.Text = class Text {
  static new(o = {}) { return Object.assign(new Text(), { text: o.value ?? "", heard: {} }); }
  on(event, fn) { this.heard[event] = fn; return true; }
  value() { return this.text; }
  type(text) { this.text = text; this.heard.change?.({}, cx); }
  // As in Herdr: this says nothing to `change`.
  set_value(text) { this.text = text; }
  selected_range() { return { start: 0, end: 0 }; }
  set_selected_range() {} replace(text) { this.type(text); } set_auto_grow() {} focus() {} blur() {} release() { return true; }
};
const cx = W.cx = {
  bind_keys() {}, notify() {}, stop_propagation() {}, open_url() {},
  focus_handle: () => ({ focus() {} }),
  sleep: () => new Promise((r) => setTimeout(r, 0)),
  timer: { every: () => ({ cancel() {} }), after: (_ms, fn) => { const t = setTimeout(() => fn(cx), 0); t.unref(); return { cancel: () => clearTimeout(t) }; } },
  spawn: (fn) => { Promise.resolve().then(() => fn(cx)); },
};
const settle = async () => { for (let calm = 0; calm < 10; calm = busy ? 0 : calm + 1) await new Promise((r) => setTimeout(r, 3)); };

const head = "const W = globalThis.__gitPanel, no = () => null;";
const kit = `${head}
  export class View { spawn(fn) { W.cx.spawn(fn); } }
  export const div = W.el, svg = W.el, image = W.el, v_flex = W.el, h_flex = W.el, v_virtual_list = (_id, n, _h, _key, rows) => W.el().children(rows({ start: 0, end: Math.min(n, 40) }));
  const wrap = { new: W.el, markdown: W.el }, handle = { new: () => ({ scroll_to_item() {}, release() {} }) };
  export const PathBuilder = wrap, Input = wrap, Textarea = wrap, Editor = wrap, TextView = wrap, Checkbox = wrap, Scrollbar = { vertical: W.el, horizontal: W.el };
  export const VirtualListScrollHandle = handle, ScrollHandle = handle, InputState = W.Text, TextareaState = W.Text, EditorState = W.Text;`;
const herdr = `${head}
  export const exec = (...a) => W.exec(...a), hc = async () => ({ code: 1, stdout: "", stderr: "" }), run = (...a) => { W.runs.push(a); }, notify = (n) => { W.notes.push(n); };
  export const spaces = () => W.spaces, panes = () => W.panes, terminals = () => [], machines = terminals, keys = terminals, agents = terminals, focused = () => ({ space: W.spaces.find((s) => s.active)?.id, tab: W.spaces.find((s) => s.active)?.tabs.find((t) => t.active)?.id });
  export const layout = () => W.layout, settings = () => ({}), props = () => W.props, checking = () => false, theme = () => new Proxy({}, { get: () => "#808080" });
  export const shared = (k) => W.shared[k] ?? null, setShared = (k, v) => { W.shared[k] = v; }, openOverlay = (o) => { W.overlays.push(o); }, closeOverlay = no;
  export const nextCommand = () => new Promise(() => {}), watchFolder = nextCommand, home = () => W.home, appHome = home, window = () => ({ active: true, visible: true, platform: process.platform === "win32" ? "windows" : "macos" });
  export const readTextFile = async () => null, writeTextFile = async () => {};`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : next(spec, ctx)) });

const kept = new Map();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, String(v)); } } });

const { default: GitPanel } = await import("../overlay/mods/git-panel/main.js");
const forgeCli = await import("../overlay/mods/git-panel/forge-cli.js");
const theme = new Proxy({}, { get: () => "#808080" });

const find = (el, id) => {
  const n = el?.node;
  if (!n) return null;
  if (n.id === id) return n;
  for (const kid of n.kids) { const hit = find(kid, id); if (hit) return hit; }
  return null;
};
let made = 0;
function repo(origin) {
  const root = path.join(tmp, `r${++made}`);
  fs.mkdirSync(root);
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8", env }).stdout.trimEnd();
  const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T"); git("config", "user.email", "t@example.invalid"); git("config", "core.autocrlf", "false");
  put("a.txt", "one\n"); git("add", "-A"); git("commit", "-q", "-m", "base");
  if (origin) git("remote", "add", "origin", origin);
  return { root, git, put };
}

// The pull request view on some repositories, and what it sent to GitHub.
async function forge(...repos) {
  const sent = [];
  const pr = (at, number) => ({ number, title: `T${number}`, body: "", state: "OPEN", headRefName: "f", baseRefName: "main", author: { login: "a" }, updatedAt: "2026-01-01T00:00:00Z", url: `https://${at.includes(".com") ? "" : "github.com/"}${at}/pull/${number}`, comments: [], reviews: [], files: [], commits: [] });
  let open = [50, 49], during = async () => {};
  W.forge = async (args) => {
    const said = args.join(" "), at = args[args.indexOf("--repo") + 1];
    if (/^pr list/.test(said)) return JSON.stringify(open.map((n) => pr(at, n)));
    if (/^pr view/.test(said)) return JSON.stringify(pr(at, Number(args[2])));
    if (/^pr (comment|review|create)/.test(said)) { sent.push(said); await during(); }
    return "[]";
  };
  W.spaces = [];
  const p = new GitPanel();
  p.init({}, cx);
  const f = p.ghForge;
  const places = [];
  for (const r of repos) places.push({ root: r.root, on: null, branch: "main", remotes: await forgeCli.readRemotes(r.root, null), onGitChanged() {} });
  const draw = (ctx) => f.render(theme, ctx, true, cx);
  const show = async (ctx, number) => {
    draw(ctx); await settle();
    if (number) { f.loadDetail(ctx, f.items.find((x) => x.number === number).key, cx); await settle(); }
    return draw(ctx);
  };
  const press = async (ctx, id) => {
    const n = find(draw(ctx), id);
    assert.ok(n?.click, `no button ${id}`);
    n.click({}, cx);
    await settle();
  };
  const act = (ctx, button) => press(ctx, `fg-${button}-${f.selectedKey}`);
  return { p, f, sent, places, draw, show, press, act, text: () => f.commentInput.value(), type: (s) => f.commentInput.type(s), list: (...n) => { open = n; }, during: (fn) => { during = fn; } };
}

test("GIT-6: a comment stays with the pull request it was written for", async () => {
  const w = await forge(repo("https://github.com/o/r.git"), repo("https://github.com/o/other.git"), repo("https://github.example.com/o/r.git"));
  const [here, other, elsewhere] = w.places, there = { ...here, on: "box" };
  await w.show(here, 50);
  w.type("For o/r #50");

  for (const [what, ctx, number] of [["another pull request", here, 49], ["the same number of another repository", other, 50], ["of another GitHub", elsewhere, 50], ["on another machine", there, 50]]) {
    await w.show(ctx, number);
    assert.equal(w.text(), "", what);
    w.sent.length = 0;
    await w.act(ctx, "rev-ap");
    assert.match(w.sent[0] ?? "", new RegExp(`^pr review ${number} --approve`), what);
    await w.act(ctx, "send-cm");
    assert.equal(w.sent.length, 1, `${what}: an empty comment is not sent`);
    assert.doesNotMatch(w.sent[0], /For o/, what);
    w.type(`mine: ${what}`);
    await w.show(here, 50);
    assert.equal(w.text(), "For o/r #50", `back from ${what}`);
    await w.show(ctx, number);
    assert.equal(w.text(), `mine: ${what}`);
  }

  await w.show(here, 50);
  w.sent.length = 0;
  await w.act(here, "send-cm");
  assert.match(w.sent[0] ?? "", /^pr comment 50 .*For o\/r #50/);
  assert.equal(w.text(), "", "sent");
});

test("GIT-6: a pull request that takes the place of another one does not get its comment", async () => {
  const w = await forge(repo("https://github.com/o/gone.git")), [here] = w.places;
  await w.show(here, 50);
  w.type("For 50");
  w.list(49); // 50 was merged by someone else
  w.f.load(here, cx, { force: true }); await settle();
  w.draw(here);
  assert.equal(w.f.selectedKey, "gh-o/gone-49");
  assert.equal(w.text(), "");
  w.list(50, 49);
  w.f.load(here, cx, { force: true }); await settle();
  await w.show(here, 50);
  assert.equal(w.text(), "For 50");
});

test("GIT-6: a comment sent while another pull request is shown is not offered again", async () => {
  const w = await forge(repo("https://github.com/o/slow.git")), [here] = w.places;
  await w.show(here, 49);
  w.type("For 49");
  for (const button of ["send-cm", "rev-ap", "rev-rc"]) {
    await w.show(here, 50);
    w.type("For 50");
    w.during(async () => { w.during(async () => {}); await w.show(here, 49); });
    await w.act(here, button);
    assert.match(w.sent.at(-1), /^pr (comment|review) 50 .*For 50/);
    await w.show(here, 49);
    assert.equal(w.text(), "For 49");
    await w.show(here, 50);
    assert.equal(w.text(), "", button);
  }
});

test("GIT-6: a new pull request's text stays with its branch when that changes under the open form", async () => {
  const w = await forge(repo("https://github.com/o/form.git")), [main] = w.places, next = { ...main, branch: "next" };
  const form = () => [w.f.createTitle.value(), w.f.createBody.value()];
  await w.show(main);
  await w.press(main, "fg-github-new");
  w.f.createTitle.type("Title of main"); w.f.createBody.type("Body of main");
  w.draw(next);
  assert.deepEqual(form(), ["next", ""]);
  await w.press(next, "fg-cr-submit-github");
  assert.match(w.sent.at(-1), /^pr create --title next /);
  assert.doesNotMatch(w.sent.at(-1), /of main/);
  await w.press(main, "fg-github-new");
  assert.deepEqual(form(), ["Title of main", "Body of main"]);
  w.f.createTitle.type("");
  w.draw(main);
  assert.equal(w.f.createTitle.value(), "", "an emptied title is not filled in again while the form is open");
  w.f.createTitle.type("Title of main");
  w.during(async () => { w.during(async () => {}); w.draw(next); });
  await w.press(main, "fg-cr-submit-github");
  assert.match(w.sent.at(-1), /^pr create --title Title of main --body Body of main/);
  await w.press(main, "fg-github-new");
  assert.deepEqual(form(), ["main", ""], "sent: the next one starts empty");
});

test("GIT-6: Approve on GitLab sends no text, so it keeps what was written", async () => {
  const w = await forge(repo("https://gitlab.com/o/r.git")), [here] = w.places, f = w.p.glForge, said = [];
  W.forge = async (args) => { said.push(args.join(" ")); return "[]"; };
  const draw = () => f.render(theme, here, true, cx);
  draw(); await settle(); // the list is read first: it is empty
  f.items = [{ key: "gl-5", number: 5, title: "MR", state: "open", repo: "gitlab.com/o/r" }];
  f.selectedKey = "gl-5";
  draw();
  f.commentInput.type("Not sent");
  find(draw(), "fg-rev-ap-gl-5").click({}, cx);
  await settle();
  assert.ok(said.some((s) => /^mr approve 5/.test(s)), said.join("\n"));
  assert.equal(f.commentInput.value(), "Not sent");
});
