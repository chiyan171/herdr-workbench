// Modified from Herdr's `sheet-side` mod (version 0.1.19, Apache-2.0): see NOTICE at the repository
// root. Only its `top` and `foot` parts are kept: spaces-sidebar and mark-agents-unread draw the rest.
// Changes, each marked "names:": while shared `names.hidden` is on, the footer and the
// machine menu draw made-up machine names (alias.js); and the top has no "Search or run" field (it only
// opened the palette). The popups it opens itself are `side-names`.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, openOverlay, props, run, shared, spaces, theme, updates, window } from "herdr";
// names: a made-up machine name while shared `names.hidden` is on.
import * as alias from "./alias.js";
import { SidebarMenu, icon } from "./menus.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, sidebarMode, rememberWidth, toggleSidebar } from "./sidebar.js";

export default class SheetSide extends View {
  init(_props, cx) {
    const options = props();
    if (options?.menu) { this.menu = new SidebarMenu(cx); return; }
    this.part = options?.part;
  }

  close() {
    this.menu?.close?.();
  }

  button(t, id, glyph, label, action) {
    return h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(7)
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(icon(glyph, 15));
  }

  top(t, narrow, mac) {
    const label = narrow ? "Expand sidebar" : sidebarMode() === "hide" ? "Hide sidebar" : "Fold sidebar";
    const toggle = this.button(t, "sheet-sidebar-toggle", "sidebar", label,
      toggleSidebar);
    const hasLights = mac && !window()?.fullscreen;
    if (narrow) {
      // The bottom expand button stays clear of the native title bar at any zoom.
      const rail = h_flex().size_full().justify_center();
      return hasLights && window()?.titlebar === "none" ? rail : rail.pt(11).items_center().child(toggle);
    }

    // pt(11): the row's middle meets the tab labels' (46 - 35/2), one line across the top.
    // names: no "Search or run" field, on any platform: the toggle alone, at the right.
    return h_flex().size_full().pt(11).pr(8).items_center().justify_end().child(toggle);
  }

  footer(t, narrow) {
    const machine = spaces().find(s => s.active)?.machine ?? null;
    // names: made up while hidden; this computer's label stays.
    const label = machine ? (shared("names.hidden") === true ? alias.machine(machine) : machine) : "This computer";
    const openMachines = () => openOverlay({ mod: "side-names", kind: "popup", width: 256,
      props: { menu: "machines" } });
    const settings = this.button(t, "sheet-settings", "settings", "Settings", () => run("app.settings"))
      .relative().when(Boolean(updates().app.ready), el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.accent)));
    if (narrow) return h_flex().size_full().items_center().justify_center()
      .child(this.button(t, "sheet-machines", machine ? "server" : "monitor", label, openMachines).w(22))
      .child(settings.w(22));

    // A hairline like the one over Agents: a long list ends here instead of running into the footer.
    return h_flex().size_full().px(8).items_center().justify_between().border_t(1).border_color(t.border)
      .child(h_flex().id("sheet-machines").h(28).min_w(0).px(8).gap(9).items_center().rounded(7)
        .text_size(12.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().on_click(openMachines)
        .child(icon(machine ? "server" : "monitor", 15))
        .child(div().min_w(0).truncate().child(label)).child(icon("chevron-down", 13)))
      .child(settings);
  }

  render() {
    const t = theme();
    if (this.menu) return this.menu.render(t);
    const root = layout();
    const node = findNode(root, SIDEBAR.id);
    const width = node?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = !expanded(width);
    if (this.part === "top") rememberWidth(root, node);
    return this.part === "top" ? this.top(t, narrow, window()?.platform === "macos") : this.footer(t, narrow);
  }
}
