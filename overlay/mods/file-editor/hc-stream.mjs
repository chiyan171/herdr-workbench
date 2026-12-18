#!/usr/bin/env node
// Cross-platform zero-sh streaming helper for Herdr remote SSH (`hc exec --on ...`) and safe local Windows FS ops.
// Eliminates POSIX `sh`, `cp`, and shell redirections (`<`, `>`) on Windows while keeping 1-RTT binary streaming.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REMOTE_PUT = `
t=$1; tmp=$2; exp=$3
hash_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 < "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum < "$1" | awk '{print $1}'
  elif command -v python3 >/dev/null 2>&1; then python3 -c 'import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$1"
  else exit 98; fi
}
if [ "$exp" = absent ]; then
  if [ -e "$t" ] || [ -L "$t" ]; then exit 17; fi
else
  [ -f "$t" ] || exit 17
  cur=$(hash_of "$t") || exit $?
  [ "$cur" = "$exp" ] || exit 17
fi
cat > "$tmp" || { rm -f "$tmp"; exit 1; }
if [ "$exp" = absent ]; then
  if [ -e "$t" ] || [ -L "$t" ]; then rm -f "$tmp"; exit 17; fi
else
  cur2=$(hash_of "$t") || { rm -f "$tmp"; exit 1; }
  [ "$cur2" = "$exp" ] || { rm -f "$tmp"; exit 17; }
fi
cat "$tmp" > "$t"; code=$?
rm -f "$tmp"
exit $code`;

const PROJECT_IMAGE = 'base=$(realpath -- "$1") && [ -d "$base" ] || exit 1; root=$base; if wt=$(git -C "$base" rev-parse --show-toplevel 2>/dev/null); then wt=$(realpath -- "$wt") || exit 1; case "$base/" in "${wt%/}/"*) root=$wt ;; esac; fi; [ "$root" != / ] || exit 1; project_file(){ file=$(realpath -- "$1") || return 1; case "$file" in "${root%/}/"*) [ -f "$file" ] ;; *) return 1 ;; esac; }; project_file "$2" || exit 1; exec 3<"$file" || exit 1; if [ "$(uname)" = Darwin ]; then [ -f /dev/fd/3 ] && [ "$(realpath -- "$file")" = "$file" ] || exit 1; d1=$(stat -L -f "%i %z %m %c" -- /dev/fd/3) && d2=$(stat -L -f "%i %z %m %c" -- "$file") || exit 1; [ "$d1" = "$d2" ] || exit 1; else op=$(realpath -- "/proc/$$/fd/3") && [ -f "/proc/$$/fd/3" ] || exit 1; case "$op" in "${root%/}/"*) ;; *) exit 1 ;; esac; fi; exec head -c "$3" <&3';

export function resolveHcBin(env = process.env) {
  if (env.HERDR_HC_BIN && fs.existsSync(env.HERDR_HC_BIN)) return env.HERDR_HC_BIN;
  const appHome = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  try {
    const rt = JSON.parse(fs.readFileSync(path.join(appHome, "data", "herdr-workbench", "runtime-env.json"), "utf8"));
    if (typeof rt?.hc === "string" && rt.hc && fs.existsSync(rt.hc)) return rt.hc;
  } catch {}
  const isWin = process.platform === "win32";
  const exe = isWin ? "hc.exe" : "hc";
  const localApp = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const cands = isWin
    ? [
      path.join(localApp, "Programs", "herdr-core", "hc.exe"),
      path.join(os.homedir(), ".local", "bin", "hc.exe"),
      path.join(os.homedir(), "scoop", "shims", "hc.exe"),
    ]
    : [
      path.join(os.homedir(), ".local", "bin", "hc"),
      "/opt/homebrew/bin/hc",
      "/usr/local/bin/hc",
    ];
  for (const c of cands) if (fs.existsSync(c)) return c;
  for (const d of String(env.PATH || "").split(path.delimiter).filter(Boolean)) {
    const p = path.join(d, exe);
    if (fs.existsSync(p)) return p;
  }
  return exe;
}

function isUnderRoot(file, root) {
  const f = path.resolve(file);
  const r = path.resolve(root);
  const normF = process.platform === "win32" ? f.toLowerCase() : f;
  const normR = process.platform === "win32" ? r.toLowerCase() : r;
  if (normF === normR) return false;
  const pref = normR.endsWith(path.sep) ? normR : normR + path.sep;
  return normF.startsWith(pref);
}

function resolveLocalProjectRoot(folder) {
  const base = fs.realpathSync(folder);
  const st = fs.statSync(base);
  if (!st.isDirectory()) throw new Error("Not a directory");
  let root = base;
  try {
    const wtRaw = execFileSync("git", ["-C", base, "rev-parse", "--show-toplevel"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000, windowsHide: true,
    }).trim();
    if (wtRaw) {
      const wt = fs.realpathSync(wtRaw);
      const normB = process.platform === "win32" ? base.toLowerCase() : base;
      const normW = process.platform === "win32" ? wt.toLowerCase() : wt;
      if (normB === normW || normB.startsWith(normW.endsWith(path.sep) ? normW : normW + path.sep)) root = wt;
    }
  } catch {}
  if (root === path.parse(root).root) throw new Error("Refusing filesystem root");
  return root;
}

function resolveContainedLocalFile(folder, targetPath) {
  const root = resolveLocalProjectRoot(folder);
  const raw = path.isAbsolute(targetPath) ? targetPath : path.resolve(folder, targetPath);
  const real = fs.realpathSync(raw);
  if (!isUnderRoot(real, root)) return null;
  const st = fs.statSync(real);
  if (!st.isFile()) return null;
  return { file: real, stat: st };
}

export function pickDownloadDest(homeDir, fileName) {
  const dir = path.join(homeDir, "Downloads");
  fs.mkdirSync(dir, { recursive: true });
  const cleanName = path.basename(String(fileName || "download").replace(/\\/g, "/")) || "download";
  const dot = cleanName.lastIndexOf(".");
  const stem = dot > 0 ? cleanName.slice(0, dot) : cleanName;
  const ext = dot > 0 ? cleanName.slice(dot) : "";
  let cand = path.join(dir, cleanName);
  let n = 1;
  while (fs.existsSync(cand)) {
    cand = path.join(dir, `${stem} (${n})${ext}`);
    n++;
  }
  return cand;
}

function runGet(on, remotePath, localDest, limitStr) {
  const hc = resolveHcBin();
  const dir = path.dirname(localDest);
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${localDest}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  const limit = Number(limitStr);
  const remoteCmd = Number.isFinite(limit) && limit > 0
    ? ["head", "-c", String(Math.floor(limit)), "--", remotePath]
    : ["cat", "--", remotePath];
  const outFd = fs.openSync(tmp, "w", 0o600);
  try {
    const r = spawnSync(hc, ["exec", "--on", on, "--timeout", "120", "--", ...remoteCmd], {
      stdio: ["ignore", outFd, "pipe"],
      timeout: 125000,
      windowsHide: true,
    });
    fs.closeSync(outFd);
    if (r.error || r.status !== 0) {
      try { fs.unlinkSync(tmp); } catch {}
      const errMsg = r.error ? String(r.error.message || r.error) : (r.stderr?.toString("utf8") || "");
      if (errMsg) process.stderr.write(errMsg);
      return r.error?.code === "ENOENT" ? 127 : (r.status ?? 1);
    }
    fs.renameSync(tmp, localDest);
    return 0;
  } catch (e) {
    try { fs.closeSync(outFd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    process.stderr.write(String(e?.message || e));
    return 1;
  }
}

function runPut(on, remotePath, besidePath, expHash, localSrc) {
  const hc = resolveHcBin();
  let inFd;
  try { inFd = fs.openSync(localSrc, "r"); } catch (e) {
    process.stderr.write(String(e?.message || e));
    return 1;
  }
  try {
    const r = spawnSync(hc, ["exec", "--stdin", "--on", on, "--timeout", "55", "--", "sh", "-c", REMOTE_PUT, "herdr-put", remotePath, besidePath, expHash], {
      stdio: [inFd, "pipe", "pipe"],
      timeout: 60000,
      windowsHide: true,
    });
    if (r.stdout?.length) process.stdout.write(r.stdout);
    if (r.stderr?.length) process.stderr.write(r.stderr);
    if (r.error) {
      process.stderr.write(String(r.error.message || r.error));
      return r.error.code === "ENOENT" ? 98 : 1;
    }
    return r.status ?? 1;
  } finally {
    try { fs.closeSync(inFd); } catch {}
  }
}

function runUpload(on, remoteDest, localSrc) {
  const hc = resolveHcBin();
  let inFd;
  try { inFd = fs.openSync(localSrc, "r"); } catch (e) {
    process.stderr.write(String(e?.message || e));
    return 1;
  }
  try {
    const r = spawnSync(hc, [
      "exec", "--stdin", "--on", on, "--timeout", "120", "--",
      "sh", "-c", '[ -e "$1" ] && exit 17; tmp="$1.herdr-up.$$"; cat > "$tmp" && mv -f "$tmp" "$1" || { rm -f "$tmp"; exit 1; }', "up", remoteDest,
    ], {
      stdio: [inFd, "pipe", "pipe"],
      timeout: 125000,
      windowsHide: true,
    });
    if (r.stdout?.length) process.stdout.write(r.stdout);
    if (r.stderr?.length) process.stderr.write(r.stderr);
    if (r.error) {
      process.stderr.write(String(r.error.message || r.error));
      return r.error.code === "ENOENT" ? 127 : 1;
    }
    return r.status ?? 1;
  } finally {
    try { fs.closeSync(inFd); } catch {}
  }
}

function runMdImg(on, folder, targetPath, localDest, limitStr) {
  const limit = Math.max(1, Number(limitStr) || (8 * 1024 * 1024));
  const dir = path.dirname(localDest);
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${localDest}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  if (on) {
    const hc = resolveHcBin();
    const outFd = fs.openSync(tmp, "w", 0o600);
    try {
      const r = spawnSync(hc, ["exec", "--on", on, "--timeout", "12", "--", "sh", "-c", PROJECT_IMAGE, "md-img", folder, targetPath, String(limit)], {
        stdio: ["ignore", outFd, "pipe"],
        timeout: 15000,
        windowsHide: true,
      });
      fs.closeSync(outFd);
      if (r.error || r.status !== 0) {
        try { fs.unlinkSync(tmp); } catch {}
        if (r.stderr?.length) process.stderr.write(r.stderr);
        return r.status ?? 1;
      }
      fs.renameSync(tmp, localDest);
      return 0;
    } catch (e) {
      try { fs.closeSync(outFd); } catch {}
      try { fs.unlinkSync(tmp); } catch {}
      process.stderr.write(String(e?.message || e));
      return 1;
    }
  }
  try {
    const hit = resolveContainedLocalFile(folder, targetPath);
    if (!hit) return 1;
    const fd = fs.openSync(hit.file, "r");
    try {
      const toRead = Math.min(hit.stat.size, limit);
      const buf = Buffer.allocUnsafe(toRead);
      let off = 0;
      while (off < toRead) {
        const n = fs.readSync(fd, buf, off, toRead - off, off);
        if (n <= 0) break;
        off += n;
      }
      fs.writeFileSync(tmp, buf.subarray(0, off));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, localDest);
    return 0;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    process.stderr.write(String(e?.message || e));
    return 1;
  }
}

function runMdStamps(folder, paths) {
  let root;
  try { root = resolveLocalProjectRoot(folder); } catch (e) {
    process.stderr.write(String(e?.message || e));
    return 1;
  }
  const lines = [];
  for (const p of paths) {
    try {
      const raw = path.isAbsolute(p) ? p : path.resolve(folder, p);
      const real = fs.realpathSync(raw);
      if (!isUnderRoot(real, root)) { lines.push("missing"); continue; }
      const st = fs.statSync(real);
      if (!st.isFile()) { lines.push("missing"); continue; }
      lines.push(`${st.size} ${st.dev} ${st.ino} ${st.mtimeMs} ${st.ctimeMs}`);
    } catch {
      lines.push("missing");
    }
  }
  process.stdout.write(lines.join("\n"));
  return 0;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync(process.argv[1]), b = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
})();

if (isMain) {
  const [cmd, ...args] = process.argv.slice(2);
  let code = 2;
  if (cmd === "get") code = runGet(args[0], args[1], args[2], args[3]);
  else if (cmd === "put") code = runPut(args[0], args[1], args[2], args[3], args[4]);
  else if (cmd === "upload") code = runUpload(args[0], args[1], args[2]);
  else if (cmd === "md-img") code = runMdImg(args[0], args[1], args[2], args[3], args[4]);
  else if (cmd === "md-stamps") code = runMdStamps(args[0], args.slice(1));
  else if (cmd === "pick-dl") {
    try { process.stdout.write(pickDownloadDest(args[0], args[1])); code = 0; }
    catch (e) { process.stderr.write(String(e?.message || e)); code = 1; }
  } else {
    process.stderr.write(`Unknown hc-stream command: ${cmd || ""}\n`);
  }
  process.exit(code);
}
