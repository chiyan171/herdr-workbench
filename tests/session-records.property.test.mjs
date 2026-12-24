// SR1-SR6: the session list, the trash and the resume queue stay true when two actions run at once, when a program dies
// half way, and when a record file is damaged. Real worker processes on real files; the assertions are what is listed next.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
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
    execFile(cmd, args, { env: { PATH: process.env.PATH, HOME: home, HERDR_APP_HOME: app }, timeout: 60000 }, (e, stdout, stderr) => {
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
    done: () => { try { fs.chmodSync(path.join(home, ".claude/projects/-demo"), 0o755); } catch {} fs.rmSync(home, { recursive: true, force: true }); },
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
