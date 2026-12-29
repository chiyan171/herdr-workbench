// SP1-SP7: the session panel itself, clicked and typed into while its workers answer late, wrongly or not at all.
// Its workers are the real ones on terminals of agent-desk.mjs, or a list the test keeps; its clock takes no time.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import { runSaveStateAction, runSendBatchAction, runSettleAction, runSuspendAction } from "../overlay/mods/session-manager/session-suspend.mjs";
import { runRetryLaunchAction, runShellWrappedRestart } from "../overlay/mods/session-manager/session-restart.mjs";
import { AGENTS, NAMES, makeDesk, noTime, split } from "./agent-desk.mjs";
import { dice } from "./fuzz-rng.mjs";
import { W, find, install, makeCx, reset, words } from "./mod-window.mjs";

// Files answer at once, so that no wait of the panel is over before them.
const FS = `data:text/javascript,${encodeURIComponent(`import fs from "node:fs"; const now = (k) => async (...a) => fs[k + "Sync"](...a);
export const readFile = now("readFile"), writeFile = now("writeFile"), unlink = now("unlink"), mkdir = now("mkdir"), stat = now("stat"), access = now("access"), readdir = now("readdir"); export default { readFile, writeFile, unlink, mkdir, stat, access, readdir };`)}`;
const hooks = [install(), registerHooks({ resolve: (spec, ctx, next) => (spec === "fs/promises" && ctx.parentURL?.includes("/mods/") ? { url: FS, shortCircuit: true } : next(spec, ctx)) })];
after(() => hooks.forEach((h) => h.deregister()));
globalThis[Symbol.for("herdr.nodeBin.v1")] = process.execPath;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let made = 0;

/** A window with the panel in it. `answer(script, args)` is what its workers say; `list()` are the sessions of this computer, `there()` those of an SSH machine. */
async function panel(over, { props = { standalone: true }, list = () => ({ sessions: [] }), there = () => ({ sessions: [] }), answer = () => ({}), slow = () => 5, D = {} } = {}) {
  reset({ appHome: path.join(W.home, `app${++made}`), ...over });
  fs.cpSync(fileURLToPath(new URL("../overlay/mods/session-manager/remote-agent.py", import.meta.url)), path.join(W.appHome, "mods/session-manager/remote-agent.py"));
  fs.mkdirSync(path.join(W.appHome, "data/session-manager"), { recursive: true });
  Object.defineProperties(W.D, Object.getOwnPropertyDescriptors(D));
  W.D.props = props;
  const say = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
  W.exec = async (cmd, args, opts = {}) => {
    const name = path.basename(String(args[0]));
    if (cmd === "test") return say({});
    try {
      if (name === "session-index.mjs") {
        const data = JSON.stringify({ ts: Date.now(), trashed: [], ...list() });
        await wait(slow("index"));
        fs.mkdirSync(path.dirname(args[1]), { recursive: true });
        fs.writeFileSync(args[1], data);
        return say({});
      }
      const k = args.indexOf("op");
      if (opts.on) { if (k < 0) { const data = structuredClone(there()); await wait(slow("index")); return say(data); } await wait(slow("op")); return say(await answer("op", args[k + 1], JSON.parse(args[k + 2]), opts.on)); }
      if (name === "session-ops.mjs") { await wait(slow("op")); return say(await answer("op", args[3], JSON.parse(args[4]), "")); }
      if (name === "session-restart.mjs") return say(await answer("restart", args[2], JSON.parse(fs.readFileSync(args[3], "utf8")), args[1]));
      if (name === "session-suspend.mjs") return say({ ok: true, ...await answer("suspend", args[2], JSON.parse(fs.readFileSync(args[3], "utf8")), args[1]) });
      return { code: 1, stdout: "", stderr: `no ${name}` };
    } catch (e) { return { code: 1, stdout: "", stderr: String(e?.message ?? e) }; }
  };
  return start();
}
/** The panel as after a start of the window: nothing in memory. */
async function start() {
  delete globalThis.__herdrSessionManagerCache2;
  const { default: Panel } = await import(`../overlay/mods/session-manager/main.js?panel=${++made}`);
  const cx = makeCx(), p = new Panel();
  cx.sleep = wait;
  p.init({}, cx);
  const say = { stop_propagation() {}, notify: cx.notify };
  return {
    p, cx, view: () => p.render(cx),
    click(id) { const n = find(p.render(cx), id); assert.ok(n?.on.on_click, `there is no ${id}`); n.on.on_click({}, cx); },
    key(key) { p.render(cx).on.on_key_down({ key, modifiers: {} }, Object.assign(cx, say)); },
  };
}
const session = (id, k, more = {}) => ({ id, agent: "claude", title: `Task ${k}`, directory: "/w/app", timestamp: new Date(1766000000000 + k * 60000).toISOString(), message_count: 4, resume_command: ["claude", "--resume", id], ...more });
const inArgv = (argv) => (/^\/bin\/(?:z?sh)$/.test(argv[0]) ? split(argv.at(-1).split("; exec ")[0].split(" && ").at(-1)) : argv);

test("SP1: however often and for whichever space a session is clicked, it is started once, and not at all while it runs", async () => {
  await noTime(async () => {
    for (let i = 0; i < 50; i++) {
      const seed = 20276000 + i, d = dice(seed), all = Array.from({ length: 1 + d.int(4) }, (_, k) => session(d.uuid(), k, { machine: d.pick(["", "", "box"]) }));
      const spaces = [["s1", ""], ["s2", ""], ["r1", "box"], ["r2", "box"]].map(([id, machine], k) => ({ id, name: id, folder: "/w/app", machine, active: !k, tabs: [] })), terminals = [], started = [];
      const elsewhere = new Set(all.filter(() => d.chance(0.25)).map((s) => s.id)), late = d.pick([5, 300, 2500]);
      const { p, cx } = await panel({ onRun: (what, a) => {
        if (what !== "tab.new" && what !== "space.new") return;
        const id = inArgv(a.argv).at(-1), s = all.find((x) => x.id === id);
        started.push(id);
        setTimeout(() => terminals.push({ address: `${s.machine ? `${s.machine}/` : ""}t${terminals.length}`, state: "live", argv: a.argv, foreground: { pid: 7, name: "claude", argv: ["claude", "--resume", id], cwd: "/w/app" }, status: { app: "claude-code", state: "idle" } }), d.int(1500));
      } }, { D: { spaces, terminals, machines: [{ name: null, layout: "ready" }, { name: "box", layout: "ready" }] }, slow: () => late,
        list: () => ({ sessions: all.filter((s) => !s.machine) }), answer: (_w, action, { items }) => ({ failed: [], running: action === "running" ? items.filter((x) => elsewhere.has(x.id)).map((x) => ({ agent: x.agent, id: x.id, pid: 99 })) : [] }) });
      await wait(20000);
      const clicked = new Set(), log = [];
      for (let k = 2 + d.int(6); k > 0; k--) {
        const s = d.pick(all), own = spaces.filter((x) => x.machine === s.machine), to = d.pick([null, null, ...own.map((x) => x.id)]);
        clicked.add(s.id);
        log.push(`${all.indexOf(s)}${to ? `>${to}` : ""}`);
        p.openSession(s, cx, { targetSpaceId: to });
        await wait(d.pick([0, 0, 40, 400, 3000]));
      }
      await wait(30000);
      const told = `seed ${seed}: ${log.join(" ")}`;
      assert.deepEqual([...started].sort(), all.map((s) => s.id).filter((id) => clicked.has(id) && !elsewhere.has(id)).sort(), told);
      if ([...clicked].some((id) => elsewhere.has(id))) assert.ok(W.notifies.some((n) => /另一个窗口/.test(n.body)), `${told}: nothing said about the one that runs elsewhere`);
    }
  });
});

test("SP2: a pin, archive, delete and undo show at once, what was refused comes back, and a list read meanwhile undoes none of them", async () => {
  await noTime(async () => {
    for (let i = 0; i < 70; i++) {
      const seed = 20276200 + i, d = dice(seed), all = new Map(Array.from({ length: 3 + d.int(5) }, (_, k) => [`id-${k}`, { ...session(`id-${k}`, k, { machine: d.pick(["", "", "box"]) }), pinned: d.chance(0.2), archived: d.chance(0.2), gone: false }]));
      let refuse = false;
      // What the disk holds; `list` is what a reader sees of it when it starts.
      const held = (on) => { const own = [...all.values()].filter((s) => s.machine === on); return { sessions: own.filter((s) => !s.gone).map(({ gone, ...s }) => ({ ...s, hidden: s.archived })), trashed: own.filter((s) => s.gone).map((s) => ({ ...s, deleted_at: 1 })) }; };
      const { p, cx } = await panel({}, { slow: (what) => (what === "index" ? d.int(900) : d.int(300)), D: { machines: [{ name: null, layout: "ready" }, { name: "box", layout: "ready" }] }, list: () => held(""), there: () => held("box"),
        answer: (_w, action, { items }) => {
          const no = refuse;
          if (no) throw new Error("the records are locked");
          for (const { id } of items ?? []) {
            const s = all.get(id);
            if (/pin$/.test(action)) s.pinned = action === "pin";
            if (/archive$/.test(action)) s.archived = action === "archive";
            if (action === "delete" || action === "restore") s.gone = action === "delete";
          }
          return { failed: [], running: [] };
        } });
      await wait(20000);
      const want = new Map([...all].map(([id, s]) => [id, { pinned: s.pinned, archived: s.archived, gone: s.gone }])), log = [];
      const shown = () => Object.fromEntries([...all.keys()].map((id) => { const s = p.sessions.find((x) => x.id === id); return [id, s ? { pinned: Boolean(s.pinned), archived: Boolean(s.archived), gone: false } : { gone: true }]; }));
      const must = () => Object.fromEntries([...want].map(([id, s]) => [id, s.gone ? { gone: true } : s]));
      refuse = d.chance(0.25);
      for (let k = 1 + d.int(refuse ? 1 : 5); k > 0; k--) {
        const s = d.pick(p.sessions), what = d.pick(["pin", "archive", "delete", "read", "undo"]), before = structuredClone([...want]);
        log.push(what);
        if (what === "read") { if (d.chance(0.5)) p.ensureLoaded(cx, { force: true, silent: true }); else p.reconcileRemoteMachines(cx, { trigger: "manual", targetMachine: "box" }); }
        else if (what === "undo") {
          const u = p.undoBanner;
          if (u) { for (const x of u.items) Object.assign(want.get(x.id), u.kind === "delete" ? { gone: false } : { archived: false }); p.executeUndo(cx); }
        } else if (s) {
          const w = want.get(s.id);
          if (what === "pin") { w.pinned = !w.pinned; p.togglePin(s, cx); }
          if (what === "archive") { w.archived = !w.archived; p.toggleArchive(s, cx); }
          if (what === "delete") { w.gone = true; p.deleteSessionsImmediate([s], new Map(), cx); }
        }
        assert.deepEqual(shown(), must(), `seed ${seed}: ${log.join(" ")}, at once`);
        if (refuse && what !== "read") for (const [id, x] of before) want.set(id, x);
        await wait(d.pick([0, 0, 100, 500, 1500]));
      }
      await wait(30000);
      assert.deepEqual(shown(), must(), `seed ${seed}: ${log.join(" ")}${refuse ? ", refused" : ""}, in the end`);
    }
  });
});

test("SP3: while nothing in the window changes, only the list being read again draws the panel again, once, and not time or a size it had", async () => {
  await noTime(async () => {
    for (let i = 0; i < 40; i++) {
      const seed = 20276400 + i, d = dice(seed), all = Array.from({ length: 1 + d.int(6) }, (_, k) => session(d.uuid(), k)), standalone = d.chance(0.5);
      const terminals = all.filter(() => d.chance(0.4)).map((s, k) => ({ address: `t${k}`, state: "live", argv: ["/bin/zsh"], foreground: { pid: 50 + k, name: "claude", argv: s.resume_command, cwd: "/w/app" }, status: { app: "claude-code", state: "idle" } }));
      let reads = 0;
      const w = await panel({}, { props: { standalone }, list: () => { reads++; return { sessions: all }; }, D: { terminals, settings: { zoom: d.pick([1, 1, 1.25, 0.9]) }, spaces: [{ id: "s1", name: "app", folder: "/w/app", active: true, tabs: [] }] } });
      const size = { width: (standalone ? 700 : 240) + d.int(500), height: 300 + d.int(600) }, resize = (v, s) => v.on.on_size_change(s, w.cx);
      await wait(20000);
      resize(w.view(), size);
      w.view();
      for (const t of W.timers.filter((t) => t.every)) t.fn(w.cx);
      await wait(20000);
      let view = w.view();
      const was = W.redraws - reads, told = `seed ${seed}: ${JSON.stringify(size)}`;
      for (let k = 2 + d.int(5); k > 0; k--) {
        for (const t of W.timers.filter((t) => t.every && !t.off)) t.fn(w.cx);
        await wait(5000);
        if (d.chance(0.6)) resize(view, { width: size.width + d.int(40) / 100, height: size.height + d.int(40) / 100 });
      }
      assert.ok(W.redraws - reads <= was, `${told}: ${W.redraws - reads - was} times`);
      // Another panel of the same kind, opened later, is as wide as the last one from its first drawing on.
      const again = new w.p.constructor();
      again.init({}, w.cx);
      const first = again.render(w.cx), draws = W.redraws;
      first.on.on_size_change(size, w.cx);
      assert.equal(W.redraws, draws, `${told}: drawn again with the size it was drawn for`);
    }
  });
});

/** Spaces with tabs with agents in them, and a panel over them. A tab or space the panel asks for is made. */
async function office(d, { drafts = () => "" } = {}) {
  const desk = makeDesk({ sendMs: 300 }), state = { ready: true }, restarts = [];
  let seats = 0;
  const spaces = Array.from({ length: 1 + d.int(3) }, (_, k) => ({ id: `s${k}`, name: `space ${k}`, folder: "/w/app", active: !k, tabs: [] })), panes = [];
  const seat = (sp, address, name, named) => { const n = seats++; sp.tabs.push({ id: `tab${n}`, name, named, index: sp.tabs.length + 1, active: !sp.tabs.length }); panes.push({ pane: `p${n}`, tab: `tab${n}`, terminal: address }); };
  const all = Array.from({ length: 1 + d.int(6) }, (_, k) => {
    const agent = d.pick(NAMES), id = d.uuid(), named = d.chance(0.5), sp = d.pick(spaces), a = AGENTS[agent];
    const t = desk.add({ address: `t${k}`, agent, argv: [a.bin, ...a.resume(id)], id, busy: d.chance(0.2), draft: drafts() });
    seat(sp, t.address, named ? `my tab ${k}` : "zsh", named);
    return { id, agent, t, sp, named, k };
  });
  const list = () => ({ sessions: all.map((s) => session(s.id, s.k, { agent: s.agent, title: `Talk about ${s.k}`, resume_command: [AGENTS[s.agent].bin, ...AGENTS[s.agent].resume(s.id)] })) });
  let n = 100;
  const open = (sp, a) => { const t = desk.add({ address: `n${n}`, agent: "claude" }); Object.assign(t, { fg: null, screen: ["% "], above: [], boot: 0 }); n++; seat(sp, t.address, a.name || a.tab || "zsh", Boolean(a.name || a.tab)); desk.runner.hcExec(["send", t.address, a.argv.at(-1).split("; exec ")[0]]); };
  const onRun = (what, a) => {
    const tab = spaces.flatMap((x) => x.tabs).find((x) => x.id === a?.id);
    if (what === "tab.rename" && tab) Object.assign(tab, { name: a.name, named: true });
    if (what === "tab.new") open(spaces.find((x) => x.id === a.space), a);
    if (what === "space.new") { const sp = { id: `x${n}`, name: a.name, folder: a.folder, tabs: [] }; spaces.push(sp); open(sp, a); }
  };
  const D = {
    get machines() { return [{ name: null, layout: state.ready ? "ready" : "loading" }]; }, get spaces() { return state.ready ? spaces : []; },
    get panes() { return state.ready ? panes : []; }, get terminals() { return state.ready ? desk.terminals() : []; },
  };
  const w = await panel({ onRun, hc: desk.runner.hcExec }, { D, list, answer: async (what, action, payload, f) => {
    if (what === "op") return { failed: [], running: [] };
    if (what === "restart") { restarts.push(W.shared["session-manager.restarting"]?.[payload.address]?.token === payload.token); return (action === "retry-launch" ? runRetryLaunchAction : runShellWrappedRestart)({ lockPath: f, payload, runner: desk.runner, killFn: desk.kill, homeDir: W.home }); }
    if (action === "suspend") return runSuspendAction({ suspendedPath: f, payload, homeDir: W.home, runner: desk.runner, killFn: desk.kill });
    if (action === "send-batch") return runSendBatchAction({ payload, runner: desk.runner });
    if (action === "settle") return runSettleAction({ suspendedPath: f, payload });
    return runSaveStateAction({ suspendedPath: f, payload });
  } });
  await wait(20000);
  return { ...w, desk, spaces, panes, all, state, seat, restarts };
}

test("SP4: a suspend stops only the agents it had counted, and nothing before the person says yes", async () => {
  await noTime(async () => {
    for (let i = 0; i < 40; i++) {
      const seed = 20276600 + i, d = dice(seed), unsent = d.pick(["", "", "please also "]), w = await office(d, { drafts: () => (d.chance(0.4) ? unsent : "") }), how = d.pick(["button", "command"]);
      const { p, desk, all } = w, running = () => all.filter((s) => s.t.fg).map((s) => s.id), told = `seed ${seed}: ${all.length} agents, by ${how}`, busy = all.filter((s) => s.t.fg.busy).length, texts = all.filter((s) => s.t.draft).length;
      if (how === "button") w.click("sm-suspend-toggle"); else W.waiting.pop()("toggle-suspend");
      await wait(20000);
      assert.equal(running().length, all.length, `${told}: stopped without a question`);
      const card = find(w.view(), "sm-suspend-card"), said = words(card);
      assert.ok(card, `${told}: no question`);
      assert.match(said, new RegExp(`(?<!\\d)${all.length} 个 Agent`), told);
      assert.equal(/(\d+) 个正在执行/.exec(said)?.[1] ?? "0", String(busy), told);
      assert.equal(/(\d+) 个有没发送/.exec(said)?.[1] ?? "0", String(texts), told);
      // While the question stands one more agent is started: nobody was asked about that one.
      const late = desk.add({ address: "late", agent: "codex", argv: ["codex", "resume", d.uuid()] });
      late.fg.id = late.fg.argv.at(-1);
      w.seat(w.spaces[0], "late", "late", true);
      const reply = d.pick(["enter", "escape", "no", "yes", "yes"]);
      if (reply === "yes") w.click("sm-sus-ok"); else if (reply === "no") w.click("sm-sus-no"); else w.key(reply);
      await wait(60000);
      assert.equal(find(w.view(), "sm-suspend-card"), null, `${told}, ${reply}`);
      assert.deepEqual([running().length, Boolean(late.fg)], [reply === "yes" ? 0 : all.length, true], `${told}, ${reply}`);
    }
  });
});

test("SP5: after a suspend and a resume each conversation runs once, in its own space, also when the window or the core was started again", async () => {
  await noTime(async () => {
    for (let i = 0; i < 50; i++) {
      const seed = 20276800 + i, d = dice(seed), w = await office(d), { desk, all, spaces, panes, state } = w, fate = d.pick(["", "window", "window", "core", "core"]), told = `seed ${seed}: ${all.length} agents, ${fate || "nothing"} started again`;
      w.click("sm-suspend-toggle");
      await wait(20000);
      w.click("sm-sus-ok");
      await wait(60000);
      assert.deepEqual(all.filter((s) => s.t.fg).map((s) => s.t.address), [], told);
      // A tab without a name of its own says what it was about while its agent is away.
      for (const s of all) { const tab = s.sp.tabs.find((x) => panes.some((q) => q.tab === x.id && q.terminal === s.t.address)); assert.equal(tab.name, s.named ? `my tab ${s.k}` : `Talk about ${s.k}`, told); s.tab = tab; }
      const lost = new Set(all.filter(() => d.chance(0.2)).map((s) => s.k)), used = new Set(all.filter((s) => !lost.has(s.k) && d.chance(0.2)).map((s) => s.k));
      for (const s of all) {
        if (lost.has(s.k)) { s.t.closed = true; panes.splice(panes.findIndex((q) => q.terminal === s.t.address), 1); s.sp.tabs.splice(s.sp.tabs.indexOf(s.tab), 1); }
        if (used.has(s.k)) desk.runner.hcExec(["send", s.t.address, `codex resume ${d.uuid()}`]);
      }
      if (fate === "core") for (const [k, q] of panes.entries()) {
        // The core gives tabs, panes and terminals other names when it brings them back; what a person called them stays.
        const t = desk.tabs.get(q.terminal), tab = spaces.flatMap((x) => x.tabs).find((x) => x.id === q.tab);
        desk.tabs.delete(q.terminal);
        t.address = q.terminal = `again${k}`;
        desk.tabs.set(t.address, t);
        tab.id = q.tab = `tabagain${k}`;
        q.pane = `pagain${k}`;
      }
      let now = w;
      if (fate) {
        state.ready = false;
        now = await start();
        await wait(d.int(3) * 10);
        // The button is there before the list of sessions, and pressed before the spaces are.
        const button = find(now.view(), "sm-suspend-toggle");
        assert.match(words(button), new RegExp(`${all.length}`), `${told}: no button to resume at once`);
        setTimeout(() => { state.ready = true; }, d.int(3000));
      }
      now.click("sm-suspend-toggle");
      await wait(90000);
      const runs = desk.terminals().map((t) => desk.tabs.get(t.address)).filter((t) => t.fg);
      for (const s of all) {
        const mine = runs.filter((t) => t.fg.id === s.id), one = `${told}; ${s.agent} ${s.k}${lost.has(s.k) ? ", its tab closed" : ""}${used.has(s.k) ? ", its terminal in use" : ""}`;
        assert.equal(mine.length, 1, one);
        const tab = panes.find((q) => q.terminal === mine[0].address)?.tab;
        assert.ok(s.sp.tabs.some((x) => x.id === tab), `${one}: in another space`);
        if (!lost.has(s.k) && !used.has(s.k)) assert.equal(tab, s.tab.id, `${one}: in another tab`);
      }
      assert.equal(runs.length, all.length + used.size, `${told}: more agents than there were`);
      assert.doesNotMatch(words(find(now.view(), "sm-suspend-toggle")), /恢复/, `${told}: still waiting`);
    }
  });
});

test("SP6: a damaged record is named in the panel, and nothing is suspended or lost over it", async () => {
  await noTime(async () => {
    for (let i = 0; i < 30; i++) {
      const seed = 20276900 + i, d = dice(seed), w = await office(d), file = path.join(W.appHome, "data/session-manager/suspended.json"), text = JSON.stringify({ byMachine: { "": { entries: [{ sessionId: "x" }] } } }), broken = d.pick([text.slice(0, 1 + d.int(text.length - 1)), "null", "[]", "\0\0\0"]);
      fs.writeFileSync(file, broken);
      const again = await start();
      await wait(20000);
      const told = `seed ${seed}: ${JSON.stringify(broken)}`;
      assert.match(words(again.view()), /suspended\.json/, told);
      again.p.toggleSuspendForMachine("", again.cx, "suspend", new Set(w.all.map((s) => s.t.address)));
      await wait(60000);
      assert.deepEqual([w.all.filter((s) => s.t.fg).length, fs.readFileSync(file, "utf8")], [w.all.length, broken], told);
    }
  });
});

test("SP7: a session reconnected for its new title comes back once, the same one, and not at all over work or unsent text", async () => {
  await noTime(async () => {
    for (let i = 0; i < 50; i++) {
      const seed = 20277950 + i, d = dice(seed), w = await office(d, { drafts: () => (d.chance(0.3) ? "and then the rest" : "") }), s = d.pick(w.all), { t } = s, busy = t.fg.busy, draft = t.draft, first = t.fg;
      for (let k = d.int(3); k >= 0; k--) { w.p.reconnectLiveSession(w.p.sessions.find((x) => x.id === s.id), w.cx, { fromRename: true, title: "New" }); await wait(d.pick([0, 0, 300])); }
      const told = `seed ${seed}: ${s.agent}${busy ? ", at work" : ""}${draft ? ", with a draft" : ""}`;
      await wait(60000);
      // Each restart is told to the others while it runs, so none of them begins one on the same terminal.
      assert.deepEqual(w.restarts, busy || draft ? [] : [true], `${told}: ${JSON.stringify(W.notifies)}`);
      assert.equal(t.fg?.id, s.id, told);
      assert.equal(t.fg === first, Boolean(busy || draft), told);
      assert.deepEqual(w.desk.terminals().filter((x) => w.desk.tabs.get(x.address).fg?.id === s.id).length, 1, told);
      assert.deepEqual(W.shared["session-manager.restarting"] ?? {}, {}, `${told}: free for the next one`);
    }
  });
});
