// Behavior-level property tests for `+` (new-menu) popup:
// native Start an agent selection, 1-9 shortcuts, local vs SSH cache isolation,
// adaptive height without dead space or clipping, and zero Launch Profiles duplication.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { mulberry32 } from "./fuzz-rng.mjs";
import {
  MAX_MENU_HEIGHT,
  MAX_UNINSTALLED_SHOWN,
  MAX_VISIBLE_AGENT_ROWS,
  ROW_HEIGHT,
  STATIC_CHROME_HEIGHT,
  computeNewMenuHeight,
  machineCacheKey,
  readCachedAgents,
  resolveShortcutAgent,
  selectAgentChoices,
  writeCachedAgents,
} from "../overlay/mods/workbench-new-menu/menu-core.js";

function makeRng(seed = 0x5eeda9e7) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

test("NM1: native agent selection shows all installed + at most 2 uninstalled and handles loading/error states", () => {
  const rng = makeRng(0x11223344);
  for (let round = 0; round < 100; round++) {
    const count = Math.floor(rng() * 14);
    const agents = Array.from({ length: count }, (_, i) => ({
      key: `agent-${i}`,
      name: `Agent ${i}`,
      icon: i % 2 === 0 ? `icons/a${i}.svg` : `icons/a${i}.png`,
      tint: i % 2 === 0,
      run: [`agent-${i}`],
      installed: rng() < 0.55,
    }));
    const failed = rng() < 0.25;
    const { installed, choices, statusText } = selectAgentChoices(agents, failed);

    const expectedInstalled = agents.filter((a) => a.installed);
    const expectedUninstalled = failed ? [] : agents.filter((a) => !a.installed).slice(0, MAX_UNINSTALLED_SHOWN);

    assert.deepEqual(installed, expectedInstalled);
    assert.deepEqual(choices, [...expectedInstalled, ...expectedUninstalled]);
    // Installed agents always precede uninstalled candidates so 1..9 hints match installed[0..8].
    const firstUninstalledIdx = choices.findIndex((a) => !a.installed);
    if (firstUninstalledIdx >= 0) {
      assert.equal(firstUninstalledIdx, installed.length);
      assert.ok(choices.length - firstUninstalledIdx <= MAX_UNINSTALLED_SHOWN);
    }
    if (failed) {
      assert.equal(statusText, "Could not check installed agents");
    } else if (count === 0) {
      assert.equal(statusText, "Checking installed agents…");
    } else {
      assert.equal(statusText, null);
    }
  }

  // Null/invalid input resilience.
  const empty = selectAgentChoices(null, false);
  assert.deepEqual(empty.installed, []);
  assert.deepEqual(empty.choices, []);
  assert.equal(empty.statusText, "Checking installed agents…");
});

test("NM2: digit shortcuts 1-9 bind strictly to installed agents without modifiers", () => {
  const installed = Array.from({ length: 11 }, (_, i) => ({
    key: `cli-${i + 1}`,
    name: `CLI ${i + 1}`,
    run: [`cli-${i + 1}`],
    installed: true,
  }));

  for (let d = 1; d <= 9; d++) {
    const hit = resolveShortcutAgent(String(d), { control: false, platform: false, alt: false, shift: false }, installed);
    assert.equal(hit?.key, `cli-${d}`);
  }
  assert.equal(resolveShortcutAgent("0", {}, installed), null);
  assert.equal(resolveShortcutAgent("10", {}, installed), null);
  assert.equal(resolveShortcutAgent("a", {}, installed), null);
  assert.equal(resolveShortcutAgent("1", { control: true }, installed), null);
  assert.equal(resolveShortcutAgent("2", { platform: true }, installed), null);
  assert.equal(resolveShortcutAgent("3", { alt: true }, installed), null);
  // Out of bounds when fewer installed agents exist.
  assert.equal(resolveShortcutAgent("5", {}, installed.slice(0, 3)), null);
});

test("NM3: local and SSH machine knownAgents caches stay strictly isolated across refreshes", () => {
  assert.equal(machineCacheKey(null), "");
  assert.equal(machineCacheKey(undefined), "");
  assert.equal(machineCacheKey(""), "");
  assert.equal(machineCacheKey("remote-linux"), "remote-linux");

  const localAgents = [{ key: "claude", name: "Claude Code", run: ["claude"], installed: true }];
  const sshMacAgents = [{ key: "codex", name: "Codex", run: ["codex"], installed: true }];
  const sshWinAgents = [{ key: "agy", name: "Antigravity", run: ["agy"], installed: true }];

  let cache = {};
  cache = writeCachedAgents(cache, null, localAgents);
  cache = writeCachedAgents(cache, "remote-linux", sshMacAgents);
  cache = writeCachedAgents(cache, "remote-win", sshWinAgents);

  assert.deepEqual(readCachedAgents(cache, undefined), localAgents);
  assert.deepEqual(readCachedAgents(cache, ""), localAgents);
  assert.deepEqual(readCachedAgents(cache, "remote-linux"), sshMacAgents);
  assert.deepEqual(readCachedAgents(cache, "remote-win"), sshWinAgents);
  assert.deepEqual(readCachedAgents(cache, "unseen-host"), []);

  // Refreshing one SSH host must not overwrite local or other SSH hosts.
  const refreshedRemote = [{ key: "pi", name: "Pi", run: ["pi"], installed: true }];
  const nextCache = writeCachedAgents(cache, "remote-linux", refreshedRemote);
  assert.deepEqual(readCachedAgents(nextCache, null), localAgents);
  assert.deepEqual(readCachedAgents(nextCache, "remote-linux"), refreshedRemote);
  assert.deepEqual(readCachedAgents(nextCache, "remote-win"), sshWinAgents);
  // Previous cache object remains unmutated.
  assert.deepEqual(readCachedAgents(cache, "remote-linux"), sshMacAgents);
});

test("NM4: adaptive popup height hugs content tightly without dead space and caps cleanly with scrolling", () => {
  // Loading / empty state (0 choices + 1 status row): exact 1-row agent viewport, no 4-row dead void.
  const loading = computeNewMenuHeight(0, true);
  assert.equal(loading.visibleRows, 1);
  assert.equal(loading.listHeight, ROW_HEIGHT);
  assert.equal(loading.menuHeight, STATIC_CHROME_HEIGHT + ROW_HEIGHT);
  assert.equal(loading.scrolls, false);

  // Typical 5-agent layout (e.g. Claude, Codex, Pi, OpenCode, Antigravity): 203 + 5*31 = 358px.
  const typical = computeNewMenuHeight(5, false);
  assert.equal(typical.visibleRows, 5);
  assert.equal(typical.menuHeight, STATIC_CHROME_HEIGHT + 5 * ROW_HEIGHT);
  assert.equal(typical.scrolls, false);
  assert.ok(typical.menuHeight < 400, `expected compact height <400px, got ${typical.menuHeight}`);

  // Monotonic non-decreasing across 0..20 rows and bounded by MAX_MENU_HEIGHT.
  let prev = 0;
  for (let n = 0; n <= 20; n++) {
    const h = computeNewMenuHeight(n, false);
    assert.ok(h.menuHeight >= prev, `height regressed at n=${n}`);
    assert.ok(h.menuHeight <= MAX_MENU_HEIGHT, `height exceeded cap at n=${n}`);
    assert.equal(h.scrolls, Math.max(1, n) > MAX_VISIBLE_AGENT_ROWS);
    prev = h.menuHeight;
  }

  // Failed check with cached installed agents accounts for the extra status row.
  const failedWithCached = computeNewMenuHeight(3, true);
  assert.equal(failedWithCached.rows, 4);
  assert.equal(failedWithCached.menuHeight, STATIC_CHROME_HEIGHT + 4 * ROW_HEIGHT);
});

test("NM5: + menu uses non-colliding workbench-new-menu, eliminates Launch Profiles duplication & fixed 512px outer lock", () => {
  assert.equal(existsSync(new URL("../overlay/mods/new-menu", import.meta.url)), false, "overlay must not collide with Herdr built-in mod name 'new-menu'");
  const newMenuSrc = readFileSync(new URL("../overlay/mods/workbench-new-menu/main.js", import.meta.url), "utf8");
  const tabsNamesSrc = readFileSync(new URL("../overlay/mods/tabs-names/main.js", import.meta.url), "utf8");

  assert.doesNotMatch(newMenuSrc, /Launch Profiles/, "workbench-new-menu must not render duplicate Launch Profiles section");
  assert.doesNotMatch(newMenuSrc, /nm-manage-profiles/, "workbench-new-menu must not render duplicate profile manager link");
  assert.doesNotMatch(newMenuSrc, /agent-orchestrator\.profiles/, "workbench-new-menu must not subscribe to Launch Profiles");
  assert.doesNotMatch(newMenuSrc, /\/usr\/bin\/env/, "workbench-new-menu must not hardcode POSIX /usr/bin/env");

  assert.match(newMenuSrc, /Start an agent/, "workbench-new-menu must keep native Start an agent section");
  assert.match(newMenuSrc, /knownAgents/, "workbench-new-menu must keep machine-aware knownAgents discovery");
  assert.match(newMenuSrc, /打开网页 \/ URL/, "workbench-new-menu must keep Open URL row");
  assert.match(newMenuSrc, /New space/, "workbench-new-menu must keep New space row");
  assert.match(newMenuSrc, /New worktree \(\+ Agent\)/, "workbench-new-menu must keep New worktree (+ Agent) row");
  assert.match(newMenuSrc, /Open worktree/, "workbench-new-menu must keep Open worktree row");

  const openNewMenuCall = tabsNamesSrc.match(/openOverlay(?:AfterWebViewHide)?\(\{\s*mod:\s*"workbench-new-menu"[^}]*\}/)?.[0] ?? "";
  assert.ok(openNewMenuCall, "tabs-names must open non-colliding workbench-new-menu overlay");
  assert.doesNotMatch(openNewMenuCall, /height\s*:\s*512/, "tabs-names must not hard-lock workbench-new-menu popup height to 512px");
});

// The menu itself, on elements that keep what they are given.
const N = globalThis.__newMenu = {};
const js = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
const kit = js(`const el = (tag) => new Proxy({ tag, kids: [], props: {}, on: {} }, { get(o, k, me) {
    if (k in o || typeof k === "symbol") return o[k];
    return (...a) => {
      if (k === "when") return a[0] ? a[1](me) : me;
      if (k === "child") o.kids.push(a[0]); else if (k === "children") o.kids.push(...a[0]);
      else if (k.startsWith("on_")) o.on[k] = a.at(-1); else if (k !== "hover") o.props[k] = a[0];
      return me;
    };
  } });
  export class View {}
  export const div = () => el("div"), h_flex = div, v_flex = div, svg = () => el("svg"), image = svg, ScrollHandle = { new: div }, Scrollbar = { vertical: div, horizontal: div };`);
const app = js(`const N = globalThis.__newMenu;
  export const theme = () => new Proxy({}, { get: () => "#112233" }), checking = () => false, keys = () => [], window = () => ({ platform: "macos" }), app = window;
  export const spaces = () => N.spaces, panes = () => N.panes ?? [], props = () => N.props, knownAgents = ({ on }) => N.known(on), settings = () => ({});
  export const run = (...a) => { N.runs.push(a); }, openOverlay = () => {}, closeOverlay = () => {}, shared = (k) => N.shared[k], setShared = (k, v) => { N.shared[k] = v; };`);
const hooks = registerHooks({ resolve: (spec, ctx, next) => (/^gpui-/.test(spec) ? kit : spec === "herdr" ? app : next(spec, ctx)) });
const { default: Menu } = await import("../overlay/mods/workbench-new-menu/main.js");
hooks.deregister();

test("NM6: whatever machine it opens for, the popup is as tall as its rows, and offers and starts that machine's agents and nothing else", async () => {
  for (let seed = 1; seed <= 150; seed++) {
    const rng = mulberry32(seed), pick = (list) => list[Math.floor(rng() * list.length)], ROW = 31;
    const machines = [null, "mac", "win"], has = new Map(machines.map((m) => [m, Array.from({ length: rng() * 14 }, (_, i) => ({ key: `${m}-${i}`, name: `${m} agent ${i}`, icon: "i.svg", run: [`${m}-${i}`], installed: rng() < 0.6 }))]));
    const mine = [{ id: "p1", name: "My profile", command: "claude" }];
    Object.assign(N, { shared: { "agent-orchestrator.profiles": { profiles: mine } }, runs: [], spaces: machines.map((machine, i) => ({ id: `s${i}`, machine, active: i === 0 })) });
    for (let step = 0; step < 6; step++) {
      const space = pick(N.spaces), agents = has.get(space.machine), late = [], said = `seed ${seed} step ${step} ${space.machine}`;
      N.props = { overlay: "o", space: space.id };
      N.known = () => new Promise((yes, no) => late.push(yes, no));
      const menu = new Menu(), jobs = [];
      menu.init(N.props, { notify() {}, focus_handle: () => ({ focus() {} }), spawn: (fn) => jobs.push(fn({ notify() {} })) });
      const look = (when) => {
        const root = menu.render(), rows = [], texts = [];
        (function walk(n) { if (typeof n === "string") texts.push(n); if (n?.on?.on_click) rows.push(n); n?.kids?.forEach(walk); })(root);
        const offered = rows.filter((r) => / agent \d+$/.test(r.kids[1].kids[0])), list = root.kids.find((k) => k.kids.some((x) => x?.props?.id === "nm-agents")).kids[0];
        for (const r of offered) assert.ok(agents.some((a) => a.key === r.props.id), `${said} ${when}: it offers ${r.props.id}`);
        assert.ok(!texts.includes("My profile"), `${said} ${when}: a Launch Profile stands here too`);
        // 10 around it, 27 for the heading, 11 for the line; past 8 agents the list scrolls.
        assert.equal(root.props.h, 10 + 27 + 11 + ROW * (rows.length - offered.length + Math.min(8, list.kids.length)), `${said} ${when}: ${list.kids.length} rows in the list, and room for more or fewer`);
        return offered;
      };
      look("at once");
      if (rng() < 0.2) { late[1](new Error("no ssh")); await jobs[0]; look("after a failure"); continue; }
      if (rng() < 0.2) has.set(space.machine, agents.slice(0, 3)), agents.splice(3);
      late[0](agents);
      await jobs[0];
      const ready = look("checked").filter((r) => agents.find((a) => a.key === r.props.id).installed);
      assert.equal(ready.length, agents.filter((a) => a.installed).length, `${said}: an agent is missing`);
      if (ready.length) {
        const row = pick(ready);
        row.on.on_click();
        assert.deepEqual(N.runs.at(-1), ["tab.new", { space: space.id, argv: [row.props.id] }], said);
      }
    }
  }
});

test("NM7: + menu passes the space's project folder to new terminals and agents when space.folder is bare $HOME", async () => {
  const repoDir = "/Users/me/projects/demo-repo";
  const agent = { key: "agy", name: "Antigravity", icon: "i.svg", run: ["agy"], installed: true };
  Object.assign(N, {
    shared: {},
    runs: [],
    spaces: [
      { id: "sp-home-repo", machine: null, folder: "/Users/me", active: true, tabs: [{ id: "t1" }, { id: "t2" }] },
      { id: "sp-other", machine: null, folder: "/Users/me/other", active: false, tabs: [{ id: "t3" }] },
    ],
    panes: [
      { pane: "p1", tab: "t1", terminal: "t1", cwd: repoDir, focused: false },
      { pane: "p2", tab: "t2", terminal: "t2", cwd: "/Users/me", focused: true },
      { pane: "p3", tab: "t3", terminal: "t3", cwd: "/Users/me/other", focused: false },
    ],
    props: { overlay: "o", space: "sp-home-repo" },
    known: async () => [agent],
  });
  const menu = new Menu(), jobs = [];
  menu.init(N.props, { notify() {}, focus_handle: () => ({ focus() {} }), spawn: (fn) => jobs.push(fn({ notify() {} })) });
  await jobs[0];
  const root = menu.render(), rows = [];
  (function walk(n) { if (n?.on?.on_click) rows.push(n); n?.kids?.forEach(walk); })(root);
  rows.find((r) => r.props.id === "terminal").on.on_click();
  assert.deepEqual(N.runs.at(-1), ["tab.new", { space: "sp-home-repo", folder: repoDir }], "Terminal must inherit sibling project cwd instead of $HOME");
  rows.find((r) => r.props.id === "agy").on.on_click();
  assert.deepEqual(N.runs.at(-1), ["tab.new", { space: "sp-home-repo", folder: repoDir, argv: ["agy"] }], "Agent must inherit sibling project cwd instead of $HOME");

  // Space with only $HOME panes keeps $HOME (no cross-space leak from sp-other).
  Object.assign(N, {
    runs: [],
    spaces: [
      { id: "sp-home-only", machine: null, folder: "/Users/me", active: true, tabs: [{ id: "th" }] },
      { id: "sp-other", machine: null, folder: "/Users/me/other", active: false, tabs: [{ id: "t3" }] },
    ],
    panes: [
      { pane: "ph", tab: "th", terminal: "th", cwd: "/Users/me", focused: false },
      { pane: "p3", tab: "t3", terminal: "t3", cwd: "/Users/me/other", focused: true },
    ],
    props: { overlay: "o", space: "sp-home-only" },
  });
  const homeRoot = menu.render(), homeRows = [];
  (function walk(n) { if (n?.on?.on_click) homeRows.push(n); n?.kids?.forEach(walk); })(homeRoot);
  homeRows.find((r) => r.props.id === "terminal").on.on_click();
  assert.deepEqual(N.runs.at(-1), ["tab.new", { space: "sp-home-only", folder: "/Users/me" }], "must never leak focused pane cwd from another space");
});
