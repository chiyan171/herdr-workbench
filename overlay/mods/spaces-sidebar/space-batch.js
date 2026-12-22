// Pure helpers for multi-select & batch session lifecycle (start / close / delete) in Spaces sidebar.
// Zero Herdr/GPUI runtime dependencies so every invariant can be property-tested directly in Node.

export const BATCH_START_SOFT_LIMIT = 8;
export const BATCH_OPEN_KEY = "spaces-sidebar.batchOpen";
export const BATCH_CLOSE_KEY = "spaces-sidebar.batchClose";
export const BATCH_DELETE_KEY = "spaces-sidebar.batchDelete";

export const liveSelId = (address) => `live:${String(address ?? "")}`;
export const closedSelId = (key) => `closed:${String(key ?? "")}`;

export function toggleSelectOne(selected, selId) {
  const next = new Set(selected);
  if (!selId) return next;
  if (next.has(selId)) next.delete(selId);
  else next.add(selId);
  return next;
}

// Shift+Click range selection within the same visible group (Space or unfiled group).
// If anchor is absent or in a different group, falls back to toggling `targetId`.
export function selectRange(selected, visibleEntries, anchorId, targetId) {
  const list = Array.isArray(visibleEntries) ? visibleEntries : [];
  if (!targetId) return new Set(selected);
  const targetIdx = list.findIndex((e) => e?.selId === targetId);
  const anchorIdx = anchorId ? list.findIndex((e) => e?.selId === anchorId) : -1;
  if (targetIdx < 0 || anchorIdx < 0 || list[targetIdx]?.groupId !== list[anchorIdx]?.groupId) {
    return toggleSelectOne(selected, targetId);
  }
  const next = new Set(selected);
  const lo = Math.min(anchorIdx, targetIdx);
  const hi = Math.max(anchorIdx, targetIdx);
  for (let i = lo; i <= hi; i++) {
    if (list[i]?.selId) next.add(list[i].selId);
  }
  return next;
}

// Tri-state checkbox status for a group's currently visible rows only ("所见即所选").
export function groupSelectionState(selected, groupVisibleIds) {
  const ids = Array.isArray(groupVisibleIds) ? groupVisibleIds.filter(Boolean) : [];
  if (!ids.length) return "none";
  let hits = 0;
  for (const id of ids) if (selected?.has(id)) hits++;
  if (hits === 0) return "none";
  return hits === ids.length ? "all" : "partial";
}

// Toggles ONLY the currently visible rows of a Space or unfiled group.
export function toggleGroupSelection(selected, groupVisibleIds) {
  const next = new Set(selected);
  const ids = Array.isArray(groupVisibleIds) ? groupVisibleIds.filter(Boolean) : [];
  if (!ids.length) return next;
  const all = groupSelectionState(next, ids) === "all";
  for (const id of ids) {
    if (all) next.delete(id);
    else next.add(id);
  }
  return next;
}

// Drops IDs that no longer exist anywhere in the current live agents or closed session catalog.
export function pruneSelection(selected, validIds) {
  const next = new Set();
  if (!selected || !validIds) return next;
  for (const id of selected) if (validIds.has(id)) next.add(id);
  return next;
}

export function summarizeSelection(selected, entryById) {
  const liveItems = [];
  const closedItems = [];
  const seen = new Set();
  for (const selId of selected ?? []) {
    if (!selId || seen.has(selId)) continue;
    const e = entryById instanceof Map ? entryById.get(selId) : entryById?.[selId];
    if (!e) continue;
    seen.add(selId);
    if (e.kind === "live") liveItems.push(e);
    else if (e.kind === "closed") closedItems.push(e);
  }
  const busyLiveItems = liveItems.filter((x) => x.status === "working" || x.status === "blocked");
  const idleLiveItems = liveItems.filter((x) => x.status !== "working" && x.status !== "blocked");
  const unfiledClosedItems = closedItems.filter((x) => !x.spaceId && (x.candidateSpaceIds?.length ?? 0) !== 1);
  const resolvableClosedItems = closedItems.filter((x) => Boolean(x.spaceId) || (x.candidateSpaceIds?.length ?? 0) === 1);
  const all = [...liveItems, ...closedItems];
  const remoteCount = all.filter((x) => Boolean(x.machine)).length;
  return {
    total: all.length,
    liveCount: liveItems.length,
    closedCount: closedItems.length,
    liveItems,
    closedItems,
    busyLiveItems,
    idleLiveItems,
    busyLiveCount: busyLiveItems.length,
    idleLiveCount: idleLiveItems.length,
    localCount: all.length - remoteCount,
    remoteCount,
    unfiledClosedItems,
    resolvableClosedItems,
    needsStartConfirm: closedItems.length > BATCH_START_SOFT_LIMIT,
    needsTargetSpace: unfiledClosedItems.length > 0,
  };
}

// Computes which Spaces would lose EVERY tab if all `liveItems` are closed/deleted together,
// so the caller can spawn ONE Space-Guard replacement shell tab per affected Space BEFORE closing any pane.
export function planBatchCloseSpaces(liveItems, spacesList = [], panesList = []) {
  const panes = Array.isArray(panesList) ? panesList : [];
  const spaces = Array.isArray(spacesList) ? spacesList : [];
  const paneByTerm = new Map(panes.filter((p) => p?.terminal).map((p) => [String(p.terminal), p]));
  const spaceByTab = new Map();
  for (const sp of spaces) for (const tb of sp?.tabs ?? []) spaceByTab.set(tb.id, sp.id);

  const closingPaneIds = new Set();
  const touchedSpaces = new Set();
  for (const item of liveItems ?? []) {
    const p = paneByTerm.get(String(item?.address ?? ""));
    const paneId = p?.pane || item?.pane || "";
    const tabId = p?.tab || item?.tab || "";
    const spId = item?.spaceId || spaceByTab.get(tabId) || "";
    if (paneId) closingPaneIds.add(paneId);
    if (spId) touchedSpaces.add(spId);
  }

  const panesByTab = new Map();
  for (const p of panes) {
    if (!p?.tab) continue;
    let arr = panesByTab.get(p.tab);
    if (!arr) { arr = []; panesByTab.set(p.tab, arr); }
    arr.push(p.pane);
  }

  const guardSpaces = [];
  for (const spId of touchedSpaces) {
    const sp = spaces.find((s) => s.id === spId);
    const tabs = sp?.tabs ?? [];
    if (!tabs.length) continue;
    let remainingTabs = 0;
    for (const tb of tabs) {
      const tbPanes = panesByTab.get(tb.id) ?? [];
      if (!tbPanes.length) { remainingTabs++; continue; }
      const survives = tbPanes.some((pid) => !closingPaneIds.has(pid));
      if (survives) remainingTabs++;
    }
    if (remainingTabs === 0) guardSpaces.push(spId);
  }
  return { guardSpaces, closingPaneIds };
}
