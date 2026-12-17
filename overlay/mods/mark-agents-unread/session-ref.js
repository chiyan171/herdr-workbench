// Shared pure helper for extracting Agent session IDs, formatting Herdr terminal/pane locations,
// and building copy-pasteable cross-session references for pasting into another Agent.
// Keep byte-identical across mark-agents-unread, pane-names, and session-manager (enforced by LINT-RC2).

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function normalizeMachineName(machine) {
  const s = String(machine ?? "").trim();
  return s === "local" || s === "null" || s === "undefined" ? "" : s;
}

function cleanSessionToken(raw) {
  let s = String(raw ?? "").trim().replace(/^["']|["']$/g, "");
  if (!s) return "";
  if (s.endsWith(".jsonl")) {
    const base = s.split(/[\\/]/).pop() || s;
    const stem = base.slice(0, -6);
    const uuid = stem.match(UUID_RE);
    if (uuid) return uuid[0];
    return stem;
  }
  return s;
}

function extractFromShellString(cmd) {
  const s = String(cmd ?? "");
  if (!s) return "";
  const patterns = [
    /\bagy\b[^;&|\n]*?\s(?:--conversation|-c)(?:=|\s+)(["']?)([A-Za-z0-9._:/\\-]{6,})\1/,
    /\bcodex\b[^;&|\n]*?\sresume\s+(["']?)([A-Za-z0-9._-]{6,})\1/,
    /\bclaude\b[^;&|\n]*?\s(?:--resume|--session-id|-r)(?:=|\s+)(["']?)([A-Za-z0-9._-]{6,})\1/,
    /\bpi\b[^;&|\n]*?\s(?:--session|--session-id|-s)(?:=|\s+)(["']?)([^"'\s;&|]{4,})\1/,
    /\bopencode\b[^;&|\n]*?\s(?:--session|-s)(?:=|\s+)(["']?)([A-Za-z0-9._-]{4,})\1/,
  ];
  for (let i = 0; i < patterns.length; i++) {
    const m = s.match(patterns[i]);
    if (m && m[2]) {
      const id = cleanSessionToken(m[2]);
      if (id && !id.startsWith("-")) return id;
    }
  }
  return "";
}

export function extractSessionIdFromArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return "";
  const parts = argv.map((x) => String(x ?? "").trim()).filter(Boolean);
  if (!parts.length) return "";

  const valueFlags = new Set(["--conversation", "--resume", "--session-id", "--session", "-r", "-s"]);
  for (let i = 0; i < parts.length; i++) {
    const cur = parts[i];
    if (valueFlags.has(cur) && i + 1 < parts.length) {
      const id = cleanSessionToken(parts[i + 1]);
      if (id && !id.startsWith("-")) return id;
    }
    const eqIdx = cur.indexOf("=");
    if (eqIdx > 0 && valueFlags.has(cur.slice(0, eqIdx))) {
      const id = cleanSessionToken(cur.slice(eqIdx + 1));
      if (id && !id.startsWith("-")) return id;
    }
  }

  // `codex [flags...] resume <id>`
  const hasCodex = parts.some((p) => {
    const base = (p.split(/[\\/]/).pop() || "").toLowerCase();
    return base === "codex" || base === "codex.exe" || base === "codex.cmd";
  });
  if (hasCodex) {
    const rIdx = parts.indexOf("resume");
    if (rIdx >= 0 && rIdx + 1 < parts.length) {
      const next = cleanSessionToken(parts[rIdx + 1]);
      if (next && !next.startsWith("-")) return next;
    }
  }

  // Unwrap nested shell `-c` / `-lc` / `-ilc` / `-lic` command strings
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length > 10 && parts[i].includes(" ")) {
      const found = extractFromShellString(parts[i]);
      if (found) return found;
    }
  }
  return "";
}

export function resolveLiveSessionId(term) {
  if (!term || typeof term !== "object") return "";
  const direct = [
    term.agent_session_id,
    term.session_id,
    term.sessionId,
    term.agent_session_path,
    term.labels?.["herdr.session"],
    term.labels?.["agent.session"],
    term.labels?.["herdr.agent_session_id"],
  ];
  for (let i = 0; i < direct.length; i++) {
    const id = cleanSessionToken(direct[i]);
    if (id) return id;
  }
  const fromFg = extractSessionIdFromArgv(term.foreground?.argv);
  if (fromFg) return fromFg;
  return extractSessionIdFromArgv(term.argv);
}

export function formatHerdrLocation({ address = "", machine = "", pane = "", tab = "", space = "" } = {}) {
  const addr = String(address ?? "").trim();
  const m = normalizeMachineName(machine);
  const terminalRef = addr ? (m ? (addr.startsWith(`${m}:`) ? addr : `${m}:${addr}`) : addr) : "";
  const parts = [];
  if (terminalRef) parts.push(`terminal=${terminalRef}`);
  if (pane) parts.push(`pane=${String(pane).trim()}`);
  if (tab) parts.push(`tab=${String(tab).trim()}`);
  if (space) parts.push(`space=${String(space).trim()}`);
  return {
    terminalRef,
    fullLocation: parts.join(" "),
  };
}

export function cleanRefTitle(raw) {
  return String(raw ?? "")
    .replace(/^(?:π\s*-\s*|OC\s*\|\s*|✳\s*|\[ [!.] \] )/, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildSessionReference({
  title = "",
  agent = "",
  sessionId = "",
  address = "",
  machine = "",
  pane = "",
  tab = "",
  space = "",
  cwd = "",
} = {}) {
  const label = cleanRefTitle(title);
  const agentName = String(agent ?? "").trim();
  const headerParts = [];
  if (agentName) headerParts.push(agentName);
  if (label && label.toLowerCase() !== agentName.toLowerCase()) headerParts.push(label);
  const header = headerParts.length ? `[${headerParts.join(" · ")}]` : "[Session]";

  const { terminalRef } = formatHerdrLocation({ address, machine, pane, tab, space });
  const sid = String(sessionId ?? "").trim();
  const fields = [];
  if (terminalRef) fields.push(`herdr=${terminalRef}`);
  if (sid) fields.push(`session=${sid}`);
  if (pane) fields.push(`pane=${String(pane).trim()}`);
  if (!terminalRef && cwd) fields.push(`cwd=${String(cwd).trim()}`);

  const body = fields.length ? `${header} ${fields.join(" ")}` : header;
  return terminalRef ? `${body} (hc read ${terminalRef})` : body;
}
