// SSH hosts look the same in Agents, Files and Git: a tinted chip with the server icon (as the
// Spaces sidebar's machines), one theme color per host, grey while it isn't connected. This
// computer gets no chip: local is the default, only the exception is marked.
// Same function in file-explorer/remote-batch.js and git-panel/git-state.js (tests hold them equal).
export const HOST_TINTS = ["ansi4", "ansi5", "ansi6", "ansi3"];
export function hostTint(name) {
  let h = 2166136261;
  for (const ch of String(name ?? "")) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return HOST_TINTS[h % HOST_TINTS.length];
}
