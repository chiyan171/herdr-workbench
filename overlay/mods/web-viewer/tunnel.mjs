// Holds one SSH tunnel: a port of this computer to a port of an SSH machine. port-tunnel.js starts it in an hc terminal,
// so the person can see it, and ssh can ask there for a password. It ends with Herdr and after a sleep, not only with ssh.
//   tunnel.mjs --plan <port>   {"app": the program that asks, "local": the port to use here}
//   tunnel.mjs <json>          { command, args, verbatim, local, to, app }
import { spawn } from "node:child_process";
import net from "node:net";

export const READY = "隧道已通";
const TICK = 2000, SLEPT = 20000;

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
  const ssh = spawn(command, args, { stdio: "inherit", windowsVerbatimArguments: Boolean(verbatim) });
  let wanted = false, why = "", open = false, last = Date.now();
  const end = (reason, onPurpose) => { why ||= reason; wanted ||= onPurpose; ssh.kill(); };
  const finish = (reason) => { console.log(`\n${why || reason}`); process.exit(wanted ? 0 : 1); };
  ssh.once("error", (e) => finish(e.code === "ENOENT" ? "这台电脑上没有 ssh。" : `ssh 启动失败：${e.message}`));
  ssh.once("exit", () => finish(open ? "隧道断了。" : "隧道没有连上。"));
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => end("隧道已关闭。", true));
  setInterval(() => {
    const now = Date.now(), slept = now - last > SLEPT;
    last = now;
    if (slept) return end("电脑睡眠过，隧道已断开。", false);
    try { process.kill(app, 0); } catch (e) { if (e.code === "ESRCH") end("Herdr 已退出，隧道已关闭。", true); }
  }, TICK);
  (async () => {
    while (!(open = await answers(local, "127.0.0.1"))) await new Promise((r) => setTimeout(r, 100));
    console.log(READY);
  })();
}

if (process.argv[2] === "--plan") console.log(JSON.stringify({ app: process.ppid, local: await freePort(Number(process.argv[3])) }));
else try { hold(JSON.parse(process.argv[2])); } catch (e) { console.error(e.message); process.exitCode = 1; }
