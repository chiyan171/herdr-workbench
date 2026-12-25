// Herdr Scheduled Tasks (Orca + Claude-style Single-Session Scheduler).
// - Persistent single-session execution across Claude, Antigravity (agy), Codex, OpenCode, Pi, and Shell.
// - Non-contiguous time windows, multi-times, non-contiguous weekdays/month-days, intervals, one-shot, cron.
// - Live Next 5 Runs preview, run history, one-click open bound session, and macOS LaunchAgent toggle.

import { View, div, svg } from "gpui-kit";
import {
  v_flex, h_flex, Input, InputState, Textarea, TextareaState,
  v_virtual_list, VirtualListScrollHandle,
} from "gpui-base";
import {
  appHome, checking, exec, focused, home, nextCommand, notify, openOverlay, panes, props, run, setShared, settings, shared, spaces, terminals, theme, watchFolder, window as app,
} from "herdr";
import { readdir, readFile, unlink } from "fs/promises";
import {
  AGENT_OPTIONS, REASONING_LEVELS, RUN_STATUS, SCHEDULE_PRESETS, SESSION_MODES, WEEKDAY_LABELS,
  agentInfo, buildInteractiveResumeArgv, computeNextRuns, describeSchedule,
  formatCountdown, formatRunTime, parseDaysOfMonthText, parseOnceTimestamp,
  parseTimesText, parseWindowsText, permissionNote, validateSchedule,
} from "./schedule-engine.js";
import {
  AGENT_LABELS, buildModelCatalog, detectSessionAgent, findMatchingWriter,
  probeLocalModelEnv, schedulerAgentToTool, toolToSchedulerAgent,
} from "./models.js";
import ModelMenu, { MODEL_PICK_KEY, modelMenuHeight } from "./model-menu.js";
import { formSaved, keepDraft, leaveForm, leaveKey, leaveQuestion, openKept } from "./leave-guard.js";
import { daemonBaseUrl, daemonFetch, findNodeBin, isWinPlatform, normSlash, pathBase } from "./platform-runtime.js";
import { scrollLane } from "./scroll-lane.js";

const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;
const SCHED_AI_TOOLS = new Set(["claude", "codex", "agy", "pi", "opencode"]);
const DRAFTS_KEY = "scheduler.drafts"; // texts of editors that were closed unsaved (leave-guard.js)
const WIDE_MIN = 760;
const LEFT_W = 376;
const CARD_H = 88;
const RUN_ROW_H = 66;
const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };
const schedCache = (globalThis[Symbol.for("scheduler.cache.v1")] ??= { jobs: [], launchAgent: { supported: false, installed: false, loaded: false }, loaded: false, sizeByMode: { wide: 0, narrow: 0 } });
if (!schedCache.sizeByMode) schedCache.sizeByMode = { wide: 0, narrow: 0 };

const dataRoot = () => `${appHome()}/data/scheduler`;
const stateFile = () => `${dataRoot()}/daemon.json`;
const daemonScript = () => `${appHome()}/mods/scheduler/scheduler-daemon.mjs`;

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

function shouldRetryDaemonError(e) {
  const code = e?.httpStatus;
  const msg = String(e?.message ?? e ?? "");
  if (/host task limit|timeout|timed out|abort/i.test(msg)) return false;
  return !code || code === 401;
}

const schedRpcOpts = (sleepFn, timeoutMs) => ({ timeoutMs, sleepFn, exec, home: home(), appHome: appHome(), platform: app()?.platform });
async function readLiveDaemon(sleepFn = null) {
  try {
    const st = JSON.parse(await readFile(stateFile(), "utf8"));
    if (st?.v !== 1 || !st.port || !st.token) return null;
    const r = await daemonFetch(st, "/health", {
      headers: { "x-sched-token": st.token },
    }, schedRpcOpts(sleepFn, 3000));
    return r.ok ? st : null;
  } catch { return null; }
}

let daemonBoot = null;
let daemonBootFailAt = 0;
async function ensureDaemon(sleepFn) {
  const live = await readLiveDaemon(sleepFn);
  if (live) { daemonBootFailAt = 0; return live; }
  if (Math.abs(Date.now() - daemonBootFailAt) < 3000) throw new Error("scheduler-daemon 启动冷却中，请稍候");
  if (!daemonBoot) {
    daemonBoot = (async () => {
      const node = await findNode();
      if (!node) throw new Error("未找到 Node.js，无法启动定时任务守护进程");
      if (isWinPlatform(app()?.platform)) {
        const boot = await exec(node, [daemonScript(), stateFile(), dataRoot(), "--detach"], { timeout: 5000 });
        if (boot.code !== 0) throw new Error(boot.stderr || "Scheduler launch failed");
      } else await exec(
        "sh",
        ["-c", 'mkdir -p "$4"; nohup "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 &', "sched-boot", node, daemonScript(), stateFile(), dataRoot()],
        { timeout: 5000 },
      );
      // On a busy or cold computer Node alone takes seconds.
      for (const end = Date.now() + 20000; Date.now() < end; ) {
        const ok = await readLiveDaemon(sleepFn);
        if (ok) { daemonBootFailAt = 0; return ok; }
        try { await sleepFn(80); } catch { break; }
      }
      daemonBootFailAt = Date.now();
      const err = new Error("scheduler-daemon 启动超时");
      err.bootFailed = true;
      throw err;
    })().finally(() => { daemonBoot = null; });
  }
  return daemonBoot;
}

async function daemonReq(method, ep, payload, retry = true, sleepFn = null) {
  const st = await ensureDaemon(sleepFn);
  try {
    const init = {
      method,
      headers: { "x-sched-token": st.token },
    };
    if (method === "POST") {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(payload ?? {});
    }
    const r = await daemonFetch(st, ep, init, schedRpcOpts(sleepFn, 5000));
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(d?.error || `HTTP ${r.status}`);
      err.httpStatus = r.status;
      throw err;
    }
    return d;
  } catch (e) {
    // One that changes something may have arrived, although no answer came: it is not sent again.
    if (method === "POST" && !e?.httpStatus) throw new Error(`没有收到定时后台的回应，可能已经执行。请先看列表里的状态，再决定要不要重试（${e?.message ?? e}）`);
    if (retry && !e?.bootFailed && shouldRetryDaemonError(e)) {
      if (e?.httpStatus === 401) await unlink(stateFile()).catch(() => {});
      return daemonReq(method, ep, payload, false, sleepFn);
    }
    throw e;
  }
}

function normalizeDir(p) {
  const s = normSlash(String(p ?? "").trim()), clean = s.replace(/\/+$/, "");
  return s && /^([a-zA-Z]:)?$/.test(clean) ? `${clean}/` : clean;
}

/** Is `dir` this folder or in it? Both from normalizeDir: only a root ends with a slash. */
const inFolder = (dir, folder) => dir === folder || dir.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

function baseName(p) {
  const clean = normalizeDir(p);
  if (!clean) return "~";
  return pathBase(clean) || clean;
}

function activeSpaceFolder() {
  const sp = (spaces() ?? []).find((s) => s.active);
  if (sp && !sp.machine && sp.folder) return sp.folder;
  const f = focused();
  return f?.cwd || "";
}

function spaceForDir(dir) {
  const target = normalizeDir(dir);
  let best = null;
  for (const sp of spaces() ?? []) {
    if (sp.machine || !sp.folder) continue;
    const f = normalizeDir(sp.folder);
    if (inFolder(target, f)) {
      if (!best || f.length > normalizeDir(best.folder).length) best = sp;
    }
  }
  return best;
}

function findLiveTerminalForJob(job) {
  const terms = terminals() ?? [];
  for (const tm of terms) {
    if (job.liveTerminal && (tm.address === job.liveTerminal || tm.id === job.liveTerminal)) return tm;
    if (job.sessionId) {
      // Resumed inside a shell, only the foreground program names the session.
      const hay = `${tm.command ?? ""} ${(tm.argv ?? []).join(" ")} ${(tm.foreground?.argv ?? []).join(" ")} ${tm.title ?? ""}`;
      if (hay.includes(job.sessionId)) return tm;
    }
  }
  return null;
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

/** Shows a file of this computer in the Files tab of the space in front. */
function openFile(path) {
  const sp = (spaces() ?? []).find((s) => s.active), now = Date.now(), ids = new Set((sp?.tabs ?? []).map((tb) => tb.id));
  const tracked = shared("herdr.toolTabs")?.[`${sp?.id}\neditor`];
  const tab = ids.has(tracked) ? tracked : (panes() ?? []).find((p) => p.mod === "file-editor" && ids.has(p.tab))?.tab;
  const request = { space: sp?.id ?? null, path, on: null, select: null, forceEditor: true, at: now };
  if (tab) {
    setShared("file-editor.open", { ...request, tab });
    run("tab.select", { id: tab });
    return;
  }
  setShared("herdr.fileOpenQueue", [...(shared("herdr.fileOpenQueue") ?? []), request]);
  run("tab.new", { name: "Files", space: sp?.id, mod: "file-editor", props: { workspace: sp?.id ?? null } });
}

function defaultOnceString() {
  const d = new Date(Date.now() + 30 * 60000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default class SchedulerView extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p?.modelMenu) {
      this.popup = new ModelMenu();
      this.popup.init(cx);
      return;
    }
    // The layout has a copy without a face that is always there: saved tasks run although nobody opens the panel.
    if (p.service) {
      this.service = true;
      if (checking()) return;
      this.startDaemon(cx);
      this._pollTimer = cx.timer.every(60000, (cx) => this.startDaemon(cx));
      this.watchNotices(cx);
      return;
    }
    this.standalone = Boolean(p.standalone);
    this.handle = cx.focus_handle();
    this.listScroll = VirtualListScrollHandle.new();
    this.runsScroll = VirtualListScrollHandle.new();
    this.size = null;

    this.jobs = Array.isArray(schedCache.jobs) ? schedCache.jobs : [];
    this.watches = schedCache.watches ?? []; // pull requests that are watched for an agent
    this.launchAgent = schedCache.launchAgent ?? { supported: false, installed: false, loaded: false };
    this.loading = false;
    this.error = null;
    this.scope = localStorage.getItem("sched.scope") || "all"; // "project" | "all"
    if (this.scope !== "project" && this.scope !== "all") this.scope = "all";

    this.view = "list"; // "list" | "edit" | "runs"
    this.selectedId = null;
    this.runs = [];
    this.runsLoading = false;
    this.runsReqSeq = 0;
    this.lastRunMeta = "";
    this.saving = false;
    this.busyIds = new Set();
    this.confirmAction = null; // { kind: "delete" | "reset", job }
    this.undoJob = null; // { job, trashedLog }
    this.jobQuery = "";
    this.previewCache = null;
    this.leftWidth = Number(localStorage.getItem("sched.leftW")) || null;
    this.colDragging = null;
    this.instanceId = Math.random().toString(36).slice(2, 7);

    // Editor form state
    this.draft = null;
    this.modelEnv = null;
    this.modelCatalog = null;
    this.sessionAgent = null;
    this.menuNonce = 0;
    this.takingPick = false;
    this.suppressModelInput = false;
    this.existingSessions = [];
    this.sessionsLoaded = false;
    this.edJobSearch = InputState.new({ placeholder: "筛选定时任务…" });
    this.edJobSearch.on("change", (_e, cx) => { this.jobQuery = this.edJobSearch.value(); cx.notify(); });
    this.edName = InputState.new({ placeholder: "例如：每日 PR 巡检 / 晨报汇总" });
    this.edCwd = InputState.new({ placeholder: "项目目录绝对路径（留空则使用家目录）" });
    this.edModelCustom = InputState.new({ placeholder: "自定义模型 ID（留空则使用上方所选模型或 CLI 默认）" });
    this.edSessSearch = InputState.new({ placeholder: "搜索已有会话标题 / ID / 目录…" });
    this.edWindows = InputState.new({ placeholder: "09:00-11:30, 13:30-18:00" });
    this.edStep = InputState.new({ placeholder: "30" });
    this.edExtra = InputState.new({ placeholder: "可选额外时刻，如 20:30, 22:00" });
    this.edTimes = InputState.new({ placeholder: "09:00, 14:30, 20:00" });
    this.edDom = InputState.new({ placeholder: "可选：每月几号，如 1, 15, 28（留空按星期）" });
    this.edOnce = InputState.new({ placeholder: "YYYY-MM-DD HH:mm" });
    this.edCron = TextareaState.new({ placeholder: "每行一条 5 段 Cron，如：\n0,30 9-11,14-18 * * 1,3,5", rows: 2 });
    this.edPrompt = TextareaState.new({ placeholder: "定时执行时发送给 Agent 的提示词（同一会话将持续保留上下文）…", rows: 4 });
    this.edPrecheck = InputState.new({ placeholder: "可选前置检查 Shell 命令（退出 0 才运行，非 0 跳过）" });
    this.edMaxTurns = InputState.new({ placeholder: "0（永不轮换）" });
    this.edTimeout = InputState.new({ placeholder: "10" });
    this.edGrace = InputState.new({ placeholder: "15" });

    for (const st of [this.edWindows, this.edStep, this.edExtra, this.edTimes, this.edDom, this.edOnce, this.edCron, this.edSessSearch]) {
      st.on("change", (_e, cx) => cx.notify());
    }
    this.edModelCustom.on("change", (_e, cx) => {
      if (this.suppressModelInput) return;
      if (this.draft) {
        this.draft.model = this.edModelCustom.value().trim();
        this.draft.modelId = "";
      }
      cx.notify();
    });

    for (const f of this.formFields()) f.on("focus", () => { this.field = f; });

    if (checking()) return;

    this.refresh(cx);
    this._pollTimer = cx.timer.every(5000, (cx) => {
      if (app()?.visible === false) return;
      this.refresh(cx, { silent: true });
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        try {
          if (cmd === "refresh") this.refresh(cx);
          else if (cmd === "new") this.openNewEditor(cx);
        } catch {}
      }
    });
  }

  startDaemon(cx) {
    cx.spawn(async (cx) => {
      try {
        const watches = await readdir(`${dataRoot()}/watches`).catch(() => []);
        const { jobs } = watches.length ? { jobs: [{}] } : JSON.parse(await readFile(`${dataRoot()}/jobs.json`, "utf8"));
        if (jobs.some((j) => j.enabled !== false)) await ensureDaemon((ms) => cx.sleep(ms));
      } catch {} // no task yet, or the panel says what is wrong
    });
  }

  /** Shows what the daemon has to say while the window is there to be seen. What nobody takes, it gives to the system. */
  watchNotices(cx) {
    const dir = `${dataRoot()}/notices`;
    cx.spawn(async (cx) => {
      while (!this.closed) {
        try {
          for (const name of app()?.visible ? await readdir(dir) : []) if (name.endsWith(".json")) try {
            const text = await readFile(`${dir}/${name}`, "utf8");
            await unlink(`${dir}/${name}`); // fails when the daemon was first
            const { title, body } = JSON.parse(text);
            notify({ title, body, level: "error", timeout: 60000, action: { name: "tabs-names.open-scheduler-tab" } });
          } catch {}
          await (this.noticeWatch = watchFolder(dir));
        } catch { await cx.sleep(60000); } // no folder before the first task
      }
    });
  }

  close() {
    this.closed = true;
    this.noticeWatch?.cancel?.();
    if (this.unsaved()) keepDraft(DRAFTS_KEY, { draft: this.draft, values: this.formFields().map((f) => f.value()) });
    this._pollTimer?.cancel?.();
    for (const h of [
      this.listScroll, this.runsScroll, this.edJobSearch, this.edName, this.edPrompt,
      this.edCwd, this.edWindows, this.edStep, this.edTimes, this.edDom, this.edOnce,
      this.edCron, this.edPrecheck, this.edModelCustom, this.edExtra, this.edSessSearch, this.edMaxTurns, this.edTimeout, this.edGrace,
    ]) {
      h?.release?.();
    }
  }

  scheduleUndoDismiss(cx) {
    const seq = (this.undoSeq = (this.undoSeq || 0) + 1);
    cx.timer.after(8000, (cx) => {
      if (this.undoSeq === seq && this.undoJob) {
        this.undoJob = null;
        cx.notify();
      }
    });
  }

  refresh(cx, { silent = false } = {}) {
    if (checking() || this._refreshing) return;
    this._refreshing = true;
    cx.spawn(async (cx) => {
      if (!silent) { this.loading = true; this.error = null; cx.notify(); }
      let changed = !silent;
      try {
        const { watches = [], damaged = [] } = await daemonReq("GET", "/watches", null, true, (ms) => cx.sleep(ms));
        if (JSON.stringify([watches, damaged]) !== JSON.stringify([this.watches, this.damagedWatches])) changed = true;
        this.watches = schedCache.watches = watches;
        this.damagedWatches = damaged;
        const res = await daemonReq("GET", "/jobs", null, true, (ms) => cx.sleep(ms));
        const nextJobs = Array.isArray(res?.jobs) ? res.jobs : [];
        const nextLa = res?.launchAgent ?? this.launchAgent;
        if (this.saveError !== res?.saveError) { this.saveError = res?.saveError; changed = true; }
        const fp = JSON.stringify([nextJobs, nextLa]);
        if (fp !== this.lastJobsFp) {
          this.lastJobsFp = fp;
          changed = true;
        }
        this.jobs = nextJobs;
        schedCache.jobs = nextJobs;
        schedCache.loaded = true;
        if (res?.launchAgent) {
          this.launchAgent = res.launchAgent;
          schedCache.launchAgent = res.launchAgent;
        }
        if (res?.setAside && schedCache.setAside !== res.setAside) {
          schedCache.setAside = res.setAside;
          notify({ title: "定时任务文件曾被改坏，任务都还在", body: `坏文件：data/scheduler/${pathBase(res.setAside)}`, level: "warning" });
        }
        if (this.error) { this.error = null; changed = true; }
        if (this.selectedId && !this.jobs.some((j) => j.id === this.selectedId)) {
          this.selectedId = this.jobs[0]?.id ?? null;
          this.runs = [];
          changed = true;
        }
        const activeJob = this.jobs.find((j) => j.id === this.selectedId) || this.firstJob();
        if (activeJob) {
          const metaSig = `${activeJob.id}:${activeJob.runCount || 0}:${activeJob.lastRunAt || 0}`;
          const needInitialWideLoad = !this.selectedId && !(this._renderedWide < WIDE_MIN); // it may answer before the first draw
          if (needInitialWideLoad) {
            this.selectedId = activeJob.id;
            this.lastRunMeta = metaSig;
            this.loadRuns(activeJob.id, cx, { switchView: false });
          } else if (this.selectedId === activeJob.id && metaSig !== this.lastRunMeta) {
            this.lastRunMeta = metaSig;
            this.loadRuns(activeJob.id, cx, { switchView: false });
          }
        }
      } catch (e) {
        if (e?.httpStatus === 409) this.jobs = schedCache.jobs = []; // the task file can't be read: none of these is running
        if (!silent || !this.jobs.length) { this.error = String(e?.message ?? e); changed = true; }
      } finally {
        this._refreshing = false;
        this.loading = false;
        if (changed) cx.notify();
      }
    });
  }

  changeWatch(what, w, cx) {
    if (this.busyIds.has(w.id)) return;
    this.busyIds.add(w.id);
    cx.spawn(async (cx) => {
      try {
        await daemonReq("POST", `/watches/${what}`, { id: w.id }, true, (ms) => cx.sleep(ms));
        if (what === "stop") this.watches = this.watches.filter((x) => x !== w);
      } catch (e) {
        notify({ title: what === "stop" ? "没能停止" : "没能继续", body: String(e?.message ?? e), level: "error" });
      }
      this.busyIds.delete(w.id);
      cx.notify();
      this.refresh(cx, { silent: true });
    });
  }

  watchList(t) {
    const btn = (id, label, fn) => div().id(id).flex_none().px(5).h(17).flex().items_center().rounded(4).cursor_pointer().bg(t.raised).text_size(10).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => fn(cx)).child(label);
    return v_flex().flex_none().max_h("45%").min_h(0).border_t(1).border_color(t.border)
      .child(div().flex_none().px(10).pt(6).pb(2).text_size(10.5).font_semibold().text_color(t.muted).child(`盯着的 PR (${this.watches.length})`))
      .child(v_flex().id("sc-watches").relative().min_h(0).overflow_y_scroll().px(10).pb(6).gap(6).children(this.watches.map((w) => {
        const over = !w.on && /^已(合并|关闭)$/.test(w.why), wrong = w.on ? w.error || w.warned : !over;
        const news = (w.on ? w.error : `已停止：${w.why}`) || w.note || (w.woke ? `${formatRunTime(w.woke.at)} 告诉过它：${w.woke.what}` : "还没有新情况");
        return v_flex().flex_none().gap(2)
          .child(h_flex().gap(5).items_center()
            .child(div().flex_none().w(6).h(6).rounded(3).bg(wrong ? t.ansi1 : w.on ? t.ansi2 : t.dim))
            .child(div().id(`sc-w-open-${w.id}`).flex_1().min_w(0).truncate().text_size(11.5).text_color(w.on ? t.foreground : t.dim).cursor_pointer().tooltip("在浏览器里打开").on_click((_e, cx) => cx.open_url(w.url)).child(`${w.provider === "gitlab" ? "!" : "#"}${w.number} ${w.title}`))
            .when(!w.on && !over, (e) => e.child(btn(`sc-w-go-${w.id}`, "继续", (cx) => this.changeWatch("resume", w, cx))))
            .child(btn(`sc-w-stop-${w.id}`, w.on ? "停止" : "移除", (cx) => this.changeWatch("stop", w, cx))))
          .child(div().pl(11).min_w(0).truncate().text_size(10.5).text_color(t.dim).child(`${w.repo} · ${w.agent.name} · ${formatRunTime(w.lookedAt)} 看过`))
          .child(div().pl(11).text_size(10.5).text_color(wrong ? t.ansi1 : t.dim).child(news));
      })))
        .children((this.damagedWatches ?? []).map((file) => div().flex_none().text_size(10.5).text_color(t.ansi1).child(`有一个 PR 的记录读不了，没有在盯它。到那个 PR 的页面重新打开就好，不要了就删掉这个文件：${file}`)));
  }

  // Who comes from a notice looks for the task that failed last.
  firstJob() {
    const bad = this.jobs.filter((j) => RUN_STATUS[j.lastStatus]?.bad).sort((a, b) => b.lastRunAt - a.lastRunAt);
    return bad[0] ?? this.jobs[0] ?? null;
  }

  formFields() {
    return [this.edName, this.edCwd, this.edModelCustom, this.edWindows, this.edStep, this.edExtra, this.edTimes,
      this.edDom, this.edOnce, this.edCron, this.edPrompt, this.edPrecheck, this.edMaxTurns,
      this.edTimeout, this.edGrace]; // new ones at the end: a kept draft has the texts in this order
  }

  formText() {
    return JSON.stringify([{ ...this.draft, opened: null }, this.formFields().map((f) => f.value())]);
  }

  // leave-guard.js asks these before the editor goes.
  unsaved() { return this.view === "edit" && this.formText() !== this.draft.opened; }
  saveForm(cx) { this.saveDraft(cx); }
  endForm() { this.draft = null; this.view = "list"; }

  openKeptDraft({ draft, values }, cx) {
    this.draft = draft;
    this.suppressModelInput = true;
    this.formFields().forEach((f, i) => f.set_value(values[i] ?? ""));
    this.suppressModelInput = false;
    this.view = "edit";
    this.loadEditorLookups(cx);
  }

  loadRuns(jobId, cx, { switchView = true } = {}) {
    if (switchView && this.view === "edit") { leaveForm(this, cx, (cx) => this.loadRuns(jobId, cx)); return; }
    const changed = this.selectedId !== jobId;
    this.selectedId = jobId;
    if (switchView) this.view = "runs";
    if (changed) {
      this.confirmAction = null;
      this.runs = [];
      this.runsScroll?.scroll_to_item?.(0);
    }
    const reqSeq = ++this.runsReqSeq;
    this.runsLoading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await daemonReq("POST", "/jobs/runs", { id: jobId, limit: 50 }, true, (ms) => cx.sleep(ms));
        if (reqSeq === this.runsReqSeq && this.selectedId === jobId) {
          this.runs = Array.isArray(res?.runs) ? res.runs : [];
        }
      } catch (e) {
        if (reqSeq === this.runsReqSeq) notify({ title: "读取运行日志失败", body: String(e?.message ?? e), level: "error" });
      } finally {
        if (reqSeq === this.runsReqSeq) {
          this.runsLoading = false;
          cx.notify();
        }
      }
    });
  }

  applyScheduleToInputs(sched) {
    const s = sched && typeof sched === "object" ? sched : SCHEDULE_PRESETS[0].schedule;
    const plain = (v) => v == null || typeof v === "object" ? "" : String(v);
    const listed = (v) => [].concat(v ?? []).map(plain).filter(Boolean); // an agent may once have saved "18:00" or ["1"]: the form shows it, and saves it right
    this.draft.mode = SCHEDULE_PRESETS.some((p) => p.schedule.mode === s.mode) ? s.mode : "windows";
    this.draft.daysOfWeek = listed(s.daysOfWeek ?? [1, 2, 3, 4, 5]).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 7).map((d) => d % 7);
    this.edWindows.set_value([].concat(s.windows ?? []).filter((w) => plain(w?.start) && plain(w.end)).map((w) => `${w.start}-${w.end}`).join(", "));
    this.edStep.set_value(plain(s.everyMinutes) || "30");
    this.edExtra.set_value(listed(s.extraTimes).join(", "));
    this.edTimes.set_value(listed(s.times ?? "09:00").join(", "));
    this.edDom.set_value(listed(s.daysOfMonth).join(", "));
    this.edOnce.set_value(plain(s.at) || defaultOnceString());
    this.edCron.set_value(plain(s.expr) || "0,30 9-11,14-18 * * 1,3,5");
  }

  setCustomModelInput(val) {
    this.suppressModelInput = true;
    try {
      this.edModelCustom.set_value(String(val ?? ""));
    } finally {
      this.suppressModelInput = false;
    }
  }

  rebuildModelCatalog() {
    const rawTools = Array.isArray(this.modelEnv?.installedTools) ? this.modelEnv.installedTools : [];
    const filtered = rawTools.filter((tool) => SCHED_AI_TOOLS.has(tool));
    const installedTools = filtered.length ? filtered : ["claude", "codex", "agy", "pi", "opencode"];
    const activeTool = this.draft?.agent && this.draft.agent !== "shell"
      ? schedulerAgentToTool(this.draft.agent)
      : (this.sessionAgent && SCHED_AI_TOOLS.has(this.sessionAgent) ? this.sessionAgent : "claude");
    this.modelCatalog = buildModelCatalog({
      installedTools,
      sessionAgent: activeTool,
      configs: this.modelEnv?.configs || {},
    });
  }

  activeModelDisplay() {
    if (!this.draft) return { matched: null, label: "默认 (CLI)", selectedId: null };
    const matched = findMatchingWriter(this.modelCatalog?.writers, {
      tool: this.draft.agent,
      model: this.draft.model,
      id: this.draft.modelId,
    });
    if (matched) return { matched, label: matched.label, selectedId: matched.id };
    const agLabel = agentInfo(this.draft.agent).label;
    if (this.draft.model) return { matched: null, label: `${agLabel} · ${this.draft.model}`, selectedId: null };
    return { matched: null, label: `${agLabel} · 默认 (CLI)`, selectedId: null };
  }

  openModelMenu() {
    if (!this.modelCatalog) this.rebuildModelCatalog();
    const cat = this.modelCatalog;
    if (!cat?.writers?.length) return;
    const activeTool = schedulerAgentToTool(this.draft?.agent);
    const sectionTitle = activeTool
      ? (activeTool === this.sessionAgent
        ? `当前会话支持 (${AGENT_LABELS[activeTool] || activeTool})`
        : `当前 Agent 支持 (${AGENT_LABELS[activeTool] || activeTool})`)
      : null;
    const m = {
      nonce: `${this.instanceId}:${++this.menuNonce}`,
      sessionLabel: cat.sessionLabel ?? null,
      sectionTitle,
      currentWriters: cat.currentWriters ?? [],
      otherWriters: cat.otherWriters ?? [],
      writers: cat.writers ?? [],
      selectedId: this.activeModelDisplay().selectedId,
    };
    openOverlay({
      mod: "scheduler",
      kind: "popup",
      width: 340,
      height: modelMenuHeight(m),
      props: { modelMenu: m },
    });
  }

  applyModelPick(pick) {
    if (!this.draft || !pick) return;
    const nextAgent = toolToSchedulerAgent(pick.tool);
    if (AGENT_OPTIONS.some((a) => a.id === nextAgent) && this.draft.agent !== nextAgent) {
      this.draft.agent = nextAgent;
      if (this.draft.sessionBindMode === "existing") this.draft.sessionId = null;
    }
    this.draft.model = String(pick.model ?? "").trim();
    this.draft.modelId = String(pick.id ?? "");
    this.setCustomModelInput(this.draft.model);
    this.rebuildModelCatalog();
  }

  loadEditorLookups(cx) {
    if (checking()) return;
    const sp = (spaces() ?? []).find((s) => s.active);
    this.sessionAgent = detectSessionAgent(sp, panes(), focused());
    this.rebuildModelCatalog();
    cx.spawn(async (cx) => {
      try {
        this.modelEnv = await probeLocalModelEnv({ homeDir: home(), exec, readFile });
        this.rebuildModelCatalog();
        cx.notify();
      } catch {}
    });
    cx.spawn(async (cx) => {
      try {
        const raw = await readFile(`${appHome()}/data/session-manager/cache.json`, "utf8").catch(() => null);
        if (raw) {
          const obj = JSON.parse(raw);
          const list = Array.isArray(obj?.sessions) ? obj.sessions : [];
          this.existingSessions = list.filter((s) => s?.id && !s.isSubagent).slice(0, 200);
          this.sessionsLoaded = true;
          cx.notify();
          return;
        }
        let hbBin = null;
        const h = home();
        for (const cand of ["/opt/homebrew/bin/hb", "/usr/local/bin/hb", `${h}/.cargo/bin/hb`, `${h}/.local/bin/hb`, "hb"]) {
          const chk = await exec(cand, ["--version"], { timeout: 2000 }).catch(() => null);
          if (chk?.code === 0) { hbBin = cand; break; }
        }
        const r = hbBin ? await exec(hbBin, ["--json", "--limit", "100"], { timeout: 6000 }).catch(() => null) : null;
        if (r?.code === 0 && r.stdout) {
          const parsed = JSON.parse(r.stdout);
          const list = Array.isArray(parsed) ? parsed : (parsed?.sessions ?? []);
          this.existingSessions = list.filter((s) => s?.id).slice(0, 100);
          this.sessionsLoaded = true;
          cx.notify();
        }
      } catch {}
    });
  }

  openNewEditor(cx) {
    if (this.view === "edit") { leaveForm(this, cx, (cx) => this.openNewEditor(cx)); return; }
    const sp = (spaces() ?? []).find((s) => s.active);
    this.sessionAgent = detectSessionAgent(sp, panes(), focused());
    const detectedAgent = this.sessionAgent ? toolToSchedulerAgent(this.sessionAgent) : "";
    const defaultAgent = AGENT_OPTIONS.some((a) => a.id === detectedAgent && a.id !== "shell")
      ? detectedAgent
      : "claude";
    this.draft = {
      id: null,
      newId: `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`, // saved again after a lost answer, it is still one task
      agent: defaultAgent,
      model: "",
      modelId: "",
      reasoningEffort: "",
      sessionMode: "single-session",
      sessionBindMode: "new",
      sessionId: null,
      yolo: false,
      overlapPolicy: "skip",
      mode: "windows",
      daysOfWeek: [1, 2, 3, 4, 5],
    };
    this.edName.set_value("");
    this.edCwd.set_value(activeSpaceFolder() || home());
    this.setCustomModelInput("");
    this.edSessSearch.set_value("");
    this.edPrompt.set_value("");
    this.edPrecheck.set_value("");
    this.edMaxTurns.set_value("0");
    this.edTimeout.set_value("10");
    this.edGrace.set_value("15");
    this.applyScheduleToInputs(SCHEDULE_PRESETS[0].schedule);
    this.draft.opened = this.formText();
    this.view = "edit";
    this.loadEditorLookups(cx);
    this.edName.focus();
    cx.notify();
  }

  openEditJob(job, cx) {
    if (!job) return;
    this.selectedId = job.id;
    this.draft = {
      id: job.id,
      agent: job.agent || "claude",
      model: job.model || "",
      modelId: "",
      reasoningEffort: job.reasoningEffort || "",
      sessionMode: job.sessionMode || "single-session",
      sessionBindMode: job.sessionBindMode === "existing" || (Boolean(job.sessionId) && Boolean(job.sessionInitialized)) ? "existing" : "new",
      sessionId: job.sessionId || null,
      yolo: job.yolo !== false,
      overlapPolicy: job.overlapPolicy || "skip",
      mode: job.schedule?.mode || "windows",
      daysOfWeek: Array.isArray(job.schedule?.daysOfWeek) ? [...job.schedule.daysOfWeek] : [1, 2, 3, 4, 5],
    };
    this.edName.set_value(job.name || "");
    this.edCwd.set_value(job.cwd || "");
    this.setCustomModelInput(job.model || "");
    this.edSessSearch.set_value("");
    this.edPrompt.set_value(job.prompt || "");
    this.edPrecheck.set_value(job.precheck || "");
    this.edMaxTurns.set_value(String(job.maxTurnsPerSession || 0));
    this.edTimeout.set_value(String((job.timeoutSec || 600) / 60));
    this.edGrace.set_value(String(job.missedRunGraceMinutes ?? 15));
    this.applyScheduleToInputs(job.schedule);
    this.draft.bound = this.draftSession();
    this.draft.opened = this.formText();
    this.view = "edit";
    this.loadEditorLookups(cx);
    cx.notify();
  }

  draftSession() {
    const { agent, sessionMode, sessionBindMode, sessionId } = this.draft;
    return JSON.stringify([agent, sessionMode, sessionBindMode, sessionId]);
  }

  buildDraftSchedule() {
    if (!this.draft) return SCHEDULE_PRESETS[0].schedule;
    const mode = this.draft.mode;
    const daysOfWeek = [...new Set(this.draft.daysOfWeek)].sort((a, b) => a - b);
    if (mode === "windows") {
      return {
        mode: "windows",
        daysOfWeek,
        windows: parseWindowsText(this.edWindows.value()),
        everyMinutes: Number(this.edStep.value().trim()) || 30,
        extraTimes: parseTimesText(this.edExtra.value()),
      };
    }
    if (mode === "times") {
      return {
        mode: "times",
        daysOfWeek,
        daysOfMonth: parseDaysOfMonthText(this.edDom.value()),
        times: parseTimesText(this.edTimes.value()),
      };
    }
    if (mode === "interval") {
      return {
        mode: "interval",
        everyMinutes: Number(this.edStep.value().trim()) || 30,
        daysOfWeek,
      };
    }
    if (mode === "once") {
      return { mode: "once", at: this.edOnce.value().trim() };
    }
    return { mode: "cron", expr: this.edCron.value().trim() };
  }

  saveDraft(cx) {
    if (!this.draft || this.saving) return;
    const schedule = this.buildDraftSchedule();
    const err = validateSchedule(schedule);
    if (err) {
      notify({ title: "调度配置无效", body: err, level: "warning" });
      return;
    }
    if (schedule.mode === "once") {
      const ms = parseOnceTimestamp(schedule.at);
      if (Number.isFinite(ms) && ms < Date.now() - 60000) {
        notify({ title: "一次性时间已过期", body: "请选择未来的日期时间（YYYY-MM-DD HH:mm）。", level: "warning" });
        return;
      }
    }
    if (this.draft.sessionMode === "single-session" && this.draft.sessionBindMode === "existing" && !this.draft.sessionId) {
      notify({ title: "未选择已有会话", body: "请在列表中选择一个已有会话，或切换为「创建新会话」。", level: "warning" });
      return;
    }
    const prompt = this.edPrompt.value().trim();
    if (!prompt) {
      this.edPrompt.focus();
      notify({ title: "Prompt 不能为空", body: "请输入定时任务要发送给 Agent 的提示词。", level: "warning" });
      return;
    }
    const minutes = (field, fallback) => { const v = field.value().trim(); return v ? Number(v) : fallback; };
    const timeout = minutes(this.edTimeout, 10), grace = minutes(this.edGrace, 15);
    if (!(timeout >= 0.5 && timeout <= 1440) || !(grace >= 0 && grace <= 1440)) {
      notify({ title: "时间填得不对", body: "最长运行填 0.5 到 1440 分钟，错过后补跑填 0 到 1440 分钟（0 是不补跑）。", level: "warning" });
      return;
    }
    this.saving = true;
    cx.notify();
    const draft = this.draft, sent = this.formText(), session = this.draftSession();
    const payload = {
      id: this.draft.id || this.draft.newId,
      name: this.edName.value().trim() || "未命名定时任务",
      cwd: this.edCwd.value().trim(),
      agent: this.draft.agent,
      model: this.draft.agent === "shell" ? "" : (this.edModelCustom.value().trim() || this.draft.model || ""),
      reasoningEffort: this.draft.agent === "shell" ? "" : (this.draft.reasoningEffort || ""),
      sessionMode: this.draft.sessionMode,
      // Left as it was, it is not sent: a run may have begun or changed the conversation since the form was opened.
      ...(session !== this.draft.bound && {
        sessionBindMode: this.draft.sessionBindMode || "new",
        sessionId: this.draft.sessionMode === "single-session" && this.draft.sessionBindMode === "existing" ? this.draft.sessionId || null : null,
      }),
      yolo: this.draft.yolo,
      overlapPolicy: this.draft.overlapPolicy,
      timeoutSec: Math.round(timeout * 60),
      missedRunGraceMinutes: Math.round(grace),
      maxTurnsPerSession: Math.max(0, Number(this.edMaxTurns.value().trim()) || 0),
      prompt,
      precheck: this.edPrecheck.value().trim(),
      schedule,
    };
    cx.spawn(async (cx) => {
      try {
        const res = await daemonReq("POST", "/jobs/save", payload, true, (ms) => cx.sleep(ms));
        if (this.draft === draft) {
          this.selectedId = res?.job?.id ?? this.selectedId;
          if (this.formText() === sent) { this.endForm(); formSaved(this, cx); }
          else { draft.id = res?.job?.id ?? draft.id; draft.opened = sent; draft.bound = session; } // typed on while it was being saved
        }
        notify({ title: "已保存定时任务", body: payload.name, level: "info", timeout: 2200 });
        this.refresh(cx);
      } catch (e) {
        this.leaving = null;
        notify({ title: "保存失败", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.saving = false;
        cx.notify();
      }
    });
  }

  toggleJob(job, cx) {
    if (this.busyIds.has(job.id)) return;
    this.busyIds.add(job.id);
    const prev = job.enabled;
    job.enabled = !prev; // 1-frame Optimistic UI
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await daemonReq("POST", "/jobs/toggle", { id: job.id, enabled: job.enabled }, true, (ms) => cx.sleep(ms));
        this.lastJobsFp = JSON.stringify([this.jobs, this.launchAgent]);
      } catch (e) {
        job.enabled = prev;
        notify({ title: "切换状态失败", body: String(e?.message ?? e), level: "error" });
        cx.notify();
      } finally {
        this.busyIds.delete(job.id);
      }
    });
  }

  runOrStopJob(job, cx) {
    if (this.busyIds.has(job.id)) return;
    this.busyIds.add(job.id);
    const wasRunning = Boolean(job.running);
    job.running = !wasRunning; // 1-frame Optimistic UI
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (wasRunning) {
          await daemonReq("POST", "/jobs/stop", { id: job.id }, true, (ms) => cx.sleep(ms));
          notify({ title: "已发送停止信号", body: job.name, level: "info", timeout: 2000 });
        } else {
          await daemonReq("POST", "/jobs/run", { id: job.id }, true, (ms) => cx.sleep(ms));
          notify({ title: "已触发立即执行", body: `${job.name}（同一会话内执行）`, level: "info", timeout: 2200 });
        }
        this.lastJobsFp = JSON.stringify([this.jobs, this.launchAgent]);
      } catch (e) {
        job.running = wasRunning;
        notify({ title: "执行失败", body: String(e?.message ?? e), level: "error" });
        cx.notify();
      } finally {
        this.busyIds.delete(job.id);
      }
    });
  }

  executeConfirmedAction(cx) {
    const act = this.confirmAction;
    if (!act?.job) return;
    this.confirmAction = null;
    const job = act.job;
    if (act.kind === "reset") {
      const prevSid = job.sessionId;
      const prevTurns = job.turnsInSession;
      job.sessionId = null;
      job.turnsInSession = 0;
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          await daemonReq("POST", "/jobs/reset-session", { id: job.id, hideOld: true }, true, (ms) => cx.sleep(ms));
          notify({ title: "已重置绑定会话", body: `${job.name} 下次执行将开启新会话，旧会话已自动归档隐藏。`, level: "info", timeout: 2600 });
          this.lastJobsFp = JSON.stringify([this.jobs, this.launchAgent]);
        } catch (e) {
          job.sessionId = prevSid;
          job.turnsInSession = prevTurns;
          notify({ title: "重置会话失败", body: String(e?.message ?? e), level: "error" });
          cx.notify();
        }
      });
    } else if (act.kind === "delete") {
      // 1-frame synchronous Optimistic delete + Undo toast
      const prevJobs = [...this.jobs];
      const prevSelectedId = this.selectedId;
      const prevRuns = this.runs;
      const prevView = this.view;
      const snapshot = { ...job };
      this.jobs = this.jobs.filter((j) => j.id !== job.id);
      if (this.selectedId === job.id) { this.selectedId = null; this.runs = []; this.view = "list"; }
      this.undoJob = { job: snapshot, trashedLog: null };
      this.scheduleUndoDismiss(cx);
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const res = await daemonReq("POST", "/jobs/delete", { id: job.id }, true, (ms) => cx.sleep(ms));
          if (this.undoJob?.job?.id === job.id && res?.trashedLog) {
            this.undoJob.trashedLog = res.trashedLog;
          }
          this.lastJobsFp = JSON.stringify([this.jobs, this.launchAgent]);
        } catch (e) {
          this.jobs = prevJobs;
          this.selectedId = prevSelectedId;
          this.runs = prevRuns;
          this.view = prevView;
          this.undoJob = null;
          notify({ title: "删除失败", body: String(e?.message ?? e), level: "error" });
          cx.notify();
        }
      });
    }
  }

  executeUndoDelete(cx) {
    const u = this.undoJob;
    if (!u?.job) return;
    this.undoSeq = (this.undoSeq || 0) + 1;
    this.undoJob = null;
    const prevJobs = [...this.jobs];
    const prevSelectedId = this.selectedId;
    if (!this.jobs.some((j) => j.id === u.job.id)) {
      this.jobs = [u.job, ...this.jobs];
    }
    this.selectedId = u.job.id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await daemonReq("POST", "/jobs/restore", { job: u.job, trashedLog: u.trashedLog }, true, (ms) => cx.sleep(ms));
        this.lastJobsFp = JSON.stringify([this.jobs, this.launchAgent]);
        notify({ title: "已撤销删除", body: `已恢复定时任务「${u.job.name}」`, level: "success", timeout: 2400 });
      } catch (e) {
        this.jobs = prevJobs;
        this.selectedId = prevSelectedId;
        this.undoJob = u;
        this.scheduleUndoDismiss(cx);
        notify({ title: "撤销失败", body: String(e?.message ?? e), level: "error" });
        cx.notify();
      }
    });
  }

  toggleLaunchAgent(cx) {
    if (this.laBusy) return;
    this.laBusy = true;
    const prev = this.launchAgent ? { ...this.launchAgent } : null;
    const next = !(this.launchAgent?.installed && this.launchAgent?.loaded);
    if (this.launchAgent) this.launchAgent = { ...this.launchAgent, installed: next, loaded: next };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await daemonReq("POST", "/launchagent", { enabled: next }, true, (ms) => cx.sleep(ms));
        if (res?.launchAgent) this.launchAgent = res.launchAgent;
        this.lastJobsFp = JSON.stringify([this.jobs, this.launchAgent]);
        notify({
          title: next ? "已开启后台常驻自启" : "已关闭后台常驻自启",
          body: next ? "重启 Mac 后，不打开 Herdr 也会执行定时任务。" : "电脑重启后，要先打开 Herdr，任务才会执行。正在运行的任务不受影响。",
          level: "info",
          timeout: 3000,
        });
      } catch (e) {
        this.launchAgent = prev;
        notify({ title: "LaunchAgent 切换失败", body: String(e?.message ?? e), level: "error" });
        cx.notify();
      } finally {
        this.laBusy = false;
      }
    });
  }

  openJobSession(job, cx) {
    const live = findLiveTerminalForJob(job);
    if (live) {
      jumpToTerminal(live);
      return;
    }
    if (!job.sessionId) {
      notify({ title: "尚未建立持久会话", body: "请先点击「运行」执行一次，系统会自动绑定持久会话。", level: "warning" });
      return;
    }
    const argv = buildInteractiveResumeArgv(job, { platform: app()?.platform });
    if (!argv.length) {
      notify({ title: "不支持交互打开", body: `${job.agent} 任务无交互会话可恢复，请查看运行日志。`, level: "info" });
      return;
    }
    cx.spawn(async (cx) => {
      // Running in another window or terminal? A second copy would write to the same session.
      let running = null;
      if (job.agent === "claude") try {
        const r = await exec(await findNode(), [`${appHome()}/mods/session-manager/session-ops.mjs`, "-", "", "running"], { timeout: 15000 });
        running = JSON.parse(r.stdout).running.find((x) => x.id === job.sessionId);
      } catch {}
      const here = running && (terminals() ?? []).find((tm) => !String(tm.address).includes("/") && tm.foreground?.pid === running.pid);
      if (here) jumpToTerminal(here);
      else if (running) notify({ title: "没有打开", body: "正在另一个窗口或终端里运行，先在那边退出", level: "warning" });
      else this.startJobSession(job, argv, cx);
    });
  }

  startJobSession(job, argv, cx) {
    const dir = normalizeDir(job.cwd) || home();
    const name = `[定时] ${job.name}`.slice(0, 44);
    const sp = spaceForDir(dir);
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

  filteredJobs() {
    let arr = this.jobs;
    if (this.scope === "project") {
      const cur = normalizeDir(activeSpaceFolder());
      if (cur) {
        arr = arr.filter((j) => {
          const jc = normalizeDir(j.cwd);
          return jc && (inFolder(jc, cur) || inFolder(cur, jc));
        });
      }
    }
    const q = this.jobQuery.trim().toLowerCase();
    if (q) {
      arr = arr.filter((j) => `${j.name || ""} ${j.agent || ""} ${j.cwd || ""} ${j.prompt || ""} ${j.model || ""}`.toLowerCase().includes(q));
    }
    return arr;
  }

  jobCard(t, job) {
    const info = agentInfo(job.agent);
    const badgeColor = t[info.colorKey] ?? t.muted;
    const sel = this.selectedId === job.id;
    const st = job.running
      ? { text: "运行中", color: t.accent }
      : RUN_STATUS[job.lastStatus] ? { text: RUN_STATUS[job.lastStatus].label, color: t[RUN_STATUS[job.lastStatus].color] } : { text: "待执行", color: t.dim };

    const sidShort = job.sessionId ? job.sessionId.slice(0, 8) : null;
    const sessLabel = job.sessionMode === "ephemeral"
      ? "无痕模式"
      : job.sessionMode === "live-terminal"
        ? "实时终端"
        : sidShort
          ? `会话 ${sidShort} · ${job.turnsInSession || 0}轮`
          : "单一会话 · 待首轮";

    return v_flex().w_full().min_w(0).h(CARD_H).flex_none()
      .px(10).py(8).gap(5).rounded(7).cursor_pointer().border_b(1).border_color(t.border)
      .when(sel, (e) => e.bg(t.selected))
      .when(!sel, (e) => e.hover((x) => x.bg(t.hover)))
      // Row 1: enable badge + agent + name + status + countdown
      .child(h_flex().w_full().min_w(0).gap(5).items_center()
        .child(h_flex().flex_none().h(17).px(5).items_center().rounded(4)
          .bg(job.enabled ? tint(t.ansi2, "22") : t.raised).text_size(9.5).font_semibold().text_color(job.enabled ? t.ansi2 : t.dim)
          .child(job.enabled ? "开" : "停"))
        .child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(tint(badgeColor, "20")).text_size(9.5).font_medium().text_color(badgeColor).child(info.badge))
        .when(Boolean(job.model), (e) => e.child(div().flex_none().max_w(90).truncate().px(4).h(15).flex().items_center().rounded(4).bg(t.raised).text_size(9).text_color(t.muted).child(job.model)))
        .when(Boolean(job.reasoningEffort), (e) => e.child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(tint(t.accent, "1a")).text_size(9).text_color(t.accent).child(job.reasoningEffort)))
        .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(job.enabled ? t.foreground : t.dim).child(job.name))
        .child(div().flex_none().text_size(10).text_color(st.color).child(st.text))
        .child(div().flex_none().text_size(10).text_color(t.muted).child(job.enabled ? formatCountdown(job.nextRunAt) : job.needsOk ? "等你开启" : "已暂停")))
      // Row 2: schedule + project + bound session
      .child(h_flex().w_full().min_w(0).gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(job.scheduleError ? t.ansi1 : t.muted).child(describeSchedule(job.schedule)))
        .child(div().flex_none().px(5).h(15).flex().items_center().rounded(4).bg(t.raised).text_size(9.5).text_color(t.dim).child(baseName(job.cwd)))
        .child(div().flex_none().text_size(9.5).text_color(sidShort ? t.accent : t.dim).child(sessLabel)))
      // Row 3: last summary
      .child(div().w_full().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(job.lastSummary || "点击查看详情、运行、重置会话或编辑"));
  }

  editorPane(t, isWide) {
    if (!this.draft) return div().flex_1().p(16).text_size(12).text_color(t.dim).child("点击「+ 新建」创建定时任务，或从左侧选择任务。");
    const sched = this.buildDraftSchedule();
    const validErr = validateSchedule(sched);
    const prevKey = `${JSON.stringify(sched)}:${Math.floor(Date.now() / 60000)}`;
    if (this.previewCache?.key !== prevKey) {
      this.previewCache = { key: prevKey, runs: validErr ? [] : computeNextRuns(sched, Date.now(), 5) };
    }
    const previewRuns = this.previewCache.runs;

    const pill = (id, label, on, fn) => h_flex().id(id).h(22).px(8).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
      .when(on, (e) => e.bg(tint(t.accent, "26")).text_color(t.accent).font_medium().border_1().border_color(tint(t.accent, "66")))
      .when(!on, (e) => e.bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { fn(cx); cx.notify(); })
      .child(label);

    const label = (txt) => div().text_size(11).font_medium().text_color(t.muted).child(txt);
    const inputBox = (st) => h_flex().h(26).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
      .child(Input.new(st).flex_1().min_w(0).text_size(12).text_color(t.foreground));

    const permission = permissionNote(this.draft);
    const mode = this.draft.mode;
    const toggleDay = (d) => {
      const s = new Set(this.draft.daysOfWeek);
      if (s.has(d)) s.delete(d); else s.add(d);
      this.draft.daysOfWeek = [...s].sort((a, b) => a - b);
    };

    return div().flex_1().h_full().min_w(0).min_h(0).relative().overflow_hidden()
      .child(v_flex().id("sc-editor-scroll").absolute().inset_0().overflow_y_scroll().p(12).gap(10)
      // Top bar
      .child(h_flex().flex_none().gap(8).items_center()
        .when(!isWide, (e) => e.child(pill("sc-ed-back", "← 返回", false, (cx) => leaveForm(this, cx, () => {}))))
        .child(div().font_semibold().text_size(13).child(this.draft.id ? "编辑定时任务" : "新建定时任务"))
        .child(div().flex_1())
        .child(pill("sc-ed-cancel", "取消", false, (cx) => leaveForm(this, cx, () => {})))
        .child(h_flex().id("sc-ed-save").h(24).px(12).flex_none().items_center().rounded(6).cursor_pointer()
          .bg(t.accent).text_size(11.5).font_semibold().text_color(t.background)
          .on_click((_e, cx) => this.saveDraft(cx))
          .child("保存任务")))
      // Presets
      .child(v_flex().flex_none().gap(4)
        .child(label("快捷模板（一键填充）"))
        .child(h_flex().gap(4).flex_wrap()
          .children(SCHEDULE_PRESETS.map((pr) => pill(`sc-pr-${pr.id}`, pr.label, false, () => this.applyScheduleToInputs(pr.schedule))))))
      // Name & CWD
      .child(v_flex().flex_none().gap(4).child(label("任务名称")).child(inputBox(this.edName)))
      .child(v_flex().flex_none().gap(4).child(label("工作目录（项目路径）")).child(inputBox(this.edCwd)))
      // Agent selector
      .child(v_flex().flex_none().gap(4)
        .child(label("执行 Agent CLI"))
        .child(h_flex().gap(4).flex_wrap()
          .children(AGENT_OPTIONS.map((a) => pill(`sc-ag-${a.id}`, a.label, this.draft.agent === a.id, () => {
            if (this.draft.agent !== a.id) {
              this.draft.agent = a.id;
              this.draft.model = "";
              this.draft.modelId = "";
              this.setCustomModelInput("");
              if (this.draft.sessionBindMode === "existing") this.draft.sessionId = null;
              this.rebuildModelCatalog();
            }
          })))))
      // Model & Reasoning Effort (for AI Agent CLIs)
      .when(this.draft.agent !== "shell", (e) => {
        const modelInfo = this.activeModelDisplay();
        return e
          .child(v_flex().flex_none().gap(4)
            .child(label("模型选择（本机 Herdr 可用 CLI 模型）"))
            .child(h_flex().w_full().gap(6).items_center()
              .child(h_flex().id("sc-choose-model").flex_1().min_w(0).h(26).px(8).gap(6).items_center()
                .rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(11.5).text_color(t.foreground).cursor_pointer()
                .tooltip(`点击切换本机 Herdr 可用 CLI 模型（当前：${modelInfo.label}；选择其他 CLI 模型会自动同步 Agent）`)
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => { cx.stop_propagation(); this.openModelMenu(); cx.notify(); })
                .child(div().flex_1().min_w(0).truncate().child(`模型: ${modelInfo.label}`))
                .child(svg(CHROME("chevron-down")).size(11).flex_none().text_color(t.dim)))
              .child(pill("sc-mod-default", "默认", !this.draft.model && !this.draft.modelId, () => {
                this.draft.model = "";
                this.draft.modelId = "";
                this.setCustomModelInput("");
              })))
            .child(inputBox(this.edModelCustom)))
          .child(v_flex().flex_none().gap(4)
            .child(label("推理强度 (Reasoning Effort)"))
            .child(h_flex().gap(4).flex_wrap()
              .children(REASONING_LEVELS.map((lv) => pill(`sc-ef-${lv.id || "def"}`, lv.label, (this.draft.reasoningEffort || "") === lv.id, () => { this.draft.reasoningEffort = lv.id; })))));
      })
      // Session mode + bind mode (new vs existing) + YOLO
      .child(v_flex().flex_none().gap(6)
        .child(label("会话策略（推荐「单一持久会话」，绝不污染会话列表）"))
        .child(h_flex().gap(4).flex_wrap()
          .children(SESSION_MODES.map((m) => pill(`sc-sm-${m.id}`, m.label, this.draft.sessionMode === m.id, () => { this.draft.sessionMode = m.id; })))
          .when(permission.on !== null, (e) => e.child(pill("sc-yolo", permission.on ? "自动放行权限: 开" : "自动放行权限: 关", permission.on, () => { this.draft.yolo = !this.draft.yolo; }))))
        .child(div().w_full().min_w(0).text_size(10.5).text_color(permission.on ? t.blocked : t.dim).child(permission.text))
        .when(this.draft.agent !== "shell" && this.draft.sessionMode === "single-session", (el) => {
          const normAgent = (a) => { const s = String(a || "").toLowerCase(); return s === "agy" ? "antigravity" : s === "claude-code" ? "claude" : s; };
          const wantAgent = normAgent(this.draft.agent);
          const sq = this.edSessSearch.value().trim().toLowerCase();
          const matching = this.existingSessions.filter((s) => {
            const ag = normAgent(s.agent);
            if (ag && ag !== wantAgent) return false;
            if (!sq) return true;
            return `${s.title || ""} ${s.id || ""} ${s.cwd || ""}`.toLowerCase().includes(sq);
          }).slice(0, 12);
          return el.child(v_flex().gap(6).p(8).rounded(7).bg(tint(t.raised, "66")).border_1().border_color(t.border)
            .child(h_flex().gap(6).items_center()
              .child(div().text_size(11).font_medium().text_color(t.muted).child("会话来源:"))
              .child(pill("sc-sb-new", "创建新会话", this.draft.sessionBindMode !== "existing", () => { this.draft.sessionBindMode = "new"; this.draft.sessionId = null; }))
              .child(pill("sc-sb-old", "选择已有会话", this.draft.sessionBindMode === "existing", () => { this.draft.sessionBindMode = "existing"; }))
              .when(Boolean(this.draft.sessionId), (x) => x.child(div().text_size(10.5).text_color(t.accent).child(`已选: ${String(this.draft.sessionId).slice(0, 10)}`))))
            .when(this.draft.sessionBindMode === "existing", (x) => x
              .child(h_flex().w_full().h(26).pl(8).pr(4).gap(4).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
                .child(Input.new(this.edSessSearch).flex_1().min_w(0).text_size(12).text_color(t.foreground))
                .when(Boolean(this.edSessSearch.value()), (c) => c.child(div().id("sc-ss-clear").flex_none().px(4).py(1).rounded(4).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("清空会话搜索")
                  .on_click((_e, cx) => { cx.stop_propagation(); this.edSessSearch.set_value(""); this.edSessSearch.focus(); cx.notify(); }).child("✕"))))
              .child(matching.length === 0
                ? div().px(6).py(4).text_size(11).text_color(t.dim).child(this.sessionsLoaded ? `暂无匹配的 ${agentInfo(this.draft.agent).label} 已有会话` : "正在加载已有会话列表…")
                : v_flex().gap(3)
                  .children(matching.map((s, idx) => {
                    const picked = this.draft.sessionId === s.id;
                    return h_flex().id(`sc-pick-s-${idx}`).h(26).px(8).gap(6).items_center().rounded(5).cursor_pointer()
                      .when(picked, (b) => b.bg(tint(t.accent, "24")).border_1().border_color(tint(t.accent, "66")))
                      .when(!picked, (b) => b.bg(t.background).hover((h) => h.bg(t.hover)))
                      .on_click((_e, cx) => {
                        this.draft.sessionId = s.id;
                        if (s.cwd && !this.edCwd.value().trim()) this.edCwd.set_value(s.cwd);
                        cx.notify();
                      })
                      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(s.title || s.id))
                      .child(div().flex_none().text_size(10).text_color(t.dim).child(baseName(s.cwd)))
                      .child(div().flex_none().text_size(10).text_color(picked ? t.accent : t.muted).child(String(s.id).slice(0, 8)));
                  })))));
        }))
      // Schedule mode selector
      .child(v_flex().flex_none().gap(6).p(10).rounded(8).bg(tint(t.raised, "88")).border_1().border_color(t.border)
        .child(label("调度时间设定（支持非连续时段、多时刻、自定义星期/日期、Cron）"))
        .child(h_flex().gap(4).flex_wrap()
          .child(pill("sc-m-win", "多时段+步长", mode === "windows", () => { this.draft.mode = "windows"; }))
          .child(pill("sc-m-tim", "多时刻", mode === "times", () => { this.draft.mode = "times"; }))
          .child(pill("sc-m-int", "固定间隔", mode === "interval", () => { this.draft.mode = "interval"; }))
          .child(pill("sc-m-one", "一次性", mode === "once", () => { this.draft.mode = "once"; }))
          .child(pill("sc-m-crn", "Cron 表达式", mode === "cron", () => { this.draft.mode = "cron"; })))
        // Weekday selector for windows / times / interval
        .when(mode === "windows" || mode === "times" || mode === "interval", (e) => e.child(v_flex().gap(4)
          .child(h_flex().gap(4).items_center().flex_wrap()
            .child(div().text_size(10.5).text_color(t.dim).child("星期:"))
            .children(WEEKDAY_LABELS.map((w, idx) => pill(`sc-wd-${idx}`, `周${w}`, this.draft.daysOfWeek.includes(idx), () => toggleDay(idx))))
            .child(pill("sc-wd-wk", "工作日", false, () => { this.draft.daysOfWeek = [1, 2, 3, 4, 5]; }))
            .child(pill("sc-wd-all", "每天", false, () => { this.draft.daysOfWeek = [0, 1, 2, 3, 4, 5, 6]; })))))
        // Mode-specific fields
        .when(mode === "windows", (e) => e
          .child(v_flex().gap(3).child(label("非连续时间段（逗号分隔，如 09:00-11:30, 13:30-18:00）")).child(inputBox(this.edWindows)))
          .child(h_flex().gap(8)
            .child(v_flex().w(120).gap(3).child(label("步长(分钟)")).child(inputBox(this.edStep)))
            .child(v_flex().flex_1().min_w(0).gap(3).child(label("额外触发时刻（可选，如 20:30）")).child(inputBox(this.edExtra)))))
        .when(mode === "times", (e) => e
          .child(v_flex().gap(3).child(label("多个时刻（逗号分隔，如 09:00, 14:30, 20:00）")).child(inputBox(this.edTimes)))
          .child(v_flex().gap(3).child(label("每月指定日期（可选，如 1, 15, 28；留空则按上方星期）")).child(inputBox(this.edDom))))
        .when(mode === "interval", (e) => e
          .child(v_flex().w(160).gap(3).child(label("每隔 N 分钟执行一次")).child(inputBox(this.edStep))))
        .when(mode === "once", (e) => e
          .child(v_flex().gap(3).child(label("指定执行时间（YYYY-MM-DD HH:mm）")).child(inputBox(this.edOnce))))
        .when(mode === "cron", (e) => e
          .child(v_flex().gap(3).child(label("5 段 Cron（支持多行取并集）"))
            .child(Textarea.new(this.edCron).w_full().h(52).p(6).rounded(6).bg(t.background).border_1().border_color(t.border).text_size(11.5).text_color(t.foreground))))
        // Live Next 5 Runs preview
        .child(v_flex().gap(3).p(8).rounded(6).bg(t.background).border_1().border_color(validErr ? t.ansi1 : t.border)
          .child(div().text_size(10.5).font_semibold().text_color(validErr ? t.ansi1 : t.ansi2)
            .child(validErr ? `配置错误: ${validErr}` : `接下来 5 次触发预览 (${describeSchedule(sched)})`))
          .when(!validErr && previewRuns.length > 0, (e) => e.child(h_flex().gap(6).flex_wrap()
            .children(previewRuns.map((ts, i) => div().px(6).py(2).rounded(4).bg(t.raised).text_size(10.5).text_color(i === 0 ? t.foreground : t.muted).child(`${i + 1}. ${formatRunTime(ts)}`)))))))
      // Prompt
      .child(v_flex().flex_none().gap(4)
        .child(label("任务提示词 (Prompt)"))
        .child(Textarea.new(this.edPrompt).w_full().h(96).p(8).rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(12).text_color(t.foreground)))
      // Limits: time, a run that is still going, a run that was missed
      .child(h_flex().flex_none().gap(8).flex_wrap()
        .child(v_flex().w(130).gap(3).child(label("最长运行（分钟）")).child(inputBox(this.edTimeout)))
        .child(v_flex().w(150).gap(3).child(label("错过后补跑（分钟内）")).child(inputBox(this.edGrace)))
        .child(v_flex().gap(5).child(label("上一轮还没结束时"))
          .child(h_flex().gap(4)
            .child(pill("sc-ov-skip", "跳过这次", this.draft.overlapPolicy !== "queue", () => { this.draft.overlapPolicy = "skip"; }))
            .child(pill("sc-ov-queue", "等它结束再跑", this.draft.overlapPolicy === "queue", () => { this.draft.overlapPolicy = "queue"; })))))
      // Advanced: precheck + maxTurns
      .child(h_flex().flex_none().gap(8)
        .child(v_flex().flex_1().min_w(0).gap(3).child(label("前置条件 Shell（可选，非0则跳过本次）")).child(inputBox(this.edPrecheck)))
        .child(v_flex().w(130).gap(3).child(label("满 N 轮自动归档")).child(inputBox(this.edMaxTurns)))))
      .child(scrollLane("sc-editor-scroll"));
  }

  runsPane(t, isWide) {
    const job = this.jobs.find((j) => j.id === this.selectedId) || this.firstJob();
    if (!job) {
      return v_flex().flex_1().h_full().min_w(0).min_h(0).p(16).gap(8)
        .when(!this.error, (e) => e
          .child(div().text_size(13).font_semibold().child("暂无定时任务"))
          .child(div().text_size(12).text_color(t.muted).child("点击右上角「+ 新建」创建第一个定时任务。所有运行默认复用单一持久会话，不污染会话列表。")));
    }
    const hasSessionOrTerm = Boolean(job.sessionId || job.liveTerminal);
    const actionBtns = h_flex().gap(5).items_center().flex_wrap()
      .child(h_flex().id("sc-rn-tog").flex_none().h(22).px(7).items_center().rounded(5).cursor_pointer().bg(job.enabled ? tint(t.ansi2, "22") : t.raised).text_size(11).text_color(job.enabled ? t.ansi2 : t.muted).hover((h) => h.bg(t.hover))
        .on_click((_e, cx) => this.toggleJob(job, cx)).child(job.enabled ? "已启用" : "已暂停"))
      .when(job.agent !== "shell" && hasSessionOrTerm, (e) => e.child(h_flex().id("sc-rn-open").flex_none().h(22).px(8).items_center().rounded(5).cursor_pointer().bg(tint(t.accent, "22")).text_size(11).text_color(t.accent).hover((h) => h.bg(tint(t.accent, "34")))
        .on_click((_e, cx) => this.openJobSession(job, cx)).child("💬 打开会话")))
      .when(hasSessionOrTerm, (e) => e.child(h_flex().id("sc-rn-rst").flex_none().h(22).px(7).items_center().rounded(5).cursor_pointer().bg(t.raised).text_size(11).text_color(t.muted).hover((h) => h.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { this.confirmAction = { kind: "reset", job }; cx.notify(); }).child("↻ 重置")))
      .child(h_flex().id("sc-rn-edit").flex_none().h(22).px(8).items_center().rounded(5).cursor_pointer().bg(t.raised).text_size(11).text_color(t.muted).hover((h) => h.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.openEditJob(job, cx)).child("✎ 编辑"))
      .child(h_flex().id("sc-rn-run").flex_none().h(22).px(8).items_center().rounded(5).cursor_pointer()
        .bg(job.running ? tint(t.ansi1, "22") : tint(t.ansi2, "22")).text_size(11).text_color(job.running ? t.ansi1 : t.ansi2)
        .on_click((_e, cx) => this.runOrStopJob(job, cx)).child(job.running ? "■ 停止" : "▶ 立即运行"))
      .child(h_flex().id("sc-rn-del").flex_none().h(22).px(7).items_center().rounded(5).cursor_pointer().bg(tint(t.ansi1, "16")).text_size(11).text_color(t.ansi1).hover((h) => h.bg(tint(t.ansi1, "2c")))
        .on_click((_e, cx) => { this.confirmAction = { kind: "delete", job }; cx.notify(); }).child("删除"));

    return v_flex().flex_1().h_full().min_w(0).min_h(0).overflow_hidden()
      .child(isWide
        ? h_flex().flex_none().px(12).py(6).gap(6).items_center().flex_wrap().border_b(1).border_color(t.border)
          .child(div().flex_1().min_w(100).truncate().font_semibold().text_size(12.5).child(`${job.name} · 运行记录`))
          .child(actionBtns)
        : v_flex().flex_none().px(10).py(6).gap(6).border_b(1).border_color(t.border)
          .child(h_flex().w_full().min_w(0).gap(6).items_center()
            .child(h_flex().id("sc-rn-back").flex_none().h(22).px(7).items_center().rounded(5).cursor_pointer().bg(t.raised).text_size(11).text_color(t.muted)
              .on_click((_e, cx) => { this.view = "list"; this.confirmAction = null; cx.notify(); }).child("← 返回"))
            .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(12.5).child(job.name)))
          .child(actionBtns))
      // Summary Bento strip
      .child(v_flex().flex_none().m(8).p(10).gap(4).rounded(8).border_1().border_color(t.border).bg(t.raised).shadow_xs()
        .child(div().w_full().min_w(0).truncate().text_size(11).text_color(t.muted).child(`调度: ${describeSchedule(job.schedule)}  ·  目录: ${job.cwd || "~"}${job.model ? `  ·  模型: ${job.model}` : ""}${job.reasoningEffort ? `  ·  推理: ${job.reasoningEffort}` : ""}`))
        .child(div().w_full().min_w(0).truncate().text_size(11).text_color(t.dim).child(`绑定会话: ${job.sessionId || job.liveTerminal || "尚未创建"}  ·  轮数: ${job.turnsInSession || 0}  ·  累计: ${job.runCount || 0} 次`))
        .when(Boolean(job.scheduleError), (e) => e.child(div().w_full().min_w(0).text_size(11).text_color(t.ansi1)
          .child(`时间写得不对：${job.scheduleError}。点「编辑」改好再保存。`)))
        .when(job.needsOk, (e) => e.child(div().w_full().min_w(0).text_size(11).text_color(t.blocked)
          .child("Agent 建或改的任务，会不经询问直接执行。点「编辑」看过内容，再点「已暂停」开启。")))
        .when((job.nextRuns || []).length > 0, (e) => e.child(div().w_full().min_w(0).truncate().text_size(10.5).text_color(t.accent)
          .child(`下次触发: ${job.nextRuns.slice(0, 3).map(formatRunTime).join("  ·  ")}`))))
      // Runs list
      .child(this.runsLoading
        ? div().flex_1().p(14).text_size(12).text_color(t.dim).child("正在加载运行记录…")
        : this.runs.length === 0
          ? div().flex_1().p(14).text_size(12).text_color(t.dim).child("还没有运行记录，点击「▶ 立即运行」测试一次。")
          : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
            .child(div().absolute().inset_0()
              .child(v_virtual_list("sc-runs-vlist", this.runs.length, RUN_ROW_H, (i) => `${this.runs[i].ts}-${i}`, (range) => {
                const out = [];
                for (let i = range.start; i < Math.min(this.runs.length, range.end); i++) {
                  const r = this.runs[i];
                  out.push(v_flex().w_full().min_w(0).h(RUN_ROW_H).flex_none().px(12).py(6).gap(3).border_b(1).border_color(t.border)
                    .when(Boolean(r.output), (e) => e.cursor_pointer().hover((h) => h.bg(t.hover)))
                    .child(h_flex().gap(8).items_center()
                      .child(div().flex_none().text_size(11).font_semibold().text_color(t[RUN_STATUS[r.status]?.color] ?? t.muted).child(`${r.status === "ok" || RUN_STATUS[r.status]?.bad ? "●" : "○"} ${RUN_STATUS[r.status]?.label ?? r.status}`))
                      .child(div().flex_none().text_size(10.5).text_color(t.muted).child(formatRunTime(r.ts)))
                      .child(div().flex_none().text_size(10).text_color(t.dim).child(`${((r.durationMs || 0) / 1000).toFixed(1)}s`))
                      .when(r.manual, (e) => e.child(div().flex_none().px(4).rounded(3).bg(t.raised).text_size(9.5).text_color(t.dim).child("手动")))
                      .when(Boolean(r.sessionId), (e) => e.child(div().flex_none().text_size(10).text_color(t.accent).child(`#${r.sessionId.slice(0, 8)}`)))
                      .child(div().flex_1())
                      .when(Boolean(r.output), (e) => e.child(div().flex_none().text_size(10.5).text_color(t.accent).child("完整输出 ↗"))))
                    .child(div().w_full().min_w(0).truncate().text_size(11).text_color(t.foreground).child(r.summary || "(无输出)")));
                }
                return out;
              }).track_scroll(this.runsScroll).size_full()
                .on_item_click((id) => { const r = this.runs.find((r, i) => `${r.ts}-${i}` === id); if (r?.output) openFile(r.output); })))
            .child(scrollLane("sc-runs-vlist")));
  }

  render(cx) {
    if (this.popup) return this.popup.render(cx);
    if (this.service) return div();
    const pendingPick = shared(MODEL_PICK_KEY);
    const expectedNonce = `${this.instanceId}:${this.menuNonce}`;
    if (pendingPick && !this.takingPick && pendingPick.nonce === expectedNonce && Date.now() - (pendingPick.at ?? 0) < 10000) {
      this.takingPick = true;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        try {
          const p = shared(MODEL_PICK_KEY);
          if (p && p.nonce === expectedNonce) {
            setShared(MODEL_PICK_KEY, null);
            this.applyModelPick(p);
          }
        } finally {
          this.takingPick = false;
          cx.notify();
        }
      });
    }
    if (this.view !== "edit") openKept(this, DRAFTS_KEY, cx, (kept, cx) => this.openKeptDraft(kept, cx));
    const t = theme();
    const zoom = Number(settings()?.zoom) || 1;
    const activeSp = (spaces() ?? []).find((s) => s.active) || null;
    const activeTabId = (activeSp?.tabs ?? []).find((tb) => tb.active)?.id || "";
    const isStandaloneNow = this.standalone || Boolean(activeTabId && (panes() ?? []).some((p) => p.tab === activeTabId && p.mod === "scheduler"));
    const cachedWide = isStandaloneNow ? schedCache.sizeByMode.wide : schedCache.sizeByMode.narrow;
    const wide = this.size?.width > 0 ? this.size.width / zoom : (cachedWide > 0 ? cachedWide : (isStandaloneNow ? 1280 : 380));
    this._renderedWide = wide;
    this._renderedStandalone = isStandaloneNow;
    const isWide = wide >= WIDE_MIN;
    const compactHeader = wide > 0 && wide < 400;
    const curLeftW = Math.max(260, Math.min(540, Math.min(wide - 320, this.leftWidth || LEFT_W)));
    const list = this.filteredJobs();
    const activeCount = this.jobs.filter((j) => j.enabled).length;
    const laOn = Boolean(this.launchAgent?.installed && this.launchAgent?.loaded);

    const pill = (id, label, on, fn, count = null) => h_flex().id(id).h(22).px(7).gap(3).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
      .when(on, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { if (fn(cx) !== false) cx.notify(); })
      .child(label)
      .when(count !== null, (e) => e.child(div().text_size(9.5).text_color(t.dim).child(String(count))));

    const header = h_flex().flex_none().h(36).px(10).gap(5).items_center().border_b(1).border_color(t.border)
      .child(svg("mods/scheduler/scheduler.svg").size(14).flex_none().text_color(t.accent))
      .child(div().font_semibold().text_size(13).child("定时任务"))
      .child(div().flex_none().px(5).h(18).flex().items_center().rounded(9).bg(t.raised).text_size(10).text_color(t.muted).child(`${activeCount}/${this.jobs.length}`))
      .child(div().flex_1())
      .when(Boolean(this.launchAgent?.supported), (e) => e.child(h_flex().id("sc-la").h(22).px(6).gap(4).flex_none().items_center().rounded(6).cursor_pointer()
        .bg(laOn ? tint(t.ansi2, "1f") : t.raised).text_size(10.5).text_color(laOn ? t.ansi2 : t.muted)
        .tooltip("macOS LaunchAgent：开启后重启电脑，不打开 Herdr 也会执行定时任务")
        .on_click((_e, cx) => this.toggleLaunchAgent(cx))
        .child(div().w(6).h(6).rounded(3).bg(laOn ? t.ansi2 : t.dim))
        .child(compactHeader ? (laOn ? "自启" : "未自启") : (laOn ? "后台自启: 开" : "后台自启: 关"))))
      .child(h_flex().id("sc-new").h(23).px(7).flex_none().items_center().rounded(6).cursor_pointer().bg(t.accent).text_size(11).font_semibold().text_color(t.background)
        .on_click((_e, cx) => this.openNewEditor(cx)).child(compactHeader ? "+" : "+ 新建"))
      .child(h_flex().id("sc-ref").h(23).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.refresh(cx)).child(this.loading ? svg(CHROME("spinner")).size(12).spin(900) : "↻"))
      .when(!isStandaloneNow, (e) => e.child(h_flex().id("sc-wide").h(23).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("在宽屏独立标签页打开（左右双栏编辑与日志）")
        .on_click(() => run("tabs-names.open-scheduler-tab")).child(compactHeader ? "↗" : "↗ 宽屏")))
      .when(isStandaloneNow, (e) => e.child(h_flex().id("sc-dock-sidebar").h(23).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("关闭宽屏标签并回落到右侧边栏")
        .on_click(() => run("tabs-names.dock-scheduler")).child(compactHeader ? "↙" : "↙ 侧边栏")));

    const listPane = v_flex().relative().when(isWide, (e) => e.flex_none().w(curLeftW).h_full().border_r(1).border_color(this.colDragging ? t.accent : t.border)).when(!isWide, (e) => e.flex_1().h_full()).min_w(0).min_h(0)
      .child(h_flex().flex_none().px(8).py(5).gap(4).items_center().border_b(1).border_color(t.border)
        .child(pill("sc-sc-all", "全部任务", this.scope === "all", () => { if (this.scope === "all") return false; this.scope = "all"; try { localStorage.setItem("sched.scope", "all"); } catch {} }, this.jobs.length))
        .child(pill("sc-sc-prj", "当前项目", this.scope === "project", () => { if (this.scope === "project") return false; this.scope = "project"; try { localStorage.setItem("sched.scope", "project"); } catch {} }))
        .child(h_flex().flex_1().min_w(60).h(22).pl(6).pr(3).gap(3).items_center().rounded(5).bg(t.raised).border_1().border_color(t.border)
          .child(Input.new(this.edJobSearch).flex_1().min_w(0).text_size(11).text_color(t.foreground))
          .when(Boolean(this.jobQuery || this.edJobSearch.value()), (x) => x.child(div().id("sc-jq-clear").flex_none().px(3).rounded(4).text_size(10).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("清空任务筛选")
            .on_click((_e, cx) => { cx.stop_propagation(); this.jobQuery = ""; this.edJobSearch.set_value(""); this.edJobSearch.focus(); cx.notify(); }).child("✕")))))
      .when(Boolean(this.saveError), (e) => e.child(div().flex_none().px(10).py(5).border_b(1).border_color(t.border).text_size(11).text_color(t.ansi1).child(this.saveError)))
      .child(this.error && !this.jobs.length
        ? v_flex().flex_1().p(14).gap(8)
          .child(div().text_size(12).text_color(t.ansi1).child(this.error))
          .child(pill("sc-err-retry", "↻ 重试连接", true, (cx) => this.refresh(cx)))
        : this.loading && !this.jobs.length
          ? div().flex_1().p(14).text_size(12).text_color(t.dim).child("正在加载定时任务…")
        : list.length === 0
          ? v_flex().flex_1().p(16).gap(6)
            .child(div().text_size(12.5).font_medium().text_color(t.muted).child(this.jobQuery ? "未找到匹配任务" : (this.scope === "project" && this.jobs.length ? "当前项目暂无定时任务" : "暂无定时任务")))
            .child(div().text_size(11).text_color(t.dim).child("支持单一持久会话、非连续多时段、自定义星期/日期与 Cron，点击「+ 新建」开始。"))
          : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
            .child(div().absolute().inset_0()
              .child(v_virtual_list("sc-jobs-vlist", list.length, CARD_H, (i) => list[i].id, (range) => {
                const out = [];
                for (let i = range.start; i < Math.min(list.length, range.end); i++) {
                  out.push(this.jobCard(t, list[i]));
                }
                return out;
              }).track_scroll(this.listScroll).size_full().on_item_click((id, cx) => this.loadRuns(id, cx))))
            .child(scrollLane("sc-jobs-vlist")))
      .when(this.watches.length > 0 || this.damagedWatches?.length > 0, (e) => e.child(this.watchList(t)))
      .when((activeCount > 0 || this.watches.some((w) => w.on)) && !laOn, (e) => e.child(div().flex_none().px(10).py(5).border_t(1).border_color(t.border).text_size(10.5).text_color(t.dim)
        .child(`电脑重启后，要先打开 Herdr，${activeCount ? "任务才会执行" : "才会接着盯"}`)))
      .when(isWide, (e) => e.child(div().id("sc-left-split").absolute().top(0).bottom(0).right(-4).w(7).cursor_col_resize()
        .hover((s) => s.bg(tint(t.accent, "35")))
        .on_mouse_down("left", (ev, cx) => {
          cx.stop_propagation();
          if (ev.click_count > 1) { this.leftWidth = null; try { localStorage.removeItem("sched.leftW"); } catch {} this.colDragging = null; cx.notify(); return; }
          this.colDragging = { x: ev.position.x, from: curLeftW };
          cx.notify();
        })));

    const rightPane = isWide ? (this.view === "edit" ? this.editorPane(t, true) : this.runsPane(t, true)) : null;

    return v_flex().id("scheduler").relative().size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(12.5)
      .track_focus(this.handle)
      .on_size_change((size, cx) => {
        if (this.size?.width === size.width && this.size?.height === size.height) return;
        const z = Number(settings()?.zoom) || 1;
        const nextW = size.width / z;
        if (nextW > 0) {
          if (this._renderedStandalone) schedCache.sizeByMode.wide = nextW;
          else schedCache.sizeByMode.narrow = nextW;
        }
        const sameRendered = this._renderedWide > 0 && Math.abs(nextW - this._renderedWide) < 1;
        const sameSize = this.size && Math.abs(this.size.width - size.width) < 1 && Math.abs(this.size.height - size.height) < 1;
        this.size = size;
        if (sameSize || sameRendered) return;
        cx.notify();
      })
      .on_key_down((e, cx) => {
        if (leaveKey(this, e, cx)) return;
        if (e.key === "escape") {
          if (this.confirmAction) { this.confirmAction = null; cx.stop_propagation(); cx.notify(); }
          else if (this.view === "edit") { leaveForm(this, cx, () => {}); cx.stop_propagation(); }
          else if (this.view !== "list") { this.view = "list"; cx.stop_propagation(); cx.notify(); }
        }
      })
      .when(Boolean(this.colDragging), (e) => e
        .on_window_mouse_move((m, cx) => {
          if (!this.colDragging) return;
          if (m.pressed_button !== "left") { this.colDragging = null; cx.notify(); return; }
          const want = this.colDragging.from + (m.position.x - this.colDragging.x) / zoom;
          this.leftWidth = Math.max(260, Math.min(540, Math.min(wide - 320, Math.round(want))));
          cx.notify();
        })
        .on_window_mouse_up("left", (_m, cx) => {
          if (this.leftWidth) try { localStorage.setItem("sched.leftW", String(this.leftWidth)); } catch {}
          this.colDragging = null;
          cx.notify();
        }))
      .child(header)
      .child(isWide
        ? h_flex().flex_1().w_full().min_w(0).min_h(0).items_stretch().child(listPane).child(rightPane)
        : (this.view === "edit" ? this.editorPane(t, false) : this.view === "runs" ? this.runsPane(t, false) : listPane))
      // Floating Confirm Modal (absolute centered overlay, ZERO layout shift + click-through guard)
      .when(Boolean(this.confirmAction), (e) => e.child(div().id("sc-cfm-modal").absolute().inset_0().flex().items_center().justify_center().bg("#00000038")
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.confirmAction = null; cx.notify(); })
        .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
        .child(v_flex().id("sc-cfm-card").w(350).p(16).gap(10).rounded(10).bg(t.popover).border_1().border_color(tint(t.ansi1, "55")).shadow_md()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .child(div().text_size(13).font_semibold().text_color(t.foreground)
            .child(this.confirmAction.kind === "delete" ? "确认删除定时任务？" : "确认重置绑定会话？"))
          .child(div().text_size(11.5).text_color(t.muted)
            .child(this.confirmAction.kind === "delete"
              ? `任务「${this.confirmAction.job.name}」将被移除，删除后底部可一键撤销恢复。`
              : `任务「${this.confirmAction.job.name}」下次运行将开启全新会话，旧会话自动归档隐藏。`))
          .child(h_flex().pt(4).gap(8).justify_end()
            .child(h_flex().id("sc-cfm-no").h(25).px(10).items_center().rounded(6).cursor_pointer().bg(t.raised).text_size(11.5).text_color(t.muted).hover((h) => h.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.confirmAction = null; cx.notify(); }).child("取消"))
            .child(h_flex().id("sc-cfm-ok").h(25).px(12).items_center().rounded(6).cursor_pointer().bg(t.ansi1).text_size(11.5).font_semibold().text_color(t.background).hover((h) => h.bg(tint(t.ansi1, "dd")))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.executeConfirmedAction(cx); }).child(this.confirmAction.kind === "delete" ? "确认删除" : "确认重置"))))))
      // Floating Undo Toast (absolute bottom, ZERO layout shift + click-through guard)
      .when(Boolean(this.undoJob), (e) => e.child(h_flex().id("sc-undo-toast").absolute().bottom(14).left(0).right(0).justify_center().px(12)
        .child(h_flex().max_w(460).px(12).h(36).gap(10).items_center().rounded(10).bg(t.popover).border_1().border_color(tint(t.accent, "55")).shadow_md()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .child(div().flex_none().w(7).h(7).rounded(4).bg(t.accent))
          .child(div().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(`已删除定时任务「${this.undoJob.job.name}」`))
          .child(h_flex().id("sc-undo-ok").h(23).px(9).flex_none().items_center().rounded(6).cursor_pointer().bg(t.accent).text_size(11).font_semibold().text_color(t.background)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.executeUndoDelete(cx); }).child("↩ 撤销"))
          .child(div().id("sc-undo-x").px(4).flex_none().cursor_pointer().text_size(11).text_color(t.dim).hover((h) => h.text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.undoSeq = (this.undoSeq || 0) + 1; this.undoJob = null; cx.notify(); }).child("✕")))))
      .when(Boolean(this.leaving), (e) => e.child(leaveQuestion(this, t)));
  }
}
