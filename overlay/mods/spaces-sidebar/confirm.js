// Asks before a session is closed or a folder removed. Opened as a dialog with props { confirm: { title, detail,
// button, request, danger } }: Enter confirms (leaves `request` for the sidebar, see space-sessions.js), Esc cancels.
// With `folder` instead of `request`, that folder is removed here.
// `danger` is for what can't be undone: there Enter cancels too.
// Drawn like Herdr's own confirm, which can only run an app command.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, shared, setShared, theme, window } from "herdr";
import { formatShortcut } from "./shortcut.js";
import { CLOSE_KEY } from "./space-sessions.js";
import * as model from "./model.js";
import { RUN, enterOverlay, leaveOverlay } from "./overlay-guard.js";

export default class Confirm {
  init(cx) {
    const p = props();
    this.overlay = p?.overlay;
    const rect = p?._cutout ?? null;
    if (this.overlay) enterOverlay(this.overlay, shared, setShared, rect ? { run: RUN, mod: "spaces-sidebar", rect, r: 10 } : RUN);
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  close() {
    if (this.overlay) leaveOverlay(this.overlay, shared, setShared);
  }

  yes(reqOverride = null) {
    const p = props() ?? {};
    const c = p.confirm ?? {};
    const key = c.key || CLOSE_KEY;
    closeOverlay(this.overlay ?? p.overlay);
    if (c.folder) {
      const m = model.load();
      model.removeFolder(m, c.folder);
      model.save(m);
      return;
    }
    setShared(key, { ...(reqOverride ?? c.request), at: Date.now() });
  }

  render() {
    const t = theme();
    const p = props() ?? {}, c = p.confirm ?? {};
    const yesBg = c.danger ? (t.blocked ?? t.ansi1 ?? t.solid) : t.solid;
    const yesFg = t.solid_foreground;
    const altBg = c.altDanger ? (t.blocked ?? t.ansi1 ?? t.solid) : t.raised;
    const altFg = c.altDanger ? t.solid_foreground : t.foreground;
    const button = (id, label, bg, fg, onClick) =>
      h_flex().id(id).h(32).px(12).items_center().rounded(8).border_1().border_color(id === "no" ? t.input : bg).bg(bg).text_color(fg).cursor_pointer().hover((s) => s.opacity(0.88)).on_click(onClick).child(label);
    return v_flex()
      .id("confirm")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        // Not the Enter that chose this in the menu, still held down. What can't be undone needs a click.
        if (e.key === "enter") { if (!e.is_held) { if (c.danger) closeOverlay(this.overlay ?? p.overlay); else this.yes(); } }
        else if (e.key === "escape") closeOverlay(this.overlay ?? p.overlay);
        else return;
        cx.stop_propagation();
      })
      .size_full()
      .min_h(0)
      .p(16)
      .gap(12)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().items_center().gap(8).child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground).child(c.title ?? "Are you sure?")).child(div().flex_none().text_size(11).text_color(t.dim).child(c.danger ? "Enter / Esc 取消" : formatShortcut("escape", window()?.platform === "macos"))))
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
