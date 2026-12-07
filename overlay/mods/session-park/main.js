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
  checking, nextCommand, notify,
} from "herdr";
import * as fs from "fs/promises";

const DATA_DIR = "data/session-park";
const AUTO_FILE = `${DATA_DIR}/auto-names.json`;
const SNAPSHOT_FILE = `${DATA_DIR}/snapshot.json`;
const PARKED_FILE = `${DATA_DIR}/parked.json`;
const MOD_SCRIPT = "mods/session-park/park.mjs";
const NODE_CANDIDATES = [
  "/opt/homebrew/bin/node",
  "/usr/local/bin/node",
  "node",
];

const SHELL_NAMES = new Set(["zsh", "bash", "fish", "sh", "nu", "tcsh", "dash", "ksh", "csh"]);
const AGENT_NAMES = new Set(["agy", "antigravity", "claude", "codex", "opencode", "pi", "gemini", "cursor", "agent", "kimi", "kiro-cli", "goose", "grok", "crush", "vibe"]);
const GENERIC_TITLES = new Set([
  "", "~", "terminal", "shell", "zsh", "bash", "fish", "sh",
  "agy", "antigravity", "antigravity cli",
  "claude", "claude code", "codex", "openai codex",
  "opencode", "pi", "gemini", "gemini cli", "cursor", "agent",
]);

function cleanTitle(raw, progName, cwd) {
  let s = String(raw ?? "").trim();
  if (!s) return null;
  s = s.replace(/^[\u2800-\u28ff\u25cc\u25cb\u25cf\u2713\u2714\u26a0\s]+/, "");
  s = s.replace(/^(?:π\s*-\s*|OC\s*\|\s*|✳\s*)/, "").trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (GENERIC_TITLES.has(low)) return null;
  if (progName && low === String(progName).toLowerCase()) return null;
  if (/^(?:~|\/|[A-Za-z]:\\)/.test(s)) return null;
  if (/^[^\s@]+@[^\s:]+(?::.*)?$/.test(s)) return null;
  if (/^(?:[a-z0-9_-]+\/)?t[0-9a-z]{1,4}$/i.test(s)) return null;
  if (/^\d+$/.test(s)) return null;
  if (cwd) {
    const base = cwd.replace(/\/+$/, "").split("/").pop();
    if (base && low === base.toLowerCase()) return null;
  }
  return s.length > 64 ? s.slice(0, 63) + "…" : s;
}

function isAgentPane(p) {
  if (!p || !p.terminal || p.mod) return false;
  if (p.program?.shell) return false;
  if (p.status) return true;
  if (p.program?.agent) return true;
  const key = String(p.program?.key ?? "").toLowerCase();
  return AGENT_NAMES.has(key);
}

function isShellWrapped(term) {
  if (!term || term.state !== "live") return false;
  const argv0 = String((term.argv ?? [])[0] ?? "");
  const base0 = argv0.split("/").pop().replace(/^-/, "").toLowerCase();
  if (SHELL_NAMES.has(base0)) return true;
  const fgPid = term.foreground?.pid;
  const pPid = term.pid;
  return Boolean(fgPid && pPid && fgPid !== pPid);
}

function isAgentTerminal(term, pane) {
  if (!term || term.state !== "live") return false;
  const fgName = String(term.foreground?.name ?? "").toLowerCase();
  if (fgName && SHELL_NAMES.has(fgName)) return false;
  if (fgName && AGENT_NAMES.has(fgName)) return true;
  if (term.status && !term.program?.shell) return true;
  if (pane && isAgentPane(pane)) return true;
  return false;
}

export default class SessionPark extends View {
  init(_props, cx) {
    this.autoNamed = {};
    this.lastSnapJson = "";
    this.skipClosePark = false;
    this.quitting = false;
    this.loaded = false;
    this.syncing = false;

    if (checking()) return;

    cx.spawn(async (cx) => {
      await this.loadAutoNames();
      this.loaded = true;
      this.syncAll(cx);
    });

    cx.timer.every(2000, (cx) => {
      if (!this.loaded || this.quitting) return;
      this.syncAll(cx);
    });

    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "quit") await this.handleQuit();
        else if (cmd === "quit-keep") this.handleQuitKeep();
        else if (cmd === "resume") await this.handleResume();
        else if (cmd === "test-launch") await this.spawnDetachedPark("test", ["--wait-ms", "500", "--recheck-ms", "100"]);
      }
    });
  }

  dataPath(rel) {
    return `${appHome()}/${rel}`;
  }

  async loadAutoNames() {
    try {
      const raw = await fs.readFile(this.dataPath(AUTO_FILE), "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") this.autoNamed = parsed;
    } catch {
      try {
        const cached = localStorage.getItem("session-park.autoNamed");
        if (cached) this.autoNamed = JSON.parse(cached) || {};
      } catch {}
    }
  }

  async saveAutoNames() {
    try {
      localStorage.setItem("session-park.autoNamed", JSON.stringify(this.autoNamed));
    } catch {}
    try {
      await fs.mkdir(this.dataPath(DATA_DIR), { recursive: true });
      await fs.writeFile(this.dataPath(AUTO_FILE), JSON.stringify(this.autoNamed, null, 2) + "\n", "utf8");
    } catch {}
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
          if (snapChanged) {
            try {
              await fs.mkdir(this.dataPath(DATA_DIR), { recursive: true });
              await fs.writeFile(this.dataPath(SNAPSHOT_FILE), JSON.stringify(snap, null, 2) + "\n", "utf8");
            } catch {}
          }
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
    try {
      this.syncTitles();
      const snap = this.buildSnapshot();
      await fs.mkdir(this.dataPath(DATA_DIR), { recursive: true });
      await fs.writeFile(this.dataPath(AUTO_FILE), JSON.stringify(this.autoNamed, null, 2) + "\n", "utf8").catch(() => {});
      await fs.writeFile(this.dataPath(SNAPSHOT_FILE), JSON.stringify(snap, null, 2) + "\n", "utf8");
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
    if (checking() || this.skipClosePark) return;
    await this.spawnDetachedPark("close").catch(() => {});
  }

  render() {
    return div().size(0);
  }
}
