#!/usr/bin/env node
// Off-thread Node/V8 collector for Unified Session Manager.
// Primary: `hb --json --limit <N>` enriched with deterministic subagent detection across
// OpenCode (opencode.db session_v2.parent_id), Claude (subagents/ & isSidechain),
// Codex (session_meta subagent), Antigravity (.system_generated/messages invoke_subagent),
// and ephemeral /tmp worker directories.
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

function walkFiles(dir, onFile, maxDepth = 4, depth = 0) {
  if (depth > maxDepth || !fs.existsSync(dir)) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, onFile, maxDepth, depth + 1);
    else if (ent.isFile()) onFile(full, ent.name);
  }
}

export async function detectSubagentIds(homeDir = HOME) {
  const subIds = new Set();

  // 1. OpenCode SQLite: session_v2.parent_id IS NOT NULL
  const ocDb = path.join(homeDir, ".local/share/opencode/opencode.db");
  if (fs.existsSync(ocDb)) {
    let db = null;
    try {
      const sqlite = await import("node:sqlite");
      db = new sqlite.DatabaseSync(ocDb, { readOnly: true });
      const rows = db.prepare("SELECT id FROM session_v2 WHERE parent_id IS NOT NULL AND parent_id != ''").all();
      for (const r of rows) if (r?.id) subIds.add(String(r.id));
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }

  // 2. Claude Code: .../subagents/*.jsonl or first 2KB has "isSidechain":true
  const claudeDir = path.join(homeDir, ".claude/projects");
  walkFiles(claudeDir, (full, name) => {
    if (!name.endsWith(".jsonl")) return;
    const id = name.slice(0, -6);
    if (full.includes("/subagents/")) { subIds.add(id); return; }
    try {
      const fd = fs.openSync(full, "r");
      const buf = Buffer.alloc(2048);
      const n = fs.readSync(fd, buf, 0, 2048, 0);
      fs.closeSync(fd);
      if (buf.subarray(0, n).toString("utf8").includes('"isSidechain":true')) subIds.add(id);
    } catch {}
  }, 3);

  // 3. Codex: first line session_meta has "subagent"
  const codexDir = path.join(homeDir, ".codex/sessions");
  walkFiles(codexDir, (full, name) => {
    if (!name.endsWith(".jsonl")) return;
    try {
      const fd = fs.openSync(full, "r");
      const buf = Buffer.alloc(1024);
      const n = fs.readSync(fd, buf, 0, 1024, 0);
      fs.closeSync(fd);
      const firstLine = buf.subarray(0, n).toString("utf8").split("\n")[0] || "";
      if (firstLine.includes('"subagent"')) {
        const m = /"id"\s*:\s*"([^"]+)"/.exec(firstLine);
        if (m?.[1]) subIds.add(m[1]);
      }
    } catch {}
  }, 4);

  // 4. Antigravity: brain/<id>/.system_generated/messages/*.json has invoke_subagent / Message from Parent Agent
  const agyBrain = path.join(homeDir, ".gemini/antigravity-cli/brain");
  if (fs.existsSync(agyBrain)) {
    let entries = [];
    try { entries = fs.readdirSync(agyBrain, { withFileTypes: true }); } catch {}
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const msgDir = path.join(agyBrain, ent.name, ".system_generated/messages");
      if (!fs.existsSync(msgDir)) continue;
      try {
        const files = fs.readdirSync(msgDir).filter((f) => f.endsWith(".json")).slice(0, 3);
        for (const f of files) {
          const txt = fs.readFileSync(path.join(msgDir, f), "utf8").slice(0, 1200);
          if (txt.includes("Message from Parent Agent") || txt.includes("invoke_subagent")) {
            subIds.add(ent.name);
            break;
          }
        }
      } catch {}
    }
  }

  return subIds;
}

function isEphemeralWorkerSession(s) {
  const dir = String(s.directory || "");
  if (/^\/(?:private\/)?tmp(?:\/|$)/.test(dir)) return true;
  if (/ablation-runs|\/worktrees\/|BLIND-\d+/i.test(dir)) return true;
  return false;
}

function normalizeSession(s, subIds) {
  if (!s || !s.id || !s.agent) return null;
  const resume = Array.isArray(s.resume_command) ? s.resume_command.map(String).filter(Boolean) : [];
  if (!resume.length) return null;
  const id = String(s.id);
  const isSub = Boolean(subIds?.has(id) || id.startsWith("agent-") || isEphemeralWorkerSession(s));
  return {
    id,
    agent: String(s.agent).toLowerCase(),
    title: String(s.title || s.original_title || id).trim(),
    original_title: String(s.original_title || s.title || "").trim(),
    directory: String(s.directory || "").trim(),
    timestamp: String(s.timestamp || ""),
    message_count: Number(s.message_count) || 0,
    pinned: Boolean(s.pinned),
    hidden: Boolean(s.hidden),
    is_subagent: isSub,
    forked_from: s.forked_from ?? null,
    resume_command: resume,
  };
}

function fallbackScanNative(limit = 500, subIds = null) {
  const out = [];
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
          is_subagent: Boolean(subIds?.has(id)),
          forked_from: null,
          resume_command: ["agy", "--conversation", id],
        });
      }
    } catch {}
  }
  out.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  return out.slice(0, limit);
}

export async function collectSessions({ limit = 2000, includeHidden = false, homeDir = HOME } = {}) {
  const max = Math.max(20, Math.min(5000, Number(limit) || 2000));
  const [subIds, hbBin] = await Promise.all([detectSubagentIds(homeDir), Promise.resolve(findHb())]);
  if (hbBin) {
    const args = ["--json", "--limit", String(max)];
    if (includeHidden) args.push("--include-hidden");
    const r = spawnSync(hbBin, args, { encoding: "utf8", timeout: 25000, maxBuffer: 64 * 1024 * 1024 });
    if (!r.error && r.status === 0 && r.stdout) {
      try {
        const parsed = JSON.parse(r.stdout);
        const list = (parsed.sessions || []).map((s) => normalizeSession(s, subIds)).filter(Boolean);
        return { v: 2, ts: Date.now(), source: "hb", sessions: list };
      } catch {}
    }
  }
  return { v: 2, ts: Date.now(), source: "fallback", sessions: fallbackScanNative(max, subIds) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outJsonPath = args[0];
  if (!outJsonPath) process.exit(2);
  const limit = Number(args[1]) || 2000;
  const includeHidden = args.includes("--include-hidden");
  const data = await collectSessions({ limit, includeHidden });
  fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
  const tmp = `${outJsonPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
  fs.renameSync(tmp, outJsonPath);
}
