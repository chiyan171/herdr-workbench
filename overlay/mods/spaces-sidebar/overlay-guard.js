// Which of our menus, dialogs and windows are open. Herdr draws them inside its own window, while the native page
// (`herdr-webview`, a WKWebView panel) lies above it: each registers here, so that the page leaves at once and never covers one.

export const OPEN_OVERLAYS_KEY = "herdr.openOverlays";

// Herdr saves shared values, and one that crashed took back none of these. This number is the same in all mods and
// differs in every run of Herdr, so what another run left behind counts for nothing.
export const RUN = globalThis.performance?.timeOrigin || 1;

const orNull = (entries) => (Object.keys(entries).length > 0 ? entries : null);
const entriesOf = (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {});

export function withOverlayOpen(raw, id, entry = RUN) {
  const key = String(id ?? "");
  return orNull({ ...entriesOf(raw), ...(key ? { [key]: entry } : {}) });
}

export function withOverlayClosed(raw, id) {
  const { [String(id ?? "")]: _gone, ...left } = entriesOf(raw);
  return orNull(left);
}

export function enterOverlay(id, sharedFn, setSharedFn, entry = RUN) {
  if (!id || typeof sharedFn !== "function" || typeof setSharedFn !== "function") return;
  try {
    setSharedFn(OPEN_OVERLAYS_KEY, withOverlayOpen(sharedFn(OPEN_OVERLAYS_KEY), id, entry));
  } catch {}
}

export function leaveOverlay(id, sharedFn, setSharedFn) {
  if (!id || typeof sharedFn !== "function" || typeof setSharedFn !== "function") return;
  try {
    setSharedFn(OPEN_OVERLAYS_KEY, withOverlayClosed(sharedFn(OPEN_OVERLAYS_KEY), id));
  } catch {}
}
