// LV1-LV12: which session runs in which terminal, where a session belongs, and when the lists are asked for again.
// The terminals are made for a session the test knows; the mod has to find it from what Herdr shows of them.
import test from "node:test";
import assert from "node:assert/strict";
import * as C from "../overlay/mods/session-manager/core.js";
import { dice } from "./fuzz-rng.mjs";

const NOW = Date.parse("2026-12-20T12:00:00Z"), MIN = 60000;
const RESUME = { claude: (id) => ["claude", "--resume", id], codex: (id) => ["codex", "--no-daemon", "resume", id], antigravity: (id) => ["agy", "--conversation", id], opencode: (id) => ["opencode", "--session", id], pi: (id) => ["pi", "--session", id] };
const BIN = { claude: "claude", codex: "codex", antigravity: "agy", opencode: "opencode", pi: "pi" };
const AGENTS = Object.keys(RESUME);
const TITLES = ["Fix the login", "修复解析器", "Review the parser", "整理文档", "Speed up the build", "Add dark mode", "Move the database", "写测试"];
const lk = (machine, id) => (machine ? `${machine}:${id}` : id);

/** A terminal with an agent started with `argv` in it. */
function agentTerm(d, k, agent, argv, { machine = "", ...extra } = {}) {
  const address = `${machine ? `${machine}/` : ""}t${k}`;
  return { address, state: "live", pid: 100 + k, argv: ["/bin/zsh", "-il"], program: { key: BIN[agent], agent: true, shell: false }, status: { app: BIN[agent], state: d.pick(["idle", "working"]) },
    foreground: { pid: 5000 + k, name: BIN[agent], argv, cwd: "/w" }, cwd: "/w", turn: 1, ...extra };
}
/** The same terminal once the agent has quit: Herdr still tells its last status. */
const atShell = (t) => ({ ...t, foreground: { pid: t.pid, name: "zsh", argv: ["/bin/zsh", "-il"], cwd: "/w" } });

test("LV1: a terminal runs the session its command names, in every way a command can name one, and no other", () => {
  const d = dice(20270201);
  for (let i = 0; i < 500; i++) {
    const want = new Map(), terms = [], ids = Array.from({ length: 12 }, () => d.uuid()), on = ids.map(() => d.pick(["", "", "box"]));
    for (let k = 0; k < 1 + d.int(8); k++) {
      const agent = d.pick(AGENTS), id = ids[k], machine = d.chance(0.8) ? on[k] : d.pick(["", "box"]), cmd = RESUME[agent](id);
      const way = d.pick(["words", "equals", "wrapped", "scrubbed", "bare", "forked", "left", "ended", "elsewhere"]);
      const flag = cmd.at(-2);
      const argv = { equals: flag.startsWith("--") ? [...cmd.slice(0, -2), `${flag}=${id}`] : cmd, bare: [cmd[0]], scrubbed: ["pi"], forked: ["claude", "--resume", id, "--fork-session"], wrapped: ["/bin/sh", "-c", `cd /w && ${cmd.join(" ")}; exec zsh`] }[way] ?? cmd;
      let t = agentTerm(d, k, agent, argv, { machine });
      // An agent that writes over its own arguments is still known by the command its terminal was started with.
      if (way === "scrubbed" || way === "left") t.argv = ["/bin/zsh", "-ilc", `cd /w && ${cmd.join(" ")}; exec /bin/zsh -il`];
      if (way === "left") t = atShell(t);
      if (way === "ended") t.state = "finished";
      terms.push(t);
      // The list has the session on its machine only; the same id on another is not it.
      if (!["bare", "forked", "left", "ended"].includes(way) && machine === on[k]) want.set(lk(machine, id), t.address);
    }
    const known = new Set(ids.map((id, k) => lk(on[k], id)));
    const got = C.detectLiveSessionIds(terms, known);
    assert.deepEqual([...got].map(([k, t]) => [k, t.address]).sort(), [...want].sort(), `case ${i}: ${JSON.stringify(terms.map((t) => [t.address, t.state, t.foreground.argv]))}`);
  }
});

test("LV2: looking for running sessions costs the same with 10 sessions in the list as with 3000", () => {
  const d = dice(20270202);
  for (let i = 0; i < 20; i++) {
    const ids = Array.from({ length: 3000 }, () => d.uuid());
    const words = (n) => {
      let read = 0;
      const seen = (argv) => new Proxy(argv, { get: (t, k) => { if (/^\d+$/.test(String(k))) read++; return Reflect.get(t, k); } });
      const terms = ids.slice(0, 8).map((id, k) => { const t = agentTerm(d, k, "claude", seen(["claude", "--model", "opus", "--resume", id])); t.argv = seen(t.argv); return t; });
      assert.equal(C.detectLiveSessionIds(terms, new Set(ids.slice(0, n))).size, 8);
      return read;
    };
    assert.equal(words(3000), words(10), `round ${i}`);
  }
});

/** A window with agents that run known sessions, and one tab for each terminal. */
function desk(d, n, titled = (k) => `${TITLES[k % TITLES.length]} ${k}`) {
  const sessions = [], terms = [], panes = [], spaces = [{ id: "s0", name: "A", folder: "/w", tabs: [] }, { id: "s1", name: "B", folder: "/w/b", tabs: [] }];
  for (let k = 0; k < n; k++) {
    const agent = d.pick(AGENTS), id = d.uuid(), machine = d.pick(["", "", "box"]);
    const s = { id, agent, machine, title: titled(k), directory: "/w", timestamp: new Date(NOW - d.int(300) * MIN).toISOString(), resume_command: RESUME[agent](id), message_count: 3 };
    sessions.push(s);
    const t = agentTerm(d, k, agent, RESUME[agent](id), { machine, created_ms: NOW - 400 * MIN });
    terms.push(t);
    const tab = { id: `b${k}`, name: d.pick([s.title, "2"]), named: true };
    d.pick(spaces).tabs.push(tab);
    panes.push({ pane: `p${k}`, tab: tab.id, terminal: t.address, cwd: "/w", title: s.title });
  }
  return { sessions, terms, panes, spaces };
}
const look = (w, extra = {}) => C.reconcileLiveTerminals({ sessions: w.sessions, terminalsList: w.terms, panesList: w.panes, spacesList: w.spaces, homeDir: "/home/me", nowMs: NOW, includeRemote: true, ...extra });

test("LV3: a terminal belongs to one session and a session to one terminal; one with no saved session gets a row of its own", () => {
  const d = dice(20270203);
  for (let i = 0; i < 400; i++) {
    // Work on two machines, or twice in one folder, often has the same title.
    const w = desk(d, 3 + d.int(6), () => d.pick(TITLES.slice(0, 2)));
    // Some were started plainly, some of those are not on disk yet.
    for (const [k, t] of w.terms.entries()) {
      if (!d.chance(0.5)) continue;
      t.foreground.argv = [t.foreground.argv[0]];
      if (d.chance(0.6)) w.sessions[k].gone = true;
      if (w.sessions[k].gone && d.chance(0.5)) { t.turn = 0; w.panes[k].title = ""; w.spaces.flatMap((s) => s.tabs).find((b) => b.id === `b${k}`).named = false; }
    }
    w.sessions = w.sessions.filter((s) => !s.gone);
    const got = look(w), why = `case ${i}`;
    const of = new Map([...got.liveMap].map(([k, t]) => [t.address, k]));
    assert.equal(of.size, got.liveMap.size, `${why}: a terminal with two sessions`);
    assert.deepEqual([...of.keys()].sort(), w.terms.map((t) => t.address).sort(), `${why}: a terminal with none`);
    for (const t of w.terms) {
      const s = got.sessions.find((x) => lk(x.machine ?? "", x.id) === of.get(t.address));
      assert.equal(s.machine ?? "", C.extractTerminalMachine(t), `${why}: ${t.address} linked to another machine`);
      assert.equal(BIN[s.agent], t.foreground.name, `${why}: ${t.address} linked to another agent`);
    }
  }
});

test("LV4: a rename of the session, its tab or its title on the screen never takes a session out of its terminal", () => {
  const d = dice(20270204);
  for (let i = 0; i < 200; i++) {
    const w = desk(d, 2 + d.int(5)), pinnedLinks = new Map();
    // The first look goes by the words of the command; after that the agents show no id any more, as after /clear or in Pi.
    const start = [...look(w, { pinnedLinks }).liveMap].map(([k, t]) => [k, t.address]).sort();
    for (const t of w.terms) t.foreground.argv = [t.foreground.argv[0]];
    for (let step = 0; step < 6; step++) {
      const k = d.int(w.terms.length), name = `${d.pick(TITLES)} renamed ${d.int(9)}`;
      const what = d.pick(["session", "tab", "screen", "leave"]);
      if (what === "session") w.sessions[k].title = w.sessions[k].db_title = name;
      if (what === "tab") Object.assign(w.spaces.flatMap((s) => s.tabs).find((b) => b.id === `b${k}`), { name, named: true });
      if (what === "screen") w.panes[k].title = name;
      if (what === "leave" && w.terms[k].state === "live") w.terms[k].state = "finished";
      const on = new Set(w.terms.filter((t) => t.state === "live").map((t) => t.address));
      const got = look(w, { pinnedLinks });
      assert.deepEqual([...got.liveMap].map(([a, t]) => [a, t.address]).sort(), start.filter(([, a]) => on.has(a)), `case ${i}, step ${step}: ${what} ${name}`);
      if (on.size) assert.ok([...pinnedLinks.keys()].every((a) => on.has(a)), `case ${i}, step ${step}: a link of an ended terminal is kept`);
    }
  }
});

test("LV5: a guess by folder and time never marks a closed session as running in an agent that cannot be running it", () => {
  const d = dice(20270205);
  for (let i = 0; i < 600; i++) {
    const quiet = NOW - d.int(200) * MIN, s = { id: d.uuid(), agent: "claude", title: "An older talk", directory: "/w", timestamp: new Date(quiet).toISOString(), resume_command: ["claude", "--resume", "x"], message_count: 5 };
    const why = d.pick(["names another", "nothing said yet", "opened later", "can be it"]);
    const t = agentTerm(d, 1, "claude", ["claude"], { turn: 1 + d.int(4), created_ms: quiet - 30 * MIN, status_ms: quiet + d.int(100) * 1000 });
    if (why === "names another") t.foreground.argv = ["claude", "--resume", d.uuid()];
    if (why === "nothing said yet") t.turn = 0;
    if (why === "opened later") t.created_ms = quiet + (1 + d.int(50)) * MIN;
    const got = look({ sessions: [s], terms: [t], panes: [{ pane: "p", tab: "b", terminal: "t1", cwd: "/w" }], spaces: [{ id: "s", folder: "/w", tabs: [{ id: "b", name: "1" }] }] });
    assert.equal(got.liveMap.has(s.id), why === "can be it", `case ${i}: ${why}`);
  }
});

test("LV6: a session that says which process it runs in is that process's, whatever the command of the terminal names", () => {
  const d = dice(20270206);
  for (let i = 0; i < 300; i++) {
    const w = desk(d, 2 + d.int(5));
    const own = w.sessions.filter(() => d.chance(0.6));
    for (const s of own) s.running_pid = w.terms[w.sessions.indexOf(s)].foreground.pid;
    // Another session was opened inside the agent: the command still names some other one of the list.
    for (const s of own) if (d.chance(0.6)) w.terms[w.sessions.indexOf(s)].foreground.argv = ["claude", "--resume", d.pick(w.sessions).id];
    const got = look(w);
    for (const s of own) assert.equal(got.liveMap.get(lk(s.machine, s.id))?.address, w.terms[w.sessions.indexOf(s)].address, `case ${i}: ${s.id}`);
  }
});

test("LV7: a process that was in this window and has gone with its tab is not said to run elsewhere", () => {
  const d = dice(20270207);
  for (let i = 0; i < 300; i++) {
    const w = desk(d, 3 + d.int(4)), seenPids = new Set();
    for (const [k, s] of w.sessions.entries()) s.running_pid = d.chance(0.3) ? 90000 + k : w.terms[k].foreground.pid;
    const here = w.sessions.map((s, k) => s.running_pid === w.terms[k].foreground.pid);
    w.terms = w.terms.map((t, k) => (here[k] ? t : atShell(t)));
    look(w, { seenPids });
    const closed = w.terms.map(() => d.chance(0.5));
    look({ ...w, terms: w.terms.filter((_t, k) => !closed[k]) }, { seenPids });
    // One whose process was never seen here still runs elsewhere.
    for (const [k, s] of w.sessions.entries()) assert.equal(Boolean(s.running_pid), !(here[k] && closed[k]), `case ${i}: ${k}`);
  }
});

test("LV8: a session remembers the space it was first open in; where it is opened later changes nothing but that space's own name", () => {
  const d = dice(20270208);
  for (let i = 0; i < 200; i++) {
    const spaces = Array.from({ length: 5 }, (_, k) => ({ id: `s${k}`, name: `S${k}`, machine: k > 3 ? "box" : null, folder: `/w/${k}`, tabs: [] }));
    const model = { root: [{ id: "fx", name: "On box", on: "box", spaces: ["s1", "s4"] }, { id: "f1", name: "F1", on: null, spaces: ["s0", "s1"] }, "s2"] };
    const list = Array.from({ length: 4 }, () => ({ id: d.uuid(), agent: "claude", machine: "" }));
    let origins = d.chance(0.5) ? {} : { broken: null, "claude:x": { spaceId: 7 }, "claude:y": { spaceId: "  " } };
    const first = new Map();
    for (let step = 0; step < 12; step++) {
      const at = new Map(d.some(list).map((s) => [s.id, d.pick(["s0", "s1", "s2", "s3", "gone"])]));
      if (d.chance(0.3)) d.pick(spaces).name = `Named ${d.int(99)}`;
      const got = d.chance(0.7) ? C.captureLiveSessionOrigins({ sessions: list, spaceIdBySessionId: at, spacesList: spaces, foldersModel: model, existingOrigins: origins, homeDir: "/home/me", nowMs: step })
        : ((s) => { at.clear(); at.set(s.id, "s3"); return C.recordSessionOrigin({ session: s, spaceId: "s3", spacesList: spaces, foldersModel: model, existingOrigins: origins, homeDir: "/home/me", nowMs: step }); })(d.pick(list));
      origins = got.origins;
      for (const [id, sp] of at) if (sp !== "gone" && !first.has(id)) first.set(id, sp);
      for (const s of list) {
        const rec = origins[`claude:${s.id}`], why = `case ${i}, step ${step}`;
        assert.equal(rec?.spaceId, first.get(s.id), why);
        if (!rec) continue;
        const view = C.resolveSessionOriginView(rec, spaces, model, "/home/me"), sp = spaces.find((x) => x.id === rec.spaceId);
        // The folder of this computer, not one of the same space id on a machine.
        assert.deepEqual([view.exists, view.spaceName, view.folderName], [true, sp.name, ["s0", "s1"].includes(sp.id) ? "F1" : ""], why);
      }
    }
  }
});

test("LV9: the record of the spaces survives what was never a record", () => {
  const d = dice(20270209), names = ["__proto__", "constructor", "prototype", "claude:a", "box:claude:b"];
  const bad = () => d.pick([null, 5, "x", [], {}, { spaceId: null }, { spaceId: " s0 ", spaceName: "Old" }, { spaceId: "gone", spaceName: "Was here" }]);
  for (let i = 0; i < 500; i++) {
    const existing = JSON.parse(`{${d.some(names).map((n) => `${JSON.stringify(n)}:${JSON.stringify(bad())}`).join(",")}}`);
    const spaces = d.some([{ id: " s0 ", name: "", folder: "/w/app" }, null, { id: 4 }, { id: "s1", name: "B", machine: " box " }]);
    const { origins } = C.captureLiveSessionOrigins({ sessions: [null, { id: "a", agent: "claude" }], spaceIdBySessionId: new Map([["a", "s0"]]), spacesList: spaces, foldersModel: d.pick([null, { root: 3 }, { root: [null, { spaces: [null, "s0"], name: 4 }] }]), existingOrigins: existing, nowMs: 1 });
    assert.equal(Object.getPrototypeOf(origins), Object.prototype, `case ${i}: ${JSON.stringify(existing)}`);
    assert.deepEqual(Object.keys(origins).filter((k) => ["__proto__", "constructor", "prototype"].includes(k)), [], `case ${i}`);
    for (const r of Object.values(origins)) assert.ok(typeof r.spaceId === "string" && r.spaceId && r.spaceId === r.spaceId.trim(), `case ${i}: ${JSON.stringify(r)}`);
  }
});

test("LV10: a sync that hangs or was left behind never blocks its machine, and a slow one waits longer each time", () => {
  const d = dice(20270210);
  for (let i = 0; i < 400; i++) {
    const names = ["box", "vps", "lab"], flight = new Map(), status = new Map(), promise = new Promise(() => {});
    const state = Object.fromEntries(names.map((n) => [n, d.pick(["running", "late", "no deadline", "left behind", "quiet"])]));
    for (const n of names) {
      const age = d.int(20000);
      if (state[n] === "running") flight.set(n, { promise, startedAt: NOW - age, deadlineAt: NOW - age + 25000 });
      if (state[n] === "late") flight.set(n, { promise, startedAt: NOW - 25000 - age, deadlineAt: NOW - age });
      if (state[n] === "no deadline") flight.set(n, d.pick([{ promise, startedAt: NOW }, { deadlineAt: NOW + 9000 }, null]));
      status.set(n, { ok: d.chance(0.5), syncing: state[n] !== "quiet", failCount: d.int(4), syncedAt: 1, count: 3 });
    }
    const before = structuredClone(Object.fromEntries(status));
    C.pruneStaleRemoteInFlight(flight, status, NOW);
    for (const n of names) {
      const why = `case ${i}: ${n} ${state[n]}`;
      assert.equal(flight.has(n), state[n] === "running", why);
      assert.equal(status.get(n).syncing, state[n] === "running", `${why}: it says 同步中 for good`);
      if (["late", "no deadline"].includes(state[n])) assert.ok(status.get(n).retryAfter - NOW >= Math.min(300000, 30000 * 2 ** Math.min(4, before[n].failCount)), `${why}: asked again too soon`);
      // The person can ask for it at once.
      const plan = C.planRemoteMachineSync({ machinesList: names.map((name) => ({ name, layout: "ready" })), remoteStatus: status, inFlight: flight, now: NOW, trigger: "manual", targetMachine: n });
      assert.deepEqual(plan.toSync, state[n] === "running" ? [] : [n], why);
    }
    // The header turns for what is shown: this computer, or that machine.
    const at = d.pick(["", ...names]), local = d.chance(0.5);
    assert.equal(C.resolveHeaderSyncState({ curHostMachine: at, localSyncing: local, curMachineStatus: status.get(at) }), at ? state[at] === "running" : local, `case ${i}: ${at}`);
  }
});

test("LV11: a machine that answers is asked by itself only when it is new, back, or its wait is over; one that is off or gone never", () => {
  const d = dice(20270211);
  for (let i = 0; i < 500; i++) {
    const list = ["box", "vps", "lab", "old"].filter(() => d.chance(0.75)).map((name) => ({ name, layout: d.pick(["ready", "ready", "offline"]) }));
    const status = new Map(["box", "vps", "lab", "old"].filter(() => d.chance(0.6)).map((n) => [n, { ok: d.chance(0.5), offline: d.chance(0.3), retryAfter: NOW + d.pick([-1, 0, 1]) * 5000, syncedAt: NOW }]));
    const flight = new Set(d.some(["box", "vps"]).filter(() => d.chance(0.3)));
    const plan = C.planRemoteMachineSync({ machinesList: list, remoteStatus: status, inFlight: flight, knownCacheKeys: ["", ...status.keys()], selectedMachine: "old", now: NOW });
    const due = (n) => { const s = status.get(n); return !s || s.offline || (!s.ok && s.retryAfter <= NOW); };
    assert.deepEqual(plan.toSync, list.filter((m) => m.layout === "ready" && !flight.has(m.name) && due(m.name)).map((m) => m.name), `case ${i}`);
    assert.deepEqual(plan.markOffline, list.filter((m) => m.layout !== "ready" && !status.get(m.name)?.offline).map((m) => m.name), `case ${i}`);
    // An empty list is a start, not that every machine is gone.
    assert.deepEqual(plan.toRemove, list.length ? [...status.keys()].filter((n) => !list.some((m) => m.name === n)) : [], `case ${i}`);
    assert.equal(plan.fallbackSelectedMachine, list.length && !list.some((m) => m.name === "old") ? "" : null, `case ${i}`);
  }
});

test("LV12: the list is read again soon after a new session got its first message, and after a while in any case", () => {
  const d = dice(20270212);
  for (let i = 0; i < 1000; i++) {
    const age = d.pick([d.int(3000), 3000 + d.int(12000), 15000 + d.int(45000), 60000 + d.int(90000)]), fpChanged = d.chance(0.5), turn = d.int(3), machine = d.pick(["", "box"]);
    const fresh = d.chance(0.5), prepared = [{ id: "old", machine: "" }, ...(fresh ? [{ id: "live:t1", machine, _liveOnly: true }] : [])];
    const got = C.shouldAutoRefreshSessions({ prepared, liveMap: new Map([[lk(machine, "live:t1"), { turn }], ["old", { turn: 9 }]]), cacheTs: NOW - age, nowMs: NOW, fpChanged });
    assert.equal(got.refresh, (fresh && turn > 0 && age >= 3000) || (fpChanged && age >= 15000) || age >= 60000, `case ${i}: ${JSON.stringify({ age, fpChanged, turn, fresh })}`);
  }
});

test("LV13: 当前项目 is the root of the space looked at, not a folder below it, nor the home folder", () => {
  const d = dice(20270213), h = "/home/me";
  for (let i = 0; i < 600; i++) {
    const root = d.pick(["/home/me/app", "/srv/x"]), space = { id: "s", folder: root, tabs: [{ id: "b", active: true }] }, below = d.pick(["", "/api", "/api/v2"]);
    const cwd = d.pick([root + below, h, "", "/elsewhere/deep"]), mod = d.chance(0.2);
    const got = C.resolveActiveProjectDir({ focusedPane: { pane: "p", tab: "b", cwd, mod: mod ? "git-panel" : null }, activeSpace: space, allPanes: [], homeDir: h });
    // A mod in front has no folder of its own.
    assert.equal(got, cwd === "/elsewhere/deep" && !mod ? cwd : root, `case ${i}: ${JSON.stringify({ root, cwd, mod })}`);
    // A space on the home folder names no project: the deepest folder of its terminals does.
    const homey = { id: "h", folder: h, tabs: [{ id: "b", active: d.chance(0.5) }, { id: "c" }] }, dirs = ["/home/me/a", "/home/me/a/b/c", h];
    const panes = dirs.map((c, k) => ({ pane: `q${k}`, terminal: `t${k}`, tab: "c", cwd: c }));
    assert.equal(C.resolveActiveProjectDir({ focusedPane: null, activeSpace: homey, allPanes: d.shuffle(panes), homeDir: h }), "/home/me/a/b/c", `case ${i}`);
  }
});
