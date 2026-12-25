// Names for a session of one's own on a shared machine.

const SESSION_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;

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
