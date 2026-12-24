#!/usr/bin/env node
// The sessions listed under each Space in the sidebar (spaces-sidebar), open or not.
// The sidebar is always on screen while the session manager's panel often isn't, so this worker does the
// file, process and matching work for it, out of the QuickJS render budget.
//
// Actions:
//   catalog      refreshes the local index, matches live terminals to sessions, remembers where each one
//                lives, and returns the sessions that are not open: by Space, and by folder when unfiled
//   open         resumes one: in-place for an active suspended slot, else a clean single new tab
//   close        gracefully exits a session's agent and signals pane/tab closure (or detaches to shell if keepShell=true)
//   delete       terminates any live agent and permanently erases disk + SQLite session storage
//   batch-close  bounded-parallel close across multiple live sessions
//   batch-delete bounded-parallel terminate + per-machine grouped permanent purge
//   assign       files a session under a Space
//   sync-remote  refreshes the cached sessions of SSH machines
//
// Usage: node space-sessions.mjs <dataDir> <action> <payloadFile>

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildShellResumeArgv, cleanSessionTitle, collectCandidateTitles, inferAgentFromTerminal, isDirMatch, isLiveBackAtShell, isShellWrappedTerminal, isTerminalBusy,
  liveSessionKey, matchStrictSessionFallback, normalizeDir, normalizeMachine, normalizeResumeArgv, parseResumeFromArgv, parseResumeFromScreen, prepareSessions, RUNNING_ELSEWHERE,
  isAutomatedHelperPrompt, isConfirmedShell, isScheduledSession, reconcileLiveTerminals, sessionItemKey, SUSPEND_STORE_VERSION, withoutSkipPermissions,
} from "./core.js";
import {
  buildShellRestartCommand, detectBrandNewEmptyAgent, detectTargetShell, detectUnsentDraftHeuristic,
} from "./restart-core.js";
import { runRemotePython } from "./remote-exec.js";
import { collectSessions } from "./session-index.mjs";
import { cleanWorkbenchMetadataForSession, isSafeSessionId, purgeLocalSession, runningClaude } from "./session-ops.mjs";
import {
  buildSafeEnv, makeHcRunner, readJsonSafe, runSendBatchAction, terminateAgentTerminal, writeJsonAtomic,
} from "./session-suspend.mjs";
import { withFileLock } from "./state-file.mjs";

const STATE_VERSION = 1;
const KEEP_HOME_MS = 90 * 24 * 3600 * 1000;
export const GROUP_CAP = 300;
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const statePath = (dataDir) => path.join(dataDir, "space-homes.json");
const suspendedPath = (dataDir) => path.join(dataDir, "suspended.json");
const remotePath = (dataDir, machine) => path.join(dataDir, `cache-remote-${String(machine).replace(/[^A-Za-z0-9._-]+/g, "_")}.json`);
const plain = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

function findSuspendedEntry(dataDir, { machine = "", agent = "", id = "" }) {
  const m = normalizeMachine(machine);
  const normAgent = String(agent || "").trim().toLowerCase();
  const sid = String(id || "").trim();
  if (!normAgent || !sid) return null;
  const raw = readJsonSafe(suspendedPath(dataDir), null);
  const entries = raw?.byMachine?.[m]?.entries;
  if (!Array.isArray(entries)) return null;
  const entry = entries.find((e) => String(e?.sessionId || "") === sid && String(e?.agent || "").toLowerCase() === normAgent);
  if (!entry) return null;
  return Number(raw.version) >= SUSPEND_STORE_VERSION ? entry : { ...entry, resumeArgv: withoutSkipPermissions(entry.resumeArgv) };
}

function removeSuspendedEntry(dataDir, { machine = "", agent = "", id = "" }) {
  const m = normalizeMachine(machine);
  const normAgent = String(agent || "").trim().toLowerCase();
  const sid = String(id || "").trim();
  if (!normAgent || !sid) return false;
  const file = suspendedPath(dataDir);
  if (!fs.existsSync(file)) return false;
  return withFileLock(file, () => {
    const raw = readJsonSafe(file, null);
    const snap = raw?.byMachine?.[m];
    if (!snap || !Array.isArray(snap.entries)) return false;
    const nextEntries = snap.entries.filter((e) => !(String(e?.sessionId || "") === sid && String(e?.agent || "").toLowerCase() === normAgent));
    if (nextEntries.length === snap.entries.length) return false;
    if (nextEntries.length) snap.entries = nextEntries;
    else delete raw.byMachine[m];
    writeJsonAtomic(file, raw);
    return true;
  });
}

export function cleanState(raw) {
  const homes = {};
  for (const [k, h] of Object.entries(plain(raw?.homes))) {
    if (BAD_KEYS.has(k) || !h || typeof h !== "object" || typeof h.space !== "string" || !h.space) continue;
    homes[k] = h;
  }
  return { v: STATE_VERSION, homes, links: { ...plain(raw?.links) } };
}

// Read again right before writing: another run may have saved while this one waited on a terminal.
function updateState(dataDir, change) {
  const file = statePath(dataDir);
  return withFileLock(file, () => {
    const state = cleanState(readJsonSafe(file, null));
    const before = JSON.stringify(state);
    change(state);
    if (JSON.stringify(state) !== before) writeJsonAtomic(file, state);
    return state;
  });
}

// A session the person started: not a subagent's, a scheduled run's, a helper prompt's, an empty or archived one.
export function isUserSession(s) {
  if (!s?.id || !s.agent || s._liveOnly) return false;
  if (s.is_subagent || s.archived || s.hidden || isScheduledSession(s)) return false;
  if (s.is_empty && !s._hasCustomTitle) return false;
  if (isAutomatedHelperPrompt(s.original_title || s.title)) return false;
  return Array.isArray(s.resume_command) && s.resume_command.length > 0;
}

// Where sessions go. A recorded Space wins, the newest record first. One whose Space is gone stays in the
// folder it was in. The rest go by project: to the Space when one alone has it, or when it is in no folder;
// to the folder ("unfiled", once) when several of its Spaces share the project, since which is unknown.
export function makePlacer({ spaces = [], panes = [], terminals = [], folders = null, homes = {}, origins = {}, homeDirOf = () => "" } = {}) {
  const spaceById = new Map(spaces.filter((s) => s?.id).map((s) => [s.id, s]));
  const root = (Array.isArray(folders?.root) ? folders.root : []).filter((e) => e && typeof e === "object" && Array.isArray(e.spaces));
  const folderById = new Map(root.map((f) => [f.id, f]));
  const folderOf = new Map();
  for (const f of root) for (const id of f.spaces) if (!folderOf.has(id)) folderOf.set(id, f.id);
  const spaceOfTab = new Map();
  for (const s of spaces) for (const tab of s?.tabs ?? []) spaceOfTab.set(tab.id, s.id);
  const spaceOfTerm = new Map();
  // Collect ALL pane & live-terminal working directories per Space (not just the first pane),
  // so Spaces whose root folder is `$HOME` still match the real projects open in their tabs.
  const cwds = new Map();
  const addCwd = (spaceId, dir) => {
    const d = normalizeDir(dir);
    if (!spaceId || !d) return;
    let set = cwds.get(spaceId);
    if (!set) { set = new Set(); cwds.set(spaceId, set); }
    set.add(d);
  };
  for (const p of panes) {
    const id = spaceOfTab.get(p?.tab);
    if (!id) continue;
    if (p.terminal) spaceOfTerm.set(String(p.terminal), id);
    addCwd(id, p.cwd);
  }
  for (const t of terminals) {
    if (!t || (t.state && t.state !== "live")) continue;
    const addr = String(t.address ?? t.id ?? "");
    const id = spaceOfTerm.get(addr) ?? t.labels?.["herdr.space"];
    if (!id || !spaceById.has(id)) continue;
    addCwd(id, t.foreground?.cwd || t.cwd);
  }
  const rows = spaces.filter((s) => s?.id).map((s) => ({
    id: s.id,
    machine: normalizeMachine(s.machine),
    dirs: [...new Set([normalizeDir(s.folder), ...(cwds.get(s.id) ?? [])].filter(Boolean))],
  }));
  const byDir = new Map();

  const byProject = (machine, directory) => {
    const memo = `${machine}\0${directory}`;
    if (byDir.has(memo)) return byDir.get(memo);
    const home = homeDirOf(machine);
    let best = 0, hits = [];
    for (const r of rows) {
      if (r.machine !== machine) continue;
      const len = Math.max(0, ...r.dirs.filter((d) => isDirMatch(directory, d, home)).map((d) => d.length));
      if (!len || len < best) continue;
      if (len > best) { best = len; hits = []; }
      hits.push(r.id);
    }
    let out = null;
    if (hits.length === 1) out = { space: hits[0] };
    else if (hits.length) {
      // Several Spaces have it: the folder holding the most of them, else the first loose Space.
      const count = new Map();
      for (const id of hits) if (folderOf.has(id)) count.set(folderOf.get(id), (count.get(folderOf.get(id)) ?? 0) + 1);
      const top = [...count].sort((a, b) => b[1] - a[1])[0];
      out = top ? { folder: top[0] } : { space: hits[0] };
    }
    byDir.set(memo, out);
    return out;
  };

  return (s) => {
    const key = sessionItemKey(s);
    const machine = normalizeMachine(s.machine);
    const own = Object.hasOwn(homes, key) ? homes[key] : null;
    const origin = Object.hasOwn(origins, key) ? origins[key] : null;
    const records = [
      own && { space: own.space, folder: own.folder, at: Number(own.at) || 0 },
      origin && { space: origin.spaceId, folder: origin.folderId, at: Number(origin.recordedAt) || 0 },
    ].filter(Boolean).sort((a, b) => b.at - a.at);
    const there = records.find((r) => spaceById.has(r.space) && normalizeMachine(spaceById.get(r.space).machine) === machine);
    if (there) return { space: there.space };
    const near = records.find((r) => folderById.has(r.folder) && normalizeMachine(folderById.get(r.folder).on) === machine);
    if (near) return { folder: near.folder };
    return byProject(machine, normalizeDir(s.directory));
  };
}

// Which session each live terminal is on: address -> session. The matcher goes by the id in the command, the last
// link, then title with folder. That misses an agent whose session records another folder, and is out of date once
// the person switched conversation inside the agent. So a terminal whose title is another session's exact title,
// and not its own session's, is on that one. Missing it lists an open session as not open, to be opened twice.
function openSessions(prepared, rec, terminals, paneOf, tabs) {
  const byAddress = new Map();
  for (const s of prepared) {
    const term = s._liveOnly ? null : rec.liveMap.get(liveSessionKey(s.machine, s.id));
    if (term) byAddress.set(String(term.address ?? term.id ?? ""), s);
  }
  const textOf = (raw) => cleanSessionTitle(raw || "", "").toLowerCase();
  const own = (s) => collectCandidateTitles({ db_title: s.db_title, title: s.db_title ? "" : s.title, original_title: s.original_title, preview: s.preview }).map((t) => t.text);
  const byTitle = new Map();
  for (const s of prepared) {
    if (!isUserSession(s)) continue;
    for (const title of new Set([textOf(s.db_title), textOf(s.title)])) {
      if (!title) continue;
      const k = `${s.machine}\0${s.agent}\0${title}`;
      if (!byTitle.has(k)) byTitle.set(k, []);
      byTitle.get(k).push(s);
    }
  }
  const taken = new Set([...byAddress.values()].map((s) => sessionItemKey(s)));
  for (const t of terminals) {
    if (t?.state !== "live" || isConfirmedShell(t)) continue;
    const agent = inferAgentFromTerminal(t, { allowRemote: true });
    const addr = String(t.address ?? "");
    if (!agent || !addr) continue;
    const linked = byAddress.get(addr);
    const pane = paneOf.get(addr);
    const tab = tabs.get(pane?.tab);
    const shown = textOf(pane?.title || t.title) || (!linked && tab?.named ? textOf(tab.name) : "");
    if (!shown || (linked && own(linked).some((x) => x.includes(shown) || shown.includes(x)))) continue;
    const machine = addr.includes("/") ? normalizeMachine(addr.slice(0, addr.lastIndexOf("/"))) : "";
    let match = (byTitle.get(`${machine}\0${agent}\0${shown}`) ?? [])
      .filter((s) => !taken.has(sessionItemKey(s))).sort((a, b) => b._tsMs - a._tsMs)[0];
    // Fallback for truncated or prefixed live titles (e.g. `foo…` or tab renamed slightly):
    // match only when unambiguous on the same machine+agent and >= 6 chars.
    if (!match && shown.length >= 6) {
      const termDir = normalizeDir(pane?.cwd || t.foreground?.cwd || t.cwd || "");
      const partial = prepared.filter((s) => {
        if (!isUserSession(s) || s.machine !== machine || s.agent !== agent || taken.has(sessionItemKey(s))) return false;
        const titles = [textOf(s.db_title), textOf(s.title)].filter((x) => x.length >= 6);
        return titles.some((x) => x.startsWith(shown) || shown.startsWith(x) || x.includes(shown) || shown.includes(x));
      });
      const sameDir = termDir ? partial.filter((s) => s._normDir === termDir) : [];
      const pool = sameDir.length === 1 ? sameDir : partial;
      if (pool.length === 1) match = pool[0];
    }
    if (!match) continue;
    if (linked) taken.delete(sessionItemKey(linked));
    taken.add(sessionItemKey(match));
    byAddress.set(addr, match);
  }
  return byAddress;
}

export function buildCatalog({
  sessions = [], spaces = [], panes = [], terminals = [], folders = null, state = null, origins = {},
  homeDir = "", remoteHomes = {}, now = Date.now(),
} = {}) {
  const next = cleanState(state);
  const pinned = new Map(Object.entries(next.links).map(([addr, v]) => [addr, v?.live]).filter(([, v]) => typeof v === "string"));
  const rec = reconcileLiveTerminals({
    sessions, spacesList: spaces, panesList: panes, terminalsList: terminals,
    homeDir, nowMs: now, includeRemote: true, pinnedLinks: pinned,
  });
  const prepared = prepareSessions(rec.sessions, homeDir, rec.liveTabTitles);
  const folderOf = new Map();
  for (const f of folders?.root ?? []) if (f && typeof f === "object") for (const id of f.spaces ?? []) folderOf.set(id, f.id);
  const paneOf = new Map(panes.filter((p) => p?.terminal).map((p) => [String(p.terminal), p]));

  const prevLinks = plain(next.links);
  const links = {};
  const openKeys = new Set();
  const tabs = new Map(), spaceOfTab = new Map();
  for (const s of spaces) for (const tab of s?.tabs ?? []) { tabs.set(tab.id, tab); spaceOfTab.set(tab.id, s.id); }
  const labelOf = new Map(terminals.map((t) => [String(t?.address ?? ""), t?.labels?.["herdr.space"]]));
  for (const [addr, s] of openSessions(prepared, rec, terminals, paneOf, tabs)) {
    const live = liveSessionKey(s.machine, s.id);
    const key = sessionItemKey(s);
    openKeys.add(key);
    links[addr] = { key, live };
    // Home is where it is open now: moved to another Space, it stays there once closed.
    const pane = paneOf.get(addr);
    const space = spaceOfTab.get(pane?.tab) ?? labelOf.get(addr) ?? rec.spaceIdBySessionId.get(live);
    if (!space || BAD_KEYS.has(key)) continue;
    const prev = Object.hasOwn(next.homes, key) ? next.homes[key] : null;
    next.homes[key] = {
      space,
      folder: folderOf.get(space) ?? "",
      tab: pane?.tab ?? rec.tabIdBySessionId.get(live)?.[0] ?? "",
      pane: pane?.pane ?? "",
      terminal: addr,
      at: prev?.space === space ? prev.at : now,
    };
  }
  // Any previously-open session that exited externally (top Tab ×, Pane ×, Cmd+W, or /exit) gets
  // stamped with `closedAt = now` so it always rises to the top of its Space's closed list and never vanishes.
  const preparedByKey = new Map(prepared.map((s) => [sessionItemKey(s), s]));
  for (const prev of Object.values(prevLinks)) {
    const prevKey = prev?.key;
    if (!prevKey || openKeys.has(prevKey) || !Object.hasOwn(next.homes, prevKey)) continue;
    const h = next.homes[prevKey];
    if (!h || h.closedAt) continue;
    const s = preparedByKey.get(prevKey);
    next.homes[prevKey] = {
      ...h,
      closedAt: now,
      ...(s ? { id: String(s.id), agent: s.agent, machine: s.machine, title: s.title, dir: s._normDir } : {}),
    };
  }
  next.links = links;
  const known = new Set(prepared.map((s) => sessionItemKey(s)));
  for (const [k, h] of Object.entries(next.homes)) if (!known.has(k) && now - (Number(h.at) || 0) > KEEP_HOME_MS) delete next.homes[k];

  const place = makePlacer({
    spaces, panes, terminals, folders, homes: next.homes, origins,
    homeDirOf: (m) => (m ? remoteHomes[m] ?? "" : homeDir),
  });
  const bySpace = {}, byFolder = {};
  const closedTsOf = (s) => {
    const h = Object.hasOwn(next.homes, sessionItemKey(s)) ? next.homes[sessionItemKey(s)] : null;
    return Math.max(Number(s._tsMs) || 0, Number(h?.closedAt) || 0);
  };
  const listedKeys = new Set();
  for (const s of prepared.filter(isUserSession).sort((a, b) => closedTsOf(b) - closedTsOf(a))) {
    const key = sessionItemKey(s);
    if (openKeys.has(key)) continue;
    const at = place(s);
    if (!at) continue;
    const group = at.space ? (bySpace[at.space] ??= []) : (byFolder[at.folder] ??= []);
    if (group.length >= GROUP_CAP) continue;
    const h = Object.hasOwn(next.homes, key) ? next.homes[key] : null;
    listedKeys.add(key);
    group.push({
      key, id: String(s.id), agent: s.agent, machine: s.machine, title: s.title, ts: closedTsOf(s), dir: s._normDir,
      // A list made before it was closed here says nothing about now.
      ...(s.running_pid && !(h?.closedAt >= s.listed_at) ? { running: true } : {}),
      ...(h && h.space === at.space ? { tab: h.tab, pane: h.pane, terminal: h.terminal } : {}),
    });
  }
  // Preserve recently-closed sessions (e.g. remote SSH sessions not yet in 5-min remote cache,
  // or local transcripts still flushing) so closing a session never makes it blink and vanish.
  const RECENT_CLOSE_GRACE_MS = 10 * 60 * 1000;
  const spaceById = new Map(spaces.filter((s) => s?.id).map((s) => [s.id, s]));
  for (const [key, h] of Object.entries(next.homes)) {
    const closedAt = Number(h?.closedAt) || 0;
    if (!closedAt || now - closedAt > RECENT_CLOSE_GRACE_MS) continue;
    if (openKeys.has(key) || listedKeys.has(key)) continue;
    if (!h.space || !spaceById.has(h.space) || !h.id || !h.agent) continue;
    const group = (bySpace[h.space] ??= []);
    if (group.length >= GROUP_CAP) continue;
    listedKeys.add(key);
    group.push({
      key,
      id: String(h.id),
      agent: String(h.agent),
      machine: normalizeMachine(h.machine ?? spaceById.get(h.space)?.machine ?? ""),
      title: String(h.title || h.id),
      ts: closedAt,
      dir: normalizeDir(h.dir || ""),
      tab: h.tab || "",
      pane: h.pane || "",
      terminal: h.terminal || "",
    });
    group.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
  }
  return { state: next, bySpace, byFolder, links: Object.fromEntries(Object.entries(links).map(([a, l]) => [a, l.key])) };
}

function loadSessions(dataDir, machines) {
  const local = readJsonSafe(path.join(dataDir, "cache.json"), null);
  const sessions = (Array.isArray(local?.sessions) ? local.sessions : []).map((s) => ({ ...s, machine: "", listed_at: local.ts, resume_command: withoutSkipPermissions(s.resume_command) }));
  const remoteHomes = {};
  for (const m of machines) {
    const raw = readJsonSafe(remotePath(dataDir, m), null);
    if (!Array.isArray(raw?.sessions)) continue;
    if (raw.homeDir) remoteHomes[m] = raw.homeDir;
    for (const s of raw.sessions) sessions.push({ ...s, machine: m, listed_at: raw.ts, resume_command: withoutSkipPermissions(s.resume_command) });
  }
  return { sessions, remoteHomes };
}

async function refreshLocalIndex(dataDir) {
  const out = path.join(dataDir, "cache.json");
  const data = await collectSessions({ limit: 2000, outJsonPath: out });
  if (data.source !== "fp-cache" || !fs.existsSync(out)) {
    const tmp = `${out}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
    fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
    fs.renameSync(tmp, out);
  }
}

export async function runCatalog({ dataDir, payload = {}, homeDir = os.homedir(), refresh = refreshLocalIndex }) {
  fs.mkdirSync(dataDir, { recursive: true });
  let warning = "";
  try { await refresh(dataDir); } catch (e) { warning = String(e?.message ?? e); }
  const machines = (payload.machines ?? []).map(normalizeMachine).filter(Boolean);
  const { sessions, remoteHomes } = loadSessions(dataDir, machines);
  const origins = plain(readJsonSafe(path.join(dataDir, "space-origins.json"), null)?.origins);
  let built;
  updateState(dataDir, (state) => {
    built = buildCatalog({ ...payload, sessions, remoteHomes, origins, state, homeDir });
    state.homes = built.state.homes;
    state.links = built.state.links;
  });
  return { ok: true, warning, bySpace: built.bySpace, byFolder: built.byFolder, links: built.links };
}

function remotePython(hcExec, machine, args, timeout) {
  const script = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "remote-agent.py"), "utf8");
  const execFn = (cmd, argv, { on, timeout: ms }) => hcExec(["exec", "--on", on, "--timeout", String(Math.ceil(ms / 1000)), cmd, ...argv], ms + 2000);
  return runRemotePython(execFn, machine, script, args, { timeout });
}

// Says why a session may not be started or erased now: it is running, in whatever window or terminal. The lists can be minutes
// old, so this asks each machine, once. No answer is a no too, except where the question cannot be asked: without sh or python3.
function busyCheck({ homeDir, hcExec }) {
  const asked = new Map();
  return async ({ machine, agent, id, dir = "" }) => {
    if (agent !== "claude" || (machine && /^[a-zA-Z]:/.test(dir))) return "";
    if (!machine) return runningClaude(homeDir).has(id) ? RUNNING_ELSEWHERE : "";
    if (!asked.has(machine)) asked.set(machine, remotePython(hcExec, machine, ["op", "running", "{}"], 15000));
    try {
      const r = await asked.get(machine);
      if (r.code === 127) return "";
      if (r.code !== 0) throw new Error(r.stderr.trim().split("\n")[0] || `exit ${r.code}`);
      return JSON.parse(r.stdout).running.some((x) => x.id === id) ? RUNNING_ELSEWHERE : "";
    } catch (e) {
      return `没能确认会话是否正在 ${machine} 上运行：${e?.message ?? e}`;
    }
  };
}

const findSession = (sessions, key) => sessions.find((s) => sessionItemKey(s) === key) ?? null;

function saveHome(dataDir, key, payload, { preserveTab = false } = {}) {
  if (!key || BAD_KEYS.has(key) || !payload.space) return;
  updateState(dataDir, (state) => {
    const prev = Object.hasOwn(state.homes, key) ? state.homes[key] : {};
    const sameSpace = prev.space === payload.space;
    const keepOldTab = preserveTab && sameSpace && !payload.tab && !payload.address;
    const next = {
      ...prev,
      space: payload.space,
      folder: payload.folder ?? prev.folder ?? "",
      tab: keepOldTab ? (prev.tab ?? "") : (payload.tab ?? ""),
      pane: keepOldTab ? (prev.pane ?? "") : (payload.pane ?? ""),
      terminal: keepOldTab ? (prev.terminal ?? "") : (payload.address ?? ""),
      at: Date.now(),
    };
    if (payload.closedAt) {
      next.closedAt = payload.closedAt;
      if (payload.id) next.id = payload.id;
      if (payload.agent) next.agent = payload.agent;
      if (payload.title) next.title = payload.title;
      if (payload.dir) next.dir = payload.dir;
      if (payload.machine !== undefined) next.machine = normalizeMachine(payload.machine);
    } else if (payload.clearClosedAt) {
      delete next.closedAt;
    }
    state.homes[key] = next;
  });
}

export const saveSpaceHome = saveHome;

// Only fall back to opening a new tab when the previous shell terminal is definitively gone or running something else.
// Never silently open a duplicate tab on `terminal-busy` or `query-failed`!
const FALLBACK_NEW_TAB = new Set(["terminal-closed", "terminal-occupied", "invalid-item"]);

export async function runOpen({ dataDir, payload = {}, homeDir = os.homedir(), hcBin = "hc", mockBinDir, runner = null }) {
  const machine = normalizeMachine(payload.machine);
  const { sessions } = loadSessions(dataDir, machine ? [machine] : []);
  let s = findSession(sessions, payload.key);
  if (!s) {
    // Fallback for recently-closed sessions recorded in space-homes.json before remote cache caught up.
    const h = cleanState(readJsonSafe(statePath(dataDir), null)).homes[payload.key];
    if (h?.id && h?.agent) {
      const cmd = h.agent === "claude" ? ["claude", "--resume", h.id]
        : h.agent === "antigravity" ? ["agy", "--conversation", h.id]
        : h.agent === "codex" ? ["codex", "--no-daemon", "resume", h.id]
        : h.agent === "opencode" ? ["opencode", h.dir || homeDir, "--session", h.id]
        : h.agent === "pi" ? ["pi", "--session", h.id]
        : [];
      if (cmd.length) s = { id: h.id, agent: h.agent, machine, title: h.title || h.id, directory: h.dir || homeDir, resume_command: cmd };
    }
  }
  if (!s) return { ok: false, reason: "找不到这个会话的记录，它可能已被删除" };
  const suspEntry = findSuspendedEntry(dataDir, { machine, agent: s.agent, id: String(s.id) });
  const argv = normalizeResumeArgv(suspEntry?.resumeArgv?.length ? suspEntry.resumeArgv : s.resume_command);
  if (!argv.length) return { ok: false, reason: "这个会话没有可用的恢复命令" };
  const env = buildSafeEnv(homeDir);
  const activeRunner = runner || makeHcRunner({ hcBin, env, mockBinDir, homeDir });
  const { hcExec, hcGet } = activeRunner;
  const busy = await busyCheck({ homeDir, hcExec })({ machine, agent: s.agent, id: String(s.id), dir: s.directory });
  if (busy) return { ok: false, reason: busy };
  const dir = normalizeDir(s.directory) || homeDir;
  const isWinDir = /^[a-zA-Z]:[\\/]/.test(dir);
  let exists = true;
  if (machine) {
    const check = isWinDir
      ? await hcExec(["exec", "--on", machine, "--timeout", "6", "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `if (Test-Path -LiteralPath '${dir.replace(/\//g, "\\").replace(/'/g, "''")}') { exit 0 } else { exit 1 }`], 9000)
      : await hcExec(["exec", "--on", machine, "--timeout", "6", "test", "-d", dir], 9000);
    exists = check.code !== 1;
  } else {
    exists = fs.existsSync(dir);
  }
  if (!exists) return { ok: false, reason: `会话的目录已不存在：${dir}` };

  // In-place shell resume: ONLY for active suspended slots (`suspended.json`) or when caller explicitly provides a target shell address.
  // Regular closed sessions have already closed their old tab, so they go straight to a clean single `tab.new`.
  const inPlaceAddr = payload.address || suspEntry?.address || "";
  if (inPlaceAddr) {
    const info = await hcGet(inPlaceAddr);
    const shellKind = detectTargetShell(info);
    if (info?.state === "live" && isConfirmedShell(info) && shellKind !== "none") {
      const command = buildShellRestartCommand(argv, {
        shellKind, targetDir: dir, currentCwd: info.foreground?.cwd || info.cwd || "", clearScreen: false,
      });
      const sent = await runSendBatchAction({
        payload: {
          items: [{ address: inPlaceAddr, command, sessionId: String(s.id), agent: s.agent, title: s.title, prompt: suspEntry?.prompt }],
          timings: payload.timings ?? { shellPollWait: 250, shellMaxPolls: machine ? 40 : 24 },
        },
        homeDir, hcBin, env, ...(mockBinDir ? { mockBinDir } : {}), runner: activeRunner,
      });
      const r = sent.results[0];
      if (r?.ok) {
        const unsuspended = suspEntry ? removeSuspendedEntry(dataDir, { machine, agent: s.agent, id: String(s.id) }) : false;
        saveHome(dataDir, payload.key, {
          ...payload,
          address: inPlaceAddr,
          tab: payload.tab || suspEntry?.tab || "",
          pane: payload.pane || suspEntry?.pane || "",
          clearClosedAt: true,
        });
        return { ok: true, mode: "in-place", ...(unsuspended ? { unsuspended: true } : {}) };
      }
      // Sent, but not seen running yet: a second copy in a new tab would open the same session twice.
      if (r?.reason === "start-unconfirmed") {
        const unsuspended = suspEntry ? removeSuspendedEntry(dataDir, { machine, agent: s.agent, id: String(s.id) }) : false;
        saveHome(dataDir, payload.key, {
          ...payload,
          address: inPlaceAddr,
          tab: payload.tab || suspEntry?.tab || "",
          pane: payload.pane || suspEntry?.pane || "",
          clearClosedAt: true,
        });
        return { ok: true, mode: "in-place", unconfirmed: true, ...(unsuspended ? { unsuspended: true } : {}) };
      }
      if (r?.reason === "terminal-busy") return { ok: false, reason: "原标签页正在启动或忙碌中，请先查看原标签页" };
      if (r?.reason === "query-failed") return { ok: false, reason: "暂时无法确认原标签页状态，请稍后重试或查看原标签页" };
      // Sending failed half way: the same.
      if (!FALLBACK_NEW_TAB.has(r?.reason)) return { ok: false, reason: "没能确认恢复命令是否已送到原标签页，请先看一下那个标签页" };
    }
  }
  const unsuspended = suspEntry ? removeSuspendedEntry(dataDir, { machine, agent: s.agent, id: String(s.id) }) : false;
  // Preserve any existing tab record until the new tab is actually created and bound via `assign`.
  saveHome(dataDir, payload.key, { ...payload, clearClosedAt: true }, { preserveTab: true });
  const platform = isWinDir || (!machine && process.platform === "win32")
    ? "windows"
    : (machine ? "posix-remote" : (process.platform === "linux" ? "linux" : ""));
  return {
    ok: true,
    mode: "tab",
    folder: dir,
    argv: buildShellResumeArgv(argv, dir, { platform, shell: platform ? "" : "sh" }),
    ...(unsuspended ? { unsuspended: true } : {}),
  };
}

function parseKeyParts(key, machine = "") {
  const k = String(key || "").trim();
  if (!k) return { agent: "", id: "" };
  const body = machine && k.startsWith(`${machine}:`) ? k.slice(machine.length + 1) : k;
  const sep = body.indexOf(":");
  if (sep <= 0) return { agent: "", id: "" };
  return { agent: body.slice(0, sep).toLowerCase(), id: body.slice(sep + 1) };
}

export async function runClose({ dataDir, payload = {}, homeDir = os.homedir(), hcBin = "hc", mockBinDir, killFn = process.kill, runner = null }) {
  const { address } = payload;
  const keepShell = payload.keepShell === true;
  const fastCloseRequested = payload.fastClose === true && !keepShell;
  const machine = normalizeMachine(payload.machine);
  const { hcExec, hcGet, hcRead, hcKill } = runner || makeHcRunner({ hcBin, env: buildSafeEnv(homeDir), mockBinDir, homeDir });
  const info = await hcGet(address);
  if (!info?.state) {
    if (fastCloseRequested && payload.key) {
      const parsed = parseKeyParts(payload.key, machine);
      saveHome(dataDir, payload.key, {
        space: payload.space,
        folder: payload.folder,
        tab: "",
        pane: "",
        address: "",
        closedAt: Date.now(),
        id: parsed.id,
        agent: parsed.agent || payload.agent || "",
        machine,
        title: payload.title || parsed.id,
        dir: normalizeDir(payload.dir || ""),
      });
      return { ok: true, key: payload.key, id: parsed.id, agent: parsed.agent || payload.agent || "", shellAlive: false, closePane: true, keepShell: false, optimisticAlreadyGone: true };
    }
    return { ok: false, reason: "连不上这个终端，请稍后再试" };
  }
  // Use strict `isConfirmedShell` (never `isLiveBackAtShell`), so an agent running a bash/sh tool or
  // booting inside `zsh -ilc` is NEVER silently treated as already exited!
  if (info.state !== "live" || isConfirmedShell(info)) {
    if (fastCloseRequested && payload.key) {
      const parsed = parseKeyParts(payload.key, machine);
      saveHome(dataDir, payload.key, {
        space: payload.space,
        folder: payload.folder,
        tab: "",
        pane: "",
        address: "",
        closedAt: Date.now(),
        id: parsed.id,
        agent: parsed.agent || payload.agent || "",
        machine,
        title: payload.title || info.title || parsed.id,
        dir: normalizeDir(info.foreground?.cwd || info.cwd || payload.dir || ""),
      });
      return { ok: true, key: payload.key, id: parsed.id, agent: parsed.agent || payload.agent || "", shellAlive: info.state === "live", closePane: true, keepShell: false, optimisticAlreadyGone: info.state !== "live" };
    }
    return { ok: true, already: true };
  }

  const wrapped = isShellWrappedTerminal(info);
  const running = parseResumeFromArgv(info.foreground?.argv) || (!wrapped ? parseResumeFromArgv(info.argv) : null);
  const agent = inferAgentFromTerminal(info, { allowRemote: true }) || "";
  const findFallbackKey = () => {
    if (!agent) return "";
    const { sessions } = loadSessions(dataDir, machine ? [machine] : []);
    const matched = matchStrictSessionFallback(sessions, {
      agent,
      machine,
      cwd: info.foreground?.cwd || info.cwd || "",
      title: payload.title || info.title || "",
      tabName: payload.title || "",
    }, new Set());
    if (matched?.sessionId) return sessionItemKey({ machine, agent, id: matched.sessionId });
    return "";
  };
  let preKey = payload.key || "";
  if (!preKey && running && agent) preKey = sessionItemKey({ machine, agent, id: running.sessionId });
  if (!preKey && agent) preKey = findFallbackKey();

  if (!payload.force) {
    if (isTerminalBusy(info)) return { ok: false, confirm: "busy" };
    const screen = await hcRead(address, 45);
    if (!screen.trim()) return { ok: false, confirm: "unread" };
    if (detectUnsentDraftHeuristic(agent, screen).hasDraft) return { ok: false, confirm: "draft" };
    if (!preKey && !running && !detectBrandNewEmptyAgent(agent, screen, info)) return { ok: false, confirm: "unknown" };
  }
  // Low-frequency `keepShell` ("退回到 Shell"): if there is no shell under the agent, split one beside it first so the tab stays.
  if (keepShell && !wrapped && !payload.hasShell) return { ok: false, needsShell: true };
  // Default close (`keepShell === false`): if a non-shell-wrapped agent is the ONLY tab in its Space, ask UI to create a fresh
  // replacement shell tab first so terminating the agent cannot cause Herdr to destroy the Space itself.
  if (!keepShell && !wrapped && payload.isOnlyTabInSpace && !payload.hasSpaceGuard) return { ok: false, needsSpaceGuard: true };

  const useFastClose = Boolean(fastCloseRequested && (preKey || payload.force));
  const res = await terminateAgentTerminal(
    {
      address,
      fgPid: info.foreground?.pid || info.pid,
      fgName: info.foreground?.name || "",
      preResume: preKey ? { sessionId: running?.sessionId || parseKeyParts(preKey, machine).id } : null,
    },
    {
      hcExec, hcGet, hcRead, hcKill, killFn, timings: payload.timings ?? {}, ensureKeep: false,
      abortIfEscalatedFromIdle: !payload.force, expectedSessionId: running?.sessionId ?? "",
      allowExplicitProcess: Boolean(agent),
      initialInfo: info,
      initialInfoFreshMs: 10,
      fastClose: useFastClose,
    },
  );
  if (!res.exited) {
    if (res.status === "aborted-became-busy") return { ok: false, confirm: "busy" };
    return { ok: false, reason: "这个会话没有响应退出，已保持原样" };
  }
  const resume = running || parseResumeFromScreen(res.screen);
  let key = preKey || "";
  if (!key && resume && agent) key = sessionItemKey({ machine, agent, id: resume.sessionId });
  if (!key && agent) key = findFallbackKey();
  const id = key ? key.slice(key.indexOf(":", machine ? machine.length + 1 : 0) + 1) : "";
  // Never leave a stale tab/pane/terminal binding after closing or detaching to shell:
  // default close removes the old pane/tab, and detached shells belong to the user (not as ghost placeholders).
  saveHome(dataDir, key, {
    space: payload.space,
    folder: payload.folder,
    tab: "",
    pane: "",
    address: "",
    closedAt: Date.now(),
    id,
    agent,
    machine,
    title: payload.title || info.title || id,
    dir: normalizeDir(info.foreground?.cwd || info.cwd || ""),
  });
  return { ok: true, key, id, agent, shellAlive: Boolean(res.shellAlive), closePane: !keepShell, keepShell };
}

// The machine's answer, and `whyNot` for an item it did not erase.
async function purgeRemote(hcExec, machine, items, timeoutMs) {
  const r = await remotePython(hcExec, machine, ["op", "purge", JSON.stringify({ items: items.map((p) => ({ agent: p.agent, id: p.id, source_path: p.sourcePath })) })], timeoutMs);
  let answer = null;
  if (r.code === 0) try { answer = JSON.parse(r.stdout.trim()); } catch {}
  const none = answer ? "" : r.stderr.trim().split("\n")[0] || `远端删除失败 (exit ${r.code})`;
  return { ...answer, whyNot: (p) => none || (answer.failed ?? []).find((f) => f.agent === p.agent && f.id === p.id)?.reason || "" };
}

export async function runDelete({ dataDir, payload = {}, homeDir = os.homedir(), hcBin = "hc", mockBinDir, killFn = process.kill, runner = null }) {
  const machine = normalizeMachine(payload.machine);
  const env = buildSafeEnv(homeDir);
  const { hcExec, hcGet, hcRead, hcKill } = runner || makeHcRunner({ hcBin, env, mockBinDir, homeDir });
  let agent = String(payload.agent || "").trim().toLowerCase();
  let id = String(payload.id || "").trim();
  let key = String(payload.key || "").trim();
  let sourcePath = String(payload.sourcePath || "").trim();
  const address = String(payload.address || "").trim();

  // Resolve agent/id from key if provided
  if (key && (!agent || !id)) {
    const body = machine && key.startsWith(`${machine}:`) ? key.slice(machine.length + 1) : key;
    const sep = body.indexOf(":");
    if (sep > 0) {
      if (!agent) agent = body.slice(0, sep).toLowerCase();
      if (!id) id = body.slice(sep + 1);
    }
  }

  // If this session is currently open in a live terminal, terminate the agent process FIRST
  // so it never writes back to SQLite/files after deletion.
  let shellAlive = false, stopped = false;
  if (address) {
    const info = await hcGet(address);
    if (info?.state === "live" && !isConfirmedShell(info)) {
      const wrapped = isShellWrappedTerminal(info);
      const running = parseResumeFromArgv(info.foreground?.argv) || (!wrapped ? parseResumeFromArgv(info.argv) : null);
      if (!agent) agent = inferAgentFromTerminal(info, { allowRemote: true }) || "";
      if (!id && running?.sessionId) id = running.sessionId;
      if (!wrapped && payload.isOnlyTabInSpace && !payload.hasSpaceGuard) return { ok: false, needsSpaceGuard: true };
      const res = await terminateAgentTerminal(
        { address, fgPid: info.foreground?.pid || info.pid, fgName: info.foreground?.name || "" },
        {
          hcExec, hcGet, hcRead, hcKill, killFn, timings: payload.timings ?? {}, ensureKeep: false,
          abortIfEscalatedFromIdle: false, expectedSessionId: running?.sessionId ?? "",
          allowExplicitProcess: Boolean(agent),
          initialInfo: info,
          initialInfoFreshMs: 10,
          fastClose: Boolean(id),
        },
      );
      if (!res.exited) {
        return { ok: false, reason: "无法终止运行中的会话进程，为防数据损坏已取消删除" };
      }
      shellAlive = Boolean(res.shellAlive);
      stopped = true;
      if (!id) {
        const fromScreen = parseResumeFromScreen(res.screen);
        if (fromScreen?.sessionId) id = fromScreen.sessionId;
      }
      if ((!id || !sourcePath) && agent) {
        const { sessions } = loadSessions(dataDir, machine ? [machine] : []);
        if (!id) {
          const matched = matchStrictSessionFallback(sessions, {
            agent, machine, cwd: info.foreground?.cwd || info.cwd || "", title: payload.title || info.title || "", tabName: payload.title || "",
          }, new Set());
          if (matched?.sessionId) id = matched.sessionId;
        }
        if (id && !sourcePath) {
          const rec = findSession(sessions, sessionItemKey({ machine, agent, id }));
          if (rec?.source_path) sourcePath = String(rec.source_path);
        }
      }
    }
  }

  if (!agent || !isSafeSessionId(id)) {
    return { ok: false, reason: "找不到可删除的会话 ID 或类型（可能是尚未落盘的新建空会话）" };
  }
  // The one stopped above may take a moment more to be gone.
  const busy = stopped ? "" : await busyCheck({ homeDir, hcExec })({ machine, agent, id });
  if (busy) return { ok: false, reason: busy };
  if (!key) key = sessionItemKey({ machine, agent, id });
  if (!sourcePath) {
    const { sessions } = loadSessions(dataDir, machine ? [machine] : []);
    const rec = findSession(sessions, key);
    if (rec?.source_path) sourcePath = String(rec.source_path);
  }

  if (machine) {
    const erased = await purgeRemote(hcExec, machine, [{ agent, id, sourcePath }], 20000);
    const reason = erased.whyNot({ agent, id });
    if (reason) return { ok: false, reason };
    cleanWorkbenchMetadataForSession(dataDir, { machine, agent, id });
    return {
      ok: true, key, id, agent, machine, shellAlive, closePane: Boolean(address),
      removedFiles: erased.removedFiles || [],
      removedDbRows: Number(erased.removedDbRows) || 0,
    };
  }

  const purged = await purgeLocalSession({ homeDir, dataDir, agent, id, sourcePath });
  if (!purged.ok) return purged;
  return {
    ok: true, key, id, agent, machine: "", shellAlive, closePane: Boolean(address),
    removedFiles: purged.removedFiles,
    removedDbRows: purged.removedDbRows,
  };
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  const limit = Math.max(1, Math.min(items.length || 1, Math.floor(Number(concurrency) || 4)));
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  }));
  return results;
}

export async function runBatchClose({ dataDir, payload = {}, homeDir = os.homedir(), hcBin = "hc", mockBinDir, killFn = process.kill, runner = null }) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (!items.length) return { ok: true, closed: [], skippedConfirm: [], failed: [] };
  const forceAll = payload.force === true;
  const keepShell = payload.keepShell === true;
  const fastCloseAll = payload.fastClose === true;
  const concurrency = Math.max(1, Math.min(6, Number(payload.concurrency) || 4));
  const sharedRunner = runner || makeHcRunner({ hcBin, env: buildSafeEnv(homeDir), mockBinDir, homeDir });
  const raw = await runPool(items, concurrency, async (item) => {
    try {
      const r = await runClose({
        dataDir, homeDir, hcBin, mockBinDir, killFn, runner: sharedRunner,
        payload: {
          ...item,
          force: forceAll || item.force === true,
          keepShell,
          fastClose: fastCloseAll || item.fastClose === true,
          timings: payload.timings ?? item.timings,
        },
      });
      return { item, r };
    } catch (e) {
      return { item, r: { ok: false, reason: String(e?.message ?? e) } };
    }
  });
  const closed = [];
  const skippedConfirm = [];
  const failed = [];
  for (const { item, r } of raw) {
    if (r?.ok) {
      closed.push({
        address: item.address,
        pane: item.pane || "",
        tab: item.tab || "",
        space: item.space || "",
        machine: normalizeMachine(item.machine),
        title: item.title || "",
        key: r.key || item.key || "",
        id: r.id || "",
        agent: r.agent || "",
        already: Boolean(r.already),
        closePane: Boolean(r.closePane),
      });
    } else if (r?.confirm) {
      skippedConfirm.push({
        address: item.address,
        pane: item.pane || "",
        tab: item.tab || "",
        space: item.space || "",
        title: item.title || item.address,
        key: item.key || "",
        confirm: r.confirm,
      });
    } else {
      failed.push({
        address: item.address,
        title: item.title || item.address,
        reason: r?.reason || "关闭失败",
      });
    }
  }
  return { ok: true, closed, skippedConfirm, failed };
}

export async function runBatchDelete({ dataDir, payload = {}, homeDir = os.homedir(), hcBin = "hc", mockBinDir, killFn = process.kill, runner = null }) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (!items.length) return { ok: true, deleted: [], failed: [] };
  const env = buildSafeEnv(homeDir);
  const { hcExec, hcGet, hcRead, hcKill } = runner || makeHcRunner({ hcBin, env, mockBinDir, homeDir });
  const concurrency = Math.max(1, Math.min(6, Number(payload.concurrency) || 4));
  const cacheByMachine = new Map();
  const sessionsOf = (m) => {
    if (!cacheByMachine.has(m)) cacheByMachine.set(m, loadSessions(dataDir, m ? [m] : []).sessions);
    return cacheByMachine.get(m);
  };

  const whyBusy = busyCheck({ homeDir, hcExec });
  // Phase 1: Terminate any live agents in bounded parallel and resolve canonical (machine, agent, id, sourcePath).
  const prepared = await runPool(items, concurrency, async (item) => {
    const machine = normalizeMachine(item.machine);
    let agent = String(item.agent || "").trim().toLowerCase();
    let id = String(item.id || "").trim();
    let key = String(item.key || "").trim();
    let sourcePath = String(item.sourcePath || "").trim();
    const address = String(item.address || "").trim();
    let stopped = false;
    if (key && (!agent || !id)) {
      const body = machine && key.startsWith(`${machine}:`) ? key.slice(machine.length + 1) : key;
      const sep = body.indexOf(":");
      if (sep > 0) {
        if (!agent) agent = body.slice(0, sep).toLowerCase();
        if (!id) id = body.slice(sep + 1);
      }
    }
    if (address) {
      const info = await hcGet(address);
      if (info?.state === "live" && !isConfirmedShell(info)) {
        const wrapped = isShellWrappedTerminal(info);
        const running = parseResumeFromArgv(info.foreground?.argv) || (!wrapped ? parseResumeFromArgv(info.argv) : null);
        if (!agent) agent = inferAgentFromTerminal(info, { allowRemote: true }) || "";
        if (!id && running?.sessionId) id = running.sessionId;
        const res = await terminateAgentTerminal(
          { address, fgPid: info.foreground?.pid || info.pid, fgName: info.foreground?.name || "" },
          {
            hcExec, hcGet, hcRead, hcKill, killFn, timings: payload.timings ?? {}, ensureKeep: false,
            abortIfEscalatedFromIdle: false, expectedSessionId: running?.sessionId ?? "",
            allowExplicitProcess: Boolean(agent),
            initialInfo: info,
            initialInfoFreshMs: 10,
            fastClose: Boolean(id),
          },
        );
        if (!res.exited) {
          return { ok: false, item, reason: "无法终止运行中的会话进程，为防数据损坏已取消删除" };
        }
        stopped = true;
        if (!id) {
          const fromScreen = parseResumeFromScreen(res.screen);
          if (fromScreen?.sessionId) id = fromScreen.sessionId;
        }
        if ((!id || !sourcePath) && agent) {
          const sessions = sessionsOf(machine);
          if (!id) {
            const matched = matchStrictSessionFallback(sessions, {
              agent, machine, cwd: info.foreground?.cwd || info.cwd || "", title: item.title || info.title || "", tabName: item.title || "",
            }, new Set());
            if (matched?.sessionId) id = matched.sessionId;
          }
        }
      }
    }
    if (!agent || !isSafeSessionId(id)) {
      return { ok: false, item, reason: "找不到可删除的会话 ID 或类型（可能是尚未落盘的新建空会话）" };
    }
    const busy = stopped ? "" : await whyBusy({ machine, agent, id });
    if (busy) return { ok: false, item, reason: busy };
    if (!key) key = sessionItemKey({ machine, agent, id });
    if (!sourcePath) {
      const rec = findSession(sessionsOf(machine), key);
      if (rec?.source_path) sourcePath = String(rec.source_path);
    }
    return { ok: true, item, machine, agent, id, key, sourcePath, address };
  });

  const deleted = [];
  const failed = [];
  const localQueue = [];
  const remoteByMachine = new Map();
  for (const p of prepared) {
    if (!p.ok) {
      failed.push({ key: p.item.key || "", address: p.item.address || "", title: p.item.title || p.item.id || p.item.address || "", reason: p.reason });
      continue;
    }
    if (p.machine) {
      let arr = remoteByMachine.get(p.machine);
      if (!arr) { arr = []; remoteByMachine.set(p.machine, arr); }
      arr.push(p);
    } else {
      localQueue.push(p);
    }
  }

  // Phase 2a: Purge local items sequentially (safe atomic cache/SQLite mutations).
  for (const p of localQueue) {
    const purged = await purgeLocalSession({ homeDir, dataDir, agent: p.agent, id: p.id, sourcePath: p.sourcePath });
    if (purged.ok) {
      deleted.push({
        key: p.key, id: p.id, agent: p.agent, machine: "",
        address: p.address, pane: p.item.pane || "", tab: p.item.tab || "", space: p.item.space || "",
        title: p.item.title || p.id, closePane: Boolean(p.address),
        removedFiles: purged.removedFiles || [], removedDbRows: Number(purged.removedDbRows) || 0,
      });
    } else {
      failed.push({ key: p.key, address: p.address, title: p.item.title || p.id, reason: purged.reason || "删除失败" });
    }
  }

  // Phase 2b: Purge remote SSH items in ONE batched remote-agent.py call per machine.
  if (remoteByMachine.size > 0) {
    await Promise.all([...remoteByMachine.entries()].map(async ([machine, batch]) => {
      const { whyNot } = await purgeRemote(hcExec, machine, batch, 30000);
      for (const p of batch) {
        const reason = whyNot(p);
        if (reason) {
          failed.push({ key: p.key, address: p.address, title: p.item.title || p.id, reason });
          continue;
        }
        cleanWorkbenchMetadataForSession(dataDir, { machine, agent: p.agent, id: p.id });
        deleted.push({
          key: p.key, id: p.id, agent: p.agent, machine,
          address: p.address, pane: p.item.pane || "", tab: p.item.tab || "", space: p.item.space || "",
          title: p.item.title || p.id, closePane: Boolean(p.address),
        });
      }
    }));
  }

  return { ok: true, deleted, failed };
}

export async function runSyncRemote({ dataDir, payload = {}, homeDir = os.homedir(), hcBin = "hc", mockBinDir, runner = null }) {
  const { hcExec } = runner || makeHcRunner({ hcBin, env: buildSafeEnv(homeDir), mockBinDir, homeDir });
  const machines = (payload.machines ?? []).map(normalizeMachine).filter(Boolean);
  const done = await Promise.all(machines.map(async (m) => {
    const file = remotePath(dataDir, m);
    try {
      // The session manager may have just asked this machine.
      if (Date.now() - fs.statSync(file).mtimeMs < (payload.maxAgeMs ?? 0)) return { machine: m, ok: true, fresh: true };
    } catch {}
    try {
      const r = await remotePython(hcExec, m, ["index", m, "1000"], 15000);
      if (r.code !== 0) throw new Error(r.stderr.trim().split("\n")[0] || `exit ${r.code}`);
      const data = JSON.parse(r.stdout.trim());
      if (!Array.isArray(data?.sessions)) throw new Error("no sessions in the answer");
      writeJsonAtomic(file, data);
      return { machine: m, ok: true };
    } catch (e) {
      return { machine: m, ok: false, reason: String(e?.message ?? e) };
    }
  }));
  return { ok: true, machines: done };
}

async function main() {
  const [dataDir, action, payloadFile] = process.argv.slice(2);
  const actions = {
    catalog: runCatalog,
    open: runOpen,
    close: runClose,
    delete: runDelete,
    "batch-close": runBatchClose,
    "batch-delete": runBatchDelete,
    "sync-remote": runSyncRemote,
    assign: async ({ dataDir, payload }) => { saveHome(dataDir, payload.key, { ...payload, clearClosedAt: true }); return { ok: true }; },
  };
  if (!dataDir || !Object.hasOwn(actions, action)) {
    process.stderr.write("Usage: space-sessions.mjs <dataDir> <catalog|open|close|delete|batch-close|batch-delete|assign|sync-remote> <payloadFile>\n");
    process.exit(2);
  }
  const res = await actions[action]({ dataDir, payload: payloadFile ? readJsonSafe(payloadFile, {}) : {} });
  process.stdout.write(JSON.stringify(res) + "\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    // The sidebar shows the last line.
    process.stderr.write(`${e?.message ?? e}\n`);
    process.exit(1);
  });
}
