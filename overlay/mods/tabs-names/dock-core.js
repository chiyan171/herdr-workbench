// Persistent right-sidebar dock state and context bindings for Herdr Workbench.
// Pure, zero-dependency: dock visibility/open state is user intent, independent of the active
// scope/space/tab; only an explicit toggle/close changes it. Wide tool tabs temporarily cover
// the dock without erasing that intent.

export const DOCK_KEY = "tabs-names.dock";
export const DOCK_SCHEMA_VERSION = 1;
export const DOCK_DEFAULT_WIDTH = 368;
export const DOCK_MIN_WIDTH = 240;
export const DOCK_MAX_WIDTH = 2000;

// Layout panel-body slot ids. "search" shares the Files surface; "git" is the command alias of
// "changes". Unknown slots are rejected so stale persisted state can never target a missing node.
export const DOCK_SLOTS = ["files", "changes", "search", "sessions", "prompts", "scheduler", "browser"];

// The modules the layout's dock has. Herdr's own `workspace.panels` is not asked: its welcome page
// saves an empty list just by being looked at, which would hide Files and Git for good.
export function layoutSlots(body) {
  const ids = (body?.children ?? []).map((c) => c?.id);
  return DOCK_SLOTS.filter((slot) => ids.includes(slot));
}

// Where each tool's CONTENT comes from. Visibility is never bound here: all slots keep the same
// persistent dock open state; switching scope only re-resolves the content of project-scoped
// tools, while global/device tools ignore project/scope changes.
export const DOCK_BINDINGS = {
  files: "project",
  changes: "project",
  search: "project",
  sessions: "device",
  prompts: "global",
  scheduler: "device",
  browser: "scope",
};

// Explicitly accepted aliases from external commands/old state.
const SLOT_ALIASES = { git: "changes", prompts: "prompts" };

export function normalizeSlot(slot) {
  const raw = String(slot ?? "").trim();
  const mapped = SLOT_ALIASES[raw] ?? raw;
  return DOCK_SLOTS.includes(mapped) ? mapped : null;
}

export function normalizeDockState(raw, { width: fallbackWidth } = {}) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const active = normalizeSlot(src.active);
  const fallback = Number.isFinite(fallbackWidth) && fallbackWidth > 0 ? fallbackWidth : DOCK_DEFAULT_WIDTH;
  const rawW = Number(src.width);
  const width = Number.isFinite(rawW) && rawW > 0
    ? Math.min(DOCK_MAX_WIDTH, Math.max(DOCK_MIN_WIDTH, Math.round(rawW)))
    : Math.min(DOCK_MAX_WIDTH, Math.max(DOCK_MIN_WIDTH, Math.round(fallback)));
  const open = Boolean(src.open) && Boolean(active);
  return { v: DOCK_SCHEMA_VERSION, open, active, width };
}

export function dockVisible(state, wideActive = false) {
  const st = normalizeDockState(state);
  return Boolean(st.open && st.active && !wideActive);
}

export function isWideCoveringDock({ activeWide = null } = {}) {
  return Boolean(activeWide);
}

// Clicking a tool entry opens that tool; clicking the already-open active tool closes the dock
// explicitly. Opening another tool while the dock is open switches the active slot in place.
export function toggleDockState(state, slot) {
  const st = normalizeDockState(state);
  const target = normalizeSlot(slot);
  if (!target) return st;
  if (st.open && st.active === target) return { ...st, open: false };
  return { ...st, open: true, active: target };
}

// The dock toggle (title-bar button, ⌘⌥B): hides the dock and keeps its module, or shows the
// module last hidden. With none remembered, or one no longer enabled: Files, else the first
// enabled module. `visible` is what is on screen: a dock covered by a wide tool tab is hidden.
export function dockRestoreSlot(state, enabled = DOCK_SLOTS) {
  const st = normalizeDockState(state);
  const allowed = (Array.isArray(enabled) ? enabled : DOCK_SLOTS).map(normalizeSlot).filter(Boolean);
  if (st.active && allowed.includes(st.active)) return st.active;
  if (allowed.includes("files")) return "files";
  return allowed[0] ?? null;
}

export function toggleDockVisibility(state, { visible = false, enabled = DOCK_SLOTS } = {}) {
  const st = normalizeDockState(state);
  if (visible) return { ...st, open: false };
  const slot = dockRestoreSlot(st, enabled);
  return slot ? { ...st, open: true, active: slot } : st;
}

export function openDockState(state, slot) {
  const st = normalizeDockState(state);
  const target = normalizeSlot(slot);
  if (!target) return st;
  return { ...st, open: true, active: target };
}

export function closeDockState(state) {
  const st = normalizeDockState(state);
  return { ...st, open: false };
}

// Dock width only changes when the user drags/resizes it (observed from layout geometry).
// Showing, hiding, switching modules or switching scope never invents a new width.
export function rememberDockWidth(state, width) {
  const st = normalizeDockState(state);
  const px = Number(width);
  if (!Number.isFinite(px) || px <= 0) return st;
  const clamped = Math.min(DOCK_MAX_WIDTH, Math.max(DOCK_MIN_WIDTH, Math.round(px)));
  if (clamped === st.width) return st;
  return { ...st, width: clamped };
}

// Context binding table for tools: scope/space switches must not affect global tools; scheduler
// follows the device only; project tools resolve against the active scope's folder/machine.
export function dockContentBinding(slot) {
  const target = normalizeSlot(slot);
  return target ? DOCK_BINDINGS[target] : null;
}

// Identity of the content context a tool depends on. For global tools it is always null, so a
// scope/device change can never be mistaken for a content change; for device tools only the
// machine name matters; for project tools both machine and folder matter.
export function dockContextKey(slot, { machine = "", folder = "" } = {}) {
  const binding = dockContentBinding(slot);
  if (binding === "global") return null;
  const m = String(machine ?? "");
  if (binding === "device") return m;
  const f = String(folder ?? "");
  return `${m}\0${f}`;
}

// Legacy migration: keep the panel that was actually visible; otherwise start closed. Never
// restore a different per-space panel during a scope switch.
export function initialDockState({ visibleSlot = null, width = DOCK_DEFAULT_WIDTH, enabled = DOCK_SLOTS } = {}) {
  const slot = normalizeSlot(visibleSlot);
  const allowed = Array.isArray(enabled) ? enabled.map(normalizeSlot).filter(Boolean) : DOCK_SLOTS;
  const active = slot && allowed.includes(slot) ? slot : null;
  return normalizeDockState({ v: DOCK_SCHEMA_VERSION, open: Boolean(active), active, width });
}
