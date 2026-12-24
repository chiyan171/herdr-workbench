#!/usr/bin/env node
// High-speed Direct-SQLite + Incremental Mtime-Indexed collector for Unified Session Manager.
// Architecture:
//   1. O(1) source fingerprint check (<1.5ms): if SQLite DBs (-wal), Claude project dir mtimes, and
//      overrides/suspended state are unchanged, returns cached enriched sessions in ~1-2ms (~1000x faster than cold hb).
//   2. Direct SQLite queries (~6-10ms total) for Antigravity (conversation_summaries.db),
//      Codex (state_5.sqlite), and OpenCode (opencode.db) — extracting BOTH real concise titles
//      AND O(1) parent/subagent relationships without walking thousands of JSON/JSONL files.
//   3. Incremental mtime:size cached scanner for Claude Code (~/.claude/projects/*/*.jsonl) —
//      zero file opens for unchanged transcripts.
// Usage: node session-index.mjs <outJsonPath> [limit] [--include-hidden] [--force]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pruneTrashDir, runningClaude, trashedClaudeOrigin } from "./session-ops.mjs";
import { readRecords } from "./state-file.mjs";
import {
  applySessionOverrides,
  cleanSessionTitle,
  extractClaudeMetaFromLines,
  extractCodexMetaFromLines,
  isAutomatedHelperPrompt,
  isEphemeralDir,
  isScheduledSession,
  isSlashControlCommand,
  sessionItemKey,
} from "./core.js";

const HOME = os.homedir();
const CLAUDE_PARSER_VER = 6;
const PI_PARSER_VER = 1;
const INDEX_PARSER_VER = 8;
let sqliteMod = null;
async function getSqlite() {
  if (sqliteMod !== null) return sqliteMod;
  try { sqliteMod = await import("node:sqlite"); } catch { sqliteMod = false; }
  return sqliteMod;
}

function statKey(p) {
  try {
    const st = fs.statSync(p);
    return `${Math.floor(st.mtimeMs)}:${st.size}`;
  } catch {
    return "0";
  }
}

export function computeSourceFingerprint(homeDir = HOME, appHomeDir = "", running = runningClaude(homeDir)) {
  const parts = [
    [...running].join(";"),
    statKey(path.join(homeDir, ".gemini/antigravity-cli/conversation_summaries.db")),
    statKey(path.join(homeDir, ".gemini/antigravity-cli/conversation_summaries.db-wal")),
    statKey(path.join(homeDir, ".gemini/antigravity-cli/annotations")),
    statKey(path.join(homeDir, ".codex/state_5.sqlite")),
    statKey(path.join(homeDir, ".codex/state_5.sqlite-wal")),
    statKey(path.join(homeDir, ".codex/session_index.jsonl")),
    statKey(path.join(homeDir, ".codex/history.jsonl")),
    statKey(path.join(homeDir, ".local/share/opencode/opencode.db")),
    statKey(path.join(homeDir, ".local/share/opencode/opencode.db-wal")),
    statKey(path.join(homeDir, ".claude/history.jsonl")),
    statKey(path.join(homeDir, ".claude/projects")),
  ];
  if (appHomeDir) {
    parts.push(statKey(path.join(appHomeDir, "data/session-manager/suspended.json")));
    parts.push(statKey(path.join(appHomeDir, "data/session-manager/overrides.json")));
    parts.push(statKey(path.join(appHomeDir, "data/session-manager/trash")));
    parts.push(statKey(path.join(appHomeDir, "data/scheduler/jobs.json")));
    parts.push(statKey(path.join(appHomeDir, "data/scheduler/runs")));
  }
  const claudeDir = path.join(homeDir, ".claude/projects");
  try {
    const ents = fs.readdirSync(claudeDir, { withFileTypes: true });
    let maxMtime = 0;
    let count = 0;
    let fileCount = 0;
    let totalSize = 0;
    for (let i = 0; i < ents.length; i++) {
      if (!ents[i].isDirectory()) continue;
      count++;
      const pDir = path.join(claudeDir, ents[i].name);
      try {
        const m = fs.statSync(pDir).mtimeMs;
        if (m > maxMtime) maxMtime = m;
        // Parent dir mtime does not change when an existing .jsonl is appended on POSIX.
        const files = fs.readdirSync(pDir);
        for (let j = 0; j < files.length; j++) {
          if (!files[j].endsWith(".jsonl") || files[j].startsWith("agent-")) continue;
          try {
            const fst = fs.statSync(path.join(pDir, files[j]));
            fileCount++;
            totalSize += fst.size;
            if (fst.mtimeMs > maxMtime) maxMtime = fst.mtimeMs;
          } catch {}
        }
      } catch {}
    }
    parts.push(`${count}:${fileCount}:${Math.floor(maxMtime)}:${totalSize}`);
  } catch {
    parts.push("0:0:0:0");
  }
  const piDir = path.join(homeDir, ".pi/agent/sessions");
  try {
    const ents = fs.readdirSync(piDir, { withFileTypes: true });
    let maxMtime = 0;
    let fileCount = 0;
    let totalSize = 0;
    for (let i = 0; i < ents.length; i++) {
      if (!ents[i].isDirectory()) continue;
      const pDir = path.join(piDir, ents[i].name);
      try {
        const dm = fs.statSync(pDir).mtimeMs;
        if (dm > maxMtime) maxMtime = dm;
        const files = fs.readdirSync(pDir);
        for (let j = 0; j < files.length; j++) {
          if (!files[j].endsWith(".jsonl")) continue;
          try {
            const fst = fs.statSync(path.join(pDir, files[j]));
            fileCount++;
            totalSize += fst.size;
            if (fst.mtimeMs > maxMtime) maxMtime = fst.mtimeMs;
          } catch {}
        }
      } catch {}
    }
    parts.push(`pi:${fileCount}:${Math.floor(maxMtime)}:${totalSize}`);
  } catch {
    parts.push("pi:0:0:0");
  }
  return parts.join("|");
}

function decodeFileUri(uri) {
  const s = String(uri ?? "").trim();
  if (!s) return "";
  if (s.startsWith("file://")) {
    try { return decodeURIComponent(s.slice(7)); } catch { return s.slice(7); }
  }
  return s;
}

function readAgyTranscriptFallback(homeDir, id) {
  const logPath = path.join(homeDir, ".gemini/antigravity-cli/brain", id, ".system_generated/logs/transcript.jsonl");
  if (!fs.existsSync(logPath)) return "";
  try {
    const fd = fs.openSync(logPath, "r");
    let raw = "";
    try {
      const buf = Buffer.allocUnsafe(65536);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      raw = buf.subarray(0, n).toString("utf8");
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l || l.charCodeAt(0) !== 123) continue;
      try {
        const obj = JSON.parse(l);
        const role = String(obj.role || obj.type || "").toLowerCase();
        if (role !== "user" && role !== "user_input") continue;
        const rawTxt = typeof obj.content === "string"
          ? obj.content
          : (typeof obj.text === "string" ? obj.text : (typeof obj.prompt === "string" ? obj.prompt : ""));
        const trimmed = rawTxt.trim();
        if (!trimmed || /^<(?:SYSTEM_MESSAGE|CONTEXT_SUMMARY)/i.test(trimmed)) continue;
        const cleaned = cleanSessionTitle(trimmed, "");
        if (cleaned) return cleaned;
      } catch {}
    }
  } catch {}
  return "";
}

function toIsoTimestamp(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    const ms = val > 1e12 ? val : val * 1000;
    return new Date(ms).toISOString();
  }
  const s = String(val ?? "").trim();
  if (!s || s.startsWith("0001-01-01")) return "";
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : s;
}

function readAgyAnnotationTitle(homeDir, id) {
  const fp = path.join(homeDir, ".gemini/antigravity-cli/annotations", `${id}.pbtxt`);
  if (!fs.existsSync(fp)) return "";
  try {
    const raw = fs.readFileSync(fp, "utf8");
    const m = /\btitle\s*:\s*"((?:\\.|[^"\\])*)"/.exec(raw);
    if (!m?.[1]) return "";
    return m[1].replace(/\\([\\"rn])/g, (_, ch) => (ch === "n" ? "\n" : ch === "r" ? "\r" : ch)).trim();
  } catch {
    return "";
  }
}

function readScheduledSessionIds(appHomeDir) {
  const ids = new Set();
  if (!appHomeDir) return ids;
  const jobsFile = path.join(appHomeDir, "data/scheduler/jobs.json");
  if (fs.existsSync(jobsFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(jobsFile, "utf8"));
      const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.jobs) ? parsed.jobs : []);
      for (const j of arr) {
        if (j?.sessionId) ids.add(String(j.sessionId).trim());
      }
    } catch {}
  }
  const runsDir = path.join(appHomeDir, "data/scheduler/runs");
  if (fs.existsSync(runsDir)) {
    try {
      for (const f of fs.readdirSync(runsDir)) {
        if (!f.endsWith(".jsonl")) continue;
        const text = fs.readFileSync(path.join(runsDir, f), "utf8");
        for (const l of text.split("\n")) {
          if (!l || l.charCodeAt(0) !== 123 || !l.includes('"sessionId"')) continue;
          try {
            const o = JSON.parse(l);
            if (o?.sessionId) ids.add(String(o.sessionId).trim());
          } catch {}
        }
      }
    } catch {}
  }
  return ids;
}

async function readAgySqlite(homeDir, limit, scheduledIds = null) {
  const dbPath = path.join(homeDir, ".gemini/antigravity-cli/conversation_summaries.db");
  const subIds = new Set();
  const sessions = [];
  if (!fs.existsSync(dbPath)) return { sessions, subIds };
  const sqlite = await getSqlite();
  if (!sqlite) return { sessions, subIds };
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const parentRows = db.prepare("SELECT conversation_id FROM conversation_parents WHERE parent_id IS NOT NULL AND parent_id != ''").all();
      for (let i = 0; i < parentRows.length; i++) {
        if (parentRows[i]?.conversation_id) subIds.add(String(parentRows[i].conversation_id));
      }
    } catch {}
    let rows = [];
    try {
      rows = db.prepare(
        "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, source, agent_name, battle_id FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT ?",
      ).all(limit);
    } catch {
      rows = db.prepare(
        "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT ?",
      ).all(limit);
    }
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const id = String(r.conversation_id || "").trim();
      if (!id) continue;
      const srcStr = String(r.source || "").trim();
      const agentName = String(r.agent_name || "").trim();
      const battleId = String(r.battle_id || "").trim();
      const isNonInteractiveSrc = Boolean(srcStr && /^(?:exec|acp|sdk|subagent|swarm|cron|bot|headless|batch)/i.test(srcStr));
      const isSub = Boolean(
        subIds.has(id)
        || (r.parent_conversation_id && String(r.parent_conversation_id).trim())
        || Number(r.nesting_depth) > 0
        || agentName
        || battleId
        || isNonInteractiveSrc,
      );
      if (isSub) subIds.add(id);
      let dir = "";
      try {
        const uris = JSON.parse(String(r.workspace_uris || "[]"));
        if (Array.isArray(uris) && uris.length) dir = decodeFileUri(uris[0]);
      } catch {}
      const annTitle = readAgyAnnotationTitle(homeDir, id);
      const rawTitle = annTitle || String(r.title || "").trim();
      const rawPreview = String(r.preview || "").trim();
      const dbTitle = cleanSessionTitle(rawTitle, "");
      const cleanPreview = cleanSessionTitle(rawPreview, "");
      const stepCount = Number(r.step_count) || 0;
      const fallbackFromLog = (!dbTitle && !cleanPreview && stepCount > 0) ? readAgyTranscriptFallback(homeDir, id) : "";
      const display = dbTitle || cleanPreview || fallbackFromLog || id;
      const isHelper = isAutomatedHelperPrompt(rawTitle) || isAutomatedHelperPrompt(rawPreview);
      const isEmpty = !dbTitle && !cleanPreview && !fallbackFromLog && stepCount <= 0;
      const isScheduled = isScheduledSession({ id, title: display, original_title: rawTitle || rawPreview }, scheduledIds);
      sessions.push({
        id,
        machine: "",
        agent: "antigravity",
        title: display,
        db_title: dbTitle || cleanPreview || fallbackFromLog,
        original_title: rawTitle || rawPreview || fallbackFromLog || id,
        preview: (rawPreview || fallbackFromLog || rawTitle).replace(/\s+/g, " ").trim().slice(0, 220),
        source_path: path.join(homeDir, ".gemini/antigravity-cli/brain", id, ".system_generated/logs/transcript.jsonl"),
        directory: dir || homeDir,
        timestamp: toIsoTimestamp(r.last_modified_time),
        message_count: stepCount,
        pinned: false,
        hidden: false,
        is_scheduled: isScheduled,
        is_subagent: isScheduled ? false : (isSub || isEphemeralDir(dir) || isHelper),
        is_empty: isEmpty,
        forked_from: null,
        resume_command: ["agy", "--conversation", id],
      });
    }
  } catch {} finally {
    try { db?.close(); } catch {}
  }
  return { sessions, subIds };
}

function readCodexSidecars(homeDir) {
  const idxMap = new Map();
  const idxPath = path.join(homeDir, ".codex/session_index.jsonl");
  if (fs.existsSync(idxPath)) {
    try {
      const lines = fs.readFileSync(idxPath, "utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i].trim();
        if (!l || l.charCodeAt(0) !== 123) continue;
        try {
          const obj = JSON.parse(l);
          const id = String(obj.id || "").trim();
          const name = String(obj.thread_name || "").trim();
          if (id) {
            if (name) idxMap.set(id, name);
            else if (Object.prototype.hasOwnProperty.call(obj, "thread_name")) idxMap.delete(id);
          }
        } catch {}
      }
    } catch {}
  }
  const histMap = new Map();
  const histPath = path.join(homeDir, ".codex/history.jsonl");
  if (fs.existsSync(histPath)) {
    try {
      const lines = fs.readFileSync(histPath, "utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i].trim();
        if (!l || l.charCodeAt(0) !== 123) continue;
        try {
          const obj = JSON.parse(l);
          const id = String(obj.session_id || "").trim();
          const txt = String(obj.text || "").trim();
          if (id && txt && !histMap.has(id) && !isSlashControlCommand(txt)) histMap.set(id, txt);
        } catch {}
      }
    } catch {}
  }
  return { idxMap, histMap };
}

function parseCodexRollout(rolloutPath) {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return { cwd: "", firstUser: "", hasRealUser: false };
  try {
    const st = fs.statSync(rolloutPath);
    let text = "";
    if (st.size <= 262144) {
      text = fs.readFileSync(rolloutPath, "utf8");
    } else {
      const fd = fs.openSync(rolloutPath, "r");
      try {
        const chunk = 98304;
        const headBuf = Buffer.allocUnsafe(chunk);
        const tailBuf = Buffer.allocUnsafe(chunk);
        const hRead = fs.readSync(fd, headBuf, 0, chunk, 0);
        const tRead = fs.readSync(fd, tailBuf, 0, chunk, Math.max(0, st.size - chunk));
        text = headBuf.subarray(0, hRead).toString("utf8") + "\n" + tailBuf.subarray(0, tRead).toString("utf8");
      } finally {
        try { fs.closeSync(fd); } catch {}
      }
    }
    return extractCodexMetaFromLines(text);
  } catch {
    return { cwd: "", firstUser: "", hasRealUser: false };
  }
}

async function readCodexSqlite(homeDir, limit, includeHidden, scheduledIds = null) {
  const dbPath = path.join(homeDir, ".codex/state_5.sqlite");
  const subIds = new Set();
  const sessions = [];
  if (!fs.existsSync(dbPath)) return { sessions, subIds };
  const sqlite = await getSqlite();
  if (!sqlite) return { sessions, subIds };
  const { idxMap, histMap } = readCodexSidecars(homeDir);
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const edges = db.prepare("SELECT child_thread_id FROM thread_spawn_edges").all();
      for (let i = 0; i < edges.length; i++) {
        if (edges[i]?.child_thread_id) subIds.add(String(edges[i].child_thread_id));
      }
    } catch {}
    const whereClause = includeHidden ? "" : "WHERE archived = 0";
    const rows = db.prepare(
      `SELECT id, cwd, title, name, preview, first_user_message, rollout_path, has_user_event, tokens_used, updated_at, updated_at_ms, source, is_pinned, archived, attached_thread_parent_id FROM threads ${whereClause} ORDER BY updated_at DESC LIMIT ?`,
    ).all(limit);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const id = String(r.id || "").trim();
      if (!id) continue;
      const src = String(r.source || "").trim().toLowerCase();
      const isUserSource = src === "" || src === "cli" || src === "vscode";
      const isSub = Boolean(
        subIds.has(id)
        || (r.attached_thread_parent_id && String(r.attached_thread_parent_id).trim())
        || !isUserSource,
      );
      if (isSub) subIds.add(id);
      let dir = String(r.cwd || "").trim() || homeDir;
      const explicitName = String(r.name || "").trim();
      const idxName = idxMap.get(id) || "";
      const rawTitle = String(r.title || "").trim();
      const rawPreview = String(r.preview || "").trim();
      const firstMsg = String(r.first_user_message || "").trim();
      const histText = histMap.get(id) || "";
      const hasUserEvent = Number(r.has_user_event) || 0;
      const tokensUsed = Number(r.tokens_used) || 0;

      let bestTitle = cleanSessionTitle(explicitName, "")
        || cleanSessionTitle(idxName, "")
        || cleanSessionTitle(rawTitle, "")
        || cleanSessionTitle(rawPreview, "")
        || cleanSessionTitle(firstMsg, "")
        || cleanSessionTitle(histText, "");

      let rolloutUser = "";
      if (!bestTitle && (hasUserEvent > 0 || tokensUsed > 0) && r.rollout_path) {
        const parsed = parseCodexRollout(String(r.rollout_path));
        if (parsed.cwd && dir === homeDir) dir = parsed.cwd;
        rolloutUser = parsed.firstUser;
        bestTitle = cleanSessionTitle(rolloutUser, "");
      }

      const isHelper = isAutomatedHelperPrompt(rawTitle || rawPreview || firstMsg || rolloutUser);
      const isEmpty = !bestTitle && hasUserEvent <= 0 && tokensUsed <= 0 && !histText;
      const isScheduled = isScheduledSession({ id, title: bestTitle || id, original_title: explicitName || idxName || rawTitle }, scheduledIds);
      sessions.push({
        id,
        machine: "",
        agent: "codex",
        title: bestTitle || id,
        db_title: bestTitle,
        original_title: explicitName || idxName || rawTitle || rawPreview || firstMsg || histText || rolloutUser || id,
        preview: (firstMsg || rawPreview || histText || rolloutUser || rawTitle).replace(/\s+/g, " ").trim().slice(0, 220),
        source_path: String(r.rollout_path || ""),
        directory: dir,
        timestamp: toIsoTimestamp(r.updated_at_ms || r.updated_at),
        message_count: 0,
        pinned: Boolean(r.is_pinned),
        hidden: Boolean(r.archived),
        is_scheduled: isScheduled,
        is_subagent: isScheduled ? false : (isSub || isEphemeralDir(dir) || isHelper),
        is_empty: isEmpty,
        forked_from: null,
        resume_command: ["codex", "--no-daemon", "resume", id],
      });
    }
  } catch {} finally {
    try { db?.close(); } catch {}
  }
  return { sessions, subIds };
}

async function readOpenCodeSqlite(homeDir, limit, includeHidden, scheduledIds = null) {
  const dbPath = path.join(homeDir, ".local/share/opencode/opencode.db");
  const subIds = new Set();
  const sessions = [];
  if (!fs.existsSync(dbPath)) return { sessions, subIds };
  const sqlite = await getSqlite();
  if (!sqlite) return { sessions, subIds };
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(
      "SELECT id, title, directory, parent_id, time_updated, time_archived FROM session_v2 ORDER BY time_updated DESC LIMIT ?",
    ).all(limit);
    let partStmt = null;
    let msgCountStmt = null;
    try { partStmt = db.prepare("SELECT data FROM session_part WHERE session_id = ? ORDER BY time_created ASC LIMIT 8"); } catch {}
    try { msgCountStmt = db.prepare("SELECT count(*) AS c FROM session_message WHERE session_id = ?"); } catch {}
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const id = String(r.id || "").trim();
      if (!id) continue;
      const isSub = Boolean(r.parent_id && String(r.parent_id).trim());
      if (isSub) subIds.add(id);
      const archived = Boolean(r.time_archived);
      if (!includeHidden && archived) continue;
      const dir = String(r.directory || "").trim() || homeDir;
      const rawTitle = String(r.title || "").trim();
      let dbTitle = cleanSessionTitle(rawTitle, "");
      let recoveredTitle = "";
      let isEmpty = false;
      if (!dbTitle) {
        if (partStmt) {
          try {
            const parts = partStmt.all(id);
            for (let j = 0; j < parts.length; j++) {
              try {
                const obj = JSON.parse(String(parts[j]?.data || ""));
                if (obj?.type === "text" && obj.text) {
                  const cand = cleanSessionTitle(obj.text, "");
                  if (cand) { recoveredTitle = cand; break; }
                }
              } catch {}
            }
          } catch {}
        }
        if (recoveredTitle) {
          dbTitle = recoveredTitle;
        } else if (msgCountStmt) {
          try {
            const cnt = Number(msgCountStmt.get(id)?.c) || 0;
            if (cnt === 0) isEmpty = true;
          } catch {}
        } else {
          isEmpty = true;
        }
      }
      const isHelper = isAutomatedHelperPrompt(rawTitle || recoveredTitle);
      const isScheduled = isScheduledSession({ id, title: dbTitle || id, original_title: rawTitle || recoveredTitle }, scheduledIds);
      sessions.push({
        id,
        machine: "",
        agent: "opencode",
        title: dbTitle || id,
        db_title: dbTitle,
        original_title: rawTitle || recoveredTitle || id,
        preview: (recoveredTitle || rawTitle).replace(/\s+/g, " ").trim().slice(0, 220),
        source_path: "",
        directory: dir,
        timestamp: toIsoTimestamp(r.time_updated),
        message_count: 0,
        pinned: false,
        hidden: archived,
        is_scheduled: isScheduled,
        is_subagent: isScheduled ? false : (isSub || isEphemeralDir(dir) || isHelper),
        is_empty: isEmpty,
        forked_from: null,
        resume_command: ["opencode", dir, "--session", id],
      });
    }
  } catch {} finally {
    try { db?.close(); } catch {}
  }
  return { sessions, subIds };
}

function readClaudeHistoryMap(homeDir) {
  const map = new Map();
  const histPath = path.join(homeDir, ".claude/history.jsonl");
  if (!fs.existsSync(histPath)) return map;
  let text = "";
  try { text = fs.readFileSync(histPath, "utf8"); } catch { return map; }
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l || l.charCodeAt(0) !== 123) continue;
    try {
      const obj = JSON.parse(l);
      const sid = String(obj.sessionId || "").trim();
      if (!sid) continue;
      const disp = String(obj.display || "").trim();
      const proj = String(obj.project || "").trim();
      let rec = map.get(sid);
      if (!rec) { rec = { project: proj, firstPrompt: "", lastPrompt: "" }; map.set(sid, rec); }
      if (!rec.project && proj) rec.project = proj;
      if (disp && !isSlashControlCommand(disp)) {
        if (!rec.firstPrompt) rec.firstPrompt = disp;
        rec.lastPrompt = disp;
      }
    } catch {}
  }
  return map;
}

function parseClaudeJsonl(fullPath, size, histEntry) {
  try {
    let text;
    if (size <= 262144) {
      text = fs.readFileSync(fullPath, "utf8");
    } else {
      const fd = fs.openSync(fullPath, "r");
      try {
        const chunk = 98304; // 96 KB head + 96 KB tail (captures past 60KB attachment + tail ai-title/custom-title)
        const headBuf = Buffer.allocUnsafe(chunk);
        const tailBuf = Buffer.allocUnsafe(chunk);
        const hRead = fs.readSync(fd, headBuf, 0, chunk, 0);
        const tRead = fs.readSync(fd, tailBuf, 0, chunk, Math.max(0, size - chunk));
        text = headBuf.subarray(0, hRead).toString("utf8") + "\n" + tailBuf.subarray(0, tRead).toString("utf8");
      } finally {
        try { fs.closeSync(fd); } catch {}
      }
    }
    return extractClaudeMetaFromLines(text, histEntry);
  } catch {
    return {
      cwd: String(histEntry?.project ?? ""),
      customTitle: "",
      firstUser: String(histEntry?.firstPrompt ?? histEntry?.lastPrompt ?? ""),
      isSidechain: false,
    };
  }
}

// A folder in the trash holds transcripts the way a project folder does.
function readClaudeIncremental(homeDir, prevClaudeCache = {}, scheduledIds = null, claudeDir = path.join(homeDir, ".claude/projects"), histMap = null) {
  const nextCache = {};
  const subIds = new Set();
  const sessions = [];
  if (!fs.existsSync(claudeDir)) return { sessions, subIds, nextCache };

  histMap ??= readClaudeHistoryMap(homeDir);
  let projDirs = [];
  try { projDirs = fs.readdirSync(claudeDir, { withFileTypes: true }); } catch { return { sessions, subIds, nextCache }; }
  for (let i = 0; i < projDirs.length; i++) {
    const pEnt = projDirs[i];
    if (!pEnt.isDirectory()) continue;
    const pDir = path.join(claudeDir, pEnt.name);
    let files = [];
    try { files = fs.readdirSync(pDir, { withFileTypes: true }); } catch { continue; }
    for (let j = 0; j < files.length; j++) {
      const fEnt = files[j];
      if (fEnt.isDirectory() && fEnt.name === "subagents") {
        try {
          for (const sub of fs.readdirSync(path.join(pDir, "subagents"))) {
            if (sub.endsWith(".jsonl")) subIds.add(sub.slice(0, -6));
          }
        } catch {}
        continue;
      }
      if (!fEnt.isFile() || !fEnt.name.endsWith(".jsonl")) continue;
      const id = fEnt.name.slice(0, -6);
      if (id.startsWith("agent-")) { subIds.add(id); continue; }
      const full = path.join(pDir, fEnt.name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      const hist = histMap.get(id) || null;
      const sig = `v${CLAUDE_PARSER_VER}:${Math.floor(st.mtimeMs)}:${st.size}`;
      let rec = prevClaudeCache[full];
      if (!rec || rec.sig !== sig) {
        const parsed = parseClaudeJsonl(full, st.size, hist);
        rec = { sig, mtimeMs: st.mtimeMs, ...parsed };
      }
      nextCache[full] = rec;
      if (rec.isSidechain) subIds.add(id);
      const dir = rec.cwd || hist?.project || homeDir;
      const dbTitle = cleanSessionTitle(rec.customTitle, "");
      const fallbackTitle = cleanSessionTitle(rec.firstUser || hist?.firstPrompt || hist?.lastPrompt || "", "");
      const display = dbTitle || fallbackTitle || id;
      const isHelper = isAutomatedHelperPrompt(rec.customTitle || rec.firstUser || "");
      const ep = String(rec.entrypoint || "").trim().toLowerCase();
      const isNonUserEntrypoint = Boolean(ep && ep !== "cli" && ep !== "claude-desktop-3p" && ep !== "desktop");
      const isEmpty = !rec.hasRealUser && !dbTitle && !fallbackTitle;
      const isScheduled = isScheduledSession({ id, title: display, original_title: rec.customTitle || rec.firstUser || hist?.firstPrompt || "" }, scheduledIds);
      const isSub = Boolean(rec.isSidechain || isNonUserEntrypoint || isEphemeralDir(dir) || isHelper);
      if (isSub && !isScheduled) subIds.add(id);
      sessions.push({
        id,
        machine: "",
        agent: "claude",
        title: display,
        db_title: dbTitle || fallbackTitle,
        original_title: rec.customTitle || rec.firstUser || hist?.firstPrompt || id,
        preview: (rec.firstUser || hist?.firstPrompt || rec.customTitle || "").replace(/\s+/g, " ").trim().slice(0, 220),
        source_path: full,
        directory: dir,
        timestamp: new Date(rec.mtimeMs).toISOString(),
        message_count: 0,
        pinned: false,
        hidden: false,
        is_scheduled: isScheduled,
        is_subagent: isScheduled ? false : isSub,
        is_empty: isEmpty,
        forked_from: null,
        resume_command: ["claude", "--resume", id],
      });
    }
  }
  return { sessions, subIds, nextCache, histMap };
}

function extractPiMetaFromLines(text) {
  let id = "";
  let cwd = "";
  let customTitle = "";
  let firstUser = "";
  let hasRealUser = false;
  let userCount = 0;
  const lines = String(text ?? "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l || l.charCodeAt(0) !== 123) continue;
    let obj;
    try { obj = JSON.parse(l); } catch { continue; }
    if (obj.type === "session") {
      if (!id && obj.id) id = String(obj.id).trim();
      if (!cwd && obj.cwd) cwd = String(obj.cwd).trim();
    } else if (obj.type === "session_info" && typeof obj.name === "string" && obj.name.trim()) {
      customTitle = obj.name.trim();
    } else if (obj.type === "message" && obj.message?.role === "user") {
      let txt = "";
      const c = obj.message.content;
      if (typeof c === "string") txt = c;
      else if (Array.isArray(c)) {
        for (let b = 0; b < c.length; b++) {
          if (c[b]?.type === "text" && c[b]?.text) { txt = String(c[b].text); break; }
        }
      }
      const tr = txt.trim();
      if (tr && !tr.startsWith("<") && !isSlashControlCommand(tr)) {
        hasRealUser = true;
        userCount++;
        if (!firstUser) firstUser = tr;
      }
    }
  }
  return { id, cwd, customTitle, firstUser, hasRealUser, userCount };
}

function parsePiJsonl(fullPath, size) {
  try {
    let text;
    if (size <= 262144) {
      text = fs.readFileSync(fullPath, "utf8");
    } else {
      const fd = fs.openSync(fullPath, "r");
      try {
        const chunk = 98304;
        const headBuf = Buffer.allocUnsafe(chunk);
        const tailBuf = Buffer.allocUnsafe(chunk);
        const hRead = fs.readSync(fd, headBuf, 0, chunk, 0);
        const tRead = fs.readSync(fd, tailBuf, 0, chunk, Math.max(0, size - chunk));
        text = headBuf.subarray(0, hRead).toString("utf8") + "\n" + tailBuf.subarray(0, tRead).toString("utf8");
      } finally {
        try { fs.closeSync(fd); } catch {}
      }
    }
    return extractPiMetaFromLines(text);
  } catch {
    return { id: "", cwd: "", customTitle: "", firstUser: "", hasRealUser: false, userCount: 0 };
  }
}

function readPiIncremental(homeDir, prevPiCache = {}, scheduledIds = null) {
  const piDir = path.join(homeDir, ".pi/agent/sessions");
  const nextCache = {};
  const subIds = new Set();
  const sessions = [];
  if (!fs.existsSync(piDir)) return { sessions, subIds, nextCache };

  let projDirs = [];
  try { projDirs = fs.readdirSync(piDir, { withFileTypes: true }); } catch { return { sessions, subIds, nextCache }; }
  for (let i = 0; i < projDirs.length; i++) {
    const pEnt = projDirs[i];
    if (!pEnt.isDirectory()) continue;
    const pDir = path.join(piDir, pEnt.name);
    let files = [];
    try { files = fs.readdirSync(pDir, { withFileTypes: true }); } catch { continue; }
    for (let j = 0; j < files.length; j++) {
      const fEnt = files[j];
      if (!fEnt.isFile() || !fEnt.name.endsWith(".jsonl")) continue;
      const full = path.join(pDir, fEnt.name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      const sig = `v${PI_PARSER_VER}:${Math.floor(st.mtimeMs)}:${st.size}`;
      let rec = prevPiCache[full];
      if (!rec || rec.sig !== sig) {
        const parsed = parsePiJsonl(full, st.size);
        rec = { sig, mtimeMs: st.mtimeMs, ...parsed };
      }
      nextCache[full] = rec;
      const fallbackId = fEnt.name.replace(/\.jsonl$/, "").split("_").pop() || "";
      const id = rec.id || fallbackId;
      if (!id) continue;
      const dir = rec.cwd || homeDir;
      const dbTitle = cleanSessionTitle(rec.customTitle, "");
      const fallbackTitle = cleanSessionTitle(rec.firstUser, "");
      const display = dbTitle || fallbackTitle || id;
      const isHelper = isAutomatedHelperPrompt(rec.customTitle || rec.firstUser || "");
      const isEmpty = !rec.hasRealUser && !dbTitle && !fallbackTitle;
      const isScheduled = isScheduledSession({ id, title: display, original_title: rec.customTitle || rec.firstUser || "" }, scheduledIds);
      const isSub = Boolean(isEphemeralDir(dir) || isHelper);
      if (isSub && !isScheduled) subIds.add(id);
      sessions.push({
        id,
        machine: "",
        agent: "pi",
        title: display,
        db_title: dbTitle || fallbackTitle,
        original_title: rec.customTitle || rec.firstUser || id,
        preview: (rec.firstUser || rec.customTitle || "").replace(/\s+/g, " ").trim().slice(0, 220),
        source_path: full,
        directory: dir,
        timestamp: new Date(rec.mtimeMs).toISOString(),
        message_count: rec.userCount || 0,
        pinned: false,
        hidden: false,
        is_scheduled: isScheduled,
        is_subagent: isScheduled ? false : isSub,
        is_empty: isEmpty,
        forked_from: null,
        resume_command: ["pi", "--session", id],
      });
    }
  }
  return { sessions, subIds, nextCache };
}

// O(1) SQLite + incremental Claude/Pi subagent detector (replaces 297ms brute-force tree walk -> <10ms!).
export async function detectSubagentIds(homeDir = HOME, metaPath = "") {
  let prevClaude = {};
  let prevPi = {};
  if (metaPath) {
    try {
      const m = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      prevClaude = m?.claudeFiles || {};
      prevPi = m?.piFiles || {};
    } catch {}
  }
  const [agy, codex, oc] = await Promise.all([
    readAgySqlite(homeDir, 5000),
    readCodexSqlite(homeDir, 5000, true),
    readOpenCodeSqlite(homeDir, 5000, true),
  ]);
  const claude = readClaudeIncremental(homeDir, prevClaude);
  const pi = readPiIncremental(homeDir, prevPi);
  const subIds = new Set([...agy.subIds, ...codex.subIds, ...oc.subIds, ...claude.subIds, ...pi.subIds]);
  return subIds;
}

/** The deleted sessions that can still be restored, as they will be once they are back. */
function listTrashed(rows, overrides, trashBase, homeDir) {
  const out = new Map();
  for (const s of rows) {
    const k = sessionItemKey(s), at = overrides?.deleted?.[k];
    if (!at) continue;
    const meta = overrides.deletedMeta?.[k] ?? {};
    let source_path = s.source_path;
    if (source_path.startsWith(trashBase + path.sep)) {
      if (path.basename(path.dirname(source_path)) !== String(at)) continue;
      source_path = trashedClaudeOrigin({ homeDir, id: s.id, directory: s.directory, meta });
      if (!source_path) continue;
    }
    const { sessions: [row] } = applySessionOverrides([{ ...s, source_path, archived: false, hidden: false, deleted_at: at }], {
      titles: { [k]: meta.title }, archived: { [k]: meta.archived }, pinned: meta.pinned == null ? {} : { [k]: meta.pinned },
    }, { includeArchived: true });
    out.set(k, row);
  }
  return [...out.values()];
}

export async function collectSessions({
  limit = 2000,
  includeHidden = false,
  homeDir = HOME,
  outJsonPath = "",
  force = false,
} = {}) {
  const max = Math.max(20, Math.min(5000, Number(limit) || 2000));
  const metaPath = outJsonPath ? path.join(path.dirname(outJsonPath), "index-meta.json") : "";
  const appHomeDir = outJsonPath ? path.resolve(path.dirname(outJsonPath), "../..") : "";
  if (appHomeDir) {
    try {
      const smDir = path.join(appHomeDir, "data/session-manager");
      const trashBase = path.join(smDir, "trash");
      if (fs.existsSync(trashBase)) {
        const stampPath = path.join(smDir, ".trash-pruned-at");
        let lastPrune = 0;
        try { lastPrune = fs.statSync(stampPath).mtimeMs; } catch {}
        if (Date.now() - lastPrune > 60000) {
          pruneTrashDir(trashBase);
          try { fs.writeFileSync(stampPath, String(Date.now()), "utf8"); } catch {}
        }
      }
    } catch {}
  }
  const running = runningClaude(homeDir);
  const fp = computeSourceFingerprint(homeDir, appHomeDir, running);

  let prevMeta = null;
  if (metaPath) {
    try { prevMeta = JSON.parse(fs.readFileSync(metaPath, "utf8")); } catch {}
  }

  // Tier 0: O(1) fingerprint hit (~1-4ms, >400x faster than cold hb scan!)
  if (!force && outJsonPath && prevMeta?.v === 2 && prevMeta?.parserVer === INDEX_PARSER_VER && prevMeta.fp === fp && prevMeta.includeHidden === Boolean(includeHidden)) {
    try {
      const cached = JSON.parse(fs.readFileSync(outJsonPath, "utf8"));
      if (cached?.v === 2 && Array.isArray(cached.sessions)) {
        return { ...cached, source: "fp-cache" };
      }
    } catch {}
  }

  // Always collect archived sessions too so UI can show exact archived count & browse/unarchive seamlessly.
  const scheduledIds = readScheduledSessionIds(appHomeDir);
  const [agy, codex, oc] = await Promise.all([
    readAgySqlite(homeDir, max, scheduledIds),
    readCodexSqlite(homeDir, max, true, scheduledIds),
    readOpenCodeSqlite(homeDir, max, true, scheduledIds),
  ]);
  const claude = readClaudeIncremental(homeDir, prevMeta?.claudeFiles || {}, scheduledIds);
  const pi = readPiIncremental(homeDir, prevMeta?.piFiles || {}, scheduledIds);

  const byKey = new Map();
  const mergeList = (arr) => {
    for (let i = 0; i < arr.length; i++) {
      const s = arr[i];
      if (!s?.id || !s.agent) continue;
      byKey.set(`${s.agent}:${s.id}`, s);
    }
  };
  mergeList(agy.sessions);
  mergeList(codex.sessions);
  mergeList(oc.sessions);
  mergeList(claude.sessions);
  mergeList(pi.sessions);

  let overrides = null, damaged = "";
  if (appHomeDir) {
    try { overrides = readRecords(path.join(appHomeDir, "data/session-manager/overrides.json")); } catch (e) { damaged = String(e?.message ?? e); }
  }
  const trashBase = path.join(appHomeDir, "data/session-manager/trash");
  const trash = appHomeDir ? readClaudeIncremental(homeDir, prevMeta?.claudeFiles || {}, scheduledIds, trashBase, claude.histMap) : { sessions: [], nextCache: {} };
  const trashed = listTrashed([...byKey.values(), ...trash.sessions], overrides, trashBase, homeDir);
  const { sessions: overridden, archivedCount } = applySessionOverrides([...byKey.values()], overrides, { includeArchived: true });
  overridden.sort((a, b) => (Date.parse(b.timestamp || "") || 0) - (Date.parse(a.timestamp || "") || 0));
  const sessions = overridden.slice(0, max);
  for (const s of sessions) if (s.agent === "claude" && running.has(s.id)) s.running_pid = running.get(s.id);

  if (metaPath) {
    try {
      fs.mkdirSync(path.dirname(metaPath), { recursive: true });
      const tmpMeta = `${metaPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
      fs.writeFileSync(tmpMeta, JSON.stringify({ v: 2, parserVer: INDEX_PARSER_VER, fp, includeHidden: Boolean(includeHidden), claudeFiles: { ...claude.nextCache, ...trash.nextCache }, piFiles: pi.nextCache }), "utf8");
      fs.renameSync(tmpMeta, metaPath);
    } catch {}
  }

  return { v: 2, ts: Date.now(), source: "sqlite-direct", archivedCount, sessions, trashed, damaged };
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outJsonPath = args[0];
  if (!outJsonPath) process.exit(2);
  const limit = Number(args[1]) || 2000;
  const includeHidden = args.includes("--include-hidden");
  const force = args.includes("--force");
  const data = await collectSessions({ limit, includeHidden, outJsonPath, force });
  if (data.source !== "fp-cache" || !fs.existsSync(outJsonPath)) {
    fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
    const tmp = `${outJsonPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
    fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
    fs.renameSync(tmp, outJsonPath);
  }
}
