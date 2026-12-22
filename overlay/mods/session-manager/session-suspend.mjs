#!/usr/bin/env node
// Parallel Agent Suspend / Resume worker for Herdr session-manager.
// - action "suspend": force-interrupts & gracefully exits all target agents in bounded parallel
//   without closing shell-wrapped tabs, captures verified resume commands (argv -> liveMap -> screen -> strict fallback),
//   flags genuine empty agents (no session ID) for tab/pane closure, and atomically persists suspended.json per machine.
// - action "send-batch": verifies live shell state and sends resume commands in parallel with clean HC env.
// - action "save-state" / "clear-state": atomic per-machine updates to suspended.json.
//
// Usage: node session-suspend.mjs <suspendedPath> <action> <payloadFile>

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SHELL_NAMES } from "./agent-state.js";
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
  SUSPEND_STORE_VERSION,
} from "./core.js";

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

export function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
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

export function makeHcRunner({ hcBin = "hc", env, mockBinDir = "" }) {
  const bin = resolveBin(hcBin, mockBinDir);
  const hcExec = async (args, timeoutMs = 4500) => {
    try {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        encoding: "utf8",
        timeout: timeoutMs,
        env,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      });
      return { code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
    } catch (e) {
      return {
        code: typeof e?.code === "number" ? e.code : (e?.code === "ENOENT" ? 127 : 1),
        stdout: String(e?.stdout ?? ""),
        stderr: String(e?.stderr ?? e?.message ?? ""),
      };
    }
  };
  const hcGet = async (addr) => {
    const isRem = String(addr ?? "").includes("/");
    const r = await hcExec(["get", addr, "--json"], isRem ? 10000 : 4000);
    try {
      if (r.code !== 0) return JSON.parse(r.stderr).error?.kind === "not_found" ? { state: "missing" } : null;
      return JSON.parse(r.stdout);
    } catch {
      return null;
    }
  };
  const hcRead = async (addr, lines = 45) => {
    const isRem = String(addr ?? "").includes("/");
    const r = await hcExec(["read", addr, "--lines", String(lines)], isRem ? 10000 : 4000);
    return r.code === 0 ? r.stdout : "";
  };
  return { hcExec, hcGet, hcRead };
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
    timings = {},
    allowSignals = true,
    killFn = process.kill,
    ensureKeep = true,
    abortIfEscalatedFromIdle = false,
    expectedSessionId = "",
    allowExplicitProcess = false,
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
    settleWait: timings.settleWait ?? 250,
    // Both local and remote shells may source `.zshrc`/`.bashrc` after `exec $SHELL -li` (often 1-2.5s);
    // 12 attempts * 250ms = 3s avoids falsely failing after the agent already exited.
    settleMaxAttempts: timings.settleMaxAttempts ?? 12,
  };

  // Tolerate a single transient SSH jitter (`hcGet === null`) on remote machines.
  const hcGetRetry = async (targetAddr) => {
    const first = await hcGet(targetAddr);
    if (first || !isRemote) return first;
    await sleep(Math.min(250, t.settleWait || 250));
    return await hcGet(targetAddr);
  };

  let info = await hcGetRetry(addr);
  const failed = { status: "failed-exit", method: "unconfirmed", exited: false };
  if (!info?.state) return failed;
  if (info.state !== "live") {
    return { status: "already-gone", reason: "terminal-not-live", screen: "", exited: true, shellAlive: false };
  }
  if (isLiveBackAtShell(info)) {
    await sleep(t.settleWait);
    info = await hcGetRetry(addr);
    if (!isConfirmedShell(info)) return failed;
    return { status: "already-shell", reason: "already-at-shell", screen: "", exited: true, shellAlive: true };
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
  const sendKeyAndCheck = async (keysArg, waitMs) => {
    const keyList = Array.isArray(keysArg) ? keysArg : [keysArg];
    info = await hcGetRetry(addr);
    if (isDone(info)) return true;
    // Before sending the very first exit keystroke, enforce strict TOCTOU check so Idle->Working never gets killed silently!
    if (!sentFirstKey) {
      const guard = checkToctou(info);
      if (guard) { abortedResult = guard; return false; }
    }
    if (!canSendKey(info)) return isDone(info);
    sentFirstKey = true;
    await hcExec(["keys", addr, ...keyList], keyTimeoutMs);
    // Use real wall-clock deadline so slow SSH hcGet RTTs (200ms-2400ms) never multiply loop duration by 10x!
    const sliceMs = isRemote ? Math.min(300, Math.max(20, waitMs)) : (waitMs > 180 ? 150 : waitMs);
    const deadline = Date.now() + Math.max(0, waitMs);
    let checkedOnce = false;
    while (!checkedOnce || Date.now() < deadline) {
      const remaining = deadline - Date.now();
      const step = checkedOnce ? Math.min(sliceMs, Math.max(10, remaining)) : Math.min(sliceMs, Math.max(0, waitMs));
      if (step > 0) await sleep(step);
      checkedOnce = true;
      info = await hcGetRetry(addr);
      if (isDone(info)) return true;
      if (Date.now() >= deadline) break;
    }
    return isDone(info);
  };

  let exited = false;
  let method = "";

  // Phase 1: Force-interrupt busy/working agent cleanly
  if (isTerminalBusy(info)) {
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
  const isWinShell = ["powershell", "pwsh", "cmd"].includes(normProc((info.argv ?? [])[0] || ""));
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
  let screen = preExitScreen;
  if (exited && info?.state === "live") {
    const maxSettle = Math.max(4, Number(t.settleMaxAttempts) || 4);
    for (let i = 0; i < maxSettle; i++) {
      await sleep(t.settleWait);
      const next = await hcGetRetry(addr);
      if (next) info = next;
      if (isConfirmedShell(info)) break;
    }
    if (!isDone(info) || (info.state === "live" && !isConfirmedShell(info))) return failed;
  }
  const shellAlive = Boolean(info && info.state === "live");
  if (exited && shellAlive && !candidate.preResume) {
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
  };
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
} = {}) {
  const machine = normalizeMachine(payload.machine);
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const sessionsHint = Array.isArray(payload.sessionsHint) ? payload.sessionsHint : [];
  const concurrency = Math.max(1, Math.min(16, Number(payload.concurrency) || 8));
  const timings = payload.timings && typeof payload.timings === "object" ? payload.timings : {};
  const runEnv = sanitizeHcEnv(env || buildSafeEnv(homeDir));
  const { hcExec, hcGet, hcRead } = makeHcRunner({ hcBin, env: runEnv, mockBinDir });

  // Reserve all pre-captured session IDs first so strict fallback never double-claims them
  const usedSessionIds = new Set();
  for (let i = 0; i < candidates.length; i++) {
    const pre = candidates[i]?.preResume || parseResumeFromArgv(candidates[i]?.fgArgv);
    if (pre?.sessionId) usedSessionIds.add(liveSessionKey(machine, pre.sessionId));
  }

  const termResults = await runPool(candidates, concurrency, async (cand) => {
    const res = await terminateAgentTerminal(cand, { hcExec, hcGet, hcRead, timings, allowSignals, killFn });
    return { cand, res };
  });

  const suspendedEntries = [];
  const emptyToClose = [];
  const failedExit = [];

  for (let i = 0; i < termResults.length; i++) {
    const { cand, res } = termResults[i];
    if (!res.exited) {
      failedExit.push({ address: cand.address, tab: cand.tab, title: cand.title, reason: res.method || "timeout" });
      continue;
    }

    // Strict 3-tier resume command resolution (never steals an unrelated session!)
    let resolved = cand.preResume && cand.preResume.sessionId
      ? {
          argv: normalizeResumeArgv(cand.preResume.argv),
          command: String(cand.preResume.command || "").trim() || shellJoin(normalizeResumeArgv(cand.preResume.argv)),
          sessionId: String(cand.preResume.sessionId),
        }
      : null;
    if (!resolved) {
      resolved = parseResumeFromArgv(cand.fgArgv) || (!cand.shellWrapped ? parseResumeFromArgv(cand.termArgv) : null);
    }
    if (!resolved && res.screen) {
      resolved = parseResumeFromScreen(res.screen);
    }
    if (!resolved) {
      resolved = matchStrictSessionFallback(sessionsHint, cand, usedSessionIds);
    }

    if (resolved && resolved.command && resolved.sessionId) {
      usedSessionIds.add(liveSessionKey(machine, resolved.sessionId));
      suspendedEntries.push({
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
        shellWrapped: Boolean(res.shellWrapped && res.shellAlive),
      });
    } else {
      // Genuine brand-new empty agent (no message sent, no session ID) -> close cleanly, do not restore!
      emptyToClose.push({
        address: cand.address,
        pane: cand.pane || null,
        tab: cand.tab || null,
        panesInTab: Math.max(1, Number(cand.panesInTab) || 1),
        tabName: String(cand.tabName || ""),
        shellAlive: Boolean(res.shellAlive),
      });
    }
  }

  const store = normalizeSuspendStore(readJsonSafe(suspendedPath, null));
  let snapshot = null;
  if (suspendedEntries.length > 0) {
    snapshot = {
      machine,
      suspendedAt: Date.now(),
      activeSpace: payload.activeSpace || null,
      activeTab: payload.activeTab || null,
      focusedPane: payload.focusedPane || null,
      closedEmptyCount: emptyToClose.length,
      entries: suspendedEntries,
    };
    store.byMachine[machine] = snapshot;
    writeJsonAtomic(suspendedPath, store);
  } else if (store.byMachine[machine] && candidates.length > 0 && failedExit.length === 0) {
    // Only clear if there wasn't already a saved snapshot or preserve existing? Never overwrite existing snapshot with empty!
    snapshot = store.byMachine[machine] || null;
  }

  return {
    ok: true,
    machine,
    suspendedCount: suspendedEntries.length,
    closedEmptyCount: emptyToClose.length,
    failedCount: failedExit.length,
    emptyToClose,
    failedExit,
    snapshot,
    store,
  };
}

export async function runSendBatchAction({
  payload = {},
  hcBin = "hc",
  homeDir = os.homedir(),
  env = null,
  mockBinDir = process.env.HERDR_SUSPEND_MOCK_BIN_DIR || "",
} = {}) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  const timings = payload.timings && typeof payload.timings === "object" ? payload.timings : {};
  const pollWait = timings.shellPollWait ?? 200;
  const maxPolls = timings.shellMaxPolls ?? 6;
  const runEnv = sanitizeHcEnv(env || buildSafeEnv(homeDir));
  const { hcExec, hcGet } = makeHcRunner({ hcBin, env: runEnv, mockBinDir });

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

    const r = await hcExec(["send", "--force", addr, cmd], 5000);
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

export function runSaveStateAction({ suspendedPath, payload = {} } = {}) {
  const machine = normalizeMachine(payload.machine);
  const store = normalizeSuspendStore(readJsonSafe(suspendedPath, null));
  if (payload.snapshot && Array.isArray(payload.snapshot.entries) && payload.snapshot.entries.length > 0) {
    store.byMachine[machine] = { ...payload.snapshot, machine };
  } else {
    delete store.byMachine[machine];
  }
  const clean = normalizeSuspendStore(store);
  writeJsonAtomic(suspendedPath, clean);
  return { ok: true, machine, store: clean };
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
  } else {
    res = { ok: false, reason: `unknown action: ${action}` };
  }
  process.stdout.write(JSON.stringify(res) + "\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(String(e?.stack || e) + "\n");
    process.exit(1);
  });
}
