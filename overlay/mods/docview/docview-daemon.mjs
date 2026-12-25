// Warm persistent DocView daemon: in-memory ooxml.mjs + persistent Swift CoreGraphics/QuickLook worker
// + strictly preemptible LibreOffice queue + 1-RTT SSH stat+stream + background /prewarm.
// Usage: node docview-daemon.mjs <stateFile> <dataRoot>
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openXlsxWorkbook, parseDelimitedBuffer, parseDocxBuffer, parsePptxBuffer } from "./ooxml.mjs";
import {
  CONVERT_IMAGES, DELIMITED, FAST_DOCS, FAST_SHEETS, IMAGES, LEGACY_OFFICE, LEGACY_SHEETS,
  MAC_FONTS_TAG, macFonts, needsRegistryWrite, sheetsFromHtml, sizeFromBytes,
} from "./core.js";

const execFileAsync = promisify(execFile);
const rawArgs = process.argv.slice(2);
const wantDetach = rawArgs.includes("--detach");
const posArgs = rawArgs.filter((a) => a !== "--detach");
const [stateFile, dataRoot] = posArgs;
if (!stateFile || !dataRoot) process.exit(2);
if (wantDetach) {
  const child = spawn(process.execPath, [process.argv[1], stateFile, dataRoot], {
    detached: true, windowsHide: true, stdio: "ignore",
  });
  child.once("spawn", () => { child.unref(); process.exit(0); });
  child.once("error", () => process.exit(1));
  await new Promise(() => {});
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cacheDir = path.join(dataRoot, "cache");
const thumbsDir = path.join(dataRoot, "thumbs");
const loDir = path.join(dataRoot, "libreoffice");
const loProfile = path.join(loDir, "profile");
const loFonts = path.join(loDir, "fonts.conf");
const nativeBin = path.join(dataRoot, "herdr-docrender");
const nativeSrc = path.join(__dirname, "native", "herdr-docrender.swift");
const lokBin = path.join(dataRoot, "herdr-loconvert");
const lokSrc = path.join(__dirname, "native", "herdr-loconvert.c");
const PAGE_SIDE = 2160, THUMB_SIDE = 200, THUMB_MAX = 200, THUMB_DOCS = 40, PAGE_RENDER_VER = "r2";
const IMAGE_LIMIT = 32 * 1024 * 1024, IMAGE_SIDE = 16384, PREWARM_MAX_BYTES = 15 * 1024 * 1024;
const IDLE_MS = 20 * 60 * 1000, REMOTE_TTL_MS = 45000;
const CJK_LOCALE = `<?xml version="1.0" encoding="UTF-8"?>\n<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n<item oor:path="/org.openoffice.Office.Linguistic/General"><prop oor:name="DefaultLocale_CJK" oor:op="fuse"><value>zh-CN</value></prop></item>\n<item oor:path="/org.openoffice.Office.Common/VCL"><prop oor:name="UseSkia" oor:op="fuse"><value>false</value></prop></item>\n<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="UseOpenCL" oor:op="fuse"><value>false</value></prop></item>\n</oor:items>\n`;

const RUNTIME_ENV = (() => {
  try {
    const appDir = path.resolve(dataRoot, "..", "..");
    const envFile = path.join(appDir, "data", "herdr-workbench", "runtime-env.json");
    if (fs.existsSync(envFile)) return JSON.parse(fs.readFileSync(envFile, "utf8")) || {};
  } catch {}
  return {};
})();
const pickBin = (list) => list.find((p) => p && fs.existsSync(p)) ?? null;
const resolveTool = (name, fixedPaths = []) => {
  const isWin = process.platform === "win32";
  const exe = isWin && !path.extname(name) ? `${name}.exe` : name;
  const fromEnv = RUNTIME_ENV?.[name];
  if (typeof fromEnv === "string" && fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const fromFixed = pickBin(fixedPaths);
  if (fromFixed) return fromFixed;
  for (const d of String(process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    const cand = path.join(d, exe);
    if (fs.existsSync(cand)) return cand;
  }
  if (isWin) {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const winDirs = [
      path.join(localApp, "Programs", "poppler", "Library", "bin"),
      path.join(localApp, "Programs", "poppler", "bin"),
      path.join(localApp, "Programs", "LibreOffice", "program"),
      path.join(pf, "LibreOffice", "program"),
      path.join(pf86, "LibreOffice", "program"),
      path.join(localApp, "Programs", "herdr-core"),
      path.join(localApp, "Programs", "ImageMagick"),
      path.join(os.homedir(), "scoop", "shims"),
      path.join(os.homedir(), ".local", "bin"),
    ];
    // Poppler Windows zip extracts into Programs\poppler\poppler-<ver>\Library\bin
    const popRoot = path.join(localApp, "Programs", "poppler");
    if (fs.existsSync(popRoot)) {
      try {
        for (const sub of fs.readdirSync(popRoot)) {
          winDirs.unshift(path.join(popRoot, sub, "Library", "bin"), path.join(popRoot, sub, "bin"));
        }
      } catch {}
    }
    for (const d of winDirs) {
      const cand = path.join(d, exe);
      if (fs.existsSync(cand)) return cand;
    }
  }
  return null;
};
const SOFFICE = resolveTool("soffice", ["/Applications/LibreOffice.app/Contents/MacOS/soffice", "/opt/homebrew/bin/soffice", "/usr/local/bin/soffice"]);
const PDFTOPPM = resolveTool("pdftoppm", ["/opt/homebrew/bin/pdftoppm", "/usr/local/bin/pdftoppm", "/usr/bin/pdftoppm"]);
const PDFINFO = resolveTool("pdfinfo", ["/opt/homebrew/bin/pdfinfo", "/usr/local/bin/pdfinfo", "/usr/bin/pdfinfo"]);
const SIPS = process.platform === "darwin" ? pickBin(["/usr/bin/sips"]) : null;
const MAGICK = resolveTool("magick", ["/opt/homebrew/bin/magick", "/usr/local/bin/magick"]);
const SWIFTC = process.platform === "darwin" ? pickBin(["/usr/bin/swiftc"]) : null;
const CLANG = process.platform === "darwin" ? pickBin(["/usr/bin/clang", "/opt/homebrew/bin/clang", "/usr/local/bin/clang"]) : null;
const LO_FRAMEWORKS = (() => {
  if (!SOFFICE) return null;
  const fw = SOFFICE.replace(/\/MacOS\/soffice$/, "/Frameworks");
  if (fw !== SOFFICE && fs.existsSync(path.join(fw, "libmergedlo.dylib"))) return fw;
  const prog = path.dirname(SOFFICE);
  if (fs.existsSync(path.join(prog, "libsofficeapp.so"))) return prog;
  return null;
})();
const WARM_FODP = `<?xml version="1.0" encoding="UTF-8"?><office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.presentation"><office:body><office:presentation><draw:page draw:name="s1"/></office:presentation></office:body></office:document>`;
const HC = resolveTool("hc", [path.join(os.homedir(), ".local/bin/hc"), "/opt/homebrew/bin/hc", "/usr/local/bin/hc"]) || (process.platform === "win32" ? "hc.exe" : "hc");
const HC_STREAM = fileURLToPath(new URL("../file-editor/hc-stream.mjs", import.meta.url));
const REMOTE_LIMIT = 300 * 1000 * 1000;
const COMPRESSIBLE_REMOTE_EXTS = new Set(["pdf", "csv", "tsv", "md", "markdown", "txt", "rtf", "svg", "html", "htm", "xml", "json", "bmp", "tiff", "tif", "log", "yaml", "yml", "doc", "xls", "ppt", "hml"]);

// True 1-RTT remote stat+stream protocol:
// Args: $1=path, $2=wantGzip("1"|"0"), $3=prevStamp("size:mtimeKey:ino" or ""), $4=limitBytes
// Output line 1:
//   "U\n"                      -> unchanged vs prevStamp (0 bytes downloaded!)
//   "D\n"                      -> is directory
//   "M\n"                      -> missing
//   "L <size>\n"               -> exceeds limit
//   "G <size> <mtime> <ino>\n" -> followed immediately by gzip -1 stream
//   "R <size> <mtime> <ino>\n" -> followed immediately by raw file stream
//   "B <size> <mtime> <ino>\n" -> too big for one call even with gzip: `hc exec` cuts output at 8 MB and exits 0
const REMOTE_STAT_AND_STREAM_SH = `
[ -e "$1" ] || { printf "M\\n"; exit 0; }
[ -d "$1" ] && { printf "D\\n"; exit 0; }
if [ "$(uname)" = Darwin ]; then
  s=$(stat -L -f "%z %.9Fm %i" "$1" 2>/dev/null) || exit 1
else
  s=$(stat -L -c "%s %Y.%N %i" "$1" 2>/dev/null || stat -L -c "%s %Y %i" "$1") || exit 1
fi
set -- "$1" "$2" "$3" "$4" $s
sz="$5"; mt="$6"; ino="$7"
if [ -n "$4" ] && [ "$4" -gt 0 ] 2>/dev/null && [ "$sz" -gt "$4" ] 2>/dev/null; then
  printf "L %s\\n" "$sz"; exit 0
fi
if [ -n "$3" ] && [ "$3" = "$sz:$mt:$ino" ]; then
  printf "U\\n"; exit 0
fi
how=R sent="$sz"
if [ "$2" = "1" ] && [ "$sz" -gt 1024 ] 2>/dev/null && command -v gzip >/dev/null 2>&1; then
  how=G
  [ "$sz" -gt 8000000 ] && sent=$(($(gzip -1 -c -- "$1" 2>/dev/null | head -c 8000001 | wc -c)))
fi
[ "$sent" -gt 8000000 ] && how=B
printf "%s %s %s %s\\n" "$how" "$sz" "$mt" "$ino"
case $how in
  G) exec gzip -1 -c -- "$1" ;;
  R) exec cat -- "$1" ;;
esac`;

const extOf = (p) => { const b = path.basename(p), i = b.lastIndexOf("."); return i > 0 ? b.slice(i + 1).toLowerCase() : ""; };
const keyOf = (p, st, on = "") => crypto.createHash("sha256").update(`${on || ""}\0${p}\0${st.size}\0${st.mtimeKey ?? Math.round(st.mtimeMs ?? 0)}\0${st.ino ?? 0}`).digest("hex").slice(0, 32);
const exists = (p) => fs.existsSync(p);
const notFound = () => Object.assign(new Error("File not found"), { code: "ENOENT" });
const fileStat = async (p) => { const st = await fsp.stat(p); if (!st.isFile()) throw notFound(); return st; };

const atomicWrite = async (dst, data) => {
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, dst);
};

function tryAcquireRecoveryLockForPublish() {
  if (path.basename(path.dirname(dataRoot)) !== "data") return { acquired: false, bypass: true };
  const herdrHome = path.resolve(dataRoot, "../..");
  const recRoot = path.join(herdrHome, "data", "herdr-recovery");
  const lockPath = path.join(recRoot, ".op.lock");
  const token = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  const payload = JSON.stringify({ pid: process.pid, host: os.hostname(), token, createdAt: new Date().toISOString() }) + "\n";
  const candPath = `${lockPath}.cand.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.mkdirSync(recRoot, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(recRoot, 0o700); } catch {}
    fs.writeFileSync(candPath, payload, { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(candPath, 0o600); } catch {}
    try {
      fs.linkSync(candPath, lockPath);
      return { acquired: true, lockPath, token };
    } catch (e) {
      if (e?.code === "EEXIST") return { acquired: false, busy: true };
      throw e;
    }
  } catch {
    return { acquired: false, busy: true };
  } finally {
    try { fs.unlinkSync(candPath); } catch {}
  }
}

function releaseRecoveryLock(lock) {
  if (!lock?.acquired || !lock.lockPath) return;
  try {
    const raw = JSON.parse(fs.readFileSync(lock.lockPath, "utf8"));
    if (raw?.token === lock.token) fs.unlinkSync(lock.lockPath);
  } catch {}
}

async function publishCompiledBinary(tmpPath, dstBin, srcFile) {
  const lock = tryAcquireRecoveryLockForPublish();
  if (!lock.acquired && !lock.bypass) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    return false;
  }
  try {
    if (!exists(srcFile)) {
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
      return false;
    }
    try {
      fs.accessSync(dstBin, fs.constants.X_OK);
      if (fs.statSync(srcFile).mtimeMs <= fs.statSync(dstBin).mtimeMs + 1000) {
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
        return true;
      }
    } catch {}
    await fsp.rename(tmpPath, dstBin);
    return true;
  } finally {
    releaseRecoveryLock(lock);
  }
}

// MARK: - Deduplication

const inFlight = new Map();
function dedupe(k, fn) {
  if (!inFlight.has(k)) {
    const p = Promise.resolve().then(fn).finally(() => { if (inFlight.get(k) === p) inFlight.delete(k); });
    inFlight.set(k, p);
  }
  return inFlight.get(k);
}

// MARK: - Persistent Native macOS Swift Renderer (CoreGraphics + QuickLookThumbnailing + ImageIO)

class NativeRenderer {
  constructor() {
    this.proc = null;
    this.buf = "";
    this.seq = 0;
    this.pending = new Map();
    this.compilePromise = null;
    this.disabled = process.platform !== "darwin" || process.env.DOCVIEW_NO_NATIVE === "1";
  }

  hasBinary() {
    if (this.disabled) return false;
    try {
      fs.accessSync(nativeBin, fs.constants.X_OK);
      if (exists(nativeSrc) && fs.statSync(nativeSrc).mtimeMs > fs.statSync(nativeBin).mtimeMs + 1000) return false;
      return true;
    } catch { return false; }
  }

  ensureCompiledBackground() {
    if (this.disabled || this.hasBinary() || !SWIFTC || !exists(nativeSrc) || this.compilePromise) return;
    this.compilePromise = (async () => {
      const tmp = `${nativeBin}.tmp.${process.pid}`;
      try {
        await fsp.mkdir(dataRoot, { recursive: true });
        await execFileAsync(SWIFTC, [
          "-O", nativeSrc, "-o", tmp,
          "-framework", "CoreGraphics", "-framework", "ImageIO",
          "-framework", "UniformTypeIdentifiers", "-framework", "QuickLookThumbnailing",
        ], { timeout: 30000 });
        await publishCompiledBinary(tmp, nativeBin, nativeSrc);
      } catch {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        this.disabled = true;
      } finally {
        this.compilePromise = null;
      }
    })();
  }

  spawnWorker() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return true;
    if (!this.hasBinary()) {
      this.ensureCompiledBackground();
      return false;
    }
    try {
      const child = spawn(nativeBin, [], { stdio: ["pipe", "pipe", "ignore"] });
      this.proc = child;
      this.buf = "";
      child.stdout.on("data", (chunk) => {
        this.buf += chunk.toString("utf8");
        let idx;
        while ((idx = this.buf.indexOf("\n")) >= 0) {
          const line = this.buf.slice(0, idx);
          this.buf = this.buf.slice(idx + 1);
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            const entry = this.pending.get(msg.id);
            if (entry) {
              this.pending.delete(msg.id);
              clearTimeout(entry.timer);
              entry.resolve(msg);
            }
          } catch {}
        }
      });
      let deadHandled = false;
      const onDead = () => {
        if (deadHandled) return;
        deadHandled = true;
        if (this.proc === child) this.proc = null;
        for (const [id, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error("Native renderer exited"));
          this.pending.delete(id);
        }
      };
      child.stdin?.on?.("error", onDead);
      child.on("exit", onDead);
      child.on("error", onDead);
      return true;
    } catch {
      this.proc = null;
      return false;
    }
  }

  async request(payload, timeoutMs = 10000) {
    if (!this.spawnWorker()) return null;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Native renderer timeout (${payload.op})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, (err) => {
          if (err && this.pending.has(id)) {
            this.pending.delete(id);
            clearTimeout(timer);
            reject(err);
          }
        });
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    }).catch(() => null);
  }

  close() {
    if (this.proc && !this.proc.killed) {
      try { this.proc.stdin.write('{"op":"quit"}\n', () => {}); } catch {}
      try { this.proc.kill("SIGTERM"); } catch {}
    }
    this.proc = null;
  }
}

const native = new NativeRenderer();

// MARK: - Persistent In-Memory LibreOfficeKit Converter (eliminates ~2.5-3.5s per-file soffice cold boot)
// Includes periodic idle recycling (prevents long-run LOK RSS bloat) + 3-crash/60s circuit breaker.

// Calibrated empirically from 30-round real PPTX stress bench (654 MB steady plateau, +0.13 MB/conv):
// 1200 MB (~1.8x plateau) avoids false recycles while catching true leaks; 80 converts bounds drift <12 MB.
const LOK_MAX_CONVERTS = 80;
const LOK_MAX_RSS_KB = 1200 * 1024;
const LOK_CRASH_WINDOW_MS = 60000;
const LOK_CRASH_LIMIT = 3;
const LOK_CIRCUIT_COOLDOWN_MS = 300000;

class LokConverter {
  constructor() {
    this.proc = null;
    this.seq = 0;
    this.ready = false;
    this.readyPromise = null;
    this.readyResolve = null;
    this.warmed = false;
    this.compilePromise = null;
    this.spawnPromise = null;
    this.lastExitPromise = Promise.resolve();
    this.activeReq = null; // { id, child, resolve, reject, timer }
    this.interactiveQueue = [];
    this.prewarmQueue = [];
    this.closed = false;
    this.convertCount = 0;
    this.crashTimestamps = [];
    this.circuitOpenUntil = 0;
    this.recycling = false;
    this.disabled = !LO_FRAMEWORKS || process.env.DOCVIEW_NO_LOK === "1";
  }

  isCircuitOpen() {
    return Date.now() < this.circuitOpenUntil;
  }

  hasBinary() {
    if (this.disabled) return false;
    try {
      fs.accessSync(lokBin, fs.constants.X_OK);
      if (exists(lokSrc) && fs.statSync(lokSrc).mtimeMs > fs.statSync(lokBin).mtimeMs + 1000) return false;
      return true;
    } catch { return false; }
  }

  isReady() {
    return Boolean(!this.disabled && !this.isCircuitOpen() && this.ready && this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  ensureCompiledBackground() {
    if (this.disabled || this.hasBinary() || !CLANG || !exists(lokSrc) || this.compilePromise) return;
    this.compilePromise = (async () => {
      const tmp = `${lokBin}.tmp.${process.pid}`;
      try {
        await fsp.mkdir(dataRoot, { recursive: true });
        await execFileAsync(CLANG, ["-O2", lokSrc, "-o", tmp, "-ldl"], { timeout: 30000 });
        if (this.closed) { await fsp.rm(tmp, { force: true }).catch(() => {}); return; }
        const published = await publishCompiledBinary(tmp, lokBin, lokSrc);
        if (published && !this.closed) this.spawnWorker().catch(() => {});
      } catch {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        this.disabled = true;
      } finally {
        this.compilePromise = null;
      }
    })();
  }

  async spawnWorker() {
    if (this.disabled || this.closed || this.isCircuitOpen()) return false;
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return true;
    if (this.spawnPromise) return this.spawnPromise;
    if (!this.hasBinary()) {
      this.ensureCompiledBackground();
      return false;
    }
    this.spawnPromise = (async () => {
      try {
        // Wait for any previous worker using lok-prof to exit cleanly before spawning a replacement.
        await this.lastExitPromise.catch(() => {});
        if (this.disabled || this.closed || this.isCircuitOpen()) return false;
        if (this.proc && !this.proc.killed && this.proc.exitCode === null) return true;
        await ensureLoSetup();
        if (this.disabled || this.closed || this.isCircuitOpen()) return false;
        const lokProf = path.join(loDir, "lok-prof");
        const lokUser = path.join(lokProf, "user");
        await fsp.mkdir(lokUser, { recursive: true });
        const reg = path.join(lokUser, "registrymodifications.xcu");
        if (needsRegistryWrite(await fsp.readFile(reg, "utf8").catch(() => ""))) await fsp.writeFile(reg, CJK_LOCALE);
        await fsp.rm(path.join(lokProf, ".lock"), { force: true }).catch(() => {});
        if (this.disabled || this.closed || this.isCircuitOpen()) return false;
        const env = { ...process.env, LANG: "en_US.UTF-8", LC_CTYPE: "en_US.UTF-8", FONTCONFIG_FILE: loFonts };
        const child = spawn(lokBin, [LO_FRAMEWORKS, `file://${lokProf}`], { stdio: ["pipe", "pipe", "ignore"], env });
        child._intentionalExit = false;
        this.proc = child;
        this.ready = false;
        this.warmed = false;
        this.readyPromise = new Promise((resolve) => { this.readyResolve = resolve; });
        let resolveExit;
        this.lastExitPromise = new Promise((resolve) => { resolveExit = resolve; });
        let childBuf = "";

        child.stdout.on("data", (chunk) => {
          if (this.proc !== child) return;
          childBuf += chunk.toString("utf8");
          let idx;
          while ((idx = childBuf.indexOf("\n")) >= 0) {
            const line = childBuf.slice(0, idx);
            childBuf = childBuf.slice(idx + 1);
            if (!line.trim()) continue;
            try {
              const msg = JSON.parse(line);
              if (this.proc !== child) return;
              if (typeof msg.ready === "boolean") {
                this.ready = msg.ready;
                const r = this.readyResolve;
                this.readyResolve = null;
                r?.(this.ready);
                if (this.ready) {
                  this.pump();
                  this.scheduleWarmup();
                }
                continue;
              }
              if (this.activeReq && this.activeReq.child === child && msg.id === this.activeReq.id) {
                const cur = this.activeReq;
                this.activeReq = null;
                clearTimeout(cur.timer);
                cur.resolve(msg);
                this.pump();
              }
            } catch {}
          }
        });

        let deadHandled = false;
        const onDead = () => {
          if (deadHandled) return;
          deadHandled = true;
          resolveExit?.();
          const expected = Boolean(child._intentionalExit || this.closed);
          const wasCurrent = this.proc === child;
          if (wasCurrent) {
            this.proc = null;
            this.ready = false;
            const r = this.readyResolve;
            this.readyResolve = null;
            r?.(false);
          }
          if (!expected) {
            const now = Date.now();
            this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts < LOK_CRASH_WINDOW_MS);
            this.crashTimestamps.push(now);
            if (this.crashTimestamps.length >= LOK_CRASH_LIMIT) {
              this.circuitOpenUntil = now + LOK_CIRCUIT_COOLDOWN_MS;
            }
          }
          if (this.activeReq && this.activeReq.child === child) {
            const cur = this.activeReq;
            this.activeReq = null;
            clearTimeout(cur.timer);
            cur.reject(new Error("LibreOfficeKit worker exited"));
          }
          if (wasCurrent) {
            while (this.interactiveQueue.length) this.interactiveQueue.pop().reject(new Error("LibreOfficeKit worker exited"));
            while (this.prewarmQueue.length) this.prewarmQueue.shift().reject(new Error("LibreOfficeKit worker exited"));
          }
        };
        child.stdin?.on?.("error", onDead);
        child.on("exit", onDead);
        child.on("error", onDead);
        return true;
      } catch {
        this.proc = null;
        this.ready = false;
        return false;
      }
    })().finally(() => { this.spawnPromise = null; });
    return this.spawnPromise;
  }

  scheduleWarmup() {
    if (this.warmed || !this.isReady()) return;
    this.warmed = true;
    setTimeout(async () => {
      if (!this.isReady() || this.activeReq || this.interactiveQueue.length > 0) return;
      const wIn = path.join(loDir, `warm-${process.pid}.fodp`);
      const wOut = path.join(loDir, `warm-${process.pid}.pdf`);
      try {
        await fsp.writeFile(wIn, WARM_FODP);
        await this.convert(wIn, wOut, "pdf", "", { isPrewarm: true, timeoutMs: 15000 }).catch(() => null);
      } finally {
        await fsp.rm(wIn, { force: true }).catch(() => {});
        await fsp.rm(wOut, { force: true }).catch(() => {});
      }
    }, 50).unref?.();
  }

  async waitReady(maxWaitMs = 4000) {
    if (this.disabled || this.closed || this.isCircuitOpen()) return false;
    if (this.isReady()) return true;
    if (!this.proc) {
      const ok = await this.spawnWorker();
      if (!ok) return false;
    }
    if (!this.readyPromise) return this.isReady();
    if (maxWaitMs <= 0) return this.isReady();
    return Promise.race([
      this.readyPromise,
      new Promise((r) => setTimeout(() => r(this.isReady()), maxWaitMs)),
    ]);
  }

  pump() {
    if (!this.isReady() || this.activeReq) return;
    let job = null;
    while (this.interactiveQueue.length > 0) {
      const cand = this.interactiveQueue.pop(); // LIFO: newest click first
      if (cand.signal?.aborted) {
        const err = new Error("Cancelled");
        err.code = "cancelled";
        cand.reject(err);
        continue;
      }
      job = cand;
      break;
    }
    if (!job && this.prewarmQueue.length > 0) job = this.prewarmQueue.shift();
    if (!job) return;
    const activeChild = this.proc;
    const id = ++this.seq;
    const timer = setTimeout(() => {
      if (this.activeReq?.id === id && this.activeReq.child === activeChild) {
        const cur = this.activeReq;
        this.activeReq = null;
        try { activeChild?.kill("SIGKILL"); } catch {}
        cur.reject(new Error("LibreOfficeKit conversion timed out"));
      }
    }, job.timeoutMs);
    this.activeReq = { id, child: activeChild, resolve: job.resolve, reject: job.reject, timer };
    try {
      activeChild.stdin.write(`${JSON.stringify({ id, ...job.payload })}\n`, (err) => {
        if (err && this.activeReq?.id === id && this.activeReq.child === activeChild) {
          this.activeReq = null;
          clearTimeout(timer);
          job.reject(err);
        }
      });
    } catch (e) {
      this.activeReq = null;
      clearTimeout(timer);
      job.reject(e);
    }
  }

  maybeRecycleOnIdle() {
    const target = this.proc;
    if (this.closed || this.recycling || !target || this.activeReq || this.interactiveQueue.length > 0 || this.prewarmQueue.length > 0) return;
    const doRecycle = (childToRecycle) => {
      if (this.closed || this.recycling || this.proc !== childToRecycle || this.activeReq || this.interactiveQueue.length > 0 || this.prewarmQueue.length > 0) return;
      this.recycling = true;
      childToRecycle._intentionalExit = true;
      this.convertCount = 0;
      this.proc = null;
      this.ready = false;
      const r = this.readyResolve;
      this.readyResolve = null;
      r?.(false);
      const waitExit = this.lastExitPromise;
      try { childToRecycle.stdin.write('{"op":"quit"}\n', () => {}); } catch {}
      const termTimer = setTimeout(() => { try { if (childToRecycle.exitCode === null) childToRecycle.kill("SIGTERM"); } catch {} }, 800);
      termTimer.unref?.();
      const killTimer = setTimeout(() => { try { if (childToRecycle.exitCode === null) childToRecycle.kill("SIGKILL"); } catch {} }, 2500);
      killTimer.unref?.();
      Promise.race([waitExit, new Promise((res) => setTimeout(res, 2800))])
        .finally(() => {
          clearTimeout(termTimer);
          clearTimeout(killTimer);
          this.recycling = false;
          if (!this.closed && !this.isCircuitOpen()) this.spawnWorker().catch(() => {});
        });
    };
    if (this.convertCount >= LOK_MAX_CONVERTS) {
      doRecycle(target);
      return;
    }
    if (this.convertCount > 0 && this.convertCount % 10 === 0 && target.pid) {
      const pid = String(target.pid);
      execFileAsync("/bin/ps", ["-o", "rss=", "-p", pid], { timeout: 1500 })
        .then(({ stdout }) => {
          if (this.proc !== target) return;
          const rssKb = Number(String(stdout || "").trim()) || 0;
          if (rssKb > LOK_MAX_RSS_KB) doRecycle(target);
        })
        .catch(() => {});
    }
  }

  async convert(input, out, format, filterOptions = "", { isPrewarm = false, signal = null, timeoutMs = 120000 } = {}) {
    if (this.disabled || this.closed || this.isCircuitOpen()) return null;
    const ready = await this.waitReady(isPrewarm ? 500 : 4000);
    if (!ready || this.closed) return null;
    if (signal?.aborted) {
      const err = new Error("Cancelled");
      err.code = "cancelled";
      throw err;
    }
    return new Promise((resolve, reject) => {
      const payload = { op: "convert", input, out, format };
      if (filterOptions) payload.filterOptions = filterOptions;
      const entry = { payload, signal, timeoutMs, resolve, reject };
      if (isPrewarm) this.prewarmQueue.push(entry);
      else this.interactiveQueue.push(entry);
      this.pump();
    }).then((res) => {
      if (res?.ok) {
        this.convertCount++;
        setImmediate(() => this.maybeRecycleOnIdle());
      }
      return res;
    }).catch((e) => {
      if (e?.code === "cancelled") throw e;
      return null;
    });
  }

  close() {
    this.closed = true;
    const err = new Error("LibreOfficeKit closed");
    if (this.activeReq) {
      const cur = this.activeReq;
      this.activeReq = null;
      clearTimeout(cur.timer);
      cur.reject(err);
    }
    while (this.interactiveQueue.length) this.interactiveQueue.pop().reject(err);
    while (this.prewarmQueue.length) this.prewarmQueue.shift().reject(err);
    const r = this.readyResolve;
    this.readyResolve = null;
    r?.(false);
    const old = this.proc;
    this.proc = null;
    this.ready = false;
    if (old && !old.killed) {
      old._intentionalExit = true;
      try { old.stdin.write('{"op":"quit"}\n', () => {}); } catch {}
      try { old.kill("SIGTERM"); } catch {}
    }
  }
}

const lok = new LokConverter();

// MARK: - 1-RTT Remote Stat+Stream Cache (0 RTT within 8s TTL, 1 RTT cold or revalidate)

const remoteCacheIndex = new Map(); // `${machine}\0${remotePath}` -> { local, key, st, checkedAt }
const remoteFetchEpoch = new Map(); // `${machine}\0${remotePath}` -> monotonic int
const getRemoteEpoch = (idxKey) => remoteFetchEpoch.get(idxKey) || 0;
const bumpRemoteEpoch = (idxKey) => {
  const next = getRemoteEpoch(idxKey) + 1;
  remoteFetchEpoch.set(idxKey, next);
  return next;
};

const fetchInPieces = (machine, remotePath, dest) => new Promise((done, fail) => {
  execFile(process.execPath, [HC_STREAM, "get", machine, remotePath, dest], { windowsHide: true, timeout: 600000, env: { ...process.env, HERDR_HC_BIN: HC } },
    (e, _out, stderr) => (e ? fail(new Error(stderr.trim().split("\n")[0] || e.message)) : done()));
});

async function fetchRemoteToCache(machine, remotePath, limit = REMOTE_LIMIT, { fresh = false } = {}) {
  const idxKey = `${machine}\0${remotePath}`;
  if (fresh) bumpRemoteEpoch(idxKey);
  const fetchEp = getRemoteEpoch(idxKey);
  const prev = remoteCacheIndex.get(idxKey);
  if (!fresh && prev && (Date.now() - prev.checkedAt) < REMOTE_TTL_MS && exists(prev.local)) {
    try {
      if (fs.statSync(prev.local).size === prev.st.size) {
        return { local: prev.local, key: prev.key, st: prev.st, cached: true, rtts: 0 };
      }
    } catch {}
  }

  return dedupe(`remote:${idxKey}:e${fetchEp}`, async () => {
    const prevNow = remoteCacheIndex.get(idxKey);
    if (!fresh && prevNow && (Date.now() - prevNow.checkedAt) < REMOTE_TTL_MS && exists(prevNow.local)) {
      try {
        if (fs.statSync(prevNow.local).size === prevNow.st.size) {
          return { local: prevNow.local, key: prevNow.key, st: prevNow.st, cached: true, rtts: 0 };
        }
      } catch {}
    }
    await fsp.mkdir(cacheDir, { recursive: true });
    const ext = extOf(remotePath);
    const wantGzip = COMPRESSIBLE_REMOTE_EXTS.has(ext) ? "1" : "0";
    const prevStamp = (prevNow && exists(prevNow.local)) ? `${prevNow.st.size}:${prevNow.st.mtimeKey}:${prevNow.st.ino}` : "";
    const proc = spawn(HC, [
      "exec", "--on", machine, "--timeout", "120", "--",
      "sh", "-c", REMOTE_STAT_AND_STREAM_SH, "docview-get",
      remotePath, wantGzip, prevStamp, String(limit || REMOTE_LIMIT),
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stderr = "";
    proc.stderr.on("data", (d) => { if (stderr.length < 4096) stderr += d.toString("utf8"); });
    const exitPromise = new Promise((resolve, reject) => {
      proc.on("error", reject);
      proc.on("close", (code) => resolve(code ?? 1));
    });
    let tmp = null;
    try {
      // Read first header line terminated by '\n'
      const header = await new Promise((resolve, reject) => {
        let chunks = [];
        let total = 0;
        const onData = (chunk) => {
          const nl = chunk.indexOf(0x0a);
          if (nl >= 0) {
            proc.stdout.pause();
            proc.stdout.removeListener("data", onData);
            proc.stdout.removeListener("end", onEnd);
            proc.stdout.removeListener("error", onErr);
            chunks.push(chunk.subarray(0, nl));
            const line = Buffer.concat(chunks).toString("utf8").trim();
            const rest = chunk.subarray(nl + 1);
            resolve({ line, rest });
            return;
          }
          total += chunk.length;
          if (total > 1024) {
            proc.stdout.pause();
            proc.stdout.removeListener("data", onData);
            reject(new Error("Invalid remote stream header"));
            return;
          }
          chunks.push(chunk);
        };
        const onEnd = () => reject(new Error(stderr.trim().split("\n")[0] || "Empty remote stream"));
        const onErr = (e) => reject(e);
        proc.stdout.on("data", onData);
        proc.stdout.once("end", onEnd);
        proc.stdout.once("error", onErr);
      });

      const parts = header.line.split(/\s+/);
      const tag = parts[0];
      if (tag === "M" || tag === "D") {
        await exitPromise.catch(() => {});
        throw notFound();
      }
      if (tag === "L") {
        await exitPromise.catch(() => {});
        throw new Error(`This file exceeds the ${Math.round((limit || REMOTE_LIMIT) / 1e6)} MB preview limit over SSH`);
      }
      if (tag === "U" && prevNow && exists(prevNow.local)) {
        await exitPromise.catch(() => {});
        if (getRemoteEpoch(idxKey) === fetchEp) prevNow.checkedAt = Date.now();
        return { local: prevNow.local, key: prevNow.key, st: prevNow.st, cached: true, rtts: 1 };
      }
      if (tag !== "G" && tag !== "R" && tag !== "B") {
        throw new Error(`Invalid remote stream header (${header.line.slice(0, 32)})`);
      }
      const size = Number(parts[1]), mtimeKey = parts[2] || "0", ino = parts[3] || "0";
      if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid remote file size");
      const st = { size, mtimeKey, ino };
      const key = keyOf(remotePath, st, machine);
      const out = path.join(cacheDir, `${key}${ext ? "." + ext : ""}`);
      if (exists(out)) {
        try {
          if (fs.statSync(out).size === size) {
            try { proc.kill("SIGTERM"); } catch {}
            if (getRemoteEpoch(idxKey) === fetchEp) {
              const entry = { local: out, key, st, checkedAt: Date.now() };
              remoteCacheIndex.set(idxKey, entry);
              if (remoteCacheIndex.size > 200) remoteCacheIndex.delete(remoteCacheIndex.keys().next().value);
            }
            return { local: out, key, st, cached: true, rtts: 1 };
          }
        } catch {}
      }

      tmp = `${out}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
      const passthrough = new PassThrough();
      if (header.rest.length > 0) passthrough.write(header.rest);
      proc.stdout.pipe(passthrough);
      proc.stdout.resume();
      if (tag === "G") await pipeline(passthrough, zlib.createGunzip(), fs.createWriteStream(tmp));
      else if (tag === "R") await pipeline(passthrough, fs.createWriteStream(tmp));
      const code = await exitPromise;
      if (code !== 0) throw new Error(stderr.trim().split("\n")[0] || `Remote fetch failed (${code})`);
      if (tag === "B") await fetchInPieces(machine, remotePath, tmp);
      const gotSize = fs.statSync(tmp).size;
      if (gotSize !== size) throw new Error(`Remote file changed while fetching (${gotSize} != ${size})`);
      await fsp.rename(tmp, out);
      tmp = null;
      if (getRemoteEpoch(idxKey) === fetchEp) {
        const entry = { local: out, key, st, checkedAt: Date.now() };
        remoteCacheIndex.set(idxKey, entry);
        if (remoteCacheIndex.size > 200) remoteCacheIndex.delete(remoteCacheIndex.keys().next().value);
      }
      return { local: out, key, st, cached: false, rtts: 1 };
    } catch (e) {
      try { proc.kill("SIGKILL"); } catch {}
      if (tmp) await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  });
}

// MARK: - 2-Slot Warm Reusable LibreOffice Pool + Strictly Preemptible LIFO Queue

const LO_CONCURRENCY = 2;
let loSetupDone = false;
let loActiveCount = 0;
const loFreeSlots = Array.from({ length: LO_CONCURRENCY }, (_, i) => i);
const loProfSlot = (slot) => path.join(loDir, `prof-${slot}`);
let currentPrewarmLo = null; // { proc, aborted }
const loInteractiveQueue = [];
const loInteractiveByKey = new Map();
const loPrewarmQueue = [];

async function ensureLoSetup() {
  if (loSetupDone || !SOFFICE) return;
  loSetupDone = true;
  for (let i = 0; i < LO_CONCURRENCY; i++) {
    const userDir = path.join(loProfSlot(i), "user");
    await fsp.mkdir(userDir, { recursive: true });
    const reg = path.join(userDir, "registrymodifications.xcu");
    const curReg = await fsp.readFile(reg, "utf8").catch(() => "");
    if (needsRegistryWrite(curReg) || (process.platform === "win32" && !curReg.includes("UseOpenCL"))) await fsp.writeFile(reg, CJK_LOCALE);
  }
  if (process.platform === "darwin" && !(await fsp.readFile(loFonts, "utf8").catch(() => "")).includes(MAC_FONTS_TAG)) {
    let assets = [];
    try {
      const base = "/System/Library/AssetsV2";
      assets = fs.readdirSync(base).filter((d) => d.startsWith("com_apple_MobileAsset_Font")).map((d) => path.join(base, d));
    } catch {}
    await fsp.writeFile(loFonts, macFonts(loDir, SOFFICE, assets));
  }
}

function killProcessTree(proc, sig = "SIGTERM") {
  if (!proc) return;
  if (process.platform === "win32" && proc.pid) {
    try { execFile("taskkill.exe", ["/F", "/T", "/PID", String(proc.pid)], { windowsHide: true, timeout: 5000 }, () => {}); } catch {}
  }
  try { proc.kill(sig); } catch {}
}

function preemptPrewarmLo(exceptKey = null) {
  const h = currentPrewarmLo;
  if (!h) return;
  // Same-file interactive open promotes the already-running prewarm instead of killing 80%-done work!
  if (exceptKey && h.key === exceptKey && !h.aborted) {
    currentPrewarmLo = null;
    return;
  }
  currentPrewarmLo = null;
  h.aborted = true;
  // Evict killed prewarm from inFlight immediately so a subsequent interactive open NEVER joins a dying promise
  if (h.key) inFlight.delete(h.key);
  killProcessTree(h.proc, "SIGTERM");
}

function bumpLoJobToTop(job) {
  const idx = loInteractiveQueue.indexOf(job);
  if (idx >= 0 && idx < loInteractiveQueue.length - 1) {
    loInteractiveQueue.splice(idx, 1);
    loInteractiveQueue.push(job);
  }
}

function attachLoWaiter(job, signal) {
  job.waiters++;
  if (!signal) return;
  if (signal.aborted) {
    job.waiters = Math.max(0, job.waiters - 1);
    return;
  }
  signal.onAbort.push(() => { job.waiters = Math.max(0, job.waiters - 1); });
}

function pumpLoQueue() {
  while (loActiveCount < LO_CONCURRENCY && loFreeSlots.length > 0) {
    let job = null;
    while (loInteractiveQueue.length > 0) {
      // LIFO: the most recently opened document converts first (zero starvation behind abandoned tabs)
      const cand = loInteractiveQueue.pop();
      if (cand.key && loInteractiveByKey.get(cand.key) === cand) loInteractiveByKey.delete(cand.key);
      if (cand.waiters <= 0) {
        const err = new Error("Cancelled");
        err.code = "cancelled";
        cand.reject(err);
        continue;
      }
      job = cand;
      break;
    }
    if (!job && loActiveCount === 0) job = loPrewarmQueue.shift();
    if (!job) break;
    const slot = loFreeSlots.shift();
    loActiveCount++;
    Promise.resolve()
      .then(() => job.run(slot))
      .then(job.resolve, job.reject)
      .finally(() => {
        loFreeSlots.push(slot);
        loActiveCount--;
        pumpLoQueue();
      });
  }
}

function enqueueLo(run, priority = "interactive", { dedupeKey = null, signal = null } = {}) {
  if (priority === "interactive") {
    preemptPrewarmLo(dedupeKey);
    const job = { key: dedupeKey, run, waiters: 0, resolve: null, reject: null, promise: null };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    attachLoWaiter(job, signal);
    if (dedupeKey) loInteractiveByKey.set(dedupeKey, job);
    loInteractiveQueue.push(job);
    pumpLoQueue();
    return job.promise;
  }
  return new Promise((resolve, reject) => {
    loPrewarmQueue.push({ run, resolve, reject });
    pumpLoQueue();
  });
}

function spawnSoffice(args, env, timeoutMs, isPrewarm, dedupeKey = null) {
  return new Promise((resolve, reject) => {
    const proc = spawn(SOFFICE, args, { stdio: ["ignore", "ignore", "pipe"], env, windowsHide: true });
    let stderr = "";
    proc.stderr.on("data", (d) => { if (stderr.length < 4096) stderr += d.toString("utf8"); });
    const handle = isPrewarm ? { proc, aborted: false, key: dedupeKey } : null;
    if (handle) currentPrewarmLo = handle;
    const timer = setTimeout(() => {
      killProcessTree(proc, "SIGKILL");
      reject(new Error("LibreOffice conversion timed out"));
    }, timeoutMs);
    proc.on("error", (e) => {
      clearTimeout(timer);
      if (handle && currentPrewarmLo === handle) currentPrewarmLo = null;
      reject(e);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (handle && currentPrewarmLo === handle) currentPrewarmLo = null;
      if (handle?.aborted) {
        const err = new Error("Preempted by interactive open");
        err.code = "preempted";
        reject(err);
        return;
      }
      resolve({ code: code ?? 1, stderr });
    });
  });
}

async function officeTo(input, ext, key, target, { isPrewarm = false, signal = null, _retriedPreempt = false } = {}) {
  const out = path.join(cacheDir, `${key}.office.${target}`);
  if (exists(out)) return out;
  if (signal?.aborted) {
    const err = new Error("Cancelled");
    err.code = "cancelled";
    throw err;
  }
  const dedupeKey = `lo:${out}`;
  if (!isPrewarm) {
    preemptPrewarmLo(dedupeKey);
    // If an identical interactive job is still queued, refcount + bump to LIFO top!
    const queued = loInteractiveByKey.get(dedupeKey);
    if (queued) {
      attachLoWaiter(queued, signal);
      bumpLoJobToTop(queued);
      return queued.promise;
    }
  }
  try {
    return await dedupe(dedupeKey, () => enqueueLo(async (slot) => {
      if (exists(out)) return out;
      if (!SOFFICE) throw new Error("LibreOffice not installed");
      await ensureLoSetup();
      await fsp.mkdir(cacheDir, { recursive: true });
      const work = path.join(cacheDir, `${key}.work.${process.pid}.${Math.random().toString(36).slice(2, 6)}`);
      await fsp.rm(work, { recursive: true, force: true });
      await fsp.mkdir(work, { recursive: true });
      try {
        const staged = path.join(work, `doc.${ext}`);
        await fsp.copyFile(input, staged);
        const isSheet = FAST_SHEETS.has(ext) || LEGACY_SHEETS.has(ext);
        const filter = target === "html" ? "html" : isSheet ? 'pdf:calc_pdf_Export:{"SinglePageSheets":{"type":"boolean","value":"true"}}' : "pdf";
        const lokOpts = (isSheet && target === "pdf") ? '{"SinglePageSheets":{"type":"boolean","value":"true"}}' : "";
        const env = process.platform === "darwin"
          ? { ...process.env, LANG: "en_US.UTF-8", LC_CTYPE: "en_US.UTF-8", FONTCONFIG_FILE: loFonts }
          : process.platform === "win32"
            ? { ...process.env, LANG: "en_US.UTF-8", LC_CTYPE: "en_US.UTF-8", SAL_DISABLE_OPENCL: "1", SAL_DISABLESKIA: "1" }
            : { ...process.env, LANG: "en_US.UTF-8", LC_CTYPE: "en_US.UTF-8" };
        const loProfUri = (dirPath) => (process.platform === "win32" ? pathToFileURL(dirPath).href : `file://${dirPath}`);
        const built = path.join(work, `doc.${target}`);
        // Fast Path: persistent in-memory LibreOfficeKit worker (~0.8-1.5s warm vs ~3.5-5s soffice spawn!)
        if (!lok.disabled && (lok.isReady() || lok.hasBinary())) {
          const lr = await lok.convert(staged, built, target, lokOpts, { isPrewarm, signal, timeoutMs: 120000 });
          if (lr?.ok && exists(built) && fs.statSync(built).size > 0) {
            await fsp.rename(built, out);
            return out;
          }
          await fsp.rm(built, { force: true }).catch(() => {});
        }
        // Fallback 1: warm pre-initialized slot profile (avoids 2.2s cold profile boot tax; exclusively owned by this slot)
        const warmProf = loProfSlot(slot ?? 0);
        await fsp.rm(path.join(warmProf, ".lock"), { force: true }).catch(() => {});
        await spawnSoffice([
          `-env:UserInstallation=${loProfUri(warmProf)}`,
          "--headless", "--norestore", "--nologo", "--convert-to", filter, "--outdir", work, staged,
        ], env, 180000, isPrewarm, dedupeKey).catch((e) => { if (e?.code === "preempted") throw e; });
        // Fallback: isolated per-job LO profile if warm slot failed or was locked
        if (!exists(built)) {
          const jobProf = path.join(work, "prof");
          const jobUser = path.join(jobProf, "user");
          await fsp.mkdir(jobUser, { recursive: true });
          await fsp.writeFile(path.join(jobUser, "registrymodifications.xcu"), CJK_LOCALE);
          await spawnSoffice([
            `-env:UserInstallation=${loProfUri(jobProf)}`,
            "--headless", "--norestore", "--nologo", "--convert-to", filter, "--outdir", work, staged,
          ], env, 180000, isPrewarm, dedupeKey);
        }
        if (!exists(built)) throw new Error("LibreOffice conversion produced no output");
        await fsp.rename(built, out);
        return out;
      } finally {
        await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
      }
    }, isPrewarm ? "prewarm" : "interactive", { dedupeKey, signal }));
  } catch (e) {
    // Interactive /open must NEVER surface "Preempted by interactive open" to the user
    if (!isPrewarm && !_retriedPreempt && e?.code === "preempted") {
      inFlight.delete(dedupeKey);
      return officeTo(input, ext, key, target, { isPrewarm: false, signal, _retriedPreempt: true });
    }
    throw e;
  }
}

// MARK: - Native-First PDF Rendering & Thumbnails (10-50ms CoreGraphics, pdftoppm fallback)

function findCachedPageFile(key, target) {
  for (const ext of ["jpg", "png"]) {
    const p = path.join(cacheDir, `${key}.${PAGE_RENDER_VER}.p${target}.${ext}`);
    if (exists(p)) return { path: p, ext };
  }
  return null;
}

async function renderPdfPage(pdf, key, page = 1) {
  const pagesFile = path.join(cacheDir, `${key}.pages`);
  let total = Number((await fsp.readFile(pagesFile, "utf8").catch(() => "")).trim()) || 0;
  let target = total > 0 ? Math.max(1, Math.min(page, total)) : Math.max(1, page);
  const hit = total > 0 ? findCachedPageFile(key, target) : null;
  if (hit) {
    const sz = sizeFromBytes(await fsp.readFile(hit.path), hit.ext);
    if (sz?.width > 0) return { pdf, key, path: hit.path, ext: hit.ext, page: target, pages: total, width: sz.width, height: sz.height };
  }
  return dedupe(`pdf:${key}:${target}`, async () => {
    await fsp.mkdir(cacheDir, { recursive: true });
    // Fast Path: persistent native macOS Swift CGPDFDocument (~10-50ms, JPEG q=0.90)
    if (native.hasBinary()) {
      const outJpg = path.join(cacheDir, `${key}.${PAGE_RENDER_VER}.p${target}.jpg`);
      const nr = await native.request({ op: "pdf_page", pdf, page: target, side: PAGE_SIDE, out: outJpg, format: "jpg", quality: 0.90 }, 15000);
      if (nr?.ok && nr.pages > 0 && nr.width > 0) {
        if (nr.page !== target) {
          const clampedOut = path.join(cacheDir, `${key}.${PAGE_RENDER_VER}.p${nr.page}.jpg`);
          if (clampedOut !== outJpg) await fsp.rename(outJpg, clampedOut).catch(() => {});
          nr.path = clampedOut;
        }
        if (total !== nr.pages) await atomicWrite(pagesFile, String(nr.pages));
        return { pdf, key, path: nr.path, ext: "jpg", page: nr.page, pages: nr.pages, width: nr.width, height: nr.height };
      }
    } else {
      native.ensureCompiledBackground();
    }

    // Fallback: Poppler pdfinfo + pdftoppm PNG
    if (!(total > 0)) {
      if (!PDFINFO || !PDFTOPPM) throw new Error("Poppler (pdfinfo/pdftoppm) not installed");
      const info = await execFileAsync(PDFINFO, [pdf], { timeout: 30000, windowsHide: true });
      const m = /^Pages:\s+(\d+)/m.exec(info.stdout);
      total = Number(m?.[1] || 0);
      if (!(total > 0)) throw new Error("Invalid PDF page count");
      await atomicWrite(pagesFile, String(total));
    }
    target = Math.max(1, Math.min(page, total));
    const finalPng = path.join(cacheDir, `${key}.${PAGE_RENDER_VER}.p${target}.png`);
    if (!exists(finalPng)) {
      const prefix = finalPng.slice(0, -4);
      await execFileAsync(PDFTOPPM, ["-png", "-cropbox", "-aa", "yes", "-aaVector", "yes", "-f", String(target), "-l", String(target), "-scale-to", String(PAGE_SIDE), "-singlefile", pdf, prefix], { timeout: 60000, windowsHide: true });
    }
    const sz = sizeFromBytes(await fsp.readFile(finalPng), "png");
    if (!sz?.width) throw new Error("Failed to read rendered page PNG");
    return { pdf, key, path: finalPng, ext: "png", page: target, pages: total, width: sz.width, height: sz.height };
  });
}

async function prefetchPdfPages(pdf, key, pagesList, total = 0) {
  if (!pdf || !key || !Array.isArray(pagesList) || !pagesList.length) return [];
  const targets = [...new Set(pagesList.map((n) => Math.floor(Number(n) || 0)).filter((n) => n >= 1 && (total <= 0 || n <= total)))].slice(0, 16);
  if (!targets.length) return [];
  await fsp.mkdir(cacheDir, { recursive: true });
  const prefix = `${key}.${PAGE_RENDER_VER}.p`;
  if (native.hasBinary()) {
    const nr = await native.request({
      op: "pdf_pages_batch",
      pdf,
      pages: targets,
      dir: cacheDir,
      prefix,
      side: PAGE_SIDE,
      format: "jpg",
      quality: 0.90,
    }, 25000);
    if (nr?.ok && Array.isArray(nr.rendered)) {
      if (nr.pages > 0) {
        const pagesFile = path.join(cacheDir, `${key}.pages`);
        if (!exists(pagesFile)) await atomicWrite(pagesFile, String(nr.pages)).catch(() => {});
      }
      return nr.rendered.map((r) => ({ pdf, key, page: r.page, pages: nr.pages || total, path: r.path, ext: r.ext || "jpg", width: r.width, height: r.height }));
    }
  }
  const out = [];
  for (const n of targets.slice(0, 4)) {
    const r = await renderPdfPage(pdf, key, n).catch(() => null);
    if (r) out.push(r);
  }
  return out;
}

function schedulePageWindowPrefetch(pdf, key, centerPage, totalPages) {
  if (!(totalPages > 1) || !pdf || !key) return;
  const win = [];
  for (let d = 1; d <= 8; d++) if (centerPage + d <= totalPages) win.push(centerPage + d);
  if (centerPage > 1) win.push(centerPage - 1);
  if (!win.length) return;
  setImmediate(() => { prefetchPdfPages(pdf, key, win, totalPages).catch(() => {}); });
}

async function renderPdfThumbs(pdf, key, maxPages = THUMB_MAX) {
  const dir = path.join(thumbsDir, key);
  const rel = `data/docview/thumbs/${key}`;
  const metaPath = path.join(dir, "meta.json");
  if (exists(metaPath)) {
    try {
      const meta = JSON.parse(await fsp.readFile(metaPath, "utf8"));
      if (Array.isArray(meta?.thumbs) && meta.thumbs.length > 0 && exists(path.join(dir, path.basename(meta.thumbs[0].rel)))) {
        return meta.thumbs;
      }
    } catch {}
  }
  return dedupe(`thumbs:${key}`, async () => {
    await fsp.mkdir(dir, { recursive: true });
    if (native.hasBinary()) {
      const nr = await native.request({ op: "pdf_thumbs", pdf, dir, side: THUMB_SIDE, max: Math.min(THUMB_MAX, maxPages), format: "jpg", quality: 0.80 }, 20000);
      if (nr?.ok && Array.isArray(nr.thumbs) && nr.thumbs.length > 0) {
        const list = nr.thumbs.map((t) => ({ page: t.page, rel: `${rel}/${t.file}`, width: t.width, height: t.height }));
        await atomicWrite(metaPath, JSON.stringify({ count: list.length, thumbs: list }));
        pruneThumbDirs(key);
        return list;
      }
    }
    if (!PDFINFO || !PDFTOPPM) throw new Error("Poppler not installed");
    const info = await execFileAsync(PDFINFO, [pdf], { timeout: 30000, windowsHide: true });
    const total = Number(/^Pages:\s+(\d+)/m.exec(info.stdout)?.[1] || 0);
    if (!(total > 0)) return [];
    const last = Math.min(total, Math.min(THUMB_MAX, maxPages));
    await execFileAsync(PDFTOPPM, ["-png", "-cropbox", "-scale-to", String(THUMB_SIDE), "-f", "1", "-l", String(last), pdf, path.join(dir, "p")], { timeout: 120000, windowsHide: true });
    const raw = await fsp.readdir(dir);
    for (const f of raw) {
      const m = /^p-0*(\d+)\.png$/.exec(f);
      if (m) await fsp.rename(path.join(dir, f), path.join(dir, `p${Number(m[1])}.png`)).catch(() => {});
    }
    const list = [];
    for (let n = 1; n <= last; n++) {
      const p = path.join(dir, `p${n}.png`);
      const b = await fsp.readFile(p).catch(() => null);
      const sz = b ? sizeFromBytes(b, "png") : null;
      list.push({ page: n, rel: sz ? `${rel}/p${n}.png` : null, width: sz?.width, height: sz?.height });
    }
    await atomicWrite(metaPath, JSON.stringify({ count: list.length, thumbs: list }));
    pruneThumbDirs(key);
    return list;
  });
}

const thumbOrder = [];
function pruneThumbDirs(keepKey) {
  const idx = thumbOrder.indexOf(keepKey);
  if (idx >= 0) thumbOrder.splice(idx, 1);
  thumbOrder.push(keepKey);
  fsp.readdir(thumbsDir).then((all) => {
    if (all.length <= THUMB_DOCS) return;
    const keep = new Set(thumbOrder.slice(-THUMB_DOCS));
    for (const d of all) if (!keep.has(d)) fsp.rm(path.join(thumbsDir, d), { recursive: true, force: true }).catch(() => {});
  }).catch(() => {});
}

async function cacheImage(local, ext, key) {
  return dedupe(`img:${key}:${ext}`, async () => {
    const toPng = async () => {
      const out = path.join(cacheDir, `${key}.img.png`);
      if (!exists(out)) {
        await fsp.mkdir(cacheDir, { recursive: true });
        if (native.hasBinary()) {
          const nr = await native.request({ op: "img_convert", file: local, out, format: "png", maxSide: 0 }, 15000);
          if (nr?.ok && nr.width > 0) return { path: out, ext: "png", width: nr.width, height: nr.height };
        }
        const tmp = `${out}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
        let ok = false;
        if (SIPS) { try { await execFileAsync(SIPS, ["-s", "format", "png", local, "--out", tmp], { timeout: 20000 }); ok = exists(tmp) && fs.statSync(tmp).size > 0; } catch {} }
        if (!ok && MAGICK) { await execFileAsync(MAGICK, [`${local}[0]`, tmp], { timeout: 20000, windowsHide: true }); ok = exists(tmp) && fs.statSync(tmp).size > 0; }
        if (!ok) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw new Error("Cannot convert image"); }
        await fsp.rename(tmp, out);
      }
      const sz = sizeFromBytes(await fsp.readFile(out), "png");
      return sz?.width > 0 ? { path: out, ext: "png", width: sz.width, height: sz.height } : null;
    };
    if (CONVERT_IMAGES.has(ext)) return toPng();
    const out = path.join(cacheDir, `${key}.img.${ext}`);
    if (!exists(out)) {
      await fsp.mkdir(cacheDir, { recursive: true });
      const tmp = `${out}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
      await fsp.copyFile(local, tmp);
      await fsp.rename(tmp, out);
    }
    const sz = sizeFromBytes(await fsp.readFile(out), ext);
    return sz?.width > 0 ? { path: out, ext, width: sz.width, height: sz.height } : toPng();
  });
}

// MARK: - In-Memory LRU Cache

const memCache = new Map();
const MEM_CACHE_MAX = 64;
function memGet(k) {
  const hit = memCache.get(k);
  if (!hit) return null;
  if (hit.checkPath && !exists(hit.checkPath)) { memCache.delete(k); return null; }
  memCache.delete(k); memCache.set(k, hit);
  return hit.value;
}
function memSet(k, value, checkPath = null) {
  memCache.delete(k);
  memCache.set(k, { value, checkPath });
  if (memCache.size > MEM_CACHE_MAX) memCache.delete(memCache.keys().next().value);
  return value;
}

// MARK: - Open & Instant Fast Preview

async function openDocument(filePath, { sheetIdx = 0, page = 1, keyOverride = null, isPrewarm = false, forcePages = false, signal = null } = {}) {
  const st = await fsp.stat(filePath).catch(() => null);
  if (!st || !st.isFile()) throw new Error("File not found");
  const ext = extOf(filePath);
  const key = keyOverride || keyOf(filePath, st);
  const mtime = Math.floor((st.mtimeMs ?? 0) / 1000);
  const memKey = `${key}:s${sheetIdx}:p${page}${forcePages ? ":fp" : ""}`;
  const cached = memGet(memKey);
  if (cached) return cached;
  await fsp.mkdir(cacheDir, { recursive: true });

  if (forcePages && (FAST_SHEETS.has(ext) || LEGACY_SHEETS.has(ext))) {
    const pdf = await officeTo(filePath, ext, key, "pdf", { isPrewarm, signal });
    const pg = await renderPdfPage(pdf, key, page);
    return memSet(memKey, { state: "ready", kind: "pages", size: st.size, mtime, ...pg }, pg.path);
  }

  if (FAST_SHEETS.has(ext)) {
    const out = path.join(cacheDir, `${key}.v4.s${sheetIdx}.json`);
    let data = null;
    if (exists(out)) {
      try { data = JSON.parse(await fsp.readFile(out, "utf8")); } catch { data = null; }
    }
    if (!data) {
      try {
        const buf = await fsp.readFile(filePath);
        const wb = openXlsxWorkbook(buf);
        data = wb.parseSheet(sheetIdx);
        await atomicWrite(out, JSON.stringify(data));
        if (!isPrewarm && sheetIdx === 0 && wb.sheetCount > 1) {
          const maxPre = Math.min(wb.sheetCount, 8);
          setImmediate(async () => {
            for (let i = 1; i < maxPre; i++) {
              const sOut = path.join(cacheDir, `${key}.v4.s${i}.json`);
              if (exists(sOut)) continue;
              try { await atomicWrite(sOut, JSON.stringify(wb.parseSheet(i))); } catch { break; }
            }
          });
        }
      } catch {
        const htmlPath = await officeTo(filePath, ext, key, "html", { isPrewarm });
        const parsed = sheetsFromHtml(await fsp.readFile(htmlPath, "utf8"));
        if (parsed.length) {
          return memSet(memKey, { state: "ready", kind: "sheet", sheets: parsed.map((s, i) => ({ name: s.name, index: i })), loaded: Object.fromEntries(parsed.map((s, i) => [i, s])), sheet: 0, local: filePath, key, ext, size: st.size, mtime, lazy: false }, htmlPath);
        }
        const pdf = await officeTo(filePath, ext, key, "pdf", { isPrewarm });
        const pg = await renderPdfPage(pdf, key, 1);
        return memSet(memKey, { state: "ready", kind: "pages", size: st.size, mtime, ...pg }, pg.path);
      }
    }
    return memSet(memKey, { state: "ready", kind: "sheet", sheets: data.sheets, loaded: { [sheetIdx]: data.active }, sheet: sheetIdx, local: filePath, key, ext, size: st.size, mtime, lazy: true }, out);
  }

  if (DELIMITED.has(ext)) {
    const out = path.join(cacheDir, `${key}.delim.json`);
    let data = null;
    if (exists(out)) {
      try { data = JSON.parse(await fsp.readFile(out, "utf8")); } catch { data = null; }
    }
    if (!data) {
      data = parseDelimitedBuffer(await fsp.readFile(filePath), path.basename(filePath), ext === "tsv" ? "\t" : null);
      await atomicWrite(out, JSON.stringify(data));
    }
    return memSet(memKey, { state: "ready", kind: "sheet", sheets: data.sheets, loaded: { 0: data.active }, sheet: 0, local: filePath, key, ext, size: st.size, mtime, lazy: false }, out);
  }

  if (LEGACY_SHEETS.has(ext)) {
    const out = path.join(cacheDir, `${key}.legacy.json`);
    let parsed = null;
    if (exists(out)) {
      try { parsed = JSON.parse(await fsp.readFile(out, "utf8")); } catch { parsed = null; }
    }
    if (!parsed) {
      const htmlPath = await officeTo(filePath, ext, key, "html", { isPrewarm });
      parsed = sheetsFromHtml(await fsp.readFile(htmlPath, "utf8"));
      if (parsed.length) await atomicWrite(out, JSON.stringify(parsed));
    }
    if (!parsed?.length) {
      const pdf = await officeTo(filePath, ext, key, "pdf", { isPrewarm });
      const pg = await renderPdfPage(pdf, key, 1);
      return memSet(memKey, { state: "ready", kind: "pages", size: st.size, mtime, ...pg }, pg.path);
    }
    return memSet(memKey, { state: "ready", kind: "sheet", sheets: parsed.map((s, i) => ({ name: s.name, index: i })), loaded: Object.fromEntries(parsed.map((s, i) => [i, s])), sheet: 0, local: filePath, key, ext, size: st.size, mtime, lazy: false }, out);
  }

  if (IMAGES.has(ext)) {
    if (st.size > IMAGE_LIMIT) throw new Error("Image exceeds 32 MB");
    const res = await cacheImage(filePath, ext, key);
    if (!res || Math.max(res.width, res.height) > IMAGE_SIDE) throw new Error("Cannot read image");
    return memSet(memKey, { state: "ready", kind: "image", size: st.size, mtime, ...res }, res.path);
  }

  if (ext === "pdf" || FAST_DOCS.has(ext) || LEGACY_OFFICE.has(ext)) {
    // On machines without LibreOffice (e.g., stock Windows), fall back cleanly to pure-JS OOXML/RTF preview
    // instead of failing with "LibreOffice not installed" (macOS/Linux with LibreOffice keeps exact slide/PDF path).
    if (ext !== "pdf" && !SOFFICE && FAST_INSTANT_EXTS.has(ext)) {
      const buf = await fsp.readFile(filePath);
      const text = ext === "rtf" ? parseRtfBuffer(buf)
        : (ext === "pptx" || ext === "pptm" || ext === "ppsx") ? parsePptxBuffer(buf)
        : parseDocxBuffer(buf);
      return memSet(memKey, { state: "ready", kind: "markdown", fast: false, upgrading: false, text, key, size: st.size, mtime }, null);
    }
    const pdf = ext === "pdf" ? filePath : await officeTo(filePath, ext, key, "pdf", { isPrewarm, signal });
    const pg = await renderPdfPage(pdf, key, page);
    if (!isPrewarm && pg.pages > 1) {
      schedulePageWindowPrefetch(pdf, key, pg.page, pg.pages);
    }
    return memSet(memKey, { state: "ready", kind: "pages", size: st.size, mtime, ...pg }, pg.path);
  }

  throw new Error(`Unsupported daemon format: .${ext}`);
}

const FAST_INSTANT_EXTS = new Set(["docx", "docm", "pptx", "pptm", "ppsx", "rtf"]);
const SLIDE_VISUAL_EXTS = new Set(["pptx", "pptm", "ppsx"]);
const QL_INSTANT_EXTS = new Set(["doc", "dot", "dotx", "odt", "ppt", "odp", "hwp", "hwpx", "hml"]);

// The code page of the bytes in a font with this \fcharset, and the name of each code page.
const RTF_CHARSETS = { 0: 1252, 77: 10000, 128: 932, 129: 949, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258, 177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250 };
const CODE_PAGES = { 866: "ibm866", 874: "windows-874", 932: "shift_jis", 936: "gbk", 949: "euc-kr", 950: "big5", 10000: "macintosh", 54936: "gb18030", 65001: "utf-8" };
const RTF_TEXT = {
  par: "\n\n", line: "\n\n", sect: "\n\n", page: "\n\n", row: "\n\n", nestrow: "\n\n", tab: "\t", cell: "\t", nestcell: "\t",
  lquote: "\u2018", rquote: "\u2019", ldblquote: "\u201c", rdblquote: "\u201d", bullet: "\u2022", endash: "\u2013", emdash: "\u2014", enspace: " ", emspace: " ", qmspace: " ",
};
// Groups that are not text of the document.
const RTF_HIDDEN = /^(?:fonttbl|colortbl|stylesheet|info|pict|object|fldinst|(?:header|footer)[lrf]?|listtable|listoverridetable)$/;

// The text of an RTF file, as Markdown: a paragraph for each line.
function parseRtfBuffer(buf) {
  const raw = buf.toString("latin1"), ctrlRe = /\\([a-zA-Z]+)(-?\d+)? ?/y, fonts = new Map(), groups = [];
  let out = "", ansi = 1252, home = null, skip = 0, bytes = [], page = 0;
  let g = { font: null, uc: 1, hidden: false };
  // A character can be two bytes, so bytes are read together, up to other text or another code page.
  const flush = () => {
    if (!bytes.length) return;
    out += new TextDecoder(CODE_PAGES[page] ?? (page >= 1250 && page <= 1258 ? `windows-${page}` : "windows-1252")).decode(Uint8Array.from(bytes));
    bytes = [];
  };
  const text = (s) => { if (!g.hidden) { flush(); out += s; } };
  // `skip` counts the characters after \u that stand in for it in programs without Unicode.
  const byte = (b) => {
    if (skip > 0) { skip--; return; }
    if (g.hidden) return;
    const now = fonts.get(g.font) ?? ansi;
    if (now !== page) flush();
    page = now;
    bytes.push(b);
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i], next = raw[i + 1];
    if (ch === "{") { groups.push(g); g = { ...g }; skip = 0; }
    else if (ch === "}") { g = groups.pop() ?? g; skip = 0; }
    else if (ch === "\r" || ch === "\n") continue;
    else if (ch !== "\\") byte(raw.charCodeAt(i));
    else if (next === "'" && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) { byte(parseInt(raw.slice(i + 2, i + 4), 16)); i += 3; }
    else {
      ctrlRe.lastIndex = i;
      const m = ctrlRe.exec(raw);
      if (!m) {
        i++;
        if (next === "\\" || next === "{" || next === "}") byte(next.charCodeAt(0));
        else if (next === "~") text(" ");
        else if (next === "_") text("-");
        else if (next === "\r" || next === "\n") text("\n\n");
        else if (next === "*") g.hidden = true;
        continue;
      }
      i += m[0].length - 1;
      skip = 0;
      const word = m[1], n = Number(m[2] ?? 0);
      if (word === "u") { text(String.fromCodePoint(n < 0 ? n & 0xffff : Math.min(n, 0x10ffff))); skip = g.uc; }
      else if (word === "uc") g.uc = n;
      else if (word === "f") g.font = n;
      else if (word === "plain") g.font = home;
      else if (word === "deff") g.font = home = n;
      else if (word === "ansicpg") ansi = n;
      else if (word === "mac") ansi = 10000;
      else if (word === "fcharset") { if (RTF_CHARSETS[n]) fonts.set(g.font, RTF_CHARSETS[n]); }
      else if (word === "bin") i += Math.max(0, n);
      else if (RTF_HIDDEN.test(word)) g.hidden = true;
      else if (Object.hasOwn(RTF_TEXT, word)) text(RTF_TEXT[word]);
    }
  }
  flush();
  // It is shown as Markdown, where these would be marks (not the _ ~ and & of a link), and a line that begins with a tab would be code.
  return out.replace(/[\0-\x08\x0b-\x1f]/g, "").replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
    .replace(/[\\`*<>[\]]|^#|(?<!\w)_|_(?!\w)|(?<!\/)~|&(?=#?\w+;)/gm, "\\$&") || "(Empty RTF document)";
}

async function fastPreviewDocument(filePath, { keyOverride = null } = {}) {
  const st = await fsp.stat(filePath).catch(() => null);
  if (!st || !st.isFile()) throw new Error("File not found");
  const ext = extOf(filePath);
  const key = keyOverride || keyOf(filePath, st);
  const mtime = Math.floor((st.mtimeMs ?? 0) / 1000);

  // 1-call cached fast path: if exact Page 1 OR converted .office.pdf / PDF already exists,
  // render via Swift (~12ms) and return the final pages payload directly (zero raw Markdown flash!)
  const memHit = memGet(`${key}:s0:p1`);
  if (memHit?.state === "ready" && memHit.kind === "pages") return memHit;
  const officePdf = path.join(cacheDir, `${key}.office.pdf`);
  if (ext === "pdf" || exists(officePdf)) {
    const pdf = ext === "pdf" ? filePath : officePdf;
    const pg = await renderPdfPage(pdf, key, 1).catch(() => null);
    if (pg?.width > 0) {
      if (pg.pages > 1) schedulePageWindowPrefetch(pdf, key, pg.page, pg.pages);
      return memSet(`${key}:s0:p1`, { state: "ready", kind: "pages", size: st.size, mtime, ...pg }, pg.path);
    }
  }

  // Show the first real slide while LibreOffice prepares the navigable deck.
  const visualSlides = SLIDE_VISUAL_EXTS.has(ext) && SOFFICE;
  if ((visualSlides || QL_INSTANT_EXTS.has(ext)) && native.hasBinary()) {
    const qlOut = path.join(cacheDir, `${key}.ql.jpg`);
    const nr = await dedupe(`ql:${key}`, async () => {
      const bytes = await fsp.readFile(qlOut).catch(() => null);
      const size = bytes && sizeFromBytes(bytes, "jpg");
      if (size?.width > 0) return { ok: true, path: qlOut, ...size };
      // The first request includes worker startup. A cold converter cannot beat QuickLook yet.
      const warm = visualSlides && lok.isReady();
      return native.request({ op: "ql_preview", file: filePath, side: 1600, out: qlOut, format: "jpg", quality: 0.90, timeoutSec: warm ? 0.8 : 3 }, warm ? 950 : 4000);
    });
    if (nr?.ok && nr.width > 0) {
      return { state: "ready", kind: "image", fast: true, upgrading: true, path: nr.path, ext: "jpg", width: nr.width, height: nr.height, key, size: st.size, mtime };
    }
  }

  // Visual slide decks (PPTX/PPTM/PPSX): skip jarring raw Markdown bullet dump when LibreOffice is available
  // so users go straight to crisp full-bleed rendered slides via warm LibreOfficeKit instead of flashing text first.
  if (SLIDE_VISUAL_EXTS.has(ext) && SOFFICE) {
    return { state: "unsupported", visualSlides: true, lokReady: lok.isReady() };
  }

  // Instant OOXML / RTF text preview (2-15ms)
  if (FAST_INSTANT_EXTS.has(ext)) {
    const fastKey = `fast:${key}`;
    const hit = memGet(fastKey);
    if (hit) return hit;
    const buf = await fsp.readFile(filePath);
    const text = ext === "rtf" ? parseRtfBuffer(buf)
      : (ext === "pptx" || ext === "pptm" || ext === "ppsx") ? parsePptxBuffer(buf)
      : parseDocxBuffer(buf);
    return memSet(fastKey, { state: "ready", kind: "markdown", fast: true, upgrading: true, text, key, size: st.size, mtime });
  }

  return { state: "unsupported" };
}

// MARK: - Low-Priority Background Prewarm Queue (Strictly Preempted by Interactive /open)

let activeInteractive = 0;
let prewarmRunning = false;
const prewarmQueue = [];
const prewarmSeen = new Set();

function isAlreadyCached(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > PREWARM_MAX_BYTES) return true;
    const ext = extOf(filePath), key = keyOf(filePath, st);
    if (FAST_SHEETS.has(ext)) return exists(path.join(cacheDir, `${key}.v4.s0.json`));
    if (DELIMITED.has(ext)) return exists(path.join(cacheDir, `${key}.delim.json`));
    if (LEGACY_SHEETS.has(ext)) return exists(path.join(cacheDir, `${key}.legacy.json`));
    if (ext === "pdf" || FAST_DOCS.has(ext) || LEGACY_OFFICE.has(ext)) return Boolean(findCachedPageFile(key, 1)) && exists(path.join(cacheDir, `${key}.pages`));
    return true;
  } catch { return true; }
}

async function pumpPrewarm() {
  if (prewarmRunning) return;
  prewarmRunning = true;
  try {
    while (prewarmQueue.length > 0) {
      if (activeInteractive > 0) { await new Promise((r) => setTimeout(r, 150)); continue; }
      const item = prewarmQueue.shift();
      const pKey = typeof item === "string" ? item : `${item.on || ""}\0${item.path}`;
      prewarmSeen.delete(pKey);
      if (typeof item === "string") {
        if (isAlreadyCached(item)) continue;
        try { await openDocument(item, { sheetIdx: 0, page: 1, isPrewarm: true }); } catch {}
      } else if (item?.path) {
        try {
          if (item.on) {
            const fetched = await fetchRemoteToCache(item.on, item.path, PREWARM_MAX_BYTES);
            await openDocument(fetched.local, { sheetIdx: 0, page: 1, keyOverride: fetched.key, isPrewarm: true });
          } else if (!isAlreadyCached(item.path)) {
            await openDocument(item.path, { sheetIdx: 0, page: 1, isPrewarm: true });
          }
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  } finally { prewarmRunning = false; }
}

// MARK: - HTTP Server & Lifecycle

const token = crypto.randomBytes(24).toString("hex");
let idleTimer = null;
const touchIdle = () => {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => shutdown(0), IDLE_MS);
  idleTimer.unref?.();
};

function shutdown(code = 0) {
  preemptPrewarmLo();
  lok.close();
  native.close();
  try { fs.unlinkSync(stateFile); } catch {}
  try { server.close(); } catch {}
  process.exit(code);
}
process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const readJson = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0, done = false;
  req.on("data", (c) => {
    if (done) return;
    size += c.length;
    if (size > MAX_BODY_BYTES) {
      done = true;
      req.destroy();
      reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
      return;
    }
    chunks.push(c);
  });
  req.on("end", () => {
    if (done) return;
    done = true;
    const body = Buffer.concat(chunks).toString("utf8");
    try { resolve(body ? JSON.parse(body) : {}); }
    catch { reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 })); }
  });
  req.on("error", (e) => { if (!done) { done = true; reject(e); } });
});

const server = http.createServer(async (req, res) => {
  touchIdle();
  const send = (code, obj) => {
    if (res.writableEnded) return;
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  if (req.headers["x-docview-token"] !== token) return send(401, { error: "Unauthorized" });
  try {
    if (req.method === "GET" && req.url === "/health") {
      return send(200, {
        ok: true,
        pid: process.pid,
        soffice: Boolean(SOFFICE),
        sofficePath: SOFFICE || null,
        native: native.hasBinary(),
        nativeAlive: Boolean(native.proc && native.proc.exitCode === null),
        lok: lok.hasBinary(),
        lokReady: lok.isReady(),
        lokConverts: lok.convertCount,
        lokCircuitOpen: lok.isCircuitOpen(),
        queued: prewarmQueue.length,
      });
    }
    if (req.method === "POST" && req.url === "/shutdown") {
      send(200, { ok: true });
      setTimeout(() => shutdown(0), 10);
      return;
    }
    if (req.method === "POST" && req.url === "/invalidate") {
      const body = await readJson(req);
      const targetPath = typeof body.path === "string" ? body.path : "";
      const machine = typeof body.on === "string" ? body.on : "";
      let cleared = 0;
      if (targetPath) {
        if (machine) {
          const idxKey = `${machine}\0${targetPath}`;
          bumpRemoteEpoch(idxKey);
          const prev = remoteCacheIndex.get(idxKey);
          if (prev) {
            remoteCacheIndex.delete(idxKey);
            cleared++;
            for (const mk of [...memCache.keys()]) {
              if (mk.startsWith(`${prev.key}:`) || mk === `fast:${prev.key}`) { memCache.delete(mk); cleared++; }
            }
          }
        } else {
          for (const [mk, mv] of [...memCache.entries()]) {
            if (mv?.value?.local === targetPath || mv?.value?.pdf === targetPath) { memCache.delete(mk); cleared++; }
          }
        }
      }
      return send(200, { ok: true, cleared });
    }
    if (req.method === "POST" && req.url === "/stat") {
      const body = await readJson(req);
      if (typeof body.path !== "string" || !body.path) return send(400, { error: "Missing path" });
      try {
        const st = await fsp.stat(body.path);
        const mtimeSec = Math.floor((st.mtimeMs || 0) / 1000);
        return send(200, {
          exists: true,
          dir: st.isDirectory(),
          size: st.size,
          mtime: mtimeSec,
          mtimeKey: String(Math.round(st.mtimeMs || 0)),
          ino: String(st.ino || 0),
        });
      } catch {
        return send(200, { exists: false });
      }
    }
    if (req.method === "POST" && req.url === "/fetch") {
      const body = await readJson(req);
      if (typeof body.path !== "string" || !body.path || typeof body.on !== "string" || !body.on) {
        return send(400, { error: "Missing path or on" });
      }
      const fetched = await fetchRemoteToCache(body.on, body.path, Number(body.limit) || REMOTE_LIMIT, { fresh: Boolean(body.fresh) });
      return send(200, { local: fetched.local, key: fetched.key, size: fetched.st.size, mtime: fetched.st.mtimeKey, cached: fetched.cached, rtts: fetched.rtts });
    }
    if (req.method === "POST" && req.url === "/fast") {
      const body = await readJson(req);
      if (typeof body.path !== "string" || !body.path) return send(400, { error: "Missing path" });
      activeInteractive++;
      try {
        let targetPath = body.path;
        let keyOverride = typeof body.keyOverride === "string" && body.keyOverride ? body.keyOverride : null;
        let remoteCached = false;
        if (typeof body.on === "string" && body.on) {
          const fetched = await fetchRemoteToCache(body.on, body.path);
          targetPath = fetched.local;
          keyOverride = keyOverride || fetched.key;
          remoteCached = Boolean(fetched.cached);
        }
        const result = await fastPreviewDocument(targetPath, { keyOverride });
        return send(200, remoteCached ? { ...result, cached: true } : result);
      } finally { activeInteractive--; }
    }
    if (req.method === "POST" && req.url === "/open") {
      const body = await readJson(req);
      if (typeof body.path !== "string" || !body.path) return send(400, { error: "Missing path" });
      activeInteractive++;
      const signal = { aborted: false, onAbort: [] };
      const onClose = () => {
        if (res.writableEnded || signal.aborted) return;
        signal.aborted = true;
        for (const fn of signal.onAbort) { try { fn(); } catch {} }
        signal.onAbort.length = 0;
      };
      res.on("close", onClose);
      try {
        let targetPath = body.path;
        let keyOverride = typeof body.keyOverride === "string" && body.keyOverride ? body.keyOverride : null;
        let remoteCached = false;
        if (typeof body.on === "string" && body.on) {
          const fetched = await fetchRemoteToCache(body.on, body.path, REMOTE_LIMIT, { fresh: Boolean(body.fresh) });
          targetPath = fetched.local;
          keyOverride = keyOverride || fetched.key;
          remoteCached = Boolean(fetched.cached);
        }
        const result = await openDocument(targetPath, {
          sheetIdx: Number(body.sheetIdx) || 0,
          page: Number(body.page) || 1,
          keyOverride,
          forcePages: Boolean(body.forcePages),
          signal,
        });
        return send(200, remoteCached ? { ...result, cached: true } : result);
      } finally {
        res.removeListener("close", onClose);
        activeInteractive--;
      }
    }
    // Is the file still the one `prevKey` names? If not: what to show now, an error too, under the key of what is there.
    if (req.method === "POST" && req.url === "/revalidate") {
      const body = await readJson(req);
      if (typeof body.path !== "string" || !body.path) return send(400, { error: "Missing path" });
      let local = body.path, key;
      try {
        if (typeof body.on === "string" && body.on) ({ local, key } = await fetchRemoteToCache(body.on, body.path, REMOTE_LIMIT, { fresh: true }));
        else key = keyOf(body.path, await fileStat(body.path));
      } catch (e) {
        if (e?.code !== "ENOENT") throw e;
        key = "gone";
      }
      if (body.prevKey === key) return send(200, { changed: false, key });
      const result = key === "gone" ? { state: "error", message: "文件已被删除或移走，放回原处后会自动显示" }
        : await openDocument(local, {
          sheetIdx: Number(body.sheetIdx) || 0,
          page: Number(body.page) || 1,
          keyOverride: key,
          forcePages: Boolean(body.forcePages),
        }).catch((e) => ({ state: "error", message: String(e?.message ?? e) }));
      return send(200, { changed: true, key, result: { ...result, key } });
    }
    if (req.method === "POST" && req.url === "/page") {
      const body = await readJson(req);
      if (typeof body.pdf !== "string" || !body.pdf || typeof body.key !== "string" || !body.key) {
        return send(400, { error: "Missing pdf or key" });
      }
      const pg = await renderPdfPage(body.pdf, body.key, Number(body.page) || 1);
      if (pg.pages > 1) schedulePageWindowPrefetch(body.pdf, body.key, pg.page, pg.pages);
      return send(200, pg);
    }
    if (req.method === "POST" && req.url === "/prefetch") {
      const body = await readJson(req);
      if (typeof body.pdf !== "string" || !body.pdf || typeof body.key !== "string" || !body.key || !Array.isArray(body.pages)) {
        return send(400, { error: "Missing pdf, key, or pages" });
      }
      const rendered = await prefetchPdfPages(body.pdf, body.key, body.pages, Number(body.total) || 0);
      return send(200, { ok: true, rendered });
    }
    if (req.method === "POST" && req.url === "/thumbs") {
      const body = await readJson(req);
      if (typeof body.pdf !== "string" || !body.pdf || typeof body.key !== "string" || !body.key) {
        return send(400, { error: "Missing pdf or key" });
      }
      const list = await renderPdfThumbs(body.pdf, body.key, Number(body.max) || THUMB_MAX);
      return send(200, { thumbs: list });
    }
    if (req.method === "POST" && req.url === "/prewarm") {
      const body = await readJson(req);
      const list = Array.isArray(body.paths) ? body.paths.slice(0, 24) : [];
      let queued = 0;
      for (const entry of list) {
        if (typeof entry === "string") {
          if (!entry || prewarmSeen.has(entry) || isAlreadyCached(entry)) continue;
          prewarmSeen.add(entry);
          prewarmQueue.push(entry);
          queued++;
        } else if (entry && typeof entry.path === "string" && entry.path) {
          const on = typeof entry.on === "string" && entry.on ? entry.on : "";
          const k = `${on}\0${entry.path}`;
          if (prewarmSeen.has(k) || (!on && isAlreadyCached(entry.path))) continue;
          prewarmSeen.add(k);
          prewarmQueue.push({ path: entry.path, on });
          queued++;
        }
      }
      if (queued > 0) pumpPrewarm();
      return send(200, { ok: true, queued });
    }
    send(404, { error: "Not found" });
  } catch (e) {
    const code = Number.isInteger(e?.statusCode) ? e.statusCode : 500;
    send(code, { error: String(e?.message ?? e) });
  }
});

async function probeLoopbackHealth(st, hdrName, timeoutMs = 900) {
  const host = String(st.host || "127.0.0.1").replace(/^\[|\]$/g, "");
  if (process.platform !== "win32") {
    const r = await fetch(`http://${st.host || "127.0.0.1"}:${st.port}/health`, { headers: { [hdrName]: st.token }, signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const localPort = 18000 + Math.floor(Math.random() * 9000);
    try {
      const ok = await new Promise((resolve, reject) => {
        const req = http.request({ host, port: st.port, path: "/health", method: "GET", localPort, headers: { [hdrName]: st.token }, timeout: timeoutMs }, (res) => {
          res.resume();
          resolve(res.statusCode >= 200 && res.statusCode < 300);
        });
        req.on("error", reject);
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.end();
      });
      if (ok) return true;
    } catch (e) {
      if (e?.code === "EADDRINUSE" && attempt < 3) continue;
      return false;
    }
  }
  return false;
}

function acquireBootLock(sf) {
  const lockFile = `${sf}.boot.lock`;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(lockFile); } catch {} };
    } catch (e) {
      if (e?.code !== "EEXIST") return null;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > 8000) fs.unlinkSync(lockFile);
        else return null;
      } catch { return null; }
    }
  }
  return null;
}

async function hasLiveSiblingDaemon() {
  let stalePid = 0;
  try {
    const st = JSON.parse(await fsp.readFile(stateFile, "utf8"));
    if (st?.v !== 1 || !st.pid || !st.port || !st.token || st.pid === process.pid) return false;
    process.kill(st.pid, 0);
    stalePid = Number(st.pid) || 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await probeLoopbackHealth(st, "x-docview-token", 900).catch(() => false)) return true;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 150));
    }
  } catch { return false; }
  if (stalePid && stalePid !== process.pid) {
    try { process.kill(stalePid, "SIGTERM"); } catch {}
  }
  return false;
}

const releaseBootLock = acquireBootLock(stateFile);
if (!releaseBootLock) process.exit(0);
if (await hasLiveSiblingDaemon()) { releaseBootLock(); process.exit(0); }

const tryBind = (srv, p, h) => new Promise((resolve) => {
  const onErr = () => { srv.removeListener("listening", onOk); resolve(false); };
  const onOk = () => { srv.removeListener("error", onErr); resolve(true); };
  srv.once("error", onErr);
  srv.once("listening", onOk);
  srv.listen(p, h);
});

let bindHost = "127.0.0.1";
let compatSrv = null;
const onListening = async () => {
  const { port } = server.address();
  await fsp.mkdir(path.dirname(stateFile), { recursive: true });
  await fsp.mkdir(cacheDir, { recursive: true });
  const tmp = `${stateFile}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  await fsp.writeFile(tmp, JSON.stringify({ v: 1, pid: process.pid, port, host: bindHost, token }), { mode: 0o600 });
  await fsp.rename(tmp, stateFile);
  releaseBootLock();
  touchIdle();
  // Proactively warm persistent native Swift worker (27ms) + LibreOfficeKit converter in background
  if (native.hasBinary()) native.spawnWorker();
  else native.ensureCompiledBackground();
  if (lok.hasBinary()) lok.spawnWorker().catch(() => {});
  else lok.ensureCompiledBackground();
};
if (process.platform === "win32") {
  let bound = false;
  for (let i = 0; i < 24 && !bound; i++) {
    const cand = 28000 + Math.floor(Math.random() * 19000);
    if (await tryBind(server, cand, "::1")) { bound = true; bindHost = "[::1]"; }
  }
  if (!bound) {
    for (let i = 0; i < 24 && !bound; i++) {
      const cand = 28000 + Math.floor(Math.random() * 19000);
      if (await tryBind(server, cand, "127.0.0.1")) { bound = true; bindHost = "127.0.0.1"; }
    }
  }
  if (bound && bindHost === "[::1]") {
    const reqFn = server.listeners("request")[0];
    if (reqFn) {
      const s4 = http.createServer(reqFn);
      if (await tryBind(s4, server.address().port, "127.0.0.1")) compatSrv = s4;
    }
  }
  if (bound) await onListening();
  else server.listen(0, "127.0.0.1", onListening);
} else {
  server.listen(0, "127.0.0.1", onListening);
}
process.on("exit", () => { try { compatSrv?.close(); } catch {} });
