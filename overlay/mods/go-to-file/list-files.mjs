#!/usr/bin/env node
// Fast zero-sh project file lister for go-to-file on Windows (and cross-platform tests).
// Output matches go-to-file/match.js `read()` format:
//   <gitTop>\n<gitPrefix>\n./path1\n./path2\n\n
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "target", "dist", "build", ".cache"]);
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const normSlash = (p) => String(p ?? "").replace(/\\/g, "/");

function findRg() {
  const h = os.homedir();
  const cands = process.platform === "win32"
    ? [
      path.join(h, "AppData", "Local", "Programs", "ripgrep", "rg.exe"),
      path.join(h, "scoop", "shims", "rg.exe"),
      path.join(h, ".cargo", "bin", "rg.exe"),
      "C:\\Program Files\\ripgrep\\rg.exe",
      "rg.exe",
      "rg",
    ]
    : ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "rg"];
  for (const c of cands) {
    if (c === "rg" || c === "rg.exe") return c;
    if (fs.existsSync(c)) return c;
  }
  return "rg";
}

function walkFiles(rootDir, out, cap) {
  const stack = [""];
  while (stack.length && out.length < cap) {
    const rel = stack.pop();
    const abs = rel ? path.join(rootDir, rel) : rootDir;
    let ents;
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile()) {
        out.push(rel ? `./${rel}/${e.name}` : `./${e.name}`);
        if (out.length >= cap) break;
      }
    }
  }
}

export function listProjectFiles(cwd, maxLines = 25001, maxBytes = 4000000, patterns = []) {
  const startDir = path.resolve(cwd);
  let top = "";
  let pre = "";
  const gitTop = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: startDir, encoding: "utf8", timeout: 4000, windowsHide: true });
  if (!gitTop.error && gitTop.status === 0 && gitTop.stdout.trim()) {
    top = normSlash(gitTop.stdout.trim());
    const gitPre = spawnSync("git", ["rev-parse", "--show-prefix"], { cwd: startDir, encoding: "utf8", timeout: 4000, windowsHide: true });
    if (!gitPre.error && gitPre.status === 0) pre = normSlash(gitPre.stdout.trim());
  }
  const searchDir = top ? path.resolve(top) : startDir;

  let rawLines = null;
  const rgBin = findRg();
  const rg = spawnSync(rgBin, ["--files", "--hidden", "--glob", "!.git", "."], {
    cwd: searchDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 9000, windowsHide: true,
  });
  if (!rg.error && (rg.status === 0 || rg.status === 1)) {
    rawLines = rg.stdout.split(/\r?\n/).filter(Boolean).map((l) => {
      const s = normSlash(l);
      return s.startsWith("./") ? s : `./${s.replace(/^\.?\//, "")}`;
    });
  }
  if (!rawLines && top) {
    const gl = spawnSync("git", ["-c", "core.quotepath=false", "ls-files", "-co", "--exclude-standard"], {
      cwd: searchDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 9000, windowsHide: true,
    });
    if (!gl.error && gl.status === 0) {
      rawLines = gl.stdout.split(/\r?\n/).filter(Boolean).map((l) => `./${normSlash(l)}`);
    }
  }
  if (!rawLines) {
    rawLines = [];
    walkFiles(searchDir, rawLines, Math.max(maxLines * 4, 100000));
  }

  const regexes = [];
  for (const pat of patterns) {
    if (!pat) continue;
    try { regexes.push(new RegExp(pat, "i")); } catch { regexes.push(new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")); }
  }

  const kept = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    let ok = true;
    for (let j = 0; j < regexes.length; j++) {
      if (!regexes[j].test(line)) { ok = false; break; }
    }
    if (!ok) continue;
    kept.push(line);
    if (kept.length >= maxLines) break;
  }
  kept.sort(cmpStr);

  const out = `${top}\n${pre}\n${kept.join("\n")}${kept.length ? "\n" : ""}\n`;
  const buf = Buffer.from(out, "utf8");
  return buf.length > maxBytes ? buf.subarray(0, maxBytes).toString("utf8") : out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , cwd, maxLinesArg, maxBytesArg, ...patterns] = process.argv;
  if (!cwd) process.exit(2);
  const maxLines = Math.max(1, Number(maxLinesArg) || 25001);
  const maxBytes = Math.max(1024, Number(maxBytesArg) || 4000000);
  process.stdout.write(listProjectFiles(cwd, maxLines, maxBytes, patterns));
}
