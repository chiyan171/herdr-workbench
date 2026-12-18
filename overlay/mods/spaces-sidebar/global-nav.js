// Pure state & layout helpers for the Codex-style left-sidebar global navigation bar
// (会话 / Prompt / 定时). Zero GPUI dependency so behavior is exhaustively property-tested.

export const GLOBAL_NAV_SPECS = [
  {
    id: "sessions",
    label: "会话",
    icon: "mods/session-manager/sessions.svg",
    mod: "session-manager",
    binding: "device",
    tabName: "Sessions",
    toggleWideCmd: "tabs-names.toggle-sessions-tab",
    togglePanelCmd: "tabs-names.toggle-sidebar-sessions",
  },
  {
    id: "prompts",
    label: "Prompt",
    icon: "mods/prompt-manager/prompts.svg",
    mod: "prompt-manager",
    binding: "global",
    tabName: "Prompts",
    toggleWideCmd: "tabs-names.toggle-prompts-tab",
    togglePanelCmd: "tabs-names.toggle-sidebar-prompts",
  },
  {
    id: "scheduler",
    label: "定时",
    icon: "mods/scheduler/scheduler.svg",
    mod: "scheduler",
    binding: "device",
    tabName: "Scheduler",
    toggleWideCmd: "tabs-names.toggle-scheduler-tab",
    togglePanelCmd: "tabs-names.toggle-sidebar-scheduler",
  },
];

export const GLOBAL_NAV_RAIL_MAX = 160;
export const GLOBAL_NAV_COMPACT_MAX = 220;

export function findLayoutNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findLayoutNode(child, id);
    if (found) return found;
  }
  return null;
}

export function computeGlobalNavMode(sidebarWidth) {
  const w = typeof sidebarWidth === "number" && Number.isFinite(sidebarWidth) ? sidebarWidth : Infinity;
  if (w < GLOBAL_NAV_RAIL_MAX) return "rail";
  if (w < GLOBAL_NAV_COMPACT_MAX) return "compact";
  return "expanded";
}

export function findWideGlobalTab(spec, space, panesByTab, toolTabs) {
  if (!spec || !space || !Array.isArray(space.tabs) || space.tabs.length === 0) return null;
  const tabSet = new Set(space.tabs.map((t) => t.id));
  const tracked = toolTabs?.[`${space.id}\n${spec.id}`];
  if (tracked && tabSet.has(tracked)) {
    const tp = panesByTab.get(tracked) ?? [];
    if (tp.length === 0 || tp.some((p) => p.mod === spec.mod)) return tracked;
  }
  for (let i = 0; i < space.tabs.length; i++) {
    const tab = space.tabs[i];
    const tp = panesByTab.get(tab.id);
    if (tp && tp.some((p) => p.mod === spec.mod)) return tab.id;
  }
  for (let i = 0; i < space.tabs.length; i++) {
    const tab = space.tabs[i];
    const tp = panesByTab.get(tab.id) ?? [];
    const hasTerminal = tp.some((p) => Boolean(p.terminal)) || (Array.isArray(tab.terminals) && tab.terminals.length > 0);
    if (!hasTerminal && tab.name === spec.tabName) return tab.id;
  }
  return null;
}

export function resolveGlobalNavItems({ root, activeSpace, allPanes = [], toolTabs = null }) {
  const panel = findLayoutNode(root, "panel");
  const body = findLayoutNode(panel, "panel-body");
  if (!body) return [];

  const panesByTab = new Map();
  if (Array.isArray(allPanes)) {
    for (let i = 0; i < allPanes.length; i++) {
      const p = allPanes[i];
      if (!p?.tab) continue;
      let list = panesByTab.get(p.tab);
      if (!list) { list = []; panesByTab.set(p.tab, list); }
      list.push(p);
    }
  }

  const selectedTabId = (activeSpace?.tabs ?? []).find((t) => t.active)?.id ?? null;
  const shownPanelId = panel && !panel.hidden ? (body.active ?? null) : null;

  const items = [];
  for (const spec of GLOBAL_NAV_SPECS) {
    if (findLayoutNode(body, spec.id)?.content?.mod !== spec.mod) continue;
    const panelOn = shownPanelId === spec.id;
    const wideTabId = findWideGlobalTab(spec, activeSpace, panesByTab, toolTabs);
    const wideActive = Boolean(wideTabId && wideTabId === selectedTabId);
    const bgOpen = Boolean(wideTabId && !wideActive);
    const active = panelOn || wideActive;
    const tip = wideActive
      ? `${spec.label} · 宽屏打开中（左键切回右侧边栏 · 右键关闭返回终端）`
      : panelOn
        ? `${spec.label} · 右侧边栏打开中（左键关闭 · 右键宽屏工作台）`
        : bgOpen
          ? `${spec.label} · 左键打开右侧边栏 · 右键切换至宽屏标签`
          : `${spec.label} · 左键右侧边栏 · 右键宽屏工作台`;
    items.push({ ...spec, panelOn, wideTabId, wideActive, bgOpen, active, tip });
  }
  return items;
}

export function resolveGlobalNavCommand(item, button = "left") {
  if (!item) return null;
  // Left = sidebar drawer (the default). Right keeps the explicit wide-workspace path.
  return button === "right" ? item.toggleWideCmd : item.togglePanelCmd;
}
