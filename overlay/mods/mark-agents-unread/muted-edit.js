// Changes to the muted agents, and the list without them.
import { extractMachineFromAddress, isAgentMuted, isSafeKey, normalizeMutedStore } from "./muted-agents.js";

export function canonMutedStore(store) {
  const s = normalizeMutedStore(store);
  return JSON.stringify([
    Object.entries(s.agents).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    Object.entries(s.machines).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
}

export function toggleMutedAgent(store, address, meta = {}, now = Date.now()) {
  const next = normalizeMutedStore(store);
  const key = String(address ?? "").trim();
  if (!isSafeKey(key)) return next;
  if (Object.hasOwn(next.agents, key)) {
    delete next.agents[key];
  } else {
    const title = typeof meta?.title === "string" ? meta.title.slice(0, 120) : "";
    const machine = typeof meta?.machine === "string" && meta.machine.trim()
      ? meta.machine.trim()
      : (extractMachineFromAddress(key) ?? "");
    next.agents[key] = {
      title,
      machine,
      at: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
    };
  }
  return next;
}

export function clearMutedAll(_store) {
  return { v: 1, agents: {}, machines: {} };
}

export function filterMutedAgents(list, store) {
  const norm = normalizeMutedStore(store);
  const visible = [];
  const muted = [];
  for (const a of Array.isArray(list) ? list : []) {
    if (isAgentMuted(norm, a)) muted.push(a);
    else visible.push(a);
  }
  return { visible, muted };
}
