import { OPEN_OVERLAYS_KEY, RUN, enterOverlay } from "./overlay-guard.js";

/** Says where a window of ours (`kind: "window"`) lies. The page stays as long as that is beside it. */
export function placeOverlay(id, mod, bounds, sharedFn, setSharedFn) {
  if (!id || !(bounds?.width > 0) || !(bounds?.height > 0)) return;
  const rect = { x: Math.round(bounds.x), y: Math.round(bounds.y), w: Math.round(bounds.width), h: Math.round(bounds.height) };
  const was = sharedFn(OPEN_OVERLAYS_KEY)?.[id]?.rect;
  if (was && was.x === rect.x && was.y === rect.y && was.w === rect.w && was.h === rect.h) return;
  enterOverlay(id, sharedFn, setSharedFn, { run: RUN, mod, rect, window: true });
}
