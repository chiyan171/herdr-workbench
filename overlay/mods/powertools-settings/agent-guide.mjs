#!/usr/bin/env node
// The guide that teaches agents to use Herdr: puts it where they look for one, and takes it away. Only when the person asks.
// usage: node agent-guide.mjs <on|off|refresh|status> [<app home>]     refresh: after an update, if it is on
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SOURCE = path.join(import.meta.dirname, "agent-guide");
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");

/** Where Claude Code looks, where Codex and OpenCode look, and where hc keeps its roles. */
export function guideFiles({ home = os.homedir(), platform = process.platform, env = process.env } = {}) {
  const p = platform === "win32" ? path.win32 : path;
  const roles = platform === "win32" ? p.join(env.APPDATA || p.join(home, "AppData/Roaming"), "herdr-core/templates") : p.join(home, ".config/herdr-core/templates");
  return {
    [p.join(home, ".claude/skills/herdr-workbench/SKILL.md")]: "SKILL.md",
    [p.join(home, ".agents/skills/herdr-workbench/SKILL.md")]: "SKILL.md",
    [p.join(roles, "reviewer.md")]: "reviewer.md",
    [p.join(roles, "implementer.md")]: "implementer.md",
  };
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export function agentGuide(verb, appHome) {
  const recordFile = path.join(appHome, "data/agent-guide.json");
  // Each file we put there, with the hash of every text it had from us. Any other text is the person's.
  let record = null;
  try { record = JSON.parse(fs.readFileSync(recordFile, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw new Error(`${recordFile}: ${e.message}`); }
  const read = (file) => { const st = fs.lstatSync(file, { throwIfNoEntry: false }); return !st ? null : st.isFile() ? fs.readFileSync(file, "utf8") : ""; };
  const ours = (file, text) => Boolean(record?.files[file]?.includes(sha(text)));
  const states = (files) => files.map((file) => { const text = read(file); return { path: file, state: text === null ? "missing" : ours(file, text) ? "ours" : "theirs" }; });

  if (verb === "on" || (verb === "refresh" && record)) {
    const first = !record, todo = [];
    record ??= { files: {} };
    for (const [file, name] of Object.entries(guideFiles())) {
      const text = fs.readFileSync(path.join(SOURCE, name), "utf8").replaceAll("{{SCHED_CLI}}", path.join(appHome, "mods/scheduler/sched-cli.mjs"))
        .replaceAll("{{PAGE_CLI}}", path.join(appHome, "mods/web-viewer/page-cli.mjs"));
      const now = read(file);
      if (now === null ? verb === "refresh" && record.files[file] : !ours(file, now)) continue; // deleted by the person, or theirs
      if (now === text) continue;
      record.files[file] = [...new Set([...(record.files[file] ?? []), sha(text)])];
      todo.push([file, text]);
    }
    // Before the files: cut off in between, they are still known as ours.
    if (first || todo.length) write(recordFile, JSON.stringify(record, null, 2) + "\n");
    for (const [file, text] of todo) write(file, text);
  } else if (verb === "off" && record) {
    const files = Object.keys(record.files), before = states(files);
    for (const { path: file, state } of before) {
      if (state !== "ours") continue;
      fs.rmSync(file, { force: true }); // already gone when one skills folder is a link to the other
      if (path.basename(path.dirname(file)) === "herdr-workbench") try { fs.rmdirSync(path.dirname(file)); } catch {} // not empty: something of theirs
    }
    fs.unlinkSync(recordFile);
    return { ok: true, on: false, files: before.map((f) => (f.state === "ours" ? { ...f, state: "removed" } : f)) };
  } else if (!["off", "refresh", "status"].includes(verb)) throw new Error("usage: agent-guide.mjs <on|off|refresh|status> [<app home>]");
  return { ok: true, on: Boolean(record), files: states(Object.keys(guideFiles())) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(agentGuide(process.argv[2], path.resolve(process.argv[3] || process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config/herdr-app")))));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
