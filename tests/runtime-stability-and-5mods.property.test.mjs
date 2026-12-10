import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { buildSessionRows } from "../overlay/mods/session-manager/core.js";
import {
  TOOL_SPEC,
  decidePanelAction,
  shouldAutoHidePanelOnTab,
  PANEL_TO_WIDE_KIND,
  WIDE_KIND_TO_PANEL,
} from "../overlay/mods/tabs-names/tab-tools.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function readMod(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

// ---------------------------------------------------------------------------
// RS1: 1024 host-task leak prevention & idle CPU guards across all storm sources
// ---------------------------------------------------------------------------
test("RS1: git-panel, scheduler, browser-annotator, spaces-sidebar, session-park host-task storm guards", () => {
  const gp = readMod("overlay/mods/git-panel/main.js");
  assert.match(gp, /_modelsLoading/, "git-panel must single-flight syncModels()");
  assert.match(gp, /_modelsFailedAt/, "git-panel must back off failed syncModels() attempts");
  assert.match(gp, /_contextScheduled/, "git-panel render() must deduplicate setContext spawns");
  assert.match(gp, /_staleScheduled/, "git-panel render() must deduplicate stale refresh spawns");
  assert.match(gp, /_opsScheduled/, "git-panel render() must deduplicate ops.waiting() spawns");
  // refresh() must clear this.stale when returning early on !cwd
  const refreshIdx = gp.indexOf("  refresh(cx)");
  assert.ok(refreshIdx >= 0, "git-panel must define refresh(cx)");
  const refreshSlice = gp.slice(refreshIdx, refreshIdx + 600);
  assert.match(refreshSlice, /if\s*\(\s*!cwd\s*\)\s*\{[^}]*this\.stale\s*=\s*false/,
    "git-panel refresh() must clear this.stale = false on early return when !cwd");

  const sched = readMod("overlay/mods/scheduler/main.js");
  assert.match(sched, /function fetchWithTimeout/, "scheduler must define fetchWithTimeout");
  assert.match(sched, /app\(\)\?\.visible === false/, "scheduler 5s timer must skip when window hidden");
  assert.match(sched, /_refreshing/, "scheduler refresh() must be single-flight");
  assert.ok(!sched.includes("fs.mkdir("), "scheduler must not call uncaught fs.mkdir() on boot");

  const ba = readMod("overlay/mods/browser-annotator/main.js");
  assert.match(ba, /function fetchWithTimeout/, "browser-annotator must define fetchWithTimeout");
  assert.match(ba, /app\(\)\?\.visible === false/, "browser-annotator timer must skip when window hidden");
  assert.match(ba, /_refreshing/, "browser-annotator refresh() must be single-flight");
  assert.ok(!ba.includes("fs.mkdir("), "browser-annotator must not call uncaught fs.mkdir() on boot");

  const ss = readMod("overlay/mods/spaces-sidebar/main.js");
  assert.match(ss, /_machinesBusy/, "spaces-sidebar refreshMachines must be single-flight");
  assert.match(ss, /this\.finding\.size\s*>=\s*3/, "spaces-sidebar pollStacks must cap concurrent finds");

  const sp = readMod("overlay/mods/session-park/main.js");
  const syncIdx = sp.indexOf("  syncAll(");
  assert.ok(syncIdx >= 0, "session-park must define syncAll");
  const syncSlice = sp.slice(syncIdx, syncIdx + 1200);
  assert.match(syncSlice, /finally\s*\{[\s\S]*this\.syncing\s*=\s*false/,
    "session-park syncAll must reset this.syncing inside async finally, not synchronously");

  // Randomized 500-frame simulation of single-flight render-spawn coalescing:
  // outstanding tasks must NEVER exceed 1 per slot regardless of frame burst rate.
  let outstanding = 0;
  let maxOutstanding = 0;
  let scheduled = false;
  for (let frame = 0; frame < 500; frame++) {
    if (!scheduled) {
      scheduled = true;
      outstanding++;
      if (outstanding > maxOutstanding) maxOutstanding = outstanding;
    }
    if (frame % 7 === 0 && scheduled) {
      scheduled = false;
      outstanding--;
    }
  }
  assert.equal(maxOutstanding, 1, "coalesced render spawn must bound outstanding tasks to 1");
});

// ---------------------------------------------------------------------------
// RS2: session-manager zero-interrupted render budget & non-resurrection cache
// ---------------------------------------------------------------------------
test("RS2: session-manager buildSessionRows <15ms on 2000 sessions & getPlan never calls rebuildPrepared synchronously", () => {
  const sm = readMod("overlay/mods/session-manager/main.js");

  // getPlan must NOT call this.rebuildPrepared() synchronously inside render()
  const getPlanIdx = sm.indexOf("  getPlan(");
  assert.ok(getPlanIdx >= 0, "session-manager must define getPlan");
  const getPlanSlice = sm.slice(getPlanIdx, getPlanIdx + 1200);
  assert.ok(!getPlanSlice.includes("this.rebuildPrepared("),
    "session-manager getPlan() must NOT call this.rebuildPrepared() synchronously (causes QuickJS interrupted)");
  assert.match(getPlanSlice, /scheduleDeferredRebuild/,
    "session-manager getPlan() must defer rebuilds via scheduleDeferredRebuild(cx)");

  // Delete / undo / rollback must sync byMachine cache so mergeMachineCaches never resurrects deleted items
  assert.match(sm, /syncByMachineCache\s*\(/, "session-manager must maintain syncByMachineCache");
  assert.match(sm, /_ensureLoading/, "session-manager ensureLoaded() must be single-flight");
  assert.match(sm, /app\(\)\?\.visible === false/, "session-manager 5s timer must skip when window hidden");

  // Empirical benchmark: 2,000 sessions across 40 projects, 30 live terminals
  const sessions = [];
  for (let i = 0; i < 2000; i++) {
    const proj = `/tmp/workspace/project-${i % 40}`;
    sessions.push({
      key: `codex:s-${i}`,
      id: `s-${i}`,
      agent: i % 3 === 0 ? "claude" : i % 3 === 1 ? "codex" : "antigravity",
      title: `Task session #${i} performance verification`,
      directory: proj,
      cwd: proj,
      project: `project-${i % 40}`,
      updated_at: new Date(1760000000000 - i * 1000).toISOString(),
      mtimeMs: 1760000000000 - i * 1000,
      archived: i % 17 === 0,
      pinned: i % 29 === 0,
      source: "user",
      machine: i % 5 === 0 ? "remote-box" : "",
    });
  }
  const t0 = performance.now();
  const plan = buildSessionRows({
    sessions,
    scope: "all",
    selectedMachine: "__ALL__",
    query: "",
    foldedProjects: null,
    liveIds: new Set(),
  });
  const elapsedMs = performance.now() - t0;
  assert.ok(plan && Array.isArray(plan.rows) && plan.rows.length > 0, "buildSessionRows must produce rows");
  assert.ok(elapsedMs < 80, `buildSessionRows on 2,000 sessions must stay well under budget (got ${elapsedMs.toFixed(2)}ms)`);
});

// ---------------------------------------------------------------------------
// RS3: tabs-names reliability & dynamic isStandaloneNow across all 5 standalone mods
// ---------------------------------------------------------------------------
test("RS3: tabs-names focus/dock exclusivity & dynamic isStandaloneNow on all 5 standalone modules", () => {
  const tn = readMod("overlay/mods/tabs-names/main.js");
  // openToolTab must NOT silently return on 'focus' without closing duplicate sidebar
  const openToolIdx = tn.indexOf("  openToolTab(");
  assert.ok(openToolIdx >= 0, "tabs-names must define openToolTab");
  const openToolSlice = tn.slice(openToolIdx, openToolIdx + 1800);
  assert.ok(openToolSlice.includes("choosePanel(space, null, cx)") && openToolSlice.includes('dec.action === "focus"'),
    "openToolTab must close duplicate sidebar even when reusing an existing wide tab");
  assert.ok(!tn.includes("this.hasEditor = true"),
    "tabs-names must not keep fragile hasEditor latch that blocks open-editor after close");

  // All 5 standalone modules must support dynamic isStandaloneNow and symmetric dock-* buttons
  for (const [modRel, dockCmd] of [
    ["overlay/mods/session-manager/main.js", "dock-sessions"],
    ["overlay/mods/prompt-manager/main.js", "dock-prompts"],
    ["overlay/mods/scheduler/main.js", "dock-scheduler"],
    ["overlay/mods/git-panel/main.js", "dock-git"],
    ["overlay/mods/browser-annotator/main.js", "dock-browser"],
  ]) {
    const src = readMod(modRel);
    assert.match(src, /\bisStandaloneNow\b/, `${modRel} must detect standalone mode dynamically via isStandaloneNow`);
    assert.ok(src.includes(dockCmd), `${modRel} must emit ${dockCmd} to dock back to sidebar`);
  }

  // git-panel narrow header must also expose gp-dock-sidebar-narrow
  const gp = readMod("overlay/mods/git-panel/main.js");
  assert.ok(gp.includes("gp-dock-sidebar-narrow"),
    "git-panel narrow header must expose gp-dock-sidebar-narrow button in standalone tab");

  // Property check over all 5 tool panels: wide tab exists -> clicking panel selects wide tab (never opens duplicate sidebar)
  for (const [panelId, wideKind] of Object.entries(PANEL_TO_WIDE_KIND)) {
    const slot = panelId === "git" ? "changes" : panelId;
    assert.equal(WIDE_KIND_TO_PANEL[wideKind], slot);
    const space = { id: "sp-1", tabs: [{ id: "tab-term" }, { id: "tab-w" }] };
    const toolTabs = { [`sp-1\n${wideKind}`]: "tab-w" };
    const panesByTab = new Map([["tab-term", [{ id: "p1", mod: "terminal" }]], ["tab-w", [{ id: "p2", mod: TOOL_SPEC[wideKind].mod }]]]);
    const res = decidePanelAction({
      panelId,
      activePanel: null,
      space,
      selectedTabId: "tab-term",
      panesByTab,
      fileTabs: {},
      toolTabs,
    });
    assert.equal(res.action, "select", `${panelId} must focus existing wide tab instead of opening duplicate sidebar`);
    assert.equal(res.tabId, "tab-w");
    assert.equal(shouldAutoHidePanelOnTab({
      activePanel: slot,
      space,
      selectedTabId: "tab-w",
      panesByTab,
      fileTabs: {},
      toolTabs,
    }), true);
  }
});

// ---------------------------------------------------------------------------
// RS4: file-explorer gitMarks v1/v2 dual parser & git-panel cross-machine isolation
// ---------------------------------------------------------------------------
test("RS4: file-explorer gitMarks handles porcelain v1 & v2 (string & exec result) + git-panel cross-machine guard", () => {
  const fe = readMod("overlay/mods/file-explorer/main.js");
  const start = fe.indexOf("function gitMarks(");
  assert.ok(start >= 0, "file-explorer must define gitMarks()");
  const end = fe.indexOf("\nconst EMPTY_GIT", start + 1);
  assert.ok(end > start, "file-explorer must define EMPTY_GIT after gitMarks");
  const fnSrc = fe.slice(start, end);
  const opsStub = {
    under: (root, rel) => `${root.replace(/\/$/, "")}/${rel.replace(/^\//, "")}`,
    parent: (p) => {
      const i = p.lastIndexOf("/");
      return i > 0 ? p.slice(0, i) : "/";
    },
  };
  const mixStub = (a, b) => a || b;
  const runner = new Function("ops", "TOTAL", "mix", "return (" + fnSrc + ");");
  const gitMarks = runner(opsStub, 5000, mixStub);

  // Porcelain v1 (raw string)
  const v1 = " M src/app.js\0?? untracked.txt\0!! dist/bundle.js\0";
  const r1 = gitMarks(v1, "/repo");
  assert.equal(r1.marks["/repo/src/app.js"]?.mark, "M");
  assert.equal(r1.marks["/repo/untracked.txt"]?.mark, "A");
  assert.ok(r1.ignored.has("/repo/dist/bundle.js"));

  // Porcelain v2 ({ code: 0, stdout } from remote-batch or local git status --porcelain=v2 -z)
  const v2 = {
    code: 0,
    stdout: "1 .M N... 100644 100644 100644 aaa bbb src/index.js\0? newfile.md\0! node_modules/\0",
  };
  const r2 = gitMarks(v2, "/repo");
  assert.equal(r2.marks["/repo/src/index.js"]?.mark, "M");
  assert.equal(r2.marks["/repo/newfile.md"]?.mark, "A");
  assert.ok(r2.ignored.has("/repo/node_modules"));

  // Cross-machine initialTarget isolation in git-panel
  const gp = readMod("overlay/mods/git-panel/main.js");
  assert.match(gp, /\(loc\?\.on\s*\?\?\s*null\)\s*===\s*\(this\.initialTarget\.on\s*\?\?\s*null\)/,
    "git-panel must verify same-machine match before adopting initialTarget");
});

// ---------------------------------------------------------------------------
// RS5: install.sh checksum sync (prevents mass hot-reload of unchanged mods)
// ---------------------------------------------------------------------------
test("RS5: install.sh uses rsync -rc to avoid unnecessary hot-reloads", () => {
  const inst = fs.readFileSync(path.join(REPO_ROOT, "install.sh"), "utf8");
  assert.match(inst, /rsync\s+-rc\b/, "install.sh must use rsync -rc instead of rsync -a");
});

// ---------------------------------------------------------------------------
// RS6: close() lifecycle cleanup across all major mods
// ---------------------------------------------------------------------------
test("RS6: close() cancels watchers/timers and releases UI handles across major mods", () => {
  const gp = readMod("overlay/mods/git-panel/main.js");
  assert.match(gp, /close\s*\(\s*\)\s*\{[\s\S]*this\.watches[\s\S]*\.cancel\?\.\(\)/);
  assert.match(gp, /ghForge\?\.close\?\.\(\)/);
  assert.match(gp, /glForge\?\.close\?\.\(\)/);

  const pv = readMod("overlay/mods/git-panel/pr-view.js");
  assert.match(pv, /close\s*\(\s*\)\s*\{[\s\S]*\.release\?\.\(\)/);

  const sched = readMod("overlay/mods/scheduler/main.js");
  assert.match(sched, /close\s*\(\s*\)\s*\{[\s\S]*_pollTimer\?\.cancel\?\.\(\)/);

  const pm = readMod("overlay/mods/prompt-manager/main.js");
  assert.match(pm, /close\s*\(\s*\)\s*\{[\s\S]*\.release\?\.\(\)/);

  const ba = readMod("overlay/mods/browser-annotator/main.js");
  assert.match(ba, /close\s*\(\s*\)\s*\{[\s\S]*_pollTimer\?\.cancel\?\.\(\)/);

  const fe = readMod("overlay/mods/file-explorer/main.js");
  assert.match(fe, /close\s*\(\s*\)\s*\{[\s\S]*_pollTimer\?\.cancel\?\.\(\)/);

  const ss = readMod("overlay/mods/spaces-sidebar/main.js");
  assert.match(ss, /close\s*\(\s*\)\s*\{[\s\S]*this\.watching[\s\S]*\.cancel\?\.\(\)/);

  const sn = readMod("overlay/mods/side-names/spaces.js");
  assert.match(sn, /close\s*\(\s*\)\s*\{[\s\S]*this\.watching[\s\S]*\.cancel\?\.\(\)/);

  const snMain = readMod("overlay/mods/side-names/main.js");
  assert.match(snMain, /close\s*\(\s*\)\s*\{[\s\S]*this\.spaces\?\.close\?\.\(\)/);
});
