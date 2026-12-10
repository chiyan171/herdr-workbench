#!/usr/bin/env node
// Detached quit helper for Session Park.
// Waits until Herdr GUI truly exits (never acts on layout.switch, mod reload, or app.restart),
// gracefully returns all local shell-wrapped agent terminals back to zsh in parallel without ever closing tabs,
// captures exact resume commands (from terminal output + hopback fallback), and saves parked.json atomically.

import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  isBackAtShell, isSafeAgentTarget, matchFromHopback, parseArgs, parseResumeFromArgv, parseResumeFromScreen,
} from "./core.js";

const execFileAsync = promisify(execFile);

const EXTRA_PATH = [
  `${process.env.HOME || ""}/.local/bin`,
  "/opt/homebrew/bin",
  "/usr/local/bin",
  `${process.env.HOME || ""}/.cargo/bin`,
].filter(Boolean);
const ENV = {
  ...process.env,
  // Append fallback dirs AFTER process.env.PATH so caller/test overrides ALWAYS take precedence.
  PATH: [process.env.PATH || "", ...EXTRA_PATH].filter(Boolean).join(":"),
};
delete ENV.HC_TERMINAL_ID;
delete ENV.HC_SCOPE;
delete ENV.HC_TERMINAL_SOCKET;

const MOCK_BIN_DIR = process.env.HERDR_PARK_MOCK_BIN_DIR || "";
function resolveBin(bin) {
  if (!MOCK_BIN_DIR) return bin;
  const candidate = path.join(MOCK_BIN_DIR, bin);
  if (!fs.existsSync(candidate)) {
    throw new Error(`HERDR_PARK_MOCK_BIN_DIR isolation refused unmocked binary: ${bin}`);
  }
  return candidate;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

function runCmd(bin, args, timeout = 8000, env = ENV) {
  const r = spawnSync(resolveBin(bin), args, { encoding: "utf8", timeout, env });
  return {
    code: r.status ?? (r.error ? 127 : 1),
    stdout: r.stdout || "",
    stderr: r.stderr || (r.error ? String(r.error.message || r.error) : ""),
  };
}

async function runCmdAsync(bin, args, timeout = 8000, env = ENV) {
  try {
    const { stdout, stderr } = await execFileAsync(resolveBin(bin), args, { encoding: "utf8", timeout, env, maxBuffer: 8 * 1024 * 1024 });
    return { code: 0, stdout: stdout || "", stderr: stderr || "" };
  } catch (e) {
    return {
      code: typeof e?.code === "number" ? e.code : (e?.code === "ENOENT" ? 127 : 1),
      stdout: String(e?.stdout || ""),
      stderr: String(e?.stderr || e?.message || ""),
    };
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === "EPERM"; }
}

export function acquireLock(lockDir, { staleMs = 60000, pid = process.pid } = {}) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const pidFile = path.join(lockDir, "pid");
  const tryCreate = () => {
    fs.mkdirSync(lockDir);
    fs.writeFileSync(pidFile, `${pid}\n`, "utf8");
    return true;
  };
  try {
    return tryCreate();
  } catch (e) {
    if (e?.code !== "EEXIST") return false;
    let stale = false;
    try {
      const holderPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (holderPid > 0 && !isPidAlive(holderPid)) stale = true;
    } catch {}
    if (!stale) {
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > staleMs) stale = true;
      } catch { stale = true; }
    }
    if (!stale) return false;
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
    try { return tryCreate(); } catch { return false; }
  }
}

export function releaseLock(lockDir) {
  try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
}

async function isHerdrRunning(appHome) {
  const env = appHome ? { ...ENV, HERDR_APP_HOME: appHome } : ENV;
  const st = await runCmdAsync("herdr-app", ["status"], 2000, env);
  if (st.code === 0) return true;
  const pg = await runCmdAsync("pgrep", ["-f", "Herdr\\.app/Contents/MacOS/Herdr"], 2000);
  return pg.code === 0 && Boolean(pg.stdout.trim());
}

async function hcGet(address) {
  const r = await runCmdAsync("hc", ["get", address, "--json"], 4000);
  if (r.code !== 0) return null;
  try { return JSON.parse(r.stdout); } catch { return null; }
}

async function hcRead(address, lines = 25) {
  const r = await runCmdAsync("hc", ["read", address, "--lines", String(lines)], 4000);
  return r.code === 0 ? r.stdout : "";
}

function loadHopbackSessions() {
  const r = runCmd("hb", ["--json", "--limit", "200"], 10000);
  if (r.code !== 0) return [];
  try { return JSON.parse(r.stdout).sessions || []; }
  catch { return []; }
}

async function exitAgentGracefully(address) {
  let info = await hcGet(address);
  if (!isSafeAgentTarget(info)) return { exited: isBackAtShell(info), skipped: true, reason: "not-shell-wrapped-agent" };

  const fgName = String(info.foreground?.name ?? "").toLowerCase();
  const isWorking = info.status?.state === "working";

  if (isWorking) {
    await runCmdAsync("hc", ["keys", address, "esc"], 3000);
    await sleep(150);
    info = await hcGet(address);
    if (isSafeAgentTarget(info)) {
      await runCmdAsync("hc", ["keys", address, "ctrl+c"], 3000);
      await sleep(700);
    }
  }

  // Re-verify before EVERY keystroke: never send ctrl+d to zsh!
  const sendIfAgent = async (key, waitMs) => {
    info = await hcGet(address);
    if (!isSafeAgentTarget(info)) return isBackAtShell(info);
    await runCmdAsync("hc", ["keys", address, key], 3000);
    await sleep(waitMs);
    info = await hcGet(address);
    return isBackAtShell(info);
  };

  if (await sendIfAgent("ctrl+d", 350)) return { exited: true, method: "ctrl+d#1" };
  if (await sendIfAgent("ctrl+d", 900)) return { exited: true, method: "ctrl+d#2" };
  if (await sendIfAgent("ctrl+c", 250)) return { exited: true, method: "ctrl+c#1" };
  if (await sendIfAgent("ctrl+c", 900)) return { exited: true, method: "ctrl+c#2" };

  info = await hcGet(address);
  if (isSafeAgentTarget(info) && info.foreground?.pid && info.foreground.pid !== info.pid) {
    const targetPid = info.foreground.pid;
    try { process.kill(targetPid, "SIGINT"); } catch {}
    await sleep(700);
    info = await hcGet(address);
    if (isBackAtShell(info)) return { exited: true, method: "SIGINT" };
    if (isSafeAgentTarget(info) && info.foreground?.pid === targetPid) {
      try { process.kill(targetPid, "SIGTERM"); } catch {}
      await sleep(900);
      info = await hcGet(address);
      if (isBackAtShell(info)) return { exited: true, method: "SIGTERM" };
    }
  }

  await sleep(400);
  info = await hcGet(address);
  return { exited: isBackAtShell(info), method: fgName || "timeout" };
}

async function discoverLiveLocalTerminals() {
  const r = await runCmdAsync("hc", ["ls", "--json"], 5000);
  if (r.code !== 0) return { agents: [], allLocalHerdr: [] };
  let list = [];
  try {
    const d = JSON.parse(r.stdout);
    list = Array.isArray(d) ? d : (d.terminals || []);
  } catch { return { agents: [], allLocalHerdr: [] }; }

  const addrs = list.map((item) => item?.address).filter((a) => a && !String(a).includes("/"));
  const details = await Promise.all(addrs.map(async (addr) => ({ addr, g: await hcGet(addr) })));
  const agents = [];
  const allLocalHerdr = [];
  for (const { addr, g } of details) {
    if (!g || !g.labels?.["herdr.space"]) continue;
    allLocalHerdr.push({ address: addr, keep: Boolean(g.keep), state: g.state });
    if (!isSafeAgentTarget(g)) continue;
    agents.push({
      address: addr,
      pane: null,
      tab: g.labels?.["herdr.tab"] || null,
      space: g.labels?.["herdr.space"] || null,
      cwd: g.foreground?.cwd || g.cwd || "",
      fgArgv: Array.isArray(g.foreground?.argv) ? g.foreground.argv : [],
      app: g.status?.app || g.foreground?.name || "agent",
      fgName: g.foreground?.name || "",
      title: g.title || "",
    });
  }
  return { agents, allLocalHerdr };
}

async function stopLocalHcServer() {
  const r = await runCmdAsync("hc", ["server", "stop"], 10000);
  log(`hc server stop: code=${r.code} ${r.stderr.trim() || r.stdout.trim()}`);
  for (let i = 0; i < 16; i++) {
    const st = await runCmdAsync("hc", ["server", "status"], 2000);
    if (st.code !== 0) return true;
    await sleep(250);
  }
  return false;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const appHome = args.home || process.env.HERDR_APP_HOME || `${process.env.HOME}/.config/herdr-app`;

  if (args.detach) {
    const logFile = args.log || `${appHome}/data/session-park/park.log`;
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const fd = fs.openSync(logFile, "a");
    const forwarded = process.argv.slice(2).filter((a) => a !== "--detach");
    const child = spawn(process.execPath, [process.argv[1], ...forwarded], {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: ENV,
    });
    child.unref();
    fs.closeSync(fd);
    console.log(`detached pid=${child.pid}`);
    return;
  }

  const mode = args.mode || "close";
  const action = args.action === "hibernate" ? "hibernate" : "park";
  const snapshotFile = args.snapshot || `${appHome}/data/session-park/snapshot.json`;
  const parkedFile = args.parked || `${appHome}/data/session-park/parked.json`;
  const hibernateFile = args.hibernate || `${appHome}/data/session-park/hibernate.json`;
  const waitMs = Math.max(250, Number(args["wait-ms"] || 8000));
  const recheckMs = Math.max(50, Number(args["recheck-ms"] || 1800));
  const lockDir = `${appHome}/data/session-park/.park.lock`;

  if (args["test-terminal"]) {
    const addr = args["test-terminal"];
    const res = await exitAgentGracefully(addr);
    await sleep(500);
    const screen = await hcRead(addr, 25);
    const resumeCmd = parseResumeFromScreen(screen);
    const after = await hcGet(addr);
    console.log(JSON.stringify({
      address: addr,
      ...res,
      afterState: after?.state ?? null,
      afterForeground: after?.foreground?.name ?? null,
      resumeCmd,
      screenTail: screen.trim().slice(-240),
    }, null, 2));
    return;
  }

  if (!acquireLock(lockDir)) {
    log(`lock held, skipping duplicate (${mode})`);
    return;
  }

  try {
    log(`started mode=${mode}`);
    const maxPolls = Math.max(1, Math.ceil(waitMs / 250));
    let exited = false;
    for (let i = 0; i < maxPolls; i++) {
      await sleep(250);
      if (!(await isHerdrRunning(appHome))) { exited = true; break; }
    }
    if (!exited) {
      log("Herdr still running (layout switch or reload), aborting.");
      return;
    }
    await sleep(recheckMs);
    if (await isHerdrRunning(appHome)) {
      log("Herdr came back (app.restart/update), aborting.");
      return;
    }

    log(`Confirmed Herdr GUI exited (action=${action}). Collecting local agent terminals...`);
    const snap = readJson(snapshotFile, { entries: [] });
    const byAddr = new Map();
    for (const e of snap.entries || []) {
      if (e?.address) byAddr.set(e.address, e);
    }
    const { agents: liveAgents, allLocalHerdr } = await discoverLiveLocalTerminals();
    for (const live of liveAgents) {
      const prev = byAddr.get(live.address);
      byAddr.set(live.address, {
        ...(prev || {}),
        ...live,
        pane: prev?.pane || null,
        tabName: prev?.tabName || "",
        spaceName: prev?.spaceName || "",
        spaceFolder: prev?.spaceFolder || "",
        tabActive: Boolean(prev?.tabActive),
        fgArgv: (live.fgArgv && live.fgArgv.length) ? live.fgArgv : (prev?.fgArgv || []),
      });
    }

    if (action === "hibernate") {
      const needKeep = allLocalHerdr.filter((t) => t.state === "live" && !t.keep);
      if (needKeep.length) {
        await Promise.all(needKeep.map((t) => runCmdAsync("hc", ["keep", t.address], 3000)));
        log(`marked keep=true on ${needKeep.length} local terminal(s) before hc server stop`);
      }
    }

    const targets = [...byAddr.values()];
    const hibernateEntries = [];
    if (targets.length) {
      const parked = readJson(parkedFile, { byPane: {}, byTerminal: {}, byTab: {} });
      parked.byPane ??= {};
      parked.byTerminal ??= {};
      parked.byTab ??= {};

      // Tier 1: capture explicit resume commands from foreground.argv BEFORE exiting agents.
      const preCaptured = targets.map((entry) => parseResumeFromArgv(entry.fgArgv));

      const results = await Promise.all(targets.map(async (entry) => {
        const res = await exitAgentGracefully(entry.address);
        log(`terminal ${entry.address} (${entry.app}): ${JSON.stringify(res)}`);
        return { entry, res };
      }));

      await sleep(600);
      const screens = await Promise.all(results.map(async ({ entry, res }, idx) => (
        preCaptured[idx] || (res.skipped && !res.exited) ? "" : await hcRead(entry.address, 40)
      )));
      let hbSessions = null;
      const usedHopback = new Set();

      for (let i = 0; i < results.length; i++) {
        const { entry, res } = results[i];
        if (res.skipped && !res.exited && !preCaptured[i]) continue;
        let resumeCommand = preCaptured[i] || parseResumeFromScreen(screens[i]);
        if (!resumeCommand) {
          if (hbSessions === null) hbSessions = loadHopbackSessions();
          resumeCommand = matchFromHopback(hbSessions, entry, usedHopback);
        }
        if (!resumeCommand) continue;

        const record = {
          address: entry.address,
          pane: entry.pane || null,
          tab: entry.tab || null,
          tabName: entry.tabName || "",
          tabActive: Boolean(entry.tabActive),
          space: entry.space || null,
          spaceName: entry.spaceName || "",
          spaceFolder: entry.spaceFolder || "",
          cwd: entry.cwd || "",
          app: entry.app || "",
          title: entry.title || "",
          resumeCommand,
          parkedAt: Date.now(),
        };
        parked.byTerminal[entry.address] = record;
        if (entry.pane) parked.byPane[entry.pane] = record;
        if (entry.tab) parked.byTab[entry.tab] = record;
        hibernateEntries.push(record);
        log(`saved resume for ${entry.address}: ${resumeCommand}`);
      }

      writeJsonAtomic(parkedFile, parked);
      log(`done. parked=${targets.length} saved=${hibernateEntries.length}`);
    } else {
      log("No live local agent terminals to park.");
    }

    if (action === "hibernate") {
      writeJsonAtomic(hibernateFile, {
        version: 1,
        pending: hibernateEntries.length > 0,
        createdAt: Date.now(),
        activeSpace: snap.activeSpace || null,
        activeTab: snap.activeTab || null,
        focusedPane: snap.focusedPane || null,
        entries: hibernateEntries,
      });
      const stopped = await stopLocalHcServer();
      log(`hibernate complete: saved=${hibernateEntries.length} hcStopped=${stopped}`);
    }
  } finally {
    releaseLock(lockDir);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    log(`fatal: ${e?.stack || e}`);
    process.exit(1);
  });
}
