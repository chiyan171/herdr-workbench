// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "pane-names" }, "program_background": true } } }
// Shows the program's icon (the app's program table), the agent's name or the terminal's title,
// the folder and its branch, the zoomed chip and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.
//
// Modified from Herdr's `sheet-pane` mod (version 0.1.19, Apache-2.0): see NOTICE at the repository
// root. Changes, each marked "names:": while shared `names.hidden` is on, the folder and the branch
// are made-up ones, and a terminal's name is its program's (or a made-up one for a pane someone
// named), never the terminal's own title. A mod pane's name stays: it is the file shown, which is
// content. The icons are this mod's own copies of Herdr's `pane` ones. With the prop
// `terminalHistory: true` (the Power Tools layout), plain mouse Back/Forward over a terminal runs
// the Back and Forward commands.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { appHome, checking, exec, focused, home, layout, notify, panes, props, readTextFile, run, setShared, shared, spaces, theme, window as app } from "herdr";
// names: a made-up folder, branch and name while shared `names.hidden` is on.
import * as alias from "./alias.js";
import * as tabTools from "./tab-tools.js";
import { daemonBaseUrl, daemonFetch, findNodeBin, isWinPlatform, normSlash, openExternalTarget } from "./platform-runtime.js";
const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };
function fetchWithTimeout(url, init = {}, ms = 5000, sleepFn = null) {
  const clean = {};
  if (init?.method) clean.method = String(init.method);
  if (init?.headers && typeof init.headers === "object") {
    const h = {};
    for (const [k, v] of Object.entries(init.headers)) if (v !== undefined && v !== null) h[String(k)] = String(v);
    clean.headers = h;
  }
  if (init?.body !== undefined) clean.body = init.body;
  const req = fetch(url, clean);
  const sleeper = typeof sleepFn === "function" ? sleepFn : sleepFn?.sleep?.bind(sleepFn);
  if (!sleeper || !(ms > 0)) return req;
  req.catch(() => {});
  return Promise.race([req, sleeper(ms).then(() => { throw new Error(`fetch timeout (${ms}ms)`); })]);
}

// names: where the layout puts the header, for the side-button target below. Match the first
// visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const c = normSlash(cwd);
  const h = normSlash(home()).replace(/\/+$/, "");
  return c === h ? "~" : c.startsWith(h + "/") ? "~" + c.slice(h.length) : cwd;
}

function programInk(theme, background) {
  const rgb = [1, 3, 5].map(i => parseInt(background.slice(i, i + 2), 16));
  const linear = channel => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = weight => "#" + rgb.map(channel =>
    Math.round(channel + (ink - channel) * weight).toString(16).padStart(2, "0")
  ).join("");
  const foreground = mix(1);
  return {
    ...theme, foreground, muted: foreground, dim: mix(0.78), hover: mix(0.12),
    accent: foreground, working: foreground, blocked: foreground, done: foreground,
  };
}

// names: the Power Tools layout opts its terminal frames into workspace history.
function terminalHistoryTarget(bottom) {
  function press(e, cx) {
    const m = e.modifiers;
    if (m.alt || m.control || m.shift || m.platform || m.function) return;
    cx.stop_propagation();
    run(`back-and-forward.${e.button}`);
  }

  // The header spans its pane's width. Herdr clips this transparent hitbox to
  // the frame, even after a split or resize. It only listens for side presses.
  const target = div().absolute().left_0().right_0().h(65536);
  return (bottom ? target.bottom_0() : target.top_0())
    .on_mouse_down("back", press)
    .on_mouse_down("forward", press);
}

export default class Pane extends View {
  init() {
    this.annotatorOpenTabs = new Set();
    this._annBooting = null;
    this._annAutoStarted = false;
  }

  openExternalBrowser(target, cx) {
    if (!target) return;
    const cfg = shared("web.externalBrowser");
    const plat = app()?.platform ?? "macos";
    openExternalTarget(target, { exec, platform: plat, browserCfg: cfg }).then((r) => {
      if (r && r.code !== 0) notify({ title: "外部打开失败", body: r.stderr?.trim() || target, level: "error" });
    }, (e) => notify({ title: "外部打开失败", body: String(e?.message ?? e), level: "error" }));
  }

  _rpcOpts(cx, timeoutMs) {
    return { timeoutMs, sleepFn: cx, exec, home: home(), appHome: appHome(), platform: app()?.platform };
  }

  openInBrowser(html, cx) {
    if (!html?.path) return;
    if (!html.on) {
      this.openExternalBrowser(html.path, cx);
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const st = JSON.parse(await readTextFile(`${appHome()}/data/file-editor-preview/html-daemon.json`));
        const r = await daemonFetch(st, "/browse", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-herdr-token": st.token },
          body: JSON.stringify({ path: html.path, on: html.on }),
        }, this._rpcOpts(cx, 5000));
        const d = await r.json();
        if (!r.ok || !d?.url) throw new Error(d?.error || `HTTP ${r.status}`);
        this.openExternalBrowser(d.url, cx);
      } catch (e) {
        notify({ title: "远端 HTML 外部打开失败", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  cycleWebZoomPreset(cx) {
    const order = ["auto", "zoom-110", "zoom-125"];
    const cur = order.includes(shared("web.viewportPreset")) ? shared("web.viewportPreset") : "auto";
    const next = order[(order.indexOf(cur) + 1) % order.length];
    setShared("web.viewportPreset", next);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const st = await this.ensureAnnotatorDaemon(cx);
        if (!st) return;
        await daemonFetch(st, "/compat", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-annotator-token": st.token },
          body: JSON.stringify({ viewportPreset: next, layoutFix: shared("web.layoutFix") !== false }),
        }, this._rpcOpts(cx, 4000));
      } catch {}
    });
  }

  revealHtmlInFiles(html, tabId) {
    if (!html?.path) return;
    setShared("file-explorer.reveal", { tab: tabId || null, path: html.path, on: html.on ?? null, at: Date.now() });
    run("layout.select", { stack: "panel-body", child: "files" });
    run("layout.show", { id: "panel" });
  }

  revealHtmlInFinder(html) {
    if (!html?.path || html.on) return;
    const plat = app()?.platform || "macos";
    const [command, args] = plat === "windows"
      ? ["explorer.exe", [`/select,${html.path.replace(/\//g, "\\")}`]]
      : plat === "linux"
        ? ["xdg-open", [html.path.replace(/\/+$/, "").slice(0, Math.max(1, html.path.replace(/\/+$/, "").lastIndexOf("/"))) || "/"]]
        : ["open", ["-R", html.path]];
    exec(command, args, { timeout: 5000 }).then((r) => {
      if (r.code !== 0) notify({ title: "Reveal in Finder 失败", body: r.stderr?.trim() || `exit ${r.code}`, level: "error" });
    }, (e) => notify({ title: "Reveal in Finder 失败", body: String(e?.message ?? e), level: "error" }));
  }

  copyHtmlPath(html, space, relative, cx) {
    if (!html?.path) return;
    if (!relative) {
      cx.write_to_clipboard(html.path);
      notify({ title: "已复制绝对路径", body: html.path, level: "info", timeout: 2000 });
      return;
    }
    const rel = tabTools.computeRelativePath(html.path, space?.folder || focused()?.cwd || "");
    if (rel) {
      cx.write_to_clipboard(rel);
      notify({ title: "已复制相对路径", body: rel, level: "info", timeout: 2000 });
    } else {
      cx.write_to_clipboard(html.path);
      notify({ title: "不在当前项目目录，已复制绝对路径", body: html.path, level: "info", timeout: 2200 });
    }
  }

  async ensureAnnotatorDaemon(cx) {
    const sf = `${appHome()}/data/browser-annotator/daemon.json`;
    const check = async () => {
      try {
        const raw = await readTextFile(sf);
        if (!raw) return null;
        const st = JSON.parse(raw);
        if (!st?.port || !st?.token) return null;
        const r = await daemonFetch(st, "/health", { headers: { "x-annotator-token": st.token } }, this._rpcOpts(cx, 3000));
        return r.ok ? st : null;
      } catch { return null; }
    };
    const live = await check();
    if (live) return live;
    if (!this._annBooting) {
      this._annBooting = (async () => {
        const dataRoot = `${appHome()}/data/browser-annotator`;
        const script = `${appHome()}/mods/browser-annotator/annotator-daemon.mjs`;
        const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });
        if (node) {
          if (isWinPlatform(app()?.platform)) {
            await exec(node, [script, sf, dataRoot, "--detach"], { timeout: 5000 }).catch(() => {});
          } else {
            await exec("sh", [
              "-c",
              'mkdir -p "$2" && nohup "$1" "$3" "$4" "$2" </dev/null >/dev/null 2>&1 &',
              "ann", node, dataRoot, script, sf,
            ], { timeout: 5000 }).catch(() => {});
          }
        }
        for (let i = 0; i < 20; i++) {
          const ok = await check();
          if (ok) return ok;
          await cx.sleep(80);
        }
        return null;
      })().finally(() => { this._annBooting = null; });
    }
    return this._annBooting;
  }

  toggleWebAnnotator(tabId, paneHtml, paneWebUrl, paneObj, tabObj, cx) {
    if (!tabId) return;
    const nextOn = !this.annotatorOpenTabs.has(tabId);
    if (nextOn) this.annotatorOpenTabs.add(tabId);
    else this.annotatorOpenTabs.delete(tabId);
    cx.notify();
    const { urlMatch, titleMatch } = tabTools.extractWebMatchHint(paneHtml, [paneObj], tabObj, paneWebUrl);
    cx.spawn(async (cx) => {
      try {
        const st = await this.ensureAnnotatorDaemon(cx);
        if (!st) throw new Error("annotator-daemon 启动失败");
        const r = await daemonFetch(st, "/visibility", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-annotator-token": st.token },
          body: JSON.stringify({ urlMatch, titleMatch, mode: nextOn ? "expand" : "hide" }),
        }, this._rpcOpts(cx, 5000));
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      } catch (e) {
        if (nextOn) this.annotatorOpenTabs.delete(tabId);
        else this.annotatorOpenTabs.add(tabId);
        cx.notify();
        notify({ title: "切换网页标注失败", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  actionPill(t, id, label, iconPath, active, tip, action) {
    return h_flex().id(id).h(22).px(7).gap(4).flex_none().items_center().rounded(5).cursor_pointer()
      .text_size(11.5).tooltip(tip)
      .when(active, el => el.bg(t.selected).text_color(t.foreground))
      .when(!active, el => el.text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((e, cx) => { cx.stop_propagation(); action(e, cx); })
      .child(svg(iconPath).size(12).flex_none())
      .child(label);
  }

  button(t, id, icon, command, args, tip) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .cursor_pointer()
      .text_color(t.dim)
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane-names/${icon}.svg`).size(14));
  }

  render(cx) {
    const pane = props()?.pane;
    // names: the opt-in for the side-button target.
    const terminalHistory = props()?.terminalHistory === true;
    const all = panes();
    const p = all.find(p => p.pane === pane);
    if (!p) return div();
    const base = theme();
    const background = p.program_background;
    const t = background ? programInk(base, background) : base;
    // A program that sets no title leaves the terminal's address ("t16"): that isn't a name.
    const title = p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
    const real = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || title || p.program?.name || "terminal";
    // names: never the terminal's own title while hidden; a mod pane's name stays.
    const hidden = shared("names.hidden") === true;
    const name = !hidden || !p.terminal ? real : p.name ? alias.label(p.name, p.program?.name) : p.program?.name || "terminal";
    const space = spaces().find((s) => s.tabs?.some((c) => c.id === p.tab)) ?? null;
    const tabObj = space?.tabs?.find((c) => c.id === p.tab) ?? null;
    const where = hidden ? alias.path(p.cwd, home(), space?.name) : folder(p.cwd);
    const branch = hidden ? alias.branch(p.branch) : p.branch;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    const pic = icon(p.program, 14, p.focused ? t.foreground : t.dim);
    const st = p.status;
    const fileTabs = shared("herdr.fileTabs");
    const webTabs = shared("herdr.webTabs");
    const paneHtml = !p.mod ? tabTools.activeHtmlForTab(fileTabs, p.tab) : null;
    const paneWebUrl = !p.mod && !paneHtml ? tabTools.activeWebUrlForTab(webTabs, p.tab, [p], tabObj) : null;
    const isWeb = !p.mod && (Boolean(paneHtml) || Boolean(paneWebUrl) || tabTools.isWebTab(p.tab, [p], fileTabs, tabObj, webTabs));
    if (isWeb && !this._annAutoStarted && !checking()) {
      this._annAutoStarted = true;
      cx.spawn(async (cx) => { await cx.sleep(0); await this.ensureAnnotatorDaemon(cx); });
    }
    const annOn = isWeb && this.annotatorOpenTabs.has(p.tab);
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(14)
      .gap(8)
      .items_center()
      .when(!background, el => el.bg(t.background))
      .text_size(12.5)
      .on_click(() => run("pane.focus", { pane }))
      // names: mod panes keep their own side-button handlers.
      .when(Boolean(p.terminal) && terminalHistory, el => el.relative().child(terminalHistoryTarget(bottom)))
      .when(Boolean(pic), (el) => el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic)))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(p.focused ? t.foreground : t.muted).child(name))
      .when(p.zoomed, el => el.child(h_flex().id(`ph-zoomed-${pane}`).flex_none().h(20).px(7).gap(5).items_center().rounded(6)
        .bg(tint(t.accent, "24")).text_size(11).font_medium().text_color(t.accent).cursor_pointer()
        .hover(s => s.bg(tint(t.accent, "38"))).tooltip("Show all panes")
        .on_click((_e, cx) => { cx.stop_propagation(); run("pane.zoom", { pane }); })
        .child(svg("mods/pane-names/unzoom.svg").size(12))
        .child(`Zoomed · ${all.filter(o => o.tab === p.tab).length} panes`)))
      // names: `where` and `branch` are made up while hidden.
      .child(div().flex_1().truncate().text_color(t.dim).child(branch ? `${where} · ${branch}` : where))
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(tint(t.blocked, "26")).text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(Boolean(paneHtml), el => el
        .child(this.actionPill(t, `reveal-active-html-${pane}`, "定位", "mods/file-explorer/reveal.svg", false,
          `在 Files 侧边栏中定位 ${paneHtml.path.split("/").pop()}`, () => this.revealHtmlInFiles(paneHtml, p.tab)))
        .when(!paneHtml.on, x => x.child(this.actionPill(t, `reveal-html-finder-${pane}`, isWinPlatform(app()?.platform) ? "资源管理器" : "Finder", "mods/file-explorer/open.svg", false,
          `${isWinPlatform(app()?.platform) ? "在资源管理器中显示" : "Reveal in Finder"}: ${paneHtml.path.split("/").pop()}`, () => this.revealHtmlInFinder(paneHtml))))
        .child(this.actionPill(t, `copy-html-abs-${pane}`, "绝对路径", "mods/files/file.svg", false,
          `复制绝对路径: ${paneHtml.path}`, (_e, cx) => this.copyHtmlPath(paneHtml, space, false, cx)))
        .child(this.actionPill(t, `copy-html-rel-${pane}`, "相对路径", "mods/files/file.svg", false,
          "复制相对路径", (_e, cx) => this.copyHtmlPath(paneHtml, space, true, cx)))
        .child(this.actionPill(t, `open-external-browser-${pane}`, "外部打开", "mods/file-explorer/open.svg", false,
          `用外部默认浏览器打开 ${paneHtml.path.split("/").pop()}`, (_e, cx) => this.openInBrowser(paneHtml, cx))))
      .when(!paneHtml && Boolean(paneWebUrl), el => el
        .child(this.actionPill(t, `open-external-web-${pane}`, "外部打开", "mods/file-explorer/open.svg", false,
          `用${(shared("web.externalBrowser")?.name) || "系统默认浏览器"}打开 ${paneWebUrl}`, (_e, cx) => this.openExternalBrowser(paneWebUrl, cx))))
      .when(isWeb, el => {
        const zPreset = shared("web.viewportPreset") || "auto";
        const zLabel = zPreset === "zoom-110" ? "110%" : zPreset === "zoom-125" ? "125%" : "100%";
        return el
          .child(this.actionPill(t, `web-zoom-preset-${pane}`, zLabel, "mods/pane-names/zoom.svg", zPreset !== "auto",
            "切换内置网页清晰度缩放（100% → 110% → 125%，即时生效）", (_e, cx) => this.cycleWebZoomPreset(cx)))
          .child(this.actionPill(t, `toggle-web-annotator-${pane}`, annOn ? "标注中" : "标注", "mods/browser-annotator/browser.svg", annOn,
            annOn ? "关闭当前页标注面板" : "打开当前页元素与截图标注", (_e, cx) => this.toggleWebAnnotator(p.tab, paneHtml, paneWebUrl, p, tabObj, cx)));
      })
      .when(Boolean(p.terminal) && !p.mod && !isWeb, el => {
        const qInfo = shared("agent-orchestrator.queue-counts")?.[p.terminal];
        const qCount = qInfo?.count ?? 0;
        return el
          .child(this.actionPill(t, `ph-queue-${pane}`, qCount > 0 ? `Queue · ${qCount}` : "Queue", "mods/workspace-chrome/clock.svg", qCount > 0,
            "Prompt Queue：为此终端排队指令，idle/done 稳定后自动发送",
            () => setShared("agent-orchestrator.open", { mode: "queue", terminal: p.terminal, space: space?.id, folder: p.cwd, on: space?.machine ?? null, at: Date.now() })))
          .child(this.actionPill(t, `ph-handoff-${pane}`, "Handoff", "mods/pane-names/split-right.svg", false,
            "一键打包终端输出与 Git 摘要交接给其他 Agent",
            () => setShared("agent-orchestrator.open", { mode: "handoff", terminal: p.terminal, space: space?.id, folder: p.cwd, on: space?.machine ?? null, at: Date.now() })));
      })
      .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }, "向右分屏"))
      .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }, "向下分屏"))
      .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }, p.zoomed ? "退出全屏" : "放大当前窗格"))
      .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane }, "关闭窗格"));
  }
}
