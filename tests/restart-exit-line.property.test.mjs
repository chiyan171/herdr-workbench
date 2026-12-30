// Restart, delete and suspend take the session from the resume line the agent prints when it exits. The exit texts below
// were read from the real programs: claude 2.1.358, codex 0.174.0, opencode 2.4.5, agy 1.6.1, pi 1.11.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runEndDirectAction, runShellWrappedRestart } from "../overlay/mods/session-manager/session-restart.mjs";
import { parseResumeFromArgv } from "../overlay/mods/session-manager/core.js";
import { runSendBatchAction, runSuspendAction } from "../overlay/mods/session-manager/session-suspend.mjs";
import { runBatchDelete, runDelete } from "../overlay/mods/session-manager/space-sessions.mjs";

const OLD = "11111111-1111-4111-8111-111111111111";
const NOW = "22222222-2222-4222-8222-222222222222";
const TIMINGS = { ctrlC1: 5, ctrlC2: 160, sigIntWait: 5, settleWait: 2, preSendClearMs: 1, verifyPollMs: 2, verifyAttempts: 20, settleVerifyMs: 2, codexLockCheckMs: 2 };

const AGENTS = {
  claude: { app: "claude-code", argv: ["claude", "--model", "opus"], resume: ["--resume"], exit: (id) => ["Resume this session with:", `claude --resume ${id}`] },
  codex: { app: "codex", argv: ["codex", "--no-daemon"], resume: ["resume"], exit: (id) => ["Token usage: total=8 input=5 output=3", "To continue this session, run:", `  codex resume ${id}`, "Or run codex resume and select cx second."] },
  antigravity: { app: "antigravity", argv: ["agy", "--no-server"], resume: ["--conversation"], exit: (id) => ["Resume with -c (or command below):", `agy --conversation=${id}`] },
  opencode: { app: "opencode", argv: ["opencode", "--auto"], resume: ["-s"], exit: (id) => ["  Session   mock reply", `  Continue  opencode -s ${id}`] },
  pi: { app: "pi", argv: ["pi"], resume: ["--session"], exit: (id) => ["To resume this session:", `pi --session ${id}`] },
};

/**
 * A shell tab with an agent in it. Two ctrl+c within 0.8 s (or a signal) end the agent, which prints `prints`; a busy one
 * takes the first as "stop working". `lag`: for so many looks the agent is still reported after it has ended.
 * `stubborn`: only a signal ends it.
 */
function tab({ agent, argv, prints = [], above = [], address = "t1", record = null, busy = false, lag = 0, stubborn = false }) {
  const shell = { pid: 100, name: "zsh", argv: ["/bin/zsh", "-il"], cwd: "/srv/app" };
  const state = { fg: { pid: 200, name: argv[0], argv, cwd: "/srv/app" }, screen: ["> chat"], sent: [], busy, closed: false };
  const old = state.fg;
  let armed = -Infinity;
  const quit = () => { state.fg = shell; state.screen = [...above, ...prints, "% "]; };
  const runner = {
    hcGet: async () => {
      const fg = state.fg === shell && lag-- > 0 ? old : state.fg;
      return { address, state: state.closed ? "finished" : "live", pid: 100, argv: shell.argv, cwd: "/srv/app", status: fg === shell ? null : { app: AGENTS[agent].app, state: state.busy ? "working" : "idle" }, foreground: fg };
    },
    hcRead: async () => state.screen.join("\n"),
    hcExec: async (args) => {
      if (args[0] === "keys") {
        const keys = args.slice(2);
        if (state.fg === shell) state.closed ||= keys.includes("ctrl+d");
        else if (stubborn) {}
        else if (state.busy) state.busy = false;
        else if (keys.length > 1 || Date.now() - armed < 800) quit();
        else armed = Date.now();
      }
      if (args[0] === "exec") return record ? { code: 0, stdout: JSON.stringify(record), stderr: "" } : { code: 1, stdout: "", stderr: "" };
      if (args[0] === "send") {
        const line = args.at(-1);
        state.sent.push(line);
        const words = line.replace(/^clear; /, "").split(" ");
        state.fg = { pid: 300, name: words[0], argv: words, cwd: "/srv/app" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    hcKill: async () => ({ code: 0 }),
  };
  return { state, runner, killFn: quit };
}

async function restart(t, agent, payload = {}, address = "t1", allowSignals = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-exit-line-"));
  try {
    return await runShellWrappedRestart({
      lockPath: path.join(dir, "lock.json"), homeDir: dir, runner: t.runner, killFn: t.killFn, allowSignals,
      payload: { address, agent, mode: "resume", machine: address.includes("/") ? address.split("/")[0] : "", expectedFgPid: 200, timings: TIMINGS, ...payload },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("EL1: after /clear or /new the restart goes to the conversation on screen, not to the one the agent was started with", async () => {
  for (const [agent, a] of Object.entries(AGENTS)) {
    for (const address of ["t1", "box/t1"]) {
      const argv = [...a.argv, ...a.resume, OLD];
      const t = tab({ agent, argv, address, above: [`% clear; ${argv.join(" ")}`], prints: a.exit(NOW) });
      const res = await restart(t, agent, { sessionId: OLD }, address);
      assert.equal(res.ok, true, `${agent} on ${address}: ${res.reason}`);
      assert.deepEqual(t.state.sent, [`clear; ${[...a.argv, a.resume[0].replace(/^-s$/, "--session"), NOW].join(" ")}`], `${agent} on ${address}`);
      assert.equal(res.sessionId, NOW);
    }
  }
});

test("EL2: an exit that prints nothing never takes the typed launch command for the answer", async () => {
  for (const [agent, a] of Object.entries(AGENTS)) {
    for (const prompt of ["% ", "me@host ~ $ ", "➜  app ", "% clear; "]) {
      const argv = [...a.argv, ...a.resume, OLD];
      const t = tab({ agent, argv, above: [`${prompt}${argv.join(" ")}`] });
      const res = await restart(t, agent, { sessionId: OLD });
      assert.equal(res.ok, false, `${agent} behind "${prompt}"`);
      assert.equal(res.code, "exit-id-missing");
      assert.deepEqual(t.state.sent, [], "nothing is started on a guess");
    }
  }
});

test("EL3: another agent's resume command left on the screen is not this agent's", async () => {
  const t = tab({ agent: "codex", argv: ["codex"], above: [`claude --resume ${OLD}`] });
  const res = await restart(t, "codex");
  assert.equal(res.code, "exit-id-missing");
  assert.deepEqual(t.state.sent, []);
});

test("EL4: a Claude that had to be killed prints nothing and is found by its own per-process record", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-exit-record-"));
  try {
    fs.mkdirSync(path.join(dir, ".claude/sessions"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".claude/sessions/200.json"), JSON.stringify({ pid: 200, sessionId: NOW }));
    const t = tab({ agent: "claude", argv: ["claude", "--resume", OLD], stubborn: true });
    const res = await runShellWrappedRestart({
      lockPath: path.join(dir, "lock.json"), homeDir: dir, runner: t.runner, killFn: t.killFn,
      payload: { address: "t1", agent: "claude", mode: "resume", sessionId: OLD, expectedFgPid: 200, timings: TIMINGS },
    });
    assert.equal(res.ok, true, res.reason);
    assert.deepEqual(t.state.sent, [`clear; claude --resume ${NOW}`]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("EL5: OpenCode's exit line, which uses -s, brings its conversation back", async () => {
  const id = "ses_d592a021affeD0wS1JZolQyPbF";
  for (const address of ["t1", "box/t1"]) {
    const t = tab({ agent: "opencode", argv: ["opencode", "--auto"], address, above: ["% opencode --auto"], prints: ["  Session   mock reply", `  Continue  opencode -s ${id}`] });
    const res = await restart(t, "opencode", {}, address);
    assert.equal(res.ok, true, res.reason);
    assert.deepEqual(t.state.sent, [`clear; opencode --auto --session ${id}`]);
  }
});

test("EL6: a second ctrl+c follows in time, a busy agent gets them again, and no key can close the shell under the agent", async () => {
  for (const [agent, a] of Object.entries(AGENTS)) {
    for (const address of ["t1", "box/t1"]) {
      for (const busy of [false, true]) {
        const t = tab({ agent, argv: a.argv, address, busy, lag: 1, prints: a.exit(NOW) });
        const res = await restart(t, agent, {}, address, false);
        assert.equal(t.state.closed, false, `${agent} on ${address}, busy ${busy}: the shell was closed`);
        assert.equal(res.ok, true, `${agent} on ${address}, busy ${busy}: ${res.reason}`);
        assert.equal(res.sessionId, NOW);
      }
    }
  }
});

test("EL7: an agent nobody has talked to yet starts again as a new one, with its flags, also after an earlier chat in that tab", async () => {
  for (const [agent, a] of Object.entries(AGENTS)) {
    for (const above of [[], a.exit(OLD).concat("% " + a.argv.join(" "))]) {
      const t = tab({ agent, argv: a.argv, above, prints: a.empty ?? [], record: { pid: 200, sessionId: NOW } });
      const res = await restart(t, agent);
      assert.equal(res.ok, true, `${agent}: ${res.reason}`);
      assert.equal(res.mode, "fresh");
      assert.deepEqual(t.state.sent, [`clear; ${a.argv.join(" ")}`]);
    }
  }
});

test("EL8: without a resume line it stops and says so when there was, or may have been, a conversation", async () => {
  const cases = {
    "started with a session": { argv: ["codex", "resume", OLD] },
    "speaks of resuming in words we do not know": { argv: ["codex"], prints: ["Resume with: codex-next open 42"] },
    "had to be killed": { argv: ["codex"], stubborn: true },
  };
  for (const [name, c] of Object.entries(cases)) {
    const t = tab({ agent: "codex", ...c });
    const res = await restart(t, "codex", { sessionId: c.argv[2] ?? "" });
    assert.equal(res.code, "exit-id-missing", name);
    assert.deepEqual(t.state.sent, [], name);
    // The session it was started with is offered, never taken.
    assert.equal(res.retryAvailable, Boolean(c.argv[2]), name);
    if (c.argv[2]) assert.match(res.retrySpec.launchCmd, new RegExp(`codex resume ${OLD}$`));
  }
});

test("EL9: the restart is over once the agent is up, not when the slow send comes back; a send that fails is reported", async () => {
  const t = tab({ agent: "claude", argv: ["claude"], prints: AGENTS.claude.exit(NOW) });
  const { hcExec } = t.runner;
  t.runner.hcExec = async (args) => { const r = await hcExec(args); if (args[0] === "send") await new Promise((r) => setTimeout(r, 1500).unref()); return r; };
  const t0 = performance.now();
  const res = await restart(t, "claude");
  assert.equal(res.ok, true, res.reason);
  assert.ok(performance.now() - t0 < 1200, "it waited for the send");

  const f = tab({ agent: "claude", argv: ["claude"], prints: AGENTS.claude.exit(NOW) });
  const plain = f.runner.hcExec;
  f.runner.hcExec = async (args) => (args[0] === "send" ? { code: 1, stdout: "", stderr: "no route" } : plain(args));
  const bad = await restart(f, "claude");
  assert.deepEqual([bad.code, bad.reason, bad.retrySpec.sessionId], ["send-failed", "no route", NOW]);
});

test("EL10: an agent without a shell under it is ended, and its conversation is named for the pane beside it", async () => {
  for (const [agent, a] of Object.entries(AGENTS)) {
    for (const [prints, mode] of [[a.exit(NOW), "resume"], [a.empty ?? [], "fresh"]]) {
      let live = true, pressed = 0;
      const runner = {
        hcGet: async () => ({ address: "t1", state: live ? "live" : "finished", pid: 200, argv: a.argv, status: { app: a.app, state: "idle" }, foreground: { pid: 200, name: a.argv[0], argv: a.argv } }),
        hcRead: async () => (live ? "> chat" : ["> chat", ...prints].join("\n")),
        hcExec: async (args) => { if (args[0] === "keys" && (pressed += args.length - 2) > 1) live = false; return { code: 0, stdout: "", stderr: "" }; },
      };
      const res = await runEndDirectAction({ runner, homeDir: os.tmpdir(), allowSignals: false, payload: { address: "t1", agent, mode: "resume", fgArgv: a.argv, expectedFgPid: 200, timings: TIMINGS } });
      assert.equal(res.ok, true, `${agent}: ${res.reason}`);
      assert.equal(res.mode, mode);
      assert.deepEqual(res.launchArgv, mode === "fresh" ? a.argv : [...a.argv, a.resume[0].replace(/^-s$/, "--session"), NOW]);
    }
  }
});

test("EL11: a delete erases the conversation the agent names as it ends, and nothing when another one was asked for", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-exit-delete-"));
  const one = (args) => runDelete(args);
  const batch = async ({ payload: { timings, ...item }, ...args }) => {
    const r = await runBatchDelete({ ...args, payload: { timings, items: [item] } });
    return { ok: r.deleted.length === 1, ...(r.deleted[0] ?? r.failed[0]) };
  };
  try {
    for (const [agent, a] of Object.entries(AGENTS)) {
      for (const [how, erase] of [["one", one], ["batch", batch]]) {
        const ask = async (prints, id, launched = OLD, more = {}) => {
          const argv = [...a.argv, ...(launched ? [...a.resume, launched] : [])], erased = [];
          const t = tab({ agent, argv, address: "box/t1", above: [`% ${argv.join(" ")}`], prints });
          const runner = { ...t.runner, ...more, hcExec: async (args) => {
            if (args[0] !== "exec") return t.runner.hcExec(args);
            if (args.includes("purge")) erased.push(...JSON.parse(args.at(-1)).items.map((x) => x.id));
            return { code: 0, stdout: JSON.stringify({ running: [], failed: [] }), stderr: "" };
          } };
          const go = (named) => erase({ dataDir: dir, homeDir: dir, runner, killFn: t.killFn, payload: { address: "box/t1", machine: "box", agent, id: named, timings: TIMINGS } });
          return { r: await go(id), erased, go };
        };
        const told = `${agent}, ${how}`;
        const same = await ask(a.exit(OLD), OLD);
        assert.deepEqual([same.r.ok, same.erased], [true, [OLD]], told);

        // After /clear the lists still name the conversation the agent was started with.
        const other = await ask(a.exit(NOW), OLD);
        assert.deepEqual([other.r.ok, other.erased, other.r.now?.id], [false, [], NOW], told);
        assert.equal((await other.go(NOW)).ok, true, "asked for by its own name, it is erased");
        assert.deepEqual(other.erased, [NOW], told);

        const unasked = await ask(a.exit(OLD), OLD, OLD, { hcGet: async () => null });
        assert.deepEqual([unasked.r.ok, unasked.erased], [false, []], `${told}: it may still be running`);
        const unnamed = await ask(a.exit(NOW), "");
        assert.deepEqual([unnamed.r.ok, unnamed.erased], [true, [NOW]], told);
        for (const id of [OLD, ""]) {
          const silent = await ask([], id);
          assert.deepEqual([silent.r.ok, silent.erased], [false, []], `${told}: nothing is said, nothing is erased`);
        }
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("EL12: a suspended agent waits in the queue with the conversation it names as it ends, and with the one it was started with when it names none", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-exit-suspend-"));
  try {
    for (const [agent, a] of Object.entries(AGENTS)) {
      for (const address of ["t1", "box/t1"]) {
        for (const [prints, want] of [[a.exit(NOW), NOW], [a.exit(OLD), OLD], [[], OLD]]) {
          const argv = [...a.argv, ...a.resume, OLD], suspendedPath = path.join(dir, "suspended.json");
          const t = tab({ agent, argv, address, above: [`% ${argv.join(" ")}`], prints });
          const cand = { address, agent, shellWrapped: true, fgPid: 200, fgName: argv[0], fgArgv: argv, title: "chat", preResume: parseResumeFromArgv(argv) };
          const res = await runSuspendAction({ suspendedPath, homeDir: dir, runner: t.runner, killFn: t.killFn, payload: { machine: address === "t1" ? "" : "box", candidates: [cand], timings: TIMINGS } });
          const [entry] = res.snapshot.entries;
          assert.deepEqual([entry.sessionId, parseResumeFromArgv(entry.resumeArgv)?.sessionId, entry.resumeCommand.includes(want)], [want, want, true], `${agent} on ${address}`);
        }
        // Nobody has talked to this one. The line above it is from an earlier chat in the same tab.
        const t = tab({ agent, argv: a.argv, address, above: [...a.exit(OLD), `% ${a.argv.join(" ")}`] });
        const cand = { address, agent, shellWrapped: true, fgPid: 200, fgName: a.argv[0], fgArgv: a.argv, title: "chat", preResume: null };
        const res = await runSuspendAction({ suspendedPath: path.join(dir, "suspended.json"), homeDir: dir, runner: t.runner, killFn: t.killFn, payload: { machine: address === "t1" ? "" : "box", candidates: [cand], timings: TIMINGS } });
        assert.deepEqual([res.suspendedCount, res.emptyToClose.map((e) => e.address)], [0, [address]], `${agent} on ${address}, new`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("EL13: a resume is over once the agent reports that it is up, not when the slow send comes back, and one that quits again is no success", async () => {
  const shell = { pid: 100, name: "zsh", argv: ["/bin/zsh", "-il"], cwd: "/srv/app" };
  for (const [agent, a] of Object.entries(AGENTS)) {
    for (const address of ["t1", "box/t1"]) {
      const command = [a.argv[0], ...a.resume, NOW].join(" ");
      /** `states`: what the agent reports, look by look after the command was typed; "gone" is back at the shell. */
      const resume = async (states, sendCode = 0) => {
        let typed = false, answer = null;
        // Pi blanks its own arguments, and names its tab after the folder.
        const fg = { pid: 300, name: a.argv[0], argv: agent === "pi" ? ["pi", "", ""] : command.split(" "), cwd: "/srv/app" };
        const runner = {
          hcGet: async () => {
            const state = typed ? (states.length > 1 ? states.shift() : states[0]) : "gone";
            if (typed && state === states[0] && states.length === 1) answer?.();
            return { address, state: "live", pid: 100, argv: shell.argv, title: "app", foreground: state === "gone" ? shell : fg, status: state === "gone" || !state ? null : { app: a.app, state } };
          },
          hcExec: async (args) => {
            if (args[0] !== "send") return { code: 0, stdout: "", stderr: "" };
            typed = true;
            if (sendCode) return { code: sendCode, stdout: "", stderr: "no such terminal" };
            // It answers once the states have run out, and never for an agent that is up and stays up.
            await new Promise((r) => { answer = states.at(-1) === "idle" ? () => {} : r; });
            return { code: 0, stdout: "", stderr: "" };
          },
        };
        const { results } = await runSendBatchAction({ runner, payload: { timings: { shellPollWait: 1, shellMaxPolls: 3 }, items: [{ address, command, sessionId: NOW, agent, title: "Fix the login" }] } });
        return [results[0].ok, results[0].reason];
      };
      const told = `${agent} on ${address}`;
      const slow = await Promise.race([resume(["gone", "", "idle"]), new Promise((r) => { setTimeout(r, 1500, "still waiting for the send"); })]);
      assert.deepEqual(slow, [true, "started"], told);
      // An id that is gone: the program is there for a second and says nothing.
      assert.deepEqual(await resume(["", "", "gone"]), [false, "start-unconfirmed"], told);
      assert.deepEqual(await resume(["gone"], 1), [false, "no such terminal"], told);
    }
  }
});

test("EL14: the resume worker ends with its answer and does not stay for the slow send", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-resume-worker-"));
  try {
    const state = path.join(dir, "state.json"), up = path.join(dir, "up.json"), hc = path.join(dir, "hc");
    const term = { address: "t1", state: "live", pid: 100, argv: ["/bin/zsh", "-il"], status: null, foreground: { pid: 100, name: "zsh", argv: ["-zsh"] } };
    fs.writeFileSync(state, JSON.stringify(term));
    fs.writeFileSync(up, JSON.stringify({ ...term, status: { app: "claude-code", state: "idle" }, foreground: { pid: 300, name: "claude", argv: ["claude", "--resume", NOW] } }));
    fs.writeFileSync(hc, `#!/bin/sh\ncase "$1" in get) cat '${state}';; send) cp '${up}' '${state}'; sleep 5;; esac\n`, { mode: 0o755 });
    const worker = fileURLToPath(new URL("../overlay/mods/session-manager/session-suspend.mjs", import.meta.url));
    const payload = { items: [{ address: "t1", command: `claude --resume ${NOW}`, sessionId: NOW, agent: "claude", title: "chat" }] };
    const t0 = performance.now();
    const out = await new Promise((resolve, reject) => {
      execFile(process.execPath, [worker, path.join(dir, "suspended.json"), "send-batch", JSON.stringify(payload)], { env: { PATH: process.env.PATH, HOME: dir, HERDR_SUSPEND_MOCK_BIN_DIR: dir } }, (e, stdout) => (e ? reject(e) : resolve(stdout)));
    });
    assert.equal(JSON.parse(out).results[0].reason, "started");
    assert.ok(performance.now() - t0 < 4000, "it stayed for the send");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
