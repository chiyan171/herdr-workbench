// What we know about a remote machine: does it share the default session with others.
import { isSafeKey } from "./muted-agents.js";

export const OPEN_ISOLATION_KEY = "spaces-sidebar.openIsolation";
export const MACHINE_META_KEY = "spaces-sidebar.machineMeta";

/**
 * True when a configured remote machine is running on the shared `default` core session
 * (i.e. no dedicated `--session <name>` isolation is active).
 */
export function isSharedDefaultSession(machine) {
  if (!machine || typeof machine !== "object") return false;
  const name = typeof machine.name === "string" ? machine.name.trim() : "";
  if (!name) return false;
  const session = typeof machine.session === "string" ? machine.session.trim() : "";
  return !session;
}

/**
 * Normalize remote machine metadata published by `spaces-sidebar` from `hc machine ls --json`
 * so `mark-agents-unread` can surface shared-default status and launch Session isolation directly.
 */
export function normalizeMachineMetaMap(raw) {
  const out = {};
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === "object" ? Object.values(raw) : []);
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const name = typeof m.name === "string" ? m.name.trim() : "";
    if (!isSafeKey(name)) continue;
    const session = typeof m.session === "string" && m.session.trim() ? m.session.trim() : null;
    out[name] = {
      name,
      id: typeof m.id === "string" && m.id.trim() ? m.id.trim() : null,
      target: typeof m.target === "string" ? m.target.trim() : "",
      via: Boolean(m.via),
      temporary: Boolean(m.temporary),
      session,
      state: typeof m.state === "string" ? m.state.trim() : "",
      peerProbeOk: Boolean(m.peerProbeOk),
      peerCount: Number.isFinite(Number(m.peerCount)) ? Math.max(0, Math.floor(Number(m.peerCount))) : 0,
      peers: Array.isArray(m.peers) ? m.peers.filter((x) => typeof x === "string" && x.trim()).slice(0, 16) : [],
    };
  }
  return out;
}

/**
 * Classify shared-default multi-peer risk for a remote machine.
 * Solo hosts (`peers <= 1`) and unprobed hosts never trigger noisy multi-peer badges or banners.
 */
export function classifySharedDefaultRisk(machine, peerProbe = null) {
  if (!isSharedDefaultSession(machine)) {
    return { kind: "isolated", peerCount: 0, peers: [], isMultiPeer: false };
  }
  if (peerProbe?.ok && Number(peerProbe.peerCount) >= 2) {
    return {
      kind: "multi-peer",
      peerCount: Math.floor(Number(peerProbe.peerCount)),
      peers: Array.isArray(peerProbe.peers) ? peerProbe.peers.filter((x) => typeof x === "string" && x.trim()) : [],
      isMultiPeer: true,
    };
  }
  if (peerProbe?.ok && Number(peerProbe.peerCount) <= 1) {
    return {
      kind: "solo-default",
      peerCount: Math.max(0, Math.floor(Number(peerProbe.peerCount) || 0)),
      peers: Array.isArray(peerProbe.peers) ? peerProbe.peers.filter((x) => typeof x === "string" && x.trim()) : [],
      isMultiPeer: false,
    };
  }
  return { kind: "unknown-default", peerCount: 0, peers: [], isMultiPeer: false };
}
