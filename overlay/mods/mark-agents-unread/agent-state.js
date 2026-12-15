export const SHELL_NAMES = new Set(["zsh", "bash", "sh", "fish", "dash", "csh", "tcsh", "ksh", "nu", "pwsh", "powershell", "cmd", "login"]);

export function isConfirmedShell(term) {
  const fg = term?.foreground;
  const name = String(fg?.name || "").replace(/^-/, "").replace(/\.exe$/i, "").toLowerCase();
  if (term?.state !== "live" || !SHELL_NAMES.has(name)) return false;
  // Herdr retains AGY idle on the nested login shell after `exec /bin/zsh -il`.
  const args = fg.argv?.slice(1) || [];
  if (!args.every(arg => /^-[ilf]+$/.test(arg))) return false;
  if (!term.status) return true;
  const status = typeof term.status === "string" ? term.status : term.status.state;
  return status === "idle" && name === "zsh" && args.some(arg => arg.includes("i"));
}

export function visibleAgents(rows, terminals) {
  const returned = new Set(terminals.filter(t => t.state === "finished" || isConfirmedShell(t)).map(t => t.address));
  return rows.filter(a => !returned.has(a.address));
}
