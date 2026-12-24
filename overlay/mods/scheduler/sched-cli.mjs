#!/usr/bin/env node
// CLI for Herdr Scheduler (usable by humans and AI agents).
// Usage: node sched-cli.mjs <list|health|launchagent on|off|status|save [file]|run <id>|runs <id>|reset-session <id>|toggle <id>|remove <id>|watches|watch <json>|unwatch <id>>

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { AGENT_OPTIONS, SESSION_MODES } from "./schedule-engine.js";
import { getLaunchAgentStatus, setLaunchAgentEnabled } from "./scheduler-daemon.mjs";

const APP_HOME = process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config/herdr-app");
const DATA_ROOT = path.join(APP_HOME, "data/scheduler");
const STATE_FILE = path.join(DATA_ROOT, "daemon.json");
const DAEMON_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "scheduler-daemon.mjs");

const daemonBase = (st) => `http://${st?.host || "127.0.0.1"}:${st?.port}`;

async function readLive() {
  try {
    const st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (st?.v !== 1 || !st.port || !st.token) return null;
    const r = await fetch(`${daemonBase(st)}/health`, { headers: { "x-sched-token": st.token }, signal: AbortSignal.timeout(1000) });
    return r.ok ? st : null;
  } catch { return null; }
}

async function ensureDaemon() {
  let st = await readLive();
  if (st) return st;
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  const child = spawn(process.execPath, [DAEMON_SCRIPT, STATE_FILE, DATA_ROOT], { detached: true, windowsHide: true, stdio: "ignore" });
  child.unref();
  for (const end = Date.now() + 20000; Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, 80));
    st = await readLive();
    if (st) return st;
  }
  throw new Error("scheduler-daemon failed to start");
}

async function api(method, ep, body = null) {
  const st = await ensureDaemon();
  // Not fetch: it stops waiting for an answer after 5 minutes, and a run may take longer.
  const r = await new Promise((resolve, reject) => {
    http.request(`${daemonBase(st)}${ep}`, { method, headers: { "Content-Type": "application/json", "x-sched-token": st.token } }, resolve)
      .on("error", reject).end(body === null ? undefined : JSON.stringify({ ...body, by: "cli" }));
  });
  let d = {};
  try { d = JSON.parse(await text(r)); } catch {}
  if (r.statusCode !== 200) throw new Error(d?.error || `HTTP ${r.statusCode}`);
  return d;
}

const FIELDS = ["id", "name", "prompt", "agent", "model", "reasoningEffort", "cwd", "schedule", "sessionMode", "maxTurnsPerSession", "precheck", "timeoutSec", "overlapPolicy", "missedRunGraceMinutes", "enabled", "yolo"];
const ONE_OF = { agent: AGENT_OPTIONS.map((a) => a.id), sessionMode: SESSION_MODES.map((m) => m.id), overlapPolicy: ["skip", "queue"] };
/** A task as an agent wrote it. The daemon puts something usual in the place of what it does not know; here that is an error. */
function readTask(json) {
  let task;
  try { task = JSON.parse(json); } catch (e) { throw new Error(`任务不是有效的 JSON：${e.message}`); }
  if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error("任务要写成一个 JSON 对象");
  const unknown = Object.keys(task).filter((k) => !FIELDS.includes(k));
  if (unknown.length) throw new Error(`不认识的字段：${unknown.join(", ")}。可用：${FIELDS.join(", ")}`);
  for (const [k, allowed] of Object.entries(ONE_OF)) if (k in task && !allowed.includes(task[k])) throw new Error(`${k} 只能是 ${allowed.join(", ")}`);
  for (const [k, min, max] of [["timeoutSec", 30, 86400], ["missedRunGraceMinutes", 0, 1440]]) {
    if (k in task && !(typeof task[k] === "number" && task[k] >= min && task[k] <= max)) throw new Error(`${k} 要在 ${min} 到 ${max} 之间`);
  }
  if (!task.id) task.cwd ??= process.cwd();
  if ("cwd" in task && !(typeof task.cwd === "string" && path.isAbsolute(task.cwd) && fs.statSync(task.cwd, { throwIfNoEntry: false })?.isDirectory())) throw new Error(`cwd 要写成已有文件夹的绝对路径：${task.cwd}`);
  return task;
}

const [cmd, arg1, arg2] = process.argv.slice(2);
if (cmd === "launchagent") {
  if (arg1 === "on" || arg1 === "enable") {
    const st = setLaunchAgentEnabled(true, { stateFile: STATE_FILE, dataRoot: DATA_ROOT, daemonScript: DAEMON_SCRIPT });
    console.log(JSON.stringify(st, null, 2));
  } else if (arg1 === "off" || arg1 === "disable") {
    const st = setLaunchAgentEnabled(false, { stateFile: STATE_FILE, dataRoot: DATA_ROOT, daemonScript: DAEMON_SCRIPT });
    console.log(JSON.stringify(st, null, 2));
  } else {
    console.log(JSON.stringify(getLaunchAgentStatus(), null, 2));
  }
} else if (cmd === "health") {
  console.log(JSON.stringify(await api("GET", "/health"), null, 2));
} else if (cmd === "list" || !cmd) {
  console.log(JSON.stringify(await api("GET", "/jobs"), null, 2));
} else if (cmd === "save") {
  const { job } = await api("POST", "/jobs/save", readTask(arg1 && arg1 !== "-" ? fs.readFileSync(arg1, "utf8") : await text(process.stdin)));
  console.log(JSON.stringify({ ok: true, ...(job.needsOk && { waitsForUser: "已保存，但没有开启：它会不经询问直接执行。请用户在「定时任务」面板里看过后开启。" }), job }, null, 2));
} else if (cmd === "run" && arg1) {
  console.log(JSON.stringify(await api("POST", "/jobs/run", { id: arg1, wait: arg2 === "--wait" }), null, 2));
} else if (cmd === "runs" && arg1) {
  console.log(JSON.stringify(await api("POST", "/jobs/runs", { id: arg1 }), null, 2));
} else if (cmd === "toggle" && arg1) {
  console.log(JSON.stringify(await api("POST", "/jobs/toggle", { id: arg1 }), null, 2));
} else if (cmd === "reset-session" && arg1) {
  console.log(JSON.stringify(await api("POST", "/jobs/reset-session", { id: arg1 }), null, 2));
} else if (cmd === "watches") {
  console.log(JSON.stringify(await api("GET", "/watches"), null, 2));
} else if (cmd === "watch" && arg1) {
  let watch;
  try { watch = JSON.parse(arg1); } catch (e) { throw new Error(`不是有效的 JSON：${e.message}`); }
  console.log(JSON.stringify(await api("POST", "/watches/save", watch), null, 2));
} else if (cmd === "unwatch" && arg1) {
  console.log(JSON.stringify(await api("POST", "/watches/stop", { id: arg1 }), null, 2));
} else if (cmd === "remove" && arg1) {
  console.log(JSON.stringify(await api("POST", "/jobs/delete", { id: arg1 }), null, 2));
} else {
  console.error("Usage: sched-cli.mjs <health|list|launchagent [on|off|status]|save [file]|run <id> [--wait]|runs <id>|toggle <id>|reset-session <id>|remove <id>|watches|watch <json>|unwatch <id>>");
  process.exit(1);
}
