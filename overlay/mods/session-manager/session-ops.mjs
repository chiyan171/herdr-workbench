#!/usr/bin/env node
// Atomic single & batch session operations engine (rename / archive / unarchive / pin / unpin / delete).
// Persists overrides.json atomically + best-effort native store sync + safe trash move on delete.
// Usage: node session-ops.mjs <overridesPath> <cachePath> <action> <jsonPayload>

import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  buildInPlaceReconnectCommand, canReconnectLiveTerminal, cleanSessionTitle,
  isLiveBackAtShell, isTerminalBusy, sessionItemKey,
} from "./core.js";
import { readRecords, withFileLock, writeJsonAtomic } from "./state-file.mjs";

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

export function isSafeSessionId(id) {
  const s = String(id ?? "").trim();
  return Boolean(s && s !== "." && s !== ".." && /^[A-Za-z0-9._-]+$/.test(s));
}

function isPathInside(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  const resolvedTarget = path.resolve(targetPath);
  const resolvedRoot = path.resolve(rootDir);
  return resolvedTarget.startsWith(resolvedRoot + path.sep);
}

// Every path ends up in `removed` or, when it could not be removed, in `left`.
function removePathSafe(targetPath, rootDir, { removed, left }) {
  if (!targetPath || !isPathInside(targetPath, rootDir)) return;
  const there = fs.existsSync(targetPath);
  try { fs.rmSync(targetPath, { recursive: true, force: true }); } catch { left.push(targetPath); return; }
  if (there) removed.push(targetPath);
}

function pruneJsonlLines(filePath, shouldDrop, { left }) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const lines = raw.split("\n");
    let dropped = 0;
    const kept = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const tr = l.trim();
      if (tr && tr.charCodeAt(0) === 123) {
        try {
          if (shouldDrop(JSON.parse(tr))) { dropped++; continue; }
        } catch {}
      }
      kept.push(l);
    }
    if (!dropped) return false;
    const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
    fs.writeFileSync(tmp, kept.join("\n"), "utf8");
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    left.push(filePath);
    return false;
  }
}

function findAllClaudeJsonls(homeDir, id) {
  const root = path.join(homeDir, ".claude/projects");
  const out = [];
  if (!fs.existsSync(root)) return out;
  try {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const cand = path.join(root, ent.name, `${id}.jsonl`);
      if (fs.existsSync(cand)) out.push(cand);
    }
  } catch {}
  return out;
}

function findPiJsonls(homeDir, id, sourcePath = "") {
  const root = path.join(homeDir, ".pi/agent/sessions");
  const found = new Set();
  if (sourcePath && isPathInside(sourcePath, root) && fs.existsSync(sourcePath)) found.add(path.resolve(sourcePath));
  if (!fs.existsSync(root)) return [...found];
  try {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const pDir = path.join(root, ent.name);
      let files = [];
      try { files = fs.readdirSync(pDir); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith(".jsonl")) continue;
        const full = path.join(pDir, f);
        if (f === `${id}.jsonl` || f.endsWith(`_${id}.jsonl`)) {
          found.add(path.resolve(full));
          continue;
        }
        // Fallback: inspect first line session header if filename differs from session id
        try {
          const fd = fs.openSync(full, "r");
          try {
            const buf = Buffer.allocUnsafe(512);
            const n = fs.readSync(fd, buf, 0, buf.length, 0);
            const firstLine = buf.subarray(0, n).toString("utf8").split("\n")[0];
            if (firstLine && firstLine.includes(id)) {
              const obj = JSON.parse(firstLine);
              if (obj?.type === "session" && String(obj.id || "").trim() === id) found.add(path.resolve(full));
            }
          } finally {
            try { fs.closeSync(fd); } catch {}
          }
        } catch {}
      }
    }
  } catch {}
  return [...found];
}

// Runs `erase` in one transaction of the CLI's database, with null when it has none. When it throws, the rows are back.
async function runSqliteTx(dbPath, erase) {
  if (!fs.existsSync(dbPath)) return erase(null);
  const sqlite = await getSqlite();
  if (!sqlite) throw new Error("当前的 Node.js 打不开会话数据库");
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 3000;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("BEGIN IMMEDIATE;");
    const count = erase(db);
    db.exec("COMMIT;");
    return count;
  } catch (e) {
    throw /locked|busy/i.test(e?.message) ? new Error("会话数据库正忙") : e;
  } finally {
    db.close();
  }
}

// How many rows went. A table or column that this version of the CLI does not have holds none.
function eraseRows(db, statements) {
  let count = 0;
  for (const [sql, params] of db ? statements : []) {
    try { count += Number(db.prepare(sql).run(...params)?.changes) || 0; } catch (e) { if (!/no such /.test(e?.message)) throw e; }
  }
  return count;
}

export function cleanWorkbenchMetadataForSession(dataDir, { machine = "", agent, id }) {
  if (!dataDir || !agent || !id) return;
  const normAgent = String(agent).toLowerCase();
  const key = sessionItemKey({ machine, agent: normAgent, id });
  const localKey = sessionItemKey({ agent: normAgent, id });

  // 1. space-homes.json
  const homesPath = path.join(dataDir, "space-homes.json");
  if (fs.existsSync(homesPath)) withFileLock(homesPath, () => {
    const sh = readJson(homesPath, null);
    if (sh && typeof sh === "object") {
      let changed = false;
      if (sh.homes && Object.prototype.hasOwnProperty.call(sh.homes, key)) { delete sh.homes[key]; changed = true; }
      if (sh.links && typeof sh.links === "object") {
        for (const [addr, v] of Object.entries(sh.links)) {
          if (v?.key === key) { delete sh.links[addr]; changed = true; }
        }
      }
      if (changed) writeJsonAtomic(homesPath, sh);
    }
  });

  // 2. space-origins.json
  const originsPath = path.join(dataDir, "space-origins.json");
  if (fs.existsSync(originsPath)) {
    const so = readJson(originsPath, null);
    if (so?.origins && Object.prototype.hasOwnProperty.call(so.origins, key)) {
      delete so.origins[key];
      writeJsonAtomic(originsPath, so);
    }
  }

  // 3. overrides.json (local only — remote overrides live on remote host)
  if (!machine) {
    const ovPath = path.join(dataDir, "overrides.json");
    if (fs.existsSync(ovPath)) withFileLock(ovPath, () => {
      const ov = readJson(ovPath, null);
      if (ov && typeof ov === "object") {
        let changed = false;
        for (const field of ["titles", "archived", "deleted", "pinned", "deletedMeta"]) {
          if (ov[field] && Object.prototype.hasOwnProperty.call(ov[field], localKey)) {
            delete ov[field][localKey];
            changed = true;
          }
        }
        if (changed) writeJsonAtomic(ovPath, ov);
      }
    });
  }

  // 4. suspended.json
  const suspPath = path.join(dataDir, "suspended.json");
  if (fs.existsSync(suspPath)) withFileLock(suspPath, () => {
    const ss = readJson(suspPath, null);
    const snap = ss?.byMachine?.[machine || ""];
    if (snap && Array.isArray(snap.entries)) {
      const nextEntries = snap.entries.filter((e) => !(String(e?.sessionId || "") === id && String(e?.agent || "").toLowerCase() === normAgent));
      if (nextEntries.length !== snap.entries.length) {
        if (nextEntries.length) snap.entries = nextEntries;
        else delete ss.byMachine[machine || ""];
        writeJsonAtomic(suspPath, ss);
      }
    }
  });

  // 5. cache.json or cache-remote-<machine>.json + index-meta.json
  if (machine) {
    const rf = path.join(dataDir, `cache-remote-${String(machine).replace(/[^A-Za-z0-9._-]+/g, "_")}.json`);
    if (fs.existsSync(rf)) {
      const rj = readJson(rf, null);
      if (Array.isArray(rj?.sessions)) {
        const next = rj.sessions.filter((s) => !(String(s?.id || "") === id && String(s?.agent || "").toLowerCase() === normAgent));
        if (next.length !== rj.sessions.length) {
          rj.sessions = next;
          writeJsonAtomic(rf, rj);
        }
      }
    }
  } else {
    const metaPath = path.join(dataDir, "index-meta.json");
    if (fs.existsSync(metaPath)) {
      const meta = readJson(metaPath, {});
      meta.fp = "";
      writeJsonAtomic(metaPath, meta);
    }
    const cachePath = path.join(dataDir, "cache.json");
    if (fs.existsSync(cachePath)) {
      const cached = readJson(cachePath, null);
      if (cached && typeof cached === "object") {
        cached.ts = 0;
        for (const list of ["sessions", "trashed"]) {
          if (Array.isArray(cached[list])) cached[list] = cached[list].filter((s) => !(String(s?.id || "") === id && String(s?.agent || "").toLowerCase() === normAgent));
        }
        writeJsonAtomic(cachePath, cached);
      }
    }
  }
}

/**
 * Permanently delete a session from local disk & CLI SQLite stores (irreversible).
 * Strictly validates `id` and confines every filesystem removal to its CLI root directory.
 * Answers ok only when nothing of it is left. What it is listed by goes last, so after a failure it can be deleted again.
 */
export async function purgeLocalSession({ homeDir = os.homedir(), dataDir = "", agent, id, sourcePath = "" } = {}) {
  const normAgent = String(agent ?? "").trim().toLowerCase();
  const sid = String(id ?? "").trim();
  if (!normAgent || !isSafeSessionId(sid)) {
    return { ok: false, reason: "无效的会话类型或 ID，已拒绝删除" };
  }
  const files = { removed: [], left: [] };
  const checkFiles = () => { if (files.left.length) throw new Error(`删不掉 ${files.left.join("、")}`); };
  let removedDbRows = 0;

  try {
    if (normAgent === "antigravity") {
      const agyRoot = path.join(homeDir, ".gemini/antigravity-cli");
      removedDbRows = await runSqliteTx(path.join(agyRoot, "conversation_summaries.db"), (db) => {
        const n = eraseRows(db, [
          ["DELETE FROM conversation_summaries WHERE conversation_id = ?", [sid]],
          ["DELETE FROM conversation_parents WHERE conversation_id = ? OR parent_id = ?", [sid, sid]],
          ["DELETE FROM conversations_fts WHERE conversation_id = ?", [sid]],
        ]);
        for (const rel of [
          `conversations/${sid}.db`,
          `conversations/${sid}.db-wal`,
          `conversations/${sid}.db-shm`,
          `conversations/${sid}.pb`,
          `brain/${sid}`,
          `annotations/${sid}.pbtxt`,
          `presence/${sid}.lock`,
          `implicit/${sid}.pb`,
        ]) {
          removePathSafe(path.join(agyRoot, rel), agyRoot, files);
        }
        checkFiles();
        return n;
      });
    } else if (normAgent === "claude") {
      const claudeRoot = path.join(homeDir, ".claude");
      const trashRoot = path.join(dataDir, "trash");
      const trashed = dataDir && fs.existsSync(trashRoot) ? fs.readdirSync(trashRoot).map((at) => path.join(trashRoot, at, `${sid}.jsonl`)) : [];
      const found = findAllClaudeJsonls(homeDir, sid);
      pruneJsonlLines(path.join(claudeRoot, "history.jsonl"), (o) => String(o?.sessionId || "").trim() === sid, files);
      for (const fp of found) removePathSafe(fp.slice(0, -6), claudeRoot, files);
      for (const fp of trashed) removePathSafe(fp.slice(0, -6), trashRoot, files);
      checkFiles();
      for (const fp of [...found, sourcePath]) removePathSafe(fp, claudeRoot, files);
      for (const fp of trashed) removePathSafe(fp, trashRoot, files);
    } else if (normAgent === "codex") {
      const codexRoot = path.join(homeDir, ".codex");
      removedDbRows = await runSqliteTx(path.join(codexRoot, "state_5.sqlite"), (db) => {
        let rolloutPath = "";
        try { rolloutPath = String(db?.prepare("SELECT rollout_path FROM threads WHERE id = ?").get(sid)?.rollout_path ?? ""); } catch {}
        const n = eraseRows(db, [
          ["DELETE FROM thread_dynamic_tools WHERE thread_id = ?", [sid]],
          ["DELETE FROM thread_spawn_edges WHERE parent_thread_id = ? OR child_thread_id = ?", [sid, sid]],
          ["DELETE FROM thread_attachments WHERE thread_id = ?", [sid]],
          ["DELETE FROM guardian_review_feedback WHERE thread_id = ?", [sid]],
          ["DELETE FROM thread_read_receipts WHERE thread_id = ?", [sid]],
          ["DELETE FROM session_model_ids WHERE session_id = ?", [sid]],
          ["DELETE FROM threads WHERE id = ?", [sid]],
        ]);
        pruneJsonlLines(path.join(codexRoot, "session_index.jsonl"), (o) => String(o?.id || "").trim() === sid, files);
        pruneJsonlLines(path.join(codexRoot, "history.jsonl"), (o) => String(o?.session_id || "").trim() === sid, files);
        checkFiles();
        for (const cand of [rolloutPath, sourcePath]) removePathSafe(cand, codexRoot, files);
        checkFiles();
        return n;
      });
    } else if (normAgent === "opencode") {
      removedDbRows = await runSqliteTx(path.join(homeDir, ".local/share/opencode/opencode.db"), (db) => eraseRows(db, [
        ["UPDATE automation SET session_id = NULL WHERE session_id = ?", [sid]],
        ["DELETE FROM instruction_entry WHERE session_id = ?", [sid]],
        ["DELETE FROM instruction_state WHERE session_id = ?", [sid]],
        ["DELETE FROM session_inbox WHERE session_id = ?", [sid]],
        ["DELETE FROM blob_ref WHERE session_id = ?", [sid]],
        ["DELETE FROM session_part WHERE session_id = ?", [sid]],
        ["DELETE FROM session_message WHERE session_id = ?", [sid]],
        ["DELETE FROM job WHERE session_id = ? OR child_session_id = ?", [sid, sid]],
        ["DELETE FROM blob_v2 WHERE session_id = ?", [sid]],
        ["DELETE FROM event WHERE aggregate_id = ?", [sid]],
        ["DELETE FROM event_sequence WHERE aggregate_id = ?", [sid]],
        ["DELETE FROM session_v2 WHERE id = ?", [sid]],
      ]));
    } else if (normAgent === "pi") {
      const piRoot = path.join(homeDir, ".pi/agent/sessions");
      for (const fp of findPiJsonls(homeDir, sid, sourcePath)) {
        removePathSafe(fp, piRoot, files);
      }
    }
    checkFiles();
  } catch (e) {
    return { ok: false, agent: normAgent, id: sid, reason: `没删掉，会话还在：${e?.message ?? e}。处理后请再删一次` };
  }

  if (dataDir) {
    cleanWorkbenchMetadataForSession(dataDir, { machine: "", agent: normAgent, id: sid });
  }
  return { ok: true, agent: normAgent, id: sid, removedFiles: files.removed, removedDbRows };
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

// pid -> when it started. Windows does not say when, so there the program's name has to do.
function runningProcesses() {
  if (process.platform === "win32") {
    const out = execFileSync("tasklist", ["/FO", "CSV", "/NH"], { encoding: "utf8", timeout: 8000, windowsHide: true });
    return new Map([...out.matchAll(/^"(?:claude|node|bun)[^"]*","(\d+)"/gim)].map((m) => [Number(m[1]), 0]));
  }
  const out = execFileSync("ps", ["-A", "-o", "pid=", "-o", "lstart="], { encoding: "utf8", timeout: 8000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  return new Map([...out.matchAll(/^\s*(\d+)\s+(.+?)\s*$/gm)].map((m) => [Number(m[1]), Date.parse(`${m[2]} UTC`)]));
}

// Session id -> pid of every Claude running on this computer, in whichever window or terminal: Claude keeps a note per process.
// A note a crash left behind does not count: its pid is gone, or belongs to a process that started after the note was last written.
// shortcut: only Claude leaves such notes; other agents are seen only in this window's terminals, until they do too.
export function runningClaude(homeDir = os.homedir()) {
  const dir = path.join(homeDir, ".claude/sessions");
  const running = new Map();
  let names = [], started = null;
  try { names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)); } catch {}
  for (const name of names) {
    try {
      const file = path.join(dir, name);
      const { pid, sessionId } = JSON.parse(fs.readFileSync(file, "utf8"));
      started ??= runningProcesses();
      if (sessionId && started.get(pid) <= fs.statSync(file).mtimeMs + 10000) running.set(String(sessionId), pid);
    } catch {}
  }
  return running;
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

// Never over a file that is already there.
function moveFile(from, to) {
  if (!fs.existsSync(from) || fs.existsSync(to)) return false;
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    return true;
  } catch {
    return false;
  }
}

/** Where a deleted Claude session's file belongs. Older deletes did not note it; Claude names the folder after the directory. */
export function trashedClaudeOrigin({ homeDir, id, directory, meta }) {
  if (meta?.from) return meta.from;
  const projectDir = path.join(homeDir, ".claude/projects", String(directory ?? "").replace(/[^A-Za-z0-9]/g, "-"));
  return directory && fs.existsSync(projectDir) ? path.join(projectDir, `${id}.jsonl`) : "";
}

// What `action` changes in the records, and which files it moves to or from the trash. The CLIs' own stores are not
// touched here but listed in `native`: a busy one can keep its caller waiting for seconds.
function changeRecords(ov, { overridesPath, action, payload, items, homeDir, running, now, trashBase }) {
  ov.titles ??= {};
  ov.archived ??= {};
  ov.deleted ??= {};
  ov.pinned ??= {};
  ov.deletedMeta ??= {};

  const trashBatchDir = path.join(trashBase, String(now));
  const native = [];
  const done = { affected: 0, movedTrashFiles: [], failed: [], nativeSynced: false, nativeLiveApi: false };
  const sync = (...args) => native.push(async () => { if (await runSqliteWrite(...args) && action === "rename") done.nativeSynced = true; });

  for (const item of items) {
    if (!item?.id || !item?.agent) continue;
    const agent = String(item.agent).toLowerCase();
    const id = String(item.id);
    const key = sessionItemKey({ agent, id });
    done.affected++;

    if (action === "rename") {
      const nextTitle = cleanSessionTitle(payload.title || "", String(payload.title || "").trim());
      if (nextTitle) ov.titles[key] = nextTitle;
      else delete ov.titles[key];

      if (agent === "claude") {
        const fp = findClaudeJsonl(homeDir, id);
        if (fp) {
          try {
            fs.appendFileSync(fp, JSON.stringify({ type: "custom-title", customTitle: nextTitle, sessionId: id }) + "\n", "utf8");
            done.nativeSynced = true;
          } catch {}
        }
      } else if (agent === "codex") {
        sync(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET name = ? WHERE id = ?", [nextTitle, id]);
        if (appendCodexSessionIndex(homeDir, id, nextTitle)) done.nativeSynced = true;
      } else if (agent === "antigravity") {
        if (updateAgyAnnotationTitle(homeDir, id, nextTitle)) done.nativeSynced = true;
        sync(path.join(homeDir, ".gemini/antigravity-cli/conversation_summaries.db"), "UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?", [nextTitle, id]);
        native.push(async () => { if (await updateAgyLiveApi(id, nextTitle)) done.nativeSynced = done.nativeLiveApi = true; });
      } else if (agent === "opencode") {
        sync(path.join(homeDir, ".local/share/opencode/opencode.db"), "UPDATE session_v2 SET title = ? WHERE id = ?", [nextTitle, id]);
      }
    } else if (action === "archive") {
      ov.archived[key] = now;
      if (agent === "codex") {
        sync(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET archived = 1, archived_at = ? WHERE id = ?", [Math.floor(now / 1000), id]);
      } else if (agent === "opencode") {
        sync(path.join(homeDir, ".local/share/opencode/opencode.db"), "UPDATE session_v2 SET time_archived = ? WHERE id = ?", [now, id]);
      }
    } else if (action === "unarchive") {
      delete ov.archived[key];
      if (agent === "codex") {
        sync(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET archived = 0, archived_at = NULL WHERE id = ?", [id]);
      } else if (agent === "opencode") {
        sync(path.join(homeDir, ".local/share/opencode/opencode.db"), "UPDATE session_v2 SET time_archived = NULL WHERE id = ?", [id]);
      }
    } else if (action === "pin") {
      ov.pinned[key] = true;
    } else if (action === "unpin") {
      ov.pinned[key] = false;
    } else if (action === "delete") {
      // Deleted twice, for example from two windows: the first one noted what restore needs.
      if (ov.deleted[key]) continue;
      if (agent === "claude" && running.has(id)) { done.failed.push({ agent, id }); continue; }
      const file = agent === "claude" ? findClaudeJsonl(homeDir, id) : null;
      ov.deletedMeta[key] = {
        archived: ov.archived[key] ?? (item.archived ? now : null),
        title: ov.titles[key] ?? null,
        pinned: Object.prototype.hasOwnProperty.call(ov.pinned, key) ? ov.pinned[key] : null,
        from: file,
      };
      ov.deleted[key] = now;
      delete ov.archived[key];
      delete ov.titles[key];
      delete ov.pinned[key];

      if (file) {
        // Saved before the file moves, so a delete that is cut short can still be restored.
        writeJsonAtomic(overridesPath, ov);
        for (const from of [file, file.slice(0, -6)]) {
          const to = path.join(trashBatchDir, path.basename(from));
          if (moveFile(from, to)) done.movedTrashFiles.push({ from, to });
        }
      } else if (agent === "codex") {
        sync(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET archived = 1, archived_at = ? WHERE id = ?", [Math.floor(now / 1000), id]);
      } else if (agent === "opencode") {
        sync(path.join(homeDir, ".local/share/opencode/opencode.db"), "UPDATE session_v2 SET time_archived = ? WHERE id = ?", [now, id]);
      }
      // Antigravity: soft-delete via ov.deleted[key] only (never hard-DELETE SQLite row so Undo restore is 100% lossless!)
    } else if (action === "restore") {
      const prevMeta = ov.deletedMeta[key] || null;
      if (agent === "claude") {
        const from = trashedClaudeOrigin({ homeDir, id, directory: item.directory, meta: prevMeta });
        const to = path.join(trashBase, String(ov.deleted[key]), `${id}.jsonl`);
        // The transcript goes last: while it is still in the trash, this can be run again.
        if (from && !fs.existsSync(from)) {
          moveFile(to.slice(0, -6), from.slice(0, -6));
          moveFile(to, from);
        }
        if (fs.existsSync(to) || !findClaudeJsonl(homeDir, id)) {
          done.failed.push({ agent, id });
          continue;
        }
      }
      delete ov.deleted[key];
      delete ov.deletedMeta[key];
      if (prevMeta) {
        if (prevMeta.archived) ov.archived[key] = prevMeta.archived;
        if (prevMeta.title) ov.titles[key] = prevMeta.title;
        if (prevMeta.pinned !== null) ov.pinned[key] = prevMeta.pinned;
      }
      const wasArchived = Boolean(prevMeta?.archived);
      if (agent === "codex" && !wasArchived) {
        sync(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET archived = 0, archived_at = NULL WHERE id = ?", [id]);
      } else if (agent === "opencode" && !wasArchived) {
        sync(path.join(homeDir, ".local/share/opencode/opencode.db"), "UPDATE session_v2 SET time_archived = NULL WHERE id = ?", [id]);
      }
    }
  }
  writeJsonAtomic(overridesPath, ov);
  return { native, done };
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
  const running = action === "running" || action === "delete" ? runningClaude(homeDir) : null;
  if (action === "running") return { ok: true, action, running: [...running].map(([id, pid]) => ({ agent: "claude", id, pid })) };

  const items = Array.isArray(payload.items) ? payload.items : [];
  const now = Date.now();
  const trashBase = payload.trashDir || path.join(path.dirname(overridesPath), "trash");

  if (action === "prune") {
    const pruned = pruneTrashDir(trashBase, { now });
    return { ok: true, action: "prune", ...pruned };
  }
  if (action === "purge") {
    const dataDir = path.dirname(overridesPath);
    const purged = [];
    for (const item of items) {
      if (!item?.id || !item?.agent) continue;
      purged.push(await purgeLocalSession({ homeDir, dataDir, agent: item.agent, id: item.id, sourcePath: item.source_path || "" }));
    }
    return { ok: purged.every((r) => r.ok), action: "purge", affected: purged.length, results: purged };
  }

  const { native, done } = withFileLock(overridesPath, () => (
    changeRecords(readRecords(overridesPath), { overridesPath, action, payload, items, homeDir, running, now, trashBase })
  ));
  for (const write of native) await write();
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

  return { ok: true, action, ...done };
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [overridesPath, cachePath, action, jsonPayload] = process.argv.slice(2);
  if (!overridesPath || !action) process.exit(2);
  let payload = {};
  try { payload = jsonPayload ? JSON.parse(jsonPayload) : {}; } catch {}
  try {
    console.log(JSON.stringify(await applySessionOp({ overridesPath, cachePath, action, payload })));
  } catch (e) {
    // The panel shows the last line.
    console.error(String(e?.message ?? e));
    process.exitCode = 1;
  }
}
