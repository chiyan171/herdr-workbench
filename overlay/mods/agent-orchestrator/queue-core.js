// Pure per-terminal FIFO Prompt Queue state machine with formal delivery safety invariants,
// crash-safe in-flight recovery, cross-module restart-hold locking, and safe Handoff destination checks.
// Zero Herdr/GPUI dependencies — 100% testable under Node.

import { isAgentTerminal } from "./compact-core.js";

export const DEFAULT_SETTLE_MS = 800;
export const DEFAULT_RESTART_HOLD_TTL_MS = 120000;
export const GONE_SETTLE_MS = 5000;
export const GONE_KEEP_DAYS = 30;
export const LIMIT_GRACE_MS = 60000; // the clock here and the one that resets the limit are not the same

export function createQueueStore() {
  return { v: 1, byTerminal: {} };
}

function normalizeQueueItem(it) {
  if (!it || typeof it !== "object" || typeof it.text !== "string" || !it.text.trim()) return null;
  const out = {
    id: String(it.id || `q-${Date.now().toString(36)}`),
    text: it.text,
    createdAt: Number(it.createdAt) || 0,
  };
  if (it.uncertainDispatch) out.uncertainDispatch = true;
  if (it.wait) out.wait = { at: Number(it.wait.at) || null };
  return out;
}

/** False for a file that normalizeQueueStore() would load only a part of, or nothing. */
export function isWholeQueueStore(data) {
  const byTerminal = data?.byTerminal;
  if (!byTerminal || typeof byTerminal !== "object" || Array.isArray(byTerminal)) return false;
  return Object.values(byTerminal).every((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const { items = [], inFlightItem } = entry;
    return Array.isArray(items) && items.every(normalizeQueueItem) && (!inFlightItem || normalizeQueueItem(inFlightItem));
  });
}

export function normalizeQueueStore(raw, now = Date.now()) {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
  }
  const byTerminal = {};
  if (parsed && typeof parsed.byTerminal === "object" && parsed.byTerminal) {
    for (const [addr, entry] of Object.entries(parsed.byTerminal)) {
      if (!addr || !entry || typeof entry !== "object") continue;
      const items = Array.isArray(entry.items)
        ? entry.items.map(normalizeQueueItem).filter(Boolean)
        : [];
      let paused = Boolean(entry.paused);
      let lastError = typeof entry.lastError === "string" && entry.lastError ? entry.lastError : null;

      // Crash/reload recovery: an item persisted as `inFlightItem` was mid-dispatch when the app closed.
      // NEVER drop it and NEVER silently auto-resend it (side effects unknown): restore at head, paused for confirmation.
      const recoveredInFlight = entry.inFlightItem?.dropped ? null : normalizeQueueItem(entry.inFlightItem);
      if (recoveredInFlight) {
        if (!items.some((x) => x.id === recoveredInFlight.id)) {
          items.unshift({ ...recoveredInFlight, uncertainDispatch: true });
        }
        paused = true;
        lastError = "上次投递途中应用中断，已暂停并在队首保留该指令待确认";
      }

      // Crash/reload recovery: if a restartHold was persisted when the app closed, keep queue paused safely.
      let restartHold = null;
      if (entry.restartHold && typeof entry.restartHold === "object" && entry.restartHold.token) {
        paused = true;
        if (!lastError) lastError = "上次会话重启中断，队列已保持暂停，请确认会话后继续";
        if (Number(entry.restartHold.expiresAt) > now) {
          restartHold = {
            token: String(entry.restartHold.token),
            prevPaused: Boolean(entry.restartHold.prevPaused),
            startedAt: Number(entry.restartHold.startedAt) || now,
            expiresAt: Number(entry.restartHold.expiresAt),
          };
        }
      }

      if (items.length === 0 && !paused && !restartHold) continue;
      byTerminal[addr] = {
        items,
        paused,
        inFlight: false,
        inFlightItem: null,
        restartHold,
        lastStatus: "",
        idleSince: null,
        lastError,
        title: typeof entry.title === "string" ? entry.title : "",
        limited: typeof entry.limited === "string" ? entry.limited : "",
        created: Number(entry.created) || null,
        goneAt: Number(entry.goneAt) || null,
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
      inFlightItem: null,
      restartHold: null,
      lastStatus: "",
      idleSince: null,
      lastError: null,
    };
  }
  return store.byTerminal[addr];
}

export function isLockActive(lock, now = Date.now()) {
  if (!lock || typeof lock !== "object" || !lock.token) return false;
  const exp = Number(lock.expiresAt);
  return Number.isFinite(exp) ? exp > now : true;
}

export function hasActiveRestartLock(locksMap, addr, now = Date.now()) {
  if (!addr || !locksMap || typeof locksMap !== "object") return false;
  return isLockActive(locksMap[addr], now);
}

/** Says why the queue stands still, when a restart began and never said how it ended. True when that is new. */
function holdRanOut(entry, now) {
  if (!entry.restartHold || isLockActive(entry.restartHold, now) || entry.restartHold.prevPaused || entry.lastError) return false;
  entry.lastError = "会话重启后没有回音，队列已暂停，确认后点「恢复队列」";
  return true;
}

const REPLACED = "这个终端已经不是排队时的那个，队列已暂停，确认后点「恢复队列」";

/** Stops a queue for a reason. The end of a restart that is under way does not set it going again. */
function halt(entry, why) {
  entry.paused = true;
  entry.lastError = why;
  entry.limited = "";
  if (entry.restartHold) entry.restartHold.prevPaused = true;
}

/** `created`: when the terminal was made that the person meant. Another one may have its address by now. */
export function enqueueItem(store, addr, text, now = Date.now(), created = null) {
  const clean = String(text ?? "").trim();
  if (!addr || !clean) return null;
  const entry = ensureEntry(store, addr);
  const item = {
    id: `q-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    text: clean,
    createdAt: now,
  };
  entry.items.push(item);
  entry.created ??= created;
  if (!entry.paused) entry.lastError = null; // else it says why the queue stands still
  return item;
}

export function enqueueItemFront(store, addr, text, now = Date.now()) {
  const clean = String(text ?? "").trim();
  if (!addr || !clean) return null;
  const entry = ensureEntry(store, addr);
  const existing = entry.items.find((x) => String(x?.text ?? "").trim() === clean);
  if (existing) {
    return { item: existing, duplicate: true };
  }
  const item = {
    id: `q-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    text: clean,
    createdAt: now,
  };
  entry.items.unshift(item);
  if (!entry.paused) entry.lastError = null;
  return { item, duplicate: false };
}

const DEFAULT_COMPACT_RE = /^\/(?:compact|compress)(?:\s+[\s\S]*)?$/i;

export function hasQueuedCompact(store, addr, predicate = null) {
  const entry = store?.byTerminal?.[addr];
  if (!entry) return false;
  const match = typeof predicate === "function"
    ? predicate
    : (text) => typeof text === "string" && DEFAULT_COMPACT_RE.test(text.trim());
  if (Array.isArray(entry.items) && entry.items.some((x) => match(x?.text))) return true;
  if (entry.inFlight && entry.inFlightItem && match(entry.inFlightItem.text)) return true;
  return false;
}

/** Takes items away, also when their queue has gone to another terminal since the click. What is on its way can't be taken back, but it does not come back into the queue either. */
function takeAway(store, ids) {
  let some = false;
  for (const entry of Object.values(store.byTerminal)) {
    if (ids.includes(entry.inFlightItem?.id)) some = entry.inFlightItem.dropped = true;
    const left = entry.items.filter((x) => !ids.includes(x.id));
    some ||= left.length < entry.items.length;
    entry.items = left;
  }
  return some;
}

/** Which of the items have been sent: a click can come just too late. */
export const sentOf = (store, ids) => ids.filter((id) => store.sent?.includes(id));

export const removeItem = (store, itemId) => takeAway(store, [itemId]);

/** False when the item is not in the queue any more: it is on its way, sent or deleted. */
export function editItem(store, itemId, text) {
  const item = Object.values(store.byTerminal).flatMap((e) => e.items).find((x) => x.id === itemId), clean = String(text ?? "").trim();
  if (!item || !clean) return false;
  item.text = clean;
  return true;
}

/** Has an item, and with it all behind it, wait for the usage limit to reset, or not any longer. A queue that stopped because of the limit goes on. */
export function setWait(store, addr, itemId, on) {
  const entry = store.byTerminal[addr], item = entry?.items.find((x) => x.id === itemId);
  if (!item || Boolean(item.wait) === on) return false;
  if (on) item.wait = { at: null };
  else delete item.wait;
  if (on && entry.lastError && entry.limited === entry.lastError) setPaused(store, addr, false); // not when it stopped again for something else
  return true;
}

/** Stops a queue whose agent said that a limit cut it off until `resets`: whatever is sent now is lost. Once for each reset. */
export function stopAtLimit(store, addr, resets, why, now = Date.now()) {
  const entry = store.byTerminal[addr];
  if (!entry?.items.length || entry.paused || entry.inFlight || entry.items[0].wait || !(resets > now) || entry.toldLimit === resets) return false;
  halt(entry, why);
  Object.assign(entry, { limited: why, toldLimit: resets });
  return true;
}

/**
 * When the limit resets that an item waits for, null while nobody knows. `at`: what was known so far. `windows`: a new reading.
 * A window that is used up counts, and of several the last. Else it stays: the next window begins at once, and would put it off for ever.
 * When the last that is known is a limit that has reset meanwhile, that is the one, and the wait is over.
 */
export function limitReset(at, windows, now) {
  const full = windows.filter((w) => w.pct >= 100).map((w) => w.resets), last = Math.max(...full);
  return last > now ? last : at ?? (full.length ? last : windows.find((w) => w.resets > now)?.resets ?? null);
}

/** An item goes when its reset has come and a later look (`seen`) found no other limit in the way. */
const waitsForLimit = ({ wait }) => Boolean(wait) && !(wait.at && wait.seen >= wait.at + LIMIT_GRACE_MS);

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

/** Takes the items the person saw off the queue. One that was added meanwhile stays. */
export function clearQueue(store, addr, ids) {
  const entry = store.byTerminal[addr];
  if (ids) takeAway(store, ids);
  else if (entry) entry.items = [];
  if (entry && !entry.items.length && !entry.paused) entry.lastError = null;
}

/** Where an item goes back to: behind those that were ahead of it and are still there. A place counted from the front is another one once something ahead has gone. */
const placeOf = (items, ahead = []) => items.reduce((at, x, i) => ahead.includes(x.id) ? i + 1 : at, 0);

/** The ids of what is ahead of the place `at` in a queue, for placeOf() later. What is on its way counts: it may come back. */
export const aheadOf = ({ items, inFlightItem: flight }, at) => [...items.slice(0, at).map((x) => x.id), ...(flight && placeOf(items, flight.ahead) <= at ? [flight.id] : [])];

/** What an undo needs of the entry, which may go with its last item: whose it was, and that it stood still, and why. */
export function beforeRemoval({ title, created, gone, goneAt, paused, lastError, restartHold } = {}) {
  return { title, created, gone, goneAt, paused, lastError: lastError || (restartHold && !restartHold.prevPaused ? "会话重启过，队列已暂停，确认后点「恢复队列」" : null) };
}

/** Puts items that were taken off the queue back behind `ahead` (aheadOf()), but none that was sent after all. `was`: beforeRemoval(). */
export function putBackItems(store, addr, items, ahead, was) {
  const known = store.byTerminal[addr], entry = ensureEntry(store, addr);
  if (!known) Object.assign(entry, was);
  else if (was?.lastError) halt(entry, was.lastError); // it may have been sent already
  else if (was?.created && was.created !== (entry.created ??= was.created)) halt(entry, REPLACED);
  if (items.some((x) => store.unsure?.includes(x.id))) halt(entry, "放回的指令可能已经送到，确认后点「恢复队列」"); // deleted on its way, and nobody knows how that ended
  if (items.some((x) => x.id === entry.inFlightItem?.id)) delete entry.inFlightItem.dropped;
  const there = Object.values(store.byTerminal).flatMap((e) => [...e.items, e.inFlightItem]).map((x) => x?.id).concat(store.sent ?? []); // it may have gone to another terminal
  const back = items.filter((x) => !there.includes(x.id)), flight = entry.inFlightItem;
  if (flight && !ahead?.includes(flight.id)) flight.ahead = [...flight.ahead ?? [], ...back.map((x) => x.id)]; // they were before it
  entry.items.splice(placeOf(entry.items, ahead), 0, ...back);
}

/** Gives everything a terminal's queue holds to another terminal, behind what is there. */
export function moveQueue(store, from, to) {
  const items = store.byTerminal[from]?.items;
  if (!items?.length || !to || from === to || store.byTerminal[from].inFlight) return false;
  for (const x of items) if (x.wait) x.wait = { at: null }; // it may be another account
  ensureEntry(store, to).items.push(...items);
  delete store.byTerminal[from];
  return true;
}

export function setPaused(store, addr, paused, now = Date.now()) {
  const entry = ensureEntry(store, addr);
  if (entry.restartHold) entry.restartHold.prevPaused = Boolean(paused); // what the person wants once the restart is over
  if (!paused && isLockActive(entry.restartHold, now)) {
    // Never unpause while an active restart hold is protecting the terminal.
    entry.paused = true;
    return false;
  }
  entry.paused = Boolean(paused);
  if (paused) entry.limited = ""; // now it is the person who stopped it
  if (!entry.paused) {
    // Clearing uncertain flag only once user explicitly chooses to resume.
    for (const it of entry.items) delete it.uncertainDispatch;
    entry.restartHold = null; // it has run out, and a release that still comes is not for this queue any more
    entry.lastError = null;
  }
  return true;
}

/**
 * Freeze a terminal's Prompt Queue before starting an in-place session restart.
 * - Rejects if an item is currently `inFlight` (caller must wait/abort to avoid split-brain delivery).
 * - Rejects if already held by a different active token.
 * - Shields the queue from `trackGoneTerminals()` while held.
 */
export function holdQueueForRestart(store, addr, token, now = Date.now(), ttlMs = DEFAULT_RESTART_HOLD_TTL_MS) {
  if (!addr || !token) return { ok: false, code: "invalid-args" };
  const existing = store.byTerminal[addr];
  if (existing?.inFlight) {
    return { ok: false, code: "in-flight", reason: "队列中有指令正在投递，请稍后再试" };
  }
  if (existing && isLockActive(existing.restartHold, now) && existing.restartHold.token !== token) {
    return { ok: false, code: "already-held", reason: "该终端已在重启流程中" };
  }
  const entry = ensureEntry(store, addr);
  const prevPaused = Boolean(entry.restartHold ? entry.restartHold.prevPaused : entry.paused); // also of one that has run out: that pause is its own
  entry.paused = true;
  entry.idleSince = null;
  entry.restartHold = {
    token: String(token),
    prevPaused,
    startedAt: now,
    expiresAt: now + Math.max(5000, Number(ttlMs) || DEFAULT_RESTART_HOLD_TTL_MS),
  };
  return { ok: true, code: "held", prevPaused, queuedCount: entry.items.length };
}

/**
 * Release restart hold once restart finishes or aborts.
 * - `sameSession === true`: restores prior pause state (`prevPaused`) ONLY after verified same-session recovery.
 * - `sameSession === false` (Fresh or Failed): ALWAYS keeps queue paused & preserves all queued items untouched!
 * - `newAddr`: migrates queue atomically to the replacement terminal address (Direct-Exec compatibility path).
 */
export function releaseQueueRestartHold(store, addr, token, { sameSession = false, newAddr = null, reason = "" } = {}) {
  const entry = store?.byTerminal?.[addr];
  if (!entry) return { ok: true, migrated: false, paused: false };
  // Late, or a second time: the person may have paused the queue since, or something is on its way.
  if (token && entry.restartHold?.token !== token) {
    return { ok: false, code: "token-mismatch" };
  }
  const prevPaused = Boolean(entry.restartHold?.prevPaused);
  entry.restartHold = null;
  entry.idleSince = null;

  if (sameSession) {
    entry.paused = prevPaused;
    if (!entry.paused) entry.lastError = null;
  } else {
    entry.paused = prevPaused || entry.items.length > 0;
    if (entry.items.length > 0) {
      entry.lastError = reason || "会话已变更或未恢复原对话，队列已保持暂停等待确认";
    }
  }

  let targetAddr = addr;
  let migrated = false;
  if (newAddr && newAddr !== addr && (entry.items.length > 0 || entry.paused)) {
    const dest = store.byTerminal[newAddr];
    if (dest) {
      dest.items = [...entry.items, ...dest.items];
      if (entry.paused) halt(dest, entry.lastError || dest.lastError);
      dest.idleSince = null;
    } else {
      store.byTerminal[newAddr] = { ...entry, created: null, editing: null };
    }
    delete store.byTerminal[addr];
    targetAddr = newAddr;
    migrated = true;
  }

  // Clean up empty ephemeral hold shell so it doesn't clutter queues.json.
  const finalEntry = store.byTerminal[targetAddr];
  if (finalEntry && finalEntry.items.length === 0 && !finalEntry.paused && !finalEntry.inFlight && !finalEntry.restartHold && !finalEntry.lastError) {
    delete store.byTerminal[targetAddr];
  }
  return { ok: true, migrated, targetAddr, paused: Boolean(store.byTerminal[targetAddr]?.paused) };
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

/** What waited for a limit also goes to an agent whose last turn failed: the limit is what it failed at. */
export function isReadyFor(item, liveTerminal) {
  return isTerminalReady(liveTerminal) || Boolean(item?.wait) && liveTerminal?.state === "live" && extractTerminalStatus(liveTerminal) === "error";
}

// Observe current live terminal status; resets idleSince on any non-ready state (working/blocked/exited/held).
export function observeTerminalStatus(store, addr, liveTerminal, now = Date.now(), restartLocks = null) {
  const entry = store.byTerminal[addr];
  if (!entry) return;
  if (isLockActive(entry.restartHold, now) || hasActiveRestartLock(restartLocks, addr, now)) {
    entry.lastStatus = "restarting";
    entry.idleSince = null;
    return;
  }
  const st = liveTerminal ? extractTerminalStatus(liveTerminal) : "missing";
  entry.lastStatus = st;
  if (isReadyFor(entry.items[0], liveTerminal)) {
    if (entry.idleSince == null) entry.idleSince = now;
  } else {
    entry.idleSince = null;
  }
}

// Formal safety predicate: NEVER returns true on blocked, working, exited, paused, inFlight, restarting, or unsettled terminals.
export function canDrainTerminal(store, addr, liveTerminal, now = Date.now(), settleMs = DEFAULT_SETTLE_MS, restartLocks = null) {
  const entry = store?.byTerminal?.[addr];
  if (!entry) return false;
  if (entry.paused || entry.inFlight || entry.items.length === 0) return false;
  if (entry.editing === entry.items[0].id) return false; // the person is changing it
  if (isLockActive(entry.restartHold, now) || hasActiveRestartLock(restartLocks, addr, now)) return false;
  if (waitsForLimit(entry.items[0])) return false;
  if (!isReadyFor(entry.items[0], liveTerminal)) return false;
  if (entry.idleSince == null) return false;
  return (now - entry.idleSince) >= settleMs;
}

export function claimNextItem(store, addr, now = Date.now()) {
  const entry = store?.byTerminal?.[addr];
  return entry && !entry.paused ? claimItem(store, addr, entry.items[0]?.id, now) : null;
}

// Atomically takes an item, also out of a paused queue, persists `inFlightItem` for crash recovery, and resets idleSince.
export function claimItem(store, addr, itemId, now = Date.now()) {
  const entry = store?.byTerminal?.[addr];
  const at = entry?.items.findIndex((x) => x.id === itemId) ?? -1;
  if (at < 0 || entry.inFlight || isLockActive(entry.restartHold, now)) return null;
  const ahead = aheadOf(entry, at), [item] = entry.items.splice(at, 1);
  entry.inFlight = true;
  holdRanOut(entry, now);
  entry.restartHold = null;
  entry.inFlightItem = { ...item, dispatchedAt: now, ahead };
  entry.idleSince = null;
  if (!entry.paused) entry.lastError = null;
  return item;
}

/** Takes a claimed item that was not sent back to its place, to go out later by itself. */
export function requeueInFlight(store, addr) {
  const entry = store?.byTerminal?.[addr];
  if (!entry?.inFlightItem) return;
  const { dispatchedAt: _when, ahead, dropped, ...item } = entry.inFlightItem;
  if (!dropped) entry.items.splice(placeOf(entry.items, ahead), 0, item);
  entry.inFlight = false;
  entry.inFlightItem = null;
  entry.idleSince = null;
}

export function finishInFlight(store, addr, ok, err = null, itemToRequeue = null) {
  const entry = store?.byTerminal?.[addr];
  if (!entry) return;
  const prevItem = entry.inFlightItem;
  entry.inFlight = false;
  entry.inFlightItem = null;
  entry.idleSince = null;
  if (ok && prevItem) store.sent = [...(store.sent ?? []), prevItem.id].slice(-200); // longer than an undo is offered
  if (!ok && prevItem?.dropped) store.unsure = [...(store.unsure ?? []), prevItem.id].slice(-200);
  if (!ok) {
    const restore = !prevItem?.dropped && (itemToRequeue || prevItem);
    if (restore && !entry.items.some((x) => x.id === restore.id)) {
      entry.items.splice(placeOf(entry.items, prevItem?.ahead), 0, restore);
    }
    entry.paused = true;
    entry.failedAt = Date.now(); // the same words can come twice, so a click says when it was made
    entry.lastError = String(err || "Delivery failed");
  } else if (!entry.paused) {
    entry.lastError = null; // sent out of a paused queue, the rest still stands there for the same reason
  }
}

/**
 * Keeps the queue of a terminal that is not in the list any more, paused: nothing goes out by itself when it comes back.
 * `live` is a Map of address to terminal. `layouts` is machines(), which tells a machine that is away from a closed terminal.
 * A closed terminal's queue goes GONE_KEEP_DAYS later. Returns whether anything changed, and the queues whose terminal was closed just now.
 */
export function trackGoneTerminals(store, live, layouts, now = Date.now()) {
  let changed = false;
  const closed = [];
  for (const addr in store.byTerminal) {
    const entry = store.byTerminal[addr], term = live.get(addr);
    if (holdRanOut(entry, now)) changed = true;
    if (term) {
      entry.title = term.title || "";
      // A restarted core gives a terminal back under its old address and time. Another time is another terminal.
      const created = term.created_ms || entry.created;
      if (created === entry.created && !entry.missingSince && !entry.goneAt) continue;
      if ((entry.created || entry.goneAt) && created !== entry.created && (entry.items.length || entry.inFlight)) {
        halt(entry, REPLACED);
      }
      Object.assign(entry, { created, missingSince: null, gone: "", goneAt: null });
      changed = true;
      continue;
    }
    const slash = addr.lastIndexOf("/"), machine = slash < 0 ? null : addr.slice(0, slash);
    const layout = layouts.find((m) => m.name === machine)?.layout;
    if (entry.inFlight || isLockActive(entry.restartHold, now) || layout === "loading") {
      entry.missingSince = null;
      continue;
    }
    // The pause of an empty queue stays as long as its terminal may come back.
    const back = entry.paused && (layout === "unavailable" || now - (entry.missingSince ?? now) < GONE_SETTLE_MS);
    if (!entry.items.length && !back) {
      delete store.byTerminal[addr];
      changed = true;
      continue;
    }
    entry.missingSince ??= now; // a machine may be ready a moment before its terminals are in the list
    if (now - entry.missingSince < GONE_SETTLE_MS) continue;
    const gone = layout === "unavailable" ? "away" : "closed";
    if (gone === "closed" && entry.goneAt && now - entry.goneAt > GONE_KEEP_DAYS * 86400000) {
      delete store.byTerminal[addr];
      changed = true;
      continue;
    }
    if (entry.gone === gone) continue;
    if (gone === "closed" && !entry.goneAt) {
      entry.goneAt = now;
      closed.push({ addr, title: entry.title, count: entry.items.length });
    }
    entry.gone = gone;
    entry.paused = true;
    entry.lastError ||= "终端离开过，队列已暂停，确认后点「恢复队列」";
    changed = true;
  }
  return { changed, closed };
}

export function queueCountsMap(store, now = Date.now()) {
  const out = {};
  for (const [addr, entry] of Object.entries(store?.byTerminal ?? {})) {
    const n = (entry?.items?.length ?? 0) + (entry?.inFlight ? 1 : 0);
    const held = isLockActive(entry?.restartHold, now);
    if (n > 0 || held) {
      out[addr] = { count: n, paused: Boolean(entry.paused || held), inFlight: Boolean(entry.inFlight), restartHeld: held };
    }
  }
  return out;
}

/**
 * Safe Handoff destination selector:
 * - If caller explicitly chose `wantedTarget`, NEVER silently fall back to `targets[0]` when it disappears!
 * - Blocks direct send if target is blocked or actively restarting.
 */
export function resolveHandoffDestination({ targets = [], wantedTarget = "", mode = "send", restartLocks = null, now = Date.now() } = {}) {
  const list = Array.isArray(targets) ? targets.filter(isAgentTerminal) : [];
  const wanted = String(wantedTarget || "").trim();
  let dest = null;
  if (wanted) {
    dest = list.find((t) => String(t?.address ?? t?.id ?? "") === wanted) ?? null;
    if (!dest) {
      return { ok: false, code: "target-missing", dest: null, reason: `指定的目标终端 (${wanted}) 已关闭或已不在运行 Agent，已阻止自动切换到其他终端` };
    }
  } else {
    dest = list[0] ?? null;
    if (!dest) {
      return { ok: false, code: "no-targets", dest: null, reason: "没有其他运行中的 Agent，已复制到剪贴板。" };
    }
  }
  const destAddr = String(dest.address ?? dest.id ?? "");
  if (hasActiveRestartLock(restartLocks, destAddr, now)) {
    return {
      ok: false,
      code: "target-restarting",
      dest,
      destAddr,
      reason: `目标 ${dest.title || destAddr} 正在重启会话，已阻止${mode === "enqueue" ? "直发" : "直接发送"}，请稍后再试。`,
    };
  }
  if (extractTerminalStatus(dest) === "blocked") {
    return {
      ok: false,
      code: "target-blocked",
      dest,
      destAddr,
      reason: `目标 ${dest.title || destAddr} 正处于 blocked 状态，已拒绝直发。`,
    };
  }
  return { ok: true, code: "ok", dest, destAddr, reason: "" };
}
