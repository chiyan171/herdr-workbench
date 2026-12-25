import { div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle, InputState, Input } from "gpui-base";
import { closeOverlay, hc, machines, props, run, setShared, shared, spaces } from "herdr";
// names: a made-up machine name while shared `names.hidden` is on.
import * as alias from "./alias.js";
import { scrollLane } from "./scroll-lane.js";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";

async function coreMachines() {
  const result = await hc(["machine", "ls", "--json"]);
  if (result.code !== 0) return null;
  try { return (JSON.parse(result.stdout).machines ?? []).filter(m => !m.temporary); } catch { return null; }
}

export function icon(name, size) {
  return svg(`mods/workspace-chrome/${name}.svg`).size(size).flex_none();
}

export class SidebarMenu {
  constructor(cx) {
    this.overlay = props()?.overlay ?? null;
    if (this.overlay) enterOverlay(this.overlay, shared, setShared);
    this.at = 0;
    this.focus = cx.focus_handle();
    this.focus.focus();
    this.scroll = ScrollHandle.new();
    this.query = "";
    this.searchInput = InputState.new({ value: "", placeholder: "搜索设备或分组…" });
    this.searchInput.on("change", (_e, cx) => {
      const next = this.searchInput.value();
      if (next !== this.query) {
        this.query = next;
        this.at = 0;
        cx.notify();
      }
    });
    cx.spawn(async cx => {
      try { this.coreMachines = await coreMachines(); cx.notify(); } catch {}
    });
  }

  close() {
    if (this.overlay) leaveOverlay(this.overlay, shared, setShared);
    this.scroll?.release?.();
    this.searchInput?.release?.();
  }

  machines() {
    const close = () => closeOverlay(props().overlay);
    const sp = spaces();
    const active = sp.find(s => s.active)?.machine ?? null;
    const next = machinesFromSpaces();
    const spaceCounts = new Map();
    for (const s of sp) {
      const m = s.machine ?? null;
      spaceCounts.set(m, (spaceCounts.get(m) ?? 0) + 1);
    }
    const coreByName = new Map();
    for (const cm of this.coreMachines ?? []) {
      if (cm?.name) coreByName.set(cm.name, cm);
    }
    const names = new Set([...machines(), ...(this.coreMachines ?? [])].map(m => m.name).filter(Boolean));
    for (const remote of [...names].sort()) {
      if (!next.has(remote)) next.set(remote, null);
    }
    // names: what is drawn is made up while hidden; the order and the actions use the real names.
    const hidden = shared("names.hidden") === true;
    const prefs = shared("spaces.machineView");
    const pinnedSet = new Set(Array.isArray(prefs?.pinnedIds) ? prefs.pinnedIds : []);
    const groupLabels = prefs?.groupLabels && typeof prefs.groupLabels === "object" ? prefs.groupLabels : {};
    const flatMode = prefs?.groupMode === "flat";
    const q = String(this.query ?? "").trim().toLowerCase();

    const hostCounts = new Map();
    if (!flatMode) {
      for (const name of next.keys()) {
        if (!name) continue;
        const h = String(coreByName.get(name)?.host ?? "").trim().toLowerCase();
        if (h) hostCounts.set(h, (hostCounts.get(h) ?? 0) + 1);
      }
    }

    const entries = [...next].map(([name, space]) => {
      const cm = name ? coreByName.get(name) : null;
      const key = !name ? "local" : (cm?.id ? `id:${cm.id}` : `name:${name}`);
      const host = name ? String(cm?.host ?? "").trim().toLowerCase() : "";
      const pinned = Boolean(name && pinnedSet.has(key));
      const connected = !name || cm?.state === "connected" || !cm;
      const count = spaceCounts.get(name) ?? 0;
      const label = name ? (hidden ? alias.machine(name) : name) : "This computer";
      let groupId = "";
      let groupLabel = "";
      if (!flatMode && name && host && (hostCounts.get(host) ?? 0) >= 2) {
        groupId = `host:${host}`;
        const rawG = groupLabels[groupId] || host;
        groupLabel = hidden ? alias.machine(rawG) : rawG;
      }
      return {
        name,
        space,
        label,
        icon: name ? "server" : "monitor",
        checked: name === active,
        pinned,
        connected,
        hint: count > 0 ? String(count) : (!connected ? (cm?.state || "offline").replace(/_/g, " ") : ""),
        groupId,
        groupLabel,
        action: () => {
          close();
          if (space) run("space.select", { id: space.id });
          else run("space.new", { machine: name ?? "" });
        },
      };
    });

    // Derive crisp prefix label for auto host groups without custom labels (e.g. `1012-cs`, `1012-pdf` -> `1012`)
    const byGroup = new Map();
    for (const e of entries) {
      if (!e.groupId) continue;
      if (!byGroup.has(e.groupId)) byGroup.set(e.groupId, []);
      byGroup.get(e.groupId).push(e);
    }
    for (const [gid, members] of byGroup) {
      if (groupLabels[gid]) continue;
      const prefixes = members.map((m) => {
        const hit = /^([A-Za-z0-9.]+)[-_].+/.exec(m.name || "");
        return hit ? hit[1] : "";
      });
      if (prefixes[0] && prefixes.every((p) => p.toLowerCase() === prefixes[0].toLowerCase())) {
        const nice = hidden ? alias.machine(prefixes[0]) : prefixes[0];
        for (const m of members) m.groupLabel = nice;
      }
    }

    const filtered = q
      ? entries.filter((e) => e.label.toLowerCase().includes(q) || (e.groupLabel && e.groupLabel.toLowerCase().includes(q)))
      : entries;

    filtered.sort((a, b) => {
      if ((a.name === null) !== (b.name === null)) return a.name === null ? -1 : 1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const ga = a.groupLabel || "";
      const gb = b.groupLabel || "";
      if (ga !== gb) return ga < gb ? -1 : 1;
      const la = (a.name || "").toLowerCase();
      const lb = (b.name || "").toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : 0;
    });

    const out = [];
    let lastGroup = "";
    for (const e of filtered) {
      if (e.groupLabel && e.groupLabel !== lastGroup) {
        out.push({ section: e.groupLabel, separated: out.length > 0 });
        lastGroup = e.groupLabel;
      } else if (!e.groupLabel && lastGroup) {
        lastGroup = "";
      }
      out.push(e);
    }
    const footerActions = [
      { label: "Add machine", icon: "plus", pinnedFooter: true, action: () => { close(); run("mod.open", { name: "machine-add-isolated" }); } },
      { label: "Manage machines", icon: "settings", pinnedFooter: true, action: () => { close(); run("app.settings", { section: "machines" }); } },
    ];
    return [...out, ...footerActions];
  }

  render(t) {
    const menu = this.machines();
    const selectable = menu.filter((item) => typeof item.action === "function");
    if (this.at >= selectable.length) this.at = Math.max(0, selectable.length - 1);
    const showSearch = Boolean(this.searchInput) && (selectable.length > 5 || Boolean(this.query));
    const scrollItems = menu.filter((it) => !it.pinnedFooter);
    const footerItems = menu.filter((it) => it.pinnedFooter);
    const renderItems = (list, idPrefix) => list.flatMap((item, i) => {
      if (item.section) {
        return [v_flex().flex_none()
          .when(Boolean(item.separated), (el) => el.child(div().mx(7).my(3).h(1).bg(t.border)))
          .child(div().px(8).pt(3).pb(2).text_size(10.5).font_medium().text_color(t.dim).child(item.section))];
      }
      const selIdx = selectable.indexOf(item);
      const row = h_flex().id(`${idPrefix}-${i}`).h(31).px(8).gap(9).rounded(7).items_center().flex_none()
        .text_color(t.foreground).when(selIdx === this.at, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => {
          this.at = selIdx;
          item.action();
          cx.notify();
        })
        .child(icon(item.icon, 14).text_color(item.connected === false ? t.blocked : t.muted))
        .child(div().flex_1().min_w(0).truncate().child(item.label))
        .when(Boolean(item.pinned), el => el.child(icon("pin", 11).text_color(t.dim)))
        .when(Boolean(item.hint), el => el.child(div().flex_none().text_size(11).text_color(item.connected === false ? t.blocked : t.dim).child(item.hint)))
        .when(item.checked, el => el.child(icon("check", 14)));
      return [row];
    });
    const listBody = renderItems(scrollItems, "menu-item");
    const footerBody = renderItems(footerItems, "menu-foot");
    const scrollable = Boolean(this.scroll) && scrollItems.length > 8;
    return v_flex().id("sheet-side-menu").track_focus(this.focus).w_full().min_h(0).p(5).rounded(10).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.query) { this.query = ""; try { this.searchInput?.set_value?.(""); } catch {} }
          else closeOverlay(props().overlay);
        } else if ((e.key === "up" || e.key === "down") && selectable.length > 0) {
          this.at = (this.at + (e.key === "down" ? 1 : selectable.length - 1)) % selectable.length;
          const targetItem = selectable[this.at];
          const rawIdx = scrollItems.indexOf(targetItem);
          if (rawIdx >= 0) this.scroll?.scroll_to_item(rawIdx);
        } else if (e.key === "enter") {
          selectable[this.at]?.action();
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .when(showSearch, el => el.child(
        h_flex().id("sheet-machines-search").flex_none().h(28).mx(3).mb(4).px(7).gap(5).items_center().rounded(7)
          .bg(t.background).border_1().border_color(t.input)
          .child(icon("search", 12).text_color(t.dim))
          .child(Input.new(this.searchInput).flex_1().min_w(0).h(22).text_size(12).text_color(t.foreground)),
      ))
      .when(scrollable, el => el.child(v_flex().relative().w_full().h(248).child(v_flex().id("sheet-side-menu-list").h_full().overflow_y_scroll().track_scroll(this.scroll).children(listBody)).child(scrollLane("sheet-side-menu-list"))))
      .when(!scrollable, el => el.children(listBody))
      .when(footerBody.length > 0, el => el.child(v_flex().flex_none().child(div().mx(7).my(4).h(1).bg(t.border)).children(footerBody)));
  }
}

function machinesFromSpaces() {
  const result = new Map([[null, null]]);
  for (const space of spaces()) {
    const name = space.machine ?? null;
    if (!result.get(name) || space.active) result.set(name, space);
  }
  return result;
}
