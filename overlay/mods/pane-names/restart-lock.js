// Single owner for the cross-mod `session-manager.restarting` shared lock mirror.
// Every mod reads and updates restart locks through these helpers so expired locks never stick.

export const SH_RESTARTING = "session-manager.restarting";

export function isRestartLockEntryActive(entry, now = Date.now()) {
  if (!entry || typeof entry !== "object" || !entry.token) return false;
  const exp = Number(entry.expiresAt);
  return !Number.isFinite(exp) || exp > now;
}

export function isRestartLockActive(locks, addr, now = Date.now()) {
  if (!addr || !locks || typeof locks !== "object") return false;
  return isRestartLockEntryActive(locks[addr], now);
}

export function activeRestartAddresses(locks, now = Date.now()) {
  const out = new Set();
  if (!locks || typeof locks !== "object" || Array.isArray(locks)) return out;
  for (const [addr, entry] of Object.entries(locks)) {
    if (!entry || typeof entry !== "object") continue;
    const exp = Number(entry.expiresAt);
    if (isRestartLockEntryActive(entry, now) || (!entry.token && Number.isFinite(exp) && exp > now)) {
      out.add(addr);
    }
  }
  return out;
}

export function pruneRestartLocks(locks, now = Date.now()) {
  const next = {};
  if (locks && typeof locks === "object" && !Array.isArray(locks)) {
    for (const [addr, entry] of Object.entries(locks)) {
      if (isRestartLockEntryActive(entry, now)) next[addr] = entry;
    }
  }
  return next;
}

export function setRestartLockMirror(shared, setShared, addr, entry, { matchToken = "", now = Date.now() } = {}) {
  const cur = shared(SH_RESTARTING);
  if (!entry && matchToken && cur?.[addr]?.token !== matchToken) return;
  const next = pruneRestartLocks(cur, now);
  if (entry) next[addr] = entry;
  else delete next[addr];
  setShared(SH_RESTARTING, next);
}
