// One quiet scrollbar lane for every mod panel. gpui-base paints its own
// theme-colored bar and ignores element styles, so the lane softens it to sit
// beside Herdr's 1px dividers: slim, translucent at rest, deeper on hover.
import { div } from "gpui-kit";
import { Scrollbar } from "gpui-base";

export const SCROLL_LANE = {
  width: 10,
  opacity: 0.42,
  hover: 0.86,
  mode: "hover",
};

export function scrollLane(id, axis = "vertical", options = {}) {
  const o = { ...SCROLL_LANE, ...options };
  const bar = axis === "horizontal" ? Scrollbar.horizontal(id) : Scrollbar.vertical(id);
  let box;
  if (axis === "horizontal") {
    box = div().absolute().left(o.left ?? 0).right(o.right ?? 0).h(o.width);
    box = o.top != null ? box.top(o.top) : box.bottom(o.bottom ?? 0);
  } else {
    box = div().absolute().top(o.top ?? 0).bottom(o.bottom ?? 0).right(o.right ?? 0).w(o.width);
    if (o.left != null) box = box.left(o.left);
  }
  return box
    .flex_none()
    .opacity(o.opacity)
    .hover((s) => s.opacity(o.hover))
    .child(bar.mode(o.mode).viewport_from_layout().absolute().inset_0());
}
