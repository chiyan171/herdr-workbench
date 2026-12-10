// Unified macOS/Unix docview backend: fast Node OOXML, zh-CN LibreOffice, ARM64 Poppler batch, remote hc.
import { createHash } from "crypto";
import * as fsp from "fs/promises";
import { mkdir, readFile, readdir, writeFile } from "fs/promises";
import { appHome, exec, home, readTextFile } from "herdr";
import {
  CONVERT_IMAGES, DELIMITED, FAST_DOCS, FAST_SHEETS, IMAGES, LEGACY_OFFICE, LEGACY_SHEETS, MAC_FONTS_TAG, MARKDOWN, NATIVE_IMAGES,
  address, columnName, createDedupe, createPool, extractErrorLine, macFonts, needsRegistryWrite, parseDelimited, sheetsFromHtml, shouldRetryDaemonError, sizeFromBytes,
} from "./core.js";
export { address, columnName, CONVERT_IMAGES, DELIMITED, FAST_DOCS, FAST_SHEETS, IMAGES, LEGACY_OFFICE, LEGACY_SHEETS, MARKDOWN, NATIVE_IMAGES, sizeFromBytes };

const PAGE_SIDE = 2160, THUMB_SIDE = 200, THUMB_PAGES = 500, THUMB_DOCS = 40;
const IMAGE_LIMIT = 32 * 1024 * 1024, IMAGE_SIDE = 16384, TEXT_LIMIT = 1024 * 1024, PREVIEW_LIMIT = 300 * 1000 * 1000;
const BLOCK = 65536, CHUNK = 64 * BLOCK, STAT_TTL = 4000;

const CJK_LOCALE = `<?xml version="1.0" encoding="UTF-8"?>\n<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n<item oor:path="/org.openoffice.Office.Linguistic/General"><prop oor:name="DefaultLocale_CJK" oor:op="fuse"><value>zh-CN</value></prop></item>\n</oor:items>\n`;
const runSh = (s, args = [], opts = {}) => exec("sh", ["-c", s, "docview", ...args.map(String)], opts);
const why = (r, fb) => extractErrorLine(r?.stderr, r?.stdout, fb);
export const dataDir = (sub) => `${appHome()}/data/docview/${sub}`;
export const baseName = (p) => String(p).split("/").filter(Boolean).pop() ?? String(p);
export const extension = (p) => { const n = baseName(p), i = n.lastIndexOf("."); return i > 0 ? n.slice(i + 1).toLowerCase() : ""; };
export const isAbsolute = (p) => /^[/~]/.test(String(p ?? ""));
export const join = (d, n) => (!d ? n : d.endsWith("/") ? d + n : `${d}/${n}`);
export const relAppPath = (p) => { const b = appHome().replace(/\/+$/, ""), f = String(p ?? "").replace(/\/+$/, ""); return b && f.startsWith(`${b}/`) ? f.slice(b.length + 1) : null; };
export const pathExists = (p) => (typeof fsp.exists === "function" ? fsp.exists(p) : fsp.access(p).then(() => true)).catch(() => false);
const keyOf = (src, st) => createHash("sha256").update(`${src.on ?? ""}\0${src.path}\0${st.size}\0${st.mtimeKey ?? st.mtime}\0${st.ino ?? 0}`).digest("hex").slice(0, 32);
const rmPath = (p) => runSh('rm -rf -- "$1"', [p]).catch(() => {});

const statCache = new Map();
export const invalidateStat = (on, p) => statCache.delete(`${on ?? ""}\0${p}`);
export async function statFile(on, p, { fresh = false } = {}) {
  const k = `${on ?? ""}\0${p}`;
  if (!fresh) { const hit = statCache.get(k); if (hit && Date.now() - hit.at < STAT_TTL) return hit.val; }
  const r = await runSh('[ -e "$1" ] || exit 1; if [ -d "$1" ]; then echo "d 0 0 0"; else if [ "$(uname)" = Darwin ]; then s=$(stat -L -f "%z %.9Fm %i" "$1" 2>/dev/null) || exit 1; else s=$(stat -L -c "%s %Y.%N %i" "$1" 2>/dev/null || stat -L -c "%s %Y %i" "$1") || exit 1; fi; echo "f $s"; fi', [p], on ? { on } : {}).catch(() => null);
  if (!r || r.code !== 0) { statCache.delete(k); return null; }
  const [kind, size, mtimeKey = "0", ino = "0"] = r.stdout.trim().split(/\s+/);
  const val = { dir: kind === "d", size: Number(size), mtime: Math.floor(Number(mtimeKey) || 0), mtimeKey, ino };
  statCache.set(k, { val, at: Date.now() });
  if (statCache.size > 400) statCache.delete(statCache.keys().next().value);
  return val;
}
export async function copyLocal(from, to) { const r = await runSh('cp -f "$1" "$2.tmp" && mv -f "$2.tmp" "$2"', [from, to]); if (r.code !== 0) throw new Error(why(r, "Copy failed")); }
let prunedAt = 0;
export function pruneCache() {
  if (Date.now() - prunedAt < 60000) return;
  prunedAt = Date.now();
  runSh('cd "$1" 2>/dev/null || exit 0; n=0; total=0; ls -t | while IFS= read -r f; do n=$((n+1)); s=$(du -sk -- "$f" | cut -f1); total=$((total+s)); if [ "$n" -gt 200 ] || [ "$total" -gt 1000000 ]; then rm -rf -- "$f"; fi; done', [dataDir("cache")]).catch(() => {});
}
const fetching = new Map();
export async function localCopy(src, st, onProg, limit = PREVIEW_LIMIT) {
  if (!src.on) return src.path;
  if (st && limit && st.size > limit) throw new Error("Too large to preview");
  // Fast path: 1-RTT streaming binary/gzip fetch via warm docview-daemon (zero Base64, no 8 MiB QuickJS cap)
  try {
    const res = await daemonPost("/fetch", { path: src.path, on: src.on, limit });
    if (res?.local) { pruneCache(); return res.local; }
  } catch {}
  const stEff = st || (await statFile(src.on, src.path));
  if (!stEff || stEff.dir) throw new Error("File not found");
  if (limit && stEff.size > limit) throw new Error("Too large to preview");
  const ext = extension(src.path), out = `${dataDir("cache")}/${keyOf(src, stEff)}${ext ? "." + ext : ""}`;
  if (await pathExists(out)) { const h = await statFile(null, out, { fresh: true }); if (h?.size === stEff.size) return out; }
  if (!fetching.has(out)) {
    const job = (async () => {
      await mkdir(dataDir("cache"), { recursive: true });
      const r = await runSh('hc exec --on "$1" --timeout 120 -- cat -- "$2" > "$3.tmp" && mv -f "$3.tmp" "$3"', [src.on, src.path, out], { timeout: 130000 });
      if (r.code !== 0) { await rmPath(`${out}.tmp`); throw new Error(why(r, "Remote fetch failed")); }
      onProg?.(stEff.size, stEff.size);
      pruneCache(); return out;
    })();
    fetching.set(out, job); job.finally(() => fetching.delete(out));
  }
  return fetching.get(out);
}
export async function openLocal(p) { const r = await runSh('open "$1"', [p]); if (r.code !== 0) throw new Error(why(r, "Open failed")); }
export async function saveToDownloads(p, name) {
  const r = await runSh('dir="$3/Downloads"; mkdir -p "$dir"; b="${2%.*}"; e="${2##*.}"; [ "$b" = "$2" ] && e="" || e=".$e"; d="$dir/$2"; n=1; while [ -e "$d" ]; do d="$dir/$b ($n)$e"; n=$((n+1)); done; cp "$1" "$d" && printf %s "$d"', [p, name, home()]);
  if (r.code !== 0) throw new Error(why(r, "Save failed"));
  return r.stdout.trim();
}

let toolsCache = null;
async function findTools() {
  if (toolsCache) return toolsCache;
  const r = await runSh(`pick(){ for p in "$@"; do [ -x "$p" ] && { printf %s "$p"; return; }; done; }
    NODE=$(pick "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$1/.volta/bin/node" "$1/.fnm/aliases/default/bin/node" $(ls -d "$1"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1))
    SOFF=$(pick "/Applications/LibreOffice.app/Contents/MacOS/soffice" "$1/Applications/LibreOffice.app/Contents/MacOS/soffice" /opt/homebrew/bin/soffice /usr/local/bin/soffice "$(command -v soffice 2>/dev/null)")
    PPM=$(pick /opt/homebrew/bin/pdftoppm /usr/local/bin/pdftoppm "$(command -v pdftoppm 2>/dev/null)")
    INFO=$(pick /opt/homebrew/bin/pdfinfo /usr/local/bin/pdfinfo "$(command -v pdfinfo 2>/dev/null)")
    TXT=$(pick /opt/homebrew/bin/pdftotext /usr/local/bin/pdftotext "$(command -v pdftotext 2>/dev/null)")
    printf "%s\\n%s\\n%s\\n%s\\n%s\\n" "$NODE" "$SOFF" "$PPM" "$INFO" "$TXT"`, [home()]).catch(() => null);
  const [node = "", soffice = "", pdftoppm = "", pdfinfo = "", pdftotext = ""] = (r?.code === 0 ? r.stdout : "").split(/\r?\n/);
  toolsCache = { node: node.trim() || null, soffice: soffice.trim() || null, pdftoppm: pdftoppm.trim() || null, pdfinfo: pdfinfo.trim() || null, pdftotext: pdftotext.trim() || null };
  return toolsCache;
}

const loPool = createPool(1), dedupe = createDedupe();
export const officeToPdf = (input, ext, key, alive = null) => officeTo(input, ext, key, "pdf", alive);
function officeTo(input, ext, key, target, alive = null) {
  const out = `${dataDir("cache")}/${key}.office.${target}`;
  return dedupe(out, () => pathExists(out), () => loPool.run(async () => {
    const { soffice } = await findTools();
    if (!soffice) throw new Error("LibreOffice not installed");
    const lo = dataDir("libreoffice"), profile = `${lo}/profile`, reg = `${profile}/user/registrymodifications.xcu`, fonts = `${lo}/fonts.conf`;
    await mkdir(`${profile}/user`, { recursive: true });
    if (needsRegistryWrite(await readFile(reg, "utf8").catch(() => ""))) await writeFile(reg, CJK_LOCALE);
    if (!(await readFile(fonts, "utf8").catch(() => "")).includes(MAC_FONTS_TAG)) {
      const ad = await runSh('for d in /System/Library/AssetsV2/com_apple_MobileAsset_Font*; do [ -d "$d" ] && printf "%s\\n" "$d"; done').catch(() => null);
      await writeFile(fonts, macFonts(lo, soffice, ad?.code === 0 ? ad.stdout.split(/\r?\n/).filter(Boolean) : []));
    }
    const work = `${dataDir("cache")}/${key}.work`;
    await rmPath(work); await mkdir(work, { recursive: true });
    try {
      const isSheet = FAST_SHEETS.has(ext) || LEGACY_SHEETS.has(ext);
      const filter = target === "html" ? "html" : isSheet ? 'pdf:calc_pdf_Export:{"SinglePageSheets":{"type":"boolean","value":"true"}}' : "pdf";
      const r = await runSh('cp -f "$1" "$6/doc.$2" && export LANG=en_US.UTF-8 LC_CTYPE=en_US.UTF-8 FONTCONFIG_FILE="$5" && "$3" -env:UserInstallation="file://$4" --headless --norestore --nologo --convert-to "$7" --outdir "$6" "$6/doc.$2" >/dev/null 2>&1 && [ -s "$6/doc.$8" ] && mv -f "$6/doc.$8" "$9"',
        [input, ext, soffice, profile, fonts, work, filter, target, out], { timeout: 180000 });
      if (r.code !== 0) throw new Error(why(r, "LibreOffice conversion failed"));
      pruneCache(); return out;
    } finally { await rmPath(work); }
  }, alive));
}

const POPPLER_BATCH = `ppm="$1"; info="$2"; pdf="$3"; out="$4"; page="$5"; side="$6"; mode="$7"; max="$8"
count=$("$info" "$pdf" 2>/dev/null | awk '/^Pages:/ { print $2 }'); [ -n "$count" ] && [ "$count" -gt 0 ] || exit 1
[ "$page" -gt "$count" ] && page=$count; [ "$page" -lt 1 ] && page=1
if [ "$mode" = all ]; then
  last=$count; [ "$max" -lt "$last" ] && last=$max
  "$ppm" -png -cropbox -scale-to "$side" -f 1 -l "$last" "$pdf" "$out/p" || exit 1
  for f in "$out"/p-*.png; do [ -f "$f" ] && mv -f "$f" "$out/p$(basename "$f" .png | sed 's/^p-0*//').png"; done
else "$ppm" -png -cropbox -aa yes -aaVector yes -f "$page" -l "$page" -scale-to "$side" -singlefile "$pdf" "\${out%.png}" || exit 1; fi
echo "$count $page"`;

const MAC_PDFKIT = `function run(a){ObjC.import("Foundation");ObjC.import("Quartz");ObjC.import("AppKit");var d=$.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(a[0]));if(!d||d.isNil()||!Number(d.pageCount))throw new Error("Bad PDF");var c=Number(d.pageCount),s=Math.max(16,parseInt(a[3],10)||1800),f=Math.max(1,Math.min(c,parseInt(a[2],10)||1)),to=a[4]==="all"?Math.min(c,parseInt(a[5],10)||c):f;for(var n=f;n<=to;n++){var pool=$.NSAutoreleasePool.alloc.init;try{var p=d.pageAtIndex(n-1),bt=$.kPDFDisplayBoxCropBox,bx=p.boundsForBox(bt);if(Number(bx.size.width)<=0){bt=$.kPDFDisplayBoxMediaBox;bx=p.boundsForBox(bt)}var rot=((Number(p.rotation)%360)+360)%360,w0=Number(bx.size.width),h0=Number(bx.size.height),rw=(rot===90||rot===270)?h0:w0,rh=(rot===90||rot===270)?w0:h0,k=s/Math.max(rw,rh);var png=$.NSBitmapImageRep.imageRepWithData(p.thumbnailOfSizeForBox($.CGSizeMake(Math.max(1,Math.round(rw*k)),Math.max(1,Math.round(rh*k))),bt).TIFFRepresentation).representationUsingTypeProperties($.NSBitmapImageFileTypePNG,$.NSDictionary.dictionary);if(!png.writeToFileAtomically(a[4]==="all"?a[1]+"/p"+n+".png":a[1],true))throw new Error("Write failed")}finally{pool.drain}}return c+" "+f}`;

async function renderPdf(pdf, out, page, side, mode, max) {
  const { pdftoppm, pdfinfo } = await findTools();
  const r = pdftoppm && pdfinfo
    ? await runSh(POPPLER_BATCH, [pdftoppm, pdfinfo, pdf, out, page, side, mode, max], { timeout: 180000 })
    : await runSh('osascript -l JavaScript -e "$1" "$2" "$3" "$4" "$5" "$6" "$7"', [MAC_PDFKIT, pdf, out, page, side, mode, max], { timeout: 180000 });
  if (r.code !== 0) throw new Error(why(r, "PDF render failed"));
  const [pages, shown] = r.stdout.trim().split(/\s+/).map(Number);
  return { pages, page: shown || 1 };
}

export async function pageText(pdf, page) {
  const { pdftotext } = await findTools();
  const r = pdftotext ? await runSh('"$1" -layout -f "$3" -l "$3" "$2" -', [pdftotext, pdf, page]).catch(() => null) : null;
  return r?.code === 0 ? r.stdout.replace(/\r/g, "").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim() : "";
}

async function pictureSize(p, ext) {
  let b = await readFile(p).catch(() => null);
  if (!b) { const r = await runSh('head -c 65536 "$1" | base64', [p]); if (r.code !== 0) return null; b = Uint8Array.from(atob(r.stdout.replace(/[^A-Za-z0-9+/]/g, "")), (c) => c.charCodeAt(0)); }
  return sizeFromBytes(b, ext);
}

async function convertImageToPng(local, key) {
  const out = `${dataDir("cache")}/${key}.img.png`;
  if (!(await pathExists(out))) {
    await mkdir(dataDir("cache"), { recursive: true });
    const r = await runSh('([ -x /usr/bin/sips ] && /usr/bin/sips -s format png "$1" --out "$2.tmp" >/dev/null 2>&1 || (/opt/homebrew/bin/magick "$1[0]" "$2.tmp" >/dev/null 2>&1 || /usr/local/bin/magick "$1[0]" "$2.tmp" >/dev/null 2>&1 || magick "$1[0]" "$2.tmp" >/dev/null 2>&1)) && [ -s "$2.tmp" ] && mv -f "$2.tmp" "$2"', [local, out], { timeout: 20000 });
    if (r.code !== 0) { await rmPath(`${out}.tmp`); throw new Error(why(r, "Cannot convert image")); }
    pruneCache();
  }
  const sz = await pictureSize(out, "png");
  return sz?.width > 0 && sz?.height > 0 ? { path: out, ext: "png", ...sz } : null;
}

async function cacheImageForViewer(local, ext, key) {
  if (CONVERT_IMAGES.has(ext)) return convertImageToPng(local, key);
  const out = `${dataDir("cache")}/${key}.img.${ext}`;
  if (!(await pathExists(out))) {
    await mkdir(dataDir("cache"), { recursive: true });
    await copyLocal(local, out);
    pruneCache();
  }
  const sz = await pictureSize(out, ext);
  return sz?.width > 0 && sz?.height > 0 ? { path: out, ext, ...sz } : convertImageToPng(local, key);
}

const pageMeta = new Map(), pageCounts = new Map(), thumbJobs = new Map(), thumbOrder = [];
const rememberPage = (k, n, pages, path, width, height) => {
  if (pages > 0) pageCounts.set(k, pages);
  pageMeta.delete(`${k}:${n}`); pageMeta.set(`${k}:${n}`, { path, width, height });
  if (pageMeta.size > 500) pageMeta.delete(pageMeta.keys().next().value);
};
export function cachedPageSync(pdf, key, page, pages) {
  const known = pages > 0 ? pages : (pageCounts.get(key) ?? 0);
  if (!(known > 0)) return null;
  const n = Math.max(1, Math.min(page, known)), mem = pageMeta.get(`${key}:${n}`);
  return mem ? { pdf, key, page: n, pages: known, ...mem } : null;
}
export async function pageOf(pdf, key, page, pages = 0) {
  const diskCount = Number((await readFile(`${dataDir("cache")}/${key}.pages`, "utf8").catch(() => "")).trim()) || 0;
  const known = pages > 0 ? pages : (pageCounts.get(key) ?? diskCount);
  const n = known > 0 ? Math.max(1, Math.min(page, known)) : Math.max(1, page);
  const path = `${dataDir("cache")}/${key}.p${n}.png`;
  if (known > 0 && (await pathExists(path))) {
    const mem = pageMeta.get(`${key}:${n}`); if (mem) return { pdf, key, page: n, pages: known, ...mem };
    const sz = await pictureSize(path, "png");
    if (sz?.width > 0) { rememberPage(key, n, known, path, sz.width, sz.height); return { pdf, key, page: n, pages: known, path, ...sz }; }
  }
  await mkdir(dataDir("cache"), { recursive: true }).catch(() => {});
  const meta = await renderPdf(pdf, path, n, PAGE_SIDE, "one", 1), sz = await pictureSize(path, "png");
  pageCounts.set(key, meta.pages); await writeFile(`${dataDir("cache")}/${key}.pages`, String(meta.pages)).catch(() => {});
  rememberPage(key, meta.page, meta.pages, path, sz.width, sz.height);
  return { pdf, key, path, ...meta, ...sz };
}
export function thumbsOf(p) {
  const { key, pdf } = p;
  if (!thumbJobs.has(key)) {
    const job = (async () => {
      const root = dataDir("thumbs"), dir = `${root}/${key}`, rel = `data/docview/thumbs/${key}`;
      let count = Number((await readFile(`${dir}/count`, "utf8").catch(() => "")).trim());
      if (!(count > 0)) {
        await rmPath(dir); await mkdir(dir, { recursive: true });
        count = Math.min((await renderPdf(pdf, dir, 1, THUMB_SIDE, "all", THUMB_PAGES)).pages, THUMB_PAGES);
        await writeFile(`${dir}/count`, String(count));
        const idx = thumbOrder.indexOf(key); if (idx >= 0) thumbOrder.splice(idx, 1); thumbOrder.push(key);
        const all = await readdir(root).catch(() => []);
        if (all.length > THUMB_DOCS) { const keep = new Set(thumbOrder.slice(-THUMB_DOCS)); for (const d of all) if (!keep.has(d)) await rmPath(`${root}/${d}`); }
      }
      const list = [];
      for (let n = 1; n <= count; n++) { const b = await readFile(`${dir}/p${n}.png`).catch(() => null), sz = b ? sizeFromBytes(b, "png") : null; list.push({ page: n, rel: sz ? `${rel}/p${n}.png` : null, width: sz?.width, height: sz?.height }); }
      return list;
    })();
    thumbJobs.set(key, job); job.catch(() => thumbJobs.delete(key));
  }
  return thumbJobs.get(key);
}

const daemonStateFile = () => `${appHome()}/data/docview/daemon.json`;
let daemonBoot = null;
function cleanFetchInit(init = {}) {
  const out = {};
  if (init?.method) out.method = String(init.method);
  if (init?.headers && typeof init.headers === "object") {
    const h = {};
    for (const [k, v] of Object.entries(init.headers)) if (v !== undefined && v !== null) h[String(k)] = String(v);
    out.headers = h;
  }
  if (init?.body !== undefined) out.body = init.body;
  return out;
}
function fetchWithTimeout(url, init = {}, ms = 5000, sleepFn = null) {
  const req = fetch(url, cleanFetchInit(init));
  const sleeper = typeof sleepFn === "function" ? sleepFn : sleepFn?.sleep?.bind(sleepFn);
  if (!sleeper || !(ms > 0)) return req;
  req.catch(() => {});
  return Promise.race([req, sleeper(ms).then(() => { throw new Error(`fetch timeout (${ms}ms)`); })]);
}
async function readLiveDaemon(sleepFn = null) {
  try {
    const st = JSON.parse(await readFile(daemonStateFile(), "utf8"));
    if (st?.v !== 1 || !st.port || !st.token) return null;
    const r = await fetchWithTimeout(`http://127.0.0.1:${st.port}/health`, { headers: { "x-docview-token": st.token } }, 3000, sleepFn);
    return r.ok ? st : null;
  } catch { return null; }
}
async function ensureDaemon(sleepFn = null) {
  const live = await readLiveDaemon(sleepFn);
  if (live) return live;
  if (!daemonBoot) daemonBoot = (async () => {
    const { node } = await findTools();
    if (!node) throw new Error("Node.js not found");
    const root = `${appHome()}/data/docview`, sf = daemonStateFile();
    await mkdir(root, { recursive: true });
    await runSh('nohup "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 &', [node, `${appHome()}/mods/docview/docview-daemon.mjs`, sf, root], { timeout: 5000 });
    for (let i = 0; i < 40; i++) {
      const ok = await readLiveDaemon(sleepFn);
      if (ok) return ok;
      if (sleepFn) await sleepFn(50);
      else await runSh("sleep 0.05", [], { timeout: 1000 }).catch(() => {});
    }
    throw new Error("docview-daemon failed to start");
  })().finally(() => { daemonBoot = null; });
  return daemonBoot;
}
async function daemonPost(ep, payload, retry = true, sleepFn = null) {
  const st = await ensureDaemon(sleepFn);
  try {
    const r = await fetchWithTimeout(`http://127.0.0.1:${st.port}${ep}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-docview-token": st.token },
      body: JSON.stringify(payload),
    }, 15000, sleepFn);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(d?.error || `docview-daemon HTTP ${r.status}`);
      err.httpStatus = r.status;
      throw err;
    }
    return d;
  } catch (e) {
    if (retry && shouldRetryDaemonError(e)) { await rmPath(daemonStateFile()); return daemonPost(ep, payload, false, sleepFn); }
    throw e;
  }
}

export async function loadXlsxSheet(local, key, sheetIdx = 0, sleepFn = null) {
  const out = `${dataDir("cache")}/${key}.v2.s${sheetIdx}.json`;
  if (await pathExists(out)) {
    try { return JSON.parse(await readFile(out, "utf8")); } catch {}
  }
  try {
    const res = await daemonPost("/open", { path: local, sheetIdx, keyOverride: key }, true, sleepFn);
    if (res?.kind === "sheet" && res.loaded?.[sheetIdx]) return { sheets: res.sheets, active: res.loaded[sheetIdx] };
  } catch {}
  const { node } = await findTools(); if (!node) throw new Error("Node.js not found for fast XLSX");
  await mkdir(dataDir("cache"), { recursive: true });
  const r = await runSh('"$1" "$2" xlsx "$3" "$4" "$5"', [node, `${appHome()}/mods/docview/ooxml.mjs`, local, sheetIdx, out], { timeout: 30000 });
  if (r.code !== 0) throw new Error(why(r, "Could not parse XLSX"));
  pruneCache();
  try { return JSON.parse(await readFile(out, "utf8")); } catch { throw new Error("Corrupted XLSX cache output"); }
}
async function loadDelimited(local, ext, key, name) {
  const out = `${dataDir("cache")}/${key}.delim.json`;
  if (await pathExists(out)) {
    try { return JSON.parse(await readFile(out, "utf8")); } catch {}
  }
  const { node } = await findTools(); if (!node) return null;
  await mkdir(dataDir("cache"), { recursive: true });
  const r = await runSh('"$1" "$2" delimited "$3" "$4" "$5" "$6"', [node, `${appHome()}/mods/docview/ooxml.mjs`, local, name, ext, out], { timeout: 30000 });
  if (r.code !== 0) throw new Error(why(r, "Could not parse CSV/TSV"));
  pruneCache();
  try { return JSON.parse(await readFile(out, "utf8")); } catch { throw new Error("Corrupted CSV/TSV cache output"); }
}

const isDaemonHandled = (ext) =>
  FAST_SHEETS.has(ext) || DELIMITED.has(ext) || LEGACY_SHEETS.has(ext) || IMAGES.has(ext) || ext === "pdf" || FAST_DOCS.has(ext) || LEGACY_OFFICE.has(ext);
const FAST_INSTANT = new Set(["docx", "docm", "pptx", "pptm", "ppsx", "rtf"]);

export async function pagesOf(local, ext, key, stat, alive = null) {
  const pdf = await officeToPdf(local, ext, key, alive);
  return { state: "ready", kind: "pages", size: stat.size, ...(await pageOf(pdf, key, 1)) };
}
export async function loadPreview(source, { alive, update, sleep = null }) {
  try {
    const ext = extension(source.path);
    // Ultra-fast warm daemon path for BOTH local and remote files (streaming hc fetch, /fast instant preview for docx/pptx/rtf, warm soffice/Poppler!)
    if (isDaemonHandled(ext)) {
      try {
        const reqBase = source.on ? { path: source.path, on: source.on } : { path: source.path };
        if (FAST_INSTANT.has(ext)) {
          const fast = await daemonPost("/fast", reqBase, true, sleep).catch(() => null);
          if (!alive()) return;
          if (fast?.state === "ready") await update(fast);
        }
        const res = await daemonPost("/open", { ...reqBase, sheetIdx: 0, page: 1 }, true, sleep);
        if (!alive()) return;
        if (res?.state === "ready") {
          if (res.kind === "pages" && res.pages > 0) rememberPage(res.key, res.page, res.pages, res.path, res.width, res.height);
          return await update(res.kind === "sheet" ? { ...res, source } : res);
        }
      } catch {}
    }
    const stat = await statFile(source.on, source.path);
    if (!alive()) return;
    if (!stat || stat.dir) return await update({ state: "error", message: "File not found" });
    const key = keyOf(source, stat);
    const local = await localCopy(source, stat, (got, total) => update({ state: "loading", label: "Fetching", got, total }));
    if (!alive()) return;
    if (FAST_SHEETS.has(ext)) {
      try {
        const data = await loadXlsxSheet(local, key, 0); if (!alive()) return;
        return await update({ state: "ready", kind: "sheet", sheets: data.sheets, loaded: { 0: data.active }, sheet: 0, source, local, key, ext, size: stat.size, lazy: true });
      } catch {
        if (!alive()) return;
        update({ state: "loading", label: "Converting with LibreOffice" });
        const htmlPath = await officeTo(local, ext, key, "html", alive); if (!alive()) return;
        const parsed = sheetsFromHtml(await readFile(htmlPath, "utf8"));
        if (parsed.length) return await update({ state: "ready", kind: "sheet", sheets: parsed.map((s, i) => ({ name: s.name, index: i })), loaded: Object.fromEntries(parsed.map((s, i) => [i, s])), sheet: 0, source, local, key, ext, size: stat.size, lazy: false });
        const pdf = await officeToPdf(local, ext, key, alive); if (!alive()) return;
        return await update({ state: "ready", kind: "pages", size: stat.size, ...(await pageOf(pdf, key, 1)) });
      }
    }
    if (DELIMITED.has(ext)) {
      const data = await loadDelimited(local, ext, key, baseName(source.path)); if (!alive()) return;
      if (data) return await update({ state: "ready", kind: "sheet", sheets: data.sheets, loaded: { 0: data.active }, sheet: 0, source, local, key, ext, size: stat.size, lazy: false });
      const text = await readTextFile(local); if (!alive() || text === null) return;
      const sh = parseDelimited(text, baseName(source.path), ext === "tsv" ? "\t" : ",");
      return await update({ state: "ready", kind: "sheet", sheets: [{ name: sh.name, index: 0 }], loaded: { 0: sh }, sheet: 0, source, local, key, ext, size: stat.size, lazy: false });
    }
    if (LEGACY_SHEETS.has(ext)) {
      update({ state: "loading", label: "Converting with LibreOffice" });
      const htmlPath = await officeTo(local, ext, key, "html", alive); if (!alive()) return;
      const parsed = sheetsFromHtml(await readFile(htmlPath, "utf8"));
      if (!parsed.length) return await update({ state: "error", message: "No sheets in this file" });
      return await update({ state: "ready", kind: "sheet", sheets: parsed.map((s, i) => ({ name: s.name, index: i })), loaded: Object.fromEntries(parsed.map((s, i) => [i, s])), sheet: 0, source, local, key, ext, size: stat.size, lazy: false });
    }
    if (IMAGES.has(ext)) {
      if (stat.size > IMAGE_LIMIT) return await update({ state: "error", message: "Image exceeds 32 MB" });
      const res = await cacheImageForViewer(local, ext, key); if (!alive()) return;
      return !res || Math.max(res.width, res.height) > IMAGE_SIDE ? await update({ state: "error", message: "Cannot read image" }) : await update({ state: "ready", kind: "image", size: stat.size, ...res });
    }
    if (MARKDOWN.has(ext)) { const text = await readFile(local, "utf8").catch(() => readTextFile(local)); if (!alive()) return; return await update({ state: "ready", kind: "markdown", text: text ?? "" }); }
    if (ext === "pdf" || FAST_DOCS.has(ext) || LEGACY_OFFICE.has(ext)) {
      const cachedPdf = `${dataDir("cache")}/${key}.office.pdf`;
      if (ext !== "pdf" && !(await pathExists(cachedPdf))) update({ state: "loading", label: "Rendering document" });
      const pdf = ext === "pdf" ? local : await officeToPdf(local, ext, key, alive); if (!alive()) return;
      const page = await pageOf(pdf, key, 1); if (!alive()) return;
      return await update({ state: "ready", kind: "pages", size: stat.size, ...page });
    }
    if (stat.size > TEXT_LIMIT) return await update({ state: "error", message: "Too large to show as text" });
    const text = await readTextFile(local); if (!alive()) return;
    if (text === null || text.includes("\0")) return await update({ state: "error", message: "Binary file — use Open to view externally" });
    return await update({ state: "ready", kind: "text", text });
  } catch (err) {
    if (err?.code === "cancelled" || !alive()) return;
    await update({ state: "error", message: err?.message || String(err) });
  }
}
