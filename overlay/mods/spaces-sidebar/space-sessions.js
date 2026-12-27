// The sessions under each space that aren't open: what there is, resuming one (clean single tab,
// or in-place for an active suspended slot), closing an open one (graceful exit + closing its pane/tab
// while protecting the last tab of a Space), detaching to shell, and permanent deletion. Drawn by main.js.

import { mkdir, unlink, writeFile } from "fs/promises";
import {
  agents, appHome, exec, hc, home, knownAgents, machines, notify, openOverlay, panes, readTextFile, run, setShared, shared, spaces, terminals, window,
} from "herdr";
import { draftState } from "./agent-draft.js";
import { isConfirmedShell } from "./agent-state.js";
import * as alias from "./alias.js";
import * as model from "./model.js";
import * as names from "./names.js";
import { daemonFetch } from "./daemon-fetch.js";
import { findNodeBin, isWinPlatform } from "./platform-runtime.js";
import { findToolBin } from "./tool-bin.js";
import {
  AGENT_FOLD_KEY, agentLabel, runningTokens, setAgentFold, unfiledId,
} from "./space-agents.js";
import {
  BATCH_CLOSE_KEY, BATCH_DELETE_KEY, BATCH_OPEN_KEY, BATCH_START_SOFT_LIMIT, planBatchCloseSpaces,
} from "./space-batch.js";

export const OPEN_KEY = "spaces-sidebar.openSession";
// { address, title?, force?, keepShell?, at }: from the confirm dialog, Spaces ×, Agents ×, and right-click menus.
export const CLOSE_KEY = "spaces-sidebar.closeSession";
// { item?, address?, title?, agent?, id?, machine?, key?, confirmed?, at }: permanent hard delete from menu or confirm dialog.
export const DELETE_KEY = "spaces-sidebar.deleteSession";
const TICK = 1000;
const SETTLE = 1500; // agents or spaces changed
const FOLLOW = 5000; // the session manager read the sessions again
const PERIOD = 60000;
const REMOTE_PERIOD = 300000;
const PENDING_OPEN_MS = 20000;
const SH_SESSION_DAEMON = "session-manager.daemon";
const AGENT_KEY_MAP = {
  agy: "antigravity", antigravity: "antigravity", "antigravity-cli": "antigravity",
  claude: "claude", "claude-code": "claude", codex: "codex", opencode: "opencode", pi: "pi", gemini: "gemini",
};
function normAgentKey(raw) {
  const base = (String(raw ?? "").trim().split(/[\\/]/).pop() || "").replace(/^-/, "").replace(/\.(exe|cmd|bat|ps1|com)$/i, "").toLowerCase();
  return AGENT_KEY_MAP[base] || "";
}
function extractSessionIdFast(argv) {
  if (!Array.isArray(argv) || !argv.length) return "";
  const parts = argv.map((x) => String(x ?? "").trim()).filter(Boolean);
  const valFlags = new Set(["--conversation", "--resume", "--session-id", "--session", "-r", "-s"]);
  for (let i = 0; i < parts.length; i++) {
    const cur = parts[i];
    if (valFlags.has(cur) && i + 1 < parts.length && parts[i + 1] && !parts[i + 1].startsWith("-")) return parts[i + 1];
    const eq = cur.indexOf("=");
    if (eq > 0 && valFlags.has(cur.slice(0, eq)) && cur.slice(eq + 1) && !cur.slice(eq + 1).startsWith("-")) return cur.slice(eq + 1);
  }
  const hasCodex = parts.some((p) => normAgentKey(p) === "codex");
  if (hasCodex) {
    const idx = parts.indexOf("resume");
    if (idx >= 0 && idx + 1 < parts.length && parts[idx + 1] && !parts[idx + 1].startsWith("-")) return parts[idx + 1];
  }
  return "";
}
function parseKeyMeta(key, machine = "") {
  const k = String(key || "").trim();
  if (!k) return { agent: "", id: "" };
  const body = machine && k.startsWith(`${machine}:`) ? k.slice(machine.length + 1) : k;
  const sep = body.indexOf(":");
  if (sep <= 0) return { agent: "", id: "" };
  return { agent: body.slice(0, sep).toLowerCase(), id: body.slice(sep + 1) };
}
const CONFIRM_CLOSE = {
  busy: "它正在执行任务或等你回复，关闭会中断它并关闭对应标签页（分屏仅关当前窗格），输入框里没发送的内容也会丢失。对话之后可从历史恢复。",
  draft: "输入框里还有没发送的内容，关闭后会丢失并关闭对应标签页，对话之后可从历史恢复。",
  unread: "没能读到它的屏幕，无法确认输入框里有没有没发送的内容。关闭后这些内容会丢失，对话之后可从历史恢复。",
  unknown: "还找不到它的会话记录，关闭后可能无法恢复。",
};
const CONFIRM_SHELL = {
  busy: "它正在执行任务或等你回复，退回到 Shell 会中断它，输入框里没发送的内容也会丢失。标签页会保留，对话之后可从历史恢复。",
  draft: "输入框里还有没发送的内容，退回到 Shell 后会丢失，标签页会保留，对话之后可从历史恢复。",
  unread: "没能读到它的屏幕，无法确认输入框里有没有没发送的内容。退回到 Shell 后这些内容会丢失，标签页会保留。",
  unknown: "还找不到它的会话记录，退回到 Shell 后可能无法恢复。",
};

const readyMachines = () => machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name);
const machineOfAddress = (address) => model.machineOf(String(address ?? "")) ?? "";
const clip = (argv) => (Array.isArray(argv) ? argv.map((a) => String(a).slice(0, 300)) : undefined);
function raceWithSleep(promise, ms, sleepFn, label = "worker") {
  if (typeof sleepFn !== "function" || !(ms > 0)) return promise;
  promise.catch(() => {});
  return Promise.race([
    promise,
    sleepFn(ms).then(() => ({ ok: false, reason: `${label} 超时（${Math.round(ms / 1000)}s），请重试` })),
  ]);
}

export class SpaceSessions {
  constructor() {
    this.catalog = { bySpace: {}, byFolder: {}, links: {} };
    this.pages = new Map(); // space or unfiled id -> pages shown
    this.opening = new Set(); // session keys currently restoring
    this.pendingOpen = new Map(); // session key -> expiresAtMs (hides row right after launch until catalog catches up)
    this.closing = new Set(); // terminal addresses
    this.optimisticClosed = new Set(); // terminal addresses optimistically closed (<16ms UI feedback)
    this.deleting = new Set(); // session keys or terminal addresses currently being permanently deleted
    this.batchBusy = ""; // "" | "open" | "close" | "delete"
    this.tokens = new Set();
    this.drawn = new Map();
    this.programs = {}; // agent -> its Program, for the icon
    this.seen = "";
    this.rev = undefined;
    this.ranAt = 0;
    this.running = false;
    this.again = false;
    this._loadPromise = null;
    this._sessionDaemon = null;
    this._sessionDaemonBoot = null;
    this.remoteAt = {}; // machine -> when it was last asked
  }

  start(cx) {
    cx.spawn(async (cx) => {
      try { for (const p of await knownAgents()) this.learn(p); } catch {}
      cx.notify();
      // Pre-warm session-daemon lazily after initial render so the first close/restart is 0ms cold-start.
      if (cx?.sleep) await cx.sleep(250);
      await this._ensureSessionDaemon(cx).catch(() => {});
    });
    cx.timer.every(TICK, (cx) => this.tick(cx));
  }

  learn(p) {
    if (!p?.key) return;
    const key = p.key === "agy" || p.key === "antigravity-cli" ? "antigravity" : p.key === "claude-code" ? "claude" : p.key;
    this.programs[key] = p;
  }

  // Once a draw, before the lists are read.
  beforeDraw(list, terms) {
    for (const a of list) this.learn(a.program);
    if (this.optimisticClosed.size) {
      const liveSet = new Set(terms.filter((t) => t?.state === "live").map((t) => t.address));
      for (const addr of [...this.optimisticClosed]) {
        if (!liveSet.has(addr) && !this.closing.has(addr)) this.optimisticClosed.delete(addr);
      }
    }
    const effectiveTerms = this.optimisticClosed.size ? terms.filter((t) => !this.optimisticClosed.has(t.address)) : terms;
    this.tokens = runningTokens(effectiveTerms, isConfirmedShell);
    this.drawn = new Map(); // a draw asks for the same list several times
  }

  notOpen(id, list) {
    if (!list?.length) return [];
    const now = Date.now();
    if (!this.drawn.has(id)) {
      this.drawn.set(id, list.filter((s) => {
        if (this.tokens.has(`${s.machine}\0${s.id}`)) return false;
        const pend = this.pendingOpen.get(s.key);
        if (pend) {
          if (pend > now) return false;
          this.pendingOpen.delete(s.key);
        }
        return true;
      }));
    }
    return this.drawn.get(id);
  }

  closed(spaceId) { return this.notOpen(spaceId, this.catalog.bySpace[spaceId]); }
  unfiled(folderId) { return this.notOpen(unfiledId(folderId), this.catalog.byFolder[folderId]); }

  tick(cx) {
    // Always drain pending open/close requests even when the sidebar did not re-render (e.g. collapsed/hidden).
    this.takeRequest(cx);
    if (!window()?.visible || this.running) return;
    const now = Date.now();
    const liveTerms = terminals().filter((t) => t.state === "live");
    const seen = JSON.stringify([
      agents().map((a) => [a.address, a.tab, a.status]),
      liveTerms.length,
      spaces().map((s) => [s.id, s.folder]),
      (shared(model.KEY)?.root ?? []).map((e) => (typeof e === "string" ? e : [e.id, e.spaces])),
      machines().map((m) => [m.name, m.layout]),
    ]);
    const rev = shared("session-manager.rev")?.rev;
    const since = now - this.ranAt;
    if (!((seen !== this.seen && since > SETTLE) || (rev !== this.rev && since > FOLLOW) || since > PERIOD)) return;
    this.seen = seen;
    this.rev = rev;
    this.refresh(cx);
  }

  refresh(cx) {
    if (this.running) { this.again = true; return; }
    this.running = true;
    this.ranAt = Date.now();
    cx.spawn(async (cx) => {
      try {
        const ready = readyMachines();
        await this.load(ready, cx);
        this.syncRemote(ready, cx);
      } finally {
        this.running = false;
        if (this.again) { this.again = false; this.refresh(cx); }
        cx.notify();
      }
    });
  }

  // Reads what is open and what isn't, from the terminals as they are now.
  // Coalesces concurrent callers so `open()` and `refresh()` never race on space-homes.json / cache.json.
  async load(ready, cx = null) {
    if (this._loadPromise) {
      await this._loadPromise.catch(() => {});
    }
    const runLoad = async () => {
      const r = await this.worker("catalog", {
        machines: ready,
        folders: shared(model.KEY) ?? null,
        spaces: spaces().map((s) => ({
          id: s.id, name: s.name, machine: s.machine ?? null, folder: s.folder,
          tabs: (s.tabs ?? []).map((tab) => ({ id: tab.id, name: tab.name, named: tab.named })),
        })),
        panes: panes().filter((p) => p.terminal).map((p) => ({ pane: p.pane, tab: p.tab, terminal: p.terminal, cwd: p.cwd, title: p.title })),
        terminals: terminals().filter((t) => t.state === "live").map((t) => ({
          address: t.address, state: t.state, agent: t.agent, title: t.title, cwd: t.cwd, pid: t.pid, turn: t.turn,
          status: t.status, status_ms: t.status_ms, created_ms: t.created_ms, labels: t.labels, argv: clip(t.argv),
          program: t.program && { key: t.program.key, name: t.program.name, shell: t.program.shell, agent: t.program.agent },
          foreground: t.foreground && { name: t.foreground.name, pid: t.foreground.pid, cwd: t.foreground.cwd, argv: clip(t.foreground.argv) },
        })),
      }, 40000, cx);
      if (r.ok) this.catalog = { bySpace: r.bySpace, byFolder: r.byFolder, links: r.links };
      else console.log(`spaces-sidebar sessions: ${r.reason}`);
    };
    const p = runLoad();
    this._loadPromise = p;
    try { await p; } finally { if (this._loadPromise === p) this._loadPromise = null; }
  }

  // SSH machines' sessions, seldom: each ask is a run over there.
  syncRemote(ready, cx, { force = false } = {}) {
    const now = Date.now();
    const due = ready.filter((m) => force || now - (this.remoteAt[m] ?? 0) > REMOTE_PERIOD);
    if (!due.length) return;
    for (const m of due) this.remoteAt[m] = now;
    cx.spawn(async (cx) => {
      const r = await this.worker("sync-remote", { machines: due, maxAgeMs: force ? 0 : REMOTE_PERIOD - 60000 }, 110000, cx);
      if (r.machines?.some((m) => m.ok && !m.fresh)) this.refresh(cx);
    });
  }

  _sessionDaemonStateFile() {
    return `${appHome()}/data/session-manager/daemon.json`;
  }

  _rpcOpts(cx, timeoutMs) {
    return { timeoutMs, sleepFn: cx, exec, home: home(), appHome: appHome(), platform: window()?.platform };
  }

  async _readLiveSessionDaemon(cx = null) {
    try {
      const raw = await readTextFile(this._sessionDaemonStateFile());
      if (!raw) return null;
      let st = null;
      try { st = JSON.parse(raw); } catch { return null; }
      if (st?.v !== 1 || !st.port || !st.token) return null;
      const r = await daemonFetch(st, "/health", { headers: { "x-herdr-token": st.token } }, this._rpcOpts(cx, 1200));
      if (!r.ok) return null;
      this._sessionDaemon = st;
      try { setShared(SH_SESSION_DAEMON, { port: st.port, host: st.host, token: st.token }); } catch {}
      return st;
    } catch {
      return null;
    }
  }

  async _ensureSessionDaemon(cx = null, forceRefresh = false) {
    if (!forceRefresh) {
      const sh = shared(SH_SESSION_DAEMON);
      if (sh?.port && sh?.token) return (this._sessionDaemon = sh);
      if (this._sessionDaemon?.port && this._sessionDaemon?.token) return this._sessionDaemon;
    }
    const live = await this._readLiveSessionDaemon(cx);
    if (live) return live;
    if (!this._sessionDaemonBoot) {
      this._sessionDaemonBoot = (async () => {
        const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: window()?.platform });
        if (!node) return null;
        const dataDir = `${appHome()}/data/session-manager`;
        const sf = this._sessionDaemonStateFile();
        const script = `${appHome()}/mods/session-manager/session-daemon.mjs`;
        await mkdir(dataDir, { recursive: true }).catch(() => {});
        if (isWinPlatform(window()?.platform)) {
          await exec(node, [script, sf, dataDir, "--detach"], { timeout: 5000 }).catch(() => {});
        } else {
          await exec("sh", [
            "-c",
            'LOCK="$4/daemon-boot.lock"; if ! mkdir "$LOCK" 2>/dev/null; then [ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ] && rmdir "$LOCK" 2>/dev/null && mkdir "$LOCK" 2>/dev/null || exit 0; fi; trap \'rmdir "$LOCK" 2>/dev/null || true\' EXIT; nohup "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 & sleep 0.08',
            "sdaemon", node, script, sf, dataDir,
          ], { timeout: 5000 }).catch(() => {});
        }
        for (let i = 0; i < 32; i++) {
          const ok = await this._readLiveSessionDaemon(cx);
          if (ok) return ok;
          if (cx?.sleep) await cx.sleep(25);
          else break;
        }
        return null;
      })().finally(() => { this._sessionDaemonBoot = null; });
    }
    return this._sessionDaemonBoot;
  }

  async _postSessionDaemon(action, payload, timeoutMs, cx = null, retry = true) {
    const st = await this._ensureSessionDaemon(cx, !retry);
    if (!st) return null;
    try {
      const r = await daemonFetch(st, "/space-session", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": st.token },
        body: JSON.stringify({ action, dataDir: `${appHome()}/data/session-manager`, payload }),
      }, this._rpcOpts(cx, timeoutMs));
      const d = await r.json().catch(() => null);
      if (!r.ok || !d || typeof d !== "object") {
        if (retry && (r.status === 401 || r.status >= 500)) {
          this._sessionDaemon = null;
          try { setShared(SH_SESSION_DAEMON, null); } catch {}
          return this._postSessionDaemon(action, payload, timeoutMs, cx, false);
        }
        return null;
      }
      return d;
    } catch {
      if (retry) {
        this._sessionDaemon = null;
        try { setShared(SH_SESSION_DAEMON, null); } catch {}
        return this._postSessionDaemon(action, payload, timeoutMs, cx, false);
      }
      return null;
    }
  }

  _resolveKnownKey(address, machine, a = null) {
    if (this.catalog.links[address]) return this.catalog.links[address];
    const term = terminals().find((t) => t.address === address && t.state === "live");
    if (!term) return "";
    const sid = extractSessionIdFast(term.foreground?.argv) || extractSessionIdFast(term.argv);
    if (!sid) return "";
    const agent = normAgentKey(a?.program?.key)
      || normAgentKey(term.program?.key)
      || normAgentKey(typeof term.status === "object" ? term.status?.app : "")
      || normAgentKey(term.foreground?.name || term.foreground?.argv?.[0] || term.argv?.[0]);
    if (!agent) return "";
    return machine ? `${machine}:${agent}:${sid}` : `${agent}:${sid}`;
  }

  async worker(action, payload, timeout, cx = null) {
    const dir = `${appHome()}/data/session-manager`;
    const sleepFn = cx?.sleep ? cx.sleep.bind(cx) : null;
    const daemonRes = await this._postSessionDaemon(action, payload, Number(timeout) || 40000, cx);
    if (daemonRes && typeof daemonRes === "object") return daemonRes;
    const file = `${dir}/.space-req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`;
    try {
      const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: window()?.platform });
      if (!node) return { ok: false, reason: "未找到 Node.js 运行时" };
      await mkdir(dir, { recursive: true });
      await writeFile(file, JSON.stringify(payload), "utf8");
      const execPromise = exec(node, [`${appHome()}/mods/session-manager/space-sessions.mjs`, dir, action, file], { timeout })
        .then((r) => {
          try { return JSON.parse(r.stdout.trim()); } catch {}
          return { ok: false, reason: r.stderr.trim().split("\n").pop() || `exit ${r.code}` };
        });
      return await raceWithSleep(execPromise, (Number(timeout) || 40000) + 4000, sleepFn, `session-${action}`);
    } catch (e) {
      return { ok: false, reason: String(e?.message ?? e) };
    } finally {
      await unlink(file).catch(() => {});
    }
  }

  // The live terminal a session is open in.
  terminalOf(item) {
    const live = terminals().filter((t) => t.state === "live" && !isConfirmedShell(t));
    const token = `${item.machine}\0${item.id}`;
    return (live.find((t) => this.catalog.links[t.address] === item.key) ?? live.find((t) => runningTokens([t], isConfirmedShell).has(token)))?.address;
  }

  // Resumes a session in `spaceId`: focuses it if already live, resumes in-place if it holds an active
  // suspended slot (`suspended.json`), otherwise opens one clean new tab (never leaving duplicate shell tabs).
  open(item, spaceId, cx) {
    const space = spaces().find((s) => s.id === spaceId);
    if (!space || this.opening.has(item.key)) return;
    const pend = this.pendingOpen.get(item.key);
    if (pend && pend > Date.now()) return;
    this.opening.add(item.key);
    cx.notify();
    cx.spawn(async (cx) => {
      let launched = false;
      try {
        // Open after all? The list can be a minute old. Go to it: a second copy would write to the same session.
        await this.load(readyMachines(), cx);
        const at = this.terminalOf(item);
        if (at) {
          const there = panes().find((p) => p.terminal === at);
          if (there) run("pane.focus", { pane: there.pane });
          else notify({ title: "这个会话已经打开", body: item.title, level: "info", timeout: 3000 });
          return;
        }
        const folderId = model.folderOf(model.load(), spaceId)?.id ?? "";
        run("space.select", { id: spaceId });
        const r = await this.worker("open", {
          key: item.key, machine: item.machine, space: spaceId, folder: folderId,
        }, 60000, cx);
        if (!r.ok) {
          notify({ title: "无法恢复会话", body: r.reason, level: "warning", timeout: 4500 });
          return;
        }
        launched = true;
        this.pendingOpen.set(item.key, Date.now() + PENDING_OPEN_MS);
        cx.notify();
        if (r.unsuspended) setShared("session-manager.suspend", { rev: Date.now(), at: Date.now() });
        if (r.mode === "tab") {
          const beforePanes = new Set(panes().map((p) => p.pane));
          run("tab.new", { space: spaceId, folder: r.folder, argv: r.argv, name: item.title.slice(0, 44) });
          // Capture the newly spawned tab/pane/terminal right away so space-homes.json immediately binds it.
          let made = null;
          for (let i = 0; i < 40 && !made; i++) {
            await cx.sleep(100);
            const spTabs = new Set((spaces().find((s) => s.id === spaceId)?.tabs ?? []).map((tb) => tb.id));
            made = panes().find((p) => !beforePanes.has(p.pane) && p.terminal && spTabs.has(p.tab)) ?? null;
          }
          if (made) {
            this.catalog.links[made.terminal] = item.key;
            await this.worker("assign", {
              key: item.key, space: spaceId, folder: folderId,
              tab: made.tab, pane: made.pane, address: made.terminal,
            }, 15000, cx);
          }
        }
        if (r.unconfirmed) notify({ title: "已发送恢复命令", body: "还没确认会话启动，请看一下标签页", level: "info", timeout: 3500 });
        // Wait briefly for the agent process to register, then reload catalog BEFORE releasing `opening`.
        for (let i = 0; i < 32 && !runningTokens(terminals(), isConfirmedShell).has(`${item.machine}\0${item.id}`); i++) await cx.sleep(200);
        await this.load(readyMachines(), cx);
        if (r.mode === "in-place") {
          const liveAddr = this.terminalOf(item);
          const livePane = liveAddr ? panes().find((p) => p.terminal === liveAddr) : null;
          if (livePane) run("pane.focus", { pane: livePane.pane });
        }
      } finally {
        this.opening.delete(item.key);
        if (!launched) this.pendingOpen.delete(item.key);
        this.refresh(cx);
        cx.notify();
      }
    });
  }

  // Ensures a Space always has at least one replacement shell tab before closing its last tab/pane,
  // so Herdr never destroys the Space itself.
  async ensureSpaceGuard(spaceId, tabId, cx, { forceNew = false } = {}) {
    if (!spaceId) return false;
    const sp = spaces().find((s) => s.id === spaceId);
    if (!sp) return false;
    const existingIds = new Set((sp.tabs ?? []).map((tb) => tb.id));
    if (!forceNew && (sp.tabs ?? []).length > 1) return true;
    run("tab.new", { space: spaceId });
    for (let i = 0; i < 18; i++) {
      await cx.sleep(60);
      const spNow = spaces().find((s) => s.id === spaceId);
      if ((spNow?.tabs ?? []).some((tb) => (forceNew ? !existingIds.has(tb.id) : tb.id !== tabId))) return true;
    }
    return false;
  }

  async closeAgentPaneSafely(spaceId, tabId, paneId, cx) {
    if (!paneId || !panes().some((p) => p.pane === paneId)) return;
    const tabPanes = panes().filter((p) => p.tab === tabId);
    const spTabs = spaces().find((s) => s.id === spaceId)?.tabs ?? [];
    const isOnlyTabInSpace = spTabs.length <= 1 && tabPanes.length <= 1;
    if (isOnlyTabInSpace && spaceId) {
      const guarded = await this.ensureSpaceGuard(spaceId, tabId, cx);
      if (!guarded) return; // Never destroy the Space if replacement shell tab did not appear.
    }
    if (panes().some((p) => p.pane === paneId)) run("pane.close", { pane: paneId });
  }

  // Ends an open session's agent and cleanly closes its pane/tab (default), or detaches to shell (`keepShell=true`).
  // Asks first when busy, has unsent draft, or has no recoverable session record.
  close(a, title, cx, force = false, keepShell = false) {
    const { address } = a;
    if (this.closing.has(address)) return;
    if (!force && (a.status === "working" || a.status === "blocked")) { this.confirm(a, title, "busy", keepShell); return; }
    this.closing.add(address);
    cx.notify();
    cx.spawn(async (cx) => {
      let extra = null;
      try {
        const pane = panes().find((p) => p.terminal === address) ?? (a.pane ? { pane: a.pane, tab: a.tab, terminal: address } : null);
        const tabId = pane?.tab ?? a.tab;
        const tab = spaces().flatMap((s) => s.tabs ?? []).find((x) => x.id === tabId);
        const spaceId = a.space || spaces().find((s) => (s.tabs ?? []).some((x) => x.id === tab?.id))?.id || "";
        // Pin the space open if it was expanded before closing so closing the last active agent
        // never auto-collapses the whole Space and hides the closed session list.
        if (spaceId) {
          const store = shared(AGENT_FOLD_KEY);
          if (typeof store?.[spaceId]?.folded !== "boolean") {
            setShared(AGENT_FOLD_KEY, setAgentFold(store, spaceId, { folded: false }));
          }
        }
        const spTabs = spaces().find((s) => s.id === spaceId)?.tabs ?? [];
        const tabPanes = panes().filter((p) => p.tab === tabId);
        const isOnlyTabInSpace = spTabs.length <= 1 && tabPanes.length <= 1;
        const machine = machineOfAddress(address);
        const knownKey = this._resolveKnownKey(address, machine, a);
        const paneId = pane?.pane ?? a.pane ?? "";
        const ask = {
          address, force, keepShell, isOnlyTabInSpace, title, key: knownKey, machine,
          space: spaceId, folder: model.folderOf(model.load(), spaceId)?.id ?? "", tab: tabId, pane: paneId,
        };

        // Optimistic Fast Close when closing pane (not keepShell), session ID is already known, and session is
        // idle/done with an empty input box (or force-confirmed).
        const canOptimisticClose = !keepShell && Boolean(knownKey) && Boolean(paneId)
          && (force || (a.status !== "working" && a.status !== "blocked"));
        if (canOptimisticClose) {
          if (!force) {
            const unsent = await draftState(hc, address, (ms) => cx.sleep(ms), undefined, {
              exec, home: home(), appHome: appHome(), platform: window()?.platform, findNodeBin, findToolBin,
            });
            const status = agents().find((x) => x.address === address)?.status;
            const why = status === "working" || status === "blocked" ? "busy" : unsent;
            if (why) { this.confirm(a, title, why); return; }
          }
          if (isOnlyTabInSpace && spaceId) {
            const guarded = await this.ensureSpaceGuard(spaceId, tabId, cx);
            if (!guarded) {
              notify({ title: "没有关闭会话", body: "没能在当前 Space 准备好备用终端，已保持原样", level: "warning", timeout: 4500 });
              return;
            }
          }
          const prevList = spaceId ? [...(this.catalog.bySpace[spaceId] ?? [])] : null;
          const prevLink = this.catalog.links[address];
          const parsed = parseKeyMeta(knownKey, machine);
          const agentKey = parsed.agent || normAgentKey(a?.program?.key) || "";
          this.optimisticClosed.add(address);
          this.pendingOpen.delete(knownKey);
          delete this.catalog.links[address];
          if (spaceId) {
            const list = (this.catalog.bySpace[spaceId] ?? []).filter((s) => s.key !== knownKey);
            list.unshift({
              key: knownKey, id: parsed.id, agent: agentKey, machine, title, ts: Date.now(),
              tab: "", pane: "", terminal: "",
            });
            this.catalog.bySpace[spaceId] = list;
          }
          cx.notify();
          if (panes().some((p) => p.pane === paneId)) run("pane.close", { pane: paneId });

          const r = await this.worker("close", {
            ...ask,
            force: true,
            dir: pane?.cwd || "",
            agent: agentKey,
            fastClose: true,
            hasSpaceGuard: isOnlyTabInSpace,
          }, 60000, cx);
          if (!r.ok) {
            this.optimisticClosed.delete(address);
            if (prevLink !== undefined) this.catalog.links[address] = prevLink;
            if (spaceId && prevList) this.catalog.bySpace[spaceId] = prevList;
            notify({ title: "没有关闭会话", body: r.reason || "关闭失败", level: "warning", timeout: 4500 });
            return;
          }
          if (ask.machine) this.syncRemote([ask.machine], cx, { force: true });
          return;
        }

        let r = await this.worker("close", { ...ask, fastClose: Boolean(force && !keepShell) }, 60000, cx);
        if (r.needsSpaceGuard) {
          const guarded = await this.ensureSpaceGuard(spaceId, tabId, cx);
          r = guarded
            ? await this.worker("close", { ...ask, hasSpaceGuard: true }, 60000, cx)
            : { ok: false, reason: "没能在当前 Space 准备好备用终端，已保持原样" };
        }
        if (r.needsShell && keepShell) {
          extra = await this.shellBeside(pane, cx);
          r = extra
            ? await this.worker("close", { ...ask, hasShell: { pane: extra.pane, address: extra.terminal } }, 60000, cx)
            : { ok: false, reason: "没能在标签页里准备好终端，已保持原样" };
        }
        if (r.confirm) { this.confirm(a, title, r.confirm, keepShell); return; }
        if (!r.ok) {
          notify({ title: keepShell ? "未能退回到 Shell" : "没有关闭会话", body: r.reason, level: "warning", timeout: 4500 });
          return;
        }
        if (r.already) {
          const stillAgent = agents().some((x) => x.address === address)
            && !isConfirmedShell(terminals().find((t) => t.address === address));
          if (stillAgent) {
            notify({ title: "终端状态未就绪", body: "该终端目前仍被识别为运行中，请切换标签页查看或再试一次", level: "warning", timeout: 4000 });
          } else if (!keepShell) {
            await this.closeAgentPaneSafely(spaceId, tabId, pane?.pane ?? a.pane, cx);
          }
          return;
        }
        if (!keepShell) {
          await this.closeAgentPaneSafely(spaceId, tabId, pane?.pane ?? a.pane, cx);
        } else if (extra) {
          extra = null;
          if (panes().some((p) => p.pane === (pane?.pane ?? a.pane))) run("pane.close", { pane: pane?.pane ?? a.pane });
        }
        // Listed as not open at once, before the next catalog.
        if (r.key) {
          this.pendingOpen.delete(r.key);
          if (spaceId) {
            const list = (this.catalog.bySpace[spaceId] ??= []).filter((s) => s.key !== r.key);
            list.unshift({
              key: r.key, id: r.id, agent: r.agent, machine: ask.machine, title, ts: Date.now(),
              tab: "", pane: "", terminal: "",
            });
            this.catalog.bySpace[spaceId] = list;
          }
        }
        if (ask.machine) this.syncRemote([ask.machine], cx, { force: true });
      } finally {
        if (extra) run("pane.close", { pane: extra.pane });
        this.closing.delete(address);
        this.refresh(cx);
        cx.notify();
      }
    });
  }

  confirm(a, title, why, keepShell = false) {
    const shown = names.hidden() ? alias.label(title, a.program?.name) : title;
    const copy = keepShell ? CONFIRM_SHELL : CONFIRM_CLOSE;
    openOverlay({ mod: "spaces-sidebar", kind: "dialog", width: 440, height: 192, props: { confirm: {
      key: CLOSE_KEY, danger: true,
      title: keepShell ? `将「${shown}」退回到 Shell？` : `关闭会话「${shown}」？`,
      detail: copy[why] ?? "",
      button: keepShell ? "退回到 Shell" : "关闭会话",
      request: { address: a.address, title, force: true, ...(keepShell ? { keepShell: true } : {}) },
    } } });
  }

  confirmDelete(req) {
    const item = req.item ?? null;
    const address = req.address || (item ? this.terminalOf(item) : "") || "";
    const rawTitle = req.title || item?.title || req.id || address || "该会话";
    const progKey = item?.agent || req.agent || "";
    const progName = this.programs[progKey]?.name || progKey;
    const shown = names.hidden() ? alias.label(rawTitle, progName) : rawTitle;
    const machine = item?.machine ?? req.machine ?? (address ? machineOfAddress(address) : "");
    const where = machine ? `远端设备「${machine}」上` : "本机";
    const liveNote = req.switched ? "对应标签页会一起关闭（分屏仅关当前窗格）。" : address ? "当前运行中的进程会先终止，并自动关闭对应标签页（分屏仅关当前窗格）。" : "";
    const switched = req.switched ? "这个终端里的对话在 /clear 或新建后换过，换之前的那条没有删。现在要删的是换之后的这一条。" : "";
    openOverlay({
      mod: "spaces-sidebar",
      kind: "dialog",
      width: 460,
      height: switched ? 240 : 204,
      props: {
        confirm: {
          key: DELETE_KEY,
          danger: true,
          title: `彻底删除会话「${shown}」？`,
          detail: `${switched}将永久删除该会话在${where}的全部历史记录文件与数据库条目，删除后不可恢复。${liveNote}`,
          button: "彻底删除",
          request: { ...req, address, title: rawTitle, machine, confirmed: true },
        },
      },
    });
  }

  // Permanently deletes a session from disk & CLI databases (terminates live process and closes its pane/tab first).
  remove(req, cx) {
    if (!req) return;
    if (!req.confirmed) { this.confirmDelete(req); return; }
    const item = req.item ?? null;
    const address = req.address || (item ? this.terminalOf(item) : "") || "";
    const key = req.key || item?.key || (address ? this.catalog.links[address] : "") || "";
    const lockKey = key || address;
    if (!lockKey || this.deleting.has(lockKey)) return;
    this.deleting.add(lockKey);
    if (address) this.deleting.add(address);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const machine = item?.machine ?? req.machine ?? (address ? machineOfAddress(address) : "");
        const pane = address ? panes().find((p) => p.terminal === address) : null;
        const tabId = pane?.tab ?? "";
        const spaceId = tabId ? (spaces().find((s) => (s.tabs ?? []).some((tb) => tb.id === tabId))?.id ?? "") : "";
        const spTabs = spaceId ? (spaces().find((s) => s.id === spaceId)?.tabs ?? []) : [];
        const tabPanes = tabId ? panes().filter((p) => p.tab === tabId) : [];
        const isOnlyTabInSpace = Boolean(pane && spTabs.length <= 1 && tabPanes.length <= 1);
        const ask = {
          key,
          id: req.id || item?.id || "",
          agent: req.agent || item?.agent || "",
          machine,
          address,
          isOnlyTabInSpace,
          title: req.title || item?.title || "",
          sourcePath: item?.source_path || "",
        };
        let r = await this.worker("delete", ask, 60000, cx);
        if (r.needsSpaceGuard && spaceId) {
          const guarded = await this.ensureSpaceGuard(spaceId, tabId, cx);
          r = guarded
            ? await this.worker("delete", { ...ask, hasSpaceGuard: true }, 60000, cx)
            : { ok: false, reason: "没能在当前 Space 准备好备用终端，已取消删除" };
        }
        if (r.now) {
          this.confirmDelete({ address, machine, ...r.now, title: r.now.title || "终端里最后打开的对话", switched: true });
          return;
        }
        if (!r.ok) {
          notify({ title: "彻底删除失败", body: r.reason || "未知错误", level: "warning", timeout: 4500 });
          return;
        }
        if (pane?.pane) {
          await this.closeAgentPaneSafely(spaceId, tabId, pane.pane, cx);
        }
        const delKey = r.key || key;
        if (delKey) {
          this.pendingOpen.delete(delKey);
          for (const sid of Object.keys(this.catalog.bySpace ?? {})) {
            this.catalog.bySpace[sid] = (this.catalog.bySpace[sid] ?? []).filter((s) => s.key !== delKey);
          }
          for (const fid of Object.keys(this.catalog.byFolder ?? {})) {
            this.catalog.byFolder[fid] = (this.catalog.byFolder[fid] ?? []).filter((s) => s.key !== delKey);
          }
          for (const [addr, lk] of Object.entries(this.catalog.links ?? {})) {
            if (lk === delKey) delete this.catalog.links[addr];
          }
        }
        setShared("session-manager.rev", { rev: Date.now() });
        notify({ title: "已彻底删除会话", body: ask.title || r.id || delKey, level: "info", timeout: 2800 });
      } finally {
        this.deleting.delete(lockKey);
        if (address) this.deleting.delete(address);
        this.refresh(cx);
        cx.notify();
      }
    });
  }

  async shellBeside(pane, cx) {
    if (!pane) return null;
    const before = new Set(panes().map((p) => p.pane));
    run("pane.split", { direction: "right", pane: pane.pane });
    const limit = machineOfAddress(pane.terminal) ? 50 : 25;
    for (let i = 0; i < limit; i++) {
      await cx.sleep(80);
      const made = panes().find((p) => p.tab === pane.tab && !before.has(p.pane) && p.terminal);
      if (made) return made;
    }
    return null;
  }

  // Batch-resumes multiple closed sessions with staggered launches, automatic live dedup,
  // target-space picker for ambiguous unfiled sessions, and soft confirmation above BATCH_START_SOFT_LIMIT.
  batchOpen(entries, cx, { targetSpaceId = "", confirmed = false, onDone = null } = {}) {
    const items = (Array.isArray(entries) ? entries : []).filter((e) => e?.item?.key);
    if (!items.length || this.batchBusy) return;
    // Resolve spaceId for each entry (spaceId -> single candidateSpaceId -> chosen targetSpaceId)
    const unfiled = items.filter((e) => !e.spaceId && (e.candidateSpaceIds?.length ?? 0) !== 1 && !targetSpaceId);
    if (unfiled.length > 0) {
      const firstMachine = unfiled[0]?.machine ?? "";
      const near = new Set();
      for (const e of unfiled) for (const sid of e.candidateSpaceIds ?? []) near.add(sid);
      const allIds = spaces().filter((w) => (w.machine ?? "") === firstMachine).map((w) => w.id);
      const ordered = [...[...near].filter((id) => allIds.includes(id)), ...allIds.filter((id) => !near.has(id))];
      if (!ordered.length) {
        notify({ title: "无法批量启动", body: "没有可用的目标 Space，请先新建一个 Space", level: "warning", timeout: 4000 });
        return;
      }
      openOverlay({
        mod: "spaces-sidebar",
        kind: "popup",
        width: 244,
        height: 440,
        props: {
          menu: "batch-target",
          target: { items, unfiledCount: unfiled.length, spaces: ordered, confirmed },
        },
      });
      return;
    }
    if (items.length > BATCH_START_SOFT_LIMIT && !confirmed) {
      openOverlay({
        mod: "spaces-sidebar",
        kind: "dialog",
        width: 450,
        height: 196,
        props: {
          confirm: {
            key: BATCH_OPEN_KEY,
            title: `批量启动 ${items.length} 个会话？`,
            detail: `一次启动超过 ${BATCH_START_SOFT_LIMIT} 个会话会同时拉起多个 CLI 进程，可能占用较多内存与 CPU。将按 2 个一组错峰启动。`,
            button: `启动 (${items.length})`,
            request: { items, targetSpaceId, confirmed: true },
          },
        },
      });
      return;
    }
    this.batchBusy = "open";
    for (const e of items) this.opening.add(e.item.key);
    cx.notify();
    cx.spawn(async (cx) => {
      let started = 0, already = 0, failed = 0;
      const doneKeys = [];
      try {
        await this.load(readyMachines(), cx);
        const modModel = model.load();
        let lastSpace = "";
        for (let i = 0; i < items.length; i++) {
          const e = items[i];
          const item = e.item;
          const sid = e.spaceId || (e.candidateSpaceIds?.length === 1 ? e.candidateSpaceIds[0] : "") || targetSpaceId;
          if (!sid || !spaces().some((s) => s.id === sid)) { failed++; this.opening.delete(item.key); continue; }
          const liveAt = this.terminalOf(item);
          if (liveAt) { already++; doneKeys.push(item.key); this.opening.delete(item.key); continue; }
          const folderId = model.folderOf(modModel, sid)?.id ?? "";
          if (sid !== lastSpace) { run("space.select", { id: sid }); lastSpace = sid; }
          const r = await this.worker("open", {
            key: item.key, machine: item.machine ?? "", space: sid, folder: folderId,
          }, 60000, cx);
          if (!r.ok) {
            failed++;
            this.opening.delete(item.key);
            continue;
          }
          started++;
          doneKeys.push(item.key);
          this.pendingOpen.set(item.key, Date.now() + PENDING_OPEN_MS);
          if (r.unsuspended) setShared("session-manager.suspend", { rev: Date.now(), at: Date.now() });
          if (r.mode === "tab") {
            const beforePanes = new Set(panes().map((p) => p.pane));
            run("tab.new", { space: sid, folder: r.folder, argv: r.argv, name: String(item.title || item.id).slice(0, 44) });
            let made = null;
            for (let t = 0; t < 25 && !made; t++) {
              await cx.sleep(80);
              const spTabs = new Set((spaces().find((s) => s.id === sid)?.tabs ?? []).map((tb) => tb.id));
              made = panes().find((p) => !beforePanes.has(p.pane) && p.terminal && spTabs.has(p.tab)) ?? null;
            }
            if (made) {
              this.catalog.links[made.terminal] = item.key;
              await this.worker("assign", {
                key: item.key, space: sid, folder: folderId,
                tab: made.tab, pane: made.pane, address: made.terminal,
              }, 15000, cx);
            }
          }
          this.opening.delete(item.key);
          cx.notify();
          if (i + 1 < items.length) await cx.sleep(250);
        }
        await this.load(readyMachines(), cx);
        const parts = [];
        if (started) parts.push(`已启动 ${started} 个`);
        if (already) parts.push(`${already} 个已打开`);
        if (failed) parts.push(`${failed} 个失败`);
        notify({
          title: failed && !started ? "批量启动失败" : "批量启动完成",
          body: parts.join("，") || "没有可启动的会话",
          level: failed ? "warning" : "info",
          timeout: 3600,
        });
        if (typeof onDone === "function") onDone({ started, already, failed, doneKeys });
      } finally {
        for (const e of items) this.opening.delete(e.item.key);
        this.batchBusy = "";
        this.refresh(cx);
        cx.notify();
      }
    });
  }

  // Batch-closes multiple live sessions safely (protects Spaces with Space-Guard before closing any pane,
  // and offers a 2-choice dialog when busy/blocked sessions are included).
  batchClose(entries, cx, { force = false, skipBusy = false, onDone = null } = {}) {
    let items = (Array.isArray(entries) ? entries : []).filter((e) => e?.address);
    if (!items.length || this.batchBusy) return;
    const busy = items.filter((e) => e.status === "working" || e.status === "blocked");
    const safe = items.filter((e) => e.status !== "working" && e.status !== "blocked");
    if (!force && !skipBusy && busy.length > 0) {
      if (safe.length > 0) {
        openOverlay({
          mod: "spaces-sidebar",
          kind: "dialog",
          width: 476,
          height: 204,
          props: {
            confirm: {
              key: BATCH_CLOSE_KEY,
              title: `批量关闭 ${items.length} 个会话？`,
              detail: `其中 ${busy.length} 个正在执行任务或等你回复，${safe.length} 个为空闲/已完成。可先仅关闭安全项，或强制关闭全部（没发送的内容会丢失，对话均可从历史恢复）。`,
              button: `仅关闭安全项 (${safe.length})`,
              request: { items: safe, skipBusy: true, force: false },
              altButton: `强制关闭全部 (${items.length})`,
              altDanger: true,
              altRequest: { items, force: true },
            },
          },
        });
      } else {
        openOverlay({
          mod: "spaces-sidebar",
          kind: "dialog",
          width: 456,
          height: 196,
          props: {
            confirm: {
              key: BATCH_CLOSE_KEY,
              danger: true,
              title: `强制关闭 ${busy.length} 个运行中会话？`,
              detail: "所选会话均正在执行任务或等你回复，强制关闭会中断当前轮次并关闭对应标签页，没发送的内容会丢失，对话之后仍可从历史恢复。",
              button: `强制关闭 (${busy.length})`,
              request: { items, force: true },
            },
          },
        });
      }
      return;
    }
    if (skipBusy) items = safe;
    if (!items.length) return;

    this.batchBusy = "close";
    for (const e of items) this.closing.add(e.address);
    cx.notify();
    cx.spawn(async (cx) => {
      const doneAddresses = [];
      try {
        const spList = spaces();
        const paneList = panes();
        const modModel = model.load();
        const { guardSpaces } = planBatchCloseSpaces(items, spList, paneList);
        const guardedSpaces = new Set();
        // Spawn ONE clean replacement shell tab upfront for every Space that would otherwise become empty.
        for (const spId of guardSpaces) {
          const ok = await this.ensureSpaceGuard(spId, "", cx, { forceNew: true });
          if (ok) guardedSpaces.add(spId);
        }
        // Keep affected expanded Spaces pinned open so closing all their live agents never auto-folds the list.
        let foldStore = shared(AGENT_FOLD_KEY);
        let foldChanged = false;
        const askItems = [];
        for (const e of items) {
          const pane = panes().find((p) => p.terminal === e.address) ?? (e.pane ? { pane: e.pane, tab: e.tab, terminal: e.address } : null);
          const tabId = pane?.tab ?? e.tab ?? "";
          const spId = e.spaceId || spaces().find((s) => (s.tabs ?? []).some((x) => x.id === tabId))?.id || "";
          if (guardSpaces.includes(spId) && !guardedSpaces.has(spId)) continue; // Space-Guard failed: protect Space!
          if (spId && typeof foldStore?.[spId]?.folded !== "boolean") {
            foldStore = setAgentFold(foldStore, spId, { folded: false });
            foldChanged = true;
          }
          const itemMachine = machineOfAddress(e.address);
          const itemKey = this._resolveKnownKey(e.address, itemMachine, e) || e.key || "";
          askItems.push({
            address: e.address,
            force,
            keepShell: false,
            fastClose: Boolean(force || itemKey),
            isOnlyTabInSpace: false,
            hasSpaceGuard: guardedSpaces.has(spId),
            title: e.title || e.address,
            key: itemKey,
            machine: itemMachine,
            space: spId,
            folder: model.folderOf(modModel, spId)?.id ?? "",
            tab: tabId,
            pane: pane?.pane ?? e.pane ?? "",
          });
        }
        if (foldChanged) setShared(AGENT_FOLD_KEY, foldStore);
        const r = await this.worker("batch-close", { items: askItems, force, fastClose: true }, 120000, cx);
        if (!r.ok) {
          notify({ title: "批量关闭失败", body: r.reason || "未知错误", level: "warning", timeout: 4500 });
          return;
        }
        const machinesToSync = new Set();
        for (const c of r.closed ?? []) {
          doneAddresses.push(c.address);
          if (c.pane) await this.closeAgentPaneSafely(c.space, c.tab, c.pane, cx);
          if (c.key) {
            this.pendingOpen.delete(c.key);
            if (c.space) {
              const list = (this.catalog.bySpace[c.space] ??= []).filter((s) => s.key !== c.key);
              list.unshift({
                key: c.key, id: c.id, agent: c.agent, machine: c.machine || "", title: c.title || c.id, ts: Date.now(),
                tab: "", pane: "", terminal: "",
              });
              this.catalog.bySpace[c.space] = list;
            }
          }
          if (c.machine) machinesToSync.add(c.machine);
        }
        if (machinesToSync.size) this.syncRemote([...machinesToSync], cx, { force: true });
        const closedN = (r.closed ?? []).length;
        const skippedN = (r.skippedConfirm ?? []).length;
        const failedN = (r.failed ?? []).length;
        const parts = [];
        if (closedN) parts.push(`已关闭 ${closedN} 个`);
        if (skippedN) parts.push(`跳过 ${skippedN} 个（运行中、有没发送的内容或无法确认）`);
        if (failedN) parts.push(`${failedN} 个失败`);
        notify({
          title: failedN && !closedN ? "批量关闭失败" : "批量关闭完成",
          body: parts.join("，") || "没有关闭任何会话",
          level: failedN || skippedN ? "warning" : "info",
          timeout: 4000,
        });
        if (typeof onDone === "function") onDone({ closed: closedN, skipped: skippedN, failed: failedN, doneAddresses });
      } finally {
        for (const e of items) this.closing.delete(e.address);
        this.batchBusy = "";
        this.refresh(cx);
        cx.notify();
      }
    });
  }

  // Batch permanently deletes selected live and/or closed sessions after ONE explicit danger confirmation.
  batchDelete(entries, cx, { confirmed = false, onDone = null } = {}) {
    const items = (Array.isArray(entries) ? entries : []).filter((e) => e && (e.address || e.key || e.item?.key));
    if (!items.length || this.batchBusy) return;
    if (!confirmed) {
      const liveN = items.filter((e) => Boolean(e.address)).length;
      const remoteN = items.filter((e) => Boolean(e.machine)).length;
      const localN = items.length - remoteN;
      const whereParts = [];
      if (localN) whereParts.push(`本机 ${localN} 条`);
      if (remoteN) whereParts.push(`远端 ${remoteN} 条`);
      const liveNote = liveN ? `其中 ${liveN} 条运行中会话会先终止进程并自动关闭对应标签页。` : "";
      openOverlay({
        mod: "spaces-sidebar",
        kind: "dialog",
        width: 470,
        height: 210,
        props: {
          confirm: {
            key: BATCH_DELETE_KEY,
            danger: true,
            title: `彻底删除选中的 ${items.length} 个会话？`,
            detail: `将永久删除 ${whereParts.join("、")}会话的全部历史文件与数据库记录，删除后不可恢复。${liveNote}`,
            button: `彻底删除 (${items.length})`,
            request: { items, confirmed: true },
          },
        },
      });
      return;
    }

    this.batchBusy = "delete";
    const locks = [];
    for (const e of items) {
      const k = e.key || e.item?.key || "";
      if (k) { this.deleting.add(k); locks.push(k); }
      if (e.address) { this.deleting.add(e.address); locks.push(e.address); }
    }
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const liveEntries = items.filter((e) => Boolean(e.address));
        const { guardSpaces } = planBatchCloseSpaces(liveEntries, spaces(), panes());
        const guardedSpaces = new Set();
        for (const spId of guardSpaces) {
          const ok = await this.ensureSpaceGuard(spId, "", cx, { forceNew: true });
          if (ok) guardedSpaces.add(spId);
        }
        const askItems = [];
        for (const e of items) {
          const addr = e.address || (e.item ? this.terminalOf(e.item) : "") || "";
          const pane = addr ? panes().find((p) => p.terminal === addr) : null;
          const tabId = pane?.tab ?? e.tab ?? "";
          const spId = e.spaceId || (tabId ? (spaces().find((s) => (s.tabs ?? []).some((tb) => tb.id === tabId))?.id ?? "") : "");
          if (addr && guardSpaces.includes(spId) && !guardedSpaces.has(spId)) continue;
          askItems.push({
            key: e.key || e.item?.key || (addr ? this.catalog.links[addr] : "") || "",
            id: e.id || e.item?.id || "",
            agent: e.agent || e.item?.agent || "",
            machine: e.machine ?? e.item?.machine ?? (addr ? machineOfAddress(addr) : ""),
            address: addr,
            pane: pane?.pane ?? e.pane ?? "",
            tab: tabId,
            space: spId,
            isOnlyTabInSpace: false,
            hasSpaceGuard: guardedSpaces.has(spId),
            title: e.title || e.item?.title || "",
            sourcePath: e.item?.source_path || "",
          });
        }
        const r = await this.worker("batch-delete", { items: askItems }, 120000, cx);
        if (!r.ok) {
          notify({ title: "批量删除失败", body: r.reason || "未知错误", level: "warning", timeout: 4500 });
          return;
        }
        const delKeys = new Set();
        for (const d of r.deleted ?? []) {
          if (d.pane) await this.closeAgentPaneSafely(d.space, d.tab, d.pane, cx);
          if (d.key) delKeys.add(d.key);
        }
        if (delKeys.size) {
          for (const k of delKeys) this.pendingOpen.delete(k);
          for (const sid of Object.keys(this.catalog.bySpace ?? {})) {
            this.catalog.bySpace[sid] = (this.catalog.bySpace[sid] ?? []).filter((s) => !delKeys.has(s.key));
          }
          for (const fid of Object.keys(this.catalog.byFolder ?? {})) {
            this.catalog.byFolder[fid] = (this.catalog.byFolder[fid] ?? []).filter((s) => !delKeys.has(s.key));
          }
          for (const [addr, lk] of Object.entries(this.catalog.links ?? {})) {
            if (delKeys.has(lk)) delete this.catalog.links[addr];
          }
          setShared("session-manager.rev", { rev: Date.now() });
        }
        const delN = (r.deleted ?? []).length;
        const failN = (r.failed ?? []).length;
        const switchedN = (r.failed ?? []).filter((f) => f.now).length;
        notify({
          title: failN && !delN ? "批量删除失败" : "批量删除完成",
          body: [delN ? `已彻底删除 ${delN} 个会话` : "", failN ? `${failN} 个失败` : "", switchedN ? `其中 ${switchedN} 个终端里的对话已经换过，没有删除，请重新选择` : ""].filter(Boolean).join("，") || "未删除任何会话",
          level: failN ? "warning" : "info",
          timeout: 4000,
        });
        if (typeof onDone === "function") onDone({ deleted: delN, failed: failN, delKeys });
      } finally {
        for (const k of locks) this.deleting.delete(k);
        this.batchBusy = "";
        this.refresh(cx);
        cx.notify();
      }
    });
  }

  // What a menu or the confirm dialog asked for.
  takeRequest(cx) {
    const take = (key) => {
      const r = shared(key);
      if (r) setShared(key, null);
      return r && Date.now() - (r.at || 0) < 15000 ? r : null;
    };
    const opened = take(OPEN_KEY);
    if (opened) this.open(opened.item, opened.space, cx);
    const deleted = take(DELETE_KEY);
    if (deleted) this.remove(deleted, cx);
    const batchOpened = take(BATCH_OPEN_KEY);
    if (batchOpened) this.batchOpen(batchOpened.items, cx, { targetSpaceId: batchOpened.targetSpaceId || "", confirmed: batchOpened.confirmed === true, onDone: this.onBatchDone });
    const batchClosed = take(BATCH_CLOSE_KEY);
    if (batchClosed) this.batchClose(batchClosed.items, cx, { force: batchClosed.force === true, skipBusy: batchClosed.skipBusy === true, onDone: this.onBatchDone });
    const batchDeleted = take(BATCH_DELETE_KEY);
    if (batchDeleted) this.batchDelete(batchDeleted.items, cx, { confirmed: batchDeleted.confirmed === true, onDone: this.onBatchDone });
    const closed = take(CLOSE_KEY);
    if (!closed?.address) return;
    let a = agents().find((x) => x.address === closed.address);
    if (!a) {
      // Fallback if the terminal momentarily dropped out of `agents()` (e.g. from confirm dialog or Agents menu).
      const term = terminals().find((t) => t.address === closed.address && t.state === "live");
      if (term) {
        const p = panes().find((x) => x.terminal === closed.address);
        const sp = p ? spaces().find((s) => (s.tabs ?? []).some((tb) => tb.id === p.tab)) : null;
        const st = typeof term.status === "string" ? term.status : term.status?.state ?? "idle";
        a = {
          address: closed.address,
          pane: p?.pane ?? "",
          tab: p?.tab ?? term.labels?.["herdr.tab"] ?? "",
          space: sp?.id ?? term.labels?.["herdr.space"] ?? "",
          status: st,
          title: term.title ?? "",
          program: term.program,
        };
      }
    }
    if (a) this.close(a, closed.title || agentLabel(a), cx, closed.force === true, closed.keepShell === true);
  }
}
