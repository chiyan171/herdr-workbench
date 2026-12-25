// Does a toast of Herdr come from a muted machine or agent.
import { isAgentMuted, normalizeMutedStore } from "./muted-agents.js";

/**
 * Return true when an incoming Herdr toast (`agent.focus` / `pane.focus`) targets a muted
 * remote agent or muted remote machine, so muted hosts never pop clickable focus-jumping toasts.
 */
export function shouldSuppressToast(toastProps, mutedStore, { agents = [], panes = [] } = {}) {
  if (!toastProps || typeof toastProps !== "object") return false;
  const action = toastProps.action;
  if (!action || typeof action !== "object") return false;
  const actName = String(action.name ?? "");
  if (actName !== "agent.focus" && actName !== "pane.focus") return false;
  const args = action.args && typeof action.args === "object" ? action.args : {};
  const norm = normalizeMutedStore(mutedStore);
  const terminal = typeof args.terminal === "string" ? args.terminal.trim() : "";
  if (terminal) return isAgentMuted(norm, terminal);
  const paneId = typeof args.pane === "string" ? args.pane.trim() : "";
  if (!paneId) return false;
  const pane = (Array.isArray(panes) ? panes : []).find((p) => p && p.pane === paneId);
  if (pane?.terminal) return isAgentMuted(norm, pane.terminal);
  const ag = (Array.isArray(agents) ? agents : []).find((a) => a && a.pane === paneId);
  if (ag) return isAgentMuted(norm, ag);
  return false;
}
