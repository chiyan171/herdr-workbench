// Pure, zero-dependency cross-platform Session Restart engine (runs in Node, QuickJS, and property tests).
// Covers:
// - Cross-platform executable & shell normalization (POSIX + Windows paths & .exe/.cmd/.bat/.ps1)
// - Lossless flag-preserving resume/fresh argv construction (retains --model, --profile, approval flags, etc.)
// - Target-shell-aware command quoting (POSIX, Fish, PowerShell, CMD) — NEVER conflates host OS with SSH target OS
// - 3-tier pre-exit recoverability & safety preflight (Tier A / B / C, Busy/Blocked/Draft/Non-Agent/Offline)
// - Multi-dimensional post-restart readback verification (machine + address + agent + sessionId + newFgPid)
// - Log/toast secret redaction

import {
  extractTerminalMachine,
  isConfirmedShell,
  isLiveBackAtShell,
  isTerminalBusy,
  normalizeDir,
  normalizeMachine,
  shellQuote,
  stripAnsiCodes,
  terminalStatusState,
} from "./core.js";

const KNOWN_SHELL_KINDS = {
  zsh: "posix",
  bash: "posix",
  sh: "posix",
  dash: "posix",
  ash: "posix",
  ksh: "posix",
  mksh: "posix",
  tcsh: "posix",
  csh: "posix",
  fish: "fish",
  powershell: "powershell",
  pwsh: "powershell",
  cmd: "cmd",
};

const CANONICAL_AGENT_BY_BIN = {
  agy: "antigravity",
  antigravity: "antigravity",
  "antigravity-cli": "antigravity",
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  pi: "pi",
  gemini: "gemini",
  cursor: "cursor",
  kimi: "kimi",
  "kiro-cli": "kiro-cli",
  goose: "goose",
  grok: "grok",
  "copilot-cli": "copilot-cli",
  crush: "crush",
  vibe: "vibe",
};

const DEFAULT_BIN_BY_AGENT = {
  antigravity: "agy",
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
  pi: "pi",
  gemini: "gemini",
  cursor: "cursor",
  kimi: "kimi",
  "kiro-cli": "kiro-cli",
  goose: "goose",
  grok: "grok",
  "copilot-cli": "copilot-cli",
  crush: "crush",
  vibe: "vibe",
};

const EXIT_SCREEN_PRINTING_AGENTS = new Set(["antigravity", "claude", "codex", "opencode", "pi", "gemini"]);

/**
 * Normalize an executable path across POSIX & Windows (`C:\Users\...\agy.cmd`, `/usr/bin/-zsh`, `pwsh.exe`).
 */
export function normalizeBinName(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const base = s.split(/[\\/]/).pop() || "";
  return base.replace(/^-/, "").replace(/\.(exe|cmd|bat|ps1|com)$/i, "").toLowerCase();
}

export function detectTargetShell(termInfo) {
  const argv0 = normalizeBinName(Array.isArray(termInfo?.argv) ? termInfo.argv[0] : "");
  return KNOWN_SHELL_KINDS[argv0] ?? "none";
}

const RUNTIME_WRAPPERS = new Set(["node", "nodejs", "bun", "deno", "env", "python", "python3"]);

const PATH_AGENT_HINTS = [
  [/claude[-_]?code|@anthropic-ai[\\/]claude/i, "claude"],
  [/@openai[\\/]codex|[\\/]codex(?:\.[a-z0-9]+)?$/i, "codex"],
  [/antigravity|[\\/]agy(?:\.[a-z0-9]+)?$/i, "antigravity"],
  [/gemini[-_]?cli|[\\/]gemini(?:\.[a-z0-9]+)?$/i, "gemini"],
  [/opencode/i, "opencode"],
  [/pi-coding-agent|[\\/]pi(?:\.[a-z0-9]+)?$/i, "pi"],
];

/**
 * Unwrap runtime interpreter wrappers (`["node", "/path/to/bin/codex", ...]` or `["node.exe", "C:\\...\\claude-code\\cli.js", ...]`).
 * Returns `{ agent, bin, launchPrefix, rest }` so both Windows npm CLIs and POSIX shebang CLIs parse and relaunch cleanly.
 */
export function unwrapAgentArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return null;
  const arr = argv.map((a) => String(a ?? "")).filter(Boolean);
  if (!arr.length) return null;
  const bin0 = normalizeBinName(arr[0]);
  if (CANONICAL_AGENT_BY_BIN[bin0]) {
    return { agent: CANONICAL_AGENT_BY_BIN[bin0], bin: bin0, launchPrefix: [arr[0]], rest: arr.slice(1) };
  }
  if (RUNTIME_WRAPPERS.has(bin0) && arr.length >= 2) {
    // Unwrap nested runtime wrappers (`env -S node /path/to/codex`, `env KEY=val node ...`, `node --no-warnings ...`)
    let idx = 1;
    while (idx < arr.length) {
      const tok = arr[idx];
      if (tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || RUNTIME_WRAPPERS.has(normalizeBinName(tok))) {
        idx++;
        continue;
      }
      break;
    }
    if (idx < arr.length) {
      const target = arr[idx];
      const bin1 = normalizeBinName(target);
      let agent = CANONICAL_AGENT_BY_BIN[bin1] || "";
      if (!agent) {
        for (const [re, name] of PATH_AGENT_HINTS) {
          if (re.test(target)) { agent = name; break; }
        }
      }
      if (agent) {
        return { agent, bin: bin1 || agent, launchPrefix: arr.slice(0, idx + 1), rest: arr.slice(idx + 1) };
      }
    }
  }
  return null;
}

export function inferCanonicalAgent(termInfo) {
  if (!termInfo || typeof termInfo !== "object") return null;
  const fgUnwrapped = unwrapAgentArgv(termInfo.foreground?.argv);
  if (fgUnwrapped?.agent) return fgUnwrapped.agent;
  const termUnwrapped = unwrapAgentArgv(termInfo.argv);
  if (termUnwrapped?.agent) return termUnwrapped.agent;
  const candidates = [
    termInfo.program?.key,
    typeof termInfo.status === "object" ? termInfo.status?.app : "",
    termInfo.agent,
    Array.isArray(termInfo.foreground?.argv) ? termInfo.foreground.argv[0] : "",
    termInfo.foreground?.name,
    Array.isArray(termInfo.argv) ? termInfo.argv[0] : "",
  ];
  for (let i = 0; i < candidates.length; i++) {
    const bin = normalizeBinName(candidates[i]);
    if (!bin || KNOWN_SHELL_KINDS[bin]) continue;
    if (CANONICAL_AGENT_BY_BIN[bin]) return CANONICAL_AGENT_BY_BIN[bin];
  }
  return null;
}

/**
 * Cross-platform resume ID parser (handles Windows backslash/.exe paths AND node/bun/env wrappers).
 */
export function parseSessionFromArgv(argv) {
  const unwrapped = unwrapAgentArgv(argv);
  if (!unwrapped) return null;
  const { agent, bin, rest } = unwrapped;

  const readFlagValue = (flags) => {
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i];
      for (let f = 0; f < flags.length; f++) {
        const fl = flags[f];
        if (tok === fl && i + 1 < rest.length && rest[i + 1] && !rest[i + 1].startsWith("-")) {
          return rest[i + 1];
        }
        if (tok.startsWith(`${fl}=`) && tok.length > fl.length + 1) {
          return tok.slice(fl.length + 1);
        }
      }
    }
    return "";
  };

  let sessionId = "";
  if (agent === "antigravity") {
    sessionId = readFlagValue(["--conversation", "--resume", "-r"]);
  } else if (agent === "claude") {
    // Ignore `--resume <id> --fork-session` as original session ID (fork creates a new session).
    if (!rest.includes("--fork-session")) {
      sessionId = readFlagValue(["--resume", "-r", "--session-id"]);
    }
  } else if (agent === "codex") {
    const idx = rest.findIndex((t) => t === "resume");
    if (idx >= 0 && rest[idx + 1] && !rest[idx + 1].startsWith("-")) {
      sessionId = rest[idx + 1];
    }
  } else if (agent === "opencode") {
    sessionId = readFlagValue(["--session", "-s"]);
  } else if (agent === "pi") {
    sessionId = readFlagValue(["--session"]);
  } else if (agent === "gemini") {
    sessionId = readFlagValue(["--resume", "-r"]);
  }

  return { agent, bin, sessionId: sessionId || "" };
}

// Per CLI, from its own `--help` (claude 2.1, codex 0.174, agy 1.5, opencode 2.4): flags whose next token is
// their value, and flags taking every token up to the next flag. Any other bare token is a launch prompt
// (claude/codex/agy; opencode's is its directory and stays).
const VALUE_FLAGS = {
  claude: ["--agent", "--agents", "--append-system-prompt", "--autocompact", "--cloud", "--debug-file", "--effort", "--environment",
    "--fallback-model", "--from-pr", "--input-format", "--json-schema", "--max-budget-usd", "--model", "--output-format",
    "--permission-mode", "--permission-prompts", "--plugin-dir", "--plugin-url", "--prompt-suggestions", "--remote-control",
    "--remote-control-session-name-prefix", "--session-id", "--setting-sources", "--settings", "--system-prompt",
    "--system-prompt-snapshot", "--teleport", "-d", "--debug", "-n", "--name", "-r", "--resume", "-w", "--worktree"],
  codex: ["-c", "--config", "--enable", "--disable", "--remote", "--remote-auth-token-env", "--env", "-m", "--model",
    "--local-provider", "-p", "--profile", "-s", "--sandbox", "-C", "--cd", "--add-dir", "-a", "--ask-for-approval"],
  antigravity: ["--add-dir", "--agent", "--effort", "--input-format", "--json-schema", "--log-file", "--mode", "--model",
    "--output-format", "--print-timeout", "--project", "--settings", "--conversation", "-r", "--resume", "-i", "--prompt-interactive"],
};
const MANY_FLAGS = {
  claude: ["--add-dir", "--allowedTools", "--allowed-tools", "--betas", "--disallowedTools", "--disallowed-tools", "--file", "--mcp-config", "--tools"],
  codex: ["-i", "--image"],
};
// "Continue the last one" fights a named session (resume) and isn't a fresh start: dropped in both modes.
const CONTINUE_FLAGS = { claude: ["--fork-session", "--continue", "-c"], antigravity: ["--continue", "-c"], opencode: ["--continue", "-c"] };
// Dropped on resume only, with their value: they would act again on the resumed conversation.
const RESUME_DROP_VALUE_FLAGS = { antigravity: ["-i", "--prompt-interactive"], opencode: ["--prompt", "-p"] };
const RESUME_DROP_FLAGS = { antigravity: ["--new-project"] };

/**
 * Strip ONLY session-binding flags from an argv while preserving ALL user model/profile/approval/sandbox flags.
 * On resume also the launch prompt (`claude "fix the bug"`), which would otherwise be sent again into the
 * resumed conversation.
 */
function stripSessionFlags(agent, rawArgs, mode = "resume") {
  const args = rawArgs.map((a) => String(a ?? "")).filter(Boolean);
  const out = [];
  const resume = mode === "resume";
  const valueFlags = new Set(VALUE_FLAGS[agent] ?? []);
  const manyFlags = new Set(MANY_FLAGS[agent] ?? []);
  const continueFlags = new Set(CONTINUE_FLAGS[agent] ?? []);
  const dropValue = new Set(resume ? RESUME_DROP_VALUE_FLAGS[agent] ?? [] : []);
  const dropBool = new Set(resume ? RESUME_DROP_FLAGS[agent] ?? [] : []);
  const promptIsPositional = resume && Boolean(VALUE_FLAGS[agent]);
  const isFlag = (t) => t.startsWith("-") && t !== "-";
  let afterCodexResume = false;
  const valueFlagsByAgent = {
    antigravity: ["--conversation", "--resume", "-r"],
    claude: ["--resume", "-r", "--session-id"],
    opencode: ["--session", "-s"],
    pi: ["--session"],
    gemini: ["--resume", "-r"],
  };
  const dropValFlags = new Set(valueFlagsByAgent[agent] ?? []);

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (continueFlags.has(tok) || dropBool.has(tok)) continue;
    if (agent === "codex" && tok === "resume") {
      if (i + 1 < args.length && !args[i + 1].startsWith("-")) i++;
      afterCodexResume = true;
      continue;
    }
    // `codex resume --last|--all` pick a session themselves.
    if (afterCodexResume && (tok === "--last" || tok === "--all")) continue;
    if (dropValFlags.has(tok) || dropValue.has(tok)) {
      if (i + 1 < args.length && !args[i + 1].startsWith("-")) i++;
      continue;
    }
    let matchedEq = false;
    for (const fl of [...dropValFlags, ...dropValue]) {
      if (tok.startsWith(`${fl}=`)) { matchedEq = true; break; }
    }
    if (matchedEq) continue;
    if (isFlag(tok)) {
      out.push(tok);
      if (tok.includes("=")) continue;
      if (valueFlags.has(tok) && i + 1 < args.length && !isFlag(args[i + 1])) out.push(args[++i]);
      else if (manyFlags.has(tok)) while (i + 1 < args.length && !isFlag(args[i + 1])) out.push(args[++i]);
      continue;
    }
    // A bare token: the launch prompt, not sent again into the resumed conversation.
    if (promptIsPositional) continue;
    out.push(tok);
  }
  return out;
}

/**
 * Build a lossless launch argv for either `resume` or `fresh` mode:
 * - Preserves original executable path/name (or canonical CLI name)
 * - Preserves ALL user flags (`--model`, `--profile`, `--effort`, `--dangerously-skip-permissions`, `--sandbox`, etc.)
 * - Injects/replaces ONLY the session resume flag for `mode === "resume"`, or strips it for `mode === "fresh"`.
 */
export function buildPreservedRestartArgv({
  fgArgv = [],
  agent = "",
  sessionId = "",
  mode = "resume",
  fallbackResumeArgv = [],
  stripNoDaemon = false,
} = {}) {
  const srcArgv = Array.isArray(fgArgv) && fgArgv.length > 0
    ? fgArgv.map((x) => String(x ?? "")).filter(Boolean)
    : (Array.isArray(fallbackResumeArgv) ? fallbackResumeArgv.map((x) => String(x ?? "")).filter(Boolean) : []);

  const unwrapped = unwrapAgentArgv(srcArgv);
  const inferredAgent = agent || unwrapped?.agent || "";
  const canonicalAgent = CANONICAL_AGENT_BY_BIN[normalizeBinName(inferredAgent)] || inferredAgent;
  if (!canonicalAgent) return [];

  // Preserve original launch prefix (including node/bun wrapper if used) when it matches the agent;
  // EXCEPT normalize npm package-internal vendor binaries (`.../node_modules/.../vendor/.../bin/codex`)
  // back to the canonical CLI name (`codex`) so we never bypass the npm wrapper or pin an old nvm version.
  const isInternalVendorBin = Boolean(
    unwrapped?.launchPrefix?.length === 1
    && /[\\/]node_modules[\\/].*[\\/]vendor[\\/]/i.test(unwrapped.launchPrefix[0]),
  );
  const launchPrefix = (unwrapped && unwrapped.agent === canonicalAgent && !isInternalVendorBin)
    ? unwrapped.launchPrefix
    : [DEFAULT_BIN_BY_AGENT[canonicalAgent] || canonicalAgent];

  let preservedFlags = (unwrapped && unwrapped.agent === canonicalAgent)
    ? stripSessionFlags(canonicalAgent, unwrapped.rest, mode)
    : [];
  if (canonicalAgent === "codex" && stripNoDaemon) {
    preservedFlags = preservedFlags.filter((f) => f !== "--no-daemon");
  }

  if (mode === "fresh") {
    return [...launchPrefix, ...preservedFlags];
  }

  // mode === "resume"
  const sid = String(sessionId ?? "").trim();
  if (!sid) return [];

  if (canonicalAgent === "antigravity") {
    return [...launchPrefix, ...preservedFlags, "--conversation", sid];
  }
  if (canonicalAgent === "claude") {
    return [...launchPrefix, ...preservedFlags, "--resume", sid];
  }
  if (canonicalAgent === "codex") {
    // NEVER force-inject `--no-daemon`: Codex 0.178+ runs an `app-server-daemon` by default,
    // and forcing `--no-daemon` on a daemon-hosted session triggers "This conversation is open in another app"!
    // Preserve `--no-daemon` ONLY when the original process explicitly had it (unless stripNoDaemon is set).
    return [...launchPrefix, ...preservedFlags, "resume", sid];
  }
  if (canonicalAgent === "opencode") {
    return [...launchPrefix, ...preservedFlags, "--session", sid];
  }
  if (canonicalAgent === "pi") {
    return [...launchPrefix, ...preservedFlags, "--session", sid];
  }
  if (canonicalAgent === "gemini") {
    return [...launchPrefix, ...preservedFlags, "--resume", sid];
  }
  return Array.isArray(fallbackResumeArgv) && fallbackResumeArgv.length ? fallbackResumeArgv.map(String) : [];
}

/**
 * Quote one argument for PowerShell single-quoted literals (escapes ASCII ' and Unicode smart apostrophes).
 */
export function psQuoteArg(arg) {
  return `'${String(arg ?? "").replace(/['\u2018\u2019\u201A\u201B]/g, (ch) => ch + ch)}'`;
}

export function cmdQuoteArg(arg) {
  const s = String(arg ?? "");
  if (!s) return '""';
  if (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Build target-shell-specific clear + optional cd + launch command line.
 * Strictly follows the target terminal's actual shell (`posix` | `fish` | `powershell` | `cmd`).
 */
export function buildShellRestartCommand(argv, {
  shellKind = "posix",
  targetDir = "",
  currentCwd = "",
  clearScreen = true,
} = {}) {
  const arr = Array.isArray(argv) ? argv.map(String).filter(Boolean) : [];
  if (!arr.length) return "";
  const dir = normalizeDir(targetDir);
  const cur = normalizeDir(currentCwd);
  const needCd = Boolean(dir && dir !== "(Unknown)" && dir !== cur);

  if (shellKind === "powershell") {
    const parts = [];
    if (clearScreen) parts.push("Clear-Host");
    if (needCd) parts.push(`Set-Location -LiteralPath ${psQuoteArg(dir.replace(/\//g, "\\"))}`);
    parts.push(`& ${arr.map(psQuoteArg).join(" ")}`);
    return parts.join("; ");
  }

  if (shellKind === "cmd") {
    const launch = needCd
      ? `cd /d ${cmdQuoteArg(dir.replace(/\//g, "\\"))} && ${arr.map(cmdQuoteArg).join(" ")}`
      : arr.map(cmdQuoteArg).join(" ");
    return clearScreen ? `cls & ${launch}` : launch;
  }

  if (shellKind === "fish") {
    const launch = needCd
      ? `cd ${shellQuote(dir)}; and ${arr.map(shellQuote).join(" ")}`
      : arr.map(shellQuote).join(" ");
    return clearScreen ? `clear; ${launch}` : launch;
  }

  // Default: POSIX (zsh/bash/sh/dash/ksh)
  // NEVER gate agent launch on `clear &&`: if `clear` fails (broken terminfo or stray prefix), `&&` would abort launch!
  const launch = needCd
    ? `cd ${shellQuote(dir)} && ${arr.map(shellQuote).join(" ")}`
    : arr.map(shellQuote).join(" ");
  return clearScreen ? `clear; ${launch}` : launch;
}

export function buildShellResetCommand(shellKind = "posix") {
  if (shellKind === "powershell") return "Clear-Host";
  if (shellKind === "cmd") return "cls";
  return "clear";
}

/**
 * Encode a working directory into Pi's `~/.pi/agent/sessions/--<encoded>--/` directory name.
 * Matches Pi's real on-disk encoding: strip leading slash, replace `/`, `\`, and `:` with `-`.
 */
export function encodePiSessionDirName(cwd) {
  const clean = normalizeDir(cwd);
  if (!clean || clean === "(Unknown)") return "";
  const body = clean.replace(/^[/\\]+/, "").replace(/[/\\]+$/, "").replace(/[/\\:]/g, "-");
  return body ? `--${body}--` : "";
}

/**
 * Extract an exact live session ID already displayed on screen BEFORE exiting.
 * - Codex CLI (0.177+) prints its exact UUIDv7 in the bottom status bar (`· 0.178.0 · 01a2814a-...`),
 *   even when launched fresh as `codex` without `resume <id>`, and handles soft-wrapped UUID lines.
 */
export function extractLiveSessionIdFromScreen(agent, screenText = "") {
  const clean = stripAnsiCodes(screenText || "");
  if (!clean) return "";
  if (agent === "codex") {
    // Inspect bottom 14 lines (status bar area) and rejoin soft-wrapped UUID fragments (`01a2814a-14ec-\n  7292-...`).
    const tail = clean.split("\n").slice(-14).join("\n");
    const unwrapped = tail.replace(/([0-9a-f]{4,}-)\s*\n\s*([0-9a-f]{4,})/gi, "$1$2");
    // Match UUID following Codex's status-bar bullet separator `· <uuid>` (preferring last occurrence on screen)
    const matches = [...unwrapped.matchAll(/·\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi)];
    if (matches.length) return matches[matches.length - 1][1];
  }
  return "";
}

/**
 * Detect Codex CLI's "This conversation is open in another app" exclusive-lock screen.
 */
export function detectCodexSessionLockedScreen(screenText = "") {
  const clean = stripAnsiCodes(screenText || "");
  if (!clean) return false;
  return /This conversation is open in another app/i.test(clean)
    || /Close it there and press R to continue here/i.test(clean);
}

/**
 * Conservative heuristic for detecting unsent user draft text in known CLI TUI input boxes.
 * NOTE: Herdr Core does not expose a native `draft` field in `hc get`; this is a best-effort
 * soft guard used ONLY to elevate 1-click restart into a 3-second inline confirmation.
 */
const PLACEHOLDER_INPUT_RE = /^(?:ask\s+codex|ask\s+anything|ask\s+claude|type\s+a\s+message|send\s+a\s+message|try\s+"|enter\s+a\s+prompt|write\s+a\s+message|message\s+|what\s+would\s+you\s+like|\?\s+for\s+shortcuts|for\s+agents|\/\s+for\s+commands|press\s+|(?:auto|plan|normal|accept[- ]edits?)\s+mode:)|\(shift\+tab\s+to\s+cycle\)$/i;

export function detectUnsentDraftHeuristic(agent, screenText = "") {
  const clean = stripAnsiCodes(screenText || "");
  if (!clean) return { hasDraft: false, sample: "" };
  const lines = clean.split("\n").slice(-18);
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    // Match the bottom-most active CLI prompt line (`›`, `❯`, `>`).
    // If that active input box is empty (or placeholder), STOP immediately so we never
    // walk upward into historical sent messages (e.g. `> /compact`) in scrollback!
    const m = /^(?:›|❯|>)(?:\s*(.*))?$/.exec(raw);
    if (!m) continue;
    let body = (m[1] || "").trim();
    // Strip trailing right-aligned UI hints if any
    body = body.replace(/\s{4,}(?:tab|esc|enter|ctrl|shift|\?).*$/i, "").trim();
    // Ignore shell prompts (`user@host ... >`)
    if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+/.test(body)) continue;
    if (!body || body.length < 2) return { hasDraft: false, sample: "" };
    if (PLACEHOLDER_INPUT_RE.test(body)) return { hasDraft: false, sample: "" };
    return { hasDraft: true, sample: body.slice(0, 60) };
  }
  return { hasDraft: false, sample: "" };
}

/**
 * Detect a brand-new, 0-message empty Agent TUI (e.g., freshly opened Claude Code / Codex / AGY / Pi
 * right after editing config/MCP/hooks) even when the hosting shell terminal has `turn > 0`.
 * Strictly conservative: returns false if ANY non-placeholder user prompt appears above the active input box.
 */
export function detectBrandNewEmptyAgent(agent, screenText = "", termInfo = null) {
  const clean = stripAnsiCodes(screenText || "");
  const lines = clean ? clean.split("\n").map((l) => l.trim()).filter(Boolean) : [];
  const joined = lines.join("\n");
  // Resumed sessions start with Herdr turn === 0 even when loaded with huge conversation history!
  const resumed = Boolean(
    parseSessionFromArgv(termInfo?.foreground?.argv)?.sessionId
    || parseSessionFromArgv(termInfo?.argv)?.sessionId,
  );
  const turnCount = Number(termInfo?.turn);
  if (Number.isFinite(turnCount) && turnCount === 0 && !resumed) {
    // Still guard against a non-empty screen showing active history or non-zero cost/context.
    const hasNonZeroHistory = /\bCost\s+\$(?:[1-9]\d*|0\.(?:0*[1-9]))/i.test(joined)
      || /\bContext\b[^\n]*\b[1-9]\d*%\s*\(/i.test(joined)
      || /\bctx\s+[1-9]\d*(?:\.\d+)?%/i.test(joined)
      || /(?:^|\s)[1-9]\d*(?:\.\d+)?%\/[0-9.]+[kKmM]\b/.test(joined);
    if (!hasNonZeroHistory) return true;
  }
  if (!lines.length) return false;

  // Find the bottom-most active prompt line; if any earlier non-placeholder prompt exists above it, NOT empty!
  let lastPromptIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^(?:›|❯|>)(?:\s|$)/.test(lines[i])) {
      lastPromptIdx = i;
      break;
    }
  }
  if (lastPromptIdx > 0) {
    for (let i = 0; i < lastPromptIdx; i++) {
      const m = /^(?:›|❯|>)\s+(.+)$/.exec(lines[i]);
      if (!m) continue;
      const body = m[1].trim();
      if (!body || PLACEHOLDER_INPUT_RE.test(body)) continue;
      // Ignore shell prompts (`user@host ... >`)
      if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+/.test(body)) continue;
      return false;
    }
  }

  if (agent === "claude") {
    // Claude Code brand-new screen: `Context ... 0% (0/1.0M)` or `Cost $0.0000` / `$0.00  0s`
    return /Context\b[^\n]*\b0%\s*\(0\//i.test(joined)
      || (/\bCost\s+\$0\.0000\b/i.test(joined) && /\$0\.00\s+0s\b/i.test(joined));
  }
  if (agent === "codex") {
    return /OpenAI\s+Codex/i.test(joined) && /\b100%\s*(?:context\s+)?left\b/i.test(joined);
  }
  if (agent === "antigravity") {
    return /\bctx\s+0(?:\.0)?%/i.test(joined) && /\bREADY\b/.test(joined);
  }
  if (agent === "pi") {
    // Pi does not use `>`/`❯` prefixes for user messages, and status bars can display `0.0%` quota!
    // Never classify a multi-turn Pi terminal as empty, and require Pi's actual `0.0%/<ctx>` indicator.
    if (resumed || (Number.isFinite(turnCount) && turnCount > 0)) return false;
    return /(?:^|\s)0(?:\.0)?%\/[0-9.]+[kKmM]\b/.test(joined) && !/messages?\s*:\s*[1-9]/i.test(joined);
  }
  return false;
}

/**
 * Redact sensitive tokens/keys from any command string before showing in UI toasts or logs.
 */
export function redactCommandForLog(cmd) {
  return String(cmd ?? "")
    .replace(/(--?(?:api[-_]?key|token|secret|password|auth(?:orization)?)\s*(?:=|\s+))(?:'[^']*'|"[^"]*"|\S+)/gi, "$1[REDACTED]")
    .replace(/\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|COOKIE|AUTH)\s*=)(?:'[^']*'|"[^"]*"|\S+)/g, "$1[REDACTED]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
}

/**
 * Evaluate pre-restart recoverability tier & confirmation policy BEFORE touching the terminal.
 *
 * Tiers for `mode === "resume"`:
 * - Tier A: Exact trusted Session ID already known before exit -> 1-click when Idle/Done & no draft; 3s confirm when Busy/Blocked/Draft.
 * - Tier B: Shell-wrapped agent with no pre-exit Session ID; relies on exit-screen ID capture -> ALWAYS requires pre-exit confirmation!
 * - Tier B-empty: Confirmed brand-new empty agent (`turn === 0`, no session ID) -> restarts same CLI cleanly.
 * - Tier C: Direct-exec with no pre-exit ID or unsupported CLI -> REFUSES Resume (preserves live process, offers explicit Fresh).
 */
export function classifyRestartPreflight({
  termInfo = null,
  machineConnected = true,
  isRestarting = false,
  requestedMode = "resume", // "resume" | "fresh" | "shell-reset"
  exactSessionId = "",      // ONLY exact pre-verified ID (Pass 1 / pinnedLinks), NEVER fuzzy heuristic!
  screenText = "",
} = {}) {
  if (isRestarting) {
    return { allowed: false, code: "already-restarting", reason: "该会话正在重启中，请稍候" };
  }
  if (!machineConnected) {
    return { allowed: false, code: "machine-offline", reason: "远端设备未连接，请先恢复连接后再重启" };
  }
  if (!termInfo || termInfo.state !== "live") {
    return { allowed: false, code: "not-live", reason: "目标终端未运行或已关闭" };
  }

  const address = String(termInfo.address ?? termInfo.id ?? "");
  const machine = normalizeMachine(extractTerminalMachine(termInfo));
  const shellKind = detectTargetShell(termInfo);
  const shellWrapped = shellKind !== "none";
  const atShell = shellWrapped && (isConfirmedShell(termInfo) || isLiveBackAtShell(termInfo));
  const fgPid = termInfo.foreground?.pid || termInfo.pid || null;
  const fgName = normalizeBinName(termInfo.foreground?.name || termInfo.foreground?.argv?.[0] || "");
  const fgArgv = shellWrapped ? (Array.isArray(termInfo.foreground?.argv) ? termInfo.foreground.argv : []) : (Array.isArray(termInfo.argv) ? termInfo.argv : []);
  const status = terminalStatusState(termInfo);
  const agent = inferCanonicalAgent(termInfo);
  const busy = isTerminalBusy(termInfo);
  const blocked = status === "blocked";

  // Explicit Shell Reset mode
  if (requestedMode === "shell-reset") {
    if (!shellWrapped) {
      return { allowed: false, code: "not-shell", reason: "当前窗格不是 Shell 终端，无法执行重置 Shell" };
    }
    if (!atShell) {
      return { allowed: false, code: "shell-busy", reason: `当前前台正在运行 ${fgName || "程序"}，请先退出后再重置 Shell` };
    }
    return {
      allowed: true,
      code: "ok",
      tier: "shell",
      mode: "shell-reset",
      shellKind,
      shellWrapped: true,
      address,
      machine,
      fgPid,
      fgName,
      needsConfirm: false,
      confirmReason: "",
      status,
    };
  }

  // Pure Shell sitting idle at prompt
  if (atShell) {
    return {
      allowed: true,
      code: "ok",
      tier: "shell",
      mode: "shell-reset",
      shellKind,
      shellWrapped: true,
      address,
      machine,
      fgPid,
      fgName,
      needsConfirm: false,
      confirmReason: "",
      status: "shell",
    };
  }

  // Non-agent foreground program running inside a shell (e.g. vim, ssh, python, npm run dev)
  if (!agent) {
    return {
      allowed: false,
      code: "non-agent-program",
      reason: `当前前台运行「${fgName || "外部程序"}」，非 AI Agent 会话，已阻止自动重启`,
    };
  }

  const parsedArgv = parseSessionFromArgv(fgArgv);
  const liveScreenSessionId = (!parsedArgv?.sessionId && !exactSessionId)
    ? extractLiveSessionIdFromScreen(agent, screenText)
    : "";
  const trustedSessionId = parsedArgv?.sessionId || String(exactSessionId || "").trim() || liveScreenSessionId;
  const draft = detectUnsentDraftHeuristic(agent, screenText);
  const codexLocked = agent === "codex" && detectCodexSessionLockedScreen(screenText);

  // Explicit Fresh Restart mode (always requires confirmation when busy/blocked/draft, or explicit menu selection)
  if (requestedMode === "fresh") {
    const freshArgv = buildPreservedRestartArgv({ fgArgv, agent, mode: "fresh", stripNoDaemon: codexLocked });
    if (!freshArgv.length) {
      return { allowed: false, code: "no-launch-argv", reason: "未能识别该 Agent 的启动命令" };
    }
    const reasons = [];
    if (blocked) reasons.push("存在待处理确认 (Needs you)");
    else if (busy) reasons.push("正在执行任务");
    if (draft.hasDraft) reasons.push("存在未发送草稿");
    return {
      allowed: true,
      code: "ok",
      tier: "fresh",
      mode: "fresh",
      shellKind,
      shellWrapped,
      address,
      machine,
      agent,
      fgPid,
      fgName,
      fgArgv,
      status,
      sessionId: "",
      targetArgv: freshArgv,
      busy,
      blocked,
      hasDraft: draft.hasDraft,
      needsConfirm: Boolean(busy || blocked || draft.hasDraft),
      confirmReason: reasons.length ? `全新重启提醒：${reasons.join("、")}，再点确认强制重启` : "",
      abortIfEscalatedFromIdle: !(busy || blocked),
    };
  }

  // Default Resume mode: strict 3-tier classification!
  // Note: If the terminal is brand-new & empty (0 turns / 0% context, no user prompt), prefer 1-click fresh restart
  // even if Codex already printed a brand-new empty session UUID on its status bar, so config/MCP edits reload cleanly.
  if (!parsedArgv?.sessionId && !busy && !blocked && !draft.hasDraft && detectBrandNewEmptyAgent(agent, screenText, termInfo)) {
    const freshArgv = buildPreservedRestartArgv({ fgArgv, agent, mode: "fresh", stripNoDaemon: codexLocked });
    if (freshArgv.length) {
      return {
        allowed: true,
        code: "ok",
        tier: "B-empty",
        mode: "fresh",
        shellKind,
        shellWrapped,
        address,
        machine,
        agent,
        fgPid,
        fgName,
        fgArgv,
        status,
        sessionId: "",
        targetArgv: freshArgv,
        busy: false,
        blocked: false,
        hasDraft: false,
        needsConfirm: false,
        confirmReason: "",
        abortIfEscalatedFromIdle: true,
      };
    }
  }

  if (trustedSessionId) {
    const targetArgv = buildPreservedRestartArgv({ fgArgv, agent, sessionId: trustedSessionId, mode: "resume", stripNoDaemon: codexLocked });
    if (!targetArgv.length) {
      return { allowed: false, code: "unsupported-resume", tier: "C", reason: `暂不支持为 ${agent} 构造原位恢复命令` };
    }
    const reasons = [];
    if (blocked) reasons.push("正等待你确认/输入 (Needs you)");
    else if (busy) reasons.push("正在执行任务");
    if (draft.hasDraft) reasons.push("检测到未发送草稿");
    return {
      allowed: true,
      code: "ok",
      tier: "A",
      mode: "resume",
      shellKind,
      shellWrapped,
      address,
      machine,
      agent,
      fgPid,
      fgName,
      fgArgv,
      status,
      sessionId: trustedSessionId,
      targetArgv,
      busy,
      blocked,
      hasDraft: draft.hasDraft,
      needsConfirm: Boolean(busy || blocked || draft.hasDraft),
      confirmReason: reasons.length ? `${reasons.join("、")}，3 秒内再点确认重启` : "",
      abortIfEscalatedFromIdle: !(busy || blocked),
    };
  }

  // Brand-new empty agent (0 turns OR confirmed 0-message empty TUI -> safe 1-click clean relaunch for config reload!)
  if (!busy && !blocked && !draft.hasDraft && detectBrandNewEmptyAgent(agent, screenText, termInfo)) {
    const freshArgv = buildPreservedRestartArgv({ fgArgv, agent, mode: "fresh" });
    if (freshArgv.length) {
      return {
        allowed: true,
        code: "ok",
        tier: "B-empty",
        mode: "fresh",
        shellKind,
        shellWrapped,
        address,
        machine,
        agent,
        fgPid,
        fgName,
        fgArgv,
        status,
        sessionId: "",
        targetArgv: freshArgv,
        busy: false,
        blocked: false,
        hasDraft: false,
        needsConfirm: false,
        confirmReason: "",
        abortIfEscalatedFromIdle: true,
      };
    }
  }

  // Tier B: Shell-wrapped agent without pre-exit ID whose CLI prints resume ID on exit -> MUST confirm risk BEFORE exiting!
  if (shellWrapped && EXIT_SCREEN_PRINTING_AGENTS.has(agent)) {
    // Shown in a toast that cuts long text: the ask first, the why after.
    const reasons = ["会话 ID 要等退出后才能取回，取不到会停在 Shell、不覆盖原会话"];
    if (blocked) reasons.unshift("正等待你确认/输入");
    else if (busy) reasons.unshift("正在执行任务");
    if (draft.hasDraft) reasons.push("检测到未发送草稿");
    return {
      allowed: true,
      code: "ok",
      tier: "B",
      mode: "resume",
      shellKind,
      shellWrapped: true,
      address,
      machine,
      agent,
      fgPid,
      fgName,
      fgArgv,
      status,
      sessionId: "",
      targetArgv: [],
      busy,
      blocked,
      hasDraft: draft.hasDraft,
      needsConfirm: true,
      confirmReason: `3 秒内再点一次确认：${reasons.join("；")}`,
      abortIfEscalatedFromIdle: !(busy || blocked),
    };
  }

  // Tier C: Cannot determine recoverability safely -> preserve live process!
  return {
    allowed: false,
    code: "unrecoverable-tier-c",
    tier: "C",
    reason: "无法在退出前可靠确认该会话恢复 ID，已保留原会话；如需重新开始请右键刷新图标选择「全新重启」",
  };
}

/**
 * Multi-dimensional post-restart readback verifier (fixes matchesSuspendedSession cross-Agent bug!).
 * Checks ALL 5 invariants simultaneously:
 *   1. terminal is live
 *   2. machine matches expected.machine
 *   3. address matches expected.address
 *   4. foreground PID changed (proves old process exited and new process started)
 *   5. canonical agent matches expected.agent (AND for resume mode, exact sessionId matches!)
 */
export function verifyRestartedSession(termInfo, expected = {}) {
  if (!termInfo || termInfo.state !== "live") {
    return { ok: false, code: "not-live", reason: "目标终端未存活" };
  }
  const actualAddr = String(termInfo.address ?? termInfo.id ?? "");
  if (expected.address && actualAddr !== expected.address) {
    return { ok: false, code: "address-mismatch", reason: "终端地址不匹配" };
  }
  const actualMachine = normalizeMachine(extractTerminalMachine(termInfo));
  const wantMachine = normalizeMachine(expected.machine);
  if (actualMachine !== wantMachine) {
    return { ok: false, code: "machine-mismatch", reason: "终端所属设备不匹配" };
  }

  const shellKind = detectTargetShell(termInfo);
  const shellWrapped = shellKind !== "none";
  if (shellWrapped && (isConfirmedShell(termInfo) || isLiveBackAtShell(termInfo))) {
    return { ok: false, code: "still-at-shell", reason: "新 Agent 尚未启动或已退回 Shell" };
  }

  const newFgPid = termInfo.foreground?.pid || termInfo.pid || null;
  if (expected.oldFgPid && newFgPid && newFgPid === expected.oldFgPid) {
    return { ok: false, code: "same-pid", reason: "检测到仍为旧进程 PID" };
  }

  const actualAgent = inferCanonicalAgent(termInfo);
  if (expected.agent && actualAgent !== expected.agent) {
    return { ok: false, code: "agent-mismatch", reason: `期望启动 ${expected.agent}，实际运行 ${actualAgent || "未知程序"}` };
  }

  if (expected.mode === "resume" && expected.sessionId) {
    const fgArgv = shellWrapped ? termInfo.foreground?.argv : termInfo.argv;
    const parsed = parseSessionFromArgv(fgArgv);
    // `pi` (Node) sets `process.title = "pi"`, which zeroes out CLI flags in OS argv (`["pi","","",""]`).
    // When all non-zero-index argv slots are blank on a verified new `pi` PID, treat readback as valid;
    // whenever flags ARE visible (or on any other agent), enforce strict exact sessionId equality.
    const piArgvWiped = expected.agent === "pi"
      && parsed?.agent === "pi"
      && !parsed.sessionId
      && Array.isArray(fgArgv)
      && fgArgv.slice(1).every((tok) => !String(tok ?? "").trim());
    if (!piArgvWiped && (!parsed || parsed.agent !== expected.agent || parsed.sessionId !== expected.sessionId)) {
      return {
        ok: false,
        code: "session-id-mismatch",
        reason: `期望恢复会话 ${expected.sessionId}，实际未匹配`,
      };
    }
  }

  return { ok: true, code: "verified", newFgPid, agent: actualAgent };
}
