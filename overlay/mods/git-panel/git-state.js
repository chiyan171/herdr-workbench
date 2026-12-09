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

// In 3-column wide mode, only auto-select HEAD/fallback when nothing is selected yet.
// NEVER overwrite an explicit `{ kind: "work" }` selection back to HEAD.
export function resolveWideSelection({ sel = null, detailClosed = false, headSha = null, fallbackSha = null } = {}) {
  if (detailClosed || sel) return sel;
  const sha = headSha || fallbackSha || null;
  return sha ? { kind: "commit", sha } : null;
}

// Resolve `git-diff` source payload. Clicking a file in the right-hand Working Tree column
// passes `forceWork: true` so it ALWAYS opens `{ kind: "work" }`, even while a commit or
// stash is selected in the center graph.
export function resolveDiffSource({
  sel = null,
  pair = null,
  stashes = [],
  commits = [],
  index = null,
  details = null,
  forceWork = false,
  short = (sha) => String(sha ?? "").slice(0, 7),
  when = (t) => String(t ?? ""),
} = {}) {
  if (forceWork) return { kind: "work" };
  if (!sel) return null;
  if (pair) {
    const { from, to } = pair;
    const apart = details?.get?.(`${from.sha}..${to.sha}`)?.apart;
    return {
      kind: "compare",
      from: from.sha,
      to: to.sha,
      title: `${short(from.sha)} → ${short(to.sha)}`,
      sub: `${apart ? "Separate lines of history · " : ""}${from.subject} → ${to.subject}`,
    };
  }
  if (sel.kind === "work") return { kind: "work" };
  if (sel.kind === "stash") {
    const stash = (Array.isArray(stashes) ? stashes : []).find((x) => x.sha === sel.sha);
    return { kind: "stash", sha: sel.sha, title: stash?.subject ?? "Stash", sub: stash?.ref ?? "" };
  }
  const idx = index?.get?.(sel.sha);
  const c = idx !== undefined ? commits[idx] : null;
  if (!c) return null;
  return {
    kind: "commit",
    sha: c.sha,
    parent: c.parents?.[0] ?? null,
    title: c.subject,
    sub: `${short(c.sha)} · ${c.author} · ${when(c.time)}`,
  };
}

// Hit-test the rightmost stage/unstage badge zone (`+`/`−`) on a virtualized file/dir row
// using the outer list container's window-pixel bounds & local_position.
export function isStageBadgeHit(boundsWidth, localX, zoom = 1, zonePx = 28) {
  if (!Number.isFinite(boundsWidth) || boundsWidth <= 0) return false;
  if (!Number.isFinite(localX) || localX < 0) return false;
  const z = Number(zoom) > 0 ? Number(zoom) : 1;
  return (boundsWidth - localX) / z <= zonePx;
}

// Non-blocking AI commit writer switch: updates selected writer immediately and invalidates
// any stale in-flight generation job for the current draftKey so late slow responses are discarded.
export function applyWriterSelection({ writers = null, draftKey = "", nextWriterId = "" } = {}) {
  const active = writers?.get?.(draftKey);
  if (active && active.who?.id !== nextWriterId) {
    writers.delete(draftKey);
    return { cancelled: true, writerId: nextWriterId };
  }
  return { cancelled: false, writerId: nextWriterId };
}

// Empty-state label while `!this.root`: never flash misleading "No folder" while loading,
// stale, or before the initial context refresh finishes.
export function resolveEmptyRepoLabel({ error = null, loading = false, stale = false, contextChanged = false } = {}) {
  if (error) return error;
  if (loading || stale || contextChanged) return "Reading the repository…";
  return "No folder";
}

// Unified visibility check for both docked right-sidebar and standalone Git tabs.
// Even when tab.new props are absent after reload/layout.switch (`standalone === false`),
// a git-panel pane inside the active tab is unmistakably on screen.
export function isGitPanelVisible({
  pin = null,
  standalone = false,
  ownTab = null,
  layoutVisible = false,
  activeSpace = null,
  allPanes = [],
  modName = "git-panel",
} = {}) {
  if (pin) return true;
  const activeTab = activeSpace?.tabs?.find((t) => t.active)?.id ?? null;
  const activeTabHasMod = Boolean(
    activeTab && Array.isArray(allPanes) && allPanes.some((p) => p.tab === activeTab && p.mod === modName),
  );
  if (standalone) {
    if (!activeTab) return false;
    return ownTab ? activeTab === ownTab : activeTabHasMod;
  }
  return Boolean(layoutVisible) || activeTabHasMod;
}

// Normalize repository root & optional remote machine for header identity display.
export function formatRepoIdentity({ root = null, on = null } = {}) {
  const raw = typeof root === "string" ? root.trim() : "";
  if (!raw) return null;
  const fullPath = raw === "/" ? "/" : (raw.replace(/\/+$/, "") || "/");
  const slash = fullPath.lastIndexOf("/");
  const name = fullPath === "/" ? "/" : (slash >= 0 ? fullPath.slice(slash + 1) : fullPath);
  const machine = typeof on === "string" && on.trim() ? on.trim() : null;
  return { name, fullPath, machine, copyText: fullPath };
}
