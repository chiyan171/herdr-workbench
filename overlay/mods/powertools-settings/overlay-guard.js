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
export const OVERLAY_PREP_TIMEOUT_MS = 60;

// Herdr saves shared values, and one that crashed took back none of these. This number is the same in all mods and
// differs in every run of Herdr, so what another run left behind counts for nothing.
export const RUN = globalThis.performance?.timeOrigin || 1;

let prepSeq = 0;
let prep = null; // the request under way: { reqId, at, asked: the overlays that wait for it }

const isEntry = (v) => v === RUN || v?.run === RUN;
const meet = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
/** Is it a window of ours that lies beside the page, which has the place `stage`? */
const isBeside = (v, stage) => Boolean(v?.rect && stage) && !meet(v.rect, stage);

export function activeOverlayIds(raw, stage = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.keys(raw).filter((k) => Boolean(k) && isEntry(raw[k]) && !isBeside(raw[k], stage));
}

export function hasActiveOverlay(rawOpenOverlays, stage = null) {
  return activeOverlayIds(rawOpenOverlays, stage).length > 0;
}

/** The mods whose small window is open beside the page: the host sees only their names in Herdr's list of overlays. */
export function modsBeside(raw, stage) {
  return activeOverlayIds(raw).filter((id) => isBeside(raw[id], stage)).map((id) => raw[id].mod).sort();
}

export function isWebPanelLive(raw, now = Date.now(), maxAgeMs = WEB_PANEL_LIVE_MAX_AGE_MS) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.run !== RUN) return false;
  if (!raw.host || !raw.tabId) return false;
  const at = Number(raw.at);
  return Number.isFinite(at) && at > 0 && now - at <= maxAgeMs;
}

export function isOverlayPrepPending(raw, now = Date.now(), maxAgeMs = OVERLAY_PREP_MAX_AGE_MS) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.run !== RUN) return false;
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
    setSharedFn(WEB_PANEL_LIVE_KEY, { host, tabId, at: Number(now) || Date.now(), run: RUN });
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

// Opens a menu or a dialog over a page that has left already, so that nobody sees half a menu under the page.
// Without a page it opens at once. Else the tab of the page puts a picture in its place, hides it and says so
// (OVERLAY_PREP_ACK_KEY); after `timeoutMs` the menu opens in any case, and the host hides the page when it sees it.
export function openOverlayAfterWebViewHide(spec, ctx = {}) {
  const {
    cx,
    shared: sharedFn,
    setShared: setSharedFn,
    openOverlay: openFn,
    timeoutMs = OVERLAY_PREP_TIMEOUT_MS,
    pollMs = 4,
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
  // One that is older than the wait belongs to a task that has ended, also when it was dropped with its view.
  if (!prep || now() - prep.at >= timeoutMs) {
    prep = { reqId: `prep-${now()}-${++prepSeq}`, at: now(), asked: new Set() };
    try {
      setSharedFn(OVERLAY_PREP_KEY, { reqId: prep.reqId, at: prep.at, host: live.host, tabId: live.tabId, run: RUN });
    } catch {
      prep = null;
      return openFn(spec);
    }
  }
  const mine = prep, what = JSON.stringify(spec);
  if (mine.asked.has(what)) return null; // a double click
  mine.asked.add(what);
  // By then the pointer may be somewhere else.
  const at = spec.kind === "popup" && !spec.at && globalThis.window?.mouse_position?.();
  const placed = at ? { ...spec, at: { x: at.x, y: at.y } } : spec;
  cx.spawn(async (spawnCx) => {
    const sleepFn = (ms) => (spawnCx?.sleep ? spawnCx.sleep(ms) : cx.sleep(ms));
    while (now() - mine.at < timeoutMs && sharedFn(OVERLAY_PREP_ACK_KEY)?.reqId !== mine.reqId) await sleepFn(pollMs);
    if (now() - mine.at < timeoutMs) await sleepFn(8); // the window server takes the page off the screen with its next frame
    if (prep === mine) prep = null;
    try {
      openFn(placed);
      // Keep OVERLAY_PREP_KEY alive until the popup's init() registers OPEN_OVERLAYS_KEY (zero 1-frame flash back)
      const handoffStart = now();
      while (now() - handoffStart < 120) {
        if (hasActiveOverlay(sharedFn(OPEN_OVERLAYS_KEY))) break;
        await sleepFn(pollMs);
      }
    } finally {
      try {
        if (sharedFn(OVERLAY_PREP_KEY)?.reqId === mine.reqId) {
          setSharedFn(OVERLAY_PREP_KEY, null);
        }
      } catch {}
    }
  });
  return null;
}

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

/** Says where a window of ours (`kind: "window"`) lies. The page stays as long as that is beside it. */
export function placeOverlay(id, mod, bounds, sharedFn, setSharedFn) {
  if (!id || !(bounds?.width > 0) || !(bounds?.height > 0)) return;
  const rect = { x: Math.round(bounds.x), y: Math.round(bounds.y), w: Math.round(bounds.width), h: Math.round(bounds.height) };
  const was = sharedFn(OPEN_OVERLAYS_KEY)?.[id]?.rect;
  if (was && was.x === rect.x && was.y === rect.y && was.w === rect.w && was.h === rect.h) return;
  enterOverlay(id, sharedFn, setSharedFn, { run: RUN, mod, rect });
}
