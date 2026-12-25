// The screen and the programs for tests of pull requests (pr-review, pr-create). The mods, Git and the helpers that talk to
// gh and glab are real; the two programs are forge-stub.mjs, which refuses what the real APIs refuse. Nothing here reaches a network.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-pr-review-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
export const posix = { skip: process.platform === "win32" && "the stand-in for gh is a shell script" };

export const W = globalThis.__prReview = { shared: {}, props: {}, overlays: [], notes: [], panes: [], terminals: [], spaces: [], sent: [], home: tmp, platform: "macos", jobs: 0, loops: 0, broke: null, programs: [] };
W.reset = () => Object.assign(W, { shared: {}, props: {}, overlays: [], notes: [], panes: [], terminals: [], spaces: [], sent: [], ran: [], answer: null, loud: false, focused: null, settings: null, theme: null, rows: null });
W.reset();

globalThis.fetch = async (url) => { throw new Error(`a test asked the network for ${url}`); };
// For a helper that a test starts itself: it looks again after a lost answer in 1/100 of the time.
export const hurry = ["--import", "data:text/javascript,const later=setTimeout;globalThis.setTimeout=(f,ms,...a)=>later(f,ms/100,...a)"];
export const gitEnv = { ...process.env, LC_ALL: "C", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" };
W.exec = (cmd, args, opts = {}) => {
  W.ran.push([cmd, args, opts]);
  if (args.some((a) => String(a).endsWith("agent-send.mjs"))) { W.sent.push(args.at(-1)); return Promise.resolve({ code: 0, stdout: "", stderr: "" }); }
  const said = W.answer?.(cmd, args, opts);
  if (said) return Promise.resolve(said);
  if (cmd !== "git" && cmd !== process.execPath && !W.programs.includes(cmd)) return Promise.resolve({ code: 127, stdout: "", stderr: `${cmd}: not found` });
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...gitEnv, FORGE_STATE: W.stateFile } });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    child.on("error", (e) => resolve({ code: 127, stdout, stderr: e.message })).on("close", (code) => { resolve({ code, stdout, stderr }); });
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
      else (t.set ??= {})[k] = a;
      return self;
    };
  } });
  return self;
};
W.Text = class Text {
  static new(o = {}) { return Object.assign(new Text(), { text: o.value ?? "", heard: {} }); }
  on(event, fn) { this.heard[event] = fn; return true; }
  value() { return this.text; }
  replace(text) { this.text = text; }
  type(text) { this.text = text; this.heard.change?.({}, cx); }
  set_value(text) { this.text = text; if (W.loud) this.heard.change?.({}, cx); } // Herdr says nothing to `change` here. W.loud: one that does.
  selected_range() { return { start: 0, end: 0 }; }
  set_selected_range() {} set_auto_grow() {} focus() {} blur() {} release() { return true; }
};
export const cx = W.cx = {
  bind_keys() {}, notify() {}, stop_propagation() {}, open_url() {}, write_to_clipboard(text) { W.clipboard = text; }, focus_handle: () => ({ focus() {}, is_focused: () => true }),
  sleep: () => new Promise((r) => { if (!W.over) setTimeout(r, 0); }), timer: { every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) },
  spawn: (fn) => { W.jobs++; Promise.resolve().then(() => fn(cx)).catch((e) => { W.broke = e; }).finally(() => { W.jobs--; }); },
};
// As in Herdr: the cx of a click or a draw is dead once the call is over. A task has one of its own.
const during = (fn) => { const { proxy, revoke } = Proxy.revocable(cx, {}); try { return fn(proxy); } finally { revoke(); } };
// Until every task has ended but those that wait for a command.
export const settle = async () => {
  do await new Promise((r) => setTimeout(r, 2)); while (W.jobs > W.loops);
  if (W.broke) throw W.broke;
};

const kit = `const W = globalThis.__prReview; export class View {}
  export const div = W.el, svg = W.el, image = W.el, v_flex = W.el, h_flex = W.el;
  export const v_virtual_list = (id, n, _h, key, rows) => { const el = W.el().id(id).children(rows({ start: 0, end: Math.min(n, W.rows ?? n) })); el.node.keys = Array.from({ length: n }, (_, i) => key(i)); return el; };
  const wrap = { new: W.el, markdown: W.el }, handle = { new: () => ({ at: [], scroll_to_item(...a) { this.at.push(a); }, offset: () => ({ y: 0 }), content_size: () => ({ height: 0 }), viewport_size: () => ({ height: 0 }), release() {} }) };
  export const Input = wrap, Textarea = wrap, Editor = wrap, TextView = wrap, Checkbox = wrap, PathBuilder = { stroke: W.el }, Scrollbar = { vertical: W.el, horizontal: W.el };
  export const VirtualListScrollHandle = handle, ScrollHandle = handle, InputState = W.Text, TextareaState = W.Text, EditorState = W.Text;`;
const herdr = `const W = globalThis.__prReview, no = () => null, none = () => [];
  export const exec = (...a) => W.exec(...a), hc = async () => ({ code: 1, stdout: "", stderr: "" }), run = (...a) => { W.run?.(...a); }, notify = (n) => { W.notes.push(n); };
  export const spaces = () => W.spaces, panes = () => W.panes, terminals = () => W.terminals, machines = none, keys = none, agents = none, focused = () => W.focused ?? { tab: "t1", pane: "p1" };
  export const layout = () => ({}), settings = () => W.settings ?? {}, props = () => W.props, checking = () => false, theme = () => W.theme ?? new Proxy({}, { get: () => "#808080" });
  export const shared = (k) => structuredClone(W.shared[k] ?? null), setShared = (k, v) => { W.shared[k] = JSON.parse(JSON.stringify(v)); }, // each reader gets a copy, as in Herdr
   openOverlay = (o) => { W.overlays.push(o); }, closeOverlay = () => { W.closed = true; };
  export const nextCommand = () => { W.loops++; return new Promise((ok) => { W.command = (c) => { W.loops--; ok(c); }; }); }, // W.command: gives it to the view that began to wait last
   watchFolder = (dir) => { if (W.watch) return W.watch(dir); W.loops++; return new Promise(() => {}); }, home = () => W.home, appHome = home, window = () => ({ active: true, visible: true, platform: W.platform });
  export const readTextFile = async (...a) => W.text?.(...a) ?? null, writeTextFile = async () => {};`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : next(spec, ctx)) });
export const kept = new Map();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, String(v)); } } });

// The programs the mods find: this node, and the stand-ins. A test that lets others run names them in W.programs, and
// W.answer can stand in for any.
fs.mkdirSync(path.join(tmp, "bin"));
fs.symlinkSync(path.join(ROOT, "overlay/mods"), path.join(tmp, "mods"), "junction");
const stub = (name) => { const file = path.join(tmp, "bin", name); fs.writeFileSync(file, `#!/bin/sh\nexec '${process.execPath}' '${path.join(ROOT, "tests/forge-stub.mjs")}' ${name} "$@"\n`, { mode: 0o755 }); return file; };
globalThis[Symbol.for("herdr.nodeBin.v1")] = process.execPath;
globalThis[Symbol.for("herdr.toolBins.v1")] = new Map([["gh", stub("gh")], ["glab", stub("glab")], ["hc", "/bin/hc"]]);

export const { default: GitDiff } = await import("../overlay/mods/git-diff/main.js");
export const { default: GitPanel } = await import("../overlay/mods/git-panel/main.js");
export const { ForgeController } = await import("../overlay/mods/git-panel/pr-view.js");

// ---- the screen

export const all = (el, out = []) => { const n = el?.node ?? el; if (n && typeof n === "object") { out.push(n); for (const k of n.kids ?? []) all(k, out); } return out; };
export const words = (el) => { const n = el?.node ?? el; return typeof n === "string" ? n : typeof n === "number" ? String(n) : (n?.kids ?? []).map(words).join(" "); };
export const find = (view, id) => all(during((cx) => view.render(cx))).find((n) => n.id === id);
export const click = async (view, id) => { const n = find(view, id); assert.ok(n?.click, `no button ${id} in: ${says(view).slice(0, 600)}`); during((cx) => n.click({}, cx)); await settle(); };
export const says = (view) => words(during((cx) => view.render(cx))).replace(/\u00a0/g, " ");

// ---- repositories, servers that take pushes and pull requests, and the panel on them

const { readRemotes } = await import("../overlay/mods/git-panel/forge-cli.js");
const theme = new Proxy({}, { get: () => "#808080" });
// A checkout on the branch `feat`, two commits ahead of main, and bare repositories behind a stand-in for ssh.
let count = 0;
export async function world(provider = "github", { repos = ["o/r"], remotes = { origin: "o/r" }, more = {} } = {}) {
  W.programs = ["env", "sh", ...["gh", "glab"].map((n) => path.join(tmp, "bin", n))];
  W.reset(); kept.clear(); W.shared = {}; W.platform = "macos";
  const dir = path.join(tmp, `c${++count}`), root = path.join(dir, "clone"), host = provider === "gitlab" ? "gitlab.com" : "github.com";
  fs.mkdirSync(root, { recursive: true });
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); };
  const commit = (message, files) => { for (const [name, text] of Object.entries(files)) write(name, text); git(root, "add", "-A"); git(root, "commit", "-qm", message); };
  const ssh = path.join(dir, "ssh.sh");
  fs.writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\n[ -e '${dir}/down' ] && { echo 'ssh: connect to host: Operation timed out' >&2; exit 255; }\ncmd=\${last%% *}; at=\${last#*\\'}\nexec "$cmd" "${dir}/\${at%\\'}"\n`, { mode: 0o755 });
  git(root, "init", "-q", "-b", "main"); git(root, "config", "core.sshCommand", ssh); git(root, "config", "ssh.variant", "ssh");
  commit("chore: base", { "a.txt": "one\n" });
  const state = { me: "me", repo: "-", number: 0, log: [], faults: [], next: 12, pulls: [], repos: {} };
  repos.forEach((name, i) => {
    const bare = path.join(dir, `${name}.git`);
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    git(dir, "clone", "-q", "--bare", root, bare);
    state.repos[name] = { id: 70 + i, bare, parent: null, default: "main", people: ["me", "bob", "eve"], ...more[name] };
  });
  for (const [name, repo] of Object.entries(remotes)) git(root, "remote", "add", name, `git@${host}:${repo}.git`);
  git(root, "fetch", "-q", "--all");
  git(root, "checkout", "-qb", "feat", "--no-track", `${Object.keys(remotes)[0]}/main`);
  commit("feat: two", { "a.txt": "one\ntwo\n" }); commit("feat: three\n\nBecause of three.", { "b.txt": "three\n" });
  W.stateFile = path.join(dir, "state.json");
  const save = () => fs.writeFileSync(W.stateFile, JSON.stringify(state));
  save();
  const ctx = { root, on: null, branch: "feat", remotes: await readRemotes(root, null, { force: true }), writer: () => ({ tool: "claude", model: "haiku", label: "Claude · Haiku" }), onGitChanged() {}, openDiff() {} };
  W.ran = [];
  const w = {
    provider, dir, root, git: (...a) => git(root, ...a), at: git, commit, write, ctx, state,
    view: new ForgeController(provider),
    read: () => Object.assign(state, JSON.parse(fs.readFileSync(W.stateFile, "utf8"))),
    change: (more) => { w.read(); Object.assign(state, more, { blind: false }); save(); },
    draw: () => ({ render: (c = cx) => w.view.render(theme, w.ctx, true, c) }),
    press: (id) => click(w.draw(), id),
    says: () => says(w.draw()),
    has: (id) => Boolean(find(w.draw(), id)),
    // The form, once it knows about the branch.
    open: async () => { w.draw().render(); await settle(); await w.press(`fg-${provider}-new`); w.draw().render(); await settle(); },
    submit: () => w.press(`fg-cr-submit-${provider}`),
    yes: () => w.press(`fg-cr-yes-${provider}`),
    sent: () => w.read().log.filter((l) => /^(POST|PUT|DELETE) (?!graphql)/.test(l.name)),
    pushes: () => W.ran.filter(([, args]) => args.includes("push")).map(([, args]) => args.slice(args.indexOf("push")).join(" ")),
    server: (repo, branch) => { try { return git(state.repos[repo].bare, "rev-parse", "-q", "--verify", `refs/heads/${branch}`); } catch { return null; } },
    form: () => [w.view.form.title.value(), w.view.form.body.value()],
  };
  return w;
}
