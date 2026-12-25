// What the hosts of a native page (`web-viewer`, `file-editor`) and the tab bar tell each other: is a page on the
// screen, is a menu about to open, and does an open menu or window of ours lie over the page.
import { RUN } from "./overlay-guard.js";

export const WEB_PANEL_LIVE_KEY = "web.panelLive";
export const OVERLAY_PREP_KEY = "herdr.overlayPrep";
export const OVERLAY_PREP_ACK_KEY = "herdr.overlayPrepAck";
export const OVERLAY_PREP_MAX_AGE_MS = 1000;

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
