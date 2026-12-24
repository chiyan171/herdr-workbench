#!/usr/bin/env node
// Warm persistent loopback HTTP daemon for Herdr session-manager / pane-names / spaces-sidebar.
// Eliminates ~80-110ms Node ESM cold-start latency per click AND keeps a persistent herdr-core Unix socket
// (`hc-rpc.mjs`, ~0.2ms local RPC) warm in memory. Auto-exits after 15 minutes idle with zero leak.
//
// Usage: node session-daemon.mjs <stateFile> <dataDir> [--detach]

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFastHcRunner, sanitizeHcEnv } from "./hc-rpc.mjs";
import {
  acquireRestartLock,
  releaseRestartLock,
  runPreflightAction,
  runRetryLaunchAction,
  runEndDirectAction,
  runShellWrappedRestart,
} from "./session-restart.mjs";
import {
  buildSafeEnv,
  runSaveStateAction,
  runSendBatchAction,
  runSuspendAction,
} from "./session-suspend.mjs";
import {
  runBatchClose,
  runBatchDelete,
  runCatalog,
  runClose,
  runDelete,
  runOpen,
  runSyncRemote,
  saveSpaceHome,
} from "./space-sessions.mjs";

const IDLE_MS = 15 * 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)(?::\d+)?$/i;

function isLoopbackRequest(req) {
  const host = String(req.headers.host || "").trim();
  if (host && !LOOPBACK_HOST_RE.test(host)) return false;
  const remote = String(req.socket?.remoteAddress || "");
  if (remote && remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") return false;
  return true;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) { resolve({}); return; }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj ?? {});
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export function createSessionDaemonServer({
  dataDir,
  homeDir = os.homedir(),
  hcBin = "hc",
  mockBinDir = "",
  runner = null,
  token = crypto.randomBytes(24).toString("hex"),
  idleMs = IDLE_MS,
  onIdleExit = null,
  killFn = process.kill,
} = {}) {
  const runEnv = sanitizeHcEnv(buildSafeEnv(homeDir));
  const sharedRunner = runner || createFastHcRunner({ hcBin, env: runEnv, mockBinDir, homeDir });
  let activeRequests = 0;
  let activeBgTasks = 0;
  let idleTimer = null;

  const touchIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (!(idleMs > 0)) return;
    if (activeRequests > 0 || activeBgTasks > 0) return;
    idleTimer = setTimeout(() => {
      if (activeRequests === 0 && activeBgTasks === 0 && typeof onIdleExit === "function") {
        onIdleExit();
      }
    }, idleMs);
    if (typeof idleTimer.unref === "function") idleTimer.unref();
  };

  const trackBackgroundTask = (promise) => {
    if (!promise || typeof promise.then !== "function") return;
    activeBgTasks++;
    touchIdle();
    promise.catch(() => {}).finally(() => {
      activeBgTasks = Math.max(0, activeBgTasks - 1);
      touchIdle();
    });
  };

  const handleRestart = async (body) => {
    const action = String(body?.action || "").trim();
    const lockPath = String(body?.lockPath || path.join(dataDir, "restarting.json"));
    const payload = body?.payload && typeof body.payload === "object" ? body.payload : {};
    if (action === "preflight") {
      return runPreflightAction({ lockPath, payload, hcBin, homeDir, env: runEnv, mockBinDir, runner: sharedRunner });
    }
    if (action === "restart-shell-wrapped") {
      return runShellWrappedRestart({
        lockPath,
        payload,
        hcBin,
        homeDir,
        env: runEnv,
        mockBinDir,
        killFn,
        runner: sharedRunner,
        onBackgroundTask: trackBackgroundTask,
      });
    }
    if (action === "end-direct") {
      return runEndDirectAction({ payload, hcBin, homeDir, env: runEnv, mockBinDir, killFn, runner: sharedRunner });
    }
    if (action === "retry-launch") {
      return runRetryLaunchAction({ lockPath, payload, hcBin, homeDir, env: runEnv, mockBinDir, runner: sharedRunner });
    }
    if (action === "lock-acquire") {
      return acquireRestartLock(lockPath, payload);
    }
    if (action === "lock-release") {
      return releaseRestartLock(lockPath, payload);
    }
    return { ok: false, code: "unknown-action", reason: `unknown restart action: ${action}` };
  };

  const handleSpaceSession = async (body) => {
    const action = String(body?.action || "").trim();
    const targetDataDir = String(body?.dataDir || dataDir);
    const payload = body?.payload && typeof body.payload === "object" ? body.payload : {};
    const common = { dataDir: targetDataDir, payload, homeDir, hcBin, mockBinDir, killFn, runner: sharedRunner };
    if (action === "catalog") return runCatalog(common);
    if (action === "open") return runOpen(common);
    if (action === "close") return runClose(common);
    if (action === "delete") return runDelete(common);
    if (action === "batch-close") return runBatchClose(common);
    if (action === "batch-delete") return runBatchDelete(common);
    if (action === "sync-remote") return runSyncRemote(common);
    if (action === "assign") {
      saveSpaceHome(targetDataDir, payload.key, { ...payload, clearClosedAt: true });
      return { ok: true };
    }
    return { ok: false, reason: `unknown space-session action: ${action}` };
  };

  const handleSuspend = async (body) => {
    const action = String(body?.action || "").trim();
    const suspendedPath = String(body?.suspendedPath || path.join(dataDir, "suspended.json"));
    const payload = body?.payload && typeof body.payload === "object" ? body.payload : {};
    if (action === "suspend") {
      return runSuspendAction({ suspendedPath, payload, hcBin, homeDir, env: runEnv, mockBinDir, killFn, runner: sharedRunner });
    }
    if (action === "send-batch") {
      return runSendBatchAction({ payload, hcBin, homeDir, env: runEnv, mockBinDir, runner: sharedRunner });
    }
    if (action === "save-state") {
      return runSaveStateAction({ suspendedPath, payload });
    }
    return { ok: false, reason: `unknown suspend action: ${action}` };
  };

  const requestHandler = async (req, res) => {
    if (!isLoopbackRequest(req)) {
      sendJson(res, 403, { ok: false, error: "forbidden host" });
      return;
    }
    const hdrToken = String(req.headers["x-herdr-token"] || "");
    if (!hdrToken || hdrToken !== token) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    const urlPath = String(req.url || "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/health") {
      touchIdle();
      sendJson(res, 200, { ok: true, pid: process.pid, rpc: Boolean(sharedRunner?.isRpcEnabled) });
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method not allowed" });
      return;
    }

    activeRequests++;
    touchIdle();
    try {
      const body = await readJsonBody(req);
      let result;
      if (urlPath === "/restart") result = await handleRestart(body);
      else if (urlPath === "/space-session") result = await handleSpaceSession(body);
      else if (urlPath === "/suspend") result = await handleSuspend(body);
      else {
        sendJson(res, 404, { ok: false, error: `unknown endpoint: ${urlPath}` });
        return;
      }
      sendJson(res, 200, result);
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      sendJson(res, status, { ok: false, error: String(err?.message || err) });
    } finally {
      activeRequests = Math.max(0, activeRequests - 1);
      touchIdle();
    }
  };

  const server = http.createServer(requestHandler);
  const closeAll = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    try { sharedRunner?.close?.(); } catch {}
    try { server.close(); } catch {}
  };

  return { server, token, touchIdle, closeAll, runner: sharedRunner, get activeBgTasks() { return activeBgTasks; } };
}

function acquireBootLock(sf) {
  const lockFile = `${sf}.boot.lock`;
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
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function probeLoopbackHealth(st, timeoutMs = 800) {
  const host = String(st?.host || "127.0.0.1").replace(/^\[|\]$/g, "");
  return new Promise((resolve) => {
    const req = http.request(
      {
        host,
        port: Number(st.port),
        path: "/health",
        method: "GET",
        headers: { "x-herdr-token": String(st.token || "") },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 300);
      },
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.end();
  });
}

async function hasLiveSiblingDaemon(stateFile) {
  let stalePid = 0;
  try {
    const raw = await fsp.readFile(stateFile, "utf8");
    const st = JSON.parse(raw);
    if (st?.v !== 1 || !st.pid || !st.port || !st.token || st.pid === process.pid) return false;
    process.kill(st.pid, 0);
    stalePid = Number(st.pid) || 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await probeLoopbackHealth(st, 800)) return true;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 120));
    }
  } catch {
    return false;
  }
  if (stalePid && stalePid !== process.pid) {
    try { process.kill(stalePid, "SIGTERM"); } catch {}
  }
  return false;
}

const tryBind = (srv, p, h) => new Promise((resolve) => {
  const onErr = () => { srv.removeListener("listening", onOk); resolve(false); };
  const onOk = () => { srv.removeListener("error", onErr); resolve(true); };
  srv.once("error", onErr);
  srv.once("listening", onOk);
  srv.listen(p, h);
});

async function runCli() {
  const rawArgs = process.argv.slice(2);
  const wantDetach = rawArgs.includes("--detach");
  const posArgs = rawArgs.filter((a) => a !== "--detach");
  const [stateFile, dataDir] = posArgs;
  if (!stateFile || !dataDir) process.exit(2);

  if (wantDetach) {
    const child = spawn(process.execPath, [process.argv[1], stateFile, dataDir], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    child.once("spawn", () => { child.unref(); process.exit(0); });
    child.once("error", () => process.exit(1));
    await new Promise(() => {});
  }

  const releaseBootLock = acquireBootLock(stateFile);
  if (!releaseBootLock) process.exit(0);
  if (await hasLiveSiblingDaemon(stateFile)) {
    releaseBootLock();
    process.exit(0);
  }

  let compatSrv = null;
  const cleanupState = () => {
    try {
      const raw = fs.readFileSync(stateFile, "utf8");
      const cur = JSON.parse(raw);
      if (cur?.pid === process.pid) fs.unlinkSync(stateFile);
    } catch {}
  };

  const daemon = createSessionDaemonServer({
    dataDir,
    onIdleExit: () => {
      cleanupState();
      try { compatSrv?.close(); } catch {}
      daemon.closeAll();
      process.exit(0);
    },
  });

  const { server, token, touchIdle } = daemon;
  let bindHost = "127.0.0.1";

  const onListening = async () => {
    const { port } = server.address();
    await fsp.mkdir(path.dirname(stateFile), { recursive: true });
    await fsp.mkdir(dataDir, { recursive: true });
    const tmp = `${stateFile}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
    await fsp.writeFile(tmp, JSON.stringify({ v: 1, pid: process.pid, port, host: bindHost, token }), { mode: 0o600 });
    await fsp.rename(tmp, stateFile);
    releaseBootLock();
    touchIdle();
  };

  if (process.platform === "win32") {
    let bound = false;
    for (let i = 0; i < 24 && !bound; i++) {
      const cand = 28000 + Math.floor(Math.random() * 19000);
      if (await tryBind(server, cand, "::1")) { bound = true; bindHost = "[::1]"; }
    }
    if (!bound) {
      for (let i = 0; i < 24 && !bound; i++) {
        const cand = 28000 + Math.floor(Math.random() * 19000);
        if (await tryBind(server, cand, "127.0.0.1")) { bound = true; bindHost = "127.0.0.1"; }
      }
    }
    if (bound && bindHost === "[::1]") {
      const reqFn = server.listeners("request")[0];
      if (reqFn) {
        const s4 = http.createServer(reqFn);
        if (await tryBind(s4, server.address().port, "127.0.0.1")) compatSrv = s4;
      }
    }
    if (bound) await onListening();
    else server.listen(0, "127.0.0.1", onListening);
  } else {
    server.listen(0, "127.0.0.1", onListening);
  }

  const shutdown = () => {
    cleanupState();
    try { compatSrv?.close(); } catch {}
    daemon.closeAll();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("exit", () => { try { compatSrv?.close(); } catch {} });
}

const isMain = process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((e) => {
    process.stderr.write(`${e?.stack || e}\n`);
    process.exit(1);
  });
}
