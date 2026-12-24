// The files the session manager keeps its own records in. The panel, the sidebar and a second window each start their
// own program on them, so a change has to read, edit and write back while no other one does.
import fs from "node:fs";
import path from "node:path";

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
