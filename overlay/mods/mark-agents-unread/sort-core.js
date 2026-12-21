// Pure, zero-dependency Agents sorting & grouping core (runs in QuickJS and Node property tests).
// Supports 4 modes:
//   - "priority":        Global priority sections (Needs you > Done > Working > Idle)
//   - "grouped":         Grouped by space (outer spaces most recently started first, see stampScopeActivity; never-started
//                        spaces after them by priority, same tier keeps original order; inner agents sorted by priority; flat rows)
//   - "space-priority":  Grouped by space (outer spaces ordered as in "grouped"; inner agents sorted by priority with
//                        adaptive status sub-sections & default-folded Idle)
//   - "active-priority": Priority sections filtered to active agents only (blocked > done > working; idle hidden)

export const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
export const RANK_TO_STATUS = { 4: "blocked", 3: "done", 2: "working", 1: "idle" };

export const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
export const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

export const ACTIVE_SORT = "active-priority";

export const SORTS = [
  { id: "priority", label: "Priority", icon: "mods/workspace-chrome/clock.svg" },
  { id: "grouped", label: "Grouped by space", icon: "mods/workspace-chrome/layers.svg" },
  { id: "space-priority", label: "Grouped by space · Priority", icon: "mods/mark-agents-unread/space-priority.svg" },
  { id: ACTIVE_SORT, label: "Active · Priority", icon: "mods/mark-agents-unread/active.svg" },
];

export function normalizeSortMode(raw) {
  if (raw === "grouped" || raw === "space-priority" || raw === "priority" || raw === ACTIVE_SORT) return raw;
  return ACTIVE_SORT;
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

// The states that move a space up in the grouped views: an agent starting work, or stopping to ask.
// Finishing (done) and being looked at (idle) never do, so a finished space stays where it rose to.
export const SCOPE_STARTS = new Set(["working", "blocked"]);
// A space no longer listed keeps its place this long, then is forgotten.
export const SCOPE_KEEP_MS = 30 * 86400000;

/**
 * Most-recently-started order for the grouped views, as Codex, Claude Code and Paseo float the project
 * last worked in: `prev` (space id -> ms) is moved on by every listed agent now working or blocked, to
 * the time it entered that state (`enteredAt(a)`, else `now`). Never moved back: a space keeps its
 * place when its agents finish, and leaves it only when another space starts after it. A space with
 * no record yet is placed once by a done agent, at its finish (it ran unwatched).
 * Returns { next, dirty } (dirty: something to persist).
 */
export function stampScopeActivity(prev, list, { enteredAt = () => 0, now = Date.now(), keepMs = SCOPE_KEEP_MS } = {}) {
  const next = prev && typeof prev === "object" && !Array.isArray(prev) ? { ...prev } : {};
  let dirty = false;
  for (const [k, v] of Object.entries(next)) if (!Number.isFinite(v)) { delete next[k]; dirty = true; }
  const listed = new Set();
  for (const a of Array.isArray(list) ? list : []) {
    const key = String(a?.space ?? "");
    if (!key) continue;
    listed.add(key);
    // A done agent places a space with no record yet (it ran while no window watched it, or before
    // this order existed), once, at when it finished; a space with a record never moves on a finish.
    if (!SCOPE_STARTS.has(a.status) && !(a.status === "done" && !(key in next))) continue;
    const t = Number(enteredAt(a));
    const at = Number.isFinite(t) && t > 0 ? Math.min(t, now) : now;
    if (!(next[key] >= at)) { next[key] = at; dirty = true; }
  }
  // Gone and old only: the list alone is empty right after a start.
  for (const [k, v] of Object.entries(next)) if (!listed.has(k) && now - v > keepMs) { delete next[k]; dirty = true; }
  return { next, dirty };
}

// A space id says its machine: "<machine>/<id>" away, bare on this computer.
export const machineOfSpace = (id) => {
  const s = String(id ?? "");
  return s.includes("/") ? s.slice(0, s.lastIndexOf("/")) : null;
};

/**
 * The left Spaces sidebar's order as space id -> index: shared `space.folders`.root top to bottom
 * (a folder's spaces in place), then spaces it doesn't list yet in `spaceIds` order; this
 * computer's spaces first, then each machine's, machines in the order they first appear.
 */
export function sidebarScopeOrder(root, spaceIds = []) {
  const flat = [];
  const seen = new Set();
  const add = (id) => { if (typeof id === "string" && id && !seen.has(id)) { seen.add(id); flat.push(id); } };
  for (const e of Array.isArray(root) ? root : []) {
    if (typeof e === "string") add(e);
    else if (e && typeof e === "object" && Array.isArray(e.spaces)) e.spaces.forEach(add);
  }
  (Array.isArray(spaceIds) ? spaceIds : []).forEach(add);
  const machines = [null];
  for (const id of flat) { const m = machineOfSpace(id); if (!machines.includes(m)) machines.push(m); }
  const order = new Map();
  for (const m of machines) for (const id of flat) if (machineOfSpace(id) === m) order.set(id, order.size);
  return order;
}

// Pinned agents by scope (space): scopes in `scopeOrder` (sidebar) order, ones it doesn't know
// after them as first seen; agents in a scope by priority (`cmp`).
export function groupPinnedByScope(pinned, { cmp, scopeOrder = null, labelOfSpace = (a) => a?.space_name || "" } = {}) {
  const byKey = new Map();
  for (const a of pinned) {
    const key = String(a.space ?? "");
    let sc = byKey.get(key);
    if (!sc) {
      sc = { id: `pin-sp-${key}`, space: key, label: labelOfSpace(a), machine: machineOfSpace(key), members: [], _seen: byKey.size };
      byKey.set(key, sc);
    }
    sc.members.push(a);
  }
  const at = (sc) => (scopeOrder?.has?.(sc.space) ? scopeOrder.get(sc.space) : Infinity);
  const scopes = [...byKey.values()].sort((x, y) => (at(x) - at(y)) || (x._seen - y._seen));
  for (const sc of scopes) { sc.members.sort(cmp); delete sc._seen; }
  return scopes;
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
  scopeOrder = null,
  scopeActiveAt = null,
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
  // Active-only view hides idle agents (including pinned idle ones); parents whose sub-agent is
  // active stay through rankOf, which already rolls sub-agent urgency up.
  const eligible = sortId === ACTIVE_SORT
    ? deduped.filter((a) => (rankOf(a) || RANK.idle) >= RANK.working)
    : deduped;
  const pinned = eligible.filter((a) => a.pinned);
  const rest = eligible.filter((a) => !a.pinned);

  // Pinned: flat rows, scope by scope (sidebar order), by priority inside each scope.
  const scopes = groupPinnedByScope(pinned, { cmp, scopeOrder, labelOfSpace });

  const groups = [];
  if (pinned.length > 0) {
    groups.push({ id: "pinned", label: "Pinned", status: null, idle: false, members: scopes.flatMap((sc) => sc.members), scopes });
  }

  if (sortId === "priority" || sortId === ACTIVE_SORT) {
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
    // Both "grouped" and "space-priority" sort inner agents by priority and order spaces most recently started
    // first; spaces never started float by urgency (Needs you > Done > Working > Idle), then original order.
    const bySpace = new Map();
    const spaceGroups = [];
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
          _origOrder: spaceGroups.length,
        };
        bySpace.set(id, g);
        spaceGroups.push(g);
      }
      g.members.push(a);
    }
    for (let i = 0; i < spaceGroups.length; i++) {
      const g = spaceGroups[i];
      g.members.sort(cmp);
      let maxRank = 0;
      for (let j = 0; j < g.members.length; j++) {
        const r = rankOf(g.members[j]) || RANK.idle;
        if (r > maxRank) maxRank = r;
      }
      g._sortRank = maxRank;
    }
    // Most recently started space first (stampScopeActivity); spaces never started (or no record
    // given) after them by priority tier, then in original order. Started spaces tied on the same
    // moment keep original order, not urgency: a finish must never move a started space.
    const startedAt = (g) => {
      const v = scopeActiveAt instanceof Map ? scopeActiveAt.get(g.space) : scopeActiveAt?.[g.space];
      return Number.isFinite(v) && v > 0 ? v : 0;
    };
    for (const g of spaceGroups) g._startedAt = startedAt(g);
    spaceGroups.sort((a, b) => (b._startedAt - a._startedAt)
      || (a._startedAt === 0 ? b._sortRank - a._sortRank : 0)
      || (a._origOrder - b._origOrder));
    for (let i = 0; i < spaceGroups.length; i++) {
      const g = spaceGroups[i];
      delete g._origOrder;
      delete g._sortRank;
      delete g._startedAt;
      groups.push(g);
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
            defaultFolded: r === RANK.idle,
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
    // In `space-priority`, all-idle spaces collapse by default so active spaces (Needs you / Done / Working)
    // stand out immediately; the moment any agent in the space becomes active, `defaultFolded` flips false.
    g.defaultFolded = Boolean(subMap && !g.hasActive);
  }

  return { mode: sortId, groups, orderedAgents, agentOrder };
}

/**
 * Determine whether a group or status sub-section is currently expanded.
 * - Priority mode's top-level Idle section (`item.idle && !item.defaultFolded`): controlled by persisted `idleOpen`.
 * - Default-folded items in `space-priority` (`Idle` sub-sections and all-idle spaces): collapsed by default,
 *   expanded only when explicitly present in `idleExpandedSet`.
 * - Everything else (Pinned, active spaces, `Needs you` / `Done` / `Working`): expanded by default,
 *   collapsed only when explicitly present in `foldedSet`.
 */
export function isSectionOpen(item, { foldedSet, idleExpandedSet, idleOpen = false } = {}) {
  if (!item) return false;
  if (item.idle && !item.defaultFolded) return Boolean(idleOpen);
  if (item.defaultFolded) return Boolean(idleExpandedSet?.has?.(item.id));
  return !foldedSet?.has?.(item.id);
}

/**
 * Toggle a section's open/folded state in place, keeping `foldedSet` and `idleExpandedSet`
 * mutually consistent across dynamic active <-> all-idle transitions.
 */
export function toggleSectionOpen(item, { foldedSet, idleExpandedSet, idleOpen = false } = {}) {
  const open = isSectionOpen(item, { foldedSet, idleExpandedSet, idleOpen });
  if (item.idle && !item.defaultFolded) {
    return { open: !open, persistIdleOpen: !open };
  }
  if (item.defaultFolded) {
    if (open) idleExpandedSet?.delete?.(item.id);
    else idleExpandedSet?.add?.(item.id);
    foldedSet?.delete?.(item.id);
  } else {
    if (open) {
      foldedSet?.add?.(item.id);
      idleExpandedSet?.delete?.(item.id);
    } else {
      foldedSet?.delete?.(item.id);
    }
  }
  return { open: !open, persistIdleOpen: null };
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
 * when focus transitions onto a hidden agent. Never fights manual folding when focus is unchanged,
 * and never auto-unfolds default-folded Idle spaces or Idle sub-sections in `space-priority`.
 */
export function resolveAutoUnfoldTargets(groups, focusedAddress, lastFocusedAddress, foldedSet, idleOpen, idleExpandedSet = null) {
  if (!focusedAddress || focusedAddress === lastFocusedAddress) return { unfoldIdle: false, unfoldIds: [] };
  let unfoldIdle = false;
  const unfoldIds = [];
  for (let i = 0; i < (groups?.length ?? 0); i++) {
    const g = groups[i];
    if (!g?.members?.some((a) => a.address === focusedAddress)) continue;
    if (g.defaultFolded) break;
    let hiddenInsideDefaultFoldedSub = false;
    if (g.showSubSections && Array.isArray(g.subSections)) {
      for (let j = 0; j < g.subSections.length; j++) {
        const sub = g.subSections[j];
        if (!sub?.members?.some((a) => a.address === focusedAddress)) continue;
        if (sub.defaultFolded && !idleExpandedSet?.has?.(sub.id)) {
          hiddenInsideDefaultFoldedSub = true;
        } else if (!sub.defaultFolded && foldedSet?.has?.(sub.id)) {
          unfoldIds.push(sub.id);
        }
        break;
      }
    }
    if (hiddenInsideDefaultFoldedSub) break;
    if (g.idle && !g.defaultFolded) {
      if (!idleOpen) unfoldIdle = true;
    } else if (foldedSet?.has?.(g.id)) {
      unfoldIds.unshift(g.id);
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
