// NL1-NL15: closing, suspending or resuming an agent never silently loses a draft, interrupts work, starts a second
// copy, or drops permission checks, and a deleted session can be restored later. The mods run for real against a stubbed `herdr`; the assertions are what Herdr
// is asked to do and what the person is shown.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeSourceFingerprint } from "../overlay/mods/session-manager/session-index.mjs";
import { runBatchClose, runBatchDelete, runCatalog, runDelete, runOpen, runSyncRemote } from "../overlay/mods/session-manager/space-sessions.mjs";
import { createFastHcRunner } from "../overlay/mods/session-manager/hc-rpc.mjs";
import { runPreflightAction, runShellWrappedRestart } from "../overlay/mods/session-manager/session-restart.mjs";
import { runSaveStateAction, runSendBatchAction, runSuspendAction } from "../overlay/mods/session-manager/session-suspend.mjs";
import { collectSuspendCandidates } from "../overlay/mods/session-manager/core.js";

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
    if (k in n || k === "then" || typeof k === "symbol") return n[k];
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
  export const div = el, svg = el, image = el, v_flex = el, h_flex = el;
  // Draws every row, each with the key a click on it reports.
  export const v_virtual_list = (id, count, _size, key, draw) => { const e = el().id(id); draw({ start: 0, end: count }).forEach((row, i) => { row.rowKey = key(i); e.child(row); }); return e; };
  class Scroll { static new() { return new Scroll(); } scroll_to_item() {} release() {} }
  export const ScrollHandle = Scroll, VirtualListScrollHandle = Scroll;
  export class InputState { static new() { return new InputState(); } on() {} value() { return this.v ?? ""; } set_value(v) { this.v = v; } focus() {} release() {} }
  export const Input = { new: el }, Button = { new: el }, Textarea = Input, TextareaState = InputState, Scrollbar = { vertical: el, horizontal: el };`);
const HERDR = url(`
  const S = globalThis.__nls, D = S.D;
  export const spaces = () => D.spaces ?? [], panes = () => D.panes ?? [], terminals = () => D.terminals ?? [], agents = () => D.agents ?? [];
  export const machines = () => D.machines ?? [{ name: null, layout: "ready" }], focused = () => D.focused ?? null, props = () => D.props ?? {};
  export const shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.shared[k] = v; };
  export const run = (...a) => { S.runs.push(a); }, notify = (n) => { S.notifies.push(n); };
  export const openOverlay = (o) => { S.overlays.push(o); return S.overlays.length; }, closeOverlay = () => {};
  export const exec = (...a) => S.exec(...a), hc = (args) => S.hc(args), nextCommand = () => new Promise((r) => { S.waiting.push(r); });
  export const home = () => S.home, appHome = () => S.appHome, checking = () => false, settings = () => ({});
  export const terminalRows = () => [];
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
    const runner = { hcExec: async () => ({ code: 0, stdout: '{"running":[]}', stderr: "" }), hcGet: async () => null };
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

// ---- Item: closing never loses unsent text without asking ----

const RULE = "─".repeat(40);
const EMPTY = `Stub agent\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts`;
const DRAFT = `Stub agent\n${RULE}\n❯ half a thought\n${RULE}\n  ? for shortcuts`;
const read = (stdout) => async () => ({ code: 0, stdout, stderr: "" });
// Every way the screen can stay unknown: hc fails, hc cannot start, hc never answers, the screen comes back blank.
const UNREADABLE = { failed: async () => ({ code: 1, stdout: "", stderr: "no such terminal" }), "not started": async () => { throw new Error("hc not found"); }, "no answer": () => new Promise(() => {}), blank: read("\n\n") };
const find = (node, id) => (node?.idName === id ? node : (node?.kids ?? []).map((k) => find(k, id)).find(Boolean));
const words = (node) => (typeof node === "string" ? node : (node?.kids ?? []).map(words).join(" "));
const click = { stop_propagation() {} };
const asked = () => S.overlays.at(-1)?.props?.confirm;
const ends = () => S.runs.filter((r) => ["pane.close", "tab.close", "terminal.send_key", "terminal.paste"].includes(r[0]));

// Two tabs with an agent each, so nothing here is the last tab of its space.
function twoAgents(state = "idle") {
  S.D.spaces = [{ id: "s1", name: "work", folder: "/w", machine: null, active: true, tabs: [{ id: "tb1", name: "First", active: true }, { id: "tb2", name: "Second" }] }];
  S.D.terminals = ["1", "2"].map((n) => agentTerm(`t${n}`, ["claude", "--resume", `sess-000${n}`], { status: state }));
  S.D.panes = ["1", "2"].map((n) => ({ pane: `p${n}`, tab: `tb${n}`, terminal: `t${n}`, status: state, cwd: "/w", program: { key: "claude", name: "Claude", agent: true, shell: false } }));
  S.D.agents = ["1", "2"].map((n) => ({ address: `t${n}`, pane: `p${n}`, tab: `tb${n}`, space: "s1", status: state, title: `Work ${n}`, program: { key: "claude", name: "Claude" } }));
}

test("NL3: the sidebar's x asks before unsent text is lost, and closes nothing it could not check", async () => {
  const home = tmpHome();
  try {
    const { SpaceSessions, CLOSE_KEY } = await import("../overlay/mods/spaces-sidebar/space-sessions.js");
    const press = async (hc, { state = "idle", answer = false } = {}) => {
      reset(home); twoAgents(state); S.hc = hc;
      const cx = makeCx(), ss = new SpaceSessions();
      ss.refresh = () => {};
      ss.catalog = { bySpace: {}, byFolder: {}, links: { t1: "claude:sess-0001" } };
      ss.worker = async () => ({ ok: true, key: "claude:sess-0001", id: "sess-0001", agent: "claude" });
      ss.close(S.D.agents[0], "Work 1", cx);
      await cx.idle();
      if (answer) {
        assert.equal(asked().key, CLOSE_KEY);
        S.shared[CLOSE_KEY] = { ...asked().request, at: Date.now() };
        ss.takeRequest(cx);
        await cx.idle();
      }
    };
    await press(read(EMPTY));
    assert.deepEqual(ends(), [["pane.close", { pane: "p1" }]]);
    assert.equal(S.overlays.length, 0);

    // The first line of a long text is far above the bottom of the screen.
    const long = `Stub agent\n${RULE}\n❯ first line\n${Array.from({ length: 30 }, (_, i) => `  line ${i}`).join("\n")}\n${RULE}\n  ? for shortcuts`;
    for (const screen of [DRAFT, long, EMPTY.replace("❯ ", "❯ x")]) {
      await press(read(screen));
      assert.deepEqual(ends(), [], screen);
      assert.match(asked().detail, /没发送的内容/);
    }
    for (const [how, hc] of Object.entries(UNREADABLE)) {
      await press(hc);
      assert.deepEqual(ends(), [], how);
      assert.match(asked().detail, /没能读到|无法确认/, how);
    }
    // Work that starts while the screen is read is not interrupted either.
    await press(async () => { S.D.agents[0].status = "working"; return { code: 0, stdout: EMPTY, stderr: "" }; });
    assert.deepEqual(ends(), []);
    assert.match(asked().detail, /正在执行任务/);
    await press(read(DRAFT), { answer: true });
    assert.deepEqual(ends(), [["pane.close", { pane: "p1" }]], "yes closes it");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("NL28: when the terminal turns out to hold another conversation than the one chosen, the sidebar asks about that one before anything is erased", async () => {
  const home = tmpHome();
  try {
    const { SpaceSessions, DELETE_KEY } = await import("../overlay/mods/spaces-sidebar/space-sessions.js");
    reset(home); twoAgents();
    const cx = makeCx(), ss = new SpaceSessions(), sent = [];
    ss.refresh = () => {};
    ss.catalog = { bySpace: {}, byFolder: {}, links: { t1: "claude:sess-0001" } };
    ss.worker = async (action, ask) => {
      sent.push([action, ask.key, ask.id]);
      return ask.id === "sess-0009" ? { ok: true, key: ask.key } : { ok: false, reason: "x", now: { id: "sess-0009", key: "claude:sess-0009", agent: "claude", title: "After clear" } };
    };
    const yes = async () => { S.shared[DELETE_KEY] = { ...asked().request, at: Date.now() }; ss.takeRequest(cx); await cx.idle(); };
    ss.remove({ address: "t1", id: "sess-0001", agent: "claude", title: "Work 1" }, cx);
    await yes();
    assert.match(asked().title, /After clear/);
    assert.match(asked().detail, /没有删/);
    assert.deepEqual(ends(), [], "the tab stays until the person has answered");
    await yes();
    assert.deepEqual(sent, [["delete", "claude:sess-0001", "sess-0001"], ["delete", "claude:sess-0009", "sess-0009"]]);
    assert.deepEqual(ends(), [["pane.close", { pane: "p1" }]]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("NL4: closing many at once leaves the ones with unsent text or an unreadable screen open, and says how many", posix, async () => {
  const home = tmpHome();
  try {
    reset(home);
    const { SpaceSessions } = await import("../overlay/mods/spaces-sidebar/space-sessions.js");
    const n = [1, 2, 3], screens = { t1: EMPTY, t2: DRAFT, t3: "" }, killed = [];
    S.D.spaces = [{ id: "s1", name: "work", machine: null, tabs: [...n.map((i) => ({ id: `tb${i}` })), { id: "tb4" }] }];
    S.D.panes = n.map((i) => ({ pane: `p${i}`, tab: `tb${i}`, terminal: `t${i}` }));
    S.D.terminals = n.map((i) => agentTerm(`t${i}`, ["claude", "--resume", `sess-000${i}`]));
    const runner = {
      isRpcEnabled: true, hcGet: async (a) => S.D.terminals.find((t) => t.address === a) ?? null, hcRead: async (a) => screens[a],
      hcExec: async () => ({ code: 0, stdout: "", stderr: "" }), hcKill: async (a) => { killed.push(a); return { code: 0, viaRpc: true, result: { state: "finished" } }; },
    };
    const cx = makeCx(), ss = new SpaceSessions();
    ss.refresh = () => {};
    ss.catalog = { bySpace: {}, byFolder: {}, links: Object.fromEntries(n.map((i) => [`t${i}`, `claude:sess-000${i}`])) };
    ss.worker = (action, payload) => { assert.equal(action, "batch-close"); return runBatchClose({ dataDir: home, homeDir: home, runner, payload }); };
    ss.batchClose(n.map((i) => ({ address: `t${i}`, pane: `p${i}`, tab: `tb${i}`, spaceId: "s1", status: "idle", title: `Work ${i}` })), cx);
    await cx.idle();
    assert.deepEqual(killed, ["t1"]);
    assert.deepEqual(ends(), [["pane.close", { pane: "p1" }]]);
    assert.match(S.notifies.at(-1).body, /已关闭 1 个.*跳过 2 个/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("NL5: a tab or pane is not closed over an agent's unsent text or running work: x, Cmd+W, Cmd+Shift+W, right-click", async () => {
  const home = tmpHome();
  try {
    const { default: Tabs } = await import("../overlay/mods/tabs-names/main.js");
    const command = (name) => async (view, cx) => { S.waiting.shift()(name); };
    const routes = {
      x: async (view, cx) => find(view.render(cx), "close-tb1").on.on_click(click, cx),
      "Cmd+W": command("close-tab"),
      "Cmd+Shift+W": command("close-pane"),
      "right-click": async (view, cx) => {
        find(view.render(cx), "tab-tb1").on["on_mouse_down:right"](click, cx);
        const menu = S.overlays.pop();
        const { default: Menu } = await import(`../overlay/mods/${menu.mod}/main.js`);
        S.D.props = menu.props;
        const m = new Menu();
        m.init({}, cx);
        m.choose(2, cx);
        view.drainSharedSafeClose(cx);
      },
    };
    const go = async (route, hc, state) => {
      reset(home); twoAgents(state); S.hc = hc;
      S.D.focused = { pane: "p1", tab: "tb1", terminal: "t1" };
      const cx = makeCx(), view = new Tabs();
      view.init({}, cx);
      await cx.idle();
      await routes[route](view, cx);
      await cx.idle();
      return { view, cx };
    };
    for (const route of Object.keys(routes)) {
      const kind = route === "Cmd+Shift+W" ? ["pane.close", { pane: "p1" }] : ["tab.close", { id: "tb1" }];
      await go(route, read(EMPTY));
      assert.deepEqual(ends(), [kind], `${route}: an empty box closes without a question`);
      assert.equal(S.overlays.length, 0, route);

      const { view, cx } = await go(route, read(DRAFT));
      assert.deepEqual(ends(), [], route);
      assert.match(asked().detail, /没发送的内容/, route);
      S.shared[asked().key] = { ...asked().request, at: Date.now() };
      view.drainSharedSafeClose(cx);
      await cx.idle();
      assert.deepEqual(ends(), [kind], `${route}: yes closes it`);

      await go(route, read(EMPTY), "working");
      assert.deepEqual(ends(), [], route);
      assert.match(asked().detail, /正在执行任务/, route);
    }
    for (const [how, hc] of Object.entries(UNREADABLE)) {
      await go("x", hc);
      assert.deepEqual(ends(), [], how);
      assert.match(asked().detail, /没能读到/, how);
    }
    // A plain shell has nothing to ask about, and its screen is not read.
    reset(home); twoAgents();
    S.D.terminals[0] = shellTerm("t1"); Object.assign(S.D.panes[0], { status: null, program: { key: "zsh", shell: true } });
    S.hc = async () => assert.fail("a shell was read");
    const cx = makeCx(), view = new Tabs();
    view.init({}, cx);
    view.enqueueSafeClose({ kind: "tab", tabId: "tb1" }, cx);
    await cx.idle();
    assert.deepEqual(ends(), [["tab.close", { id: "tb1" }]]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("NL6: restart, reconnect and compact do not throw away or send what is in the input box", posix, async () => {
  const home = tmpHome();
  try {
    const { default: Pane } = await import("../overlay/mods/pane-names/main.js");
    const { default: SessionManager } = await import("../overlay/mods/session-manager/main.js");
    const { default: Orchestrator } = await import("../overlay/mods/agent-orchestrator/main.js");
    const setup = (hc) => { reset(home); twoAgents(); S.hc = hc; };

    for (const [hc, said] of [[read(DRAFT), /未发送草稿/], [UNREADABLE["no answer"], /没能读到屏幕/]]) {
      // The restart button asks for a second click first.
      setup(hc);
      const started = [];
      const cx = makeCx(), pane = new Pane();
      pane.init?.({}, cx);
      pane._runRestartWorker = async (action) => { started.push(action); return { ok: true, verified: true }; };
      pane._acquireQueueHold = async () => ({ ok: true });
      pane.triggerSessionRestart(S.D.panes[0], S.D.spaces[0], "resume", cx);
      await cx.idle();
      assert.deepEqual(started, []);
      assert.match(S.notifies.at(-1).body, said);
      pane.triggerSessionRestart(S.D.panes[0], S.D.spaces[0], "resume", cx);
      await cx.idle();
      assert.ok(started.includes("restart-shell-wrapped"), "the second click restarts it");

      // The slower check, for a session whose id the window does not know.
      const screen = hc === UNREADABLE["no answer"] ? "" : DRAFT;
      const pre = await runPreflightAction({ homeDir: home, runner: { hcGet: async () => S.D.terminals[0], hcRead: async () => screen }, payload: { address: "t1", requestedMode: "resume" } });
      assert.equal(pre.needsConfirm, true);
      assert.match(pre.confirmReason, said);

      // Reconnecting to show a new title.
      setup(hc);
      const view = new SessionManager(), ran = [], cx2 = makeCx();
      S.exec = async () => ({ code: 1, stdout: "", stderr: "" });
      view.init({}, cx2);
      await cx2.idle();
      view.runRestartWorker = async (action) => { ran.push(action); return { ok: true, verified: true }; };
      view.sessions = [catalogSession("sess-0001", "/w")];
      cx2.spawn((cx) => view.reconnectLiveSession(view.sessions[0], cx));
      await cx2.idle();
      assert.deepEqual(ran, []);
      assert.match(S.notifies.at(-1).body, /没发送的内容/);

      // Compact types into the box and presses Enter.
      setup(hc);
      const typed = [], cx3 = makeCx(), ao = new Orchestrator();
      S.exec = async (cmd, args) => { const line = [cmd, ...args].join(" "); if (/ (keys|send) /.test(line)) typed.push(line); return { code: 0, stdout: / get /.test(line) ? JSON.stringify(agentTerm("t1", ["claude"])) : "hc", stderr: "" }; };
      ao.init({}, cx3);
      await cx3.idle();
      ao.executeCompactOp({ kind: "compact", terminal: "t1", preset: "default" }, cx3);
      await cx3.idle();
      assert.deepEqual([ends(), typed], [[], []]);
      assert.equal(S.notifies.at(-1).level, "warning");
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// ---- Item: suspending asks first ----

test("NL7: suspending says how many agents stop, are interrupted or lose text, and stops none of them before a yes", posix, async () => {
  const home = tmpHome();
  try {
    const { default: SessionManager } = await import("../overlay/mods/session-manager/main.js");
    const screens = { t1: EMPTY, t2: DRAFT, t3: EMPTY };
    let view, cx, sent;
    const open = async () => {
      reset(home); twoAgents();
      S.exec = async () => ({ code: 1, stdout: "", stderr: "" });
      S.hc = async ([, address]) => ({ code: 0, stdout: screens[address], stderr: "" });
      cx = makeCx(); view = new SessionManager(); sent = [];
      view.init({}, cx);
      await cx.idle();
      view.sessions = [catalogSession("sess-0001", "/w"), catalogSession("sess-0002", "/w")];
      view.rebuildPrepared();
      view.runSuspendWorker = async (action, payload) => { sent.push([action, payload]); return { ok: true, suspendedCount: payload.candidates?.length ?? 0 }; };
    };
    const routes = {
      button: async () => find(view.render(cx), "sm-suspend-toggle").on.on_click(click, cx),
      "session-manager.suspend": async () => S.waiting.shift()("suspend"),
      "session-manager.toggle-suspend": async () => S.waiting.shift()("toggle-suspend"),
    };
    const ask = async (route) => { await routes[route](); await cx.idle(); return find(view.render(cx), "sm-suspend-card"); };
    const suspended = () => sent.filter(([a]) => a === "suspend").map(([, p]) => p.candidates.map((c) => c.address));

    for (const route of Object.keys(routes)) {
      await open();
      S.D.terminals[0].status = "working";
      const card = await ask(route);
      assert.deepEqual(suspended(), [], `${route}: nothing stops before the answer`);
      const text = words(card);
      for (const part of [/2 个 Agent 会停止/, /1 个正在执行任务或等你回复/, /1 个有没发送的内容/, /Space、标签页和分屏都会保留.*恢复/]) assert.match(text, part, route);
      assert.doesNotMatch(text, /没能读到|空白会话/, route);
      // Enter and Escape are both a no.
      for (const key of ["enter", "escape"]) {
        view.render(cx).on.on_key_down({ key }, cx);
        await cx.idle();
        assert.equal(find(view.render(cx), "sm-suspend-card"), undefined, key);
        assert.deepEqual(suspended(), [], key);
        await ask(route);
      }
      // An agent that starts while the question is up was not in it.
      S.D.spaces[0].tabs.push({ id: "tb3", name: "Third" });
      S.D.terminals.push(agentTerm("t3", ["claude", "--resume", "sess-0003"]));
      S.D.panes.push({ ...S.D.panes[0], pane: "p3", tab: "tb3", terminal: "t3" });
      find(view.render(cx), "sm-sus-ok").on.on_click(click, cx);
      await cx.idle();
      assert.deepEqual(suspended(), [["t1", "t2"]], route);
    }

    // Counts that are zero are left out, and a screen nobody could read is said.
    await open();
    S.hc = read(EMPTY);
    assert.doesNotMatch(words(await ask("button")), /正在执行|没发送|没能读到/);
    await open();
    S.hc = UNREADABLE.failed;
    S.D.terminals.forEach((t) => { t.foreground.argv = ["claude"]; });
    view.sessions = []; view.rebuildPrepared();
    assert.match(words(await ask("button")), /2 个没能读到屏幕.*没有对话记录的空白会话会直接关闭/);

    // Resuming goes ahead without a question.
    await open();
    S.exec = async () => ({ code: 0, stdout: '{"running":[]}', stderr: "" });
    S.D.terminals = S.D.terminals.map((t) => shellTerm(t.address));
    writeJson(path.join(S.appHome, "data/session-manager/suspended.json"), { version: 2, byMachine: { "": { suspendedAt: 1, entries: [{ address: "t1", pane: "p1", tab: "tb1", space: "s1", agent: "claude", cwd: "/w", sessionId: "sess-0001", resumeArgv: ["claude", "--resume", "sess-0001"], resumeCommand: "claude --resume sess-0001" }] } } });
    // A module of its own, because the list is read from disk once.
    const { default: Fresh } = await import("../overlay/mods/session-manager/main.js?resume");
    S.waiting.length = 0;
    cx = makeCx(); view = new Fresh();
    view.init({}, cx);
    view.runSuspendWorker = async (action, payload) => { sent.push([action, payload]); return { ok: true, results: [] }; };
    await cx.idle();
    await routes["session-manager.toggle-suspend"]();
    await cx.idle();
    assert.deepEqual(sent.filter(([a]) => a === "send-batch").map(([, p]) => p.items.map((i) => i.address)), [["t1"]]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("NL7b: suspending offers the agents of the other connected machines too, says what stops where, and stops only what was agreed to", posix, async () => {
  const home = tmpHome();
  try {
    const remote = (machine, session) => {
      const address = `${machine}/t1`;
      S.D.machines.push({ name: machine, layout: "ready" });
      S.D.spaces.push({ id: `${machine}/s`, name: "far", folder: "/w", machine, tabs: [{ id: `${machine}/tb`, name: "Far" }] });
      S.D.terminals.push(agentTerm(address, ["claude", "--resume", session]));
      S.D.panes.push({ ...S.D.panes[0], pane: `${machine}/p`, tab: `${machine}/tb`, terminal: address });
    };
    let view, cx, sent, fail;
    const open = async (queue = {}) => {
      reset(home); twoAgents(); fail = "";
      S.D.machines = [{ name: null, layout: "ready" }];
      remote("boxa", "sess-000a"); remote("boxb", "sess-000b");
      S.D.machines.push({ name: "gone", layout: "asleep" });
      S.exec = async () => ({ code: 1, stdout: "", stderr: "" });
      S.hc = async () => ({ code: 0, stdout: EMPTY, stderr: "" });
      writeJson(path.join(S.appHome, "data/session-manager/suspended.json"), { version: 2, byMachine: queue });
      cx = makeCx(); view = new (await import(`../overlay/mods/session-manager/main.js?several${Math.random()}`)).default(); sent = [];
      view.init({}, cx);
      await cx.idle();
      view.runSuspendWorker = async (action, payload) => {
        if (action === "suspend") sent.push([payload.machine, payload.candidates.map((c) => c.address)]);
        if (payload.machine === fail) throw new Error("no answer");
        return { ok: true, suspendedCount: payload.candidates?.length ?? 0 };
      };
    };
    const press = async (id) => { find(view.render(cx), id).on.on_click(click, cx); await cx.idle(); };
    const HERE = ["", ["t1", "t2"]], A = ["boxa", ["boxa/t1"]], B = ["boxb", ["boxb/t1"]];

    await open();
    S.D.terminals.find((t) => t.address === "boxa/t1").status = "working";
    await press("sm-suspend-toggle");
    const text = words(find(view.render(cx), "sm-suspend-card"));
    for (const part of [/3 台设备上的 4 个 Agent/, /这台电脑：2 个 Agent 会停止。/, /boxa：1 个 Agent 会停止；1 个正在执行任务/, /boxb：1 个 Agent 会停止。/]) assert.match(text, part);
    assert.deepEqual(sent, [], "nothing stops before the answer");
    await press("sm-sus-all");
    assert.deepEqual(sent, [HERE, A, B]);

    await open();
    await press("sm-suspend-toggle");
    await press("sm-sus-ok");
    assert.deepEqual(sent, [HERE], "only this computer");

    // One machine that does not answer keeps no other from being suspended.
    await open();
    fail = "boxa";
    await press("sm-suspend-toggle");
    await press("sm-sus-all");
    assert.deepEqual(sent, [HERE, A, B]);
    assert.ok(S.notifies.some((n) => n.level === "error" && /no answer/.test(n.body)));

    // Nothing runs here: the others can still be suspended from here.
    await open();
    S.D.terminals = S.D.terminals.map((t) => (t.address.includes("/") ? t : shellTerm(t.address)));
    view.rebuildPrepared();
    await press("sm-suspend-toggle");
    assert.equal(find(view.render(cx), "sm-sus-ok"), undefined);
    await press("sm-sus-all");
    assert.deepEqual(sent, [A, B]);

    // A queue that waits on another machine is not replaced.
    const entry = { address: "boxa/t9", agent: "claude", cwd: "/w", sessionId: "sess-0009", resumeArgv: ["claude", "--resume", "sess-0009"], resumeCommand: "claude --resume sess-0009" };
    await open({ boxa: { machine: "boxa", suspendedAt: 1, entries: [entry] } });
    await press("sm-suspend-toggle");
    assert.match(words(find(view.render(cx), "sm-suspend-card")), /boxa 还有待恢复的 Agent，这次不挂起/);
    await press("sm-sus-all");
    assert.deepEqual(sent, [HERE, B]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// Herdr stops a render after 50 ms, and the panel then shows "This view could not be re-rendered".
test("NL7c: a drawing of the panel does not go through the trash again", posix, async () => {
  const home = tmpHome();
  try {
    reset(home); twoAgents();
    S.exec = async () => ({ code: 1, stdout: "", stderr: "" });
    let read = 0;
    const trashed = Array.from({ length: 5 }, (_, i) => Object.defineProperty(catalogSession(`gone-000${i}`, "/w", { deleted_at: 1, machine: "" }), "title", { enumerable: true, get: () => { read++; return `Gone ${i}`; } }));
    const { default: SessionManager } = await import(`../overlay/mods/session-manager/main.js?trash${Math.random()}`);
    const cx = makeCx(), view = new SessionManager();
    view.init({}, cx);
    await cx.idle();
    globalThis.__herdrSessionManagerCache2.trashed = trashed;
    view.rebuildPrepared();
    view.render(cx);
    assert.ok(read > 0);
    read = 0;
    for (let i = 0; i < 3; i++) {
      view.rebuildPrepared();
      assert.match(words(view.render(cx)), /回收站\s*5/);
    }
    assert.equal(read, 0, "read again though nothing in it changed");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// ---- Item: a running session is only ever jumped to ----

test("NL8: a running session offers no restore and cannot be started a second time; a closed one starts once", posix, async () => {
  const home = tmpHome();
  try {
    const { default: SessionManager } = await import("../overlay/mods/session-manager/main.js");
    const { default: Scheduler } = await import("../overlay/mods/scheduler/main.js");
    const starts = () => S.runs.filter((r) => r[0] === "tab.new" || r[0] === "space.new");
    let view, cx;
    const open = async (id) => {
      reset(home); twoAgents();
      S.D.spaces.push({ id: "s2", name: "other", folder: "/w2", machine: null, tabs: [] });
      S.exec = async () => ({ code: 0, stdout: "", stderr: "" });
      cx = makeCx(); view = new SessionManager();
      view.init({}, cx);
      await cx.idle();
      view.sessions = ["sess-0001", "sess-0002", "sess-0009"].map((id) => catalogSession(id, "/w"));
      view.rebuildPrepared();
      view.detailKey = `claude:${id}`;
      return view.render(cx);
    };

    const running = await open("sess-0001");
    for (const gone of ["sm-d-restore", "sm-d-spaces", "sm-sp-new", "sm-d-origin-back", "sm-d-origin-set"]) assert.equal(find(running, gone), undefined, gone);
    assert.doesNotMatch(words(running), /恢复对话|新建标签页/);
    assert.ok(find(running, "sm-d-reconnect"));
    find(running, "sm-d-jump").on.on_click(click, cx);
    // Whoever asks, and whatever Space they name.
    for (const targetSpaceId of [null, "s2", "__NEW__"]) view.openSession(view.sessions[0], cx, { targetSpaceId });
    await cx.idle();
    assert.deepEqual(starts(), []);
    assert.equal(S.runs.filter((r) => r[0] === "pane.focus" && r[1].pane === "p1").length, 4, "every click goes to it");

    // Not running: it starts where the person chose, and once, even when they change their mind while it starts.
    const closed = await open("sess-0009");
    find(closed, "sm-sp-s2").on.on_click(click, cx);
    find(view.render(cx), "sm-d-restore").on.on_click(click, cx);
    find(view.render(cx), "sm-sp-new").on.on_click(click, cx);
    find(view.render(cx), "sm-d-restore").on.on_click(click, cx);
    await cx.idle();
    assert.deepEqual(starts().map((r) => [r[0], r[1].space]), [["tab.new", "s2"]]);

    // The scheduler's "open" for a job whose session is running.
    reset(home); twoAgents();
    Scheduler.prototype.openJobSession({ name: "Nightly", agent: "claude", sessionId: "sess-0001", cwd: "/w" }, makeCx());
    assert.deepEqual(starts(), []);
    assert.ok(S.runs.some((r) => r[0] === "pane.focus" && r[1].pane === "p1"));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("NL9: an agent that only shares the folder does not make a closed session look running, so it can still be opened", posix, async () => {
  const home = tmpHome();
  try {
    const minutes = (n) => Date.now() - n * 60000;
    // One session, last used 10 minutes ago, and one other agent in its folder.
    const opened = async (argv, extra) => {
      reset(home); twoAgents();
      S.D.spaces[0].tabs.pop(); S.D.panes.pop();
      S.D.terminals = [{ ...agentTerm("t1", argv, { status: "idle", title: "Claude Code" }), ...extra }];
      S.exec = async () => ({ code: 0, stdout: "", stderr: "" });
      // Links are remembered per terminal: a module of its own for each case.
      const { default: SessionManager } = await import(`../overlay/mods/session-manager/main.js?nl9=${encodeURIComponent(JSON.stringify([argv, extra]))}`);
      const cx = makeCx(), view = new SessionManager();
      view.init({}, cx);
      await cx.idle();
      view.sessions = [catalogSession("sess-0009", "/w", { timestamp: new Date(minutes(10)).toISOString() })];
      view.rebuildPrepared();
      view.detailKey = "claude:sess-0009";
      const restore = find(view.render(cx), "sm-d-restore");
      restore?.on.on_click(click, cx);
      await cx.idle();
      return S.runs.filter((r) => r[0] === "tab.new").length;
    };
    assert.equal(await opened(["claude", "--resume", "sess-0002"], { turn: 3, created_ms: minutes(60) }), 1, "it runs another session");
    assert.equal(await opened(["claude"], { turn: 0, created_ms: minutes(60) }), 1, "nothing was said in it yet");
    assert.equal(await opened(["claude"], { turn: 1, created_ms: minutes(9) }), 1, "it opened after the session went quiet");
    // These may well be running it, and starting a second copy is worse than a jump.
    assert.equal(await opened(["claude"], { turn: 1, created_ms: minutes(60) }), 0);
    assert.equal(await opened(["claude", "--continue"], { turn: 0, created_ms: minutes(1) }), 0);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// ---- Resuming types the command once ----

test("NL10: the resume command is typed once, even when the core is slow to answer", posix, async () => {
  const home = tmpHome();
  const typed = [], late = 3000;
  let runner;
  // A core that types at once and answers late, and an `hc` that types too.
  const server = net.createServer((sock) => {
    sock.unref();
    sock.on("error", () => {});
    sock.on("data", (d) => {
      for (const line of String(d).split("\n").filter(Boolean)) {
        const { id, method, params } = JSON.parse(line);
        if (method === "terminal.send" || method === "terminal.keys") typed.push(params.text ?? params.keys.join(" "));
        setTimeout(() => sock.writable && sock.write(`${JSON.stringify({ id, result: {} })}\n`), late).unref();
      }
    });
  });
  try {
    const socketPath = path.join(home, "s"), log = path.join(home, "cli.log"), hc = path.join(home, "hc");
    fs.writeFileSync(hc, `#!/bin/sh\necho "$*" >> '${log}'\necho screen\n`, { mode: 0o755 });
    // macOS holds up the first run of a new file for longer than the limits below.
    execFileSync(hc); fs.rmSync(log);
    await new Promise((r) => server.listen(socketPath, r));
    runner = createFastHcRunner({ socketPath, resolveBinFn: () => hc, homeDir: home });
    const cli = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "");
    assert.equal((await runner.hcExec(["send", "--force", "t1", "claude --resume x"], 200)).code, 1);
    await runner.hcExec(["keys", "t1", "ctrl+c"], 200);
    assert.deepEqual([typed, cli()], [["claude --resume x", "ctrl+c"], ""]);
    // Reading twice does no harm, so that still falls back.
    assert.equal((await runner.hcExec(["read", "t1"], 1500)).stdout, "screen\n");

    // The core's own wait, measured at 5.2 s, fits in what a resume allows it.
    let live = shellTerm("t1");
    const slow = { hcGet: async () => live, hcExec: async (args, ms) => { if (args[0] === "read") return { code: 0, stdout: "", stderr: "" }; live = agentTerm("t1", ["claude", "--resume", "sess-0001"]); return ms > 5200 ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "timeout" }; } };
    const r = await runSendBatchAction({ runner: slow, homeDir: home, payload: { items: [{ address: "t1", command: "claude --resume sess-0001", sessionId: "sess-0001", agent: "claude" }], timings: { shellPollWait: 1 } } });
    assert.deepEqual(r.results, [{ address: "t1", ok: true, reason: "started" }]);
    live = shellTerm("t1");
    const reset = await runShellWrappedRestart({ runner: slow, homeDir: home, lockPath: path.join(home, "lock.json"), payload: { address: "t1", mode: "shell-reset" } });
    assert.deepEqual([reset.ok, reset.reason], [true, ""]);
  } finally { runner?.close(); server.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

// ---- Resuming never runs what the person had half typed ----

test("NL15: resetting a shell clears the half-typed command, and never runs it", posix, async () => {
  const home = tmpHome(), ran = [];
  let line = "rm -rf notes ";
  const runner = { hcGet: async () => shellTerm("t1"), hcExec: async (args) => {
    if (args[0] === "keys" && args[2] === "ctrl+c") line = "";
    if (args[0] === "send") { ran.push(line + args.at(-1)); line = ""; }
    return { code: 0, stdout: "", stderr: "" };
  } };
  const r = await runShellWrappedRestart({ runner, homeDir: home, lockPath: path.join(home, "lock.json"), payload: { address: "t1", mode: "shell-reset" } });
  assert.deepEqual([r.ok, ran], [true, ["clear"]]);
  fs.rmSync(home, { recursive: true, force: true });
});

test("NL14: text waiting at a shell prompt is never run by a resume: it stays there, and the session opens in a new tab", posix, async () => {
  const home = tmpHome(), file = path.join(home, "app/data/session-manager/suspended.json"), ids = ["1", "2", "3", "4", "5", "6"];
  const ran = [], terms = {}, wait = (ms) => new Promise((r) => setTimeout(r, ms).unref());
  let runner, answerAfter = 0;
  // The core as measured: it answers one connection's requests in turn, holds a send while unsent text is fresh (60 s,
  // here 400 ms), then types it behind that text, and drops it when the connection closes first.
  const server = net.createServer((sock) => {
    let open = true, turn = Promise.resolve();
    sock.unref();
    sock.on("error", () => {});
    sock.on("close", () => { open = false; });
    const answer = async ({ id, method, params: p }) => {
      const t = terms[p.terminal];
      let result = {};
      if (method === "terminal.get") result = t.info;
      if (method === "terminal.read") result = { text: t.screen + t.line };
      if (method === "terminal.keys") Object.assign(t, { info: shellTerm(p.terminal), screen: `Bye%${" ".repeat(80)}~/w\n> ` });
      if (method === "terminal.send") {
        if (t.fresh) await wait(400);
        if (!open) return;
        ran.push(t.line + p.text);
        Object.assign(t, { line: "", fresh: false, info: agentTerm(p.terminal, p.text.split(" ")) });
        await wait(answerAfter);
      }
      if (open) sock.write(`${JSON.stringify({ id, result })}\n`);
    };
    sock.on("data", (d) => { for (const line of String(d).split("\n").filter(Boolean)) turn = turn.then(() => answer(JSON.parse(line))); });
  });
  try {
    await new Promise((r) => server.listen(path.join(home, "s"), r));
    runner = createFastHcRunner({ socketPath: path.join(home, "s"), resolveBinFn: () => "/usr/bin/false", homeDir: home });
    reset(home);
    S.D.spaces = [{ id: "s1", name: "work", folder: "/w", machine: null, active: true, tabs: ids.map((n) => ({ id: `tb${n}`, name: `Tab ${n}` })) }];
    S.D.panes = ids.map((n) => ({ pane: `p${n}`, tab: `tb${n}`, terminal: `t${n}`, cwd: "/w", program: { key: "claude", agent: true, shell: false } }));
    for (const n of ids) terms[`t${n}`] = { line: "", screen: "❯ ", info: agentTerm(`t${n}`, ["claude", "--resume", `sess-000${n}`]) };
    S.D.terminals = Object.values(terms).map((t) => t.info);
    const cap = collectSuspendCandidates({ machine: "", spacesList: S.D.spaces, panesList: S.D.panes, terminalsList: S.D.terminals, sessions: [], homeDir: home });
    assert.equal((await runSuspendAction({ suspendedPath: file, payload: { machine: "", ...cap, timings: { settleWait: 5 } }, runner, homeDir: home })).suspendedCount, 6);

    // The first is left alone; a reopened window draws its prompt without the blanks zsh put before it. The others: text
    // from a while ago, text from just now, a program's question, a command that goes on in a second line and looks like
    // the prompt there, and one whose last line is the end of the prompt.
    terms.t1.screen = "~/w\n> ";
    terms.t2.line = "rm -rf notes ";
    Object.assign(terms.t3, { line: "git push -f ", fresh: true });
    terms.t4.screen += "./clean.sh\nDelete all? [y/N] ";
    terms.t5.screen += "rm -rf notes \\\n> ";
    terms.t6.screen += "rm -rf \\\nw\n> ";
    S.D.terminals = Object.values(terms).map((t) => t.info);
    S.exec = async () => ({ code: 0, stdout: '{"running":[]}', stderr: "" });
    const { default: SessionManager } = await import("../overlay/mods/session-manager/main.js?half-typed");
    const cx = makeCx(), view = new SessionManager();
    view.init({}, cx);
    view.runSuspendWorker = async (action, payload) => (action === "send-batch" ? runSendBatchAction({ payload, runner, homeDir: home }) : runSaveStateAction({ suspendedPath: file, payload }));
    await cx.idle();
    view.toggleSuspendForMachine("", cx, "resume");
    await cx.idle();
    await wait(500);
    assert.deepEqual(ran, ["claude --resume sess-0001"]);
    assert.deepEqual([terms.t2.line, terms.t3.line], ["rm -rf notes ", "git push -f "]);
    assert.deepEqual(S.runs.filter((r) => r[0] === "tab.new").map((r) => [r[1].space, /sess-\d+/.exec(r[1].argv.join(" "))[0]]), [["s1", "sess-0002"], ["s1", "sess-0003"], ["s1", "sess-0004"], ["s1", "sess-0005"], ["s1", "sess-0006"]]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).byMachine, {});

    // Text begun after that look: the resume gives up first, and must not go in later either.
    ran.length = 0;
    assert.equal((await runner.hcExec(["send", "--force", "t3", "claude --resume x"], 200)).code, 1);
    await wait(500);
    assert.deepEqual([ran, terms.t3.line], [[], "git push -f "]);

    // Several at once do not wait for each other's answers until the last ones run out of time.
    Object.assign(terms.t3, { line: "", fresh: false });
    answerAfter = 300;
    assert.deepEqual((await Promise.all(["t1", "t2", "t3"].map((t) => runner.hcExec(["send", "--force", t, "x"], 800)))).map((r) => r.code), [0, 0, 0]);
  } finally { runner?.close(); server.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

// ---- Item: a deleted session can be restored after the undo bar is gone ----

const OTHER = "0b0b0b0b-1111-4222-8333-444444444444";
// This computer, and one reached over SSH: a folder that commands for "devbox" run in.
const MACHINES = [null, "devbox"].map((machine) => ({
  name: machine ?? "this computer", machine, prefix: machine ? `${machine}:` : "",
  home: (home) => (machine ? path.join(home, "devbox") : home),
  data: (home) => (machine ? path.join(home, "devbox/.config/herdr-session-manager") : path.join(home, "app/data/session-manager")),
}));
const transcript = (box, folder, id, cwd, text) => {
  const file = path.join(box, ".claude/projects", folder, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: "user", cwd, sessionId: id, entrypoint: "cli", message: { role: "user", content: text } })}\n`);
  return file;
};
let windows = 0;
// A new window on what is on disk: nothing an earlier one kept in memory is left.
async function openSessions(home, { machine }, width = 1400) {
  reset(home);
  fs.cpSync(path.join(MODS, "session-manager"), path.join(S.appHome, "mods/session-manager"), { recursive: true });
  S.D.spaces = [{ id: "s1", name: "work", folder: "/srv/shop", machine, active: true, tabs: [] }];
  S.D.machines = [{ name: null, layout: "ready" }, { name: "devbox", layout: "ready" }];
  S.exec = (cmd, args, o = {}) => (o.on
    ? new Promise((resolve) => { execFile(cmd, args, { cwd: path.join(home, o.on), env: { PATH: process.env.PATH, HOME: path.join(home, o.on) } }, (e, stdout, stderr) => resolve({ code: e ? (Number(e.code) || 1) : 0, stdout, stderr })); })
    : realExec(cmd, args, o));
  fs.mkdirSync(path.join(home, "devbox"), { recursive: true });
  const { default: SessionManager } = await import(`../overlay/mods/session-manager/main.js?window=${++windows}`);
  const cx = makeCx(), view = new SessionManager();
  cx.sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());
  view.init({}, cx);
  view.size = { width, height: 900 };
  await cx.idle();
  const w = {
    view, cx, ui: () => view.render(cx),
    // A handler's `cx` is good only until it returns.
    act: async (handler, ...args) => {
      let live = true;
      handler(...args, { ...cx, notify() { assert.ok(live, "a cx was used after its call"); } });
      live = false;
      await cx.idle();
    },
    press: (id) => { const el = find(w.ui(), id); assert.ok(el, `${id} is on screen`); return w.act(el.on.on_click, click); },
    rows: () => find(w.ui(), "sm-vlist")?.kids ?? [],
    // `x` from the right edge, where the button is.
    pressRow: (key, x) => {
      const ui = w.ui();
      const holder = (n) => (n?.on?.["on_mouse_down:left"] && n.idName !== "session-manager" && find(n, "sm-vlist") ? n : (n?.kids ?? []).map(holder).find(Boolean));
      holder(ui).on["on_mouse_down:left"]({ bounds: { width: 500 }, local_position: { x: 500 - x } });
      return w.act(find(ui, "sm-vlist").on.on_item_click, key);
    },
    remove: async (key) => { view.detailKey = key; await w.press("sm-d-del"); },
  };
  return w;
}

for (const M of MACHINES) {
  test(`NL11: a session deleted on ${M.name} comes back from the trash as it was, long after the undo bar and the window are gone`, posix, async () => {
    const home = tmpHome();
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const box = M.home(home), key = (id) => `${M.prefix}claude:${id}`;
      // A folder name nobody could work out from the directory.
      const file = transcript(box, "moved-by-hand", ID, "/srv/shop", "Explain the build"), body = fs.readFileSync(file, "utf8");
      const other = transcript(box, "moved-by-hand", OTHER, "/srv/shop", "Write the notes");
      const sideFile = path.join(file.slice(0, -6), "tool-results/1.txt");
      fs.mkdirSync(path.dirname(sideFile), { recursive: true });
      fs.writeFileSync(sideFile, "kept");
      // Codex keeps its own list, where the person archived this one before Herdr saw it.
      fs.mkdirSync(path.join(box, ".codex"));
      const codex = (sql) => { const db = new DatabaseSync(path.join(box, ".codex/state_5.sqlite")); try { return sql.startsWith("SELECT") ? db.prepare(sql).get() : db.exec(sql); } finally { db.close(); } };
      codex(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, name TEXT, preview TEXT, first_user_message TEXT, rollout_path TEXT, has_user_event INTEGER, tokens_used INTEGER, updated_at INTEGER, updated_at_ms INTEGER, source TEXT, is_pinned INTEGER, archived INTEGER, archived_at INTEGER, attached_thread_parent_id TEXT);
        INSERT INTO threads VALUES ('cx-1', '/srv/shop', 'Old codex work', '', '', 'Old codex work', '', 1, 50, 1700000000, 1700000000000, 'cli', 0, 1, 1700000000, '')`);

      let w = await openSessions(home, M);
      assert.equal(find(w.ui(), "sm-b-__TRASH__"), undefined, "no trash row while it is empty");
      w.view.detailKey = key(ID);
      await w.press("sm-d-ren");
      w.view.renameInput.set_value("Build, explained");
      await w.press("sm-ren-ok");
      await w.press("sm-d-pin");
      await w.press("sm-d-arch");
      for (const k of [key(ID), key(OTHER), `${M.prefix}codex:cx-1`]) await w.remove(k);
      assert.ok(!fs.existsSync(file) && !fs.existsSync(other));

      w = await openSessions(home, M);
      assert.equal(find(w.ui(), "sm-undo-toast"), undefined);
      assert.match(words(find(w.ui(), "sm-b-__TRASH__")), /回收站 3/);
      await w.press("sm-b-__TRASH__");
      const rows = w.rows().map(words);
      assert.deepEqual(rows.map((r) => /Old codex work|Write the notes|Build, explained/.exec(r)?.[0]), ["Old codex work", "Write the notes", "Build, explained"], "newest deletion first");
      for (const r of rows) assert.match(r, /shop.*刚刚删除|刚刚删除.*shop/);
      assert.match(words(find(w.ui(), "sm-trash-note")), M.machine ? /不会自动清理/ : /7 天/);

      // The row is not a session to open, rename, pin or select. Only its button does something.
      await w.pressRow(`trash:${key(ID)}`, 200);
      await w.act(find(w.ui(), "sm-vlist").on.on_item_secondary_click, `trash:${key(ID)}`, {});
      for (const id of ["sm-row-dock", "sm-d-back", "sm-d-restore", "sm-batch-toggle"]) assert.equal(find(w.ui(), id), undefined, id);
      assert.equal(w.rows().length, 3);

      await w.pressRow(`trash:${key(ID)}`, 20);
      await w.pressRow(`trash:${M.prefix}codex:cx-1`, 20);
      assert.equal(fs.readFileSync(file, "utf8").startsWith(body), true);
      assert.equal(fs.readFileSync(sideFile, "utf8"), "kept");
      assert.equal(codex("SELECT archived FROM threads").archived, 1);

      // The narrow layout, for the last one.
      w = await openSessions(home, M, 380);
      const back = w.view.sessions.find((s) => s.id === ID);
      assert.deepEqual([back.title, back.pinned, back.archived, back.source_path], ["Build, explained", true, true, file]);
      assert.equal(w.view.sessions.find((s) => s.id === "cx-1").archived, true);
      await w.press("sm-sc-trash");
      assert.equal(w.rows().length, 1);
      await w.pressRow(`trash:${key(OTHER)}`, 20);
      assert.ok(fs.existsSync(other));
      assert.equal(find(w.ui(), "sm-sc-trash"), undefined);
      assert.match(w.rows().map(words).join(" "), /Write the notes/, "the emptied trash gives way to the sessions");
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  test(`NL12: on ${M.name}, the trash lists only what can be restored, and says so when a restore fails`, posix, async () => {
    const home = tmpHome();
    try {
      const box = M.home(home), data = M.data(home), key = (id) => `${M.prefix}claude:${id}`;
      const trash = path.join(data, "trash"), overrides = () => JSON.parse(fs.readFileSync(path.join(data, "overrides.json"), "utf8"));
      const op = (action, items) => JSON.parse(M.machine
        ? execFileSync("python3", [path.join(MODS, "session-manager/remote-agent.py"), "op", action, JSON.stringify({ items })], { env: { ...process.env, HOME: box } })
        : execFileSync(process.execPath, [path.join(MODS, "session-manager/session-ops.mjs"), path.join(data, "overrides.json"), path.join(data, "cache.json"), action, JSON.stringify({ items })], { env: { ...process.env, HOME: box } }));
      const claude = (id) => ({ agent: "claude", id });
      const listed = async () => { const w = await openSessions(home, M); if (find(w.ui(), "sm-b-__TRASH__")) await w.press("sm-b-__TRASH__"); return [w, w.rows().map((r) => r.rowKey).filter((k) => k.startsWith("trash:"))]; };

      // Deleted by the version before this one, which noted no origin. The folder of the second is gone.
      const at = Date.now() - 3600000, week = Date.now() - 8 * 86400000;
      const old = transcript(box, "-srv-my-shop", ID, "/srv/my.shop", "Old one");
      const lost = transcript(box, "-srv-gone", "gone-0001", "/srv/gone", "No place to go");
      for (const f of [old, lost]) { fs.mkdirSync(path.join(trash, String(at)), { recursive: true }); fs.renameSync(f, path.join(trash, String(at), path.basename(f))); }
      fs.rmdirSync(path.dirname(lost));
      const meta = { archived: null, title: null, pinned: null };
      writeJson(path.join(data, "overrides.json"), { titles: {}, archived: {}, pinned: {}, deleted: { [`claude:${ID}`]: at, "claude:gone-0001": at }, deletedMeta: { [`claude:${ID}`]: meta, "claude:gone-0001": meta } });
      let [w, keys] = await listed();
      assert.deepEqual(keys, [`trash:${key(ID)}`]);
      await w.pressRow(keys[0], 20);
      assert.ok(fs.existsSync(old));

      // Undoing the second delete leaves the first one in the trash, where it can still be restored.
      const other = transcript(box, "-srv-my-shop", OTHER, "/srv/my.shop", "Second one");
      w = await openSessions(home, M);
      await w.remove(key(ID));
      await w.press("sm-undo-x");
      await w.remove(key(OTHER));
      await w.press("sm-undo-run");
      assert.deepEqual([fs.existsSync(old), fs.existsSync(other)], [false, true]);
      // A second window that still shows it deletes it again.
      op("delete", [claude(ID)]);
      [w, keys] = await listed();
      assert.deepEqual(keys, [`trash:${key(ID)}`]);

      // Something else took its place: nothing is overwritten, and it stays in the trash.
      fs.writeFileSync(old, "newer");
      await w.pressRow(keys[0], 20);
      assert.match(`${S.notifies.at(-1).title} ${S.notifies.at(-1).body}`, /没能恢复.*同名文件/);
      assert.equal(fs.readFileSync(old, "utf8"), "newer");
      assert.deepEqual(w.rows().map((r) => r.rowKey), keys);
      fs.rmSync(old);
      await w.pressRow(keys[0], 20);
      assert.match(fs.readFileSync(old, "utf8"), /Old one/);

      // Cut short after it was noted and before the file moved.
      op("delete", [claude(ID)]);
      fs.renameSync(path.join(trash, String(overrides().deleted[`claude:${ID}`]), `${ID}.jsonl`), old);
      [w, keys] = await listed();
      await w.pressRow(keys[0], 20);
      assert.ok(w.view.sessions.some((s) => s.id === ID));

      // The file goes while the list is open.
      op("delete", [claude(ID)]);
      [w, keys] = await listed();
      fs.rmSync(path.join(trash, String(overrides().deleted[`claude:${ID}`])), { recursive: true });
      await w.pressRow(keys[0], 20);
      assert.match(S.notifies.at(-1).body, /文件已被清理/);
      assert.equal(w.view.sessions.some((s) => s.id === ID), false);
      assert.deepEqual((await listed())[1], []);

      // Deleted for good from the sidebar.
      op("delete", [claude(OTHER)]);
      assert.equal((await listed())[1].length, 1);
      op("purge", [claude(OTHER)]);
      assert.deepEqual((await listed())[1], []);

      if (M.machine) return;
      // Kept for a week, then cleaned up by the index, which must not go on listing it.
      transcript(box, "-srv-my-shop", "week-0001", "/srv/my.shop", "Last week");
      op("delete", [claude("week-0001")]);
      const ov = overrides(), from = String(ov.deleted["claude:week-0001"]);
      assert.equal((await listed())[1].length, 1);
      fs.renameSync(path.join(trash, from), path.join(trash, String(week)));
      ov.deleted["claude:week-0001"] = week;
      writeJson(path.join(data, "overrides.json"), ov);
      fs.rmSync(path.join(data, ".trash-pruned-at"));
      assert.deepEqual((await listed())[1], []);
      assert.equal(fs.existsSync(path.join(trash, String(week))), false);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
}

// ---- Item: a session running outside this window is running too ----

for (const M of MACHINES) {
  test(`NL13: a session running on ${M.name} outside this window is shown as running, and is neither started again nor deleted`, posix, async () => {
    const home = tmpHome(), children = [];
    try {
      // A folder that exists everywhere and is not a temporary one, which would count as a subagent's. Nothing is written there.
      const box = M.home(home), work = "/usr/share", data = path.join(home, "app/data/session-manager"), key = (id) => `${M.prefix}claude:${id}`;
      const REUSED = "0c0c0c0c-1111-4222-8333-444444444444";
      const file = transcript(box, "-work", ID, work, "Explain the build");
      const other = transcript(box, "-work", OTHER, work, "Write the notes");
      transcript(box, "-work", REUSED, work, "Fix the lamp");
      const start = () => { const c = spawn("sleep", ["300"], { stdio: "ignore" }); children.push(c); return c; };
      const stop = (c) => new Promise((r) => { c.on("exit", r); c.kill("SIGKILL"); });
      // What Claude leaves in its own folder for each process it runs.
      const note = ({ pid }, sessionId) => {
        const at = path.join(box, ".claude/sessions", `${pid}.json`);
        writeJson(at, { pid, sessionId, cwd: work, kind: "interactive" });
        return at;
      };
      const starts = () => S.runs.filter((r) => r[0] === "tab.new" || r[0] === "space.new");
      const said = () => `${S.notifies.at(-1)?.title} ${S.notifies.at(-1)?.body}`;
      const detail = (w, id) => { w.view.detailKey = key(id); return w.ui(); };

      // Two notes a crash left behind: one process is gone, and the other's number went to a program started since.
      const dead = start(), young = start();
      await stop(dead);
      note(dead, OTHER);
      const hourAgo = new Date(Date.now() - 3600000);
      fs.utimesSync(note(young, REUSED), hourAgo, hourAgo);

      // The window has its list. Then the session is opened somewhere else.
      let w = await openSessions(home, M);
      for (const id of [ID, OTHER, REUSED]) assert.ok(find(detail(w, id), "sm-d-restore"), id);
      const child = start();
      note(child, ID);
      detail(w, ID);
      await w.press("sm-d-restore");
      assert.deepEqual(starts(), [], "a stale list starts no second copy");
      assert.match(said(), /没有恢复.*另一个窗口或终端/);

      // The list has caught up.
      const shown = detail(w, ID);
      assert.match(words(shown), /会话正在别处运行/);
      for (const gone of ["sm-d-restore", "sm-d-spaces", "sm-d-jump", "sm-d-reconnect"]) assert.equal(find(shown, gone), undefined, gone);
      assert.match(words(find(shown, "sm-b-__LIVE__")), /运行中 1$/);
      assert.equal(find(shown, "sm-d-del").on.on_click, undefined, "delete is off");

      // Delete from a list made before that, together with one that may go.
      w = await openSessions(home, M);
      for (const s of w.view.sessions) s.running_pid = 0;
      w.view.rebuildPrepared();
      w.view.deleteSessionsImmediate(w.view.sessions.filter((s) => s.id !== REUSED), new Map(), w.cx);
      await w.cx.idle();
      assert.deepEqual([fs.existsSync(file), fs.existsSync(other)], [true, false]);
      assert.match(said(), /1 条会话没有删除.*另一个窗口或终端/);
      assert.deepEqual(w.view.sessions.map((s) => s.id).sort(), [ID, REUSED]);
      assert.match(words(find(w.ui(), "sm-undo-toast")), /已删除 1 条会话/);
      await w.press("sm-undo-run");
      assert.ok(fs.existsSync(other));

      // The sidebar's worker, with the list a new window makes here and its own of another machine.
      w = await openSessions(home, M);
      const runner = { hcGet: async () => null, hcExec: async (args) => S.exec(args[5], args.slice(6), { on: args[2] }) };
      const ask = (fn, payload) => fn({ dataDir: data, homeDir: home, runner, refresh() {}, payload: { machine: M.machine ?? "", space: "s1", ...payload } });
      const catalog = async () => (await ask(runCatalog, { machines: M.machine ? [M.machine] : [], spaces: S.D.spaces.map((s) => ({ ...s, folder: work })), panes: [], terminals: [] })).bySpace.s1;
      if (M.machine) assert.equal((await ask(runSyncRemote, { machines: [M.machine] })).machines[0].ok, true);
      assert.deepEqual((await catalog()).map((s) => [s.id, Boolean(s.running)]).sort(), [[ID, true], [OTHER, false], [REUSED, false]]);
      for (const fn of [runOpen, runDelete]) {
        const r = await ask(fn, { key: key(ID) });
        assert.equal(r.ok, false, fn.name);
        assert.match(r.reason, /另一个窗口或终端/, fn.name);
      }
      const many = await ask(runBatchDelete, { items: [ID, "gone-0001"].map((id) => ({ key: key(id), machine: M.machine ?? "" })) });
      assert.deepEqual([many.failed.map((f) => f.key), many.deleted.map((d) => d.key)], [[key(ID)], [key("gone-0001")]]);
      assert.ok(fs.existsSync(file));
      assert.equal((await ask(runOpen, { key: key(OTHER) })).ok, true);

      // Suspended here, then opened elsewhere: resuming all of them leaves it in the queue.
      S.D.spaces[0].tabs = [{ id: "tb1", name: "First" }];
      const at = M.machine ? `${M.machine}/t1` : "t1";
      const queue = { version: 2, byMachine: { [M.machine ?? ""]: { suspendedAt: 1, entries: [{ address: at, pane: "p1", tab: "tb1", space: "s1", agent: "claude", cwd: work, sessionId: ID, resumeArgv: ["claude", "--resume", ID], resumeCommand: `claude --resume ${ID}` }] } } };
      writeJson(path.join(data, "suspended.json"), queue);
      w = await openSessions(home, M);
      S.D.spaces[0].tabs = [{ id: "tb1", name: "First" }];
      S.D.terminals = [shellTerm(at)];
      S.D.panes = [{ pane: "p1", tab: "tb1", terminal: at, cwd: work }];
      const worker = w.view.runSuspendWorker.bind(w.view), typed = [];
      w.view.runSuspendWorker = (action, payload, ms) => (action === "send-batch" ? (typed.push(payload), { ok: true, results: [] }) : worker(action, payload, ms));
      w.view.toggleSuspendForMachine(M.machine ?? "", w.cx, "resume");
      await w.cx.idle();
      assert.deepEqual([typed, starts()], [[], []]);
      assert.match(said(), /正在别处运行/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(data, "suspended.json"), "utf8")).byMachine[M.machine ?? ""].entries.length, 1);
      fs.rmSync(path.join(data, "suspended.json"));

      // The scheduler's "open" for a job that keeps its conversation in this session. Its jobs run on this computer.
      if (!M.machine) {
        const { default: Scheduler } = await import("../overlay/mods/scheduler/main.js");
        const open = (id) => { const sched = Object.create(Scheduler.prototype); sched.openJobSession({ name: "Nightly", agent: "claude", sessionId: id, cwd: work }, w.cx); return w.cx.idle(); };
        S.D.terminals = [];
        await open(ID);
        assert.deepEqual(starts(), []);
        assert.match(said(), /没有打开.*另一个窗口或终端/);
        await open(OTHER);
        assert.equal(starts().length, 1);
      }

      // The same process in one of this window's tabs, started without naming a session: go to it.
      w = await openSessions(home, M);
      S.D.spaces[0].tabs = [{ id: "tb1", name: "First" }, { id: "tb2", name: "Second" }];
      S.D.panes = [{ pane: "p1", tab: "tb1", terminal: at, cwd: work }];
      S.D.terminals = [agentTerm(at, ["claude"], { turn: 1, title: "Something else", foreground: { pid: child.pid, name: "claude", argv: ["claude"], cwd: work } })];
      w.view.rebuildPrepared();
      detail(w, ID);
      await w.press("sm-d-jump");
      assert.ok(S.runs.some((r) => r[0] === "pane.focus" && r[1].pane === "p1"));
      // Its tab closes: it can be restored at once, though the list is from before that.
      await stop(child);
      if (!M.machine) {
        // Nothing but the process changed, so the list on disk is not good enough to reuse.
        const list = path.join(data, "cache.json"), index = () => { execFileSync(process.execPath, [path.join(MODS, "session-manager/session-index.mjs"), list, "50"], { env: { ...process.env, HOME: home } }); return JSON.parse(fs.readFileSync(list, "utf8")).sessions.find((x) => x.id === ID).running_pid; };
        const again = start();
        note(again, ID);
        assert.equal(index(), again.pid);
        await stop(again);
        assert.equal(index(), undefined);
      }
      S.D.terminals = []; S.D.panes = [];
      w.view.rebuildPrepared();
      detail(w, ID);
      await w.press("sm-d-restore");
      assert.deepEqual(starts().map((r) => r[0]), ["tab.new"]);
    } finally { for (const c of children) c.kill("SIGKILL"); fs.rmSync(home, { recursive: true, force: true }); }
  });
}
