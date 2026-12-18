// Full original DocView virtualized SheetView using side-owned O(1) GPUI scroll handles
// (zero ScrollHandle/VirtualListScrollHandle allocations per doc; safe across split/hibernation).
import { div } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list } from "gpui-base";
import { settings } from "herdr";
import { columnName } from "./docview-engine.js";
import { scrollLane } from "./scroll-lane.js";

const ROW_H = 26, HEAD_W = 48;

export class SheetView {
  constructor(idPrefix = "0", getHandles = null) {
    this.idPrefix = String(idPrefix);
    this.getHandles = typeof getHandles === "function" ? getHandles : null;
    this.box = null;
    this.sel = null;
  }
  handles() { return this.getHandles ? this.getHandles() : null; }
  release() {}
  top() { this.sel = null; this.handles()?.y?.scroll_to_item(0); }

  owner(sheet, row, col) {
    while (col > 0 && sheet.rows[row]?.[col]?.cover === "col") col--;
    while (row > 0 && sheet.rows[row]?.[col]?.cover === "row") row--;
    return { row, col };
  }

  pick(e, sheet) {
    const zoom = settings().zoom || 1;
    const local = e.local_position ?? (e.bounds ? { x: e.position.x - e.bounds.origin.x, y: e.position.y - e.bounds.origin.y } : null);
    if (!local) return null;
    const scrollY = this.handles()?.y?.offset?.()?.y ?? 0;
    const x = local.x / zoom - HEAD_W, y = local.y / zoom - ROW_H + scrollY;
    if (x < 0 || y < 0) return null;
    const row = Math.floor(y / ROW_H);
    let col = 0, edge = sheet.widths[0];
    while (col < sheet.widths.length - 1 && x >= edge) edge += sheet.widths[++col];
    return row >= sheet.rows.length || x >= edge ? null : this.owner(sheet, row, col);
  }

  move(sheet, dr, dc) {
    const at = this.sel ?? { row: 0, col: 0 };
    const row = Math.max(0, Math.min(sheet.rows.length - 1, at.row + dr));
    let col = Math.max(0, Math.min(sheet.widths.length - 1, at.col + dc));
    while (dc > 0 && col < sheet.widths.length - 1 && sheet.rows[row]?.[col]?.cover === "col") col++;
    this.sel = this.owner(sheet, row, col);
    this.handles()?.y?.scroll_to_item(this.sel.row);
  }

  cellWidth(sheet, row, col) {
    const span = sheet.rows[row]?.[col]?.span?.[1] ?? 1;
    let w = 0;
    for (let c = col; c < col + span && c < sheet.widths.length; c++) w += sheet.widths[c];
    return w;
  }

  render(sheet, t, onPick) {
    const h = this.handles();
    const sk = String(h?.sideKey ?? this.idPrefix);
    if (!sheet?.rows?.length) return div().id(`fe-dv-sh-empty-${sk}`).flex_1().p(16).text_color(t.dim).child("Empty sheet");
    const total = HEAD_W + sheet.widths.reduce((a, b) => a + b, 0);
    const height = Math.max(ROW_H * 2, (this.box?.height ?? 300) - 12);
    const head = h_flex().h(ROW_H).flex_none().bg(t.hover).text_size(11).text_color(t.dim)
      .child(div().w(HEAD_W).h(ROW_H).flex_none().border_r(1).border_b(1).border_color(t.border))
      .children(sheet.widths.map((w, c) => div().w(w).h(ROW_H).flex_none().flex().items_center().justify_center()
        .border_r(1).border_b(1).border_color(t.border)
        .when(this.sel?.col === c, (el) => el.text_color(t.foreground).font_semibold())
        .child(columnName(c))));
    const rowEl = (r) => {
      const row = sheet.rows[r] ?? [], cells = [];
      for (let c = 0; c < sheet.widths.length; c++) {
        const cell = row[c];
        if (cell?.cover === "col") continue;
        const selected = this.sel?.row === r && this.sel?.col === c;
        cells.push(div().w(this.cellWidth(sheet, r, c)).h(ROW_H).flex_none().px(6).flex().items_center().overflow_hidden()
          .border_r(1).border_b(1).border_color(t.border)
          .when(cell?.align === "right", (el) => el.justify_end())
          .when(cell?.align === "center", (el) => el.justify_center())
          .when(selected, (el) => el.bg(t.selected).border_2().border_color(t.accent))
          .child(div().truncate().child(cell?.cover ? "" : (cell?.text ?? "").replace(/\n/g, " "))));
      }
      return h_flex().h(ROW_H).text_size(12)
        .child(div().w(HEAD_W).h(ROW_H).flex_none().flex().items_center().justify_center().bg(t.hover).text_size(11)
          .border_r(1).border_b(1).border_color(t.border)
          .text_color(this.sel?.row === r ? t.foreground : t.dim).child(String(r + 1)))
        .children(cells);
    };
    const rowsId = `fe-dv-sh-rows-${sk}`;
    let xWrap = div().id(`fe-dv-sh-x-${sk}`).absolute().top(0).left(0).right(0).bottom(0).overflow_x_scroll();
    if (h?.x) xWrap = xWrap.track_scroll(h.x);
    let rowsList = v_virtual_list(rowsId, sheet.rows.length, ROW_H, (i) => String(i),
      (range) => { const out = []; for (let r = range.start; r < range.end; r++) out.push(rowEl(r)); return out; })
      .w(total).h(height - ROW_H);
    if (h?.y) rowsList = rowsList.track_scroll(h.y);
    return div().id(`fe-dv-sh-area-${sk}`).flex_1().min_h(0).relative()
      .on_size_change((sz, cx) => {
        const z = settings().zoom || 1, box = { width: Math.round(sz.width / z), height: Math.round(sz.height / z) };
        if (box.width >= 2 && box.height >= 2 && (this.box?.width !== box.width || this.box?.height !== box.height)) {
          this.box = box; cx.spawn(async (cx) => cx.notify());
        }
      })
      .child(xWrap
        .child(v_flex().id(`fe-dv-sh-grid-${sk}`).w(total).h(height)
          .on_mouse_down("left", (e, cx) => { const at = this.pick(e, sheet); if (at) { this.sel = at; onPick?.(at, cx); cx.notify(); } })
          .child(head)
          .child(div().relative().w(total).h(height - ROW_H).child(rowsList))))
      .child(scrollLane(`fe-dv-sh-x-${sk}`, "horizontal", { bottom: 4 }))
      .child(scrollLane(rowsId, "vertical", { top: ROW_H, bottom: 12 }));
  }
}
