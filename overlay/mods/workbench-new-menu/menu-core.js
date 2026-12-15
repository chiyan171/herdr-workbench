// Pure helpers for Herdr's `+` (new-menu) popup.
// Zero Herdr/GPUI dependencies — 100% testable under Node.

export const ROW_HEIGHT = 31;
export const MAX_UNINSTALLED_SHOWN = 2;
export const MAX_VISIBLE_AGENT_ROWS = 8;
// 10px outer padding (p(5)) + 5 static rows (Terminal, Open URL, New space, New worktree, Open worktree)
// + 27px "Start an agent" section header + 11px divider (h(1) + my(5)).
export const STATIC_CHROME_HEIGHT = 10 + 5 * ROW_HEIGHT + 27 + 11;
export const MAX_MENU_HEIGHT = STATIC_CHROME_HEIGHT + MAX_VISIBLE_AGENT_ROWS * ROW_HEIGHT;

export function machineCacheKey(machine) {
  return typeof machine === "string" && machine.length > 0 ? machine : "";
}

export function readCachedAgents(cache, machine) {
  if (!cache || typeof cache !== "object") return [];
  const list = cache[machineCacheKey(machine)];
  return Array.isArray(list) ? list : [];
}

export function writeCachedAgents(cache, machine, agents) {
  const base = cache && typeof cache === "object" && !Array.isArray(cache) ? cache : {};
  return {
    ...base,
    [machineCacheKey(machine)]: Array.isArray(agents) ? agents : [],
  };
}

export function selectAgentChoices(agents, failed = false) {
  const list = Array.isArray(agents) ? agents.filter(Boolean) : [];
  const installed = list.filter((a) => Boolean(a.installed));
  const uninstalled = failed ? [] : list.filter((a) => !a.installed).slice(0, MAX_UNINSTALLED_SHOWN);
  const choices = [...installed, ...uninstalled];
  const statusText = failed
    ? "Could not check installed agents"
    : list.length === 0
      ? "Checking installed agents…"
      : null;
  return { installed, choices, statusText };
}

export function resolveShortcutAgent(key, modifiers, installed) {
  if (modifiers?.control || modifiers?.platform || modifiers?.alt) return null;
  const raw = String(key ?? "");
  if (!/^[1-9]$/.test(raw)) return null;
  const list = Array.isArray(installed) ? installed : [];
  return list[Number(raw) - 1] ?? null;
}

export function computeNewMenuHeight(choicesCount, hasStatusRow = false) {
  const rows = Math.max(1, Math.max(0, Number(choicesCount) || 0) + (hasStatusRow ? 1 : 0));
  const visibleRows = Math.min(MAX_VISIBLE_AGENT_ROWS, rows);
  const listHeight = visibleRows * ROW_HEIGHT;
  const menuHeight = Math.min(MAX_MENU_HEIGHT, STATIC_CHROME_HEIGHT + listHeight);
  return {
    rows,
    visibleRows,
    listHeight,
    menuHeight,
    scrolls: rows > MAX_VISIBLE_AGENT_ROWS,
  };
}
