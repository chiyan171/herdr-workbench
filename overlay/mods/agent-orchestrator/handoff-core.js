// Pure 1-RTT Agent Handoff context builder & ANSI sanitizer.
// Zero Herdr/GPUI dependencies — 100% testable under Node.

const ANSI_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

export function stripAnsi(text) {
  return String(text ?? "")
    .replace(ANSI_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

export function buildHandoffGitScript() {
  return `B=$1; ROOT=$2
cd "$ROOT" 2>/dev/null || exit 0
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  printf '\\n%s:IS_GIT\\n0\\n%s:END\\n' "$B" "$B"
  exit 0
fi
printf '\\n%s:IS_GIT\\n1' "$B"
printf '\\n%s:BRANCH\\n' "$B"
git --no-optional-locks symbolic-ref --short -q HEAD 2>/dev/null || git --no-optional-locks rev-parse --short HEAD 2>/dev/null || true
printf '\\n%s:STATUS\\n' "$B"
git --no-optional-locks -c core.quotepath=false status --short 2>/dev/null | head -n 40
printf '\\n%s:DIFF_STAT\\n' "$B"
git --no-optional-locks -c core.quotepath=false diff --stat 2>/dev/null | tail -n 30
printf '\\n%s:STAGED_STAT\\n' "$B"
git --no-optional-locks -c core.quotepath=false diff --cached --stat 2>/dev/null | tail -n 30
printf '\\n%s:END\\n' "$B"`;
}

export function parseHandoffGitOutput(stdout, boundary) {
  const sec = new Map();
  const parts = String(stdout ?? "").split(`\n${boundary}:`);
  for (let i = 1; i < parts.length; i++) {
    const nl = parts[i].indexOf("\n");
    if (nl < 0) continue;
    const tag = parts[i].slice(0, nl);
    if (tag === "END") break;
    sec.set(tag, parts[i].slice(nl + 1).trim());
  }
  return {
    isGit: sec.get("IS_GIT") === "1",
    branch: sec.get("BRANCH") ?? "",
    status: sec.get("STATUS") ?? "",
    diffStat: sec.get("DIFF_STAT") ?? "",
    stagedStat: sec.get("STAGED_STAT") ?? "",
  };
}

export function packHandoffPrompt({
  sourceTitle = "",
  sourceAgent = "",
  cwd = "",
  gitSummary = null,
  transcriptTail = "",
  note = "",
  maxChars = 6000,
} = {}) {
  const budget = Math.max(400, Number(maxChars) || 6000);
  const headerLines = [
    `[Agent Handoff${sourceAgent ? ` · from ${sourceAgent}` : ""}${sourceTitle ? ` (${sourceTitle})` : ""}]`,
    cwd ? `Workspace: ${cwd}` : null,
    gitSummary?.isGit && gitSummary.branch ? `Branch: ${gitSummary.branch}` : null,
  ].filter(Boolean);

  const sections = [headerLines.join("\n")];

  const cleanNote = stripAnsi(note).trim();
  if (cleanNote) {
    sections.push(`## 交接目标 / 指令\n${cleanNote}`);
  }

  if (gitSummary?.isGit) {
    const gitBits = [];
    if (gitSummary.status) gitBits.push(`### git status --short\n${gitSummary.status}`);
    if (gitSummary.stagedStat) gitBits.push(`### staged diff --stat\n${gitSummary.stagedStat}`);
    if (gitSummary.diffStat) gitBits.push(`### unstaged diff --stat\n${gitSummary.diffStat}`);
    if (gitBits.length) sections.push(`## 当前 Git 变更摘要\n${gitBits.join("\n\n")}`);
  }

  const footer = "请基于以上上下文直接接力审查或继续推进任务，先核对真实文件与现状再动手。";
  const fixedText = [...sections, footer].join("\n\n");

  const cleanTail = stripAnsi(transcriptTail)
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l, idx, arr) => l.length > 0 || (idx > 0 && arr[idx - 1].length > 0))
    .join("\n")
    .trim();

  if (cleanTail) {
    const tailPrefix = "## 来源终端最近输出摘录\n```\n";
    const tailSuffix = "\n```";
    const overhead = fixedText.length + tailPrefix.length + tailSuffix.length + 4;
    const avail = budget - overhead;
    if (avail > 80) {
      const clipped = cleanTail.length > avail
        ? "...(truncated)\n" + cleanTail.slice(-(avail - 16))
        : cleanTail;
      sections.push(`${tailPrefix}${clipped}${tailSuffix}`);
    }
  }

  sections.push(footer);
  const result = sections.join("\n\n");
  if (result.length <= budget) return result;
  return result.slice(0, Math.max(0, budget - 16)) + "\n...(truncated)";
}
