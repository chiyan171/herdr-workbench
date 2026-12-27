// Pure UI state helper for pane-names in-place session restart (zero cross-mod imports).
// Manages process-bound 3-second inline confirmations, button tooltips/states, and right-click menu options.

export const CONFIRM_TTL_MS = 3000;
export const REMOTE_CONFIRM_TTL_MS = 6000;

export function isRestartLockActive(locks, addr, now = Date.now()) {
  const entry = locks?.[addr];
  if (!entry?.token) return false;
  const exp = Number(entry.expiresAt);
  return !Number.isFinite(exp) || exp > now;
}

export function makeConfirmFingerprint(preflight) {
  if (!preflight) return "";
  return [
    String(preflight.address || ""),
    String(preflight.fgPid || ""),
    String(preflight.fgName || ""),
    String(preflight.mode || ""),
    String(preflight.sessionId || ""),
    String(preflight.confirmReason || ""), // what it costs can be another thing by the second click
  ].join("|");
}

/**
 * Evaluate whether a 2nd click matches an active, unexpired, process-bound confirmation arm.
 */
export function matchesArmedConfirm(armed, preflight, now = Date.now()) {
  if (!armed || !preflight) return false;
  if (Number(armed.expiresAt) <= now) return false;
  return armed.fingerprint === makeConfirmFingerprint(preflight);
}

export function createArmedConfirm(preflight, now = Date.now(), ttlMs = CONFIRM_TTL_MS) {
  return {
    address: preflight.address,
    fingerprint: makeConfirmFingerprint(preflight),
    reason: preflight.confirmReason || "3 秒内再点确认重启",
    mode: preflight.mode,
    preflight,
    armedAt: now,
    expiresAt: now + ttlMs,
  };
}

/**
 * Resolve visual tooltip & state for the pane header restart icon button.
 */
export function resolveRestartButtonPresentation({ isRestarting = false, armed = null, retrySpec = null, status = "", now = Date.now() } = {}) {
  if (isRestarting) {
    return { state: "restarting", tip: "正在安全重启当前会话…" };
  }
  if (armed && Number(armed.expiresAt) > now) {
    return { state: "armed", tip: armed.reason || "再点一次确认重启当前会话" };
  }
  if (retrySpec) {
    return { state: "retry", tip: "上次恢复未完成：左键重试恢复 · 右键打开选项" };
  }
  if (status === "blocked") {
    return { state: "warn", tip: "重启会话（当前待确认，需二次点击确认 · 右键更多选项）" };
  }
  if (status === "working") {
    return { state: "warn", tip: "重启会话（当前运行中，需二次点击确认 · 右键更多选项）" };
  }
  return { state: "idle", tip: "重启当前会话（保持标签页与分屏不变 · 右键更多选项）" };
}

/**
 * Build explicit right-click menu rows for the pane restart button.
 * Destructive Fresh Restart lives strictly in this explicit menu (never a hidden Shift+click).
 */
export function buildRestartMenuItems({ isShell = false, hasRetry = false, isRestarting = false } = {}) {
  const items = [];
  if (hasRetry) {
    items.push({ id: "retry", label: "重试上次恢复", icon: "mods/pane-names/restart.svg", hint: "原位", disabled: isRestarting });
  }
  items.push({
    id: "resume",
    label: "重启当前会话（保留上下文）",
    icon: "mods/pane-names/restart.svg",
    hint: "原位",
    disabled: isRestarting || isShell,
  });
  items.push({
    id: "fresh",
    label: "全新重启（新建空白会话）",
    icon: "mods/workspace-chrome/plus.svg",
    hint: "新会话",
    disabled: isRestarting || isShell,
  });
  items.push({
    id: "shell-reset",
    label: "重置终端 Shell（清屏）",
    icon: "mods/workspace-chrome/terminal.svg",
    hint: isShell ? "" : "仅纯 Shell",
    separated: true,
    disabled: isRestarting || !isShell,
  });
  return items;
}
