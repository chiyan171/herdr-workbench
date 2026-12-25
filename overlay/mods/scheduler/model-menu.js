// Unified local CLI model picker popup overlay for Scheduler (visually & behaviorally aligned with git-panel/menu.js).

import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, setShared, theme } from "herdr";
import { buildModelMenuRows } from "./agent-models.js";

export const MODEL_PICK_KEY = "scheduler.modelPick";

const ROW = 31;
const TALLEST = 520;
const CHECK_ICON = "mods/workspace-chrome/check.svg";

const tall = (list) => list.reduce((h, r) => h + (r.rule ? 9 : 0) + (r.section ? 24 : ROW), 12);

export function modelMenuHeight(m) {
  return Math.min(TALLEST, tall(buildModelMenuRows(m ?? {})));
}

export default class ModelMenu {
  init(cx) {
    const p = props() ?? {};
    const choices = buildModelMenuRows(p.modelMenu ?? {}).filter((r) => !r.section);
    const idx = choices.findIndex((c) => c.selected);
    this.at = idx >= 0 ? idx : 0;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const m = p.modelMenu ?? {};
    const list = buildModelMenuRows(m);
    const choices = list.filter((r) => !r.section);
    const choose = (r) => {
      closeOverlay(p.overlay);
      setShared(MODEL_PICK_KEY, {
        nonce: m.nonce,
        id: r.id,
        tool: r.tool,
        model: r.model,
        label: r.label,
        at: Date.now(),
      });
    };
    const long = tall(list) > TALLEST;
    return v_flex()
      .id("sc-model-menu")
      .track_focus(this.handle)
      .w_full()
      .when(long, (el) => el.h(TALLEST).overflow_y_scroll())
      .when(!long, (el) => el.min_h(0))
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(p.overlay);
          cx.notify();
          return;
        }
        if (!choices.length) return;
        if (e.key === "down") this.at = (this.at + 1) % choices.length;
        else if (e.key === "up") this.at = (this.at + choices.length - 1) % choices.length;
        else if (e.key === "enter") {
          if (choices[this.at]) choose(choices[this.at]);
          return;
        } else return;
        cx.notify();
      })
      .children(list.map((r, i) =>
        v_flex()
          .flex_none()
          .when(Boolean(r.rule), (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
          .child(r.section
            ? div().px(8).pt(3).pb(4).text_size(11).text_color(t.dim).truncate().child(r.section)
            : h_flex()
              .id(`sc-mi-${i}`)
              .h(ROW)
              .px(8)
              .gap(9)
              .rounded(7)
              .items_center()
              .cursor_pointer()
              .text_color(t.foreground)
              .when(choices[this.at] === r, (el) => el.bg(t.selected))
              .hover((s) => s.bg(t.hover))
              .on_click(() => choose(r))
              .child(r.selected ? svg(CHECK_ICON).size(14).flex_none().text_color(t.muted) : div().w(14).flex_none())
              .child(div().flex_1().min_w(0).truncate().tooltip(r.label).child(r.label)))));
  }
}
