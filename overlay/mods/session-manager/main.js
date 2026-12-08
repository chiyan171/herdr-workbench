// Orca-style Unified Agent CLI Session Manager for Herdr Desktop.
// - Loads ALL supported CLI sessions (Antigravity, Claude, Codex, OpenCode, Pi, Gemini, etc.) via SWR cache.
// - Adaptive UI: docked right panel (Current Project / All / By Project) AND wide standalone 2-pane tab.
// - Single click jumps to live Herdr tab or opens a new shell-wrapped zsh tab resuming the CLI session.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import {
  appHome, checking, exec, focused, home, nextCommand, notify, panes, props, run, settings, spaces, terminals, theme,
} from "herdr";
import { readFile } from "fs/promises";
import {
  agentMeta, buildShellResumeArgv, buildSessionRows, buildProjectFacets, detectLiveSessionIds, formatRelativeTime,
  normalizeDir, prepareSessions, projectLabel, shellJoin,
} from "./core.js";

const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;
const CACHE_KEY = "__herdrSessionManagerCache";
const SWR_COOLDOWN_MS = 15000;
const ROW_H = 52;
const PROJ_ROW_H = 30;
const WIDE_MIN = 760;
const LEFT_W = 272;
const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };

const cacheState = (globalThis[CACHE_KEY] ??= { sessions: [], ts: 0, source: "", inFlight: null, diskLoaded: false });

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

function spaceForDir(dir) {
  const target = normalizeDir(dir);
  let best = null;
  for (const sp of spaces() ?? []) {
    if (sp.machine || !sp.folder) continue;
    const f = normalizeDir(sp.folder);
    if (target === f || target.startsWith(f + "/")) {
      if (!best || f.length > normalizeDir(best.folder).length) best = sp;
    }
  }
  return best;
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
    this.knownIdSet = new Set(this.prepared.map((s) => s.id));
    this.lastTermFp = "";
    this.liveCache = { fp: "", map: new Map(), key: "" };
    this.projFacetsCache = null;
    this.syncing = false;
    this.error = null;
    this.rev = 0;

    this.scope = localStorage.getItem("sm.scope") || "project"; // "project" | "all"
    if (this.scope !== "project" && this.scope !== "all") this.scope = "project";
    this.selectedProject = "__CURRENT__";
    this.agentFilter = null;
    this.onlyLive = false;
    this.onlyPinned = false;
    this.showSubagents = false;
    this.includeHidden = false;
    this.openingGuard = new Map();
    this.query = "";
    this.projQuery = "";
    this.hotKey = null;
    this.renaming = null; // { session }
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
    this.prepared = prepareSessions(this.sessions, this.parkedDb, home());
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

  async openSession(session, cx) {
    if (!session) return;
    const guardKey = `${session.agent}:${session.id}`;
    const lastOpen = this.openingGuard.get(guardKey) || 0;
    if (Date.now() - lastOpen < 1500) return;
    this.openingGuard.set(guardKey, Date.now());

    const liveMap = detectLiveSessionIds(terminals() ?? [], [session.id]);
    const liveTerm = liveMap.get(session.id);
    if (liveTerm) {
      jumpToTerminal(liveTerm);
      return;
    }
    const name = (session.title || agentMeta(session.agent).label).slice(0, 44);
    // Fallback: if a tab in the target space already matches this exact session title, focus it instead of opening duplicates
    const dir = normalizeDir(session.directory) || home();
    const sp = spaceForDir(dir);
    const existingTab = (sp?.tabs ?? []).find((tb) => tb.name === name);
    if (existingTab) {
      if (sp) run("space.select", { id: sp.id });
      run("tab.select", { id: existingTab.id });
      return;
    }
    const exists = await exec("test", ["-d", dir], { timeout: 3000 }).then((r) => r.code === 0, () => false);
    if (!exists) {
      notify({ title: "目录不存在", body: `${dir} 已被移除，无法恢复该会话。`, level: "warning" });
      return;
    }
    const argv = buildShellResumeArgv(session.resume_command);
    if (!argv.length) {
      notify({ title: "无法恢复会话", body: "该会话缺少可用的恢复命令。", level: "error" });
      return;
    }
    if (sp) {
      run("space.select", { id: sp.id });
      run("tab.new", { space: sp.id, folder: dir, argv, name });
    } else {
      const curSp = (spaces() ?? []).find((s) => s.active && !s.machine);
      if (curSp) run("tab.new", { space: curSp.id, folder: dir, argv, name });
      else run("space.new", { folder: dir, argv, tab: name });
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

  togglePin(s, cx) {
    const cmd = s.pinned ? "unpin" : "pin";
    cx.spawn(async (cx) => {
      await this.runHbAction([cmd, `${s.agent}:${s.id}`], () => {
        s.pinned = !s.pinned;
      }, cx);
    });
  }

  toggleHide(s, cx) {
    const cmd = s.hidden ? "unhide" : "hide";
    cx.spawn(async (cx) => {
      await this.runHbAction([cmd, `${s.agent}:${s.id}`], () => {
        if (!this.includeHidden) {
          this.sessions = this.sessions.filter((x) => !(x.id === s.id && x.agent === s.agent));
          cacheState.sessions = this.sessions;
        } else {
          s.hidden = !s.hidden;
        }
      }, cx);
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
      await this.runHbAction(["rename", `${s.agent}:${s.id}`, next], () => {
        s.title = next || s.original_title || s.id;
      }, cx);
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

    return h_flex().w_full().min_w(0).overflow_hidden().h(ROW_H).flex_none()
      .pl(row.indent ? 20 : 8).pr(8).gap(8).items_center().rounded(7).cursor_pointer()
      .when(row.live, (e) => e.bg(tint(t.ansi2, "10")))
      .hover((x) => x.bg(t.hover))
      .child(v_flex().flex_1().min_w(0).gap(3)
        // Line 1: status dot + agent badge + title + time
        .child(h_flex().w_full().min_w(0).gap(5).items_center()
          .when(row.live, (e) => e.child(div().flex_none().w(7).h(7).rounded(4).bg(t.ansi2)))
          .when(!row.live && s.parked, (e) => e.child(div().flex_none().w(6).h(6).rounded(3).bg(t.blocked)))
          .when(Boolean(s.pinned), (e) => e.child(div().flex_none().text_size(10.5).text_color(t.accent).child("★")))
          .child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(tint(badgeColor, "20")).text_size(10).font_medium().text_color(badgeColor).child(meta.badge))
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(s.title || s.id))
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(formatRelativeTime(s.timestamp))))
        // Line 2: project + msg count + quick actions
        .child(h_flex().w_full().min_w(0).gap(6).items_center()
          .child(div().flex_shrink(1).min_w(0).truncate().text_size(10.5).text_color(t.muted).child(projName))
          .when(Boolean(tidy && tidy !== projName), (e) => e.child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(tidy)))
          .when(!tidy || tidy === projName, (e) => e.child(div().flex_1()))
          .when(s.message_count > 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.dim).child(`${s.message_count} 条`)))));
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
        .child(bucketRow("__PINNED__", "已置顶", stats.pinnedTotal, t.blocked)))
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

  render(cx) {
    const t = theme();
    const zoom = Number(settings()?.zoom) || 1;
    const wide = (this.size?.width ?? 0) / zoom;
    const isWide = wide >= WIDE_MIN;
    const { plan, projectDir } = this.getPlan(isWide);
    const { rows, stats, agentFacets } = plan;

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
      .child(h_flex().id("sm-refresh").h(24).px(6).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("立即重新扫描全部 Agent CLI 会话")
        .on_click((_e, cx) => this.ensureLoaded(cx, { force: true }))
        .child(this.syncing ? svg(CHROME("spinner")).size(12).spin(900) : div().child("↻"))
        .child(this.syncing ? "同步中" : "刷新"))
      .when(!this.standalone, (e) => e.child(h_flex().id("sm-open-tab").h(24).px(7).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("在宽屏独立标签页打开（Orca 双栏模式）")
        .on_click(() => run("tabs-names.open-sessions-tab"))
        .child("↗ 宽屏")));

    const mainRowW = isWide ? Math.max(300, wide - LEFT_W - 8) : Math.max(240, wide - 8);

    const mainCol = v_flex().flex_1().h_full().min_w(0).min_h(0).overflow_hidden()
      // Narrow mode scope switcher (当前项目 = strictly current workspace; 全部项目 = all)
      .when(!isWide, (e) => e.child(h_flex().flex_none().px(8).py(5).gap(3).border_b(1).border_color(t.border)
        .child(pill("sm-sc-proj", "当前项目", this.scope === "project", () => this.setScope("project"), stats.projectTotal))
        .child(pill("sm-sc-all", "全部项目", this.scope === "all", () => this.setScope("all"), stats.total))))
      // Search bar
      .child(h_flex().flex_none().h(34).px(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(h_flex().flex_1().min_w(0).h(24).px(8).gap(4).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
          .child(svg(CHROME("search")).size(12).flex_none().text_color(t.dim))
          .child(Input.new(this.input).flex_1().min_w(0).text_size(12).text_color(t.foreground))
          .when(Boolean(this.query), (x) => x.child(div().id("sm-q-clear").flex_none().px(3).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => { this.input.set_value(""); this.query = ""; this.planCache = null; cx.notify(); }).child("✕"))))
        .child(pill("sm-f-live", "仅运行中", this.onlyLive, () => { this.onlyLive = !this.onlyLive; this.planCache = null; }))
        .child(pill("sm-f-sub", this.showSubagents ? "含子代理" : "子代理", this.showSubagents, () => { this.showSubagents = !this.showSubagents; this.planCache = null; this.scroll.scroll_to_item(0); }, stats.subagentTotal))
        .child(pill("sm-f-hid", this.includeHidden ? "含隐藏" : "隐藏", this.includeHidden, (cx) => { this.includeHidden = !this.includeHidden; this.ensureLoaded(cx, { force: true }); })))
      // Dynamic Agent CLI filter bar (fixed height so Taffy never starves v_virtual_list below)
      .child(h_flex().flex_none().h(30).px(8).gap(3).items_center().overflow_hidden().border_b(1).border_color(t.border)
        .child(pill("sm-ag-all", "全部 CLI", !this.agentFilter, () => { this.agentFilter = null; this.planCache = null; }))
        .children(agentFacets.map((a) => pill(`sm-ag-${a.id}`, a.badge, this.agentFilter === a.id, () => {
          this.agentFilter = this.agentFilter === a.id ? null : a.id;
          this.planCache = null;
          this.scroll.scroll_to_item(0);
        }, a.count))))
      // Inline rename bar when active
      .when(Boolean(this.renaming), (e) => e.child(h_flex().flex_none().px(10).py(6).gap(6).items_center().bg(t.raised).border_b(1).border_color(t.accent)
        .child(div().flex_none().text_size(11).text_color(t.muted).child("重命名:"))
        .child(Input.new(this.renameInput).flex_1().min_w(0).h(24).px(6).rounded(5).bg(t.background).border_1().border_color(t.accent).text_size(12).text_color(t.foreground))
        .child(pill("sm-ren-ok", "保存", true, (cx) => this.commitRename(cx)))
        .child(pill("sm-ren-no", "取消", false, () => { this.renaming = null; }))))
      // Session virtual list
      .child(this.error && !this.sessions.length
        ? div().flex_1().p(14).text_size(12).text_color(t.ansi1).child(this.error)
        : rows.length === 0
          ? div().flex_1().p(14).text_size(12).text_color(t.dim).child(this.syncing ? "正在加载全部 Agent CLI 会话…" : "当前筛选条件下没有会话")
          : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
            .child(div().absolute().inset_0()
              .child(v_virtual_list("sm-vlist", rows.length, ROW_H, (i) => rows[i].key, (range) => {
                const out = [];
                for (let i = range.start; i < Math.min(rows.length, range.end); i++) {
                  out.push(this.sessionRow(t, rows[i]));
                }
                return out;
              }).track_scroll(this.scroll).size_full().on_item_click((key, cx) => {
                const row = rows.find((r) => r.key === key);
                if (!row) return;
                if (row.type === "project") { this.toggleFold(row.foldKey); cx.notify(); }
                else if (row.type === "session") this.openSession(row.session, cx);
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
        if (e.key === "escape" && this.renaming) { this.renaming = null; cx.stop_propagation(); cx.notify(); }
      })
      .child(header)
      .child(isWide
        ? h_flex().flex_1().w_full().min_w(0).min_h(0).items_stretch()
          .child(this.projectSidebar(t, plan, projectDir))
          .child(mainCol)
        : mainCol);
  }
}
