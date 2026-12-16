// Pure, zero-dependency Agents sorting & grouping core (runs in QuickJS and Node property tests).
// Supports 3 modes:
//   - "priority":       Global priority sections (Needs you > Done > Working > Idle)
//   - "grouped":        Grouped by space (preserving stable space & tab/pane order)
//   - "space-priority": Grouped by space (stable outer space order), sorted by priority inside each space

export const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
export const RANK_TO_STATUS = { 4: "blocked", 3: "done", 2: "working", 1: "idle" };

export const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
export const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

export const SORTS = [
  { id: "priority", label: "Priority", icon: "mods/workspace-chrome/clock.svg" },
  { id: "grouped", label: "Grouped by space", icon: "mods/workspace-chrome/layers.svg" },
  { id: "space-priority", label: "Grouped by space · Priority", icon: "mods/mark-agents-unread/space-priority.svg" },
];

export function normalizeSortMode(raw) {
  if (raw === "grouped" || raw === "space-priority" || raw === "priority") return raw;
  return "priority";
}

export function resolveSortMeta(raw) {
  const id = normalizeSortMode(raw);
  return SORTS.find((s) => s.id === id) ?? SORTS[0];
}

export function isSpaceGroupedMode(raw) {
  const id = normalizeSortMode(raw);
  return id === "grouped" || id === "space-priority";
}

export function rankToStatus(rankNum) {
  return RANK_TO_STATUS[rankNum] ?? null;
}

export function comparePriority(a, b, { rankOf, sinceOf, indexOf }) {
  const rd = (rankOf(b) ?? 0) - (rankOf(a) ?? 0);
  if (rd !== 0) return rd;
  const sd = (sinceOf(b) ?? 0) - (sinceOf(a) ?? 0);
  if (sd !== 0) return sd;
  const qd = (b.seq ?? 0) - (a.seq ?? 0);
  if (qd !== 0) return qd;
  return (indexOf.get(a.address) ?? 0) - (indexOf.get(b.address) ?? 0);
}

/**
 * Group and sort visible top-level agents deterministically.
 * - Never global-sorts before space grouping (prevents splitting a space into multiple headers).
 * - Uses `rankOf(a)` (which includes sub-agent urgency) for both sorting and group `topStatus`.
 * - Produces complete, deduplicated `agentOrder` matching visual group order (including folded groups).
 */
export function buildAgentGroups(list, {
  mode = "priority",
  rankOf = (a) => RANK[a?.status] ?? 0,
  sinceOf = () => 0,
  labelOfSpace = (a) => a?.space_name || "",
} = {}) {
  const sortId = normalizeSortMode(mode);
  const src = Array.isArray(list) ? list : [];

  // Deduplicate input defensively while preserving first-seen index for total-order stability.
  const deduped = [];
  const seenAddr = new Set();
  const indexOf = new Map();
  for (let i = 0; i < src.length; i++) {
    const a = src[i];
    if (!a?.address || seenAddr.has(a.address)) continue;
    seenAddr.add(a.address);
    indexOf.set(a.address, deduped.length);
    deduped.push(a);
  }

  const cmp = (a, b) => comparePriority(a, b, { rankOf, sinceOf, indexOf });
  const pinned = deduped.filter((a) => a.pinned);
  const rest = deduped.filter((a) => !a.pinned);

  if (sortId === "priority" || sortId === "space-priority") {
    pinned.sort(cmp);
  }

  const groups = [];
  if (pinned.length > 0) {
    groups.push({ id: "pinned", label: "Pinned", status: null, idle: false, members: pinned });
  }

  if (sortId === "priority") {
    const sortedRest = [...rest].sort(cmp);
    const byRank = new Map();
    for (let i = 0; i < sortedRest.length; i++) {
      const a = sortedRest[i];
      const r = rankOf(a) || RANK.idle;
      const id = `sec-${r}`;
      let g = byRank.get(id);
      if (!g) {
        g = {
          id,
          label: SECTION[r] ?? SECTION[RANK.idle],
          status: SECTION_STATUS[r] ?? null,
          idle: r === RANK.idle,
          members: [],
        };
        byRank.set(id, g);
        groups.push(g);
      }
      g.members.push(a);
    }
  } else {
    // Group strictly by space ID (which includes `<machine>/` for remote machines, separating same-named spaces).
    const bySpace = new Map();
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      const spKey = String(a.space ?? "");
      const id = `sp-${spKey}`;
      let g = bySpace.get(id);
      if (!g) {
        g = {
          id,
          space: spKey,
          label: labelOfSpace(a),
          status: null,
          idle: false,
          members: [],
        };
        bySpace.set(id, g);
        groups.push(g);
      }
      g.members.push(a);
    }
    if (sortId === "space-priority") {
      for (const g of bySpace.values()) {
        g.members.sort(cmp);
      }
    }
  }

  // Compute group-level urgency rollup, status counts, and adaptive sub-sections from the EXACT same
  // `rankOf` used for sorting (includes sub-agent urgency).
  const orderedAgents = [];
  const agentOrder = [];
  const orderSeen = new Set();
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    let topRank = 0;
    const statusCounts = { blocked: 0, done: 0, working: 0, idle: 0 };
    const subMap = sortId === "space-priority" && g.id !== "pinned" ? new Map() : null;
    for (let j = 0; j < g.members.length; j++) {
      const a = g.members[j];
      const r = rankOf(a) || RANK.idle;
      if (r > topRank) topRank = r;
      const st = rankToStatus(r) ?? "idle";
      statusCounts[st] = (statusCounts[st] ?? 0) + 1;
      if (subMap) {
        const subId = `${g.id}::sec-${r}`;
        let sub = subMap.get(subId);
        if (!sub) {
          sub = {
            id: subId,
            rank: r,
            status: st,
            label: SECTION[r] ?? SECTION[RANK.idle],
            idle: r === RANK.idle,
            members: [],
          };
          subMap.set(subId, sub);
        }
        sub.members.push(a);
      }
      orderedAgents.push(a);
      if (!orderSeen.has(a.address)) {
        orderSeen.add(a.address);
        agentOrder.push(a.address);
      }
    }
    g.topRank = topRank;
    g.topStatus = rankToStatus(topRank);
    g.statusCounts = statusCounts;
    g.hasActive = (statusCounts.blocked + statusCounts.done + statusCounts.working) > 0;
    g.subSections = subMap ? [...subMap.values()] : [];
    // Adaptive rule (Option 1): show status sub-section headers inside a space ONLY when the space
    // has at least one active agent (blocked/done/working); all-idle spaces stay clean with a header summary.
    g.showSubSections = Boolean(subMap && g.hasActive);
  }

  return { mode: sortId, groups, orderedAgents, agentOrder };
}

/**
 * Auto-unfold only when keyboard/external focus *transitions* onto an agent hidden inside a folded group.
 * Never fights a user manually clicking a header to fold the group containing an already-focused agent.
 */
export function resolveAutoUnfoldGroup(groups, focusedAddress, lastFocusedAddress, foldedSet, idleOpen) {
  if (!focusedAddress || focusedAddress === lastFocusedAddress) return null;
  for (let i = 0; i < (groups?.length ?? 0); i++) {
    const g = groups[i];
    if (!g?.members?.some((a) => a.address === focusedAddress)) continue;
    if (g.idle) return idleOpen ? null : { kind: "idle", id: g.id };
    return foldedSet?.has?.(g.id) ? { kind: "group", id: g.id } : null;
  }
  return null;
}

/**
 * Resolve all folded ancestors (outer group + adaptive status sub-section) that must unfold
 * when focus transitions onto a hidden agent. Never fights manual folding when focus is unchanged.
 */
export function resolveAutoUnfoldTargets(groups, focusedAddress, lastFocusedAddress, foldedSet, idleOpen) {
  if (!focusedAddress || focusedAddress === lastFocusedAddress) return { unfoldIdle: false, unfoldIds: [] };
  let unfoldIdle = false;
  const unfoldIds = [];
  for (let i = 0; i < (groups?.length ?? 0); i++) {
    const g = groups[i];
    if (!g?.members?.some((a) => a.address === focusedAddress)) continue;
    if (g.idle) {
      if (!idleOpen) unfoldIdle = true;
    } else if (foldedSet?.has?.(g.id)) {
      unfoldIds.push(g.id);
    }
    if (g.showSubSections && Array.isArray(g.subSections)) {
      for (let j = 0; j < g.subSections.length; j++) {
        const sub = g.subSections[j];
        if (sub?.members?.some((a) => a.address === focusedAddress) && foldedSet?.has?.(sub.id)) {
          unfoldIds.push(sub.id);
        }
      }
    }
    break;
  }
  return { unfoldIdle, unfoldIds };
}

/**
 * Option A: Detect unfocused agents that transition directly from `working` -> `idle`
 * (e.g., CLIs like Pi or Codex that emit `idle` instead of `done` upon finishing a turn)
 * and return addresses to auto-mark unread (`{ left: true }`) so they show as `Done`
 * until the user focuses/views them.
 *
 * Strictly ignores:
 * - Initial render (`prevStatus` unknown)
 * - Currently focused agents
 * - Agents currently undergoing in-place session restart
 * - `done -> idle` transitions (user already viewed a native `done` agent)
 */
export function detectBackgroundFinishAddresses(rawAgents, prevStatusMap, {
  focusedPane = null,
  focusedAgent = null,
  activeRestarts = null,
  existingMarks = null,
} = {}) {
  const toMark = [];
  if (!Array.isArray(rawAgents) || !(prevStatusMap instanceof Map)) return toMark;
  for (let i = 0; i < rawAgents.length; i++) {
    const a = rawAgents[i];
    if (!a?.address) continue;
    const prev = prevStatusMap.get(a.address);
    if (prev !== "working" || a.status !== "idle") continue;
    if (a.focused) continue;
    if (focusedPane && a.pane && a.pane === focusedPane) continue;
    if (focusedAgent && a.address === focusedAgent) continue;
    if (activeRestarts?.has?.(a.address)) continue;
    if (existingMarks && existingMarks[a.address]) continue;
    toMark.push(a.address);
  }
  return toMark;
}
