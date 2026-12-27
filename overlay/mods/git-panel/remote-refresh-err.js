// Single source of truth for transient remote refresh error classification, user-facing formatting,
// and capped poll-cost throttling across remote-polling mods (git-panel, git-diff, file-explorer).

const TRANSIENT_REFRESH_RE = /took longer than\s+\d+\s*s|timed?\s*out|sent nothing for\s+\d+\s*s|line given up|connection\s+(?:closed|reset|refused|lost|aborted)|broken pipe|not connected|ssh.*(?:closed|dropped|exited)/i;

export function isTransientRefreshError(err) {
  const msg = String(err?.message ?? err ?? "").trim();
  return Boolean(msg && TRANSIENT_REFRESH_RE.test(msg));
}

export function formatRefreshError(err, on = null) {
  const msg = String(err?.message ?? err ?? "").trim();
  if (!msg) return "git snapshot failed";
  const timeoutMatch = msg.match(/took longer than\s+(\d+)\s*s(?:\s+on\s+(\S+))?/i);
  if (timeoutMatch) {
    const sec = timeoutMatch[1];
    const machine = timeoutMatch[2] || on || "";
    return machine
      ? `远程机 ${machine} 响应超时（>${sec}s），恢复连接后会自动刷新`
      : `读取状态超时（>${sec}s），稍后会自动刷新`;
  }
  if (isTransientRefreshError(msg)) {
    return on
      ? `远程机 ${on} 连接暂时中断，恢复后会自动刷新`
      : "读取状态超时，稍后会自动刷新";
  }
  return msg;
}

export function pollThrottleMs(costMs, capMs = 30000) {
  const cost = Number(costMs);
  if (!Number.isFinite(cost) || cost <= 0) return 0;
  return Math.min(cost * 4, capMs);
}
