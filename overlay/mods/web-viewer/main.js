// Native macOS WKWebView 120 FPS Docked Browser Mod for Herdr Workbench.
// Pairs a crisp 34px GPUI toolbar with the persistent `herdr-webview` Swift daemon
// (AppKit + WebKit + CoreGraphics, zero external dependencies, built-in Annotator v7 bridge).

import { View, div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import {
  appHome, checking, exec, focused, home, layout, nextCommand, notify, panes, props,
  setShared, settings, shared, spaces, theme, window as app,
} from "herdr";
import { readFile, unlink } from "fs/promises";
import {
  TOOLBAR_HEIGHT, estimateStageRect, normalizeWebInput, rectSignature,
  shouldShowLiveWebView, webTabLabel,
} from "./core.js";
import { resolveExternalOpenCommand, resolveRevealInFinderCommand, revealInFinderLabel } from "./link-router.js";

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
    if (st?.v !== 1 || !st.port || !st.token) return null;
    const r = await fetchWithTimeout(`http://127.0.0.1:${st.port}/health`, { headers: { "x-webview-token": st.token } }, 2000, sleepFn);
    return r.ok ? st : null;
  } catch { return null; }
}

let bootPromise = null;
let cachedDaemon = null;

async function ensureDaemon(sleepFn, forceRefresh = false) {
  if (!forceRefresh) {
    if (cachedDaemon?.port && cachedDaemon?.token) return cachedDaemon;
    const sh = shared("web.daemon");
    if (sh?.port && sh?.token) { cachedDaemon = sh; return sh; }
  }
  const live = await readLiveDaemon(sleepFn);
  if (live) {
    cachedDaemon = live;
    try { setShared("web.daemon", { port: live.port, token: live.token }); } catch {}
    return live;
  }
  if (!bootPromise) {
    bootPromise = (async () => {
      const bin = binaryPath();
      const src = swiftSourcePath();
      const root = dataRoot();
      const sf = stateFile();
      // Compile on-demand if binary is missing or source changed, then launch daemon detached
      const bootSh = `mkdir -p "$3"
if [ ! -x "$1" ] || [ "$2" -nt "$1" ]; then
  SWIFTC=$(command -v swiftc 2>/dev/null || echo /usr/bin/swiftc)
  [ -x "$SWIFTC" ] || { echo "swiftc_missing" >&2; exit 127; }
  TMP="$1.tmp.$$"
  "$SWIFTC" -O "$2" -o "$TMP" -framework AppKit -framework WebKit -framework CoreGraphics -framework Security && mv -f "$TMP" "$1" || { rm -f "$TMP"; exit 1; }
fi
nohup "$1" "$4" "$3" </dev/null >/dev/null 2>&1 &`;
      const r = await exec("sh", ["-c", bootSh, "wv-boot", bin, src, root, sf], { timeout: 25000 });
      if (r.code !== 0) {
        throw new Error(r.stderr?.includes("swiftc_missing") ? "未检测到 Xcode Command Line Tools (swiftc)" : (r.stderr || "启动原生 WebView 引擎失败"));
      }
      for (let i = 0; i < 80; i++) {
        const ok = await readLiveDaemon(sleepFn);
        if (ok) {
          cachedDaemon = ok;
          try { setShared("web.daemon", { port: ok.port, token: ok.token }); } catch {}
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
  const st = await ensureDaemon(sleepFn, false);
  try {
    const init = { method, headers: { "x-webview-token": st.token } };
    if (method === "POST") { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(payload ?? {}); }
    const r = await fetchWithTimeout(`http://127.0.0.1:${st.port}${ep}`, init, 5000, sleepFn);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const err = new Error(d?.error || `HTTP ${r.status}`); err.httpStatus = r.status; throw err; }
    return d;
  } catch (e) {
    const msg = String(e?.message ?? e ?? "");
    if (retry && !/host task limit|timeout|timed out|abort/i.test(msg) && (!e?.httpStatus || e.httpStatus === 401)) {
      cachedDaemon = null;
      try { setShared("web.daemon", null); } catch {}
      if (e?.httpStatus === 401) await unlink(stateFile()).catch(() => {});
      return daemonReq(method, ep, payload, false, sleepFn);
    }
    throw e;
  }
}

export default class WebViewer extends View {
  init(_p, cx) {
    const p = ownProps();
    this.handle = cx.focus_handle();
    this.tabId = `wv_${Math.random().toString(36).slice(2, 10)}`;
    this.paneId = p.pane || "";
    this.targetUrl = String(p.url || "");
    this.targetFile = String(p.file || "");
    this.readRoot = String(p.readRoot || "");
    this.title = webTabLabel(this.targetFile || this.targetUrl);
    this.canGoBack = false;
    this.canGoForward = false;
    this.loading = true;
    this.zoom = 1.0;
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

    this.urlInput = InputState.new({
      value: this.targetFile || this.targetUrl,
      placeholder: "输入网址或本地 HTML 路径，回车打开…",
    });
    this.urlInput.on("submit", (_e, cx) => this.navigateFromInput(cx));

    if (checking()) return;

    // Capture viewport/appearance immediately and kick off /open at t=0ms (in parallel with Frame 1 layout!)
    try {
      const vp = globalThis.window?.viewport_size?.();
      if (vp && vp.width > 0 && vp.height > 0) this.lastViewport = vp;
      const ap = globalThis.window?.appearance?.();
      if (ap) this.lastAppearance = ap;
    } catch {}
    if (this.targetUrl || this.targetFile) {
      this.scheduleSync(cx, true);
    }

    // 150ms local signature check (O(1), zero IPC when unchanged) + 1200ms remote state sync
    this._tickCount = 0;
    this._pollTimer = cx.timer.every(150, (cx) => {
      if (this.disposed || app()?.visible === false) return;
      this._tickCount += 1;
      this.scheduleSync(cx, false);
      if (this._tickCount % 8 === 0) this.syncStateTick(cx);
    });

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        try {
          if (cmd === "back") this.sendAction("back", cx);
          else if (cmd === "forward") this.sendAction("forward", cx);
          else if (cmd === "reload") this.sendAction("reload", cx);
          else if (cmd === "focus") { this.handle.focus(); this.sendAction("focus", cx); }
          else if (cmd === "annotate") this.toggleAnnotate(cx);
          else if (cmd === "zoom-in") this.sendAction("zoom-in", cx);
          else if (cmd === "zoom-out") this.sendAction("zoom-out", cx);
          else if (cmd === "zoom-reset") this.sendAction("zoom-reset", cx);
          else if (cmd === "open-external") this.openExternal(cx);
          else if (cmd === "reveal-finder") this.revealInFinder(cx);
        } catch {}
      }
    });
  }

  async close(cx) {
    this.disposed = true;
    this.pendingSync = null;
    this._pollTimer?.cancel?.();
    this.urlInput?.release?.();
    const tid = this.tabId;
    const sleepFn = cx?.sleep ? (ms) => cx.sleep(ms) : null;
    try {
      const st = cachedDaemon || await readLiveDaemon(sleepFn);
      if (!st) return;
      await fetchWithTimeout(`http://127.0.0.1:${st.port}/close`, {
        method: "POST",
        headers: { "x-webview-token": st.token, "Content-Type": "application/json" },
        body: JSON.stringify({ tabId: tid }),
      }, 800, sleepFn);
    } catch {}
  }

  findOwnTab() {
    const allPanes = panes() ?? [];
    let me = this.paneId ? allPanes.find((p) => p.pane === this.paneId) : null;
    if (!me) {
      me = allPanes.find((p) => p.mod === "web-viewer" && (p.focused || p.tab === focused()?.tab))
        || allPanes.find((p) => p.mod === "web-viewer");
    }
    if (me?.pane) this.paneId = me.pane;
    const myTabId = me?.tab || "";
    const activeSp = (spaces() ?? []).find((s) => s.active) || null;
    const activeTab = (activeSp?.tabs ?? []).find((t) => t.active) || null;
    const inActiveSpace = Boolean(myTabId && (activeSp?.tabs ?? []).some((t) => t.id === myTabId));
    const isActiveTab = Boolean(myTabId && activeTab?.id === myTabId);
    return { inActiveSpace, isActiveTab, myTabId };
  }

  computeCurrentRect() {
    return estimateStageRect({
      exactBounds: this.exactBounds,
      stageSize: this.stageSize,
      viewportSize: this.lastViewport,
      layoutTree: layout(),
    });
  }

  scheduleSync(cx, forceOpen = false) {
    if (this.disposed || checking()) return;
    const { inActiveSpace, isActiveTab } = this.findOwnTab();
    const rect = this.computeCurrentRect();
    const visible = shouldShowLiveWebView({
      isActiveSpace: inActiveSpace,
      isActiveTab,
      windowVisible: app()?.visible !== false,
      hasBlockingOverlay: Boolean(shared("herdr.modalOpen")),
      hasValidRect: Boolean(rect),
      disposed: this.disposed,
    });
    const sig = rectSignature(rect, visible, this.tabId, this.lastAppearance);
    if (!forceOpen && this.opened && sig === this.lastSyncSig) return;
    this.pendingSync = { rect, visible, forceOpen, sig };
    if (this.syncInFlight) return;
    this.flushSync(cx);
  }

  flushSync(cx) {
    if (this.syncInFlight || !this.pendingSync || this.disposed) return;
    const job = this.pendingSync;
    this.pendingSync = null;
    this.syncInFlight = true;
    cx.spawn(async (cx) => {
      try {
        const ep = (!this.opened || job.forceOpen) ? "/open" : "/sync";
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
          }
          : {
            tabId: this.tabId,
            ...(job.visible ? { activeTabId: this.tabId } : {}),
            rect: job.rect || undefined,
            visible: job.visible,
            appearance: this.lastAppearance,
          };
        const res = await daemonReq("POST", ep, body, true, (ms) => cx.sleep(ms));
        this.opened = true;
        this.lastSyncSig = job.sig;
        this.applyRemoteState(res);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.loading = false;
      } finally {
        this.syncInFlight = false;
        cx.notify();
        if (this.pendingSync && !this.disposed) this.flushSync(cx);
      }
    });
  }

  applyRemoteState(res) {
    if (!res || typeof res !== "object") return;
    if (typeof res.canGoBack === "boolean") this.canGoBack = res.canGoBack;
    if (typeof res.canGoForward === "boolean") this.canGoForward = res.canGoForward;
    if (typeof res.loading === "boolean") this.loading = res.loading;
    if (typeof res.zoom === "number" && res.zoom > 0) this.zoom = res.zoom;
    if (typeof res.title === "string" && res.title) this.title = res.title;
    if (typeof res.error === "string") this.error = res.error;
    if (typeof res.url === "string" && res.url && res.url !== this.targetUrl && !this.targetFile) {
      this.targetUrl = res.url;
      this.urlInput.set_value?.(res.url);
    }
  }

  syncStateTick(cx) {
    if (!this.opened || this.syncInFlight) return;
    const { inActiveSpace, isActiveTab } = this.findOwnTab();
    if (!inActiveSpace || !isActiveTab) return;
    cx.spawn(async (cx) => {
      try {
        const res = await daemonReq("GET", `/state?tabId=${encodeURIComponent(this.tabId)}`, null, false, (ms) => cx.sleep(ms));
        const prevLoading = this.loading, prevTitle = this.title, prevBack = this.canGoBack, prevFwd = this.canGoForward;
        this.applyRemoteState(res);
        if (prevLoading !== this.loading || prevTitle !== this.title || prevBack !== this.canGoBack || prevFwd !== this.canGoForward) {
          cx.notify();
        }
      } catch {}
    });
  }

  navigateFromInput(cx) {
    const norm = normalizeWebInput(this.urlInput.value(), focused()?.cwd || home());
    if (!norm) return;
    this.targetUrl = norm.url;
    this.targetFile = norm.file;
    this.title = webTabLabel(norm.file || norm.url);
    this.loading = true;
    this.error = "";
    cx.notify();
    this.scheduleSync(cx, true);
  }

  sendAction(action, cx, extra = {}) {
    cx.spawn(async (cx) => {
      try {
        const res = await daemonReq("POST", "/action", { tabId: this.tabId, action, ...extra }, true, (ms) => cx.sleep(ms));
        this.applyRemoteState(res);
        cx.notify();
      } catch (e) {
        notify({ title: "操作失败", body: String(e?.message ?? e), level: "warning", timeout: 2200 });
      }
    });
  }

  toggleAnnotate(cx) {
    cx.spawn(async (cx) => {
      try {
        await daemonReq("POST", "/annotate", { tabId: this.tabId, mode: "toggle" }, true, (ms) => cx.sleep(ms));
      } catch (e) {
        notify({ title: "开启标注失败", body: String(e?.message ?? e), level: "error", timeout: 2600 });
      }
    });
  }

  openExternal(cx) {
    const target = this.targetFile || this.targetUrl;
    if (!target) return;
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

  render(_cx) {
    const t = theme();
    try {
      const vp = globalThis.window?.viewport_size?.();
      if (vp && vp.width > 0 && vp.height > 0) this.lastViewport = vp;
      const ap = globalThis.window?.appearance?.();
      if (ap) this.lastAppearance = ap;
    } catch {}

    const btn = (id, label, onClick, { disabled = false, accent = false } = {}) =>
      h_flex().id(id).h(22).px(7).flex_none().items_center().rounded(5).text_size(11)
        .when(disabled, (e) => e.text_color(t.dim).opacity(0.45))
        .when(!disabled && accent, (e) => e.cursor_pointer().bg(t.solid).text_color(t.solid_foreground).font_medium())
        .when(!disabled && !accent, (e) => e.cursor_pointer().bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .when(!disabled, (e) => e.on_click((_ev, cx) => onClick(cx)))
        .child(label);

    const zoomPct = `${Math.round((this.zoom || 1) * 100)}%`;

    return v_flex().id("wv-root").size_full().bg(t.background).text_color(t.foreground)
      .track_focus(this.handle)
      .child(
        h_flex().id("wv-bar").h(TOOLBAR_HEIGHT).w_full().px(8).gap(6).flex_none().items_center()
          .bg(t.chrome).border_b_1().border_color(t.border)
          .child(btn("wv-back", "←", (cx) => this.sendAction("back", cx), { disabled: !this.canGoBack }))
          .child(btn("wv-fwd", "→", (cx) => this.sendAction("forward", cx), { disabled: !this.canGoForward }))
          .child(btn("wv-reload", this.loading ? "…" : "↻", (cx) => this.sendAction("reload", cx)))
          .child(
            h_flex().flex_1().min_w(0).h(24).px(8).items_center().rounded(6).bg(t.input).border_1().border_color(t.border)
              .child(Input.new(this.urlInput).flex_1().min_w(0).text_size(11.5).text_color(t.foreground))
          )
          .child(btn("wv-zout", "−", (cx) => this.sendAction("zoom-out", cx)))
          .child(btn("wv-zrst", zoomPct, (cx) => this.sendAction("zoom-reset", cx)))
          .child(btn("wv-zin", "+", (cx) => this.sendAction("zoom-in", cx)))
          .child(btn("wv-annot", "🎯 标注", (cx) => this.toggleAnnotate(cx), { accent: true }))
          .when(Boolean(this.targetFile), (el) => el.child(btn("wv-finder", revealInFinderLabel(app()?.platform ?? "macos"), (cx) => this.revealInFinder(cx))))
          .child(btn("wv-ext", "↗ 外部", (cx) => this.openExternal(cx)))
      )
      .child(
        v_flex().id("wv-stage").flex_1().min_h(0).w_full().items_center().justify_center().gap(8).bg(t.background)
          .on_size_change((size, cx) => {
            if (!size || size.width <= 0 || size.height <= 0) return;
            try {
              const vp = globalThis.window?.viewport_size?.();
              if (vp && vp.width > 0 && vp.height > 0) this.lastViewport = vp;
            } catch {}
            const changed = !this.stageSize || Math.abs(this.stageSize.width - size.width) > 0.5 || Math.abs(this.stageSize.height - size.height) > 0.5;
            if (!changed) return;
            this.stageSize = { width: size.width, height: size.height };
            // Reset exactBounds width/height if layout resized until next mouse move refines origin
            if (this.exactBounds) {
              this.exactBounds = { ...this.exactBounds, width: size.width, height: size.height };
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
            this.exactBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
            this.scheduleSync(cx, false);
          })
          .when(Boolean(this.error), (el) => el
            .child(div().text_size(12.5).font_medium().text_color(t.blocked).child(`原生 WebView 加载失败：${this.error}`))
            .child(h_flex().gap(8)
              .child(btn("wv-err-retry", "重试", (cx) => this.scheduleSync(cx, true)))
              .child(btn("wv-err-ext", "↗ 外部浏览器打开", (cx) => this.openExternal(cx), { accent: true }))))
          .when(!this.error, (el) => el
            .child(div().text_size(12).text_color(t.dim).child(this.loading ? `正在以原生 120 FPS WebView 加载 ${this.title}…` : this.title)))
      );
  }
}
