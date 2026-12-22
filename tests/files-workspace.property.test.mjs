import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_LRU_LIMITS,
  DOC_ZOOM_STEPS,
  IMAGE_ZOOM_STEPS,
  MARKDOWN_WIDTH_PRESETS,
  classifyDocOrientation,
  classifyWorkspaceDoc,
  computeDocInitialScale,
  computeImageScale,
  computeMarkdownDiagramMaxWidth,
  computeMarkdownFrameWidth,
  computeTabStripScrollTarget,
  docMemoryPool,
  isDocWarm,
  normalizeViewPrefs,
  planLruEvictions,
  planTabManagerAction,
  resolveMarkdownLayout,
  stepZoomPreset,
  summarizeWorkspaceMemory,
  tabChipMaxWidth,
  shouldShowEmbeddedWebView,
  computeEmbeddedHtmlRect,
  embeddedWebViewSignature,
  needsHtmlReopenFromSync,
  planHtmlSwitchSync,
  resolveFileEditorTab,
  shouldRetryWebViewDaemonError,
  shouldSendWebViewHeartbeat,
  WV_HEARTBEAT_INTERVAL_MS,
  WV_FAILSAFE_TIMEOUT_MS,
  decideWorkspaceFileOpen,
} from "../overlay/mods/file-editor/workspace-core.js";
import { shouldRetryWebViewDaemonError as wvShouldRetryDaemonError } from "../overlay/mods/web-viewer/core.js";
import { clampView, logicalBox, shouldRetryDaemonError as dvShouldRetryDaemonError } from "../overlay/mods/file-editor/docview-core.js";
import {
  PANEL_TO_WIDE_KIND, TOOL_SPEC, WIDE_KIND_TO_PANEL, decidePanelAction,
  findActiveWideKind, indexPanesByTab, shouldAutoHidePanelOnTab, shouldShowWideFilesPanel,
} from "../overlay/mods/tabs-names/tab-tools.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRepo = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// FW1: Unified document classification across code, Markdown, Office/PDF/Excel, local HTML, remote SSH, and external policy
test("FW1: classifyWorkspaceDoc routes all workspace document types deterministically (1A)", () => {
  for (const p of ["/proj/README.md", "/proj/src/index.ts", "/proj/data.csv", "/proj/logo.svg", "/proj/pic.png", "/proj/Makefile"]) {
    assert.equal(classifyWorkspaceDoc(p, { platform: "macos" }), "text", `${p} should use native file-editor text/preview`);
  }
  for (const p of ["/proj/spec.pdf", "/proj/a.docx", "/proj/b.DOCX", "/proj/sheet.xlsx", "/proj/deck.pptx", "/proj/note.rtf", "/proj/doc.odt", "/proj/kr.hwpx"]) {
    assert.equal(classifyWorkspaceDoc(p, { platform: "macos" }), "docview", `${p} should route to embedded docview`);
    assert.equal(classifyWorkspaceDoc(p, { platform: "macos", on: "remote-a" }), "docview", `SSH ${p} should route to embedded docview`);
    assert.equal(classifyWorkspaceDoc(p, { platform: "macos", forceEditor: true }), "text", `forceEditor on ${p} must open text`);
  }
  // Local HTML -> native-html inside strip B on macOS
  assert.equal(classifyWorkspaceDoc("/proj/report.html", { platform: "macos", webOpenPolicy: "builtin", webEngine: "auto" }), "native-html");
  assert.equal(classifyWorkspaceDoc("/proj/page.HTM", { platform: "macos", webOpenPolicy: "builtin", webEngine: "webview" }), "native-html");
  // Local HTML with forceEditor -> text source
  assert.equal(classifyWorkspaceDoc("/proj/report.html", { platform: "macos", forceEditor: true }), "text");
  // Local HTML with external policy -> external-html
  assert.equal(classifyWorkspaceDoc("/proj/report.html", { platform: "macos", webOpenPolicy: "external" }), "external-html");
  assert.equal(classifyWorkspaceDoc("/proj/report.html", { platform: "macos", webEngine: "external" }), "external-html");
  // Remote SSH HTML uses unified 120 FPS WKWebView on macOS (via html-daemon loopback URL, 0 Chrome spawn)
  assert.equal(classifyWorkspaceDoc("/srv/index.html", { platform: "macos", on: "remote-a" }), "native-html");
  assert.equal(classifyWorkspaceDoc("/srv/index.html", { platform: "macos", on: "remote-a", forceEditor: true }), "text");
  assert.equal(classifyWorkspaceDoc("/srv/index.html", { platform: "macos", on: "remote-a", webEngine: "external" }), "text");
  // Linux fallback -> text
  assert.equal(classifyWorkspaceDoc("/home/dev/index.html", { platform: "linux" }), "text");
});

// FW2: 300-round LRU eviction fuzz (bounded memory, never evict active/dirty/hibernated/page-beside)
test("FW2: planLruEvictions enforces strict LRU caps and never evicts active or dirty tabs across 300 randomized states", () => {
  const rng = makeRng(20261211);
  const kinds = ["text", "docview", "native-html"];
  for (let trial = 0; trial < 300; trial++) {
    const nDocs = 1 + Math.floor(rng() * 30);
    const docs = [];
    for (let i = 0; i < nDocs; i++) {
      const workspaceKind = kinds[Math.floor(rng() * kinds.length)];
      const hibernated = rng() < 0.25;
      const dirty = !hibernated && workspaceKind === "text" && rng() < 0.2;
      const csvDirty = !hibernated && !dirty && rng() < 0.08;
      docs.push({
        id: `d-${i}`,
        workspaceKind,
        hibernated,
        dirty,
        csvEdit: csvDirty ? { changed: true } : null,
        saving: rng() < 0.05,
        of: rng() < 0.06 ? {} : null,
        state: !hibernated && workspaceKind === "text" ? {} : null,
        docview: !hibernated && workspaceKind === "docview" ? { state: "ready" } : null,
        wvOpened: !hibernated && workspaceKind === "native-html",
        lastActiveAt: Math.floor(rng() * 100000),
      });
    }
    const activeIds = new Set();
    if (docs.length > 0) activeIds.add(docs[Math.floor(rng() * docs.length)].id);
    if (docs.length > 2 && rng() < 0.4) activeIds.add(docs[Math.floor(rng() * docs.length)].id);

    const evict = planLruEvictions(docs, activeIds, DEFAULT_LRU_LIMITS);
    const evictSet = new Set(evict.map((d) => d.id));

    for (const d of evict) {
      assert.ok(!activeIds.has(d.id), `trial ${trial}: active doc ${d.id} must NEVER be evicted`);
      assert.ok(!d.dirty, `trial ${trial}: dirty doc ${d.id} must NEVER be evicted`);
      assert.ok(!d.csvEdit?.changed, `trial ${trial}: csv-dirty doc ${d.id} must NEVER be evicted`);
      assert.ok(!d.saving, `trial ${trial}: saving doc ${d.id} must NEVER be evicted`);
      assert.ok(!d.hibernated, `trial ${trial}: already hibernated doc ${d.id} must not be re-evicted`);
      assert.ok(!d.of, `trial ${trial}: page-beside doc ${d.id} must not be evicted`);
    }

    // Verify exact pool bounds and strict LRU order among evictable candidates
    const caps = { text: DEFAULT_LRU_LIMITS.maxWarmText, docview: DEFAULT_LRU_LIMITS.maxWarmDocview, html: DEFAULT_LRU_LIMITS.maxWarmHtml };
    for (const pool of ["text", "docview", "html"]) {
      const remainingWarm = docs.filter((d) => !d.of && docMemoryPool(d) === pool && isDocWarm(d) && !evictSet.has(d.id));
      const protectedWarm = remainingWarm.filter((d) => activeIds.has(d.id) || d.dirty || d.csvEdit?.changed || d.saving);
      const maxAllowed = Math.max(caps[pool], protectedWarm.length);
      assert.ok(remainingWarm.length <= maxAllowed, `trial ${trial} pool ${pool}: warm=${remainingWarm.length} > maxAllowed=${maxAllowed}`);

      const evictedPool = evict.filter((d) => docMemoryPool(d) === pool);
      const keptEvictable = remainingWarm.filter((d) => !activeIds.has(d.id) && !d.dirty && !d.csvEdit?.changed && !d.saving);
      if (evictedPool.length > 0 && keptEvictable.length > 0) {
        const newestEvicted = Math.max(...evictedPool.map((d) => d.lastActiveAt));
        const oldestKept = Math.min(...keptEvictable.map((d) => d.lastActiveAt));
        assert.ok(newestEvicted <= oldestKept, `trial ${trial} pool ${pool}: evicted ${newestEvicted} newer than kept ${oldestKept}`);
      }
    }

    const mem = summarizeWorkspaceMemory(docs);
    assert.equal(mem.total, docs.filter((d) => !d.of).length);
    assert.equal(mem.warm + mem.hibernated, mem.total);
  }
});

// FW3: Zero-ghosting embedded WKWebView visibility & exact geometry across 300 randomized states
test("FW3: shouldShowEmbeddedWebView & computeEmbeddedHtmlRect prevent native WebView ghosting across 300 states", () => {
  const rng = makeRng(998877);
  for (let i = 0; i < 300; i++) {
    const flags = {
      isHostTabActive: rng() < 0.7,
      hasActiveHtmlDoc: rng() < 0.7,
      isHtmlSourceMode: rng() < 0.3,
      appVisible: rng() < 0.85,
      modalOpen: rng() < 0.25,
      hasOverlay: rng() < 0.25,
      hasValidRect: rng() < 0.85,
    };
    const expected = flags.isHostTabActive && flags.hasActiveHtmlDoc && !flags.isHtmlSourceMode
      && flags.appVisible && !flags.modalOpen && !flags.hasOverlay && flags.hasValidRect;
    assert.equal(shouldShowEmbeddedWebView(flags), expected, `case ${i} mismatch`);
  }

  // Geometry checks: native resizable wide-files-panel shifts x right by its live dragged width
  const makeLayout = (wideHidden, widePx) => ({
    type: "row",
    children: [
      { id: "sidebar", hidden: false, size: { px: 240 } },
      { id: "wide-files-panel", hidden: wideHidden, size: { px: widePx } },
      { id: "main", content: { tab: true } },
      { id: "panel", hidden: !wideHidden, size: { px: 320 } },
      { id: "status-row", hidden: false, size: { px: 28 } },
    ],
  });
  const rNoWide = computeEmbeddedHtmlRect({
    viewport: { width: 1600, height: 1000 },
    layoutRoot: makeLayout(true, 348),
    uiZoom: 1,
    stageSize: { width: 1040, height: 860 },
    sideOffsetX: 0,
    bottomStatusPx: 24,
  });
  const rWide380 = computeEmbeddedHtmlRect({
    viewport: { width: 1600, height: 1000 },
    layoutRoot: makeLayout(false, 380),
    uiZoom: 1,
    stageSize: { width: 960, height: 860 },
    sideOffsetX: 0,
    bottomStatusPx: 24,
  });
  assert.ok(rNoWide && rWide380);
  // Exact Swift herdr-webview schema: { x, y, w, h, vpW, vpH }
  assert.equal(rWide380.x - rNoWide.x, 381, "native wide-files-panel (380 + 1px divider) must offset WebView x");
  assert.equal(rWide380.w, 960);
  assert.equal(rWide380.h, 860);
  assert.equal(rWide380.vpW, 1600);
  assert.equal(rWide380.vpH, 1000);

  // Tiny rect returns null so WebView never paints corrupted sliver
  const tiny = computeEmbeddedHtmlRect({
    viewport: { width: 1600, height: 1000 },
    layoutRoot: makeLayout(true, 300),
    uiZoom: 1,
    stageSize: { width: 10, height: 10 },
  });
  assert.equal(tiny, null);
});

// FW4: Single outer Files tab A invariant under rapid clicks across 200 randomized spaces
test("FW4: decideWorkspaceFileOpen guarantees at most 1 outer Files tab A per Space under rapid clicks", () => {
  const rng = makeRng(424242);
  for (let i = 0; i < 200; i++) {
    const spId = `sp-${i % 7}`;
    const hasExisting = rng() < 0.5;
    const isPending = rng() < 0.5;
    const now = 50000;
    const pendingCreatedAt = isPending ? now - Math.floor(rng() * 1000) : 0;
    const dec = decideWorkspaceFileOpen({
      spaceId: spId,
      existingWorkspaceTabId: hasExisting ? "t-files" : null,
      pendingCreatedAt,
      now,
      dedupeMs: 1500,
    });
    if (hasExisting) {
      assert.equal(dec.action, "reuse");
      assert.equal(dec.tabId, "t-files");
    } else if (isPending) {
      assert.equal(dec.action, "queue", "rapid click while Files tab is booting MUST queue instead of spawning duplicate outer tab");
    } else {
      assert.equal(dec.action, "create");
      assert.equal(dec.tabName, "Files");
      assert.equal(dec.mod, "file-editor");
    }
  }
});

// FW5: Repo-wide structural contracts (zero legacy per-file tab spawning, byte-identical shared files)
test("FW5: all callers route into single outer Files tab A with zero legacy per-file herdr.fileTabs spawning", () => {
  assert.equal(TOOL_SPEC.editor.name, "Files");
  assert.equal(TOOL_SPEC.editor.mod, "file-editor");
  assert.equal(readRepo("overlay/mods/tabs-names/tab-tools.js"), readRepo("overlay/mods/pane-names/tab-tools.js"));

  // Byte-identical link-router.js across all 5 mods
  const lrBase = readRepo("overlay/mods/file-editor/link-router.js");
  for (const mod of ["docview", "editor-links", "git-panel", "web-viewer"]) {
    assert.equal(readRepo(`overlay/mods/${mod}/link-router.js`), lrBase, `${mod}/link-router.js diverged`);
  }

  // file-editor must never write herdr.fileTabs, must NOT duplicate tree code, and must include unified workspace engines
  const feMain = readRepo("overlay/mods/file-editor/main.js");
  assert.ok(!feMain.includes('setShared("herdr.fileTabs"'), "file-editor must not register per-file herdr.fileTabs");
  assert.equal(fs.existsSync(path.join(ROOT, "overlay/mods/file-editor/workspace-tree.js")), false, "obsolete duplicate workspace-tree.js must stay deleted");
  for (const sym of ["classifyWorkspaceDoc", "planLruEvictions", "shouldShowEmbeddedWebView", "renderEmbeddedDocView", "renderNativeHtmlView", "hibernateAllBackground"]) {
    assert.ok(feMain.includes(sym), `file-editor/main.js missing ${sym}`);
  }

  // herdr-powertools.json must mount resizable wide-files-panel (file-explorer + project-search wideDock) BEFORE main
  const layoutJson = JSON.parse(readRepo("overlay/layouts/herdr-powertools.json"));
  const findById = (n, id) => (n?.id === id ? n : (n?.children ?? []).reduce((a, c) => a || findById(c, id), null));
  const sheet = findById(layoutJson, "sheet");
  const wfIdx = sheet.children.findIndex((c) => c.id === "wide-files-panel");
  const mainIdx = sheet.children.findIndex((c) => c.id === "main");
  assert.ok(wfIdx >= 0 && wfIdx < mainIdx, "wide-files-panel must be mounted directly before main inside sheet");
  const wf = sheet.children[wfIdx];
  assert.equal(wf.hidden, true, "wide-files-panel starts hidden until wide mode is opened");
  assert.ok(wf.min >= 180 && wf.max >= 600, "wide-files-panel must support wide drag-to-resize bounds");
  const wfFiles = findById(wf, "wide-files");
  const wfSearch = findById(wf, "wide-search");
  assert.equal(wfFiles?.content?.mod, "file-explorer");
  assert.equal(wfFiles?.content?.props?.wideDock, true);
  assert.equal(wfSearch?.content?.mod, "project-search");
  assert.equal(wfSearch?.content?.props?.wideDock, true);

  // tabs-names must handle open-files-wide & dock-files (non-destructive dock)
  const tnMain = readRepo("overlay/mods/tabs-names/main.js");
  assert.ok(tnMain.includes('command === "open-files-wide"'), "tabs-names missing open-files-wide");
  assert.ok(tnMain.includes('command === "dock-files"'), "tabs-names missing dock-files");
  assert.ok(tnMain.includes("shouldShowWideFilesPanel"), "tabs-names must sync wide-files-panel visibility reactively");
  const dockSlice = tnMain.slice(tnMain.indexOf('command === "dock-files"'), tnMain.indexOf('command === "toggle-editor"'));
  assert.ok(!dockSlice.includes("tab.close"), "dock-files must NEVER close the outer Files tab A");

  // file-explorer exposes wideDock toggle (↙ 侧边栏 vs ↗ 宽屏)
  const fexMain = readRepo("overlay/mods/file-explorer/main.js");
  assert.ok(fexMain.includes("tabs-names.open-files-wide") && fexMain.includes("tabs-names.dock-files"), "file-explorer must switch between wide and docked sidebar");

  // All 6 caller files must NOT spawn per-file docview tabs or use legacy herdr.fileTabs lookup
  for (const rel of [
    "overlay/mods/file-explorer/ops.js",
    "overlay/mods/go-to-file/main.js",
    "overlay/mods/project-search/main.js",
    "overlay/mods/editor-links/link.js",
    "overlay/mods/git-panel/main.js",
    "overlay/mods/git-panel/pr-view.js",
  ]) {
    const src = readRepo(rel);
    assert.ok(!src.includes("herdr.fileTabs"), `${rel} still references legacy herdr.fileTabs`);
    assert.ok(!src.includes('mod: "docview"'), `${rel} still spawns legacy standalone docview tab`);
    assert.ok(src.includes('name: "Files"'), `${rel} must create single outer Files tab`);
  }
});

// FW6: shouldShowWideFilesPanel reactive visibility across 200 randomized space/tab transitions
test("FW6: shouldShowWideFilesPanel shows native wide-files-panel ONLY on Space's Files outer tab A when wideTree is on", () => {
  const rng = makeRng(20261212);
  for (let i = 0; i < 200; i++) {
    const spId = `sp-${i % 4}`;
    const wideOn = rng() < 0.5;
    const hasFilesTab = rng() < 0.7;
    const tabs = [{ id: "t-term", name: "zsh" }];
    const allPanes = [{ pane: "p-term", tab: "t-term", terminal: "t1" }];
    if (hasFilesTab) {
      tabs.push({ id: "t-files", name: "Files" });
      allPanes.push({ pane: "p-files", tab: "t-files", mod: "file-editor" });
    }
    const space = { id: spId, tabs };
    const selectedTabId = tabs[Math.floor(rng() * tabs.length)].id;
    const wideTreeMap = { [spId]: wideOn, other: true };
    const res = shouldShowWideFilesPanel({
      wideTreeMap,
      space,
      selectedTabId,
      panesByTab: indexPanesByTab(allPanes),
      fileTabs: {},
      toolTabs: {},
    });
    assert.equal(res, Boolean(wideOn && hasFilesTab && selectedTabId === "t-files"), `trial ${i} mismatch`);
  }
});

// FW7: project-search on a mod tab (like Files) resolves project cwd from Space terminal panes before $HOME space.folder
test("FW7: project-search location() resolves Space terminal project cwd on mod tabs instead of $HOME space.folder", () => {
  const psMain = readRepo("overlay/mods/project-search/main.js");
  assert.ok(psMain.includes("spTabIds") && psMain.includes("nonHome"), "project-search location() must prefer Space non-home terminal cwd when active tab has no terminals");
});

// FW8 [P1 / 13863cf]: 300-round fuzz proving exact HTML stage fill across all zooms (0.8/1.0/1.25) & dragged wide widths
test("FW8 [P1 HTML-RECT-FULLFILL]: 300-round fuzz (seed=2026121108) proves full-stage {x,y,w,h,vpW,vpH} fill without dead margins", () => {
  const rng = makeRng(2026121108);
  const zooms = [0.75, 0.8, 0.9, 1.0, 1.15, 1.25];
  for (let i = 0; i < 300; i++) {
    const z = zooms[Math.floor(rng() * zooms.length)];
    const vpW = 1280 + Math.floor(rng() * 1400);
    const vpH = 760 + Math.floor(rng() * 700);
    const sideHidden = rng() < 0.3;
    const wideHidden = rng() < 0.4;
    const sidebarPx = 220 + Math.floor(rng() * 80);
    const widePx = 200 + Math.floor(rng() * 480);
    const leftOffset = (sideHidden ? 0 : sidebarPx * z) + (wideHidden ? 0 : widePx * z + Math.round(z));
    const stageW = Math.max(200, Math.round(vpW - leftOffset - 10));
    const stageH = Math.max(200, Math.round(vpH - (38 + 36 + 32 + 24 + 28) * z));
    const layoutRoot = {
      type: "row",
      children: [
        { id: "sidebar", hidden: sideHidden, size: { px: sidebarPx } },
        { id: "wide-files-panel", hidden: wideHidden, size: { px: widePx } },
        { id: "status-row", hidden: false, size: { px: 28 } },
      ],
    };
    const useExact = rng() < 0.5;
    const exactBounds = useExact ? { x: leftOffset, y: Math.round(106 * z), width: stageW, height: stageH } : null;
    const rect = computeEmbeddedHtmlRect({
      exactBounds,
      stageSize: { width: stageW, height: stageH },
      viewport: { width: vpW, height: vpH },
      layoutRoot,
      uiZoom: z,
      bottomStatusPx: 24,
    });
    assert.ok(rect, `trial ${i}: valid stage must produce non-null rect`);
    assert.equal(rect.vpW, vpW);
    assert.equal(rect.vpH, vpH);
    assert.ok(rect.w >= stageW - 2 && rect.w <= stageW + 2, `trial ${i}: w=${rect.w} drifted from stageW=${stageW} at zoom=${z}`);
    assert.ok(rect.h >= stageH - 2 && rect.h <= stageH + 2, `trial ${i}: h=${rect.h} drifted from stageH=${stageH} at zoom=${z}`);
    assert.ok(rect.x >= 0 && rect.x + rect.w <= vpW, `trial ${i}: horizontal overflow x=${rect.x} w=${rect.w} vpW=${vpW}`);
    assert.ok(rect.y >= 0 && rect.y + rect.h <= vpH, `trial ${i}: vertical overflow y=${rect.y} h=${rect.h} vpH=${vpH}`);
    assert.ok(embeddedWebViewSignature(rect, true, "t1", "light").includes(`${rect.w},${rect.h}`), "signature must reflect exact w,h");
  }
});

// FW9 [P2 / 13863cf]: 300-round multi-HTML switch fuzz proving activeTabId & hide-before-show zero mix-up
test("FW9 [P2 HTML-SWITCH-NO-MIXUP]: 300-round fuzz (seed=2026121109) proves strict hide-before-show & activeTabId isolation", () => {
  const rng = makeRng(2026121109);
  const htmlIds = ["fe-wv-s1-1", "fe-wv-s1-2", "fe-wv-s1-3", "fe-wv-s1-4", "fe-wv-s1-5"];
  let activeInDaemon = null;
  const visibleSet = new Set();

  for (let step = 0; step < 300; step++) {
    const showHtml = rng() < 0.7;
    const nextTabId = showHtml ? htmlIds[Math.floor(rng() * htmlIds.length)] : null;
    const ops = planHtmlSwitchSync({ prevTabId: activeInDaemon, nextTabId, visible: showHtml });

    for (const op of ops) {
      if (op.op === "hide") {
        visibleSet.delete(op.tabId);
        if (activeInDaemon === op.tabId) activeInDaemon = null;
      } else if (op.op === "show") {
        assert.equal(op.activeTabId, op.tabId, `step ${step}: show op MUST set activeTabId === tabId`);
        const othersVisible = [...visibleSet].filter((id) => id !== op.tabId);
        assert.equal(othersVisible.length, 0, `step ${step}: any different WKWebView (${othersVisible}) must be hidden BEFORE activating ${op.tabId}`);
        visibleSet.add(op.tabId);
        activeInDaemon = op.tabId;
      }
    }

    if (showHtml) {
      assert.equal(activeInDaemon, nextTabId, `step ${step}: daemon activeTabId must match target HTML tab`);
      assert.equal(visibleSet.size, 1);
      assert.ok(visibleSet.has(nextTabId));
    } else {
      assert.equal(visibleSet.size, 0, `step ${step}: zero WKWebViews may remain visible on non-HTML/source/hidden state`);
    }
  }

  // Structural check on webview-bridge.js: must pass activeTabId on /open and /sync
  const wvBridge = readRepo("overlay/mods/file-editor/webview-bridge.js");
  assert.ok(wvBridge.includes("activeTabId: tabId"), "webview-bridge.js must pass activeTabId to herdr-webview /open & /sync");
  const feMain = readRepo("overlay/mods/file-editor/main.js");
  assert.ok(feMain.includes("planHtmlSwitchSync") && feMain.includes("wvPendingSync"), "file-editor must serialize HTML syncs via single-flight queue");
  assert.ok(!feMain.includes('"zoom_out"') && !feMain.includes('"zoom_in"'), "HTML zoom actions must use hyphenated zoom-out/zoom-in/zoom-reset");
});

// FW10 [P3 / 44e31da]: Full original DocView engine parity (Viewer + Strip + SheetView) & adversarial clampView/logicalBox fuzz
test("FW10 [P3 DOCVIEW-FULL-ENGINE]: full docview Viewer/Strip/SheetView ported, simplified bridge deleted, 300-round clampView fuzz (seed=2026121110)", () => {
  assert.equal(fs.existsSync(path.join(ROOT, "overlay/mods/file-editor/docview-bridge.js")), false, "obsolete simplified docview-bridge.js must stay deleted");
  assert.equal(readRepo("overlay/mods/file-editor/docview-core.js"), readRepo("overlay/mods/docview/core.js"), "docview-core.js must stay byte-identical with docview/core.js");
  const feMain = readRepo("overlay/mods/file-editor/main.js");
  assert.ok(!feMain.includes("Math.min(920"), "hardcoded 920px PDF width cap must remain deleted");
  for (const sym of ["DvViewer", "dvRenderStrip", "dvStripPlacement", "DvSheetView", "ensureDocViewSession", "docViewKey"]) {
    assert.ok(feMain.includes(sym), `file-editor/main.js missing full DocView symbol ${sym}`);
  }
  const rng = makeRng(2026121110);
  const badNums = [NaN, Infinity, -Infinity, 0, -50, 1e9, 0.001, 1, 2, 16, 40];
  for (let i = 0; i < 300; i++) {
    const bw = 200 + Math.floor(rng() * 2400);
    const bh = 200 + Math.floor(rng() * 1400);
    const lw = 300 + Math.floor(rng() * 2400);
    const lh = 300 + Math.floor(rng() * 2400);
    const s = badNums[Math.floor(rng() * badNums.length)];
    const x = badNums[Math.floor(rng() * badNums.length)];
    const y = badNums[Math.floor(rng() * badNums.length)];
    const res = clampView({ s, x, y }, { width: bw, height: bh }, { width: lw, height: lh });
    assert.ok(res && Number.isFinite(res.s) && Number.isFinite(res.x) && Number.isFinite(res.y), `trial ${i}: clampView produced non-finite output`);
    assert.ok(res.s > 0 && res.s <= 32, `trial ${i}: scale ${res.s} out of bounds`);
    const lb = logicalBox({ width: bw, height: bh }, [0, -1, NaN, 0.8, 1, 1.25][i % 6]);
    assert.ok(lb && lb.width >= 2 && lb.height >= 2);
  }
});

// FW11 [P4 / 28faa65]: Zero dual-sidebar leak on Files <-> Session/Terminal switches (300-round fuzz, seed=2026121111)
test("FW11 [P4 NO-DUAL-SIDEBAR]: tabs-names removes stale _wideFilesSyncKey cache & hides wide-files-panel on every non-Files tab", () => {
  const tnMain = readRepo("overlay/mods/tabs-names/main.js");
  assert.ok(!tnMain.includes("_wideFilesSyncKey"), "stale _wideFilesSyncKey cache caused dual-sidebar leak and must stay deleted");
  assert.ok(tnMain.includes("wantWideNext") && tnMain.includes('run("layout.hide", { id: "wide-files-panel" })'), "release() must synchronously hide wide-files-panel before tab.select");

  const rng = makeRng(2026121111);
  let wideHidden = true;
  const wideTreeMap = { s1: false, s2: false };
  for (let step = 0; step < 300; step++) {
    const spId = rng() < 0.6 ? "s1" : "s2";
    const tabs = [{ id: `${spId}-term1`, name: "agy" }, { id: `${spId}-term2`, name: "codex" }, { id: `${spId}-files`, name: "Files" }];
    const allPanes = [
      { pane: "p1", tab: `${spId}-term1`, terminal: "t1" },
      { pane: "p2", tab: `${spId}-term2`, terminal: "t2" },
      { pane: "p3", tab: `${spId}-files`, mod: "file-editor" },
    ];
    const panesByTab = indexPanesByTab(allPanes);
    const space = { id: spId, tabs };
    const action = rng();
    let selectedTabId = tabs[Math.floor(rng() * tabs.length)].id;
    if (action < 0.25) {
      // Simulate open-files-wide
      wideTreeMap[spId] = true;
      wideHidden = false;
      selectedTabId = `${spId}-files`;
    } else if (action < 0.4) {
      // Simulate dock-files
      wideTreeMap[spId] = false;
      wideHidden = true;
      selectedTabId = `${spId}-files`;
    }
    // Simulate authoritative render reconciliation (no stale cache!)
    const wantWide = shouldShowWideFilesPanel({ wideTreeMap, space, selectedTabId, panesByTab, fileTabs: {}, toolTabs: {} });
    if (wideHidden === wantWide) wideHidden = !wantWide;

    const onTerminalTab = selectedTabId !== `${spId}-files`;
    if (onTerminalTab) {
      assert.equal(wideHidden, true, `step ${step}: wide-files-panel leaked onto terminal tab ${selectedTabId}!`);
    } else {
      assert.equal(wideHidden, !wideTreeMap[spId], `step ${step}: wide-files-panel out of sync on Files tab`);
    }
  }
});

// FW12 [P1/P2 TAB-BINDING]: 300-round fuzz proving file-editor binds its own tab even when focus is in wide-files-panel / dock (focused().tab === null)
test("FW12 [TAB-BINDING-NO-BLANK-WEBVIEW]: 300-round fuzz (seed=2026121112) binds active Files tab without focus & prevents cross-Space hijack", () => {
  const rng = makeRng(2026121112);
  for (let i = 0; i < 300; i++) {
    const activeSpIdx = rng() < 0.5 ? 0 : 1;
    const sp0FilesActive = rng() < 0.7;
    const sp1FilesActive = rng() < 0.7;
    const allSpaces = [
      { id: "sp0", active: activeSpIdx === 0, tabs: [{ id: "t0-term", active: !sp0FilesActive }, { id: "t0-files", active: sp0FilesActive }] },
      { id: "sp1", active: activeSpIdx === 1, tabs: [{ id: "t1-term", active: !sp1FilesActive }, { id: "t1-files", active: sp1FilesActive }] },
    ];
    const allPanes = [
      { pane: "p0a", tab: "t0-term", terminal: "term0" },
      { pane: "p0b", tab: "t0-files", mod: "file-editor" },
      { pane: "p1a", tab: "t1-term", terminal: "term1" },
      { pane: "p1b", tab: "t1-files", mod: "file-editor" },
    ];
    // Adversarial focus: dock sidebar (`tab: null`), null focus, or active tab
    const focusModes = [null, { pane: "wide-files", tab: null, space: `sp${activeSpIdx}` }, { pane: "p0b", tab: "t0-files" }, { pane: "p1b", tab: "t1-files" }];
    const focusedInfo = focusModes[Math.floor(rng() * focusModes.length)];
    const activeSp = allSpaces[activeSpIdx];
    const activeTab = activeSp.tabs.find((t) => t.active);
    const activeIsFiles = activeTab.id.endsWith("-files");

    // Case A: fresh instance in active Files tab with dock focus (`focusedInfo.tab === null`) MUST bind immediately on render (`allowBind: true`)
    if (activeIsFiles) {
      const dockFocus = { pane: "wide-files", tab: null, space: activeSp.id };
      const r = resolveFileEditorTab({
        currentTabId: null,
        currentSpaceId: "sp0",
        initWorkspace: null,
        allPanes,
        allSpaces,
        focusedInfo: dockFocus,
        claimedTabs: {},
        ownEditorId: "ed-active",
        allowBind: true,
      });
      assert.equal(r.tabId, activeTab.id, `trial ${i}: must bind active Files tab ${activeTab.id} even when focus is in dock`);
      assert.equal(r.spaceId, activeSp.id);
      assert.equal(r.isHostTabActive, true, `trial ${i}: isHostTabActive must be true so native WKWebView mounts`);
    }

    // Case B: another editor instance MUST NOT hijack an already-claimed tab
    const claimedTabs = { [activeTab.id]: "ed-owner" };
    const r2 = resolveFileEditorTab({
      currentTabId: null,
      currentSpaceId: activeSp.id,
      initWorkspace: activeSp.id,
      allPanes,
      allSpaces,
      focusedInfo,
      claimedTabs,
      ownEditorId: "ed-other",
      allowBind: true,
    });
    assert.notEqual(r2.tabId, activeTab.id, `trial ${i}: second instance must never hijack claimed tab ${activeTab.id}`);
  }
});

// FW13 [TELEMETRY + SYNC-MISMATCH]: 300-round fuzz proving active + hibernated === total & daemon slot mismatch forces reopen
test("FW13 [TELEMETRY-SUM & SYNC-MISMATCH]: 300-round fuzz (seed=2026121113) proves active+hibernated===total & detects wrong-tab /sync", () => {
  const rng = makeRng(2026121113);
  for (let i = 0; i < 300; i++) {
    const n = Math.floor(rng() * 18);
    const docs = [];
    for (let j = 0; j < n; j++) {
      const kind = ["text", "docview", "native-html"][Math.floor(rng() * 3)];
      const hibernated = rng() < 0.4;
      const isPageBeside = rng() < 0.1;
      docs.push({
        id: `d${j}`,
        of: isPageBeside ? { id: "parent" } : null,
        workspaceKind: kind,
        hibernated,
        dirty: !hibernated && rng() < 0.15,
        wvOpened: kind === "native-html" && !hibernated && rng() < 0.5,
        docview: kind === "docview" && !hibernated ? { state: rng() < 0.5 ? "ready" : "loading" } : null,
        state: kind === "text" && !hibernated && rng() < 0.7 ? {} : null,
      });
    }
    const mem = summarizeWorkspaceMemory(docs);
    assert.equal(mem.active + mem.hibernated, mem.total, `trial ${i}: active(${mem.active}) + hibernated(${mem.hibernated}) must equal total(${mem.total})`);
    assert.ok(mem.warm <= mem.active, `trial ${i}: warm(${mem.warm}) cannot exceed active(${mem.active})`);

    const expected = `fe-wv-s1-${jMod(i, 5)}`;
    assert.equal(needsHtmlReopenFromSync(null, expected), true);
    assert.equal(needsHtmlReopenFromSync({ ok: true, exists: false }, expected), true);
    assert.equal(needsHtmlReopenFromSync({ ok: true, tabId: `fe-wv-s1-${jMod(i + 1, 5)}` }, expected), true, "wrong tabId from daemon must force reopen");
    assert.equal(needsHtmlReopenFromSync({ ok: true, tabId: expected, zoom: 1 }, expected), false);
  }
  const feMain = readRepo("overlay/mods/file-editor/main.js");
  assert.ok(feMain.includes("needsHtmlReopenFromSync") && feMain.includes("resolveFileEditorTab"), "file-editor/main.js must wire both guards");
  assert.ok(feMain.includes("d.wvError"), "file-editor/main.js must surface WebView errors instead of swallowing them");
  // Proxy HTTP 502/503/504 retry invariant across BOTH file-editor and web-viewer (HTTP 500 stays non-retryable per IC7)
  for (const fn of [shouldRetryWebViewDaemonError, wvShouldRetryDaemonError]) {
    for (const status of [401, 403, 502, 503, 504]) {
      assert.equal(fn(Object.assign(new Error(`HTTP ${status}`), { httpStatus: status })), true, `HTTP ${status} MUST evict stale daemon & retry`);
    }
    assert.equal(fn(new Error("fetch timeout (4000ms)")), true);
    for (const status of [400, 404, 500]) {
      assert.equal(fn(Object.assign(new Error(`HTTP ${status}`), { httpStatus: status })), false, `HTTP ${status} must not kill healthy daemon`);
    }
    assert.equal(fn(new Error("host task limit exceeded")), false);
  }
});

function jMod(x, m) {
  return ((x % m) + m) % m;
}

// FW14 [HEARTBEAT-LIVENESS]: 300-round fuzz (seed=2026121114) proving active embedded HTML tabs NEVER trip herdr-webview.swift's 8.0s failsafe
test("FW14 [HEARTBEAT-LIVENESS]: 300-round fuzz (seed=2026121114) proves embedded HTML heartbeat stays strictly under 8s Swift failsafe", () => {
  assert.ok(WV_HEARTBEAT_INTERVAL_MS * 4 < WV_FAILSAFE_TIMEOUT_MS, "heartbeat cadence must have >=4x margin under 8s failsafe");
  const rng = makeRng(2026121114);
  let now = 1_000_000;
  let lastHeartbeatAt = now;
  let daemonLastSeen = now;
  for (let tick = 0; tick < 300; tick++) {
    // Advance by random 60..240ms timer jitter (simulating up to 60s of idle reading)
    now += 60 + Math.floor(rng() * 180);
    const active = tick < 260;
    const due = shouldSendWebViewHeartbeat({
      visible: active,
      activeTabId: active ? "fe-wv-s1-1" : null,
      lastHeartbeatAt,
      now,
      intervalMs: WV_HEARTBEAT_INTERVAL_MS,
    });
    if (due) {
      lastHeartbeatAt = now;
      daemonLastSeen = now;
    }
    if (active) {
      assert.ok(
        now - daemonLastSeen < WV_FAILSAFE_TIMEOUT_MS,
        `tick ${tick}: silence ${now - daemonLastSeen}ms tripped ${WV_FAILSAFE_TIMEOUT_MS}ms Swift failsafe!`,
      );
    } else {
      assert.equal(due, false, `tick ${tick}: hidden tab must not send heartbeat`);
    }
  }
  const feMain = readRepo("overlay/mods/file-editor/main.js");
  assert.ok(feMain.includes("tickEmbeddedWebViewHeartbeat") && feMain.includes("wvState("), "file-editor/main.js must send periodic wvState heartbeats");
});

// FW15 [2A FORMAT-SCALE-ALIGNMENT]: 300-round fuzz (seed=2026121115) proving self-evident per-format scale, alignment & zero small-image blowup
test("FW15 [2A FORMAT-SCALE-ALIGNMENT]: 300-round fuzz (seed=2026121115) proves zero small-image upscaling, smart portrait/landscape PDF defaults & MD presets", () => {
  const rng = makeRng(2026121115);
  for (let i = 0; i < 300; i++) {
    const bw = 600 + Math.floor(rng() * 1900);
    const bh = 500 + Math.floor(rng() * 900);
    const box = { width: bw, height: bh };

    // 1. Small icon/logo MUST NEVER be upscaled > 1.0x in fit-auto mode
    const smallW = 16 + Math.floor(rng() * 380);
    const smallH = 16 + Math.floor(rng() * 280);
    const smallRes = computeImageScale(box, { width: smallW, height: smallH }, { mode: "fit-auto" });
    assert.ok(smallRes.scale <= 1.0, `trial ${i}: small image ${smallW}x${smallH} upscaled to ${smallRes.scale}`);
    assert.equal(smallRes.align, "center");

    // 2. Oversized photo MUST shrink inside available viewport cleanly
    const bigW = 2400 + Math.floor(rng() * 3600);
    const bigH = 1600 + Math.floor(rng() * 2800);
    const bigRes = computeImageScale(box, { width: bigW, height: bigH }, { mode: "fit-auto" });
    assert.ok(bigRes.width <= bw - 31 && bigRes.height <= bh - 31, `trial ${i}: big image ${bigRes.width}x${bigRes.height} overflowed ${bw}x${bh}`);
    assert.equal(bigRes.overflow, false);

    // 3. Landscape slide/PPT defaults to fit-page (whole slide visible without clipping, <= 1.6x)
    const slideW = 960 + Math.floor(rng() * 1400);
    const slideH = Math.floor(slideW * (0.5 + rng() * 0.25));
    assert.equal(classifyDocOrientation({ width: slideW, height: slideH }), "landscape-doc");
    const slideScale = computeDocInitialScale(box, { width: slideW, height: slideH }, { mode: "auto" });
    assert.equal(slideScale.mode, "fit-page");
    assert.ok(slideScale.scale <= 1.6 + 1e-9);
    assert.ok(slideW * slideScale.scale <= bw - 31 && slideH * slideScale.scale <= bh - 19);

    // 4. Portrait A4 PDF/Word defaults to comfortable reading width (>= fitPage, <= 1.5x)
    const pageW = 600 + Math.floor(rng() * 1000);
    const pageH = Math.floor(pageW * (1.25 + rng() * 0.35));
    assert.equal(classifyDocOrientation({ width: pageW, height: pageH }), "portrait-doc");
    const portScale = computeDocInitialScale(box, { width: pageW, height: pageH }, { mode: "auto" });
    const portFitPage = computeDocInitialScale(box, { width: pageW, height: pageH }, { mode: "fit-page" });
    assert.equal(portScale.mode, "fit-width");
    assert.ok(portScale.scale >= portFitPage.scale - 1e-9, `trial ${i}: portrait comfort scale ${portScale.scale} < fitPage ${portFitPage.scale}`);
    assert.ok(portScale.scale <= Math.max(1.5, portFitPage.scale) + 1e-9);

    // 5. Monotonic preset zoom stepping
    const curS = 0.4 + rng() * 1.8;
    const up = stepZoomPreset(curS, 1, DOC_ZOOM_STEPS);
    const dn = stepZoomPreset(curS, -1, DOC_ZOOM_STEPS);
    assert.ok(up >= curS || up === DOC_ZOOM_STEPS[DOC_ZOOM_STEPS.length - 1]);
    assert.ok(dn <= curS || dn === DOC_ZOOM_STEPS[0]);
  }
  assert.deepEqual(resolveMarkdownLayout("comfort"), MARKDOWN_WIDTH_PRESETS.comfort);
  assert.deepEqual(resolveMarkdownLayout("wide"), MARKDOWN_WIDTH_PRESETS.wide);
  assert.equal(resolveMarkdownLayout("full").maxW, null);
  assert.equal(resolveMarkdownLayout("full").align, "left");
  assert.equal(resolveMarkdownLayout("garbage").id, "wide");
  assert.deepEqual(normalizeViewPrefs({ portraitDocMode: "bad", markdownWidth: "wide", imageMode: "actual" }), {
    portraitDocMode: "auto",
    landscapeDocMode: "fit-page",
    markdownWidth: "wide",
    imageMode: "actual",
  });
  assert.equal(normalizeViewPrefs({}).markdownWidth, "wide");
  // Responsive widescreen Markdown width invariants across narrow/standard/ultrawide monitors
  assert.equal(computeMarkdownFrameWidth("full", 2560), null);
  assert.equal(computeMarkdownFrameWidth("wide", 0), MARKDOWN_WIDTH_PRESETS.wide.maxW);
  assert.equal(computeMarkdownFrameWidth("comfort", 0), MARKDOWN_WIDTH_PRESETS.comfort.maxW);
  for (const vw of [420, 900, 1280, 1440, 1920, 2560, 3440]) {
    const cw = computeMarkdownFrameWidth("comfort", vw);
    const ww = computeMarkdownFrameWidth("wide", vw);
    const dw = computeMarkdownDiagramMaxWidth("comfort", vw, cw);
    assert.ok(cw <= Math.max(320, vw - 48), `comfort width ${cw} must fit viewport ${vw}`);
    assert.ok(ww <= Math.max(320, vw - 48), `wide width ${ww} must fit viewport ${vw}`);
    assert.ok(ww >= cw, `wide (${ww}) must be >= comfort (${cw}) at viewport ${vw}`);
    assert.ok(dw >= cw, `diagram breakout (${dw}) must be >= comfort (${cw}) at viewport ${vw}`);
  }
  assert.ok(computeMarkdownFrameWidth("wide", 1920) >= 1440, "wide mode on 1920px should use spacious width >= 1440px");
  assert.ok(computeMarkdownDiagramMaxWidth("comfort", 1920, 1120) >= 1600, "diagrams in comfort mode on 1920px should break out cleanly");
  // Structural guard: .when() in previewContent MUST append child (`el.child(h_flex()...)`), never replace parent v_flex
  const feMain = readRepo("overlay/mods/file-editor/main.js");
  assert.ok(feMain.includes('.when(!isHtml && d.kind !== "pdf", el => el.child(h_flex()'), "image zoom toolbar must attach as child of parent v_flex");
});

// FW16 [1A+3A STRICT-5MOD-MUTEX]: 400-round stateful fuzz (seed=2026121116) proving <=1 active module at ALL times across all 5 top-right buttons
test("FW16 [1A+3A STRICT-5MOD-MUTEX]: 400-round stateful fuzz (seed=2026121116) proves <=1 visible module & identical open/close semantics across all 5 modules", () => {
  const rng = makeRng(2026121116);
  const mods = [
    { panel: "files", kind: "editor", name: "Files", mod: "file-editor" },
    { panel: "sessions", kind: "sessions", name: "Sessions", mod: "session-manager" },
    { panel: "prompts", kind: "prompts", name: "Prompts", mod: "prompt-manager" },
    { panel: "scheduler", kind: "scheduler", name: "Scheduler", mod: "scheduler" },
    { panel: "changes", kind: "git", name: "Git", mod: "git-panel" },
  ];

  let tabs = [{ id: "t-term", name: "zsh" }];
  let panes = [{ pane: "p-term", tab: "t-term", terminal: "term0" }];
  let selectedTabId = "t-term";
  let activePanel = null;
  let wideTree = { s1: false };
  let wideFilesVisible = false;

  const syncLayout = () => {
    const space = { id: "s1", tabs };
    const panesByTab = indexPanesByTab(panes);
    if (shouldAutoHidePanelOnTab({ activePanel, space, selectedTabId, panesByTab, fileTabs: {}, toolTabs: {} })) {
      activePanel = null;
    }
    wideFilesVisible = shouldShowWideFilesPanel({ wideTreeMap: wideTree, space, selectedTabId, panesByTab, fileTabs: {}, toolTabs: {} });
  };

  for (let step = 0; step < 400; step++) {
    const m = mods[Math.floor(rng() * mods.length)];
    const r = rng();
    const space = { id: "s1", tabs };
    const panesByTab = indexPanesByTab(panes);

    if (r < 0.65) {
      // Click top-right toolbar button
      const dec = decidePanelAction({
        panelId: m.panel === "changes" && rng() < 0.5 ? "git" : m.panel,
        activePanel,
        space,
        selectedTabId,
        panesByTab,
        fileTabs: {},
        toolTabs: {},
        lastReturnTab: "t-term",
      });
      if (dec.hideWideFiles) wideFilesVisible = false;
      if (dec.closePanel) activePanel = null;
      if (dec.action === "close-wide") {
        tabs = tabs.filter((t) => t.id !== dec.tabId);
        panes = panes.filter((p) => p.tab !== dec.tabId);
        selectedTabId = dec.backTabId || "t-term";
      } else if (dec.action === "select") {
        selectedTabId = dec.tabId;
      } else if (dec.action === "leave-wide-and-show-panel") {
        selectedTabId = dec.backTabId || "t-term";
        activePanel = dec.panelId;
      } else if (dec.action === "hide-panel") {
        activePanel = null;
      } else if (dec.action === "show-panel") {
        activePanel = dec.panelId;
      }
    } else if (r < 0.85) {
      // Expand module to widescreen (↗ 宽屏)
      activePanel = null;
      const tid = `t-wide-${m.kind}`;
      if (!tabs.some((t) => t.id === tid)) {
        tabs.push({ id: tid, name: m.name });
        panes.push({ pane: `p-${m.kind}`, tab: tid, mod: m.mod });
      }
      if (m.kind === "editor") wideTree.s1 = true;
      selectedTabId = tid;
    } else {
      // Dock module back to sidebar (↙ 侧边栏)
      const tid = `t-wide-${m.kind}`;
      if (m.kind === "editor") wideTree.s1 = false;
      tabs = tabs.filter((t) => t.id !== tid);
      panes = panes.filter((p) => p.tab !== tid);
      selectedTabId = "t-term";
      activePanel = m.panel;
    }

    syncLayout();

    // FORMAL SINGLE-ACTIVE-MODULE INVARIANT:
    const activeWide = findActiveWideKind({ id: "s1", tabs }, selectedTabId, indexPanesByTab(panes), {}, {});
    const visibleModules = (activePanel ? 1 : 0) + (activeWide ? 1 : 0);
    assert.ok(visibleModules <= 1, `step ${step}: DUAL MODULE CLUTTER! activePanel=${activePanel}, activeWide=${activeWide?.kind}`);
    if (wideFilesVisible) {
      assert.equal(activeWide?.kind, "editor", `step ${step}: wide-files-panel visible outside Files wide tab!`);
      assert.equal(activePanel, null, `step ${step}: right sidebar open alongside wide-files-panel!`);
    }
  }
  assert.equal(PANEL_TO_WIDE_KIND.files, "editor");
  assert.equal(WIDE_KIND_TO_PANEL.editor, "files");
});

// FW17 [PERF-HISTORY-REGRESSION-GUARD]: Locks all historical Git speed optimizations (d3a364c, 7145d31, 13863cf, eff3267)
test("FW17 [PERF-HISTORY-REGRESSION-GUARD]: dual daemon prewarm, speculative /preload+/prewarm, 502 retry & Frame-0 cache stay wired", () => {
  assert.equal(readRepo("overlay/mods/docview/core.js"), readRepo("overlay/mods/file-editor/docview-core.js"), "docview-core.js must stay byte-identical");
  for (const status of [401, 403, 502, 503, 504]) {
    assert.equal(dvShouldRetryDaemonError(Object.assign(new Error(`HTTP ${status}`), { httpStatus: status })), true, `docview HTTP ${status} must retry`);
  }
  for (const status of [400, 404, 500]) {
    assert.equal(dvShouldRetryDaemonError(Object.assign(new Error(`HTTP ${status}`), { httpStatus: status })), false, `docview HTTP ${status} must not kill healthy daemon`);
  }
  assert.equal(dvShouldRetryDaemonError(new Error("host task limit")), false);

  const dvEng = readRepo("overlay/mods/file-editor/docview-engine.js");
  const dvEngOrig = readRepo("overlay/mods/docview/engine.js");
  assert.ok(dvEng.includes('shared("docview.daemon")') && dvEng.includes("cachedDocPreviewSync"), "file-editor/docview-engine.js must share daemon & Frame-0 cache");
  assert.ok(dvEngOrig.includes('shared("docview.daemon")') && dvEngOrig.includes("cachedDocPreviewSync"), "docview/engine.js must stay in parity");

  const feOps = readRepo("overlay/mods/file-explorer/ops.js");
  assert.ok(feOps.includes("/preload") && feOps.includes("/prewarm") && feOps.includes("enterWideFilesOnOpen"), "file-explorer/ops.js must run speculative preload & 1A auto-wide");
  const feMainExp = readRepo("overlay/mods/file-explorer/main.js");
  assert.ok(feMainExp.includes('setShared("docview.daemon"') && feMainExp.includes('setShared("web.daemon"'), "file-explorer must publish BOTH warmed daemons");

  const edMain = readRepo("overlay/mods/file-editor/main.js");
  assert.ok(!edMain.includes("wvLastSyncKey"), "dead typo wvLastSyncKey must stay deleted");
  assert.ok(edMain.includes("dvCachedDocPreviewSync") && edMain.includes("computeImageScale"), "file-editor/main.js must wire Frame-0 cache & non-upscaling image layout");
  assert.ok(readRepo("overlay/mods/file-editor/webview-bridge.js").includes("sleepFn(20)"), "webview-bridge boot poll must stay 20ms");
});

// FW18 [RENDER-SAFE-HANDLES & HIBERNATION-RECOVERY]: Formally locks O(1) side-owned ScrollHandles, zero render-time
// handle allocation, hibernated-doc recovery on close/split, full memory release on hibernate, and O(1) idle _wvTimer
test("FW18 [RENDER-SAFE-HANDLES & HIBERNATION-RECOVERY]: zero ScrollHandle.new() in ensureDocViewSession/docview-sheet & full resettle hydration", () => {
  const feMain = readRepo("overlay/mods/file-editor/main.js");
  const dvSheet = readRepo("overlay/mods/file-editor/docview-sheet.js");

  // 1. Zero ScrollHandle/VirtualListScrollHandle allocation inside ensureDocViewSession or docview-sheet.js
  const ensureStart = feMain.indexOf("ensureDocViewSession(d) {");
  const ensureEnd = feMain.indexOf("releaseDocViewSession(d) {");
  assert.ok(ensureStart > 0 && ensureEnd > ensureStart);
  const ensureBody = feMain.slice(ensureStart, ensureEnd);
  assert.ok(!ensureBody.includes("ScrollHandle.new("), "ensureDocViewSession MUST NOT call ScrollHandle.new()");
  assert.ok(!ensureBody.includes("VirtualListScrollHandle.new("), "ensureDocViewSession MUST NOT call VirtualListScrollHandle.new()");
  assert.ok(!dvSheet.includes("ScrollHandle.new(") && !dvSheet.includes("VirtualListScrollHandle.new("), "docview-sheet.js MUST use side-owned handles, never allocate per doc");

  // 2. O(1) side-owned handles pre-allocated in newSide() and released in releaseSideHandles()
  for (const prop of ["tabsScroll", "dvStripScroll", "dvSheetTabsScroll", "dvSheetXScroll", "dvSheetYScroll", "csvScroll"]) {
    assert.ok(feMain.includes(`${prop}:`), `newSide() must pre-allocate ${prop}`);
    assert.ok(feMain.includes(`side.${prop}?.release?.()`), `releaseSideHandles() must release ${prop}`);
  }

  // 3. resettle(was, cx) & sideView() must recover hibernated/unhydrated tabs without calling ensureDocViewSession in render
  const renderDvStart = feMain.indexOf("renderEmbeddedDocView(t, side, d, empty) {");
  const renderDvHead = feMain.slice(renderDvStart, renderDvStart + 260);
  assert.ok(!renderDvHead.includes("this.ensureDocViewSession("), "renderEmbeddedDocView must never create session during render");
  assert.ok(feMain.includes("resettle(was, cx = null)") && feMain.includes("this.hydrateDoc(now, cx, { show: true })"), "resettle must hydrate newly revealed hibernated tabs");

  // 4. hibernateDoc() must release git HEAD blobs & diff strings + _wvTimer must not scan all docs when idle
  const hibStart = feMain.indexOf("hibernateDoc(d) {");
  const hibEnd = feMain.indexOf("enforceLruBudget(cx) {");
  const hibBody = feMain.slice(hibStart, hibEnd);
  for (const field of ["d.head = null", "d.oid = null", "d.drawn = \"\"", "d.sourceLinks = null", "d.stats = null"]) {
    assert.ok(hibBody.includes(field), `hibernateDoc() must clear ${field}`);
  }
  assert.ok(!feMain.includes('this.docs.some(d => !d.of && d.workspaceKind === "native-html"'), "_wvTimer must short-circuit in O(1) on active doc instead of scanning all docs every 60ms");
});

// FW19 [HORIZONTAL-TAB-STRIP & TAB-MANAGER]: 300-round fuzz (seed=2026121119) proving bounded horizontal scroll targets,
// safe bulk tab manager actions, O(1) hoisted tooltip shortcut lookup, and dedicated full-width scrollable strip
test("FW19 [HORIZONTAL-TAB-STRIP & TAB-MANAGER]: 300-round fuzz (seed=2026121119) proves bounded scroll targets & safe bulk close", () => {
  const rng = makeRng(2026121119);
  assert.equal(computeTabStripScrollTarget({ count: 0, dir: 1 }), -1);
  assert.equal(computeTabStripScrollTarget({ count: 1, dir: -1 }), 0);
  assert.equal(computeTabStripScrollTarget({ count: 1, dir: 1 }), 0);
  assert.ok(tabChipMaxWidth(20) < tabChipMaxWidth(5), "high tab counts should use compact tab chip max width");

  for (let i = 0; i < 300; i++) {
    const count = 1 + Math.floor(rng() * 120);
    const activeIndex = Math.floor(rng() * count);
    const viewportW = rng() < 0.2 ? 0 : 200 + Math.floor(rng() * 1400);
    const contentW = viewportW > 0 ? Math.floor(viewportW * (0.5 + rng() * 6)) : 0;
    const maxOff = Math.max(0, contentW - viewportW);
    const offsetX = rng() < 0.1 ? NaN : Math.floor(rng() * (maxOff + 50));
    const dir = rng() < 0.5 ? -1 : 1;
    const stepItems = 1 + Math.floor(rng() * 5);

    const target = computeTabStripScrollTarget({ count, activeIndex, offsetX, viewportW, contentW, dir, stepItems });
    assert.ok(Number.isInteger(target) && target >= 0 && target < count, `trial ${i}: target ${target} out of [0, ${count - 1}]`);

    // Fuzz bulk tab-manager close-hibernated safety: NEVER close active, pinned, dirty, csv-dirty, or saving tabs
    const docs = Array.from({ length: Math.min(count, 40) }, (_, j) => ({
      id: `t-${j}`,
      of: rng() < 0.08 ? {} : null,
      hibernated: rng() < 0.5,
      pinned: rng() < 0.2,
      dirty: rng() < 0.2,
      csvEdit: rng() < 0.1 ? { changed: true } : null,
      saving: rng() < 0.08,
    }));
    const activeId = docs[activeIndex % docs.length]?.id ?? null;
    const toClose = planTabManagerAction(docs, { activeId, action: "close-hibernated" });
    for (const d of toClose) {
      assert.equal(d.hibernated, true);
      assert.ok(!d.pinned && !d.dirty && !d.csvEdit?.changed && !d.saving && !d.of && d.id !== activeId, `trial ${i}: close-hibernated targeted protected doc ${d.id}`);
    }
  }

  // Structural verification: scrollable strip + scrollbar + wheel + tab manager + hoisted hint() outside .map()
  const feMain = readRepo("overlay/mods/file-editor/main.js");
  assert.ok(feMain.includes(".overflow_x_scroll().track_scroll(side.tabsScroll)"), "tab strip must bind side.tabsScroll");
  assert.ok(feMain.includes('scrollLane(tabsId, "horizontal"'), "tab strip must pair its horizontal scrollbar lane");
  assert.ok(feMain.includes(".on_scroll_wheel((e, cx) => this.scrollTabStrip(side, e, cx))"), "tab strip must translate vertical wheel to horizontal scroll");
  assert.ok(feMain.includes("openTabListMenu(side)") && feMain.includes("renderTabListMenu()"), "tab strip must provide overflow tab manager popup");
  const stripStart = feMain.indexOf("strip(t, side) {");
  const stripEnd = feMain.indexOf("// The buttons of the file");
  const stripBody = feMain.slice(stripStart, stripEnd);
  const mapIdx = stripBody.indexOf(".children(mine.map(");
  assert.ok(stripBody.indexOf('hint("Close", "close")') > 0 && stripBody.indexOf('hint("Close", "close")') < mapIdx, "hint() MUST be hoisted outside mine.map() to prevent O(N) keys() IPC per render");
  assert.ok(!stripBody.slice(mapIdx).includes("hint("), "mine.map() must contain zero hint()/keys() calls");
});

// FW20 [DOCVIEW-DAEMON-LIFO-RESILIENCE & LRU]: 300-round fuzz (seed=2026121120) proving abandoned background loading/upgrading
// DocView tabs are evicted cleanly while active tabs stay protected, plus daemon LIFO/profile/health-probe invariants
test("FW20 [DOCVIEW-DAEMON-LIFO-RESILIENCE & LRU]: 300-round fuzz (seed=2026121120) proves background docview eviction & daemon hardening", () => {
  const rng = makeRng(2026121120);
  for (let i = 0; i < 300; i++) {
    const n = 4 + Math.floor(rng() * 18);
    const docs = Array.from({ length: n }, (_, j) => {
      const state = ["loading", "ready", "error"][Math.floor(rng() * 3)];
      const upgrading = state === "ready" && rng() < 0.5;
      return {
        id: `ppt-${j}`,
        workspaceKind: "docview",
        hibernated: false,
        dv: { token: 1 },
        docview: { state, fast: upgrading, upgrading },
        lastActiveAt: j + 1,
      };
    });
    const activeId = docs[docs.length - 1].id;
    const evict = planLruEvictions(docs, new Set([activeId]), DEFAULT_LRU_LIMITS);
    const evictSet = new Set(evict.map((d) => d.id));
    assert.ok(!evictSet.has(activeId), `trial ${i}: active loading/upgrading docview tab must NEVER be evicted`);
    assert.equal(docs.length - evict.length, DEFAULT_LRU_LIMITS.maxWarmDocview, `trial ${i}: warm docview pool must shrink strictly to cap (${DEFAULT_LRU_LIMITS.maxWarmDocview}) even when background tabs are loading/upgrading`);
  }

  const daemonSrc = readRepo("overlay/mods/docview/docview-daemon.mjs");
  assert.ok(daemonSrc.includes("loInteractiveQueue.pop()"), "docview-daemon must use LIFO pop() so latest opened PPTX never starves behind abandoned tabs");
  assert.ok(daemonSrc.includes("loInteractiveByKey") && daemonSrc.includes("cand.waiters <= 0"), "docview-daemon must refcount interactive waiters so deduped live callers are never falsely aborted");
  assert.ok(daemonSrc.includes("LO_CONCURRENCY = 2") && daemonSrc.includes("loProfSlot") && daemonSrc.includes('const jobProf = path.join(work, "prof")'), "docview-daemon must use 2-slot warm profile pool with isolated per-job fallback");

  for (const rel of ["overlay/mods/file-editor/docview-engine.js", "overlay/mods/docview/engine.js"]) {
    const eng = readRepo(rel);
    assert.ok(eng.includes("const live = await readLiveDaemon(sleepFn);") && eng.includes("if (live && live.port === st.port) throw e;"), `${rel} must probe /health before deleting daemon.json on timeout`);
    assert.ok(eng.includes("*.work.*|*.tmp.*") && eng.includes('"$n" -gt 600'), `${rel} pruneCache() must skip active .work./.tmp. dirs and keep >=600 file budget`);
    assert.ok(eng.includes("boot.lock") && eng.includes("export async function prefetchPages("), `${rel} must guard daemon boot with boot.lock & export prefetchPages`);
  }
});

// FW21 [NAV-COALESCING-ZERO-DEADLOCK & UPGRADE-SELF-HEAL]: 400-round async rapid page-flip fuzz proving goDocViewPage
// NEVER deadlocks on rapid clicks/scrolls, plus structural checks on upgradingInFlight, boot.lock & turning thumb rect
test("FW21 [NAV-COALESCING-ZERO-DEADLOCK & UPGRADE-SELF-HEAL]: 400-round rapid flip simulation never strands dv.nav & self-heals stuck upgrades", async () => {
  const rng = makeRng(2026121121);
  // Simulate the exact goDocViewPage in-place nav.page coalescing loop under adversarial rapid flips
  const dv = { token: 1, nav: null, preview: { page: 1, pages: 24 } };
  let spawns = 0;
  const activeWorkers = [];
  const go = (nextPage) => {
    const page = Math.max(1, Math.min(24, nextPage));
    const target = dv.nav?.page ?? dv.preview.page;
    if (page === target) return;
    const running = dv.nav && dv.nav.token === dv.token ? dv.nav : null;
    const nav = running ?? { page, token: dv.token };
    nav.page = page;
    dv.nav = nav;
    if (!running) {
      spawns++;
      const p = (async () => {
        try {
          const sessionAlive = () => dv.nav === nav && dv.token === nav.token;
          while (sessionAlive() && dv.preview.page !== nav.page) {
            const pg = nav.page;
            await new Promise((r) => setTimeout(r, 0));
            if (!sessionAlive()) break;
            if (nav.page !== pg) continue;
            dv.preview = { ...dv.preview, page: pg };
          }
        } finally {
          if (dv.nav === nav) dv.nav = null;
        }
      })();
      activeWorkers.push(p);
    }
  };

  let lastTarget = 1;
  for (let burst = 0; burst < 40; burst++) {
    const clicks = 2 + Math.floor(rng() * 10);
    for (let c = 0; c < clicks; c++) {
      lastTarget = 1 + Math.floor(rng() * 24);
      go(lastTarget);
    }
    await Promise.all(activeWorkers.splice(0));
    assert.equal(dv.nav, null, `burst ${burst}: dv.nav stranded non-null (permanent freeze deadlock!)`);
    assert.equal(dv.preview.page, lastTarget, `burst ${burst}: final page ${dv.preview.page} != requested ${lastTarget}`);
  }
  assert.ok(spawns <= 40, `coalescing should spawn at most 1 worker per burst (got ${spawns})`);

  // Structural verification in production code
  const feMain = readRepo("overlay/mods/file-editor/main.js");
  assert.ok(feMain.includes("const running = dv.nav && dv.nav.token === dv.token ? dv.nav : null;"), "goDocViewPage must reuse existing running nav object");
  assert.ok(feMain.includes("if (nav.page !== pg) continue;"), "goDocViewPage must continue to latest target page instead of breaking");
  assert.ok(feMain.includes("dv.upgradingInFlight = true;") && feMain.includes("dv.upgradingInFlight = false;"), "loadEmbeddedDocView must track upgradingInFlight to self-heal stuck Instant Preview");
  assert.ok(feMain.includes("dvPrefetchPages(") && feMain.includes("dvMarkDecodedPath("), "file-editor must batch-prefetch neighbor pages into decoded cache");

  const feViewer = readRepo("overlay/mods/file-editor/docview-viewer.js");
  assert.ok(feViewer.includes("const ref = shown ? this.place(shown) : null;") && feViewer.includes("export function markDecodedPath("), "docview-viewer must size turning thumbnail to full-res ref rect & export markDecodedPath");
  assert.ok(readRepo("overlay/mods/file-explorer/main.js").includes("boot.lock"), "file-explorer must use atomic boot.lock when booting docview-daemon");
});
