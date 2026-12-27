// What a person types in the Git panel stays with the thing it was written for, and the panel works in a
// repository with many changes.
//
// The real mod runs on real git repositories. What would reach GitHub is kept and answered here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { mulberry32 } from "./fuzz-rng.mjs";

const W = globalThis.__gitPanel = { spaces: [], panes: [], shared: {}, props: {}, layout: {}, overlays: [], runs: [], notes: [], forge: null };
const tmp = W.home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-git-panel-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let busy = 0;
const env = { ...process.env, LC_ALL: "C", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
W.exec = async (cmd, args, opts = {}) => {
  if (/env-run\.mjs$/.test(args[0])) [cmd, args] = ["env", args.slice(2)]; // what it does with the account: forge-account.property.test.mjs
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
        else if (k === "on_item_click") t.pick = a[0];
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
  export const div = W.el, svg = W.el, image = W.el, v_flex = W.el, h_flex = W.el, v_virtual_list = (id, n, _h, key, rows) => { const el = W.el().id(id).children(rows({ start: 0, end: Math.min(n, 40) })); el.node.keys = () => Array.from({ length: n }, (_, i) => key(i)); return el; };
  const wrap = { new: W.el, markdown: W.el }, handle = { new: () => ({ scroll_to_item() {}, content_size: () => ({ width: 0, height: 0 }), viewport_size: () => ({ width: 0, height: 0 }), offset: () => ({ x: 0, y: 0 }), release() {} }) };
  export const PathBuilder = { stroke: W.el, fill: W.el }, Input = wrap, Textarea = wrap, Editor = wrap, TextView = wrap, Checkbox = wrap, Scrollbar = { vertical: W.el, horizontal: W.el };
  export const VirtualListScrollHandle = handle, ScrollHandle = handle, InputState = W.Text, TextareaState = W.Text, EditorState = W.Text;`;
const herdr = `${head}
  export const exec = (...a) => W.exec(...a), hc = async () => ({ code: 1, stdout: "", stderr: "" }), run = (...a) => { W.runs.push(a); }, notify = (n) => { W.notes.push(n); };
  export const spaces = () => W.spaces, panes = () => W.panes, terminals = () => [], machines = terminals, keys = terminals, agents = terminals, focused = () => ({ space: W.spaces.find((s) => s.active)?.id, tab: W.spaces.find((s) => s.active)?.tabs.find((t) => t.active)?.id });
  export const layout = () => W.layout, settings = () => ({}), props = () => W.props, checking = () => false, theme = () => new Proxy({}, { get: () => "#808080" });
  export const shared = (k) => W.shared[k] ?? null, setShared = (k, v) => { W.shared[k] = v; }, openOverlay = (o) => { W.overlays.push(o); }, closeOverlay = no;
  export const nextCommand = () => new Promise(() => {}), watchFolder = nextCommand, home = () => W.home, appHome = home, window = () => ({ active: true, visible: true, platform: W.platform ?? (process.platform === "win32" ? "windows" : "macos") });
  export const readTextFile = async () => null, writeTextFile = async () => {};`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : next(spec, ctx)) });

// As Herdr keeps them: a file for a mod's copies with the same props, as they are written, key order
// included. None for a mod without props has another name.
const stores = path.join(tmp, "data/git-panel");
const storeFile = (props) => path.join(stores, Object.keys(props ?? {}).length ? `store-${createHash("sha256").update(JSON.stringify(props)).digest("hex").slice(0, 16)}.json` : "store.json");
const readStore = (props) => { try { return JSON.parse(fs.readFileSync(storeFile(props), "utf8")); } catch { return {}; } };
const writeStore = (props, all) => { fs.mkdirSync(stores, { recursive: true }); fs.writeFileSync(storeFile(props), JSON.stringify(all)); };
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (k) => readStore(W.props)[k] ?? null, setItem: (k, v) => { writeStore(W.props, { ...readStore(W.props), [k]: String(v) }); },
} });
// Herdr gives a saved tab its props back with the keys sorted.
const sorted = (v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

const { default: GitPanel } = await import("../overlay/mods/git-panel/main.js");
const { buildChangeTree, flattenChangeTree } = await import("../overlay/mods/git-panel/tree.js");
const forgeCli = await import("../overlay/mods/git-panel/forge-cli.js");
const { sendItemToAgent } = await import("../overlay/mods/git-panel/pr-agent.js");
const { decideToolAction } = await import("../overlay/mods/tabs-names/tab-tools.js");
const theme = new Proxy({}, { get: () => "#808080" });
globalThis.window = { paint_path: W.el };

const find = (el, id) => {
  const n = el?.node;
  if (!n) return null;
  if (n.id === id) return n;
  for (const kid of n.kids) { const hit = find(kid, id); if (hit) return hit; }
  return null;
};
const text = (el) => (el?.node ? el.node.kids.map(text).join("\n") : typeof el === "string" ? el : "");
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
  const head = (number) => String(number).repeat(20);
  const pr = (at, number) => ({ number, headRefOid: head(number), title: `T${number}`, body: "", state: "OPEN", headRefName: "f", baseRefName: "main", author: { login: "a" }, updatedAt: "2026-01-01T00:00:00Z", url: `https://${at.includes(".com") ? "" : "github.com/"}${at}/pull/${number}`, comments: [], reviews: [], files: [], commits: [] });
  let open = [50, 49], during = async () => {};
  W.forge = async (args) => {
    const said = args.join(" "), at = args[args.indexOf("--repo") + 1];
    if (/^pr list/.test(said)) return JSON.stringify(open.map((n) => pr(at, n)));
    if (/^pr view/.test(said)) return JSON.stringify(pr(at, Number(args[2])));
    const verdict = /^api --hostname (\S+) (?:--method POST )?repos\/(\S+)\/pulls\/(\d+)(\/reviews -f event=(\S+) -f commit_id=(\S+) -f body=([^]*))?/.exec(said);
    if (verdict && !verdict[4]) return `${head(verdict[3])}\n`;
    if (verdict) assert.equal(verdict[6], head(verdict[3]), "for the commit that shows");
    if (verdict || /^pr comment/.test(said)) { sent.push(verdict ? `review ${verdict[3]} ${verdict[5]} ${verdict[7]}` : said); await during(); }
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
    assert.match(w.sent[0] ?? "", new RegExp(`^review ${number} APPROVE `), what);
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
    assert.match(w.sent.at(-1), /^(pr comment|review) 50 .*For 50/);
    await w.show(here, 49);
    assert.equal(w.text(), "For 49");
    await w.show(here, 50);
    assert.equal(w.text(), "", button);
  }
});

test("GIT-6b: Approve and Request Changes are for the commit that shows, and not for one that came since", async () => {
  const w = await forge(repo("https://github.com/o/r.git"), repo("https://gitlab.com/o/r.git")), [here, there] = w.places, seen = "50".repeat(20);
  const answer = W.forge;
  await w.show(here, 50);
  assert.match(text({ node: find(w.draw(here), `fg-rev-ap-${w.f.selectedKey}`) }), /Approve 5050505/);
  w.type("Looks good");
  W.forge = async (args) => (args.includes(".head.sha") ? "beef".repeat(10) : answer(args));
  for (const button of ["rev-ap", "rev-rc"]) {
    w.sent.length = 0; W.notes = [];
    await w.act(here, button);
    assert.deepEqual([w.sent, w.text()], [[], "Looks good"]);
    assert.match(W.notes.at(-1).body, /你看过的是 5050505，现在是 beefbee，有新的提交/);
  }
  W.forge = answer;
  await w.act(here, "rev-ap");
  assert.deepEqual(w.sent, ["review 50 APPROVE Looks good"]);
  await assert.rejects(forgeCli.reviewItem("github", 50, { action: "approve" }, { cwd: here.root, on: null, repo: "o/r" }), /还没有读到它的提交/);
  // GitLab compares the commit itself.
  W.forge = async (args) => { assert.equal(args[args.indexOf("--sha") + 1], seen); throw new Error("PUT approve: 409 {message: SHA does not match HEAD of source branch}"); };
  await assert.rejects(forgeCli.reviewItem("gitlab", 5, { action: "approve", sha: seen }, { cwd: there.root, on: null, repo: "gitlab.com/o/r" }), /你看过的是 5050505，有新的提交/);
});

test("GIT-6: Approve on GitLab sends the text as a comment, and keeps it when only the approval went through", async () => {
  const w = await forge(repo("https://gitlab.com/o/r.git")), [here] = w.places, f = w.p.glForge, said = [];
  let refuse = "";
  W.forge = async (args) => {
    const line = args.join(" ");
    said.push(line);
    if (refuse && line.startsWith(refuse)) throw new Error("503 from GitLab");
    return "[]";
  };
  const draw = () => f.render(theme, here, true, cx);
  draw(); await settle(); // the list is read first: it is empty
  const approve = async (text) => {
    f.items = [{ key: "gl-5", number: 5, title: "MR", state: "open", repo: "gitlab.com/o/r", headSha: "c0ffee" }];
    f.selectedKey = "gl-5";
    draw();
    f.commentInput.type(text);
    said.length = 0; W.notes = [];
    find(draw(), "fg-rev-ap-gl-5").click({}, cx);
    await settle();
    return said.filter((s) => /^mr (approve|note) 5/.test(s)).map((s) => s.split(" -R ")[0]);
  };
  assert.deepEqual(await approve("Looks good"), ["mr approve 5 --sha c0ffee", "mr note 5 -m Looks good"]);
  assert.equal(f.commentInput.value(), "", "sent, so it is not offered again");
  assert.match(W.notes[0].title, /成功/);

  refuse = "mr note";
  await approve("Not lost");
  assert.equal(f.commentInput.value(), "Not lost");
  assert.equal(W.notes.length, 1);
  assert.match(W.notes[0].title, /已批准.*评论没有发出/);
  assert.match(W.notes[0].body, /503 from GitLab/);

  refuse = "mr approve";
  assert.deepEqual(await approve("Kept too"), ["mr approve 5 --sha c0ffee"]);
  assert.equal(f.commentInput.value(), "Kept too");
  assert.equal(W.notes[0].level, "error");
});

// gh and glab as one program: it answers with the first of `answers` whose pattern its arguments match.
const cli = path.join(tmp, "forge-stub");
fs.writeFileSync(cli, `#!${process.execPath}
const said = process.argv.slice(2).join(" "), hit = JSON.parse(require("node:fs").readFileSync(__filename + ".json", "utf8")).find(([re]) => new RegExp(re).test(said));
process.stdout.write(hit?.[1] ?? "[]"); process.exitCode = hit ? hit[2] ?? 0 : 1;
`, { mode: 0o755 });

// A pull request on screen, agents in some folders (`at`: { root, on }), and what each agent was sent.
async function withAgents(r, item, at, answers = []) {
  const w = await forge(r), [here] = w.places, f = item.provider === "gitlab" ? w.p.glForge : w.f, real = w.exec ?? W.exec, sent = [], ran = [];
  fs.writeFileSync(`${cli}.json`, JSON.stringify(answers));
  const draw = () => f.render(theme, here, true, cx);
  W.forge = async () => "[]";
  draw(); await settle(); // the list is read first: it is empty
  W.exec = async (cmd, args, opts) => {
    if (args[0]?.endsWith("agent-send.mjs")) { sent.push({ to: args[4], text: args[5] }); return { code: 0, stdout: "", stderr: "" }; }
    ran.push([cmd, ...args].join(" "));
    const stub = (a) => (/(^|\/)(gh|glab)$/.test(a) ? cli : a);
    if (stub(cmd) === cli) return real("env", [cli, ...args], opts);
    return real(cmd, args.map(stub), opts);
  };
  W.spaces = at.map(({ root, on = null }, i) => ({ id: `s${i}`, name: `Space ${i}`, folder: root, machine: on, active: i === 0, tabs: [{ id: `t${i}`, name: `Tab ${i}`, active: true }] }));
  W.panes = at.map(({ root, shell }, i) => ({ pane: `p${i}`, tab: `t${i}`, terminal: `x${i}`, cwd: root, title: `Agent ${i}`, status: shell ? null : "idle", program: { agent: !shell, shell: Boolean(shell), name: "Claude" } }));
  W.notes = [];
  f.items = [{ refLabel: `#${item.number}`, title: "T", state: "open", ciState: "fail", author: "a", sourceBranch: "x", targetBranch: "main", updatedAt: "2026-01-01T00:00:00Z", files: [], discussions: [], ...item }];
  f.selectedKey = item.key;
  const press = async (id) => { const n = find(draw(), id); assert.ok(n?.click, `no button ${id}`); n.click({}, cx); await settle(); };
  return { f, draw, press, sent, ran, done: () => { W.exec = real; W.spaces = []; W.panes = []; W.platform = null; } };
}
const pull = { provider: "github", key: "gh-o/app-7", number: 7, repo: "o/app", url: "https://github.com/o/app/pull/7" };

test("PRA1: a pull request goes only to an agent in its own repository, on its own machine", async () => {
  const app = repo("https://github.com/o/app.git"), other = repo("https://github.com/o/other.git"), clone = repo("git@github.com:O/App.git"), fork = repo("https://github.com/me/app.git");
  fork.git("remote", "add", "upstream", "https://github.com/o/app.git");
  const tree = { root: `${app.root}-tree` };
  app.git("worktree", "add", "-q", "--detach", tree.root);
  fs.mkdirSync(path.join(app.root, "src"));
  for (const [what, at, to] of [
    ["the other project's agent is the one in front", [other, app], "x1"],
    ["a subfolder", [other, { root: path.join(app.root, "src") }], "x1"],
    ["a worktree", [other, tree], "x1"],
    ["another clone", [other, clone], "x1"],
    ["a fork that knows it", [other, fork], "x1"],
    ["a shell in it, an agent elsewhere", [{ root: app.root, shell: true }, other], null],
    ["the same folder on another machine", [{ root: app.root, on: "box" }], null],
    ["no agent at all", [], null],
  ]) {
    for (const button of ["fg-ag-rev-gh-o/app-7", "fg-ag-ci-gh-o/app-7"]) {
      const w = await withAgents(app, pull, at);
      try {
        await w.press(button);
        assert.deepEqual(w.sent.map((s) => s.to), to ? [to] : [], what);
        assert.equal(W.notes.length, 1, what);
        if (to) assert.match(W.notes[0].body, /Agent 1 · Space 1/, `${what}: says who has it`);
        else assert.match(W.notes[0].body, /没有发送.*请先/, `${what}: says what to do`);
      } finally { w.done(); }
    }
  }
});

test("PRA2: with several agents in the repository the person picks one, and nothing is sent before", async () => {
  const app = repo("https://github.com/o/app.git"), other = repo("https://github.com/o/other.git"), tree = { root: `${app.root}-tree` };
  app.git("worktree", "add", "-q", "--detach", tree.root);
  const w = await withAgents(app, pull, [app, other, tree]);
  try {
    await w.press("fg-ag-rev-gh-o/app-7");
    assert.deepEqual([w.sent, W.notes], [[], []]);
    const card = find(w.draw(), "fg-ap-card-github");
    assert.deepEqual(text({ node: card }).match(/Agent \d/g), ["Agent 0", "Agent 2"]);
    await w.press("fg-ap-1");
    assert.deepEqual(w.sent.map((s) => s.to), ["x2"]);
    assert.equal(find(w.draw(), "fg-ap-card-github"), null);
    assert.match(W.notes[0].body, /Agent 2/);
  } finally { w.done(); }
});

test("PRA2b: two agents of one name are told apart by their tab, and in one tab by their terminal", async () => {
  const app = repo("https://github.com/o/app.git");
  const w = await withAgents(app, pull, [app, app, app]);
  W.panes = W.panes.map((p, i) => ({ ...p, title: "Claude", tab: `t${Math.min(i, 1)}` }));
  try {
    await w.press("fg-ag-rev-gh-o/app-7");
    const names = text({ node: find(w.draw(), "fg-ap-card-github") }).split("\n").filter((s) => s.includes(" · "));
    assert.deepEqual(names.map((s) => s.slice(0, s.lastIndexOf(" · "))), ["Space 0 · Tab 0", "终端 x1 · Space 1 · Tab 1", "终端 x2 · Space 1 · Tab 1"]);
    await w.press("fg-ap-2");
    assert.deepEqual(w.sent.map((s) => s.to), ["x2"]);
    assert.match(W.notes[0].body, /Claude · 终端 x2 · Space 1 · Tab 1/);
  } finally { w.done(); }
});

test("PRA2c: a tab without a name of its own is called by its place in the row", async () => {
  const { withPlaces } = await import("../overlay/mods/git-panel/agent-targets.js");
  const tabs = [{ id: "a", name: "2", named: false, index: 2 }, { id: "b", name: "review", named: true, index: 3 }];
  const placed = withPlaces([{ address: "x1", title: "Claude" }, { address: "x2", title: "Claude" }], [{ name: "demo", tabs }], [{ terminal: "x1", tab: "a" }, { terminal: "x2", tab: "b" }]);
  assert.deepEqual(placed.map((a) => a.place), ["demo · 标签 2", "demo · review"]);
});

test("PRA3: the agent that fixes CI gets the names, the links and the end of the logs", async () => {
  const log = `\u001b[31mfirst line\u001b[0m\n${"noise\n".repeat(9000)}AssertionError: boom\n`;
  const gh = await withAgents(repo("https://github.com/o/app.git"), { ...pull, checks: [
    { name: "ci / test", state: "fail", url: "https://github.com/o/app/actions/runs/11/job/22" },
    { name: "ci / lint", state: "pass", url: "https://github.com/o/app/actions/runs/11/job/23" },
    { name: "Vercel", state: "fail", url: "https://vercel.example/x" },
  ] }, [], [["^run view --job 22 --repo github.com/o/app --log-failed$", log]]);
  try {
    W.spaces = [{ id: "s", name: "S", active: true, machine: null, tabs: [{ id: "t" }] }];
    W.panes = [{ pane: "p", tab: "t", terminal: "x", cwd: tmp, title: "A", status: "idle", program: { agent: true } }];
    W.panes[0].cwd = gh.f.lastCtx.root;
    await gh.press("fg-ag-ci-gh-o/app-7");
    const said = gh.sent[0].text;
    assert.match(said, /1\. ci \/ test https:\/\/github\.com\/o\/app\/actions\/runs\/11\/job\/22\n[^]*AssertionError: boom\n/);
    assert.match(said, /2\. Vercel https:\/\/vercel\.example\/x/);
    assert.doesNotMatch(said, /ci \/ lint|first line|\u001b/);
    assert.ok(said.length < 11000, `${said.length} characters`);
    assert.match(W.notes[0].title, /成功$/);

    fs.writeFileSync(`${cli}.json`, "[]"); W.notes = []; // gh can't read it any more
    await gh.press("fg-ag-ci-gh-o/app-7");
    assert.match(gh.sent[1].text, /ci \/ test https:[^]*没有读到失败日志/);
    assert.match(W.notes[0].title, /没有读到 CI 日志/);
  } finally { gh.done(); }

  const at = "https://gitlab.example.com/team/sub/app", job = (id, name, more) => ({ id, name, stage: "test", web_url: `${at}/-/jobs/${id}`, ...more });
  const r = repo(`${at}.git`), gl = await withAgents(r, { provider: "gitlab", key: "gl-5", number: 5, repo: "gitlab.example.com/team/sub/app", url: `${at}/-/merge_requests/5`,
    checks: [{ name: "Pipeline #9", state: "fail", url: `${at}/-/pipelines/9` }] }, [r], [
    ["^api --hostname gitlab.example.com projects/team%2Fsub%2Fapp/pipelines/9/jobs\\?", JSON.stringify([job(1, "unit"), job(2, "flaky", { allow_failure: true })])],
    ["^api --hostname gitlab.example.com projects/team%2Fsub%2Fapp/jobs/1/trace$", "exit status 3\n"],
  ]);
  try {
    await gl.press("fg-ag-ci-gl-5");
    assert.match(gl.sent[0].text, /1\. test \/ unit https:\/\/gitlab\.example\.com\/team\/sub\/app\/-\/jobs\/1\nexit status 3/);
    assert.doesNotMatch(gl.sent[0].text, /flaky/);
    fs.writeFileSync(`${cli}.json`, "[]");
    await gl.press("fg-ag-ci-gl-5");
    assert.match(gl.sent[1].text, /1\. Pipeline #9 https:[^]*没有读到失败日志/, "the pipeline itself when its jobs can't be read");
  } finally { gl.done(); }
});

test("PRA3: on Windows the log is read without sh, with the account", async () => {
  const w = await withAgents(repo("https://github.com/o/app.git"), { ...pull, checks: [{ name: "ci", state: "fail", url: "https://github.com/o/app/actions/runs/11/job/22" }] }, []);
  const real = W.exec, asked = [];
  try {
    W.platform = "windows";
    W.exec = async (cmd, args, opts) => {
      if (/env-run\.mjs$/.test(args[0])) { asked.push(args.slice(2).join(" "), JSON.parse(fs.readFileSync(args[1], "utf8")).env); return { code: 0, stdout: "one\r\nAssertionError: boom\r\n", stderr: "" }; }
      assert.notEqual(cmd, "sh");
      return real(cmd, args, opts);
    };
    await forgeCli.saveForgeConfig({ github: { host: "github.com", token: "tok'en" } });
    await sendItemToAgent(w.f.items[0], { address: "x" }, { intent: "fix-ci", repoPath: "o/app" });
    assert.match(asked[0], /gh run view --job 22 --repo github.com\/o\/app --log-failed$/);
    assert.ok(asked[1].includes("GH_TOKEN=tok'en"));
    assert.match(w.sent[0].text, /\nAssertionError: boom\n/);
  } finally { await forgeCli.saveForgeConfig({}); w.done(); }
});

test("PRA5: an account fixed to the owner in the picker is the one its repositories use, and a click takes it back", async () => {
  const w = await forge(repo("https://github.com/acme/app.git"), repo("https://github.com/other/app.git")), [app, other] = w.places, real = W.exec, as = [];
  const profile = (id, more) => ({ id, name: `Account ${id}`, host: "github.com", token: `tok-${id}`, proxy: "http://127.0.0.1:9", username: id, ...more });
  const label = (ctx) => text(w.draw(ctx)).match(/Account \w+(?:（固定）)?/)[0];
  try {
    W.exec = async (cmd, args, opts) => {
      if (/env-run\.mjs$/.test(args[0])) as.push([/GH_TOKEN=(.*?)"/.exec(fs.readFileSync(args[1], "utf8"))[1], args[args.indexOf("--repo") + 1]]);
      return real(cmd, args, opts);
    };
    await forgeCli.saveForgeConfig({ github: { activeProfileId: "me", profiles: [profile("me"), profile("work", { defaultMergeMethod: "squash" }), profile("else", { host: "ghes.test" })] } });
    await w.show(app);
    assert.deepEqual([label(app), w.f.mergeMethod], ["Account me", "merge"]);
    await w.press(app, "fg-github-prof-pick");
    assert.match(text(w.draw(app)), /仓库 app[^]*所有者 acme/);
    assert.equal(find(w.draw(app), "fg-github-bind-1-else"), null, "an account of another server is not offered");
    as.length = 0;
    await w.press(app, "fg-github-bind-1-work");
    assert.deepEqual((await forgeCli.loadForgeConfig()).github.bindings, { "github.com/acme": "work" });
    assert.deepEqual([label(app), w.f.mergeMethod, w.f.me], ["Account work（固定）", "squash", "work"]);
    assert.ok(as.length && as.every(([token]) => token === "tok-work"), JSON.stringify(as));

    as.length = 0;
    await w.show(other);
    assert.deepEqual([label(other), w.f.mergeMethod], ["Account me", "merge"]);
    assert.ok(as.length && as.every(([token]) => token === "tok-me"), JSON.stringify(as));

    await w.show(app);
    assert.equal(label(app), "Account work（固定）");
    await w.press(app, "fg-github-pf-work"); W.notes = [];
    await w.press(app, "fg-github-prof-pick");
    await w.press(app, "fg-github-pf-me");
    assert.match(W.notes[0].body, /acme 固定用「Account work」/, "a switch says that it does not change this repository");
    await w.press(app, "fg-github-prof-pick");
    await w.press(app, "fg-github-bind-1-work");
    assert.deepEqual([(await forgeCli.loadForgeConfig()).github.bindings, label(app)], [{}, "Account me"]);
  } finally { W.exec = real; await forgeCli.saveForgeConfig({}); }
});

test("PRA4: a long diff and a long list of files say how much of them is shown", async () => {
  const files = Array.from({ length: 100 }, (_, i) => ({ path: `f${i}`, add: 1, del: 0, mark: "M" }));
  const w = await withAgents(repo("https://github.com/o/app.git"), { ...pull, files, changedFiles: 230 }, [], []);
  try {
    w.f.subTab = "files";
    for (const [length, said] of [[16000, null], [16001, /已显示 16000 \/ 共 16001 字符/]]) {
      fs.writeFileSync(`${cli}.json`, JSON.stringify([["^pr diff 7", "x".repeat(length)]]));
      await w.press("fg-load-diff-gh-o/app-7");
      const shown = text(w.draw());
      assert.match(shown, /已显示 100 \/ 共 230/);
      if (said) assert.equal(shown.match(new RegExp(said, "g")).length, 2, "above and below it");
      else assert.doesNotMatch(shown, /字符/);
      assert.equal(shown.match(/x{100,}/)[0].length, 16000);
    }
  } finally { w.done(); }
});

test("PRW1: the switch has the scheduler watch the pull request for the agent the person picks, and shows how that goes", async (t) => {
  const { createPrWatch } = await import("../overlay/mods/scheduler/pr-watch.mjs");
  const dataRoot = path.join(tmp, "data/scheduler"), id = "github%3Ao%2Fapp%3A7";
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  let trouble = "";
  const scheduler = createPrWatch({
    dataRoot, notice() {}, restarting: () => false, write: (file, value) => fs.writeFileSync(file, JSON.stringify(value)),
    run: async (_bin, args) => ({ code: 0, stderr: "", stdout: JSON.stringify(args[0] === "get" ? { address: args[2], state: "live", status: { app: "claude-code", state: "idle" }, foreground: { name: "claude" } }
      : trouble ? { ok: false, message: trouble } : { ok: true, logins: ["me"], item: { state: "open", title: "T" }, failing: [], talk: [], newest: 0 }) }),
  });
  const app = repo("https://github.com/o/app.git"), tree = { root: `${app.root}-tree` };
  app.git("worktree", "add", "-q", "--detach", tree.root);
  const w = await withAgents(app, { ...pull, repo: "O/App", key: "k" }, [app, tree]), real = W.exec, asked = [];
  W.exec = async (cmd, args, opts) => {
    if (!args[0]?.endsWith("sched-cli.mjs")) return real(cmd, args, opts);
    asked.push(args.slice(1));
    try {
      if (args[1] === "watch") await scheduler.save(JSON.parse(args[2])); else scheduler.stop(args[2]);
      return { code: 0, stdout: "{}", stderr: "" };
    } catch (e) { return { code: 1, stdout: "", stderr: `throw e\n\nError: ${e.message}\n    at x (y.mjs:1:1)\n` }; }
  };
  const shown = () => text(w.draw());
  try {
    assert.match(shown(), /盯着这个 PR: 关/);
    await w.press("fg-w-switch");
    assert.deepEqual([asked, w.sent], [[], []], "nothing begins before one is picked");
    trouble = "GitHub 登录已过期";
    await w.press("fg-w-a-1");
    assert.match(W.notes.at(-1).body, /^没有开始盯：GitHub 登录已过期$/);
    assert.match(shown(), /盯着这个 PR: 关/);

    trouble = "";
    await w.press("fg-w-switch");
    assert.match(shown(), /Agent 0\nSpace 0 · Tab 0\n+Agent 1\nSpace 1 · Tab 1/, "two of the same name can be told apart");
    await w.press("fg-w-a-1");
    assert.match(shown(), /盯着这个 PR: 开[^]*有事告诉 Agent 1 · Space 1 · Tab 1[^]*检查通过也说: 否[^]*看过/);
    const file = path.join(dataRoot, "watches", `${id}.json`), watch = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(watch.agent.terminal, "x1");
    await w.press("fg-w-pass");
    assert.match(shown(), /检查通过也说: 是/);

    // What the scheduler finds out later is read from its file when the pull request is shown again.
    fs.writeFileSync(file, JSON.stringify({ ...watch, note: "Agent 已退出，新情况还没告诉它" }));
    w.f.items.push({ ...w.f.items[0], key: "k8", number: 8 });
    w.f.selectedKey = "k8";
    assert.match(shown(), /盯着这个 PR: 关/, "another one has its own");
    w.f.selectedKey = "k";
    shown(); await settle();
    assert.match(shown(), /Agent 已退出，新情况还没告诉它/);

    W.platform = "windows";
    await w.press("fg-w-switch");
    assert.match(shown(), /盯着这个 PR: 关/);
    assert.equal(fs.existsSync(file), false);
    w.f.items[0].state = "merged";
    assert.doesNotMatch(shown(), /盯着这个 PR/);
  } finally { w.done(); }
});

// Herdr with some spaces, each on a folder with one shell in it. A Git view is drawn in the space that
// is shown: the dock, or the space's Git tab.
function app(...folders) {
  fs.rmSync(stores, { recursive: true, force: true });
  W.shared = {}; W.layout = { content: { mod: "git-panel" } };
  W.spaces = folders.map(({ root, on = null }, i) => ({ id: `s${i}`, folder: root, machine: on, active: i === 0, tabs: [{ id: `t${i}`, active: true }] }));
  W.panes = W.spaces.map((s) => ({ pane: `p-${s.id}`, tab: s.tabs[0].id, terminal: `x-${s.id}`, cwd: s.folder, program: { shell: true } }));
}
const show = (tab) => { for (const s of W.spaces) { const here = s.tabs.some((t) => t.id === tab); s.active = here; if (here) for (const t of s.tabs) t.active = t.id === tab; } };
const go = (i) => show(`t${i}`);
const drawn = async (view) => {
  if (view.tab) show(view.tab); else go(W.spaces.findIndex((s) => s.active));
  for (let i = 0; i < 2; i++) { W.props = view.props; view.p.render(cx); await settle(); }
  return view;
};
async function open(props) {
  const p = new GitPanel(), tab = props && `g${W.panes.length}`;
  if (tab) {
    W.spaces.find((s) => s.id === props.space).tabs.push({ id: tab });
    W.panes.push({ pane: `p-${tab}`, tab, mod: "git-panel" });
    show(tab);
  }
  W.props = props;
  p.init({}, cx);
  return drawn({ p, props, tab });
}
const dock = () => open(undefined);
// What the title bar asks for, with the shell in `cwd`.
function tabProps(i = 0, cwd = W.spaces[i].folder) {
  const space = W.spaces[i], focus = { pane: `p-${space.id}`, tab: space.tabs[0].id, cwd };
  return decideToolAction({ kind: "git", space, selectedTabId: focus.tab, panesByTab: new Map(), allPanes: W.panes, focus, fileTabs: {}, toolTabs: {} }).props;
}
// The app quits and starts: shared state and the stores are on disk, and a tab has its props back.
async function restart(...views) {
  for (const v of views) { W.props = v.props; await v.p.close(); }
  await settle();
  W.shared = JSON.parse(JSON.stringify(W.shared));
  return (props) => open(sorted(props));
}
const write = async (view, text) => { W.props = view.props; view.p.input.type(text); await drawn(view); };
const says = (view) => [view.p.input.value(), view.p.message];
const both = (text) => [text, text];

test("GIT-4: a commit message is still there after a restart, wherever the Git tab came from", async () => {
  const r = repo();
  r.put("src/b.txt", "new\n");
  for (const [what, on, make] of [
    ["the dock", null, () => undefined],
    ["the title bar", null, () => tabProps()],
    ["a shell in a subfolder", null, () => { W.panes[0].cwd = path.join(r.root, "src"); return tabProps(0, W.panes[0].cwd); }],
    ["another machine", "box", () => tabProps()],
  ]) {
    app({ root: r.root, on });
    const view = await open(make());
    assert.equal(view.p.root, r.root, what);
    await write(view, `from ${what}`);
    view.p.remember("mainTab", "github"); await drawn(view);
    const again = await (await restart(view))(view.props);
    assert.deepEqual(says(again), both(`from ${what}`), what);
    assert.equal(again.p.mainTab, "github", `${what}: the view's own settings`);
    await write(again, "changed after it");
    assert.deepEqual(says(await (await restart(again))(again.props)), both("changed after it"), `${what}, twice`);
  }
});

test("GIT-17: every Git view of a repository has the same message", async () => {
  const r = repo();
  r.put("src/b.txt", "new\n");
  app(r, r);
  const side = await dock(), tab = await open(tabProps());
  await write(tab, "from the tab");
  assert.deepEqual(says(await drawn(side)), both("from the tab"));
  await write(side, "from the dock");
  assert.deepEqual(says(await drawn(tab)), both("from the dock"));
  assert.deepEqual(says(await open(tabProps(0, path.join(r.root, "src")))), both("from the dock"), "a tab opened from a subfolder");
  go(1);
  assert.deepEqual(says(await open(tabProps(1))), both("from the dock"), "a tab of another space on the same repository");
  go(0);

  W.props = side.props; side.p.commit(cx); await settle();
  assert.equal(r.git("log", "-1", "--format=%s"), "from the dock");
  for (const v of [side, tab]) assert.deepEqual(says(await drawn(v)), both(""), "committed: gone in both");

  // Written in one view while another one commits: the new words stay.
  r.put("c.txt", "x\n");
  side.p.refresh(cx); await settle();
  await write(side, "second"); await drawn(tab);
  W.props = side.props; side.p.commit(cx);
  await write(tab, "third, typed during the commit");
  await settle();
  assert.equal(r.git("log", "-1", "--format=%s"), "second");
  for (const v of [side, tab]) assert.deepEqual(says(await drawn(v)), both("third, typed during the commit"));
});

test("GIT-4: messages of two repositories never mix, and writing one does not drop the other", async () => {
  const [a, b] = [repo(), repo()];
  app(a, b);
  const one = await open(tabProps(0));
  go(1);
  const two = await open(tabProps(1));
  await write(two, "for b");
  go(0);
  await write(one, "for a");
  go(1);
  assert.deepEqual(says(await drawn(two)), both("for b"));
  const side = await dock();
  assert.deepEqual(says(side), both("for b"));
  go(0);
  await drawn(side);
  assert.deepEqual(says(await drawn(side)), both("for a"), "the dock follows the space");
  const start = await restart(one, two, side);
  assert.deepEqual(says(await start(one.props)), both("for a"));
  go(1);
  assert.deepEqual(says(await start(two.props)), both("for b"));
});

test("GIT-4: messages that the last version kept in each view are still there", async () => {
  const [a, b] = [repo(), repo()], key = (r) => JSON.stringify([null, r.root]);
  const old = (props, drafts) => writeStore(props, { mainTab: "git", commitDrafts: JSON.stringify(drafts) });
  // As that version made a tab, and what became of it over a restart.
  const asMade = (r, i) => ({ standalone: true, bare: true, space: `s${i}`, on: null, root: r.root });
  app(a, b);
  old(asMade(a, 0), { [key(a)]: "for a, before the first restart" });
  old(sorted(asMade(b, 1)), { [key(b)]: "for b, in a tab" });
  old(undefined, { [key(b)]: "for b, in the dock" });
  fs.writeFileSync(path.join(stores, "store-0000000000000000.json"), "{ damaged");

  let tab = await open(sorted(asMade(a, 0)));
  assert.deepEqual(says(tab), both("for a, before the first restart"));
  go(1);
  const [, text] = says(await dock());
  for (const one of ["for b, in a tab", "for b, in the dock"]) assert.ok(text.includes(one), text);

  // Taken over once: a message that was sent does not come back out of an old file.
  go(0);
  a.put("n.txt", "x\n");
  tab.p.refresh(cx); await settle();
  W.props = tab.props; tab.p.commit(cx); await settle();
  assert.equal(a.git("log", "-1", "--format=%s"), "for a, before the first restart");
  tab = await (await restart(tab))(tab.props);
  assert.deepEqual(says(tab), both(""));
  assert.equal(fs.readFileSync(path.join(stores, "store-0000000000000000.json"), "utf8"), "{ damaged");
});

// What a draw adds to lists. Herdr stops a draw after 50 ms ("This view could not be rendered"), which
// is some 20000 rows there. Counted, not timed: this engine is faster, and a busy machine slower.
function work(draw) {
  const { push } = Array.prototype;
  let n = 0;
  Array.prototype.push = function (...items) { n += items.length; return push.apply(this, items); };
  try { draw(); } finally { Array.prototype.push = push; }
  return n;
}
test("GIT-5: no draw builds the list of 30000 changed files, whatever changed it", async () => {
  const COUNT = 30000, r = repo(), blob = r.git("hash-object", "-w", "a.txt");
  const names = Array.from({ length: COUNT }, (_, i) => `many/d${i % 100}/File ${i}.txt`);
  spawnSync("git", ["update-index", "--index-info"], { cwd: r.root, env, input: names.map((n) => `100644 ${blob}\t${n}\n`).join("") });
  r.git("commit", "-q", "-m", "many files"); // none of them is in the folder: all are deleted
  r.git("repack", "-adq"); // else git opens a file for each of them, many times over
  app(r);
  const v = await open(tabProps()), slow = [];
  let list = "git-work-vlist", tree;
  const draw = async (after) => {
    await settle();
    const n = work(() => { tree = v.p.render(cx); });
    if (n > 5000) slow.push(`${after}: ${n}`);
  };
  const keys = () => find(tree, list)?.keys() ?? [];
  const press = async (id) => { find(tree, id).click({}, cx); await draw(id); };
  const pick = async (key) => { find(tree, list).pick(key, cx); await draw(key); };
  const reread = async () => { v.p.stale = true; v.p.refresh(cx); await draw("a read"); };

  await reread();
  assert.equal(keys().length, 1 + 1 + 100 + COUNT); // a heading, the folders, the files
  await pick("d:w-unstaged:many/d7");
  assert.equal(keys().length, 1 + 1 + 100 + COUNT - COUNT / 100);
  await press("git-w-view-collapse");
  assert.deepEqual(keys(), ["sec:unstaged", "d:w-unstaged:many"]);
  await press("git-w-view-expand");
  await press("git-w-view-flat");
  assert.equal(keys().length, 1 + COUNT);
  await press("git-w-view-tree");
  v.p.workFilterInput.type("file 2999"); await draw("a filter");
  assert.equal(keys().filter((k) => k.startsWith("f:")).length, 11);
  await press("git-wf-clear");
  assert.equal(keys().length, 1 + 1 + 100 + COUNT);

  assert.deepEqual(slow, []);
  // More than can be listed: it says so, a filter still finds them, and the buttons are there.
  r.put("one more.txt", "x\n"); await reread();
  assert.deepEqual(keys(), []);
  assert.match(text(tree), /超过 30000 个文件/);
  assert.ok(find(tree, "git-stage-all"));
  v.p.workFilterInput.type("one more"); await draw("a filter over the maximum");
  assert.deepEqual(keys(), ["sec:unstaged", "f:w-unstaged:one more.txt"]);
  fs.rmSync(path.join(r.root, "one more.txt")); await reread();
  await press("git-wf-clear");

  await press("git-stage-all"); await draw("staged");
  assert.ok(keys().includes("sec:staged") && !keys().includes("sec:unstaged"));
  await press("git-unstage-all"); await draw("unstaged");
  assert.ok(keys().includes("sec:unstaged") && !keys().includes("sec:staged"));
  v.p.input.type("all gone"); await draw("a message");
  await press("git-commit"); await draw("committed");
  assert.equal(r.git("log", "-1", "--format=%s"), "all gone");
  assert.equal(r.git("status", "--porcelain"), "");

  // A commit's own files, and what two commits differ by.
  await reread();
  list = "git-changed-vlist";
  v.p.pick({ kind: "commit", sha: r.git("rev-parse", "HEAD") }); await draw("a commit");
  await draw("a commit's files");
  assert.equal(keys().length, 1 + 100 + COUNT);
  v.p.compare(r.git("rev-parse", "HEAD~2")); await draw("two commits");
  v.p.pick({ kind: "commit", sha: r.git("rev-parse", "HEAD") }); await draw("a commit seen before");
  assert.equal(keys().length, 1 + 100 + COUNT);
  await press("git-c-view-collapse");
  assert.equal(keys().length, 1);
  assert.deepEqual(slow, []);
});

test("GIT-5: files are listed by name whatever their case, folders first", () => {
  const names = ["b", "B", "a", "A", "aa", "a-b", "a b", "Zz", "zZ", "10", "9", "文件", "é", "É", "_", "İ", "ß"];
  const by = (a, b) => { const x = a.toLowerCase(), y = b.toLowerCase(); return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0; };
  const paths = names.flatMap((n) => [`${n}.txt`, `${n}/${n}`, `${n}/x`]);
  const rows = flattenChangeTree(buildChangeTree([...paths, ...paths].map((p) => ({ path: p, mark: "U" }))));
  const top = rows.filter((x) => x.depth === 0);
  assert.deepEqual(top.map((x) => x.name), [...names.slice().sort(by), ...names.map((n) => `${n}.txt`).sort(by)]);
  assert.deepEqual(top.slice(0, names.length).map((x) => x.paths), names.slice().sort(by).map((n) => [n, "x"].sort(by).map((f) => `${n}/${f}`)));
  // Git writes a repository inside this one with a slash at the end.
  assert.deepEqual(flattenChangeTree(buildChangeTree([{ path: "in/sub/", mark: "U" }])).map((x) => [x.type, x.name, x.depth]), [["dir", "in", 0], ["file", "sub", 1]]);
});

test("GIT-8: every item of the Git menus does something, and a new worktree space opens its dialog", async (t) => {
  t.after(() => { W.props = {}; }); // or the panel of every later test is a menu
  const { default: Menu } = await import("../overlay/mods/git-panel/menu.js");
  const sha = "a".repeat(40), at = { root: "/r", on: "box", branch: "main", head: sha, remotes: ["origin", "up"], hub: "https://github.com/o/r" };
  const run = { url: "https://github.com/o/r/actions/runs/1", state: "fail", name: "ci", id: 1 };
  const kinds = {
    commit: { sha, subject: "s", branches: ["main", "side"], run, selected: "b".repeat(40), head: "b".repeat(40) },
    branch: { name: "side", sha, checkedOut: true, upstream: "origin/side", remote: "origin", remoteBranch: "side", ahead: 0, behind: 1, pr: { number: 1, url: "https://github.com/o/r/pull/1", failure: run } },
    remote: { name: "origin/side", short: "side", remote: "origin", sha },
    tag: { name: "v1", sha, release: { url: "https://github.com/o/r/releases/v1" } },
    stash: { ref: "stash@{0}", sha, subject: "s" },
    file: { path: "a.txt", mark: "M", staged: false, work: true, both: true },
    work: { staged: 1, unstaged: 1 },
    checkouts: { name: "side", places: [{ index: 2, name: "r2", space: "s2" }] },
    repos: { repos: [{ root: "/r", kind: "here" }, { root: "/r/in", kind: "inside" }, { root: "/", kind: "around" }], base: "/r" },
    writer: { currentWriters: [{ id: "a", label: "A" }], otherWriters: [{ id: "b", label: "B" }], writer: "a" },
    worktree: { path: "/wt", name: "wt" },
    repo: { name: "r" },
  };
  const idle = [], seen = {};
  for (const [kind, m] of Object.entries(kinds)) {
    W.props = { menu: { ...at, ...m, kind }, overlay: "o" };
    const menu = new Menu();
    menu.init(cx);
    const items = menu.render().node.kids.map((k) => k.node.kids.at(-1).node).filter((n) => n?.click);
    assert.ok(items.length, `${kind} has items`);
    for (const item of items) {
      const label = item.kids.map(text).join("").trim();
      W.shared = {}; W.overlays = [];
      try { item.click({}, cx); } catch (e) { idle.push(`${kind}: ${label}: ${e.message}`); continue; }
      if (!Object.keys(W.shared).length && !W.overlays.length) idle.push(`${kind}: ${label}`);
      seen[label] = W.shared;
    }
  }
  assert.deepEqual(idle, []);
  const { at: when, ...asked } = seen["新建 Worktree Space (+ Agent)…"]["agent-orchestrator.open"];
  assert.deepEqual(asked, { mode: "worktree-create", folder: "/r", on: "box" });
  assert.ok(Date.now() - when < 5000);
});

// ---- what the faults of the past had in common, as rules over made-up use

const dice = (seed) => { const r = mulberry32(seed), n = (k) => Math.floor(r() * k); return { r, n, of: (list) => list[n(list.length)], yes: (p = 0.5) => r() < p }; };
const SITES = { "github:o/r": "github.com/o/r", "github:o/x": "github.com/o/x", "gitlab:gitlab.com/o/r": "gitlab.com/o/r" };
// GitHub and GitLab with some pull requests in each repository, behind gh and glab. `hold(what)` may keep an answer back,
// `refuse(what)` turns one down. `sent`: what arrived.
function server(d, { hold = async () => {}, refuse = () => false } = {}) {
  const heads = {}, sent = [], numbers = [3, 4, 5], states = { 3: "open", 4: "open", 5: "open", 6: "merged", 7: "closed" };
  const head = (repo, n) => (heads[`${repo} ${n}`] ??= Array.from({ length: 40 }, () => d.of([..."0123456789abcdef"])).join(""));
  const item = (kind, repo, n) => (kind === "github"
    ? { number: n, headRefOid: head(repo, n), title: `${repo} ${n}`, state: states[n].toUpperCase(), headRefName: "f", baseRefName: "main", author: { login: n % 2 ? "me" : "eve" }, updatedAt: "2026-01-01T00:00:00Z", url: `https://github.com/${repo}/pull/${n}`, comments: [], reviews: [], files: [], commits: [], statusCheckRollup: [{ name: "c", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: `https://ci.test/${repo}/${n}` }] }
    : { iid: n, sha: head(repo, n), diff_refs: { head_sha: head(repo, n) }, title: `${repo} ${n}`, state: { open: "opened" }[states[n]] ?? states[n], source_branch: "f", target_branch: "main", author: { username: "eve" }, updated_at: "2026-01-01T00:00:00Z", web_url: `https://${repo}/-/merge_requests/${n}` });
  const all = (kind) => Object.keys(SITES).filter((k) => k.startsWith(kind)).map((k) => k.slice(7));
  W.forge = async (args, { cwd } = {}) => {
    const said = args.join(" "), kind = /^(mr|api merge_requests|api projects)/.test(said) ? "gitlab" : "github", named = args[args.findIndex((a) => a === "--repo" || a === "-R") + 1 || args.length];
    const at = /^api --hostname (\S+) (?:--method POST )?repos\/(\S+)\/pulls\/(\d+)/.exec(said), repo = at ? at[2] : named?.replace(/^github\.com\//, "") ?? W.folders?.[cwd]?.[kind], n = Number(at?.[3] ?? args[2]);
    const state = args.includes("--merged") ? "merged" : args.includes("--state") ? args[args.indexOf("--state") + 1] : kind === "github" ? "all" : args.includes("--closed") ? "closed" : args.includes("--all") ? "all" : { merged: "merged", closed: "closed", all: "all" }[/[?&]state=(\w+)/.exec(said)?.[1]] ?? "open";
    const list = (repo) => [...numbers, 6, 7].filter((n) => state === "all" || states[n] === state).map((n) => item(kind, repo, n));
    const what = /^(pr|mr) list|^search|^api merge_requests/.test(said) ? "list" : /^(pr|mr) view/.test(said) ? "view" : /^(pr|mr) diff/.test(said) ? "diff" : /^api user/.test(said) ? "me" : /^(pr comment|mr note)/.test(said) ? "comment" : /--method POST|^mr approve/.test(said) ? "review" : at ? "head" : "";
    const answer = () => {
      if (refuse(what)) throw new Error("503 from the server");
      if (what === "list") return JSON.stringify(named ? list(repo) : all(kind).flatMap(list));
      if (what === "view") return JSON.stringify(item(kind, repo, n));
      if (what === "diff") return `diff of ${repo} ${n}`;
      if (what === "head") return head(repo, n);
      if (what === "comment") { sent.push({ repo, n, how: "comment", text: args[args.findIndex((a) => a === "--body" || a === "-m") + 1] }); return ""; }
      if (what === "review") {
        const sha = kind === "gitlab" ? args[args.indexOf("--sha") + 1] : /commit_id=(\S+)/.exec(said)[1];
        if (kind === "gitlab" && sha !== head(repo, n)) throw new Error("409 {message: SHA does not match HEAD of source branch}");
        sent.push({ repo, n, how: "review", sha, now: head(repo, n), text: kind === "gitlab" ? "" : args.at(-1).slice(5) });
        return "";
      }
      return "[]";
    };
    await hold(what, { repo, n, state });
    return answer();
  };
  return { sent, numbers, head, push: (repo, n) => { delete heads[`${repo} ${n}`]; } };
}
// The folders of the repositories, made once.
let folders;
const places = async () => (folders ??= await Promise.all(["https://github.com/o/r.git", "https://github.com/o/x.git", "https://gitlab.com/o/r.git"].map(async (origin) => {
  const { root } = repo(origin), remotes = await forgeCli.readRemotes(root, null);
  (W.folders ??= {})[root] = { github: remotes.github?.spec, gitlab: remotes.gitlab?.spec };
  return { root, on: null, branch: "main", remotes, onGitChanged() {} };
})));
// A view with a cx as Herdr's: the one of a draw is dead after it, and a draw may not ask for another draw. Timers wait for ring().
async function using(kind) {
  W.spaces = []; W.panes = []; W.notes = [];
  const p = new GitPanel(), timers = new Set(), opened = [], faults = [];
  p.init({}, cx);
  const f = kind === "github" ? p.ghForge : p.glForge;
  let drawing = false;
  const live = { ...cx, notify() { if (drawing) faults.push("a draw that asks for a draw"); }, open_url: (u) => { opened.push(u); }, sleep: () => new Promise((r) => setTimeout(r, 0)),
    timer: { every: cx.timer.every, after: (_ms, fn) => { timers.add(fn); return { cancel: () => timers.delete(fn) }; } }, spawn: (fn) => { Promise.resolve().then(() => fn(live)); } };
  const draw = (ctx) => {
    const { proxy, revoke } = Proxy.revocable(live, {});
    drawing = true;
    try { return f.render(theme, ctx, true, proxy); } finally { drawing = false; revoke(); }
  };
  // Until nothing goes on. What is held back is not waited for.
  const calm = async (held = () => 0) => { for (let quiet = 0, end = Date.now() + 20000; quiet < 4 && Date.now() < end;) { await new Promise((r) => setTimeout(r, 0)); quiet = busy || (!held() && (f.busy || f.loading || f.detailLoading)) ? 0 : quiet + 1; } };
  const press = (ctx, id) => { const n = find(draw(ctx), id); assert.ok(n?.click, `no button ${id}`); n.click({}, live); };
  return { p, f, live, draw, calm, press, opened, faults, ring: () => { for (const fn of [...timers]) { timers.delete(fn); fn(live); } } };
}

test("GIT-6c: a text goes with the pull request it was written for and the commit that shows, and is there until it is sent", async () => {
  for (let seed = 1; seed <= 15; seed++) {
    const d = dice(seed), kind = seed > 9 ? "gitlab" : d.of(["github", "github", "gitlab"]), at = (await places()).filter((c) => (kind === "github" ? c.remotes.github : c.remotes.gitlab)), wrote = new Map();
    let during = async () => {}, down = "", n = 0;
    const hub = server(d, { hold: async (what) => { if (what === "comment" || what === "review") { const go = during; during = async () => {}; await go(); } }, refuse: (what) => what === down }), w = await using(kind), f = w.f;
    let ctx = d.of(at);
    const id = () => { const it = f.items.find((x) => x.key === f.selectedKey); return `${it.repo} ${it.number}`; };
    const right = (said) => { w.draw(ctx); if (f.selectedKey) assert.equal(f.commentInput.value(), wrote.get(id()) ?? "", `seed ${seed}, ${said}: ${id()}`); };
    // Also while something is sent, which is not waited for.
    const read = async () => { for (const end = Date.now() + 20000; (f.loading || f.detailLoading || !f.items.length) && Date.now() < end;) await new Promise((r) => setTimeout(r, 0)); };
    const choose = async () => { ctx = d.of(at); w.draw(ctx); await read(); if (d.yes(0.3)) { f.selectRepoScope(ctx, d.of(["all", "current"]), "", w.live); await read(); } f.loadDetail(ctx, d.of(f.items).key, w.live); await read(); w.draw(ctx); };
    const write = () => { const text = d.yes(0.15) ? "" : `text ${++n}`; wrote.set(id(), text); f.commentInput.type(text); };
    await choose();
    let last = "";
    for (let step = 1; step <= 9; step++) {
      const said = `step ${step}`;
      right(said);
      // A push matters to who looks at the old commit, so an approval often comes next.
      const what = last === "push" && d.yes(0.7) ? "rev-ap" : d.of(["choose", "write", "send-cm", "rev-ap", "rev-rc", "rev-ap", "push", "list"]);
      last = what;
      if (what === "choose") await choose();
      else if (what === "write") write();
      else if (what === "push") hub.push(...id().split(" "));
      else if (what === "list") { if (hub.numbers.length > 2 || d.yes()) hub.numbers.splice(0, 3, ...[3, 4, 5].filter(() => d.yes(0.7))); if (!hub.numbers.length) hub.numbers.push(4); f.load(ctx, w.live, { force: true }); await w.calm(); w.draw(ctx); }
      else if (what !== "rev-rc" || kind === "github") {
        if (d.yes(0.5)) write();
        const [repo, number] = id().split(" "), whose = id(), text = wrote.get(whose) ?? "", seen = f.detail?.headSha, moved = seen !== hub.head(repo, number);
        if (what !== "send-cm") assert.ok(text === f.commentInput.value() && find(w.draw(ctx), `fg-${what}-${f.selectedKey}`).kids.map(String).join("").includes(what === "rev-ap" ? seen.slice(0, 7) : ""), `seed ${seed}, ${said}: the button names the commit`);
        down = d.yes(0.4) ? d.of(["comment", "comment", "review"]) : "";
        during = d.yes() ? async () => { await choose(); if (d.yes()) write(); } : async () => {};
        hub.sent.length = 0; W.notes = [];
        const later = () => wrote.get(whose) ?? "";
        w.press(ctx, `fg-${what}-${f.selectedKey}`);
        await w.calm();
        const about = `seed ${seed}, ${said}, ${what} on ${whose}${moved ? ", which has a new commit" : ""}${down ? `, no ${down}` : ""}`, spec = (r) => r.replace(/^github\.com\//, "");
        for (const s of hub.sent) assert.deepEqual([spec(s.repo), s.n], [spec(repo), Number(number)], about);
        const wanted = what === "send-cm" ? (text && down !== "comment" ? ["comment"] : []) : moved || down === "review" ? [] : kind === "github" ? ["review"] : text && down !== "comment" ? ["review", "comment"] : ["review"];
        assert.deepEqual(hub.sent.map((s) => s.how), wanted, about);
        for (const s of hub.sent) if (s.how === "review") assert.equal(s.sha, seen, `${about}: the commit that was on screen`);
        const words = hub.sent.map((s) => s.text).find(Boolean) ?? "", whole = !wanted.length ? false : words === text || (what === "rev-rc" && !text);
        if (wanted.length && whole) { if (later() === text) wrote.set(whose, ""); } else assert.ok(!words, about);
        if (!wanted.length && (what !== "send-cm" || text)) assert.equal(W.notes.at(-1).level, "error", about);
        if (wanted.length && !whole) assert.match(W.notes.at(-1).title, /已批准.*评论没有发出/, about);
      }
    }
    right("the end");
  }
});

test("GIT-20: whatever the order of the answers, only what belongs to the shown repository and state is shown, and the reading ends", async () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 9, 10, 12, 18, 21, 28]) { // 1, 2, 9, 18, 21 and 28 found a fault once
    const d = dice(seed), kind = d.of(["github", "github", "gitlab"]), at = await places(), held = [];
    let free = false, down = false;
    server(d, { hold: (what) => (free ? null : new Promise((go) => { held.push({ go, what }); })), refuse: () => down });
    const w = await using(kind), f = w.f;
    let ctx = d.of(at), diffOf = "";
    // The marks of what is shown. (A title is "<repository> <number>", 6 is merged and 7 closed.)
    const right = (said) => {
      const tree = w.draw(ctx), shown = f.items.map((x) => x.title), mine = ctx.remotes[kind]?.spec, none = !mine && f.explicitCurrent; // the folder has no repository on this server, and it was asked for
      const where = `seed ${seed}, ${said}: ${f.state} of ${f.repoMode === "all" ? "all" : mine ?? (none ? "nothing" : "all")}`;
      if (none) assert.deepEqual([shown, f.loading, f.detailLoading], [[], false, false], where);
      for (const it of f.items) {
        if (f.repoMode === "current" && mine) assert.equal(it.title, `${mine} ${it.number}`, `${where} shows ${shown}`);
        assert.ok(f.state === "all" || it.state === f.state, `${where} shows ${shown}`);
      }
      const of = f.items.find((x) => x.key === f.selectedKey);
      if (f.diffPreview) assert.equal(f.diffPreview, `diff of ${of?.title}`, where);
      if (of && !f.busy) {
        assert.equal(Boolean(find(tree, `fg-web-${of.key}`)), true, where);
        w.opened.length = 0;
        assert.doesNotThrow(() => find(tree, `fg-web-${of.key}`).click({}, w.live), where);
        assert.deepEqual(w.opened, [of.url], where);
      }
      if (none) return tree;
      const all = text({ node: find(tree, `fg-${kind}-rl-all`) }).split("\n").filter(Boolean);
      assert.deepEqual(all, ["全部", String(f.items.length)], where);
      assert.deepEqual(w.faults, [], where);
      return tree;
    };
    w.draw(ctx); await w.calm(() => held.length);
    for (let step = 1; step <= 14; step++) {
      const what = d.of(["answer", "answer", "answer", "answer", "state", "place", "all", "choose", "diff", "again", "role", "merge", "account"]), key = f.selectedKey;
      const card = f.landing.step;
      let scope = false;
      if (what === "answer") { down = d.yes(0.15); held.splice(d.n(held.length), 1)[0]?.go(); }
      else if (what === "state") { const s = d.of(["open", "merged", "closed", "all"]); scope = s !== f.state; w.press(ctx, `fg-${kind}-st-${s}`); }
      else if (what === "place") { const was = ctx; ctx = d.of(at); scope = was !== ctx; }
      else if (what === "all") { f.selectRepoScope(ctx, d.of(["all", "current"]), "", w.live, { explicit: d.yes() }); scope = true; }
      else if (what === "choose" && f.items.length) f.loadDetail(ctx, d.of(f.items).key, w.live);
      else if (what === "diff" && key && !f.busy) { f.subTab = "files"; w.press(ctx, `fg-load-diff-${key}`); f.subTab = "overview"; }
      else if (what === "account" && f.cfg) f.showAs(ctx, w.live, { [kind]: f.cfg });
      else if (what === "again") w.press(ctx, `fg-${kind}-ref`);
      else if (what === "role") { f.role = d.of(["all", "authored", "draft"]); f.query = d.of(["", "3", "zz"]); }
      else if (what === "merge" && key && find(w.draw(ctx), `fg-mg-${key}`)) w.press(ctx, `fg-mg-${key}`);
      await w.calm(() => held.length);
      down = false;
      right(`step ${step}, ${what}`);
      if (scope && card) assert.notEqual(f.landing.step, card, `seed ${seed}, step ${step}: the card of the last scope is still open`);
    }
    // Nobody answers what is still asked: it says so and can be asked again.
    await w.calm(() => held.length); // the last draw may have asked too
    if (d.yes() && held.some((h) => h.what === "list") && f.loading) {
      w.ring();
      assert.deepEqual([f.loading, f.error?.kind], [false, "timeout"], `seed ${seed}`);
      assert.ok(find(w.draw(ctx), `fg-${kind}-retry`), `seed ${seed}: it can be asked again`);
    }
    free = true;
    for (const h of held.splice(0)) h.go();
    await w.calm();
    assert.deepEqual([f.loading, f.detailLoading], [false, false], `seed ${seed}: all is answered`);
    f.role = "all"; f.query = "";
    f.load(ctx, w.live, { force: true }); await w.calm();
    right("the end");
    const want = !ctx.remotes[kind] && f.explicitCurrent ? [] : [3, 4, 5, 6, 7].filter((n) => f.state === "all" || { 6: "merged", 7: "closed" }[n] === f.state || (n < 6 && f.state === "open"));
    assert.deepEqual([f.loading, [...new Set(f.items.map((x) => x.number))].sort()], [false, want], `seed ${seed}: the end`);
  }
});

test("GIT-26: what was begun for one pull request ends with it: after a click on anything else no page is still being read, and no diff of another one is shown", async (t) => {
  t.after(() => forgeCli.saveForgeConfig({}));
  for (let seed = 1; seed <= 7; seed++) {
    const d = dice(seed * 9973), kind = d.of(["github", "gitlab"]), at = (await places()).filter((c) => c.remotes[kind]), held = [];
    let slow = false;
    server(d, { hold: (what) => (slow && what === "view" ? new Promise((go) => { held.push(go); }) : null) });
    // Only what an account with a token has seen is kept, and shows at once. The proxy: asked by the program, not by fetch.
    const own = (host) => ({ activeProfileId: "a", profiles: [{ id: "a", host, token: `tok-${seed}`, proxy: "http://127.0.0.1:9" }] });
    await forgeCli.saveForgeConfig({ github: own("github.com"), gitlab: own("gitlab.com") });
    const w = await using(kind), f = w.f, tab = (s) => w.press(ctx, `fg-${kind}-st-${s}`), all = ["open", "merged", "closed", "all"];
    let ctx = d.of(at);
    // Every list was seen before, so each shows at once.
    w.draw(ctx); await w.calm();
    for (const s of all) { tab(s); await w.calm(); w.draw(ctx); await w.calm(); }
    for (let step = 1; step <= 6; step++) {
      const key = d.of(f.items)?.key, begun = d.of(["page", "diff"]), then = d.of(["tab", "tab", "account", "scope", "place"]), said = `seed ${seed}, step ${step}: ${begun}, then ${then}`;
      f.loadDetail(ctx, key, w.live); await w.calm();
      if (begun === "diff") { f.subTab = "files"; w.press(ctx, `fg-load-diff-${key}`); await w.calm(); assert.ok(f.diffPreview, said); f.subTab = "overview"; }
      else { slow = true; w.press(ctx, `fg-${kind}-ref`); await w.calm(() => held.length); assert.equal(held.length, 1, said); }
      if (then === "tab") tab(d.of(all.filter((s) => s !== f.state)));
      else if (then === "account") f.showAs(ctx, w.live, { [kind]: f.cfg });
      else if (then === "scope") f.selectRepoScope(ctx, d.of(["all", "current"]), "", w.live);
      else ctx = d.of(at);
      slow = false; w.draw(ctx);
      for (const go of held.splice(0)) go();
      await w.calm(); w.draw(ctx);
      assert.equal(f.detailLoading, false, `${said}: a page is still being read`);
      if (f.diffPreview) assert.equal(f.diffPreview, `diff of ${f.items.find((x) => x.key === f.selectedKey)?.title}`, said);
    }
  }
});

test("GIT-21: with a token the list does not wait for the name of the account, and what was seen is there at once on the next visit", async (t) => {
  const real = globalThis.fetch;
  t.after(async () => { globalThis.fetch = real; await forgeCli.saveForgeConfig({}); });
  for (let seed = 1; seed <= 8; seed++) {
    const d = dice(seed), at = (await places()).filter((c) => c.remotes.github), seen = new Map();
    let answers = true;
    // Who the account is, nobody ever says.
    globalThis.fetch = (address) => (/\/user$/.test(address) || !answers ? new Promise(() => {}) : Promise.resolve(Response.json(/\/pulls\?/.test(address) ? [{ number: seed, title: address.split("/repos/")[1].split("/pulls")[0], state: "open", updated_at: "2026-01-01T00:00:00Z", html_url: `https://github.com/${address.split("/repos/")[1].split("/pulls")[0]}/pull/${seed}` }] : { number: seed, state: "open" })));
    W.forge = () => new Promise(() => {});
    await forgeCli.saveForgeConfig({ github: { activeProfileId: "a", profiles: [{ id: "a", host: "github.com", token: `tok-${seed}` }] } });
    let w = await using("github");
    for (let step = 0; step < 6; step++) {
      const ctx = d.of(at), spec = ctx.remotes.github.spec, said = `seed ${seed}, step ${step}: ${spec}`;
      if (d.yes(0.3)) w = await using("github"); // the panel was closed and opened
      answers = !seen.has(ctx) || d.yes();
      w.draw(ctx);
      if (seen.has(ctx)) assert.deepEqual(w.f.items.map((x) => x.title), [spec], `${said}, in the first draw`);
      for (let i = 0; i < 60 && !w.f.items.length; i++) await new Promise((r) => setTimeout(r, 1));
      assert.deepEqual(w.f.items.map((x) => x.title), [spec], said);
      seen.set(ctx, true);
    }
  }
});

test("GIT-22: Checkout is only for a pull request of a repository that this folder has as a remote", async () => {
  const at = await places(), real = W.exec, ran = [];
  try {
    W.exec = async (cmd, args, opts) => { const line = [cmd, ...args].join(" "); if (/ checkout \d/.test(line)) { ran.push(line); return { code: 0, stdout: "", stderr: "" }; } return real(cmd, args, opts); };
    for (let seed = 1; seed <= 20; seed++) {
      const d = dice(seed), kind = d.of(["github", "gitlab"]), w = await using(kind), ctx = d.of(at), site = d.of(Object.keys(SITES).filter((k) => k.startsWith(kind))).slice(7), n = 3 + d.n(3);
      server(d);
      w.draw(ctx); await w.calm();
      w.f.items = [{ provider: kind, key: "k", refLabel: "#1", number: n, repo: site, title: "T", state: "open", author: "a", sourceBranch: "s", targetBranch: "m", updatedAt: "2026-01-01T00:00:00Z", files: [], discussions: [] }];
      w.f.selectedKey = "k"; W.notes = []; ran.length = 0;
      w.press(ctx, "fg-co-k"); await w.calm();
      const spec = ctx.remotes[kind]?.spec, mine = spec === site || `${kind}.com/${spec}` === site;
      assert.deepEqual([ran.length, W.notes.length], mine ? [1, 1] : [0, 0], `seed ${seed}: ${kind} ${site} in ${ctx.remotes.github?.spec ?? ctx.remotes.gitlab?.spec}: ${JSON.stringify(W.notes)}`);
    }
  } finally { W.exec = real; }
});

test("GIT-23: a token is shown only while the person looks at it, and only that one", async () => {
  await forgeCli.saveForgeConfig({});
  for (let seed = 1; seed <= 10; seed++) {
    const d = dice(seed), kind = d.of(["github", "gitlab"]), profiles = Array.from({ length: 2 + d.n(3) }, (_, i) => ({ id: `p${i}`, name: `N${i}`, host: `${kind}.com`, token: `ghp_secret${seed}x${i}abcdefgh` })), [ctx] = await places();
    server(d);
    await forgeCli.saveForgeConfig({ [kind]: { activeProfileId: "p0", profiles } });
    globalThis.fetch = async () => { throw new Error("offline"); };
    const w = await using(kind), f = w.f;
    let masked = null, looks = false;
    f.cfgToken.set_masked = (on) => { masked = on; };
    w.draw(ctx); await w.calm();
    w.press(ctx, `fg-${kind}-cfg`); await w.calm();
    for (let step = 0; step < 8; step++) {
      const said = `seed ${seed}, step ${step}`, tree = text(w.draw(ctx));
      assert.equal(masked, !looks, said);
      for (const p of profiles) assert.ok(!tree.includes(p.token.slice(0, 14)), `${said}: ${p.id}`);
      if (d.yes()) { w.press(ctx, `fg-cfg-tok-vis-${kind}`); looks = !looks; }
      else { w.press(ctx, `fg-cfg-tab-${d.of(profiles).id}`); looks = false; }
    }
  }
  await forgeCli.saveForgeConfig({});
});

test("GIT-24: what is cut from a diff or a list of files is said, and nothing is said of a whole one", async () => {
  const [ctx] = await places();
  for (let seed = 1; seed <= 40; seed++) {
    const d = dice(seed), w = await using("github"), length = 1 + d.n(d.of([20, 16010, 40000])), got = d.n(101), all = got + d.of([0, 0, d.n(400)]), said = `seed ${seed}: ${length} characters, ${got} of ${all} files`;
    server(d);
    w.f.items = [{ ...pull, refLabel: "#7", title: "T", state: "open", author: "a", sourceBranch: "x", targetBranch: "main", updatedAt: "2026-01-01T00:00:00Z", discussions: [], files: Array.from({ length: got }, (_, i) => ({ path: `f${i}`, add: 1, del: 0, mark: "M" })), changedFiles: all }];
    w.f.loadedKey = `${ctx.root}\0\0current\x000\0${ctx.remotes.github.spec}\0open\0${forgeCli.getConfigEpoch()}`; w.f.lastWorkspaceRoot = ctx.root;
    w.f.selectedKey = pull.key; w.f.subTab = "files"; w.f.diffPreview = "x".repeat(length);
    const shown = text(w.draw(ctx)), part = shown.match(/x+$|x{2,}/m)?.[0].length ?? 1;
    assert.equal(/字符/.test(shown), part < length, said);
    if (part < length) assert.ok(shown.includes(`已显示 ${part} / 共 ${length} 字符`), said);
    const rows = shown.match(/^f\d+$/gm)?.length ?? 0;
    assert.equal(rows, got, said);
    assert.equal(shown.includes(`已显示 ${got} / 共 ${all}`), got > 0 && got < all, said);
  }
});

test("GIT-25: a picture that a text names without its server is on the server of the repository's account, whichever account is active", async () => {
  const [ctx] = await places();
  server(dice(1));
  const w = await using("github"), f = w.f;
  w.draw(ctx); await w.calm();
  for (let seed = 1; seed <= 60; seed++) {
    const d = dice(seed), hosts = ["github.com", "ghe.corp", "ghe.test:8443"], profiles = Array.from({ length: 1 + d.n(3) }, (_, i) => ({ id: `p${i}`, host: d.of(hosts), token: "", username: `u${i}` }));
    // The repository has an account of its own, or uses the active one, which is then on its server.
    const active = d.of(profiles), own = d.yes(0.7) ? d.of(profiles) : null, at = (own ?? active).host, place = d.of(["acme/app", "me/x"]), said = `seed ${seed}: ${place} on ${at}, active ${active.host}`;
    f.cfg = { ...f.cfg, ...active, activeProfileId: active.id, profiles, bindings: own ? { [`${at}/${d.of([place, place.split("/")[0]])}`]: own.id } : {} };
    // The same text in every one: what was made of it for another server is not reused.
    f.items = [{ ...pull, key: `k${seed}`, refLabel: "#7", title: "T", state: "open", author: "a", sourceBranch: "x", targetBranch: "main", updatedAt: "2026-01-01T00:00:00Z", discussions: [], files: [], url: "", repo: at === "github.com" ? place : `${at}/${place}`, body: "![shot](/uploads/1/shot.png)" }];
    f.detail = null; f.selectedKey = f.items[0].key; f.subTab = "overview"; f.attachState.clear();
    w.draw(ctx); await w.calm();
    assert.deepEqual([...f.attachState.keys()], [`https://${at}/${place}/uploads/1/shot.png`], said);
  }
});

test("PRA6: a pull request goes to an agent of its repository or to nobody, the person picks among several, and hears what became of it", async () => {
  const app = repo("https://github.com/o/app.git"), other = repo("https://github.com/o/other.git"), fork = repo("https://github.com/me/app.git"), dirs = [app.root, `${app.root}-tree`, fork.root, other.root, tmp];
  fork.git("remote", "add", "upstream", "https://github.com/o/app.git");
  app.git("worktree", "add", "-q", "--detach", dirs[1]);
  for (let seed = 1; seed <= 5; seed++) {
    const d = dice(seed * 9973), at = Array.from({ length: d.n(5) }, () => ({ root: d.of(dirs), on: d.yes(0.2) ? "box" : null, shell: d.yes(0.25) }));
    const w = await withAgents(app, pull, at), inner = W.exec, gone = new Set(at.map((_, i) => `x${i}`).filter(() => d.yes(0.25)));
    // As agent-send.mjs: the list of panes can be old, and a pane whose agent has quit is a shell by now.
    W.exec = async (cmd, args, opts) => (args[0]?.endsWith("agent-send.mjs") && gone.has(args[4]) && args[3] ? { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "no_agent", said: "Agent 已退出" } }) } : inner(cmd, args, opts));
    const fits = at.flatMap(({ root, on, shell }, i) => (!shell && !on && dirs.indexOf(root) < 3 ? [i] : [])), said = `seed ${seed}: ${JSON.stringify(at.map((a) => [dirs.indexOf(a.root), a.on, a.shell]))}, gone ${[...gone]}`;
    try {
      await w.press(d.of(["fg-ag-rev-gh-o/app-7", "fg-ag-ci-gh-o/app-7"]));
      let to = fits.length === 1 ? fits[0] : null;
      if (fits.length > 1) {
        assert.deepEqual([w.sent.length, W.notes.length], [0, 0], `${said}: nothing before one is picked`);
        const names = text({ node: find(w.draw(), "fg-ap-card-github") }).match(/Agent \d/g).map((n) => Number(n.slice(6)));
        assert.deepEqual([...names].sort(), fits, said);
        const pick = d.n(names.length);
        to = names[pick];
        await w.press(`fg-ap-${pick}`);
      }
      assert.deepEqual(w.sent.map((s) => s.to), to === null || gone.has(`x${to}`) ? [] : [`x${to}`], said);
      assert.equal(W.notes.length, 1, `${said}: one word about it`);
      assert.equal(W.notes[0].level === "error", !w.sent.length, `${said}: ${JSON.stringify(W.notes)}`);
      if (w.sent.length) assert.match(W.notes[0].body, new RegExp(`Agent ${to} · Space ${to}`), said);
    } finally { W.exec = inner; w.done(); }
  }
});

test("GIT-27: single background remote timeout stays quiet, repeated timeout shows readable notice, recovery clears refresh notice without wiping user action errors", async () => {
  const r = repo();
  app({ root: r.root, on: "ssh-box" });
  const view = await open(tabProps());
  assert.equal(view.p.root, r.root);
  assert.equal(view.p.note, null);

  const inner = W.exec;
  const timeoutErr = () => new Error("`herdr.exec`: sh took longer than 30 s on ssh-box and was stopped");
  let failSnap = true;
  let snapCalls = 0;
  W.exec = async (cmd, args, opts) => {
    if (cmd === "sh" && args?.[2] === "git-snap") {
      snapCalls++;
      if (failSnap) throw timeoutErr();
    }
    return inner(cmd, args, opts);
  };
  try {
    // 1st transient background timeout: suppress modal error banner
    view.p.stale = true;
    view.p.last = 0;
    view.p.tick(cx);
    await settle();
    assert.equal(snapCalls, 1);
    assert.equal(view.p.note, null, "1st background transient timeout must not pop up a persistent error banner");

    // Simulate a 30 s timeout cost: backoff must be capped so tick() retries within 31 s instead of waiting 120 s
    view.p.cost = 30000;
    view.p.last = Date.now() - 31000;
    view.p.stale = true;
    view.p.tick(cx);
    await settle();
    assert.equal(snapCalls, 2, "capped backoff should allow retry after 31 s even after a 30 s timeout");
    assert.ok(view.p.note?.error, "2nd consecutive background timeout should surface a notice");
    assert.match(view.p.note.error, /ssh-box/, "notice should identify the remote machine");
    assert.match(view.p.note.error, /超时/, "notice should be human-readable Chinese");
    assert.doesNotMatch(view.p.note.error, /`herdr\.exec`/, "notice must not leak raw herdr.exec English text");

    // Recovery: next successful read automatically clears the refresh error notice
    failSnap = false;
    view.p.stale = true;
    view.p.last = 0;
    view.p.tick(cx);
    await settle();
    assert.equal(snapCalls, 3);
    assert.equal(view.p.note, null, "successful refresh must clear stale refresh error notice");

    // User-action error note (not from refresh) must NOT be cleared by background refresh success
    view.p.note = { error: "Push rejected: non-fast-forward", at: Date.now() };
    view.p.stale = true;
    view.p.last = 0;
    view.p.tick(cx);
    await settle();
    assert.equal(view.p.note?.error, "Push rejected: non-fast-forward", "background refresh must keep non-refresh action errors");
  } finally {
    W.exec = inner;
  }
});

test("GIT-28: manual refresh surfaces even a 1st transient timeout immediately in readable form and clears it once refresh succeeds", async () => {
  const r = repo();
  app({ root: r.root, on: "ssh-box" });
  const view = await open(tabProps());
  assert.equal(view.p.root, r.root);

  const inner = W.exec, origSleep = cx.sleep;
  const sleepers = [];
  cx.sleep = (ms) => (ms >= 1000 ? new Promise((resolve) => { sleepers.push(resolve); }) : origSleep(ms));
  let failSnap = true;
  W.exec = async (cmd, args, opts) => {
    if (cmd === "sh" && args?.[2] === "git-snap" && failSnap) {
      throw new Error("`herdr.exec`: sh took longer than 30 s on ssh-box and was stopped");
    }
    return inner(cmd, args, opts);
  };
  try {
    view.p.manualRefresh(cx);
    await settle();
    assert.equal(view.p.refreshNote?.state, "error", "manual ↻ must report error immediately on 1st failure");
    assert.ok(view.p.note?.error, "manual ↻ failure should show a note");
    assert.match(view.p.note.error, /ssh-box/);
    assert.match(view.p.note.error, /超时/);
    assert.doesNotMatch(view.p.note.error, /`herdr\.exec`/);

    // Next successful refresh clears the refresh note
    failSnap = false;
    view.p.stale = true;
    view.p.last = 0;
    view.p.tick(cx);
    await settle();
    assert.equal(view.p.note, null, "subsequent recovery must clear manual refresh error notice");
  } finally {
    W.exec = inner;
    cx.sleep = origSleep;
    for (const wake of sleepers) wake();
  }
});
