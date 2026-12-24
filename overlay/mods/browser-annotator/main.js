// Herdr Browser Annotator Panel & Workspace:
// - Launches any URL or local HTML inside Herdr's terminal-browser tab & auto-injects Shadow-DOM Element/Screenshot Annotator
// - Lists live browser tabs with 1-click Inject Annotator / Capture Screenshot
// - Stores annotation history and supports 1-click re-send to any Herdr Agent terminal

import { View, div, svg } from "gpui-kit";
import {
  v_flex, h_flex, Input, InputState, v_virtual_list, VirtualListScrollHandle,
} from "gpui-base";
import {
  appHome, checking, closeOverlay, exec, focused, home, nextCommand, notify, openOverlay, panes, props, run, settings, shared, setShared, spaces, theme, window as app,
} from "herdr";
import { readFile, unlink } from "fs/promises";
import { normalizeTargetUrl } from "./annotator-core.js";
import { daemonBaseUrl, daemonFetch, findNodeBin, isWinPlatform } from "./platform-runtime.js";
import { scrollLane } from "./scroll-lane.js";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";

const WIDE_MIN = 760;
const LEFT_W = 380;
const TAB_ROW_H = 62;
const HIST_ROW_H = 74;
const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };

const dataRoot = () => `${appHome()}/data/browser-annotator`;
const stateFile = () => `${dataRoot()}/daemon.json`;
const daemonScript = () => `${appHome()}/mods/browser-annotator/annotator-daemon.mjs`;

const findNode = () => findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });

function fetchWithTimeout(url, init = {}, ms = 5000, sleepFn = null) {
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

const annRpcOpts = (sleepFn, timeoutMs) => ({ timeoutMs, sleepFn, exec, home: home(), appHome: appHome(), platform: app()?.platform });
async function readLiveDaemon(sleepFn = null) {
  try {
    const st = JSON.parse(await readFile(stateFile(), "utf8"));
    if (st?.v !== 1 || !st.port || !st.token) return null;
    const r = await daemonFetch(st, "/health", { headers: { "x-annotator-token": st.token } }, annRpcOpts(sleepFn, 3000));
    return r.ok ? st : null;
  } catch { return null; }
}

let bootPromise = null;
async function ensureDaemon(sleepFn) {
  const live = await readLiveDaemon(sleepFn);
  if (live) return live;
  if (!bootPromise) {
    bootPromise = (async () => {
      const node = await findNode();
      if (!node) throw new Error("未找到 Node.js，无法启动 Browser Annotator 守护进程");
      if (isWinPlatform(app()?.platform)) {
        const boot = await exec(node, [daemonScript(), stateFile(), dataRoot(), "--detach"], { timeout: 5000 });
        if (boot.code !== 0) throw new Error(boot.stderr || "annotator-daemon 启动失败");
      } else {
        await exec(
          "sh",
          ["-c", 'mkdir -p "$4"; nohup "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 &', "ba-boot", node, daemonScript(), stateFile(), dataRoot()],
          { timeout: 5000 },
        );
      }
      for (let i = 0; i < 30; i++) {
        const ok = await readLiveDaemon(sleepFn);
        if (ok) return ok;
        if (sleepFn) { try { await sleepFn(80); } catch { break; } }
      }
      throw new Error("annotator-daemon 启动超时");
    })().finally(() => { bootPromise = null; });
  }
  return bootPromise;
}

async function daemonReq(method, ep, payload, retry = true, sleepFn = null) {
  const st = await ensureDaemon(sleepFn);
  const init = { method, headers: { "x-annotator-token": st.token } };
  if (method === "POST") { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(payload ?? {}); }
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await daemonFetch(st, ep, init, annRpcOpts(sleepFn, 5000));
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { const err = new Error(d?.error || `HTTP ${r.status}`); err.httpStatus = r.status; throw err; }
      return d;
    } catch (e) {
      lastErr = e;
      if (e?.httpStatus || attempt > 0) break;
      if (sleepFn) await sleepFn(120).catch(() => {});
    }
  }
  const msg = String(lastErr?.message ?? lastErr ?? "");
  if (retry && !/host task limit/i.test(msg) && (!lastErr?.httpStatus || lastErr.httpStatus === 401)) {
    const stillAlive = await readLiveDaemon(sleepFn);
    if (!stillAlive) await unlink(stateFile()).catch(() => {});
    return daemonReq(method, ep, payload, false, sleepFn);
  }
  throw lastErr;
}

export default class BrowserAnnotator extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.standalone = Boolean(p.standalone);
    this.dialogMode = Boolean(p.openUrlDialog);
    this.handle = cx.focus_handle();
    this.tabsScroll = VirtualListScrollHandle.new();
    this.histScroll = VirtualListScrollHandle.new();
    this.size = null;
    this.tabs = [];
    this.agents = [];
    this.history = [];
    this.selectedAgent = "";
    this.loading = false;
    this.error = null;
    this.urlInput = InputState.new({ placeholder: "输入网址 (http://localhost:3000) 或本地 HTML 路径，回车打开并标注…" });
    this.urlInput.on("submit", (_e, cx) => {
      this.launchAndAnnotate(cx);
      if (this.dialogMode && props()?.overlay) closeOverlay(props().overlay);
    });

    if (checking()) return;
    if (this.dialogMode) {
      this.overlay = p.overlay;
      if (this.overlay) enterOverlay(this.overlay, shared, setShared);
      this.urlInput.focus?.();
      return;
    }
    this.refresh(cx);
    this._pollTimer = cx.timer.every(6000, (cx) => {
      if (app()?.visible === false) return;
      this.refresh(cx, { silent: true });
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        try {
          if (cmd === "refresh") this.refresh(cx);
          else if (cmd === "attach-active") this.attachTab(null, cx);
          else if (cmd === "open-url") {
            const sp = (spaces() ?? []).find((s) => s.active);
            openOverlay({ mod: "browser-annotator", kind: "dialog", width: 460, height: 148, props: { openUrlDialog: true, space: sp?.id } });
          }
        } catch {}
      }
    });
  }

  close() {
    if (this.dialogMode && !checking() && this.overlay) leaveOverlay(this.overlay, shared, setShared);
    this._pollTimer?.cancel?.();
    this.tabsScroll?.release?.();
    this.histScroll?.release?.();
    this.urlInput?.release?.();
  }

  refresh(cx, { silent = false } = {}) {
    if (checking() || this._refreshing) return;
    this._refreshing = true;
    cx.spawn(async (cx) => {
      if (!silent) { this.loading = true; this.error = null; cx.notify(); }
      try {
        let tRes, aRes, hRes;
        if (isWinPlatform(app()?.platform)) {
          tRes = await daemonReq("GET", "/tabs", null, true, (ms) => cx.sleep(ms));
          aRes = await daemonReq("GET", "/agents", null, true, (ms) => cx.sleep(ms));
          hRes = await daemonReq("GET", "/history?limit=40", null, true, (ms) => cx.sleep(ms));
        } else {
          [tRes, aRes, hRes] = await Promise.all([
            daemonReq("GET", "/tabs", null, true, (ms) => cx.sleep(ms)),
            daemonReq("GET", "/agents", null, true, (ms) => cx.sleep(ms)),
            daemonReq("GET", "/history?limit=40", null, true, (ms) => cx.sleep(ms)),
          ]);
        }
        this.tabs = Array.isArray(tRes?.tabs) ? tRes.tabs : [];
        this.agents = Array.isArray(aRes?.agents) ? aRes.agents : [];
        this.history = Array.isArray(hRes?.history) ? hRes.history : [];
        if (!this.selectedAgent && this.agents[0]) this.selectedAgent = this.agents[0].terminal;
        this.error = null;
      } catch (e) {
        if (!silent) this.error = String(e?.message ?? e);
      } finally {
        this._refreshing = false;
        this.loading = false;
        cx.notify();
      }
    });
  }

  launchAndAnnotate(cx, rawTarget = null) {
    const sp = (spaces() ?? []).find((s) => s.active);
    const cwd = focused()?.cwd || sp?.folder || home();
    const norm = normalizeTargetUrl(rawTarget ?? this.urlInput.value(), cwd);
    if (!norm) return;
    const tabName = norm.target.replace(/^https?:\/\//, "").slice(0, 32);
    cx.spawn(async (cx) => {
      const eng = String(shared("web.engine") || "auto");
      let canNative = false;
      if ((app()?.platform ?? "macos") === "macos" && eng !== "terminal-browser" && eng !== "external") {
        if (this._nativeWvReady === undefined) {
          this._nativeWvReady = await exec("sh", ["-c", '[ -x "$1" ] || ([ -f "$2" ] && (command -v swiftc >/dev/null 2>&1 || [ -x /usr/bin/swiftc ]))', "ba-wv", `${appHome()}/data/web-viewer/herdr-webview`, `${appHome()}/mods/web-viewer/native/herdr-webview.swift`], { timeout: 1500 }).then((r) => r.code === 0, () => false);
        }
        canNative = Boolean(this._nativeWvReady);
      }
      if (canNative) {
        const wProps = norm.kind === "file" ? { file: norm.target } : { url: norm.target };
        const wd = shared("web.daemon");
        if (wd?.port && wd?.token && typeof fetch === "function") {
          const req = fetch(`http://127.0.0.1:${wd.port}/preload`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-webview-token": String(wd.token) },
            body: JSON.stringify(wProps),
          });
          req.catch(() => {});
          Promise.race([req, Promise.resolve()]).catch(() => {});
        }
        run("tab.new", { name: `🌐 ${tabName}`, space: sp?.id, mod: "web-viewer", props: wProps });
        return;
      }
      const tbBin = isWinPlatform(app()?.platform)
        ? ""
        : await exec("sh", ["-c", 'for p in "$(command -v terminal-browser 2>/dev/null)" /opt/homebrew/bin/terminal-browser /usr/local/bin/terminal-browser; do [ -x "$p" ] && printf "%s" "$p" && exit 0; done; exit 1'], { timeout: 2000 })
          .then((r) => (r?.code === 0 ? r.stdout.trim() : ""), () => "");
      if (tbBin) {
        run("tab.new", {
          name: `🌐 ${tabName}`,
          space: sp?.id,
          argv: ["/usr/bin/env", "TERMINAL_BROWSER_NO_TELEMETRY=1", tbBin, "open", norm.target],
        });
        // Wait briefly for terminal-browser CDP target to appear, then auto-inject annotator overlay
        for (let i = 0; i < 16; i++) {
          await cx.sleep(450);
          try {
            const res = await daemonReq("POST", "/attach", { urlMatch: norm.target.replace(/^https?:\/\//, "").split("/")[0] }, true, (ms) => cx.sleep(ms));
            if (res?.ok) {
              notify({ title: "已挂载元素与截图标注条", body: res.title || res.url, level: "info", timeout: 2500 });
              this.refresh(cx, { silent: true });
              return;
            }
          } catch {}
        }
        this.refresh(cx, { silent: true });
      } else {
        const st = await ensureDaemon((ms) => cx.sleep(ms));
        cx.open_url(`${daemonBaseUrl(st)}/workbench?tok=${st.token}`);
      }
    });
  }

  attachTab(tab, cx) {
    const prevAttached = tab?.attached;
    if (tab) { tab.attached = true; cx.notify(); }
    cx.spawn(async (cx) => {
      try {
        const res = await daemonReq("POST", "/attach", { targetId: tab?.id || "" }, true, (ms) => cx.sleep(ms));
        notify({ title: "标注模式已开启", body: `已在「${res.title || res.url}」注入元素选取与截图标注工具条`, level: "info", timeout: 2600 });
        this.refresh(cx, { silent: true });
      } catch (e) {
        if (tab) { tab.attached = prevAttached; cx.notify(); }
        notify({ title: "开启标注失败", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  captureTab(tab, cx) {
    cx.spawn(async (cx) => {
      try {
        const res = await daemonReq("POST", "/capture", { targetId: tab?.id || "" }, true, (ms) => cx.sleep(ms));
        notify({ title: "高清截图已保存", body: res.screenshotPath, level: "info", timeout: 3000 });
        cx.write_to_clipboard(res.screenshotPath);
      } catch (e) {
        notify({ title: "截图失败", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  resendHistory(rec, cx) {
    const term = this.selectedAgent || rec.terminal || this.agents[0]?.terminal;
    if (!term) {
      notify({ title: "未找到可用 Agent 终端", body: "请先在当前工作区打开一个 Agent 标签页", level: "warning" });
      return;
    }
    cx.spawn(async (cx) => {
      try {
        await daemonReq("POST", "/submit", {
          terminal: term,
          url: rec.url,
          title: rec.title,
          screenshotPath: rec.screenshotPath,
          globalNote: rec.globalNote || rec.prompt,
          annotations: [],
        }, true, (ms) => cx.sleep(ms));
        notify({ title: "已重新发送给 Agent", body: `目标终端: ${term}`, level: "info", timeout: 2200 });
      } catch (e) {
        notify({ title: "重发失败", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  render(cx) {
    const t = theme();
    const zoom = Number(settings()?.zoom) || 1;
    const wide = (this.size?.width ?? 0) / zoom;
    const isWide = wide >= WIDE_MIN;
    const activeSpNow = (spaces() ?? []).find((s) => s.active) || null;
    const activeTabNow = (activeSpNow?.tabs ?? []).find((tb) => tb.active)?.id || "";
    const isStandaloneNow = this.standalone || Boolean(activeTabNow && (panes() ?? []).some((p) => p.tab === activeTabNow && p.mod === "browser-annotator"));

    const btn = (id, label, fn, { accent = false } = {}) => h_flex().id(id).h(22).px(8).flex_none().items_center().rounded(5).cursor_pointer().text_size(11)
      .when(accent, (e) => e.bg(t.solid).text_color(t.solid_foreground).font_medium())
      .when(!accent, (e) => e.bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => fn(cx))
      .child(label);

    if (this.dialogMode) {
      return v_flex().id("browser-open-url-dialog").size_full().p(14).gap(10).bg(t.popover).text_color(t.foreground).text_size(12.5)
        .track_focus(this.handle)
        .on_key_down((e) => {
          if (e.key === "escape" && props()?.overlay) closeOverlay(props().overlay);
        })
        .child(h_flex().items_center().gap(6)
          .child(svg("mods/browser-annotator/browser.svg").size(15).flex_none().text_color(t.accent))
          .child(div().font_semibold().text_size(13.5).child("打开网页 / 本地 HTML")))
        .child(div().text_size(11).text_color(t.dim).child("在 Herdr 标签页中打开网址或 HTML 文件，打开后自动内嵌「🎯 标注」能力。"))
        .child(h_flex().w_full().h(30).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
          .child(Input.new(this.urlInput).flex_1().min_w(0).text_size(12.5).text_color(t.foreground)))
        .child(h_flex().justify_end().gap(8)
          .child(btn("ba-dlg-cancel", "取消", () => { if (props()?.overlay) closeOverlay(props().overlay); }))
          .child(btn("ba-dlg-go", "打开并标注", (cx) => {
            this.launchAndAnnotate(cx);
            if (props()?.overlay) closeOverlay(props().overlay);
          }, { accent: true })));
    }

    const header = h_flex().flex_none().h(36).px(10).gap(6).items_center().border_b(1).border_color(t.border)
      .child(svg("mods/browser-annotator/browser.svg").size(14).flex_none().text_color(t.accent))
      .child(div().font_semibold().text_size(13).child("网页 / HTML 标注"))
      .child(div().flex_none().px(6).h(18).flex().items_center().rounded(9).bg(t.raised).text_size(10.5).text_color(t.muted).child(`${this.tabs.length} 标签`))
      .child(div().flex_1())
      .child(btn("ba-ref", this.loading ? "…" : "↻ 刷新", (cx) => this.refresh(cx)))
      .when(!isStandaloneNow, (e) => e.child(btn("ba-wide", "↗ 宽屏", () => run("tabs-names.open-browser-tab"))))
      .when(isStandaloneNow, (e) => e.child(btn("ba-dock-sidebar", "↙ 侧边栏", () => run("tabs-names.dock-browser"))));

    const launchBar = h_flex().flex_none().h(38).px(10).gap(6).items_center().border_b(1).border_color(t.border)
      .child(h_flex().flex_1().min_w(0).h(26).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
        .child(Input.new(this.urlInput).flex_1().min_w(0).text_size(12).text_color(t.foreground)))
      .child(btn("ba-go", "打开并标注", (cx) => this.launchAndAnnotate(cx), { accent: true }));

    const tabsPane = v_flex()
      .when(isWide, (e) => e.flex_none().w(LEFT_W).h_full().border_r(1).border_color(t.border))
      .when(!isWide, (e) => e.flex_1().h_full())
      .min_w(0).min_h(0).overflow_hidden()
      .child(h_flex().flex_none().h(28).px(10).items_center().border_b(1).border_color(t.border)
        .child(div().text_size(11).font_semibold().text_color(t.dim).child("运行中的浏览器标签 (CDP)")))
      .child(this.error
        ? div().flex_1().p(12).text_size(12).text_color(t.ansi1).child(this.error)
        : this.tabs.length === 0
          ? v_flex().flex_1().p(14).gap(6)
            .child(div().text_size(12).font_medium().text_color(t.muted).child("暂无运行中的 Browser 标签"))
            .child(div().text_size(11).text_color(t.dim).child("在上方输入网址（如 localhost:3000）或本地 HTML 路径，或在编辑器打开 HTML 后点击「🎯 标注并修复」。"))
          : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
            .child(div().absolute().inset_0()
              .child(v_virtual_list("ba-tabs-vlist", this.tabs.length, TAB_ROW_H, (i) => this.tabs[i].id, (range) => {
                const out = [];
                for (let i = range.start; i < Math.min(this.tabs.length, range.end); i++) {
                  const tb = this.tabs[i];
                  out.push(v_flex().w_full().min_w(0).h(TAB_ROW_H).flex_none().px(10).py(6).gap(4).border_b(1).border_color(t.border).cursor_pointer().hover((s) => s.bg(t.hover))
                    .child(h_flex().w_full().min_w(0).gap(6).items_center()
                      .when(tb.attached, (e) => e.child(div().flex_none().w(7).h(7).rounded(4).bg(t.ansi2)))
                      .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(tb.title || tb.url))
                      .child(div().flex_none().px(6).h(18).flex().items_center().rounded(4).bg(tb.attached ? tint(t.ansi2, "22") : tint(t.accent, "22")).text_size(10).text_color(tb.attached ? t.ansi2 : t.accent).child(tb.attached ? "🎯 已挂载" : "点击标注")))
                    .child(div().w_full().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(tb.url)));
                }
                return out;
              }).track_scroll(this.tabsScroll).size_full()
                .on_item_click((id, cx) => { const tb = this.tabs.find((x) => x.id === id); if (tb) this.attachTab(tb, cx); })
                .on_item_secondary_click((id, cx) => { const tb = this.tabs.find((x) => x.id === id); if (tb) this.captureTab(tb, cx); })))
            .child(scrollLane("ba-tabs-vlist")));

    const histPane = v_flex().flex_1().h_full().min_w(0).min_h(0).overflow_hidden()
      .child(h_flex().flex_none().h(28).px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().text_size(11).font_semibold().text_color(t.dim).child(`最近标注提交记录 (${this.history.length})`)))
      .child(this.history.length === 0
        ? div().flex_1().p(14).text_size(11.5).text_color(t.dim).child("在页面中点选元素或截图标注并提交给 Agent 后，记录将展示在此处，支持一键重发或复制。")
        : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
          .child(div().absolute().inset_0()
            .child(v_virtual_list("ba-hist-vlist", this.history.length, HIST_ROW_H, (i) => this.history[i].id, (range) => {
              const out = [];
              for (let i = range.start; i < Math.min(this.history.length, range.end); i++) {
                const h = this.history[i];
                out.push(v_flex().w_full().min_w(0).h(HIST_ROW_H).flex_none().px(10).py(6).gap(3).border_b(1).border_color(t.border).cursor_pointer().hover((s) => s.bg(t.hover))
                  .child(h_flex().w_full().min_w(0).gap(6).items_center()
                    .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(h.title || h.url || "标注记录"))
                    .child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(tint(t.accent, "20")).text_size(10).text_color(t.accent).child(`${h.count || 0} 项`))
                    .child(div().flex_none().text_size(10).text_color(t.dim).child("点击重发 / 右键复制")))
                  .child(div().w_full().min_w(0).truncate().text_size(10.5).text_color(t.muted).child(h.globalNote || h.url || ""))
                  .when(Boolean(h.screenshotPath), (e) => e.child(div().w_full().min_w(0).truncate().text_size(10).text_color(t.dim).child(`截图: ${h.screenshotPath}`))));
              }
              return out;
            }).track_scroll(this.histScroll).size_full()
              .on_item_click((id, cx) => { const h = this.history.find((x) => x.id === id); if (h) this.resendHistory(h, cx); })
              .on_item_secondary_click((id, cx) => { const h = this.history.find((x) => x.id === id); if (h) { cx.write_to_clipboard(h.prompt || ""); notify({ title: "已复制标注修复 Prompt", level: "info", timeout: 1800 }); } })))
          .child(scrollLane("ba-hist-vlist")));

    return v_flex().id("browser-annotator").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(12.5)
      .track_focus(this.handle)
      .on_size_change((size, cx) => {
        if (this.size?.width === size.width && this.size?.height === size.height) return;
        this.size = size;
        cx.notify();
      })
      .child(header)
      .child(launchBar)
      .child(isWide
        ? h_flex().flex_1().w_full().min_w(0).min_h(0).items_stretch().overflow_hidden().child(tabsPane).child(histPane)
        : tabsPane);
  }
}
