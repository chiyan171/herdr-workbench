// Sends a text to the agent in a terminal, and to nothing else: a shell, python or ssh in front would run it.
// usage: node agent-send.mjs <hc> <ms> <states> <terminal> <text>
//        node agent-send.mjs <hc> <ms> <states> <terminal> --file <path>   for a text too long for a command line; the file goes
//        node agent-send.mjs <hc> <ms> <states> <terminal>                 only looks whether it could be sent
//   <states>: when it may be sent, of idle,done,working,error,none (none: an agent that reports no status)
// herdr-core goes on saying `idle` for up to 0.25 s after an agent has gone, and for good when the agent was started inside
// another program. So the system is asked who has the terminal, right before the send and until it is through.
// It fails with {error: {kind, message, said}}, `said` for a person. Certainly not sent: the kinds in UNSENT.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";

const [hc, ms, states, terminal, given, file] = process.argv.slice(2);
const until = Date.now() + Number(ms);
const env = { ...process.env };
for (const k of ["HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET"]) delete env[k];
const at = terminal.lastIndexOf("/"), machine = at < 0 ? null : terminal.slice(0, at);
// The machine's own shell runs it: a process number means something only there.
const command = (script, ...args) => (machine ? [hc, ["exec", "--on", machine, "--", "sh", "-c", script, "sh", ...args]] : ["sh", ["-c", script, "sh", ...args]]);
const SAID = {
  blocked: "Agent 在等你确认，请先看它", working: "Agent 正忙，请等它做完", error: "Agent 上一轮出错了，请先看它", none: "Agent 没在报状态，可能已退出，请先看它",
  held_up: `等了 ${ms / 1000} 秒，你可能正在那里打字`, timeout: `${ms / 1000} 秒内没有发完，不确定 Agent 有没有收到，请先看它`,
  agent_left: "Agent 在发送时退出了，不确定它有没有收到，请先看它",
};
const UNSENT = ["unread", "status_mismatch", "held_up", "not_found", "unavailable"];
const fail = (kind, message, why = SAID[kind] ?? message) => {
  const said = kind === "timeout" || kind === "agent_left" ? why : `${UNSENT.includes(kind) ? "没有发出" : "发送出错"}：${why}`;
  process.stderr.write(JSON.stringify({ error: { kind, message, said } }), () => process.exit(1));
};

let text = given;
if (given === "--file" && file) { text = readFileSync(file, "utf8"); rmSync(file, { force: true }); }
// An escape sequence, also one that begins with a single byte (C1), can end the paste, and the rest would be keys. So would a bare CR be: Enter.
text = text?.replace(/\r\n?/g, "\n").replace(/[\0-\x08\x0b-\x1f\x7f-\x9f]/g, "");

// ---- Is it an agent?

const SHELLS = new Set("sh bash zsh fish dash ash ksh mksh tcsh csh nu xonsh elvish ion pwsh powershell cmd login".split(" "));
const RUNTIME = /^(node|nodejs|bun|deno|ruby|python[\d.]*|pypy[\d.]*)$/;
const isPrompt = (name) => SHELLS.has(name) || RUNTIME.test(name);
const FAR = /^(ssh|mosh|wsl|docker|podman|kubectl|tmux|screen|zellij)$/, OPENER = /^(npx|npm|pnpm|yarn|bunx|uvx?|pipx|env|sudo|doas)$/;
const EDITOR = /^(vim?|nvim|view|nano|emacs|hx|helix|micro)$/;

const plain = (name) => name.toLowerCase().replace(/^-/, "").replace(/\.(exe|cmd|bat|ps1|py|[cm]?[jt]s)$/, "").replace(/(?<=.)[-_ ](cli|code|agent)$/, "");
/** The names of a program: of its file, of the npm package it is in, and of what it is a version of (claude/versions/2.1.358). */
function namesOf(program) {
  const parts = String(program ?? "").split(/[\\/]+/).filter(Boolean), pack = parts.lastIndexOf("node_modules") + 1;
  return [parts.at(-1), pack && parts[parts[pack]?.startsWith("@") ? pack + 1 : pack], parts[parts.lastIndexOf("versions") - 1]].map((n) => plain(n || ""));
}
// Herdr's own table of agents, and those models.js, compact-core.js and profiles-core.js know.
const known = new Set(("claude codex gemini agy antigravity opencode pi pi-coding-agent pig cursor agent copilot github-copilot amp grok grok-build dsh-tui goose kimi kimicodecli "
  + "kiro kiro-cli-chat hermes qoder qodercli crush omp oh-my-pi mastracode muse command-code prime-agent vibe droid auggie aider qwen").split(" ").map(plain));

/** The command lines a person starts agents with: the launch profiles, and programs.json of Herdr. */
function ownAgents() {
  const json = (name) => { try { return JSON.parse(readFileSync(path.resolve(process.argv[1], "../../..", name), "utf8")); } catch { return null; } };
  const profiles = json("data/agent-orchestrator/profiles.json")?.profiles ?? [], programs = Object.values(json("programs.json")?.programs ?? {});
  return [...profiles.map((p) => [p?.command, ...(p?.args ?? [])]), ...programs.map((p) => p?.run)].filter((run) => run?.[0]).map((run) => run.map(String));
}

/** A command line from the script on, for a shell or a runtime. Without a script it is a prompt: null. */
function program(argv) {
  const [name] = namesOf(argv[0]);
  if (!isPrompt(name)) return argv;
  const prompt = /^(cmd|powershell|pwsh)$/.test(name) ? /^(-(c|command|encodedcommand|noexit)|\/[ck])$/i : SHELLS.has(name) ? /^-[a-z]*[cis]/ : /^(-[icep]|--(eval|print|interactive))$/;
  for (let i = 1; i < argv.length; i++) {
    if (prompt.test(argv[i])) return null;
    if (argv[i] === "-m") return [argv[i + 1]?.split(".")[0], ...argv.slice(i + 2)];
    if (/^(-r|-W|-X|-C|--(require|import|loader|conditions)|-ExecutionPolicy)$/.test(argv[i])) i++;
    else if (!/^(-.*|\/\w|run|x)$/.test(argv[i])) return argv.slice(i);
  }
  return null;
}

/** The last command of a shell's line. When that ends, so does the shell, or the ssh, that ran the line. */
const lastOf = (line) => (line.replace(/\d*[<>]+ ?&?\S+/g, "").split(/[;&|\n]+/).filter((s) => s.trim()).at(-1)?.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/["']/g, "")).filter((w) => !/^(\w+=.*|exec)$/.test(w));

/** What `ssh host claude` runs there. Nobody can see from here what a person typed into a shell there. */
function farLine([, ...args]) {
  const skip = () => { while (args[0]?.startsWith("-")) args.splice(0, /^-[A-Za-z\d]*[BbcDEeFIiJLlmOoPpQRSWw]$/.test(args[0]) ? 2 : 1); };
  skip(); args.shift(); skip();
  return args.join(" ");
}

function isOwn(argv, [start, ...args]) {
  const [name] = namesOf(start), words = args.filter((a) => !a.startsWith("-"));
  if (/^(tmux|screen|zellij)$/.test(name)) return false; // it goes on without the agent
  // npm writes a title of its own over its command line: `npm exec my-agent`.
  if (FAR.test(name) || OPENER.test(name)) return words.length > (FAR.test(name) ? 1 : 0) && words.every((w) => argv.join(" ").split(" ").includes(w)) && !isPrompt(namesOf(lastOf(words.at(-1))[0])[0]);
  const mine = program([start, ...args])?.[0], theirs = program(argv)?.[0];
  return Boolean(mine && theirs) && namesOf(mine)[0] === namesOf(theirs)[0];
}
function isAgent(argv, own = ownAgents()) {
  const runs = program(argv)?.[0];
  if (runs && namesOf(runs).some((n) => known.has(n))) return true;
  const line = namesOf(argv[0])[0] === "ssh" ? lastOf(farLine(argv)) : [];
  return line.length > 0 && isAgent(line, own) || own.some((start) => isOwn(argv, start));
}
/** The same where the system can't be asked what a shell has started: `sh -c "claude"` counts, one that stays when it is through does not. */
function startsAgent(argv) {
  if (isAgent(argv)) return true;
  const at = argv.findIndex((a) => /^(-[a-z]*c|-command|\/c)$/i.test(a));
  return at > 0 && SHELLS.has(namesOf(argv[0])[0]) && !argv.some((a) => /^-noexit$/i.test(a)) && isAgent(lastOf(argv.slice(at + 1).join(" ")));
}

const WHO = `tty=$(ps -o tty= -p "$1" | tr -d ' '); ps -ww -o pid=,pgid=,tpgid=,args= -t "$tty"`;
// Ends well when $1 no longer has its terminal. It gives up after a minute or more: hc may not stop it on another machine.
const LEFT = `while [ "$((i += 1))" -lt 2000 ] || exit 1; set -- "$1" $(ps -o pgid=,tpgid= -p "$1") && [ -n "$2" ] && [ "$2" = "$3" ]; do sleep 0.03; done`;

/** { agent: its process, 0 when only the core knows it }, or { front: the name of what is there instead }. */
function inFront(info) {
  const front = info.foreground ?? info, argv = front.argv?.length ? front.argv : [front.name], app = plain(info.status?.app ?? "");
  // The name an agent reports itself under. What is in front is that agent only when it has the same name.
  if (app && !isPrompt(app) && !FAR.test(app) && !OPENER.test(app)) known.add(app);
  let rows = [];
  if (info.pid && front.pid && (machine || process.platform !== "win32")) {
    const [bin, args] = command(WHO, String(info.pid));
    const { stdout } = spawnSync(bin, args, { env, encoding: "utf8", timeout: 15000 });
    rows = [...(stdout ?? "").matchAll(/^ *(\d+) +(\d+) +(\d+) +(\S.*)$/gm)].map(([, pid, group, top, line]) => ({ pid: Number(pid), group: Number(group), top: Number(top), line, argv: line.trim().split(/\s+/) }));
  }
  // shortcut: without ps (Windows) the core's own word counts, and an agent that went less than 0.25 s ago is not noticed; go when hc can check it as it types.
  if (!rows.some((r) => r.pid === info.pid)) return startsAgent(argv) ? { agent: 0 } : { front: namesOf(argv[0])[0] || "?" };
  // All that share the terminal's front: `sh -c "claude; …"`, npx and a wrapper script have the agent below them.
  const group = rows.filter((r) => r.group === r.top), lead = group.find((r) => r.pid === r.group);
  if (lead?.line === argv.join(" ")) lead.argv = argv; // ps loses where an argument ends
  const editor = group.find((r) => EDITOR.test(namesOf(r.argv[0])[0])); // an agent opens one for a long prompt, and waits
  const agent = !editor && group[0]?.group === front.pid && [lead, ...group].find((r) => r && isAgent(r.argv));
  return agent ? { agent: agent.pid } : { front: namesOf((editor ?? lead ?? group[0])?.argv[0])[0] || "?" };
}

const instead = (name) => (name === "?" ? "看不到终端里在运行什么，请先看它" : SHELLS.has(name) ? `Agent 已退出，现在是 ${name}，请先启动它`
  : /^(ssh|mosh)$/.test(name) ? `终端里开着 ${name}，看不到那头的 Agent 还在不在。请把主机加为 Herdr 的机器，或用「ssh -t 主机 claude」启动 Agent`
    : FAR.test(name) ? `终端里开着 ${name}，看不到里面的 Agent 还在不在。请直接在 Herdr 的终端里启动它`
      : EDITOR.test(name) ? `终端里开着 ${name}，请先关掉它`
        : `终端里是 ${name}，不是认识的 Agent。如果它是，请把启动命令加进 Agent Launch Profiles`);

function get() {
  const got = spawnSync(hc, ["get", "--json", terminal], { env, encoding: "utf8", timeout: 15000, windowsHide: true });
  try { const info = JSON.parse(got.stdout); return { info, state: String(info.status?.state ?? info.status ?? "").toLowerCase() || "none" }; } catch { return { trouble: (got.stderr || got.stdout || "hc get").trim() }; }
}

let again = false;
function look() {
  const { info, state, trouble } = get();
  if (!info) return fail("unread", trouble, `读不到终端 ${terminal}：${trouble}`);
  if ((info.state ?? "live") !== "live") return fail("status_mismatch", `${terminal} is ${info.state}`, "终端已经退出");
  const { agent, front } = inFront(info);
  if (front) return fail("status_mismatch", `no agent in ${terminal}, but ${front}`, instead(front));
  if (!states.split(",").includes(state)) return fail("status_mismatch", `${terminal} is ${state}`, SAID[state]);
  if (text === undefined) process.exit(0);
  send(state, agent, info.turn);
}

function send(state, agent, turn) {
  // hc knows no way to ask for `done`.
  const only = state === "idle" || state === "working" ? state : null;
  // A command line has an end, on Windows after 32,767 characters. `hc connect` takes the same request from its input.
  const long = text.length > 8000;
  const sending = spawn(hc, long ? ["connect"] : ["send", "--json", ...(only ? ["--if", only] : []), "--", terminal, text], { env, windowsHide: true });
  if (long) sending.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "terminal.send", params: { terminal, text, ...(only && { if: only }) } })}\n`);
  const [bin, args] = command(LEFT, String(agent));
  const watching = agent ? spawn(bin, args, { env, stdio: "ignore" }) : null;
  let out = "", err = "", left = false;
  sending.stdin.on("error", () => {}); // it ended first, and says why
  sending.stdout.on("data", (d) => { out += d; if (long && out.includes("\n")) sending.stdin.end(); });
  sending.stderr.on("data", (d) => { err += d; });
  // hc waits while the person types, and cut off by then it types nothing. But 0.2 s after it has pasted the text, it presses
  // Enter, whatever happens: an agent that quits in that moment leaves it to the shell. No other key gets in between.
  watching?.on("exit", (code) => { if (code === 0 && sending.exitCode === null) left = sending.kill(); });
  const late = setTimeout(() => sending.kill(), Math.max(0, until - Date.now()));
  sending.on("error", (e) => fail("unavailable", e.message, `启动不了 hc：${e.message}`));
  sending.on("close", (code) => {
    clearTimeout(late);
    watching?.removeAllListeners("exit").kill();
    // It may have got the text and gone after that: nobody can tell, unless that is what the text asks for.
    if (left && code === null && !/^\/?(exit|quit)$/i.test(text.trim())) return fail("agent_left", `the agent in ${terminal} quit while it was sent`);
    if (left) code = 0;
    if (code === null) return settle(state, turn);
    let error = null, result = null;
    try { ({ error, result } = JSON.parse(long ? out : err)); } catch { if (long || code) error = { kind: "failed", message: (err || out).trim() || `hc exit ${code}` }; }
    if (!error) return process.stdout.write(long ? JSON.stringify(result) : out, () => process.exit(0));
    const kind = error.data?.kind ?? error.kind ?? "failed";
    // It began or ended a turn since the look.
    if (kind === "status_mismatch" && !again) { again = true; return look(); }
    fail(kind, error.message, kind === "status_mismatch" ? SAID.working : SAID[kind]);
  });
}

/** hc was cut off: while it waited for the person, or after the paste, and then the agent begins a turn a moment later. A new turn can also be the person's. */
async function settle(state, turn) {
  for (let i = 0; i < 10 && state !== "none" && state !== "working"; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const now = get();
    if (!now.info || now.info.turn !== turn || now.state === "working") return fail("timeout", `hc send took over ${ms} ms`);
  }
  fail(state === "none" || state === "working" ? "timeout" : "held_up", `hc send took over ${ms} ms`);
}
look();
