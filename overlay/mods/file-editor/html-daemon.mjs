// Warm persistent headless Chrome CDP + loopback server for instant HTML snapshots and Open in Browser.
import http from "http"; import fs from "fs"; import path from "path"; import os from "os"; import zlib from "zlib";
import { createHash, randomBytes } from "crypto"; import { execFile, execFileSync, spawn, spawnSync } from "child_process"; import { promisify } from "util"; import { fileURLToPath, pathToFileURL } from "url";
const shaOf = (buf) => createHash("sha256").update(buf || Buffer.alloc(0)).digest("hex").slice(0, 16);
import { HTML_WIDTH, MAX_BYTES, buildHtmlCsp, clampHtmlHeight, pngSizeFromBytes, resolveProjectPath } from "./preview-core.js";
const MERMAID_VENDOR_GZ = path.join(path.dirname(fileURLToPath(import.meta.url)), "vendor", "mermaid.min.js.gz");
const MERMAID_RENDER_VERSION = "v3";
const MERMAID_MAX_CODE_BYTES = 200_000;
const MERMAID_MAX_DIM = 4096;
let mermaidVendorBuf = null;
function loadMermaidVendorJs() {
  if (mermaidVendorBuf) return mermaidVendorBuf;
  if (!fs.existsSync(MERMAID_VENDOR_GZ)) throw new Error("Missing offline vendor/mermaid.min.js.gz");
  mermaidVendorBuf = zlib.gunzipSync(fs.readFileSync(MERMAID_VENDOR_GZ));
  return mermaidVendorBuf;
}
function buildMermaidHostHtml(mmdTok) {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    overflow: hidden;
    background: #ffffff;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Segoe UI", sans-serif;
  }
  #stage {
    display: inline-block;
    padding: 20px;
    box-sizing: border-box;
    transform-origin: top left;
  }
  #stage svg {
    display: block;
    max-width: none !important;
  }
  .cluster-label foreignObject > div,
  .cluster-label span,
  .cluster-label p {
    max-width: 680px !important;
    white-space: nowrap !important;
  }
</style>
<script src="/vendor/mermaid.min.js?__herdr_mmd=${mmdTok}"></script>
</head>
<body>
<div id="stage"></div>
<script>
(() => {
  const FONT = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Segoe UI", sans-serif';
  let curDark = null;
  let seq = 0;
  function initTheme(dark) {
    if (curDark === dark) return;
    curDark = dark;
    const themeVariables = dark ? {
      background: "#18181b",
      primaryColor: "#27272a",
      primaryTextColor: "#f4f4f5",
      primaryBorderColor: "#52525b",
      secondaryColor: "#1f2937",
      secondaryTextColor: "#e4e4e7",
      secondaryBorderColor: "#4b5563",
      tertiaryColor: "#1e1b4b",
      tertiaryTextColor: "#e4e4e7",
      tertiaryBorderColor: "#4338ca",
      lineColor: "#a1a1aa",
      textColor: "#f4f4f5",
      mainBkg: "#27272a",
      nodeBorder: "#52525b",
      clusterBkg: "#202026",
      clusterBorder: "#3f3f46",
      titleColor: "#f4f4f5",
      edgeLabelBackground: "#18181b",
      fontFamily: FONT,
      fontSize: "14px",
    } : {
      background: "#ffffff",
      primaryColor: "#f8fafc",
      primaryTextColor: "#0f172a",
      primaryBorderColor: "#94a3b8",
      secondaryColor: "#f1f5f9",
      secondaryTextColor: "#0f172a",
      secondaryBorderColor: "#cbd5e1",
      tertiaryColor: "#eef2ff",
      tertiaryTextColor: "#1e293b",
      tertiaryBorderColor: "#a5b4fc",
      lineColor: "#475569",
      textColor: "#0f172a",
      mainBkg: "#f8fafc",
      nodeBorder: "#94a3b8",
      clusterBkg: "#f8fafc",
      clusterBorder: "#cbd5e1",
      titleColor: "#0f172a",
      edgeLabelBackground: "#ffffff",
      fontFamily: FONT,
      fontSize: "14px",
    };
    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: dark ? "dark" : "default",
      themeVariables,
      fontFamily: FONT,
      flowchart: {
        htmlLabels: true,
        useMaxWidth: false,
        wrappingWidth: 460,
        padding: 18,
        nodeSpacing: 48,
        rankSpacing: 58,
        subGraphTitleMargin: { top: 10, bottom: 18 },
      },
      sequence: { useMaxWidth: false },
      er: { useMaxWidth: false },
      class: { useMaxWidth: false },
      gantt: { useMaxWidth: false },
      state: { useMaxWidth: false },
      journey: { useMaxWidth: false },
    });
  }
  function cleanupStrays(stage) {
    for (const el of Array.from(document.body.children)) {
      if (el !== stage) el.remove();
    }
  }
  window.__renderMermaid = async function(code, dark) {
    const stage = document.getElementById("stage");
    stage.style.transform = "";
    stage.innerHTML = "";
    cleanupStrays(stage);
    const bg = dark ? "#18181b" : "#ffffff";
    document.documentElement.style.background = bg;
    document.body.style.background = bg;
    if (!window.mermaid || typeof window.mermaid.render !== "function") {
      return { ok: false, syntaxError: false, error: "Mermaid runtime failed to initialize" };
    }
    try {
      initTheme(Boolean(dark));
      const id = "mmd_" + (++seq);
      const rendered = await window.mermaid.render(id, String(code || ""));
      stage.innerHTML = rendered.svg || "";
      cleanupStrays(stage);
      if (document.fonts && document.fonts.ready) {
        try { await document.fonts.ready; } catch {}
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const svgEl = stage.querySelector("svg");
      if (!svgEl) {
        return { ok: false, syntaxError: true, error: "Mermaid produced no SVG output" };
      }
      const svgRect = svgEl.getBoundingClientRect();
      let vbW = 0, vbH = 0;
      const vb = svgEl.getAttribute("viewBox");
      if (vb) {
        const parts = vb.trim().split(/[\\s,]+/).map(Number);
        if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
          vbW = parts[2];
          vbH = parts[3];
        }
      }
      const stageRect = stage.getBoundingClientRect();
      const rawW = Math.ceil(Math.max(stageRect.width || 0, (svgRect.width || 0) + 40, vbW > 0 ? vbW + 40 : 0));
      const rawH = Math.ceil(Math.max(stageRect.height || 0, (svgRect.height || 0) + 40, vbH > 0 ? vbH + 40 : 0));
      let displayWidth = Math.max(40, rawW);
      let displayHeight = Math.max(40, rawH);
      const MAX_DIM = ${MERMAID_MAX_DIM};
      if (displayWidth > MAX_DIM || displayHeight > MAX_DIM) {
        const sc = Math.min(MAX_DIM / displayWidth, MAX_DIM / displayHeight);
        stage.style.transform = "scale(" + sc + ")";
        displayWidth = Math.max(40, Math.round(displayWidth * sc));
        displayHeight = Math.max(40, Math.round(displayHeight * sc));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }
      return { ok: true, displayWidth, displayHeight };
    } catch (err) {
      stage.innerHTML = "";
      cleanupStrays(stage);
      const msg = String((err && (err.str || err.message)) || err || "Mermaid syntax error");
      return { ok: false, syntaxError: true, error: msg };
    }
  };
})();
</script>
</body>
</html>`;
}
const execFileAsync = promisify(execFile);
const HC_BIN = (() => {
  if (process.env.HERDR_HC_BIN && fs.existsSync(process.env.HERDR_HC_BIN)) return process.env.HERDR_HC_BIN;
  try {
    const appHome = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const rt = JSON.parse(fs.readFileSync(path.join(appHome, "data", "herdr-workbench", "runtime-env.json"), "utf8"));
    if (typeof rt?.hc === "string" && rt.hc && fs.existsSync(rt.hc)) return rt.hc;
  } catch {}
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const cands = process.platform === "win32"
    ? [path.join(localApp, "Programs", "herdr-core", "hc.exe"), path.join(os.homedir(), ".local", "bin", "hc.exe")]
    : [path.join(os.homedir(), ".local/bin/hc"), "/opt/homebrew/bin/hc", "/usr/local/bin/hc"];
  return cands.find((p) => fs.existsSync(p)) || (process.platform === "win32" ? "hc.exe" : "hc");
})();
const REMOTE_LIMIT = 8 * 1024 * 1024 - 1, READ_REMOTE = 'root=$(realpath -- "$1") && file=$(realpath -- "$2") || exit 1; case "$file" in "${root%/}/"*) ;; *) exit 1 ;; esac; [ -f "$file" ] && head -c "$3" "$file"';
const READ_REMOTE_GZ = 'root=$(realpath -- "$1") && file=$(realpath -- "$2") || exit 1; case "$file" in "${root%/}/"*) ;; *) exit 1 ;; esac; [ -f "$file" ] || exit 1; if [ "$4" = "1" ] && command -v gzip >/dev/null 2>&1; then printf "G\\0"; head -c "$3" "$file" | gzip -1 -c; else printf "R\\0"; head -c "$3" "$file"; fi';
const REMOTE_META_AND_BODY = 'f=$(realpath -- "$1" 2>/dev/null || printf %s "$1"); d=$(dirname -- "$f"); r=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null || true); case "$d" in "$r"|"$r"/*) ;; *) r="$d" ;; esac; printf "%s\\0%s\\0---HERDR-BODY---\\0" "$f" "$r"; [ "$2" = "1" ] && [ -f "$f" ] && head -c "$3" "$f"';
const REMOTE_META_AND_BODY_GZ = 'f=$(realpath -- "$1" 2>/dev/null || printf %s "$1"); d=$(dirname -- "$f"); r=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null || true); case "$d" in "$r"|"$r"/*) ;; *) r="$d" ;; esac; printf "%s\\0%s\\0---HERDR-BODY---\\0" "$f" "$r"; if [ "$2" = "1" ] && [ -f "$f" ]; then if command -v gzip >/dev/null 2>&1; then printf "G\\0"; head -c "$3" "$f" | gzip -1 -c; else printf "R\\0"; head -c "$3" "$f"; fi; fi';
// 1-RTT batched revalidation script: resolves realpath+root, hashes up to 32 frozen sub-assets, and returns main HTML body.
// Args: $1=filePath $2=limitPlusOne $3..=tracked asset absolute paths
const REMOTE_REVALIDATE_GZ = `f=$(realpath -- "$1" 2>/dev/null) || exit 1
[ -f "$f" ] || exit 1
d=$(dirname -- "$f")
r=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null || true)
case "$d" in "$r"|"$r"/*) ;; *) r="$d" ;; esac
lim=$2; shift 2
hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum -- "$1" 2>/dev/null | cut -c1-16
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -- "$1" 2>/dev/null | cut -c1-16
  else openssl dgst -sha256 -- "$1" 2>/dev/null | awk '{print substr($NF,1,16)}'
  fi
}
printf '%s\\0%s\\0' "$f" "$r"
for ap do
  af=$(realpath -- "$ap" 2>/dev/null || true)
  case "$af" in "\${r%/}/"*) [ -f "$af" ] && h=$(hash_file "$af") || h="MISSING" ;; *) h="MISSING" ;; esac
  printf '%s\\0' "\${h:-MISSING}"
done
printf '%s\\0' "---HERDR-BODY---"
if command -v gzip >/dev/null 2>&1; then printf "G\\0"; head -c "$lim" "$f" | gzip -1 -c; else printf "R\\0"; head -c "$lim" "$f"; fi`;
const MIME = { ".html": "text/html", ".htm": "text/html", ".css": "text/css", ".js": "application/javascript", ".mjs": "application/javascript", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf" };
const GZIP_EXTS = new Set([".html", ".htm", ".css", ".js", ".mjs", ".json", ".svg", ".xml", ".txt", ".map"]);
const MAX_TRACKED_ASSETS = 32;
const REMOTE_ASSET_TTL_MS = 60000, REMOTE_ASSET_MAX = 256;
function decodeTaggedPayload(buf) {
  if (!buf || buf.length < 2 || buf[1] !== 0) return buf;
  if (buf[0] === 0x47) return zlib.gunzipSync(buf.subarray(2)); // 'G\0' + gzip
  if (buf[0] === 0x52) return buf.subarray(2); // 'R\0' + raw
  return buf;
}
export function createSerialQueue() { let t = Promise.resolve(); return (fn) => { const p = t.then(fn, fn); t = p.catch(() => {}); return p; }; }
async function listenLoopback(srv) {
  const tryBind = (s, p, h) => new Promise((resolve) => {
    const onErr = () => { s.removeListener("listening", onOk); resolve(false); };
    const onOk = () => { s.removeListener("error", onErr); resolve(true); };
    s.once("error", onErr);
    s.once("listening", onOk);
    s.listen(p, h);
  });
  if (process.platform === "win32") {
    for (let i = 0; i < 24; i++) {
      const cand = 28000 + Math.floor(Math.random() * 19000);
      if (await tryBind(srv, cand, "::1")) {
        let compat = null;
        const reqFn = srv.listeners("request")[0];
        if (reqFn) {
          const s4 = http.createServer(reqFn);
          if (await tryBind(s4, srv.address().port, "127.0.0.1")) compat = s4;
        }
        return { host: "[::1]", closeCompat: () => { try { compat?.close(); } catch {} } };
      }
    }
    for (let i = 0; i < 24; i++) {
      const cand = 28000 + Math.floor(Math.random() * 19000);
      if (await tryBind(srv, cand, "127.0.0.1")) return { host: "127.0.0.1", closeCompat: () => {} };
    }
  }
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { host: "127.0.0.1", closeCompat: () => {} };
}
async function pickFreeCdpPort() {
  if (process.platform !== "win32") return 0;
  for (let i = 0; i < 24; i++) {
    const cand = 28000 + Math.floor(Math.random() * 19000);
    const probe = http.createServer();
    const ok = await new Promise((resolve) => {
      probe.once("error", () => resolve(false));
      probe.listen(cand, "127.0.0.1", () => probe.close(() => resolve(true)));
    });
    if (ok) return cand;
  }
  return 0;
}
export function findChrome(homeDir) {
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const winCands = [
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localApp, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(localApp, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(localApp, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    ];
    for (const p of winCands) if (fs.existsSync(p)) return p;
    for (const d of String(process.env.PATH || "").split(";").filter(Boolean)) {
      for (const exe of ["chrome.exe", "msedge.exe", "brave.exe"]) {
        const p = path.join(d, exe);
        if (fs.existsSync(p)) return p;
      }
    }
    throw new Error("Install Microsoft Edge or Chrome for HTML previews");
  }
  for (const d of ["/Applications", path.join(homeDir, "Applications")]) for (const n of ["Google Chrome", "Chromium", "Brave Browser", "Microsoft Edge"]) { const p = path.join(d, `${n}.app/Contents/MacOS/${n}`); if (fs.existsSync(p)) return p; }
  for (const n of ["google-chrome", "chromium", "chromium-browser", "msedge"]) { try { const p = execFileSync("which", [n], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim(); if (p) return p; } catch {} }
  throw new Error("Install Chrome or Chromium for HTML previews");
}
export async function createHtmlDaemon({ stateFile, homeDir = os.homedir(), idleMs = 600000, execRemote = null, cacheRoot = null }) {
  const token = randomBytes(24).toString("hex"), mermaidTok = randomBytes(16).toString("hex"), sessions = new Map(), serial = createSerialQueue();
  const effectiveCacheRoot = cacheRoot || (stateFile ? path.dirname(stateFile) : path.join(os.tmpdir(), "herdr-file-editor-preview"));
  const mermaidCacheDir = path.join(effectiveCacheRoot, "mermaid-cache");
  const rootCache = new Map(), realCache = new Map(), remoteAssetCache = new Map(), inFlight = new Map();
  const rootEpoch = new Map(), pathEpoch = new Map(), rootBumpSeq = new Map(), knownFileDeps = new Map();
  const rawPathRevalSeq = new Map(), realFileRevalSeq = new Map(), extPathBumpSeq = new Map(), extRootBumpSeq = new Map();
  let globalRootSeq = 0, globalExtRootSeq = 0, globalExtPathSeq = 0, globalRevalSeq = 0;
  const getRootEpoch = (machine, root) => rootEpoch.get(`${machine}\0${root}`) || 0;
  const getRootBumpSeq = (machine, root) => rootBumpSeq.get(`${machine}\0${root}`) || 0;
  const getExtRootBumpSeq = (machine, root) => extRootBumpSeq.get(`${machine}\0${root}`) || 0;
  const bumpRootEpoch = (machine, root, { external = false, opSeq = 0 } = {}) => {
    const k = `${machine}\0${root}`;
    const next = (rootEpoch.get(k) || 0) + 1;
    rootEpoch.set(k, next);
    const effSeq = opSeq > 0 ? opSeq : ++globalRevalSeq;
    rootBumpSeq.set(k, Math.max(rootBumpSeq.get(k) || 0, effSeq));
    if (external) extRootBumpSeq.set(k, ++globalExtRootSeq);
    const prefix = `${machine}\0${root}\0`;
    for (const ck of [...remoteAssetCache.keys()]) {
      if (ck.startsWith(prefix)) remoteAssetCache.delete(ck);
    }
    return next;
  };
  const getPathEpoch = (machine, filePath) => pathEpoch.get(`${machine}\0${filePath}`) || 0;
  const getExtPathBumpSeq = (machine, filePath) => extPathBumpSeq.get(`${machine}\0${filePath}`) || 0;
  const bumpPathEpoch = (machine, filePath, { external = false } = {}) => {
    const k = `${machine}\0${filePath}`;
    const next = (pathEpoch.get(k) || 0) + 1;
    pathEpoch.set(k, next);
    if (external) extPathBumpSeq.set(k, ++globalExtPathSeq);
    return next;
  };
  function dedupe(k, fn) {
    if (!inFlight.has(k)) {
      const p = Promise.resolve().then(fn).finally(() => { if (inFlight.get(k) === p) inFlight.delete(k); });
      inFlight.set(k, p);
    }
    return inFlight.get(k);
  }
  const runRemoteExec = (args, opts) => (
    typeof execRemote === "function"
      ? execRemote(args, opts)
      : execFileAsync(HC_BIN, args, { windowsHide: true, ...opts })
  );
  async function resolveRemoteRealpath(filePath, machine) {
    const k = `${machine}\0${filePath}`;
    const pEp = getPathEpoch(machine, filePath);
    const hit = realCache.get(k);
    if (hit && Date.now() - hit.at < 30000) return hit.val;
    try {
      const { stdout } = await runRemoteExec(["exec", "--on", machine, "--timeout", "4", "--", "realpath", "--", filePath], { encoding: "utf8", timeout: 5000 });
      const val = String(stdout ?? "").trim() || filePath;
      if (getPathEpoch(machine, filePath) === pEp) {
        realCache.set(k, { val, at: Date.now() });
        if (realCache.size > 200) realCache.delete(realCache.keys().next().value);
      }
      return val;
    } catch { return filePath; }
  }
  async function projectRoot(filePath, machine) {
    const dir = machine ? path.posix.dirname(filePath) : path.dirname(fs.realpathSync(filePath)), k = `${machine}\0${dir}`;
    if (rootCache.has(k)) return rootCache.get(k);
    let root = dir;
    try {
      const { stdout } = machine
        ? await runRemoteExec(["exec", "--on", machine, "--timeout", "4", "--", "git", "-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 5000 })
        : await execFileAsync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 5000, windowsHide: true });
      const out = String(stdout ?? "").trim();
      if (out) {
        const normOut = process.platform === "win32" && !machine ? path.resolve(out) : out;
        const cmpDir = process.platform === "win32" && !machine ? dir.replace(/\\/g, "/").toLowerCase() : dir;
        const cmpOut = process.platform === "win32" && !machine ? normOut.replace(/\\/g, "/").toLowerCase() : normOut;
        if (cmpDir === cmpOut || cmpDir.startsWith(cmpOut + "/")) root = normOut;
      }
    } catch {}
    rootCache.set(k, root); if (rootCache.size > 200) rootCache.delete(rootCache.keys().next().value); return root;
  }
  function trackSessionAsset(sess, rel, target, sha) {
    if (!sess?.assetShas || !target || target === sess.file || !sha) return;
    // Actual page-requested dependencies ALWAYS take priority over speculative same-root prefills!
    if (!sess.assetShas.has(rel) && sess.assetShas.size >= MAX_TRACKED_ASSETS) {
      for (const [k, v] of sess.assetShas.entries()) {
        if (v?.speculative) {
          sess.assetShas.delete(k);
          break;
        }
      }
    }
    if (sess.assetShas.has(rel) || sess.assetShas.size < MAX_TRACKED_ASSETS) {
      sess.assetShas.set(rel, { target, sha, speculative: false });
    }
    if (sess.machine && sess.file) {
      const fk = `${sess.machine}\0${sess.file}`;
      let deps = knownFileDeps.get(fk);
      if (!deps) {
        deps = new Map();
        knownFileDeps.set(fk, deps);
        if (knownFileDeps.size > 200) knownFileDeps.delete(knownFileDeps.keys().next().value);
      }
      if (deps.has(rel) || deps.size < MAX_TRACKED_ASSETS) {
        deps.set(rel, { target, sha });
      }
    }
  }
  function disposeSession(sess) {
    if (!sess) return;
    if (sess.revalTimer) { clearTimeout(sess.revalTimer); sess.revalTimer = null; }
    if (Array.isArray(sess.revalWaiters) && sess.revalWaiters.length) {
      const ws = sess.revalWaiters.splice(0);
      for (const fn of ws) { try { fn({ ok: false, changed: false, closed: true }); } catch {} }
    }
  }
  function notifySessionReval(sess, rv) {
    if (!sess || !rv?.ok || !rv?.changed) return;
    sess.revalResult = rv;
    if (Array.isArray(sess.revalWaiters) && sess.revalWaiters.length) {
      const ws = sess.revalWaiters.splice(0);
      sess.revalResult = null;
      for (const fn of ws) { try { fn(rv); } catch {} }
    }
  }
  function scheduleSessionAssetReval(sess) {
    if (!sess || !sess.machine || !sess.sid || !sessions.has(sess.sid)) return;
    if (sess.revalInFlight) { sess.revalDirty = true; return; }
    if (sess.revalTimer) return;
    sess.revalTimer = setTimeout(() => {
      sess.revalTimer = null;
      if (!sessions.has(sess.sid)) return;
      sess.revalDirty = false;
      sess.revalInFlight = revalidateRemoteSession(sess.origPath, sess.machine, sess.mainSha || "", sess.sid)
        .then((rv) => {
          sess.revalInFlight = null;
          if (rv?.ok && rv?.changed) {
            notifySessionReval(sess, rv);
          } else if (sess.revalDirty && sessions.has(sess.sid)) {
            sess.revalDirty = false;
            scheduleSessionAssetReval(sess);
          }
        })
        .catch(() => {
          sess.revalInFlight = null;
          if (sess.revalDirty && sessions.has(sess.sid)) {
            sess.revalDirty = false;
            scheduleSessionAssetReval(sess);
          }
        });
    }, 15);
    sess.revalTimer.unref?.();
  }
  async function readAsset(sess, rel) {
    const target = resolveProjectPath(sess.root, rel); if (!target) return null;
    if (sess.draft !== null && target === sess.file) return Buffer.from(sess.draft, "utf8");
    if (sess.machine) {
      const ck = `${sess.machine}\0${sess.root}\0${target}`;
      const ep = getRootEpoch(sess.machine, sess.root);
      const cached = remoteAssetCache.get(ck);
      if (cached && cached.epoch === ep && Date.now() - cached.at < REMOTE_ASSET_TTL_MS) {
        trackSessionAsset(sess, rel, target, cached.sha);
        if (target !== sess.file && sess.verifiedAssets && !sess.verifiedAssets.has(target)) {
          scheduleSessionAssetReval(sess);
        }
        return cached.buf;
      }
      const data = await dedupe(`asset:${ck}:e${ep}`, async () => {
        const hitNow = remoteAssetCache.get(ck);
        if (hitNow && hitNow.epoch === ep && Date.now() - hitNow.at < REMOTE_ASSET_TTL_MS) return hitNow.buf;
        const wantGz = GZIP_EXTS.has(path.extname(target).toLowerCase()) ? "1" : "0";
        const { stdout } = await runRemoteExec(
          ["exec", "--on", sess.machine, "--timeout", "8", "--", "sh", "-c", READ_REMOTE_GZ, "html-preview", sess.root, target, String(REMOTE_LIMIT + 1), wantGz],
          { encoding: "buffer", maxBuffer: REMOTE_LIMIT + 8192, timeout: 10000 },
        );
        const buf = decodeTaggedPayload(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""));
        if (!buf || buf.length > REMOTE_LIMIT) return null;
        const sha = shaOf(buf);
        if (getRootEpoch(sess.machine, sess.root) === ep) {
          remoteAssetCache.delete(ck);
          remoteAssetCache.set(ck, { buf, sha, at: Date.now(), epoch: ep });
          if (remoteAssetCache.size > REMOTE_ASSET_MAX) remoteAssetCache.delete(remoteAssetCache.keys().next().value);
        }
        return buf;
      });
      if (data) {
        if (target !== sess.file && sess.verifiedAssets) sess.verifiedAssets.add(target);
        trackSessionAsset(sess, rel, target, shaOf(data));
      }
      return data;
    }
    const real = fs.realpathSync(target);
    const normFs = (p) => (process.platform === "win32" ? String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() : String(p ?? "").replace(/\/+$/, ""));
    const rNorm = normFs(real), rootNorm = normFs(sess.root);
    if (rNorm !== rootNorm && !rNorm.startsWith(rootNorm + "/")) return null;
    const st = fs.statSync(real); return st.isFile() && st.size <= MAX_BYTES ? fs.readFileSync(real) : null;
  }
  let lastAt = Date.now(), cdp = null, cdpBoot = null, chromeProc = null, profileDir = null, host = "", allowedHosts = new Set();
  let mermaidSessionId = null, mermaidReady = false;
  const killChrome = () => {
    try { cdp?.ws.close(); } catch {}
    cdp = null;
    mermaidSessionId = null;
    mermaidReady = false;
    if (chromeProc) {
      const pid = chromeProc.pid;
      try {
        if (process.platform === "win32" && pid) spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true, timeout: 4000 });
        else chromeProc.kill("SIGKILL");
      } catch {}
    }
    chromeProc = null;
    if (profileDir) { try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {} profileDir = null; }
  };
  // Warm only a bounded pair of local render blockers. Reuse the normal root and epoch checks.
  async function prewarmHtml(filePath, machine) {
    const { file, root, superseded } = await fetchRemoteMetaAndMain(filePath, machine);
    if (superseded) return;
    const entry = remoteAssetCache.get(`${machine}\0${root}\0${file}`);
    if (!entry || entry.epoch !== getRootEpoch(machine, root)) return;
    const head = entry.buf.toString("utf8", 0, 65536).split(/<\/head\s*>/i, 1)[0];
    if (/<base\b/i.test(head)) return;
    const dir = path.posix.relative(root, path.posix.dirname(file));
    const assets = new Set();
    for (const [tag] of head.matchAll(/<(?:link|script)\b[^<>]{1,2048}>/gi)) {
      if (/^<link/i.test(tag) && !/\srel\s*=\s*["']stylesheet["']/i.test(tag)) continue;
      const ref = /\s(?:href|src)\s*=\s*["'](?:\.\/)?([\w.-][\w. /-]*\.(?:css|m?js))(?:[?#][^"']*)?["']/i.exec(tag)?.[1];
      if (!ref || !resolveProjectPath(root, ref)) continue;
      assets.add(dir ? `${dir}/${ref}` : ref);
      if (assets.size === 2) break;
    }
    await Promise.allSettled([...assets].map(rel => readAsset({ root, file, machine }, rel)));
  }
  async function ensureCdp() {
    if (cdp && cdp.ws.readyState === 1) return cdp;
    if (cdpBoot) return cdpBoot;
    cdpBoot = (async () => {
      killChrome(); profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-cdp-"));
      const cdpPort = await pickFreeCdpPort();
      const chromeArgs = [
        "--headless=new", `--user-data-dir=${profileDir}`, `--remote-debugging-port=${cdpPort}`,
        ...(process.platform === "win32" ? ["--do-not-de-elevate", "--disable-gpu"] : []),
        "--no-first-run", "--disable-extensions", "--no-proxy-server", "--hide-scrollbars",
        "--disable-background-networking", "--disable-sync",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE ::1",
        "about:blank",
      ];
      chromeProc = spawn(findChrome(homeDir), chromeArgs, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
      const wsUrl = await new Promise((res, rej) => { let buf = ""; const tm = setTimeout(() => rej(new Error("Chrome startup timed out")), 15000); chromeProc.stderr.on("data", (d) => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) { clearTimeout(tm); res(m[1]); } }); chromeProc.on("exit", (c) => { clearTimeout(tm); cdp = null; rej(new Error(`Chrome exited (${c})`)); }); });
      const ws = new WebSocket(wsUrl); await new Promise((res, rej) => { ws.addEventListener("open", res, { once: true }); ws.addEventListener("error", () => rej(new Error("CDP WS failed")), { once: true }); });
      let mid = 0; const pend = new Map(), subs = new Set();
      ws.addEventListener("message", (ev) => { let m; try { m = JSON.parse(ev.data); } catch { return; } if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } else for (const fn of [...subs]) fn(m); });
      ws.addEventListener("close", () => { cdp = null; mermaidSessionId = null; mermaidReady = false; for (const p of pend.values()) p.rej(new Error("CDP closed")); pend.clear(); });
      const send = (method, params = {}, sid) => new Promise((res, rej) => { const i = ++mid; pend.set(i, { res, rej }); ws.send(JSON.stringify(sid ? { id: i, method, params, sessionId: sid } : { id: i, method, params })); });
      const { targetId } = await send("Target.createTarget", { url: "about:blank" }), { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      await send("Page.enable", {}, sessionId); await send("Network.enable", {}, sessionId); await send("Network.setBlockedURLs", { urls: ["https://*"] }, sessionId);
      cdp = { ws, send, sessionId, subs }; return cdp;
    })().finally(() => { cdpBoot = null; });
    return cdpBoot;
  }
  async function ensureMermaidSession() {
    const c = await ensureCdp();
    if (mermaidSessionId && mermaidReady) return { c, sessionId: mermaidSessionId };
    mermaidSessionId = null;
    mermaidReady = false;
    const { targetId } = await c.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await c.send("Target.attachToTarget", { targetId, flatten: true });
    await c.send("Page.enable", {}, sessionId);
    await c.send("Network.enable", {}, sessionId);
    await c.send("Network.setBlockedURLs", { urls: ["https://*"] }, sessionId);
    const loaded = new Promise((r) => {
      const tm = setTimeout(() => { c.subs.delete(fn); r(); }, 12000);
      const fn = (ev) => {
        if (ev.sessionId === sessionId && ev.method === "Page.loadEventFired") {
          clearTimeout(tm);
          c.subs.delete(fn);
          r();
        }
      };
      c.subs.add(fn);
    });
    await c.send("Page.navigate", { url: `http://${host}/mermaid-host?__herdr_mmd=${mermaidTok}` }, sessionId);
    await loaded;
    const check = await c.send("Runtime.evaluate", {
      expression: "typeof window.__renderMermaid === 'function' && typeof window.mermaid?.render === 'function'",
      returnByValue: true,
    }, sessionId);
    if (!check?.result?.value) throw new Error("Mermaid host page failed to load vendor bundle");
    mermaidSessionId = sessionId;
    mermaidReady = true;
    return { c, sessionId };
  }
  async function renderMermaidPng(code, dark) {
    const normCode = String(code ?? "").replace(/\r\n?/g, "\n");
    const isDark = Boolean(dark);
    const hash = createHash("sha256").update(`${MERMAID_RENDER_VERSION}\0${isDark ? "1" : "0"}\0${normCode}`).digest("hex").slice(0, 32);
    const pngPath = path.join(mermaidCacheDir, `${hash}.png`);
    const metaPath = path.join(mermaidCacheDir, `${hash}.json`);
    const tryCache = () => {
      if (!fs.existsSync(pngPath) || !fs.existsSync(metaPath)) return null;
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (meta?.width > 0 && meta?.height > 0 && meta?.displayWidth > 0 && meta?.displayHeight > 0) {
          return {
            ok: true,
            file: pngPath,
            width: meta.width,
            height: meta.height,
            displayWidth: meta.displayWidth,
            displayHeight: meta.displayHeight,
            cached: true,
          };
        }
      } catch {}
      return null;
    };
    const hit = tryCache();
    if (hit) return hit;
    return dedupe(`mermaid:${hash}`, () => serial(async () => {
      const hitInside = tryCache();
      if (hitInside) return hitInside;
      // Validate vendored bundle before launching Chrome.
      loadMermaidVendorJs();
      const { c, sessionId } = await ensureMermaidSession();
      await c.send("Emulation.setDeviceMetricsOverride", { width: 2400, height: 1800, deviceScaleFactor: 2, mobile: false }, sessionId);
      const evalPromise = c.send("Runtime.evaluate", {
        awaitPromise: true,
        returnByValue: true,
        expression: `window.__renderMermaid(${JSON.stringify(normCode)}, ${isDark ? "true" : "false"})`,
      }, sessionId);
      let tm = null;
      const ev = await Promise.race([
        evalPromise,
        new Promise((_, rej) => {
          tm = setTimeout(() => rej(new Error("Mermaid render timed out")), 15000);
          tm.unref?.();
        }),
      ]).finally(() => { if (tm) clearTimeout(tm); }).catch((err) => {
        mermaidReady = false;
        mermaidSessionId = null;
        throw err;
      });
      if (ev?.exceptionDetails) {
        const msg = ev.exceptionDetails.exception?.description || ev.exceptionDetails.text || "Mermaid render error";
        return { ok: false, syntaxError: true, error: String(msg) };
      }
      const rendered = ev?.result?.value;
      if (!rendered?.ok) {
        return {
          ok: false,
          syntaxError: Boolean(rendered?.syntaxError),
          error: String(rendered?.error || "Mermaid render failed"),
        };
      }
      const dw = Math.max(40, Math.min(MERMAID_MAX_DIM, Math.ceil(Number(rendered.displayWidth) || 400)));
      const dh = Math.max(40, Math.min(MERMAID_MAX_DIM, Math.ceil(Number(rendered.displayHeight) || 200)));
      await c.send("Emulation.setDeviceMetricsOverride", { width: dw, height: dh, deviceScaleFactor: 2, mobile: false }, sessionId);
      const { data } = await c.send("Page.captureScreenshot", {
        format: "png",
        clip: { x: 0, y: 0, width: dw, height: dh, scale: 1 },
      }, sessionId);
      const pngBuf = Buffer.from(data, "base64");
      const sz = pngSizeFromBytes(pngBuf) ?? { width: dw * 2, height: dh * 2 };
      fs.mkdirSync(mermaidCacheDir, { recursive: true });
      const tmpPng = `${pngPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmpPng, pngBuf);
      fs.renameSync(tmpPng, pngPath);
      const meta = { width: sz.width, height: sz.height, displayWidth: dw, displayHeight: dh };
      const tmpMeta = `${metaPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmpMeta, JSON.stringify(meta));
      fs.renameSync(tmpMeta, metaPath);
      return { ok: true, file: pngPath, ...meta, cached: false };
    }));
  }
  const MAX_SESSIONS = 64;
  async function fetchRemoteMetaAndMain(filePath, machine, wantBytes = true, { fresh = false } = {}) {
    const rk = `${machine}\0${filePath}`;
    if (fresh) {
      bumpPathEpoch(machine, filePath, { external: true });
      const oldReal = realCache.get(rk)?.val;
      knownFileDeps.delete(`${machine}\0${filePath}`);
      if (oldReal) {
        if (oldReal !== filePath) bumpPathEpoch(machine, oldReal, { external: true });
        knownFileDeps.delete(`${machine}\0${oldReal}`);
        const oldRoot = rootCache.get(`${machine}\0${path.posix.dirname(oldReal)}`);
        if (oldRoot) bumpRootEpoch(machine, oldRoot, { external: true });
      }
    }
    const pEp = getPathEpoch(machine, filePath);
    const startExtPathSeq = globalExtPathSeq;
    const startExtRootSeq = globalExtRootSeq;
    const hitReal = !fresh ? realCache.get(rk) : null;
    const realFresh = hitReal && Date.now() - hitReal.at < 60000 ? hitReal.val : null;
    if (realFresh) {
      const dir = path.posix.dirname(realFresh);
      const rootHit = rootCache.get(`${machine}\0${dir}`);
      if (rootHit) {
        const ck = `${machine}\0${rootHit}\0${realFresh}`;
        const assetHit = remoteAssetCache.get(ck);
        const rEp = getRootEpoch(machine, rootHit);
        if (!wantBytes || (assetHit && assetHit.epoch === rEp && Date.now() - assetHit.at < REMOTE_ASSET_TTL_MS)) {
          return { file: realFresh, root: rootHit, cached: true, sha: assetHit?.sha || "" };
        }
      }
    }
    return dedupe(`meta:${rk}:${wantBytes ? 1 : 0}:${fresh ? "f" : "c"}:e${pEp}`, async () => {
      const myPubSeq = ++globalRevalSeq;
      rawPathRevalSeq.set(rk, myPubSeq);
      realFileRevalSeq.set(rk, myPubSeq);
      const knownRealStart = realCache.get(rk)?.val;
      if (knownRealStart) realFileRevalSeq.set(`${machine}\0${knownRealStart}`, myPubSeq);
      try {
        const { stdout } = await runRemoteExec(
          ["exec", "--on", machine, "--timeout", "8", "--", "sh", "-c", REMOTE_META_AND_BODY_GZ, "html-meta", filePath, wantBytes ? "1" : "0", String(REMOTE_LIMIT + 1)],
          { encoding: "buffer", maxBuffer: REMOTE_LIMIT + 8192, timeout: 10000 },
        );
        const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "");
        const marker = Buffer.from("\0---HERDR-BODY---\0", "utf8");
        const idx = outBuf.indexOf(marker);
        if (idx > 0) {
          const head = outBuf.subarray(0, idx).toString("utf8").split("\0");
          const file = (head[0] || filePath).trim();
          const root = (head[1] || path.posix.dirname(file)).trim();
          const dir = path.posix.dirname(file);
          const now = Date.now();
          let sha = "";
          let body = null;
          if (wantBytes) {
            const rawTail = outBuf.subarray(idx + marker.length);
            const dec = rawTail.length ? decodeTaggedPayload(rawTail) : rawTail;
            if (dec.length <= REMOTE_LIMIT) {
              body = dec;
              sha = shaOf(dec);
            }
          }
          const canonKey = `${machine}\0${file}`;
          // Canonical publish-sequence + external-invalidation gate:
          // - Earlier /revalidate (seq < myPubSeq) must NEVER block a newer /browse (seq = myPubSeq) from publishing v2.
          // - Newer /browse (via realpath or symlink), /revalidate, /fresh, or /invalidate strictly blocks stale writeback.
          const canWrite = (rawPathRevalSeq.get(rk) || 0) <= myPubSeq
            && (realFileRevalSeq.get(canonKey) || 0) <= myPubSeq
            && getRootBumpSeq(machine, root) <= myPubSeq
            && getExtPathBumpSeq(machine, filePath) <= startExtPathSeq
            && getExtPathBumpSeq(machine, file) <= startExtPathSeq
            && getExtRootBumpSeq(machine, root) <= startExtRootSeq;
          if (canWrite) {
            realFileRevalSeq.set(canonKey, myPubSeq);
            realCache.set(rk, { val: file, at: now });
            if (realCache.size > 200) realCache.delete(realCache.keys().next().value);
            rootCache.set(`${machine}\0${dir}`, root);
            if (rootCache.size > 200) rootCache.delete(rootCache.keys().next().value);
            if (fresh && file !== filePath) bumpPathEpoch(machine, file, { external: true });
            const rEp = fresh ? bumpRootEpoch(machine, root, { external: true, opSeq: myPubSeq }) : getRootEpoch(machine, root);
            if (body) {
              const ck = `${machine}\0${root}\0${file}`;
              remoteAssetCache.delete(ck);
              remoteAssetCache.set(ck, { buf: body, sha, at: now, epoch: rEp });
              if (remoteAssetCache.size > REMOTE_ASSET_MAX) remoteAssetCache.delete(remoteAssetCache.keys().next().value);
            }
            return { file, root, cached: false, sha };
          }
          // Superseded writeback: never report an uncached SHA with needsRevalidate:false while cache holds another version.
          const curHit = remoteAssetCache.get(`${machine}\0${root}\0${file}`);
          return { file, root, cached: false, superseded: true, sha: curHit?.sha || sha };
        }
      } catch {}
      const file = await resolveRemoteRealpath(filePath, machine);
      const root = await projectRoot(file, machine);
      return { file, root, cached: false, sha: "" };
    });
  }
  const createSessionFromMeta = (meta, filePath, machine, draft, staticMode) => {
    const sid = randomBytes(12).toString("hex"), tok = randomBytes(16).toString("hex");
    const relRaw = machine
      ? path.posix.relative(meta.root, meta.file)
      : path.relative(meta.root, meta.file).replace(/\\/g, "/");
    const rel = relRaw.split("/").map(encodeURIComponent).join("/");
    const inheritedDeps = machine ? knownFileDeps.get(`${machine}\0${meta.file}`) : null;
    const assetShas = new Map();
    if (inheritedDeps) {
      for (const [k, v] of inheritedDeps.entries()) assetShas.set(k, { ...v, speculative: false });
    }
    // Also detect & track live cached shared sub-assets under the same (machine, root) so cold-opening
    // a sibling HTML triggers background SWR revalidation instead of serving stale cached CSS/JS!
    let hasCachedSharedAssets = false;
    if (machine && meta.root) {
      const curEp = getRootEpoch(machine, meta.root);
      const prefix = `${machine}\0${meta.root}\0`;
      const now = Date.now();
      for (const [ck, entry] of remoteAssetCache.entries()) {
        if (!ck.startsWith(prefix)) continue;
        if (entry.epoch !== curEp || now - entry.at >= REMOTE_ASSET_TTL_MS) continue;
        const target = ck.slice(prefix.length);
        if (!target || target === meta.file) continue;
        hasCachedSharedAssets = true;
        const relAsset = path.posix.relative(meta.root, target);
        if (relAsset && !relAsset.startsWith("..") && !assetShas.has(relAsset) && assetShas.size < MAX_TRACKED_ASSETS) {
          assetShas.set(relAsset, { target, sha: entry.sha, speculative: true });
        }
      }
    }
    sessions.set(sid, {
      sid,
      file: meta.file,
      origPath: filePath,
      root: meta.root,
      machine: machine || "",
      draft: draft ?? null,
      staticMode,
      tok,
      mainSha: meta.sha || "",
      assetShas,
      verifiedAssets: new Set(),
      revalTimer: null,
      revalInFlight: null,
      revalDirty: false,
      revalResult: null,
      revalWaiters: [],
      exp: Date.now() + (staticMode ? 60000 : 900000),
    });
    if (sessions.size > MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      disposeSession(sessions.get(oldestKey));
      sessions.delete(oldestKey);
    }
    return {
      sid,
      url: `http://${host}/s/${sid}/${rel}?__herdr_preview=${tok}`,
      cached: Boolean(meta.cached),
      needsRevalidate: Boolean(meta.cached || meta.superseded || hasCachedSharedAssets),
      sha: meta.sha || "",
    };
  };
  const makeSession = async (filePath, machine, draft, staticMode, { fresh = false } = {}) => {
    const meta = machine
      ? await fetchRemoteMetaAndMain(filePath, machine, draft === null || draft === undefined, { fresh })
      : (() => { const f = fs.realpathSync(filePath); return { file: f, root: null, cached: false, sha: "" }; })();
    const finalRoot = meta.root ?? await projectRoot(meta.file, machine);
    return createSessionFromMeta({ ...meta, root: finalRoot }, filePath, machine, draft, staticMode);
  };
  async function revalidateRemoteSession(filePath, machine, prevSha, sid) {
    const sess = sid ? sessions.get(sid) : null;
    const rk = `${machine}\0${filePath}`;
    const myRevalSeq = ++globalRevalSeq;
    rawPathRevalSeq.set(rk, myRevalSeq);
    const knownRealBefore = sess?.file || realCache.get(rk)?.val || "";
    if (knownRealBefore) realFileRevalSeq.set(`${machine}\0${knownRealBefore}`, myRevalSeq);
    const startExtPathSeq = globalExtPathSeq;
    const startExtRootSeq = globalExtRootSeq;
    // Prioritize actual page-requested dependencies ahead of speculative same-root prefills!
    const allTracked = sess?.assetShas ? [...sess.assetShas.entries()] : [];
    const tracked = [
      ...allTracked.filter(([, info]) => !info?.speculative),
      ...allTracked.filter(([, info]) => info?.speculative),
    ].slice(0, MAX_TRACKED_ASSETS);
    const trackedTargets = tracked.map(([, info]) => info.target);
    try {
      const { stdout } = await runRemoteExec(
        ["exec", "--on", machine, "--timeout", "8", "--", "sh", "-c", REMOTE_REVALIDATE_GZ, "html-reval", filePath, String(REMOTE_LIMIT + 1), ...trackedTargets],
        { encoding: "buffer", maxBuffer: REMOTE_LIMIT + 8192, timeout: 10000 },
      );
      const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "");
      const marker = Buffer.from("\0---HERDR-BODY---\0", "utf8");
      const idx = outBuf.indexOf(marker);
      if (idx <= 0) return { ok: false, changed: false, sha: prevSha || "" };
      const fields = outBuf.subarray(0, idx).toString("utf8").split("\0");
      const file = (fields[0] || filePath).trim();
      const root = (fields[1] || path.posix.dirname(file)).trim();
      const assetHashes = fields.slice(2);
      const rawTail = outBuf.subarray(idx + marker.length);
      const body = rawTail.length ? decodeTaggedPayload(rawTail) : rawTail;
      if (!body || body.length > REMOTE_LIMIT) return { ok: false, changed: false, sha: prevSha || "" };
      const canonKey = `${machine}\0${file}`;
      // Canonical (machine, realFile) request-sequence + external-invalidation gate:
      // - Drop stale earlier /revalidate across BOTH raw path AND symlink/realpath aliases in EITHER completion order.
      // - Drop stale /revalidate whenever a newer /browse fresh:true or /invalidate bumped raw/canonical path or root.
      if (
        (rawPathRevalSeq.get(rk) || 0) > myRevalSeq
        || (realFileRevalSeq.get(canonKey) || 0) > myRevalSeq
        || getExtPathBumpSeq(machine, filePath) > startExtPathSeq
        || getExtPathBumpSeq(machine, file) > startExtPathSeq
        || getExtRootBumpSeq(machine, root) > startExtRootSeq
        || (sess?.root && getExtRootBumpSeq(machine, sess.root) > startExtRootSeq)
      ) {
        return { ok: true, changed: false, reopen: false, stale: true, sha: prevSha || "" };
      }
      realFileRevalSeq.set(canonKey, myRevalSeq);
      const newMainSha = shaOf(body);
      const reopenNeeded = Boolean(sess && (file !== sess.file || root !== sess.root));
      let subAssetChanged = false;
      for (let i = 0; i < tracked.length; i++) {
        const expectedSha = tracked[i][1].sha;
        const gotSha = (assetHashes[i] || "").trim();
        if (gotSha && gotSha !== expectedSha) { subAssetChanged = true; break; }
      }
      const mainChanged = Boolean(newMainSha && prevSha && newMainSha !== prevSha);
      const changed = reopenNeeded || mainChanged || subAssetChanged;
      const now = Date.now();
      const dir = path.posix.dirname(file);
      if (changed) {
        // Order invariant: bump epochs & evict old root cache and populate fresh main HTML BEFORE returning changed:true!
        bumpPathEpoch(machine, filePath);
        if (sess?.root && sess.root !== root) bumpRootEpoch(machine, sess.root, { opSeq: myRevalSeq });
        const nextEp = bumpRootEpoch(machine, root, { opSeq: myRevalSeq });
        knownFileDeps.delete(`${machine}\0${file}`);
        if (sess?.file && sess.file !== file) knownFileDeps.delete(`${machine}\0${sess.file}`);
        realCache.set(rk, { val: file, at: now });
        if (realCache.size > 200) realCache.delete(realCache.keys().next().value);
        rootCache.set(`${machine}\0${dir}`, root);
        if (rootCache.size > 200) rootCache.delete(rootCache.keys().next().value);
        const ck = `${machine}\0${root}\0${file}`;
        remoteAssetCache.delete(ck);
        remoteAssetCache.set(ck, { buf: body, sha: newMainSha, at: now, epoch: nextEp });
        if (remoteAssetCache.size > REMOTE_ASSET_MAX) remoteAssetCache.delete(remoteAssetCache.keys().next().value);
        if (reopenNeeded) {
          const freshSess = createSessionFromMeta({ file, root, cached: false, sha: newMainSha }, filePath, machine, null, false);
          return { ok: true, changed: true, reopen: true, sid: freshSess.sid, url: freshSess.url, sha: newMainSha };
        }
        if (sess?.assetShas) sess.assetShas.clear();
        if (sess?.verifiedAssets) sess.verifiedAssets.clear();
        if (sess) sess.mainSha = newMainSha;
        return { ok: true, changed: true, reopen: false, sha: newMainSha };
      }
      if (sess?.verifiedAssets) {
        for (const [, info] of tracked) {
          if (info?.target) sess.verifiedAssets.add(info.target);
        }
      }
      const curEp = getRootEpoch(machine, root);
      const ck = `${machine}\0${root}\0${file}`;
      const existing = remoteAssetCache.get(ck);
      if (existing && existing.epoch === curEp) existing.at = now;
      return { ok: true, changed: false, reopen: false, sha: newMainSha };
    } catch {
      return { ok: false, changed: false, reopen: false, sha: prevSha || "" };
    }
  }
  const readBody = (req) => new Promise((res, rej) => {
    const chunks = [];
    let size = 0, done = false;
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BYTES) { done = true; req.resume(); rej(Object.assign(new Error("Body too large"), { statusCode: 413 })); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const s = Buffer.concat(chunks).toString("utf8");
      try { res(s ? JSON.parse(s) : {}); }
      catch { rej(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 })); }
    });
    req.on("error", (e) => { if (!done) { done = true; rej(e); } });
  });
  const json = (res, code, obj) => { if (res.writableEnded) return; res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  const srv = http.createServer(async (req, res) => {
    lastAt = Date.now(); const u = new URL(req.url, `http://${host}`);
    if (!allowedHosts.has(req.headers.host)) { res.writeHead(404); return res.end(); }
    if (u.pathname.startsWith("/s/")) {
      const m = /^\/s\/([a-f0-9]+)\/(.+)$/.exec(u.pathname), sess = m && sessions.get(m[1]), ticket = sess && u.searchParams.get("__herdr_preview") === sess.tok;
      const ok = sess && (ticket || (req.headers.cookie ?? "").split(";").map((c) => c.trim()).includes(`herdr_${m[1]}=${sess.tok}`));
      let data; if (ok) try { data = await readAsset(sess, decodeURIComponent(m[2])); } catch { data = null; }
      if (!data) { res.writeHead(404); return res.end(); }
      const ext = path.extname(m[2]).toLowerCase(), hdr = { "Content-Type": (MIME[ext] ?? "application/octet-stream") + (ext === ".html" || ext === ".htm" ? "; charset=utf-8" : ""), "Content-Length": data.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
      if (ticket) hdr["Set-Cookie"] = `herdr_${m[1]}=${sess.tok}; Path=/s/${m[1]}/; HttpOnly; SameSite=Strict`;
      const csp = buildHtmlCsp(sess.staticMode); if (csp) hdr["Content-Security-Policy"] = csp;
      res.writeHead(200, hdr); return res.end(data);
    }
    if (req.method === "GET" && u.pathname === "/mermaid-host") {
      if (u.searchParams.get("__herdr_mmd") !== mermaidTok) { res.writeHead(403); return res.end(); }
      const html = Buffer.from(buildMermaidHostHtml(mermaidTok), "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": html.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Set-Cookie": `herdr_mmd=${mermaidTok}; Path=/; HttpOnly; SameSite=Strict`,
        "Content-Security-Policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:",
      });
      return res.end(html);
    }
    if (req.method === "GET" && u.pathname === "/vendor/mermaid.min.js") {
      const mmdCookie = (req.headers.cookie ?? "").split(";").map((c) => c.trim()).includes(`herdr_mmd=${mermaidTok}`);
      if (u.searchParams.get("__herdr_mmd") !== mermaidTok && !mmdCookie) { res.writeHead(403); return res.end(); }
      try {
        const jsBuf = loadMermaidVendorJs();
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Content-Length": jsBuf.length,
          "Cache-Control": "private, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        });
        return res.end(jsBuf);
      } catch (e) {
        return json(res, 500, { error: String(e?.message ?? e) });
      }
    }
    if (req.headers["x-herdr-token"] !== token) { res.writeHead(403); return res.end(); }
    try {
      if (req.method === "GET" && u.pathname === "/health") return json(res, 200, { ok: true, pid: process.pid, mermaid: true });
      const body = await readBody(req);
      if (req.method === "POST" && u.pathname === "/stat") {
        const fp = typeof body?.path === "string" ? body.path : "";
        if (!fp) return json(res, 400, { error: "Missing path" });
        try {
          const st = fs.statSync(fp);
          if (!st.isFile()) return json(res, 200, { ok: true, missing: true });
          const key = `${st.size} ${st.dev} ${st.ino} ${st.mtimeMs} ${st.ctimeMs}`;
          return json(res, 200, { ok: true, key, size: st.size });
        } catch {
          return json(res, 200, { ok: true, missing: true });
        }
      }
      if (req.method === "POST" && u.pathname === "/browse") {
        const s = await makeSession(body.path, body.on, null, false, { fresh: Boolean(body.fresh) });
        return json(res, 200, { sid: s.sid, url: s.url, cached: s.cached, needsRevalidate: Boolean(s.needsRevalidate), sha: s.sha });
      }
      if (req.method === "POST" && u.pathname === "/revalidate") {
        if (!body.path || !body.on) return json(res, 400, { error: "Missing path or on" });
        const prevSha = typeof body.prevSha === "string" ? body.prevSha : "";
        const sid = typeof body.sid === "string" ? body.sid : "";
        const rv = await revalidateRemoteSession(body.path, body.on, prevSha, sid);
        return json(res, 200, rv);
      }
      if (req.method === "POST" && u.pathname === "/wait-reval") {
        const sid = typeof body.sid === "string" ? body.sid : "";
        const sess = sid ? sessions.get(sid) : null;
        if (!sess) return json(res, 200, { ok: false, changed: false, closed: true });
        if (sess.revalResult?.changed) {
          const out = sess.revalResult;
          sess.revalResult = null;
          return json(res, 200, out);
        }
        const waitMs = Math.max(50, Math.min(15000, Number(body.timeoutMs) || 10000));
        const out = await new Promise((resolve) => {
          let settled = false;
          const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(tm);
            const idx = sess.revalWaiters.indexOf(finish);
            if (idx >= 0) sess.revalWaiters.splice(idx, 1);
            resolve(val);
          };
          const tm = setTimeout(() => finish({ ok: true, changed: false, timeout: true }), waitMs);
          tm.unref?.();
          req.on("close", () => finish({ ok: false, changed: false, closed: true }));
          sess.revalWaiters.push(finish);
        });
        return json(res, 200, out);
      }
      if (req.method === "POST" && u.pathname === "/prewarm") {
        const items = Array.isArray(body.items) ? body.items.slice(0, 6) : [];
        let queued = 0;
        for (const it of items) {
          if (it?.path && it?.on) {
            queued++;
            setImmediate(() => { prewarmHtml(it.path, it.on).catch(() => {}); });
          }
        }
        return json(res, 200, { ok: true, queued });
      }
      if (req.method === "POST" && u.pathname === "/invalidate") {
        const targetPath = typeof body.path === "string" ? body.path : "";
        const machine = typeof body.on === "string" ? body.on : "";
        let cleared = 0;
        if (targetPath && machine) {
          bumpPathEpoch(machine, targetPath, { external: true });
          const rk = `${machine}\0${targetPath}`;
          const resolved = realCache.get(rk)?.val || targetPath;
          if (resolved !== targetPath) bumpPathEpoch(machine, resolved, { external: true });
          knownFileDeps.delete(`${machine}\0${targetPath}`);
          knownFileDeps.delete(`${machine}\0${resolved}`);
          const dir = path.posix.dirname(resolved);
          const knownRoot = rootCache.get(`${machine}\0${dir}`);
          if (knownRoot) bumpRootEpoch(machine, knownRoot, { external: true });
          if (realCache.delete(rk)) cleared++;
          for (const ck of [...remoteAssetCache.keys()]) {
            if (ck.startsWith(`${machine}\0`) && (ck.endsWith(`\0${targetPath}`) || ck.endsWith(`\0${resolved}`) || /\.(html|htm)$/i.test(resolved))) {
              remoteAssetCache.delete(ck);
              cleared++;
            }
          }
        }
        return json(res, 200, { ok: true, cleared });
      }
      if (req.method === "POST" && u.pathname === "/mermaid") {
        const code = typeof body?.code === "string" ? body.code : "";
        if (!code.trim()) return json(res, 400, { ok: false, error: "Missing Mermaid diagram code" });
        if (Buffer.byteLength(code, "utf8") > MERMAID_MAX_CODE_BYTES) {
          return json(res, 200, { ok: false, syntaxError: false, error: "Mermaid diagram exceeds 200 KB size limit" });
        }
        const out = await renderMermaidPng(code, Boolean(body?.dark));
        return json(res, 200, out);
      }
      if (req.method === "POST" && u.pathname === "/snapshot") {
        const out = await serial(async () => {
          const w = Number(body.width) || HTML_WIDTH, { sid, url } = await makeSession(body.path, body.on, body.draft, true);
          try {
            const c = await ensureCdp();
            await c.send("Emulation.setDeviceMetricsOverride", { width: w, height: 1440, deviceScaleFactor: 2, mobile: false }, c.sessionId);
            const dcl = new Promise((r) => { const tm = setTimeout(() => { c.subs.delete(fn); r(); }, 12000); const fn = (ev) => { if (ev.sessionId === c.sessionId && ev.method === "Page.domContentEventFired") { clearTimeout(tm); c.subs.delete(fn); r(); } }; c.subs.add(fn); });
            await c.send("Page.navigate", { url }, c.sessionId); await dcl;
            const ev = await c.send("Runtime.evaluate", { awaitPromise: true, expression: "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(Math.max(document.documentElement?.scrollHeight||0,document.body?.scrollHeight||0)))))" }, c.sessionId);
            const height = clampHtmlHeight(ev?.result?.value), { data } = await c.send("Page.captureScreenshot", { format: "jpeg", quality: 90, clip: { x: 0, y: 0, width: w, height, scale: 1 } }, c.sessionId);
            fs.mkdirSync(path.dirname(body.outPath), { recursive: true });
            const tmp = `${body.outPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`; fs.writeFileSync(tmp, Buffer.from(data, "base64")); fs.renameSync(tmp, body.outPath);
            return { width: w, height };
          } finally { disposeSession(sessions.get(sid)); sessions.delete(sid); }
        });
        return json(res, 200, out);
      }
      res.writeHead(404); res.end();
    } catch (e) { json(res, Number.isInteger(e?.statusCode) ? e.statusCode : 500, { error: String(e?.message ?? e) }); }
  });
  const { host: bindHost, closeCompat } = await listenLoopback(srv);
  const port = srv.address().port; host = `${bindHost}:${port}`;
  allowedHosts = new Set([host, `127.0.0.1:${port}`, `[::1]:${port}`]);
  if (stateFile) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify({ port, host: bindHost, token, pid: process.pid, v: 3 }), { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  }
  const timer = setInterval(() => { const now = Date.now(); for (const [k, v] of sessions) if (v.exp < now) { disposeSession(v); sessions.delete(k); } if (now - lastAt > idleMs) close(); }, 30000);
  timer.unref();
  const close = () => { clearInterval(timer); for (const v of sessions.values()) disposeSession(v); sessions.clear(); killChrome(); srv.close(); closeCompat(); if (stateFile) try { fs.unlinkSync(stateFile); } catch {} };
  return { port, token, host, close };
}
const isMainHtmlEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync(process.argv[1]), b = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    const a = path.resolve(process.argv[1]), b = fileURLToPath(import.meta.url);
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  }
})();
if (isMainHtmlEntry) {
  const rawArgs = process.argv.slice(2);
  const wantDetach = rawArgs.includes("--detach");
  const posArgs = rawArgs.filter((a) => a !== "--detach");
  if (wantDetach) {
    const child = spawn(process.execPath, [process.argv[1], ...posArgs], {
      detached: true, windowsHide: true, stdio: "ignore",
    });
    child.once("spawn", () => { child.unref(); process.exit(0); });
    child.once("error", () => process.exit(1));
  } else (async () => {
    const sf = posArgs[0];
    const lockFile = sf ? `${sf}.boot.lock` : null;
    let releaseLock = () => {};
    if (lockFile) {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      let acquired = false;
      for (let attempt = 0; attempt < 2 && !acquired; attempt++) {
        try {
          const fd = fs.openSync(lockFile, "wx", 0o600);
          fs.writeSync(fd, String(process.pid));
          fs.closeSync(fd);
          acquired = true;
          releaseLock = () => { try { fs.unlinkSync(lockFile); } catch {} };
        } catch (e) {
          if (e?.code !== "EEXIST") break;
          try {
            const st = fs.statSync(lockFile);
            if (Date.now() - st.mtimeMs > 8000) fs.unlinkSync(lockFile);
            else break;
          } catch { break; }
        }
      }
      if (!acquired) process.exit(0);
    }
    try {
      if (sf && fs.existsSync(sf)) {
        let stalePid = 0;
        try {
          const st = JSON.parse(fs.readFileSync(sf, "utf8"));
          if (st?.v === 3 && st.pid && st.port && st.token && st.pid !== process.pid) {
            process.kill(st.pid, 0);
            stalePid = Number(st.pid) || 0;
            const hostStr = String(st.host || "127.0.0.1").replace(/^\[|\]$/g, "");
            const ok = await new Promise((resolve) => {
              const req = http.request({
                host: hostStr, port: st.port, path: "/health", method: "GET",
                ...(process.platform === "win32" ? { localPort: 18000 + Math.floor(Math.random() * 9000) } : {}),
                headers: { "x-herdr-token": st.token }, timeout: 900,
              }, (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300); });
              req.on("error", () => resolve(false));
              req.on("timeout", () => { req.destroy(); resolve(false); });
              req.end();
            });
            if (ok) { releaseLock(); process.exit(0); }
          }
        } catch {}
        if (stalePid && stalePid !== process.pid) {
          try { process.kill(stalePid, "SIGTERM"); } catch {}
        }
      }
      const d = await createHtmlDaemon({ stateFile: sf, homeDir: posArgs[1], cacheRoot: posArgs[2] || (sf ? path.dirname(sf) : null) });
      releaseLock();
      const bye = () => { d.close(); process.exit(0); };
      process.on("SIGTERM", bye);
      process.on("SIGINT", bye);
    } catch (e) {
      releaseLock();
      throw e;
    }
  })().catch((e) => { console.error(e); process.exit(1); });
}