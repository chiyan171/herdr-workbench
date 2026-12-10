// Pure per-terminal FIFO Prompt Queue state machine with formal delivery safety invariants.
// Zero Herdr/GPUI dependencies — 100% testable under Node.

export const DEFAULT_SETTLE_MS = 800;

export function createQueueStore() {
  return { v: 1, byTerminal: {} };
}

export function normalizeQueueStore(raw) {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
  }
  const byTerminal = {};
  if (parsed && typeof parsed.byTerminal === "object" && parsed.byTerminal) {
    for (const [addr, entry] of Object.entries(parsed.byTerminal)) {
      if (!addr || !entry || typeof entry !== "object") continue;
      const items = Array.isArray(entry.items)
        ? entry.items
            .filter((it) => it && typeof it.text === "string" && it.text.trim())
            .map((it) => ({
              id: String(it.id || `q-${Date.now().toString(36)}`),
              text: it.text,
              createdAt: Number(it.createdAt) || 0,
            }))
        : [];
      byTerminal[addr] = {
        items,
        paused: Boolean(entry.paused),
        inFlight: false,
        lastStatus: "",
        idleSince: null,
        lastError: null,
      };
    }
  }
  return { v: 1, byTerminal };
}

function ensureEntry(store, addr) {
  if (!store.byTerminal[addr]) {
    store.byTerminal[addr] = {
      items: [],
      paused: false,
      inFlight: false,
      lastStatus: "",
      idleSince: null,
      lastError: null,
    };
  }
  return store.byTerminal[addr];
}

export function enqueueItem(store, addr, text, now = Date.now()) {
  const clean = String(text ?? "").trim();
  if (!addr || !clean) return null;
  const entry = ensureEntry(store, addr);
  const item = {
    id: `q-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    text: clean,
    createdAt: now,
  };
  entry.items.push(item);
  entry.lastError = null;
  return item;
}

export function removeItem(store, addr, itemId) {
  const entry = store.byTerminal[addr];
  if (!entry) return false;
  const before = entry.items.length;
  entry.items = entry.items.filter((x) => x.id !== itemId);
  return entry.items.length !== before;
}

export function moveItem(store, addr, itemId, delta) {
  const entry = store.byTerminal[addr];
  if (!entry) return false;
  const idx = entry.items.findIndex((x) => x.id === itemId);
  if (idx < 0) return false;
  const target = idx + delta;
  if (target < 0 || target >= entry.items.length) return false;
  const [item] = entry.items.splice(idx, 1);
  entry.items.splice(target, 0, item);
  return true;
}

export function clearQueue(store, addr) {
  const entry = store.byTerminal[addr];
  if (!entry) return;
  entry.items = [];
  entry.lastError = null;
}

export function setPaused(store, addr, paused) {
  const entry = ensureEntry(store, addr);
  entry.paused = Boolean(paused);
}

// Normalize terminal status across BOTH `terminals()`/`hc ls --json` (string) and `hc get --json` ({ app, msg, state }).
export function extractTerminalStatus(info) {
  if (!info || typeof info !== "object") return "";
  const raw = info.status;
  if (typeof raw === "string") return raw.toLowerCase();
  if (raw && typeof raw === "object") return String(raw.state ?? raw.status ?? "").toLowerCase();
  return "";
}

// A terminal is only considered ready for queued dispatch when live AND status is idle or done.
export function isTerminalReady(liveTerminal) {
  if (!liveTerminal) return false;
  if (liveTerminal.state !== "live" && liveTerminal.state != null) return false;
  const st = extractTerminalStatus(liveTerminal);
  return st === "idle" || st === "done";
}

// Observe current live terminal status; resets idleSince on any non-ready state (working/blocked/exited).
export function observeTerminalStatus(store, addr, liveTerminal, now = Date.now()) {
  const entry = store.byTerminal[addr];
  if (!entry) return;
  const st = liveTerminal ? extractTerminalStatus(liveTerminal) : "missing";
  entry.lastStatus = st;
  if (isTerminalReady(liveTerminal)) {
    if (entry.idleSince == null) entry.idleSince = now;
  } else {
    entry.idleSince = null;
  }
}

// Formal safety predicate: NEVER returns true on blocked, working, exited, paused, inFlight, or unsettled terminals.
export function canDrainTerminal(store, addr, liveTerminal, now = Date.now(), settleMs = DEFAULT_SETTLE_MS) {
  const entry = store?.byTerminal?.[addr];
  if (!entry) return false;
  if (entry.paused || entry.inFlight || entry.items.length === 0) return false;
  if (!isTerminalReady(liveTerminal)) return false;
  if (entry.idleSince == null) return false;
  return (now - entry.idleSince) >= settleMs;
}

// Atomically pops the head item and marks inFlight=true + resets idleSince.
export function claimNextItem(store, addr) {
  const entry = store?.byTerminal?.[addr];
  if (!entry || entry.inFlight || entry.paused || !entry.items.length) return null;
  const item = entry.items.shift();
  entry.inFlight = true;
  entry.idleSince = null;
  entry.lastError = null;
  return item;
}

export function finishInFlight(store, addr, ok, err = null, itemToRequeue = null) {
  const entry = store?.byTerminal?.[addr];
  if (!entry) return;
  entry.inFlight = false;
  entry.idleSince = null;
  if (!ok) {
    if (itemToRequeue) entry.items.unshift(itemToRequeue);
    entry.paused = true;
    entry.lastError = String(err || "Delivery failed");
  } else {
    entry.lastError = null;
  }
}

export function pruneClosedTerminals(store, liveAddresses) {
  const liveSet = liveAddresses instanceof Set ? liveAddresses : new Set(liveAddresses ?? []);
  let pruned = 0;
  for (const addr of Object.keys(store.byTerminal)) {
    const entry = store.byTerminal[addr];
    if (!liveSet.has(addr) && !entry.inFlight) {
      delete store.byTerminal[addr];
      pruned++;
    }
  }
  return pruned;
}

export function queueCountsMap(store) {
  const out = {};
  for (const [addr, entry] of Object.entries(store?.byTerminal ?? {})) {
    const n = (entry?.items?.length ?? 0) + (entry?.inFlight ? 1 : 0);
    if (n > 0) out[addr] = { count: n, paused: Boolean(entry.paused), inFlight: Boolean(entry.inFlight) };
  }
  return out;
}
