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

// A space's sessions that aren't open are listed after its agents, newest first, a page at a time.
export const CLOSED_PAGE = 20;
export const unfiledId = (folderId) => `unfiled:${folderId}`;

export function spaceRowsView(store, spaceId, live, closed, pages = 1) {
  const open = Array.isArray(live) ? live : [];
  const rest = Array.isArray(closed) ? closed : [];
  const total = open.length + rest.length;
  const { folded, showAll } = spaceAgentView(store, spaceId, [...open, ...rest]);
  if (folded) return { folded, showAll, live: [], closed: [], hidden: total };
  const shownLive = showAll ? open : open.slice(0, AGENT_VISIBLE_LIMIT);
  const shownClosed = rest.slice(0, showAll ? CLOSED_PAGE * Math.max(1, pages) : AGENT_VISIBLE_LIMIT - shownLive.length);
  return { folded, showAll, live: shownLive, closed: shownClosed, hidden: total - shownLive.length - shownClosed.length };
}

// Agents that another agent started in a terminal of their own (`hc run` from inside one) are its helpers.
export function helperAddresses(terminals) {
  const byAddress = new Map((terminals ?? []).map((t) => [String(t?.address ?? ""), t]));
  const out = new Set();
  for (const [address, t] of byAddress) {
    const parent = t?.parent ? byAddress.get(String(t.parent)) : null;
    if (parent && (parent.program?.agent || parent.status)) out.add(address);
  }
  return out;
}

// The pane to resume a closed session in: its own terminal, else its pane, else the only terminal of its
// tab, and only when that is back at its shell.
export function shellPaneFor(item, tabs, panes, terminals, isShell) {
  if (!item?.tab || !(tabs ?? []).some((tab) => tab.id === item.tab)) return null;
  const termOf = new Map((terminals ?? []).map((t) => [String(t.address ?? ""), t]));
  const mine = (panes ?? []).filter((p) => p.tab === item.tab && p.terminal);
  const pane = mine.find((p) => p.terminal === item.terminal) ?? mine.find((p) => p.pane === item.pane) ?? (mine.length === 1 ? mine[0] : null);
  return pane && isShell(termOf.get(String(pane.terminal))) ? pane : null;
}

// Session ids named in the live terminals' commands, per machine: a session just resumed is open before
// the next catalog says so. Inspects foreground.argv first, then t.argv (e.g. while a slow shell is still
// starting it, while an agent runs a child tool, or when an agent like Pi scrubs foreground.argv).
export function runningTokens(terminals, isShell) {
  const out = new Set();
  const collect = (machine, arr) => {
    let sawSessionFlag = false;
    for (const arg of arr ?? []) {
      const s = String(arg);
      out.add(`${machine}\0${s}`);
      if (s === "--resume" || s === "--conversation" || s === "--session" || s === "resume") sawSessionFlag = true;
      if (s.startsWith("--") && s.includes("=")) {
        const val = s.slice(s.indexOf("=") + 1);
        out.add(`${machine}\0${val}`);
        if (s.startsWith("--resume=") || s.startsWith("--conversation=") || s.startsWith("--session=")) sawSessionFlag = true;
      } else if (s.includes(" ")) {
        for (const word of s.split(/[^\w.-]+/)) {
          if (word.length >= 8) out.add(`${machine}\0${word}`);
        }
      }
    }
    return sawSessionFlag;
  };
  for (const t of terminals ?? []) {
    if (t?.state !== "live" || isShell(t)) continue;
    const address = String(t.address ?? "");
    const machine = address.includes("/") ? address.slice(0, address.lastIndexOf("/")) : "";
    const hasFgSession = collect(machine, t.foreground?.argv);
    if (!hasFgSession && Array.isArray(t.argv) && t.argv.length > 2) {
      collect(machine, t.argv);
    }
  }
  return out;
}

export function resolveSpaceRowClick({ hasSessions = false } = {}) {
  return hasSessions ? "toggle" : "select";
}

export function shortAge(ts, now = Date.now()) {
  const m = Math.floor((now - (Number(ts) || 0)) / 60000);
  if (!ts || m < 0) return "";
  return m < 1 ? "<1m" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}
