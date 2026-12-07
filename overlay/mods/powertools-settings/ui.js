import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, Textarea } from "gpui-base";

export const icon = (name, size) => svg(`mods/${["up", "down", "usage"].includes(name) ? "powertools-settings" : "workspace-chrome"}/${name}.svg`).size(size).flex_none();

export function button(t, id, label, action, glyph, primary = false) {
  const b = h_flex().id(id).h(28).flex_none().items_center().justify_center().rounded(7)
    .text_size(12.5).text_color(primary ? t.solid_foreground : t.foreground)
    .when(Boolean(action), el => el.cursor_pointer().hover(s => s.bg(primary ? t.accent : t.hover)).on_click((_e, cx) => action(cx)))
    .when(!action, el => el.opacity(0.35));
  return glyph ? b.w(28).tooltip(label).child(icon(glyph, 14))
    : b.px(10).border_1().border_color(t.border).bg(primary ? t.solid : t.raised).child(label);
}

export function toggle(t, id, label, on, action) {
  return h_flex().id(id).w(32).h(18).p(2).items_center().flex_none().rounded(10)
    .bg(on ? t.accent : t.input).when(on, el => el.justify_end())
    .cursor_pointer().tooltip(label).on_click((_e, cx) => action(cx))
    .child(div().size(14).rounded(7).bg(on ? t.accent_foreground : t.foreground));
}

// The pieces of Herdr 0.1.19's Settings (frame/settings/main.js): a row says what a
// setting is on the left with its control on the right, and wraps when narrow.
export function row(t, title, detail, control) {
  return h_flex().w_full().min_h(52).px(16).py(12).gap(12).items_center().flex_wrap()
    .child(v_flex().flex_grow(1).flex_basis(130).min_w(0).gap(3).child(div().text_size(13.5).text_color(t.foreground).child(title))
      .when(Boolean(detail), el => el.child(div().text_size(12).line_height("17px").text_color(t.muted).child(detail))))
    .child(div().flex_none().max_w_full().child(control));
}

// Rows in a rounded card, a line between each two.
export function card(t, rows) {
  return v_flex().w_full().rounded(11).border_1().border_color(t.border).bg(t.surface)
    .children(rows.map((r, i) => i ? r.border_t(1).border_color(t.border) : r));
}

export function heading(t, text) {
  return h_flex().items_center().gap(6).px(2).pb(8).text_size(13).font_semibold().text_color(t.foreground).child(text);
}

export function caption(t, text, color = t.muted) {
  return div().px(2).pt(8).text_size(12).line_height("17px").text_color(color).child(text);
}

export function input(t, state, multiline = false) {
  return (multiline ? Textarea.new(state).h(55).py(4) : Input.new(state).h(30))
    .w_full().px(8).rounded(6).bg(t.background).border_1().border_color(t.input).text_size(13).text_color(t.foreground);
}
