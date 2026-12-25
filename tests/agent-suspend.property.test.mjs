// SU1-SU9: a suspend and a resume bring every conversation back once, where it was, and nothing a person typed is run,
// whatever the agents are, however slow their shells are and wherever it was cut short.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectSuspendCandidates, pendingSuspendSnapshot, resolveSuspendedEntryAction } from "../overlay/mods/session-manager/core.js";
import { runSendBatchAction, runSettleAction, runSuspendAction } from "../overlay/mods/session-manager/session-suspend.mjs";
import { AGENTS, NAMES, makeDesk, noTime } from "./agent-desk.mjs";
import { dice } from "./fuzz-rng.mjs";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-suspend-"));
process.on("exit", () => fs.rmSync(HOME, { recursive: true, force: true }));
async function cases(n, first, run) {
  let i = 0;
  await noTime(() => Promise.all(Array.from({ length: 12 }, async () => { while (i < n) { const seed = first + i++; await run(seed, dice(seed)); } })));
}
const SKIP = "--dangerously-skip-permissions";

/** Two to six terminals with agents, each in a tab of its own in one Space of `machine`. */
function fill(desk, d, machine, more = () => ({})) {
  return Array.from({ length: 2 + d.int(5) }, (_, i) => {
    const agent = d.pick(NAMES), a = AGENTS[agent], id = d.chance(0.85) ? d.uuid() : "", old = d.chance(0.4) ? d.uuid() : "", skip = agent === "claude" && d.chance(0.5);
    const above = d.chance(0.4) ? ["% " + a.bin, ...a.exit(d.uuid())] : [];
    const t = desk.add({ address: `${machine ? `${machine}/` : ""}t${i}`, agent, argv: [a.bin, ...(skip ? [SKIP] : []), ...(old ? a.resume(old) : [])], id, above, busy: d.chance(0.3), rc: d.int(4), lag: d.int(2), prompt: d.pick(["% ", "$ ", "me@box app % ", "~/app main*\n❯ "]), ...more(i) });
    return Object.assign(t, { agent, old, was: id || old, skip, listed: Boolean(id && !old && d.chance(0.6)) }); // listed: known from the list of sessions, not by its command
  });
}
async function layout(desk, machine) {
  const tabs = [...desk.tabs.values()].filter((t) => !t.closed);
  return {
    spacesList: [{ id: "s1", name: "app", folder: "/w/app", machine, active: true, tabs: tabs.map((t, i) => ({ id: `tab-${t.address}`, name: `tab ${i}`, index: i + 1 })) }],
    panesList: tabs.map((t) => ({ pane: `p-${t.address}`, tab: `tab-${t.address}`, terminal: t.address })),
    terminalsList: (await Promise.all(tabs.map((t) => desk.runner.hcGet(t.address)))).filter(Boolean),
  };
}
const file = (seed) => path.join(HOME, String(seed), "suspended.json");
const queue = (seed, machine) => { try { return JSON.parse(fs.readFileSync(file(seed), "utf8")).byMachine[machine]?.entries ?? []; } catch { return []; } };
async function suspend(desk, seed, machine, more = {}) {
  const lay = await layout(desk, machine), listed = [...desk.tabs.values()].filter((t) => t.listed && t.fg), key = (t) => (machine ? `${machine}:${t.fg.id}` : t.fg.id);
  const sessions = listed.map((t) => ({ id: t.fg.id, agent: t.agent, machine, resume_command: [AGENTS[t.agent].bin, ...AGENTS[t.agent].resume(t.fg.id)] })), liveMap = new Map(listed.map((t) => [key(t), lay.terminalsList.find((x) => x.address === t.address)]));
  const payload = { ...collectSuspendCandidates({ machine, ...lay, sessions, liveMap }) };
  return runSuspendAction({ suspendedPath: file(seed), payload, homeDir: HOME, runner: desk.runner, killFn: desk.kill, ...more });
}

test("SU1: a suspend leaves the shells, ends the agents, and queues for each the conversation that was on its screen", async () => {
  await cases(60, 20273000, async (seed, d) => {
    const machine = d.pick(["", "box"]), desk = makeDesk(), all = fill(desk, d, machine, () => ({ direct: d.chance(0.15), blink: machine ? d.pick([0, 0, 4]) : 0, rc: d.pick([0, 1, 3, 30]) }));
    const res = await suspend(desk, seed, machine), told = `seed ${seed}: ${JSON.stringify(res.failedExit)}`;
    assert.equal(res.failedCount, 0, told);
    const got = new Map(queue(seed, machine).map((e) => [e.address, e]));
    for (const t of all) {
      const one = `seed ${seed}, ${t.address}: ${t.agent}, now ${t.was || "nobody talked"}`, e = got.get(t.address);
      assert.equal(t.fg, null, one);
      assert.equal(Boolean(t.closed), Boolean(t.direct), `${one}: its shell`);
      assert.equal(e?.sessionId ?? "", t.was, one);
      assert.equal(res.emptyToClose.some((x) => x.address === t.address), !t.was, one);
      if (!t.direct) assert.equal(t.keep, !machine, `${one}: kept over a restart of the core`);
      if (!e) continue;
      assert.equal(e.pid, undefined, one);
      assert.deepEqual(e.resumeArgv.filter((w) => w !== "--no-daemon"), [AGENTS[t.agent].bin, ...(t.skip ? [SKIP] : []), ...AGENTS[t.agent].resume(t.was)], one);
    }
  });
});

test("SU2: wherever a suspend is cut short, each agent it had stopped is in the queue, and one that still runs is not waiting there", async () => {
  await cases(60, 20273100, async (seed, d) => {
    const machine = d.pick(["", "box"]), desk = makeDesk(), all = fill(desk, d, machine), stop = d.int(60);
    let steps = 0;
    const cut = new Promise(() => {}), runner = Object.fromEntries(Object.entries(desk.runner).map(([k, f]) => [k, async (...a) => {
      if (++steps > stop) return cut; // the worker died here
      const r = await f(...a);
      return r;
    }]));
    let ended = false;
    suspend(desk, seed, machine, { runner }).then(() => { ended = true; });
    for (let last = -1, same = 0; same < 4 && !ended; same = steps === last ? same + 1 : 0, last = steps) await new Promise((r) => setTimeout(r, 30));
    const told = `seed ${seed}, cut at step ${stop}`, before = queue(seed, machine);
    // One whose session is known from its launch is there at any moment.
    for (const t of all) if (!t.fg && (t.old || t.listed) && t.agent !== "pi") assert.ok(before.some((e) => e.address === t.address), `${told}: ${t.address} (${t.agent}) is lost`);
    const lay = await layout(desk, machine), running = all.filter((t) => t.fg).map((t) => t.address);
    for (const e of before) {
      const t = desk.tabs.get(e.address);
      if (t.fg) assert.equal(resolveSuspendedEntryAction(e, lay).action, "already-live", `${told}: a second ${t.agent} beside the one that runs`);
    }
    if (!fs.existsSync(file(seed))) return;
    runSettleAction({ suspendedPath: file(seed), payload: { machine, running } });
    assert.deepEqual(queue(seed, machine).map((e) => [e.address, e.pid]), before.filter((e) => !running.includes(e.address)).map((e) => [e.address, undefined]), told);
  });
});

test("SU3: an agent that can't be ended goes on and leaves the queue; the others are there", async () => {
  await cases(40, 20273200, async (seed, d) => {
    const desk = makeDesk(), all = fill(desk, d, "", () => ({ deaf: d.chance(0.4) })), res = await suspend(desk, seed, "", { allowSignals: false });
    const deaf = all.filter((t) => t.deaf).map((t) => t.address).sort();
    assert.deepEqual(res.failedExit.map((f) => f.address).sort(), deaf, `seed ${seed}`);
    assert.deepEqual(queue(seed, "").map((e) => e.address).sort(), all.filter((t) => t.was && !t.deaf).map((t) => t.address).sort(), `seed ${seed}`);
    for (const t of all) assert.equal(Boolean(t.fg), Boolean(t.deaf), `seed ${seed}: ${t.address}`);
  });
});

test("SU4: a resume starts each conversation once in its own terminal, only where nobody has typed, and says of the others why not", async () => {
  await cases(70, 20273300, async (seed, d) => {
    const machine = d.pick(["", "box"]), desk = makeDesk(), all = fill(desk, d, machine);
    await suspend(desk, seed, machine);
    const entries = queue(seed, machine);
    for (const t of all) {
      t.sent.length = t.ran.length = 0;
      t.boot = d.int(3);
      t.fate = d.pick(["", "", "", "typed", "typed", "other", "agent", "live", "closed", "slow", ...(t.agent === "pi" ? [] : ["quiet"])]);
      t.quiet = t.fate === "quiet";
      if (t.fate === "typed") t.typed = d.pick(["rm -rf notes ", "git push", "echo 'half\n> ", "x"]);
      if (t.fate === "other") t.other = { pid: 5, name: "vim", argv: ["vim"] };
      if (t.fate === "agent") desk.runner.hcExec(["send", t.address, `codex resume ${d.uuid()}`]);
      if (t.fate === "live" && t.was) desk.runner.hcExec(["send", t.address, [AGENTS[t.agent].bin, ...AGENTS[t.agent].resume(t.was)].join(" ")]);
      if (t.fate === "closed") t.closed = true;
      if (t.fate === "slow") t.rc = 4;
      t.boot = t.fg ? 0 : t.boot;
      if (t.fg) t.fg.boot = 0;
      t.ranBefore = t.ran.length;
    }
    // Some know only the command: whether that one started is what the core answers.
    for (const t of all) t.nameless = (!t.fate || t.fate === "slow") && d.chance(0.15);
    const items = entries.map((e) => ({ address: e.address, command: `cd /w/app && ${e.resumeCommand}`, sessionId: desk.tabs.get(e.address).nameless ? "" : e.sessionId, agent: e.agent, title: e.title, prompt: e.prompt }));
    const at = Date.now(), { results } = await runSendBatchAction({ payload: { items }, runner: desk.runner });
    // The core answers a send only after 5.2 s; an agent that tells its state is seen before that.
    if (!all.some((t) => t.quiet || t.nameless)) assert.ok(Date.now() - at < 5000, `seed ${seed}: took ${Date.now() - at} ms`);
    for (const [i, r] of results.entries()) {
      const t = desk.tabs.get(items[i].address), told = `seed ${seed}, ${t.address}: ${t.agent}, ${t.fate || "as it was"}: ${r.reason}`, ran = t.ran.slice(t.ranBefore);
      if (!t.fate || t.fate === "slow" || t.quiet) {
        assert.equal(r.ok, true, told);
        assert.deepEqual([ran.length, t.fg?.id], [1, t.was], told);
        assert.equal(r.reason, t.nameless ? "sent" : "started", told);
      } else {
        assert.deepEqual(ran, [], told);
        assert.equal(r.ok, t.fate === "live" && t.agent !== "pi", told);
        assert.equal(t.got.length, 0, told);
      }
    }
  });
});

test("SU5: a conversation that can't be opened any more is not reported as started", async () => {
  await cases(40, 20273400, async (seed, d) => {
    const gone = new Set(), desk = makeDesk({ gone }), all = fill(desk, d, "");
    await suspend(desk, seed, "");
    for (const t of all) { t.boot = 3; if (d.chance(0.5)) gone.add(t.was); }
    const items = queue(seed, "").map((e) => ({ address: e.address, command: e.resumeCommand, sessionId: e.sessionId, agent: e.agent, title: e.title, prompt: e.prompt }));
    const { results } = await runSendBatchAction({ payload: { items }, runner: desk.runner });
    for (const [i, r] of results.entries()) assert.equal(r.ok, !gone.has(items[i].sessionId), `seed ${seed}, ${items[i].command}: ${r.reason}`);
  });
});

test("SU6: with its terminal gone a conversation opens in a new tab, by a command that its own machine can run", () => {
  for (let i = 0; i < 200; i++) {
    const seed = 20273500 + i, d = dice(seed), machine = d.pick(["", "box"]), agent = d.pick(NAMES), a = AGENTS[agent], id = d.uuid(), argv = [a.bin, ...a.resume(id)];
    const spacesList = d.chance(0.5) ? [{ id: "s1", name: "app", folder: "/w/app", machine, tabs: [] }, { id: "s2", name: "other", folder: "/w/app", machine: machine ? "" : "box", tabs: [] }] : [];
    const entry = { address: `${machine ? `${machine}/` : ""}t1`, space: "s1", spaceName: "app", machine, cwd: d.pick(["/w/app", "/w/my app"]), agent, sessionId: id, tabName: "t", resumeArgv: d.chance(0.7) ? argv : [], resumeCommand: argv.join(" ") };
    const act = resolveSuspendedEntryAction(entry, { spacesList }), told = `seed ${seed}: ${JSON.stringify(entry)} gives ${JSON.stringify(act)}`;
    assert.equal(act.action, spacesList.length ? "tab.new" : "space.new", told);
    assert.equal(act.folder, entry.cwd, told);
    assert.ok(act.argv.some((w) => w.includes(id)) || act.argv.includes(id), told);
    // A Linux machine need not have zsh.
    if (machine) assert.ok(act.argv[0] === "/bin/sh" && !/\/bin\/zsh/.test(act.argv.join(" ")), told);
  }
});

test("SU7: with a queue that is damaged or can't be written a suspend says so, ends no agent and leaves the file as it is", async () => {
  await cases(60, 20273700, async (seed, d) => {
    const desk = makeDesk(), all = fill(desk, d, ""), good = JSON.stringify({ version: 2, byMachine: { box: { machine: "box", entries: [{ address: "box/t9", sessionId: d.uuid(), resumeCommand: "claude --resume x" }] } } });
    const locked = d.chance(0.3) && process.platform !== "win32", bad = locked ? good : d.pick([good.slice(0, 1 + d.int(good.length - 1)), "", "[]", "null", "\0\0"]), told = `seed ${seed}: ${locked ? "a folder that can't be written" : JSON.stringify(bad.slice(0, 60))}`;
    if (d.chance(0.5)) for (const t of all) t.listed = false;
    fs.mkdirSync(path.dirname(file(seed)), { recursive: true });
    fs.writeFileSync(file(seed), bad);
    if (locked) fs.chmodSync(path.dirname(file(seed)), 0o500);
    try { await assert.rejects(suspend(desk, seed, ""), (e) => locked || e.message.includes(file(seed)), told); } finally { fs.chmodSync(path.dirname(file(seed)), 0o700); }
    assert.ok(all.every((t) => t.fg && !t.keys.length), told);
    assert.equal(fs.readFileSync(file(seed), "utf8"), bad, told);
  });
});

test("SU8: a Pi, which hides its command, is known as resumed by its own terminal and title, and by nothing less", () => {
  for (let i = 0; i < 400; i++) {
    const seed = 20273700 + i, d = dice(seed), title = d.pick(["Fix the login", "修复解析器", "Review"]), entry = { sessionId: d.uuid(), agent: "pi", address: "t1", title, resumeCommand: "pi" };
    const run = d.pick(["pi", "pi", "pi", "claude", "shell"]), named = run === "pi" ? d.pick(["", "", "this", "other"]) : run === "claude" ? "other" : "", at = d.pick(["t1", "t1", "t2"]), shows = d.pick([title, `π - ${title} - app`, "Another thing", ""]);
    const argv = run === "shell" ? ["/bin/zsh", "-il"] : [run, ...(named ? [run === "pi" ? "--session" : "--resume", named === "this" ? entry.sessionId : d.uuid()] : run === "pi" ? ["", ""] : [])];
    const term = { address: at, state: "live", pid: 9, argv: ["/bin/zsh", "-il"], title: shows, foreground: { pid: run === "shell" ? 9 : 10, name: run === "shell" ? "zsh" : run, argv }, status: run === "shell" ? null : { app: run === "pi" ? "pi" : "claude-code", state: "idle" }, program: { key: run === "shell" ? "zsh" : run } };
    const same = named ? named === "this" : run === "pi" && at === "t1" && shows.includes(title);
    assert.equal(pendingSuspendSnapshot({ entries: [entry] }, [term]) === null, same, `seed ${seed}: ${JSON.stringify({ argv, at, shows, title })}`);
  }
});

test("SU9: a resume types only into the terminal its session was in, and into none when that session runs again somewhere on its machine", () => {
  for (let i = 0; i < 400; i++) {
    const seed = 20273800 + i, d = dice(seed), agent = d.pick(["claude", "codex", "opencode"]), a = AGENTS[agent], id = d.uuid(), panes = [], terms = [];
    // Tabs as they are after a while: some with several panes, some of the same name, with shells and agents in them.
    const tabs = Array.from({ length: 1 + d.int(4) }, (_, t) => {
      for (let k = d.pick([1, 1, 2, 3]); k > 0; k--) {
        const n = terms.length, runs = d.pick(["shell", "shell", "other", "this"]), once = runs === "this" && terms.some((x) => x.runs === "this") ? "shell" : runs, argv = [a.bin, ...a.resume(once === "this" ? id : d.uuid())];
        panes.push({ pane: `p${n}`, tab: `T${t}`, terminal: `t${n}` });
        terms.push({ runs: once, address: `t${n}`, state: "live", pid: 100 + n, argv: ["/bin/zsh", "-il"], cwd: "/w/app", status: once === "shell" ? null : { app: a.app, state: "idle" }, foreground: once === "shell" ? { pid: 100 + n, name: "zsh", argv: ["/bin/zsh", "-il"], cwd: "/w/app" } : { pid: 500 + n, name: a.bin, argv, cwd: "/w/app" } });
      }
      return { id: `T${t}`, name: d.pick(["work", "work", "notes"]) };
    });
    // It was in one of these panes, or in one that is gone, as after a restart of the core, which gives new ids.
    const was = d.chance(0.5) ? d.pick(panes) : null, alone = was ? panes.filter((p) => p.tab === was.tab).length === 1 : d.chance(0.5);
    const entry = { address: was?.terminal ?? "t99", pane: was?.pane ?? "p99", tab: was?.tab ?? "T99", tabName: was ? tabs.find((t) => t.id === was.tab).name : "work", panesInTab: alone ? 1 : 2, space: "s1", spaceName: "app", machine: "", cwd: "/w/app", agent, sessionId: id, resumeArgv: [a.bin, ...a.resume(id)], resumeCommand: [a.bin, ...a.resume(id)].join(" ") };
    const spacesList = [{ id: "s1", name: "app", folder: "/w/app", machine: "", tabs }], act = resolveSuspendedEntryAction(entry, { spacesList, panesList: panes, terminalsList: terms });
    const live = terms.find((t) => t.runs === "this"), to = panes.find((p) => p.terminal === act.address), told = `seed ${seed}: ${JSON.stringify({ was, alone, terms: terms.map((t) => t.runs), panes, act })}`;
    assert.equal(act.action === "already-live", Boolean(live), told);
    assert.equal(pendingSuspendSnapshot({ entries: [entry] }, terms) === null, Boolean(live), told);
    if (live) { assert.equal(act.address, live.address, told); continue; }
    if (act.action !== "in-place") continue;
    assert.equal(terms.find((t) => t.address === act.address).runs, "shell", told);
    // Beside other panes only its own will do; a tab that held nothing else is known by its name too.
    if (act.address !== entry.address) assert.ok(alone && tabs.find((t) => t.id === to.tab).name === entry.tabName, told);
  }
});
