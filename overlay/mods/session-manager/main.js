// Orca-style Unified Agent CLI Session Manager for Herdr Desktop.
// - Loads ALL supported CLI sessions (Antigravity, Claude, Codex, OpenCode) via O(1) SWR cache.
// - Adaptive UI: docked right drawer (Stack Master-Detail) AND wide standalone 3-pane workspace.
// - Single click opens Session Detail (anti-misclick) with manual left-sidebar Space picker & instant preview.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, ScrollHandle, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import {
  appHome, checking, exec, focused, hc, home, machines, nextCommand, notify, panes, props, run, setShared, settings, shared, spaces, terminals, theme, window as app,
} from "herdr";
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import { draftState } from "./agent-draft.js";
import { setRestartLockMirror } from "./restart-lock.js";
import { runRemotePython } from "./remote-exec.js";
import { fileExists, findNodeBin, isWinPlatform } from "./platform-runtime.js";
import { findToolBin } from "./tool-bin.js";
import { buildSessionReference, formatHerdrLocation } from "./session-text.js";
import { resolveLiveSessionId } from "./session-ref.js";
import {
  LOCAL_SYNC_DEADLINE_MS, REMOTE_SYNC_DEADLINE_MS, REMOTE_SYNC_EXEC_TIMEOUT_MS, RUNNING_ELSEWHERE,
  agentMeta, buildSessionRows, buildShellResumeArgv, buildSpacePickerItems, buildSuspendedIdSet, canDeleteSession,
  captureLiveSessionOrigins, cleanSessionTitle, collectSessionsForProjects, collectSuspendCandidates, collectVisibleSessionKeys,
  computeSessionLayout, detectLiveSessionIds, extractTerminalMachine, formatRelativeTime,
  isConfirmedShell, isStaleInFlight, pendingSuspendSnapshot, getMachineSuspendSnapshot, getSuspendButtonState, groupSpacePickerItems, isRowMenuBadgeHit, isSuspendableAgentTerminal, isTerminalBusy, liveSessionKey, machinesFingerprint,
  mergeUndoState, nextRemoteBackoffMs, normalizeDir, normalizeMachine, normalizeSuspendStore, parseRecords,
  partitionBatchDelete, pickDefaultTargetSpaceId, planRemoteMachineSync, planSuspendRestoreBatches, prepareSessions, pruneStaleRemoteInFlight,
  parseResumeFromArgv, projectLabel, reconcileLiveTerminals, recordSessionOrigin, resolveActiveProjectDir, resolveHeaderSyncState, resolveRestoreTarget,
  resolveSessionOriginView, resolveSessionTitle, resolveSuspendedEntryAction, sessionItemKey, shellJoin, shouldAutoRefreshSessions, terminalStatusState, toggleBatchKey, unreadableRecords, withoutSkipPermissions,
} from "./core.js";
import { scrollLane } from "./scroll-lane.js";

const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;
// 2: a reload into this version drops commands an older one kept in memory.
const CACHE_KEY = "__herdrSessionManagerCache2";
const DETAIL_CACHE_KEY = "__herdrSessionDetailCache";
const DETAIL_CACHE_MAX = 256;
const SUSPEND_DEADLINE_MS = 90000;
const SWR_COOLDOWN_MS = 15000;
// Agents with a title of their own that session-ops.mjs can write.
const KEEPS_TITLE = new Set(["claude", "codex", "antigravity", "opencode"]);
const ROW_H = 52;
const PROJ_ROW_H = 28;
const TRASH_BTN_W = 44;
const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };

const cacheState = (globalThis[CACHE_KEY] ??= {});
if (!Array.isArray(cacheState.sessions)) cacheState.sessions = [];
if (!(cacheState.byMachine instanceof Map)) {
  cacheState.byMachine = new Map();
  if (cacheState.sessions.length) {
    cacheState.byMachine.set("", cacheState.sessions.map((s) => ({ ...s, machine: normalizeMachine(s.machine) })));
  }
  cacheState.ts = 0;
  cacheState.diskLoaded = false;
}
if (!(cacheState.remoteHomes instanceof Map)) cacheState.remoteHomes = new Map();
if (!(cacheState.remoteStatus instanceof Map)) cacheState.remoteStatus = new Map();
if (!(cacheState.machineInFlight instanceof Map)) cacheState.machineInFlight = new Map();
if (!(cacheState.diskHydratedMachines instanceof Set)) cacheState.diskHydratedMachines = new Set();
if (!(cacheState.pinnedTermLinks instanceof Map)) cacheState.pinnedTermLinks = new Map();
cacheState.seenPids ??= new Set();
if (!(cacheState.optimisticTabTitles instanceof Map)) cacheState.optimisticTabTitles = new Map();
if (!Array.isArray(cacheState.trashed)) cacheState.trashed = [];
if (!cacheState.spaceOrigins || typeof cacheState.spaceOrigins !== "object") cacheState.spaceOrigins = {};
if (typeof cacheState.spaceOriginsLoaded !== "boolean") cacheState.spaceOriginsLoaded = false;
if (!cacheState.suspendStore || typeof cacheState.suspendStore !== "object") cacheState.suspendStore = normalizeSuspendStore(null);
if (typeof cacheState.suspendLoaded !== "boolean") cacheState.suspendLoaded = false;
if (!(cacheState.suspendBusy instanceof Map)) cacheState.suspendBusy = new Map();
// What to tell the person while a record file can't be used: by machine for the list's own, and for the resume queue.
if (!(cacheState.damaged instanceof Map)) cacheState.damaged = new Map();
cacheState.damagedQueue ??= "";
if (!(cacheState.changing instanceof Map)) cacheState.changing = new Map(); // by machine: the last change of its records
if (typeof cacheState.suspendRev !== "number") cacheState.suspendRev = 0;
if (typeof cacheState.ts !== "number") cacheState.ts = 0;
if (typeof cacheState.source !== "string") cacheState.source = "";
if (typeof cacheState.diskLoaded !== "boolean") cacheState.diskLoaded = false;
if (typeof cacheState.rev !== "number") cacheState.rev = 0;
if (!cacheState.sizeByMode) cacheState.sizeByMode = { wide: 0, narrow: 0 };
// On module load / hot-reload, drop any inherited in-flight promises whose old View cx may be torn down,
// and clear orphaned syncing flags so a dead SSH RPC can never permanently wedge the UI on "同步中".
cacheState.inFlight = null;
cacheState.localInFlight = null;
cacheState.machineInFlight.clear();
for (const [mKey, st] of [...cacheState.remoteStatus.entries()]) {
  if (st?.syncing) cacheState.remoteStatus.set(mKey, { ...st, syncing: false });
}
if (!(globalThis[DETAIL_CACHE_KEY] instanceof Map)) globalThis[DETAIL_CACHE_KEY] = new Map();
const detailCache = globalThis[DETAIL_CACHE_KEY];
let cachedRemotePyScript = null;

function withDeadline(promise, ms, sleepFn, label = "sync timeout") {
  if (typeof sleepFn !== "function" || !(ms > 0)) return promise;
  promise.catch(() => {});
  return Promise.race([
    promise,
    Promise.resolve(sleepFn(ms)).then(() => {
      throw new Error(`${label} (${ms}ms)`);
    }),
  ]);
}

async function writeJsonFile(filePath, obj, pretty = false) {
  const dir = String(filePath || "").replace(/[/\\][^/\\]+$/, "");
  if (dir) await mkdir(dir, { recursive: true });
  const text = pretty ? JSON.stringify(obj, null, 2) + "\n" : JSON.stringify(obj);
  await writeFile(filePath, text, "utf8");
}

async function loadRemotePyScript() {
  if (cachedRemotePyScript) return cachedRemotePyScript;
  cachedRemotePyScript = await readFile(`${appHome()}/mods/session-manager/remote-agent.py`, "utf8");
  return cachedRemotePyScript;
}

function remoteCachePath(machine) {
  const safe = String(machine || "").replace(/[^A-Za-z0-9._-]+/g, "_");
  return `${appHome()}/data/session-manager/cache-remote-${safe}.json`;
}

function mergeMachineCaches() {
  const merged = [];
  for (const list of cacheState.byMachine.values()) {
    if (Array.isArray(list)) merged.push(...list);
  }
  merged.sort((a, b) => (Date.parse(b.timestamp || "") || 0) - (Date.parse(a.timestamp || "") || 0));
  cacheState.sessions = merged;
  return merged;
}

function setTrashed(machine, list) {
  cacheState.trashed = [
    ...cacheState.trashed.filter((s) => normalizeMachine(s.machine) !== machine),
    ...(Array.isArray(list) ? list : []).map((s) => ({ ...s, machine })),
  ];
}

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

async function findNode() {
  return findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });
}

// A pin, rename or delete made during a read may not be in what it read: then read again, once the change is written.
async function readAfterChanges(machine, read) {
  for (;;) {
    const last = cacheState.changing.get(machine);
    await last;
    const data = await read();
    if (cacheState.changing.get(machine) === last) return data;
  }
}

const cachePath = () => `${appHome()}/data/session-manager/cache.json`;
const overridesPath = () => `${appHome()}/data/session-manager/overrides.json`;
const spaceOriginsPath = () => `${appHome()}/data/session-manager/space-origins.json`;
const suspendedPath = () => `${appHome()}/data/session-manager/suspended.json`;

function syncByMachineCache(sessions) {
  const byM = new Map();
  for (const s of sessions ?? []) {
    const m = normalizeMachine(s?.machine);
    let arr = byM.get(m);
    if (!arr) { arr = []; byM.set(m, arr); }
    arr.push(s);
  }
  for (const k of cacheState.byMachine.keys()) {
    cacheState.byMachine.set(k, byM.get(k) ?? []);
  }
  for (const [k, arr] of byM.entries()) {
    cacheState.byMachine.set(k, arr);
  }
}

function activeSpaceFolder(forMachine = null, snap = null) {
  const spList = snap?.spacesList ?? (spaces() ?? []);
  const sp = spList.find((s) => s.active) || null;
  const spMachine = normalizeMachine(sp?.machine);
  if (forMachine !== null && forMachine !== "__ALL__" && normalizeMachine(forMachine) !== spMachine) {
    return "";
  }
  const allPanes = snap?.allPanes ?? (panes() ?? []);
  const f = snap?.foc !== undefined ? snap.foc : focused();
  const focusedPane = f?.pane ? allPanes.find((p) => p.pane === f.pane) : null;
  const effHome = spMachine ? (cacheState.remoteHomes.get(spMachine) || "") : home();
  if (spMachine) {
    const spTabs = new Set((sp?.tabs ?? []).map((tb) => tb.id));
    const ownedPane = focusedPane && !focusedPane.mod && focusedPane.cwd && spTabs.has(focusedPane.tab) ? focusedPane : null;
    const dir = normalizeDir(ownedPane ? ownedPane.cwd : (sp?.folder || ""));
    return dir;
  }
  return resolveActiveProjectDir({ focusedPane, focusedInfo: f, activeSpace: sp, allPanes, homeDir: effHome });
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
    this.detailScroll = ScrollHandle.new();
    this.size = null;

    this.sessions = cacheState.sessions;
    this.tabIdBySessionId = new Map();
    this.prepared = prepareSessions(this.sessions, home());
    this.sessionsByKey = new Map(this.prepared.map((s) => [sessionItemKey(s), s]));
    this.knownIdSet = new Set(this.prepared.map((s) => s.id));
    this.lastTermFp = "";
    this.lastMachineFp = machinesFingerprint(machines() ?? []);
    this.lastHostContextKey = "";
    this.liveCache = { fp: "", map: new Map(), key: "" };
    this.projFacetsCache = null;
    this.spacePickerCache = null;
    this.syncing = false;
    this.error = null;
    this.rev = cacheState.rev || 0;
    this.suspendRev = cacheState.suspendRev || 0;

    this.scope = localStorage.getItem("sm.scope") || "project"; // "project" | "all" | "archived" | "trash" (not kept across a restart)
    if (this.scope !== "project" && this.scope !== "all" && this.scope !== "archived") this.scope = "project";
    const initSp = (spaces() ?? []).find((s) => s.active) || null;
    this.selectedMachine = normalizeMachine(initSp?.machine);
    this.lastHostMachine = this.selectedMachine;
    this.selectedProject = "__CURRENT__";
    this.agentFilter = null;
    this.onlyLive = false;
    this.onlyPinned = false;
    this.showSubagents = false;
    this.showScheduled = false;
    this.includeHidden = false;
    this.openingGuard = new Map();
    this.query = "";
    this.projQuery = "";
    this.spaceQuery = "";
    this.renaming = null; // { key, session }
    this.renameAutoReconnect = false;
    this.reconnectingKeys = new Set();
    this.activeMenuKey = null;
    this.detailKey = null; // "agent:id" selected for detail view
    this.targetSpaceId = null; // manually selected Space ID or "__NEW__"
    this.targetSpaceManual = false;
    this.detailInFlight = new Set();
    this.opQueue = Promise.resolve();
    this.batchMode = false;
    this.selectedKeys = new Set();
    this.projBatchMode = false;
    this.selectedProjects = new Set();
    this.hitProjDeleteBadge = false;
    this.suspendModal = null; // { machine, groups: [{ machine, candidates, unsent, unread }], queued: machines with a queue }
    this.projectDeleteModal = null; // { items, skippedLiveCount, projectDirs, projectCount, projectName }
    this.armedDelete = null; // { scope: "batch-sessions" | "batch-projects", items, skippedLiveCount, projectDirs?, projectCount?, seq }
    this.armSeq = 0;
    this.undoSeq = 0;
    this.undoBanner = null; // { kind: "delete" | "archive", items: Session[], projectCount?, skippedLiveCount?, label: string }
    this.overlayClickGuardUntil = 0;
    this._lastRenderCtx = null;
    this.hitMenuBadge = false;
    this.leftWidth = Number(localStorage.getItem("sm.leftW")) || null;
    this.detailWidth = Number(localStorage.getItem("sm.detailW")) || null;
    this.colDragging = null; // { side: "left" | "right", x: number, from: number }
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
    this._pollTimer = cx.timer.every(5000, (cx) => {
      this.settleSuspended(cx);
      if (app()?.visible === false) return;
      const nowMs = Date.now();
      let healed = false;
      if (cacheState.localInFlight && isStaleInFlight(cacheState.localInFlight, nowMs, LOCAL_SYNC_DEADLINE_MS)) {
        cacheState.localInFlight = null;
        healed = true;
      }
      if (this._ensureLoading && this._ensureLoadingStartedAt > 0 && nowMs - this._ensureLoadingStartedAt >= LOCAL_SYNC_DEADLINE_MS + 2000) {
        this._ensureLoading = false;
        this._ensureLoadingStartedAt = 0;
        this.syncing = false;
        healed = true;
      }
      if (pruneStaleRemoteInFlight(cacheState.machineInFlight, cacheState.remoteStatus, nowMs, REMOTE_SYNC_DEADLINE_MS).changed) {
        healed = true;
      }
      const fp = this.terminalFingerprint();
      const fpChanged = fp !== this.lastTermFp;
      if (fpChanged) {
        this.lastTermFp = fp;
        this.rebuildPrepared({ broadcast: false });
        cx.notify();
      } else if (healed) {
        cx.notify();
      }
      const auto = shouldAutoRefreshSessions({
        prepared: this.prepared,
        liveMap: this.liveCache.map,
        cacheTs: cacheState.ts || 0,
        nowMs,
        swrMs: SWR_COOLDOWN_MS,
        fpChanged,
      });
      if (auto.refresh) {
        this.ensureLoaded(cx, { force: auto.force, silent: true });
      }
      const mfp = machinesFingerprint(machines() ?? []);
      if (mfp !== this.lastMachineFp) this.lastMachineFp = mfp;
      this.reconcileRemoteMachines(cx, { trigger: "auto" });
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        try {
          if (cmd === "refresh") {
            if (this.selectedMachine) {
              this.reconcileRemoteMachines(cx, { trigger: "manual", targetMachine: this.selectedMachine, notifyUser: true });
              this.ensureLoaded(cx, { force: false, silent: true });
            } else {
              this.ensureLoaded(cx, { force: true, notifyUser: true });
            }
          }
          else if (cmd === "toggle-suspend") this.toggleSuspendForMachine(this.selectedMachine, cx);
          else if (cmd === "suspend") this.toggleSuspendForMachine(this.selectedMachine, cx, "suspend");
          else if (cmd === "resume") this.toggleSuspendForMachine(this.selectedMachine, cx, "resume");
        } catch {}
      }
    });
  }

  close() {
    this._pollTimer?.cancel?.();
    this.scroll?.release?.();
    this.projScroll?.release?.();
    this.detailScroll?.release?.();
    this.input?.release?.();
    this.projInput?.release?.();
    this.spaceSearchInput?.release?.();
    this.renameInput?.release?.();
  }

  rebuildPrepared({ broadcast = true } = {}) {
    const rec = reconcileLiveTerminals({
      sessions: this.sessions ?? [],
      terminalsList: terminals() ?? [],
      panesList: panes() ?? [],
      spacesList: spaces() ?? [],
      homeDir: home(),
      includeRemote: true,
      pinnedLinks: cacheState.pinnedTermLinks,
      seenPids: cacheState.seenPids,
      optimisticTabTitles: cacheState.optimisticTabTitles,
    });
    this.prepared = prepareSessions(rec.sessions, home(), rec.liveTabTitles);
    // Here and not while drawing: the trash of all machines can take longer than Herdr lets a render run.
    if (cacheState.preparedTrash?.from !== cacheState.trashed) cacheState.preparedTrash = { from: cacheState.trashed, rows: prepareSessions(cacheState.trashed, home()) };
    this.sessionsByKey = new Map(this.prepared.map((s) => [sessionItemKey(s), s]));
    this.knownIdSet = new Set(this.prepared.map((s) => liveSessionKey(s.machine, s.id)));
    this.tabIdBySessionId = rec.tabIdBySessionId;
    this.spaceIdBySessionId = rec.spaceIdBySessionId;
    if (cacheState.spaceOriginsLoaded) {
      this.syncSessionOrigins(rec.spaceIdBySessionId);
    }
    // If detailKey was pointing to a synthetic live:<addr> that just promoted to a real disk session, migrate seamlessly
    if (this.detailKey && !this.sessionsByKey.has(this.detailKey)) {
      const mLive = /:live:(.+)$/.exec(this.detailKey);
      const promotedLk = mLive?.[1] ? cacheState.pinnedTermLinks.get(mLive[1]) : null;
      if (promotedLk) {
        const promoted = this.prepared.find((x) => !x._liveOnly && liveSessionKey(x.machine, x.id) === promotedLk);
        if (promoted) this.detailKey = sessionItemKey(promoted);
      }
    }
    const fp = this.terminalFingerprint();
    this.lastTermFp = fp;
    this.liveCache = { fp, map: rec.liveMap, key: [...rec.liveMap.keys()].sort().join(",") };
    this.projFacetsCache = null;
    this.planCache = null;
    this.rev = Math.max(this.rev, cacheState.rev || 0) + 1;
    cacheState.rev = this.rev;
    if (broadcast && !checking()) {
      setShared("session-manager.rev", { rev: cacheState.rev, at: Date.now() });
    }
  }

  terminalFingerprint(snap = null) {
    const terms = snap?.termsList ?? (terminals() ?? []);
    let s = "";
    for (let i = 0; i < terms.length; i++) {
      const t = terms[i];
      if (!t || (t.state && t.state !== "live")) continue;
      const fa = t.foreground?.argv;
      const ns = t.program?.shell === false && Array.isArray(t.argv) ? t.argv.join("\x1f") : "";
      s += `${t.address ?? t.id ?? ""}:${t.program?.key ?? t.agent ?? ""}:${terminalStatusState(t)}:${t.turn ?? 0}:${t.title ?? ""}:${t.cwd ?? ""}:${Array.isArray(fa) ? fa.join("\x1f") : ""}:${ns}|`;
    }
    const spList = snap?.spacesList ?? (spaces() ?? []);
    for (let i = 0; i < spList.length; i++) {
      const tabs = spList[i]?.tabs;
      if (!Array.isArray(tabs)) continue;
      for (let j = 0; j < tabs.length; j++) {
        const tb = tabs[j];
        if (tb?.named && tb.name) s += `#${tb.id}:${tb.name}`;
      }
    }
    return s;
  }

  persistSpaceOrigins() {
    if (checking() || !cacheState.spaceOriginsLoaded) return;
    writeJsonFile(spaceOriginsPath(), { version: 1, origins: cacheState.spaceOrigins }, true).catch(() => {});
  }

  syncSessionOrigins(spaceIdBySessionId = null) {
    if (!cacheState.spaceOriginsLoaded) return;
    const { origins, changed } = captureLiveSessionOrigins({
      sessions: this.prepared ?? [],
      spaceIdBySessionId: spaceIdBySessionId ?? this.spaceIdBySessionId,
      spacesList: spaces() ?? [],
      foldersModel: shared("space.folders"),
      existingOrigins: cacheState.spaceOrigins,
      homeDir: home(),
      nowMs: Date.now(),
    });
    if (changed) {
      cacheState.spaceOrigins = origins;
      this.persistSpaceOrigins();
    }
  }

  setOriginSpace(session, spaceId, cx, { force = false } = {}) {
    if (!session || !spaceId || spaceId === "__NEW__") return false;
    const m = normalizeMachine(session.machine);
    const effHome = m ? (session.remote_home || cacheState.remoteHomes.get(m) || "") : home();
    const { origins, changed } = recordSessionOrigin({
      session,
      spaceId,
      spacesList: spaces() ?? [],
      foldersModel: shared("space.folders"),
      existingOrigins: cacheState.spaceOrigins,
      homeDir: effHome,
      nowMs: Date.now(),
      force,
    });
    if (!changed) return false;
    cacheState.spaceOrigins = origins;
    if (cacheState.spaceOriginsLoaded) this.persistSpaceOrigins();
    if (force) {
      const view = resolveSessionOriginView(origins[sessionItemKey(session)], spaces() ?? [], shared("space.folders"), effHome);
      notify({ title: "会话管理", body: `已将原属位置更新为「${view.label}」`, level: "info", timeout: 2400 });
      cx?.notify?.();
    }
    return true;
  }

  setScope(next) {
    if (this.scope === next) return false;
    this.scope = next;
    this.selectedKeys.clear();
    this.armedDelete = null;
    this.projectDeleteModal = null;
    this.scroll.scroll_to_item(0);
    try { localStorage.setItem("sm.scope", next); } catch {}
    return true;
  }

  toggleFold(foldKey) {
    this.foldedProjects[foldKey] = !this.foldedProjects[foldKey];
    this.foldRev++;
    this.planCache = null;
    try { localStorage.setItem("sm.folded", JSON.stringify(this.foldedProjects)); } catch {}
  }

  async hydrateRemoteDiskCache(names = []) {
    let hydrated = false;
    for (const rawName of names) {
      const name = normalizeMachine(rawName);
      if (!name || cacheState.diskHydratedMachines.has(name)) continue;
      cacheState.diskHydratedMachines.add(name);
      try {
        const rawR = JSON.parse(await readFile(remoteCachePath(name), "utf8"));
        if (Array.isArray(rawR?.sessions)) {
          cacheState.byMachine.set(name, rawR.sessions.map((s) => ({ ...s, machine: name, resume_command: withoutSkipPermissions(s.resume_command) })));
          setTrashed(name, rawR.trashed);
          cacheState.damaged.set(name, rawR.damaged || "");
          if (rawR.homeDir) cacheState.remoteHomes.set(name, rawR.homeDir);
          hydrated = true;
        }
      } catch {}
    }
    return hydrated;
  }

  syncRemoteMachine(name, { force = false, sleepFn = null } = {}) {
    const mName = normalizeMachine(name);
    if (!mName) return Promise.resolve([]);
    const now = Date.now();
    const existingEntry = cacheState.machineInFlight.get(mName);
    if (existingEntry) {
      if (isStaleInFlight(existingEntry, now, REMOTE_SYNC_DEADLINE_MS)) {
        cacheState.machineInFlight.delete(mName);
      } else if (!force) {
        return existingEntry.promise;
      }
    }
    const prev = cacheState.remoteStatus.get(mName) || {};
    cacheState.remoteStatus.set(mName, {
      ok: Boolean(prev.ok),
      error: prev.error ?? null,
      offline: false,
      syncing: true,
      count: prev.count ?? (cacheState.byMachine.get(mName) || []).length,
      syncedAt: prev.syncedAt || 0,
      failCount: prev.failCount || 0,
      retryAfter: prev.retryAfter || 0,
    });
    const entry = { promise: null, startedAt: now, deadlineAt: now + REMOTE_SYNC_DEADLINE_MS };
    const p = (async () => {
      try {
        const pyText = await loadRemotePyScript();
        const r = await readAfterChanges(mName, () => withDeadline(
          runRemotePython(exec, mName, pyText, ["index", mName, "1000"], {
            timeout: REMOTE_SYNC_EXEC_TIMEOUT_MS,
            totalTimeout: REMOTE_SYNC_DEADLINE_MS,
            sleepFn,
          }),
          REMOTE_SYNC_DEADLINE_MS,
          sleepFn,
          `远程同步超时 (${mName})`,
        ));
        if (cacheState.machineInFlight.get(mName) !== entry) return cacheState.byMachine.get(mName) || [];
        if (r.code !== 0) throw new Error((r.stderr || "").trim().split("\n")[0] || `exit ${r.code}`);
        const data = JSON.parse((r.stdout || "").trim());
        const list = (Array.isArray(data?.sessions) ? data.sessions : []).map((s) => ({ ...s, machine: mName }));
        cacheState.byMachine.set(mName, list);
        setTrashed(mName, data?.trashed);
        cacheState.damaged.set(mName, data?.damaged || "");
        if (data?.homeDir) cacheState.remoteHomes.set(mName, data.homeDir);
        cacheState.remoteStatus.set(mName, {
          ok: true,
          error: null,
          offline: false,
          syncing: false,
          count: list.length,
          syncedAt: Date.now(),
          failCount: 0,
          retryAfter: 0,
        });
        writeJsonFile(remoteCachePath(mName), data, false).catch(() => {});
        return list;
      } catch (e) {
        if (cacheState.machineInFlight.get(mName) !== entry) return cacheState.byMachine.get(mName) || [];
        const failCount = (prev.failCount || 0) + 1;
        const retryAfter = Date.now() + nextRemoteBackoffMs(failCount);
        const existing = cacheState.byMachine.get(mName) || [];
        cacheState.remoteStatus.set(mName, {
          ok: false,
          error: String(e?.message ?? e),
          offline: false,
          syncing: false,
          count: existing.length,
          syncedAt: prev.syncedAt || 0,
          failCount,
          retryAfter,
        });
        return existing;
      }
    })().finally(() => {
      if (cacheState.machineInFlight.get(mName) === entry) {
        cacheState.machineInFlight.delete(mName);
        const curSt = cacheState.remoteStatus.get(mName);
        if (curSt?.syncing) cacheState.remoteStatus.set(mName, { ...curSt, syncing: false });
      }
    });
    entry.promise = p;
    cacheState.machineInFlight.set(mName, entry);
    return p;
  }

  reconcileRemoteMachines(cx, { trigger = "auto", targetMachine = null, notifyUser = false } = {}) {
    if (checking()) return;
    const now = Date.now();
    const pruned = pruneStaleRemoteInFlight(cacheState.machineInFlight, cacheState.remoteStatus, now, REMOTE_SYNC_DEADLINE_MS);
    const machinesList = machines() ?? [];
    const wantTarget = normalizeMachine(targetMachine);
    if (trigger === "manual" && wantTarget) {
      const mInfo = machinesList.find((m) => m && normalizeMachine(m.name) === wantTarget);
      if (mInfo && mInfo.layout !== "ready") {
        if (notifyUser) {
          notify({
            title: "会话管理",
            body: `远程机 ${wantTarget} 当前未连接 (${mInfo.layout || "offline"})`,
            level: "warning",
            timeout: 2600,
          });
        }
      }
    }
    const plan = planRemoteMachineSync({
      machinesList,
      remoteStatus: cacheState.remoteStatus,
      inFlight: new Set(cacheState.machineInFlight.keys()),
      diskHydrated: cacheState.diskHydratedMachines,
      knownCacheKeys: [
        ...cacheState.byMachine.keys(),
        ...cacheState.remoteStatus.keys(),
        ...cacheState.remoteHomes.keys(),
        ...cacheState.diskHydratedMachines,
      ],
      selectedMachine: this.selectedMachine,
      now,
      trigger,
      targetMachine,
    });
    const { toHydrate, toSync, markOffline, toRemove, fallbackSelectedMachine } = plan;
    if (!toHydrate.length && !toSync.length && !markOffline.length && !toRemove.length && fallbackSelectedMachine === null) {
      if (pruned.changed) cx.notify();
      return;
    }

    let syncChanged = pruned.changed;
    for (const name of markOffline) {
      const prev = cacheState.remoteStatus.get(name) || {};
      cacheState.machineInFlight.delete(name);
      cacheState.remoteStatus.set(name, {
        ok: Boolean(prev.ok),
        error: prev.error === "offline" ? null : (prev.error ?? null),
        offline: true,
        syncing: false,
        count: (cacheState.byMachine.get(name) || []).length,
        syncedAt: prev.syncedAt || 0,
        failCount: prev.failCount || 0,
        retryAfter: 0,
      });
      syncChanged = true;
    }
    for (const name of toRemove) {
      cacheState.machineInFlight.delete(name);
      cacheState.byMachine.delete(name);
      setTrashed(name, []);
      cacheState.remoteStatus.delete(name);
      cacheState.remoteHomes.delete(name);
      cacheState.diskHydratedMachines.delete(name);
      syncChanged = true;
    }
    const activeHostNow = normalizeMachine((spaces() ?? []).find((s) => s.active)?.machine);
    if (fallbackSelectedMachine !== null && this.selectedMachine !== activeHostNow) {
      this.selectedMachine = activeHostNow;
      this.selectedProject = "__CURRENT__";
      this.selectedKeys.clear();
      this.selectedProjects.clear();
      this.planCache = null;
      syncChanged = true;
    }
    if (syncChanged) {
      this.sessions = mergeMachineCaches();
      this.rebuildPrepared({ broadcast: toRemove.length > 0 });
      cx.notify();
    }

    if (toHydrate.length || toSync.length) {
      cx.spawn(async (cx2) => {
        if (toHydrate.length) {
          const hydrated = await this.hydrateRemoteDiskCache(toHydrate);
          if (hydrated) {
            this.sessions = mergeMachineCaches();
            this.rebuildPrepared({ broadcast: false });
            cx2.notify();
          }
        }
        if (toSync.length) {
          const sleepFn = (ms) => cx2.sleep(ms);
          const forceSync = trigger === "force" || trigger === "manual";
          const jobs = toSync.map((name) => this.syncRemoteMachine(name, { force: forceSync, sleepFn }));
          cx2.notify();
          await Promise.allSettled(jobs);
          this.sessions = mergeMachineCaches();
          this.rebuildPrepared({ broadcast: true });
          if (notifyUser && wantTarget && toSync.includes(wantTarget)) {
            const st = cacheState.remoteStatus.get(wantTarget);
            if (st?.ok) {
              notify({
                title: "会话管理",
                body: `已刷新 ${wantTarget}：共 ${st.count} 条会话`,
                level: "success",
                timeout: 2200,
              });
            } else if (st?.error) {
              notify({
                title: "会话管理",
                body: `远程同步失败 (${wantTarget})：${st.error}`,
                level: "error",
                timeout: 3600,
              });
            }
          }
          cx2.notify();
        }
      });
    }
  }

  ensureLoaded(cx, { force = false, notifyUser = false, silent = false } = {}) {
    if (checking()) return;
    const now0 = Date.now();
    if (this._ensureLoading && this._ensureLoadingStartedAt > 0 && now0 - this._ensureLoadingStartedAt >= LOCAL_SYNC_DEADLINE_MS + 2000) {
      this._ensureLoading = false;
      this._ensureLoadingStartedAt = 0;
      this.syncing = false;
    }
    if (this._ensureLoading) {
      if (force) this._pendingForceLoad = true;
      return;
    }
    this._ensureLoading = true;
    this._ensureLoadingStartedAt = now0;
    cx.spawn(async (cx) => {
      try {
      await cx.sleep(0);
      // Load suspended.json immediately so after a force-quit / cold restart `▶ 恢复 (N)` renders on Frame 1
      if (!cacheState.suspendLoaded) {
        try { await this.ensureSuspendStoreLoaded(); } catch {}
        if (Object.keys(cacheState.suspendStore.byMachine || {}).length > 0) {
          this.bumpSuspendRev();
          cx.notify();
        }
      }

      // Load space-origins.json BEFORE first capture so disk-pinned origins always take precedence
      if (!cacheState.spaceOriginsLoaded) {
        try {
          const rawOrig = JSON.parse(await readFile(spaceOriginsPath(), "utf8"));
          if (rawOrig?.origins && typeof rawOrig.origins === "object") {
            cacheState.spaceOrigins = { ...cacheState.spaceOrigins, ...rawOrig.origins };
          }
        } catch {}
        cacheState.spaceOriginsLoaded = true;
        if (this.detailKey && !this.targetSpaceManual) this.targetSpaceId = null;
      }

      // Tier 2: fast disk cache hydration (<5ms) for local + any connected remote machines
      const remoteList = (machines() ?? []).filter((m) => m && m.name);
      let hydrated = false;
      if (!cacheState.diskLoaded) {
        cacheState.diskLoaded = true;
        try {
          const raw = JSON.parse(await readFile(cachePath(), "utf8"));
          if (Array.isArray(raw?.sessions) && raw.sessions.length) {
            cacheState.byMachine.set("", raw.sessions.map((s) => ({ ...s, machine: normalizeMachine(s.machine), resume_command: withoutSkipPermissions(s.resume_command) })));
            setTrashed("", raw.trashed);
            cacheState.damaged.set("", raw.damaged || "");
            cacheState.ts = Number(raw.ts) || 0;
            cacheState.source = raw.source || "cache";
            hydrated = true;
          }
        } catch {}
      }
      if (remoteList.length) {
        const remoteHydrated = await this.hydrateRemoteDiskCache(remoteList.map((m) => m.name));
        if (remoteHydrated) hydrated = true;
      }
      if (hydrated) {
        this.sessions = mergeMachineCaches();
        this.rebuildPrepared({ broadcast: false });
        cx.notify();
      }

      // Always reconcile remote machines independently in the background — never couple local sync to SSH hosts!
      this.reconcileRemoteMachines(cx, { trigger: "auto" });

      const age = Date.now() - (cacheState.ts || 0);
      if (!force && (cacheState.byMachine.get("") || []).length > 0 && age < SWR_COOLDOWN_MS) {
        this.rebuildPrepared({ broadcast: false });
        cx.notify();
        return;
      }

      const sleepFn = (ms) => cx.sleep(ms);
      const now = Date.now();
      if (cacheState.localInFlight && isStaleInFlight(cacheState.localInFlight, now, LOCAL_SYNC_DEADLINE_MS)) {
        cacheState.localInFlight = null;
      }
      if (!cacheState.localInFlight) {
        const entry = { promise: null, startedAt: now, deadlineAt: now + LOCAL_SYNC_DEADLINE_MS };
        const p = (async () => {
          const node = await findNode();
          if (!node) throw new Error("Node.js not found");
          const outFile = cachePath();
          const args = [`${appHome()}/mods/session-manager/session-index.mjs`, outFile, "2000"];
          if (this.includeHidden) args.push("--include-hidden");
          if (force) args.push("--force");
          const data = await readAfterChanges("", async () => {
            const r = await withDeadline(
              exec(node, args, { timeout: LOCAL_SYNC_DEADLINE_MS - 2000 }),
              LOCAL_SYNC_DEADLINE_MS,
              sleepFn,
              "本地会话索引超时",
            );
            if (r.code !== 0) throw new Error(r.stderr?.trim() || `session-index failed (${r.code})`);
            return JSON.parse(await readFile(outFile, "utf8"));
          });
          const list = (Array.isArray(data?.sessions) ? data.sessions : []).map((s) => ({ ...s, machine: "" }));
          cacheState.byMachine.set("", list);
          setTrashed("", data?.trashed);
          cacheState.damaged.set("", data?.damaged || "");
          cacheState.ts = Number(data?.ts) || Date.now();
          cacheState.source = data?.source || "sqlite-direct";
          return mergeMachineCaches();
        })().finally(() => {
          if (cacheState.localInFlight === entry) cacheState.localInFlight = null;
        });
        entry.promise = p;
        cacheState.localInFlight = entry;
      }

      if (!silent || !this.sessions.length) {
        this.syncing = true;
        this.error = null;
        cx.notify();
      }
      try {
        this.sessions = await withDeadline(
          cacheState.localInFlight.promise,
          LOCAL_SYNC_DEADLINE_MS + 1000,
          sleepFn,
          "本地会话同步超时",
        );
        this.rebuildPrepared({ broadcast: true });
        if (notifyUser) {
          const liveCount = this.prepared.filter((s) => !canDeleteSession(s, this.liveCache.map)).length;
          notify({
            title: "会话管理",
            body: `已刷新：共 ${this.prepared.length} 条会话（${liveCount} 运行中）`,
            level: "success",
            timeout: 2200,
          });
        }
      } catch (e) {
        if (!this.sessions.length) this.error = String(e?.message ?? e);
        if (notifyUser) {
          notify({
            title: "会话管理",
            body: `本地刷新失败：${String(e?.message ?? e)}`,
            level: "error",
            timeout: 3400,
          });
        }
      } finally {
        this.syncing = false;
        cx.notify();
      }
      } finally {
        this._ensureLoading = false;
        this._ensureLoadingStartedAt = 0;
        if (this._pendingForceLoad) {
          this._pendingForceLoad = false;
          this.ensureLoaded(cx, { force: true, silent: true });
        }
      }
    });
  }

  getSpacePickerItems(sessionDir = "", machine = "") {
    const spList = spaces() ?? [];
    const folders = shared("space.folders");
    const wantMachine = normalizeMachine(machine);
    const normDir = normalizeDir(sessionDir);
    let spSig = `${wantMachine}|${normDir}|`;
    for (let i = 0; i < spList.length; i++) {
      const s = spList[i];
      if (!s || normalizeMachine(s.machine) !== wantMachine) continue;
      spSig += `${s.id}:${s.name || ""}:${s.folder || ""}:${s.active ? 1 : 0};`;
    }
    const fSig = folders?.root ? `${folders.root.length}:${folders.root.map((e) => (typeof e === "string" ? e : `${e?.id}:${e?.on || ""}:${e?.name}:${(e?.spaces || []).join(".")}`)).join(",")}` : "";
    const cacheKey = `${spSig}#${fSig}`;
    if (this.spacePickerCache?.key === cacheKey) return this.spacePickerCache.items;
    const effHome = wantMachine ? (cacheState.remoteHomes.get(wantMachine) || "") : home();
    const items = buildSpacePickerItems(spList, folders, normDir, effHome, wantMachine);
    this.spacePickerCache = { key: cacheKey, items };
    return items;
  }

  selectDetailSession(session, rows, cx) {
    if (!session) return;
    const key = sessionItemKey(session);
    this.detailKey = key;
    this.activeMenuKey = null;
    this.spaceQuery = "";
    try { this.spaceSearchInput.set_value(""); } catch {}
    this.detailScroll?.scroll_to_item?.(0);
    const spaceItems = this.getSpacePickerItems(session.directory, session.machine);
    const sMachine = normalizeMachine(session.machine);
    const effHome = sMachine ? (session.remote_home || cacheState.remoteHomes.get(sMachine) || "") : home();
    const originView = resolveSessionOriginView(cacheState.spaceOrigins?.[key], spaces() ?? [], shared("space.folders"), effHome);
    this.targetSpaceManual = false;
    this.targetSpaceId = pickDefaultTargetSpaceId(spaceItems, originView.exists ? originView.spaceId : null);
    this.loadDetailWithPrefetch(session, rows, cx);
    cx.notify();
  }

  loadDetailWithPrefetch(session, rows, cx) {
    if (checking() || !session) return;
    getDetailCached(session);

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
        const byMachine = new Map();
        for (const s of batch) {
          const m = normalizeMachine(s.machine);
          if (!byMachine.has(m)) byMachine.set(m, []);
          byMachine.get(m).push(s);
        }
        await Promise.all([...byMachine.entries()].map(async ([m, list]) => {
          const payload = list.map((s) => ({ agent: s.agent, id: s.id, source_path: s.source_path || "" }));
          let r = null;
          if (!m) {
            const node = await findNode();
            if (!node) return;
            const script = `${appHome()}/mods/session-manager/session-detail.mjs`;
            r = await exec(node, [script, JSON.stringify(payload)], { timeout: 10000 }).catch(() => null);
          } else {
            const pyText = await loadRemotePyScript();
            r = await runRemotePython(exec, m, pyText, ["detail", JSON.stringify(payload)], { timeout: 15000 }).catch(() => null);
          }
          if (r?.code === 0 && r.stdout) {
            const parsed = JSON.parse(r.stdout);
            const results = parsed?.results || {};
            for (let i = 0; i < list.length; i++) {
              const s = list[i];
              const res = results[`${String(s.agent).toLowerCase()}:${s.id}`] || results[sessionItemKey(s)];
              if (res) setDetailCached(s, res);
            }
          }
        }));
      } catch {} finally {
        for (let i = 0; i < batch.length; i++) this.detailInFlight.delete(detailCacheKey(batch[i]));
        cx.notify();
      }
    });
  }

  _sessionCopyInfo(session, liveMap) {
    const m = normalizeMachine(session?.machine);
    const lk = liveSessionKey(m, session?.id);
    const liveTerm = liveMap?.get(lk) || (!m ? liveMap?.get(session?.id) : null) || null;
    const addr = liveTerm ? String(liveTerm.address ?? liveTerm.id ?? "") : "";
    const paneObj = addr ? (panes() ?? []).find((p) => p.terminal === addr) || null : null;
    const tabId = paneObj?.tab || liveTerm?.labels?.["herdr.tab"] || "";
    const spaceObj = tabId ? (spaces() ?? []).find((sp) => (sp.tabs ?? []).some((tb) => tb.id === tabId)) || null : null;
    const rawId = session?._liveOnly ? resolveLiveSessionId(liveTerm) : String(session?.id ?? "").trim();
    const loc = formatHerdrLocation({ address: addr, machine: m, pane: paneObj?.pane || "", tab: tabId, space: spaceObj?.id || "" });
    const ref = buildSessionReference({
      title: session?.title || liveTerm?.title || "",
      agent: agentMeta(session?.agent)?.label || session?.agent || "",
      sessionId: rawId,
      address: addr,
      machine: m,
      pane: paneObj?.pane || "",
      tab: tabId,
      space: spaceObj?.id || "",
      cwd: session?.directory || liveTerm?.cwd || "",
    });
    return { rawId, loc, ref, addr };
  }

  copySessionRef(session, liveMap, cx) {
    const { ref } = this._sessionCopyInfo(session, liveMap);
    if (!ref) return;
    cx.write_to_clipboard(ref);
    notify({ title: "已复制跨会话引用", body: ref, level: "info", timeout: 2200 });
  }

  copySessionId(session, liveMap, cx) {
    const { rawId, loc } = this._sessionCopyInfo(session, liveMap);
    if (!rawId) {
      notify({ title: "会话 ID 暂不可用", body: loc.terminalRef ? `新会话尚未写入 ID，可复制位置 ID (${loc.terminalRef})` : "新会话尚未写入 ID", level: "warning", timeout: 2600 });
      return;
    }
    cx.write_to_clipboard(rawId);
    notify({ title: "已复制会话 ID", body: rawId, level: "info", timeout: 2200 });
  }

  copySessionLocation(session, liveMap, cx) {
    const { loc } = this._sessionCopyInfo(session, liveMap);
    if (!loc.terminalRef) return;
    cx.write_to_clipboard(loc.terminalRef);
    notify({ title: "已复制 Herdr 位置 ID", body: loc.terminalRef, level: "info", timeout: 2200 });
  }

  copyResumeCommand(session, cx) {
    const cmd = shellJoin(session?.resume_command);
    if (!cmd) return;
    cx.write_to_clipboard(cmd);
    notify({ title: "会话管理", body: "已复制恢复命令到剪贴板", level: "info", timeout: 2000 });
  }

  openSession(session, cx, { targetSpaceId = null } = {}) {
    if (!session) return;
    const m = normalizeMachine(session.machine);
    const lk = liveSessionKey(m, session.id);
    const liveTerm = this.liveCache.map?.get(lk)
      || (!m ? this.liveCache.map?.get(session.id) : null)
      || detectLiveSessionIds(terminals() ?? [], [lk]).get(lk)
      || (session._terminalAddr ? (terminals() ?? []).find((t) => String(t?.address ?? t?.id ?? "") === session._terminalAddr) : null)
      || null;
    if (session._liveOnly && liveTerm) {
      jumpToTerminal(liveTerm);
      return;
    }
    const effHome = m ? (session.remote_home || cacheState.remoteHomes.get(m) || "") : home();
    const target = resolveRestoreTarget({
      session,
      spacesList: spaces() ?? [],
      liveTerm,
      homeDir: effHome,
      targetSpaceId,
    });
    if (target.action === "jump") {
      jumpToTerminal(target.terminal);
      return;
    }
    // Not per Space: picking another one while the first is still starting would start it twice.
    const guardKey = sessionItemKey(session);
    if (Date.now() - (this.openingGuard.get(guardKey) || 0) < 5000) return;
    this.openingGuard.set(guardKey, Date.now());
    const dir = target.folder;
    cx.spawn(async (cx) => {
      // The list can be a minute old, and a second copy would write to the same session.
      const { ok, res } = await this.runSessionOp("running", { items: [{ agent: session.agent, id: session.id, machine: m }] }, null, cx, { silent: true });
      const running = res?.running.find((r) => r.agent === session.agent && r.id === String(session.id));
      if (!ok || running) {
        this.openingGuard.delete(guardKey);
        if (!running) return;
        const here = (terminals() ?? []).find((t) => extractTerminalMachine(t) === m && t.foreground?.pid === running.pid);
        if (here) jumpToTerminal(here);
        else notify({ title: "没有恢复", body: RUNNING_ELSEWHERE, level: "warning" });
        this.recheckRunning(m, cx);
        return;
      }
      const localWin = !m && isWinPlatform(app()?.platform);
      const testOpts = m ? { on: m, timeout: 5000 } : { timeout: 3000 };
      const exists = localWin
        ? await fileExists(dir)
        : await exec("test", ["-d", dir], testOpts).then((r) => r.code === 0, () => false);
      if (!exists) {
        notify({ title: "目录不存在", body: `${m ? `[${m}] ` : ""}${dir} 已被移除，无法恢复该会话。`, level: "warning" });
        return;
      }
      const argv = buildShellResumeArgv(session.resume_command, dir, {
        platform: localWin ? "windows" : (m ? "posix-remote" : ""),
        shell: !localWin && !m ? "sh" : "",
      });
      if (!argv.length) {
        notify({ title: "无法恢复会话", body: "该会话缺少可用的恢复命令。", level: "error" });
        return;
      }
      if (target.action === "tab.new") {
        // If this session currently holds an active suspended shell slot (`suspended.json`), resume it via
        // `spaces-sidebar.openSession` so `runOpen` restores in-place and prunes the suspended record.
        if (!targetSpaceId) {
          const suspEntries = cacheState.suspendStore?.byMachine?.[m]?.entries ?? [];
          const suspMatch = suspEntries.find((e) => String(e?.sessionId || "") === String(session.id)
            && String(e?.agent || "").toLowerCase() === String(session.agent || "").toLowerCase());
          if (suspMatch) {
            setShared("spaces-sidebar.openSession", {
              item: {
                key: sessionItemKey(session),
                id: String(session.id),
                agent: session.agent,
                machine: m,
                title: session.title || target.name,
              },
              space: suspMatch.spaceId || target.spaceId,
              at: Date.now(),
            });
            cx.notify();
            return;
          }
        }
        // Record origin ONLY for previously unrecorded legacy sessions; never overwrite an existing origin Space A!
        this.setOriginSpace(session, target.spaceId, cx, { force: false });
        run("space.select", { id: target.spaceId });
        run("tab.new", { space: target.spaceId, folder: dir, argv, name: target.name });
      } else {
        const spArgs = m ? { machine: m, folder: dir, argv, tab: target.tab } : { folder: dir, argv, tab: target.tab };
        run("space.new", spArgs);
      }
      cx.notify();
    });
  }

  findRawSession(s) {
    const key = sessionItemKey(s);
    return key ? (this.sessions.find((x) => sessionItemKey(x) === key) || null) : null;
  }

  runSessionOp(action, payload, onLocalUpdate, cx, { silent = false } = {}) {
    const task = async () => {
      const allItems = Array.isArray(payload?.items) ? payload.items : [];
      const groups = new Map();
      for (const it of allItems) {
        const m = normalizeMachine(it?.machine);
        if (!groups.has(m)) groups.set(m, []);
        groups.get(m).push(it);
      }
      if (!groups.size) groups.set("", []);

      const failed = [], running = [], failTitle = action === "rename" ? "标题没有改成，已恢复原样" : "操作失败";
      let anyNative = false;
      let totalAffected = 0;

      for (const [m, items] of groups.entries()) {
        const subPayload = { ...payload, items };
        let r;
        if (!m) {
          const node = await findNode();
          if (!node) {
            notify({ title: failTitle, body: "未找到 Node.js 运行时。", level: "error" });
            return { ok: false, res: null };
          }
          const script = `${appHome()}/mods/session-manager/session-ops.mjs`;
          r = await exec(node, [script, overridesPath(), cachePath(), action, JSON.stringify(subPayload)], { timeout: 15000 })
            .catch((e) => ({ code: 1, stderr: String(e) }));
        } else {
          const pyText = await loadRemotePyScript();
          r = await runRemotePython(exec, m, pyText, ["op", action, JSON.stringify(subPayload)], { timeout: 20000 })
            .catch((e) => ({ code: 1, stderr: String(e) }));
        }
        let parsed = null;
        try { parsed = JSON.parse((r.stdout || "").trim()); } catch {}
        if (r.code !== 0 || (!parsed && action !== "running")) {
          notify({ title: failTitle, body: (r.stderr || "").trim().split("\n").pop() || (r.code ? `session-ops exit ${r.code}` : "没有收到写入结果"), level: "error" });
          // A long reason is cut off there. The refreshed list has it in full when the records are damaged.
          this.recheckRunning(m, cx);
          return { ok: false, res: null };
        }
        for (const f of parsed?.failed ?? []) failed.push(sessionItemKey({ ...f, machine: m }));
        for (const r of parsed?.running ?? []) running.push({ ...r, machine: m });
        if (parsed?.nativeSynced) anyNative = true;
        totalAffected += Number(parsed?.affected) || 0;
      }

      const finalParsed = { ok: true, action, affected: totalAffected, failed, running, nativeSynced: anyNative };
      onLocalUpdate?.(finalParsed);
      if (!silent) {
        cacheState.sessions = this.sessions;
        this.rebuildPrepared();
        cx.notify();
      }
      return { ok: true, res: finalParsed };
    };
    const next = this.opQueue.then(task, task);
    this.opQueue = next.catch(() => {});
    if (action !== "running") for (const it of payload?.items ?? []) cacheState.changing.set(normalizeMachine(it?.machine), this.opQueue);
    return next;
  }

  togglePin(s, cx) {
    const nextPinned = !s.pinned;
    const raw = this.findRawSession(s);
    const prevPinned = Boolean(raw?.pinned);
    if (raw) {
      raw.pinned = nextPinned;
      cacheState.sessions = this.sessions;
      this.rebuildPrepared();
      cx.notify();
    }
    cx.spawn(async (cx) => {
      const { ok } = await this.runSessionOp(nextPinned ? "pin" : "unpin", { items: [{ agent: s.agent, id: s.id, machine: normalizeMachine(s.machine) }] }, null, cx, { silent: true });
      if (!ok && raw) {
        raw.pinned = prevPinned;
        cacheState.sessions = this.sessions;
        this.rebuildPrepared();
        cx.notify();
      }
    });
  }

  toggleArchive(s, cx) {
    const nextArchived = !(s.archived || s.hidden);
    const raw = this.findRawSession(s);
    const prevArch = Boolean(raw?.archived), prevHidden = Boolean(raw?.hidden);
    const prevUndo = this.undoBanner;
    this.activeMenuKey = null;
    if (raw) {
      raw.archived = nextArchived;
      raw.hidden = nextArchived;
      cacheState.sessions = this.sessions;
      this.rebuildPrepared();
    }
    if (nextArchived) {
      this.undoBanner = mergeUndoState(this.undoBanner, { kind: "archive", items: [s], label: "已归档 1 条会话" });
      this.scheduleUndoDismiss(cx);
    }
    cx.notify();
    cx.spawn(async (cx) => {
      const { ok } = await this.runSessionOp(nextArchived ? "archive" : "unarchive", { items: [{ agent: s.agent, id: s.id, machine: normalizeMachine(s.machine) }] }, null, cx, { silent: true });
      if (!ok) {
        if (raw) { raw.archived = prevArch; raw.hidden = prevHidden; cacheState.sessions = this.sessions; this.rebuildPrepared(); }
        this.undoBanner = prevUndo;
        cx.notify();
      } else if (!nextArchived) {
        notify({ title: "会话管理", body: "已从归档恢复该会话", level: "info", timeout: 2200 });
      }
    });
  }

  scheduleUndoDismiss(cx) {
    const seq = ++this.undoSeq;
    cx.timer.after(8000, (cx) => {
      if (this.undoSeq === seq && this.undoBanner) {
        this.undoBanner = null;
        cx.notify();
      }
    });
  }

  recheckRunning(machine, cx, { notifyUser = false } = {}) {
    if (machine) this.reconcileRemoteMachines(cx, { trigger: "manual", targetMachine: machine, notifyUser });
    else this.ensureLoaded(cx, { force: true, notifyUser, silent: !notifyUser });
  }

  armInlineDelete(scope, items, liveMap, cx, extra = {}) {
    const keys = new Set(items.map(sessionItemKey));
    const { deletable, skippedLive } = partitionBatchDelete(keys, this.sessions, liveMap);
    if (!deletable.length) {
      notify({ title: "无法删除", body: skippedLive.length ? "选中的会话正在运行中，请先关闭后再删除。" : "请先选择要删除的会话。", level: "warning" });
      return;
    }
    const seq = ++this.armSeq;
    this.armedDelete = {
      scope,
      items: deletable,
      skippedLiveCount: skippedLive.length,
      projectCount: extra.projectCount || 0,
      projectDirs: extra.projectDirs || null,
      seq,
    };
    this.projectDeleteModal = null;
    this.activeMenuKey = null;
    cx.timer.after(5000, (cx) => {
      if (this.armSeq === seq && this.armedDelete) {
        this.armedDelete = null;
        cx.notify();
      }
    });
    cx.notify();
  }

  requestDeleteSingleProject(dir, projectName, liveMap, cx) {
    if (!dir) return;
    const targets = collectSessionsForProjects([dir], this.sessions);
    if (!targets.length) {
      notify({ title: "会话管理", body: "所选项目下没有可删除的会话。", level: "info" });
      return;
    }
    const keys = new Set(targets.map(sessionItemKey));
    const { deletable, skippedLive } = partitionBatchDelete(keys, this.sessions, liveMap);
    if (!deletable.length) {
      notify({ title: "无法删除", body: "该项目下的会话均正在运行中，请先关闭后再删除。", level: "warning" });
      return;
    }
    this.projectDeleteModal = {
      items: deletable,
      skippedLiveCount: skippedLive.length,
      projectCount: 1,
      projectDirs: [dir],
      projectName: projectName || projectLabel(dir, home()).name,
    };
    this.armedDelete = null;
    this.activeMenuKey = null;
    cx.notify();
  }

  deleteSessionsImmediate(items, liveMap, cx, { visibleRows = [], isThreePane = false, projectCount = 0, projectDirs = null } = {}) {
    const keys = new Set(items.map(sessionItemKey));
    const { deletable, skippedLive } = partitionBatchDelete(keys, this.sessions, liveMap);
    if (!deletable.length) {
      notify({ title: "无法删除", body: skippedLive.length ? "选中的会话正在运行中，请先关闭后再删除。" : "请先选择要删除的会话。", level: "warning" });
      return;
    }
    const snapshots = deletable.map((x) => ({ ...x }));
    const delKeys = new Set(deletable.map(sessionItemKey));
    const itemsPayload = deletable.map((s) => ({ agent: s.agent, id: s.id, directory: s.directory, machine: normalizeMachine(s.machine), archived: Boolean(s.archived || s.hidden) }));
    const delDirs = projectDirs ? new Set(projectDirs.map(normalizeDir)) : null;
    const prevSessions = this.sessions;
    const prevDetailKey = this.detailKey;
    const prevSelectedProject = this.selectedProject;
    const prevUndo = this.undoBanner;
    const nextDetail = this.detailKey && delKeys.has(this.detailKey) ? null : this.detailKey;

    // TRUE 1-frame synchronous Optimistic UI: list removal + detail advance + Undo toast paint in ONE frame!
    this.armedDelete = null;
    this.projectDeleteModal = null;
    this.activeMenuKey = null;
    this.sessions = this.sessions.filter((x) => !delKeys.has(sessionItemKey(x)));
    cacheState.trashed = [...snapshots.map((x) => ({ ...x, deleted_at: Date.now() })), ...cacheState.trashed];
    for (const k of delKeys) this.selectedKeys.delete(k);
    this.detailKey = nextDetail;
    if (this.renaming && delKeys.has(sessionItemKey(this.renaming))) this.renaming = null;
    if (delDirs) {
      for (const d of delDirs) this.selectedProjects.delete(d);
      if (this.selectedProject && delDirs.has(normalizeDir(this.selectedProject))) this.selectedProject = "__ALL__";
    }
    cacheState.sessions = this.sessions;
    syncByMachineCache(this.sessions);
    this.rebuildPrepared();
    if (nextDetail !== prevDetailKey) {
      this.detailScroll?.scroll_to_item?.(0);
      if (nextDetail) {
        const nextSess = this.sessionsByKey.get(nextDetail);
        const remainingRows = visibleRows.filter((r) => r.type !== "session" || !delKeys.has(sessionItemKey(r.session)));
        if (nextSess) this.loadDetailWithPrefetch(nextSess, remainingRows, cx);
      }
    }
    const projPrefix = projectCount > 0 ? `${projectCount} 个项目（共 ${deletable.length} 条会话）` : `${deletable.length} 条会话`;
    this.undoBanner = mergeUndoState(this.undoBanner, {
      kind: "delete",
      items: snapshots,
      projectCount,
      skippedLiveCount: skippedLive.length,
      label: `已删除 ${projPrefix}`,
    });
    this.scheduleUndoDismiss(cx);
    cx.notify();

    // Persist delete to disk silently in background (0 extra repaints on success; full rollback on failure)
    cx.spawn(async (cx) => {
      const { ok, res } = await this.runSessionOp("delete", { items: itemsPayload }, null, cx, { silent: true });
      // Kept, because it turned out to be running somewhere else.
      const kept = ok ? new Set(res.failed) : delKeys;
      if (kept.size) {
        const curKeys = new Set(this.sessions.map(sessionItemKey));
        const restoreMissing = prevSessions.filter((x) => kept.has(sessionItemKey(x)) && !curKeys.has(sessionItemKey(x)));
        if (restoreMissing.length) {
          this.sessions = [...restoreMissing, ...this.sessions];
        }
        cacheState.trashed = cacheState.trashed.filter((x) => !kept.has(sessionItemKey(x)));
        this.detailKey = prevDetailKey;
        this.selectedProject = prevSelectedProject;
        const gone = snapshots.filter((x) => !kept.has(sessionItemKey(x)));
        this.undoBanner = gone.length ? mergeUndoState(prevUndo, { kind: "delete", items: gone, label: `已删除 ${gone.length} 条会话` }) : prevUndo;
        if (ok) {
          notify({ title: `${kept.size} 条会话没有删除`, body: RUNNING_ELSEWHERE, level: "warning" });
          for (const m of new Set(restoreMissing.map((x) => normalizeMachine(x.machine)))) this.recheckRunning(m, cx);
        }
        cacheState.sessions = this.sessions;
        syncByMachineCache(this.sessions);
        this.rebuildPrepared();
        cx.notify();
      }
    });
  }

  executeUndo(cx) {
    const u = this.undoBanner;
    if (!u?.items?.length) return;
    ++this.undoSeq;
    this.undoBanner = null;
    if (u.kind === "delete") { this.restoreSessions(u.items, cx); return; }
    const prevSessions = this.sessions;
    const itemsPayload = u.items.map((s) => ({ agent: s.agent, id: s.id, directory: s.directory, machine: normalizeMachine(s.machine) }));
    const keys = new Set(u.items.map(sessionItemKey));
    for (const s of this.sessions) {
      if (keys.has(sessionItemKey(s))) { s.archived = false; s.hidden = false; }
    }
    cacheState.sessions = this.sessions;
    syncByMachineCache(this.sessions);
    this.rebuildPrepared();
    cx.notify();

    cx.spawn(async (cx) => {
      const { ok } = await this.runSessionOp("unarchive", { items: itemsPayload }, null, cx, { silent: true });
      if (!ok) {
        this.sessions = prevSessions;
        cacheState.sessions = this.sessions;
        syncByMachineCache(this.sessions);
        this.rebuildPrepared();
        this.undoBanner = u;
        this.scheduleUndoDismiss(cx);
        cx.notify();
      }
    });
  }

  // The undo bar and the trash list both end here. A session that could not be put back stays in the list.
  restoreSessions(items, cx) {
    const without = (list, keys) => list.filter((s) => !keys.has(sessionItemKey(s)));
    const show = (sessions, trashed, cx) => {
      this.sessions = cacheState.sessions = sessions;
      cacheState.trashed = trashed;
      syncByMachineCache(sessions);
      this.rebuildPrepared();
      cx.notify();
    };
    const keys = new Set(items.map(sessionItemKey));
    const rows = cacheState.trashed;
    const view = { scope: this.scope, selectedProject: this.selectedProject };
    show([...items, ...without(this.sessions, keys)], without(rows, keys), cx);
    cx.spawn(async (cx) => {
      const { ok, res } = await this.runSessionOp("restore", {
        items: items.map((s) => ({ agent: s.agent, id: s.id, directory: s.directory, machine: normalizeMachine(s.machine) })),
      }, null, cx, { silent: true });
      const failed = ok ? new Set(res.failed) : keys;
      if (!failed.size) {
        notify({ title: "会话管理", body: `已恢复 ${items.length} 条会话`, level: "info", timeout: 2200 });
        return;
      }
      Object.assign(this, view);
      show(without(this.sessions, failed), [...rows.filter((s) => failed.has(sessionItemKey(s))), ...without(cacheState.trashed, failed)], cx);
      if (ok) notify({ title: `${failed.size} 条会话没能恢复`, body: "文件已被清理，或者原来的位置已经有同名文件。", level: "error" });
      // Takes the ones whose file is gone off the list.
      this.ensureLoaded(cx, { force: true, silent: true });
    });
  }

  runBatchArchive(archiveFlag, cx) {
    const targets = this.sessions.filter((s) => this.selectedKeys.has(sessionItemKey(s)));
    if (!targets.length) return;
    const itemsPayload = targets.map((s) => ({ agent: s.agent, id: s.id, machine: normalizeMachine(s.machine) }));
    const prevStates = targets.map((s) => ({ s, archived: s.archived, hidden: s.hidden }));
    const prevSelected = new Set(this.selectedKeys);
    const prevUndo = this.undoBanner;

    // Synchronous 1-frame Optimistic UI
    for (const { s } of prevStates) { s.archived = archiveFlag; s.hidden = archiveFlag; }
    this.selectedKeys.clear();
    this.armedDelete = null;
    this.rebuildPrepared();
    if (archiveFlag) {
      this.undoBanner = mergeUndoState(this.undoBanner, { kind: "archive", items: targets, label: `已归档 ${targets.length} 条会话` });
      this.scheduleUndoDismiss(cx);
    } else {
      notify({ title: "会话管理", body: `已批量取消归档 ${targets.length} 条会话`, level: "success", timeout: 2400 });
    }
    cx.notify();

    cx.spawn(async (cx) => {
      const { ok } = await this.runSessionOp(archiveFlag ? "archive" : "unarchive", { items: itemsPayload }, null, cx, { silent: true });
      if (!ok) {
        for (const { s, archived, hidden } of prevStates) { s.archived = archived; s.hidden = hidden; }
        this.selectedKeys = prevSelected;
        this.undoBanner = prevUndo;
        this.rebuildPrepared();
        cx.notify();
      }
    });
  }

  async runRestartWorker(action, payload, timeoutMs = 30000) {
    const node = await findNode();
    if (!node) return { ok: false, verified: false, code: "no-node", reason: "未找到 Node.js 运行时" };
    const dataDir = `${appHome()}/data/session-manager`;
    const reqFile = `${dataDir}/.restart-req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`;
    try {
      await mkdir(dataDir, { recursive: true });
      await writeFile(reqFile, JSON.stringify(payload ?? {}), "utf8");
      const r = await exec(node, [
        `${appHome()}/mods/session-manager/session-restart.mjs`,
        `${dataDir}/restarting.json`,
        action,
        reqFile,
      ], { timeout: timeoutMs }).catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));
      let parsed = null;
      try { parsed = JSON.parse((r.stdout || "").trim()); } catch {}
      return parsed && typeof parsed === "object"
        ? parsed
        : { ok: false, verified: false, code: "worker-parse-error", reason: (r.stderr || r.stdout || `restart worker exit ${r.code}`).trim().split("\n").pop() };
    } finally {
      await unlink(reqFile).catch(() => {});
    }
  }

  // What the last renames and restarts came to, for when somebody asks later: no title, id, folder or machine name.
  noteRename(s, result, restart = "") {
    const file = `${appHome()}/data/session-manager/recent-renames.json`;
    const entry = { at: new Date().toISOString(), agent: s.agent || "", remote: Boolean(normalizeMachine(s.machine)), result, restart };
    cacheState.renameLog = Promise.resolve(cacheState.renameLog).then(async () => {
      let log = [];
      try { log = JSON.parse(await readFile(file, "utf8")); } catch {}
      await writeJsonFile(file, [...(Array.isArray(log) ? log : []), entry].slice(-50), true);
    }).catch((e) => console.error(`recent-renames.json: ${e?.message ?? e}`));
  }

  /** Restarts the agent of `s` in its tab, says what came of it, and resolves to "ok" or the code of what stood in the way. */
  async reconnectLiveSession(s, cx, { fromRename = false, title = "" } = {}) {
    if (!s) return "no-session";
    const itemKey = sessionItemKey(s);
    const stop = (code, body, head = "没有重启") => {
      notify({ title: fromRename ? `标题已改并保存，会话${head}` : `会话${head}`, body, level: "warning", timeout: 4500 });
      if (!fromRename) this.noteRename(s, "reconnect", code);
      return code;
    };
    if (this.reconnectingKeys.has(itemKey)) return fromRename ? stop("already-restarting", "它正在重启中，请稍候。") : "already-restarting";
    const m = normalizeMachine(s.machine);
    const lk = liveSessionKey(m, s.id);
    const liveTerm = () => this.liveCache.map.get(lk) || (!m ? this.liveCache.map.get(s.id) : null);
    if (!liveTerm()) this.rebuildPrepared({ broadcast: false });
    const term = liveTerm();
    if (!term) return stop("no-terminal", "未找到该会话的运行中终端。");
    if (isTerminalBusy(term)) return stop("busy", "它正在执行任务，重启会打断它。空闲后可在详情页点「↻ 重连刷新标题」。");
    const parsedResume = !s._liveOnly && Array.isArray(s.resume_command) ? parseResumeFromArgv(s.resume_command) : null;
    const exactId = String(parsedResume?.sessionId || s.id || "").trim();
    if (s._liveOnly || !exactId || !Array.isArray(s.resume_command) || !s.resume_command.length) {
      return stop("no-resume-command", "该会话尚未生成可恢复命令，请先发送一条消息后再试。");
    }
    const address = String(term.address ?? term.id ?? "");
    const token = `ren-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const timings = { verifyPollMs: 150, settleVerifyMs: 350 };
    this.reconnectingKeys.add(itemKey);
    cx.notify();
    try {
      const typed = { exec, home: home(), appHome: appHome(), platform: app()?.platform, findNodeBin, findToolBin };
      const unsent = await draftState(hc, address, (ms) => cx.sleep(ms), undefined, typed);
      if (unsent) {
        return stop(unsent, `${unsent === "draft" ? "输入框里还有没发送的内容" : "没能读到它的屏幕，无法确认输入框里有没有没发送的内容"}，重启会丢掉这些内容。处理后可在详情页点「↻ 重连刷新标题」。`);
      }
      setRestartLockMirror(shared, setShared, address, { token, mode: "resume", startedAt: Date.now(), expiresAt: Date.now() + 120000 });
      const payload = {
        address,
        token,
        mode: "resume",
        machine: m,
        agent: s.agent || "",
        sessionId: exactId,
        targetArgv: s.resume_command,
        cwd: s.directory || "",
        expectedFgPid: term.foreground?.pid ?? null,
        abortIfEscalatedFromIdle: true,
        timings,
      };
      let res = await this.runRestartWorker("restart-shell-wrapped", payload, m ? 90000 : 45000);
      // Verification failed while the terminal is safely back at its shell: retry once automatically
      // instead of leaving the user stuck at a bare prompt (the exact symptom this path must prevent).
      if (!res?.ok && res?.code !== "exit-id-missing" && res?.retryAvailable && res?.retrySpec) {
        const retry = await this.runRestartWorker("retry-launch", {
          ...res.retrySpec,
          token: `${token}-retry`,
          timings,
        }, 20000);
        if (retry?.ok && retry?.verified) res = retry;
      }
      if (!res?.ok || !res?.verified) {
        return stop(res?.code || "unverified", `${res?.reason || "未能确认会话恢复"}${res?.shellAlive ? "（终端已回到 Shell）" : ""}`, "重启未完成");
      }
      const shown = title || s.title || "";
      notify({
        title: fromRename ? "标题已改并保存，会话已原位重启" : "会话已原位重启",
        body: `CLI 已重新读取标题${shown ? `：${shown}` : ""}`,
        level: "success",
        timeout: 3000,
      });
      if (!fromRename) this.noteRename(s, "reconnect", "ok");
      return "ok";
    } catch (e) {
      return stop("error", String(e?.message ?? e), "重启未完成");
    } finally {
      setRestartLockMirror(shared, setShared, address, null, { matchToken: token });
      this.reconnectingKeys.delete(itemKey);
      this.rebuildPrepared({ broadcast: true });
      cx.notify();
    }
  }

  bumpSuspendRev() {
    cacheState.suspendRev = (cacheState.suspendRev || 0) + 1;
    this.suspendRev = cacheState.suspendRev;
    if (!checking()) {
      setShared("session-manager.suspend", { rev: cacheState.suspendRev, at: Date.now() });
    }
  }

  async ensureSuspendStoreLoaded() {
    if (cacheState.suspendLoaded) return;
    const file = suspendedPath();
    try {
      const text = await readFile(file, "utf8").catch(async (e) => { if (await fileExists(file)) throw unreadableRecords(file, e); return "{}"; });
      cacheState.suspendStore = normalizeSuspendStore(parseRecords(text, file));
      cacheState.suspendLoaded = true;
      cacheState.damagedQueue = "";
    } catch (e) {
      cacheState.damagedQueue = String(e?.message ?? e);
      throw e;
    }
  }

  async runSuspendWorker(action, payload, timeoutMs = 90000) {
    const node = await findNode();
    if (!node) throw new Error("未找到 Node.js 运行时");
    const script = `${appHome()}/mods/session-manager/session-suspend.mjs`;
    const dataDir = `${appHome()}/data/session-manager`;
    const reqFile = `${dataDir}/.suspend-req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`;
    try {
      await mkdir(dataDir, { recursive: true });
      await writeFile(reqFile, JSON.stringify(payload ?? {}), "utf8");
      const r = await exec(node, [script, suspendedPath(), action, reqFile], { timeout: timeoutMs })
        .catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));
      let parsed = null;
      try { parsed = JSON.parse((r.stdout || "").trim()); } catch {}
      if (r.code !== 0 || !parsed?.ok) {
        throw new Error(parsed?.reason || (r.stderr || "").trim().split("\n").pop() || `suspend worker failed (${r.code})`);
      }
      return parsed;
    } finally {
      await unlink(reqFile).catch(() => {});
    }
  }

  clearSuspendSnapshot(machine, cx) {
    const m = normalizeMachine(machine);
    if (checking() || cacheState.suspendBusy.size) return;
    cacheState.suspendBusy.set(m, { phase: "loading", done: 0, total: 0 });
    cx.spawn(async (cx) => {
      try {
        const saved = await this.runSuspendWorker("save-state", { machine: m, snapshot: null }, 10000);
        if (saved?.store) cacheState.suspendStore = normalizeSuspendStore(saved.store);
        else delete cacheState.suspendStore.byMachine[m];
        notify({
          title: "已清空待恢复队列",
          body: `${m ? `[${m}] ` : ""}已丢弃挂起记录，不再显示恢复提示`,
          level: "info",
          timeout: 2400,
        });
      } catch (e) {
        notify({ title: "清空挂起记录失败", body: String(e?.message || e), level: "error", timeout: 4000 });
      } finally {
        cacheState.suspendBusy.delete(m);
        this.rebuildPrepared({ broadcast: true });
        this.bumpSuspendRev();
        cx.notify();
      }
    });
  }

  // An entry with a pid after the longest a suspend may take: that suspend was cut short.
  settleSuspended(cx) {
    if (checking() || cacheState.suspendBusy.size) return;
    const [m, snap] = Object.entries(cacheState.suspendStore.byMachine).find(([, s]) => s.entries.some((e) => e.pid) && Date.now() - s.suspendedAt > SUSPEND_DEADLINE_MS) ?? [];
    const terms = terminals() ?? [];
    if (!snap || !(machines() ?? []).some((x) => normalizeMachine(x.name) === m && x.layout === "ready") || !terms.some((t) => extractTerminalMachine(t) === m)) return;
    const stopped = pendingSuspendSnapshot(snap, terms)?.entries ?? [];
    cacheState.suspendBusy.set(m, { phase: "loading", done: 0, total: 0 });
    cx.spawn(async (cx) => {
      try {
        const saved = await this.runSuspendWorker("settle", { machine: m, running: snap.entries.filter((e) => !stopped.includes(e)).map((e) => e.address) }, 10000);
        cacheState.suspendStore = normalizeSuspendStore(saved.store);
      } catch {} finally {
        cacheState.suspendBusy.delete(m);
        this.bumpSuspendRev();
        cx.notify();
      }
    });
  }

  // `agreed`: the agents the person said yes to in the dialog. Without it, suspending only asks.
  // `next`: the machines to go on with after this one.
  toggleSuspendForMachine(machine, cx, requested = "toggle", agreed = null, next = []) {
    const m = normalizeMachine(machine);
    // All machines share one snapshot file. Reserve it before the first async read.
    if (checking() || cacheState.suspendBusy.size) return;
    cacheState.suspendBusy.set(m, { phase: "loading", done: 0, total: 0 });
    cx.spawn(async (cx) => {
      try {
        await this.ensureSuspendStoreLoaded();
        const snap = pendingSuspendSnapshot(getMachineSuspendSnapshot(cacheState.suspendStore, m), terminals() ?? []);
        if (snap && requested !== "suspend") await this.restoreSnapshot(m, cx, snap);
        else if (!snap && requested !== "resume") await this.captureSnapshot(m, cx, agreed);
      } catch (e) {
        notify({ title: "会话操作失败", body: String(e?.message || e), level: "error", timeout: 4500 });
        // The worker may have stopped some of them.
        cacheState.suspendLoaded = false;
        await this.ensureSuspendStoreLoaded().catch(() => {});
      } finally {
        cacheState.suspendBusy.delete(m);
        this.rebuildPrepared({ broadcast: true });
        this.bumpSuspendRev();
        if (next.length) this.toggleSuspendForMachine(next[0], cx, requested, agreed, next.slice(1));
        cx.notify();
      }
    });
  }

  suspendCandidates(m) {
    return collectSuspendCandidates({
      machine: m,
      spacesList: spaces() ?? [],
      panesList: panes() ?? [],
      terminalsList: terminals() ?? [],
      sessions: this.sessions ?? [],
      liveMap: this.liveCache.map,
      focusedInfo: focused(),
      homeDir: m ? (cacheState.remoteHomes.get(m) || "") : home(),
    });
  }

  async captureSnapshot(m, cx, agreed) {
    const captured = this.suspendCandidates(m);
    if (agreed) captured.candidates = captured.candidates.filter((c) => agreed.has(c.address));

    const others = agreed ? [] : ["", ...(machines() ?? []).filter((x) => x?.name && x.layout === "ready").map((x) => normalizeMachine(x.name))]
      .filter((x) => x !== m).map((x) => ({ machine: x, candidates: this.suspendCandidates(x).candidates })).filter((g) => g.candidates.length);
    // A machine that has a queue keeps it: suspending there again would replace it.
    const queued = others.map((g) => g.machine).filter((x) => pendingSuspendSnapshot(getMachineSuspendSnapshot(cacheState.suspendStore, x), terminals() ?? []));
    const groups = [{ machine: m, candidates: captured.candidates }, ...others].filter((g) => g.candidates.length && !queued.includes(g.machine));
    if (!groups.length) {
      notify({
        title: "会话管理",
        body: queued.length ? `${queued.map((x) => x || "这台电脑").join("、")} 还有待恢复的 Agent，先到那台设备的 Space 里恢复或清空` : `${m ? `[${m}] ` : ""}暂无运行中的 Agent 可挂起`,
        level: "info",
        timeout: 2400,
      });
      return;
    }

    if (!agreed) {
      cacheState.suspendBusy.set(m, { phase: "checking", done: 0, total: 0 });
      this.bumpSuspendRev();
      cx.notify();
      const typed = { exec, home: home(), appHome: appHome(), platform: app()?.platform, findNodeBin, findToolBin };
      this.suspendModal = {
        machine: m,
        queued,
        groups: await Promise.all(groups.map(async (g) => {
          const drafts = await Promise.all(g.candidates.map((c) => draftState(hc, c.address, (ms) => cx.sleep(ms), undefined, typed)));
          return { ...g, unsent: drafts.filter((d) => d === "draft").length, unread: drafts.filter((d) => d === "unread").length };
        })),
      };
      // Keys go to this panel now, not to the agent the person was typing to.
      this.handle.focus();
      return;
    }

    cacheState.suspendBusy.set(m, { phase: "suspending", done: 0, total: captured.candidates.length });
    this.bumpSuspendRev();
    cx.notify();

    const sessionsHint = (this.sessions ?? [])
      .filter((s) => s && !s._liveOnly && normalizeMachine(s.machine) === m && Array.isArray(s.resume_command) && s.resume_command.length)
      .slice(0, 400)
      .map((s) => ({
        id: s.id,
        agent: s.agent,
        machine: m,
        directory: s.directory || "",
        title: s.title || "",
        db_title: s.db_title || "",
        original_title: s.original_title || "",
        resume_command: s.resume_command,
        timestamp: s.timestamp || 0,
        message_count: Number(s.message_count) || 0,
      }));

    const res = await this.runSuspendWorker("suspend", {
      machine: m,
      activeSpace: captured.activeSpace,
      activeTab: captured.activeTab,
      focusedPane: captured.focusedPane,
      candidates: captured.candidates,
      sessionsHint,
      concurrency: 8,
    }, SUSPEND_DEADLINE_MS);

    if (res.store) {
      cacheState.suspendStore = normalizeSuspendStore(res.store);
    }

    // One-shot tab title lock for unnamed suspended tabs (replaces old session-park 2s polling):
    // preserves meaningful conversation titles on bare zsh tabs both while suspended and across force-quit restarts.
    if (res.snapshot?.entries?.length) {
      const liveTabsNow = new Map((spaces() ?? []).flatMap((sp) => (sp.tabs ?? []).map((tb) => [tb.id, tb])));
      let renamedAny = false;
      for (const ent of res.snapshot.entries) {
        if (!ent?.tab || ent.tabNamed || !ent.title) continue;
        const liveTb = liveTabsNow.get(ent.tab);
        if (liveTb && !liveTb.named && liveTb.name !== ent.title) {
          run("tab.rename", { id: ent.tab, name: ent.title });
          ent.tabName = ent.title;
          ent.tabNamed = true;
          renamedAny = true;
        }
      }
      if (renamedAny) {
        const updated = await this.runSuspendWorker("save-state", { machine: m, snapshot: res.snapshot }, 10000);
        if (updated?.store) cacheState.suspendStore = normalizeSuspendStore(updated.store);
      }
    }

    // Close genuine brand-new empty agents (no message sent, no session ID) cleanly via Space-guarded safeClose
    const livePanesNow = panes() ?? [];
    const liveTermsNow = new Map((terminals() ?? []).map(t => [t.address || t.id, t]));
    const emptyPaneIds = [];
    for (const item of res.emptyToClose ?? []) {
      if (!item?.shellAlive || !isConfirmedShell(liveTermsNow.get(item.address))) continue;
      const pane = livePanesNow.find(p => p.pane === item.pane && p.terminal === item.address && p.tab === item.tab);
      if (pane?.pane) emptyPaneIds.push(pane.pane);
    }
    if (emptyPaneIds.length > 0) {
      setShared("tabs-names.safeClose", {
        items: emptyPaneIds.map(paneId => ({ kind: "pane", paneId })),
        at: Date.now(),
      });
    }

    const parts = [];
    if (res.suspendedCount > 0) parts.push(`已挂起 ${res.suspendedCount} 个 Agent`);
    if (res.closedEmptyCount > 0) parts.push(`已关闭 ${res.closedEmptyCount} 个空白会话`);
    if (res.failedCount > 0) parts.push(`${res.failedCount} 个未能终止`);
    const prefix = m ? `[${m}] ` : "";
    notify({
      title: res.failedCount > 0 ? "部分 Agent 未能挂起" : "已挂起运行中 Agent",
      body: `${prefix}${parts.join("，") || "无变更"}${res.suspendedCount > 0 ? "（Space、标签页与分屏已保留）" : ""}`,
      level: res.failedCount > 0 ? "warning" : "success",
      timeout: 4200,
    });
  }

  async restoreSnapshot(m, cx, snap) {
    // Restart-safety: if user clicks Resume immediately after a force-quit / cold launch,
    // wait briefly until target machine's layout & Spaces finish hydrating so we restore in-place instead of duplicating Spaces.
    for (let w = 0; w < 16; w++) {
      const mList = machines() ?? [];
      const targetMachineInfo = mList.find((x) => normalizeMachine(x?.name) === m);
      const ready = targetMachineInfo ? targetMachineInfo.layout === "ready" : mList.length > 0;
      const hasSpaces = (spaces() ?? []).some((s) => normalizeMachine(s.machine) === m);
      if (ready && hasSpaces) break;
      await cx.sleep(250);
    }

    if (m && !(machines() ?? []).some(x => normalizeMachine(x.name) === m && x.layout === "ready")) throw new Error("远端尚未就绪，请连接后重试");
    const spacesListInit = spaces() ?? [];
    const activeSpInit = spacesListInit.find((s) => s.active && normalizeMachine(s.machine) === m) || null;
    const activeTbInit = activeSpInit?.tabs?.find((tb) => tb.active) || null;
    const focInit = focused();

    const { batches, total } = planSuspendRestoreBatches(snap.entries, {
      activeSpace: activeSpInit?.id || snap.activeSpace || null,
      activeTab: activeTbInit?.id || snap.activeTab || null,
      focusedPane: focInit?.pane || snap.focusedPane || null,
      batchSize: 4,
    });
    if (!total) {
      await this.runSuspendWorker("save-state", { machine: m, snapshot: null }, 10000);
      delete cacheState.suspendStore.byMachine[m];
      this.bumpSuspendRev();
      cx.notify();
      return;
    }

    // Suspended here, and since then opened somewhere else.
    const { ok, res } = await this.runSessionOp("running", { items: [{ machine: m }] }, null, cx, { silent: true });
    if (!ok) return;
    const elsewhere = new Set(res.running.map((r) => r.id));

    cacheState.suspendBusy.set(m, { phase: "resuming", done: 0, total });
    this.bumpSuspendRev();
    cx.notify();

    const entryKey = (e) => e.address || e.pane || e.tab || e.sessionId || e.resumeCommand;
    const remaining = new Map(snap.entries.map((e) => [entryKey(e), e]));
    const claimedAddresses = new Set();
    let restored = 0;
    let alreadyLive = 0;
    let recreated = 0;
    let failed = 0;
    let done = 0;
    const failReasons = new Set();

    for (let b = 0; b < batches.length; b++) {
      if (b > 0) await cx.sleep(450);

      const batch = batches[b];
      const inPlaceItems = [];
      const recreateItems = [];

      const curSpaces = spaces() ?? [];
      const curPanes = panes() ?? [];
      const curTerms = terminals() ?? [];

      for (let i = 0; i < batch.length; i++) {
        const entry = batch[i];
        const key = entryKey(entry);
        const act = resolveSuspendedEntryAction(entry, {
          spacesList: curSpaces,
          panesList: curPanes,
          terminalsList: curTerms,
          claimedAddresses,
        });
        if (act.action === "already-live") {
          alreadyLive++;
          done++;
          remaining.delete(key);
        } else if (elsewhere.has(entry.sessionId)) {
          failed++;
          done++;
          failReasons.add("正在别处运行");
        } else if (act.action === "in-place") {
          inPlaceItems.push({ key, entry, act });
        } else if (act.action === "tab.new" || act.action === "space.new") {
          recreateItems.push({ key, entry, act });
        } else {
          failed++;
          done++;
        }
      }

      if (inPlaceItems.length > 0) {
        const sendRes = await this.runSuspendWorker("send-batch", {
          items: inPlaceItems.map((it) => ({
            address: it.act.address,
            command: it.act.command,
            sessionId: it.entry.sessionId,
            agent: it.entry.agent,
            title: it.entry.title,
            prompt: it.entry.prompt,
            pid: it.entry.pid,
          })),
        }, 30000).catch(() => ({ ok: false, results: [] }));
        const byAddr = new Map((sendRes.results ?? []).map((r) => [r.address, r]));
        const liveTabsFlat = (spaces() ?? []).flatMap((sp) => sp.tabs ?? []);

        for (const it of inPlaceItems) {
          const r = byAddr.get(it.act.address);
          if (r?.ok) {
            if (r.alreadyLive) alreadyLive++;
            else restored++;
            remaining.delete(it.key);
            done++;
            if (it.act.tabId && it.act.tabName) {
              const liveTab = liveTabsFlat.find((tb) => tb.id === it.act.tabId);
              if (liveTab && (it.act.tabNamed || !liveTab.named) && liveTab.name !== it.act.tabName) {
                run("tab.rename", { id: it.act.tabId, name: it.act.tabName });
              }
            }
          } else if (r?.reason === "terminal-closed" || r?.reason === "terminal-occupied" || r?.reason === "terminal-busy") {
            // Terminal disappeared or became occupied/busy mid-resume -> fall back to recreating tab in original Space
            const fallbackAct = resolveSuspendedEntryAction(it.entry, {
              spacesList: spaces() ?? [],
              panesList: [],
              terminalsList: [],
            });
            if (fallbackAct.action === "tab.new" || fallbackAct.action === "space.new") {
              recreateItems.push({ key: it.key, entry: it.entry, act: fallbackAct });
            } else {
              failed++;
              if (r?.reason) failReasons.add(r.reason);
              done++;
            }
          } else {
            failed++;
            if (r?.reason) failReasons.add(r.reason);
            done++;
          }
        }
      }

      for (let rIdx = 0; rIdx < recreateItems.length; rIdx++) {
        const { key, act } = recreateItems[rIdx];
        if (rIdx > 0) await cx.sleep(120);
        if (act.action === "tab.new") {
          run("tab.new", {
            space: act.spaceId,
            name: act.name || undefined,
            folder: act.folder || undefined,
            argv: act.argv,
            focus: false,
          });
          recreated++;
          remaining.delete(key);
          done++;
        } else if (act.action === "space.new") {
          run("space.new", {
            ...(act.machine ? { machine: act.machine } : {}),
            name: act.name || undefined,
            folder: act.folder || undefined,
            tab: act.tab || undefined,
            argv: act.argv,
            focus: false,
          });
          recreated++;
          remaining.delete(key);
          done++;
        } else {
          failed++;
          done++;
        }
      }

      cacheState.suspendBusy.set(m, { phase: "resuming", done, total });
      const leftArr = [...remaining.values()];
      const nextSnap = leftArr.length > 0 ? { ...snap, entries: leftArr } : null;
      const saved = await this.runSuspendWorker("save-state", { machine: m, snapshot: nextSnap }, 10000);
      if (saved?.store) cacheState.suspendStore = normalizeSuspendStore(saved.store);

      this.bumpSuspendRev();
      cx.notify();
    }

    // Restore exact pre-suspend Space / Tab / Pane focus if still present
    const finalSpaces = spaces() ?? [];
    const finalPanes = panes() ?? [];
    const origSp = snap.activeSpace ? finalSpaces.find((sp) => sp.id === snap.activeSpace) : null;
    if (origSp) {
      run("space.select", { id: origSp.id });
      if (snap.activeTab && (origSp.tabs ?? []).some((tb) => tb.id === snap.activeTab)) {
        run("tab.select", { id: snap.activeTab });
      }
    }
    if (snap.focusedPane && finalPanes.some((p) => p.pane === snap.focusedPane)) {
      run("pane.focus", { pane: snap.focusedPane });
    }

    const okTotal = restored + alreadyLive + recreated;
    const prefix = m ? `[${m}] ` : "";
    const detailParts = [];
    if (restored > 0) detailParts.push(`原位 ${restored}`);
    if (recreated > 0) detailParts.push(`重建 ${recreated}`);
    if (alreadyLive > 0) detailParts.push(`已存活 ${alreadyLive}`);
    if (failReasons.has("正在别处运行")) this.recheckRunning(m, cx);
    const failSuffix = failReasons.size > 0 ? ` [${[...failReasons].join(", ")}]` : "";
    notify({
      title: failed > 0 ? "部分挂起 Agent 恢复失败" : "已恢复全部挂起 Agent",
      body: failed > 0
        ? `${prefix}已恢复 ${okTotal}/${total} 个，${failed} 个未成功${failSuffix}（可重试恢复或点击旁侧 × 清空队列）`
        : `${prefix}已恢复 ${okTotal} 个 Agent（${detailParts.join("，")}），Space 与标签页已原样还原`,
      level: failed > 0 ? "warning" : "success",
      timeout: 4500,
    });
  }

  /** Whether a restart can show a new title of `s`, which runs in `term`. */
  canShowTitle(s, term) {
    return Boolean(term && KEEPS_TITLE.has(s.agent) && (s._liveOnly ? Number(term.turn) > 0 : s.resume_command?.length > 0));
  }

  startRename(s, cx) {
    this.activeMenuKey = null;
    this.renaming = s;
    const m = normalizeMachine(s?.machine);
    const lk = s ? liveSessionKey(m, s.id) : "";
    const term = lk ? (this.liveCache.map.get(lk) || (!m ? this.liveCache.map.get(s.id) : null)) : null;
    this.renameAutoReconnect = Boolean(s && this.canShowTitle(s, term) && !isTerminalBusy(term));
    this.renameInput.set_value(s.title || "");
    this.renameInput.focus();
    cx.notify();
  }

  /** Reads the list of machine `m` again and gives the listed session that runs in the terminal at `address`, if one can be told. */
  async findSessionOf(address, m, cx) {
    if (m) {
      await this.syncRemoteMachine(m, { force: true, sleepFn: (ms) => cx.sleep(ms) });
    } else {
      const node = await findNode();
      if (!node) throw new Error("未找到 Node.js 运行时");
      const args = [`${appHome()}/mods/session-manager/session-index.mjs`, cachePath(), "2000", "--force"];
      if (this.includeHidden) args.push("--include-hidden");
      const data = await readAfterChanges("", async () => {
        const r = await exec(node, args, { timeout: 15000 });
        if (r.code !== 0) throw new Error((r.stderr || "").trim().split("\n").pop() || `session-index exit ${r.code}`);
        const text = await readFile(cachePath(), "utf8");
        try { return JSON.parse(text); } catch { throw new Error("会话索引读不出来"); }
      });
      cacheState.byMachine.set("", (Array.isArray(data?.sessions) ? data.sessions : []).map((x) => ({ ...x, machine: "" })));
      setTrashed("", data?.trashed);
      cacheState.ts = Number(data?.ts) || Date.now();
    }
    this.sessions = mergeMachineCaches();
    this.rebuildPrepared({ broadcast: true });
    const lk = cacheState.pinnedTermLinks.get(address);
    return (lk && this.prepared.find((x) => !x._liveOnly && liveSessionKey(x.machine, x.id) === lk)) || null;
  }

  commitRename(cx) {
    const s = this.renaming;
    if (!s) return;
    const next = this.renameInput.value().trim();
    const autoReconnect = Boolean(this.renameAutoReconnect);
    this.renaming = null;
    this.renameAutoReconnect = false;
    const restoredDefault = resolveSessionTitle({ ...s, db_title: "", title: s.original_title, original_title: s.original_title });
    const updatedTitle = next ? cleanSessionTitle(next, next) : restoredDefault;

    const m = normalizeMachine(s.machine);
    const lk = liveSessionKey(m, s.id);
    const liveTerm = this.liveCache.map.get(lk) || (!m ? this.liveCache.map.get(s.id) : null) || null;
    const liveAddr = String(liveTerm?.address ?? liveTerm?.id ?? s._terminalAddr ?? "");
    if (!s._liveOnly && liveAddr) cacheState.pinnedTermLinks.set(liveAddr, lk);

    // The tab shows the new title at once: in the tab bar, and in the Agents sidebar.
    const tabIds = new Set(this.tabIdBySessionId.get(lk) || (!m ? this.tabIdBySessionId.get(s.id) : null) || []);
    if (s._tabId) tabIds.add(s._tabId);
    const labels = [];
    for (const tb of (spaces() ?? []).flatMap((sp) => sp?.tabs ?? [])) {
      if (!tabIds.has(tb?.id)) continue;
      const was = tb.named ? tb.name : "", set = { name: updatedTitle, at: Date.now(), was };
      labels.push({ id: tb.id, was, set });
      cacheState.optimisticTabTitles.set(tb.id, set);
      run("tab.rename", { id: tb.id, name: updatedTitle });
    }
    const undo = [];
    const retitle = (session) => {
      const raw = this.findRawSession(session);
      if (!raw) return;
      const { db_title, title, _hasCustomTitle, is_empty } = raw;
      undo.push(() => Object.assign(raw, { db_title, title, _hasCustomTitle, is_empty }));
      Object.assign(raw, { db_title: next ? updatedTitle : "", title: updatedTitle, _hasCustomTitle: Boolean(next) }, next ? { is_empty: false } : {});
    };
    const redraw = () => {
      cacheState.sessions = this.sessions;
      this.rebuildPrepared({ broadcast: true });
      cx.notify();
    };
    retitle(s);
    redraw();

    cx.spawn(async (cx) => {
      let real = s;
      if (s._liveOnly) {
        let why = "";
        try { real = await this.findSessionOf(liveAddr, m, cx); } catch (e) { real = null; why = `（${e?.message ?? e}）`; }
        if (!real) {
          notify({ title: "只改了标签", body: `没能确认这个终端里是哪个会话${why}，所以标题没有存进会话记录，CLI 也没有重启。在里面发一条消息后可再改一次。`, level: "warning", timeout: 5000 });
          this.noteRename(s, "label-only");
          return;
        }
        if (this.detailKey === sessionItemKey(s)) this.detailKey = sessionItemKey(real);
        retitle(real);
        redraw();
      }
      const item = { agent: real.agent, id: real.id, directory: real.directory, machine: m };
      const { ok, res } = await this.runSessionOp("rename", { items: [item], title: next }, null, cx, { silent: true })
        .catch((e) => { notify({ title: "标题没有改成，已恢复原样", body: String(e?.message ?? e), level: "error" }); return { ok: false }; });
      if (!ok) {
        for (const { id, was, set } of labels) {
          if (cacheState.optimisticTabTitles.get(id) !== set) continue; // renamed again since
          cacheState.optimisticTabTitles.set(id, { name: was, at: Date.now() });
          run("tab.rename", { id, name: was });
        }
        for (const back of undo.reverse()) back();
        redraw();
        this.noteRename(real, "save-failed");
        return;
      }
      this.noteRename(real, "saved", await this.restartForTitle(real, cx, { autoReconnect, title: updatedTitle, synced: res.nativeSynced }));
    });
  }

  /** After the title of `s` was saved: restarts its agent if that shows the title and was asked for, else says why not. Resolves to a code. */
  async restartForTitle(s, cx, { autoReconnect, title, synced }) {
    const m = normalizeMachine(s.machine), label = agentMeta(s.agent).label;
    const term = this.liveCache.map.get(liveSessionKey(m, s.id)) || (!m ? this.liveCache.map.get(s.id) : null);
    if (!term) {
      notify({ title: "标题已改并保存", body: synced ? `已写入 ${label} 自己的记录：${title}` : `只存在会话列表里，没有写进 ${label} 自己的记录：${title}`, level: "success", timeout: 3200 });
      return "not-running";
    }
    const [code, why] = !KEEPS_TITLE.has(s.agent) ? ["agent-has-no-title", `${label} 没有可写的标题记录，重启也不会显示新标题`]
      : !synced ? ["agent-store-not-written", `没能写进 ${label} 自己的记录，重启也不会显示新标题`]
      : isTerminalBusy(term) ? ["busy", "它正在执行任务，重启会打断它。空闲后可在详情页点「↻ 重连刷新标题」"]
      : !s.resume_command?.length ? ["no-resume-command", "它还没有可恢复的命令"]
      : !autoReconnect ? ["not-chosen", "没有勾选重启，CLI 底部仍是旧标题。可在详情页点「↻ 重连刷新标题」"] : ["", ""];
    if (!code) return this.reconnectLiveSession(s, cx, { fromRename: true, title });
    notify({ title: "标题已改并保存，会话没有重启", body: `${why}。`, level: code === "not-chosen" ? "success" : "warning", timeout: 4500 });
    return code;
  }

  exitStackedDetail(isThreePane = false) {
    this.activeMenuKey = null;
    this.armedDelete = null;
    this.projectDeleteModal = null;
    if (!isThreePane) {
      this.detailKey = null;
      this.renaming = null;
      this.renameAutoReconnect = false;
    }
  }

  scheduleDeferredRebuild(cx) {
    if (checking() || this._rebuildScheduled) return;
    this._rebuildScheduled = true;
    cx.spawn(async (cx2) => {
      await cx2.sleep(0);
      this._rebuildScheduled = false;
      this.rebuildPrepared({ broadcast: false });
      cx2.notify();
    });
  }

  getPlan(isWide, cx = null, snap = null) {
    const projectDir = activeSpaceFolder(this.selectedMachine, snap);
    const fp = this.terminalFingerprint(snap);
    // NEVER run heavy O(T*S) rebuildPrepared() synchronously inside render() (prevents QuickJS `interrupted`).
    if (this.liveCache.fp !== fp && cx) {
      this.scheduleDeferredRebuild(cx);
    }
    const liveMap = this.liveCache.map;
    const liveKey = this.liveCache.key;
    const selProj = isWide ? (this.selectedProject === "__CURRENT__" && !projectDir ? "__ALL__" : this.selectedProject) : null;
    const key = `${this.rev}\0${this.foldRev}\0${isWide ? 1 : 0}\0${this.scope}\0${selProj ?? ""}\0${this.selectedMachine}\0${projectDir}\0${this.agentFilter ?? ""}\0${this.onlyLive ? 1 : 0}\0${this.onlyPinned ? 1 : 0}\0${this.showSubagents ? 1 : 0}\0${this.showScheduled ? 1 : 0}\0${this.query}\0${liveKey}`;
    this.planLru ??= new Map();
    if (this.planLruRev !== this.rev) { this.planLru.clear(); this.planLruRev = this.rev; }
    const hit = this.planLru.get(key);
    if (hit) { this.planLru.delete(key); this.planLru.set(key, hit); return hit; }
    const pfKey = `${this.rev}\0${liveKey}\0${this.selectedMachine}\0${projectDir}\0${this.showSubagents ? 1 : 0}\0${this.showScheduled ? 1 : 0}`;
    let projFacetsOverride = this.projFacetsCache?.key === pfKey ? this.projFacetsCache.val : null;
    const effHome = this.selectedMachine && this.selectedMachine !== "__ALL__"
      ? (cacheState.remoteHomes.get(this.selectedMachine) || "")
      : home();
    const plan = buildSessionRows({
      sessions: this.prepared,
      trashed: cacheState.preparedTrash?.rows ?? [],
      liveIds: liveMap,
      scope: this.scope,
      projectDir,
      selectedProject: selProj,
      selectedMachine: this.selectedMachine,
      agentFilter: this.agentFilter,
      onlyLive: this.onlyLive,
      onlyPinned: this.onlyPinned,
      showSubagents: this.showSubagents,
      showScheduled: this.showScheduled,
      query: this.query,
      foldedProjects: this.foldedProjects,
      homeDir: effHome,
      projectFacetsOverride: projFacetsOverride,
    });
    if (!projFacetsOverride) this.projFacetsCache = { key: pfKey, val: plan.projectFacets };
    const val = { plan, liveMap, projectDir };
    this.planLru.set(key, val);
    if (this.planLru.size > 12) this.planLru.delete(this.planLru.keys().next().value);
    this.planCache = { key, val };
    return val;
  }

  sessionRow(t, row) {
    if (row.type === "section") {
      return h_flex().w_full().min_w(0).h(ROW_H).flex_none().px(12).pt(12).items_center().gap(6)
        .child(div().text_size(11).font_semibold().text_color(row.id === "live" ? t.ansi2 : t.dim).child(row.label.toUpperCase()))
        .child(div().px(6).h(16).flex().items_center().rounded(8).bg(t.raised).text_size(10).text_color(t.muted).child(String(row.count)))
        .child(div().flex_1().h(1).bg(t.border));
    }

    if (row.type === "project") {
      return h_flex().w_full().min_w(0).h(ROW_H).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .child(svg(CHROME(row.collapsed ? "chevron-right" : "chevron-down")).size(12).flex_none().text_color(t.dim))
        .child(svg(CHROME("folder")).size(14).flex_none().text_color(row.isCurrent ? t.accent : t.muted))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(h_flex().gap(6).items_center()
            .child(div().min_w(0).truncate().text_size(13).font_medium().text_color(t.foreground).child(row.name))
            .when(row.isCurrent, (e) => e.child(div().flex_none().px(4).h(16).flex().items_center().rounded(4).bg(tint(t.accent, "22")).text_size(10).text_color(t.accent).child("当前")))
            .when(row.liveCount > 0, (e) => e.child(div().flex_none().w(6).h(6).rounded(4).bg(t.ansi2))))
          .child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(row.tidy)))
        .child(div().flex_none().px(6).h(20).flex().items_center().rounded(9999).bg(t.raised).text_size(11).text_color(t.muted).child(String(row.count)));
    }

    const s = row.session, meta = agentMeta(s.agent);
    const inTrash = row.type === "trash";
    const projName = s._projName ?? projectLabel(s.directory, home()).name;
    const tidy = s._projTidy ?? projectLabel(s.directory, home()).tidy;
    const badgeColor = t[meta.colorKey] ?? t.muted;
    const itemKey = sessionItemKey(s);
    const isChecked = this.batchMode && this.selectedKeys.has(itemKey);
    const isDetailSelected = !this.batchMode && this.detailKey === itemKey;
    const isActionTarget = !this.batchMode && this.activeMenuKey === itemKey;
    const rowLk = liveSessionKey(s.machine, s.id);
    const isRowSuspended = !row.live && Boolean(this._suspendedIdSet?.has(rowLk) || (!normalizeMachine(s.machine) && this._suspendedIdSet?.has(s.id)));
    const rowTabs = this.tabIdBySessionId.get(rowLk) || (!normalizeMachine(s.machine) ? this.tabIdBySessionId.get(s.id) : null) || [];
    const isCurrentTab = Boolean(this._activeTabId && (rowTabs.includes(this._activeTabId) || s._tabId === this._activeTabId));

    return h_flex().w_full().min_w(0).overflow_hidden().h(ROW_H).flex_none()
      .pl(row.indent ? 20 : 8).pr(8).gap(8).items_center().rounded(8)
      .when(!inTrash, (e) => e.cursor_pointer().hover((x) => x.bg(t.hover)))
      .when(isChecked || isDetailSelected || isActionTarget, (e) => e.bg(tint(t.accent, "18")))
      .when(!isChecked && !isDetailSelected && !isActionTarget && row.live, (e) => e.bg(tint(t.ansi2, "10")))
      .when(this.batchMode, (e) => e.child(div().flex_none().w(16).h(16).flex().items_center().justify_center().rounded(4)
        .border_1().border_color(isChecked ? t.accent : t.border).bg(isChecked ? t.accent : t.background)
        .text_size(10).font_semibold().text_color(isChecked ? t.background : t.dim).child(isChecked ? "✓" : "")))
      .child(v_flex().flex_1().min_w(0).gap(4)
        // Line 1: status dot + agent badge + title + time
        .child(h_flex().w_full().min_w(0).gap(6).items_center()
          .when(row.live, (e) => e.child(div().flex_none().w(7).h(7).rounded(4).bg(t.ansi2)))
          .when(isRowSuspended, (e) => e.child(div().flex_none().px(4).h(16).flex().items_center().rounded(4).bg(tint(t.blocked, "22")).text_size(10).font_medium().text_color(t.blocked).child("已挂起")))
          .when(isCurrentTab, (e) => e.child(div().flex_none().px(4).h(16).flex().items_center().rounded(4).bg(tint(t.accent, "24")).text_size(10).font_semibold().text_color(t.accent).child("当前")))
          .when(Boolean(s.pinned), (e) => e.child(div().flex_none().text_size(11).text_color(t.accent).child("★")))
          .when(Boolean(s.archived || s.hidden), (e) => e.child(div().flex_none().px(4).h(16).flex().items_center().rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child("归档")))
          .when(Boolean(s.is_scheduled), (e) => e.child(div().flex_none().px(4).h(16).flex().items_center().rounded(4).bg(tint(t.blocked, "1e")).text_size(10).text_color(t.blocked).child("定时")))
          .when(Boolean(s.is_subagent && !s.is_scheduled), (e) => e.child(div().flex_none().px(4).h(16).flex().items_center().rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child("子代理")))
          .child(div().flex_none().px(6).h(16).flex().items_center().rounded(4).bg(tint(badgeColor, "20")).text_size(10).font_medium().text_color(badgeColor).child(meta.badge))
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(s.title || s.id))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(inTrash ? `${formatRelativeTime(s.deleted_at)}删除` : formatRelativeTime(s.timestamp))))
        // Line 2: project + msg count
        .child(h_flex().w_full().min_w(0).gap(6).items_center()
          .child(div().flex_shrink(1).min_w(0).truncate().text_size(11).text_color(t.muted).child(projName))
          .when(Boolean(tidy && tidy !== projName), (e) => e.child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(tidy)))
          .when(!tidy || tidy === projName, (e) => e.child(div().flex_1()))
          .when(s.message_count > 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.dim).child(`${s.message_count} 条`)))))
      .when(inTrash, (e) => e.child(h_flex().flex_none().w(TRASH_BTN_W).h(24).items_center().justify_center().rounded(6).cursor_pointer()
        .bg(t.raised).border_1().border_color(t.border).text_size(11).font_medium().text_color(t.foreground).hover((h) => h.bg(t.selected)).child("恢复")))
      .when(!inTrash && !this.batchMode, (e) => e.child(div().flex_none().w(20).h(20).flex().items_center().justify_center().rounded(4)
        .text_size(13).text_color(isActionTarget ? t.accent : t.dim).hover((s) => s.bg(t.selected).text_color(t.foreground)).child("⋯")));
  }

  colSplitter(t, side, curWidth) {
    const isLeft = side === "left";
    const draggingThis = this.colDragging?.side === side;
    const el = div().id(isLeft ? "sm-left-split" : "sm-detail-split").absolute().top(0).bottom(0).w(7).cursor_col_resize()
      .when(draggingThis, (e) => e.bg(tint(t.accent, "45")))
      .when(!draggingThis, (e) => e.hover((s) => s.bg(tint(t.accent, "35"))))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (e.click_count > 1) {
          if (isLeft) { this.leftWidth = null; try { localStorage.removeItem("sm.leftW"); } catch {} }
          else { this.detailWidth = null; try { localStorage.removeItem("sm.detailW"); } catch {} }
          this.colDragging = null;
          cx.notify();
          return;
        }
        this.colDragging = { side, x: e.position.x, from: curWidth };
        cx.notify();
      });
    return isLeft ? el.right(-4) : el.left(-4);
  }

  dragCol(m, zoom, wide, cx) {
    const d = this.colDragging;
    if (!d) return;
    if (m.pressed_button !== "left") { this.dropCol(cx); return; }
    if (d.side === "left") {
      const want = d.from + (m.position.x - d.x) / zoom;
      this.leftWidth = computeSessionLayout(wide, want, this.detailWidth).leftWidth;
    } else {
      const want = d.from + (d.x - m.position.x) / zoom;
      this.detailWidth = computeSessionLayout(wide, this.leftWidth, want).detailWidth;
    }
    cx.notify();
  }

  dropCol(cx) {
    const d = this.colDragging;
    if (!d) return;
    this.colDragging = null;
    try {
      if (d.side === "left" && this.leftWidth !== null) localStorage.setItem("sm.leftW", String(this.leftWidth));
      if (d.side === "right" && this.detailWidth !== null) localStorage.setItem("sm.detailW", String(this.detailWidth));
    } catch {}
    cx.notify();
  }

  projectRow(t, p) {
    const on = !this.projBatchMode && this.selectedProject === p.dir;
    const isChecked = this.projBatchMode && this.selectedProjects.has(p.dir);
    return h_flex().w_full().min_w(0).h(PROJ_ROW_H).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer()
      .when(on || isChecked, (e) => e.bg(isChecked ? tint(t.accent, "18") : t.selected).text_color(t.foreground).font_medium())
      .when(!on && !isChecked, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .when(this.projBatchMode, (e) => e.child(div().flex_none().w(14).h(16).flex().items_center().justify_center().rounded(4)
        .border_1().border_color(isChecked ? t.accent : t.border).bg(isChecked ? t.accent : t.background)
        .text_size(10).font_semibold().text_color(isChecked ? t.background : t.dim).child(isChecked ? "✓" : "")))
      .when(!this.projBatchMode, (e) => e.child(svg(CHROME("folder")).size(12).flex_none().text_color(p.isCurrent ? t.accent : t.dim)))
      .child(div().flex_1().min_w(0).truncate().text_size(12).child(p.name))
      .when(p.liveCount > 0, (e) => e.child(div().flex_none().w(6).h(6).rounded(4).bg(t.ansi2)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(String(p.count)))
      .when(!this.projBatchMode, (e) => e.child(div().flex_none().w(16).h(16).flex().items_center().justify_center().rounded(4)
        .text_size(10).text_color(t.dim).hover((s) => s.bg(tint(t.ansi1, "20")).text_color(t.ansi1)).child("✕")));
  }

  projectSidebar(t, plan, projectDir, liveMap, lay) {
    const stats = plan.stats;
    const q = this.projQuery.trim().toLowerCase();
    const projects = q ? plan.projectFacets.filter((p) => p.name.toLowerCase().includes(q) || p.dir.toLowerCase().includes(q)) : plan.projectFacets;
    const selProjCount = this.selectedProjects.size;

    const bucketRow = (id, label, count, accentColor = null) => {
      const on = this.selectedProject === id;
      return h_flex().id(`sm-b-${id}`).h(28).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer()
        .when(on, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
        .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => {
          this.selectedProject = id;
          this.selectedKeys.clear();
          this.exitStackedDetail(lay.isThreePane);
          this.planCache = null;
          this.scroll.scroll_to_item(0);
          cx.notify();
        })
        .when(Boolean(accentColor), (e) => e.child(div().flex_none().w(6).h(6).rounded(4).bg(accentColor)))
        .child(div().flex_1().min_w(0).truncate().text_size(12).child(label))
        .child(div().flex_none().px(6).h(16).flex().items_center().rounded(8).bg(t.raised).text_size(10).text_color(t.dim).child(String(count)));
    };

    return v_flex().relative().flex_none().w(lay.leftWidth).h_full().min_h(0).border_r(1).border_color(this.colDragging?.side === "left" ? t.accent : t.border)
      .child(v_flex().flex_none().p(8).gap(2).border_b(1).border_color(t.border)
        .child(bucketRow("__ALL__", "全部会话", stats.total))
        .when(Boolean(projectDir), (e) => e.child(bucketRow("__CURRENT__", "当前项目", stats.projectTotal, t.accent)))
        .child(bucketRow("__LIVE__", "运行中", stats.liveTotal, t.ansi2))
        .child(bucketRow("__PINNED__", "已置顶", stats.pinnedTotal, t.blocked))
        .child(bucketRow("__ARCHIVED__", "已归档", stats.archivedTotal ?? 0, t.dim))
        .when(stats.trashTotal > 0, (e) => e.child(bucketRow("__TRASH__", "回收站", stats.trashTotal, t.dim))))
      .child(h_flex().flex_none().h(32).px(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().text_size(11).font_semibold().text_color(t.dim).child(`项目 (${plan.projectFacets.length})`))
        .child(h_flex().flex_1().min_w(0).h(24).pl(6).pr(4).gap(4).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
          .child(Input.new(this.projInput).flex_1().min_w(0).text_size(11).text_color(t.foreground))
          .when(Boolean(this.projQuery || this.projInput.value()), (x) => x.child(div().id("sm-pq-clear").flex_none().px(4).rounded(4).text_size(10).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("清空项目筛选")
            .on_click((_e, cx) => { cx.stop_propagation(); this.projQuery = ""; this.projInput.set_value(""); this.projInput.focus(); cx.notify(); }).child("✕"))))
        .child(h_flex().id("sm-proj-batch-toggle").h(24).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
          .when(this.projBatchMode, (e) => e.bg(tint(t.ansi1, "20")).text_color(t.ansi1).font_medium())
          .when(!this.projBatchMode, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .tooltip("批量删除左侧项目及其全部对话")
          .on_click((_e, cx) => {
            this.projBatchMode = !this.projBatchMode;
            if (this.projBatchMode) {
              this.batchMode = false;
              this.selectedKeys.clear();
              this.exitStackedDetail(lay.isThreePane);
            } else {
              this.selectedProjects.clear();
              this.armedDelete = null;
              this.projectDeleteModal = null;
            }
            cx.notify();
          })
          .child(this.projBatchMode ? `☑ (${selProjCount})` : "☐ 删项目")))
      .when(this.projBatchMode, (e) => {
        const isProjArmed = this.armedDelete?.scope === "batch-projects";
        return e.child(h_flex().flex_none().h(32).px(8).gap(4).items_center().overflow_hidden().bg(tint(t.ansi1, "10")).border_b(1).border_color(tint(t.ansi1, "35"))
          .when(!isProjArmed, (row) => row
            .child(h_flex().id("sm-pb-all").h(20).px(6).flex_none().items_center().rounded(6).cursor_pointer().bg(t.raised).text_size(11).text_color(t.foreground)
              .on_click((_e, cx) => { for (const p of projects) this.selectedProjects.add(p.dir); this.armedDelete = null; cx.notify(); }).child("全选"))
            .when(selProjCount > 0, (x) => x
              .child(h_flex().id("sm-pb-clear").h(20).px(6).flex_none().items_center().rounded(6).cursor_pointer().bg(t.raised).text_size(11).text_color(t.muted)
                .on_click((_e, cx) => { this.selectedProjects.clear(); this.armedDelete = null; cx.notify(); }).child("清空"))
              .child(h_flex().id("sm-pb-del").h(20).px(8).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).font_semibold()
                .bg(tint(t.ansi1, "20")).text_color(t.ansi1).hover((h) => h.bg(tint(t.ansi1, "32")))
                .tooltip("删除所选项目下的全部非运行中会话")
                .on_click((_e, cx) => {
                  const dirs = [...this.selectedProjects];
                  const targets = collectSessionsForProjects(dirs, this.sessions);
                  this.armInlineDelete("batch-projects", targets, liveMap, cx, { projectCount: dirs.length, projectDirs: dirs });
                })
                .child(`删除 (${selProjCount})`)))
            .child(div().flex_1())
            .child(h_flex().id("sm-pb-done").h(20).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => { this.projBatchMode = false; this.selectedProjects.clear(); this.armedDelete = null; cx.notify(); }).child("完成")))
          .when(isProjArmed, (row) => row
            .child(h_flex().id("sm-pb-del").h(20).px(8).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).font_semibold()
              .bg(t.ansi1).text_color(t.background).hover((h) => h.bg(tint(t.ansi1, "dd")))
              .tooltip("再次点击立即移入本地回收站（可一键撤销）")
              .on_click((_e, cx) => {
                const a = this.armedDelete;
                this.deleteSessionsImmediate(a.items, liveMap, cx, { visibleRows: plan.rows, isThreePane: lay.isThreePane, projectCount: a.projectCount, projectDirs: a.projectDirs });
              })
              .child(`确认删 ${this.armedDelete.projectCount} 项目？`))
            .child(div().flex_1())
            .child(h_flex().id("sm-pb-arm-no").h(20).px(6).flex_none().items_center().rounded(6).cursor_pointer().bg(t.raised).text_size(11).text_color(t.muted).hover((h) => h.bg(t.hover))
              .on_click((_e, cx) => { this.armedDelete = null; cx.notify(); }).child("取消"))));
      })
      .child(projects.length === 0
        ? div().flex_1().p(12).text_size(12).text_color(t.dim).child(q ? "未找到匹配项目" : "暂无项目")
        : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
        .on_mouse_down("left", (e) => {
          this.hitProjDeleteBadge = !this.projBatchMode && isRowMenuBadgeHit(e?.bounds?.width, e?.local_position?.x, settings()?.zoom, 24);
        })
        .child(div().absolute().inset_0()
          .child(v_virtual_list("sm-proj-vlist", projects.length, PROJ_ROW_H, (i) => projects[i].dir, (range) => {
            const out = [];
            for (let i = range.start; i < Math.min(projects.length, range.end); i++) {
              out.push(this.projectRow(t, projects[i]));
            }
            return out;
          }).track_scroll(this.projScroll).size_full()
            .on_item_click((dir, cx) => {
              const hitDel = this.hitProjDeleteBadge;
              this.hitProjDeleteBadge = false;
              if (this.projBatchMode) {
                if (this.selectedProjects.has(dir)) this.selectedProjects.delete(dir);
                else this.selectedProjects.add(dir);
                this.armedDelete = null;
                cx.notify();
              } else if (hitDel) {
                const proj = projects.find((x) => x.dir === dir);
                this.requestDeleteSingleProject(dir, proj?.name, liveMap, cx);
              } else {
                this.selectedProject = dir;
                this.selectedKeys.clear();
                this.exitStackedDetail(lay.isThreePane);
                this.planCache = null;
                this.scroll.scroll_to_item(0);
                cx.notify();
              }
            })
            .on_item_secondary_click((dir, _e, cx) => {
              const proj = projects.find((x) => x.dir === dir);
              this.requestDeleteSingleProject(dir, proj?.name, liveMap, cx);
            })))
        .child(scrollLane("sm-proj-vlist")))
      .child(this.colSplitter(t, "left", lay.leftWidth));
  }

  detailPanel(t, s, liveMap, isThreePane, lay, rows, cx) {
    if (!s) {
      return v_flex().relative().flex_none().w(lay.detailWidth).h_full().min_h(0).border_l(1).border_color(this.colDragging?.side === "right" ? t.accent : t.border).items_center().justify_center().p(20).gap(6)
        .child(svg("mods/session-manager/sessions.svg").size(22).text_color(t.dim))
        .child(div().text_size(13).font_medium().text_color(t.muted).child("点击左侧任意会话查看详情"))
        .child(div().text_size(11).text_color(t.dim).child("可在详情中预览对话，并手动选择恢复到左侧哪个 Space"))
        .child(this.colSplitter(t, "right", lay.detailWidth));
    }

    const meta = agentMeta(s.agent);
    const badgeColor = t[meta.colorKey] ?? t.muted;
    const sMachine = normalizeMachine(s.machine);
    const sLiveKey = liveSessionKey(sMachine, s.id);
    const liveTerm = liveMap.get(sLiveKey) || (!sMachine ? liveMap.get(s.id) : null) || null;
    const elsewhere = !liveTerm && Boolean(s.running_pid);
    const isLive = Boolean(liveTerm) || elsewhere;
    const isArch = Boolean(s.archived || s.hidden);
    const effHome = sMachine ? (s.remote_home || cacheState.remoteHomes.get(sMachine) || "") : home();
    const { name: projName, tidy } = projectLabel(s.directory, effHome);
    const detail = getDetailCached(s);
    const spaceItems = this.getSpacePickerItems(s.directory, sMachine);
    const originRec = cacheState.spaceOrigins?.[sessionItemKey(s)] || null;
    const originView = resolveSessionOriginView(originRec, spaces() ?? [], shared("space.folders"), effHome);
    const validTarget = this.targetSpaceId === "__NEW__" || spaceItems.some((x) => x.id === this.targetSpaceId);
    const selectedSpaceId = validTarget ? this.targetSpaceId : pickDefaultTargetSpaceId(spaceItems, originView.exists ? originView.spaceId : null);
    const selectedSpace = selectedSpaceId === "__NEW__" ? null : spaceItems.find((x) => x.id === selectedSpaceId) || null;
    const sq = this.spaceQuery.trim().toLowerCase();
    const filteredSpaces = sq
      ? spaceItems.filter((sp) => sp.name.toLowerCase().includes(sq) || sp.groupName.toLowerCase().includes(sq) || sp.folder.toLowerCase().includes(sq))
      : spaceItems;
    const groupedSpaces = groupSpacePickerItems(filteredSpaces);

    const btn = (id, label, active, fn, danger = false, disabled = false, tip = null) => h_flex().id(id).h(24).px(8).gap(4).flex_none().items_center().rounded(6).text_size(11)
      .when(disabled, (e) => e.opacity(0.4).bg(t.raised).text_color(t.dim))
      .when(!disabled && danger, (e) => e.cursor_pointer().bg(tint(t.ansi1, "1c")).text_color(t.ansi1).hover((h) => h.bg(tint(t.ansi1, "30"))))
      .when(!disabled && !danger && active, (e) => e.cursor_pointer().bg(t.selected).text_color(t.foreground).font_medium())
      .when(!disabled && !danger && !active, (e) => e.cursor_pointer().bg(t.raised).text_color(t.muted).hover((h) => h.bg(t.hover).text_color(t.foreground)))
      .when(Boolean(tip), (e) => e.tooltip(tip))
      .when(!disabled, (e) => e.on_click((_e, cx) => fn(cx)))
      .child(label);
    const canDel = canDeleteSession(s, liveMap);

    const previewTurns = detail?.recentTurns?.length ? detail.recentTurns : [];
    const firstPrompt = detail?.firstPrompt || s.preview || "";
    const isDetailLoading = !detail && this.detailInFlight.has(detailCacheKey(s));

    const body = v_flex().relative().flex_1().w_full().min_w(0).min_h(0).child(v_flex().id("sm-d-scroll").flex_1().w_full().min_w(0).min_h(0).p(12).gap(12).overflow_y_scroll().track_scroll(this.detailScroll)
      // Title & quick actions
      .child(v_flex().w_full().min_w(0).gap(6)
        .child(div().w_full().min_w(0).text_size(15).font_semibold().text_color(t.foreground).child(s.title || s.id))
        .child(h_flex().w_full().min_w(0).gap(6).flex_wrap()
          .child(btn("sm-d-ren", "改标题", false, (cx) => this.startRename(s, cx)))
          .child(btn("sm-d-pin", s.pinned ? "取消置顶" : "置顶", Boolean(s.pinned), (cx) => this.togglePin(s, cx), false, Boolean(s._liveOnly), s._liveOnly ? "新会话尚未写入磁盘历史" : null))
          .child(btn("sm-d-arch", isArch ? "取消归档" : "归档", isArch, (cx) => this.toggleArchive(s, cx), false, Boolean(s._liveOnly), s._liveOnly ? "新会话尚未写入磁盘历史" : null))
          .child(btn("sm-d-copy", "复制命令", false, (cx) => this.copyResumeCommand(s, cx), false, Boolean(s._liveOnly), s._liveOnly ? "新会话尚未生成恢复命令" : null))
          .child(btn("sm-d-copy-ref", "复制引用", false, (cx) => this.copySessionRef(s, liveMap, cx), false, false, "复制跨会话引用（可直接粘贴给其他 Agent）"))
          .child(btn("sm-d-copy-id", "复制 ID", false, (cx) => this.copySessionId(s, liveMap, cx), false, Boolean(s._liveOnly) && !resolveLiveSessionId(liveTerm), s._liveOnly ? "新会话尚未生成会话 ID" : `复制会话 ID: ${s.id}`))
          .when(Boolean(liveTerm), (e) => {
            const locAddr = formatHerdrLocation({ address: String(liveTerm?.address ?? liveTerm?.id ?? ""), machine: sMachine }).terminalRef;
            return e.child(btn("sm-d-copy-loc", "复制位置", false, (cx) => this.copySessionLocation(s, liveMap, cx), false, false, `复制 Herdr 位置 ID: ${locAddr}`));
          })
          .child(btn(
            "sm-d-del",
            "删除",
            false,
            (cx) => this.deleteSessionsImmediate([s], liveMap, cx, { visibleRows: rows, isThreePane }),
            true,
            !canDel || Boolean(s._liveOnly),
            canDel && !s._liveOnly ? "移入回收站（无二次确认，之后可在「回收站」恢复）" : elsewhere ? RUNNING_ELSEWHERE : "会话正在运行中，请先关闭标签页后再删除",
          ))))
      // Restore to Target Space Bento Card (ALL Spaces listed unclipped, grouped by sidebar folder!)
      .child(v_flex().w_full().min_w(0).p(12).gap(8).rounded(8).bg(t.raised).border_1().border_color(t.border).shadow_xs()
        .child(h_flex().w_full().items_center().gap(6)
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child(elsewhere ? "会话正在别处运行" : isLive ? "会话正在运行" : "恢复对话到指定 Space"))
          .child(div().flex_1())
          .when(!isLive, (e) => e.child(div().px(6).h(16).flex().items_center().rounded(8).bg(t.background).text_size(10).text_color(t.muted).child(`共 ${spaceItems.length} 个${sMachine ? ` ${sMachine}` : "本地"} Space`))))
        // Remembered origin sidebar Folder + Space banner (origin-pinned: never overwritten by accidental restore)
        .child(h_flex().id("sm-d-origin").w_full().min_w(0).px(8).py(4).gap(6).items_center().rounded(8).border_1()
          .when(originView.recorded && originView.exists, (e) => e.bg(tint(t.accent, "10")).border_color(tint(t.accent, "38")))
          .when(originView.recorded && !originView.exists, (e) => e.bg(tint(t.ansi3, "12")).border_color(tint(t.ansi3, "40")))
          .when(!originView.recorded, (e) => e.bg(t.background).border_color(t.border))
          .child(div().flex_none().text_size(11).font_semibold()
            .text_color(originView.recorded ? (originView.exists ? t.accent : t.ansi3) : t.dim)
            .child("原属位置"))
          .child(div().flex_1().min_w(0).truncate().text_size(11)
            .font_medium()
            .text_color(originView.recorded ? t.foreground : t.dim)
            .child(originView.recorded
              ? (originView.exists ? originView.label : `${originView.label}（原 Space 已不存在）`)
              : "未记录（运行或恢复一次后自动记住）"))
          .when(!isLive && originView.recorded && originView.exists && selectedSpaceId !== originView.spaceId, (e) => e.child(div().id("sm-d-origin-back").flex_none().px(6).h(20).flex().items_center().rounded(6).cursor_pointer()
            .bg(tint(t.accent, "20")).text_size(10).font_medium().text_color(t.accent).hover((h) => h.bg(tint(t.accent, "32")))
            .tooltip(`切回原属 Space：${originView.label}`)
            .on_click((_e, cx) => { this.targetSpaceManual = true; this.targetSpaceId = originView.spaceId; cx.notify(); })
            .child("回到原属")))
          .when(!isLive && Boolean(selectedSpace) && (!originView.recorded || !originView.exists || selectedSpace.id !== originView.spaceId) && !s._liveOnly, (e) => e.child(div().id("sm-d-origin-set").flex_none().px(6).h(20).flex().items_center().rounded(6).cursor_pointer()
            .bg(t.background).border_1().border_color(t.border).text_size(10).text_color(t.muted).hover((h) => h.bg(t.hover).text_color(t.foreground))
            .tooltip(`手动将原属位置设为「${selectedSpace.groupName ? `${selectedSpace.groupName} / ` : ""}${selectedSpace.name}」`)
            .on_click((_e, cx) => this.setOriginSpace(s, selectedSpace.id, cx, { force: true }))
            .child(originView.recorded ? "改归属" : "设为原属"))))
        .when(elsewhere, (e) => e
          .child(div().w_full().min_w(0).text_size(12).text_color(t.muted)
            .child(`它开在另一个窗口或终端里（进程 ${s.running_pid}），这里没有它的标签页。先在那边退出，再回来恢复：两边同时打开，会写进同一份对话记录。`))
          .child(h_flex().id("sm-d-recheck").w_full().h(32).px(12).items_center().justify_center().rounded(8).cursor_pointer()
            .bg(t.background).border_1().border_color(t.border).text_size(12).font_medium().text_color(t.foreground)
            .hover((h) => h.bg(t.hover).border_color(t.accent))
            .on_click((_e, cx) => this.recheckRunning(sMachine, cx, { notifyUser: true }))
            .child("↻ 已在那边退出，重新检查")))
        .when(Boolean(liveTerm), (e) => {
          const liveBusy = liveTerm ? isTerminalBusy(liveTerm) : false;
          const canOfferReconnect = Boolean(!s._liveOnly && Array.isArray(s.resume_command) && s.resume_command.length > 0);
          const isReconnecting = this.reconnectingKeys.has(sessionItemKey(s));
          return e.child(h_flex().w_full().gap(6).items_center()
            .child(h_flex().id("sm-d-jump").flex_1().min_w(0).h(32).px(12).gap(6).items_center().justify_center().rounded(8).cursor_pointer()
              .bg(tint(t.ansi2, "20")).border_1().border_color(tint(t.ansi2, "55")).text_size(12).font_semibold().text_color(t.ansi2)
              .hover((h) => h.bg(tint(t.ansi2, "30")))
              .on_click((_e, cx) => this.openSession(s, cx))
              .child(canOfferReconnect ? "↗ 运行中 · 跳转标签页" : "↗ 该会话正在运行中 · 立即跳转到标签页"))
            .when(canOfferReconnect, (r) => r.child(h_flex().id("sm-d-reconnect").flex_none().h(32).px(12).gap(4).items_center().justify_center().rounded(8)
              .text_size(12).font_medium().border_1()
              .when(liveBusy || isReconnecting, (x) => x.opacity(0.45).bg(t.background).border_color(t.border).text_color(t.dim))
              .when(!liveBusy && !isReconnecting, (x) => x.cursor_pointer().bg(t.background).border_color(t.border).text_color(t.foreground).hover((h) => h.bg(t.hover).border_color(t.accent)))
              .tooltip(liveBusy
                ? "CLI 正在执行任务，为防打断禁止重连，请等空闲后再试"
                : "安全退出当前空闲 CLI 并在原标签页 --resume 重连，立即刷新底部 HUD 标题（完整保留上下文）")
              .when(!liveBusy && !isReconnecting, (x) => x.on_click((_e, cx) => { cx.spawn((cx) => this.reconnectLiveSession(s, cx)); }))
              .child(isReconnecting ? "重连中…" : (liveBusy ? "任务中禁重连" : "↻ 重连刷新标题")))));
        })
        // Primary CTA & launch summary pinned at top of Space card so user never has to scroll past 19 Spaces
        .when(!isLive, (card) => card
          .child(h_flex().id("sm-d-restore").w_full().h(32).px(12).gap(6).items_center().justify_center().rounded(8).cursor_pointer()
            .bg(t.accent).text_color(t.background).text_size(12).font_semibold().shadow_xs()
            .hover((h) => h.bg(tint(t.accent, "dd")))
            .on_click((_e, cx) => this.openSession(s, cx, { targetSpaceId: selectedSpaceId }))
            .child(selectedSpace ? `▶ 恢复对话到「${selectedSpace.name}」` : "▶ 在新 Space 恢复对话"))
          .child(div().w_full().min_w(0).truncate().text_size(11).text_color(t.dim)
            .child(selectedSpace
              ? `将在「${selectedSpace.name}」新建标签页 · 终端目录 ${tidy || projName}`
              : `将在新 Space 启动 · 终端目录 ${tidy || projName}`))
          .when(spaceItems.length > 6, (e) => e.child(h_flex().w_full().h(24).pl(8).pr(4).gap(4).items_center().rounded(6).bg(t.background).border_1().border_color(t.border)
            .child(svg(CHROME("search")).size(11).flex_none().text_color(t.dim))
            .child(Input.new(this.spaceSearchInput).flex_1().min_w(0).text_size(11).text_color(t.foreground))
            .when(Boolean(this.spaceQuery || this.spaceSearchInput.value()), (x) => x.child(div().id("sm-sp-q-clear").flex_none().px(4).rounded(4).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("清空 Space 筛选")
              .on_click((_e, cx) => { cx.stop_propagation(); this.spaceQuery = ""; this.spaceSearchInput.set_value(""); this.spaceSearchInput.focus(); cx.notify(); }).child("✕")))))
          // Full unclipped grouped Space list (ZERO nested overflow_y_scrollbar!)
          .child(v_flex().id("sm-d-spaces").w_full().gap(6)
            .children(groupedSpaces.map((grp, gi) => v_flex().id(`sm-spg-${gi}`).w_full().gap(2)
              .when(Boolean(grp.group), (e) => e.child(h_flex().w_full().px(4).pt(gi > 0 ? 4 : 0).gap(6).items_center()
                .child(div().text_size(10).font_semibold().text_color(t.dim).child(grp.group))
                .child(div().text_size(10).text_color(t.dim).child(`(${grp.items.length})`))
                .child(div().flex_1().h(1).bg(t.border))))
              .children(grp.items.map((sp) => {
                const on = selectedSpaceId === sp.id;
                return h_flex().id(`sm-sp-${sp.id}`).w_full().min_w(0).h(28).px(8).gap(6).items_center().rounded(6).cursor_pointer()
                  .when(on, (e) => e.bg(tint(t.accent, "20")).border_1().border_color(tint(t.accent, "55")))
                  .when(!on, (e) => e.hover((h) => h.bg(t.hover)))
                  .on_click((_e, cx) => { this.targetSpaceManual = true; this.targetSpaceId = sp.id; cx.notify(); })
                  .child(div().flex_none().w(12).h(16).flex().items_center().justify_center().rounded(6).border_1()
                    .border_color(on ? t.accent : t.border).bg(on ? t.accent : t.background)
                    .text_size(10).text_color(t.background).child(on ? "✓" : ""))
                  .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(on ? t.foreground : t.muted).child(sp.name))
                  .when(originView.recorded && originView.spaceId === sp.id, (e) => e.child(div().flex_none().px(4).h(16).flex().items_center().rounded(4).bg(tint(t.accent, "26")).border_1().border_color(tint(t.accent, "50")).text_size(10).font_semibold().text_color(t.accent).child("原属")))
                  .when(sp.matchedDir, (e) => e.child(div().flex_none().px(4).h(16).flex().items_center().rounded(4).bg(tint(t.accent, "1e")).text_size(10).text_color(t.accent).child("同目录")))
                  .when(sp.active, (e) => e.child(div().flex_none().px(4).h(16).flex().items_center().rounded(4).bg(tint(t.ansi2, "1c")).text_size(10).text_color(t.ansi2).child("当前")));
              }))))
            .child(h_flex().id("sm-sp-new").w_full().min_w(0).h(28).px(8).mt(2).gap(6).items_center().rounded(6).cursor_pointer().border_1().border_color(t.border)
              .when(selectedSpaceId === "__NEW__", (e) => e.bg(tint(t.accent, "20")).border_color(tint(t.accent, "55")))
              .when(selectedSpaceId !== "__NEW__", (e) => e.bg(t.background).hover((h) => h.bg(t.hover)))
              .on_click((_e, cx) => { this.targetSpaceManual = true; this.targetSpaceId = "__NEW__"; cx.notify(); })
              .child(div().flex_none().w(12).h(16).flex().items_center().justify_center().rounded(6).border_1()
                .border_color(selectedSpaceId === "__NEW__" ? t.accent : t.border).bg(selectedSpaceId === "__NEW__" ? t.accent : t.background)
                .text_size(10).text_color(t.background).child(selectedSpaceId === "__NEW__" ? "✓" : ""))
              .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child("+ 新建独立 Space"))))))
      // Metadata Bento Card
      .child(v_flex().w_full().min_w(0).p(12).gap(6).rounded(8).bg(t.raised).border_1().border_color(t.border).shadow_xs()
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
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child("对话内容预览"))
          .when(isDetailLoading, (e) => e.child(div().text_size(10).text_color(t.dim).child("加载中…")))
          .when(!isDetailLoading && detail?.elapsedMs != null, (e) => e.child(div().text_size(10).text_color(t.dim).child(`${detail.elapsedMs}ms`))))
        .when(Boolean(firstPrompt) && !previewTurns.some((x) => x.role === "user" && x.text === firstPrompt), (e) => e.child(v_flex().w_full().min_w(0).p(8).gap(4).rounded(8).bg(tint(t.accent, "0e")).border_1().border_color(tint(t.accent, "30"))
          .child(div().text_size(10).font_semibold().text_color(t.accent).child("首条提问"))
          .child(div().w_full().min_w(0).text_size(12).text_color(t.foreground).child(firstPrompt))))
        .when(previewTurns.length > 0, (e) => e.child(v_flex().w_full().min_w(0).gap(6)
          .children(previewTurns.map((turn, idx) => {
            const isUser = turn.role === "user";
            return v_flex().id(`sm-turn-${idx}`).w_full().min_w(0).p(8).gap(4).rounded(8)
              .bg(isUser ? tint(t.accent, "0c") : t.raised)
              .border_1().border_color(isUser ? tint(t.accent, "2a") : t.border)
              .child(div().text_size(10).font_semibold().text_color(isUser ? t.accent : t.muted).child(isUser ? "你" : meta.label))
              .child(div().w_full().min_w(0).text_size(12).text_color(t.foreground).child(turn.text));
          }))))
        .when(!previewTurns.length && !firstPrompt && !isDetailLoading, (e) => e.child(div().p(12).rounded(8).bg(t.raised).text_size(11).text_color(t.dim).child("暂无可预览的文本记录")))).child(scrollLane("sm-d-scroll")));

    return v_flex().relative()
      .when(isThreePane, (e) => e.flex_none().w(lay.detailWidth).border_l(1).border_color(this.colDragging?.side === "right" ? t.accent : t.border))
      .when(!isThreePane, (e) => e.flex_1().min_w(0))
      .h_full().min_h(0).bg(t.background)
      .child(h_flex().flex_none().h(36).px(12).gap(6).items_center().border_b(1).border_color(t.border)
        .when(!isThreePane, (e) => e.child(h_flex().id("sm-d-back").h(24).px(8).gap(4).flex_none().items_center().rounded(6).cursor_pointer().bg(t.raised).text_size(11).font_medium().text_color(t.foreground)
          .hover((h) => h.bg(t.hover))
          .on_click((_e, cx) => { this.detailKey = null; this.armedDelete = null; this.projectDeleteModal = null; this.renaming = null; cx.notify(); })
          .child("← 返回列表")))
        .when(Boolean(sMachine), (e) => e.child(div().flex_none().px(6).h(16).flex().items_center().rounded(4).bg(tint(t.accent, "1c")).text_size(10).font_medium().text_color(t.accent).child(sMachine)))
        .child(div().flex_none().px(6).h(16).flex().items_center().rounded(4).bg(tint(badgeColor, "20")).text_size(10).font_medium().text_color(badgeColor).child(meta.badge))
        .when(isLive, (e) => e.child(div().flex_none().px(6).h(16).flex().items_center().rounded(4).bg(tint(t.ansi2, "20")).text_size(10).text_color(t.ansi2).child("运行中")))
        .when(Boolean(this._activeTabId && ((this.tabIdBySessionId.get(sLiveKey) || (!sMachine ? this.tabIdBySessionId.get(s.id) : null) || []).includes(this._activeTabId) || s._tabId === this._activeTabId)), (e) => e.child(div().flex_none().px(6).h(16).flex().items_center().rounded(4).bg(tint(t.accent, "24")).text_size(10).font_semibold().text_color(t.accent).child("当前标签页")))
        .when(!isLive && Boolean(this._suspendedIdSet?.has(sLiveKey) || (!sMachine && this._suspendedIdSet?.has(s.id))), (e) => e.child(div().flex_none().px(6).h(16).flex().items_center().rounded(4).bg(tint(t.blocked, "22")).text_size(10).font_medium().text_color(t.blocked).child("已挂起")))
        .when(isArch, (e) => e.child(div().flex_none().px(6).h(16).flex().items_center().rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child("已归档")))
        .child(div().flex_1())
        .when(isThreePane, (e) => e.child(div().id("sm-d-close").px(6).py(2).rounded(4).cursor_pointer().text_size(11).text_color(t.dim).hover((h) => h.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.detailKey = null; this.renaming = null; this.armedDelete = null; this.projectDeleteModal = null; cx.notify(); }).child("✕"))))
      .child(body)
      .when(isThreePane, (e) => e.child(this.colSplitter(t, "right", lay.detailWidth)));
  }

  render(cx) {
    const sharedRev = shared("session-manager.rev");
    if (sharedRev?.rev && sharedRev.rev > this.rev && (cacheState.sessions.length > 0 || cacheState.byMachine.size > 0)) {
      this.sessions = cacheState.sessions;
      this.rev = sharedRev.rev;
      this.scheduleDeferredRebuild(cx);
    }
    const sharedSuspRev = shared("session-manager.suspend");
    if (sharedSuspRev?.rev && sharedSuspRev.rev > this.suspendRev) {
      this.suspendRev = sharedSuspRev.rev;
    }
    const rawMachines = machines() ?? [];
    const curMachineFp = machinesFingerprint(rawMachines);
    if (!checking() && curMachineFp !== this.lastMachineFp) {
      this.lastMachineFp = curMachineFp;
      cx.spawn(async (cx2) => {
        await cx2.sleep(0);
        this.reconcileRemoteMachines(cx2, { trigger: "auto" });
      });
    }
    const t = theme();
    const zoom = Number(settings()?.zoom) || 1;
    // Fetch host snapshots ONCE per render to avoid repeated Rust/JS bridge marshaling.
    const spacesList = spaces() ?? [];
    const allPanes = panes() ?? [];
    const termsList = terminals() ?? [];
    const foc = focused();
    const snap = { spacesList, allPanes, termsList, foc };
    const activeSpNow = spacesList.find((s) => s.active) || null;
    this._activeTabId = (activeSpNow?.tabs ?? []).find((tb) => tb.active)?.id || "";
    const isStandaloneNow = this.standalone || Boolean(this._activeTabId && allPanes.some((p) => p.tab === this._activeTabId && p.mod === "session-manager"));
    const cachedWide = isStandaloneNow ? cacheState.sizeByMode.wide : cacheState.sizeByMode.narrow;
    const wide = this.size?.width > 0 ? this.size.width / zoom : (cachedWide > 0 ? cachedWide : (isStandaloneNow ? 1280 : 380));
    this._renderedWide = wide;
    this._renderedStandalone = isStandaloneNow;
    const lay = computeSessionLayout(wide, this.leftWidth, this.detailWidth);
    const { isWide, isThreePane } = lay;
    const curHostMachine = normalizeMachine(activeSpNow?.machine);
    if (curHostMachine !== this.selectedMachine || curHostMachine !== this.lastHostMachine) {
      this.lastHostMachine = curHostMachine;
      this.selectedMachine = curHostMachine;
      this.selectedKeys.clear();
      this.selectedProjects.clear();
      this.exitStackedDetail(isThreePane);
      this.selectedProject = "__CURRENT__";
      this.planCache = null;
      this.scroll.scroll_to_item(0);
      if (!checking() && curHostMachine) {
        cx.spawn(async (cx2) => {
          await cx2.sleep(0);
          this.reconcileRemoteMachines(cx2, { trigger: "select", targetMachine: curHostMachine });
        });
      }
    }
    if (!cacheState.trashed.some((s) => normalizeMachine(s.machine) === curHostMachine)) {
      if (this.selectedProject === "__TRASH__") this.selectedProject = "__ALL__";
      if (this.scope === "trash") this.scope = "all";
    }
    const viewingTrash = isWide ? this.selectedProject === "__TRASH__" : this.scope === "trash";
    if (viewingTrash) this.batchMode = false;
    let { plan, liveMap, projectDir } = this.getPlan(isWide, cx, snap);
    if (this.agentFilter && !plan.agentFacets.some((a) => a.id === this.agentFilter)) {
      this.agentFilter = null;
      this.planCache = null;
      ({ plan, liveMap, projectDir } = this.getPlan(isWide, cx, snap));
    }
    const { rows, stats, agentFacets } = plan;
    const curMachineInfo = curHostMachine ? rawMachines.find((m) => m && m.name === curHostMachine) : null;
    const curMachineReady = curMachineInfo?.layout === "ready";
    const curMachineStatus = curHostMachine ? cacheState.remoteStatus?.get(curHostMachine) : null;
    const curMachineSyncing = Boolean(curMachineStatus?.syncing);
    const headerSyncing = resolveHeaderSyncState({ curHostMachine, localSyncing: this.syncing, curMachineStatus });
    this._lastRenderCtx = { rows, liveMap, isThreePane };
    if (!isStandaloneNow) {
      const hostContextKey = `${activeSpNow?.id || ""}\0${this._activeTabId}\0${projectDir}`;
      if (this.lastHostContextKey && hostContextKey !== this.lastHostContextKey && !isThreePane && (this.detailKey || this.renaming)) {
        this.exitStackedDetail(false);
        this.scroll.scroll_to_item(0);
      }
      this.lastHostContextKey = hostContextKey;
    }
    const isViewingArchived = (isWide && this.selectedProject === "__ARCHIVED__") || (!isWide && this.scope === "archived");
    const selectedCount = this.selectedKeys.size;
    const detailSession = this.detailKey ? (this.sessionsByKey.get(this.detailKey) ?? null) : null;
    const activeMenuSession = this.activeMenuKey ? (this.sessionsByKey.get(this.activeMenuKey) ?? null) : null;
    const showStackedDetail = !isThreePane && !this.batchMode && Boolean(detailSession);
    const compactHeader = wide > 0 && wide < 460;
    const damaged = [cacheState.damaged.get(curHostMachine), cacheState.damagedQueue].filter(Boolean);
    const machineSuspendSnap = pendingSuspendSnapshot(getMachineSuspendSnapshot(cacheState.suspendStore, curHostMachine), terminals() ?? []);
    // One machine at a time: while another one is being suspended, the button waits too.
    const machineSuspendBusy = cacheState.suspendBusy.get(curHostMachine) || [...cacheState.suspendBusy.values()][0] || null;
    const shownTerms = new Set(allPanes.map((p) => p.terminal));
    const liveOnOthers = termsList.filter((x) => extractTerminalMachine(x) !== curHostMachine && shownTerms.has(x.address ?? x.id) && isSuspendableAgentTerminal(x)).length;
    this._suspendedIdSet = buildSuspendedIdSet({ byMachine: { [curHostMachine]: machineSuspendSnap } }, curHostMachine);
    const suspendBtn = getSuspendButtonState({
      snapshot: machineSuspendSnap,
      liveCount: stats.openHereTotal + liveOnOthers,
      busyPhase: machineSuspendBusy?.phase || null,
      progress: machineSuspendBusy,
    });
    const pendingPreview = (machineSuspendSnap?.entries ?? [])
      .slice(0, 3)
      .map((e) => `[${e.agent || "agent"}] ${e.title || e.tabName || e.sessionId?.slice(0, 8) || "未命名"}`)
      .join(" / ");
    const suspendTooltip = suspendBtn.mode === "busy"
      ? (machineSuspendBusy?.phase === "resuming"
        ? `正在分批恢复挂起的 Agent（${machineSuspendBusy.done}/${machineSuspendBusy.total}）…`
        : machineSuspendBusy?.phase === "checking"
        ? "正在检查各个 Agent 有没有没发送的内容…"
        : `正在优雅终止并挂起 ${machineSuspendBusy?.total || stats.openHereTotal} 个 Agent…`)
      : suspendBtn.mode === "resume"
        ? `点击恢复 ${suspendBtn.count} 个挂起 Agent${pendingPreview ? `：${pendingPreview}${suspendBtn.count > 3 ? " …" : ""}` : ""}`
        : suspendBtn.mode === "suspend"
          ? `挂起运行中的 Agent：当前设备 ${stats.openHereTotal} 个，其他设备 ${liveOnOthers} 个（停止前会先确认；Space 和标签页保留，空白会话会关闭）`
          : "暂无运行中的 Agent 可挂起";

    const pill = (id, label, active, fn, count = null, autoNotify = true) => h_flex().id(id).h(24).px(8).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
      .when(active, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!active, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { cx.stop_propagation(); if (fn(cx) !== false && autoNotify) cx.notify(); })
      .child(label)
      .when(count !== null, (e) => e.child(div().text_size(10).text_color(t.dim).child(String(count))));

    const remoteBadge = curHostMachine
      ? h_flex().id("sm-remote-badge").h(20).px(6).gap(4).flex_none().items_center().rounded(6).bg(t.raised).cursor_pointer().text_size(11).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(curMachineSyncing
          ? `正在同步远程机 ${curHostMachine} 的会话…`
          : !curMachineReady
            ? `远程机 ${curHostMachine} 当前离线 (${curMachineInfo?.layout || "offline"}) · 点击重试同步`
            : curMachineStatus?.error
              ? `远程扫描异常: ${curMachineStatus.error} · 点击重试`
              : `当前 Space 远程主机：${curHostMachine}（已连接）· 点击立即同步`)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.reconcileRemoteMachines(cx, { trigger: "manual", targetMachine: curHostMachine, notifyUser: true });
        })
        .child(curMachineSyncing
          ? svg(CHROME("spinner")).size(10).flex_none().spin(900).text_color(t.accent)
          : div().flex_none().w(6).h(6).rounded(4).bg(curMachineReady ? (curMachineStatus?.error ? t.blocked : t.ansi2) : t.dim))
        .child(curHostMachine)
      : null;

    const header = h_flex().flex_none().min_w(0).overflow_hidden().h(36).px(12).gap(4).items_center().border_b(1).border_color(t.border)
      .child(svg("mods/session-manager/sessions.svg").size(14).flex_none().text_color(t.accent))
      .child(div().flex_none().font_semibold().text_size(13).child("会话管理"))
      .when(Boolean(remoteBadge), (e) => e.child(remoteBadge))
      .child(div().flex_none().px(6).h(20).flex().items_center().rounded(9999).bg(t.raised).text_size(10).text_color(t.muted).child(`${stats.filteredTotal}/${stats.total}`))
      .when(stats.liveTotal > 0 && !compactHeader, (e) => e.child(h_flex().flex_none().px(6).h(20).gap(4).items_center().rounded(9999).bg(tint(t.ansi2, "1a")).text_size(11).text_color(t.ansi2)
        .child(div().w(6).h(6).rounded(4).bg(t.ansi2)).child(`${stats.liveTotal} 运行中`)))
      .when(stats.liveTotal === 0 && suspendBtn.mode === "resume" && !compactHeader, (e) => e.child(h_flex().flex_none().px(6).h(20).gap(4).items_center().rounded(9999).bg(tint(t.blocked, "1c")).text_size(11).text_color(t.blocked)
        .child(div().w(6).h(6).rounded(4).bg(t.blocked)).child(`${suspendBtn.count} 已挂起`)))
      .child(div().flex_1().min_w(0))
      .child(h_flex().id("sm-suspend-toggle").h(24).px(6).gap(4).flex_none().items_center().rounded(6)
        .when(suspendBtn.mode !== "busy", (e) => e.cursor_pointer())
        .text_size(11)
        .when(suspendBtn.mode === "resume", (e) => e.bg(tint(t.ansi2, "1e")).text_color(t.ansi2).font_medium().hover((s) => s.bg(tint(t.ansi2, "30"))))
        .when(suspendBtn.mode === "busy", (e) => e.bg(tint(t.accent, "1a")).text_color(t.accent).font_medium())
        .when(suspendBtn.mode === "suspend", (e) => e.text_color(t.muted).hover((s) => s.bg(tint(t.blocked, "1a")).text_color(t.blocked)))
        .when(suspendBtn.mode === "idle", (e) => e.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.muted)))
        .tooltip(suspendTooltip)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.toggleSuspendForMachine(curHostMachine, cx, suspendBtn.mode);
        })
        .child(suspendBtn.mode === "busy"
          ? svg(CHROME("spinner")).size(11).flex_none().spin(900)
          : div().flex_none().child(suspendBtn.mode === "resume" ? "▶" : "⏸"))
        .when(!compactHeader || suspendBtn.mode === "resume" || suspendBtn.mode === "busy", (e) => e.child(compactHeader ? suspendBtn.compactLabel : suspendBtn.label)))
      .when(suspendBtn.mode === "resume", (e) => e.child(h_flex().id("sm-suspend-clear").h(24).w(22).flex_none().items_center().justify_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted)
        .hover((s) => s.bg(tint(t.blocked, "1c")).text_color(t.blocked))
        .tooltip(`清空待恢复队列（丢弃这 ${suspendBtn.count} 条挂起记录，不关闭任何已运行会话）`)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.clearSuspendSnapshot(curHostMachine, cx);
        })
        .child("×")))
      .when(!viewingTrash, (e) => e.child(h_flex().id("sm-batch-toggle").h(24).px(6).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
        .when(this.batchMode, (e) => e.bg(tint(t.accent, "22")).text_color(t.accent).font_medium())
        .when(!this.batchMode, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .tooltip("开启/关闭批量处理模式（批量归档 / 删除会话）")
        .on_click((_e, cx) => {
          this.batchMode = !this.batchMode;
          this.activeMenuKey = null;
          this.armedDelete = null;
          this.projectDeleteModal = null;
          if (this.batchMode) {
            this.projBatchMode = false;
            this.selectedProjects.clear();
            this.detailKey = null;
            this.renaming = null;
            this.renameAutoReconnect = false;
          } else {
            this.selectedKeys.clear();
          }
          cx.notify();
        })
        .child(this.batchMode ? `☑ (${selectedCount})` : (compactHeader ? "☐" : "☐ 批量"))))
      .child(h_flex().id("sm-refresh").h(24).px(6).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(curHostMachine ? `立即重新同步远程机 ${curHostMachine} 的全部 Agent CLI 会话` : "立即重新扫描当前设备全部 Agent CLI 会话")
        .on_click((_e, cx) => {
          if (curHostMachine) {
            this.reconcileRemoteMachines(cx, { trigger: "manual", targetMachine: curHostMachine, notifyUser: true });
            this.ensureLoaded(cx, { force: false, silent: true });
          } else {
            this.ensureLoaded(cx, { force: true, notifyUser: true });
          }
        })
        .child(headerSyncing ? svg(CHROME("spinner")).size(12).spin(900) : div().child("↻"))
        .when(!compactHeader, (e) => e.child(headerSyncing ? "同步中" : "刷新")))
      .when(!isStandaloneNow, (e) => e.child(h_flex().id("sm-open-tab").h(24).px(6).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("在宽屏独立标签页打开（Orca 三栏模式）")
        .on_click(() => run("tabs-names.open-sessions-tab"))
        .child(compactHeader ? "↗" : "↗ 宽屏")))
      .when(isStandaloneNow, (e) => e.child(h_flex().id("sm-dock-sidebar").h(24).px(6).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("关闭宽屏标签并回落到右侧边栏")
        .on_click(() => run("tabs-names.dock-sessions"))
        .child(compactHeader ? "↙" : "↙ 侧边栏")));

    const mainCol = v_flex().flex_1().h_full().min_w(0).min_h(0).overflow_hidden()
      // Narrow mode scope switcher (当前项目 = strictly current workspace; 全部项目 = all; 已归档 = archived)
      .when(!isWide, (e) => e.child(h_flex().flex_none().px(8).py(4).gap(4).border_b(1).border_color(t.border)
        .when(Boolean(projectDir), (x) => x.child(pill("sm-sc-proj", "当前项目", this.scope === "project", () => this.setScope("project"), stats.projectTotal)))
        .child(pill("sm-sc-all", "全部项目", this.scope === "all" || (!projectDir && this.scope === "project"), () => this.setScope("all"), stats.total))
        .child(pill("sm-sc-arch", "已归档", this.scope === "archived", () => this.setScope("archived"), stats.archivedTotal ?? 0))
        .when(stats.trashTotal > 0, (x) => x.child(pill("sm-sc-trash", "回收站", this.scope === "trash", () => this.setScope("trash"), stats.trashTotal)))))
      // Search bar
      .child(h_flex().flex_none().h(36).px(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(h_flex().flex_1().min_w(0).h(24).pl(8).pr(4).gap(4).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
          .child(svg(CHROME("search")).size(12).flex_none().text_color(t.dim))
          .child(Input.new(this.input).flex_1().min_w(0).text_size(12).text_color(t.foreground))
          .when(Boolean(this.query || this.input.value()), (x) => x.child(div().id("sm-q-clear").flex_none().px(4).rounded(4).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("清空搜索")
            .on_click((_e, cx) => { cx.stop_propagation(); this.input.set_value(""); this.query = ""; this.planCache = null; this.scroll.scroll_to_item(0); this.input.focus(); cx.notify(); }).child("✕"))))
        .child(pill("sm-f-live", "仅运行中", this.onlyLive, () => { this.onlyLive = !this.onlyLive; this.planCache = null; }))
        .child(pill("sm-f-sub", this.showSubagents ? "含子代理" : "子代理", this.showSubagents, () => { this.showSubagents = !this.showSubagents; this.planCache = null; this.scroll.scroll_to_item(0); }, stats.subagentTotal))
        .child(pill("sm-f-sched", this.showScheduled ? "含定时" : "定时任务", this.showScheduled, () => { this.showScheduled = !this.showScheduled; this.planCache = null; this.scroll.scroll_to_item(0); }, stats.scheduledTotal)))
      // Dynamic Agent CLI filter bar (flex_wrap so 5th/6th CLIs never silently clip on narrow widths)
      .child(h_flex().flex_none().px(8).py(4).gap(4).items_center().flex_wrap().border_b(1).border_color(t.border)
        .child(pill("sm-ag-all", "全部 CLI", !this.agentFilter, () => { this.agentFilter = null; this.planCache = null; }))
        .children(agentFacets.map((a) => pill(`sm-ag-${a.id}`, a.badge, this.agentFilter === a.id, () => {
          this.agentFilter = this.agentFilter === a.id ? null : a.id;
          this.planCache = null;
          this.scroll.scroll_to_item(0);
        }, a.count))))
      // Batch operations toolbar (fixed 32px single-line height + inline two-step arming, ZERO layout shift!)
      .when(this.batchMode, (e) => {
        const isBatchArmed = this.armedDelete?.scope === "batch-sessions";
        return e.child(h_flex().flex_none().h(32).px(12).gap(6).items_center().overflow_hidden().bg(tint(t.accent, "10")).border_b(1).border_color(tint(t.accent, "44"))
          .when(!isBatchArmed, (row) => row
            .child(div().flex_none().text_size(11).font_semibold().text_color(t.accent).child(`已选 ${selectedCount} 条`))
            .child(pill("sm-b-all", "全选", false, () => {
              for (const k of collectVisibleSessionKeys(rows)) this.selectedKeys.add(k);
              this.armedDelete = null;
            }))
            .when(selectedCount > 0, (x) => x
              .child(pill("sm-b-clear", "清空", false, () => { this.selectedKeys.clear(); this.armedDelete = null; }))
              .child(pill("sm-b-arch", isViewingArchived ? `取消归档 (${selectedCount})` : `归档 (${selectedCount})`, false, (cx) => this.runBatchArchive(!isViewingArchived, cx), null, false))
              .child(h_flex().id("sm-b-del").h(24).px(8).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).font_semibold()
                .bg(tint(t.ansi1, "20")).text_color(t.ansi1).hover((s) => s.bg(tint(t.ansi1, "32")))
                .tooltip("批量删除选中会话（原地二次确认）")
                .on_click((_e, cx) => {
                  const items = this.sessions.filter((s) => this.selectedKeys.has(sessionItemKey(s)));
                  this.armInlineDelete("batch-sessions", items, liveMap, cx);
                })
                .child(`删除 (${selectedCount})`)))
            .child(div().flex_1())
            .child(pill("sm-b-exit", "完成", false, () => { this.batchMode = false; this.selectedKeys.clear(); this.armedDelete = null; })))
          .when(isBatchArmed, (row) => row
            .child(div().flex_none().text_size(11).font_semibold().text_color(t.ansi1).child(`移入回收站（可撤销）`))
            .child(h_flex().id("sm-b-del").h(24).px(8).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).font_semibold()
              .bg(t.ansi1).text_color(t.background).hover((s) => s.bg(tint(t.ansi1, "dd")))
              .tooltip(this.armedDelete.skippedLiveCount ? `自动跳过 ${this.armedDelete.skippedLiveCount} 条运行中` : "立即移入本地回收站")
              .on_click((_e, cx) => this.deleteSessionsImmediate(this.armedDelete.items, liveMap, cx, { visibleRows: rows, isThreePane }))
              .child(`确认删除 ${this.armedDelete.items.length} 条？`))
            .child(div().flex_1())
            .child(pill("sm-b-arm-no", "取消", false, () => { this.armedDelete = null; }))));
      })
      .when(viewingTrash, (e) => e.child(div().id("sm-trash-note").flex_none().px(12).py(6).border_b(1).border_color(t.border).text_size(11).text_color(t.dim)
        .child(curHostMachine
          ? `${curHostMachine} 上的会话文件不会自动清理，随时可以恢复。`
          : "Claude 会话的文件最多保留 7 天，回收站超过 100 MB 时会提前清理。其他会话只是隐藏，随时可以恢复。")))
      // Session virtual list
      .child(this.error && !this.sessions.length && !curHostMachine
        ? div().flex_1().p(16).text_size(12).text_color(t.ansi1).child(this.error)
        : rows.length === 0
          ? div().flex_1().p(16).text_size(12).text_color(curHostMachine && curMachineStatus?.error && !curMachineSyncing ? t.ansi1 : t.dim).child(
            curHostMachine
              ? (curMachineSyncing
                ? `正在同步远程机 ${curHostMachine} 的会话…`
                : !curMachineReady
                  ? `远程机 ${curHostMachine} 当前离线 (${curMachineInfo?.layout || "offline"})`
                  : curMachineStatus?.error
                    ? `远程机 ${curHostMachine} 同步失败：${curMachineStatus.error}（点击右上角「刷新」重试）`
                    : "当前筛选条件下没有会话")
              : (headerSyncing ? "正在加载全部 Agent CLI 会话…" : "当前筛选条件下没有会话"),
          )
          : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
            .on_mouse_down("left", (e) => {
              this.hitMenuBadge = !this.batchMode && isRowMenuBadgeHit(e?.bounds?.width, e?.local_position?.x, settings()?.zoom, viewingTrash ? TRASH_BTN_W + 8 : 28);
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
                  if (Date.now() < (this.overlayClickGuardUntil || 0)) return;
                  const hitMenu = this.hitMenuBadge;
                  this.hitMenuBadge = false;
                  const row = rows.find((r) => r.key === key);
                  if (!row) return;
                  if (row.type === "project") { this.toggleFold(row.foldKey); cx.notify(); return; }
                  if (row.type === "trash" && hitMenu) this.restoreSessions([row.session], cx);
                  if (row.type !== "session") return;
                  if (this.batchMode) {
                    this.selectedKeys = toggleBatchKey(this.selectedKeys, sessionItemKey(row.session));
                    this.armedDelete = null;
                    cx.notify();
                  } else if (hitMenu) {
                    const k = sessionItemKey(row.session);
                    this.activeMenuKey = this.activeMenuKey === k ? null : k;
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
                    this.activeMenuKey = sessionItemKey(row.session);
                    cx.notify();
                  }
                })))
            .child(scrollLane("sm-vlist")));

    const showRowDock = !this.batchMode && Boolean(activeMenuSession);
    return v_flex().id("session-manager").relative().size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_size_change((size, cx) => {
        if (this.size?.width === size.width && this.size?.height === size.height) return;
        const z = Number(settings()?.zoom) || 1;
        const nextW = size.width / z;
        if (nextW > 0) {
          if (this._renderedStandalone) cacheState.sizeByMode.wide = nextW;
          else cacheState.sizeByMode.narrow = nextW;
        }
        const sameRendered = this._renderedWide > 0 && Math.abs(nextW - this._renderedWide) < 1;
        const sameSize = this.size && Math.abs(this.size.width - size.width) < 1 && Math.abs(this.size.height - size.height) < 1;
        this.size = size;
        if (sameSize || sameRendered) return;
        cx.notify();
      })
      .on_key_down((e, cx) => {
        if (this.suspendModal && (e.key === "escape" || e.key === "enter")) {
          this.suspendModal = null; cx.stop_propagation(); cx.notify();
        } else if (e.key === "escape") {
          if (this.renaming) { this.renaming = null; cx.stop_propagation(); cx.notify(); }
          else if (this.projectDeleteModal) { this.projectDeleteModal = null; cx.stop_propagation(); cx.notify(); }
          else if (this.armedDelete) { this.armedDelete = null; cx.stop_propagation(); cx.notify(); }
          else if (this.activeMenuKey) { this.activeMenuKey = null; cx.stop_propagation(); cx.notify(); }
          else if (this.batchMode) { this.batchMode = false; this.selectedKeys.clear(); cx.stop_propagation(); cx.notify(); }
          else if (this.projBatchMode) { this.projBatchMode = false; this.selectedProjects.clear(); cx.stop_propagation(); cx.notify(); }
          else if (this.detailKey) { this.detailKey = null; cx.stop_propagation(); cx.notify(); }
        } else if (e.key === "enter" && this.projectDeleteModal) {
          const m = this.projectDeleteModal;
          const rctx = this._lastRenderCtx;
          cx.stop_propagation();
          this.deleteSessionsImmediate(m.items, rctx?.liveMap ?? new Map(), cx, {
            visibleRows: rctx?.rows ?? [],
            isThreePane: Boolean(rctx?.isThreePane),
            projectCount: m.projectCount,
            projectDirs: m.projectDirs,
          });
        }
      })
      .when(Boolean(this.colDragging), (e) => e
        .on_window_mouse_move((m, cx) => this.dragCol(m, zoom, wide, cx))
        .on_window_mouse_up("left", (_m, cx) => this.dropCol(cx)))
      .child(header)
      .children(damaged.map((text, i) => div().id(`sm-damaged-${i}`).flex_none().px(12).py(6).border_b(1).border_color(t.border).text_size(11).text_color(t.ansi1).child(text)))
      .child(isThreePane
        ? h_flex().flex_1().w_full().min_w(0).min_h(0).items_stretch()
          .child(this.projectSidebar(t, plan, projectDir, liveMap, lay))
          .child(mainCol)
          .child(this.detailPanel(t, detailSession, liveMap, true, lay, rows, cx))
        : isWide
          ? h_flex().flex_1().w_full().min_w(0).min_h(0).items_stretch()
            .child(this.projectSidebar(t, plan, projectDir, liveMap, lay))
            .child(showStackedDetail ? this.detailPanel(t, detailSession, liveMap, false, lay, rows, cx) : mainCol)
          : (showStackedDetail ? this.detailPanel(t, detailSession, liveMap, false, lay, rows, cx) : mainCol))
      // Floating Row Action Dock (absolute bottom, ZERO layout shift + click-through guard!)
      .when(showRowDock, (e) => {
        const s = activeMenuSession;
        const isArch = Boolean(s.archived || s.hidden);
        const canDel = canDeleteSession(s, liveMap);
        const guardOverlay = (cx) => { this.overlayClickGuardUntil = Date.now() + 240; cx.stop_propagation(); };
        return e.child(h_flex().id("sm-row-dock").absolute().bottom(14).left(0).right(0).justify_center().px(12)
          .child(h_flex().max_w(640).px(12).h(36).gap(6).items_center().rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
            .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
            .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
            .child(div().max_w(140).min_w(0).truncate().text_size(11).font_medium().text_color(t.foreground).child(s.title || s.id))
            .child(div().w(1).h(16).bg(t.border))
            .child(pill("sm-act-open", "打开", false, (cx) => { guardOverlay(cx); this.activeMenuKey = null; this.openSession(s, cx); cx.notify(); }, null, false))
            .child(pill("sm-act-ref", "复制引用", false, (cx) => { guardOverlay(cx); this.copySessionRef(s, liveMap, cx); this.activeMenuKey = null; cx.notify(); }, null, false))
            .child(pill("sm-act-ren", "改标题", false, (cx) => { guardOverlay(cx); this.startRename(s, cx); }, null, false))
            .child(pill("sm-act-pin", s.pinned ? "取消置顶" : "置顶", Boolean(s.pinned), (cx) => { guardOverlay(cx); this.togglePin(s, cx); }, null, false))
            .child(pill("sm-act-arch", isArch ? "取消归档" : "归档", isArch, (cx) => { guardOverlay(cx); this.toggleArchive(s, cx); }, null, false))
            .child(h_flex().id("sm-act-del").h(24).px(8).flex_none().items_center().rounded(6).text_size(11)
              .when(!canDel, (b) => b.opacity(0.4).bg(t.raised).text_color(t.dim))
              .when(canDel, (b) => b.cursor_pointer().bg(tint(t.ansi1, "1e")).text_color(t.ansi1).hover((s2) => s2.bg(tint(t.ansi1, "32")))
                .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
                .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
                .on_click((_e, cx) => { guardOverlay(cx); this.deleteSessionsImmediate([s], liveMap, cx, { visibleRows: rows, isThreePane }); }))
              .tooltip(canDel ? "直接移入本地回收站（可一键撤销）" : "运行中会话无法删除")
              .child("删除"))
            .child(pill("sm-act-x", "✕", false, (cx) => { guardOverlay(cx); this.activeMenuKey = null; }))));
      })
      // Floating Undo Toast (absolute bottom, 8s auto-dismiss, accumulative multi-delete Undo, ZERO layout shift + click-through guard!)
      .when(Boolean(this.undoBanner), (e) => {
        const u = this.undoBanner;
        const guardOverlay = (cx) => { this.overlayClickGuardUntil = Date.now() + 240; cx.stop_propagation(); };
        const sub = u.kind === "archive"
          ? "可在「已归档」找回"
          : (u.skippedLiveCount ? `已跳过 ${u.skippedLiveCount} 条运行中 · 已移入回收站` : "已安全移入回收站");
        return e.child(h_flex().id("sm-undo-toast").absolute().bottom(showRowDock ? 58 : 14).left(0).right(0).justify_center().px(12)
          .child(h_flex().max_w(480).px(12).h(36).gap(8).items_center().rounded(8).bg(t.popover).border_1().border_color(tint(t.accent, "55")).shadow_md()
            .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
            .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
            .child(div().flex_none().w(7).h(7).rounded(4).bg(t.accent))
            .child(div().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(`${u.label} · ${sub}`))
            .child(h_flex().id("sm-undo-run").h(24).px(8).flex_none().items_center().rounded(6).cursor_pointer().bg(t.accent).text_size(11).font_semibold().text_color(t.background)
              .hover((h) => h.bg(tint(t.accent, "dd")))
              .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
              .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
              .on_click((_e, cx) => { guardOverlay(cx); this.executeUndo(cx); }).child("↩ 撤销"))
            .child(div().id("sm-undo-x").px(4).flex_none().cursor_pointer().text_size(11).text_color(t.dim).hover((h) => h.text_color(t.foreground))
              .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
              .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
              .on_click((_e, cx) => { guardOverlay(cx); ++this.undoSeq; this.undoBanner = null; cx.notify(); }).child("✕"))));
      })
      // Floating Rename Overlay Card (absolute centered, ZERO layout shift + click-through guard!)
      .when(Boolean(this.renaming), (e) => {
        const guardOverlay = (cx) => { this.overlayClickGuardUntil = Date.now() + 240; cx.stop_propagation(); };
        const renMachine = normalizeMachine(this.renaming.machine);
        const renTerm = liveMap.get(liveSessionKey(renMachine, this.renaming.id)) || (!renMachine ? liveMap.get(this.renaming.id) : null);
        const renCanOffer = this.canShowTitle(this.renaming, renTerm);
        const renBusy = renTerm ? isTerminalBusy(renTerm) : false;
        return e.child(div().id("sm-rename-modal").absolute().inset_0().flex().items_center().justify_center().bg("#00000028")
          .on_mouse_down("left", (_e, cx) => { guardOverlay(cx); this.renaming = null; this.renameAutoReconnect = false; cx.notify(); })
          .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
          .child(v_flex().id("sm-rename-card").w(360).p(16).gap(8).rounded(8).bg(t.popover).border_1().border_color(t.accent).shadow_md()
            .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
            .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
            .child(div().text_size(13).font_semibold().text_color(t.foreground).child("修改会话标题"))
            .child(Input.new(this.renameInput).w_full().min_w(0).h(28).px(8).rounded(6).bg(t.background).border_1().border_color(t.accent).text_size(12).text_color(t.foreground))
            .when(renCanOffer && renBusy, (x) => x.child(div().id("sm-ren-reconnect-busy").px(8).py(6).rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(t.dim)
              .child("当前 CLI 正在运行中 · 保存后仅更新标签与磁盘记录（不打断任务）")))
            .when(renCanOffer && !renBusy, (x) => x.child(h_flex().id("sm-ren-reconnect").w_full().px(8).py(6).gap(8).items_center().rounded(6).cursor_pointer()
              .bg(this.renameAutoReconnect ? tint(t.accent, "14") : t.raised)
              .border_1().border_color(this.renameAutoReconnect ? tint(t.accent, "55") : t.border)
              .hover((h) => h.bg(t.hover))
              .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
              .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
              .on_click((_e, cx) => { guardOverlay(cx); this.renameAutoReconnect = !this.renameAutoReconnect; cx.notify(); })
              .child(div().flex_none().w(14).h(16).flex().items_center().justify_center().rounded(4).border_1()
                .border_color(this.renameAutoReconnect ? t.accent : t.border)
                .bg(this.renameAutoReconnect ? t.accent : t.background)
                .text_size(10).font_semibold().text_color(this.renameAutoReconnect ? t.background : t.dim)
                .child(this.renameAutoReconnect ? "✓" : ""))
              .child(v_flex().flex_1().min_w(0).gap(2)
                .child(div().text_size(11).font_medium().text_color(t.foreground).child("保存后原位重连空闲 CLI 刷新底部标题"))
                .child(div().text_size(10).text_color(t.dim).child("安全退出并原位 --resume，完整保留上下文")))))
            .child(h_flex().gap(8).justify_end()
              .child(h_flex().id("sm-ren-no").h(24).px(12).items_center().rounded(6).cursor_pointer().bg(t.raised).text_size(11).text_color(t.muted).hover((h) => h.bg(t.hover).text_color(t.foreground))
                .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
                .on_click((_e, cx) => { guardOverlay(cx); this.renaming = null; this.renameAutoReconnect = false; cx.notify(); }).child("取消"))
              .child(h_flex().id("sm-ren-ok").h(24).px(12).items_center().rounded(6).cursor_pointer().bg(t.accent).text_size(11).font_semibold().text_color(t.background).hover((h) => h.bg(tint(t.accent, "dd")))
                .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
                .on_click((_e, cx) => { guardOverlay(cx); this.commitRename(cx); }).child("保存")))));
      })
      // Floating Single-Project Delete Confirm Card (absolute centered overlay, ZERO layout shift + click-through guard!)
      .when(Boolean(this.projectDeleteModal), (e) => {
        const m = this.projectDeleteModal;
        const guardOverlay = (cx) => { this.overlayClickGuardUntil = Date.now() + 240; cx.stop_propagation(); };
        return e.child(div().id("sm-proj-del-modal").absolute().inset_0().flex().items_center().justify_center().bg("#00000038")
          .on_mouse_down("left", (_e, cx) => { guardOverlay(cx); this.projectDeleteModal = null; cx.notify(); })
          .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
          .child(v_flex().id("sm-proj-del-card").w(340).p(16).gap(8).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
            .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
            .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
            .child(div().text_size(13).font_semibold().text_color(t.foreground).child(`删除项目「${m.projectName}」的全部会话？`))
            .child(div().text_size(12).text_color(t.muted)
              .child(`将移出 ${m.items.length} 条历史会话${m.skippedLiveCount ? `（自动跳过 ${m.skippedLiveCount} 条运行中会话）` : ""}。文件会安全移入本地回收站，删除后可一键撤销恢复。`))
            .child(h_flex().pt(4).gap(8).justify_end()
              .child(h_flex().id("sm-pdm-no").h(28).px(12).items_center().rounded(6).cursor_pointer().bg(t.raised).text_size(12).text_color(t.muted).hover((h) => h.bg(t.hover).text_color(t.foreground))
                .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
                .on_click((_e, cx) => { guardOverlay(cx); this.projectDeleteModal = null; cx.notify(); }).child("取消"))
              .child(h_flex().id("sm-pdm-ok").h(28).px(12).items_center().rounded(6).cursor_pointer().bg(t.ansi1).text_size(12).font_semibold().text_color(t.background).hover((h) => h.bg(tint(t.ansi1, "dd")))
                .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
                .on_click((_e, cx) => { guardOverlay(cx); this.deleteSessionsImmediate(m.items, liveMap, cx, { visibleRows: rows, isThreePane, projectCount: m.projectCount, projectDirs: m.projectDirs }); })
                .child(`确认删除 (${m.items.length})`)))));
      })
      .when(Boolean(this.suspendModal), (e) => {
        const m = this.suspendModal;
        const guardOverlay = (cx) => { this.overlayClickGuardUntil = Date.now() + 240; cx.stop_propagation(); };
        const cancel = (cx) => { guardOverlay(cx); this.suspendModal = null; cx.notify(); };
        const now = new Map((terminals() ?? []).map((x) => [x.address ?? x.id, x]));
        const nameOf = (machine) => machine || "这台电脑";
        const stops = (g) => {
          const busy = g.candidates.filter((c) => isTerminalBusy(now.get(c.address))).length;
          return [
            `${g.candidates.length} 个 Agent 会停止`,
            busy && `${busy} 个正在执行任务或等你回复，会被中断`,
            g.unsent && `${g.unsent} 个有没发送的内容，会丢失`,
            g.unread && `${g.unread} 个没能读到屏幕，可能也有没发送的内容`,
          ].filter(Boolean).join("；");
        };
        const several = m.groups.length > 1, first = m.groups[0];
        const total = m.groups.reduce((n, g) => n + g.candidates.length, 0);
        const blank = m.groups.some((g) => g.candidates.some((c) => !c.preResume?.sessionId));
        const go = (id, label, groups, main) => h_flex().id(id).h(28).px(12).items_center().rounded(6).cursor_pointer().text_size(12)
          .when(main, (b) => b.bg(t.ansi1).font_semibold().text_color(t.background).hover((h) => h.bg(tint(t.ansi1, "dd"))))
          .when(!main, (b) => b.bg(t.raised).border_1().border_color(t.border).text_color(t.ansi1).hover((h) => h.bg(t.hover)))
          .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
          .on_click((_e, cx) => {
            cancel(cx);
            const [one, ...next] = groups.map((g) => g.machine);
            this.toggleSuspendForMachine(one, cx, "suspend", new Set(groups.flatMap((g) => g.candidates.map((c) => c.address))), next);
          })
          .child(label);
        return e.child(div().id("sm-suspend-modal").absolute().inset_0().px(12).flex().items_center().justify_center().bg("#00000038")
          .on_mouse_down("left", (_e, cx) => cancel(cx))
          .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
          .child(v_flex().id("sm-suspend-card").w_full().max_w(340).p(16).gap(8).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
            .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
            .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
            .child(div().text_size(13).font_semibold().text_color(t.foreground).child(several ? `挂起 ${m.groups.length} 台设备上的 ${total} 个 Agent？` : `挂起${first.machine ? ` ${first.machine} 上` : "这台电脑上"}的 ${total} 个 Agent？`))
            .children(m.groups.map((g) => div().text_size(12).text_color(t.muted).child(`${several ? `${nameOf(g.machine)}：` : ""}${stops(g)}。`)))
            .when(m.queued.length > 0, (c) => c.child(div().text_size(12).text_color(t.muted).child(`${m.queued.map(nameOf).join("、")} 还有待恢复的 Agent，这次不挂起。先到那台设备的 Space 里恢复或清空。`)))
            .child(div().text_size(12).text_color(t.muted).child(`Space、标签页和分屏都会保留，之后可以${several || first.machine !== m.machine ? "在各台设备的 Space 里" : ""}一键恢复。${blank ? "没有对话记录的空白会话会直接关闭。" : ""}`))
            .child(h_flex().pt(4).gap(8).justify_end()
              .child(h_flex().id("sm-sus-no").h(28).px(12).items_center().rounded(6).cursor_pointer().bg(t.raised).border_1().border_color(t.accent).text_size(12).text_color(t.foreground).hover((h) => h.bg(t.hover))
                .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
                .on_click((_e, cx) => cancel(cx)).child("取消"))
              .when(several && first.machine === m.machine, (c) => c.child(go("sm-sus-ok", `只挂起${first.machine ? ` ${first.machine}` : "这台电脑"} (${first.candidates.length})`, [first], false)))
              .child(several ? go("sm-sus-all", `全部挂起 (${total})`, m.groups, true) : go("sm-sus-ok", `停止并挂起 (${total})`, m.groups, true)))));
      });
  }
}
