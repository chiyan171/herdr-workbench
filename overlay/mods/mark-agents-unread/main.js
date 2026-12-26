// Agents in grouped or priority views; parents take their most urgent sub-agent's place.
// An idle agent can be marked unread (unread.js): it is drawn as done until it's opened again.
// While shared `names.hidden` is on, every name drawn is a made-up one (alias.js); the order and
// every comparison still use the real ones.
// Drawn as Herdr 0.1.19's sheet-side agents list: its heading ("Agents 12", "2 need you" when
// grouped), rows, marks, the persisted Idle section and helper folds (localStorage
// `helpers.folded`, defaulting to the layout's Helpers option), and its instant pin (pins.js).

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { agents, terminals, panes, focused, spaces, machines, run, hc, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, layoutOptions, nextCommand, checking } from "herdr";
import { visibleAgents } from "./agent-state.js";
import Menu from "./menu.js";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";
import { KEY as UNREAD, marks, toggle } from "./unread.js";
import * as pins from "./pins.js";
import * as alias from "./alias.js";
import {
  ACTIVE_SORT, RANK, SORTS, buildAgentGroups, stampScopeActivity, detectBackgroundFinishAddresses, isSectionOpen, isSpaceGroupedMode, resolveAutoUnfoldTargets, resolveSortMeta, machineOfSpace, sidebarScopeOrder, toggleSectionOpen,
} from "./sort-core.js";
import { scrollLane } from "./scroll-lane.js";
import { hostTint } from "./host.js";
import { base, tidyTitle } from "./row-label.js";
import { MACHINE_META_KEY, classifySharedDefaultRisk, isSharedDefaultSession, normalizeMachineMetaMap } from "./machine-meta.js";
import { MUTED_AGENTS_KEY, isAgentMuted, normalizeMutedStore, toggleMutedMachine } from "./muted-agents.js";
import { canonMutedStore, clearMutedAll, filterMutedAgents, toggleMutedAgent } from "./muted-edit.js";

const MOD = "mark-agents-unread";
const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };
// How long a marked agent must be missing, its machine's layout readable, before its mark goes.
const GONE_MS = 10000;

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// The rail's » : back to the width the sidebar had, where Herdr 0.1.19's sidebar keeps it (per
// layout, `["sidebar.width", <layout>]`, else the layout it was cloned from, else the old key).
const expanded = (width) => typeof width === "number" && width >= 160;
const widthKey = (name = shared("layout")) => JSON.stringify(["sidebar.width", name]);
function expandSidebar() {
  const root = layout();
  const sidebar = find(root, "sidebar");
  if (!sidebar) return;
  const source = root?.cloned_from?.name;
  const width = [sidebar.size?.px, shared(widthKey()), source ? shared(widthKey(source)) : null, shared("sidebar.width")].find(expanded) ?? 268;
  run("layout.resize", { id: "sidebar", px: width });
}

// Agent address -> helpers folded (true) or shown (false), as the person last chose (as sheet-side).
// Read fresh each time: several copies of this mod share the store, and none may write over
// another's click.
function helperChoices() {
  try {
    const value = JSON.parse(localStorage.getItem("helpers.folded") ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
const saveHelperChoices = (choices) => localStorage.setItem("helpers.folded", JSON.stringify(choices));

function readMutedStore() {
  const fromShared = shared(MUTED_AGENTS_KEY);
  if (fromShared && typeof fromShared === "object") return normalizeMutedStore(fromShared);
  try {
    return normalizeMutedStore(JSON.parse(localStorage.getItem(MUTED_AGENTS_KEY) ?? "{}"));
  } catch {
    return normalizeMutedStore(null);
  }
}

function writeMutedStore(next) {
  const norm = normalizeMutedStore(next);
  try { localStorage.setItem(MUTED_AGENTS_KEY, JSON.stringify(norm)); } catch {}
  setShared(MUTED_AGENTS_KEY, norm);
  return norm;
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it,
// and at an emoji ("🔴 login", "❤️ deploy"), except for known status marks.
const clean = (s) => (s ?? "").replace(/^(?:π\s*-\s*|\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
// A kept sub-agent (one with a pane) is in agents() too: it keeps its own status, done included.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const sortOf = () => resolveSortMeta(shared("agents.sort"));

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

export default class Agents extends View {
  init(_props, cx) {
    const p = props();
    if (p?.sortMenu || p?.mutedMenu) {
      this.overlay = p.overlay ?? null;
      if (!checking() && this.overlay) enterOverlay(this.overlay, shared, setShared);
      if (p.mutedMenu) this.mutedScroll = ScrollHandle.new();
      return;
    }
    // Opened by itself as a popup: a row's menu.
    if (props()?.menu) {
      this.other = new Menu();
      this.other.init(cx);
      return;
    }
    this.folded = new Set(); // non-idle groups/sub-sections folded this session
    this.idleExpanded = new Set(); // space-priority default-folded Idle spaces/sub-sections expanded this session
    // The Idle section starts folded and remembers whether it is open (as sheet-side).
    this.idleOpen = localStorage.getItem("idle.open") === "true";
    this.scroll = ScrollHandle.new();
    this._lastFocusedAddr = null;
    this._agentSnapshots = new Map(); // addr -> last known agent object (keeps row stable during in-place restart)
    this._prevRawStatus = new Map();  // addr -> previous raw status (detects unfocused working -> idle finish)
    this._suppressScrollUntil = 0;    // suppresses sidebar scroll jumps during & right after in-place session restart
    this.missing = {}; // marked agent -> since when it hasn't been listed
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    // Each space's last start (an agent in it began working or asked), for the grouped views' order;
    // kept across restarts.
    try { this.scopeStarted = JSON.parse(localStorage.getItem("scopes.started") ?? "{}"); } catch { this.scopeStarted = {}; }
    if (!this.scopeStarted || typeof this.scopeStarted !== "object" || Array.isArray(this.scopeStarted)) this.scopeStarted = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    this.writingPins = new Set(); // addresses whose pin this copy is writing now: one write per row
    let persistedMuted = normalizeMutedStore(null);
    try { persistedMuted = normalizeMutedStore(JSON.parse(localStorage.getItem(MUTED_AGENTS_KEY) ?? "{}")); } catch {}
    const sharedMutedRaw = shared(MUTED_AGENTS_KEY);
    if (sharedMutedRaw && typeof sharedMutedRaw === "object") {
      this._muted = normalizeMutedStore(sharedMutedRaw);
      this._mutedCanon = canonMutedStore(this._muted);
      if (!checking() && this._mutedCanon !== canonMutedStore(persistedMuted)) {
        try { localStorage.setItem(MUTED_AGENTS_KEY, JSON.stringify(this._muted)); } catch {}
      }
    } else {
      this._muted = persistedMuted;
      this._mutedCanon = canonMutedStore(persistedMuted);
      if (!checking() && (Object.keys(persistedMuted.agents).length || Object.keys(persistedMuted.machines).length)) {
        setShared(MUTED_AGENTS_KEY, persistedMuted);
      }
    }
    // Background work: not in a check, which would leave the loop and the timer stranded.
    if (checking()) return;
    // One-time default: the new active-only priority view; the previous three modes stay selectable.
    if (shared("agents.sort.defaultActiveMigrated") !== true) {
      setShared("agents.sort", ACTIVE_SORT);
      setShared("agents.sort.defaultActiveMigrated", true);
    }
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        try { this.command(cmd); } catch (e) { console.log(`mark-agents-unread command error: ${e?.message ?? e}`); }
        cx.notify();
      }
    });
    // The ages move on: redrawn only while the window shows and there are agents (as sheet-side).
    cx.timer.every(30000, (cx) => { if (window()?.visible && agents().length) cx.notify(); });
  }

  close() {
    this.other?.close?.();
    if (!checking() && this.overlay) leaveOverlay(this.overlay, shared, setShared);
    this.scroll?.release?.();
    this.mutedScroll?.release?.();
  }

  mutedStore() {
    const fromShared = shared(MUTED_AGENTS_KEY);
    if (fromShared && typeof fromShared === "object") {
      const norm = normalizeMutedStore(fromShared);
      const c = canonMutedStore(norm);
      if (c !== this._mutedCanon) {
        this._muted = norm;
        this._mutedCanon = c;
        if (!checking()) {
          try { localStorage.setItem(MUTED_AGENTS_KEY, JSON.stringify(norm)); } catch {}
        }
      }
      return this._muted;
    }
    if (!checking() && (Object.keys(this._muted.agents).length || Object.keys(this._muted.machines).length)) {
      setShared(MUTED_AGENTS_KEY, this._muted);
    }
    return this._muted;
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  // Stamped with the agent's own `since` when Herdr knows it (it is also left alone by a look at a
  // done agent), so an agent first seen after a restart shows how long it has really been so.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: typeof a.since === "number" ? Math.min(a.since, now) : now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
    // A helper fold outlives its agent only as long as the agent's age record does (as sheet-side).
    const choices = helperChoices();
    const stale = Object.keys(choices).filter((k) => !listed.has(k) && !(k in this.changed));
    if (stale.length) { for (const k of stale) delete choices[k]; saveHelperChoices(choices); }
  }

  // Moves the spaces whose agents started (working, or blocked asking) to the top of the grouped
  // views, at the time they started (track() stamps it); a finish leaves them where they are.
  trackScopes(list, now) {
    const { next, dirty } = stampScopeActivity(this.scopeStarted, list, { enteredAt: (a) => this.since(a), now });
    if (!dirty) return;
    this.scopeStarted = next;
    localStorage.setItem("scopes.started", JSON.stringify(next));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  // The pin requests (pins.js), from render(): writes those not written yet, one write per row at a
  // time, drops those that have served, and redraws when an instant look runs out. Each task first
  // waits `cx.sleep()`, out of the draw (see AGENTS.md).
  pinWork(all, raw, now, cx) {
    const asked = Object.entries(all);
    if (!asked.length) return;
    for (const [address, entry] of asked) {
      if (!entry || entry.accepted || this.writingPins.has(address)) continue;
      this.writingPins.add(address);
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        try {
          // A newer click while a write runs: that one is written next, so a slow pin can't
          // overwrite a later unpin.
          for (let next = pins.pending()[address]; next && !next.accepted; next = pins.pending()[address]) {
            let ok = false;
            try {
              const r = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
              ok = r.code === 0;
            } catch {}
            const latest = pins.pending();
            if (latest[address]?.id !== next.id) continue;
            const rest = { ...latest };
            if (ok) rest[address] = { ...next, accepted: true };
            else delete rest[address];
            setShared(pins.KEY, rest);
            break;
          }
        } finally {
          this.writingPins.delete(address);
        }
        cx.notify();
      });
    }
    const done = pins.served(all, new Map(raw.map((a) => [a.address, a.pinned])), now);
    if (done.length && !this.cleaningPins) {
      this.cleaningPins = true;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        this.cleaningPins = false;
        const latest = pins.pending();
        const gone = new Set(pins.served(latest, new Map(agents().map((a) => [a.address, a.pinned]))));
        if (gone.size) setShared(pins.KEY, Object.fromEntries(Object.entries(latest).filter(([k]) => !gone.has(k))));
      });
    }
    const wake = pins.nextExpiry(all, now);
    if (wake !== null && wake !== this.pinWake) {
      this.pinWake = wake;
      cx.spawn(async (cx) => {
        await cx.sleep(Math.max(0, wake - Date.now()) + 20);
        cx.notify();
      });
    }
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  // Key commands: "toggle" marks the agent being looked at unread, or read again.
  command(c) {
    if (c !== "toggle") return;
    const a = agents().find((a) => a.focused);
    if (a) toggle(a.address);
  }

  menu(a) {
    openOverlay({ mod: MOD, kind: "popup", width: 248, props: { menu: { address: a.address } } });
  }

  // The unread marks, less the ones that have served: the agent was opened again after the
  // focus had been elsewhere, it is no longer idle (it says for itself now), or it is gone.
  // A missing agent may only be unlisted while a layout loads: its mark waits.
  settle(list, now) {
    const all = marks();
    const by = new Map(list.map((a) => [a.address, a]));
    const at = focused()?.pane;
    let next = null;
    for (const [address, m] of Object.entries(all)) {
      const a = by.get(address);
      let keep = m;
      if (!a) {
        const machine = address.includes("/") ? address.split("/")[0] : null;
        const ready = machines().some((x) => x.name === machine && x.layout === "ready");
        // Only time with the layout readable counts.
        if (!ready) delete this.missing[address];
        else if (now - (this.missing[address] ??= now) >= GONE_MS) keep = null;
      } else {
        delete this.missing[address];
        if (a.status !== "idle" || (a.focused && m.left)) keep = null;
        else if (!m.left && !a.focused && at && at !== a.pane) keep = { left: true };
      }
      if (keep === m) continue;
      next ??= { ...all };
      if (keep) next[address] = keep;
      else { delete next[address]; delete this.missing[address]; }
    }
    if (next) setShared(UNREAD, next);
    return next ?? all;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(6)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(div().flex_none().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .flex_none()
        .h(32)
        .px(8)
        .gap(8)
        .rounded(8)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(s.icon).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  mutedMenu(t) {
    const hidden = shared("names.hidden") === true;
    const store = readMutedStore();
    const mutedMachines = Object.entries(store.machines).sort(([, a], [, b]) => (b.at || 0) - (a.at || 0));
    const mutedAgents = Object.entries(store.agents).sort(([, a], [, b]) => (b.at || 0) - (a.at || 0));
    const hasAny = mutedMachines.length > 0 || mutedAgents.length > 0;
    const finishIfEmpty = (next, cx) => {
      if (Object.keys(next.machines).length === 0 && Object.keys(next.agents).length === 0) {
        closeOverlay(props().overlay);
      } else {
        cx.notify();
      }
    };
    const rows = [];
    if (mutedMachines.length > 0) {
      rows.push(div().flex_none().px(8).pt(4).pb(2).text_size(11).text_color(t.dim).child("已静音设备"));
      for (const [mName] of mutedMachines) {
        const shown = hidden ? alias.machine(mName) : mName;
        rows.push(h_flex()
          .id(`unmute-m-${mName}`)
          .flex_none().h(32).px(8).gap(8).rounded(8).items_center().justify_between()
          .text_color(t.foreground).hover((el) => el.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => {
            const next = writeMutedStore(toggleMutedMachine(store, mName));
            finishIfEmpty(next, cx);
          })
          .child(svg("mods/workspace-chrome/server.svg").size(13).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().child(shown))
          .child(div().flex_none().text_size(11).text_color(t.accent).child("恢复")));
      }
    }
    if (mutedAgents.length > 0) {
      rows.push(div().flex_none().px(8).pt(mutedMachines.length ? 8 : 4).pb(2).text_size(11).text_color(t.dim).child("已屏蔽会话"));
      for (const [addr, meta] of mutedAgents) {
        const machine = meta?.machine || (addr.includes("/") ? addr.split("/")[0] : "");
        const shownTitle = hidden ? alias.label(meta?.title || addr) : (meta?.title || addr);
        const shownMachine = machine ? (hidden ? alias.machine(machine) : machine) : "";
        const chipInk = machine ? (t[hostTint(machine)] ?? t.accent) : t.dim;
        rows.push(h_flex()
          .id(`unmute-a-${addr}`)
          .flex_none().h(32).px(8).gap(8).rounded(8).items_center().justify_between()
          .text_color(t.foreground).hover((el) => el.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => {
            const next = writeMutedStore(toggleMutedAgent(store, addr));
            finishIfEmpty(next, cx);
          })
          .child(div().flex_1().min_w(0).truncate().child(shownTitle))
          .when(Boolean(shownMachine), (el) => el.child(h_flex().h(16).px(6).gap(4).flex_none().items_center().rounded(4)
            .bg(tint(chipInk, "1F")).text_color(chipInk).text_size(10).font_medium()
            .child(svg("mods/workspace-chrome/server.svg").size(10).flex_none())
            .child(div().max_w(84).truncate().child(shownMachine))))
          .child(div().flex_none().text_size(11).text_color(t.accent).child("恢复")));
      }
    }
    const listBody = rows.length > 8
      ? v_flex().relative().w_full().child(v_flex().id("muted-scroll").max_h(280).overflow_y_scroll().track_scroll(this.mutedScroll).children(rows)).child(scrollLane("muted-scroll"))
      : v_flex().w_full().children(rows);
    return v_flex()
      .w_full()
      .p(6)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().flex_none().px(8).pt(4).pb(6).items_center().justify_between()
        .child(div().text_size(11).font_medium().text_color(t.dim).child("已屏蔽远端会话"))
        .when(hasAny, (el) => el.child(div().id("muted-clear-all").text_size(11).text_color(t.accent).cursor_pointer()
          .hover((s) => s.opacity(0.8))
          .on_click(() => {
            writeMutedStore(clearMutedAll(store));
            closeOverlay(props().overlay);
          })
          .child("全部恢复"))))
      .when(!hasAny, (el) => el.child(div().px(8).py(8).text_size(12).text_color(t.dim).child("暂无已屏蔽的远端设备或会话")))
      .when(hasAny, (el) => el.child(listBody));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(24)
      .pr(8)
      .rounded(8)
      .h(28)
      .flex_none()
      .items_center()
      .when(on, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .cursor_pointer()
      .on_click(() => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(16).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(this.hidden && (k.name || k.template) ? alias.label(k.name || k.template, k.program?.name) : k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // Sheet-side's mark. compact: a ! for blocked where a header already says "Needs you".
  // Every other state sits in a 14 px slot: a spinner, an idle ring, a done dot.
  status(t, a, compact = false) {
    if (a.status === "blocked") return h_flex().h(20).px(compact ? 4 : 6).flex_none().items_center().justify_center().rounded(6)
      .bg(tint(t.blocked, "26")).text_color(t.blocked).text_size(11).font_semibold().child(compact ? "!" : "Needs you");
    const slot = h_flex().w(14).flex_none().items_center().justify_center();
    if (a.status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
    const dot = div().size(7).rounded_full();
    if (a.status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
    return a.status === "done" ? slot.child(dot.bg(t.done)) : slot;
  }

  render(cx) {
    const t = theme();
    if (this.other) return this.other.render();
    if (props()?.sortMenu) return this.sortMenu(t);
    if (props()?.mutedMenu) return this.mutedMenu(t);
    const collapsed = narrow();
    const sort = sortOf();
    // Hide names: read here, used by subRow() too.
    const hidden = this.hidden = shared("names.hidden") === true;
    const now = Date.now();
    // A pin or unpin just asked for shows at once (pins.js): the order, the Pinned group and the
    // buttons all go by it.
    const asked = pins.pending();
    // agents() may still include a previous foreground process after its shell returns.
    const all = terminals();
    const restartingMap = shared("session-manager.restarting") ?? {};
    const activeRestarts = new Set(
      Object.entries(restartingMap)
        .filter(([, meta]) => meta && Number(meta.expiresAt || 0) > now)
        .map(([addr]) => addr),
    );
    if (activeRestarts.size > 0) {
      this._suppressScrollUntil = Math.max(this._suppressScrollUntil, now + 2500);
    }
    const mutedStore = this.mutedStore();
    const { visible: core, muted: mutedList } = filterMutedAgents(visibleAgents(agents(), all), mutedStore);
    const liveTermAddrs = new Set(all.filter((t) => t.state === "live").map((t) => String(t.address ?? t.id ?? "")));
    for (const a of core) this._agentSnapshots.set(a.address, a);
    for (const addr of this._agentSnapshots.keys()) {
      if (!liveTermAddrs.has(addr) || isAgentMuted(mutedStore, addr)) this._agentSnapshots.delete(addr);
    }
    // Keep any restarting agent's row stably in place during the brief exit-to-shell -> relaunch gap
    // so the sidebar NEVER flickers, shifts height, or jumps scroll position on session restart.
    if (activeRestarts.size > 0) {
      const present = new Set(core.map((a) => a.address));
      const focusedPaneId = focused()?.pane;
      for (const addr of activeRestarts) {
        if (present.has(addr) || !liveTermAddrs.has(addr) || isAgentMuted(mutedStore, addr)) continue;
        const snap = this._agentSnapshots.get(addr);
        if (snap && !isAgentMuted(mutedStore, snap)) core.push({ ...snap, focused: Boolean(focusedPaneId && snap.pane === focusedPaneId) });
      }
    }
    if (!checking()) this.pinWork(asked, core, now, cx);
    const raw = pins.drawn(core, asked, now);
    const curFocused = focused();
    const autoDoneAddrs = detectBackgroundFinishAddresses(raw, this._prevRawStatus, {
      focusedPane: curFocused?.pane ?? null,
      focusedAgent: curFocused?.agent ?? null,
      activeRestarts,
      existingMarks: marks(),
    });
    if (autoDoneAddrs.length > 0) {
      const nextMarks = { ...marks() };
      for (const addr of autoDoneAddrs) nextMarks[addr] = { left: true };
      setShared(UNREAD, nextMarks);
    }
    for (const a of raw) {
      if (a?.address) this._prevRawStatus.set(a.address, a.status);
    }
    for (const addr of this._prevRawStatus.keys()) {
      if (!liveTermAddrs.has(addr) || isAgentMuted(mutedStore, addr)) this._prevRawStatus.delete(addr);
    }
    const unread = this.settle(raw, now);
    // A marked idle agent reads as done from here on: its dot, its section, its place.
    let list = raw.map((a) => (a.status === "idle" && unread[a.address] ? { ...a, status: "done", unread: true } : a));
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    this.migratePins(all);
    const shown = focused()?.agent;
    this.track(list, now);
    this.trackScopes(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority" || sort.id === ACTIVE_SORT;
    const bySpacePriority = sort.id === "space-priority";
    const groupedBySpace = isSpaceGroupedMode(sort.id);
    // A helper's done is its own row's news: it doesn't pull a working parent out of Working.
    const kidRank = (k) => { const s = kidStatus(k, this.listed); return RANK[s === "done" ? "idle" : s] ?? 0; };
    const subsByParent = new Map(list.map((a) => [a.address, collapsed ? [] : this.tree(all, a.address)]));
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...(subsByParent.get(a.address) ?? []).map((s) => kidRank(s.t)))]));
    const rankOf = (a) => urgency.get(a.address) ?? 0;
    const { groups, orderedAgents, agentOrder } = buildAgentGroups(list, {
      mode: sort.id,
      rankOf,
      sinceOf: (a) => this.since(a),
      labelOfSpace: (a) => (hidden ? alias.project(a.space_name || "") : a.space_name || ""),
      scopeOrder: sidebarScopeOrder(shared("space.folders")?.root, spaces().map((s) => s.id)),
      scopeActiveAt: this.scopeStarted,
    });
    list = orderedAgents;
    setAgentOrder(agentOrder);

    // Map focused agent (or focused sub-agent) back to its owning top-level row for auto-unfold & scroll reveal.
    let focusedTopAddr = list.find((a) => a.focused || a.address === shown)?.address ?? null;
    if (!focusedTopAddr && shown) {
      for (const [parentAddr, subs] of subsByParent) {
        if (subs.some((s) => s.t.address === shown)) { focusedTopAddr = parentAddr; break; }
      }
    }
    const isRestartScrollSuppressed = activeRestarts.size > 0 || now < this._suppressScrollUntil;
    const unfoldTargets = isRestartScrollSuppressed
      ? { unfoldIdle: false, unfoldIds: [] }
      : resolveAutoUnfoldTargets(groups, focusedTopAddr, this._lastFocusedAddr, this.folded, this.idleOpen, this.idleExpanded);
    if (unfoldTargets.unfoldIdle) {
      this.idleOpen = true;
      localStorage.setItem("idle.open", "true");
    }
    for (const id of unfoldTargets.unfoldIds) {
      this.folded.delete(id);
    }
    const focusChanged = Boolean(!isRestartScrollSuppressed && focusedTopAddr && focusedTopAddr !== this._lastFocusedAddr);
    if (focusedTopAddr || !isRestartScrollSuppressed) {
      this._lastFocusedAddr = focusedTopAddr;
    }

    // Helper folds, as the person chose them (localStorage `helpers.folded`). Until they choose, the
    // layout's Helpers option decides; a helper that needs you always shows (as sheet-side).
    const choices = helperChoices();
    const foldedDefault = layoutOptions().helpers === "folded";
    const helpersOf = (a, subs) => {
      const forced = subs.some((s) => kidStatus(s.t, this.listed) === "blocked");
      return { forced, folded: subs.length > 0 && (choices[a.address] ?? foldedDefault) && !forced };
    };
    const toggleHelpers = (a, folded) => (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };

    const withKids = (a, i, compactBlocked = byPriority) => {
      const subs = subsByParent.get(a.address) ?? [];
      const helpers = helpersOf(a, subs);
      const r = row(a, i, subs, helpers, compactBlocked);
      if (helpers.folded) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, compactBlocked))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one. Forced open by a
    // blocked helper, it is only a sign.
    const fold = (a, subs, { folded, forced }) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      return h_flex()
        .id(`fold-${a.address}`)
        .gap(2)
        .flex_none()
        .items_center()
        .text_size(12)
        .text_color(folded ? (t[top] ?? t.dim) : t.dim)
        .when(!forced, (el) => el
          .h(20)
          .px(4)
          .rounded(4)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(folded ? "Show helpers" : "Hide helpers")
          .on_click(toggleHelpers(a, folded)))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none())
        .when(folded, (el) => el.child(String(subs.length)));
    };

    // A row's detail is a tab someone named or the agent's own title, never an automatic
    // tab number unless two rows would otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const paneList = panes();
    const leads = leadPanes(paneList);
    const cwdOf = new Map(paneList.map((p) => [p.pane, p.cwd]));
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    // An SSH host's chip (host.js): marked where the row or header doesn't sit under one already.
    const readyHosts = new Set((machines() ?? []).filter((m) => m?.layout === "ready").map((m) => m.name));
    const machineMetaMap = normalizeMachineMetaMap(shared(MACHINE_META_KEY));
    const hostChip = (name, id) => {
      const on = readyHosts.has(name), ink = on ? (t[hostTint(name)] ?? t.accent) : t.dim;
      const shown = hidden ? alias.machine(name) : name;
      const meta = machineMetaMap[name];
      const peerRisk = classifySharedDefaultRisk(meta, { ok: meta?.peerProbeOk, peerCount: meta?.peerCount, peers: meta?.peers });
      const sessTag = meta?.session
        ? ` · @${meta.session}`
        : peerRisk.isMultiPeer
          ? ` · 共享·${peerRisk.peerCount}人（右键可隔离/静音）`
          : isSharedDefaultSession(meta)
            ? " · default（右键可隔离/静音）"
            : "";
      return h_flex().id(id).h(16).px(6).gap(4).flex_none().items_center().rounded(4)
        .bg(tint(ink, "1F")).text_color(ink).text_size(10).font_medium()
        .tooltip(`SSH 远程机 ${shown} · ${on ? "已连接" : "未连接"}${sessTag}`)
        .child(svg("mods/workspace-chrome/server.svg").size(10).flex_none())
        .child(div().max_w(96).truncate().child(shown));
    };

    const row = (a, i, subs = [], helpers = { folded: false, forced: false }, compactBlocked = byPriority) => {
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        // A fixed cell centered in the rail (as sheet-side): the rail is wider where window buttons sit above it.
        const where = (hidden ? `${alias.project(a.space_name || "")} · ${alias.label(a.tab_name || "", a.program?.name)}` : `${a.space_name} · ${a.tab_name}`)
          + (machine ? ` · SSH ${hidden ? alias.machine(machine) : machine}` : "");
        return h_flex().flex_none().justify_center().child(h_flex()
          .id(`ag-${a.address}`)
          .w(36)
          .h(28)
          .px(2)
          .gap(4)
          .rounded(6)
          .flex_none()
          .items_center()
          .when(a.focused, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .tooltip(where)
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .on_mouse_down("right", () => this.menu(a))
          .child(h_flex().flex_1().min_w(0).justify_end()
            .child(icon(a.program, 15, t.foreground) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))
          .child(this.status(t, a, true)));
      }
      const pic = icon(a.program, 15, t.foreground);
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          pins.toggle(a);
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Unified graceful session close (keeps anti-misclick guard: inline × only shown for unpinned idle agents).
      const closable = !isPinned && a.status === "idle" && Boolean(a.pane);
      const close = div()
        .id(`close-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("关闭会话")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          setShared("spaces-sidebar.closeSession", { address: a.address, title: name, at: Date.now() });
          this.hovered = null;
          cx.notify();
        })
        .child(svg("mods/pane/close.svg").size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      // Under a space header the header carries the host; a flat row says it after its space.
      const underHeader = groupedBySpace && !isPinned;
      const full = byPriority || isPinned;
      // The ring of an idle agent marks it unread; the dot of a marked one, read again.
      // A wider target than the dot, in the same room: the mark's 14 px slot.
      const dot = this.status(t, a, compactBlocked && !isPinned);
      const mark = a.unread || a.status === "idle"
        ? h_flex()
          .id(`mark-${a.address}`)
          .size(20)
          .mx(-3)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(8)
          .cursor_pointer()
          .hover((s) => s.bg(tint(t.done, "40")))
          .tooltip(a.unread ? "Mark as read" : "Mark as unread")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            toggle(a.address);
          })
          .child(dot)
        : dot;
      // The session's title leads; where no space header above says it, its space follows in
      // small muted type (row-label.js drops a title's tail that only repeats space or folder).
      // A flat row with nothing but a tab number reads its space instead.
      const scoped = full && Boolean(a.space_name) && more != null;
      const own = more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      const name = full && !scoped ? a.space_name || label(a) : tidyTitle(own, [a.space_name, base(cwdOf.get(a.pane))]);
      // Hide names: what the row says, made up.
      const shownName = !hidden ? name : full && !scoped && a.space_name ? alias.project(name) : alias.label(name, a.program?.name);
      const shownScope = hidden ? alias.project(a.space_name || "") : a.space_name;
      const shownMore = hidden && more ? alias.label(more, a.program?.name) : more;
      const shownMachine = hidden && machine ? alias.machine(machine) : machine;
      const tip = [hidden ? alias.project(a.space_name || "") : a.space_name, shownMore, shownMachine].filter(Boolean).join(" · ");
      return h_flex()
        .id(`ag-${a.address}`)
        .h(32)
        .px(8)
        .gap(8)
        .rounded(8)
        .flex_none()
        .items_center()
        .when(a.focused, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .cursor_pointer()
        .tooltip(tip)
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .on_mouse_down("right", () => this.menu(a))
        // The icon folds the helpers too, unless one needs you.
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`).flex_none()
          .when(subs.length > 0 && !helpers.forced, el => el.on_click(toggleHelpers(a, helpers.folded))).child(pic)))
        .child(h_flex().flex_1().min_w(0).items_center().gap(6)
          .child(div().flex_1().min_w(0).truncate().text_color(idle ? t.muted : t.foreground).child(shownName))
          // One line, "title  [host] space": the title first, then where it runs and what it belongs to;
          // the space sits last, beside the time, so local and remote rows line their spaces up.
          .when(Boolean(machine) && !underHeader, el => el.child(hostChip(machine, `host-${a.address}`)))
          .when(scoped, el => el.child(div().flex_none().max_w(96).truncate().text_size(11).text_color(t.dim).child(shownScope))))
        .when((shared("agent-orchestrator.queue-counts")?.[a.address]?.count ?? 0) > 0, el => {
          const qc = shared("agent-orchestrator.queue-counts")[a.address];
          return el.child(div().flex_none().px(6).h(16).flex().items_center().rounded(4).bg(t.raised).text_size(10)
            .text_color(qc.paused ? t.blocked : t.accent).child(`Q·${qc.count}`));
        })
        .when(subs.length > 0, el => el.child(fold(a, subs, helpers)))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered === a.address && closable, el => el.child(close))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(12).text_color(t.dim).child(duration(now - when))))
        .child(mark);
    };

    // A group's header, as sheet-side draws it; it folds the group. Folded, it says how many and the
    // most urgent state (including sub-agent urgency via g.topStatus). The Idle section starts folded.
    // In `space-priority`, each space is rendered as a crisp 3-level tree (inspired by Codex/ZCode/Orca):
    //   Level 1: High-contrast semibold Scope header with left chevron + right active pill (or muted count)
    //   Level 2: Indented tree-rail status pill (Working/Done/Needs you/Idle) only when the Scope has active agents
    //   Level 3: Indented session rows along a continuous 1px vertical tree rail
    const foldCtx = { foldedSet: this.folded, idleExpandedSet: this.idleExpanded, idleOpen: this.idleOpen };
    const isOpen = (g) => isSectionOpen(g, foldCtx);
    const isSubOpen = (sub) => isSectionOpen(sub, foldCtx);
    const toggleItem = (item) => {
      const res = toggleSectionOpen(item, foldCtx);
      if (res.persistIdleOpen !== null) {
        this.idleOpen = res.persistIdleOpen;
        localStorage.setItem("idle.open", String(this.idleOpen));
      }
    };
    const spaceSummary = (g) => {
      const c = g.statusCounts;
      if (!c) return null;
      if (!g.hasActive) {
        return c.idle > 0
          ? h_flex().gap(4).flex_none().items_center().text_size(11).text_color(t.dim)
            .child(div().size(5.5).flex_none().rounded_full().border(1.3).border_color(t.dim))
            .child(String(c.idle))
          : null;
      }
      const items = [];
      if (c.blocked > 0) {
        items.push(h_flex().h(20).px(6).gap(4).flex_none().items_center().rounded(9999)
          .bg(tint(t.blocked, "22")).text_color(t.blocked).text_size(11).font_semibold()
          .child(`! ${c.blocked}`));
      }
      if (c.done > 0) {
        items.push(h_flex().h(20).px(6).gap(4).flex_none().items_center().rounded(9999)
          .bg(tint(t.done, "1E")).text_color(t.done).text_size(11).font_semibold()
          .child(div().size(6).rounded_full().bg(t.done))
          .child(String(c.done)));
      }
      if (c.working > 0) {
        items.push(h_flex().h(20).px(6).gap(4).flex_none().items_center().rounded(9999)
          .bg(tint(t.working, "20")).text_color(t.working).text_size(11).font_semibold()
          .child(svg("mods/workspace-chrome/spinner.svg").size(10).text_color(t.working).spin(900))
          .child(String(c.working)));
      }
      return items.length ? h_flex().gap(6).flex_none().items_center().children(items) : null;
    };
    const header = (g, isFirstSpace = false, compactTop = false) => {
      const open = isOpen(g);
      const top = g.topStatus;
      const showSpaceTree = bySpacePriority && g.id !== "pinned";
      const summary = showSpaceTree ? spaceSummary(g) : null;
      if (showSpaceTree) {
        const quietIdle = !g.hasActive && !open;
        return h_flex()
          .id(g.id)
          .mt(isFirstSpace ? 4 : compactTop ? 1 : 6)
          .h(28)
          .pl(6)
          .pr(12)
          .gap(6)
          .flex_none()
          .items_center()
          .rounded(8)
          .text_size(12)
          .text_color(quietIdle ? t.muted : t.foreground)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .cursor_pointer()
          .on_click((_e, cx) => {
            toggleItem(g);
            cx.notify();
          })
          .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
          .child(div().flex_1().min_w(0).font_semibold().truncate().child(g.label))
          .when(Boolean(machineOfSpace(g.space)), (el) => el.child(hostChip(machineOfSpace(g.space), `host-${g.id}`)))
          .when(Boolean(summary), (el) => el.child(summary));
      }
      return h_flex()
        .id(g.id)
        .mt(4)
        .h(28)
        .px(8)
        .gap(8)
        .flex_none()
        .items_center()
        .text_size(12)
        .text_color(g.idle ? t.muted : t[g.status] ?? t.dim)
        .child(div().font_medium().truncate().child(g.label))
        .when(Boolean(g.space && machineOfSpace(g.space)), (el) => el.child(hostChip(machineOfSpace(g.space), `host-${g.id}`)))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .rounded(8)
        .hover((s) => s.bg(t.hover))
        .cursor_pointer()
        .on_click((_e, cx) => {
          toggleItem(g);
          cx.notify();
        })
        .child(div().flex_1())
        .when(!open && groupedBySpace && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
        .when(!open || g.idle, (el) => el.child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).flex_none().text_color(t.dim)));
    };
    const treeWrap = (el, extraPl = 0) => div()
      .ml(11)
      .pl(7 + extraPl)
      .border_l(1)
      .border_color(tint(t.dim, "28"))
      .flex_none()
      .child(el);
    const subHeader = (sub) => {
      const open = isSubOpen(sub);
      const accent = sub.idle ? t.dim : (t[sub.status] ?? t.dim);
      const glyph = sub.status === "working"
        ? svg("mods/workspace-chrome/spinner.svg").size(9.5).flex_none().text_color(accent).spin(900)
        : sub.status === "blocked"
          ? div().flex_none().text_size(10).font_bold().text_color(accent).child("!")
          : sub.idle
            ? div().size(5.5).flex_none().rounded_full().border(1.3).border_color(t.dim)
            : div().size(5.5).flex_none().rounded_full().bg(accent);
      const inner = h_flex()
        .id(sub.id)
        .h(24)
        .px(2)
        .flex_none()
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          toggleItem(sub);
          cx.notify();
        })
        .child(h_flex()
          .h(20)
          .px(8)
          .gap(6)
          .flex_none()
          .items_center()
          .rounded(8)
          .bg(tint(accent, sub.idle ? "14" : "1C"))
          .text_size(11)
          .font_semibold()
          .text_color(sub.idle ? t.muted : accent)
          .child(glyph)
          .child(`${sub.label} · ${sub.members.length}`))
        .child(div().flex_1())
        .when(!open || sub.idle, (el) => el.child(div().pr(6).child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim))));
      return treeWrap(inner, 0);
    };
    let focusedRowIdx = -1;
    let rows;
    if (collapsed) {
      rows = list.flatMap((a, idx) => {
        if (a.address === focusedTopAddr) focusedRowIdx = idx;
        return withKids(a, idx);
      });
    } else {
      rows = [];
      let spaceIndex = 0;
      let prevSpaceOpen = false;
      for (const g of groups) {
        const showSpaceTree = bySpacePriority && g.id !== "pinned";
        const isFirstSpace = showSpaceTree && spaceIndex === 0;
        const open = isOpen(g);
        const showDivider = showSpaceTree && spaceIndex > 0 && (prevSpaceOpen || open);
        if (showDivider) {
          rows.push(div().mx(6).mt(6).h(1).flex_none().bg(tint(t.dim, "1A")));
        }
        const compactTop = showSpaceTree && spaceIndex > 0 && !showDivider;
        if (showSpaceTree) {
          spaceIndex++;
          prevSpaceOpen = open;
        }
        rows.push(header(g, isFirstSpace, compactTop));
        if (!open) continue;
        if (g.showSubSections) {
          for (const sub of g.subSections) {
            rows.push(subHeader(sub));
            if (!isSubOpen(sub)) continue;
            for (let mIdx = 0; mIdx < sub.members.length; mIdx++) {
              const a = sub.members[mIdx];
              if (a.address === focusedTopAddr) focusedRowIdx = rows.length;
              rows.push(...withKids(a, mIdx, true).map((el) => treeWrap(el, 4)));
            }
          }
        } else {
          for (let mIdx = 0; mIdx < g.members.length; mIdx++) {
            const a = g.members[mIdx];
            // Pinned stays flat, one line a session, scope by scope: a small gap where the scope changes.
            if (g.id === "pinned" && mIdx > 0 && a.space !== g.members[mIdx - 1].space) rows.push(div().h(4).flex_none());
            if (a.address === focusedTopAddr) focusedRowIdx = rows.length;
            const built = withKids(a, mIdx);
            rows.push(...(showSpaceTree ? built.map((el) => treeWrap(el, 0)) : built));
          }
        }
      }
    }
    if (focusChanged && focusedRowIdx >= 0) {
      this.scroll?.scroll_to_item?.(focusedRowIdx);
    }

    // Sheet-side's heading: "Agents 12", and grouped by space (no "Needs you" group then), how many need you.
    const needs = byPriority ? 0 : raw.filter((a) => a.status === "blocked").length;
    const shownCount = sort.id === ACTIVE_SORT ? list.length : raw.length;
    const mutedMachineCount = Object.keys(mutedStore.machines).length;
    const mutedAgentRuleCount = Object.keys(mutedStore.agents).length;
    const hasMuted = mutedList.length > 0 || mutedMachineCount > 0 || mutedAgentRuleCount > 0;
    const totalMuted = Math.max(mutedList.length, mutedMachineCount + mutedAgentRuleCount);
    const heading = h_flex()
      .h(32)
      .flex_none()
      .mx(8)
      .mt(6)
      .px(8)
      .items_center()
      .justify_between()
      .text_size(12)
      .font_medium()
      .text_color(t.dim)
      .child(h_flex().gap(6).items_center().child("Agents")
        .when(raw.length > 0, (el) => el.child(div().text_color(t.dim).opacity(0.8).child(String(shownCount))))
        .when(needs > 0, (el) => el.child(div().text_color(t.blocked).child(`${needs} ${needs === 1 ? "needs" : "need"} you`))))
      .child(h_flex().gap(4).items_center()
        .when(hasMuted, (el) => el.child(h_flex()
          .id("ag-muted-pill")
          .h(20)
          .px(6)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(8)
          .bg(t.raised)
          .text_size(11)
          .text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .cursor_pointer()
          .tooltip("管理已屏蔽的远端设备与会话")
          .on_click(() => openOverlay({ mod: MOD, kind: "popup", width: 288, props: { mutedMenu: true } }))
          .child(`已屏蔽 ${totalMuted}`)))
        .child(h_flex()
          .id("ag-sort")
          .size(26)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(8)
          .text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .cursor_pointer()
          .tooltip(`Sort agents: ${sort.label}`)
          .on_click(() => openOverlay({ mod: MOD, kind: "popup", width: 244, props: { sortMenu: true } }))
          .child(svg(sort.icon).size(15).flex_none())));

    return v_flex()
      .size_full()
      .min_w(0)
      .min_h(0)
      .overflow_hidden()
      .text_size(13)
      .when(!collapsed, (el) => el.child(heading))
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(16).text_size(12).line_height("18px").text_color(t.dim)
          .tooltip("Older versions and agents inside tmux may not report it.")
          .child("Agents show up here once they report their status.")),
      )
      .child(v_flex().relative().w_full().flex_1().min_h(0).child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).pb(4).overflow_y_scroll().track_scroll(this.scroll).children(rows)).child(scrollLane("ag-list")))
      .when(collapsed, (el) =>
        el.child(h_flex().h(28).flex_none().items_center().justify_center()
          .child(div().id("collapse").text_color(t.dim).hover((s) => s.text_color(t.foreground)).tooltip("Expand sidebar")
            .on_click(expandSidebar).child("»"))),
      );
  }
}
