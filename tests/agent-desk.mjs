/**
 * Terminals with agents in them, for tests of what ends and starts agents: shells that take what is typed, agents that
 * answer keys and signals as the real ones do. The exit texts were read from claude 2.1.358, codex 0.174.0, opencode 2.4.5,
 * agy 1.6.1 and pi 1.11.0.
 */
export const AGENTS = {
  claude: { app: "claude-code", bin: "claude", resume: (id) => ["--resume", id], exit: (id) => ["Resume this session with:", `claude --resume ${id}`],
    flags: [["--model", "opus"], ["--dangerously-skip-permissions"], ["--effort", "high"], ["--permission-mode", "plan"], ["--add-dir", "/w/a", "/w/b"], ["-n", "my name"]], last: [["--continue"], ["-c"]], prompt: true },
  codex: { app: "codex", bin: "codex", resume: (id) => ["resume", id], exit: (id) => ["Token usage: total=8 input=5 output=3", "To continue this session, run:", `  codex resume ${id}`, "Or run codex resume and select cx second."],
    flags: [["--no-daemon"], ["-m", "gpt-5"], ["-c", "a=b"], ["--sandbox", "read-only"], ["--profile", "work"]], last: [], prompt: true },
  antigravity: { app: "antigravity", bin: "agy", resume: (id) => ["--conversation", id], exit: (id) => ["Resume with -c (or command below):", `agy --conversation=${id}`],
    flags: [["--no-server"], ["--model", "gemini-3"], ["--mode", "fast"]], last: [["--continue"], ["-c"]], prompt: true },
  opencode: { app: "opencode", bin: "opencode", resume: (id) => ["--session", id], exit: (id) => ["  Session   mock reply", `  Continue  opencode -s ${id}`],
    flags: [["--auto"], ["--model", "x/y"]], last: [["--continue"], ["-c"]], prompt: false },
  pi: { app: "pi", bin: "pi", resume: (id) => ["--session", id], exit: (id) => ["To resume this session:", `pi --session ${id}`],
    flags: [["--model", "x"], ["--thinking", "high"]], last: [], prompt: false },
};
export const NAMES = Object.keys(AGENTS);
const BY_BIN = new Map(NAMES.map((n) => [AGENTS[n].bin, n]));
const FLAG = { claude: /^(--resume|-r)$/, codex: /^resume$/, antigravity: /^(--conversation|--resume|-r)$/, opencode: /^(--session|-s)$/, pi: /^--session$/ };

/** The words of a shell line, quotes taken off. */
export const split = (line) => [...line.matchAll(/(?:'[^']*'|\\.|[^\s'\\])+/g)].map(([w]) => w.replace(/'([^']*)'|\\(.)/g, (_m, a, b) => a ?? b));

/**
 * `sendMs`: a send comes back this long after it was typed, as the core waits for a turn to start. `clearFails`: `clear` ends with an error, as without a terminfo
 * entry. `gone`: sessions that no agent can open any more.
 */
export function makeDesk({ sendMs = 5200, clearFails = false, gone = new Set() } = {}) {
  const tabs = new Map(), signals = [], sending = new Set();
  let pid = 1000;
  const at = (address) => tabs.get(String(address));
  const show = (t, fg, status) => ({ address: t.address, state: "live", pid: t.pid, keep: t.keep, argv: t.direct ? t.fg.argv : ["/bin/zsh", "-il"], cwd: t.cwd, title: t.title, status, foreground: fg, program: status ? { key: t.fg?.agent, agent: true, shell: false } : { key: "zsh", shell: true, agent: false } });
  const shell = (t) => ({ pid: t.pid, name: "zsh", argv: ["/bin/zsh", "-il"], cwd: t.cwd });
  /** What a look at the terminal shows; every look is a step in time. */
  function look(t) {
    if (t.closed) return { address: t.address, state: "finished", pid: t.pid, argv: ["/bin/zsh"], foreground: null, status: null };
    if (t.blink && ++t.looks % t.blink === 0) return null;
    if (t.fg) {
      if (t.fg.doomed && t.fg.doomed-- === 1) { quit(t, []); return look(t); }
      if (t.fg.boot > 0) { t.fg.boot--; return show(t, t.fg, null); }
      if (t.quiet) return show(t, t.fg, null); // its hooks are not installed: it tells no state
      return show(t, t.fg, { app: AGENTS[t.fg.agent]?.app, state: t.fg.busy ? "working" : "idle" });
    }
    if (t.left && t.lag > 0) { t.lag--; return show(t, t.left, { app: AGENTS[t.left.agent]?.app, state: "idle" }); }
    t.left = null;
    if (t.other) return show(t, t.other, null);
    // A start-up file that runs programs: neither the agent nor a shell is in front.
    if (t.rc > 0) { t.rc--; return show(t, { pid: 7, name: "node", argv: ["node", "rc.js"] }, null); }
    // The core keeps the last state of an agent that has left.
    return show(t, shell(t), t.stale ? { app: "claude-code", state: t.stale } : null);
  }
  function quit(t, says) {
    const a = t.fg;
    t.left = a;
    t.fg = null;
    t.screen = [...t.above, ...says, t.prompt];
    if (t.direct) { t.closed = true; t.screen = says; }
    if (t.swap) t.other = { pid: ++pid, name: t.swap, argv: [t.swap] };
  }
  const goodbye = (a) => (a.id ? AGENTS[a.agent].exit(a.id) : []);
  function keys(t, list) {
    t.keys.push(list);
    if (t.closed) return;
    const c = list.filter((k) => k === "ctrl+c").length;
    if (!t.fg) {
      if (t.other || t.left && t.lag > 0) return;
      // At a prompt: ctrl+c drops the line, ctrl+d on an empty one ends the shell, q is typed.
      if (c) t.typed = "";
      else if (list.includes("ctrl+d")) t.closed ||= !t.typed;
      else t.typed += list.join("");
      return;
    }
    // The core presses the keys of one call 32 ms apart. Two within 0.8 s end an agent, one alone an `eager` one, and the next
    // key then ends the shell that waits under it: the core puts a new one there, with nothing on its screen.
    const again = Date.now() - (t.fg.armed ?? -Infinity) < 800;
    if (t.fg.locked && list.includes("q")) quit(t, []);
    else if (t.fg.deaf || !c) {}
    else if (t.fg.busy) t.fg.busy = false;
    else if (!t.eager && !again && c < 2) t.fg.armed = Date.now();
    else {
      quit(t, goodbye(t.fg));
      if (t.eager && c > 1) { t.pid = ++pid; t.screen = [t.prompt]; t.above = []; }
      // What was typed after the keys that ended it is for the shell.
      if (list.at(-1) === "ctrl+d") t.closed = true;
    }
  }
  /** What the shell does with a line somebody ended with Enter. */
  function enter(t, line) {
    t.ran.push(line);
    const parts = line.split(/(; | && )/);
    let ok = true;
    for (let i = 0; i < parts.length; i += 2) {
      if (i && parts[i - 1] === " && " && !ok) continue;
      const [cmd, ...args] = split(parts[i]);
      const agent = BY_BIN.get(cmd);
      ok = cmd === "clear" ? !clearFails : cmd === "cd" ? (t.cwd = args[0], true) : Boolean(agent) || cmd === undefined;
      if (agent) start(t, agent, [cmd, ...args]);
    }
  }
  function start(t, agent, argv) {
    const k = argv.findIndex((w) => FLAG[agent].test(w)), id = k < 0 ? "" : argv[k + 1];
    t.fg = { agent, id, pid: ++pid, name: argv[0], argv: agent === "pi" ? [argv[0], ...argv.slice(1).map(() => "")] : argv, typed: argv, cwd: t.cwd, boot: t.boot ?? 0, busy: false, doomed: gone.has(id) ? 3 : 0, locked: agent === "codex" && argv.includes("--no-daemon") && t.elsewhere };
    t.above = [...t.screen.slice(0, -1), t.prompt + argv.join(" ")];
    t.screen = t.fg.locked ? ["This conversation is open in another app", "Close it there and press R to continue here"] : ["> "];
  }
  function signal(p, sig) {
    signals.push([Number(p), sig]);
    const t = [...tabs.values()].find((x) => !x.closed && (x.fg?.pid === Math.abs(p) || x.pid === Math.abs(p) || x.other?.pid === Math.abs(p)));
    if (!t) throw new Error("ESRCH");
    if (t.pid === Math.abs(p)) t.closed = true;
    else if (t.other?.pid === Math.abs(p)) t.other = null;
    else if (!(t.fg.deaf === "very" && sig !== "SIGKILL")) quit(t, []);
  }
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" }), no = (stderr) => ({ code: 1, stdout: "", stderr });
  const runner = {
    hcGet: async (address) => (at(address) ? look(at(address)) : { state: "missing" }),
    hcRead: async (address, lines = 45) => { const t = at(address); return t ? [...t.screen.slice(0, -1), t.fg ? t.screen.at(-1) : (t.screen.at(-1) ?? "") + t.typed].slice(-Math.max(lines, 1)).join("\n") : ""; },
    hcExec: async (args, timeoutMs = 4500) => {
      const [cmd, address] = args;
      if (cmd === "exec") {
        const script = args.at(-1), kill = /kill -(\w+) (?:-- -)?(\d+)/.exec(script), file = /sessions\/(\d+)\.json/.exec(script);
        if (kill) { try { signal(kill[2], `SIG${kill[1]}`); return ok(); } catch { return no(""); } }
        const t = file && [...tabs.values()].find((x) => x.fg?.pid === Number(file[1]));
        return t?.record ? ok(JSON.stringify({ pid: t.fg.pid, sessionId: t.fg.id })) : no("");
      }
      const t = at(cmd === "send" ? args.at(-2) : address);
      if (!t) return no("not found");
      if (cmd === "keys") { keys(t, args.slice(2)); return ok(); }
      if (cmd === "keep") { t.keep = true; return ok(); }
      if (cmd === "read") return ok(await runner.hcRead(address, Number(args[3]) || 45));
      if (cmd === "kill") { t.closed = true; return ok(); }
      if (cmd !== "send") return no(`unknown ${cmd}`);
      if (t.refuse) return no(t.refuse);
      const line = args.at(-1);
      t.sent.push(line);
      if (t.fg || t.other) t.got.push(line);
      else { const all = t.typed + line; t.typed = ""; enter(t, all); }
      const job = new Promise((r) => setTimeout(r, Math.min(sendMs, timeoutMs))).then(() => { sending.delete(job); });
      sending.add(job);
      await job;
      return sendMs > timeoutMs ? no(`rpc timeout (${timeoutMs}ms) on terminal.send`) : ok();
    },
    hcKill: async (address) => { const t = at(address); if (!t) return { code: 0, alreadyGone: true, viaRpc: true }; t.closed = true; t.fg = null; return { code: 0, result: { state: "finished" }, viaRpc: true }; },
  };
  return {
    tabs, runner, signals, sending, kill: signal,
    /** All terminals that have not ended, as `terminals()` lists them. */
    terminals: () => [...tabs.values()].filter((t) => !t.closed).map(look).filter(Boolean),
    /**
     * A tab with `agent` in it, started with `argv`, that now talks in session `id` (none: nobody has said anything).
     * `above`: what stood on the screen before it. `lag`: looks that still show an agent that has left. `rc`: looks a slow
     * start-up file takes. `blink`: every so many looks the machine does not answer. `eager`: one ctrl+c ends it. `deaf`: keys do not end it ("very": only SIGKILL does). `swap`: what is in front once it has left.
     */
    add({ address, agent = "claude", argv = [AGENTS[agent].bin], id = "", cwd = "/w/app", above = [], prompt = "% ", line = argv.join(" "), ...more }) {
      const t = { address, pid: ++pid, cwd, title: "", prompt, typed: "", keep: false, above: [], screen: [...above, prompt], keys: [], sent: [], got: [], ran: [], lag: 0, rc: 0, looks: 0, ...more };
      tabs.set(address, t);
      start(t, agent, argv);
      Object.assign(t.fg, { id, boot: 0, busy: Boolean(more.busy), deaf: more.deaf, argv: more.blank ? t.fg.argv : argv });
      t.above = [...above, prompt + line];
      t.screen = more.draft ? [`> ${more.draft}`] : ["> "];
      return t;
    },
  };
}

/**
 * Runs `job` with waits that take no time: the clock jumps to the next one that is due when nothing else is left to do. So the
 * workers wait as long as they really do, and a busy computer changes nothing.
 */
export async function noTime(job) {
  const real = { setTimeout, clearTimeout }, { now } = Date, due = new Set(), turn = () => new Promise((r) => setImmediate(r));
  let at = now(), done = false;
  globalThis.setTimeout = (fn, ms, ...args) => { const t = { at: at + Math.max(Number(ms) || 0, 0), run: () => fn(...args), ref: () => t, unref: () => t }; due.add(t); return t; };
  globalThis.clearTimeout = (t) => { due.delete(t); };
  Date.now = () => at;
  try {
    const end = job().finally(() => { done = true; });
    end.catch(() => {});
    for (;;) {
      await turn();
      await turn();
      if (done) return await end;
      let next = null;
      for (const t of due) if (!next || t.at < next.at) next = t;
      if (!next) continue;
      due.delete(next);
      at = Math.max(at, next.at);
      next.run();
    }
  } finally { Object.assign(globalThis, real); Date.now = now; }
}
