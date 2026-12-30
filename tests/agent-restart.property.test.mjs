// RS1-RS9: a restart brings back the conversation that was on the screen, with the flags the person gave, in the same shell,
// whatever the agent is, however it was started and however slow the terminal is.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireRestartLock, readLockFile, releaseRestartLock, runEndDirectAction, runPreflightAction, runRetryLaunchAction, runShellWrappedRestart } from "../overlay/mods/session-manager/session-restart.mjs";
import { AGENTS, NAMES, makeDesk, noTime } from "./agent-desk.mjs";
import { dice } from "./fuzz-rng.mjs";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-restart-"));
process.on("exit", () => fs.rmSync(HOME, { recursive: true, force: true }));

/** How a person may have started an agent: { argv, keep: what must come back on a resume, first: the prompt given with it }. */
function launch(d, agent, id = "") {
  const a = AGENTS[agent], keep = d.some(a.flags, 0.5).flat(), last = !id && a.last.length && d.chance(0.25) ? d.pick(a.last) : [], first = !id && a.prompt && d.chance(0.25) ? ["fix the bug"] : [];
  // A flag that takes many values would take the prompt too.
  const flags = first.length && keep.includes("--add-dir") ? keep.filter((w) => !/^(--add-dir|\/w\/[ab])$/.test(w)) : keep;
  return { argv: [a.bin, ...last, ...flags, ...first, ...(id ? a.resume(id) : [])], keep: flags, first };
}
const restart = (desk, t, agent, payload = {}, more = {}) => runShellWrappedRestart({
  lockPath: path.join(HOME, `${crypto.randomUUID()}.json`), homeDir: HOME, runner: desk.runner, killFn: desk.kill, ...more,
  payload: { address: t.address, agent, mode: "resume", machine: t.address.includes("/") ? "box" : "", expectedFgPid: t.fg.pid, ...payload },
});
/** `n` cases side by side, each with its own seed: they mostly wait. */
async function cases(n, first, run) {
  let i = 0;
  await noTime(() => Promise.all(Array.from({ length: 12 }, async () => { while (i < n) { const seed = first + i++; await run(seed, dice(seed)); } })));
}
const where = (d) => d.pick(["t1", "box/t1"]);

test("RS1: the conversation on the screen comes back, with every flag and nothing said again, by one line typed into the same shell", async () => {
  await cases(100, 20271600, async (seed, d) => {
    const agent = d.pick(NAMES), a = AGENTS[agent], now = d.uuid(), old = d.chance(0.5) ? d.pick([now, d.uuid()]) : "";
    const { argv, keep } = launch(d, agent, old), desk = makeDesk({ clearFails: d.chance(0.3) });
    const above = d.chance(0.5) ? ["% " + a.bin, ...a.exit(d.uuid())] : [];
    // The program that the installed command starts, not the command itself.
    if (agent === "codex" && d.chance(0.4)) argv[0] = "/opt/lib/node_modules/@openai/codex/vendor/arm64/bin/codex";
    const t = desk.add({ address: where(d), agent, argv, id: now, above, busy: d.chance(0.3), lag: d.int(3), rc: d.int(4), keep: d.chance(0.5), line: [a.bin, ...argv.slice(1)].join(" ") });
    if (t.address !== "t1") t.blink = d.pick([0, 3, 4]);
    const kept = t.keep, told = `seed ${seed}: ${argv.join(" ")} on ${t.address}`;
    const res = await restart(desk, t, agent, { sessionId: old });
    assert.equal(t.closed, undefined, `${told}: the shell was closed`);
    assert.equal(res.ok, true, `${told}: ${res.reason}`);
    assert.equal(res.sessionId, now, told);
    assert.equal(t.ran.length, 1, told);
    assert.deepEqual(t.fg?.typed, [a.bin, ...keep, ...a.resume(now)], told);
    assert.equal(t.keep, kept, told);
    assert.equal(desk.signals.length, 0, `${told}: it leaves on its keys`);
    assert.equal(desk.sending.size, 1, `${told}: over when the agent is up, not when the send is`);
  });
});

test("RS2: an agent nobody has talked to starts anew with its flags; one started with a session that names none starts nothing and says so", async () => {
  await cases(90, 20271800, async (seed, d) => {
    const agent = d.pick(NAMES), a = AGENTS[agent], old = d.chance(0.4) ? d.uuid() : "";
    const { argv } = launch(d, agent, old), desk = makeDesk(), before = d.uuid();
    const above = d.chance(0.6) ? ["% " + a.bin, ...a.exit(before)] : [];
    const t = desk.add({ address: where(d), agent, argv, id: "", above, lag: d.int(2), rc: d.int(3) }), told = `seed ${seed}: ${argv.join(" ")} on ${t.address}`;
    const res = await restart(desk, t, agent, { sessionId: old });
    assert.ok(!t.ran.some((l) => l.includes(before)), `${told}: took up the chat before it`);
    if (old) {
      assert.equal(res.code, "exit-id-missing", told);
      assert.deepEqual(t.ran, [], told);
      assert.equal(res.retrySpec.sessionId, old, told);
    } else {
      assert.equal(res.ok, true, `${told}: ${res.reason}`);
      const last = argv.filter((w, k) => k > 0 && a.last.flat().includes(w) && !(agent === "codex"));
      assert.deepEqual(t.fg?.typed, argv.filter((w) => !last.includes(w)), told);
    }
  });
});

test("RS3: whatever stands at the prompt, a restart, a retry and a reset of the shell never run it", async () => {
  const TYPED = ["rm -rf notes ", "touch a b", "35;12;8M", "git push", "^[[<0;1;1M"];
  await cases(90, 20271950, async (seed, d) => {
    const agent = d.pick(NAMES), id = d.uuid(), desk = makeDesk(), t = desk.add({ address: where(d), agent, id, rc: 0 }), typed = d.pick(TYPED);
    const way = d.pick(["restart", "retry", "reset"]), told = `seed ${seed}: ${way} over ${JSON.stringify(typed)}`, line = [AGENTS[agent].bin, ...AGENTS[agent].resume(id)].join(" ");
    let res;
    if (way === "restart") {
      // What the terminal still sent for the mouse as the agent left.
      t.typed = typed;
      res = await restart(desk, t, agent);
    } else {
      await desk.runner.hcExec(["keys", t.address, "ctrl+c", "ctrl+c"]);
      t.typed = typed;
      const payload = way === "reset" ? { address: t.address, mode: "shell-reset" } : { address: t.address, agent, machine: t.address.includes("/") ? "box" : "", mode: "resume", sessionId: id, launchCmd: line };
      res = await (way === "reset" ? runShellWrappedRestart : runRetryLaunchAction)({ lockPath: path.join(HOME, `${seed}.json`), homeDir: HOME, runner: desk.runner, payload });
    }
    assert.equal(res.ok, true, `${told}: ${res.reason}`);
    assert.deepEqual(t.ran.filter((l) => l.includes(typed.trim())), [], told);
    assert.equal(t.ran.length, 1, told);
  });
});

test("RS3b: an agent that leaves at the first ctrl+c does not take its shell along, and comes back in the conversation on screen", async () => {
  await cases(60, 20272010, async (seed, d) => {
    const agent = d.pick(NAMES), id = d.uuid(), started = d.pick([[], AGENTS[agent].resume(d.uuid())]), desk = makeDesk();
    const t = desk.add({ address: where(d), agent, id, argv: [AGENTS[agent].bin, ...started], eager: true, lag: d.pick([0, 1, 3]) }), shell = t.pid;
    const res = await restart(desk, t, agent), told = `seed ${seed}: ${agent} on ${t.address}`;
    assert.equal(t.pid, shell, `${told}: the shell is still the one it was`);
    assert.deepEqual([res.ok, res.sessionId], [true, id], `${told}: ${res.reason}`);
  });
});

test("RS3c: when the shell went down with the agent, no empty session is started in place of the conversation", async () => {
  await cases(40, 20272020, async (seed, d) => {
    const agent = d.pick(NAMES), id = d.uuid(), desk = makeDesk(), record = agent === "claude", t = desk.add({ address: `box/t${seed}`, agent, id, argv: [AGENTS[agent].bin], record });
    const { hcExec } = desk.runner;
    desk.runner.hcExec = async (args, ms) => { const had = t.fg, r = await hcExec(args, ms); if (args[0] === "keys" && had && !t.fg) { t.pid = 9999; t.screen = [t.prompt]; } return r; };
    const res = await restart(desk, t, agent), told = `seed ${seed}: ${agent}`;
    if (record) assert.deepEqual([res.ok, res.sessionId], [true, id], `${told}: ${res.reason}`);
    else assert.deepEqual([res.code, t.sent], ["exit-id-missing", []], told);
  });
});

test("RS4: an agent that hears no key is ended by its own pid; Claude comes back by its record, and for the others nothing is started", async () => {
  await cases(48, 20272050, async (seed, d) => {
    const agent = d.pick(NAMES), id = d.uuid(), old = d.chance(0.5) ? d.uuid() : "", { argv } = launch(d, agent, old), desk = makeDesk();
    const t = desk.add({ address: "box/t1", agent, argv, id, deaf: d.pick([true, "very"]), record: d.chance(0.7) }), was = t.fg.pid, told = `seed ${seed}: ${argv.join(" ")}`;
    const res = await restart(desk, t, agent, { sessionId: old });
    assert.equal(t.closed, undefined, told);
    assert.ok(desk.signals.length > 0 && desk.signals.every(([p]) => p === was), `${told}: ${JSON.stringify(desk.signals)}`);
    if (agent === "claude" && t.record !== false) {
      assert.equal(res.sessionId, id, `${told}: ${res.reason}`);
      assert.equal(t.fg?.id, id, told);
    } else {
      assert.equal(res.code, "exit-id-missing", `${told}: ${res.reason}`);
      assert.deepEqual(t.ran, [], told);
    }
  });
});

test("RS5: an agent without a shell under it is ended, and what is to be started beside it names its conversation and flags", async () => {
  await cases(80, 20272150, async (seed, d) => {
    const agent = d.pick(NAMES), a = AGENTS[agent], id = d.chance(0.8) ? d.uuid() : "", old = id && d.chance(0.5) ? d.uuid() : "", { argv, keep, first } = launch(d, agent, old), desk = makeDesk();
    const t = desk.add({ address: where(d), agent, argv, id, direct: true, busy: d.chance(0.3) }), told = `seed ${seed}: ${argv.join(" ")}`;
    const res = await runEndDirectAction({ homeDir: HOME, runner: desk.runner, killFn: desk.kill, payload: { address: t.address, agent, fgArgv: argv, expectedFgPid: t.fg.pid } });
    assert.equal(res.ok, true, `${told}: ${res.reason}`);
    assert.equal(t.closed, true, told);
    assert.deepEqual(res.launchArgv, id ? [a.bin, ...keep, ...a.resume(id)] : [a.bin, ...keep, ...first], told);
  });
});

test("RS6: a Codex session held by another app is opened through the daemon, once; with no such flag to drop it says who holds it", async () => {
  await cases(40, 20272250, async (seed, d) => {
    const id = d.uuid(), { argv, keep } = launch(d, "codex"), desk = makeDesk();
    const t = desk.add({ address: where(d), agent: "codex", argv, id }), told = `seed ${seed}: ${argv.join(" ")}`;
    t.elsewhere = true;
    const res = await restart(desk, t, "codex");
    assert.equal(res.ok, true, `${told}: ${res.reason}`);
    assert.deepEqual(t.fg?.typed, ["codex", ...keep.filter((w) => w !== "--no-daemon"), "resume", id], told);
    assert.equal(t.ran.length, keep.includes("--no-daemon") ? 2 : 1, told);
  });
});

test("RS7: one click is enough unless work or unsent text is at stake, whatever the session is known by", async () => {
  await cases(150, 20272300, async (seed, d) => {
    const agent = d.pick(NAMES), { argv } = launch(d, agent, d.chance(0.5) ? d.uuid() : ""), desk = makeDesk();
    const t = desk.add({ address: where(d), agent, argv, id: d.chance(0.7) ? d.uuid() : "", busy: d.chance(0.3), draft: d.chance(0.3) ? d.pick(["a", "please also fix", "7"]) : "" }), told = `seed ${seed}: ${argv.join(" ")}`;
    const res = await runPreflightAction({ lockPath: path.join(HOME, "lock.json"), homeDir: HOME, runner: desk.runner, payload: { address: t.address } });
    assert.equal(res.allowed, true, `${told}: ${res.reason}`);
    assert.equal(res.agent, agent, told);
    assert.equal(res.needsConfirm, Boolean(t.busy || t.draft), `${told}: ${res.confirmReason}`);
  });
});

test("RS8: a terminal is restarted by one at a time, and by the next one when that worker died", () => {
  for (let i = 0; i < 15; i++) {
    const seed = 20272500 + i, d = dice(seed), file = path.join(HOME, `lock-${seed}.json`), held = new Map();
    let now = 1e12;
    for (let k = 0; k < 25; k++) {
      const address = `t${d.int(3)}`, token = `w${d.int(4)}`, told = `seed ${seed}, step ${k}: ${token} on ${address}`;
      now += d.int(40000);
      const by = held.get(address), free = !by || by.until <= now;
      if (d.chance(0.6)) {
        const got = acquireRestartLock(file, { address, token, now, ttlMs: 60000 }).ok;
        assert.equal(got, free || by.token === token, told);
        if (got) held.set(address, { token, until: now + 60000 }); // and a worker that dies here never gives it back
      } else {
        releaseRestartLock(file, { address, token, now });
        if (!free && by.token === token) held.delete(address);
      }
      assert.deepEqual(Object.keys(readLockFile(file, now).locks).sort(), [...held].filter(([, h]) => h.until > now).map(([a]) => a).sort(), told);
    }
  }
});

test("RS9: restarts that begin at the same moment all keep their lock, and of two on one terminal only one goes on", async () => {
  const worker = fileURLToPath(new URL("../overlay/mods/session-manager/session-restart.mjs", import.meta.url));
  for (const seed of [20272600, 20272601]) {
    const d = dice(seed), file = path.join(HOME, `same-${seed}.json`), jobs = Array.from({ length: 10 }, (_, i) => ({ address: `t${d.int(7)}`, token: `w${i}` }));
    const said = await Promise.all(jobs.map((job) => new Promise((done) => {
      const req = path.join(HOME, `req-${seed}-${job.token}.json`);
      fs.writeFileSync(req, JSON.stringify(job));
      const p = spawn(process.execPath, [worker, file, "lock-acquire", req], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      p.stdout.on("data", (c) => { out += c; }).on("end", () => done(JSON.parse(out)));
    })));
    const won = jobs.filter((_, i) => said[i].ok), addresses = [...new Set(jobs.map((j) => j.address))].sort();
    assert.deepEqual(won.map((j) => j.address).sort(), addresses, `seed ${seed}: ${JSON.stringify(jobs)}`);
    assert.deepEqual(Object.keys(readLockFile(file).locks).sort(), addresses, `seed ${seed}`);
  }
});
