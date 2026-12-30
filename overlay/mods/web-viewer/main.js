// Native macOS WKWebView 120 FPS Docked Browser Mod for Herdr Workbench.
// Pairs a crisp 34px GPUI toolbar with the persistent `herdr-webview` Swift daemon
// (AppKit + WebKit + CoreGraphics, zero external dependencies, built-in Annotator v7 bridge).

import { View, div, image } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import {
  appHome, checking, exec, focused, home, layout, nextCommand, notify, panes, props, run,
  setShared, settings, shared, spaces, theme, window as app,
} from "herdr";
import { readFile } from "fs/promises";
import {
  TOOLBAR_HEIGHT, estimateStageRect, normalizeWebInput, rectSignature,
  resolveOwnPane, shouldCaptureOverlayBackdrop, shouldResyncFromDaemonState, shouldRetryWebViewDaemonError,
  shouldShowLiveWebView, shouldSkipWebSync, stageLeft, webTabLabel,
} from "./core.js";
import { HOST_GAVE_UP, WIDTH_NAMES, askHost, countHostStart, tellHost } from "./host-files.js";
import { openTunnel, tunnelTo } from "./port-tunnel.js";
import { resolveExternalOpenCommand, resolveRevealInFinderCommand, revealInFinderLabel } from "./open-command.js";
import { OPEN_OVERLAYS_KEY } from "./overlay-guard.js";
import {
  OVERLAY_PREP_ACK_KEY, OVERLAY_PREP_KEY, OVERLAY_PREWARM_KEY, WEB_PANEL_LIVE_KEY, ackOverlayPrep, clearWebPanelLive,
  cutoutsSignature, hasActiveOverlay, hasOpenDialog, isOverlayPrepPending, modsBeside, prepAckIdForHost, prewarmReqIdForHost,
  resolveOverlayPlan, setWebPanelLive,
} from "./web-panel-guard.js";
import {
  BACKDROP_COMMIT_WAIT_MS, BACKDROP_MODES, BACKDROP_SYNC_CAPTURE_BUDGET_MS, computeAlignedBackdropBox,
  hasCommittedBackdrop, isPrewarmBackdropExpired, remainingCommitWaitMs, resolveBackdropFormat, resolveBackdropMode,
  snapRectToBackingPixels,
} from "./backdrop-core.js";

// DAEMON_VERSION in herdr-webview.swift: one that still runs from before an update is not used.
const HOST_VERSION = 20;
const dataRoot = () => `${appHome()}/data/web-viewer`;
const stateFile = () => `${dataRoot()}/daemon.json`;
const binaryPath = () => `${dataRoot()}/herdr-webview`;
const swiftSourcePath = () => `${appHome()}/mods/web-viewer/native/herdr-webview.swift`;

function ownProps() {
  let p = props();
  if (typeof p === "string") { try { p = JSON.parse(p); } catch { p = null; } }
  return p && typeof p === "object" ? p : {};
}

function fetchWithTimeout(url, init = {}, ms = 4000, sleepFn = null) {
  const opts = {};
  if (init?.method) opts.method = String(init.method);
  if (init?.headers && typeof init.headers === "object") {
    const h = {};
    for (const [k, v] of Object.entries(init.headers)) if (v !== undefined && v !== null) h[String(k)] = String(v);
    opts.headers = h;
  }
  if (init?.body !== undefined) opts.body = init.body;
  const req = fetch(url, opts);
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
    const r = await ask(600).catch((e) => { if (!/timeout/.test(e?.message)) throw e; return ask(8000); });
    return r.ok ? st : null;
  } catch { return null; }
}

let bootPromise = null;
let cachedDaemon = null;
// Module-local pane ownership table (automatically wiped clean on mod hot-reload; never leaves stale dead tabIds!)
const livePaneOwners = new Map();
// The tabs that show a page through a tunnel, by their id: the last one to close ends it.
const tunnelTabs = new Map();

async function ensureDaemon(sleepFn, forceRefresh = false) {
  if ((app()?.platform ?? "macos") !== "macos") {
    throw new Error("原生 WKWebView 仅支持 macOS；可点击「↗ 外部」在系统浏览器打开");
  }
  if (!forceRefresh) {
    if (cachedDaemon?.port && cachedDaemon?.token) return cachedDaemon;
    const sh = shared("web.daemon");
    if (sh?.v === HOST_VERSION && sh.port && sh.token) { cachedDaemon = sh; return sh; }
  }
  const live = await readLiveDaemon(sleepFn);
  if (live) {
    cachedDaemon = live;
    try { setShared("web.daemon", { v: live.v, port: live.port, token: live.token }); } catch {}
    return live;
  }
  if (!bootPromise) {
    const starts = countHostStart(shared("web.starts"));
    setShared("web.starts", starts);
    bootPromise = (async () => {
      const bin = binaryPath();
      const src = swiftSourcePath();
      const root = dataRoot();
      const sf = stateFile();
      const recRoot = `${appHome()}/data/herdr-recovery`;
      // Compile on-demand if binary is missing or source changed (coordinated with .op.lock & source-sig), then launch daemon detached
      const bootSh = `mkdir -p "$3"
if [ ! -x "$1" ] || [ "$2" -nt "$1" ]; then
  SWIFTC=$(command -v swiftc 2>/dev/null || echo /usr/bin/swiftc)
  [ -x "$SWIFTC" ] || { echo "swiftc_missing" >&2; exit 127; }
  [ -f "$2" ] || exit 1
  SRC_SIG=$(cksum "$2" 2>/dev/null || true)
  TMP="$1.tmp.$$"
  "$SWIFTC" -O "$2" -o "$TMP" -framework AppKit -framework WebKit -framework CoreGraphics -framework Security || { rm -f "$TMP"; exit 1; }
  mkdir -p "$5" && chmod 700 "$5" 2>/dev/null || true
  LOCK="$5/.op.lock"
  TOK="$$-$(date +%s)-$RANDOM"
  CAND="$LOCK.cand.$$.$RANDOM"
  (umask 077 && printf '{"pid":%s,"host":"%s","token":"%s"}\\n' "$$" "$(hostname)" "$TOK" > "$CAND")
  if ln "$CAND" "$LOCK" 2>/dev/null; then
    rm -f "$CAND"
    if [ -f "$2" ] && [ "$(cksum "$2" 2>/dev/null || true)" = "$SRC_SIG" ] && { [ ! -x "$1" ] || [ "$2" -nt "$1" ]; }; then
      mv -f "$TMP" "$1"
    else
      rm -f "$TMP"
    fi
    if grep -q "\\"token\\":\\"$TOK\\"" "$LOCK" 2>/dev/null; then rm -f "$LOCK"; fi
  else
    rm -f "$CAND" "$TMP"
  fi
fi
[ -x "$1" ] || exit 1
nohup "$1" "$4" "$3" </dev/null >/dev/null 2>&1 &`;
      const r = await exec("sh", ["-c", bootSh, "wv-boot", bin, src, root, sf, recRoot], { timeout: 60000 });
      if (r.code !== 0) {
        throw new Error(r.stderr?.includes("swiftc_missing") ? "未检测到 Xcode Command Line Tools (swiftc)" : (r.stderr || "启动原生 WebView 引擎失败"));
      }
      for (let i = 0; i < 80; i++) {
        const ok = await readLiveDaemon(sleepFn);
        if (ok) {
          cachedDaemon = ok;
          setShared("web.starts", { ...starts, up: true });
          try { setShared("web.daemon", { v: ok.v, port: ok.port, token: ok.token }); } catch {}
          return ok;
        }
        if (sleepFn) { try { await sleepFn(20); } catch { break; } }
      }
      throw new Error("herdr-webview 守护进程启动超时");
    })().finally(() => { bootPromise = null; });
  }
  return bootPromise;
}

async function daemonReq(method, ep, payload, retry = true, sleepFn = null) {
  const st = await ensureDaemon(sleepFn, !retry);
  // Asked again when it is only slow, it would go back two pages.
  const once = ep === "/action" || ep === "/annotate";
  try {
    const init = { method, headers: { "x-webview-token": st.token } };
    if (method === "POST") { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(payload ?? {}); }
    // Loopback herdr-webview replies in 1-6ms; 1500ms catches stale/dead cached ports fast on first attempt
    const r = await fetchWithTimeout(`http://127.0.0.1:${st.port}${ep}`, init, retry && !once ? 1500 : 5000, sleepFn);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const err = new Error(d?.error || `HTTP ${r.status}`); err.httpStatus = r.status; throw err; }
    return d;
  } catch (e) {
    // On first attempt, retry ANY transport/timeout/401/403/5xx (incl. local proxy 502 on dead daemon port)
    if (retry && !(once && /fetch timeout/.test(e?.message)) && shouldRetryWebViewDaemonError(e)) {
      cachedDaemon = null;
      try { setShared("web.daemon", null); } catch {}
      return daemonReq(method, ep, payload, false, sleepFn);
    }
    throw e;
  }
}

const askByFile = (ep, body, cx) => askHost(dataRoot(), (cachedDaemon ?? shared("web.daemon"))?.port, ep, body, (ms) => cx.sleep(ms));

export default class WebViewer extends View {
  init(_p, cx) {
    const p = ownProps();
    this.handle = cx.focus_handle();
    this.tabId = `wv_${Math.random().toString(36).slice(2, 10)}`;
    this.paneId = p.pane || "";
    this.targetUrl = String(p.url || "");
    this.targetFile = String(p.file || "");
    this.readRoot = String(p.readRoot || "");
    // The ticket of the agent that had this tab made: the host asks before the page loads. An old one is that of a tab Herdr opens again for the person.
    this.agent = Date.now() - parseInt(p.agent, 10) < 180000 ? String(p.agent) : "";
    this.title = webTabLabel(this.targetFile || this.targetUrl);
    this.canGoBack = false;
    this.canGoForward = false;
    this.loading = true;
    this.zoom = 1.0;
    this.width = "";
    this.dark = null;
    this.error = "";
    this.disposed = false;
    this.opened = false;
    this.syncInFlight = false;
    this.lastSyncSig = "";
    this.stageSize = null;
    this.exactBounds = null;
    this.lastViewport = null;
    this.lastAppearance = "light";
    this.pendingSync = null;
    this.backdropRel = null;
    this.backdropRect = null;
    this.prevBackdropRel = null;
    this.prevBackdropRect = null;
    this.backdropReadyAt = 0;
    this._prewarmed = false;
    this._lastPrewarmReqId = "";
    this.picturePromise = null;
    this.backingScale = 2;
    this.tunnel = p.tunnel?.on ? p.tunnel : null;
    this.tunnelOrigin = this.tunnel ? new URL(this.targetUrl).origin : "";

    this.urlInput = InputState.new({
      value: this.targetFile || this.targetUrl,
      placeholder: "输入网址或本地 HTML 路径，回车打开…",
    });
    this.followTunnel();
    this.urlInput.on("submit", (_e, cx) => this.navigateFromInput(cx));

    if (checking()) return;

    // Capture viewport/appearance immediately and kick off /open at t=0ms (in parallel with Frame 1 layout!)
    // allowBind=false in init() so we NEVER lock onto an existing background web-viewer tab before GPUI focuses us.
    try {
      const vp = globalThis.window?.viewport_size?.();
      if (vp && vp.width > 0 && vp.height > 0) this.lastViewport = vp;
      const ap = globalThis.window?.appearance?.();
      if (ap) this.lastAppearance = ap;
    } catch {}
    if (this.targetUrl || this.targetFile) {
      this.scheduleSync(cx, false, { allowBind: false });
    }

    // 20ms local signature check (O(1), zero IPC when unchanged) so OVERLAY_PREP_KEY cutout/hide ACKs land in <=25ms;
    // keep state sync at 180ms while loading and 1200ms steady-state.
    this._tickCount = 0;
    this._pollTimer = cx.timer.every(20, (cx) => {
      if (this.disposed) return;
      this._tickCount += 1;
      if (app()?.visible === false) {
        // Still flush one visible->hidden transition so daemon hides cleanly & lastSyncSig resets to hidden
        if (this.opened && !this.lastSyncSig.includes("|0|")) {
          this.scheduleSync(cx, false, { allowBind: false });
        }
        return;
      }
      if (!this.paneId && this._renderedOnce) cx.notify();
      this.scheduleSync(cx, false, { allowBind: false });
      this.maybePrewarmBackdrop(cx);
      if (this.opened && this.tabId && this.lastSyncSig.includes("|1|")
        && !this.underOverlay()) {
        const now = Date.now();
        if (!this.failed && now - (this._webPanelLiveAt ?? 0) >= 5000) {
          this._webPanelLiveAt = now;
          setWebPanelLive("web-viewer", this.tabId, setShared, now);
        }
      }
      if (this._tickCount % (this.loading ? 9 : 60) === 0) this.syncStateTick(cx);
    });

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        try {
          if (cmd === "back") this.sendAction("back", cx);
          else if (cmd === "forward") this.sendAction("forward", cx);
          else if (cmd === "reload") this.sendAction("reload", cx);
          else if (cmd === "focus") { this.handle.focus(); this.sendAction("focus", cx); }
          else if (cmd === "find") this.sendAction("find", cx);
          else if (cmd === "annotate") this.toggleAnnotate(cx);
          else if (cmd === "zoom-in") this.sendAction("zoom-in", cx);
          else if (cmd === "zoom-out") this.sendAction("zoom-out", cx);
          else if (cmd === "zoom-reset") this.sendAction("zoom-reset", cx);
          else if (cmd === "width" || cmd === "scheme") this.sendAction(cmd, cx);
          else if (cmd === "open-external") this.openExternal(cx);
          else if (cmd === "reveal-finder") this.revealInFinder(cx);
          else if (cmd === "close") this.closeOwnPane();
        } catch {}
      }
    });
  }

  // Cmd+W in the page, from its host. Every copy on the screen hears it, and only the one whose page the host shows closes. Not
  // the pane with the keyboard: a click into a page does not move that.
  closeOwnPane() {
    if (!this.paneId || shared(WEB_PANEL_LIVE_KEY)?.tabId !== this.tabId || hasOpenDialog(shared(OPEN_OVERLAYS_KEY))) return;
    setShared("tabs-names.safeClose", { kind: "pane", paneId: this.paneId, at: Date.now() });
  }

  releaseClaimedPane() {
    if (!this.paneId) return;
    if (livePaneOwners.get(this.paneId) === this.tabId) {
      livePaneOwners.delete(this.paneId);
    }
  }

  claimPane(paneId) {
    if (!paneId) return;
    this.paneId = paneId;
    try {
      const all = new Set((panes() ?? []).map((p) => p.pane));
      for (const k of Array.from(livePaneOwners.keys())) {
        if (!all.has(k)) livePaneOwners.delete(k);
      }
    } catch {}
    livePaneOwners.set(paneId, this.tabId);
  }

  // A page that came through a tunnel is there only while the tunnel is: without it, another program here may answer at its
  // address. True when the page has to be loaded from a new port.
  followTunnel() {
    if (!this.tunnel) return false;
    if (!this.disposed) tunnelTabs.set(this.tabId, `${this.tunnel.on} ${this.tunnel.port}`);
    const t = tunnelTo(this.tunnel), through = this.targetUrl.startsWith(`${this.tunnelOrigin}/`);
    this.cut = through && !t;
    const origin = t && this.tunnelOrigin.replace(/\d+$/, String(t.local));
    if (!origin || origin === this.tunnelOrigin) return false;
    if (through) {
      this.targetUrl = origin + this.targetUrl.slice(this.tunnelOrigin.length);
      this.urlInput.set_value?.(this.targetUrl);
    }
    this.tunnelOrigin = origin;
    return through;
  }

  reconnect(cx) {
    this.connecting = true;
    this.cutWhy = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try { await openTunnel(this.tunnel); } catch (e) { this.cutWhy = e.message; }
      this.connecting = false;
      cx.notify();
    });
  }

  async close(cx) {
    this.disposed = true;
    this._webPanelLiveAt = 0;
    clearWebPanelLive("web-viewer", this.tabId, shared, setShared);
    this.pendingSync = null;
    this._pollTimer?.cancel?.();
    const closing = this.closePage(cx);
    if (this.tunnel) {
      const mine = tunnelTabs.get(this.tabId), t = tunnelTo(this.tunnel);
      tunnelTabs.delete(this.tabId);
      if (t && ![...tunnelTabs.values()].includes(mine)) run("terminal.kill", { terminal: t.address });
    }
    this.urlInput?.release?.();
    this.releaseClaimedPane();
    await closing;
  }

  async closePage(cx) {
    const tid = this.tabId;
    const sleepFn = cx?.sleep ? (ms) => cx.sleep(ms) : null;
    try {
      const port = (cachedDaemon ?? shared("web.daemon"))?.port;
      if (await tellHost(dataRoot(), port, "/close", { tabId: tid })) return;
      const st = cachedDaemon || shared("web.daemon") || await readLiveDaemon(sleepFn);
      if (!st) return;
      await fetchWithTimeout(`http://127.0.0.1:${st.port}/close`, {
        method: "POST",
        headers: { "x-webview-token": st.token, "Content-Type": "application/json" },
        body: JSON.stringify({ tabId: tid }),
      }, 800, sleepFn);
    } catch {}
  }

  findOwnTab(allowBind = false) {
    const claimed = Object.fromEntries(livePaneOwners.entries());
    const res = resolveOwnPane({
      currentPaneId: this.paneId,
      allPanes: panes() ?? [],
      allSpaces: spaces() ?? [],
      focusedInfo: focused(),
      claimedPanes: claimed,
      ownTabId: this.tabId,
      allowBind,
    });
    if (res.paneId && res.paneId !== this.paneId) {
      this.claimPane(res.paneId);
    }
    return res;
  }

  computeCurrentRect() {
    try {
      const vp = globalThis.window?.viewport_size?.();
      if (vp && vp.width > 0 && vp.height > 0) this.lastViewport = vp;
      const ap = globalThis.window?.appearance?.();
      if (ap) this.lastAppearance = ap;
    } catch {}
    // The sidebar or the size of the letters changed by a key: no move of the mouse says where the page is now.
    const b = this.exactBounds, zoom = Number(settings()?.zoom) || 1, left = stageLeft(layout(), zoom);
    if (b && (b.left !== left || b.zoom !== zoom)) this.exactBounds = { ...b, x: b.x + left - b.left, y: b.y * zoom / b.zoom, left, zoom };
    return estimateStageRect({
      exactBounds: this.exactBounds,
      stageSize: this.stageSize,
      viewportSize: this.lastViewport,
      layoutTree: layout(),
      uiZoom: Number(settings()?.zoom) || 1,
    });
  }

  // Is a menu or a dialog over the page without a known cutout rect? Cutouts keep NSPanel live with 0ms flash.
  overlayPlan(rect = this.rect) {
    return resolveOverlayPlan(shared(OPEN_OVERLAYS_KEY), shared(OVERLAY_PREP_KEY), rect);
  }

  underOverlay(rect = this.rect) {
    return this.overlayPlan(rect).mode === "hide";
  }

  // Captures a static PNG backdrop into GPUI wv-stage (either prewarmed behind opaque NSPanel or on fallback hide).
  takePicture(job, cx, { prewarm = false } = {}) {
    const mine = this.picture = {};
    const runCapture = (async () => {
      const bd = await askByFile("/backdrop", { tabId: this.tabId, action: "capture", format: job.backdropFormat }, cx);
      if (this.picture !== mine) return false;
      this.picture = null;
      this.picturePromise = null;
      if (!bd?.backdropRel || this.disposed) return false;
      if (this.backdropRel && this.backdropRel !== bd.backdropRel) {
        this.prevBackdropRel = this.backdropRel;
        this.prevBackdropRect = this.backdropRect;
      }
      this.backdropRel = bd.backdropRel;
      this.backdropRect = job.rect ?? this.rect;
      this.backdropReadyAt = Date.now();
      this._prewarmed = Boolean(prewarm && !this.underOverlay());
      cx.notify();
      return true;
    })();
    this.picturePromise = runCapture;
    return runCapture;
  }

  // Pre-captures & decodes a PNG backdrop behind the opaque NSPanel on tab-bar hover, expiring automatically when unused.
  maybePrewarmBackdrop(cx) {
    if (this.disposed || checking() || !this.opened || this.syncInFlight || !this.lastSyncSig.includes("|1|")) return;
    const now = Date.now();
    if (this._prewarmed && isPrewarmBackdropExpired(true, this.backdropReadyAt, now)) {
      this.dropPicture(cx);
    }
    if (this.overlayPlan().mode !== "live" || app()?.visible === false) return;
    const reqId = prewarmReqIdForHost(shared(OVERLAY_PREWARM_KEY), "web-viewer", this.tabId, now);
    if (!reqId || reqId === this._lastPrewarmReqId) return;
    this._lastPrewarmReqId = reqId;
    if (this.picture || !this.rect) return;
    if (resolveBackdropMode(shared("web.overlayBackdropMode")) === BACKDROP_MODES.HIDE_ONLY) return;
    const backdropFormat = resolveBackdropFormat(shared("web.overlayBackdropFormat"));
    cx.spawn((cx) => this.takePicture({ rect: this.rect, backdropFormat }, cx, { prewarm: true }));
  }

  // The host removes the file when it shows the page again.
  forgetPicture() {
    this.picture = null;
    this.picturePromise = null;
    this.backdropRel = null;
    this.backdropRect = null;
    this.prevBackdropRel = null;
    this.prevBackdropRect = null;
    this.backdropReadyAt = 0;
    this._prewarmed = false;
  }

  dropPicture(cx) {
    this.forgetPicture();
    askByFile("/backdrop", { tabId: this.tabId, action: "clear" }, cx);
  }

  scheduleSync(cx, forceOpen = false, { allowBind = true } = {}) {
    if (this.disposed || checking() || (this.cut && !this.opened)) return;
    if (this.error === HOST_GAVE_UP && !forceOpen && !shared("web.daemon")) return;
    const { myTabId, inActiveSpace, isActiveTab } = this.findOwnTab(allowBind);
    const rawRect = this.computeCurrentRect();
    const rect = this.rect = rawRect ? snapRectToBackingPixels(rawRect, this.backingScale || 2) : null;
    if (this._prewarmed && this.backdropRect && rect && (this.backdropRect.x !== rect.x || this.backdropRect.y !== rect.y || this.backdropRect.w !== rect.w || this.backdropRect.h !== rect.h)) {
      this.dropPicture(cx);
    }
    const prep = shared(OVERLAY_PREP_KEY);
    const prepReqId = prepAckIdForHost(prep, "web-viewer", this.tabId);
    const plan = resolveOverlayPlan(shared(OPEN_OVERLAYS_KEY), prep, rect);
    const hiddenByOverlay = plan.mode === "hide";
    const cutouts = plan.cutouts;
    const beside = plan.beside;
    const backdropMode = resolveBackdropMode(shared("web.overlayBackdropMode"));
    const backdropFormat = resolveBackdropFormat(shared("web.overlayBackdropFormat"));
    const visible = shouldShowLiveWebView({
      isActiveSpace: inActiveSpace,
      isActiveTab,
      windowVisible: app()?.visible !== false,
      hasBlockingOverlay: hiddenByOverlay,
      hasValidRect: Boolean(rect),
      disposed: this.disposed || this.cut,
    });
    const captureBackdrop = backdropMode !== BACKDROP_MODES.HIDE_ONLY && shouldCaptureOverlayBackdrop({
      isActive: inActiveSpace && isActiveTab,
      windowVisible: app()?.visible !== false,
      hiddenByOverlay,
      hasValidRect: Boolean(rect),
      panelOpened: this.opened,
      alreadyHasBackdrop: Boolean(this.backdropRel && !this._prewarmed),
      disposed: this.disposed,
    });
    const keepBackdrop = Boolean(backdropMode !== BACKDROP_MODES.HIDE_ONLY && hiddenByOverlay && inActiveSpace && isActiveTab && this.backdropRel);
    const sig = `${rectSignature(rect, visible, this.tabId, this.lastAppearance)}|${beside}|${cutoutsSignature(cutouts)}`;
    const needsPrepAck = Boolean(prepReqId && prepReqId !== this._lastAckedPrepReqId);
    if (!needsPrepAck && shouldSkipWebSync({
      forceOpen,
      opened: this.opened,
      syncInFlight: this.syncInFlight,
      hasPendingSync: Boolean(this.pendingSync),
      sig,
      lastSyncSig: this.lastSyncSig,
    })) return;
    if (forceOpen) this.going = {};
    this.pendingSync = { rect, visible, forceOpen: forceOpen || Boolean(this.pendingSync?.forceOpen), sig, captureBackdrop, keepBackdrop, backdropFormat, prepReqId, beside, cutouts, herdrTabId: myTabId || "" };
    if (this.syncInFlight) return;
    this.flushSync(cx);
  }

  flushSync(cx) {
    if (this.syncInFlight || !this.pendingSync || this.disposed) return;
    const job = this.pendingSync, { going, commands } = this, ep = (!this.opened || job.forceOpen) ? "/open" : "/sync";
    this.pendingSync = null;
    this.syncInFlight = true;
    cx.spawn(async (cx) => {
      try {
        if (ep === "/sync" && !job.visible) {
          if (job.captureBackdrop) {
            const now = Date.now();
            if (hasCommittedBackdrop(this.backdropRel, this.backdropReadyAt, now, BACKDROP_COMMIT_WAIT_MS)) {
              // Reuse already-decoded prewarmed backdrop without swapping files mid-overlay (avoids decode white flash).
              this._prewarmed = false;
            } else {
              const budgetEnd = now + BACKDROP_SYNC_CAPTURE_BUDGET_MS;
              const pendingPic = this.picturePromise || this.takePicture(job, cx);
              await Promise.race([pendingPic, cx.sleep(BACKDROP_SYNC_CAPTURE_BUDGET_MS)]);
              if (!this.disposed && !(this.pendingSync?.visible) && this.backdropRel) {
                this._prewarmed = false;
                const commitLeft = Math.min(
                  remainingCommitWaitMs(this.backdropReadyAt, Date.now(), BACKDROP_COMMIT_WAIT_MS),
                  Math.max(16, budgetEnd - Date.now()),
                );
                if (commitLeft > 0) await cx.sleep(commitLeft);
              }
            }
          } else if (!job.keepBackdrop && !job.captureBackdrop && this.backdropRel) {
            this.dropPicture(cx);
          }
        }
        const body = ep === "/open"
          ? {
            tabId: this.tabId,
            url: this.targetUrl || undefined,
            file: this.targetFile || undefined,
            readRoot: this.readRoot || undefined,
            rect: job.rect || undefined,
            visible: job.visible,
            appearance: this.lastAppearance,
            force: Boolean(job.forceOpen),
            beside: job.beside,
            cutouts: job.cutouts ?? [],
            ...(job.visible && job.herdrTabId ? { herdrTabId: job.herdrTabId } : {}),
            agent: this.agent || undefined,
          }
          : {
            tabId: this.tabId,
            ...(job.visible ? { activeTabId: this.tabId, beside: job.beside, cutouts: job.cutouts ?? [], ...(job.herdrTabId ? { herdrTabId: job.herdrTabId } : {}) } : {}),
            rect: job.rect || undefined,
            visible: job.visible,
            appearance: this.lastAppearance,
          };
        const res = (ep === "/sync" && await askByFile(ep, body, cx)) || await daemonReq("POST", ep, body, true, (ms) => cx.sleep(ms));
        const slotMismatch = job.visible && typeof res?.tabId === "string" && res.tabId && res.tabId !== this.tabId;
        if (job.visible && ((ep === "/sync" && res?.exists === false) || (ep === "/sync" && slotMismatch)) && (this.targetUrl || this.targetFile)) {
          // Daemon restarted or evicted slot: transparently re-open on next flush
          this.opened = false;
          this.lastSyncSig = "";
          this.pendingSync = { rect: job.rect, visible: job.visible, forceOpen: false, sig: job.sig };
          return;
        }
        this.opened = true;
        if (this.going === going) this.going = null;
        this.lastSyncSig = commands === this.commands ? job.sig : "";
        if (job.visible) {
          if (res?.failed) {
            this._webPanelLiveAt = 0;
            clearWebPanelLive("web-viewer", this.tabId, shared, setShared);
          } else {
            this._webPanelLiveAt = Date.now();
            setWebPanelLive("web-viewer", this.tabId, setShared, this._webPanelLiveAt);
          }
          if (job.prepReqId && job.prepReqId !== this._lastAckedPrepReqId && (job.cutouts?.length > 0 || job.beside?.length > 0)) {
            this._lastAckedPrepReqId = job.prepReqId;
            ackOverlayPrep(job.prepReqId, "web-viewer", setShared, true);
          }
        } else {
          this._webPanelLiveAt = 0;
          clearWebPanelLive("web-viewer", this.tabId, shared, setShared);
          if (job.prepReqId && job.prepReqId !== this._lastAckedPrepReqId) {
            this._lastAckedPrepReqId = job.prepReqId;
            ackOverlayPrep(job.prepReqId, "web-viewer", setShared, true);
          }
        }
        if (!job.visible && this.pendingSync && !this.pendingSync.visible && !this.pendingSync.forceOpen && this.pendingSync.sig === job.sig) {
          this.pendingSync = null;
        }
        this.applyRemoteState(res);
        // While something else is open over the page, as the palette of Herdr, the picture stays.
        if (job.visible && res?.panelVisible !== false && !this._prewarmed) this.forgetPicture();
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.loading = false;
        if (this.going) this.opened = false; // the address has not arrived: the timer opens it again
        clearWebPanelLive("web-viewer", this.tabId, shared, setShared);
      } finally {
        this.syncInFlight = false;
        if (this.disposed) this.closePage(cx); // closed while the host was opening it
        cx.notify();
        // The timer asked again while this one was under way. Sent again each time, a slow answer would never end it.
        const next = this.pendingSync;
        if (next && shouldSkipWebSync({ forceOpen: next.forceOpen, opened: this.opened, sig: next.sig, lastSyncSig: this.lastSyncSig })) this.pendingSync = null;
        if (this.pendingSync && !this.disposed) this.flushSync(cx);
      }
    });
  }

  applyRemoteState(res) {
    if (!res || typeof res !== "object") return;
    if (typeof res.tabId === "string" && res.tabId && res.tabId !== this.tabId) return;
    if (typeof res.canGoBack === "boolean") this.canGoBack = res.canGoBack;
    if (typeof res.canGoForward === "boolean") this.canGoForward = res.canGoForward;
    if (typeof res.loading === "boolean") this.loading = res.loading;
    if (typeof res.zoom === "number" && res.zoom > 0) this.zoom = res.zoom;
    if (typeof res.width === "string") this.width = res.width;
    if (typeof res.dark === "boolean") this.dark = res.dark;
    if (typeof res.title === "string" && res.title) this.title = res.title;
    if (typeof res.error === "string") this.error = res.error;
    if (typeof res.failed === "boolean") this.failed = res.failed;
    if (res.byAgent === false) this.agent = "";
    // Until the host has the address given last, it answers with the page before.
    if (typeof res.url === "string" && res.url && res.url !== this.targetUrl && !this.targetFile && !this.going) {
      this.targetUrl = res.url;
      this.urlInput.set_value?.(res.url);
    }
  }

  syncStateTick(cx) {
    if (!this.opened || this.syncInFlight) return;
    const { inActiveSpace, isActiveTab } = this.findOwnTab();
    if (!inActiveSpace || !isActiveTab) return;
    const expectVisible = shouldShowLiveWebView({
      isActiveSpace: inActiveSpace,
      isActiveTab,
      windowVisible: app()?.visible !== false,
      hasBlockingOverlay: this.underOverlay(),
      hasValidRect: Boolean(this.computeCurrentRect()),
      disposed: this.disposed || this.cut,
    });
    cx.spawn(async (cx) => {
      try {
        const res = await askByFile("/state", { tabId: this.tabId }, cx) ?? await daemonReq("GET", `/state?tabId=${encodeURIComponent(this.tabId)}`, null, false, (ms) => cx.sleep(ms));
        if (shouldResyncFromDaemonState({ expectVisible, ownTabId: this.tabId, daemonState: res })) {
          if (res?.exists === false && (this.targetUrl || this.targetFile)) {
            this.opened = false;
          }
          this.lastSyncSig = "";
          this.scheduleSync(cx, false);
          return;
        }
        if (res?.panelVisible && !this.syncInFlight && this.lastSyncSig.includes("|1|") && !this._prewarmed) this.forgetPicture();
        const prevLoading = this.loading, prevTitle = this.title, prevBack = this.canGoBack, prevFwd = this.canGoForward, prevError = this.error, prevFailed = Boolean(this.failed);
        this.applyRemoteState(res);
        if (prevLoading !== this.loading || prevTitle !== this.title || prevBack !== this.canGoBack || prevFwd !== this.canGoForward || prevError !== this.error) {
          cx.notify();
        }
        if (prevFailed !== Boolean(this.failed)) {
          this.lastSyncSig = "";
          this.scheduleSync(cx, false);
        }
      } catch {
        // Daemon exited/restarted or heartbeat failed transiently: force re-sync on next tick
        if (!this.disposed && expectVisible) {
          this.lastSyncSig = "";
          clearWebPanelLive("web-viewer", this.tabId, shared, setShared);
        }
      }
    });
  }

  navigateFromInput(cx) {
    const norm = normalizeWebInput(this.urlInput.value(), focused()?.cwd || home());
    if (!norm) return;
    if (this._prewarmed) this.dropPicture(cx);
    this.targetUrl = norm.url;
    this.targetFile = norm.file;
    this.agent = "";
    this.title = webTabLabel(norm.file || norm.url);
    this.loading = true;
    this.error = "";
    cx.notify();
    this.scheduleSync(cx, true);
  }

  async ensureTabOpenForCommand(cx) {
    if (!(this.targetUrl || this.targetFile)) return;
    const rect = this.computeCurrentRect();
    const res = await daemonReq("POST", "/open", {
      tabId: this.tabId,
      url: this.targetUrl || undefined,
      file: this.targetFile || undefined,
      readRoot: this.readRoot || undefined,
      rect: rect || undefined,
      visible: true,
      appearance: this.lastAppearance,
      force: false,
    }, true, (ms) => cx.sleep(ms));
    this.opened = true;
    this.applyRemoteState(res);
  }

  async command(ep, body, cx) {
    const ask = () => daemonReq("POST", ep, { tabId: this.tabId, ...body }, true, (ms) => cx.sleep(ms));
    try {
      return await ask().catch(async (e) => {
        if (e?.httpStatus !== 404 || !(this.targetUrl || this.targetFile) || this.disposed) throw e;
        await this.ensureTabOpenForCommand(cx);
        return ask();
      });
    } finally {
      // It may have shown the page, and the person is in another tab by now, or has closed this one.
      this.lastSyncSig = "";
      this.commands = {}; // for a sync that is under way
      if (this.disposed) this.closePage(cx);
    }
  }

  sendAction(action, cx, extra = {}) {
    if (this.cut) { if (action === "reload" && !this.connecting) this.reconnect(cx); return; }
    if (this._prewarmed && action !== "focus") this.dropPicture(cx);
    cx.spawn(async (cx) => {
      try {
        this.applyRemoteState(await this.command("/action", { action, ...extra }, cx));
        cx.notify();
      } catch (e) {
        notify({ title: "操作失败", body: String(e?.message ?? e), level: "warning", timeout: 2200 });
      }
    });
  }

  toggleAnnotate(cx) {
    if (this.cut) return;
    cx.spawn(async (cx) => {
      try {
        await this.command("/annotate", { mode: "toggle" }, cx);
      } catch (e) {
        notify({ title: "开启标注失败", body: String(e?.message ?? e), level: "error", timeout: 2600 });
      }
    });
  }

  openExternal(cx) {
    const target = this.targetFile || this.targetUrl;
    if (!target || this.cut) return;
    cx.spawn(async () => {
      const cmd = resolveExternalOpenCommand(target, shared("web.externalBrowser"), app()?.platform ?? "macos");
      await exec(cmd.command, cmd.args, { timeout: 5000 }).catch(() => null);
    });
  }

  revealInFinder(cx) {
    if (!this.targetFile) return;
    cx.spawn(async () => {
      const cmd = resolveRevealInFinderCommand(this.targetFile, app()?.platform ?? "macos");
      if (cmd) await exec(cmd.command, cmd.args, { timeout: 5000 }).catch(() => null);
    });
  }

  render(cx) {
    const t = theme();
    const wasRendered = Boolean(this._renderedOnce);
    this._renderedOnce = true;
    // Only while it is drawn is the active tab its own: of two tabs opened together, the first would take the pane of the second.
    if (!this.paneId) this.findOwnTab(true);
    const plan = this.overlayPlan();
    const prepReq = shared(OVERLAY_PREP_KEY)?.reqId || "";
    const overlaySig = `${plan.mode}:${plan.beside}:${cutoutsSignature(plan.cutouts)}:${prepReq}`;
    if (!checking() && wasRendered && this._lastOverlaySig !== overlaySig) {
      this._lastOverlaySig = overlaySig;
      this.scheduleSync(cx, false);
    } else {
      this._lastOverlaySig = overlaySig;
    }
    if (!checking() && wasRendered && plan.mode === "live") this.maybePrewarmBackdrop(cx);
    if (this.followTunnel()) this.scheduleSync(cx, true);
    try {
      const vp = globalThis.window?.viewport_size?.();
      if (vp && vp.width > 0 && vp.height > 0) this.lastViewport = vp;
      const ap = globalThis.window?.appearance?.();
      if (ap) this.lastAppearance = ap;
    } catch {}

    const btn = (id, label, onClick, { disabled = false, accent = false } = {}) =>
      h_flex().id(id).h(24).px(8).flex_none().items_center().rounded(6).text_size(11).whitespace_nowrap()
        .when(disabled, (e) => e.text_color(t.dim).opacity(0.45))
        .when(!disabled && accent, (e) => e.cursor_pointer().bg(t.solid).text_color(t.solid_foreground).font_medium())
        .when(!disabled && !accent, (e) => e.cursor_pointer().bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .when(!disabled, (e) => e.on_click((_ev, cx) => onClick(cx)))
        .child(label);

    const zoomPct = `${Math.round((this.zoom || 1) * 100)}%`;
    const narrow = (this.stageSize?.width ?? 800) < 480;

    return v_flex().id("wv-root").size_full().min_w(0).min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground)
      .track_focus(this.handle)
      .child(
        h_flex().id("wv-bar").h(TOOLBAR_HEIGHT).min_w(0).px(narrow ? 6 : 8).gap(narrow ? 4 : 6).flex_none().items_center().overflow_hidden()
          .bg(t.surface ?? t.background).border_b(1).border_color(t.border)
          .child(btn("wv-back", "←", (cx) => this.sendAction("back", cx), { disabled: !this.canGoBack }))
          .child(btn("wv-fwd", "→", (cx) => this.sendAction("forward", cx), { disabled: !this.canGoForward }))
          .child(btn("wv-reload", this.loading ? "…" : "↻", (cx) => this.sendAction("reload", cx)))
          .child(
            h_flex().flex_1().min_w(48).h(24).px(narrow ? 6 : 8).items_center().overflow_hidden().rounded(6).bg(t.raised).border_1().border_color(t.border)
              .child(Input.new(this.urlInput).flex_1().min_w(0).text_size(12).text_color(t.foreground))
          )
          .when(!narrow, (el) => el
            .child(btn("wv-zout", "−", (cx) => this.sendAction("zoom-out", cx)))
            .child(btn("wv-zrst", zoomPct, (cx) => this.sendAction("zoom-reset", cx)))
            .child(btn("wv-zin", "+", (cx) => this.sendAction("zoom-in", cx)))
            .child(btn("wv-width", WIDTH_NAMES[this.width] ?? "全宽", (cx) => this.sendAction("width", cx)))
            .child(btn("wv-scheme", (this.dark ?? this.lastAppearance.includes("dark")) ? "深色" : "浅色", (cx) => this.sendAction("scheme", cx)))
            .child(btn("wv-annot", "🎯 标注", (cx) => this.toggleAnnotate(cx), { accent: true })))
          .when(Boolean(this.targetFile) && !narrow, (el) => el.child(btn("wv-finder", revealInFinderLabel(app()?.platform ?? "macos"), (cx) => this.revealInFinder(cx))))
          .child(btn("wv-ext", narrow ? "↗" : "↗ 外部", (cx) => this.openExternal(cx)))
      )
      .child(
        v_flex().id("wv-stage").relative().flex_1().min_w(0).min_h(0).w_full().items_center().justify_center().gap(8).overflow_hidden().bg(t.background)
          .on_size_change((size, cx) => {
            if (!size || size.width <= 0 || size.height <= 0) return;
            try {
              const vp = globalThis.window?.viewport_size?.();
              if (vp && vp.width > 0 && vp.height > 0) this.lastViewport = vp;
            } catch {}
            const changed = !this.stageSize || Math.abs(this.stageSize.width - size.width) > 0.5 || Math.abs(this.stageSize.height - size.height) > 0.5;
            if (!changed) return;
            this.stageSize = { width: size.width, height: size.height };
            // Reset exactBounds if stage resized past viewport (e.g. sidebar collapsed / pane zoomed) until next pointer move
            if (this.exactBounds) {
              const vpW = Number(this.lastViewport?.width) || 0;
              const vpH = Number(this.lastViewport?.height) || 0;
              if ((vpW > 0 && this.exactBounds.x + size.width > vpW + 2) || (vpH > 0 && this.exactBounds.y + size.height > vpH + 2)) {
                this.exactBounds = null;
              } else {
                this.exactBounds = { ...this.exactBounds, width: size.width, height: size.height };
              }
            }
            this.scheduleSync(cx, false);
          })
          .on_window_mouse_move((ev, cx) => {
            const b = ev?.bounds;
            if (!b || !(b.width > 20) || !(b.height > 20)) return;
            const prev = this.exactBounds;
            if (prev && Math.abs(prev.x - b.x) < 1 && Math.abs(prev.y - b.y) < 1 && Math.abs(prev.width - b.width) < 1 && Math.abs(prev.height - b.height) < 1) {
              return;
            }
            const zoom = Number(settings()?.zoom) || 1;
            this.exactBounds = { x: b.x, y: b.y, width: b.width, height: b.height, left: stageLeft(layout(), zoom), zoom };
            this.scheduleSync(cx, false);
          })
          .when(Boolean(this.cut), (el) => el
            .child(div().w_full().max_w(520).px(16).text_center().text_size(13).font_medium().text_color(t.foreground).child(this.connecting ? `正在连接 ${this.tunnel.on}:${this.tunnel.port}…` : `到 ${this.tunnel.on}:${this.tunnel.port} 的隧道断开了，网页先隐藏。`))
            .when(Boolean(this.cutWhy), (el) => el.child(div().w_full().max_w(520).px(16).text_center().text_size(12).text_color(t.blocked).child(this.cutWhy)))
            .child(btn("wv-reconnect", "重新连接", (cx) => this.reconnect(cx), { accent: true, disabled: this.connecting })))
          .when(Boolean(this.error) && !this.cut, (el) => el
            .child(div().w_full().max_w(520).px(16).text_center().text_size(13).font_medium().text_color(t.blocked).child(`原生 WebView 加载失败：${this.error}`))
            .child(h_flex().gap(8).flex_wrap().justify_center().px(12)
              .child(btn("wv-err-retry", "重试", (cx) => { setShared("web.starts", null); this.scheduleSync(cx, true); }))
              .child(btn("wv-err-ext", "↗ 外部浏览器打开", (cx) => this.openExternal(cx), { accent: true }))))
          .when(!this.error && !this.cut && Boolean(this.backdropRel), (el) => {
            const z = Number(settings()?.zoom) || 1;
            const renderImg = (rel, rect) => {
              const box = computeAlignedBackdropBox(rect, this.exactBounds, z);
              return box
                ? image(rel).absolute().left(box.left).top(box.top).w(box.width).h(box.height)
                : image(rel).w(rect ? rect.w / z : "100%").h(rect ? rect.h / z : "100%");
            };
            return el
              .when(Boolean(this.prevBackdropRel), (e) => e.child(renderImg(this.prevBackdropRel, this.prevBackdropRect)))
              .child(renderImg(this.backdropRel, this.backdropRect));
          })
          .when(!this.error && !this.cut && !this.backdropRel, (el) => el
            .child(div().text_size(12).text_color(t.dim).child(this.loading ? `正在以原生 120 FPS WebView 加载 ${this.title}…` : this.title)))
      );
  }
}
