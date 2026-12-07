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
  AGENT_NAMES, SESSION_PARK_ENABLED_KEY, cleanTitle, decideQuitAction,
  isAgentPane, isAgentTerminal, isParkEnabled, isShellWrapped,
} from "./core.js";

const DATA_DIR = "data/session-park";
const AUTO_FILE = `${DATA_DIR}/auto-names.json`;
const SNAPSHOT_FILE = `${DATA_DIR}/snapshot.json`;
const PARKED_FILE = `${DATA_DIR}/parked.json`;
const SETTINGS_FILE = `${DATA_DIR}/settings.json`;
const MOD_SCRIPT = "mods/session-park/park.mjs";
const NODE_CANDIDATES = [
  "/opt/homebrew/bin/node",
  "/usr/local/bin/node",
  "node",
];

export default class SessionPark extends View {
  init(_props, cx) {
    this.autoNamed = {};
    this.lastSnapJson = "";
    this.lastAutoRaw = null;
    this.lastSnapRaw = null;
    this.lastSettingsRaw = null;
    this.parkEnabled = true;
    this.skipClosePark = false;
    this.quitting = false;
    this.loaded = false;
    this.syncing = false;

    if (checking()) return;

    cx.spawn(async (cx) => {
      await Promise.all([this.loadAutoNames(), this.loadSettings()]);
      this.loaded = true;
      this.syncAll(cx);
    });

    cx.timer.every(2000, (cx) => {
      if (!this.loaded || this.quitting) return;
      this.syncEnabledFromShared(cx);
      this.syncAll(cx);
    });

    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "quit") await this.handleQuit();
        else if (cmd === "quit-keep") this.handleQuitKeep();
        else if (cmd === "resume") await this.handleResume();
        else if (cmd === "toggle") await this.handleToggle();
        else if (cmd === "test-launch") await this.spawnDetachedPark("test", ["--wait-ms", "500", "--recheck-ms", "100"]);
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
    let fileVal;
    try {
      const raw = await readTextFile(this.dataPath(SETTINGS_FILE));
      if (raw !== null) {
        this.lastSettingsRaw = raw;
        const parsed = JSON.parse(raw);
        if (typeof parsed?.enabled === "boolean") fileVal = parsed.enabled;
      }
    } catch {}
    if (fileVal === undefined) {
      try {
        const ls = localStorage.getItem(SESSION_PARK_ENABLED_KEY);
        if (ls === "false" || ls === "0") fileVal = false;
        else if (ls === "true" || ls === "1") fileVal = true;
      } catch {}
    }
    const sh = shared(SESSION_PARK_ENABLED_KEY);
    this.parkEnabled = isParkEnabled(sh, fileVal);
    if (typeof sh !== "boolean") setShared(SESSION_PARK_ENABLED_KEY, this.parkEnabled);
  }

  async persistEnabled(val) {
    this.parkEnabled = Boolean(val);
    setShared(SESSION_PARK_ENABLED_KEY, this.parkEnabled);
    try { localStorage.setItem(SESSION_PARK_ENABLED_KEY, String(this.parkEnabled)); } catch {}
    await this.writeJsonAtomic(SETTINGS_FILE, { enabled: this.parkEnabled }, "lastSettingsRaw").catch(() => {});
  }

  syncEnabledFromShared(cx) {
    const sh = shared(SESSION_PARK_ENABLED_KEY);
    if (typeof sh === "boolean" && sh !== this.parkEnabled) {
      this.parkEnabled = sh;
      try { localStorage.setItem(SESSION_PARK_ENABLED_KEY, String(sh)); } catch {}
      cx.spawn(async () => { await this.writeJsonAtomic(SETTINGS_FILE, { enabled: sh }, "lastSettingsRaw").catch(() => {}); });
    }
  }

  currentEnabled() {
    return isParkEnabled(shared(SESSION_PARK_ENABLED_KEY), this.parkEnabled);
  }

  async handleToggle() {
    const next = !this.currentEnabled();
    await this.persistEnabled(next);
    notify({
      title: "Session Park",
      body: next ? "已开启：Cmd+Q 退出时将优雅停靠全部本地 Agent" : "已关闭：Cmd+Q 仅关闭窗口，保留后台 Agent 运行",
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
      const title = cleanTitle(rawTitle, p.program?.name, (p.cwd || t.cwd)) || (tb?.name ?? "");
      entries.push({
        address: p.terminal,
        pane: p.pane,
        tab: p.tab,
        tabName: tb?.name ?? "",
        space: sp.id,
        spaceName: sp.name,
        cwd: (p.cwd || t.cwd || sp.folder || ""),
        app: (p.app || t.status?.app || p.program?.key || t.foreground?.name || "agent"),
        fgName: (t.foreground?.name ?? ""),
        title,
        parentPid: (t.pid ?? null),
        fgPid: (t.foreground?.pid ?? null),
        argv: (t.argv ?? []),
        seenAt: Date.now(),
      });
    }
    return { updatedAt: Date.now(), home: appHome(), entries };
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
    if (this.syncing) return;
    this.syncing = true;
    try {
      const titlesChanged = this.syncTitles();
      const snap = this.buildSnapshot();
      const keyJson = JSON.stringify(snap.entries.map((e) => [e.address, e.pane, e.tab, e.cwd, e.app, e.title, e.fgPid]));
      const snapChanged = keyJson !== this.lastSnapJson;
      if (snapChanged) this.lastSnapJson = keyJson;

      if (titlesChanged || snapChanged) {
        cx.spawn(async () => {
          if (titlesChanged) await this.saveAutoNames();
          if (snapChanged) await this.writeJsonAtomic(SNAPSHOT_FILE, snap, "lastSnapRaw").catch(() => {});
        });
      }
    } finally {
      this.syncing = false;
    }
  }

  async spawnDetachedPark(mode, extraArgs = []) {
    const homeDir = appHome();
    const args = [
      `${homeDir}/${MOD_SCRIPT}`,
      "--detach",
      "--mode", mode,
      "--home", homeDir,
      "--snapshot", `${homeDir}/${SNAPSHOT_FILE}`,
      "--parked", `${homeDir}/${PARKED_FILE}`,
      "--log", `${homeDir}/${DATA_DIR}/park.log`,
      ...extraArgs,
    ];
    for (const bin of NODE_CANDIDATES) {
      try {
        const r = await exec(bin, args, { timeout: 3000 });
        if (r.code === 0) return r;
      } catch {}
    }
    return null;
  }

  async handleQuit() {
    if (this.quitting) return;
    this.quitting = true;
    this.skipClosePark = true;
    const dec = decideQuitAction({ mode: "quit", enabled: this.currentEnabled() });
    if (!dec.park) {
      run("app.quit");
      return;
    }
    try {
      this.syncTitles();
      const snap = this.buildSnapshot();
      await this.writeJsonAtomic(AUTO_FILE, this.autoNamed, "lastAutoRaw").catch(() => {});
      await this.writeJsonAtomic(SNAPSHOT_FILE, snap, "lastSnapRaw").catch(() => {});
      await this.spawnDetachedPark("quit").catch(() => {});
    } finally {
      run("app.quit");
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

    const r = await hc(["send", f.terminal, entry.resumeCommand]).catch((e) => ({ code: 1, stderr: String(e) }));
    if (r.code === 0) {
      notify({ title: "已恢复会话", body: entry.title || entry.resumeCommand, level: "success", timeout: 3000 });
    } else {
      notify({ title: "恢复失败", body: r.stderr || `hc send 退出码 ${r.code}`, level: "error" });
    }
  }

  async close(_cx) {
    if (checking()) return;
    const dec = decideQuitAction({ mode: "close", enabled: this.currentEnabled(), skipClosePark: this.skipClosePark });
    if (!dec.park) return;
    await this.spawnDetachedPark("close").catch(() => {});
  }

  render() {
    return div().size(0);
  }
}
