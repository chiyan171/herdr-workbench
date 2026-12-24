// Reusable Orca-style GitHub PR & GitLab MR management workspace for git-panel.
import { div, image } from "gpui-kit";
import {
  v_flex, h_flex, Input, InputState, Textarea, TextareaState, TextView,
  ScrollHandle, v_virtual_list, VirtualListScrollHandle,
} from "gpui-base";
import { appHome, exec, notify, panes, run, spaces, shared, setShared, window as app } from "herdr";
import {
  deleteForgeProfile, extractForgeAttachments, filterForgeItems, filterForgeRepos,
  formatShortAge, maskForgeToken, normalizeForgeMarkdown, resolveForgeRepoTarget,
  resolveRepoCloneUrl, resolveSelectedItem, resolveVerifiedRemote, resolveVerifiedRemoteEntry, shortRepoName,
  upsertForgeProfile,
} from "./forge-core.js";
import * as forge from "./forge-cli.js";
import { autolinkMarkdown, classifyTarget, openBuiltinWebOrHtml } from "./link-router.js";
import { openExternalTarget, pathBase, pathParent } from "./platform-runtime.js";
import { agentsFor, sendItemToAgent } from "./pr-agent.js";
import { prWatch } from "./pr-watch.js";
import { scrollLane } from "./scroll-lane.js";
import { bindRows } from "./account-bind.js";
import { accountOf } from "./forge-account.js";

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
const DIFF_SHOWN = 16000;
const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };

// Fields whose text belongs to one thing at a time: a pull request, or the branch of a new one.
class TextFor {
  constructor(...fields) { this.fields = fields; this.key = ""; this.kept = new Map(); }
  // Shows what was written for `key`, or `start`. The draw calls it: whatever changed what is
  // shown, a button never finds the text of something else.
  show(key, start = []) {
    if (key === this.key) return;
    this.kept.set(this.key, this.fields.map((f) => f.value()));
    const text = this.kept.get(key) ?? start;
    this.fields.forEach((f, i) => f.set_value(text[i] ?? ""));
    this.key = key;
  }
  // Empties what was sent for `key`, unless something else was written there meanwhile.
  sent(key, text) {
    if (key === this.key) this.fields.forEach((f, i) => { if (f.value() === text[i]) f.set_value(""); });
    else this.kept.set(key, this.kept.get(key).map((was, i) => (was === text[i] ? "" : was)));
  }
}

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
    this.pickingProfile = false;
    this.cfgLoaded = false;
    this.cfg = null;
    this.cfgProfiles = [];
    this.cfgEditingId = "";
    this.cfgTokenVisible = false;
    this.cfgProtocol = "https";
    this.testResult = null;
    this.syncingRepo = null; // repo object currently opened in sync panel
    this.syncMode = "default"; // "default" | "full"
    this.syncProtocol = "https"; // "https" | "ssh"
    this.syncInspect = null;
    this.syncInspectGen = 0;
    this.syncRunning = false;
    this.syncResult = null;
    this.mergeConfirm = false;
    this.agentPick = null; // the agents to choose from: { item, intent, found }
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
    this.cfgName = InputState.new({ placeholder: provider === "gitlab" ? "配置名称（如 公司主账号 / 客户实例）" : "配置名称（如 个人账号 / 企业 GHE）" });
    this.cfgHost = InputState.new({ placeholder: provider === "gitlab" ? "GitLab 域名（如 gitlab.com 或自建域名）" : "github.com（或 GHE 域名）" });
    this.cfgRepo = InputState.new({ placeholder: provider === "gitlab" ? "默认仓库（留空自动取 git remote）" : "默认仓库（留空自动取 git remote）" });
    this.cfgToken = InputState.new({ placeholder: provider === "gitlab" ? "可选：覆盖 GITLAB_TOKEN（留空用 glab 登录态）" : "可选：覆盖 GH_TOKEN（留空用 gh 登录态）" });
    this.cfgToken.set_masked?.(true);
    this.cfgProxy = InputState.new({ placeholder: "可选：代理地址（如 http://127.0.0.1:7897 或 socks5://127.0.0.1:10880）" });
    this.cfgBase = InputState.new({ placeholder: "默认目标分支（如 main / develop）" });
    this.cfgSyncDir = InputState.new({ placeholder: "可选：默认本地同步根目录（如 ~/Workspaces）" });
    this.cfgMerge = "merge";
    this.syncDirInput = InputState.new({ placeholder: "选择或输入本地父目录（如 ~/Workspaces）" });
    this.syncFolderInput = InputState.new({ placeholder: "本地文件夹名（默认仓库名）" });
    this.syncBranchInput = InputState.new({ placeholder: "留空自动使用默认分支（如 master / main）" });
    this.commentInput = TextareaState.new({ placeholder: "输入评论或评审意见…", rows: 3 });
    this.createTitle = InputState.new({ placeholder: provider === "gitlab" ? "MR 标题…" : "PR 标题…" });
    this.createBase = InputState.new({ placeholder: "目标分支（留空使用默认分支）" });
    this.createBody = TextareaState.new({ placeholder: "描述本次改动背景、方案与验证结果…", rows: 5 });
    this.createDraft = false;
    this.comment = new TextFor(this.commentInput);
    this.form = new TextFor(this.createTitle, this.createBody, this.createBase);

    this.searchInput.on("change", (_e, cx) => { this.query = this.searchInput.value(); this.scroll.scroll_to_item(0); cx.notify(); });
    this.repoFilterInput.on("change", (_e, cx) => { this.repoQuery = this.repoFilterInput.value(); this.repoScroll.scroll_to_item(0); cx.notify(); });
    this.repoInput.on("change", (_e, cx) => { cx.notify(); });
    this.repoInput.on("submit", (_e, cx) => {
      const val = this.repoInput.value().trim();
      if (!val) return;
      this.selectRepoScope(this.lastCtx, "repo", val, cx);
    });
    this.syncDirInput.on("change", (_e, cx) => { this.refreshSyncInspect(cx); });
    this.syncFolderInput.on("change", (_e, cx) => { this.refreshSyncInspect(cx); });
  }

  // The form's text belongs to a checkout, a repository and a branch.
  showForm(ctx) {
    this.form.show([ctx.on ?? "", ctx.root, this.effectiveRepo(ctx), ctx.branch ?? ""].join("\0"), [ctx.branch, "", this.account(ctx)?.defaultBase]);
  }

  // Opens the form: a click on the list, or its reload, closes it.
  openCreate(ctx) {
    this.creating = true;
    this.configuring = false;
    this.showForm(ctx);
    const title = this.createTitle.value();
    if (this.createBody.value() || (title && title !== ctx.branch)) return;
    this.createTitle.set_value(ctx.branch || "");
    this.createBase.set_value(this.account(ctx)?.defaultBase || "");
  }

  close() {
    for (const h of [
      this.scroll, this.repoScroll, this.detailScroll,
      this.searchInput, this.repoFilterInput, this.repoInput,
      this.cfgName, this.cfgHost, this.cfgRepo, this.cfgToken, this.cfgProxy, this.cfgBase, this.cfgSyncDir,
      this.syncDirInput, this.syncFolderInput, this.syncBranchInput,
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

  // The account of the shown repository, once the config is there.
  account(ctx) {
    return this.cfg && accountOf(this.cfg, this.provider, this.effectiveRepo(ctx));
  }

  // What belongs to an account changes with it.
  useAccount(ctx) {
    const account = this.account(ctx);
    if (!account || account.id === this.accountId) return;
    if (this.accountId) this.me = "";
    this.mergeMethod = account.defaultMergeMethod;
    this.accountId = account.id;
  }

  // After the accounts changed: what the one of this repository sees, from its cache first.
  showAs(ctx, cx, saved) {
    this.cfg = saved[this.provider];
    this.loadedKey = "";
    this.selectedKey = null;
    this.detail = null;
    this.error = null;
    this.useAccount(ctx);
    this.me = this.account(ctx).username;
    const cachedItems = forge.peekCached(forge.listCacheKey(this.provider, { on: ctx?.on, repo: this.effectiveRepo(ctx), state: this.state }));
    const cachedRepos = forge.peekCached(forge.reposCacheKey(this.provider, { on: ctx?.on }));
    this.items = Array.isArray(cachedItems) ? cachedItems : [];
    this.repos = Array.isArray(cachedRepos) ? cachedRepos : [];
    cx.notify();
    this.load(ctx, cx, { force: false });
    if (this.pickingRepo) this.loadRepos(ctx, cx, { force: false });
  }

  selectRepoScope(ctx, mode, repoSpec, cx, { explicit = false } = {}) {
    this.repoMode = mode;
    this.explicitCurrent = mode === "current" && explicit;
    this.selectedRepo = mode === "repo" ? String(repoSpec ?? "").trim() : "";
    this.pickingRepo = false;
    this.pickingProfile = false;
    this.creating = false;
    this.configuring = false;
    this.syncingRepo = null;
    this.mergeConfirm = false;
    this.agentPick = null;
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

  applyProfileToForm(profile) {
    const p = profile || {};
    this.cfgEditingId = p.id || "";
    this.cfgName.set_value(p.name || "");
    this.cfgHost.set_value(p.host || "");
    this.cfgRepo.set_value(p.repo || "");
    this.cfgToken.set_value(p.token || "");
    this.cfgTokenVisible = false;
    this.cfgToken.set_masked?.(true);
    this.cfgProxy.set_value(p.proxy || "");
    this.cfgBase.set_value(p.defaultBase || "");
    this.cfgMerge = p.defaultMergeMethod || "merge";
    this.cfgProtocol = p.preferredProtocol === "ssh" ? "ssh" : "https";
  }

  commitFormToLocalProfiles() {
    if (!this.cfgEditingId) return;
    const draft = this.draftConfigObj();
    const idx = this.cfgProfiles.findIndex((p) => p.id === this.cfgEditingId);
    if (idx >= 0) {
      this.cfgProfiles[idx] = { ...this.cfgProfiles[idx], ...draft, id: this.cfgEditingId };
    } else {
      this.cfgProfiles.push({ ...draft, id: this.cfgEditingId });
    }
  }

  openConfig(ctx, cx, { addNew = false } = {}) {
    this.configuring = true;
    this.creating = false;
    this.syncingRepo = null;
    this.pickingProfile = false;
    this.testResult = null;
    this.importSources = null;
    cx.spawn(async (cx) => {
      const full = await forge.loadForgeConfig(true);
      const c = full[this.provider];
      this.cfg = c;
      this.cfgLoaded = true;
      this.cfgProfiles = (Array.isArray(c.profiles) ? c.profiles : []).map((p) => ({ ...p }));
      this.cfgSyncDir.set_value(c.defaultSyncDir || "");
      if (addNew) {
        this.addNewProfileDraft(cx);
      } else {
        const active = this.cfgProfiles.find((p) => p.id === c.activeProfileId) || this.cfgProfiles[0] || c;
        this.applyProfileToForm(active);
      }
      cx.notify();
      const sources = await forge.detectForgeImportSources(this.provider).catch(() => null);
      this.importSources = sources;
      cx.notify();
    });
    cx.notify();
  }

  selectEditingProfile(profileId, cx) {
    this.commitFormToLocalProfiles();
    const found = this.cfgProfiles.find((p) => p.id === profileId);
    if (!found) return;
    this.testResult = null;
    this.applyProfileToForm(found);
    cx.notify();
  }

  addNewProfileDraft(cx) {
    this.commitFormToLocalProfiles();
    const id = `p-${Date.now().toString(36)}-${this.cfgProfiles.length + 1}`;
    const defHost = this.provider === "github" ? "github.com" : "";
    const fresh = {
      id,
      name: `${this.provider === "gitlab" ? "GitLab" : "GitHub"} 账号 ${this.cfgProfiles.length + 1}`,
      host: defHost,
      repo: "",
      token: "",
      proxy: "",
      defaultBase: "",
      defaultMergeMethod: "merge",
      username: "",
      preferredProtocol: "https",
    };
    this.cfgProfiles.push(fresh);
    this.testResult = null;
    this.applyProfileToForm(fresh);
    cx?.notify?.();
  }

  deleteEditingProfile(ctx, cx) {
    if (this.busy || !this.cfgEditingId) return;
    const delId = this.cfgEditingId;
    const defHost = this.provider === "github" ? "github.com" : "";
    const base = { ...(this.cfg || {}), profiles: this.cfgProfiles, activeProfileId: this.cfg?.activeProfileId || delId };
    const nextProv = deleteForgeProfile(base, delId, { defHost });
    this.cfgProfiles = nextProv.profiles.map((p) => ({ ...p }));
    const nextEdit = this.cfgProfiles.find((p) => p.id === nextProv.activeProfileId) || this.cfgProfiles[0];
    this.applyProfileToForm(nextEdit);
    this.testResult = { ok: true, detail: "已移除该配置（点击「保存配置」生效）" };
    cx.notify();
  }

  switchProfile(ctx, profileId, cx) {
    if (this.busy || !profileId) return;
    this.pickingProfile = false;
    if (this.cfg?.activeProfileId === profileId) { cx.notify(); return; }
    cx.spawn(async (cx) => {
      try {
        this.showAs(ctx, cx, await forge.switchForgeProfile(this.provider, profileId));
        const fixed = this.account(ctx);
        notify({ title: `已切换至 ${this.cfg.profiles?.find((p) => p.id === profileId)?.name || this.cfg.host || "账号"}`, body: fixed.boundBy ? `${fixed.boundBy} 固定用「${fixed.name}」，没有变` : "", level: "info", timeout: fixed.boundBy ? 4000 : 1800 });
      } catch (e) {
        notify({ title: "切换账号失败", body: String(e?.message ?? e), level: "error" });
      }
    });
    cx.notify();
  }

  draftConfigObj() {
    const existing = this.cfgProfiles.find((p) => p.id === this.cfgEditingId) || {};
    return {
      id: this.cfgEditingId || existing.id || "default",
      name: this.cfgName.value().trim(),
      host: this.cfgHost.value().trim(),
      repo: this.cfgRepo.value().trim(),
      token: this.cfgToken.value().trim(),
      proxy: this.cfgProxy.value().trim(),
      defaultBase: this.cfgBase.value().trim(),
      defaultMergeMethod: this.cfgMerge,
      username: existing.username || "",
      preferredProtocol: this.cfgProtocol === "ssh" ? "ssh" : "https",
    };
  }

  saveConfig(ctx, cx) {
    if (this.busy) return;
    this.commitFormToLocalProfiles();
    const defHost = this.provider === "github" ? "github.com" : "";
    const activeId = this.cfgEditingId || this.cfgProfiles[0]?.id || "default";
    const defaultSyncDir = this.cfgSyncDir.value().trim();
    this.busy = "保存配置";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const full = await forge.loadForgeConfig(false);
        const prevProv = full[this.provider] || {};
        const nextProv = {
          ...prevProv,
          activeProfileId: activeId,
          defaultSyncDir,
          syncHistory: defaultSyncDir ? [defaultSyncDir, ...(prevProv.syncHistory || [])] : (prevProv.syncHistory || []),
          profiles: this.cfgProfiles.length > 0 ? this.cfgProfiles : [this.draftConfigObj()],
        };
        const saved = await forge.saveForgeConfig({ ...full, [this.provider]: nextProv }, { preserveCache: true });
        this.cfg = saved[this.provider];
        this.accountId = "";
        this.useAccount(ctx);
        this.configuring = false;
        this.loadedKey = "";
        notify({ title: `已保存 ${this.provider === "gitlab" ? "GitLab" : "GitHub"} 配置`, level: "info", timeout: 2200 });
        this.load(ctx, cx, { force: true });
        this.loadRepos(ctx, cx, { force: true });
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
      const res = await forge.testForgeConnection(this.provider, entry, { cwd: ctx?.root, on: ctx?.on });
      this.testResult = res;
      if (res?.ok) {
        const m = /@([a-zA-Z0-9._-]+)/.exec(String(res.detail || ""));
        if (m?.[1]) {
          const idx = this.cfgProfiles.findIndex((p) => p.id === this.cfgEditingId);
          if (idx >= 0) this.cfgProfiles[idx] = { ...this.cfgProfiles[idx], username: m[1] };
        }
      }
      cx.notify();
    });
  }

  pickConfigSyncDir(cx) {
    cx.spawn(async (cx) => {
      const picked = await forge.pickLocalDirectory({ title: "选择默认本地同步根目录", initialDir: this.cfgSyncDir.value().trim() });
      if (picked) {
        this.cfgSyncDir.set_value(picked);
        cx.notify();
      }
    });
  }

  openRepoSync(ctx, repoObj, cx) {
    if (!repoObj) return;
    this.syncingRepo = repoObj;
    this.configuring = false;
    this.creating = false;
    this.pickingProfile = false;
    this.syncResult = null;
    this.syncInspect = null;
    const defDir = this.cfg?.defaultSyncDir || (ctx?.root ? pathParent(ctx.root) : "");
    this.syncDirInput.set_value(defDir || "");
    const folderName = repoObj.name || shortRepoName(repoObj.spec || repoObj.fullName).split("/").pop() || "repo";
    this.syncFolderInput.set_value(folderName);
    const preferredBranch = repoObj.defaultBranch || this.cfg?.defaultBase || "main";
    this.syncBranchInput.set_value(preferredBranch);
    this.syncProtocol = this.cfg?.preferredProtocol === "ssh" ? "ssh" : "https";
    this.refreshSyncInspect(cx);
    cx.notify();
  }

  pickSyncParentDir(cx) {
    cx.spawn(async (cx) => {
      const picked = await forge.pickLocalDirectory({ title: "选择仓库同步目标目录", initialDir: this.syncDirInput.value().trim() });
      if (picked) {
        this.syncDirInput.set_value(picked);
        this.refreshSyncInspect(cx);
        cx.notify();
      }
    });
  }

  refreshSyncInspect(cx) {
    const gen = ++this.syncInspectGen;
    const parent = this.syncDirInput.value().trim();
    const folder = this.syncFolderInput.value().trim();
    if (!parent || !folder) {
      this.syncInspect = { status: "invalid", targetDir: "", message: "请填写本地父目录与文件夹名" };
      cx?.notify?.();
      return;
    }
    cx.spawn(async (cx) => {
      const info = await forge.inspectSyncTarget(parent, folder);
      if (gen !== this.syncInspectGen) return;
      this.syncInspect = info;
      cx.notify();
    });
  }

  runRepoSync(ctx, cx) {
    if (this.syncRunning || !this.syncingRepo) return;
    const parentDir = this.syncDirInput.value().trim();
    const folderName = this.syncFolderInput.value().trim();
    const branch = this.syncBranchInput.value().trim();
    const repoObj = this.syncingRepo;
    if (!parentDir || !folderName) {
      notify({ title: "请选择本地同步目录", level: "warning", timeout: 2200 });
      return;
    }
    this.syncRunning = true;
    this.syncResult = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await forge.syncRepoToLocal({
          provider: this.provider,
          repo: repoObj,
          parentDir,
          folderName,
          mode: this.syncMode,
          branch: this.syncMode === "default" ? branch : "",
          protocol: this.syncProtocol,
          profile: this.cfg,
        });
        this.syncResult = res;
        if (res?.ok) {
          const latest = await forge.loadForgeConfig(false).catch(() => null);
          if (latest?.[this.provider]) this.cfg = latest[this.provider];
          const brMsg = this.syncMode === "full"
            ? `共 ${res.localBranchCount} 个本地分支（新建 ${res.createdBranches?.length || 0} / 更新 ${res.updatedBranches?.length || 0}）`
            : `分支 ${res.currentBranch || branch || "default"}`;
          notify({
            title: `${res.action === "clone" ? "克隆完成" : "增量同步完成"} · ${folderName}`,
            body: brMsg,
            level: "info",
            timeout: 3200,
          });
          this.refreshSyncInspect(cx);
        } else {
          notify({ title: "仓库同步失败", body: String(res?.error || "未知错误"), level: "error", timeout: 4500 });
        }
      } catch (e) {
        this.syncResult = { ok: false, error: String(e?.message ?? e) };
        notify({ title: "仓库同步异常", body: String(e?.message ?? e), level: "error", timeout: 4500 });
      } finally {
        this.syncRunning = false;
        cx.notify();
      }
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

  ctxToken(ctx, repo = "") {
    const cfgEp = forge.getConfigEpoch();
    return `${this.workspaceGen ?? 0}\0${ctx?.root ?? ""}\0${ctx?.on ?? ""}\0${repo || ""}\0${this.state}\0${cfgEp}`;
  }

  ensureLoaded(ctx, cx) {
    this.lastCtx = ctx;
    const rootNow = ctx?.root || "";
    const onNow = ctx?.on ?? null;
    if (rootNow !== (this.lastWorkspaceRoot || "") || onNow !== (this.lastWorkspaceOn ?? null)) {
      this.workspaceGen = (this.workspaceGen ?? 0) + 1;
      this.loadGen++;
      this.detailGen++;
      this.meGen = (this.meGen ?? 0) + 1;
      this.lastWorkspaceRoot = rootNow;
      this.lastWorkspaceOn = onNow;
      this.repoMode = "current";
      this.explicitCurrent = false;
      this.selectedRepo = "";
      this.pickingRepo = false;
      this.creating = false;
      this.configuring = false;
      this.mergeConfirm = false;
      this.agentPick = null;
      this.items = [];
      this.error = null;
      this.selectedKey = null;
      this.detail = null;
      this.diffPreview = "";
      this.loadedKey = "";
      this.me = "";
    }
    if (!this.cfgLoaded || this.cfgEpoch !== forge.getConfigEpoch()) {
      this.cfgLoaded = true;
      this.cfgEpoch = forge.getConfigEpoch();
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        const full = await forge.loadForgeConfig(false);
        this.cfg = full[this.provider];
        this.useAccount(this.lastCtx ?? ctx);
        cx.notify();
      });
    }
    const target = this.repoTarget(ctx);
    const repo = target.repo;
    const key = `${ctx?.root ?? ""}\0${ctx?.on ?? ""}\0${this.repoMode}\0${this.explicitCurrent ? 1 : 0}\0${repo}\0${this.state}\0${forge.getConfigEpoch()}`;
    if (this.loadedKey === key) return;
    this.loadedKey = key;
    if (!ctx?.root || target.missingCurrent) {
      this.loadGen++;
      this.detailGen++;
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
    if (!ctx?.root) {
      this.loadGen++;
      this.detailGen++;
      this.items = [];
      this.selectedKey = null;
      this.detail = null;
      this.loading = false;
      return;
    }
    this.lastCtx = ctx;
    const target = this.repoTarget(ctx);
    if (target.missingCurrent) {
      this.loadGen++;
      this.detailGen++;
      this.items = [];
      this.selectedKey = null;
      this.detail = null;
      this.loading = false;
      this.error = null;
      if (!fromRender) cx.notify();
      return;
    }
    const repo = target.repo;
    this.useAccount(ctx);
    const label = this.provider === "gitlab" ? "GitLab MR" : "GitHub PR";
    const startToken = this.ctxToken(ctx, repo);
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
    const cachedMe = forge.peekCached(forge.meCacheKey(this.provider, { on: ctx.on, repo }));
    if (cachedMe) this.me = cachedMe;
    const cachedRepos = forge.peekCached(forge.reposCacheKey(this.provider, { on: ctx.on }));
    if (Array.isArray(cachedRepos) && !this.repos.length) this.repos = cachedRepos;
    const prevFp = this.items.length ? this.items.map((x) => `${x.key}:${x.updatedAt}:${x.state}:${x.commentsCount || 0}`).join("|") : "";
    const hadItems = this.items.length > 0;
    this.loading = !hadItems || force;
    this.error = null;
    const gen = ++this.loadGen;
    if (!fromRender) cx.notify();
    // Non-blocking readMe bound to meGen + configEpoch (never lets stale Account A overwrite Account B!)
    if (!this.me || force) {
      const mGen = ++this.meGen;
      const startCfgEp = forge.getConfigEpoch();
      cx.spawn(async (cx) => {
        if (fromRender) await cx.sleep(0);
        const me = await forge.readMe(this.provider, { cwd: ctx.root, on: ctx.on, repo, force }).catch(() => "");
        if (this.meGen === mGen && forge.getConfigEpoch() === startCfgEp && me && me !== this.me) {
          this.me = me;
          cx.notify();
        }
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
        if (this.loadGen !== gen || this.ctxToken(this.lastCtx, this.repoTarget(this.lastCtx).repo) !== startToken) return;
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
        if (this.loadGen !== gen || this.ctxToken(this.lastCtx, this.repoTarget(this.lastCtx).repo) !== startToken) return;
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
    this.agentPick = null;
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
        cx.spawn(async (cx) => {
          const res = await openBuiltinWebOrHtml({
            kind: "web", target: target.url, name: webTabName(target.url), space: sp,
            key: `${sp?.id ?? ""}\nweb-browser\n${target.url}`,
            exec, run, setShared, shared, appHome: appHome(), platform: app()?.platform ?? "macos",
          });
          if (res === "failed") { try { cx.open_url(target.url); } catch {} }
        });
        return;
      }
      try { cx.open_url(target.url); } catch {}
      return;
    }
    if (target.kind === "external-url") { try { cx.open_url(target.url); } catch {} return; }
    if (target.kind === "external-file") {
      if (!on) openExternalTarget(target.path, { exec, platform: app()?.platform ?? "macos" });
      return;
    }
    this.openInFilesWorkspace({ path: target.path, on, sp });
  }

  openInFilesWorkspace({ path, on = null, sp = null }) {
    const space = sp || (spaces() ?? []).find((s) => s.active);
    if (/\.html?$/i.test(path) && !on && !space?.machine && (shared("web.openPolicy") === "external" || shared("web.engine") === "external")) {
      openExternalTarget(path, { exec, platform: app()?.platform ?? "macos", browserCfg: shared("web.externalBrowser") });
      return;
    }
    const now = Date.now();
    const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
    const tracked = space?.id ? shared("herdr.toolTabs")?.[`${space.id}\neditor`] : null;
    const existing = (tracked && tabIds.has(tracked) ? tracked : null)
      ?? panes().find((p) => p.mod === "file-editor" && tabIds.has(p.tab))?.tab
      ?? (space?.tabs ?? []).find((t) => t.name === "Files" && !(Array.isArray(t.terminals) && t.terminals.length > 0))?.id
      ?? null;
    if (existing) {
      setShared("file-editor.open", { space: space?.id ?? null, tab: existing, path, on, select: null, forceEditor: false, at: now });
      run("tab.select", { id: existing });
      return;
    }
    const curQ = Array.isArray(shared("herdr.fileOpenQueue")) ? shared("herdr.fileOpenQueue") : [];
    setShared("herdr.fileOpenQueue", [...curQ, { space: space?.id ?? null, path, on, select: null, forceEditor: false, at: now }]);
    const pend = shared("herdr.pendingFilesWorkspace");
    if (space?.id && pend && pend.space === space.id && now - (pend.at || 0) < 1500) return;
    if (space?.id) setShared("herdr.pendingFilesWorkspace", { space: space.id, at: now });
    run("tab.new", { name: "Files", space: space?.id, mod: "file-editor", props: { workspace: space?.id ?? null } });
  }

  openLocalAttachment(att, localPath, cx) {
    const sp = (spaces() ?? []).find((s) => s.active);
    const name = att.name || pathBase(localPath) || "attachment";
    if (att.kind === "html" || att.kind === "doc" || att.kind === "image" || att.kind === "text") {
      this.openInFilesWorkspace({ path: localPath, on: null, sp });
      return;
    }
    if (localPath) {
      cx.spawn(async (cx) => {
        try {
          const r = await openExternalTarget(localPath, { exec, platform: app()?.platform ?? "macos" });
          if (!r || r.code !== 0) cx.open_url(att.url);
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
        const res = await forge.downloadForgeAttachment(this.provider, att, { repo: this.detail?.repo || this.effectiveRepo(ctx) });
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

  // `fn` may return { notice }: what is said when it worked, or null to say nothing.
  runAction(ctx, label, fn, cx, { reloadList = false, reloadDetail = false, refreshGit = false } = {}) {
    if (this.busy) return;
    const startToken = this.ctxToken(ctx, this.repoTarget(ctx).repo);
    const startSel = this.selectedKey;
    this.busy = label;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const { notice = { title: `${label} 成功`, level: "info", timeout: 2200 } } = (await fn()) ?? {};
        if (notice) notify(notice);
        const sameCtx = this.ctxToken(this.lastCtx, this.repoTarget(this.lastCtx).repo) === startToken;
        if (sameCtx) {
          if (reloadList) this.load(ctx, cx, { force: true });
          else if (reloadDetail && this.selectedKey && this.selectedKey === startSel) this.loadDetail(ctx, this.selectedKey, cx, { force: true });
          if (refreshGit) ctx.onGitChanged?.(cx);
        }
      } catch (e) {
        notify({ title: `${label} 失败`, body: String(e?.message ?? e), level: "error" });
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  // Gives a pull request to an agent in its own repository. With several, the person picks one first (`target`).
  sendToAgent(ctx, item, repo, intent, cx, target = null) {
    this.runAction(ctx, intent === "fix-ci" ? "发送 CI 修复给 Agent" : "发送给 Agent", async () => {
      if (!target) {
        const found = await agentsFor(this.provider, repo, { cwd: ctx.root, on: ctx.on });
        // The toast has room for one line of about 20 characters.
        if (!found.length) throw new Error("没有发送。请先在此仓库里打开一个 Agent");
        if (found.length > 1) {
          if (this.selectedKey !== item.key) throw new Error(`没有发送。请回到 ${item.refLabel} 再点一次`);
          this.agentPick = { item, intent, found };
          return { notice: null };
        }
        target = found[0];
      }
      const { hasLog } = await sendItemToAgent(item, target, { intent, repoPath: repo });
      const place = [target.title, target.spaceName].filter(Boolean).join(" · ");
      return { notice: intent === "fix-ci" && !hasLog
        ? { title: "发送成功，但没有读到 CI 日志", body: `只发了检查名和链接 · ${place}`, level: "warning" }
        : { title: "发送给 Agent 成功", body: place, level: "info", timeout: 3000 } };
    }, cx);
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
        .child(actBtn(`fg-${this.provider}-new`, `+ ${kindName}`, () => this.openCreate(ctx), { accent: true }))
        .child(actBtn(`fg-${this.provider}-cfg`, "⚙ 配置", (cx) => this.openConfig(ctx, cx)))
        .child(actBtn(`fg-${this.provider}-ref`, this.loading ? "…" : "↻", (cx) => this.load(ctx, cx, { force: true }))))
      // Repo scope & picker bar (always visible: default = current repo, 1-click switch to All Repos or pick from my repos)
      .when(isGl || (Array.isArray(this.cfg?.profiles) && this.cfg.profiles.length > 1), (e) => {
        const profiles = Array.isArray(this.cfg?.profiles) ? this.cfg.profiles : [];
        const activeProf = this.account(ctx) ?? {};
        const profLabel = `${activeProf.name || activeProf.host || (isGl ? "未配置 GitLab" : "默认账号")}${activeProf.boundBy ? "（固定）" : ""}`;
        const profMeta = activeProf.username ? `@${activeProf.username}` : (activeProf.host || "");
        return e.child(h_flex().flex_none().h(26).px(8).gap(4).items_center().border_b(1).border_color(t.border).bg(tint(t.raised, "38"))
          .child(h_flex().id(`fg-${this.provider}-prof-pick`).flex_1().min_w(0).h(20).px(6).gap(4).items_center().rounded(5)
            .bg(this.pickingProfile ? t.selected : t.background).border_1().border_color(this.pickingProfile ? t.accent : t.border).cursor_pointer().text_size(10.5)
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              this.pickingProfile = !this.pickingProfile;
              if (this.pickingProfile) this.pickingRepo = false;
              cx.notify();
            })
            .child(div().flex_none().w(6).h(6).rounded(3).bg(activeProf.token ? t.ansi2 : t.dim))
            .child(div().flex_none().max_w(130).truncate().font_medium().text_color(t.foreground).child(profLabel))
            .when(Boolean(profMeta && profMeta !== profLabel), (c) => c.child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(profMeta)))
            .when(!profMeta || profMeta === profLabel, (c) => c.child(div().flex_1()))
            .when(profiles.length > 1, (c) => c.child(div().flex_none().px(4).rounded(3).bg(t.raised).text_size(9).text_color(t.muted).child(`${profiles.length}`)))
            .child(div().flex_none().text_size(9).text_color(t.dim).child(this.pickingProfile ? "▴" : "▾")))
          .child(div().id(`fg-${this.provider}-prof-add`).flex_none().h(20).px(6).flex().items_center().rounded(5).bg(t.raised).text_size(10).text_color(t.muted).cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("新增 Token 配置")
            .on_click((_e, cx) => { cx.stop_propagation(); this.openConfig(ctx, cx, { addNew: true }); }).child("+ Token")));
      })
      .when(this.pickingProfile, (e) => {
        const profiles = Array.isArray(this.cfg?.profiles) ? this.cfg.profiles : [];
        return e.child(v_flex().flex_none().px(6).py(4).gap(2).border_b(1).border_color(t.border).bg(t.popover)
          .children(profiles.map((p) => {
            const isAct = p.id === this.cfg?.activeProfileId;
            return h_flex().id(`fg-${this.provider}-pf-${p.id}`).h(28).px(8).gap(6).items_center().rounded(5).cursor_pointer()
              .when(isAct, (s) => s.bg(t.selected))
              .when(!isAct, (s) => s.hover((h) => h.bg(t.hover)))
              .on_click((_e, cx) => this.switchProfile(ctx, p.id, cx))
              .child(div().flex_none().w(12).text_size(10.5).text_color(t.accent).child(isAct ? "✓" : ""))
              .child(v_flex().flex_1().min_w(0).gap(0)
                .child(div().truncate().text_size(11).font_medium().text_color(t.foreground).child(p.name || p.host || "默认账号"))
                .child(div().truncate().text_size(9.5).text_color(t.dim).child(`${p.host || "(未设域名)"}${p.username ? ` · @${p.username}` : ""}${p.token ? ` · ${maskForgeToken(p.token)}` : " · CLI登录态"}`)));
          }))
          .children([bindRows(this, ctx, t)].filter(Boolean))
          .child(h_flex().id(`fg-${this.provider}-pf-mgr`).h(24).px(8).mt(2).gap(6).items_center().rounded(5).border_t(1).border_color(t.border).cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.openConfig(ctx, cx, { addNew: true }))
            .child(div().text_size(10.5).text_color(t.accent).child("+ 新增 / 管理多账号 Token…"))));
      })
      .child(h_flex().flex_none().h(28).px(8).gap(4).items_center().border_b(1).border_color(t.border).bg(tint(t.raised, "55"))
        .child(h_flex().id(`fg-${this.provider}-repo-pick`).flex_1().min_w(0).h(21).px(6).gap(4).items_center().rounded(5).bg(this.pickingRepo ? t.selected : t.background).border_1().border_color(this.pickingRepo ? t.accent : t.border).cursor_pointer().text_size(11).text_color(t.foreground)
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            this.pickingRepo = !this.pickingRepo;
            if (this.pickingRepo) { this.pickingProfile = false; this.loadRepos(ctx, cx, { force: false }); }
            cx.notify();
          })
          .child(div().flex_none().text_size(10.5).text_color(t.accent).child(target.mode === "all" ? "🌐" : "📁"))
          .child(div().flex_1().min_w(0).truncate().child(target.mode === "current" ? (target.missingCurrent ? "当前: 未绑定远端" : `当前: ${target.label}`) : target.label))
          .child(div().flex_none().text_size(9.5).text_color(t.dim).child(this.pickingRepo ? "▴" : "▾")))
        .child(pill(`fg-${this.provider}-rp-cur`, "当前", target.mode === "current", (cx) => this.selectRepoScope(ctx, "current", "", cx, { explicit: true })))
        .child(pill(`fg-${this.provider}-rp-all`, "全部", target.mode === "all", (cx) => this.selectRepoScope(ctx, "all", "", cx)))
        .child(div().id(`fg-${this.provider}-rp-sync`).flex_none().h(21).px(6).flex().items_center().rounded(5).bg(t.raised).text_size(10.5).text_color(t.accent).cursor_pointer()
          .hover((s) => s.bg(t.hover)).tooltip(repo ? "一键同步当前仓库到本地" : "选择仓库一键同步到本地")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            if (repo) {
              const found = this.repos.find((x) => x.spec === repo) || {
                provider: this.provider,
                spec: repo,
                fullName: shortRepoName(repo),
                name: shortRepoName(repo).split("/").pop() || "repo",
                defaultBranch: this.cfg?.defaultBase || ctx?.branch || "main",
              };
              this.openRepoSync(ctx, found, cx);
            } else {
              this.pickingRepo = true;
              this.pickingProfile = false;
              this.repoPickForSync = true;
              this.loadRepos(ctx, cx, { force: false });
              cx.notify();
            }
          }).child("⬇ 同步")))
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
              .child(pill(`fg-${this.provider}-rp-syncmode`, "⬇ 点击同步", Boolean(this.repoPickForSync), () => { this.repoPickForSync = !this.repoPickForSync; }))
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
                          .when(r.archived, (e) => e.child(div().flex_none().text_size(9.5).text_color(t.blocked).child("已归档")))
                          .when(Boolean(this.repoPickForSync), (e) => e.child(div().flex_none().px(5).rounded(4).bg(t.selected).text_size(9.5).text_color(t.accent).child("⬇ 同步")))));
                    }
                    return out;
                  }).track_scroll(this.repoScroll).size_full().on_item_click((key, cx) => {
                    const r = filteredRepos.find((x) => x.key === key);
                    if (!r) return;
                    if (this.repoPickForSync) {
                      this.pickingRepo = false;
                      this.repoPickForSync = false;
                      this.openRepoSync(ctx, r, cx);
                    } else {
                      this.selectRepoScope(ctx, "repo", r.spec, cx);
                    }
                  })))
                .child(scrollLane(`fg-rlist-${this.provider}`)))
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
            .child(scrollLane(`fg-vlist-${this.provider}`)));

    // Right pane: Config form OR Sync panel OR Create form OR Selected PR/MR detail
    let rightPane;
    if (this.configuring) {
      const cfgField = (lbl, st, trailing = null) => v_flex().flex_none().gap(4)
        .child(div().text_size(11).text_color(t.muted).child(lbl))
        .child(h_flex().h(28).px(8).gap(6).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
          .child(Input.new(st).flex_1().min_w(0).text_size(12).text_color(t.foreground))
          .when(Boolean(trailing), (e) => e.child(trailing)));
      const profiles = Array.isArray(this.cfgProfiles) ? this.cfgProfiles : [];
      rightPane = div().flex_1().h_full().min_w(0).min_h(0).relative().overflow_hidden()
        .child(v_flex().id(`fg-cfg-${this.provider}`).absolute().inset_0().overflow_y_scroll().p(14).gap(10)
          .child(h_flex().flex_none().gap(8).items_center().flex_wrap()
            .child(div().font_semibold().text_size(13.5).child(`${isGl ? "GitLab" : "GitHub"} 多账号 Token 与偏好配置`))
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
            .child(actBtn(`fg-cfg-save-${this.provider}`, "保存并激活", (cx) => this.saveConfig(ctx, cx), { accent: true, noNotify: true })))
          // Multi-profile strip
          .child(v_flex().flex_none().gap(5).p(8).rounded(8).bg(tint(t.raised, "66")).border_1().border_color(t.border)
            .child(h_flex().gap(6).items_center()
              .child(div().text_size(11).font_medium().text_color(t.foreground).child(`账号配置列表 (${profiles.length})`))
              .child(div().flex_1())
              .child(actBtn(`fg-cfg-add-prof-${this.provider}`, "+ 新增账号/Token", (cx) => this.addNewProfileDraft(cx)))
              .when(profiles.length > 1, (e) => e.child(actBtn(`fg-cfg-del-prof-${this.provider}`, "删除当前", (cx) => this.deleteEditingProfile(ctx, cx), { danger: true }))))
            .child(h_flex().gap(5).flex_wrap()
              .children(profiles.map((p) => {
                const editing = p.id === this.cfgEditingId;
                const active = p.id === this.cfg?.activeProfileId;
                return h_flex().id(`fg-cfg-tab-${p.id}`).h(24).px(8).gap(5).items_center().rounded(6).cursor_pointer().text_size(11)
                  .border_1().border_color(editing ? t.accent : t.border)
                  .bg(editing ? t.selected : t.background)
                  .hover((s) => s.bg(editing ? t.selected : t.hover))
                  .on_click((_e, cx) => this.selectEditingProfile(p.id, cx))
                  .when(active, (c) => c.child(div().w(6).h(6).rounded(3).bg(t.ansi2)))
                  .child(div().font_medium().text_color(t.foreground).child(p.name || p.host || "默认账号"))
                  .when(Boolean(p.host && p.host !== p.name), (c) => c.child(div().text_size(10).text_color(t.dim).child(p.host)));
              }))))
          .child(cfgField("配置名称（便于多 Token 快速区分，如 公司主账号 / 客户实例）", this.cfgName))
          .child(cfgField(isGl ? "GitLab 实例域名 (GITLAB_HOST)" : "GitHub 域名 (GH_HOST)", this.cfgHost))
          .child(cfgField(
            isGl ? "个人访问令牌 GITLAB_TOKEN（默认脱敏掩码，仅保存在本机 0600 配置文件）" : "个人访问令牌 GH_TOKEN（默认脱敏掩码，仅保存在本机 0600 配置文件）",
            this.cfgToken,
            div().id(`fg-cfg-tok-vis-${this.provider}`).flex_none().px(5).py(2).rounded(4).text_size(10.5).text_color(t.muted).cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.cfgTokenVisible = !this.cfgTokenVisible;
                this.cfgToken.set_masked?.(!this.cfgTokenVisible);
                cx.notify();
              }).child(this.cfgTokenVisible ? "🙈 隐藏" : "👁 显示")
          ))
          .child(cfgField("默认仓库路径（留空自动识别 git remote）", this.cfgRepo))
          .child(cfgField("HTTP / SOCKS 代理（可选，同时作用于 MR 查询与本地仓库同步）", this.cfgProxy))
          .child(cfgField(
            "默认本地同步根目录（一键同步仓库时的默认父文件夹）",
            this.cfgSyncDir,
            div().id(`fg-cfg-syncdir-pick-${this.provider}`).flex_none().px(6).py(2).rounded(4).bg(t.background).border_1().border_color(t.border).text_size(10.5).text_color(t.foreground).cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => { cx.stop_propagation(); this.pickConfigSyncDir(cx); }).child("📁 浏览…")
          ))
          .child(cfgField("默认目标分支（新建 PR/MR 时预填）", this.cfgBase))
          .child(h_flex().flex_none().gap(16).flex_wrap()
            .child(v_flex().flex_none().gap(4)
              .child(div().text_size(11).text_color(t.muted).child("默认同步协议"))
              .child(h_flex().gap(4)
                .child(pill(`fg-cfg-pr-https`, "HTTPS (Token)", this.cfgProtocol === "https", () => { this.cfgProtocol = "https"; }))
                .child(pill(`fg-cfg-pr-ssh`, "SSH", this.cfgProtocol === "ssh", () => { this.cfgProtocol = "ssh"; }))))
            .child(v_flex().flex_none().gap(4)
              .child(div().text_size(11).text_color(t.muted).child("默认合并策略"))
              .child(h_flex().gap(4)
                .child(pill(`fg-cfg-mm-m`, "Merge", this.cfgMerge === "merge", () => { this.cfgMerge = "merge"; }))
                .child(pill(`fg-cfg-mm-s`, "Squash", this.cfgMerge === "squash", () => { this.cfgMerge = "squash"; }))
                .child(pill(`fg-cfg-mm-r`, "Rebase", this.cfgMerge === "rebase", () => { this.cfgMerge = "rebase"; }))))))
        .child(scrollLane(`fg-cfg-${this.provider}`))
        .when(Boolean(this.testResult), (e) => e.child(h_flex().id(`fg-cfg-tr-${this.provider}`).absolute().bottom(12).left(14).right(14).px(10).py(7).gap(8).items_center().rounded(8).bg(t.popover).border_1()
          .border_color(this.testResult.ok === true ? tint(t.ansi2, "66") : this.testResult.ok === false ? tint(t.ansi1, "66") : t.border).shadow_md()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .child(div().flex_1().min_w(0).text_size(11.5)
            .text_color(this.testResult.ok === true ? t.ansi2 : this.testResult.ok === false ? t.ansi1 : t.muted)
            .child(this.testResult.detail))
          .child(div().id(`fg-cfg-tr-x-${this.provider}`).px(4).cursor_pointer().text_size(11).text_color(t.dim)
            .on_click((_e, cx) => { cx.stop_propagation(); this.testResult = null; cx.notify(); }).child("✕"))));
    } else if (this.syncingRepo) {
      const sr = this.syncingRepo;
      const insp = this.syncInspect;
      const isExistingGit = insp?.status === "existing-git";
      const isConflict = insp?.status === "conflict";
      const cloneUrlPreview = resolveRepoCloneUrl(sr, this.cfg, this.syncProtocol);
      const historyDirs = Array.from(new Set([
        ...(Array.isArray(this.cfg?.syncHistory) ? this.cfg.syncHistory : []),
        ...(ctx?.root ? [pathParent(ctx.root)] : []),
      ].filter(Boolean))).slice(0, 5);
      const modeCard = (id, modeVal, title, desc) => {
        const on = this.syncMode === modeVal;
        return v_flex().id(id).flex_1().min_w(160).p(10).gap(3).rounded(8).cursor_pointer()
          .border_1().border_color(on ? t.accent : t.border)
          .bg(on ? tint(t.accent, "16") : t.raised)
          .hover((s) => s.bg(on ? tint(t.accent, "20") : t.hover))
          .on_click((_e, cx) => { this.syncMode = modeVal; cx.notify(); })
          .child(h_flex().gap(6).items_center()
            .child(div().w(10).h(10).rounded(5).border_1().border_color(on ? t.accent : t.dim).when(on, (c) => c.bg(t.accent)))
            .child(div().text_size(12).font_semibold().text_color(t.foreground).child(title)))
          .child(div().text_size(10.5).text_color(t.muted).child(desc));
      };
      rightPane = div().flex_1().h_full().min_w(0).min_h(0).relative().overflow_hidden()
        .child(v_flex().id(`fg-sync-${this.provider}`).absolute().inset_0().overflow_y_scroll().p(14).gap(12)
          .child(h_flex().flex_none().gap(8).items_center()
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(div().font_semibold().text_size(13.5).text_color(t.foreground).child(`⬇ 一键同步仓库到本地`))
              .child(div().truncate().text_size(11).text_color(t.muted).child(`${sr.fullName || sr.spec} · ${cloneUrlPreview}`)))
            .child(actBtn(`fg-sync-close-${this.provider}`, "✕ 返回", () => { this.syncingRepo = null; this.syncResult = null; })))
          // Sync mode cards
          .child(v_flex().flex_none().gap(5)
            .child(div().text_size(11).font_medium().text_color(t.muted).child("同步模式"))
            .child(h_flex().gap(8).flex_wrap()
              .child(modeCard(`fg-sync-m-def-${this.provider}`, "default", "⚡ 默认同步（当前 / 默认分支）", `仅同步指定分支（默认 ${sr.defaultBranch || "master"}），体积最小、速度最快`))
              .child(modeCard(`fg-sync-m-full-${this.provider}`, "full", "🌿 全量同步（所有远程分支）", "1 个本地仓库，自动为全部远程分支建同名本地分支，同步完直接切分支"))))
          // Branch picker (for default mode) + Protocol
          .child(h_flex().flex_none().gap(10).flex_wrap().items_end()
            .when(this.syncMode === "default", (e) => e.child(v_flex().flex_1().min_w(180).gap(4)
              .child(h_flex().gap(6).items_center()
                .child(div().text_size(11).text_color(t.muted).child("目标分支"))
                .when(Boolean(sr.defaultBranch), (c) => c.child(pill(`fg-sync-br-def`, sr.defaultBranch, this.syncBranchInput.value().trim() === sr.defaultBranch, () => { this.syncBranchInput.set_value(sr.defaultBranch); })))
                .when(Boolean(ctx?.branch && ctx.branch !== sr.defaultBranch), (c) => c.child(pill(`fg-sync-br-cur`, `当前: ${ctx.branch}`, this.syncBranchInput.value().trim() === ctx.branch, () => { this.syncBranchInput.set_value(ctx.branch); }))))
              .child(h_flex().h(28).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
                .child(Input.new(this.syncBranchInput).flex_1().min_w(0).text_size(12).text_color(t.foreground)))))
            .child(v_flex().flex_none().gap(4)
              .child(div().text_size(11).text_color(t.muted).child("克隆协议"))
              .child(h_flex().gap(4).h(28).items_center()
                .child(pill(`fg-sync-p-https`, "HTTPS (Token)", this.syncProtocol === "https", () => { this.syncProtocol = "https"; }))
                .child(pill(`fg-sync-p-ssh`, "SSH", this.syncProtocol === "ssh", () => { this.syncProtocol = "ssh"; })))))
          // Local parent directory + native folder chooser + history chips
          .child(v_flex().flex_none().gap(5)
            .child(div().text_size(11).text_color(t.muted).child("本地存放目录（父文件夹）"))
            .child(h_flex().gap(6).items_center()
              .child(h_flex().flex_1().min_w(0).h(28).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
                .child(Input.new(this.syncDirInput).flex_1().min_w(0).text_size(12).text_color(t.foreground)))
              .child(actBtn(`fg-sync-browse-${this.provider}`, "📁 选择文件夹…", (cx) => this.pickSyncParentDir(cx))))
            .when(historyDirs.length > 0, (e) => e.child(h_flex().gap(4).flex_wrap().items_center()
              .child(div().text_size(10).text_color(t.dim).child("常用:"))
              .children(historyDirs.map((dir, i) => div().id(`fg-sync-hd-${i}`).px(6).py(2).rounded(4).bg(t.raised).border_1().border_color(t.border).text_size(10).text_color(t.muted).cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(dir)
                .on_click((_e, cx) => { this.syncDirInput.set_value(dir); this.refreshSyncInspect(cx); cx.notify(); })
                .child(pathBase(dir) || dir))))))
          // Folder name
          .child(v_flex().flex_none().gap(4)
            .child(div().text_size(11).text_color(t.muted).child("本地仓库文件夹名"))
            .child(h_flex().h(28).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
              .child(Input.new(this.syncFolderInput).flex_1().min_w(0).text_size(12).text_color(t.foreground))))
          // Live target path inspection banner
          .when(Boolean(insp), (e) => e.child(v_flex().flex_none().p(9).gap(3).rounded(7)
            .bg(isConflict ? tint(t.ansi1, "14") : isExistingGit ? tint(t.accent, "12") : tint(t.ansi2, "12"))
            .border_1().border_color(isConflict ? tint(t.ansi1, "55") : isExistingGit ? tint(t.accent, "44") : tint(t.ansi2, "44"))
            .child(div().text_size(11).font_medium().text_color(isConflict ? t.ansi1 : isExistingGit ? t.accent : t.ansi2).child(insp.message || ""))
            .when(Boolean(insp.targetDir), (c) => c.child(div().truncate().text_size(10.5).text_color(t.muted).child(`目标路径: ${insp.targetDir}`)))))
          // Action button
          .child(h_flex().flex_none().gap(8).items_center()
            .child(actBtn(
              `fg-sync-go-${this.provider}`,
              this.syncRunning
                ? "⏳ 正在同步中（凭据仅临时注入，不写入 .git/config）…"
                : isExistingGit
                  ? (this.syncMode === "full" ? "🔄 开始全量增量同步" : "🔄 开始增量同步")
                  : (this.syncMode === "full" ? "⬇ 开始全量克隆到本地" : "⬇ 开始克隆到本地"),
              (cx) => this.runRepoSync(ctx, cx),
              { accent: true, off: this.syncRunning || isConflict || insp?.status === "invalid" }
            )))
          // Sync result card
          .when(Boolean(this.syncResult), (e) => {
            const res = this.syncResult;
            return v_flex().flex_none().p(11).gap(8).rounded(8)
              .bg(res.ok ? tint(t.ansi2, "12") : tint(t.ansi1, "12"))
              .border_1().border_color(res.ok ? tint(t.ansi2, "55") : tint(t.ansi1, "55"))
              .child(div().text_size(12).font_semibold().text_color(res.ok ? t.ansi2 : t.ansi1)
                .child(res.ok
                  ? `✓ ${res.action === "clone" ? "克隆成功" : "增量同步成功"} (${((res.durationMs || 0) / 1000).toFixed(1)}s)`
                  : `✕ 同步失败`))
              .when(!res.ok, (c) => c.child(div().text_size(11).text_color(t.foreground).child(res.error || "未知错误")))
              .when(res.ok, (c) => c
                .child(div().text_size(11).text_color(t.foreground).child(
                  `本地路径: ${res.targetDir} · 当前分支: ${res.currentBranch || "-"} · 本地分支数: ${res.localBranchCount ?? 1}`
                ))
                .when((res.createdBranches?.length || 0) > 0, (x) => x.child(div().text_size(10.5).text_color(t.muted).child(`新建本地分支 (${res.createdBranches.length}): ${res.createdBranches.slice(0, 8).join(", ")}${res.createdBranches.length > 8 ? " …" : ""}`)))
                .when((res.updatedBranches?.length || 0) > 0, (x) => x.child(div().text_size(10.5).text_color(t.muted).child(`快进更新 (${res.updatedBranches.length}): ${res.updatedBranches.slice(0, 8).join(", ")}`)))
                .when((res.skippedBranches?.length || 0) > 0, (x) => x.child(div().text_size(10.5).text_color(t.blocked).child(`安全跳过 (${res.skippedBranches.length}，保护本地未提交/分叉): ${res.skippedBranches.slice(0, 5).map((s) => `${s.branch}(${s.reason})`).join(", ")}`)))
                .child(h_flex().gap(6).flex_wrap()
                  .child(actBtn(`fg-sync-open-sp-${this.provider}`, "🚀 在 Herdr 打开为 Space", () => {
                    run("space.new", { folder: res.targetDir, focus: true });
                  }, { accent: true }))
                  .child(actBtn(`fg-sync-open-fs-${this.provider}`, "📂 在文件管理器打开", () => {
                    openExternalTarget(res.targetDir, { platform: app()?.platform, exec });
                  }))
                  .child(actBtn(`fg-sync-copy-path-${this.provider}`, "📋 复制路径", () => {
                    app()?.write_clipboard?.(res.targetDir);
                    notify({ title: "已复制本地路径", body: res.targetDir, level: "info", timeout: 1800 });
                  }))));
          }))
        .child(scrollLane(`fg-sync-${this.provider}`));
    } else if (this.creating) {
      this.showForm(ctx);
      rightPane = div().flex_1().h_full().min_w(0).min_h(0).relative().overflow_hidden()
        .child(v_flex().id(`fg-create-${this.provider}`).absolute().inset_0().overflow_y_scroll().p(14).gap(10)
          .child(h_flex().flex_none().gap(8).items_center()
            .child(div().font_semibold().text_size(13.5).child(`新建 ${isGl ? "GitLab MR" : "GitHub PR"}`))
            .child(div().text_size(11).text_color(t.dim).child(ctx.branch ? `源分支: ${ctx.branch}` : ""))
            .child(div().flex_1())
            .child(actBtn(`fg-cr-cancel-${this.provider}`, "取消", () => { this.creating = false; }))
            .child(actBtn(`fg-cr-submit-${this.provider}`, this.busy || `提交 ${kindName}`, (cx) => {
              const key = this.form.key, title = this.createTitle.value(), body = this.createBody.value(), base = this.createBase.value();
              this.runAction(ctx, `创建 ${kindName}`, async () => {
                await forge.createItem(this.provider, { title, body, base, draft: this.createDraft },
                  { cwd: ctx.root, on: ctx.on, repo });
                if (this.form.key === key) this.creating = false;
                this.form.sent(key, [title, body]);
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
        .child(scrollLane(`fg-create-${this.provider}`));
    } else if (!selItem) {
      rightPane = v_flex().flex_1().h_full().min_w(0).min_h(0).p(16).gap(6)
        .child(div().text_size(13).font_semibold().child(`${isGl ? "GitLab MR" : "GitHub PR"} 工作台`))
        .child(div().text_size(12).text_color(t.muted).child(repo ? `当前仓库: ${repo}。从左侧选择一条 ${kindName} 查看详情、审批、合并或交给 Agent 处理。` : `未检测到当前目录的 ${isGl ? "GitLab" : "GitHub"} remote，可在左侧输入自定义仓库路径或点击「+ ${kindName}」。`));
    } else {
      const it = selItem;
      const itemRepo = it.repo || repo;
      const commentKey = `${ctx.on ?? ""}\0${it.key}`;
      this.comment.show(commentKey);
      // GitHub gives the first 100 files of a pull request.
      const fileCount = Math.max(it.files?.length ?? 0, it.changedFiles ?? 0);
      const cutNote = () => div().flex_none().text_size(11).text_color(t.blocked)
        .child(`Diff 太长，已显示 ${DIFF_SHOWN} / 共 ${this.diffPreview.length} 字符。完整内容请点「浏览器打开」。`);
      const reviewRemote = itemRepo ? resolveVerifiedRemoteEntry(ctx?.remotes, this.provider, itemRepo, { direction: "fetch" }) : null;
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
                  const text = this.commentInput.value();
                  if (!text.trim()) return;
                  this.runAction(ctx, "发表评论", async () => {
                    await forge.commentItem(this.provider, it.number, text, { cwd: ctx.root, on: ctx.on, repo: itemRepo });
                    this.comment.sent(commentKey, [text]);
                  }, cx, { reloadDetail: true });
                }, { accent: true, noNotify: true }))
                .child(actBtn(`fg-rev-ap-${it.key}`, "✓ Approve", (cx) => {
                  const text = this.commentInput.value();
                  this.runAction(ctx, "Approve", async () => {
                    const left = await forge.reviewItem(this.provider, it.number, { action: "approve", body: text }, { cwd: ctx.root, on: ctx.on, repo: itemRepo });
                    if (left?.noteError) return { notice: { title: "已批准，但评论没有发出", body: `文字还在，可点「发表评论」重发。${left.noteError}`, level: "warning" } };
                    this.comment.sent(commentKey, [text]);
                  }, cx, { reloadList: true, reloadDetail: true });
                }))
                .when(!isGl, (x) => x.child(actBtn(`fg-rev-rc-${it.key}`, "Request Changes", (cx) => {
                  const text = this.commentInput.value() || "Please address the feedback.";
                  this.runAction(ctx, "Request Changes", async () => {
                    await forge.reviewItem(this.provider, it.number, { action: "request-changes", body: text }, { cwd: ctx.root, on: ctx.on, repo: itemRepo });
                    this.comment.sent(commentKey, [text]);
                  }, cx, { reloadList: true, reloadDetail: true });
                }, { danger: true }))))))
          .when(this.subTab === "files", (e) => e
            .child(h_flex().flex_none().gap(8).items_center()
              .child(div().text_size(11.5).text_color(t.muted).child(`变更文件 (${it.files?.length && it.files.length < fileCount ? `已显示 ${it.files.length} / 共 ${fileCount}` : fileCount})`))
              .child(actBtn(`fg-review-${it.key}`, "逐行评审", () => {
                const remote = reviewRemote.url, opened = ctx.openDiff?.({ kind: "pr", provider: this.provider, repo: itemRepo, number: it.number, title: it.title, remote });
                if (!opened) notify({ title: "没有打开", body: "请先点一个终端，差异会开在它旁边", level: "warning" });
              }, { accent: true, off: !reviewRemote }))
              .child(actBtn(`fg-load-diff-${it.key}`, "加载 Patch Diff", (cx) => {
                const curKey = it.key;
                this.runAction(ctx, "读取 Diff", async () => {
                  const diff = await forge.readItemDiff(this.provider, it.number, { cwd: ctx.root, on: ctx.on, repo: itemRepo });
                  if (this.selectedKey === curKey) this.diffPreview = diff;
                }, cx);
              })))
            .when(!reviewRemote, (x) => x.child(div().flex_none().text_size(11).text_color(t.muted)
              .child(`当前文件夹不是 ${itemRepo ? shortRepoName(itemRepo) : "这个仓库"} 的克隆，不能逐行评审，只能看 Patch。请打开它的本地仓库，或在列表里同步一份。`)))
            .children((it.files ?? []).map((f, idx) =>
              h_flex().id(`fg-fl-${idx}`).flex_none().h(24).px(8).gap(8).items_center().rounded(5).bg(tint(t.raised, "44"))
                .child(div().flex_none().w(14).text_size(11).font_semibold().text_color(f.mark === "A" ? t.ansi2 : f.mark === "D" ? t.ansi1 : t.blocked).child(f.mark))
                .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(f.path))
                .when(f.add > 0, (x) => x.child(div().flex_none().text_size(10.5).text_color(t.ansi2).child(`+${f.add}`)))
                .when(f.del > 0, (x) => x.child(div().flex_none().text_size(10.5).text_color(t.ansi1).child(`-${f.del}`)))))
            .when(Boolean(this.diffPreview), (x) => x
              .when(this.diffPreview.length > DIFF_SHOWN, (y) => y.child(cutNote()))
              .child(div().flex_none().p(8).rounded(6).bg(t.raised).text_size(11).text_color(t.foreground).child(this.diffPreview.slice(0, DIFF_SHOWN)))
              .when(this.diffPreview.length > DIFF_SHOWN, (y) => y.child(cutNote()))))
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
        .child(scrollLane(`fg-det-${this.provider}`));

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
              const verifiedFetch = resolveVerifiedRemote(ctx?.remotes, this.provider, itemRepo, { direction: "fetch" });
              const sameRepo = Boolean(verifiedFetch);
              return actBtn(`fg-co-${it.key}`, "Checkout", (cx) => this.runAction(ctx, "Checkout", () => forge.checkoutItem(this.provider, it.number, { cwd: ctx.root, on: ctx.on, repo: itemRepo }), cx, { refreshGit: true }), { off: !sameRepo })
                .tooltip(sameRepo ? `检出 ${kindName} 分支到本地工作区 (${verifiedFetch})` : `此 ${kindName} 属于 ${shortRepoName(itemRepo)}，与当前工作区 fetch 远端不一致`);
            })())
            .child((() => {
              const remote = resolveVerifiedRemote(ctx?.remotes, this.provider, itemRepo, { direction: "fetch" });
              return actBtn(`fg-wt-${it.key}`, "Worktree 打开", () => {
                setShared("agent-orchestrator.open", {
                  mode: "worktree-create",
                  folder: ctx.root,
                  on: ctx.on ?? null,
                  prNumber: it.number,
                  prRemote: remote,
                  prRepo: itemRepo,
                  forgeKind: this.provider,
                  at: Date.now(),
                });
              }, { off: !remote })
                .tooltip(remote ? `基于此 ${kindName} (${remote}) 新建隔离 Worktree Space 并可选自动启动 Agent` : `此 ${kindName} 属于 ${shortRepoName(itemRepo)}，与当前工作区 fetch 远端不一致`);
            })())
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
            .child(actBtn(`fg-ag-rev-${it.key}`, "🤖 交 Agent Review", (cx) => this.sendToAgent(ctx, it, itemRepo, "review", cx), { noNotify: true }))
            .when(it.ciState === "fail", (e) => e.child(actBtn(`fg-ag-ci-${it.key}`, "🤖 交 Agent 修 CI", (cx) => this.sendToAgent(ctx, it, itemRepo, "fix-ci", cx), { danger: true, noNotify: true }))))
          .child(prWatch(this, ctx, it, itemRepo, t, cx)))
        // Sub-tabs bar
        .child(h_flex().flex_none().px(10).py(5).gap(4).border_b(1).border_color(t.border)
          .child(pill(`fg-sub-ov`, "概览与讨论", this.subTab === "overview", () => { this.subTab = "overview"; this.detailScroll?.scroll_to_item?.(0); }, it.discussions?.length ?? 0))
          .child(pill(`fg-sub-fl`, "变更文件", this.subTab === "files", () => { this.subTab = "files"; this.detailScroll?.scroll_to_item?.(0); }, fileCount))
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
              }, { accent: true, noNotify: true }))))))
        // Which agent gets it, when several work in this repository
        .when(this.agentPick?.item.key === it.key, (e) => e.child(div().id(`fg-ap-overlay-${this.provider}`).absolute().inset_0().flex().items_center().justify_center().bg("#00000030")
          .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.agentPick = null; cx.notify(); })
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .child(v_flex().id(`fg-ap-card-${this.provider}`).w(380).max_w("96%").p(14).gap(6).rounded(10).bg(t.popover).border_1().border_color(tint(t.accent, "66")).shadow_md()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
            .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(`把 ${it.refLabel} 发给哪个 Agent？`))
            .children(this.agentPick.found.slice(0, 8).map((a, idx) =>
              h_flex().id(`fg-ap-${idx}`).h(28).px(8).gap(7).items_center().rounded(6).bg(t.raised).cursor_pointer().text_size(11.5).hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => { cx.stop_propagation(); const { intent } = this.agentPick; this.agentPick = null; this.sendToAgent(ctx, it, itemRepo, intent, cx, a); })
                .child(div().flex_none().w(6).h(6).rounded(3).bg(a.blocked ? t.ansi1 : a.ready ? t.ansi2 : t.blocked))
                .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(a.title))
                .child(div().flex_none().max_w(170).truncate().text_size(10.5).text_color(t.muted).child([a.spaceName, pathBase(a.cwd)].filter(Boolean).join(" · ")))
                .child(div().flex_none().text_size(10.5).text_color(a.blocked ? t.ansi1 : t.dim).child(a.blocked ? "等确认" : a.ready ? "空闲" : "工作中"))))
            .child(h_flex().justify_end().child(actBtn(`fg-ap-no`, "取消", () => { this.agentPick = null; }))))));
    }

    return isWide
      ? h_flex().flex_1().w_full().min_w(0).min_h(0).items_stretch().overflow_hidden().child(listPane).child(rightPane)
      : (this.configuring || this.creating || this.selectedKey ? rightPane : listPane);
  }
}
