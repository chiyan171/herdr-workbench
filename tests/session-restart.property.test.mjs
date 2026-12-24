import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildPreservedRestartArgv,
  buildShellResetCommand,
  buildShellRestartCommand,
  classifyRestartPreflight,
  detectBrandNewEmptyAgent,
  detectCodexSessionLockedScreen,
  detectTargetShell,
  detectUnsentDraftHeuristic,
  encodePiSessionDirName,
  extractLiveSessionIdFromScreen,
  normalizeBinName,
  parseSessionFromArgv,
  redactCommandForLog,
  verifyRestartedSession,
} from "../overlay/mods/session-manager/restart-core.js";
import {
  acquireRestartLock,
  readLockFile,
  releaseRestartLock,
  resolveClaudeSessionIdFromDisk,
  resolvePiSessionIdFromDisk,
  runPreflightAction,
  runRetryLaunchAction,
  runShellWrappedRestart,
} from "../overlay/mods/session-manager/session-restart.mjs";
import {
  isConfirmedShell,
  isLiveBackAtShell,
  isShellWrappedTerminal,
} from "../overlay/mods/session-manager/core.js";
import { terminateAgentTerminal } from "../overlay/mods/session-manager/session-suspend.mjs";
import {
  buildRestartMenuItems,
  createArmedConfirm,
  matchesArmedConfirm,
  resolveRestartButtonPresentation,
} from "../overlay/mods/pane-names/restart-ui.js";

test("SR1: cross-platform binary/shell detection & lossless flag-preserving resume/fresh argv (Windows paths + models + profiles)", () => {
  assert.equal(normalizeBinName("C:\\Users\\demo\\AppData\\Roaming\\npm\\agy.cmd"), "agy");
  assert.equal(normalizeBinName("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"), "powershell");
  assert.equal(normalizeBinName("/opt/homebrew/bin/-zsh"), "zsh");

  assert.equal(detectTargetShell({ argv: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-NoExit"] }), "powershell");
  assert.equal(detectTargetShell({ argv: ["C:\\Windows\\System32\\cmd.exe"] }), "cmd");
  assert.equal(detectTargetShell({ argv: ["/usr/bin/fish", "-i"] }), "fish");
  assert.equal(detectTargetShell({ argv: ["/bin/zsh", "-il"] }), "posix");
  assert.equal(detectTargetShell({ argv: ["codex", "--no-daemon"] }), "none");

  // Windows path AGY with custom --model & --mode: parses sessionId AND preserves ALL flags!
  const winAgy = ["C:\\Tools\\agy.exe", "--model", "gemini-3-pro", "--mode", "plan", "--conversation", "abc-12345678"];
  assert.deepEqual(parseSessionFromArgv(winAgy), { agent: "antigravity", bin: "agy", sessionId: "abc-12345678" });
  const resAgy = buildPreservedRestartArgv({ fgArgv: winAgy, agent: "antigravity", sessionId: "abc-12345678", mode: "resume" });
  assert.deepEqual(resAgy, ["C:\\Tools\\agy.exe", "--model", "gemini-3-pro", "--mode", "plan", "--conversation", "abc-12345678"]);

  // Fresh mode strips ONLY session flag, keeps model & mode!
  const freshAgy = buildPreservedRestartArgv({ fgArgv: winAgy, agent: "antigravity", mode: "fresh" });
  assert.deepEqual(freshAgy, ["C:\\Tools\\agy.exe", "--model", "gemini-3-pro", "--mode", "plan"]);

  // Claude with --dangerously-skip-permissions & --model & --effort preserved!
  const claudeArgv = ["claude", "--model", "claude-opus-4-6", "--dangerously-skip-permissions", "--effort", "high", "--resume", "sess-9999"];
  assert.deepEqual(
    buildPreservedRestartArgv({ fgArgv: claudeArgv, agent: "claude", sessionId: "sess-9999", mode: "resume" }),
    ["claude", "--model", "claude-opus-4-6", "--dangerously-skip-permissions", "--effort", "high", "--resume", "sess-9999"],
  );

  // Codex preserves -p profile & -m model WITHOUT force-injecting --no-daemon (prevents daemon lock conflict)
  const codexArgv = ["codex", "-p", "work", "-m", "gpt-5.4", "resume", "codex-7777"];
  assert.deepEqual(
    buildPreservedRestartArgv({ fgArgv: codexArgv, agent: "codex", sessionId: "codex-7777", mode: "resume" }),
    ["codex", "-p", "work", "-m", "gpt-5.4", "resume", "codex-7777"],
  );

  // Windows npm/node-wrapped Claude CLI (`node.exe C:\...\@anthropic-ai\claude-code\cli.js`) unwraps & preserves flags!
  const winNodeClaude = ["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\demo\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js", "--model", "claude-opus-4-6", "--resume", "win-sess-42"];
  assert.deepEqual(parseSessionFromArgv(winNodeClaude), { agent: "claude", bin: "cli.js", sessionId: "win-sess-42" });
  assert.deepEqual(
    buildPreservedRestartArgv({ fgArgv: winNodeClaude, agent: "claude", sessionId: "win-sess-42", mode: "resume" }),
    ["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\demo\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js", "--model", "claude-opus-4-6", "--resume", "win-sess-42"],
  );

  // Linux nested `/usr/bin/env node /path/to/codex` wrapper unwraps & preserves flags!
  const linuxEnvNode = ["/usr/bin/env", "node", "/opt/bin/codex", "--no-daemon", "-p", "sshprof", "resume", "ssh-sess-11223344"];
  assert.deepEqual(parseSessionFromArgv(linuxEnvNode), { agent: "codex", bin: "codex", sessionId: "ssh-sess-11223344" });
  assert.deepEqual(
    buildPreservedRestartArgv({ fgArgv: linuxEnvNode, agent: "codex", sessionId: "ssh-sess-11223344", mode: "resume" }),
    ["/usr/bin/env", "node", "/opt/bin/codex", "--no-daemon", "-p", "sshprof", "resume", "ssh-sess-11223344"],
  );

  // Target-shell command formatting (PowerShell vs CMD vs Fish vs POSIX)
  const psCmd = buildShellRestartCommand(["agy", "--conversation", "id-1"], { shellKind: "powershell", targetDir: "C:/demo/my repo", currentCwd: "C:/" });
  assert.match(psCmd, /^Clear-Host; Set-Location -LiteralPath 'C:\\demo\\my repo'; & 'agy' '--conversation' 'id-1'$/);

  const cmdCmd = buildShellRestartCommand(["agy", "--conversation", "id-1"], { shellKind: "cmd", targetDir: "C:/demo/my repo", currentCwd: "C:/" });
  assert.match(cmdCmd, /^cls & cd \/d "C:\\demo\\my repo" && agy --conversation id-1$/);

  const fishCmd = buildShellRestartCommand(["agy", "--conversation", "id-1"], { shellKind: "fish", targetDir: "/srv/my repo", currentCwd: "/srv" });
  assert.equal(fishCmd, "clear; cd '/srv/my repo'; and agy --conversation id-1");

  const posixCmd = buildShellRestartCommand(["agy", "--conversation", "id-1"], { shellKind: "posix", targetDir: "/srv/my repo", currentCwd: "/srv" });
  assert.equal(posixCmd, "clear; cd '/srv/my repo' && agy --conversation id-1");

  assert.equal(buildShellResetCommand("powershell"), "Clear-Host");
  assert.equal(buildShellResetCommand("cmd"), "cls");
  assert.equal(buildShellResetCommand("posix"), "clear");

  // Secret redaction
  const redacted = redactCommandForLog("API_KEY=sk-secret123 agy --token mytok12345 --model pro");
  assert.doesNotMatch(redacted, /sk-secret123|mytok12345/);
  assert.match(redacted, /\[REDACTED\]/);
});

test("SR2: 3-tier preflight & full safety matrix (Tier A/B/C, Working/Blocked/Running/Busy/Draft/Non-Agent/Offline/Shell)", () => {
  const baseShellAgy = {
    address: "t1",
    state: "live",
    pid: 100,
    argv: ["/bin/zsh", "-il"],
    cwd: "/srv/app",
    turn: 5,
    status: { app: "antigravity", state: "idle" },
    foreground: { pid: 200, name: "agy", argv: ["agy", "--conversation", "conv-12345678"], cwd: "/srv/app" },
  };

  // Tier A Idle + no draft -> 1-click!
  const tA = classifyRestartPreflight({ termInfo: baseShellAgy, screenText: "› Ask anything" });
  assert.equal(tA.allowed, true);
  assert.equal(tA.tier, "A");
  assert.equal(tA.needsConfirm, false);
  assert.equal(tA.abortIfEscalatedFromIdle, true);

  // Blocked / Needs you -> requires confirmation!
  const blocked = classifyRestartPreflight({ termInfo: { ...baseShellAgy, status: { app: "antigravity", state: "blocked" } } });
  assert.equal(blocked.allowed, true);
  assert.equal(blocked.needsConfirm, true);
  assert.match(blocked.confirmReason, /Needs you/);

  // Working / Running / Busy -> ALL require confirmation!
  for (const st of ["working", "running", "busy"]) {
    const res = classifyRestartPreflight({ termInfo: { ...baseShellAgy, status: { app: "antigravity", state: st } } });
    assert.equal(res.needsConfirm, true, `status ${st} must require confirm`);
  }

  // Unsent draft heuristic -> elevates Idle to confirm, ignores known placeholders!
  assert.equal(detectUnsentDraftHeuristic("codex", "› Ask Codex to do anything").hasDraft, false);
  assert.equal(detectUnsentDraftHeuristic("codex", "› please refactor auth middleware now").hasDraft, true);
  const withDraft = classifyRestartPreflight({ termInfo: baseShellAgy, screenText: "› please refactor auth middleware now" });
  assert.equal(withDraft.needsConfirm, true);
  assert.match(withDraft.confirmReason, /草稿/);

  // Started without a session: the agent names it when it ends, so one click is enough.
  const bareActive = {
    ...baseShellAgy,
    foreground: { pid: 200, name: "agy", argv: ["agy"], cwd: "/srv/app" },
  };
  const tB = classifyRestartPreflight({ termInfo: bareActive });
  assert.equal(tB.allowed, true);
  assert.equal(tB.sessionId, "");
  assert.equal(tB.needsConfirm, false);

  // No shell under it: also allowed, the session is named at the exit. An agent that names none is left alone.
  const directNoId = {
    address: "t9",
    state: "live",
    pid: 300,
    argv: ["codex", "--no-daemon"],
    cwd: "/srv/app",
    turn: 4,
    status: { app: "codex", state: "idle" },
    foreground: { pid: 300, name: "codex", argv: ["codex", "--no-daemon"] },
  };
  const tC = classifyRestartPreflight({ termInfo: directNoId });
  assert.equal(tC.allowed, true);
  assert.equal(tC.shellWrapped, false);
  assert.equal(classifyRestartPreflight({ termInfo: { ...directNoId, argv: ["goose"], status: { app: "goose", state: "idle" }, foreground: { pid: 300, name: "goose", argv: ["goose"] } } }).allowed, false);

  // Non-agent foreground program (`vim`) -> BLOCKED!
  const vimTerm = {
    address: "t2",
    state: "live",
    pid: 100,
    argv: ["/bin/zsh", "-il"],
    status: null,
    foreground: { pid: 250, name: "vim", argv: ["vim", "README.md"] },
  };
  assert.equal(classifyRestartPreflight({ termInfo: vimTerm }).code, "non-agent-program");

  // Pure Shell -> shell-reset semantic!
  const pureShell = {
    address: "t3",
    state: "live",
    pid: 100,
    argv: ["/bin/zsh", "-il"],
    status: null,
    foreground: { pid: 100, name: "zsh", argv: ["/bin/zsh", "-il"] },
  };
  const shRes = classifyRestartPreflight({ termInfo: pureShell });
  assert.equal(shRes.allowed, true);
  assert.equal(shRes.mode, "shell-reset");

  // SSH offline -> blocked!
  assert.equal(classifyRestartPreflight({ termInfo: baseShellAgy, machineConnected: false }).code, "machine-offline");
});

test("SR3: verifyRestartedSession rejects cross-Agent same-ID spoofing, same-PID zombies, wrong machine, and shell fallback", () => {
  const expected = { address: "t5", machine: "", agent: "codex", mode: "resume", sessionId: "same-id-1234", oldFgPid: 500 };

  // Codex Round 2 P0-1 regression: AGY running with same Session ID MUST FAIL verification!
  const wrongAgent = {
    address: "t5",
    state: "live",
    pid: 100,
    argv: ["/bin/zsh", "-il"],
    status: { app: "antigravity", state: "idle" },
    foreground: { pid: 600, name: "agy", argv: ["agy", "--conversation", "same-id-1234"] },
  };
  assert.equal(verifyRestartedSession(wrongAgent, expected).code, "agent-mismatch");

  // Same PID (old process never exited) MUST FAIL!
  const samePid = {
    address: "t5",
    state: "live",
    pid: 100,
    argv: ["/bin/zsh", "-il"],
    status: { app: "codex", state: "idle" },
    foreground: { pid: 500, name: "codex", argv: ["codex", "--no-daemon", "resume", "same-id-1234"] },
  };
  assert.equal(verifyRestartedSession(samePid, expected).code, "same-pid");

  // Matching Codex + new PID + matching ID -> PASS!
  const ok = { ...samePid, foreground: { ...samePid.foreground, pid: 601 } };
  assert.equal(verifyRestartedSession(ok, expected).ok, true);
});

test("SR4: real session-restart.mjs worker with mock hc verifies TOCTOU Idle->Working abort, keep=false preservation, readback crash retry, and lock cleanup", { skip: process.platform === "win32" && "POSIX #!/bin/sh mock hc test" }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sr4-"));
  const lockPath = path.join(tmpDir, "restarting.json");
  const statePath = path.join(tmpDir, "mock-state.json");
  const logPath = path.join(tmpDir, "mock-log.jsonl");
  const mockBinDir = path.join(tmpDir, "bin");
  fs.mkdirSync(mockBinDir, { recursive: true });

  const mockHc = path.join(mockBinDir, "hc");
  fs.writeFileSync(mockHc, `#!/usr/bin/env node
const fs = require("fs");
const statePath = ${JSON.stringify(statePath)};
const logPath = ${JSON.stringify(logPath)};
const args = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
fs.appendFileSync(logPath, JSON.stringify({ args, envHasCaller: Boolean(process.env.HC_TERMINAL_ID || process.env.HC_SCOPE || process.env.HC_TERMINAL_SOCKET) }) + "\\n");

if (args[0] === "get") {
  st.getCalls = (st.getCalls || 0) + 1;
  if (st.scenario === "toctou-busy" && st.getCalls >= 3) {
    st.term.status = { app: "antigravity", state: "working" };
  }
  if (st.scenario === "crash-after-launch" && st.launched && st.postLaunchGets >= 1) {
    st.term.status = null;
    st.term.foreground = { pid: 100, name: "zsh", argv: ["/bin/zsh", "-il"], cwd: "/srv/app" };
  }
  if (st.launched) st.postLaunchGets = (st.postLaunchGets || 0) + 1;
  fs.writeFileSync(statePath, JSON.stringify(st));
  process.stdout.write(JSON.stringify(st.term));
  process.exit(0);
}
if (args[0] === "keys") {
  if (args[2] === "ctrl+c" && args[3] === "ctrl+c") {
    st.term.status = null;
    st.term.foreground = { pid: 100, name: "zsh", argv: ["/bin/zsh", "-il"], cwd: "/srv/app" };
    fs.writeFileSync(statePath, JSON.stringify(st));
  }
  process.exit(0);
}
if (args[0] === "send") {
  st.launched = true;
  st.postLaunchGets = 0;
  const sendIdx = args[1] === "--force" ? 3 : 2;
  st.lastSent = args[sendIdx];
  st.term.status = { app: "antigravity", state: "idle" };
  st.term.foreground = { pid: 999, name: "agy", argv: ["agy", "--model", "pro", "--conversation", "conv-8888"], cwd: "/srv/app" };
  fs.writeFileSync(statePath, JSON.stringify(st));
  process.exit(0);
}
if (args[0] === "read") { process.stdout.write("Resume with -c (or command below):\\nagy --conversation=conv-8888\\n% "); process.exit(0); }
if (args[0] === "keep") { st.keepCalled = true; fs.writeFileSync(statePath, JSON.stringify(st)); process.exit(0); }
process.exit(0);
`, { mode: 0o755 });

  const fastTimings = { escWait: 5, busyCtrlC1: 5, busyCtrlC2: 5, ctrlD1: 10, ctrlC1: 5, ctrlC2: 5, settleWait: 5, verifyAttempts: 4, verifyPollMs: 10, settleVerifyMs: 15 };

  try {
    // Subcase A: Successful restart preserves `keep=false` (never calls `hc keep`), strips HC_TERMINAL_ID, preserves --model!
    fs.writeFileSync(statePath, JSON.stringify({
      scenario: "ok",
      keepCalled: false,
      term: {
        address: "t42",
        state: "live",
        keep: false,
        pid: 100,
        argv: ["/bin/zsh", "-il"],
        cwd: "/srv/app",
        status: { app: "antigravity", state: "idle" },
        foreground: { pid: 200, name: "agy", argv: ["agy", "--model", "pro", "--conversation", "conv-8888"], cwd: "/srv/app" },
      },
    }));
    const okRes = await runShellWrappedRestart({
      lockPath,
      mockBinDir,
      env: { ...process.env, HC_TERMINAL_ID: "leak-id", HC_SCOPE: "leak" },
      payload: {
        address: "t42",
        token: "tok-a",
        mode: "resume",
        agent: "antigravity",
        sessionId: "conv-8888",
        expectedFgPid: 200,
        expectedFgName: "agy",
        abortIfEscalatedFromIdle: true,
        timings: fastTimings,
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.verified, true);
    assert.equal(okRes.newFgPid, 999);
    const stAfterOk = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(stAfterOk.keepCalled, false, "Single-session restart MUST NOT mutate keep=false via hc keep!");
    assert.match(stAfterOk.lastSent, /clear; agy --model pro --conversation conv-8888/);
    // Lock MUST be cleanly released
    assert.deepEqual(readLockFile(lockPath).locks, {});
    // Verify HC_* env vars were stripped on every call
    const logs = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(logs.every((l) => l.envHasCaller === false));

    // Subcase B: TOCTOU race (Idle -> Working with SAME PID 200) -> MUST abort BEFORE sending any key!
    fs.writeFileSync(logPath, "");
    fs.writeFileSync(statePath, JSON.stringify({
      scenario: "toctou-busy",
      getCalls: 0,
      term: {
        address: "t42",
        state: "live",
        keep: false,
        pid: 100,
        argv: ["/bin/zsh", "-il"],
        cwd: "/srv/app",
        status: { app: "antigravity", state: "idle" },
        foreground: { pid: 200, name: "agy", argv: ["agy", "--conversation", "conv-8888"], cwd: "/srv/app" },
      },
    }));
    const toctouRes = await runShellWrappedRestart({
      lockPath,
      mockBinDir,
      payload: {
        address: "t42",
        token: "tok-b",
        mode: "resume",
        agent: "antigravity",
        sessionId: "conv-8888",
        expectedFgPid: 200,
        expectedFgName: "agy",
        abortIfEscalatedFromIdle: true,
        timings: fastTimings,
      },
    });
    assert.equal(toctouRes.ok, false);
    assert.equal(toctouRes.code, "became-busy");
    assert.equal(toctouRes.abortedBeforeExit, true);
    const toctouLogs = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(toctouLogs.some((l) => l.args[0] === "keys"), false, "TOCTOU abort MUST send ZERO exit keys!");

    // Subcase C: Crash-after-launch -> detected by settle check, returns retrySpec, then explicit retry-launch succeeds!
    fs.writeFileSync(statePath, JSON.stringify({
      scenario: "crash-after-launch",
      term: {
        address: "t42",
        state: "live",
        keep: false,
        pid: 100,
        argv: ["/bin/zsh", "-il"],
        cwd: "/srv/app",
        status: { app: "antigravity", state: "idle" },
        foreground: { pid: 200, name: "agy", argv: ["agy", "--model", "pro", "--conversation", "conv-8888"], cwd: "/srv/app" },
      },
    }));
    const crashRes = await runShellWrappedRestart({
      lockPath,
      mockBinDir,
      payload: {
        address: "t42",
        token: "tok-c",
        mode: "resume",
        agent: "antigravity",
        sessionId: "conv-8888",
        expectedFgPid: 200,
        expectedFgName: "agy",
        abortIfEscalatedFromIdle: true,
        timings: fastTimings,
      },
    });
    assert.equal(crashRes.ok, false);
    assert.equal(crashRes.code, "crashed-after-launch");
    assert.equal(crashRes.retryAvailable, true);
    assert.ok(crashRes.retrySpec?.launchCmd);

    // Fix scenario and run explicit retry-launch
    const stRetry = JSON.parse(fs.readFileSync(statePath, "utf8"));
    stRetry.scenario = "ok";
    fs.writeFileSync(statePath, JSON.stringify(stRetry));
    const retryRes = await runRetryLaunchAction({
      lockPath,
      mockBinDir,
      payload: { ...crashRes.retrySpec, token: "tok-retry", timings: fastTimings },
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.verified, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SR5: UI confirmation fingerprint invalidation, lock contention, and explicit right-click Fresh menu", () => {
  const pre1 = { address: "t1", fgPid: 200, fgName: "codex", mode: "resume", sessionId: "s1", confirmReason: "运行中" };
  const arm = createArmedConfirm(pre1, 1000, 3000);
  assert.equal(matchesArmedConfirm(arm, pre1, 2000), true);
  // Process PID changed between click 1 and click 2 -> MUST invalidate confirm!
  assert.equal(matchesArmedConfirm(arm, { ...pre1, fgPid: 201 }, 2000), false);
  // Expired after 3s -> invalidated!
  assert.equal(matchesArmedConfirm(arm, pre1, 4500), false);

  assert.equal(resolveRestartButtonPresentation({ isRestarting: true }).state, "restarting");
  assert.equal(resolveRestartButtonPresentation({ armed: arm, now: 2000 }).state, "armed");
  assert.equal(resolveRestartButtonPresentation({ retrySpec: { launchCmd: "x" } }).state, "retry");

  const menuAgent = buildRestartMenuItems({ isShell: false, hasRetry: true });
  assert.deepEqual(menuAgent.map((i) => i.id), ["retry", "resume", "fresh", "shell-reset"]);
  assert.equal(menuAgent.find((i) => i.id === "fresh").disabled, false);
  assert.equal(menuAgent.find((i) => i.id === "shell-reset").disabled, true);

  // Atomic lock contention test
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sr5-"));
  const lockPath = path.join(tmpDir, "restarting.json");
  try {
    assert.equal(acquireRestartLock(lockPath, { address: "t1", token: "a", now: 1000 }).ok, true);
    assert.equal(acquireRestartLock(lockPath, { address: "t1", token: "b", now: 1500 }).code, "already-locked");
    releaseRestartLock(lockPath, { address: "t1", token: "a", now: 2000 });
    assert.equal(acquireRestartLock(lockPath, { address: "t1", token: "b", now: 2100 }).ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SR6: Windows PowerShell wrapper detection, .exe foreground matching, and PowerShell ctrl+d skip", async () => {
  const psTermAtShell = {
    address: "t14",
    state: "live",
    pid: 37444,
    argv: [
      "powershell.exe",
      "-NoExit",
      "-Command",
      "$global:__hc_prompt = $function:prompt; function global:prompt { $p }",
    ],
    cwd: "C:\\Users\\demo",
    status: null,
    foreground: {
      pid: 37444,
      name: "powershell.exe",
      argv: ["powershell.exe", "-NoExit", "-Command", "$global:__hc_prompt = $function:prompt"],
    },
  };
  assert.equal(isShellWrappedTerminal(psTermAtShell), true);
  assert.equal(isLiveBackAtShell(psTermAtShell), true);
  assert.equal(isConfirmedShell(psTermAtShell), true);

  // Foreground node.exe running mock codex inside PowerShell MUST match expectedFgName="node"
  // AND MUST exit via ctrl+c (NEVER sending ctrl+d to PowerShell/PSReadLine!)
  let atShell = false;
  const sentKeys = [];
  const psRunningNode = {
    ...psTermAtShell,
    foreground: {
      pid: 25856,
      name: "node.exe",
      argv: ["C:\\Program Files\\nodejs\\node.exe", "C:\\tmp\\codex.js", "resume", "019d8888-8888-8888-8888-888888888888"],
    },
  };
  const termRes = await terminateAgentTerminal(
    { address: "t14", fgPid: 25856, fgName: "node", preResume: { sessionId: "019d8888-8888-8888-8888-888888888888" } },
    {
      hcExec: async (args) => {
        if (args[0] === "keys") {
          sentKeys.push(args[2]);
          if (args[2] === "ctrl+c") atShell = true;
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      hcGet: async () => (atShell ? psTermAtShell : psRunningNode),
      hcRead: async () => "",
      timings: { escWait: 5, busyCtrlC1: 5, busyCtrlC2: 5, ctrlD1: 5, ctrlC1: 5, ctrlC2: 5, settleWait: 5 },
      allowSignals: false,
      ensureKeep: false,
      abortIfEscalatedFromIdle: true,
      expectedSessionId: "019d8888-8888-8888-8888-888888888888",
      allowExplicitProcess: true,
    },
  );
  assert.equal(termRes.exited, true);
  assert.equal(termRes.shellAlive, true);
  assert.deepEqual(sentKeys, ["ctrl+c"], "Windows PowerShell MUST use ctrl+c and NEVER send ctrl+d!");
});

test("SR7: Stale agent status (done/working/blocked) on zsh -il, zsh -l, bash, fish, and PowerShell confirms shell exit and completes restart", async () => {
  // 1. Real Herdr AGY nested `/bin/zsh -il` retaining `status: done` (exact regression from live `t11f`)
  for (const state of ["done", "idle", "working", "blocked"]) {
    assert.equal(isConfirmedShell({
      address: "t11f",
      state: "live",
      pid: 52303,
      argv: ["/bin/zsh", "-lic", "\"$@\"; exec \"$0\" -li", "/bin/zsh", "/bin/zsh", "-ilc", "agy; exec /bin/zsh -il"],
      status: { app: "antigravity", state },
      foreground: { pid: 52307, name: "zsh", argv: ["/bin/zsh", "-il"] },
    }), true, `nested /bin/zsh -il with stale status=${state} MUST confirm shell`);

    // 2. Plain login `/bin/zsh -l` (no `-i` flag) and Linux `/bin/bash -l` / `fish`
    assert.equal(isConfirmedShell({
      address: "t4q",
      state: "live",
      pid: 19873,
      argv: ["/bin/zsh", "-l"],
      status: { app: "antigravity", state },
      foreground: { pid: 19873, name: "zsh", argv: ["/bin/zsh", "-l"] },
    }), true, `login /bin/zsh -l with stale status=${state} MUST confirm shell`);

    assert.equal(isConfirmedShell({
      address: "1012-cs/t2",
      state: "live",
      pid: 2200,
      argv: ["/bin/bash", "--login"],
      status: { app: "codex", state },
      foreground: { pid: 2200, name: "bash", argv: ["/bin/bash", "--login"] },
    }), true, `Linux /bin/bash --login with stale status=${state} MUST confirm shell`);

    assert.equal(isConfirmedShell({
      address: "t14",
      state: "live",
      pid: 37444,
      argv: ["powershell.exe", "-NoExit", "-Command", "$global:__hc_prompt = $function:prompt"],
      status: { app: "antigravity", state },
      foreground: { pid: 37444, name: "powershell.exe", argv: ["powershell.exe", "-NoExit", "-Command", "$global:__hc_prompt = $function:prompt"] },
    }), true, `Windows root PowerShell with stale status=${state} MUST confirm shell`);
  }

  // 3. Negative invariants: non-interactive command subshells & wrapper startup MUST return false
  assert.equal(isConfirmedShell({
    address: "t11f",
    state: "live",
    pid: 52303,
    argv: ["/bin/zsh", "-lic", "\"$@\"; exec \"$0\" -li"],
    status: { app: "antigravity", state: "working" },
    foreground: { pid: 52303, name: "zsh", argv: ["/bin/zsh", "-lic", "\"$@\"; exec \"$0\" -li"] },
  }), false, "POSIX -lic wrapper MUST NOT be mistaken for idle shell prompt");
  assert.equal(isConfirmedShell({
    address: "t11f",
    state: "live",
    pid: 52303,
    argv: ["/bin/zsh", "-l"],
    status: { app: "antigravity", state: "working" },
    foreground: { pid: 99001, name: "sh", argv: ["/bin/sh", "-c", "npm test"] },
  }), false, "tool subshell sh -c MUST return false");
  assert.equal(isConfirmedShell({
    address: "t14",
    state: "live",
    pid: 37444,
    argv: ["powershell.exe", "-NoExit", "-Command", "$global:__hc_prompt = $function:prompt"],
    status: { app: "codex", state: "working" },
    foreground: { pid: 99002, name: "powershell.exe", argv: ["powershell.exe", "-Command", "Get-ChildItem"] },
  }), false, "child non-root powershell -Command MUST return false");

  // 4. End-to-end `runShellWrappedRestart` on `agy --conversation=<uuid>` in `status: done` (POSIX shebang mock hc):
  //    MUST exit cleanly AND send `clear && agy --conversation <uuid>` AND verify new PID!
  if (process.platform === "win32") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sr7-"));
  const mockBinDir = path.join(tmpDir, "bin");
  const stateFile = path.join(tmpDir, "state.json");
  const lockFile = path.join(tmpDir, "restarting.json");
  fs.mkdirSync(mockBinDir, { recursive: true });
  const convId = "a2f44f31-67e4-4fab-9cdd-a950da8c8b69";
  fs.writeFileSync(stateFile, JSON.stringify({
    sentCmds: [],
    term: {
      address: "t11f",
      state: "live",
      pid: 52303,
      argv: ["/bin/zsh", "-lic", "\"$@\"; exec \"$0\" -li", "/bin/zsh", "/bin/zsh", "-ilc", "agy; exec /bin/zsh -il"],
      cwd: "/tmp/demo-project",
      keep: true,
      status: { app: "antigravity", state: "done" },
      foreground: { pid: 75460, name: "agy", argv: ["agy", `--conversation=${convId}`], cwd: "/tmp/demo-project" },
    },
  }));
  const mockHc = path.join(mockBinDir, "hc");
  fs.writeFileSync(mockHc, `#!/usr/bin/env node
const fs = require("fs");
const sf = ${JSON.stringify(stateFile)};
const st = JSON.parse(fs.readFileSync(sf, "utf8"));
const args = process.argv.slice(2);
if (args[0] === "get") {
  process.stdout.write(JSON.stringify(st.term));
} else if (args[0] === "keys") {
  // AGY exits cleanly to nested /bin/zsh -il while Herdr RETAINS status.state === "done"!
  st.term.foreground = { pid: 52307, name: "zsh", argv: ["/bin/zsh", "-il"], cwd: "/tmp/demo-project" };
  fs.writeFileSync(sf, JSON.stringify(st));
} else if (args[0] === "send") {
  const hasForce = args[1] === "--force";
  const cmd = args.slice(hasForce ? 3 : 2).join(" ");
  st.sentCmds.push({ hasForce, cmd });
  const m = /agy\\s+--conversation\\s+([A-Za-z0-9-]+)/.exec(cmd);
  if (m) {
    st.term.foreground = { pid: 88888, name: "agy", argv: ["agy", "--conversation", m[1]], cwd: "/tmp/demo-project" };
    st.term.status = { app: "antigravity", state: "idle" };
  }
  fs.writeFileSync(sf, JSON.stringify(st));
} else if (args[0] === "read") {
  process.stdout.write("Resume with -c (or command below):\\nagy --conversation=${convId}\\n% ");
}
`, { mode: 0o755 });

  try {
    const res = await runShellWrappedRestart({
      lockPath: lockFile,
      mockBinDir,
      allowSignals: false,
      payload: {
        address: "t11f",
        mode: "resume",
        agent: "antigravity",
        sessionId: convId,
        expectedFgPid: 75460,
        expectedFgName: "agy",
        cwd: "/tmp/demo-project",
        abortIfEscalatedFromIdle: true,
        timings: { ctrlD1: 10, ctrlC1: 10, ctrlC2: 10, settleWait: 10, verifyPollMs: 10, settleVerifyMs: 15, verifyAttempts: 10 },
      },
    });
    assert.equal(res.ok, true, `expected ok=true, got: ${JSON.stringify(res)}`);
    assert.equal(res.verified, true);
    assert.equal(res.newFgPid, 88888);
    const finalState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(finalState.sentCmds.length, 1);
    assert.equal(finalState.sentCmds[0].hasForce, true, "hc send MUST pass --force after confirming shell so stale blocked status never blocks relaunch");
    assert.equal(finalState.sentCmds[0].cmd, `clear; agy --conversation ${convId}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SR8: detectUnsentDraftHeuristic stops at empty active input prompt and ignores scrollback > /compact", () => {
  const agyScreenWithScrollback = [
    "────────────────────────────────────────────────────────────",
    "> /compact",
    "",
    "─────────── Conversation compacted ───────────",
    "  233 steps summarized · context 270.5k → ~49.5k",
    "────────────────────────────────────────────────────────────",
    "> ",
    "────────────────────────────────────────────────────────────",
    "  READY | Gemini 4 Neon | ctx 51.9% | main",
  ].join("\n");
  assert.equal(detectUnsentDraftHeuristic("antigravity", agyScreenWithScrollback).hasDraft, false);

  const agyScreenWithCursorOnly = [
    "> previous prompt sent earlier",
    "Assistant finished reply.",
    "──────────────────────────",
    "> █",
    "──────────────────────────",
    "  READY | Gemini 4 Neon",
  ].join("\n");
  assert.equal(detectUnsentDraftHeuristic("antigravity", agyScreenWithCursorOnly).hasDraft, false);

  const agyScreenWithAutoModePlaceholder = [
    "> /compact",
    "Assistant finished reply.",
    "──────────────────────────",
    "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
    "──────────────────────────",
    "  READY | Gemini 4 Neon",
  ].join("\n");
  assert.equal(detectUnsentDraftHeuristic("antigravity", agyScreenWithAutoModePlaceholder).hasDraft, false);

  const agyScreenWithRealDraft = [
    "> /compact",
    "Assistant finished reply.",
    "──────────────────────────",
    "> please check why restart dropped to zsh",
    "──────────────────────────",
    "  READY | Gemini 4 Neon",
  ].join("\n");
  assert.equal(detectUnsentDraftHeuristic("antigravity", agyScreenWithRealDraft).hasDraft, true);
});

test("SR9: Pi disk session resolver matches created_ms accurately, avoids multi-file guesswork, and pane-names shows visible armed pill", () => {
  assert.equal(encodePiSessionDirName("/tmp/demo_project/repo"), "--tmp-demo_project-repo--");
  assert.equal(encodePiSessionDirName("C:\\Work\\demo_repo"), "--C--Work-demo_repo--");

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sr9-"));
  try {
    const cwd = "/tmp/demo_pi_repo";
    const sdir = path.join(tmpHome, ".pi", "agent", "sessions", encodePiSessionDirName(cwd));
    fs.mkdirSync(sdir, { recursive: true });
    const tOld = Date.parse("2026-10-01T08:00:00.000Z");
    const tLaunch = Date.parse("2026-12-16T08:16:18.960Z");
    const tPiFile = Date.parse("2026-12-16T08:16:19.359Z");
    fs.writeFileSync(
      path.join(sdir, "2026-10-01T08-00-00-000Z_old-uuid-1111.jsonl"),
      JSON.stringify({ type: "session", version: 3, id: "old-uuid-1111", timestamp: new Date(tOld).toISOString(), cwd }) + "\n",
    );
    fs.writeFileSync(
      path.join(sdir, "2026-12-16T08-16-19-359Z_live-uuid-2222.jsonl"),
      JSON.stringify({ type: "session", version: 3, id: "live-uuid-2222", timestamp: new Date(tPiFile).toISOString(), cwd }) + "\n",
    );

    // Exact +-120s created_ms match picks live-uuid-2222
    assert.equal(
      resolvePiSessionIdFromDisk({ cwd, createdMs: tLaunch, homeDir: tmpHome }),
      "live-uuid-2222",
    );
    // Without createdMs and with multiple files, refuses to guess ambiguously
    assert.equal(
      resolvePiSessionIdFromDisk({ cwd, createdMs: 0, homeDir: tmpHome }),
      "",
    );
    // Unambiguous single file works even without createdMs
    fs.unlinkSync(path.join(sdir, "2026-10-01T08-00-00-000Z_old-uuid-1111.jsonl"));
    assert.equal(
      resolvePiSessionIdFromDisk({ cwd, createdMs: 0, homeDir: tmpHome }),
      "live-uuid-2222",
    );

    // Verify pane-names visibly expands armed & retry states into pill labels
    const paneMain = fs.readFileSync(path.resolve("overlay/mods/pane-names/main.js"), "utf8");
    assert.match(paneMain, /再点确认/);
    assert.match(paneMain, /重试恢复/);

    // Verify `pi` process.title-wiped argv (`["pi","","",""]`) passes readback when new PID & agent match,
    // while an explicit mismatched `--session` flag is still strictly rejected!
    assert.equal(verifyRestartedSession({
      address: "t126",
      state: "live",
      argv: ["/bin/zsh", "-lic", "\"$@\"; exec \"$0\" -li", "/bin/zsh", "pi"],
      foreground: { pid: 76086, name: "node", argv: ["pi", "", "", ""] },
      status: { app: "pi", state: "idle" },
    }, { address: "t126", machine: "", agent: "pi", mode: "resume", sessionId: "live-uuid-2222", oldFgPid: 75813 }).ok, true);
    assert.equal(verifyRestartedSession({
      address: "t126",
      state: "live",
      argv: ["/bin/zsh", "-lic", "\"$@\"; exec \"$0\" -li", "/bin/zsh", "pi"],
      foreground: { pid: 76086, name: "node", argv: ["pi", "--session", "wrong-id"] },
      status: { app: "pi", state: "idle" },
    }, { address: "t126", machine: "", agent: "pi", mode: "resume", sessionId: "live-uuid-2222", oldFgPid: 75813 }).code, "session-id-mismatch");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("SR10: a brand-new empty agent (even with shell turn > 0) restarts in one click & sidebar suppresses jump during restart", () => {
  const brandNewClaudeScreen = [
    "Claude Code v2.1.348",
    "● full  $0.00  0s",
    "──────────────────────────────────────────────",
    "❯\u00A0Try \"how does lint-invariants.mjs work?\"",
    "──────────────────────────────────────────────",
    "  [Model] │ repo git:(main*) │ Cost $0.0000",
    "  Context ░░░░░░░░░░ 0% (0/1.0M)",
    "  1 CLAUDE.md | 2 MCPs | 17 hooks",
  ].join("\n");
  assert.equal(detectBrandNewEmptyAgent("claude", brandNewClaudeScreen, { turn: 6 }), true);

  const pre = classifyRestartPreflight({
    termInfo: {
      address: "t11s",
      state: "live",
      turn: 6,
      argv: ["/bin/zsh", "-l"],
      status: { app: "claude-code", state: "idle" },
      foreground: { pid: 76170, name: "2.1.348", argv: ["claude"] },
    },
    requestedMode: "resume",
    screenText: brandNewClaudeScreen,
  });
  assert.equal(pre.allowed, true);
  assert.equal(pre.needsConfirm, false);

  // Negative invariant: real conversation with a prior sent prompt MUST NOT be classified as empty!
  const activeClaudeScreen = [
    "❯ please refactor the parser",
    "Sure, I will inspect the parser now.",
    "──────────────────────────────────────────────",
    "❯\u00A0Try \"ask a follow-up\"",
    "──────────────────────────────────────────────",
    "  Context ░░░░░░░░░░ 0% (0/1.0M)",
  ].join("\n");
  assert.equal(detectBrandNewEmptyAgent("claude", activeClaudeScreen, { turn: 6 }), false);

  // Brand-new Codex & AGY
  assert.equal(detectBrandNewEmptyAgent("codex", "OpenAI Codex (v0.1)\n› Ask Codex anything\n100% context left", { turn: 3 }), true);
  assert.equal(detectBrandNewEmptyAgent("antigravity", "> Auto mode: edits auto-approved\nREADY | ctx 0.0% | main", { turn: 4 }), true);

  // Sidebar restart stability wiring in mark-agents-unread/main.js
  const agentsMain = fs.readFileSync(path.resolve("overlay/mods/mark-agents-unread/main.js"), "utf8");
  assert.match(agentsMain, /pane-names\.restarting/);
  assert.match(agentsMain, /_agentSnapshots/);
  assert.match(agentsMain, /_suppressScrollUntil/);
});

test("SR11: Codex never force-injects --no-daemon, normalizes vendor path, extracts wrapped status-bar UUID for 1-click Tier A, detects lock screen, and resolves Claude disk sessions", () => {
  // 1. Internal npm vendor binary path normalizes back to canonical `codex`, preserving user flags without forcing `--no-daemon`
  const vendorCodex = [
    "/opt/nvm/versions/node/v24.13.0/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex",
  ];
  assert.deepEqual(
    buildPreservedRestartArgv({ fgArgv: vendorCodex, agent: "codex", sessionId: "01a2814a-14ec-7292-b977-62f5673a0c45", mode: "resume" }),
    ["codex", "resume", "01a2814a-14ec-7292-b977-62f5673a0c45"],
  );
  // Preserves --no-daemon if originally passed, UNLESS stripNoDaemon is set (lock recovery)
  const noDaemonCodex = [...vendorCodex, "--no-daemon", "resume", "01a2814a-14ec-7292-b977-62f5673a0c45"];
  assert.deepEqual(
    buildPreservedRestartArgv({ fgArgv: noDaemonCodex, agent: "codex", sessionId: "01a2814a-14ec-7292-b977-62f5673a0c45", mode: "resume" }),
    ["codex", "--no-daemon", "resume", "01a2814a-14ec-7292-b977-62f5673a0c45"],
  );
  assert.deepEqual(
    buildPreservedRestartArgv({ fgArgv: noDaemonCodex, agent: "codex", sessionId: "01a2814a-14ec-7292-b977-62f5673a0c45", mode: "resume", stripNoDaemon: true }),
    ["codex", "resume", "01a2814a-14ec-7292-b977-62f5673a0c45"],
  );

  // 2. Soft-wrapped Codex status-bar UUID extraction upgrades fresh Codex (1+ turns) to Tier A 1-click resume!
  const wrappedCodexScreen = [
    "› reply with ok",
    "• ok",
    "",
    "› Ask Codex to do anything",
    "",
    "  GPT-6.3 · custom high · Context 1% used · 0.178.0 · 01a2814a-14ec-7292-",
    "  b977-62f5673a0c45 · Reply with ok",
    "  ← for agents · ? for shortcuts",
  ].join("\n");
  assert.equal(extractLiveSessionIdFromScreen("codex", wrappedCodexScreen), "01a2814a-14ec-7292-b977-62f5673a0c45");

  const preCodex = classifyRestartPreflight({
    termInfo: {
      address: "t12b",
      state: "live",
      turn: 1,
      argv: ["/bin/zsh", "-ilc", "codex; exec /bin/zsh -il"],
      status: { app: "codex", state: "done" },
      foreground: { pid: 91036, name: "codex", argv: vendorCodex },
    },
    requestedMode: "resume",
    screenText: wrappedCodexScreen,
  });
  assert.equal(preCodex.allowed, true);
  assert.equal(preCodex.tier, "A");
  assert.equal(preCodex.needsConfirm, false);
  assert.equal(preCodex.sessionId, "01a2814a-14ec-7292-b977-62f5673a0c45");
  assert.deepEqual(preCodex.targetArgv, ["codex", "resume", "01a2814a-14ec-7292-b977-62f5673a0c45"]);

  // 3. Codex exclusive-lock screen detection
  const lockedScreen = "  🔒  This conversation is open in another app   r to retry\n      Close it there and press R to continue here.";
  assert.equal(detectCodexSessionLockedScreen(lockedScreen), true);
  assert.equal(detectCodexSessionLockedScreen(wrappedCodexScreen), false);

  // 4. Claude disk session ID resolution
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-claude-sess-"));
  try {
    const cwd = "/tmp/demo_proj";
    const enc = cwd.replace(/[^a-zA-Z0-9-]/g, "-");
    const dir = path.join(tmp, enc);
    fs.mkdirSync(dir, { recursive: true });
    const sid = "11111111-2222-3333-4444-555555555555";
    fs.writeFileSync(path.join(dir, `${sid}.jsonl`), '{"type":"user"}\n', "utf8");
    const found = resolveClaudeSessionIdFromDisk({ cwd, createdMs: Date.now(), projectsDir: tmp });
    assert.equal(found, sid);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("SR12: SSH remote restart uses single-RPC double-ctrl+c, remote POSIX signal escalation, pre-send line flush, delayed zsh-init settle, and skips redundant preflight PID exec", { skip: process.platform === "win32" && "POSIX #!/bin/sh mock hc test" }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sr12-"));
  const lockPath = path.join(tmpDir, "restarting.json");
  const statePath = path.join(tmpDir, "mock-state.json");
  const logPath = path.join(tmpDir, "mock-log.jsonl");
  const mockBinDir = path.join(tmpDir, "bin");
  fs.mkdirSync(mockBinDir, { recursive: true });

  const mockHc = path.join(mockBinDir, "hc");
  fs.writeFileSync(mockHc, `#!/usr/bin/env node
const fs = require("fs");
const statePath = ${JSON.stringify(statePath)};
const logPath = ${JSON.stringify(logPath)};
const args = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
fs.appendFileSync(logPath, JSON.stringify({ args }) + "\\n");

if (args[0] === "get") {
  st.getCalls = (st.getCalls || 0) + 1;
  // Simulate 1 transient SSH jitter (null response) and delayed nested .zshrc init (6 polls before zsh settles)
  if (st.jitterOnce && st.getCalls === 2) {
    st.jitterOnce = false;
    fs.writeFileSync(statePath, JSON.stringify(st));
    process.exit(1);
  }
  if (st.exiting && st.settleDelay > 0) {
    st.settleDelay -= 1;
    st.term.foreground = st.settleDelay > 0
      ? { pid: 15092, name: "zsh", argv: ["/bin/zsh", "-ilc", "wrapper"], cwd: "/srv/demo" }
      : { pid: 15092, name: "zsh", argv: ["/bin/zsh", "-li"], cwd: "/srv/demo" };
    if (st.settleDelay === 0) {
      st.exiting = false;
      st.term.status = null;
    }
    fs.writeFileSync(statePath, JSON.stringify(st));
  }
  process.stdout.write(JSON.stringify(st.term));
  process.exit(0);
}
if (args[0] === "keys") {
  // Single-RPC double ctrl+c exits in "double-ctrlc" scenario; stubborn scenario ignores all keys!
  if (st.scenario === "double-ctrlc" && args[2] === "ctrl+c" && args[3] === "ctrl+c") {
    st.exiting = true;
    st.term.foreground = { pid: 15092, name: "zsh", argv: ["/bin/zsh", "-ilc", "wrapper"], cwd: "/srv/demo" };
    st.term.status = null;
    fs.writeFileSync(statePath, JSON.stringify(st));
  }
  process.exit(0);
}
if (args[0] === "exec") {
  // Remote signal escalation: hc exec --on ssh-box --timeout 6 sh -c "kill -INT 52569"
  const cmdStr = args[args.length - 1] || "";
  if (st.scenario === "remote-signal" && /kill -(?:INT|TERM|KILL) 52569/.test(cmdStr)) {
    st.term.foreground = { pid: 15092, name: "zsh", argv: ["/bin/zsh", "-li"], cwd: "/srv/demo" };
    st.term.status = null;
    fs.writeFileSync(statePath, JSON.stringify(st));
  }
  process.exit(0);
}
if (args[0] === "send") {
  const sendIdx = args[1] === "--force" ? 3 : 2;
  st.lastSent = args[sendIdx];
  st.term.status = { app: "claude-code", state: "idle" };
  st.term.foreground = { pid: 66001, name: "claude", argv: ["claude", "--resume", "1708d870-88a2-4de5-b1ca-2a625d9c240e"], cwd: "/srv/demo" };
  fs.writeFileSync(statePath, JSON.stringify(st));
  process.exit(0);
}
if (args[0] === "read") { process.stdout.write("Resume this session with:\\nclaude --resume 1708d870-88a2-4de5-b1ca-2a625d9c240e\\n% "); process.exit(0); }
process.exit(0);
`, { mode: 0o755 });

  const fastTimings = {
    escWait: 5, busyCtrlC1: 5, busyCtrlC2: 5, ctrlD1: 15, ctrlC1: 10, ctrlC2: 20,
    sigIntWait: 15, sigTermWait: 15, sigKillWait: 15, settleWait: 5, preSendClearMs: 5,
    verifyAttempts: 5, verifyPollMs: 10, settleVerifyMs: 10,
  };
  const baseTerm = {
    address: "ssh-box/t9",
    state: "live",
    keep: true,
    pid: 15092,
    argv: ["sh", "-c", 'exec "$shell" -lic \'"$@"; exec "$0" -li\'', "sh", "claude"],
    cwd: "/srv/demo",
    status: { app: "claude-code", state: "idle" },
    foreground: { pid: 52569, name: "claude", argv: ["claude", "--resume", "1708d870-88a2-4de5-b1ca-2a625d9c240e"], cwd: "/srv/demo" },
  };

  try {
    // 1) Preflight skips redundant `hc exec` PID lookup when `--resume <uuid>` is already in foreground.argv!
    fs.writeFileSync(statePath, JSON.stringify({ scenario: "preflight", term: baseTerm }));
    fs.writeFileSync(logPath, "");
    const pre = await runPreflightAction({
      lockPath,
      mockBinDir,
      payload: { address: "ssh-box/t9", machineConnected: true, requestedMode: "resume" },
    });
    assert.equal(pre.ok, true);
    assert.equal(pre.allowed, true);
    assert.equal(pre.tier, "A");
    assert.equal(pre.sessionId, "1708d870-88a2-4de5-b1ca-2a625d9c240e");
    const preLogs = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l).args);
    assert.equal(preLogs.some((a) => a[0] === "exec"), false, "Preflight MUST skip remote hc exec when argv already has --resume <uuid>!");

    // 2) Remote double-ctrl+c single-RPC + 1 transient SSH jitter + delayed 6-poll zsh init settle + pre-send ctrl+c flush + `clear; ` launch!
    fs.writeFileSync(statePath, JSON.stringify({ scenario: "double-ctrlc", jitterOnce: true, settleDelay: 6, term: structuredClone(baseTerm) }));
    fs.writeFileSync(logPath, "");
    const res1 = await runShellWrappedRestart({
      lockPath,
      mockBinDir,
      payload: {
        address: "ssh-box/t9",
        token: "tok-ssh-1",
        mode: "resume",
        machine: "ssh-box",
        agent: "claude",
        sessionId: "1708d870-88a2-4de5-b1ca-2a625d9c240e",
        expectedFgPid: 52569,
        expectedFgName: "claude",
        abortIfEscalatedFromIdle: true,
        timings: fastTimings,
      },
    });
    assert.equal(res1.ok, true, `Expected remote double-ctrl+c restart ok, got: ${JSON.stringify(res1)}`);
    assert.equal(res1.verified, true);
    assert.equal(res1.newFgPid, 66001);
    const logs1 = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l).args);
    assert.ok(logs1.some((a) => a[0] === "keys" && a[1] === "ssh-box/t9" && a[2] === "ctrl+c" && a[3] === "ctrl+c"), "Remote exit MUST send double ctrl+c in ONE RPC!");
    assert.equal(logs1.some((a) => a[0] === "keys" && a.includes("ctrl+d")), false, "ctrl+d can close the shell");
    // Pre-send line flush (`keys ssh-box/t9 ctrl+c`) MUST appear immediately before `send`!
    const sendIdx1 = logs1.findIndex((a) => a[0] === "send");
    assert.ok(sendIdx1 > 0 && logs1[sendIdx1 - 1][0] === "keys" && logs1[sendIdx1 - 1][2] === "ctrl+c", "MUST flush residual shell garbage with ctrl+c before hc send!");
    const st1 = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.match(st1.lastSent, /^clear; claude --resume 1708d870-88a2-4de5-b1ca-2a625d9c240e$/);

    // 3) Stubborn remote shell-wrapped agent -> remote POSIX `hc exec --on ssh-box ... kill -INT 52569` escalation (NEVER touches shell pid 15092!)
    fs.writeFileSync(statePath, JSON.stringify({ scenario: "remote-signal", term: structuredClone(baseTerm) }));
    fs.writeFileSync(logPath, "");
    const res2 = await runShellWrappedRestart({
      lockPath,
      mockBinDir,
      payload: {
        address: "ssh-box/t9",
        token: "tok-ssh-2",
        mode: "resume",
        machine: "ssh-box",
        agent: "claude",
        sessionId: "1708d870-88a2-4de5-b1ca-2a625d9c240e",
        expectedFgPid: 52569,
        expectedFgName: "claude",
        abortIfEscalatedFromIdle: true,
        timings: fastTimings,
      },
    });
    assert.equal(res2.ok, true, `Expected remote signal escalation restart ok, got: ${JSON.stringify(res2)}`);
    assert.equal(res2.verified, true);
    assert.equal(res2.exitMethod, "remote-SIGINT");
    const logs2 = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l).args);
    const sigExec = logs2.find((a) => a[0] === "exec" && a[2] === "ssh-box" && /kill -INT 52569/.test(a[a.length - 1] || ""));
    assert.ok(sigExec, "Stubborn remote agent MUST escalate via `hc exec --on <machine> ... kill -INT <fgPid>`!");
    assert.equal(logs2.some((a) => a[0] === "exec" && /15092/.test(a[a.length - 1] || "")), false, "Remote kill MUST NEVER target parent shell PID!");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
