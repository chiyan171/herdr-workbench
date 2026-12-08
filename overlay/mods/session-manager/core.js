// Pure, zero-dependency unified CLI Session Manager engine (runs in QuickJS, Node, and property tests).

export const AGENT_META = {
  antigravity: { label: "Antigravity", badge: "AGY", colorKey: "ansi4" },
  claude: { label: "Claude", badge: "Claude", colorKey: "ansi3" },
  codex: { label: "Codex", badge: "Codex", colorKey: "ansi2" },
  opencode: { label: "OpenCode", badge: "OC", colorKey: "ansi6" },
  pi: { label: "Pi", badge: "Pi", colorKey: "ansi5" },
  gemini: { label: "Gemini", badge: "Gemini", colorKey: "ansi4" },
  cursor: { label: "Cursor", badge: "Cursor", colorKey: "ansi6" },
  kimi: { label: "Kimi", badge: "Kimi", colorKey: "ansi5" },
  "kiro-cli": { label: "Kiro", badge: "Kiro", colorKey: "ansi5" },
  goose: { label: "Goose", badge: "Goose", colorKey: "ansi3" },
  grok: { label: "Grok", badge: "Grok", colorKey: "ansi1" },
  "copilot-cli": { label: "Copilot", badge: "Copilot", colorKey: "ansi4" },
  crush: { label: "Crush", badge: "Crush", colorKey: "ansi5" },
  vibe: { label: "Vibe", badge: "Vibe", colorKey: "ansi3" },
};

export function agentMeta(agentId) {
  const key = String(agentId ?? "").toLowerCase();
  return AGENT_META[key] ?? { label: agentId || "Agent", badge: (agentId || "CLI").slice(0, 6), colorKey: "muted" };
}

export function normalizeDir(p) {
  const s = String(p ?? "").trim();
  if (!s) return "";
  if (s === "/") return "/";
  return s.replace(/\/+$/, "");
}

export function isDirMatch(sessionDir, projectDir, homeDir = "") {
  const s = normalizeDir(sessionDir), p = normalizeDir(projectDir);
  if (!s || !p) return false;
  // Never prefix-match every project under "/" or $HOME (prevents home-folder spaces from matching all repos!)
  const h = normalizeDir(homeDir);
  if (p === "/" || (h && p === h)) return s === p;
  return s === p || s.startsWith(p + "/");
}

export function projectLabel(dir, homeDir = "") {
  const d = normalizeDir(dir);
  if (!d) return { name: "(Unknown)", tidy: "" };
  const h = normalizeDir(homeDir);
  const name = d === "/" ? "/" : d.split("/").filter(Boolean).pop() || d;
  const rel = h && (d === h || d.startsWith(h + "/")) ? "~" + d.slice(h.length) : d;
  const parts = rel.split("/");
  const tidy = parts.length > 4 ? "…/" + parts.slice(-3).join("/") : rel;
  return { name, tidy };
}

export function argvOf(cmd) {
  const argv = Array.isArray(cmd) ? cmd.map(String).filter(Boolean) : [];
  if (argv[0] === "codex" && !argv.includes("--no-daemon")) argv.splice(1, 0, "--no-daemon");
  return argv;
}

export function shellQuote(arg) {
  const s = String(arg ?? "");
  if (!s) return "''";
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export function shellJoin(argv) {
  return argvOf(argv).map(shellQuote).join(" ");
}

// Launch CLI resume inside an interactive login zsh so user PATH (nvm/homebrew/cargo) loads,
// exiting the agent returns cleanly to zsh instead of closing the tab, and Session Park works.
export function buildShellResumeArgv(cmd) {
  const line = shellJoin(cmd);
  if (!line) return [];
  return ["/bin/zsh", "-ilc", `${line}; exec /bin/zsh -il`];
}

function argvRunsSession(argv, id) {
  if (!Array.isArray(argv) || !id) return false;
  const i = argv.indexOf(id);
  if (i >= 0) {
    if (argv.includes("--fork-session") && argv[i - 1] === "--resume") return false;
    return true;
  }
  // Also match `--conversation=<id>` / `--resume=<id>` / `--session=<id>`
  for (let j = 0; j < argv.length; j++) {
    const a = String(argv[j] ?? "");
    if (a.endsWith(`=${id}`)) return true;
  }
  return false;
}

// Scan live Herdr terminals and map sessionId -> terminal in O(T * avg_argv) instead of O(T * S).
// Eliminates 40,000+ scans per render frame that caused 50ms QuickJS `interrupted` errors.
export function detectLiveSessionIds(terminalsList, knownIds = null) {
  const live = new Map();
  if (!Array.isArray(terminalsList) || !terminalsList.length) return live;
  const knownSet = knownIds ? (knownIds instanceof Set ? knownIds : new Set(knownIds)) : null;
  for (let i = 0; i < terminalsList.length; i++) {
    const t = terminalsList[i];
    if (!t || (t.state && t.state !== "live")) continue;
    const front = Array.isArray(t.foreground?.argv) ? t.foreground.argv : null;
    const argv = Array.isArray(t.argv) ? t.argv : null;
    const checkArgv = (arr) => {
      if (!arr || !arr.length) return;
      const hasFork = arr.includes("--fork-session");
      if (knownSet) {
        for (let j = 0; j < arr.length; j++) {
          const tok = String(arr[j] ?? "");
          if (!tok) continue;
          if (knownSet.has(tok)) {
            if (hasFork && j > 0 && arr[j - 1] === "--resume") continue;
            if (!live.has(tok)) live.set(tok, t);
          } else {
            const eq = tok.indexOf("=");
            if (eq > 0) {
              const val = tok.slice(eq + 1);
              if (knownSet.has(val) && !live.has(val)) live.set(val, t);
            }
          }
        }
        return;
      }
      for (let j = 0; j < arr.length; j++) {
        const cur = String(arr[j] ?? "");
        if ((cur === "--resume" || cur === "--conversation" || cur === "--session" || cur === "resume" || cur === "-r") && arr[j + 1]) {
          const id = String(arr[j + 1]);
          if (!(cur === "--resume" && hasFork)) live.set(id, t);
        } else if (cur.startsWith("--resume=") || cur.startsWith("--conversation=") || cur.startsWith("--session=")) {
          const val = cur.slice(cur.indexOf("=") + 1);
          if (val) live.set(val, t);
        }
      }
    };
    checkArgv(front);
    if (t.program && t.program.shell === false) checkArgv(argv);
  }
  return live;
}

export function parseSessionTimeMs(s) {
  if (typeof s?.tsMs === "number" && Number.isFinite(s.tsMs)) return s.tsMs;
  const t = Date.parse(s?.timestamp ?? "");
  return Number.isFinite(t) ? t : 0;
}

export function formatRelativeTime(isoOrMs, nowMs = Date.now()) {
  const t = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs ?? "");
  if (!Number.isFinite(t) || t <= 0) return "";
  const diff = Math.max(0, Math.floor((nowMs - t) / 1000));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}天前`;
  const d = new Date(t), now = new Date(nowMs);
  const mm = String(d.getMonth() + 1).padStart(2, "0"), dd = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() === now.getFullYear() ? `${mm}-${dd}` : `${d.getFullYear()}-${mm}-${dd}`;
}

export function timeBucket(tsMs, nowMs = Date.now()) {
  if (!(tsMs > 0)) return { id: "older", label: "更早" };
  const now = new Date(nowMs);
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (tsMs >= startToday) return { id: "today", label: "今天" };
  if (tsMs >= startToday - 86400000) return { id: "yesterday", label: "昨天" };
  if (tsMs >= startToday - 7 * 86400000) return { id: "week", label: "近 7 天" };
  return { id: "older", label: "更早" };
}

export function mergeParkedSessions(hbSessions, parkedDb) {
  const list = Array.isArray(hbSessions) ? hbSessions.map((s) => ({ ...s, tsMs: parseSessionTimeMs(s), parked: false })) : [];
  const entries = Object.values(parkedDb?.byTerminal ?? {});
  if (!entries.length) return list;
  const parkedCmds = new Set();
  for (const e of entries) {
    if (e?.resumeCommand) parkedCmds.add(String(e.resumeCommand).trim());
  }
  for (const s of list) {
    if (parkedCmds.size && s.id) {
      for (const cmd of parkedCmds) {
        if (cmd.includes(s.id)) { s.parked = true; break; }
      }
    }
  }
  return list;
}

// Pre-compute normalized directory, project label, timestamp, and lowercase search haystack
// ONCE on async data load so render() does zero per-session regexes or string allocations.
export function prepareSessions(hbSessions, parkedDb, homeDir = "") {
  const list = mergeParkedSessions(hbSessions, parkedDb);
  const h = normalizeDir(homeDir);
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    const normDir = normalizeDir(s.directory) || "(Unknown)";
    const { name, tidy } = projectLabel(normDir, h);
    s._normDir = normDir;
    s._projName = name;
    s._projTidy = tidy;
    s._tsMs = parseSessionTimeMs(s);
    s._searchHay = `${s.title ?? ""} ${s.original_title ?? ""} ${s.directory ?? ""} ${name} ${s.agent ?? ""} ${agentMeta(s.agent).label} ${s.id ?? ""}`.toLowerCase();
  }
  return list;
}

export function buildAgentFacets(sessions) {
  const map = new Map();
  for (let i = 0; i < sessions.length; i++) {
    const a = sessions[i].agent || "unknown";
    map.set(a, (map.get(a) || 0) + 1);
  }
  return [...map.entries()]
    .map(([id, count]) => ({ id, label: agentMeta(id).label, badge: agentMeta(id).badge, count }))
    .sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : 1));
}

export function buildProjectFacets(sessions, liveIds = null, activeProjectDir = "", homeDir = "") {
  const map = new Map();
  const activeNorm = normalizeDir(activeProjectDir);
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    const dir = s._normDir || normalizeDir(s.directory) || "(Unknown)";
    let f = map.get(dir);
    if (!f) {
      const name = s._projName ?? projectLabel(dir, homeDir).name;
      const tidy = s._projTidy ?? projectLabel(dir, homeDir).tidy;
      f = { dir, name, tidy, count: 0, liveCount: 0, pinnedCount: 0, latestMs: 0, isCurrent: Boolean(activeNorm && isDirMatch(dir, activeNorm, homeDir)) };
      map.set(dir, f);
    }
    f.count++;
    if (liveIds?.has(s.id)) f.liveCount++;
    if (s.pinned) f.pinnedCount++;
    const ts = s._tsMs ?? parseSessionTimeMs(s);
    if (ts > f.latestMs) f.latestMs = ts;
  }
  return [...map.values()].sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if ((a.liveCount > 0) !== (b.liveCount > 0)) return a.liveCount > 0 ? -1 : 1;
    return b.latestMs - a.latestMs || b.count - a.count || (a.name < b.name ? -1 : 1);
  });
}

function tokenize(q) {
  const s = String(q ?? "").trim().toLowerCase();
  return s ? s.split(/\s+/).filter(Boolean) : [];
}

function matchesSession(s, tokens, homeDir) {
  if (!tokens.length) return true;
  const hay = s._searchHay ?? `${s.title ?? ""} ${s.original_title ?? ""} ${s.directory ?? ""} ${projectLabel(s.directory, homeDir).name} ${s.agent ?? ""} ${agentMeta(s.agent).label} ${s.id ?? ""}`.toLowerCase();
  for (let i = 0; i < tokens.length; i++) {
    if (!hay.includes(tokens[i])) return false;
  }
  return true;
}

export function buildSessionRows({
  sessions = [],
  liveIds = null,
  scope = "project",      // "project" | "all"
  projectDir = "",
  selectedProject = null, // wide-mode left sidebar selection: null | "__ALL__" | "__LIVE__" | "__PINNED__" | "__CURRENT__" | "<dir>"
  agentFilter = null,
  onlyLive = false,
  onlyPinned = false,
  showSubagents = false,
  query = "",
  foldedProjects = null,
  homeDir = "",
  nowMs = Date.now(),
  projectFacetsOverride = null,
} = {}) {
  const tokens = tokenize(query);
  const searching = tokens.length > 0;
  const liveSet = liveIds instanceof Map || liveIds instanceof Set ? liveIds : new Set();

  let subagentTotal = 0;
  const visiblePool = [];
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    if (s.is_subagent) subagentTotal++;
    if (!showSubagents && s.is_subagent && !liveSet.has(s.id)) continue;
    visiblePool.push(s);
  }

  let projectTotal = 0, liveTotal = 0, pinnedTotal = 0;
  for (let i = 0; i < visiblePool.length; i++) {
    const s = visiblePool[i];
    if (projectDir && isDirMatch(s.directory, projectDir, homeDir)) projectTotal++;
    if (liveSet.has(s.id)) liveTotal++;
    if (s.pinned) pinnedTotal++;
  }

  // First narrow by project / smart bucket (so agent facets reflect current project/bucket!)
  let scoped = visiblePool;
  if (selectedProject && selectedProject !== "__ALL__") {
    if (selectedProject === "__LIVE__") scoped = visiblePool.filter((s) => liveSet.has(s.id));
    else if (selectedProject === "__PINNED__") scoped = visiblePool.filter((s) => Boolean(s.pinned));
    else if (selectedProject === "__CURRENT__") scoped = projectDir ? visiblePool.filter((s) => isDirMatch(s.directory, projectDir, homeDir)) : visiblePool;
    else scoped = visiblePool.filter((s) => normalizeDir(s.directory) === normalizeDir(selectedProject));
  } else if (!selectedProject && scope === "project" && projectDir) {
    scoped = visiblePool.filter((s) => isDirMatch(s.directory, projectDir, homeDir));
  }

  const agentFacets = buildAgentFacets(scoped);
  const projectFacets = Array.isArray(projectFacetsOverride) ? projectFacetsOverride : buildProjectFacets(visiblePool, liveSet, projectDir, homeDir);

  const filtered = scoped.filter((s) => {
    if (agentFilter && s.agent !== agentFilter) return false;
    if (onlyLive && !liveSet.has(s.id)) return false;
    if (onlyPinned && !s.pinned) return false;
    return matchesSession(s, tokens, homeDir);
  });

  // Sort: live first, then pinned, then newest timestamp DESC
  const sorted = filtered.slice().sort((a, b) => {
    const al = liveSet.has(a.id) ? 1 : 0, bl = liveSet.has(b.id) ? 1 : 0;
    if (al !== bl) return bl - al;
    const ap = a.pinned ? 1 : 0, bp = b.pinned ? 1 : 0;
    if (ap !== bp) return bp - ap;
    return (b._tsMs ?? parseSessionTimeMs(b)) - (a._tsMs ?? parseSessionTimeMs(a));
  });

  const rows = [];
  const useProjectGroups = !selectedProject && scope === "by-project";

  if (useProjectGroups) {
    const byDir = new Map();
    for (const s of sorted) {
      const dir = normalizeDir(s.directory) || "(Unknown)";
      let list = byDir.get(dir);
      if (!list) { list = []; byDir.set(dir, list); }
      list.push(s);
    }
    const groups = [...byDir.entries()].map(([dir, list]) => {
      const { name, tidy } = projectLabel(dir, homeDir);
      let liveCount = 0, latestMs = 0;
      for (const s of list) {
        if (liveSet.has(s.id)) liveCount++;
        const ts = parseSessionTimeMs(s);
        if (ts > latestMs) latestMs = ts;
      }
      const isCurrent = Boolean(projectDir && isDirMatch(dir, projectDir));
      return { dir, name, tidy, list, liveCount, latestMs, isCurrent };
    }).sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      if ((a.liveCount > 0) !== (b.liveCount > 0)) return a.liveCount > 0 ? -1 : 1;
      return b.latestMs - a.latestMs || b.list.length - a.list.length;
    });

    for (const g of groups) {
      const foldKey = `proj:${g.dir}`;
      const collapsed = searching ? false : Boolean(foldedProjects?.[foldKey]);
      rows.push({
        type: "project",
        key: foldKey,
        foldKey,
        dir: g.dir,
        name: g.name,
        tidy: g.tidy,
        count: g.list.length,
        liveCount: g.liveCount,
        latestMs: g.latestMs,
        isCurrent: g.isCurrent,
        collapsed,
      });
      if (!collapsed) {
        for (const s of g.list) {
          rows.push({ type: "session", key: `sess:${s.agent}:${s.id}`, session: s, live: liveSet.has(s.id), indent: true });
        }
      }
    }
  } else {
    // Group by Live -> Pinned -> Time buckets (Today / Yesterday / 7d / Older)
    const buckets = new Map();
    const pushBucket = (id, label, s) => {
      let b = buckets.get(id);
      if (!b) { b = { id, label, list: [] }; buckets.set(id, b); }
      b.list.push(s);
    };
    for (const s of sorted) {
      if (liveSet.has(s.id)) pushBucket("live", "运行中", s);
      else if (s.pinned) pushBucket("pinned", "已置顶", s);
      else {
        const tb = timeBucket(parseSessionTimeMs(s), nowMs);
        pushBucket(tb.id, tb.label, s);
      }
    }
    const order = ["live", "pinned", "today", "yesterday", "week", "older"];
    for (const id of order) {
      const b = buckets.get(id);
      if (!b || !b.list.length) continue;
      rows.push({ type: "section", key: `sec:${b.id}`, id: b.id, label: b.label, count: b.list.length });
      for (const s of b.list) {
        rows.push({ type: "session", key: `sess:${s.agent}:${s.id}`, session: s, live: liveSet.has(s.id), indent: false });
      }
    }
  }

  return {
    rows,
    stats: {
      total: visiblePool.length,
      projectTotal,
      liveTotal,
      pinnedTotal,
      subagentTotal,
      filteredTotal: sorted.length,
    },
    agentFacets,
    projectFacets,
  };
}
