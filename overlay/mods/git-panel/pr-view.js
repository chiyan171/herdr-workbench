// Reusable Orca-style GitHub PR & GitLab MR management workspace for git-panel.
import { div, image } from "gpui-kit";
import {
  v_flex, h_flex, Input, InputState, Textarea, TextareaState, TextView,
  Scrollbar, ScrollHandle, v_virtual_list, VirtualListScrollHandle,
} from "gpui-base";
import { exec, notify, run, spaces, shared, setShared, window as app } from "herdr";
import {
  extractForgeAttachments, filterForgeItems, filterForgeRepos, formatShortAge,
  normalizeForgeMarkdown, resolveForgeRepoTarget, resolveSelectedItem, shortRepoName,
} from "./forge-core.js";
import * as forge from "./forge-cli.js";
import { autolinkMarkdown, classifyTarget, findTerminalBrowser, resolveExternalOpenCommand, resolveWebOpenRoute } from "./link-router.js";

function webTabName(url) {
  try {
    const u = new URL(url);
    const tail = u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "").slice(0, 24) : "";
    return `🌐 ${u.host}${tail}`;
  } catch {
    return `🌐 ${String(url).replace(/^https?:\/\//i, "").slice(0, 32)}`;
  }
}

const ROW_H = 68;
const REPO_ROW_H = 44;
const LIST_W = 340;
const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };

export class ForgeController {
  constructor(provider) {
    this.provider = provider; // "github" | "gitlab"
    this.scroll = VirtualListScrollHandle.new();
    this.repoScroll = VirtualListScrollHandle.new();
    this.detailScroll = ScrollHandle.new();
    this.state = "open"; // open | merged | closed | all
    this.role = "all"; // all | authored | review | assigned | draft
    this.query = "";
    this.repoMode = "current"; // current | all | repo
    this.explicitCurrent = false;
    this.selectedRepo = "";
    this.pickingRepo = false;
    this.repos = [];
    this.reposLoading = false;
    this.repoQuery = "";
    this.lastWorkspaceRoot = "";
    this.me = "";
    this.items = [];
    this.loading = false;
    this.error = null;
    this.selectedKey = null;
    this.detail = null;
    this.detailLoading = false;
    this.detailGen = 0;
    this.subTab = "overview"; // overview | files | ci | commits
    this.creating = false;
    this.configuring = false;
    this.cfgLoaded = false;
    this.cfg = null;
    this.testResult = null;
    this.mergeConfirm = false;
    this.mergeMethod = "merge";
    this.mergeDeleteBranch = false;
    this.busy = null;
    this.diffPreview = "";
    this.loadedKey = "";
    this.loadGen = 0;
    this.previewMode = "preview"; // preview | raw
    this._richCache = new Map();
    this.commentsLimit = 10;
    this.attachState = new Map(); // url -> { status, localPath, relPath, error }

    this.searchInput = InputState.new({ placeholder: provider === "gitlab" ? "搜索 !MR 标题/作者/分支…" : "搜索 #PR 标题/作者/分支…" });
    this.repoFilterInput = InputState.new({ placeholder: "搜索我的仓库…" });
    this.repoInput = InputState.new({ placeholder: provider === "gitlab" ? "自定义仓库（如 group/project 或 host/group/project）" : "自定义仓库（如 owner/repo）" });
    this.cfgHost = InputState.new({ placeholder: provider === "gitlab" ? "GitLab 域名（如 gitlab.com 或自建域名）" : "github.com（或 GHE 域名）" });
    this.cfgRepo = InputState.new({ placeholder: provider === "gitlab" ? "默认仓库（留空自动取 git remote）" : "默认仓库（留空自动取 git remote）" });
    this.cfgToken = InputState.new({ placeholder: provider === "gitlab" ? "可选：覆盖 GITLAB_TOKEN（留空用 glab 登录态）" : "可选：覆盖 GH_TOKEN（留空用 gh 登录态）" });
    this.cfgProxy = InputState.new({ placeholder: "可选：代理地址（如 http://127.0.0.1:7897 或 socks5://127.0.0.1:10880）" });
    this.cfgBase = InputState.new({ placeholder: "默认目标分支（如 main / develop）" });
    this.cfgMerge = "merge";
    this.commentInput = TextareaState.new({ placeholder: "输入评论或评审意见…", rows: 3 });
    this.createTitle = InputState.new({ placeholder: provider === "gitlab" ? "MR 标题…" : "PR 标题…" });
    this.createBase = InputState.new({ placeholder: "目标分支（留空使用默认分支）" });
    this.createBody = TextareaState.new({ placeholder: "描述本次改动背景、方案与验证结果…", rows: 5 });
    this.createDraft = false;

    this.searchInput.on("change", (_e, cx) => { this.query = this.searchInput.value(); this.scroll.scroll_to_item(0); cx.notify(); });
    this.repoFilterInput.on("change", (_e, cx) => { this.repoQuery = this.repoFilterInput.value(); this.repoScroll.scroll_to_item(0); cx.notify(); });
    this.repoInput.on("change", (_e, cx) => { cx.notify(); });
    this.repoInput.on("submit", (_e, cx) => {
      const val = this.repoInput.value().trim();
      if (!val) return;
      this.selectRepoScope(this.lastCtx, "repo", val, cx);
    });
  }

  close() {
    for (const h of [
      this.scroll, this.repoScroll, this.detailScroll,
      this.searchInput, this.repoFilterInput, this.repoInput,
      this.cfgHost, this.cfgRepo, this.cfgToken, this.cfgProxy, this.cfgBase,
      this.commentInput, this.createTitle, this.createBase, this.createBody,
    ]) {
      h?.release?.();
    }
  }

  repoTarget(ctx) {
    const rem = this.provider === "gitlab" ? ctx?.remotes?.gitlab : ctx?.remotes?.github;
    return resolveForgeRepoTarget({
      repoMode: this.repoMode,
      selectedRepo: this.selectedRepo,
      currentRemoteSpec: rem?.spec || "",
      cfgRepo: this.cfg?.repo || "",
      explicitCurrent: this.explicitCurrent,
    });
  }

  effectiveRepo(ctx) {
    return this.repoTarget(ctx).repo;
  }

  selectRepoScope(ctx, mode, repoSpec, cx, { explicit = false } = {}) {
    this.repoMode = mode;
    this.explicitCurrent = mode === "current" && explicit;
    this.selectedRepo = mode === "repo" ? String(repoSpec ?? "").trim() : "";
    this.pickingRepo = false;
    this.creating = false;
    this.configuring = false;
    this.mergeConfirm = false;
    this.items = [];
    this.error = null;
    this.selectedKey = null;
    this.detail = null;
    this.diffPreview = "";
    this.loadedKey = "";
    this.scroll.scroll_to_item(0);
    if (this.repoTarget(ctx).missingCurrent) {
      this.items = [];
      this.loading = false;
      this.error = null;
      cx.notify();
      return;
    }
    this.load(ctx, cx, { force: false });
  }

  loadRepos(ctx, cx, { force = false, fromRender = false } = {}) {
    if (!ctx?.root) return;
    const cached = forge.peekCached(forge.reposCacheKey(this.provider, { on: ctx.on }));
    if (Array.isArray(cached) && cached.length > 0) this.repos = cached;
    if (this.reposLoading && !force) return;
    this.reposLoading = true;
    if (!fromRender) cx.notify();
    cx.spawn(async (cx) => {
      if (fromRender) await cx.sleep(0);
      try {
        const list = await forge.listRepos(this.provider, { cwd: ctx.root, on: ctx.on, force });
        this.repos = Array.isArray(list) ? list : [];
      } catch (e) {
        if (force) notify({ title: "加载仓库列表失败", body: String(e?.message ?? e), level: "warning" });
      } finally {
        this.reposLoading = false;
        cx.notify();
      }
    });
  }

  openConfig(ctx, cx) {
    this.configuring = true;
    this.creating = false;
    this.testResult = null;
    this.importSources = null;
    cx.spawn(async (cx) => {
      const full = await forge.loadForgeConfig(true);
      const c = full[this.provider];
      this.cfg = c;
      this.cfgLoaded = true;
      this.cfgHost.set_value(c.host || "");
      this.cfgRepo.set_value(c.repo || "");
      this.cfgToken.set_value(c.token || "");
      this.cfgProxy.set_value(c.proxy || "");
      this.cfgBase.set_value(c.defaultBase || "");
      this.cfgMerge = c.defaultMergeMethod || "merge";
      cx.notify();
      const sources = await forge.detectForgeImportSources(this.provider).catch(() => null);
      this.importSources = sources;
      cx.notify();
    });
    cx.notify();
  }

  draftConfigObj() {
    return {
      host: this.cfgHost.value().trim(),
      repo: this.cfgRepo.value().trim(),
      token: this.cfgToken.value().trim(),
      proxy: this.cfgProxy.value().trim(),
      defaultBase: this.cfgBase.value().trim(),
      defaultMergeMethod: this.cfgMerge,
    };
  }

  saveConfig(ctx, cx) {
    if (this.busy) return;
    const entry = this.draftConfigObj();
    this.busy = "保存配置";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const full = await forge.loadForgeConfig(false);
        const saved = await forge.saveForgeConfig({ ...full, [this.provider]: entry });
        this.cfg = saved[this.provider];
        this.mergeMethod = this.cfg.defaultMergeMethod || "merge";
        this.configuring = false;
        this.loadedKey = "";
        forge.clearForgeCache("rem:");
        notify({ title: `已保存 ${this.provider === "gitlab" ? "GitLab" : "GitHub"} 配置`, level: "info", timeout: 2200 });
        this.load(ctx, cx, { force: true });
      } catch (e) {
        notify({ title: "保存配置失败", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  testConfig(ctx, cx) {
    const entry = this.draftConfigObj();
    this.testResult = { ok: null, detail: "正在测试连接…" };
    cx.notify();
    cx.spawn(async (cx) => {
      this.testResult = await forge.testForgeConnection(this.provider, entry, { cwd: ctx?.root, on: ctx?.on });
      cx.notify();
    });
  }

  importLocalConfig(cx, mode = "cli") {
    cx.spawn(async (cx) => {
      const sources = this.importSources || await forge.detectForgeImportSources(this.provider).catch(() => null);
      this.importSources = sources;
      const isGl = this.provider === "gitlab";
      const cliName = isGl ? "glab" : "gh";
      const entry = mode === "magpie" ? sources?.magpie : sources?.cli;
      if (!entry || !entry.available || (!entry.host && !entry.token)) {
        if (mode === "magpie") {
          const installed = Boolean(sources?.magpie?.installed);
          notify({
            title: installed ? `第三方 Magpie 未配置 ${isGl ? "GitLab" : "GitHub"} Token` : "本机未安装第三方 Magpie",
            body: installed
              ? `已检测到 Magpie，但未在其中配置 ${isGl ? "GitLab" : "GitHub"} 凭据 Token；请改用开源 ${cliName} CLI 导入，或在下方手动填写。`
              : `本机未安装 Magpie（可选组件）；请改用开源 ${cliName} CLI 导入，或在下方手动填写 Host 与 Token。`,
            level: "info",
            timeout: 3200,
          });
        } else {
          notify({
            title: `未检测到开源 ${cliName} CLI 配置`,
            body: `请先安装并执行 ${cliName} auth login，或直接在下方手动填写 Host 与 Token。`,
            level: "info",
            timeout: 3200,
          });
        }
        cx.notify();
        return;
      }
      if (entry.host) this.cfgHost.set_value(entry.host);
      if (entry.token) this.cfgToken.set_value(entry.token);
      this.testResult = { ok: true, detail: `已从 ${mode === "magpie" ? "第三方 Magpie" : `开源 ${cliName} CLI`} (${entry.source}) 导入 Host: ${entry.host || "(默认)"}${entry.token ? " + Token" : "（使用系统 Keyring 登录态）"}` };
      cx.notify();
    });
  }

  ensureLoaded(ctx, cx) {
    this.lastCtx = ctx;
    if (ctx?.root && ctx.root !== this.lastWorkspaceRoot) {
      this.lastWorkspaceRoot = ctx.root;
      this.repoMode = "current";
      this.explicitCurrent = false;
      this.selectedRepo = "";
      this.pickingRepo = false;
      this.creating = false;
      this.configuring = false;
      this.mergeConfirm = false;
      this.items = [];
      this.error = null;
      this.selectedKey = null;
      this.detail = null;
      this.diffPreview = "";
      this.loadedKey = "";
    }
    if (!this.cfgLoaded) {
      this.cfgLoaded = true;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        const full = await forge.loadForgeConfig(false);
        this.cfg = full[this.provider];
        this.mergeMethod = this.cfg?.defaultMergeMethod || "merge";
        cx.notify();
      });
    }
    const target = this.repoTarget(ctx);
    const repo = target.repo;
    const key = `${ctx?.root ?? ""}\0${ctx?.on ?? ""}\0${this.repoMode}\0${this.explicitCurrent ? 1 : 0}\0${repo}\0${this.state}`;
    if (this.loadedKey === key) return;
    this.loadedKey = key;
    if (target.missingCurrent) {
      this.items = [];
      this.selectedKey = null;
      this.detail = null;
      this.loading = false;
      this.error = null;
      return;
    }
    this.load(ctx, cx, { force: false, fromRender: true });
  }

  load(ctx, cx, { force = false, fromRender = false } = {}) {
    if (!ctx?.root) return;
    this.lastCtx = ctx;
    const target = this.repoTarget(ctx);
    if (target.missingCurrent) {
      this.items = [];
      this.selectedKey = null;
      this.detail = null;
      this.loading = false;
      this.error = null;
      if (!fromRender) cx.notify();
      return;
    }
    const repo = target.repo;
    const label = this.provider === "gitlab" ? "GitLab MR" : "GitHub PR";
    // Instant <1ms SWR paint from RAM/disk cache before network fetch!
    const cachedList = forge.peekCached(forge.listCacheKey(this.provider, { on: ctx.on, repo, state: this.state }));
    if (Array.isArray(cachedList)) {
      this.items = cachedList;
      if (this.selectedKey && !cachedList.some((x) => x.key === this.selectedKey)) {
        this.selectedKey = cachedList[0]?.key ?? null;
        this.detail = null;
      }
      if (!this.selectedKey && cachedList.length > 0) this.selectedKey = cachedList[0].key;
      if (this.selectedKey) {
        const it = cachedList.find((x) => x.key === this.selectedKey);
        if (it) {
          const cachedDet = forge.peekCached(forge.viewCacheKey(this.provider, it.number, { cwd: ctx.root, on: ctx.on, repo: it.repo || repo }));
          if (cachedDet) this.detail = { ...cachedDet, key: it.key, repo: cachedDet.repo || it.repo || repo };
        }
      }
    }
    const cachedMe = forge.peekCached(`me:${this.provider}:${ctx.on ?? ""}`);
    if (cachedMe) this.me = cachedMe;
    const cachedRepos = forge.peekCached(forge.reposCacheKey(this.provider, { on: ctx.on }));
    if (Array.isArray(cachedRepos) && !this.repos.length) this.repos = cachedRepos;
    const prevFp = this.items.length ? this.items.map((x) => `${x.key}:${x.updatedAt}:${x.state}:${x.commentsCount || 0}`).join("|") : "";
    const hadItems = this.items.length > 0;
    this.loading = !hadItems || force;
    this.error = null;
    const gen = ++this.loadGen;
    if (!fromRender) cx.notify();
    // Non-blocking readMe (never delays PR/MR list rendering!)
    if (!this.me) {
      cx.spawn(async (cx) => {
        if (fromRender) await cx.sleep(0);
        const me = await forge.readMe(this.provider, { cwd: ctx.root, on: ctx.on }).catch(() => "");
        if (me && me !== this.me) { this.me = me; cx.notify(); }
      });
    }
    cx.spawn(async (cx) => {
      if (fromRender) await cx.sleep(0);
      cx.timer.after(18000, (cx) => {
        if (this.loadGen === gen && this.loading) {
          this.loading = false;
          this.error = { kind: "timeout", message: "请求超时，请点击「重试」或检查网络/配置" };
          cx.notify();
        }
      });
      let changed = !hadItems || force;
      try {
        const items = await forge.listItems(this.provider, { cwd: ctx.root, on: ctx.on, repo, state: this.state, force });
        if (this.loadGen !== gen) return;
        const nextFp = items.map((x) => `${x.key}:${x.updatedAt}:${x.state}:${x.commentsCount || 0}`).join("|");
        if (nextFp !== prevFp) changed = true;
        this.items = items;
        this.error = null;
        if (this.selectedKey && !items.some((x) => x.key === this.selectedKey)) {
          this.selectedKey = items[0]?.key ?? null;
          this.detail = null;
          changed = true;
        }
        if (!this.selectedKey && items.length > 0) { this.selectedKey = items[0].key; changed = true; }
        if (this.selectedKey && (changed || !this.detail)) this.loadDetail(ctx, this.selectedKey, cx, { force });
      } catch (e) {
        if (this.loadGen !== gen) return;
        this.error = { kind: e?.kind || "error", message: String(e?.message ?? e) };
        changed = true;
        if (force) notify({ title: `加载 ${label} 失败`, body: this.error.message, level: "warning" });
      } finally {
        if (this.loadGen === gen) {
          const wasLoading = this.loading;
          this.loading = false;
          if (changed || wasLoading) cx.notify();
        }
      }
    });
  }

  loadDetail(ctx, itemKey, cx, { force = false, fromRender = false } = {}) {
    if (!ctx?.root || !itemKey) return;
    const item = this.items.find((x) => x.key === itemKey);
    if (!item) return;
    this.selectedKey = item.key;
    this.commentsLimit = 10;
    this.creating = false;
    this.mergeConfirm = false;
    this.diffPreview = "";
    const itemRepo = item.repo || this.effectiveRepo(ctx);
    const cachedDet = !force ? forge.peekCached(forge.viewCacheKey(this.provider, item.number, { cwd: ctx.root, on: ctx.on, repo: itemRepo })) : null;
    this.detail = cachedDet ? { ...cachedDet, key: item.key, repo: cachedDet.repo || itemRepo } : null;
    this.detailLoading = !cachedDet || force;
    const dGen = ++this.detailGen;
    if (!fromRender) cx.notify();
    cx.spawn(async (cx) => {
      if (fromRender) await cx.sleep(0);
      try {
        const d = await forge.viewItem(this.provider, item.number, { cwd: ctx.root, on: ctx.on, repo: itemRepo, force });
        if (this.selectedKey === item.key && this.detailGen === dGen) {
          this.detail = { ...d, key: item.key, repo: d.repo || itemRepo };
        }
      } catch (e) {
        if (this.selectedKey === item.key && this.detailGen === dGen) notify({ title: "加载详情失败", body: String(e?.message ?? e), level: "error" });
      } finally {
        if (this.selectedKey === item.key && this.detailGen === dGen) this.detailLoading = false;
        cx.notify();
      }
    });
  }

  cachedRich(raw, itemCtx) {
    const s = String(raw ?? "");
    const capped = s.length > 32768 ? s.slice(0, 32768) + "\n\n…（内容过长，已截断显示）" : s;
    const k = `${capped}\0${itemCtx?.repo || ""}\0${itemCtx?.webUrl || ""}`;
    const hit = this._richCache.get(k);
    if (hit) return hit;
    const norm = normalizeForgeMarkdown(capped);
    const md = autolinkMarkdown(norm)?.text ?? norm;
    const atts = extractForgeAttachments(capped, itemCtx);
    const val = { md, atts };
    this._richCache.set(k, val);
    if (this._richCache.size > 512) this._richCache.delete(this._richCache.keys().next().value);
    return val;
  }

  openRichLink(rawUrl, atts, ctx, cx) {
    const u = String(rawUrl ?? "").trim();
    if (!u) return;
    const hitAtt = (atts ?? []).find((a) => a.url === u || a.rawUrl === u);
    if (hitAtt) {
      this.ensureAttachment(hitAtt, ctx, cx, { openAfter: true });
      return;
    }
    const sp = (spaces() ?? []).find((s) => s.active);
    const on = ctx?.on ?? null;
    const target = classifyTarget(u, { cwd: ctx?.root || sp?.folder || "", machine: on });
    if (target.kind === "noop") return;
    if (target.kind === "web") {
      if (!on && !sp?.machine) {
        if (resolveWebOpenRoute({ kind: "web", target: target.url, policy: shared("web.openPolicy") }) === "external") {
          const cmd = resolveExternalOpenCommand(target.url, shared("web.externalBrowser"), "macos");
          exec(cmd.command, cmd.args, { timeout: 5000 }).catch(() => {});
          return;
        }
        const wkey = `${sp?.id ?? ""}\nweb-browser\n${target.url}`;
        const existing = shared("herdr.webTabs")?.[wkey];
        if (existing && sp?.tabs?.some((t) => t.id === existing)) { run("tab.select", { id: existing }); return; }
        cx.spawn(async (cx) => {
          const tb = await findTerminalBrowser(exec);
          if (!tb) {
            const c = resolveExternalOpenCommand(target.url, shared("web.externalBrowser"), "macos");
            exec(c.command, c.args, { timeout: 5000 }).catch(() => { try { cx.open_url(target.url); } catch {} });
            return;
          }
          const name = webTabName(target.url);
          setShared("herdr.pendingWebTab", { space: sp?.id, key: wkey, name, url: target.url, before: (sp?.tabs ?? []).map((t) => t.id), at: Date.now() });
          run("tab.new", { name, space: sp?.id, argv: ["/usr/bin/env", "TERMINAL_BROWSER_NO_TELEMETRY=1", tb, "open", target.url] });
        });
        return;
      }
      try { cx.open_url(target.url); } catch {}
      return;
    }
    if (target.kind === "external-url") { try { cx.open_url(target.url); } catch {} return; }
    const opener = app()?.platform === "macos" ? "open" : "xdg-open";
    if (target.kind === "external-file") {
      if (!on) exec(opener, [target.path], { timeout: 5000 }).catch(() => {});
      return;
    }
    const name = target.path.split("/").pop() || target.path;
    if (target.kind === "html" && !on && !sp?.machine) {
      if (resolveWebOpenRoute({ kind: "html", target: target.path, policy: shared("web.openPolicy") }) === "external") {
        const cmd = resolveExternalOpenCommand(target.path, shared("web.externalBrowser"), "macos");
        exec(cmd.command, cmd.args, { timeout: 5000 }).catch(() => {});
        return;
      }
      const hkey = `${sp?.id ?? ""}\nhtml-browser\n${target.path}`;
      const hexist = shared("herdr.fileTabs")?.[hkey];
      if (hexist && sp?.tabs?.some((x) => x.id === hexist)) { run("tab.select", { id: hexist }); return; }
      cx.spawn(async () => {
        const tb = await findTerminalBrowser(exec);
        if (!tb) {
          const cmd = resolveExternalOpenCommand(target.path, shared("web.externalBrowser"), "macos");
          exec(cmd.command, cmd.args, { timeout: 5000 }).catch(() => {});
          return;
        }
        setShared("herdr.pendingHtmlTab", { space: sp?.id, key: hkey, name, path: target.path, before: (sp?.tabs ?? []).map((x) => x.id), at: Date.now() });
        run("tab.new", { name, space: sp?.id, argv: ["/usr/bin/env", "TERMINAL_BROWSER_NO_TELEMETRY=1", tb, "open", target.path] });
      });
      return;
    }
    const targetMod = target.kind === "docview" ? "docview" : "file-editor";
    const key = `${sp?.id ?? ""}\n${targetMod}\n${on ?? ""}\n${target.path}`;
    const exist = shared("herdr.fileTabs")?.[key];
    if (exist && sp?.tabs?.some((x) => x.id === exist)) { run("tab.select", { id: exist }); return; }
    run("tab.new", { name, space: sp?.id, mod: targetMod, props: { file: target.path, on } });
  }

  openLocalAttachment(att, localPath, cx) {
    const sp = (spaces() ?? []).find((s) => s.active);
    const name = att.name || localPath.split("/").pop() || "attachment";
    if (att.kind === "html") {
      if (resolveWebOpenRoute({ kind: "html", target: localPath, policy: shared("web.openPolicy") }) === "external") {
        const cmd = resolveExternalOpenCommand(localPath, shared("web.externalBrowser"), "macos");
        exec(cmd.command, cmd.args, { timeout: 5000 }).catch(() => {});
        return;
      }
      const hkey = `${sp?.id ?? ""}\nhtml-browser\n${localPath}`;
      const hexist = shared("herdr.fileTabs")?.[hkey];
      if (hexist && sp?.tabs?.some((x) => x.id === hexist)) { run("tab.select", { id: hexist }); return; }
      cx.spawn(async () => {
        const tb = await findTerminalBrowser(exec);
        if (tb) {
          setShared("herdr.pendingHtmlTab", { space: sp?.id, key: hkey, name, path: localPath, before: (sp?.tabs ?? []).map((x) => x.id), at: Date.now() });
          run("tab.new", { name, space: sp?.id, argv: ["/usr/bin/env", "TERMINAL_BROWSER_NO_TELEMETRY=1", tb, "open", localPath] });
        } else {
          const cmd = resolveExternalOpenCommand(localPath, shared("web.externalBrowser"), "macos");
          exec(cmd.command, cmd.args, { timeout: 5000 }).catch(() => {});
        }
      });
      return;
    }
    if (att.kind === "doc" || att.kind === "image") {
      const key = `${sp?.id ?? ""}\ndocview\n\n${localPath}`;
      const exist = shared("herdr.fileTabs")?.[key];
      if (exist && sp?.tabs?.some((x) => x.id === exist)) { run("tab.select", { id: exist }); return; }
      run("tab.new", { name, space: sp?.id, mod: "docview", props: { file: localPath, on: null } });
      return;
    }
    if (att.kind === "text") {
      const key = `${sp?.id ?? ""}\nfile-editor\n\n${localPath}`;
      const exist = shared("herdr.fileTabs")?.[key];
      if (exist && sp?.tabs?.some((x) => x.id === exist)) { run("tab.select", { id: exist }); return; }
      run("tab.new", { name, space: sp?.id, mod: "file-editor", props: { file: localPath, on: null } });
      return;
    }
    if (localPath) {
      const opener = app()?.platform === "macos" ? "open" : "xdg-open";
      cx.spawn(async (cx) => {
        try {
          const r = await exec(opener, [localPath], { timeout: 5000 });
          if (r.code !== 0) cx.open_url(att.url);
          else notify({ title: "已用系统默认软件打开", body: name, level: "info", timeout: 1800 });
        } catch {
          cx.open_url(att.url);
        }
      });
      return;
    }
    cx.open_url(att.url);
  }

  ensureAttachment(att, ctx, cx, { openAfter = false, fromRender = false } = {}) {
    const cur = this.attachState.get(att.url);
    if (cur?.status === "ready") {
      if (openAfter) this.openLocalAttachment(att, cur.localPath, cx);
      return;
    }
    if (cur?.status === "loading") return;
    this.attachState.set(att.url, { status: "loading" });
    if (!fromRender) cx.notify();
    cx.spawn(async (cx) => {
      if (fromRender) await cx.sleep(0);
      try {
        const res = await forge.downloadForgeAttachment(this.provider, att, { cwd: ctx?.root, on: ctx?.on });
        this.attachState.set(att.url, { status: "ready", ...res });
        if (openAfter) this.openLocalAttachment(att, res.localPath, cx);
      } catch (e) {
        this.attachState.set(att.url, { status: "error", error: String(e?.message ?? e) });
        if (openAfter) notify({ title: "附件预览失败", body: String(e?.message ?? e), level: "warning" });
      } finally {
        cx.notify();
      }
    });
  }

  renderRichBlock(t, id, rawText, itemCtx, ctx, cx) {
    const text = String(rawText ?? "").trim();
    if (!text) return div().text_size(12).text_color(t.dim).child("(无内容)");
    const { md, atts } = this.cachedRich(text, itemCtx);
    const images = atts.filter((a) => a.isImage);
    const kindLabel = (k) => k === "image" ? "图片" : k === "doc" ? "文档" : k === "html" ? "网页" : k === "text" ? "文本" : k === "media" ? "媒体" : "附件";
    const block = v_flex().w_full().min_w(0).gap(6);
    if (this.previewMode === "raw") {
      block.child(div().text_size(11.5).text_color(t.foreground).child(text.slice(0, 8000)));
    } else {
      block.child(div().w_full().min_w(0).text_size(12).text_color(t.foreground)
        .child(TextView.markdown(id, md).selectable(true)
          .on_link_click((url, cx) => this.openRichLink(url, atts, ctx, cx))));
    }
    if (this.previewMode === "preview" && images.length > 0) {
      const imgWrap = h_flex().w_full().gap(8).flex_wrap();
      for (let i = 0; i < Math.min(images.length, 6); i++) {
        const att = images[i];
        const st = this.attachState.get(att.url);
        if (!st) {
          let loadingCount = 0;
          for (const v of this.attachState.values()) if (v?.status === "loading") loadingCount++;
          if (loadingCount < 3) this.ensureAttachment(att, ctx, cx, { openAfter: false, fromRender: true });
        }
        if (st?.status === "ready" && st.relPath) {
          imgWrap.child(v_flex().id(`${id}-img-${i}`).gap(3).p(4).rounded(6).bg(t.background).border_1().border_color(t.border).cursor_pointer()
            .hover((s) => s.border_color(t.accent))
            .on_click((_e, cx) => this.openLocalAttachment(att, st.localPath, cx))
            .child(image(st.relPath).max_h(220).max_w(420).rounded(4))
            .child(div().max_w(260).truncate().text_size(10).text_color(t.dim).child(att.name)));
        } else if (st?.status === "loading") {
          imgWrap.child(div().px(8).py(6).rounded(5).bg(t.raised).text_size(10.5).text_color(t.dim).child(`加载图片 ${att.name}…`));
        }
      }
      block.child(imgWrap);
    }
    if (atts.length > 0) {
      block.child(h_flex().w_full().gap(6).flex_wrap()
        .children(atts.map((att, idx) => {
          const st = this.attachState.get(att.url);
          const loading = st?.status === "loading";
          return h_flex().id(`${id}-att-${idx}`).h(24).px(8).gap(6).items_center().rounded(5).bg(t.background).border_1().border_color(t.border)
            .child(div().flex_none().px(4).rounded(3).bg(tint(t.accent, "22")).text_size(9.5).text_color(t.accent).child(kindLabel(att.kind)))
            .child(div().max_w(220).truncate().text_size(11).text_color(t.foreground).child(att.name))
            .child(div().id(`${id}-att-pv-${idx}`).flex_none().px(5).h(18).flex().items_center().rounded(4).bg(t.raised).cursor_pointer().text_size(10.5).text_color(t.accent)
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.ensureAttachment(att, ctx, cx, { openAfter: true }))
              .child(loading ? "下载中…" : "预览"))
            .child(div().id(`${id}-att-ext-${idx}`).flex_none().px(5).h(18).flex().items_center().rounded(4).cursor_pointer().text_size(10.5).text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => cx.open_url(att.url))
              .child("↗"));
        })));
    }
    return block;
  }

  runAction(ctx, label, fn, cx, { reloadList = false, reloadDetail = false, refreshGit = false } = {}) {
    if (this.busy) return;
    this.busy = label;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await fn();
        notify({ title: `${label} 成功`, level: "info", timeout: 2200 });
        if (reloadList) this.load(ctx, cx, { force: true });
        else if (reloadDetail && this.selectedKey) this.loadDetail(ctx, this.selectedKey, cx, { force: true });
        if (refreshGit) ctx.onGitChanged?.(cx);
      } catch (e) {
        notify({ title: `${label} 失败`, body: String(e?.message ?? e), level: "error" });
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  render(t, ctx, isWide, cx) {
    this.ensureLoaded(ctx, cx);
    const target = this.repoTarget(ctx);
    const repo = target.repo;
    const isGl = this.provider === "gitlab";
    const kindName = isGl ? "MR" : "PR";
    const filtered = filterForgeItems(this.items, { role: this.role, query: this.query, me: this.me });
    const selItem = resolveSelectedItem(this.items, this.selectedKey, this.detail);

    const pill = (id, label, on, fn, count = null) => h_flex().id(id).h(21).px(7).gap(3).flex_none().items_center().rounded(5).cursor_pointer().text_size(10.5)
      .when(on, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { fn(cx); cx.notify(); })
      .child(label)
      .when(count !== null, (e) => e.child(div().text_size(9.5).text_color(t.dim).child(String(count))));

    const actBtn = (id, label, fn, { accent = false, danger = false, off = false, noNotify = false } = {}) =>
      h_flex().id(id).h(23).px(8).flex_none().items_center().rounded(5).text_size(11)
        .when(accent, (e) => e.bg(t.solid).text_color(t.solid_foreground).font_medium())
        .when(!accent && danger, (e) => e.bg(t.raised).text_color(t.ansi1))
        .when(!accent && !danger, (e) => e.bg(t.raised).text_color(t.foreground))
        .when(off || Boolean(this.busy), (e) => e.opacity(0.5))
        .when(!off && !this.busy, (e) => e.cursor_pointer().hover((s) => s.bg(accent ? t.accent : t.hover)))
        .on_click((_e, cx) => { cx.stop_propagation(); if (off || this.busy) return; fn(cx); if (!noNotify) cx.notify(); })
        .child(label);

    const ciDot = (st) => !st ? null : div().flex_none().w(7).h(7).rounded(4).bg(st === "pass" ? t.ansi2 : st === "fail" ? t.ansi1 : t.blocked);

    // Left list pane
    const listPane = v_flex()
      .when(isWide, (e) => e.flex_none().w(LIST_W).h_full().border_r(1).border_color(t.border))
      .when(!isWide, (e) => e.flex_1().h_full())
      .min_w(0).min_h(0).overflow_hidden()
      // Toolbar: repo + refresh + create
      .child(h_flex().flex_none().h(32).px(8).gap(4).items_center().border_b(1).border_color(t.border)
        .child(h_flex().flex_1().min_w(0).h(22).pl(6).pr(3).gap(3).items_center().rounded(5).bg(t.raised).border_1().border_color(t.border)
          .child(Input.new(this.searchInput).flex_1().min_w(0).text_size(11).text_color(t.foreground))
          .when(Boolean(this.query || this.searchInput.value()), (c) => c.child(div().id(`fg-${this.provider}-q-clr`).flex_none().px(3).rounded(4).text_size(10.5).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("清空搜索")
            .on_click((_e, cx) => { cx.stop_propagation(); this.searchInput.set_value(""); this.query = ""; this.scroll.scroll_to_item(0); this.searchInput.focus(); cx.notify(); }).child("✕"))))
        .child(actBtn(`fg-${this.provider}-new`, `+ ${kindName}`, () => {
          this.creating = true;
          this.configuring = false;
          this.createTitle.set_value(ctx.branch ? `${ctx.branch}` : "");
          this.createBase.set_value(this.cfg?.defaultBase || "");
          this.createBody.set_value("");
        }, { accent: true }))
        .child(actBtn(`fg-${this.provider}-cfg`, "⚙ 配置", (cx) => this.openConfig(ctx, cx)))
        .child(actBtn(`fg-${this.provider}-ref`, this.loading ? "…" : "↻", (cx) => this.load(ctx, cx, { force: true }))))
      // Repo scope & picker bar (always visible: default = current repo, 1-click switch to All Repos or pick from my repos)
      .child(h_flex().flex_none().h(28).px(8).gap(4).items_center().border_b(1).border_color(t.border).bg(tint(t.raised, "55"))
        .child(h_flex().id(`fg-${this.provider}-repo-pick`).flex_1().min_w(0).h(21).px(6).gap(4).items_center().rounded(5).bg(this.pickingRepo ? t.selected : t.background).border_1().border_color(this.pickingRepo ? t.accent : t.border).cursor_pointer().text_size(11).text_color(t.foreground)
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            this.pickingRepo = !this.pickingRepo;
            if (this.pickingRepo) this.loadRepos(ctx, cx, { force: false });
            cx.notify();
          })
          .child(div().flex_none().text_size(10.5).text_color(t.accent).child(target.mode === "all" ? "🌐" : "📁"))
          .child(div().flex_1().min_w(0).truncate().child(target.mode === "current" ? (target.missingCurrent ? "当前: 未绑定远端" : `当前: ${target.label}`) : target.label))
          .child(div().flex_none().text_size(9.5).text_color(t.dim).child(this.pickingRepo ? "▴" : "▾")))
        .child(pill(`fg-${this.provider}-rp-cur`, "当前", target.mode === "current", (cx) => this.selectRepoScope(ctx, "current", "", cx, { explicit: true })))
        .child(pill(`fg-${this.provider}-rp-all`, "全部", target.mode === "all", (cx) => this.selectRepoScope(ctx, "all", "", cx))))
      // State filter strip (hidden while repo picker is open)
      .when(!this.pickingRepo, (e) => e
        .child(h_flex().flex_none().px(8).py(4).gap(2).border_b(1).border_color(t.border)
          .child(pill(`fg-${this.provider}-st-open`, "Open", this.state === "open", (cx) => { this.state = "open"; this.items = []; this.error = null; this.selectedKey = null; this.detail = null; this.mergeConfirm = false; this.loadedKey = ""; this.load(ctx, cx, { force: false }); }))
          .child(pill(`fg-${this.provider}-st-merged`, "Merged", this.state === "merged", (cx) => { this.state = "merged"; this.items = []; this.error = null; this.selectedKey = null; this.detail = null; this.mergeConfirm = false; this.loadedKey = ""; this.load(ctx, cx, { force: false }); }))
          .child(pill(`fg-${this.provider}-st-closed`, "Closed", this.state === "closed", (cx) => { this.state = "closed"; this.items = []; this.error = null; this.selectedKey = null; this.detail = null; this.mergeConfirm = false; this.loadedKey = ""; this.load(ctx, cx, { force: false }); }))
          .child(pill(`fg-${this.provider}-st-all`, "All", this.state === "all", (cx) => { this.state = "all"; this.items = []; this.error = null; this.selectedKey = null; this.detail = null; this.mergeConfirm = false; this.loadedKey = ""; this.load(ctx, cx, { force: false }); })))
        // Role filter strip (fixed height so Taffy never starves v_virtual_list below)
        .child(h_flex().flex_none().h(28).px(8).gap(2).items_center().overflow_hidden().border_b(1).border_color(t.border)
          .child(pill(`fg-${this.provider}-rl-all`, "全部", this.role === "all", () => { this.role = "all"; }, this.items.length))
          .child(pill(`fg-${this.provider}-rl-me`, "我创建", this.role === "authored", () => { this.role = "authored"; }))
          .child(pill(`fg-${this.provider}-rl-rev`, "待评审", this.role === "review", () => { this.role = "review"; }))
          .child(pill(`fg-${this.provider}-rl-asg`, "指派给我", this.role === "assigned", () => { this.role = "assigned"; }))
          .child(pill(`fg-${this.provider}-rl-dft`, "Draft", this.role === "draft", () => { this.role = "draft"; }))))
      // List body OR searchable Repo Picker drawer
      .child(this.pickingRepo
        ? (() => {
          const filteredRepos = filterForgeRepos(this.repos, this.repoQuery);
          const rem = isGl ? ctx?.remotes?.gitlab : ctx?.remotes?.github;
          return v_flex().flex_1().w_full().min_h(0).overflow_hidden()
            .child(h_flex().flex_none().h(30).px(8).gap(4).items_center().border_b(1).border_color(t.border)
              .child(h_flex().flex_1().min_w(0).h(22).pl(6).pr(3).gap(3).items_center().rounded(5).bg(t.raised).border_1().border_color(t.border)
                .child(Input.new(this.repoFilterInput).flex_1().min_w(0).text_size(11).text_color(t.foreground))
                .when(Boolean(this.repoQuery || this.repoFilterInput.value()), (c) => c.child(div().id(`fg-${this.provider}-rq-clr`).flex_none().px(3).rounded(4).text_size(10.5).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("清空仓库搜索")
                  .on_click((_e, cx) => { cx.stop_propagation(); this.repoFilterInput.set_value(""); this.repoQuery = ""; this.repoScroll.scroll_to_item(0); this.repoFilterInput.focus(); cx.notify(); }).child("✕"))))
              .child(actBtn(`fg-${this.provider}-rp-ref`, this.reposLoading ? "…" : "↻", (cx) => this.loadRepos(ctx, cx, { force: true })))
              .child(actBtn(`fg-${this.provider}-rp-close`, "✕", () => { this.pickingRepo = false; })))
            .child(h_flex().id(`fg-${this.provider}-rp-pin-cur`).flex_none().h(28).px(10).gap(6).items_center().border_b(1).border_color(t.border).cursor_pointer()
              .when(target.mode === "current", (s) => s.bg(t.selected)).hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.selectRepoScope(ctx, "current", "", cx, { explicit: true }))
              .child(div().flex_none().text_size(10.5).text_color(t.accent).child("★"))
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(
                (rem?.spec || this.cfg?.repo)
                  ? `当前仓库 · ${shortRepoName(rem?.spec || this.cfg?.repo)}`
                  : `当前仓库 · 未检测到 ${isGl ? "GitLab" : "GitHub"} remote`
              )))
            .child(h_flex().id(`fg-${this.provider}-rp-pin-all`).flex_none().h(28).px(10).gap(6).items_center().border_b(1).border_color(t.border).cursor_pointer()
              .when(target.mode === "all", (s) => s.bg(t.selected)).hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.selectRepoScope(ctx, "all", "", cx))
              .child(div().flex_none().text_size(10.5).text_color(t.accent).child("🌐"))
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(`全部仓库（跨仓全部 ${kindName}）`)))
            .child(filteredRepos.length === 0
              ? div().flex_1().p(12).text_size(11.5).text_color(t.dim).child(this.reposLoading ? "正在加载我的仓库列表…" : "未找到匹配的仓库")
              : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
                .child(div().absolute().inset_0()
                  .child(v_virtual_list(`fg-rlist-${this.provider}`, filteredRepos.length, REPO_ROW_H, (i) => filteredRepos[i].key, (range) => {
                    const out = [];
                    for (let i = range.start; i < Math.min(filteredRepos.length, range.end); i++) {
                      const r = filteredRepos[i];
                      const active = target.repo && r.spec === target.repo;
                      out.push(v_flex().w_full().min_w(0).h(REPO_ROW_H).flex_none().px(10).py(5).gap(2).border_b(1).border_color(t.border).cursor_pointer()
                        .when(active, (e) => e.bg(t.selected))
                        .when(!active, (e) => e.hover((s) => s.bg(t.hover)))
                        .child(h_flex().w_full().min_w(0).gap(5).items_center()
                          .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(r.fullName))
                          .child(div().flex_none().text_size(9.5).text_color(t.dim).child(formatShortAge(r.updatedAt))))
                        .child(h_flex().w_full().min_w(0).gap(6).items_center()
                          .child(div().flex_none().px(4).rounded(3).bg(t.raised).text_size(9).text_color(t.muted).child(r.visibility))
                          .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(r.defaultBranch))
                          .when(r.archived, (e) => e.child(div().flex_none().text_size(9.5).text_color(t.blocked).child("已归档")))));
                    }
                    return out;
                  }).track_scroll(this.repoScroll).size_full().on_item_click((key, cx) => {
                    const r = filteredRepos.find((x) => x.key === key);
                    if (r) this.selectRepoScope(ctx, "repo", r.spec, cx);
                  })))
                .child(Scrollbar.vertical(`fg-rlist-${this.provider}`).viewport_from_layout().absolute().inset_0()))
            .child(h_flex().flex_none().px(8).py(5).gap(4).items_center().border_t(1).border_color(t.border).bg(tint(t.raised, "66"))
              .child(h_flex().flex_1().min_w(0).h(22).pl(6).pr(3).gap(3).items_center().rounded(5).bg(t.background).border_1().border_color(t.border)
                .child(Input.new(this.repoInput).flex_1().min_w(0).text_size(11).text_color(t.foreground))
                .when(Boolean(this.repoInput.value()), (c) => c.child(div().id(`fg-${this.provider}-ri-clr`).flex_none().px(3).rounded(4).text_size(10.5).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("清空仓库路径")
                  .on_click((_e, cx) => { cx.stop_propagation(); this.repoInput.set_value(""); this.repoInput.focus(); cx.notify(); }).child("✕"))))
              .child(actBtn(`fg-${this.provider}-go`, "加载", (cx) => {
                const val = this.repoInput.value().trim();
                if (val) this.selectRepoScope(ctx, "repo", val, cx);
              })));
        })()
        : target.missingCurrent
        ? v_flex().flex_1().p(14).gap(8)
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`当前仓库未关联 ${isGl ? "GitLab" : "GitHub"}`))
          .child(div().text_size(11.5).text_color(t.muted).child(`当前目录 (${String(ctx?.root ?? "").split("/").filter(Boolean).pop() || "workspace"}) 未检测到 ${isGl ? "GitLab" : "GitHub"} remote，可直接选择仓库、绑定默认仓库，或切回全部仓库。`))
          .child(h_flex().gap(6).flex_wrap()
            .child(actBtn(`fg-${this.provider}-miss-pick`, "选择仓库…", (cx) => { this.pickingRepo = true; this.loadRepos(ctx, cx, { force: false }); cx.notify(); }, { accent: true }))
            .child(actBtn(`fg-${this.provider}-miss-all`, "查看全部仓库", (cx) => this.selectRepoScope(ctx, "all", "", cx)))
            .child(actBtn(`fg-${this.provider}-miss-cfg`, "⚙ 绑定默认仓库", (cx) => this.openConfig(ctx, cx))))
        : this.error
        ? v_flex().flex_1().p(12).gap(8)
          .child(div().text_size(12).font_semibold().text_color(t.ansi1).child(`${isGl ? "GitLab" : "GitHub"} 连接/读取异常`))
          .child(div().text_size(11.5).text_color(t.muted).child(this.error.message))
          .child(h_flex().gap(6)
            .child(actBtn(`fg-${this.provider}-retry`, "↻ 重试", (cx) => this.load(ctx, cx, { force: true }), { accent: true }))
            .child(actBtn(`fg-${this.provider}-err-cfg`, "⚙ 打开配置", (cx) => this.openConfig(ctx, cx))))
        : filtered.length === 0
          ? div().flex_1().p(14).text_size(12).text_color(t.dim).child(this.loading ? `正在加载 ${kindName} 列表…` : `当前筛选下没有 ${kindName}`)
          : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
            .child(div().absolute().inset_0()
              .child(v_virtual_list(`fg-vlist-${this.provider}`, filtered.length, ROW_H, (i) => filtered[i].key, (range) => {
                const out = [];
                for (let i = range.start; i < Math.min(filtered.length, range.end); i++) {
                  const it = filtered[i], sel = it.key === this.selectedKey && !this.creating;
                  const repoTag = target.isCrossRepo && it.repo ? shortRepoName(it.repo) : "";
                  out.push(v_flex().w_full().min_w(0).h(ROW_H).flex_none().px(10).py(7).gap(3).border_b(1).border_color(t.border).cursor_pointer()
                    .when(sel, (e) => e.bg(t.selected))
                    .when(!sel, (e) => e.hover((s) => s.bg(t.hover)))
                    .child(h_flex().w_full().min_w(0).gap(5).items_center()
                      .when(Boolean(it.ciState), (e) => e.child(ciDot(it.ciState)))
                      .child(div().flex_none().text_size(11).font_semibold().text_color(t.accent).child(it.refLabel))
                      .when(it.draft, (e) => e.child(div().flex_none().px(4).rounded(3).bg(t.raised).text_size(9.5).text_color(t.dim).child("Draft")))
                      .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(it.title))
                      .child(div().flex_none().text_size(10).text_color(t.dim).child(formatShortAge(it.updatedAt))))
                    .child(h_flex().w_full().min_w(0).gap(6).items_center()
                      .when(Boolean(repoTag), (e) => e.child(div().flex_none().max_w(120).truncate().px(4).rounded(3).bg(t.raised).text_size(9.5).text_color(t.muted).child(repoTag)))
                      .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.muted).child(`${it.author} · ${it.sourceBranch} → ${it.targetBranch}`))
                      .when(it.hasConflicts, (e) => e.child(div().flex_none().text_size(9.5).text_color(t.ansi1).child("冲突")))
                      .when(it.reviewState === "approved", (e) => e.child(div().flex_none().text_size(9.5).text_color(t.ansi2).child("✓ 已批准")))
                      .when(it.reviewState === "changes_requested", (e) => e.child(div().flex_none().text_size(9.5).text_color(t.ansi1).child("需修改")))
                      .when(it.commentsCount > 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.dim).child(`💬${it.commentsCount}`)))));
                }
                return out;
              }).track_scroll(this.scroll).size_full().on_item_click((key, cx) => {
                const it = filtered.find((x) => x.key === key);
                if (it) this.loadDetail(ctx, it.key, cx);
              })))
            .child(Scrollbar.vertical(`fg-vlist-${this.provider}`).viewport_from_layout().absolute().inset_0()));

    // Right pane: Config form OR Create form OR Selected PR/MR detail
    let rightPane;
    if (this.configuring) {
      const cfgField = (lbl, st) => v_flex().flex_none().gap(4)
        .child(div().text_size(11).text_color(t.muted).child(lbl))
        .child(h_flex().h(28).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
          .child(Input.new(st).flex_1().min_w(0).text_size(12).text_color(t.foreground)));
      rightPane = div().flex_1().h_full().min_w(0).min_h(0).relative().overflow_hidden()
        .child(v_flex().id(`fg-cfg-${this.provider}`).absolute().inset_0().overflow_y_scroll().p(14).gap(10)
          .child(h_flex().flex_none().gap(8).items_center().flex_wrap()
            .child(div().font_semibold().text_size(13.5).child(`${isGl ? "GitLab MR" : "GitHub PR"} 连接与偏好配置`))
            .child(div().flex_1())
            .child(div().when(this.importSources && !this.importSources.cli?.available, (e) => e.opacity(0.48))
              .child(actBtn(`fg-cfg-imp-cli-${this.provider}`, `⚡ 从 ${isGl ? "glab" : "gh"} CLI 导入`, (cx) => this.importLocalConfig(cx, "cli"))
                .tooltip(this.importSources?.cli?.available
                  ? `从本机开源 ${isGl ? "glab" : "gh"} CLI 导入 Host 与登录凭据`
                  : `本机未检测到 ${isGl ? "glab" : "gh"} CLI 登录配置，点击查看指引`)))
            .child(div().when(!this.importSources?.magpie?.available, (e) => e.opacity(0.48))
              .child(actBtn(`fg-cfg-imp-magpie-${this.provider}`, "📦 第三方 Magpie 导入", (cx) => this.importLocalConfig(cx, "magpie"))
                .tooltip(this.importSources?.magpie?.available
                  ? `从本机第三方 Magpie 导入 ${isGl ? "GitLab" : "GitHub"} Token 凭据`
                  : this.importSources?.magpie?.installed
                    ? `已检测到 Magpie，但未配置 ${isGl ? "GitLab" : "GitHub"} Token 凭据`
                    : "本机未安装第三方 Magpie（可选）")))
            .child(actBtn(`fg-cfg-test-${this.provider}`, "测试连接", (cx) => this.testConfig(ctx, cx)))
            .child(actBtn(`fg-cfg-cancel-${this.provider}`, "取消", () => { this.configuring = false; }))
            .child(actBtn(`fg-cfg-save-${this.provider}`, "保存配置", (cx) => this.saveConfig(ctx, cx), { accent: true, noNotify: true })))
          .child(cfgField(isGl ? "GitLab 实例域名 (GITLAB_HOST)" : "GitHub 域名 (GH_HOST)", this.cfgHost))
          .child(cfgField("默认仓库路径（留空自动识别 git remote）", this.cfgRepo))
          .child(cfgField(isGl ? "个人访问令牌 GITLAB_TOKEN（可选，仅保存在本机 0600 配置文件）" : "个人访问令牌 GH_TOKEN（可选，仅保存在本机 0600 配置文件）", this.cfgToken))
          .child(cfgField("HTTP / SOCKS 代理（可选，解决公司内网/VPN 连通问题）", this.cfgProxy))
          .child(cfgField("默认目标分支（新建 PR/MR 时预填）", this.cfgBase))
          .child(v_flex().flex_none().gap(4)
            .child(div().text_size(11).text_color(t.muted).child("默认合并策略"))
            .child(h_flex().gap(4)
              .child(pill(`fg-cfg-mm-m`, "Merge", this.cfgMerge === "merge", () => { this.cfgMerge = "merge"; }))
              .child(pill(`fg-cfg-mm-s`, "Squash", this.cfgMerge === "squash", () => { this.cfgMerge = "squash"; }))
              .child(pill(`fg-cfg-mm-r`, "Rebase", this.cfgMerge === "rebase", () => { this.cfgMerge = "rebase"; })))))
        .child(Scrollbar.vertical(`fg-cfg-${this.provider}`).absolute().inset_0())
        .when(Boolean(this.testResult), (e) => e.child(h_flex().id(`fg-cfg-tr-${this.provider}`).absolute().bottom(12).left(14).right(14).px(10).py(7).gap(8).items_center().rounded(8).bg(t.popover).border_1()
          .border_color(this.testResult.ok === true ? tint(t.ansi2, "66") : this.testResult.ok === false ? tint(t.ansi1, "66") : t.border).shadow_md()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .child(div().flex_1().min_w(0).text_size(11.5)
            .text_color(this.testResult.ok === true ? t.ansi2 : this.testResult.ok === false ? t.ansi1 : t.muted)
            .child(this.testResult.detail))
          .child(div().id(`fg-cfg-tr-x-${this.provider}`).px(4).cursor_pointer().text_size(11).text_color(t.dim)
            .on_click((_e, cx) => { cx.stop_propagation(); this.testResult = null; cx.notify(); }).child("✕"))));
    } else if (this.creating) {
      rightPane = div().flex_1().h_full().min_w(0).min_h(0).relative().overflow_hidden()
        .child(v_flex().id(`fg-create-${this.provider}`).absolute().inset_0().overflow_y_scroll().p(14).gap(10)
          .child(h_flex().flex_none().gap(8).items_center()
            .child(div().font_semibold().text_size(13.5).child(`新建 ${isGl ? "GitLab MR" : "GitHub PR"}`))
            .child(div().text_size(11).text_color(t.dim).child(ctx.branch ? `源分支: ${ctx.branch}` : ""))
            .child(div().flex_1())
            .child(actBtn(`fg-cr-cancel-${this.provider}`, "取消", () => { this.creating = false; }))
            .child(actBtn(`fg-cr-submit-${this.provider}`, this.busy || `提交 ${kindName}`, (cx) => {
              this.runAction(ctx, `创建 ${kindName}`, async () => {
                await forge.createItem(this.provider, {
                  title: this.createTitle.value(),
                  body: this.createBody.value(),
                  base: this.createBase.value(),
                  draft: this.createDraft,
                }, { cwd: ctx.root, on: ctx.on, repo });
                this.creating = false;
              }, cx, { reloadList: true });
            }, { accent: true })))
          .child(v_flex().flex_none().gap(4)
            .child(div().text_size(11).text_color(t.muted).child("标题"))
            .child(h_flex().h(28).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
              .child(Input.new(this.createTitle).flex_1().min_w(0).text_size(12).text_color(t.foreground))))
          .child(h_flex().flex_none().gap(8).items_center()
            .child(h_flex().flex_1().min_w(0).h(28).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
              .child(Input.new(this.createBase).flex_1().min_w(0).text_size(12).text_color(t.foreground)))
            .child(pill(`fg-cr-draft-${this.provider}`, this.createDraft ? "Draft: 开" : "Draft: 关", this.createDraft, () => { this.createDraft = !this.createDraft; })))
          .child(v_flex().flex_none().gap(4)
            .child(div().text_size(11).text_color(t.muted).child("描述 (Markdown)"))
            .child(Textarea.new(this.createBody).w_full().h(160).p(8).rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(12).text_color(t.foreground))))
        .child(Scrollbar.vertical(`fg-create-${this.provider}`).absolute().inset_0());
    } else if (!selItem) {
      rightPane = v_flex().flex_1().h_full().min_w(0).min_h(0).p(16).gap(6)
        .child(div().text_size(13).font_semibold().child(`${isGl ? "GitLab MR" : "GitHub PR"} 工作台`))
        .child(div().text_size(12).text_color(t.muted).child(repo ? `当前仓库: ${repo}。从左侧选择一条 ${kindName} 查看详情、审批、合并或交给 Agent 处理。` : `未检测到当前目录的 ${isGl ? "GitLab" : "GitHub"} remote，可在左侧输入自定义仓库路径或点击「+ ${kindName}」。`));
    } else {
      const it = selItem;
      const itemRepo = it.repo || repo;
      const itemCtx = { provider: this.provider, host: this.cfg?.host || (isGl ? "" : "github.com"), repo: itemRepo, webUrl: it.url };
      const bodyScroll = div().flex_1().w_full().min_h(0).relative().overflow_hidden()
        .child(v_flex().id(`fg-det-${this.provider}`).absolute().inset_0().overflow_y_scroll().track_scroll(this.detailScroll).p(12).gap(10)
          .when(this.subTab === "overview", (e) => e
            .child(v_flex().flex_none().p(10).gap(6).rounded(7).bg(tint(t.raised, "66")).border_1().border_color(t.border)
              .child(h_flex().gap(6).items_center()
                .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child("描述"))
                .child(pill(`fg-pv-md-${it.key}`, "预览", this.previewMode === "preview", () => { this.previewMode = "preview"; }))
                .child(pill(`fg-pv-raw-${it.key}`, "原文", this.previewMode === "raw", () => { this.previewMode = "raw"; })))
              .child(this.renderRichBlock(t, `fg-body-${it.key}`, it.body, itemCtx, ctx, cx)))
            .child(v_flex().flex_none().gap(6)
              .child(div().text_size(11).font_semibold().text_color(t.muted).child(`讨论与评审 (${it.discussions?.length ?? 0})`))
              .children((it.discussions ?? []).slice(0, this.commentsLimit).map((cm, idx) =>
                v_flex().id(`fg-cm-${idx}`).flex_none().p(8).gap(4).rounded(6).bg(t.raised).border_1().border_color(t.border)
                  .child(h_flex().gap(6).items_center()
                    .child(div().text_size(11).font_semibold().text_color(t.foreground).child(`@${cm.author}`))
                    .when(Boolean(cm.reviewState), (x) => x.child(div().px(4).rounded(3).bg(tint(t.accent, "22")).text_size(9.5).text_color(t.accent).child(cm.reviewState)))
                    .child(div().text_size(10).text_color(t.dim).child(formatShortAge(cm.createdAt))))
                  .child(this.renderRichBlock(t, `fg-cm-md-${it.key}-${idx}`, cm.body, itemCtx, ctx, cx))))
              .when((it.discussions?.length ?? 0) > this.commentsLimit, (x) => x.child(actBtn(
                `fg-cm-more-${it.key}`,
                `展开更多讨论（已显示 ${this.commentsLimit}/${it.discussions.length}）`,
                () => { this.commentsLimit += 20; },
              ))))
            .child(v_flex().flex_none().gap(6)
              .child(Textarea.new(this.commentInput).w_full().h(64).p(8).rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(12).text_color(t.foreground))
              .child(h_flex().gap(6)
                .child(actBtn(`fg-send-cm-${it.key}`, "发表评论", (cx) => {
                  const text = this.commentInput.value(), curKey = it.key;
                  if (!text.trim()) return;
                  this.runAction(ctx, "发表评论", async () => {
                    await forge.commentItem(this.provider, it.number, text, { cwd: ctx.root, on: ctx.on, repo: itemRepo });
                    if (this.selectedKey === curKey) this.commentInput.set_value("");
                  }, cx, { reloadDetail: true });
                }, { accent: true, noNotify: true }))
                .child(actBtn(`fg-rev-ap-${it.key}`, "✓ Approve", (cx) => {
                  const text = this.commentInput.value(), curKey = it.key;
                  this.runAction(ctx, "Approve", async () => {
                    await forge.reviewItem(this.provider, it.number, { action: "approve", body: text }, { cwd: ctx.root, on: ctx.on, repo: itemRepo });
                    if (this.selectedKey === curKey) this.commentInput.set_value("");
                  }, cx, { reloadList: true, reloadDetail: true });
                }))
                .when(!isGl, (x) => x.child(actBtn(`fg-rev-rc-${it.key}`, "Request Changes", (cx) => {
                  const text = this.commentInput.value() || "Please address the feedback.", curKey = it.key;
                  this.runAction(ctx, "Request Changes", async () => {
                    await forge.reviewItem(this.provider, it.number, { action: "request-changes", body: text }, { cwd: ctx.root, on: ctx.on, repo: itemRepo });
                    if (this.selectedKey === curKey) this.commentInput.set_value("");
                  }, cx, { reloadList: true, reloadDetail: true });
                }, { danger: true }))))))
          .when(this.subTab === "files", (e) => e
            .child(h_flex().flex_none().gap(8).items_center()
              .child(div().text_size(11.5).text_color(t.muted).child(`变更文件 (${it.files?.length ?? it.changedFiles ?? 0})`))
              .child(actBtn(`fg-load-diff-${it.key}`, "加载完整 Patch Diff", (cx) => {
                const curKey = it.key;
                this.runAction(ctx, "读取 Diff", async () => {
                  const diff = (await forge.readItemDiff(this.provider, it.number, { cwd: ctx.root, on: ctx.on, repo: itemRepo })).slice(0, 16000);
                  if (this.selectedKey === curKey) this.diffPreview = diff;
                }, cx);
              })))
            .children((it.files ?? []).map((f, idx) =>
              h_flex().id(`fg-fl-${idx}`).flex_none().h(24).px(8).gap(8).items_center().rounded(5).bg(tint(t.raised, "44"))
                .child(div().flex_none().w(14).text_size(11).font_semibold().text_color(f.mark === "A" ? t.ansi2 : f.mark === "D" ? t.ansi1 : t.blocked).child(f.mark))
                .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(f.path))
                .when(f.add > 0, (x) => x.child(div().flex_none().text_size(10.5).text_color(t.ansi2).child(`+${f.add}`)))
                .when(f.del > 0, (x) => x.child(div().flex_none().text_size(10.5).text_color(t.ansi1).child(`-${f.del}`)))))
            .when(Boolean(this.diffPreview), (x) => x.child(div().flex_none().p(8).rounded(6).bg(t.raised).text_size(11).text_color(t.foreground).child(this.diffPreview))))
          .when(this.subTab === "ci", (e) => e
            .child(div().flex_none().text_size(11.5).text_color(t.muted).child(`CI / Pipeline 检查 (${it.checks?.length ?? 0})`))
            .children((it.checks ?? []).length === 0
              ? [div().flex_none().text_size(12).text_color(t.dim).child("暂无 CI 检查记录")]
              : (it.checks ?? []).map((c, idx) =>
                h_flex().id(`fg-ci-${idx}`).flex_none().h(28).px(8).gap(8).items_center().rounded(5).bg(t.raised)
                  .child(ciDot(c.state) || div().w(7).h(7).rounded(4).bg(t.dim))
                  .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(c.name))
                  .child(div().flex_none().text_size(10.5).text_color(c.state === "fail" ? t.ansi1 : c.state === "pass" ? t.ansi2 : t.muted).child(c.state))
                  .when(Boolean(c.url), (x) => x.child(actBtn(`fg-ci-open-${idx}`, "打开", (cx2) => cx2.open_url(c.url)))))))
          .when(this.subTab === "commits", (e) => e
            .children((it.commits ?? []).length === 0
              ? [div().flex_none().text_size(12).text_color(t.dim).child("暂无提交记录")]
              : (it.commits ?? []).map((c, idx) =>
                h_flex().id(`fg-cmt-${idx}`).flex_none().h(26).px(8).gap(8).items_center().rounded(5).bg(tint(t.raised, "44"))
                  .child(div().flex_none().text_size(10.5).text_color(t.accent).child(String(c.sha).slice(0, 7)))
                  .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(c.subject))
                  .child(div().flex_none().text_size(10).text_color(t.dim).child(c.author))))))
        .child(Scrollbar.vertical(`fg-det-${this.provider}`).absolute().inset_0());

      rightPane = v_flex().relative().flex_1().h_full().min_w(0).min_h(0).overflow_hidden()
        // Detail header
        .child(v_flex().flex_none().px(12).py(8).gap(6).border_b(1).border_color(t.border)
          .child(h_flex().gap(6).items_center()
            .when(!isWide, (e) => e.child(actBtn(`fg-back-${it.key}`, "← 列表", () => { this.selectedKey = null; })))
            .child(div().flex_none().font_semibold().text_size(13).text_color(t.accent).child(it.refLabel))
            .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(13).child(it.title))
            .when(Boolean(itemRepo), (e) => e.child(div().flex_none().max_w(180).truncate().px(5).rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(shortRepoName(itemRepo))))
            .when(this.detailLoading, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child("同步中…"))))
          .child(div().text_size(11).text_color(t.muted).child(`${it.author} · ${it.sourceBranch} → ${it.targetBranch} · 状态: ${it.state}${it.draft ? " (Draft)" : ""}${it.hasConflicts ? " · 存在冲突" : ""}`))
          // Action toolbar
          .child(h_flex().gap(4).flex_wrap()
            .child((() => {
              const curRemoteSpec = (isGl ? ctx?.remotes?.gitlab : ctx?.remotes?.github)?.spec || "";
              const sameRepo = !itemRepo || !curRemoteSpec || itemRepo.toLowerCase() === curRemoteSpec.toLowerCase();
              return actBtn(`fg-co-${it.key}`, "Checkout", (cx) => this.runAction(ctx, "Checkout", () => forge.checkoutItem(this.provider, it.number, { cwd: ctx.root, on: ctx.on, repo: itemRepo }), cx, { refreshGit: true }), { off: !sameRepo })
                .tooltip(sameRepo ? `检出 ${kindName} 分支到本地工作区` : `此 ${kindName} 属于 ${shortRepoName(itemRepo)}，与当前工作区远端不一致`);
            })())
            .child(actBtn(`fg-wt-${it.key}`, "Worktree 打开", () => {
              setShared("agent-orchestrator.open", {
                mode: "worktree-create",
                folder: ctx.root,
                on: ctx.on ?? null,
                prNumber: it.number,
                forgeKind: this.provider,
                at: Date.now(),
              });
            }).tooltip(`基于此 ${kindName} 新建隔离 Worktree Space 并可选自动启动 Agent`))
            .when(it.state === "open", (e) => e
              .child(actBtn(`fg-mg-${it.key}`, "Merge…", () => { this.mergeConfirm = !this.mergeConfirm; }, { accent: true }))
              .child(actBtn(`fg-rb-${it.key}`, isGl ? "Rebase" : "更新分支", (cx) => this.runAction(ctx, "更新分支", () => forge.updateBranch(this.provider, it.number, { cwd: ctx.root, on: ctx.on, repo: itemRepo }), cx, { reloadDetail: true })))
              .child(actBtn(`fg-dr-${it.key}`, it.draft ? "标为 Ready" : "转为 Draft", (cx) => {
                const prev = it.draft; it.draft = !prev;
                this.runAction(ctx, "切换 Draft", async () => {
                  try { await forge.setDraftState(this.provider, it.number, !prev, { cwd: ctx.root, on: ctx.on, repo: itemRepo }); }
                  catch (e) { it.draft = prev; throw e; }
                }, cx, { reloadList: true, reloadDetail: true });
              }, { noNotify: true }))
              .child(actBtn(`fg-cl-${it.key}`, "关闭", (cx) => {
                const prev = it.state; it.state = "closed";
                this.runAction(ctx, `关闭 ${kindName}`, async () => {
                  try { await forge.setCloseState(this.provider, it.number, true, { cwd: ctx.root, on: ctx.on, repo: itemRepo }); }
                  catch (e) { it.state = prev; throw e; }
                }, cx, { reloadList: true });
              }, { danger: true, noNotify: true })))
            .when(it.state === "closed", (e) => e
              .child(actBtn(`fg-ro-${it.key}`, "重新打开", (cx) => {
                const prev = it.state; it.state = "open";
                this.runAction(ctx, `重开 ${kindName}`, async () => {
                  try { await forge.setCloseState(this.provider, it.number, false, { cwd: ctx.root, on: ctx.on, repo: itemRepo }); }
                  catch (e) { it.state = prev; throw e; }
                }, cx, { reloadList: true });
              }, { noNotify: true })))
            .when(Boolean(it.url), (e) => e.child(actBtn(`fg-web-${it.key}`, "浏览器打开", (cx2) => cx2.open_url(it.url))))
            .child(actBtn(`fg-ag-rev-${it.key}`, "🤖 交 Agent Review", (cx) => this.runAction(ctx, "发送给 Agent", () => forge.sendItemToActiveAgent(it, { intent: "review", repoPath: itemRepo }), cx), { noNotify: true }))
            .when(it.ciState === "fail", (e) => e.child(actBtn(`fg-ag-ci-${it.key}`, "🤖 交 Agent 修 CI", (cx) => this.runAction(ctx, "发送 CI 修复给 Agent", () => forge.sendItemToActiveAgent(it, { intent: "fix-ci", repoPath: itemRepo }), cx), { danger: true, noNotify: true })))))
        // Sub-tabs bar
        .child(h_flex().flex_none().px(10).py(5).gap(4).border_b(1).border_color(t.border)
          .child(pill(`fg-sub-ov`, "概览与讨论", this.subTab === "overview", () => { this.subTab = "overview"; this.detailScroll?.scroll_to_item?.(0); }, it.discussions?.length ?? 0))
          .child(pill(`fg-sub-fl`, "变更文件", this.subTab === "files", () => { this.subTab = "files"; this.detailScroll?.scroll_to_item?.(0); }, it.files?.length || it.changedFiles || 0))
          .child(pill(`fg-sub-ci`, "CI / Pipelines", this.subTab === "ci", () => { this.subTab = "ci"; this.detailScroll?.scroll_to_item?.(0); }, it.checks?.length ?? 0))
          .child(pill(`fg-sub-cm`, "Commits", this.subTab === "commits", () => { this.subTab = "commits"; this.detailScroll?.scroll_to_item?.(0); }, it.commits?.length ?? 0)))
        .child(bodyScroll)
        // Floating merge confirmation card (Zero-CLS + click-through guard)
        .when(this.mergeConfirm, (e) => e.child(div().id(`fg-mg-overlay-${this.provider}`).absolute().inset_0().flex().items_center().justify_center().bg("#00000030")
          .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.mergeConfirm = false; cx.notify(); })
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .child(v_flex().id(`fg-mg-card-${this.provider}`).w(380).p(14).gap(10).rounded(10).bg(t.popover).border_1().border_color(tint(t.accent, "66")).shadow_md()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
            .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(`确认合并 ${it.refLabel}`))
            .child(h_flex().gap(6).items_center().flex_wrap()
              .child(pill(`fg-mm-m`, "Merge", this.mergeMethod === "merge", () => { this.mergeMethod = "merge"; }))
              .child(pill(`fg-mm-s`, "Squash", this.mergeMethod === "squash", () => { this.mergeMethod = "squash"; }))
              .child(pill(`fg-mm-r`, "Rebase", this.mergeMethod === "rebase", () => { this.mergeMethod = "rebase"; }))
              .child(pill(`fg-mm-d`, this.mergeDeleteBranch ? "删源分支: 是" : "删源分支: 否", this.mergeDeleteBranch, () => { this.mergeDeleteBranch = !this.mergeDeleteBranch; })))
            .child(h_flex().gap(8).justify_end()
              .child(actBtn(`fg-mm-no`, "取消", () => { this.mergeConfirm = false; }))
              .child(actBtn(`fg-mm-ok`, "确认合并", (cx) => {
                this.mergeConfirm = false;
                this.runAction(ctx, "合并", async () => {
                  await forge.mergeItem(this.provider, it.number, { method: this.mergeMethod, deleteBranch: this.mergeDeleteBranch }, { cwd: ctx.root, on: ctx.on, repo: itemRepo });
                }, cx, { reloadList: true, refreshGit: true });
              }, { accent: true, noNotify: true }))))));
    }

    return isWide
      ? h_flex().flex_1().w_full().min_w(0).min_h(0).items_stretch().overflow_hidden().child(listPane).child(rightPane)
      : (this.configuring || this.creating || this.selectedKey ? rightPane : listPane);
  }
}
