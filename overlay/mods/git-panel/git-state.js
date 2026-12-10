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

// Resolve workspace cwd & machine for Git Panel with strict Space isolation.
// - Local Space -> on = null, local cwd (never leaks stale SSH focused() or held state)
// - SSH Space   -> on = space.machine, SSH cwd (never leaks stale local Mac focused().cwd)
// - Remembers per-tab and per-space last-focused terminal (scoped to same machine) for standalone Git tabs.
export function resolveWorkspaceLocation({
  space = null,
  allPanes = [],
  focused = null,
  heldByTab = null,
  heldBySpace = null,
} = {}) {
  const spaceMachine = space?.machine ?? null;
  const panesArr = Array.isArray(allPanes) ? allPanes : [];
  const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
  const rawPane = focused?.pane ? panesArr.find((p) => p.pane === focused.pane) : null;
  const pane = rawPane && (!tabIds.size || tabIds.has(rawPane.tab)) ? rawPane : null;
  const focusInSpace = Boolean(focused?.tab && (!tabIds.size || tabIds.has(focused.tab)));
  if (pane?.mod) {
    const keep = heldByTab?.get?.(pane.tab) ?? (space?.id ? heldBySpace?.get?.(space.id) : null);
    if (keep && (keep.on ?? null) === spaceMachine) return keep;
  }
  const isLayoutTerminal = focused?.pane === null && typeof focused?.terminal === "string";
  const on = isLayoutTerminal
    ? (focused.terminal.includes("/") ? focused.terminal.split("/")[0] : null)
    : spaceMachine;
  const sameMachine = on === spaceMachine;
  const cwd = isLayoutTerminal
    ? (focused?.cwd || (sameMachine ? terminalFolder(space, null, panesArr) || space?.folder : null) || null)
    : (pane?.cwd || (!pane?.mod && focusInSpace ? focused?.cwd : null) || terminalFolder(space, pane?.tab ?? (focusInSpace ? focused?.tab : null), panesArr) || space?.folder || null);
  const at = { cwd, on };
  if (pane && !pane.mod && cwd && sameMachine) {
    heldByTab?.set?.(pane.tab, at);
    if (space?.id) heldBySpace?.set?.(space.id, at);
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

export function serializeRepoSnapForDisk(s) {
  const snap = serializeRepoSnap(s);
  const pillsEntries = snap.pills instanceof Map ? [...snap.pills.entries()] : [];
  const { pills: _p, index: _i, ...rest } = snap;
  return { ...rest, pillsEntries, ts: Date.now() };
}

export function deserializeRepoSnapFromDisk(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.root !== "string" || !raw.root) return null;
  const commits = Array.isArray(raw.commits) ? raw.commits : [];
  const baseCommits = Array.isArray(raw.baseCommits) && raw.baseCommits.length
    ? raw.baseCommits.slice()
    : commits.filter((c) => c && c.sha !== "WORK");
  const pillsEntries = Array.isArray(raw.pillsEntries)
    ? raw.pillsEntries.filter((pair) => Array.isArray(pair) && pair.length === 2)
    : [];
  return {
    ...raw,
    commits,
    baseCommits,
    rows: Array.isArray(raw.rows) ? raw.rows : [],
    heads: Array.isArray(raw.heads) ? raw.heads : [],
    remotes: Array.isArray(raw.remotes) ? raw.remotes : [],
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    stashes: Array.isArray(raw.stashes) ? raw.stashes : [],
    worktrees: Array.isArray(raw.worktrees) ? raw.worktrees : [],
    remoteNames: Array.isArray(raw.remoteNames) ? raw.remoteNames : [],
    pills: new Map(pillsEntries),
    index: new Map(commits.map((c, i) => [c?.sha, i]).filter(([k]) => typeof k === "string")),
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
  target.remoteNames = Array.isArray(snap.remoteNames) ? snap.remoteNames : [];
  target.heads = Array.isArray(snap.heads) ? snap.heads : [];
  target.remotes = Array.isArray(snap.remotes) ? snap.remotes : [];
  target.tags = Array.isArray(snap.tags) ? snap.tags : [];
  target.stashes = Array.isArray(snap.stashes) ? snap.stashes : [];
  target.worktrees = Array.isArray(snap.worktrees) ? snap.worktrees : [];
  target.commits = Array.isArray(snap.commits) ? snap.commits : [];
  target.baseCommits = Array.isArray(snap.baseCommits) && snap.baseCommits.length
    ? snap.baseCommits.slice()
    : target.commits.filter((c) => c && c.sha !== "WORK");
  target.rows = Array.isArray(snap.rows) ? snap.rows : [];
  target.pills = snap.pills instanceof Map
    ? snap.pills
    : new Map(Array.isArray(snap.pillsEntries) ? snap.pillsEntries : []);
  target.index = snap.index instanceof Map
    ? snap.index
    : new Map(target.commits.map((c, i) => [c?.sha, i]).filter(([k]) => typeof k === "string"));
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

// Single-source header control state for narrow sidebar & wide Git headers (prevents missing wide-tab button).
export function computeGitHeaderState({ isStandalone = false, showWorkColumn = false, wide = 0 } = {}) {
  const standalone = Boolean(isStandalone);
  const narrowHeader = !showWorkColumn;
  const w = Number.isFinite(wide) ? wide : 0;
  const compactHeader = narrowHeader && w > 0 && w < 350;
  return {
    compactHeader,
    showWideTabBtn: !standalone,
    showDockSidebarBtn: standalone,
    wideTabLabel: compactHeader ? "↗" : "↗ 宽屏",
    dockSidebarLabel: compactHeader ? "↙" : "↙ 侧边栏",
  };
}

// Predict Frame-1 logical width before GPUI on_size_change fires so wide tabs never flash narrow on frame 1.
export function resolveLogicalWidth({
  measuredPx = null,
  zoom = 1,
  isStandalone = false,
  cachedWide = null,
  defaultWide = 1280,
  defaultNarrow = 380,
} = {}) {
  const zRaw = Number(zoom);
  const z = Number.isFinite(zRaw) && zRaw > 0 ? zRaw : 1;
  if (Number.isFinite(measuredPx) && measuredPx > 0) return measuredPx / z;
  if (Number.isFinite(cachedWide) && cachedWide > 0) return cachedWide;
  return isStandalone ? defaultWide : defaultNarrow;
}

// Suppress redundant Frame-2 on_size_change redraws when Frame 1 already matched within 1 logical px.
export function shouldNotifySizeChange(prevRenderedWide, prevRenderedTall, nextSize, zoom = 1) {
  if (!nextSize || !Number.isFinite(nextSize.width) || nextSize.width <= 0) return false;
  const zRaw = Number(zoom);
  const z = Number.isFinite(zRaw) && zRaw > 0 ? zRaw : 1;
  const nextWide = nextSize.width / z;
  const rawTall = Number(nextSize.height ?? 0);
  const nextTall = Number.isFinite(rawTall) && rawTall > 0 ? rawTall / z : NaN;
  if (!Number.isFinite(prevRenderedWide) || prevRenderedWide <= 0) return true;
  if (Math.abs(nextWide - prevRenderedWide) >= 1) return true;
  if (Number.isFinite(prevRenderedTall) && prevRenderedTall > 0 && Number.isFinite(nextTall) && Math.abs(nextTall - prevRenderedTall) >= 1) return true;
  return false;
}
