// The command that adds a machine.
import { validateSessionName } from "./session-name.js";

/**
 * Build `hc machine add` arguments for adding a remote host, defaulting to an isolated `--session <slug>`.
 */
export function buildAddMachineArgs(target, { isolate = true, sessionName = "", json = true } = {}) {
  const t = String(target ?? "").trim();
  if (!t) return { ok: false, reason: "请输入远端 SSH 目标" };
  if (isolate) {
    const res = validateSessionName(sessionName, { allowDefault: false });
    if (!res.ok) return { ok: false, reason: res.reason };
    const cliArgs = ["machine", "add", t, "--session", res.session];
    return {
      ok: true,
      args: json ? [...cliArgs, "--json"] : [...cliArgs],
      cliArgs,
      session: res.session,
    };
  }
  const cliArgs = ["machine", "add", t];
  return {
    ok: true,
    args: json ? [...cliArgs, "--json"] : [...cliArgs],
    cliArgs,
    session: null,
  };
}
