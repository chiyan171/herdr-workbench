// Full original DocView Viewer (zoom/pan/pinch/wheel/flip) + thumbnail strip,
// parameterized by `idPrefix` so multiple PDF/Office B tabs inside file-editor stay 100% isolated.
import { div, image } from "gpui-kit";
import { Scrollbar, h_flex, v_flex } from "gpui-base";
import { appHome, settings, theme } from "herdr";
import { copyLocal, relAppPath } from "./docview-engine.js";
import { MAX_ZOOM, clampView, logicalBox } from "./docview-core.js";
import { DOC_ZOOM_STEPS, classifyDocOrientation, computeDocInitialScale, stepZoomPreset } from "./workspace-core.js";
const pt = (p) => { if (!p) return null; const z = settings().zoom || 1; return { x: p.x / z, y: p.y / z }; };

const MAX_DECODED_LRU = 400, SWIPE_PX = 20, WHEEL_LINES = 3, GESTURE_GAP = 250;
const THUMB_W = 54, THUMB_H = 72, STRIP_PAD = 8, STRIP_GAP = 6;
const decodedRels = new Set();

function rememberDecoded(rel) {
  decodedRels.delete(rel);
  decodedRels.add(rel);
  if (decodedRels.size > MAX_DECODED_LRU) decodedRels.delete(decodedRels.values().next().value);
}

export function markDecodedPath(filePath) {
  const rel = relAppPath(filePath);
  if (rel) rememberDecoded(rel);
}

export function stripPlacement(box, page) {
  if (!page?.width || !page?.height) return "beside";
  if (!box) return page.height >= page.width ? "beside" : "below";
  const fit = (w, h) => (w > 0 && h > 0 ? Math.min(w / page.width, h / page.height) : 0);
  const beside = fit(box.width - (THUMB_W + STRIP_PAD * 2 + 12), box.height);
  const below = fit(box.width, box.height - (THUMB_H + STRIP_PAD * 2 + 12));
  return beside > below ? "beside" : "below";
}

export function renderStrip(p, strip, where, idPrefix = "0", scrollHandle = null, sideKey = null) {
  const t = theme(), vertical = where === "beside";
  const sk = String(sideKey ?? idPrefix);
  const items = [];
  for (let n = 1; n <= p.pages; n++) {
    const th = strip.thumbs?.[n - 1], active = n === p.page;
    items.push(v_flex().id(`fe-dv-thumb-${idPrefix}-${n}`).flex_none().w(THUMB_W).items_center().gap(2).p(3).rounded(6).cursor_pointer()
      .border_1().border_color(active ? t.accent : "#00000000")
      .when(active, (el) => el.bg(t.selected))
      .when(!active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => strip.go(n, cx))
      .child(div().w(THUMB_W - 8).h(THUMB_H - 18).flex().items_center().justify_center().bg(t.hover).rounded(3).overflow_hidden()
        .when(Boolean(th?.rel), (el) => el.child(image(th.rel).w(THUMB_W - 8).h(THUMB_H - 18))))
      .child(div().text_size(10).text_color(active ? t.foreground : t.dim).child(String(n))));
  }
  const listId = `fe-dv-strip-list-${sk}`;
  const box = (vertical ? v_flex().w(THUMB_W + STRIP_PAD * 2 + 6).border_r(1) : h_flex().h(THUMB_H + STRIP_PAD * 2 + 4).border_t(1))
    .id(`fe-dv-strip-${sk}`).flex_none().border_color(t.border).relative();
  let scroller = (vertical ? v_flex().overflow_y_scroll() : h_flex().overflow_x_scroll())
    .id(listId).size_full().p(STRIP_PAD).gap(STRIP_GAP).children(items);
  const handle = scrollHandle ?? strip.scroll ?? null;
  if (handle) scroller = scroller.track_scroll(handle);
  return box.child(scroller).child(vertical
    ? Scrollbar.vertical(listId).viewport_from_layout().absolute().inset_0()
    : Scrollbar.horizontal(listId).viewport_from_layout().absolute().inset_0());
}

export class Viewer {
  constructor(slot, idPrefix = "0", getMode = null) {
    this.slot = slot;
    this.idPrefix = String(idPrefix);
    this.getMode = typeof getMode === "function" ? getMode : null;
    this.mode = null; // null = inherit per-orientation user pref; or explicit "fit-page" | "fit-width" | "actual"
    this.layers = { a: null, b: null };
    this.front = "a";
    this.view = null;
    this.box = null;
    this.drag = null;
    this.onFlip = null;
  }
  shown() { return this.layers[this.front]; }
  orientation(layer = this.shown()) { return classifyDocOrientation(layer); }
  effectiveMode(layer = this.shown()) {
    if (this.mode) return this.mode;
    const orient = classifyDocOrientation(layer);
    return this.getMode ? this.getMode(orient) : (orient === "landscape-doc" ? "fit-page" : "auto");
  }
  setMode(mode, cx) {
    this.mode = mode;
    this.view = null;
    cx?.notify?.();
  }
  stepZoom(dir, cx) {
    const s = this.scale();
    if (!s) return;
    this.zoomTo(stepZoomPreset(s, dir, DOC_ZOOM_STEPS), null, cx);
  }

  showSyncIfReady(pic) {
    const rel = relAppPath(pic.path);
    if (!rel || !decodedRels.has(rel)) return false;
    const back = this.front === "a" ? "b" : "a";
    rememberDecoded(rel);
    this.layers[back] = { rel, width: pic.width, height: pic.height };
    this.front = back; this.view = null; this.drag = null;
    return true;
  }

  async show(pic, cx, alive) {
    const direct = relAppPath(pic.path), back = this.front === "a" ? "b" : "a";
    if (direct) {
      rememberDecoded(direct);
      this.layers[back] = { rel: direct, width: pic.width, height: pic.height };
      this.front = back; this.view = null; this.drag = null;
      return true;
    }
    const rel = `mods/docview-slots/v${this.slot}${back}.${pic.ext}`;
    await copyLocal(pic.path, `${appHome()}/${rel}`);
    if (!alive()) return false;
    this.layers[back] = { rel, width: pic.width, height: pic.height };
    this.front = back; this.view = null; this.drag = null;
    return true;
  }

  fit(layer) {
    if (!this.box || !(this.box.width > 0) || !(this.box.height > 0) || !layer?.width || !layer?.height) return 1;
    const mode = this.effectiveMode(layer);
    return computeDocInitialScale(this.box, layer, { mode }).scale;
  }
  fitPage(layer) {
    if (!this.box || !layer?.width || !layer?.height) return 1;
    return computeDocInitialScale(this.box, layer, { mode: "fit-page" }).scale;
  }
  clamp(v, layer) { return clampView(v, this.box, layer); }
  place(layer) {
    if (!this.box || !layer?.width || !layer?.height) return null;
    return this.clamp(layer === this.shown() && this.view ? this.view : { s: this.fit(layer), x: 0, y: 0 }, layer);
  }
  scale() { return this.place(this.shown())?.s ?? null; }

  zoomTo(s, at, cx) {
    const layer = this.shown(), p = this.place(layer);
    if (!p || !Number.isFinite(s) || !(s > 0)) return;
    const minS = Math.min(this.fitPage(layer), 0.5);
    const next = Math.max(minS, Math.min(MAX_ZOOM, s));
    const c = at ?? { x: this.box.width / 2, y: this.box.height / 2 }, k = next / p.s;
    this.view = this.clamp({ s: next, x: c.x - (c.x - p.x) * k, y: c.y - (c.y - p.y) * k }, layer);
    cx.notify();
  }
  toggleFit(at, cx) {
    const layer = this.shown(), p = this.place(layer);
    if (!p) return;
    const fp = this.fitPage(layer);
    const fw = computeDocInitialScale(this.box, layer, { mode: "fit-width" }).scale;
    const target = Math.abs(p.s - fp) < 0.02 ? (fw > fp + 0.05 ? fw : Math.max(1, fp * 1.35)) : fp;
    this.zoomTo(target, at, cx);
  }

  wheel(e, cx, turning = false) {
    const layer = this.shown(), p = this.place(layer); if (!p) return;
    const z = settings().zoom || 1, dx = e.delta.x / z, dy = e.delta.y / z;
    if (!e.delta_lines && e.touch_phase === "started") this.edge = null;
    if (e.modifiers?.platform || e.modifiers?.control) { this.edge = null; if (!turning) this.zoomTo(p.s * Math.exp(dy * 0.01), pt(e.local_position), cx); return; }
    const axis = Math.abs(dy) >= Math.abs(dx) ? "y" : "x";
    if (turning) return this.flip(e, axis, axis === "y" ? dy : dx, cx);
    const desired = { s: p.s, x: p.x + dx, y: p.y + dy }, next = this.clamp(desired, layer);
    let dist = axis === "y" ? dy : dx;
    if (next && (next.x !== p.x || next.y !== p.y)) { this.edge = null; this.view = next; cx.notify(); if (e.delta_lines || next[axis] === p[axis]) return; dist = desired[axis] - next[axis]; }
    if (dist) this.flip(e, axis, dist, cx);
  }

  flip(e, axis, dist, cx) {
    if (!this.onFlip) return;
    const wheel = Boolean(e.delta_lines), th = wheel ? WHEEL_LINES : SWIPE_PX;
    if (wheel) { const l = e.delta_lines[axis]; dist = Math.abs(l) >= 1 ? Math.sign(l) * th : l; }
    if (!dist) return;
    const now = Date.now();
    if (!this.edge || this.edge.wheel !== wheel || now - this.edge.at > GESTURE_GAP) this.edge = { wheel, travel: 0, turned: 0 };
    this.edge.at = now;
    const dir = Math.sign(dist);
    if (this.edge.travel * dir < 0) this.edge.travel = 0;
    if (this.edge.turned === dir) return;
    this.edge.travel += dist;
    if (Math.abs(this.edge.travel) < th) return;
    this.edge.travel -= dir * th;
    if (!wheel) { this.edge.turned = dir; this.edge.travel = 0; }
    this.onFlip(-dir, cx);
  }

  pinch(e, cx) { const p = this.place(this.shown()); if (p && Number.isFinite(e.delta)) this.zoomTo(p.s * Math.max(0.5, 1 + e.delta), pt(e.local_position), cx); }
  press(e, cx) { const p = this.place(this.shown()); if (!p) return; if (e.click_count === 2) { this.drag = null; return this.toggleFit(pt(e.local_position), cx); } const q = pt(e.position); this.drag = { x: q.x, y: q.y, ox: p.x, oy: p.y }; cx.notify(); }
  move(e, cx) { if (!this.drag) return; if (e.pressed_button !== "left") { this.drag = null; cx.notify(); return; } const layer = this.shown(), p = this.place(layer); if (!p) return; const q = pt(e.position); this.view = this.clamp({ s: p.s, x: this.drag.ox + q.x - this.drag.x, y: this.drag.oy + q.y - this.drag.y }, layer); cx.notify(); }

  render(visible, thumb = null, turning = false) {
    const t = theme();
    const layerEl = (k, show) => {
      const l = this.layers[k]; if (!l) return null;
      const p = show ? this.place(l) : null, el = image(l.rel).absolute();
      return p ? el.left(p.x).top(p.y).w(l.width * p.s).h(l.height * p.s) : el.left(0).top(0).w(1).h(1).opacity(0);
    };
    const back = this.front === "a" ? "b" : "a";
    // Render thumbnail placeholder ONLY while turning pages; never paint it behind the sharp main page
    const showThumb = Boolean(visible && turning && thumb?.rel && this.box && thumb.width > 0 && thumb.height > 0);
    const layers = [layerEl(back, false), layerEl(this.front, visible && !showThumb)].filter(Boolean);
    if (!visible) return div().absolute().left(0).top(0).w(1).h(1).overflow_hidden().children(layers);
    if (showThumb) {
      // Match the exact display rect of the current full-res page so turning placeholders NEVER shrink
      // to a tiny 1.5x stamp (200px thumb * 1.5 = 300px) and swap cleanly with zero size jump!
      const shown = this.shown();
      const ref = shown ? this.place(shown) : null;
      if (ref && shown && shown.width > 0 && shown.height > 0) {
        const w = shown.width * ref.s, h = shown.height * ref.s;
        layers.unshift(image(thumb.rel).absolute().w(w).h(h).left(ref.x).top(ref.y));
      } else {
        const padW = Math.max(40, this.box.width - 32), padH = Math.max(40, this.box.height - 20);
        const f = Math.min(padW / thumb.width, padH / thumb.height);
        const w = thumb.width * f, h = thumb.height * f;
        layers.unshift(image(thumb.rel).absolute().w(w).h(h).left((this.box.width - w) / 2).top((this.box.height - h) / 2));
      }
    }
    return div().id(`fe-dv-pic-${this.idPrefix}`).flex_1().min_w(0).min_h(0).relative().overflow_hidden().bg(t.surface)
      .when(Boolean(this.drag), (el) => el.cursor_grabbing().on_window_mouse_up("left", (_e, cx) => { this.drag = null; cx.notify(); }))
      .when(!this.drag, (el) => el.cursor_grab())
      .on_size_change((sz, cx) => { const box = logicalBox(sz, settings().zoom); if (box && (this.box?.width !== box.width || this.box?.height !== box.height)) { this.box = box; cx.spawn(async (cx) => cx.notify()); } })
      .on_scroll_wheel((e, cx) => this.wheel(e, cx, turning))
      .on_pinch((e, cx) => { if (!turning) this.pinch(e, cx); })
      .on_mouse_down("left", (e, cx) => this.press(e, cx))
      .on_mouse_move((e, cx) => this.move(e, cx))
      .on_mouse_up("left", (_e, cx) => { if (this.drag) { this.drag = null; cx.notify(); } })
      .children(layers);
  }
}
