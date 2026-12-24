// Pure Agent Compact state & command resolver.
// QuickJS (Herdr mod runtime) + Node.js testable.
import { stripAnsiCodes } from "./agent-draft.js";

export const SH_COMPACT_STATE = "agent-orchestrator.compact-state";

export const COMPACT_PRESETS = [
  { id: "default", label: "立即压缩上下文", focus: "", hint: "/compact" },
  {
    id: "code",
    label: "压缩并保留代码改动与验证要点",
    focus: "保留当前代码改动、关键决策、未完成事项与验证结论",
    hint: "代码要点",
  },
  {
    id: "todo",
    label: "压缩并聚焦剩余待办",
    focus: "仅保留目标、当前进展与下一步待办，丢弃已解决的排查细节",
    hint: "剩余待办",
  },
  { id: "queue", label: "完成后自动压缩（入队）", focus: "", forceQueue: true, hint: "队首入队" },
];

export const COMPACT_AGENT_REGISTRY = {
  claude: { command: "/compact", supportsFocus: true, supported: true },
  antigravity: { command: "/compact", supportsFocus: true, supported: true },
  codex: { command: "/compact", supportsFocus: false, supported: true },
  pi: { command: "/compact", supportsFocus: true, supported: true },
  opencode: { command: "/compact", supportsFocus: false, supported: true },
  gemini: { command: "/compress", supportsFocus: false, supported: true },
  kimi: { command: "/compact", supportsFocus: true, supported: true },
  cursor: { command: "/compact", supportsFocus: true, supported: true },
  "copilot-cli": { command: "/compact", supportsFocus: true, supported: true },
  goose: { command: "/compact", supportsFocus: true, supported: true },
  crush: { command: "/compact", supportsFocus: true, supported: true },
  vibe: { command: "/compact", supportsFocus: true, supported: true },
  grok: { command: "/compact", supportsFocus: true, supported: true },
  kiro: { command: "/compact", supportsFocus: true, supported: true },
};

export const BARE_SHELL_KEYS = new Set([
  "zsh",
  "bash",
  "sh",
  "fish",
  "dash",
  "ksh",
  "tcsh",
  "pwsh",
  "powershell",
  "cmd",
  "nu",
  "nushell",
]);

const AGENT_ALIASES = {
  agy: "antigravity",
  "antigravity-cli": "antigravity",
  "antigravity cli": "antigravity",
  antigravity_cli: "antigravity",
  "claude-code": "claude",
  "claude code": "claude",
  claude_code: "claude",
  "openai codex": "codex",
  "openai-codex": "codex",
  "codex cli": "codex",
  "codex-cli": "codex",
  "gemini cli": "gemini",
  "gemini-cli": "gemini",
  gemini_cli: "gemini",
  "open-code": "opencode",
  "open code": "opencode",
  copilot: "copilot-cli",
  "copilot cli": "copilot-cli",
  "github-copilot": "copilot-cli",
  "gh-copilot": "copilot-cli",
  "pi-coding-agent": "pi",
  "pi agent": "pi",
};

const COMPACT_CMD_RE = /^\/(?:compact|compress)(?:\s+[\s\S]*)?$/i;

export function normalizeAgentKey(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim().toLowerCase();
  if (!s) return "";
  if (s.includes("/") || s.includes("\\")) {
    const parts = s.split(/[\\/]+/).filter(Boolean);
    s = parts[parts.length - 1] || "";
  }
  s = s.replace(/^-+/, "").replace(/\.exe$/i, "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  return AGENT_ALIASES[s] || s;
}

export function isShellKey(raw) {
  const key = normalizeAgentKey(raw);
  return Boolean(key && BARE_SHELL_KEYS.has(key));
}

export function findCompactPreset(presetId) {
  const id = String(presetId || "").trim().toLowerCase();
  return COMPACT_PRESETS.find((p) => p.id === id) || COMPACT_PRESETS[0];
}

export function resolveCompactCommand(agentKey, focusNote = "") {
  const key = normalizeAgentKey(agentKey);
  if (key && BARE_SHELL_KEYS.has(key)) {
    return {
      ok: false,
      supported: false,
      reason: "shell",
      agentKey: key,
      command: null,
      supportsFocus: false,
      focusApplied: false,
      text: "",
    };
  }
  const spec = COMPACT_AGENT_REGISTRY[key] || {
    command: "/compact",
    supportsFocus: true,
    supported: true,
  };
  const cleanFocus = String(focusNote ?? "").replace(/\s+/g, " ").trim();
  const focusApplied = Boolean(cleanFocus && spec.supportsFocus);
  const text = focusApplied ? `${spec.command} ${cleanFocus}` : spec.command;
  return {
    ok: true,
    supported: Boolean(spec.supported),
    reason: "",
    agentKey: key || "unknown",
    command: spec.command,
    supportsFocus: Boolean(spec.supportsFocus),
    focusApplied,
    text,
  };
}

export function isCompactCommandText(text) {
  if (typeof text !== "string") return false;
  return COMPACT_CMD_RE.test(text.trim());
}

const NOTHING_RE = /^(?:[⎿>]\s*)?(?:Error: )?(?:Compaction failed: )?(?:nothing|no messages|not enough messages) to compact/i;
const FAILED_RE = /^(?:[⎿>]\s*)?(?:Error: )?(?:Error (?:during compaction|compacting)|Compaction (?:failed|cancell?ed)|■|⚠ agent executor error)/i;
const OPENCODE_FAILED_RE = /^─*\s*✗ Compaction/;
const COMPACTED_RE = /\bcompacted\b|─ Compaction ─/i;

/**
 * What became of a compact command, by the agent's own words: "done", "empty" (nothing to compact), "failed" or "not-run".
 * Claude, Codex, OpenCode, agy and Pi all count a compaction as a turn, so `ran` is whether the turn number went up.
 */
export function compactOutcome({ ran = false, status = null, screen = "" } = {}) {
  const lines = stripAnsiCodes(screen).split("\n").map((l) => l.trim()).filter(Boolean).slice(-40);
  const msg = String(status?.msg ?? "").trim();
  if (!ran) return { kind: lines.slice(-8).some((l) => NOTHING_RE.test(l)) ? "empty" : "not-run", reason: "" };
  // The last word on the screen counts: an older attempt may still be above it, and Claude's status keeps the error of the turn before.
  for (let i = lines.length - 1; i >= 0; i--) {
    if (NOTHING_RE.test(lines[i])) return { kind: "empty", reason: "" };
    if (FAILED_RE.test(lines[i])) return { kind: "failed", reason: lines[i].replace(/^[⎿>■⚠]\s*/, "") };
    if (OPENCODE_FAILED_RE.test(lines[i])) return { kind: "failed", reason: lines[i + 1] ?? "" };
    if (COMPACTED_RE.test(lines[i])) return { kind: "done", reason: "" };
  }
  if (status?.state === "error") return NOTHING_RE.test(msg) ? { kind: "empty", reason: "" } : { kind: "failed", reason: msg };
  return { kind: "done", reason: "" };
}

/**
 * Inspect fresh `hc get --json` payload (+ optional pane/terminal metadata fallbacks)
 * to classify whether a terminal is running an Agent or a bare shell.
 */
export function detectTerminalAgent(info, { pane = null, term = null, hintAgent = "" } = {}) {
  const statusApp = info && typeof info.status === "object" ? String(info.status?.app ?? "") : "";
  const statusState = info && typeof info.status === "object"
    ? String(info.status?.state ?? info.status?.status ?? "").toLowerCase()
    : typeof info?.status === "string"
      ? info.status.toLowerCase()
      : "";
  const fgName = String(info?.foreground?.name ?? term?.foreground?.name ?? "");
  const infoProgKey = String(info?.program?.key ?? "");
  const infoProgName = String(info?.program?.name ?? "");
  const fallbackProgKey = String(pane?.program?.key ?? term?.program?.key ?? "");
  const fallbackProgName = String(pane?.program?.name ?? term?.program?.name ?? "");

  const normStatusApp = normalizeAgentKey(statusApp);
  if (normStatusApp && !BARE_SHELL_KEYS.has(normStatusApp)) {
    return { isShell: false, agentKey: normStatusApp };
  }

  if (info?.program?.agent) {
    const key = normalizeAgentKey(infoProgKey || infoProgName || hintAgent || "unknown");
    return { isShell: false, agentKey: key || "unknown" };
  }

  const normFg = normalizeAgentKey(fgName);
  if (normFg && Object.hasOwn(COMPACT_AGENT_REGISTRY, normFg)) {
    return { isShell: false, agentKey: normFg };
  }

  const hasLiveStatus = statusState === "idle" || statusState === "working" || statusState === "blocked" || statusState === "done";
  if (hasLiveStatus) {
    const picked = [infoProgKey, fallbackProgKey, hintAgent, fgName, infoProgName, fallbackProgName]
      .map(normalizeAgentKey)
      .find((k) => k && !BARE_SHELL_KEYS.has(k));
    return { isShell: false, agentKey: picked || "unknown" };
  }

  if (info?.program?.shell === true || isShellKey(fgName) || isShellKey(infoProgKey)) {
    return { isShell: true, agentKey: normalizeAgentKey(fgName || infoProgKey || infoProgName || "sh") || "sh" };
  }

  if (pane?.program?.agent || term?.program?.agent) {
    const key = normalizeAgentKey(fallbackProgKey || hintAgent || fallbackProgName || "unknown");
    if (key && !BARE_SHELL_KEYS.has(key)) {
      return { isShell: false, agentKey: key };
    }
  }

  const normHint = normalizeAgentKey(hintAgent);
  if (normHint && !BARE_SHELL_KEYS.has(normHint)) {
    return { isShell: false, agentKey: normHint };
  }

  return {
    isShell: true,
    agentKey: normalizeAgentKey(fgName || infoProgKey || fallbackProgKey || "sh") || "sh",
  };
}

export function decideCompactAction({
  terminal = "",
  status = "",
  agentKey = "",
  isShell = false,
  isRestarting = false,
  existingQueueItems = [],
  focusNote = "",
  forceQueue = false,
} = {}) {
  const addr = String(terminal ?? "").trim();
  if (!addr) {
    return { action: "reject", code: "no-terminal", reason: "当前没有可压缩的活跃终端" };
  }

  const resolved = resolveCompactCommand(agentKey, focusNote);
  if (isShell || !resolved.supported) {
    return {
      action: "reject",
      code: "shell",
      reason: "当前是普通 Shell 终端，不支持压缩上下文",
    };
  }

  if (isRestarting) {
    return {
      action: "reject",
      code: "restarting",
      reason: "该会话正在重启中，请稍后再压缩",
    };
  }

  const st = String(status ?? "").trim().toLowerCase();
  if (st === "blocked") {
    return {
      action: "reject",
      code: "blocked",
      reason: "Agent 正在等待审批或输入，请先处理后再压缩",
    };
  }

  const items = Array.isArray(existingQueueItems) ? existingQueueItems : [];
  const alreadyQueued = items.some((it) => isCompactCommandText(typeof it === "string" ? it : it?.text));
  if (alreadyQueued) {
    return {
      action: "noop",
      code: "already-queued",
      text: resolved.text,
      reason: "已排入压缩队列，无需重复触发",
    };
  }

  if (forceQueue || st === "working") {
    return {
      action: "enqueue-front",
      code: forceQueue ? "force-queue" : "working",
      text: resolved.text,
    };
  }

  return {
    action: "send-now",
    code: st || "ready",
    text: resolved.text,
  };
}

// Whether text handed to this terminal reaches an agent: a shell would run it as commands. The app
// flags an agent only once it reports its status, so a known program counts too.
export function isAgentTerminal(info) {
  if (!info || info.program?.shell) return false;
  return Object.hasOwn(COMPACT_AGENT_REGISTRY, normalizeAgentKey(info.program?.key)) || !detectTerminalAgent(info).isShell;
}
