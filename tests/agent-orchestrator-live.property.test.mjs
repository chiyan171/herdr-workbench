// The controller and the dialogs of agent-orchestrator as they run in the app: real files, real git, and a
// stand-in for `hc` that treats a person's unsent text the way Herdr's core does.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { mulberry32 } from "./fuzz-rng.mjs";

const W = globalThis.__aoLive = {};
const POSIX = { skip: process.platform === "win32" && "a stand-in hc in sh" };
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ao-")));
const homeDir = path.join(root, "home"), hcBin = path.join(homeDir, ".local/bin/hc"), core = path.join(root, "core.json");
const SCALE = 20; // the core's minute is three seconds here

const kit = `
  const el = (tag) => new Proxy({ tag, kids: [], handlers: {}, props: {} }, { get(o, k, me) {
    if (k in o) return o[k];
    if (typeof k === "symbol" || k === "then") return undefined;
    return (...a) => {
      if (k === "when") return a[0] ? a[1](me) : me;
      if (k === "child") o.kids.push(a[0]); else if (k === "children") o.kids.push(...a[0]);
      else if (k === "hover") a[0](el("style"));
      else if (k.startsWith("on_")) o.handlers[k] = a.at(-1);
      else o.props[k] = a[0];
      return me;
    };
  } });
  class Field {
    constructor() { this.text = ""; }
    value() { return this.text; }
    set_value(v) { this.text = String(v); }
    set_selected_range(r) { this.range = r; }
    on() {} focus() { globalThis.__aoLive.focused = this; } release() {}
  }
  class Line extends Field { set_value(v) { super.set_value(String(v).replace(/[\\r\\n]/g, "")); } } // as in Herdr: one line only
  export class View {}
  export const div = () => el("div"), v_flex = div, h_flex = div, Scrollbar = { vertical: div, horizontal: div }, ScrollHandle = { new: div };
  export const InputState = { new: () => new Line() }, TextareaState = { new: () => new Field() };
  export const Input = { new: (state) => { const e = el("input"); e.props.state = state; return e; } }, Textarea = Input;
  export const v_virtual_list = (id, n, _h, _key, rows) => { const e = el("list"); e.kids.push(...rows({ start: 0, end: n })); return e; };`;
const herdr = `
  import fs from "node:fs";
  const W = globalThis.__aoLive, ARGS = { "space.new": ["name", "folder", "tab", "argv", "task", "machine", "focus"], "tab.new": ["name", "space", "folder", "argv", "task", "mod", "props", "focus"] };
  export const appHome = () => W.appHome, home = () => ${JSON.stringify(homeDir)}, checking = () => false, keys = () => [], theme = () => new Proxy({}, { get: () => "#112233" });
  export const window = () => ({ platform: W.platform, visible: true }), terminals = () => W.terminals(), machines = () => W.machines, panes = () => W.panes, spaces = () => W.spaces, focused = () => W.at ?? null, props = () => W.props;
  export const shared = (k) => W.shared[k] ?? null, setShared = (k, v) => { W.shared[k] = v; };
  export const notify = (n) => { W.notes.push(n); }, run = (name, args) => {
    // Herdr refuses a name it does not know, also one without a value.
    const extra = Object.keys(args ?? {}).filter((k) => ARGS[name] && !ARGS[name].includes(k));
    if (extra.length) throw new Error(name + ": unknown argument(s): " + extra);
    W.runs.push([name, args, W.closed.length]);
  }, openOverlay = (o) => { W.opened.push(o); }, closeOverlay = (id) => { W.closed.push(id); };
  export const nextCommand = () => new Promise(() => {});
  export const exec = (...a) => W.exec(...a), hc = (args) => W.exec("hc", args);
  export const readTextFile = async (p) => fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
  export const writeTextFile = async (p, text, expected) => {
    if (await readTextFile(p) !== expected) throw new Error("the file changed");
    fs.writeFileSync(p + ".part", text); fs.renameSync(p + ".part", p);
  };`;
const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const hooks = registerHooks({ resolve: (spec, ctx, next) =>
  spec === "gpui-kit" || spec === "gpui-base" ? { url: url(kit), shortCircuit: true } : spec === "herdr" ? { url: url(herdr), shortCircuit: true } : next(spec, ctx) });
after(() => { hooks.deregister(); fs.rmSync(root, { recursive: true, force: true }); });

// `hc send` waits for text someone typed, until 60 s after their last key, and does not see that they deleted it.
// Then it types behind what is there and sends both. It takes a text that begins with "-" for an option unless "--" comes first,
// and types with --if only at that status, which it looks at when it types. A terminal without a status is a shell, or an agent that reports none.
fs.mkdirSync(path.dirname(hcBin), { recursive: true });
fs.writeFileSync(hcBin, `#!${process.execPath}
const fs = require("node:fs"), [verb, ...args] = process.argv.slice(2), words = [];
const fail = (code, kind, message) => { console.error(JSON.stringify({ error: { kind, message } })); process.exit(code); };
let only = null, at;
for (let i = 0, plain = false; i < args.length; i++) {
  if (plain || !args[i].startsWith("-")) words.push(args[i]);
  else if (args[i] === "--") plain = true;
  else if (args[i] === "--if") only = args[++i];
  else if (verb === "send" && args[i] !== "--json") fail(2, "usage", "unexpected argument '" + args[i] + "' found");
}
at = words[0];
const read = () => JSON.parse(fs.readFileSync(${JSON.stringify(core)}, "utf8"));
const write = (now) => { fs.writeFileSync(${JSON.stringify(core)} + ".part", JSON.stringify(now)); fs.renameSync(${JSON.stringify(core)} + ".part", ${JSON.stringify(core)}); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const c = read();
  if (verb === "get") return console.log(JSON.stringify({ address: at, state: "live", status: c.status && { app: "claude-code", state: c.status }, foreground: { name: c.runs, argv: c.argv }, turn: c.turn }));
  if (verb === "read") return console.log("done\\n────\\n❯ " + (c.draft || c.hint) + "\\n────\\n  ? for shortcuts");
  if (verb === "attach") {
    const hint = c.hint && "\\x1b[0m\\x1b[7m" + c.hint[0] + "\\x1b[0m\\x1b[" + c.grey + "m" + c.hint.slice(1) + "\\x1b[0m";
    process.stdout.write("\\x1b[?2026l\\x1b[H\\x1b[2Jdone\\r\\n────\\r\\n❯ " + (c.draft || hint) + "\\r\\n────\\r\\n\\x1b[0m\\x1b[2m  ? for shortcuts\\x1b[0m\\x1b[3;3H\\x1b[0m");
    return setInterval(() => {}, 1000);
  }
  if (verb === "send" || verb === "connect") {
    let text = words[1], line = "";
    if (verb === "connect") { // the same send, asked for on one line of its input, which has no longest length
      for await (const d of process.stdin) if ((line += d).includes("\\n")) break;
      ({ terminal: at, text, if: only } = JSON.parse(line).params);
    }
    await sleep(3000 / ${SCALE});
    for (;;) {
      const now = read();
      if (now.typed && Date.now() - now.key < 60000 / ${SCALE}) { await sleep(20); continue; }
      if (only && now.status !== only) fail(10, "status_mismatch", at + " is " + (now.status || "silent") + ", not " + only);
      write({ ...now, got: [...now.got, now.draft + text], draft: "", typed: false, hint: "", turn: now.turn + 1 });
      return console.log(verb === "send" ? '{"started":true}' : '{"jsonrpc":"2.0","id":1,"result":{"started":true}}');
    }
  }
})();
`, { mode: 0o755 });

const bound = []; // the keys that Herdr gives the mod
const cx = {
  notify() {}, stop_propagation() {}, bind_keys: (b) => { bound.push(...b); }, write_to_clipboard() {}, focus_handle: () => ({ focus() {} }),
  sleep: (ms) => new Promise((r) => (W.fast ? setImmediate(r) : setTimeout(r, ms / 4))),
  spawn: (fn) => { W.jobs.push(fn(cx)); },
  timer: { after() {}, every: (_ms, fn) => { W.timers.push(setInterval(() => fn(cx), W.fast ? 1 : 60)); } },
};
const { default: Orchestrator } = await import("../overlay/mods/agent-orchestrator/main.js");

let runs = 0;
beforeEach((t) => {
  const appHome = path.join(root, `app${++runs}`);
  fs.mkdirSync(path.join(appHome, "data/agent-orchestrator"), { recursive: true });
  fs.mkdirSync(path.join(appHome, "mods"));
  fs.symlinkSync(fileURLToPath(new URL("../overlay/mods/agent-orchestrator", import.meta.url)), path.join(appHome, "mods/agent-orchestrator"));
  Object.assign(W, {
    appHome, platform: "macos", props: {}, shared: {}, notes: [], runs: [], opened: [], closed: [], jobs: [], timers: [], spaces: [], panes: [], at: null, fast: false, machines: [{ name: null, layout: "ready" }],
    terminals: () => [{ address: "t1", title: "Claude", state: "live", status: person().status, program: { agent: true }, cwd: root }, ...W.herdr],
    herdr: [], // the terminals it made
    exec: (cmd, args = [], { cwd, timeout = 30000 } = {}) => cmd === "herdr-app" ? herdrDo(args[1], JSON.parse(args[2])) : new Promise((resolve, reject) => {
      // Reads the one command line the mod gives PowerShell as PowerShell does: words, and '...' with '' for a quote.
      if (cmd === "powershell.exe") [cmd, ...args] = [...args.at(-1).split("; & ")[1].matchAll(/'((?:[^']|'')*)'|(\S+)/g)].map((m) => m[2] ?? m[1].replaceAll("''", "'"));
      const send = args[0]?.endsWith("agent-send.mjs");
      if (send) args = args.with(2, String(args[2] / SCALE)); // how long it looks after a send that was cut off does not shrink
      execFile(cmd === "hc" ? hcBin : cmd, args, { cwd, timeout, env: { ...process.env, HOME: homeDir, PATH: `${path.dirname(hcBin)}:${process.env.PATH}` } }, (e, stdout, stderr) => {
        if (e && typeof e.code !== "number") reject(new Error(e.killed ? `${cmd} took longer than ${timeout / 1000} s and was killed` : e.message));
        else resolve({ code: e?.code ?? 0, stdout, stderr });
      });
    }),
  });
  person({ status: "idle", runs: "claude", turn: 1, draft: "", hint: "", grey: "2", key: 0, got: [] });
  t.after(() => { for (const timer of W.timers) clearInterval(timer); });
});

/** `herdr-app do`: makes the space or the tab, answers with what it made, and really runs a command that is no agent. */
async function herdrDo(command, args) {
  const n = W.herdr.length + W.spaces.length + 1, space = args.space ?? `sp-${n}`;
  if (args.space && !W.spaces.some((s) => s.id === space)) return { code: 1, stdout: `{"error":"no space \\"${space}\\""}`, stderr: "" };
  W.runs.push([command, { ...args, there: fs.existsSync(args.folder) && fs.readdirSync(args.folder) }, W.closed.length]);
  if (!args.space) W.spaces.push({ id: space, name: args.name, folder: args.folder, machine: args.machine || null, active: false, tabs: [] });
  const term = { address: `${args.machine ? `${args.machine}/` : ""}n${n}`, state: "live", pid: 1, foreground: { pid: 1 } };
  W.herdr.push(term);
  if (["sh", "powershell.exe"].includes(args.argv?.[0])) {
    term.foreground = { pid: 2 };
    const argv = args.argv.filter((a) => a !== "-NoExit");
    term.child = execFile(argv[0], argv.slice(1), { cwd: args.folder, env: { ...process.env, HOME: homeDir, PATH: `${root}/ps:${process.env.PATH}` } }, () => { term.foreground = { pid: 1 }; });
  }
  return { code: 0, stdout: JSON.stringify({ space, tab: `tab-${n}`, terminal: term.address }), stderr: "" };
}

/** What the agent's terminal holds; `change` is what the person or the agent does there. */
function person(change) {
  if (change) fs.writeFileSync(core, JSON.stringify({ ...(fs.existsSync(core) ? JSON.parse(fs.readFileSync(core, "utf8")) : {}), ...change }));
  return JSON.parse(fs.readFileSync(core, "utf8"));
}

function open(props = {}) {
  W.props = props;
  const view = new Orchestrator();
  view.init(props, cx);
  return view;
}

/** What a dialog draws: its words, and its buttons by id. */
function drawn(view) {
  const texts = [], byId = new Map();
  (function walk(n) {
    if (typeof n === "string") texts.push(n);
    if (n?.tag === "input") texts.push(n.props.state.value());
    if (!n?.kids) return;
    if (n.props.id) byId.set(n.props.id, n);
    n.kids.forEach(walk);
  })(view.render(cx));
  return { text: texts.join("\n"), ids: [...byId.keys()], can: (id) => Boolean(byId.get(id)?.handlers.on_click), click: (id) => { assert.ok(byId.get(id)?.handlers.on_click, `${id} can be clicked`); byId.get(id).handlers.on_click({}, cx); } };
}

async function until(ok, what, ms = 12000) {
  for (const end = Date.now() + ms; !ok();) {
    if (Date.now() > end) assert.fail(`${what}; terminal ${JSON.stringify(person())}, notes ${JSON.stringify(W.notes)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const queued = () => JSON.parse(JSON.stringify(W.shared["agent-orchestrator.queues-state"]?.byTerminal.t1 ?? null));

test("Prompt Queue: an item waits for text the person has not sent, says so, and goes out alone when the box is empty", POSIX, async () => {
  person({ draft: "please do NOT send this ", key: Date.now() - 3600_000 });
  const daemon = open(), dialog = open({ mode: "queue", overlay: "o1", terminal: "t1" });
  dialog.inQueueText.set_value("queued prompt X");
  drawn(dialog).click("ao-q-enq");
  await until(() => person().got.length || drawn(dialog).text.includes("没发送的内容"), "the dialog says why it waits");
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual([person().got, person().draft], [[], "please do NOT send this "], "nothing was sent, the text is untouched");
  assert.ok(drawn(dialog).text.includes("queued prompt X") && !queued().paused, "the item is still there and the queue runs");
  assert.equal(W.notes.filter((n) => n.body.includes("没发送的内容")).length, 1, "one message, not one for every look");
  assert.equal(JSON.parse(fs.readFileSync(path.join(W.appHome, "data/agent-orchestrator/queues.json"))).byTerminal.t1.inFlightItem, null, "closing the app now leaves an item that goes out by itself");

  person({ draft: "" });
  await until(() => person().got.length, "it goes out by itself");
  assert.deepEqual(person().got, ["queued prompt X"]);
  await until(() => !queued().items.length && !queued().inFlight, "the queue is empty");
  assert.ok(!drawn(dialog).text.includes("没发送的内容"));
  daemon.close();
});

test("Prompt Queue: the agent's own grey suggestion in an empty box does not hold an item back", POSIX, async () => {
  open();
  for (const [i, grey] of ["2", "38;2;175;175;175", "38;5;244"].entries()) {
    person({ hint: "run the tests again", grey });
    W.shared["agent-orchestrator.queue-op"] = [{ kind: "enqueue", terminal: "t1", text: `step ${i}` }];
    await until(() => person().got.length === i + 1, `sent over a suggestion in ${grey}`);
  }
  assert.deepEqual(person().got, ["step 0", "step 1", "step 2"]);
});

test("Prompt Queue: text that only reads like an agent's hint is the person's own, and is neither sent nor joined", POSIX, async () => {
  open();
  for (const [i, draft] of ["message the team first", 'try "npm test"', "normal mode: explain", "/", "\n  the second line", "me@example.com wrote"].entries()) {
    person({ draft });
    W.shared["agent-orchestrator.queue-op"] = [{ kind: "enqueue", terminal: "t1", text: `step ${i}` }];
    await until(() => person().got.length > i || queued()?.items.length && /没发送的内容/.test(queued().waiting), draft);
    assert.deepEqual([person().got.length, person().draft, queued().items.length], [i, draft, 1], draft);
    person({ draft: "" });
    await until(() => person().got.length > i, "it goes when the box is empty");
    assert.equal(person().got.at(-1), `step ${i}`);
    await until(() => !queued().inFlight, "done");
    person({ status: "idle" });
  }
});

test("Prompt Queue: a log of 200 KB arrives whole, and a send that can't start is tried once and says why", POSIX, async () => {
  open();
  const log = `${"a line of the log, 日志\n".repeat(10000)}END`;
  enqueue(log);
  await until(() => person().got.length, "sent");
  assert.ok(person().got[0] === log && Buffer.byteLength(log) > 200000);
  await until(() => !queued().inFlight, "done");
  assert.deepEqual(fs.readdirSync(path.join(W.appHome, "data/agent-orchestrator")).filter((f) => f.startsWith("send-")), [], "the file it went through is gone");
  const { exec } = W;
  for (const [error, says] of [["Argument list too long (os error 7)", /没有发出：.*启动不了.*Argument list too long/], ["node took longer than 70 s and was killed", /不确定 Agent 有没有收到/]]) {
    let tries = 0;
    W.exec = (cmd, args, opts) => (args[0]?.endsWith("agent-send.mjs") ? (tries++, Promise.reject(new Error(error))) : exec(cmd, args, opts));
    enqueue("short");
    await until(() => queued()?.paused, error);
    await new Promise((r) => setTimeout(r, 1200));
    assert.deepEqual([tries, queued().items.length, person().got.length], [1, 1, 1], error);
    assert.match(queued().lastError, says);
    W.shared["agent-orchestrator.queue-op"] = [{ kind: "clear", terminal: "t1" }, { kind: "pause", terminal: "t1", paused: false, seen: queued().lastError }];
    await until(() => !queued()?.items.length && !queued()?.paused, "cleared");
  }
  W.exec = exec;
});

test("Prompt Queue: a prompt deleted as it goes out is sent once, the person is told, and an undo does not send it again", POSIX, async () => {
  open();
  enqueue("only once");
  await until(() => queued()?.inFlight, "on its way");
  const { dispatchedAt: _at, at: _place, ...item } = queued().inFlightItem;
  const op = (o) => { W.shared["agent-orchestrator.queue-op"] = [{ terminal: "t1", ...o }]; };
  op({ kind: "remove", itemId: item.id });
  await until(() => W.notes.some((n) => /来不及删了，这一条已经发出/.test(n.title)), "told");
  op({ kind: "put-back", items: [item], ahead: [], was: {} });
  await until(() => W.notes.some((n) => /没有放回/.test(n.title)), "told that it is not put back");
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual([person().got, queued()?.items ?? []], [["only once"], []]);

  // Held back at the last moment, it stays deleted; undone before that, it stays.
  for (const undo of [false, true]) {
    atSend({ status: "blocked" });
    enqueue(`held ${undo}`);
    await until(() => queued()?.inFlightItem, "on its way");
    const { dispatchedAt: _a, at: _b, ...held } = queued().inFlightItem;
    W.shared["agent-orchestrator.queue-op"] = [{ kind: "remove", terminal: "t1", itemId: held.id }, ...(undo ? [{ kind: "put-back", terminal: "t1", items: [held], ahead: [], was: {} }] : [])];
    await until(() => !queued()?.inFlight, "back");
    assert.deepEqual((queued()?.items ?? []).map((x) => x.text), undo ? ["held true"] : []);
    person({ status: "idle" });
  }
});

test("Prompt Queue: a snapshot of a turn that never answers, or fails, holds no item back", POSIX, async () => {
  const { exec } = W, asked = [];
  let answer = () => new Promise(() => {});
  W.exec = (cmd, args, opts) => (args[0]?.endsWith("turns.mjs") ? (asked.push(args[1]), answer()) : exec(cmd, args, opts));
  open();
  await new Promise((r) => setTimeout(r, 200)); // it has seen the agent idle: a turn is recorded only from its beginning
  for (const [i, next] of [answer, () => Promise.reject(new Error("no such program")), () => Promise.resolve({ code: 0, stdout: "not JSON", stderr: "" })].entries()) {
    answer = next;
    const before = asked.length;
    person({ status: "working" });
    await until(() => i || asked.length > before, "the turn is seen");
    await new Promise((r) => setTimeout(r, 200));
    person({ status: "idle" });
    W.shared["agent-orchestrator.queue-op"] = [{ kind: "enqueue", terminal: "t1", text: `step ${i}` }];
    await until(() => person().got.length === i + 1, `item ${i} is sent`);
  }
  assert.deepEqual([person().got, queued().paused, W.notes.filter((n) => n.level !== "info")], [["step 0", "step 1", "step 2"], false, []]);
});

test("Prompt Queue: text the person starts while an item is on its way is not sent with it", POSIX, async () => {
  open();
  W.shared["agent-orchestrator.queue-op"] = [{ kind: "enqueue", terminal: "t1", text: "queued prompt X" }];
  const { exec } = W;
  const whileSending = async (typed) => {
    W.exec = (cmd, args, opts) => { if (args[0]?.endsWith("agent-send.mjs")) person({ ...typed, typed: true, key: Date.now() }); return exec(cmd, args, opts); };
    await until(() => person().typed, "the item is on its way");
    W.exec = exec;
  };
  await whileSending({ draft: "my own words" });
  await until(() => queued().items.length, "it is put back", 60000 / SCALE + 12000);
  await new Promise((r) => setTimeout(r, 1000));
  assert.deepEqual([person().got, person().draft, queued().items.length, queued().paused], [[], "my own words", 1, false]);
  person({ draft: "" });
  await until(() => person().got.length, "it goes out by itself");

  W.shared["agent-orchestrator.queue-op"] = [{ kind: "enqueue", terminal: "t1", text: "queued prompt Y" }];
  await whileSending({ draft: "" }); // typed and deleted again
  await until(() => person().got.length === 2, "it goes out by itself", 60000 / SCALE + 20000);
  assert.deepEqual(person().got, ["queued prompt X", "queued prompt Y"]);
});

test('Prompt Queue: "send now" to an idle agent, held up because the person types, leaves the item to go out later', POSIX, async () => {
  open();
  W.shared["agent-orchestrator.queue-op"] = [{ kind: "pause", terminal: "t1", paused: true }, { kind: "enqueue", terminal: "t1", text: "queued prompt X" }];
  await until(() => queued()?.items.length === 1 && queued().paused, "queued");
  W.shared["agent-orchestrator.queue-op"] = [{ kind: "pause", terminal: "t1", paused: false }, { kind: "send-now", terminal: "t1", itemId: queued().items[0].id }];
  const { exec } = W;
  W.exec = (cmd, args, opts) => { if (args[0]?.endsWith("agent-send.mjs")) person({ draft: "my own words", typed: true, key: Date.now() }); return exec(cmd, args, opts); };
  await until(() => person().typed, "it is on its way");
  W.exec = exec;
  await until(() => !queued().inFlight, "over", 60000 / SCALE + 12000);
  assert.deepEqual([person().got, person().draft, queued().items.length, queued().paused], [[], "my own words", 1, false]);
});

test("Handoff: sending at once leaves text the person has not sent alone", POSIX, async () => {
  person({ draft: "half a thought", key: Date.now() - 3600_000 });
  const dialog = open({ mode: "handoff", overlay: "o1", terminal: "t9", folder: root });
  await Promise.all(W.jobs);
  drawn(dialog).click("ao-ho-send");
  await Promise.all(W.jobs);
  assert.deepEqual([person().got, person().draft, W.closed], [[], "half a thought", []]);
  assert.match(drawn(dialog).text, /没发送的内容/);
});

test("Handoff: the folder, the branch, the machine and the new tab are those of the source terminal, not of the space on the screen", POSIX, async () => {
  const repo = (name, branch) => {
    const dir = path.join(root, `${name}${runs}`);
    execFileSync("git", ["init", "-q", "-b", branch, dir]);
    fs.writeFileSync(path.join(dir, `${name}.txt`), "x");
    return dir;
  };
  const a = repo("alpha", "branch-of-a"), b = repo("beta", "branch-of-b");
  const agent = (address, cwd) => ({ address, title: address, state: "live", status: "idle", program: { agent: true }, cwd: root, foreground: { cwd } });
  W.terminals = () => [agent("tb", b), agent("ta", a)];
  W.panes = [{ pane: "pb", tab: "tab-b", terminal: "tb", cwd: b }, { pane: "pa", tab: "tab-a", terminal: "ta", cwd: a }];
  W.spaces = [{ id: "sp-b", active: true, folder: b, machine: null, tabs: [{ id: "tab-b", active: true }] }, { id: "sp-a", active: false, folder: a, machine: null, tabs: [{ id: "tab-a" }] }];
  // What the Agents menu asks for: a terminal and nothing else. The controller opens the dialog with the rest.
  const daemon = open();
  daemon.openDialog({ mode: "handoff", terminal: "ta" });
  const dialog = open({ ...W.opened.at(-1).props, overlay: "o1" });
  await until(() => !dialog.busy, "the preview is there");
  const { text } = drawn(dialog);
  assert.ok(text.includes(`Workspace: ${a}`) && text.includes("Branch: branch-of-a") && text.includes("alpha.txt"), text);
  assert.ok(!text.includes("branch-of-b") && !text.includes("beta.txt"));
  drawn(dialog).click("ao-ho-newtab");
  drawn(dialog).click("ao-ho-send");
  const [cmd, tab] = W.runs.find(([name]) => name === "tab.new"), made = W.herdr.at(-1).address;
  assert.deepEqual([cmd, tab.space, tab.folder], ["tab.new", "sp-a", a]);
  // Another machine comes back at that moment, with agents that are new here too.
  W.terminals = () => [agent("box/t9", "/srv/other"), agent("tb", b), agent("ta", a), agent(made, a)];
  await until(() => W.closed.includes("o1"), "the new agent is there");
  await until(() => W.shared["agent-orchestrator.queues-state"].byTerminal[made], "the note goes to the new agent");
  assert.equal(W.shared["agent-orchestrator.queues-state"].byTerminal["box/t9"], undefined, "and to nobody else");
  // Herdr refuses: the dialog says so and stays.
  W.spaces = W.spaces.map((s) => ({ ...s, id: `${s.id}-gone` }));
  const refused = open({ ...W.opened.at(-1).props, overlay: "o3" }), panes = W.panes;
  await until(() => !refused.busy, "the preview is there");
  drawn(refused).click("ao-ho-newtab");
  W.exec = ((real) => (c, args, opts) => (c === "herdr-app" ? Promise.resolve({ code: 1, stdout: '{"error":"no window"}', stderr: "" }) : real(c, args, opts)))(W.exec);
  drawn(refused).click("ao-ho-send");
  await until(() => refused.error, "it says so");
  assert.match(refused.error, /没有启动新 Agent：no window.*剪贴板/);
  assert.ok(!W.closed.includes("o3") && W.panes === panes);

  // A terminal on another machine: git runs there.
  W.terminals = () => [agent("tb", b), agent("box/t1", "/srv/remote")];
  const ran = [], { exec } = W;
  W.exec = (cmd, args, opts) => { ran.push([cmd, args?.at(-1), opts?.on]); return opts?.on ? Promise.resolve({ code: 0, stdout: "", stderr: "" }) : exec(cmd, args, opts); };
  daemon.openDialog({ mode: "handoff", terminal: "box/t1" });
  const far = open({ ...W.opened.at(-1).props, overlay: "o2" });
  await until(() => !far.busy, "the preview is there");
  assert.deepEqual(ran.filter(([cmd]) => cmd === "sh"), [["sh", "/srv/remote", "box"]]);
});

test("Prompt Queue: when a terminal leaves the list its prompts stay, paused, and nothing is sent when it comes back", POSIX, async () => {
  const saved = () => JSON.parse(fs.readFileSync(path.join(W.appHome, "data/agent-orchestrator/queues.json"), "utf8")).byTerminal;
  const list = (...addresses) => addresses.map((address) => ({ address, title: `Claude ${address}`, created_ms: 1000, state: "live", status: person().status, program: { agent: true } }));
  const texts = (q) => q?.items.map((x) => x.text), state = (addr) => W.shared["agent-orchestrator.queues-state"].byTerminal[addr];
  person({ status: "working" });
  W.machines = [{ name: null, layout: "ready" }, { name: "box", layout: "ready" }];
  W.terminals = () => list("t1", "t2", "box/t1");
  open();
  const { now } = Date;
  let ahead = 0;
  // Several looks of the controller, and time enough between them to believe what they saw.
  const later = async () => { for (let i = 0; i < 2; i++) { ahead += 10_000; await new Promise((r) => setTimeout(r, 300)); } };
  try {
    W.shared["agent-orchestrator.queue-op"] = ["t1", "box/t1"].flatMap((terminal) => ["one", "two", "three"].map((text) => ({ kind: "enqueue", terminal, text })));
    await until(() => texts(state("box/t1"))?.length === 3, "queued");
    Date.now = () => now() + ahead;
    await later();
    // This computer's core restarts and the machine can't be reached: its terminals are not in the list. The other one was closed.
    W.machines[1].layout = "loading";
    W.terminals = () => list("t2");
    await later();
    assert.deepEqual([texts(state("t1")), texts(state("box/t1"))], [["one", "two", "three"], ["one", "two", "three"]]);
    assert.deepEqual([state("t1").gone, state("t1").paused], ["closed", true]);
    assert.deepEqual([state("box/t1").gone, state("box/t1").paused], ["", false], "nobody knows yet");
    W.machines[1].layout = "unavailable";
    await later();
    assert.deepEqual([texts(state("box/t1")), state("box/t1").gone, state("box/t1").paused], [["one", "two", "three"], "away", true]);
    await until(() => saved()["box/t1"].paused && saved().t1.goneAt, "it is in the file");
    assert.deepEqual([texts(saved().t1), texts(saved()["box/t1"])], [["one", "two", "three"], ["one", "two", "three"]]);
    assert.deepEqual(W.notes.map((n) => [n.title, n.body.split("：")[0]]), [["终端已关闭，3 条排队指令还在", "Claude t1"]], "one message, about the closed one");

    // It comes back idle: the prompts wait for the person.
    person({ status: "idle" });
    W.machines[1].layout = "ready";
    W.terminals = () => list("t2", "box/t1");
    await later();
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual([person().got, texts(state("box/t1")), state("box/t1").paused], [[], ["one", "two", "three"], true]);

    // The closed one's prompts can be given to another agent, which gets them.
    const dialog = open({ mode: "queue", overlay: "o1", terminal: "t2" });
    assert.ok(drawn(dialog).text.includes("Claude t1 · 已关闭 (3)"));
    drawn(dialog).click("ao-qt-t1");
    // Cleared by mistake: they come back as they were, and nobody is told a second time that it was closed.
    drawn(dialog).click("ao-q-clear");
    await later();
    assert.equal(state("t1"), undefined);
    drawn(dialog).click("ao-undo-ok");
    await later();
    assert.deepEqual([texts(state("t1")), state("t1").paused, W.notes.length], [["one", "two", "three"], true, 1]);
    assert.ok(drawn(dialog).text.includes("Claude t1 · 已关闭 (3)"));
    assert.ok(["one", "two", "three", "终端已关闭"].every((x) => drawn(dialog).text.includes(x)));
    drawn(dialog).click("ao-qm-t2");
    await until(() => person().got.length === 3, "t2 got them", 30000);
    assert.deepEqual(person().got, ["one", "two", "three"]);
    assert.equal(state("t1"), undefined);
    await until(() => !state("t2").inFlight, "the last one is over"); // its message would land in the next test
  } finally { Date.now = now; }
});

test("Prompt Queue: every agent can be picked, and adding an item says what happens to it without moving the button", POSIX, async () => {
  open();
  person({ status: "working" });
  const list = (n, agent) => Array.from({ length: n }, (_, i) => ({ address: `${agent ? "a" : "s"}${i}`, title: `${agent ? "Agent" : "Shell"} ${i}`, state: "live", status: agent ? "working" : "", program: { agent, shell: !agent } }));
  W.terminals = () => [...list(9, false), ...list(9, true)];
  const dialog = open({ mode: "queue", overlay: "o1", terminal: "s3" }), rows = () => dialog.render(cx).kids.length;
  assert.deepEqual(drawn(dialog).text.match(/(Agent|Shell) \d/g), ["Shell 3", ...Array.from({ length: 9 }, (_, i) => `Agent ${i}`)]);
  drawn(dialog).click("ao-qt-a8");
  drawn(dialog).click("ao-f-inQueueText"); // the padding inside its border is no part of the field
  assert.equal(W.focused, dialog.inQueueText);
  const before = rows(), add = (text) => { dialog.inQueueText.set_value(text); drawn(dialog).click("ao-q-enq"); };
  add("one");
  assert.match(drawn(dialog).text, /自动发送/);
  assert.equal(rows(), before);
  drawn(dialog).click("ao-q-pause");
  await until(() => W.shared["agent-orchestrator.queues-state"].byTerminal.a8?.paused, "paused");
  add("two");
  assert.match(drawn(dialog).text, /队列暂停中，恢复后才会发送/);
  assert.doesNotMatch(drawn(dialog).text, /自动发送/);
  await until(() => W.shared["agent-orchestrator.queues-state"].byTerminal.a8.items.length === 2, "both are there");
});

for (const platform of ["macos", "windows"]) {
  test(`Prompt Queue on ${platform}: "send now" puts one item into the running turn, and never behind text the person has not sent`, POSIX, async () => {
    W.platform = platform;
    person({ status: "working", draft: "half a thought", key: Date.now() - 3600_000 });
    open();
    const dialog = open({ mode: "queue", overlay: "o1", terminal: "t1" });
    W.shared["agent-orchestrator.queue-op"] = ["one", "two", "three"].map((text) => ({ kind: "enqueue", terminal: "t1", text }));
    await until(() => queued()?.items.length === 3, "queued");
    const texts = () => queued().items.map((x) => x.text), sendNow = (text) => drawn(dialog).click(`ao-qn-${queued().items.find((x) => x.text === text).id}`);
    const idle = () => until(() => !queued().inFlight && W.notes.length, "over");

    sendNow("two");
    await idle();
    assert.deepEqual([person().got, person().draft, texts(), queued().paused], [[], "half a thought", ["one", "two", "three"], false]);
    assert.match(W.notes.at(-1).body, /没发送的内容/);

    person({ draft: "" });
    W.shared["agent-orchestrator.queue-op"] = [{ kind: "pause", terminal: "t1", paused: true }];
    await until(() => queued().paused, "paused");
    W.notes = [];
    sendNow("two");
    await idle();
    assert.deepEqual([person().got, texts(), queued().paused], [["two"], ["one", "three"], true], "only that one, while the turn runs, and the queue is as it was");

    // A second click while it is on its way says nothing: it is not in the queue any more.
    W.notes = [];
    const [first] = queued().items;
    W.shared["agent-orchestrator.queue-op"] = [1, 2].map(() => ({ kind: "send-now", terminal: "t1", itemId: first.id }));
    await until(() => person().got.length === 2 && !queued().inFlight, "sent once");
    assert.deepEqual([person().got, W.notes.map((n) => n.title)], [["two", "one"], ["已发送"]]);

    // Its last turn failed: the person may ask it again.
    W.notes = [];
    person({ status: "error" });
    W.shared["agent-orchestrator.queue-op"] = [{ kind: "enqueue", terminal: "t1", text: "again" }];
    await until(() => queued().items.length === 2, "queued");
    sendNow("again");
    await idle();
    assert.deepEqual([person().got, texts()], [["two", "one", "again"], ["three"]]);

    // It asks something, or it has quit: the text would answer the question or run in the shell.
    for (const now of [{ status: "blocked" }, { status: "", runs: "zsh" }, { status: "idle", runs: "zsh" }]) {
      W.notes = [];
      person(now);
      W.shared["agent-orchestrator.queue-op"] = [{ kind: "send-now", terminal: "t1", itemId: queued().items[0].id }];
      await idle();
      assert.deepEqual([person().got.length, texts()], [3, ["three"]], JSON.stringify(now));
      assert.match(W.notes.at(-1).body, now.runs ? /Agent 已退出，现在是 zsh/ : /在等你确认/);
    }
  });
}

test("Prompt Queue: an item is changed in its place, waits while it is being changed, and the changed text is what goes out", POSIX, async () => {
  open();
  person({ status: "working" });
  const dialog = open({ mode: "queue", overlay: "o1", terminal: "t1" });
  W.shared["agent-orchestrator.queue-op"] = ["one", "two"].map((text) => ({ kind: "enqueue", terminal: "t1", text }));
  await until(() => queued()?.items.length === 2, "queued");
  const [one, two] = queued().items;
  drawn(dialog).click(`ao-qe-${one.id}`);
  assert.equal(dialog.inEdit.value(), "one");
  assert.deepEqual(dialog.inEdit.range, { start: 3, end: 3 }, "typing goes on behind the text");
  dialog.inEdit.set_value("one, but better");
  person({ status: "idle" }); // the turn ends in the middle of the sentence
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual([person().got, queued().items.length], [[], 2]);

  // Leaving asks first, and staying keeps the text and shows it, also after a look at another terminal.
  dialog.selectedTerminal = "t2";
  dialog.closeDialog(cx);
  assert.deepEqual([W.closed, dialog.inEdit.value()], [[], "one, but better"]);
  assert.ok(drawn(dialog).text.includes("有未保存的修改"));
  drawn(dialog).click("leave-stay");
  assert.ok(drawn(dialog).text.includes("one, but better"));
  drawn(dialog).click(`ao-qx-${one.id}`);
  assert.ok(drawn(dialog).text.includes("有未保存的修改"), "so does 取消");
  drawn(dialog).click("leave-stay");
  // Only one form is open at a time, so the question is about the text it would drop.
  dialog.mode = "profiles";
  drawn(dialog).click("ao-prof-new");
  assert.deepEqual([dialog.mode, dialog.editingProfileId, dialog.inEdit.value()], ["queue", null, "one, but better"]);
  assert.ok(drawn(dialog).text.includes("有未保存的修改"));
  drawn(dialog).click("leave-stay");
  drawn(dialog).click(`ao-qs-${one.id}`);
  await until(() => person().got.length === 2, "both go out", 30000);
  assert.deepEqual(person().got, ["one, but better", "two"]);

  // Deleted elsewhere while it was being changed: what was typed is not lost with it.
  person({ status: "working" });
  W.shared["agent-orchestrator.queue-op"] = [{ kind: "enqueue", terminal: "t1", text: "three" }];
  await until(() => queued()?.items.length === 1, "queued");
  const [three] = queued().items;
  drawn(dialog).click(`ao-qe-${three.id}`);
  dialog.inEdit.set_value("three and more");
  W.shared["agent-orchestrator.queue-op"] = [...W.shared["agent-orchestrator.queue-op"], { kind: "remove", terminal: "t1", itemId: three.id }];
  await until(() => !queued().items.length, "deleted");
  drawn(dialog);
  await until(() => !dialog.edit, "noticed");
  assert.equal(dialog.inQueueText.value(), "three and more");
  assert.match(drawn(dialog).text, /已经发出或删除/);
  // A dialog that goes without a question hands an open change to the next one.
  dialog.inQueueText.set_value("");
  W.shared["agent-orchestrator.queue-op"] = [{ kind: "enqueue", terminal: "t1", text: "four" }];
  await until(() => queued()?.items.length === 1, "queued");
  drawn(dialog).click(`ao-qe-${queued().items[0].id}`);
  dialog.inEdit.set_value("four and more");
  dialog.close();
  const next = open({ mode: "queue", overlay: "o2", terminal: "t1" });
  assert.equal(next.inQueueText.value(), "four and more");
  // Opened over an open dialog, the new one is there before the old one closes.
  const last = open({ mode: "queue", overlay: "o3", terminal: "t1" });
  drawn(last);
  last.inQueueText.set_value("five");
  next.close();
  drawn(last);
  await until(() => last.inQueueText.value() === "five\n\nfour and more", "both texts are in the dialog on the screen");
  // Text that nobody has picked up yet is not replaced by the text of the next dialog that closes.
  W.shared["agent-orchestrator.typed"] = { queue: "zero", note: "a note" };
  last.leaveTyped();
  assert.deepEqual(W.shared["agent-orchestrator.typed"], { queue: "five\n\nfour and more\n\nzero", note: "a note", task: "" });
  last.left = false;
  last.takeTyped();
  last.inQueueText.set_value("five\n\nfour and more");
  // Herdr calls close() seconds after a dialog has closed itself. The next one has the text by then, once.
  last.closeDialog(cx);
  assert.deepEqual(W.closed.slice(-1), ["o3"]);
  const quick = open({ mode: "queue", overlay: "o4", terminal: "t1" });
  assert.equal(quick.inQueueText.value(), "five\n\nfour and more");
  drawn(last);
  last.close();
  drawn(quick);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(quick.inQueueText.value(), "five\n\nfour and more");
});

const item = (id, text) => ({ id, text, createdAt: 1 });
const QUEUES = { v: 1, byTerminal: { t1: { items: [item("q-1", "old one"), item("q-2", "old two")], paused: true } } };
const PROFILES = { v: 1, defaultId: "mine", profiles: [{ id: "mine", name: "My profile", command: "claude", args: ["--model", "opus"], env: { A: "1" }, badge: "Claude" }] };
const cut = (data) => JSON.stringify(data, null, 2).slice(0, -20);

for (const [kind, good, dialog, own, damaged] of [
  ["queues", QUEUES, { mode: "queue", overlay: "o1", terminal: "t1" }, ["old one", "old two"], {
    "a hole in the list": JSON.stringify({ v: 1, byTerminal: { t1: { ...QUEUES.byTerminal.t1, items: [QUEUES.byTerminal.t1.items[0], null] } } }),
    "another key": JSON.stringify(QUEUES).replace("byTerminal", "byterminal"),
  }],
  ["profiles", PROFILES, { mode: "profiles", overlay: "o1" }, ["My profile"], {
    "a profile without a command": JSON.stringify({ ...PROFILES, profiles: [...PROFILES.profiles, { id: "x", name: "No command" }] }),
    "two with one id": JSON.stringify({ ...PROFILES, profiles: [...PROFILES.profiles, { ...PROFILES.profiles[0], name: "Twin" }] }),
  }],
]) {
  const op = { queues: { kind: "enqueue", terminal: "t1", text: "a new one" }, profiles: { kind: "profiles-save", store: { v: 1, defaultId: "n", profiles: [{ id: "n", name: "a new one", command: "codex" }] } } }[kind];
  const save = async () => { W.shared["agent-orchestrator.queue-op"] = [op]; await until(() => fs.existsSync(file()) && fs.readFileSync(file(), "utf8").includes("a new one"), "saved"); };
  const file = () => path.join(W.appHome, `data/agent-orchestrator/${kind}.json`);
  const aside = () => fs.readdirSync(path.dirname(file())).filter((n) => n.startsWith(`${kind}.json.damaged-`)).map((n) => path.join(path.dirname(file()), n));
  const start = async () => {
    for (const timer of W.timers.splice(0)) clearInterval(timer); // what is shared in the app outlives a restart
    open();
    await W.jobs.at(-2); // the load; the last job waits for commands
    const view = open(dialog);
    return () => drawn(view).text;
  };

  test(`${kind}.json: a damaged file is kept, named on the screen and never saved over`, async () => {
    let screen = await start();
    assert.deepEqual([aside(), W.notes], [[], []], "no file yet is a first run");
    for (const [what, text] of Object.entries({ "cut short": cut(good), "empty": "", "no json": `<<<<<<< HEAD\n${JSON.stringify(good)}`, "null": "null", "bytes": Buffer.from([0x7b, 0xff, 0xfe, 0x00]), ...damaged })) {
      fs.writeFileSync(file(), text);
      W.notes = [];
      screen = await start();
      assert.equal(aside().length, 1, `${what}: moved aside`);
      assert.ok(screen().includes(aside()[0]), `${what}: the dialog says where it is`);
      assert.ok(W.notes.some((n) => n.level === "warning" && n.body.includes(path.basename(aside()[0]))), `${what}: and so does a message`);
      await save();
      assert.deepEqual(fs.readFileSync(aside()[0]), Buffer.from(text), `${what}: it is as it was`);
      if (what === "a hole in the list") assert.ok(fs.readFileSync(file(), "utf8").includes("old one"), "what can be read stays in use");

      // Repaired and put back, everything is there again and nobody is told anything.
      fs.unlinkSync(aside()[0]);
      fs.writeFileSync(file(), JSON.stringify(good));
      W.notes = [];
      screen = await start();
      assert.ok(own.every((x) => screen().includes(x)) && !screen().includes("损坏") && !W.notes.length && !aside().length, `${what}: repaired`);
      fs.unlinkSync(file());
    }
  });

  test(`${kind}.json: damaged while the app runs, nothing of it is lost`, async () => {
    fs.writeFileSync(file(), JSON.stringify(good));
    const screen = await start();
    fs.writeFileSync(file(), cut(good));
    await save();
    assert.equal(fs.readFileSync(aside()[0], "utf8"), cut(good));
    assert.ok(screen().includes(aside()[0]));
    if (kind === "queues") assert.ok(own.every((x) => fs.readFileSync(file(), "utf8").includes(x)));
  });

  test(`${kind}.json: a file that can't be read at all is left alone, and the dialog says that nothing is saved`, { skip: (process.platform === "win32" || process.getuid() === 0) && "needs a file without read permission" }, async () => {
    fs.writeFileSync(file(), JSON.stringify(good));
    fs.chmodSync(file(), 0);
    const screen = await start();
    W.shared["agent-orchestrator.queue-op"] = [op];
    await until(() => !W.shared["agent-orchestrator.queue-op"].length, "taken");
    await Promise.all(W.jobs.filter((_, i) => i !== 1));
    assert.ok(screen().includes(file()) && screen().includes("不会保存"));
    fs.chmodSync(file(), 0o600);
    // Readable again: still not saved over with what was made up without it.
    W.shared["agent-orchestrator.queue-op"] = [op];
    await until(() => !W.shared["agent-orchestrator.queue-op"].length, "taken");
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(JSON.parse(fs.readFileSync(file(), "utf8")), good);
  });
}

test("Launch Profiles: arguments are the same after any number of edits and saves, and reach the agent as they are", async () => {
  const args = [
    "--append-system-prompt", "answer in Chinese, be brief", "", "it's", 'say "hi"', "C:\\Program Files\\x\\", "a\\ b", "\\", "'", '"', " edge ", "$(id) `id` $HOME", "*", "--x=", "中文 参数", "\u3000", "", "#1", "two\nlines\n",
    ...Array.from({ length: 60 }, (_, i) => Array.from({ length: i % 7 }, (_, k) => ` '"\\a$\`-\u00a0中`[(i * 7 + k * k * 3) % 10]).join("")),
  ];
  // As an earlier version saved it: the list is loaded as it is, never split again.
  fs.writeFileSync(path.join(W.appHome, "data/agent-orchestrator/profiles.json"), JSON.stringify({ v: 1, defaultId: "p", profiles: [{ id: "p", name: "Odd", command: "claude", args, env: {}, badge: "Claude" }] }, null, 2));
  open();
  await W.jobs[0];
  const saved = () => W.shared["agent-orchestrator.profiles"].profiles[0];
  assert.deepEqual(saved().args, args);
  for (let round = 1; round <= 5; round++) {
    const dialog = open({ mode: "profiles", overlay: "o1" });
    drawn(dialog).click("ao-pf-ed-p");
    dialog.inName.set_value(`Odd ${round}`);
    drawn(dialog).click("ao-prof-save");
    await until(() => saved().name === `Odd ${round}`, "saved");
    assert.deepEqual(saved().args, args, `round ${round}`);
  }
  // One more argument, typed the way a shell takes it.
  const dialog = open({ mode: "profiles", overlay: "o1" });
  drawn(dialog).click("ao-pf-ed-p");
  dialog.inArgs.set_value(`${dialog.inArgs.value()} --note "two words" ''`);
  drawn(dialog).click("ao-prof-save");
  drawn(dialog).click("ao-pf-run-p");
  assert.deepEqual(W.runs.at(-1)[1].argv, ["claude", ...args, "--note", "two words", ""]);
  assert.ok(drawn(dialog).text.includes("claude --append-system-prompt 'answer in Chinese, be brief' ''"), "the list shows where an argument ends");
});

test("Worktree of a pull request: the commit is the one of its own repository, and the space is on the machine the dialog was opened for", async () => {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(root), "pr ")), main = path.join(base, "app");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git(base, "init", "-q", "-b", "main", main); git(main, "commit", "-q", "--allow-empty", "-m", "base");
  // My fork is origin and the project is upstream. Both have a #42.
  for (const [remote, owner] of [["origin", "me"], ["upstream", "org"]]) {
    const bare = path.join(base, owner, "app.git");
    git(base, "init", "-q", "--bare", bare); git(main, "remote", "add", remote, bare);
    git(main, "commit", "-q", "--allow-empty", "-m", `42 of ${owner}`); git(main, "push", "-q", remote, "HEAD:refs/pull/42/head"); git(main, "reset", "-q", "--hard", "HEAD~1");
  }
  // Another machine's space is on the screen.
  W.spaces = [{ id: "far", active: true, folder: "/srv/far", machine: "box", tabs: [] }];
  const daemon = open();
  const at = async (props) => {
    W.runs = []; W.notes = [];
    const seen = [], { exec } = W;
    W.exec = (cmd, args, opts) => { if (cmd === "git") seen.push(opts.on ?? null); return exec(cmd, args, opts); };
    const view = open({ mode: "worktree-create", overlay: "o1", folder: main, on: null, prNumber: 42, forgeKind: "github", ...props });
    await until(() => view.wtMain, "the repository is read");
    const says = drawn(view).text;
    drawn(view).click("ao-wt-create-go"); view.createWorktree(cx); // twice, as a double click does
    await until(() => !view.busy, "made");
    if (!view.error) await until(() => W.runs.length > 1, "the agent starts");
    const made = W.runs[0]?.[1];
    W.exec = exec;
    return { says, made, tab: W.runs[1]?.[1], error: view.error, on: [...new Set(seen)], head: made && git(made.folder, "log", "-1", "--format=%s"), branch: made && git(made.folder, "branch", "--show-current") };
  };
  const theirs = await at({ prRemote: "upstream", prRepo: "org/app" });
  assert.deepEqual([theirs.error, theirs.head, theirs.branch], [null, "42 of org", "pr-42-upstream"]);
  assert.ok(theirs.says.includes("upstream · org/app"), "the dialog says where it comes from");
  const mine = await at({ prRemote: "origin", prRepo: "ME/App" });
  assert.deepEqual([mine.error, mine.head, mine.branch], [null, "42 of me", "pr-42"], "the same number in another repository is another branch and folder");
  assert.notEqual(mine.made.folder, theirs.made.folder);
  assert.deepEqual([mine.on, mine.made.machine], [[null], ""], "this computer, whatever machine is on the screen");
  assert.deepEqual([W.runs.length, mine.tab.folder, mine.tab.argv], [2, mine.made.folder, ["claude"]], "one space, and one agent that starts in the worktree");
  assert.equal(W.spaces.find((s) => s.id === mine.tab.space)?.folder, mine.made.folder);

  const box = await at({ on: "box", prNumber: undefined, branch: "feat/far" });
  assert.deepEqual([box.error, box.on, box.made.machine], [null, ["box"], "box"]);

  // The remote leads somewhere else since the pull request was listed.
  git(main, "remote", "set-url", "upstream", path.join(base, "me", "app.git"));
  const moved = await at({ prRemote: "upstream", prRepo: "org/app" });
  assert.deepEqual([moved.made, W.runs], [undefined, []]);
  assert.match(moved.error, /upstream 已经不是 org\/app/);
  await until(() => !W.shared["agent-orchestrator.worktrees"].runs.some((r) => r.error), "it is not in the list: the dialog still has what was typed");
  daemon.close();
});

/** A repository with an untracked .env, a controller, and a way to make a worktree in the dialog. */
async function repo() {
  const main = path.join(fs.mkdtempSync(path.join(fs.realpathSync(root), "it's ")), "app");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git(root, "init", "-q", "-b", "main", main); fs.mkdirSync(path.join(main, "src")); fs.writeFileSync(path.join(main, "src/a.js"), "1\n");
  git(main, "add", "."); git(main, "commit", "-q", "-m", "base"); fs.writeFileSync(path.join(main, ".env"), "KEY=1\n");
  const dialog = async (props) => {
    const view = open({ mode: "worktree-create", overlay: "o1", folder: main, on: null, ...props });
    await until(() => view.wtMain, "the repository is read");
    return view;
  };
  return {
    main, git, dialog,
    make: async (branch, setup, props) => {
      const view = await dialog(props);
      view.inWtBranch.set_value(branch);
      if (setup !== undefined) view.inSetup.set_value(setup);
      drawn(view).click("ao-wt-create-go");
      await until(() => !view.busy, "made");
      return `${main}-wt-${branch}`;
    },
  };
}
const worktrees = () => W.shared["agent-orchestrator.worktrees"].runs;
const agents = () => W.runs.filter(([, a]) => a.argv?.[0] === "claude").map(([, a]) => a);

test("Setup command: it runs in the new worktree's own terminal, knows the main checkout, and the agent starts when it is through", POSIX, async () => {
  open();
  const r = await repo();
  const at = await r.make("feat-a", 'sleep 0.6; cp "$MAIN_REPO/.env" .');
  assert.deepEqual(agents(), [], "not before");
  await until(() => agents().length, "the agent starts");
  assert.ok(agents()[0].there.includes(".env"), "and finds the file");
  assert.deepEqual(W.runs.map(([name, a]) => [name, a.folder]), [["space.new", at], ["tab.new", at]], "the space has one terminal for it and one for the agent");
  assert.equal(agents()[0].focus, false, "the person is somewhere else by now");
  await until(() => worktrees()[0].step === "done", "done");

  // It is kept for this repository on this machine, from any of its folders, and nobody else gets it.
  const kept = async (props) => (await r.dialog(props)).inSetup.value();
  assert.deepEqual([await kept({ folder: path.join(r.main, "src") }), await kept({ folder: at }), await kept({ on: "box" })], ['sleep 0.6; cp "$MAIN_REPO/.env" .', 'sleep 0.6; cp "$MAIN_REPO/.env" .', ""]);
  // What is typed is kept when nothing is made.
  const view = await r.dialog({ on: "box" });
  view.inSetup.set_value("make deps"); view.leaveTyped();
  await until(() => W.shared["agent-orchestrator.worktrees"].setups[JSON.stringify(["box", r.main])] === "make deps", "kept");
  await until(() => fs.readFileSync(path.join(W.appHome, "data/agent-orchestrator/worktrees.json"), "utf8").includes("make deps"), "also on the disk");
});

test("Setup command: when it fails no agent starts, the worktree stays, and it can run again or be passed over", POSIX, async () => {
  open();
  const r = await repo();
  const at = await r.make("feat-b", "echo no such thing\nfalse\ntouch behind");
  await until(() => worktrees()[0].error, "it says so");
  assert.deepEqual([agents(), fs.existsSync(path.join(at, "src/a.js")), fs.existsSync(path.join(at, "behind"))], [[], true, false], "nothing ran behind the line that failed");
  const note = W.notes.at(-1);
  assert.match(`${note.title} ${note.body}`, /Agent 没有启动.*feat-b.*退出码 1/s);
  assert.deepEqual(note.action, { name: "agent-orchestrator.worktree-runs" });

  const list = open({ mode: "worktree-runs", overlay: "o2" }), id = worktrees()[0].id;
  assert.match(drawn(list).text, /feat-b · Claude Code[\s\S]*重新运行[\s\S]*直接启动 Agent[\s\S]*打开输出[\s\S]*退出码 1/);
  // Corrected and run again, with a double click: once more, and one agent.
  const fix = await r.dialog(); fix.inSetup.set_value("touch behind"); fix.leaveTyped();
  const again = drawn(list); again.click(`ao-wr-again-${id}`); again.click(`ao-wr-again-${id}`);
  await until(() => worktrees()[0].step === "done", "done");
  assert.deepEqual([agents().length, W.runs.length, agents()[0].there.includes("behind")], [1, 3, true]);

  // Passed over.
  await r.make("feat-c", "exit 9");
  await until(() => worktrees()[1].error, "it says so");
  drawn(list).click(`ao-wr-skip-${worktrees()[1].id}`);
  await until(() => worktrees()[1].step === "done", "done");
  assert.deepEqual([agents().length, agents()[1].folder], [2, `${r.main}-wt-feat-c`]);

  // Closed while it runs.
  await r.make("feat-d", "sleep 30");
  await until(() => worktrees()[2].terminal, "it runs");
  W.herdr.at(-1).child.kill(); W.herdr.pop();
  await until(() => worktrees()[2].error, "it says so");
  assert.match(worktrees()[2].error, /终端被关闭/);
  assert.equal(agents().length, 2);
});

test("Setup command: a restart of the app goes on waiting, and starts nothing twice", POSIX, async () => {
  const first = open(), r = await repo();
  await r.make("feat-e", "sleep 1.5; touch ready");
  await until(() => worktrees()[0].terminal, "it runs");
  const file = path.join(W.appHome, "data/agent-orchestrator/worktrees.json"), saved = () => JSON.parse(fs.readFileSync(file, "utf8"));
  await until(() => saved().runs[0].terminal && !saved().runs[0].doing, "written down");
  first.worktrees.store.runs = []; // as if the app had gone
  const text = fs.readFileSync(file, "utf8"), before = W.runs.length;
  await new Promise((done) => setTimeout(done, 500)); fs.writeFileSync(file, text);
  const second = open();
  await until(() => W.notes.some((n) => n.level === "success"), "done");
  await new Promise((done) => setTimeout(done, 100)); await second.saving.worktrees;
  assert.deepEqual([W.runs.length - before, agents().length, agents()[0].there.includes("ready")], [1, 1, true]);

  // It closed as the agent was on its way: nobody knows, so the person is asked.
  const lost = saved(); Object.assign(lost.runs[0], { step: "agent", doing: true }); fs.writeFileSync(file, JSON.stringify(lost));
  const now = W.runs.length; open();
  await until(() => worktrees()[0].error, "it says so");
  assert.match(worktrees()[0].error, /不知道做完没有/);
  assert.equal(W.runs.length, now);
});

const PWSH = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;
test("Setup command on Windows: PowerShell runs it, and stops at the first statement that fails", { skip: !PWSH && "no pwsh here" }, async () => {
  fs.mkdirSync(path.join(root, "ps"), { recursive: true });
  if (process.platform !== "win32") fs.writeFileSync(path.join(root, "ps/powershell.exe"), '#!/bin/sh\nexec pwsh "$@"\n', { mode: 0o755 });
  W.platform = "windows";
  open();
  const r = await repo();
  await r.make("feat-w", 'Copy-Item "$env:MAIN_REPO/.env" .\ngit --version');
  await until(() => worktrees()[0].step === "done" || worktrees()[0].error, "over", 30000);
  assert.deepEqual([worktrees()[0].error, agents()[0]?.there.includes(".env")], [undefined, true]);
  assert.deepEqual(W.runs[0][1].argv.slice(0, 5), ["powershell.exe", "-NoLogo", "-NoProfile", "-NoExit", "-Command"], "the terminal stays with its output");
  for (const [i, bad] of ["git no-such-command\ngit --version", "Copy-Item nowhere x\ngit --version", "exit 4", "echo 'open"].entries()) {
    await r.make(`feat-x${i}`, bad);
    await until(() => worktrees()[i + 1].error, bad, 30000);
    assert.match(worktrees()[i + 1].error, /退出码 [1-9]/);
  }
  assert.equal(agents().length, 1);
});

/** Picks these profiles for the same task, as a person does, and creates. */
async function together(view, branch, task, commands = ["claude", "codex", "gemini"]) {
  view.inWtBranch.set_value(branch);
  drawn(view).click("ao-wt-many");
  const ids = commands.map((c) => view.profilesStore.profiles.find((p) => p.command === c)?.id);
  for (const id of ids) if (!view.wtMany.includes(id)) drawn(view).click(`ao-wp-${id}`);
  view.inTask.set_value(task);
  drawn(view).click("ao-wt-create-go"); view.createWorktree(cx); // twice, as a double click does
}
const taskOf = (run) => W.shared["agent-orchestrator.queues-state"].byTerminal[run.agent]?.items.map((x) => x.text);

test("One task for several agents: each has a branch, a worktree and a space from the same commit, and gets the task once", POSIX, async () => {
  open();
  const r = await repo(), names = () => open({ mode: "worktree-create", overlay: "o1" }).profilesStore.profiles.map((p) => p.command);
  const three = names().filter((c, i, all) => all.indexOf(c) === i).slice(0, 3);
  assert.equal(three.length, 3);
  r.git(r.main, "branch", "feat/base"); r.git(r.main, "commit", "-q", "--allow-empty", "-m", "later on main");
  const view = await r.dialog();
  await together(view, "feat/base", "Do it.\nIn two lines.", three);
  assert.match(drawn(view).text, /正在创建 Worktree，还剩|正在创建 Worktree:/);
  await until(() => worktrees().length && worktrees().every((x) => x.step === "done"), "all are through");
  const runs = worktrees(), base = r.git(r.main, "rev-parse", "feat/base");
  assert.equal(runs.length, 3);
  for (const run of runs) assert.deepEqual([r.git(run.path, "rev-parse", "HEAD"), r.git(run.path, "branch", "--show-current"), taskOf(run)], [base, run.branch, ["Do it.\nIn two lines."]]);
  assert.equal(new Set(runs.flatMap((x) => [x.branch, x.path, x.space, x.agent])).size, 12, "nothing is shared");
  assert.ok(runs.every((x) => x.branch.startsWith("feat/base-")));
  assert.deepEqual(W.runs.filter(([n]) => n === "space.new").map(([, a]) => a.focus), [undefined, false, false], "one space comes to the front");
  await until(() => !view.busy && W.notes.length, "the dialog knows, and the person is told");
  assert.equal(W.notes.filter((n) => /都拿到了任务/.test(n.title)).length, 1, JSON.stringify(W.notes));
  assert.deepEqual([W.closed, view.inTask.value()], [["o1"], ""], "the dialog is closed, and has nothing to leave");
  assert.match(drawn(open({ mode: "worktree-runs", overlay: "o2" })).text, /任务在排队/);
});

test("One task for several agents: when one fails the others go on, the message names it, and it can go on from the list", POSIX, async () => {
  open();
  const r = await repo(), commands = open({ mode: "worktree-create", overlay: "o1" }).profilesStore.profiles.map((p) => p.command).filter((c, i, all) => all.indexOf(c) === i).slice(0, 3);
  const first = await r.dialog();
  // Its folder is taken by something else.
  const { profilesStore: { profiles } } = first, second = profiles.find((p) => p.command === commands[1]);
  const { branchEnds } = await import("../overlay/mods/agent-orchestrator/worktree-core.js");
  const picked = commands.map((c) => profiles.find((p) => p.command === c)), ends = branchEnds(resolveOrder(first).filter((p) => picked.includes(p)).map((p) => p.name));
  const blocked = `${r.main}-wt-x${ends[resolveOrder(first).filter((p) => picked.includes(p)).indexOf(second)]}`;
  fs.mkdirSync(blocked); fs.writeFileSync(path.join(blocked, "mine"), "keep");
  first.inSetup.set_value("sleep 0.6");
  await together(first, "x", "the task", commands);
  await until(() => worktrees().filter((x) => x.step === "done").length === 2 && worktrees().some((x) => x.error), "two are through, one has failed");
  const lost = worktrees().find((x) => x.error);
  assert.deepEqual([lost.name, lost.task, fs.readFileSync(path.join(blocked, "mine"), "utf8")], [second.name, "the task", "keep"]);
  await until(() => W.notes.some((n) => n.title === "3 个 Agent 里有 1 个没拿到任务" && n.body.includes(`没成：${second.name}`)), "the message names it");
  assert.match(lost.error, /^fatal: /, "the reason comes first");
  assert.deepEqual(W.notes.filter((n) => n.level === "warning").map((n) => n.title), ["1 个 Worktree 没有建好，其他的继续", "3 个 Agent 里有 1 个没拿到任务"], "said at once, and when all are through");
  fs.rmSync(blocked, { recursive: true });
  drawn(open({ mode: "worktree-runs", overlay: "o2" })).click(`ao-wr-again-${lost.id}`);
  await until(() => worktrees().every((x) => x.step === "done"), "it goes on");
  assert.deepEqual([taskOf(worktrees().find((x) => x.id === lost.id)), new Set(worktrees().map((x) => r.git(x.path, "rev-parse", "HEAD"))).size], [["the task"], 1]);

  // An older branch with that name is not taken for this task. Nothing was made, so the dialog keeps the text.
  const again = await r.dialog();
  r.git(worktrees()[0].path, "commit", "-q", "--allow-empty", "-m", "work"); r.git(worktrees()[1].path, "commit", "-q", "--allow-empty", "-m", "work"); r.git(worktrees()[2].path, "commit", "-q", "--allow-empty", "-m", "work");
  await together(again, "x", "another task", commands);
  await until(() => !again.busy, "refused");
  assert.match(again.error, /已经有别的提交/);
  await until(() => worktrees().length === 3, "no records of what was not made");
  assert.deepEqual(W.notes.filter((n) => n.level === "warning").slice(2).map((n) => n.title), ["没有一个 Agent 拿到任务"], "one message for all of them");
  assert.equal(again.inTask.value(), "another task");
  again.leaveTyped();
  const next = await r.dialog();
  drawn(next); await until(() => next.inTask.value() === "another task", "the text is there in the next dialog");
  assert.match(drawn(next).text, /✓ 同一任务给多个 Agent/, "and can be seen");
});

test("Worktree: a try again after git was killed in the checkout finishes it, and touches nothing that is there", POSIX, async () => {
  open();
  const r = await repo();
  for (const f of ["b.js", "deep/c.js", "d.js"]) { fs.mkdirSync(path.dirname(path.join(r.main, f)), { recursive: true }); fs.writeFileSync(path.join(r.main, f), `all of ${f}\n`); }
  r.git(r.main, "add", "b.js", "deep", "d.js"); r.git(r.main, "commit", "-qm", "more");
  const { exec } = W, dirOf = (at) => r.git(at, "rev-parse", "--absolute-git-dir");
  const two = [...new Set((await r.dialog()).profilesStore.profiles.map((p) => p.command))].slice(0, 2);
  /** git is killed: it writes its index last, and leaves what it had locked. */
  const cut = (damage) => { W.exec = async (cmd, args, opts) => { const done = await exec(cmd, args, opts); if (!args?.includes("worktree") || !args.includes("add")) return done; W.exec = exec; damage(args.find((a) => a.startsWith(`${r.main}-wt-`))); return { code: 137, stdout: "", stderr: "Killed" }; }; };
  const half = (at) => { const dir = dirOf(at); fs.renameSync(path.join(dir, "index"), path.join(dir, "index.lock")); fs.writeFileSync(path.join(dir, "locked"), "initializing\n"); fs.rmSync(path.join(at, "deep"), { recursive: true }); };
  const again = async (branch, damage, ...clicks) => {
    cut(damage);
    await together(await r.dialog(), branch, "the task", two);
    await until(() => worktrees().filter((x) => x.branch.startsWith(branch) && (x.error || x.step === "done")).length === 2, "one is killed, the other one is through");
    const { id } = worktrees().find((x) => x.error), run = () => worktrees().find((x) => x.id === id);
    for (const wanted of clicks) {
      drawn(open({ mode: "worktree-runs", overlay: "o2" })).click(`ao-wr-again-${run().id}`);
      await until(() => (wanted ? wanted.test(run().error) : run().step === "done"), `${branch}: ${wanted ?? "done"}: ${run().error}`);
      if (wanted) assert.ok(!run().agent, "no agent in half a worktree");
    }
    return run();
  };
  let run = await again("cut", half, null);
  assert.deepEqual([r.git(run.path, "status", "--porcelain"), fs.readFileSync(path.join(run.path, "deep/c.js"), "utf8"), taskOf(run)], ["", "all of deep/c.js\n", ["the task"]]);
  assert.deepEqual(fs.readdirSync(dirOf(run.path)).filter((f) => /lock|herdr/.test(f)), [], "nothing is left of it, or git could not remove it");

  // One file is half written, and somebody has put another one there.
  run = await again("torn", (at) => { half(at); fs.writeFileSync(path.join(at, "b.js"), "all o"); fs.writeFileSync(path.join(at, "mine"), "keep"); }, /b\.js 和提交里的不一样/, null);
  assert.deepEqual([r.git(run.path, "status", "--porcelain").split("\n").map((l) => l.trim()), fs.readFileSync(path.join(run.path, "b.js"), "utf8"), fs.readFileSync(path.join(run.path, "mine"), "utf8")], [["M b.js", "?? mine"], "all o", "keep"]);

  // The checkout was through: what is missing or changed there now is somebody's work.
  run = await again("whole", (at) => { fs.rmSync(path.join(at, "d.js")); fs.writeFileSync(path.join(at, "b.js"), "work"); }, null);
  assert.deepEqual([fs.existsSync(path.join(run.path, "d.js")), fs.readFileSync(path.join(run.path, "b.js"), "utf8")], [false, "work"]);
});
const resolveOrder = (view) => { const all = view.profilesStore.profiles, d = all.find((p) => p.id === view.profilesStore.defaultId) ?? all[0]; return [d, ...all.filter((p) => p !== d && !p.builtin), ...all.filter((p) => p !== d && p.builtin)]; };

test("One task for several agents: one that failed can go off the list while the next is made, and the dialog still ends", POSIX, async () => {
  open();
  const r = await repo(), { exec } = W;
  let go, adds = 0; const held = new Promise((done) => { go = done; });
  W.exec = async (cmd, args, opts) => {
    if (cmd !== "git" || !args.includes("add")) return exec(cmd, args, opts);
    if (++adds === 1) return { code: 128, stdout: "", stderr: "fatal: no room" };
    await held;
    return exec(cmd, args, opts);
  };
  const view = await r.dialog(), commands = view.profilesStore.profiles.map((p) => p.command).filter((c, i, all) => all.indexOf(c) === i).slice(0, 2);
  await together(view, "z", "the task", commands);
  await until(() => adds === 2, "the second is under way");
  view.mode = "worktree-runs"; // the pill in the same dialog
  drawn(view).click(`ao-wr-gone-${worktrees().find((x) => x.error).id}`);
  await until(() => worktrees().length === 1, "it is off the list");
  go();
  await until(() => !view.busy, "the dialog ends");
  assert.deepEqual(W.closed, ["o1"]);
  await until(() => worktrees()[0].step === "done", "the other one is through");
});

test("One task for several agents: the comparison has what nobody has committed, and leaves the worktrees as they are", POSIX, async () => {
  open();
  const r = await repo(), commands = open({ mode: "worktree-create", overlay: "o1" }).profilesStore.profiles.map((p) => p.command).filter((c, i, all) => all.indexOf(c) === i).slice(0, 2);
  await together(await r.dialog(), "y", "the task", commands);
  await until(() => worktrees().length === 2 && worktrees().every((x) => x.step === "done"), "both are through");
  const [one, two] = worktrees();
  W.at = { tab: "tab-9", pane: "p9" }; W.panes = [{ tab: "tab-9", pane: "p9", terminal: "t1" }];
  const compare = async (wt, other) => {
    const list = open({ mode: "worktree-runs", overlay: "o3" });
    W.shared["git-diff.open"] = null; W.runs = [];
    drawn(list).click(`ao-wr-cmp-${wt.id}-${other?.id ?? "from"}`);
    await until(() => !list.busy, "compared");
    assert.equal(list.error, null);
    return { said: list.statusMsg, ask: W.shared["git-diff.open"], ran: W.runs.map(([n, a]) => [n, a.mod, a.props]) };
  };
  assert.match((await compare(one, null)).said, /还没有改动/);
  assert.match((await compare(one, two)).said, /完全一样/);
  // One has committed, added and left things; the other has only begun.
  fs.writeFileSync(path.join(one.path, "src/a.js"), "2\n"); r.git(one.path, "commit", "-qam", "work");
  fs.writeFileSync(path.join(one.path, "added.js"), "a\n"); r.git(one.path, "add", "added.js"); fs.writeFileSync(path.join(one.path, "new 文件.js"), "n\n");
  fs.writeFileSync(path.join(two.path, "src/a.js"), "3\n");
  const state = () => [one, two].map((x) => r.git(x.path, "status", "--porcelain=v2", "--branch"));
  const before = state(), got = await compare(one, two), { from, to, title } = got.ask.source;
  assert.deepEqual([got.ran, got.ask.tab, got.ask.root, title], [[["pane.split", "git-diff", { tab: "tab-9" }]], "tab-9", one.path, `${two.name} → ${one.name}`]);
  assert.deepEqual(r.git(got.ask.root, "-c", "core.quotepath=false", "diff", "--name-status", from, to).split("\n"), ["A\tadded.js", "A\tnew 文件.js", "M\tsrc/a.js"]);
  assert.deepEqual([r.git(one.path, "show", `${from}:src/a.js`), r.git(one.path, "show", `${to}:src/a.js`)], ["3", "2"]);
  assert.deepEqual(state(), before);
  // One that is gone is said, and nothing opens.
  fs.rmSync(two.path, { recursive: true });
  const list = open({ mode: "worktree-runs", overlay: "o3" });
  W.runs = []; drawn(list).click(`ao-wr-cmp-${one.id}-${two.id}`);
  await until(() => list.error, "said");
  assert.deepEqual(W.runs, []);
});

test("An agent's start on Windows: its arguments arrive as the person wrote them", { skip: !PWSH && "no pwsh here" }, async () => {
  const { buildLaunchArgv } = await import("../overlay/mods/agent-orchestrator/profiles-core.js");
  const show = path.join(fs.mkdtempSync(path.join(root, "show-")), "show args.cjs"), args = ['{"a": "b c"}', 'say "hi" to it\'s', 'model="high"', 'C:\\x\\"q', "plain"];
  fs.writeFileSync(show, "console.log(JSON.stringify(process.argv.slice(2)))");
  const [cmd, ...ps] = buildLaunchArgv({ id: "a", name: "A", command: process.execPath, args: [show, ...args], env: { A: "1" } }, { platform: "windows" });
  assert.equal(cmd, "powershell.exe");
  // PowerShell 7 can still hand arguments on as Windows PowerShell does.
  const r = spawnSync("pwsh", [...ps.slice(0, -1), `$PSNativeCommandArgumentPassing='Legacy'; ${ps.at(-1)}`], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(r.stdout), args, r.stderr);
});

test("Snapshot on Windows: PowerShell reads the same, and leaves the index alone", { skip: !PWSH && "no pwsh here" }, async () => {
  const { snapshot } = await import("../overlay/mods/agent-orchestrator/snapshot.js");
  const r = await repo(), { exec } = W;
  fs.writeFileSync(path.join(r.main, "new 文件.js"), "n\n"); fs.writeFileSync(path.join(r.main, "src/a.js"), "2\n");
  const posix = await snapshot(r.main, null), before = r.git(r.main, "status", "--porcelain=v2");
  W.platform = "windows";
  W.exec = (cmd, args, opts) => { assert.equal(cmd, "powershell.exe"); return exec("pwsh", args, opts); };
  const win = await snapshot(r.main, null);
  assert.equal(r.git(r.main, "rev-parse", `${win}^{tree}`), r.git(r.main, "rev-parse", `${posix}^{tree}`));
  assert.equal(r.git(r.main, "status", "--porcelain=v2"), before);
  r.git(r.main, "add", "-A"); r.git(r.main, "commit", "-qm", "all");
  assert.equal(await snapshot(r.main, null), r.git(r.main, "rev-parse", "HEAD"), "nothing else to keep");
});

for (const windows of [false, true]) test(`Snapshot${windows ? " on Windows" : ""}: it has a change made in the same second as the last add, and runs no hook`, { skip: windows ? !PWSH && "no pwsh here" : POSIX.skip }, async () => {
  const { snapshot } = await import("../overlay/mods/agent-orchestrator/snapshot.js");
  const r = await repo(), { exec } = W, hook = path.join(r.main, ".git/hooks/post-index-change"), ran = path.join(r.main, ".git/hook-ran"), one = path.join(r.main, "one.txt");
  if (windows) { W.platform = "windows"; W.exec = (_cmd, args, opts) => exec("pwsh", args, opts); }
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  const got = [];
  for (let i = 0; i < 3; i++) {
    fs.rmSync(hook, { force: true });
    await new Promise((done) => setTimeout(done, 1010 - Date.now() % 1000)); // a second begins
    fs.writeFileSync(one, "aaaa");
    r.git(r.main, "add", "one.txt");
    fs.writeFileSync(one, "bbbb");
    fs.writeFileSync(hook, `#!/bin/sh\ntouch "${ran}"\n`, { mode: 0o755 });
    await new Promise((done) => setTimeout(done, 1010 - Date.now() % 1000)); // the copy of the index is newer than both
    got.push(r.git(r.main, "show", `${await snapshot(r.main, null)}:one.txt`));
  }
  assert.deepEqual([got, fs.existsSync(ran)], [Array(3).fill("bbbb"), false]);
});

test("Worktree: a clean-up asked for on this computer never runs on the machine whose space is on the screen", async () => {
  W.spaces = [{ id: "far", active: true, folder: "/srv/far", machine: "box", tabs: [] }];
  const real = W.exec, away = [];
  W.exec = (cmd, args, opts) => { away.push(opts.on ?? null); return real(cmd, args, opts); };
  const w = await worktree({ on: null });
  await w.press("ao-wt-rm");
  assert.equal(w.left().folder, false);
  assert.deepEqual([...new Set(away)], [null]);
});

/** A repository with a worktree on the branch feat/x that has `own` commits only it has, and the dialog that cleans it up. */
async function worktree({ own = [], bare = false, prepare = () => {}, folder = "", ...props } = {}) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(root), "wt ")), main = path.join(base, "main"), at = path.join(base, "main-wt-x");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, HOME: homeDir, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  const commit = (cwd, text) => git(cwd, "commit", "-q", "--allow-empty", "-m", text);
  git(base, "init", "-q", "-b", "main", main); commit(main, "base"); git(main, "branch", "dev");
  let repo = main;
  if (bare) { repo = path.join(base, "bare.git"); git(base, "clone", "-q", "--bare", main, repo); }
  git(repo, "worktree", "add", "-q", "-b", "feat/x", at);
  for (const text of own) commit(at, text);
  prepare({ git, commit, main, repo, at, base });
  fs.mkdirSync(path.join(at, folder), { recursive: true });
  const view = open({ mode: "worktree-close", overlay: "o1", space: "sp-1", folder: path.join(at, folder), ...props });
  await until(() => view.wtInspect && !view.busy, "looked at");
  return {
    view, git, commit, at, repo,
    says: () => drawn(view).text,
    press: async (...ids) => { for (const id of ids) drawn(view).click(id); await until(() => !view.busy, "done"); },
    left: () => ({ folder: fs.existsSync(at), branch: git(repo, "branch", "--list", "feat/x") !== "", space: !W.runs.some(([name, args]) => name === "space.close" && args.id === "sp-1") }),
  };
}
const GONE = { folder: false, branch: false, space: false };

test("Worktree: the ticked branch is deleted with the folder and the space closes, wherever the main folder is", async () => {
  for (const [what, how] of Object.entries({
    "main folder on main": {},
    "main folder on a branch without the work": { prepare: ({ git, commit, main, at }) => { commit(at, "merged"); git(main, "merge", "-q", "feat/x"); git(main, "checkout", "-q", "dev"); } },
    "a bare repository": { bare: true, prepare: () => fs.writeFileSync(path.join(homeDir, ".gitconfig"), "[safe]\n\tbareRepository = explicit\n") },
    "opened from a folder inside": { folder: "deep/er" },
    "on Windows": { platform: "windows" },
    "on another machine": { on: "box" },
  })) {
    W.platform = how.platform ?? "macos"; W.runs = []; W.notes = [];
    const real = W.exec, away = [];
    W.exec = (cmd, args, opts) => { away.push(opts.on ?? null); if (args.includes("remove")) assert.ok(opts.timeout >= 600000, "a large folder has the time it needs: cut off, half of it is left"); return real(cmd, args, opts); };
    const w = await worktree(how);
    assert.ok(w.says().includes("分支已合并"), what);
    await w.press("ao-wt-delbr", "ao-wt-rm");
    W.exec = real; fs.rmSync(path.join(homeDir, ".gitconfig"), { force: true });
    assert.deepEqual([w.left(), w.view.error, W.closed.at(-1)], [GONE, null, "o1"], what);
    assert.equal(W.runs.at(-1)[2], W.closed.length, "the dialog is closed first, so that Herdr's own question has the keyboard");
    assert.deepEqual(W.notes.map((n) => n.level), ["success"], what);
    assert.ok(away.every((on) => on === (how.on ?? null)), what);
  }
  // Not ticked, the branch stays, and nobody is asked for its commits.
  W.runs = [];
  const w = await worktree({ own: ["mine"] });
  assert.ok(w.says().includes("✓ 工作区干净"));
  await w.press("ao-wt-rm");
  assert.deepEqual(w.left(), { ...GONE, branch: true });
});

test("Worktree: deleting a branch that has commits of its own names them, asks for the force tick, and asks again for new ones", async () => {
  const w = await worktree({ own: ["first of mine", "second of mine"] });
  assert.ok(!w.says().includes("first of mine"));
  await w.press("ao-wt-delbr");
  for (const text of ["first of mine", "second of mine", "永久删除 2 项"]) assert.ok(w.says().includes(text), `${text}: ${w.says()}`);
  assert.ok(!w.says().includes("✓ 工作区干净"));
  assert.throws(() => drawn(w.view).click("ao-wt-rm"), /can be clicked/);
  await w.press("ao-wt-force");
  w.commit(w.at, "third, made meanwhile");
  await w.press("ao-wt-rm");
  assert.deepEqual(w.left(), { folder: true, branch: true, space: true }, "what was not shown is not deleted");
  assert.ok(w.says().includes("third, made meanwhile"));
  await w.press("ao-wt-rm");
  assert.deepEqual([w.left(), w.view.error], [GONE, null]);

  // Merged when the dialog opened, and one commit more now: that one is not lost without the force tick.
  W.runs = [];
  const m = await worktree();
  await m.press("ao-wt-delbr");
  m.commit(m.at, "made meanwhile");
  await m.press("ao-wt-rm");
  assert.ok(m.says().includes("made meanwhile") && !m.says().includes("分支已合并"));
  assert.throws(() => drawn(m.view).click("ao-wt-rm"), /can be clicked/);
  assert.deepEqual(m.left(), { folder: true, branch: true, space: true });

  // Not merged, but another branch, a tag or a remote has the commits: nothing is lost, the force tick is still needed.
  for (const keep of [["branch", "copy", "feat/x"], ["tag", "copy", "feat/x"], ["update-ref", "refs/remotes/origin/feat/x", "feat/x"]]) {
    W.runs = [];
    const k = await worktree({ own: ["kept elsewhere"], prepare: ({ git, main }) => git(main, ...keep) });
    await k.press("ao-wt-delbr");
    assert.ok(!k.says().includes("kept elsewhere") && k.says().includes("分支尚未合并"), keep[0]);
    assert.throws(() => drawn(k.view).click("ao-wt-rm"), /can be clicked/);
    await k.press("ao-wt-force", "ao-wt-rm");
    assert.deepEqual([k.left(), k.view.error], [GONE, null], keep[0]);
  }
});

test("Worktree: when git keeps the branch, the space still closes and the message says that the branch is there", async () => {
  const w = await worktree({ prepare: ({ git, main, base }) => git(main, "worktree", "add", "-q", "--force", path.join(base, "second"), "feat/x") });
  await w.press("ao-wt-delbr", "ao-wt-rm");
  assert.deepEqual(w.left(), { ...GONE, branch: true });
  assert.deepEqual(W.notes.map((n) => [n.level, n.title]), [["warning", "Worktree 已删除，但分支删除失败"]]);

  // The connection drops between the two.
  W.runs = []; W.notes = [];
  const c = await worktree(), real = W.exec;
  W.exec = (cmd, args, opts) => args.includes("-D") || args.includes("-d") ? Promise.reject(new Error("ssh: connection lost")) : real(cmd, args, opts);
  await c.press("ao-wt-delbr", "ao-wt-rm");
  assert.deepEqual(c.left(), { ...GONE, branch: true });
  assert.ok(W.notes.length === 1 && W.notes[0].body.includes("connection lost"));
});

const GONE_SHELL = { status: null, runs: "zsh" };
/** Runs `change` on the terminal at the last moment, just before hc is asked to send. */
function atSend(change) {
  const real = W.exec;
  let done = false;
  W.exec = (cmd, args, opts) => { if (!done && args.join(" ").includes("send")) { done = true; person(change); } return real(cmd, args, opts); };
}
const enqueue = (text) => { W.shared["agent-orchestrator.queue-op"] = [{ kind: "enqueue", terminal: "t1", text }]; };

for (const platform of ["macos", "windows"]) {
  test(`Prompt Queue on ${platform}: a prompt may begin with a dash`, POSIX, async () => {
    W.platform = platform;
    open();
    const texts = ["- check the PR\n--force it", "--force", "-", "--", "it's 'fine'"];
    for (const [i, text] of texts.entries()) {
      enqueue(text);
      await until(() => person().got.length > i || queued()?.paused, `sent: ${text}`);
      assert.deepEqual([person().got.at(-1), queued().lastError], [text, null]);
      await until(() => !queued().inFlight, "done");
    }
  });

  test(`Prompt Queue on ${platform}: a prompt never goes into the shell that is left when the agent quits, and waits for the agent`, POSIX, async () => {
    W.platform = platform;
    open();
    const dialog = open({ mode: "queue", overlay: "o1", terminal: "t1" });
    for (const [what, change] of Object.entries({
      "it quits as the prompt goes out": GONE_SHELL,
      "the person quits it while hc holds the prompt back for their typing": { typed: true, key: Date.now(), ...GONE_SHELL },
      "it waits for an answer": { status: "blocked" },
      "the person sent something first": { status: "working", turn: person().turn + 7 },
    })) {
      person({ got: [] });
      const real = W.exec;
      atSend(change);
      enqueue("rm -rf build");
      await until(() => W.exec !== real && person().status !== "idle", what);
      await until(() => person().got.length || (!queued().inFlight && queued().items.length), what);
      await new Promise((r) => setTimeout(r, 600));
      assert.deepEqual([person().got, queued().items.map((x) => x.text), queued().paused, queued().lastError], [[], ["rm -rf build"], false, null], what);
      if (change.runs) assert.ok(/未检测到 Agent/.test(drawn(dialog).text) && !drawn(dialog).text.includes("就绪"), drawn(dialog).text);
      W.exec = real;
      person({ status: "idle", runs: "claude", typed: false });
      await until(() => person().got.length, `${what}: it goes out when the agent is there again`);
      assert.deepEqual(person().got, ["rm -rf build"], what);
      await until(() => !queued().inFlight && !queued().items.length, "done");
    }
  });
}

test("Prompt Queue: a prompt waits for the agent where Herdr goes on calling the shell it left idle", POSIX, async () => {
  open();
  let tries = 0;
  const real = W.exec;
  W.exec = (cmd, args, opts) => { if (args[0]?.endsWith("agent-send.mjs")) tries++; return real(cmd, args, opts); };
  person({ runs: "zsh" }); // it was started from a shell inside the shell
  enqueue("rm -rf build");
  await until(() => tries, "it tries");
  await new Promise((r) => setTimeout(r, 3000));
  assert.deepEqual([person().got, queued().items.map((x) => x.text), queued().paused, queued().lastError, tries], [[], ["rm -rf build"], false, null, 1]);
  assert.match(drawn(open({ mode: "queue", overlay: "o1", terminal: "t1" })).text, /Agent 已退出，现在是 zsh，请先启动它。Agent 就绪后会自动投递/);
  person({ status: "working", runs: "claude" });
  await new Promise((r) => setTimeout(r, 300));
  person({ status: "idle" });
  await until(() => person().got.length, "it goes out when the agent is there again");
  assert.deepEqual(person().got, ["rm -rf build"]);
});

test("Handoff and compact: only an agent gets the text, also one that reports no status", POSIX, async () => {
  const listed = (more) => () => [{ address: "t0", title: "From", state: "live", status: "idle", program: { agent: true, key: "claude" } }, { address: "t1", title: "To", state: "live", ...more }];
  const handoff = async () => {
    const dialog = open({ mode: "handoff", overlay: "o1", terminal: "t0" });
    dialog.handoffPreview = "handoff text";
    await until(() => !dialog.busy, "loaded");
    dialog.handoffPreview = "handoff text"; dialog.handoffTarget = "t1";
    dialog.executeHandoff("send", cx);
    await until(() => !dialog.busy, "handed over", 20000);
    return dialog.error;
  };
  W.terminals = listed({ status: "idle", program: { agent: true, key: "claude" } });
  for (const change of [GONE_SHELL, { status: "blocked" }]) {
    person({ status: "idle", runs: "claude" });
    atSend(change);
    assert.match(await handoff(), change.runs ? /没有发出：Agent 已退出，现在是 zsh/ : /没有发出：Agent 在等你确认/);
    assert.deepEqual(person().got, []);
  }
  // Listed as an agent still, and a shell already when it is looked at.
  person(GONE_SHELL);
  assert.match(await handoff(), /没有发出：Agent 已退出，现在是 zsh/);
  assert.deepEqual(person().got, []);

  W.terminals = listed({ status: null, program: { key: "gemini" } });
  person({ status: null, runs: "node", argv: ["node", "/opt/homebrew/bin/gemini"] });
  assert.equal(await handoff(), null);
  assert.equal(person().got.length, 1, "an agent that never reports a status gets it as before");

  // A compact with a focus goes the same way.
  W.terminals = listed({ status: "idle", program: { agent: true, key: "claude" } });
  person({ status: "idle", runs: "claude", argv: null, got: [] });
  open();
  W.notes = [];
  W.shared["agent-orchestrator.queue-op"] = [{ kind: "compact", terminal: "t1", preset: "code" }];
  await until(() => W.notes.length, "compact sent");
  assert.ok(person().got.length === 1 && person().got[0].startsWith("/compact "), JSON.stringify([person().got, W.notes]));
  atSend(GONE_SHELL);
  person({ got: [] }); W.notes = [];
  W.shared["agent-orchestrator.queue-op"] = [{ kind: "compact", terminal: "t1", preset: "code" }];
  await until(() => W.notes.length, "compact refused");
  assert.deepEqual([person().got, W.notes[0].level], [[], "warning"], JSON.stringify(W.notes));
});

/** Claude in t1 with a session file, and Codex's files, in a home of their own. `skew` moves the clock of the mod. */
async function limits(t) {
  const { readLimits } = await import("../overlay/mods/agent-orchestrator/usage-limit.js");
  const claude = path.join(homeDir, ".claude"), id = "0f8fad5b-d9cb-469f-a165-70867728950e", session = path.join(claude, "projects/-it-s here", `${id}.jsonl`);
  const cache = path.join(claude, "statusline/.usage-cache.json"), codex = path.join(homeDir, ".codex/sessions/2026/12/24/a.jsonl");
  const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  put(path.join(claude, "sessions/4242.json"), JSON.stringify({ pid: 4242, sessionId: id, cwd: "/x" }));
  const now = Date.now, clock = { skew: 0 };
  Date.now = () => now() + clock.skew;
  t.after(() => { Date.now = now; for (const d of [claude, path.join(homeDir, ".codex")]) fs.rmSync(d, { recursive: true, force: true }); });
  const term = (key = "claude") => ({ address: "t1", title: "Claude", state: "live", status: person().status, turn: person().turn, program: { agent: true, key }, foreground: { pid: 4242 } });
  W.terminals = () => [term()];
  const line = (o) => `${JSON.stringify(o)}\n`, sec = (ms) => Math.round((now() + ms) / 1000);
  return {
    clock, put, cache, codex, term, sec, line,
    read: (key) => readLimits(term(key)),
    // As Claude Code 2.1 writes it.
    stop: (ms) => put(session, line({ type: "assistant", message: { content: [{ type: "text", text: "work" }] } }) + line({ parentUuid: null, type: "assistant", error: "rate_limit", isApiErrorMessage: true, quotaLimits: { status: "rejected", rateLimitType: "five_hour", resetsAt: sec(ms) }, message: { content: [{ type: "text", text: "You've hit your 5-hour limit · resets 7:40pm" }] } }) + line({ type: "system", subtype: "x" })),
    goOn: () => fs.appendFileSync(session, line({ type: "assistant", message: { content: [{ type: "text", text: 'about "quotaLimits"' }] } })),
  };
}
const HOUR = 3600000;

for (const shell of ["sh", "PowerShell"]) test(`Usage limit: what ${shell} reads of Claude's and Codex's files`, { skip: shell === "sh" ? POSIX.skip : !PWSH && "no pwsh here" }, async (t) => {
  const l = await limits(t), { exec } = W;
  if (shell !== "sh") {
    W.platform = "windows";
    W.exec = (cmd, args, opts) => { assert.equal(cmd, "powershell.exe"); return new Promise((done) => execFile("pwsh", args, { env: { ...process.env, HOME: homeDir } }, (e, stdout) => done({ code: e?.code ?? 0, stdout, stderr: "" }))); };
  }
  assert.deepEqual(await l.read(), { stopped: null, windows: [] }, "no session file yet");
  l.stop(2 * HOUR);
  const until = l.sec(2 * HOUR) * 1000, got = await l.read();
  assert.ok(Math.abs(got.stopped - until) <= 1000);
  assert.deepEqual(got.windows, [{ pct: 100, resets: got.stopped }]);
  l.goOn();
  assert.deepEqual(await l.read(), { stopped: null, windows: [] }, "it went on since");
  l.put(l.cache, JSON.stringify({ fiveHour: 100, fiveHourResets: until, sevenDay: 41, sevenDayResets: new Date(until + 48 * HOUR).toISOString() }));
  assert.deepEqual((await l.read()).windows.map((w) => [w.pct, w.resets]), [[100, until], [41, until + 48 * HOUR]]);
  l.put(l.cache, "{ half");
  assert.deepEqual((await l.read()).windows, []);
  // Another account's folder: Claude has left no note about this process here.
  l.stop(HOUR); l.put(l.cache, JSON.stringify({ fiveHour: 100, fiveHourResets: until, sevenDay: 1, sevenDayResets: until }));
  fs.rmSync(path.join(homeDir, ".claude/sessions/4242.json"));
  assert.deepEqual(await l.read(), { stopped: null, windows: [] });
  // Codex: the newest file, and not a model's own limit.
  const codex = (pct, extra) => l.line({ timestamp: new Date(Date.now() - 1000).toISOString(), type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: pct, window_minutes: 300, resets_at: until / 1000 }, secondary: { used_percent: 12, window_minutes: 10080, resets_at: until / 1000 + 9000 }, ...extra } } });
  assert.deepEqual((await l.read("codex")).windows, []);
  l.put(l.codex, codex(100) + l.line({ type: "x" }));
  assert.deepEqual((await l.read("codex")).windows.map((w) => [w.pct, w.resets]), [[100, until], [12, until + 9000000]]);
  assert.equal((await l.read("codex")).stopped, until, "Codex notes no refusal: a window that is used up is one");
  l.put(l.codex, codex(99));
  assert.equal((await l.read("codex")).stopped, null);
  assert.deepEqual((await l.read("gemini")).windows, []);
  W.exec = exec;
});

test("Usage limit: a prompt that waits goes out once, after the reset, also to an agent whose last turn failed at the limit", POSIX, async (t) => {
  const l = await limits(t), view = open(), dialog = open({ mode: "queue", overlay: "o1", terminal: "t1" });
  l.stop(HOUR); person({ status: "error" });
  drawn(dialog).click("ao-q-wait");
  dialog.inQueueText.set_value("go on"); dialog.enqueueFromInput(cx);
  dialog.inQueueText.set_value("and then"); drawn(dialog).click("ao-q-wait"); dialog.enqueueFromInput(cx);
  await until(() => queued()?.items[0]?.wait?.at, "the time is read");
  assert.match(drawn(dialog).text, /等额度恢复：.*\d\d:\d\d 后自动发/);
  l.clock.skew = HOUR + 30000;
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(person().got, [], "not in the minute after it: clocks differ");
  l.clock.skew = HOUR + 62000;
  await until(() => person().got.length, "it goes");
  assert.deepEqual(person().got, ["go on"]);
  assert.deepEqual(queued().items.map((x) => x.text), ["and then"]);
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(person().got, ["go on"], "once, and the one behind it waits for the agent");
  person({ status: "idle" });
  await until(() => person().got.length === 2, "the next one follows");
  view.close();
});

test("Usage limit: two prompts that wait for one reset both go after it, although the next window has begun by then", POSIX, async (t) => {
  const l = await limits(t), view = open(), dialog = open({ mode: "queue", overlay: "o1", terminal: "t1" });
  const window = (pct, resets) => l.put(l.cache, JSON.stringify({ fiveHour: pct, fiveHourResets: resets, sevenDay: 1, sevenDayResets: Date.now() + 90 * HOUR }));
  window(60, Date.now() + HOUR); // no limit has cut it off: the person would rather wait
  dialog.waitNew = true;
  for (const text of ["one", "two"]) { dialog.inQueueText.set_value(text); dialog.enqueueFromInput(cx); }
  await until(() => queued()?.items.length === 2 && queued().items.every((x) => x.wait.at), "both have the time");
  l.clock.skew = HOUR + 62000; window(2, Date.now() + 5 * HOUR);
  await until(() => person().got.length === 1, "the first one goes");
  person({ status: "idle" });
  await until(() => person().got.length === 2, "and the second");
  view.close();
});

test("Usage limit: the reset can move, be unknown, or pass while the app is closed", POSIX, async (t) => {
  const l = await limits(t);
  let view = open();
  const dialog = open({ mode: "queue", overlay: "o1", terminal: "t1" });
  // Unknown: it stays, says so, and goes on when there is a time.
  dialog.waitNew = true; dialog.inQueueText.set_value("later"); dialog.enqueueFromInput(cx);
  await until(() => queued()?.items[0]?.wait?.seen, "looked");
  assert.match(drawn(dialog).text, /还不知道 Claude 什么时候恢复/);
  await new Promise((r) => setTimeout(r, 1200));
  assert.deepEqual(person().got, []);
  l.put(l.cache, JSON.stringify({ fiveHour: 100, fiveHourResets: Date.now() + HOUR, sevenDay: 50, sevenDayResets: Date.now() + 90 * HOUR }));
  l.clock.skew = 301000;
  await until(() => queued().items[0].wait.at, "found at the next look");
  // By then the week is used up too.
  l.put(l.cache, JSON.stringify({ fiveHour: 3, fiveHourResets: Date.now() + 6 * HOUR, sevenDay: 100, sevenDayResets: Date.now() + 90 * HOUR }));
  const first = queued().items[0].wait.at;
  l.clock.skew = HOUR + 90000;
  await until(() => queued().items[0].wait.at > first + 80 * HOUR, "it has moved");
  assert.deepEqual(person().got, []);
  await until(() => JSON.parse(fs.readFileSync(path.join(W.appHome, "data/agent-orchestrator/queues.json"), "utf8")).byTerminal.t1.items[0].wait.at > first, "on the disk");
  // Closed, and started again long after.
  for (const timer of W.timers.splice(0)) clearInterval(timer);
  view.close();
  W.shared = {}; l.clock.skew = 100 * HOUR;
  view = open();
  await until(() => person().got.length, "it goes at the next start");
  await new Promise((r) => setTimeout(r, 1200));
  assert.deepEqual(person().got, ["later"]);
});

test("Usage limit: whatever Codex has written down, it is at its limit exactly while a window is used up and has not begun anew", async () => {
  const { readLimits } = await import("../overlay/mods/agent-orchestrator/usage-limit.js"), now = Date.now();
  for (let seed = 4400; seed < 4700; seed++) {
    const rng = mulberry32(seed), window = (minutes) => ({ used_percent: pick(rng, [0, 12, 99, 99.9, 100, 100, 104]), window_minutes: minutes, resets_at: Math.round(now / 1000) + Math.round((rng() < 0.3 ? -1 : 1) * (60 + rng() * 5e5)) });
    const lines = Array.from({ length: 1 + Math.floor(rng() * 3) }, () => [window(300), window(10080)]);
    W.exec = async () => ({ code: 0, stderr: "", stdout: lines.map(([primary, secondary], i) => `${JSON.stringify({ timestamp: new Date(now - (lines.length - i) * 600000).toISOString(), type: "event_msg", payload: { type: "token_count", rate_limits: { primary, secondary } } })}\n`).join("") });
    const full = lines.at(-1).filter((w) => w.used_percent >= 100 && w.resets_at * 1000 > now).map((w) => w.resets_at * 1000);
    const { stopped } = await readLimits({ address: "t1", program: { agent: true, key: "codex" }, foreground: { pid: 7 } });
    assert.equal(stopped, full.length ? Math.max(...full) : null, `seed ${seed}: ${JSON.stringify(lines.at(-1))}`);
  }
});

test("Usage limit: Codex at its limit gets no prompt, although it reports idle", POSIX, async (t) => {
  const l = await limits(t);
  W.terminals = () => [l.term("codex")];
  l.put(l.codex, l.line({ timestamp: new Date(Date.now() - 1000).toISOString(), payload: { rate_limits: { primary: { used_percent: 100, window_minutes: 300, resets_at: l.sec(HOUR) }, secondary: { used_percent: 12, window_minutes: 10080, resets_at: l.sec(90 * HOUR) } } } }));
  open();
  const dialog = open({ mode: "queue", overlay: "o1", terminal: "t1" });
  for (const text of ["one", "two"]) { dialog.inQueueText.set_value(text); dialog.enqueueFromInput(cx); }
  await until(() => queued()?.paused || person().got.length, "it stops");
  assert.deepEqual([person().got, queued().items.length], [[], 2]);
  assert.match(queued().lastError, /Codex 额度已用完，.*恢复/);
});

test("Usage limit: a queue stops before it loses the next prompt to the limit, and one click has it go on after the reset", POSIX, async (t) => {
  const l = await limits(t);
  open();
  const dialog = open({ mode: "queue", overlay: "o1", terminal: "t1" });
  l.stop(HOUR);
  for (const text of ["one", "two"]) { dialog.inQueueText.set_value(text); dialog.enqueueFromInput(cx); }
  await until(() => queued()?.paused, "it stops");
  assert.deepEqual([person().got, queued().items.length, W.notes.filter((n) => /额度已用完/.test(n.title)).length], [[], 2, 1]);
  assert.match(queued().lastError, /Claude 额度已用完，.*恢复/);
  const [one] = queued().items;
  drawn(dialog).click(`ao-qw-${one.id}`);
  await until(() => !queued().paused && queued().items[0].wait?.at, "it waits");
  l.clock.skew = HOUR + 62000;
  await until(() => person().got.length === 2, "both go");
  assert.deepEqual(person().got, ["one", "two"]);

  // The person knows better: resumed, it is not stopped again for the same reset. In `error` it is asked once, and nothing is sent.
  l.stop(3 * HOUR);
  dialog.inQueueText.set_value("three"); dialog.enqueueFromInput(cx);
  await until(() => queued()?.paused, "it stops again");
  drawn(dialog).click("ao-q-pause");
  await until(() => person().got.length === 3, "sent all the same");
  l.stop(4 * HOUR); person({ status: "error", turn: 9 });
  dialog.inQueueText.set_value("four"); dialog.enqueueFromInput(cx);
  await until(() => queued()?.paused, "also when the turn failed");
  // Back at the queue only after the reset: that limit is over, and nothing waits for the next one.
  drawn(dialog).click("ao-q-clear"); await until(() => !queued()?.items.length, "cleared");
  drawn(dialog).click("ao-q-pause"); await until(() => !queued()?.paused, "resumed");
  person({ status: "idle" }); l.stop(5 * HOUR);
  l.put(l.cache, JSON.stringify({ fiveHour: 100, fiveHourResets: l.sec(5 * HOUR) * 1000, sevenDay: 1, sevenDayResets: Date.now() + 90 * HOUR }));
  dialog.inQueueText.set_value("five"); dialog.enqueueFromInput(cx);
  await until(() => queued()?.paused, "it stops at the next limit");
  l.clock.skew = 6 * HOUR;
  l.put(l.cache, JSON.stringify({ fiveHour: 2, fiveHourResets: Date.now() + 4 * HOUR, sevenDay: 1, sevenDayResets: Date.now() + 90 * HOUR }));
  drawn(dialog).click(`ao-qw-${queued().items[0].id}`);
  await until(() => person().got.at(-1) === "five", "it goes at once");
  l.stop(9 * HOUR); person({ status: "error", turn: 30 });
  dialog.inQueueText.set_value("six"); dialog.enqueueFromInput(cx);
  await until(() => queued()?.paused, "and stops at the one after");
  // Stopped for something else since: the click does not lift that.
  const at = W.shared["agent-orchestrator.queues-state"].byTerminal.t1;
  assert.equal(at.limited, at.lastError);
  at.lastError = "something else";
  drawn(dialog).click(`ao-qw-${at.items[0].id}`);
  await until(() => queued().items[0].wait, "marked");
  assert.equal(queued().paused, true);
});

/** Esc, as Herdr gives it to a dialog: to the mod where it has bound it, or else it closes the dialog. */
function escape(view) {
  if (!["LeaveForm", "LeaveForm > Input"].every((at) => bound.some((b) => b.keystroke === "escape" && b.context.endsWith(`> ${at}`)))) return W.closed.push(view.overlayId);
  view.render(cx).handlers.on_action({}, cx);
}
const settled = async () => { for (let i = 0; i < 3; i++) await new Promise(setImmediate); };

test("Dialogs: what is typed into one is asked for or kept until it is used, in whatever order dialogs open, cover each other and close", async (t) => {
  const { sleep } = cx;
  cx.sleep = () => new Promise(setImmediate);
  t.after(() => { cx.sleep = sleep; });
  const rng = mulberry32(3101), pick = (list) => list[Math.floor(rng() * list.length)], FIELDS = ["inName", "inCmd", "inArgs", "inEnv", "inQueueText", "inEdit", "inHandoffNote"];
  W.exec = async () => ({ code: 1, stdout: "", stderr: "" });
  W.terminals = () => [{ address: "t1", title: "Claude", state: "live", status: "working", program: { agent: true } }];
  for (let run = 0; run < 70; run++) {
    Object.assign(W, { closed: [], runs: [], shared: { "agent-orchestrator.queues-state": { byTerminal: { t1: { items: [item("q-1", "old")], paused: true } } } } });
    const mine = new Map(), done = [], views = [];
    let n = 0;
    const open_ = () => views.filter((v) => !W.closed.includes(v.overlayId) && !v.over), top = () => open_().at(-1);
    const type = (view, field, kind) => { const id = `#${run}.${++n}#`; view.field = view[field]; view[field].set_value(`${view[field].value()} ${id}`); mine.set(id, kind); };
    const inForm = (view) => FIELDS.slice(0, 6).filter((f) => f !== "inQueueText").flatMap((f) => view[f].value().match(/#[\d.]+#/g) ?? []);
    const steps = {
      open: () => { views.push(open({ mode: pick(["queue", "handoff", "profiles"]), overlay: `o${++n}`, terminal: "t1", on: null, folder: "/r" })); },
      type: () => {
        const view = top();
        if (!view || view.leaving) return;
        if (view.mode === "handoff") return type(view, "inHandoffNote", "note");
        if (view.mode === "queue") {
          if (rng() < 0.6) return type(view, "inQueueText", "queue");
          if (!view.edit) drawn(view).click("ao-qe-q-1");
          return type(view, "inEdit", "form");
        }
        if (view.editingProfileId === null) drawn(view).click("ao-prof-new");
        type(view, pick(["inName", "inArgs"]), "form");
        if (rng() < 0.3) view.inCmd.set_value("claude"); // without one the form can't be saved
      },
      escape: () => {
        const view = top();
        if (!view) return;
        const asks = !view.leaving && inForm(view).some((id) => mine.has(id)) && (view.edit || view.editingProfileId !== null);
        escape(view);
        if (asks) assert.ok(view.leaving && !W.closed.includes(view.overlayId), `run ${run}: a form with ${inForm(view)} went without a question; ${done}`);
      },
      answer: () => {
        const view = top(), what = pick(["stay", "save", "drop"]);
        if (!view?.leaving) return;
        if (what === "drop") for (const id of inForm(view)) mine.delete(id);
        drawn(view).click(`leave-${what}`);
      },
      add: () => { const view = top(); if (view?.mode === "queue" && !view.leaving) view.enqueueFromInput(cx); },
      undo: () => { // the profile that is being changed is deleted, and brought back
        const view = top(), id = view?.editingProfileId;
        if (!id || view.leaving || id === "__NEW__") return;
        drawn(view).click(`ao-pf-del-${id}`);
        drawn(view).click("ao-undo-ok");
      },
      change: () => { const view = top(); if (view?.mode === "profiles" && view.editingProfileId === null) { drawn(view).click("ao-pf-ed-claude-opus"); type(view, "inName", "form"); } },
      late: () => { for (const view of views) if (!view.over && W.closed.includes(view.overlayId)) { view.over = true; view.close(); } }, // Herdr says it seconds later
      away: () => { const view = pick(open_()); if (view) { view.over = true; view.close(); } }, // its window has gone
    };
    const held = () => JSON.stringify(W.shared) + open_().flatMap((v) => FIELDS.map((f) => v[f].value())).join("\n");
    for (let i = 0; i < 25; i++) {
      const step = i ? pick([...Object.keys(steps), "type", "type", "open", "escape", "answer"]) : "open";
      done.push(step);
      steps[step]();
      await settled();
      for (const view of open_()) view.render(cx);
      await settled();
      const all = held();
      for (const [id, kind] of mine) assert.ok(all.includes(id), `run ${run}: ${id}, typed into the ${kind}, is gone after ${done.join(", ")}`);
    }
    // The windows go. The next dialog has all of it, for the person to see.
    const used = JSON.stringify(W.shared["agent-orchestrator.queue-op"] ?? "");
    for (const view of open_()) { view.over = true; view.close(); }
    const next = open({ mode: "queue", overlay: "last", terminal: "t1", on: null, folder: "/r" });
    for (const [id, kind] of mine) if (kind !== "form" && !used.includes(id)) assert.ok(next[kind === "queue" ? "inQueueText" : "inHandoffNote"].value().includes(id), `run ${run}: the next dialog does not show ${id}, typed into the ${kind}; ${done.join(", ")}`);
  }
});

test("Launch Profiles: a profile whose name alone is changed in the form keeps its arguments and variables, whatever they are", async () => {
  const rng = mulberry32(3102), odd = [..."a-= '\"\\$\n\t中"], text = (most) => Array.from({ length: Math.floor(rng() * (most + 1)) }, () => odd[Math.floor(rng() * odd.length)]).join("");
  for (let i = 0; i < 250; i++) {
    const args = Array.from({ length: Math.floor(rng() * 4) }, () => text(6)), env = Object.fromEntries(Array.from({ length: Math.floor(rng() * 3) }, (_, k) => [`K_${k}`, text(6).replace(/\s+/g, "")]));
    W.platform = rng() < 0.5 ? "macos" : "windows";
    W.shared = { "agent-orchestrator.profiles": { v: 1, defaultId: "p", profiles: [{ id: "p", name: "Odd", command: "claude", args, env }] } };
    const view = open({ mode: "profiles", overlay: "o1" });
    drawn(view).click("ao-pf-ed-p");
    view.inName.set_value("Other");
    drawn(view).click("ao-prof-save");
    const [saved] = W.shared["agent-orchestrator.queue-op"].at(-1).store.profiles;
    assert.deepEqual([saved.name, saved.args, saved.env], ["Other", args, env], `case ${i} on ${W.platform}`);
  }
});

test("Dialogs: every agent can be picked, however many there are, and no terminal without one", () => {
  const rng = mulberry32(3103);
  for (let i = 0; i < 60; i++) {
    const list = Array.from({ length: 2 + Math.floor(rng() * 14) }, (_, k) => ({ address: `t${k}`, title: `T${k}`, state: "live", ...(rng() < 0.6 ? { status: "idle", program: { agent: true } } : { status: "", program: { shell: true } }) }));
    const from = list[Math.floor(rng() * list.length)], agents = list.filter((x) => x.program.agent).map((x) => x.address);
    W.terminals = () => list; W.exec = async () => ({ code: 1, stdout: "", stderr: "" });
    for (const [mode, id, wanted] of [["queue", "ao-qt-", new Set([...agents, from.address])], ["handoff", "ao-hd-", new Set(agents.filter((a) => a !== from.address))]]) {
      const view = open({ mode, overlay: "o1", terminal: from.address, on: null }), buttons = drawn(view).ids.filter((x) => x.startsWith(id)).map((x) => x.slice(id.length));
      assert.deepEqual(new Set(buttons), wanted, `case ${i}: ${mode} from ${from.address}, of ${agents}`);
    }
  }
});

/** git in a repository with one more worktree, as the dialog asks for it. The tests above ask the real one; this one answers at once. */
function standIn(r) {
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" }), no = (stderr) => ({ code: 128, stdout: "", stderr });
  return async (cmd, args, { cwd } = {}) => {
    if (args[2] === "wt-inspect") return ok(["EXISTS\n1", `TOP\n${r.at}`, `GDIR\n${r.common}/worktrees/x`, `CDIR\n${r.common}`, `BRANCH\n${r.detached ? "" : "feat/x"}`, "HEAD\nc0ffee", `LOCKED\n${r.lock ? 1 : 0}`, `MERGED\n${r.own.length || r.detached ? 0 : 1}`, "END\n"].map((x) => `\n${args[3]}:${x}`).join(""));
    if (!r.there && cwd === r.at) throw new Error(`spawn git ENOENT ${cwd}`); // a program can't start in a folder that is gone
    if (r.broken && args.includes(r.broken)) return no("fatal: index file corrupt");
    if (args.includes("status")) return ok([`## ${r.detached ? "HEAD (no branch)" : "feat/x"}`, ...r.files.map((x) => `${r.ignores.test(x) ? "!!" : "??"} ${x}`)].join("\0") + "\0");
    if (args.includes("log")) return ok((args.includes(r.detached ? "HEAD" : "refs/heads/feat/x") && !r.kept ? r.own : []).map((x) => `abc ${x}\n`).join(""));
    if (args.at(-1) === "rest") return ok((r.lock ? [`#${r.lock}`] : []).concat(r.sub ? ["/", "/lib", ...r.sub.map((x) => `=abc ${x}`)] : []).map((x) => `${x}\0`).join(""));
    const force = args.filter((x) => x === "--force").length;
    if (args.includes("remove")) {
      if (force < (r.lock ? 2 : r.sub || r.files.some((x) => !r.ignores.test(x)) ? 1 : 0)) return no("fatal: use --force");
      r.there = false;
      return ok();
    }
    if (args.includes("branch")) {
      if (r.twice) return no("error: cannot delete branch 'feat/x' used by worktree");
      if (args.includes("-d") && (r.own.length || r.elsewhere)) return no("error: the branch 'feat/x' is not fully merged");
      r.branch = false;
      return ok();
    }
    return no(`what is git ${args.join(" ")}?`);
  };
}

test("Worktree: what goes with one is named before, no more goes than was named and asked for, and it goes whole", async () => {
  const rng = mulberry32(3104), yes = (p) => rng() < p, NAMES = ["draft.md", "build/", "secret.env", "z.log", "node_modules/", "a b.txt"];
  for (let i = 0; i < 250; i++) {
    const list = (p, words) => words.filter(() => yes(p)), detached = yes(0.2);
    const r = { at: "/r/wt", common: "/r/main/.git", there: true, branch: true, detached, own: list(0.3, ["first of mine", "second of mine"]), kept: yes(0.2), lock: yes(0.25) && `held by ${i}`, sub: yes(0.2) && list(0.5, ["work in lib"]), twice: yes(0.2), elsewhere: yes(0.3), files: list(0.3, NAMES), ignores: /\/$|env$|log$/, broken: yes(0.1) && (detached ? ["status", "log"] : ["status"])[Math.floor(rng() * (detached ? 2 : 1))] };
    const branch = !detached && yes(0.6), later = yes(0.3), said = `case ${i}: ${JSON.stringify({ ...r, branch, later })}`;
    Object.assign(W, { runs: [], notes: [], closed: [], exec: standIn(r) });
    const view = open({ mode: "worktree-close", overlay: "o1", space: "sp-1", folder: r.at, on: null });
    const quiet = async () => { do await new Promise(setImmediate); while (view.busy); }, says = () => drawn(view).text;
    await quiet();
    if (r.broken) { assert.ok(!says().includes("✓ 工作区干净") && says().includes("index file corrupt"), `git could not say, and it looks clean. ${said}\n${says()}`); continue; }
    const names = () => [...r.files, ...((branch || detached) && !r.kept ? r.own : []), ...(r.sub || [])];
    const shown = () => {
      for (const x of names()) assert.ok(says().includes(x), `${x} goes and is not named. ${said}\n${says()}`);
      assert.equal(says().includes("✓ 工作区干净"), !names().length, `${said}\n${says()}`);
    };
    if (branch) drawn(view).click("ao-wt-delbr");
    shown();
    if (r.lock) assert.ok(says().includes(r.lock), `nobody is told why it is locked. ${said}`);
    if (r.sub) assert.ok(says().includes("子模块"), `nobody is told of the submodules. ${said}`);
    const lines = says().split("\n"), at = (x) => lines.indexOf(x), hidden = r.files.filter((x) => r.ignores.test(x));
    for (const x of hidden) for (const y of hidden) if (!x.endsWith("/") && y.endsWith("/")) assert.ok(at(x) < at(y), `the folder ${y} stands before the file ${x}. ${said}`);
    const press = async () => {
      if (!drawn(view).can("ao-wt-rm")) drawn(view).click("ao-wt-force");
      drawn(view).click("ao-wt-rm");
      await quiet();
    };
    if (later) { // while the person reads
      if ((branch || detached) && !r.kept && yes(0.5)) r.own.push("made meanwhile"); else r.files.push("made-later.env");
      await press();
      assert.deepEqual([r.there, r.branch, W.runs.length], [true, true, 0], `it went with something nobody had seen. ${said}`);
      shown();
    }
    await press();
    assert.deepEqual([r.there, r.branch, view.error], [false, !branch || r.twice, null], said);
    assert.deepEqual(W.runs, [["space.close", { id: "sp-1" }, 1]], `the space stays, or the dialog is still there when Herdr asks its own question. ${said}`);
    assert.equal(W.notes.at(-1).level, branch && r.twice ? "warning" : "success", said);
  }
});

/** A window with spaces, tabs and terminals on some machines; any of the spaces is on the screen. */
function manyPlaces(rng) {
  const int = (n) => Math.floor(rng() * n), machines = [null, "box", "dev"].filter((m) => !m || rng() < 0.7), terms = [];
  W.machines = machines.map((name) => ({ name, layout: "ready" }));
  W.spaces = []; W.panes = []; W.herdr = [];
  for (let s = 0; s < 2 + int(4); s++) {
    const machine = pick(rng, machines), tabs = Array.from({ length: 1 + int(2) }, (_, t) => ({ id: `tab-${s}-${t}`, active: t === 0 }));
    W.spaces.push({ id: `sp-${s}`, name: `s${s}`, active: false, folder: `/of/space${s}`, machine, tabs });
    for (const tab of tabs) {
      const address = `${machine ? `${machine}/` : ""}t${terms.length}`, cwd = rng() < 0.7 ? `/of/space${s}` : `/other/${terms.length}`;
      W.panes.push({ pane: `p-${tab.id}`, tab: tab.id, terminal: address, cwd });
      terms.push({ address, title: `Agent ${address}`, state: "live", status: pick(rng, ["idle", "working"]), program: { agent: true }, cwd, foreground: { cwd }, space: `sp-${s}`, machine });
    }
  }
  pick(rng, W.spaces).active = true;
  W.terminals = () => [...terms, ...W.herdr];
  return terms;
}
const pick = (rng, list) => list[Math.floor(rng() * list.length)];

test("Handoff: whatever is on the screen, it is about the terminal it was asked for, on that one's machine, and goes to the agent that was opened for it", async () => {
  W.fast = true;
  const daemon = open();
  await daemon.loaded;
  for (let seed = 3600; seed < 3640; seed++) {
    const rng = mulberry32(seed), from = pick(rng, manyPlaces(rng)), asked = [], late = `${pick(rng, ["", "box/", "dev/"])}z${seed}`;
    Object.assign(W, { runs: [], notes: [], opened: [], closed: [], at: null });
    W.exec = async (cmd, args, { on } = {}) => {
      if (cmd === "herdr-app") {
        const made = await herdrDo(args[1], JSON.parse(args[2]));
        // A machine comes back in that moment, with terminals that are new here too.
        W.herdr.unshift({ address: late, title: "Another", state: "live", status: "idle", program: { agent: true }, cwd: "/elsewhere" });
        return made;
      }
      if (cmd === "sh" && args[2] === "handoff-git") { asked.push([on ?? null, args.at(-1)]); return { code: 0, stdout: ["IS_GIT\n1", `BRANCH\nbranch-in-${args.at(-1)}`, "STATUS\n M a.js", "END\n"].map((x) => `\n${args[3]}:${x}`).join(""), stderr: "" }; }
      return { code: 0, stdout: "", stderr: "" };
    };
    // The Agents menu asks with a terminal and nothing else.
    daemon.openDialog({ mode: "handoff", terminal: from.address });
    const view = open({ ...W.opened.at(-1).props, overlay: `h${seed}` }), said = `seed ${seed}: from ${from.address} in ${from.cwd}, on the screen ${W.spaces.find((s) => s.active).id}`;
    await until(() => !view.busy, said);
    assert.deepEqual(asked, [[from.machine, from.cwd]], `git is asked there and nowhere else (${said})`);
    assert.ok(drawn(view).text.includes(`Workspace: ${from.cwd}\n`) && drawn(view).text.includes(`branch-in-${from.cwd}`), said);
    drawn(view).click("ao-ho-newtab");
    drawn(view).click("ao-ho-send");
    await until(() => !view.busy, said);
    const [, tab] = W.runs.find(([name]) => name === "tab.new") ?? [], made = W.herdr.find((t) => t.address !== late)?.address;
    assert.deepEqual([tab?.space, tab?.folder], [from.space, from.cwd], `the new agent starts beside it (${said})`);
    await until(() => W.shared["agent-orchestrator.queues-state"].byTerminal[made]?.items.length, `the new agent gets it (${said})`);
    assert.equal(W.shared["agent-orchestrator.queues-state"].byTerminal[late], undefined, `nobody else gets it (${said})`);
  }
  daemon.close();
});

test("Worktree: it is made where it was asked for, from the repository that was picked, however slow git is, and no agent starts in half of one", async () => {
  W.fast = true;
  const daemon = open();
  await daemon.loaded;
  for (let seed = 3700; seed < 3730; seed++) {
    const rng = mulberry32(seed), yes = (p) => rng() < p, on = pick(rng, [null, null, "box"]), pull = yes(0.6), remote = pull && yes(0.5) ? "upstream" : "origin", repo = { origin: "me/app", upstream: "org/app" }[remote], trail = [];
    manyPlaces(rng);
    // git on that machine. The checkout of a large repository takes minutes, and can be cut off.
    const g = { half: false, there: false, torn: false, fetched: null, moved: pull && yes(0.2), cut: yes(0.5), strays: yes(0.3), refused: false }, spaces = W.spaces.length;
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" }), no = (stderr = "") => ({ code: 128, stdout: "", stderr });
    Object.assign(W, { runs: [], notes: [], opened: [], closed: [], at: null });
    W.exec = async (cmd, args, { on: at, timeout } = {}) => {
      if (cmd === "herdr-app") return herdrDo(args[1], JSON.parse(args[2]));
      if (cmd !== "git") return ok();
      trail.push(`${at ?? "here"}: ${args.slice(1).join(" ").slice(0, 90)}`);
      assert.equal(at ?? null, on, `seed ${seed}: git runs on the machine it was asked for: ${trail.at(-1)}`);
      const slow = 60000 * (1 + Math.floor(rng() * 9));
      if (/ (fetch|add|finish)( |$)/.test(` ${args.join(" ")} `) && timeout < slow) throw new Error(`git took longer than ${timeout / 1000} s and was killed`);
      if (args.includes("list")) return ok("worktree /r/app\nHEAD c0\nbranch refs/heads/main\n");
      if (args.includes("get-url")) return ok(`https://github.com/${g.moved ? "else/app" : { origin: "me/app", upstream: "org/app" }[args.at(-1)]}.git\n`);
      if (args.includes("fetch")) { g.fetched = args.at(-2); return ok(); }
      if (args.includes("symbolic-ref")) return g.there ? ok(`${g.branch}\n`) : no();
      if (args.includes("rev-parse")) return g.fetched || g.there ? ok("c1\n") : no();
      if (args.at(-1) === "finish") { const odd = g.half && g.strays && !g.told; g.half = false; g.told = true; return ok(odd ? "b.js\n" : ""); }
      if (args.includes("add")) {
        g.cores = args.filter((_, i) => args[i - 1] === "-c").findLast((x) => x.startsWith("checkout.workers="))?.slice(17) ?? "1"; // what git does unasked
        g.there = true; g.branch = args[args.indexOf("add") + 1] === "-b" ? args[args.indexOf("add") + 2] : args.at(-1);
        if (g.cut) { g.half = true; throw new Error("git was killed"); }
        return ok();
      }
      return no(`what is git ${args.join(" ")}?`);
    };
    const said = () => `seed ${seed}: ${JSON.stringify({ on, pull, remote, ...g })}\n${trail.join("\n")}`;
    // The person gives the task to two agents, or starts one.
    const view = open({ mode: "worktree-create", overlay: `w${seed}`, folder: "/r/app", on, ...(pull && { prNumber: 42, forgeKind: "github", prRemote: remote, prRepo: repo }) });
    await until(() => view.wtMain, `the repository is read. ${said()}`);
    if (!pull) view.inWtBranch.set_value(`feat/${seed}`);
    drawn(view).click("ao-wt-create-go");
    await until(() => !view.busy, `made. ${said()}`);
    if (g.there) assert.equal(g.cores, "0", `the files are written with all cores. ${said()}`);
    const begins = () => W.runs.filter(([, a]) => a.argv?.[0] === "claude");
    if (g.moved) {
      assert.deepEqual([g.fetched, g.there, W.spaces.length], [null, false, spaces], `another repository's pull request is not opened. ${said()}`);
      assert.match(view.error, new RegExp(`${remote} 已经不是 ${repo}`), said());
      continue;
    }
    if (pull) assert.equal(g.fetched, remote, `it comes from the repository that was picked. ${said()}`);
    if (g.cut) {
      assert.deepEqual([begins(), W.spaces.length], [[], spaces], `no agent starts in half a worktree. ${said()}`);
      assert.ok(view.error, `the dialog says so. ${said()}`);
      continue;
    }
    await until(() => begins().length, `the agent starts. ${said()}`);
    const [[, a]] = begins(), space = W.spaces.find((s) => s.folder.startsWith("/r/app-wt-"));
    assert.deepEqual([begins().length, space?.machine ?? null, a.folder, a.space ?? space.id], [1, on, space.folder, space.id], `one agent, in a space of that machine. ${said()}`);
  }
  // The same, from the list: one that was cut off is finished before its agent starts, and what may be half written is named.
  for (let seed = 3760; seed < 3774; seed++) {
    const rng = mulberry32(seed), torn = rng() < 0.5, half = new Set(), told = new Set(), at = (args) => args[args.indexOf("-C") + 1], made = new Map();
    manyPlaces(rng);
    Object.assign(W, { runs: [], notes: [], opened: [], closed: [], at: null });
    let cut = 1 + Math.floor(rng() * 2);
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" }), no = () => ({ code: 128, stdout: "", stderr: "" });
    W.exec = async (cmd, args) => {
      if (cmd === "herdr-app") {
        const a = JSON.parse(args[2]);
        if (a.argv?.[0] === "claude" || a.folder) assert.ok(!half.has(a.folder), `seed ${seed}: something starts in ${a.folder}, which is not whole`);
        return herdrDo(args[1], a);
      }
      if (cmd !== "git") return ok();
      if (args.includes("list")) return ok("worktree /r/app\nHEAD c0\nbranch refs/heads/main\n");
      if (args.includes("symbolic-ref")) return made.has(at(args)) ? ok(`${made.get(at(args))}\n`) : no();
      if (args.at(-1) === "finish") { const p = at(args), was = half.delete(p); if (was && torn) { told.add(p); return ok("b.js\n"); } return ok(); }
      if (args.includes("rev-parse")) return args.at(-1).startsWith("HEAD") || args.at(-1).includes("/main^") ? ok("c0\n") : no();
      if (args.includes("add")) {
        const [, , branch, path_] = args.slice(args.indexOf("worktree") + 1);
        made.set(path_, branch);
        if (--cut === 0) { half.add(path_); throw new Error("git was killed"); }
      }
      return ok();
    };
    const view = open({ mode: "worktree-create", overlay: `m${seed}`, folder: "/r/app", on: null }), two = view.profilesStore.profiles.slice(0, 2);
    await until(() => view.wtMain, `seed ${seed}: the repository is read`);
    view.wtMany = two.map((p) => p.id); view.inWtBranch.set_value(`task-${seed}`); view.inTask.set_value(`the task ${seed}`);
    drawn(view).click("ao-wt-create-go");
    const mine = () => worktrees().filter((x) => x.base === `task-${seed}`), lost = () => mine().find((x) => x.error);
    await until(() => mine().length === 2 && lost() && mine().some((x) => x.step === "done"), `seed ${seed}: one is cut off, the other is through`);
    assert.ok(!W.runs.some(([, a]) => a.folder === lost().path), `seed ${seed}: nothing is opened for the one that is not whole`);
    const { id, path: place } = lost();
    for (let k = 0; k < 1 + torn; k++) {
      drawn(open({ mode: "worktree-runs", overlay: `l${seed}` })).click(`ao-wr-again-${id}`);
      await until(() => { const x = mine().find((y) => y.id === id); return x.step === "done" || (k === 0 && torn && /b\.js/.test(x.error ?? "")); }, `seed ${seed}: again: ${JSON.stringify(mine())}`);
      if (torn && k === 0) assert.ok(!W.runs.some(([, a]) => a.folder === place), `seed ${seed}: it waits until the person has looked`);
    }
    assert.equal(W.runs.filter(([name, a]) => name === "space.new" && a.folder === place).length, 1, `seed ${seed}: it is opened once`);
  }
  daemon.close();
});

test("Worktree: a checkout that was cut off anywhere is finished, and no file that is there is touched", POSIX, async () => {
  const { FINISH_ARGS } = await import("../overlay/mods/agent-orchestrator/worktree-core.js");
  const base = fs.mkdtempSync(path.join(fs.realpathSync(root), "cut ")), main = path.join(base, "app");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const files = Object.fromEntries(["a.js", "deep/b.js", "deep/er/c c.txt", "正文.md", "empty", "z.sh"].map((f, i) => [f, i === 4 ? "" : `all of ${f}\n`.repeat(i + 1)]));
  git(base, "init", "-q", "-b", "main", main);
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(main, f)), { recursive: true }); fs.writeFileSync(path.join(main, f), text); }
  git(main, "add", "."); git(main, "commit", "-qm", "all");
  for (let seed = 3800; seed < 3808; seed++) {
    const rng = mulberry32(seed), at = path.join(base, `wt${seed}`), whole = rng() < 0.3, want = {}, odd = [], read = (f) => { try { return fs.readFileSync(path.join(at, f), "utf8"); } catch { return null; } };
    git(main, "worktree", "add", "-q", "-b", `b${seed}`, at);
    const dir = git(at, "rev-parse", "--absolute-git-dir").trim();
    // git writes the files in some order and its index last. Whatever is changed after that is somebody's work.
    for (const [f, text] of Object.entries(files)) {
      const k = rng();
      want[f] = text;
      if (k < 0.35) { fs.rmSync(path.join(at, f)); if (whole) want[f] = null; }
      else if (k < 0.55 && text) { want[f] = pick(rng, [text.slice(0, 3), "my own words\n"]); fs.writeFileSync(path.join(at, f), want[f]); odd.push(f); }
    }
    if (rng() < 0.5) { fs.writeFileSync(path.join(at, "mine"), "keep"); want.mine = "keep"; }
    if (!whole) {
      if (rng() < 0.5) fs.renameSync(path.join(dir, "index"), path.join(dir, "index.lock")); else fs.rmSync(path.join(dir, "index"));
      fs.writeFileSync(path.join(dir, "locked"), "initializing\n");
    } else if (rng() < 0.4) fs.writeFileSync(path.join(dir, "locked"), "mine, on a stick\n");
    const kept = whole && fs.existsSync(path.join(dir, "locked")), out = git(at, ...FINISH_ARGS), case_ = `seed ${seed}: ${JSON.stringify({ whole, want, odd, out })}`;
    for (const [f, text] of Object.entries(want)) assert.equal(read(f), text, `${f} (${case_})`);
    assert.deepEqual(out.trim().split("\n").filter(Boolean).sort(), whole ? [] : odd.sort(), `what may be half written is named (${case_})`);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => /lock|herdr/.test(f)), kept ? ["locked"] : [], `nothing is left of it, and a person's lock stays (${case_})`);
    assert.equal(git(at, "ls-files").split("\n").length, 7, `git knows all its files (${case_})`);
  }
});

test("Snapshot: it holds every file as it is this moment, also one that was changed as it was added, and runs no hook", POSIX, async () => {
  const { snapshot } = await import("../overlay/mods/agent-orchestrator/snapshot.js"), { createHash } = await import("node:crypto");
  const base = fs.mkdtempSync(path.join(fs.realpathSync(root), "shot "));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  for (let seed = 3900; seed < 3906; seed++) {
    const rng = mulberry32(seed), at = path.join(base, `r${seed}`), ran = path.join(base, `ran${seed}`), names = ["a.js", "deep/b.js", "正文.md"], put = (f, text) => { fs.mkdirSync(path.dirname(path.join(at, f)), { recursive: true }); fs.writeFileSync(path.join(at, f), text); };
    git(base, "init", "-q", "-b", "main", at);
    put("first", "x"); put(".gitignore", "*.log\n"); git(at, "add", "."); git(at, "commit", "-qm", "base");
    const hook = path.join(at, ".git/hooks/post-index-change"), past = Date.now() / 1000 - 60, now = { first: "x", ".gitignore": "*.log\n" };
    for (const f of names) { put(f, "aaaa"); fs.utimesSync(path.join(at, f), past, past); }
    git(at, "add", ".");
    // The same length, the same second: only the text tells it apart. Then a while passes.
    for (const f of names) {
      const k = rng();
      now[f] = k < 0.5 ? "bbbb" : k < 0.65 ? "longer text" : k < 0.8 ? null : "aaaa";
      if (now[f] === null) fs.rmSync(path.join(at, f)); else if (now[f] !== "aaaa") put(f, now[f]);
      if (now[f]) fs.utimesSync(path.join(at, f), past, past);
    }
    fs.utimesSync(path.join(at, ".git/index"), past, past);
    put("trace.log", "ignored"); if (rng() < 0.5) { put("new one", "n"); now["new one"] = "n"; }
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    for (const h of ["post-index-change", "pre-commit"]) fs.writeFileSync(path.join(path.dirname(hook), h), `#!/bin/sh\ntouch "${ran}"\n`, { mode: 0o755 });
    const index = fs.readFileSync(path.join(at, ".git/index")), id = await snapshot(at, null);
    const has = Object.fromEntries(git(at, "-c", "core.quotePath=false", "ls-tree", "-r", id).split("\n").map((l) => { const [, hash, f] = /^\S+ \S+ (\S+)\t(.*)$/.exec(l); return [f, hash]; }));
    const want = Object.fromEntries(Object.entries(now).filter(([, text]) => text !== null).map(([f, text]) => [f, createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex")]));
    assert.deepEqual(has, want, `seed ${seed}: ${JSON.stringify(now)}`);
    assert.deepEqual([fs.existsSync(ran), fs.readFileSync(path.join(at, ".git/index")).equals(index), fs.readdirSync(path.join(at, ".git")).filter((f) => f.includes("herdr"))], [false, true, []], `seed ${seed}: no hook ran, and the index is as it was`);
  }
});

test("Dialogs: whatever is queued, adding says what will become of it and moves nothing, and each field takes the cursor from its edge", () => {
  // Which child of which child the button is.
  const place = (view) => { const at = (n) => { if (n?.props?.id === "ao-q-enq") return []; for (const [i, k] of (n?.kids ?? []).entries()) { const rest = at(k); if (rest) return [i, ...rest]; } return null; }; return at(view.render(cx)); };
  for (let seed = 4000; seed < 4300; seed++) {
    const rng = mulberry32(seed), status = pick(rng, ["idle", "done", "working", "blocked", "error", ""]), paused = rng() < 0.5, items = Array.from({ length: Math.floor(rng() * 5) }, (_, i) => ({ id: `i${i}`, text: pick(rng, ["one", "two\nlines", "正文 😀"]) + i }));
    const program = pick(rng, [{ agent: true, key: "claude" }, { agent: true, key: "codex" }, { agent: true, key: "pi" }, { shell: true, key: "zsh" }]), st = program.shell ? "" : status, said = `seed ${seed}: ${JSON.stringify({ st, paused, items: items.length, program })}`;
    Object.assign(W, { shared: { "agent-orchestrator.queues-state": { byTerminal: items.length || paused ? { t1: { items, paused, inFlight: false, lastError: paused && rng() < 0.5 ? "it broke" : null } } : {} } }, terminals: () => [{ address: "t1", title: "One", state: "live", status: st, program }] });
    const view = open({ mode: "queue", overlay: "o1", terminal: "t1" }), says = drawn(view).text;
    assert.equal(says.includes("就绪）"), st === "idle" || st === "done", `it is called ready (${said})`);
    if (!st) assert.ok(says.includes("未检测到 Agent"), said);
    const before = place(view);
    assert.ok(before, said);
    view.inQueueText.set_value("a new one");
    drawn(view).click("ao-q-enq");
    assert.deepEqual([place(view), drawn(view).text.includes("恢复后才会发送"), drawn(view).text.includes("自动发送")], [before, paused, !paused], `the button moves, or it promises what will not be (${said})`);
    if (items.length) {
      const it = pick(rng, items);
      drawn(view).click(`ao-qe-${it.id}`);
      assert.deepEqual([view.inEdit.value(), view.inEdit.range, W.focused === view.inEdit], [it.text, { start: it.text.length, end: it.text.length }, true], `one types on behind the text (${said})`);
    }
  }
  // Around each text field is a border with some room, which is no part of the field.
  const make = { queue: (v) => { v.inQueueText.set_value("x"); }, profiles: (v) => drawn(v).click("ao-prof-new"), handoff() {}, "worktree-create"(v) { v.wtMain = "/r/app"; v.wtMany = v.profilesStore.profiles.slice(0, 2).map((p) => p.id); } };
  const seen = new Set();
  for (const [mode, act] of Object.entries(make)) {
    const view = open({ mode, overlay: "o1", terminal: "t1", folder: root });
    act(view);
    const edges = drawn(view).ids.filter((id) => id.startsWith("ao-f-"));
    assert.ok(edges.length, mode);
    for (const id of edges) {
      W.focused = null;
      drawn(view).click(id);
      assert.equal(W.focused, view[id.slice(5)], `${mode}: a click on the edge of ${id.slice(5)}`);
      seen.add(id.slice(5));
    }
  }
  assert.ok(seen.size >= 9, `only ${[...seen]}`);
});
