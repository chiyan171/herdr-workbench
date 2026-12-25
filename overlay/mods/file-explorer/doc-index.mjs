// Off-thread Node/V8 background document indexer for Herdr file-explorer Docs view.
// Usage: node doc-index.mjs <rootDir> <outJsonPath> [maxDocs]
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CAT_IDS, DOC_CATEGORIES, IGNORE_DIRS as IGNORE_LIST } from "./docs.js";

const IGNORE_DIRS = new Set(IGNORE_LIST);
const EXT_TO_CI = new Map();
for (const c of DOC_CATEGORIES) {
  if (!c.exts) continue;
  const ci = CAT_IDS.indexOf(c.id);
  if (ci >= 0) for (const e of c.exts) EXT_TO_CI.set(e, ci);
}
export { CAT_IDS, IGNORE_DIRS, EXT_TO_CI };

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const findRg = () => {
  if (process.platform === "win32") {
    const h = os.homedir();
    const cands = [
      path.join(h, "AppData", "Local", "Programs", "ripgrep", "rg.exe"),
      path.join(h, "scoop", "shims", "rg.exe"),
      path.join(h, ".cargo", "bin", "rg.exe"),
      "C:\\Program Files\\ripgrep\\rg.exe",
    ];
    return cands.find((p) => fs.existsSync(p)) || "rg.exe";
  }
  return ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "rg"].find((p) => p === "rg" || fs.existsSync(p));
};

const matchDocCi = (name) => {
  if (!name || name.startsWith("~$")) return undefined;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return undefined;
  return EXT_TO_CI.get(name.slice(dot + 1).toLowerCase());
};

export function walkFallback(rootDir, out, maxDocs) {
  const stack = [""];
  const cap = Math.max(1, Number(maxDocs) || 10000);
  while (stack.length && out.length < cap) {
    const rel = stack.pop();
    const abs = rel ? path.join(rootDir, rel) : rootDir;
    let ents;
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isDirectory()) {
        if (!IGNORE_DIRS.has(e.name)) stack.push(rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile() && matchDocCi(e.name) !== undefined) {
        out.push(rel ? `${rel}/${e.name}` : e.name);
        if (out.length >= cap) break;
      }
    }
  }
}

function collectCandidatePaths(rootDir, statCap, { forceFallback = false } = {}) {
  const rgBin = forceFallback ? null : findRg();
  let rawPaths = null;
  if (rgBin) {
    const args = [
      "--files", "--hidden", "--no-ignore", "-0",
      ...[...IGNORE_DIRS].flatMap((d) => ["--glob", `!${d}`]),
      "--glob", "!~$*",
      ...[...EXT_TO_CI.keys()].flatMap((e) => ["--iglob", `*.${e}`]),
      ".",
    ];
    const r = spawnSync(rgBin, args, { cwd: rootDir, maxBuffer: 64 * 1024 * 1024, timeout: 15000 });
    if (!r.error && (r.status === 0 || r.status === 1)) {
      rawPaths = r.stdout ? r.stdout.toString("utf8").split("\0") : [];
    }
  }
  if (!rawPaths) {
    rawPaths = [];
    walkFallback(rootDir, rawPaths, statCap + 1);
  }
  const seen = new Set();
  const candidates = [];
  let overflowed = false;
  for (let i = 0; i < rawPaths.length; i++) {
    let p = rawPaths[i];
    if (!p) continue;
    // Elsewhere a backslash is part of a name.
    if (process.platform === "win32") p = p.replace(/\\/g, "/");
    while (p.startsWith("./")) p = p.slice(2);
    if (!p || seen.has(p)) continue;
    const slash = p.lastIndexOf("/");
    const name = slash >= 0 ? p.slice(slash + 1) : p;
    const ci = matchDocCi(name);
    if (ci === undefined) continue;
    if (candidates.length >= statCap) { overflowed = true; break; }
    seen.add(p);
    candidates.push({ p, name, ci });
  }
  return { candidates, overflowed };
}

function finalizeRows(rows, limit, overflowed) {
  // Primary order: mtime DESC, nameLower ASC, pathLower ASC
  rows.sort((a, b) => (a.mtime !== b.mtime ? (a.mtime < b.mtime ? 1 : -1) : cmpStr(a.nl, b.nl) || cmpStr(a.pl, b.pl)));
  const truncated = overflowed || rows.length > limit;
  const kept = rows.length > limit ? rows.slice(0, limit) : rows;
  const counts = { all: 0, md: 0, office: 0, sheet: 0, html: 0, pdf: 0, image: 0 };
  for (let i = 0; i < kept.length; i++) {
    counts.all++;
    counts[CAT_IDS[kept[i].ci]]++;
  }
  const idxs = kept.map((_, i) => i);
  const byName = idxs.slice().sort((i, j) => cmpStr(kept[i].nl, kept[j].nl) || cmpStr(kept[i].pl, kept[j].pl));
  const bySize = idxs.slice().sort((i, j) => (kept[i].size !== kept[j].size ? (kept[i].size < kept[j].size ? 1 : -1) : cmpStr(kept[i].nl, kept[j].nl) || cmpStr(kept[i].pl, kept[j].pl)));

  return {
    v: 2,
    ts: Date.now(),
    truncated,
    counts,
    items: kept.map((r) => [r.p, r.ci, r.mtime, r.size]),
    byName,
    bySize,
  };
}

export function indexDirectorySync(rootDir, maxDocs = 10000, opts = {}) {
  const limit = Math.max(1, Number(maxDocs) || 10000);
  const statCap = Math.max(limit * 5, 50000);
  const { candidates, overflowed } = collectCandidatePaths(rootDir, statCap, opts);
  const rows = [];
  for (let i = 0; i < candidates.length; i++) {
    const { p, name, ci } = candidates[i];
    try {
      const st = fs.statSync(path.join(rootDir, p));
      if (!st.isFile()) continue;
      const mtime = Number.isFinite(st.mtimeMs) && st.mtimeMs >= 0 ? Math.floor(st.mtimeMs / 1000) : 0;
      const size = Number.isFinite(st.size) && st.size >= 0 ? st.size : 0;
      rows.push({ p, ci, mtime, size, nl: name.toLowerCase(), pl: p.toLowerCase() });
    } catch {}
  }
  return finalizeRows(rows, limit, overflowed);
}

export async function indexDirectoryAsync(rootDir, maxDocs = 10000, opts = {}) {
  const limit = Math.max(1, Number(maxDocs) || 10000);
  const statCap = Math.max(limit * 5, 50000);
  const { candidates, overflowed } = collectCandidatePaths(rootDir, statCap, opts);
  const rows = [];
  const concurrency = 64;
  let cursor = 0;
  async function worker() {
    while (cursor < candidates.length) {
      const idx = cursor++;
      const { p, name, ci } = candidates[idx];
      try {
        const st = await fsp.stat(path.join(rootDir, p));
        if (!st.isFile()) continue;
        const mtime = Number.isFinite(st.mtimeMs) && st.mtimeMs >= 0 ? Math.floor(st.mtimeMs / 1000) : 0;
        const size = Number.isFinite(st.size) && st.size >= 0 ? st.size : 0;
        rows.push({ p, ci, mtime, size, nl: name.toLowerCase(), pl: p.toLowerCase() });
      } catch {}
    }
  }
  const nWorkers = Math.min(concurrency, candidates.length);
  await Promise.all(Array.from({ length: nWorkers }, worker));
  return finalizeRows(rows, limit, overflowed);
}

function pruneCacheDir(dir, maxFiles = 30) {
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => { const full = path.join(dir, f); try { return { full, m: fs.statSync(full).mtimeMs }; } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => b.m - a.m);
    for (const old of files.slice(maxFiles)) try { fs.unlinkSync(old.full); } catch {}
  } catch {}
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , rootDir, outJsonPath, maxArg] = process.argv;
  if (!rootDir || !outJsonPath) { process.exit(2); }
  const data = await indexDirectoryAsync(rootDir, Number(maxArg) || 10000);
  const dir = path.dirname(outJsonPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${outJsonPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
  fs.renameSync(tmp, outJsonPath);
  pruneCacheDir(dir, 30);
}
