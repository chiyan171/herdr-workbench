// Pure, zero-dependency Session Park core (shared by QuickJS main.js, Node park.mjs, and property tests).

export const SESSION_PARK_ENABLED_KEY = "session-park.enabled";
export const SESSION_PARK_MODE_KEY = "session-park.mode";
export const SESSION_PARK_MODES = new Set(["off", "park", "hibernate"]);
export const DEFAULT_PARK_MODE = "hibernate";

export function isParkEnabled(sharedVal, fileVal) {
  if (typeof sharedVal === "boolean") return sharedVal;
  if (typeof fileVal === "boolean") return fileVal;
  return true;
}

export function resolveParkMode(sharedMode, sharedLegacyEnabled, fileSettings = null) {
  if (SESSION_PARK_MODES.has(sharedMode)) return sharedMode;
  if (SESSION_PARK_MODES.has(fileSettings?.mode)) return fileSettings.mode;
  if (typeof sharedLegacyEnabled === "boolean") return sharedLegacyEnabled ? "park" : "off";
  if (typeof fileSettings?.enabled === "boolean") return fileSettings.enabled ? "park" : "off";
  return DEFAULT_PARK_MODE;
}

export function toggleParkMode(currentMode, targetMode) {
  if (targetMode !== "park" && targetMode !== "hibernate") return "off";
  return currentMode === targetMode ? "off" : targetMode;
}

export function decideQuitAction({ mode = "quit", enabled = true, skipClosePark = false } = {}) {
  if (mode === "quit-keep") return { park: false, quit: true };
  if (mode === "close") return { park: Boolean(enabled && !skipClosePark), quit: false };
  return { park: Boolean(enabled), quit: true };
}

export function decideExitPlan({ mode = "quit", parkMode, enabled = true, skipClosePark = false } = {}) {
  const effective = SESSION_PARK_MODES.has(parkMode) ? parkMode : (enabled ? "park" : "off");
  if (mode === "quit-keep") return { park: false, hibernate: false, action: "none", quit: true };
  if (mode === "close") {
    const active = Boolean(!skipClosePark && effective !== "off");
    return { park: active, hibernate: active && effective === "hibernate", action: active ? effective : "none", quit: false };
  }
  const active = effective !== "off";
  return { park: active, hibernate: active && effective === "hibernate", action: active ? effective : "none", quit: true };
}

export const SHELL_NAMES = new Set(["zsh", "bash", "fish", "sh", "nu", "tcsh", "dash", "ksh", "csh"]);
export const AGENT_NAMES = new Set([
  "agy", "antigravity", "claude", "codex", "opencode", "pi", "gemini",
  "cursor", "agent", "kimi", "kiro-cli", "goose", "grok", "crush", "vibe",
]);
export const GENERIC_TITLES = new Set([
  "", "~", "terminal", "shell", "zsh", "bash", "fish", "sh",
  "agy", "antigravity", "antigravity cli",
  "claude", "claude code", "codex", "openai codex",
  "opencode", "pi", "gemini", "gemini cli", "cursor", "agent",
]);

const BOOLEAN_FLAGS = new Set(["detach"]);

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (!cur.startsWith("--")) continue;
    const key = cur.slice(2);
    if (BOOLEAN_FLAGS.has(key) || i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = argv[++i];
    }
  }
  return out;
}

export function cleanTitle(raw, progName, cwd) {
  let s = String(raw ?? "").trim();
  if (!s) return null;
  s = s.replace(/^[\u2800-\u28ff\u25cc\u25cb\u25cf\u2713\u2714\u26a0\s]+/, "");
  s = s.replace(/^(?:π\s*-\s*|OC\s*\|\s*|✳\s*)/, "").trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (GENERIC_TITLES.has(low)) return null;
  if (progName && low === String(progName).toLowerCase()) return null;
  if (/^(?:~|\/|[A-Za-z]:\\)/.test(s)) return null;
  if (/^[^\s@]+@[^\s:]+(?::.*)?$/.test(s)) return null;
  if (/^(?:[a-z0-9_-]+\/)?t[0-9a-z]{1,4}$/i.test(s)) return null;
  if (/^\d+$/.test(s)) return null;
  if (cwd) {
    const base = String(cwd).replace(/\/+$/, "").split("/").pop();
    if (base && low === base.toLowerCase()) return null;
  }
  return s.length > 64 ? s.slice(0, 63) + "…" : s;
}

export function isAgentPane(p) {
  if (!p || !p.terminal || p.mod) return false;
  if (p.program?.shell) return false;
  if (p.status) return true;
  if (p.program?.agent) return true;
  const key = String(p.program?.key ?? "").toLowerCase();
  return AGENT_NAMES.has(key);
}

export function isShellWrapped(term) {
  if (!term || term.state !== "live") return false;
  const argv0 = String((term.argv ?? [])[0] ?? "");
  const base0 = argv0.split("/").pop().replace(/^-/, "").toLowerCase();
  if (SHELL_NAMES.has(base0)) return true;
  const fgPid = term.foreground?.pid;
  const pPid = term.pid;
  return Boolean(fgPid && pPid && fgPid !== pPid);
}

export function isAgentTerminal(term, pane) {
  if (!term || term.state !== "live") return false;
  const fgName = String(term.foreground?.name ?? "").toLowerCase();
  if (fgName && SHELL_NAMES.has(fgName)) return false;
  if (fgName && AGENT_NAMES.has(fgName)) return true;
  if (term.status && !term.program?.shell) return true;
  if (pane && isAgentPane(pane)) return true;
  return false;
}

export function isBackAtShell(info) {
  if (!info || info.state !== "live") return true;
  const fgName = String(info.foreground?.name ?? "").toLowerCase();
  if (fgName && SHELLS_CHECK(fgName)) return true;
  if (!fgName && !info.status) return true;
  return false;
}

const SHELLS_CHECK = (name) => SHELL_NAMES.has(name);

export function isSafeAgentTarget(info) {
  if (!info || info.state !== "live") return false;
  const argv0 = String((info.argv ?? [])[0] ?? "").split("/").pop().replace(/^-/, "").toLowerCase();
  const hasShell = SHELL_NAMES.has(argv0) || Boolean(info.foreground?.pid && info.pid && info.foreground.pid !== info.pid);
  if (!hasShell) return false;
  const fgName = String(info.foreground?.name ?? "").toLowerCase();
  if (!fgName || SHELL_NAMES.has(fgName)) return false;
  if (info.foreground?.pid && info.pid && info.foreground.pid === info.pid) return false;
  return AGENT_NAMES.has(fgName) || Boolean(info.status);
}

export function shellQuote(a) {
  const s = String(a ?? "");
  if (!s) return "''";
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export function normalizeResumeCmd(cmd) {
  if (!cmd) return null;
  let c = String(cmd).trim();
  if (/^codex\s+resume\b/.test(c) && !c.includes("--no-daemon")) {
    c = c.replace(/^codex\s+/, "codex --no-daemon ");
  }
  return c;
}

export function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC sequences (hyperlinks, titles)
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")          // CSI sequences
    .replace(/\x1b[@-Z\\-_]/g, "")                      // 2-byte ESC sequences
    .replace(/\r/g, "");
}

export function parseResumeFromScreen(screen) {
  if (!screen) return null;
  const clean = stripAnsi(screen);
  const patterns = [
    /\bagy\s+(?:--conversation(?:=|\s+)|--resume(?:=|\s+)|-r\s+)[A-Za-z0-9_-]{8,}\b/g,
    /\bclaude\s+(?:--dangerously-skip-permissions\s+)?--resume\s+[A-Za-z0-9_-]{8,}\b/g,
    /\bcodex\s+(?:--no-daemon\s+)?resume\s+[A-Za-z0-9_-]{8,}\b/g,
    /\bopencode\s+(?:[^\n]*\s+)?--session\s+[A-Za-z0-9_-]{6,}\b/g,
    /\bpi\s+--session\s+(?:'[^']+'|"[^"]+"|[^\s"'`<>|;]+)/g,
    /\bgemini\s+--resume\s+[A-Za-z0-9_-]{6,}\b/g,
  ];
  let best = null;
  for (const re of patterns) {
    const matches = clean.match(re);
    if (matches && matches.length) {
      let m = matches[matches.length - 1];
      if (m.startsWith("pi ")) m = m.replace(/[.,;:!?)\]]+$/, "");
      best = m;
    }
  }
  return normalizeResumeCmd(best);
}

export function normalizeAgentKey(app, fgName) {
  const s = String(app || fgName || "").toLowerCase();
  if (s.includes("antigravity") || s === "agy") return "antigravity";
  if (s.includes("claude")) return "claude";
  if (s.includes("codex")) return "codex";
  if (s.includes("opencode")) return "opencode";
  if (s === "pi") return "pi";
  if (s.includes("gemini")) return "gemini";
  if (s.includes("cursor") || s === "agent") return "cursor";
  return s;
}

const sessionKey = (s) => s.id || (Array.isArray(s.resume_command) ? s.resume_command.join("\0") : "");

export function matchFromHopback(sessions, entry, usedKeys = null) {
  if (!Array.isArray(sessions) || !sessions.length) return null;
  const wantAgent = normalizeAgentKey(entry?.app, entry?.fgName);
  const wantDir = (entry?.cwd || "").replace(/\/+$/, "");
  const wantTitle = (entry?.title || "").trim().toLowerCase();

  const pool = sessions.filter((s) => {
    if (!s || !Array.isArray(s.resume_command) || !s.resume_command.length) return false;
    if (usedKeys && usedKeys.has(sessionKey(s))) return false;
    if (wantAgent && s.agent && s.agent !== wantAgent) return false;
    if (wantDir && s.directory && s.directory.replace(/\/+$/, "") !== wantDir) return false;
    return true;
  });
  if (!pool.length) return null;

  const exact = wantTitle && pool.find((s) => (s.title || "").trim().toLowerCase() === wantTitle);
  const partial = !exact && wantTitle && pool.find((s) => {
    const t = (s.title || "").trim().toLowerCase();
    return t && (t.includes(wantTitle) || wantTitle.includes(t));
  });
  const picked = exact || partial || pool[0];
  if (!picked) return null;
  if (usedKeys) usedKeys.add(sessionKey(picked));
  const argv = picked.resume_command.map(String);
  if (argv[0] === "codex" && !argv.includes("--no-daemon")) argv.splice(1, 0, "--no-daemon");
  return argv.map(shellQuote).join(" ");
}

// Tier 1 resume extraction directly from live foreground.argv before exiting the agent.
export function parseResumeFromArgv(argv) {
  if (!Array.isArray(argv) || argv.length < 2) return null;
  const bin = String(argv[0] ?? "").split("/").pop().replace(/^-/, "").toLowerCase();
  const rest = argv.slice(1).map((a) => String(a ?? ""));
  const readFlagValue = (flags) => {
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i];
      for (const fl of flags) {
        if (tok === fl && i + 1 < rest.length && rest[i + 1]) return rest[i + 1];
        if (tok.startsWith(`${fl}=`) && tok.length > fl.length + 1) return tok.slice(fl.length + 1);
      }
    }
    return null;
  };
  if (bin === "agy" || bin === "antigravity") {
    const id = readFlagValue(["--conversation", "--resume", "-r"]);
    return id ? `agy --conversation ${shellQuote(id)}` : null;
  }
  if (bin === "claude") {
    const id = readFlagValue(["--resume", "-r"]);
    if (!id) return null;
    const skip = rest.includes("--dangerously-skip-permissions") ? "--dangerously-skip-permissions " : "";
    return `claude ${skip}--resume ${shellQuote(id)}`;
  }
  if (bin === "codex") {
    const idx = rest.findIndex((t) => t === "resume");
    if (idx >= 0 && rest[idx + 1] && !rest[idx + 1].startsWith("-")) {
      return normalizeResumeCmd(`codex --no-daemon resume ${shellQuote(rest[idx + 1])}`);
    }
    return null;
  }
  if (bin === "opencode") {
    const id = readFlagValue(["--session", "-s"]);
    return id ? `opencode --session ${shellQuote(id)}` : null;
  }
  if (bin === "pi") {
    const s = readFlagValue(["--session"]);
    return s ? `pi --session ${shellQuote(s)}` : null;
  }
  if (bin === "gemini") {
    const id = readFlagValue(["--resume", "-r"]);
    return id ? `gemini --resume ${shellQuote(id)}` : null;
  }
  return null;
}

export function buildRestoreShellCommand(cwd, resumeCommand) {
  const cmd = String(resumeCommand ?? "").trim();
  if (!cmd) return "";
  const dir = String(cwd ?? "").trim();
  return dir ? `cd ${shellQuote(dir)} && ${cmd}` : cmd;
}

// Prioritize focused/active tab first (batch 0), then same activeSpace, then other spaces' active tabs,
// then remaining tabs, chunked into staggered batches of `batchSize` to avoid CPU spikes.
export function planRestoreBatches(entries, { activeSpace = null, activeTab = null, focusedPane = null, batchSize = 3 } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const seen = new Set();
  const p0 = [], p1 = [], p2 = [], p3 = [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || !e.resumeCommand) continue;
    const key = e.address || e.pane || e.tab || `idx:${i}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const isFocused = (focusedPane && e.pane === focusedPane) || (activeTab && e.tab === activeTab);
    if (isFocused) p0.push(e);
    else if (activeSpace && e.space === activeSpace) p1.push(e);
    else if (e.tabActive) p2.push(e);
    else p3.push(e);
  }
  const size = Math.max(1, Number(batchSize) || 3);
  const batches = [];
  if (p0.length) batches.push(p0);
  const rest = [...p1, ...p2, ...p3];
  for (let i = 0; i < rest.length; i += size) {
    batches.push(rest.slice(i, i + size));
  }
  return { batches, total: p0.length + rest.length };
}
