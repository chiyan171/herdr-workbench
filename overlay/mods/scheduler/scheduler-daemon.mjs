#!/usr/bin/env node
// Persistent Herdr Scheduler Daemon:
// - Single-session execution across Claude, Antigravity (agy), Codex, OpenCode, Pi, and Shell
// - Supports non-contiguous time windows, multi-times, weekdays/monthdays, intervals, one-shot, cron
// - Precheck gate, overlap protection, missed-run grace window, atomic jobs.json & JSONL run history
// - Pull requests that are watched for an agent (pr-watch.mjs)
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
  AGENT_OPTIONS, RUN_STATUS, buildRunSpec, computeNextRuns, extractSessionIdFromOutput, matchesSchedule,
  normalizeJob, parseOnceTimestamp, readVerdict, taskError, validateSchedule,
} from "./schedule-engine.js";
import { psQuote } from "./platform-runtime.js";
import { createPrWatch, sendText } from "./pr-watch.mjs";

const HOME = os.homedir();
const LOCAL_APP = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
const EXTRA_PATH = (process.platform === "win32" ? [
  path.join(process.env.APPDATA || path.join(HOME, "AppData", "Roaming"), "npm"),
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
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)(?::\d+)?$/i;
const MAX_RUNS_PER_JOB = 100;
const MAX_OUTPUTS_PER_JOB = 30;
const MAX_OUTPUT_BYTES = 1024 * 1024; // what the editor still opens whole
const UNDO_MS = 60000; // how long the outputs of a deleted task can come back; the panel offers it for 8 s

/**
 * What to start for a program. On Windows npm installs a CLI as a .cmd file, which only cmd.exe can run, and that would read
 * "&" or "%" in an argument as its own. So what the file starts is started itself.
 */
export function directCommand(bin, args, { platform = process.platform, PATH = CHILD_ENV.PATH } = {}) {
  if (platform !== "win32" || path.extname(bin)) return [bin, args];
  for (const dir of PATH.split(path.delimiter).filter(Boolean)) {
    const exe = path.join(dir, `${bin}.exe`), shim = path.join(dir, `${bin}.cmd`);
    if (fs.existsSync(exe)) return [exe, args];
    if (!fs.existsSync(shim)) continue;
    const inner = /"%(?:~dp0|dp0%)\\?([^"%]+)"\s+%\*/.exec(fs.readFileSync(shim, "utf8"))?.[1];
    if (!inner) throw new Error(`不知道怎么启动 ${shim}。请用 npm 或官方安装程序重新安装 ${bin}`);
    const file = path.join(dir, ...inner.split("\\"));
    return /\.exe$/i.test(file) ? [file, args] : [process.execPath, [file, ...args]];
  }
  return [bin, args];
}

function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    // Without the flush a power cut can leave the new name on an empty file. Node skips it for a string.
    fs.writeFileSync(tmp, Buffer.from(JSON.stringify(obj, null, 2) + "\n"), { flush: true });
    fs.renameSync(tmp, file);
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; } // a full disk is tried again and again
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

export function setLaunchAgentEnabled(enabled, { stateFile, dataRoot, daemonScript }) {
  if (process.platform !== "darwin") throw new Error("LaunchAgent is only supported on macOS");
  const uid = process.getuid?.() ?? 501;
  const domain = `gui/${uid}`;
  laCache = { at: 0, val: null };
  if (!enabled) {
    // Only the next login is changed. To take it out of launchd now would end the daemon, and the tasks it runs.
    fs.rmSync(LAUNCHAGENT_PLIST, { force: true });
    return getLaunchAgentStatus({ force: true });
  }
  fs.mkdirSync(path.dirname(LAUNCHAGENT_PLIST), { recursive: true });
  const xml = buildPlistXml({ nodeBin: process.execPath, daemonScript, stateFile, dataRoot });
  const tmp = `${LAUNCHAGENT_PLIST}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, xml, "utf8");
  fs.renameSync(tmp, LAUNCHAGENT_PLIST);
  // Switched off and on again since the login, launchd still has it, and this daemon may be the one it runs.
  if (spawnSync("launchctl", ["print", `${domain}/${LAUNCHAGENT_LABEL}`], { encoding: "utf8", timeout: 5000 }).stdout?.includes(daemonScript)) return getLaunchAgentStatus({ force: true });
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

/** What the agent answered, out of the JSON its CLI writes. "" when there is none. */
function agentAnswer(stdout) {
  const txt = String(stdout || "").trim();
  // Try single JSON first (Claude / AGY)
  if (txt.startsWith("{") && !txt.includes("\n")) {
    try {
      const obj = JSON.parse(txt);
      const res = obj.result || obj.response || obj.text || obj.message;
      if (typeof res === "string" && res.trim()) return res.trim();
    } catch {}
  }
  // NDJSON parsing for Codex / OpenCode / streamed JSON lines (pick last human assistant text)
  const rawLines = txt.split(/\r?\n/);
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const l = rawLines[i].trim();
    if (!l || l.charCodeAt(0) !== 123) continue;
    try {
      const obj = JSON.parse(l);
      const cand = obj.result || obj.response || obj.part?.text || obj.item?.text || obj.message?.content || obj.text;
      if (typeof cand === "string" && cand.trim()) return cand.trim();
      if (Array.isArray(obj.item?.content)) {
        const t = obj.item.content.map((b) => b?.text || "").filter(Boolean).join(" ").trim();
        if (t) return t;
      }
    } catch {}
  }
  return "";
}

function summarizeOutput(stdout, stderr) {
  const answer = agentAnswer(stdout);
  if (answer) return answer.replace(/\s+/g, " ").slice(0, 320);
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

/** What hc or agent-send.mjs says went wrong. */
function parseError(stderr) {
  try { return JSON.parse(stderr).error ?? {}; } catch { return { message: String(stderr ?? "").trim().slice(0, 200) }; }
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

const APP_NAMES = { "claude-code": "claude", agy: "antigravity", "antigravity-cli": "antigravity" };
/**
 * The terminal of a task: { term } while its agent is in it, {} when it is gone, { away: why } when nobody can tell now. A restart
 * of the core, or a crash, can leave a shell there, which would run the prompt, and a person can start another agent in it.
 */
async function agentTerminal(addr, agent, bin) {
  const r = await runSpawnCapture("hc", ["get", addr, "--json"], { timeoutMs: 15000 });
  let term;
  try { term = JSON.parse(r.stdout); } catch {
    const { kind, message } = parseError(r.stderr);
    return kind === "not_found" ? {} : { away: message || "hc 没有回应" };
  }
  const said = String(term.status?.app ?? "").trim().toLowerCase(), app = APP_NAMES[said] ?? said;
  // A shell says no status. Not every agent does, but one the terminal was started with can't have become a shell.
  const its = AGENT_OPTIONS.some((a) => a.id === app) ? app === agent
    : path.basename(term.argv?.[0] ?? "").replace(/\.(exe|cmd)$/i, "") === bin || (!app && Boolean(term.status));
  return term.state === "live" && its ? { term } : {};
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

/** Holds on to the beginning and the end of a text that may never stop. */
function keepEnds(head, tail) {
  let text = "", left = 0;
  return {
    add(more) {
      text += more;
      if (text.length <= 2 * (head + tail)) return;
      const cut = text.length - head - tail;
      text = text.slice(0, head) + text.slice(head + cut);
      left += cut;
    },
    // An emoji is two units long, and one of them alone is no character.
    text: () => left ? `${text.slice(0, head).replace(/[\ud800-\udbff]$/, "")}\n…（中间省略 ${left} 个字符）…\n${text.slice(head).replace(/^[\udc00-\udfff]/, "")}` : text,
  };
}

function runSpawnCapture(bin, args, { cwd, timeoutMs, onProc, input }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const out = keepEnds(64 * 1024, 448 * 1024), err = keepEnds(0, 192 * 1024);
    let killed = false, done = false;
    let proc;
    try {
      proc = spawn(...directCommand(bin, args), {
        cwd: cwd || HOME,
        env: CHILD_ENV,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: [input == null ? "ignore" : "pipe", "pipe", "pipe"],
      });
      proc.stdin?.on("error", () => {}).end(input); // it may end without reading
    } catch (e) {
      const stderr = /^(E2BIG|ENAMETOOLONG)$/.test(e?.code) ? `内容太长，${bin} 的命令行放不下。请缩短它，或把长的部分放进文件，让它去读` : String(e?.message ?? e);
      return resolve({ code: 127, stdout: "", stderr, timedOut: false, durationMs: 0 });
    }
    onProc?.(proc);
    for (const [stream, into] of [[proc.stdout, out], [proc.stderr, err]]) {
      stream.setEncoding("utf8"); // a Chinese character may come in two chunks
      stream.on("data", (d) => { if (!done) into.add(d); });
    }
    const tm = setTimeout(() => {
      killed = true;
      endGroup(proc);
    }, timeoutMs);
    const finish = (code, errMsg = "") => {
      if (done) return;
      done = true;
      clearTimeout(tm);
      onProc?.(null);
      if (errMsg) err.add(`\n${errMsg}`);
      resolve({ code: code ?? 1, stdout: out.text(), stderr: err.text().trim(), timedOut: killed, durationMs: Date.now() - started });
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

const runsUnasked = (job) => job.yolo || job.agent === "shell" || job.agent === "pi" || Boolean(job.precheck);
const whatRuns = (job) => JSON.stringify([job.agent, job.cwd, job.prompt, job.precheck, job.sessionMode]);
const NEEDS_OK = "这个任务会不经询问直接执行，要用户在「定时任务」面板里看过后开启";

/** A notice of the system's own: it is still in its list when the person comes back. */
export function systemNotice(title, body, platform = process.platform) {
  if (platform === "darwin") {
    return ["osascript", ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", title, body]];
  }
  if (platform !== "win32") return ["notify-send", [title, body]];
  const wn = "Windows.UI.Notifications";
  return ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
    `$m = [${wn}.ToastNotificationManager, ${wn}, ContentType = WindowsRuntime]`,
    `$x = $m::GetTemplateContent([${wn}.ToastTemplateType]::ToastText02)`,
    "$t = $x.GetElementsByTagName('text')",
    `[void]$t.Item(0).AppendChild($x.CreateTextNode(${psQuote(title)}))`,
    `[void]$t.Item(1).AppendChild($x.CreateTextNode(${psQuote(body)}))`,
    // Windows shows it only for a program it knows. PowerShell is one everywhere.
    "$m::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe')"
      + `.Show([${wn}.ToastNotification]::new($x))`,
  ].join("; ")]];
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

const hideSession = ({ agent, sessionId }) => runSpawnCapture("hb", ["hide", `${agent}:${sessionId}`], { timeoutMs: 4000 });

export async function createSchedulerDaemon({
  stateFile,
  dataRoot,
  tickMs = 10000,
  noticeMs = 10000,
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
  const running = new Map(); // jobId -> { proc, startedAt, until, manual, queued: "clock" or "person" when it runs once more after this, cut: why it was ended early }
  let closing = false;
  // For the next daemon, should this one be killed. When it can't be written, the tasks run all the same.
  const runningFile = path.join(dataRoot, "running.json");
  const saveRunning = () => {
    try {
      atomicWriteJson(runningFile, Object.fromEntries([...running].map(([id, { proc, startedAt, until, manual, queued }]) => [id, { pid: proc?.pid ?? 0, start: proc?.start ?? 0, startedAt, until, manual, queued }])));
    } catch {}
  };

  let setAside = null, saveError = ""; // what to tell the person while nothing can be saved: a full disk
  const saveJobs = () => {
    try {
      // Something else damaged the file after it was read. The tasks are all here, so its text is kept beside them.
      try { readJobsFile(jobsFile); }
      catch { const aside = `${jobsFile}.damaged-${Date.now()}`; fs.renameSync(jobsFile, aside); setAside = aside; }
      atomicWriteJson(jobsFile, { v: 1, updatedAt: Date.now(), jobs });
      saveError = "";
    } catch (e) {
      saveError = `任务存不了盘（${e?.code ?? e?.message ?? e}），到点的任务先不执行。请清出磁盘空间，或检查 ${dataRoot} 能不能写；好了会自动恢复。`;
      throw e;
    }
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
      const kept = new Set(fs.existsSync(outputDir(jobId)) ? fs.readdirSync(outputDir(jobId)) : []);
      return lines.slice(-limit).reverse().map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
        .map((r) => ({ ...r, output: kept.has(r.output) ? path.join(outputDir(jobId), r.output) : null }));
    } catch { return []; }
  }

  const outputDir = (jobId) => path.join(dataRoot, "outputs", path.basename(runLogFile(jobId), ".jsonl"));
  const purges = new Map();
  const outputTrash = (jobId) => path.join(dataRoot, "trash", `${path.basename(runLogFile(jobId), ".jsonl")}.outputs`);

  /** Keeps all a run wrote in a file of its own that only this user can read, and names it in the record. */
  function saveOutput(job, rec, res) {
    const answer = agentAnswer(res.stdout);
    const text = [
      `任务：${job.name}`,
      `结束：${new Date(rec.ts).toLocaleString()}，用时 ${(rec.durationMs / 1000).toFixed(1)} 秒`,
      `结果：${RUN_STATUS[rec.status].label}（${rec.summary}）`,
      ...[["Agent 的回答", answer], [res.screen ? "终端内容" : "标准输出", res.stdout], ["错误输出", res.stderr]]
        .filter(([, body]) => body?.trim()).map(([head, body]) => `\n──── ${head} ────\n${body.trimEnd()}`),
    ].join("\n");
    const whole = Buffer.from(text), over = whole.length - MAX_OUTPUT_BYTES + 200;
    const edge = (at) => { while ((whole[at] & 0xc0) === 0x80) at--; return at; }; // where a character begins
    const cutAt = edge(MAX_OUTPUT_BYTES / 4), goesOn = edge(cutAt + over);
    const data = whole.length <= MAX_OUTPUT_BYTES ? whole
      : Buffer.concat([whole.subarray(0, cutAt), Buffer.from(`\n…（中间省略 ${goesOn - cutAt} 字节）…\n`), whole.subarray(goesOn)]);
    const d = new Date(rec.ts), two = (n) => String(n).padStart(2, "0");
    const name = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}.${two(d.getMinutes())}.${two(d.getSeconds())}-${crypto.randomBytes(2).toString("hex")}.txt`;
    try {
      const dir = outputDir(job.id);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, name), data, { mode: 0o600 });
      rec.output = name;
      const others = fs.readdirSync(dir).filter((n) => n !== name).sort();
      for (const old of others.slice(0, Math.max(0, others.length + 1 - MAX_OUTPUTS_PER_JOB))) fs.rmSync(path.join(dir, old), { force: true });
    } catch (e) { rec.summary += `（完整输出没能保存：${e?.code ?? e}）`; }
  }

  // One file a notice. The open window takes it (main.js), or after a while the system shows it: whoever deletes the file.
  const noticeDir = path.join(dataRoot, "notices");
  function passOn(name) {
    const file = path.join(noticeDir, name);
    let notice;
    try { notice = JSON.parse(fs.readFileSync(file, "utf8")); fs.unlinkSync(file); } catch { return; }
    // Its reason may quote the output, which is nothing for a lock screen.
    const [bin, args] = systemNotice(notice.title, `打开 Herdr 的「定时任务」，查看原因${notice.output ? "和完整输出" : ""}。`);
    spawn(bin, args, { env: CHILD_ENV, windowsHide: true, stdio: "ignore" }).on("error", () => {});
  }
  function notify(title, body, output = null) {
    const name = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`;
    atomicWriteJson(path.join(noticeDir, name), { title: title.replace(/[\x00-\x1f]/g, " "), body, output });
    setTimeout(passOn, noticeMs, name).unref();
  }
  const tell = (job, rec) => notify(`定时任务${RUN_STATUS[rec.status].label}：${job.name}`, rec.summary, rec.output ? path.join(outputDir(job.id), rec.output) : null);

  const prWatch = createPrWatch({
    dataRoot, run: runSpawnCapture, write: atomicWriteJson,
    notice: (title, body) => { try { notify(title, body); } catch {} },
    restarting: (address) => Boolean(readActiveRestartLock(dataRoot, address)),
  });

  /** Notes how a run ended, at its task and in the history, and tells the person of a bad end. `quiet`: they ended it. */
  function recordRun(jobId, rec, { quiet = false } = {}) {
    const job = jobs.find((j) => j.id === jobId);
    if (job) {
      // One that goes on failing says so again after 6 h, one that fails now and then after 30 min.
      const wait = RUN_STATUS[job.lastStatus]?.bad ? 6 * 3600000 : 1800000;
      if (!quiet && RUN_STATUS[rec.status].bad && (rec.manual || job.schedule.mode === "once" || !(Math.abs(rec.ts - job.noticedAt) < wait))) {
        if (!rec.manual) job.noticedAt = rec.ts;
        try { tell(job, rec); } catch {}
      }
      job.lastRunAt = rec.ts; job.lastStatus = rec.status; job.lastSummary = rec.summary; job.lastDurationMs = rec.durationMs;
      try { saveJobs(); } catch {} // the next tick tries again
    }
    if (job || damaged) appendRun(jobId, rec);
  }

  function endRun(jobId) {
    const { queued } = running.get(jobId), job = jobs.find((j) => j.id === jobId);
    running.delete(jobId);
    saveRunning();
    // An agent may have changed it meanwhile to something the person has not seen, or the person switched it off.
    if (queued && !job?.needsOk && (job?.enabled || queued === "person")) setImmediate(() => { executeJob(jobId, { manual: queued === "person" }).catch(() => {}); });
  }

  const nextToo = (queued) => queued ? "。排在它后面的那一次也没有执行" : "";

  /** A run an earlier daemon started and did not see the end of: it was killed or it crashed. */
  async function takeOver(jobId, { pid, start, startedAt, until, manual, queued = false }) {
    const proc = { pid, start, leftOver: true, exitCode: null, signalCode: null };
    const rs = { proc, startedAt, until, manual, queued, cut: "" };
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
    try {
      const job = jobs.find((j) => j.id === jobId);
      if (job) job.runCount += 1;
      recordRun(jobId, {
        ts: watched ? Date.now() : startedAt, status, durationMs: watched ? Date.now() - startedAt : 0, manual, sessionId: job?.sessionId,
        summary: rs.cut || (status === "timeout" ? "超过时限，已停止" : `执行途中定时后台意外退出，没收到结果${watched ? "" : nextToo(queued)}`),
      }, { quiet: Boolean(rs.cut) && !closing });
    } finally { if (watched) endRun(jobId); } // also when the disk is full, or the task counts as running for good
  }

  /** Ends the run of a task: nothing more of it starts. */
  function stopRun(jobId, why) {
    const rs = running.get(jobId);
    if (!rs) return;
    rs.queued = false;
    rs.cut = why;
    endGroup(rs.proc);
  }

  /** One turn of the agent in a live terminal, from the look before the prompt to the end of its work. */
  async function runLive(job, runState, runCommand) {
    const started = Date.now(), limit = job.timeoutSec * 1000, inTime = `${+(job.timeoutSec / 60).toFixed(1)} 分钟`;
    const queue = job.overlapPolicy === "queue" || job.schedule.mode === "once"; // a one-time task has no next time
    const bin = job.agent === "antigravity" ? "agy" : job.agent, cwd = job.cwd || HOME;
    const hc = (...args) => runCommand("hc", args, { cwd, timeoutMs: 90000 });
    const ended = (status, summary, screen = "") => ({ status, summary, code: status === "ok" || status === "sent" ? 0 : 1, screen: Boolean(screen), stdout: screen, stderr: "", timedOut: false, durationMs: Date.now() - started });
    let addr = job.liveTerminal, sent = null, missed = 0;

    while (!sent) {
      if (runState.cut) return ended("interrupted", "");
      const lock = addr ? readActiveRestartLock(dataRoot, addr) : null;
      let { term, away } = addr && !lock ? await agentTerminal(addr, job.agent, bin) : {};
      // The core may be restarting. A second agent beside the first is worse than a late prompt or none.
      if (away) {
        if (queue ? Date.now() - started > limit : ++missed >= 5) return ended("error", `没有发送。连不上终端 ${addr}：${away}`);
        await pause(1000);
        continue;
      }
      if (term?.status?.state === "blocked") return ended("blocked", `没有发送。终端 ${addr} 里的 Agent 在等你确认，请先去处理`);
      let busy = lock ? "正在重启" : term?.status?.state === "working" ? "还在忙" : "";
      if (!busy) {
        if (!term) {
          ({ addr, term, away } = await startAgent(job, bin, runState));
          if (!addr) return ended("error", `没能打开终端运行 ${bin}。请确认 hc 和 ${bin} 能用`);
        }
        if (runState.cut) return ended("interrupted", "");
        // The agent may have quit since that look, so agent-send.mjs looks again. One that never says a status is known by its program.
        const res = term && await sendText(runCommand, dataRoot, "idle,done,error,none", addr, job.prompt);
        if (res?.code === 0) { try { sent = JSON.parse(res.stdout); } catch { sent = {}; } break; }
        if (runState.cut) return ended("interrupted", "");
        const { kind, message, said } = parseError(res?.stderr);
        if (kind === "status_mismatch" && / is working$/.test(message)) busy = "还在忙";
        else {
          return ended("error", away ? `没有发送。连不上终端 ${addr}：${away}`
            : !term ? `没有发送。终端 ${addr} 里的 Agent 已退出，请先看它`
              : `终端 ${addr}：${said ?? `不确定 Agent 有没有收到，请先看它。${message ?? ""}`}`);
        }
      }
      if (!queue) return ended("skipped_overlap", `终端 ${addr} 里的 Agent ${busy}，这次没有发送`);
      if (Date.now() - started > limit) return ended("timeout", `没有发送。等了 ${inTime}，终端 ${addr} 里的 Agent ${busy}`);
      await hc("wait", "--json", "--timeout", "30", addr);
      await pause(500);
    }

    const sentAt = Date.now();
    let end = sent.started == null ? ["sent", `已送到终端 ${addr}。这个 Agent 不报告进度，结果请到终端里看`] : null, reached = true;
    while (!end && !runState.cut) {
      // Asked once more when the time is up: this computer may have slept past the end of the turn, also during the last question.
      const asked = Date.now(), left = Math.max(1000, sentAt + limit - asked);
      const res = await hc("wait", "--json", "--timeout", String(Math.ceil(Math.min(left, 60000) / 1000)), addr);
      let now = null;
      try { now = JSON.parse(res.stdout); } catch {}
      reached = Boolean(now);
      // Without an answer the core restarts, or the machine is away. The terminal may well be there afterwards.
      if (!now && parseError(res.stderr).kind === "not_found") end = ["error", `终端 ${addr} 已经关掉，没等到结果`];
      else if (now?.reason === "exit") end = ["error", `终端 ${addr} 里的 Agent 退出了${now.exit_code == null ? "" : `（exit ${now.exit_code}）`}，没等到结果`];
      else if (now && now.status !== "working" && now.turn > sent.turn) {
        end = now.status === "blocked" ? ["blocked", `终端 ${addr} 里的 Agent 在等你确认，请去处理`]
          : now.status === "error" ? ["error", `终端 ${addr} 里的 Agent 报告出错`] : ["ok", `终端 ${addr} 里的 Agent 已做完`];
      } else if (now && now.status !== "working" && asked - sentAt > 30000) end = ["error", `已送到终端 ${addr}，但 Agent 没有开始，请去看看`];
      else if (asked - sentAt >= limit) end = ["timeout", reached ? `${inTime}内没做完，终端 ${addr} 里的 Agent 还在继续` : `连不上终端 ${addr}，不知道有没有做完`];
      else if (now?.status !== "working") await pause(500);
    }
    // From here on nothing may be stopped any more, so not with runCommand.
    const after = (...args) => runSpawnCapture("hc", args, { cwd, timeoutMs: 15000 });
    if (!end) {
      if (closing) runState.cut = `定时后台退出，没等到结果。终端 ${addr} 里的 Agent 可能还在继续`;
      else if ((await agentTerminal(addr, job.agent, bin)).term?.status?.state === "working" && !(await after("interrupt", "--json", "--timeout", "5", addr)).stdout.includes('"stopped"')) {
        runState.cut = `不再等待。终端 ${addr} 里的 Agent 没停下来，请到那里停止`;
      }
    }
    const screen = closing ? "" : (await after("read", "--lines", "500", addr)).stdout.trimEnd();
    return ended(...(end ?? ["interrupted", ""]), screen);
  }

  /** The agent of a task in a new terminal, once it is ready. */
  async function startAgent(job, bin, runState) {
    const safeName = `sched-${job.id.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24) || "task"}`;
    let st, addr = null, at = {};
    for (const name of [["--name", safeName], []]) { // a shell left in the old terminal still has the name
      // Not one that can be stopped: the address of what it opened would be lost.
      st = await runSpawnCapture("hc", ["run", "--bg", "--json", "--no-parent", "--no-notify", "--cwd", job.cwd || HOME, ...name, "--", bin], { timeoutMs: 30000 });
      if (!`${st.stdout}${st.stderr}`.includes("name_taken")) break;
    }
    if (st.code === 0) {
      try { const o = JSON.parse(st.stdout); addr = o?.address || o?.id || st.stdout.trim(); } catch { addr = st.stdout.trim(); }
      runState.learn({ liveTerminal: addr || null });
      // Up to 10 s for it to be ready. One that never says so gets the prompt then.
      for (let i = 0; addr && !runState.cut && (i < 3 || (at.term && !at.term.status && i < 20)); i++) {
        await pause(500);
        at = await agentTerminal(addr, job.agent, bin);
      }
    }
    return { addr, ...at };
  }

  async function executeJob(jobId, { manual = false } = {}) {
    const saved = jobs.find((j) => j.id === jobId);
    if (!saved) return { ok: false, error: "Job not found" };
    if (closing) return { ok: false, error: "定时后台正在退出" };
    const job = { ...saved }; // the run goes on with this, whatever is changed meanwhile

    if (running.has(jobId)) {
      if (job.overlapPolicy === "queue" && !running.get(jobId).queued) {
        running.get(jobId).queued = manual ? "person" : "clock";
        saveRunning();
        return { ok: true, status: "queued" };
      }
      const rec = { ts: Date.now(), status: "skipped_overlap", durationMs: 0, manual, sessionId: job.sessionId, summary: "上一轮仍在运行，已跳过并发重叠" };
      appendRun(jobId, rec);
      return { ok: true, status: "skipped_overlap" };
    }

    const runState = {
      proc: null, startedAt: Date.now(), until: 0, manual, queued: false, cut: "",
      rebound: false, // the task was given another agent or conversation: what this run learns of its own is not for it
      learn(what) {
        Object.assign(job, what);
        const now = jobs.find((j) => j.id === jobId);
        if (now && !runState.rebound) Object.assign(now, what);
      },
    };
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

      if (job.sessionMode === "single-session") {
        const full = job.maxTurnsPerSession > 0 && job.turnsInSession >= job.maxTurnsPerSession;
        // Claude takes a new id only once, also when nothing came of that run. This one failed, or was cut off.
        const used = job.agent === "claude" && !job.sessionInitialized;
        if (job.sessionId && (full || used)) {
          await hideSession(job); // so the list stays clean
          runState.learn({ sessionId: null, sessionInitialized: false, turnsInSession: 0 });
        }
        // Pre-allocate deterministic UUID for Claude / Pi first run
        if (!job.sessionId && (job.agent === "claude" || job.agent === "pi")) {
          runState.learn({ sessionId: crypto.randomUUID(), sessionInitialized: false });
          try { saveJobs(); } catch {}
        }
      }

      let res;
      if (job.sessionMode === "live-terminal" && job.agent !== "shell") {
        res = await runLive(job, runState, runCommand);
        if (res.status === "skipped_overlap") {
          appendRun(jobId, { ts: Date.now(), status: res.status, durationMs: 0, manual, sessionId: job.sessionId, summary: res.summary });
          return { ok: true, status: res.status };
        }
      } else {
        const spec = buildRunSpec(job);
        res = await runCommand(spec.bin, spec.args, { cwd: job.cwd || HOME, timeoutMs: (job.timeoutSec || 600) * 1000, input: spec.input });
        if (spec.captureSession && res.code === 0) {
          const sessionId = extractSessionIdFromOutput(job.agent, res.stdout, res.stderr) ?? job.sessionId;
          if (sessionId) runState.learn({ sessionId, sessionInitialized: true, turnsInSession: job.turnsInSession + 1 });
        }
      }

      // Re-fetch after async execution (job may have been edited or deleted while running)
      const latestJob = jobs.find((j) => j.id === jobId);
      const said = readVerdict(job.agent, res.stdout, res.stderr), denied = job.yolo ? [] : said.denied;
      const status = runState.cut ? "interrupted" : res.status ?? (res.timedOut ? "timeout" : res.code !== 0 || said.failed ? "error" : denied.length ? "denied" : "ok");
      const summary = runState.cut || res.summary
        || (denied.length ? `没有权限，被拒绝：${denied.join("、")}。` : "") + (summarizeOutput(res.stdout, res.stderr) || (status === "ok" ? "执行完成" : `exit ${res.code}`));
      if (!latestJob) {
        return { ok: false, status: "deleted" };
      }
      const rec = {
        ts: Date.now(),
        status,
        code: res.code,
        durationMs: res.durationMs,
        manual,
        sessionId: job.sessionId,
        summary,
      };
      latestJob.runCount = (latestJob.runCount || 0) + 1;
      if (onceDue(latestJob, runState.startedAt) && (status === "ok" || status === "sent")) latestJob.enabled = false;
      if (res.stdout || res.stderr) saveOutput(latestJob, rec, res);
      recordRun(jobId, rec, { quiet: Boolean(runState.cut) && !closing });
      return { ok: status === "ok", status, record: rec };
    } finally {
      endRun(jobId);
    }
  }

  const held = new Set(); // one-time tasks whose time came while they ran by hand

  /** What the clock asks of a task now: "run", "missed" (a one-time task that will not run any more) or "". */
  function dueNow(job, now, curSlot) {
    const oldest = Math.max(job.lastTriggeredSlot + 1, Math.floor((job.updatedAt || job.createdAt || now) / 60000), curSlot - job.missedRunGraceMinutes);
    if (job.schedule?.mode === "once") {
      const at = Math.floor(parseOnceTimestamp(job.schedule.at) / 60000);
      if (!(at <= curSlot) || at <= job.lastTriggeredSlot) { held.delete(job.id); return ""; }
      if (running.has(job.id)) { held.add(job.id); return ""; } // right after that
      return held.delete(job.id) || at === curSlot || at >= oldest ? "run" : "missed";
    }
    if (matchesSchedule(job.schedule, new Date(curSlot * 60000))) return "run";
    // Missed-run grace window after Mac sleep/wake or a daemon restart (armed floor prevents misfire after pause/edit while supporting first/once runs)
    for (let s = curSlot - 1; s >= oldest; s--) if (matchesSchedule(job.schedule, new Date(s * 60000))) return "run";
    return "";
  }

  /** Two daemons that both found the lock of one that was killed can both start. The state file names the last of them; it alone goes on. */
  function replaced() {
    const other = stateFile && readJsonSafe(stateFile, null)?.pid;
    if (!other || other === process.pid) return false;
    try { process.kill(other, 0); } catch (e) { if (e.code !== "EPERM") return false; }
    return true;
  }

  function tick() {
    if (closing) return;
    if (replaced()) { close(true); return; }
    try { prWatch.tick(); } catch {}
    if (damaged) loadJobs();
    const now = Date.now();
    const curSlot = Math.floor(now / 60000);
    const due = [];
    let mended = false; // kept at once: the next daemon may start after a time that is still to come
    for (const job of jobs) {
      // Left by a clock that was ahead: the task would wait until then. A few minutes are one that was set right, and no reason to run twice.
      if (job.lastTriggeredSlot > curSlot + 5) { job.lastTriggeredSlot = curSlot - 1; mended = true; }
      if (job.updatedAt > now) { job.updatedAt = now; mended = true; }
      if (!job.enabled || job.lastTriggeredSlot >= curSlot) continue;
      let what = "";
      try { what = dueNow(job, now, curSlot); } catch {} // the panel says what is wrong with its times
      if (what) due.push({ job, what, before: job.lastTriggeredSlot });
    }
    if (!due.length && !mended && !saveError) return;
    for (const { job } of due) job.lastTriggeredSlot = curSlot;
    // Noted before they start: a crash in between must not run them again.
    try { saveJobs(); } catch {
      for (const { job, before } of due) job.lastTriggeredSlot = before;
      return;
    }
    for (const { job, what } of due) {
      if (what === "run") executeJob(job.id, { manual: false }).catch(() => {});
      else try {
        recordRun(job.id, { ts: now, status: "missed", durationMs: 0, manual: false, sessionId: job.sessionId, summary: `${String(job.schedule.at).replace("T", " ")} 已经过了，没有执行：那时电脑睡着、后台没开，或任务没开启。要执行就点「立即运行」，或改一个新时间` });
      } catch {}
    }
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
    const scheduleError = validateSchedule(j.schedule), nextRuns = j.enabled ? computeNextRuns(j.schedule, Date.now(), 5) : [];
    return { ...j, running: running.has(j.id), nextRuns, nextRunAt: nextRuns[0] ?? null, ...(scheduleError && { scheduleError }) };
  };

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      if (res.writableEnded) return;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    // A web page whose own name was made to point here.
    if (!LOOPBACK_HOST_RE.test(req.headers.host || "127.0.0.1")) return send(403, { error: "forbidden host" });
    if (req.headers["x-sched-token"] !== token) return send(401, { error: "Unauthorized" });
    try {
      const u = new URL(req.url, "http://127.0.0.1");
      if (damaged) loadJobs();
      if (req.method === "GET" && u.pathname === "/health") {
        return send(200, { ok: true, pid: process.pid, jobs: jobs.length, running: running.size, launchAgent: getLaunchAgentStatus(), ...(damaged && { error: damaged }) });
      }
      if (req.method === "GET" && u.pathname === "/watches") return send(200, { ok: true, watches: prWatch.list(), damaged: prWatch.damaged() });
      if (damaged && /^\/jobs(\/|$)/.test(u.pathname)) return send(409, { error: damaged });
      if (req.method === "GET" && u.pathname === "/jobs") {
        return send(200, { ok: true, jobs: jobs.map(enrichJob), launchAgent: getLaunchAgentStatus(), ...(setAside && { setAside }), ...(saveError && { saveError }) });
      }
      if (req.method === "GET" && u.pathname === "/launchagent") {
        return send(200, { ok: true, launchAgent: getLaunchAgentStatus() });
      }
      const body = req.method === "POST" ? await readJsonBody(req) : {};
      const was = JSON.stringify(jobs), keep = () => { try { saveJobs(); } catch (e) { jobs = JSON.parse(was); throw e; } }; // a change that is refused is not made
      if (req.method === "POST" && u.pathname === "/shutdown") {
        send(200, { ok: true });
        setTimeout(() => close(true), 10);
        return;
      }
      if (req.method === "POST" && u.pathname === "/launchagent") {
        const status = setLaunchAgentEnabled(Boolean(body.enabled), { stateFile, dataRoot, daemonScript });
        return send(200, { ok: true, launchAgent: status });
      }
      if (req.method === "POST" && u.pathname === "/watches/save") return send(200, { ok: true, watch: await prWatch.save(body) });
      if (req.method === "POST" && u.pathname === "/watches/resume") return send(200, { ok: true, watch: prWatch.resume(body.id) });
      if (req.method === "POST" && u.pathname === "/watches/stop") {
        prWatch.stop(body.id);
        return send(200, { ok: true });
      }
      if (req.method === "POST" && u.pathname === "/jobs/save") {
        const { by, ...patch } = body;
        // shortcut: whoever reads the token can leave `by` out, and every program of this user can; go when the panel can prove that it is the panel.
        const err = (by === "cli" && taskError(patch)) || validateSchedule(patch.schedule);
        if (err) return send(400, { error: err });
        if (!String(patch.prompt ?? "").trim()) return send(400, { error: "Prompt 不能为空" });
        const idx = jobs.findIndex((j) => j.id === body.id);
        const existing = idx >= 0 ? jobs[idx] : null;
        if (!existing) patch.yolo ??= false; // a stored task without the field is from when it was always on
        if (patch.sessionBindMode === "existing" && typeof patch.sessionId === "string" && patch.sessionId.trim()) {
          const trimmedSid = patch.sessionId.trim();
          patch.sessionId = trimmedSid;
          if (existing?.sessionId !== trimmedSid) patch.turnsInSession = 0; // or the limit of turns drops the chosen one at once
          // Preserve sessionInitialized=false if keeping an uninitialized pre-allocated UUID! Picked in the list, it is there.
          patch.sessionInitialized = existing?.sessionBindMode === "existing" && existing.sessionId === trimmedSid
            ? Boolean(existing.sessionInitialized)
            : true;
        } else if (patch.sessionBindMode === "new" && patch.sessionId === null) {
          patch.sessionId = null;
          patch.sessionInitialized = false;
          patch.turnsInSession = 0;
        }
        // A conversation is with one agent.
        const otherAgent = Boolean(existing && patch.agent && patch.agent !== existing.agent);
        if (otherAgent && !("sessionId" in patch)) Object.assign(patch, { sessionBindMode: "new", sessionId: null, sessionInitialized: false, turnsInSession: 0 });
        if (otherAgent) patch.liveTerminal ??= null;
        // Its run switched it off, not the person, so a new time switches it on again.
        if (existing && !existing.enabled && ["ok", "sent"].includes(existing.lastStatus) && onceDue(existing, existing.lastRunAt - existing.lastDurationMs)
          && JSON.stringify(patch.schedule) !== JSON.stringify(existing.schedule)) patch.enabled ??= true;
        const merged = normalizeJob({ ...(existing || {}), ...patch, id: existing?.id || body.id, updatedAt: Date.now() });
        // What an agent writes never runs without the person: it asks for permission as it runs, or waits to be switched on.
        if (by === "cli") {
          merged.needsOk = runsUnasked(merged) && (!existing || existing.needsOk || whatRuns(existing) !== whatRuns(merged));
          if (merged.needsOk) merged.enabled = false;
        } else if (merged.enabled) merged.needsOk = false;
        if (running.has(merged.id) && (otherAgent || merged.sessionId !== existing?.sessionId)) running.get(merged.id).rebound = true;
        if (idx >= 0) jobs[idx] = merged;
        else jobs.unshift(merged);
        keep();
        return send(200, { ok: true, job: enrichJob(merged) });
      }
      if (req.method === "POST" && u.pathname === "/jobs/toggle") {
        const job = jobs.find((j) => j.id === body.id);
        if (!job) return send(404, { error: "Job not found" });
        const enabled = typeof body.enabled === "boolean" ? body.enabled : !job.enabled;
        if (enabled && job.needsOk && body.by === "cli") return send(409, { error: NEEDS_OK });
        job.enabled = enabled;
        if (enabled) job.needsOk = false;
        job.updatedAt = Date.now();
        keep();
        return send(200, { ok: true, job: enrichJob(job) });
      }
      if (req.method === "POST" && u.pathname === "/jobs/delete") {
        const idx = jobs.findIndex((j) => j.id === body.id);
        if (idx < 0) return send(404, { error: "Job not found" });
        const removed = jobs[idx];
        stopRun(body.id, "已手动停止");
        jobs.splice(idx, 1);
        keep();
        try {
          const gone = outputTrash(body.id);
          fs.rmSync(gone, { recursive: true, force: true });
          if (fs.existsSync(outputDir(body.id))) {
            fs.mkdirSync(path.dirname(gone), { recursive: true });
            fs.renameSync(outputDir(body.id), gone);
            clearTimeout(purges.get(body.id)); // deleted, undone and deleted again
            purges.set(body.id, setTimeout(() => fs.rm(gone, { recursive: true, force: true }, () => {}), UNDO_MS).unref());
          }
        } catch {}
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
        if (body.by === "cli") return send(403, { error: "只有用户能在「定时任务」面板里撤销删除" });
        const job = body?.job ? normalizeJob({ ...body.job, updatedAt: Date.now() }) : null;
        if (!job) return send(400, { error: "Missing job payload" });
        if (!jobs.some((j) => j.id === job.id)) {
          jobs.unshift(job);
          keep();
        }
        try {
          if (!fs.existsSync(outputDir(job.id))) fs.renameSync(outputTrash(job.id), outputDir(job.id));
        } catch {}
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
        if (job.sessionId && body.hideOld !== false) hideSession(job);
        if (running.has(job.id)) running.get(job.id).rebound = true;
        job.sessionId = null;
        job.sessionInitialized = false;
        job.liveTerminal = null;
        job.turnsInSession = 0;
        job.updatedAt = Date.now();
        keep();
        return send(200, { ok: true, job: enrichJob(job) });
      }
      if (req.method === "POST" && u.pathname === "/jobs/run") {
        const job = jobs.find((j) => j.id === body.id);
        if (!job) return send(404, { error: "Job not found" });
        if (job.needsOk && body.by === "cli") return send(409, { error: NEEDS_OK });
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

  // Left by an earlier daemon: notices nobody has seen, and outputs of tasks that were deleted.
  fs.mkdirSync(noticeDir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(noticeDir)) if (name.endsWith(".json")) setTimeout(passOn, noticeMs, name).unref();
  for (const name of fs.existsSync(path.join(dataRoot, "trash")) ? fs.readdirSync(path.join(dataRoot, "trash")) : []) {
    if (name.endsWith(".outputs")) fs.rm(path.join(dataRoot, "trash", name), { recursive: true, force: true }, () => {});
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
    for (const [jobId, { queued }] of running) stopRun(jobId, `定时后台退出，任务被中断${nextToo(queued)}`);
    await prWatch.close();
    // The state file still names this daemon meanwhile, so the next one waits for it.
    for (let i = 0; running.size && i < 70; i++) await new Promise((r) => setTimeout(r, 50));
    if (stateFile) try {
      const cur = readJsonSafe(stateFile, null);
      if (cur?.pid === process.pid) fs.unlinkSync(stateFile);
    } catch {}
    if (exitProc) process.exit(0);
  };

  return { port, token, host: `${bindHost}:${port}`, executeJob, tick, watchesIdle: prWatch.idle, close };
}

async function probeSchedHealth(st, ms = 900) {
  const hostStr = String(st.host || "127.0.0.1").replace(/^\[|\]$/g, "");
  if (process.platform !== "win32") {
    const r = await fetch(`http://${st.host || "127.0.0.1"}:${st.port}/health`, { headers: { "x-sched-token": st.token }, signal: AbortSignal.timeout(ms) });
    return r.ok;
  }
  for (let i = 0; i < 4; i++) {
    const localPort = 18000 + Math.floor(Math.random() * 9000);
    try {
      const ok = await new Promise((resolve, reject) => {
        const req = http.request({ host: hostStr, port: st.port, path: "/health", method: "GET", localPort, headers: { "x-sched-token": st.token }, timeout: ms }, (res) => {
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

async function hasLiveSibling(stateFile, dataRoot, patience = 8000) {
  let st;
  try { st = JSON.parse(await fsp.readFile(stateFile, "utf8")); } catch { return false; }
  if (st?.v !== 1 || !st.pid || !st.port || !st.token || st.pid === process.pid) return false;
  const pid = Number(st.pid) || 0, there = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const holdLock = () => { try { fs.utimesSync(`${stateFile}.boot.lock`, new Date(), new Date()); } catch {} }; // after 8 s another daemon would take it
  if (!pid || !there()) return false;
  if (await probeSchedHealth(st).catch(() => false)) return true;
  if (!isDaemon(pid, stateFile, dataRoot)) return false;
  // It is busy, ends its tasks on its way out, or hangs. Two at work would run each task twice, and to end one ends its tasks.
  for (const end = Date.now() + patience; Date.now() < end; await pause(150)) {
    holdLock();
    if (!there()) return false;
    if (await probeSchedHealth(st, 3000).catch(() => false)) return true;
  }
  for (const sig of ["SIGTERM", "SIGKILL"]) {
    if (!isDaemon(pid, stateFile, dataRoot)) return false;
    try { process.kill(pid, sig); } catch { return false; }
    holdLock();
    for (let i = 0; i < 40; i++) {
      await pause(100);
      if (!there()) return false;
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
