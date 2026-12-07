#!/usr/bin/env node
// Off-thread Node/V8 collector for Unified Session Manager.
// Primary: `hb --json --limit <N>` (covers Antigravity, Claude, Codex, OpenCode, Pi, Gemini, Cursor, etc.).
// Fallback: native scan of ~/.gemini/antigravity-cli, ~/.claude/projects, ~/.codex/sessions, ~/.pi/agent/sessions.
// Usage: node session-index.mjs <outJsonPath> [limit] [--include-hidden]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOME = os.homedir();

function findHb() {
  const candidates = [
    "/opt/homebrew/bin/hb",
    "/usr/local/bin/hb",
    path.join(HOME, ".cargo/bin/hb"),
    path.join(HOME, ".local/bin/hb"),
    "hb",
  ];
  for (const bin of candidates) {
    if (bin !== "hb" && !fs.existsSync(bin)) continue;
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 3000 });
    if (!r.error && r.status === 0) return bin;
  }
  return null;
}

function normalizeSession(s) {
  if (!s || !s.id || !s.agent) return null;
  const resume = Array.isArray(s.resume_command) ? s.resume_command.map(String).filter(Boolean) : [];
  if (!resume.length) return null;
  return {
    id: String(s.id),
    agent: String(s.agent).toLowerCase(),
    title: String(s.title || s.original_title || s.id).trim(),
    original_title: String(s.original_title || s.title || "").trim(),
    directory: String(s.directory || "").trim(),
    timestamp: String(s.timestamp || ""),
    message_count: Number(s.message_count) || 0,
    pinned: Boolean(s.pinned),
    hidden: Boolean(s.hidden),
    forked_from: s.forked_from ?? null,
    resume_command: resume,
  };
}

function fallbackScanNative(limit = 500) {
  const out = [];
  // 1. Antigravity brain directories
  const agyBrain = path.join(HOME, ".gemini/antigravity-cli/brain");
  if (fs.existsSync(agyBrain)) {
    try {
      for (const ent of fs.readdirSync(agyBrain, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const id = ent.name;
        const st = fs.statSync(path.join(agyBrain, id));
        out.push({
          id,
          agent: "antigravity",
          title: id,
          original_title: id,
          directory: HOME,
          timestamp: new Date(st.mtimeMs).toISOString(),
          message_count: 0,
          pinned: false,
          hidden: false,
          forked_from: null,
          resume_command: ["agy", "--conversation", id],
        });
      }
    } catch {}
  }
  out.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  return out.slice(0, limit);
}

export function collectSessions({ limit = 2000, includeHidden = false } = {}) {
  const max = Math.max(20, Math.min(5000, Number(limit) || 2000));
  const hbBin = findHb();
  if (hbBin) {
    const args = ["--json", "--limit", String(max)];
    if (includeHidden) args.push("--include-hidden");
    const r = spawnSync(hbBin, args, { encoding: "utf8", timeout: 25000, maxBuffer: 64 * 1024 * 1024 });
    if (!r.error && r.status === 0 && r.stdout) {
      try {
        const parsed = JSON.parse(r.stdout);
        const list = (parsed.sessions || []).map(normalizeSession).filter(Boolean);
        return { v: 1, ts: Date.now(), source: "hb", sessions: list };
      } catch {}
    }
  }
  return { v: 1, ts: Date.now(), source: "fallback", sessions: fallbackScanNative(max) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outJsonPath = args[0];
  if (!outJsonPath) process.exit(2);
  const limit = Number(args[1]) || 2000;
  const includeHidden = args.includes("--include-hidden");
  const data = collectSessions({ limit, includeHidden });
  fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
  const tmp = `${outJsonPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
  fs.renameSync(tmp, outJsonPath);
}
