// A prompt never reaches the shell an agent leaves behind, even while Herdr's core still calls that agent idle.
// Real shells and programs on a real terminal. Only `hc` is a stand-in, which says what the core says: something old.
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEND = fileURLToPath(new URL("../overlay/mods/agent-orchestrator/agent-send.mjs", import.meta.url));
const NO_TTY = (() => { try { execFileSync("sh", ["-c", "command -v script && command -v ps"]); return process.platform === "win32" && "no terminal"; } catch { return "needs script and ps"; } })();
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-send-")));
const at = (name) => path.join(dir, name);
const read = (name) => { try { return fs.readFileSync(at(name), "utf8").trim(); } catch { return ""; } };
async function until(what, fn) {
  for (const end = Date.now() + 10000; ;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

fs.symlinkSync(process.execPath, at("claude"));
// `exec --on m1` runs here, as it would there. While the file `hold` is there, `send` waits for the person's typing.
fs.writeFileSync(at("hc"), `#!${process.execPath}
const fs = require("node:fs"), { spawnSync } = require("node:child_process"), [verb, ...args] = process.argv.slice(2);
const at = (name) => ${JSON.stringify(`${dir}/`)} + name, core = () => JSON.parse(fs.readFileSync(at("core"), "utf8"));
fs.appendFileSync(at("asked"), [verb, ...args.slice(0, 2)].join(" ") + "\\n");
if (verb === "get") { console.log(JSON.stringify(core())); if (fs.existsSync(at("next"))) fs.renameSync(at("next"), at("core")); }
if (verb === "exec") process.exit(spawnSync(args[3], args.slice(4), { stdio: "inherit" }).status ?? 1);
if (verb === "send") (async () => {
  const only = args.indexOf("--if"), text = args[args.indexOf("--") + 2];
  do { fs.writeFileSync(at("sending"), ""); await new Promise((r) => setTimeout(r, 20)); } while (fs.existsSync(at("hold")));
  if (only >= 0 && core().status?.state !== args[only + 1]) { console.error('{"error":{"kind":"status_mismatch"}}'); process.exit(10); }
  fs.appendFileSync(at("typed"), text);
  console.log('{"started":true}');
})();
`, { mode: 0o755 });

let tty, root;
const line = (text) => tty.stdin.write(`${text}\n`);
const front = () => execFileSync("ps", ["-o", "tpgid=", "-p", root], { encoding: "utf8" }).trim();
/** Starts an agent with the command line `how` and waits until it has the terminal; returns its process group. */
async function agent(how) {
  const was = front();
  line(how);
  return until(`${how} runs`, () => front() !== was && front());
}
const AGENT = `"${at("claude")}" -e 'setInterval(() => {}, 1000)'`;
const core = (status, name, pid, more) => fs.writeFileSync(at("core"), JSON.stringify({ state: "live", pid: Number(root), status: status && { state: status }, foreground: { name, pid: Number(pid), argv: [name] }, ...more }));
const send = (text, { states = "idle,done,working", to = "t1", ms = 5000 } = {}) => new Promise((resolve) => {
  execFile(process.execPath, [SEND, at("hc"), String(ms), states, to, text], (e, stdout, stderr) => resolve({ ok: !e, why: /"kind":"(\w+)"/.exec(stderr)?.[1] ?? "", typed: read("typed") }));
});
const NOTHING = { ok: false, why: "status_mismatch", typed: "" };

before(async () => {
  if (NO_TTY) return;
  const shell = `echo $$ > '${at("root")}'; PS1= ENV= exec sh -i`;
  // Through cat, because script on macOS takes no socket, which is what Node gives it.
  tty = spawn("sh", ["-c", process.platform === "darwin" ? 'cat | script -q /dev/null sh -c "$1"' : 'cat | script -qec "$1" /dev/null', "sh", shell], { stdio: ["pipe", "ignore", "ignore"] });
  root = await until("the terminal", () => read("root"));
  await until("its shell", () => front() === root);
});
after(() => { tty?.stdin.end("exit\n"); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { for (const f of ["typed", "hold", "sending", "next", "asked"]) fs.rmSync(at(f), { force: true }); });
const quit = async (pid) => { process.kill(-Number(pid)); await until("it is gone", () => front() !== pid); };

test("an agent gets the text, also one started by a shell command, one that is done, and one on another machine", { skip: NO_TTY }, async () => {
  for (const how of [AGENT, `sh -c '${AGENT.replaceAll("'", `'"'"'`)}; true'`]) {
    const pid = await agent(how);
    core("idle", how === AGENT ? "claude" : "sh", pid);
    assert.deepEqual(await send("-n one "), { ok: true, why: "", typed: "-n one" }, how);
    core("done", "claude", pid);
    assert.equal((await send("two ")).typed, "-n one two", "the core knows no way to ask for done");
    assert.equal((await send("three", { to: "m1/t1" })).typed, "-n one two three");
    assert.match(read("asked"), /exec --on m1/, "the other machine is asked who has the terminal");
    core(null, "claude", pid);
    assert.equal((await send("four")).ok, false, "a silent one only where that is allowed");
    assert.equal((await send(" four", { states: "none" })).ok, true);
    await quit(pid);
    fs.rmSync(at("typed"));
  }
});

test("the agent has gone, and the core does not know yet", { skip: NO_TTY }, async () => {
  const pid = await agent(AGENT);
  core("idle", "claude", pid);
  await quit(pid);
  assert.deepEqual(await send("touch pwned"), NOTHING);
  assert.deepEqual(await send("touch pwned", { to: "m1/t1" }), NOTHING, "on another machine");
});

test("the agent was started from a shell in the shell: the core calls it idle for good", { skip: NO_TTY }, async () => {
  const inner = await agent("sh -i");
  core("idle", "sh", inner);
  assert.deepEqual(await send("touch pwned"), NOTHING);
  core("idle", "claude", inner);
  assert.deepEqual(await send("touch pwned"), NOTHING, "nor when it still names the agent");
  core("idle", "pwsh.exe", 0);
  assert.deepEqual(await send("touch pwned"), NOTHING, "where the system can't be asked, the name decides");
  line("exit");
  await until("back", () => front() === root);
});

test("the agent quits while hc holds the text back", { skip: NO_TTY }, async () => {
  const pid = await agent(AGENT);
  core("idle", "claude", pid);
  fs.writeFileSync(at("hold"), "");
  const sent = send("touch pwned");
  await until("it waits", () => fs.existsSync(at("sending")));
  await new Promise((r) => setTimeout(r, 300));
  await quit(pid);
  assert.deepEqual(await sent, { ok: false, why: "agent_left", typed: "" });
  fs.rmSync(at("hold"));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(read("typed"), "", "nor later");
});

test("a turn that ends just then does not matter; a question does; and it does not wait for ever", { skip: NO_TTY }, async () => {
  const pid = await agent(AGENT), info = (state) => { core(state, "claude", pid); return fs.readFileSync(at("core")); };
  const idle = info("idle"), blocked = info("blocked");
  assert.deepEqual(await send("yes"), NOTHING);
  info("working"); fs.writeFileSync(at("next"), blocked);
  assert.deepEqual(await send("yes"), NOTHING);
  info("working"); fs.writeFileSync(at("next"), idle);
  assert.deepEqual(await send("go on"), { ok: true, why: "", typed: "go on" });
  fs.writeFileSync(at("hold"), "");
  assert.deepEqual(await send("x", { ms: 700 }), { ok: false, why: "timeout", typed: "go on" });
  await quit(pid);
});
