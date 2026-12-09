// Pure, zero-dependency JetBrains-style Refs tree builder & fast commit graph filter.
// Runs identically in Herdr QuickJS and Node property tests.

const cmpStr = (a, b) => {
  const al = a.toLowerCase(), bl = b.toLowerCase();
  return al < bl ? -1 : al > bl ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

function tokenize(query) {
  const q = String(query ?? "").trim().toLowerCase();
  return q ? q.split(/\s+/).filter(Boolean) : [];
}

function matchesTokens(haystack, tokens) {
  if (!tokens.length) return true;
  const low = String(haystack ?? "").toLowerCase();
  for (let i = 0; i < tokens.length; i++) {
    if (!low.includes(tokens[i])) return false;
  }
  return true;
}

// Build a compacted JetBrains slash-prefix folder tree for branch-like items (`getName(item)` -> "feat/sub/x").
function buildPrefixTree(items, getName) {
  const root = { dirs: new Map(), leaves: [] };
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const full = getName(item);
    const parts = full.split("/").filter(Boolean);
    if (parts.length <= 1) {
      root.leaves.push({ label: full, item });
      continue;
    }
    let cur = root, acc = "";
    for (let j = 0; j < parts.length - 1; j++) {
      const seg = parts[j];
      acc = acc ? `${acc}/${seg}` : seg;
      let next = cur.dirs.get(seg);
      if (!next) {
        next = { name: seg, path: acc, dirs: new Map(), leaves: [] };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    cur.leaves.push({ label: parts[parts.length - 1], item });
  }

  function compact(node) {
    const dirs = [];
    for (const child of node.dirs.values()) dirs.push(compact(child));
    dirs.sort((a, b) => cmpStr(a.name, b.name));
    const leaves = node.leaves.slice().sort((a, b) => cmpStr(a.label, b.label));

    // Compact single-child empty folder chains (e.g. feature/pdf/ui -> single folder)
    if (node.path && leaves.length === 0 && dirs.length === 1) {
      const only = dirs[0];
      return {
        name: `${node.name}/${only.name}`,
        path: only.path,
        dirs: only.dirs,
        leaves: only.leaves,
        count: only.count,
        ahead: only.ahead,
        behind: only.behind,
      };
    }

    let count = leaves.length, ahead = 0, behind = 0;
    for (const d of dirs) { count += d.count; ahead += d.ahead; behind += d.behind; }
    for (const l of leaves) { ahead += l.item.ahead || 0; behind += l.item.behind || 0; }
    return { name: node.name ?? "", path: node.path ?? "", dirs, leaves, count, ahead, behind };
  }

  return compact(root);
}

function flattenPrefixTree({ tree, scopeKey, leafType, folded, forceOpen, out, folderKeys, depthStart = 1 }) {
  const walk = (node, depth) => {
    for (let i = 0; i < node.dirs.length; i++) {
      const d = node.dirs[i];
      const key = `dir:${scopeKey}:${d.path}`;
      folderKeys.push(key);
      const collapsed = forceOpen ? false : Boolean(folded?.[key]);
      out.push({
        type: "dir",
        key,
        foldKey: key,
        scopeKey,
        name: d.name,
        path: d.path,
        count: d.count,
        ahead: d.ahead,
        behind: d.behind,
        depth,
        collapsed,
      });
      if (!collapsed) walk(d, depth + 1);
    }
    for (let i = 0; i < node.leaves.length; i++) {
      const l = node.leaves[i];
      const item = l.item;
      out.push({
        type: leafType,
        key: `${leafType}:${item.name}`,
        label: l.label,
        item,
        depth,
      });
    }
  };
  walk(tree, depthStart);
}

export function buildRefRows({
  heads = [],
  remotes = [],
  remoteNames = [],
  tags = [],
  stashes = [],
  worktrees = [],
  currentBranch = null,
  query = "",
  scope = "all",
  groupByPrefix = true,
  folded = null,
} = {}) {
  const tokens = tokenize(query);
  const searching = tokens.length > 0;
  const fHeads = searching ? heads.filter((h) => matchesTokens(h.name, tokens)) : heads;
  const fRemotes = searching ? remotes.filter((r) => matchesTokens(r.name, tokens)) : remotes;
  const fTags = searching ? tags.filter((tg) => matchesTokens(tg.name, tokens)) : tags;
  const fStashes = searching ? stashes.filter((s) => matchesTokens(`${s.ref} ${s.subject ?? ""}`, tokens)) : stashes;
  const fWorktrees = searching
    ? worktrees.filter((w) => matchesTokens(`${w.branch ?? ""} ${w.name ?? ""} ${w.path ?? ""} ${w.sha ?? ""}`, tokens))
    : worktrees;

  const counts = {
    all: fHeads.length + fRemotes.length + fTags.length + fStashes.length + fWorktrees.length,
    local: fHeads.length,
    remote: fRemotes.length,
    tags: fTags.length,
    stashes: fStashes.length,
    worktrees: fWorktrees.length,
  };

  const rows = [];
  const folderKeys = [];
  const showSec = (s) => scope === "all"
    || scope === s
    || (scope === "branches" && (s === "local" || s === "remote" || s === "worktrees"))
    || (scope === "tags-stashes" && (s === "tags" || s === "stashes"));
  const isFolded = (k) => (searching || scope !== "all") ? false : Boolean(folded?.[k]);

  // 1. Local Branches
  if (showSec("local")) {
    const secKey = "heads";
    const collapsed = isFolded(secKey);
    rows.push({
      type: "section",
      key: `sec:${secKey}`,
      foldKey: secKey,
      section: "local",
      label: "Local",
      count: fHeads.length,
      collapsed,
      depth: 0,
    });
    if (!collapsed && fHeads.length) {
      const cur = currentBranch ? fHeads.find((h) => h.name === currentBranch) : null;
      const rest = cur ? fHeads.filter((h) => h.name !== currentBranch) : fHeads;
      if (cur) {
        rows.push({ type: "head", key: `head:${cur.name}`, label: cur.name, item: cur, current: true, depth: 1 });
      }
      if (groupByPrefix) {
        const tree = buildPrefixTree(rest, (h) => h.name);
        flattenPrefixTree({ tree, scopeKey: "local", leafType: "head", folded, forceOpen: searching, out: rows, folderKeys, depthStart: 1 });
      } else {
        const sorted = rest.slice().sort((a, b) => (b.time || 0) - (a.time || 0) || cmpStr(a.name, b.name));
        for (const h of sorted) {
          rows.push({ type: "head", key: `head:${h.name}`, label: h.name, item: h, current: false, depth: 1 });
        }
      }
    }
  }

  // 2. Remote Branches (grouped by remote name)
  if (showSec("remote")) {
    const names = remoteNames.length ? remoteNames : [...new Set(fRemotes.map((r) => r.remote))].sort();
    for (const remote of names) {
      const list = fRemotes.filter((r) => r.remote === remote);
      if (searching && list.length === 0) continue;
      const secKey = `remote:${remote}`;
      const collapsed = isFolded(secKey);
      rows.push({
        type: "section",
        key: `sec:${secKey}`,
        foldKey: secKey,
        section: "remote",
        remote,
        label: `Remote · ${remote}`,
        count: list.length,
        collapsed,
        depth: 0,
      });
      if (!collapsed && list.length) {
        if (groupByPrefix) {
          const tree = buildPrefixTree(list, (r) => r.branch);
          flattenPrefixTree({ tree, scopeKey: secKey, leafType: "remote", folded, forceOpen: searching, out: rows, folderKeys, depthStart: 1 });
        } else {
          const sorted = list.slice().sort((a, b) => (b.time || 0) - (a.time || 0) || cmpStr(a.branch, b.branch));
          for (const r of sorted) {
            rows.push({ type: "remote", key: `remote:${r.name}`, label: r.branch, item: r, depth: 1 });
          }
        }
      }
    }
  }

  // 3. Tags (newest first, fully virtualized — no 50-item truncation!)
  if (showSec("tags")) {
    const secKey = "tags";
    const collapsed = isFolded(secKey);
    rows.push({
      type: "section",
      key: `sec:${secKey}`,
      foldKey: secKey,
      section: "tags",
      label: "Tags",
      count: fTags.length,
      collapsed,
      depth: 0,
    });
    if (!collapsed && fTags.length) {
      for (let i = 0; i < fTags.length; i++) {
        const tg = fTags[i];
        rows.push({ type: "tag", key: `tag:${tg.name}`, label: tg.name, item: tg, depth: 1 });
      }
    }
  }

  // 4. Stashes (index order, fully virtualized!)
  if (showSec("stashes")) {
    const secKey = "stashes";
    const collapsed = isFolded(secKey);
    rows.push({
      type: "section",
      key: `sec:${secKey}`,
      foldKey: secKey,
      section: "stashes",
      label: "Stashes",
      count: fStashes.length,
      collapsed,
      depth: 0,
    });
    if (!collapsed && fStashes.length) {
      for (let i = 0; i < fStashes.length; i++) {
        const s = fStashes[i];
        rows.push({
          type: "stash",
          key: `stash:${s.ref}:${s.sha}`,
          label: s.subject || s.ref,
          item: s,
          depth: 1,
        });
      }
    }
  }

  // 5. Worktrees (main + linked worktrees, fully virtualized!)
  if (showSec("worktrees")) {
    const secKey = "worktrees";
    const collapsed = isFolded(secKey);
    rows.push({
      type: "section",
      key: `sec:${secKey}`,
      foldKey: secKey,
      section: "worktrees",
      label: "Worktrees",
      count: fWorktrees.length,
      collapsed,
      depth: 0,
    });
    if (!collapsed && fWorktrees.length) {
      for (let i = 0; i < fWorktrees.length; i++) {
        const wt = fWorktrees[i];
        rows.push({
          type: "worktree",
          key: `wt:${wt.path}`,
          label: wt.branch || (wt.bare ? "(bare)" : wt.detached ? `(detached ${String(wt.sha || "").slice(0, 7)})` : wt.name),
          item: wt,
          depth: 1,
        });
      }
    }
  }

  return { rows, counts, folderKeys };
}

// Fast iterative BFS over loaded commits' parent links: <1ms, zero git subprocesses.
export function collectReachableShas(commits, startSha) {
  const out = new Set();
  if (!startSha || !Array.isArray(commits) || !commits.length) return out;
  const bySha = new Map();
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i];
    if (c?.sha && c.sha !== "WORK") bySha.set(c.sha, c);
  }
  if (!bySha.has(startSha)) return out;
  const stack = [startSha];
  out.add(startSha);
  while (stack.length) {
    const sha = stack.pop();
    const c = bySha.get(sha);
    const parents = c?.parents;
    if (!parents) continue;
    for (let i = 0; i < parents.length; i++) {
      const p = parents[i];
      if (bySha.has(p) && !out.has(p)) {
        out.add(p);
        stack.push(p);
      }
    }
  }
  return out;
}

// Filter loaded commit list by query (subject/author/sha) and optional allowedShas Set.
export function filterCommitIndices(commits, { query = "", allowedShas = null } = {}) {
  const tokens = tokenize(query);
  const hasFilter = tokens.length > 0 || Boolean(allowedShas);
  const out = [];
  if (!Array.isArray(commits) || !commits.length) return out;
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i];
    if (c.sha === "WORK") {
      if (!hasFilter) out.push(i);
      continue;
    }
    if (allowedShas && !allowedShas.has(c.sha)) continue;
    if (tokens.length > 0) {
      const hay = `${c.subject ?? ""} ${c.author ?? ""} ${c.sha}`.toLowerCase();
      let ok = true;
      for (let j = 0; j < tokens.length; j++) {
        if (!hay.includes(tokens[j])) { ok = false; break; }
      }
      if (!ok) continue;
    }
    out.push(i);
  }
  return out;
}

// Pure responsive 3-column / 2-column / narrow layout solver for Git Panel.
export const WIDE3_MIN = 1040;
export const WIDE2_MIN = 760;
export const REF_COL_W = 230;
export const REF_DRAG_MIN = 170;
export const REF_DRAG_MAX = 460;
export const WORK_MIN_W = 350;
export const WORK_MAX_W = 460;
export const WORK2_W = 340;
export const GRAPH_MIN_W = 340;
export const WORK_DRAG_MIN = 280;
export const GRAPH_DRAG_MIN = 280;

export function computeGitLayout(width, refSidebar = true, customWorkWidth = null, customRefWidth = null) {
  const w = Math.max(0, Math.round(Number(width) || 0));
  const hasCustomWork = Number.isFinite(customWorkWidth) && customWorkWidth > 0;
  const hasCustomRef = Number.isFinite(customRefWidth) && customRefWidth > 0;
  if (w >= WIDE3_MIN) {
    let refWidth = 0;
    if (refSidebar) {
      if (hasCustomRef) {
        const maxRef = Math.max(REF_DRAG_MIN, Math.min(REF_DRAG_MAX, Math.round(w * 0.38), w - WORK_DRAG_MIN - GRAPH_DRAG_MIN));
        refWidth = Math.max(REF_DRAG_MIN, Math.min(maxRef, Math.round(customRefWidth)));
      } else {
        refWidth = REF_COL_W;
      }
    }
    let workWidth;
    if (hasCustomWork) {
      const maxWork = Math.max(WORK_DRAG_MIN, Math.min(Math.round(w * 0.58), w - refWidth - GRAPH_DRAG_MIN));
      workWidth = Math.max(WORK_DRAG_MIN, Math.min(maxWork, Math.round(customWorkWidth)));
    } else {
      workWidth = Math.max(WORK_MIN_W, Math.min(WORK_MAX_W, Math.round(w * 0.30)));
      if (w - refWidth - workWidth < GRAPH_MIN_W) {
        workWidth = Math.max(WORK_DRAG_MIN, w - refWidth - GRAPH_MIN_W);
      }
    }
    const graphWidth = Math.max(0, w - refWidth - workWidth);
    return { mode: "wide3", showWorkColumn: true, showRefColumn: Boolean(refSidebar), refWidth, graphWidth, workWidth };
  }
  if (w >= WIDE2_MIN) {
    const maxWork = Math.max(WORK_DRAG_MIN, w - GRAPH_DRAG_MIN);
    const workWidth = hasCustomWork ? Math.max(WORK_DRAG_MIN, Math.min(maxWork, Math.round(customWorkWidth))) : WORK2_W;
    const graphWidth = Math.max(0, w - workWidth);
    return { mode: "wide2", showWorkColumn: true, showRefColumn: false, refWidth: 0, graphWidth, workWidth };
  }
  return { mode: "narrow", showWorkColumn: false, showRefColumn: false, refWidth: 0, graphWidth: w, workWidth: w };
}
