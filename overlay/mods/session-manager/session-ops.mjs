#!/usr/bin/env node
// Atomic single & batch session operations engine (rename / archive / unarchive / pin / unpin / delete).
// Persists overrides.json atomically + best-effort native store sync + safe trash move on delete.
// Usage: node session-ops.mjs <overridesPath> <cachePath> <action> <jsonPayload>

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanSessionTitle, sessionItemKey } from "./core.js";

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
    db.prepare(sql).run(...params);
    return true;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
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
          } catch {}
        }
      } else if (agent === "codex") {
        await runSqliteWrite(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET name = ? WHERE id = ?", [nextTitle, id]);
      } else if (agent === "antigravity") {
        await runSqliteWrite(path.join(homeDir, ".gemini/antigravity-cli/conversation_summaries.db"), "UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?", [nextTitle, id]);
      } else if (agent === "opencode") {
        await runSqliteWrite(path.join(homeDir, ".local/share/opencode/opencode.db"), "UPDATE session_v2 SET title = ? WHERE id = ?", [nextTitle, id]);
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

  writeJsonAtomic(overridesPath, ov);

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

  return { ok: true, action, affected, movedTrashFiles };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [overridesPath, cachePath, action, jsonPayload] = process.argv.slice(2);
  if (!overridesPath || !action) process.exit(2);
  let payload = {};
  try { payload = jsonPayload ? JSON.parse(jsonPayload) : {}; } catch {}
  const res = await applySessionOp({ overridesPath, cachePath, action, payload });
  console.log(JSON.stringify(res));
}
