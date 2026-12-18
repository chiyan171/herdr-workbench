// Pure helpers for the agents listed under each space row (spaces-sidebar).
// Priority mirrors the Agents list: blocked > done > working > idle.
// An idle agent marked unread in mark-agents-unread counts as done here too.

export const AGENT_RANK = { blocked: 4, done: 3, working: 2, idle: 1 };

export function sortSpaceAgents(list, unread = {}) {
  const src = Array.isArray(list) ? list : [];
  return src
    .map((a) => (a.status === "idle" && unread[a.address] ? { ...a, status: "done", unread: true } : a))
    .map((a, i) => ({ a, i }))
    .sort((x, y) =>
      (AGENT_RANK[y.a.status] ?? 0) - (AGENT_RANK[x.a.status] ?? 0)
      || (Number(y.a.since) || 0) - (Number(x.a.since) || 0)
      || (Number(y.a.seq) || 0) - (Number(x.a.seq) || 0)
      || x.i - y.i)
    .map(({ a }) => a);
}

function cleanTitle(s) {
  let t = String(s ?? "").trim().replace(/^π\s*-\s*/, "");
  while (t && !/[\p{L}\p{N}]/u.test(t[0])) t = t.slice(1);
  return t.trim();
}

// Same idea as the Agents list: a named tab wins, else the agent's own telling title,
// else the program name. Automatic numeric tab names are not useful as labels.
export function agentLabel(a) {
  const tab = String(a?.tab_name ?? "").trim();
  const prog = a?.program?.name;
  const live = cleanTitle(a?.title);
  const auto = !tab || tab === prog || /^\d+$/.test(tab);
  const telling = live && live !== (a?.pane ?? a?.address) && live !== prog
    && !live.includes("@") && live.toLowerCase() !== String(a?.program?.key ?? "").toLowerCase();
  return (auto && telling ? live : tab) || prog || a?.pane_name || a?.address || "";
}

export const AGENT_FOLD_KEY = "spaces-sidebar.agentFold";
export const AGENT_VISIBLE_LIMIT = 5;

// Stored per-space overrides: { [spaceId]: { folded?: boolean, showAll?: boolean } }.
export function cleanAgentFold(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, v] of Object.entries(raw)) {
    if (!id || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const next = {};
    if (typeof v.folded === "boolean") next.folded = v.folded;
    if (typeof v.showAll === "boolean") next.showAll = v.showAll;
    if (Object.keys(next).length) out[id] = next;
  }
  return out;
}

export function setAgentFold(store, spaceId, patch) {
  const next = cleanAgentFold(store);
  if (!spaceId) return next;
  next[spaceId] = { ...(next[spaceId] ?? {}), ...patch };
  return next;
}

export function setAllAgentFold(store, spaceIds, folded) {
  let next = cleanAgentFold(store);
  for (const id of spaceIds ?? []) {
    if (id) next = setAgentFold(next, id, { folded: Boolean(folded), showAll: !folded });
  }
  return next;
}

// Spaces with active work open by default; all-idle spaces start folded so the tree stays short.
export function isSpaceAgentsFolded(store, spaceId, agents) {
  const override = cleanAgentFold(store)[spaceId];
  if (typeof override?.folded === "boolean") return override.folded;
  const list = Array.isArray(agents) ? agents : [];
  return list.length > 0 && !list.some((a) => (AGENT_RANK[a?.status] ?? 0) >= AGENT_RANK.working);
}

export function spaceAgentView(store, spaceId, agents, limit = AGENT_VISIBLE_LIMIT) {
  const list = Array.isArray(agents) ? agents : [];
  const max = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : AGENT_VISIBLE_LIMIT;
  const override = cleanAgentFold(store)[spaceId];
  const folded = typeof override?.folded === "boolean"
    ? override.folded
    : list.length > 0 && !list.some((a) => (AGENT_RANK[a?.status] ?? 0) >= AGENT_RANK.working);
  const showAll = override?.showAll === true;
  const visible = folded ? [] : showAll ? list : list.slice(0, max);
  return { folded, showAll, visible, hidden: list.length - visible.length };
}
