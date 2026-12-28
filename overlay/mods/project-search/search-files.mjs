#!/usr/bin/env node
// Fast zero-sh project text searcher for project-search on Windows (and cross-platform tests).
// Uses ripgrep (`rg.exe --json`) when installed, falling back to a pure Node UTF-8 searcher
// emitting 100% `rg --json`-compatible `match` + `summary` NDJSON lines.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "target", "dist", "build", ".cache"]);
const AT_ONCE = 32;
const normSlash = (p) => String(p ?? "").replace(/\\/g, "/");

function findRg() {
  if (process.platform !== "win32") return "rg";
  for (const dir of (process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    for (const exe of ["rg.exe", "rg"]) {
      const full = path.join(dir, exe);
      if (fs.existsSync(full)) return full;
    }
  }
  const h = os.homedir();
  const cands = [
    path.join(h, "AppData", "Local", "Programs", "ripgrep", "rg.exe"),
    path.join(h, "scoop", "shims", "rg.exe"),
    path.join(h, ".cargo", "bin", "rg.exe"),
    "C:\\Program Files\\ripgrep\\rg.exe",
  ];
  for (const c of cands) if (fs.existsSync(c)) return c;
  return "rg";
}

function globToRegExp(glob) {
  let g = normSlash(String(glob ?? "")).replace(/^\/+/, "");
  if (g.startsWith("**/")) g = g.slice(3);
  if (g.endsWith("/")) {
    const dir = g.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|/)${dir}(?:/|$)`, "i");
  }
  const esc = g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "§§").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/§§/g, ".*");
  return new RegExp(`(?:^|/)${esc}$`, "i");
}

function parseRgArgs(args) {
  let ignoreCase = false;
  let fixed = false;
  let word = false;
  let hidden = false;
  let crlf = false;
  let noIgnore = false;
  let maxCount = 0;
  let pattern = null;
  const globs = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json" || a === "--no-config" || a === "--color=never" || a === "--no-messages") continue;
    if (a === "--no-ignore") { noIgnore = true; continue; }
    if (a === "--hidden") { hidden = true; continue; }
    if (a === "--crlf") { crlf = true; continue; }
    if (a === "-i" || a === "--ignore-case") { ignoreCase = true; continue; }
    if (a === "-s" || a === "--case-sensitive") { ignoreCase = false; continue; }
    if (a === "-F" || a === "--fixed-strings") { fixed = true; continue; }
    if (a === "-w" || a === "--word-regexp") { word = true; continue; }
    if (a === "--max-count" && i + 1 < args.length) { maxCount = Number(args[++i]) || 0; continue; }
    if (a === "--replace" && i + 1 < args.length) { i++; continue; }
    if ((a === "-g" || a === "--glob") && i + 1 < args.length) { globs.push(args[++i]); continue; }
    if ((a === "-e" || a === "--regexp") && i + 1 < args.length) { pattern = args[++i]; continue; }
    if (a === "--") {
      if (pattern === null && i + 1 < args.length) pattern = args[i + 1];
      break;
    }
  }
  return { ignoreCase, fixed, word, hidden, crlf, noIgnore, maxCount, pattern, globs };
}

function walkFiles(rootDir, { hidden = false, noIgnore = false } = {}) {
  if (!noIgnore) {
    // Without -z git puts a name with other than plain letters in quotes, escaped.
    const gl = spawnSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], {
      cwd: rootDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 8000, windowsHide: true,
    });
    if (!gl.error && gl.status === 0) {
      return gl.stdout.split("\0").filter(Boolean).sort();
    }
  }
  const out = [];
  const stack = [""];
  while (stack.length && out.length < 150000) {
    const rel = stack.pop();
    const abs = rel ? path.join(rootDir, rel) : rootDir;
    let ents;
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isDirectory()) {
        if (e.name === ".git") continue;
        if (!noIgnore && SKIP_DIRS.has(e.name)) continue;
        if (!hidden && e.name.startsWith(".")) continue;
        stack.push(rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile()) {
        if (!hidden && e.name.startsWith(".")) continue;
        out.push(rel ? `${rel}/${e.name}` : e.name);
      }
    }
  }
  out.sort();
  return out;
}

function filterRgNdjson(stdout, maxMatches, maxBytes) {
  const chunks = [];
  let bytes = 0;
  let count = 0;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    let line = rawLine;
    if (line.startsWith('{"type":"match"')) {
      if (++count > maxMatches) break;
      if (process.platform === "win32" && line.includes("\\\\")) {
        try {
          const obj = JSON.parse(line);
          if (typeof obj?.data?.path?.text === "string") {
            obj.data.path.text = normSlash(obj.data.path.text);
            line = JSON.stringify(obj);
          }
        } catch {}
      }
    } else if (!line.startsWith('{"data":') && !line.startsWith('{"type":"summary"')) {
      continue;
    }
    const piece = `${line}\n`;
    const len = Buffer.byteLength(piece, "utf8");
    if (bytes + len > maxBytes) break;
    chunks.push(piece);
    bytes += len;
  }
  return chunks.join("");
}

export async function runSearch(cwd, maxMatches = 2000, maxBytes = 3000000, rgArgs = []) {
  const rootDir = path.resolve(cwd);
  const rgBin = findRg();
  const rg = spawnSync(rgBin, rgArgs, {
    cwd: rootDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 18000, windowsHide: true,
  });
  if (!rg.error && (rg.status === 0 || rg.status === 1 || rg.status === 2)) {
    if (rg.status === 2 && rg.stderr?.trim()) {
      return { code: 2, stdout: "", stderr: rg.stderr };
    }
    return { code: rg.status, stdout: filterRgNdjson(rg.stdout, maxMatches, maxBytes), stderr: rg.stderr || "" };
  }

  // Pure Node fallback when rg is not installed
  const opts = parseRgArgs(rgArgs);
  if (!opts.pattern) {
    return { code: 0, stdout: `${JSON.stringify({ data: { elapsed_total: { secs: 0, nanos: 0 }, stats: { matched_lines: 0 } }, type: "summary" })}\n`, stderr: "" };
  }
  let expr = opts.fixed ? opts.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : opts.pattern;
  if (opts.word) expr = `\\b(?:${expr})\\b`;
  let rx;
  try {
    rx = new RegExp(expr, opts.ignoreCase ? "gis" : "gs");
  } catch (e) {
    return { code: 2, stdout: "", stderr: `regex parse error: ${e.message}\n` };
  }

  const inc = opts.globs.filter((g) => !g.startsWith("!")).map(globToRegExp);
  const exc = opts.globs.filter((g) => g.startsWith("!")).map((g) => globToRegExp(g.slice(1)));
  const allow = (rel) => {
    for (const r of exc) if (r.test(rel)) return false;
    if (inc.length && !inc.some((r) => r.test(rel))) return false;
    return true;
  };

  const files = walkFiles(rootDir, opts);
  // As ripgrep: never through a link, nor through a folder that is one, though git may still list its files.
  const links = new Map([["", false]]);
  const linked = (rel) => {
    if (!links.has(rel)) links.set(rel, linked(rel.slice(0, Math.max(0, rel.lastIndexOf("/")))) || fs.lstatSync(path.join(rootDir, rel)).isSymbolicLink());
    return links.get(rel);
  };
  const chunks = [];
  let bytes = 0;
  let totalMatches = 0;
  let truncated = false;

  const read = async (rel) => {
    const abs = path.join(rootDir, rel);
    try {
      const st = await fs.promises.stat(abs);
      return st.isFile() && st.size > 0 && st.size <= 4 * 1024 * 1024 ? await fs.promises.readFile(abs) : null;
    } catch { return null; }
  };
  const want = files.filter((rel) => { try { return allow(rel) && !linked(rel); } catch { return false; } });
  // Many at once: where a virus scanner looks at each file as it is opened, one after another took 10 times as long.
  // Each is an open file, and past the system's limit a file would be left out unsaid.
  let ahead = [];
  for (let at = 0; at < want.length && !truncated; at++) {
    if (at % AT_ONCE === 0) ahead = await Promise.all(want.slice(at, at + AT_ONCE).map(read));
    const rel = want[at], buf = ahead[at % AT_ONCE];
    if (!buf) continue;
    const probeLen = Math.min(buf.length, 8192);
    let isBin = false;
    for (let i = 0; i < probeLen; i++) if (buf[i] === 0) { isBin = true; break; }
    if (isBin) continue;

    const text = buf.toString("utf8");
    const lines = text.split("\n");
    let perFile = 0;
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      // As ripgrep: what ends a line is never matched.
      const seen = opts.crlf && line.endsWith("\r") ? line.slice(0, -1) : line;
      rx.lastIndex = 0;
      const subs = [];
      let m;
      while ((m = rx.exec(seen)) !== null) {
        if (m[0].length === 0) { rx.lastIndex++; continue; }
        const start = Buffer.byteLength(line.slice(0, m.index), "utf8");
        const end = start + Buffer.byteLength(m[0], "utf8");
        subs.push({ match: { text: m[0] }, start, end });
      }
      if (!subs.length) continue;
      totalMatches++;
      perFile++;
      if (totalMatches > maxMatches) { truncated = true; break; }
      const rec = `${JSON.stringify({
        type: "match",
        data: { path: { text: `./${rel}` }, lines: { text: line }, line_number: li + 1, submatches: subs },
      })}\n`;
      const rLen = Buffer.byteLength(rec, "utf8");
      if (bytes + rLen > maxBytes) { truncated = true; break; }
      chunks.push(rec);
      bytes += rLen;
      if (opts.maxCount > 0 && perFile >= opts.maxCount) break;
    }
  }
  if (!truncated) {
    chunks.push(`${JSON.stringify({ data: { elapsed_total: { secs: 0, nanos: 0 }, stats: { matched_lines: totalMatches } }, type: "summary" })}\n`);
  }
  return { code: 0, stdout: chunks.join(""), stderr: "" };
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , cwd, maxMatchesArg, maxBytesArg, ...rgArgs] = process.argv;
  if (!cwd) process.exit(2);
  process.env.UV_THREADPOOL_SIZE ??= String(AT_ONCE); // before the first read
  const res = await runSearch(cwd, Math.max(1, Number(maxMatchesArg) || 2000), Math.max(1024, Number(maxBytesArg) || 3000000), rgArgs);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exitCode = res.code; // exit() would drop what a pipe has not taken yet: the answer ended after 64 or 128 KB
}
