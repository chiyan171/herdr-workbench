// SL1–SL24: unified Spaces + Agents session lifecycle, Space-Guard, suspended compat, permanent purge, and 3-level Spaces hierarchy.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import {
  buildCatalog, cleanState, isUserSession, makePlacer, runBatchClose, runBatchDelete, runCatalog, runClose, runDelete, runOpen,
} from "../overlay/mods/session-manager/space-sessions.mjs";
import {
  BATCH_START_SOFT_LIMIT, closedSelId, groupSelectionState, liveSelId, planBatchCloseSpaces,
  pruneSelection, selectRange, summarizeSelection, toggleGroupSelection, toggleSelectOne,
} from "../overlay/mods/spaces-sidebar/space-batch.js";
import {
  helperAddresses, resolveSpaceRowClick, runningTokens, setAgentFold, shellPaneFor, shortAge, spaceRowsView, unfiledId,
} from "../overlay/mods/spaces-sidebar/space-agents.js";
import { isConfirmedShell } from "../overlay/mods/spaces-sidebar/agent-state.js";

const HOME = "/Users/me";
const NOW = 1_800_000_000_000;
const session = (id, directory, extra = {}) => ({
  id, agent: "claude", machine: "", title: `Work ${id}`, directory, timestamp: new Date(NOW - 3600_000).toISOString(),
  resume_command: ["claude", "--resume", id], ...extra,
});
const space = (id, folder, extra = {}) => ({ id, name: id, machine: null, folder, tabs: [{ id: `${id}-tab`, name: "1" }], ...extra });
const agentTerm = (address, id, extra = {}) => ({
  address, state: "live", status: "idle", pid: 1, argv: ["/bin/zsh", "-l"], program: { key: "claude", shell: false, agent: true },
  foreground: { name: "claude", pid: 2, argv: ["claude", "--resume", id] }, ...extra,
});
const shellTerm = (address) => ({ address, state: "live", pid: 1, argv: ["/bin/zsh", "-l"], foreground: { name: "zsh", pid: 1, argv: ["/bin/zsh", "-l"] } });
const folders = (...list) => ({ root: list });
const folder = (id, ids, on = null) => ({ id, name: id, on, spaces: ids });
const keys = (list) => (list ?? []).map((s) => s.id);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "space-sessions-"));

test("SL1: only sessions the person started are listed", () => {
  assert.equal(isUserSession(session("a", "/p")), true);
  for (const extra of [
    { is_subagent: true }, { is_scheduled: true }, { archived: true }, { hidden: true }, { is_empty: true },
    { title: "[定时] nightly" }, { original_title: "Generate a concise title for this" }, { resume_command: [] }, { _liveOnly: true },
  ]) assert.equal(isUserSession(session("a", "/p", extra)), false, JSON.stringify(extra));
});

test("SL2: without a record, a project goes to its only space, to its folder once when shared, to a loose space directly", () => {
  const place = makePlacer({
    spaces: [space("r1", "/w/records"), space("r2", "/w/records"), space("git", "/w/git"), space("loose", "/w/loose"), space("home", HOME)],
    folders: folders(folder("F", ["r1", "r2", "git"]), "loose", "home"),
    homeDirOf: () => HOME,
  });
  assert.deepEqual(place(session("a", "/w/records")), { folder: "F" });
  assert.deepEqual(place(session("a", "/w/records/sub")), { folder: "F" });
  assert.deepEqual(place(session("a", "/w/git")), { space: "git" });
  assert.deepEqual(place(session("a", "/w/loose/src")), { space: "loose" });
  assert.deepEqual(place(session("a", HOME)), { space: "home" });
  assert.equal(place(session("a", `${HOME}/other`)), null, "a home-folder space must not take every project");
  assert.equal(place(session("a", "/w/git", { machine: "devbox" })), null, "another machine's project");
});

test("SL3: a recorded space wins, newest record first; one whose space is gone stays in its folder", () => {
  const base = { spaces: [space("a", "/w/p"), space("b", "/w/p")], folders: folders(folder("F", ["a", "b"])) };
  const k = "claude:x";
  assert.deepEqual(makePlacer({ ...base, homes: { [k]: { space: "a", at: 2 } }, origins: { [k]: { spaceId: "b", recordedAt: 1 } } })(session("x", "/w/p")), { space: "a" });
  assert.deepEqual(makePlacer({ ...base, homes: { [k]: { space: "a", at: 2 } }, origins: { [k]: { spaceId: "b", recordedAt: 3 } } })(session("x", "/w/p")), { space: "b" });
  assert.deepEqual(makePlacer({ ...base, homes: { [k]: { space: "gone", at: 2 } }, origins: { [k]: { spaceId: "b", recordedAt: 1 } } })(session("x", "/w/p")), { space: "b" });
  assert.deepEqual(makePlacer({ ...base, homes: { [k]: { space: "gone", folder: "F", at: 2 } } })(session("x", "/elsewhere")), { folder: "F" });
});

test("SL4: random layouts list each closed session once, never an open one", () => {
  let x = 7;
  const rnd = (n) => ((x = (x * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
  for (let round = 0; round < 150; round++) {
    const dirs = ["/w/a", "/w/b", "/w/c"];
    const sp = Array.from({ length: 1 + rnd(6) }, (_, i) => space(`s${i}`, dirs[rnd(3)]));
    const inF = sp.filter(() => rnd(2)).map((s) => s.id);
    const all = Array.from({ length: rnd(25) }, (_, i) => session(`id-${i}`, dirs[rnd(3)], { is_subagent: rnd(5) === 0 }));
    const open = all.filter((s) => !s.is_subagent && rnd(4) === 0);
    const terminals = open.map((s, i) => agentTerm(`t${i}`, s.id));
    const panes = open.map((_, i) => ({ pane: `p${i}`, tab: `${sp[i % sp.length].id}-tab`, terminal: `t${i}`, cwd: "/w/a" }));
    const r = buildCatalog({ sessions: all, spaces: sp, panes, terminals, folders: folders(folder("F", inF)), homeDir: HOME, now: NOW });
    const listed = [...Object.values(r.bySpace), ...Object.values(r.byFolder)].flat().map((s) => s.id);
    assert.equal(new Set(listed).size, listed.length, "listed twice");
    const openIds = new Set(open.map((s) => s.id));
    for (const id of listed) assert.ok(!openIds.has(id) && !all.find((s) => s.id === id).is_subagent);
    for (const s of all) if (!s.is_subagent && !openIds.has(s.id) && sp.some((w) => w.folder === s.directory)) assert.ok(listed.includes(s.id), "missing");
  }
});

test("SL5: a session closed after moving stays under the space it was last open in, with its tab", () => {
  const sessions = [session("m", "/w/p")];
  const spaces = [space("a", "/w/p"), space("b", "/w/p")];
  const open = (id, state) => buildCatalog({
    sessions, spaces, terminals: [agentTerm("t1", "m")], panes: [{ pane: "p1", tab: `${id}-tab`, terminal: "t1" }],
    folders: folders(folder("F", ["a", "b"])), state, homeDir: HOME, now: NOW,
  });
  const first = open("a", null);
  assert.deepEqual(first.links, { t1: "claude:m" });
  const second = open("b", first.state);
  const closed = buildCatalog({ sessions, spaces, terminals: [shellTerm("t1")], panes: [{ pane: "p1", tab: "b-tab", terminal: "t1" }], state: second.state, homeDir: HOME, now: NOW });
  assert.deepEqual(keys(closed.bySpace.b), ["m"]);
  assert.equal(closed.bySpace.b[0].tab, "b-tab");
  assert.equal(closed.bySpace.a, undefined);
});

test("SL6: rows: agents first, 5 until Show more, then pages; a space with nothing open starts folded", () => {
  const live = [{ status: "working" }, { status: "idle" }];
  const closed = Array.from({ length: 50 }, (_, i) => ({ id: i }));
  let v = spaceRowsView({}, "s", live, closed);
  assert.deepEqual([v.live.length, v.closed.length, v.hidden], [2, 3, 47]);
  const all = setAgentFold({}, "s", { showAll: true });
  v = spaceRowsView(all, "s", live, closed);
  assert.deepEqual([v.live.length, v.closed.length, v.hidden], [2, 20, 30]);
  v = spaceRowsView(all, "s", live, closed, 9);
  assert.equal(v.hidden, 0);
  assert.equal(spaceRowsView({}, "s", [], closed).folded, true);
  assert.equal(spaceRowsView(setAgentFold({}, "s", { folded: false }), "s", [], closed).closed.length, 5);
});

test("SL7: resuming uses the old tab only at its shell; helpers and just-resumed sessions are recognized", () => {
  const tabs = [{ id: "T" }], panes = [{ pane: "p1", tab: "T", terminal: "t1" }];
  const item = { tab: "T", pane: "p1", terminal: "t1" };
  assert.equal(shellPaneFor(item, tabs, panes, [shellTerm("t1")], isConfirmedShell)?.pane, "p1");
  assert.equal(shellPaneFor(item, tabs, panes, [agentTerm("t1", "z")], isConfirmedShell), null);
  // Resumed in another space: that one doesn't have the tab, so it gets a new one.
  assert.equal(shellPaneFor(item, [{ id: "other" }], panes, [shellTerm("t1")], isConfirmedShell), null);
  assert.equal(shellPaneFor(item, [], panes, [shellTerm("t1")], isConfirmedShell), null);
  assert.equal(shellPaneFor({ ...item, pane: "old", terminal: "old" }, tabs, panes, [shellTerm("t1")], isConfirmedShell)?.pane, "p1");
  assert.equal(shellPaneFor({ ...item, pane: "old", terminal: "old" }, tabs, [...panes, { pane: "p2", tab: "T", terminal: "t2" }], [shellTerm("t1"), shellTerm("t2")], isConfirmedShell), null);
  assert.deepEqual([...helperAddresses([agentTerm("t1", "a"), agentTerm("t2", "b", { parent: "t1" }), shellTerm("t3"), agentTerm("t4", "c", { parent: "t3" })])], ["t2"]);
  const running = runningTokens([agentTerm("devbox/t1", "abc"), shellTerm("t2")], isConfirmedShell);
  assert.ok(running.has("devbox\0abc") && !running.has("\0abc"));
  assert.deepEqual([shortAge(NOW - 5000, NOW), shortAge(NOW - 7200_000, NOW), shortAge(NOW - 3 * 86400_000, NOW), shortAge(0, NOW)], ["<1m", "2h", "3d", ""]);
});

// A pretend `hc` over one terminal: its agent leaves on ctrl+c twice, and `send` starts it again.
function fakeHc(dir, info, screen = "") {
  const state = path.join(dir, "term.json");
  fs.writeFileSync(state, JSON.stringify(info));
  fs.writeFileSync(path.join(dir, "screen.txt"), screen);
  fs.writeFileSync(path.join(dir, "hc"), `#!${process.execPath}
const fs = require("fs"), a = process.argv.slice(2), f = ${JSON.stringify(state)};
const t = JSON.parse(fs.readFileSync(f, "utf8")), save = () => fs.writeFileSync(f, JSON.stringify(t));
fs.appendFileSync(${JSON.stringify(path.join(dir, "log"))}, a.join(" ") + "\\n");
if (a[0] === "get") console.log(JSON.stringify(t));
else if (a[0] === "read") console.log(fs.readFileSync(${JSON.stringify(path.join(dir, "screen.txt"))}, "utf8"));
else if (a[0] === "keys" && a[3] === "ctrl+c") { t.foreground = { name: "zsh", pid: t.pid, argv: ["/bin/zsh", "-l"] }; t.status = null; save(); }
else if (a[0] === "send") { t.foreground = { name: "claude", pid: 9, argv: ["claude", "--resume", "sess-0001"] }; save(); }
`, { mode: 0o755 });
  return { mockBinDir: dir, term: () => JSON.parse(fs.readFileSync(state, "utf8")), log: () => fs.existsSync(path.join(dir, "log")) ? fs.readFileSync(path.join(dir, "log"), "utf8") : "" };
}
const FAST = { escWait: 5, busyCtrlC1: 5, busyCtrlC2: 5, ctrlD1: 5, ctrlC1: 5, ctrlC2: 5, sigIntWait: 5, sigTermWait: 5, sigKillWait: 5, settleWait: 5 };
const posix = { skip: process.platform === "win32" };

test("SL8: closing asks before it interrupts or loses anything, closes pane/tab by default (with Space-Guard) and supports keepShell detach", posix, async () => {
  const dir = tmp(), ask = { address: "t1", key: "claude:sess-0001", space: "s", tab: "T", pane: "p1", timings: FAST };
  const run = (info, screen, payload) => {
    const hc = fakeHc(dir, info, screen);
    return runClose({ dataDir: dir, payload: { ...ask, ...payload }, homeDir: dir, mockBinDir: dir, killFn: () => assert.fail("no signal expected") }).then((r) => ({ r, hc }));
  };
  const idle = agentTerm("t1", "sess-0001", { status: { state: "idle" } });
  let { r, hc } = await run({ ...idle, status: { state: "working" } }, "");
  assert.deepEqual(r, { ok: false, confirm: "busy" });
  assert.doesNotMatch(hc.log(), /^keys/m);
  ({ r } = await run(idle, "❯ half a thought"));
  assert.deepEqual(r, { ok: false, confirm: "draft" });
  const unwrapped = { ...idle, argv: ["claude"], program: { key: "claude", shell: false, agent: true }, foreground: { name: "claude", pid: 1, argv: ["claude", "--resume", "sess-0001"] } };
  // Default close on unwrapped agent that is the ONLY tab in its Space requests Space-Guard first (never destroys Space).
  ({ r, hc } = await run(unwrapped, "❯ ", { isOnlyTabInSpace: true }));
  assert.deepEqual(r, { ok: false, needsSpaceGuard: true });
  assert.doesNotMatch(hc.log(), /^keys/m);
  // Low-frequency `keepShell` ("退回到 Shell") on unwrapped agent requests a companion shell pane first.
  ({ r, hc } = await run(unwrapped, "❯ ", { keepShell: true }));
  assert.deepEqual(r, { ok: false, needsShell: true });
  assert.doesNotMatch(hc.log(), /^keys/m);
  // Default close on shell-wrapped idle agent exits cleanly, clears stale tab binding, and signals closePane.
  ({ r, hc } = await run(idle, "❯ "));
  assert.equal(r.ok && r.shellAlive && r.closePane && !r.keepShell, true);
  assert.equal(r.id, "sess-0001");
  assert.equal(hc.term().state, "live");
  const home = cleanState(JSON.parse(fs.readFileSync(path.join(dir, "space-homes.json"), "utf8"))).homes["claude:sess-0001"];
  assert.deepEqual([home.space, home.tab, home.terminal], ["s", "", ""]);
  assert.ok(home.closedAt > 0);
  // Low-frequency `keepShell: true` exits cleanly with closePane=false and leaves no ghost tab binding.
  ({ r } = await run(idle, "❯ ", { keepShell: true }));
  assert.equal(r.ok && !r.closePane && r.keepShell, true);
  fs.rmSync(dir, { recursive: true });
});

test("SL9: resuming: in place at the shell, else a new tab's command; a missing folder says so", posix, async () => {
  const dir = tmp();
  const put = (directory) => fs.writeFileSync(path.join(dir, "cache.json"), JSON.stringify({ sessions: [session("sess-0001", directory)] }));
  const open = (payload) => runOpen({ dataDir: dir, homeDir: dir, mockBinDir: dir, payload: { key: "claude:sess-0001", space: "s", timings: { shellPollWait: 5, shellMaxPolls: 3 }, ...payload } });
  put(dir);
  const hc = fakeHc(dir, shellTerm("t1"));
  assert.deepEqual(await open({ address: "t1", tab: "T" }), { ok: true, mode: "in-place" });
  assert.match(hc.log(), /^send --force t1 cd .* && claude --resume sess-0001$/m);
  // Someone started another program there meanwhile.
  fakeHc(dir, agentTerm("t1", "other"));
  const r = await open({ address: "t1", tab: "T" });
  assert.equal(r.mode, "tab");
  assert.match(r.argv.join(" "), /claude --resume sess-0001/);
  put("/nowhere/at/all");
  assert.equal((await open({})).ok, false);
  assert.equal((await open({ key: "claude:none" })).ok, false);
  fs.rmSync(dir, { recursive: true });
});

test("SL10: the sidebar draws and acts on them", async () => {
  // Elements record their calls; handlers can then be run.
  globalThis.__sl = { shared: {}, runs: [], overlays: [], data: {} };
  const kit = `
    const el = (tag) => new Proxy({ tag, kids: [], handlers: {}, props: {} }, { get(o, k, me) {
      if (k in o) return o[k];
      if (typeof k === "symbol" || k === "then") return undefined;
      return (...a) => {
        if (k === "when") return a[0] ? a[1](me) : me;
        if (k === "child") o.kids.push(a[0]); else if (k === "children") o.kids.push(...a[0]);
        else if (k === "hover") a[0](el("style"));
        else if (k.startsWith("on_")) o.handlers[k + (typeof a[0] === "string" ? ":" + a[0] : "")] = a.at(-1);
        else o.props[k] = a[0];
        return me;
      };
    } });
    const made = { new: () => el("state") };
    export class View {}
    export const div = () => el("div"), svg = (p) => el(p), image = (p) => el(p), v_flex = div, h_flex = div;
    export const ScrollHandle = made, InputState = made, Input = made, Scrollbar = { vertical: div, horizontal: div }, VirtualListScrollHandle = made;`;
  const herdr = `
    const S = globalThis.__sl, D = S.data, none = () => null, soon = async () => ({ code: 1, stdout: "", stderr: "" });
    export const spaces = () => D.spaces, panes = () => D.panes, agents = () => D.agents, terminals = () => D.terminals;
    export const machines = () => [{ name: null, layout: "ready" }], shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.shared[k] = v; };
    export const run = (...a) => { S.runs.push(a); }, openOverlay = (o) => { S.overlays.push(o); }, theme = () => new Proxy({}, { get: () => "#112233" });
    export const window = () => ({ visible: true, active: true, platform: "macos" }), layout = () => ({ id: "root", children: [{ id: "sidebar", size: { px: 320 } }] });
    export const layoutOptions = () => ({}), props = () => D.props ?? ({}), home = () => "/Users/me", appHome = () => "/none", checking = () => true, keys = () => [], settings = () => ({});
    export const notify = none, closeOverlay = none, focused = none, watchFolder = none, nextCommand = none, readTextFile = async () => null, writeTextFile = none, pickFolder = none;
    export const exec = soon, hc = soon, knownAgents = async () => [], app = window;`;
  const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
  const hooks = registerHooks({ resolve: (spec, ctx, next) =>
    spec === "gpui-kit" || spec === "gpui-base" ? { url: url(kit), shortCircuit: true } : spec === "herdr" ? { url: url(herdr), shortCircuit: true } : next(spec, ctx) });
  globalThis.localStorage ??= { getItem: () => null, setItem() {} };
  try {
    const { default: Sidebar } = await import("../overlay/mods/spaces-sidebar/main.js");
    const S = globalThis.__sl;
    const agent = (address, sp, extra = {}) => ({ address, pane: `p-${address}`, space: sp, tab: `${sp}-tab`, tab_name: "1", status: "idle", title: `Open ${address}`, program: { key: "claude", name: "Claude Code" }, ...extra });
    Object.assign(S.data, {
      spaces: [space("r1", "/w/r", { active: true }), space("r2", "/w/r"), space("loose", "/w/l")],
      panes: [],
      agents: [agent("t1", "r1", { focused: true }), agent("t2", "r1", { status: "working" }), agent("t3", "r1", { title: "Helper" })],
      terminals: [agentTerm("t1", "x1"), agentTerm("t2", "x2"), agentTerm("t3", "x3", { parent: "t2" })],
    });
    S.shared["space.folders"] = folders(folder("F", ["r1", "r2"]), "loose");
    S.shared["spaces-sidebar.agentFold"] = { [unfiledId("F")]: { folded: false }, loose: { folded: false } };
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {}, spawn() {}, timer: { every() {} } };
    const view = new Sidebar();
    view.init({}, cx);
    const item = (id, extra) => ({ key: `claude:${id}`, id, agent: "claude", machine: "", title: `Closed ${id}`, ts: NOW, ...extra });
    view.sessions.catalog = { bySpace: { r1: [item("c1"), item("x1")], loose: [item("c2")] }, byFolder: { F: [item("u1")] }, links: {} };
    const draw = () => {
      const byId = new Map(), texts = [];
      (function walk(n) {
        if (typeof n === "string") texts.push(n);
        if (!n?.kids) return;
        if (n.props.id) byId.set(n.props.id, n);
        n.kids.forEach(walk);
      })(view.render(cx));
      return { byId, texts };
    };
    const { byId, texts } = draw();
    for (const id of ["space-agent-t1", "space-agent-t2", "space-agent-close-t1", "space-session-claude:c1", "space-session-claude:c2", "space-session-claude:u1", `folder-${unfiledId("F")}`]) assert.ok(byId.has(id), id);
    assert.ok(!byId.has("space-agent-t3"), "an agent's helper is not listed");
    assert.ok(!byId.has("space-session-claude:x1"), "a session already open is not listed again");
    // The × stays mounted so hover jitter never drops clicks; opacity toggles for unfocused rows.
    assert.equal(byId.get("space-agent-close-t2")?.props.opacity, 0);
    byId.get("space-agent-t2").handlers.on_hover(true, cx);
    assert.equal(draw().byId.get("space-agent-close-t2")?.props.opacity, 1);
    byId.get("space-agent-t2").handlers.on_hover(false, cx);
    assert.equal(draw().byId.get("space-agent-close-t2")?.props.opacity, 0);
    assert.ok(texts.includes("Closed c1") && texts.includes("未归类会话"));

    byId.get("space-agent-t1").handlers.on_click({}, cx);
    assert.deepEqual(S.runs.at(-1), ["pane.focus", { pane: "p-t1" }]);
    const calls = [];
    view.sessions.open = (s, id) => calls.push(["open", s.id, id]);
    view.sessions.close = (a) => calls.push(["close", a.address]);
    byId.get("space-session-claude:c1").handlers.on_click({}, cx);
    draw().byId.get("space-agent-close-t1").handlers.on_click({}, cx);
    assert.deepEqual(calls, [["open", "c1", "r1"], ["close", "t1"]]);
    // Clicking a Space row with sessions toggles fold without selecting it; empty 0-session Spaces select directly;
    // the dedicated right-side jump button always selects the Space without changing fold state.
    const foldOf = (id) => JSON.stringify(S.shared["spaces-sidebar.agentFold"]?.[id] ?? null);
    for (const id of ["r1", "loose"]) {
      const was = foldOf(id), runs = S.runs.length, row = draw().byId.get(`space-${id}`);
      row.handlers["on_mouse_down:left"]({}, cx);
      row.handlers["on_mouse_up:left"]({}, cx);
      assert.ok(foldOf(id) !== was && S.runs.length === runs, `${id}: clicking row toggles fold without space.select`);
      const afterToggle = foldOf(id);
      draw().byId.get(`space-jump-${id}`).handlers.on_click({}, cx);
      assert.deepEqual([S.runs.at(-1), foldOf(id)], [["space.select", { id }], afterToggle], `${id}: jump button selects without changing fold`);
      const row2 = draw().byId.get(`space-${id}`);
      row2.handlers["on_mouse_down:left"]({}, cx);
      row2.handlers["on_mouse_up:left"]({}, cx);
      assert.equal(foldOf(id), JSON.stringify({ folded: false }), `${id}: second row click unfolds back`);
    }
    {
      const emptyRow = draw().byId.get("space-r2");
      emptyRow.handlers["on_mouse_down:left"]({}, cx);
      emptyRow.handlers["on_mouse_up:left"]({}, cx);
      assert.deepEqual(S.runs.at(-1), ["space.select", { id: "r2" }], "0-session Space row selects directly");
      const runsBeforeJump = S.runs.length;
      draw().byId.get("space-jump-r2").handlers.on_click({}, cx);
      assert.equal(S.runs.length, runsBeforeJump + 1);
      assert.deepEqual(S.runs.at(-1), ["space.select", { id: "r2" }], "jump button on 0-session Space also selects");
    }
    // Several spaces could take it: the menu asks, and its answer opens it.
    byId.get("space-session-claude:u1").handlers.on_click({}, cx);
    const { target, menu } = S.overlays.at(-1).props;
    assert.deepEqual([menu, target.item.id, target.spaces], ["session", "u1", ["r1", "r2", "loose"]]);
    S.shared["spaces-sidebar.openSession"] = { item: target.item, space: "r2", at: Date.now() };
    view.sessions.takeRequest(cx);
    assert.deepEqual(calls.at(-1), ["open", "u1", "r2"]);
    assert.equal(S.shared["spaces-sidebar.openSession"], null);
    // Any session that isn't open can go to another space: its own first, its folder's next.
    byId.get("space-session-claude:c1").handlers["on_mouse_down:right"]({}, cx);
    assert.deepEqual(S.overlays.at(-1).props.target.spaces, ["r1", "r2", "loose"]);
    assert.equal(S.overlays.at(-1).props.target.home, "r1");
    byId.get("space-session-claude:c2").handlers["on_mouse_down:right"]({}, cx);
    assert.deepEqual(S.overlays.at(-1).props.target.spaces, ["loose", "r1", "r2"]);
    // A row's menu can close an agent too. A busy one is asked about in a dialog, whose answer closes it.
    delete view.sessions.close;
    S.shared["spaces-sidebar.closeSession"] = { address: "t2", at: Date.now() };
    view.sessions.takeRequest(cx);
    const { confirm } = S.overlays.at(-1).props;
    assert.equal(S.overlays.at(-1).kind, "dialog");
    assert.deepEqual([confirm.request, view.sessions.closing.size], [{ address: "t2", title: "Open t2", force: true }, 0]);
    S.shared["spaces-sidebar.closeSession"] = { ...confirm.request, at: Date.now() };
    view.sessions.takeRequest(cx);
    assert.ok(view.sessions.closing.has("t2"));
    // Resuming looks again first: a session that is open after all is gone to, never opened twice.
    delete view.sessions.open;
    S.data.panes = [{ pane: "p-t1", tab: "r1-tab", terminal: "t1" }];
    Object.assign(view.sessions, { refresh() {}, worker: () => assert.fail("resumed a second time"), load: async () => { view.sessions.catalog.links = { t1: "claude:c1" }; } });
    let job;
    view.sessions.open(item("c1"), "r1", { ...cx, spawn: (f) => { job = f(cx); } });
    await job;
    assert.deepEqual(S.runs.at(-1), ["pane.focus", { pane: "p-t1" }]);
    assert.equal(view.sessions.opening.size, 0);
    // The menu of a session that isn't open: resume, copy its id, or resume elsewhere.
    const { default: Menu } = await import("../overlay/mods/spaces-sidebar/menu.js");
    const menuOf = (id) => {
      byId.get(id).handlers["on_mouse_down:right"]({}, cx);
      S.data.props = S.overlays.at(-1).props;
      const m = new Menu();
      m.init(cx);
      const out = [];
      (function walk(n) { if (typeof n === "string" && n) out.push(n); n?.kids?.forEach(walk); })(m.render());
      return out;
    };
    assert.deepEqual(menuOf("space-session-claude:c1").slice(0, 3), ["恢复会话", "复制会话 ID", "在其他 Space 恢复"]);
    const unfiled = menuOf("space-session-claude:u1");
    assert.equal(unfiled[0], "恢复到哪个 Space");
    assert.ok(unfiled.includes("复制会话 ID"));
    assert.ok(unfiled.includes("彻底删除会话…"));
    const { default: Confirm } = await import("../overlay/mods/spaces-sidebar/confirm.js");
    S.data.props = { confirm };
    const dialog = new Confirm();
    dialog.init(cx);
    dialog.yes();
    assert.equal(S.shared["spaces-sidebar.closeSession"].force, true);
    // Permanent delete request asks via danger confirm dialog with DELETE_KEY first.
    S.shared["spaces-sidebar.deleteSession"] = { item: item("c1"), at: Date.now() };
    view.sessions.takeRequest(cx);
    const delConfirm = S.overlays.at(-1).props.confirm;
    assert.equal(delConfirm.danger, true);
    assert.equal(delConfirm.key, "spaces-sidebar.deleteSession");
    assert.equal(delConfirm.request.confirmed, true);
    S.data.props = { confirm: delConfirm };
    const delDialog = new Confirm();
    delDialog.init(cx);
    delDialog.yes();
    assert.equal(S.shared["spaces-sidebar.deleteSession"].confirmed, true);
  } finally {
    hooks.deregister();
    delete globalThis.__sl;
  }
});

test("SL11: the catalog action writes homes once and leaves them alone when nothing changed", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "cache.json"), JSON.stringify({ sessions: [session("m", "/w/p"), session("n", "/w/p")] }));
  const payload = { spaces: [space("a", "/w/p")], panes: [{ pane: "p1", tab: "a-tab", terminal: "t1" }], terminals: [agentTerm("t1", "m")], folders: null, machines: [] };
  const go = () => runCatalog({ dataDir: dir, payload, homeDir: HOME, refresh: async () => {} });
  const first = await go();
  assert.deepEqual(keys(first.bySpace.a), ["n"]);
  const file = path.join(dir, "space-homes.json");
  const before = fs.statSync(file).ino;
  await go();
  assert.equal(fs.statSync(file).ino, before, "rewritten without a change");
  fs.rmSync(dir, { recursive: true });
});

test("SL12: a session open in an agent started without its id is not listed as not open", () => {
  const agy = (id, title, directory, hours) => session(id, directory, {
    agent: "antigravity", title, db_title: title, timestamp: new Date(NOW - hours * 3600_000).toISOString(), resume_command: ["agy", "--conversation", id],
  });
  const term = (title, argv = ["agy"]) => ({
    address: "t1", state: "live", pid: 1, argv: ["/bin/zsh", "-l"], title, cwd: "/w/p", turn: 3, status: { app: "antigravity", state: "idle" },
    created_ms: NOW - 9 * 3600_000, status_ms: NOW - 5 * 3600_000, foreground: { name: "agy", pid: 2, argv },
  });
  const sp = space("sp", "/w/p");
  const homes = { "antigravity:conv-aaaa": { space: "sp", at: NOW }, "antigravity:conv-bbbb": { space: "sp", at: NOW } };
  const go = (sessions, terminal, links = {}) => {
    const r = buildCatalog({ sessions, spaces: [sp], panes: [{ pane: "p", tab: "sp-tab", terminal: "t1", cwd: "/w/p" }], terminals: [terminal], state: { homes, links }, homeDir: HOME, now: NOW });
    return [keys(r.bySpace.sp), r.links.t1];
  };
  const a = (dir = "/w/p") => agy("conv-aaaa", "项目深度体检", dir, 1), b = agy("conv-bbbb", "Older work", "/w/p", 20);
  // Its record names another folder.
  assert.deepEqual(go([a("/elsewhere")], term("项目深度体检")), [[], "antigravity:conv-aaaa"]);
  // The person switched conversation in the agent: its command, or the last link, is out of date.
  assert.deepEqual(go([a(), b], term("项目深度体检", ["agy", "--conversation", "conv-bbbb"])), [["conv-bbbb"], "antigravity:conv-aaaa"]);
  assert.deepEqual(go([a(), b], term("项目深度体检"), { t1: { key: "antigravity:conv-bbbb", live: "conv-bbbb" } }), [["conv-bbbb"], "antigravity:conv-aaaa"]);
  // Two sessions of one title: the one in the command is open, the other isn't.
  const twin = agy("conv-bbbb", "项目深度体检", "/w/p", 20);
  assert.deepEqual(go([a(), twin], term("项目深度体检", ["agy", "--conversation", "conv-bbbb"])), [["conv-aaaa"], "antigravity:conv-bbbb"]);
  // A slow shell still starting it.
  const line = { name: "zsh", pid: 1, argv: ["/bin/zsh", "-ilc", "cd /w/p && agy --conversation conv-aaaa; exec /bin/zsh -il"] };
  assert.ok(runningTokens([{ ...term(""), foreground: line }], isConfirmedShell).has("\0conv-aaaa"));
  assert.equal(runningTokens([{ ...term(""), foreground: { name: "zsh", pid: 1, argv: ["/bin/zsh", "-il"] } }], isConfirmedShell).size, 0);
});

test("SL13: Pi sessions are indexed cleanly and detectBrandNewEmptyAgent never misclassifies resumed or multi-turn Pi sessions", async () => {
  const { collectSessions } = await import("../overlay/mods/session-manager/session-index.mjs");
  const { detectBrandNewEmptyAgent } = await import("../overlay/mods/session-manager/restart-core.js");
  const dir = tmp();
  try {
    const piProj = path.join(dir, ".pi/agent/sessions/--Users-me-demo--");
    const piHelper = path.join(dir, ".pi/agent/sessions/--tmp-better-paseo-title-helper--");
    fs.mkdirSync(piProj, { recursive: true });
    fs.mkdirSync(piHelper, { recursive: true });
    fs.writeFileSync(path.join(piProj, "2026-12-20T01-00-00-000Z_pi-sess-1111.jsonl"), [
      JSON.stringify({ type: "session", version: 3, id: "pi-sess-1111", timestamp: "2026-12-20T01:00:00.000Z", cwd: "/Users/me/demo" }),
      JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: [{ type: "text", text: "Fix sidebar bug" }] } }),
      JSON.stringify({ type: "session_info", id: "s1", name: "侧边栏修复记录" }),
    ].join("\n") + "\n");
    fs.writeFileSync(path.join(piHelper, "2026-12-20T01-00-00-000Z_pi-helper-9999.jsonl"), [
      JSON.stringify({ type: "session", version: 3, id: "pi-helper-9999", timestamp: "2026-12-20T01:00:00.000Z", cwd: "/tmp/better-paseo-title-helper" }),
      JSON.stringify({ type: "message", id: "m2", message: { role: "user", content: "Generate a concise title for this" } }),
    ].join("\n") + "\n");
    const outPath = path.join(dir, "cache.json");
    const res = await collectSessions({ homeDir: dir, outJsonPath: outPath, force: true });
    const piMain = res.sessions.find((s) => s.agent === "pi" && s.id === "pi-sess-1111");
    assert.ok(piMain, "Pi session must be indexed");
    assert.equal(piMain.title, "侧边栏修复记录");
    assert.deepEqual(piMain.resume_command, ["pi", "--session", "pi-sess-1111"]);
    assert.equal(isUserSession(piMain), true);
    const piSub = res.sessions.find((s) => s.agent === "pi" && s.id === "pi-helper-9999");
    assert.equal(isUserSession(piSub), false, "helper Pi session must be excluded");

    // Resumed Claude session with turn === 0 and non-zero cost/context MUST NOT be flagged empty
    const resumedClaude = {
      turn: 0,
      foreground: { argv: ["claude", "--resume", "abc-123"] },
    };
    assert.equal(
      detectBrandNewEmptyAgent("claude", "Cost $12.54\nContext 70% (180k/1.0M)\n❯ ", resumedClaude),
      false,
    );
    // Multi-turn Pi session displaying `0.0%` quota MUST NOT be flagged empty
    assert.equal(
      detectBrandNewEmptyAgent("pi", "3P 5h 0.0% / week 0.0%\npi status", { turn: 16 }),
      false,
    );
    // Brand-new Pi session with 0 turns and 0.0%/200k context IS empty
    assert.equal(
      detectBrandNewEmptyAgent("pi", "0.0%/200k ready", { turn: 0 }),
      true,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SL14: anti-duplicate open detects t.argv during tool/Pi/startup, never falls back to tab on busy/query-failed, and works on Linux NO_ZSH", posix, async () => {
  const { detectLiveSessionIds, buildShellResumeArgv, isLiveBackAtShell } = await import("../overlay/mods/session-manager/core.js");
  // Scrubbed Pi argv + child tool subprocess still detected from t.argv
  const scrubbedPi = {
    address: "t-pi",
    state: "live",
    pid: 10,
    argv: ["/bin/sh", "-c", "cd /w/p && pi --session pi-uuid-9999; exec /bin/bash -l"],
    foreground: { name: "node", pid: 11, argv: ["pi", "", "", ""] },
  };
  const runningTool = {
    address: "t-tool",
    state: "live",
    pid: 20,
    argv: ["/bin/zsh", "-lic", "\"$@\"; exec \"$0\" -li", "/bin/zsh", "/bin/sh", "-c", "cd /w/p && agy --conversation agy-uuid-8888; exec /bin/zsh -l"],
    foreground: { name: "git", pid: 21, argv: ["git", "status"] },
  };
  const tokens = runningTokens([scrubbedPi, runningTool], isConfirmedShell);
  assert.ok(tokens.has("\0pi-uuid-9999"), "runningTokens must catch Pi id from t.argv");
  assert.ok(tokens.has("\0agy-uuid-8888"), "runningTokens must catch AGY id while running child tool");
  const liveMap = detectLiveSessionIds([scrubbedPi, runningTool], new Set(["pi-uuid-9999", "agy-uuid-8888"]));
  assert.equal(liveMap.get("pi-uuid-9999")?.address, "t-pi");
  assert.equal(liveMap.get("agy-uuid-8888")?.address, "t-tool");

  // Command-running shell (`zsh -ilc ...`) is NOT back at shell
  assert.equal(isLiveBackAtShell({ state: "live", pid: 1, argv: ["/bin/zsh", "-l"], foreground: { name: "zsh", pid: 2, argv: ["/bin/zsh", "-ilc", "agy"] } }), false);
  // Remote POSIX resume argv uses /bin/sh (works on Linux hosts without /bin/zsh)
  const remoteArgv = buildShellResumeArgv(["opencode", "/home/u/proj", "--session", "ses_1"], "/home/u/proj", { platform: "posix-remote" });
  assert.equal(remoteArgv[0], "/bin/sh");
  assert.equal(remoteArgv[1], "-c");
  assert.match(remoteArgv[2], /opencode \/home\/u\/proj --session ses_1/);

  // runOpen must NOT open a duplicate tab when shell terminal is busy/starting
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, "cache.json"), JSON.stringify({ sessions: [session("sess-0001", dir)] }));
    const busyTerm = {
      address: "t1", state: "live", pid: 1, argv: ["/bin/zsh", "-l"],
      foreground: { name: "zsh", pid: 2, argv: ["/bin/zsh", "-l"] },
    };
    // Mock hc: first hcGet returns confirmed shell (passes runOpen check), subsequent calls inside runSendBatchAction return busy zsh -ilc
    const countFile = path.join(dir, "cnt");
    fs.writeFileSync(countFile, "0");
    fs.writeFileSync(path.join(dir, "hc"), `#!${process.execPath}
const fs = require("fs"), a = process.argv.slice(2), c = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(c));
if (a[0] === "get") {
  if (c === 1) console.log(JSON.stringify(${JSON.stringify(busyTerm)}));
  else console.log(JSON.stringify({ address: "t1", state: "live", pid: 1, argv: ["/bin/zsh", "-l"], foreground: { name: "zsh", pid: 2, argv: ["/bin/zsh", "-ilc", "claude --resume sess-0001"] } }));
}
`, { mode: 0o755 });
    const res = await runOpen({
      dataDir: dir, homeDir: dir, mockBinDir: dir,
      payload: { key: "claude:sess-0001", space: "s", address: "t1", tab: "T", timings: { shellPollWait: 5, shellMaxPolls: 2 } },
    });
    assert.equal(res.ok, false, "must NOT fall back to duplicate tab when original tab is busy/starting");
    assert.notEqual(res.mode, "tab");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SL15: runClose refuses false already-at-shell on subshell, preserves recently-closed sessions at top and across remote cache lag", posix, async () => {
  const dir = tmp();
  try {
    // 1. Subshell running `bash -c` inside agent terminal must NOT silently return `{ ok: true, already: true }`
    const subshellTerm = {
      address: "t1", state: "live", pid: 1, argv: ["/bin/zsh", "-l"], status: { app: "claude-code", state: "working" },
      foreground: { name: "bash", pid: 9, argv: ["bash", "-c", "sleep 10"] },
    };
    fakeHc(dir, subshellTerm, "");
    const busyRes = await runClose({
      dataDir: dir, homeDir: dir, mockBinDir: dir,
      payload: { address: "t1", key: "claude:sess-0001", space: "s", tab: "T", pane: "p1", timings: FAST },
    });
    assert.deepEqual(busyRes, { ok: false, confirm: "busy" }, "busy agent running bash -c must ask confirm, never silent already:true");

    // 2. Recently-closed older session sorts to top (closedAt > old _tsMs) & recently-closed uncached remote session stays visible
    const oldSession = session("old-1", "/w/p", { timestamp: new Date(NOW - 10 * 86400_000).toISOString() });
    const newerSession = session("new-2", "/w/p", { timestamp: new Date(NOW - 3600_000).toISOString() });
    const spLocal = space("s1", "/w/p");
    const spRemote = space("r1", "/home/u/p", { machine: "devbox" });
    const cat = buildCatalog({
      sessions: [oldSession, newerSession],
      spaces: [spLocal, spRemote],
      state: {
        homes: {
          "claude:old-1": { space: "s1", at: NOW, closedAt: NOW - 1000, id: "old-1", agent: "claude", title: "Old work" },
          "devbox:claude:remote-fresh": { space: "r1", machine: "devbox", at: NOW, closedAt: NOW - 500, id: "remote-fresh", agent: "claude", title: "Fresh SSH Session", dir: "/home/u/p", tab: "r1-tab", pane: "rp1", terminal: "devbox/t9" },
        },
        links: {},
      },
      homeDir: HOME,
      now: NOW,
    });
    assert.deepEqual(keys(cat.bySpace.s1), ["old-1", "new-2"], "just-closed older session must sort first so it stays above the 5-row cutoff");
    assert.deepEqual(keys(cat.bySpace.r1), ["remote-fresh"], "just-closed remote session not yet in remote cache must remain visible");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SL16: makePlacer collects ALL pane and terminal cwds per space (never drops sessions on $HOME spaces)", () => {
  const spHome = space("daily", HOME, { tabs: [{ id: "tb1" }, { id: "tb2" }, { id: "tb3" }] });
  const panes = [
    { pane: "p1", tab: "tb1", terminal: "t1", cwd: HOME },
    { pane: "p2", tab: "tb2", terminal: "t2", cwd: "/Users/me/records" },
    { pane: "p3", tab: "tb3", terminal: "t3", cwd: "" },
  ];
  const terminals = [
    { address: "t3", state: "live", cwd: "/Users/me/workbench", foreground: { cwd: "/Users/me/workbench" } },
  ];
  const place = makePlacer({ spaces: [spHome], panes, terminals, homeDirOf: () => HOME });
  assert.deepEqual(place(session("s1", "/Users/me/records")), { space: "daily" });
  assert.deepEqual(place(session("s2", "/Users/me/workbench")), { space: "daily" });
  assert.equal(place(session("s3", "/Users/me/unrelated")), null, "still must not swallow unrelated dirs under $HOME");
});

test("SL17: purgeLocalSession permanently erases files, SQLite rows, sidecar history, and workbench metadata across all 5 CLIs while keeping sibling sessions and blocking path traversal", async () => {
  const { purgeLocalSession, isSafeSessionId } = await import("../overlay/mods/session-manager/session-ops.mjs");
  const { DatabaseSync } = await import("node:sqlite");
  const dir = tmp();
  const dataDir = path.join(dir, "sm-data");
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    // Path traversal & invalid IDs strictly rejected
    for (const bad of ["", ".", "..", "../etc/passwd", "a/b", "a\\b", "id with space"]) {
      assert.equal(isSafeSessionId(bad), false);
      const r = await purgeLocalSession({ homeDir: dir, dataDir, agent: "claude", id: bad });
      assert.equal(r.ok, false);
    }

    // 1. Antigravity: SQLite + brain/conversations/annotations/presence/implicit
    const agyRoot = path.join(dir, ".gemini/antigravity-cli");
    for (const sub of ["conversations", "brain/agy-del", "brain/agy-keep", "annotations", "presence", "implicit"]) {
      fs.mkdirSync(path.join(agyRoot, sub), { recursive: true });
    }
    const agyDb = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"));
    agyDb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT); CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT);");
    agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("agy-del", "Delete me");
    agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("agy-keep", "Keep me");
    agyDb.prepare("INSERT INTO conversation_parents VALUES (?, ?)").run("agy-del", "p0");
    agyDb.close();
    fs.writeFileSync(path.join(agyRoot, "conversations/agy-del.db"), "x");
    fs.writeFileSync(path.join(agyRoot, "conversations/agy-keep.db"), "k");
    fs.writeFileSync(path.join(agyRoot, "brain/agy-del/transcript.jsonl"), "x");
    fs.writeFileSync(path.join(agyRoot, "annotations/agy-del.pbtxt"), 'title:"Delete me"\n');
    fs.writeFileSync(path.join(agyRoot, "presence/agy-del.lock"), "1");
    fs.writeFileSync(path.join(agyRoot, "implicit/agy-del.pb"), "1");

    // 2. Claude: jsonl + companion dir + history.jsonl
    const claudeProj = path.join(dir, ".claude/projects/demo");
    fs.mkdirSync(path.join(claudeProj, "cl-del"), { recursive: true });
    fs.writeFileSync(path.join(claudeProj, "cl-del.jsonl"), "{}\n");
    fs.writeFileSync(path.join(claudeProj, "cl-keep.jsonl"), "{}\n");
    fs.writeFileSync(path.join(dir, ".claude/history.jsonl"), [
      JSON.stringify({ sessionId: "cl-del", display: "drop" }),
      JSON.stringify({ sessionId: "cl-keep", display: "stay" }),
    ].join("\n") + "\n");

    // 3. Codex: SQLite + rollout file + session_index.jsonl + history.jsonl
    const codexRoot = path.join(dir, ".codex");
    fs.mkdirSync(path.join(codexRoot, "sessions"), { recursive: true });
    const rolloutDel = path.join(codexRoot, "sessions/rollout-del.jsonl");
    const rolloutKeep = path.join(codexRoot, "sessions/rollout-keep.jsonl");
    fs.writeFileSync(rolloutDel, "{}\n");
    fs.writeFileSync(rolloutKeep, "{}\n");
    const codexDb = new DatabaseSync(path.join(codexRoot, "state_5.sqlite"));
    codexDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT); CREATE TABLE thread_dynamic_tools (thread_id TEXT);");
    codexDb.prepare("INSERT INTO threads VALUES (?, ?)").run("cx-del", rolloutDel);
    codexDb.prepare("INSERT INTO threads VALUES (?, ?)").run("cx-keep", rolloutKeep);
    codexDb.prepare("INSERT INTO thread_dynamic_tools VALUES (?)").run("cx-del");
    codexDb.close();
    fs.writeFileSync(path.join(codexRoot, "session_index.jsonl"), [
      JSON.stringify({ id: "cx-del", thread_name: "drop" }),
      JSON.stringify({ id: "cx-keep", thread_name: "stay" }),
    ].join("\n") + "\n");
    fs.writeFileSync(path.join(codexRoot, "history.jsonl"), [
      JSON.stringify({ session_id: "cx-del", text: "drop" }),
      JSON.stringify({ session_id: "cx-keep", text: "stay" }),
    ].join("\n") + "\n");

    // 4. OpenCode: SQLite with FK children
    const ocDir = path.join(dir, ".local/share/opencode");
    fs.mkdirSync(ocDir, { recursive: true });
    const ocDb = new DatabaseSync(path.join(ocDir, "opencode.db"));
    ocDb.exec("PRAGMA foreign_keys = ON; CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT); CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session_v2(id));");
    ocDb.prepare("INSERT INTO session_v2 VALUES (?, ?)").run("ses_del", "drop");
    ocDb.prepare("INSERT INTO session_v2 VALUES (?, ?)").run("ses_keep", "stay");
    ocDb.prepare("INSERT INTO session_message VALUES (?, ?)").run("m1", "ses_del");
    ocDb.close();

    // 5. Pi: jsonl
    const piProj = path.join(dir, ".pi/agent/sessions/--Users-me-demo--");
    fs.mkdirSync(piProj, { recursive: true });
    const piDel = path.join(piProj, "2026-12-20T00-00-00-000Z_pi-del.jsonl");
    const piKeep = path.join(piProj, "2026-12-20T00-00-00-000Z_pi-keep.jsonl");
    fs.writeFileSync(piDel, JSON.stringify({ type: "session", id: "pi-del" }) + "\n");
    fs.writeFileSync(piKeep, JSON.stringify({ type: "session", id: "pi-keep" }) + "\n");

    // Workbench metadata
    fs.writeFileSync(path.join(dataDir, "space-homes.json"), JSON.stringify({ v: 1, homes: { "claude:cl-del": { space: "s1" }, "claude:cl-keep": { space: "s1" } }, links: { t1: { key: "claude:cl-del" } } }));
    fs.writeFileSync(path.join(dataDir, "cache.json"), JSON.stringify({ v: 2, ts: NOW, sessions: [{ agent: "claude", id: "cl-del" }, { agent: "claude", id: "cl-keep" }] }));

    for (const [agent, id] of [["antigravity", "agy-del"], ["claude", "cl-del"], ["codex", "cx-del"], ["opencode", "ses_del"], ["pi", "pi-del"]]) {
      const res = await purgeLocalSession({ homeDir: dir, dataDir, agent, id });
      assert.equal(res.ok, true, `${agent}:${id} purge must succeed`);
    }

    // Verify all targets physically gone & all siblings intact
    assert.equal(fs.existsSync(path.join(agyRoot, "conversations/agy-del.db")), false);
    assert.equal(fs.existsSync(path.join(agyRoot, "brain/agy-del")), false);
    assert.equal(fs.existsSync(path.join(agyRoot, "annotations/agy-del.pbtxt")), false);
    assert.equal(fs.existsSync(path.join(agyRoot, "conversations/agy-keep.db")), true);
    assert.equal(fs.existsSync(path.join(agyRoot, "brain/agy-keep")), true);
    const agyCheck = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"), { readOnly: true });
    assert.deepEqual(agyCheck.prepare("SELECT conversation_id FROM conversation_summaries").all().map((r) => r.conversation_id), ["agy-keep"]);
    agyCheck.close();

    assert.equal(fs.existsSync(path.join(claudeProj, "cl-del.jsonl")), false);
    assert.equal(fs.existsSync(path.join(claudeProj, "cl-del")), false);
    assert.equal(fs.existsSync(path.join(claudeProj, "cl-keep.jsonl")), true);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, ".claude/history.jsonl"), "utf8"), /cl-del/);
    assert.match(fs.readFileSync(path.join(dir, ".claude/history.jsonl"), "utf8"), /cl-keep/);

    assert.equal(fs.existsSync(rolloutDel), false);
    assert.equal(fs.existsSync(rolloutKeep), true);
    assert.doesNotMatch(fs.readFileSync(path.join(codexRoot, "session_index.jsonl"), "utf8"), /cx-del/);
    assert.match(fs.readFileSync(path.join(codexRoot, "session_index.jsonl"), "utf8"), /cx-keep/);
    const cxCheck = new DatabaseSync(path.join(codexRoot, "state_5.sqlite"), { readOnly: true });
    assert.deepEqual(cxCheck.prepare("SELECT id FROM threads").all().map((r) => r.id), ["cx-keep"]);
    cxCheck.close();

    const ocCheck = new DatabaseSync(path.join(ocDir, "opencode.db"), { readOnly: true });
    assert.deepEqual(ocCheck.prepare("SELECT id FROM session_v2").all().map((r) => r.id), ["ses_keep"]);
    ocCheck.close();

    assert.equal(fs.existsSync(piDel), false);
    assert.equal(fs.existsSync(piKeep), true);

    const homesAfter = JSON.parse(fs.readFileSync(path.join(dataDir, "space-homes.json"), "utf8"));
    assert.equal(homesAfter.homes["claude:cl-del"], undefined);
    assert.ok(homesAfter.homes["claude:cl-keep"]);
    assert.equal(homesAfter.links.t1, undefined);
    const cacheAfter = JSON.parse(fs.readFileSync(path.join(dataDir, "cache.json"), "utf8"));
    assert.deepEqual(cacheAfter.sessions.map((s) => s.id), ["cl-keep"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SL18: runDelete terminates a live agent first before purging disk files, and aborts if termination fails", posix, async () => {
  const dir = tmp();
  const dataDir = path.join(dir, "sm-data");
  const claudeProj = path.join(dir, ".claude/projects/demo");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(claudeProj, { recursive: true });
  const targetFile = path.join(claudeProj, "sess-live-1.jsonl");
  fs.writeFileSync(targetFile, "{}\n");
  try {
    // 1. Live agent exits cleanly -> file is permanently erased
    const hc = fakeHc(dir, agentTerm("t1", "sess-live-1", { status: { state: "idle" } }), "Resume this session with:\nclaude --resume sess-live-1\n% ");
    const okRes = await runDelete({
      dataDir, homeDir: dir, mockBinDir: dir, killFn: () => {},
      payload: { address: "t1", key: "claude:sess-live-1", agent: "claude", id: "sess-live-1", timings: FAST },
    });
    assert.equal(okRes.ok, true);
    assert.equal(hc.term().foreground.name, "zsh");
    assert.equal(fs.existsSync(targetFile), false, "file must be permanently erased after process exits");

    // 2. Stubborn live agent refuses to exit -> MUST abort and keep file untouched!
    const stubbornFile = path.join(claudeProj, "sess-stubborn.jsonl");
    fs.writeFileSync(stubbornFile, "{}\n");
    const stuckTerm = agentTerm("t2", "sess-stubborn", { status: { state: "working" } });
    fs.writeFileSync(path.join(dir, "hc"), `#!${process.execPath}
const a = process.argv.slice(2);
if (a[0] === "get") console.log(JSON.stringify(${JSON.stringify(stuckTerm)}));
`, { mode: 0o755 });
    const abortRes = await runDelete({
      dataDir, homeDir: dir, mockBinDir: dir, killFn: () => {},
      payload: { address: "t2", key: "claude:sess-stubborn", agent: "claude", id: "sess-stubborn", timings: FAST },
    });
    assert.equal(abortRes.ok, false, "must abort delete if live agent cannot be terminated");
    assert.equal(fs.existsSync(stubbornFile), true, "file must NOT be deleted when process is still running");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SL19: Space-Guard protects the last tab of a Space on close/delete, multi-tab closes directly, and Agents menu/inline × unify on spaces-sidebar lifecycle", async () => {
  globalThis.__sl19 = { shared: {}, runs: [], overlays: [], data: {} };
  const kit = `
    const el = (tag) => new Proxy({ tag, kids: [], handlers: {}, props: {} }, { get(o, k, me) {
      if (k in o) return o[k];
      if (typeof k === "symbol" || k === "then") return undefined;
      return (...a) => {
        if (k === "when") return a[0] ? a[1](me) : me;
        if (k === "child") o.kids.push(a[0]); else if (k === "children") o.kids.push(...a[0]);
        else if (k === "hover") a[0](el("style"));
        else if (k.startsWith("on_")) o.handlers[k + (typeof a[0] === "string" ? ":" + a[0] : "")] = a.at(-1);
        else o.props[k] = a[0];
        return me;
      };
    } });
    const made = { new: () => el("state") };
    export class View {}
    export const div = () => el("div"), svg = (p) => el(p), image = (p) => el(p), v_flex = div, h_flex = div;
    export const ScrollHandle = made, InputState = made, Input = made, Scrollbar = { vertical: div, horizontal: div }, VirtualListScrollHandle = made;`;
  const herdr = `
    const S = globalThis.__sl19, D = S.data, none = () => null, soon = async () => ({ code: 1, stdout: "", stderr: "" });
    export const spaces = () => D.spaces, panes = () => D.panes, agents = () => D.agents, terminals = () => D.terminals;
    export const machines = () => [{ name: null, layout: "ready" }], shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.shared[k] = v; };
    export const run = (...a) => {
      S.runs.push(a);
      if (a[0] === "tab.new") {
        const sp = D.spaces.find((s) => s.id === a[1].space);
        if (sp) sp.tabs.push({ id: "guard-tab", name: "zsh" });
      }
    };
    export const openOverlay = (o) => { S.overlays.push(o); }, theme = () => new Proxy({}, { get: () => "#112233" });
    export const window = () => ({ visible: true, active: true, platform: "macos" }), layout = () => ({ id: "root", children: [{ id: "sidebar", size: { px: 320 } }] });
    export const layoutOptions = () => ({}), props = () => D.props ?? ({}), home = () => "/Users/me", appHome = () => "/none", checking = () => true, keys = () => [], settings = () => ({});
    export const notify = none, closeOverlay = none, focused = none, watchFolder = none, nextCommand = none, readTextFile = async () => null, writeTextFile = none, pickFolder = none;
    export const exec = soon, hc = async () => ({ code: 0, stdout: "❯ ", stderr: "" }), knownAgents = async () => [], app = window, setAgentOrder = none;`;
  const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
  const hooks = registerHooks({ resolve: (spec, ctx, next) =>
    spec === "gpui-kit" || spec === "gpui-base" ? { url: url(kit), shortCircuit: true } : spec === "herdr" ? { url: url(herdr), shortCircuit: true } : next(spec, ctx) });
  globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
  try {
    const { SpaceSessions } = await import("../overlay/mods/spaces-sidebar/space-sessions.js?sl19");
    const { default: AgentMenu } = await import("../overlay/mods/mark-agents-unread/menu.js?sl19");
    const S = globalThis.__sl19;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {}, sleep: async () => {}, spawn(fn) { this._last = fn(this); } };

    // 1. Single-tab Space: closing its only agent MUST spawn a replacement guard tab BEFORE calling pane.close.
    const ss = new SpaceSessions();
    ss.refresh = () => {};
    ss.worker = async (action) => ({ ok: true, key: "claude:s1", id: "s1", agent: "claude", closePane: action === "close" || action === "delete" });
    S.data.spaces = [{ id: "sp-one", name: "Solo", machine: null, folder: "/w", tabs: [{ id: "tb-only", name: "s1" }] }];
    S.data.panes = [{ pane: "p-only", tab: "tb-only", terminal: "t1" }];
    S.data.agents = [{ address: "t1", pane: "p-only", space: "sp-one", tab: "tb-only", status: "idle", title: "Solo Work", program: { key: "claude", name: "Claude" } }];
    S.data.terminals = [agentTerm("t1", "s1")];
    ss.close(S.data.agents[0], "Solo Work", cx);
    await cx._last;
    assert.deepEqual(S.runs.map((r) => r[0]), ["tab.new", "pane.close"], "last tab of a Space must create a guard tab before closing the old pane");
    assert.equal(S.data.spaces[0].tabs.length, 2, "Space kept alive with replacement shell tab");

    // 2. Multi-tab Space: closing an agent closes its pane directly with NO extra tab.new!
    S.runs.length = 0;
    S.data.spaces = [{ id: "sp-many", name: "Many", machine: null, folder: "/w", tabs: [{ id: "tb-1" }, { id: "tb-2" }] }];
    S.data.panes = [{ pane: "p1", tab: "tb-1", terminal: "t1" }, { pane: "p2", tab: "tb-2", terminal: "t2" }];
    ss.close({ address: "t1", pane: "p1", space: "sp-many", tab: "tb-1", status: "idle" }, "One", cx);
    await cx._last;
    assert.deepEqual(S.runs, [["pane.close", { pane: "p1" }]], "multi-tab Space closes pane directly with zero zombie tabs");

    // 3. Permanent delete on single-tab Space also invokes Space-Guard before closing pane!
    S.runs.length = 0;
    S.data.spaces = [{ id: "sp-del", name: "Del", machine: null, folder: "/w", tabs: [{ id: "tb-d" }] }];
    S.data.panes = [{ pane: "p-d", tab: "tb-d", terminal: "t-d" }];
    S.data.terminals = [agentTerm("t-d", "d1")];
    ss.remove({ address: "t-d", id: "d1", agent: "claude", title: "Del Work", confirmed: true }, cx);
    await cx._last;
    assert.deepEqual(S.runs.map((r) => r[0]), ["tab.new", "pane.close"], "permanent delete on last tab must protect the Space");

    // 4. Agents right-click menu exposes unified `关闭会话`, `退回到 Shell`, `彻底删除会话…` and NO conflicting `Close pane`.
    S.data.spaces = [{ id: "sp-m", name: "M", machine: null, folder: "/w", tabs: [{ id: "tb-m" }] }];
    S.data.panes = [{ pane: "p-m", tab: "tb-m", terminal: "t-m" }];
    S.data.agents = [{ address: "t-m", pane: "p-m", space: "sp-m", tab: "tb-m", status: "idle", title: "Alpha", program: { key: "claude", name: "Claude" } }];
    S.data.terminals = [agentTerm("t-m", "m1")];
    S.data.props = { menu: { address: "t-m" } };
    const m = new AgentMenu();
    m.init(cx);
    const texts = [];
    (function walk(n) { if (typeof n === "string" && n) texts.push(n); n?.kids?.forEach(walk); })(m.render());
    assert.ok(texts.includes("关闭会话") && texts.includes("关闭标签页"), "menu must offer 关闭会话 (关闭标签页)");
    assert.ok(texts.includes("退回到 Shell") && texts.includes("保留标签页"), "menu must offer low-frequency 退回到 Shell");
    assert.ok(texts.includes("彻底删除会话…"), "menu must offer permanent delete");
    assert.equal(texts.includes("Close pane"), false, "conflicting Close pane entry must be removed");
  } finally {
    hooks.deregister();
    delete globalThis.__sl19;
  }
});

test("SL20: externally closed sessions auto-stamp closedAt in buildCatalog, and runOpen integrates cleanly with suspended.json", posix, async () => {
  // 1. External exit (top Tab ×, Cmd+W, or /exit): previously live session in state.links gets closedAt=NOW
  const old = session("ext-old", "/w/p", { timestamp: new Date(NOW - 14 * 86400_000).toISOString() });
  const recent = session("ext-new", "/w/p", { timestamp: new Date(NOW - 3600_000).toISOString() });
  const sp = space("sp1", "/w/p");
  const cat = buildCatalog({
    sessions: [old, recent],
    spaces: [sp],
    panes: [],
    terminals: [],
    state: {
      homes: { "claude:ext-old": { space: "sp1", at: NOW - 5000, tab: "tb-old", terminal: "t-old" } },
      links: { "t-old": { key: "claude:ext-old", live: "ext-old" } },
    },
    homeDir: HOME,
    now: NOW,
  });
  assert.equal(cat.state.homes["claude:ext-old"].closedAt, NOW, "externally closed session must auto-stamp closedAt");
  assert.deepEqual(keys(cat.bySpace.sp1), ["ext-old", "ext-new"], "externally closed older session must rise to the top of its Space list");

  // 2. Active suspended slot in suspended.json: runOpen resumes in-place and prunes suspended.json; regular closed session opens clean new tab.
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, "cache.json"), JSON.stringify({ sessions: [session("sess-0001", dir), session("sess-0002", dir)] }));
    fs.writeFileSync(path.join(dir, "suspended.json"), JSON.stringify({
      version: 1,
      byMachine: {
        "": {
          suspendedAt: NOW - 1000,
          entries: [{ sessionId: "sess-0001", agent: "claude", address: "t1", tab: "T-susp", pane: "p-susp", spaceId: "s" }],
        },
      },
    }));
    const hc = fakeHc(dir, shellTerm("t1"));
    const suspRes = await runOpen({
      dataDir: dir, homeDir: dir, mockBinDir: dir,
      payload: { key: "claude:sess-0001", space: "s", timings: { shellPollWait: 5, shellMaxPolls: 3 } },
    });
    assert.deepEqual(suspRes, { ok: true, mode: "in-place", unsuspended: true });
    assert.match(hc.log(), /^send --force t1 cd .* && claude --resume sess-0001$/m);
    const suspAfter = JSON.parse(fs.readFileSync(path.join(dir, "suspended.json"), "utf8"));
    assert.equal(suspAfter.byMachine[""], undefined, "resumed suspended entry must be pruned from suspended.json");

    // Regular closed session (not in suspended.json, no address passed) opens clean single new tab.
    const regularRes = await runOpen({
      dataDir: dir, homeDir: dir, mockBinDir: dir,
      payload: { key: "claude:sess-0002", space: "s" },
    });
    assert.equal(regularRes.ok, true);
    assert.equal(regularRes.mode, "tab");
    assert.match(regularRes.argv.join(" "), /claude --resume sess-0002/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SL21: /bin/sh -c resumed agents use exec directly and legacy sh-wrapped agents still infer, suspend, and close cleanly", posix, async () => {
  const {
    buildShellResumeArgv, inferAgentFromTerminal, isSuspendableAgentTerminal, parseResumeFromArgv,
  } = await import("../overlay/mods/session-manager/core.js");

  // 1. Fresh resumed POSIX tabs exec-replace /bin/sh with the agent binary so foreground.name/pid/argv belong to the agent.
  const localSh = buildShellResumeArgv(["agy", "--conversation", "9538c90e-0483-480a-a430-cf4816b0cea8"], "/w/p", { shell: "sh" });
  assert.deepEqual(localSh, ["/bin/sh", "-c", "cd /w/p && exec agy --conversation 9538c90e-0483-480a-a430-cf4816b0cea8"]);
  const remoteSh = buildShellResumeArgv(["claude", "--resume", "abc-123"], "/home/u/proj", { platform: "posix-remote" });
  assert.deepEqual(remoteSh, ["/bin/sh", "-c", "cd /home/u/proj && exec claude --resume abc-123"]);

  // 2. Legacy already-running `/bin/sh -c "cd ... && agy --conversation <id>; ..."` terminal (exact hc get shape)
  const legacyWrappedTerm = {
    address: "t156",
    state: "live",
    pid: 57707,
    argv: [
      "/bin/zsh", "-lic", "\"$@\"; exec \"$0\" -li", "/bin/zsh",
      "/bin/sh", "-c", "cd '/w/p' && agy --conversation 9538c90e-0483-480a-a430-cf4816b0cea8; s=\"${SHELL:-/bin/sh}\"; [ -x \"$s\" ] || s=/bin/sh; exec \"$s\" -l",
    ],
    foreground: {
      name: "bash",
      pid: 57711,
      cwd: "/w/p",
      argv: ["/bin/sh", "-c", "cd '/w/p' && agy --conversation 9538c90e-0483-480a-a430-cf4816b0cea8; s=\"${SHELL:-/bin/sh}\"; [ -x \"$s\" ] || s=/bin/sh; exec \"$s\" -l"],
    },
    status: { app: "antigravity", state: "idle" },
    turn: 0,
  };
  assert.equal(inferAgentFromTerminal(legacyWrappedTerm, { allowRemote: true }), "antigravity");
  assert.equal(isSuspendableAgentTerminal(legacyWrappedTerm), true);
  assert.equal(parseResumeFromArgv(legacyWrappedTerm.foreground.argv)?.sessionId, "9538c90e-0483-480a-a430-cf4816b0cea8");

  // 3. Returned interactive shell with stale OSC 7501 status MUST NOT be misidentified as a live agent
  const returnedShell = {
    address: "t157",
    state: "live",
    pid: 57707,
    argv: ["/bin/zsh", "-l"],
    foreground: { name: "zsh", pid: 57711, cwd: "/w/p", argv: ["/bin/zsh", "-l"] },
    status: { app: "antigravity", state: "idle" },
  };
  assert.equal(inferAgentFromTerminal(returnedShell, { allowRemote: true }), null);
  assert.equal(isSuspendableAgentTerminal(returnedShell), false);

  // 4. Plain non-agent `sh -c "sleep 60"` MUST NOT be misidentified as an agent
  const plainScript = {
    address: "t158",
    state: "live",
    pid: 57707,
    argv: ["/bin/zsh", "-l"],
    foreground: { name: "bash", pid: 57712, cwd: "/w/p", argv: ["/bin/sh", "-c", "sleep 60"] },
  };
  assert.equal(inferAgentFromTerminal(plainScript, { allowRemote: true }), null);
  assert.equal(isSuspendableAgentTerminal(plainScript), false);

  // 5. End-to-end runClose on the legacy sh-wrapped AGY terminal closes cleanly
  const dir = tmp();
  try {
    const hc = fakeHc(dir, legacyWrappedTerm, "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n");
    const res = await runClose({
      dataDir: dir, homeDir: dir, mockBinDir: dir,
      payload: {
        address: "t156", space: "sp1", tab: "tb1", pane: "p1", title: "只读验收",
        key: "antigravity:9538c90e-0483-480a-a430-cf4816b0cea8",
        timings: { ctrlD1: 5, ctrlC1: 5, ctrlC2: 5, settleWait: 5 },
      },
    });
    assert.equal(res.ok, true, `legacy sh-wrapped agent must close cleanly: ${JSON.stringify(res)}`);
    assert.equal(res.agent, "antigravity");
    assert.equal(res.id, "9538c90e-0483-480a-a430-cf4816b0cea8");
    assert.equal(res.closePane, true);
    assert.match(hc.log(), /^keys t156 ctrl\+c ctrl\+c$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SL22: space-batch pure selection, visible-only group toggle, soft start limit, and multi-tab Space-Guard planner", () => {
  // 1. Shift-range selects contiguous slice ONLY within same groupId
  const vis = [
    { selId: liveSelId("t1"), kind: "live", groupId: "sp1", spaceId: "sp1", address: "t1", status: "idle", machine: "" },
    { selId: liveSelId("t2"), kind: "live", groupId: "sp1", spaceId: "sp1", address: "t2", status: "working", machine: "" },
    { selId: closedSelId("claude:c1"), kind: "closed", groupId: "sp1", spaceId: "sp1", key: "claude:c1", machine: "" },
    { selId: closedSelId("claude:u1"), kind: "closed", groupId: "unfiled:f1", spaceId: "", candidateSpaceIds: ["sp1", "sp2"], key: "claude:u1", machine: "" },
    { selId: closedSelId("claude:u2"), kind: "closed", groupId: "unfiled:f1", spaceId: "", candidateSpaceIds: ["sp1"], key: "claude:u2", machine: "devbox" },
  ];
  let sel = toggleSelectOne(new Set(), vis[0].selId);
  sel = selectRange(sel, vis, vis[0].selId, vis[2].selId);
  assert.deepEqual([...sel].sort(), [vis[0].selId, vis[1].selId, vis[2].selId].sort());
  // Cross-group Shift+Click must NOT sweep across unrelated groups; it only toggles target
  const cross = selectRange(sel, vis, vis[0].selId, vis[3].selId);
  assert.equal(cross.has(vis[3].selId), true);
  assert.equal(cross.has(vis[4].selId), false);

  // 2. Visible-only group toggle: selecting a group with 2 visible out of 46 total touches ONLY those 2 IDs
  const unfiledVisible = [vis[3].selId, vis[4].selId];
  assert.equal(groupSelectionState(sel, unfiledVisible), "none");
  const withPartial = toggleSelectOne(sel, vis[3].selId);
  assert.equal(groupSelectionState(withPartial, unfiledVisible), "partial");
  const withAllUnfiled = toggleGroupSelection(withPartial, unfiledVisible);
  assert.equal(groupSelectionState(withAllUnfiled, unfiledVisible), "all");
  assert.equal(withAllUnfiled.has(closedSelId("claude:hidden-old-46")), false, "hidden rows behind Show more must never be selected");
  const clearedUnfiled = toggleGroupSelection(withAllUnfiled, unfiledVisible);
  assert.equal(groupSelectionState(clearedUnfiled, unfiledVisible), "none");

  // 3. Prune drops vanished items while keeping still-valid items
  const entryMap = new Map(vis.map((e) => [e.selId, e]));
  const withStale = new Set([...withAllUnfiled, liveSelId("t-gone")]);
  const pruned = pruneSelection(withStale, entryMap);
  assert.equal(pruned.has(liveSelId("t-gone")), false);
  assert.equal(pruned.size, 5);

  // 4. Summary splits live/closed, busy/idle, local/remote, ambiguous unfiled, and >8 soft start confirm
  const sum = summarizeSelection(pruned, entryMap);
  assert.equal(sum.total, 5);
  assert.equal(sum.liveCount, 2);
  assert.equal(sum.closedCount, 3);
  assert.equal(sum.busyLiveCount, 1);
  assert.equal(sum.idleLiveCount, 1);
  assert.equal(sum.remoteCount, 1);
  assert.equal(sum.localCount, 4);
  assert.equal(sum.needsTargetSpace, true, "ambiguous multi-space unfiled session requires target space picker");
  assert.equal(sum.unfiledClosedItems.length, 1);
  assert.equal(sum.needsStartConfirm, false);

  const manyMap = new Map();
  const manySel = new Set();
  for (let i = 0; i < BATCH_START_SOFT_LIMIT + 1; i++) {
    const id = closedSelId(`claude:s${i}`);
    manySel.add(id);
    manyMap.set(id, { selId: id, kind: "closed", groupId: "sp1", spaceId: "sp1", key: `claude:s${i}`, machine: "" });
  }
  assert.equal(summarizeSelection(manySel, manyMap).needsStartConfirm, true, ">8 closed sessions must trigger start confirmation");

  // 5. Multi-tab Space-Guard planner: closing ALL tabs of a 2-tab Space guards it; leaving >=1 tab or split pane alive does not
  const spList = [
    { id: "sp-wipe", tabs: [{ id: "tb1" }, { id: "tb2" }] },
    { id: "sp-keep", tabs: [{ id: "tb3" }, { id: "tb4" }] },
    { id: "sp-split", tabs: [{ id: "tb5" }] },
  ];
  const paneList = [
    { pane: "p1", tab: "tb1", terminal: "t1" },
    { pane: "p2", tab: "tb2", terminal: "t2" },
    { pane: "p3", tab: "tb3", terminal: "t3" },
    { pane: "p4", tab: "tb4", terminal: "t4" },
    { pane: "p5a", tab: "tb5", terminal: "t5a" },
    { pane: "p5b", tab: "tb5", terminal: "t5b" },
  ];
  const plan = planBatchCloseSpaces([
    { address: "t1", spaceId: "sp-wipe" },
    { address: "t2", spaceId: "sp-wipe" },
    { address: "t3", spaceId: "sp-keep" },
    { address: "t5a", spaceId: "sp-split" },
  ], spList, paneList);
  assert.deepEqual(plan.guardSpaces, ["sp-wipe"], "only the Space losing every tab needs Space-Guard");
});

test("SL23: runBatchClose skips busy/draft safely, runBatchDelete purges mixed live+closed sessions, and UI wires batch controls", posix, async () => {
  const dir = tmp();
  const fakeHome = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(path.join(fakeHome, ".claude", "projects", "p1"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    const id1 = "11111111-1111-4111-8111-111111111111";
    const id2 = "22222222-2222-4222-8222-222222222222";
    const id3 = "33333333-3333-4333-8333-333333333333";
    const f1 = path.join(fakeHome, ".claude", "projects", "p1", `${id1}.jsonl`);
    const f2 = path.join(fakeHome, ".claude", "projects", "p1", `${id2}.jsonl`);
    fs.writeFileSync(f1, "{}\n");
    fs.writeFileSync(f2, "{}\n");
    fs.writeFileSync(path.join(dataDir, "cache.json"), JSON.stringify({
      sessions: [
        { id: id1, agent: "claude", directory: "/w/p", source_path: f1, resume_command: ["claude", "--resume", id1] },
        { id: id2, agent: "claude", directory: "/w/p", source_path: f2, resume_command: ["claude", "--resume", id2] },
      ],
    }));

    // Multi-terminal mock hc: t-idle exits on ctrl+c twice; t-busy is working; t-draft has unsent prompt
    const stateFile = path.join(dir, "terms.json");
    fs.writeFileSync(stateFile, JSON.stringify({
      "t-idle": agentTerm("t-idle", id1, { status: { state: "idle" } }),
      "t-busy": agentTerm("t-busy", id3, { status: { state: "working" } }),
      "t-draft": agentTerm("t-draft", id2, { status: { state: "idle" } }),
    }));
    fs.writeFileSync(path.join(dir, "hc"), `#!${process.execPath}
const fs = require("fs"), a = process.argv.slice(2), f = ${JSON.stringify(stateFile)};
const db = JSON.parse(fs.readFileSync(f, "utf8"));
if (a[0] === "get") console.log(JSON.stringify(db[a[1]] || { state: "missing" }));
else if (a[0] === "read") console.log(a[1] !== "t-draft" ? "❯ " : db[a[1]].status ? "❯ unsent draft text" : "claude --resume ${id2}\\n% ");
else if (a[0] === "keys" && a[3] === "ctrl+c") {
  const t = db[a[1]];
  if (t) { t.foreground = { name: "zsh", pid: t.pid, argv: ["/bin/zsh", "-l"] }; t.status = null; fs.writeFileSync(f, JSON.stringify(db)); }
}
`, { mode: 0o755 });

    // 1. runBatchClose with force=false closes t-idle and skips t-busy + t-draft into skippedConfirm
    const bc = await runBatchClose({
      dataDir, homeDir: fakeHome, mockBinDir: dir,
      payload: {
        force: false, timings: FAST,
        items: [
          { address: "t-idle", space: "sp1", tab: "tb1", pane: "p1", key: `claude:${id1}`, title: "Idle" },
          { address: "t-busy", space: "sp1", tab: "tb2", pane: "p2", key: `claude:${id3}`, title: "Busy" },
          { address: "t-draft", space: "sp1", tab: "tb3", pane: "p3", key: `claude:${id2}`, title: "Draft" },
        ],
      },
    });
    assert.equal(bc.ok, true);
    assert.deepEqual(bc.closed.map((c) => c.address), ["t-idle"]);
    assert.deepEqual(bc.skippedConfirm.map((s) => [s.address, s.confirm]), [["t-busy", "busy"], ["t-draft", "draft"]]);

    // 2. runBatchDelete terminates live t-draft AND purges both t-draft (live) and id1 (closed) from disk
    const bd = await runBatchDelete({
      dataDir, homeDir: fakeHome, mockBinDir: dir,
      payload: {
        timings: FAST,
        items: [
          { key: `claude:${id1}`, id: id1, agent: "claude", machine: "", sourcePath: f1, title: "Closed 1" },
          { key: `claude:${id2}`, id: id2, agent: "claude", machine: "", address: "t-draft", pane: "p3", tab: "tb3", space: "sp1", sourcePath: f2, title: "Live 2" },
        ],
      },
    });
    assert.equal(bd.ok, true);
    assert.equal(bd.deleted.length, 2);
    assert.equal(bd.failed.length, 0);
    assert.equal(fs.existsSync(f1), false, "closed session file must be purged");
    assert.equal(fs.existsSync(f2), false, "live session file must be purged after terminating process");

    // 3. Source wiring invariants for batch UI
    const mainSrc = fs.readFileSync(path.resolve("overlay/mods/spaces-sidebar/main.js"), "utf8");
    const confirmSrc = fs.readFileSync(path.resolve("overlay/mods/spaces-sidebar/confirm.js"), "utf8");
    const menuSrc = fs.readFileSync(path.resolve("overlay/mods/spaces-sidebar/menu.js"), "utf8");
    for (const token of ["spaces-batch-toggle", "spaces-batch-bar", "spaces-batch-open", "spaces-batch-close", "spaces-batch-delete", "BATCH_OPEN_KEY", "BATCH_CLOSE_KEY", "BATCH_DELETE_KEY"]) {
      assert.ok(mainSrc.includes(token), `spaces-sidebar/main.js must wire ${token}`);
    }
    assert.ok(confirmSrc.includes("altButton") && confirmSrc.includes("altRequest"), "confirm.js must support secondary action button");
    assert.ok(menuSrc.includes('p.menu === "batch-target"'), "menu.js must provide batch-target space picker");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SL24: resolveSpaceRowClick and multi-machine 3-level Spaces hierarchy (headers, dividers, tree rails)", async () => {
  assert.equal(resolveSpaceRowClick(), "select");
  assert.equal(resolveSpaceRowClick({ hasSessions: false }), "select");
  assert.equal(resolveSpaceRowClick({ hasSessions: true }), "toggle");

  globalThis.__sl24 = { shared: {}, runs: [], overlays: [], data: {} };
  const kit = `
    const el = (tag) => new Proxy({ tag, kids: [], handlers: {}, props: {} }, { get(o, k, me) {
      if (k in o) return o[k];
      if (typeof k === "symbol" || k === "then") return undefined;
      return (...a) => {
        if (k === "when") return a[0] ? a[1](me) : me;
        if (k === "child") o.kids.push(a[0]); else if (k === "children") o.kids.push(...a[0]);
        else if (k === "hover") a[0](el("style"));
        else if (k.startsWith("on_")) o.handlers[k + (typeof a[0] === "string" ? ":" + a[0] : "")] = a.at(-1);
        else o.props[k] = a[0];
        return me;
      };
    } });
    const made = { new: () => el("state") };
    export class View {}
    export const div = () => el("div"), svg = (p) => el(p), image = (p) => el(p), v_flex = div, h_flex = div;
    export const ScrollHandle = made, InputState = made, Input = made, Scrollbar = { vertical: div, horizontal: div }, VirtualListScrollHandle = made;`;
  const herdr = `
    const S = globalThis.__sl24, D = S.data, none = () => null, soon = async () => ({ code: 1, stdout: "", stderr: "" });
    export const spaces = () => D.spaces, panes = () => D.panes, agents = () => D.agents, terminals = () => D.terminals;
    export const machines = () => D.machines, shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.shared[k] = v; };
    export const run = (...a) => { S.runs.push(a); }, openOverlay = (o) => { S.overlays.push(o); }, theme = () => new Proxy({}, { get: () => "#112233" });
    export const window = () => ({ visible: true, active: true, platform: "macos" }), layout = () => ({ id: "root", children: [{ id: "sidebar", size: { px: 320 } }] });
    export const layoutOptions = () => ({}), props = () => D.props ?? ({}), home = () => "/Users/me", appHome = () => "/none", checking = () => true, keys = () => [], settings = () => ({});
    export const notify = none, closeOverlay = none, focused = none, watchFolder = none, nextCommand = none, readTextFile = async () => null, writeTextFile = none, pickFolder = none;
    export const exec = soon, hc = soon, knownAgents = async () => [], app = window;`;
  const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
  const hooks = registerHooks({ resolve: (spec, ctx, next) =>
    spec === "gpui-kit" || spec === "gpui-base" ? { url: url(kit), shortCircuit: true } : spec === "herdr" ? { url: url(herdr), shortCircuit: true } : next(spec, ctx) });
  globalThis.localStorage ??= { getItem: () => null, setItem() {} };
  try {
    const { default: Sidebar } = await import("../overlay/mods/spaces-sidebar/main.js?sl24=1");
    const S = globalThis.__sl24;
    Object.assign(S.data, {
      spaces: [
        space("sp-local", "/w/local", { active: true }),
        space("sp-a", "/w/a", { machine: "devbox-a" }),
        space("sp-b", "/w/b", { machine: "devbox-b" }),
      ],
      machines: [
        { name: null, layout: "ready" },
        { name: "devbox-a", layout: "ready" },
        { name: "devbox-b", layout: "ready" },
      ],
      panes: [],
      agents: [
        { address: "devbox-a/t1", pane: "p-a1", space: "sp-a", tab: "sp-a-tab", tab_name: "1", status: "working", title: "Build a", program: { key: "claude", name: "Claude Code" } },
      ],
      terminals: [
        agentTerm("devbox-a/t1", "a1", { status: { state: "working" } }),
      ],
    });
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {}, spawn() {}, timer: { every() {} } };
    const view = new Sidebar();
    view.init({}, cx);
    view.machinesLoaded = true;
    view.machines = [
      { name: "devbox-a", host: "devbox-a.local", state: "connected" },
      { name: "devbox-b", host: "devbox-b.local", state: "connected" },
    ];
    const byId = new Map();
    const walk = (n) => {
      if (!n?.kids) return;
      if (n.props.id) byId.set(n.props.id, n);
      n.kids.forEach(walk);
    };
    walk(view.render(cx));

    // Level 1: Machine headers are h(28), text_size(12), font_semibold, left chevron, count pill, non-first divider.
    for (const id of ["machine-local", "machine-devbox-a", "machine-devbox-b"]) {
      const head = byId.get(id);
      assert.ok(head, `${id} header must exist`);
      assert.equal(head.props.h, 28, `${id}: height 28`);
      assert.equal(head.props.text_size, 12, `${id}: text_size 12`);
      assert.ok("font_semibold" in head.props, `${id}: semibold typography`);
      assert.match(head.kids[0]?.tag ?? "", /chevron-(down|right)\.svg$/, `${id}: left fold chevron is first child`);
      const pill = head.kids.find((k) => k?.props?.h === 16 && k?.props?.rounded === 8 && k?.kids?.includes("1"));
      assert.ok(pill, `${id}: count pill rendered on right`);
    }
    assert.ok(!byId.has("machine-divider-local"), "first machine has no top divider");
    assert.equal(byId.get("machine-divider-devbox-a")?.props?.h, 1, "non-first machine devbox-a has top hairline divider");
    assert.equal(byId.get("machine-divider-devbox-b")?.props?.h, 1, "non-first machine devbox-b has top hairline divider");

    // Level 2: Spaces under machines are indented by machineChildIndent (+12 => pl 20) with 1px outer rail at x=13.
    const spA = byId.get("space-sp-a");
    assert.equal(spA?.props?.pl, 20, "Space under machine indented to pl(20)");
    assert.ok(spA.kids.some((k) => k?.props?.left === 13 && k?.props?.w === 1), "Space under machine carries outer machine tree rail");
    assert.ok(byId.has("space-fold-sp-a"), "Space with sessions shows left fold chevron");
    assert.ok(byId.has("space-jump-sp-a"), "Space shows dedicated right-side jump button");

    // Level 3: Sessions under Space are indented further (pl 47) and carry both outer machine rail (13) and inner Space rail (26).
    const agA = byId.get("space-agent-devbox-a/t1");
    assert.equal(agA?.props?.pl, 47, "Level 3 session row indented under Space");
    assert.ok(agA.kids.some((k) => k?.props?.left === 13 && k?.props?.w === 1), "session row carries outer machine rail");
    assert.ok(agA.kids.some((k) => k?.props?.left === 26 && k?.props?.w === 1), "session row carries inner Space rail");
  } finally {
    hooks.deregister();
    delete globalThis.__sl24;
  }
});
