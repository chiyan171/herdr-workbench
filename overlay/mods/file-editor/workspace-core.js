// Pure, zero-dependency core for the Unified `Files` Document Workspace:
// - Single outer Herdr tab ("Files") per Space, internal multi-tab strip B for all document types.
// - Unified document classification: text/code/md/csv/svg/image, Office/PDF (docview), local HTML (120 FPS WKWebView).
// - Bounded-memory LRU background tab hibernation (O(1) RAM regardless of tab count, never evicts active/dirty).
// - Zero-ghosting visibility & geometry projection for embedded native WKWebView HTML tabs.

export const DOCVIEW_EXTS = new Set([
  "pdf",
  "doc", "docx", "docm", "dot", "dotx", "rtf", "odt",
  "ppt", "pptx", "pptm", "pps", "ppsx", "odp",
  "xls", "xlsx", "xlsm", "xlsb", "ods",
  "hwp", "hwpx", "hml",
]);

export const SPREADSHEET_EXTS = new Set(["xls", "xlsx", "xlsm", "xlsb", "ods"]);
export const HTML_EXTS = new Set(["html", "htm"]);

export const DEFAULT_LRU_LIMITS = {
  maxWarmText: 8,
  maxWarmDocview: 3,
  maxWarmHtml: 3,
};

// Self-evident per-format layout, alignment, and zoom/width preset SSOT (Mainstream viewer parity).
export const VIEW_PREFS_KEY = "file-editor.viewPrefs.v1";
export const DOC_ZOOM_STEPS = [0.5, 0.75, 0.9, 1.0, 1.25, 1.5, 1.75, 2.0];
export const IMAGE_ZOOM_STEPS = [0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 3.0];
export const HTML_ZOOM_STEPS = [0.75, 0.9, 1.0, 1.1, 1.25, 1.5];
export const MARKDOWN_WIDTH_PRESETS = {
  comfort: { id: "comfort", label: "舒适", maxW: 1000, minW: 860, maxCapW: 1120, ratio: 0.74, align: "center" },
  wide: { id: "wide", label: "宽幅", maxW: 1440, minW: 1180, maxCapW: 1760, ratio: 0.90, align: "center" },
  full: { id: "full", label: "铺满", maxW: null, ratio: 1.0, align: "left" },
};
export const FORMAT_VIEW_POLICIES = {
  "portrait-doc": { align: "center", defaultMode: "auto", presets: ["fit-page", "fit-width", "actual"] },
  "landscape-doc": { align: "center", defaultMode: "fit-page", presets: ["fit-page", "fit-width", "actual"] },
  sheet: { align: "left", defaultMode: "fill", presets: [] },
  code: { align: "left", defaultMode: "fill", presets: ["wrap"] },
  markdown: { align: "center", defaultMode: "wide", presets: ["comfort", "wide", "full"] },
  image: { align: "center", defaultMode: "fit-auto", presets: ["fit-auto", "actual"] },
  html: { align: "fill", defaultMode: "fill", presets: HTML_ZOOM_STEPS },
};

export function normalizeViewPrefs(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  const validDoc = (v, fb) => (["auto", "fit-page", "fit-width", "actual"].includes(v) ? v : fb);
  return {
    portraitDocMode: validDoc(o.portraitDocMode, "auto"),
    landscapeDocMode: validDoc(o.landscapeDocMode, "fit-page"),
    markdownWidth: Object.hasOwn(MARKDOWN_WIDTH_PRESETS, o.markdownWidth) ? o.markdownWidth : "wide",
    imageMode: o.imageMode === "actual" ? "actual" : "fit-auto",
  };
}

export function classifyDocOrientation(layer) {
  const w = Number(layer?.width), h = Number(layer?.height);
  if (!(w > 0) || !(h > 0)) return "portrait-doc";
  return w > h * 1.05 ? "landscape-doc" : "portrait-doc";
}

// Compute self-evident initial scale for PDF / Word / PPT pages:
// - Landscape / slides: fit full page cleanly (<= 1.6x) so entire slide is visible without clipping.
// - Portrait paper (A4/Letter PDF & Word): smart comfortable reading width (~80% canvas, clamped [760, 1180]px,
//   <= 1.5x so low-DPI pages never look blurry, and >= fitPage so portrait pages never shrink into postage stamps).
export function computeDocInitialScale(box, layer, { mode = "auto", orientation = null } = {}) {
  const bw = Number(box?.width), bh = Number(box?.height);
  const lw = Number(layer?.width), lh = Number(layer?.height);
  if (!(bw > 0) || !(bh > 0) || !(lw > 0) || !(lh > 0)) {
    return { scale: 1, mode: "fit-page", orientation: "portrait-doc", align: "center" };
  }
  const orient = orientation || classifyDocOrientation(layer);
  const padW = Math.max(40, bw - 32);
  const padH = Math.max(40, bh - 20);
  const fitPage = Math.max(0.1, Math.min(padW / lw, padH / lh, 1.6));
  const fitWidth = Math.max(0.1, Math.min(padW / lw, 2.0));
  const comfortW = Math.min(padW, Math.max(760, Math.min(1180, bw * 0.80)));
  const fitComfort = Math.max(fitPage, Math.min(comfortW / lw, 1.5));

  let scale;
  let effectiveMode = mode;
  if (mode === "fit-page") {
    scale = fitPage;
  } else if (mode === "fit-width") {
    scale = fitWidth;
  } else if (mode === "actual") {
    scale = 1.0;
  } else if (orient === "landscape-doc") {
    scale = fitPage;
    effectiveMode = "fit-page";
  } else {
    scale = fitComfort;
    effectiveMode = "fit-width";
  }
  return { scale: Math.max(0.1, Math.min(32, scale)), mode: effectiveMode, orientation: orient, align: "center" };
}

// Compute self-evident scale for raster images & SVGs:
// Hard upper cap of 1.0x in `fit-auto` mode guarantees small logos/icons NEVER blow up pixelated!
export function computeImageScale(box, media, { mode = "fit-auto", customScale = null } = {}) {
  const bw = Number(box?.width), bh = Number(box?.height);
  const mw = Number(media?.displayWidth || media?.width);
  const mh = Number(media?.displayHeight || media?.height);
  if (!(mw > 0) || !(mh > 0)) return { scale: 1, width: 1, height: 1, overflow: false, align: "center" };
  const availW = bw > 40 ? bw - 32 : mw;
  const availH = bh > 40 ? bh - 32 : mh;
  const fitAuto = Math.max(0.05, Math.min(availW / mw, availH / mh, 1.0));
  let scale = fitAuto;
  if (mode === "actual") scale = 1.0;
  else if (mode === "custom" && Number.isFinite(Number(customScale)) && Number(customScale) > 0) {
    scale = Math.max(0.1, Math.min(4.0, Number(customScale)));
  }
  const width = Math.max(1, Math.round(mw * scale));
  const height = Math.max(1, Math.round(mh * scale));
  return { scale, width, height, overflow: width > availW + 2 || height > availH + 2, align: "center" };
}

export function stepZoomPreset(current, dir, steps = DOC_ZOOM_STEPS) {
  const cur = Number.isFinite(Number(current)) && Number(current) > 0 ? Number(current) : 1.0;
  const arr = Array.isArray(steps) && steps.length ? steps : DOC_ZOOM_STEPS;
  if (dir > 0) {
    for (let i = 0; i < arr.length; i++) if (arr[i] > cur + 0.025) return arr[i];
    return arr[arr.length - 1];
  }
  for (let i = arr.length - 1; i >= 0; i--) if (arr[i] < cur - 0.025) return arr[i];
  return arr[0];
}

export function resolveMarkdownLayout(mode) {
  return MARKDOWN_WIDTH_PRESETS[mode] ?? MARKDOWN_WIDTH_PRESETS.wide;
}

export function computeMarkdownFrameWidth(mode, viewportWidth = 0) {
  const preset = resolveMarkdownLayout(mode);
  if (!preset.maxW) return null;
  const vw = Number(viewportWidth);
  if (!(vw > 0)) return preset.maxW;
  const usable = Math.max(320, vw - 48);
  const target = Math.max(
    preset.minW ?? preset.maxW,
    Math.min(preset.maxCapW ?? preset.maxW, Math.round(vw * (preset.ratio ?? 0.85))),
  );
  return Math.min(usable, target);
}

export function computeMarkdownDiagramMaxWidth(mode, viewportWidth = 0, frameWidth = null) {
  const vw = Number(viewportWidth);
  const fw = Number(frameWidth);
  if (vw > 0) {
    const breakout = Math.max(320, Math.min(vw - 48, 1760));
    return fw > 0 ? Math.max(fw, breakout) : breakout;
  }
  return fw > 0 ? Math.max(fw, 1160) : 1440;
}

export function fileExt(filePath) {
  const base = String(filePath ?? "").split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

// Classify how a file should open inside the unified Files workspace tab strip B:
// - "docview": PDF / Word / PPT / Excel / RTF / ODT / HWP (rendered via docview-daemon / herdr-docrender)
// - "native-html": local .html/.htm when built-in native WebView is allowed (120 FPS Metal WKWebView docked inside B)
// - "external-html": local .html/.htm when user explicitly configured web.openPolicy/engine === "external"
// - "text": code, Markdown, CSV/TSV, SVG, images, remote HTML, or forceEditor=true
export function classifyWorkspaceDoc(
  filePath,
  { on = null, forceEditor = false, webOpenPolicy = "builtin", webEngine = "auto", platform = "macos" } = {},
) {
  const ext = fileExt(filePath);
  if (!forceEditor && DOCVIEW_EXTS.has(ext)) return "docview";
  if (!forceEditor && HTML_EXTS.has(ext)) {
    if (!on && (webOpenPolicy === "external" || webEngine === "external")) return "external-html";
    if (platform === "macos" && webEngine !== "external" && webEngine !== "terminal-browser") return "native-html";
  }
  return "text";
}

// Categorize a doc into its LRU memory pool.
export function docMemoryPool(doc) {
  if (!doc || doc.of) return "none";
  if (doc.workspaceKind === "docview") return "docview";
  if (doc.workspaceKind === "native-html") return "html";
  return "text";
}

// Determine if a doc currently holds heavy in-memory resources worth hibernating when in background.
export function isDocWarm(doc) {
  if (!doc || doc.hibernated || doc.of) return false;
  if (doc.workspaceKind === "docview") return Boolean(doc.dv || doc.docview);
  if (doc.workspaceKind === "native-html") return Boolean(doc.wvOpened);
  return Boolean(doc.state || doc.media || doc.markdownPreview || doc.csv || (typeof doc.fullText === "string" && doc.fullText.length > 0));
}

// Pure O(N log N) LRU background tab eviction planner.
// Guarantees:
//   1) Active visible docs (`activeIds`) are NEVER evicted.
//   2) Unsaved dirty / saving docs are NEVER evicted.
//   3) Abandoned background loading/upgrading docview tabs ARE evictable once over cap so stale jobs never leak.
//   4) Each memory pool stays strictly <= its configured cap (`maxWarmText`, `maxWarmDocview`, `maxWarmHtml`).
//   5) Least-recently-used (`lastActiveAt` ascending) background docs are evicted first.
export function planLruEvictions(docs, activeIds, limits = DEFAULT_LRU_LIMITS) {
  const list = Array.isArray(docs) ? docs : [];
  const active = activeIds instanceof Set ? activeIds : new Set(activeIds ?? []);
  const caps = {
    text: Math.max(1, Number(limits?.maxWarmText) || DEFAULT_LRU_LIMITS.maxWarmText),
    docview: Math.max(1, Number(limits?.maxWarmDocview) || DEFAULT_LRU_LIMITS.maxWarmDocview),
    html: Math.max(1, Number(limits?.maxWarmHtml) || DEFAULT_LRU_LIMITS.maxWarmHtml),
  };

  const pools = { text: [], docview: [], html: [] };
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    if (!isDocWarm(d)) continue;
    const pool = docMemoryPool(d);
    if (!pools[pool]) continue;
    const protectedDoc = Boolean(
      active.has(d.id)
      || d.dirty
      || d.csvEdit?.changed
      || d.saving,
    );
    pools[pool].push({ doc: d, protectedDoc, ts: Number(d.lastActiveAt) || 0, idx: i });
  }

  const evict = [];
  for (const poolName of ["text", "docview", "html"]) {
    const bucket = pools[poolName];
    const cap = caps[poolName];
    if (bucket.length <= cap) continue;
    const excess = bucket.length - cap;
    const evictable = bucket
      .filter((x) => !x.protectedDoc)
      .sort((a, b) => (a.ts - b.ts) || (a.idx - b.idx));
    const take = Math.min(excess, evictable.length);
    for (let i = 0; i < take; i++) evict.push(evictable[i].doc);
  }
  return evict;
}

// Compute compact memory stats for the workspace status bar.
// Invariant: active + hibernated === total ALWAYS (every non-hibernated tab counts as active, even while loading/mounting).
export function summarizeWorkspaceMemory(docs) {
  const list = Array.isArray(docs) ? docs.filter((d) => d && !d.of) : [];
  let warm = 0;
  let hibernated = 0;
  let dirty = 0;
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    if (d.dirty || d.csvEdit?.changed) dirty++;
    if (d.hibernated) hibernated++;
    else if (isDocWarm(d)) warm++;
  }
  const active = list.length - hibernated;
  return { total: list.length, active, warm, hibernated, dirty };
}

// Strict tab ownership resolver for `file-editor` instances across multiple Spaces.
// Fixes the blank-WKWebView bug where focus sits in a dock sidebar (`wide-files` / `file-explorer`,
// so `focused()?.tab` is null) and `this.tab` stayed null forever, keeping `isHostTabActive = false`.
export function resolveFileEditorTab({
  currentTabId = null,
  currentSpaceId = null,
  initWorkspace = null,
  allPanes = [],
  allSpaces = [],
  focusedInfo = null,
  claimedTabs = null,
  ownEditorId = "",
  allowBind = false,
  modName = "file-editor",
} = {}) {
  const panesArr = Array.isArray(allPanes) ? allPanes : [];
  const spacesArr = Array.isArray(allSpaces) ? allSpaces : [];
  const claimed = claimedTabs && typeof claimedTabs === "object" ? claimedTabs : {};
  const isFree = (tid) => Boolean(tid) && (!claimed[tid] || claimed[tid] === ownEditorId);
  const hasEditorPane = (tid) => Boolean(tid) && panesArr.some((p) => p && p.tab === tid && p.mod === modName);
  const spaceOfTab = (tid) => (tid ? spacesArr.find((s) => Array.isArray(s?.tabs) && s.tabs.some((t) => t?.id === tid)) ?? null : null);

  let tabId = currentTabId && hasEditorPane(currentTabId) ? currentTabId : null;
  let ownerSpace = spaceOfTab(tabId);

  const activeSp = spacesArr.find((s) => s?.active) ?? null;
  const activeTabId = activeSp?.tabs?.find((t) => t?.active)?.id ?? focusedInfo?.tab ?? null;

  if (!tabId && allowBind) {
    // 1. Focused tab if it is an unclaimed file-editor tab
    if (focusedInfo?.tab && hasEditorPane(focusedInfo.tab) && isFree(focusedInfo.tab)) {
      tabId = focusedInfo.tab;
    }
    // 2. Active tab of active Space (works even when focus is in wide-files-panel / file-explorer dock!)
    if (!tabId && activeTabId && hasEditorPane(activeTabId) && isFree(activeTabId)) {
      const targetSp = initWorkspace || null;
      if (!targetSp || activeSp?.id === targetSp) {
        tabId = activeTabId;
      }
    }
    // 3. Unique unclaimed file-editor tab in declared workspace Space
    if (!tabId && (initWorkspace || currentSpaceId)) {
      const spId = initWorkspace || currentSpaceId;
      const sp = spacesArr.find((s) => s?.id === spId) ?? null;
      const hit = (sp?.tabs ?? []).find((t) => t?.id && hasEditorPane(t.id) && isFree(t.id));
      if (hit) tabId = hit.id;
    }
    ownerSpace = spaceOfTab(tabId);
  }

  const spaceId = ownerSpace?.id || initWorkspace || currentSpaceId || activeSp?.id || null;
  const isHostTabActive = Boolean(tabId && activeSp && activeTabId === tabId);
  return { tabId, spaceId, isHostTabActive };
}

// Guard against daemon restart / slot eviction returning another active tab's state on `/sync`.
export function needsHtmlReopenFromSync(res, expectedTabId) {
  if (!expectedTabId) return false;
  if (!res || res.exists === false) return true;
  if (typeof res.tabId === "string" && res.tabId && res.tabId !== expectedTabId) return true;
  return false;
}

// Heartbeat cadence vs herdr-webview.swift's 8.0s orphan-panel auto-hide failsafe.
export const WV_HEARTBEAT_INTERVAL_MS = 1200;
export const WV_FAILSAFE_TIMEOUT_MS = 8000;

export function shouldSendWebViewHeartbeat({
  visible = false,
  activeTabId = null,
  lastHeartbeatAt = 0,
  now = Date.now(),
  intervalMs = WV_HEARTBEAT_INTERVAL_MS,
} = {}) {
  return Boolean(visible && activeTabId && (now - Number(lastHeartbeatAt || 0)) >= intervalMs);
}

// Retry policy for loopback `herdr-webview` daemon HTTP calls:
// Local system HTTP proxies (e.g. Clash/FlClash on 127.0.0.1:7897) translate ECONNREFUSED on a dead
// cached daemon port into HTTP 502/503/504! Treat transport errors, 401/403 (stale token), and 5xx
// as dead-daemon signals that MUST evict `shared("web.daemon")` and reboot `herdr-webview`.
export function shouldRetryWebViewDaemonError(err) {
  const msg = String(err?.message ?? err ?? "");
  if (/host task limit/i.test(msg)) return false;
  const st = err?.httpStatus;
  return typeof st !== "number" || st === 401 || st === 403 || st === 502 || st === 503 || st === 504;
}

// Pure visibility gate for embedded native WKWebView HTML tabs inside `file-editor`.
// Prevents ANY floating WKWebView ghosting when switching B tabs, editing HTML source,
// switching away from the `Files` outer tab A, opening modals, or hiding Herdr.
export function shouldShowEmbeddedWebView({
  isHostTabActive = false,
  hasActiveHtmlDoc = false,
  isHtmlSourceMode = false,
  appVisible = true,
  modalOpen = false,
  hasOverlay = false,
  hasValidRect = false,
} = {}) {
  return Boolean(
    isHostTabActive
    && hasActiveHtmlDoc
    && !isHtmlSourceMode
    && appVisible
    && !modalOpen
    && !hasOverlay
    && hasValidRect,
  );
}

export function shouldCaptureOverlayBackdrop({
  isActive = false,
  windowVisible = true,
  hiddenByOverlay = false,
  hasValidRect = false,
  panelOpened = false,
  alreadyHasBackdrop = false,
  disposed = false,
} = {}) {
  return Boolean(
    !disposed
    && isActive
    && windowVisible
    && hiddenByOverlay
    && hasValidRect
    && panelOpened
    && !alreadyHasBackdrop
  );
}

// Compute exact stage rectangle (window-relative logical points) for an embedded HTML tab
// inside the unified `Files` workspace pane (accounting for left sidebar, wide file tree,
// split-pane side offset, outer tab strip A, inner tab strip B, and HTML mini-toolbar).
// Compute exact stage rectangle matching `herdr-webview.swift` ({ x, y, w, h, vpW, vpH, exact })
// directly mirrors `web-viewer/core.js` `estimateStageRect` + adds `wide-files-panel` left offset
// and `file-editor` bottom 24px status bar so the native 120 FPS WKWebView fills 100% of its stage
// at every UI zoom (0.8 / 1.0 / 1.25) and every dragged sidebar width (200..680px).
export function computeEmbeddedHtmlRect({
  exactBounds = null,
  stageSize = null,
  viewport = null,
  layoutRoot = null,
  uiZoom = 1,
  sideOffsetX = 0,
  bottomStatusPx = 24,
} = {}) {
  const vpW = Number(viewport?.width);
  const vpH = Number(viewport?.height);
  if (!Number.isFinite(vpW) || !Number.isFinite(vpH) || vpW <= 40 || vpH <= 40) return null;

  // Priority 1: Exact GPUI ElementBounds captured from stage's on_window_mouse_move
  if (exactBounds && typeof exactBounds === "object") {
    const x = Number(exactBounds.x);
    const y = Number(exactBounds.y);
    const w = Number(exactBounds.width);
    const h = Number(exactBounds.height);
    if (
      Number.isFinite(x) && Number.isFinite(y)
      && Number.isFinite(w) && Number.isFinite(h)
      && w > 20 && h > 20
      && x >= -2 && y >= -2
      && x < vpW && y < vpH
    ) {
      const cx = Math.max(0, Math.min(vpW - 20, x));
      const cy = Math.max(0, Math.min(vpH - 20, y));
      const cw = Math.max(20, Math.min(vpW - cx, w));
      const ch = Math.max(20, Math.min(vpH - cy, h));
      return {
        x: Math.round(cx),
        y: Math.round(cy),
        w: Math.round(cw),
        h: Math.round(ch),
        vpW: Math.round(vpW),
        vpH: Math.round(vpH),
        exact: true,
      };
    }
  }

  // Priority 2: Frame-0 deterministic layout geometry from stage's on_size_change (already viewport px!)
  const sw = Number(stageSize?.width);
  const sh = Number(stageSize?.height);
  if (!Number.isFinite(sw) || !Number.isFinite(sh) || sw <= 20 || sh <= 20) return null;

  const findById = (node, id) => {
    if (!node || typeof node !== "object") return null;
    if (node.id === id) return node;
    for (const c of node.children ?? []) {
      const hit = findById(c, id);
      if (hit) return hit;
    }
    return null;
  };
  const z = Number.isFinite(Number(uiZoom)) && Number(uiZoom) > 0.2 ? Number(uiZoom) : 1;
  const pxOf = (id, fallback) => {
    const node = findById(layoutRoot, id);
    if (!node || node.hidden) return 0;
    const raw = Number(node.size?.px);
    return (Number.isFinite(raw) ? raw : fallback) * z;
  };

  const sidebarW = pxOf("sidebar", 268);
  const leftMargin = pxOf("sheet-left-margin", 0);
  const wideFilesW = pxOf("wide-files-panel", 0);
  const statusH = pxOf("status-row", 28);
  const editorStatusH = Math.max(0, Number(bottomStatusPx) || 0) * z;
  const splitOffX = Math.max(0, Number(sideOffsetX) || 0) * z;
  const dividerPx = wideFilesW > 0 ? Math.round(z) : 0;

  const estX = Math.max(0, Math.min(vpW - sw, sidebarW + leftMargin + wideFilesW + dividerPx + splitOffX + Math.round(z)));
  // Bottom of HTML stage sits directly above file-editor's status bar + Herdr's status-row
  const estY = Math.max(0, Math.min(vpH - sh, vpH - statusH - editorStatusH - sh));
  return {
    x: Math.round(estX),
    y: Math.round(estY),
    w: Math.round(Math.min(vpW - estX, sw)),
    h: Math.round(Math.min(vpH - estY, sh)),
    vpW: Math.round(vpW),
    vpH: Math.round(vpH),
    exact: false,
  };
}

export function embeddedWebViewSignature(rect, visible, tabId, appearance = "") {
  if (!rect) return `none|${visible ? 1 : 0}|${tabId || ""}|${appearance}`;
  return `${rect.x},${rect.y},${rect.w},${rect.h},${rect.vpW},${rect.vpH}|${visible ? 1 : 0}|${tabId || ""}|${appearance}`;
}

// Pure multi-HTML switch planner: guarantees old active WKWebView is explicitly hidden before
// activating a different HTML tabId (prevents cross-tab HTML content mix-up).
export function planHtmlSwitchSync({ prevTabId = null, nextTabId = null, visible = false } = {}) {
  const ops = [];
  if (!visible) {
    if (prevTabId) ops.push({ op: "hide", tabId: prevTabId });
    else if (nextTabId) ops.push({ op: "hide", tabId: nextTabId });
    return ops;
  }
  if (!nextTabId) {
    if (prevTabId) ops.push({ op: "hide", tabId: prevTabId });
    return ops;
  }
  if (prevTabId && prevTabId !== nextTabId) {
    ops.push({ op: "hide", tabId: prevTabId });
  }
  ops.push({ op: "show", tabId: nextTabId, activeTabId: nextTabId });
  return ops;
}

// Single-outer-tab routing decision used by all callers (file-explorer, go-to-file, project-search,
// editor-links, git-panel, link-router): guarantees at most ONE `Files` outer tab A per Space.
export function decideWorkspaceFileOpen({
  spaceId = "",
  existingWorkspaceTabId = null,
  pendingCreatedAt = 0,
  now = Date.now(),
  dedupeMs = 1500,
} = {}) {
  if (!spaceId) return { action: "noop" };
  if (existingWorkspaceTabId) {
    return { action: "reuse", tabId: existingWorkspaceTabId };
  }
  if (pendingCreatedAt > 0 && now - pendingCreatedAt < dedupeMs) {
    return { action: "queue" };
  }
  return { action: "create", tabName: "Files", mod: "file-editor" };
}

// Adaptive max width for tab chips so high tab counts keep more tabs visible simultaneously.
export function tabChipMaxWidth(tabCount) {
  const n = Number(tabCount) || 0;
  return n > 10 ? 156 : 192;
}

// Deterministic target child index for horizontal tab strip scrolling (`ScrollHandle.scroll_to_item`)
// driven by ‹ / › buttons or vertical mouse-wheel translation.
// Guarantees output is strictly within [0, count - 1] (or -1 when count <= 0).
export function computeTabStripScrollTarget({
  count = 0,
  activeIndex = 0,
  offsetX = 0,
  viewportW = 0,
  contentW = 0,
  dir = 1,
  stepItems = 3,
} = {}) {
  const n = Math.floor(Number(count) || 0);
  if (n <= 0) return -1;
  if (n === 1) return 0;
  const d = Number(dir) < 0 ? -1 : 1;
  const step = Math.max(1, Math.floor(Number(stepItems) || 1));
  const ox = Math.max(0, Number.isFinite(Number(offsetX)) ? Number(offsetX) : 0);
  const vw = Math.max(0, Number.isFinite(Number(viewportW)) ? Number(viewportW) : 0);
  const cw = Math.max(0, Number.isFinite(Number(contentW)) ? Number(contentW) : 0);
  const clamp = (idx) => Math.max(0, Math.min(n - 1, idx));

  if (vw > 0 && cw > vw + 1) {
    const avgW = Math.max(40, cw / n);
    const firstVis = Math.floor(ox / avgW);
    const lastVis = Math.min(n - 1, Math.floor((ox + vw - 1) / avgW));
    if (d < 0) return clamp(firstVis - step);
    return clamp(lastVis + step);
  }
  const baseIdx = clamp(Math.floor(Number(activeIndex) || 0));
  return clamp(baseIdx + d * step);
}

// Pure bulk tab-manager action planner (never closes pinned, active, dirty, or saving tabs on close-hibernated).
export function planTabManagerAction(docs, { activeId = null, action = "" } = {}) {
  const list = Array.isArray(docs) ? docs : [];
  if (action === "close-hibernated") {
    return list.filter((d) => (
      d && !d.of && d.hibernated && !d.pinned && d.id !== activeId && !d.dirty && !d.csvEdit?.changed && !d.saving
    ));
  }
  if (action === "close-all") {
    return list.filter((d) => d && !d.pinned);
  }
  if (action === "close-others") {
    return list.filter((d) => d && !d.pinned && d.id !== activeId);
  }
  return [];
}
