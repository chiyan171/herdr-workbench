// Orca-style Unified Agent CLI Session Manager for Herdr Desktop.
// - Loads ALL supported CLI sessions (Antigravity, Claude, Codex, OpenCode) via O(1) SWR cache.
// - Adaptive UI: docked right drawer (Stack Master-Detail) AND wide standalone 3-pane workspace.
// - Single click opens Session Detail (anti-misclick) with manual left-sidebar Space picker & instant preview.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import {
  appHome, checking, exec, focused, home, nextCommand, notify, panes, props, run, settings, shared, spaces, terminals, theme,
} from "herdr";
import { readFile } from "fs/promises";
import {
  agentMeta, buildSessionRows, buildShellResumeArgv, buildSpacePickerItems, collectVisibleSessionKeys,
  detectLiveSessionIds, formatRelativeTime, isRowMenuBadgeHit, normalizeDir, partitionBatchDelete,
  pickDefaultTargetSpaceId, prepareSessions, projectLabel, resolveRestoreTarget, sessionItemKey, shellJoin,
  toggleBatchKey,
} from "./core.js";

const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;
const CACHE_KEY = "__herdrSessionManagerCache";
const DETAIL_CACHE_KEY = "__herdrSessionDetailCache";
const DETAIL_CACHE_MAX = 256;
const SWR_COOLDOWN_MS = 15000;
const ROW_H = 52;
const PROJ_ROW_H = 30;
const WIDE_MIN = 760;
const WIDE_3PANE_MIN = 1040;
const LEFT_W = 240;
const DETAIL_W = 380;
const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };

const cacheState = (globalThis[CACHE_KEY] ??= { sessions: [], ts: 0, source: "", inFlight: null, diskLoaded: false });
const detailCache = (globalThis[DETAIL_CACHE_KEY] ??= new Map());

function detailCacheKey(s) {
  return s ? `${sessionItemKey(s)}:${s.timestamp || ""}` : "";
}

function getDetailCached(s) {
  const k = detailCacheKey(s);
  if (!k || !detailCache.has(k)) return null;
  const val = detailCache.get(k);
  // Refresh LRU recency in O(1)
  detailCache.delete(k);
  detailCache.set(k, val);
  return val;
}

function setDetailCached(s, val) {
  const k = detailCacheKey(s);
  if (!k || !val) return;
  if (detailCache.has(k)) detailCache.delete(k);
  detailCache.set(k, val);
  while (detailCache.size > DETAIL_CACHE_MAX) {
    const oldest = detailCache.keys().next().value;
    if (oldest === undefined) break;
    detailCache.delete(oldest);
  }
}

let cachedNode = null;
async function findNode() {
  if (cachedNode) return cachedNode;
  const r = await exec("sh", ["-c", 'for p in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$1/.volta/bin/node" "$1/.fnm/aliases/default/bin/node" $(ls -d "$1"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1); do [ -x "$p" ] && { printf %s "$p"; exit 0; }; done; exit 1', "sm-node", home()], { timeout: 3000 }).catch(() => null);
  cachedNode = r?.code === 0 ? r.stdout.trim() : null;
  return cachedNode;
}

let cachedHb = null;
async function findHb() {
  if (cachedHb) return cachedHb;
  const h = home();
  for (const bin of ["/opt/homebrew/bin/hb", "/usr/local/bin/hb", `${h}/.cargo/bin/hb`, `${h}/.local/bin/hb`, "hb"]) {
    const r = await exec(bin, ["--version"], { timeout: 3000 }).catch(() => null);
    if (r?.code === 0) { cachedHb = bin; return bin; }
  }
  return null;
}

const cachePath = () => `${appHome()}/data/session-manager/cache.json`;
const overridesPath = () => `${appHome()}/data/session-manager/overrides.json`;
const parkedPath = () => `${appHome()}/data/session-park/parked.json`;

function activeSpaceFolder() {
  const h = normalizeDir(home());
  const sp = (spaces() ?? []).find((s) => s.active);
  const allPanes = panes() ?? [];
  const f = focused();
  const focusedPane = f?.pane ? allPanes.find((p) => p.pane === f.pane) : null;
  // 1. Focused non-mod terminal pane cwd
  if (focusedPane && !focusedPane.mod && focusedPane.cwd && normalizeDir(focusedPane.cwd) !== h) return focusedPane.cwd;
  if (f?.cwd && normalizeDir(f.cwd) !== h) return f.cwd;
  // 2. Active tab or any terminal pane inside the active space (prefer deepest non-$HOME project path)
  if (sp) {
    const tabIds = new Set((sp.tabs ?? []).map((t) => t.id));
    const activeTabId = (sp.tabs ?? []).find((t) => t.active)?.id;
    const activePane = allPanes.find((p) => p.terminal && p.cwd && p.tab === activeTabId && normalizeDir(p.cwd) !== h);
    if (activePane?.cwd) return activePane.cwd;
    const spacePanes = allPanes
      .filter((p) => p.terminal && p.cwd && tabIds.has(p.tab) && normalizeDir(p.cwd) !== h)
      .sort((a, b) => normalizeDir(b.cwd).length - normalizeDir(a.cwd).length);
    if (spacePanes[0]?.cwd) return spacePanes[0].cwd;
    if (!sp.machine && sp.folder) return sp.folder;
  }
  return f?.cwd || "";
}

function buildLiveTabTitleMap(termsList, panesList, spacesList, knownIds) {
  const out = new Map();
  const liveMap = detectLiveSessionIds(termsList, knownIds);
  if (!liveMap.size) return out;
  const paneByTerm = new Map();
  for (const p of panesList ?? []) {
    if (p?.terminal) paneByTerm.set(p.terminal, p);
  }
  const tabById = new Map();
  for (const sp of spacesList ?? []) {
    for (const tb of sp.tabs ?? []) tabById.set(tb.id, tb);
  }
  for (const [sid, term] of liveMap.entries()) {
    const addr = String(term.address ?? term.id ?? "");
    const pane = paneByTerm.get(addr);
    const tb = pane ? tabById.get(pane.tab) : null;
    if (tb?.named && tb.name) out.set(sid, tb.name);
  }
  return out;
}

function jumpToTerminal(term) {
  const addr = String(term.address ?? term.id ?? "");
  const pane = (panes() ?? []).find((p) => p.terminal && (p.terminal === addr || addr.endsWith("/" + p.terminal)));
  if (pane) {
    const sp = (spaces() ?? []).find((s) => (s.tabs ?? []).some((tb) => tb.id === pane.tab));
    if (sp) run("space.select", { id: sp.id });
    run("tab.select", { id: pane.tab });
    run("pane.focus", { pane: pane.pane });
  } else {
    run("pane.focus", { terminal: addr });
  }
}

export default class SessionManager extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.standalone = Boolean(p.standalone);
    this.handle = cx.focus_handle();
    this.scroll = VirtualListScrollHandle.new();
    this.projScroll = VirtualListScrollHandle.new();
    this.size = null;

    this.sessions = cacheState.sessions;
    this.parkedDb = null;
    this.prepared = prepareSessions(this.sessions, null, home());
    this.sessionsByKey = new Map(this.prepared.map((s) => [sessionItemKey(s), s]));
    this.knownIdSet = new Set(this.prepared.map((s) => s.id));
    this.lastTermFp = "";
    this.liveCache = { fp: "", map: new Map(), key: "" };
    this.projFacetsCache = null;
    this.spacePickerCache = null;
    this.syncing = false;
    this.error = null;
    this.rev = 0;

    this.scope = localStorage.getItem("sm.scope") || "project"; // "project" | "all" | "archived"
    if (this.scope !== "project" && this.scope !== "all" && this.scope !== "archived") this.scope = "project";
    this.selectedProject = "__CURRENT__";
    this.agentFilter = null;
    this.onlyLive = false;
    this.onlyPinned = false;
    this.showSubagents = false;
    this.includeHidden = false;
    this.openingGuard = new Map();
    this.query = "";
    this.projQuery = "";
    this.spaceQuery = "";
    this.hotKey = null;
    this.renaming = null; // { session }
    this.activeMenuSession = null;
    this.detailKey = null; // "agent:id" selected for detail view
    this.targetSpaceId = null; // manually selected Space ID or "__NEW__"
    this.detailLoading = false;
    this.detailReqSeq = 0;
    this.detailInFlight = new Set();
    this.batchMode = false;
    this.selectedKeys = new Set();
    this.confirmDelete = null; // { items: Session[], skippedLiveCount: number }
    this.hitMenuBadge = false;
    try { this.foldedProjects = JSON.parse(localStorage.getItem("sm.folded") ?? "{}") || {}; } catch { this.foldedProjects = {}; }
    this.foldRev = 0;
    this.planCache = null;

    this.input = InputState.new({ placeholder: "搜索会话标题、项目、Agent、ID…" });
    this.input.on("change", (_e, cx) => {
      this.query = this.input.value();
      this.planCache = null;
      this.scroll.scroll_to_item(0);
      cx.notify();
    });
    this.projInput = InputState.new({ placeholder: "筛选项目…" });
    this.projInput.on("change", (_e, cx) => {
      this.projQuery = this.projInput.value();
      this.projScroll.scroll_to_item(0);
      cx.notify();
    });
    this.spaceSearchInput = InputState.new({ placeholder: "筛选目标 Space…" });
    this.spaceSearchInput.on("change", (_e, cx) => {
      this.spaceQuery = this.spaceSearchInput.value();
      cx.notify();
    });
    this.renameInput = InputState.new({ placeholder: "输入新会话标题（留空恢复默认）…" });
    this.renameInput.on("submit", (_e, cx) => this.commitRename(cx));

    if (checking()) return;

    this.ensureLoaded(cx, { force: false });
    cx.timer.every(5000, (cx) => {
      // Only invalidate & notify when live terminals actually changed (zero wasted 5s re-renders!)
      const fp = this.terminalFingerprint();
      if (fp !== this.lastTermFp) {
        this.lastTermFp = fp;
        this.planCache = null;
        cx.notify();
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "refresh") this.ensureLoaded(cx, { force: true });
      }
    });
  }

  rebuildPrepared() {
    const rawIds = new Set((this.sessions ?? []).map((s) => s?.id).filter(Boolean));
    const liveTabTitles = buildLiveTabTitleMap(terminals() ?? [], panes() ?? [], spaces() ?? [], rawIds);
    this.prepared = prepareSessions(this.sessions, this.parkedDb, home(), liveTabTitles);
    this.sessionsByKey = new Map(this.prepared.map((s) => [sessionItemKey(s), s]));
    this.knownIdSet = new Set(this.prepared.map((s) => s.id));
    this.liveCache = { fp: "", map: new Map(), key: "" };
    this.projFacetsCache = null;
    this.planCache = null;
    this.rev++;
  }

  terminalFingerprint() {
    const terms = terminals() ?? [];
    let s = "";
    for (let i = 0; i < terms.length; i++) {
      const t = terms[i];
      if (!t || (t.state && t.state !== "live")) continue;
      const fa = t.foreground?.argv;
      s += `${t.id}:${Array.isArray(fa) ? fa.join("\x1f") : ""}|`;
    }
    return s;
  }

  setScope(next) {
    this.scope = next;
    this.planCache = null;
    this.scroll.scroll_to_item(0);
    try { localStorage.setItem("sm.scope", next); } catch {}
  }

  toggleFold(foldKey) {
    this.foldedProjects[foldKey] = !this.foldedProjects[foldKey];
    this.foldRev++;
    this.planCache = null;
    try { localStorage.setItem("sm.folded", JSON.stringify(this.foldedProjects)); } catch {}
  }

  ensureLoaded(cx, { force = false } = {}) {
    if (checking()) return;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      // Load parked.json for parked badges
      try {
        const rawParked = await readFile(parkedPath(), "utf8");
        this.parkedDb = JSON.parse(rawParked);
      } catch { this.parkedDb = null; }

      // Tier 2: fast disk cache hydration (<5ms)
      if (!cacheState.diskLoaded) {
        cacheState.diskLoaded = true;
        try {
          const raw = JSON.parse(await readFile(cachePath(), "utf8"));
          if (Array.isArray(raw?.sessions) && raw.sessions.length && !cacheState.sessions.length) {
            cacheState.sessions = raw.sessions;
            cacheState.ts = Number(raw.ts) || Date.now();
            cacheState.source = raw.source || "cache";
            this.sessions = cacheState.sessions;
            this.rebuildPrepared();
            cx.notify();
          }
        } catch {}
      }

      const age = Date.now() - (cacheState.ts || 0);
      if (!force && cacheState.sessions.length > 0 && age < SWR_COOLDOWN_MS) return;

      if (!cacheState.inFlight) {
        cacheState.inFlight = (async () => {
          const node = await findNode();
          if (!node) throw new Error("Node.js not found");
          const outFile = cachePath();
          const args = [`${appHome()}/mods/session-manager/session-index.mjs`, outFile, "2000"];
          if (this.includeHidden) args.push("--include-hidden");
          if (force) args.push("--force");
          const r = await exec(node, args, { timeout: 30000 });
          if (r.code !== 0) throw new Error(r.stderr?.trim() || `session-index failed (${r.code})`);
          const data = JSON.parse(await readFile(outFile, "utf8"));
          cacheState.sessions = Array.isArray(data?.sessions) ? data.sessions : [];
          cacheState.ts = Number(data?.ts) || Date.now();
          cacheState.source = data?.source || "hb";
          return cacheState.sessions;
        })().finally(() => { cacheState.inFlight = null; });
      }

      this.syncing = true;
      this.error = null;
      cx.notify();
      try {
        this.sessions = await cacheState.inFlight;
        this.rebuildPrepared();
      } catch (e) {
        if (!this.sessions.length) this.error = String(e?.message ?? e);
      } finally {
        this.syncing = false;
        cx.notify();
      }
    });
  }

  getSpacePickerItems(sessionDir = "") {
    const spList = spaces() ?? [];
    const folders = shared("space.folders");
    const normDir = normalizeDir(sessionDir);
    let spSig = `${normDir}|`;
    for (let i = 0; i < spList.length; i++) {
      const s = spList[i];
      if (!s || s.machine) continue;
      spSig += `${s.id}:${s.name || ""}:${s.folder || ""}:${s.active ? 1 : 0};`;
    }
    const fSig = folders?.root ? `${folders.root.length}:${folders.root.map((e) => (typeof e === "string" ? e : `${e?.id}:${e?.name}:${e?.spaces?.length || 0}`)).join(",")}` : "";
    const cacheKey = `${spSig}#${fSig}`;
    if (this.spacePickerCache?.key === cacheKey) return this.spacePickerCache.items;
    const items = buildSpacePickerItems(spList, folders, normDir, home());
    this.spacePickerCache = { key: cacheKey, items };
    return items;
  }

  selectDetailSession(session, rows, cx) {
    if (!session) return;
    const key = sessionItemKey(session);
    this.detailKey = key;
    this.activeMenuSession = null;
    this.spaceQuery = "";
    try { this.spaceSearchInput.set_value(""); } catch {}
    const spaceItems = this.getSpacePickerItems(session.directory);
    this.targetSpaceId = pickDefaultTargetSpaceId(spaceItems);
    this.loadDetailWithPrefetch(session, rows, cx);
    cx.notify();
  }

  loadDetailWithPrefetch(session, rows, cx) {
    if (checking() || !session) return;
    const reqSeq = ++this.detailReqSeq;
    const cached = getDetailCached(session);
    this.detailLoading = !cached;

    // Collect clicked session (if uncached) + up to 6 adjacent visible uncached sessions for 1-shot batch prefetch
    const batch = [];
    const pushIfNeeded = (s) => {
      if (!s || !s.agent || !s.id) return;
      const ck = detailCacheKey(s);
      if (detailCache.has(ck) || this.detailInFlight.has(ck)) return;
      this.detailInFlight.add(ck);
      batch.push(s);
    };
    pushIfNeeded(session);
    if (Array.isArray(rows) && rows.length) {
      const targetKey = sessionItemKey(session);
      const idx = rows.findIndex((r) => r.type === "session" && sessionItemKey(r.session) === targetKey);
      const start = Math.max(0, idx - 1);
      for (let i = start; i < rows.length && batch.length < 7; i++) {
        if (rows[i]?.type === "session") pushIfNeeded(rows[i].session);
      }
    }
    if (!batch.length) return;

    cx.spawn(async (cx) => {
      try {
        const node = await findNode();
        if (!node) return;
        const script = `${appHome()}/mods/session-manager/session-detail.mjs`;
        const payload = batch.map((s) => ({ agent: s.agent, id: s.id, source_path: s.source_path || "" }));
        const r = await exec(node, [script, JSON.stringify(payload)], { timeout: 10000 }).catch(() => null);
        if (r?.code === 0 && r.stdout) {
          const parsed = JSON.parse(r.stdout);
          const results = parsed?.results || {};
          for (let i = 0; i < batch.length; i++) {
            const s = batch[i];
            const res = results[sessionItemKey(s)];
            if (res) setDetailCached(s, res);
          }
        }
      } catch {} finally {
        for (let i = 0; i < batch.length; i++) this.detailInFlight.delete(detailCacheKey(batch[i]));
        if (reqSeq === this.detailReqSeq) {
          this.detailLoading = false;
          cx.notify();
        }
      }
    });
  }

  copyResumeCommand(session, cx) {
    const cmd = shellJoin(session?.resume_command);
    if (!cmd) return;
    cx.spawn(async () => {
      await exec("sh", ["-c", 'printf "%s" "$1" | pbcopy', "sm-copy", cmd], { timeout: 3000 }).catch(() => null);
      notify({ title: "会话管理", body: "已复制恢复命令到剪贴板", level: "info", timeout: 2000 });
    });
  }

  async openSession(session, cx, { targetSpaceId = null, forceNewTab = false } = {}) {
    if (!session) return;
    const guardKey = `${session.agent}:${session.id}:${targetSpaceId || "auto"}`;
    const lastOpen = this.openingGuard.get(guardKey) || 0;
    if (Date.now() - lastOpen < 1500) return;
    this.openingGuard.set(guardKey, Date.now());

    const liveMap = detectLiveSessionIds(terminals() ?? [], [session.id]);
    const liveTerm = liveMap.get(session.id) || null;
    const target = resolveRestoreTarget({
      session,
      spacesList: spaces() ?? [],
      liveTerm,
      homeDir: home(),
      targetSpaceId,
      forceNewTab,
    });
    if (target.action === "jump") {
      jumpToTerminal(target.terminal);
      return;
    }
    const dir = target.folder;
    const exists = await exec("test", ["-d", dir], { timeout: 3000 }).then((r) => r.code === 0, () => false);
    if (!exists) {
      notify({ title: "目录不存在", body: `${dir} 已被移除，无法恢复该会话。`, level: "warning" });
      return;
    }
    const argv = buildShellResumeArgv(session.resume_command, dir);
    if (!argv.length) {
      notify({ title: "无法恢复会话", body: "该会话缺少可用的恢复命令。", level: "error" });
      return;
    }
    if (target.action === "tab.new") {
      run("space.select", { id: target.spaceId });
      run("tab.new", { space: target.spaceId, folder: dir, argv, name: target.name });
    } else {
      run("space.new", { folder: dir, argv, tab: target.tab });
    }
    cx.notify();
  }

  async runHbAction(args, onSuccess, cx) {
    const bin = await findHb();
    if (!bin) {
      notify({ title: "缺少 hopback (hb)", body: "请先安装 hb：brew install avgvi/tap/hopback", level: "warning" });
      return;
    }
    const r = await exec(bin, args, { timeout: 15000 }).catch((e) => ({ code: 1, stderr: String(e) }));
    if (r.code !== 0) {
      notify({ title: "操作失败", body: (r.stderr || "").trim().split("\n").pop() || `hb exit ${r.code}`, level: "error" });
      return;
    }
    onSuccess?.(r.stdout);
    this.rebuildPrepared();
    cx.notify();
  }

  async runSessionOp(action, payload, onLocalUpdate, cx) {
    const node = await findNode();
    if (!node) {
      notify({ title: "操作失败", body: "未找到 Node.js 运行时。", level: "error" });
      return false;
    }
    const script = `${appHome()}/mods/session-manager/session-ops.mjs`;
    const r = await exec(node, [script, overridesPath(), cachePath(), action, JSON.stringify(payload)], { timeout: 15000 })
      .catch((e) => ({ code: 1, stderr: String(e) }));
    if (r.code !== 0) {
      notify({ title: "操作失败", body: (r.stderr || "").trim().split("\n").pop() || `session-ops exit ${r.code}`, level: "error" });
      return false;
    }
    onLocalUpdate?.();
    cacheState.sessions = this.sessions;
    this.rebuildPrepared();
    cx.notify();
    return true;
  }

  togglePin(s, cx) {
    const nextPinned = !s.pinned;
    cx.spawn(async (cx) => {
      await this.runSessionOp(nextPinned ? "pin" : "unpin", { items: [{ agent: s.agent, id: s.id }] }, () => {
        s.pinned = nextPinned;
      }, cx);
    });
  }

  toggleArchive(s, cx) {
    const nextArchived = !(s.archived || s.hidden);
    this.activeMenuSession = null;
    cx.spawn(async (cx) => {
      const ok = await this.runSessionOp(nextArchived ? "archive" : "unarchive", { items: [{ agent: s.agent, id: s.id }] }, () => {
        s.archived = nextArchived;
        s.hidden = nextArchived;
      }, cx);
      if (ok) notify({ title: "会话管理", body: nextArchived ? "已归档该会话" : "已从归档恢复该会话", level: "info", timeout: 2200 });
    });
  }

  requestDeleteItems(items, liveMap, cx) {
    const keys = new Set(items.map(sessionItemKey));
    const { deletable, skippedLive } = partitionBatchDelete(keys, this.sessions, liveMap);
    if (!deletable.length) {
      notify({ title: "无法删除", body: skippedLive.length ? "选中的会话正在运行中，请先关闭后再删除。" : "请先选择要删除的会话。", level: "warning" });
      return;
    }
    this.confirmDelete = { items: deletable, skippedLiveCount: skippedLive.length };
    this.activeMenuSession = null;
    cx.notify();
  }

  executeConfirmDelete(cx) {
    const pending = this.confirmDelete;
    if (!pending?.items?.length) return;
    this.confirmDelete = null;
    const delKeys = new Set(pending.items.map(sessionItemKey));
    const itemsPayload = pending.items.map((s) => ({ agent: s.agent, id: s.id, directory: s.directory }));
    cx.spawn(async (cx) => {
      const ok = await this.runSessionOp("delete", { items: itemsPayload }, () => {
        this.sessions = this.sessions.filter((x) => !delKeys.has(sessionItemKey(x)));
        for (const k of delKeys) this.selectedKeys.delete(k);
        if (this.detailKey && delKeys.has(this.detailKey)) this.detailKey = null;
      }, cx);
      if (ok) {
        const msg = pending.skippedLiveCount > 0
          ? `已删除 ${pending.items.length} 条会话（自动跳过 ${pending.skippedLiveCount} 条运行中会话，文件已移入本地回收站）`
          : `已删除 ${pending.items.length} 条会话（文件已安全移入本地回收站）`;
        notify({ title: "会话管理", body: msg, level: "success", timeout: 3200 });
      }
    });
    cx.notify();
  }

  runBatchArchive(archiveFlag, cx) {
    const targets = this.sessions.filter((s) => this.selectedKeys.has(sessionItemKey(s)));
    if (!targets.length) return;
    const targetKeys = new Set(targets.map(sessionItemKey));
    const itemsPayload = targets.map((s) => ({ agent: s.agent, id: s.id }));
    cx.spawn(async (cx) => {
      const ok = await this.runSessionOp(archiveFlag ? "archive" : "unarchive", { items: itemsPayload }, () => {
        for (const s of this.sessions) {
          if (targetKeys.has(sessionItemKey(s))) { s.archived = archiveFlag; s.hidden = archiveFlag; }
        }
        this.selectedKeys.clear();
      }, cx);
      if (ok) {
        notify({ title: "会话管理", body: archiveFlag ? `已批量归档 ${targets.length} 条会话` : `已批量取消归档 ${targets.length} 条会话`, level: "success", timeout: 2800 });
      }
    });
  }

  forkSession(s, cx) {
    cx.spawn(async (cx) => {
      await this.runHbAction(["fork", "--json", `${s.agent}:${s.id}`], (stdout) => {
        try {
          const forked = JSON.parse(stdout);
          if (forked?.resume_command) {
            this.openSession(forked, cx);
            this.ensureLoaded(cx, { force: true });
          }
        } catch {}
      }, cx);
    });
  }

  startRename(s, cx) {
    this.activeMenuSession = null;
    this.renaming = s;
    this.renameInput.set_value(s.title || "");
    this.renameInput.focus();
    cx.notify();
  }

  commitRename(cx) {
    const s = this.renaming;
    if (!s) return;
    const next = this.renameInput.value().trim();
    this.renaming = null;
    cx.spawn(async (cx) => {
      const ok = await this.runSessionOp("rename", { items: [{ agent: s.agent, id: s.id, directory: s.directory }], title: next }, () => {
        s.db_title = next;
        s.title = next || s.original_title || s.id;
      }, cx);
      if (ok) notify({ title: "会话管理", body: `已更新标题：${s.title}`, level: "success", timeout: 2200 });
    });
    cx.notify();
  }

  getPlan(isWide) {
    const projectDir = activeSpaceFolder();
    const fp = this.terminalFingerprint();
    this.lastTermFp = fp;
    if (this.liveCache.fp !== fp) {
      const liveMap = detectLiveSessionIds(terminals() ?? [], this.knownIdSet);
      this.liveCache = { fp, map: liveMap, key: [...liveMap.keys()].sort().join(",") };
    }
    const liveMap = this.liveCache.map;
    const liveKey = this.liveCache.key;
    const selProj = isWide ? (this.selectedProject === "__CURRENT__" && !projectDir ? "__ALL__" : this.selectedProject) : null;
    const key = `${this.rev}\0${this.foldRev}\0${isWide ? 1 : 0}\0${this.scope}\0${selProj ?? ""}\0${projectDir}\0${this.agentFilter ?? ""}\0${this.onlyLive ? 1 : 0}\0${this.onlyPinned ? 1 : 0}\0${this.showSubagents ? 1 : 0}\0${this.query}\0${liveKey}`;
    if (this.planCache?.key === key) return this.planCache.val;
    const pfKey = `${this.rev}\0${liveKey}\0${projectDir}\0${this.showSubagents ? 1 : 0}`;
    let projFacetsOverride = this.projFacetsCache?.key === pfKey ? this.projFacetsCache.val : null;
    const plan = buildSessionRows({
      sessions: this.prepared,
      liveIds: liveMap,
      scope: this.scope,
      projectDir,
      selectedProject: selProj,
      agentFilter: this.agentFilter,
      onlyLive: this.onlyLive,
      onlyPinned: this.onlyPinned,
      showSubagents: this.showSubagents,
      query: this.query,
      foldedProjects: this.foldedProjects,
      homeDir: home(),
      projectFacetsOverride: projFacetsOverride,
    });
    if (!projFacetsOverride) this.projFacetsCache = { key: pfKey, val: plan.projectFacets };
    const val = { plan, liveMap, projectDir };
    this.planCache = { key, val };
    return val;
  }

  sessionRow(t, row) {
    if (row.type === "section") {
      return h_flex().w_full().min_w(0).h(ROW_H).flex_none().px(10).pt(12).items_center().gap(6)
        .child(div().text_size(11).font_semibold().text_color(row.id === "live" ? t.ansi2 : t.dim).child(row.label.toUpperCase()))
        .child(div().px(5).h(16).flex().items_center().rounded(8).bg(t.raised).text_size(10).text_color(t.muted).child(String(row.count)))
        .child(div().flex_1().h(1).bg(t.border));
    }

    if (row.type === "project") {
      return h_flex().w_full().min_w(0).h(ROW_H).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .child(svg(CHROME(row.collapsed ? "chevron-right" : "chevron-down")).size(12).flex_none().text_color(t.dim))
        .child(svg(CHROME("folder")).size(14).flex_none().text_color(row.isCurrent ? t.accent : t.muted))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(h_flex().gap(5).items_center()
            .child(div().min_w(0).truncate().text_size(12.5).font_medium().text_color(t.foreground).child(row.name))
            .when(row.isCurrent, (e) => e.child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(tint(t.accent, "22")).text_size(9.5).text_color(t.accent).child("当前")))
            .when(row.liveCount > 0, (e) => e.child(div().flex_none().w(6).h(6).rounded(3).bg(t.ansi2))))
          .child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(row.tidy)))
        .child(div().flex_none().px(6).h(18).flex().items_center().rounded(9).bg(t.raised).text_size(10.5).text_color(t.muted).child(String(row.count)));
    }

    const s = row.session, meta = agentMeta(s.agent);
    const projName = s._projName ?? projectLabel(s.directory, home()).name;
    const tidy = s._projTidy ?? projectLabel(s.directory, home()).tidy;
    const badgeColor = t[meta.colorKey] ?? t.muted;
    const itemKey = sessionItemKey(s);
    const isChecked = this.batchMode && this.selectedKeys.has(itemKey);
    const isDetailSelected = !this.batchMode && this.detailKey === itemKey;
    const isActionTarget = !this.batchMode && this.activeMenuSession && sessionItemKey(this.activeMenuSession) === itemKey;

    return h_flex().w_full().min_w(0).overflow_hidden().h(ROW_H).flex_none()
      .pl(row.indent ? 20 : 8).pr(8).gap(8).items_center().rounded(7).cursor_pointer()
      .when(isChecked || isDetailSelected || isActionTarget, (e) => e.bg(tint(t.accent, "18")))
      .when(!isChecked && !isDetailSelected && !isActionTarget && row.live, (e) => e.bg(tint(t.ansi2, "10")))
      .hover((x) => x.bg(t.hover))
      .when(this.batchMode, (e) => e.child(div().flex_none().w(16).h(16).flex().items_center().justify_center().rounded(4)
        .border_1().border_color(isChecked ? t.accent : t.border).bg(isChecked ? t.accent : t.background)
        .text_size(10).font_semibold().text_color(isChecked ? t.background : t.dim).child(isChecked ? "✓" : "")))
      .child(v_flex().flex_1().min_w(0).gap(3)
        // Line 1: status dot + agent badge + title + time
        .child(h_flex().w_full().min_w(0).gap(5).items_center()
          .when(row.live, (e) => e.child(div().flex_none().w(7).h(7).rounded(4).bg(t.ansi2)))
          .when(!row.live && s.parked, (e) => e.child(div().flex_none().w(6).h(6).rounded(3).bg(t.blocked)))
          .when(Boolean(s.pinned), (e) => e.child(div().flex_none().text_size(10.5).text_color(t.accent).child("★")))
          .when(Boolean(s.archived || s.hidden), (e) => e.child(div().flex_none().px(4).h(14).flex().items_center().rounded(3).bg(t.raised).text_size(9).text_color(t.dim).child("归档")))
          .child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(tint(badgeColor, "20")).text_size(10).font_medium().text_color(badgeColor).child(meta.badge))
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(s.title || s.id))
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(formatRelativeTime(s.timestamp))))
        // Line 2: project + msg count
        .child(h_flex().w_full().min_w(0).gap(6).items_center()
          .child(div().flex_shrink(1).min_w(0).truncate().text_size(10.5).text_color(t.muted).child(projName))
          .when(Boolean(tidy && tidy !== projName), (e) => e.child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(tidy)))
          .when(!tidy || tidy === projName, (e) => e.child(div().flex_1()))
          .when(s.message_count > 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.dim).child(`${s.message_count} 条`)))))
      .when(!this.batchMode, (e) => e.child(div().flex_none().w(20).h(20).flex().items_center().justify_center().rounded(4)
        .text_size(13).text_color(isActionTarget ? t.accent : t.dim).hover((s) => s.bg(t.selected).text_color(t.foreground)).child("⋯")));
  }

  projectSidebar(t, plan, projectDir) {
    const stats = plan.stats;
    const q = this.projQuery.trim().toLowerCase();
    const projects = q ? plan.projectFacets.filter((p) => p.name.toLowerCase().includes(q) || p.dir.toLowerCase().includes(q)) : plan.projectFacets;

    const bucketRow = (id, label, count, accentColor = null) => {
      const on = this.selectedProject === id;
      return h_flex().id(`sm-b-${id}`).h(28).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer()
        .when(on, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
        .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => { this.selectedProject = id; this.planCache = null; this.scroll.scroll_to_item(0); cx.notify(); })
        .when(Boolean(accentColor), (e) => e.child(div().flex_none().w(6).h(6).rounded(3).bg(accentColor)))
        .child(div().flex_1().min_w(0).truncate().text_size(12).child(label))
        .child(div().flex_none().px(5).h(16).flex().items_center().rounded(8).bg(t.raised).text_size(10).text_color(t.dim).child(String(count)));
    };

    return v_flex().flex_none().w(LEFT_W).h_full().min_h(0).overflow_hidden().border_r(1).border_color(t.border)
      .child(v_flex().flex_none().p(8).gap(2).border_b(1).border_color(t.border)
        .child(bucketRow("__ALL__", "全部会话", stats.total))
        .when(Boolean(projectDir), (e) => e.child(bucketRow("__CURRENT__", "当前项目", stats.projectTotal, t.accent)))
        .child(bucketRow("__LIVE__", "运行中", stats.liveTotal, t.ansi2))
        .child(bucketRow("__PINNED__", "已置顶", stats.pinnedTotal, t.blocked))
        .child(bucketRow("__ARCHIVED__", "已归档", stats.archivedTotal ?? 0, t.dim)))
      .child(h_flex().flex_none().h(32).px(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().text_size(11).font_semibold().text_color(t.dim).child(`项目 (${plan.projectFacets.length})`))
        .child(h_flex().flex_1().min_w(0).h(22).px(6).items_center().rounded(5).bg(t.raised).border_1().border_color(t.border)
          .child(Input.new(this.projInput).flex_1().min_w(0).text_size(11).text_color(t.foreground))))
      .child(div().flex_1().w_full().min_h(0).relative().overflow_hidden()
        .child(div().absolute().inset_0()
          .child(v_virtual_list("sm-proj-vlist", projects.length, PROJ_ROW_H, (i) => projects[i].dir, (range) => {
            const out = [];
            for (let i = range.start; i < Math.min(projects.length, range.end); i++) {
              const p = projects[i], on = this.selectedProject === p.dir;
              out.push(h_flex().w_full().min_w(0).h(PROJ_ROW_H).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer()
                .when(on, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
                .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                .child(svg(CHROME("folder")).size(12).flex_none().text_color(p.isCurrent ? t.accent : t.dim))
                .child(div().flex_1().min_w(0).truncate().text_size(12).child(p.name))
                .when(p.liveCount > 0, (e) => e.child(div().flex_none().w(6).h(6).rounded(3).bg(t.ansi2)))
                .child(div().flex_none().text_size(10.5).text_color(t.dim).child(String(p.count))));
            }
            return out;
          }).track_scroll(this.projScroll).size_full().on_item_click((dir, cx) => {
            this.selectedProject = dir;
            this.planCache = null;
            this.scroll.scroll_to_item(0);
            cx.notify();
          })))
        .child(Scrollbar.vertical("sm-proj-vlist").viewport_from_layout().absolute().inset_0()));
  }

  detailPanel(t, s, liveMap, isThreePane, cx) {
    if (!s) {
      return v_flex().flex_none().w(DETAIL_W).h_full().min_h(0).border_l(1).border_color(t.border).items_center().justify_center().p(20).gap(6)
        .child(svg("mods/session-manager/sessions.svg").size(22).text_color(t.dim))
        .child(div().text_size(12.5).font_medium().text_color(t.muted).child("点击左侧任意会话查看详情"))
        .child(div().text_size(11).text_color(t.dim).child("可在详情中预览对话，并手动选择恢复到左侧哪个 Space"));
    }

    const meta = agentMeta(s.agent);
    const badgeColor = t[meta.colorKey] ?? t.muted;
    const isLive = liveMap.has(s.id);
    const isArch = Boolean(s.archived || s.hidden);
    const { name: projName, tidy } = projectLabel(s.directory, home());
    const detail = getDetailCached(s);
    const spaceItems = this.getSpacePickerItems(s.directory);
    const validTarget = this.targetSpaceId === "__NEW__" || spaceItems.some((x) => x.id === this.targetSpaceId);
    const selectedSpaceId = validTarget ? this.targetSpaceId : pickDefaultTargetSpaceId(spaceItems);
    const selectedSpace = selectedSpaceId === "__NEW__" ? null : spaceItems.find((x) => x.id === selectedSpaceId) || null;
    const sq = this.spaceQuery.trim().toLowerCase();
    const filteredSpaces = sq
      ? spaceItems.filter((sp) => sp.name.toLowerCase().includes(sq) || sp.groupName.toLowerCase().includes(sq) || sp.folder.toLowerCase().includes(sq))
      : spaceItems;

    const btn = (id, label, active, fn, danger = false) => h_flex().id(id).h(24).px(8).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
      .when(danger, (e) => e.bg(tint(t.ansi1, "1c")).text_color(t.ansi1).hover((h) => h.bg(tint(t.ansi1, "30"))))
      .when(!danger && active, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!danger && !active, (e) => e.bg(t.raised).text_color(t.muted).hover((h) => h.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { fn(cx); cx.notify(); })
      .child(label);

    const previewTurns = detail?.recentTurns?.length ? detail.recentTurns : [];
    const firstPrompt = detail?.firstPrompt || s.preview || "";

    const body = v_flex().w_full().min_w(0).p(12).gap(12)
      // Title & quick actions
      .child(v_flex().w_full().min_w(0).gap(6)
        .child(div().w_full().min_w(0).text_size(14).font_semibold().text_color(t.foreground).child(s.title || s.id))
        .child(h_flex().w_full().min_w(0).gap(5).flex_wrap()
          .child(btn("sm-d-ren", "改标题", false, (cx) => this.startRename(s, cx)))
          .child(btn("sm-d-pin", s.pinned ? "取消置顶" : "置顶", Boolean(s.pinned), (cx) => this.togglePin(s, cx)))
          .child(btn("sm-d-arch", isArch ? "取消归档" : "归档", isArch, (cx) => this.toggleArchive(s, cx)))
          .child(btn("sm-d-copy", "复制命令", false, (cx) => this.copyResumeCommand(s, cx)))
          .child(btn("sm-d-del", "删除", false, (cx) => this.requestDeleteItems([s], liveMap, cx), true))))
      // Inline rename / delete confirm inside detail
      .when(Boolean(this.renaming && sessionItemKey(this.renaming) === sessionItemKey(s)), (e) => e.child(h_flex().w_full().p(8).gap(6).items_center().rounded(7).bg(t.raised).border_1().border_color(t.accent)
        .child(Input.new(this.renameInput).flex_1().min_w(0).h(24).px(6).rounded(5).bg(t.background).border_1().border_color(t.accent).text_size(12).text_color(t.foreground))
        .child(btn("sm-d-ren-ok", "保存", true, (cx) => this.commitRename(cx)))
        .child(btn("sm-d-ren-no", "取消", false, () => { this.renaming = null; }))))
      .when(Boolean(this.confirmDelete), (e) => e.child(v_flex().w_full().p(9).gap(6).rounded(7).bg(tint(t.ansi1, "14")).border_1().border_color(tint(t.ansi1, "44"))
        .child(div().text_size(11.5).text_color(t.ansi1)
          .child(`确认删除 ${this.confirmDelete.items.length} 条会话？文件将移入本地回收站。`))
        .child(h_flex().gap(6)
          .child(h_flex().id("sm-d-del-ok").h(24).px(10).items_center().rounded(6).cursor_pointer().text_size(11).font_semibold().bg(t.ansi1).text_color(t.background)
            .on_click((_e, cx) => this.executeConfirmDelete(cx)).child("确认删除"))
          .child(btn("sm-d-del-no", "取消", false, () => { this.confirmDelete = null; })))))
      // Restore to Target Space card
      .child(v_flex().w_full().min_w(0).p(10).gap(8).rounded(8).bg(t.raised).border_1().border_color(t.border)
        .child(h_flex().w_full().items_center().gap(6)
          .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("恢复对话到指定 Space"))
          .child(div().flex_1())
          .child(div().text_size(10).text_color(t.dim).child(`${spaceItems.length} 个本地 Space`)))
        .when(isLive, (e) => e.child(h_flex().id("sm-d-jump").w_full().h(30).px(10).gap(6).items_center().justify_center().rounded(6).cursor_pointer()
          .bg(tint(t.ansi2, "20")).border_1().border_color(tint(t.ansi2, "55")).text_size(12).font_semibold().text_color(t.ansi2)
          .hover((h) => h.bg(tint(t.ansi2, "30")))
          .on_click((_e, cx) => this.openSession(s, cx, { forceNewTab: false }))
          .child("↗ 该会话正在运行中 · 立即跳转到标签页")))
        .when(spaceItems.length > 6, (e) => e.child(h_flex().w_full().h(24).px(7).gap(4).items_center().rounded(5).bg(t.background).border_1().border_color(t.border)
          .child(svg(CHROME("search")).size(11).flex_none().text_color(t.dim))
          .child(Input.new(this.spaceSearchInput).flex_1().min_w(0).text_size(11).text_color(t.foreground))))
        .child(div().id("sm-d-spaces").w_full().max_h(176).overflow_y_scrollbar()
          .child(v_flex().w_full().gap(2)
            .children(filteredSpaces.map((sp) => {
              const on = selectedSpaceId === sp.id;
              return h_flex().id(`sm-sp-${sp.id}`).w_full().min_w(0).h(28).px(7).gap(6).items_center().rounded(6).cursor_pointer()
                .when(on, (e) => e.bg(tint(t.accent, "20")).border_1().border_color(tint(t.accent, "55")))
                .when(!on, (e) => e.hover((h) => h.bg(t.hover)))
                .on_click((_e, cx) => { this.targetSpaceId = sp.id; cx.notify(); })
                .child(div().flex_none().w(12).h(12).flex().items_center().justify_center().rounded(6).border_1()
                  .border_color(on ? t.accent : t.border).bg(on ? t.accent : t.background)
                  .text_size(8).text_color(t.background).child(on ? "✓" : ""))
                .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(on ? t.foreground : t.muted).child(sp.name))
                .when(Boolean(sp.groupName), (e) => e.child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(t.background).text_size(9.5).text_color(t.dim).child(sp.groupName)))
                .when(sp.matchedDir, (e) => e.child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(tint(t.accent, "1e")).text_size(9.5).text_color(t.accent).child("同目录")))
                .when(sp.active, (e) => e.child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(tint(t.ansi2, "1c")).text_size(9.5).text_color(t.ansi2).child("当前")));
            }))
            .child(h_flex().id("sm-sp-new").w_full().min_w(0).h(28).px(7).gap(6).items_center().rounded(6).cursor_pointer()
              .when(selectedSpaceId === "__NEW__", (e) => e.bg(tint(t.accent, "20")).border_1().border_color(tint(t.accent, "55")))
              .when(selectedSpaceId !== "__NEW__", (e) => e.hover((h) => h.bg(t.hover)))
              .on_click((_e, cx) => { this.targetSpaceId = "__NEW__"; cx.notify(); })
              .child(div().flex_none().w(12).h(12).flex().items_center().justify_center().rounded(6).border_1()
                .border_color(selectedSpaceId === "__NEW__" ? t.accent : t.border).bg(selectedSpaceId === "__NEW__" ? t.accent : t.background)
                .text_size(8).text_color(t.background).child(selectedSpaceId === "__NEW__" ? "✓" : ""))
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child("+ 新建独立 Space")))))
        .child(div().w_full().min_w(0).truncate().text_size(10.5).text_color(t.dim)
          .child(selectedSpace
            ? `将在「${selectedSpace.name}」新建标签页 · 终端目录 ${tidy || projName}`
            : `将在新 Space 启动 · 终端目录 ${tidy || projName}`))
        .child(h_flex().id("sm-d-restore").w_full().h(32).px(12).gap(6).items_center().justify_center().rounded(6).cursor_pointer()
          .bg(t.accent).text_color(t.background).text_size(12).font_semibold()
          .hover((h) => h.bg(tint(t.accent, "dd")))
          .on_click((_e, cx) => this.openSession(s, cx, { targetSpaceId: selectedSpaceId, forceNewTab: true }))
          .child(selectedSpace ? `▶ 恢复对话到「${selectedSpace.name}」` : "▶ 在新 Space 恢复对话")))
      // Metadata block
      .child(v_flex().w_full().min_w(0).p(10).gap(5).rounded(8).bg(t.raised).border_1().border_color(t.border)
        .child(div().text_size(11).font_semibold().text_color(t.dim).child("会话元数据"))
        .child(h_flex().w_full().min_w(0).gap(8).text_size(11)
          .child(div().flex_none().w(52).text_color(t.dim).child("原目录"))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(s.directory || "(Unknown)")))
        .child(h_flex().w_full().min_w(0).gap(8).text_size(11)
          .child(div().flex_none().w(52).text_color(t.dim).child("更新"))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`${formatRelativeTime(s.timestamp)}${s.message_count > 0 ? ` · ${s.message_count} 条` : ""}${detail?.model ? ` · ${detail.model}` : ""}`)))
        .child(h_flex().w_full().min_w(0).gap(8).text_size(11)
          .child(div().flex_none().w(52).text_color(t.dim).child("会话 ID"))
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(s.id))))
      // Conversation preview block
      .child(v_flex().w_full().min_w(0).gap(6)
        .child(h_flex().w_full().items_center().gap(6)
          .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("对话内容预览"))
          .when(this.detailLoading, (e) => e.child(div().text_size(10).text_color(t.dim).child("加载中…")))
          .when(!this.detailLoading && detail?.elapsedMs != null, (e) => e.child(div().text_size(10).text_color(t.dim).child(`${detail.elapsedMs}ms`))))
        .when(Boolean(firstPrompt) && !previewTurns.some((x) => x.role === "user" && x.text === firstPrompt), (e) => e.child(v_flex().w_full().min_w(0).p(8).gap(3).rounded(7).bg(tint(t.accent, "0e")).border_1().border_color(tint(t.accent, "30"))
          .child(div().text_size(10).font_semibold().text_color(t.accent).child("首条提问"))
          .child(div().w_full().min_w(0).text_size(11.5).text_color(t.foreground).child(firstPrompt))))
        .when(previewTurns.length > 0, (e) => e.child(v_flex().w_full().min_w(0).gap(6)
          .children(previewTurns.map((turn, idx) => {
            const isUser = turn.role === "user";
            return v_flex().id(`sm-turn-${idx}`).w_full().min_w(0).p(8).gap(3).rounded(7)
              .bg(isUser ? tint(t.accent, "0c") : t.raised)
              .border_1().border_color(isUser ? tint(t.accent, "2a") : t.border)
              .child(div().text_size(10).font_semibold().text_color(isUser ? t.accent : t.muted).child(isUser ? "你" : meta.label))
              .child(div().w_full().min_w(0).text_size(11.5).text_color(t.foreground).child(turn.text));
          }))))
        .when(!previewTurns.length && !firstPrompt && !this.detailLoading, (e) => e.child(div().p(10).rounded(7).bg(t.raised).text_size(11).text_color(t.dim).child("暂无可预览的文本记录"))));

    return v_flex().when(isThreePane, (e) => e.flex_none().w(DETAIL_W).border_l(1).border_color(t.border))
      .when(!isThreePane, (e) => e.flex_1().min_w(0))
      .h_full().min_h(0).overflow_hidden().bg(t.background)
      .child(h_flex().flex_none().h(34).px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .when(!isThreePane, (e) => e.child(h_flex().id("sm-d-back").h(22).px(7).gap(3).flex_none().items_center().rounded(5).cursor_pointer().bg(t.raised).text_size(11).font_medium().text_color(t.foreground)
          .hover((h) => h.bg(t.hover))
          .on_click((_e, cx) => { this.detailKey = null; this.confirmDelete = null; this.renaming = null; cx.notify(); })
          .child("← 返回列表")))
        .child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(tint(badgeColor, "20")).text_size(10).font_medium().text_color(badgeColor).child(meta.badge))
        .when(isLive, (e) => e.child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(tint(t.ansi2, "20")).text_size(10).text_color(t.ansi2).child("运行中")))
        .when(!isLive && s.parked, (e) => e.child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(tint(t.blocked, "20")).text_size(10).text_color(t.blocked).child("已停靠")))
        .when(isArch, (e) => e.child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child("已归档")))
        .child(div().flex_1())
        .when(isThreePane, (e) => e.child(div().id("sm-d-close").px(5).py(2).rounded(4).cursor_pointer().text_size(11).text_color(t.dim).hover((h) => h.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.detailKey = null; cx.notify(); }).child("✕"))))
      .child(div().id(`sm-d-scroll-${sessionItemKey(s)}`).flex_1().min_w(0).min_h(0).overflow_y_scrollbar().child(body));
  }

  render(cx) {
    const t = theme();
    const zoom = Number(settings()?.zoom) || 1;
    const wide = (this.size?.width ?? 0) / zoom;
    const isWide = wide >= WIDE_MIN;
    const isThreePane = wide >= WIDE_3PANE_MIN;
    const { plan, liveMap, projectDir } = this.getPlan(isWide);
    const { rows, stats, agentFacets } = plan;
    const isViewingArchived = (isWide && this.selectedProject === "__ARCHIVED__") || (!isWide && this.scope === "archived");
    const selectedCount = this.selectedKeys.size;
    const detailSession = this.detailKey ? (this.sessionsByKey.get(this.detailKey) ?? null) : null;
    const showStackedDetail = !isThreePane && !this.batchMode && Boolean(detailSession);

    const pill = (id, label, active, fn, count = null) => h_flex().id(id).h(22).px(7).gap(3).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
      .when(active, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!active, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { fn(cx); cx.notify(); })
      .child(label)
      .when(count !== null, (e) => e.child(div().text_size(9.5).text_color(t.dim).child(String(count))));

    const header = h_flex().flex_none().h(36).px(12).gap(6).items_center().border_b(1).border_color(t.border)
      .child(svg("mods/session-manager/sessions.svg").size(14).flex_none().text_color(t.accent))
      .child(div().font_semibold().text_size(13).child("会话管理"))
      .child(div().flex_none().px(6).h(18).flex().items_center().rounded(9).bg(t.raised).text_size(10.5).text_color(t.muted).child(`${stats.filteredTotal}/${stats.total}`))
      .when(stats.liveTotal > 0, (e) => e.child(h_flex().flex_none().px(6).h(18).gap(4).items_center().rounded(9).bg(tint(t.ansi2, "1a")).text_size(10.5).text_color(t.ansi2)
        .child(div().w(6).h(6).rounded(3).bg(t.ansi2)).child(`${stats.liveTotal} 运行中`)))
      .child(div().flex_1())
      .child(h_flex().id("sm-batch-toggle").h(24).px(7).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
        .when(this.batchMode, (e) => e.bg(tint(t.accent, "22")).text_color(t.accent).font_medium())
        .when(!this.batchMode, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .tooltip("开启/关闭批量处理模式（批量归档 / 删除会话）")
        .on_click((_e, cx) => {
          this.batchMode = !this.batchMode;
          this.activeMenuSession = null;
          this.confirmDelete = null;
          if (!this.batchMode) this.selectedKeys.clear();
          cx.notify();
        })
        .child(this.batchMode ? `☑ 批量 (${selectedCount})` : "☐ 批量"))
      .child(h_flex().id("sm-refresh").h(24).px(6).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("立即重新扫描全部 Agent CLI 会话")
        .on_click((_e, cx) => this.ensureLoaded(cx, { force: true }))
        .child(this.syncing ? svg(CHROME("spinner")).size(12).spin(900) : div().child("↻"))
        .child(this.syncing ? "同步中" : "刷新"))
      .when(!this.standalone, (e) => e.child(h_flex().id("sm-open-tab").h(24).px(7).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("在宽屏独立标签页打开（Orca 双栏模式）")
        .on_click(() => run("tabs-names.open-sessions-tab"))
        .child("↗ 宽屏")));

    const mainRowW = isWide ? Math.max(300, wide - LEFT_W - 8) : Math.max(240, wide - 8);

    const mainCol = v_flex().flex_1().h_full().min_w(0).min_h(0).overflow_hidden()
      // Narrow mode scope switcher (当前项目 = strictly current workspace; 全部项目 = all; 已归档 = archived)
      .when(!isWide, (e) => e.child(h_flex().flex_none().px(8).py(5).gap(3).border_b(1).border_color(t.border)
        .child(pill("sm-sc-proj", "当前项目", this.scope === "project", () => this.setScope("project"), stats.projectTotal))
        .child(pill("sm-sc-all", "全部项目", this.scope === "all", () => this.setScope("all"), stats.total))
        .child(pill("sm-sc-arch", "已归档", this.scope === "archived", () => this.setScope("archived"), stats.archivedTotal ?? 0))))
      // Search bar
      .child(h_flex().flex_none().h(34).px(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(h_flex().flex_1().min_w(0).h(24).px(8).gap(4).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
          .child(svg(CHROME("search")).size(12).flex_none().text_color(t.dim))
          .child(Input.new(this.input).flex_1().min_w(0).text_size(12).text_color(t.foreground))
          .when(Boolean(this.query), (x) => x.child(div().id("sm-q-clear").flex_none().px(3).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => { this.input.set_value(""); this.query = ""; this.planCache = null; cx.notify(); }).child("✕"))))
        .child(pill("sm-f-live", "仅运行中", this.onlyLive, () => { this.onlyLive = !this.onlyLive; this.planCache = null; }))
        .child(pill("sm-f-sub", this.showSubagents ? "含子代理" : "子代理", this.showSubagents, () => { this.showSubagents = !this.showSubagents; this.planCache = null; this.scroll.scroll_to_item(0); }, stats.subagentTotal)))
      // Dynamic Agent CLI filter bar (fixed height so Taffy never starves v_virtual_list below)
      .child(h_flex().flex_none().h(30).px(8).gap(3).items_center().overflow_hidden().border_b(1).border_color(t.border)
        .child(pill("sm-ag-all", "全部 CLI", !this.agentFilter, () => { this.agentFilter = null; this.planCache = null; }))
        .children(agentFacets.map((a) => pill(`sm-ag-${a.id}`, a.badge, this.agentFilter === a.id, () => {
          this.agentFilter = this.agentFilter === a.id ? null : a.id;
          this.planCache = null;
          this.scroll.scroll_to_item(0);
        }, a.count))))
      // Batch operations toolbar
      .when(this.batchMode, (e) => e.child(h_flex().flex_none().px(10).py(5).gap(5).items_center().bg(tint(t.accent, "10")).border_b(1).border_color(tint(t.accent, "44"))
        .child(div().flex_none().text_size(11).font_semibold().text_color(t.accent).child(`已选 ${selectedCount} 条`))
        .child(pill("sm-b-all", "全选当前", false, () => {
          for (const k of collectVisibleSessionKeys(rows)) this.selectedKeys.add(k);
        }))
        .when(selectedCount > 0, (x) => x
          .child(pill("sm-b-clear", "清空", false, () => { this.selectedKeys.clear(); this.confirmDelete = null; }))
          .child(pill("sm-b-arch", isViewingArchived ? `取消归档 (${selectedCount})` : `归档 (${selectedCount})`, false, (cx) => this.runBatchArchive(!isViewingArchived, cx)))
          .child(h_flex().id("sm-b-del").h(22).px(7).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).bg(tint(t.ansi1, "20")).text_color(t.ansi1).font_medium()
            .hover((s) => s.bg(tint(t.ansi1, "32")))
            .on_click((_e, cx) => {
              const items = this.sessions.filter((s) => this.selectedKeys.has(sessionItemKey(s)));
              this.requestDeleteItems(items, liveMap, cx);
            }).child(`删除 (${selectedCount})`)))
        .child(div().flex_1())
        .child(pill("sm-b-exit", "完成", false, () => { this.batchMode = false; this.selectedKeys.clear(); this.confirmDelete = null; }))))
      // Single-session action bar (opened by clicking ⋯ or right-clicking a row)
      .when(!this.batchMode && Boolean(this.activeMenuSession), (e) => {
        const s = this.activeMenuSession;
        const isArch = Boolean(s.archived || s.hidden);
        return e.child(h_flex().flex_none().px(10).py(5).gap(5).items_center().bg(t.raised).border_b(1).border_color(t.border)
          .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(t.foreground).child(s.title || s.id))
          .child(pill("sm-act-open", "打开", false, (cx) => { this.activeMenuSession = null; this.openSession(s, cx); }))
          .child(pill("sm-act-ren", "改标题", false, (cx) => this.startRename(s, cx)))
          .child(pill("sm-act-pin", s.pinned ? "取消置顶" : "置顶", Boolean(s.pinned), (cx) => this.togglePin(s, cx)))
          .child(pill("sm-act-arch", isArch ? "取消归档" : "归档", isArch, (cx) => this.toggleArchive(s, cx)))
          .child(h_flex().id("sm-act-del").h(22).px(7).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).bg(tint(t.ansi1, "1e")).text_color(t.ansi1)
            .hover((s2) => s2.bg(tint(t.ansi1, "32")))
            .on_click((_e, cx) => this.requestDeleteItems([s], liveMap, cx)).child("删除"))
          .child(pill("sm-act-x", "✕", false, () => { this.activeMenuSession = null; })));
      })
      // Inline delete confirmation bar
      .when(Boolean(this.confirmDelete), (e) => e.child(h_flex().flex_none().px(10).py(6).gap(6).items_center().bg(tint(t.ansi1, "16")).border_b(1).border_color(tint(t.ansi1, "55"))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.ansi1)
          .child(`确认删除 ${this.confirmDelete.items.length} 条会话？${this.confirmDelete.skippedLiveCount ? `（自动跳过 ${this.confirmDelete.skippedLiveCount} 条运行中）` : ""}文件将移入本地回收站。`))
        .child(h_flex().id("sm-del-ok").h(22).px(8).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).font_semibold().bg(t.ansi1).text_color(t.background)
          .on_click((_e, cx) => this.executeConfirmDelete(cx)).child("确认删除"))
        .child(pill("sm-del-no", "取消", false, () => { this.confirmDelete = null; }))))
      // Inline rename bar when active
      .when(Boolean(this.renaming), (e) => e.child(h_flex().flex_none().px(10).py(6).gap(6).items_center().bg(t.raised).border_b(1).border_color(t.accent)
        .child(div().flex_none().text_size(11).text_color(t.muted).child("修改标题:"))
        .child(Input.new(this.renameInput).flex_1().min_w(0).h(24).px(6).rounded(5).bg(t.background).border_1().border_color(t.accent).text_size(12).text_color(t.foreground))
        .child(pill("sm-ren-ok", "保存", true, (cx) => this.commitRename(cx)))
        .child(pill("sm-ren-no", "取消", false, () => { this.renaming = null; }))))
      // Session virtual list
      .child(this.error && !this.sessions.length
        ? div().flex_1().p(14).text_size(12).text_color(t.ansi1).child(this.error)
        : rows.length === 0
          ? div().flex_1().p(14).text_size(12).text_color(t.dim).child(this.syncing ? "正在加载全部 Agent CLI 会话…" : "当前筛选条件下没有会话")
          : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
            .on_mouse_down("left", (e) => {
              this.hitMenuBadge = !this.batchMode && isRowMenuBadgeHit(e?.bounds?.width, e?.local_position?.x, settings()?.zoom);
            })
            .child(div().absolute().inset_0()
              .child(v_virtual_list("sm-vlist", rows.length, ROW_H, (i) => rows[i].key, (range) => {
                const out = [];
                for (let i = range.start; i < Math.min(rows.length, range.end); i++) {
                  out.push(this.sessionRow(t, rows[i]));
                }
                return out;
              }).track_scroll(this.scroll).size_full()
                .on_item_click((key, cx) => {
                  const hitMenu = this.hitMenuBadge;
                  this.hitMenuBadge = false;
                  const row = rows.find((r) => r.key === key);
                  if (!row) return;
                  if (row.type === "project") { this.toggleFold(row.foldKey); cx.notify(); return; }
                  if (row.type !== "session") return;
                  if (this.batchMode) {
                    this.selectedKeys = toggleBatchKey(this.selectedKeys, sessionItemKey(row.session));
                    cx.notify();
                  } else if (hitMenu) {
                    const same = this.activeMenuSession && sessionItemKey(this.activeMenuSession) === sessionItemKey(row.session);
                    this.activeMenuSession = same ? null : row.session;
                    cx.notify();
                  } else {
                    // Single click opens Session Detail (anti-misclick + manual Space picker)
                    this.selectDetailSession(row.session, rows, cx);
                  }
                })
                .on_item_secondary_click((key, _e, cx) => {
                  const row = rows.find((r) => r.key === key);
                  if (row?.type === "session") {
                    this.batchMode = false;
                    this.activeMenuSession = row.session;
                    cx.notify();
                  }
                })))
            .child(Scrollbar.vertical("sm-vlist").viewport_from_layout().absolute().inset_0()));

    return v_flex().id("session-manager").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(12.5)
      .track_focus(this.handle)
      .on_size_change((size, cx) => {
        if (this.size?.width === size.width && this.size?.height === size.height) return;
        this.size = size;
        cx.notify();
      })
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.renaming) { this.renaming = null; cx.stop_propagation(); cx.notify(); }
          else if (this.confirmDelete) { this.confirmDelete = null; cx.stop_propagation(); cx.notify(); }
          else if (this.detailKey) { this.detailKey = null; cx.stop_propagation(); cx.notify(); }
        }
      })
      .child(header)
      .child(isThreePane
        ? h_flex().flex_1().w_full().min_w(0).min_h(0).items_stretch()
          .child(this.projectSidebar(t, plan, projectDir))
          .child(mainCol)
          .child(this.detailPanel(t, detailSession, liveMap, true, cx))
        : isWide
          ? h_flex().flex_1().w_full().min_w(0).min_h(0).items_stretch()
            .child(this.projectSidebar(t, plan, projectDir))
            .child(showStackedDetail ? this.detailPanel(t, detailSession, liveMap, false, cx) : mainCol)
          : (showStackedDetail ? this.detailPanel(t, detailSession, liveMap, false, cx) : mainCol));
  }
}
