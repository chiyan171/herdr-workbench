// A prompt never reaches the shell an agent leaves behind, even while Herdr's core still calls that agent idle.
// Real shells and programs on a real terminal. Only `hc` is a stand-in, which says what the core says: something old.
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

// It is where the app has it, next to the app's own files.
const SEND = at("mods/agent-orchestrator/agent-send.mjs");
fs.mkdirSync(path.dirname(SEND), { recursive: true });
fs.symlinkSync(fileURLToPath(new URL("../overlay/mods/agent-orchestrator/agent-send.mjs", import.meta.url)), SEND);
fs.symlinkSync(process.execPath, at("claude"));
// `exec --on m1` runs here, as it would there, and `win` has no sh. While the file `hold` is there, `send` waits for the person's typing.
fs.writeFileSync(at("hc"), `#!${process.execPath}
const fs = require("node:fs"), { spawnSync } = require("node:child_process"), [verb, ...args] = process.argv.slice(2);
const at = (name) => ${JSON.stringify(`${dir}/`)} + name, core = () => JSON.parse(fs.readFileSync(at("core"), "utf8"));
fs.appendFileSync(at("asked"), [verb, ...args.slice(0, 2)].join(" ") + "\\n");
if (verb === "get") { console.log(JSON.stringify(core())); if (fs.existsSync(at("next"))) fs.renameSync(at("next"), at("core")); }
if (verb === "exec" && args[1] === "win") { console.error("'sh' is not recognized as an internal or external command"); process.exit(1); }
if (verb === "exec") process.exit(spawnSync(args[3], args.slice(4), { stdio: "inherit" }).status ?? 1);
if (verb === "connect") process.stdin.once("data", function take(d, line = "") {
  if (!(line += d).includes("\\n")) return process.stdin.once("data", (more) => take(more, line));
  const { id, method, params } = JSON.parse(line), missing = params.terminal === "gone";
  if (method === "terminal.send" && !missing) fs.appendFileSync(at("typed"), params.text);
  console.log(JSON.stringify({ jsonrpc: "2.0", id, ...(missing ? { error: { code: -32000, message: "no terminal", data: { kind: "not_found" } } } : { result: { started: true, turn: 3 } }) }));
});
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
let said = ""; // what the last failure says to a person
const send = (text, { states = "idle,done,working", to = "t1", ms = 5000, node = [], env } = {}) => new Promise((resolve) => {
  execFile(process.execPath, [...node, SEND, at("hc"), String(ms), states, to, text], { env: { ...process.env, ...env } }, (e, stdout, stderr) => resolve({ ok: !e, why: /"kind":"(\w+)"/.exec(stderr)?.[1] ?? "", typed: read("typed") }, said = /"said":"(.*?)"/.exec(stderr)?.[1] ?? ""));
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
after(() => { try { process.kill(-front(), "SIGKILL"); } catch {} tty?.stdin.end("exit\n"); fs.rmSync(dir, { recursive: true, force: true }); });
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
  assert.deepEqual(await send("x", { ms: 700 }), { ok: false, why: "held_up", typed: "go on" }, "no new turn: it did not arrive");
  const late = send("x", { ms: 700 });
  await new Promise((r) => setTimeout(r, 1500));
  core("idle", "claude", pid, { turn: 8 });
  assert.equal((await late).why, "timeout", "a turn that begins a moment later may be this text's");
  core(null, "claude", pid);
  assert.equal((await send("x", { ms: 700, states: "none" })).why, "timeout", "nobody can tell of one that reports no status");
  await quit(pid);
});

// What stands in front, as it is on this Mac and as npm, pip and Herdr start it. `stay` is a program that does nothing.
const stay = "setInterval(() => {}, 1000)";
function script(name, text = stay) {
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  fs.writeFileSync(at(name), text, { mode: 0o755 });
  return `"${at(name)}"`;
}
const NODE = `"${process.execPath}"`, link = (name) => { fs.mkdirSync(path.dirname(at(name)), { recursive: true }); fs.symlinkSync(process.execPath, at(name)); return `"${at(name)}"`; };
const group = (pid) => execFileSync("ps", ["-ax", "-o", "pgid=,args="], { encoding: "utf8" }).split("\n").filter((l) => l.trim().startsWith(`${pid} `)).join("\n");
const profiles = (...list) => { script("data/agent-orchestrator/profiles.json", JSON.stringify({ profiles: list })); };

test("in front of each other program the text is held, and the reason names it", { skip: NO_TTY }, async () => {
  const ssh = link("bin/ssh"), idle = `-e '${stay}'`;
  for (const [how, says] of [
    [`${NODE} -i`, /终端里是 node，不是认识的 Agent.*Launch Profiles/], [`${link("bin/python3.12")} ${idle}`, /python3\.12/],
    [`${NODE} ${script("claude-app/server.js")} claude`, /终端里是 node/], [`${link("bin/psql")} ${idle}`, /psql/], [`${link("bin/vim")} ${idle}`, /vim/],
    [`${ssh} ${idle}`, /开着 ssh，看不到那头的 Agent.*ssh -t/], [`${link("bin/tmux")} ${idle}`, /开着 tmux/], ["sh -i", /Agent 已退出，现在是 sh，请先启动它/],
    [`sh -c '${AGENT.replaceAll("'", `'"'"'`)} & ${link("bin/nvim")} -e "${stay}"'`, /nvim/], // an agent that has opened the person's editor
  ]) {
    const pid = await agent(how);
    if (how.includes("nvim")) await until("the editor", () => /^ *\d+ \S*nvim -e/m.test(group(pid)));
    core("idle", "claude", pid, { status: { app: "claude-code", state: "idle" } }); // the core still has the agent's last word
    assert.deepEqual(await send("rm -rf build"), NOTHING, how);
    assert.match(said, says, how);
    if (how === "sh -i") { line("exit"); await until("back", () => front() === root); } else await quit(pid);
  }
});

test("however an agent was started, it gets the text", { skip: NO_TTY }, async () => {
  profiles({ command: "my-agent", args: ["--fast"] }, { command: "python3", args: [at("own/bot.py")] }, { command: "bash" });
  script("programs.json", JSON.stringify({ programs: { x: { run: ["team-agent"] } } }));
  const wrapper = script("bin/work", `#!/bin/sh\n"${at("claude")}" -e '${stay}'\ntrue\n`);
  for (const [how, app] of [
    [`${NODE} --no-warnings ${script("lib/node_modules/@openai/codex/bin/run.js")}`], [`${NODE} -r ${script("hook.js", "")} ${script("bin/gemini")}`],
    [`${link("share/claude/versions/2.1.358")} -e '${stay}'`], [wrapper], [`sh ${wrapper}`],
    [`${link("bin/my-agent")} -e '${stay}'`], [`${link("bin/python3")} ${script("own/bot.py")}`], [`${link("bin/team-agent")} -e '${stay}'`],
    [`${link("bin/hermes2")} -e '${stay}'`, "hermes2"], // one that only its own report names
  ]) {
    const pid = await agent(how);
    if (how.includes("work")) await until("the wrapper has started it", () => /^ *\d+ \S*claude -e/m.test(group(pid)));
    core("idle", "x", pid, app && { status: { app, state: "idle" } });
    assert.equal((await send(".")).ok, true, `${how}: ${said}`);
    await quit(pid);
  }
});

test("where the system can't be asked, as on Windows, the core's own word decides", async () => {
  profiles({ command: "ssh", args: ["-t", "dev", "team"] }, { command: "docker", args: ["exec", "-it", "box", "bash"] }, { command: "npx", args: ["-y", "team-bot"] }, { command: "tmux", args: ["new", "x"] });
  const sent = (argv) => { core("idle", argv[0], 0, { foreground: { name: argv[0], pid: 0, argv } }); return send("."); };
  for (const argv of [
    ["claude.exe"], ["C:\\Program Files\\nodejs\\node.exe", "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"], ["cmd.exe", "/d", "/s", "/c", "claude.cmd --model opus"],
    ["powershell.exe", "-NoProfile", "-Command", "$env:A='b c'; & 'codex' '--no-daemon'"], ["powershell.exe", "-ExecutionPolicy", "Bypass", "-File", "C:\\npm\\claude.ps1"], ["python.exe", "-u", "-m", "aider.main"], ["bun", "run", "/x/bin/opencode"],
    ["ssh", "-p", "22", "dev", "-t", "claude"], ["ssh", "-t", "dev", "cd app && exec claude --resume x 2>&1"], ["ssh", "dev", "team"], ["npm exec team-bot"],
  ]) assert.equal((await sent(argv)).ok, true, argv.join(" "));
  for (const argv of [
    ["powershell.exe", "-NoLogo", "-NoExit", "-Command", "claude"], ["powershell.exe", "-NoExit", "-Command", "$global:__hc_prompt = 1"], ["pwsh.exe"], ["cmd.exe", "/k", "claude"], ["node.exe"], ["python.exe", "-i", "claude.py"],
    ["ssh", "claude"], ["ssh", "dev", "claude; bash"], ["ssh", "dev", "bash", "-lic", "claude"], ["docker", "exec", "-it", "box", "bash"], ["docker", "exec", "-it", "claude", "sh"], ["tmux", "new", "x"], ["wsl.exe"], ["sh", "-c", "claude; python3"], ["notclaude"],
  ]) assert.equal((await sent(argv)).why, "status_mismatch", argv.join(" "));
  // A machine on which `sh` is no program, as a Windows one: a check that failed says nothing.
  assert.equal((await send(".", { to: "win/t1" })).why, "status_mismatch", "notclaude");
  core("idle", "claude.exe", 901, { pid: 900, foreground: { name: "claude.exe", pid: 901, argv: ["claude.exe"] } });
  assert.equal((await send(".", { to: "win/t1" })).ok, true);
  core("idle", "powershell.exe", 900, { pid: 900 });
  assert.equal((await send(".", { to: "win/t1" })).ok, false);
  assert.match(said, /现在是 powershell/);
  core("idle", "x", 0, { pid: 900, argv: ["claude"], foreground: null });
  assert.equal((await send(".")).ok, true, "the core names no program in front: the terminal's own");
  core("idle", "x", 0, { pid: 0, foreground: null });
  assert.deepEqual([(await send(".")).ok, said], [false, "没有发出：看不到终端里在运行什么，请先看它"]);
});

test("on Windows neither sh nor ps is asked, and the same programs get the text", { skip: process.platform === "win32" && "stand-ins in sh" }, async () => {
  fs.mkdirSync(at("posix"), { recursive: true });
  for (const tool of ["sh", "ps"]) fs.writeFileSync(at(`posix/${tool}`), `#!/bin/sh\necho ${tool} >> '${at("posix/ran")}'\nexit 1\n`, { mode: 0o755 });
  const env = { PATH: `${at("posix")}${path.delimiter}${process.env.PATH}` };
  const windows = { env, node: ["--import", "data:text/javascript,Object.defineProperty(process,'platform',{value:'win32'})"] };
  core("idle", "claude.exe", 901, { pid: 900, foreground: { name: "claude.exe", pid: 901, argv: ["C:\\npm\\claude.exe"] } });
  assert.deepEqual([(await send("one", windows)).ok, read("typed"), read("posix/ran")], [true, "one", ""]);
  core("idle", "powershell.exe", 900, { pid: 900 });
  assert.deepEqual([(await send("two", windows)).why, read("typed"), read("posix/ran")], ["status_mismatch", "one", ""]);
  await send("three", { env });
  assert.notEqual(read("posix/ran"), "", "elsewhere they are");
});

test("a long text arrives whole, and no character in it is a key", async () => {
  core("idle", "claude", 0);
  const long = `${"日志 \"log\" line\n".repeat(9000)}END`, file = at("long.txt");
  fs.writeFileSync(file, long);
  const got = await new Promise((resolve) => execFile(process.execPath, [SEND, at("hc"), "5000", "idle", "t1", "--file", file], (e, stdout, stderr) => resolve([e?.code ?? 0, stdout, stderr])));
  assert.deepEqual(got, [0, '{"started":true,"turn":3}', ""]);
  assert.ok(read("typed") === long.trim() && long.length > 100000 && !fs.existsSync(file));
  fs.rmSync(at("typed"));
  assert.equal((await send(`${"x".repeat(9000)}`, { states: "idle", to: "gone" })).why, "not_found", "the core's own refusal is passed on");
  assert.equal((await send("a\x1b[20\x1b[201~1~b\rc\r\nd\te\x07\x9bf\x7f\u202e")).typed, "a[20[201~1~b\nc\nd\tef\u202e");
});
