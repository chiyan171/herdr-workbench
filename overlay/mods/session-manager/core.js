// Pure, zero-dependency unified CLI Session Manager engine (runs in QuickJS, Node, and property tests).

import { stripAnsiCodes } from "./agent-draft.js";
import { SHELL_NAMES, isConfirmedShell } from "./agent-state.js";
export { isConfirmedShell };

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

const RECORD_FILES = {
  "overrides.json": { what: "会话的置顶、改名、归档和回收站记录", lists: ["titles", "archived", "deleted", "pinned", "deletedMeta"] },
  "suspended.json": { what: "挂起的 Agent 的恢复队列", lists: ["byMachine"] },
};
const isRecord = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

const recordFile = (file) => RECORD_FILES[String(file).split(/[\\/]/).pop()];

export function unreadableRecords(file, e) {
  return new Error(`${recordFile(file).what}读不了，所以暂时看不到，也改不了。文件原样留在 ${file}（${e?.message ?? e}）。请修好它，或把它移到别处从头开始，然后刷新。`);
}

// What a record file holds, from its text. Throws for one that can't be used, with what to tell the person: it is not an empty one.
export function parseRecords(text, file) {
  try {
    if (!String(text).trim()) throw new Error("文件是空的");
    const records = JSON.parse(text);
    if (!isRecord(records) || !recordFile(file).lists.every((k) => records[k] == null || isRecord(records[k]))) throw new Error("内容的格式不对");
    return records;
  } catch (e) {
    throw unreadableRecords(file, e);
  }
}

export function normalizeMachine(m) {
  const s = String(m ?? "").trim();
  return s;
}

export function liveSessionKey(machine, id) {
  const m = normalizeMachine(machine);
  const sid = String(id ?? "");
  return m ? `${m}:${sid}` : sid;
}

export function extractTerminalMachine(term) {
  if (!term) return "";
  if (term.machine) return normalizeMachine(term.machine);
  const addr = String(term.address ?? term.id ?? "");
  const slash = addr.indexOf("/");
  return slash > 0 ? normalizeMachine(addr.slice(0, slash)) : "";
}

export const RUNNING_ELSEWHERE = "正在另一个窗口或终端里运行，先在那边退出";

// Open in one of this window's terminals, or running anywhere else on its machine.
function isLiveInSet(liveSet, session) {
  return Boolean(session?.running_pid) || isOpenHere(liveSet, session);
}

function isOpenHere(liveSet, session) {
  if (!liveSet || !session?.id) return false;
  const lk = liveSessionKey(session.machine, session.id);
  if (liveSet.has(lk)) return true;
  return !normalizeMachine(session.machine) && liveSet.has(session.id);
}

export function normalizeDir(p) {
  const raw = String(p ?? "").trim();
  if (!raw) return "";
  const s = /^[a-zA-Z]:[\\/]/.test(raw) ? raw.replace(/\\/g, "/") : raw;
  if (s === "/") return "/";
  const trimmed = s.replace(/\/+$/, "");
  return /^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}/` : trimmed;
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

function psQuoteArg(arg) {
  return `'${String(arg ?? "").replace(/'/g, "''")}'`;
}

// Launch CLI resume inside an interactive login shell so user PATH loads,
// exiting the agent returns cleanly to the shell instead of closing the tab, and Session Park works.
// When `cwd` is provided, explicitly `cd <cwd>` first so shell rc files never override the session folder.
export function buildShellResumeArgv(cmd, cwd = "", { platform = "", shell = "" } = {}) {
  const argv = argvOf(cmd);
  if (!argv.length) return [];
  const dir = normalizeDir(cwd);
  if (platform === "windows" || platform === "win32" || /^[a-zA-Z]:[\\/]/.test(dir)) {
    const winDir = dir ? dir.replace(/\//g, "\\") : "";
    const runExpr = `& ${argv.map(psQuoteArg).join(" ")}`;
    const body = winDir ? `Set-Location -LiteralPath ${psQuoteArg(winDir)}; ${runExpr}` : runExpr;
    return ["powershell.exe", "-NoExit", "-Command", body];
  }
  const line = argv.map(shellQuote).join(" ");
  const body = dir ? `cd ${shellQuote(dir)} && ${line}` : line;
  // Remote POSIX / Linux machines may not have /bin/zsh installed (e.g. Ubuntu with /bin/bash).
  // Herdr's `tab.new`/`space.new` already wraps POSIX argv in the user's interactive login shell
  // (`exec "$shell" -lic '"$@"; exec "$0" -li'`), so `/bin/sh -c "cd ... && exec <agent>"` avoids
  // double-sourcing `.zshrc` AND replaces `/bin/sh` with the agent process directly (preserving
  // `foreground.name`/`pid`/`argv` for close/suspend/restart).
  if (shell === "sh" || platform === "linux" || platform === "posix-remote") {
    const execBody = dir ? `cd ${shellQuote(dir)} && exec ${line}` : `exec ${line}`;
    return ["/bin/sh", "-c", execBody];
  }
  return ["/bin/zsh", "-ilc", `${body}; exec /bin/zsh -il`];
}

const GENERIC_SESSION_TITLES = new Set([
  "", "~", "/", "terminal", "shell", "zsh", "bash", "fish", "sh",
  "agy", "antigravity", "antigravity cli", "claude", "claude code",
  "codex", "openai codex", "opencode", "pi", "gemini", "gemini cli", "cursor", "agent",
]);
const UUID_ONLY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPENCODE_ID_RE = /^ses_[A-Za-z0-9_-]{6,}$/;
const BARE_SLASH_CMD_RE = /^\/[A-Za-z0-9_.:-]+$/;
const SLASH_CONTROL_CMD_RE = /^\/(?:model|effort|plan|clear|compact|context|usage|stats|help|resume|exit|quit|status|cost|login|logout|config|vim|memory|mcp|hooks|agents|skills|init|review|bug|doctor|permissions|ide|terminal-setup|upgrade|fast|reload-skills|reload-plugins)(?:\s+\S+)?$/i;
const PLACEHOLDER_TITLE_RE = /^(?:new\s+session(?:\s*[-–—].*)?|new\s+chat|untitled(?:\s+session|\s+chat)?|未命名会话)$/i;
const AUTOMATED_HELPER_RE = /^(?:You\s+write\s+git\s+commit\s+messages\b|Generate\s+a\s+concise\s+title\b|You\s+are\s+an\s+independent\s+strict\b|Reply\s+with\s+(?:only|exactly)\b|Output\s+only\s*:|Use\s+Bash\s+to\s+run\s+exactly\b|Look\s+around:\s*find\s+what\s+is\s+waiting\s+on\s+your\s+owner\b)/i;
const SCHEDULED_TITLE_RE = /^(?:\[定时\]|\[(?:cron|sched|scheduled)\]|定时任务\s*[:：]|Scheduled\s+task\b)/i;

export function isRawSessionId(text) {
  const t = String(text ?? "").trim();
  return Boolean(t && (UUID_ONLY_RE.test(t) || OPENCODE_ID_RE.test(t)));
}

export function isSlashControlCommand(text) {
  const t = String(text ?? "").trim();
  return Boolean(t && (BARE_SLASH_CMD_RE.test(t) || SLASH_CONTROL_CMD_RE.test(t)));
}

export function isAutomatedHelperPrompt(text) {
  const t = String(text ?? "").trim();
  return Boolean(t && AUTOMATED_HELPER_RE.test(t));
}

export function isScheduledSession(session, scheduledIdSet = null) {
  if (!session) return false;
  if (session.is_scheduled) return true;
  if (session.id && scheduledIdSet?.has?.(session.id)) return true;
  const raw = String(session.original_title || session.title || "").trim();
  return Boolean(raw && SCHEDULED_TITLE_RE.test(raw));
}

export function isEphemeralDir(dir) {
  const s = String(dir ?? "");
  if (!s) return false;
  if (/^\/(?:private\/)?tmp(?:\/|$)/.test(s)) return true;
  if (/^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/.test(s)) return true;
  if (/ablation-runs|\/worktrees\/|BLIND-\d+|magpie-agy-models-|better-paseo-title-helper|\/\.orca\/bots(?:\/|$)|\/\.herdr\/bots(?:\/|$)|\/codex-[^/]*(?:audit|smoke)/i.test(s)) return true;
  return false;
}

// Clean raw session titles / prompt dumps into crisp single-line human titles (<= 72 chars).
export function cleanSessionTitle(raw, fallback = "") {
  let s = String(raw ?? "").trim();
  if (!s) return String(fallback ?? "").trim();
  // Unwrap Antigravity <USER_REQUEST>...</USER_REQUEST> & strip trailing <ADDITIONAL_METADATA>
  const urMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(s);
  if (urMatch?.[1]) s = urMatch[1].trim();
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, "").trim();
  // Strip XML/system wrappers before line collapsing
  s = s.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, " ");
  s = s.replace(/<local-command-[^>]*>[\s\S]*?<\/local-command-[^>]*>/gi, " ");
  s = s.replace(/<command-(?:name|message|args)>[\s\S]*?<\/command-(?:name|message|args)>/gi, " ");
  s = s.trim();
  // Strip "# Files mentioned by the user: ... ## My request:" wrappers (keep the actual request!)
  const reqIdx = s.search(/##\s*My\s+request\s*:/i);
  if (reqIdx >= 0) {
    s = s.slice(reqIdx).replace(/^##\s*My\s+request\s*:\s*/i, "").trim();
  } else if (/^#\s*Files\s+mentioned\s+by\s+the\s+user\s*:/i.test(s)) {
    const lines = s.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^#+\s/.test(l) && !/^Distinguish instructions/i.test(l));
    s = lines[0] || "";
  }
  // Strip markdown skill links like [$ego-browser](/Applications/.../SKILL.md)
  s = s.replace(/\[\$[A-Za-z0-9_.-]+\]\([^)]*\)/g, " ");
  // Strip leading spinners / status glyphs / agent prefixes
  s = s.replace(/^[\u2800-\u28ff\u25cc\u25cb\u25cf\u2713\u2714\u26a0\s]+/, "");
  s = s.replace(/^(?:π\s*-\s*|OC\s*\|\s*|✳\s*)/, "");
  // Collapse whitespace & newlines into a single line
  s = s.replace(/\s+/g, " ").trim();
  // Reject bare generic titles, raw absolute paths, bare UUIDs/IDs, slash control commands, placeholders, or raw XML tags
  const low = s.toLowerCase();
  if (
    !s
    || GENERIC_SESSION_TITLES.has(low)
    || isRawSessionId(s)
    || isSlashControlCommand(s)
    || PLACEHOLDER_TITLE_RE.test(s)
    || /^\/(?:Users|home|tmp|var|opt|etc)\/\S+$/.test(s)
    || /^<[a-z_-]+>/i.test(s)
  ) {
    return String(fallback ?? "").trim();
  }
  return s.length > 72 ? s.slice(0, 71).trimEnd() + "…" : s;
}

// Resolve best human-readable title: native SQLite/DB title > live named tab > cleaned fallback > readable placeholder (NEVER raw UUID).
export function resolveSessionTitle(session, { dbTitle = "", liveTabTitle = "" } = {}) {
  const candidates = [
    dbTitle || session?.db_title,
    liveTabTitle,
    session?.title,
    session?.original_title,
  ];
  for (let i = 0; i < candidates.length; i++) {
    const cleaned = cleanSessionTitle(candidates[i], "");
    if (cleaned && !isRawSessionId(cleaned) && !isSlashControlCommand(cleaned) && !PLACEHOLDER_TITLE_RE.test(cleaned)) {
      return cleaned;
    }
  }
  const label = agentMeta(session?.agent).label;
  const proj = session?.directory ? projectLabel(session.directory).name : "";
  const fb = proj && proj !== "(Unknown)" ? `未命名 ${label} 会话 · ${proj}` : `未命名 ${label} 会话`;
  return fb.length > 72 ? fb.slice(0, 71).trimEnd() + "…" : fb;
}

// Fast, zero-dependency Claude Code JSONL metadata extractor:
// Handles custom-title, ai-title, summary, last-prompt, first real user message (skipping isMeta &
// <command-message>/<local-command>/slash-control), cwd, isSidechain, and hasRealUser.
export function extractClaudeMetaFromLines(rawText, histEntry = null) {
  let cwd = "";
  let customTitle = "";
  let aiTitle = "";
  let summary = "";
  let lastPrompt = "";
  let firstUser = "";
  let entrypoint = "";
  let isSidechain = false;
  const text = String(rawText ?? "");
  let start = 0;
  const len = text.length;
  while (start < len) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = len;
    const line = text.slice(start, end);
    start = end + 1;
    if (line.length < 2 || line.charCodeAt(0) !== 123 /* '{' */) continue;

    if (!isSidechain && line.includes('"isSidechain":true')) isSidechain = true;

    const hasTitle = line.includes('"custom-title"') || line.includes('"ai-title"') || line.includes('"summary"') || line.includes('"last-prompt"');
    const needCwd = !cwd && line.includes('"cwd":"');
    const needEntrypoint = !entrypoint && line.includes('"entrypoint":"');
    const needUser = !firstUser && line.includes('"type":"user"');
    if (!hasTitle && !needCwd && !needEntrypoint && !needUser) continue;

    // Fast path for huge lines when we only need cwd
    if (!hasTitle && !needUser && !needEntrypoint && needCwd && line.length > 8192) {
      const m = /"cwd":"((?:\\.|[^"\\])+)"/.exec(line);
      if (m?.[1]) {
        try { cwd = JSON.parse(`"${m[1]}"`); } catch { cwd = m[1]; }
      }
      continue;
    }

    try {
      const obj = JSON.parse(line);
      if (!cwd && obj.cwd) cwd = String(obj.cwd);
      if (!entrypoint && obj.entrypoint) entrypoint = String(obj.entrypoint);
      if (obj.isSidechain === true) isSidechain = true;
      if (obj.type === "custom-title" && typeof obj.customTitle === "string") customTitle = obj.customTitle.trim();
      else if (obj.type === "ai-title" && obj.aiTitle) aiTitle = String(obj.aiTitle);
      else if (obj.type === "summary" && obj.summary) summary = String(obj.summary);
      else if (obj.type === "last-prompt" && obj.lastPrompt) {
        const lp = String(obj.lastPrompt).trim();
        if (lp && !lp.startsWith("<") && !isSlashControlCommand(lp)) lastPrompt = lp;
      } else if (!firstUser && obj.type === "user" && !obj.isMeta && obj.message?.content) {
        const c = obj.message.content;
        let txt = "";
        if (typeof c === "string") txt = c;
        else if (Array.isArray(c)) {
          const tb = c.find((b) => b?.type === "text" && b.text);
          if (tb) txt = String(tb.text);
        }
        const trimmed = txt.trim();
        if (trimmed && !trimmed.startsWith("<") && !isSlashControlCommand(trimmed)) {
          firstUser = trimmed;
        }
      }
    } catch {}
  }

  const finalCwd = cwd || String(histEntry?.project ?? "");
  const bestDbTitle = customTitle || aiTitle || summary || "";
  const validHistFirst = histEntry?.firstPrompt && !isSlashControlCommand(histEntry.firstPrompt) ? String(histEntry.firstPrompt).trim() : "";
  const validHistLast = histEntry?.lastPrompt && !isSlashControlCommand(histEntry.lastPrompt) ? String(histEntry.lastPrompt).trim() : "";
  const bestFallback = validHistFirst || firstUser || lastPrompt || validHistLast;
  const hasRealUser = Boolean(bestDbTitle || firstUser || lastPrompt || validHistFirst || validHistLast);
  return { cwd: finalCwd, customTitle: bestDbTitle, firstUser: bestFallback, isSidechain, hasRealUser, entrypoint };
}

// Fast, zero-dependency Codex rollout JSONL metadata extractor.
export function extractCodexMetaFromLines(rawText) {
  let cwd = "";
  let firstUser = "";
  const text = String(rawText ?? "");
  let start = 0;
  const len = text.length;
  while (start < len) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = len;
    const line = text.slice(start, end);
    start = end + 1;
    if (line.length < 2 || line.charCodeAt(0) !== 123 /* '{' */) continue;

    const needCwd = !cwd && line.includes('"cwd"');
    const needUser = !firstUser && (line.includes('"user_message"') || line.includes('"role":"user"'));
    if (!needCwd && !needUser) continue;

    try {
      const obj = JSON.parse(line);
      if (!cwd && (obj.type === "session_meta" || obj.type === "turn_context") && obj.payload?.cwd) {
        cwd = String(obj.payload.cwd);
      }
      if (!firstUser && obj.type === "event_msg" && obj.payload?.type === "user_message" && obj.payload?.message) {
        const msg = String(obj.payload.message).trim();
        if (msg && !msg.startsWith("<") && !isSlashControlCommand(msg)) firstUser = msg;
      } else if (!firstUser && obj.type === "response_item" && obj.payload?.role === "user" && obj.payload?.content) {
        const c = obj.payload.content;
        const parts = Array.isArray(c)
          ? c.map((b) => (b && (b.type === "input_text" || b.type === "text") && b.text ? String(b.text) : "")).filter(Boolean)
          : (typeof c === "string" ? [c] : []);
        for (let j = 0; j < parts.length; j++) {
          const p = parts[j].trim();
          if (!p) continue;
          if (/^(?:#\s*AGENTS\.md|<environment_context>|<permissions\s+instructions>|<INSTRUCTIONS>|<user_instructions>)/i.test(p)) continue;
          if (!isSlashControlCommand(p)) { firstUser = p; break; }
        }
      }
    } catch {}
    if (cwd && firstUser) break;
  }
  return { cwd, firstUser, hasRealUser: Boolean(firstUser) };
}

export function sessionItemKey(s) {
  if (!s) return "";
  const m = normalizeMachine(s.machine);
  const base = `${String(s.agent ?? "").toLowerCase()}:${String(s.id ?? "")}`;
  return m ? `${m}:${base}` : base;
}

export function applySessionOverrides(sessions, overrides = null, { includeArchived = false } = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const deleted = overrides?.deleted ?? {};
  const archived = overrides?.archived ?? {};
  const titles = overrides?.titles ?? {};
  const pinned = overrides?.pinned ?? {};
  const out = [];
  let archivedCount = 0;
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (!s || !s.id) continue;
    const k = sessionItemKey(s);
    if (deleted[k]) continue;
    const isArchived = Boolean(s.archived || s.hidden || archived[k]);
    if (isArchived) archivedCount++;
    if (isArchived && !includeArchived) continue;
    const customTitle = titles[k];
    const isPinned = Object.prototype.hasOwnProperty.call(pinned, k) ? Boolean(pinned[k]) : Boolean(s.pinned);
    const next = {
      ...s,
      archived: isArchived,
      hidden: isArchived,
      pinned: isPinned,
    };
    if (typeof customTitle === "string" && customTitle.trim()) {
      const cleaned = cleanSessionTitle(customTitle, customTitle.trim());
      next.db_title = cleaned;
      next.title = cleaned;
      next._hasCustomTitle = true;
      next.is_empty = false;
    }
    out.push(next);
  }
  return { sessions: out, archivedCount };
}

export function toggleBatchKey(selectedSet, key) {
  const next = new Set(selectedSet instanceof Set ? selectedSet : []);
  if (!key) return next;
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function collectVisibleSessionKeys(rows) {
  const out = [];
  if (!Array.isArray(rows)) return out;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]?.type === "session" && rows[i].session) {
      out.push(sessionItemKey(rows[i].session));
    }
  }
  return out;
}

export function partitionBatchDelete(selectedKeys, sessions, liveIds = null) {
  const keySet = selectedKeys instanceof Set ? selectedKeys : new Set(Array.isArray(selectedKeys) ? selectedKeys : []);
  const liveSet = liveIds instanceof Map || liveIds instanceof Set ? liveIds : new Set();
  const deletable = [];
  const skippedLive = [];
  for (let i = 0; i < (sessions?.length ?? 0); i++) {
    const s = sessions[i];
    if (!s || !keySet.has(sessionItemKey(s))) continue;
    if (isLiveInSet(liveSet, s)) skippedLive.push(s);
    else deletable.push(s);
  }
  return { deletable, skippedLive };
}

export function isRowMenuBadgeHit(boundsWidth, localX, zoom = 1, zonePx = 28) {
  if (!Number.isFinite(boundsWidth) || boundsWidth <= 0) return false;
  if (!Number.isFinite(localX) || localX < 0) return false;
  const z = Number(zoom) > 0 ? Number(zoom) : 1;
  return (boundsWidth - localX) / z <= zonePx;
}

// Build ordered Space picker items for the target machine (local "" or remote machine name),
// mirroring the left sidebar's exact `space.folders` hierarchy.
export function buildSpacePickerItems(spacesList = [], foldersModel = null, sessionDir = "", homeDir = "", machine = "") {
  const wantMachine = normalizeMachine(machine);
  const matchingSpaces = (Array.isArray(spacesList) ? spacesList : []).filter(
    (s) => s && s.id && normalizeMachine(s.machine) === wantMachine,
  );
  if (!matchingSpaces.length) return [];
  const byId = new Map();
  for (let i = 0; i < matchingSpaces.length; i++) byId.set(matchingSpaces[i].id, matchingSpaces[i]);

  const seen = new Set();
  const out = [];
  const pushSpace = (s, groupName = "") => {
    if (!s || seen.has(s.id)) return;
    seen.add(s.id);
    const folder = normalizeDir(s.folder);
    const name = String(s.name || "").trim() || projectLabel(folder, homeDir).name;
    const matchedDir = Boolean(sessionDir && folder && isDirMatch(sessionDir, folder, homeDir));
    out.push({
      id: s.id,
      name,
      folder,
      machine: wantMachine,
      groupName: String(groupName || "").trim(),
      active: Boolean(s.active),
      matchedDir,
      isCreateNew: false,
    });
  };

  const root = Array.isArray(foldersModel?.root) ? foldersModel.root : [];
  for (let i = 0; i < root.length; i++) {
    const entry = root[i];
    if (typeof entry === "string") {
      const sp = byId.get(entry);
      if (sp) pushSpace(sp, "");
    } else if (entry && typeof entry === "object" && normalizeMachine(entry.on) === wantMachine) {
      const gName = String(entry.name || "").trim();
      const ids = Array.isArray(entry.spaces) ? entry.spaces : [];
      for (let j = 0; j < ids.length; j++) {
        const sp = byId.get(ids[j]);
        if (sp) pushSpace(sp, gName);
      }
    }
  }
  for (let i = 0; i < matchingSpaces.length; i++) {
    pushSpace(matchingSpaces[i], "");
  }
  return out;
}

// Default target Space selection priority:
// 0) Recorded origin Space (if still present in spaceItems),
// 1) Active Space matching session dir, 2) First Space matching session dir,
// 3) Currently active Space, 4) First Space, 5) "__NEW__".
export function pickDefaultTargetSpaceId(spaceItems = [], originSpaceId = null) {
  const list = Array.isArray(spaceItems) ? spaceItems : [];
  if (originSpaceId) {
    const orig = list.find((x) => x && x.id === originSpaceId);
    if (orig) return orig.id;
  }
  const matchedActive = list.find((x) => x && x.matchedDir && x.active);
  if (matchedActive) return matchedActive.id;
  const matched = list.find((x) => x && x.matchedDir);
  if (matched) return matched.id;
  const active = list.find((x) => x && x.active);
  if (active) return active.id;
  return list[0]?.id || "__NEW__";
}

const FORBIDDEN_ORIGIN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function cleanOriginSpaceId(val) {
  return typeof val === "string" ? val.trim() : "";
}

// Build O(1) lookup from spaceId -> { spaceId, spaceName, folderId, folderName, machine }
// using live spaces() + shared("space.folders"), scoped strictly by machine.
export function buildSpaceOriginLookup(spacesList = [], foldersModel = null, homeDir = "") {
  const folderByMachineSpace = new Map();
  const root = Array.isArray(foldersModel?.root) ? foldersModel.root : [];
  for (let i = 0; i < root.length; i++) {
    const entry = root[i];
    if (!entry || typeof entry !== "object") continue;
    const fMachine = normalizeMachine(entry.on);
    const fId = typeof entry.id === "string" ? entry.id.trim() : "";
    const fName = typeof entry.name === "string" ? entry.name.trim() : "";
    const ids = Array.isArray(entry.spaces) ? entry.spaces : [];
    for (let j = 0; j < ids.length; j++) {
      if (typeof ids[j] !== "string") continue;
      const sid = ids[j].trim();
      if (!sid) continue;
      const mKey = `${fMachine}\0${sid}`;
      if (!folderByMachineSpace.has(mKey)) {
        folderByMachineSpace.set(mKey, { folderId: fId, folderName: fName });
      }
    }
  }
  const byId = new Map();
  for (let i = 0; i < (spacesList?.length ?? 0); i++) {
    const sp = spacesList[i];
    if (!sp || typeof sp.id !== "string") continue;
    const sid = sp.id.trim();
    if (!sid) continue;
    const machine = normalizeMachine(sp.machine);
    const dir = normalizeDir(sp.folder);
    const spaceName = String(sp.name || "").trim() || projectLabel(dir, homeDir).name || sid;
    const f = folderByMachineSpace.get(`${machine}\0${sid}`) || null;
    byId.set(sid, {
      spaceId: sid,
      spaceName,
      folderId: f?.folderId || "",
      folderName: f?.folderName || "",
      machine,
    });
  }
  return byId;
}

// Capture origin Space + sidebar Folder for live sessions.
// Invariant (Origin-Pinned):
// - If a session has NO valid recorded origin yet, capture its current live Space & Folder.
// - If a session ALREADY has a valid recorded origin A, NEVER overwrite A with a different Space B
//   (prevents accidental wrong-Space restores from corrupting the remembered origin).
// - If A still exists in live spaces, keep A's display snapshot (spaceName/folderId/folderName) fresh.
export function captureLiveSessionOrigins({
  sessions = [],
  spaceIdBySessionId = null,
  spacesList = [],
  foldersModel = null,
  existingOrigins = {},
  homeDir = "",
  nowMs = Date.now(),
} = {}) {
  const prev = existingOrigins && typeof existingOrigins === "object" ? existingOrigins : {};
  const next = {};
  let changed = false;
  const lookup = buildSpaceOriginLookup(spacesList, foldersModel, homeDir);

  // 1) Copy valid entries safely (skipping prototype keys) and keep live display names/folders fresh
  for (const k of Object.keys(prev)) {
    if (FORBIDDEN_ORIGIN_KEYS.has(k)) continue;
    const rec = prev[k];
    const sid = cleanOriginSpaceId(rec?.spaceId);
    if (!rec || typeof rec !== "object" || !sid) continue;
    const liveSp = lookup.get(sid);
    if (
      liveSp
      && (
        rec.spaceId !== sid
        || rec.spaceName !== liveSp.spaceName
        || (rec.folderId || "") !== liveSp.folderId
        || (rec.folderName || "") !== liveSp.folderName
      )
    ) {
      next[k] = {
        ...rec,
        spaceId: sid,
        spaceName: liveSp.spaceName,
        folderId: liveSp.folderId,
        folderName: liveSp.folderName,
      };
      changed = true;
    } else {
      next[k] = rec.spaceId === sid ? rec : { ...rec, spaceId: sid };
    }
  }

  // 2) Record first-seen origin for live persisted sessions that have no valid origin yet
  if (spaceIdBySessionId instanceof Map && spaceIdBySessionId.size > 0) {
    for (let i = 0; i < (sessions?.length ?? 0); i++) {
      const s = sessions[i];
      if (!s || !s.id || s._liveOnly) continue;
      const itemKey = sessionItemKey(s);
      if (!itemKey || FORBIDDEN_ORIGIN_KEYS.has(itemKey) || cleanOriginSpaceId(next[itemKey]?.spaceId)) continue;
      const lk = liveSessionKey(s.machine, s.id);
      const sid = spaceIdBySessionId.get(lk) || (!normalizeMachine(s.machine) ? spaceIdBySessionId.get(s.id) : null);
      if (!sid) continue;
      const info = lookup.get(sid);
      if (!info) continue;
      next[itemKey] = {
        spaceId: info.spaceId,
        spaceName: info.spaceName,
        folderId: info.folderId,
        folderName: info.folderName,
        machine: info.machine,
        recordedAt: nowMs,
      };
      changed = true;
    }
  }

  return { origins: next, changed };
}

// Record origin Space for a session (write-once unless force=true for explicit user re-home).
export function recordSessionOrigin({
  session,
  spaceId,
  spacesList = [],
  foldersModel = null,
  existingOrigins = {},
  homeDir = "",
  nowMs = Date.now(),
  force = false,
} = {}) {
  const prev = existingOrigins && typeof existingOrigins === "object" ? existingOrigins : {};
  const cleanSid = cleanOriginSpaceId(spaceId);
  if (!session || !session.id || session._liveOnly || !cleanSid || cleanSid === "__NEW__") {
    return { origins: prev, changed: false };
  }
  const key = sessionItemKey(session);
  if (!key || FORBIDDEN_ORIGIN_KEYS.has(key)) return { origins: prev, changed: false };
  if (!force && cleanOriginSpaceId(prev[key]?.spaceId)) {
    return { origins: prev, changed: false };
  }
  const lookup = buildSpaceOriginLookup(spacesList, foldersModel, homeDir);
  const info = lookup.get(cleanSid);
  if (!info) return { origins: prev, changed: false };
  const cur = prev[key];
  if (
    cur
    && cleanOriginSpaceId(cur.spaceId) === info.spaceId
    && cur.spaceName === info.spaceName
    && (cur.folderId || "") === info.folderId
    && (cur.folderName || "") === info.folderName
  ) {
    return { origins: prev, changed: false };
  }
  return {
    origins: {
      ...prev,
      [key]: {
        spaceId: info.spaceId,
        spaceName: info.spaceName,
        folderId: info.folderId,
        folderName: info.folderName,
        machine: info.machine,
        recordedAt: nowMs,
      },
    },
    changed: true,
  };
}

// Resolve a recorded origin into live display state for the detail recovery card.
export function resolveSessionOriginView(origin, spacesList = [], foldersModel = null, homeDir = "") {
  const sid = cleanOriginSpaceId(origin?.spaceId);
  if (!origin || typeof origin !== "object" || !sid) {
    return { recorded: false, exists: false, spaceId: "", spaceName: "", folderName: "", label: "" };
  }
  const lookup = buildSpaceOriginLookup(spacesList, foldersModel, homeDir);
  const live = lookup.get(sid) || null;
  const spaceName = live ? live.spaceName : (String(origin.spaceName || "").trim() || sid);
  const folderName = live ? live.folderName : String(origin.folderName || "").trim();
  const label = folderName ? `${folderName} / ${spaceName}` : spaceName;
  return {
    recorded: true,
    exists: Boolean(live),
    spaceId: sid,
    spaceName,
    folderName,
    label,
  };
}

// Group ordered Space picker items by their left-sidebar folder name while preserving 100% of items.
export function groupSpacePickerItems(spaceItems = []) {
  const list = Array.isArray(spaceItems) ? spaceItems : [];
  if (!list.length) return [];
  const hasAnyGroup = list.some((x) => Boolean(x?.groupName));
  if (!hasAnyGroup) return [{ group: "", items: list }];
  const groups = [];
  const byName = new Map();
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item) continue;
    const gName = item.groupName || "独立 Space";
    let g = byName.get(gName);
    if (!g) {
      g = { group: gName, items: [] };
      byName.set(gName, g);
      groups.push(g);
    }
    g.items.push(item);
  }
  return groups;
}

// Collect all sessions belonging to a set/list of project directories (for single/batch project deletion).
export function collectSessionsForProjects(projectDirs, sessions = []) {
  const dirSet = new Set();
  const src = projectDirs instanceof Set ? [...projectDirs] : (Array.isArray(projectDirs) ? projectDirs : []);
  for (let i = 0; i < src.length; i++) {
    const d = normalizeDir(src[i]);
    if (d) dirSet.add(d);
  }
  if (!dirSet.size || !Array.isArray(sessions)) return [];
  const out = [];
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    if (!s || !s.id) continue;
    const norm = s._normDir || normalizeDir(s.directory) || "(Unknown)";
    if (dirSet.has(norm)) out.push(s);
  }
  return out;
}

// Responsive 3-pane layout calculator with safe dynamic clamping for draggable left/right splitters.
export function computeSessionLayout(wide, wantLeftW = null, wantDetailW = null) {
  const w = Number.isFinite(wide) && wide > 0 ? wide : 0;
  const isWide = w >= 760;
  const isThreePane = w >= 1040;
  const DEFAULT_LEFT = 240;
  const MIN_LEFT = 180;
  const MAX_LEFT = 420;
  const DEFAULT_DETAIL = 380;
  const MIN_DETAIL = 300;
  const MAX_DETAIL = 640;
  const MIN_CENTER = 280;

  let leftWidth = Number.isFinite(wantLeftW) && wantLeftW > 0 ? Math.round(wantLeftW) : DEFAULT_LEFT;
  let detailWidth = Number.isFinite(wantDetailW) && wantDetailW > 0 ? Math.round(wantDetailW) : DEFAULT_DETAIL;

  leftWidth = Math.max(MIN_LEFT, Math.min(MAX_LEFT, leftWidth));
  detailWidth = Math.max(MIN_DETAIL, Math.min(MAX_DETAIL, detailWidth));

  if (isThreePane) {
    const maxBudget = Math.max(MIN_LEFT + MIN_DETAIL, w - MIN_CENTER);
    if (leftWidth + detailWidth > maxBudget) {
      const excess = leftWidth + detailWidth - maxBudget;
      const trimDetail = Math.min(excess, Math.max(0, detailWidth - MIN_DETAIL));
      detailWidth -= trimDetail;
      const rem = excess - trimDetail;
      if (rem > 0) leftWidth = Math.max(MIN_LEFT, leftWidth - rem);
    }
  } else if (isWide) {
    leftWidth = Math.min(leftWidth, Math.max(MIN_LEFT, w - MIN_CENTER));
  }

  const centerWidth = isThreePane
    ? Math.max(0, w - leftWidth - detailWidth)
    : (isWide ? Math.max(0, w - leftWidth) : w);

  return { isWide, isThreePane, leftWidth, detailWidth, centerWidth };
}

function cleanTurnSnippet(raw, maxLen = 320) {
  let s = String(raw ?? "");
  if (!s) return "";
  // Extract inner <USER_REQUEST> when present (Antigravity transcript wrapper)
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(s);
  if (reqMatch?.[1]) s = reqMatch[1];
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, "");
  s = s.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, " ");
  s = s.replace(/<local-command-[^>]*>[\s\S]*?<\/local-command-[^>]*>/gi, " ");
  s = s.replace(/<command-(?:name|message|args)>[\s\S]*?<\/command-(?:name|message|args)>/gi, " ");
  s = s.replace(/\[\$[A-Za-z0-9_.-]+\]\([^)]*\)/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  if (!s || s.startsWith("<SYSTEM_MESSAGE>") || s.startsWith("<CONTEXT_SUMMARY>")) return "";
  if (/^(?:#\s*AGENTS\.md|<permissions\s+instructions>|<INSTRUCTIONS>|<user_instructions>)/i.test(s)) return "";
  if (isSlashControlCommand(s)) return "";
  return s.length > maxLen ? s.slice(0, maxLen - 1).trimEnd() + "…" : s;
}

// Pure, bounded-slice conversation turn extractor for Antigravity, Claude, and Codex JSONL transcripts.
export function extractPreviewTurnsFromLines(agent, rawText, maxTurns = 6) {
  const a = String(agent || "").toLowerCase();
  const text = String(rawText ?? "");
  const turns = [];
  let firstPrompt = "";
  let model = "";
  let start = 0;
  const len = text.length;

  const pushTurn = (role, txt) => {
    const cleaned = cleanTurnSnippet(txt, 320);
    if (!cleaned) return;
    if (role === "user" && !firstPrompt) firstPrompt = cleaned;
    const prev = turns[turns.length - 1];
    if (prev && prev.role === role && prev.text === cleaned) return;
    turns.push({ role, text: cleaned });
  };

  while (start < len) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = len;
    const line = text.slice(start, end);
    start = end + 1;
    if (line.length < 2 || line.charCodeAt(0) !== 123 /* '{' */) continue;

    if (a === "antigravity") {
      if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
          pushTurn("user", obj.content);
        } else if (obj.type === "PLANNER_RESPONSE") {
          if (obj.model && !model) model = String(obj.model);
          if (typeof obj.content === "string" && obj.content.trim()) pushTurn("assistant", obj.content);
        }
      } catch {}
    } else if (a === "claude") {
      if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.type === "user" && !obj.isMeta && obj.message?.content) {
          const c = obj.message.content;
          let txt = "";
          if (typeof c === "string") txt = c;
          else if (Array.isArray(c)) {
            const tb = c.find((b) => b?.type === "text" && b.text);
            if (tb) txt = String(tb.text);
          }
          if (txt && !txt.trim().startsWith("<")) pushTurn("user", txt);
        } else if (obj.type === "assistant" && obj.message?.content) {
          if (obj.message.model && !model) model = String(obj.message.model);
          const c = obj.message.content;
          const txt = typeof c === "string"
            ? c
            : (Array.isArray(c) ? c.filter((b) => b?.type === "text" && b.text).map((b) => String(b.text)).join(" ") : "");
          if (txt.trim()) pushTurn("assistant", txt);
        }
      } catch {}
    } else if (a === "codex") {
      if (!line.includes('"user_message"') && !line.includes('"role":"user"') && !line.includes('"role":"assistant"') && !line.includes('"model"')) continue;
      try {
        const obj = JSON.parse(line);
        if (!model && obj.payload?.model) model = String(obj.payload.model);
        if (obj.type === "event_msg" && obj.payload?.type === "user_message" && obj.payload?.message) {
          pushTurn("user", obj.payload.message);
        } else if (obj.type === "response_item" && obj.payload?.role === "user" && obj.payload?.content) {
          const c = obj.payload.content;
          const parts = Array.isArray(c)
            ? c.map((b) => (b && (b.type === "input_text" || b.type === "text") && b.text ? String(b.text) : "")).filter(Boolean)
            : (typeof c === "string" ? [c] : []);
          for (let j = 0; j < parts.length; j++) {
            const cleaned = cleanTurnSnippet(parts[j], 320);
            if (cleaned) { pushTurn("user", cleaned); break; }
          }
        } else if (obj.type === "response_item" && obj.payload?.type === "message" && obj.payload?.role === "assistant" && obj.payload?.content) {
          const c = obj.payload.content;
          const txt = Array.isArray(c)
            ? c.filter((b) => b && (b.type === "output_text" || b.type === "text") && b.text).map((b) => String(b.text)).join(" ")
            : (typeof c === "string" ? c : "");
          if (txt.trim()) pushTurn("assistant", txt);
        }
      } catch {}
    }
  }

  const limit = Math.max(1, Number(maxTurns) || 6);
  return {
    firstPrompt,
    recentTurns: turns.length > limit ? turns.slice(-limit) : turns,
    model,
  };
}

// Rule B + explicit manual Space target resolution:
// 1) If already live in a terminal -> jump to that terminal, whatever Space was picked: a second copy would write to the same session.
// 2) If targetSpaceId === "__NEW__" -> create a new local Space at session folder.
// 3) If targetSpaceId matches a local Space -> restore into that exact Space with session's original folder.
// 4) Otherwise restore into the currently selected local Space on the left sidebar with session's original folder.
export function resolveRestoreTarget({
  session,
  spacesList = [],
  liveTerm = null,
  homeDir = "",
  targetSpaceId = null,
} = {}) {
  if (liveTerm) return { action: "jump", terminal: liveTerm };
  const wantMachine = normalizeMachine(session?.machine);
  const dir = normalizeDir(session?.directory) || normalizeDir(homeDir) || "/";
  const name = resolveSessionTitle(session).slice(0, 44);
  if (targetSpaceId === "__NEW__") {
    return wantMachine
      ? { action: "space.new", machine: wantMachine, folder: dir, tab: name }
      : { action: "space.new", folder: dir, tab: name };
  }
  const matchingSpaces = (Array.isArray(spacesList) ? spacesList : []).filter(
    (s) => s && normalizeMachine(s.machine) === wantMachine,
  );
  if (targetSpaceId) {
    const picked = matchingSpaces.find((s) => s.id === targetSpaceId);
    if (picked) {
      return wantMachine
        ? { action: "tab.new", machine: wantMachine, spaceId: picked.id, folder: dir, name }
        : { action: "tab.new", spaceId: picked.id, folder: dir, name };
    }
  }
  const activeSpace = matchingSpaces.find((s) => s.active) || matchingSpaces[0] || null;
  if (activeSpace) {
    return wantMachine
      ? { action: "tab.new", machine: wantMachine, spaceId: activeSpace.id, folder: dir, name }
      : { action: "tab.new", spaceId: activeSpace.id, folder: dir, name };
  }
  return wantMachine
    ? { action: "space.new", machine: wantMachine, folder: dir, tab: name }
    : { action: "space.new", folder: dir, tab: name };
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
    if (!t || (t.state && t.state !== "live") || isConfirmedShell(t)) continue;
    const tm = extractTerminalMachine(t);
    const setLive = (rawId) => {
      const k = liveSessionKey(tm, rawId);
      if (!live.has(k)) live.set(k, t);
    };
    const matchKnown = (rawId) => {
      if (!knownSet) return true;
      const lk = liveSessionKey(tm, rawId);
      return knownSet.has(lk) || (!tm && knownSet.has(rawId));
    };
    const front = Array.isArray(t.foreground?.argv) ? t.foreground.argv : null;
    const argv = Array.isArray(t.argv) ? t.argv : null;
    const checkArgv = (arr) => {
      let matched = false;
      if (!arr || !arr.length) return false;
      const hasFork = arr.includes("--fork-session");
      const checkTokens = (tokens) => {
        if (knownSet) {
          for (let j = 0; j < tokens.length; j++) {
            const tok = String(tokens[j] ?? "");
            if (!tok) continue;
            if (matchKnown(tok)) {
              if (hasFork && j > 0 && tokens[j - 1] === "--resume") continue;
              setLive(tok);
              matched = true;
            } else {
              const eq = tok.indexOf("=");
              if (eq > 0) {
                const val = tok.slice(eq + 1);
                if (matchKnown(val)) { setLive(val); matched = true; }
              }
            }
          }
          return;
        }
        for (let j = 0; j < tokens.length; j++) {
          const cur = String(tokens[j] ?? "");
          if ((cur === "--resume" || cur === "--conversation" || cur === "--session" || cur === "resume" || cur === "-r") && tokens[j + 1]) {
            const id = String(tokens[j + 1]);
            if (!(cur === "--resume" && hasFork)) { setLive(id); matched = true; }
          } else if (cur.startsWith("--resume=") || cur.startsWith("--conversation=") || cur.startsWith("--session=")) {
            const val = cur.slice(cur.indexOf("=") + 1);
            if (val) { setLive(val); matched = true; }
          }
        }
      };
      checkTokens(arr);
      // Also inspect embedded `-c` / `-ilc` / `-lic` / `-Command` launch strings (e.g. while shell is starting up
      // or when an agent like Pi scrubs foreground.argv or is running a child tool subprocess).
      if (!matched) {
        for (let j = 0; j < arr.length; j++) {
          const s = String(arr[j] ?? "");
          if (!s.includes(" ")) continue;
          const words = s.split(/[\s;'"]+/).filter(Boolean);
          if (words.length >= 2) checkTokens(words);
        }
      }
      return matched;
    };
    const frontMatched = checkArgv(front);
    if (!frontMatched && ((t.program && t.program.shell === false) || (argv && argv.length > 2))) {
      checkArgv(argv);
    }
  }
  return live;
}

const AGENT_ALIASES = {
  agy: "antigravity",
  "antigravity-cli": "antigravity",
  antigravity: "antigravity",
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  gemini: "gemini",
  cursor: "cursor",
  pi: "pi",
  kimi: "kimi",
  "kiro-cli": "kiro-cli",
  kiro: "kiro-cli",
  goose: "goose",
  grok: "grok",
  "copilot-cli": "copilot-cli",
  crush: "crush",
  vibe: "vibe",
};

// Infer canonical Agent CLI id from a live Herdr terminal object.
// By default returns null for bare shells or remote-machine terminals; pass { allowRemote: true } for multi-machine mode.
export function inferAgentFromTerminal(term, { allowRemote = false } = {}) {
  if (!term || (term.state && term.state !== "live")) return null;
  const addr = String(term.address ?? term.id ?? "");
  if (!allowRemote && (term.machine || addr.includes("/"))) return null;
  if (isConfirmedShell(term)) return null;
  const statusApp = typeof term.status === "object" ? term.status?.app : "";
  const cands = [
    term.program?.key,
    term.agent,
    statusApp,
    term.program?.name,
    Array.isArray(term.foreground?.argv) ? term.foreground.argv[0] : "",
    Array.isArray(term.argv) ? term.argv[0] : "",
  ];
  for (let i = 0; i < cands.length; i++) {
    const raw = String(cands[i] ?? "").trim();
    if (!raw) continue;
    const base = normShellBin(raw);
    if (!base || SHELL_NAMES.has(base)) continue;
    if (AGENT_ALIASES[base]) return AGENT_ALIASES[base];
    if (term.program?.agent && AGENT_META[base]) return base;
  }
  const wrapped = parseResumeFromArgv(term.foreground?.argv);
  if (wrapped?.argv?.[0]) {
    const base = normShellBin(wrapped.argv[0]);
    if (AGENT_ALIASES[base]) return AGENT_ALIASES[base];
    if (AGENT_META[base]) return base;
  }
  return null;
}

export function terminalStatusState(term) {
  if (!term) return "";
  const raw = typeof term.status === "string" ? term.status : term.status?.state;
  return String(raw ?? "").trim().toLowerCase();
}

export function isTerminalBusy(term) {
  const st = terminalStatusState(term);
  return st === "working" || st === "blocked" || st === "running" || st === "busy";
}

function normShellBin(raw) {
  return String(raw ?? "").trim().split(/[\\/]/).pop().replace(/^-/, "").replace(/\.exe$/i, "").toLowerCase();
}

export function isLiveBackAtShell(info) {
  if (!info || info.state !== "live") return false;
  const fgName = normShellBin(info.foreground?.name ?? "");
  if (fgName && SHELL_NAMES.has(fgName)) {
    const sameRoot = Boolean(info.foreground?.pid && info.pid && info.foreground.pid === info.pid);
    if (sameRoot) return true;
    // Reject non-interactive child command shells (`zsh -ilc "agy ..."`, `sh -c "..."`, `bash -c ...`).
    const fgArgs = Array.isArray(info.foreground?.argv) ? info.foreground.argv.slice(1).map(String) : [];
    const hasExecFlag = fgArgs.some((a) => /^-[ilf]*c$/i.test(a) || /^-(?:command|c)$/i.test(a));
    return !hasExecFlag;
  }
  if (!fgName && !info.status) return true;
  const argv0 = normShellBin((info.argv ?? [])[0] ?? "");
  if (info.foreground?.pid && info.pid && info.foreground.pid === info.pid && SHELL_NAMES.has(argv0)) return true;
  return false;
}

export function isSafeReconnectShellAgent(info, { allowRemote = false } = {}) {
  if (!info || info.state !== "live") return false;
  const addr = String(info.address ?? info.id ?? "");
  if (!allowRemote && (info.machine || addr.includes("/"))) return false;
  if (info.program?.shell === false) return false;
  const argv0 = String((info.argv ?? [])[0] ?? "").split("/").pop().replace(/^-/, "").toLowerCase();
  if (!SHELL_NAMES.has(argv0)) return false;
  if (info.foreground?.pid && info.pid && info.foreground.pid === info.pid) return false;
  const fgName = String(info.foreground?.name ?? "").trim().toLowerCase();
  if (!fgName || SHELL_NAMES.has(fgName)) return false;
  return Boolean(AGENT_ALIASES[fgName] || AGENT_META[fgName] || info.status);
}

export function canReconnectLiveTerminal(termInfo, session, { allowRemote = false } = {}) {
  if (!termInfo || termInfo.state !== "live") {
    return { ok: false, code: "not-live", reason: "目标终端未运行或已关闭" };
  }
  const termMachine = extractTerminalMachine(termInfo);
  if (!allowRemote && termMachine) {
    return { ok: false, code: "remote", reason: "暂不支持对远端主机终端执行自动重连" };
  }
  if (allowRemote && termMachine && normalizeMachine(session?.machine) && termMachine !== normalizeMachine(session?.machine)) {
    return { ok: false, code: "remote", reason: "终端所属设备与会话不一致，已中止重连" };
  }
  if (!session || session._liveOnly || !shellJoin(session.resume_command)) {
    return { ok: false, code: "no-resume-command", reason: "该会话尚未生成可恢复命令，请先发送一条消息后再试" };
  }
  if (isTerminalBusy(termInfo)) {
    return { ok: false, code: "busy", reason: "该会话正在执行任务，为防打断已跳过重连，请等空闲后再试" };
  }
  if (isLiveBackAtShell(termInfo)) {
    return { ok: false, code: "already-shell", reason: "该终端已退回 Shell，可直接手动执行恢复命令" };
  }
  if (!isSafeReconnectShellAgent(termInfo, { allowRemote })) {
    return { ok: false, code: "not-shell-wrapped", reason: "该终端非 Shell 包装启动，为防止关闭标签页已跳过自动重连，请手动重开" };
  }
  return { ok: true, code: "ok", reason: "" };
}

export function buildInPlaceReconnectCommand(resumeCommand, directory = "", currentCwd = "") {
  const cmd = shellJoin(resumeCommand);
  if (!cmd) return "";
  const dir = normalizeDir(directory);
  const cur = normalizeDir(currentCwd);
  if (dir && dir !== "(Unknown)" && dir !== cur) {
    return `cd ${shellQuote(dir)} && ${cmd}`;
  }
  return cmd;
}

function stripTabSpaceSuffix(rawTitle) {
  const s = String(rawTitle ?? "").trim();
  if (!s) return "";
  const idx = s.lastIndexOf(" | ");
  return idx > 2 ? s.slice(0, idx).trim() : s;
}

export function collectCandidateTitles(session) {
  const out = [];
  const seen = new Set();
  const push = (raw, isPreview = false) => {
    const cleaned = cleanSessionTitle(raw || "", "").toLowerCase();
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push({ text: cleaned, isPreview });
  };
  if (session) {
    push(session.db_title, false);
    push(session.title, false);
    push(session.original_title, false);
    push(session.preview, true);
  }
  return out;
}

// Decide whether background O(1) session-index refresh should run from the 5s timer.
export function shouldAutoRefreshSessions({
  prepared = [],
  liveMap = null,
  cacheTs = 0,
  nowMs = Date.now(),
  swrMs = 15000,
  fpChanged = false,
} = {}) {
  const age = nowMs - (Number(cacheTs) || 0);
  if (Array.isArray(prepared) && liveMap instanceof Map && age >= 3000) {
    for (let i = 0; i < prepared.length; i++) {
      const s = prepared[i];
      if (!s?._liveOnly) continue;
      const lk = liveSessionKey(s.machine, s.id);
      const term = liveMap.get(lk) || (!normalizeMachine(s.machine) ? liveMap.get(s.id) : null);
      if (term && Number(term.turn) > 0) {
        return { refresh: true, force: false, reason: "unresolved-live-turn" };
      }
    }
  }
  if (fpChanged && age >= swrMs) {
    return { refresh: true, force: false, reason: "terminal-changed" };
  }
  if (age >= 60000) {
    return { refresh: true, force: false, reason: "periodic" };
  }
  return { refresh: false, force: false, reason: "fresh" };
}

// Reconcile ALL live Herdr Agent terminals against persisted sessions:
//   Pass 0:   the process itself, for sessions that say which one they run in (`running_pid`)
//   Pass 1:   exact argv ID match (--resume / --conversation / --session)
//   Pass 1.5: sticky pinnedLinks preservation (renaming a session/tab NEVER detaches a live terminal)
//   Pass 2:   1-to-1 multi-candidate title & timestamp-proximity match for bare CLI sessions
//   Pass 3:   synthesize live-only entries for brand-new unpersisted sessions (e.g. turn:0 before disk flush)
export function reconcileLiveTerminals({
  sessions = [],
  terminalsList = [],
  panesList = [],
  spacesList = [],
  homeDir = "",
  nowMs = Date.now(),
  includeRemote = false,
  pinnedLinks = null,
  seenPids = null,
  optimisticTabTitles = null,
} = {}) {
  const list = Array.isArray(sessions) ? sessions.slice() : [];
  const terms = Array.isArray(terminalsList) ? terminalsList.filter(t => !isConfirmedShell(t)) : [];
  const knownKeys = new Set();
  const sessionByLiveKey = new Map();
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (s?.id) {
      const lk = liveSessionKey(s.machine, s.id);
      knownKeys.add(lk);
      if (!sessionByLiveKey.has(lk)) sessionByLiveKey.set(lk, s);
    }
  }

  const paneByTerm = new Map();
  for (let i = 0; i < (panesList?.length ?? 0); i++) {
    const p = panesList[i];
    if (p?.terminal) paneByTerm.set(String(p.terminal), p);
  }
  const tabById = new Map();
  const spaceIdByTabId = new Map();
  for (let i = 0; i < (spacesList?.length ?? 0); i++) {
    const sp = spacesList[i];
    for (let j = 0; j < (sp?.tabs?.length ?? 0); j++) {
      const tb = sp.tabs[j];
      if (!tb?.id) continue;
      let eff = tb;
      if (optimisticTabTitles instanceof Map) {
        const opt = optimisticTabTitles.get(tb.id);
        if (opt && (nowMs - (Number(opt.at) || 0)) < 10000) {
          eff = { ...tb, name: opt.name, named: Boolean(opt.name) };
        }
      }
      tabById.set(tb.id, eff);
      if (sp?.id) spaceIdByTabId.set(tb.id, String(sp.id));
    }
  }

  const liveMap = new Map();
  const liveTabTitles = new Map();
  const tabIdBySessionId = new Map();
  const spaceIdBySessionId = new Map();
  const matchedAddrs = new Set();
  const claimedKeys = new Set();
  const liveAddrs = new Set();
  for (let i = 0; i < terms.length; i++) {
    const t = terms[i];
    if (!t || (t.state && t.state !== "live")) continue;
    const addr = String(t.address ?? t.id ?? "");
    if (addr) liveAddrs.add(addr);
  }

  const linkTerm = (liveKey, term, { persistPin = true } = {}) => {
    const addr = String(term.address ?? term.id ?? "");
    if (!liveMap.has(liveKey)) liveMap.set(liveKey, term);
    if (addr) matchedAddrs.add(addr);
    claimedKeys.add(liveKey);
    if (persistPin && pinnedLinks instanceof Map && addr && !liveKey.endsWith(`live:${addr}`) && !liveKey.startsWith("live:")) {
      pinnedLinks.set(addr, liveKey);
    }
    const pane = paneByTerm.get(addr);
    const tb = pane ? tabById.get(pane.tab) : null;
    if (tb?.id) {
      let arr = tabIdBySessionId.get(liveKey);
      if (!arr) { arr = []; tabIdBySessionId.set(liveKey, arr); }
      if (!arr.includes(tb.id)) arr.push(tb.id);
      if (tb.named && tb.name && !liveTabTitles.has(liveKey)) liveTabTitles.set(liveKey, tb.name);
      const sid = spaceIdByTabId.get(tb.id);
      if (sid && !spaceIdBySessionId.has(liveKey)) spaceIdBySessionId.set(liveKey, sid);
    }
    if (!spaceIdBySessionId.has(liveKey) && term.labels?.["herdr.space"]) {
      spaceIdBySessionId.set(liveKey, String(term.labels["herdr.space"]));
    }
  };

  // Pass 0: the process itself. It stays right when another session was opened inside the agent, where the argv does not.
  const byPid = new Map(list.filter((s) => s?.running_pid).map((s) => [`${normalizeMachine(s.machine)}\0${s.running_pid}`, s]));
  for (const t of byPid.size ? terms : []) {
    if (!t || (t.state && t.state !== "live")) continue;
    const tm = extractTerminalMachine(t);
    const s = byPid.get(`${tm}\0${t.foreground?.pid}`);
    if (s && (includeRemote || !tm)) linkTerm(liveSessionKey(tm, s.id), t);
  }

  // Pass 1: exact argv ID match (per-machine isolated via liveSessionKey)
  const exactMap = detectLiveSessionIds(terms, knownKeys);
  for (const [lk, term] of exactMap.entries()) {
    const tm = extractTerminalMachine(term);
    if (!includeRemote && tm) continue;
    if (matchedAddrs.has(String(term.address ?? term.id ?? ""))) continue;
    linkTerm(lk, term);
  }

  // Pass 1.5: sticky pinnedLinks preservation (renaming a session or tab NEVER detaches its live terminal)
  if (pinnedLinks instanceof Map && pinnedLinks.size > 0) {
    for (let i = 0; i < terms.length; i++) {
      const t = terms[i];
      if (!t || (t.state && t.state !== "live")) continue;
      const addr = String(t.address ?? t.id ?? "");
      if (!addr || matchedAddrs.has(addr)) continue;
      const tm = extractTerminalMachine(t);
      if (!includeRemote && tm) continue;
      const prevLk = pinnedLinks.get(addr);
      if (!prevLk || claimedKeys.has(prevLk)) continue;
      const s = sessionByLiveKey.get(prevLk);
      if (!s || s._liveOnly || s.archived || s.hidden) continue;
      const agent = inferAgentFromTerminal(t, { allowRemote: includeRemote });
      if (!agent) continue;
      if (normalizeMachine(s.machine) !== tm) continue;
      if (String(s.agent || "").toLowerCase() !== agent) continue;
      linkTerm(prevLk, t);
    }
  }

  // Pass 2 & Pass 3: freshly launched Agent terminals without explicit session ID in argv
  const unmatchedAgentTerms = [];
  for (let i = 0; i < terms.length; i++) {
    const t = terms[i];
    if (!t || (t.state && t.state !== "live")) continue;
    const addr = String(t.address ?? t.id ?? "");
    if (!addr || matchedAddrs.has(addr)) continue;
    const tm = extractTerminalMachine(t);
    if (!includeRemote && tm) continue;
    const agent = inferAgentFromTerminal(t, { allowRemote: includeRemote });
    if (!agent) continue;
    const pane = paneByTerm.get(addr);
    const tb = pane ? tabById.get(pane.tab) : null;
    const normCwd = normalizeDir(pane?.cwd || t.cwd || "");
    const rawTabTitle = tb?.named && tb.name ? tb.name : "";
    const rawTermTitle = pane?.title || t.title || "";
    const cleanTabTitle = cleanSessionTitle(stripTabSpaceSuffix(rawTabTitle), "");
    const cleanTermTitle = cleanSessionTitle(stripTabSpaceSuffix(rawTermTitle), "");
    const cleanLiveTitle = cleanTabTitle || cleanTermTitle;
    const liveTitles = [];
    for (const cand of [cleanTermTitle, cleanTabTitle]) {
      const low = cand.toLowerCase();
      if (low && !liveTitles.includes(low)) liveTitles.push(low);
    }
    // Folder and time alone are a guess, and a session called running can only be jumped to. So the guess never falls on
    // one this terminal cannot be running: it names another, nothing was said in it yet, or it opened after that one went quiet.
    const argv = (t.foreground?.argv ?? t.argv ?? []).map(String);
    const guessFrom = parseResumeFromArgv(argv) ? Infinity
      : argv.some((a) => /^(-c|--continue|-r|--resume|resume)$/.test(a)) ? 0
      : t.turn === 0 ? Infinity : Number(t.created_ms) || 0;
    unmatchedAgentTerms.push({ term: t, addr, machine: tm, agent, pane, tb, normCwd, cleanLiveTitle, rawTabTitle, liveTitles, guessFrom });
  }

  const SIX_HOURS_MS = 6 * 3600 * 1000;
  const TWO_MINUTES_MS = 2 * 60 * 1000;
  for (let i = 0; i < unmatchedAgentTerms.length; i++) {
    const u = unmatchedAgentTerms[i];
    const termRefMs = Number(u.term.status_ms) || Number(u.term.created_ms) || 0;
    let bestMatch = null;
    let bestScore = -1;

    for (let j = 0; j < list.length; j++) {
      const s = list[j];
      if (!s?.id || s.archived || s.hidden || s.is_subagent) continue;
      const sm = normalizeMachine(s.machine);
      if (sm !== u.machine) continue;
      const lk = liveSessionKey(sm, s.id);
      if (claimedKeys.has(lk)) continue;
      if (String(s.agent || "").toLowerCase() !== u.agent) continue;
      const sDir = normalizeDir(s.directory || "");
      const exactDir = Boolean(u.normCwd && sDir && u.normCwd === sDir);
      const relatedDir = exactDir || Boolean(u.normCwd && sDir && (isDirMatch(sDir, u.normCwd, homeDir) || isDirMatch(u.normCwd, sDir, homeDir)));
      if (!relatedDir) continue;

      const sTitles = collectCandidateTitles(s);
      const ts = parseSessionTimeMs(s);
      const recent = ts > 0 && (nowMs - ts) <= SIX_HOURS_MS;

      let score = -1;
      for (let ltIdx = 0; ltIdx < u.liveTitles.length; ltIdx++) {
        const lt = u.liveTitles[ltIdx];
        for (let stIdx = 0; stIdx < sTitles.length; stIdx++) {
          const st = sTitles[stIdx];
          if (st.text === lt) {
            const candScore = (exactDir ? 1000 : 800) + (st.isPreview ? 70 : 120) + (ts / 1e14);
            if (candScore > score) score = candScore;
          } else if (st.text.includes(lt) || lt.includes(st.text)) {
            const candScore = (exactDir ? 1000 : 800) + (st.isPreview ? 30 : 60) + (ts / 1e14);
            if (candScore > score) score = candScore;
          }
        }
      }
      if (score < 0 && exactDir && ts >= u.guessFrom && Number(u.term.turn) > 0 && termRefMs > 0 && ts > 0) {
        const deltaMs = Math.abs(termRefMs - ts);
        if (deltaMs <= TWO_MINUTES_MS) {
          score = 300 - (deltaMs / 1000);
        }
      }
      if (score < 0 && exactDir && ts >= u.guessFrom && recent && !u.liveTitles.length) {
        score = 200 + (ts / 1e14);
      }
      if (score > bestScore) {
        bestScore = score;
        bestMatch = s;
      }
    }

    if (bestMatch) {
      linkTerm(liveSessionKey(bestMatch.machine, bestMatch.id), u.term);
    } else {
      // Pass 3: synthesize live-only session for brand-new unpersisted terminal (e.g. turn:0 before disk flush)
      const synthId = `live:${u.addr}`;
      const label = agentMeta(u.agent).label;
      const synthTitle = u.cleanLiveTitle || `新建 ${label} 会话`;
      const synth = {
        id: synthId,
        machine: u.machine,
        agent: u.agent,
        title: synthTitle,
        db_title: u.cleanLiveTitle || "",
        original_title: u.rawTabTitle || synthTitle,
        preview: "运行中的新建会话（尚未写入磁盘历史）",
        source_path: "",
        directory: u.normCwd || normalizeDir(homeDir) || "/",
        timestamp: new Date(nowMs).toISOString(),
        tsMs: nowMs,
        message_count: 0,
        pinned: false,
        hidden: false,
        archived: false,
        is_subagent: false,
        is_scheduled: false,
        is_empty: false,
        _liveOnly: true,
        _terminalAddr: u.addr,
        _tabId: u.tb?.id || null,
        resume_command: [],
      };
      list.unshift(synth);
      linkTerm(liveSessionKey(u.machine, synthId), u.term, { persistPin: false });
    }
  }

  // The list can be a minute old. A process that was in this window and no longer is has ended with its tab; it did not move elsewhere.
  for (const s of seenPids ? byPid.values() : []) {
    const lk = liveSessionKey(s.machine, s.id), seen = `${lk}\0${s.running_pid}`;
    if (liveMap.has(lk)) seenPids.add(seen);
    else if (seenPids.has(seen)) s.running_pid = 0;
  }

  // Prune dead terminal addresses from pinnedLinks so exited terminals never accumulate
  if (pinnedLinks instanceof Map && liveAddrs.size > 0) {
    for (const addr of [...pinnedLinks.keys()]) {
      if (!liveAddrs.has(addr)) pinnedLinks.delete(addr);
    }
  }

  return { sessions: list, liveMap, liveTabTitles, tabIdBySessionId, spaceIdBySessionId };
}

// Resolve active project root directory for `scope === "project"` (Rule 1A):
// When focused pane sits inside the active Space's non-$HOME root folder, return the Space root
// so `当前项目` includes the project root AND all its subdirectories.
export function resolveActiveProjectDir({ focusedPane = null, focusedInfo = null, activeSpace = null, allPanes = [], homeDir = "" } = {}) {
  const h = normalizeDir(homeDir);
  const spaceRoot = activeSpace && !activeSpace.machine && activeSpace.folder ? normalizeDir(activeSpace.folder) : "";
  const validSpaceRoot = spaceRoot && spaceRoot !== "/" && spaceRoot !== h ? spaceRoot : "";

  const focusedCwd = focusedPane && !focusedPane.mod && focusedPane.cwd ? normalizeDir(focusedPane.cwd)
    : (focusedInfo?.cwd ? normalizeDir(focusedInfo.cwd) : "");

  if (validSpaceRoot && (!focusedCwd || focusedCwd === h || isDirMatch(focusedCwd, validSpaceRoot, h))) {
    return validSpaceRoot;
  }
  if (focusedCwd && focusedCwd !== h) return focusedCwd;

  if (activeSpace) {
    const tabIds = new Set((activeSpace.tabs ?? []).map((t) => t.id));
    const activeTabId = (activeSpace.tabs ?? []).find((t) => t.active)?.id;
    const activePane = (allPanes ?? []).find((p) => p.terminal && p.cwd && p.tab === activeTabId && normalizeDir(p.cwd) !== h);
    if (activePane?.cwd) return normalizeDir(activePane.cwd);
    const spacePanes = (allPanes ?? [])
      .filter((p) => p.terminal && p.cwd && tabIds.has(p.tab) && normalizeDir(p.cwd) !== h)
      .sort((a, b) => normalizeDir(b.cwd).length - normalizeDir(a.cwd).length);
    if (spacePanes[0]?.cwd) return normalizeDir(spacePanes[0].cwd);
    if (spaceRoot) return spaceRoot;
  }
  return focusedCwd || "";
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

// Pre-compute normalized directory, project label, clean title, timestamp, and lowercase search haystack
// ONCE on async data load so render() does zero per-session regexes or string allocations.
export function prepareSessions(hbSessions, homeDir = "", liveTabTitles = null) {
  const list = Array.isArray(hbSessions) ? hbSessions.map((s) => ({ ...s, tsMs: parseSessionTimeMs(s) })) : [];
  const h = normalizeDir(homeDir);
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    const effHome = s.remote_home ? normalizeDir(s.remote_home) : h;
    const normDir = normalizeDir(s.directory) || "(Unknown)";
    const { name, tidy } = projectLabel(normDir, effHome);
    const lk = liveSessionKey(s.machine, s.id);
    const liveTitle = liveTabTitles?.get?.(lk) || (!normalizeMachine(s.machine) ? liveTabTitles?.get?.(s.id) : "") || "";
    const displayTitle = resolveSessionTitle(s, { dbTitle: s.db_title, liveTabTitle: liveTitle });
    s.machine = normalizeMachine(s.machine);
    s.title = displayTitle;
    s._normDir = normDir;
    s._projName = name;
    s._projTidy = tidy;
    s._tsMs = parseSessionTimeMs(s);
    s._searchHay = `${displayTitle} ${s.db_title ?? ""} ${s.original_title ?? ""} ${s.directory ?? ""} ${name} ${s.machine} ${s.agent ?? ""} ${agentMeta(s.agent).label} ${s.id ?? ""}`.toLowerCase();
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
    if (isLiveInSet(liveIds, s)) f.liveCount++;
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
  trashed = [],
  liveIds = null,
  scope = "project",      // "project" | "all" | "archived" | "trash"
  projectDir = "",
  selectedProject = null, // wide-mode left sidebar selection: null | "__ALL__" | "__LIVE__" | "__PINNED__" | "__CURRENT__" | "__TRASH__" | "<dir>"
  selectedMachine = "__ALL__", // "__ALL__" | "" (local) | "<remote-machine>"
  agentFilter = null,
  onlyLive = false,
  onlyPinned = false,
  showSubagents = false,
  showScheduled = false,
  query = "",
  foldedProjects = null,
  homeDir = "",
  nowMs = Date.now(),
  projectFacetsOverride = null,
} = {}) {
  const tokens = tokenize(query);
  const searching = tokens.length > 0;
  const liveSet = liveIds instanceof Map || liveIds instanceof Set ? liveIds : new Set();
  const machineFilter = selectedMachine === "__ALL__" || selectedMachine === null || selectedMachine === undefined
    ? "__ALL__"
    : normalizeMachine(selectedMachine);

  const machineCountMap = new Map();
  const machineLiveMap = new Map();
  let subagentTotal = 0;
  let scheduledTotal = 0;
  let archivedTotal = 0;
  let emptyTotal = 0;
  const visiblePool = [];
  const archivedPool = [];
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    const sm = normalizeMachine(s.machine);
    const live = isLiveInSet(liveSet, s);
    const isSched = Boolean(s.is_scheduled);
    const isSub = !isSched && Boolean(s.is_subagent);

    if (!s.is_empty || live || s._hasCustomTitle) {
      if (!s.archived && !s.hidden) {
        const keepForMachineCount = (!isSched || showScheduled || live || s._hasCustomTitle || s.pinned)
          && (!isSub || showSubagents || live || s._hasCustomTitle || s.pinned);
        if (keepForMachineCount) {
          machineCountMap.set(sm, (machineCountMap.get(sm) || 0) + 1);
          if (live) machineLiveMap.set(sm, (machineLiveMap.get(sm) || 0) + 1);
        }
      }
    }

    if (machineFilter !== "__ALL__" && sm !== machineFilter) continue;

    if (isSched) scheduledTotal++;
    else if (isSub) subagentTotal++;

    if (isSched && !showScheduled && !live && !s._hasCustomTitle && !s.pinned) continue;
    if (isSub && !showSubagents && !live && !s._hasCustomTitle && !s.pinned) continue;
    if (s.is_empty && !live && !s._hasCustomTitle) {
      emptyTotal++;
      continue;
    }
    if (s.archived || s.hidden) {
      archivedTotal++;
      archivedPool.push(s);
      continue;
    }
    visiblePool.push(s);
  }

  let projectTotal = 0, liveTotal = 0, openHereTotal = 0, pinnedTotal = 0;
  for (let i = 0; i < visiblePool.length; i++) {
    const s = visiblePool[i];
    const effHome = s.remote_home || homeDir;
    if (projectDir && isDirMatch(s.directory, projectDir, effHome)) projectTotal++;
    if (isLiveInSet(liveSet, s)) liveTotal++;
    if (isOpenHere(liveSet, s)) openHereTotal++;
    if (s.pinned) pinnedTotal++;
  }

  const trash = trashed.filter((s) => machineFilter === "__ALL__" || normalizeMachine(s.machine) === machineFilter);
  const viewingTrash = selectedProject ? selectedProject === "__TRASH__" : scope === "trash";

  // First narrow by project / smart bucket (so agent facets reflect current project/bucket!)
  let scoped = visiblePool;
  if (viewingTrash) {
    scoped = trash;
  } else if (selectedProject === "__ARCHIVED__") {
    scoped = archivedPool;
  } else if (selectedProject && selectedProject !== "__ALL__") {
    if (selectedProject === "__LIVE__") scoped = visiblePool.filter((s) => isLiveInSet(liveSet, s));
    else if (selectedProject === "__PINNED__") scoped = visiblePool.filter((s) => Boolean(s.pinned));
    else if (selectedProject === "__CURRENT__") scoped = projectDir ? visiblePool.filter((s) => isDirMatch(s.directory, projectDir, s.remote_home || homeDir)) : visiblePool;
    else scoped = visiblePool.filter((s) => normalizeDir(s.directory) === normalizeDir(selectedProject));
  } else if (!selectedProject && scope === "archived") {
    scoped = archivedPool;
  } else if (!selectedProject && scope === "project" && projectDir) {
    scoped = visiblePool.filter((s) => isDirMatch(s.directory, projectDir, s.remote_home || homeDir));
  }

  const agentFacets = buildAgentFacets(scoped);
  const projectFacets = Array.isArray(projectFacetsOverride) ? projectFacetsOverride : buildProjectFacets(visiblePool, liveSet, projectDir, homeDir);

  const filtered = scoped.filter((s) => {
    if (agentFilter && s.agent !== agentFilter) return false;
    if (viewingTrash) return matchesSession(s, tokens, homeDir);
    if (onlyLive && !isLiveInSet(liveSet, s)) return false;
    if (onlyPinned && !s.pinned) return false;
    return matchesSession(s, tokens, homeDir);
  });

  // Raw sessions may lack _tsMs. Resolve time and liveness once per row, not per comparison.
  const sorted = filtered.map(session => ({
    session,
    live: Number(isLiveInSet(liveSet, session)),
    pinned: session.pinned ? 1 : 0,
    time: session._tsMs ?? parseSessionTimeMs(session),
  })).sort((a, b) => b.live - a.live || b.pinned - a.pinned || b.time - a.time)
    .map(row => row.session);

  const rows = [];
  const useProjectGroups = !selectedProject && scope === "by-project";

  if (viewingTrash) {
    filtered.sort((a, b) => b.deleted_at - a.deleted_at);
    for (const s of filtered) rows.push({ type: "trash", key: `trash:${sessionItemKey(s)}`, session: s });
  } else if (useProjectGroups) {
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
        if (isLiveInSet(liveSet, s)) liveCount++;
        const ts = parseSessionTimeMs(s);
        if (ts > latestMs) latestMs = ts;
      }
      const isCurrent = Boolean(projectDir && isDirMatch(dir, projectDir, homeDir));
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
          rows.push({ type: "session", key: `sess:${sessionItemKey(s)}`, session: s, live: isLiveInSet(liveSet, s), indent: true });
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
      if (isLiveInSet(liveSet, s)) pushBucket("live", "运行中", s);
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
        rows.push({ type: "session", key: `sess:${sessionItemKey(s)}`, session: s, live: isLiveInSet(liveSet, s), indent: false });
      }
    }
  }

  const machineFacets = [...machineCountMap.entries()]
    .map(([id, count]) => ({ id, count, liveCount: machineLiveMap.get(id) || 0 }))
    .sort((a, b) => (a.id === "" ? -1 : b.id === "" ? 1 : (a.id < b.id ? -1 : 1)));

  return {
    rows,
    stats: {
      total: visiblePool.length,
      projectTotal,
      liveTotal,
      openHereTotal,
      pinnedTotal,
      archivedTotal,
      trashTotal: trash.length,
      emptyTotal,
      subagentTotal,
      scheduledTotal,
      filteredTotal: sorted.length,
    },
    agentFacets,
    projectFacets,
    machineFacets,
  };
}

export function canDeleteSession(session, liveIds = null) {
  if (!session) return false;
  return !isLiveInSet(liveIds, session);
}

export function nextDetailKeyAfterDelete(rows = [], deletedKeys = new Set(), currentDetailKey = null) {
  if (!currentDetailKey) return null;
  if (!deletedKeys?.has?.(currentDetailKey)) return currentDetailKey;
  const sessionKeys = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r?.type === "session" && r.session) sessionKeys.push(sessionItemKey(r.session));
  }
  const idx = sessionKeys.indexOf(currentDetailKey);
  if (idx < 0) {
    for (let i = 0; i < sessionKeys.length; i++) {
      if (!deletedKeys.has(sessionKeys[i])) return sessionKeys[i];
    }
    return null;
  }
  for (let i = idx + 1; i < sessionKeys.length; i++) {
    if (!deletedKeys.has(sessionKeys[i])) return sessionKeys[i];
  }
  for (let i = idx - 1; i >= 0; i--) {
    if (!deletedKeys.has(sessionKeys[i])) return sessionKeys[i];
  }
  return null;
}

export function mergeUndoState(prevUndo, nextUndo) {
  if (!nextUndo?.items?.length) return prevUndo ?? null;
  if (!prevUndo || prevUndo.kind !== nextUndo.kind) return nextUndo;

  const seenItems = new Set();
  const mergedItems = [];
  for (const s of [...prevUndo.items, ...nextUndo.items]) {
    const k = sessionItemKey(s);
    if (seenItems.has(k)) continue;
    seenItems.add(k);
    mergedItems.push(s);
  }

  const projectCount = (prevUndo.projectCount || 0) + (nextUndo.projectCount || 0);
  const skippedLiveCount = (prevUndo.skippedLiveCount || 0) + (nextUndo.skippedLiveCount || 0);
  const label = nextUndo.kind === "archive"
    ? `已归档 ${mergedItems.length} 条会话`
    : projectCount > 0
      ? `已删除 ${projectCount} 个项目（共 ${mergedItems.length} 条会话）`
      : `已删除 ${mergedItems.length} 条会话`;

  return {
    kind: nextUndo.kind,
    items: mergedItems,
    projectCount,
    skippedLiveCount,
    label,
  };
}

export const REMOTE_BACKOFF_BASE_MS = 30000;
export const REMOTE_BACKOFF_MAX_MS = 300000;
export const REMOTE_SELECT_STALE_MS = 60000;
export const REMOTE_SYNC_EXEC_TIMEOUT_MS = 15000;
export const REMOTE_SYNC_DEADLINE_MS = 25000;
export const LOCAL_SYNC_DEADLINE_MS = 30000;

export function nextRemoteBackoffMs(failCount) {
  const n = Math.floor(Number(failCount) || 0);
  if (n <= 0) return 0;
  return Math.min(REMOTE_BACKOFF_MAX_MS, REMOTE_BACKOFF_BASE_MS * (2 ** Math.min(4, n - 1)));
}

export function isStaleInFlight(entry, now = Date.now(), maxAgeMs = REMOTE_SYNC_DEADLINE_MS) {
  if (!entry || typeof entry !== "object") return true;
  if (typeof entry.promise?.then !== "function") return true;
  const deadline = Number(entry.deadlineAt) || 0;
  const started = Number(entry.startedAt) || 0;
  if (!(deadline > 0)) return true;
  if (now >= deadline) return true;
  if (started > 0 && maxAgeMs > 0 && now - started >= maxAgeMs) return true;
  return false;
}

export function pruneStaleRemoteInFlight(
  machineInFlight,
  remoteStatus,
  now = Date.now(),
  maxAgeMs = REMOTE_SYNC_DEADLINE_MS,
) {
  const pruned = [];
  const clearedOrphans = [];
  if (machineInFlight instanceof Map) {
    for (const [name, entry] of [...machineInFlight.entries()]) {
      if (!isStaleInFlight(entry, now, maxAgeMs)) continue;
      machineInFlight.delete(name);
      pruned.push(name);
      if (remoteStatus instanceof Map) {
        const prev = remoteStatus.get(name) || {};
        const failCount = (prev.failCount || 0) + 1;
        remoteStatus.set(name, {
          ok: Boolean(prev.ok),
          error: "同步超时（已自动重置）",
          offline: false,
          syncing: false,
          count: prev.count ?? 0,
          syncedAt: prev.syncedAt || 0,
          failCount,
          retryAfter: now + nextRemoteBackoffMs(failCount),
        });
      }
    }
  }
  if (remoteStatus instanceof Map) {
    for (const [name, st] of [...remoteStatus.entries()]) {
      if (!st?.syncing) continue;
      if (machineInFlight instanceof Map && machineInFlight.has(name)) continue;
      remoteStatus.set(name, { ...st, syncing: false });
      clearedOrphans.push(name);
    }
  }
  return { pruned, clearedOrphans, changed: pruned.length > 0 || clearedOrphans.length > 0 };
}

export function resolveHeaderSyncState({
  curHostMachine = "",
  localSyncing = false,
  curMachineStatus = null,
} = {}) {
  const host = normalizeMachine(curHostMachine);
  if (host) return Boolean(curMachineStatus?.syncing);
  return Boolean(localSyncing);
}

export function machinesFingerprint(machinesList = []) {
  if (!Array.isArray(machinesList) || machinesList.length === 0) return "";
  const entries = [];
  const seen = new Set();
  for (let i = 0; i < machinesList.length; i++) {
    const m = machinesList[i];
    if (!m || typeof m.name !== "string") continue;
    const name = normalizeMachine(m.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    entries.push(`${name}:${String(m.layout || "")}`);
  }
  entries.sort();
  return entries.join("|");
}

export function planRemoteMachineSync({
  machinesList = [],
  remoteStatus = new Map(),
  inFlight = new Set(),
  diskHydrated = new Set(),
  knownCacheKeys = [],
  selectedMachine = "",
  now = Date.now(),
  trigger = "auto",
  targetMachine = null,
  selectStaleMs = REMOTE_SELECT_STALE_MS,
} = {}) {
  const present = new Map();
  if (Array.isArray(machinesList)) {
    for (let i = 0; i < machinesList.length; i++) {
      const m = machinesList[i];
      if (!m || typeof m.name !== "string") continue;
      const name = normalizeMachine(m.name);
      if (!name || present.has(name)) continue;
      present.set(name, String(m.layout || ""));
    }
  }

  const hasSnapshot = Array.isArray(machinesList) && machinesList.length > 0;
  const toHydrate = [];
  const markOffline = [];
  const toSync = [];
  const toRemove = [];
  const removedSet = new Set();

  for (const [name, layout] of present.entries()) {
    if (!diskHydrated?.has?.(name)) toHydrate.push(name);
    const st = remoteStatus?.get?.(name) || null;
    if (layout !== "ready" && !st?.offline) markOffline.push(name);
  }

  if (hasSnapshot && Array.isArray(knownCacheKeys)) {
    for (let i = 0; i < knownCacheKeys.length; i++) {
      const name = normalizeMachine(knownCacheKeys[i]);
      if (!name || present.has(name) || removedSet.has(name)) continue;
      removedSet.add(name);
      toRemove.push(name);
    }
  }

  const sel = selectedMachine === "__ALL__" ? "__ALL__" : normalizeMachine(selectedMachine);
  const fallbackSelectedMachine = (hasSnapshot && sel && sel !== "__ALL__" && !present.has(sel)) ? "" : null;

  if (trigger === "force") {
    for (const [name, layout] of present.entries()) {
      if (layout === "ready" && !inFlight?.has?.(name)) toSync.push(name);
    }
  } else if (trigger === "manual") {
    const want = normalizeMachine(targetMachine);
    if (want) {
      if (present.get(want) === "ready" && !inFlight?.has?.(want)) toSync.push(want);
    } else {
      for (const [name, layout] of present.entries()) {
        if (layout === "ready" && !inFlight?.has?.(name)) toSync.push(name);
      }
    }
  } else if (trigger === "select") {
    const want = normalizeMachine(targetMachine);
    if (want && present.get(want) === "ready" && !inFlight?.has?.(want)) {
      const st = remoteStatus?.get?.(want) || null;
      if (!st || st.offline || !st.ok || (now - (st.syncedAt || 0)) >= selectStaleMs) {
        toSync.push(want);
      }
    }
  } else {
    for (const [name, layout] of present.entries()) {
      if (layout !== "ready" || inFlight?.has?.(name)) continue;
      const st = remoteStatus?.get?.(name) || null;
      if (!st || st.offline || (!st.ok && now >= (st.retryAfter || 0))) {
        toSync.push(name);
      }
    }
  }

  return { toHydrate, toSync, markOffline, toRemove, fallbackSelectedMachine };
}

// ---------------------------------------------------------------------------
// Manual Agent Suspend / Resume (per-machine scope-preserving snapshot engine)
// ---------------------------------------------------------------------------

// 2: `--dangerously-skip-permissions` in an entry comes from the process that was suspended.
export const SUSPEND_STORE_VERSION = 2;

export function isShellWrappedTerminal(term) {
  if (!term || (term.state && term.state !== "live")) return false;
  const argv0 = normShellBin((term.argv ?? [])[0] ?? "");
  if (SHELL_NAMES.has(argv0)) return true;
  return Boolean(term.foreground?.pid && term.pid && term.foreground.pid !== term.pid);
}

export function isSuspendableAgentTerminal(term, pane = null) {
  if (!term || (term.state && term.state !== "live")) return false;
  if (pane?.mod) return false;
  if (isConfirmedShell(term) || isLiveBackAtShell(term)) return false;
  const fgName = normShellBin(term.foreground?.name ?? "");
  if (fgName && SHELL_NAMES.has(fgName)) {
    // Non-interactive `-c` wrapper shells (e.g. `/bin/sh -c "cd ... && agy ..."`) count as live agents
    // only after the child agent reports status, keeping booting/generic shell commands as busy.
    return Boolean(term.status && !term.program?.shell);
  }
  if (inferAgentFromTerminal(term, { allowRemote: true })) return true;
  if (term.status && !term.program?.shell) return true;
  if (pane && !pane.program?.shell && (pane.status || pane.program?.agent)) return true;
  return false;
}

export const SKIP_PERMISSIONS = "--dangerously-skip-permissions";

// Session catalogs, and suspend queues before version 2, were saved with this flag on every Claude session.
export function withoutSkipPermissions(argv) {
  return Array.isArray(argv) ? argv.filter((a) => a !== SKIP_PERMISSIONS) : argv;
}

export function normalizeResumeArgv(rawArgv) {
  const arr = argvOf(rawArgv).map((a) => String(a ?? "").trim()).filter(Boolean);
  if (!arr.length) return [];
  const bin = arr[0].split("/").pop().replace(/^-/, "").toLowerCase();
  if (bin === "codex" && arr.includes("resume") && !arr.includes("--no-daemon")) {
    return [arr[0], "--no-daemon", ...arr.slice(1)];
  }
  return arr;
}

export function extractSessionIdFromResumeArgv(rawArgv) {
  const arr = argvOf(rawArgv).map((a) => String(a ?? "").trim()).filter(Boolean);
  if (arr.length < 2) return "";
  for (let i = 1; i < arr.length; i++) {
    const tok = arr[i];
    if ((tok === "--conversation" || tok === "--resume" || tok === "--session" || tok === "resume" || tok === "-r" || tok === "-s") && arr[i + 1] && !arr[i + 1].startsWith("-")) {
      return arr[i + 1];
    }
    for (const prefix of ["--conversation=", "--resume=", "--session="]) {
      if (tok.startsWith(prefix) && tok.length > prefix.length) return tok.slice(prefix.length);
    }
  }
  return "";
}

export function parseResumeFromArgv(argv) {
  if (!Array.isArray(argv) || argv.length < 2) return null;
  const bin = normShellBin(argv[0]);
  const rest = argv.slice(1).map((a) => String(a ?? ""));
  // Unwrap non-interactive command-shell wrappers (e.g. `["/bin/sh", "-c", "cd ... && agy --conversation <id>; ..."]`).
  // Herdr's outer `"$@"; exec "$0" -li` trampoline never matches `parseResumeFromScreen`, so returned shells stay null.
  if (SHELL_NAMES.has(bin) && rest.length >= 2 && /^-[ilf]*c$/i.test(rest[0])) {
    return parseResumeFromScreen(rest[1]);
  }
  const readFlagValue = (flags) => {
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i];
      for (let f = 0; f < flags.length; f++) {
        const fl = flags[f];
        if (tok === fl && i + 1 < rest.length && rest[i + 1] && !rest[i + 1].startsWith("-")) return rest[i + 1];
        if (tok.startsWith(`${fl}=`) && tok.length > fl.length + 1) return tok.slice(fl.length + 1);
      }
    }
    return null;
  };
  let outArgv = null;
  let sessionId = "";
  if (bin === "agy" || bin === "antigravity" || bin === "antigravity-cli") {
    const id = readFlagValue(["--conversation", "--resume", "-r"]);
    if (id) { outArgv = ["agy", "--conversation", id]; sessionId = id; }
  } else if (bin === "claude") {
    const id = readFlagValue(["--resume", "-r"]);
    if (id) {
      outArgv = rest.includes("--dangerously-skip-permissions")
        ? ["claude", "--dangerously-skip-permissions", "--resume", id]
        : ["claude", "--resume", id];
      sessionId = id;
    }
  } else if (bin === "codex") {
    const idx = rest.findIndex((t) => t === "resume");
    if (idx >= 0 && rest[idx + 1] && !rest[idx + 1].startsWith("-")) {
      sessionId = rest[idx + 1];
      outArgv = ["codex", "--no-daemon", "resume", sessionId];
    }
  } else if (bin === "opencode") {
    const id = readFlagValue(["--session", "-s"]);
    if (id) { outArgv = ["opencode", "--session", id]; sessionId = id; }
  } else if (bin === "pi") {
    const s = readFlagValue(["--session"]);
    if (s) { outArgv = ["pi", "--session", s]; sessionId = s; }
  } else if (bin === "gemini") {
    const id = readFlagValue(["--resume", "-r"]);
    if (id) { outArgv = ["gemini", "--resume", id]; sessionId = id; }
  }
  if (!outArgv || !sessionId) return null;
  return { argv: outArgv, command: shellJoin(outArgv), sessionId };
}

// The session ID starting at `from`: a UUID, also one a narrow pane wrapped over lines (whitespace inside
// is dropped), else a plain ID token on the same line. `end`: where it ends in `text`.
function wrappedId(text, from, joined = false) {
  const head = text.slice(from, from + 120);
  let hex = "", consumed = 0;
  for (; consumed < head.length && hex.length < 36; consumed++) {
    const ch = head[consumed];
    if (/[0-9a-fA-F-]/.test(ch)) hex += ch;
    else if (!/\s/.test(ch)) break;
  }
  // Joined lines (below) glue the next line on: a UUID's fixed length is where it ends.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(hex) && (joined || !/^[A-Za-z0-9_]/.test(head.slice(consumed)))) {
    return { id: hex, end: from + consumed };
  }
  if (joined) return null;
  const plain = /^([A-Za-z0-9_-]{8,})\b/.exec(head);
  return plain ? { id: plain[1], end: from + plain[0].length } : null;
}

// What stands before a resume command on a line an agent printed. A command somebody typed has a shell prompt there.
export const PRINTED_LEAD_RE = /^\s*$|\b(?:run|continue|session:)\s+$/i;

/** The last resume command in `screen`. With `printedBy`, only one that this agent (canonical name) printed itself. */
export function parseResumeFromScreen(screen, printedBy = "") {
  if (!screen) return null;
  const clean = stripAnsiCodes(screen);
  let joinedPass = false;
  const rules = [
    {
      agent: "antigravity",
      re: /\bagy\s+(?:--conversation(?:=|\s+)|--resume(?:=|\s+)|-r\s+)([A-Za-z0-9_-]{8,})\b/g,
      build: (m) => ({ argv: ["agy", "--conversation", m[1]], sessionId: m[1] }),
    },
    {
      // Any flags before `--resume`; a UUID the pane wrapped onto the next line is read whole (wrappedId).
      agent: "claude",
      re: /\bclaude\b([^\n]{0,200}?)\s--resume(?:=|[ \t]+)/g,
      build: (m, text) => {
        const id = wrappedId(text, m.index + m[0].length, joinedPass);
        if (!id) return null;
        return {
          argv: /--dangerously-skip-permissions/.test(m[1]) ? ["claude", "--dangerously-skip-permissions", "--resume", id.id] : ["claude", "--resume", id.id],
          sessionId: id.id,
          end: id.end,
        };
      },
    },
    {
      agent: "codex",
      re: /\bcodex\s+(?:--no-daemon\s+)?resume[ \t]+/g,
      build: (m, text) => {
        const id = wrappedId(text, m.index + m[0].length, joinedPass);
        return id ? { argv: ["codex", "--no-daemon", "resume", id.id], sessionId: id.id, end: id.end } : null;
      },
    },
    {
      agent: "opencode",
      re: /\bopencode\s+(?:[^\n]*\s+)?(?:--session|-s)[ \t=]+([A-Za-z0-9_-]{6,})\b/g,
      build: (m) => ({ argv: ["opencode", "--session", m[1]], sessionId: m[1] }),
    },
    {
      agent: "pi",
      re: /\bpi\s+--session\s+(?:'([^']+)'|"([^"]+)"|([^\s"'`<>|;]+))/g,
      build: (m) => {
        const s = (m[1] || m[2] || m[3] || "").replace(/[.,;:!?)\]]+$/, "");
        return s ? { argv: ["pi", "--session", s], sessionId: s } : null;
      },
    },
    {
      agent: "gemini",
      re: /\bgemini\s+--resume\s+([A-Za-z0-9_-]{6,})\b/g,
      build: (m) => ({ argv: ["gemini", "--resume", m[1]], sessionId: m[1] }),
    },
  ];
  let best = null;
  let bestEnd = -1;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (printedBy && rule.agent !== printedBy) continue;
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(clean)) !== null) {
      if (printedBy && !PRINTED_LEAD_RE.test(clean.slice(clean.lastIndexOf("\n", m.index) + 1, m.index))) continue;
      const built = rule.build(m, clean);
      const end = built?.end ?? m.index + m[0].length;
      if (built && end >= bestEnd) {
        bestEnd = end;
        best = { argv: built.argv, command: shellJoin(built.argv), sessionId: built.sessionId };
      }
    }
  }
  // A pane narrow enough to wrap inside `claude`/`--resume` itself: read the lines joined, a UUID only.
  if (!best && !printedBy) {
    joinedPass = true;
    const joined = clean.replace(/\r?\n/g, "");
    for (const rule of rules.slice(1, 3)) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(joined)) !== null) {
        const built = rule.build(m, joined);
        if (built && built.end >= bestEnd) {
          bestEnd = built.end;
          best = { argv: built.argv, command: shellJoin(built.argv), sessionId: built.sessionId };
        }
      }
    }
  }
  return best;
}

// Strict fallback matching ONLY when Tier 1 (argv), Tier 2 (liveMap), and Tier 3 (exit screen)
// yielded nothing. NEVER steals an arbitrary old session from the same directory, so genuine
// brand-new empty agents (no message sent, no session ID) are accurately closed instead of misbound.
export function matchStrictSessionFallback(sessions, entry, usedSessionIds = null) {
  if (!Array.isArray(sessions) || !sessions.length || !entry) return null;
  const wantMachine = normalizeMachine(entry.machine);
  const wantAgent = String(entry.agent || "").trim().toLowerCase();
  const wantDir = normalizeDir(entry.cwd);
  const wantTitle = cleanSessionTitle(stripTabSpaceSuffix(entry.title || ""), "").toLowerCase();
  const startedMs = Number(entry.startedAt) || 0;

  const pool = [];
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    if (!s || s._liveOnly) continue;
    const normArgv = normalizeResumeArgv(s.resume_command);
    if (!normArgv.length) continue;
    const sid = String(s.id || extractSessionIdFromResumeArgv(normArgv) || "");
    if (!sid) continue;
    const claimKey = liveSessionKey(wantMachine, sid);
    if (usedSessionIds && (usedSessionIds.has(claimKey) || (!wantMachine && usedSessionIds.has(sid)))) continue;
    if (normalizeMachine(s.machine) !== wantMachine) continue;
    if (wantAgent && s.agent && String(s.agent).toLowerCase() !== wantAgent) continue;
    if (wantDir && s.directory && normalizeDir(s.directory) !== wantDir) continue;
    pool.push({ s, normArgv, sid, claimKey });
  }
  if (!pool.length) return null;

  // Rule A: exact non-generic title match (unique candidate)
  if (wantTitle && !GENERIC_SESSION_TITLES.has(wantTitle) && !PLACEHOLDER_TITLE_RE.test(wantTitle)) {
    const titleHits = pool.filter(({ s }) => {
      const cands = [s.db_title, s.title, s.original_title]
        .map((x) => cleanSessionTitle(x || "", "").toLowerCase())
        .filter(Boolean);
      return cands.includes(wantTitle);
    });
    if (titleHits.length === 1) {
      const hit = titleHits[0];
      if (usedSessionIds) usedSessionIds.add(hit.claimKey);
      return { argv: hit.normArgv, command: shellJoin(hit.normArgv), sessionId: hit.sid };
    }
  }

  // Rule B: terminal started recently and a unique non-empty session in same agent+cwd was updated after start
  if (startedMs > 0) {
    const recentHits = pool.filter(({ s }) => {
      const ts = parseSessionTimeMs(s);
      const msgs = Number(s.message_count) || 0;
      return ts >= startedMs - 2000 && msgs > 0;
    });
    if (recentHits.length === 1) {
      const hit = recentHits[0];
      if (usedSessionIds) usedSessionIds.add(hit.claimKey);
      return { argv: hit.normArgv, command: shellJoin(hit.normArgv), sessionId: hit.sid };
    }
  }

  return null;
}

export function collectSuspendCandidates({
  machine = "",
  spacesList = [],
  panesList = [],
  terminalsList = [],
  sessions = [],
  liveMap = null,
  focusedInfo = null,
  homeDir = "",
} = {}) {
  const wantMachine = normalizeMachine(machine);
  const machineSpaces = (Array.isArray(spacesList) ? spacesList : []).filter(
    (s) => s && normalizeMachine(s.machine) === wantMachine,
  );
  const tabMeta = new Map();
  for (let i = 0; i < machineSpaces.length; i++) {
    const sp = machineSpaces[i];
    const tabs = Array.isArray(sp.tabs) ? sp.tabs : [];
    for (let j = 0; j < tabs.length; j++) {
      const tb = tabs[j];
      if (tb?.id) tabMeta.set(tb.id, { space: sp, tab: tb, spaceOrder: i, tabOrder: j });
    }
  }

  const panesByTab = new Map();
  const allPanes = Array.isArray(panesList) ? panesList : [];
  for (let i = 0; i < allPanes.length; i++) {
    const p = allPanes[i];
    if (!p?.tab || !tabMeta.has(p.tab)) continue;
    let arr = panesByTab.get(p.tab);
    if (!arr) { arr = []; panesByTab.set(p.tab, arr); }
    arr.push(p);
  }

  const termByAddr = new Map();
  for (let i = 0; i < (terminalsList?.length ?? 0); i++) {
    const t = terminalsList[i];
    const addr = String(t?.address ?? t?.id ?? "");
    if (!addr || extractTerminalMachine(t) !== wantMachine) continue;
    termByAddr.set(addr, t);
  }

  // Reverse index: terminal address -> real indexed session (non-_liveOnly, with valid resume_command)
  const sessionByAddr = new Map();
  const sessionsByLiveKey = new Map();
  for (let i = 0; i < (sessions?.length ?? 0); i++) {
    const s = sessions[i];
    if (!s || s._liveOnly || normalizeMachine(s.machine) !== wantMachine) continue;
    const normArgv = normalizeResumeArgv(s.resume_command);
    if (!normArgv.length) continue;
    sessionsByLiveKey.set(liveSessionKey(wantMachine, s.id), { s, normArgv });
  }
  if (liveMap instanceof Map) {
    for (const [lk, term] of liveMap.entries()) {
      const addr = String(term?.address ?? term?.id ?? "");
      if (!addr || extractTerminalMachine(term) !== wantMachine) continue;
      const hit = sessionsByLiveKey.get(lk) || (!wantMachine ? sessionsByLiveKey.get(liveSessionKey("", lk)) : null);
      if (hit && !sessionByAddr.has(addr)) sessionByAddr.set(addr, hit);
    }
  }

  const activeSp = machineSpaces.find((s) => s.active) || null;
  const activeTb = activeSp?.tabs?.find((tb) => tb.active) || null;
  const focusedPane = focusedInfo?.pane && allPanes.some((p) => p.pane === focusedInfo.pane && tabMeta.has(p.tab))
    ? focusedInfo.pane
    : null;

  const candidates = [];
  const seenAddr = new Set();
  for (let i = 0; i < machineSpaces.length; i++) {
    const sp = machineSpaces[i];
    const tabs = Array.isArray(sp.tabs) ? sp.tabs : [];
    for (let j = 0; j < tabs.length; j++) {
      const tb = tabs[j];
      if (!tb?.id) continue;
      const tabPanes = panesByTab.get(tb.id) ?? [];
      for (let k = 0; k < tabPanes.length; k++) {
        const p = tabPanes[k];
        if (!p?.terminal || p.mod || seenAddr.has(p.terminal)) continue;
        const term = termByAddr.get(p.terminal);
        if (!term || !isSuspendableAgentTerminal(term, p)) continue;
        seenAddr.add(p.terminal);

        const fgArgv = Array.isArray(term.foreground?.argv) ? term.foreground.argv.map(String) : [];
        const termArgv = Array.isArray(term.argv) ? term.argv.map(String) : [];
        const shellWrapped = isShellWrappedTerminal(term);
        const cwd = normalizeDir(term.foreground?.cwd || p.cwd || term.cwd || sp.folder || "");
        const agent = inferAgentFromTerminal(term, { allowRemote: true })
          || AGENT_ALIASES[String(p.app || term.status?.app || p.program?.key || term.foreground?.name || "").toLowerCase()]
          || String(p.app || p.program?.key || term.foreground?.name || "agent").toLowerCase();

        // Pre-capture resume command BEFORE exiting the agent (Tier 1: argv, Tier 2: exact liveMap session)
        let preResume = parseResumeFromArgv(fgArgv);
        if (!preResume && !shellWrapped) preResume = parseResumeFromArgv(termArgv);
        const mapped = sessionByAddr.get(p.terminal) || null;
        if (!preResume && mapped) {
          const sid = String(mapped.s.id || extractSessionIdFromResumeArgv(mapped.normArgv) || "");
          if (sid) {
            preResume = { argv: mapped.normArgv, command: shellJoin(mapped.normArgv), sessionId: sid };
          }
        }

        const rawTitle = mapped?.s?.title || cleanSessionTitle(p.title || term.title || "", "") || tb.name || "";
        const title = String(rawTitle || tb.name || "").trim();
        candidates.push({
          address: p.terminal,
          pane: p.pane || null,
          paneName: p.name || null,
          tab: tb.id,
          tabIndex: Number.isFinite(Number(tb.index)) ? Number(tb.index) : j + 1,
          tabName: String(tb.name || ""),
          tabNamed: Boolean(tb.named),
          tabActive: Boolean(tb.active),
          panesInTab: tabPanes.length,
          space: sp.id,
          spaceName: String(sp.name || projectLabel(sp.folder || cwd, homeDir).name || ""),
          spaceFolder: normalizeDir(sp.folder || ""),
          machine: wantMachine,
          cwd,
          agent,
          title,
          shellWrapped,
          busy: isTerminalBusy(term),
          fgPid: term.foreground?.pid || null,
          fgName: String(term.foreground?.name || ""),
          fgArgv,
          termArgv,
          startedAt: Number(term.started_at || term.created_at) || 0,
          preResume,
        });
      }
    }
  }

  return {
    machine: wantMachine,
    activeSpace: activeSp?.id ?? null,
    activeTab: activeTb?.id ?? null,
    focusedPane,
    candidates,
  };
}

export function normalizeSuspendStore(raw) {
  const out = { version: SUSPEND_STORE_VERSION, byMachine: {} };
  if (!raw || typeof raw !== "object") return out;
  const flagTrusted = Number(raw.version) >= SUSPEND_STORE_VERSION;
  const src = raw.byMachine && typeof raw.byMachine === "object" ? raw.byMachine : {};
  for (const [k, snap] of Object.entries(src)) {
    if (!snap || typeof snap !== "object" || !Array.isArray(snap.entries)) continue;
    const machine = normalizeMachine(snap.machine ?? k);
    const entries = snap.entries
      .filter((e) => e && typeof e === "object" && (String(e.resumeCommand || "").trim() || (Array.isArray(e.resumeArgv) && e.resumeArgv.length > 0)))
      .map((e) => {
        const savedArgv = normalizeResumeArgv(e.resumeArgv);
        const savedCommand = String(e.resumeCommand || "").trim() || shellJoin(savedArgv);
        const resumeArgv = flagTrusted ? savedArgv : withoutSkipPermissions(savedArgv);
        const resumeCommand = flagTrusted ? savedCommand : savedCommand.replace(` ${SKIP_PERMISSIONS}`, "");
        const sessionId = String(e.sessionId || extractSessionIdFromResumeArgv(resumeArgv) || "");
        return {
          address: String(e.address || ""),
          pane: e.pane ? String(e.pane) : null,
          paneName: e.paneName ? String(e.paneName) : null,
          tab: e.tab ? String(e.tab) : null,
          tabIndex: Number.isFinite(Number(e.tabIndex)) ? Number(e.tabIndex) : 0,
          tabName: String(e.tabName || ""),
          tabNamed: Boolean(e.tabNamed),
          tabActive: Boolean(e.tabActive),
          panesInTab: Math.max(1, Number(e.panesInTab) || 1),
          space: e.space ? String(e.space) : null,
          spaceName: String(e.spaceName || ""),
          spaceFolder: normalizeDir(e.spaceFolder || ""),
          machine,
          cwd: normalizeDir(e.cwd || ""),
          agent: String(e.agent || "agent"),
          sessionId,
          title: String(e.title || e.tabName || ""),
          resumeCommand,
          resumeArgv,
          shellWrapped: e.shellWrapped !== false,
          prompt: String(e.prompt || ""),
          ...(Number(e.pid) > 0 ? { pid: Number(e.pid) } : {}),
        };
      });
    if (entries.length > 0) {
      out.byMachine[machine] = {
        machine,
        suspendedAt: Number(snap.suspendedAt) || 0,
        activeSpace: snap.activeSpace ? String(snap.activeSpace) : null,
        activeTab: snap.activeTab ? String(snap.activeTab) : null,
        focusedPane: snap.focusedPane ? String(snap.focusedPane) : null,
        closedEmptyCount: Math.max(0, Number(snap.closedEmptyCount) || 0),
        entries,
      };
    }
  }
  return out;
}

export function getMachineSuspendSnapshot(store, machine = "") {
  const m = normalizeMachine(machine);
  const snap = store?.byMachine?.[m];
  return snap && Array.isArray(snap.entries) && snap.entries.length > 0 ? snap : null;
}

export function buildSuspendedIdSet(store, machine = null) {
  const set = new Set();
  const byMachine = store?.byMachine;
  if (!byMachine || typeof byMachine !== "object") return set;
  const keys = machine !== null ? [normalizeMachine(machine)] : Object.keys(byMachine);
  for (let i = 0; i < keys.length; i++) {
    const m = keys[i];
    const snap = byMachine[m];
    if (!snap || !Array.isArray(snap.entries)) continue;
    for (let j = 0; j < snap.entries.length; j++) {
      const sid = String(snap.entries[j]?.sessionId || "");
      if (!sid) continue;
      set.add(liveSessionKey(m, sid));
      if (!m) set.add(sid);
    }
  }
  return set;
}

export function planSuspendRestoreBatches(
  entries,
  { activeSpace = null, activeTab = null, focusedPane = null, batchSize = 4 } = {},
) {
  const list = Array.isArray(entries) ? entries : [];
  const seen = new Set();
  const p0 = [];
  const p1 = [];
  const p2 = [];
  const p3 = [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || (!String(e.resumeCommand || "").trim() && !(Array.isArray(e.resumeArgv) && e.resumeArgv.length))) continue;
    const key = e.address || e.pane || e.tab || `${e.sessionId}:${i}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const isFocused = Boolean((focusedPane && e.pane === focusedPane) || (activeTab && e.tab === activeTab));
    if (isFocused) p0.push(e);
    else if (activeSpace && e.space === activeSpace) p1.push(e);
    else if (e.tabActive) p2.push(e);
    else p3.push(e);
  }
  const size = Math.max(1, Math.min(8, Math.floor(Number(batchSize) || 4)));
  const batches = [];
  if (p0.length) batches.push(p0);
  const rest = [...p1, ...p2, ...p3];
  for (let i = 0; i < rest.length; i += size) {
    batches.push(rest.slice(i, i + size));
  }
  return { batches, total: p0.length + rest.length };
}

function canonicalAgentName(raw) {
  const base = String(raw ?? "").trim().split(/[\\/]/).pop().toLowerCase();
  if (!base) return "";
  return AGENT_ALIASES[base] || base;
}

// Agents such as pi overwrite their argv/process title, erasing "--session" from the process table.
// Only trust the fallback when the args really were scrubbed, never when they name another session.
function scrubbedAgentName(term) {
  if (!term || (term.state && term.state !== "live")) return "";
  const fg = Array.isArray(term.foreground?.argv) ? term.foreground.argv : [];
  if (!fg.length || parseResumeFromArgv(fg)) return "";
  const candidates = [
    typeof term.status === "object" ? term.status?.app : "",
    term.program?.key,
    term.agent,
    term.program?.name,
    fg[0],
  ];
  for (let i = 0; i < candidates.length; i++) {
    const name = canonicalAgentName(candidates[i]);
    if (name && (AGENT_ALIASES[name] || AGENT_META[name] || name === "pi")) return name;
  }
  return "";
}

function titleMatchesEntry(term, entry) {
  const want = String(entry?.title || "").trim();
  if (want.length < 4) return false;
  const title = String(term?.title || "").trim();
  return Boolean(title && (title === want || title.includes(want)));
}

export function matchesSuspendedSession(term, entry) {
  // An entry has the agent's pid while a suspend is stopping it, and after one that was cut short.
  if (entry.pid && String(term.address ?? term.id ?? "") === entry.address && term.foreground?.pid === entry.pid && !isLiveBackAtShell(term)) return true;
  const live = parseResumeFromArgv(term.foreground?.argv) || (!isShellWrappedTerminal(term) && parseResumeFromArgv(term.argv));
  if (live) return live.sessionId === entry.sessionId;
  // pi-style scrubbed argv: require the exact recorded terminal, same agent kind, and its screen title.
  const wantAgent = canonicalAgentName(entry.agent);
  if (!wantAgent || wantAgent !== "pi") return false;
  const addr = String(term.address ?? term.id ?? "");
  if (!entry.address || addr !== String(entry.address)) return false;
  if (scrubbedAgentName(term) !== wantAgent) return false;
  return titleMatchesEntry(term, entry);
}

export function pendingSuspendSnapshot(snapshot, terms) {
  if (!snapshot) return null;
  const liveTerms = (Array.isArray(terms) ? terms : []).filter((t) => t && (!t.state || t.state === "live"));
  const liveByAddr = new Map(liveTerms.map((t) => [String(t.address || t.id || ""), t]));
  const entries = snapshot.entries.filter((e) => {
    const byAddr = e.address ? liveByAddr.get(e.address) : null;
    if (byAddr && matchesSuspendedSession(byAddr, e)) return false;
    if (e.sessionId) {
      const wantMachine = normalizeMachine(e.machine);
      const liveElsewhere = liveTerms.some(
        (t) => extractTerminalMachine(t) === wantMachine && matchesSuspendedSession(t, e),
      );
      if (liveElsewhere) return false;
    }
    return true;
  });
  return entries.length ? { ...snapshot, entries } : null;
}

export function resolveSuspendedEntryAction(
  entry,
  { spacesList = [], panesList = [], terminalsList = [], claimedAddresses = null } = {},
) {
  if (!entry) return { action: "skip", reason: "invalid-entry" };
  const wantMachine = normalizeMachine(entry.machine);
  const machineSpaces = (Array.isArray(spacesList) ? spacesList : []).filter(
    (s) => s && normalizeMachine(s.machine) === wantMachine,
  );
  const machineTabIds = new Set();
  for (let i = 0; i < machineSpaces.length; i++) {
    for (const tb of machineSpaces[i].tabs ?? []) {
      if (tb?.id) machineTabIds.add(tb.id);
    }
  }
  const allPanes = (Array.isArray(panesList) ? panesList : []).filter((p) => p && machineTabIds.has(p.tab));
  const allTerms = (Array.isArray(terminalsList) ? terminalsList : []).filter(
    (t) => t && (!t.state || t.state === "live") && extractTerminalMachine(t) === wantMachine,
  );
  const termByAddr = new Map(allTerms.map((t) => [String(t.address ?? t.id ?? ""), t]));

  // Tier 0: session is already live anywhere on this machine -> idempotent already-live (zero duplicate tabs)
  if (entry.sessionId) {
    const alreadyRunningTerm = allTerms.find((t) => {
      const addr = String(t.address ?? t.id ?? "");
      return addr && !(claimedAddresses && claimedAddresses.has(addr)) && matchesSuspendedSession(t, entry);
    });
    if (alreadyRunningTerm) {
      const addr = String(alreadyRunningTerm.address ?? alreadyRunningTerm.id ?? "");
      if (claimedAddresses) claimedAddresses.add(addr);
      const matchedPane = allPanes.find((p) => p.terminal === addr) || null;
      return {
        action: "already-live",
        address: addr,
        pane: matchedPane?.pane || null,
        tabId: matchedPane?.tab || entry.tab || null,
      };
    }
  }

  const singlePaneTab = (Number(entry.panesInTab) || 1) <= 1;
  let term = entry.address ? (termByAddr.get(entry.address) || null) : null;
  let pane = entry.pane ? allPanes.find((p) => p.pane === entry.pane) : null;
  if (!pane && term) {
    const addr = String(term.address ?? term.id ?? "");
    pane = allPanes.find((p) => p.terminal === addr) || null;
  }
  if (!pane && entry.tab && singlePaneTab) {
    pane = allPanes.find((p) => p.tab === entry.tab && p.terminal && !p.mod) || null;
  }
  // Restart-safe Tier 4 match: only for single-pane tabs whose surviving pane is an idle shell
  // (never hijack a sibling pane in a multi-pane tab or a pane occupied by a different live agent).
  if (!pane && !term && entry.tabName && singlePaneTab) {
    const matchSpForTab = (entry.space && machineSpaces.find((s) => s.id === entry.space))
      || (entry.spaceName && machineSpaces.find((s) => s.name === entry.spaceName))
      || null;
    if (matchSpForTab) {
      const findIdlePaneInTab = (tabId) => allPanes.find((p) => {
        if (p.tab !== tabId || !p.terminal || p.mod) return false;
        if (claimedAddresses && claimedAddresses.has(p.terminal)) return false;
        const t = termByAddr.get(p.terminal);
        return Boolean(t && !isSuspendableAgentTerminal(t, p));
      }) || null;
      const sameNameTab = (matchSpForTab.tabs ?? []).find((tb) => Boolean(tb?.id && tb.name === entry.tabName && findIdlePaneInTab(tb.id)));
      if (sameNameTab) pane = findIdlePaneInTab(sameNameTab.id);
    }
  }
  if (!term && pane?.terminal) {
    term = termByAddr.get(pane.terminal) || null;
  }

  const termAddr = term ? String(term.address ?? term.id ?? "") : "";
  if (term && termAddr && !(claimedAddresses && claimedAddresses.has(termAddr))) {
    if (isSuspendableAgentTerminal(term, pane)) {
      if (matchesSuspendedSession(term, entry)) {
        if (claimedAddresses) claimedAddresses.add(termAddr);
        return {
          action: "already-live",
          address: termAddr,
          pane: pane?.pane || null,
          tabId: pane?.tab || entry.tab || null,
        };
      }
      // Occupied by a DIFFERENT agent: never clobber it, and never deadlock in `skip`!
      // Leave the occupied terminal untouched and fall through to recreate in a fresh tab/space.
      term = null;
    } else {
      if (claimedAddresses) claimedAddresses.add(termAddr);
      const dir = normalizeDir(entry.cwd);
      const cmd = buildInPlaceReconnectCommand(
        entry.resumeArgv?.length ? entry.resumeArgv : [entry.resumeCommand],
        dir,
        term.foreground?.cwd || pane?.cwd || term.cwd || "",
      );
      const finalCmd = entry.resumeArgv?.length
        ? cmd
        : (dir && dir !== normalizeDir(term.foreground?.cwd || pane?.cwd || term.cwd || "")
          ? `cd ${shellQuote(dir)} && ${entry.resumeCommand}`
          : String(entry.resumeCommand || ""));
      return {
        action: "in-place",
        address: termAddr,
        pane: pane?.pane || null,
        tabId: pane?.tab || entry.tab || null,
        tabName: entry.tabName || "",
        tabNamed: Boolean(entry.tabNamed),
        command: finalCmd,
      };
    }
  }

  // Original terminal/tab no longer exists -> recreate in original Space with exact folder & tab name
  const matchSp = (entry.space && machineSpaces.find((s) => s.id === entry.space))
    || (entry.spaceName && machineSpaces.find((s) => s.name === entry.spaceName))
    || null;
  const dir = normalizeDir(entry.cwd || entry.spaceFolder || matchSp?.folder || "");
  const line = `${dir ? `cd ${shellQuote(dir)} && ` : ""}${entry.resumeCommand}`;
  const argv = entry.resumeArgv?.length
    ? buildShellResumeArgv(entry.resumeArgv, dir, { platform: wantMachine ? "posix-remote" : "" })
    : wantMachine ? ["/bin/sh", "-c", line] : ["/bin/zsh", "-ilc", `${line}; exec /bin/zsh -il`];
  const name = (entry.tabName || entry.title || "").slice(0, 48);
  if (matchSp) {
    return {
      action: "tab.new",
      spaceId: matchSp.id,
      folder: dir || matchSp.folder || "",
      name,
      argv,
    };
  }
  return {
    action: "space.new",
    machine: wantMachine,
    name: entry.spaceName || "",
    folder: dir || "",
    tab: name,
    argv,
  };
}

export function getSuspendButtonState({ snapshot = null, liveCount = 0, busyPhase = null, progress = null } = {}) {
  const suspendedCount = Array.isArray(snapshot?.entries) ? snapshot.entries.length : 0;
  if (busyPhase === "checking") {
    return { mode: "busy", action: "none", label: "检查中…", compactLabel: "…", count: liveCount };
  }
  if (busyPhase === "suspending") {
    return { mode: "busy", action: "none", label: "挂起中…", compactLabel: "…", count: liveCount };
  }
  if (busyPhase === "resuming") {
    const done = Number(progress?.done) || 0;
    const total = Number(progress?.total) || suspendedCount;
    return {
      mode: "busy",
      action: "none",
      label: total > 0 ? `恢复 ${done}/${total}` : "恢复中…",
      compactLabel: total > 0 ? `${done}/${total}` : "…",
      count: suspendedCount,
    };
  }
  if (suspendedCount > 0) {
    return {
      mode: "resume",
      action: "resume",
      label: `恢复 (${suspendedCount})`,
      compactLabel: `${suspendedCount}`,
      count: suspendedCount,
    };
  }
  if (liveCount > 0) {
    return {
      mode: "suspend",
      action: "suspend",
      label: "挂起",
      compactLabel: "",
      count: liveCount,
    };
  }
  return { mode: "idle", action: "none", label: "挂起", compactLabel: "", count: 0 };
}

