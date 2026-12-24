// Shared pure SSOT for overlay backdrop alignment, format/mode rollback flags,
// and explicit finite state machine (LIVE | CAPTURING | BACKDROP_SHOWN | HIDDEN).

export const BACKDROP_STATES = Object.freeze({
  LIVE: "live",
  CAPTURING: "capturing",
  BACKDROP_SHOWN: "backdrop_shown",
  HIDDEN: "hidden",
});

export const BACKDROP_MODES = Object.freeze({
  EXACT: "exact-geometry-backdrop",
  HIDE_ONLY: "hide-only",
});

export const BACKDROP_FORMATS = Object.freeze({
  PNG: "png",
  JPG: "jpg",
});

// Named commit wait for GPUI image() after cx.notify(), because gpui-kit.d.ts
// currently exposes no on_load callback for image(path). Two 60Hz frames (~34ms)
// gives the QuickJS render + image decode pass time to commit before orderOut.
export const BACKDROP_COMMIT_WAIT_MS = 34;

export function resolveBackdropMode(raw) {
  return raw === BACKDROP_MODES.HIDE_ONLY ? BACKDROP_MODES.HIDE_ONLY : BACKDROP_MODES.EXACT;
}

export function resolveBackdropFormat(raw) {
  return raw === BACKDROP_FORMATS.JPG ? BACKDROP_FORMATS.JPG : BACKDROP_FORMATS.PNG;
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

export async function commitBackdropFrame(cx, sleepFn = null) {
  const sleeper = typeof sleepFn === "function" ? sleepFn : (cx?.sleep ? (ms) => cx.sleep(ms) : null);
  if (sleeper) await sleeper(BACKDROP_COMMIT_WAIT_MS);
}

export function createBackdropState() {
  return {
    phase: BACKDROP_STATES.LIVE,
    gen: 0,
    tabId: null,
    backdropRel: null,
  };
}

// Pure reducer with monotonic generation token. Stale async callbacks from prior
// generations never overwrite current state and emit a compensating clear effect.
export function transitionBackdrop(state, event) {
  const cur = state || createBackdropState();
  const ev = event || {};
  switch (ev.type) {
    case "overlay_open": {
      const mode = resolveBackdropMode(ev.mode);
      const nextGen = cur.gen + 1;
      if (mode === BACKDROP_MODES.HIDE_ONLY || !ev.panelOpened || !ev.isActive) {
        const prevTab = cur.tabId || ev.tabId || null;
        return {
          state: { phase: BACKDROP_STATES.HIDDEN, gen: nextGen, tabId: ev.tabId || cur.tabId, backdropRel: null },
          effect: { type: "hide", clearTabId: cur.backdropRel ? prevTab : null },
        };
      }
      if (cur.phase === BACKDROP_STATES.BACKDROP_SHOWN && cur.backdropRel && cur.tabId === ev.tabId) {
        return { state: cur, effect: null };
      }
      return {
        state: { phase: BACKDROP_STATES.CAPTURING, gen: nextGen, tabId: ev.tabId || null, backdropRel: null },
        effect: { type: "capture", gen: nextGen, tabId: ev.tabId || null },
      };
    }
    case "capture_done": {
      if (ev.gen !== cur.gen || cur.phase !== BACKDROP_STATES.CAPTURING) {
        return {
          state: cur,
          effect: ev.tabId ? { type: "clear", tabId: ev.tabId } : null,
        };
      }
      if (!ev.backdropRel) {
        return {
          state: { phase: BACKDROP_STATES.HIDDEN, gen: cur.gen, tabId: cur.tabId, backdropRel: null },
          effect: { type: "hide" },
        };
      }
      return {
        state: { phase: BACKDROP_STATES.BACKDROP_SHOWN, gen: cur.gen, tabId: cur.tabId, backdropRel: ev.backdropRel },
        effect: { type: "commit_and_hide", gen: cur.gen, tabId: cur.tabId, backdropRel: ev.backdropRel },
      };
    }
    case "capture_failed": {
      if (ev.gen !== cur.gen || cur.phase !== BACKDROP_STATES.CAPTURING) {
        return { state: cur, effect: null };
      }
      return {
        state: { phase: BACKDROP_STATES.HIDDEN, gen: cur.gen, tabId: cur.tabId, backdropRel: null },
        effect: { type: "hide" },
      };
    }
    case "overlay_close": {
      const clearTabId = cur.backdropRel ? (cur.tabId || ev.tabId || null) : null;
      return {
        state: { phase: BACKDROP_STATES.LIVE, gen: cur.gen + 1, tabId: ev.tabId || cur.tabId, backdropRel: null },
        effect: clearTabId ? { type: "show_and_clear", tabId: clearTabId } : { type: "show" },
      };
    }
    case "space_hide": {
      const clearTabId = cur.backdropRel ? (cur.tabId || ev.tabId || null) : null;
      return {
        state: { phase: BACKDROP_STATES.HIDDEN, gen: cur.gen + 1, tabId: ev.tabId || cur.tabId, backdropRel: null },
        effect: clearTabId ? { type: "hide_and_clear", tabId: clearTabId } : { type: "hide" },
      };
    }
    case "daemon_reset": {
      return {
        state: { phase: BACKDROP_STATES.LIVE, gen: cur.gen + 1, tabId: null, backdropRel: null },
        effect: null,
      };
    }
    default:
      return { state: cur, effect: null };
  }
}
