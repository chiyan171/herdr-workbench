// Shared pure SSOT for overlay backdrop alignment, format/mode rollback flags,
// and explicit finite state machine (LIVE | CAPTURING | BACKDROP_SHOWN | HIDDEN).

export const BACKDROP_MODES = Object.freeze({
  EXACT: "exact-geometry-backdrop",
  HIDE_ONLY: "hide-only",
});

export const BACKDROP_FORMATS = Object.freeze({
  TIFF: "tiff",
  PNG: "png",
  JPG: "jpg",
});

export function resolveBackdropMode(raw) {
  return raw === BACKDROP_MODES.HIDE_ONLY ? BACKDROP_MODES.HIDE_ONLY : BACKDROP_MODES.EXACT;
}

// TIFF is not packed: written in 7 ms where PNG takes 43 (2004 x 1358 pixels). Until it is there, the place of the page is empty.
export function resolveBackdropFormat(raw) {
  return Object.values(BACKDROP_FORMATS).includes(raw) ? raw : BACKDROP_FORMATS.TIFF;
}

export function normalizeBackingScale(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 && n <= 4 ? n : 2;
}

// Snap a logical-point rect to exact integer physical pixels at backingScaleFactor.
// Guarantees NSPanel.frame and GPUI's backdrop image box share the exact same pixel edges.
export function snapRectToBackingPixels(rect, backingScale = 2) {
  if (!rect || typeof rect !== "object") return null;
  const x = Number(rect.x), y = Number(rect.y), w = Number(rect.w), h = Number(rect.h);
  const vpW = Number(rect.vpW), vpH = Number(rect.vpH);
  if (![x, y, w, h, vpW, vpH].every(Number.isFinite) || vpW <= 40 || vpH <= 40 || w <= 20 || h <= 20) {
    return null;
  }
  const s = normalizeBackingScale(backingScale);
  const snap = (v) => Math.round(v * s) / s;
  const sx = snap(Math.max(0, Math.min(vpW - 20, x)));
  const sy = snap(Math.max(0, Math.min(vpH - 20, y)));
  const sw = snap(Math.max(20, Math.min(vpW - sx, w)));
  const sh = snap(Math.max(20, Math.min(vpH - sy, h)));
  return {
    x: sx,
    y: sy,
    w: sw,
    h: sh,
    vpW: Math.round(vpW),
    vpH: Math.round(vpH),
    exact: Boolean(rect.exact),
    backingScale: s,
  };
}

// Compute exact GPUI zoomed-unit box { left, top, width, height } relative to stage exactBounds.
// Eliminates image(backdropRel).size_full() stretch across fractional flex containers at zoom != 1.0.
export function computeAlignedBackdropBox(rect, exactBounds, uiZoom = 1) {
  if (!rect || !exactBounds || typeof exactBounds !== "object") return null;
  const bx = Number(exactBounds.x), by = Number(exactBounds.y);
  const bw = Number(exactBounds.width), bh = Number(exactBounds.height);
  if (![bx, by, bw, bh].every(Number.isFinite) || bw <= 20 || bh <= 20) return null;
  const z = Number.isFinite(Number(uiZoom)) && Number(uiZoom) > 0.2 ? Number(uiZoom) : 1;
  return {
    left: (rect.x - bx) / z,
    top: (rect.y - by) / z,
    width: rect.w / z,
    height: rect.h / z,
  };
}
