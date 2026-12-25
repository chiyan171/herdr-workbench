// An agent row's right-click menu, opened as a popup with props { menu: { address } }.
// ↑/↓ move, Enter runs, Esc closes. Drawn like Herdr's own menu.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, props, closeOverlay, shared, setShared, theme, keys, window, terminals, panes, spaces, notify } from "herdr";
import { marked, mark, unmark } from "./unread.js";
import { formatShortcut } from "./shortcut.js";
import * as pins from "./pins.js";
import { buildSessionReference, formatHerdrLocation } from "./session-text.js";
import { resolveLiveSessionId } from "./session-ref.js";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";
import {
  MACHINE_META_KEY,
  OPEN_ISOLATION_KEY,
  classifySharedDefaultRisk,
  isSharedDefaultSession,
  normalizeMachineMetaMap,
} from "./machine-meta.js";
import { MUTED_AGENTS_KEY, isMachineMuted, normalizeMutedStore, toggleMutedMachine } from "./muted-agents.js";
import { toggleMutedAgent } from "./muted-edit.js";

const MOD = "mark-agents-unread";

// The key bound to a command, for the hint on the right, written as Herdr's menus write it.
function shortcut(name) {
  return formatShortcut(keys().find((b) => b.action === name)?.keys, window()?.platform === "macos");
}

function rows(address) {
  // Drawn as the list draws it: a pin just asked for shows at once (pins.js).
  const a = pins.drawn(agents().filter((a) => a.address === address))[0];
  if (!a) return [];
  const unread = marked(address);
  // The toggle key acts on the agent being looked at: its hint belongs on that row only.
  const hint = a.focused ? shortcut(`${MOD}.toggle`) : "";
  const term = (terminals() ?? []).find((t) => String(t.address ?? t.id ?? "") === address) || null;
  const paneObj = (panes() ?? []).find((p) => (a.pane && p.pane === a.pane) || p.terminal === address) || null;
  const tabId = paneObj?.tab || a.tab || term?.labels?.["herdr.tab"] || "";
  const isSplitTab = Boolean(tabId && (panes() ?? []).filter((p) => p.tab === tabId).length > 1);
  const spaceObj = (spaces() ?? []).find((s) => (tabId && (s.tabs ?? []).some((tb) => tb.id === tabId)) || s.id === term?.labels?.["herdr.space"]) || null;
  const machine = spaceObj?.machine || a.machine || "";
  const sessionId = resolveLiveSessionId(term);
  const loc = formatHerdrLocation({ address, machine, pane: paneObj?.pane || a.pane || "", tab: tabId, space: spaceObj?.id || "" });
  const copyText = (cx, text, title, body) => {
    if (!text) return;
    cx.write_to_clipboard(text);
    notify({ title, body: body || text, level: "info", timeout: 2200 });
  };
  const sessionTitle = term?.title || a.title || a.name || "";
  return [
    ...(unread ? [{ label: "Mark as read", icon: `mods/${MOD}/read.svg`, hint, act: () => unmark(address) }]
      : a.status === "idle" ? [{ label: "Mark as unread", icon: `mods/${MOD}/unread.svg`, hint, act: () => mark(address) }] : []),
    { label: a.pinned ? "Unpin" : "Pin to the top", icon: `mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`, act: () => pins.toggle(a) },
    {
      label: "复制引用（给 Agent）",
      icon: "mods/file-explorer/copy.svg",
      hint: loc.terminalRef || "",
      rule: true,
      act: (cx) => copyText(
        cx,
        buildSessionReference({
          title: sessionTitle,
          agent: a.program?.name || term?.status?.app || "",
          sessionId,
          address,
          machine,
          pane: paneObj?.pane || a.pane || "",
          tab: tabId,
          space: spaceObj?.id || "",
          cwd: term?.foreground?.cwd || paneObj?.cwd || term?.cwd || "",
        }),
        "已复制跨会话引用",
      ),
    },
    {
      label: "复制位置 ID",
      icon: "mods/file-explorer/copy.svg",
      hint: loc.terminalRef || "",
      act: (cx) => copyText(cx, loc.terminalRef || loc.fullLocation, "已复制 Herdr 位置 ID"),
    },
    {
      label: "复制会话 ID",
      icon: "mods/file-explorer/copy.svg",
      hint: sessionId ? sessionId.slice(0, 8) : "未生成",
      act: (cx) => {
        if (!sessionId) {
          notify({ title: "会话 ID 暂不可用", body: `新会话尚未写入可解析 ID，可直接复制位置 ID (${loc.terminalRef || address})`, level: "warning", timeout: 2800 });
          return;
        }
        copyText(cx, sessionId, "已复制会话 ID");
      },
    },
    { label: "Prompt Queue…", icon: "mods/workspace-chrome/clock.svg", act: () => setShared("agent-orchestrator.open", { mode: "queue", terminal: address, at: Date.now() }) },
    { label: "Handoff 交接…", icon: "mods/pane-names/split-right.svg", act: () => setShared("agent-orchestrator.open", { mode: "handoff", terminal: address, at: Date.now() }) },
    {
      label: "压缩上下文 (/compact)",
      icon: "mods/pane-names/compact.svg",
      hint: "",
      act: () => {
        const cur = shared("agent-orchestrator.queue-op");
        const ops = Array.isArray(cur) ? cur : (cur ? [cur] : []);
        setShared("agent-orchestrator.queue-op", [...ops, {
          kind: "compact",
          terminal: address,
          preset: "default",
          agent: a.program?.key || "",
          at: Date.now(),
        }]);
      },
    },
    ...(() => {
      const remoteMachine = machine || (address.includes("/") ? address.split("/")[0] : "");
      if (!remoteMachine) return [];
      const curMuted = normalizeMutedStore(shared(MUTED_AGENTS_KEY));
      const hostMuted = isMachineMuted(curMuted, remoteMachine);
      const machineMeta = normalizeMachineMetaMap(shared(MACHINE_META_KEY))[remoteMachine] ?? null;
      const curSess = String(machineMeta?.session ?? "").trim();
      const sharedDef = isSharedDefaultSession(machineMeta);
      const peerRisk = classifySharedDefaultRisk(machineMeta, { ok: machineMeta?.peerProbeOk, peerCount: machineMeta?.peerCount, peers: machineMeta?.peers });
      return [
        {
          label: "屏蔽此远端会话",
          hint: remoteMachine,
          icon: "mods/workspace-chrome/minus.svg",
          rule: true,
          act: () => {
            const cur = normalizeMutedStore(shared(MUTED_AGENTS_KEY));
            const next = toggleMutedAgent(cur, address, { title: sessionTitle, machine: remoteMachine });
            try { localStorage.setItem(MUTED_AGENTS_KEY, JSON.stringify(next)); } catch {}
            setShared(MUTED_AGENTS_KEY, next);
            notify({ title: "已屏蔽远端会话", body: "可在 Agents 顶栏恢复", level: "info", timeout: 2600 });
          },
        },
        {
          label: hostMuted ? `取消静音 (${remoteMachine})` : `静音此机 (${remoteMachine})`,
          hint: hostMuted ? "已静音" : "屏蔽全部",
          icon: hostMuted ? "mods/workspace-chrome/check.svg" : "mods/workspace-chrome/server.svg",
          act: () => {
            const cur = normalizeMutedStore(shared(MUTED_AGENTS_KEY));
            const next = toggleMutedMachine(cur, remoteMachine);
            try { localStorage.setItem(MUTED_AGENTS_KEY, JSON.stringify(next)); } catch {}
            setShared(MUTED_AGENTS_KEY, next);
            notify({
              title: hostMuted ? `已取消静音 ${remoteMachine}` : `已静音整台机器 ${remoteMachine}`,
              body: hostMuted ? "该设备远端会话已恢复显示" : "Agents 列表、通知弹窗与角标已全部静音（可在顶栏恢复）",
              level: "info",
              timeout: 3000,
            });
          },
        },
        {
          label: "专属 Session 隔离…",
          hint: curSess ? `@${curSess}` : (peerRisk.isMultiPeer ? `共享·${peerRisk.peerCount}人` : (sharedDef ? "default" : "彻底隔离")),
          icon: "mods/workspace-chrome/layers.svg",
          act: () => setShared(OPEN_ISOLATION_KEY, { machine: remoteMachine, at: Date.now() }),
        },
      ];
    })(),
    // Unified session lifecycle (spaces-sidebar/space-sessions.js): graceful exit + pane/tab cleanup (Space-guarded),
    // optional low-frequency detach to shell, and permanent deletion. No conflicting `Close pane`.
    ...(a.pane ? [
      {
        label: "关闭会话",
        hint: isSplitTab ? "关闭窗格" : "关闭标签页",
        icon: "mods/workspace-chrome/x.svg",
        rule: true,
        act: () => setShared("spaces-sidebar.closeSession", { address, title: sessionTitle, at: Date.now() }),
      },
      {
        label: "退回到 Shell",
        hint: "保留标签页",
        icon: "mods/quick-actions/terminal.svg",
        act: () => setShared("spaces-sidebar.closeSession", { address, title: sessionTitle, keepShell: true, at: Date.now() }),
      },
      {
        label: "彻底删除会话…",
        hint: "不可恢复",
        icon: "mods/file-explorer/trash.svg",
        rule: true,
        danger: true,
        act: () => setShared("spaces-sidebar.deleteSession", {
          address,
          title: sessionTitle,
          agent: a.program?.key || (typeof term?.status === "object" ? term?.status?.app : "") || "",
          id: sessionId || "",
          machine,
          at: Date.now(),
        }),
      },
    ] : []),
  ];
}

export default class Menu {
  init(cx) {
    this.at = 0;
    this.overlay = props()?.overlay;
    if (this.overlay) enterOverlay(this.overlay, shared, setShared);
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  close() {
    if (this.overlay) leaveOverlay(this.overlay, shared, setShared);
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const list = rows(p.menu?.address);
    const choose = (r, cx) => {
      closeOverlay(this.overlay ?? p.overlay);
      r.act(cx);
    };
    // The popup is as tall as its rows, so nothing here may scroll.
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "escape") { cx.stop_propagation(); closeOverlay(this.overlay ?? p.overlay); return; }
        if (!list.length) return;
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") { if (list[this.at]) choose(list[this.at], cx); cx.stop_propagation(); return; }
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(list.map((r, i) => v_flex()
        .flex_none()
        .when(Boolean(r.rule) && i > 0, (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
        .child(h_flex()
          .id(`mi-${i}`)
          .flex_none()
          .h(31)
          .px(8)
          .gap(9)
          .rounded(7)
          .items_center()
          .justify_between()
          .text_color(r.danger ? (t.blocked ?? t.ansi1 ?? t.foreground) : t.foreground)
          .when(i === this.at, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => choose(r, cx))
          .child(svg(r.icon).size(14).flex_none().text_color(r.danger ? (t.blocked ?? t.ansi1 ?? t.muted) : t.muted))
          .child(div().flex_1().min_w(0).truncate().child(r.label))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(r.hint ?? "")))));
  }
}
