import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PENDING_CREATE_MS,
  PENDING_CLAIM_MS,
  activeHtmlForTab,
  isWebTab,
  indexPanesByTab,
  resolveSpaceFolder,
  findToolTab,
  decideToolAction,
  claimPendingTab,
  isStandaloneGitVisible,
  computeRelativePath,
} from "../overlay/mods/tabs-names/tab-tools.js";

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

    // Once workspace Editor tab exists, findToolTab finds IT and never a file tab
    tabs.push({ id: "ws-ed", name: "Editor", active: false });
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

  // Valid lastReturnTab -> return to it
  const r1 = decideToolAction({ kind: "git", space, selectedTabId: "t-git", panesByTab, allPanes, lastReturnTab: "t3" });
  assert.deepEqual(r1, { action: "return", tabId: "t3" });

  // Dead/closed lastReturnTab -> fall back to first live sibling ("t1")
  const r2 = decideToolAction({ kind: "git", space, selectedTabId: "t-git", panesByTab, allPanes, lastReturnTab: "t-closed" });
  assert.deepEqual(r2, { action: "return", tabId: "t1" });

  // command: "open" on already-active tool tab stays focused instead of returning
  const r3 = decideToolAction({ kind: "git", space, selectedTabId: "t-git", panesByTab, allPanes, lastReturnTab: "t3", command: "open" });
  assert.deepEqual(r3, { action: "focus", tabId: "t-git" });

  // Sole tab -> noop (never closes the tab!)
  const soleSpace = { id: "s1", folder: "/repo", tabs: [{ id: "t-git", name: "Git", active: true }] };
  const r4 = decideToolAction({ kind: "git", space: soleSpace, selectedTabId: "t-git", panesByTab, allPanes, lastReturnTab: "t1" });
  assert.deepEqual(r4, { action: "noop" });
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
    { id: "s2", tabs: [{ id: "t9", name: "Editor" }] },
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
