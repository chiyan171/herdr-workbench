// Lets the native page leave before a menu of the tab bar opens over it.
import { OPEN_OVERLAYS_KEY, RUN } from "./overlay-guard.js";
import {
  OVERLAY_PREP_ACK_KEY, OVERLAY_PREP_KEY, OVERLAY_PREWARM_KEY, WEB_PANEL_LIVE_KEY,
  computeOverlayCutoutRect, hasActiveOverlay, isOverlayPrepPending,
} from "./web-panel-guard.js";

export const WEB_PANEL_LIVE_MAX_AGE_MS = 15000;
export const OVERLAY_PREP_TIMEOUT_MS = 120;
export const OVERLAY_PREWARM_THROTTLE_MS = 750;

let prepSeq = 0;
let prep = null; // the request under way: { reqId, at, asked: the overlays that wait for it }
let prewarmSeq = 0;
let lastPrewarmAt = 0;

export function prewarmWebViewBackdrop(ctx = {}) {
  const {
    shared: sharedFn,
    setShared: setSharedFn,
    throttleMs = OVERLAY_PREWARM_THROTTLE_MS,
    now = Date.now,
  } = ctx;
  if (typeof sharedFn !== "function" || typeof setSharedFn !== "function") return null;
  const t = now();
  if (t - lastPrewarmAt < throttleMs) return null;
  const live = sharedFn(WEB_PANEL_LIVE_KEY);
  if (!isWebPanelLive(live, t)) return null;
  if (hasActiveOverlay(sharedFn(OPEN_OVERLAYS_KEY)) || isOverlayPrepPending(sharedFn(OVERLAY_PREP_KEY), t)) return null;
  lastPrewarmAt = t;
  const reqId = `prewarm-${t}-${++prewarmSeq}`;
  try {
    setSharedFn(OVERLAY_PREWARM_KEY, { reqId, at: t, host: live.host, tabId: live.tabId, run: RUN });
    return reqId;
  } catch {
    return null;
  }
}

export function isWebPanelLive(raw, now = Date.now(), maxAgeMs = WEB_PANEL_LIVE_MAX_AGE_MS) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.run !== RUN) return false;
  if (!raw.host || !raw.tabId) return false;
  const at = Number(raw.at);
  return Number.isFinite(at) && at > 0 && now - at <= maxAgeMs;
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
    uiZoom = 1,
  } = ctx;
  if (typeof openFn !== "function") return null;
  if (typeof sharedFn !== "function" || typeof setSharedFn !== "function" || !cx?.spawn || !cx?.sleep) {
    return openFn(spec);
  }
  const live = sharedFn(WEB_PANEL_LIVE_KEY);
  if (!isWebPanelLive(live, now())) {
    return openFn(spec);
  }
  // By then the pointer may be somewhere else.
  const at = spec.kind === "popup" && !spec.at && globalThis.window?.mouse_position?.();
  const basePlaced = at ? { ...spec, at: { x: at.x, y: at.y } } : spec;
  const cutoutRect = computeOverlayCutoutRect(basePlaced, globalThis.window?.viewport_size?.(), uiZoom);
  const placed = cutoutRect
    ? { ...basePlaced, props: { ...(basePlaced.props ?? {}), _cutout: cutoutRect } }
    : basePlaced;
  // One that is older than the wait belongs to a task that has ended, also when it was dropped with its view.
  if (!prep || now() - prep.at >= timeoutMs) {
    prep = { reqId: `prep-${now()}-${++prepSeq}`, at: now(), asked: new Set() };
    try {
      setSharedFn(OVERLAY_PREP_KEY, {
        reqId: prep.reqId,
        at: prep.at,
        host: live.host,
        tabId: live.tabId,
        run: RUN,
        ...(cutoutRect && spec.mod ? { mod: spec.mod, rect: cutoutRect, r: cutoutRect.r } : {}),
      });
    } catch {
      prep = null;
      return openFn(spec);
    }
  }
  const mine = prep, what = JSON.stringify(spec);
  if (mine.asked.has(what)) return null; // a double click
  mine.asked.add(what);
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
