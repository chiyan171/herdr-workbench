// Which remote machines and agents the person does not want to hear from.

export const MUTED_AGENTS_KEY = "agents.muted";
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export function isSafeKey(key) {
  return typeof key === "string" && key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

/**
 * Extract the `<machine>` prefix from a remote Herdr address (`<machine>/t12` or `<machine>/sp1`).
 * Local bare addresses return null.
 */
export function extractMachineFromAddress(addr) {
  const s = String(addr ?? "").trim();
  const idx = s.indexOf("/");
  if (idx <= 0) return null;
  const prefix = s.slice(0, idx);
  return isSafeKey(prefix) ? prefix : null;
}

/**
 * Normalize persisted/shared muted-agents store.
 * Shape: `{ v: 1, agents: { [address]: { title, machine, at } }, machines: { [machineName]: { at } } }`
 */
export function normalizeMutedStore(raw) {
  const agents = {};
  const machines = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (raw.agents && typeof raw.agents === "object" && !Array.isArray(raw.agents)) {
      for (const [k, v] of Object.entries(raw.agents)) {
        if (!isSafeKey(k) || !v || typeof v !== "object") continue;
        const title = typeof v.title === "string" ? v.title.slice(0, 120) : "";
        const machine = typeof v.machine === "string" && v.machine.trim()
          ? v.machine.trim()
          : (extractMachineFromAddress(k) ?? "");
        const at = Number.isFinite(Number(v.at)) ? Number(v.at) : 0;
        agents[k] = { title, machine, at };
      }
    }
    if (raw.machines && typeof raw.machines === "object" && !Array.isArray(raw.machines)) {
      for (const [k, v] of Object.entries(raw.machines)) {
        if (!isSafeKey(k) || !v || typeof v !== "object") continue;
        const at = Number.isFinite(Number(v.at)) ? Number(v.at) : 0;
        machines[k] = { at };
      }
    }
  }
  return { v: 1, agents, machines };
}

export function toggleMutedMachine(store, machineName, now = Date.now()) {
  const next = normalizeMutedStore(store);
  const key = String(machineName ?? "").trim();
  if (!isSafeKey(key)) return next;
  if (Object.hasOwn(next.machines, key)) {
    delete next.machines[key];
  } else {
    next.machines[key] = {
      at: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
    };
  }
  return next;
}

export function isMachineMuted(store, machineName) {
  if (!store || typeof store !== "object") return false;
  const key = String(machineName ?? "").trim();
  if (!isSafeKey(key)) return false;
  const machines = store.machines;
  return Boolean(machines && typeof machines === "object" && Object.hasOwn(machines, key) && machines[key]);
}

export function isAgentMuted(store, agentOrAddress) {
  if (!store || typeof store !== "object") return false;
  const isObj = Boolean(agentOrAddress && typeof agentOrAddress === "object");
  const addr = String(isObj ? (agentOrAddress.address ?? "") : (agentOrAddress ?? "")).trim();
  if (isSafeKey(addr) && store.agents && typeof store.agents === "object" && Object.hasOwn(store.agents, addr) && store.agents[addr]) {
    return true;
  }
  const machineName = (isObj && typeof agentOrAddress.machine === "string" && agentOrAddress.machine.trim())
    || extractMachineFromAddress(addr)
    || (isObj && typeof agentOrAddress.space === "string" ? extractMachineFromAddress(agentOrAddress.space) : null);
  return Boolean(machineName && isMachineMuted(store, machineName));
}
