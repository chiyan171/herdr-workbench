// Fast preview engine: <2ms cached HTML + warm Chrome CDP daemon, zero-od PNG probe, PDF/raster/SVG/CSV.
import { createHash } from "crypto"; import * as fsp from "fs/promises"; import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import { appHome, exec, home, window as app } from "herdr";
import { HTML_WIDTH, MAX_BYTES, format, htmlCacheKey, isSafeDiscardDir, pngSizeFromBytes, svgDimensions } from "./preview-core.js";
export * from "./preview-core.js";
const MAX_INLINE_BYTES = 8 * 1024 * 1024 - 1, MAX_INLINE_PIXELS = 40_000_000, INLINE_FORMAT = { png: "png", jpg: "jpeg", jpeg: "jpeg", gif: "gif", webp: "webp", bmp: "bmp", ico: "ico", icns: "icns", tif: "tiff", tiff: "tiff", heic: "heic", heif: "heic", avif: "avif" };
const PROJECT_ROOT = 'base=$(realpath -- "$1") && [ -d "$base" ] || exit 1; root=$base; if wt=$(git -C "$base" rev-parse --show-toplevel 2>/dev/null); then wt=$(realpath -- "$wt") || exit 1; case "$base/" in "${wt%/}/"*) root=$wt ;; esac; fi; [ "$root" != / ] || exit 1; project_file(){ file=$(realpath -- "$1") || return 1; case "$file" in "${root%/}/"*) [ -f "$file" ] ;; *) return 1 ;; esac; }';
const PROJECT_IMAGE = `${PROJECT_ROOT}; project_file "$2" || exit 1; exec 3<"$file" || exit 1; if [ "$(uname)" = Darwin ]; then [ -f /dev/fd/3 ] && [ "$(realpath -- "$file")" = "$file" ] || exit 1; d1=$(stat -L -f '%i %z %m %c' -- /dev/fd/3) && d2=$(stat -L -f '%i %z %m %c' -- "$file") || exit 1; [ "$d1" = "$d2" ] || exit 1; else op=$(realpath -- "/proc/$$/fd/3") && [ -f "/proc/$$/fd/3" ] || exit 1; case "$op" in "\${root%/}/"*) ;; *) exit 1 ;; esac; fi; exec head -c "$3" <&3`;
const FILE_STAMP = 'sys=$(uname); file_stamp(){ [ "$sys" = Darwin ] && stat -L -f "%z %d %i %.9Fm %.9Fc" "$1" || stat -Lc "%s %d %i %y %z" -- "$1"; }';
const sha256 = (s) => createHash("sha256").update(s).digest("hex"), cacheRoot = () => `${appHome()}/data/file-editor-preview`, htmlCacheDir = () => `${cacheRoot()}/html-cache`, daemonStateFile = () => `${cacheRoot()}/html-daemon.json`, asset = (p) => p.slice(appHome().length + 1);
const exists = (p) => (typeof fsp.exists === "function" ? fsp.exists(p) : fsp.access(p).then(() => true)).catch(() => false);
const checked = async (cmd, args, opts, run = exec) => { const r = await run(cmd, args, opts); if (r.code !== 0) throw new Error(r.stderr.trim().split("\n")[0] || `${cmd} failed`); return r.stdout.trim(); };
export async function stamp(p, on, run = exec) {
  const r = await run("sh", ["-c", `${FILE_STAMP}; [ -f "$1" ] || exit 2; file_stamp "$1"`, "preview-stat", p], { on, timeout: 5000 });
  if (r.code === 2) return null;
  const key = r.stdout.trim(), size = Number(key.split(" ")[0]);
  if (r.code !== 0 || !key || !Number.isSafeInteger(size) || size < 0) throw new Error("Could not read file information");
  return { key, size };
}
export async function markdownImageStamps(folder, paths, on) {
  const keys = (await checked("sh", ["-c", `${PROJECT_ROOT}; ${FILE_STAMP}; shift; for p do if project_file "$p" 2>/dev/null && k=$(file_stamp "$file"); then printf '%s\\n' "$k"; else printf '%s\\n' missing; fi; done`, "md-stamps", folder, ...paths], { on, timeout: 5000 })).split("\n");
  if (keys.length !== paths.length) throw new Error("Could not check Markdown images"); return keys;
}
export async function directory(run = exec) { const r = cacheRoot(); await mkdir(r, { recursive: true }); return checked("mktemp", ["-d", `${r}/preview.XXXXXXXX`], { timeout: 3000 }, run); }
export const discard = async (dir) => { if (isSafeDiscardDir(dir, cacheRoot())) await exec("rm", ["-rf", "--", dir], { timeout: 3000 }).catch(() => {}); };
export const removePage = async (file) => { if (file) await exec("rm", ["-f", "--", file], { timeout: 3000 }).catch(() => {}); };
let pruned = false, nodePath = null, daemonBoot = null, cachedDaemon = null;
export const prune = () => { if (pruned) return; pruned = true; exec("find", [cacheRoot(), "-mindepth", "1", "-maxdepth", "1", "-type", "d", "-name", "preview.*", "-mtime", "+1", "-exec", "rm", "-rf", "--", "{}", "+"], { timeout: 3000 }).catch(() => {}); exec("sh", ["-c", 'cd "$1" 2>/dev/null || exit 0; ls -t | tail -n +241 | xargs rm -f -- 2>/dev/null || true', "prune-html", htmlCacheDir()], { timeout: 3000 }).catch(() => {}); };
const pngSize = async (file) => { const sz = pngSizeFromBytes(await readFile(file)); if (!sz) throw new Error("Invalid PNG output"); return sz; };
const stage = async (p, on, info, dst) => {
  if (info.size > MAX_BYTES) throw new Error("This file exceeds the 50 MiB preview limit");
  if (!on) {
    await checked("sh", ["-c", 'head -c "$3" "$1" > "$2"', "preview-copy", p, dst, String(info.size + 1)], { timeout: 10000 });
  } else {
    const cacheDir = `${cacheRoot()}/remote-media`;
    const cKey = sha256(`${on}\0${p}\0${info.key}`).slice(0, 32);
    const cached = `${cacheDir}/${cKey}`;
    if ((await exists(cached)) && (await stamp(cached, null))?.size === info.size) {
      await checked("cp", ["-f", cached, dst], { timeout: 5000 });
      return;
    }
    await mkdir(cacheDir, { recursive: true });
    await checked("sh", ["-c", 'HC=$(command -v hc 2>/dev/null || echo "$HOME/.local/bin/hc"); "$HC" exec --on "$1" --timeout 55 -- head -c "$4" -- "$2" > "$3.tmp" && mv -f "$3.tmp" "$3"', "preview-copy", on, p, cached, String(info.size + 1)], { timeout: 60000 });
    await checked("cp", ["-f", cached, dst], { timeout: 5000 });
  }
  if ((await stamp(dst, null))?.size !== info.size || (await stamp(p, on))?.key !== info.key) throw new Error("The file changed while copying. Try again.");
};
const pdfPage = async (media, req) => { const page = Math.max(1, Math.min(media.pages, req)); if (media.page === page) return media; const prefix = `${media.dir}/page-${page}-${Date.now()}`; await checked("pdftoppm", ["-f", String(page), "-l", String(page), "-scale-to", "1800", "-singlefile", "-png", media.source, prefix]); const file = `${prefix}.png`; return { ...media, page, file, asset: asset(file), ...(await pngSize(file)) }; };
async function raster(src, dir, inlineFmt = null, run = exec) {
  const file = `${dir}/image.png`, first = `${inlineFmt ? inlineFmt + ":" : ""}${src}[0]`, checkPx = (w, h) => { if (inlineFmt && w * h > MAX_INLINE_PIXELS) throw new RangeError("Image too large inline"); };
  if (app()?.platform === "macos") {
    try {
      const o = await checked("sips", ["-g", "pixelWidth", "-g", "pixelHeight", "-g", "format", src], { timeout: 4000 }, run);
      const w = Number(/pixelWidth:\s*(\d+)/.exec(o)?.[1]), h = Number(/pixelHeight:\s*(\d+)/.exec(o)?.[1]), f = /format:\s*(\w+)/.exec(o)?.[1];
      if (w && h && (!inlineFmt || f === inlineFmt)) { checkPx(w, h); await checked("sips", ["-s", "format", "png", ...(Math.max(w, h) > 2400 ? ["-Z", "2400"] : []), src, "--out", file], { timeout: 8000 }, run); const { width: dw, height: dh } = await pngSize(file); return { file, asset: asset(file), width: w, height: h, displayWidth: dw, displayHeight: dh }; }
    } catch (e) { if (e instanceof RangeError) throw e; }
  }
  const lim = inlineFmt ? ["-limit", "memory", "256MiB", "-limit", "map", "256MiB", "-limit", "disk", "0"] : [];
  try {
    const [w, h] = (await checked("magick", ["identify", ...lim, "-ping", "-format", "%w %h", first], { timeout: 4000 }, run)).split(/\s+/).map(Number);
    if (!w || !h) throw new Error("Missing image dimensions"); checkPx(w, h);
    await checked("magick", [...lim, first, "-resize", "2400x2400>", file], { timeout: 8000 }, run);
    const { width: dw, height: dh } = await pngSize(file); return { file, asset: asset(file), width: w, height: h, displayWidth: dw, displayHeight: dh };
  } catch (e) { if (e instanceof RangeError) throw e; throw new Error("This image could not be decoded"); }
}
export async function readMedia(p, on, kind, info, prev, page) {
  if (!info) throw new Error("This file is no longer there");
  if (prev?.key === info.key && prev.kind === kind) return kind === "pdf" && prev.page !== page ? pdfPage(prev, page) : prev;
  const dir = await directory();
  try {
    const src = `${dir}/file.${p.slice(p.lastIndexOf(".") + 1).toLowerCase()}`; await stage(p, on, info, src);
    if (kind === "pdf") { const pages = Number(/^Pages:\s+(\d+)/m.exec(await checked("pdfinfo", [src]).catch(() => { throw new Error("Could not read PDF (needs Poppler)"); }))?.[1]); if (!pages) throw new Error("This PDF has no pages"); return await pdfPage({ dir, source: src, key: info.key, pages, kind }, page); }
    return { ...(await raster(src, dir)), dir, key: info.key, kind };
  } catch (e) { await discard(dir); throw e; }
}
export async function readMarkdownImage(folder, p, on, current, deadline) {
  if (format(p) !== "image") throw new Error("Only raster files can be previewed inline");
  const ext = p.slice(p.lastIndexOf(".") + 1).toLowerCase(), run = (c, a, o) => { const rem = Math.ceil(deadline - performance.now()); if (!current() || rem < 1) throw new Error("Image preview ended"); return exec(c, a, { ...o, timeout: Math.min(rem, o.timeout) }); };
  const dir = await directory(run); let kept = false;
  try {
    if (!current()) return null;
    const src = `${dir}/file.${ext}`, r = await run("sh", ["-c", '[ -n "$1" ] && exec hc exec --on "$1" --timeout 12 -- sh -c "$2" md-img "$3" "$4" "$6" > "$5" || exec sh -c "$2" md-img "$3" "$4" "$6" > "$5"', "md-copy", on ?? "", PROJECT_IMAGE, folder, p, src, String(MAX_INLINE_BYTES + 1)], { timeout: on ? 15000 : 5000 });
    if (r.code !== 0) throw new Error("Image is missing, unreadable, or outside the document's project");
    if (!current() || (await stamp(src, null, run))?.size > MAX_INLINE_BYTES) { if (!current()) return null; throw new Error("This image exceeds the 8 MiB inline preview limit"); }
    const media = await raster(src, dir, INLINE_FORMAT[ext], run); if (!current()) return null;
    await unlink(src); if (!current()) return null; kept = true; return { ...media, dir };
  } finally { if (!kept) await discard(dir); }
}
async function findNode() {
  if (nodePath) return nodePath;
  const r = await exec("sh", ["-c", 'for p in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$1/.volta/bin/node" "$1/.fnm/aliases/default/bin/node" $(ls -d "$1"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1); do [ -x "$p" ] && { printf %s "$p"; exit 0; }; done; exit 1', "find-node", home()], { timeout: 3000 }).catch(() => null);
  nodePath = r?.code === 0 ? r.stdout.trim() : null; if (!nodePath) throw new Error("Node.js not found for HTML preview"); return nodePath;
}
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
  try { const st = JSON.parse(await readFile(daemonStateFile(), "utf8")); if (st?.v !== 3 || !st.port || !st.token) return null; const r = await fetchWithTimeout(`http://127.0.0.1:${st.port}/health`, { headers: { "x-herdr-token": st.token } }, 3000, sleepFn); return r.ok ? st : null; } catch { return null; }
}
const shouldRetryDaemon = (e) => !(e && typeof e.httpStatus === "number" && e.httpStatus !== 401 && e.httpStatus !== 403);
async function ensureDaemon(sleepFn = null, forceRefresh = false) {
  if (!forceRefresh && cachedDaemon?.port && cachedDaemon?.token) return cachedDaemon;
  const live = await readLiveDaemon(sleepFn); if (live) { cachedDaemon = live; return live; }
  if (!daemonBoot) daemonBoot = (async () => {
    const node = await findNode(), sf = daemonStateFile(); await mkdir(cacheRoot(), { recursive: true });
    await exec("sh", ["-c", 'nohup "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 &', "start-html-daemon", node, `${appHome()}/mods/file-editor/html-daemon.mjs`, sf, home()], { timeout: 5000 });
    for (let i = 0; i < 40; i++) { const ok = await readLiveDaemon(sleepFn); if (ok) { cachedDaemon = ok; return ok; } if (sleepFn) await sleepFn(80); else await new Promise((r) => exec("sh", ["-c", "sleep 0.08"], { timeout: 1000 }).then(r, r)); }
    throw new Error("HTML preview daemon failed to start");
  })().finally(() => { daemonBoot = null; });
  return daemonBoot;
}
async function daemonPost(ep, payload, retry = true, sleepFn = null) {
  const st = await ensureDaemon(sleepFn, !retry);
  try {
    const r = await fetchWithTimeout(`http://127.0.0.1:${st.port}${ep}`, { method: "POST", headers: { "Content-Type": "application/json", "x-herdr-token": st.token }, body: JSON.stringify(payload) }, 12000, sleepFn);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const err = new Error(d?.error || `HTML preview HTTP ${r.status}`); err.httpStatus = r.status; throw err; }
    return d;
  } catch (e) {
    if (retry && shouldRetryDaemon(e)) { cachedDaemon = null; await unlink(daemonStateFile()).catch(() => {}); return daemonPost(ep, payload, false, sleepFn); }
    throw e;
  }
}
export async function readTextPreview(kind, p, on, text, opts = {}) {
  if (kind === "svg") { const dir = await directory(); try { const f = `${dir}/image.svg`; await writeFile(f, text); return { dir, asset: asset(f), ...svgDimensions(text) }; } catch (e) { await discard(dir); throw e; } }
  const draft = opts.useDraft ? text : null, info = opts.info ?? (await stamp(p, on).catch(() => null));
  if (!info && draft === null) throw new Error("This file is no longer there");
  const key = htmlCacheKey(sha256, { path: p, on, stampKey: info?.key ?? "", draftHash: draft !== null ? sha256(draft) : "", width: HTML_WIDTH });
  const cache = htmlCacheDir(), imgPath = `${cache}/${key}.jpg`, metaPath = `${cache}/${key}.json`;
  if (!opts.force && (await exists(imgPath)) && (await exists(metaPath))) {
    try { return { dir: null, asset: asset(imgPath), key, ...JSON.parse(await readFile(metaPath, "utf8")) }; } catch {}
  }
  await mkdir(cache, { recursive: true });
  const dim = await daemonPost("/snapshot", { path: p, on: on ?? "", draft, outPath: imgPath, width: HTML_WIDTH }, true, opts.sleep ?? null);
  await writeFile(metaPath, JSON.stringify(dim)).catch(() => {});
  return { dir: null, asset: asset(imgPath), key, ...dim };
}
export async function openBrowser(p, on, sleepFn = null) { return (await daemonPost("/browse", { path: p, on: on ?? "" }, true, sleepFn)).url; }
export async function readLargeText(p, on, limit = 16 * 1024 * 1024) {
  if (!on) {
    const raw = await readFile(p, "utf8");
    const s = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return s.length > limit ? s.slice(0, limit) : s;
  }
  // Stream through local temp file so remote files > 8 MiB never hit Herdr exec() stdout cap
  const tmpDir = `${cacheRoot()}/large-text`;
  const tmp = `${tmpDir}/lt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}.tmp`;
  await mkdir(tmpDir, { recursive: true });
  try {
    const r = await exec("sh", ["-c", 'HC=$(command -v hc 2>/dev/null || echo "$HOME/.local/bin/hc"); "$HC" exec --on "$1" --timeout 20 -- head -c "$3" -- "$2" > "$4"', "remote-large-text", on, p, String(limit), tmp], { timeout: 25000 });
    if (r.code !== 0) throw new Error(r.stderr.trim() || "Could not read remote file");
    const raw = await readFile(tmp, "utf8");
    return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  } finally {
    unlink(tmp).catch(() => {});
  }
}