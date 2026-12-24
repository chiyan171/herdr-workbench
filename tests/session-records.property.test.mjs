// SR1-SR10: the session list, the trash and the resume queue stay true when two actions run at once, when a program dies
// half way, when a record file is damaged and when a file can't be erased. Real worker processes on real files; the
// assertions are what is listed next.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SM = path.join(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/session-manager");
const posix = { skip: process.platform === "win32" };
const uuid = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;

// A home with its session records, and the workers the panel, the sidebar and an SSH machine's list start on it.
function box() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-records-"))), app = path.join(home, ".config/herdr-app"), data = path.join(app, "data/session-manager");
  fs.mkdirSync(data, { recursive: true });
  const run = (cmd, args) => new Promise((resolve) => {
    execFile(cmd, args, { cwd: home, env: { PATH: process.env.PATH, HOME: home, HERDR_APP_HOME: app }, timeout: 60000 }, (e, stdout, stderr) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch {}
      resolve({ code: e ? (Number(e.code) || 1) : 0, stdout, stderr, json });
    });
  });
  const node = (script, ...args) => run(process.execPath, [path.join(SM, script), ...args]);
  const b = {
    home, app, data, node, run,
    file: (name) => path.join(data, name),
    claude(id, text = `session ${id}`) {
      const file = path.join(home, ".claude/projects/-demo", `${id}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ type: "user", cwd: home, sessionId: id, entrypoint: "cli", message: { role: "user", content: text } })}\n`);
      return file;
    },
    // The sidebar's own worker.
    async sidebar(action, payload) {
      const req = b.file(`.req-${Math.random()}.json`);
      fs.writeFileSync(req, JSON.stringify(payload));
      return node("space-sessions.mjs", data, action, req);
    },
    done: () => { if (posix.skip === false) execFileSync("chmod", ["-R", "u+rwX", home]); fs.rmSync(home, { recursive: true, force: true }); },
  };
  // How the list on this computer and the one on an SSH machine are changed and read.
  b.here = {
    records: b.file("overrides.json"),
    op: (action, items, more = {}) => node("session-ops.mjs", b.file("overrides.json"), b.file("cache.json"), action, JSON.stringify({ items, ...more })),
    list: async () => { const r = await node("session-index.mjs", b.file("cache.json"), "2000", "--force"); assert.equal(r.code, 0, r.stderr); return JSON.parse(fs.readFileSync(b.file("cache.json"), "utf8")); },
  };
  b.ssh = {
    records: path.join(home, ".config/herdr-session-manager/overrides.json"),
    op: (action, items, more = {}) => run("python3", [path.join(SM, "remote-agent.py"), "op", action, JSON.stringify({ items, ...more })]),
    list: async () => (await run("python3", [path.join(SM, "remote-agent.py"), "index", "devbox", "2000"])).json,
  };
  return b;
}
// The panel itself, in a stubbed window: `W` is what Herdr tells it and what it tells the person.
const W = (globalThis.__records = { box: null, terminals: [], notifies: [], shared: {} });
const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const KIT = url(`
  const el = () => { const kids = [], p = new Proxy({ kids }, { get: (n, k) => (k === "kids" || k === "then" || typeof k === "symbol" ? n[k] : (...a) => {
    if (k === "child") kids.push(a[0]); else if (k === "children") kids.push(...(a[0] ?? [])); else if (k === "when" && a[0]) return a[1](p) ?? p;
    return p; }) }); return p; };
  export class View {}
  export const div = el, svg = el, v_flex = el, h_flex = el, v_virtual_list = el;
  const handle = { new: () => ({ scroll_to_item() {}, release() {}, on() {}, value: () => "", set_value() {}, focus() {} }) };
  export const ScrollHandle = handle, VirtualListScrollHandle = handle, InputState = handle, Input = { new: el }, Scrollbar = { vertical: el, horizontal: el };`);
const HERDR = url(`
  const W = globalThis.__records;
  export const spaces = () => [{ id: "s1", name: "work", folder: "/w", machine: null, active: true, tabs: [] }], panes = () => [], terminals = () => W.terminals, machines = () => [{ name: null, layout: "ready" }];
  export const focused = () => null, props = () => ({}), checking = () => false, settings = () => ({}), theme = () => new Proxy({}, { get: () => "#112233" });
  export const shared = (k) => W.shared[k] ?? null, setShared = (k, v) => { W.shared[k] = v; }, run = () => {}, notify = (n) => { W.notifies.push(n); };
  export const home = () => W.box.home, appHome = () => W.box.app, nextCommand = () => new Promise(() => {}), openOverlay = () => {}, closeOverlay = () => {};
  export const window = () => ({ visible: true, platform: "macos", width: 1400, height: 900 }), hc = async () => ({ code: 1, stdout: "", stderr: "" }), exec = (cmd, args) => W.box.run(cmd, args);`);
const hooks = registerHooks({ resolve: (spec, ctx, next) => (/^gpui/.test(spec) ? { url: KIT, shortCircuit: true } : spec === "herdr" ? { url: HERDR, shortCircuit: true } : next(spec, ctx)) });
after(() => hooks.deregister());
globalThis.localStorage ??= { getItem: () => null, setItem() {} };
let windows = 0;
async function openPanel(b) {
  Object.assign(W, { box: b, terminals: [], notifies: [], shared: {} });
  for (const k of Object.keys(globalThis)) if (k.startsWith("__herdrSession")) delete globalThis[k];
  fs.cpSync(SM, path.join(b.app, "mods/session-manager"), { recursive: true });
  const { default: SessionManager } = await import(`${pathToFileURL(path.join(SM, "main.js")).href}?panel=${++windows}`);
  const jobs = new Set(), handle = { focus() {}, is_focused: () => true };
  const cx = { notify() {}, stop_propagation() {}, focus_handle: () => handle, sleep: (ms) => new Promise((r) => setTimeout(r, ms).unref()), timer: { every: () => ({ cancel() {} }), after() {} }, spawn: (fn) => { const p = Promise.resolve(fn(cx)).finally(() => jobs.delete(p)); jobs.add(p); } };
  // The wait for the next command never ends.
  const settled = async () => { for (const end = Date.now() + 20000; jobs.size > 1;) { assert.ok(Date.now() < end, "the panel never finished"); await new Promise((r) => setTimeout(r, 5)); } };
  const view = new SessionManager(), words = (n) => (typeof n === "string" ? [n] : (n?.kids ?? []).flatMap(words));
  view.init({}, cx);
  view.size = { width: 1400, height: 900 };
  await settled();
  return { view, cx, settled, shows: () => words(view.render(cx)).join("\n"), refresh: async () => { view.ensureLoaded(cx, { force: true }); await settled(); } };
}

const SIDES = [["this computer", "here"], ["an SSH machine", "ssh"]];
const one = (n) => [{ agent: "claude", id: uuid(n) }];

for (const [name, side] of SIDES) {
  test(`SR1: on ${name}, actions at the same moment all count: none is undone by another one's save`, posix, async () => {
    for (let round = 0; round < 12; round++) {
      const b = box(), m = b[side];
      try {
        for (const n of [1, 2, 3, 4]) b.claude(uuid(n));
        const results = await Promise.all([m.op("delete", one(1)), m.op("rename", one(2), { title: "My name" }), m.op("pin", one(3)), m.op("archive", one(4))]);
        assert.deepEqual(results.map((r) => r.code), [0, 0, 0, 0], results.map((r) => r.stderr).join());
        const { sessions, trashed } = await m.list(), row = (n) => sessions.find((s) => s.id === uuid(n));
        assert.deepEqual(
          [trashed.map((s) => s.id), row(1), row(2).title, row(3).pinned, row(4).archived],
          [[uuid(1)], undefined, "My name", true, true], `round ${round + 1}`,
        );
      } finally { b.done(); }
    }
  });
}

test("SR2: the resume queue keeps every machine's agents when they are saved, resumed and erased at the same moment", posix, async () => {
  const entry = (n, machine = "") => ({ address: `t${n}`, machine, agent: "claude", sessionId: uuid(n), title: `s${n}`, resumeCommand: `claude --resume ${uuid(n)}`, resumeArgv: ["claude", "--resume", uuid(n)] });
  for (let round = 0; round < 12; round++) {
    const b = box(), queue = b.file("suspended.json");
    try {
      for (const n of [1, 2]) b.claude(uuid(n));
      const save = (machine, entries) => b.node("session-suspend.mjs", queue, "save-state", JSON.stringify({ machine, snapshot: { entries } }));
      await save("", [entry(1), entry(2)]);
      const results = await Promise.all([
        save("devbox", [entry(3, "devbox")]),
        save("nas", [entry(4, "nas")]),
        b.sidebar("delete", { key: `claude:${uuid(1)}`, agent: "claude", id: uuid(1) }),
      ]);
      assert.deepEqual(results.map((r) => r.code), [0, 0, 0], results.map((r) => r.stderr).join());
      const { byMachine } = JSON.parse(fs.readFileSync(queue, "utf8"));
      assert.deepEqual(Object.fromEntries(Object.entries(byMachine).map(([m, s]) => [m, s.entries.map((e) => e.sessionId)])),
        { "": [uuid(2)], devbox: [uuid(3)], nas: [uuid(4)] }, `round ${round + 1}`);
    } finally { b.done(); }
  }
});

for (const [name, side] of SIDES) {
  test(`SR3: on ${name}, a program that dies or hangs in the middle of a change holds nobody up`, posix, async () => {
    const b = box(), m = b[side];
    try {
      for (const n of [1, 2]) b.claude(uuid(n));
      assert.equal((await m.op("pin", one(1))).code, 0);
      const holder = spawn(process.execPath, ["--input-type=module", "-e", `
        const { withFileLock } = await import(${JSON.stringify(pathToFileURL(path.join(SM, "state-file.mjs")).href)});
        withFileLock(${JSON.stringify(m.records)}, () => { process.stdout.write("in"); for (;;); });`], { stdio: ["ignore", "pipe", "inherit"] });
      await new Promise((resolve, reject) => { holder.stdout.once("data", resolve); holder.once("exit", () => reject(new Error("there is no lock to hold"))); });
      const kept = fs.readFileSync(m.records, "utf8");
      // As long as it lives the change waits, and in the end says why nothing happened.
      const [late] = await Promise.all([m.op("delete", one(2)), new Promise((r) => setTimeout(r, 300)).then(() => assert.equal(fs.readFileSync(m.records, "utf8"), kept))]);
      assert.notEqual(late.code, 0);
      assert.match(late.stderr.trim().split("\n").pop(), /另一个会话操作还没结束/);
      assert.equal(fs.readFileSync(m.records, "utf8"), kept);

      const waiting = m.op("delete", one(2));
      await new Promise((r) => setTimeout(r, 300));
      const died = Date.now();
      holder.kill("SIGKILL");
      assert.equal((await waiting).code, 0);
      assert.ok(Date.now() - died < 3000, `waited ${Date.now() - died} ms for a program that was gone`);
      const { sessions, trashed } = await m.list();
      assert.deepEqual([sessions.map((s) => [s.id, s.pinned]), trashed.map((s) => s.id)], [[[uuid(1), true]], [uuid(2)]]);
    } finally { b.done(); }
  });
}

test("SR4: a change that waits for a busy agent database does not undo the ones made meanwhile", posix, async () => {
  const { DatabaseSync } = await import("node:sqlite");
  for (const [, side] of SIDES) {
    const b = box(), m = b[side];
    fs.mkdirSync(path.join(b.home, ".codex"));
    const db = new DatabaseSync(path.join(b.home, ".codex/state_5.sqlite"));
    try {
      b.claude(uuid(1));
      db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, archived INTEGER, archived_at INTEGER); BEGIN IMMEDIATE");
      const slow = m.op("archive", [{ agent: "codex", id: uuid(9) }]);
      await new Promise((r) => setTimeout(r, 800));
      assert.equal((await m.op("delete", one(1))).code, 0);
      assert.equal((await slow).code, 0);
      db.exec("ROLLBACK");
      assert.deepEqual((await m.list()).trashed.map((s) => s.id), [uuid(1)]);
      assert.equal((await m.op("restore", one(1))).json.failed.length, 0);
      const ov = JSON.parse(fs.readFileSync(m.records, "utf8"));
      assert.deepEqual([Object.keys(ov.archived), ov.deleted], [[`codex:${uuid(9)}`], {}]);
    } finally { db.close(); b.done(); }
  }
});

const damage = (file) => { const whole = fs.readFileSync(file, "utf8"); fs.writeFileSync(file, whole.slice(0, whole.length / 2)); return { whole, cut: fs.readFileSync(file, "utf8") }; };

for (const [name, side] of SIDES) {
  test(`SR5: on ${name}, damaged names, pins, archive and trash are reported and never saved over; repaired, they are all back`, posix, async () => {
    const b = box(), m = b[side];
    try {
      for (const n of [1, 2, 3, 4]) b.claude(uuid(n));
      for (const r of [await m.op("rename", one(1), { title: "My name" }), await m.op("pin", one(2)), await m.op("delete", one(3))]) assert.equal(r.code, 0, r.stderr);
      const listed = async () => { const l = await m.list(), row = (n) => l.sessions.find((s) => s.id === uuid(n)); return { damaged: l.damaged || "", sessions: l.sessions.length, name: row(1)?.title, pinned: Boolean(row(2)?.pinned), trash: l.trashed.map((s) => s.id) }; };
      const good = { damaged: "", sessions: 3, name: "My name", pinned: true, trash: [uuid(3)] };
      assert.deepEqual(await listed(), good);

      const { whole, cut } = damage(m.records);
      for (const bad of [cut, "", "[]", '{"titles": 3}']) {
        fs.writeFileSync(m.records, bad);
        const l = await listed();
        assert.equal(l.sessions, 3, "the sessions themselves are still listed");
        assert.ok(l.damaged.includes(m.records), `says which file: ${l.damaged}`);
        for (const [action, n] of [["archive", 4], ["pin", 4], ["delete", 4], ["restore", 3]]) {
          const r = await m.op(action, one(n));
          assert.notEqual(r.code, 0, `${action} on damaged records`);
          assert.ok(r.stderr.trim().split("\n").pop().includes(m.records), r.stderr);
        }
        assert.equal(fs.readFileSync(m.records, "utf8"), bad, "left as it is");
      }
      fs.writeFileSync(m.records, whole);
      assert.deepEqual(await listed(), good);
      // Moved away to start again.
      fs.rmSync(m.records);
      assert.equal((await m.op("pin", one(4))).code, 0);
      assert.equal((await m.list()).damaged, "");
    } finally { b.done(); }
  });
}

test("SR6: the panel says which record file is damaged, stops no agent it can't put in the queue, and needs no restart after a repair", posix, async () => {
  const b = box(), queue = b.file("suspended.json"), entry = { address: "t9", agent: "claude", sessionId: uuid(1), title: "Waiting", resumeCommand: "claude --resume x", resumeArgv: ["claude", "--resume", uuid(1)] };
  try {
    b.claude(uuid(1));
    await b.here.op("pin", one(1));
    fs.writeFileSync(queue, JSON.stringify({ version: 2, byMachine: { "": { machine: "", entries: [entry] } } }));
    const files = [b.here.records, queue].map((file) => ({ file, ...damage(file) }));
    const panel = await openPanel(b);
    for (const { file } of files) assert.ok(panel.shows().includes(file), `the panel names ${file}`);

    // What the red button in the suspend dialog runs: nothing reaches the agent.
    const calls = [], runner = Object.fromEntries(["hcExec", "hcGet", "hcRead", "hcKill"].map((k) => [k, async (a) => { calls.push(a); return null; }]));
    const { runSuspendAction } = await import(pathToFileURL(path.join(SM, "session-suspend.mjs")).href);
    await assert.rejects(runSuspendAction({ suspendedPath: queue, payload: { candidates: [{ address: "t1" }] }, runner }), (e) => e.message.includes(queue));
    assert.deepEqual(calls, []);
    panel.view.toggleSuspendForMachine("", panel.cx, "resume");
    await panel.settled();
    assert.ok(W.notifies.at(-1).body.includes(queue));
    const clear = await b.node("session-suspend.mjs", queue, "save-state", '{"machine":"","snapshot":null}');
    assert.ok(clear.code !== 0 && clear.stderr.includes(queue));
    for (const { file, cut } of files) assert.equal(fs.readFileSync(file, "utf8"), cut);

    for (const { file, whole } of files) fs.writeFileSync(file, whole);
    await panel.refresh();
    const text = panel.shows();
    assert.ok(!text.includes(b.data), "nothing is reported any more");
    assert.match(text, /恢复 \(1\)/);

    // Damaged while the panel is open: the first action that fails brings the whole text.
    const again = damage(b.here.records);
    panel.view.togglePin(panel.view.sessions[0], panel.cx);
    await panel.settled();
    assert.ok(panel.shows().includes(b.here.records));
    assert.deepEqual([panel.view.sessions.length, fs.readFileSync(b.here.records, "utf8")], [1, again.cut]);
  } finally { b.done(); }
});

for (const [name, side] of SIDES) {
  test(`SR7: on ${name}, a session that can't be erased is reported, stays listed or in the trash, and can be erased later`, { skip: posix.skip || process.getuid?.() === 0 }, async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { runDelete, runBatchDelete } = await import(pathToFileURL(path.join(SM, "space-sessions.mjs")).href);
    const b = box(), m = b[side], machine = side === "ssh" ? "devbox" : "";
    // `hc exec --on devbox --timeout 20 <command>` runs the command there.
    const runner = { hcExec: (args) => b.run(args[5], args.slice(6)), hcGet: async () => null };
    const ask = (agent, n) => ({ machine, agent, id: uuid(n), title: `s${n}` });
    const erase = (payload) => runDelete({ dataDir: b.data, homeDir: b.home, runner, payload });
    const listed = async () => { const l = await m.list(); return { sessions: l.sessions.map((s) => [s.title, Boolean(s.pinned)]).sort(), trash: l.trashed.map((s) => s.id) }; };
    fs.mkdirSync(path.join(b.home, ".codex/sessions"), { recursive: true });
    const db = new DatabaseSync(path.join(b.home, ".codex/state_5.sqlite")), rollout = path.join(b.home, ".codex/sessions/rollout.jsonl");
    try {
      const file = b.claude(uuid(1));
      b.claude(uuid(3));
      const free = path.join(b.home, ".claude/projects/-free", `${uuid(4)}.jsonl`);
      fs.mkdirSync(path.dirname(free));
      fs.renameSync(b.claude(uuid(4)), free);
      fs.writeFileSync(rollout, "{}\n");
      db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, name TEXT, preview TEXT, first_user_message TEXT, rollout_path TEXT, has_user_event INTEGER, tokens_used INTEGER, updated_at INTEGER, updated_at_ms INTEGER, source TEXT, is_pinned INTEGER, archived INTEGER, archived_at INTEGER, attached_thread_parent_id TEXT)");
      db.prepare("INSERT INTO threads VALUES (?, ?, 'Busy one', '', 'hi', 'hi', ?, 1, 10, ?, ?, 'cli', 0, 0, NULL, NULL)").run(uuid(2), b.home, rollout, Math.floor(Date.now() / 1000), Date.now());
      await m.op("rename", one(1), { title: "My name" });
      await m.op("pin", one(1));
      await m.op("delete", one(3));
      const kept = { sessions: [["Busy one", false], ["My name", true]], trash: [uuid(3)] };
      const trashed = path.join(path.dirname(m.records), "trash", String(JSON.parse(fs.readFileSync(m.records, "utf8")).deleted[`claude:${uuid(3)}`]), `${uuid(3)}.jsonl`);

      for (const dir of [path.dirname(file), path.dirname(trashed)]) fs.chmodSync(dir, 0o555);
      db.exec("BEGIN IMMEDIATE");
      for (const [payload, why] of [[ask("claude", 1), file], [ask("claude", 3), trashed], [ask("codex", 2), "正忙"]]) {
        const r = await erase(payload);
        assert.ok(r.ok === false && r.reason.includes(why), JSON.stringify(r));
      }
      const batch = await runBatchDelete({ dataDir: b.data, homeDir: b.home, runner, payload: { items: [ask("claude", 1), ask("codex", 2), ask("claude", 4)] } });
      assert.deepEqual([batch.deleted.map((d) => d.title), batch.failed.map((f) => f.title).sort()], [["s4"], ["s1", "s2"]]);
      assert.deepEqual(await listed(), kept);
      assert.deepEqual([file, trashed, rollout, free].map((f) => fs.existsSync(f)), [true, true, true, false]);

      for (const dir of [path.dirname(file), path.dirname(trashed)]) fs.chmodSync(dir, 0o755);
      db.exec("ROLLBACK");
      for (const payload of [ask("claude", 1), ask("claude", 3), ask("codex", 2)]) assert.equal((await erase(payload)).ok, true);
      assert.deepEqual(await listed(), { sessions: [], trash: [] });
      assert.deepEqual([file, trashed, rollout].map((f) => fs.existsSync(f)), [false, false, false]);
    } finally { db.close(); b.done(); }
  });
}

test("SR8: a suspend that dies half way leaves every agent it stopped in the resume queue, and none that still runs", posix, async () => {
  const { pendingSuspendSnapshot } = await import(pathToFileURL(path.join(SM, "core.js")).href);
  const { runSendBatchAction } = await import(pathToFileURL(path.join(SM, "session-suspend.mjs")).href);
  // Four agents: two whose session is known, one that says it only when it leaves, and one that does not leave.
  const names = ["t1", "t2", "t3", "t4"], id = (n) => `sess-000${n}`;
  for (const stopped of [1, 3]) {
    const b = box(), queue = b.file("suspended.json"), bin = path.join(b.home, "bin"), file = (a) => path.join(b.home, `${a}.json`);
    const terms = () => names.map((a) => JSON.parse(fs.readFileSync(file(a), "utf8")));
    const running = () => terms().filter((t) => t.foreground.name === "claude").map((t) => t.address);
    let worker = null;
    try {
      fs.mkdirSync(bin);
      // The worker sends real signals: no process can have these pids.
      for (const [i, a] of names.entries()) {
        fs.writeFileSync(file(a), JSON.stringify({ address: a, id: a, state: "live", keep: true, pid: 1e9 + i, argv: ["/bin/zsh", "-il"], cwd: "/w", status: { app: "claude-code", state: "idle" }, program: { key: "claude", agent: true, shell: false },
          foreground: { pid: 2e9 + i, name: "claude", argv: a === "t2" ? ["claude", "--resume", id(2)] : ["claude"], cwd: "/w" } }));
      }
      fs.writeFileSync(path.join(bin, "hc"), `#!${process.execPath}
const fs = require("fs"), [cmd, a] = process.argv.slice(2), file = ${JSON.stringify(b.home)} + "/" + a + ".json", t = JSON.parse(fs.readFileSync(file, "utf8"));
if (cmd === "get") console.log(JSON.stringify(t));
if (cmd === "read") console.log(a === "t3" ? "claude --resume ${id(3)}\\n~ %" : "~ %");
if (cmd === "keys" && a !== "t4") { fs.writeFileSync(file + "~", JSON.stringify({ ...t, status: null, program: null, foreground: { pid: t.pid, name: "zsh", argv: ["-zsh"], cwd: "/w" } })); fs.renameSync(file + "~", file); }
`, { mode: 0o755 });
      const known = (n) => ({ argv: ["claude", "--resume", id(n)], command: `claude --resume ${id(n)}`, sessionId: id(n) });
      const candidates = terms().map((t, i) => ({ address: t.address, pane: `p${i}`, tab: `tb${i}`, space: "s1", agent: "claude", cwd: "/w", title: `Agent ${i + 1}`, shellWrapped: true, fgPid: t.foreground.pid, fgName: "claude", fgArgv: t.foreground.argv, termArgv: t.argv, preResume: i === 2 ? null : known(i + 1) }));
      worker = spawn(process.execPath, [path.join(SM, "session-suspend.mjs"), queue, "suspend", JSON.stringify({ candidates, concurrency: stopped === 1 ? 1 : 8, timings: { sigIntWait: 20000 } })], { env: { PATH: process.env.PATH, HOME: b.home, HERDR_APP_HOME: b.app, HERDR_SUSPEND_MOCK_BIN_DIR: bin }, stdio: "ignore" });
      const gone = new Promise((r) => worker.once("exit", r));
      for (const end = Date.now() + 20000; running().length > 4 - stopped;) { assert.ok(Date.now() < end, "the agents never stopped"); await new Promise((r) => setTimeout(r, 5)); }
      // Its session is known a moment after it has left.
      if (stopped === 3) await new Promise((r) => setTimeout(r, 1500));
      worker.kill("SIGKILL");
      await gone;

      const left = running(), want = names.filter((a) => !left.includes(a));
      assert.ok(left.includes("t4") && want.length >= stopped, `running: ${left}`);
      const panel = await openPanel(b);
      W.terminals = terms();
      const waiting = () => pendingSuspendSnapshot(JSON.parse(fs.readFileSync(queue, "utf8")).byMachine[""], terms()).entries.map((e) => [e.address, e.sessionId]);
      const all = want.map((a) => [a, id(names.indexOf(a) + 1)]);
      assert.deepEqual(waiting(), all);
      assert.match(panel.shows(), new RegExp(`恢复 \\(${want.length}\\)`));

      // A resume that meets the one still running starts no second copy.
      const entry = JSON.parse(fs.readFileSync(queue, "utf8")).byMachine[""].entries.find((e) => e.address === "t4");
      const sent = [], runner = { hcGet: async () => terms()[3], hcExec: async (a) => { sent.push(a); return { code: 0, stdout: "", stderr: "" }; } };
      const { results } = await runSendBatchAction({ runner, payload: { items: [{ ...entry, command: entry.resumeCommand }] } });
      assert.deepEqual([results[0].alreadyLive, sent], [true, []]);

      // Later the person closes that one: it was never suspended.
      const raw = JSON.parse(fs.readFileSync(queue, "utf8"));
      raw.byMachine[""].suspendedAt -= 100000;
      fs.writeFileSync(queue, JSON.stringify(raw));
      const later = await openPanel(b);
      W.terminals = terms();
      later.view.settleSuspended(later.cx);
      await later.settled();
      fs.writeFileSync(file("t4"), JSON.stringify({ ...terms()[3], status: null, program: null, foreground: { pid: 1e9 + 3, name: "zsh", argv: ["-zsh"], cwd: "/w" } }));
      assert.deepEqual(waiting(), all);
    } finally { worker?.kill("SIGKILL"); b.done(); }
  }
});

test("SR9: an agent opened again while the others are still being suspended does not come back into the resume queue", posix, async () => {
  const { runSuspendAction } = await import(pathToFileURL(path.join(SM, "session-suspend.mjs")).href);
  const b = box(), queue = b.file("suspended.json");
  try {
    const term = (a, name) => ({ address: a, id: a, state: "live", keep: true, pid: 1e9, argv: ["/bin/zsh", "-il"], foreground: { pid: name === "zsh" ? 1e9 : 2e9, name, argv: [name] }, ...(name === "zsh" ? {} : { status: { app: "claude-code", state: "idle" } }) });
    const live = { t1: term("t1", "claude"), t2: term("t2", "claude") };
    const runner = {
      hcGet: async (a) => live[a], hcKill: async () => null,
      hcExec: async ([cmd, a]) => { if (cmd === "keys") live[a] = term(a, "zsh"); return { code: 0, stdout: "", stderr: "" }; },
      // It has left, and the sidebar opens it before its prompt is read.
      hcRead: async (a) => { if (a === "t1") { const q = JSON.parse(fs.readFileSync(queue, "utf8")); q.byMachine[""].entries = q.byMachine[""].entries.filter((e) => e.address !== a); fs.writeFileSync(queue, JSON.stringify(q)); } return "~ %"; },
    };
    const candidates = ["t1", "t2"].map((a) => ({ address: a, agent: "claude", shellWrapped: true, fgPid: 2e9, fgName: "claude", fgArgv: ["claude", "--resume", `sess-${a}`] }));
    const res = await runSuspendAction({ suspendedPath: queue, payload: { candidates, timings: { settleWait: 1 } }, runner, allowSignals: false });
    assert.equal(res.suspendedCount, 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(queue, "utf8")).byMachine[""].entries.map((e) => [e.address, e.prompt, e.pid]), [["t2", "~ %", undefined]]);
  } finally { b.done(); }
});

test("SR10: a suspend waits for a shell whose start-up file runs programs, and touches none of those", posix, async () => {
  const { runSuspendAction } = await import(pathToFileURL(path.join(SM, "session-suspend.mjs")).href);
  const b = box(), queue = b.file("suspended.json");
  try {
    const term = (a, name, pid) => ({ address: a, id: a, state: "live", keep: true, pid: 1e9, argv: ["/bin/zsh", "-lic", "\"$@\"; exec \"$0\" -li"], status: name === "zsh" ? null : { app: "claude-code", state: "idle" }, foreground: { pid, name, argv: name === "zsh" ? ["/bin/zsh", "-li"] : [name] } });
    // t1 is back at its shell after 25 looks. What t2 runs there never ends.
    const live = { t1: term("t1", "claude", 2e9), t2: term("t2", "claude", 2e9) }, looks = {}, late = [];
    const runner = {
      hcGet: async (a) => { if (live[a].foreground.name === "sleep" && (looks[a] = (looks[a] ?? 0) + 1) === 25 && a === "t1") live[a] = term(a, "zsh", 1e9); return live[a]; },
      hcExec: async ([cmd, a]) => { if (live[a]?.foreground.name === "sleep") late.push([cmd, a]); if (cmd === "keys") live[a] = term(a, "sleep", 2e9 + 1); return { code: 0, stdout: "", stderr: "" }; },
      hcRead: async () => "~ %", hcKill: async (a) => { late.push(["kill", a]); return null; },
    };
    const candidates = ["t1", "t2"].map((a) => ({ address: a, agent: "claude", shellWrapped: true, fgPid: 2e9, fgName: "claude", fgArgv: ["claude", "--resume", `sess-${a}`] }));
    const res = await runSuspendAction({ suspendedPath: queue, payload: { candidates, timings: { settleWait: 1, ctrlD1: 5, ctrlC1: 5, ctrlC2: 5 } }, runner, killFn: (pid) => late.push(["signal", pid]) });
    assert.deepEqual([res.suspendedCount, res.failedExit.map((f) => f.address), late], [1, ["t2"], []]);
    const [ready, unsure] = JSON.parse(fs.readFileSync(queue, "utf8")).byMachine[""].entries;
    assert.deepEqual([ready.prompt, ready.pid, unsure.pid], ["~ %", undefined, 2e9]);
  } finally { b.done(); }
});
