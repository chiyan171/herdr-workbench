// Asks before something is deleted or discarded. Opened as a dialog with props { confirm: { title, detail,
// button, request, danger } }: Enter confirms (leaves `request` for the panel, see ops.js), Esc cancels.
// `danger` is for what can't be undone: there Enter cancels too. `loss`: what a worktree takes with it (worktree-loss.js).
// Drawn like Herdr's own confirm, which can only run an app command.

import { div, svg } from "gpui-kit";
import { Checkbox, v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, theme } from "herdr";
import * as ops from "./ops.js";
import { lossList } from "./worktree-loss.js";

export default class Confirm {
  init(cx) {
    this.includeUntracked = false;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  yes() {
    const p = props();
    const c = p.confirm;
    if (c.untrackedOnly && !this.includeUntracked) return;
    closeOverlay(p.overlay);
    ops.request(c.request.op === "discard-all" ? { ...c.request, includeUntracked: this.includeUntracked } : c.request);
  }

  render() {
    const t = theme();
    const p = props() ?? {}, c = p.confirm ?? {};
    const discardAll = c.request?.op === "discard-all";
    const blocked = c.untrackedOnly && !this.includeUntracked;
    const button = (id, label, bg, fg, onClick, disabled = false) =>
      h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1().border_color(id === "no" ? t.input : bg).bg(bg).text_color(fg)
        .disabled(disabled).when(disabled, (el) => el.opacity(0.5))
        .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88))).on_click(onClick).child(label);
    return v_flex()
      .id("confirm")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        // Not the Enter that chose this in the menu, still held down. What can't be undone needs a click.
        if (e.key === "enter") { if (!e.is_held) { if (c.danger) closeOverlay(p.overlay); else this.yes(); } }
        else if (e.key === "escape") closeOverlay(p.overlay);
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
      .child(h_flex().items_center().gap(8).child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground).child(c.title ?? "Are you sure?")).child(div().flex_none().text_size(11).text_color(t.dim).child(c.danger ? "Enter / Esc cancels" : "Esc")))
      .child((c.loss ? div().flex_none() : div().flex_1().min_h(0)).text_color(t.muted).child(c.detail ?? ""))
      .when(Boolean(c.loss), (el) => el.child(lossList(t, c.loss)))
      .when(discardAll, (el) => el.child(
        Checkbox.new("include-untracked").checked(this.includeUntracked).flex_none()
          .h(26).px(4).justify_center().rounded(5).text_color(t.foreground)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_change((checked, cx) => { this.includeUntracked = checked; cx.notify(); })
          .child(h_flex().gap(8).items_center()
            .child(h_flex().size(16).flex_none().items_center().justify_center().rounded(4).border_1()
              .border_color(this.includeUntracked ? t.accent : t.input)
              .when(this.includeUntracked, (box) => box.bg(t.accent).text_color(t.accent_foreground)
                .child(svg("mods/workspace-chrome/check.svg").size(12))))
            .child("Also remove untracked files")),
      ))
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .text_size(12)
          .child(button("no", "Cancel", t.raised, t.foreground, () => closeOverlay(p.overlay)))
          .child(button("yes", c.button ?? "Confirm", c.danger ? t.blocked : t.solid, c.danger ? "#ffffff" : t.solid_foreground, () => this.yes(), Boolean(blocked))),
      );
  }
}
