// A question over the pull request view. A click beside it closes it, and no click goes through it.
import { div } from "gpui-kit";
import { v_flex } from "gpui-base";

const tint = (c, aa) => (/^#[0-9a-f]{6}$/i.test(c) ? c + aa : c);

export const card = (t, id, close) => {
  const body = v_flex().id(id).w(400).max_w("96%").p(14).gap(10).rounded(10).bg(t.popover).border_1().border_color(tint(t.accent, "66")).shadow_md().text_size(11.5).text_color(t.foreground)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_up("left", (_e, cx) => cx.stop_propagation());
  const over = div().id(`${id}-over`).absolute().inset_0().flex().items_center().justify_center().bg("#00000030")
    .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); close(); cx.notify(); })
    .on_mouse_up("left", (_e, cx) => cx.stop_propagation());
  return { over: (build) => over.child(build(body)) };
};
