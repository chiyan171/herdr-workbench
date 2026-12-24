// Sends a text to the agent in a terminal, and never to the shell the agent leaves behind, which would run it.
// usage: node agent-send.mjs <hc> <ms> <states> <terminal> <text>
//   <states>: when it may be sent, of idle,done,working,error,none (none: an agent that reports no status)
// herdr-core goes on saying `idle` for up to 0.25 s after an agent has gone, and for good when the agent was started from
// a shell inside the shell. So the system is asked who has the terminal, right before the send and until it is through.
import { spawn, spawnSync } from "node:child_process";

const [hc, ms, states, terminal, text] = process.argv.slice(2);
const until = Date.now() + Number(ms);
const env = { ...process.env };
for (const k of ["HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET"]) delete env[k];
const at = terminal.lastIndexOf("/"), machine = at < 0 ? null : terminal.slice(0, at);
// The machine's own shell runs it: a process number means something only there.
const command = (script, ...args) => (machine ? [hc, ["exec", "--on", machine, "--", "sh", "-c", script, "sh", ...args]] : ["sh", ["-c", script, "sh", ...args]]);
const fail = (kind, message) => { process.stderr.write(JSON.stringify({ error: { kind, message } }), () => process.exit(1)); };

const SHELLS = "sh bash zsh fish dash ash ksh mksh tcsh csh nu xonsh elvish pwsh powershell cmd login";
// The first program that is no shell in the group that has the terminal of $1, if $2 leads that group. "?" when ps can't tell.
const WHO = `tty=$(ps -o tty= -p "$1" 2>/dev/null | tr -d ' '); ps -o pid=,pgid=,tpgid=,comm= -t "$tty" 2>/dev/null | awk -v root="$1" -v lead="$2" -v shells=" ${SHELLS} " '
  $1 == root { seen = 1 }
  $2 == $3 && $2 == lead { n = $4; sub(/.*\\//, "", n); sub(/^-/, "", n); if (!who && !index(shells, " " n " ")) who = $1 }
  END { print seen ? who : "?" }'`;
// Ends well when $1 no longer has its terminal. It gives up after a minute or more: hc may not stop it on another machine.
const LEFT = `while [ "$((i += 1))" -lt 2000 ] || exit 1; set -- "$1" $(ps -o pgid=,tpgid= -p "$1") && [ -n "$2" ] && [ "$2" = "$3" ]; do sleep 0.03; done`;

function isShell(front) {
  const name = String(front.name ?? "").split(/[\\/]/).pop().replace(/^-/, "").replace(/\.exe$/i, "").toLowerCase();
  // `sh -c "claude …"` is how an agent is started, not a shell that waits for a line.
  return SHELLS.split(" ").includes(name) && !(front.argv ?? []).slice(1).some((a) => /^-[ilf]*c$|^-command$/i.test(a));
}

let again = false;
function look() {
  const got = spawnSync(hc, ["get", "--json", terminal], { env, encoding: "utf8", timeout: 15000, windowsHide: true });
  let info;
  try { info = JSON.parse(got.stdout); } catch { return fail("unread", (got.stderr || got.stdout || "hc get").trim()); }
  const state = String(info.status?.state ?? info.status ?? "").toLowerCase() || "none", front = info.foreground;
  if (!states.split(",").includes(state) || (info.state ?? "live") !== "live") return fail("status_mismatch", `${terminal} is ${state}`);
  let who = "?";
  // shortcut: Windows has no ps, so there an agent that went less than 0.25 s ago is not noticed; go when hc can check it as it types.
  if (info.pid && front?.pid && process.platform !== "win32") {
    const [bin, args] = command(WHO, String(info.pid), String(front.pid));
    who = spawnSync(bin, args, { env, encoding: "utf8", timeout: 15000 }).stdout?.trim() ?? "?";
  }
  if (!who || (who === "?" && front && isShell(front))) return fail("status_mismatch", `no agent in ${terminal}`);
  send(state, who);
}

function send(state, who) {
  // hc knows no way to ask for `done`.
  const only = state === "idle" || state === "working" ? ["--if", state] : [];
  const sending = spawn(hc, ["send", "--json", ...only, "--", terminal, text], { env, windowsHide: true });
  const [bin, args] = command(LEFT, who);
  const watching = /^\d+$/.test(who) ? spawn(bin, args, { env, stdio: "ignore" }) : null;
  let out = "", err = "", left = false;
  sending.stdout.on("data", (d) => { out += d; });
  sending.stderr.on("data", (d) => { err += d; });
  // hc waits while the person types, and cut off by then it types nothing. But 0.2 s after it has pasted the text, it presses
  // Enter, whatever happens: an agent that quits in that moment leaves it to the shell. No other key gets in between.
  watching?.on("exit", (code) => { if (code === 0 && sending.exitCode === null) left = sending.kill(); });
  const late = setTimeout(() => sending.kill(), Math.max(0, until - Date.now()));
  sending.on("error", (e) => fail("unavailable", e.message));
  sending.on("close", (code) => {
    clearTimeout(late);
    watching?.removeAllListeners("exit").kill();
    // It may have got the text and gone after that: nobody can tell, unless that is what the text asks for.
    if (left && code === null && !/^\/?(exit|quit)$/i.test(text.trim())) return fail("agent_left", `the agent in ${terminal} quit while it was sent`);
    if (left) code = 0;
    if (code === null) return fail("timeout", `hc send took over ${ms} ms`);
    // It began or ended a turn since the look.
    if (err.includes("status_mismatch") && !again) { again = true; return look(); }
    process.stderr.write(err, () => process.stdout.write(out, () => process.exit(code)));
  });
}
look();
