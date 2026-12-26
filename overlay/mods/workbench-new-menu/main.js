// Modified from Herdr's `new-menu` mod (Apache-2.0): adds "打开网页 / URL…" and routes New worktree to agent-orchestrator.
import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, spaces, panes, knownAgents, run, openOverlay, closeOverlay, props, window, keys, shared, setShared, checking } from "herdr";
import {
  ROW_HEIGHT, computeNewMenuHeight, readCachedAgents, resolveNewTabFolder, resolveShortcutAgent,
  selectAgentChoices, writeCachedAgents,
} from "./menu-core.js";
import { scrollLane } from "./scroll-lane.js";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";

// The last agents each machine reported, shown at once while knownAgents() checks again.
const KNOWN = "new-menu.agents";

function formatShortcut(keys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (keys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    // A modifier-only stroke presses the first held key in GPUI's priority order.
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

function shortcut(name) {
  const k = keys().find(b => b.section === "global" && b.action === name);
  return formatShortcut(k?.keys, window()?.platform === "macos");
}

export default class NewMenu extends View {
  init(_props, cx) {
    this.overlay = props()?.overlay;
    if (!checking() && this.overlay) enterOverlay(this.overlay, shared, setShared);
    const target = spaces().find(s => s.id === props()?.space);
    const machine = (target ?? spaces().find(s => s.active))?.machine;
    this.agents = readCachedAgents(shared(KNOWN), machine);
    this.failed = false;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async cx => {
      try {
        this.agents = await knownAgents({ on: machine });
        this.failed = false;
        setShared(KNOWN, writeCachedAgents(shared(KNOWN), machine, this.agents));
      }
      catch { this.failed = true; }
      cx.notify();
    });
  }
  close() {
    if (!checking() && this.overlay) leaveOverlay(this.overlay, shared, setShared);
  }
  row(id, icon, name, action, hint = "", enabled = true) {
    const t = theme();
    return h_flex().id(id).h(ROW_HEIGHT).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim).when(enabled, el => el.hover(s => s.bg(t.selected)))
      .on_click(() => { if (enabled) { closeOverlay(this.overlay ?? props()?.overlay); action(); } })
      .child(icon).child(div().flex_1().child(name)).child(div().text_size(11).text_color(t.dim).child(hint));
  }
  render() {
    const t = theme();
    const space = spaces().find(s => s.id === props()?.space) ?? spaces().find(s => s.active);
    const folder = resolveNewTabFolder(space, panes());
    const tabTarget = folder ? { space: space?.id, folder } : { space: space?.id };
    const startAgent = agent => run("tab.new", { ...tabTarget, argv: agent.run });
    const { installed, choices, statusText } = selectAgentChoices(this.agents, this.failed);
    const { menuHeight } = computeNewMenuHeight(choices.length, Boolean(statusText));
    return v_flex().min_h(0).w_full().h(menuHeight).rounded(10).bg(t.popover).p(5).text_size(12.8)
      .id("new-menu").track_focus(this.handle)
      .on_key_down((e) => {
        const agent = resolveShortcutAgent(e.key, e.modifiers, installed);
        if (!agent) return;
        closeOverlay(this.overlay ?? props()?.overlay);
        startAgent(agent);
      })
      .child(this.row("terminal", svg("icons/shell.svg").size(14), "Terminal", () => run("tab.new", tabTarget), shortcut("tab.new")))
      .child(this.row("open-url", svg("mods/browser-annotator/browser.svg").size(14), "打开网页 / URL…", () => openOverlay({ mod: "browser-annotator", kind: "dialog", width: 460, height: 152, props: { openUrlDialog: true, space: space?.id } })))
      .child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child("Start an agent"))
      .child(v_flex().relative().w_full().flex_1().min_h(0).child(v_flex().id("nm-agents").flex_1().min_h(0).overflow_y_scroll()
        .children(choices.map((a, i) => this.row(a.key, a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14), a.name,
          () => startAgent(a), a.installed ? (i < 9 ? String(i + 1) : "") : "not installed", a.installed)))
        .when(Boolean(statusText), el => el.child(div().h(ROW_HEIGHT).px(9).flex().items_center().text_color(t.dim).child(statusText)))).child(scrollLane("nm-agents")))
      .child(div().h(1).mx(4).my(5).bg(t.border))
      .child(this.row("space", div().w(14).child("+"), "New space", () => run("space.new"), shortcut("space.new")))
      .child(this.row("worktree", svg("mods/workspace-chrome/branch.svg").size(14), "New worktree (+ Agent)…", () => setShared("agent-orchestrator.open", {
        mode: "worktree-create", space: space?.id, folder: folder ?? undefined, on: space?.machine ?? null, at: Date.now(),
      }), "", Boolean(space)))
      .child(this.row("worktree-open", svg("mods/workspace-chrome/branch.svg").size(14), "Open worktree\u2026", () => openOverlay({ mod: "worktree", kind: "dialog", width: 560, height: 480, props: { space: space?.id, folder: folder ?? undefined, action: "open" } }), "", Boolean(space)));
  }
}
