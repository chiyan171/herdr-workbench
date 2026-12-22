// Fast preview engine: <2ms cached HTML + warm Chrome CDP daemon, zero-od PNG probe, PDF/raster/SVG/CSV.
import { createHash } from "crypto"; import * as fsp from "fs/promises"; import { mkdir, readdir, readFile, rmdir, unlink, writeFile } from "fs/promises";
import { appHome, exec, home, window as app } from "herdr";
import { HTML_WIDTH, MAX_BYTES, format, htmlCacheKey, imageSizeFromBytes, isSafeDiscardDir, pngSizeFromBytes, svgDimensions } from "./preview-core.js";
import { daemonBaseUrl, daemonFetch, findNodeBin, isWinPlatform, normSlash } from "./platform-runtime.js";
export * from "./preview-core.js";
const MAX_INLINE_BYTES = 8 * 1024 * 1024 - 1, MAX_INLINE_PIXELS = 40_000_000, INLINE_FORMAT = { png: "png", jpg: "jpeg", jpeg: "jpeg", gif: "gif", webp: "webp", bmp: "bmp", ico: "ico", icns: "icns", tif: "tiff", tiff: "tiff", heic: "heic", heif: "heic", avif: "avif" };
const NATIVE_FAST_IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const STAMP_TTL_MS = 4000;
const stampCache = new Map();
const imgCacheDir = () => `${cacheRoot()}/img-cache`;
const mermaidCacheDir = () => `${cacheRoot()}/mermaid-cache`;
const PROJECT_ROOT = 'base=$(realpath -- "$1") && [ -d "$base" ] || exit 1; root=$base; if wt=$(git -C "$base" rev-parse --show-toplevel 2>/dev/null); then wt=$(realpath -- "$wt") || exit 1; case "$base/" in "${wt%/}/"*) root=$wt ;; esac; fi; [ "$root" != / ] || exit 1; project_file(){ file=$(realpath -- "$1") || return 1; case "$file" in "${root%/}/"*) [ -f "$file" ] ;; *) return 1 ;; esac; }';
const PROJECT_IMAGE = `${PROJECT_ROOT}; project_file "$2" || exit 1; exec 3<"$file" || exit 1; if [ "$(uname)" = Darwin ]; then [ -f /dev/fd/3 ] && [ "$(realpath -- "$file")" = "$file" ] || exit 1; d1=$(stat -L -f '%i %z %m %c' -- /dev/fd/3) && d2=$(stat -L -f '%i %z %m %c' -- "$file") || exit 1; [ "$d1" = "$d2" ] || exit 1; else op=$(realpath -- "/proc/$$/fd/3") && [ -f "/proc/$$/fd/3" ] || exit 1; case "$op" in "\${root%/}/"*) ;; *) exit 1 ;; esac; fi; exec head -c "$3" <&3`;
const FILE_STAMP = 'sys=$(uname); file_stamp(){ [ "$sys" = Darwin ] && stat -L -f "%z %d %i %.9Fm %.9Fc" "$1" || stat -Lc "%s %d %i %y %z" -- "$1"; }';
const sha256 = (s) => createHash("sha256").update(s).digest("hex"), cacheRoot = () => `${appHome()}/data/file-editor-preview`, htmlCacheDir = () => `${cacheRoot()}/html-cache`, daemonStateFile = () => `${cacheRoot()}/html-daemon.json`, asset = (p) => { const a = normSlash(appHome()).replace(/\/+$/, ""), f = normSlash(p); return f.toLowerCase().startsWith(`${a.toLowerCase()}/`) ? f.slice(a.length + 1) : p.slice(appHome().length + 1); };
const exists = (p) => (typeof fsp.exists === "function" ? fsp.exists(p) : fsp.access(p).then(() => true)).catch(() => false);
const checked = async (cmd, args, opts, run = exec) => { const r = await run(cmd, args, opts); if (r.code !== 0) throw new Error(r.stderr.trim().split("\n")[0] || `${cmd} failed`); return r.stdout.trim(); };
export function invalidateStamp(p, on) {
  stampCache.delete(`${on ?? ""}\0${p}`);
}
export function invalidateRemoteCaches(p, on) {
  invalidateStamp(p, on);
  if (!p) return;
  const ping = async (sf, hdr) => {
    try {
      const st = JSON.parse(await readFile(sf, "utf8"));
      if (!st?.port || !st?.token) return;
      await fetch(`${daemonBaseUrl(st)}/invalidate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", [hdr]: String(st.token) },
        body: JSON.stringify({ path: p, on: on ?? "" }),
      }).catch(() => {});
    } catch {}
  };
  ping(daemonStateFile(), "x-herdr-token");
  ping(`${appHome()}/data/docview/daemon.json`, "x-docview-token");
}
export async function stamp(p, on, run = exec, { fresh = false } = {}) {
  const ck = `${on ?? ""}\0${p}`;
  if (!fresh && run === exec) {
    const hit = stampCache.get(ck);
    if (hit && Date.now() - hit.at < STAMP_TTL_MS) return hit.val;
  }
  if (!on && run === exec && isWinPlatform(app()?.platform)) {
    const res = await daemonPost("/stat", { path: p }, true, null, 5000).catch(() => null);
    if (!res?.ok) throw new Error("Could not read file information");
    if (res.missing) { stampCache.delete(ck); return null; }
    const val = { key: String(res.key), size: Number(res.size) };
    stampCache.delete(ck);
    stampCache.set(ck, { val, at: Date.now() });
    if (stampCache.size > 200) stampCache.delete(stampCache.keys().next().value);
    return val;
  }
  const r = await run("sh", ["-c", `${FILE_STAMP}; [ -f "$1" ] || exit 2; file_stamp "$1"`, "preview-stat", p], { on, timeout: 5000 });
  if (r.code === 2) { if (run === exec) stampCache.delete(ck); return null; }
  const key = r.stdout.trim(), size = Number(key.split(" ")[0]);
  if (r.code !== 0 || !key || !Number.isSafeInteger(size) || size < 0) throw new Error("Could not read file information");
  const val = { key, size };
  if (run === exec) {
    stampCache.delete(ck);
    stampCache.set(ck, { val, at: Date.now() });
    if (stampCache.size > 200) stampCache.delete(stampCache.keys().next().value);
  }
  return val;
}
export async function markdownImageStamps(folder, paths, on) {
  if (!on && isWinPlatform(app()?.platform)) {
    const node = await findNode();
    const out = await checked(node, [`${appHome()}/mods/file-editor/hc-stream.mjs`, "md-stamps", folder, ...paths], { timeout: 5000 });
    const keys = out ? out.split(/\r?\n/) : [];
    if (keys.length !== paths.length) throw new Error("Could not check Markdown images");
    return keys;
  }
  const keys = (await checked("sh", ["-c", `${PROJECT_ROOT}; ${FILE_STAMP}; shift; for p do if project_file "$p" 2>/dev/null && k=$(file_stamp "$file"); then printf '%s\\n' "$k"; else printf '%s\\n' missing; fi; done`, "md-stamps", folder, ...paths], { on, timeout: 5000 })).split("\n");
  if (keys.length !== paths.length) throw new Error("Could not check Markdown images"); return keys;
}
export async function directory(run = exec) {
  const r = cacheRoot();
  await mkdir(r, { recursive: true });
  if (run === exec && isWinPlatform(app()?.platform)) {
    const d = `${r}/preview.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    await mkdir(d, { recursive: true });
    return d;
  }
  return checked("mktemp", ["-d", `${r}/preview.XXXXXXXX`], { timeout: 3000 }, run);
}
export const discard = async (dir) => {
  if (!isSafeDiscardDir(dir, cacheRoot())) return;
  if (isWinPlatform(app()?.platform)) {
    try {
      const ents = await readdir(dir).catch(() => []);
      for (const e of ents) {
        const name = typeof e === "string" ? e : e?.name;
        if (name) await unlink(`${dir}/${name}`).catch(() => {});
      }
      await rmdir(dir).catch(() => {});
    } catch {}
    return;
  }
  await exec("rm", ["-rf", "--", dir], { timeout: 3000 }).catch(() => {});
};
export const removePage = async (file) => {
  if (!file) return;
  if (isWinPlatform(app()?.platform)) { await unlink(file).catch(() => {}); return; }
  await exec("rm", ["-f", "--", file], { timeout: 3000 }).catch(() => {});
};
let pruned = false, nodePath = null, daemonBoot = null, cachedDaemon = null;
export const prune = () => { if (pruned) return; pruned = true; if (isWinPlatform(app()?.platform)) return; exec("find", [cacheRoot(), "-mindepth", "1", "-maxdepth", "1", "-type", "d", "-name", "preview.*", "-mtime", "+1", "-exec", "rm", "-rf", "--", "{}", "+"], { timeout: 3000 }).catch(() => {}); exec("sh", ["-c", 'cd "$1" 2>/dev/null || exit 0; ls -t | tail -n +241 | xargs rm -f -- 2>/dev/null || true', "prune-html", htmlCacheDir()], { timeout: 3000 }).catch(() => {}); exec("sh", ["-c", 'cd "$1" 2>/dev/null || exit 0; ls -t | tail -n +301 | xargs rm -f -- 2>/dev/null || true', "prune-img", imgCacheDir()], { timeout: 3000 }).catch(() => {}); exec("sh", ["-c", 'cd "$1" 2>/dev/null || exit 0; ls -t | tail -n +401 | xargs rm -f -- 2>/dev/null || true', "prune-mermaid", mermaidCacheDir()], { timeout: 3000 }).catch(() => {}); };
const pngSize = async (file) => { const sz = pngSizeFromBytes(await readFile(file)); if (!sz) throw new Error("Invalid PNG output"); return sz; };
const stage = async (p, on, info, dst) => {
  if (info.size > MAX_BYTES) throw new Error("This file exceeds the 50 MiB preview limit");
  if (!on) {
    if (isWinPlatform(app()?.platform)) {
      const buf = await readFile(p);
      if (buf.length > MAX_BYTES) throw new Error("This file exceeds the 50 MiB preview limit");
      await writeFile(dst, buf);
    } else {
      await checked("sh", ["-c", 'head -c "$3" "$1" > "$2"', "preview-copy", p, dst, String(info.size + 1)], { timeout: 10000 });
    }
  } else {
    const cacheDir = `${cacheRoot()}/remote-media`;
    const cKey = sha256(`${on}\0${p}\0${info.key}`).slice(0, 32);
    const cached = `${cacheDir}/${cKey}`;
    if ((await exists(cached)) && (await stamp(cached, null))?.size === info.size) {
      await writeFile(dst, await readFile(cached));
      return;
    }
    await mkdir(cacheDir, { recursive: true });
    if (isWinPlatform(app()?.platform)) {
      const node = await findNode();
      await checked(node, [`${appHome()}/mods/file-editor/hc-stream.mjs`, "get", on, p, cached, String(info.size + 1)], { timeout: 60000 });
    } else {
      await checked("sh", ["-c", 'HC=$(command -v hc 2>/dev/null || echo "$HOME/.local/bin/hc"); "$HC" exec --on "$1" --timeout 55 -- head -c "$4" -- "$2" > "$3.tmp" && mv -f "$3.tmp" "$3"', "preview-copy", on, p, cached, String(info.size + 1)], { timeout: 60000 });
    }
    if ((await stamp(cached, null, exec, { fresh: true }))?.size !== info.size) throw new Error("The file changed while copying. Try again.");
    await writeFile(dst, await readFile(cached));
    return;
  }
  if ((await stamp(dst, null, exec, { fresh: true }))?.size !== info.size || (await stamp(p, on, exec, { fresh: true }))?.key !== info.key) throw new Error("The file changed while copying. Try again.");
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
  const ext = p.slice(p.lastIndexOf(".") + 1).toLowerCase();
  // Zero-subprocess fast path for GPUI-native raster images (PNG/JPG/WebP/GIF <= 2400px):
  // skips mktemp + head + stat x2 + sips x2 (7 spawns -> ~1-3ms local, 1 RTT remote!).
  if (kind === "image" && NATIVE_FAST_IMAGES.has(ext) && info.size > 0 && info.size <= MAX_BYTES) {
    const cKey = sha256(`${on ?? ""}\0${p}\0${info.key}`).slice(0, 32);
    const cacheDir = imgCacheDir();
    const cachedFile = `${cacheDir}/${cKey}.${ext}`;
    const cachedMeta = `${cacheDir}/${cKey}.json`;
    if ((await exists(cachedFile)) && (await exists(cachedMeta))) {
      try {
        const m = JSON.parse(await readFile(cachedMeta, "utf8"));
        if (m?.width > 0 && m?.height > 0) {
          return { dir: null, asset: asset(cachedFile), width: m.width, height: m.height, displayWidth: m.width, displayHeight: m.height, key: info.key, kind };
        }
      } catch {}
    }
    try {
      let buf = null;
      if (!on) {
        buf = await readFile(p);
      } else {
        const rmDir = `${cacheRoot()}/remote-media`;
        const rmFile = `${rmDir}/${cKey}`;
        if (!(await exists(rmFile)) || (await stamp(rmFile, null, exec, { fresh: true }))?.size !== info.size) {
          await mkdir(rmDir, { recursive: true });
          if (isWinPlatform(app()?.platform)) {
            const node = await findNode();
            await checked(node, [`${appHome()}/mods/file-editor/hc-stream.mjs`, "get", on, p, rmFile, String(info.size + 1)], { timeout: 60000 });
          } else {
            await checked("sh", ["-c", 'HC=$(command -v hc 2>/dev/null || echo "$HOME/.local/bin/hc"); "$HC" exec --on "$1" --timeout 55 -- head -c "$4" -- "$2" > "$3.tmp" && mv -f "$3.tmp" "$3"', "preview-copy", on, p, rmFile, String(info.size + 1)], { timeout: 60000 });
          }
        }
        buf = await readFile(rmFile);
      }
      if (buf && buf.length === info.size) {
        const sz = imageSizeFromBytes(buf, ext);
        if (sz && sz.width > 0 && sz.height > 0 && Math.max(sz.width, sz.height) <= 2400) {
          await mkdir(cacheDir, { recursive: true });
          await writeFile(cachedFile, buf);
          await writeFile(cachedMeta, JSON.stringify(sz)).catch(() => {});
          return { dir: null, asset: asset(cachedFile), width: sz.width, height: sz.height, displayWidth: sz.width, displayHeight: sz.height, key: info.key, kind };
        }
      }
    } catch {}
  }
  const dir = await directory();
  try {
    const src = `${dir}/file.${ext}`; await stage(p, on, info, src);
    if (kind === "pdf") { const pages = Number(/^Pages:\s+(\d+)/m.exec(await checked("pdfinfo", [src]).catch(() => { throw new Error("Could not read PDF (needs Poppler)"); }))?.[1]); if (!pages) throw new Error("This PDF has no pages"); return await pdfPage({ dir, source: src, key: info.key, pages, kind }, page); }
    return { ...(await raster(src, dir)), dir, key: info.key, kind };
  } catch (e) { await discard(dir); throw e; }
}
export async function readMarkdownImage(folder, p, on, current, deadline, stampKey = null) {
  if (format(p) !== "image") throw new Error("Only raster files can be previewed inline");
  const ext = p.slice(p.lastIndexOf(".") + 1).toLowerCase(), run = (c, a, o) => { const rem = Math.ceil(deadline - performance.now()); if (!current() || rem < 1) throw new Error("Image preview ended"); return exec(c, a, { ...o, timeout: Math.min(rem, o.timeout) }); };
  const cKey = stampKey && stampKey !== "missing" ? sha256(`md\0${on ?? ""}\0${folder}\0${p}\0${stampKey}`).slice(0, 32) : null;
  if (cKey) {
    const cDir = imgCacheDir(), cMeta = `${cDir}/${cKey}.json`;
    if (await exists(cMeta)) {
      try {
        const m = JSON.parse(await readFile(cMeta, "utf8"));
        if (m?.file && m?.width > 0 && (await exists(m.file))) {
          return { dir: null, file: m.file, asset: asset(m.file), width: m.width, height: m.height, displayWidth: m.displayWidth || m.width, displayHeight: m.displayHeight || m.height };
        }
      } catch {}
    }
  }
  const dir = await directory(run); let kept = false;
  try {
    if (!current()) return null;
    const src = `${dir}/file.${ext}`;
    const r = isWinPlatform(app()?.platform)
      ? await run(await findNode(), [`${appHome()}/mods/file-editor/hc-stream.mjs`, "md-img", on ?? "", folder, p, src, String(MAX_INLINE_BYTES + 1)], { timeout: on ? 15000 : 5000 })
      : await run("sh", ["-c", '[ -n "$1" ] && exec hc exec --on "$1" --timeout 12 -- sh -c "$2" md-img "$3" "$4" "$6" > "$5" || exec sh -c "$2" md-img "$3" "$4" "$6" > "$5"', "md-copy", on ?? "", PROJECT_IMAGE, folder, p, src, String(MAX_INLINE_BYTES + 1)], { timeout: on ? 15000 : 5000 });
    if (r.code !== 0) throw new Error("Image is missing, unreadable, or outside the document's project");
    const szBuf = NATIVE_FAST_IMAGES.has(ext) ? await readFile(src).catch(() => null) : null;
    if (!current()) return null;
    if (szBuf && szBuf.length > MAX_INLINE_BYTES) throw new Error("This image exceeds the 8 MiB inline preview limit");
    if (!szBuf && (await stamp(src, null, run))?.size > MAX_INLINE_BYTES) { if (!current()) return null; throw new Error("This image exceeds the 8 MiB inline preview limit"); }
    if (szBuf) {
      const dim = imageSizeFromBytes(szBuf, ext);
      if (dim && dim.width > 0 && dim.height > 0 && dim.width * dim.height <= MAX_INLINE_PIXELS && Math.max(dim.width, dim.height) <= 2400) {
        if (cKey) {
          const cDir = imgCacheDir(), cFile = `${cDir}/${cKey}.${ext}`;
          await mkdir(cDir, { recursive: true });
          await writeFile(cFile, szBuf);
          await writeFile(`${cDir}/${cKey}.json`, JSON.stringify({ file: cFile, width: dim.width, height: dim.height, displayWidth: dim.width, displayHeight: dim.height })).catch(() => {});
          return { dir: null, file: cFile, asset: asset(cFile), width: dim.width, height: dim.height, displayWidth: dim.width, displayHeight: dim.height };
        }
        kept = true;
        return { dir, file: src, asset: asset(src), width: dim.width, height: dim.height, displayWidth: dim.width, displayHeight: dim.height };
      }
    }
    const media = await raster(src, dir, INLINE_FORMAT[ext], run); if (!current()) return null;
    await unlink(src); if (!current()) return null;
    if (cKey) {
      const cDir = imgCacheDir(), cFile = `${cDir}/${cKey}.png`;
      await mkdir(cDir, { recursive: true });
      const pngBytes = await readFile(media.file).catch(() => null);
      if (pngBytes) {
        await writeFile(cFile, pngBytes);
        await writeFile(`${cDir}/${cKey}.json`, JSON.stringify({ file: cFile, width: media.width, height: media.height, displayWidth: media.displayWidth, displayHeight: media.displayHeight })).catch(() => {});
        return { dir: null, file: cFile, asset: asset(cFile), width: media.width, height: media.height, displayWidth: media.displayWidth, displayHeight: media.displayHeight };
      }
    }
    kept = true; return { ...media, dir };
  } finally { if (!kept) await discard(dir); }
}
async function findNode() {
  if (nodePath) return nodePath;
  nodePath = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });
  if (!nodePath) throw new Error("Node.js not found for HTML preview");
  return nodePath;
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
const htmlRpcOpts = (sleepFn, timeoutMs) => ({ timeoutMs, sleepFn, exec, home: home(), appHome: appHome(), platform: app()?.platform });
async function readLiveDaemon(sleepFn = null) {
  try { const st = JSON.parse(await readFile(daemonStateFile(), "utf8")); if (st?.v !== 3 || !st.port || !st.token) return null; const r = await daemonFetch(st, "/health", { headers: { "x-herdr-token": st.token } }, htmlRpcOpts(sleepFn, 3000)); return r.ok ? st : null; } catch { return null; }
}
const shouldRetryDaemon = (e, ep = "") => !(e && typeof e.httpStatus === "number" && e.httpStatus !== 401 && e.httpStatus !== 403 && !(ep === "/mermaid" && e.httpStatus === 404));
async function ensureDaemon(sleepFn = null, forceRefresh = false) {
  if (!forceRefresh && cachedDaemon?.port && cachedDaemon?.token) return cachedDaemon;
  const live = await readLiveDaemon(sleepFn); if (live) { cachedDaemon = live; return live; }
  if (!daemonBoot) daemonBoot = (async () => {
    const node = await findNode(), sf = daemonStateFile(), root = cacheRoot(); await mkdir(root, { recursive: true });
    if (isWinPlatform(app()?.platform)) {
      const boot = await exec(node, [`${appHome()}/mods/file-editor/html-daemon.mjs`, sf, home(), root, "--detach"], { timeout: 5000 });
      if (boot.code !== 0) throw new Error(boot.stderr || "HTML preview daemon launch failed");
    } else {
      await exec("sh", ["-c", 'LOCK="$5/html-daemon.lock"; if ! mkdir "$LOCK" 2>/dev/null; then [ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ] && rmdir "$LOCK" 2>/dev/null && mkdir "$LOCK" 2>/dev/null || exit 0; fi; trap \'rmdir "$LOCK" 2>/dev/null || true\' EXIT; nohup "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 & sleep 0.1', "start-html-daemon", node, `${appHome()}/mods/file-editor/html-daemon.mjs`, sf, home(), root], { timeout: 5000 });
    }
    for (let i = 0; i < 60; i++) {
      const ok = await readLiveDaemon(sleepFn);
      if (ok) { cachedDaemon = ok; return ok; }
      if (sleepFn) await sleepFn(20);
      else if (isWinPlatform(app()?.platform)) await exec(node, ["-e", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20)"], { timeout: 1000 }).catch(() => {});
      else await new Promise((r) => exec("sh", ["-c", "sleep 0.02"], { timeout: 1000 }).then(r, r));
    }
    throw new Error("HTML preview daemon failed to start");
  })().finally(() => { daemonBoot = null; });
  return daemonBoot;
}
async function daemonPost(ep, payload, retry = true, sleepFn = null, timeoutMs = 12000) {
  const st = await ensureDaemon(sleepFn, !retry);
  try {
    const r = await daemonFetch(st, ep, { method: "POST", headers: { "Content-Type": "application/json", "x-herdr-token": st.token }, body: JSON.stringify(payload) }, htmlRpcOpts(sleepFn, timeoutMs));
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const err = new Error(d?.error || `HTML preview HTTP ${r.status}`); err.httpStatus = r.status; throw err; }
    return d;
  } catch (e) {
    if (retry && shouldRetryDaemon(e, ep)) { cachedDaemon = null; await unlink(daemonStateFile()).catch(() => {}); return daemonPost(ep, payload, false, sleepFn, timeoutMs); }
    throw e;
  }
}
export async function renderMermaidDiagram(code, { dark = false, key = "", sleepFn = null, force = false } = {}) {
  const normCode = String(code ?? "").replace(/\r\n?/g, "\n");
  const isDark = Boolean(dark);
  const hash = sha256(`v1\0${isDark ? "1" : "0"}\0${normCode}`).slice(0, 32);
  const cache = mermaidCacheDir();
  const pngPath = `${cache}/${hash}.png`;
  const metaPath = `${cache}/${hash}.json`;
  if (!force && (await exists(pngPath)) && (await exists(metaPath))) {
    try {
      const m = JSON.parse(await readFile(metaPath, "utf8"));
      if (m?.width > 0 && m?.height > 0 && m?.displayWidth > 0 && m?.displayHeight > 0) {
        return {
          ok: true,
          file: pngPath,
          asset: asset(pngPath),
          width: m.width,
          height: m.height,
          displayWidth: m.displayWidth,
          displayHeight: m.displayHeight,
          cached: true,
        };
      }
    } catch {}
  }
  const res = await daemonPost("/mermaid", { code: normCode, dark: isDark, key: key || hash }, true, sleepFn, 20000);
  if (!res?.ok || !res.file) {
    return {
      ok: false,
      syntaxError: Boolean(res?.syntaxError),
      error: String(res?.error || "Mermaid render failed"),
    };
  }
  return {
    ok: true,
    file: res.file,
    asset: asset(res.file),
    width: res.width,
    height: res.height,
    displayWidth: res.displayWidth,
    displayHeight: res.displayHeight,
    cached: Boolean(res.cached),
  };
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
export async function openBrowserMeta(p, on, sleepFn = null, { fresh = false } = {}) {
  return daemonPost("/browse", { path: p, on: on ?? "", ...(fresh ? { fresh: true } : {}) }, true, sleepFn);
}
export async function revalidateRemoteHtml(p, on, prevSha, sid = "", sleepFn = null) {
  if (typeof sid === "function") { sleepFn = sid; sid = ""; }
  if (!p || !on) return { ok: false, changed: false, sha: prevSha || "" };
  return daemonPost("/revalidate", { path: p, on, prevSha: prevSha || "", sid: sid || "" }, false, sleepFn)
    .catch(() => ({ ok: false, changed: false, sha: prevSha || "" }));
}
export async function waitRemoteReval(sid, sleepFn = null, timeoutMs = 10000) {
  if (!sid) return { ok: false, changed: false, closed: true };
  return daemonPost("/wait-reval", { sid, timeoutMs }, false, sleepFn, timeoutMs + 3000)
    .catch(() => ({ ok: false, changed: false, closed: true }));
}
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
    const r = isWinPlatform(app()?.platform)
      ? await exec(await findNode(), [`${appHome()}/mods/file-editor/hc-stream.mjs`, "get", on, p, tmp, String(limit)], { timeout: 25000 })
      : await exec("sh", ["-c", 'HC=$(command -v hc 2>/dev/null || echo "$HOME/.local/bin/hc"); "$HC" exec --on "$1" --timeout 20 -- head -c "$3" -- "$2" > "$4"', "remote-large-text", on, p, String(limit), tmp], { timeout: 25000 });
    if (r.code !== 0) throw new Error(r.stderr.trim() || "Could not read remote file");
    const raw = await readFile(tmp, "utf8");
    return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  } finally {
    unlink(tmp).catch(() => {});
  }
}