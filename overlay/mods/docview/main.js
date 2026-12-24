// DocView: instant Office/PDF/spreadsheet preview pane for Herdr Desktop.
import { View, div } from "gpui-kit";
import { Editor, EditorState, ScrollHandle, TextView, h_flex, v_flex } from "gpui-base";
import { appHome, checking, exec, focused, hc, layout, nextCommand, notify, panes, props, run as cmd, setShared, settings, shared, spaces, theme, watchFolder, window as app } from "herdr";
import { resolveTargetMachine, shouldApplyExactUpgrade, shouldConsumeOpen } from "./core.js";
import { address, baseName, cachedPageSync, docPreviewEpoch, extension, invalidateStat, isAbsolute, join, loadPreview, loadXlsxSheet, localCopy, openLocal, pageOf, pageText, pagesOf, revalidateRemote, saveToDownloads, statFile, thumbsOf } from "./engine.js";
import { SheetView } from "./sheetview.js";
import { Viewer, renderStrip, stripPlacement } from "./viewer.js";
import { normalizeMarkdownForPreview } from "./markdown-normalize.js";
import { autolinkMarkdown, classifyTarget, openBuiltinWebOrHtml, resolveRevealInFinderCommand, revealInFinderLabel } from "./link-router.js";
import { fileExists, isWinPlatform, pathParent } from "./platform-runtime.js";
import { scrollLane } from "./scroll-lane.js";

function webTabName(url) {
  try {
    const u = new URL(url);
    const tail = u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "").slice(0, 24) : "";
    return `🌐 ${u.host}${tail}`;
  } catch {
    return `🌐 ${String(url).replace(/^https?:\/\//i, "").slice(0, 32)}`;
  }
}

const SLIDES = new Set(["ppt", "pptx", "pptm", "pps", "ppsx", "odp"]);
let copies = 0;
const parentDir = (p) => pathParent(p) || p;
const mb = (n) => (Number(n) / 1e6).toFixed(1);
const bytes = (n) => !Number.isFinite(n) ? "" : n < 1e3 ? `${n} B` : n < 1e6 ? `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)} KB` : `${(n / 1e6).toFixed(1)} MB`;
const ownProps = () => { let p = props(); if (typeof p === "string") try { p = JSON.parse(p); } catch { p = null; } return p && typeof p === "object" ? p : {}; };

export default class DocView extends View {
  init(_props, cx) {
    const p = ownProps();
    this.tab = p.tab ?? null; this.standalone = !this.tab && Boolean(p.file); this.ownTab = null; this.ownTabKey = null; this.lastOpenAt = 0; this.token = 0; this.reloadSeq = 0;
    this.file = null; this.fileStamp = null; this.preview = { state: "idle" };
    this.fastBackup = null; this.exactBackup = null; this.preferFast = false; this.table = null;
    this._mdSrc = null; this._mdNorm = "";
    this.viewer = new Viewer(copies++); this.viewer.onFlip = (dir, cx) => this.turn(dir, cx);
    this.strip = { box: null, key: null, thumbs: null, scroll: ScrollHandle.new(), go: (n, cx) => this.go(n, cx) };
    this.focus = cx.focus_handle(); this.sheet = new SheetView(); this.sheetTabs = ScrollHandle.new(); this.agent = { terminal: null };
    if (checking()) return;
    const req = this.tab ? shared("docview.open") : null;
    if (shouldConsumeOpen(this.tab, this.lastOpenAt, req)) { this.lastOpenAt = req.at; this.showFile(req.path, cx, req.on ?? null); }
    else if (p.file) {
      const f = focused(), sp = spaces().find((s) => s.active);
      this.showFile(isAbsolute(p.file) ? p.file : join(f?.cwd || sp?.folder || "", p.file), cx, resolveTargetMachine(p.on, sp?.machine));
    }
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        try { if (c === "focus") this.focus.focus(); } catch (e) { console.log(`docview command error: ${e?.message ?? e}`); }
        cx.notify();
      }
    });
  }
  close() {
    if (this.ownTabKey) { const m = shared("herdr.fileTabs"); if (m?.[this.ownTabKey] === this.ownTab) { const n = { ...m }; delete n[this.ownTabKey]; setShared("herdr.fileTabs", n); } }
    const tabId = this.tab || this.ownTab;
    if (tabId) { const s = shared("docview.shown"); if (s?.[tabId]) { const n = { ...s }; delete n[tabId]; setShared("docview.shown", n); } }
    this.watching?.cancel(); this.code?.release(); this.strip.scroll.release(); this.sheetTabs.release(); this.sheet.release();
  }

  watchDir(dir, cx) {
    if (!dir || this.watchedDir === dir) return;
    this.watchedDir = dir; this.watching?.cancel();
    cx.spawn(async (cx) => {
      while (this.watchedDir === dir) {
        this.watching = watchFolder(dir);
        const changed = await this.watching;
        if (this.watchedDir === dir && changed?.length) this.maybeReloadFile(cx);
      }
    });
  }
  maybeReloadFile(cx) {
    const file = this.file; if (!file || file.on) return;
    const seq = ++this.reloadSeq;
    cx.spawn(async (cx) => {
      await cx.sleep(350);
      if (seq !== this.reloadSeq || this.file !== file) return;
      invalidateStat(null, file.path);
      const rv = await revalidateRemote(null, file.path, this.preview.key, this.targetPage(), this.preview.sheet, (ms) => cx.sleep(ms));
      if (seq !== this.reloadSeq || this.file !== file || !rv?.changed) return;
      if (rv.key === "gone") { this.preview = rv.result; this.fileStamp = null; cx.notify(); return; }
      const st = await statFile(null, file.path, { fresh: true }).catch(() => null);
      if (seq !== this.reloadSeq || this.file !== file || !st || st.dir) return;
      if (this.fileStamp?.size === st.size && this.fileStamp?.mtime === st.mtime) return;
      this.fileStamp = { size: st.size, mtime: st.mtime };
      this.showFile(file.path, cx, null, { page: this.targetPage(), sheet: this.preview.sheet });
    });
  }
  showFile(path, cx, on = null, restore = null) {
    const source = { on, path };
    this.file = source; this.fileStamp = null; this.restore = restore;
    this.fastBackup = null; this.exactBackup = null; this.preferFast = false; this.table = null;
    const token = ++this.token; this.status = null; this.code?.release(); this.code = null;
    this.preview = { state: "loading", label: "Opening" };
    if (!on) this.watchDir(parentDir(path), cx);
    const alive = () => this.token === token && this.file === source;
    cx.spawn(async (cx) => {
      await loadPreview(source, {
        alive,
        update: (next) => this.apply(next, source, alive, cx),
        sleep: (ms) => cx.sleep(ms),
        fresh: Boolean(restore?.fresh),
      });
    });
  }
  prefetchNext(p, token, cx) {
    if (!p || p.kind !== "pages" || !(p.page < p.pages) || cachedPageSync(p.pdf, p.key, p.page + 1, p.pages)) return;
    cx.spawn(async (cx) => { await cx.sleep(40); if (this.token === token && !this.currentNav()) await pageOf(p.pdf, p.key, p.page + 1, p.pages, (ms) => cx.sleep(ms)).catch(() => {}); });
  }
  async apply(next, source, alive, cx) {
    if (!alive()) return;
    if (next?._epoch != null && docPreviewEpoch(source.on, source.path) !== next._epoch) return;
    if (!source.on && next.state === "ready" && Number.isFinite(next.size) && Number.isFinite(next.mtime)) {
      this.fileStamp = { size: next.size, mtime: next.mtime };
    }
    if (next.state === "loading") { this.status = next.total ? `${next.label} ${mb(next.got)}/${mb(next.total)} MB` : `${next.label}…`; if (this.preview.state === "loading") this.preview = next; cx.notify(); return; }
    if (next.state === "ready" && next.kind === "markdown" && next.fast) { this.fastBackup = { ...next, upgrading: false }; this.preview = next; this.status = next.upgrading ? "Rendering exact pages…" : null; cx.notify(); return; }
    if (next.state === "ready" && (next.kind === "pages" || next.kind === "image")) {
      if (next.kind === "pages" && !shouldApplyExactUpgrade(alive(), this.file === source, this.preferFast)) {
        this.exactBackup = next; this.status = null; if (this.preview.kind === "markdown") this.preview = { ...this.preview, upgrading: false }; cx.notify(); return;
      }
      if (next.kind === "pages") {
        const readWant = () => {
          const curP = this.preview?.state === "ready" && this.preview.kind === "pages" ? this.targetPage() : this.restore?.page;
          return Math.max(1, Math.min(next.pages, Number(curP) || next.page || 1));
        };
        for (let tries = 0; tries < 3; tries++) {
          const want = readWant();
          if (want === next.page) break;
          const jumped = await pageOf(next.pdf, next.key, want, next.pages, (ms) => cx.sleep(ms)).catch(() => null);
          if (!alive() || (next._epoch != null && docPreviewEpoch(source.on, source.path) !== next._epoch)) return;
          if (!jumped) break;
          next = { ...next, ...jumped };
        }
      }
      const ext = next.ext || "png";
      if (!(await this.viewer.show({ path: next.path, ext, width: next.width, height: next.height }, cx, alive))) return;
      if (!alive() || (next._epoch != null && docPreviewEpoch(source.on, source.path) !== next._epoch)) return;
      const handoffPage = next.kind === "pages"
        ? Math.max(1, Math.min(next.pages || 1, Number(this.preview?.state === "ready" && this.preview.kind === "pages" ? this.targetPage() : this.restore?.page) || next.page || 1))
        : null;
      if (this.nav && this.preview?.key !== next.key) this.nav = null;
      this.preview = next;
      if (next.kind === "pages") this.exactBackup = next;
      this.status = next.fast && next.upgrading ? "Rendering exact pages…" : null;
      if (!next.fast) this.restore = null;
      cx.notify();
      if (next.kind === "pages") {
        if (alive() && handoffPage && handoffPage !== next.page) {
          this.go(handoffPage, cx);
        }
        if (alive()) this.prefetchNext(this.preview, this.token, cx);
        if (alive()) await this.loadThumbs(next, cx);
      }
      return;
    }
    if (next.state === "ready" && next.kind === "sheet") {
      const liveSheet = this.preview?.state === "ready" && this.preview.kind === "sheet" ? this.preview.sheet : this.restore?.sheet;
      const want = Math.max(0, Math.min((next.sheets?.length ?? 1) - 1, Number(liveSheet) || 0));
      this.sheet.top(); this.table = null; this.restore = null;
      this.preview = next; this.status = null; this.sheetTabs.scroll_to_item(0); cx.notify();
      if (want > 0 && want < next.sheets.length) this.selectSheet(want, cx);
      return;
    }
    if (next.state === "ready" && next.kind === "text") {
      this.code?.release(); const t = theme();
      this.code = EditorState.new({ language: extension(this.file.path) || "txt", readonly: true, value: next.text, font_family: settings().font_family, font_size: 12,
        syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
    }
    this.preview = next; this.status = null; cx.notify();
  }
  selectSheet(idx, cx) {
    const p = this.preview;
    if (p.state !== "ready" || p.kind !== "sheet" || idx === p.sheet || idx < 0 || idx >= p.sheets.length) return;
    if (p.loaded[idx]) { this.preview = { ...p, sheet: idx }; this.sheet.top(); this.sheetTabs.scroll_to_item(idx); cx.notify(); return; }
    if (!p.lazy) return;
    const token = this.token, origKey = p.key; this.status = `Loading ${p.sheets[idx].name}…`; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const data = await loadXlsxSheet(p.local, p.key, idx, (ms) => cx.sleep(ms));
        if (this.token !== token || this.preview.kind !== "sheet" || this.preview.key !== origKey) return;
        this.preview = { ...this.preview, loaded: { ...this.preview.loaded, [idx]: data.active }, sheet: idx }; this.sheet.top(); this.sheetTabs.scroll_to_item(idx);
      } catch (e) { if (this.token === token) notify({ title: "docview", body: e?.message || String(e), level: "error" }); }
      finally { if (this.token === token) { this.status = null; cx.notify(); } }
    });
  }
  async loadThumbs(p, cx) {
    if (!(p.pages > 1) || this.strip.key === p.key) return;
    const k = (this.strip.key = p.key); this.strip.thumbs = null;
    const list = await thumbsOf(p, (ms) => cx.sleep(ms)).catch(() => null);
    if (this.strip.key === k) { this.strip.thumbs = list; this.strip.scroll.scroll_to_item(Math.max(0, (this.targetPage() ?? 1) - 1)); cx.notify(); }
  }
  currentNav() { const n = this.nav; return n && n.token === this.token && n.key === this.preview.key && this.preview.kind === "pages" ? n : null; }
  targetPage() { return this.currentNav()?.page ?? this.preview.page; }
  selectPage(page) { const n = this.currentNav() ?? { token: this.token, key: this.preview.key }; n.page = page; this.nav = n; this.strip.scroll.scroll_to_item(page - 1); return n; }
  turn(dir, cx) { this.go((this.targetPage() ?? 1) + dir, cx); }
  go(page, cx) {
    const p = this.preview;
    if (p.state !== "ready" || p.kind !== "pages" || page < 1 || page > p.pages || page === this.targetPage()) return;
    const running = this.currentNav();
    if (!running) {
      const c = cachedPageSync(p.pdf, p.key, page, p.pages);
      if (c && this.viewer.showSyncIfReady({ path: c.path, ext: c.ext || "png", width: c.width, height: c.height })) {
        this.preview = { ...p, ...c }; this.exactBackup = this.preview; this.strip.scroll.scroll_to_item(page - 1); this.prefetchNext(this.preview, this.token, cx); cx.notify(); return;
      }
    }
    const nav = this.selectPage(page);
    if (!running) cx.spawn(async (cx) => this.drawPages(nav, cx));
    cx.notify();
  }
  async drawPages(nav, cx) {
    try {
      while (this.currentNav() === nav && this.preview.page !== nav.page) {
        const page = nav.page, p = this.preview, origKey = p.key, alive = () => this.currentNav() === nav && nav.page === page && this.preview?.key === origKey;
        const next = await pageOf(p.pdf, p.key, page, p.pages, (ms) => cx.sleep(ms));
        if (!alive() || !(await this.viewer.show({ path: next.path, ext: next.ext || "png", width: next.width, height: next.height }, cx, alive))) break;
        if (this.preview?.key !== origKey) break;
        this.preview = { ...this.preview, ...next }; this.exactBackup = this.preview; this.prefetchNext(this.preview, this.token, cx); cx.notify();
        if (nav.page === page) break;
      }
    } catch (e) { notify({ title: "docview", body: e?.message || String(e), level: "error" }); }
    finally { if (this.nav === nav) { this.nav = null; cx.notify(); } }
  }
  key(e, cx) {
    if (e.modifiers?.platform || e.modifiers?.control || e.modifiers?.alt) return;
    const p = this.preview;
    if (e.key === "escape") {
      if (p.state === "ready" && p.kind === "sheet" && this.sheet.sel) { this.sheet.sel = null; cx.stop_propagation(); cx.notify(); return; }
      if (this.agent.terminal?.pane) { cmd("pane.focus", { pane: this.agent.terminal.pane }); cx.stop_propagation(); }
      return;
    }
    if (p.state === "ready" && p.kind === "sheet") {
      const step = { left: [0, -1], right: [0, 1], up: [-1, 0], down: [1, 0], pageup: [-20, 0], pagedown: [20, 0], tab: [0, 1], enter: [1, 0] }[e.key];
      const sh = step && p.loaded[p.sheet]; if (!sh) return;
      cx.stop_propagation(); this.sheet.move(sh, ...step); cx.notify(); return;
    }
    if (p.state === "ready" && (p.kind === "pages" || p.kind === "image")) {
      if (e.key === "=" || e.key === "+") { const s = this.viewer.scale(); if (s) { cx.stop_propagation(); this.viewer.zoomTo(s * 1.25, null, cx); } return; }
      if (e.key === "-") { const s = this.viewer.scale(); if (s) { cx.stop_propagation(); this.viewer.zoomTo(s * 0.8, null, cx); } return; }
      if (e.key === "0") { cx.stop_propagation(); this.viewer.view = null; cx.notify(); return; }
    }
    if (p.state !== "ready" || p.kind !== "pages") return;
    const t = this.targetPage(), pg = { left: t - 1, up: t - 1, pageup: t - 1, right: t + 1, down: t + 1, pagedown: t + 1, space: t + 1, home: 1, end: p.pages }[e.key];
    if (pg != null) { cx.stop_propagation(); this.go(Math.max(1, Math.min(p.pages, pg)), cx); }
  }
  relativePathFor(filePath) {
    const f = String(filePath ?? "").trim().replace(/\/+$/, "");
    if (!f) return null;
    const sp = (spaces() ?? []).find((s) => s.active);
    const tabIds = new Set((sp?.tabs ?? []).map((t) => t.id));
    const roots = [sp?.folder, focused()?.cwd, ...(panes() ?? []).filter((p) => p.terminal && p.cwd && tabIds.has(p.tab)).map((p) => p.cwd)].filter(Boolean);
    let bestRoot = null, bestRel = null;
    for (const raw of roots) {
      const r = String(raw).trim().replace(/\/+$/, "");
      if (!r) continue;
      const rel = f === r ? "" : f.startsWith(`${r}/`) ? f.slice(r.length + 1) : null;
      if (rel !== null && (bestRoot === null || r.length > bestRoot.length)) { bestRoot = r; bestRel = rel; }
    }
    return bestRel;
  }
  revealInFiles(file) {
    if (!file?.path) return;
    const find = (node) => {
      if (node?.content?.mod === "file-explorer") return [node];
      for (const child of node?.children ?? []) {
        const p = find(child);
        if (p) return [node, ...p];
      }
    };
    const path = find(layout());
    if (!path) return notify({ title: "This layout has no File Explorer panel" });
    setShared("file-explorer.reveal", { tab: this.tab || this.ownTab || focused()?.tab || null, path: file.path, on: file.on ?? null, at: Date.now() });
    for (let i = 0; i < path.length; i++) {
      const node = path[i];
      if (node.type === "stack") cmd("layout.select", { stack: node.id, child: path[i + 1].id });
      if (node.hidden) cmd("layout.show", { id: node.id });
    }
  }
  act(action, cx) {
    const file = this.file; if (!file) return;
    if (action === "copy") { cx.write_to_clipboard(file.path); notify({ title: "已复制绝对路径", body: file.path, timeout: 2000 }); return; }
    if (action === "copy-rel") {
      const rel = this.relativePathFor(file.path);
      if (rel) { cx.write_to_clipboard(rel); notify({ title: "已复制相对路径", body: rel, timeout: 2000 }); }
      else { cx.write_to_clipboard(file.path); notify({ title: "不在当前项目目录，已复制绝对路径", body: file.path, timeout: 2200 }); }
      return;
    }
    if (action === "reveal") { this.revealInFiles(file); return; }
    if (action === "refresh") { invalidateStat(file.on, file.path); this.showFile(file.path, cx, file.on, { page: this.targetPage(), sheet: this.preview.sheet, fresh: true }); return; }
    if (action === "table" && this.table) { this.nav = null; this.preview = this.table; this.table = null; cx.notify(); return; }
    if (action === "fast" && this.fastBackup) { this.preferFast = true; this.preview = this.fastBackup; cx.notify(); return; }
    if (action === "exact" && this.exactBackup) {
      this.preferFast = false;
      const ex = this.exactBackup, tok = this.token;
      cx.spawn(async (cx) => {
        const alive = () => this.token === tok && this.file === file;
        if (await this.viewer.show({ path: ex.path, ext: ex.ext || "png", width: ex.width, height: ex.height }, cx, alive)) {
          this.preview = ex;
          cx.notify();
          await this.loadThumbs(ex, cx);
        }
      });
      return;
    }
    if (action === "finder") {
      if (file.on) {
        notify({ title: revealInFinderLabel(app()?.platform), body: "远程 SSH 文件请使用「定位」或「Download」", level: "info", timeout: 2400 });
        return;
      }
      const c = resolveRevealInFinderCommand(file.path, app()?.platform || "macos");
      if (c) exec(c.command, c.args, { timeout: 5000 }).then((r) => {
        if (r.code !== 0) notify({ title: `${revealInFinderLabel(app()?.platform)} 失败`, body: r.stderr?.trim() || `exit ${r.code}`, level: "error" });
      }, (e) => notify({ title: `${revealInFinderLabel(app()?.platform)} 失败`, body: String(e?.message ?? e), level: "error" }));
      return;
    }
    if (this.busy) return;
    this.busy = action; cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (action === "agent") await this.askAgent(cx);
        else if (action === "pages") {
          const sh = this.preview; this.status = "Converting with LibreOffice…"; cx.notify();
          const pages = await pagesOf(sh.local, sh.ext, sh.key, { size: sh.size }, () => this.file === file, (ms) => cx.sleep(ms));
          if (this.file === file && await this.viewer.show({ path: pages.path, ext: pages.ext || "png", width: pages.width, height: pages.height }, cx, () => this.file === file)) {
            this.table = sh; this.preview = pages; this.busy = null; this.status = null; cx.notify(); await this.loadThumbs(pages, cx);
          }
        } else {
          const st = await statFile(file.on, file.path); if (!st) throw new Error("File not found");
          const local = await localCopy(file, st, (g, tot) => { this.status = `Fetching ${mb(g)}/${mb(tot)} MB`; cx.notify(); }, 0);
          if (action === "open") await openLocal(local);
          if (action === "download") notify({ title: "Downloaded", body: await saveToDownloads(local, baseName(file.path)) });
        }
      } catch (e) { notify({ title: "docview", body: e?.message || String(e), level: "error" }); }
      finally { this.busy = null; this.status = null; cx.notify(); }
    });
  }
  async askAgent(cx) {
    let target = this.agent.terminal;
    if (!target) { const sp = spaces().find((s) => s.active), tids = new Set((sp?.tabs ?? []).map((t) => t.id)), p0 = panes().find((x) => x.terminal && tids.has(x.tab)); if (p0) target = { pane: p0.pane, terminal: p0.terminal, on: sp?.machine ?? null }; }
    if (!target) throw new Error("Click a terminal first");
    const p = this.preview, f = this.file, name = baseName(f.path), loc = f.on ? `on machine "${f.on}"` : "on this computer";
    const out = [`[docview] ${name}`, `file: ${f.path} (${loc})`];
    if (p.kind === "pages") {
      const what = SLIDES.has(extension(f.path)) ? "slide" : "page";
      out[0] = `[docview] ${name} — ${what} ${p.page} of ${p.pages}`;
      let pic = p.path; if (target.on) { const r = await hc(["put", "--json", target.terminal, pic]); if (r.code === 0) { try { pic = JSON.parse(r.stdout).path || pic; } catch {} } }
      out.push(`picture: ${pic}`); const txt = (await pageText(p.pdf, p.page)).slice(0, 3000); if (txt) out.push(`text:\n${txt}`);
    } else if (p.kind === "sheet") {
      const sh = p.loaded[p.sheet], at = this.sheet.sel;
      if (at && sh) { const c = sh.rows[at.row]?.[at.col]; out[0] = `[docview] ${name} — sheet "${sh.name}", cell ${address(at.row, at.col)}`; out.push(`value: ${c?.text ?? "(empty)"}`); if (c?.formula) out.push(`formula: ${c.formula}`); }
      else out[0] = `[docview] ${name} — sheet "${p.sheets[p.sheet]?.name}"`;
    }
    cx.write_to_clipboard(out.join("\n") + "\n"); cmd("pane.focus", { pane: target.pane }); cmd("terminal.paste");
  }
  openMarkdownLink(rawUrl, cx) {
    const sp = spaces().find((s) => s.active);
    const on = this.file?.on ?? null;
    const target = classifyTarget(rawUrl, {
      cwd: sp?.folder || focused()?.cwd || "",
      baseFile: this.file?.path || "",
      machine: on,
    });
    if (target.kind === "noop") return;
    if (target.kind === "web") {
      if (!on && !sp?.machine) {
        cx.spawn(async (cx) => {
          const res = await openBuiltinWebOrHtml({
            kind: "web", target: target.url, name: webTabName(target.url), space: sp,
            key: `${sp?.id ?? ""}\nweb-browser\n${target.url}`,
            exec, run: cmd, setShared, shared, appHome: appHome(), platform: app()?.platform ?? "macos",
          });
          if (res === "failed") { try { cx.open_url(target.url); } catch {} }
        });
        return;
      }
      try { cx.open_url(target.url); } catch { notify({ title: "无法打开链接", body: target.url, level: "info" }); }
      return;
    }
    if (target.kind === "external-url") {
      try { cx.open_url(target.url); } catch { notify({ title: "无法打开链接", body: target.url, level: "info" }); }
      return;
    }
    if (target.kind === "external-file") {
      if (on) {
        cx.spawn(async () => {
          try {
            const st = await statFile(on, target.path);
            if (!st || st.dir) { notify({ title: "文件不存在", body: target.path, level: "warning" }); return; }
            const local = await localCopy({ on, path: target.path }, st);
            await openLocal(local);
          } catch (e) {
            notify({ title: "远端文件外部打开失败", body: String(e?.message ?? e), level: "error" });
          }
        });
        return;
      }
      openLocal(target.path).catch((e) => notify({ title: "外部打开失败", body: String(e?.message ?? e), level: "error" }));
      return;
    }
    cx.spawn(async () => {
      const exists = !on && isWinPlatform(app()?.platform)
        ? await fileExists(target.path)
        : await exec("test", ["-f", target.path], { on, timeout: 4000 }).then((r) => r.code === 0, () => false);
      if (!exists) { notify({ title: "文件不存在", body: target.path, level: "warning", timeout: 2400 }); return; }
      const name = baseName(target.path) || target.path;
      if (target.kind === "html" && !on && !sp?.machine) {
        await openBuiltinWebOrHtml({
          kind: "html", target: target.path, name, space: sp,
          key: `${sp?.id ?? ""}\nhtml-browser\n${target.path}`,
          exec, run: cmd, setShared, shared, appHome: appHome(), platform: app()?.platform ?? "macos",
        });
        return;
      }
      const targetMod = target.kind === "docview" ? "docview" : "file-editor";
      const at = target.col ? target.col - 1 : 0;
      // Keys in alphabetical order: Herdr saves props so, and the tab's localStorage goes by them as written.
      const select = targetMod === "file-editor" && target.line ? { end: at, line: target.line, start: at } : null;
      const key = `${sp?.id ?? ""}\n${targetMod}\n${on ?? ""}\n${target.path}`;
      const existing = shared("herdr.fileTabs")?.[key];
      if (existing && sp?.tabs?.some((t) => t.id === existing)) {
        if (select) setShared("file-editor.open", { tab: existing, path: target.path, on, at: Date.now(), select });
        cmd("tab.select", { id: existing });
        return;
      }
      cmd("tab.new", { name, space: sp?.id, mod: targetMod, props: { file: target.path, on, ...(select ? { select } : {}) } });
    });
  }

  btn(id, label, fn, t, strong = false, tip = null) {
    return div().id(id).px(8).h(24).flex().items_center().rounded(5).text_size(12).cursor_pointer().flex_none()
      .when(strong, (el) => el.bg(t.accent).text_color(t.background)).when(!strong, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover)))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_click((_e, cx) => fn(cx)).child(label);
  }
  render(cx) {
    const f = focused(); if (f?.pane && f.terminal) { const sp = spaces().find((s) => s.active); this.agent.terminal = { pane: f.pane, terminal: f.terminal, on: sp?.machine ?? null }; }
    if (this.standalone && !this.ownTab && this.file && f?.tab) {
      const h = panes().filter((x) => x.tab === f.tab);
      if (h.length === 1 && h[0].mod === "docview") {
        this.ownTab = f.tab;
        this.ownTabKey = `${f.space ?? ""}\ndocview\n${this.file.on ?? ""}\n${this.file.path}`;
        const tabKey = this.ownTabKey, tabId = f.tab;
        cx.spawn(async () => { setShared("herdr.fileTabs", { ...(shared("herdr.fileTabs") ?? {}), [tabKey]: tabId }); });
      }
    }
    const shownTab = this.tab || this.ownTab;
    if (shownTab && this.file?.path) {
      const shownKey = `${shownTab}\0${this.file.on ?? ""}\0${this.file.path}`;
      if (this._lastShownKey !== shownKey) {
        this._lastShownKey = shownKey;
        const payload = { path: this.file.path, on: this.file.on ?? null };
        cx.spawn(async () => { setShared("docview.shown", { ...(shared("docview.shown") ?? {}), [shownTab]: payload }); });
      }
    }
    const req = this.tab ? shared("docview.open") : null;
    if (shouldConsumeOpen(this.tab, this.lastOpenAt, req)) { this.lastOpenAt = req.at; this.showFile(req.path, cx, req.on ?? null); }
    const t = theme(), p = this.preview, name = this.file ? baseName(this.file.path) : "DocView";
    const body = p.state === "idle" ? div().flex_1().p(16).text_color(t.dim).child("Click any Office, PDF, or CSV file in Files to preview.")
      : p.state === "loading" ? div().flex_1().p(14).text_color(t.dim).child(`${p.label ?? "Loading"}…`)
      : p.state === "error" ? v_flex().flex_1().p(14).gap(10).items_start().text_color(t.dim).child(div().child(p.message)).child(this.btn("dv-open-err", "Open in default app", (cx) => this.act("open", cx), t))
      : p.kind === "markdown" ? (() => {
        if (this._mdSrc !== p.text) {
          this._mdSrc = p.text;
          const norm = normalizeMarkdownForPreview(p.text);
          this._mdNorm = autolinkMarkdown(norm)?.text ?? norm;
        }
        return v_flex().relative().flex_1().min_h(0).child(v_flex().id("docview-md-wrap").flex_1().min_h(0).overflow_y_scroll().px(28).py(22).child(div().w_full().flex().justify_center().child(div().w_full().max_w(960).child(TextView.markdown("docview-md", this._mdNorm).selectable(true).on_link_click((url, cx) => this.openMarkdownLink(url, cx)))))).child(scrollLane("docview-md-wrap"))
        .when(Boolean(p.fast || this.exactBackup), (el) => el.child(h_flex().h(30).flex_none().px(10).gap(8).items_center().border_t(1).border_color(t.border).text_size(12)
          .child(div().flex_1().text_color(t.dim).child(p.upgrading ? "Instant Preview · Rendering exact pages…" : "Fast Text Preview"))
          .when(Boolean(this.exactBackup), (b) => b.child(this.btn("dv-exact", "Exact Pages", (cx) => this.act("exact", cx), t, true)))
          .child(this.btn("dv-agent-md", "Ask agent", (cx) => this.act("agent", cx), t))));
      })()
      : p.kind === "text" ? (this.code ? Editor.new(this.code).flex_1().min_h(0) : div().flex_1())
      : p.kind === "sheet" ? this.renderSheet(p, t) : this.renderPages(p, t);
    return v_flex().id("docview").track_focus(this.focus).size_full().min_h(0).rounded(10).overflow_hidden()
      .bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .on_mouse_down("left", () => { if (p.kind !== "text") this.focus.focus(); }).on_key_down((e, cx) => this.key(e, cx))
      .child(h_flex().h(40).flex_none().px(12).gap(6).items_center().overflow_hidden().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(name))
        .when(Boolean(this.file), (el) => el.child(this.btn("dv-refresh", "↻", (cx) => this.act("refresh", cx), t, false, "刷新预览"))
          .child(this.btn("dv-reveal", "定位", (cx) => this.act("reveal", cx), t, false, "在 Files 侧边栏定位"))
          .when(!this.file?.on, (d) => d.child(this.btn("dv-finder", isWinPlatform(app()?.platform) ? "资源管理器" : "Finder", (cx) => this.act("finder", cx), t, false, revealInFinderLabel(app()?.platform))))
          .child(this.btn("dv-copy", "绝对路径", (cx) => this.act("copy", cx), t, false, "复制绝对路径"))
          .child(this.btn("dv-copy-rel", "相对路径", (cx) => this.act("copy-rel", cx), t, false, "复制相对路径"))
          .child(this.btn("dv-open", this.busy === "open" ? "打开中…" : "外部打开", (cx) => this.act("open", cx), t, false, "用系统默认应用打开"))
          .when(Boolean(this.file?.on), (d) => d.child(this.btn("dv-dl", "Download", (cx) => this.act("download", cx), t, false, "下载到本地 Downloads")))))
      .child(body)
      .when(!(p.state === "ready" && (p.kind === "pages" || p.kind === "image")), (el) => el.child(this.viewer.render(false)));
  }
  renderSheet(p, t) {
    const sh = p.loaded[p.sheet], at = this.sheet.sel, cell = at && sh ? sh.rows[at.row]?.[at.col] : null;
    const multi = p.sheets.length > 1;
    const step = (id, lbl, on, idx) => div().id(id).w(24).h(22).flex_none().flex().items_center().justify_center().rounded(4).text_size(14)
      .text_color(on ? t.foreground : t.dim).opacity(on ? 1 : 0.35)
      .when(on, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.selectSheet(idx, cx))).child(lbl);
    return v_flex().flex_1().min_h(0)
      .child(sh ? this.sheet.render(sh, t) : div().flex_1().p(14).text_color(t.dim).child("Loading sheet…"))
      .child(h_flex().id("docview-sheet-bar").h(32).flex_none().w_full().min_w(0).px(6).gap(4).items_center().border_t(1).border_color(t.border).bg(t.surface ?? t.background).text_size(12)
        .when(multi, (el) => el
          .child(step("dv-sh-prev", "‹", p.sheet > 0, p.sheet - 1))
          .child(step("dv-sh-next", "›", p.sheet < p.sheets.length - 1, p.sheet + 1))
          .child(div().flex_none().px(4).text_size(11).text_color(t.dim).whitespace_nowrap().child(`${p.sheet + 1} / ${p.sheets.length}`)))
        .child(div().relative().flex_1().min_w(0).h_full()
          .child(h_flex().id("docview-sheet-tabs").h_full().items_center().justify_start().gap(3).px(4).overflow_x_scroll().track_scroll(this.sheetTabs)
            .children(p.sheets.map((s, i) => div().id(`dv-tab-${i}`).flex_none().whitespace_nowrap().px(10).h(22).flex().items_center().rounded(5).cursor_pointer()
              .when(i === p.sheet, (x) => x.bg(t.selected).text_color(t.foreground).font_medium())
              .when(i !== p.sheet, (x) => x.text_color(t.muted).hover((h) => h.bg(t.hover).text_color(t.foreground)))
              .on_click((_e, cx) => this.selectSheet(i, cx)).child(s.name))))
          .when(multi, (el) => el.child(scrollLane("docview-sheet-tabs", "horizontal", { bottom: 0 })))))
      .child(h_flex().h(32).flex_none().px(10).gap(8).items_center().border_t(1).border_color(t.border).text_size(12)
        .child(div().flex_none().font_semibold().child(at ? address(at.row, at.col) : `${sh?.rows.length ?? 0} rows`))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(cell ? (cell.formula ? `${cell.text}   ${cell.formula}` : cell.text) : ""))
        .when(Boolean(this.status), (el) => el.child(div().flex_none().text_color(t.dim).child(this.status)))
        .when(Boolean(cell?.text), (el) => el.child(this.btn("dv-copy-cell", "Copy", (cx) => cx.write_to_clipboard(cell.text), t)))
        .when(p.ext !== "csv" && p.ext !== "tsv", (el) => el.child(this.btn("dv-pages", this.busy === "pages" ? "Converting…" : "Pages", (cx) => this.act("pages", cx), t)))
        .child(this.btn("dv-agent-sh", this.busy === "agent" ? "Sending…" : "Ask agent", (cx) => this.act("agent", cx), t, true)));
  }
  renderPages(p, t) {
    const paged = p.kind === "pages" && p.pages > 1, target = paged ? this.targetPage() : p.page, pending = target !== p.page;
    const thumb = paged && this.strip.key === p.key ? this.strip.thumbs?.[target - 1] : null;
    const where = paged ? stripPlacement(this.strip.box, p) : null, scale = this.viewer.scale();
    const step = (id, lbl, on, pg) => div().id(id).w(26).h(22).flex().items_center().justify_center().rounded(4).text_size(14).text_color(on ? t.foreground : t.dim).opacity(on ? 1 : 0.4).when(on, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.go(pg, cx))).child(lbl);
    const stage = !paged ? this.viewer.render(true)
      : (where === "below" ? v_flex() : h_flex().items_stretch()).id("docview-stage").flex_1().min_w(0).min_h(0)
        .on_size_change((sz, cx) => { const z = settings().zoom || 1, box = { width: Math.round(sz.width / z), height: Math.round(sz.height / z) }; if (box.width >= 2 && box.height >= 2 && (this.strip.box?.width !== box.width || this.strip.box?.height !== box.height)) { this.strip.box = box; cx.spawn(async (cx) => cx.notify()); } })
        .when(where === "beside", (el) => el.child(renderStrip(pending ? { ...p, page: target } : p, this.strip, where)))
        .child(this.viewer.render(true, thumb, pending))
        .when(where === "below", (el) => el.child(renderStrip(pending ? { ...p, page: target } : p, this.strip, where)));
    return v_flex().flex_1().min_h(0).child(stage)
      .child(h_flex().h(32).flex_none().px(10).gap(8).items_center().border_t(1).border_color(t.border).text_size(12)
        .when(p.kind === "pages", (el) => el.child(step("dv-prev", "‹", target > 1, target - 1).tooltip("上一页 (←/↑)")).child(div().text_color(t.muted).child(`${thumb?.rel ? target : p.page} / ${p.pages}`)).child(step("dv-next", "›", target < p.pages, target + 1).tooltip("下一页 (→/↓/Space)")))
        .when(!pending, (el) => el.child(div().id("dv-zoom").px(6).h(22).flex().items_center().rounded(4).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("切换适应窗口 / 100% (0 重置, +/- 缩放)").on_click((_e, cx) => this.viewer.toggleFit(null, cx)).child(scale ? `${Math.round(scale * 100)}%` : "")))
        .child(div().flex_1()).child(div().flex_none().text_size(11).text_color(t.dim).child(bytes(p.size)))
        .when(Boolean(this.fastBackup), (el) => el.child(this.btn("dv-fast", "Text", (cx) => this.act("fast", cx), t)))
        .when(Boolean(this.table), (el) => el.child(this.btn("dv-table", "Table", (cx) => this.act("table", cx), t)))
        .when(p.kind === "pages" && !pending, (el) => el.child(this.btn("dv-agent", this.busy === "agent" ? "Sending…" : "Ask agent", (cx) => this.act("agent", cx), t, true))));
  }
}
