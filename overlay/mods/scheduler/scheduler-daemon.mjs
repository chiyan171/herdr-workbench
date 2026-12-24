#!/usr/bin/env node
// Persistent Herdr Scheduler Daemon:
// - Single-session execution across Claude, Antigravity (agy), Codex, OpenCode, Pi, and Shell
// - Supports non-contiguous time windows, multi-times, weekdays/monthdays, intervals, one-shot, cron
// - Precheck gate, overlap protection, missed-run grace window, atomic jobs.json & JSONL run history
// - Optional macOS LaunchAgent (~/Library/LaunchAgents/dev.herdr.workbench.scheduler.plist)

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildRunSpec, computeNextRuns, extractSessionIdFromOutput, matchesSchedule,
  normalizeJob, parseOnceTimestamp, validateSchedule,
} from "./schedule-engine.js";

const HOME = os.homedir();
const LOCAL_APP = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
const EXTRA_PATH = (process.platform === "win32" ? [
  path.join(LOCAL_APP, "Programs", "herdr-core"),
  path.join(LOCAL_APP, "Programs", "herdr-app"),
  path.join(LOCAL_APP, "Programs", "nodejs"),
  path.join(HOME, ".local", "bin"),
  path.join(HOME, ".cargo", "bin"),
  path.dirname(process.execPath),
] : [
  path.join(HOME, ".local/bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  path.join(HOME, ".cargo/bin"),
  path.dirname(process.execPath),
]).filter(Boolean);
const CHILD_ENV = {
  ...process.env,
  PATH: [process.env.PATH || "", ...EXTRA_PATH].filter(Boolean).join(path.delimiter),
};
delete CHILD_ENV.HC_TERMINAL_ID;
delete CHILD_ENV.HC_SCOPE;
delete CHILD_ENV.HC_TERMINAL_SOCKET;

const LAUNCHAGENT_LABEL = "dev.herdr.workbench.scheduler";
const LAUNCHAGENT_PLIST = path.join(HOME, "Library/LaunchAgents", `${LAUNCHAGENT_LABEL}.plist`);
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_RUNS_PER_JOB = 100;

function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  // Without the flush a power cut can leave the new name on an empty file. Node skips it for a string.
  fs.writeFileSync(tmp, Buffer.from(JSON.stringify(obj, null, 2) + "\n"), { flush: true });
  fs.renameSync(tmp, file);
}

function readJsonSafe(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return fallback; }
}

/** The saved tasks, none when there is no file yet. Throws for a file that can't be used: that is not an empty list. */
function readJobsFile(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    if (!text.trim()) throw new Error("文件是空的");
    const list = JSON.parse(text)?.jobs;
    if (!Array.isArray(list) || !list.every((j) => j && typeof j === "object")) throw new Error('内容不是 {"jobs": [任务, …]}');
    return list.map(normalizeJob);
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
}

/**
 * Check cross-process in-place session restart lock (`data/session-manager/restarting.json`)
 * so scheduled `live-terminal` runs NEVER inject prompts into a terminal mid-restart.
 */
export function readActiveRestartLock(dataRoot, addr, now = Date.now()) {
  if (!dataRoot || !addr) return null;
  const lockFile = path.join(path.dirname(dataRoot), "session-manager", "restarting.json");
  const data = readJsonSafe(lockFile, null);
  const lock = data?.locks?.[addr];
  if (!lock || typeof lock !== "object" || !lock.token) return null;
  const exp = Number(lock.expiresAt);
  if (Number.isFinite(exp) && exp <= now) return null;
  return lock;
}

function xmlEsc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildPlistXml({ nodeBin, daemonScript, stateFile, dataRoot }) {
  const logOut = path.join(dataRoot, "daemon.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHAGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEsc(nodeBin)}</string>
    <string>${xmlEsc(daemonScript)}</string>
    <string>${xmlEsc(stateFile)}</string>
    <string>${xmlEsc(dataRoot)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEsc(logOut)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEsc(logOut)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEsc(CHILD_ENV.PATH)}</string>
    <key>HOME</key>
    <string>${xmlEsc(HOME)}</string>
  </dict>
</dict>
</plist>
`;
}

let laCache = { at: 0, val: null };
export function getLaunchAgentStatus({ force = false } = {}) {
  if (process.platform !== "darwin") return { supported: false, installed: false, loaded: false, plist: LAUNCHAGENT_PLIST };
  if (!force && laCache.val && Date.now() - laCache.at < 30000) return laCache.val;
  const installed = fs.existsSync(LAUNCHAGENT_PLIST);
  let loaded = false;
  if (installed) {
    const uid = process.getuid?.() ?? 501;
    const r = spawnSync("launchctl", ["print", `gui/${uid}/${LAUNCHAGENT_LABEL}`], { encoding: "utf8", timeout: 3000 });
    loaded = r.status === 0;
  }
  const val = { supported: true, installed, loaded, plist: LAUNCHAGENT_PLIST };
  laCache = { at: Date.now(), val };
  return val;
}

export function setLaunchAgentEnabled(enabled, { stateFile, dataRoot, daemonScript, deferBootout = false }) {
  if (process.platform !== "darwin") throw new Error("LaunchAgent is only supported on macOS");
  const uid = process.getuid?.() ?? 501;
  const domain = `gui/${uid}`;
  laCache = { at: 0, val: null };
  if (!enabled) {
    try { fs.unlinkSync(LAUNCHAGENT_PLIST); } catch {}
    if (deferBootout) {
      setTimeout(() => {
        spawnSync("launchctl", ["bootout", `${domain}/${LAUNCHAGENT_LABEL}`], { encoding: "utf8", timeout: 5000 });
      }, 80);
      return { supported: true, installed: false, loaded: false, plist: LAUNCHAGENT_PLIST };
    }
    spawnSync("launchctl", ["bootout", `${domain}/${LAUNCHAGENT_LABEL}`], { encoding: "utf8", timeout: 5000 });
    return getLaunchAgentStatus({ force: true });
  }
  fs.mkdirSync(path.dirname(LAUNCHAGENT_PLIST), { recursive: true });
  const xml = buildPlistXml({ nodeBin: process.execPath, daemonScript, stateFile, dataRoot });
  const tmp = `${LAUNCHAGENT_PLIST}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, xml, "utf8");
  fs.renameSync(tmp, LAUNCHAGENT_PLIST);
  spawnSync("launchctl", ["bootout", `${domain}/${LAUNCHAGENT_LABEL}`], { encoding: "utf8", timeout: 5000 });
  const r = spawnSync("launchctl", ["bootstrap", domain, LAUNCHAGENT_PLIST], { encoding: "utf8", timeout: 5000 });
  if (r.status !== 0) {
    const r2 = spawnSync("launchctl", ["load", "-w", LAUNCHAGENT_PLIST], { encoding: "utf8", timeout: 5000 });
    if (r2.status !== 0) throw new Error((r.stderr || r2.stderr || "launchctl failed").trim());
  }
  return getLaunchAgentStatus({ force: true });
}

/** Does a run at `ms` count as the run of this one-time task? One before its time only tried it out. */
function onceDue(job, ms) {
  return job.schedule?.mode === "once" && Math.floor(ms / 60000) >= Math.floor(parseOnceTimestamp(job.schedule.at) / 60000);
}

function summarizeOutput(stdout, stderr) {
  const txt = String(stdout || "").trim();
  // Try single JSON first (Claude / AGY)
  if (txt.startsWith("{") && !txt.includes("\n")) {
    try {
      const obj = JSON.parse(txt);
      const res = obj.result || obj.response || obj.text || obj.message;
      if (typeof res === "string" && res.trim()) return res.trim().slice(0, 320);
    } catch {}
  }
  // NDJSON parsing for Codex / OpenCode / streamed JSON lines (pick last human assistant text)
  const rawLines = txt.split(/\r?\n/);
  let lastNdjsonText = "";
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const l = rawLines[i].trim();
    if (!l || l.charCodeAt(0) !== 123) continue;
    try {
      const obj = JSON.parse(l);
      const cand = obj.result || obj.response || obj.part?.text || obj.item?.text || obj.message?.content || obj.text;
      if (typeof cand === "string" && cand.trim()) { lastNdjsonText = cand.trim(); break; }
      if (Array.isArray(obj.item?.content)) {
        const t = obj.item.content.map((b) => b?.text || "").filter(Boolean).join(" ").trim();
        if (t) { lastNdjsonText = t; break; }
      }
    } catch {}
  }
  if (lastNdjsonText) return lastNdjsonText.replace(/\s+/g, " ").slice(0, 320);
  const lines = `${stdout || ""}\n${stderr || ""}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (lines.slice(-3).join(" | ") || "").slice(0, 320);
}

/** When the process with this pid started, 0 if there is none, NaN if that can't be told. Only both together name a process: a pid is given out again. */
function processStart(pid) {
  const win = process.platform === "win32";
  const r = win
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${Number(pid)}).StartTime.ToUniversalTime().ToString('o')`], { encoding: "utf8", windowsHide: true, timeout: 4000 })
    : spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 4000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  return r.error ? NaN : Date.parse(win ? r.stdout.trim() : `${r.stdout.trim()} UTC`) || 0;
}

/** A live terminal, if the agent is still in it. A restart of the core, or a crash, can leave a shell there: it would run the prompt. */
function agentTerminal(addr, bin) {
  try {
    const term = JSON.parse(spawnSync("hc", ["get", addr, "--json"], { encoding: "utf8", env: CHILD_ENV, timeout: 4000 }).stdout);
    // A shell says no status. Not every agent does, but one the terminal was started with can't have become a shell.
    return term.state === "live" && (term.status || path.basename(term.argv?.[0] ?? "").replace(/\.exe$/i, "") === bin) ? term : null;
  } catch { return null; }
}

/** Signals the process group a command leads. False when nothing of it is left. */
function signalGroup(proc, sig) {
  if (!(proc.pid > 1)) return false; // to kill(), 0 and -1 mean many programs
  // Nobody tells us when a command ends that an earlier daemon started.
  if (proc.leftOver && proc.exitCode === null) {
    const start = processStart(proc.pid);
    if (Number.isNaN(start)) return sig === 0;
    if (!(Math.abs(start - proc.start) < 2000)) proc.exitCode = 1; // Linux reckons it anew each time, a second more or less
  }
  const exited = proc.exitCode !== null || proc.signalCode !== null;
  if (process.platform === "win32") {
    if (exited) return false;
    if (sig === 0) return true;
    try { spawnSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], { windowsHide: true, timeout: 4000, stdio: "ignore" }); } catch {}
    try { proc.kill?.(); } catch {}
    return true;
  }
  // The pid of a command that is gone stays taken while its group has members. Someone who has it now is not ours.
  if (exited) try { process.kill(proc.pid, 0); return false; } catch (e) { if (e.code === "EPERM") return false; }
  try { process.kill(-proc.pid, sig); return true; } catch { return false; }
}

/** Ends a command and what it started: asked first, made to after 2 s. */
function endGroup(proc) {
  if (!proc?.pid || proc.ending) return;
  proc.ending = true;
  signalGroup(proc, "SIGTERM");
  setTimeout(() => signalGroup(proc, "SIGKILL"), 2000);
}

/** Told to end, a command is over when all of it is gone, also a child that ignored the first signal. */
async function groupGone(proc) {
  for (let i = 0; proc.ending && i < 60 && signalGroup(proc, 0); i++) await new Promise((r) => setTimeout(r, 50));
}

function runSpawnCapture(bin, args, { cwd, timeoutMs, onProc }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let headOut = "", tailOut = "", stderr = "", killed = false, done = false;
    const HEAD_CAP = 64 * 1024;
    const TAIL_CAP = 192 * 1024;
    let proc;
    try {
      proc = spawn(bin, args, {
        cwd: cwd || HOME,
        env: CHILD_ENV,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      return resolve({ code: 127, stdout: "", stderr: String(e?.message ?? e), timedOut: false, durationMs: 0 });
    }
    onProc?.(proc);
    proc.stdout.on("data", (d) => {
      if (done) return;
      const chunk = d.toString("utf8");
      if (headOut.length < HEAD_CAP) headOut += chunk.slice(0, HEAD_CAP - headOut.length);
      tailOut += chunk;
      if (tailOut.length > TAIL_CAP) tailOut = tailOut.slice(-TAIL_CAP);
    });
    proc.stderr.on("data", (d) => {
      if (done) return;
      stderr += d.toString("utf8");
      if (stderr.length > TAIL_CAP) stderr = stderr.slice(-TAIL_CAP);
    });
    const tm = setTimeout(() => {
      killed = true;
      endGroup(proc);
    }, timeoutMs);
    const finish = (code, errMsg = "") => {
      if (done) return;
      done = true;
      clearTimeout(tm);
      onProc?.(null);
      const stdout = tailOut.length >= headOut.length ? (headOut === tailOut ? tailOut : `${headOut}\n${tailOut}`) : headOut;
      resolve({ code: code ?? 1, stdout, stderr: errMsg ? `${stderr}\n${errMsg}`.trim() : stderr, timedOut: killed, durationMs: Date.now() - started });
    };
    proc.on("error", (e) => finish(127, String(e?.message ?? e)));
    // Not "close": what the command leaves running may hold its output open for days. The last output gets half a second.
    proc.on("exit", async (code) => {
      await Promise.race([new Promise((r) => proc.once("close", r)), new Promise((r) => setTimeout(r, 500))]);
      await groupGone(proc);
      finish(code);
    });
  });
}

export async function createSchedulerDaemon({
  stateFile,
  dataRoot,
  tickMs = 10000,
  daemonScript = fileURLToPath(import.meta.url),
  disableTick = false,
} = {}) {
  const jobsFile = path.join(dataRoot, "jobs.json");
  const runsDir = path.join(dataRoot, "runs");
  fs.mkdirSync(runsDir, { recursive: true });

  const token = crypto.randomBytes(24).toString("hex");
  let jobs = [];
  let damaged = ""; // what to tell the person while the task file can't be used; nothing runs or is saved until then
  const loadJobs = () => {
    try { jobs = readJobsFile(jobsFile); damaged = ""; }
    catch (e) { damaged = `定时任务文件读不了，任务都已停下，也不能保存。文件原样留在 ${jobsFile}（${e?.message ?? e}）。请修好它，或把它移到别处从头开始，然后刷新。`; }
  };
  loadJobs();
  const running = new Map(); // jobId -> { proc, startedAt, until, manual, queued, cut: why it was ended early }
  let closing = false;
  // For the next daemon, should this one be killed. When it can't be written, the tasks run all the same.
  const runningFile = path.join(dataRoot, "running.json");
  const saveRunning = () => {
    try {
      atomicWriteJson(runningFile, Object.fromEntries([...running].map(([id, { proc, startedAt, until, manual }]) => [id, { pid: proc?.pid ?? 0, start: proc?.start ?? 0, startedAt, until, manual }])));
    } catch {}
  };

  let setAside = null;
  const saveJobs = () => {
    // Something else damaged the file after it was read. The tasks are all here, so its text is kept beside them.
    try { readJobsFile(jobsFile); }
    catch { setAside = `${jobsFile}.damaged-${Date.now()}`; fs.renameSync(jobsFile, setAside); }
    atomicWriteJson(jobsFile, { v: 1, updatedAt: Date.now(), jobs });
  };

  function runLogFile(jobId) {
    return path.join(runsDir, `${jobId.replace(/[^A-Za-z0-9_-]/g, "_")}.jsonl`);
  }

  function appendRun(jobId, record) {
    const file = runLogFile(jobId);
    fs.mkdirSync(runsDir, { recursive: true });
    let lines = [];
    try { lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean); } catch {}
    lines.push(JSON.stringify(record));
    if (lines.length > MAX_RUNS_PER_JOB) lines = lines.slice(-MAX_RUNS_PER_JOB);
    const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
    fs.writeFileSync(tmp, lines.join("\n") + "\n", "utf8");
    fs.renameSync(tmp, file);
  }

  function readRuns(jobId, limit = 30) {
    try {
      const lines = fs.readFileSync(runLogFile(jobId), "utf8").split("\n").filter(Boolean);
      return lines.slice(-limit).reverse().map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }

  /** Notes how a run ended, at its task and in the history. */
  function recordRun(jobId, rec) {
    const job = jobs.find((j) => j.id === jobId);
    if (job) {
      job.lastRunAt = rec.ts; job.lastStatus = rec.status; job.lastSummary = rec.summary; job.lastDurationMs = rec.durationMs;
      saveJobs();
    }
    if (job || damaged) appendRun(jobId, rec);
  }

  function endRun(jobId) {
    const { queued } = running.get(jobId);
    running.delete(jobId);
    saveRunning();
    if (queued) setImmediate(() => { executeJob(jobId, { manual: false }).catch(() => {}); });
  }

  /** A run an earlier daemon started and did not see the end of: it was killed or it crashed. */
  async function takeOver(jobId, { pid, start, startedAt, until, manual }) {
    const proc = { pid, start, leftOver: true, exitCode: null, signalCode: null };
    const rs = { proc, startedAt, until, manual, queued: false, cut: "" };
    const alive = () => signalGroup(proc, 0) && proc.exitCode === null;
    const watched = alive();
    let status = "interrupted";
    if (watched) {
      running.set(jobId, rs);
      while (alive()) {
        if (Date.now() > until && !proc.ending) { status = "timeout"; endGroup(proc); }
        await new Promise((r) => setTimeout(r, proc.ending ? 50 : 1000));
      }
      await groupGone(proc);
    }
    const job = jobs.find((j) => j.id === jobId);
    if (job) job.runCount += 1;
    recordRun(jobId, {
      ts: watched ? Date.now() : startedAt, status, durationMs: watched ? Date.now() - startedAt : 0, manual, sessionId: job?.sessionId,
      summary: rs.cut || (status === "timeout" ? "超过时限，已停止" : "执行途中定时后台意外退出，没收到结果"),
    });
    if (watched) endRun(jobId);
  }

  /** Ends the run of a task: nothing more of it starts. */
  function stopRun(jobId, why) {
    const rs = running.get(jobId);
    if (!rs) return;
    rs.queued = false;
    rs.cut = why;
    endGroup(rs.proc);
  }

  async function executeJob(jobId, { manual = false } = {}) {
    const job = jobs.find((j) => j.id === jobId);
    if (!job) return { ok: false, error: "Job not found" };
    if (closing) return { ok: false, error: "定时后台正在退出" };

    if (running.has(jobId)) {
      if (job.overlapPolicy === "queue" && !running.get(jobId).queued) {
        running.get(jobId).queued = true;
        return { ok: true, status: "queued" };
      }
      const rec = { ts: Date.now(), status: "skipped_overlap", durationMs: 0, manual, sessionId: job.sessionId, summary: "上一轮仍在运行，已跳过并发重叠" };
      appendRun(jobId, rec);
      return { ok: true, status: "skipped_overlap" };
    }

    const runState = { proc: null, startedAt: Date.now(), until: 0, manual, queued: false, cut: "" };
    running.set(jobId, runState);
    saveRunning();
    const runCommand = async (bin, args, opts) => runState.cut
      ? { code: 1, stdout: "", stderr: "", timedOut: false, durationMs: 0 }
      : runSpawnCapture(bin, args, { ...opts, onProc: (p) => {
        runState.proc = p;
        if (!p?.pid) return;
        p.start = processStart(p.pid) || 0;
        runState.until = Date.now() + opts.timeoutMs;
        saveRunning();
      } });

    try {
      // Optional precheck (skipped on manual run for easy testing)
      if (!manual && job.precheck) {
        const pcCmd = process.platform === "win32"
          ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${job.precheck}`]]
          : ["sh", ["-c", job.precheck]];
        const pc = await runCommand(pcCmd[0], pcCmd[1], { cwd: job.cwd || HOME, timeoutMs: 60000 });
        if (pc.code !== 0 && !runState.cut) {
          const rec = { ts: Date.now(), status: "skipped_precheck", durationMs: pc.durationMs, manual, sessionId: job.sessionId, summary: summarizeOutput(pc.stdout, pc.stderr) || `precheck exit ${pc.code}` };
          recordRun(jobId, rec);
          return { ok: true, status: "skipped_precheck" };
        }
      }

      // Optional auto-rollover after maxTurnsPerSession (auto-hides old session in hb so list stays clean)
      if (job.sessionMode === "single-session" && job.maxTurnsPerSession > 0 && job.turnsInSession >= job.maxTurnsPerSession && job.sessionId) {
        try { spawnSync("hb", ["hide", `${job.agent}:${job.sessionId}`], { env: CHILD_ENV, timeout: 4000 }); } catch {}
        job.sessionId = null;
        job.sessionInitialized = false;
        job.turnsInSession = 0;
      }

      // Pre-allocate deterministic UUID for Claude / Pi first run
      if (job.sessionMode === "single-session" && !job.sessionId && (job.agent === "claude" || job.agent === "pi")) {
        job.sessionId = crypto.randomUUID();
        job.sessionInitialized = false;
        saveJobs();
      }

      let res;
      if (job.sessionMode === "live-terminal" && job.agent !== "shell") {
        // Reuse live Herdr terminal via `hc send`, guarded by cross-process session restart lock!
        let addr = job.liveTerminal;
        const activeLock = addr ? readActiveRestartLock(dataRoot, addr, Date.now()) : null;
        if (activeLock) {
          res = {
            code: 1,
            stdout: "",
            stderr: `Skipped live-terminal send: ${addr} is currently restarting (token=${activeLock.token})`,
            timedOut: false,
            durationMs: 0,
          };
        } else {
          const bin = job.agent === "antigravity" ? "agy" : job.agent;
          let term = addr ? agentTerminal(addr, bin) : null;
          if (!term) {
            const safeName = `sched-${job.id.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24) || "task"}`;
            let st;
            for (const name of [["--name", safeName], []]) { // a shell left in the old terminal still has the name
              st = spawnSync("hc", ["run", "--bg", "--json", "--no-parent", "--no-notify", "--cwd", job.cwd || HOME, ...name, "--", bin], { encoding: "utf8", env: CHILD_ENV, timeout: 8000 });
              if (!`${st.stdout}${st.stderr}`.includes("name_taken")) break;
            }
            addr = null;
            if (st.status === 0) {
              try { const o = JSON.parse(st.stdout); addr = o?.address || o?.id || st.stdout.trim(); } catch { addr = st.stdout.trim(); }
              const liveJob = jobs.find((j) => j.id === jobId);
              if (liveJob) liveJob.liveTerminal = addr || null;
              // Up to 10 s for it to be ready. One that never says so gets the prompt then.
              for (let i = 0; addr && !runState.cut && (i < 3 || (term && !term.status && i < 20)); i++) {
                await new Promise((r) => setTimeout(r, 500));
                term = agentTerminal(addr, bin);
              }
            }
          }
          if (!addr) {
            res = { code: 1, stdout: "", stderr: "Failed to acquire live hc terminal", timedOut: false, durationMs: 0 };
          } else if (readActiveRestartLock(dataRoot, addr, Date.now())) {
            res = { code: 1, stdout: "", stderr: `Skipped live-terminal send: ${addr} entered restart`, timedOut: false, durationMs: 0 };
          } else {
            // The agent may have quit since that look, so agent-send.mjs looks again. One that never says a status is known by its program.
            if (term) res = await runCommand(process.execPath, [fileURLToPath(new URL("agent-send.mjs", import.meta.url)), "hc", "15000", "idle,done,working,none", addr, job.prompt], { cwd: job.cwd || HOME, timeoutMs: 25000 });
            if (res?.stderr.includes("status_mismatch")) res = null;
            if (res?.stderr.includes("agent_left")) res.stderr = `终端 ${addr} 里的 Agent 在发送时退出了，请先看它有没有收到`;
            res ??= { code: 1, stdout: "", stderr: `没有发送。终端 ${addr} 里的 Agent 已退出或在等确认，请先看它`, timedOut: false, durationMs: 0 };
          }
        }
      } else {
        const spec = buildRunSpec(job);
        res = await runCommand(spec.bin, spec.args, { cwd: job.cwd || HOME, timeoutMs: (job.timeoutSec || 600) * 1000 });
        // Re-fetch current job from jobs array so concurrent edits are never lost and deleted jobs are skipped!
        const curJob = jobs.find((j) => j.id === jobId);
        if (curJob && spec.captureSession && res.code === 0) {
          const captured = extractSessionIdFromOutput(curJob.agent, res.stdout, res.stderr);
          if (captured) curJob.sessionId = captured;
          if (curJob.sessionId) {
            curJob.sessionInitialized = true;
            curJob.turnsInSession = (curJob.turnsInSession || 0) + 1;
          }
        }
      }

      // Re-fetch after async execution (job may have been edited or deleted while running)
      const latestJob = jobs.find((j) => j.id === jobId);
      const status = runState.cut ? "interrupted" : res.timedOut ? "timeout" : res.code === 0 ? "ok" : "error";
      const summary = runState.cut || summarizeOutput(res.stdout, res.stderr) || (status === "ok" ? "执行完成" : `exit ${res.code}`);
      if (!latestJob) {
        return { ok: false, status: "deleted" };
      }
      const rec = {
        ts: Date.now(),
        status,
        code: res.code,
        durationMs: res.durationMs,
        manual,
        sessionId: latestJob.sessionId,
        summary,
      };
      latestJob.runCount = (latestJob.runCount || 0) + 1;
      if (onceDue(latestJob, runState.startedAt) && status === "ok") latestJob.enabled = false;
      recordRun(jobId, rec);
      return { ok: status === "ok", status, record: rec };
    } finally {
      endRun(jobId);
    }
  }

  function tick() {
    if (damaged) loadJobs();
    const now = Date.now();
    const curSlot = Math.floor(now / 60000);
    const start = [];
    for (const job of jobs) {
      if (!job.enabled) continue;
      if (job.lastTriggeredSlot >= curSlot) continue;
      const curDate = new Date(curSlot * 60000);
      let due = matchesSchedule(job.schedule, curDate);
      // Missed-run grace window after Mac sleep/wake or a daemon restart (armed floor prevents misfire after pause/edit while supporting first/once runs)
      if (!due && job.missedRunGraceMinutes > 0) {
        const armedSlot = Math.floor((job.updatedAt || job.createdAt || now) / 60000);
        const floorSlot = Math.max((job.lastTriggeredSlot || 0) + 1, armedSlot, curSlot - job.missedRunGraceMinutes);
        for (let s = curSlot - 1; s >= floorSlot; s--) {
          if (matchesSchedule(job.schedule, new Date(s * 60000))) { due = true; break; }
        }
      }
      if (due) {
        job.lastTriggeredSlot = curSlot;
        start.push(job.id);
      }
    }
    if (!start.length) return;
    saveJobs(); // before they start: a crash in between must not run them again
    for (const id of start) executeJob(id, { manual: false }).catch(() => {});
  }

  const readJsonBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, done = false;
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        done = true; req.destroy();
        reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const s = Buffer.concat(chunks).toString("utf8");
      try { resolve(s ? JSON.parse(s) : {}); }
      catch { reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 })); }
    });
    req.on("error", (e) => { if (!done) { done = true; reject(e); } });
  });

  const enrichJob = (j) => {
    const nextRuns = j.enabled ? computeNextRuns(j.schedule, Date.now(), 5) : [];
    return { ...j, running: running.has(j.id), nextRuns, nextRunAt: nextRuns[0] ?? null };
  };

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      if (res.writableEnded) return;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.headers["x-sched-token"] !== token) return send(401, { error: "Unauthorized" });
    try {
      const u = new URL(req.url, "http://127.0.0.1");
      if (damaged) loadJobs();
      if (req.method === "GET" && u.pathname === "/health") {
        return send(200, { ok: true, pid: process.pid, jobs: jobs.length, running: running.size, launchAgent: getLaunchAgentStatus(), ...(damaged && { error: damaged }) });
      }
      if (damaged && /^\/jobs(\/|$)/.test(u.pathname)) return send(409, { error: damaged });
      if (req.method === "GET" && u.pathname === "/jobs") {
        return send(200, { ok: true, jobs: jobs.map(enrichJob), launchAgent: getLaunchAgentStatus(), ...(setAside && { setAside }) });
      }
      if (req.method === "GET" && u.pathname === "/launchagent") {
        return send(200, { ok: true, launchAgent: getLaunchAgentStatus() });
      }
      const body = req.method === "POST" ? await readJsonBody(req) : {};
      if (req.method === "POST" && u.pathname === "/shutdown") {
        send(200, { ok: true });
        setTimeout(() => close(true), 10);
        return;
      }
      if (req.method === "POST" && u.pathname === "/launchagent") {
        const status = setLaunchAgentEnabled(Boolean(body.enabled), { stateFile, dataRoot, daemonScript, deferBootout: !body.enabled });
        return send(200, { ok: true, launchAgent: status });
      }
      if (req.method === "POST" && u.pathname === "/jobs/save") {
        const err = validateSchedule(body.schedule);
        if (err) return send(400, { error: err });
        if (!String(body.prompt ?? "").trim()) return send(400, { error: "Prompt 不能为空" });
        const idx = jobs.findIndex((j) => j.id === body.id);
        const existing = idx >= 0 ? jobs[idx] : null;
        const patch = { ...body };
        if (patch.sessionBindMode === "existing" && typeof patch.sessionId === "string" && patch.sessionId.trim()) {
          const trimmedSid = patch.sessionId.trim();
          patch.sessionId = trimmedSid;
          // Preserve sessionInitialized=false if keeping an uninitialized pre-allocated UUID!
          patch.sessionInitialized = (existing && existing.sessionId === trimmedSid)
            ? Boolean(existing.sessionInitialized)
            : true;
        } else if (patch.sessionBindMode === "new" && patch.sessionId === null) {
          patch.sessionId = null;
          patch.sessionInitialized = false;
          patch.turnsInSession = 0;
        }
        // Its run switched it off, not the person, so a new time switches it on again.
        if (existing && !existing.enabled && existing.lastStatus === "ok" && onceDue(existing, existing.lastRunAt)
          && JSON.stringify(patch.schedule) !== JSON.stringify(existing.schedule)) patch.enabled ??= true;
        const merged = normalizeJob({ ...(existing || {}), ...patch, id: existing?.id || body.id, updatedAt: Date.now() });
        if (idx >= 0) jobs[idx] = merged;
        else jobs.unshift(merged);
        saveJobs();
        return send(200, { ok: true, job: enrichJob(merged) });
      }
      if (req.method === "POST" && u.pathname === "/jobs/toggle") {
        const job = jobs.find((j) => j.id === body.id);
        if (!job) return send(404, { error: "Job not found" });
        job.enabled = typeof body.enabled === "boolean" ? body.enabled : !job.enabled;
        job.updatedAt = Date.now();
        saveJobs();
        return send(200, { ok: true, job: enrichJob(job) });
      }
      if (req.method === "POST" && u.pathname === "/jobs/delete") {
        const idx = jobs.findIndex((j) => j.id === body.id);
        if (idx < 0) return send(404, { error: "Job not found" });
        const removed = jobs[idx];
        stopRun(body.id, "已手动停止");
        jobs.splice(idx, 1);
        saveJobs();
        // Clean run log (move to trash for undo restore)
        let trashedLog = null;
        const logF = runLogFile(body.id);
        if (fs.existsSync(logF)) {
          try {
            const trashDir = path.join(dataRoot, "trash");
            fs.mkdirSync(trashDir, { recursive: true });
            const dst = path.join(trashDir, `${Date.now()}-${path.basename(logF)}`);
            fs.renameSync(logF, dst);
            trashedLog = { from: logF, to: dst };
          } catch {}
        }
        return send(200, { ok: true, deletedJob: removed, trashedLog });
      }
      if (req.method === "POST" && u.pathname === "/jobs/restore") {
        const job = body?.job ? normalizeJob({ ...body.job, updatedAt: Date.now() }) : null;
        if (!job) return send(400, { error: "Missing job payload" });
        if (!jobs.some((j) => j.id === job.id)) {
          jobs.unshift(job);
          saveJobs();
        }
        if (body.trashedLog?.from && body.trashedLog?.to && fs.existsSync(body.trashedLog.to)) {
          try {
            fs.mkdirSync(path.dirname(body.trashedLog.from), { recursive: true });
            if (!fs.existsSync(body.trashedLog.from)) fs.renameSync(body.trashedLog.to, body.trashedLog.from);
          } catch {}
        }
        return send(200, { ok: true, job: enrichJob(job) });
      }
      if (req.method === "POST" && u.pathname === "/jobs/reset-session") {
        const job = jobs.find((j) => j.id === body.id);
        if (!job) return send(404, { error: "Job not found" });
        if (job.sessionId && body.hideOld !== false) {
          try { spawnSync("hb", ["hide", `${job.agent}:${job.sessionId}`], { env: CHILD_ENV, timeout: 4000 }); } catch {}
        }
        job.sessionId = null;
        job.sessionInitialized = false;
        job.liveTerminal = null;
        job.turnsInSession = 0;
        job.updatedAt = Date.now();
        saveJobs();
        return send(200, { ok: true, job: enrichJob(job) });
      }
      if (req.method === "POST" && u.pathname === "/jobs/run") {
        const job = jobs.find((j) => j.id === body.id);
        if (!job) return send(404, { error: "Job not found" });
        if (body.wait) {
          const out = await executeJob(job.id, { manual: body.respectPrecheck ? false : true });
          return send(200, { ...out, job: enrichJob(job) });
        }
        executeJob(job.id, { manual: true }).catch(() => {});
        return send(200, { ok: true, status: "started", job: enrichJob(job) });
      }
      if (req.method === "POST" && u.pathname === "/jobs/stop") {
        stopRun(body.id, "已手动停止");
        return send(200, { ok: true });
      }
      if (req.method === "POST" && u.pathname === "/jobs/runs") {
        return send(200, { ok: true, runs: readRuns(String(body.id || ""), Number(body.limit) || 30) });
      }
      send(404, { error: "Not found" });
    } catch (e) {
      send(Number.isInteger(e?.statusCode) ? e.statusCode : 500, { error: String(e?.message ?? e) });
    }
  });

  const tryBind = (srv, p, h) => new Promise((resolve) => {
    const onErr = () => { srv.removeListener("listening", onOk); resolve(false); };
    const onOk = () => { srv.removeListener("error", onErr); resolve(true); };
    srv.once("error", onErr);
    srv.once("listening", onOk);
    srv.listen(p, h);
  });
  let port = 0, bindHost = "127.0.0.1", compatSrv = null;
  if (process.platform === "win32") {
    for (let i = 0; i < 24 && !port; i++) {
      const cand = 28000 + Math.floor(Math.random() * 19000);
      if (await tryBind(server, cand, "::1")) { port = server.address().port; bindHost = "[::1]"; }
    }
    if (!port) {
      for (let i = 0; i < 24 && !port; i++) {
        const cand = 28000 + Math.floor(Math.random() * 19000);
        if (await tryBind(server, cand, "127.0.0.1")) { port = server.address().port; bindHost = "127.0.0.1"; }
      }
    }
    if (port && bindHost === "[::1]") {
      const reqFn = server.listeners("request")[0];
      if (reqFn) {
        const s4 = http.createServer(reqFn);
        if (await tryBind(s4, port, "127.0.0.1")) compatSrv = s4;
      }
    }
  }
  if (!port) {
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
  }
  if (stateFile) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, pid: process.pid, port, host: bindHost, token }), { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  }

  for (const [jobId, was] of Object.entries(readJsonSafe(runningFile, null) ?? {})) if (was?.startedAt) takeOver(jobId, was).catch(() => {});
  saveRunning();

  const timer = disableTick ? null : setInterval(tick, tickMs);
  timer?.unref?.();

  const close = async (exitProc = false) => {
    closing = true;
    if (timer) clearInterval(timer);
    try { server.close(); } catch {}
    try { compatSrv?.close(); } catch {}
    for (const jobId of running.keys()) stopRun(jobId, "定时后台退出，任务被中断");
    // The state file still names this daemon meanwhile, so the next one waits for it.
    for (let i = 0; running.size && i < 70; i++) await new Promise((r) => setTimeout(r, 50));
    if (stateFile) try {
      const cur = readJsonSafe(stateFile, null);
      if (cur?.pid === process.pid) fs.unlinkSync(stateFile);
    } catch {}
    if (exitProc) process.exit(0);
  };

  return { port, token, host: `${bindHost}:${port}`, executeJob, tick, close };
}

async function probeSchedHealth(st) {
  const hostStr = String(st.host || "127.0.0.1").replace(/^\[|\]$/g, "");
  if (process.platform !== "win32") {
    const r = await fetch(`http://${st.host || "127.0.0.1"}:${st.port}/health`, { headers: { "x-sched-token": st.token }, signal: AbortSignal.timeout(900) });
    return r.ok;
  }
  for (let i = 0; i < 4; i++) {
    const localPort = 18000 + Math.floor(Math.random() * 9000);
    try {
      const ok = await new Promise((resolve, reject) => {
        const req = http.request({ host: hostStr, port: st.port, path: "/health", method: "GET", localPort, headers: { "x-sched-token": st.token }, timeout: 900 }, (res) => {
          res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300);
        });
        req.on("error", reject);
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.end();
      });
      if (ok) return true;
    } catch (e) {
      if (e?.code === "EADDRINUSE" && i < 3) continue;
      return false;
    }
  }
  return false;
}

/** Is this the pid of a daemon on these files? After a crash the number in the state file may be any program's. */
function isDaemon(pid, stateFile, dataRoot) {
  const r = process.platform === "win32"
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`], { encoding: "utf8", windowsHide: true, timeout: 4000 })
    : spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 4000, env: { ...process.env, LC_ALL: "en_US.UTF-8" } }); // in the C locale it garbles a path in Chinese
  return String(r.stdout || "").replaceAll('"', "").includes(`scheduler-daemon.mjs ${stateFile} ${dataRoot}`);
}

async function hasLiveSibling(stateFile, dataRoot) {
  let pid = 0;
  try {
    const st = JSON.parse(await fsp.readFile(stateFile, "utf8"));
    if (st?.v !== 1 || !st.pid || !st.port || !st.token || st.pid === process.pid) return false;
    process.kill(st.pid, 0);
    pid = Number(st.pid) || 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await probeSchedHealth(st).catch(() => false)) return true;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 150));
    }
  } catch { return false; }
  // It hangs, or is ending its tasks on its way out. Two at work would run each task twice, so wait until it is gone.
  for (const sig of ["SIGTERM", "SIGKILL"]) {
    if (!pid || !isDaemon(pid, stateFile, dataRoot)) return false;
    try { process.kill(pid, sig); } catch { return false; }
    try { fs.utimesSync(`${stateFile}.boot.lock`, new Date(), new Date()); } catch {} // after 8 s another daemon would take the lock
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try { process.kill(pid, 0); } catch { return false; }
    }
  }
  return false;
}

function acquireBootLock(stateFile) {
  const lockFile = `${stateFile}.boot.lock`;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(lockFile); } catch {} };
    } catch (e) {
      if (e?.code !== "EEXIST") return null;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > 8000) fs.unlinkSync(lockFile);
        else return null;
      } catch { return null; }
    }
  }
  return null;
}

const isMainEntry = (() => {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
})();

if (isMainEntry) {
  const rawArgs = process.argv.slice(2);
  const wantDetach = rawArgs.includes("--detach");
  const posArgs = rawArgs.filter((a) => a !== "--detach");
  const [stateFile, dataRoot] = posArgs;
  if (!stateFile || !dataRoot) process.exit(2);
  if (wantDetach) {
    const child = spawn(process.execPath, [process.argv[1], stateFile, dataRoot], {
      detached: true, windowsHide: true, stdio: "ignore",
    });
    child.once("spawn", () => { child.unref(); process.exit(0); });
    child.once("error", () => process.exit(1));
  } else {
    await boot(stateFile, dataRoot);
  }
}

async function boot(stateFile, dataRoot) {
  const releaseLock = acquireBootLock(stateFile);
  if (!releaseLock) process.exit(0);
  try {
    if (await hasLiveSibling(stateFile, dataRoot)) { releaseLock(); process.exit(0); }
    const d = await createSchedulerDaemon({ stateFile, dataRoot });
    releaseLock();
    process.on("SIGTERM", () => d.close(true));
    process.on("SIGINT", () => d.close(true));
  } catch (e) {
    releaseLock();
    throw e;
  }
}
