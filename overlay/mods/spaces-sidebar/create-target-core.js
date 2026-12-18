// Pure target selection for creating folders and spaces on a chosen machine.
// Devices: null is this computer; remote machines are host names. Folders belong to one machine.

export function creationDevices({ machines = [], spaces = [], knownNames = [] } = {}) {
  const names = new Set();
  const add = (name) => { if (typeof name === "string" && name) names.add(name); };
  for (const m of machines ?? []) add(typeof m === "string" ? m : m?.name);
  for (const s of spaces ?? []) add(s?.machine);
  for (const n of knownNames ?? []) add(n);
  return [null, ...[...names].sort()];
}

export function foldersForDevice(folders = [], machine = null) {
  const on = machine ?? null;
  return (folders ?? []).filter((f) => f && (f.on ?? null) === on);
}

export function normalizeTargetSelection(target, { machines = [], spaces = [], knownNames = [], folders = [] } = {}) {
  const devices = creationDevices({ machines, spaces, knownNames });
  const requested = target?.machine ?? null;
  const machine = devices.includes(requested) ? requested : null;
  const available = foldersForDevice(folders, machine);
  const wanted = target?.folderId ?? null;
  const folder = available.find((f) => f.id === wanted) ?? null;
  return { machine, folderId: folder ? folder.id : null, folder };
}

export function resolveCreateRequest(request, folders = []) {
  if (!request || typeof request !== "object") return null;
  if (typeof request.folder === "string" && request.folder) {
    const folder = (folders ?? []).find((f) => f?.id === request.folder) ?? null;
    if (!folder) return null;
    return { machine: folder.on ?? null, folderId: folder.id };
  }
  if (!Object.hasOwn(request, "machine")) return null;
  const machine = request.machine ?? null;
  if (machine !== null && typeof machine !== "string") return null;
  return { machine, folderId: null };
}


export const TARGET_ROW_HEIGHT = 31;
export const TARGET_MAX_ROWS = 8;

// The dialog sizes its lists to whole rows and scrolls once the row cap is reached.
export function targetListHeight(rowCount, maxRows = TARGET_MAX_ROWS, rowHeight = TARGET_ROW_HEIGHT) {
  const n = Number.isFinite(rowCount) ? Math.max(0, Math.floor(rowCount)) : 0;
  const limit = Number.isFinite(maxRows) ? Math.max(1, Math.floor(maxRows)) : 1;
  return Math.min(n, limit) * rowHeight;
}

// Folder counts follow the spaces currently listed by Herdr, like the sidebar rows.
export function liveFolderSpaceCount(folder, spaces = []) {
  const live = new Set((spaces ?? []).map((s) => s?.id).filter(Boolean));
  return (folder?.spaces ?? []).filter((id) => live.has(id)).length;
}
