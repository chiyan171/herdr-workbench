// Warm persistent DocView daemon: in-memory ooxml.mjs + warm soffice IPC + Poppler + background /prewarm queue.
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
import { openXlsxWorkbook, parseDelimitedBuffer, parseDocxBuffer, parsePptxBuffer } from "./ooxml.mjs";
import {
  CONVERT_IMAGES, DELIMITED, FAST_DOCS, FAST_SHEETS, IMAGES, LEGACY_OFFICE, LEGACY_SHEETS,
  MAC_FONTS_TAG, macFonts, needsRegistryWrite, sheetsFromHtml, sizeFromBytes,
} from "./core.js";

const execFileAsync = promisify(execFile);
const [, , stateFile, dataRoot] = process.argv;
if (!stateFile || !dataRoot) process.exit(2);

const cacheDir = path.join(dataRoot, "cache");
const loDir = path.join(dataRoot, "libreoffice");
const loProfile = path.join(loDir, "profile");
const loFonts = path.join(loDir, "fonts.conf");
const PAGE_SIDE = 2160, IMAGE_LIMIT = 32 * 1024 * 1024, IMAGE_SIDE = 16384, PREWARM_MAX_BYTES = 15 * 1024 * 1024;
const IDLE_MS = 20 * 60 * 1000;
const CJK_LOCALE = `<?xml version="1.0" encoding="UTF-8"?>\n<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n<item oor:path="/org.openoffice.Office.Linguistic/General"><prop oor:name="DefaultLocale_CJK" oor:op="fuse"><value>zh-CN</value></prop></item>\n</oor:items>\n`;

const pickBin = (list) => list.find((p) => p && fs.existsSync(p)) ?? null;
const SOFFICE = pickBin(["/Applications/LibreOffice.app/Contents/MacOS/soffice", "/opt/homebrew/bin/soffice", "/usr/local/bin/soffice"]);
const PDFTOPPM = pickBin(["/opt/homebrew/bin/pdftoppm", "/usr/local/bin/pdftoppm"]);
const PDFINFO = pickBin(["/opt/homebrew/bin/pdfinfo", "/usr/local/bin/pdfinfo"]);
const SIPS = pickBin(["/usr/bin/sips"]);
const MAGICK = pickBin(["/opt/homebrew/bin/magick", "/usr/local/bin/magick"]);
const HC = pickBin([path.join(os.homedir(), ".local/bin/hc"), "/opt/homebrew/bin/hc", "/usr/local/bin/hc"]) || "hc";
const REMOTE_LIMIT = 300 * 1000 * 1000;
const COMPRESSIBLE_REMOTE_EXTS = new Set(["pdf", "csv", "tsv", "md", "markdown", "txt", "rtf", "svg", "html", "htm", "xml", "json", "bmp", "tiff", "tif", "log", "yaml", "yml"]);
const REMOTE_STAT_SH = '[ -e "$1" ] || exit 2; [ -d "$1" ] && { echo "d 0 0 0"; exit 0; }; if [ "$(uname)" = Darwin ]; then s=$(stat -L -f "%z %.9Fm %i" "$1" 2>/dev/null) || exit 1; else s=$(stat -L -c "%s %Y.%N %i" "$1" 2>/dev/null || stat -L -c "%s %Y %i" "$1") || exit 1; fi; echo "f $s"';
const REMOTE_STREAM_SH = 'if [ "$2" = "1" ] && command -v gzip >/dev/null 2>&1; then printf "G"; exec gzip -1 -c -- "$1"; else printf "R"; exec cat -- "$1"; fi';

const extOf = (p) => { const b = path.basename(p), i = b.lastIndexOf("."); return i > 0 ? b.slice(i + 1).toLowerCase() : ""; };
const keyOf = (p, st, on = "") => crypto.createHash("sha256").update(`${on || ""}\0${p}\0${st.size}\0${st.mtimeKey ?? Math.round(st.mtimeMs ?? 0)}\0${st.ino ?? 0}`).digest("hex").slice(0, 32);
const exists = (p) => fs.existsSync(p);

async function statRemote(machine, remotePath) {
  const r = await execFileAsync(HC, ["exec", "--on", machine, "--timeout", "10", "--", "sh", "-c", REMOTE_STAT_SH, "docview-stat", remotePath], { timeout: 15000, maxBuffer: 64 * 1024 }).catch((e) => {
    throw new Error(String(e?.stderr || e?.message || "Remote stat failed").trim().split("\n")[0]);
  });
  const [kind, sizeStr, mtimeKey = "0", ino = "0"] = String(r.stdout || "").trim().split(/\s+/);
  if (kind !== "f") throw new Error("File not found");
  const size = Number(sizeStr);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid remote file size");
  return { size, mtimeKey, ino };
}

async function fetchRemoteToCache(machine, remotePath, limit = REMOTE_LIMIT) {
  const st = await statRemote(machine, remotePath);
  if (limit && st.size > limit) throw new Error("Too large to preview");
  const ext = extOf(remotePath);
  const key = keyOf(remotePath, st, machine);
  const out = path.join(cacheDir, `${key}${ext ? "." + ext : ""}`);
  if (exists(out)) {
    try {
      if (fs.statSync(out).size === st.size) return { local: out, key, st, cached: true };
    } catch {}
  }
  return dedupe(`remote:${out}`, async () => {
    if (exists(out)) {
      try { if (fs.statSync(out).size === st.size) return { local: out, key, st, cached: true }; } catch {}
    }
    await fsp.mkdir(cacheDir, { recursive: true });
    const tmp = `${out}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
    const wantGzip = COMPRESSIBLE_REMOTE_EXTS.has(ext) && st.size > 1024 ? "1" : "0";
    const proc = spawn(HC, ["exec", "--on", machine, "--timeout", "120", "--", "sh", "-c", REMOTE_STREAM_SH, "docview-get", remotePath, wantGzip], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (d) => { if (stderr.length < 4096) stderr += d.toString("utf8"); });
    const exitPromise = new Promise((resolve, reject) => {
      proc.on("error", reject);
      proc.on("close", (code) => resolve(code ?? 1));
    });
    try {
      const modeByte = await new Promise((resolve, reject) => {
        const onData = (chunk) => {
          if (!chunk || chunk.length === 0) return;
          proc.stdout.pause();
          proc.stdout.removeListener("data", onData);
          proc.stdout.removeListener("end", onEnd);
          proc.stdout.removeListener("error", onErr);
          const mode = chunk[0];
          const rest = chunk.subarray(1);
          resolve({ mode, rest });
        };
        const onEnd = () => reject(new Error(stderr.trim().split("\n")[0] || "Empty remote stream"));
        const onErr = (e) => reject(e);
        proc.stdout.on("data", onData);
        proc.stdout.once("end", onEnd);
        proc.stdout.once("error", onErr);
      });
      const passthrough = new PassThrough();
      if (modeByte.rest.length > 0) passthrough.write(modeByte.rest);
      proc.stdout.pipe(passthrough);
      proc.stdout.resume();
      const ws = fs.createWriteStream(tmp);
      if (modeByte.mode === 0x47) { // 'G' gzip stream
        await pipeline(passthrough, zlib.createGunzip(), ws);
      } else if (modeByte.mode === 0x52) { // 'R' raw stream
        await pipeline(passthrough, ws);
      } else {
        ws.destroy();
        throw new Error(`Invalid remote stream header (0x${modeByte.mode.toString(16)})`);
      }
      const code = await exitPromise;
      if (code !== 0) throw new Error(stderr.trim().split("\n")[0] || `Remote fetch failed (${code})`);
      const gotSize = fs.statSync(tmp).size;
      if (gotSize !== st.size) throw new Error(`Remote file changed while fetching (${gotSize} != ${st.size})`);
      await fsp.rename(tmp, out);
      return { local: out, key, st, cached: false };
    } catch (e) {
      try { proc.kill("SIGKILL"); } catch {}
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  });
}
const atomicWrite = async (dst, data) => {
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, dst);
};

// Serial LibreOffice queue + warm persistent soffice IPC instance
let loTail = Promise.resolve();
let warmLoProc = null;
let warmLoReadyAt = 0;
let loSetupDone = false;
const pipeName = `herdr-docview-${crypto.createHash("sha256").update(loProfile).digest("hex").slice(0, 10)}`;

async function ensureLoSetup() {
  if (loSetupDone || !SOFFICE) return;
  loSetupDone = true;
  const userDir = path.join(loProfile, "user");
  await fsp.mkdir(userDir, { recursive: true });
  const reg = path.join(userDir, "registrymodifications.xcu");
  if (needsRegistryWrite(await fsp.readFile(reg, "utf8").catch(() => ""))) await fsp.writeFile(reg, CJK_LOCALE);
  if (!(await fsp.readFile(loFonts, "utf8").catch(() => "")).includes(MAC_FONTS_TAG)) {
    let assets = [];
    try {
      const base = "/System/Library/AssetsV2";
      assets = fs.readdirSync(base).filter((d) => d.startsWith("com_apple_MobileAsset_Font")).map((d) => path.join(base, d));
    } catch {}
    await fsp.writeFile(loFonts, macFonts(loDir, SOFFICE, assets));
  }
}

function ensureWarmSoffice() {
  if (!SOFFICE || (warmLoProc && !warmLoProc.killed && warmLoProc.exitCode === null)) return;
  try {
    warmLoProc = spawn(SOFFICE, [
      `-env:UserInstallation=file://${loProfile}`,
      "--headless", "--norestore", "--nologo", "--nodefault", "--nofirststartwizard",
      `--accept=pipe,name=${pipeName};urp;`,
    ], {
      stdio: "ignore",
      env: { ...process.env, LANG: "en_US.UTF-8", LC_CTYPE: "en_US.UTF-8", FONTCONFIG_FILE: loFonts },
    });
    warmLoReadyAt = Date.now() + 1800;
    warmLoProc.on("exit", () => { warmLoProc = null; warmLoReadyAt = 0; });
    warmLoProc.unref();
  } catch { warmLoProc = null; warmLoReadyAt = 0; }
}

const inFlight = new Map();
function dedupe(k, fn) {
  if (!inFlight.has(k)) {
    const p = Promise.resolve().then(fn).finally(() => { if (inFlight.get(k) === p) inFlight.delete(k); });
    inFlight.set(k, p);
  }
  return inFlight.get(k);
}

function runLoQueued(fn) {
  const next = loTail.then(fn, fn);
  loTail = next.catch(() => {});
  return next;
}

async function officeTo(input, ext, key, target) {
  const out = path.join(cacheDir, `${key}.office.${target}`);
  if (exists(out)) return out;
  return dedupe(`lo:${out}`, () => runLoQueued(async () => {
    if (exists(out)) return out;
    if (!SOFFICE) throw new Error("LibreOffice not installed");
    await ensureLoSetup();
    await fsp.mkdir(cacheDir, { recursive: true });
    const work = path.join(cacheDir, `${key}.work.${process.pid}`);
    await fsp.rm(work, { recursive: true, force: true });
    await fsp.mkdir(work, { recursive: true });
    try {
      const staged = path.join(work, `doc.${ext}`);
      await fsp.copyFile(input, staged);
      const isSheet = FAST_SHEETS.has(ext) || LEGACY_SHEETS.has(ext);
      const filter = target === "html" ? "html" : isSheet ? 'pdf:calc_pdf_Export:{"SinglePageSheets":{"type":"boolean","value":"true"}}' : "pdf";
      const env = { ...process.env, LANG: "en_US.UTF-8", LC_CTYPE: "en_US.UTF-8", FONTCONFIG_FILE: loFonts };
      const built = path.join(work, `doc.${target}`);
      // Wait if warm soffice is still booting, then convert via warm IPC profile; fall back to isolated profile if locked
      if (warmLoProc && Date.now() < warmLoReadyAt) {
        await new Promise((r) => setTimeout(r, Math.min(1800, warmLoReadyAt - Date.now())));
      }
      await execFileAsync(SOFFICE, [
        `-env:UserInstallation=file://${loProfile}`,
        "--headless", "--norestore", "--nologo", "--convert-to", filter, "--outdir", work, staged,
      ], { timeout: 180000, env }).catch(() => {});
      if (!exists(built)) {
        const fbProf = path.join(work, "prof");
        await execFileAsync(SOFFICE, [
          `-env:UserInstallation=file://${fbProf}`,
          "--headless", "--norestore", "--nologo", "--convert-to", filter, "--outdir", work, staged,
        ], { timeout: 180000, env });
      }
      if (!exists(built)) throw new Error("LibreOffice conversion produced no output");
      await fsp.rename(built, out);
      // Warm up persistent soffice AFTER profile is initialized so subsequent conversions reuse warm IPC!
      ensureWarmSoffice();
      return out;
    } finally {
      await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
    }
  }));
}

async function renderPdfPage(pdf, key, page = 1) {
  const pagesFile = path.join(cacheDir, `${key}.pages`);
  let total = Number((await fsp.readFile(pagesFile, "utf8").catch(() => "")).trim()) || 0;
  let target = total > 0 ? Math.max(1, Math.min(page, total)) : Math.max(1, page);
  const pngPath = path.join(cacheDir, `${key}.p${target}.png`);
  if (total > 0 && exists(pngPath)) {
    const sz = sizeFromBytes(await fsp.readFile(pngPath), "png");
    if (sz?.width > 0) return { pdf, key, path: pngPath, page: target, pages: total, width: sz.width, height: sz.height };
  }
  return dedupe(`pdf:${key}:${target}`, async () => {
    await fsp.mkdir(cacheDir, { recursive: true });
    if (!(total > 0)) {
      if (!PDFINFO || !PDFTOPPM) throw new Error("Poppler (pdfinfo/pdftoppm) not installed");
      const info = await execFileAsync(PDFINFO, [pdf], { timeout: 30000 });
      const m = /^Pages:\s+(\d+)/m.exec(info.stdout);
      total = Number(m?.[1] || 0);
      if (!(total > 0)) throw new Error("Invalid PDF page count");
      await atomicWrite(pagesFile, String(total));
    }
    target = Math.max(1, Math.min(page, total));
    const finalPng = path.join(cacheDir, `${key}.p${target}.png`);
    if (!exists(finalPng)) {
      const prefix = finalPng.slice(0, -4);
      await execFileAsync(PDFTOPPM, ["-png", "-cropbox", "-aa", "yes", "-aaVector", "yes", "-f", String(target), "-l", String(target), "-scale-to", String(PAGE_SIDE), "-singlefile", pdf, prefix], { timeout: 60000 });
    }
    const sz = sizeFromBytes(await fsp.readFile(finalPng), "png");
    if (!sz?.width) throw new Error("Failed to read rendered page PNG");
    return { pdf, key, path: finalPng, page: target, pages: total, width: sz.width, height: sz.height };
  });
}

async function cacheImage(local, ext, key) {
  return dedupe(`img:${key}:${ext}`, async () => {
    const toPng = async () => {
      const out = path.join(cacheDir, `${key}.img.png`);
      if (!exists(out)) {
        await fsp.mkdir(cacheDir, { recursive: true });
        const tmp = `${out}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
        let ok = false;
        if (SIPS) { try { await execFileAsync(SIPS, ["-s", "format", "png", local, "--out", tmp], { timeout: 20000 }); ok = exists(tmp) && fs.statSync(tmp).size > 0; } catch {} }
        if (!ok && MAGICK) { await execFileAsync(MAGICK, [`${local}[0]`, tmp], { timeout: 20000 }); ok = exists(tmp) && fs.statSync(tmp).size > 0; }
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

async function openDocument(filePath, { sheetIdx = 0, page = 1, keyOverride = null, isPrewarm = false } = {}) {
  const st = await fsp.stat(filePath).catch(() => null);
  if (!st || !st.isFile()) throw new Error("File not found");
  const ext = extOf(filePath);
  const key = keyOverride || keyOf(filePath, st);
  const memKey = `${key}:s${sheetIdx}:p${page}`;
  const cached = memGet(memKey);
  if (cached) return cached;
  await fsp.mkdir(cacheDir, { recursive: true });

  if (FAST_SHEETS.has(ext)) {
    const out = path.join(cacheDir, `${key}.v2.s${sheetIdx}.json`);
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
        // Background pre-parse sheets 1..min(N, 8) reusing parsed ZIP/sharedStrings/styles!
        if (!isPrewarm && sheetIdx === 0 && wb.sheetCount > 1) {
          const maxPre = Math.min(wb.sheetCount, 8);
          setImmediate(async () => {
            for (let i = 1; i < maxPre; i++) {
              const sOut = path.join(cacheDir, `${key}.v2.s${i}.json`);
              if (exists(sOut)) continue;
              try { await atomicWrite(sOut, JSON.stringify(wb.parseSheet(i))); } catch { break; }
            }
          });
        }
      } catch {
        const htmlPath = await officeTo(filePath, ext, key, "html");
        const parsed = sheetsFromHtml(await fsp.readFile(htmlPath, "utf8"));
        if (parsed.length) {
          return memSet(memKey, { state: "ready", kind: "sheet", sheets: parsed.map((s, i) => ({ name: s.name, index: i })), loaded: Object.fromEntries(parsed.map((s, i) => [i, s])), sheet: 0, local: filePath, key, ext, size: st.size, lazy: false }, htmlPath);
        }
        const pdf = await officeTo(filePath, ext, key, "pdf");
        const pg = await renderPdfPage(pdf, key, 1);
        return memSet(memKey, { state: "ready", kind: "pages", size: st.size, ...pg }, pg.path);
      }
    }
    return memSet(memKey, { state: "ready", kind: "sheet", sheets: data.sheets, loaded: { [sheetIdx]: data.active }, sheet: sheetIdx, local: filePath, key, ext, size: st.size, lazy: true }, out);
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
    return memSet(memKey, { state: "ready", kind: "sheet", sheets: data.sheets, loaded: { 0: data.active }, sheet: 0, local: filePath, key, ext, size: st.size, lazy: false }, out);
  }

  if (LEGACY_SHEETS.has(ext)) {
    const out = path.join(cacheDir, `${key}.legacy.json`);
    let parsed = null;
    if (exists(out)) {
      try { parsed = JSON.parse(await fsp.readFile(out, "utf8")); } catch { parsed = null; }
    }
    if (!parsed) {
      const htmlPath = await officeTo(filePath, ext, key, "html");
      parsed = sheetsFromHtml(await fsp.readFile(htmlPath, "utf8"));
      if (parsed.length) await atomicWrite(out, JSON.stringify(parsed));
    }
    if (!parsed?.length) {
      const pdf = await officeTo(filePath, ext, key, "pdf");
      const pg = await renderPdfPage(pdf, key, 1);
      return memSet(memKey, { state: "ready", kind: "pages", size: st.size, ...pg }, pg.path);
    }
    return memSet(memKey, { state: "ready", kind: "sheet", sheets: parsed.map((s, i) => ({ name: s.name, index: i })), loaded: Object.fromEntries(parsed.map((s, i) => [i, s])), sheet: 0, local: filePath, key, ext, size: st.size, lazy: false }, out);
  }

  if (IMAGES.has(ext)) {
    if (st.size > IMAGE_LIMIT) throw new Error("Image exceeds 32 MB");
    const res = await cacheImage(filePath, ext, key);
    if (!res || Math.max(res.width, res.height) > IMAGE_SIDE) throw new Error("Cannot read image");
    return memSet(memKey, { state: "ready", kind: "image", size: st.size, ...res }, res.path);
  }

  if (ext === "pdf" || FAST_DOCS.has(ext) || LEGACY_OFFICE.has(ext)) {
    const pdf = ext === "pdf" ? filePath : await officeTo(filePath, ext, key, "pdf");
    const pg = await renderPdfPage(pdf, key, page);
    if (!isPrewarm && pg.pages > 1 && pg.page === 1) {
      setImmediate(() => { renderPdfPage(pdf, key, 2).catch(() => {}); });
    }
    return memSet(memKey, { state: "ready", kind: "pages", size: st.size, ...pg }, pg.path);
  }

  throw new Error(`Unsupported daemon format: .${ext}`);
}

const FAST_INSTANT_EXTS = new Set(["docx", "docm", "pptx", "pptm", "ppsx", "rtf"]);

function parseRtfBuffer(buf) {
  const raw = buf.toString("latin1");
  const ctrlRe = /\\([a-zA-Z]+)(-?\d+)?[ ]?/y;
  let out = "", depth = 0, skipDepth = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "{") {
      depth++;
      const ahead = raw.slice(i + 1, i + 24);
      if (skipDepth < 0 && /^\\(?:\*|fonttbl|colortbl|stylesheet|info|pict|object|header|footer|listtable|listoverridetable)\b/.test(ahead)) {
        skipDepth = depth;
      }
      continue;
    }
    if (ch === "}") {
      if (depth === skipDepth) skipDepth = -1;
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (skipDepth >= 0) continue;
    if (ch === "\\") {
      const next = raw[i + 1];
      if (!next) break;
      if (next === "\\" || next === "{" || next === "}") { out += next; i++; continue; }
      if (next === "~") { out += " "; i++; continue; }
      if (next === "'" && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) {
        const b = parseInt(raw.slice(i + 2, i + 4), 16);
        out += b >= 32 && b < 127 ? String.fromCharCode(b) : "";
        i += 3;
        continue;
      }
      ctrlRe.lastIndex = i;
      const m = ctrlRe.exec(raw);
      if (m) {
        const word = m[1], param = m[2] != null ? Number(m[2]) : null;
        if (word === "par" || word === "line") out += "\n\n";
        else if (word === "tab") out += "\t";
        else if (word === "u" && param != null) {
          const cp = param < 0 ? param + 65536 : param;
          if (cp > 0 && cp <= 0x10ffff) out += String.fromCodePoint(cp);
          i += m[0].length - 1;
          if (raw[i + 1] === "?") i++;
          continue;
        }
        i += m[0].length - 1;
        continue;
      }
      i++;
      continue;
    }
    if (ch !== "\r" && ch !== "\n") out += ch;
  }
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim() || "(Empty RTF document)";
}

async function fastPreviewDocument(filePath, { keyOverride = null } = {}) {
  const st = await fsp.stat(filePath).catch(() => null);
  if (!st || !st.isFile()) throw new Error("File not found");
  const ext = extOf(filePath);
  if (!FAST_INSTANT_EXTS.has(ext)) return { state: "unsupported" };
  const key = keyOverride || keyOf(filePath, st);
  // If exact page 1 is already cached, skip fast text preview so /open returns exact pages immediately.
  if (exists(path.join(cacheDir, `${key}.p1.png`)) && exists(path.join(cacheDir, `${key}.pages`))) {
    return { state: "cached" };
  }
  const fastKey = `fast:${key}`;
  const hit = memGet(fastKey);
  if (hit) return hit;
  const buf = await fsp.readFile(filePath);
  const text = ext === "rtf" ? parseRtfBuffer(buf)
    : (ext === "pptx" || ext === "pptm" || ext === "ppsx") ? parsePptxBuffer(buf)
    : parseDocxBuffer(buf);
  return memSet(fastKey, { state: "ready", kind: "markdown", fast: true, upgrading: true, text, key, size: st.size });
}

// Low-priority background prewarm queue (preempted by interactive /open)
let activeInteractive = 0;
let prewarmRunning = false;
const prewarmQueue = [];
const prewarmSeen = new Set();

function isAlreadyCached(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > PREWARM_MAX_BYTES) return true;
    const ext = extOf(filePath), key = keyOf(filePath, st);
    if (FAST_SHEETS.has(ext)) return exists(path.join(cacheDir, `${key}.v2.s0.json`));
    if (DELIMITED.has(ext)) return exists(path.join(cacheDir, `${key}.delim.json`));
    if (LEGACY_SHEETS.has(ext)) return exists(path.join(cacheDir, `${key}.legacy.json`));
    if (ext === "pdf" || FAST_DOCS.has(ext) || LEGACY_OFFICE.has(ext)) return exists(path.join(cacheDir, `${key}.p1.png`)) && exists(path.join(cacheDir, `${key}.pages`));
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

const token = crypto.randomBytes(24).toString("hex");
let idleTimer = null;
let warmBootTimer = null;
const touchIdle = () => {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => shutdown(0), IDLE_MS);
  idleTimer.unref?.();
};

function shutdown(code = 0) {
  if (warmBootTimer) { clearTimeout(warmBootTimer); warmBootTimer = null; }
  try { if (warmLoProc && !warmLoProc.killed) warmLoProc.kill("SIGTERM"); } catch {}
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
      return send(200, { ok: true, pid: process.pid, warmLo: Boolean(warmLoProc), queued: prewarmQueue.length });
    }
    if (req.method === "POST" && req.url === "/shutdown") {
      send(200, { ok: true });
      setTimeout(() => shutdown(0), 10);
      return;
    }
    if (req.method === "POST" && req.url === "/fetch") {
      const body = await readJson(req);
      if (typeof body.path !== "string" || !body.path || typeof body.on !== "string" || !body.on) {
        return send(400, { error: "Missing path or on" });
      }
      const fetched = await fetchRemoteToCache(body.on, body.path, Number(body.limit) || REMOTE_LIMIT);
      return send(200, { local: fetched.local, key: fetched.key, size: fetched.st.size, mtime: fetched.st.mtimeKey, cached: fetched.cached });
    }
    if (req.method === "POST" && req.url === "/fast") {
      const body = await readJson(req);
      if (typeof body.path !== "string" || !body.path) return send(400, { error: "Missing path" });
      let targetPath = body.path;
      let keyOverride = typeof body.keyOverride === "string" && body.keyOverride ? body.keyOverride : null;
      if (typeof body.on === "string" && body.on) {
        const fetched = await fetchRemoteToCache(body.on, body.path);
        targetPath = fetched.local;
        keyOverride = keyOverride || fetched.key;
      }
      const result = await fastPreviewDocument(targetPath, { keyOverride });
      return send(200, result);
    }
    if (req.method === "POST" && req.url === "/open") {
      const body = await readJson(req);
      if (typeof body.path !== "string" || !body.path) return send(400, { error: "Missing path" });
      activeInteractive++;
      try {
        let targetPath = body.path;
        let keyOverride = typeof body.keyOverride === "string" && body.keyOverride ? body.keyOverride : null;
        if (typeof body.on === "string" && body.on) {
          const fetched = await fetchRemoteToCache(body.on, body.path);
          targetPath = fetched.local;
          keyOverride = keyOverride || fetched.key;
        }
        const result = await openDocument(targetPath, {
          sheetIdx: Number(body.sheetIdx) || 0,
          page: Number(body.page) || 1,
          keyOverride,
        });
        return send(200, result);
      } finally { activeInteractive--; }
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

async function hasLiveSiblingDaemon() {
  try {
    const st = JSON.parse(await fsp.readFile(stateFile, "utf8"));
    if (st?.v !== 1 || !st.pid || !st.port || !st.token || st.pid === process.pid) return false;
    process.kill(st.pid, 0);
    const r = await fetch(`http://127.0.0.1:${st.port}/health`, { headers: { "x-docview-token": st.token }, signal: AbortSignal.timeout(800) });
    return r.ok;
  } catch { return false; }
}

if (await hasLiveSiblingDaemon()) process.exit(0);

server.listen(0, "127.0.0.1", async () => {
  const { port } = server.address();
  await fsp.mkdir(path.dirname(stateFile), { recursive: true });
  await fsp.mkdir(cacheDir, { recursive: true });
  const tmp = `${stateFile}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  await fsp.writeFile(tmp, JSON.stringify({ v: 1, pid: process.pid, port, token }), { mode: 0o600 });
  await fsp.rename(tmp, stateFile);
  touchIdle();
  if (SOFFICE && !process.env.DOCVIEW_NO_EAGER_LO) {
    warmBootTimer = setTimeout(() => {
      warmBootTimer = null;
      ensureLoSetup().then(() => ensureWarmSoffice()).catch(() => {});
    }, 2500);
    warmBootTimer.unref?.();
  }
});
