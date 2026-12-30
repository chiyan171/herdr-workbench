// Context menus (Herdr's items). Opened as a popup with
// props { tab: "pane" | "tab" | "space" | "global", target }.
// ↑/↓ move, Enter runs, Esc closes. An item is [label, command, args];
// a command "worktree" opens the worktree dialog instead, and for "remove" the one of agent-orchestrator.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { appHome, checking, run, props, closeOverlay, openOverlay, shared, setShared, theme, keys, window, terminals, terminalRows, spaces, panes, focused, exec } from "herdr";
import { extractTuiSelectionFromAnsi } from "./tui-selection.js";
import { RUN, enterOverlay, leaveOverlay } from "./overlay-guard.js";

function readSelectedText(terminalAddr, sel) {
  if (!terminalAddr || !sel?.start || !sel?.end) return "";
  const [a, b] =
    sel.start.row < sel.end.row || (sel.start.row === sel.end.row && sel.start.col <= sel.end.col)
      ? [sel.start, sel.end]
      : [sel.end, sel.start];
  const out = [];
  let rowIdx = a.row;
  while (rowIdx <= b.row) {
    const count = Math.min(128, b.row - rowIdx + 1);
    const snap = terminalRows(terminalAddr, rowIdx, count);
    if (!snap || !Array.isArray(snap.rows) || !snap.rows.length) break;
    for (let i = 0; i < snap.rows.length; i++) {
      const r = rowIdx + i;
      const row = snap.rows[i];
      let col = 0;
      let line = "";
      for (const cell of row.cells ?? []) {
        const w = cell.wide ? 2 : 1;
        if ((r > a.row || col + w > a.col) && (r < b.row || col <= b.col)) {
          line += cell.text || " ";
        }
        col += w;
      }
      if (row.wrapped && r < b.row) {
        out.push(line);
      } else {
        out.push(line.replace(/\s+$/u, ""));
        if (r < b.row) out.push("\n");
      }
    }
    rowIdx += snap.rows.length;
  }
  return out.join("");
}

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

// A space's checkout: "main" (a repo's own), "linked" (a worktree), or null.
async function checkout(folder, on) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on, timeout: 10000 });
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on, timeout: 10000 });
  if (top.code !== 0 || common.code !== 0) return null;
  return common.stdout.trim() === `${top.stdout.trim()}/.git` ? "main" : "linked";
}

// The tabs that each of the rows for several tabs closes, as they are now.
function otherTabs(tg) {
  const ids = (spaces().find((s) => s.id === tg.space)?.tabs ?? []).map((c) => c.id), at = ids.indexOf(tg.id);
  return at < 0 ? {} : { others: ids.filter((id) => id !== tg.id), left: ids.slice(0, at), right: ids.slice(at + 1) };
}

function items(p, git) {
  p = p ?? {};
  const tg = p.target ?? {};
  switch (p.tab) {
    case "pane": {
      // A kept sub-agent can go back under its parent, still running.
      const all = terminals();
      const term = all.find((t) => t.address === tg.terminal);
      const parent = term?.parent && all.find((t) => t.address === term.parent);
      // Once they go to the program, Shift+right-click still opens this menu.
      const toProgram = term?.labels?.["herdr.right-click"] === "program";
      // A terminal shown outside a tab (a layout terminal block, a window) has
      // no pane to split, zoom or close: its pane is the block's id.
      const inTab = panes().some((pane) => pane.pane === tg.pane);
      const hasSelection = Boolean(term && (term.selection || (focused()?.terminal === term.address && focused()?.selection)));
      return [
        ...(term ? [["Copy", "terminal.copy", { pane: tg.pane, terminal: term.address, hasSelection }]] : []),
        ...(inTab
          ? [
              ["Rename", "pane.rename", { pane: tg.pane }],
              ["Split right", "pane.split", { direction: "right", pane: tg.pane }],
              ["Split down", "pane.split", { direction: "down", pane: tg.pane }],
              ["Zoom", "pane.zoom", { pane: tg.pane }],
            ]
          : []),
        ...(term
          ? [
              toProgram
                ? ["Use Herdr right-click menu", "terminal.right_click", { terminal: term.address, to: "menu" }]
                : ["Send right-clicks to pane", "terminal.right_click", { terminal: term.address, to: "program" }],
            ]
          : []),
        ...(parent ? [[`Send back to ${parent.name || parent.address}`, "terminal.park", { terminal: term.address }]] : []),
        ...(inTab ? [["Close pane", "tabs-names.close-pane", { pane: tg.pane }]] : []),
      ];
    }
    case "tab": {
      const { others, left, right } = otherTabs(tg);
      return [
        ["Rename", "tab.rename", { id: tg.id }],
        ["New tab", "tab.new", { space: tg.space }],
        ["Close", "tabs-names.close-tab", { id: tg.id }],
        ...(others?.length ? [["Close others", "tabs-names.close-tabs", { which: "others" }]] : []),
        ...(left?.length ? [["Close to the left", "tabs-names.close-tabs", { which: "left" }]] : []),
        ...(right?.length ? [["Close to the right", "tabs-names.close-tabs", { which: "right" }]] : []),
      ];
    }
    case "space":
      return [
        ["Rename", "space.rename", { id: tg.id }],
        ...(git ? [["New worktree", "worktree", { space: tg.id, action: "new" }], ["Open worktree", "worktree", { space: tg.id, action: "open" }]] : []),
        ...(git === "linked" ? [["Remove worktree", "worktree", { space: tg.id, action: "remove" }]] : []),
        ["Close", "space.close", { id: tg.id }],
      ];
    default:
      return [
        ["New space", "space.new", {}],
        ["Keybinds", "app.help", {}],
        ["Theme: graphite", "app.theme", { name: "graphite" }],
        ["Theme: ink", "app.theme", { name: "ink" }],
        ["Theme: moss", "app.theme", { name: "moss" }],
        ["Theme: atom one dark", "app.theme", { name: "atom-one-dark" }],
      ];
  }
}

function isCloseCommand(command) {
  return command.endsWith(".close") || ["tabs-names.close-tab", "tabs-names.close-tabs", "tabs-names.close-pane"].includes(command);
}

function menuIcon(command, args) {
  if (command === "terminal.copy") return "mods/file-explorer/copy.svg";
  const name = isCloseCommand(command) ? "x" : command.endsWith(".rename") ? "square-pen" : command.endsWith(".new") ? "plus" : command === "worktree" ? "git-branch" : command === "app.help" ? "terminal" : command === "app.theme" ? "settings" : command === "pane.split" ? (args?.direction === "down" ? "panel-bottom" : "panel-right") : command === "pane.zoom" ? "square" : "terminal";
  return `mods/workspace-chrome/${name}.svg`;
}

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

// The key bound to a command, for the hint on the right.
function shortcut(name, args) {
  // `pane.split:right` binds pane.split with { direction: "right" }.
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => (b.section === "global" || b.section === "terminal") && (b.action === name || b.action === `${name}:${value}`));
  return formatShortcut(k?.keys, window()?.platform === "macos");
}

export default class Menu extends View {
  init(_props, cx) {
    this.at = -1;
    this.git = null;
    this.selectedText = "";
    this.tuiSelectedText = "";
    this.hadSelection = false;
    this.handle = cx.focus_handle();
    this.handle.focus();
    const p = props();
    this.overlay = p?.overlay ?? null;
    this.cutoutRect = p?._cutout ?? null;
    if (!checking() && this.overlay) {
      enterOverlay(this.overlay, shared, setShared, this.cutoutRect ? { run: RUN, mod: "menu-names", rect: this.cutoutRect, r: 8 } : RUN);
    }
    if (p?.tab === "pane" && p.target?.terminal) {
      const addr = p.target.terminal;
      const term = terminals().find((t) => t.address === addr);
      const sel = term?.selection || (focused()?.terminal === addr ? focused()?.selection : null);
      if (sel) {
        this.hadSelection = true;
        this.selectedText = readSelectedText(addr, sel);
      } else if (!checking() && window()?.platform !== "windows") {
        const curPane = panes().find((pn) => pn.pane === p.target?.pane || pn.terminal === addr);
        const isAgent = Boolean(term?.program?.agent || curPane?.program?.agent || curPane?.app || term?.status);
        if (isAgent) {
          setShared("menu-names.tui-sel", { terminal: addr, text: "", pending: true, at: Date.now() });
          cx.spawn(async () => {
            const r = await exec("python3", [`${appHome()}/mods/menu-names/observe-ansi.py`, addr], { timeout: 1200 }).catch(() => null);
            const extracted = r && r.code === 0 ? extractTuiSelectionFromAnsi(r.stdout || "") : "";
            this.tuiSelectedText = extracted;
            setShared("menu-names.tui-sel", { terminal: addr, text: extracted, pending: false, at: Date.now() });
          });
        }
      }
    }
    const space = p?.tab === "space" && spaces().find((s) => s.id === p.target?.id);
    const folder = space && place(space);
    if (folder)
      cx.spawn(async (cx) => {
        this.git = await checkout(folder, space.machine).catch(() => null);
        cx.notify();
      });
  }

  close() {
    if (!checking() && this.overlay) leaveOverlay(this.overlay, shared, setShared);
  }

  choose(i, cx) {
    const p = props(), it = (this.rows ?? items(p, this.git))[i]; // the row that was clicked, also when a tab came or went since it was drawn
    if (!it) return;
    closeOverlay(p?.overlay);
    if (it[1] === "terminal.copy") {
      if (this.selectedText) {
        cx.write_to_clipboard(this.selectedText);
      } else if (this.tuiSelectedText) {
        cx.write_to_clipboard(this.tuiSelectedText);
        setShared("menu-names.tui-sel", null);
      } else if (it[2]?.pane && panes().some((p) => p.pane === it[2].pane || (it[2].terminal && p.terminal === it[2].terminal))) {
        const curTerm = terminals().find((t) => t.address === it[2].terminal);
        const curPane = panes().find((p) => p.pane === it[2].pane || p.terminal === it[2].terminal);
        const isAgent = Boolean(curTerm?.program?.agent || curPane?.program?.agent || curPane?.app || curTerm?.status);
        setShared("pane-names.copy-req", {
          pane: curPane?.pane || it[2].pane,
          terminal: it[2].terminal,
          hadSelection: this.hadSelection,
          isAgent,
          at: Date.now(),
        });
      } else {
        run("terminal.copy", {});
      }
    } else if (it[1] === "tabs-names.close-tab") {
      setShared("tabs-names.safeClose", { kind: "tab", tabId: it[2]?.id, at: Date.now() });
    } else if (it[1] === "tabs-names.close-tabs") {
      const tabs = otherTabs(p.target)[it[2].which] ?? [];
      if (tabs.length) setShared("tabs-names.safeClose", { items: tabs.map((tabId) => ({ kind: "tab", tabId })), anchorTabId: p.target.id, at: Date.now() });
    } else if (it[1] === "tabs-names.close-pane") {
      setShared("tabs-names.safeClose", { kind: "pane", paneId: it[2]?.pane, at: Date.now() });
    } else if (it[1] === "worktree" && it[2].action === "remove") {
      // Not Herdr's own dialog: that one doesn't say which ignored files go with it.
      const s = spaces().find((s) => s.id === it[2].space);
      if (s) setShared("agent-orchestrator.open", { mode: "worktree-close", space: s.id, folder: place(s), on: s.machine ?? null, at: Date.now() });
    } else if (it[1] === "worktree") openOverlay({ mod: "worktree", kind: "dialog", ...(it[2].action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }), props: it[2] });
    else run(it[1], it[2]);
  }

  render(cx) {
    const t = theme();
    const list = this.rows = items(props(), this.git);
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .on_window_mouse_move((e) => {
        const b = e?.bounds;
        if (checking() || !this.overlay || !b || !(b.width > 20) || !(b.height > 20)) return;
        const next = { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
        const prev = this.cutoutRect;
        if (prev && prev.x === next.x && prev.y === next.y && prev.w === next.w && prev.h === next.h) return;
        this.cutoutRect = next;
        enterOverlay(this.overlay, shared, setShared, { run: RUN, mod: "menu-names", rect: next, r: 8 });
      })
      .w_full()
      .min_w(0)
      .min_h(0)
      .overflow_hidden()
      .p(6)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = this.at < 0 ? 0 : (this.at + 1) % list.length;
        else if (e.key === "up") this.at = this.at < 0 ? list.length - 1 : (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") {
          if (this.at >= 0) this.choose(this.at, cx);
        }
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .children(
        list.map((it, i) =>
          v_flex()
            .when(i > 0 && ((isCloseCommand(it[1]) && !isCloseCommand(list[i - 1][1])) || it[1] === "app.help" || (it[1] === "app.theme" && list[i - 1][1] !== "app.theme") || list[i - 1][1] === "terminal.copy"), el => el.child(div().mx(8).my(4).h(1).bg(t.border)))
            .child(h_flex()
            .id(`mi-${i}`)
            .h(32)
            .px(8)
            .gap(8)
            .rounded(6)
            .items_center()
            .justify_between()
            .text_color(t.foreground)
            .when(i === this.at, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.choose(i, cx))
            .child(svg(menuIcon(it[1], it[2])).size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().min_w(0).truncate().child(it[0]))
            .child(div().text_size(11).text_color(t.dim).child(shortcut(it[1], it[2])))),
        ),
      );
  }
}
