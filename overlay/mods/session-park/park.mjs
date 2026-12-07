#!/usr/bin/env node
// Detached quit helper for Session Park.
// Waits until Herdr GUI truly exits (never acts on layout.switch, mod reload, or app.restart),
// gracefully returns all local shell-wrapped agent terminals back to zsh without ever closing tabs,
// captures exact resume commands (from terminal output + hopback fallback), and saves parked.json.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const EXTRA_PATH = [
  `${process.env.HOME || ""}/.local/bin`,
  "/opt/homebrew/bin",
  "/usr/local/bin",
  `${process.env.HOME || ""}/.cargo/bin`,
].filter(Boolean);
const ENV = {
  ...process.env,
  PATH: [...EXTRA_PATH, process.env.PATH || ""].filter(Boolean).join(":"),
};
delete ENV.HC_SCOPE;

const SHELLS = new Set(["zsh", "bash", "fish", "sh", "nu", "tcsh", "dash", "ksh", "csh"]);
const AGENTS = new Set(["agy", "antigravity", "claude", "codex", "opencode", "pi", "gemini", "cursor", "agent", "kimi", "kiro-cli", "goose", "grok", "crush", "vibe"]);

const BOOLEAN_FLAGS = new Set(["detach"]);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (!cur.startsWith("--")) continue;
    const key = cur.slice(2);
    if (BOOLEAN_FLAGS.has(key) || i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = argv[++i];
    }
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function runCmd(bin, args, timeout = 8000, env = ENV) {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout, env });
  return {
    code: r.status ?? (r.error ? 127 : 1),
    stdout: r.stdout || "",
    stderr: r.stderr || (r.error ? String(r.error.message || r.error) : ""),
  };
}

function isHerdrRunning(appHome) {
  const env = appHome ? { ...ENV, HERDR_APP_HOME: appHome } : ENV;
  const st = runCmd("herdr-app", ["status"], 2000, env);
  if (st.code === 0) return true;
  const pg = runCmd("pgrep", ["-f", "Herdr\\.app/Contents/MacOS/Herdr"], 2000);
  if (pg.code === 0 && pg.stdout.trim()) return true;
  return false;
}

function hcGet(address) {
  const r = runCmd("hc", ["get", address, "--json"], 4000);
  if (r.code !== 0) return null;
  try { return JSON.parse(r.stdout); } catch { return null; }
}

function hcRead(address, lines = 25) {
  const r = runCmd("hc", ["read", address, "--lines", String(lines)], 4000);
  return r.code === 0 ? r.stdout : "";
}

function isBackAtShell(info) {
  if (!info || info.state !== "live") return true;
  const fgName = String(info.foreground?.name ?? "").toLowerCase();
  if (fgName && SHELLS.has(fgName)) return true;
  if (!fgName && !info.status) return true;
  return false;
}

function isSafeAgentTarget(info) {
  if (!info || info.state !== "live") return false;
  const argv0 = String((info.argv ?? [])[0] ?? "").split("/").pop().replace(/^-/, "").toLowerCase();
  const hasShell = SHELLS.has(argv0) || (info.foreground?.pid && info.pid && info.foreground.pid !== info.pid);
  if (!hasShell) return false;
  const fgName = String(info.foreground?.name ?? "").toLowerCase();
  if (!fgName || SHELLS.has(fgName)) return false;
  if (info.foreground?.pid && info.pid && info.foreground.pid === info.pid) return false;
  return AGENTS.has(fgName) || Boolean(info.status);
}

function shellQuote(a) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, `'\\''`)}'`;
}

function normalizeResumeCmd(cmd) {
  if (!cmd) return null;
  let c = cmd.trim();
  if (/^codex\s+resume\b/.test(c) && !c.includes("--no-daemon")) {
    c = c.replace(/^codex\s+/, "codex --no-daemon ");
  }
  return c;
}

function parseResumeFromScreen(screen) {
  if (!screen) return null;
  const clean = screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  const patterns = [
    /\bagy\s+(?:--conversation(?:=|\s+)|--resume(?:=|\s+)|-r\s+)[A-Za-z0-9_-]{8,}\b/g,
    /\bclaude\s+(?:--dangerously-skip-permissions\s+)?--resume\s+[A-Za-z0-9_-]{8,}\b/g,
    /\bcodex\s+(?:--no-daemon\s+)?resume\s+[A-Za-z0-9_-]{8,}\b/g,
    /\bopencode\s+(?:[^\n]*\s+)?--session\s+[A-Za-z0-9_-]{6,}\b/g,
    /\bpi\s+--session\s+\S+/g,
    /\bgemini\s+--resume\s+[A-Za-z0-9_-]{6,}\b/g,
  ];
  let best = null;
  for (const re of patterns) {
    const matches = clean.match(re);
    if (matches && matches.length) best = matches[matches.length - 1];
  }
  return normalizeResumeCmd(best);
}

function normalizeAgentKey(app, fgName) {
  const s = String(app || fgName || "").toLowerCase();
  if (s.includes("antigravity") || s === "agy") return "antigravity";
  if (s.includes("claude")) return "claude";
  if (s.includes("codex")) return "codex";
  if (s.includes("opencode")) return "opencode";
  if (s === "pi") return "pi";
  if (s.includes("gemini")) return "gemini";
  if (s.includes("cursor") || s === "agent") return "cursor";
  return s;
}

function loadHopbackSessions() {
  const r = runCmd("hb", ["--json", "--limit", "80"], 10000);
  if (r.code !== 0) return [];
  try {
    return JSON.parse(r.stdout).sessions || [];
  } catch {
    return [];
  }
}

function matchFromHopback(sessions, entry) {
  if (!sessions.length) return null;
  const wantAgent = normalizeAgentKey(entry.app, entry.fgName);
  const wantDir = (entry.cwd || "").replace(/\/+$/, "");
  const wantTitle = (entry.title || "").trim().toLowerCase();

  const pool = sessions.filter((s) => {
    if (wantAgent && s.agent && s.agent !== wantAgent) return false;
    if (wantDir && s.directory && s.directory.replace(/\/+$/, "") !== wantDir) return false;
    return true;
  });
  if (!pool.length) return null;

  const exact = wantTitle && pool.find((s) => (s.title || "").trim().toLowerCase() === wantTitle);
  const partial = !exact && wantTitle && pool.find((s) => {
    const t = (s.title || "").trim().toLowerCase();
    return t && (t.includes(wantTitle) || wantTitle.includes(t));
  });
  const picked = exact || partial || pool[0];
  if (!picked || !Array.isArray(picked.resume_command) || !picked.resume_command.length) return null;
  const argv = picked.resume_command.map(String);
  if (argv[0] === "codex" && !argv.includes("--no-daemon")) argv.splice(1, 0, "--no-daemon");
  return argv.map(shellQuote).join(" ");
}

async function exitAgentGracefully(address) {
  let info = hcGet(address);
  if (!isSafeAgentTarget(info)) return { exited: isBackAtShell(info), skipped: true, reason: "not-shell-wrapped-agent" };

  const fgName = String(info.foreground?.name ?? "").toLowerCase();
  const isWorking = info.status?.state === "working";

  if (isWorking) {
    runCmd("hc", ["keys", address, "esc"], 3000);
    await sleep(150);
    info = hcGet(address);
    if (isSafeAgentTarget(info)) {
      runCmd("hc", ["keys", address, "ctrl+c"], 3000);
      await sleep(700);
    }
  }

  // Re-verify before EVERY keystroke: never send ctrl+d to zsh!
  const sendIfAgent = async (key, waitMs) => {
    info = hcGet(address);
    if (!isSafeAgentTarget(info)) return isBackAtShell(info);
    runCmd("hc", ["keys", address, key], 3000);
    await sleep(waitMs);
    info = hcGet(address);
    return isBackAtShell(info);
  };

  if (await sendIfAgent("ctrl+d", 350)) return { exited: true, method: "ctrl+d#1" };
  if (await sendIfAgent("ctrl+d", 900)) return { exited: true, method: "ctrl+d#2" };
  if (await sendIfAgent("ctrl+c", 250)) return { exited: true, method: "ctrl+c#1" };
  if (await sendIfAgent("ctrl+c", 900)) return { exited: true, method: "ctrl+c#2" };

  info = hcGet(address);
  if (isSafeAgentTarget(info) && info.foreground?.pid && info.foreground.pid !== info.pid) {
    const targetPid = info.foreground.pid;
    try { process.kill(targetPid, "SIGINT"); } catch {}
    await sleep(700);
    info = hcGet(address);
    if (isBackAtShell(info)) return { exited: true, method: "SIGINT" };
    if (isSafeAgentTarget(info) && info.foreground?.pid === targetPid) {
      try { process.kill(targetPid, "SIGTERM"); } catch {}
      await sleep(900);
      info = hcGet(address);
      if (isBackAtShell(info)) return { exited: true, method: "SIGTERM" };
    }
  }

  await sleep(400);
  info = hcGet(address);
  return { exited: isBackAtShell(info), method: fgName || "timeout" };
}

function discoverLiveLocalAgents() {
  const r = runCmd("hc", ["ls", "--json"], 5000);
  if (r.code !== 0) return [];
  let list = [];
  try {
    const d = JSON.parse(r.stdout);
    list = Array.isArray(d) ? d : (d.terminals || []);
  } catch { return []; }

  const out = [];
  for (const item of list) {
    const addr = item.address;
    if (!addr || String(addr).includes("/")) continue;
    const g = hcGet(addr);
    if (!g || !g.labels?.["herdr.space"]) continue;
    if (!isSafeAgentTarget(g)) continue;
    out.push({
      address: addr,
      pane: null,
      tab: g.labels?.["herdr.tab"] || null,
      space: g.labels?.["herdr.space"] || null,
      cwd: g.foreground?.cwd || g.cwd || "",
      app: g.status?.app || g.foreground?.name || "agent",
      fgName: g.foreground?.name || "",
      title: g.title || "",
    });
  }
  return out;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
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
  const snapshotFile = args.snapshot || `${appHome}/data/session-park/snapshot.json`;
  const parkedFile = args.parked || `${appHome}/data/session-park/parked.json`;
  const waitMs = Math.max(250, Number(args["wait-ms"] || 8000));
  const recheckMs = Math.max(50, Number(args["recheck-ms"] || 1800));
  const lockDir = `${appHome}/data/session-park/.park.lock`;

  if (args["test-terminal"]) {
    const addr = args["test-terminal"];
    const res = await exitAgentGracefully(addr);
    await sleep(500);
    const screen = hcRead(addr, 25);
    const resumeCmd = parseResumeFromScreen(screen);
    const after = hcGet(addr);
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

  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  try {
    fs.mkdirSync(lockDir);
  } catch {
    try {
      const st = fs.statSync(lockDir);
      if (Date.now() - st.mtimeMs > 60000) {
        fs.rmdirSync(lockDir);
        fs.mkdirSync(lockDir);
      } else {
        log(`lock held, skipping duplicate (${mode})`);
        return;
      }
    } catch { return; }
  }

  try {
    log(`started mode=${mode}`);
    const maxPolls = Math.max(1, Math.ceil(waitMs / 250));
    let exited = false;
    for (let i = 0; i < maxPolls; i++) {
      await sleep(250);
      if (!isHerdrRunning(appHome)) { exited = true; break; }
    }
    if (!exited) {
      log("Herdr still running (layout switch or reload), aborting.");
      return;
    }
    await sleep(recheckMs);
    if (isHerdrRunning(appHome)) {
      log("Herdr came back (app.restart/update), aborting.");
      return;
    }

    log("Confirmed Herdr GUI exited. Collecting local agent terminals...");
    const snap = readJson(snapshotFile, { entries: [] });
    const byAddr = new Map();
    for (const e of snap.entries || []) {
      if (e?.address) byAddr.set(e.address, e);
    }
    for (const live of discoverLiveLocalAgents()) {
      const prev = byAddr.get(live.address);
      byAddr.set(live.address, { ...(prev || {}), ...live, pane: prev?.pane || null });
    }

    const targets = [...byAddr.values()];
    if (!targets.length) {
      log("No live local agent terminals to park.");
      return;
    }

    const parked = readJson(parkedFile, { byPane: {}, byTerminal: {}, byTab: {} });
    parked.byPane ??= {};
    parked.byTerminal ??= {};
    parked.byTab ??= {};

    const results = await Promise.all(targets.map(async (entry) => {
      const res = await exitAgentGracefully(entry.address);
      log(`terminal ${entry.address} (${entry.app}): ${JSON.stringify(res)}`);
      return { entry, res };
    }));

    await sleep(600);
    let hbSessions = null;

    for (const { entry, res } of results) {
      if (res.skipped && !res.exited) continue;
      const screen = hcRead(entry.address, 25);
      let resumeCommand = parseResumeFromScreen(screen);
      if (!resumeCommand) {
        if (hbSessions === null) hbSessions = loadHopbackSessions();
        resumeCommand = matchFromHopback(hbSessions, entry);
      }
      if (!resumeCommand) continue;

      const record = {
        address: entry.address,
        pane: entry.pane || null,
        tab: entry.tab || null,
        space: entry.space || null,
        cwd: entry.cwd || "",
        app: entry.app || "",
        title: entry.title || "",
        resumeCommand,
        parkedAt: Date.now(),
      };
      parked.byTerminal[entry.address] = record;
      if (entry.pane) parked.byPane[entry.pane] = record;
      if (entry.tab) parked.byTab[entry.tab] = record;
      log(`saved resume for ${entry.address}: ${resumeCommand}`);
    }

    writeJsonAtomic(parkedFile, parked);
    log(`done. parked=${targets.length}`);
  } finally {
    try { fs.rmdirSync(lockDir); } catch {}
  }
}

main().catch((e) => {
  log(`fatal: ${e?.stack || e}`);
  process.exit(1);
});
