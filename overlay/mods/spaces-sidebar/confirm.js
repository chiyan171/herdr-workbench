// Asks before a session is closed. Opened as a dialog with props { confirm: { title, detail,
// button, request } }: Enter confirms (leaves `request` for the sidebar, see space-sessions.js), Esc cancels.
// Drawn like Herdr's own confirm, which can only run an app command.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, setShared, theme, window } from "herdr";
import { formatShortcut } from "./shortcut.js";
import { CLOSE_KEY } from "./space-sessions.js";

export default class Confirm {
  init(cx) {
    this.overlay = props()?.overlay;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  yes(reqOverride = null) {
    const p = props() ?? {};
    const c = p.confirm ?? {};
    const key = c.key || CLOSE_KEY;
    closeOverlay(this.overlay ?? p.overlay);
    setShared(key, { ...(reqOverride ?? c.request), at: Date.now() });
  }

  render() {
    const t = theme();
    const p = props() ?? {}, c = p.confirm ?? {};
    const yesBg = c.danger ? (t.blocked ?? t.ansi1 ?? t.solid) : t.solid;
    const yesFg = c.danger ? "#ffffff" : t.solid_foreground;
    const altBg = c.altDanger ? (t.blocked ?? t.ansi1 ?? t.solid) : t.raised;
    const altFg = c.altDanger ? "#ffffff" : t.foreground;
    const button = (id, label, bg, fg, onClick) =>
      h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1().border_color(id === "no" ? t.input : bg).bg(bg).text_color(fg).cursor_pointer().hover((s) => s.opacity(0.88)).on_click(onClick).child(label);
    return v_flex()
      .id("confirm")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        // Not the Enter that chose this in the menu, still held down.
        if (e.key === "enter") { if (!e.is_held) this.yes(); }
        else if (e.key === "escape") closeOverlay(this.overlay ?? p.overlay);
        else return;
        cx.stop_propagation();
      })
      .size_full()
      .min_h(0)
      .p(18)
      .gap(12)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().items_center().gap(8).child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground).child(c.title ?? "Are you sure?")).child(div().flex_none().text_size(11).text_color(t.dim).child(formatShortcut("escape", window()?.platform === "macos"))))
      .child(div().flex_1().min_h(0).text_color(t.muted).child(c.detail ?? ""))
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .text_size(12)
          .child(button("no", "取消", t.raised, t.foreground, () => closeOverlay(this.overlay ?? p.overlay)))
          .when(Boolean(c.altButton && c.altRequest), (el) => el.child(button("alt", c.altButton, altBg, altFg, () => this.yes(c.altRequest))))
          .child(button("yes", c.button ?? "Confirm", yesBg, yesFg, () => this.yes())),
      );
  }
}
