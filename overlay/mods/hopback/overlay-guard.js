// Shared overlay visibility registry for native macOS WKWebView panels (`web-viewer` & `file-editor`).
// Because Herdr renders GPUI popups/dialogs inside its layer-0 window while `herdr-webview` sits at
// layer 1 (DOCKED_ACTIVE_LEVEL), every open popup/dialog must register its overlay ID here so the
// native panel hides immediately (0ms, zero race on overlay-to-overlay handoff) and never occludes it.

export const OPEN_OVERLAYS_KEY = "herdr.openOverlays";

export function activeOverlayIds(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.keys(raw).filter((k) => Boolean(k) && Boolean(raw[k]));
}

export function hasActiveOverlay(rawOpenOverlays, legacyModalOpen = false) {
  return Boolean(legacyModalOpen) || activeOverlayIds(rawOpenOverlays).length > 0;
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
