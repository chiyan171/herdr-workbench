// The files the session manager keeps its own records in. The panel, the sidebar and a second window each start their
// own program on them, so a change has to read, edit and write back while no other one does.
import fs from "node:fs";
import path from "node:path";
import { parseRecords, unreadableRecords } from "./core.js";

/** What the record file `file` holds, nothing when there is none yet. Throws for one that can't be used, with what to tell the person. */
export function readRecords(file) {
  let text = "{}";
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e?.code !== "ENOENT") throw unreadableRecords(file, e); }
  return parseRecords(text, file);
}

export function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  // Without the flush a power cut can leave the new name on an empty file. Node skips it for a string.
  fs.writeFileSync(tmp, Buffer.from(JSON.stringify(obj, null, 2) + "\n"), { flush: true });
  fs.renameSync(tmp, file);
}

/**
 * Runs `change` while no other program changes `file`. The lock is SQLite's, on an empty file beside it: the system takes
 * it back when its holder dies, so a crash never leaves one behind that somebody has to wait for.
 */
export function withFileLock(file, change) {
  // shortcut: Node 22.5 to 22.12 hides SQLite behind a flag, so there two changes at once can still lose one; go when 22.13 is required.
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) return change();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new sqlite.DatabaseSync(`${file}.lock`);
  try {
    try {
      db.exec("PRAGMA busy_timeout = 5000; BEGIN EXCLUSIVE;");
    } catch (e) {
      throw new Error(`另一个会话操作还没结束，请稍后再试（${e?.message ?? e}）`);
    }
    return change();
  } finally {
    db.close();
  }
}

let sqliteMod = null;
export async function getSqlite() {
  if (sqliteMod !== null) return sqliteMod;
  try { sqliteMod = await import("node:sqlite"); } catch { sqliteMod = false; }
  return sqliteMod;
}
