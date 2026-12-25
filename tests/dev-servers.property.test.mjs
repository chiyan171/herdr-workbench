// The dev servers of a space: which ports its terminals listen on, and an SSH machine's port in the browser through a tunnel.
// The commands, the processes and the ports are real. Herdr is faked, `hc` runs the terminals as child processes, and an
// `ssh` of our own carries the bytes.
import { mulberry32 } from "./fuzz-rng.mjs";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, beforeEach } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const REPO = path.resolve(import.meta.dirname, "..");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dev-servers-")));
const unix = process.platform !== "win32" ? false : "needs a Unix shell";
const kids = new Set();
const start = (cmd, args, options = {}) => { const c = spawn(cmd, args, { stdio: "ignore", ...options }); kids.add(c); c.once("exit", () => kids.delete(c)); return c; };
after(() => { for (const c of kids) c.kill("SIGKILL"); for (const pid of W.strays) try { process.kill(pid, "SIGKILL"); } catch {} fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); });
async function until(what, ok, ms = 10000) {
  for (const end = Date.now() + ms; ;) {
    const v = await ok();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await sleep(25);
  }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// ---- Herdr, faked
const W = globalThis.__devServers = { shared: new Map(), notes: [], ran: [], platform: "macos", machines: [], spaces: [], panes: [], props: {}, live: new Map(), strays: new Set(), app: path.join(tmp, "app") };
const run1 = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { encoding: "utf8" }, (e, stdout, stderr) => resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, stdout, stderr })));
W.exec = (cmd, args, options) => { W.ran.push([cmd, args, options]); return W.run1 ? W.run1(cmd, args, options) : run1(cmd, args); };
const json = (v, code = 0) => ({ code, stdout: JSON.stringify(v), stderr: "" });
let last = 0;
W.hc = async (args) => {
  const [verb, name] = args, find = (n) => W.live.get(n) ?? [...W.live.values()].findLast((t) => t.name === n);
  if (verb === "machine") return json({ machines: W.machines });
  if (verb === "run") {
    const cut = args.indexOf("--"), [cmd, ...rest] = args.slice(cut + 1), options = args.slice(0, cut);
    const t = { address: `t${++last}`, name: options[options.indexOf("--name") + 1], state: "live", exit_code: null, text: "", labels: Object.fromEntries(options.flatMap((o, i) => (o === "--label" ? [options[i + 1].split(/=(.*)/s).slice(0, 2)] : []))) };
    if ([...W.live.values()].some((o) => o.name === t.name && o.state === "live")) return json({ error: { kind: "name_taken", message: "that name is taken" } }, 1);
    t.child = start(cmd, rest, { stdio: ["ignore", "pipe", "pipe"], detached: true });
    for (const s of [t.child.stdout, t.child.stderr]) s.on("data", (d) => { t.text += d; });
    t.child.once("exit", (code) => { t.state = "finished"; t.exit_code = code; });
    W.live.set(t.address, t);
    return json({ address: t.address });
  }
  const t = find(name);
  if (!t) return json({ error: { kind: "not_found", message: "no such terminal" } }, 1);
  if (verb === "get") return json({ address: t.address, state: t.state, exit_code: t.exit_code, labels: t.labels });
  if (verb === "read") return { code: 0, stdout: t.text, stderr: "" };
  if (verb === "rm") { W.live.delete(t.address); return json({}); }
  if (verb === "wait") { const now = t.text.length; for (let i = 0; i < 80 && t.state === "live" && !t.text.slice(now).includes(args[3]); i++) await sleep(25); return json({}); }
  throw new Error(`hc ${args}`);
};
// As the app does: the terminal's process group is told that it is hung up on.
W.runCommand = (name, args) => { W.ran.push([name, args]); if (name === "terminal.kill") process.kill(-W.live.get(args.terminal).child.pid, "SIGHUP"); };
W.terminals = () => [...W.live.values()].filter((t) => t.state === "live");
const seen = () => W.ran.map(([name]) => name);

const el = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : (...a) => { if (k === "when" && a[0]) a[1](el); if (k === "child" && typeof a[0] === "string") W.words.push(a[0]); if (k === "on_key_down") W.key = a[0]; return el; }), apply: () => el });
W.el = el;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(`const W = globalThis.__devServers, el = W.el, no = () => null; ${code}`)}`, shortCircuit: true });
const kit = `export class View {} export { el as div, el as svg, el as image, el as v_flex, el as h_flex, el as Input, el as ScrollHandle, el as Scrollbar };
  export const InputState = { new: () => ({ on() {}, value: () => "", set_value(v) { W.address = v; }, release() {} }) };`;
const herdr = `export const appHome = () => W.app, home = () => W.app, exec = (...a) => W.exec(...a), hc = (a) => W.hc(a), run = (...a) => W.runCommand(...a), terminals = () => W.terminals(), spaces = () => W.spaces, panes = () => W.panes;
  export const shared = (k) => W.shared.get(k), setShared = (k, v) => { W.shared.set(k, v); }, notify = (n) => { W.notes.push(n); }, window = () => ({ platform: W.platform, visible: true }), props = () => W.props;
  export const checking = () => false, focused = no, layout = no, layoutOptions = no, settings = no, keys = () => [], openOverlay = (o) => { W.props = o.props; }, closeOverlay = no, theme = () => ({}), nextCommand = () => new Promise(() => {}), machines = () => [], agents = machines, knownAgents = machines, readTextFile = async () => null, writeTextFile = readTextFile;`;
registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : next(spec, ctx)) });
globalThis.localStorage ??= { getItem: () => null, setItem() {} };

fs.mkdirSync(path.join(W.app, "mods/web-viewer"), { recursive: true });
fs.copyFileSync(path.join(REPO, "overlay/mods/web-viewer/tunnel.mjs"), path.join(W.app, "mods/web-viewer/tunnel.mjs"));
const { UNIX, WINDOWS, listPorts, portsOf, read } = await import("../overlay/mods/spaces-sidebar/ports.js");
const { openPort, openTunnel, openTunnels, sshCommand } = await import("../overlay/mods/web-viewer/port-tunnel.js");
const { handleLink, loopbackPort } = await import("../overlay/mods/editor-links/link.js");
const { default: Menu, openMenu } = await import("../overlay/mods/spaces-sidebar/menu.js");
const { default: WebViewer } = await import("../overlay/mods/web-viewer/main.js");
beforeEach(() => { W.ran = []; W.notes = []; W.shared.clear(); W.run1 = null; W.platform = "macos"; W.words = []; });

// ---- Which ports

const LISTEN = (host, port = 0) => `const s = require("http").createServer((q, r) => r.end("hello")).listen(${port}, ${JSON.stringify(host)}, () => require("fs").writeFileSync(process.argv[1], process.pid + " " + s.address().port))`;
const said = (file) => until(file, () => { try { return fs.readFileSync(file, "utf8").split(" ").map(Number); } catch { return null; } });

const VERSION = Number(/DAEMON_VERSION = (\d+)/.exec(fs.readFileSync(new URL("../overlay/mods/web-viewer/native/herdr-webview.swift", import.meta.url), "utf8"))[1]);

test("the ports of a space are those of its terminals, a server an agent left behind among them", { skip: unix, timeout: 60000 }, async () => {
  const at = (n) => path.join(tmp, n), sockets = at("core"), marks = (dir) => ({ ...process.env, HC_TERMINAL_ID: "t7", HC_TERMINAL_SOCKET: `${dir}/v.sock` });
  // The core, a terminal in it, and a server in a program of that terminal.
  const core = `const { spawn } = require("child_process"); const sh = spawn("/bin/sh", ["-c", 'sleep 60 & "$0" -e "$1" "$2"; true', process.execPath, ${JSON.stringify(LISTEN("127.0.0.1"))}, ${JSON.stringify(at("child"))}], { stdio: "ignore" }); require("fs").writeFileSync(${JSON.stringify(at("shell"))}, sh.pid + " 0")`;
  start(process.execPath, ["-e", core, "hold", "--socket", `${sockets}/v.holder.1.sock`]);
  const leave = (file, env, host) => spawnSync("/bin/sh", ["-c", '"$0" -e "$1" "$2" >/dev/null 2>&1 &', process.execPath, LISTEN(host), at(file)], { env });
  leave("left", marks(sockets), "0.0.0.0");
  leave("other-core", marks(at("elsewhere")), "127.0.0.1");
  leave("nobody", process.env, "127.0.0.1");
  const [[shell], [, child], ...left] = await Promise.all(["shell", "child", "left", "other-core", "nobody"].map((f) => said(at(f))));
  for (const [pid] of left) W.strays.add(pid);
  W.strays.add((await said(at("child")))[0]);
  W.live = new Map([["t7", { address: "t7", pid: shell, state: "live", labels: { "herdr.space": "s1" } }], ["t8", { address: "t8", pid: process.pid, state: "live", labels: { "herdr.space": "s2" } }]]);
  const found = await listPorts("s1", null);
  assert.deepEqual(found, [{ port: child, host: "localhost", program: "node" }, { port: left[0][1], host: "localhost", program: "node" }].sort((a, b) => a.port - b.port));
  assert.deepEqual(await listPorts("s3", null), [], "a space with no terminal is not asked about");
  W.run1 = async () => { throw new Error("box is unreachable"); };
  assert.deepEqual(await listPorts("s1", null), { error: "box is unreachable" });
  W.live.clear();
});

test("Linux: with ss, and with /proc where ss is missing", { skip: unix }, () => {
  const bin = path.join(tmp, "linux"), proc = path.join(tmp, "proc");
  const put = (file, text, mode = 0o755) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
  put(path.join(bin, "uname"), "#!/bin/sh\necho Linux\n");
  put(path.join(bin, "ps"), `#!/bin/sh
case "$*" in
  "-eo pid=,ppid=,comm=") printf '    1     0 systemd\\n   40     1 herdr-core\\n   50    40 bash\\n   60    50 npm run dev\\n   70    60 node\\n   80     1 python3\\n   90     1 sshd\\n' ;;
  *ppid=*) echo "     40" ;;
  *command=*) echo "/opt/herdr-core hold --socket /run/user/1/herdr-core/default/default.holder.ab.sock" ;;
esac\n`);
  put(path.join(proc, "70/environ"), "PATH=/bin\0HC_TERMINAL_ID=t3\0HC_TERMINAL_SOCKET=/run/user/1/herdr-core/default/default.sock\0", 0o644);
  put(path.join(proc, "80/environ"), "A=1\nHC_TERMINAL_ID=t9\0HC_TERMINAL_ID=t3\0HC_TERMINAL_SOCKET=/run/user/1/herdr-core/default/default.sock\0", 0o644);
  put(path.join(proc, "90/environ"), "PATH=/bin\0", 0o644);
  const ask = () => {
    const r = spawnSync("/bin/sh", ["-c", UNIX.replaceAll("/proc", proc), "ports", "50"], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } });
    return portsOf([{ address: "box/t3", pid: 50 }], read(r.stdout));
  };
  const ports = [{ port: 5173, host: "localhost", program: "node" }, { port: 8000, host: "192.0.2.5", program: "python3" }];
  // No ss: what /proc says. The files of a process are links to its sockets.
  put(path.join(proc, "net/tcp"), `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 050200C0:1F40 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 812 1 0000000000000000 100 0 0 10 0
   1: 0100007F:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 822 1 0000000000000000 100 0 0 10 0
   2: 0100007F:C000 0100007F:1435 01 00000000:00000000 00:00000000 00000000  1000        0 832 1 0000000000000000 100 0 0 10 0\n`, 0o644);
  put(path.join(proc, "net/tcp6"), "  sl  local_address\n   0: 00000000000000000000000001000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 811 1 0 100 0 0 10 0\n", 0o644);
  for (const [pid, inode] of [[70, 811], [70, 832], [80, 812], [90, 822]]) { fs.mkdirSync(path.join(proc, `${pid}/fd`), { recursive: true }); fs.symlinkSync(`socket:[${inode}]`, path.join(proc, `${pid}/fd/${inode}`)); }
  assert.deepEqual(ask(), ports, "from /proc");
  put(path.join(bin, "ss"), `#!/bin/sh\ncat <<'S'
State  Recv-Q Send-Q Local Address:Port Peer Address:PortProcess
LISTEN 0      511            [::1]:5173         [::]:*    users:(("node",pid=70,fd=21))
LISTEN 0      5        192.0.2.5:8000      0.0.0.0:*    users:(("python3",pid=80,fd=3))
LISTEN 0      128          0.0.0.0:22        0.0.0.0:*    users:(("sshd",pid=90,fd=3))
LISTEN 0      128          0.0.0.0:111       0.0.0.0:*
S\n`);
  assert.deepEqual(ask(), ports, "from ss");
});

const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;
test("Windows: the processes and their ports from PowerShell", { skip: !pwsh && "no PowerShell here" }, () => {
  // The two cmdlets are Windows' own, so they are stood in for. The rest of the script runs as it is.
  const fakes = `function Get-CimInstance { [pscustomobject]@{ProcessId=4;ParentProcessId=0;Name='System'}; [pscustomobject]@{ProcessId=500;ParentProcessId=4;Name='pwsh.exe'}; [pscustomobject]@{ProcessId=600;ParentProcessId=500;Name='my dev.exe'} }
function Get-NetTCPConnection { [pscustomobject]@{OwningProcess=600;LocalPort=5173;LocalAddress='::1'}; [pscustomobject]@{OwningProcess=600;LocalPort=5173;LocalAddress='127.0.0.1'}; [pscustomobject]@{OwningProcess=4;LocalPort=445;LocalAddress='::'} }\n`;
  const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", fakes + WINDOWS], { encoding: "utf8" });
  assert.deepEqual(portsOf([{ address: "t1", pid: 500 }], read(r.stdout.replace(/\n/g, "\r\n"))), [{ port: 5173, host: "localhost", program: "my dev" }]);
});

test("Windows asks PowerShell, a machine is asked over its connection, and an agent's own port is left out", async () => {
  W.live = new Map([["t1", { address: "t1", pid: 5, state: "live", labels: { "herdr.space": "s1" }, program: { agent: true }, foreground: { pid: 6 } }], ["box/t1", { address: "box/t1", pid: 5, state: "live", labels: { "herdr.space": "s1" } }],
    ["box/t2", { address: "box/t2", pid: 9, state: "live", parent: "box/t1", labels: {} }]]);
  W.run1 = async () => ({ code: 0, stderr: "", stdout: "5 1 zsh\n6 5 claude\n7 6 node\n9 1 zsh\np6\nn127.0.0.1:50001\np7\nn*:3000\np9\nn127.0.0.1:4000\n" });
  W.platform = "windows";
  assert.deepEqual((await listPorts("s1", null)).map((p) => p.port), [3000]);
  assert.equal(W.ran[0][0], "powershell.exe");
  assert.deepEqual((await listPorts("box/s1", "box")).map((p) => p.port), [3000, 4000, 50001], "with the terminals its programs started");
  assert.deepEqual([W.ran[1][0], W.ran[1][2].on], ["sh", "box"]);
  W.live.clear();
});

test("the space's menu ends with its servers and the tunnels to its machine, and asks only when it opens", async () => {
  W.spaces = [{ id: "box/s1", active: true, machine: "box", tabs: [] }];
  W.live = new Map([["box/t1", { address: "box/t1", pid: 5, state: "live", labels: { "herdr.space": "s1" } }], ["t3", { address: "t3", state: "live", labels: { "herdr.tunnel": "box localhost 3000", "herdr.tunnel.local": "3000" } }]]);
  const answers = [{ code: 0, stderr: "", stdout: "5 1 zsh\n7 5 node\np7\nn*:3000\n" }, { code: 0, stderr: "", stdout: "" }, { code: 1, stderr: "sh: not found", stdout: "" }];
  W.run1 = async () => answers.shift();
  const show = async (kind) => {
    let work = [];
    const cx = { notify() {}, focus_handle: () => el, spawn: (fn) => { work.push(fn(cx)); } }, menu = new Menu();
    openMenu(kind, { id: "box/s1", on: "box", local: false, nested: true, git: null, kids: [], stacks: [] }, {});
    menu.init(cx);
    const words = () => { W.words = []; menu.render(cx); return W.words.slice(W.words.findIndex((w) => w.startsWith("Dev servers"))); };
    const first = words();
    await Promise.all(work);
    return [first, words(), (key) => { W.key({ key }, { ...cx, stop_propagation() {} }); words(); }];
  };
  const tunnel = ["Show tunnel :3000", "", "Close tunnel :3000", ""];
  const [first, found, press] = await show("ports");
  assert.deepEqual([first, found], [["Dev servers…", ...tunnel], ["Dev servers", "Open localhost:3000", "node", ...tunnel]]);
  press("enter");
  const { at, ...request } = W.shared.get("spaces-sidebar.stack");
  assert.deepEqual(request, { op: "port", space: "box/s1", on: "box", host: "localhost", port: 3000 });
  assert.deepEqual((await show("space"))[1], ["Dev servers: none listening", ...tunnel]);
  assert.deepEqual((await show("space"))[1], ["Dev servers: sh: not found", ...tunnel]);
  assert.equal(W.ran.length, 3);
  W.live.clear();
});

// ---- The tunnel

test("the tunnel uses the person's own way to the machine", () => {
  const to = { on: "box", host: "localhost", port: 5173 }, line = (m, platform = "macos") => { const c = sshCommand(m, to, 4000, platform); return c && [c.command, ...c.args]; };
  const options = ["-v", "-N", "-T", "-L", "127.0.0.1:4000:localhost:5173"];
  assert.deepEqual(line({ target: "vps" }).slice(0, 6), ["ssh", ...options]);
  assert.deepEqual(line({ target: "vps" }).slice(-2), ["--", "vps"]);
  assert.deepEqual(line({ target: "can@192.0.2.7:2222" }).slice(-4), ["-p", "2222", "--", "can@192.0.2.7"]);
  const [sh, c, text] = line({ via: true, target: "/usr/bin/ssh -p 2222 -i 'my key' user@ip" });
  assert.deepEqual([sh, c], ["/bin/sh", "-c"]);
  assert.match(text, /^exec \/usr\/bin\/ssh -N -T -L 127\.0\.0\.1:4000:localhost:5173 .* -p 2222 -i 'my key' user@ip -v$/);
  assert.deepEqual([line({ via: true, target: '"C:\\Program Files\\OpenSSH\\ssh.exe" -p 22 "a b"@ip' }, "windows")[0], line({ via: true, target: "ssh.exe user@ip" }, "windows").slice(-2)], ["C:\\Program Files\\OpenSSH\\ssh.exe", ["user@ip", "-v"]]);
  for (const target of ["fly ssh console -a app --pty=false -C", "wsl.exe -d Ubuntu -e sh -c", "docker exec -i box sh -c", "myssh box", "ssh"]) assert.equal(line({ via: true, target }), null, target);
});

// An ssh that listens and carries, and does what the last argument before -v says. With -v it talks as the real one does (OpenSSH 10): the first of
// the two lines comes before it has the port, the second after.
const ssh = path.join(tmp, "bin/ssh");
fs.mkdirSync(path.dirname(ssh));
fs.writeFileSync(ssh, `#!${process.execPath}
const net = require("net"), a = process.argv.slice(2), [, here, host, there] = a[a.indexOf("-L") + 1].split(":");
const how = a.findLast((x) => x !== "-v"), say = (s) => { if (a.includes("-v") && how !== "mute") console.error(s); };
say("OpenSSH_10.0p2, LibreSSL 3.3.6\\r\\ndebug1: Reading configuration data /etc/ssh/ssh_config\\r");
if (how === "refused") { console.error("ssh: connect to host box port 22: Connection refused"); process.exit(255); }
const go = () => { say("debug1: Local forwarding listening on 127.0.0.1 port " + here + ".\\r"); net.createServer((c) => { const s = net.connect(Number(there), host); c.pipe(s).pipe(c); c.on("error", () => {}); s.on("error", () => c.destroy()); }).listen(Number(here), "127.0.0.1", () => say("debug1: Entering interactive session.\\r")).on("error", (e) => { console.error("bind [127.0.0.1]:" + here + ": Address already in use"); process.exit(255); }); };
if (how === "slow") { console.log("Password:"); setTimeout(go, 5000); } else go();
`, { mode: 0o755 });
const machine = (name, how = "ok") => ({ name, via: true, target: `${ssh} -F /none ${how}` });
const tunnelTerminals = () => [...W.live.values()].filter((t) => t.state === "live");
let site, port;
const serve = async () => { site ??= http.createServer((q, r) => r.end(`page ${q.url}`)).listen(0, "localhost"); if (!site.listening) await new Promise((r) => site.once("listening", r)); port = site.address().port; };
after(() => { site?.close(); site?.closeAllConnections(); });

test("a port of a machine opens here once, is used again, and leaves no process behind", { skip: unix, timeout: 60000 }, async () => {
  await serve();
  W.machines = [machine("box")];
  const to = { on: "box", host: "localhost", port };
  const [a, b] = await Promise.all([openTunnel(to), openTunnel(to)]);
  assert.equal(a, b);
  assert.notEqual(a, port, "the number is taken on this computer");
  assert.equal(await openTunnel(to), a);
  assert.deepEqual(openTunnels().map((t) => [t.on, t.port, t.local]), [["box", port, a]]);
  assert.equal(await (await fetch(`http://127.0.0.1:${a}/x`)).text(), "page /x");
  const [t] = tunnelTerminals(), child = Number(spawnSync("pgrep", ["-P", String(t.child.pid)], { encoding: "utf8" }).stdout);
  assert.ok(alive(child));
  W.runCommand("terminal.kill", { terminal: t.address });
  await until("both to end", () => !alive(t.child.pid) && !alive(child));
  assert.equal(t.exit_code, 0, "closed on purpose, so nothing is said about it");
});

test("the same number is used here only when no program on this computer answers on it", { skip: unix }, async () => {
  const plan = async (want) => JSON.parse((await run1(process.execPath, [path.join(W.app, "mods/web-viewer/tunnel.mjs"), "--plan", String(want)])).stdout);
  for (const host of ["127.0.0.1", "0.0.0.0", "::1"]) {
    const s = net.createServer().listen(0, host);
    await new Promise((r) => s.once("listening", r));
    const taken = s.address().port;
    assert.notEqual((await plan(taken)).local, taken, host);
    await new Promise((r) => s.close(r));
    assert.deepEqual(await plan(taken), { app: process.pid, local: taken });
  }
  assert.notEqual((await plan(80)).local, 80, "a port only the system may take");
});

test("a tunnel ends with Herdr, says when it drops, and why it never came up", { skip: unix, timeout: 60000 }, async () => {
  await serve();
  const hold = (over) => {
    const spec = { command: ssh, args: ["-v", "-L", `127.0.0.1:${over.local}:localhost:${port}`, "ok"], to: "box:1", app: process.pid, ...over };
    const c = start(process.execPath, [path.join(W.app, "mods/web-viewer/tunnel.mjs"), JSON.stringify(spec)], { stdio: ["ignore", "pipe", "pipe"] });
    c.text = "";
    for (const s of [c.stdout, c.stderr]) s.on("data", (d) => { c.text += d; });
    c.done = new Promise((r) => c.once("close", (code) => r(code)));
    return c;
  };
  const free = async () => { const s = net.createServer().listen(0, "127.0.0.1"); await new Promise((r) => s.once("listening", r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; };
  const app = start(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const [quit, drop] = [hold({ app: app.pid, local: await free() }), hold({ local: await free() })];
  await until("both", () => quit.text.includes("隧道已通") && drop.text.includes("隧道已通"));
  app.kill();
  assert.equal(await quit.done, 0);
  assert.match(quit.text, /Herdr 已退出/);
  spawnSync("pkill", ["-KILL", "-P", String(drop.pid)]);
  assert.equal(await drop.done, 1);
  assert.match(drop.text, /隧道断了/);
  assert.doesNotMatch(drop.text, /debug1|OpenSSH_/, "what it says with -v is not for the person");
  // A program of this computer takes the port while ssh still connects.
  const wanted = await free(), late = hold({ local: wanted, args: ["-v", "-L", `127.0.0.1:${wanted}:localhost:${port}`, "slow"] });
  await until("the question", () => late.text.includes("Password:"));
  const taker = http.createServer((q, r) => r.end("not that machine")).listen(wanted, "127.0.0.1");
  assert.equal(await late.done, 1);
  taker.close(); taker.closeAllConnections();
  assert.doesNotMatch(late.text, /隧道已通/);
  assert.match(late.text, /already in use/);
  const quiet = await free(), mute = hold({ local: quiet, args: ["-v", "-L", `127.0.0.1:${quiet}:localhost:${port}`, "mute"] });
  await until("one that says nothing with -v", () => mute.text.includes("隧道已通"));
  mute.kill();
  assert.equal(await hold({ command: path.join(tmp, "no-ssh"), local: 1 }).done, 1);

  W.machines = [machine("box", "refused"), { name: "fly", via: true, target: "fly ssh console -C" }];
  await assert.rejects(openTunnel({ on: "box", host: "localhost", port }), /Connection refused/);
  assert.equal(tunnelTerminals().length, 0);
  await assert.rejects(openTunnel({ on: "fly", host: "localhost", port }), /不是直接用 ssh/);
  await assert.rejects(openTunnel({ on: "gone", host: "localhost", port }), /没有「gone」/);
  for (const bad of [{ host: "-oProxyCommand=x" }, { host: "a b" }, { host: "localhost:1" }, { port: 0 }, { port: 70000 }, { port: NaN }]) await assert.rejects(openTunnel({ on: "box", host: "localhost", port, ...bad }), /看不懂/, JSON.stringify(bad));
});

test("whatever ssh says while it connects, a program of this computer on that port never passes for the tunnel", { skip: unix, timeout: 60000 }, async () => {
  const taker = http.createServer((q, r) => r.end("not that machine")).listen(0, "127.0.0.1");
  await new Promise((r) => taker.once("listening", r));
  const says = ["OpenSSH_10.0p2, LibreSSL 3.3.6", "debug1: Reading configuration data", "debug1: Local forwarding listening on 127.0.0.1 port 1.", "Authenticated to box ([192.0.2.7]:22) using \"publickey\".", "debug2: channel 0: new", "Warning: Permanently added 'box' to the list of known hosts.", "banner: entering interactive session"], up = "debug1: Entering interactive session.";
  try {
    await Promise.all(Array.from({ length: 10 }, async (_, seed) => {
      const rnd = mulberry32(seed), lines = ["debug1: Connecting to box", ...Array.from({ length: Math.floor(rnd() * 6) }, () => says[Math.floor(rnd() * says.length)])], comes = seed % 2 === 1;
      if (comes) lines.splice(1 + Math.floor(rnd() * lines.length), 0, up);
      const spec = { command: "/bin/sh", args: ["-c", `for l in "$@"; do echo "$l" >&2; sleep 0.0${Math.floor(rnd() * 9)}; done; exec sleep 20`, "ssh", ...lines], to: "box:1", app: process.pid, local: taker.address().port };
      const c = start(process.execPath, [path.join(W.app, "mods/web-viewer/tunnel.mjs"), JSON.stringify(spec)], { stdio: ["ignore", "pipe", "ignore"] });
      let text = "";
      c.stdout.on("data", (d) => { text += d; });
      if (comes) await until(`seed ${seed}: the tunnel after ${JSON.stringify(lines)}`, () => text.includes("隧道已通"));
      else await new Promise((r) => setTimeout(r, 1500));
      assert.equal(text.split("隧道已通").length - 1, comes ? 1 : 0, `seed ${seed}: said to be up after ${JSON.stringify(lines)}`);
      c.kill();
    }));
  } finally { taker.close(); }
});

test("a machine that asks for a password shows its terminal, and the tunnel comes up after the answer", { skip: unix, timeout: 60000 }, async () => {
  await serve();
  W.machines = [machine("box", "slow")];
  const local = await openTunnel({ on: "box", host: "localhost", port });
  assert.deepEqual(W.ran.filter(([n]) => n === "terminal.peek").length, 1);
  assert.equal(await (await fetch(`http://127.0.0.1:${local}/`)).text(), "page /");
  W.runCommand("terminal.kill", { terminal: tunnelTerminals()[0].address });
  await until("the end", () => tunnelTerminals().length === 0);
});

test("a localhost link in a machine's terminal opens through a tunnel, any other goes on as before", { skip: unix, timeout: 60000 }, async () => {
  await serve();
  assert.deepEqual([loopbackPort("http://localhost:5173"), loopbackPort("https://127.0.0.1:8443/a?b#c"), loopbackPort("http://[::1]:3000/x"), loopbackPort("http://0.0.0.0/?q")],
    [{ scheme: "http", port: 5173, path: "/" }, { scheme: "https", port: 8443, path: "/a?b#c" }, { scheme: "http", port: 3000, path: "/x" }, { scheme: "http", port: 80, path: "/?q" }]);
  // One host has many names, and a password in the address is not for whatever listens here.
  for (const same of ["http://user:pw@localhost:3000/", "http://127.1:3000", "http://[::ffff:127.0.0.1]:3000", "http://0:3000/", "http://LOCALHOST.:3000", "http://app.localhost:3000"]) assert.deepEqual(loopbackPort(same), { scheme: "http", port: 3000, path: "/" }, same);
  for (const other of ["http://[::ffff:8.8.8.8]:3000/", "http://[::2]:3000/", "ftp://localhost/", "http://localhost:99999/", "localhost:3000", "http://localhost.evil.com:5173/", "http://localhost@evil.com/", "http://127.0.0.1.nip.io/", "http://192.0.2.2:5173/", "https://example.com/localhost:5173"]) assert.equal(loopbackPort(other), null, other);
  W.machines = [machine("box")];
  W.spaces = [{ id: "box/s1", active: true, machine: "box", tabs: [] }];
  W.shared.set("web.engine", "external");
  W.run1 = async (cmd, args) => (cmd === "open" || args?.[0] === "wv-probe" ? { code: 0, stdout: "", stderr: "" } : run1(cmd, args));
  const click = (url, on) => handleLink({ link: { kind: "url", url, raw: url }, source: { tab: "t", machine: on, cwd: "/" } });
  assert.equal(await click(`http://localhost:${port}/app?x=1`, "box"), "handled");
  const [t] = openTunnels();
  assert.deepEqual(W.ran.filter(([n]) => n === "open").map(([, a]) => a.at(-1)), [`http://127.0.0.1:${t.local}/app?x=1`]);
  assert.equal(await click("https://example.com/", "box"), "pass");
  assert.equal(openTunnels().length, 1);
  W.machines = [machine("box", "refused")];
  W.runCommand("terminal.kill", { terminal: t.address });
  await until("the end", () => openTunnels().length === 0);
  assert.equal(await click(`http://localhost:${port}/again`, "box"), "handled");
  assert.match(W.notes.at(-1).body, /Connection refused/);
});

test("a web tab asks a slow host once, and an address given meanwhile is opened", { timeout: 60000 }, async () => {
  const asked = [], host = http.createServer((q, r) => { let b = ""; q.on("data", (d) => { b += d; }).on("end", () => setTimeout(() => { asked.push([q.url, JSON.parse(b).url]); r.end('{"ok":true}'); }, 150)); }).listen(0, "127.0.0.1");
  await new Promise((r) => host.once("listening", r));
  W.shared.set("web.daemon", { v: VERSION, port: host.address().port, token: "t" });
  W.props = { url: "http://127.0.0.1:4100/one" };
  const { default: Tab } = await import("../overlay/mods/web-viewer/main.js?slow"); // one that has not found another host yet
  const v = new Tab(), cx = { notify() {}, sleep, focus_handle: () => el, timer: { every: () => ({ cancel() {} }) }, spawn(fn) { if (!String(fn).includes("nextCommand")) fn(cx).catch(() => {}); } };
  v.init(null, cx);
  const timer = setInterval(() => v.scheduleSync(cx), 20); // as the tab's own timer does
  try {
    await sleep(1200);
    assert.ok(asked.length <= 2, asked.join());
    v.lastAppearance = "dark"; v.scheduleSync(cx);
    v.targetUrl = "http://127.0.0.1:4100/two"; v.scheduleSync(cx, true);
    await sleep(800);
    assert.deepEqual(asked.at(-1), ["/open", "http://127.0.0.1:4100/two"]);
    assert.ok(asked.length <= 4, asked.join());
  } finally { clearInterval(timer); host.close(); host.closeAllConnections(); }
});

test("the browser tab shows a machine's page only while its tunnel is up, and the last tab to close ends it", { timeout: 60000 }, async () => {
  const asked = [], host = http.createServer((q, r) => { let b = ""; q.on("data", (d) => { b += d; }).on("end", () => { asked.push([q.url, b && JSON.parse(b)]); r.end('{"ok":true}'); }); }).listen(0, "127.0.0.1");
  await new Promise((r) => host.once("listening", r));
  const daemon = { v: VERSION, port: host.address().port, token: "t" };
  W.shared.set("web.daemon", daemon);
  let work = Promise.resolve();
  const cx = { notify() {}, sleep: (ms) => sleep(ms), focus_handle: () => el, timer: { every: () => ({ cancel() {} }) }, spawn(fn) { const p = fn(cx); work = Promise.all([work, p]).catch(() => {}); } };
  const tab = () => { W.props = { url: "http://127.0.0.1:4100/app", tunnel: { on: "box", host: "localhost", port: 5173 } }; const v = new WebViewer(); v.init(null, { ...cx, spawn: (fn) => { if (!String(fn).includes("nextCommand")) cx.spawn(fn); } }); return v; };
  const up = (local) => W.live.set("t50", { address: "t50", state: "live", labels: { "herdr.tunnel": "box localhost 5173", "herdr.tunnel.local": String(local) } });
  const kills = () => W.ran.filter(([n]) => n === "terminal.kill").length;
  W.runCommand = (name, args) => { W.ran.push([name, args]); };
  const one = tab();
  one.scheduleSync(cx); one.sendAction("back", cx);
  await work;
  assert.deepEqual(asked, [], "another program may answer at that address by now");
  one.render(cx);
  assert.ok(W.words.includes("到 box:5173 的隧道断开了，网页先隐藏。") && W.words.includes("重新连接"), W.words.join());
  up(4200);
  one.render(cx);
  await work;
  assert.deepEqual([asked.map(([p, b]) => [p, b.url]), W.address], [[["/open", "http://127.0.0.1:4200/app"]], "http://127.0.0.1:4200/app"]);
  const two = tab();
  two.render(cx);
  await work;
  W.live.clear();
  one.render(cx); one.scheduleSync(cx);
  await work;
  assert.equal(asked.at(-1)[1].visible, false, "and it is hidden again when the tunnel drops");
  up(4200);
  await one.close(cx);
  assert.equal(kills(), 0, "the other tab still needs it");
  await two.close(cx);
  assert.equal(kills(), 1);
  host.close(); host.closeAllConnections();
  W.live.clear();
});
