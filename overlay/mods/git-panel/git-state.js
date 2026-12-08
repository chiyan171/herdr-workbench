// Pure, zero-I/O state-machine helpers for git-panel (shared by main.js and Node property tests).

function terminalFolder(space, tab, allPanes) {
  const panesArr = Array.isArray(allPanes) ? allPanes : [];
  const tabs = new Set((space?.tabs ?? []).map((t) => t.id));
  let fallback = null;
  for (let i = 0; i < panesArr.length; i++) {
    const p = panesArr[i];
    if (!p?.terminal || !p.cwd) continue;
    if (p.tab === tab) return p.cwd;
    if (!fallback && tabs.has(p.tab)) fallback = p.cwd;
  }
  return fallback;
}

// Resolve workspace cwd & machine for Git Panel.
// Remembers both per-tab and per-space last-focused terminal so opening a standalone Git tab
// in a $HOME space targets the terminal repo the user was just working in, not tab #0.
export function resolveWorkspaceLocation({
  space = null,
  allPanes = [],
  focused = null,
  heldByTab = null,
  heldBySpace = null,
} = {}) {
  const panesArr = Array.isArray(allPanes) ? allPanes : [];
  const pane = focused?.pane ? panesArr.find((p) => p.pane === focused.pane) : null;
  if (pane?.mod) {
    if (heldByTab?.has(pane.tab)) return heldByTab.get(pane.tab);
    if (space?.id && heldBySpace?.has(space.id)) return heldBySpace.get(space.id);
  }
  const on = focused?.pane === null
    ? (focused.terminal?.includes("/") ? focused.terminal.split("/")[0] : null)
    : (space?.machine ?? null);
  const cwd = pane?.cwd || focused?.cwd || terminalFolder(space, pane?.tab ?? focused?.tab, panesArr) || space?.folder || null;
  const at = { cwd, on };
  if (pane && !pane.mod && cwd) {
    heldByTab?.set(pane.tab, at);
    if (space?.id) heldBySpace?.set(space.id, at);
  }
  return at;
}

// Snapshot full repository view state including baseCommits so hydrateRepoSnap + updateWorkRow
// never wipes the commit graph after switching repos and editing a file.
export function serializeRepoSnap(s) {
  const commits = Array.isArray(s?.commits) ? s.commits : [];
  const baseCommits = Array.isArray(s?.baseCommits) && s.baseCommits.length
    ? s.baseCommits.slice()
    : commits.filter((c) => c && c.sha !== "WORK");
  return {
    root: s.root,
    on: s.on,
    common: s.common,
    state: s.state,
    status: s.status,
    stats: s.stats,
    remoteNames: s.remoteNames,
    heads: s.heads,
    remotes: s.remotes,
    tags: s.tags,
    stashes: s.stashes,
    worktrees: s.worktrees,
    commits,
    baseCommits,
    rows: s.rows,
    pills: s.pills,
    index: s.index,
    width: s.width,
    more: s.more,
    paged: s.paged,
    stamp: s.stamp,
    stashStamp: s.stashStamp,
    wtStamp: s.wtStamp,
  };
}

export function hydrateRepoSnap(target, snap) {
  if (!target || !snap) return false;
  target.root = snap.root;
  target.on = snap.on;
  target.common = snap.common;
  target.state = snap.state;
  target.error = null;
  target.status = snap.status;
  target.stats = snap.stats;
  target.remoteNames = snap.remoteNames;
  target.heads = snap.heads;
  target.remotes = snap.remotes;
  target.tags = snap.tags;
  target.stashes = snap.stashes;
  target.worktrees = snap.worktrees;
  target.commits = Array.isArray(snap.commits) ? snap.commits : [];
  target.baseCommits = Array.isArray(snap.baseCommits) && snap.baseCommits.length
    ? snap.baseCommits.slice()
    : target.commits.filter((c) => c && c.sha !== "WORK");
  target.rows = snap.rows;
  target.pills = snap.pills;
  target.index = snap.index;
  target.width = snap.width;
  target.more = snap.more;
  target.paged = snap.paged;
  target.stamp = snap.stamp;
  target.stashStamp = snap.stashStamp;
  target.wtStamp = snap.wtStamp;
  target.stagedSet = new Set((snap.status?.staged ?? []).map((f) => f.path));
  target.unstagedSet = new Set((snap.status?.unstaged ?? []).map((f) => f.path));
  target.statusRev = (target.statusRev ?? 0) + 1;
  target.refsRev = (target.refsRev ?? 0) + 1;
  target.workPlanCache = null;
  target.refPlanCache = null;
  target.graphFilterCache = null;
  return true;
}

// Contract builder matching git-panel/menu.js (`kind: "remote"` expects `short` and `local`).
export function buildRemoteMenuPayload(remoteItem, heads = []) {
  const short = String(remoteItem?.branch ?? "").trim();
  const local = Array.isArray(heads) && heads.some((h) => h?.name === short);
  return {
    kind: "remote",
    ...remoteItem,
    short,
    local,
  };
}
