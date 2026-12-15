#!/usr/bin/env node
// CLI for Herdr Scheduler (usable by humans and AI agents).
// Usage: node sched-cli.mjs <list|health|launchagent on|off|status|run <id>|runs <id>|reset-session <id>|toggle <id>|remove <id>>

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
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
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 80));
    st = await readLive();
    if (st) return st;
  }
  throw new Error("scheduler-daemon failed to start");
}

async function api(method, ep, body = null) {
  const st = await ensureDaemon();
  const r = await fetch(`${daemonBase(st)}${ep}`, {
    method,
    headers: { "Content-Type": "application/json", "x-sched-token": st.token },
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
  return d;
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
} else if (cmd === "run" && arg1) {
  console.log(JSON.stringify(await api("POST", "/jobs/run", { id: arg1, wait: arg2 === "--wait" }), null, 2));
} else if (cmd === "runs" && arg1) {
  console.log(JSON.stringify(await api("POST", "/jobs/runs", { id: arg1 }), null, 2));
} else if (cmd === "toggle" && arg1) {
  console.log(JSON.stringify(await api("POST", "/jobs/toggle", { id: arg1 }), null, 2));
} else if (cmd === "reset-session" && arg1) {
  console.log(JSON.stringify(await api("POST", "/jobs/reset-session", { id: arg1 }), null, 2));
} else if (cmd === "remove" && arg1) {
  console.log(JSON.stringify(await api("POST", "/jobs/delete", { id: arg1 }), null, 2));
} else {
  console.error("Usage: sched-cli.mjs <health|list|launchagent [on|off|status]|run <id> [--wait]|runs <id>|toggle <id>|reset-session <id>|remove <id>>");
  process.exit(1);
}
