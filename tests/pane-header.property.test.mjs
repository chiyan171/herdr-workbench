// A pane's header: restarting its agent, its page buttons and what it shows, over made-up windows, machines and
// moments. The mod runs whole on a stand-in for Herdr. What a restart worker, a daemon or a program does is made up too.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { SAFE_CLOSE_KEY } from "../overlay/mods/tabs-names/tab-tools.js";
import { mulberry32 } from "./fuzz-rng.mjs";

const S = globalThis.__head = { shared: {}, runs: [], notes: [], D: {} }, realNow = Date.now, realFetch = globalThis.fetch;
const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const KIT = url(`
  const el = () => new Proxy({ kids: [], on: {}, id_: "" }, { get(o, k, me) {
    if (k in o) return o[k];
    if (typeof k === "symbol" || k === "then") return undefined;
    return (...a) => {
      if (k === "when") return a[0] ? a[1](me) : me;
      if (k === "id") o.id_ = String(a[0]); else if (k === "child") o.kids.push(a[0]); else if (k === "children") o.kids.push(...a[0]);
      else if (k.startsWith("on_")) o.on[k + (typeof a[0] === "string" ? ":" + a[0] : "")] = a.at(-1);
      return me;
    };
  } });
  export class View {}
  export const div = el, svg = el, image = el, v_flex = el, h_flex = el;`);
const HERDR = url(`
  const S = globalThis.__head, D = S.D;
  export const spaces = () => D.spaces ?? [], panes = () => D.panes ?? [], terminals = () => D.terminals ?? [], machines = () => D.machines ?? [], focused = () => null, props = () => S.props;
  export const shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.shared[k] = v; };
  export const run = (...a) => { S.runs.push(a); S.run?.(...a); }, notify = (n) => { S.notes.push(n); }, openOverlay = () => 1, closeOverlay = () => {};
  export const exec = (...a) => S.exec(...a), hc = (args) => S.hc(args), readTextFile = async (p) => S.files?.[p] ?? null;
  export const home = () => S.home, appHome = () => "/app", checking = () => false, layout = () => ({}), window = () => ({ platform: S.platform });
  export const theme = () => new Proxy({}, { get: () => "#112233" });`);
const hooks = registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base") ? { url: KIT, shortCircuit: true } : spec === "herdr" ? { url: HERDR, shortCircuit: true } : next(spec, ctx) });
after(() => { hooks.deregister(); Date.now = realNow; globalThis.fetch = realFetch; });

const NODE_BIN = Symbol.for("herdr.nodeBin.v1");
const find = (node, id) => (node?.id_ === id ? node : (node?.kids ?? []).map((k) => find(k, id)).find(Boolean));
const words = (node) => (typeof node === "string" ? node : (node?.kids ?? []).map(words).filter(Boolean).join(" "));
const turn = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((done) => setImmediate(done)); };
function reset() {
  Object.assign(S, { shared: {}, runs: [], notes: [], files: {}, home: "/Users/me", platform: "macos", run: null, hc: async () => ({ code: 1, stdout: "" }), exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  for (const k of Object.keys(S.D)) delete S.D[k];
  globalThis[NODE_BIN] = undefined;
}

// ---- Restarting an agent ----------------------------------------------------------------------

const RULE = "─".repeat(40), SCREEN = { empty: `Claude\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts`, draft: `Claude\n${RULE}\n❯ half a thought\n${RULE}\n  ? for shortcuts`, blank: "\n" };

/**
 * One tab with an agent in it, and a person who presses restart while the agent and its input box change.
 * Time stands still while the mod works, and goes on by \`wait\`. The queue and the restart worker answer as the real
 * ones do: late, never, with a refusal, or by dying half way.
 */
async function restarts(seed, Pane) {
  const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)], chance = (p) => r() < p, trail = [];
  reset();
  let now = 1.8e12, alive = true, told = null, pid = 2, copies = new Map();
  Date.now = () => now;
  const at = () => `seed ${seed}: ${trail.join(" · ")}`, bare = chance(0.5); // no shell under the agent: its pane ends with it
  const argv = ["claude", "--resume", "sess-0001"], box = { screen: "empty", state: "idle" };
  const holds = new Set(), locks = new Set();
  S.D.spaces = [{ id: "s1", name: "work", folder: "/w", machine: null, tabs: [{ id: "tb1", name: "One" }] }];
  S.D.terminals = [{ address: "t1", id: "t1", state: "live", pid: 1, argv: bare ? argv : ["/bin/zsh", "-il"], status: { app: "claude", state: "idle" }, foreground: { pid: 2, name: "claude", argv, cwd: "/w" }, labels: chance(0.5) ? { "herdr.pinned": "1" } : {}, cwd: "/w" }];
  const pinned = Boolean(S.D.terminals[0].labels["herdr.pinned"]), named = chance(0.5) ? "Mine" : null;
  S.D.panes = [{ pane: "p1", tab: "tb1", terminal: "t1", name: named, status: "idle", cwd: "/w", zoomed: false, program: { key: "claude", name: "Claude", agent: true, shell: false } }];
  S.shared["agent-orchestrator.queue-counts"] = { t1: { count: int(3) } };
  if (chance(0.3)) S.shared["agents.unread"] = { t1: { left: true } };
  S.hc = async () => (box.screen === "none" ? new Promise(() => {}) : { code: 0, stdout: SCREEN[box.screen] });

  // Each pane has a copy of the mod, which stops with it.
  const copy = (pane) => {
    const c = { gone: false, view: new Pane() };
    const alive_ = (fn) => (...a) => (c.gone ? new Promise(() => {}) : fn(...a));
    c.cx = { notify() {}, stop_propagation() {}, sleep: alive_(async (ms) => { if (ms < 4000) now += ms; else await turn(8); await turn(1); if (c.gone) await new Promise(() => {}); queue(); }), timer: { after() {} }, spawn(fn) { Promise.resolve().then(() => fn(c.cx)).catch((e) => { throw e; }); } };
    const props = { pane }, { render, init } = c.view;
    c.draw = () => { S.props = props; const out = render.call(c.view, c.cx); return out; };
    S.props = props; init.call(c.view, props, c.cx);
    c.view._runRestartWorker = alive_(worker);
    copies.set(pane, c);
    return c;
  };
  const close = (pane) => {
    assert.ok(S.D.panes.length > 1 || !S.D.panes.some((p) => p.pane === pane), `the last pane goes, and the tab with it (${at()})`);
    S.D.panes = S.D.panes.filter((p) => p.pane !== pane);
    if (copies.has(pane)) copies.get(pane).gone = true;
  };
  S.run = (name, a) => {
    if (name === "pane.split" && chance(0.9)) {
      S.D.panes = [...S.D.panes, { pane: "p2", tab: "tb1", terminal: "t2", name: null, status: null, cwd: "/w", program: { key: "zsh", name: "zsh", shell: true } }];
      copy("p2");
    }
    if (name === "pane.close") close(a.pane);
    if (name === "pane.rename") S.D.panes.find((p) => p.pane === a.pane).name = a.name;
    if (name === "terminal.pin") S.pinned = a;
  };

  // The queue takes a hold after a while, or is stuck and takes it when nobody waits any more.
  const slow = chance(0.15), refuses = chance(0.1); let asked = 0;
  const queue = () => {
    const ops = S.shared["agent-orchestrator.queue-op"] ?? [];
    if (!ops.length || (slow && asked++ < 400)) return;
    S.shared["agent-orchestrator.queue-op"] = [];
    for (const op of ops) {
      if (op.kind === "restart-hold") { if (!refuses) holds.add(op.token); S.shared["agent-orchestrator.restart-ack"] = { token: op.token, kind: "hold", ok: !refuses, reason: "the disk is full" }; }
      if (op.kind === "restart-release") { holds.delete(op.token); released.push(op); }
    }
  };
  const released = [];
  let ended = false, resumed = false, breaks = pick(["", "", "", "before", "after", "crash"]);
  const worker = async (action, payload) => {
    trail.push(action); await turn(1); queue();
    if (action === "lock-release") { locks.delete(payload.token); return { ok: true }; }
    if (action === "lock-acquire") { locks.add(payload.token); return { ok: true }; }
    if (action === "preflight") return { ok: true, allowed: true, tier: "A", mode: "resume", address: "t1", agent: "claude", fgPid: pid, fgName: "claude", fgArgv: argv, sessionId: "sess-0001", shellWrapped: !bare, needsConfirm: box.screen !== "empty" || box.state !== "idle", confirmReason: why() };
    const ends = action === "end-direct" || action === "restart-shell-wrapped";
    if (ends) {
      // The one moment that counts: what was in the box is gone now, and the work it did.
      const need = why();
      assert.ok(!need || (told && now - told.at < 3000 && need.split("、").every((w) => told.text.includes(w))), `it is ended with ${need}, and the person heard "${told?.text ?? "nothing"}" (${at()})`);
      assert.ok((S.shared["agent-orchestrator.queue-counts"].t1.count === 0) || holds.size, `the queue is not held (${at()})`);
      if (action === "restart-shell-wrapped") locks.add(payload.token);
      if (breaks === "before") { if (action === "restart-shell-wrapped") locks.delete(payload.token); return { ok: false, ended: false, abortedBeforeExit: true, reason: "it began to work" }; }
      ended = true;
      if (bare) { alive = false; close("p1"); }
      if (action === "end-direct") return { ok: breaks !== "after", ended: true, mode: "resume", sessionId: "sess-0001", launchArgv: argv, reason: "no" };
    }
    if (breaks === "crash") return { ok: false, code: "worker-crash", reason: "it died" };
    if (breaks === "after") { locks.delete(payload.token); return { ok: false, reason: "it did not start", retryAvailable: true, retrySpec: { address: "t1", mode: "resume", agent: "claude" } }; }
    locks.delete(payload.token); resumed = true; pid++;
    return { ok: true, verified: true, mode: "resume" };
  };
  const why = () => [box.screen === "draft" && "草稿", ["blank", "none"].includes(box.screen) && "没能读到", box.state === "working" && "正在执行"].filter(Boolean).join("、");

  copy("p1");
  let pressed = 0;
  for (let step = 0; step < 10 && !ended; step++) {
    const k = r();
    if (k < 0.25) { box.screen = pick(["empty", "empty", "draft", "draft", "blank", "none"]); trail.push(`box ${box.screen}`); }
    else if (k < 0.4) { box.state = pick(["idle", "working"]); S.D.terminals[0].status = { app: "claude", state: box.state }; S.D.panes[0].status = box.state; trail.push(box.state); }
    else if (k < 0.5) { now += pick([500, 2900, 3100, 9000]); trail.push("waits"); }
    else {
      if (breaks && pressed > 2) breaks = "";
      trail.push("press"); pressed++;
      const c = copies.get("p1"), notes = S.notes.length, button = find(c.draw(), "ph-restart-p1");
      button.on.on_click({}, c.cx);
      for (let i = 0; i < 400; i++) {
        await turn(1); queue();
        for (const x of [...copies.values()]) if (!x.gone) x.draw();
        if (i > 12 && [...copies.values()].every((x) => x.gone || !x.view.restartingTerminals.size) && !S.shared["pane-names.restart-takeover"] && !Object.keys(S.shared["session-manager.restarting"] ?? {}).length) break;
      }
      const note = S.notes.slice(notes).at(-1);
      assert.ok(note || resumed, `the person hears nothing (${at()})`);
      told = note?.title === "再点一次确认重启" ? { text: note.body, at: now } : null;
      // All that was taken is given back, whatever went wrong.
      asked = 1e9; await turn(4); queue();
      assert.deepEqual([[...holds], [...locks], S.shared["session-manager.restarting"] ?? {}], [[], [], {}], `the queue, the lock and the mark are free again (${at()})`);
      for (const op of released.splice(0)) if (op.newTerminal === null && !slow && !refuses) assert.equal(op.sameSession, !ended || resumed, `the queue goes on only with the session it was for (${at()})`);
      if (S.D.panes.length === 2) assert.fail(`a pane is left over (${at()})`);
    }
  }
  if (ended && bare && !breaks) {
    const [p] = S.D.panes;
    assert.ok(resumed && p.terminal === "t2", `the agent runs again, in the pane beside it (${at()})`);
    assert.equal(p.name, named, `it keeps its name (${at()})`);
    assert.equal(S.pinned?.terminal === "t2", pinned, `it stays pinned (${at()})`);
    if (S.shared["agents.unread"]) assert.ok(S.shared["agents.unread"].t2 && !S.shared["agents.unread"].t1, `it stays unread (${at()})`);
  }
  S.pinned = null;
  return ended;
}

test("a restart ends no work and loses no text the person was not told of, comes to its end without the pane it began in, and gives back all it took", async () => {
  const { default: Pane } = await import("../overlay/mods/pane-names/main.js");
  let ended = 0;
  try { for (let i = 0; i < 260; i++) ended += Number(await restarts(9100 + i, Pane)); } finally { Date.now = realNow; }
  assert.ok(ended > 60, `only ${ended} were restarted`);
});

// ---- The page buttons and the folder ----------------------------------------------------------

/** What the header of the one pane draws. */
async function header(pane, extra = {}) {
  const { default: Pane } = await import("../overlay/mods/pane-names/main.js");
  S.props = { pane: "p1" };
  S.D.panes = [{ pane: "p1", tab: "tb1", terminal: "t1", status: null, cwd: "/w", ...pane }];
  S.D.spaces = [{ id: "s1", name: "work", folder: "/w", machine: null, tabs: [{ id: "tb1", name: "One", ...extra }] }];
  const jobs = [], view = new Pane(), cx = { notify() {}, stop_propagation() {}, write_to_clipboard() {}, sleep: async () => { await turn(1); }, spawn(fn) { jobs.push(fn(cx)); }, timer: { after() {} } };
  view.init({}, cx);
  return { view, cx, draw: () => { S.props = { pane: "p1" }; return view.render(cx); }, done: async () => { while (jobs.length) await jobs.shift(); await turn(2); } };
}

test("on every system the folder is short under the home, a file is shown in its folder, and only a real failure is one", async () => {
  for (let seed = 9400; seed < 9560; seed++) {
    const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)];
    reset();
    S.platform = pick(["macos", "linux", "windows"]);
    const win = S.platform === "windows", sep = win ? "\\" : "/", name = () => pick(["work", "my app", "它", "me2", "a'b", "x"]), rest = Array.from({ length: int(4) }, name);
    S.home = win ? "C:\\Users\\me" : pick(["/Users/me", "/home/me"]);
    // A folder whose name only begins like the home is not in it.
    const under = r() < 0.6, root = under ? S.home : pick([`${S.home}2`, win ? "D:" : "/srv"]), cwd = [root, ...rest].join(sep), at = `seed ${seed}: ${cwd} on ${S.platform}`;
    const slashes = win && r() < 0.5 ? cwd.replaceAll("\\", "/") : cwd, h = await header({ cwd: slashes, program: { name: "zsh", shell: true } });
    const seen = words(h.draw());
    assert.ok(seen.split(" ").length && seen.includes(under ? `~${rest.map((x) => `/${x}`).join("")}` : slashes), `${at} reads "${seen}"`);
    assert.equal(seen.includes("~"), under, `${at} reads "${seen}"`);

    // explorer.exe says 1 whatever happened. Everything else says what it did.
    const fails = r() < 0.4, file = [cwd, "page.html"].join(sep), ran = [];
    S.shared["herdr.fileTabs"] = { [`s1\nhtml-browser\n${file}`]: "tb1" };
    S.exec = async (cmd, args) => { ran.push([cmd, ...args]); return /explorer/i.test(cmd) ? { code: 1, stdout: "", stderr: "" } : { code: fails ? 1 : 0, stdout: "", stderr: "" }; };
    const page = await header({ cwd, program: { name: "terminal-browser", key: "terminal-browser" } });
    find(page.draw(), "reveal-html-finder-p1").on.on_click({}, page.cx);
    await page.done();
    const call = ran.find((c) => c.join(" ").includes(win ? "explorer" : S.platform === "linux" ? "xdg-open" : "-R"));
    assert.ok(call, `${at}: something is opened`);
    assert.ok(call.join(" ").includes(S.platform === "linux" ? cwd : file.replaceAll("'", win ? "''" : "'")), `${at}: it is the folder of the page, not ${call.join(" ")}`);
    assert.equal(S.notes.some((n) => n.level === "error"), fails, `${at}: ${fails ? "the failure is told" : "nothing is called a failure that was none"}`);
  }
});

test("the mark button finds its page however it is named, starts the service that shows it, and never waits for ever", async () => {
  for (let seed = 9600; seed < 9720; seed++) {
    const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)];
    reset();
    const page = pick([`http://localhost:${3000 + int(9)}/a/${int(99)}`, `https://example.com/${int(99)}`, `http://192.168.1.${int(200)}:8080/x`, `http://127.0.0.1:${4000 + int(9)}/`, `https://www.baidu.com/s?wd=${int(99)}`]);
    const how = pick(["shared", "url", "argv", "tab"]), node = pick(["/opt/homebrew/bin/node", "/Users/me/.volta/bin/node", "/usr/local/bin/node", "/Users/me/.nvm/versions/node/v24.1.0/bin/node"]), at = `seed ${seed}: ${page} known by its ${how}`;
    // Another page is open beside it, and an ordinary terminal.
    S.shared["herdr.webTabs"] = { "s1\nweb-browser\nhttps://other.example/1": "tb9", ...(how === "shared" && { [`s1\nweb-browser\n${page}`]: "tb1" }) };
    let up = r() < 0.4, hangs = !up && r() < 0.3, refuses = r() < 0.2;
    const state = '{"port":1,"token":"x"}', sent = [], started = [];
    if (up) S.files["/app/data/browser-annotator/daemon.json"] = state;
    S.exec = async (cmd, args) => {
      if (args.some((a) => String(a).includes("command -v node"))) return { code: 0, stdout: node, stderr: "" };
      if (args.some((a) => String(a).endsWith("annotator-daemon.mjs"))) { started.push(args); up = true; S.files["/app/data/browser-annotator/daemon.json"] = state; }
      return { code: 0, stdout: "", stderr: "" };
    };
    globalThis.fetch = (where, init) => {
      if (hangs || !up) return hangs ? new Promise(() => {}) : Promise.reject(new Error("refused"));
      if (String(where).endsWith("/visibility")) { sent.push(JSON.parse(init.body)); return Promise.resolve(Response.json({}, { status: refuses ? 500 : 200 })); }
      return Promise.resolve(Response.json({ ok: true }));
    };
    const h = await header({ program: { name: "terminal-browser", key: how === "tab" ? "x" : "terminal-browser" }, title: how === "tab" ? null : "A page", ...(how === "url" && { url: page }), ...(how === "argv" && { argv: ["terminal-browser", "open", page] }) }, how === "tab" ? { name: `🌐 ${page}` } : {});
    const button = () => find(h.draw(), "toggle-web-annotator-p1");
    assert.ok(button(), `${at}: it has the button`);
    button().on.on_click({}, h.cx);
    const over = await Promise.race([h.done().then(() => true), new Promise((done) => setTimeout(done, 3000).unref())]);
    assert.ok(over, `${at}: it waits for ever`);
    const works = !hangs && !refuses;
    if (!hangs) {
      assert.ok(sent.length === 1 && sent[0].urlMatch.includes(page.replace(/\/$/, "")) && sent[0].mode === "expand", `${at}: the page that is meant is ${JSON.stringify(sent)}`);
      if (started.length) assert.ok(started[0].includes(node), `${at}: the service runs with the node that is there, not ${started[0]}`);
    }
    assert.equal(/标注中/.test(words(button())), works, `${at}: the button says what is so`);
    assert.equal(S.notes.some((n) => n.level === "error"), !works, `${at}: a failure is told`);

    const plain = await header({ program: { name: "zsh", key: "zsh", shell: true }, title: pick(["zsh", "vim notes.md", "10 files", "make web"]) });
    S.shared["herdr.webTabs"] = {};
    assert.ok(!find(plain.draw(), "toggle-web-annotator-p1"), `${at}: a terminal has no such button`);
    // A tab that is called by a bare address, as a browser on the network names it.
    const bare = pick([`localhost:${3000 + int(9)}`, `127.0.0.1:${4000 + int(9)}/a`, `192.168.${int(256)}.${int(256)}:8080/x`, `10.${int(256)}.${int(256)}.${int(256)}`, `172.${16 + int(16)}.0.${int(256)}:3000`, "www.baidu.com/s"]);
    assert.ok(find((await header({ program: { name: "x", key: "x" }, title: null }, { name: bare })).draw(), "toggle-web-annotator-p1"), `${at}: ${bare} has the button`);
  }
  globalThis.fetch = realFetch;
});

test("a service is started and left alone: who starts it gets its answer at once, whatever the folder is called", { skip: process.platform === "win32" && "started by sh elsewhere" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pane head's ")), node = path.join(dir, "node");
  // A program that stays, as a service does, and writes down that it runs.
  fs.writeFileSync(node, `#!/bin/sh\necho $$ >> "${dir}/ran"\nexec sleep 8\n`, { mode: 0o755 });
  try {
    for (let seed = 9800; seed < 9804; seed++) {
      const r = mulberry32(seed), calls = [];
      reset();
      globalThis[NODE_BIN] = node;
      S.exec = async (cmd, args) => { calls.push([cmd, args.map((a) => String(a).replace("/app/data", `${dir}/d ${Math.floor(r() * 99)}`))]); return { code: 0, stdout: "", stderr: "" }; };
      globalThis.fetch = () => Promise.reject(new Error("refused"));
      const h = await header({ program: { name: "zsh", shell: true } });
      await (seed % 2 ? h.view.ensureAnnotatorDaemon(h.cx) : h.view._ensureSessionDaemon(h.cx));
      const [cmd, args] = calls.find(([c]) => c === "sh"), was = fs.existsSync(`${dir}/ran`) ? fs.readFileSync(`${dir}/ran`, "utf8").length : 0;
      if (seed % 2 === 0) fs.mkdirSync(args.at(-1), { recursive: true });
      const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] }); // as Herdr does: it waits until both pipes are closed
      const free = await Promise.race([new Promise((done) => child.on("close", () => done(true))), new Promise((done) => setTimeout(done, 2500))]);
      assert.ok(free, `seed ${seed}: it holds the pipe of who started it`);
      for (let i = 0; i < 60 && !(fs.existsSync(`${dir}/ran`) && fs.readFileSync(`${dir}/ran`, "utf8").length > was); i++) await new Promise((done) => setTimeout(done, 20));
      assert.ok(fs.readFileSync(`${dir}/ran`, "utf8").length > was, `seed ${seed}: it runs`);
    }
  } finally {
    globalThis.fetch = realFetch;
    globalThis[NODE_BIN] = undefined;
    for (const pid of fs.existsSync(`${dir}/ran`) ? fs.readFileSync(`${dir}/ran`, "utf8").split("\n").filter(Boolean) : []) { try { process.kill(Number(pid)); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the buttons of a pane stand there with and without the pointer, do what they say to that pane, and its ✕ leaves the question to the title bar", async () => {
  for (let seed = 9900; seed < 9980; seed++) {
    const r = mulberry32(seed), pick = (list) => list[Math.floor(r() * list.length)];
    reset();
    const zoomed = r() < 0.4, agent = r() < 0.5, h = await header({ zoomed, status: agent ? pick(["idle", "working"]) : null, program: agent ? { key: "claude", name: "Claude", agent: true } : { key: "zsh", name: "zsh", shell: true } }), at = `seed ${seed}`;
    const ids = (n) => (n?.id_?.startsWith("ph-") ? [n.id_] : []).concat((n?.kids ?? []).flatMap(ids)), before = ids(h.draw());
    (function enter(n) { n?.on?.on_hover?.(true, h.cx); n?.kids?.forEach(enter); })(h.draw());
    assert.deepEqual(ids(h.draw()), before, `${at}: a button comes or goes as the pointer does`);
    const four = ["ph-r-p1", "ph-d-p1", "ph-z-p1", "ph-x-p1"], id = pick(four);
    assert.deepEqual(before.slice(-4), four, at);
    find(h.draw(), id).on.on_click({}, h.cx);
    const want = { "ph-r-p1": [["pane.split", { direction: "right", pane: "p1" }]], "ph-d-p1": [["pane.split", { direction: "down", pane: "p1" }]], "ph-z-p1": [["pane.zoom", { pane: "p1" }]], "ph-x-p1": [] }[id];
    assert.deepEqual([S.runs, S.shared[SAFE_CLOSE_KEY]?.paneId ?? null], [want, id === "ph-x-p1" ? "p1" : null], `${at}: ${id}`);
  }
});
