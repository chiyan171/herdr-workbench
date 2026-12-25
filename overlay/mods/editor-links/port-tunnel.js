// Opens a port of this computer or of an SSH machine in the browser. A machine's port comes here through an SSH tunnel
// (tunnel.mjs) in an hc terminal of its own, made only when the person opens that port, and used again for the same port.
import { appHome, exec, hc, home, run, setShared, shared, terminals, window as app } from "herdr";
import { openBuiltinWebOrHtml } from "./link-router.js";
import { findNodeBin, isWinPlatform } from "./platform-runtime.js";

const LABEL = "herdr.tunnel", LOCAL = "herdr.tunnel.local", READY = "隧道已通";
const platform = () => app()?.platform ?? "macos";

/** { on, host, port }: a port of a machine. `host` is where it listens there, `localhost` for most. */
const idOf = (to) => `${to.on} ${to.host} ${to.port}`;
const labelOf = (to) => `${to.on}:${to.port}`;
/** The terminals' names are unique while they live, so two clicks at once can't make two tunnels. */
function nameOf(to) {
  let h = 0;
  for (const c of idOf(to)) h = (Math.imul(h, 31) + c.codePointAt(0)) >>> 0;
  return `tunnel-${to.port}-${h.toString(36)}`;
}
const wellFormed = (to) => Number.isInteger(to.port) && to.port > 0 && to.port < 65536 && /^(?:[A-Za-z0-9][\w.-]*|\[[0-9a-fA-F:.]+\])$/.test(to.host);

/** The open tunnels: [{ on, host, port, local, address }]. */
export function openTunnels() {
  return terminals().filter((t) => t.state === "live" && t.labels?.[LABEL]).map((t) => {
    const [on, host, port] = t.labels[LABEL].split(" ");
    return { on, host, port: Number(port), local: Number(t.labels[LOCAL]), address: t.address };
  });
}
export const tunnelTo = (to) => (to ? openTunnels().find((t) => idOf(t) === idOf(to)) ?? null : null);

/**
 * The ssh command that carries `127.0.0.1:<local>` to the port, by the machine as `hc machine ls` has it: an ssh target, or
 * (`via`) the person's own command. Null when that command is not ssh.
 * Its own connection: in a shared one the port would stay open after this ssh ends. With -v it says when it listens (tunnel.mjs).
 */
export function sshCommand({ target, via }, { host, port }, local, platform) {
  const options = ["-N", "-T", "-L", `127.0.0.1:${local}:${host}:${port}`, "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "ControlMaster=no", "-o", "ControlPath=none"];
  if (!via) {
    const [, where, sshPort] = /^([^:]*):(\d+)$/.exec(target) ?? [null, target, ""];
    return { command: "ssh", args: ["-v", ...options, ...(sshPort ? ["-p", sshPort] : []), "--", where] };
  }
  const own = /^\s*("[^"]*[\\/]ssh(?:\.exe)?"|(?:[^\s"']*[\\/])?ssh(?:\.exe)?)\s+(\S.*)$/is.exec(target);
  if (!own) return null;
  // hc hands the line to sh, and on Windows to the program as it stands. So does this.
  // -v at the end, as a -q of the person's would win over one before it.
  if (isWinPlatform(platform)) return { command: own[1].replaceAll('"', ""), args: [...options, own[2], "-v"], verbatim: true };
  return { command: "/bin/sh", args: ["-c", `exec ${own[1]} ${options.join(" ")} ${own[2]} -v`] };
}

async function ask(args) {
  const r = await hc(args);
  let answer = null;
  try { answer = JSON.parse(r.stdout || r.stderr); } catch {}
  if (r.code !== 0 || !answer || answer.error) throw new Error(answer?.error?.message || (r.stderr || r.stdout || "").trim() || "hc 没有回答");
  return answer;
}
const lastLines = (text) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-2).join(" ");

/** Why a tunnel's terminal ended, and the terminal gone. Empty when it was closed on purpose. */
export async function endOf(address) {
  const t = await ask(["get", address, "--json"]).catch(() => null);
  if (!t || t.state === "live") return "";
  const text = await hc(["read", address, "--lines", "20"]).then((r) => r.stdout, () => "");
  await hc(["rm", address]).catch(() => {});
  return t.exit_code === 1 ? lastLines(text) : "";
}

/** Makes the tunnel, or finds the one there is. Gives the port here. */
export async function openTunnel(to) {
  if (!wellFormed(to)) throw new Error("这个端口的地址看不懂。");
  const name = nameOf(to);
  let t = await ask(["get", name, "--json"]).catch(() => null);
  if (t?.state !== "live") {
    const machine = (await ask(["machine", "ls", "--json"])).machines?.find((m) => m.name === to.on);
    if (!machine) throw new Error(`没有「${to.on}」这台机器。`);
    if (!sshCommand(machine, to, 0, platform())) throw new Error(`「${to.on}」不是直接用 ssh 连接的，打不开它的端口。`);
    const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: platform() });
    if (!node) throw new Error("没有找到 Node.js，隧道需要它。");
    const script = `${appHome()}/mods/web-viewer/tunnel.mjs`;
    const plan = await exec(node, [script, "--plan", String(to.port)], { timeout: 5000 });
    let app = 0, local = 0;
    try { ({ app, local } = JSON.parse(plan.stdout)); } catch { throw new Error(`隧道启动失败：${plan.stderr.trim()}`); }
    const spec = { ...sshCommand(machine, to, local, platform()), local, to: labelOf(to), app };
    const started = await ask(["run", "--bg", "--json", "--no-parent", "--no-notify", "--name", name, "--label", `${LABEL}=${idOf(to)}`, "--label", `${LOCAL}=${local}`, "--", node, script, JSON.stringify(spec)]).catch((e) => e);
    t = await ask(["get", name, "--json"]).catch(() => { throw started; }); // the name was taken: another click has just started it
  }
  const { address } = t;
  let peeked = false;
  // A link handler has 30 s in all.
  for (const start = Date.now(); Date.now() - start < 22000;) {
    const now = await ask(["get", address, "--json"]);
    if (now.state !== "live") throw new Error((await endOf(address)) || "隧道已关闭。");
    if ((await hc(["read", address, "--lines", "50"])).stdout.includes(READY)) return Number(now.labels[LOCAL]);
    // It takes long when ssh asks something: show it, so the person can answer.
    if (!peeked && Date.now() - start > 4000) { peeked = true; run("terminal.peek", { terminal: address }); }
    await hc(["wait", address, "--output", READY, "--timeout", "2"]);
  }
  throw new Error("还没有连上。看看隧道的终端：ssh 要密码的话在那里输入，然后再打开一次。");
}

/** Opens a page of a port. `on` is null for this computer. Throws with a reason for the person. */
export async function openPort({ on = null, host = "localhost", port, scheme = "http", path = "/", space = null }) {
  const to = on ? { on, host, port } : null;
  const where = to ? `127.0.0.1:${await openTunnel(to)}` : `${host}:${port}`;
  const target = `${scheme}://${where}${path}`;
  const done = await openBuiltinWebOrHtml({
    kind: "web", target, space, exec, run, setShared, shared, appHome: appHome(), platform: platform(),
    name: `🌐 ${to ? labelOf(to) : where}`, key: `${space?.id ?? ""}\nweb-browser\n${target}`, props: to ? { tunnel: to } : {},
  });
  if (done === "failed") throw new Error(`浏览器没有打开：${target}`);
}
