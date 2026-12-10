// Session Park:
// 1. Continuously syncs meaningful agent titles onto unnamed (or previously auto-named) tabs without overwriting manual names.
// 2. On quit (Cmd+Q or menu/Dock Quit), spawns a detached helper that verifies Herdr truly exited (ignoring layout switches
//    and restarts), gracefully returns all local shell-wrapped agents to zsh (preserving tabs & names), and stores exact
//    resume commands per pane/terminal/tab in data/session-park/parked.json.
// 3. On Ctrl+Cmd+R (session-park.resume), sends the saved resume command into the focused shell pane.
// 4. On Cmd+Alt+Q (session-park.quit-keep), quits the window while keeping background agents alive.

import { View, div } from "gpui-kit";
import {
  spaces, panes, terminals, machines, focused, run, exec, hc, appHome,
  checking, nextCommand, notify, readTextFile, shared, setShared, writeTextFile,
} from "herdr";
import * as fs from "fs/promises";
import {
  AGENT_NAMES, SESSION_PARK_ENABLED_KEY, SESSION_PARK_MODE_KEY, SESSION_PARK_MODES,
  buildRestoreShellCommand, cleanTitle, decideExitPlan, isAgentPane, isAgentTerminal,
  isBackAtShell, isShellWrapped, planRestoreBatches, resolveParkMode, toggleParkMode,
} from "./core.js";

const HC_CLEAN_SEND_SH = 'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" exec hc "$@"';
const hcSendClean = (args, timeout = 10000) => exec("env", [
  "-u", "HC_TERMINAL_ID", "-u", "HC_SCOPE", "-u", "HC_TERMINAL_SOCKET",
  "sh", "-c", HC_CLEAN_SEND_SH, "hc-send", "send", ...args,
], { timeout });

const DATA_DIR = "data/session-park";
const AUTO_FILE = `${DATA_DIR}/auto-names.json`;
const SNAPSHOT_FILE = `${DATA_DIR}/snapshot.json`;
const PARKED_FILE = `${DATA_DIR}/parked.json`;
const HIBERNATE_FILE = `${DATA_DIR}/hibernate.json`;
const SETTINGS_FILE = `${DATA_DIR}/settings.json`;
const RESTORING_KEY = "session-park.restoring";
const MOD_SCRIPT = "mods/session-park/park.mjs";
const RUNTIME_ENV_FILE = "data/herdr-workbench/runtime-env.json";
let cachedNodeBin = null;

async function findNode() {
  if (cachedNodeBin) return cachedNodeBin;
  const homeDir = appHome();
  try {
    const raw = await readTextFile(`${homeDir}/${RUNTIME_ENV_FILE}`);
    if (raw) {
      const rt = JSON.parse(raw);
      if (typeof rt?.node === "string" && rt.node) {
        const ok = await exec("test", ["-x", rt.node], { timeout: 1500 }).then((r) => r.code === 0, () => false);
        if (ok) { cachedNodeBin = rt.node; return cachedNodeBin; }
      }
    }
  } catch {}
  const userHome = homeDir.replace(/\/\.config\/herdr-app\/?$/, "");
  const r = await exec("sh", [
    "-c",
    'for p in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$1/.volta/bin/node" "$1/.fnm/aliases/default/bin/node" "$1/.local/share/mise/shims/node" "$1/.asdf/shims/node" $(ls -d "$1"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1); do [ -x "$p" ] && printf "%s" "$p" && exit 0; done; exit 1',
    "find-node",
    userHome,
  ], { timeout: 2500 }).catch(() => null);
  cachedNodeBin = r?.code === 0 && r.stdout?.trim() ? r.stdout.trim() : "node";
  return cachedNodeBin;
}

export default class SessionPark extends View {
  init(_props, cx) {
    this.autoNamed = {};
    this.lastSnapJson = "";
    this.lastAutoRaw = null;
    this.lastSnapRaw = null;
    this.lastHibernateRaw = null;
    this.lastSettingsRaw = null;
    this.parkMode = "hibernate";
    this.skipClosePark = false;
    this.quitting = false;
    this.loaded = false;
    this.syncing = false;
    this.restoring = false;

    if (checking()) return;

    cx.spawn(async (cx) => {
      await Promise.all([this.loadAutoNames(), this.loadSettings()]);
      this.loaded = true;
      this.syncAll(cx);
      await this.maybeRestoreHibernated(cx);
    });

    cx.timer.every(2000, (cx) => {
      if (!this.loaded || this.quitting) return;
      this.syncModeFromShared(cx);
      this.syncAll(cx);
    });

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        try {
          if (cmd === "quit") await this.handleQuit();
          else if (cmd === "quit-keep") this.handleQuitKeep();
          else if (cmd === "resume") await this.handleResume();
          else if (cmd === "restore") await this.maybeRestoreHibernated(cx, { manual: true });
          else if (cmd === "toggle") await this.handleToggle();
          else if (cmd === "test-launch") await this.spawnDetachedPark("test", ["--wait-ms", "500", "--recheck-ms", "100"]);
        } catch (e) {
          console.log(`session-park command error: ${e?.message ?? e}`);
        }
      }
    });
  }

  dataPath(rel) {
    return `${appHome()}/${rel}`;
  }

  async writeJsonAtomic(relPath, obj, cacheKey) {
    const abs = this.dataPath(relPath);
    const next = JSON.stringify(obj, null, 2) + "\n";
    await fs.mkdir(this.dataPath(DATA_DIR), { recursive: true });
    try {
      await writeTextFile(abs, next, this[cacheKey] ?? null);
      this[cacheKey] = next;
    } catch {
      try {
        const cur = await readTextFile(abs);
        await writeTextFile(abs, next, cur);
        this[cacheKey] = next;
      } catch {
        await fs.writeFile(abs, next, "utf8").catch(() => {});
      }
    }
  }

  async loadAutoNames() {
    try {
      const raw = await readTextFile(this.dataPath(AUTO_FILE));
      if (raw !== null) {
        this.lastAutoRaw = raw;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") this.autoNamed = parsed;
        return;
      }
    } catch {}
    try {
      const cached = localStorage.getItem("session-park.autoNamed");
      if (cached) this.autoNamed = JSON.parse(cached) || {};
    } catch {}
  }

  async loadSettings() {
    let fileSettings = null;
    try {
      const raw = await readTextFile(this.dataPath(SETTINGS_FILE));
      if (raw !== null) {
        this.lastSettingsRaw = raw;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") fileSettings = parsed;
      }
    } catch {}
    if (!fileSettings) {
      try {
        const lsMode = localStorage.getItem(SESSION_PARK_MODE_KEY);
        if (SESSION_PARK_MODES.has(lsMode)) fileSettings = { mode: lsMode };
        else {
          const ls = localStorage.getItem(SESSION_PARK_ENABLED_KEY);
          if (ls === "false" || ls === "0") fileSettings = { mode: "off", enabled: false };
          else if (ls === "true" || ls === "1") fileSettings = { mode: "park", enabled: true };
        }
      } catch {}
    }
    const shMode = shared(SESSION_PARK_MODE_KEY);
    const shLegacy = shared(SESSION_PARK_ENABLED_KEY);
    this.parkMode = resolveParkMode(shMode, shLegacy, fileSettings);
    if (!SESSION_PARK_MODES.has(shMode)) setShared(SESSION_PARK_MODE_KEY, this.parkMode);
    if (typeof shLegacy !== "boolean" || shLegacy !== (this.parkMode !== "off")) {
      setShared(SESSION_PARK_ENABLED_KEY, this.parkMode !== "off");
    }
  }

  async persistMode(mode) {
    this.parkMode = SESSION_PARK_MODES.has(mode) ? mode : "off";
    const enabled = this.parkMode !== "off";
    setShared(SESSION_PARK_MODE_KEY, this.parkMode);
    setShared(SESSION_PARK_ENABLED_KEY, enabled);
    try {
      localStorage.setItem(SESSION_PARK_MODE_KEY, this.parkMode);
      localStorage.setItem(SESSION_PARK_ENABLED_KEY, String(enabled));
    } catch {}
    await this.writeJsonAtomic(SETTINGS_FILE, { mode: this.parkMode, enabled }, "lastSettingsRaw").catch(() => {});
  }

  syncModeFromShared(cx) {
    const shMode = shared(SESSION_PARK_MODE_KEY);
    const next = SESSION_PARK_MODES.has(shMode) ? shMode : null;
    if (next && next !== this.parkMode) {
      this.parkMode = next;
      const enabled = next !== "off";
      setShared(SESSION_PARK_ENABLED_KEY, enabled);
      try {
        localStorage.setItem(SESSION_PARK_MODE_KEY, next);
        localStorage.setItem(SESSION_PARK_ENABLED_KEY, String(enabled));
      } catch {}
      cx.spawn(async () => {
        await this.writeJsonAtomic(SETTINGS_FILE, { mode: next, enabled }, "lastSettingsRaw").catch(() => {});
      });
    }
  }

  currentMode() {
    return resolveParkMode(shared(SESSION_PARK_MODE_KEY), shared(SESSION_PARK_ENABLED_KEY), { mode: this.parkMode });
  }

  async handleToggle() {
    const next = toggleParkMode(this.currentMode(), "park");
    await this.persistMode(next);
    notify({
      title: "Session Park",
      body: next === "park" ? "已开启：Cmd+Q 退出时将优雅停靠本地 Agent 到 zsh" : "已关闭：Cmd+Q 仅关闭窗口，保留后台 Agent 运行",
      level: "info",
      timeout: 3000,
    });
  }

  async saveAutoNames() {
    try {
      localStorage.setItem("session-park.autoNamed", JSON.stringify(this.autoNamed));
    } catch {}
    await this.writeJsonAtomic(AUTO_FILE, this.autoNamed, "lastAutoRaw").catch(() => {});
  }

  buildSnapshot() {
    const localSpaces = (spaces() ?? []).filter((s) => !s.machine);
    const activeSp = localSpaces.find((s) => s.active) || null;
    const activeTb = activeSp?.tabs?.find((tb) => tb.active) || null;
    const f = focused();
    const tabToSpace = new Map();
    const tabById = new Map();
    for (const sp of localSpaces) {
      for (const tb of sp.tabs ?? []) {
        tabToSpace.set(tb.id, sp);
        tabById.set(tb.id, tb);
      }
    }

    const termMap = new Map();
    for (const t of terminals() ?? []) {
      if (t?.address && !String(t.address).includes("/")) termMap.set(t.address, t);
    }

    const entries = [];
    for (const p of panes() ?? []) {
      if (!p?.terminal || p.mod) continue;
      const sp = tabToSpace.get(p.tab);
      if (!sp) continue;
      const t = termMap.get(p.terminal);
      if (!t || !isAgentTerminal(t, p) || !isShellWrapped(t)) continue;
      const tb = tabById.get(p.tab);
      const rawTitle = (p.title || t.title);
      const cwd = (t.foreground?.cwd || p.cwd || t.cwd || sp.folder || "");
      const title = cleanTitle(rawTitle, p.program?.name, cwd) || (tb?.name ?? "");
      entries.push({
        address: p.terminal,
        pane: p.pane,
        tab: p.tab,
        tabName: tb?.name ?? "",
        tabActive: Boolean(tb?.active),
        space: sp.id,
        spaceName: sp.name,
        spaceFolder: sp.folder || "",
        cwd,
        app: (p.app || t.status?.app || p.program?.key || t.foreground?.name || "agent"),
        fgName: (t.foreground?.name ?? ""),
        fgArgv: Array.isArray(t.foreground?.argv) ? t.foreground.argv : [],
        title,
        parentPid: (t.pid ?? null),
        fgPid: (t.foreground?.pid ?? null),
        argv: (t.argv ?? []),
        seenAt: Date.now(),
      });
    }
    return {
      updatedAt: Date.now(),
      home: appHome(),
      activeSpace: activeSp?.id ?? null,
      activeTab: activeTb?.id ?? null,
      focusedPane: f?.pane ?? null,
      entries,
    };
  }

  syncTitles() {
    const localSpaces = (spaces() ?? []).filter((s) => !s.machine);
    const allPanes = panes() ?? [];
    const panesByTab = new Map();
    for (const p of allPanes) {
      if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
      panesByTab.get(p.tab).push(p);
    }

    const liveTabIds = new Set();
    let changed = false;

    for (const sp of localSpaces) {
      for (const tb of sp.tabs ?? []) {
        liveTabIds.add(tb.id);
        const tabPanes = panesByTab.get(tb.id) ?? [];
        const agentPanes = tabPanes.filter(isAgentPane);
        if (!agentPanes.length) continue;

        const lead = agentPanes.find((p) => p.focused) ?? agentPanes[0];
        const liveTitle = cleanTitle(lead.title, lead.program?.name, lead.cwd);
        if (!liveTitle) continue;

        const prevAuto = this.autoNamed[tb.id];
        if (!tb.named || (prevAuto && tb.name === prevAuto)) {
          if (tb.name !== liveTitle) {
            run("tab.rename", { id: tb.id, name: liveTitle });
          }
          if (this.autoNamed[tb.id] !== liveTitle) {
            this.autoNamed[tb.id] = liveTitle;
            changed = true;
          }
        }
      }
    }

    const localReady = (machines() ?? []).some((m) => m.name === null && m.layout === "ready");
    if (localReady && localSpaces.length > 0 && liveTabIds.size > 0) {
      for (const id of Object.keys(this.autoNamed)) {
        if (!liveTabIds.has(id)) {
          delete this.autoNamed[id];
          changed = true;
        }
      }
    }
    return changed;
  }

  syncAll(cx) {
    if (checking() || this.syncing) return;
    this.syncing = true;
    try {
      const titlesChanged = this.syncTitles();
      const snap = this.buildSnapshot();
      const keyJson = JSON.stringify(snap.entries.map((e) => [e.address, e.pane, e.tab, e.cwd, e.app, e.title, e.fgPid]));
      const snapChanged = keyJson !== this.lastSnapJson;
      if (snapChanged) this.lastSnapJson = keyJson;

      if (titlesChanged || snapChanged) {
        cx.spawn(async () => {
          try {
            if (titlesChanged) await this.saveAutoNames();
            if (snapChanged) await this.writeJsonAtomic(SNAPSHOT_FILE, snap, "lastSnapRaw").catch(() => {});
          } finally {
            this.syncing = false;
          }
        });
        return;
      }
    } catch {}
    this.syncing = false;
  }

  async spawnDetachedPark(mode, extraArgs = [], action = "park") {
    const homeDir = appHome();
    const args = [
      `${homeDir}/${MOD_SCRIPT}`,
      "--detach",
      "--mode", mode,
      "--action", action,
      "--home", homeDir,
      "--snapshot", `${homeDir}/${SNAPSHOT_FILE}`,
      "--parked", `${homeDir}/${PARKED_FILE}`,
      "--hibernate", `${homeDir}/${HIBERNATE_FILE}`,
      "--log", `${homeDir}/${DATA_DIR}/park.log`,
      ...extraArgs,
    ];
    const bin = await findNode();
    if (!bin) return null;
    try {
      const r = await exec(bin, args, { timeout: 3000 });
      if (r.code === 0) return r;
    } catch {}
    return null;
  }

  async handleQuit() {
    if (this.quitting) return;
    this.quitting = true;
    this.skipClosePark = true;
    const plan = decideExitPlan({ mode: "quit", parkMode: this.currentMode() });
    if (!plan.park) {
      run("app.quit");
      return;
    }
    try {
      this.syncTitles();
      const snap = this.buildSnapshot();
      await this.writeJsonAtomic(AUTO_FILE, this.autoNamed, "lastAutoRaw").catch(() => {});
      await this.writeJsonAtomic(SNAPSHOT_FILE, snap, "lastSnapRaw").catch(() => {});
      await this.spawnDetachedPark("quit", [], plan.action).catch(() => {});
    } finally {
      run("app.quit");
    }
  }

  async maybeRestoreHibernated(cx, { manual = false } = {}) {
    if (this.restoring || shared(RESTORING_KEY)) return;
    let doc = null;
    try {
      const raw = await readTextFile(this.dataPath(HIBERNATE_FILE));
      if (raw !== null) {
        this.lastHibernateRaw = raw;
        doc = JSON.parse(raw);
      }
    } catch {}
    if (!doc || !Array.isArray(doc.entries) || doc.entries.length === 0 || (!doc.pending && !manual)) {
      if (manual) notify({ title: "Session Park", body: "暂无待恢复的休眠 Agent 清单。", level: "info" });
      return;
    }

    this.restoring = true;
    setShared(RESTORING_KEY, true);
    try {
      // Wait for local machine layout & spaces to become ready after startup / hc restart.
      for (let i = 0; i < 50; i++) {
        if (this.quitting) return;
        const ready = (machines() ?? []).some((m) => m.name === null && m.layout === "ready");
        const hasSpaces = (spaces() ?? []).some((s) => !s.machine);
        if (ready && hasSpaces) break;
        await cx.sleep(300);
      }
      if (this.quitting) return;
      // Let freshly respawned zsh prompts settle before sending resume commands.
      await cx.sleep(900);
      if (this.quitting) return;

      const localSpaces = (spaces() ?? []).filter((s) => !s.machine);
      const liveActiveSp = localSpaces.find((s) => s.active);
      const liveActiveTb = liveActiveSp?.tabs?.find((tb) => tb.active);
      const f = focused();

      const { batches, total } = planRestoreBatches(doc.entries, {
        activeSpace: liveActiveSp?.id || doc.activeSpace || null,
        activeTab: liveActiveTb?.id || doc.activeTab || null,
        focusedPane: f?.pane || doc.focusedPane || null,
        batchSize: 3,
      });
      if (!total) {
        await this.writeJsonAtomic(HIBERNATE_FILE, { ...doc, pending: false, restoredAt: Date.now(), entries: [] }, "lastHibernateRaw").catch(() => {});
        return;
      }

      notify({
        title: "Session Park",
        body: `正在恢复 ${total} 个 Agent 会话（当前标签优先，其余分批拉起）…`,
        level: "info",
        timeout: 4000,
      });

      const entryKey = (e) => e.address || e.pane || e.tab || `${e.cwd}:${e.resumeCommand}`;
      const remaining = new Map(doc.entries.map((e) => [entryKey(e), e]));
      let restored = 0;
      let alreadyLive = 0;
      let failed = 0;

      const claimedAddresses = new Set();
      let createLock = Promise.resolve();
      const resolveTerminalForEntry = async (entry) => {
        const allTerms = terminals() ?? [];
        const allPanes = panes() ?? [];
        let term = entry.address ? allTerms.find((t) => t.address === entry.address) : null;
        let pane = entry.pane ? allPanes.find((p) => p.pane === entry.pane) : null;
        if (!pane && entry.tab) pane = allPanes.find((p) => p.tab === entry.tab && p.terminal && !p.mod);
        if (!term && pane?.terminal) term = allTerms.find((t) => t.address === pane.terminal);
        if (term && !claimedAddresses.has(term.address)) {
          claimedAddresses.add(term.address);
          return { term, pane, tabId: pane?.tab || entry.tab || null };
        }

        // Fallback: serialize missing tab creation so concurrent batch entries never grab the same terminal.
        const prevLock = createLock;
        let releaseLock;
        createLock = new Promise((r) => { releaseLock = r; });
        await prevLock;
        try {
          const beforeTerms = new Set((terminals() ?? []).map((t) => t.address));
          const spList = (spaces() ?? []).filter((s) => !s.machine);
          const matchSp = spList.find((s) => s.id === entry.space) || (entry.spaceName ? spList.find((s) => s.name === entry.spaceName) : null);
          if (matchSp) {
            run("tab.new", {
              space: matchSp.id,
              name: entry.tabName || entry.title || undefined,
              folder: entry.cwd || matchSp.folder || undefined,
              focus: false,
            });
          } else {
            run("space.new", {
              name: entry.spaceName || undefined,
              folder: entry.cwd || entry.spaceFolder || undefined,
              tab: entry.tabName || entry.title || undefined,
              focus: false,
            });
          }
          for (let k = 0; k < 10; k++) {
            await cx.sleep(200);
            const created = (terminals() ?? []).find((t) => !beforeTerms.has(t.address) && !claimedAddresses.has(t.address) && !String(t.address).includes("/"));
            if (created) {
              claimedAddresses.add(created.address);
              const pNew = (panes() ?? []).find((p) => p.terminal === created.address);
              return { term: created, pane: pNew || null, tabId: pNew?.tab || null };
            }
          }
          return { term: null, pane: null, tabId: null };
        } finally {
          releaseLock();
        }
      };

      for (let b = 0; b < batches.length; b++) {
        if (this.quitting) return;
        if (b > 0) await cx.sleep(1200);
        if (this.quitting) return;

        await Promise.all(batches[b].map(async (entry) => {
          const key = entryKey(entry);
          try {
            const { term, pane, tabId } = await resolveTerminalForEntry(entry);
            if (!term) { failed++; return; }
            if (isAgentTerminal(term, pane)) {
              alreadyLive++;
              remaining.delete(key);
              return;
            }
            // Wait briefly if terminal is still initializing before shell ready
            let cur = term;
            for (let w = 0; w < 6 && cur && !isBackAtShell(cur); w++) {
              await cx.sleep(300);
              cur = (terminals() ?? []).find((t) => t.address === term.address) || cur;
            }
            if (cur && isAgentTerminal(cur, pane)) {
              alreadyLive++;
              remaining.delete(key);
              return;
            }
            const cmd = buildRestoreShellCommand(entry.cwd, entry.resumeCommand);
            const r = await hcSendClean([term.address, cmd]).catch((e) => ({ code: 1, stderr: String(e) }));
            if (r.code === 0) {
              restored++;
              remaining.delete(key);
              if (tabId && entry.tabName) {
                const liveTab = (spaces() ?? []).flatMap((s) => s.tabs ?? []).find((tb) => tb.id === tabId);
                if (liveTab && !liveTab.named && liveTab.name !== entry.tabName) {
                  run("tab.rename", { id: tabId, name: entry.tabName });
                }
              }
            } else {
              failed++;
            }
          } catch {
            failed++;
          }
        }));

        const left = [...remaining.values()];
        await this.writeJsonAtomic(HIBERNATE_FILE, {
          ...doc,
          pending: left.length > 0 && b < batches.length - 1,
          entries: left,
        }, "lastHibernateRaw").catch(() => {});
      }

      const left = [...remaining.values()];
      await this.writeJsonAtomic(HIBERNATE_FILE, {
        ...doc,
        pending: false,
        restoredAt: Date.now(),
        entries: [],
        failedEntries: left.length ? left : undefined,
      }, "lastHibernateRaw").catch(() => {});

      const okTotal = restored + alreadyLive;
      notify({
        title: "Session Park",
        body: failed > 0
          ? `已恢复 ${okTotal}/${total} 个 Agent 会话，${failed} 个未能自动拉起（可在标签内按 Ctrl+Cmd+R 手动恢复）`
          : `已全部恢复 ${okTotal} 个 Agent 会话`,
        level: failed > 0 ? "warning" : "success",
        timeout: 4500,
      });
    } finally {
      this.restoring = false;
      setShared(RESTORING_KEY, false);
    }
  }

  handleQuitKeep() {
    this.skipClosePark = true;
    run("app.quit");
  }

  async handleResume() {
    const f = focused();
    if (!f || !f.terminal) {
      notify({ title: "Session Park", body: "请先聚焦一个终端窗格再恢复会话。", level: "info" });
      return;
    }
    const pane = (panes() ?? []).find((p) => p.pane === f.pane);
    const term = (terminals() ?? []).find((t) => t.address === f.terminal);
    const fgName = String(term?.foreground?.name ?? "").toLowerCase();
    if ((pane && isAgentPane(pane)) || (fgName && AGENT_NAMES.has(fgName))) {
      notify({ title: "Session Park", body: "当前窗格里已有 Agent 正在运行，无需重复恢复。", level: "info" });
      return;
    }

    let db = null;
    try {
      db = JSON.parse(await fs.readFile(this.dataPath(PARKED_FILE), "utf8"));
    } catch {}

    const entry =
      (f.pane && db?.byPane?.[f.pane]) ||
      (f.terminal && db?.byTerminal?.[f.terminal]) ||
      (f.tab && db?.byTab?.[f.tab]) ||
      null;

    if (!entry?.resumeCommand) {
      notify({ title: "Session Park", body: "该标签暂无已记录的休眠会话，已打开 Hopback 供选择。", level: "info" });
      run("mod.open", { name: "hopback" });
      return;
    }

    const r = await hcSendClean([f.terminal, entry.resumeCommand]).catch((e) => ({ code: 1, stderr: String(e) }));
    if (r.code === 0) {
      notify({ title: "已恢复会话", body: entry.title || entry.resumeCommand, level: "success", timeout: 3000 });
    } else {
      notify({ title: "恢复失败", body: r.stderr || `hc send 退出码 ${r.code}`, level: "error" });
    }
  }

  async close(_cx) {
    if (checking()) return;
    const plan = decideExitPlan({ mode: "close", parkMode: this.currentMode(), skipClosePark: this.skipClosePark });
    if (!plan.park) return;
    await this.spawnDetachedPark("close", [], plan.action).catch(() => {});
  }

  render() {
    return div().size(0);
  }
}
