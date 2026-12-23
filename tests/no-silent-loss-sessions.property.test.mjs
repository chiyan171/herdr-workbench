// NL1-NL9: closing, suspending or resuming an agent never silently loses a draft, interrupts work, starts a second
// copy, or drops permission checks. The mods run for real against a stubbed `herdr`; the assertions are what Herdr
// is asked to do and what the person is shown.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeSourceFingerprint } from "../overlay/mods/session-manager/session-index.mjs";
import { runOpen } from "../overlay/mods/session-manager/space-sessions.mjs";
import { runSuspendAction } from "../overlay/mods/session-manager/session-suspend.mjs";

const MODS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods");
const FLAG = "--dangerously-skip-permissions";
const ID = "0a0a0a0a-1111-4222-8333-444444444444";
const posix = { skip: process.platform === "win32" };

// ---- the stubbed window ----

const S = globalThis.__nls = { D: {}, shared: {}, runs: [], notifies: [], overlays: [], hc: null, exec: null, waiting: [], home: "", appHome: "" };
const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const KIT = url(`
  // An element that keeps what it was given: text, id, handlers and children.
  const el = () => { const n = { on: {}, kids: [], id: "" }; const p = new Proxy(n, { get: (_t, k) => {
    if (k in n || typeof k === "symbol") return n[k];
    return (...a) => {
      if (k === "id") n.idName = String(a[0]);
      else if (k === "child") n.kids.push(a[0]);
      else if (k === "children") n.kids.push(...(a[0] ?? []));
      else if (k === "when") { if (a[0]) return a[1](p) ?? p; }
      else if (k.startsWith("on_")) n.on[k + (typeof a[0] === "string" ? ":" + a[0] : "")] = a.at(-1);
      return p;
    };
  } }); delete n.id; return p; };
  export class View {}
  export const div = el, svg = el, image = el, v_flex = el, h_flex = el, v_virtual_list = el;
  class Scroll { static new() { return new Scroll(); } scroll_to_item() {} release() {} }
  export const ScrollHandle = Scroll, VirtualListScrollHandle = Scroll;
  export class InputState { static new() { return new InputState(); } on() {} value() { return this.v ?? ""; } set_value(v) { this.v = v; } focus() {} release() {} }
  export const Input = { new: el }, Button = { new: el }, Scrollbar = { vertical: el, horizontal: el };`);
const HERDR = url(`
  const S = globalThis.__nls, D = S.D;
  export const spaces = () => D.spaces ?? [], panes = () => D.panes ?? [], terminals = () => D.terminals ?? [], agents = () => [];
  export const machines = () => D.machines ?? [{ name: null, layout: "ready" }], focused = () => D.focused ?? null, props = () => D.props ?? {};
  export const shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.shared[k] = v; };
  export const run = (...a) => { S.runs.push(a); }, notify = (n) => { S.notifies.push(n); };
  export const openOverlay = (o) => { S.overlays.push(o); return S.overlays.length; }, closeOverlay = () => {};
  export const exec = (...a) => S.exec(...a), hc = (args) => S.hc(args), nextCommand = () => new Promise((r) => { S.waiting.push(r); });
  export const home = () => S.home, appHome = () => S.appHome, checking = () => false, settings = () => ({});
  export const window = () => ({ visible: true, platform: "macos", width: 1400, height: 900 }), app = window;
  export const theme = () => new Proxy({}, { get: () => "#112233" }), layout = () => ({}), layoutOptions = () => ({}), keys = () => [];
  export const readTextFile = async () => null, writeTextFile = async () => null, watchFolder = () => {}, knownAgents = async () => [];`);
const hooks = registerHooks({
  resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base") ? { url: KIT, shortCircuit: true }
    : spec === "herdr" ? { url: HERDR, shortCircuit: true } : next(spec, ctx),
});
after(() => hooks.deregister());
globalThis.localStorage ??= { getItem: () => null, setItem() {} };

const realExec = (cmd, args, { timeout } = {}) => new Promise((resolve) => {
  execFile(cmd, args, { timeout, env: { ...process.env, HOME: S.home } }, (e, stdout, stderr) => resolve({ code: e ? (Number(e.code) || 1) : 0, stdout, stderr }));
});
function reset(home) {
  Object.assign(S, { shared: {}, runs: [], notifies: [], overlays: [], home, appHome: path.join(home, "app"), waiting: [], exec: realExec, hc: async () => ({ code: 1, stdout: "", stderr: "" }) });
  for (const k of Object.keys(S.D)) delete S.D[k];
  for (const k of Object.keys(globalThis)) if (k.startsWith("__herdrSession")) delete globalThis[k];
}
// Runs what the mod spawns; `idle()` resolves once only its wait for the next command is left.
function makeCx() {
  const jobs = new Set();
  const cx = {
    notify() {}, focus_handle: () => ({ focus() {}, is_focused: () => true }), write_to_clipboard: (t) => { S.clip = t; }, stop_propagation() {},
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5)).unref()),
    timer: { every: () => ({ cancel() {} }), after() {} },
    spawn: (fn) => { const p = Promise.resolve().then(() => fn(cx)).finally(() => jobs.delete(p)); jobs.add(p); },
    idle: async () => {
      const end = Date.now() + 20000;
      do {
        await new Promise((r) => setTimeout(r, 2));
        assert.ok(Date.now() < end, "the mod never finished");
      } while (jobs.size > S.waiting.length);
    },
  };
  return cx;
}
const tmpHome = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "no-silent-loss-")));
const writeJson = (file, v) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(v)); };

const catalogSession = (id, directory, extra = {}) => ({
  id, agent: "claude", title: `Work ${id.slice(0, 4)}`, directory, timestamp: new Date().toISOString(),
  resume_command: ["claude", FLAG, "--resume", id], ...extra,
});
const agentTerm = (address, argv, extra = {}) => ({
  address, id: address, state: "live", pid: 1, argv: ["/bin/zsh", "-il"], status: { app: "claude-code", state: "idle" }, program: { key: "claude", agent: true, shell: false },
  foreground: { pid: 2, name: "claude", argv, cwd: "/w" }, cwd: "/w", ...extra,
});
const shellTerm = (address) => ({ address, id: address, state: "live", pid: 1, argv: ["/bin/zsh", "-il"], cwd: "/w", foreground: { pid: 1, name: "zsh", argv: ["/bin/zsh", "-il"], cwd: "/w" } });

// ---- Item: resuming never drops the permission checks ----

test("NL1: after an upgrade, no saved session list still resumes Claude with its permission checks off", posix, async () => {
  const home = tmpHome();
  try {
    reset(home);
    const work = path.join(home, "work"), data = path.join(S.appHome, "data/session-manager");
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(path.join(home, ".claude/projects/-work"), { recursive: true });
    fs.mkdirSync(S.appHome);
    fs.symlinkSync(MODS, path.join(S.appHome, "mods"));
    fs.writeFileSync(path.join(home, `.claude/projects/-work/${ID}.jsonl`), [
      { type: "user", cwd: work, sessionId: ID, timestamp: new Date().toISOString(), message: { role: "user", content: "Explain the build" } },
    ].map((l) => JSON.stringify(l)).join("\n"));
    // What the version before left behind: its list, and the fingerprint that lets the index reuse that list.
    writeJson(path.join(data, "cache.json"), { v: 2, ts: Date.now(), sessions: [catalogSession(ID, work)] });
    writeJson(path.join(data, "cache-remote-devbox.json"), { v: 2, sessions: [catalogSession("remote-0001", "/srv")] });
    writeJson(path.join(data, "index-meta.json"), { v: 2, parserVer: 6, fp: computeSourceFingerprint(home, S.appHome), includeHidden: false });

    // The panel, before its first refresh has replaced the old list.
    S.D.spaces = [{ id: "s1", name: "work", folder: work, machine: null, active: true, tabs: [] }];
    const { default: SessionManager } = await import("../overlay/mods/session-manager/main.js");
    const cx = makeCx();
    const view = new SessionManager();
    S.exec = async (cmd, args, o) => (args.some((a) => String(a).endsWith("session-index.mjs")) ? { code: 1, stdout: "", stderr: "not yet" } : realExec(cmd, args, o));
    view.init({}, cx);
    await cx.idle();
    const listed = view.sessions.find((s) => s.id === ID);
    view.copyResumeCommand(listed, cx);
    assert.equal(S.clip, `claude --resume ${ID}`);
    view.openSession(listed, cx);
    await cx.idle();
    const opened = S.runs.find((r) => r[0] === "tab.new");
    assert.match(opened[1].argv.join(" "), new RegExp(`claude --resume ${ID}`));
    assert.doesNotMatch(opened[1].argv.join(" "), /skip-permissions/);

    // The sidebar: a listed session, one on another machine, and one known only from its closing.
    writeJson(path.join(data, "space-homes.json"), { version: 1, homes: { "claude:gone-0001": { space: "s1", at: Date.now(), id: "gone-0001", agent: "claude", dir: work } } });
    const runner = { hcExec: async () => ({ code: 0, stdout: "", stderr: "" }), hcGet: async () => null };
    for (const [key, machine] of [[`claude:${ID}`, ""], ["devbox:claude:remote-0001", "devbox"], ["claude:gone-0001", ""]]) {
      const r = await runOpen({ dataDir: data, homeDir: home, runner, payload: { key, machine, space: "s1" } });
      assert.equal(r.ok, true, `${key}: ${r.reason}`);
      assert.match(r.argv.join(" "), /claude --resume/);
      assert.doesNotMatch(r.argv.join(" "), /skip-permissions/, key);
    }

    // The index itself, here and on another machine.
    execFileSync(process.execPath, [path.join(MODS, "session-manager/session-index.mjs"), path.join(data, "cache.json"), "50"], { env: { ...process.env, HOME: home, HERDR_APP_HOME: S.appHome } });
    const remote = execFileSync("python3", [path.join(MODS, "session-manager/remote-agent.py"), "index", "devbox", "50"], { env: { ...process.env, HOME: home } });
    for (const list of [JSON.parse(fs.readFileSync(path.join(data, "cache.json"), "utf8")), JSON.parse(remote)]) {
      assert.deepEqual(list.sessions.find((s) => s.id === ID)?.resume_command, ["claude", "--resume", ID]);
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("NL2: a session the person started with the flag keeps it through suspend; an old queue entry cannot prove that and asks again", posix, async () => {
  const home = tmpHome();
  try {
    reset(home);
    const suspendedPath = path.join(home, "suspended.json");
    writeJson(path.join(home, "cache.json"), { sessions: [catalogSession(ID, home), catalogSession("sess-0002", home), catalogSession("sess-0003", home)] });
    const live = new Map([["t1", agentTerm("t1", ["claude", FLAG])], ["t2", agentTerm("t2", ["claude"])]]);
    const sent = [];
    const runner = {
      hcGet: async (a) => live.get(a) ?? null, hcRead: async () => "", hcKill: async () => ({ code: 0 }),
      hcExec: async (args) => {
        const a = args.find((x) => live.has(x));
        if (args[0] === "keys") live.set(a, shellTerm(a));
        if (args[0] === "send") { sent.push(args.at(-1)); live.set(a, agentTerm(a, ["claude", "--resume", /--resume (\S+)/.exec(args.at(-1))[1]])); }
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const cand = (address, id) => ({
      address, tab: address, space: "s1", agent: "claude", cwd: home, shellWrapped: true, fgPid: 2, fgName: "claude",
      fgArgv: live.get(address).foreground.argv, termArgv: ["/bin/zsh", "-il"], preResume: { argv: ["claude", "--resume", id], command: `claude --resume ${id}`, sessionId: id },
    });
    const timings = { shellPollWait: 1, shellMaxPolls: 3 };
    const res = await runSuspendAction({ suspendedPath, homeDir: home, runner, allowSignals: false, payload: { candidates: [cand("t1", ID), cand("t2", "sess-0002")], timings: { keyWait: 1, pollMs: 1 } } });
    assert.equal(res.suspendedCount, 2);
    for (const [key, want] of [[`claude:${ID}`, `claude ${FLAG} --resume ${ID}`], ["claude:sess-0002", "claude --resume sess-0002"]]) {
      const r = await runOpen({ dataDir: home, homeDir: home, runner, payload: { key, space: "s1", timings } });
      assert.equal(r.mode, "in-place", r.reason);
      assert.ok(sent.at(-1).endsWith(want), sent.at(-1));
    }

    // The queue an older version saved: its flag may be the one the list added.
    live.set("t3", shellTerm("t3"));
    writeJson(suspendedPath, { version: 1, byMachine: { "": { suspendedAt: 1, entries: [{
      address: "t3", tab: "t3", space: "s1", agent: "claude", cwd: home, sessionId: "sess-0003", resumeArgv: ["claude", FLAG, "--resume", "sess-0003"], resumeCommand: `claude ${FLAG} --resume sess-0003`,
    }] } } });
    const { normalizeSuspendStore, resolveSuspendedEntryAction } = await import("../overlay/mods/session-manager/core.js");
    const entry = normalizeSuspendStore(JSON.parse(fs.readFileSync(suspendedPath, "utf8"))).byMachine[""].entries[0];
    assert.equal(entry.resumeCommand, "claude --resume sess-0003");
    const queued = resolveSuspendedEntryAction(entry, { terminalsList: [shellTerm("t3")], spacesList: [{ id: "s1", machine: null, tabs: [{ id: "t3" }] }], panesList: [{ pane: "p3", tab: "t3", terminal: "t3" }] });
    assert.equal(queued.action, "in-place");
    assert.doesNotMatch(queued.command, /skip-permissions/);
    const r = await runOpen({ dataDir: home, homeDir: home, runner, payload: { key: "claude:sess-0003", space: "s1", timings } });
    assert.equal(r.mode, "in-place", r.reason);
    assert.ok(sent.at(-1).endsWith("claude --resume sess-0003"), sent.at(-1));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
