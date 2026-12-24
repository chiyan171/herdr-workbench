#!/usr/bin/env node
// Parallel Agent Suspend / Resume worker for Herdr session-manager.
// - action "suspend": force-interrupts & gracefully exits all target agents in bounded parallel
//   without closing shell-wrapped tabs, captures verified resume commands (argv -> liveMap -> screen -> strict fallback),
//   flags genuine empty agents (no session ID) for tab/pane closure, and atomically persists suspended.json per machine.
// - action "send-batch": verifies live shell state and sends resume commands in parallel with clean HC env.
// - action "save-state" / "clear-state": atomic per-machine updates to suspended.json.
// - action "settle": what a suspend that was cut short left in it.
//
// Usage: node session-suspend.mjs <suspendedPath> <action> <payloadFile>

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SHELL_NAMES } from "./agent-state.js";
import { createFastHcRunner } from "./hc-rpc.mjs";
import {
  isLiveBackAtShell,
  isConfirmedShell,
  matchesSuspendedSession,
  isShellWrappedTerminal,
  isSuspendableAgentTerminal,
  isTerminalBusy,
  liveSessionKey,
  matchStrictSessionFallback,
  normalizeMachine,
  normalizeResumeArgv,
  normalizeSuspendStore,
  parseResumeFromArgv,
  parseResumeFromScreen,
  shellJoin,
  SKIP_PERMISSIONS,
} from "./core.js";
import { readRecords, withFileLock, writeJsonAtomic } from "./state-file.mjs";
export { writeJsonAtomic };

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

export const HC_CALLER_ENV_KEYS = ["HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET"];

export function sanitizeHcEnv(envObj) {
  const out = { ...(envObj || {}) };
  for (const k of HC_CALLER_ENV_KEYS) delete out[k];
  return out;
}

export function buildSafeEnv(homeDir = os.homedir(), baseEnv = process.env) {
  const dirs = process.platform === "win32"
    ? [
      path.join(homeDir, "AppData", "Local", "Programs", "herdr-core"),
      path.join(homeDir, "AppData", "Local", "Programs", "nodejs"),
      path.join(homeDir, ".cargo", "bin"),
      path.join(homeDir, ".local", "bin"),
    ]
    : [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      `${homeDir}/.cargo/bin`,
      `${homeDir}/.local/bin`,
      "/usr/bin",
      "/bin",
    ];
  const extra = dirs.join(path.delimiter);
  const cur = baseEnv?.PATH || baseEnv?.Path || "";
  return sanitizeHcEnv({ ...baseEnv, PATH: cur ? `${cur}${path.delimiter}${extra}` : extra });
}

function resolveBin(bin, mockBinDir = process.env.HERDR_SUSPEND_MOCK_BIN_DIR || "") {
  if (!mockBinDir) return bin;
  const candidate = path.join(mockBinDir, bin);
  if (!fs.existsSync(candidate)) {
    throw new Error(`HERDR_SUSPEND_MOCK_BIN_DIR refused unmocked binary: ${bin}`);
  }
  return candidate;
}

export function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  const limit = Math.max(1, Math.min(items.length || 1, Math.floor(Number(concurrency) || 8)));
  let nextIdx = 0;
  async function runner() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runner()));
  return results;
}

export function makeHcRunner({ hcBin = "hc", env, mockBinDir = "", homeDir = os.homedir() }) {
  return createFastHcRunner({ hcBin, env, mockBinDir, homeDir, resolveBinFn: resolveBin });
}

function isDirectAgentAlive(info) {
  return Boolean(info && info.state === "live" && isSuspendableAgentTerminal(info));
}

function isShellAgentSafeToKey(info) {
  if (!info || info.state !== "live") return false;
  if (isLiveBackAtShell(info)) return false;
  if (!isShellWrappedTerminal(info)) return false;
  return isSuspendableAgentTerminal(info);
}

// Force-interrupt and gracefully return a live agent terminal to its shell (or exit direct-exec terminal).
// Re-verifies `hc get` before EVERY keystroke so `ctrl+d` is NEVER sent to bare zsh!
export async function terminateAgentTerminal(
  candidate,
  {
    hcExec,
    hcGet,
    hcRead,
    hcKill = null,
    timings = {},
    allowSignals = true,
    killFn = process.kill,
    ensureKeep = true,
    abortIfEscalatedFromIdle = false,
    expectedSessionId = "",
    allowExplicitProcess = false,
    initialInfo = null,
    initialInfoFreshMs = 0,
    fastClose = false,
    preferSignalExit = false,
  } = {},
) {
  const addr = String(candidate?.address || "").trim();
  if (!addr) return { status: "skipped", reason: "missing-address", screen: "", exited: false };

  const isRemote = addr.includes("/");
  const machine = isRemote ? addr.slice(0, addr.lastIndexOf("/")) : "";
  const canSignal = Boolean(allowSignals && !isRemote);
  const keyTimeoutMs = isRemote ? 8000 : 3000;
  const remoteExecTimeoutSec = 6;
  const remoteExecTimeoutMs = 9000;
  const explicitSettleWait = timings.settleWait != null;
  const pollSchedule = isRemote ? [60, 100, 150, 200] : [15, 25, 40, 60, 80];

  const t = {
    escWait: timings.escWait ?? 120,
    busyCtrlC1: timings.busyCtrlC1 ?? 250,
    busyCtrlC2: timings.busyCtrlC2 ?? 450,
    // Remote SSH agents (e.g. Claude Code over tailcat) often take 0.5-1.2s to flush JSONL on EOF;
    // waiting slightly longer before sending Ctrl+C prevents late Kitty Ctrl+C (`9;5u`) leaking into zsh.
    ctrlD1: timings.ctrlD1 ?? (isRemote ? 1200 : 450),
    ctrlC1: timings.ctrlC1 ?? 220,
    ctrlC2: timings.ctrlC2 ?? (isRemote ? 1500 : 1200),
    sigIntWait: timings.sigIntWait ?? (isRemote ? 800 : 450),
    sigTermWait: timings.sigTermWait ?? (isRemote ? 950 : 650),
    sigKillWait: timings.sigKillWait ?? (isRemote ? 600 : 300),
    fastSigIntWait: timings.fastSigIntWait ?? 80,
    fastSigTermWait: timings.fastSigTermWait ?? 450,
    fastTermWait: timings.fastTermWait ?? 600,
    fastKillWait: timings.fastKillWait ?? (isRemote ? 800 : 300),
    settleWait: timings.settleWait ?? (isRemote ? 100 : 30),
    // Both local and remote shells may source `.zshrc`/`.bashrc` after `exec $SHELL -li` (often 1-2.5s);
    // adaptive settle waits cover ~10s total while confirming already-settled shells in 30ms local / 100ms remote.
    settleMaxAttempts: timings.settleMaxAttempts ?? 40,
  };

  // Tolerate a single transient SSH jitter (`hcGet === null`) on remote machines.
  const hcGetRetry = async (targetAddr) => {
    const first = await hcGet(targetAddr);
    if (first || !isRemote) return first;
    await sleep(Math.min(250, t.settleWait || 100));
    return await hcGet(targetAddr);
  };

  let info = (initialInfo && typeof initialInfo === "object" && initialInfo.state)
    ? initialInfo
    : await hcGetRetry(addr);
  const initialVerifiedAt = (initialInfo && typeof initialInfo === "object" && initialInfo.state)
    ? (Date.now() - Math.max(0, Number(initialInfoFreshMs) || 0))
    : Date.now();
  const failed = { status: "failed-exit", method: "unconfirmed", exited: false };
  if (!info?.state) return failed;
  if (info.state !== "live") {
    return { status: "already-gone", reason: "terminal-not-live", screen: "", exited: true, shellAlive: false, lastInfo: info };
  }
  if (isLiveBackAtShell(info)) {
    await sleep(t.settleWait);
    info = await hcGetRetry(addr);
    if (isConfirmedShell(info)) {
      return { status: "already-shell", reason: "already-at-shell", screen: "", exited: true, shellAlive: true, lastInfo: info };
    }
    if (!fastClose || !info || info.state !== "live") return failed;
  }

  const normProc = (s) => String(s ?? "").trim().split(/[\\/]/).pop().replace(/^-/, "").replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
  const shellWrapped = isShellWrappedTerminal(info);
  const initialPid = candidate.fgPid || info.foreground?.pid || info.pid;
  const initialFgName = normProc(candidate.fgName || info.foreground?.name || "");
  const sameProcess = (cur) => {
    if (!cur || !initialPid) return false;
    if ((cur.foreground?.pid || cur.pid) !== initialPid) return false;
    const curFgName = normProc(cur.foreground?.name || "");
    if (initialFgName && curFgName && curFgName !== initialFgName) {
      return false;
    }
    return true;
  };
  if (!sameProcess(info)) return { status: "aborted-process-changed", method: "process-changed", exited: false };

  // Pre-exit TOCTOU guard: if caller did NOT confirm interrupting a busy/blocked turn,
  // abort immediately if the same PID escalated from Idle/Done into Working/Blocked or switched session ID!
  const checkToctou = (cur) => {
    if (!cur || cur.state !== "live") return null;
    if (!sameProcess(cur)) return { status: "aborted-process-changed", method: "process-changed", exited: false };
    if (abortIfEscalatedFromIdle && isTerminalBusy(cur)) {
      return { status: "aborted-became-busy", method: "became-busy", exited: false };
    }
    if (expectedSessionId) {
      const liveResume = parseResumeFromArgv(cur.foreground?.argv) || (!shellWrapped ? parseResumeFromArgv(cur.argv) : null);
      if (liveResume?.sessionId && liveResume.sessionId !== expectedSessionId) {
        return { status: "aborted-session-changed", method: "session-changed", exited: false };
      }
    }
    return null;
  };
  const initialToctou = checkToctou(info);
  if (initialToctou) return initialToctou;

  let preExitScreen = "";
  if (!shellWrapped && !candidate.preResume) {
    // Capture screen BEFORE terminating a direct-exec terminal (its buffer disappears on exit)
    preExitScreen = await hcRead(addr, 45);
  }

  const isDone = (cur) => {
    if (!cur?.state) return false;
    return cur.state !== "live" || (shellWrapped && isLiveBackAtShell(cur));
  };
  // When caller explicitly verified foreground identity (e.g. Node-wrapped npm CLI like `node .../codex.js`),
  // `allowExplicitProcess` lets `sameProcess(cur)` authorize exit keys even if `cur.status` hasn't reported OSC 7501 yet.
  const canSendKey = (cur) => sameProcess(cur) && (
    allowExplicitProcess
      ? Boolean(cur && cur.state === "live" && (!shellWrapped || !isLiveBackAtShell(cur)))
      : (shellWrapped ? isShellAgentSafeToKey(cur) : isDirectAgentAlive(cur))
  );

  let abortedResult = null;
  let sentFirstKey = false;
  let usedInitialFreshSkip = false;
  const pollUntilDone = async (waitMs) => {
    const deadline = Date.now() + Math.max(0, waitMs);
    let idx = 0;
    let checkedOnce = false;
    while (!checkedOnce || Date.now() < deadline) {
      const remaining = deadline - Date.now();
      const baseStep = pollSchedule[Math.min(idx, pollSchedule.length - 1)];
      const step = checkedOnce
        ? Math.min(baseStep, Math.max(5, remaining))
        : Math.min(baseStep, Math.max(0, waitMs));
      if (step > 0) await sleep(step);
      idx++;
      checkedOnce = true;
      info = await hcGetRetry(addr);
      if (isDone(info)) return true;
      if (Date.now() >= deadline) break;
    }
    return isDone(info);
  };

  const sendKeyAndCheck = async (keysArg, waitMs) => {
    const keyList = Array.isArray(keysArg) ? keysArg : [keysArg];
    const skipFirstRefresh = !sentFirstKey && !usedInitialFreshSkip && !abortIfEscalatedFromIdle
      && initialInfo && (Date.now() - initialVerifiedAt) < 150;
    if (skipFirstRefresh) {
      usedInitialFreshSkip = true;
    } else {
      info = await hcGetRetry(addr);
    }
    if (isDone(info)) return true;
    // Before sending the very first exit keystroke, enforce strict TOCTOU check so Idle->Working never gets killed silently!
    if (!sentFirstKey) {
      const guard = checkToctou(info);
      if (guard) { abortedResult = guard; return false; }
    }
    if (!canSendKey(info)) return isDone(info);
    sentFirstKey = true;
    await hcExec(["keys", addr, ...keyList], keyTimeoutMs);
    return pollUntilDone(waitMs);
  };

  let exited = false;
  let method = "";

  // Fast Close path: ONLY when closing the whole pane (`keepShell === false`) AND session ID is ALREADY known
  // (no exit-screen scraping needed, and the PTY itself is being destroyed anyway).
  if (fastClose) {
    if (abortIfEscalatedFromIdle) {
      info = await hcGetRetry(addr);
      if (isDone(info)) {
        return { status: "exited", exited: true, method: "settled", shellWrapped, shellAlive: Boolean(info?.state === "live"), screen: preExitScreen, lastInfo: info };
      }
      const guard = checkToctou(info);
      if (guard) return guard;
    }
    if (isRemote) {
      // Single-RPC remote terminal.kill (~150ms vs 8 serial SSH RPCs + 4s of interactive sleeps)
      const kr = typeof hcKill === "function" ? await hcKill(addr) : await hcExec(["kill", addr], keyTimeoutMs);
      if (kr?.alreadyGone || (kr?.result && kr.result.state && kr.result.state !== "live")) {
        info = kr.result || { state: "finished" };
        return { status: "exited", exited: true, method: "fast-remote-hc-kill", shellWrapped, shellAlive: false, screen: preExitScreen, lastInfo: info };
      }
      if (await pollUntilDone(t.fastKillWait)) {
        exited = true;
        method = "fast-remote-hc-kill";
      }
    } else {
      // Local fast close: try RPC terminal.kill (~46ms synchronous SIGHUP->finished) when using real process.kill,
      // otherwise direct SIGTERM -> SIGKILL via killFn with tight 15->80ms adaptive polling.
      if (typeof hcKill === "function" && killFn === process.kill) {
        const kr = await hcKill(addr);
        if (kr?.viaRpc && (kr.alreadyGone || (kr.result && kr.result.state && kr.result.state !== "live"))) {
          info = kr.result || { state: "finished" };
          return { status: "exited", exited: true, method: "fast-hc-kill", shellWrapped, shellAlive: false, screen: preExitScreen, lastInfo: info };
        }
      }
      if (!exited && canSignal && canSendKey(info)) {
        const targetPid = info.foreground?.pid || info.pid;
        const fgIsWrapperShell = SHELL_NAMES.has(normProc(info.foreground?.name || ""));
        const sendSig = (sig) => {
          if (fgIsWrapperShell && shellWrapped && targetPid !== info.pid) {
            try { killFn(-targetPid, sig); } catch { try { killFn(targetPid, sig); } catch {} }
          } else if (targetPid) {
            try { killFn(targetPid, sig); } catch {}
          }
        };
        if (targetPid) {
          sendSig("SIGTERM");
          if (await pollUntilDone(t.fastTermWait)) {
            exited = true;
            method = "fast-SIGTERM";
          } else if (canSendKey(info)) {
            sendSig("SIGKILL");
            if (await pollUntilDone(t.fastKillWait)) {
              exited = true;
              method = "fast-SIGKILL";
            }
          }
        }
        if (!exited) {
          const kr = typeof hcKill === "function" ? await hcKill(addr) : await hcExec(["kill", addr], 3000);
          if (kr?.alreadyGone || (kr?.result && kr.result.state && kr.result.state !== "live")) {
            info = kr.result || { state: "finished" };
            exited = true;
            method = "fast-hc-kill";
          } else if (await pollUntilDone(t.fastKillWait)) {
            exited = true;
            method = "fast-hc-kill";
          }
        }
      }
    }
  }

  // Fast Restart Exit path: on local shell-wrapped terminals where sessionId is ALREADY known (Tier A),
  // directly signal ONLY the foreground agent PID (NEVER parent shell info.pid!) for ~40-150ms exit to live shell.
  const isWinShell = ["powershell", "pwsh", "cmd"].includes(normProc((info.argv ?? [])[0] || ""));
  if (
    !exited
    && preferSignalExit
    && canSignal
    && shellWrapped
    && !isRemote
    && !isWinShell
    && candidate.preResume?.sessionId
    && info.foreground?.pid
    && info.pid
    && info.foreground.pid !== info.pid
  ) {
    if (abortIfEscalatedFromIdle) {
      info = await hcGetRetry(addr);
      if (isDone(info)) { exited = true; method = "settled"; }
      else {
        const guard = checkToctou(info);
        if (guard) return guard;
      }
    }
    if (!exited && canSendKey(info) && info.foreground?.pid && info.foreground.pid !== info.pid) {
      const targetPid = info.foreground.pid;
      const fgIsWrapperShell = SHELL_NAMES.has(normProc(info.foreground?.name || ""));
      const sendSig = (sig) => {
        if (fgIsWrapperShell) {
          try { killFn(-targetPid, sig); } catch { try { killFn(targetPid, sig); } catch {} }
        } else {
          try { killFn(targetPid, sig); } catch {}
        }
      };
      sendSig("SIGINT");
      if (await pollUntilDone(t.fastSigIntWait)) {
        exited = true;
        method = "fast-SIGINT";
      } else if (canSendKey(info) && info.foreground?.pid === targetPid) {
        sendSig("SIGTERM");
        if (await pollUntilDone(t.fastSigTermWait)) {
          exited = true;
          method = "fast-SIGTERM";
        }
      }
    }
  }

  // Phase 1: Force-interrupt busy/working agent cleanly
  if (!exited && isTerminalBusy(info)) {
    if (await sendKeyAndCheck("esc", t.escWait)) { exited = true; method = "esc"; }
    if (abortedResult) return abortedResult;
    if (!exited && await sendKeyAndCheck("ctrl+c", t.busyCtrlC1)) { exited = true; method = "busy-ctrl+c#1"; }
    if (abortedResult) return abortedResult;
    if (!exited && await sendKeyAndCheck("ctrl+c", t.busyCtrlC2)) { exited = true; method = "busy-ctrl+c#2"; }
    if (abortedResult) return abortedResult;
  }

  // Phase 2: Graceful CLI exit keys (allows CLIs to flush state & print resume ID)
  // Foreground metadata can lag exit. A second EOF would close the parent shell.
  // On Windows shells (PowerShell/PSReadLine/CMD), skip ctrl+d so PSReadLine never closes the parent shell.
  // On remote SSH machines, send double `ctrl+c` in ONE RPC (`hc keys <addr> ctrl+c ctrl+c`) so SSH RTT never
  // expires Claude/Codex/AGY's ~1s "Press Ctrl-C again to exit" confirmation window!
  const keySteps = isWinShell
    ? (isRemote
      ? [
        [["ctrl+c", "ctrl+c"], t.ctrlC2, "ctrl+c*2#1"],
        [["ctrl+c", "ctrl+c"], t.ctrlC2, "ctrl+c*2#2"],
      ]
      : [
        ["ctrl+c", t.ctrlC1, "ctrl+c#1"],
        ["ctrl+c", t.ctrlC2, "ctrl+c#2"],
      ])
    : (isRemote
      ? [
        ["ctrl+d", t.ctrlD1, "ctrl+d#1"],
        [["ctrl+c", "ctrl+c"], t.ctrlC2, "ctrl+c*2#1"],
      ]
      : [
        ["ctrl+d", t.ctrlD1, "ctrl+d#1"],
        ["ctrl+c", t.ctrlC1, "ctrl+c#1"],
        ["ctrl+c", t.ctrlC2, "ctrl+c#2"],
      ]);
  for (let i = 0; i < keySteps.length && !exited; i++) {
    const [key, waitMs, label] = keySteps[i];
    if (await sendKeyAndCheck(key, waitMs)) {
      exited = true;
      method = label;
    }
    if (abortedResult) return abortedResult;
  }

  // Phase 3: OS signal escalation for stubborn local agents (never kills parent shell!)
  if (!exited && canSignal) {
    info = await hcGetRetry(addr);
    if (isDone(info)) {
      exited = true;
      method = "settled";
    } else if (shellWrapped && canSendKey(info) && info.foreground?.pid && info.pid && info.foreground.pid !== info.pid) {
      const targetPid = info.foreground.pid;
      const fgIsWrapperShell = SHELL_NAMES.has(normProc(info.foreground?.name || ""));
      const sigSteps = [
        ["SIGINT", t.sigIntWait],
        ["SIGTERM", t.sigTermWait],
        ["SIGKILL", t.sigKillWait],
      ];
      for (let i = 0; i < sigSteps.length && !exited; i++) {
        const [sig, waitMs] = sigSteps[i];
        if (fgIsWrapperShell) {
          try { killFn(-targetPid, sig); } catch { try { killFn(targetPid, sig); } catch {} }
        } else {
          try { killFn(targetPid, sig); } catch {}
        }
        await sleep(waitMs);
        info = await hcGetRetry(addr);
        if (isDone(info)) { exited = true; method = sig; break; }
        if (!canSendKey(info) || info.foreground?.pid !== targetPid) break;
      }
    } else if (!shellWrapped && canSendKey(info)) {
      const targetPid = info.foreground?.pid || info.pid;
      if (targetPid) {
        for (const [sig, waitMs] of [["SIGINT", t.sigIntWait], ["SIGTERM", t.sigTermWait]]) {
          try { killFn(targetPid, sig); } catch {}
          await sleep(waitMs);
          info = await hcGetRetry(addr);
          if (isDone(info)) { exited = true; method = `direct-${sig}`; break; }
          if (!canSendKey(info)) return failed;
        }
      }
      if (!exited) {
        await hcExec(["kill", addr], 3000);
        await sleep(t.sigKillWait);
        info = await hcGetRetry(addr);
        if (isDone(info)) { exited = true; method = "hc-kill"; }
      }
    }
  }

  // Phase 3b: Remote POSIX signal escalation for stubborn shell-wrapped SSH agents (targets ONLY verified foreground PID, NEVER parent shell!)
  if (!exited && allowSignals && isRemote && machine && shellWrapped && !isWinShell) {
    info = await hcGetRetry(addr);
    if (isDone(info)) {
      exited = true;
      method = "settled";
    } else if (
      canSendKey(info)
      && info.foreground?.pid
      && info.pid
      && info.foreground.pid !== info.pid
      && /^\d+$/.test(String(info.foreground.pid))
    ) {
      const targetPid = info.foreground.pid;
      const fgIsWrapperShell = SHELL_NAMES.has(normProc(info.foreground?.name || ""));
      const remoteSigSteps = [
        ["INT", t.sigIntWait],
        ["TERM", t.sigTermWait],
        ["KILL", t.sigKillWait],
      ];
      for (let i = 0; i < remoteSigSteps.length && !exited; i++) {
        const [sig, waitMs] = remoteSigSteps[i];
        const killCmd = fgIsWrapperShell
          ? `kill -${sig} -- -${targetPid} 2>/dev/null || kill -${sig} ${targetPid}`
          : `kill -${sig} ${targetPid}`;
        await hcExec(
          ["exec", "--on", machine, "--timeout", String(remoteExecTimeoutSec), "sh", "-c", killCmd],
          remoteExecTimeoutMs,
        );
        const deadline = Date.now() + Math.max(0, waitMs);
        let checked = false;
        while (!checked || Date.now() < deadline) {
          const step = checked ? Math.min(300, Math.max(10, deadline - Date.now())) : Math.min(300, Math.max(0, waitMs));
          if (step > 0) await sleep(step);
          checked = true;
          info = await hcGetRetry(addr);
          if (isDone(info)) { exited = true; method = `remote-SIG${sig}`; break; }
          if (Date.now() >= deadline) break;
        }
        if (exited) break;
        if (!canSendKey(info) || info.foreground?.pid !== targetPid) break;
      }
    }
  }

  // Remote direct-exec fallback
  if (!exited && isRemote && !shellWrapped && canSendKey(info)) {
    await hcExec(["kill", addr], keyTimeoutMs);
    await sleep(t.sigKillWait);
    info = await hcGetRetry(addr);
    if (isDone(info)) { exited = true; method = "remote-hc-kill"; }
  }

  // Final settle & screen capture for Tier 3 resume ID extraction.
  // Remote Herdr SSH tabs wrap agents with `sh -c '... "$@"; exec "$0" -li'`, so after the agent exits,
  // `exec /bin/zsh -li` needs time to run `.zprofile`/`.zshrc` before `isConfirmedShell(info)` stabilizes.
  // Until then the programs that a start-up file runs are in the foreground: neither the agent nor a shell.
  if (!exited && shellWrapped && info?.state === "live" && !sameProcess(info)) {
    exited = true;
    method = "left-foreground";
  }
  let screen = preExitScreen;
  if (exited && info?.state === "live") {
    const settleSteps = isRemote ? [100, 150, 220, 250] : [30, 60, 100, 180, 250];
    const maxSettle = Math.max(4, Number(t.settleMaxAttempts) || 40);
    for (let i = 0; i < maxSettle; i++) {
      const waitMs = explicitSettleWait ? t.settleWait : settleSteps[Math.min(i, settleSteps.length - 1)];
      await sleep(waitMs);
      const next = await hcGetRetry(addr);
      if (next) info = next;
      if (isConfirmedShell(info)) break;
    }
    if (!isDone(info) || (info.state === "live" && !isConfirmedShell(info))) return failed;
  }
  const shellAlive = Boolean(info && info.state === "live");
  if (exited && shellAlive && !candidate.preResume && !fastClose) {
    screen = await hcRead(addr, 45);
  }
  // Restart-safety: ensure surviving local shell-wrapped terminals are marked `keep=true` ONLY when requested
  // (Suspend sets ensureKeep=true; single-session Restart sets ensureKeep=false to preserve original keep lifecycle).
  if (ensureKeep && exited && shellWrapped && shellAlive && !isRemote && info && !info.keep) {
    await hcExec(["keep", addr], 3000);
  }

  return {
    status: exited ? "exited" : "failed-exit",
    exited,
    method: method || "timeout",
    shellWrapped,
    shellAlive,
    screen,
    lastInfo: info,
  };
}

// The bottom of a screen, from the last line with a word in it: a prompt can end in a line that is only a sign, and
// the second line of an unfinished command can show that same sign.
function bottomOf(screen) {
  const lines = String(screen ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  let from = lines.length - 1;
  while (from > 0 && !/[\p{L}\p{N}]/u.test(lines[from])) from--;
  return lines.slice(Math.max(from, 0)).join("\n");
}

// What the terminal shows while nobody has typed. A resume types only where it still looks like this: nothing else
// tells a prompt from half a command, and Enter would run that. Most prompts end in a sign and what an agent prints
// when it leaves does not, so a shell that starts slowly is given time.
async function readPrompt(hcRead, addr, pollWait) {
  let prompt = "";
  for (let i = 0; i < 12; i++) {
    await sleep(pollWait);
    const next = bottomOf(await hcRead(addr, 1));
    if (next && next === prompt && /[^\p{L}\p{N}]$/u.test(next)) break;
    prompt = next;
  }
  return prompt;
}

export async function runSuspendAction({
  suspendedPath,
  payload = {},
  hcBin = "hc",
  homeDir = os.homedir(),
  env = null,
  mockBinDir = process.env.HERDR_SUSPEND_MOCK_BIN_DIR || "",
  allowSignals = true,
  killFn = process.kill,
  runner = null,
} = {}) {
  const machine = normalizeMachine(payload.machine);
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const sessionsHint = Array.isArray(payload.sessionsHint) ? payload.sessionsHint : [];
  const concurrency = Math.max(1, Math.min(16, Number(payload.concurrency) || 8));
  const timings = payload.timings && typeof payload.timings === "object" ? payload.timings : {};
  const runEnv = sanitizeHcEnv(env || buildSafeEnv(homeDir));
  const { hcExec, hcGet, hcRead, hcKill } = runner || makeHcRunner({ hcBin, env: runEnv, mockBinDir, homeDir });

  readRecords(suspendedPath); // Agents that can't be put in the queue are not stopped.

  // Reserve all pre-captured session IDs first so strict fallback never double-claims them
  const usedSessionIds = new Set();
  for (let i = 0; i < candidates.length; i++) {
    const pre = candidates[i]?.preResume || parseResumeFromArgv(candidates[i]?.fgArgv);
    if (pre?.sessionId) usedSessionIds.add(liveSessionKey(machine, pre.sessionId));
  }

  // Strict 3-tier resume command resolution (never steals an unrelated session!)
  const resumeOf = (cand, screen) => {
    let resolved = cand.preResume && cand.preResume.sessionId
      ? {
          argv: normalizeResumeArgv(cand.preResume.argv),
          command: String(cand.preResume.command || "").trim() || shellJoin(normalizeResumeArgv(cand.preResume.argv)),
          sessionId: String(cand.preResume.sessionId),
        }
      : parseResumeFromArgv(cand.fgArgv) || (!cand.shellWrapped ? parseResumeFromArgv(cand.termArgv) : null);
    if (!resolved && screen) resolved = parseResumeFromScreen(screen);
    if (!resolved && screen != null) resolved = matchStrictSessionFallback(sessionsHint, cand, usedSessionIds);
    // Only the live process knows the person started it with this flag: the catalog and the exit screen do not carry it.
    if (resolved?.argv?.[0] === "claude" && !resolved.argv.includes(SKIP_PERMISSIONS) && cand.fgArgv?.includes(SKIP_PERMISSIONS)) {
      const argv = ["claude", SKIP_PERMISSIONS, ...resolved.argv.slice(1)];
      resolved = { ...resolved, argv, command: shellJoin(argv) };
    }
    return resolved?.command && resolved.sessionId ? resolved : null;
  };
  const entryOf = (cand, resolved, more) => ({
    address: cand.address,
    pane: cand.pane || null,
    paneName: cand.paneName || null,
    tab: cand.tab || null,
    tabIndex: Number(cand.tabIndex) || 0,
    tabName: String(cand.tabName || ""),
    tabNamed: Boolean(cand.tabNamed),
    tabActive: Boolean(cand.tabActive),
    panesInTab: Math.max(1, Number(cand.panesInTab) || 1),
    space: cand.space || null,
    spaceName: String(cand.spaceName || ""),
    spaceFolder: String(cand.spaceFolder || ""),
    machine,
    cwd: String(cand.cwd || ""),
    agent: String(cand.agent || "agent"),
    sessionId: resolved.sessionId,
    title: String(cand.title || cand.tabName || ""),
    resumeCommand: resolved.command,
    resumeArgv: resolved.argv || [],
    ...more,
  });

  // The queue follows each agent, so that it is right wherever this program or the computer stops. An agent goes in with
  // its pid before it is stopped: while that one runs, matchesSuspendedSession says that it is not suspended.
  const order = new Map(candidates.map((c, i) => [c.address, i]));
  const changeQueue = (change) => withFileLock(suspendedPath, () => {
    const store = normalizeSuspendStore(readRecords(suspendedPath));
    const entries = change((store.byMachine[machine]?.entries ?? []).filter((e) => order.has(e.address)));
    if (!entries) return;
    store.byMachine[machine] = {
      machine,
      suspendedAt: startedAt,
      activeSpace: payload.activeSpace || null,
      activeTab: payload.activeTab || null,
      focusedPane: payload.focusedPane || null,
      closedEmptyCount: emptyToClose.length,
      entries: entries.sort((a, b) => order.get(a.address) - order.get(b.address)),
    };
    if (!entries.length) delete store.byMachine[machine];
    writeJsonAtomic(suspendedPath, store);
  });
  const startedAt = Date.now();
  const suspended = new Set();
  const emptyToClose = [];
  const failedExit = [];

  const marks = new Map();
  for (const cand of candidates) {
    const resolved = cand.fgPid ? resumeOf(cand) : null;
    if (resolved) marks.set(cand.address, entryOf(cand, resolved, { shellWrapped: Boolean(cand.shellWrapped), prompt: "", pid: cand.fgPid }));
  }
  if (marks.size) changeQueue(() => [...marks.values()]);

  await runPool(candidates, concurrency, async (cand) => {
    const res = await terminateAgentTerminal(cand, { hcExec, hcGet, hcRead, hcKill, timings, allowSignals, killFn });
    const mark = marks.get(cand.address);
    const others = (entries) => entries.filter((e) => e.address !== cand.address);
    if (!res.exited) {
      failedExit.push({ address: cand.address, tab: cand.tab, title: cand.title, reason: res.method || "timeout" });
      // One that can't be asked may be gone. Its entry stays, and shows when it is.
      const now = mark ? await hcGet(cand.address) : null;
      if (now && matchesSuspendedSession(now, mark)) changeQueue(others);
      return;
    }
    const resolved = resumeOf(cand, res.screen || "");
    if (!resolved) {
      // Genuine brand-new empty agent (no message sent, no session ID) -> close cleanly, do not restore!
      emptyToClose.push({
        address: cand.address,
        pane: cand.pane || null,
        tab: cand.tab || null,
        panesInTab: Math.max(1, Number(cand.panesInTab) || 1),
        tabName: String(cand.tabName || ""),
        shellAlive: Boolean(res.shellAlive),
      });
      return;
    }
    usedSessionIds.add(liveSessionKey(machine, resolved.sessionId));
    suspended.add(cand.address);
    const more = { shellWrapped: Boolean(res.shellWrapped && res.shellAlive), prompt: "" };
    if (!mark) changeQueue((entries) => [...others(entries), entryOf(cand, resolved, more)]);
    if (res.shellAlive) more.prompt = await readPrompt(hcRead, cand.address, timings.settleWait ?? 200);
    // Gone from the queue by now: the person has it open again.
    changeQueue((entries) => (others(entries).length < entries.length ? [...others(entries), entryOf(cand, resolved, more)] : null));
  });

  const store = normalizeSuspendStore(readRecords(suspendedPath));

  return {
    ok: true,
    machine,
    suspendedCount: suspended.size,
    closedEmptyCount: emptyToClose.length,
    failedCount: failedExit.length,
    emptyToClose,
    failedExit,
    snapshot: store.byMachine[machine] ?? null,
    store,
  };
}

export async function runSendBatchAction({
  payload = {},
  hcBin = "hc",
  homeDir = os.homedir(),
  env = null,
  mockBinDir = process.env.HERDR_SUSPEND_MOCK_BIN_DIR || "",
  runner = null,
} = {}) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  const timings = payload.timings && typeof payload.timings === "object" ? payload.timings : {};
  const pollWait = timings.shellPollWait ?? 200;
  const maxPolls = timings.shellMaxPolls ?? 6;
  const runEnv = sanitizeHcEnv(env || buildSafeEnv(homeDir));
  const { hcExec, hcGet } = runner || makeHcRunner({ hcBin, env: runEnv, mockBinDir, homeDir });

  const results = await Promise.all(items.map(async (item) => {
    const addr = String(item?.address || "").trim();
    const cmd = String(item?.command || "").trim();
    if (!addr || !cmd) return { address: addr, ok: false, alreadyLive: false, reason: "invalid-item" };

    let info = await hcGet(addr);
    for (let w = 0; ; w++) {
      if (info?.state && info.state !== "live") return { address: addr, ok: false, reason: "terminal-closed" };
      if (isSuspendableAgentTerminal(info)) {
        const ok = matchesSuspendedSession(info, item);
        return { address: addr, ok, alreadyLive: ok, reason: ok ? "already-live" : "terminal-occupied" };
      }
      if (isConfirmedShell(info)) break;
      if (w >= maxPolls) return { address: addr, ok: false, reason: info ? "terminal-busy" : "query-failed" };
      await sleep(pollWait);
      info = await hcGet(addr);
    }

    // Anything but the recorded prompt belongs to the person or to a program. A screen that is still blank is a shell on
    // its way up. A reopened window draws the prompt without the blanks zsh put before it after output that ends mid-line.
    const screen = await hcExec(["read", addr, "--lines", "1"], addr.includes("/") ? 10000 : 4000);
    const untouched = [item.prompt, item.prompt?.replace(/^.*? {20,}/, ""), ""];
    if (screen.code !== 0 || !untouched.includes(bottomOf(screen.stdout))) return { address: addr, ok: false, reason: "terminal-occupied" };

    // Where an agent has run before, the core waits about 5.2 s for a turn to start before it answers.
    const r = await hcExec(["send", "--force", addr, cmd], addr.includes("/") ? 12000 : 8000);
    if (r.code !== 0) {
      return { address: addr, ok: false, alreadyLive: false, reason: r.stderr.trim() || `hc send exit ${r.code}` };
    }
    if (item.sessionId) {
      for (let w = 0; w <= maxPolls; w++) {
        await sleep(pollWait);
        info = await hcGet(addr);
        if (info?.state === "live" && matchesSuspendedSession(info, item)) return { address: addr, ok: true, reason: "started" };
      }
      return { address: addr, ok: false, reason: "start-unconfirmed" };
    }
    return { address: addr, ok: true, alreadyLive: false, reason: "sent" };
  }));

  return { ok: true, results };
}

// After a suspend that was cut short: the agents it did not stop leave the queue, the others stay in it for good.
export function runSettleAction({ suspendedPath, payload = {} } = {}) {
  return withFileLock(suspendedPath, () => {
    const store = normalizeSuspendStore(readRecords(suspendedPath));
    const snap = store.byMachine[normalizeMachine(payload.machine)];
    if (snap) snap.entries = snap.entries.filter((e) => !(e.pid && payload.running.includes(e.address))).map(({ pid, ...e }) => e);
    const clean = normalizeSuspendStore(store);
    writeJsonAtomic(suspendedPath, clean);
    return { ok: true, store: clean };
  });
}

export function runSaveStateAction({ suspendedPath, payload = {} } = {}) {
  const machine = normalizeMachine(payload.machine);
  return withFileLock(suspendedPath, () => {
    const store = normalizeSuspendStore(readRecords(suspendedPath));
    if (payload.snapshot && Array.isArray(payload.snapshot.entries) && payload.snapshot.entries.length > 0) {
      store.byMachine[machine] = { ...payload.snapshot, machine };
    } else {
      delete store.byMachine[machine];
    }
    const clean = normalizeSuspendStore(store);
    writeJsonAtomic(suspendedPath, clean);
    return { ok: true, machine, store: clean };
  });
}

async function main() {
  const [suspendedPath, action, payloadArg] = process.argv.slice(2);
  if (!suspendedPath || !action) {
    process.stderr.write("Usage: session-suspend.mjs <suspendedPath> <action> <payloadFileOrJson>\n");
    process.exit(2);
  }
  let payload = {};
  if (payloadArg) {
    if (payloadArg.startsWith("{")) {
      try { payload = JSON.parse(payloadArg); } catch {}
    } else if (fs.existsSync(payloadArg)) {
      payload = readJsonSafe(payloadArg, {});
    }
  }

  let res;
  if (action === "suspend") {
    res = await runSuspendAction({ suspendedPath, payload });
  } else if (action === "send-batch") {
    res = await runSendBatchAction({ payload });
  } else if (action === "save-state") {
    res = runSaveStateAction({ suspendedPath, payload });
  } else if (action === "settle") {
    res = runSettleAction({ suspendedPath, payload });
  } else {
    res = { ok: false, reason: `unknown action: ${action}` };
  }
  process.stdout.write(JSON.stringify(res) + "\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    // The panel shows the last line.
    process.stderr.write(String(e?.message ?? e) + "\n");
    process.exit(1);
  });
}
