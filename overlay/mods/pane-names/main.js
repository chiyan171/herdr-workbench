// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "pane-names" }, "program_background": true } } }
// Shows the program's icon (the app's program table), the agent's name or the terminal's title,
// the folder and its branch, the zoomed chip and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.
//
// Modified from Herdr's `sheet-pane` mod (version 0.1.19, Apache-2.0): see NOTICE at the repository
// root. Changes, each marked "names:": while shared `names.hidden` is on, the folder and the branch
// are made-up ones, and a terminal's name is its program's (or a made-up one for a pane someone
// named), never the terminal's own title. A mod pane's name stays: it is the file shown, which is
// content. The icons are this mod's own copies of Herdr's `pane` ones. With the prop
// `terminalHistory: true` (the Power Tools layout), plain mouse Back/Forward over a terminal runs
// the Back and Forward commands.

import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, exec, focused, hc, home, layout, machines, notify, openOverlay, panes, props, readTextFile, run, setShared, shared, spaces, terminals, theme, window as app } from "herdr";
import { mkdir, unlink, writeFile } from "fs/promises";
// names: a made-up folder, branch and name while shared `names.hidden` is on.
import { boxText, draftState } from "./agent-draft.js";
import * as alias from "./alias.js";
import { path as aliasPath } from "./alias-path.js";
import { activeHtmlForTab, activeWebUrlForTab, computeRelativePath, extractWebMatchHint, isWebTab } from "./active-page.js";
import { daemonFetch } from "./daemon-fetch.js";
import { findNodeBin, isWinPlatform, psQuote } from "./platform-runtime.js";
import { findToolBin } from "./tool-bin.js";
import { normSlash } from "./paths.js";
import { openExternalTarget } from "./open-external.js";
import {
  buildRestartMenuItems, CONFIRM_TTL_MS, createArmedConfirm, isRestartLockActive, matchesArmedConfirm, REMOTE_CONFIRM_TTL_MS, resolveRestartButtonPresentation,
} from "./restart-ui.js";
import { buildSessionReference, formatHerdrLocation } from "./session-text.js";
import { extractSessionIdFromArgv, resolveLiveSessionId } from "./session-ref.js";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";

const SH_RESTARTING = "session-manager.restarting";
const SH_SESSION_DAEMON = "session-manager.daemon";
const SHELL_KINDS_BY_BIN = {
  zsh: "posix", bash: "posix", sh: "posix", dash: "posix", ash: "posix", ksh: "posix", mksh: "posix", tcsh: "posix", csh: "posix",
  fish: "fish", powershell: "powershell", pwsh: "powershell", cmd: "cmd",
};
const AGENT_BY_BIN = {
  agy: "antigravity", antigravity: "antigravity", "antigravity-cli": "antigravity",
  claude: "claude", "claude-code": "claude", codex: "codex", opencode: "opencode", pi: "pi", gemini: "gemini",
};
function normProcBin(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  return (s.split(/[\\/]/).pop() || "").replace(/^-/, "").replace(/\.(exe|cmd|bat|ps1|com)$/i, "").toLowerCase();
}
const SH_RESTART_REQ = "pane-names.restart-req";
const SH_RESTART_TAKEOVER = "pane-names.restart-takeover";
const SH_COPY_REQ = "pane-names.copy-req";
const SH_QOP = "agent-orchestrator.queue-op";
const SH_QCOUNTS = "agent-orchestrator.queue-counts";
const SH_COMPACT_STATE = "agent-orchestrator.compact-state";
const SH_RESTART_ACK = "agent-orchestrator.restart-ack";
const COMPACT_PRESETS = [
  { id: "default", label: "立即压缩上下文", focus: "", hint: "/compact" },
  {
    id: "code",
    label: "压缩并保留代码改动与验证要点",
    focus: "保留当前代码改动、关键决策、未完成事项与验证结论",
    hint: "代码要点",
  },
  {
    id: "todo",
    label: "压缩并聚焦剩余待办",
    focus: "仅保留目标、当前进展与下一步待办，丢弃已解决的排查细节",
    hint: "剩余待办",
  },
  { id: "queue", label: "完成后自动压缩（入队）", focus: "", forceQueue: true, hint: "队首入队" },
];
const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };

// names: where the layout puts the header, for the side-button target below. Match the first
// visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const c = normSlash(cwd);
  const h = normSlash(home()).replace(/\/+$/, "");
  return c === h ? "~" : c.startsWith(h + "/") ? "~" + c.slice(h.length) : cwd;
}

function programInk(theme, background) {
  const rgb = [1, 3, 5].map(i => parseInt(background.slice(i, i + 2), 16));
  const linear = channel => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = weight => "#" + rgb.map(channel =>
    Math.round(channel + (ink - channel) * weight).toString(16).padStart(2, "0")
  ).join("");
  const foreground = mix(1);
  return {
    ...theme, foreground, muted: foreground, dim: mix(0.78), hover: mix(0.12),
    accent: foreground, working: foreground, blocked: foreground, done: foreground,
  };
}

// names: the Power Tools layout opts its terminal frames into workspace history.
function terminalHistoryTarget(bottom) {
  function press(e, cx) {
    const m = e.modifiers;
    if (m.alt || m.control || m.shift || m.platform || m.function) return;
    cx.stop_propagation();
    run(`back-and-forward.${e.button}`);
  }

  // The header spans its pane's width. Herdr clips this transparent hitbox to
  // the frame, even after a split or resize. It only listens for side presses.
  const target = div().absolute().left_0().right_0().h(65536);
  return (bottom ? target.bottom_0() : target.top_0())
    .on_mouse_down("back", press)
    .on_mouse_down("forward", press);
}

export default class Pane extends View {
  close() {
    if (!checking() && this.overlay) leaveOverlay(this.overlay, shared, setShared);
  }
  init(_props, cx) {
    this.annotatorOpenTabs = new Set();
    this._annBooting = null;
    this._annAutoStarted = false;
    this._sessionDaemon = null;
    this._sessionDaemonBoot = null;
    this.restartingTerminals = new Set();
    this.armedConfirmByTerm = new Map();
    this.retrySpecByTerm = new Map();
    this._restartReqScheduled = false;
    this._copyReqScheduled = false;
    if (props()?.restartMenu || props()?.copyMenu || props()?.compactMenu) {
      this.overlay = props()?.overlay ?? null;
      if (!checking() && this.overlay) enterOverlay(this.overlay, shared, setShared);
      this.menuFocus = cx.focus_handle();
      this.menuFocus.focus();
    }
  }

  _restartLockFile() {
    return `${appHome()}/data/session-manager/restarting.json`;
  }

  _restartScript() {
    return `${appHome()}/mods/session-manager/session-restart.mjs`;
  }

  _sessionDaemonStateFile() {
    return `${appHome()}/data/session-manager/daemon.json`;
  }

  _sessionDaemonScript() {
    return `${appHome()}/mods/session-manager/session-daemon.mjs`;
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
        const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });
        if (!node) return null;
        const dataDir = `${appHome()}/data/session-manager`;
        const sf = this._sessionDaemonStateFile();
        const script = this._sessionDaemonScript();
        await mkdir(dataDir, { recursive: true }).catch(() => {});
        if (isWinPlatform(app()?.platform)) {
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

  async _postSessionDaemon(ep, body, timeoutMs = 45000, cx = null, retry = true) {
    const st = await this._ensureSessionDaemon(cx, !retry);
    if (!st) return null;
    try {
      const r = await daemonFetch(st, ep, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": st.token },
        body: JSON.stringify(body),
      }, this._rpcOpts(cx, timeoutMs));
      const d = await r.json().catch(() => null);
      if (!r.ok || !d || typeof d !== "object") {
        if (retry && (r.status === 401 || r.status >= 500)) {
          this._sessionDaemon = null;
          try { setShared(SH_SESSION_DAEMON, null); } catch {}
          return this._postSessionDaemon(ep, body, timeoutMs, cx, false);
        }
        return null;
      }
      return d;
    } catch {
      if (retry) {
        this._sessionDaemon = null;
        try { setShared(SH_SESSION_DAEMON, null); } catch {}
        return this._postSessionDaemon(ep, body, timeoutMs, cx, false);
      }
      return null;
    }
  }

  _inMemoryRestartPreflight(paneObj, spaceObj, requestedMode, machineConnected) {
    const addr = String(paneObj?.terminal || "").trim();
    if (!addr || !machineConnected) return null;
    if (isRestartLockActive(shared(SH_RESTARTING), addr)) {
      return { ok: true, allowed: false, code: "already-restarting", reason: "该会话正在重启中，请稍候" };
    }
    const term = (terminals() ?? []).find((t) => String(t.address ?? t.id) === addr);
    if (!term || term.state !== "live") return null;
    const shellKind = SHELL_KINDS_BY_BIN[normProcBin(Array.isArray(term.argv) ? term.argv[0] : "")] || "none";
    if (shellKind === "none") return null;

    const fgArgv = Array.isArray(term.foreground?.argv) ? term.foreground.argv : [];
    const fgBin = normProcBin(term.foreground?.name || fgArgv[0] || "");
    const fgPid = term.foreground?.pid || term.pid || null;
    const machine = spaceObj?.machine || (addr.includes("/") ? addr.slice(0, addr.lastIndexOf("/")) : "");
    const cwd = term.foreground?.cwd || paneObj.cwd || term.cwd || spaceObj?.folder || "";
    const isSubshellCmd = Boolean(SHELL_KINDS_BY_BIN[fgBin] && fgArgv.some((a) => /^-[a-z]*c$/i.test(String(a ?? ""))));
    const atShell = Boolean(
      (SHELL_KINDS_BY_BIN[fgBin] && !isSubshellCmd && !term.status)
      || (paneObj?.program?.shell && !paneObj?.status && !term.status),
    );

    if (requestedMode === "shell-reset" || atShell) {
      if (requestedMode === "shell-reset" && !atShell) {
        return { ok: true, allowed: false, code: "shell-busy", reason: `当前前台正在运行 ${fgBin || "程序"}，请先退出后再重置 Shell` };
      }
      return {
        ok: true, allowed: true, code: "ok", tier: "shell", mode: "shell-reset",
        shellKind, shellWrapped: true, address: addr, machine, fgPid, fgName: fgBin,
        needsConfirm: false, confirmReason: "", status: "shell", cwd, fastPreflight: true,
      };
    }

    const agent = AGENT_BY_BIN[fgBin]
      || AGENT_BY_BIN[normProcBin(paneObj?.program?.key)]
      || AGENT_BY_BIN[normProcBin(typeof term.status === "object" ? term.status?.app : "")]
      || AGENT_BY_BIN[normProcBin(term.agent)]
      || "";
    if (!agent) return null;

    const exactSid = extractSessionIdFromArgv(fgArgv)
      || resolveLiveSessionId(term);
    if (!exactSid && requestedMode !== "fresh") return null;

    const stState = typeof term.status === "string" ? term.status : (term.status?.state || paneObj?.status || "");
    const busy = stState === "working" || stState === "running" || stState === "blocked";
    const blocked = stState === "blocked";
    const mode = requestedMode === "fresh" ? "fresh" : "resume";
    const reasons = [];
    if (blocked) reasons.push(mode === "fresh" ? "存在待处理确认 (Needs you)" : "正等待你确认/输入 (Needs you)");
    else if (busy) reasons.push("正在执行任务");
    const confirmReason = reasons.length
      ? (mode === "fresh" ? `全新重启提醒：${reasons.join("、")}，再点确认强制重启` : `${reasons.join("、")}，3 秒内再点确认重启`)
      : "";
    return {
      ok: true, allowed: true, code: "ok", tier: mode === "fresh" ? "fresh" : "A", mode,
      shellKind, shellWrapped: true, address: addr, machine, agent, fgPid, fgName: fgBin, fgArgv,
      status: stState || "idle", sessionId: mode === "fresh" ? "" : exactSid, targetArgv: [],
      busy, blocked, hasDraft: false, needsConfirm: Boolean(busy || blocked), confirmReason,
      abortIfEscalatedFromIdle: !(busy || blocked), cwd, fastPreflight: true,
    };
  }

  // The in-memory preflight cannot see the input box.
  async _askAboutDraft(pre, cx) {
    if (!pre?.allowed || pre.tier === "shell") return pre;
    const why = await draftState(hc, pre.address, (ms) => cx.sleep(ms));
    if (!why) return pre;
    if (why === "draft") {
      const at = { exec, home: home(), appHome: appHome(), platform: app()?.platform };
      const r = await exec(
        (await findNodeBin(at)) || "node",
        [`${appHome()}/mods/session-manager/typed-screen.mjs`, (await findToolBin("hc", at)) || "hc", pre.address],
        { timeout: pre.address.includes("/") ? 12000 : 5000 },
      ).catch(() => null);
      if (r?.code === 0 && boxText(r.stdout) === "") return pre;
    }
    const said = why === "draft" ? "检测到未发送草稿" : "没能读到屏幕，无法确认有没有未发送草稿";
    return { ...pre, hasDraft: why === "draft", needsConfirm: true, confirmReason: pre.confirmReason ? `${said}；${pre.confirmReason}` : `${said}，3 秒内再点确认重启` };
  }

  _setRestartLockMirror(addr, entry) {
    const cur = shared(SH_RESTARTING);
    const now = Date.now();
    const next = {};
    if (cur && typeof cur === "object" && !Array.isArray(cur)) {
      for (const [k, v] of Object.entries(cur)) {
        if (k !== addr && isRestartLockActive(cur, k, now)) next[k] = v;
      }
    }
    if (entry) next[addr] = entry;
    setShared(SH_RESTARTING, next);
  }

  _sendQueueOp(op) {
    const cur = Array.isArray(shared(SH_QOP)) ? shared(SH_QOP) : [];
    setShared(SH_QOP, [...cur, { ...op, seq: Date.now() + Math.random() }]);
  }

  async _runRestartWorker(action, payload, timeoutMs = 45000, cx = null) {
    const daemonRes = await this._postSessionDaemon("/restart", {
      action,
      lockPath: this._restartLockFile(),
      payload: payload ?? {},
    }, timeoutMs, cx);
    if (daemonRes && typeof daemonRes === "object") return daemonRes;
    const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });
    if (!node) return { ok: false, code: "no-node", reason: "未找到 Node.js 运行时" };
    const dataDir = `${appHome()}/data/session-manager`;
    const reqFile = `${dataDir}/.restart-req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`;
    try {
      await mkdir(dataDir, { recursive: true });
      await writeFile(reqFile, JSON.stringify(payload ?? {}), "utf8");
      const r = await exec(node, [this._restartScript(), this._restartLockFile(), action, reqFile], { timeout: timeoutMs })
        .catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
      let parsed = null;
      try { parsed = JSON.parse((r.stdout || "").trim()); } catch {}
      if (parsed && typeof parsed === "object") return parsed;
      return {
        ok: false,
        code: "worker-parse-error",
        reason: (r.stderr || r.stdout || `restart worker exit ${r.code}`).trim().split("\n").pop(),
      };
    } finally {
      await unlink(reqFile).catch(() => {});
    }
  }

  async _acquireQueueHold(addr, token, cx) {
    const hasQueue = Boolean((shared(SH_QCOUNTS)?.[addr]?.count ?? 0) > 0);
    this._sendQueueOp({ kind: "restart-hold", terminal: addr, token, ttlMs: 120000 });
    if (!hasQueue) return { ok: true, code: "no-queue" };
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const ack = shared(SH_RESTART_ACK);
      if (ack && ack.token === token && ack.kind === "hold") {
        return ack;
      }
      await cx.sleep(10);
    }
    this._sendQueueOp({ kind: "restart-release", terminal: addr, token, sameSession: true }); // the hold may still come
    return { ok: false, code: "hold-timeout", reason: "等待 Prompt Queue 暂停落盘确认超时，已中止重启" };
  }

  _releaseQueueHold(addr, token, { sameSession = false, newTerminal = null, reason = "" } = {}) {
    this._setRestartLockMirror(addr, null);
    if (newTerminal && newTerminal !== addr) this._setRestartLockMirror(newTerminal, null);
    this._sendQueueOp({
      kind: "restart-release",
      terminal: addr,
      token,
      sameSession: Boolean(sameSession),
      newTerminal: newTerminal || null,
      reason: reason || "",
    });
  }

  _paneCopyInfo(paneObj, spaceObj) {
    const addr = String(paneObj?.terminal ?? "").trim();
    const term = addr ? (terminals() ?? []).find((t) => String(t.address ?? t.id ?? "") === addr) || null : null;
    const machine = spaceObj?.machine || "";
    const sessionId = resolveLiveSessionId(term);
    const loc = formatHerdrLocation({
      address: addr,
      machine,
      pane: paneObj?.pane || "",
      tab: paneObj?.tab || "",
      space: spaceObj?.id || "",
    });
    const ref = buildSessionReference({
      title: term?.title || paneObj?.title || paneObj?.name || "",
      agent: paneObj?.program?.name || term?.status?.app || "",
      sessionId,
      address: addr,
      machine,
      pane: paneObj?.pane || "",
      tab: paneObj?.tab || "",
      space: spaceObj?.id || "",
      cwd: term?.foreground?.cwd || paneObj?.cwd || term?.cwd || "",
    });
    return { addr, sessionId, loc, ref };
  }

  copyPaneRef(paneObj, spaceObj, mode, cx) {
    const { addr, sessionId, loc, ref } = this._paneCopyInfo(paneObj, spaceObj);
    if (!addr) return;
    if (mode === "session") {
      if (!sessionId) {
        notify({ title: "会话 ID 暂不可用", body: `新会话尚未写入可解析 ID，可直接复制位置 ID (${loc.terminalRef || addr})`, level: "warning", timeout: 2800 });
        return;
      }
      cx.write_to_clipboard(sessionId);
      notify({ title: "已复制会话 ID", body: sessionId, level: "info", timeout: 2200 });
      return;
    }
    if (mode === "location") {
      cx.write_to_clipboard(loc.terminalRef || loc.fullLocation);
      notify({ title: "已复制 Herdr 位置 ID", body: loc.terminalRef || loc.fullLocation, level: "info", timeout: 2200 });
      return;
    }
    if (mode === "full-location") {
      cx.write_to_clipboard(loc.fullLocation);
      notify({ title: "已复制完整位置", body: loc.fullLocation, level: "info", timeout: 2200 });
      return;
    }
    cx.write_to_clipboard(ref);
    notify({ title: "已复制跨会话引用", body: ref, level: "info", timeout: 2200 });
  }

  openCopyMenu(paneObj, spaceObj) {
    if (!paneObj?.terminal) return;
    const info = this._paneCopyInfo(paneObj, spaceObj);
    openOverlay({
      mod: "pane-names",
      kind: "popup",
      width: 268,
      props: {
        copyMenu: {
          terminalRef: info.loc.terminalRef || info.addr,
          fullLocation: info.loc.fullLocation,
          sessionId: info.sessionId,
          ref: info.ref,
        },
      },
    });
  }

  renderCopyMenu(t) {
    const cm = props()?.copyMenu;
    const overlayId = props()?.overlay;
    const items = [
      { label: "复制引用（给 Agent）", hint: cm?.terminalRef || "", value: cm?.ref, title: "已复制跨会话引用" },
      { label: "复制位置 ID", hint: cm?.terminalRef || "", value: cm?.terminalRef, title: "已复制 Herdr 位置 ID" },
      { label: "复制完整位置", hint: "space/tab/pane", value: cm?.fullLocation, title: "已复制完整位置" },
      { label: "复制会话 ID", hint: cm?.sessionId ? cm.sessionId.slice(0, 8) : "未生成", value: cm?.sessionId, title: "已复制会话 ID", missingMsg: `新会话尚未写入可解析 ID，可直接复制位置 ID (${cm?.terminalRef || ""})` },
    ];
    return v_flex()
      .id("pane-copy-menu")
      .track_focus(this.menuFocus)
      .w_full()
      .p(6)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(overlayId);
          cx.stop_propagation();
        }
      })
      .child(div().flex_none().px(8).pt(2).pb(4).text_size(11).text_color(t.dim).child("复制会话标识"))
      .children(items.map((item, i) => h_flex()
        .id(`copy-mi-${i}`)
        .flex_none()
        .h(32)
        .px(8)
        .gap(8)
        .rounded(8)
        .items_center()
        .justify_between()
        .cursor_pointer()
        .text_color(item.value ? t.foreground : t.dim)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          closeOverlay(overlayId);
          if (!item.value) {
            if (item.missingMsg) notify({ title: "会话 ID 暂不可用", body: item.missingMsg, level: "warning", timeout: 2800 });
            return;
          }
          cx.write_to_clipboard(item.value);
          notify({ title: item.title, body: item.value, level: "info", timeout: 2200 });
        })
        .child(svg("mods/file-explorer/copy.svg").size(13).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(item.label))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(item.hint))));
  }

  openCompactMenu(paneObj, spaceObj) {
    const addr = paneObj?.terminal;
    if (!addr) return;
    const rawKey = String(paneObj?.app || paneObj?.program?.key || paneObj?.program?.name || "").trim().toLowerCase();
    const isGemini = rawKey === "gemini" || rawKey === "gemini-cli" || rawKey === "gemini cli";
    const isOpencode = rawKey === "opencode" || rawKey === "open-code" || rawKey === "open code";
    const isCodex = rawKey === "codex" || rawKey === "codex-cli" || rawKey === "codex cli" || rawKey === "openai codex" || rawKey === "openai-codex";
    openOverlay({
      mod: "pane-names",
      kind: "popup",
      width: 304,
      props: {
        compactMenu: {
          pane: paneObj.pane,
          terminal: addr,
          space: spaceObj?.id ?? null,
          agent: paneObj?.program?.key || "",
          status: paneObj?.status || "",
          cmdHint: isGemini ? "/compress" : "/compact",
          supportsFocus: !isGemini && !isOpencode && !isCodex,
        },
      },
    });
  }

  renderCompactMenu(t) {
    const cm = props()?.compactMenu;
    const overlayId = props()?.overlay;
    const choose = (item) => {
      closeOverlay(overlayId);
      this._sendQueueOp({
        kind: "compact",
        terminal: cm?.terminal || "",
        preset: item.id,
        focus: item.focus,
        forceQueue: Boolean(item.forceQueue),
        agent: cm?.agent || "",
        at: Date.now(),
      });
    };
    return v_flex()
      .id("pane-compact-menu")
      .track_focus(this.menuFocus)
      .w_full()
      .p(6)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(overlayId);
          cx.stop_propagation();
        }
      })
      .child(div().flex_none().px(8).pt(2).pb(4).text_size(11).text_color(t.dim).child("压缩上下文预设"))
      .children(COMPACT_PRESETS.map((item, i) => {
        const hint = item.id === "default"
          ? (cm?.cmdHint || item.hint)
          : (item.focus && cm?.supportsFocus === false ? "仅发基础指令" : item.hint);
        return v_flex()
          .flex_none()
          .when(Boolean(item.forceQueue), (el) => el.child(div().mx(6).my(4).h(1).bg(t.border)))
          .child(h_flex()
            .id(`compact-mi-${i}`)
            .flex_none()
            .h(32)
            .px(8)
            .gap(8)
            .rounded(8)
            .items_center()
            .cursor_pointer()
            .text_color(t.foreground)
            .hover((s) => s.bg(t.hover))
            .on_click(() => choose(item))
            .child(svg(item.forceQueue ? "mods/workspace-chrome/clock.svg" : "mods/pane-names/compact.svg").size(13.5).flex_none().text_color(t.muted))
            .child(div().flex_1().min_w(0).truncate().child(item.label))
            .when(Boolean(hint), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(hint))));
      }));
  }

  openRestartMenu(paneObj, spaceObj) {
    const addr = paneObj?.terminal;
    if (!addr) return;
    const term = (terminals() ?? []).find((t) => String(t.address ?? t.id) === addr);
    const isShell = Boolean(paneObj?.program?.shell && !paneObj?.status && (!term?.status));
    openOverlay({
      mod: "pane-names",
      kind: "popup",
      width: 296,
      props: {
        restartMenu: {
          pane: paneObj.pane,
          terminal: addr,
          space: spaceObj?.id ?? null,
          machine: spaceObj?.machine ?? null,
          isShell,
          hasRetry: Boolean(this.retrySpecByTerm.get(addr)),
          isRestarting: this.restartingTerminals.has(addr) || isRestartLockActive(shared(SH_RESTARTING), addr),
        },
      },
    });
  }

  renderRestartMenu(t) {
    const rm = props()?.restartMenu;
    const overlayId = props()?.overlay;
    const items = buildRestartMenuItems({
      isShell: Boolean(rm?.isShell),
      hasRetry: Boolean(rm?.hasRetry),
      isRestarting: Boolean(rm?.isRestarting),
    });
    const choose = (item) => {
      if (item.disabled) return;
      closeOverlay(overlayId);
      setShared(SH_RESTART_REQ, {
        pane: rm.pane,
        terminal: rm.terminal,
        action: item.id,
        at: Date.now(),
      });
    };
    return v_flex()
      .id("pane-restart-menu")
      .track_focus(this.menuFocus)
      .w_full()
      .p(6)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(overlayId);
          cx.stop_propagation();
        }
      })
      .child(div().flex_none().px(8).pt(2).pb(4).text_size(11).text_color(t.dim).child("会话重启选项"))
      .children(items.map((item, i) => v_flex()
        .flex_none()
        .when(Boolean(item.separated), (el) => el.child(div().mx(6).my(4).h(1).bg(t.border)))
        .child(h_flex()
          .id(`restart-mi-${i}`)
          .flex_none()
          .h(32)
          .px(8)
          .gap(8)
          .rounded(8)
          .items_center()
          .text_color(item.disabled ? t.dim : t.foreground)
          .when(!item.disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
          .on_click(() => choose(item))
          .child(svg(item.icon).size(13.5).flex_none().text_color(item.disabled ? t.dim : t.muted))
          .child(div().flex_1().min_w(0).truncate().child(item.label))
          .when(Boolean(item.hint), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(item.hint))))));
  }

  /** The second half of a restart without a shell, run by the new pane's copy: ends the agent and starts it again here. */
  async _takeOverRestart(job, cx) {
    const { addr, token, terminal, pane } = job;
    const agent = job.agent || "Agent";
    let ended = { ok: false, ended: false, reason: "重启未完成" };
    let res = null;
    try {
      ended = await this._runRestartWorker("end-direct", {
        address: addr, agent: job.agent, mode: job.mode, fgArgv: job.fgArgv, expectedFgPid: job.fgPid,
        abortIfEscalatedFromIdle: job.abortIfEscalatedFromIdle,
      }, job.isRemote ? 60000 : 30000, cx);
      if (ended.ok) {
        res = await this._runRestartWorker("retry-launch", {
          address: terminal,
          token: `${token}-compat`,
          machine: job.machine,
          agent: job.agent,
          mode: ended.mode,
          sessionId: ended.sessionId,
          launchArgv: ended.launchArgv,
          cwd: job.cwd,
          oldFgPid: job.fgPid,
        }, job.isRemote ? 65000 : 40000, cx);
      }
      if (ended.ok || ended.ended) {
        if ((panes() ?? []).some((x) => x.pane === job.oldPane)) run("pane.close", { pane: job.oldPane });
        if (job.name) run("pane.rename", { pane, name: job.name });
        if (job.pinned) run("terminal.pin", { terminal, pinned: true });
        const unread = shared("agents.unread") ?? {};
        if (unread[addr]) {
          const { [addr]: _gone, ...rest } = unread;
          setShared("agents.unread", { ...rest, [terminal]: { left: true } });
        }
        if (job.zoomed) run("pane.zoom", { pane });
        run("pane.focus", { pane });
      }
    } finally {
      const up = Boolean(res?.ok && res.verified), fresh = ended.mode === "fresh";
      const reason = up ? "" : (res ?? ended).reason || "重启未完成";
      notify(up
        ? { title: fresh ? "已全新重启会话" : "会话已重启", body: `${agent} 已在原标签页${fresh ? "启动新会话" : "恢复原会话"}`, level: "success", timeout: 2800 }
        : { title: "会话重启未完成", body: reason, level: "warning", timeout: 4800 });
      const untouched = !ended.ok && !ended.ended;
      this._setRestartLockMirror(terminal, null);
      this._releaseQueueHold(addr, token, { sameSession: untouched || (up && !fresh), newTerminal: untouched ? null : terminal, reason });
      await this._runRestartWorker("lock-release", { address: addr, token }, 5000, cx);
      // Last: this copy ends with its pane. Never the only pane left.
      if (untouched && (panes() ?? []).some((x) => x.pane === job.oldPane)) run("pane.close", { pane: job.pane });
    }
  }

  triggerSessionRestart(paneObj, spaceObj, requestedMode, cx) {
    const addr = paneObj?.terminal;
    if (!addr || checking()) return;
    if (this.restartingTerminals.has(addr) || isRestartLockActive(shared(SH_RESTARTING), addr)) {
      notify({ title: "会话重启", body: "该会话正在重启中，请稍候。", level: "info", timeout: 2200 });
      return;
    }

    // Check explicit retry path first
    const savedRetry = this.retrySpecByTerm.get(addr);
    if (requestedMode === "retry" || (requestedMode === "resume" && savedRetry)) {
      if (!savedRetry) return;
      this.runRetryLaunch(paneObj, savedRetry, cx);
      return;
    }

    const machineName = spaceObj?.machine ?? (addr.includes("/") ? addr.split("/")[0] : null);
    const isRemote = Boolean(machineName || addr.includes("/"));
    const machineInfo = machineName ? (machines() ?? []).find((m) => m.name === machineName) : null;
    const machineConnected = !machineName || !machineInfo || machineInfo.layout === "ready";
    const clickAt = Date.now();
    const armedAtClick = this.armedConfirmByTerm.get(addr) ?? null;

    // Acquire immediate local in-flight lock to prevent double-clicks racing through preflight!
    this.restartingTerminals.add(addr);
    cx.notify();

    cx.spawn(async (cx) => {
      const token = `rst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      let heldQueue = false;
      let finalSameSession = false;
      let migratedTerminal = null;
      let releaseReason = "";
      let handedOver = false;
      try {
        // Stage 1: in-memory QuickJS preflight plus one screen read when fresh/shell-reset is confirmed,
        // otherwise warm session-daemon `preflight` (what it would cut short or lose).
        const pre = await this._askAboutDraft(this._inMemoryRestartPreflight(paneObj, spaceObj, requestedMode, machineConnected), cx)
          ?? await this._runRestartWorker("preflight", {
            address: addr,
            machineConnected,
            requestedMode,
            cwd: paneObj.cwd || spaceObj?.folder || "",
          }, isRemote ? 25000 : 10000, cx);

        if (!pre.ok || !pre.allowed) {
          notify({ title: "无法重启会话", body: pre.reason || "当前状态不允许自动重启", level: "warning", timeout: 4200 });
          return;
        }

        // Stage 2: Process-bound inline confirmation for Working / Blocked / Draft / Tier B
        if (pre.needsConfirm) {
          if (!matchesArmedConfirm(armedAtClick, pre, clickAt)) {
            const ttlMs = isRemote ? REMOTE_CONFIRM_TTL_MS : CONFIRM_TTL_MS;
            const arm = createArmedConfirm(pre, Date.now(), ttlMs);
            this.armedConfirmByTerm.set(addr, arm);
            notify({ title: "再点一次确认重启", body: arm.reason, level: "warning", timeout: ttlMs + 200 });
            cx.timer.after(ttlMs + 200, (cx) => {
              if (this.armedConfirmByTerm.get(addr) === arm) {
                this.armedConfirmByTerm.delete(addr);
                cx.notify();
              }
            });
            return;
          }
          this.armedConfirmByTerm.delete(addr);
        } else {
          this.armedConfirmByTerm.delete(addr);
        }

        // Stage 3: Cross-module lock mirror + Prompt Queue restart-hold (with disk persistence verification!)
        this._setRestartLockMirror(addr, { token, mode: pre.mode, startedAt: Date.now(), expiresAt: Date.now() + 120000 });
        const holdAck = await this._acquireQueueHold(addr, token, cx);
        if (!holdAck.ok) {
          this._setRestartLockMirror(addr, null);
          notify({ title: "已中止重启", body: holdAck.reason || "未能锁定 Prompt Queue", level: "warning", timeout: 3800 });
          return;
        }
        heldQueue = true;

        // Stage 4: Execute Shell-Wrapped primary path OR Direct-Exec compatibility path
        if (pre.shellWrapped) {
          const res = await this._runRestartWorker("restart-shell-wrapped", {
            address: addr,
            token,
            mode: pre.mode,
            machine: pre.machine || "",
            agent: pre.agent || "",
            sessionId: pre.sessionId || "",
            fgArgv: pre.fgArgv || [],
            targetArgv: pre.targetArgv || [],
            cwd: pre.cwd || paneObj.cwd || "",
            expectedFgPid: pre.fgPid || null,
            expectedFgName: pre.fgName || "",
            abortIfEscalatedFromIdle: Boolean(pre.abortIfEscalatedFromIdle),
            fastPath: true,
            earlyReturn: true,
            reuseInitialInfo: true,
          }, isRemote ? 90000 : 45000, cx);

          // Safety net: if worker timed out / crashed before its finally block ran, release disk lock so user isn't stuck 120s!
          if (res.code === "worker-parse-error" || res.code === "worker-crash") {
            await this._runRestartWorker("lock-release", { address: addr, token }, 5000, cx).catch(() => {});
          }

          if (res.ok && res.verified) {
            this.retrySpecByTerm.delete(addr);
            finalSameSession = res.mode === "resume" || res.mode === "shell-reset";
            run("pane.focus", { pane: paneObj.pane });
            if (res.mode === "fresh") {
              notify({ title: "已全新重启会话", body: `${pre.agent || "Agent"} 已在原标签页启动新会话（原队列已暂停）`, level: "success", timeout: 3000 });
            } else if (res.mode === "shell-reset") {
              notify({ title: "已重置终端屏幕", body: addr, level: "info", timeout: 1800 });
            } else {
              notify({ title: "会话已原位重启", body: `${pre.agent || "Agent"} 已恢复原会话`, level: "success", timeout: 2400 });
            }
          } else {
            // If aborted BEFORE exit (TOCTOU Idle->Working), original session is intact -> restore queue!
            finalSameSession = Boolean(res.abortedBeforeExit);
            releaseReason = res.reason || "重启未完成";
            if (res.retryAvailable && res.retrySpec) {
              this.retrySpecByTerm.set(addr, res.retrySpec);
            }
            notify({
              title: res.abortedBeforeExit ? "已安全取消重启" : "会话重启未完成",
              body: res.retryAvailable
                ? `${res.reason || "恢复失败"}（可再次点击刷新图标重试恢复）`
                : (res.reason || "请检查终端状态"),
              level: "warning",
              timeout: 4800,
            });
          }
        } else {
          // The terminal is the agent itself, without a shell. Herdr closes its pane as the agent ends, and this copy of the
          // mod with it, so the copy in a new pane beside it does the rest (_takeOverRestart).
          const lockAcq = await this._runRestartWorker("lock-acquire", {
            address: addr, token, mode: pre.mode, machine: pre.machine || "", agent: pre.agent || "",
          }, 8000, cx);
          if (!lockAcq.ok) {
            finalSameSession = true;
            notify({ title: "已中止重启", body: lockAcq.reason || "无法获取重启锁", level: "warning", timeout: 3600 });
            return;
          }
          const beforePanes = new Set((panes() ?? []).map((x) => x.pane));
          run("pane.split", { direction: "right", pane: paneObj.pane });
          let newPane = null;
          for (let i = 0; i < 25; i++) {
            await cx.sleep(80);
            newPane = (panes() ?? []).find((x) => x.tab === paneObj.tab && !beforePanes.has(x.pane) && x.terminal);
            if (newPane) break;
          }
          if (!newPane?.terminal) {
            finalSameSession = true;
            notify({ title: "兼容重启失败", body: "未能创建替代窗格，已保留原会话", level: "error", timeout: 4000 });
            await this._runRestartWorker("lock-release", { address: addr, token }, 5000, cx);
            return;
          }
          this._setRestartLockMirror(newPane.terminal, { token, mode: pre.mode, startedAt: Date.now(), expiresAt: Date.now() + 120000 });
          handedOver = true;
          setShared(SH_RESTART_TAKEOVER, {
            pane: newPane.pane, terminal: newPane.terminal, oldPane: paneObj.pane, addr, token, isRemote,
            agent: pre.agent || "", machine: pre.machine || "", mode: pre.mode, fgArgv: pre.fgArgv || [], fgPid: pre.fgPid || null,
            abortIfEscalatedFromIdle: Boolean(pre.abortIfEscalatedFromIdle),
            cwd: pre.cwd || paneObj.cwd || "",
            name: paneObj.name || "",
            zoomed: Boolean(paneObj.zoomed),
            pinned: Boolean((terminals() ?? []).find((t) => String(t.address ?? t.id) === addr)?.labels?.["herdr.pinned"]),
            at: Date.now(),
          });
        }
      } finally {
        if (handedOver) {
          // The new pane's copy releases the queue and the locks.
        } else if (heldQueue) {
          this._releaseQueueHold(addr, token, {
            sameSession: finalSameSession,
            newTerminal: migratedTerminal,
            reason: releaseReason,
          });
        } else {
          this._setRestartLockMirror(addr, null);
        }
        this.restartingTerminals.delete(addr);
        cx.notify();
      }
    });
  }

  runRetryLaunch(paneObj, retrySpec, cx) {
    const addr = paneObj?.terminal;
    if (!addr || !retrySpec) return;
    this.restartingTerminals.add(addr);
    cx.notify();
    cx.spawn(async (cx) => {
      const token = `retry-${Date.now().toString(36)}`;
      let held = false;
      let okSame = false;
      try {
        this._setRestartLockMirror(addr, { token, mode: retrySpec.mode, startedAt: Date.now(), expiresAt: Date.now() + 90000 });
        const holdAck = await this._acquireQueueHold(addr, token, cx);
        if (!holdAck.ok) {
          notify({ title: "无法重试恢复", body: holdAck.reason || "队列锁定失败", level: "warning", timeout: 3200 });
          return;
        }
        held = true;
        const isRemote = addr.includes("/");
        const res = await this._runRestartWorker("retry-launch", { ...retrySpec, token }, isRemote ? 65000 : 40000, cx);
        if (res.code === "worker-parse-error" || res.code === "worker-crash") {
          await this._runRestartWorker("lock-release", { address: addr, token }, 5000, cx).catch(() => {});
        }
        if (res.ok && res.verified) {
          this.retrySpecByTerm.delete(addr);
          okSame = retrySpec.mode === "resume";
          run("pane.focus", { pane: paneObj.pane });
          notify({ title: "重试恢复成功", body: `${retrySpec.agent || "Agent"} 已重新启动`, level: "success", timeout: 2400 });
        } else {
          notify({ title: "重试恢复失败", body: res.reason || "仍未能确认启动", level: "warning", timeout: 4200 });
        }
      } finally {
        if (held) this._releaseQueueHold(addr, token, { sameSession: okSame });
        else this._setRestartLockMirror(addr, null);
        this.restartingTerminals.delete(addr);
        cx.notify();
      }
    });
  }

  openExternalBrowser(target, cx) {
    if (!target) return;
    const cfg = shared("web.externalBrowser");
    const plat = app()?.platform ?? "macos";
    openExternalTarget(target, { exec, platform: plat, browserCfg: cfg }).then((r) => {
      if (r && r.code !== 0) notify({ title: "外部打开失败", body: r.stderr?.trim() || target, level: "error" });
    }, (e) => notify({ title: "外部打开失败", body: String(e?.message ?? e), level: "error" }));
  }

  _rpcOpts(cx, timeoutMs) {
    return { timeoutMs, sleepFn: cx, exec, home: home(), appHome: appHome(), platform: app()?.platform };
  }

  openInBrowser(html, cx) {
    if (!html?.path) return;
    if (!html.on) {
      this.openExternalBrowser(html.path, cx);
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const st = JSON.parse(await readTextFile(`${appHome()}/data/file-editor-preview/html-daemon.json`));
        const r = await daemonFetch(st, "/browse", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-herdr-token": st.token },
          body: JSON.stringify({ path: html.path, on: html.on }),
        }, this._rpcOpts(cx, 5000));
        const d = await r.json();
        if (!r.ok || !d?.url) throw new Error(d?.error || `HTTP ${r.status}`);
        this.openExternalBrowser(d.url, cx);
      } catch (e) {
        notify({ title: "远端 HTML 外部打开失败", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  cycleWebZoomPreset(cx) {
    const order = ["auto", "zoom-110", "zoom-125"];
    const cur = order.includes(shared("web.viewportPreset")) ? shared("web.viewportPreset") : "auto";
    const next = order[(order.indexOf(cur) + 1) % order.length];
    setShared("web.viewportPreset", next);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const st = await this.ensureAnnotatorDaemon(cx);
        if (!st) return;
        await daemonFetch(st, "/compat", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-annotator-token": st.token },
          body: JSON.stringify({ viewportPreset: next, layoutFix: shared("web.layoutFix") !== false }),
        }, this._rpcOpts(cx, 4000));
      } catch {}
    });
  }

  revealHtmlInFiles(html, tabId) {
    if (!html?.path) return;
    setShared("file-explorer.reveal", { tab: tabId || null, path: html.path, on: html.on ?? null, at: Date.now() });
    run("layout.select", { stack: "panel-body", child: "files" });
    run("layout.show", { id: "panel" });
  }

  revealHtmlInFinder(html) {
    if (!html?.path || html.on) return;
    const plat = app()?.platform || "macos";
    const [command, args] = plat === "windows"
      // Not explorer.exe itself: it ends with 1 also when all went well.
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Start-Process -FilePath 'explorer.exe' -ArgumentList ${psQuote(`/select,"${html.path.replace(/\//g, "\\")}"`)}`]]
      : plat === "linux"
        ? ["xdg-open", [html.path.replace(/\/+$/, "").slice(0, Math.max(1, html.path.replace(/\/+$/, "").lastIndexOf("/"))) || "/"]]
        : ["open", ["-R", html.path]];
    exec(command, args, { timeout: 5000 }).then((r) => {
      if (r.code !== 0) notify({ title: "Reveal in Finder 失败", body: r.stderr?.trim() || `exit ${r.code}`, level: "error" });
    }, (e) => notify({ title: "Reveal in Finder 失败", body: String(e?.message ?? e), level: "error" }));
  }

  copyHtmlPath(html, space, relative, cx) {
    if (!html?.path) return;
    if (!relative) {
      cx.write_to_clipboard(html.path);
      notify({ title: "已复制绝对路径", body: html.path, level: "info", timeout: 2000 });
      return;
    }
    const rel = computeRelativePath(html.path, space?.folder || focused()?.cwd || "");
    if (rel) {
      cx.write_to_clipboard(rel);
      notify({ title: "已复制相对路径", body: rel, level: "info", timeout: 2000 });
    } else {
      cx.write_to_clipboard(html.path);
      notify({ title: "不在当前项目目录，已复制绝对路径", body: html.path, level: "info", timeout: 2200 });
    }
  }

  async ensureAnnotatorDaemon(cx) {
    const sf = `${appHome()}/data/browser-annotator/daemon.json`;
    const check = async () => {
      try {
        const raw = await readTextFile(sf);
        if (!raw) return null;
        const st = JSON.parse(raw);
        if (!st?.port || !st?.token) return null;
        const r = await daemonFetch(st, "/health", { headers: { "x-annotator-token": st.token } }, this._rpcOpts(cx, 3000));
        return r.ok ? st : null;
      } catch { return null; }
    };
    const live = await check();
    if (live) return live;
    if (!this._annBooting) {
      this._annBooting = (async () => {
        const dataRoot = `${appHome()}/data/browser-annotator`;
        const script = `${appHome()}/mods/browser-annotator/annotator-daemon.mjs`;
        const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });
        if (node) {
          if (isWinPlatform(app()?.platform)) {
            await exec(node, [script, sf, dataRoot, "--detach"], { timeout: 5000 }).catch(() => {});
          } else {
            await exec("sh", [
              "-c",
              'mkdir -p "$2"; nohup "$1" "$3" "$4" "$2" </dev/null >/dev/null 2>&1 &',
              "ann", node, dataRoot, script, sf,
            ], { timeout: 5000 }).catch(() => {});
          }
        }
        for (let i = 0; i < 20; i++) {
          const ok = await check();
          if (ok) return ok;
          await cx.sleep(80);
        }
        return null;
      })().finally(() => { this._annBooting = null; });
    }
    return this._annBooting;
  }

  toggleWebAnnotator(tabId, paneHtml, paneWebUrl, paneObj, tabObj, cx) {
    if (!tabId) return;
    const nextOn = !this.annotatorOpenTabs.has(tabId);
    if (nextOn) this.annotatorOpenTabs.add(tabId);
    else this.annotatorOpenTabs.delete(tabId);
    cx.notify();
    const { urlMatch, titleMatch } = extractWebMatchHint(paneHtml, [paneObj], tabObj, paneWebUrl);
    cx.spawn(async (cx) => {
      try {
        const st = await this.ensureAnnotatorDaemon(cx);
        if (!st) throw new Error("annotator-daemon 启动失败");
        const r = await daemonFetch(st, "/visibility", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-annotator-token": st.token },
          body: JSON.stringify({ urlMatch, titleMatch, mode: nextOn ? "expand" : "hide" }),
        }, this._rpcOpts(cx, 5000));
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      } catch (e) {
        if (nextOn) this.annotatorOpenTabs.delete(tabId);
        else this.annotatorOpenTabs.add(tabId);
        cx.notify();
        notify({ title: "切换网页标注失败", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  actionPill(t, id, label, iconPath, active, tip, action) {
    const hasLabel = Boolean(label);
    return h_flex().id(id).h(24).when(hasLabel, (el) => el.px(8).gap(4)).when(!hasLabel, (el) => el.w(24).justify_center()).flex_none().items_center().rounded(6).cursor_pointer()
      .text_size(12).tooltip(tip)
      .when(active, el => el.bg(t.selected).text_color(t.foreground))
      .when(!active, el => el.text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((e, cx) => { cx.stop_propagation(); action(e, cx); })
      .child(svg(iconPath).size(12).flex_none())
      .when(hasLabel, (el) => el.child(label));
  }

  button(t, id, icon, command, args, tip) {
    return div()
      .id(id)
      .p(4)
      .rounded(4)
      .cursor_pointer()
      .text_color(t.dim)
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (typeof command === "function") command(cx);
        else run(command, args);
      })
      .child(svg(`mods/pane-names/${icon}.svg`).size(14));
  }

  render(cx) {
    if (props()?.restartMenu) return this.renderRestartMenu(theme());
    if (props()?.copyMenu) return this.renderCopyMenu(theme());
    if (props()?.compactMenu) return this.renderCompactMenu(theme());
    const pane = props()?.pane;
    // names: the opt-in for the side-button target.
    const terminalHistory = props()?.terminalHistory === true;
    const all = panes();
    const p = all.find(p => p.pane === pane);
    if (!p) return div();
    const space = spaces().find((s) => s.tabs?.some((c) => c.id === p.tab)) ?? null;
    const takeover = shared(SH_RESTART_TAKEOVER);
    if (takeover?.pane === pane && this._tookOver !== takeover.token && !checking()) {
      this._tookOver = takeover.token;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        setShared(SH_RESTART_TAKEOVER, null);
        if (Date.now() - takeover.at < 10000) await this._takeOverRestart(takeover, cx);
      });
    }
    // Consume deferred right-click restart menu command targeted at THIS pane.
    const req = shared(SH_RESTART_REQ);
    if (req && req.pane === pane && !this._restartReqScheduled && !checking()) {
      this._restartReqScheduled = true;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        this._restartReqScheduled = false;
        const latest = shared(SH_RESTART_REQ);
        if (!latest || latest.pane !== pane) return;
        setShared(SH_RESTART_REQ, null);
        if (Date.now() - (latest.at || 0) < 10000) {
          this.triggerSessionRestart(p, space, latest.action, cx);
        }
      });
    }
    // Consume deferred right-click copy command after the popup overlay finishes closing.
    const copyReq = shared(SH_COPY_REQ);
    const copyMatches = Boolean(copyReq && (copyReq.pane === pane || (copyReq.terminal && copyReq.terminal === p.terminal)));
    if (copyMatches && !this._copyReqScheduled && !checking()) {
      this._copyReqScheduled = true;
      cx.spawn(async (cx) => {
        await cx.sleep(40);
        this._copyReqScheduled = false;
        const latest = shared(SH_COPY_REQ);
        if (!latest || (latest.pane !== pane && !(latest.terminal && latest.terminal === p.terminal))) return;
        setShared(SH_COPY_REQ, null);
        if (Date.now() - (latest.at || 0) < 5000) {
          const tuiSel = shared("menu-names.tui-sel");
          if (tuiSel && tuiSel.terminal === latest.terminal && !tuiSel.pending && tuiSel.text && Date.now() - (tuiSel.at || 0) < 5000) {
            cx.write_to_clipboard(tuiSel.text);
            setShared("menu-names.tui-sel", null);
            return;
          }
          run("pane.focus", { pane });
          await cx.sleep(60);
          run("terminal.copy", {});
          if (latest.isAgent && latest.terminal) {
            run("terminal.send_key", { terminal: latest.terminal, keys: "ctrl-shift-c" });
          }
        }
      });
    }
    const base = theme();
    const background = p.program_background;
    const t = background ? programInk(base, background) : base;
    // A program that sets no title leaves the terminal's address ("t16"): that isn't a name.
    const title = p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
    const real = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || title || p.program?.name || "terminal";
    // names: never the terminal's own title while hidden; a mod pane's name stays.
    const hidden = shared("names.hidden") === true;
    const name = !hidden || !p.terminal ? real : p.name ? alias.label(p.name, p.program?.name) : p.program?.name || "terminal";
    const tabObj = space?.tabs?.find((c) => c.id === p.tab) ?? null;
    const where = hidden ? aliasPath(p.cwd, home(), space?.name) : folder(p.cwd);
    const branch = hidden ? alias.branch(p.branch) : p.branch;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    const pic = icon(p.program, 14, p.focused ? t.foreground : t.dim);
    const st = p.status;
    const fileTabs = shared("herdr.fileTabs");
    const webTabs = shared("herdr.webTabs");
    const paneHtml = !p.mod ? activeHtmlForTab(fileTabs, p.tab) : null;
    const paneWebUrl = !p.mod && !paneHtml ? activeWebUrlForTab(webTabs, p.tab, [p], tabObj) : null;
    const isWeb = !p.mod && (Boolean(paneHtml) || Boolean(paneWebUrl) || isWebTab(p.tab, [p], fileTabs, tabObj, webTabs));
    if (isWeb && !this._annAutoStarted && !checking()) {
      this._annAutoStarted = true;
      cx.spawn(async (cx) => { await cx.sleep(0); await this.ensureAnnotatorDaemon(cx); });
    }
    const annOn = isWeb && this.annotatorOpenTabs.has(p.tab);
    const narrow = Boolean(this._narrow);
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .min_w(0)
      .min_h(0)
      .overflow_hidden()
      .px(narrow ? 8 : 12)
      .gap(narrow ? 4 : 8)
      .items_center()
      .on_size_change(({ width }, cx) => {
        const next = width > 0 && width < 440;
        if (this._narrow !== next) { this._narrow = next; cx.notify(); }
      })
      .when(!background, el => el.bg(t.background))
      .text_size(13)
      .on_click(() => run("pane.focus", { pane }))
      // names: mod panes keep their own side-button handlers.
      .when(Boolean(p.terminal) && terminalHistory, el => el.relative().child(terminalHistoryTarget(bottom)))
      .when(Boolean(pic), (el) => el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic)))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(p.focused ? t.foreground : t.muted).child(name))
      .when(p.zoomed, el => el.child(h_flex().id(`ph-zoomed-${pane}`).flex_none().h(20).px(8).gap(6).items_center().rounded(6)
        .bg(tint(t.accent, "24")).text_size(11).font_medium().text_color(t.accent).cursor_pointer()
        .hover(s => s.bg(tint(t.accent, "38"))).tooltip("Show all panes")
        .on_click((_e, cx) => { cx.stop_propagation(); run("pane.zoom", { pane }); })
        .child(svg("mods/pane-names/unzoom.svg").size(12))
        .child(`Zoomed · ${all.filter(o => o.tab === p.tab).length} panes`)))
      // names: `where` and `branch` are made up while hidden.
      .child(div().flex_1().truncate().text_color(t.dim).child(branch ? `${where} · ${branch}` : where))
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(20).flex().items_center().rounded(6).bg(tint(t.blocked, "26")).text_size(11).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(h_flex().flex_none().h(20).px(6).gap(4).items_center().rounded(6).bg(tint(t.done, "18")).text_size(10).font_medium().text_color(t.done).child(div().size(6).rounded_full().bg(t.done)).when(!narrow, b => b.child("Done"))))
      .when(Boolean(paneHtml), el => el
        .child(this.actionPill(t, `reveal-active-html-${pane}`, "定位", "mods/file-explorer/reveal.svg", false,
          `在 Files 侧边栏中定位 ${paneHtml.path.split("/").pop()}`, () => this.revealHtmlInFiles(paneHtml, p.tab)))
        .when(!paneHtml.on, x => x.child(this.actionPill(t, `reveal-html-finder-${pane}`, isWinPlatform(app()?.platform) ? "资源管理器" : "Finder", "mods/file-explorer/open.svg", false,
          `${isWinPlatform(app()?.platform) ? "在资源管理器中显示" : "Reveal in Finder"}: ${paneHtml.path.split("/").pop()}`, () => this.revealHtmlInFinder(paneHtml))))
        .child(this.actionPill(t, `copy-html-abs-${pane}`, "绝对路径", "mods/files/file.svg", false,
          `复制绝对路径: ${paneHtml.path}`, (_e, cx) => this.copyHtmlPath(paneHtml, space, false, cx)))
        .child(this.actionPill(t, `copy-html-rel-${pane}`, "相对路径", "mods/files/file.svg", false,
          "复制相对路径", (_e, cx) => this.copyHtmlPath(paneHtml, space, true, cx)))
        .child(this.actionPill(t, `open-external-browser-${pane}`, "外部打开", "mods/file-explorer/open.svg", false,
          `用外部默认浏览器打开 ${paneHtml.path.split("/").pop()}`, (_e, cx) => this.openInBrowser(paneHtml, cx))))
      .when(!paneHtml && Boolean(paneWebUrl), el => el
        .child(this.actionPill(t, `open-external-web-${pane}`, "外部打开", "mods/file-explorer/open.svg", false,
          `用${(shared("web.externalBrowser")?.name) || "系统默认浏览器"}打开 ${paneWebUrl}`, (_e, cx) => this.openExternalBrowser(paneWebUrl, cx))))
      .when(isWeb, el => {
        const zPreset = shared("web.viewportPreset") || "auto";
        const zLabel = zPreset === "zoom-110" ? "110%" : zPreset === "zoom-125" ? "125%" : "100%";
        return el
          .child(this.actionPill(t, `web-zoom-preset-${pane}`, zLabel, "mods/pane-names/zoom.svg", zPreset !== "auto",
            "切换内置网页清晰度缩放（100% → 110% → 125%，即时生效）", (_e, cx) => this.cycleWebZoomPreset(cx)))
          .child(this.actionPill(t, `toggle-web-annotator-${pane}`, annOn ? "标注中" : "标注", "mods/browser-annotator/browser.svg", annOn,
            annOn ? "关闭当前页标注面板" : "打开当前页元素与截图标注", (_e, cx) => this.toggleWebAnnotator(p.tab, paneHtml, paneWebUrl, p, tabObj, cx)));
      })
      .when(Boolean(p.terminal) && !p.mod && !isWeb, el => {
        const qInfo = shared("agent-orchestrator.queue-counts")?.[p.terminal];
        const qCount = qInfo?.count ?? 0;
        const isAgentPane = Boolean((p.program?.agent || st) && !p.program?.shell);
        const compactState = shared(SH_COMPACT_STATE)?.[p.terminal]?.status || "";
        const shortcutHint = isWinPlatform(app()?.platform) ? "Alt+Shift+C" : "⌘⌥K";
        const compactTip = compactState === "sending"
          ? "正在压缩上下文…"
          : compactState === "queued"
            ? "已排入队首，本轮结束后自动压缩 · 右键更多选项"
            : st === "blocked"
              ? "当前等待审批/输入，请处理后再压缩"
              : st === "working"
                ? "运行中：左键插入队首（本轮结束后自动压缩）· 右键更多选项"
                : `一键压缩上下文 (${shortcutHint}) · 右键更多压缩预设`;
        const isRestarting = this.restartingTerminals.has(p.terminal) || isRestartLockActive(shared(SH_RESTARTING), p.terminal);
        const armed = this.armedConfirmByTerm.get(p.terminal) ?? null;
        const retrySpec = this.retrySpecByTerm.get(p.terminal) ?? null;
        const rp = resolveRestartButtonPresentation({ isRestarting, armed, retrySpec, status: st, now: Date.now() });
        const rstColor = rp.state === "restarting"
          ? t.accent
          : (rp.state === "armed" || rp.state === "retry")
            ? t.blocked
            : t.dim;
        return el
          .child(this.actionPill(t, `ph-queue-${pane}`, qCount > 0 ? (narrow ? `${qCount}` : `Queue · ${qCount}`) : (narrow ? "" : "Queue"), "mods/workspace-chrome/clock.svg", qCount > 0,
            "Prompt Queue：为此终端排队指令，idle/done 稳定后自动发送",
            () => setShared("agent-orchestrator.open", { mode: "queue", terminal: p.terminal, space: space?.id, folder: p.cwd, on: space?.machine ?? null, at: Date.now() })))
          .child(this.actionPill(t, `ph-handoff-${pane}`, narrow ? "" : "Handoff", "mods/pane-names/split-right.svg", false,
            "一键打包终端输出与 Git 摘要交接给其他 Agent",
            () => setShared("agent-orchestrator.open", { mode: "handoff", terminal: p.terminal, space: space?.id, folder: p.cwd, on: space?.machine ?? null, at: Date.now() })))
          .when(isAgentPane, (x) => x.child(h_flex()
            .id(`ph-compact-${pane}`)
            .w(24)
            .h(24)
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(6)
            .cursor_pointer()
            .text_color(compactState === "sending" || compactState === "queued" ? t.accent : t.dim)
            .when(compactState === "queued", (b) => b.bg(tint(t.accent, "18")))
            .when(st === "blocked" && compactState !== "sending" && compactState !== "queued", (b) => b.opacity(0.45))
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(compactTip)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openCompactMenu(p, space); })
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this._sendQueueOp({
                kind: "compact",
                terminal: p.terminal,
                preset: "default",
                agent: p.program?.key || "",
                at: Date.now(),
              });
            })
            .child(compactState === "sending"
              ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.accent).spin(900)
              : svg("mods/pane-names/compact.svg").size(13.5).flex_none())))
          .child(h_flex()
            .id(`ph-copy-${pane}`)
            .w(24)
            .h(24)
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(6)
            .cursor_pointer()
            .text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(`左键复制跨会话引用（给 Agent） · 右键更多（位置 ID ${p.terminal} / 会话 ID）`)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openCopyMenu(p, space); })
            .on_click((_e, cx) => { cx.stop_propagation(); this.copyPaneRef(p, space, "ref", cx); })
            .child(svg("mods/file-explorer/copy.svg").size(13).flex_none()))
          .child(h_flex()
            .id(`ph-restart-${pane}`)
            .when(rp.state === "armed" || rp.state === "retry", (b) => b.px(8).gap(4))
            .when(rp.state !== "armed" && rp.state !== "retry", (b) => b.w(24))
            .h(24)
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(6)
            .cursor_pointer()
            .text_color(rstColor)
            .when(rp.state === "armed" || rp.state === "retry", (b) => b.bg(tint(t.blocked, "22")).hover((s) => s.bg(tint(t.blocked, "34"))))
            .when(rp.state !== "armed" && rp.state !== "retry", (b) => b.hover((s) => s.bg(t.hover).text_color(t.foreground)))
            .tooltip(rp.tip)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openRestartMenu(p, space); })
            .on_click((_e, cx) => { cx.stop_propagation(); this.triggerSessionRestart(p, space, "resume", cx); })
            .child(svg("mods/pane-names/restart.svg").size(14).flex_none().when(isRestarting, (s) => s.spin(900)))
            .when(rp.state === "armed", (b) => b.child(div().text_size(11).font_semibold().child("再点确认")))
            .when(rp.state === "retry", (b) => b.child(div().text_size(11).font_semibold().child("重试恢复"))))
          .child(div().w(1).h(16).mx(2).flex_none().bg(t.border));
      })
      .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }, "向右分屏"))
      .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }, "向下分屏"))
      .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }, p.zoomed ? "退出全屏" : "放大当前窗格"))
      .child(this.button(t, `ph-x-${pane}`, "close", () => setShared("tabs-names.safeClose", { kind: "pane", paneId: pane, at: Date.now() }), null, "关闭窗格"));
  }
}
