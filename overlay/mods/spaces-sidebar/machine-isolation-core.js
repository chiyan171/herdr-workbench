// A remote machine's own Herdr session: switching to it, who else is on the shared one, and what to carry over.
import { validateSessionName } from "./session-name.js";
import { extractMachineFromAddress, isSafeKey } from "./muted-agents.js";

export const SWITCH_SESSION_KEY = "spaces-sidebar.switchSession";
export const SHARED_DISMISSED_KEY = "spaces-sidebar.sharedPromptDismissed";
export const PEER_PROBE_TTL_MS = 180_000;
export const PEER_PROBE_RETRY_MS = 60_000;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SHELL_BINS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "ash", "pwsh", "powershell", "powershell.exe", "cmd", "cmd.exe"]);

/**
 * Build an atomic `hc machine rm` + `hc machine add` transition plan for switching a remote
 * machine between a dedicated isolated session (`--session <name>`) and shared `default` (`null`).
 */
export function buildSwitchSessionPlan(machine, sessionName) {
  if (!machine || typeof machine !== "object" || !String(machine.name ?? "").trim() || !String(machine.target ?? "").trim()) {
    return { noop: true, reason: "缺少远端设备连接信息，无法切换 Session" };
  }
  const check = validateSessionName(sessionName, { allowDefault: true });
  if (!check.ok) {
    return { noop: true, reason: check.reason, error: check.reason };
  }
  const name = String(machine.name).trim();
  const target = String(machine.target).trim();
  const currentSession = String(machine.session ?? "").trim() || null;
  const targetSession = check.session;
  if (currentSession === targetSession) {
    return { noop: true, reason: "当前已处于该 Session" };
  }
  const addArgs = [
    "machine",
    "add",
    ...(machine.via ? ["--via", target] : [target]),
    "--name",
    name,
    ...(targetSession ? ["--session", targetSession] : []),
    ...(machine.temporary ? ["--temp"] : []),
  ];
  return {
    noop: false,
    name,
    rmArgs: ["machine", "rm", name],
    addArgs,
    targetSession,
  };
}

/**
 * Parse a remote `default/peers.json` file (`{ [peerId]: { name, calls_me, outbox } }`)
 * to determine how many distinct peer clients are sharing the `default` core daemon.
 */
export function parseDefaultPeersJson(rawText) {
  const text = String(rawText ?? "").trim();
  if (!text) return { ok: false, peerCount: 0, peers: [] };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, peerCount: 0, peers: [] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, peerCount: 0, peers: [] };
  }
  let entryCount = 0;
  const names = new Set();
  for (const [k, v] of Object.entries(parsed)) {
    if (!isSafeKey(k) || !v || typeof v !== "object" || Array.isArray(v)) continue;
    entryCount += 1;
    const label = String(v.name || "").trim() || k.slice(0, 8);
    if (label) names.add(label);
  }
  const peers = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { ok: true, peerCount: entryCount, peers };
}

function cleanCarryOverSessionToken(raw) {
  const s = String(raw ?? "").trim().replace(/^["']|["']$/g, "");
  if (!s) return "";
  if (s.endsWith(".jsonl")) {
    const base = s.split(/[\\/]/).pop() || s;
    const stem = base.slice(0, -6);
    const uuid = stem.match(UUID_RE);
    return uuid ? uuid[0] : stem;
  }
  return s;
}

function extractCarryOverIdFromShellString(cmd) {
  const s = String(cmd ?? "");
  if (!s) return "";
  const patterns = [
    /\bagy\b[^;&|\n]*?\s(?:--conversation|--resume|-r|-c)(?:=|\s+)(["']?)([A-Za-z0-9._:/\\-]{6,})\1/,
    /\b(?:antigravity|antigravity-cli)\b[^;&|\n]*?\s(?:--conversation|--resume|-r)(?:=|\s+)(["']?)([A-Za-z0-9._:/\\-]{6,})\1/,
    /\bcodex\b[^;&|\n]*?\sresume\s+(["']?)([A-Za-z0-9._-]{6,})\1/,
    /\bclaude\b[^;&|\n]*?\s(?:--resume|--session-id|-r)(?:=|\s+)(["']?)([A-Za-z0-9._-]{6,})\1/,
    /\bopencode\b[^;&|\n]*?\s(?:--session|-s)(?:=|\s+)(["']?)([A-Za-z0-9._-]{4,})\1/,
    /\bpi\b[^;&|\n]*?\s(?:--session|--session-id|-s)(?:=|\s+)(["']?)([^"'\s;&|]{4,})\1/,
    /\bgemini\b[^;&|\n]*?\s(?:--resume|-r)(?:=|\s+)(["']?)([A-Za-z0-9._-]{4,})\1/,
  ];
  for (let i = 0; i < patterns.length; i++) {
    const m = s.match(patterns[i]);
    if (m && m[2]) {
      const id = cleanCarryOverSessionToken(m[2]);
      if (id && !id.startsWith("-")) return id;
    }
  }
  return "";
}

function extractCarryOverIdFromArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return "";
  const parts = argv.map((x) => String(x ?? "").trim()).filter(Boolean);
  if (!parts.length) return "";
  const valueFlags = new Set(["--resume", "--conversation", "--session", "--session-id", "-r", "-s"]);
  for (let i = 0; i < parts.length; i++) {
    const cur = parts[i];
    if (valueFlags.has(cur) && i + 1 < parts.length) {
      const id = cleanCarryOverSessionToken(parts[i + 1]);
      if (id && !id.startsWith("-")) return id;
    }
    const eqIdx = cur.indexOf("=");
    if (eqIdx > 0 && valueFlags.has(cur.slice(0, eqIdx))) {
      const id = cleanCarryOverSessionToken(cur.slice(eqIdx + 1));
      if (id && !id.startsWith("-")) return id;
    }
  }
  const hasCodex = parts.some((p) => {
    const base = (p.split(/[\\/]/).pop() || "").toLowerCase();
    return base === "codex" || base === "codex.exe" || base === "codex.cmd";
  });
  if (hasCodex) {
    const rIdx = parts.indexOf("resume");
    if (rIdx >= 0 && rIdx + 1 < parts.length) {
      const next = cleanCarryOverSessionToken(parts[rIdx + 1]);
      if (next && !next.startsWith("-")) return next;
    }
  }
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length > 8 && parts[i].includes(" ")) {
      const found = extractCarryOverIdFromShellString(parts[i]);
      if (found) return found;
    }
  }
  return "";
}

/**
 * Extract the resumable agent session/conversation ID from a live Herdr terminal object.
 */
export function extractCarryOverSessionId(term) {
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
    const id = cleanCarryOverSessionToken(direct[i]);
    if (id) return id;
  }
  const fromFg = extractCarryOverIdFromArgv(term.foreground?.argv);
  if (fromFg) return fromFg;
  return extractCarryOverIdFromArgv(term.argv);
}

function normalizeAgentToken(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "";
  const leaf = (s.split(/[\\/]/).pop() || s).replace(/^-/, "").replace(/\.(?:exe|cmd|bat|mjs|js)$/i, "");
  if (leaf === "claude" || leaf === "claude-code" || leaf === "claude code") return "claude";
  if (leaf === "codex" || leaf === "openai-codex" || leaf === "openai codex") return "codex";
  if (leaf === "agy" || leaf === "antigravity" || leaf === "antigravity-cli") return "agy";
  if (leaf === "opencode") return "opencode";
  if (leaf === "pi") return "pi";
  if (leaf === "gemini" || leaf === "gemini-cli") return "gemini";
  return "";
}

function detectKindFromArgv(argv) {
  if (!Array.isArray(argv) || !argv.length) return "";
  const parts = argv.map((x) => String(x ?? "").trim()).filter(Boolean);
  if (!parts.length) return "";
  const bin = (parts[0].split(/[\\/]/).pop() || "").replace(/^-/, "").toLowerCase();
  const direct = normalizeAgentToken(bin);
  if (direct) return direct;
  if (SHELL_BINS.has(bin) && parts.length >= 3 && /^-[ilf]*c$/i.test(parts[1])) {
    const cmd = parts[2];
    const m = cmd.match(/\b(claude|codex|agy|antigravity(?:-cli)?|opencode|pi|gemini)\b/i);
    if (m) return normalizeAgentToken(m[1]);
  }
  for (let i = 0; i < Math.min(parts.length, 4); i++) {
    const k = normalizeAgentToken(parts[i]);
    if (k) return k;
  }
  return "";
}

/**
 * Normalize the agent kind for a live terminal (`claude` | `codex` | `agy` | `opencode` | `pi` | `gemini` | `shell`).
 */
export function detectCarryOverAgentKind(term, agentObj = null) {
  const candidates = [
    agentObj?.program?.key,
    term?.program?.key,
    term?.agent,
    typeof term?.status === "object" && term?.status ? term.status.app : "",
    term?.foreground?.name,
  ];
  for (let i = 0; i < candidates.length; i++) {
    const k = normalizeAgentToken(candidates[i]);
    if (k) return k;
  }
  const fromFg = detectKindFromArgv(term?.foreground?.argv);
  if (fromFg) return fromFg;
  const fromArgv = detectKindFromArgv(term?.argv);
  if (fromArgv) return fromArgv;
  return "shell";
}

function argvHasFlag(argv, flag) {
  if (!Array.isArray(argv)) return false;
  for (const tok of argv) {
    const s = String(tok ?? "");
    if (s === flag) return true;
    if (s.includes(" ") && new RegExp(`(?:^|\\s)${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`).test(s)) {
      return true;
    }
  }
  return false;
}

/**
 * Build the CLI resume argv for carrying a live agent session over to a newly isolated remote Session.
 */
export function buildCarryOverResumeArgv({ agentKind, sessionId, argv, foregroundArgv } = {}) {
  const sid = String(sessionId ?? "").trim();
  if (!sid) return null;
  const kind = normalizeAgentToken(agentKind);
  if (kind === "claude") {
    const hasSkip = argvHasFlag(foregroundArgv, "--dangerously-skip-permissions")
      || argvHasFlag(argv, "--dangerously-skip-permissions");
    return hasSkip
      ? ["claude", "--dangerously-skip-permissions", "--resume", sid]
      : ["claude", "--resume", sid];
  }
  if (kind === "codex") return ["codex", "--no-daemon", "resume", sid];
  if (kind === "agy") return ["agy", "--conversation", sid];
  if (kind === "opencode") return ["opencode", "--session", sid];
  if (kind === "pi") return ["pi", "--session", sid];
  if (kind === "gemini") return ["gemini", "--resume", sid];
  return null;
}

function shellQuotePosix(arg) {
  const s = String(arg ?? "");
  if (!s) return "''";
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

function psQuoteWin(arg) {
  return `'${String(arg ?? "").replace(/'/g, "''")}'`;
}

/**
 * Wrap a carry-over resume argv for remote execution via POSIX `/bin/sh -c "cd ... && exec ..."`
 * (or PowerShell when `cwd` is a Windows drive path).
 */
export function buildRemoteCarryOverShellArgv(resumeArgv, cwd = "") {
  if (!Array.isArray(resumeArgv) || resumeArgv.length === 0) return null;
  const argv = resumeArgv.map((x) => String(x ?? "")).filter(Boolean);
  if (!argv.length) return null;
  const dir = String(cwd ?? "").trim();
  if (/^[a-zA-Z]:[\\/]/.test(dir)) {
    const winDir = dir.replace(/\//g, "\\");
    const runExpr = `& ${argv.map(psQuoteWin).join(" ")}`;
    return ["powershell.exe", "-NoExit", "-Command", `Set-Location -LiteralPath ${psQuoteWin(winDir)}; ${runExpr}`];
  }
  const line = argv.map(shellQuotePosix).join(" ");
  const execBody = dir ? `cd ${shellQuotePosix(dir)} && exec ${line}` : `exec ${line}`;
  return ["/bin/sh", "-c", execBody];
}

function pathBaseName(p) {
  const parts = String(p ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

function cleanCarryOverTitle(raw) {
  return String(raw ?? "")
    .replace(/^(?:π\s*-\s*|OC\s*\|\s*|✳\s*|\[ [!.] \] )/, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseCatalogLinkKey(linkKey, expectedMachine = "") {
  const s = String(linkKey ?? "").trim();
  if (!s) return { agent: "", id: "" };
  const parts = s.split(":");
  if (parts.length >= 3 && (!expectedMachine || parts[0] === expectedMachine)) {
    const agent = normalizeAgentToken(parts[1]);
    const id = cleanCarryOverSessionToken(parts.slice(2).join(":"));
    if (agent && id) return { agent, id };
  }
  if (parts.length >= 2) {
    const agent = normalizeAgentToken(parts[0]);
    const id = cleanCarryOverSessionToken(parts.slice(1).join(":"));
    if (agent && id) return { agent, id };
  }
  return { agent: "", id: "" };
}

/**
 * Collect live terminal/agent candidates on a remote machine so the user can choose which
 * sessions belong to them and should be auto-restored in the new isolated Session.
 */
export function collectCarryOverCandidates(
  machineName,
  { terminals = [], agents = [], panes = [], spaces = [], catalogLinks = null } = {},
  { defaultChecked = false } = {},
) {
  const targetMachine = String(machineName ?? "").trim();
  if (!targetMachine) return [];

  const agentByAddr = new Map();
  for (const a of Array.isArray(agents) ? agents : []) {
    const addr = String(a?.address ?? "").trim();
    if (addr && !agentByAddr.has(addr)) agentByAddr.set(addr, a);
  }
  const paneByTerm = new Map();
  const paneById = new Map();
  for (const p of Array.isArray(panes) ? panes : []) {
    if (!p || typeof p !== "object") continue;
    if (p.terminal && !paneByTerm.has(p.terminal)) paneByTerm.set(p.terminal, p);
    if (p.pane && !paneById.has(p.pane)) paneById.set(p.pane, p);
  }
  const spaceById = new Map();
  const tabInfoById = new Map();
  for (const s of Array.isArray(spaces) ? spaces : []) {
    if (!s || typeof s !== "object") continue;
    if (s.id) spaceById.set(s.id, s);
    for (const tb of Array.isArray(s.tabs) ? s.tabs : []) {
      if (tb?.id && !tabInfoById.has(tb.id)) tabInfoById.set(tb.id, { space: s, tab: tb });
    }
  }

  const seen = new Set();
  const out = [];
  for (const t of Array.isArray(terminals) ? terminals : []) {
    if (!t || typeof t !== "object" || t.state !== "live") continue;
    const addr = String(t.address ?? t.id ?? "").trim();
    if (!addr || seen.has(addr)) continue;
    if (extractMachineFromAddress(addr) !== targetMachine) continue;
    seen.add(addr);

    const agent = agentByAddr.get(addr) ?? null;
    const pane = paneByTerm.get(addr) ?? (agent?.pane ? paneById.get(agent.pane) : null) ?? null;
    const tabId = pane?.tab || agent?.tab || t.labels?.["herdr.tab"] || "";
    const tabInfo = tabId ? tabInfoById.get(tabId) : null;
    const space = tabInfo?.space
      ?? (t.labels?.["herdr.space"] ? spaceById.get(t.labels["herdr.space"]) : null)
      ?? (agent?.space ? spaceById.get(agent.space) : null)
      ?? null;

    const spaceId = String(space?.id || agent?.space || t.labels?.["herdr.space"] || "").trim();
    const spaceName = String(space?.name || agent?.space_name || "").trim();
    const spaceFolder = String(space?.folder || "").trim();
    const cwd = String(pane?.cwd || t.foreground?.cwd || t.cwd || spaceFolder || "").trim();
    const linked = catalogLinks && typeof catalogLinks === "object" && Object.hasOwn(catalogLinks, addr)
      ? parseCatalogLinkKey(catalogLinks[addr], targetMachine)
      : { agent: "", id: "" };
    const detectedKind = detectCarryOverAgentKind(t, agent);
    const agentKind = detectedKind !== "shell" ? detectedKind : (linked.agent || "shell");
    const sessionId = extractCarryOverSessionId(t) || linked.id;
    const resumeArgv = buildCarryOverResumeArgv({
      agentKind,
      sessionId,
      argv: t.argv,
      foregroundArgv: t.foreground?.argv,
    });
    const canResume = Boolean(resumeArgv);
    const title = cleanCarryOverTitle(
      tabInfo?.tab?.name || agent?.tab_name || agent?.title || agent?.name || t.title || "",
    ) || (agentKind !== "shell" ? agentKind : pathBaseName(cwd) || "shell");
    const status = String(
      agent?.status || (typeof t.status === "string" ? t.status : t.status?.state) || "shell",
    ).trim() || "shell";

    out.push({
      address: addr,
      machine: targetMachine,
      spaceId,
      spaceName,
      spaceFolder,
      cwd,
      title,
      agentKind,
      sessionId,
      resumeArgv,
      canResume,
      status,
      checked: Boolean(defaultChecked && resumeArgv),
    });
  }

  out.sort((a, b) => Number(b.canResume) - Number(a.canResume));
  return out;
}

/**
 * Group checked carry-over candidates by `(spaceName, cwd)` preserving order so tabs sharing
 * a workspace folder open cleanly inside one Space.
 */
export function groupCarryOverBySpace(selectedItems) {
  const groups = [];
  const byKey = new Map();
  for (const item of Array.isArray(selectedItems) ? selectedItems : []) {
    if (!item || typeof item !== "object") continue;
    const cwd = String(item.cwd || item.spaceFolder || "").trim();
    const spaceName = String(item.spaceName || pathBaseName(cwd) || "workspace").trim();
    const key = `${spaceName}\0${cwd}`;
    let grp = byKey.get(key);
    if (!grp) {
      grp = { spaceName, cwd, items: [] };
      byKey.set(key, grp);
      groups.push(grp);
    }
    grp.items.push(item);
  }
  return groups;
}
