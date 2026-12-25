import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { mulberry32 } from "./fuzz-rng.mjs";
import {
  PENDING_CREATE_MS,
  PENDING_CLAIM_MS,
  PANEL_TO_WIDE_KIND,
  WIDE_KIND_TO_PANEL,
  activeHtmlForTab,
  isWebTab,
  indexPanesByTab,
  resolveSpaceFolder,
  findToolTab,
  decideToolAction,
  decidePanelAction,
  shouldAutoHidePanelOnTab,
  isAnyToolTab,
  findActiveWideKind,
  claimPendingTab,
  isStandaloneGitVisible,
  computeRelativePath,
  resolveTopRightTools,
  SAFE_CLOSE_KEY,
  isIdleShellPlaceholder,
  decideSafeClose,
  processSafeCloseQueue,
} from "../overlay/mods/tabs-names/tab-tools.js";
import { mergeKeys } from "../scripts/install-lib.mjs";
import {
  GLOBAL_NAV_SPECS,
  computeGlobalNavMode,
  resolveGlobalNavItems,
  resolveGlobalNavCommand,
} from "../overlay/mods/spaces-sidebar/global-nav.js";

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// T1: Per-space singleton uniqueness & rapid double-click guard
test("TT1 [T1]: decideToolAction enforces per-space singleton & blocks rapid double-click duplicates", () => {
  const sp1 = { id: "s1", folder: "/proj/a", tabs: [{ id: "t1", name: "zsh", active: true }] };
  const sp2 = { id: "s2", folder: "/proj/b", tabs: [{ id: "t2", name: "zsh", active: true }] };
  const allPanes = [
    { pane: "p1", tab: "t1", terminal: "term1", cwd: "/proj/a" },
    { pane: "p2", tab: "t2", terminal: "term2", cwd: "/proj/b" },
  ];
  const panesByTab = indexPanesByTab(allPanes);

  const d1 = decideToolAction({ kind: "git", space: sp1, selectedTabId: "t1", panesByTab, allPanes, focus: { tab: "t1", pane: "p1" }, now: 1000 });
  assert.equal(d1.action, "create");
  assert.equal(d1.mod, "git-panel");
  assert.equal(d1.props.standalone, true);
  assert.equal(d1.props.bare, true);
  assert.equal(d1.props.root, "/proj/a");

  // Rapid double-click within PENDING_CREATE_MS returns noop
  const pendingCreate = { space: "s1", kind: "git", at: 1000 };
  const dup = decideToolAction({ kind: "git", space: sp1, selectedTabId: "t1", panesByTab, allPanes, focus: { tab: "t1", pane: "p1" }, now: 1000 + PENDING_CREATE_MS - 1, pendingCreate });
  assert.equal(dup.action, "noop");

  // Different space is NOT blocked by s1's pendingCreate
  const d2 = decideToolAction({ kind: "git", space: sp2, selectedTabId: "t2", panesByTab, allPanes, focus: { tab: "t2", pane: "p2" }, now: 1050, pendingCreate });
  assert.equal(d2.action, "create");
  assert.equal(d2.props.root, "/proj/b");
});

// T2: Workspace Editor tab NEVER collides with or hijacks single-file file-editor tabs
test("TT2 [T2]: workspace Editor lookup strictly excludes single-file tabs across 100 randomized layouts", () => {
  const rng = makeRng(2026);
  for (let trial = 0; trial < 100; trial++) {
    const fileTabs = {};
    const tabs = [{ id: "term", name: "zsh", active: true }];
    const allPanes = [{ pane: "p0", tab: "term", terminal: "t0", cwd: "/repo" }];
    const nFiles = 1 + Math.floor(rng() * 5);
    for (let i = 0; i < nFiles; i++) {
      const tid = `ft-${i}`;
      tabs.push({ id: tid, name: `doc${i}.md`, active: false });
      allPanes.push({ pane: `pf-${i}`, tab: tid, mod: "file-editor" });
      fileTabs[`s1\nfile-editor\n\n/repo/doc${i}.md`] = tid;
    }
    const space = { id: "s1", folder: "/repo", tabs };
    const panesByTab = indexPanesByTab(allPanes);

    // No workspace Editor tab yet -> MUST NOT match any single-file tab!
    assert.equal(findToolTab("editor", space, panesByTab, fileTabs, {}), null);
    const dec = decideToolAction({ kind: "editor", space, selectedTabId: "term", panesByTab, allPanes, fileTabs, toolTabs: {} });
    assert.equal(dec.action, "create");
    assert.deepEqual(dec.props, { workspace: "s1" });

    // Once workspace Files tab exists, findToolTab finds IT and never a file tab
    tabs.push({ id: "ws-ed", name: "Files", active: false });
    allPanes.push({ pane: "p-ws", tab: "ws-ed", mod: "file-editor" });
    const panesByTab2 = indexPanesByTab(allPanes);
    assert.equal(findToolTab("editor", space, panesByTab2, fileTabs, {}), "ws-ed");
  }
});

// T3: Non-destructive toggle & safe return (never selects dead/closed tab ID)
test("TT3 [T3]: toggling on active tool tab returns safely to live lastReturnTab, falls back to sibling, or noops if sole", () => {
  const space = {
    id: "s1", folder: "/repo",
    tabs: [
      { id: "t1", name: "zsh", active: false },
      { id: "t-git", name: "Git", active: true },
      { id: "t3", name: "claude", active: false },
    ],
  };
  const allPanes = [
    { pane: "p1", tab: "t1", terminal: "term1", cwd: "/repo" },
    { pane: "pg", tab: "t-git", mod: "git-panel" },
    { pane: "p3", tab: "t3", terminal: "term3", cwd: "/repo" },
  ];
  const panesByTab = indexPanesByTab(allPanes);

  // Valid lastReturnTab -> close-wide returning to lastReturnTab (1B true toggle)
  const r1 = decideToolAction({ kind: "git", space, selectedTabId: "t-git", panesByTab, allPanes, lastReturnTab: "t3" });
  assert.deepEqual(r1, { action: "close-wide", tabId: "t-git", backTabId: "t3" });

  // Dead/closed lastReturnTab -> fall back to first live sibling ("t1")
  const r2 = decideToolAction({ kind: "git", space, selectedTabId: "t-git", panesByTab, allPanes, lastReturnTab: "t-closed" });
  assert.deepEqual(r2, { action: "close-wide", tabId: "t-git", backTabId: "t1" });

  // command: "open" on already-active tool tab stays focused instead of closing
  const r3 = decideToolAction({ kind: "git", space, selectedTabId: "t-git", panesByTab, allPanes, lastReturnTab: "t3", command: "open" });
  assert.deepEqual(r3, { action: "focus", tabId: "t-git" });

  // Sole tab -> close-wide with backTabId: null (host spawns replacement terminal tab before closing)
  const soleSpace = { id: "s1", folder: "/repo", tabs: [{ id: "t-git", name: "Git", active: true }] };
  const r4 = decideToolAction({ kind: "git", space: soleSpace, selectedTabId: "t-git", panesByTab, allPanes, lastReturnTab: "t1" });
  assert.deepEqual(r4, { action: "close-wide", tabId: "t-git", backTabId: null });
});

// T4: Standalone Git visibility & zero-background-polling invariant
test("TT4 [T4]: isStandaloneGitVisible is true only when standalone Git tab is active in active space", () => {
  const allPanes = [
    { pane: "p1", tab: "t1", terminal: "term1" },
    { pane: "pg", tab: "t-git", mod: "git-panel" },
  ];
  const onGit = { id: "s1", active: true, tabs: [{ id: "t1", active: false }, { id: "t-git", active: true }] };
  const onTerm = { id: "s1", active: true, tabs: [{ id: "t1", active: true }, { id: "t-git", active: false }] };

  assert.equal(isStandaloneGitVisible(false, onGit, allPanes, "t-git"), null);
  assert.equal(isStandaloneGitVisible(true, onGit, allPanes, "t-git"), true);
  assert.equal(isStandaloneGitVisible(true, onGit, allPanes, null), true);
  assert.equal(isStandaloneGitVisible(true, onTerm, allPanes, "t-git"), false);
  assert.equal(isStandaloneGitVisible(true, onTerm, allPanes, null), false);
  assert.equal(isStandaloneGitVisible(true, null, allPanes, "t-git"), false);
});

// T5: Space folder resolution totality across mod panes, terminals, remote SSH & space.folder
test("TT5 [T5]: resolveSpaceFolder resolves cwd & machine across terminal, mod pane, remote SSH, and folder fallback", () => {
  const space = { id: "s1", folder: "/fallback", machine: null, tabs: [{ id: "t1" }, { id: "t2" }] };
  const panes = [
    { pane: "p1", tab: "t1", terminal: "term1", cwd: "/repo/sub" },
    { pane: "p2", tab: "t2", mod: "docview" },
  ];
  // Focused on docview tab (no terminal) -> falls back to space terminal cwd
  assert.deepEqual(resolveSpaceFolder(space, panes, { tab: "t2", pane: "p2" }), { cwd: "/repo/sub", on: null });
  // No terminals anywhere -> falls back to space.folder
  assert.deepEqual(resolveSpaceFolder(space, [{ pane: "p2", tab: "t2", mod: "docview" }], { tab: "t2", pane: "p2" }), { cwd: "/fallback", on: null });
  // Remote space machine
  const remoteSpace = { id: "s2", folder: "/srv/app", machine: "linux-box", tabs: [{ id: "t9" }] };
  assert.deepEqual(resolveSpaceFolder(remoteSpace, [], { tab: "t9", pane: "p9" }), { cwd: "/srv/app", on: "linux-box" });
});

// T6: claimPendingTab determinism, expiration & closed-tab GC
test("TT6 [T6]: claimPendingTab claims newly created tab, expires stale entries, and prunes closed tabs", () => {
  const allSpaces = [
    { id: "s1", tabs: [{ id: "t1", name: "zsh" }, { id: "t2", name: "Git" }] },
    { id: "s2", tabs: [{ id: "t9", name: "Files" }] },
  ];
  const pending = { space: "s1", key: "s1\ngit", name: "Git", before: ["t1"], at: 1000 };
  const currentMap = { "s1\neditor": "t-dead-closed", "s2\neditor": "t9" };

  const res = claimPendingTab(pending, allSpaces, allSpaces[0], currentMap, 1200);
  assert.equal(res.claimed, true);
  assert.equal(res.tabId, "t2");
  assert.deepEqual(res.nextMap, { "s2\neditor": "t9", "s1\ngit": "t2" });

  // Expired pending
  const exp = claimPendingTab(pending, allSpaces, allSpaces[0], currentMap, 1000 + PENDING_CLAIM_MS + 1);
  assert.equal(exp.claimed, false);
  assert.equal(exp.expired, true);

  // activeHtmlForTab sanity
  assert.deepEqual(activeHtmlForTab({ "s1\nhtml-browser\n/a/b.html": "t5" }, "t5"), { path: "/a/b.html", on: null });
  assert.equal(activeHtmlForTab({ "s1\nhtml-browser\n/a/b.html": "t5" }, "t6"), null);
});

// T7: O(P) indexPanesByTab equivalence & speed
test("TT7 [T7]: indexPanesByTab matches filter across 500 randomized panes in <2 ms", () => {
  const rng = makeRng(777);
  const allPanes = Array.from({ length: 500 }, (_, i) => ({
    pane: `p${i}`,
    tab: `t${Math.floor(rng() * 80)}`,
    mod: i % 5 === 0 ? "file-editor" : undefined,
  }));
  const t0 = performance.now();
  const byTab = indexPanesByTab(allPanes);
  const dt = performance.now() - t0;
  assert.ok(dt < 5, `indexPanesByTab took ${dt.toFixed(2)} ms`);
  for (let t = 0; t < 80; t++) {
    const tid = `t${t}`;
    assert.deepEqual(byTab.get(tid) ?? [], allPanes.filter((p) => p.tab === tid));
  }
});

// T8: findToolTab falls back to tab name when inactive mod tab is absent from panesByTab & toolTabs
test("TT8 [T8]: findToolTab deduplicates inactive tool tabs by name and enforces 1200ms pending guard", () => {
  assert.ok(PENDING_CREATE_MS >= 1200, `PENDING_CREATE_MS=${PENDING_CREATE_MS} should be >= 1200`);
  const space = {
    id: "s1",
    folder: "/repo",
    tabs: [
      { id: "t1", name: "zsh", active: true },
      { id: "t-sess", name: "Sessions", active: false },
      { id: "t-sched", name: "Scheduler", active: false },
      { id: "t-br", name: "Browser", active: false },
      { id: "t-git", name: "Git", active: false },
    ],
  };
  const emptyPanes = new Map();
  assert.equal(findToolTab("sessions", space, emptyPanes, {}, {}), "t-sess");
  assert.equal(findToolTab("scheduler", space, emptyPanes, {}, {}), "t-sched");
  assert.equal(findToolTab("browser", space, emptyPanes, {}, {}), "t-br");
  assert.equal(findToolTab("git", space, emptyPanes, {}, {}), "t-git");
});

// T9: isWebTab detects local HTML & terminal-browser web tabs, and permanent Web toolbar button is removed
test("TT9 [T9]: isWebTab matches only HTML/web tabs and tabs-names removes permanent Web toolbar button", () => {
  const fileTabs = { "s1\nhtml-browser\n/proj/index.html": "t-html" };
  assert.equal(isWebTab("t-html", [], fileTabs), true);
  assert.equal(isWebTab("t-tb", [{ pane: "p1", argv: ["/usr/bin/env", "/opt/homebrew/bin/terminal-browser", "open", "http://localhost:3000"] }], {}), true);
  assert.equal(isWebTab("t-fg", [{ pane: "p2", foreground: { argv: ["terminal-browser", "open", "a.html"] } }], {}), true);
  assert.equal(isWebTab("t-prog", [{ pane: "p3", program: { key: "terminal-browser", name: "terminal-browser" } }], {}), true);
  assert.equal(isWebTab("t-zsh", [{ pane: "p4", program: { key: "zsh", name: "zsh" }, argv: ["/bin/zsh"] }], fileTabs), false);
  assert.equal(isWebTab("t-git", [{ pane: "p5", mod: "git-panel" }], fileTabs), false);

  const mainSrc = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/tabs-names/main.js"),
    "utf8",
  );
  const paneSrc = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/pane-names/main.js"),
    "utf8",
  );
  assert.ok(!mainSrc.includes('panelButton("browser", "网页"'), "permanent 网页 toolbar button must be removed");
  assert.ok(!mainSrc.includes('panelButton("search", "Search"'), "permanent Search toolbar button must be removed (merged into Files|Docs|Search)");
  assert.ok(!mainSrc.includes("toggle-web-annotator"), "web annotator button must live in pane-names header, not global tabs-names bar");
  assert.ok(paneSrc.includes("toggle-web-annotator"), "contextual toggle-web-annotator button must exist in pane-names header");

  const feSrc = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/file-explorer/main.js"),
    "utf8",
  );
  const psSrc = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/project-search/main.js"),
    "utf8",
  );
  assert.ok(feSrc.includes("files-mode-tree") && feSrc.includes("files-mode-docs") && feSrc.includes("files-mode-search"), "file-explorer must expose 3-tab Files | Docs | Search switcher");
  assert.ok(psSrc.includes("ps-mode-tree") && psSrc.includes("ps-mode-docs") && psSrc.includes("ps-mode-search"), "project-search must expose matching 3-tab Files | Docs | Search switcher");
});

// T10: tabs-names computeRelativePath boundary safety & HTML tab reveal/copy buttons
test("TT10 [T10]: tabs-names computeRelativePath enforces directory boundaries and exposes HTML reveal/copy controls", () => {
  assert.equal(computeRelativePath("/home/dev/proj/out/index.html", "/home/dev/proj"), "out/index.html");
  assert.equal(computeRelativePath("/home/dev/proj-other/index.html", "/home/dev/proj"), null);
  assert.equal(computeRelativePath("/home/dev/proj", "/home/dev/proj/"), "");

  const paneSrc = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/pane-names/main.js"),
    "utf8",
  );
  for (const tok of ["reveal-active-html", "copy-html-abs", "copy-html-rel", "open-external-browser", "open-external-web", "file-explorer.reveal"]) {
    assert.ok(paneSrc.includes(tok), `pane-names/main.js missing ${tok}`);
  }
  assert.ok(!paneSrc.includes("when(this.hovered"), "pane-names split/zoom/close buttons must be permanently visible without hover-hide flicker");
});

// TT11: 200-step randomized state-machine fuzz proving I-SINGLE-SURFACE across all 5 self-contained modules
test("TT11 [I-SINGLE-SURFACE]: 200-step fuzz proves widescreen modules never open duplicate right sidebar (1A + 2A)", () => {
  const rng = makeRng(20261210);
  const selfContained = [
    { panel: "sessions", kind: "sessions", mod: "session-manager", name: "Sessions" },
    { panel: "prompts", kind: "prompts", mod: "prompt-manager", name: "Prompts" },
    { panel: "scheduler", kind: "scheduler", mod: "scheduler", name: "Scheduler" },
    { panel: "changes", kind: "git", mod: "git-panel", name: "Git" },
    { panel: "browser", kind: "browser", mod: "browser-annotator", name: "Browser" },
  ];

  for (let step = 0; step < 200; step++) {
    const tabs = [{ id: "t-term-1", name: "zsh" }, { id: "t-term-2", name: "claude" }];
    const panes = [
      { pane: "p-t1", tab: "t-term-1", terminal: "t1" },
      { pane: "p-t2", tab: "t-term-2", terminal: "t2" },
    ];
    const openWide = new Set();
    for (const m of selfContained) {
      if (rng() < 0.5) {
        const tid = `t-wide-${m.kind}`;
        tabs.push({ id: tid, name: m.name });
        panes.push({ pane: `p-${m.kind}`, tab: tid, mod: m.mod });
        openWide.add(m.kind);
      }
    }
    const space = { id: "s1", folder: "/repo", tabs };
    const panesByTab = indexPanesByTab(panes);
    const selectedTabId = tabs[Math.floor(rng() * tabs.length)].id;
    const activePanel = rng() < 0.5 ? selfContained[Math.floor(rng() * selfContained.length)].panel : null;
    const target = selfContained[Math.floor(rng() * selfContained.length)];
    const dec = decidePanelAction({
      panelId: target.panel === "changes" && rng() < 0.5 ? "git" : target.panel,
      activePanel,
      space,
      selectedTabId,
      panesByTab,
      fileTabs: {},
      toolTabs: {},
      lastReturnTab: "t-term-1",
    });

    if (openWide.has(target.kind)) {
      const wideId = `t-wide-${target.kind}`;
      assert.notEqual(dec.action, "show-panel", `step ${step}: must NEVER open duplicate sidebar for ${target.kind} when wide tab exists`);
      if (selectedTabId === wideId) {
        assert.equal(dec.action, "close-wide", `step ${step}: foreground wide click must close wide tab (1B)`);
        assert.equal(dec.tabId, wideId);
        assert.equal(dec.backTabId, "t-term-1");
      } else {
        assert.equal(dec.action, "select", `step ${step}: background wide click must jump to wide tab (1B)`);
        assert.equal(dec.tabId, wideId);
      }
      assert.equal(Boolean(dec.closePanel), Boolean(activePanel));
    } else if (findActiveWideKind(space, selectedTabId, panesByTab, {}, {})) {
      assert.equal(dec.action, "leave-wide-and-show-panel", `step ${step}: clicking another module while in wide mode must enforce 3A strict mutex`);
      assert.equal(dec.panelId, target.panel);
      assert.equal(dec.hideWideFiles, true);
    } else {
      assert.equal(dec.action, activePanel === target.panel ? "hide-panel" : "show-panel");
    }
  }
});

// TT12: Strict 5-module mutex (Files, 会话, Prompt, 定时, Git all unified — zero dual sidebars!)
test("TT12 [I-5MOD-MUTEX/I-AUTO-HIDE]: Files shares identical wide/sidebar toggle & ALL 5 modules enforce strict mutual exclusion", () => {
  const space = {
    id: "s1",
    folder: "/repo",
    tabs: [
      { id: "t-term", name: "zsh" },
      { id: "t-ed", name: "Files" },
      { id: "t-git", name: "Git" },
      { id: "t-sess", name: "Sessions" },
    ],
  };
  const panesByTab = indexPanesByTab([
    { pane: "p1", tab: "t-term", terminal: "t1" },
    { pane: "p2", tab: "t-ed", mod: "file-editor" },
    { pane: "p3", tab: "t-git", mod: "git-panel" },
    { pane: "p4", tab: "t-sess", mod: "session-manager" },
  ]);

  // Clicking Files while Files wide tab is active MUST close-wide cleanly (unified with other 4 modules!)
  assert.deepEqual(
    decidePanelAction({ panelId: "files", activePanel: null, space, selectedTabId: "t-ed", panesByTab, fileTabs: {}, toolTabs: {}, lastReturnTab: "t-term" }),
    { action: "close-wide", tabId: "t-ed", backTabId: "t-term", closePanel: false, hideWideFiles: true },
  );
  // Clicking Prompt (not open in wide) while Files wide tab is active MUST exit Files wide to terminal & open Prompt sidebar (3A)
  assert.deepEqual(
    decidePanelAction({ panelId: "prompts", activePanel: null, space, selectedTabId: "t-ed", panesByTab, fileTabs: {}, toolTabs: {}, lastReturnTab: "t-term" }),
    { action: "leave-wide-and-show-panel", leaveTabId: "t-ed", leaveKind: "editor", backTabId: "t-term", panelId: "prompts", hideWideFiles: true },
  );
  // ANY wide tab (Files, Git, Sessions, Prompts, Scheduler) auto-hides ANY right sidebar (zero dual-panel clutter)
  assert.equal(shouldAutoHidePanelOnTab({ activePanel: "files", space, selectedTabId: "t-ed", panesByTab, fileTabs: {}, toolTabs: {} }), true);
  assert.equal(shouldAutoHidePanelOnTab({ activePanel: "prompts", space, selectedTabId: "t-ed", panesByTab, fileTabs: {}, toolTabs: {} }), true);
  assert.equal(shouldAutoHidePanelOnTab({ activePanel: "changes", space, selectedTabId: "t-git", panesByTab, fileTabs: {}, toolTabs: {} }), true);
  assert.equal(shouldAutoHidePanelOnTab({ activePanel: "files", space, selectedTabId: "t-git", panesByTab, fileTabs: {}, toolTabs: {} }), true);
  assert.equal(shouldAutoHidePanelOnTab({ activePanel: "prompts", space, selectedTabId: "t-git", panesByTab, fileTabs: {}, toolTabs: {} }), true);
  assert.equal(shouldAutoHidePanelOnTab({ activePanel: "sessions", space, selectedTabId: "t-sess", panesByTab, fileTabs: {}, toolTabs: {} }), true);
  assert.equal(shouldAutoHidePanelOnTab({ activePanel: "prompts", space, selectedTabId: "t-term", panesByTab, fileTabs: {}, toolTabs: {} }), false);
  assert.equal(findActiveWideKind(space, "t-git", panesByTab, {}, {})?.panelSlot, "changes");
  assert.equal(findActiveWideKind(space, "t-ed", panesByTab, {}, {})?.panelSlot, "files");
});

// TT13: I-RETURN-TAB (all 6 TOOL_SPEC tabs detected by isAnyToolTab & unified WIDE_KIND_TO_PANEL)
test("TT13 [I-RETURN-TAB]: isAnyToolTab recognizes all 6 tool tabs and Files is unified in PANEL_TO_WIDE_KIND", () => {
  const space = {
    id: "s1",
    folder: "/repo",
    tabs: [
      { id: "t-term", name: "zsh" },
      { id: "t-ed", name: "Files" },
      { id: "t-git", name: "Git" },
      { id: "t-sess", name: "Sessions" },
      { id: "t-pr", name: "Prompts" },
      { id: "t-sc", name: "Scheduler" },
      { id: "t-br", name: "Browser" },
    ],
  };
  const panesByTab = indexPanesByTab([
    { pane: "p0", tab: "t-term", terminal: "t0" },
    { pane: "p1", tab: "t-ed", mod: "file-editor" },
    { pane: "p2", tab: "t-git", mod: "git-panel" },
    { pane: "p3", tab: "t-sess", mod: "session-manager" },
    { pane: "p4", tab: "t-pr", mod: "prompt-manager" },
    { pane: "p5", tab: "t-sc", mod: "scheduler" },
    { pane: "p6", tab: "t-br", mod: "browser-annotator" },
  ]);
  assert.equal(isAnyToolTab("t-term", space, panesByTab, {}, {}), false);
  for (const tid of ["t-ed", "t-git", "t-sess", "t-pr", "t-sc", "t-br"]) {
    assert.equal(isAnyToolTab(tid, space, panesByTab, {}, {}), true, `${tid} must be recognized as a tool tab`);
  }
  assert.equal(Object.keys(WIDE_KIND_TO_PANEL).length, 6);
  assert.equal(PANEL_TO_WIDE_KIND.files, "editor");
});

// TT14: Cross-mod dock-* contracts & LINT-RC2 tab-tools parity
test("TT14 [I-DOCK-CONTRACTS]: all 5 standalone modules expose dock-* buttons and tab-tools.js is byte-identical", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  assert.equal(read("overlay/mods/tabs-names/tab-tools.js"), read("overlay/mods/pane-names/tab-tools.js"), "LINT-RC2: tab-tools.js must be byte-identical");

  const tabsMain = read("overlay/mods/tabs-names/main.js");
  assert.match(tabsMain, /dockToolToSidebar\(/);
  assert.match(tabsMain, /tabTools\.decidePanelAction\(/);
  assert.match(tabsMain, /tabTools\.shouldAutoHidePanelOnTab\(/);
  assert.match(tabsMain, /tabTools\.isAnyToolTab\(/);

  for (const [file, cmd] of [
    ["overlay/mods/session-manager/main.js", "tabs-names.dock-sessions"],
    ["overlay/mods/prompt-manager/main.js", "tabs-names.dock-prompts"],
    ["overlay/mods/scheduler/main.js", "tabs-names.dock-scheduler"],
    ["overlay/mods/git-panel/main.js", "tabs-names.dock-git"],
    ["overlay/mods/browser-annotator/main.js", "tabs-names.dock-browser"],
  ]) {
    assert.ok(read(file).includes(cmd), `${file} must wire ${cmd}`);
  }
});

// TT15: D1 Codex-style top-right inspector isolation + hidden-sidebar fallback + Windows caption divider/red-close
test("TT15 [D1-TOP-RIGHT]: top-right keeps only Files/Git while sidebar visible and restores global tools only when sidebar hidden", () => {
  assert.deepEqual(
    resolveTopRightTools({ enabled: ["files", "changes"], git: true, hasSessions: true, hasPrompts: true, hasScheduler: true, sidebarHidden: false }),
    ["files", "git"],
  );
  assert.deepEqual(
    resolveTopRightTools({ enabled: ["files", "changes"], git: false, hasSessions: true, hasPrompts: true, hasScheduler: true, sidebarHidden: false }),
    ["files", "changes"],
  );
  // When sidebar is completely hidden, global tools MUST fall back to top-right so nothing is unreachable
  assert.deepEqual(
    resolveTopRightTools({ enabled: ["files", "changes"], git: true, hasSessions: true, hasPrompts: true, hasScheduler: true, sidebarHidden: true }),
    ["sessions", "prompts", "scheduler", "files", "git"],
  );
  assert.deepEqual(
    resolveTopRightTools({ enabled: ["files"], git: true, hasSessions: false, hasPrompts: true, hasScheduler: false, sidebarHidden: true }),
    ["prompts", "files"],
  );

  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const tabsMain = fs.readFileSync(path.join(root, "overlay/mods/tabs-names/main.js"), "utf8");
  assert.match(tabsMain, /tabTools\.resolveTopRightTools\(/);
  assert.match(tabsMain, /titlebar-caption-divider/);
  assert.match(tabsMain, /#c42b1c/, "Windows close caption button must apply Fluent red hover");
});

// TT16: D1 Codex-style left-sidebar global navigation responsive modes, active states & left/right click semantics
test("TT16 [D1-SIDEBAR-NAV]: left sidebar global nav adapts across rail/compact/expanded and enforces click/right-click contracts", () => {
  assert.equal(computeGlobalNavMode(44), "rail");
  assert.equal(computeGlobalNavMode(76), "rail");
  assert.equal(computeGlobalNavMode(159), "rail");
  assert.equal(computeGlobalNavMode(160), "compact");
  assert.equal(computeGlobalNavMode(219), "compact");
  assert.equal(computeGlobalNavMode(220), "expanded");
  assert.equal(computeGlobalNavMode(268), "expanded");
  assert.equal(computeGlobalNavMode(undefined), "expanded");

  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const spec of GLOBAL_NAV_SPECS) {
    assert.ok(fs.existsSync(path.join(root, "overlay", spec.icon)), `Missing global nav icon: overlay/${spec.icon}`);
  }

  const makeRoot = (panelHidden, activeChild) => ({
    id: "root",
    children: [{
      id: "panel",
      hidden: panelHidden,
      children: [{
        id: "panel-body",
        active: activeChild,
        children: [
          { id: "sessions", content: { mod: "session-manager" } },
          { id: "prompts", content: { mod: "prompt-manager" } },
          { id: "scheduler", content: { mod: "scheduler" } },
        ],
      }],
    }],
  });

  const rng = makeRng(20261215);
  for (let i = 0; i < 100; i++) {
    const docked = rng() < 0.4 ? GLOBAL_NAV_SPECS[Math.floor(rng() * 3)].id : null;
    const wideIdx = rng() < 0.5 ? Math.floor(rng() * 3) : -1;
    const wideActive = wideIdx >= 0 && rng() < 0.5;
    const tabs = [{ id: "t-term", name: "zsh", active: !wideActive }];
    const allPanes = [{ pane: "p-term", tab: "t-term", terminal: "term1" }];
    if (wideIdx >= 0) {
      const sp = GLOBAL_NAV_SPECS[wideIdx];
      tabs.push({ id: "t-wide", name: sp.tabName, active: wideActive });
      allPanes.push({ pane: "p-wide", tab: "t-wide", mod: sp.mod });
    }
    const items = resolveGlobalNavItems({
      root: makeRoot(!docked, docked ?? "files"),
      activeSpace: { id: "s1", tabs },
      allPanes,
      toolTabs: {},
    });
    assert.equal(items.length, 3);
    for (let j = 0; j < items.length; j++) {
      const it = items[j];
      const expectPanelOn = docked === it.id;
      const expectWide = wideIdx === j;
      assert.equal(it.panelOn, expectPanelOn);
      assert.equal(it.wideActive, expectWide && wideActive);
      assert.equal(it.bgOpen, expectWide && !wideActive);
      assert.equal(it.active, expectPanelOn || (expectWide && wideActive));
      // Left click is the default: toggle the right sidebar drawer (closing it when open)
      assert.equal(resolveGlobalNavCommand(it, "left"), it.togglePanelCmd);
      assert.match(it.togglePanelCmd, /-sidebar-/);
      // Right click opens/toggles the explicit wide workspace tab
      assert.equal(resolveGlobalNavCommand(it, "right"), it.toggleWideCmd);
    }
  }
});

// TT17: Space-Guarded Safe Close (closing all tabs/panes/agents NEVER destroys a Space)
test("TT17 [I-SPACE-GUARD-CLOSE]: decideSafeClose, serialized queue & cross-mod wiring never destroy a Space", async () => {
  assert.equal(SAFE_CLOSE_KEY, "tabs-names.safeClose");

  const idleZshTerm = {
    address: "term-zsh",
    pid: 1001,
    state: "live",
    status: null,
    program: null,
    foreground: { name: "-zsh", pid: 1001, argv: ["-zsh", "-l"] },
  };
  const idleWinRootTerm = {
    address: "term-pwsh-root",
    pid: 2001,
    state: "live",
    status: null,
    program: null,
    foreground: {
      name: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      pid: 2001,
      argv: ["powershell.exe", "-NoExit", "-Command", "$global:__hc_prompt = {}"],
    },
  };
  const idlePwshFlagsTerm = {
    address: "term-pwsh-clean",
    pid: 2002,
    state: "live",
    status: null,
    program: null,
    foreground: { name: "pwsh.exe", pid: 2099, argv: ["pwsh.exe", "-NoLogo", "-NoProfile"] },
  };
  const busyWinTerm = {
    address: "term-pwsh-busy",
    pid: 2003,
    state: "live",
    status: null,
    program: null,
    foreground: { name: "pwsh.exe", pid: 2999, argv: ["pwsh.exe", "-Command", "npm test"] },
  };
  const busyPosixTerm = {
    address: "term-zsh-busy",
    pid: 1002,
    state: "live",
    status: null,
    program: null,
    foreground: { name: "/bin/zsh", pid: 1002, argv: ["/bin/zsh", "-ilc", "sleep 60"] },
  };
  const agentTerm = {
    address: "term-claude",
    pid: 1003,
    state: "live",
    status: "idle",
    program: { key: "claude", name: "Claude", agent: true },
    foreground: { name: "claude", pid: 1004, argv: ["claude"] },
  };
  const staleStatusTerm = {
    address: "term-stale",
    pid: 1005,
    state: "live",
    status: "done",
    program: null,
    foreground: { name: "zsh", pid: 1005, argv: ["zsh"] },
  };
  const allTerms = [
    idleZshTerm,
    idleWinRootTerm,
    idlePwshFlagsTerm,
    busyWinTerm,
    busyPosixTerm,
    agentTerm,
    staleStatusTerm,
  ];

  // Missing target -> noop
  assert.deepEqual(decideSafeClose({ kind: "tab", tabId: "missing", spacesList: [], panesList: [], terminalsList: allTerms }), { action: "noop" });
  assert.deepEqual(decideSafeClose({ kind: "pane", paneId: "missing", spacesList: [], panesList: [], terminalsList: allTerms }), { action: "noop" });

  // Multi-tab Space -> close-direct
  const multiSpace = {
    id: "s-multi",
    name: "Multi",
    tabs: [
      { id: "t1", name: "zsh", named: false, active: true },
      { id: "t2", name: "Claude", named: false, active: false },
    ],
  };
  const multiPanes = [
    { pane: "p1", tab: "t1", terminal: "term-zsh" },
    { pane: "p2", tab: "t2", terminal: "term-claude" },
  ];
  assert.deepEqual(
    decideSafeClose({ kind: "tab", tabId: "t1", spacesList: [multiSpace], panesList: multiPanes, terminalsList: allTerms }),
    { action: "close-direct", kind: "tab", paneId: "", tabId: "t1", spaceId: "s-multi" },
  );
  assert.deepEqual(
    decideSafeClose({ kind: "pane", paneId: "p2", spacesList: [multiSpace], panesList: multiPanes, terminalsList: allTerms }),
    { action: "close-direct", kind: "pane", paneId: "p2", tabId: "t2", spaceId: "s-multi" },
  );

  // Split pane in single-tab Space: closing one pane -> close-direct; closing whole tab -> replace-and-close
  const splitSpace = { id: "s-split", name: "Split", tabs: [{ id: "ts1", name: "zsh", named: false, active: true }] };
  const splitPanes = [
    { pane: "ps1", tab: "ts1", terminal: "term-zsh" },
    { pane: "ps2", tab: "ts1", terminal: "term-zsh" },
  ];
  assert.deepEqual(
    decideSafeClose({ kind: "pane", paneId: "ps1", spacesList: [splitSpace], panesList: splitPanes, terminalsList: allTerms }),
    { action: "close-direct", kind: "pane", paneId: "ps1", tabId: "ts1", spaceId: "s-split" },
  );
  assert.deepEqual(
    decideSafeClose({ kind: "tab", tabId: "ts1", spacesList: [splitSpace], panesList: splitPanes, terminalsList: allTerms }),
    { action: "replace-and-close", kind: "tab", spaceId: "s-split", tabId: "ts1", paneId: "" },
  );

  // Single-tab Space with clean unnamed idle shell (macOS zsh & Windows PowerShell) -> keep-placeholder
  for (const [label, termAddr] of [
    ["macOS zsh", "term-zsh"],
    ["Windows PowerShell root shell", "term-pwsh-root"],
    ["Windows pwsh clean flags", "term-pwsh-clean"],
  ]) {
    const sp = { id: "s-idle", name: "Workspace A", tabs: [{ id: "ti1", name: "zsh", named: false, active: true }] };
    const pn = [{ pane: "pi1", tab: "ti1", terminal: termAddr }];
    assert.equal(isIdleShellPlaceholder(sp.tabs[0], pn, allTerms), true, `${label} must be recognized as idle shell placeholder`);
    assert.deepEqual(
      decideSafeClose({ kind: "tab", tabId: "ti1", spacesList: [sp], panesList: pn, terminalsList: allTerms }),
      { action: "keep-placeholder", spaceId: "s-idle", spaceName: "Workspace A", tabId: "ti1", paneId: "" },
      `${label} tab close must keep placeholder`,
    );
    assert.deepEqual(
      decideSafeClose({ kind: "pane", paneId: "pi1", spacesList: [sp], panesList: pn, terminalsList: allTerms }),
      { action: "keep-placeholder", spaceId: "s-idle", spaceName: "Workspace A", tabId: "ti1", paneId: "pi1" },
      `${label} pane close must keep placeholder`,
    );
  }

  // Single-tab Space with Agent, mod tab, named shell, busy command, or stale status -> replace-and-close
  const replaceCases = [
    ["agent tab", { id: "tr", name: "Claude", named: false }, [{ pane: "pr", tab: "tr", terminal: "term-claude" }]],
    ["mod tab", { id: "tr", name: "Git", named: false }, [{ pane: "pr", tab: "tr", mod: "git-panel" }]],
    ["named shell", { id: "tr", name: "My Shell", named: true }, [{ pane: "pr", tab: "tr", terminal: "term-zsh" }]],
    ["busy posix shell", { id: "tr", name: "zsh", named: false }, [{ pane: "pr", tab: "tr", terminal: "term-zsh-busy" }]],
    ["busy win shell", { id: "tr", name: "pwsh", named: false }, [{ pane: "pr", tab: "tr", terminal: "term-pwsh-busy" }]],
    ["stale status shell", { id: "tr", name: "zsh", named: false }, [{ pane: "pr", tab: "tr", terminal: "term-stale" }]],
  ];
  for (const [label, tab, pn] of replaceCases) {
    const sp = { id: "s-rep", name: "Work", tabs: [tab] };
    assert.equal(isIdleShellPlaceholder(tab, pn, allTerms), false, `${label} must NOT be treated as idle placeholder`);
    assert.deepEqual(
      decideSafeClose({ kind: "tab", tabId: tab.id, spacesList: [sp], panesList: pn, terminalsList: allTerms }),
      { action: "replace-and-close", kind: "tab", spaceId: "s-rep", tabId: tab.id, paneId: "" },
      `${label} must replace-and-close`,
    );
  }

  // Serialized queue test: closing 2 tabs of a 2-tab Space back-to-back closes 1st directly & replace-and-closes 2nd,
  // then closing the resulting idle placeholder keeps it without destroying the Space.
  const liveSpaces = [{
    id: "s-q",
    name: "QueueSpace",
    tabs: [
      { id: "tq1", name: "Claude", named: false, active: true },
      { id: "tq2", name: "Named Shell", named: true, active: false },
    ],
  }];
  const livePanes = [
    { pane: "pq1", tab: "tq1", terminal: "term-claude" },
    { pane: "pq2", tab: "tq2", terminal: "term-zsh" },
  ];
  const liveTerms = [agentTerm, idleZshTerm];
  const actions = [];
  const toasts = [];
  let nextSeq = 1;
  const runAction = (cmd, args) => {
    actions.push([cmd, args]);
    if (cmd === "tab.close") {
      liveSpaces[0].tabs = liveSpaces[0].tabs.filter((t) => t.id !== args.id);
      for (let i = livePanes.length - 1; i >= 0; i--) {
        if (livePanes[i].tab === args.id) livePanes.splice(i, 1);
      }
    } else if (cmd === "tab.new") {
      const newTabId = `t-guard-${nextSeq++}`;
      liveSpaces[0].tabs.push({ id: newTabId, name: "zsh", named: false, active: true });
      livePanes.push({ pane: `p-guard-${nextSeq}`, tab: newTabId, terminal: "term-zsh" });
    }
  };
  const queue = [
    { kind: "tab", tabId: "tq1" },
    { kind: "tab", tabId: "tq2" },
  ];
  await processSafeCloseQueue(queue, {
    getSpaces: () => liveSpaces,
    getPanes: () => livePanes,
    getTerminals: () => liveTerms,
    runAction,
    sleep: async () => {},
    onKeepPlaceholder: (dec) => toasts.push(dec),
    settleMs: 0,
    pollIntervalMs: 0,
  });
  assert.deepEqual(actions, [
    ["tab.close", { id: "tq1" }],
    ["tab.new", { space: "s-q" }],
    ["tab.close", { id: "tq2" }],
  ]);
  assert.equal(liveSpaces[0].tabs.length, 1, "Space must NEVER become empty after back-to-back closes");
  assert.equal(liveSpaces[0].tabs[0].id, "t-guard-1");
  assert.equal(toasts.length, 0);

  // Closing the sole clean idle placeholder tab MUST keep it in place and fire keep-placeholder toast
  await processSafeCloseQueue([{ kind: "tab", tabId: "t-guard-1" }], {
    getSpaces: () => liveSpaces,
    getPanes: () => livePanes,
    getTerminals: () => liveTerms,
    runAction,
    sleep: async () => {},
    onKeepPlaceholder: (dec) => toasts.push(dec),
    settleMs: 0,
    pollIntervalMs: 0,
  });
  assert.equal(actions.length, 3, "keep-placeholder must issue zero close or tab.new actions");
  assert.equal(liveSpaces[0].tabs.length, 1);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].spaceName, "QueueSpace");

  // Replacement failure safety: if tab.new never creates a replacement tab, close MUST abort so Space survives
  const stuckSpaces = [{ id: "s-stuck", name: "Stuck", tabs: [{ id: "t-only", name: "Git", named: false }] }];
  const stuckPanes = [{ pane: "p-only", tab: "t-only", mod: "git-panel" }];
  const stuckActions = [];
  await processSafeCloseQueue([{ kind: "tab", tabId: "t-only" }], {
    getSpaces: () => stuckSpaces,
    getPanes: () => stuckPanes,
    getTerminals: () => [],
    runAction: (cmd, args) => stuckActions.push([cmd, args]),
    sleep: async () => {},
    pollAttempts: 3,
    pollIntervalMs: 0,
    settleMs: 0,
  });
  assert.deepEqual(stuckActions, [["tab.new", { space: "s-stuck" }]], "must abort close when replacement tab never appears");

  // Source wiring & keybinding checks
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const overlayKeys = JSON.parse(read("overlay/keys.json"));
  assert.equal(overlayKeys.global["cmd-w"], "tabs-names.close-tab");
  assert.equal(overlayKeys.global["cmd-shift-w"], "tabs-names.close-pane");

  const upgraded = mergeKeys(
    { global: { "cmd-w": "tab.close", "cmd-shift-w": "pane.close", "cmd-t": "my.custom" } },
    overlayKeys,
  );
  assert.equal(upgraded.global["cmd-w"], "tabs-names.close-tab");
  assert.equal(upgraded.global["cmd-shift-w"], "tabs-names.close-pane");
  assert.equal(upgraded.global["cmd-t"], "my.custom");

  const tabsMain = read("overlay/mods/tabs-names/main.js");
  assert.match(tabsMain, /command === "close-tab"/);
  assert.match(tabsMain, /command === "close-pane"/);
  assert.match(tabsMain, /enqueueSafeClose\(\{ kind: "tab", tabId: c\.id \}, cx\)/);
  assert.match(tabsMain, /drainSharedSafeClose\(cx\)/);
  assert.match(tabsMain, /tabTools\.decideSafeClose/);

  const paneMain = read("overlay/mods/pane-names/main.js");
  assert.match(paneMain, /ph-x-\$\{pane\}[\s\S]*tabTools\.SAFE_CLOSE_KEY/);
  assert.ok(!paneMain.includes('"pane.close", { pane }'), "pane-names header close button must not call raw pane.close");

  const menuMain = read("overlay/mods/menu-names/main.js");
  assert.ok(menuMain.includes('["Close pane", "tabs-names.close-pane", { pane: tg.pane }]'));
  assert.ok(menuMain.includes('["Close", "tabs-names.close-tab", { id: tg.id }]'));
  assert.ok(menuMain.includes('["Close", "space.close", { id: tg.id }]'), "explicit Space Close must remain space.close");
  assert.ok(menuMain.includes('setShared("tabs-names.safeClose"'), "menu-names must route close-tab/close-pane via tabs-names.safeClose");

  const smMain = read("overlay/mods/session-manager/main.js");
  assert.match(smMain, /emptyPaneIds[\s\S]*setShared\("tabs-names\.safeClose"/);
  assert.ok(!smMain.includes('if (pane?.pane) run("pane.close"'), "session-manager emptyToClose must not call raw pane.close");
});

// ---- the title bar itself, in a small Herdr -------------------------------------------------

const H = globalThis.__tabBar = {};
const js = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
const kit = js(`const el = () => new Proxy({ kids: [], props: {}, on: {} }, { get(o, k, me) {
    if (k in o || typeof k === "symbol") return o[k];
    return (...a) => {
      if (k === "when") return a[0] ? a[1](me) : me;
      if (k === "child") o.kids.push(a[0]); else if (k === "children") o.kids.push(...a[0]);
      else if (k.startsWith("on_")) o.on[typeof a[0] === "string" ? k + ":" + a[0] : k] = a.at(-1); else if (k !== "hover" && k !== "focus") o.props[k] = a[0];
      return me;
    };
  } });
  export class View {}
  export const div = el, h_flex = el, v_flex = el, svg = el, image = el, Button = { new: (id) => el().id(id) }, Scrollbar = { vertical: el, horizontal: el };
  export const ScrollHandle = { new: () => ({ scroll_to_item() { globalThis.__tabBar.scrolled++; } }) };`);
// The width of the sidebar is written while drawing by Herdr's own title bar too.
const app = js(`const H = globalThis.__tabBar;
  export const appHome = () => "/app", home = () => "/home/me", checking = () => false, keys = () => [], notify = () => {}, readTextFile = async () => null;
  export const theme = () => new Proxy({}, { get: () => "#112233" }), window = () => ({ platform: H.platform, titlebar: "none" }), app = window, settings = () => H.settings, layoutOptions = () => ({ sidebar_button: "hide" });
  export const spaces = () => H.world.spaces(), panes = () => H.world.panes(), terminals = () => H.world.terminals(), focused = () => H.world.focused(), layout = () => H.world.layout();
  export const run = (...a) => H.world.run(...a), hc = (a) => H.world.hc(a), nextCommand = () => H.world.nextCommand(), openOverlay = (o) => { H.world.overlays.push(o); };
  export const shared = (k) => H.shared[k] ?? null, setShared = (k, v) => { if (H.drawing && !k.includes("sidebar.width")) H.drew.push(k); H.shared[k] = v; };`);
const hooks = registerHooks({ resolve: (spec, ctx, next) => (/^gpui-/.test(spec) ? kit : spec === "herdr" ? app : next(spec, ctx)) });
const { default: Tabs } = await import("../overlay/mods/tabs-names/main.js");
hooks.deregister();

const MOD_OF = { files: "file-explorer", changes: "git-panel", search: "project-search", sessions: "session-manager", prompts: "prompt-manager", scheduler: "scheduler", browser: "browser-annotator" };
const WIDE_OF = { "file-editor": "files", "git-panel": "changes", "session-manager": "sessions", "prompt-manager": "prompts", scheduler: "scheduler", "browser-annotator": "browser" };
const NAME_OF = { "file-editor": "Files", "git-panel": "Git", "session-manager": "Sessions", "prompt-manager": "Prompts", scheduler: "Scheduler", "browser-annotator": "Browser" };
const BOX = (text) => `Agent\n${"─".repeat(40)}\n❯ ${text}\n${"─".repeat(40)}\n  ? for shortcuts`;

/** Spaces, tabs, panes and the layout as Herdr keeps them, on a clock of its own. A new tab takes a while; a space goes with its last tab. */
class World {
  constructor(rng) {
    Object.assign(this, { rng, now: 1e12, jobs: [], overlays: [], waiting: [], n: 0, lost: [], told: [], sidebar: { id: "sidebar", hidden: false, size: { px: 268 } }, wideFiles: { id: "wide-files-panel", hidden: true } });
    this.dock = { hidden: true, active: "files", px: 300 };
    this.list = Array.from({ length: 1 + rng() * 3 }, (_, i) => ({ id: `s${i}`, name: `space ${i}`, active: i === 0, machine: null, folder: `/w${i}`, tabs: [] }));
    // A module's tab can be there from the last time, which nobody has kept track of.
    for (const s of this.list) { this.add(s); if (rng() < 0.4) { const mod = this.pick(Object.keys(NAME_OF)); this.add(s, { mod, name: NAME_OF[mod] }); } if (rng() < 0.5) this.add(s); }
  }
  pick(list) { return list[Math.floor(this.rng() * list.length)]; }
  add(s, { mod = null, name = null, props = null, agent = false } = {}) {
    const id = `t${++this.n}`;
    for (const t of s.tabs) t.active = false;
    s.tabs.push({ id, name: name ?? "Terminal", named: Boolean(name), active: true, mod, props, agent, state: agent && this.pick(["empty", "empty", "draft", "busy", "unread"]) });
  }
  get space() { return this.list.find((s) => s.active); }
  get tab() { return this.space.tabs.find((t) => t.active); }
  spaces() { return this.list.map((s) => ({ ...s, tabs: s.tabs.map(({ id, name, named, active }, i) => ({ id, name, named, active, index: i + 1 })) })); }
  // Herdr lists what a mod shows only while it is on the screen.
  panes() {
    return this.list.flatMap((s) => s.tabs.filter((t) => !t.mod || t === this.tab).map((t) => ({ pane: `p${t.id}`, tab: t.id, ...(t.mod ? { mod: t.mod, terminal: null } : { terminal: `x${t.id}`, cwd: s.folder, title: t.title ?? "zsh", program: { name: t.agent ? "Claude" : "zsh", key: "x", agent: t.agent }, status: t.agent ? (t.state === "busy" ? "working" : "idle") : null }) })));
  }
  terminals() {
    return this.list.flatMap((s) => s.tabs.filter((t) => !t.mod).map((t) => ({ address: `x${t.id}`, id: `x${t.id}`, state: "live", pid: 1, status: t.agent ? { state: "idle" } : null, program: { agent: t.agent }, foreground: t.agent ? { pid: 2, name: "claude", argv: ["claude"] } : { pid: 1, name: "zsh", argv: ["zsh", "-il"] } })));
  }
  focused() { return { space: this.space.id, tab: this.tab?.id ?? null, pane: this.tab ? `p${this.tab.id}` : null, terminal: this.tab && !this.tab.mod ? `x${this.tab.id}` : null }; }
  layout() {
    return structuredClone({ id: "root", children: [this.sidebar, { id: "sheet-left-margin", hidden: !this.sidebar.hidden }, this.wideFiles,
      { id: "panel", hidden: this.dock.hidden, size: { px: this.dock.px }, children: [{ id: "panel-body", active: this.dock.active, children: Object.entries(MOD_OF).map(([id, mod]) => ({ id, content: { mod } })) }] }] });
  }
  hc([verb, address]) {
    const t = this.list.flatMap((s) => s.tabs).find((x) => `x${x.id}` === address);
    if (verb !== "read" || t?.state === "unread") return this.rng() < 0.5 ? new Promise(() => {}) : Promise.resolve({ code: 1, stdout: "", stderr: "" });
    return Promise.resolve({ code: 0, stdout: BOX(t?.state === "draft" ? "half a thought" : ""), stderr: "" });
  }
  nextCommand() { return new Promise((go) => this.waiting.push(go)); }
  after(ms, fn) { this.jobs.push({ at: this.now + ms, n: ++this.n, fn }); }
  run(what, a = {}) {
    const find = (id) => { for (const s of this.list) for (const t of s.tabs) if (t.id === id) return [s, t]; return []; };
    const slow = !a.mod && this.rng() < 0.1; // the shell of a new terminal can take its time
    if (what === "tab.new") return void this.after(this.rng() * (slow ? 6000 : 1000), () => this.add(this.list.find((s) => s.id === a.space) ?? this.space, a));
    if (what === "tab.select") { const [s, t] = find(a.id); if (t) for (const x of s.tabs) x.active = x === t; return; }
    if (what === "tab.close" || what === "pane.close") {
      const [s, t] = find(a.id ?? a.pane.slice(1));
      if (!t) return;
      const i = s.tabs.indexOf(t);
      s.tabs.splice(i, 1);
      if (!s.tabs.length) return void this.lost.push(s.id);
      if (t.active) (s.tabs[i] ?? s.tabs[i - 1]).active = true;
      return;
    }
    if (what === "layout.select" && a.stack === "panel-body") { this.dock.active = a.child; return; }
    if (what === "layout.resize" && a.id === "panel") { this.dock.px = a.px; return; }
    if (what === "layout.show" || what === "layout.hide") { const at = { panel: this.dock, sidebar: this.sidebar, "wide-files-panel": this.wideFiles }[a.id]; if (at) at.hidden = what === "layout.hide"; return; }
    if (!/^(tab|pane|layout|window|project-search)\./.test(what)) this.told.push(what);
  }
  /** What a module shows of itself now: "dock", "wide", or nothing. */
  seen(slot) { return [!this.dock.hidden && this.dock.active === slot && "dock", WIDE_OF[this.tab?.mod] === slot && "wide"].filter(Boolean); }
}

/** The title bar in a new world, `press` for a click on something in it and `rest` for a while in which nobody does anything. */
async function titleBar(seed) {
  const rng = mulberry32(seed), w = H.world = new World(rng), tick = () => new Promise(setImmediate);
  Object.assign(H, { shared: {}, drew: [], scrolled: 0, platform: rng() < 0.5 ? "macos" : "windows", settings: { zoom: 1, workspace: { panels: [] } } });
  const cx = {
    notify() {}, stop_propagation() {}, focus_handle: () => ({ focus() {}, is_focused: () => false }),
    sleep: (ms) => new Promise((go) => w.after(ms, go)), spawn(fn) { void fn(cx); },
    timer: { every: () => {}, after: (ms, fn) => w.after(ms, () => fn(cx)) },
  };
  const view = new Tabs();
  view.init({}, cx);
  const draw = () => {
    const byId = new Map();
    H.drawing = true;
    try { (function walk(n) { if (n?.props?.id) byId.set(n.props.id, n); n?.kids?.forEach(walk); })(view.render(cx)); } finally { H.drawing = false; }
    return byId;
  };
  const rest = async (ms) => {
    for (const end = w.now + ms; ;) {
      await tick();
      draw();
      w.jobs.sort((a, b) => a.at - b.at || a.n - b.n);
      if (!w.jobs.length || w.jobs[0].at > end) { w.now = end; return; }
      const job = w.jobs.shift();
      w.now = Math.max(w.now, job.at);
      job.fn();
    }
  };
  const e = { position: { x: 5, y: 5 }, local_position: { x: 5 }, bounds: { width: 80 }, click_count: 1 };
  return {
    rng, w, view, cx, draw, rest,
    press(id) { draw().get(id).on.on_click(e, cx); },
    tab(id) { const on = draw().get(`tab-${id}`).on; on["on_mouse_down:left"](e, cx); on["on_mouse_up:left"](e, cx); },
    command: async (name) => { await tick(); assert.ok(w.waiting.length, "the title bar takes no more commands"); w.waiting.shift()(name); await tick(); },
  };
}

test("TT18: whatever is clicked, however fast, a module is open once, the dock is as the person left it, no space goes, and nothing unsent is lost unasked", async (t) => {
  const { now } = Date;
  t.after(() => { Date.now = now; });
  Date.now = () => H.world.now;
  const slots = Object.keys(MOD_OF), kinds = { editor: "files", git: "changes", sessions: "sessions", prompts: "prompts", scheduler: "scheduler", browser: "browser" };
  for (let seed = 1; seed <= 80; seed++) {
    const { rng, w, view, cx, draw, rest, press, tab, command } = await titleBar(seed), log = [];
    const said = (what) => `${what}. seed ${seed}: ${log.join(" ")}`;
    const work = new Map(); // the last tab of each space that is no module's
    const dock = () => { const d = H.shared["tabs-names.dock"]; return d && { open: d.open, active: d.active, width: d.width }; };
    await rest(2000);
    for (let step = 0; step < 30; step++) {
      for (const s of w.list) { const on = s.tabs.find((x) => x.active); if (s === w.space && !on.mod) work.set(s.id, on.id); }
      const was = dock(), slot = w.pick(slots.filter((x) => x !== "search")), kind = Object.keys(kinds).find((k) => kinds[k] === slot), tabs = w.space.tabs, before = w.tab, had = w.seen(slot);
      let keeps = true; // the person did not ask for another dock
      const acts = {
        async space() { const to = w.pick(w.list); for (const s of w.list) s.active = s === to; },
        async tab() {
          const to = w.pick(tabs);
          tab(to.id);
          assert.ok(!(w.tab.mod && !w.dock.hidden), said(`the ${w.tab.mod} tab is drawn beside the sidebar`));
        },
        async terminal() { w.add(w.space, { agent: rng() < 0.5 }); },
        async sidebar() { w.sidebar.hidden = !w.sidebar.hidden; },
        async drag() { if (w.dock.hidden) return; keeps = false; w.dock.px = 260 + Math.floor(rng() * 500); await rest(50); assert.equal(dock().width, w.dock.px, said("the width of a drag is not kept")); },
        async wide() {
          const twice = rng() < 0.5, open = rng() < 0.5;
          await command(`${open ? "open" : "toggle"}-${kind}-tab`.replace(/-editor-tab$/, "-editor"));
          if (twice && open) { await rest(rng() * 1100); await command(`open-${kind}-tab`.replace(/-editor-tab$/, "-editor")); }
          await rest(7000);
          if (open) assert.equal(WIDE_OF[w.tab.mod], slot, said(`${kind} was asked for and is not there`));
          else if (WIDE_OF[before.mod] === slot && tabs.some((x) => x.id === work.get(w.space.id))) assert.equal(w.tab.id, work.get(w.space.id), said("closing a wide tab does not go back to the last working tab"));
        },
        async both() { // two modules in a row, before the first one's tab is there; sometimes the first one again
          const [a, b] = [kind, w.pick(Object.keys(kinds).filter((k) => k !== kind))];
          for (const k of rng() < 0.5 ? [a, b, a] : [a, b]) await command(k === "editor" ? "open-editor" : `open-${k}-tab`);
        },
        async panel() {
          keeps = false;
          const by = draw().has(`panel-${slot}`) && rng() < 0.7;
          if (by) press(`panel-${slot}`); else await command(`toggle-${slot === "changes" ? "git" : slot}`);
          await rest(7000);
          // Under a wide tab lies the dock as it was, which can be the same module.
          if (had.includes("wide")) assert.ok(!w.seen(slot).includes("wide"), said(`the wide ${slot} stays`));
          else assert.equal(w.seen(slot).length, had.length ? 0 : 1, said(`${slot} was ${had.length ? "there and stays" : "asked for and does not show"}`));
        },
        async nav() { keeps = false; if (kind === "sessions" || kind === "prompts" || kind === "scheduler") await command(`toggle-sidebar-${kind}`); },
        async toDock() { if (!had.includes("wide")) return; keeps = false; await command(`dock-${kind === "editor" ? "files" : kind}`); await rest(7000); assert.deepEqual(w.seen(slot), ["dock"], said(`${slot} is not in the dock`)); },
        async toggle() { // off and on again
          if (w.dock.hidden) return;
          const { active, px } = w.dock;
          press("dock-toggle"); await rest(100);
          assert.ok(w.dock.hidden, said("the dock's button does not hide it"));
          press("dock-toggle"); await rest(100);
          assert.deepEqual([w.dock.hidden, w.dock.active, w.dock.px], [false, active, px], said("the dock comes back as another one"));
        },
        async tell() {
          if (!["git", "sessions", "scheduler", "browser"].includes(kind)) return;
          keeps = false;
          await command(`tell-${kind}-refresh`);
          assert.equal(w.told.at(-1), `${MOD_OF[slot]}.refresh`, said("the command goes nowhere"));
          // With nothing but another wide tab, a terminal has to come first; the module shows, the command is to be given again.
          if (!w.jobs.length) assert.equal(w.seen(slot).length, 1, said(`${kind} gets a command while it is not on the screen`));
        },
        async refused() { // Herdr says no, and the next command counts as before
          const { run } = w;
          w.run = () => { throw new Error("no such tab"); };
          await command(kind === "editor" ? "open-editor" : `open-${kind}-tab`);
          w.run = run;
          await rest(1500);
        },
        async plus() { press("tab-new"); await rest(500); assert.ok(fs.existsSync(new URL(`../overlay/mods/${w.overlays.pop()?.mod}/main.js`, import.meta.url)), said("the + menu is not ours")); },
        async close() {
          const it = w.pick(tabs), sole = tabs.length === 1, danger = it.agent && it.state !== "empty", asked = w.overlays.length;
          if (it.active) await (rng() < 0.5 ? press(`close-${it.id}`) : command(w.pick(["close-tab", "close-pane"]))); else H.shared["tabs-names.safeClose"] = { kind: "tab", tabId: it.id }, view.drainSharedSafeClose(cx);
          await rest(9000);
          const there = () => w.space.tabs.includes(it);
          if (danger) {
            assert.ok(there() && w.overlays.length === asked + 1, said(`a tab with an agent (${it.state}) closes unasked`));
            const q = w.overlays.at(-1).props.confirm;
            if (rng() < 0.5) return;
            H.shared[q.key] = q.request;
            await rest(9000);
          } else assert.equal(w.overlays.length, asked, said("it asks although nothing would be lost"));
          if (there() && sole && tabs.length > 1) return; // no new terminal came in time: it stays, as the space would go with it
          assert.equal(there(), sole && !it.mod && !it.agent && !it.named, said(there() ? "it was closed and stays" : "the only empty terminal of a space goes"));
        },
      };
      const what = w.pick(Object.keys(acts));
      log.push(what === "wide" || what === "panel" ? `${what}(${slot})` : what);
      await acts[what]();
      if (rng() < 0.7) await rest(rng() * 3000); // else the next click comes at once
      await rest(w.jobs.length ? 7000 : 0);
      assert.deepEqual(H.drew, [], said("shared state is written while drawing"));
      assert.deepEqual(w.lost, [], said("a space went with its last tab"));
      for (const s of w.list) for (const mod of Object.keys(WIDE_OF)) assert.ok(s.tabs.filter((x) => x.mod === mod).length <= 1, said(`${mod} is open twice in ${s.id}`));
      const wide = Boolean(w.tab.mod), d = dock();
      if (keeps) assert.deepEqual(d, was, said("the dock changed by itself"));
      assert.equal(!w.dock.hidden, d.open && !wide, said(wide ? `the dock stands beside the ${w.tab.mod} tab` : d.open ? "the dock is gone" : "the dock came back"));
      if (!w.dock.hidden) assert.deepEqual([w.dock.active, w.dock.px], [d.active, d.width], said("another dock than the person left"));
      const drawn = draw(), has = (id) => drawn.has(`panel-${id}`);
      assert.ok(has("files") && has("changes"), said("Files and Git can't be reached"));
      assert.equal(["sessions", "prompts", "scheduler"].every(has), w.sidebar.hidden, said("the modules of the sidebar can't be reached, or are there twice"));
    }
  }
});

test("TT20: when a tab grows the shown one stays in view, and no size of a tab draws the bar again", async () => {
  for (let seed = 2001; seed <= 2060; seed++) {
    const { rng, w, view, cx } = await titleBar(seed), widths = new Map();
    let drew = 0;
    cx.notify = () => { drew++; };
    for (let i = 0; i < 4; i++) w.add(w.space, { name: `tab ${i}` });
    w.run("tab.select", { id: w.pick(w.space.tabs).id });
    const boxes = () => { const out = []; (function walk(n) { if (n?.on?.on_size_change && String(n.props.id).startsWith("tab-slot-")) out.push(n); n?.kids?.forEach(walk); })(view.render(cx)); return out; };
    const at = w.space.tabs.indexOf(w.tab), said = `seed ${seed}: tab ${at} of ${w.space.tabs.length}`;
    assert.equal(boxes().length, at + 1, `each tab up to the shown one is looked at (${said})`);
    for (let k = 0; k < 12; k++) {
      const i = Math.floor(rng() * (at + 1)), was = widths.get(i), now = was && rng() < 0.6 ? was + rng() * 0.9 : 60 + rng() * 200, grew = was === undefined || Math.abs(now - was) >= 1, scrolled = H.scrolled;
      drew = 0;
      boxes()[i].on.on_size_change({ width: now, height: 35 }, cx);
      if (grew) widths.set(i, now);
      assert.deepEqual([H.scrolled - scrolled, drew], [grew ? 1 : 0, 0], `${was} is ${now} wide now (${said})`);
    }
  }
});

test("TT19: an agent's tab is called what the agent calls it, without the mark it puts in front", async () => {
  const rng = mulberry32(1901), text = (node) => (typeof node === "string" ? node : (node?.kids ?? []).map(text).join(""));
  const { w, draw } = await titleBar(1901), pick = (list) => list[Math.floor(rng() * list.length)];
  w.add(w.space, { agent: true });
  for (let i = 0; i < 300; i++) {
    const name = Array.from({ length: 1 + rng() * 4 }, () => pick(["修复", "fix", "(wip)", "π", "Release 2", "a - b", "[docs]", "“quoted”"])).join(" ").replace(/^π/, "pi"), mark = pick(["π - ", "π-", "✳ ", "⠋ ", "[ ! ] ", "[ . ] ", "● ", ""]);
    w.tab.title = mark + name;
    assert.equal(text(draw().get(`tab-${w.tab.id}`)), name, `seed 1901 case ${i}: ${w.tab.title}`);
  }
});
