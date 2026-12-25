// Holds one SSH tunnel: a port of this computer to a port of an SSH machine. port-tunnel.js starts it in an hc terminal,
// so the person can see it, and ssh can ask there for a password. It ends with Herdr and after a sleep, not only with ssh.
//   tunnel.mjs --plan <port>   {"app": the program that asks, "local": the port to use here}
//   tunnel.mjs <json>          { command, args, verbatim, local, to, app }
import { spawn } from "node:child_process";
import net from "node:net";
import { createInterface } from "node:readline";

export const READY = "隧道已通";
const TICK = 2000, SLEPT = 20000;
// What ssh adds with -v. The rest of its errors is for the person; its questions go to the terminal itself.
const CHATTER = /^(?:debug\d: |OpenSSH_|Authenticated (?:to|with) |Transferred: |Bytes per second: )/;

const answers = (port, host) => new Promise((resolve) => {
  const s = net.connect({ port, host });
  const done = (yes) => { s.destroy(); resolve(yes); };
  s.once("connect", () => done(true)).once("error", () => done(false)).setTimeout(500, () => done(false));
});

// The same number as over there when no program here answers on it: links and redirects of the page then keep working.
// Asked by connecting: next to a server on all addresses, 127.0.0.1 can still be bound, and would take its visitors away.
async function freePort(want) {
  if (want >= 1024 && !(await answers(want, "127.0.0.1")) && !(await answers(want, "::1"))) return want;
  const s = net.createServer().listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => s.once("listening", resolve).once("error", reject));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

function hold({ command, args, verbatim, local, to, app }) {
  console.log(`127.0.0.1:${local} → ${to}\n关掉浏览器标签、退出 Herdr，或在这里按 Ctrl-C，隧道就断开。\n`);
  const ssh = spawn(command, args, { stdio: ["inherit", "inherit", "pipe"], windowsVerbatimArguments: Boolean(verbatim) });
  let wanted = false, why = "", open = false, talks = false, last = Date.now();
  const ready = () => { open = true; console.log(READY); };
  // Not by the port alone: a program of this computer may have taken it while ssh was connecting.
  createInterface({ input: ssh.stderr }).on("line", (line) => {
    if (!CHATTER.test(line)) return console.error(line);
    talks = true;
    if (line.startsWith("debug1: Entering interactive session")) ready(); // "Local forwarding listening on" comes before it has the port
  });
  const end = (reason, onPurpose) => { why ||= reason; wanted ||= onPurpose; ssh.kill(); };
  const finish = (reason) => { console.log(`\n${why || reason}`); process.exit(wanted ? 0 : 1); };
  ssh.once("error", (e) => finish(e.code === "ENOENT" ? "这台电脑上没有 ssh。" : `ssh 启动失败：${e.message}`));
  const gone = () => finish(open ? "隧道断了。" : "隧道没有连上。");
  ssh.once("close", gone).once("exit", () => setTimeout(gone, 1000)); // "close" has all it said, but a helper it left can hold that back
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => end("隧道已关闭。", true));
  setInterval(() => {
    const now = Date.now(), slept = now - last > SLEPT;
    last = now;
    if (slept) return end("电脑睡眠过，隧道已断开。", false);
    try { process.kill(app, 0); } catch (e) { if (e.code === "ESRCH") end("Herdr 已退出，隧道已关闭。", true); }
  }, TICK);
  // An "ssh" that says nothing with -v, as a wrapper may: the port has to do.
  const look = setInterval(async () => {
    if (talks) return clearInterval(look);
    if (!(await answers(local, "127.0.0.1")) || talks || open) return;
    clearInterval(look);
    ready();
  }, 3000);
}

if (process.argv[2] === "--plan") console.log(JSON.stringify({ app: process.ppid, local: await freePort(Number(process.argv[3])) }));
else try { hold(JSON.parse(process.argv[2])); } catch (e) { console.error(e.message); process.exitCode = 1; }
