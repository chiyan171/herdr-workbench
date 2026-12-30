// What the hosts of a native page (`web-viewer`, `file-editor`) and the tab bar tell each other: is a page on the
// screen, is a menu about to open, and does an open menu or window of ours lie over the page.
import { RUN } from "./overlay-guard.js";

export const WEB_PANEL_LIVE_KEY = "web.panelLive";
export const OVERLAY_PREP_KEY = "herdr.overlayPrep";
export const OVERLAY_PREP_ACK_KEY = "herdr.overlayPrepAck";
export const OVERLAY_PREP_MAX_AGE_MS = 1000;
export const OVERLAY_PREWARM_KEY = "herdr.overlayPrewarm";
export const OVERLAY_PREWARM_MAX_AGE_MS = 1500;

const isEntry = (v) => v === RUN || v?.run === RUN;
const meet = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const validRect = (r) => Boolean(r && typeof r === "object"
  && Number.isFinite(Number(r.x)) && Number.isFinite(Number(r.y))
  && Number(r.w) > 0 && Number(r.h) > 0);
/** Is it a window of ours that lies beside the page, which has the place `stage`? */
const isBeside = (v, stage) => Boolean(validRect(v?.rect) && stage) && !meet(v.rect, stage);

export const OVERLAY_POPUP_MARGIN = 8;

// Computes Herdr's deterministic viewport rect for a popup or centered dialog so NSPanel can punch
// a pixel-exact transparent cutout before openOverlay() paints (0ms flash, zero orderOut).
export function computeOverlayCutoutRect(spec, viewportSize, uiZoom = 1) {
  if (!spec || typeof spec !== "object") return null;
  const vpW = Number(viewportSize?.width), vpH = Number(viewportSize?.height);
  if (!Number.isFinite(vpW) || !Number.isFinite(vpH) || vpW <= 40 || vpH <= 40) return null;
  const rawW = Number(spec.width), rawH = Number(spec.height ?? spec.cutoutHeight);
  if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW <= 0 || rawH <= 0) return null;
  const z = Number.isFinite(Number(uiZoom)) && Number(uiZoom) > 0.2 ? Number(uiZoom) : 1;
  // Herdr scales absolute popup/dialog px sizes by uiZoom; `at` coordinates and fractions (<= 1) are already in window points.
  const w = Math.round(rawW <= 1 ? vpW * rawW : rawW * z);
  const h = Math.round(rawH <= 1 ? vpH * rawH : rawH * z);
  const rawR = Number.isFinite(Number(spec.cutoutRadius)) ? Math.max(0, Number(spec.cutoutRadius)) : (spec.kind === "dialog" ? 10 : 8);
  const r = Math.round(rawR * z);
  if (spec.kind === "dialog") {
    return {
      x: Math.max(OVERLAY_POPUP_MARGIN, Math.round((vpW - w) / 2)),
      y: Math.max(OVERLAY_POPUP_MARGIN, Math.round((vpH - h) / 2)),
      w,
      h,
      r,
    };
  }
  if (spec.kind === "popup" && spec.at && typeof spec.at === "object") {
    const ax = Number(spec.at.x), ay = Number(spec.at.y);
    if (!Number.isFinite(ax) || !Number.isFinite(ay)) return null;
    const x = Math.round(Math.max(OVERLAY_POPUP_MARGIN, Math.min(vpW - OVERLAY_POPUP_MARGIN - w, ax)));
    const y = Math.round(Math.max(OVERLAY_POPUP_MARGIN, Math.min(vpH - OVERLAY_POPUP_MARGIN - h, ay)));
    return { x, y, w, h, r };
  }
  return null;
}

export function cutoutsSignature(cutouts) {
  if (!Array.isArray(cutouts) || cutouts.length === 0) return "";
  return cutouts.map((c) => `${Math.round(c.x)},${Math.round(c.y)},${Math.round(c.w)},${Math.round(c.h)},${Math.round(c.r ?? 8)}`).sort().join(";");
}

/** Is all of `b` inside `a`, also away from the round corners of `a`? */
const hides = (a, b) => {
  const inX = (d) => b.x >= a.x + d && b.x + b.w <= a.x + a.w - d;
  const inY = (d) => b.y >= a.y + d && b.y + b.h <= a.y + a.h - d;
  return inX(0) && inY(0) && (inX(a.r) || inY(a.r));
};

// Single source of truth for panel overlay policy:
// - "live": no active overlay intersects stage
// - "cutout": every overlapping overlay has a known rect -> keep NSPanel live and punch transparent hole(s)
// - "hide": at least one overlapping overlay has unknown rect -> hide NSPanel with GPUI backdrop fallback
export function resolveOverlayPlan(rawOpenOverlays, rawPrep, stage = null, now = Date.now(), prepMaxAgeMs = OVERLAY_PREP_MAX_AGE_MS) {
  const besideSet = [];
  const byRect = new Map();
  const openMods = new Set();
  let mustHide = false;
  const handleEntry = (entry, fromOpen = false) => {
    if (!entry) return;
    if (stage && validRect(entry?.rect)) {
      if (entry.mod) {
        const modName = String(entry.mod);
        besideSet.push(modName);
        if (fromOpen) openMods.add(modName);
      }
      if (meet(entry.rect, stage)) {
        const c = {
          x: Math.round(Number(entry.rect.x)),
          y: Math.round(Number(entry.rect.y)),
          w: Math.round(Number(entry.rect.w)),
          h: Math.round(Number(entry.rect.h)),
          r: Number.isFinite(Number(entry.r ?? entry.rect.r)) ? Math.max(0, Number(entry.r ?? entry.rect.r)) : 8,
        };
        const key = `${c.x},${c.y},${c.w},${c.h}`, prev = byRect.get(key);
        if (prev) prev.r = Math.min(prev.r, c.r); // the smaller corner is the larger hole
        else byRect.set(key, c);
      }
      return;
    }
    mustHide = true;
  };
  if (rawOpenOverlays && typeof rawOpenOverlays === "object" && !Array.isArray(rawOpenOverlays)) {
    for (const k of Object.keys(rawOpenOverlays)) {
      if (k && isEntry(rawOpenOverlays[k])) handleEntry(rawOpenOverlays[k], true);
    }
  }
  if (isOverlayPrepPending(rawPrep, now, prepMaxAgeMs)) {
    // Once the mounted overlay registered its own live rect in OPEN_OVERLAYS_KEY, let it supersede the pre-open estimate.
    if (!(rawPrep.mod && openMods.has(String(rawPrep.mod)))) handleEntry(rawPrep, false);
  }
  const beside = [...new Set(besideSet)].sort();
  if (mustHide) return { mode: "hide", cutouts: [], beside };
  // Only once all are known, so that their order does not matter. Those that overlap in part stay as they are: the host joins them.
  const all = [...byRect.values()], cutouts = all.filter((b) => !all.some((a) => a !== b && hides(a, b)));
  if (cutouts.length > 0) return { mode: "cutout", cutouts, beside };
  return { mode: "live", cutouts: [], beside };
}

export function activeOverlayIds(raw, stage = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.keys(raw).filter((k) => Boolean(k) && isEntry(raw[k]) && !isBeside(raw[k], stage));
}

export function hasActiveOverlay(rawOpenOverlays, stage = null) {
  return activeOverlayIds(rawOpenOverlays, stage).length > 0;
}

/** Is a menu or a dialog open? A window (`window: true`) does not count: it can stay open all day. */
export function hasOpenDialog(raw) {
  return activeOverlayIds(raw).some((id) => !raw[id].window);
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

export function prewarmReqIdForHost(raw, host, tabId, now = Date.now(), maxAgeMs = OVERLAY_PREWARM_MAX_AGE_MS) {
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
