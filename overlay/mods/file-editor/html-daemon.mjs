// Warm persistent headless Chrome CDP + loopback server for instant HTML snapshots and Open in Browser.
import http from "http"; import fs from "fs"; import path from "path"; import os from "os"; import zlib from "zlib";
import { createHash, randomBytes } from "crypto"; import { execFile, execFileSync, spawn } from "child_process"; import { promisify } from "util"; import { pathToFileURL } from "url";
const shaOf = (buf) => createHash("sha256").update(buf || Buffer.alloc(0)).digest("hex").slice(0, 16);
import { HTML_WIDTH, MAX_BYTES, buildHtmlCsp, clampHtmlHeight, resolveProjectPath } from "./preview-core.js";
const execFileAsync = promisify(execFile);
const HC_BIN = [path.join(os.homedir(), ".local/bin/hc"), "/opt/homebrew/bin/hc", "/usr/local/bin/hc"].find((p) => fs.existsSync(p)) || "hc";
const REMOTE_LIMIT = 8 * 1024 * 1024 - 1, READ_REMOTE = 'root=$(realpath -- "$1") && file=$(realpath -- "$2") || exit 1; case "$file" in "${root%/}/"*) ;; *) exit 1 ;; esac; [ -f "$file" ] && head -c "$3" "$file"';
const READ_REMOTE_GZ = 'root=$(realpath -- "$1") && file=$(realpath -- "$2") || exit 1; case "$file" in "${root%/}/"*) ;; *) exit 1 ;; esac; [ -f "$file" ] || exit 1; if [ "$4" = "1" ] && command -v gzip >/dev/null 2>&1; then printf "G\\0"; head -c "$3" "$file" | gzip -1 -c; else printf "R\\0"; head -c "$3" "$file"; fi';
const REMOTE_META_AND_BODY = 'f=$(realpath -- "$1" 2>/dev/null || printf %s "$1"); d=$(dirname -- "$f"); r=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null || true); case "$d" in "$r"|"$r"/*) ;; *) r="$d" ;; esac; printf "%s\\0%s\\0---HERDR-BODY---\\0" "$f" "$r"; [ "$2" = "1" ] && [ -f "$f" ] && head -c "$3" "$f"';
const REMOTE_META_AND_BODY_GZ = 'f=$(realpath -- "$1" 2>/dev/null || printf %s "$1"); d=$(dirname -- "$f"); r=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null || true); case "$d" in "$r"|"$r"/*) ;; *) r="$d" ;; esac; printf "%s\\0%s\\0---HERDR-BODY---\\0" "$f" "$r"; if [ "$2" = "1" ] && [ -f "$f" ]; then if command -v gzip >/dev/null 2>&1; then printf "G\\0"; head -c "$3" "$f" | gzip -1 -c; else printf "R\\0"; head -c "$3" "$f"; fi; fi';
const MIME = { ".html": "text/html", ".htm": "text/html", ".css": "text/css", ".js": "application/javascript", ".mjs": "application/javascript", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf" };
const GZIP_EXTS = new Set([".html", ".htm", ".css", ".js", ".mjs", ".json", ".svg", ".xml", ".txt", ".map"]);
const rootCache = new Map();
const realCache = new Map();
const remoteAssetCache = new Map();
const inFlight = new Map();
const REMOTE_ASSET_TTL_MS = 60000, REMOTE_ASSET_MAX = 256;
function dedupe(k, fn) {
  if (!inFlight.has(k)) {
    const p = Promise.resolve().then(fn).finally(() => { if (inFlight.get(k) === p) inFlight.delete(k); });
    inFlight.set(k, p);
  }
  return inFlight.get(k);
}
function decodeTaggedPayload(buf) {
  if (!buf || buf.length < 2 || buf[1] !== 0) return buf;
  if (buf[0] === 0x47) return zlib.gunzipSync(buf.subarray(2)); // 'G\0' + gzip
  if (buf[0] === 0x52) return buf.subarray(2); // 'R\0' + raw
  return buf;
}
export function createSerialQueue() { let t = Promise.resolve(); return (fn) => { const p = t.then(fn, fn); t = p.catch(() => {}); return p; }; }
function findChrome(homeDir) {
  for (const d of ["/Applications", path.join(homeDir, "Applications")]) for (const n of ["Google Chrome", "Chromium", "Brave Browser", "Microsoft Edge"]) { const p = path.join(d, `${n}.app/Contents/MacOS/${n}`); if (fs.existsSync(p)) return p; }
  for (const n of ["google-chrome", "chromium", "chromium-browser", "msedge"]) { try { const p = execFileSync("which", [n], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim(); if (p) return p; } catch {} }
  throw new Error("Install Chrome or Chromium for HTML previews");
}
async function resolveRemoteRealpath(filePath, machine) {
  const k = `${machine}\0${filePath}`;
  const hit = realCache.get(k);
  if (hit && Date.now() - hit.at < 30000) return hit.val;
  try {
    const { stdout } = await execFileAsync(HC_BIN, ["exec", "--on", machine, "--timeout", "4", "--", "realpath", "--", filePath], { encoding: "utf8", timeout: 5000 });
    const val = stdout.trim() || filePath;
    realCache.set(k, { val, at: Date.now() });
    if (realCache.size > 200) realCache.delete(realCache.keys().next().value);
    return val;
  } catch { return filePath; }
}
async function projectRoot(filePath, machine) {
  const dir = machine ? path.posix.dirname(filePath) : path.dirname(fs.realpathSync(filePath)), k = `${machine}\0${dir}`;
  if (rootCache.has(k)) return rootCache.get(k);
  let root = dir;
  try {
    const cmd = machine ? [HC_BIN, ["exec", "--on", machine, "--timeout", "4", "--", "git", "-C", dir, "rev-parse", "--show-toplevel"]] : ["git", ["-C", dir, "rev-parse", "--show-toplevel"]];
    const { stdout } = await execFileAsync(cmd[0], cmd[1], { encoding: "utf8", timeout: 5000 });
    const out = stdout.trim();
    if (out && (dir === out || dir.startsWith(out + "/"))) root = out;
  } catch {}
  rootCache.set(k, root); if (rootCache.size > 200) rootCache.delete(rootCache.keys().next().value); return root;
}
async function readAsset(sess, rel) {
  const target = resolveProjectPath(sess.root, rel); if (!target) return null;
  if (sess.draft !== null && target === sess.file) return Buffer.from(sess.draft, "utf8");
  if (sess.machine) {
    const ck = `${sess.machine}\0${sess.root}\0${target}`;
    const cached = remoteAssetCache.get(ck);
    if (cached && Date.now() - cached.at < REMOTE_ASSET_TTL_MS) return cached.buf;
    return dedupe(`asset:${ck}`, async () => {
      const hitNow = remoteAssetCache.get(ck);
      if (hitNow && Date.now() - hitNow.at < REMOTE_ASSET_TTL_MS) return hitNow.buf;
      const wantGz = GZIP_EXTS.has(path.extname(target).toLowerCase()) ? "1" : "0";
      const { stdout } = await execFileAsync(HC_BIN, ["exec", "--on", sess.machine, "--timeout", "8", "--", "sh", "-c", READ_REMOTE_GZ, "html-preview", sess.root, target, String(REMOTE_LIMIT + 1), wantGz], { encoding: "buffer", maxBuffer: REMOTE_LIMIT + 8192, timeout: 10000 });
      const data = decodeTaggedPayload(stdout);
      if (!data || data.length > REMOTE_LIMIT) return null;
      remoteAssetCache.delete(ck);
      remoteAssetCache.set(ck, { buf: data, sha: shaOf(data), at: Date.now() });
      if (remoteAssetCache.size > REMOTE_ASSET_MAX) remoteAssetCache.delete(remoteAssetCache.keys().next().value);
      return data;
    });
  }
  const real = fs.realpathSync(target);
  if (real !== sess.root && !real.startsWith(sess.root + "/")) return null;
  const st = fs.statSync(real); return st.isFile() && st.size <= MAX_BYTES ? fs.readFileSync(real) : null;
}
export async function createHtmlDaemon({ stateFile, homeDir = os.homedir(), idleMs = 600000 }) {
  const token = randomBytes(24).toString("hex"), sessions = new Map(), serial = createSerialQueue();
  let lastAt = Date.now(), cdp = null, cdpBoot = null, chromeProc = null, profileDir = null, host = "";
  const killChrome = () => { try { cdp?.ws.close(); } catch {} cdp = null; try { chromeProc?.kill("SIGKILL"); } catch {} chromeProc = null; if (profileDir) { try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {} profileDir = null; } };
  async function ensureCdp() {
    if (cdp && cdp.ws.readyState === 1) return cdp;
    if (cdpBoot) return cdpBoot;
    cdpBoot = (async () => {
      killChrome(); profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-cdp-"));
      chromeProc = spawn(findChrome(homeDir), ["--headless=new", `--user-data-dir=${profileDir}`, "--remote-debugging-port=0", "--no-first-run", "--disable-extensions", "--no-proxy-server", "--hide-scrollbars", "--disable-background-networking", "--disable-sync", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
      const wsUrl = await new Promise((res, rej) => { let buf = ""; const tm = setTimeout(() => rej(new Error("Chrome startup timed out")), 15000); chromeProc.stderr.on("data", (d) => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) { clearTimeout(tm); res(m[1]); } }); chromeProc.on("exit", (c) => { clearTimeout(tm); cdp = null; rej(new Error(`Chrome exited (${c})`)); }); });
      const ws = new WebSocket(wsUrl); await new Promise((res, rej) => { ws.addEventListener("open", res, { once: true }); ws.addEventListener("error", () => rej(new Error("CDP WS failed")), { once: true }); });
      let mid = 0; const pend = new Map(), subs = new Set();
      ws.addEventListener("message", (ev) => { let m; try { m = JSON.parse(ev.data); } catch { return; } if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } else for (const fn of [...subs]) fn(m); });
      ws.addEventListener("close", () => { cdp = null; for (const p of pend.values()) p.rej(new Error("CDP closed")); pend.clear(); });
      const send = (method, params = {}, sid) => new Promise((res, rej) => { const i = ++mid; pend.set(i, { res, rej }); ws.send(JSON.stringify(sid ? { id: i, method, params, sessionId: sid } : { id: i, method, params })); });
      const { targetId } = await send("Target.createTarget", { url: "about:blank" }), { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      await send("Page.enable", {}, sessionId); await send("Network.enable", {}, sessionId); await send("Network.setBlockedURLs", { urls: ["https://*"] }, sessionId);
      cdp = { ws, send, sessionId, subs }; return cdp;
    })().finally(() => { cdpBoot = null; });
    return cdpBoot;
  }
  const MAX_SESSIONS = 64;
async function fetchRemoteMetaAndMain(filePath, machine, wantBytes = true, { fresh = false } = {}) {
  const rk = `${machine}\0${filePath}`;
  const hitReal = !fresh ? realCache.get(rk) : null;
  const realFresh = hitReal && Date.now() - hitReal.at < 60000 ? hitReal.val : null;
  if (realFresh) {
    const dir = path.posix.dirname(realFresh);
    const rootHit = rootCache.get(`${machine}\0${dir}`);
    if (rootHit) {
      const ck = `${machine}\0${rootHit}\0${realFresh}`;
      const assetHit = remoteAssetCache.get(ck);
      if (!wantBytes || (assetHit && Date.now() - assetHit.at < REMOTE_ASSET_TTL_MS)) {
        return { file: realFresh, root: rootHit, cached: true, sha: assetHit?.sha || "" };
      }
    }
  }
  return dedupe(`meta:${rk}:${wantBytes ? 1 : 0}:${fresh ? "f" : "c"}`, async () => {
    try {
      const { stdout } = await execFileAsync(
        HC_BIN,
        ["exec", "--on", machine, "--timeout", "8", "--", "sh", "-c", REMOTE_META_AND_BODY_GZ, "html-meta", filePath, wantBytes ? "1" : "0", String(REMOTE_LIMIT + 1)],
        { encoding: "buffer", maxBuffer: REMOTE_LIMIT + 8192, timeout: 10000 },
      );
      const marker = Buffer.from("\0---HERDR-BODY---\0", "utf8");
      const idx = stdout.indexOf(marker);
      if (idx > 0) {
        const head = stdout.subarray(0, idx).toString("utf8").split("\0");
        const file = (head[0] || filePath).trim();
        const root = (head[1] || path.posix.dirname(file)).trim();
        const dir = path.posix.dirname(file);
        const now = Date.now();
        realCache.set(rk, { val: file, at: now });
        if (realCache.size > 200) realCache.delete(realCache.keys().next().value);
        rootCache.set(`${machine}\0${dir}`, root);
        if (rootCache.size > 200) rootCache.delete(rootCache.keys().next().value);
        let sha = "";
        if (wantBytes) {
          const rawTail = stdout.subarray(idx + marker.length);
          const body = rawTail.length ? decodeTaggedPayload(rawTail) : rawTail;
          if (body.length <= REMOTE_LIMIT) {
            sha = shaOf(body);
            const ck = `${machine}\0${root}\0${file}`;
            remoteAssetCache.delete(ck);
            remoteAssetCache.set(ck, { buf: body, sha, at: now });
            if (remoteAssetCache.size > REMOTE_ASSET_MAX) remoteAssetCache.delete(remoteAssetCache.keys().next().value);
          }
        }
        return { file, root, cached: false, sha };
      }
    } catch {}
    const file = await resolveRemoteRealpath(filePath, machine);
    const root = await projectRoot(file, machine);
    return { file, root, cached: false, sha: "" };
  });
}
  const makeSession = async (filePath, machine, draft, staticMode, { fresh = false } = {}) => {
    const meta = machine
      ? await fetchRemoteMetaAndMain(filePath, machine, draft === null || draft === undefined, { fresh })
      : (() => { const f = fs.realpathSync(filePath); return { file: f, root: null, cached: false, sha: "" }; })();
    const finalRoot = meta.root ?? await projectRoot(meta.file, machine);
    const sid = randomBytes(12).toString("hex"), tok = randomBytes(16).toString("hex");
    const rel = path.posix.relative(finalRoot, meta.file).split("/").map(encodeURIComponent).join("/");
    sessions.set(sid, { file: meta.file, root: finalRoot, machine: machine || "", draft: draft ?? null, staticMode, tok, exp: Date.now() + (staticMode ? 60000 : 900000) });
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    return { sid, url: `http://${host}/s/${sid}/${rel}?__herdr_preview=${tok}`, cached: Boolean(meta.cached), sha: meta.sha || "" };
  };
  const readBody = (req) => new Promise((res, rej) => {
    const chunks = [];
    let size = 0, done = false;
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BYTES) { done = true; req.destroy(); rej(Object.assign(new Error("Body too large"), { statusCode: 413 })); return; }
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
    if (req.headers.host !== host) { res.writeHead(404); return res.end(); }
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
    if (req.headers["x-herdr-token"] !== token) { res.writeHead(403); return res.end(); }
    try {
      if (req.method === "GET" && u.pathname === "/health") return json(res, 200, { ok: true, pid: process.pid });
      const body = await readBody(req);
      if (req.method === "POST" && u.pathname === "/browse") {
        const s = await makeSession(body.path, body.on, null, false, { fresh: Boolean(body.fresh) });
        return json(res, 200, { url: s.url, cached: s.cached, sha: s.sha });
      }
      if (req.method === "POST" && u.pathname === "/revalidate") {
        if (!body.path || !body.on) return json(res, 400, { error: "Missing path or on" });
        const meta = await fetchRemoteMetaAndMain(body.path, body.on, true, { fresh: true });
        const prevSha = typeof body.prevSha === "string" ? body.prevSha : "";
        return json(res, 200, { ok: true, changed: Boolean(meta.sha && prevSha && meta.sha !== prevSha), sha: meta.sha || "" });
      }
      if (req.method === "POST" && u.pathname === "/prewarm") {
        const items = Array.isArray(body.items) ? body.items.slice(0, 6) : [];
        let queued = 0;
        for (const it of items) {
          if (it?.path && it?.on) {
            queued++;
            setImmediate(() => { fetchRemoteMetaAndMain(it.path, it.on, true).catch(() => {}); });
          }
        }
        return json(res, 200, { ok: true, queued });
      }
      if (req.method === "POST" && u.pathname === "/invalidate") {
        const targetPath = typeof body.path === "string" ? body.path : "";
        const machine = typeof body.on === "string" ? body.on : "";
        let cleared = 0;
        if (targetPath && machine) {
          const rk = `${machine}\0${targetPath}`;
          const resolved = realCache.get(rk)?.val || targetPath;
          if (realCache.delete(rk)) cleared++;
          for (const ck of [...remoteAssetCache.keys()]) {
            if (ck.startsWith(`${machine}\0`) && (ck.endsWith(`\0${targetPath}`) || ck.endsWith(`\0${resolved}`))) {
              remoteAssetCache.delete(ck);
              cleared++;
            }
          }
        }
        return json(res, 200, { ok: true, cleared });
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
          } finally { sessions.delete(sid); }
        });
        return json(res, 200, out);
      }
      res.writeHead(404); res.end();
    } catch (e) { json(res, Number.isInteger(e?.statusCode) ? e.statusCode : 500, { error: String(e?.message ?? e) }); }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port; host = `127.0.0.1:${port}`;
  if (stateFile) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify({ port, token, pid: process.pid, v: 3 }), { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  }
  const timer = setInterval(() => { const now = Date.now(); for (const [k, v] of sessions) if (v.exp < now) sessions.delete(k); if (now - lastAt > idleMs) close(); }, 30000);
  timer.unref();
  const close = () => { clearInterval(timer); killChrome(); srv.close(); if (stateFile) try { fs.unlinkSync(stateFile); } catch {} };
  return { port, token, host, close };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    const sf = process.argv[2];
    if (sf && fs.existsSync(sf)) {
      try {
        const st = JSON.parse(fs.readFileSync(sf, "utf8"));
        if (st?.v === 3 && st.pid && st.port && st.token && st.pid !== process.pid) {
          process.kill(st.pid, 0);
          const r = await fetch(`http://127.0.0.1:${st.port}/health`, { headers: { "x-herdr-token": st.token }, signal: AbortSignal.timeout(800) });
          if (r.ok) process.exit(0);
        }
      } catch {}
    }
    const d = await createHtmlDaemon({ stateFile: sf, homeDir: process.argv[3] });
    const bye = () => { d.close(); process.exit(0); };
    process.on("SIGTERM", bye);
    process.on("SIGINT", bye);
  })().catch((e) => { console.error(e); process.exit(1); });
}