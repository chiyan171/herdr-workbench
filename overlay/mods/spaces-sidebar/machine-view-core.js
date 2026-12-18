// Pure, zero-dependency SSH Machine view projection, stable identity store, and state machine
// for spaces-sidebar (runs in QuickJS and Node property tests).
//
// Strict separation of concerns:
// - Real space ordering & folder persistence (`model.js` + `arrange()`) ALWAYS run on full unfiltered spaces.
// - This module ONLY projects display groups, folding, search filtering, Focus scope, and creation targets.

export const PREFS_KEY = "spaces.machineView";
export const UNGROUPED_SENTINEL = "__UNGROUPED__";

const URGENCY_RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const RANK_TO_URGENCY = { 4: "blocked", 3: "done", 2: "working", 1: "idle" };

export function defaultPrefs() {
  return {
    v: 1,
    pinnedIds: [],
    foldedGroupIds: [],
    groupMode: "auto", // "auto" | "flat"
    customGroups: {}, // stableKey -> { groupId, name } | "__UNGROUPED__"
    groupLabels: {}, // groupId -> custom label
    nameToId: {}, // machineName -> stableKey (for cold Frame 1 before hc machine ls answers)
    focusedMachine: null, // null | { key, name }
    idleDrawerOpen: false,
    groupIdleOpen: {}, // groupId -> boolean
  };
}

export function normalizePrefs(raw) {
  const base = defaultPrefs();
  if (!raw || typeof raw !== "object") return base;
  const pinnedIds = Array.isArray(raw.pinnedIds)
    ? [...new Set(raw.pinnedIds.filter((x) => typeof x === "string" && x))]
    : [];
  const foldedGroupIds = Array.isArray(raw.foldedGroupIds)
    ? [...new Set(raw.foldedGroupIds.filter((x) => typeof x === "string" && x))]
    : [];
  const groupMode = raw.groupMode === "flat" ? "flat" : "auto";
  const customGroups = {};
  if (raw.customGroups && typeof raw.customGroups === "object" && !Array.isArray(raw.customGroups)) {
    for (const [k, v] of Object.entries(raw.customGroups)) {
      if (!k) continue;
      if (v === UNGROUPED_SENTINEL) customGroups[k] = UNGROUPED_SENTINEL;
      else if (v && typeof v === "object" && typeof v.groupId === "string" && v.groupId) {
        customGroups[k] = { groupId: v.groupId, name: String(v.name || "").trim().slice(0, 48) || v.groupId };
      }
    }
  }
  const groupLabels = {};
  if (raw.groupLabels && typeof raw.groupLabels === "object" && !Array.isArray(raw.groupLabels)) {
    for (const [k, v] of Object.entries(raw.groupLabels)) {
      const clean = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 48);
      if (k && clean) groupLabels[k] = clean;
    }
  }
  const nameToId = {};
  if (raw.nameToId && typeof raw.nameToId === "object" && !Array.isArray(raw.nameToId)) {
    for (const [k, v] of Object.entries(raw.nameToId)) {
      if (k && typeof v === "string" && v) nameToId[k] = v;
    }
  }
  let focusedMachine = null;
  if (raw.focusedMachine && typeof raw.focusedMachine === "object") {
    const key = typeof raw.focusedMachine.key === "string" && raw.focusedMachine.key ? raw.focusedMachine.key : null;
    const name = raw.focusedMachine.name === null ? null : (typeof raw.focusedMachine.name === "string" && raw.focusedMachine.name ? raw.focusedMachine.name : null);
    if (key) focusedMachine = { key, name };
  }
  const groupIdleOpen = {};
  if (raw.groupIdleOpen && typeof raw.groupIdleOpen === "object" && !Array.isArray(raw.groupIdleOpen)) {
    for (const [k, v] of Object.entries(raw.groupIdleOpen)) {
      if (k && typeof v === "boolean") groupIdleOpen[k] = v;
    }
  }
  return {
    v: 1,
    pinnedIds,
    foldedGroupIds,
    groupMode,
    customGroups,
    groupLabels,
    nameToId,
    focusedMachine,
    idleDrawerOpen: Boolean(raw.idleDrawerOpen),
    groupIdleOpen,
  };
}

export function canonPrefs(prefs) {
  const p = normalizePrefs(prefs);
  return JSON.stringify([
    p.pinnedIds,
    p.foldedGroupIds,
    p.groupMode,
    Object.entries(p.customGroups).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    Object.entries(p.groupLabels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    Object.entries(p.nameToId).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    p.focusedMachine,
    p.idleDrawerOpen,
    Object.entries(p.groupIdleOpen).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
}

/**
 * Stable machine key:
 * - Local machine -> "local"
 * - Remote with Herdr core `id` -> "id:<coreId>" (survives renames; isolates recycled names!)
 * - Cold Frame 1 fallback before `hc machine ls` answers -> cached nameToId[name] or "name:<name>"
 */
export function stableMachineKey(machineName, coreMachine = null, nameToId = null) {
  if (!machineName) return "local";
  if (coreMachine?.id) return `id:${coreMachine.id}`;
  if (nameToId && typeof nameToId[machineName] === "string" && nameToId[machineName]) {
    return nameToId[machineName];
  }
  return `name:${machineName}`;
}

/**
 * Reconcile `nameToId` and `focusedMachine` when live `hc machine ls` arrives.
 * - Machine renamed (`same id, new name`): preserves pin/group/focus and updates cached name.
 * - Name reused by a DIFFERENT server (`new id`): NEVER copies old id's pin/group/focus!
 * - Focused machine removed completely: auto-clears Focus back to all machines.
 */
export function reconcilePrefsWithMachines(prefs, coreMachines = [], spaceMachineNames = [], { machinesLoaded = false } = {}) {
  const next = normalizePrefs(prefs);
  let changed = false;
  const byId = new Map();
  const byName = new Map();
  for (const m of Array.isArray(coreMachines) ? coreMachines : []) {
    if (!m?.name) continue;
    const key = m.id ? `id:${m.id}` : `name:${m.name}`;
    byId.set(key, m);
    byName.set(m.name, { key, machine: m });
    if (m.id && next.nameToId[m.name] !== key) {
      next.nameToId[m.name] = key;
      changed = true;
    }
  }

  // Upgrade any temporary `name:<X>` entry ONLY if that machine currently has no conflicting old `id:` owner.
  if (machinesLoaded) {
    for (const [mName, info] of byName) {
      const legacyKey = `name:${mName}`;
      if (info.key === legacyKey) continue;
      if (next.pinnedIds.includes(legacyKey)) {
        next.pinnedIds = next.pinnedIds.map((k) => (k === legacyKey ? info.key : k));
        next.pinnedIds = [...new Set(next.pinnedIds)];
        changed = true;
      }
      if (next.customGroups[legacyKey]) {
        if (!next.customGroups[info.key]) next.customGroups[info.key] = next.customGroups[legacyKey];
        delete next.customGroups[legacyKey];
        changed = true;
      }
      if (next.focusedMachine?.key === legacyKey) {
        next.focusedMachine = { key: info.key, name: mName };
        changed = true;
      }
    }

    // Reconcile Focus: update name on rename; clear only when machine is truly removed from BOTH core & spaces.
    if (next.focusedMachine && next.focusedMachine.key !== "local") {
      const spaceNameSet = new Set((spaceMachineNames ?? []).filter(Boolean));
      const matchedById = byId.get(next.focusedMachine.key);
      if (matchedById) {
        if (next.focusedMachine.name !== matchedById.name) {
          next.focusedMachine = { key: next.focusedMachine.key, name: matchedById.name };
          changed = true;
        }
      } else {
        const nameMatch = next.focusedMachine.name ? byName.get(next.focusedMachine.name) : null;
        // If another machine with a DIFFERENT id took the old name, do NOT attach Focus to the new machine.
        const stillHasSpaces = Boolean(next.focusedMachine.name && spaceNameSet.has(next.focusedMachine.name));
        if (!stillHasSpaces || (nameMatch && nameMatch.key !== next.focusedMachine.key)) {
          next.focusedMachine = null;
          changed = true;
        }
      }
    }
  }

  return { prefs: next, changed };
}

/**
 * Explicit identity migration ONLY when the user manually clicks Connect on a rebuilt machine.
 */
export function migrateMachineIdentity(prefs, oldCoreId, newCoreId, machineName) {
  const next = normalizePrefs(prefs);
  if (!oldCoreId || !newCoreId || oldCoreId === newCoreId) return next;
  const oldKey = oldCoreId.startsWith("id:") ? oldCoreId : `id:${oldCoreId}`;
  const newKey = newCoreId.startsWith("id:") ? newCoreId : `id:${newCoreId}`;
  if (next.pinnedIds.includes(oldKey)) {
    next.pinnedIds = [...new Set(next.pinnedIds.map((k) => (k === oldKey ? newKey : k)))];
  }
  if (next.customGroups[oldKey]) {
    next.customGroups[newKey] = next.customGroups[oldKey];
    delete next.customGroups[oldKey];
  }
  if (next.focusedMachine?.key === oldKey) {
    next.focusedMachine = { key: newKey, name: machineName ?? next.focusedMachine.name };
  }
  if (machineName) next.nameToId[machineName] = newKey;
  return next;
}

export function togglePinMachine(prefs, stableKey) {
  const next = normalizePrefs(prefs);
  if (!stableKey || stableKey === "local") return next;
  if (next.pinnedIds.includes(stableKey)) {
    next.pinnedIds = next.pinnedIds.filter((k) => k !== stableKey);
  } else {
    next.pinnedIds = [...next.pinnedIds, stableKey];
  }
  return next;
}

export function setFocusedMachine(prefs, target) {
  const next = normalizePrefs(prefs);
  if (!target) {
    next.focusedMachine = null;
    return next;
  }
  next.focusedMachine = { key: target.key, name: target.name ?? null };
  return next;
}

export function setMachineCustomGroup(prefs, stableKey, groupSpec) {
  const next = normalizePrefs(prefs);
  if (!stableKey || stableKey === "local") return next;
  if (groupSpec === null) {
    delete next.customGroups[stableKey];
  } else if (groupSpec === UNGROUPED_SENTINEL) {
    next.customGroups[stableKey] = UNGROUPED_SENTINEL;
  } else if (groupSpec && typeof groupSpec === "object" && groupSpec.groupId) {
    const cleanName = String(groupSpec.name || groupSpec.groupId).replace(/\s+/g, " ").trim().slice(0, 48);
    next.customGroups[stableKey] = { groupId: groupSpec.groupId, name: cleanName || groupSpec.groupId };
    if (cleanName) next.groupLabels[`custom:${groupSpec.groupId}`] = cleanName;
  }
  return next;
}

export function renameMachineGroup(prefs, groupId, label) {
  const next = normalizePrefs(prefs);
  const clean = String(label ?? "").replace(/\s+/g, " ").trim().slice(0, 48);
  if (!groupId || !clean) return next;
  next.groupLabels[groupId] = clean;
  if (groupId.startsWith("custom:")) {
    const rawId = groupId.slice("custom:".length);
    for (const [k, v] of Object.entries(next.customGroups)) {
      if (v && typeof v === "object" && v.groupId === rawId) {
        next.customGroups[k] = { ...v, name: clean };
      }
    }
  }
  return next;
}

export function toggleFoldGroup(prefs, groupId) {
  const next = normalizePrefs(prefs);
  if (!groupId) return next;
  if (next.foldedGroupIds.includes(groupId)) {
    next.foldedGroupIds = next.foldedGroupIds.filter((id) => id !== groupId);
  } else {
    next.foldedGroupIds = [...next.foldedGroupIds, groupId];
  }
  return next;
}

// Fold/unfold every host/custom group and its idle drawer together with the global Spaces control.
export function setAllGroupFold(prefs, groupIds = [], folded = true) {
  const next = normalizePrefs(prefs);
  const ids = [...new Set([...(groupIds ?? []), ...next.foldedGroupIds])].filter((id) => typeof id === "string" && id);
  next.foldedGroupIds = folded ? ids : [];
  const groupIdleOpen = { ...next.groupIdleOpen };
  for (const id of ids) groupIdleOpen[id] = !folded;
  next.groupIdleOpen = groupIdleOpen;
  next.idleDrawerOpen = !folded;
  return next;
}

export function allGroupsFolded(prefs, groupIds = []) {
  const p = normalizePrefs(prefs);
  const ids = [...new Set([...(groupIds ?? []), ...p.foldedGroupIds])].filter((id) => typeof id === "string" && id);
  if (!ids.every((id) => p.foldedGroupIds.includes(id))) return false;
  if (p.idleDrawerOpen) return false;
  return ids.every((id) => !p.groupIdleOpen[id]);
}

/**
 * Derive a clean human label for an auto host group:
 * - User custom label wins (`groupLabels[groupId]`).
 * - If all members share a clean token prefix before `-` or `_` (e.g. `nodeA-dev`, `nodeA-ops` -> `nodeA`), use it.
 * - Otherwise use the normalized host string.
 */
export function deriveHostGroupLabel(groupId, host, memberNames, groupLabels = {}) {
  if (groupLabels && groupLabels[groupId]) return groupLabels[groupId];
  const names = (memberNames ?? []).filter(Boolean);
  if (names.length >= 2) {
    const prefixes = names.map((n) => {
      const m = /^([A-Za-z0-9.]+)[-_].+/.exec(n);
      return m ? m[1] : "";
    });
    if (prefixes[0] && prefixes.every((p) => p.toLowerCase() === prefixes[0].toLowerCase())) {
      return prefixes[0];
    }
  }
  return String(host || groupId.replace(/^host:/, "")).trim() || "Remote host";
}

export function maxUrgencyStatus(statuses) {
  let top = 0;
  for (let i = 0; i < (statuses?.length ?? 0); i++) {
    const r = URGENCY_RANK[statuses[i]] ?? 0;
    if (r > top) top = r;
  }
  return RANK_TO_URGENCY[top] ?? null;
}

/**
 * Unified creation target priority (top +, top New folder, right-click, footer):
 *   explicitMachine > focusedMachine > activeSpaceMachine > null (This computer)
 */
export function resolveCreationMachine({ explicitMachine = undefined, focusedMachine = null, activeSpaceMachine = null } = {}) {
  if (explicitMachine !== undefined) return explicitMachine ?? null;
  if (focusedMachine) return focusedMachine.name ?? null;
  return activeSpaceMachine ?? null;
}

/**
 * Determine if switching to a newly active space should exit/update Focus mode.
 * Only triggers on an actual active-space transition (`activeSpaceId !== lastActiveSpaceId`),
 * so clicking "Focus machine B" while active space is on machine A is never immediately undone!
 */
export function resolveFocusSyncOnSpaceChange({ focusedMachine, activeSpace, lastActiveSpaceId }) {
  if (!focusedMachine || !activeSpace?.id) return null;
  if (activeSpace.id === lastActiveSpaceId) return null;
  const activeMachine = activeSpace.machine ?? null;
  const focusedName = focusedMachine.name ?? null;
  if (activeMachine === focusedName) return null;
  // User jumped (via Agents panel, shortcut, or session restore) to another machine -> show target cleanly!
  return { action: "clear-focus", targetMachine: activeMachine };
}

/**
 * Esc precedence in sidebar:
 *   1. If search is open -> close search (preserving Focus)
 *   2. Else if Focus is active -> exit Focus
 *   3. Else -> unhandled
 */
export function resolveEscapeAction({ searchOpen = false, focusedMachine = null } = {}) {
  if (searchOpen) return "close-search";
  if (focusedMachine) return "exit-focus";
  return "none";
}

function normalizeQuery(q) {
  return String(q ?? "").trim().toLowerCase();
}

/**
 * Build pure presentation model for `spaces-sidebar`.
 *
 * Input `records`: array of normalized machine records:
 *   {
 *     name: string | null,           // null for This computer
 *     key: string,                   // stableMachineKey
 *     displayName: string,           // respects names.hidden
 *     host: string,                  // normalized host or ""
 *     connected: boolean,
 *     layoutReady: boolean,
 *     loading: boolean,
 *     rebuilt: boolean,
 *     reconnecting: boolean,
 *     needsLogin: boolean,
 *     logoutWarning: boolean,
 *     state: string,                 // "connected" | "asleep" | "unreachable" | "needs_login" | ...
 *     spaceCount: number,
 *     hasActiveSpace: boolean,
 *     urgentStatus: "blocked" | "done" | "working" | "idle" | null,
 *     urgentCount: number,           // count of blocked + done agents on this machine
 *     searchableSpaces: [{ id, text }], // display texts (already hide-names aware)
 *   }
 */
export function buildMachineView({
  records = [],
  prefs = null,
  machinesLoaded = false,
  searchQuery = "",
  searchAllMachines = false,
  aliasGroupLabel = null,
} = {}) {
  const p = normalizePrefs(prefs);
  const pinnedSet = new Set(p.pinnedIds);
  const foldedGroupSet = new Set(p.foldedGroupIds);
  const q = normalizeQuery(searchQuery);
  const searching = q.length > 0;

  // Deduplicate machines defensively by stable key (guaranteeing each machine appears AT MOST ONCE).
  const unique = [];
  const seenKeys = new Set();
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (!r?.key || seenKeys.has(r.key)) continue;
    seenKeys.add(r.key);
    const isLocal = r.name === null;
    const pinned = !isLocal && pinnedSet.has(r.key);
    const isException = Boolean(
      !isLocal && (
        r.needsLogin
        || r.rebuilt
        || r.reconnecting
        || r.loading
        || !r.connected
        || r.logoutWarning
      ),
    );
    const confirmedIdle = Boolean(
      !isLocal
      && !pinned
      && machinesLoaded
      && r.connected
      && r.layoutReady
      && !isException
      && (r.spaceCount || 0) === 0
      && !r.hasActiveSpace
      && !r.urgentStatus,
    );
    unique.push({
      ...r,
      isLocal,
      pinned,
      isException,
      confirmedIdle,
      matchedSpaceIds: null,
      matchedSelf: false,
    });
  }

  // Count urgent agents on OTHER machines when Focus mode is active.
  const focusedKey = p.focusedMachine?.key ?? null;
  const focusedRecord = focusedKey
    ? unique.find((r) => r.key === focusedKey || (p.focusedMachine.name !== null && r.name === p.focusedMachine.name && r.key === focusedKey))
    : null;
  const activeFocus = focusedRecord ? { key: focusedRecord.key, name: focusedRecord.name, displayName: focusedRecord.displayName } : null;

  let otherMachinesUrgentCount = 0;
  let otherMachinesUrgentStatus = null;
  if (activeFocus) {
    const otherStatuses = [];
    for (const r of unique) {
      if (r.key === activeFocus.key) continue;
      otherMachinesUrgentCount += r.urgentCount || 0;
      if (r.urgentStatus) otherStatuses.push(r.urgentStatus);
    }
    otherMachinesUrgentStatus = maxUrgencyStatus(otherStatuses);
  }

  // Scope records for Focus (unless user explicitly clicked "搜索全部设备" during search).
  let scoped = unique;
  if (activeFocus && !(searching && searchAllMachines)) {
    scoped = unique.filter((r) => r.key === activeFocus.key);
  }

  // Assign auto host groups & custom groups BEFORE search filtering so group labels are searchable too!
  const hostCounts = new Map();
  if (p.groupMode !== "flat") {
    for (const r of scoped) {
      if (r.isLocal) continue;
      if (p.customGroups[r.key]) continue;
      if (r.host) hostCounts.set(r.host, (hostCounts.get(r.host) ?? 0) + 1);
    }
  }

  const groupBuckets = new Map(); // groupId -> { id, kind, host, members: [] }
  const standalones = [];

  for (const r of scoped) {
    if (r.isLocal || activeFocus && !(searching && searchAllMachines)) {
      standalones.push(r);
      continue;
    }
    const cg = p.customGroups[r.key];
    if (p.groupMode !== "flat" && cg && cg !== UNGROUPED_SENTINEL) {
      const gid = `custom:${cg.groupId}`;
      let b = groupBuckets.get(gid);
      if (!b) {
        b = { id: gid, kind: "custom", host: "", defaultName: cg.name, members: [] };
        groupBuckets.set(gid, b);
      }
      b.members.push(r);
    } else if (p.groupMode !== "flat" && cg !== UNGROUPED_SENTINEL && r.host && (hostCounts.get(r.host) ?? 0) >= 2) {
      const gid = `host:${r.host}`;
      let b = groupBuckets.get(gid);
      if (!b) {
        b = { id: gid, kind: "host", host: r.host, defaultName: "", members: [] };
        groupBuckets.set(gid, b);
      }
      b.members.push(r);
    } else {
      standalones.push(r);
    }
  }

  // Finalize group labels (respecting hide-names alias callback when provided).
  const groups = [];
  for (const b of groupBuckets.values()) {
    const rawLabel = b.kind === "custom"
      ? (p.groupLabels[b.id] || b.defaultName)
      : deriveHostGroupLabel(b.id, b.host, b.members.map((m) => m.name), p.groupLabels);
    const displayLabel = aliasGroupLabel ? aliasGroupLabel(rawLabel, b.id) : rawLabel;
    groups.push({ ...b, rawLabel, displayLabel });
  }

  // Helper: evaluate search match against machine display name, group label, and searchable spaces.
  const applySearch = (rec, groupLabel = "") => {
    if (!searching) return { matched: true, matchedSelf: false, matchedSpaceIds: null };
    const selfHit = rec.displayName.toLowerCase().includes(q)
      || (groupLabel && groupLabel.toLowerCase().includes(q));
    const spaceHits = new Set();
    for (const sp of rec.searchableSpaces ?? []) {
      if (String(sp.text ?? "").toLowerCase().includes(q)) spaceHits.add(sp.id);
    }
    if (!selfHit && spaceHits.size === 0) return { matched: false, matchedSelf: false, matchedSpaceIds: null };
    return { matched: true, matchedSelf: selfHit, matchedSpaceIds: selfHit ? null : spaceHits };
  };

  // Stable deterministic comparator: Pinned first -> alphabetical by real name (NEVER by volatile Agent status!).
  const cmpMachine = (a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const na = String(a.name ?? "").toLowerCase();
    const nb = String(b.name ?? "").toLowerCase();
    return na < nb ? -1 : na > nb ? 1 : (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  };

  const activeEntries = [];
  const globalIdleEntries = [];

  for (const r of standalones) {
    const hit = applySearch(r, "");
    if (!hit.matched) continue;
    const item = { ...r, matchedSelf: hit.matchedSelf, matchedSpaceIds: hit.matchedSpaceIds };
    const entry = { kind: "machine", sortKey: r.isLocal ? "" : String(r.name ?? "").toLowerCase(), isLocal: r.isLocal, pinned: r.pinned, machine: item };
    if (!searching && !activeFocus && item.confirmedIdle) {
      globalIdleEntries.push(entry);
    } else {
      activeEntries.push(entry);
    }
  }

  for (const g of groups) {
    const matchedMembers = [];
    for (const r of g.members) {
      const hit = applySearch(r, g.displayLabel);
      if (!hit.matched) continue;
      matchedMembers.push({ ...r, matchedSelf: hit.matchedSelf, matchedSpaceIds: hit.matchedSpaceIds });
    }
    if (matchedMembers.length === 0) continue;

    matchedMembers.sort(cmpMachine);
    const activeMembers = [];
    const idleMembers = [];
    for (const m of matchedMembers) {
      if (!searching && m.confirmedIdle) idleMembers.push(m);
      else activeMembers.push(m);
    }

    const totalSpaces = matchedMembers.reduce((sum, m) => sum + (m.spaceCount || 0), 0);
    const groupUrgentStatus = maxUrgencyStatus(matchedMembers.map((m) => m.urgentStatus));
    const hasException = matchedMembers.some((m) => m.isException);
    const hasPinned = matchedMembers.some((m) => m.pinned);
    const hasActiveSpace = matchedMembers.some((m) => m.hasActiveSpace);
    const connectedCount = matchedMembers.filter((m) => m.connected).length;
    const folded = searching ? false : foldedGroupSet.has(g.id);
    const groupEntry = {
      kind: "group",
      id: g.id,
      groupKind: g.kind,
      host: g.host,
      rawLabel: g.rawLabel,
      displayLabel: g.displayLabel,
      sortKey: String(g.rawLabel || "").toLowerCase(),
      isLocal: false,
      pinned: hasPinned,
      folded,
      totalCount: matchedMembers.length,
      connectedCount,
      totalSpaces,
      urgentStatus: groupUrgentStatus,
      hasException,
      hasActiveSpace,
      activeMembers,
      idleMembers,
      idleOpen: searching ? true : Boolean(p.groupIdleOpen[g.id]),
    };

    // Rule 4 (Codex Round 2):
    // - Mixed active/exception + idle inside a host group -> idle accounts fold locally inside the host group (`其他账号 (N)`).
    // - Entire host group confirmed idle -> whole group goes into global bottom `其他设备 (N)`.
    if (!searching && activeMembers.length === 0 && idleMembers.length > 0) {
      globalIdleEntries.push(groupEntry);
    } else {
      activeEntries.push(groupEntry);
    }
  }

  const cmpEntry = (a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0;
  };
  activeEntries.sort(cmpEntry);
  globalIdleEntries.sort(cmpEntry);

  const globalIdleMachineCount = globalIdleEntries.reduce(
    (sum, e) => sum + (e.kind === "group" ? e.totalCount : 1),
    0,
  );

  return {
    searching,
    searchQuery: q,
    searchAllMachines: Boolean(searchAllMachines),
    focused: activeFocus,
    otherMachinesUrgentCount,
    otherMachinesUrgentStatus,
    activeEntries,
    globalIdleEntries,
    globalIdleMachineCount,
    idleDrawerOpen: searching ? true : Boolean(p.idleDrawerOpen),
    totalMachineCount: unique.length,
  };
}

// A machine row is never visually folded while actively searching or pinned as the Focus target,
// so clicking "仅看此机 (Focus)" on a collapsed machine immediately reveals its spaces.
export function isMachineRowFolded({ folded, searching, isFocused } = {}) {
  if (searching || isFocused) return false;
  return Boolean(folded);
}
