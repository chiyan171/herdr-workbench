// Shared overlay visibility registry for native macOS WKWebView panels (`web-viewer` & `file-editor`).
// Because Herdr renders GPUI popups/dialogs inside its layer-0 window while `herdr-webview` sits at
// layer 1 (DOCKED_ACTIVE_LEVEL), every open popup/dialog must register its overlay ID here so the
// native panel hides immediately (0ms, zero race on overlay-to-overlay handoff) and never occludes it.

export const OPEN_OVERLAYS_KEY = "herdr.openOverlays";
export const WEB_PANEL_LIVE_KEY = "web.panelLive";
export const OVERLAY_PREP_KEY = "herdr.overlayPrep";
export const OVERLAY_PREP_ACK_KEY = "herdr.overlayPrepAck";
export const WEB_PANEL_LIVE_MAX_AGE_MS = 15000;
export const OVERLAY_PREP_MAX_AGE_MS = 1000;
export const OVERLAY_PREP_TIMEOUT_MS = 220;

let prepSeq = 0;
let prepInFlightReq = null;

export function activeOverlayIds(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.keys(raw).filter((k) => Boolean(k) && Boolean(raw[k]));
}

export function hasActiveOverlay(rawOpenOverlays, legacyModalOpen = false) {
  return Boolean(legacyModalOpen) || activeOverlayIds(rawOpenOverlays).length > 0;
}

export function isWebPanelLive(raw, now = Date.now(), maxAgeMs = WEB_PANEL_LIVE_MAX_AGE_MS) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  if (!raw.host || !raw.tabId) return false;
  const at = Number(raw.at);
  return Number.isFinite(at) && at > 0 && now - at <= maxAgeMs;
}

export function isOverlayPrepPending(raw, now = Date.now(), maxAgeMs = OVERLAY_PREP_MAX_AGE_MS) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  if (!raw.reqId || typeof raw.reqId !== "string") return false;
  const at = Number(raw.at);
  return Number.isFinite(at) && at > 0 && now - at <= maxAgeMs;
}

export function prepAckIdForHost(raw, host, tabId, now = Date.now(), maxAgeMs = OVERLAY_PREP_MAX_AGE_MS) {
  if (!isOverlayPrepPending(raw, now, maxAgeMs)) return null;
  if (raw.host && raw.host !== host) return null;
  if (raw.tabId && raw.tabId !== tabId) return null;
  return raw.reqId;
}

export function setWebPanelLive(host, tabId, setSharedFn, now = Date.now()) {
  if (!host || !tabId || typeof setSharedFn !== "function") return;
  try {
    setSharedFn(WEB_PANEL_LIVE_KEY, { host, tabId, at: Number(now) || Date.now() });
  } catch {}
}

export function clearWebPanelLive(host, tabId, sharedFn, setSharedFn) {
  if (typeof sharedFn !== "function" || typeof setSharedFn !== "function") return;
  try {
    const cur = sharedFn(WEB_PANEL_LIVE_KEY);
    if (!cur || typeof cur !== "object") return;
    if (host && cur.host !== host) return;
    if (tabId && cur.tabId !== tabId) return;
    setSharedFn(WEB_PANEL_LIVE_KEY, null);
  } catch {}
}

export function ackOverlayPrep(reqId, host, setSharedFn, ok = true, now = Date.now()) {
  if (!reqId || typeof setSharedFn !== "function") return;
  try {
    setSharedFn(OVERLAY_PREP_ACK_KEY, { reqId, host: host || "", at: Number(now) || Date.now(), ok: Boolean(ok) });
  } catch {}
}

// Pre-hide gate: prevents "图一 → 图二" popup occlusion behind a live native WKWebView NSPanel.
// Fast path (no live native panel): opens synchronously at 0ms with zero IPC.
// Live panel path: requests capture -> commit -> orderOut -> ACK BEFORE calling openOverlay(),
// keeping the live webpage intact until the popup renders directly in its final complete state.
export function openOverlayAfterWebViewHide(spec, ctx = {}) {
  const {
    cx,
    shared: sharedFn,
    setShared: setSharedFn,
    openOverlay: openFn,
    timeoutMs = OVERLAY_PREP_TIMEOUT_MS,
    pollMs = 8,
    now = Date.now,
  } = ctx;
  if (typeof openFn !== "function") return null;
  if (typeof sharedFn !== "function" || typeof setSharedFn !== "function" || !cx?.spawn || !cx?.sleep) {
    return openFn(spec);
  }
  const live = sharedFn(WEB_PANEL_LIVE_KEY);
  if (!isWebPanelLive(live, now())) {
    return openFn(spec);
  }
  if (prepInFlightReq) return null;
  const reqId = `prep-${now()}-${++prepSeq}`;
  prepInFlightReq = reqId;
  try {
    setSharedFn(OVERLAY_PREP_KEY, { reqId, at: now(), host: live.host, tabId: live.tabId });
  } catch {
    prepInFlightReq = null;
    return openFn(spec);
  }
  cx.spawn(async (spawnCx) => {
    const startAt = now();
    const sleepFn = (ms) => (spawnCx?.sleep ? spawnCx.sleep(ms) : cx.sleep(ms));
    try {
      while (now() - startAt < timeoutMs) {
        const ack = sharedFn(OVERLAY_PREP_ACK_KEY);
        if (ack && typeof ack === "object" && ack.reqId === reqId) break;
        await sleepFn(pollMs);
      }
    } finally {
      if (prepInFlightReq === reqId) prepInFlightReq = null;
    }
    try {
      openFn(spec);
      // Keep OVERLAY_PREP_KEY alive until the popup's init() registers OPEN_OVERLAYS_KEY (zero 1-frame flash back)
      const handoffStart = now();
      while (now() - handoffStart < 120) {
        if (hasActiveOverlay(sharedFn(OPEN_OVERLAYS_KEY), false)) break;
        await sleepFn(pollMs);
      }
    } finally {
      try {
        if (sharedFn(OVERLAY_PREP_KEY)?.reqId === reqId) {
          setSharedFn(OVERLAY_PREP_KEY, null);
        }
      } catch {}
    }
  });
  return null;
}

export function withOverlayOpen(raw, id, now = Date.now()) {
  const base = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const key = String(id ?? "");
  if (!key) return activeOverlayIds(base).length > 0 ? base : null;
  return { ...base, [key]: Number(now) || 1 };
}

export function withOverlayClosed(raw, id) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const key = String(id ?? "");
  if (!key || !(key in raw)) return activeOverlayIds(raw).length > 0 ? raw : null;
  const next = { ...raw };
  delete next[key];
  return activeOverlayIds(next).length > 0 ? next : null;
}

export function enterOverlay(id, sharedFn, setSharedFn) {
  if (!id || typeof sharedFn !== "function" || typeof setSharedFn !== "function") return;
  try {
    setSharedFn(OPEN_OVERLAYS_KEY, withOverlayOpen(sharedFn(OPEN_OVERLAYS_KEY), id));
  } catch {}
}

export function leaveOverlay(id, sharedFn, setSharedFn) {
  if (!id || typeof sharedFn !== "function" || typeof setSharedFn !== "function") return;
  try {
    setSharedFn(OPEN_OVERLAYS_KEY, withOverlayClosed(sharedFn(OPEN_OVERLAYS_KEY), id));
  } catch {}
}
