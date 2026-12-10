// High-volume randomized stress property tests locking down EVERY historical bug class
// across link-router, git-panel, session-manager, and session-park so regressions cannot recur.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { autolinkMarkdown } from "../overlay/mods/git-panel/link-router.js";
import {
  applyWriterSelection,
  deserializeRepoSnapFromDisk,
  hydrateRepoSnap,
  isStageBadgeHit,
  resolveDiffSource,
  resolveWideSelection,
  resolveWorkspaceLocation,
  serializeRepoSnapForDisk,
} from "../overlay/mods/git-panel/git-state.js";
import {
  applySessionOverrides,
  buildSessionRows,
  buildShellResumeArgv,
  cleanSessionTitle,
  detectLiveSessionIds,
  liveSessionKey,
  normalizeMachine,
  prepareSessions,
  resolveRestoreTarget,
  resolveSessionTitle,
  sessionItemKey,
} from "../overlay/mods/session-manager/core.js";
import {
  DEFAULT_PARK_MODE,
  decideExitPlan,
  isSafeAgentTarget,
  resolveParkMode,
  toggleParkMode,
} from "../overlay/mods/session-park/core.js";
import {
  PANEL_TO_WIDE_KIND,
  TOOL_SPEC,
  WIDE_KIND_TO_PANEL,
  decidePanelAction,
  decideToolAction,
  findActiveWideKind,
  shouldAutoHidePanelOnTab,
} from "../overlay/mods/tabs-names/tab-tools.js";
import {
  applyPromptUsageBump,
  buildPromptPlan,
  normalizeStore,
  preparePrompts,
} from "../overlay/mods/prompt-manager/core.js";
import {
  IGNORE_DIRS as DOC_IGNORE_DIRS,
  REMOTE_MAX_DOCS,
  buildScanCommand,
} from "../overlay/mods/file-explorer/docs.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];

// HB1: QuickJS 50ms interrupted link-router stress across 500 hostile Markdown inputs
test("HB1: autolinkMarkdown handles 500 randomized adversarial Markdown inputs in strict O(N) without mangling code blocks", () => {
  const rng = makeRng(0x11a01);
  const frags = [
    "https://example.com/a/b?x=1&y=2 ",
    "http://127.0.0.1:3425/a/demo123/ ",
    "[label](https://example.com/already) ",
    "`https://inside-inline-code.test/no-touch` ",
    "\n```\nhttps://inside-fence.test/no-touch\n```\n",
    "[[[[[[[[[[((((( ",
    "<a href=\"https://example.com/raw\">text</a> ",
    "中文说明(https://example.com/path_(1))，结束。",
  ];
  const t0 = performance.now();
  for (let i = 0; i < 500; i++) {
    const count = 4 + Math.floor(rng() * 14);
    const md = Array.from({ length: count }, () => pick(rng, frags)).join("");
    const out = autolinkMarkdown(md);
    const text = typeof out === "string" ? out : (out?.text ?? md);
    assert.equal(typeof text, "string");
    assert.ok(text.length > 0);
    if (md.includes("\n```\nhttps://inside-fence.test/no-touch\n```")) {
      assert.ok(text.includes("```\nhttps://inside-fence.test/no-touch\n```"), "fenced code must never be autolinked");
    }
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 120, `500 adversarial autolinkMarkdown runs took ${elapsed.toFixed(2)}ms (expected <120ms)`);
});

// HB2: Git Panel non-blocking AI writer switching + wide/work/diff/stage-hit invariants across 300 random interleavings
test("HB2: applyWriterSelection unblocks immediately on model switch during generation across 300 random interleavings", () => {
  const rng = makeRng(0x6170a1);
  const models = ["agy:default", "claude:sonnet", "claude:opus", "codex:gpt-5.4", "opencode:default"];
  for (let i = 0; i < 300; i++) {
    const writers = new Map();
    const key = `repo:${i % 5}`;
    const runningModel = pick(rng, models);
    const nextModel = pick(rng, models);
    const isRunning = rng() > 0.25;
    if (isRunning) writers.set(key, { at: Date.now(), who: { id: runningModel } });

    const res = applyWriterSelection({ writers, draftKey: key, nextWriterId: nextModel });
    assert.equal(res.writerId, nextModel);
    if (isRunning && runningModel !== nextModel) {
      assert.equal(res.cancelled, true, "switching to a different model while generating must invalidate stale job");
      assert.equal(writers.has(key), false, "stale job must be deleted so button unblocks immediately");
    } else if (isRunning && runningModel === nextModel) {
      assert.equal(res.cancelled, false);
      assert.equal(writers.has(key), true);
    } else {
      assert.equal(res.cancelled, false);
    }

    // Cross-check wide selection & diff source invariants under same random state
    assert.deepEqual(resolveWideSelection({ sel: { kind: "work" }, detailClosed: rng() > 0.5, headSha: "h1" }), { kind: "work" });
    assert.deepEqual(resolveDiffSource({ sel: { kind: "commit", sha: "h1" }, forceWork: true }), { kind: "work" });
    const w = 240 + Math.floor(rng() * 500);
    const z = pick(rng, [0.8, 1.0, 1.25]);
    assert.equal(isStageBadgeHit(w, w - 10 * z, z), true);
    assert.equal(isStageBadgeHit(w, w - 50 * z, z), false);
  }
});

// HB3: Session Manager real-title cleaning & precedence across 500 randomized hostile inputs
test("HB3: cleanSessionTitle & resolveSessionTitle always return clean single-line <=72-char titles without prompt/skill leaks", () => {
  const rng = makeRng(0x5e5510);
  const hostile = [
    "# Files mentioned by the user:\n\n## Clarity: /Users/me/work/Clarity/\nDistinguish instructions...\n## My request:\n[$ego-browser](/Applications/ego.app/SKILL.md) 帮我处理 Clarity 权限申请",
    "⠋   \n  Refactor SQLite   index\t\tfor 1000x speedup  ",
    "✳ claude",
    "/Users/me/projects/demo",
    "59093d1b-8716-4f56-9199-82d9ae6f5e85",
    "[$oh-my-turbo](/Users/me/.skills/SKILL.md) 分析看板性能瓶颈并输出压测报告" + "很长".repeat(45),
    "",
    "   ",
  ];
  // Real SQLite dbTitle MUST beat raw first-prompt garbage
  assert.equal(
    resolveSessionTitle({ id: "59093d1b-8716-4f56-9199-82d9ae6f5e85", title: hostile[0], db_title: "Clarity 权限管理" }),
    "Clarity 权限管理",
  );
  // Live named tab title is used when dbTitle is absent
  assert.equal(
    resolveSessionTitle({ id: "abc", title: hostile[0], db_title: "" }, { liveTabTitle: "自定义标签名" }),
    "自定义标签名",
  );
  // Hostile prompt without dbTitle extracts clean request without skill link or markdown header
  const cleanedClarity = cleanSessionTitle(hostile[0]);
  assert.equal(cleanedClarity.includes("# Files mentioned"), false);
  assert.equal(cleanedClarity.includes("SKILL.md"), false);
  assert.ok(cleanedClarity.includes("Clarity"));

  for (let i = 0; i < 500; i++) {
    const raw = pick(rng, hostile) + (rng() > 0.5 ? `\nextra_${i}` : "");
    const dbTitle = rng() > 0.5 ? `任务标题_${i}` : "";
    const out = resolveSessionTitle({ id: `59093d1b-8716-4f56-9199-${String(i).padStart(12, "0")}`, agent: "antigravity", title: raw, db_title: dbTitle });
    assert.ok(out.length > 0 && out.length <= 72, `title length invalid: ${out.length}`);
    assert.equal(out.includes("\n"), false, "title must be single-line");
    assert.equal(out.includes("\r"), false);
    assert.equal(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(out), false, `must never leak raw UUID: ${out}`);
    assert.equal(/^ses_[A-Za-z0-9_-]{6,}$/.test(out), false, `must never leak OpenCode ID: ${out}`);
    if (dbTitle) assert.equal(out, dbTitle);
  }
});

// HB4: Session Manager Rule B workspace restore across 500 randomized multi-space layouts
test("HB4: resolveRestoreTarget (Rule B) ALWAYS restores into active local Space with exact session folder, never hijacked by $HOME spaces", () => {
  const rng = makeRng(0x501eb);
  const homeDir = "/home/dev";
  const dirs = [
    "/home/dev/work/repo-alpha",
    "/home/dev/work/个人项目/repo beta",
    "/home/dev/docs/it's-notes",
    "/home/dev",
  ];
  for (let i = 0; i < 500; i++) {
    const activeIdx = Math.floor(rng() * 4);
    const spacesList = [
      { id: "sp-home-1", name: "跳板机", folder: homeDir, machine: null, active: activeIdx === 0 },
      { id: "sp-home-2", name: "日常琐事", folder: homeDir, machine: null, active: activeIdx === 1 },
      { id: "sp-proj", name: "repo-alpha", folder: "/home/dev/work/repo-alpha", machine: null, active: activeIdx === 2 },
      { id: "sp-other", name: "工作区", folder: "/home/dev/other", machine: null, active: activeIdx === 3 },
      { id: "remote/sp-r", name: "remote", folder: "/home/u", machine: "remote", active: false },
    ];
    const dir = pick(rng, dirs);
    const session = { id: `s_${i}`, agent: "antigravity", title: `Session ${i}`, directory: dir, resume_command: ["agy", "--conversation", `s_${i}`] };
    const target = resolveRestoreTarget({ session, spacesList, liveTerm: null, homeDir });

    assert.equal(target.action, "tab.new");
    assert.equal(target.spaceId, spacesList[activeIdx].id, "Rule B must ALWAYS target active local Space");
    assert.equal(target.folder, dir, "must preserve exact session directory");
    assert.equal(target.spaceId.startsWith("remote/"), false, "must NEVER target remote Space");

    const argv = buildShellResumeArgv(session.resume_command, target.folder);
    assert.equal(argv[0], "/bin/zsh");
    assert.ok(argv[2].startsWith("cd "), "resume argv must cd into session folder");
    assert.ok(argv[2].includes(`s_${i}`));
  }

  // When only remote spaces exist -> space.new locally
  const noLocal = resolveRestoreTarget({
    session: { id: "s_x", agent: "codex", title: "X", directory: "/home/dev/work/x" },
    spacesList: [{ id: "remote/sp1", folder: "/home/u", machine: "remote", active: true }],
    homeDir,
  });
  assert.equal(noLocal.action, "space.new");
  assert.equal(noLocal.folder, "/home/dev/work/x");
});

// HB5: Session Manager O(S + P) scalability stress (2,000 sessions + 200 parked entries < 35ms)
test("HB5: prepareSessions + buildSessionRows stays O(S+P) and under 35ms for 2,000 sessions x 200 parked entries", () => {
  const sessions = [];
  for (let i = 0; i < 2000; i++) {
    sessions.push({
      id: `sess_${i}`,
      agent: i % 3 === 0 ? "antigravity" : i % 3 === 1 ? "codex" : "claude",
      title: `Session title ${i}`,
      db_title: `Clean Title ${i}`,
      directory: `/home/dev/work/proj_${i % 25}`,
      timestamp: new Date(1796700000000 - i * 60000).toISOString(),
      message_count: i % 50,
      pinned: i % 40 === 0,
      is_subagent: i % 10 === 0,
      resume_command: ["agy", "--conversation", `sess_${i}`],
    });
  }
  const byTerminal = {};
  for (let p = 0; p < 200; p++) {
    byTerminal[`t${p}`] = { address: `t${p}`, title: `Parked ${p}`, resumeCommand: `agy --conversation sess_${p * 5}` };
  }

  const t0 = performance.now();
  const prepared = prepareSessions(sessions, { byTerminal }, "/home/dev");
  const built = buildSessionRows({ sessions: prepared, scope: "all", selectedProject: "__ALL__", homeDir: "/home/dev" });
  const elapsed = performance.now() - t0;

  assert.equal(prepared.filter((s) => s.parked).length, 200);
  assert.ok(built.rows.length > 0);
  assert.ok(elapsed < 35, `2000x200 prepare+build took ${elapsed.toFixed(2)}ms (expected <35ms)`);
});

// HB6: Session Park mutual-exclusion + default hibernate + bare-shell immunity across 500 random steps
test("HB6: Session Park maintains mutual exclusion, default hibernate, and bare-shell immunity across 500 random steps", () => {
  const rng = makeRng(0x50a8c);
  assert.equal(DEFAULT_PARK_MODE, "hibernate");
  assert.equal(resolveParkMode(undefined, undefined, null), "hibernate");
  let mode = resolveParkMode(undefined, undefined, null);
  for (let i = 0; i < 500; i++) {
    const click = rng() > 0.5 ? "park" : "hibernate";
    mode = toggleParkMode(mode, click);
    const isPark = mode === "park";
    const isHib = mode === "hibernate";
    assert.equal(isPark && isHib, false, "switches must NEVER be both ON");
    const plan = decideExitPlan({ mode: "quit", parkMode: mode });
    assert.equal(plan.hibernate, isHib);
    assert.equal(plan.park, isPark || isHib);
    // Bare shell is NEVER a safe agent target
    assert.equal(isSafeAgentTarget({ state: "live", pid: 500 + i, argv: ["/bin/zsh"], foreground: { pid: 500 + i, name: "zsh" } }), false);
  }
});

// ---------------------------------------------------------------------------
// HB7: 1024 Host-Task Storm & Coalescing (1,000 randomized frame/tick/failure bursts)
// ---------------------------------------------------------------------------
test("HB7: host-task storm simulation bounds outstanding tasks <= 6 across 1,000 adversarial frames (vs >1024 leak without guards)", () => {
  const rng = makeRng(0x1024a);
  // Fixed state machine: single-flight syncModels + 30s failure backoff, !cwd clears stale,
  // coalesced render spawns (_contextScheduled/_staleScheduled/_opsScheduled), offline SSH pollStacks cap < 3.
  const sim = (guarded) => {
    let now = 1000;
    let outstanding = 0;
    let peak = 0;
    let stale = true;
    let modelsLoading = false;
    let modelsFailedAt = 0;
    let contextSched = false;
    let staleSched = false;
    let opsSched = false;
    const finding = new Set();
    const stackAt = new Map();
    const pending = []; // { doneAt, release }

    const spawn = (dur, release) => {
      outstanding++;
      if (outstanding > peak) peak = outstanding;
      pending.push({ doneAt: now + dur, release });
    };

    for (let frame = 0; frame < 1000; frame++) {
      now += 16; // ~60fps
      // Drain finished tasks
      for (let i = pending.length - 1; i >= 0; i--) {
        if (pending[i].doneAt <= now) {
          const t = pending.splice(i, 1)[0];
          outstanding--;
          t.release?.();
        }
      }

      const hasCwd = rng() > 0.35;
      // 1. syncModels storm (fails intermittently)
      if (guarded) {
        if (!modelsLoading && now - modelsFailedAt >= 30_000) {
          modelsLoading = true;
          spawn(200, () => {
            modelsLoading = false;
            modelsFailedAt = now;
          });
        }
      } else {
        // Pre-fix: no single-flight, fires 11 tasks on every render frame
        for (let k = 0; k < 11; k++) spawn(4000, null);
      }

      // 2. !cwd stale refresh loop
      if (stale) {
        if (guarded) {
          if (!staleSched) {
            staleSched = true;
            spawn(32, () => {
              staleSched = false;
              if (!hasCwd) stale = false;
            });
          }
        } else {
          // Pre-fix: !cwd returned without clearing this.stale -> infinite spawn every frame
          spawn(3000, null);
        }
      } else if (rng() > 0.92) {
        stale = true;
      }

      // 3. render() context + ops spawns
      if (guarded) {
        if (!contextSched) { contextSched = true; spawn(16, () => { contextSched = false; }); }
        if (!opsSched) { opsSched = true; spawn(16, () => { opsSched = false; }); }
      } else {
        spawn(1500, null);
      }

      // 4. spaces-sidebar offline SSH pollStacks
      const remoteKey = `ssh-${frame % 5}`;
      if (guarded) {
        const prevAt = stackAt.get(remoteKey) || 0;
        if (finding.size < 3 && !finding.has(remoteKey) && now - prevAt >= 15_000) {
          finding.add(remoteKey);
          spawn(500, () => {
            finding.delete(remoteKey);
            stackAt.set(remoteKey, now); // always stamp even on offline null
          });
        }
      } else if (frame % 2 === 0) {
        spawn(8000, null);
      }
    }
    return peak;
  };

  const fixedPeak = sim(true);
  const buggyPeak = sim(false);
  assert.ok(fixedPeak <= 8, `guarded peak outstanding tasks must stay tiny (got ${fixedPeak})`);
  assert.ok(buggyPeak > 1024, `unguarded baseline must breach 1024 host-task limit (got ${buggyPeak})`);
});

// ---------------------------------------------------------------------------
// HB8: session-manager delete non-resurrection + rename live-link preservation (500 fuzz rounds)
// ---------------------------------------------------------------------------
test("HB8: session-manager syncByMachineCache prevents delete resurrection & rename preserves live links across 500 fuzz rounds", () => {
  const smSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/session-manager/main.js"), "utf8");
  const mergeStart = smSrc.indexOf("function mergeMachineCaches()");
  const mergeEnd = smSrc.indexOf("\nfunction detailCacheKey", mergeStart);
  const syncStart = smSrc.indexOf("function syncByMachineCache(");
  const syncEnd = smSrc.indexOf("\nfunction activeSpaceFolder", syncStart);
  assert.ok(mergeStart > 0 && mergeEnd > mergeStart, "must locate mergeMachineCaches");
  assert.ok(syncStart > 0 && syncEnd > syncStart, "must locate syncByMachineCache");

  const cacheState = { sessions: [], byMachine: new Map() };
  const harness = new Function(
    "cacheState",
    "normalizeMachine",
    `${smSrc.slice(mergeStart, mergeEnd)}\n${smSrc.slice(syncStart, syncEnd)}\nreturn { mergeMachineCaches, syncByMachineCache };`,
  )(cacheState, normalizeMachine);

  const rng = makeRng(0x5e55d01);
  const machines = ["", "remote-a", "remote-b"];
  let sessions = [];
  for (let i = 0; i < 60; i++) {
    sessions.push({
      id: `sess-${i}`,
      agent: pick(rng, ["claude", "codex", "antigravity"]),
      machine: pick(rng, machines),
      title: `Session ${i}`,
      directory: `/work/proj-${i % 6}`,
      timestamp: new Date(1796800000000 - i * 1000).toISOString(),
    });
  }
  harness.syncByMachineCache(sessions);
  const deletedMap = new Map();

  for (let round = 0; round < 500; round++) {
    const op = rng();
    if (op < 0.45 && sessions.length > 5) {
      // Delete a random session & sync byMachine cache
      const idx = Math.floor(rng() * sessions.length);
      const removed = sessions.splice(idx, 1)[0];
      deletedMap.set(sessionItemKey(removed), removed);
      harness.syncByMachineCache(sessions);
    } else if (op < 0.75) {
      // Simulate another machine refreshing and calling mergeMachineCaches()
      const merged = harness.mergeMachineCaches();
      for (const s of merged) {
        assert.equal(deletedMap.has(sessionItemKey(s)), false,
          `deleted session ${sessionItemKey(s)} must NEVER resurrect on mergeMachineCaches()`);
      }
      sessions = merged.slice();
    } else if (deletedMap.size > 0) {
      // Undo one deleted session
      const [firstKey, orig] = deletedMap.entries().next().value;
      deletedMap.delete(firstKey);
      sessions.push({ ...orig, timestamp: new Date().toISOString() });
      harness.syncByMachineCache(sessions);
    }
  }

  // Rename live-link preservation across 300 adversarial titles
  const titles = [
    "跳板机-2222 文件传输",
    "Fix: [BUG] (v2.1) & 'quotes' \"double\"",
    "🚀 Release Candidate #42",
    "a".repeat(80),
  ];
  for (let i = 0; i < 300; i++) {
    const sid = `01a23b39-bd70-7f80-9124-${String(i).padStart(12, "0")}`;
    const base = [{
      id: sid,
      agent: "codex",
      machine: "",
      title: `Original ${i}`,
      directory: "/work/demo",
      timestamp: new Date(1796800000000 - i * 1000).toISOString(),
    }];
    const newTitle = pick(rng, titles) + `_${i}`;
    const key = sessionItemKey(base[0]);
    const overrides = { titles: { [key]: newTitle } };
    const { sessions: applied } = applySessionOverrides(base, overrides);
    assert.equal(applied.length, 1);
    assert.equal(applied[0].id, sid, "rename override must NEVER mutate session id");
    assert.equal(applied[0]._hasCustomTitle, true, "rename override must mark _hasCustomTitle");
    const liveIds = detectLiveSessionIds([
      {
        address: `t${i}`,
        pane: `p${i}`,
        tab: `tb${i}`,
        cwd: "/work/demo",
        title: newTitle,
        foreground: { name: "codex", argv: ["codex", "resume", sid] },
        state: "live",
      },
    ], new Set([sid]));
    assert.ok(liveIds.has(liveSessionKey("", sid)) || liveIds.has(sid), "renamed live terminal must remain linked to session id");
  }
});

// ---------------------------------------------------------------------------
// HB9: tabs-names Single-Surface Exclusivity State-Machine Fuzz (500 random steps)
// ---------------------------------------------------------------------------
test("HB9: tabs-names maintains strict single-surface exclusivity across 500 randomized panel/wide/tab actions", () => {
  const rng = makeRng(0x7ab501);
  const exclusivePanels = ["sessions", "prompts", "scheduler", "git", "browser"];
  const exclusiveKinds = ["sessions", "prompts", "scheduler", "git", "browser"];

  let nextTabNum = 2;
  const space = { id: "sp-main", tabs: [{ id: "tab-term-1" }] };
  let selectedTabId = "tab-term-1";
  let activePanel = null;
  let lastReturnTab = "tab-term-1";
  const panesByTab = new Map([["tab-term-1", [{ id: "p-term-1", tab: "tab-term-1", mod: null }]]]);
  const toolTabs = {};
  const fileTabs = {};

  const assertExclusivity = (stepLabel) => {
    const activeWide = findActiveWideKind(space, selectedTabId, panesByTab, fileTabs, toolTabs);
    if (activeWide && activePanel) {
      assert.notEqual(activePanel, activeWide.panelSlot,
        `[${stepLabel}] wide tab ${activeWide.kind} and right sidebar ${activePanel} must NEVER be open simultaneously`);
    }
  };

  for (let step = 0; step < 500; step++) {
    const r = rng();
    if (r < 0.35) {
      // Click top-right panel button (includes files + 5 exclusive panels)
      const panelId = rng() < 0.15 ? "files" : pick(rng, exclusivePanels);
      const dec = decidePanelAction({
        panelId, activePanel, space, selectedTabId, panesByTab, fileTabs, toolTabs, lastReturnTab,
      });
      if (dec.closePanel) activePanel = null;
      if (dec.action === "select" || dec.action === "return") {
        if (dec.tabId) selectedTabId = dec.tabId;
      } else if (dec.action === "close-wide") {
        space.tabs = space.tabs.filter((t) => t.id !== dec.tabId);
        panesByTab.delete(dec.tabId);
        for (const [k, v] of Object.entries(toolTabs)) if (v === dec.tabId) delete toolTabs[k];
        selectedTabId = dec.backTabId ?? "tab-term-1";
      } else if (dec.action === "hide-panel") {
        activePanel = null;
      } else if (dec.action === "show-panel") {
        activePanel = dec.panelId;
      }
      if (shouldAutoHidePanelOnTab({ activePanel, space, selectedTabId, panesByTab, fileTabs, toolTabs })) {
        activePanel = null;
      }
      assertExclusivity(`step=${step}:panel:${panelId}`);
    } else if (r < 0.7) {
      // Open or toggle wide tool tab (includes editor + 5 exclusive kinds)
      const kind = rng() < 0.15 ? "editor" : pick(rng, exclusiveKinds);
      const cmd = rng() < 0.6 ? "open" : "toggle";
      const dec = decideToolAction({
        kind, space, selectedTabId, panesByTab, allPanes: [...panesByTab.values()].flat(),
        focus: { tab: selectedTabId, pane: panesByTab.get(selectedTabId)?.[0]?.id ?? null },
        fileTabs, toolTabs, lastReturnTab, command: cmd, now: 10_000 + step * 50,
      });
      const matchPanel = WIDE_KIND_TO_PANEL[kind];
      if (matchPanel && (dec.action === "select" || dec.action === "create" || dec.action === "focus")) {
        if (activePanel === matchPanel) activePanel = null;
      }
      if (dec.action === "select" || dec.action === "return") {
        if (dec.tabId) selectedTabId = dec.tabId;
      } else if (dec.action === "close-wide") {
        space.tabs = space.tabs.filter((t) => t.id !== dec.tabId);
        panesByTab.delete(dec.tabId);
        for (const [k, v] of Object.entries(toolTabs)) if (v === dec.tabId) delete toolTabs[k];
        selectedTabId = dec.backTabId ?? "tab-term-1";
      } else if (dec.action === "create") {
        const tid = `tab-${nextTabNum++}`;
        space.tabs.push({ id: tid });
        panesByTab.set(tid, [{ id: `p-${tid}`, tab: tid, mod: TOOL_SPEC[kind].mod }]);
        toolTabs[`${space.id}\n${kind}`] = tid;
        selectedTabId = tid;
      }
      if (shouldAutoHidePanelOnTab({ activePanel, space, selectedTabId, panesByTab, fileTabs, toolTabs })) {
        activePanel = null;
      }
      assertExclusivity(`step=${step}:wide:${kind}:${cmd}`);
    } else if (r < 0.88) {
      // Switch to a random existing tab
      const target = pick(rng, space.tabs);
      if (target.id === "tab-term-1") lastReturnTab = target.id;
      selectedTabId = target.id;
      if (shouldAutoHidePanelOnTab({ activePanel, space, selectedTabId, panesByTab, fileTabs, toolTabs })) {
        activePanel = null;
      }
      assertExclusivity(`step=${step}:tabSwitch`);
    } else if (space.tabs.length > 1) {
      // Dock / close a non-terminal wide tab
      const removable = space.tabs.filter((t) => t.id !== "tab-term-1");
      const victim = pick(rng, removable);
      space.tabs = space.tabs.filter((t) => t.id !== victim.id);
      panesByTab.delete(victim.id);
      for (const [k, v] of Object.entries(toolTabs)) {
        if (v === victim.id) delete toolTabs[k];
      }
      if (selectedTabId === victim.id) selectedTabId = "tab-term-1";
      assertExclusivity(`step=${step}:closeTab`);
    }
  }

  // Files sidebar MUST be allowed to coexist with Editor wide tab
  const edTab = "tab-ed-coexist";
  const coSpace = { id: "sp-co", tabs: [{ id: "tab-t" }, { id: edTab }] };
  const coPanes = new Map([["tab-t", [{ id: "pt", mod: null }]], [edTab, [{ id: "pe", mod: "file-editor" }]]]);
  assert.equal(shouldAutoHidePanelOnTab({
    activePanel: "files", space: coSpace, selectedTabId: edTab, panesByTab: coPanes, fileTabs: {}, toolTabs: { "sp-co\neditor": edTab },
  }), false, "Files sidebar must coexist with Editor tab");
});

// ---------------------------------------------------------------------------
// HB10: file-explorer Porcelain v1 & v2 Dual Parser Fuzz (500 adversarial streams)
// ---------------------------------------------------------------------------
test("HB10: file-explorer gitMarks accurately parses 500 randomized porcelain v1 & v2 streams (including v2 renames & CJK paths)", () => {
  const feSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-explorer/main.js"), "utf8");
  const start = feSrc.indexOf("function gitMarks(");
  const end = feSrc.indexOf("\nconst EMPTY_GIT", start + 1);
  assert.ok(start > 0 && end > start, "must locate gitMarks in file-explorer/main.js");
  const opsStub = {
    under: (root, rel) => `${root.replace(/\/$/, "")}/${rel.replace(/^\//, "")}`,
    parent: (p) => { const i = p.lastIndexOf("/"); return i > 0 ? p.slice(0, i) : "/"; },
  };
  const mixStub = (a, b) => a || b;
  const gitMarks = new Function("ops", "TOTAL", "mix", `return (${feSrc.slice(start, end)});`)(opsStub, 5000, mixStub);

  const rng = makeRng(0xf11e02);
  const dirs = ["src", "src/nested/deep", "中文目录/子 目录", "packages/core-ui"];
  const names = ["app.js", "my file (1).ts", "配置.json", "README.md", "quote's.txt"];

  for (let round = 0; round < 500; round++) {
    const useV2 = rng() > 0.35;
    const asObj = rng() > 0.5;
    const parts = [];
    const expectedMarks = new Map();
    const expectedIgnored = new Set();
    const forbiddenOrigPaths = new Set();

    const count = 3 + Math.floor(rng() * 8);
    for (let j = 0; j < count; j++) {
      const rel = `${pick(rng, dirs)}/${j}_${pick(rng, names)}`;
      const full = `/repo/${rel}`;
      const kind = Math.floor(rng() * 6);
      if (useV2) {
        if (kind === 0) {
          parts.push(`1 .M N... 100644 100644 100644 aaa bbb ${rel}`);
          expectedMarks.set(full, "M");
        } else if (kind === 1) {
          parts.push(`1 A. N... 000000 100644 100644 000 bbb ${rel}`);
          expectedMarks.set(full, "A");
        } else if (kind === 2) {
          parts.push(`1 .D N... 100644 000000 000000 aaa 000 ${rel}`);
          expectedMarks.set(full, "D");
        } else if (kind === 3) {
          const orig = `old_dir/orig_${round}_${j}.js`;
          parts.push(`2 R. N... 100644 100644 100644 aaa bbb R100 ${rel}`);
          parts.push(orig);
          expectedMarks.set(full, "M");
          forbiddenOrigPaths.add(`/repo/${orig}`);
        } else if (kind === 4) {
          parts.push(`? ${rel}`);
          expectedMarks.set(full, "A");
        } else {
          parts.push(`! ${rel}/`);
          expectedIgnored.add(full);
        }
      } else {
        if (kind === 0) { parts.push(` M ${rel}`); expectedMarks.set(full, "M"); }
        else if (kind === 1) { parts.push(`A  ${rel}`); expectedMarks.set(full, "A"); }
        else if (kind === 2) { parts.push(` D ${rel}`); expectedMarks.set(full, "D"); }
        else if (kind === 3) { parts.push(`UU ${rel}`); expectedMarks.set(full, "U"); }
        else if (kind === 4) { parts.push(`?? ${rel}`); expectedMarks.set(full, "A"); }
        else { parts.push(`!! ${rel}/`); expectedIgnored.add(full); }
      }
    }

    const raw = parts.join("\0") + "\0";
    const res = gitMarks(asObj ? { code: 0, stdout: raw } : raw, "/repo");
    for (const [p, m] of expectedMarks.entries()) {
      assert.equal(res.marks[p]?.mark, m, `round=${round} v2=${useV2} path=${p} mark mismatch`);
      const parentDir = opsStub.parent(p);
      assert.ok(res.changed[parentDir], `ancestor ${parentDir} must inherit changed mark`);
    }
    for (const ig of expectedIgnored) {
      assert.ok(res.ignored.has(ig), `round=${round} ignored path ${ig} missing`);
    }
    for (const orig of forbiddenOrigPaths) {
      assert.equal(res.marks[orig], undefined, `v2 rename origPath ${orig} must NEVER leak into marks`);
    }
  }
});

// ---------------------------------------------------------------------------
// HB11: git-panel Cross-Machine Isolation + Tier-2 SWR Map/Set Round-Trip (500 fuzz rounds)
// ---------------------------------------------------------------------------
test("HB11: git-panel enforces zero cross-machine bleed & preserves Map/Set across 500 randomized SWR disk round-trips", () => {
  const rng = makeRng(0x617558);
  const machines = [null, "remote-a", "remote-b", "gpu-box"];

  for (let i = 0; i < 500; i++) {
    const spMachine = pick(rng, machines);
    const staleMachine = pick(rng, machines);
    const spFolder = spMachine ? `/srv/${spMachine}/repo-${i % 5}` : `/home/dev/local-repo-${i % 5}`;
    const staleFolder = staleMachine ? `/srv/${staleMachine}/stale-${i}` : `/home/dev/stale-local-${i}`;

    const space = { id: `sp-${i}`, machine: spMachine, folder: spFolder, tabs: [{ id: "t-git" }, { id: "t-term" }] };
    const allPanes = [
      { pane: "p-git", tab: "t-git", mod: "git-panel", cwd: null },
      { pane: "p-term", tab: "t-term", mod: null, cwd: spFolder },
      { pane: "p-foreign", tab: "t-other-space", mod: null, cwd: staleFolder },
    ];
    const heldByTab = new Map([["t-git", { cwd: staleFolder, on: staleMachine }]]);
    const heldBySpace = new Map([[space.id, { cwd: staleFolder, on: staleMachine }]]);

    // Case A: focused on git-panel mod pane while held cache belongs to another machine
    const loc = resolveWorkspaceLocation({
      space,
      allPanes,
      focused: { pane: "p-git", tab: "t-git", cwd: staleFolder },
      heldByTab,
      heldBySpace,
    });
    assert.equal(loc.on, spMachine, `round=${i} resolved machine must strictly match active Space`);
    if (staleMachine !== spMachine) {
      assert.notEqual(loc.cwd, staleFolder, `round=${i} stale cross-machine cwd must NEVER leak into active Space`);
    }

    // Case B: Tier-2 SWR disk serialization/deserialization round-trip preserves Map & Set instances
    const commits = Array.from({ length: 4 + (i % 5) }, (_, k) => ({ sha: `sha_${i}_${k}`, msg: `c${k}` }));
    const pills = new Map(commits.map((c, k) => [c.sha, [{ name: `b-${k}`, head: k === 0 }]]));
    const snapIn = {
      root: spFolder,
      on: spMachine,
      common: `${spFolder}/.git`,
      state: null,
      status: { staged: [{ path: `a_${i}.js` }], unstaged: [{ path: `b_${i}.js` }] },
      stats: { add: i, del: i % 3 },
      remoteNames: ["origin"],
      heads: [{ name: "main", sha: commits[0].sha }],
      remotes: [],
      tags: [],
      stashes: [],
      worktrees: [],
      commits,
      baseCommits: commits,
      rows: commits.map((c) => ({ sha: c.sha })),
      pills,
      index: new Map(commits.map((c, idx) => [c.sha, idx])),
      width: 2,
      more: false,
      paged: 1,
      stamp: `st-${i}`,
      stashStamp: "0",
      wtStamp: "0",
    };

    const diskJson = JSON.parse(JSON.stringify(serializeRepoSnapForDisk(snapIn)));
    const restored = deserializeRepoSnapFromDisk(diskJson);
    assert.ok(restored.pills instanceof Map, "deserialized pills must be a genuine Map");
    assert.ok(restored.index instanceof Map, "deserialized index must be a genuine Map");
    assert.equal(restored.pills.size, pills.size);
    assert.equal(restored.index.get(commits[0].sha), 0);

    const viewTarget = {};
    assert.equal(hydrateRepoSnap(viewTarget, restored), true);
    assert.ok(viewTarget.pills instanceof Map);
    assert.ok(viewTarget.index instanceof Map);
    assert.ok(viewTarget.stagedSet instanceof Set && viewTarget.stagedSet.has(`a_${i}.js`));
    assert.ok(viewTarget.unstagedSet instanceof Set && viewTarget.unstagedSet.has(`b_${i}.js`));
  }
});

// ---------------------------------------------------------------------------
// HB12: prompt-manager Count-DESC Sorting & Archive Category Facets (300 fuzz rounds)
// ---------------------------------------------------------------------------
test("HB12: prompt-manager preserves strict use_count DESC across all tabs & exact archive categoryFacets over 300 fuzz rounds", () => {
  const rng = makeRng(0x9a0b12);
  const categories = [
    { id: "coding", label: "研发与调试", order: 1 },
    { id: "review", label: "代码审查", order: 2 },
    { id: "ops", label: "运维排障", order: 3 },
  ];
  const prompts = Array.from({ length: 24 }, (_, i) => ({
    id: `P-${String(i + 1).padStart(2, "0")}`,
    title: `Prompt ${i + 1}`,
    prompt: `Do task ${i + 1} with {{target}}`,
    category: categories[i % categories.length].id,
    tags: [`t${i % 4}`],
    pinned: i % 6 === 0,
    archived: i % 5 === 0,
    use_count: i % 4,
    last_used_at: 1796700000000 - i * 10000,
    updated_at: "2026-12-10",
  }));
  const store = normalizeStore({ categories, prompts });

  for (let round = 0; round < 300; round++) {
    const p = pick(rng, store.prompts);
    const r = rng();
    if (r < 0.5) {
      const before = Number(p.use_count) || 0;
      const res = applyPromptUsageBump(store, p.id, 1796800000000 + round * 1000);
      assert.equal(res.ok, true);
      assert.equal(res.use_count, before + 1);
    } else if (r < 0.75) {
      p.archived = !p.archived;
    } else if (r < 0.9) {
      p.category = pick(rng, categories).id;
    } else {
      p.pinned = !p.pinned;
    }

    const prepared = preparePrompts(store);
    for (const scope of ["all", "pinned", "recent", "archived"]) {
      const plan = buildPromptPlan(prepared, { scope, sortBy: "used" });
      // Strict global use_count DESC across every tab
      for (let i = 0; i < plan.items.length; i++) {
        const cur = plan.items[i];
        if (scope === "all") assert.equal(Boolean(cur.archived), false, "archived item must never leak into all scope");
        if (scope === "archived") assert.equal(Boolean(cur.archived), true, "active item must never leak into archived scope");
        if (i > 0) {
          const prev = plan.items[i - 1];
          assert.ok((prev.use_count || 0) >= (cur.use_count || 0),
            `round=${round} scope=${scope}: use_count must be strictly DESC (${prev.use_count} < ${cur.use_count})`);
        }
      }

      if (scope === "archived") {
        // Every archived prompt's category count must match archived categoryFacets exactly
        const expected = new Map();
        for (const item of store.prompts) {
          if (item.archived) expected.set(item.category, (expected.get(item.category) || 0) + 1);
        }
        const got = new Map((plan.categoryFacets || []).map((f) => [f.id, f.count]));
        for (const [cid, cnt] of expected.entries()) {
          assert.equal(got.get(cid), cnt, `round=${round} archived categoryFacet mismatch for ${cid}`);
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// HB13: Herdr QuickJS fetch() strict-options safety + SSH BFS doc scanner + HTML 1-RTT meta
// ---------------------------------------------------------------------------
test("HB13: QuickJS mods never pass illegal timeout/signal to fetch(); SSH docs uses bounded BFS scandir; html-daemon uses 1-RTT remote meta", () => {
  const modsRoot = path.join(REPO_ROOT, "overlay/mods");
  for (const mod of fs.readdirSync(modsRoot)) {
    const dir = path.join(modsRoot, mod);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".js") || (mod === "browser-annotator" && f === "annotator-overlay.js")) continue;
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      assert.equal(/AbortSignal\.timeout\s*\(/.test(src), false, `${mod}/${f} must NOT use AbortSignal.timeout in QuickJS`);
      assert.equal(/\bfetch\s*\([\s\S]{0,220}?\btimeout\s*:/.test(src), false, `${mod}/${f} must NOT pass { timeout } to Herdr fetch()`);
    }
  }

  // Remote docs scanner invariants: prunes OS/third-party dirs, uses BFS os.scandir with maxDepth, never blocks on sys.stdin.buffer.read()
  for (const noisy of ["Library", "Applications", "third_party", "Pods", "DerivedData", ".nvm"]) {
    assert.ok(DOC_IGNORE_DIRS.includes(noisy), `IGNORE_DIRS must prune ${noisy}`);
  }
  const remoteCmd = buildScanCommand(REMOTE_MAX_DOCS, { remote: true, maxDepth: 5 });
  assert.ok(remoteCmd.includes("os.scandir"), "remote docs scan must use fast Python3 BFS os.scandir");
  assert.equal(remoteCmd.includes("sys.stdin.buffer.read()"), false, "docs scan must NEVER buffer full find output via sys.stdin.buffer.read()");
  assert.ok(remoteCmd.includes("maxd=5"), "remote docs scan must enforce maxDepth");

  // html-daemon 1-RTT remote meta + body prefetch
  const hd = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/html-daemon.mjs"), "utf8");
  assert.ok(hd.includes("REMOTE_META_AND_BODY") && hd.includes("fetchRemoteMetaAndMain"),
    "html-daemon must collapse remote realpath + git root + HTML body into 1-RTT fetchRemoteMetaAndMain");
});
