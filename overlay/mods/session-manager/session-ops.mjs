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
  if (!srcPath || !fs.existsSync(srcPath)) return false;
  try {
    fs.mkdirSync(trashBatchDir, { recursive: true });
    const base = path.basename(srcPath);
    let dst = path.join(trashBatchDir, base);
    if (fs.existsSync(dst)) dst = path.join(trashBatchDir, `${Date.now()}-${base}`);
    fs.renameSync(srcPath, dst);
    return true;
  } catch {
    return false;
  }
}

export async function applySessionOp({
  overridesPath,
  cachePath = "",
  action,
  payload = {},
  homeDir = os.homedir(),
} = {}) {
  const ov = readJson(overridesPath, { titles: {}, archived: {}, deleted: {}, pinned: {} });
  ov.titles ??= {};
  ov.archived ??= {};
  ov.deleted ??= {};
  ov.pinned ??= {};

  const items = Array.isArray(payload.items) ? payload.items : [];
  const now = Date.now();
  const trashBase = payload.trashDir || path.join(path.dirname(overridesPath), "trash");
  const trashBatchDir = path.join(trashBase, String(now));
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

      if (agent === "claude" && nextTitle) {
        const fp = findClaudeJsonl(homeDir, id);
        if (fp) {
          try {
            fs.appendFileSync(fp, JSON.stringify({ type: "custom-title", customTitle: nextTitle, sessionId: id }) + "\n", "utf8");
          } catch {}
        }
      } else if (agent === "codex") {
        await runSqliteWrite(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET name = ? WHERE id = ?", [nextTitle, id]);
      } else if (agent === "antigravity" && nextTitle) {
        await runSqliteWrite(path.join(homeDir, ".gemini/antigravity-cli/conversation_summaries.db"), "UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?", [nextTitle, id]);
      } else if (agent === "opencode" && nextTitle) {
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
      ov.deleted[key] = now;
      delete ov.archived[key];
      delete ov.titles[key];
      delete ov.pinned[key];

      if (agent === "claude") {
        const fp = findClaudeJsonl(homeDir, id);
        if (fp) {
          moveToTrash(fp, trashBatchDir);
          const subDir = fp.slice(0, -6);
          if (fs.existsSync(subDir)) moveToTrash(subDir, trashBatchDir);
        }
      } else if (agent === "codex") {
        await runSqliteWrite(path.join(homeDir, ".codex/state_5.sqlite"), "UPDATE threads SET archived = 1, archived_at = ? WHERE id = ?", [Math.floor(now / 1000), id]);
      } else if (agent === "antigravity") {
        await runSqliteWrite(path.join(homeDir, ".gemini/antigravity-cli/conversation_summaries.db"), "DELETE FROM conversation_summaries WHERE conversation_id = ?", [id]);
      } else if (agent === "opencode") {
        await runSqliteWrite(path.join(homeDir, ".local/share/opencode/opencode.db"), "UPDATE session_v2 SET time_archived = ? WHERE id = ?", [now, id]);
      }
    }
  }

  writeJsonAtomic(overridesPath, ov);

  // Invalidate index-meta fingerprint so next refresh stays 100% consistent
  if (cachePath) {
    const metaPath = path.join(path.dirname(cachePath), "index-meta.json");
    if (fs.existsSync(metaPath)) {
      try {
        const meta = readJson(metaPath, {});
        meta.fp = "";
        writeJsonAtomic(metaPath, meta);
      } catch {}
    }
  }

  return { ok: true, action, affected };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [overridesPath, cachePath, action, jsonPayload] = process.argv.slice(2);
  if (!overridesPath || !action) process.exit(2);
  let payload = {};
  try { payload = jsonPayload ? JSON.parse(jsonPayload) : {}; } catch {}
  const res = await applySessionOp({ overridesPath, cachePath, action, payload });
  console.log(JSON.stringify(res));
}
