// Pure zero-dependency core for Herdr Native Web Viewer (`web-viewer` mod):
// - Deterministic GPUI -> macOS AppKit screen rect geometry & Frame-0 layout estimator
// - Formal visibility state-machine invariant (prevents ghost floating overlays)
// - Engine resolution matrix (native WKWebView -> terminal-browser -> external)
// - URL / local HTML normalization and tab naming

export const WEB_ENGINES = ["auto", "native", "terminal-browser", "external"];
export const TOOLBAR_HEIGHT = 34;

export function normalizeWebEngine(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  return WEB_ENGINES.includes(s) ? s : "auto";
}

export function resolveBuiltinWebEngine({
  platform = "macos",
  enginePref = "auto",
  hasNativeWebView = false,
  hasTerminalBrowser = false,
} = {}) {
  const pref = normalizeWebEngine(enginePref);
  if (pref === "external") return "external";
  if (pref === "terminal-browser") {
    return hasTerminalBrowser ? "terminal-browser" : "external";
  }
  if (pref === "native") {
    if (platform === "macos" && hasNativeWebView) return "web-viewer";
    if (hasTerminalBrowser) return "terminal-browser";
    return "external";
  }
  // "auto": prefer native macOS WKWebView (120 FPS) -> terminal-browser -> external
  if (platform === "macos" && hasNativeWebView) return "web-viewer";
  if (hasTerminalBrowser) return "terminal-browser";
  return "external";
}

export function normalizeWebInput(raw, cwd = "") {
  const s = String(raw ?? "").trim();
  if (!s || /[\0\r\n]/.test(s) || /^(?:javascript|data|vbscript):/i.test(s)) return null;
  if (/^https?:\/\//i.test(s)) return { kind: "url", url: s, file: "" };
  if (/^file:\/\//i.test(s)) {
    try {
      const p = decodeURIComponent(s.replace(/^file:\/\//i, ""));
      return p ? { kind: "file", url: s, file: p } : null;
    } catch {
      return null;
    }
  }
  if (
    /^localhost(?::\d+)?(?:[/?#]|$)/i.test(s)
    || /^\[::1\](?::\d+)?(?:[/?#]|$)/.test(s)
    || /^127\.0\.0\.1(?::\d+)?(?:[/?#]|$)/.test(s)
    || /^0\.0\.0\.0(?::\d+)?(?:[/?#]|$)/.test(s)
    || /^192\.168\.\d{1,3}\.\d{1,3}(?::\d+)?(?:[/?#]|$)/.test(s)
    || /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d+)?(?:[/?#]|$)/.test(s)
    || /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}(?::\d+)?(?:[/?#]|$)/.test(s)
    || /^[a-z0-9-]+\.local(?::\d+)?(?:[/?#]|$)/i.test(s)
    || /^:\d+(?:[/?#]|$)/.test(s)
  ) {
    const clean = s.startsWith(":") ? `localhost${s}` : s;
    return { kind: "url", url: `http://${clean}`, file: "" };
  }
  if (s.startsWith("/") || s.startsWith("~/") || s.startsWith("./") || s.startsWith("../") || /\.html?$/i.test(s)) {
    const abs = s.startsWith("/") || s.startsWith("~/")
      ? s
      : (cwd ? `${String(cwd).replace(/\/+$/, "")}/${s.replace(/^\.\//, "")}` : s);
    return { kind: "file", url: "", file: abs };
  }
  return { kind: "url", url: `https://${s}`, file: "" };
}

export function webTabLabel(target) {
  const s = String(target ?? "").trim();
  if (!s) return "🌐 Web";
  if (s.startsWith("/") || s.startsWith("~/")) {
    return s.split("/").filter(Boolean).pop() || s;
  }
  try {
    const u = new URL(s);
    if (u.protocol === "file:") {
      const p = decodeURIComponent(u.pathname);
      return p.split("/").filter(Boolean).pop() || "HTML";
    }
    const tail = u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "").slice(0, 24) : "";
    return `🌐 ${u.host}${tail}`;
  } catch {
    return `🌐 ${s.replace(/^https?:\/\//i, "").slice(0, 32)}`;
  }
}

function findLayoutNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  if (Array.isArray(node.children)) {
    for (const c of node.children) {
      const hit = findLayoutNode(c, id);
      if (hit) return hit;
    }
  }
  return null;
}

// Deterministic Frame-0 estimator (used before the first pointer move provides exact GPUI e.bounds).
/** Where the stage begins, right of the sidebar. */
export function stageLeft(layoutTree, z) {
  const sidebarNode = findLayoutNode(layoutTree, "sidebar"), leftMarginNode = findLayoutNode(layoutTree, "sheet-left-margin");
  return (sidebarNode?.hidden ? 0 : (Number(sidebarNode?.size?.px) || 268) * z)
    + (leftMarginNode?.hidden ? 0 : (Number(leftMarginNode?.size?.px) || 0) * z) + Math.round(z);
}

export function estimateStageRect({
  exactBounds = null,
  stageSize = null,
  viewportSize = null,
  layoutTree = null,
  uiZoom = 1,
} = {}) {
  const vpW = Number(viewportSize?.width);
  const vpH = Number(viewportSize?.height);
  if (!Number.isFinite(vpW) || !Number.isFinite(vpH) || vpW <= 40 || vpH <= 40) return null;

  // Priority 1: Exact GPUI ElementBounds captured from on_window_mouse_move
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
      return { x: Math.round(cx), y: Math.round(cy), w: Math.round(cw), h: Math.round(ch), vpW: Math.round(vpW), vpH: Math.round(vpH), exact: true };
    }
  }

  // Priority 2: Deterministic layout geometry from on_size_change + layout()
  const sw = Number(stageSize?.width);
  const sh = Number(stageSize?.height);
  if (!Number.isFinite(sw) || !Number.isFinite(sh) || sw <= 20 || sh <= 20) return null;

  const z = Number.isFinite(Number(uiZoom)) && Number(uiZoom) > 0 ? Number(uiZoom) : 1;
  const statusNode = findLayoutNode(layoutTree, "status-row");
  const statusH = statusNode?.hidden ? 0 : (Number(statusNode?.size?.px) || 28) * z;

  const estX = Math.max(0, Math.min(vpW - sw, stageLeft(layoutTree, z)));
  // Bottom of stage sits directly above zoomed status-row (never shifts up into wv-bar)
  const estY = Math.max(0, Math.min(vpH - sh, vpH - statusH - sh));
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

// Formal CoreGraphics -> AppKit coordinate projection (mirrors herdr-webview.swift computePanelFrame)
export function projectStageToAppKit({
  herdrCgBounds,
  stageRect,
  primaryScreenHeight,
} = {}) {
  const bx = Number(herdrCgBounds?.x), by = Number(herdrCgBounds?.y);
  const bw = Number(herdrCgBounds?.width), bh = Number(herdrCgBounds?.height);
  const sh = Number(primaryScreenHeight);
  if (![bx, by, bw, bh, sh].every(Number.isFinite) || bw <= 40 || bh <= 40 || sh <= 0) return null;
  if (!stageRect || ![stageRect.x, stageRect.y, stageRect.w, stageRect.h, stageRect.vpW, stageRect.vpH].every(Number.isFinite)) return null;
  if (stageRect.vpW <= 40 || stageRect.vpH <= 40 || stageRect.w <= 20 || stageRect.h <= 20) return null;

  const sx = bw / stageRect.vpW;
  const sy = bh / stageRect.vpH;
  const cgX = bx + stageRect.x * sx;
  const cgY = by + stageRect.y * sy;
  const w = Math.max(40, Math.min(bw, stageRect.w * sx));
  const h = Math.max(40, Math.min(bh, stageRect.h * sy));
  const appKitY = sh - (cgY + h);
  if (![cgX, appKitY, w, h].every(Number.isFinite)) return null;
  return { x: Math.round(cgX), y: Math.round(appKitY), width: Math.round(w), height: Math.round(h) };
}

// Formal visibility state-machine invariant:
// Live WKWebView is shown IF AND ONLY IF all host/tab/rect/modal preconditions hold.
export function shouldShowLiveWebView({
  isActiveSpace = false,
  isActiveTab = false,
  windowVisible = false,
  hasBlockingOverlay = false,
  hasValidRect = false,
  disposed = false,
} = {}) {
  return Boolean(
    !disposed
    && isActiveSpace
    && isActiveTab
    && windowVisible
    && !hasBlockingOverlay
    && hasValidRect
  );
}

// Capture a live 2x Retina backdrop JPEG only when an active, visible native WebView is being
// temporarily suppressed by an overlay (popup/dialog). Never captures on tab switches, window hides,
// or stacked overlays (reuses existing backdrop instead).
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

export function rectSignature(rect, visible, tabId, appearance = "") {
  if (!rect) return `none|${visible ? 1 : 0}|${tabId}|${appearance}`;
  return `${rect.x},${rect.y},${rect.w},${rect.h},${rect.vpW},${rect.vpH}|${visible ? 1 : 0}|${tabId}|${appearance}`;
}

// Strict multi-tab pane ownership resolver:
// NEVER falls back to an arbitrary background web-viewer pane (fixes multi-tab invisible-panel hijack).
// Only binds an unclaimed pane on the active/focused tab when allowBind is true.
export function resolveOwnPane({
  currentPaneId = "",
  allPanes = [],
  allSpaces = [],
  focusedInfo = null,
  claimedPanes = null,
  ownTabId = "",
  allowBind = false,
} = {}) {
  const panesArr = Array.isArray(allPanes) ? allPanes : [];
  const spacesArr = Array.isArray(allSpaces) ? allSpaces : [];
  const claimed = claimedPanes && typeof claimedPanes === "object" ? claimedPanes : {};
  const activeSp = spacesArr.find((s) => s.active) || null;
  const activeTab = (activeSp?.tabs ?? []).find((t) => t.active) || null;
  const activeTabId = activeTab?.id || focusedInfo?.tab || "";

  let me = currentPaneId ? panesArr.find((p) => p.pane === currentPaneId && p.mod === "web-viewer") : null;
  let boundPaneId = me?.pane || "";

  if (!me && allowBind && activeTabId) {
    const isFree = (p) => !claimed[p.pane] || claimed[p.pane] === ownTabId;
    const candidates = panesArr.filter((p) => p.mod === "web-viewer" && (p.tab === activeTabId || p.focused));
    me = candidates.find((p) => p.tab === activeTabId && p.focused && isFree(p))
      || candidates.find((p) => p.tab === activeTabId && isFree(p))
      || candidates.find((p) => p.focused && isFree(p))
      || null;
    if (me?.pane) boundPaneId = me.pane;
  }

  const myTabId = me?.tab || "";
  const inActiveSpace = Boolean(myTabId && (activeSp?.tabs ?? []).some((t) => t.id === myTabId));
  const isActiveTab = Boolean(myTabId && activeTab?.id === myTabId);
  return { paneId: boundPaneId, myTabId, inActiveSpace, isActiveTab };
}

// Formal macOS WindowServer Z-order invariant (mirrors herdr-webview.swift findHerdrWindow):
// Given front-to-back layer-0 window IDs, panel is buried iff host is visible and panel is missing or behind host.
export function isPanelBuriedBehindHost(layer0WindowIds = [], panelWinId = 0, hostWinId = 0) {
  if (!Array.isArray(layer0WindowIds) || !hostWinId) return false;
  const hostIdx = layer0WindowIds.indexOf(hostWinId);
  if (hostIdx < 0) return false;
  const panelIdx = panelWinId ? layer0WindowIds.indexOf(panelWinId) : -1;
  return panelIdx < 0 || panelIdx > hostIdx;
}

// Formal macOS NSWindow.Level policy (mirrors herdr-webview.swift DOCKED_ACTIVE_LEVEL):
// Level 1 (normal + 1) ONLY while Herdr is frontmost -> zero WindowServer flicker on toolbar clicks,
// and strictly level 0 (.normal) whenever another app is frontmost -> never floats over other apps.
export function desiredPanelWindowLevel({ hostAppActive = false, visible = false } = {}) {
  return visible && hostAppActive ? 1 : 0;
}

// Retry policy for loopback `herdr-webview` daemon HTTP calls (twin guard for proxy HTTP 502/503/504).
export function shouldRetryWebViewDaemonError(err) {
  const msg = String(err?.message ?? err ?? "");
  if (/host task limit/i.test(msg)) return false;
  const st = err?.httpStatus;
  return typeof st !== "number" || st === 401 || st === 403 || st === 502 || st === 503 || st === 504;
}

// Never dedupe against lastSyncSig while another sync is in flight or pending:
// lastSyncSig holds the state BEFORE the in-flight job and would drop a visibility reversal.
export function shouldSkipWebSync({
  forceOpen = false,
  opened = false,
  syncInFlight = false,
  hasPendingSync = false,
  sig = "",
  lastSyncSig = "",
} = {}) {
  return Boolean(!forceOpen && opened && !syncInFlight && !hasPendingSync && sig && sig === lastSyncSig);
}

// Detects visibility/ownership desync between GPUI view and native herdr-webview daemon
// (e.g. after 8s heartbeat failsafe, macOS sleep/wake, Space switch, hide/unhide, or daemon restart).
export function shouldResyncFromDaemonState({
  expectVisible = false,
  ownTabId = "",
  daemonState = null,
} = {}) {
  if (!expectVisible || !ownTabId || !daemonState || typeof daemonState !== "object") return false;
  if (daemonState.exists === false) return true;
  if (typeof daemonState.activeTabId === "string" && daemonState.activeTabId !== ownTabId) return true;
  if (daemonState.desiredVisible === false) return true;
  if (daemonState.panelVisible === false) return true;
  return false;
}
