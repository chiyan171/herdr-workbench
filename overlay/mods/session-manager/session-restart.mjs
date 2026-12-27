#!/usr/bin/env node
// Cross-platform In-Place Session Restart worker for Herdr pane-names / session-manager.
//
// Actions:
// - "preflight":             fresh `hc get` + 3-tier recoverability & confirmation classification
// - "restart-shell-wrapped": 8-stage verified in-place restart on a shell-wrapped PTY (never closes tab/pane,
//                            preserves original `keep` flag via ensureKeep=false, aborts on TOCTOU state change,
//                            verifies old process exit + new process/agent/sessionId readback + settle check)
// - "end-direct":            ends the agent of a terminal that has no shell and says what to start in another one
// - "retry-launch":          safe 1-shot retry when terminal is already sitting at shell after a failed launch
// - "lock-acquire" / "lock-release": atomic cross-process restart lock management for Direct-Exec fallback
//
// Usage: node session-restart.mjs <lockFilePath> <action> <payloadFilePath>

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { boxText } from "./agent-draft.js";
import {
  isConfirmedShell,
  isLiveBackAtShell,
} from "./core.js";
import { buildSafeEnv, createFastHcRunner, sanitizeHcEnv } from "./hc-rpc.mjs";
import {
  readJsonSafe,
  terminateAgentTerminal,
  writeJsonAtomic,
} from "./session-suspend.mjs";
import { withFileLock } from "./state-file.mjs";
import {
  buildPreservedRestartArgv,
  buildShellResetCommand,
  buildShellRestartCommand,
  classifyRestartPreflight,
  detectCodexSessionLockedScreen,
  detectTargetShell,
  inferCanonicalAgent,
  normalizeBinName,
  parseSessionFromArgv,
  redactCommandForLog,
  sessionAfterExit,
  verifyRestartedSession,
} from "./restart-core.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));
const execFileAsync = promisify(execFile);
const TYPED_SCREEN_SCRIPT = fileURLToPath(new URL("./typed-screen.mjs", import.meta.url));

async function readTypedScreen({ addr, hcBin, mockBinDir, env }) {
  if (!fs.existsSync(TYPED_SCREEN_SCRIPT)) return null;
  try {
    const bin = resolveBin(hcBin, mockBinDir);
    const { stdout } = await execFileAsync(process.execPath, [TYPED_SCREEN_SCRIPT, bin, addr], {
      env,
      encoding: "utf8",
      timeout: addr.includes("/") ? 12000 : 5000,
      windowsHide: true,
    });
    return String(stdout ?? "");
  } catch {
    return null;
  }
}

function resolveBin(bin, mockBinDir = process.env.HERDR_RESTART_MOCK_BIN_DIR || "") {
  if (!mockBinDir) return bin;
  const candidate = path.join(mockBinDir, bin);
  if (!fs.existsSync(candidate)) {
    throw new Error(`HERDR_RESTART_MOCK_BIN_DIR refused unmocked binary: ${bin}`);
  }
  return candidate;
}

function makeHcRunner({ hcBin = "hc", env, mockBinDir = "", homeDir = os.homedir() }) {
  return createFastHcRunner({ hcBin, env, mockBinDir, homeDir, resolveBinFn: resolveBin });
}

export function readLockFile(lockPath, now = Date.now()) {
  const raw = readJsonSafe(lockPath, null);
  const locks = {};
  if (raw && typeof raw.locks === "object" && raw.locks) {
    for (const [addr, entry] of Object.entries(raw.locks)) {
      if (!addr || !entry || typeof entry !== "object" || !entry.token) continue;
      const exp = Number(entry.expiresAt);
      if (Number.isFinite(exp) && exp <= now) continue;
      locks[addr] = entry;
    }
  }
  return { v: 1, locks };
}

export function acquireRestartLock(lockPath, { address, token, mode = "resume", machine = "", agent = "", ttlMs = 120000, now = Date.now() }) {
  if (!lockPath || !address || !token) return { ok: false, code: "invalid-lock-args", reason: "锁参数无效" };
  try {
    return withFileLock(lockPath, () => {
      const store = readLockFile(lockPath, now);
      const existing = store.locks[address];
      if (existing && existing.token !== token) {
        return { ok: false, code: "already-locked", reason: "该终端已在重启流程中，请稍候" };
      }
      store.locks[address] = {
        address,
        token,
        mode,
        machine,
        agent,
        startedAt: now,
        expiresAt: now + Math.max(5000, Number(ttlMs) || 120000),
      };
      writeJsonAtomic(lockPath, store);
      return { ok: true, code: "acquired", lock: store.locks[address] };
    });
  } catch (e) {
    return { ok: false, code: "lock-write-failed", reason: `重启锁持久化失败: ${String(e?.message ?? e)}` };
  }
}

export function releaseRestartLock(lockPath, { address, token, now = Date.now() }) {
  if (!lockPath || !address) return { ok: true };
  try {
    return withFileLock(lockPath, () => {
      const store = readLockFile(lockPath, now);
      const existing = store.locks[address];
      if (existing && (!token || existing.token === token)) {
        delete store.locks[address];
        writeJsonAtomic(lockPath, store);
      }
      return { ok: true };
    });
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

async function waitForRestartReadback(hcGet, expected, { maxAttempts = 30, pollMs = null, settleVerifyMs = 450, maxWaitMs = 0, giveUp = () => false } = {}) {
  const isRem = String(expected?.address ?? "").includes("/");
  const budgetMs = Number(maxWaitMs) > 0 ? Number(maxWaitMs) : (isRem ? 24000 : 15000);
  const deadline = Date.now() + budgetMs;
  const adaptiveSchedule = isRem ? [80, 120, 180, 250] : [25, 40, 60, 80, 120, 180];
  let lastCheck = { ok: false, code: "timeout", reason: "等待新进程启动超时" };
  for (let i = 0; i < maxAttempts; i++) {
    if (giveUp() || (i > 0 && Date.now() >= deadline)) break;
    const stepMs = pollMs != null ? pollMs : adaptiveSchedule[Math.min(i, adaptiveSchedule.length - 1)];
    await sleep(stepMs);
    const cur = await hcGet(expected.address);
    const chk = verifyRestartedSession(cur, expected);
    if (chk.ok) {
      // Stability settle check: confirm CLI did not immediately crash back to shell (e.g. bad flag/auth error).
      if (settleVerifyMs > 0) {
        await sleep(settleVerifyMs);
        let settled = await hcGet(expected.address);
        if (!settled && isRem) {
          await sleep(250);
          settled = await hcGet(expected.address);
        }
        const chk2 = verifyRestartedSession(settled, expected);
        if (!chk2.ok) {
          return { ok: false, code: "crashed-after-launch", reason: `新会话启动后立即退出（${chk2.reason}）`, lastInfo: settled };
        }
        return { ok: true, verified: true, newFgPid: chk2.newFgPid, agent: chk2.agent, lastInfo: settled };
      }
      return { ok: true, verified: true, newFgPid: chk.newFgPid, agent: chk.agent, lastInfo: cur };
    }
    if (cur) lastCheck = chk;
  }
  return { ok: false, verified: false, code: lastCheck.code || "verify-timeout", reason: lastCheck.reason || "重启后未能确认目标会话恢复" };
}

/**
 * Types `command` and watches for the agent it starts. Not one after the other: `hc send` comes back about 5 s after the
 * agent is up. Returns `sent` only when typing failed.
 */
async function sendAndVerify({ hcExec, hcGet }, command, expected, opts, sendTimeoutMs) {
  let sent = null;
  const typed = hcExec(["send", "--force", expected.address, command], sendTimeoutMs).then((r) => { sent = r; });
  const failed = () => Boolean(sent && sent.code !== 0);
  const readback = await Promise.race([
    waitForRestartReadback(hcGet, expected, { ...opts, giveUp: failed }),
    typed.then(() => (failed() ? null : new Promise(() => {}))),
  ]);
  return readback ? { readback } : { sent };
}

// Claude Code keeps `<config dir>/sessions/<pid>.json` ({ pid, sessionId, ... }) for every running CLI:
// the exact session of that very process, updated by Claude itself. Read by the foreground PID, on this
// computer or (through `hc exec --on`) on the terminal's machine, it needs no guessing from file times.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function parseClaudePidSession(text, pid) {
  try {
    const d = JSON.parse(String(text ?? ""));
    if (!d || Number(d.pid) !== Number(pid)) return "";
    const sid = String(d.sessionId ?? "").trim();
    return UUID_RE.test(sid) ? sid : "";
  } catch {
    return "";
  }
}

export function claudeSessionsDir({ homeDir = os.homedir(), env = process.env } = {}) {
  return path.join(env?.CLAUDE_CONFIG_DIR || path.join(homeDir, ".claude"), "sessions");
}

export async function resolveClaudeSessionIdByPid({ pid, machine = "", homeDir = os.homedir(), env = process.env, hcExec = null } = {}) {
  const p = String(pid ?? "").trim();
  if (!/^\d+$/.test(p)) return "";
  if (!machine) {
    try { return parseClaudePidSession(fs.readFileSync(path.join(claudeSessionsDir({ homeDir, env }), `${p}.json`), "utf8"), p); } catch { return ""; }
  }
  if (typeof hcExec !== "function") return "";
  // No shell on the machine (Windows) or no file: no exact ID, and the restart asks before relying on the exit screen.
  const r = await hcExec(["exec", "--on", machine, "--timeout", "5", "sh", "-c", `cat "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions/${p}.json"`], 9000);
  return r.code === 0 ? parseClaudePidSession(r.stdout, p) : "";
}

export async function runPreflightAction({
  lockPath,
  payload = {},
  hcBin = "hc",
  homeDir = os.homedir(),
  env = null,
  mockBinDir = process.env.HERDR_RESTART_MOCK_BIN_DIR || "",
  runner = null,
} = {}) {
  const addr = String(payload.address ?? "").trim();
  if (!addr) return { ok: false, allowed: false, code: "missing-address", reason: "缺少终端地址" };
  const runEnv = sanitizeHcEnv(env || buildSafeEnv(homeDir));
  const { hcExec, hcGet, hcRead } = runner || makeHcRunner({ hcBin, env: runEnv, mockBinDir, homeDir });
  const locks = readLockFile(lockPath).locks;
  if (locks[addr]) {
    return { ok: true, allowed: false, code: "already-restarting", reason: "该会话正在重启中，请稍候" };
  }
  const info = await hcGet(addr);
  // Note: Herdr `hc get --json` returns `info.screen: "exact"` (screen accuracy enum, NOT text!).
  // Only treat `info.screen` as pre-supplied text when it contains newlines; otherwise read via `hc read`.
  const inlineScreen = typeof info?.screen === "string" && info.screen.includes("\n") ? info.screen : "";
  let exactSessionId = String(payload.exactSessionId || "").trim();
  const canonicalAgent = info?.state === "live" ? inferCanonicalAgent(info) : null;
  const shellWrapped = info?.state === "live" && detectTargetShell(info) !== "none";
  const liveArgv = shellWrapped
    ? (Array.isArray(info?.foreground?.argv) ? info.foreground.argv : [])
    : (Array.isArray(info?.argv) ? info.argv : []);
  const argvSessionId = parseSessionFromArgv(liveArgv)?.sessionId || "";
  const machine = addr.includes("/") ? addr.slice(0, addr.lastIndexOf("/")) : "";

  // Run `hc read` and remote Claude PID lookup in parallel (skip remote PID exec completely when argv already carries `--resume <id>`!)
  const needScreenRead = !inlineScreen && info?.state === "live";
  const needClaudePidLookup = !exactSessionId && !argvSessionId && info?.state === "live" && canonicalAgent === "claude";
  const [readScreen, claudePidSid] = await Promise.all([
    needScreenRead ? hcRead(addr, 60) : Promise.resolve(""),
    needClaudePidLookup
      ? resolveClaudeSessionIdByPid({ pid: info?.foreground?.pid || info?.pid, machine, homeDir, env: runEnv, hcExec })
      : Promise.resolve(""),
  ]);
  const screenText = inlineScreen || readScreen;
  exactSessionId ||= claudePidSid;
  let verdict = classifyRestartPreflight({
    termInfo: info,
    machineConnected: payload.machineConnected !== false,
    isRestarting: false,
    requestedMode: payload.requestedMode || "resume",
    exactSessionId,
    screenText,
  });
  if (verdict.allowed && verdict.hasDraft && info?.state === "live") {
    const typedScreen = await readTypedScreen({ addr, hcBin, mockBinDir, env: runEnv });
    if (typedScreen !== null && boxText(typedScreen) === "") {
      verdict = classifyRestartPreflight({
        termInfo: info,
        machineConnected: payload.machineConnected !== false,
        isRestarting: false,
        requestedMode: payload.requestedMode || "resume",
        exactSessionId,
        screenText: typedScreen,
      });
    }
  }
  if (verdict.allowed && verdict.agent && !verdict.needsConfirm && !screenText.trim()) {
    verdict.needsConfirm = true;
    verdict.confirmReason = "没能读到屏幕，无法确认有没有未发送草稿，3 秒内再点确认重启";
  }
  return {
    ok: true,
    ...verdict,
    cwd: info?.foreground?.cwd || info?.cwd || payload.cwd || "",
  };
}

export async function runShellWrappedRestart({
  lockPath,
  payload = {},
  hcBin = "hc",
  homeDir = os.homedir(),
  env = null,
  mockBinDir = process.env.HERDR_RESTART_MOCK_BIN_DIR || "",
  allowSignals = true,
  killFn = process.kill,
  runner = null,
  onBackgroundTask = null,
} = {}) {
  const addr = String(payload.address ?? "").trim();
  const token = String(payload.token || `rst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`);
  const requestedMode = payload.mode || "resume"; // "resume" | "fresh" | "shell-reset"
  const timings = payload.timings && typeof payload.timings === "object" ? payload.timings : {};
  const earlyReturn = payload.earlyReturn === true;
  const runEnv = sanitizeHcEnv(env || buildSafeEnv(homeDir));
  const { hcExec, hcGet, hcRead, hcKill } = runner || makeHcRunner({ hcBin, env: runEnv, mockBinDir, homeDir });

  // Stage 1: Acquire cross-process atomic lock BEFORE any destructive step (abort if disk write fails!).
  const lockRes = acquireRestartLock(lockPath, {
    address: addr,
    token,
    mode: requestedMode,
    machine: String(payload.machine || ""),
    agent: String(payload.agent || ""),
    ttlMs: payload.ttlMs || 120000,
  });
  if (!lockRes.ok) {
    return { ok: false, verified: false, code: lockRes.code, reason: lockRes.reason, shellAlive: false };
  }

  try {
    // Stage 2: Fresh `hc get` pre-exit verification. Claude's own record of this process goes with the process, so it is
    // read now, for an exit that prints nothing.
    const [info, recordedSessionId] = await Promise.all([
      hcGet(addr),
      requestedMode === "resume" && payload.agent === "claude"
        ? resolveClaudeSessionIdByPid({ pid: payload.expectedFgPid, machine: addr.includes("/") ? addr.slice(0, addr.lastIndexOf("/")) : "", homeDir, env: runEnv, hcExec })
        : "",
    ]);
    if (!info || info.state !== "live") {
      return { ok: false, verified: false, code: "not-live", reason: "目标终端未运行或已关闭", shellAlive: false };
    }
    const shellKind = detectTargetShell(info);
    if (shellKind === "none") {
      return { ok: false, verified: false, code: "not-shell-wrapped", reason: "该终端为 Direct-Exec 裸进程，需走兼容路径", shellAlive: false };
    }

    // Pure Shell Reset path
    if (requestedMode === "shell-reset") {
      if (!isConfirmedShell(info) && !isLiveBackAtShell(info)) {
        return { ok: false, verified: false, code: "shell-busy", reason: "终端前台正在运行程序，已中止重置 Shell", shellAlive: true };
      }
      const resetCmd = buildShellResetCommand(shellKind);
      // Behind a half-typed command, `clear` and Enter would run it.
      await hcExec(["keys", addr, shellKind === "cmd" ? "esc" : "ctrl+c"], addr.includes("/") ? 8000 : 3000);
      await sleep(addr.includes("/") ? 150 : 60);
      const sendRes = await hcExec(["send", "--force", addr, resetCmd], addr.includes("/") ? 12000 : 8000);
      if (sendRes.code !== 0) {
        return { ok: false, verified: false, code: "send-failed", reason: sendRes.stderr.trim() || "发送清屏命令失败", shellAlive: true };
      }
      return { ok: true, verified: true, mode: "shell-reset", shellAlive: true, code: "ok", reason: "" };
    }

    const expectedFgPid = payload.expectedFgPid || info.foreground?.pid || info.pid || null;
    const expectedFgName = normalizeBinName(payload.expectedFgName || info.foreground?.name || "");
    const fgArgv = Array.isArray(info.foreground?.argv) && info.foreground.argv.length
      ? info.foreground.argv
      : (Array.isArray(payload.fgArgv) ? payload.fgArgv : []);
    const targetDir = info.foreground?.cwd || payload.cwd || info.cwd || "";
    const shellCwd = info.cwd || "";

    // Verify confirmed process identity before touching keys (cross-platform: strips .exe/.cmd)
    const livePid = info.foreground?.pid || info.pid || null;
    const liveName = normalizeBinName(info.foreground?.name || "");
    if (expectedFgPid && livePid && livePid !== expectedFgPid) {
      return { ok: false, verified: false, code: "process-changed", reason: "检测到前台进程已变化，已安全取消重启", shellAlive: true };
    }
    if (expectedFgName && liveName && liveName !== expectedFgName) {
      return { ok: false, verified: false, code: "process-changed", reason: "检测到前台程序已变化，已安全取消重启", shellAlive: true };
    }

    const preExitScreen = (payload.agent === "codex" && info?.state === "live") ? await hcRead(addr, 16) : "";
    const codexWasLocked = payload.agent === "codex" && detectCodexSessionLockedScreen(preExitScreen);

    // Stage 3 & 4: Terminate ONLY foreground agent with `ensureKeep: false` + TOCTOU state-escalation guard!
    const reuseInitial = payload.reuseInitialInfo === true || payload.fastPath === true;
    const termRes = await terminateAgentTerminal(
      {
        address: addr,
        fgPid: expectedFgPid,
        fgName: expectedFgName,
      },
      {
        hcExec,
        hcGet,
        hcRead,
        hcKill,
        timings,
        allowSignals,
        killFn,
        ensureKeep: false, // NEVER mutate user's original `keep` flag!
        abortIfEscalatedFromIdle: Boolean(payload.abortIfEscalatedFromIdle),
        allowExplicitProcess: true, // Preflight + inferCanonicalAgent already verified exact Node/npm/native Agent process!
        initialInfo: reuseInitial ? info : null,
        initialInfoFreshMs: reuseInitial ? 10 : 0,
      },
    );

    if (termRes.status === "aborted-became-busy") {
      return { ok: false, verified: false, code: "became-busy", reason: "检测到会话在退出前进入忙碌/等待状态，已中止重启，请重新确认", shellAlive: true, abortedBeforeExit: true };
    }
    if (termRes.status === "aborted-process-changed" || termRes.status === "aborted-session-changed") {
      return { ok: false, verified: false, code: termRes.method || "state-changed", reason: "检测到前台进程或会话已变化，已安全中止重启", shellAlive: true, abortedBeforeExit: true };
    }
    if (!termRes.exited || !termRes.shellAlive) {
      return {
        ok: false,
        verified: false,
        code: termRes.exited ? "shell-exited" : "exit-failed",
        reason: termRes.exited ? "外层 Shell 已关闭，无法原位恢复" : `等待旧 Agent 退出失败（${termRes.method || "timeout"}）`,
        shellAlive: Boolean(termRes.shellAlive),
      };
    }

    // Stage 5: Go by what the agent said as it ended. The session it was started with (`--resume <id>`) is the wrong one
    // after /clear or /new, so that one is only offered.
    const argvFor = (mode, sessionId) => buildPreservedRestartArgv({
      fgArgv,
      agent: payload.agent || "",
      sessionId,
      mode,
      fallbackResumeArgv: Array.isArray(payload.targetArgv) ? payload.targetArgv : [],
      stripNoDaemon: codexWasLocked,
    });
    const commandFor = (argv, currentCwd) => buildShellRestartCommand(argv, { shellKind, targetDir, currentCwd, clearScreen: true });
    const next = requestedMode !== "resume" ? { mode: requestedMode, sessionId: "" } : sessionAfterExit({
      agent: payload.agent, fgArgv, screen: termRes.screen, asked: termRes.method.startsWith("ctrl+c"), recorded: recordedSessionId,
    });
    if (!next) {
      const startedWith = parseSessionFromArgv(fgArgv)?.sessionId || "";
      const launchCmd = startedWith ? commandFor(argvFor("resume", startedWith), termRes.lastInfo?.cwd || shellCwd) : "";
      return {
        ok: false,
        verified: false,
        code: "exit-id-missing",
        reason: startedWith
          ? `Agent 已退出，但没有给出恢复命令，所以没有新开会话。它启动时的会话是 ${startedWith}`
          : "Agent 已退出，但没有给出恢复命令，所以没有新开会话。原来的对话还在「会话」列表里",
        shellAlive: true,
        retryAvailable: Boolean(launchCmd),
        retrySpec: launchCmd ? { address: addr, machine: payload.machine || "", agent: payload.agent || "", mode: "resume", sessionId: startedWith, launchCmd, oldFgPid: expectedFgPid } : null,
      };
    }
    const { mode, sessionId: finalSessionId } = next;

    const launchArgv = argvFor(mode, finalSessionId);
    if (!launchArgv.length) {
      return {
        ok: false,
        verified: false,
        code: "empty-launch-argv",
        reason: "未能构造有效的原位启动命令，已停留在当前 Shell",
        shellAlive: true,
        retryAvailable: false,
      };
    }

    const isRemote = addr.includes("/");
    const sendTimeoutMs = isRemote ? 20000 : 6000;
    const keyTimeoutMs = isRemote ? 8000 : 3000;

    // Stage 6: Build target-shell-specific clear + cd + launch command, flush any residual mouse/Kitty
    // escape garbage sitting in the shell's line buffer (critical on high-RTT SSH!), and send ONCE.
    const postExitInfo = (termRes.lastInfo && termRes.lastInfo.state === "live" && isConfirmedShell(termRes.lastInfo))
      ? termRes.lastInfo
      : await hcGet(addr);
    const launchCmd = commandFor(launchArgv, postExitInfo?.cwd || shellCwd);
    if (!launchCmd) {
      return { ok: false, verified: false, code: "empty-command", reason: "恢复命令为空", shellAlive: true };
    }

    if (!postExitInfo || isConfirmedShell(postExitInfo) || isLiveBackAtShell(postExitInfo)) {
      await hcExec(["keys", addr, shellKind === "cmd" ? "esc" : "ctrl+c"], keyTimeoutMs);
      const clearDelay = timings.preSendClearMs ?? (isRemote ? 150 : 60);
      if (clearDelay > 0) await sleep(clearDelay);
    }

    const expectedReadback = {
      address: addr,
      machine: payload.machine || "",
      agent: payload.agent || "",
      mode,
      sessionId: finalSessionId,
      oldFgPid: expectedFgPid,
    };
    const retrySpec = { ...expectedReadback, launchCmd };
    const settleVerifyMs = timings.settleVerifyMs ?? 450;

    // Stage 7: Multi-dimensional readback verification + stability settle check
    const { sent, readback } = await sendAndVerify({ hcExec, hcGet }, launchCmd, expectedReadback, {
      maxAttempts: timings.verifyAttempts ?? Infinity,
      pollMs: timings.verifyPollMs ?? null,
      settleVerifyMs: earlyReturn ? 0 : settleVerifyMs,
      maxWaitMs: timings.verifyMaxWaitMs ?? (isRemote ? 24000 : 15000),
    }, sendTimeoutMs);
    if (sent) {
      return {
        ok: false,
        verified: false,
        code: "send-failed",
        reason: sent.stderr.trim() || "发送恢复命令失败",
        shellAlive: true,
        retryAvailable: true,
        retrySpec,
        safeCommandPreview: redactCommandForLog(launchCmd),
      };
    }

    if (!readback.ok) {
      const afterFail = await hcGet(addr);
      const stillAtShell = Boolean(afterFail?.state === "live" && (isConfirmedShell(afterFail) || isLiveBackAtShell(afterFail)));
      return {
        ok: false,
        verified: false,
        code: readback.code,
        reason: readback.reason,
        shellAlive: stillAtShell,
        retryAvailable: stillAtShell,
        retrySpec: stillAtShell ? retrySpec : null,
        safeCommandPreview: redactCommandForLog(launchCmd),
      };
    }

    const runCodexLockCheck = async (rb) => {
      if (rb.agent !== "codex" || mode !== "resume" || !finalSessionId) {
        return { ok: true, readback: rb };
      }
      await sleep(timings.codexLockCheckMs ?? 600);
      const postScreen = await hcRead(addr, 18);
      if (!detectCodexSessionLockedScreen(postScreen)) {
        return { ok: true, readback: rb };
      }
      // Exit the locked Codex screen cleanly (`q`, fallback `ctrl+c`)
      await hcExec(["keys", addr, "q"], 3000);
      let backAtShell = false;
      for (let i = 0; i < 12; i++) {
        await sleep(isRemote ? 150 : 80);
        const cur = await hcGet(addr);
        if (cur?.state === "live" && (isConfirmedShell(cur) || isLiveBackAtShell(cur))) { backAtShell = true; break; }
        if (i === 5) await hcExec(["keys", addr, "ctrl+c"], 3000);
      }
      if (backAtShell && launchArgv.includes("--no-daemon")) {
        const daemonArgv = buildPreservedRestartArgv({
          fgArgv,
          agent: "codex",
          sessionId: finalSessionId,
          mode: "resume",
          fallbackResumeArgv: Array.isArray(payload.targetArgv) ? payload.targetArgv : [],
          stripNoDaemon: true,
        });
        const daemonCmd = commandFor(daemonArgv, postExitInfo?.cwd || shellCwd);
        if (daemonCmd) {
          const { readback: retryRb } = await sendAndVerify({ hcExec, hcGet }, daemonCmd,
            {
              address: addr,
              machine: payload.machine || "",
              agent: "codex",
              mode: "resume",
              sessionId: finalSessionId,
              oldFgPid: rb.newFgPid || expectedFgPid,
            },
            {
              maxAttempts: timings.verifyAttempts ?? Infinity,
              pollMs: timings.verifyPollMs ?? null,
              settleVerifyMs,
              maxWaitMs: timings.verifyMaxWaitMs ?? (isRemote ? 24000 : 15000),
            },
            sendTimeoutMs,
          );
          if (retryRb?.ok) {
            await sleep(timings.codexLockCheckMs ?? 600);
            const postScreen2 = await hcRead(addr, 18);
            if (!detectCodexSessionLockedScreen(postScreen2)) {
              return { ok: true, readback: retryRb };
            }
          }
        }
      }
      return {
        ok: false,
        result: {
          ok: false,
          verified: false,
          code: "session-occupied",
          reason: "该 Codex 会话仍被其他窗口/客户端占用，请先关闭其他占用的窗口后再重试",
          shellAlive: true,
          retryAvailable: false,
        },
      };
    };

    // Early-return mode (used by warm session-daemon.mjs for live UI):
    // Return immediately once new foreground agent PID is confirmed live, while running
    // settle crash verification + Codex lock-screen auto-recovery asynchronously in the background.
    if (earlyReturn) {
      const bgTask = (async () => {
        try {
          if (settleVerifyMs > 0) {
            await sleep(settleVerifyMs);
            const settled = await hcGet(addr);
            const chk2 = verifyRestartedSession(settled, expectedReadback);
            if (!chk2.ok) return;
          }
          await runCodexLockCheck(readback);
        } catch {}
      })();
      if (typeof onBackgroundTask === "function") onBackgroundTask(bgTask);
      return {
        ok: true,
        verified: true,
        earlyReturned: true,
        mode,
        sessionId: finalSessionId,
        agent: readback.agent,
        newFgPid: readback.newFgPid,
        shellAlive: true,
        exitMethod: termRes.method || "",
        code: "ok",
        reason: "",
      };
    }

    // Stage 8: Post-launch session-lock verification (specifically guards Codex's "This conversation is open in another app").
    const lockCheck = await runCodexLockCheck(readback);
    if (!lockCheck.ok) return lockCheck.result;
    const finalReadback = lockCheck.readback;

    return {
      ok: true,
      verified: true,
      mode,
      sessionId: finalSessionId,
      agent: finalReadback.agent,
      newFgPid: finalReadback.newFgPid,
      shellAlive: true,
      exitMethod: termRes.method || "",
      code: "ok",
      reason: "",
    };
  } finally {
    releaseRestartLock(lockPath, { address: addr, token });
  }
}

/**
 * A terminal without a shell ends with its agent, so the agent can't come back in it. Ends the agent and returns what to
 * start in another terminal: { ok, mode, sessionId, launchArgv }.
 */
export async function runEndDirectAction({
  payload = {},
  hcBin = "hc",
  homeDir = os.homedir(),
  env = null,
  mockBinDir = process.env.HERDR_RESTART_MOCK_BIN_DIR || "",
  allowSignals = true,
  killFn = process.kill,
  runner = null,
} = {}) {
  const addr = String(payload.address ?? "").trim();
  const agent = payload.agent || "";
  const runEnv = sanitizeHcEnv(env || buildSafeEnv(homeDir));
  const { hcExec, hcGet, hcRead, hcKill } = runner || makeHcRunner({ hcBin, env: runEnv, mockBinDir, homeDir });
  const machine = addr.includes("/") ? addr.slice(0, addr.lastIndexOf("/")) : "";
  const [info, recorded] = await Promise.all([
    hcGet(addr),
    agent === "claude" ? resolveClaudeSessionIdByPid({ pid: payload.expectedFgPid, machine, homeDir, env: runEnv, hcExec }) : "",
  ]);
  if (info?.state !== "live") return { ok: false, code: "not-live", reason: "目标终端未运行或已关闭", ended: true };
  const ended = await terminateAgentTerminal(
    { address: addr, fgPid: payload.expectedFgPid },
    { hcExec, hcGet, hcRead, hcKill, timings: payload.timings || {}, allowSignals, killFn, ensureKeep: false, abortIfEscalatedFromIdle: Boolean(payload.abortIfEscalatedFromIdle), allowExplicitProcess: true, initialInfo: info },
  );
  if (!ended.exited) return { ok: false, code: ended.status, reason: "Agent 没有退出或刚开始忙碌，已保持原样", ended: false };
  const fgArgv = Array.isArray(payload.fgArgv) ? payload.fgArgv : [];
  const next = payload.mode === "fresh" ? { mode: "fresh", sessionId: "" }
    : sessionAfterExit({ agent, fgArgv, screen: ended.screen, asked: ended.method.startsWith("ctrl+c"), recorded });
  if (!next) return { ok: false, code: "exit-id-missing", reason: "Agent 已退出，但没有给出恢复命令，所以没有新开会话。原来的对话还在「会话」列表里", ended: true };
  return { ok: true, ...next, launchArgv: buildPreservedRestartArgv({ fgArgv, agent, ...next }) };
}

export async function runRetryLaunchAction({
  lockPath,
  payload = {},
  hcBin = "hc",
  homeDir = os.homedir(),
  env = null,
  mockBinDir = process.env.HERDR_RESTART_MOCK_BIN_DIR || "",
  runner = null,
} = {}) {
  const addr = String(payload.address ?? "").trim();
  const explicitCmd = String(payload.launchCmd ?? "").trim();
  const launchArgv = Array.isArray(payload.launchArgv) ? payload.launchArgv.map(String).filter(Boolean) : [];
  const token = String(payload.token || `retry-${Date.now().toString(36)}`);
  const timings = payload.timings && typeof payload.timings === "object" ? payload.timings : {};
  if (!addr || (!explicitCmd && !launchArgv.length)) return { ok: false, verified: false, code: "invalid-retry", reason: "缺少重试参数" };

  const runEnv = sanitizeHcEnv(env || buildSafeEnv(homeDir));
  const { hcExec, hcGet } = runner || makeHcRunner({ hcBin, env: runEnv, mockBinDir, homeDir });
  const lockRes = acquireRestartLock(lockPath, {
    address: addr,
    token,
    mode: payload.mode || "resume",
    machine: String(payload.machine || ""),
    agent: String(payload.agent || ""),
  });
  if (!lockRes.ok) return { ok: false, verified: false, code: lockRes.code, reason: lockRes.reason };

  try {
    const info = await hcGet(addr);
    if (!info || info.state !== "live") {
      return { ok: false, verified: false, code: "not-live", reason: "终端已关闭，无法重试" };
    }
    if (!isConfirmedShell(info) && !isLiveBackAtShell(info)) {
      return { ok: false, verified: false, code: "not-at-shell", reason: "终端当前已有前台程序运行，已中止重试恢复" };
    }
    const isRemote = addr.includes("/");
    const shellKind = detectTargetShell(info);
    const launchCmd = explicitCmd || buildShellRestartCommand(launchArgv, {
      shellKind: shellKind === "none" ? "posix" : shellKind,
      targetDir: payload.cwd || "",
      currentCwd: info.cwd || "",
      clearScreen: true,
    });
    if (!launchCmd) {
      return { ok: false, verified: false, code: "empty-command", reason: "未能构造目标 Shell 的启动命令" };
    }
    await hcExec(["keys", addr, shellKind === "cmd" ? "esc" : "ctrl+c"], isRemote ? 8000 : 3000);
    const clearDelay = timings.preSendClearMs ?? (isRemote ? 150 : 60);
    if (clearDelay > 0) await sleep(clearDelay);
    const { sent, readback } = await sendAndVerify({ hcExec, hcGet }, launchCmd, {
      address: addr,
      machine: payload.machine || "",
      agent: payload.agent || "",
      mode: payload.mode || "resume",
      sessionId: payload.sessionId || "",
      oldFgPid: payload.oldFgPid || null,
    }, {
      maxAttempts: timings.verifyAttempts ?? Infinity,
      pollMs: timings.verifyPollMs ?? null,
      settleVerifyMs: timings.settleVerifyMs ?? 450,
      maxWaitMs: timings.verifyMaxWaitMs ?? (isRemote ? 24000 : 15000),
    }, isRemote ? 20000 : 6000);
    if (sent) return { ok: false, verified: false, code: "send-failed", reason: sent.stderr.trim() || "重试发送命令失败" };
    return {
      ok: Boolean(readback.ok),
      verified: Boolean(readback.verified),
      code: readback.ok ? "ok" : readback.code,
      reason: readback.ok ? "" : readback.reason,
      newFgPid: readback.newFgPid || null,
      agent: readback.agent || payload.agent || "",
      sessionId: payload.sessionId || "",
      mode: payload.mode || "resume",
    };
  } finally {
    releaseRestartLock(lockPath, { address: addr, token });
  }
}

async function main() {
  const [, , lockPath, action, payloadFile] = process.argv;
  if (!lockPath || !action) {
    process.stdout.write(JSON.stringify({ ok: false, reason: "usage: session-restart.mjs <lockPath> <action> <payloadFile>" }));
    process.exit(1);
  }
  const payload = payloadFile ? readJsonSafe(payloadFile, {}) : {};
  let res;
  if (action === "preflight") {
    res = await runPreflightAction({ lockPath, payload });
  } else if (action === "restart-shell-wrapped") {
    res = await runShellWrappedRestart({ lockPath, payload });
  } else if (action === "end-direct") {
    res = await runEndDirectAction({ payload });
  } else if (action === "retry-launch") {
    res = await runRetryLaunchAction({ lockPath, payload });
  } else if (action === "lock-acquire") {
    res = acquireRestartLock(lockPath, payload);
  } else if (action === "lock-release") {
    res = releaseRestartLock(lockPath, payload);
  } else {
    res = { ok: false, code: "unknown-action", reason: `unknown action: ${action}` };
  }
  process.stdout.write(JSON.stringify(res));
}

const isMain = process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    process.stdout.write(JSON.stringify({ ok: false, code: "worker-crash", reason: String(e?.message ?? e) }));
    process.exit(1);
  });
}
