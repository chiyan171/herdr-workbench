// When the usage limit of the account behind a terminal resets. Claude writes into its session's file that it stopped at a limit,
// and until when. How full the limits are is in the statusline's cache, and for Codex in its newest session file.
import { exec, window as app } from "herdr";
import { detectTerminalAgent } from "./compact-core.js";
import { CODEX_READ, codexLast, fromCache } from "./limit-read.js";
import { isWinPlatform } from "./platform-runtime.js";
import { resolveTargetPlatform } from "./profiles-core.js";

/** Which of the agents whose limits can be read a terminal runs, or "". */
export function limitKind(term) {
  const { agentKey } = term ? detectTerminalAgent(term) : {};
  return agentKey === "claude" || agentKey === "codex" ? agentKey : "";
}

// $1: the agent's process. Without Claude's note about it, it has another account's folder, whose limits nobody here knows.
// First line: the session's last answer, when a limit cut it off. The rest: the statusline's cache.
const CLAUDE_SH = `c=\${CLAUDE_CONFIG_DIR:-$HOME/.claude}
id=$(sed -n 's/.*"sessionId" *: *"\\([0-9a-fA-F-]*\\)".*/\\1/p' "$c/sessions/$1.json" 2>/dev/null | head -n 1)
[ -n "$id" ] || exit 0
for f in "$c"/projects/*/"$id.jsonl"; do
  [ -f "$f" ] && tail -c 262144 "$f" | grep '"type":"assistant"' | tail -n 1 | grep '"quotaLimits"'
done | tail -n 1
echo
cat "$HOME/.claude/statusline/.usage-cache.json" 2>/dev/null
exit 0`;
const CLAUDE_PS = (pid) => `$c = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME '.claude' }
$note = Join-Path $c 'sessions/${pid}.json'
if (-not (Test-Path -LiteralPath $note)) { exit 0 }
$id = (Get-Content -LiteralPath $note -Raw | ConvertFrom-Json).sessionId
if ($id -notmatch '^[0-9a-fA-F-]+$') { exit 0 }
$last = Get-Item -Path (Join-Path $c "projects/*/$id.jsonl") -ErrorAction SilentlyContinue | Select-Object -First 1 |
  ForEach-Object { Get-Content -LiteralPath $_.FullName -Tail 200 -Encoding UTF8 } | Where-Object { $_.Contains('"type":"assistant"') } | Select-Object -Last 1
if ($last -and $last.Contains('"quotaLimits"')) { $last }
''
$cache = Join-Path $HOME '.claude/statusline/.usage-cache.json'
if (Test-Path -LiteralPath $cache) { Get-Content -LiteralPath $cache -Raw }`;
const CODEX_SH = `set -- "\${CODEX_HOME:-$HOME/.codex}/sessions"
${CODEX_READ}`;
const CODEX_PS = `$c = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
Get-ChildItem -Path (Join-Path $c 'sessions/*/*/*/*.jsonl') -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1 |
  ForEach-Object { Get-Content -LiteralPath $_.FullName -Tail 400 -Encoding UTF8 } | Where-Object { $_.Contains('"rate_limits":{') } | Select-Object -Last 8`;

/** `stopped`: until when nothing gets an answer: Claude said so of this very session, Codex has used a limit up. `windows`: what is known of the limits, the short one first. */
export async function readLimits(term) {
  const kind = limitKind(term), addr = String(term.address), slash = addr.lastIndexOf("/"), on = slash < 0 ? null : addr.slice(0, slash);
  const pid = String(term.foreground?.pid ?? term.pid ?? "");
  if (!kind || !/^[1-9]\d*$/.test(pid)) return { stopped: null, windows: [] };
  const win = isWinPlatform(resolveTargetPlatform({ on, folder: term.cwd, appPlatform: app()?.platform }));
  const [cmd, args] = win ? ["powershell.exe", ["-NoProfile", "-Command", kind === "claude" ? CLAUDE_PS(pid) : CODEX_PS]]
    : ["sh", ["-c", kind === "claude" ? CLAUDE_SH : CODEX_SH, "limits", pid]];
  const { stdout } = await exec(cmd, args, { on, timeout: 15000 });
  if (kind === "codex") {
    const last = codexLast(stdout), windows = [last?.short, last?.week].filter(Boolean);
    const stopped = Math.max(0, ...windows.filter((w) => w.pct >= 100 && w.resets > Date.now()).map((w) => w.resets));
    return { stopped: stopped || null, windows };
  }
  const cut = stdout.indexOf("\n"), cache = fromCache(stdout.slice(cut));
  let quota = null;
  try { quota = JSON.parse(stdout.slice(0, cut)).quotaLimits; } catch {}
  const stopped = quota?.status === "rejected" && quota.resetsAt > 0 ? quota.resetsAt * 1000 : null;
  return { stopped, windows: [stopped && { pct: 100, resets: stopped }, cache?.fiveHour, cache].filter((w) => w?.resets) };
}
