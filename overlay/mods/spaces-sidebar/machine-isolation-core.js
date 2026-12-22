// Pure, zero-dependency remote Session isolation & muted remote-agent guardrails
// shared across `spaces-sidebar` and `mark-agents-unread` (runs in QuickJS and Node tests).
//
// Synced via `scripts/sync-shared.mjs` (canonical source: overlay/mods/spaces-sidebar/machine-isolation-core.js).

export const SWITCH_SESSION_KEY = "spaces-sidebar.switchSession";
export const OPEN_ISOLATION_KEY = "spaces-sidebar.openIsolation";
export const MACHINE_META_KEY = "spaces-sidebar.machineMeta";
export const MUTED_AGENTS_KEY = "agents.muted";
export const SHARED_DISMISSED_KEY = "spaces-sidebar.sharedPromptDismissed";
export const PEER_PROBE_TTL_MS = 180_000;
export const PEER_PROBE_RETRY_MS = 60_000;

const SESSION_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SHELL_BINS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "ash", "pwsh", "powershell", "powershell.exe", "cmd", "cmd.exe"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function isSafeKey(key) {
  return typeof key === "string" && key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

/**
 * Extract the `<machine>` prefix from a remote Herdr address (`<machine>/t12` or `<machine>/sp1`).
 * Local bare addresses return null.
 */
export function extractMachineFromAddress(addr) {
  const s = String(addr ?? "").trim();
  const idx = s.indexOf("/");
  if (idx <= 0) return null;
  const prefix = s.slice(0, idx);
  return isSafeKey(prefix) ? prefix : null;
}

/**
 * True when a configured remote machine is running on the shared `default` core session
 * (i.e. no dedicated `--session <name>` isolation is active).
 */
export function isSharedDefaultSession(machine) {
  if (!machine || typeof machine !== "object") return false;
  const name = typeof machine.name === "string" ? machine.name.trim() : "";
  if (!name) return false;
  const session = typeof machine.session === "string" ? machine.session.trim() : "";
  return !session;
}

/**
 * Validate a user-provided Herdr `--session <name>` slug.
 * - Trims whitespace.
 * - When `allowDefault` is true, empty string or `"default"` (case-insensitive) resolves to `{ ok: true, session: null, isDefault: true }`.
 * - Otherwise requires `[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}` and rejects `"default"` (case-insensitive).
 */
export function validateSessionName(raw, { allowDefault = false } = {}) {
  const trimmed = String(raw ?? "").trim();
  if (allowDefault && (!trimmed || trimmed.toLowerCase() === "default")) {
    return { ok: true, session: null, isDefault: true };
  }
  if (!trimmed) {
    return { ok: false, reason: "Session 名称不能为空" };
  }
  if (trimmed.toLowerCase() === "default") {
    return { ok: false, reason: "不能使用保留名 default，如需恢复共享请点击「切回共享 default」" };
  }
  if (trimmed.length > 32) {
    return { ok: false, reason: "Session 名称不能超过 32 个字符" };
  }
  if (!SESSION_NAME_RE.test(trimmed)) {
    return { ok: false, reason: "仅支持字母或数字开头，包含字母、数字、.、_、-（不含空格或特殊符号）" };
  }
  return { ok: true, session: trimmed, isDefault: false };
}

/**
 * Derive a safe, sanitized default isolated session slug from a POSIX or Windows home path.
 * Never hardcodes personal usernames; falls back to `"me"` if empty or `"default"`.
 */
export function defaultIsolatedSessionName(homePath) {
  const raw = String(homePath ?? "").replace(/[\\/]+$/, "");
  const parts = raw.split(/[\\/]/).filter(Boolean);
  const leaf = parts.length ? parts[parts.length - 1] : "";
  const cleaned = leaf
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_.]+$/, "")
    .slice(0, 32);
  if (!cleaned || cleaned === "default" || !SESSION_NAME_RE.test(cleaned)) return "me";
  return cleaned;
}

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
 * Normalize persisted/shared muted-agents store.
 * Shape: `{ v: 1, agents: { [address]: { title, machine, at } }, machines: { [machineName]: { at } } }`
 */
export function normalizeMutedStore(raw) {
  const agents = {};
  const machines = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (raw.agents && typeof raw.agents === "object" && !Array.isArray(raw.agents)) {
      for (const [k, v] of Object.entries(raw.agents)) {
        if (!isSafeKey(k) || !v || typeof v !== "object") continue;
        const title = typeof v.title === "string" ? v.title.slice(0, 120) : "";
        const machine = typeof v.machine === "string" && v.machine.trim()
          ? v.machine.trim()
          : (extractMachineFromAddress(k) ?? "");
        const at = Number.isFinite(Number(v.at)) ? Number(v.at) : 0;
        agents[k] = { title, machine, at };
      }
    }
    if (raw.machines && typeof raw.machines === "object" && !Array.isArray(raw.machines)) {
      for (const [k, v] of Object.entries(raw.machines)) {
        if (!isSafeKey(k) || !v || typeof v !== "object") continue;
        const at = Number.isFinite(Number(v.at)) ? Number(v.at) : 0;
        machines[k] = { at };
      }
    }
  }
  return { v: 1, agents, machines };
}

export function canonMutedStore(store) {
  const s = normalizeMutedStore(store);
  return JSON.stringify([
    Object.entries(s.agents).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    Object.entries(s.machines).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
}

export function toggleMutedAgent(store, address, meta = {}, now = Date.now()) {
  const next = normalizeMutedStore(store);
  const key = String(address ?? "").trim();
  if (!isSafeKey(key)) return next;
  if (Object.hasOwn(next.agents, key)) {
    delete next.agents[key];
  } else {
    const title = typeof meta?.title === "string" ? meta.title.slice(0, 120) : "";
    const machine = typeof meta?.machine === "string" && meta.machine.trim()
      ? meta.machine.trim()
      : (extractMachineFromAddress(key) ?? "");
    next.agents[key] = {
      title,
      machine,
      at: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
    };
  }
  return next;
}

export function toggleMutedMachine(store, machineName, now = Date.now()) {
  const next = normalizeMutedStore(store);
  const key = String(machineName ?? "").trim();
  if (!isSafeKey(key)) return next;
  if (Object.hasOwn(next.machines, key)) {
    delete next.machines[key];
  } else {
    next.machines[key] = {
      at: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
    };
  }
  return next;
}

export function clearMutedAll(_store) {
  return { v: 1, agents: {}, machines: {} };
}

export function isMachineMuted(store, machineName) {
  if (!store || typeof store !== "object") return false;
  const key = String(machineName ?? "").trim();
  if (!isSafeKey(key)) return false;
  const machines = store.machines;
  return Boolean(machines && typeof machines === "object" && Object.hasOwn(machines, key) && machines[key]);
}

export function isAgentMuted(store, agentOrAddress) {
  if (!store || typeof store !== "object") return false;
  const isObj = Boolean(agentOrAddress && typeof agentOrAddress === "object");
  const addr = String(isObj ? (agentOrAddress.address ?? "") : (agentOrAddress ?? "")).trim();
  if (isSafeKey(addr) && store.agents && typeof store.agents === "object" && Object.hasOwn(store.agents, addr) && store.agents[addr]) {
    return true;
  }
  const machineName = (isObj && typeof agentOrAddress.machine === "string" && agentOrAddress.machine.trim())
    || extractMachineFromAddress(addr)
    || (isObj && typeof agentOrAddress.space === "string" ? extractMachineFromAddress(agentOrAddress.space) : null);
  return Boolean(machineName && isMachineMuted(store, machineName));
}

export function filterMutedAgents(list, store) {
  const norm = normalizeMutedStore(store);
  const visible = [];
  const muted = [];
  for (const a of Array.isArray(list) ? list : []) {
    if (isAgentMuted(norm, a)) muted.push(a);
    else visible.push(a);
  }
  return { visible, muted };
}

/**
 * Normalize remote machine metadata published by `spaces-sidebar` from `hc machine ls --json`
 * so `mark-agents-unread` can surface shared-default status and launch Session isolation directly.
 */
export function normalizeMachineMetaMap(raw) {
  const out = {};
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === "object" ? Object.values(raw) : []);
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const name = typeof m.name === "string" ? m.name.trim() : "";
    if (!isSafeKey(name)) continue;
    const session = typeof m.session === "string" && m.session.trim() ? m.session.trim() : null;
    out[name] = {
      name,
      id: typeof m.id === "string" && m.id.trim() ? m.id.trim() : null,
      target: typeof m.target === "string" ? m.target.trim() : "",
      via: Boolean(m.via),
      temporary: Boolean(m.temporary),
      session,
      state: typeof m.state === "string" ? m.state.trim() : "",
      peerProbeOk: Boolean(m.peerProbeOk),
      peerCount: Number.isFinite(Number(m.peerCount)) ? Math.max(0, Math.floor(Number(m.peerCount))) : 0,
      peers: Array.isArray(m.peers) ? m.peers.filter((x) => typeof x === "string" && x.trim()).slice(0, 16) : [],
    };
  }
  return out;
}

/**
 * Return true when an incoming Herdr toast (`agent.focus` / `pane.focus`) targets a muted
 * remote agent or muted remote machine, so muted hosts never pop clickable focus-jumping toasts.
 */
export function shouldSuppressToast(toastProps, mutedStore, { agents = [], panes = [] } = {}) {
  if (!toastProps || typeof toastProps !== "object") return false;
  const action = toastProps.action;
  if (!action || typeof action !== "object") return false;
  const actName = String(action.name ?? "");
  if (actName !== "agent.focus" && actName !== "pane.focus") return false;
  const args = action.args && typeof action.args === "object" ? action.args : {};
  const norm = normalizeMutedStore(mutedStore);
  const terminal = typeof args.terminal === "string" ? args.terminal.trim() : "";
  if (terminal) return isAgentMuted(norm, terminal);
  const paneId = typeof args.pane === "string" ? args.pane.trim() : "";
  if (!paneId) return false;
  const pane = (Array.isArray(panes) ? panes : []).find((p) => p && p.pane === paneId);
  if (pane?.terminal) return isAgentMuted(norm, pane.terminal);
  const ag = (Array.isArray(agents) ? agents : []).find((a) => a && a.pane === paneId);
  if (ag) return isAgentMuted(norm, ag);
  return false;
}

/**
 * Build `hc machine add` arguments for adding a remote host, defaulting to an isolated `--session <slug>`.
 */
export function buildAddMachineArgs(target, { isolate = true, sessionName = "", json = true } = {}) {
  const t = String(target ?? "").trim();
  if (!t) return { ok: false, reason: "请输入远端 SSH 目标" };
  if (isolate) {
    const res = validateSessionName(sessionName, { allowDefault: false });
    if (!res.ok) return { ok: false, reason: res.reason };
    const cliArgs = ["machine", "add", t, "--session", res.session];
    return {
      ok: true,
      args: json ? [...cliArgs, "--json"] : [...cliArgs],
      cliArgs,
      session: res.session,
    };
  }
  const cliArgs = ["machine", "add", t];
  return {
    ok: true,
    args: json ? [...cliArgs, "--json"] : [...cliArgs],
    cliArgs,
    session: null,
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

/**
 * Classify shared-default multi-peer risk for a remote machine.
 * Solo hosts (`peers <= 1`) and unprobed hosts never trigger noisy multi-peer badges or banners.
 */
export function classifySharedDefaultRisk(machine, peerProbe = null) {
  if (!isSharedDefaultSession(machine)) {
    return { kind: "isolated", peerCount: 0, peers: [], isMultiPeer: false };
  }
  if (peerProbe?.ok && Number(peerProbe.peerCount) >= 2) {
    return {
      kind: "multi-peer",
      peerCount: Math.floor(Number(peerProbe.peerCount)),
      peers: Array.isArray(peerProbe.peers) ? peerProbe.peers.filter((x) => typeof x === "string" && x.trim()) : [],
      isMultiPeer: true,
    };
  }
  if (peerProbe?.ok && Number(peerProbe.peerCount) <= 1) {
    return {
      kind: "solo-default",
      peerCount: Math.max(0, Math.floor(Number(peerProbe.peerCount) || 0)),
      peers: Array.isArray(peerProbe.peers) ? peerProbe.peers.filter((x) => typeof x === "string" && x.trim()) : [],
      isMultiPeer: false,
    };
  }
  return { kind: "unknown-default", peerCount: 0, peers: [], isMultiPeer: false };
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
