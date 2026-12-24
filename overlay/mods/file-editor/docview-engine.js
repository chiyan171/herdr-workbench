// Slim, zero-duplication DocView client engine: cached localhost IPC to persistent docview-daemon
// (in-memory ooxml.mjs + persistent Swift CoreGraphics/QuickLook worker + preemptible LibreOffice + 1-RTT SSH).
import * as fsp from "fs/promises";
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import * as herdr from "herdr";
import { appHome, exec, home, readTextFile, setShared, shared } from "herdr";
import {
  CONVERT_IMAGES, DELIMITED, FAST_DOCS, FAST_SHEETS, IMAGES, LEGACY_OFFICE, LEGACY_SHEETS, MARKDOWN, NATIVE_IMAGES,
  address, columnName, extractErrorLine, parseDelimited, shouldRetryDaemonError, sizeFromBytes,
} from "./docview-core.js";
import { daemonBaseUrl, daemonFetch, findNodeBin, findToolBin, isAbsPath, isWinPlatform, normSlash, openExternalTarget, pathBase, pathUnder, saveFileToDownloadsWin } from "./platform-runtime.js";
export { address, columnName, CONVERT_IMAGES, DELIMITED, FAST_DOCS, FAST_SHEETS, IMAGES, LEGACY_OFFICE, LEGACY_SHEETS, MARKDOWN, NATIVE_IMAGES, sizeFromBytes };

const TEXT_LIMIT = 1024 * 1024, PREVIEW_LIMIT = 300 * 1000 * 1000, STAT_TTL = 4000, waitFor = (on) => (on ? 600000 : 120000); // hc-stream.mjs may take 10 minutes
const plat = () => herdr.window?.()?.platform ?? "", isWin = () => isWinPlatform(plat());
const runSh = (s, args = [], opts = {}) => exec("sh", ["-c", s, "docview", ...args.map(String)], opts);
const why = (r, fb) => extractErrorLine(r?.stderr, r?.stdout, fb);
export const dataDir = (sub) => `${appHome()}/data/docview/${sub}`;
export const baseName = (p) => pathBase(p) || String(p);
export const extension = (p) => { const n = baseName(p), i = n.lastIndexOf("."); return i > 0 ? n.slice(i + 1).toLowerCase() : ""; };
export const isAbsolute = (p) => isAbsPath(p);
export const join = (d, n) => (!d ? n : pathUnder(d, n));
export const relAppPath = (p) => { const b = normSlash(appHome()).replace(/\/+$/, ""), f = normSlash(String(p ?? "")).replace(/\/+$/, ""); if (!b) return null; return f.startsWith(`${b}/`) || (isWin() && f.toLowerCase().startsWith(`${b.toLowerCase()}/`)) ? f.slice(b.length + 1) : null; };
export const pathExists = (p) => (typeof fsp.exists === "function" ? fsp.exists(p) : fsp.access(p).then(() => true)).catch(() => false);
const rmPath = (p) => (isWin() ? unlink(p).catch(() => {}) : runSh('rm -rf -- "$1"', [p]).catch(() => {}));
const statCache = new Map();
export const invalidateStat = (on, p) => statCache.delete(`${on ?? ""}\0${p}`);
export async function statFile(on, p, { fresh = false } = {}) {
  const k = `${on ?? ""}\0${p}`;
  if (!fresh) { const hit = statCache.get(k); if (hit && Date.now() - hit.at < STAT_TTL) return hit.val; }
  let val = null;
  if (!on && isWin()) {
    const res = await daemonPost("/stat", { path: p }, { timeoutMs: 5000 }).catch(() => null);
    if (res?.ok && !res.missing) val = { dir: Boolean(res.dir), size: Number(res.size) || 0, mtime: Math.floor(Number(res.mtime) || 0), mtimeKey: String(res.mtimeKey ?? "0"), ino: String(res.ino ?? "0") };
  } else {
    const r = await runSh('[ -e "$1" ] || exit 1; if [ -d "$1" ]; then echo "d 0 0 0"; else if [ "$(uname)" = Darwin ]; then s=$(stat -L -f "%z %.9Fm %i" "$1" 2>/dev/null) || exit 1; else s=$(stat -L -c "%s %Y.%N %i" "$1" 2>/dev/null || stat -L -c "%s %Y %i" "$1") || exit 1; fi; echo "f $s"; fi', [p], on ? { on } : {}).catch(() => null);
    if (r?.code === 0) { const [kind, size, mtimeKey = "0", ino = "0"] = r.stdout.trim().split(/\s+/); val = { dir: kind === "d", size: Number(size), mtime: Math.floor(Number(mtimeKey) || 0), mtimeKey, ino }; }
  }
  if (!val) { statCache.delete(k); return null; }
  statCache.set(k, { val, at: Date.now() });
  if (statCache.size > 400) statCache.delete(statCache.keys().next().value);
  return val;
}
export async function copyLocal(from, to) {
  if (isWin()) { await writeFile(to, await readFile(from)); return; }
  const r = await runSh('cp -f "$1" "$2.tmp" && mv -f "$2.tmp" "$2"', [from, to]); if (r.code !== 0) throw new Error(why(r, "Copy failed"));
}
let prunedAt = 0;
export function pruneCache() {
  if (Date.now() - prunedAt < 60000) return; prunedAt = Date.now();
  if (!isWin()) runSh('cd "$1" 2>/dev/null || exit 0; n=0; total=0; ls -t | while IFS= read -r f; do case "$f" in *.work.*|*.tmp.*) continue;; esac; n=$((n+1)); s=$(du -sk -- "$f" | cut -f1); total=$((total+s)); if [ "$n" -gt 600 ] || [ "$total" -gt 1000000 ]; then rm -rf -- "$f"; fi; done', [dataDir("cache")]).catch(() => {});
}
export async function openLocal(p) { const r = await openExternalTarget(p, { exec, platform: plat() || "macos" }); if (r && r.code !== 0) throw new Error(why(r, "Open failed")); }
export async function saveToDownloads(p, name) {
  const r = isWin() ? await saveFileToDownloadsWin(p, name, { exec, home: home() }) : await runSh('dir="$3/Downloads"; mkdir -p "$dir"; b="${2%.*}"; e="${2##*.}"; [ "$b" = "$2" ] && e="" || e=".$e"; d="$dir/$2"; n=1; while [ -e "$d" ]; do d="$dir/$b ($n)$e"; n=$((n+1)); done; cp "$1" "$d" && printf %s "$d"', [p, name, home()]);
  if (r.code !== 0) throw new Error(why(r, "Save failed"));
  return r.stdout.trim();
}
let toolsCache = null;
async function findTools() {
  if (toolsCache) return toolsCache;
  const ctx = { exec, home: home(), appHome: appHome(), platform: plat() };
  const [node, pdftotext] = await Promise.all([findNodeBin(ctx), findToolBin("pdftotext", ctx)]);
  return (toolsCache = { node: node || null, pdftotext: pdftotext || null });
}
export async function pageText(pdf, page) {
  const { pdftotext } = await findTools();
  const r = pdftotext ? await exec(pdftotext, ["-layout", "-f", String(page), "-l", String(page), pdf, "-"], { timeout: 10000 }).catch(() => null) : null;
  return r?.code === 0 ? r.stdout.replace(/\r/g, "").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim() : "";
}
// MARK: - Cached Direct Daemon IPC (0 extra readFile + 0 extra /health roundtrips after first call)
const daemonStateFile = () => `${appHome()}/data/docview/daemon.json`;
let daemonBoot = null;
let cachedDaemon = null;
function cleanFetchInit(init = {}) {
  const out = {};
  if (init?.method) out.method = String(init.method);
  if (init?.headers && typeof init.headers === "object") out.headers = Object.fromEntries(Object.entries(init.headers).filter(([, v]) => v != null).map(([k, v]) => [String(k), String(v)]));
  if (init?.body !== undefined) out.body = init.body;
  return out;
}
function fetchWithTimeout(url, init = {}, ms = 5000, sleepFn = null) {
  const req = fetch(url, cleanFetchInit(init)), sleeper = typeof sleepFn === "function" ? sleepFn : sleepFn?.sleep?.bind(sleepFn);
  if (!sleeper || !(ms > 0)) return req;
  req.catch(() => {});
  return Promise.race([req, sleeper(ms).then(() => { throw new Error(`fetch timeout (${ms}ms)`); })]);
}
const dvRpcOpts = (sleepFn, timeoutMs) => ({ timeoutMs, sleepFn, exec, home: home(), appHome: appHome(), platform: plat() });
async function readLiveDaemon(sleepFn = null) {
  try {
    const st = JSON.parse(await readFile(daemonStateFile(), "utf8"));
    if (st?.v !== 1 || !st.port || !st.token) return null;
    const r = await daemonFetch(st, "/health", { headers: { "x-docview-token": st.token } }, dvRpcOpts(sleepFn, 1500));
    if (!r.ok) return null;
    try { setShared("docview.daemon", { port: st.port, host: st.host, token: st.token }); } catch {}
    return st;
  } catch { return null; }
}
async function ensureDaemon(sleepFn = null, forceRefresh = false) {
  if (!forceRefresh) {
    const sh = shared("docview.daemon");
    if (sh?.port && sh?.token) return (cachedDaemon = sh);
    if (cachedDaemon?.port && cachedDaemon?.token) return cachedDaemon;
  }
  const live = await readLiveDaemon(sleepFn);
  if (live) return (cachedDaemon = live);
  if (!daemonBoot) daemonBoot = (async () => {
    const { node } = await findTools();
    if (!node) throw new Error("Node.js not found");
    const root = `${appHome()}/data/docview`, sf = daemonStateFile();
    await mkdir(root, { recursive: true });
    if (isWin()) {
      const boot = await exec(node, [`${appHome()}/mods/docview/docview-daemon.mjs`, sf, root, "--detach"], { timeout: 5000 });
      if (boot.code !== 0) throw new Error(boot.stderr || "docview-daemon launch failed");
    } else await runSh('LOCK="$4/boot.lock"; if ! mkdir "$LOCK" 2>/dev/null; then [ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ] && rmdir "$LOCK" 2>/dev/null && mkdir "$LOCK" 2>/dev/null || exit 0; fi; trap \'rmdir "$LOCK" 2>/dev/null || true\' EXIT; nohup "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 & sleep 0.2', [node, `${appHome()}/mods/docview/docview-daemon.mjs`, sf, root], { timeout: 5000 });
    for (let i = 0; i < 60; i++) {
      const ok = await readLiveDaemon(sleepFn);
      if (ok) return (cachedDaemon = ok);
      if (sleepFn) await sleepFn(25);
      else if (isWin()) await exec(node, ["-e", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25)"], { timeout: 1000 }).catch(() => {});
      else await runSh("sleep 0.025", [], { timeout: 1000 }).catch(() => {});
    }
    throw new Error("docview-daemon failed to start");
  })().finally(() => { daemonBoot = null; });
  return daemonBoot;
}

async function daemonPost(ep, payload, { retry = true, sleepFn = null, timeoutMs = 120000 } = {}) {
  const st = await ensureDaemon(sleepFn, !retry);
  try {
    const r = await daemonFetch(st, ep, { method: "POST", headers: { "Content-Type": "application/json", "x-docview-token": st.token }, body: JSON.stringify(payload) }, dvRpcOpts(sleepFn, timeoutMs));
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const err = new Error(d?.error || `docview-daemon HTTP ${r.status}`); err.httpStatus = r.status; throw err; }
    return d;
  } catch (e) {
    if (retry && shouldRetryDaemonError(e)) {
      const live = await readLiveDaemon(sleepFn);
      if (live && live.port === st.port) throw e;
      cachedDaemon = null; try { setShared("docview.daemon", null); } catch {}
      await rmPath(daemonStateFile());
      return daemonPost(ep, payload, { retry: false, sleepFn, timeoutMs });
    }
    throw e;
  }
}

export async function localCopy(src, st, _onProg, limit = PREVIEW_LIMIT) {
  if (!src.on) return src.path;
  if (st && limit && st.size > limit) throw new Error(`This file exceeds the ${Math.round(limit / 1e6)} MB preview limit over SSH`);
  const res = await daemonPost("/fetch", { path: src.path, on: src.on, limit }, { timeoutMs: waitFor(src.on) });
  if (!res?.local) throw new Error("Remote fetch failed");
  pruneCache();
  return res.local;
}

// MARK: - Page, Preview & Thumbnail Cache (Format-Agnostic JPG/PNG, Frame-0 Instant Reopen)
const pageMeta = new Map(), pageCounts = new Map(), thumbJobs = new Map(), previewCache = new Map(), docEpoch = new Map(), revalSeq = new Map();
const pKey = (on, p) => `${on ?? ""}\0${p ?? ""}`;
export const docPreviewEpoch = (on, p) => docEpoch.get(pKey(on, p)) || 0;
const bumpDocEpoch = (on, p) => { const k = pKey(on, p), n = (docEpoch.get(k) || 0) + 1; docEpoch.set(k, n); return n; };
const rememberPreview = (on, p, val, ep = docPreviewEpoch(on, p)) => { if (!p || val?.state !== "ready" || docPreviewEpoch(on, p) !== ep) return false; const k = pKey(on, p); previewCache.delete(k); previewCache.set(k, { val, at: Date.now() }); if (previewCache.size > 120) previewCache.delete(previewCache.keys().next().value); return true; };
export const cachedDocPreviewSync = (on, p) => { const h = previewCache.get(pKey(on, p)); if (!h) return null; if (Date.now() - h.at > 300000) { previewCache.delete(pKey(on, p)); return null; } return h.val; };
export const invalidatePreviewCache = (on, p) => { bumpDocEpoch(on, p); previewCache.delete(pKey(on, p)); };
const rememberPage = (k, n, pages, path, ext, width, height) => {
  if (pages > 0) pageCounts.set(k, pages);
  pageMeta.delete(`${k}:${n}`); pageMeta.set(`${k}:${n}`, { path, ext: ext || "png", width, height });
  if (pageMeta.size > 1200) pageMeta.delete(pageMeta.keys().next().value);
};

export function cachedPageSync(pdf, key, page, pages) {
  const known = pages > 0 ? pages : (pageCounts.get(key) ?? 0);
  if (!(known > 0)) return null;
  const n = Math.max(1, Math.min(page, known)), mem = pageMeta.get(`${key}:${n}`);
  return mem ? { pdf, key, page: n, pages: known, ...mem } : null;
}

export async function pageOf(pdf, key, page, pages = 0, sleepFn = null) {
  const mem = cachedPageSync(pdf, key, page, pages);
  if (mem && (await pathExists(mem.path))) return mem;
  const res = await daemonPost("/page", { pdf, key, page }, { sleepFn, timeoutMs: 45000 });
  rememberPage(key, res.page, res.pages, res.path, res.ext || "png", res.width, res.height);
  return res;
}

export async function prefetchPages(pdf, key, pagesList, total = 0, sleepFn = null) {
  const missing = Array.isArray(pagesList) ? pagesList.filter((n) => n >= 1 && (total <= 0 || n <= total) && !pageMeta.has(`${key}:${n}`)) : [];
  if (!pdf || !key || !missing.length) return [];
  const res = await daemonPost("/prefetch", { pdf, key, pages: missing, total }, { sleepFn, timeoutMs: 25000 }).catch(() => null);
  const rendered = Array.isArray(res?.rendered) ? res.rendered : [];
  for (const r of rendered) if (r?.page > 0 && r?.path) rememberPage(key, r.page, r.pages || total, r.path, r.ext || "jpg", r.width, r.height);
  return rendered;
}

export function thumbsOf(p, sleepFn = null) {
  const { key, pdf } = p;
  if (!thumbJobs.has(key)) {
    const job = daemonPost("/thumbs", { pdf, key }, { sleepFn, timeoutMs: 45000 })
      .then((res) => (Array.isArray(res?.thumbs) ? res.thumbs : []));
    thumbJobs.set(key, job);
    job.catch(() => thumbJobs.delete(key));
  }
  return thumbJobs.get(key);
}

export async function loadXlsxSheet(local, key, sheetIdx = 0, sleepFn = null) {
  const out = `${dataDir("cache")}/${key}.v3.s${sheetIdx}.json`;
  if (await pathExists(out)) {
    try { return JSON.parse(await readFile(out, "utf8")); } catch {}
  }
  const res = await daemonPost("/open", { path: local, sheetIdx, keyOverride: key }, { sleepFn, timeoutMs: 30000 });
  if (res?.kind === "sheet" && res.loaded?.[sheetIdx]) return { sheets: res.sheets, active: res.loaded[sheetIdx] };
  throw new Error("Could not load sheet");
}

export async function pagesOf(local, _ext, key, _stat, _alive = null, sleepFn = null) {
  const res = await daemonPost("/open", { path: local, keyOverride: key, forcePages: true, page: 1 }, { sleepFn, timeoutMs: 120000 });
  if (res?.kind === "pages" && res.pages > 0) rememberPage(res.key, res.page, res.pages, res.path, res.ext || "png", res.width, res.height);
  return res;
}

// MARK: - Single-Source-of-Truth Preview Loader

const isDaemonHandled = (ext) =>
  FAST_SHEETS.has(ext) || DELIMITED.has(ext) || LEGACY_SHEETS.has(ext) || IMAGES.has(ext) || ext === "pdf" || FAST_DOCS.has(ext) || LEGACY_OFFICE.has(ext);
const FAST_TRY = new Set(["docx", "docm", "pptx", "pptm", "ppsx", "rtf", "doc", "dot", "dotx", "odt", "ppt", "odp", "hwp", "hwpx", "hml"]);

// What to show when the file is not the one `prevKey` names any more, on this machine too (`on` null). Null: could not tell.
export const revalidateRemote = (on, path, prevKey, page = 1, sheetIdx = 0, sleepFn = null) => {
  if (!path) return Promise.resolve(null);
  const k = pKey(on, path), ep = docPreviewEpoch(on, path), seq = (revalSeq.get(k) || 0) + 1;
  revalSeq.set(k, seq);
  return daemonPost("/revalidate", { on: on ?? "", path, prevKey: prevKey || "", page, sheetIdx }, { sleepFn, timeoutMs: waitFor(on) }).then((rv) => {
    if (docPreviewEpoch(on, path) !== ep || revalSeq.get(k) !== seq) return null;
    if (rv?.result?.state === "error") previewCache.delete(k);
    const r = rv?.changed && rv.result?.state === "ready" ? { ...rv.result, _epoch: ep } : null;
    if (r) { if (r.kind === "pages" && r.pages > 0) rememberPage(r.key, r.page, r.pages, r.path, r.ext || "png", r.width, r.height); rememberPreview(on, path, r, ep); return { ...rv, result: r }; }
    return rv;
  }).catch(() => null);
};

export async function loadPreview(source, { alive, update, sleep = null, fresh = false, page = 1 }) {
  try {
    const ext = extension(source.path), ep = fresh ? bumpDocEpoch(source.on, source.path) : docPreviewEpoch(source.on, source.path);
    if (isDaemonHandled(ext)) {
      const reqBase = source.on ? { path: source.path, on: source.on } : { path: source.path };
      const kickSwr = (cur) => { if (!source.on || fresh || !cur?.cached || !cur?.key) return; revalidateRemote(source.on, source.path, cur.key, cur.page || page || 1, cur.sheet || 0, sleep).then((rv) => { if (!alive() || !rv?.changed || rv.result?.state !== "ready" || docPreviewEpoch(source.on, source.path) !== ep) return; update(rv.result.kind === "sheet" ? { ...rv.result, source } : rv.result); }).catch(() => {}); };
      let keyOverride = null;
      if (FAST_TRY.has(ext) && !fresh) {
        const fast = await daemonPost("/fast", reqBase, { sleepFn: sleep, timeoutMs: 8000 }).catch(() => null);
        if (!alive() || docPreviewEpoch(source.on, source.path) !== ep) return;
        if (fast?.state === "ready") {
          const outFast = { ...fast, _epoch: ep };
          if (outFast.kind === "pages" && !outFast.fast) {
            if (outFast.pages > 0) rememberPage(outFast.key, outFast.page, outFast.pages, outFast.path, outFast.ext || "png", outFast.width, outFast.height);
            rememberPreview(source.on, source.path, outFast, ep); pruneCache(); await update(outFast); kickSwr(outFast); return;
          }
          if (outFast.key) keyOverride = outFast.key;
          await update(outFast);
        }
      }
      const openBody = { ...reqBase, sheetIdx: 0, page: Math.max(1, Number(page) || 1), ...(keyOverride ? { keyOverride } : {}), ...(fresh ? { fresh: true } : {}) };
      const res = await daemonPost("/open", openBody, { sleepFn: sleep, timeoutMs: waitFor(source.on) });
      if (!alive() || docPreviewEpoch(source.on, source.path) !== ep) return;
      if (res?.state === "ready") {
        if (res.kind === "pages" && res.pages > 0) rememberPage(res.key, res.page, res.pages, res.path, res.ext || "png", res.width, res.height);
        const out = res.kind === "sheet" ? { ...res, source, _epoch: ep } : { ...res, _epoch: ep };
        rememberPreview(source.on, source.path, out, ep); pruneCache(); await update(out); kickSwr(out); return;
      }
      return await update({ state: "error", message: res?.error || "Preview failed" });
    }

    // Markdown & plain text fallback
    const stat = await statFile(source.on, source.path);
    if (!alive()) return;
    if (!stat || stat.dir) return await update({ state: "error", message: "File not found" });
    const local = await localCopy(source, stat);
    if (!alive()) return;
    if (MARKDOWN.has(ext)) { const text = await readFile(local, "utf8").catch(() => readTextFile(local)); if (alive()) return await update({ state: "ready", kind: "markdown", text: text ?? "", size: stat.size, mtime: stat.mtime }); return; }
    if (DELIMITED.has(ext)) { const text = await readTextFile(local); if (alive() && text !== null) { const sh = parseDelimited(text, baseName(source.path), ext === "tsv" ? "\t" : ","); return await update({ state: "ready", kind: "sheet", sheets: [{ name: sh.name, index: 0 }], loaded: { 0: sh }, sheet: 0, source, local, key: "", ext, size: stat.size, mtime: stat.mtime, lazy: false }); } return; }
    if (stat.size > TEXT_LIMIT) return await update({ state: "error", message: "Too large to show as text" });
    const text = await readTextFile(local);
    if (!alive()) return;
    return await update(text === null || text.includes("\0") ? { state: "error", message: "Binary file — use Open to view externally" } : { state: "ready", kind: "text", text, size: stat.size, mtime: stat.mtime });
  } catch (err) {
    if (err?.code === "cancelled" || !alive()) return;
    await update({ state: "error", message: err?.message || String(err) });
  }
}
