export const SHELL_NAMES = new Set(["zsh", "bash", "sh", "fish", "dash", "csh", "tcsh", "ksh", "nu", "pwsh", "powershell", "cmd", "login"]);

const WIN_SHELL_NAMES = new Set(["powershell", "pwsh", "cmd"]);

export function isConfirmedShell(term) {
  const fg = term?.foreground;
  const name = String(fg?.name || "").split(/[\\/]/).pop().replace(/^-/, "").replace(/\.exe$/i, "").toLowerCase();
  if (term?.state !== "live" || !SHELL_NAMES.has(name)) return false;
  // Windows Herdr wraps interactive PowerShell with `-NoExit -Command "$global:__hc_prompt = ..."`;
  // when foreground PID equals the terminal root shell PID, we are unambiguously back at the shell prompt.
  const sameRootShell = Boolean(fg?.pid && term?.pid && fg.pid === term.pid);
  const isWinShell = WIN_SHELL_NAMES.has(name);
  const args = Array.isArray(fg?.argv) ? fg.argv.slice(1).map(String) : [];
  // Reject non-interactive command execution shells (e.g. `zsh -ilc agy`, `sh -c ...`, `bash -c ...`).
  if (isWinShell) {
    if (!sameRootShell && !args.every(arg => /^-(?:noexit|nologo|noprofile|sta|mta)$/i.test(arg))) return false;
  } else {
    if (!args.every(arg => /^(?:-[ilf]+|--(?:login|interactive))$/.test(arg))) return false;
  }
  if (!term.status) return true;
  const status = typeof term.status === "string" ? term.status : term.status.state;
  // Herdr retains the exited agent's last OSC 7501 status (`idle`, `done`, `working`, `blocked`)
  // on the parent/nested interactive shell after the child CLI exits. Once foreground has returned
  // to a verified interactive shell (no `-c` / script args), the agent process is gone.
  return status === "idle" || status === "done" || status === "working" || status === "blocked";
}

export function visibleAgents(rows, terminals) {
  const returned = new Set(terminals.filter(t => t.state === "finished" || isConfirmedShell(t)).map(t => t.address));
  return rows.filter(a => !returned.has(a.address));
}
