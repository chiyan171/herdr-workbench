// Off-thread Node/V8 background document indexer for Herdr file-explorer Docs view.
// Usage: node doc-index.mjs <rootDir> <outJsonPath> [maxDocs]
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CAT_IDS = ["md", "office", "sheet", "html", "pdf", "image"];
const IGNORE_DIRS = new Set([".git", "node_modules", ".venv", "venv", "target", "dist", "build", ".next", "__pycache__", ".cache", ".Trash", ".obsidian"]);
const EXT_TO_CI = new Map([
  ...["md", "markdown", "mdx"].map((e) => [e, 0]),
  ...["doc", "docx", "docm", "dot", "dotx", "rtf", "odt", "ppt", "pptx", "pptm", "pps", "ppsx", "odp", "hwp", "hwpx", "hml"].map((e) => [e, 1]),
  ...["xls", "xlsx", "xlsm", "xlsb", "ods", "csv", "tsv"].map((e) => [e, 2]),
  ...["html", "htm"].map((e) => [e, 3]),
  ["pdf", 4],
  ...["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "icns", "heic", "heif", "avif", "tif", "tiff"].map((e) => [e, 5]),
]);

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const findRg = () => ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "rg"].find((p) => p === "rg" || fs.existsSync(p));

function walkFallback(rootDir, out, limit) {
  const stack = [""];
  while (stack.length && out.length < limit) {
    const rel = stack.pop();
    const abs = rel ? path.join(rootDir, rel) : rootDir;
    let ents;
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isDirectory()) {
        if (!IGNORE_DIRS.has(e.name)) stack.push(rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile() && !e.name.startsWith("~$")) {
        out.push(rel ? `${rel}/${e.name}` : e.name);
        if (out.length >= limit) break;
      }
    }
  }
}

export function indexDirectorySync(rootDir, maxDocs = 10000) {
  const limit = Math.max(1, Number(maxDocs) || 10000);
  const rgBin = findRg();
  let rawPaths = null;
  if (rgBin) {
    const args = [
      "--files", "--hidden", "--no-ignore", "-0",
      ...[...IGNORE_DIRS].flatMap((d) => ["--glob", `!${d}`]),
      "--glob", "!~$*",
      ...[...EXT_TO_CI.keys()].flatMap((e) => ["--iglob", `*.${e}`]),
      ".",
    ];
    const r = spawnSync(rgBin, args, { cwd: rootDir, maxBuffer: 64 * 1024 * 1024 });
    if (!r.error && (r.status === 0 || r.status === 1)) {
      rawPaths = r.stdout ? r.stdout.toString("utf8").split("\0") : [];
    }
  }
  if (!rawPaths) {
    rawPaths = [];
    walkFallback(rootDir, rawPaths, limit * 4);
  }

  const seen = new Set();
  const rows = [];
  const counts = { all: 0, md: 0, office: 0, sheet: 0, html: 0, pdf: 0, image: 0 };
  let truncated = false;

  for (let i = 0; i < rawPaths.length; i++) {
    let p = rawPaths[i];
    if (!p) continue;
    while (p.startsWith("./")) p = p.slice(2);
    if (!p || seen.has(p)) continue;
    const slash = p.lastIndexOf("/");
    const name = slash >= 0 ? p.slice(slash + 1) : p;
    if (!name || name.startsWith("~$")) continue;
    const dot = name.lastIndexOf(".");
    if (dot <= 0 || dot === name.length - 1) continue;
    const ci = EXT_TO_CI.get(name.slice(dot + 1).toLowerCase());
    if (ci === undefined) continue;
    if (rows.length >= limit) { truncated = true; break; }
    let mtime = 0, size = 0;
    try {
      const st = fs.statSync(path.join(rootDir, p));
      if (!st.isFile()) continue;
      mtime = Number.isFinite(st.mtimeMs) && st.mtimeMs >= 0 ? Math.floor(st.mtimeMs / 1000) : 0;
      size = Number.isFinite(st.size) && st.size >= 0 ? st.size : 0;
    } catch { continue; }
    seen.add(p);
    rows.push({ p, ci, mtime, size, nl: name.toLowerCase(), pl: p.toLowerCase() });
    counts.all++;
    counts[CAT_IDS[ci]]++;
  }

  // Primary order: mtime DESC, nameLower ASC, pathLower ASC
  rows.sort((a, b) => (a.mtime !== b.mtime ? (a.mtime < b.mtime ? 1 : -1) : cmpStr(a.nl, b.nl) || cmpStr(a.pl, b.pl)));
  const idxs = rows.map((_, i) => i);
  const byName = idxs.slice().sort((i, j) => cmpStr(rows[i].nl, rows[j].nl) || cmpStr(rows[i].pl, rows[j].pl));
  const bySize = idxs.slice().sort((i, j) => (rows[i].size !== rows[j].size ? (rows[i].size < rows[j].size ? 1 : -1) : cmpStr(rows[i].nl, rows[j].nl) || cmpStr(rows[i].pl, rows[j].pl)));

  return {
    v: 2,
    ts: Date.now(),
    truncated,
    counts,
    items: rows.map((r) => [r.p, r.ci, r.mtime, r.size]),
    byName,
    bySize,
  };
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , rootDir, outJsonPath, maxArg] = process.argv;
  if (!rootDir || !outJsonPath) { process.exit(2); }
  const data = indexDirectorySync(rootDir, Number(maxArg) || 10000);
  const dir = path.dirname(outJsonPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${outJsonPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
  fs.renameSync(tmp, outJsonPath);
  pruneCacheDir(dir, 30);
}
