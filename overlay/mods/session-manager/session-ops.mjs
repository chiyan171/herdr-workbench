#!/usr/bin/env node
// Atomic single & batch session operations engine (rename / archive / unarchive / pin / unpin / delete).
// Persists overrides.json atomically + best-effort native store sync + safe trash move on delete.
// Usage: node session-ops.mjs <overridesPath> <cachePath> <action> <jsonPayload>

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  buildInPlaceReconnectCommand, canReconnectLiveTerminal, cleanSessionTitle,
  isLiveBackAtShell, isTerminalBusy, sessionItemKey,
} from "./core.js";

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const HC_CALLER_ENV_KEYS = ["HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET"];

export function sanitizeHcEnv(envObj) {
  const out = { ...(envObj || {}) };
  for (const k of HC_CALLER_ENV_KEYS) delete out[k];
  return out;
}

function buildSafeEnv(homeDir = os.homedir(), baseEnv = process.env) {
  const dirs = process.platform === "win32"
    ? [
      path.join(homeDir, "AppData", "Local", "Programs", "herdr-core"),
      path.join(homeDir, "AppData", "Local", "Programs", "nodejs"),
      path.join(homeDir, ".cargo", "bin"),
      path.join(homeDir, ".local", "bin"),
    ]
    : ["/opt/homebrew/bin", "/usr/local/bin", `${homeDir}/.cargo/bin`, `${homeDir}/.local/bin`, "/usr/bin", "/bin"];
  const extra = dirs.join(path.delimiter);
  const cur = baseEnv?.PATH || baseEnv?.Path || "";
  return sanitizeHcEnv({ ...baseEnv, PATH: cur ? `${cur}${path.delimiter}${extra}` : extra });
}

export async function reconnectLiveTerminal({
  address,
  resumeCommand,
  directory = "",
  machine = "",
  allowRemote = false,
  hcBin = "hc",
  homeDir = os.homedir(),
  env = null,
  sleepMs = null,
  allowSignals = true,
} = {}) {
  const addr = String(address ?? "").trim();
  const isRemoteAddr = addr.includes("/");
  if (!addr || (isRemoteAddr && !allowRemote)) {
    return {
      ok: false,
      reconnected: false,
      code: isRemoteAddr ? "remote" : "not-live",
      reason: isRemoteAddr ? "暂不支持对远端主机终端执行自动重连" : "目标终端地址无效",
      address: addr,
    };
  }
  const canUseSignals = allowSignals && !isRemoteAddr;
  if (!Array.isArray(resumeCommand) || !resumeCommand.length) {
    return {
      ok: false,
      reconnected: false,
      code: "no-resume-command",
      reason: "该会话尚未生成可恢复命令，请先发送一条消息后再试",
      address: addr,
    };
  }

  const runEnv = sanitizeHcEnv(env || buildSafeEnv(homeDir));
  const hcExec = async (args, timeoutMs = 4000) => {
    try {
      const { stdout, stderr } = await execFileAsync(hcBin, args, { timeout: timeoutMs, env: runEnv });
      return { code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
    } catch (e) {
      return {
        code: typeof e?.code === "number" ? e.code : 1,
        stdout: String(e?.stdout ?? ""),
        stderr: String(e?.stderr ?? e?.message ?? ""),
      };
    }
  };
  const hcGet = async () => {
    const r = await hcExec(["get", addr, "--json"], 4000);
    if (r.code !== 0) return null;
    try { return JSON.parse(r.stdout); } catch { return null; }
  };

  let info = await hcGet();
  const sessionStub = { resume_command: resumeCommand, directory, machine };
  const initialCheck = canReconnectLiveTerminal(info, sessionStub, { allowRemote });
  if (!initialCheck.ok) {
    return { ok: false, reconnected: false, code: initialCheck.code, reason: initialCheck.reason, address: addr };
  }

  const cmd = buildInPlaceReconnectCommand(resumeCommand, directory, info.foreground?.cwd || info.cwd || "");
  if (!cmd) {
    return { ok: false, reconnected: false, code: "no-resume-command", reason: "恢复命令为空", address: addr };
  }

  const steps = [
    { key: "ctrl+d", wait: 350 },
    { key: "ctrl+d", wait: 900 },
    { key: "ctrl+c", wait: 250 },
    { key: "ctrl+c", wait: 900 },
  ];

  let exited = false;
  for (const step of steps) {
    info = await hcGet();
    if (!info || info.state !== "live") {
      return { ok: false, reconnected: false, code: "terminal-closed", reason: "终端已关闭，已中止重连", address: addr };
    }
    if (isLiveBackAtShell(info)) {
      exited = true;
      break;
    }
    if (isTerminalBusy(info)) {
      return { ok: false, reconnected: false, code: "became-busy", reason: "检测到会话开始执行任务，已安全中止重连", address: addr };
    }
    const preCheck = canReconnectLiveTerminal(info, sessionStub, { allowRemote });
    if (!preCheck.ok) {
      return { ok: false, reconnected: false, code: preCheck.code, reason: preCheck.reason, address: addr };
    }
    await hcExec(["keys", addr, step.key], 3000);
    await sleep(sleepMs !== null ? sleepMs : step.wait);
    info = await hcGet();
    if (isLiveBackAtShell(info)) {
      exited = true;
      break;
    }
  }

  if (!exited && canUseSignals) {
    info = await hcGet();
    if (info && isLiveBackAtShell(info)) {
      exited = true;
    } else if (
      info
      && canReconnectLiveTerminal(info, sessionStub, { allowRemote }).ok
      && info.foreground?.pid
      && info.pid
      && info.foreground.pid !== info.pid
    ) {
      try { process.kill(info.foreground.pid, "SIGINT"); } catch {}
      await sleep(sleepMs !== null ? sleepMs : 700);
      info = await hcGet();
      if (isLiveBackAtShell(info)) exited = true;
    }
  }

  if (!exited) {
    info = await hcGet();
    if (isLiveBackAtShell(info)) exited = true;
  }
  if (!exited) {
    return {
      ok: false,
      reconnected: false,
      code: "exit-timeout",
      reason: "等待 CLI 退出超时，未发送恢复命令（请手动退出后重开）",
      address: addr,
    };
  }

  // Wait briefly for herdr-core to clear the exited agent's status and for zsh to print its prompt.
  for (let settle = 0; settle < 4 && info?.status; settle++) {
    await sleep(sleepMs !== null ? sleepMs : 150);
    const nextInfo = await hcGet();
    if (!nextInfo || nextInfo.state !== "live") {
      return { ok: false, reconnected: false, code: "terminal-closed", reason: "终端已关闭，已中止重连", address: addr };
    }
    info = nextInfo;
  }

  const sendRes = await hcExec(["send", addr, cmd], 5000);
  if (sendRes.code !== 0) {
    return {
      ok: false,
      reconnected: false,
      code: "send-failed",
      reason: sendRes.stderr.trim() || "发送恢复命令失败",
      address: addr,
      command: cmd,
    };
  }
  return { ok: true, reconnected: true, code: "ok", reason: "", address: addr, command: cmd };
}

let sqliteMod = null;
async function getSqlite() {
  if (sqliteMod !== null) return sqliteMod;
  try { sqliteMod = await import("node:sqlite"); } catch { sqliteMod = false; }
  return sqliteMod;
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

function findClaudeJsonl(homeDir, id) {
  const root = path.join(homeDir, ".claude/projects");
  if (!fs.existsSync(root)) return null;
  try {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const cand = path.join(root, ent.name, `${id}.jsonl`);
      if (fs.existsSync(cand)) return cand;
    }
  } catch {}
  return null;
}

async function runSqliteWrite(dbPath, sql, params) {
  if (!fs.existsSync(dbPath)) return false;
  const sqlite = await getSqlite();
  if (!sqlite) return false;
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 3000;");
    db.prepare(sql).run(...params);
    return true;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}

function escapePbtxtString(str) {
  return String(str ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

export function updateAgyAnnotationTitle(homeDir, id, nextTitle) {
  if (!homeDir || !id) return false;
  const annDir = path.join(homeDir, ".gemini/antigravity-cli/annotations");
  const fp = path.join(annDir, `${id}.pbtxt`);
  try {
    let raw = fs.existsSync(fp) ? fs.readFileSync(fp, "utf8") : "";
    const titleRe = /\btitle\s*:\s*"(?:\\.|[^"\\])*"\s*/g;
    if (nextTitle) {
      const replacement = `title:"${escapePbtxtString(nextTitle)}"`;
      if (titleRe.test(raw)) {
        raw = raw.replace(/\btitle\s*:\s*"(?:\\.|[^"\\])*"/, replacement);
      } else {
        const trimmed = raw.trim();
        raw = trimmed ? `${replacement}  ${trimmed}\n` : `${replacement}\n`;
      }
    } else {
      raw = raw.replace(titleRe, "").replace(/[ \t]{3,}/g, "  ").trim();
      if (raw) raw += "\n";
    }
    fs.mkdirSync(annDir, { recursive: true });
    const tmp = `${fp}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
    fs.writeFileSync(tmp, raw, "utf8");
    fs.renameSync(tmp, fp);
    return true;
  } catch {
    return false;
  }
}

export function appendCodexSessionIndex(homeDir, id, nextTitle) {
  if (!homeDir || !id) return false;
  const idxPath = path.join(homeDir, ".codex/session_index.jsonl");
  try {
    fs.mkdirSync(path.dirname(idxPath), { recursive: true });
    fs.appendFileSync(
      idxPath,
      JSON.stringify({ id, thread_name: String(nextTitle ?? ""), updated_at: new Date().toISOString() }) + "\n",
      "utf8",
    );
    return true;
  } catch {
    return false;
  }
}

async function updateAgyLiveApi(id, nextTitle) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf || !id) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/UpdateConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf,
      },
      body: JSON.stringify({ conversationId: id, annotations: { title: String(nextTitle ?? "") } }),
      signal: ctrl.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const TRASH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const TRASH_MAX_BYTES = 100 * 1024 * 1024;
const TRASH_PROTECT_RECENT_MS = 10 * 60 * 1000;

function dirBytesSync(p) {
  let total = 0;
  try {
    const st = fs.lstatSync(p);
    if (!st.isDirectory()) return st.size;
    for (const e of fs.readdirSync(p)) total += dirBytesSync(path.join(p, e));
  } catch {}
  return total;
}

export function trashBatchTimestampMs(name, absPath) {
  const parsed = Number(name);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  try { return fs.lstatSync(absPath).mtimeMs; } catch { return 0; }
}

export function pruneTrashDir(trashBase, {
  now = Date.now(),
  maxAgeMs = TRASH_MAX_AGE_MS,
  maxBytes = TRASH_MAX_BYTES,
  protectRecentMs = TRASH_PROTECT_RECENT_MS,
} = {}) {
  if (!trashBase || !fs.existsSync(trashBase)) return { removedDirs: 0, freedBytes: 0, remainingBytes: 0 };
  const batches = [];
  for (const name of fs.readdirSync(trashBase)) {
    const abs = path.join(trashBase, name);
    try {
      fs.statSync(abs);
      const ts = trashBatchTimestampMs(name, abs);
      batches.push({ name, abs, ts, bytes: dirBytesSync(abs) });
    } catch {}
  }
  batches.sort((a, b) => a.ts - b.ts); // oldest first
  let removedDirs = 0, freedBytes = 0;
  const kept = [];
  for (const b of batches) {
    const age = now - b.ts;
    if (age >= protectRecentMs && age > maxAgeMs) {
      try { fs.rmSync(b.abs, { recursive: true, force: true }); removedDirs++; freedBytes += b.bytes; } catch {}
    } else {
      kept.push(b);
    }
  }
  let total = kept.reduce((s, b) => s + b.bytes, 0);
  for (const b of kept) {
    if (total <= maxBytes) break;
    if (now - b.ts < protectRecentMs) continue; // never break in-flight Undo toast
    try {
      fs.rmSync(b.abs, { recursive: true, force: true });
      total -= b.bytes;
      removedDirs++;
      freedBytes += b.bytes;
    } catch {}
  }
  return { removedDirs, freedBytes, remainingBytes: Math.max(0, total) };
}

function moveToTrash(srcPath, trashBatchDir) {
  if (!srcPath || !fs.existsSync(srcPath)) return null;
  try {
    fs.mkdirSync(trashBatchDir, { recursive: true });
    const base = path.basename(srcPath);
    let dst = path.join(trashBatchDir, base);
    if (fs.existsSync(dst)) dst = path.join(trashBatchDir, `${Date.now()}-${base}`);
    fs.renameSync(srcPath, dst);
    return { from: srcPath, to: dst };
  } catch {
    return null;
  }
}

export async function applySessionOp({
  overridesPath,
  cachePath = "",
  action,
  payload = {},
  homeDir = os.homedir(),
} = {}) {
  if (action === "reconnect") {
    return reconnectLiveTerminal({ ...payload, homeDir });
  }
  const ov = readJson(overridesPath, { titles: {}, archived: {}, deleted: {}, pinned: {}, deletedMeta: {} });
  ov.titles ??= {};
  ov.archived ??= {};
  ov.deleted ??= {};
  ov.pinned ??= {};
  ov.deletedMeta ??= {};

  const items = Array.isArray(payload.items) ? payload.items : [];
  const now = Date.now();
  const trashBase = payload.trashDir || path.join(path.dirname(overridesPath), "trash");
  const trashBatchDir = path.join(trashBase, String(now));
  const movedTrashFiles = [];
  let affected = 0;
  let nativeSynced = false;
  let nativeLiveApi = false;

  for (const item of items) {
    if (!item?.id || !item?.agent) continue;
    const agent = String(item.agent).toLowerCase();
    const id = String(item.id);
    const key = sessionItemKey({ agent, id });
    affected++;

    if (action === "rename") {
      const nextTitle = cleanSessionTitle(payload.title || "", String(payload.title || "").trim());
      if (nextTitle) ov.titles[key] = nextTitle;
      else delete ov.titles[key];

      if (agent === "claude") {
        const fp = findClaudeJsonl(homeDir, id);
        if (fp) {
          try {
            fs.appendFileSync(fp, JSON.stringify({ type: "custom-title", customTitle: nextTitle, sessionId: id }) + "\n", "utf8");
            nativeSynced = true;
          } catch {}
        }
      } else if (agent === "codex") {
        const dbOk = await runSqliteWrite(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET name = ? WHERE id = ?", [nextTitle, id]);
        const idxOk = appendCodexSessionIndex(homeDir, id, nextTitle);
        if (dbOk || idxOk) nativeSynced = true;
      } else if (agent === "antigravity") {
        const pbOk = updateAgyAnnotationTitle(homeDir, id, nextTitle);
        const dbOk = await runSqliteWrite(path.join(homeDir, ".gemini/antigravity-cli/conversation_summaries.db"), "UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?", [nextTitle, id]);
        const apiOk = await updateAgyLiveApi(id, nextTitle);
        if (pbOk || dbOk || apiOk) nativeSynced = true;
        if (apiOk) nativeLiveApi = true;
      } else if (agent === "opencode") {
        const dbOk = await runSqliteWrite(path.join(homeDir, ".local/share/opencode/opencode.db"), "UPDATE session_v2 SET title = ? WHERE id = ?", [nextTitle, id]);
        if (dbOk) nativeSynced = true;
      }
    } else if (action === "archive") {
      ov.archived[key] = now;
      if (agent === "codex") {
        await runSqliteWrite(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET archived = 1, archived_at = ? WHERE id = ?", [Math.floor(now / 1000), id]);
      } else if (agent === "opencode") {
        await runSqliteWrite(path.join(homeDir, ".local/share/opencode/opencode.db"), "UPDATE session_v2 SET time_archived = ? WHERE id = ?", [now, id]);
      }
    } else if (action === "unarchive") {
      delete ov.archived[key];
      if (agent === "codex") {
        await runSqliteWrite(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET archived = 0, archived_at = NULL WHERE id = ?", [id]);
      } else if (agent === "opencode") {
        await runSqliteWrite(path.join(homeDir, ".local/share/opencode/opencode.db"), "UPDATE session_v2 SET time_archived = NULL WHERE id = ?", [id]);
      }
    } else if (action === "pin") {
      ov.pinned[key] = true;
    } else if (action === "unpin") {
      ov.pinned[key] = false;
    } else if (action === "delete") {
      ov.deletedMeta[key] = {
        archived: ov.archived[key] ?? null,
        title: ov.titles[key] ?? null,
        pinned: Object.prototype.hasOwnProperty.call(ov.pinned, key) ? ov.pinned[key] : null,
      };
      ov.deleted[key] = now;
      delete ov.archived[key];
      delete ov.titles[key];
      delete ov.pinned[key];

      if (agent === "claude") {
        const fp = findClaudeJsonl(homeDir, id);
        if (fp) {
          const moved = moveToTrash(fp, trashBatchDir);
          if (moved) movedTrashFiles.push(moved);
          const subDir = fp.slice(0, -6);
          if (fs.existsSync(subDir)) {
            const movedSub = moveToTrash(subDir, trashBatchDir);
            if (movedSub) movedTrashFiles.push(movedSub);
          }
        }
      } else if (agent === "codex") {
        await runSqliteWrite(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET archived = 1, archived_at = ? WHERE id = ?", [Math.floor(now / 1000), id]);
      } else if (agent === "opencode") {
        await runSqliteWrite(path.join(homeDir, ".local/share/opencode/opencode.db"), "UPDATE session_v2 SET time_archived = ? WHERE id = ?", [now, id]);
      }
      // Antigravity: soft-delete via ov.deleted[key] only (never hard-DELETE SQLite row so Undo restore is 100% lossless!)
    } else if (action === "restore") {
      delete ov.deleted[key];
      const prevMeta = ov.deletedMeta[key] || null;
      delete ov.deletedMeta[key];
      if (prevMeta) {
        if (prevMeta.archived) ov.archived[key] = prevMeta.archived;
        if (prevMeta.title) ov.titles[key] = prevMeta.title;
        if (prevMeta.pinned !== null) ov.pinned[key] = prevMeta.pinned;
      }
      const wasArchived = Boolean(prevMeta?.archived);
      if (agent === "codex" && !wasArchived) {
        await runSqliteWrite(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET archived = 0, archived_at = NULL WHERE id = ?", [id]);
      } else if (agent === "opencode" && !wasArchived) {
        await runSqliteWrite(path.join(homeDir, ".local/share/opencode/opencode.db"), "UPDATE session_v2 SET time_archived = NULL WHERE id = ?", [id]);
      }
    }
  }

  if (action === "restore" && Array.isArray(payload.movedTrashFiles)) {
    for (const entry of payload.movedTrashFiles) {
      if (!entry?.from || !entry?.to || !fs.existsSync(entry.to)) continue;
      try {
        fs.mkdirSync(path.dirname(entry.from), { recursive: true });
        if (!fs.existsSync(entry.from)) fs.renameSync(entry.to, entry.from);
      } catch {}
    }
  }

  if (action === "prune") {
    const pruned = pruneTrashDir(trashBase, { now });
    return { ok: true, action: "prune", ...pruned };
  }

  writeJsonAtomic(overridesPath, ov);
  if (action === "delete") {
    try { pruneTrashDir(trashBase, { now }); } catch {}
  }

  // Invalidate both index-meta fingerprint AND cache.json ts so restarts within 15s never serve stale pre-op state
  if (cachePath) {
    const metaPath = path.join(path.dirname(cachePath), "index-meta.json");
    if (fs.existsSync(metaPath)) {
      try {
        const meta = readJson(metaPath, {});
        meta.fp = "";
        writeJsonAtomic(metaPath, meta);
      } catch {}
    }
    if (fs.existsSync(cachePath)) {
      try {
        const cached = readJson(cachePath, null);
        if (cached && typeof cached === "object") {
          cached.ts = 0;
          writeJsonAtomic(cachePath, cached);
        }
      } catch {}
    }
  }

  return { ok: true, action, affected, movedTrashFiles, nativeSynced, nativeLiveApi };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [overridesPath, cachePath, action, jsonPayload] = process.argv.slice(2);
  if (!overridesPath || !action) process.exit(2);
  let payload = {};
  try { payload = jsonPayload ? JSON.parse(jsonPayload) : {}; } catch {}
  const res = await applySessionOp({ overridesPath, cachePath, action, payload });
  console.log(JSON.stringify(res));
}
