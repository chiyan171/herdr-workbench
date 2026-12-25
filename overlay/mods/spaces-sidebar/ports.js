// The ports that programs in a space's terminals listen on, for the space's menu. Asked when the menu opens, never on a timer.
// A program belongs to a terminal when it runs under it, or was started there and left behind (`npm run dev &` by an agent):
// then hc's own variables in its environment name the terminal (not on Windows, where they can't be read).

import { exec, terminals, window } from "herdr";
import { isWinPlatform } from "./platform-runtime.js";
import { pathBase } from "./paths.js";

// For macOS and Linux, here and over SSH. Its argument is the process of one of the terminals: its parent is the core that holds them.
export const UNIX = `PATH="$PATH:/usr/sbin:/sbin"
ps -eo pid=,ppid=,comm= 2>/dev/null || ps -o pid,ppid,comm
ps -o command= -p "$(ps -o ppid= -p "$1" | tr -d ' ')" 2>/dev/null | sed 's/^/holder /'
mark() { awk '{ t = s = ""; for (i = 2; i <= NF; i++) { if ($i ~ /^HC_TERMINAL_ID=/) t = $i; if ($i ~ /^HC_TERMINAL_SOCKET=/) s = $i } if (t) print "from", $1, t, s }'; }
environ() { for p in $(sort -u); do printf '%s ' "$p"; tr '\\0\\n' '\\n ' < "/proc/$p/environ" | grep '^HC_TERMINAL_' | tr '\\n' ' '; echo; done 2>/dev/null | mark; }
if [ "$(uname)" = Darwin ]; then
  found=$(lsof -nP -iTCP -sTCP:LISTEN -Fpn)
  pids=$(printf '%s\\n' "$found" | sed -n 's/^p//p' | paste -sd, -)
  [ -z "$pids" ] || ps eww -o pid=,command= -p "$pids" | mark
elif command -v ss >/dev/null; then
  found=$(ss -ltnp)
  printf '%s\\n' "$found" | grep -o 'pid=[0-9]*' | cut -d= -f2 | environ
else
  found=$(cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk '$4 == "0A" { print "socket", $10, $2 }'
    ls -l /proc/[0-9]*/fd 2>/dev/null | awk '/\\/fd:$/ { n = split($0, p, "/") } match($0, /socket:\\[[0-9]+/) { print "held", substr($0, RSTART + 8, RLENGTH - 8), p[n - 1] }')
  printf '%s\\n' "$found" | awk '$1 == "socket" { l[$2] } $1 == "held" && $2 in l { print $3 }' | environ
fi
printf '%s\\n' "$found"`;

export const WINDOWS = `[Console]::OutputEncoding=[Text.Encoding]::UTF8
Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }
Get-NetTCPConnection -State Listen | ForEach-Object { "listen $($_.OwningProcess) $($_.LocalPort) $($_.LocalAddress)" }`;

// Where to ask for it: a server on every address, or on this machine only, answers at localhost; one on a certain address only there.
const hostOf = (address) => (/^\d+\.\d+\.\d+\.\d+$/.test(address) && !/^(?:0\.0\.0\.0|127\.)/.test(address) ? address : "localhost");
const split = (at) => { const i = at.lastIndexOf(":"); return { address: at.slice(0, i), port: Number(at.slice(i + 1)) }; };
// /proc/net/tcp: hexadecimal, an IPv4 address from its last byte to its first.
const unhex = (at) => {
  const [a, port] = at.split(":");
  return { address: a.length === 8 ? a.match(/../g).reverse().map((b) => parseInt(b, 16)).join(".") : "::", port: parseInt(port, 16) };
};

/** What a script above has printed: { parent: pid → pid, name: pid → program, from: pid → its terminal, socket, holder, listening: [{ pid, address, port }] }. */
export function read(text) {
  const out = { parent: new Map(), name: new Map(), from: new Map(), holder: "", listening: [] };
  const sockets = new Map();
  let pid = 0, m;
  for (const line of text.split(/\r?\n/)) {
    if ((m = /^\s*(\d+)\s+(\d+)\s+(\S.*)$/.exec(line))) { out.parent.set(Number(m[1]), Number(m[2])); out.name.set(Number(m[1]), pathBase(m[3].trim()).replace(/\.exe$/i, "")); }
    else if ((m = /^from (\d+) HC_TERMINAL_ID=(\S+) (?:HC_TERMINAL_SOCKET=(\S+))?/.exec(line))) out.from.set(Number(m[1]), { terminal: m[2], socket: m[3] ?? "" });
    else if ((m = /^holder .*--socket (.+)$/.exec(line))) out.holder = m[1];
    else if ((m = /^p(\d+)$/.exec(line))) pid = Number(m[1]); // lsof
    else if (/^n\S+:\d+$/.test(line)) out.listening.push({ pid, ...split(line.slice(1)) });
    else if (/^LISTEN\s/.test(line)) { // ss
      const at = split(line.trim().split(/\s+/)[3]);
      for (const [, p] of line.matchAll(/pid=(\d+)/g)) out.listening.push({ pid: Number(p), ...at });
    } else if ((m = /^listen (\d+) (\d+) (\S+)$/.exec(line))) out.listening.push({ pid: Number(m[1]), address: m[3], port: Number(m[2]) }); // Windows
    else if ((m = /^socket (\d+) ([0-9A-F]+:[0-9A-F]+)$/.exec(line))) sockets.set(m[1], unhex(m[2])); // /proc
    else if ((m = /^held (\d+) (\d+)$/.exec(line)) && sockets.has(m[1])) out.listening.push({ pid: Number(m[2]), ...sockets.get(m[1]) });
  }
  return out;
}

const folder = (p) => p.slice(0, p.lastIndexOf("/") + 1);
/** The ports of these terminals: [{ port, host, program }], by number. */
export function portsOf(terms, found) {
  const own = new Set(terms.map((t) => t.pid)), ids = new Set(terms.map((t) => t.address.split("/").pop()));
  // An agent's own port is for its editor, not for the person.
  const agents = new Set(terms.filter((t) => t.program?.agent).map((t) => t.foreground?.pid));
  const mine = (pid) => {
    const from = found.from.get(pid);
    if (from && ids.has(from.terminal) && found.holder && folder(from.socket) === folder(found.holder)) return true;
    const seen = new Set();
    for (let p = pid; p > 1 && !seen.has(p); p = found.parent.get(p) ?? 0) { if (own.has(p)) return true; seen.add(p); }
    return false;
  };
  const ports = new Map();
  for (const { pid, address, port } of found.listening) {
    if (!port || agents.has(pid) || !mine(pid)) continue;
    const host = hostOf(address);
    if (!ports.has(port) || host === "localhost") ports.set(port, { port, host, program: found.name.get(pid) ?? "" });
  }
  return [...ports.values()].sort((a, b) => a.port - b.port);
}

/** The terminals of a space, those its agents started among them. */
export function terminalsOf(space, on) {
  const bare = (id) => String(id ?? "").split("/").pop();
  const there = terminals().filter((t) => t.state === "live" && t.address.includes("/") === Boolean(on) && (!on || t.address.startsWith(`${on}/`)));
  const mine = new Set(there.filter((t) => t.labels?.["herdr.space"] === bare(space)).map((t) => bare(t.address)));
  for (let grew = true; grew;) {
    grew = false;
    for (const t of there) if (t.parent && mine.has(bare(t.parent)) && !mine.has(bare(t.address))) { mine.add(bare(t.address)); grew = true; }
  }
  return there.filter((t) => mine.has(bare(t.address)));
}

/** The ports of a space, or { error }. */
export async function listPorts(space, on) {
  try {
    const terms = terminalsOf(space, on).filter((t) => t.pid);
    if (!terms.length) return [];
    const r = !on && isWinPlatform(window()?.platform)
      ? await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS], { timeout: 15000 })
      : await exec("sh", ["-c", UNIX, "ports", String(terms[0].pid)], { on: on ?? undefined, timeout: 15000 });
    if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || `exit ${r.code}`);
    return portsOf(terms, read(r.stdout));
  } catch (e) { return { error: String(e?.message ?? e) }; }
}
