// Self-contained native 120 FPS WKWebView daemon IPC bridge for local HTML tabs inside file-editor.
// Shares the exact persistent `herdr-webview` Swift daemon with `web-viewer` (zero duplicate native host).

import { mkdir, readFile } from "fs/promises";
import { appHome, exec, setShared, shared } from "herdr";
import { askHost } from "./host-files.js";
import { countHostStart } from "./link-router.js";
import { shouldRetryWebViewDaemonError } from "./workspace-core.js";

// As in web-viewer/main.js.
const HOST_VERSION = 11;
const dataRoot = () => `${appHome()}/data/web-viewer`;
const stateFile = () => `${dataRoot()}/daemon.json`;
const binaryPath = () => `${dataRoot()}/herdr-webview`;
const swiftSourcePath = () => `${appHome()}/mods/web-viewer/native/herdr-webview.swift`;

let cachedDaemon = null;
let daemonBoot = null;

function cleanFetchInit(init = {}) {
  const out = {};
  if (init?.method) out.method = String(init.method);
  if (init?.headers && typeof init.headers === "object") {
    const h = {};
    for (const [k, v] of Object.entries(init.headers)) {
      if (v !== undefined && v !== null) h[String(k)] = String(v);
    }
    out.headers = h;
  }
  if (init?.body !== undefined) out.body = init.body;
  return out;
}

function fetchWithTimeout(url, init = {}, ms = 4000, sleepFn = null) {
  const req = fetch(url, cleanFetchInit(init));
  const sleeper = typeof sleepFn === "function" ? sleepFn : sleepFn?.sleep?.bind(sleepFn);
  if (!sleeper || !(ms > 0)) return req;
  req.catch(() => {});
  return Promise.race([req, sleeper(ms).then(() => { throw new Error(`fetch timeout (${ms}ms)`); })]);
}

async function readLiveDaemon(sleepFn = null) {
  try {
    const st = JSON.parse(await readFile(stateFile(), "utf8"));
    if (st?.v !== HOST_VERSION || !st.port || !st.token) return null;
    const ask = (ms) => fetchWithTimeout(`http://127.0.0.1:${st.port}/health`, { headers: { "x-webview-token": st.token } }, ms, sleepFn);
    // On a busy Mac the answer comes late. A host taken for dead is replaced, and its pages go, with what was typed in them.
    const r = await ask(1500).catch((e) => { if (!/timeout/.test(e?.message)) throw e; return ask(8000); });
    if (!r.ok) return null;
    setShared("web.daemon", st);
    return st;
  } catch {
    return null;
  }
}

const shouldRetryDaemon = shouldRetryWebViewDaemonError;

export async function ensureWebViewDaemon(sleepFn = null, forceRefresh = false) {
  if (!forceRefresh) {
    const sh = shared("web.daemon");
    if (sh?.v === HOST_VERSION && sh.port && sh.token) { cachedDaemon = sh; return sh; }
    if (cachedDaemon?.port && cachedDaemon?.token) return cachedDaemon;
  }
  const live = await readLiveDaemon(sleepFn);
  if (live) { cachedDaemon = live; return live; }
  if (!daemonBoot) {
    const starts = countHostStart(shared("web.starts"));
    setShared("web.starts", starts);
    daemonBoot = (async () => {
      const root = dataRoot();
      const bin = binaryPath();
      const src = swiftSourcePath();
      const sf = stateFile();
      await mkdir(root, { recursive: true });
      const needBuild = await exec("sh", ["-c", '[ -x "$1" ] && [ ! "$2" -nt "$1" ]', "wv-check", bin, src], { timeout: 2000 })
        .then((r) => r.code !== 0, () => true);
      if (needBuild) {
        const recRoot = `${appHome()}/data/herdr-recovery`;
        const buildSh = `
SWIFTC=$(command -v swiftc 2>/dev/null || echo /usr/bin/swiftc)
[ -x "$SWIFTC" ] || exit 127
[ -f "$2" ] || exit 1
SRC_SIG=$(cksum "$2" 2>/dev/null || true)
TMP="$1.tmp.$$"
"$SWIFTC" -O "$2" -o "$TMP" -framework AppKit -framework WebKit -framework CoreGraphics -framework Security || { rm -f "$TMP"; exit 1; }
mkdir -p "$3" && chmod 700 "$3" 2>/dev/null || true
LOCK="$3/.op.lock"
TOK="$$-$(date +%s)-$RANDOM"
CAND="$LOCK.cand.$$.$RANDOM"
(umask 077 && printf '{"pid":%s,"host":"%s","token":"%s"}\\n' "$$" "$(hostname)" "$TOK" > "$CAND")
if ! ln "$CAND" "$LOCK" 2>/dev/null; then
  rm -f "$CAND" "$TMP"
  [ -x "$1" ] && exit 0 || exit 1
fi
rm -f "$CAND"
cleanup_lock() {
  if grep -q "\\"token\\":\\"$TOK\\"" "$LOCK" 2>/dev/null; then rm -f "$LOCK"; fi
  rm -f "$TMP"
}
trap cleanup_lock EXIT
if [ ! -f "$2" ] || [ "$(cksum "$2" 2>/dev/null || true)" != "$SRC_SIG" ]; then
  exit 0
fi
if [ ! -x "$1" ] || [ "$2" -nt "$1" ]; then
  mv -f "$TMP" "$1"
fi`;
        const build = await exec("sh", ["-c", buildSh, "wv-build", bin, src, recRoot], { timeout: 60000 });
        if (build.code !== 0) throw new Error(build.stderr?.trim() || "Failed to compile native WKWebView host");
      }
      await exec("sh", [
        "-c",
        'nohup "$1" "$2" "$3" </dev/null >"$3/daemon.log" 2>&1 &',
        "wv-boot",
        bin,
        sf,
        root,
      ], { timeout: 4000 });
      for (let i = 0; i < 80; i++) {
        const ok = await readLiveDaemon(sleepFn);
        if (ok) { cachedDaemon = ok; setShared("web.starts", { ...starts, up: true }); return ok; }
        if (sleepFn) await sleepFn(20);
        else await exec("sh", ["-c", "sleep 0.02"], { timeout: 1000 }).catch(() => {});
      }
      throw new Error("Native WKWebView host failed to start");
    })().finally(() => { daemonBoot = null; });
  }
  return daemonBoot;
}

export async function wvRequest(method, ep, body = null, { retry = true, sleepFn = null, timeoutMs = 4000 } = {}) {
  const st = await ensureWebViewDaemon(sleepFn, !retry);
  try {
    const init = { method, headers: { "x-webview-token": st.token } };
    if (body !== null) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const effTimeout = retry ? Math.min(timeoutMs, 1500) : timeoutMs;
    const r = await fetchWithTimeout(`http://127.0.0.1:${st.port}${ep}`, init, effTimeout, sleepFn);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(d?.error || `WebView HTTP ${r.status}`);
      err.httpStatus = r.status;
      throw err;
    }
    return d;
  } catch (e) {
    if (retry && shouldRetryDaemon(e)) {
      cachedDaemon = null;
      setShared("web.daemon", null);
      return wvRequest(method, ep, body, { retry: false, sleepFn, timeoutMs });
    }
    throw e;
  }
}

export async function wvOpen(tabId, target, rect, visible, appearance = "light", force = false, sleepFn = null, readRoot = null) {
  const isObj = target && typeof target === "object";
  const url = isObj ? target.url : (typeof target === "string" && /^https?:\/\//i.test(target) ? target : null);
  const file = isObj ? target.file : (!url && typeof target === "string" ? target : null);
  return wvRequest("POST", "/open", {
    tabId,
    ...(visible ? { activeTabId: tabId } : {}),
    ...(url ? { url } : {}),
    ...(file ? { file } : {}),
    ...(file && readRoot ? { readRoot } : {}),
    rect: rect || undefined,
    visible: Boolean(visible),
    appearance,
    force: Boolean(force),
  }, { sleepFn });
}

const askByFile = (ep, body, sleepFn) => askHost(dataRoot(), (shared("web.daemon") ?? cachedDaemon)?.port, ep, body, sleepFn);

export async function wvSync(tabId, rect, visible, appearance = "light", sleepFn = null) {
  const body = {
    tabId,
    ...(visible ? { activeTabId: tabId } : {}),
    rect: rect || undefined,
    visible: Boolean(visible),
    appearance,
  };
  return await askByFile("/sync", body, sleepFn) ?? wvRequest("POST", "/sync", body, { sleepFn, timeoutMs: 2500 });
}

export async function wvState(tabId, sleepFn = null) {
  if (!tabId) return null;
  return await askByFile("/state", { tabId }, sleepFn) ?? wvRequest("GET", `/state?tabId=${encodeURIComponent(tabId)}`, null, { retry: false, sleepFn, timeoutMs: 2000 });
}

export async function wvAction(tabId, action, sleepFn = null) {
  return wvRequest("POST", "/action", { tabId, action }, { sleepFn, timeoutMs: 3000 });
}

export async function wvAnnotate(tabId, mode = "toggle", sleepFn = null) {
  return wvRequest("POST", "/annotate", { tabId, mode }, { sleepFn, timeoutMs: 6000 });
}

export async function wvBackdrop(tabId, action = "capture", sleepFn = null, format = "png") {
  if (!tabId) return null;
  return wvRequest("POST", "/backdrop", { tabId, action, ...(action === "capture" ? { format } : {}) }, { retry: false, sleepFn, timeoutMs: 1200 });
}

export async function wvClose(tabId, sleepFn = null) {
  if (!tabId) return null;
  return wvRequest("POST", "/close", { tabId }, { retry: false, sleepFn, timeoutMs: 2000 }).catch(() => null);
}
