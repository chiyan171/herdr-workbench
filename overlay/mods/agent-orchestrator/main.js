// Agent Orchestrator: single-controller headless daemon (size: 0px) + 6 Zero-CLS dialogs:
//   - profiles:        Agent Launch Profiles (CRUD + 1-click launch)
//   - queue:           Per-terminal safe FIFO Prompt Queue (drains ONLY on settled idle/done)
//   - handoff:         1-RTT context packer & cross-Agent Handoff
//   - worktree-create: One-click isolated Worktree Space (+ PR/MR + setup command + Agent Launch Profile)
//   - worktree-runs:   How far the new Worktrees are, and what to do about one that is stuck (worktree-runs.js)
//   - worktree-close:  Safe Worktree cleanup dialog (lists what is lost; dirty/locked/unmerged protection)

import { View, div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, Textarea, TextareaState } from "gpui-base";
import {
  appHome, checking, closeOverlay, exec, focused, hc, home, keys, machines, nextCommand, notify,
  openOverlay, panes, props, run, setShared, shared, spaces, terminals, theme, window as app, writeTextFile,
} from "herdr";
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import { boxText, draftState } from "./agent-draft.js";
import { fileExists, findNodeBin, findToolBin, isWinPlatform, normSlash, pathBase } from "./platform-runtime.js";
import {
  buildLaunchArgv, deleteProfile, formatEnvText, isWholeProfilesStore, joinArgs, loadProfilesStore,
  parseEnvText, putBackProfile, resolvePickerProfiles, resolveTargetPlatform, splitArgs, upsertProfile,
} from "./profiles-core.js";
import {
  GONE_KEEP_DAYS, LIMIT_GRACE_MS, beforeRemoval, canDrainTerminal, claimItem, claimNextItem, clearQueue, createQueueStore, editItem, enqueueItem, enqueueItemFront,
  extractTerminalStatus, finishInFlight, hasActiveRestartLock, hasQueuedCompact, holdQueueForRestart,
  isLockActive, isWholeQueueStore, isReadyFor, limitReset, moveItem, moveQueue, normalizeQueueStore, observeTerminalStatus,
  putBackItems, queueCountsMap, releaseQueueRestartHold, removeItem, requeueInFlight, resolveHandoffDestination, sentOf, setPaused, setWait,
  stopAtLimit, trackGoneTerminals,
} from "./queue-core.js";
import {
  SH_COMPACT_STATE, compactOutcome, decideCompactAction, detectTerminalAgent, findCompactPreset,
  isAgentTerminal, isCompactCommandText,
} from "./compact-core.js";
import { bindEscape, formSaved, keepDraft, leaveForm, leaveKey, leaveQuestion, openKept } from "./leave-guard.js";
import { buildHandoffGitScript, packHandoffPrompt, parseHandoffGitOutput } from "./handoff-core.js";
import {
  branchEnds, buildPrRefspec, buildWorktreeInspectScript, computeWorktreePath,
  evaluateWorktreeCleanup, mainCheckout, parseWorktreeInspectOutput, slugifyBranch,
} from "./worktree-core.js";
import { sendToAgent } from "./send-to-agent.js";
import { snapshot } from "./snapshot.js";
import { limitKind, readLimits } from "./usage-limit.js";
import { SH_WORKTREES, STEPS, WorktreeRuns, isWholeWorktreeStore, parseWorktrees, setupKey } from "./worktree-runs.js";
import { openTurns, TurnWatch } from "./turn-watch.js";
import { losesMore, lossCount, lossList, worktreeLoss } from "./worktree-loss.js";
import { scrollLane } from "./scroll-lane.js";

const MOD = "agent-orchestrator";
const SH_OPEN = `${MOD}.open`;
const SH_PROFILES = `${MOD}.profiles`;
const SH_QCOUNTS = `${MOD}.queue-counts`;
const SH_QSTATE = `${MOD}.queues-state`;
const SH_QOP = `${MOD}.queue-op`;
const SH_RESTART_ACK = `${MOD}.restart-ack`;
const SH_RESTARTING = "session-manager.restarting";
const SH_FILES = `${MOD}.files`; // what is wrong with profiles.json and queues.json, for the dialogs
const SH_DGEN = `${MOD}.dialog-gen`;
const SH_DRAFTS = `${MOD}.drafts`; // Launch Profile forms that were closed unsaved (leave-guard.js)
const SH_TYPED = `${MOD}.typed`; // the queue text and the handoff note of the last dialog, not sent yet

const dataDir = () => `${appHome()}/data/${MOD}`;
const profilesFile = () => `${dataDir()}/profiles.json`;
const queuesFile = () => `${dataDir()}/queues.json`;
const worktreesFile = () => `${dataDir()}/worktrees.json`;

/** A saved file's text, null when there is none yet. One that can't be used is no empty one: it is moved to `aside`, so that no save replaces it. */
async function readStore(file, isWhole) {
  if (!await fileExists(file)) return { text: null };
  let text = null;
  try {
    text = await readFile(file, "utf8");
    if (isWhole(JSON.parse(text))) return { text };
  } catch {}
  const aside = `${file}.damaged-${Date.now()}`;
  await writeFile(aside, await readFile(file));
  await unlink(file);
  return { text, aside };
}

/** What goes for good with a worktree, and with its branch: `branchCommits` are those that no other branch, tag or remote has. */
async function cleanupLoss({ top, branch, headOid }, on) {
  const loss = { ...await worktreeLoss(top, on), branchCommits: [] };
  if (!branch || !headOid) return loss;
  const r = await exec("git", ["log", "--no-show-signature", "--format=%h %s", `refs/heads/${branch}`, "--not", `--exclude=${branch}`, "--branches", "--tags", "--remotes", "--"], { cwd: top, on, timeout: 30000 });
  if (r.code !== 0) throw new Error(`无法检查分支 ${branch} 的提交：${(r.stderr || r.stdout || "git log failed").trim()}`);
  loss.branchCommits = r.stdout.split("\n").filter(Boolean);
  return loss;
}

const LIMIT_EVERY_MS = 300000; // the reset can move
const AGENT = { claude: "Claude", codex: "Codex" };

/** "15:00", or "12月27日 11:00" on another day. */
function clock(ms) {
  const d = new Date(ms), hm = [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

const waitsIn = (entry) => entry.items.filter((x) => x.wait).map((x) => x.wait);

const MANY = 4; // agents that get the same task at once

const btn = (id, label, t, action, { enabled = true, accent = false, danger = false } = {}) =>
  h_flex().id(id).flex_none().h(26).px(10).items_center().rounded(6).text_size(11.5)
    .text_color(!enabled ? t.dim : accent ? t.solid_foreground : danger ? t.ansi1 : t.foreground)
    .when(enabled && accent, (e) => e.bg(t.solid).font_medium().cursor_pointer().on_click(action))
    .when(enabled && !accent, (e) => e.bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(action))
    .when(!enabled, (e) => e.bg(t.raised).border_1().border_color(t.border).opacity(0.65))
    .child(label);

const pill = (id, label, t, active, action) =>
  h_flex().id(id).flex_none().h(22).px(8).gap(5).items_center().rounded(5).text_size(11).cursor_pointer()
    .bg(active ? t.selected : t.raised)
    .text_color(active ? t.foreground : t.muted)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click(action)
    .child(label);

/** The frame around a field takes the click its padding would swallow. `e`: the element that has the padding, or is around it. */
const frame = (e, id, state) => e.id(id).on_click(() => state.focus());

function activeContext() {
  const sp = (spaces() ?? []).find((s) => s.active) ?? null;
  const tab = sp?.tabs?.find((tb) => tb.active) ?? null;
  const foc = focused() ?? {};
  const allPanes = panes() ?? [];
  const liveTerms = (terminals() ?? []).filter((t) => t && t.state !== "exited" && t.state !== "finished");
  const spaceTabIds = sp ? new Set((sp.tabs ?? []).map((tb) => tb.id)) : null;
  const focAddr = String(
    foc.shown
    || foc.terminal
    || allPanes.find((p) => foc.pane && p.pane === foc.pane && p.terminal)?.terminal
    || allPanes.find((p) => tab && p.tab === tab.id && p.terminal)?.terminal
    || (spaceTabIds ? allPanes.find((p) => spaceTabIds.has(p.tab) && p.terminal)?.terminal : "")
    || "",
  ).trim();
  const curTerm = (focAddr
    ? (liveTerms.find((t) => String(t.address ?? t.id ?? "") === focAddr) ?? { address: focAddr, id: focAddr })
    : null)
    ?? liveTerms[0]
    ?? null;
  return {
    space: sp,
    tab,
    folder: sp?.folder || foc.cwd || home(),
    on: sp?.machine ?? null,
    terminal: curTerm,
    liveTerms,
  };
}

/** Where a terminal itself is, whatever space is on the screen. */
function terminalPlace(addr) {
  const pane = (panes() ?? []).find((p) => p.terminal === addr);
  const term = (terminals() ?? []).find((t) => String(t?.address ?? t?.id ?? "") === addr);
  const slash = addr.lastIndexOf("/"), on = slash < 0 ? null : addr.slice(0, slash);
  const there = (spaces() ?? []).filter((s) => (s.machine ?? null) === on);
  const space = there.find((s) => pane && (s.tabs ?? []).some((tb) => tb.id === pane.tab)) ?? there.find((s) => s.active) ?? there[0];
  return { space: space?.id, folder: term?.foreground?.cwd || pane?.cwd || term?.cwd || "", on };
}

function dialogSize(mode) {
  if (mode === "profiles") return { width: 640, height: 470 };
  if (mode === "queue") return { width: 580, height: 470 };
  if (mode === "handoff") return { width: 620, height: 510 };
  if (mode === "worktree-create") return { width: 560, height: 580 };
  if (mode === "worktree-runs") return { width: 640, height: 440 };
  if (mode === "worktree-close") return { width: 520, height: 420 };
  return { width: 560, height: 440 };
}

// herdr-core `terminal.send` takes a ~3s quiet pause and ~6.5s post-Enter status confirmation, plus remote SSH RTT, and
// waits for text the person starts meanwhile. 60s after their last key it types behind that text and sends both
// (`draft_wait`). A send that is cut off before then is dropped by the core.
const HC_SEND_TIMEOUT_MS = 55000;
const LATER = { draft: "发出或清空后会自动投递", unread: "读到后会自动投递", away: "Agent 就绪后会自动投递" };

/** What keeps a text out of the agent's box now: { why, said }, or null. The grey text an agent puts into an empty box itself is no draft. */
async function inTheWay(addr, cx) {
  const why = await draftState(hc, addr, (ms) => cx.sleep(ms), boxText);
  if (!why) return null;
  if (why === "unread") return { why, said: "没能读到它的屏幕" };
  const at = { exec, home: home(), appHome: appHome(), platform: app()?.platform };
  const r = await exec((await findNodeBin(at)) || "node", [`${appHome()}/mods/${MOD}/typed-screen.mjs`, (await findToolBin("hc", at)) || "hc", addr], { timeout: 12000 }).catch(() => null);
  if (r?.code === 0 && boxText(r.stdout) === "") return null;
  // What stands at the prompt of a shell or of python is no draft: nobody will send it.
  const { kind, said } = await sendToAgent(MOD, addr, null, { states: "idle,done,working,blocked,error,none", ms: 10000 });
  return kind === "status_mismatch" ? { why: "away", said } : { why, said: "输入框里还有没发送的内容" };
}

/** Tells apart two terminals that had the same address one after the other. */
const madeAt = (addr) => (terminals() ?? []).find((t) => t.address === addr)?.created_ms;

/** `held`: it was certainly not sent and can go out later. `away`: because no agent is there that could take it now. */
async function hcSendClean(addr, text, cx, states = "idle,done,none") {
  const made = madeAt(addr), first = await inTheWay(addr, cx);
  if (first) return { code: 1, stdout: "", stderr: first.why === "away" ? first.said : `没有发出：${first.said}`, held: true, away: first.why === "away" };
  if (madeAt(addr) !== made) return { code: 1, stdout: "", stderr: "没有发出：这个终端已经换了一个", held: true, away: true };
  const { ok, stdout = "", kind, said = "" } = await sendToAgent(MOD, addr, text, { states, ms: HC_SEND_TIMEOUT_MS });
  return { code: ok ? 0 : 1, stdout, stderr: said, held: kind === "status_mismatch" || kind === "held_up", away: kind === "status_mismatch" };
}

async function hcGetJson(addr) {
  const plat = app()?.platform;
  if (isWinPlatform(plat)) {
    const hcBin = (await findToolBin("hc", { exec, home: home(), appHome: appHome(), platform: plat })) || "hc";
    return exec(hcBin, ["get", addr, "--json"], { timeout: 5000 });
  }
  return exec("sh", [
    "-c", 'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" exec hc get "$1" --json',
    "hc-get", addr,
  ], { timeout: 5000 });
}

export default class AgentOrchestrator extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.mode = p.mode ?? (p.overlay ? "profiles" : null);
    this.genericOverlay = Boolean(p.overlay && !p.mode);
    this.overlayId = p.overlay ?? null;
    this.p = p;
    this.handle = cx.focus_handle();
    this.busy = false;
    this.error = null;
    this.statusMsg = null;

    // Pre-allocate ALL InputState / TextareaState in init() (LINT-GPUI-6 compliant).
    this.inName = InputState.new({ placeholder: "显示名称，如 Claude · Opus 深度审查" });
    this.inCmd = InputState.new({ placeholder: "可执行命令，如 claude / codex / agy / opencode" });
    this.inArgs = TextareaState.new({ placeholder: "启动参数，如 --model opus --dangerously-skip-permissions" });
    this.inEnv = TextareaState.new({ placeholder: "每行 KEY=VALUE（可选）" });
    const submitHint = isWinPlatform(app()?.platform) ? "Ctrl+Enter" : "Cmd+Enter";
    this.inQueueText = TextareaState.new({ placeholder: `输入待排队的指令（${submitHint} 加入队列）…` });
    this.inEdit = TextareaState.new({ placeholder: `改好后按 ${submitHint} 保存` });
    this.inHandoffNote = TextareaState.new({ placeholder: "可选：补充交接目标（例如：请用 Codex 交叉 Review 上述改动并指出风险）…" });
    this.inWtBranch = InputState.new({ placeholder: "分支名（如 feat/auth）或 PR/MR 编号（如 123）" });
    this.inWtBase = InputState.new({ placeholder: "留空默认放在主仓库同级目录" });
    const winHere = isWinPlatform(app()?.platform) && !(this.mode && this.repoPlace().on);
    this.inSetup = TextareaState.new({ placeholder: winHere ? '例如 Copy-Item "$env:MAIN_REPO\\.env" .; npm ci' : '例如 cp "$MAIN_REPO/.env" . && git submodule update --init && npm ci' });

    this.inTask = TextareaState.new({ placeholder: "每个 Agent 都会收到这一条" });

    this.inQueueText.on("submit", (e, cx) => {
      if (e.secondary && this.mode === "queue") this.enqueueFromInput(cx);
    });
    this.inEdit.on("submit", (e, cx) => { if (e.secondary) this.saveEdit(cx); });
    this.inWtBranch.on("submit", (_e, cx) => this.createWorktree(cx));
    for (const inp of [this.inName, this.inCmd, this.inArgs, this.inEnv, this.inQueueText, this.inEdit, this.inHandoffNote, this.inWtBranch, this.inWtBase, this.inSetup, this.inTask]) {
      inp.on("change", (_e, cx) => cx.notify());
      inp.on("focus", () => { this.field = inp; });
    }

    if (!this.mode) {
      // Headless single-controller daemon (size: 0px in layout).
      this.profilesStore = loadProfilesStore(null);
      this.queueStore = createQueueStore();
      this.worktrees = new WorktreeRuns(this);
      this.compactSending = new Map();
      this.looking = new Set(); // terminals whose input box is being read for the queue
      this.reading = new Set(); // terminals whose usage limit is being read
      this.saving = {}; // the last write of each file
      this.unread = new Set(); // files that are there and could not be read
      this.nextSave = {}; // the write of each file that has not begun
      this.unsaved = new Map(); // files whose last write failed, and when
      this.lastOpenSeq = 0;
      this._busScheduled = false;
      this.publishProfiles();
      this.publishQueues();
      if (checking()) return;
      this.bootController(cx);
      return;
    }

    // Dialog mode initialization.
    this.profilesStore = loadProfilesStore(shared(SH_PROFILES));
    this.editingProfileId = null;
    this.selectedTerminal = p.terminal || activeContext().terminal?.address || "";
    this.handoffTarget = "";
    this.handoffProfileId = this.profilesStore.defaultId || "";
    this.handoffDestKind = "existing"; // "existing" | "new-tab"
    this.handoffPreview = "";
    this.handoffGit = null;
    this.handoffTail = "";
    this.wtSourceKind = p.prNumber ? "pr" : "branch"; // "branch" | "pr"
    this.wtForgeKind = p.forgeKind || "github";
    this.wtRemote = p.prRemote || "origin";
    this.wtProfileId = p.profileId ?? this.profilesStore.defaultId ?? "";
    this.wtStartAgent = true;
    this.wtMany = null; // the profiles that get the same task, or null for a single agent
    this.wtInspect = null;
    this.wtForce = false;
    this.wtDeleteBranch = false;

    if (p.branch) this.inWtBranch.set_value?.(String(p.branch));
    else if (p.prNumber) this.inWtBranch.set_value?.(String(p.prNumber));

    if (checking()) return;
    bindEscape(MOD, keys(), cx);
    this.takeTyped();
    this.handle.focus();
    if (this.mode === "handoff") this.loadHandoffContext(cx);
    else if (this.mode === "worktree-close") this.loadWorktreeInspect(cx);
    else if (this.mode === "worktree-create") this.loadRepo(cx);
  }

  /** What the last dialog was closed with goes below what is typed here already. */
  takeTyped() {
    const typed = shared(SH_TYPED);
    if (!typed) return;
    setShared(SH_TYPED, null);
    for (const [input, text] of [[this.inQueueText, typed.queue], [this.inHandoffNote, typed.note], [this.inTask, typed.task]]) {
      if (text) input.set_value([input.value(), text].filter(Boolean).join("\n\n"));
    }
    if (typed.task) this.wtMany ??= [resolvePickerProfiles(this.profilesStore, this.wtProfileId).activeId]; // else nobody sees it
  }

  /** Once, as the dialog closes itself: Herdr calls close() some seconds later, and the next dialog may be open by then. */
  leaveTyped() {
    if (!this.mode || this.left) return;
    this.left = true;
    this.takeTyped(); // text that nobody has picked up yet leaves with it
    if (this.editingProfileId !== null && this.unsaved()) keepDraft(SH_DRAFTS, { id: this.editingProfileId, values: this.profileFields().map((f) => f.value()) });
    if (this.edit) this.dropEdit();
    this.keepSetup();
    const queue = this.inQueueText.value(), note = this.inHandoffNote.value(), task = this.inTask.value();
    if (queue || task || (note && note !== this.handedNote)) setShared(SH_TYPED, { queue, note, task });
  }

  close() {
    this.leaveTyped();
    this.inName?.release?.();
    this.inCmd?.release?.();
    this.inArgs?.release?.();
    this.inEnv?.release?.();
    this.inQueueText?.release?.();
    this.inEdit?.release?.();
    this.inHandoffNote?.release?.();
    this.inWtBranch?.release?.();
    this.inWtBase?.release?.();
    this.inSetup?.release?.();
    this.inTask?.release?.();
  }

  // ---- Headless Controller (single writer for profiles + FIFO queue drainer)

  bootController(cx) {
    // What is asked for before the files are read waits: a save now would put an empty store in their place.
    this.startedAt = Date.now();
    this.loaded = this.loadFromDisk().then(() => { this.ready = true; });
    cx.spawn(async (cx) => {
      await this.loaded;
      this.publishProfiles();
      this.publishQueues();
      this.worktrees.resume(cx);
      cx.notify();
    });

    this.turnWatch = new TurnWatch();
    cx.timer.every(900, (cx) => this.controllerTick(cx));

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        try {
          if (cmd === "compact-active") {
            this.executeCompactOp({ kind: "compact", preset: "default" }, cx);
          } else if (["profiles", "queue", "handoff", "worktree-create", "worktree-runs", "worktree-close"].includes(cmd)) {
            this.openDialog({ mode: cmd });
          } else if (cmd === "turns") {
            const here = activeContext(), there = terminalPlace(String(here.terminal?.address ?? here.terminal?.id ?? ""));
            const { folder, on } = there.folder ? there : here;
            openTurns({ root: folder, on, tab: here.tab?.id ?? null });
          }
        } catch {}
      }
    });
  }

  async loadFromDisk() {
    setShared(SH_FILES, null); // shared state outlives a restart of the window
    this.profilesStore = await this.loadStore("profiles", loadProfilesStore);
    this.queueStore = await this.loadStore("queues", normalizeQueueStore);
    this.worktrees.store = await this.loadStore("worktrees", parseWorktrees);
  }

  storeFile(kind) {
    if (kind === "worktrees") return { file: worktreesFile(), isWhole: isWholeWorktreeStore, name: "Worktree 记录" };
    return kind === "queues" ? { file: queuesFile(), isWhole: isWholeQueueStore, name: "队列" } : { file: profilesFile(), isWhole: isWholeProfilesStore, name: "启动配置" };
  }

  async loadStore(kind, parse) {
    const { file, isWhole, name } = this.storeFile(kind);
    try {
      const { text, aside } = await readStore(file, isWhole);
      const store = parse(text);
      if (aside) {
        this.fileTrouble(kind, `${name}文件损坏，已保留`, aside, `${name}文件损坏，读不出来的内容不在这里。坏文件原样留在 ${aside}，修好后改回原名并重启 Herdr 就能找回。`);
        await this.saveStore(kind, () => store);
      }
      return store;
    } catch (e) {
      this.unread.add(kind);
      this.fileTrouble(kind, `${name}文件读不了，改动不会保存`, file, `${name}文件读不了，现在的改动不会保存。文件原样留在 ${file}（${e?.message ?? e}）。请修好它或把它移走，然后重启 Herdr。`);
      return parse(null);
    }
  }

  /** Says in a message and in the dialog of `kind` what is wrong with its file, which is at `at` now. */
  fileTrouble(kind, title, at, text) {
    setShared(SH_FILES, { ...shared(SH_FILES), [kind]: text });
    notify({ title, body: `data/${MOD}/${pathBase(at)}`, level: "warning" });
  }

  saveProfilesDisk() { return this.saveStore("profiles", () => this.profilesStore); }

  saveQueuesDisk() { return this.saveStore("queues", () => this.queueStore); }

  /** Resolves when all that is in store() now is on the disk. One write at a time, and one that waits: it takes what has changed by then. */
  saveStore(kind, store) {
    const { file, isWhole, name } = this.storeFile(kind);
    const runSave = async () => {
      this.nextSave[kind] = null;
      const payload = JSON.stringify(store(), null, 2) + "\n";
      // What it holds was never seen, so this store must not take its place.
      if (this.unread.has(kind)) return { ok: false, error: `${name}文件读不了` };
      try {
        await mkdir(dataDir(), { recursive: true });
        for (let attempt = 0; attempt < 2; attempt++) {
          const { text, aside } = await readStore(file, isWhole);
          if (aside) this.fileTrouble(kind, `${name}文件曾被改坏，内容都还在`, aside, `${name}文件曾被改坏，内容都还在。坏文件原样留在 ${aside}`);
          try {
            await writeTextFile(file, payload, aside ? null : text);
            return { ok: true, error: null };
          } catch (e) {
            if (attempt === 1) return { ok: false, error: String(e?.message ?? e) };
          }
        }
        return { ok: false, error: "atomic write failed" };
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e) };
      }
    };
    return this.nextSave[kind] ??= this.saving[kind] = (this.saving[kind] || Promise.resolve()).then(runSave).then((r) => {
      const note = `${kind}-unsaved`;
      if (r.ok && this.unsaved.delete(kind)) setShared(SH_FILES, { ...shared(SH_FILES), [note]: null });
      if (r.ok || this.unread.has(kind)) return r;
      if (!this.unsaved.has(kind)) this.fileTrouble(note, `${name}没有存下来`, file, `${name}没有存下来（${r.error}）。请先别关 Herdr，磁盘恢复后会自动补存。`);
      this.unsaved.set(kind, { at: Date.now(), store });
      return r;
    });
  }

  publishProfiles() {
    setShared(SH_PROFILES, {
      v: 1,
      defaultId: this.profilesStore.defaultId,
      profiles: this.profilesStore.profiles,
      at: Date.now(),
    });
  }

  publishCompactState() {
    const out = {};
    for (const [addr, entry] of Object.entries(this.queueStore?.byTerminal ?? {})) {
      if (!hasQueuedCompact(this.queueStore, addr, isCompactCommandText)) continue;
      const queuedItem = (entry.items ?? []).find((x) => isCompactCommandText(x?.text))
        || (entry.inFlight && isCompactCommandText(entry.inFlightItem?.text) ? entry.inFlightItem : null);
      out[addr] = {
        status: "queued",
        at: queuedItem?.createdAt || Date.now(),
        text: queuedItem?.text || "",
      };
    }
    if (this.compactSending) {
      for (const [addr, info] of this.compactSending.entries()) {
        out[addr] = {
          status: "sending",
          at: info.at,
          text: info.text || "",
        };
      }
    }
    setShared(SH_COMPACT_STATE, out);
  }

  publishQueues() {
    setShared(SH_QCOUNTS, queueCountsMap(this.queueStore));
    setShared(SH_QSTATE, { v: 1, byTerminal: this.queueStore.byTerminal, at: Date.now() });
    this.publishCompactState();
  }

  openDialog(req) {
    const mode = req?.mode;
    if (!mode) return;
    const ctx = activeContext();
    const dims = dialogSize(mode);
    this.dialogGen = (this.dialogGen ?? 0) + 1;
    setShared(SH_DGEN, this.dialogGen);
    openOverlay({
      mod: MOD,
      kind: "dialog",
      width: dims.width,
      height: dims.height,
      props: {
        ...req,
        mode,
        dialogGen: this.dialogGen,
        space: req.space ?? ctx.space?.id ?? null,
        folder: req.folder ?? ctx.folder,
        on: req.on !== undefined ? req.on : ctx.on,
        terminal: req.terminal ?? ctx.terminal?.address ?? "",
      },
    });
  }

  drainSharedBus(cx) {
    // 1. Handle cross-mod open requests immediately.
    const openReq = shared(SH_OPEN);
    if (openReq && openReq.at && openReq.at !== this.lastOpenSeq) {
      this.lastOpenSeq = openReq.at;
      setShared(SH_OPEN, null);
      this.openDialog(openReq);
    }

    // 2. Drain ordered append-only op queue so rapid clicks never overwrite each other.
    if (!this.ready) return;
    const ops = shared(SH_QOP);
    if (Array.isArray(ops) && ops.length > 0) {
      setShared(SH_QOP, []);
      for (const op of ops) this.applyControllerOp(op, cx);
    } else if (ops && !Array.isArray(ops) && ops.kind) {
      setShared(SH_QOP, []);
      this.applyControllerOp(ops, cx);
    }
  }

  controllerTick(cx) {
    this.drainSharedBus(cx);
    if (!this.ready) return;
    for (const [kind, { at, store }] of this.unsaved) if (Date.now() - at > 5000 && !this.nextSave[kind]) this.saveStore(kind, store);

    // 3. Observe live terminals & safely drain settled idle/done queues.
    const live = (terminals() ?? []).filter((t) => t && t.state !== "exited");
    const byAddr = new Map();
    for (const t of live) {
      const addr = String(t.address ?? t.id ?? "");
      if (addr) byAddr.set(addr, t);
    }
    const now = Date.now();
    const restartLocks = shared(SH_RESTARTING);
    const { changed, closed } = trackGoneTerminals(this.queueStore, byAddr, machines() ?? [], now);
    for (const q of closed) notify({ title: `终端已关闭，${q.count} 条排队指令还在`, body: `${q.title || q.addr}：打开 Prompt Queue 可以转给别的终端或清空`, level: "warning" });
    if (changed) {
      this.publishQueues();
      cx.spawn(async () => { await this.saveQueuesDisk(); });
    }

    for (const addr of Object.keys(this.queueStore.byTerminal)) {
      const liveTerm = byAddr.get(addr) ?? null;
      observeTerminalStatus(this.queueStore, addr, liveTerm, now, restartLocks);
      this.watchLimit(addr, liveTerm, now, cx);
      if (canDrainTerminal(this.queueStore, addr, liveTerm, now, undefined, restartLocks) && !this.looking.has(addr)) this.sendNextItem(addr, cx);
    }
    try { this.turnWatch.tick(byAddr, cx, now); } catch (e) { console.log(`turns: ${e?.message ?? e}`); }
  }

  /** Reads when the limit resets that prompts wait for: every five minutes, and once more when the time has come. */
  watchLimit(addr, term, now, cx) {
    const entry = this.queueStore.byTerminal[addr], waits = waitsIn(entry);
    const due = ({ at, seen = 0 }) => now - seen >= LIMIT_EVERY_MS || at && seen < at + LIMIT_GRACE_MS && now >= at + LIMIT_GRACE_MS;
    // A failed turn is no longer looked at by sendNextItem(), and is looked at here once.
    if (waits.length ? !waits.some(due) : !entry.items.length || entry.paused || term?.status !== "error" || entry.askedTurn === term.turn) return;
    if (this.reading.has(addr) || !limitKind(term)) return;
    if (!waits.length) entry.askedTurn = term.turn;
    this.reading.add(addr);
    cx.spawn(async (cx) => {
      let got = { windows: [] };
      try { got = await readLimits(term); } catch {} // what was known so far counts
      this.reading.delete(addr);
      if (!waits.length) return this.offerWait(addr, term, got.stopped, cx);
      await this.noteReset(waits, got.windows, now, cx);
    });
  }

  /** All that wait get the same reset, also those further behind: by the time they are the next one, there is only the reset after that to read. */
  async noteReset(waits, windows, now, cx) {
    const before = JSON.stringify(waits.map((x) => x.at));
    for (const wait of waits) Object.assign(wait, { at: limitReset(wait.at, windows, now), seen: now });
    this.publishQueues();
    cx.notify();
    if (JSON.stringify(waits.map((x) => x.at)) !== before) await this.saveQueuesDisk();
  }

  /** Stops the queue when the session says that a limit cut it off, before the next prompt is lost too. Waiting is the person's choice. */
  offerWait(addr, term, stopped, cx) {
    const until = stopped && clock(stopped), agent = AGENT[limitKind(term)];
    if (!stopAtLimit(this.queueStore, addr, stopped, `${agent} 额度已用完，${until} 恢复。点第一条的「等额度」，恢复后自动继续`)) return false;
    notify({ title: `${agent} 额度已用完，${until} 恢复`, body: `${this.queueStore.byTerminal[addr].items.length} 条留着。在 Queue 点「等额度」，恢复后自动发`, level: "warning", timeout: 60000, action: { name: "pane.focus", args: { terminal: addr } } });
    this.publishQueues();
    cx.notify();
    cx.spawn(async () => { await this.saveQueuesDisk(); });
    return true;
  }

  /** The first prompt of a new agent waits in its queue until the agent is ready for it. */
  async queueTask({ id, agent, task }, cx) {
    putBackItems(this.queueStore, agent, [{ id, text: task, createdAt: Date.now() }], 0, { created: madeAt(agent) });
    this.publishQueues();
    await this.saveQueuesDisk();
    // The tick saves again. Until then the list of worktrees keeps the task, or it is gone when Herdr closes.
    while (this.unsaved.has("queues")) await cx.sleep(1000);
  }

  /** Says once why the queue waits. The dialog goes on saying it until something is sent. */
  sayWaiting(addr, { why, said }) {
    const entry = this.queueStore.byTerminal[addr], waiting = `${said}。${LATER[why]}`;
    if (!entry || entry.waiting === waiting) return;
    entry.waiting = waiting;
    this.publishQueues();
    notify({ title: `Prompt Queue 等待中 · ${addr}`, body: waiting, level: "info", timeout: 4000 });
  }

  /** Sends the first item, or leaves it in the queue and says why while the person has unsent text in the agent's box. */
  sendNextItem(addr, cx) {
    this.looking.add(addr);
    cx.spawn(async (cx) => {
      try {
        const term = (terminals() ?? []).find((t) => t.address === addr);
        const waits = waitsIn(this.queueStore.byTerminal[addr]), now = Date.now();
        const [first, { stopped, windows }] = await Promise.all([inTheWay(addr, cx), limitKind(term) ? readLimits(term).catch(() => ({})) : {}]);
        if (windows && waits.length) await this.noteReset(waits, windows, now, cx); // the one before it may have run into the next limit
        const entry = this.queueStore.byTerminal[addr];
        if (!entry || this.offerWait(addr, term, stopped, cx)) return;
        if (first) {
          this.sayWaiting(addr, first);
          cx.notify();
          await cx.sleep(4000);
          return;
        }
        // The queue and the agent went on while the screen was read.
        const live = (terminals() ?? []).find((t) => String(t?.address ?? t?.id ?? "") === addr && t.state !== "exited");
        if (!canDrainTerminal(this.queueStore, addr, live, Date.now(), undefined, shared(SH_RESTARTING))) return;
        const item = claimNextItem(this.queueStore, addr, Date.now());
        this.publishQueues();
        this.deliverQueuedItem(addr, item, cx);
      } finally {
        this.looking.delete(addr);
      }
    });
  }

  tooLate(addr, ids) {
    const sent = sentOf(this.queueStore, ids).length;
    if (sent) notify({ title: `来不及删了，${ids.length > 1 ? `有 ${sent} 条` : "这一条"}已经发出`, body: addr, level: "warning" });
  }

  applyControllerOp(op, cx) {
    let qDirty = false;
    let pDirty = false;
    if (op.kind === "compact") {
      this.executeCompactOp(op, cx);
      return;
    }
    if (op.kind === "worktree") {
      this.worktrees.op(op, cx);
      return;
    }
    // The click came first, then the queue stopped: its prompt may have arrived, and the person has not read that.
    const { lastError: why, failedAt = this.startedAt } = this.queueStore.byTerminal[op.terminal] ?? {};
    if (why && (op.seen !== why || op.seq < failedAt) && (op.kind === "send-now" || op.kind === "move-queue" || op.kind === "pause" && !op.paused)) {
      notify({ title: "没有执行，队列刚刚停了", body: `${why}。请看一眼再点`, level: "warning" });
      return;
    }
    if (op.kind === "enqueue") {
      const item = enqueueItem(this.queueStore, op.terminal, op.text, Date.now(), op.created);
      if (item) qDirty = true;
      if (item && op.wait) item.wait = { at: null };
    } else if (op.kind === "wait") {
      if (setWait(this.queueStore, op.terminal, op.itemId, op.on)) qDirty = true;
      else if (op.on && !this.queueStore.byTerminal[op.terminal]?.items.some((x) => x.id === op.itemId)) notify({ title: "来不及等了，这一条已经发出或移走", body: op.terminal, level: "warning" });
    } else if (op.kind === "remove") {
      if (removeItem(this.queueStore, op.itemId)) qDirty = true;
      this.tooLate(op.terminal, [op.itemId]);
    } else if (op.kind === "move") {
      if (moveItem(this.queueStore, op.terminal, op.itemId, op.delta)) qDirty = true;
    } else if (op.kind === "editing") {
      const entry = this.queueStore.byTerminal[op.terminal];
      if (entry) Object.assign(entry, { editing: op.itemId });
    } else if (op.kind === "edit") {
      if (editItem(this.queueStore, op.itemId, op.text)) qDirty = true;
    } else if (op.kind === "send-now") {
      const item = claimItem(this.queueStore, op.terminal, op.itemId);
      if (item) this.deliverQueuedItem(op.terminal, item, cx, true);
      else if (this.queueStore.byTerminal[op.terminal]?.items.some((x) => x.id === op.itemId)) notify({ title: "没有发出，指令还在队列里", body: "上一条还在发送，或会话正在重启，请稍后再试", level: "warning" });
      this.publishQueues();
    } else if (op.kind === "move-queue") {
      if (moveQueue(this.queueStore, op.terminal, op.to)) qDirty = true;
    } else if (op.kind === "clear") {
      clearQueue(this.queueStore, op.terminal, op.ids);
      this.tooLate(op.terminal, op.ids ?? []);
      qDirty = true;
    } else if (op.kind === "put-back") {
      putBackItems(this.queueStore, op.terminal, op.items, op.at, op.was);
      const sent = sentOf(this.queueStore, op.items.map((x) => x.id)).length;
      if (sent) notify({ title: `${sent} 条没有放回，它们已经发出`, body: op.terminal, level: "warning" });
      qDirty = true;
    } else if (op.kind === "pause") {
      setPaused(this.queueStore, op.terminal, op.paused);
      qDirty = true;
    } else if (op.kind === "restart-hold") {
      const held = holdQueueForRestart(this.queueStore, op.terminal, op.token, Date.now(), op.ttlMs);
      if (!held.ok) {
        setShared(SH_RESTART_ACK, { token: op.token, kind: "hold", ok: false, code: held.code, reason: held.reason || "", at: Date.now() });
      } else {
        this.publishQueues();
        cx.spawn(async () => {
          const saved = await this.saveQueuesDisk();
          if (!saved.ok) {
            releaseQueueRestartHold(this.queueStore, op.terminal, op.token, { sameSession: true });
            this.publishQueues();
            setShared(SH_RESTART_ACK, { token: op.token, kind: "hold", ok: false, code: "persist-failed", reason: saved.error || "队列状态持久化失败", at: Date.now() });
          } else {
            setShared(SH_RESTART_ACK, { token: op.token, kind: "hold", ok: true, prevPaused: held.prevPaused, queuedCount: held.queuedCount, at: Date.now() });
          }
        });
      }
      return;
    } else if (op.kind === "restart-release") {
      const rel = releaseQueueRestartHold(this.queueStore, op.terminal, op.token, {
        sameSession: Boolean(op.sameSession),
        newAddr: op.newTerminal || null,
        reason: op.reason || "",
      });
      this.publishQueues();
      cx.spawn(async () => {
        const saved = await this.saveQueuesDisk();
        setShared(SH_RESTART_ACK, { token: op.token, kind: "release", ok: Boolean(rel.ok && saved.ok), ...rel, error: saved.error, at: Date.now() });
      });
      return;
    } else if (op.kind === "profiles-save" && op.store) {
      this.profilesStore = loadProfilesStore(op.store);
      pDirty = true;
    } else if (op.kind === "launch-profile" && op.profile) {
      const sp = op.space ?? activeContext().space?.id;
      const spObj = (spaces() ?? []).find((s) => s.id === sp) ?? activeContext().space;
      const targetPlat = resolveTargetPlatform({
        on: op.on ?? spObj?.machine ?? null,
        folder: op.folder || spObj?.folder || "",
        appPlatform: app()?.platform,
      });
      const argv = buildLaunchArgv(op.profile, { platform: targetPlat });
      if (argv) {
        run("tab.new", { space: sp, name: op.profile.name, argv });
      }
    }
    if (qDirty) {
      this.publishQueues();
      cx.spawn(async () => { await this.saveQueuesDisk(); });
    }
    if (pDirty) {
      this.publishProfiles();
      cx.spawn(async () => { await this.saveProfilesDisk(); });
    }
  }

  /**
   * Sends the command to the agent in one piece. Typed key by key it opens the agent's command menu, and Enter takes what is
   * highlighted at that moment: OpenCode ran /copy instead. An agent whose last turn failed can be asked again.
   */
  sendCompact(addr, text, cx) {
    return hcSendClean(addr, text, cx, "idle,done,error,none");
  }

  /** Waits until the agent is through with the compaction, and says how it went. `sent` is what `hc send` printed. */
  async reportCompact(addr, text, sent, cx) {
    let before = {};
    try { before = JSON.parse(sent.stdout); } catch {}
    let info = null, lost = 0, quiet = 0, ran = false;
    for (let i = 0; i < 1200; i++) { // about 15 minutes
      try { info = JSON.parse((await hcGetJson(addr)).stdout); } catch { info = null; }
      if (info ? info.state && info.state !== "live" : ++lost > 10) return;
      if (info) {
        lost = 0;
        ran = Number(info.turn) > Number(before.turn);
        if (extractTerminalStatus(info) !== "working" && (ran || before.started === false || ++quiet > 6)) break;
      }
      await cx.sleep(700);
    }
    const state = extractTerminalStatus(info);
    if (state === "working") return;
    if (!state && !ran) return notify({ title: "已发送压缩指令", body: `${addr}: 这个 Agent 不报告状态，结果请看它的屏幕`, level: "info", timeout: 2600 });
    const screen = await hc(["read", addr]).then((r) => (r.code === 0 ? r.stdout : ""), () => "");
    const { kind, reason } = compactOutcome({ ran, status: info?.status, screen });
    const [title, body, level] = {
      done: ["上下文已压缩", addr, "success"],
      empty: ["没有可压缩的内容", `${addr}: 对话还太短`, "info"],
      failed: ["压缩没有成功", `${addr}: ${reason.slice(0, 160) || "Agent 报错，请看它的屏幕"}`, "warning"],
      "not-run": ["压缩没有执行", `${addr}: Agent 没有执行 ${text.split(" ")[0]}，可能还没有对话。输入框里可能留着指令，请看一眼`, "warning"],
    }[kind];
    notify({ title, body, level, timeout: level === "warning" ? 4800 : 2600 });
  }

  executeCompactOp(op, cx) {
    if (checking()) return;
    const ctx = activeContext();
    const addr = String(op?.terminal || ctx.terminal?.address || ctx.terminal?.id || "").trim();
    if (!addr) {
      const dec = decideCompactAction({ terminal: "" });
      notify({ title: "无法压缩上下文", body: dec.reason, level: "warning", timeout: 2400 });
      return;
    }
    if (this.compactSending?.has(addr)) {
      notify({ title: "正在压缩", body: `${addr} 正在压缩上下文，请稍候`, level: "info", timeout: 2000 });
      return;
    }
    const preset = op?.preset ? findCompactPreset(op.preset) : null;
    const focusNote = typeof op?.focus === "string" ? op.focus : (preset?.focus ?? "");
    const forceQueue = Boolean(op?.forceQueue || preset?.forceQueue);

    cx.spawn(async (cx) => {
      try {
        await this.loaded;
        const liveTerms = terminals() ?? [];
        const allPanes = panes() ?? [];
        const term = liveTerms.find((t) => String(t?.address ?? t?.id ?? "") === addr) ?? null;
        const pane = allPanes.find((p) => String(p?.terminal ?? "") === addr) ?? null;

        const probe = await hcGetJson(addr).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
        if (probe.code !== 0) {
          notify({
            title: "无法压缩上下文",
            body: `${addr}: ${(probe.stderr || probe.stdout || "终端不可用或已退出").trim().slice(0, 120)}`,
            level: "warning",
            timeout: 2800,
          });
          return;
        }
        let info = null;
        try { info = JSON.parse(probe.stdout); } catch { info = null; }
        if (info?.state && info.state !== "live") {
          notify({ title: "无法压缩上下文", body: `${addr} 会话已退出`, level: "warning", timeout: 2400 });
          return;
        }

        const now = Date.now();
        const detected = detectTerminalAgent(info, { pane, term, hintAgent: op?.agent || "" });
        const status = extractTerminalStatus(info)
          || extractTerminalStatus(term)
          || String(pane?.status ?? "").toLowerCase();
        const entry = this.queueStore.byTerminal[addr];
        const isRestarting = hasActiveRestartLock(shared(SH_RESTARTING), addr, now)
          || isLockActive(entry?.restartHold, now);
        const existingQueueItems = [
          ...(entry?.inFlight && entry?.inFlightItem ? [entry.inFlightItem] : []),
          ...(entry?.items ?? []),
        ];

        const decision = decideCompactAction({
          terminal: addr,
          status,
          agentKey: detected.agentKey,
          isShell: detected.isShell,
          isRestarting,
          existingQueueItems,
          focusNote,
          forceQueue,
        });

        if (decision.action === "reject") {
          notify({ title: "无法压缩上下文", body: decision.reason, level: "warning", timeout: 2800 });
          return;
        }
        if (decision.action === "noop") {
          notify({ title: "压缩已在队列中", body: decision.reason, level: "info", timeout: 2200 });
          return;
        }
        if (decision.action === "enqueue-front") {
          const res = enqueueItemFront(this.queueStore, addr, decision.text, Date.now());
          if (!res || res.duplicate) {
            notify({ title: "压缩已在队列中", body: "已排入压缩队列，无需重复触发", level: "info", timeout: 2200 });
            return;
          }
          this.publishQueues();
          await this.saveQueuesDisk();
          notify({
            title: "已排入压缩队列",
            body: `${addr}: 本轮结束后将优先发送 ${decision.text}`,
            level: "info",
            timeout: 2600,
          });
          cx.notify();
          return;
        }

        // action === "send-now"
        this.compactSending.set(addr, { status: "sending", at: Date.now(), text: decision.text });
        this.publishCompactState();
        cx.notify();
        try {
          const sendRes = await this.sendCompact(addr, decision.text, cx);
          if (sendRes.code === 0) {
            await this.reportCompact(addr, decision.text, sendRes, cx);
          } else {
            const rawErr = (sendRes.stderr || sendRes.stdout || `hc send exit ${sendRes.code}`).trim();
            const isDraft = /draft|unsent|input|typing|not empty|没发送的内容/i.test(rawErr);
            const isBusy = /busy|working|blocked|approval|waiting/i.test(rawErr);
            const body = isDraft
              ? `${addr} 输入框存在未发送草稿，已保留草稿未强发；请先处理草稿后再压缩。`
              : isBusy
                ? `${addr} 终端正忙或等待输入，未强发压缩指令；可右键选择「完成后自动压缩（入队）」。`
                : `${addr}: ${rawErr.slice(0, 120)}`;
            notify({
              title: isDraft ? "检测到未发送草稿，未强发" : "发送压缩指令未完成",
              body,
              level: "warning",
              timeout: 3600,
            });
          }
        } finally {
          this.compactSending.delete(addr);
          this.publishCompactState();
          cx.notify();
        }
      } catch (e) {
        notify({ title: "压缩上下文失败", body: `${addr}: ${String(e?.message ?? e)}`, level: "warning", timeout: 3000 });
      }
    });
  }

  /** `now`: the person asked for it, also into a turn that is running, so an item that goes back into the queue says why. */
  deliverQueuedItem(addr, item, cx, now = false) {
    const meant = this.queueStore.byTerminal[addr].created;
    const putBack = (why) => {
      requeueInFlight(this.queueStore, addr);
      if (now) notify({ title: "没有发出，指令还在队列里", body: `${addr}: ${why}`, level: "warning" });
    };
    cx.spawn(async (cx) => {
      try {
        // Persist inFlightItem atomically BEFORE network/process send so crash mid-dispatch never drops the prompt.
        const persisted = await this.saveQueuesDisk();
        if (!persisted.ok) throw new Error(`队列状态写入失败: ${persisted.error || "disk error"}`);

        // Re-check restart lock right before dispatch.
        if (hasActiveRestartLock(shared(SH_RESTARTING), addr, Date.now())) return putBack("会话正在重启");

        // Independent fresh state verification via hc get --json (never trust stale snapshot).
        const hcBin = isWinPlatform(app()?.platform)
          ? ((await findToolBin("hc", { exec, home: home(), appHome: appHome(), platform: app()?.platform })) || "hc")
          : "hc";
        const probe = await exec(hcBin, ["get", addr, "--json"], { timeout: 5000 });
        if (probe.code !== 0) throw new Error((probe.stderr || "terminal unavailable").trim());
        let info = null;
        try { info = JSON.parse(probe.stdout); } catch { info = null; }
        const st = extractTerminalStatus(info);
        const isLive = info?.state === "live" || info?.state == null;
        // Status transitioned right before send (e.g. working/blocked/restarting): requeue WITHOUT pausing.
        if (!isLive || (!now && !isReadyFor(item, info)) || hasActiveRestartLock(shared(SH_RESTARTING), addr, Date.now())) return putBack("终端已退出或正在重启");
        const there = (terminals() ?? []).find((t) => t.address === addr);
        if (!there) return putBack("终端已退出或正在重启");
        if (meant && there.created_ms && there.created_ms !== meant) throw new Error("这个终端已经不是排队时的那个");
        // WITHOUT --force, so hc rejects a blocked agent and respects draft_wait.
        const isCompact = isCompactCommandText(item.text);
        const sendRes = await (isCompact ? this.sendCompact(addr, item.text, cx) : hcSendClean(addr, item.text, cx, now ? "working,idle,done,error,none" : item.wait ? "idle,done,error,none" : undefined));
        if (sendRes.held) {
          putBack(sendRes.stderr);
          // Herdr may call a terminal idle for good after its agent has quit. Ask again in 10 s, or as soon as the status changes.
          const entry = this.queueStore.byTerminal[addr];
          if (sendRes.away && entry) entry.idleSince = Date.now() + 10000;
          if (sendRes.away && !now) this.sayWaiting(addr, { why: "away", said: sendRes.stderr });
          return;
        }
        if (sendRes.code !== 0) throw new Error((sendRes.stderr || sendRes.stdout || `hc send exit ${sendRes.code}`).trim());
        const entry = this.queueStore.byTerminal[addr], dropped = entry?.inFlightItem?.dropped;
        finishInFlight(this.queueStore, addr, true);
        if (entry) entry.waiting = "";
        if (isCompact) cx.spawn((cx) => this.reportCompact(addr, item.text, sendRes, cx));
        if (dropped) this.tooLate(addr, [item.id]);
        else notify({ title: now ? "已发送" : "Prompt Queue 已自动投递", body: `${addr}: ${item.text.slice(0, 48)}`, level: "info", timeout: 2200 });
      } catch (e) {
        finishInFlight(this.queueStore, addr, false, String(e?.message ?? e), item);
        notify({ title: "Prompt Queue 投递失败（已暂停）", body: `${addr}: ${String(e?.message ?? e)}`, level: "warning", timeout: 3000 });
      } finally {
        this.publishQueues();
        await this.saveQueuesDisk();
        cx.notify();
      }
    });
  }

  sendOp(op) {
    const cur = Array.isArray(shared(SH_QOP)) ? shared(SH_QOP) : [];
    const created = (terminals() ?? []).find((t) => t.address === op.terminal)?.created_ms;
    setShared(SH_QOP, [...cur, { ...op, created, seq: Date.now() + Math.random() }]);
  }

  // ---- Dialog Actions: Profiles

  profileFields() { return [this.inName, this.inCmd, this.inArgs, this.inEnv]; }
  profileText() { return JSON.stringify(this.profileFields().map((f) => f.value())); }

  // leave-guard.js asks these before the form goes: a queued item that is being changed, or a profile. One is open at a time.
  unsaved() { return this.edit ? this.inEdit.value() !== this.edit.text : this.editingProfileId !== null && this.profileText() !== this.profileOpened; }
  saveForm(cx) { if (this.edit) this.saveEdit(cx); else this.saveProfileEdit(cx); }
  endForm() {
    if (this.edit) this.endEdit();
    this.editingProfileId = null;
    this.error = null;
  }

  leaveOpenForm(cx, go = () => {}) {
    if (this.unsaved()) Object.assign(this, this.edit ? { mode: "queue", selectedTerminal: this.edit.terminal } : { mode: "profiles" }); // it may be out of sight
    leaveForm(this, cx, go);
  }

  closeDialog(cx) {
    if (this.overlayId) this.leaveOpenForm(cx, () => { this.leaveTyped(); closeOverlay(this.overlayId); });
  }

  openKeptProfile({ id, values }) {
    this.editingProfileId = id;
    this.profileFields().forEach((f, i) => f.set_value(values[i]));
    this.profileOpened = null;
  }

  startEditProfile(prof) {
    this.editingProfileId = prof?.id ?? "__NEW__";
    this.inName.set_value?.(prof?.name ?? "");
    this.inCmd.set_value?.(prof?.command ?? "");
    this.inArgs.set_value?.(joinArgs(prof?.args));
    this.inEnv.set_value?.(formatEnvText(prof?.env));
    this.profileOpened = this.profileText();
    this.error = null;
  }

  saveProfileEdit(cx) {
    const raw = {
      id: this.editingProfileId === "__NEW__" ? "" : this.editingProfileId,
      name: this.inName.value(),
      command: this.inCmd.value(),
      args: splitArgs(this.inArgs.value(), isWinPlatform(app()?.platform) || undefined),
      env: parseEnvText(this.inEnv.value()),
    };
    const res = upsertProfile(this.profilesStore, raw);
    if (!res.ok) {
      this.error = res.error;
      cx.notify();
      return;
    }
    this.profilesStore = res.store;
    this.editingProfileId = null;
    this.error = null;
    this.sendOp({ kind: "profiles-save", store: this.profilesStore });
    notify({ title: "已保存 Launch Profile", body: res.profile.name, level: "success", timeout: 2000 });
    formSaved(this, cx);
    cx.notify();
  }

  removeProfile(id, cx) {
    const { profiles, defaultId } = this.profilesStore, at = profiles.findIndex((p) => p.id === id), profile = profiles[at];
    this.profilesStore = deleteProfile(this.profilesStore, id);
    const gone = { profile, at, last: profiles.length === 1, heir: id === defaultId ? this.profilesStore.defaultId : null };
    const typed = this.editingProfileId === id && this.unsaved() ? { id, values: this.profileFields().map((f) => f.value()) } : null;
    if (this.editingProfileId === id) this.endForm();
    this.sendOp({ kind: "profiles-save", store: this.profilesStore });
    this.offerUndo("个 Profile", profile.name, 1, () => {
      this.profilesStore = putBackProfile(this.profilesStore, gone);
      this.sendOp({ kind: "profiles-save", store: this.profilesStore });
      if (typed && this.editingProfileId === null) this.openKeptProfile(typed);
    }, cx);
  }

  /** The undo bar, for 8 s after the last delete. Deletes of one kind in a row are undone together. */
  offerUndo(unit, name, count, back, cx) {
    const before = this.undo?.unit === unit ? this.undo : { count: 0, steps: [] };
    const undo = this.undo = { unit, count: before.count + count, steps: [back, ...before.steps] };
    undo.label = undo.count === 1 ? `已删除「${name}」` : `已删除 ${undo.count} ${unit}`;
    cx.notify();
    cx.timer.after(8000, (cx) => { if (this.undo === undo) { this.undo = null; cx.notify(); } });
  }

  undoBar(t) {
    const hold = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_mouse_up("left", (_e, cx) => cx.stop_propagation());
    return h_flex().id("ao-undo-toast").absolute().bottom(14).left(0).right(0).justify_center().px(12)
      .child(hold(h_flex()).max_w(360).px(12).h(36).gap(10).items_center().rounded(10).bg(t.popover).border_1().border_color(t.border).shadow_md()
        .child(div().flex_none().w(7).h(7).rounded(4).bg(t.accent))
        .child(div().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(this.undo.label))
        .child(h_flex().id("ao-undo-ok").h(23).px(9).flex_none().items_center().rounded(6).cursor_pointer().bg(t.accent).text_size(11).font_semibold().text_color(t.background)
          .on_click((_e, cx) => { cx.stop_propagation(); const { steps } = this.undo; this.undo = null; for (const back of steps) back(); cx.notify(); }).child("↩ 撤销"))
        .child(div().id("ao-undo-x").px(4).flex_none().cursor_pointer().text_size(11).text_color(t.dim).hover((h) => h.text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); this.undo = null; cx.notify(); }).child("✕")));
  }

  setDefaultProfile(id, cx) {
    this.profilesStore = { ...this.profilesStore, defaultId: id };
    this.sendOp({ kind: "profiles-save", store: this.profilesStore });
    cx.notify();
  }

  launchProfileNow(prof) {
    const spId = this.p.space ?? activeContext().space?.id;
    const spObj = (spaces() ?? []).find((s) => s.id === spId) ?? activeContext().space;
    const targetPlat = resolveTargetPlatform({
      on: this.p.on ?? spObj?.machine ?? null,
      folder: this.p.folder || spObj?.folder || "",
      appPlatform: app()?.platform,
    });
    const argv = buildLaunchArgv(prof, { platform: targetPlat });
    if (!argv) return;
    run("tab.new", { space: spId, name: prof.name, argv });
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  // ---- Dialog Actions: Prompt Queue

  removeQueued(op, items, at, cx) {
    const terminal = this.selectedTerminal;
    const was = beforeRemoval(shared(SH_QSTATE)?.byTerminal?.[terminal]);
    this.sendOp({ ...op, terminal });
    this.offerUndo("条指令", items[0].text, items.length, () => this.sendOp({ kind: "put-back", terminal, items, at, was }), cx);
  }

  enqueueFromInput(cx) {
    const text = this.inQueueText.value().trim();
    if (!text || !this.selectedTerminal) return;
    const wait = this.waitNew && Boolean(limitKind((terminals() ?? []).find((t) => t.address === this.selectedTerminal)));
    this.sendOp({ kind: "enqueue", terminal: this.selectedTerminal, text, wait });
    this.inQueueText.set_value?.("");
    this.error = null;
    this.statusMsg = shared(SH_QSTATE)?.byTerminal?.[this.selectedTerminal]?.paused ? "已加入队列。队列暂停中，恢复后才会发送" : wait ? "已加入队列，额度恢复后自动发送" : "已加入队列，将在终端 idle/done 稳定后自动发送";
    cx.notify();
  }

  /** Opens a queued item for changes. It is not sent meanwhile. */
  startEdit({ id, text }) {
    const terminal = this.selectedTerminal;
    this.edit = { terminal, id, text };
    this.inEdit.set_value(text);
    this.inEdit.set_selected_range({ start: text.length, end: text.length });
    this.inEdit.focus();
    this.field = this.inEdit; // focus from code, before it is drawn, gives no "focus" event
    this.sendOp({ kind: "editing", terminal, itemId: id });
  }

  endEdit() {
    this.sendOp({ kind: "editing", terminal: this.edit.terminal, itemId: null });
    this.edit = null;
  }

  saveEdit(cx) {
    const text = this.inEdit.value().trim();
    if (!this.edit || !text || !this.editedItem()) return;
    this.sendOp({ kind: "edit", terminal: this.edit.terminal, itemId: this.edit.id, text });
    this.endEdit();
    formSaved(this, cx);
    cx.notify();
  }

  editedItem() { return shared(SH_QSTATE)?.byTerminal?.[this.edit.terminal]?.items.find((x) => x.id === this.edit.id); }

  /** The changes can't be saved any more. What was typed goes to the input below, never away. */
  dropEdit() {
    const { text } = this.edit, typed = this.inEdit.value();
    this.endEdit();
    if (!typed.trim() || typed === text) return;
    this.inQueueText.set_value([this.inQueueText.value(), typed].filter(Boolean).join("\n\n"));
    this.error = "这条指令已经发出或删除，修改没有生效。改好的文字在下面的输入框里";
  }

  // ---- Dialog Actions: Handoff

  loadHandoffContext(cx) {
    const srcAddr = this.selectedTerminal;
    const { folder: cwd, on } = terminalPlace(srcAddr);
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const localWin = !on && isWinPlatform(app()?.platform);
        const hcBin = isWinPlatform(app()?.platform)
          ? ((await findToolBin("hc", { exec, home: home(), appHome: appHome(), platform: app()?.platform })) || "hc")
          : "hc";
        const readPromise = srcAddr
          ? exec(hcBin, ["read", "--lines", "120", srcAddr], { timeout: 6000 }).catch(() => ({ code: 1, stdout: "" }))
          : Promise.resolve({ code: 1, stdout: "" });
        if (localWin) {
          const git = (args) => exec("git", ["--no-optional-locks", ...args], { cwd, timeout: 6000 }).catch(() => ({ code: 1, stdout: "" }));
          const [readRes, inside] = await Promise.all([readPromise, cwd ? git(["rev-parse", "--is-inside-work-tree"]) : Promise.resolve({ code: 1, stdout: "" })]);
          this.handoffTail = readRes?.code === 0 ? (readRes.stdout ?? "") : "";
          if (inside?.code === 0 && inside.stdout.trim() === "true") {
            const [br, headShort, st, diffStat, stagedStat] = await Promise.all([
              git(["symbolic-ref", "--short", "-q", "HEAD"]),
              git(["rev-parse", "--short", "HEAD"]),
              git(["-c", "core.quotepath=false", "status", "--short"]),
              git(["-c", "core.quotepath=false", "diff", "--stat"]),
              git(["-c", "core.quotepath=false", "diff", "--cached", "--stat"]),
            ]);
            this.handoffGit = {
              isGit: true,
              branch: (br.code === 0 && br.stdout.trim()) || (headShort.code === 0 ? headShort.stdout.trim() : ""),
              status: st.code === 0 ? st.stdout.split(/\r?\n/).slice(0, 40).join("\n").trim() : "",
              diffStat: diffStat.code === 0 ? diffStat.stdout.split(/\r?\n/).slice(-30).join("\n").trim() : "",
              stagedStat: stagedStat.code === 0 ? stagedStat.stdout.split(/\r?\n/).slice(-30).join("\n").trim() : "",
            };
          } else {
            this.handoffGit = { isGit: false, branch: "", status: "", diffStat: "", stagedStat: "" };
          }
        } else {
          const boundary = `HERDR_HO_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
          const [readRes, gitRes] = await Promise.all([
            readPromise,
            cwd ? exec("sh", ["-c", buildHandoffGitScript(), "handoff-git", boundary, cwd], { on, timeout: 8000 }).catch(() => ({ code: 1, stdout: "" })) : Promise.resolve({ code: 1, stdout: "" }),
          ]);
          this.handoffTail = readRes?.code === 0 ? (readRes.stdout ?? "") : "";
          this.handoffGit = gitRes?.code === 0 ? parseHandoffGitOutput(gitRes.stdout, boundary) : null;
        }
        this.rebuildHandoffPreview();
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  rebuildHandoffPreview() {
    const srcTerm = (terminals() ?? []).find((t) => String(t.address ?? t.id) === this.selectedTerminal);
    this.handoffPreview = packHandoffPrompt({
      sourceTitle: srcTerm?.title || this.selectedTerminal,
      sourceAgent: srcTerm?.agent || "",
      cwd: terminalPlace(this.selectedTerminal).folder,
      gitSummary: this.handoffGit,
      transcriptTail: this.handoffTail,
      note: this.inHandoffNote.value(),
      maxChars: 6000,
    });
    return this.handoffPreview;
  }

  executeHandoff(mode, cx) {
    const prompt = this.rebuildHandoffPreview();
    if (!prompt || this.busy) return;
    if (mode === "copy") {
      cx.write_to_clipboard(prompt);
      this.handedNote = this.inHandoffNote.value();
      this.statusMsg = "已复制 Handoff 上下文到剪贴板";
      notify({ title: "已复制 Handoff 上下文", level: "success", timeout: 2000 });
      cx.notify();
      return;
    }

    const note = this.inHandoffNote.value();
    if (this.handoffDestKind === "new-tab") {
      const prof = resolvePickerProfiles(this.profilesStore, this.handoffProfileId).activeProfile;
      const place = terminalPlace(this.selectedTerminal);
      const argv = buildLaunchArgv(prof, { platform: resolveTargetPlatform({ on: place.on, folder: place.folder, appPlatform: app()?.platform }) });
      if (!argv) return;
      const before = new Set((terminals() ?? []).map((t) => String(t.address ?? t.id ?? "")));
      cx.write_to_clipboard(prompt);
      run("tab.new", { ...(place.space && { space: place.space }), ...(place.folder && { folder: place.folder }), name: `Handoff · ${prof.name}`, argv });
      this.busy = true;
      this.statusMsg = `正在启动 ${prof.name} 并排队投递上下文…`;
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          let created = null;
          for (let i = 0; i < 20; i++) {
            await cx.sleep(250);
            created = (terminals() ?? []).find((t) => {
              const a = String(t.address ?? t.id ?? "");
              return a && !before.has(a) && t.state !== "exited";
            });
            if (created) break;
          }
          if (created) {
            this.sendOp({ kind: "enqueue", terminal: String(created.address ?? created.id), text: prompt });
            notify({ title: "已启动新 Agent 并入队 Handoff", body: `${prof.name} 就绪后自动投递（同时已复制剪贴板）`, level: "success", timeout: 2800 });
          } else {
            notify({ title: "已启动新 Agent", body: "上下文已复制到剪贴板，可直接粘贴", level: "info", timeout: 2600 });
          }
          this.handedNote = note;
          if (this.overlayId) closeOverlay(this.overlayId);
        } finally {
          this.busy = false;
          cx.notify();
        }
      });
      return;
    }

    const targets = (terminals() ?? []).filter((t) => t && t.state !== "exited" && String(t.address ?? t.id) !== this.selectedTerminal);
    const resolved = resolveHandoffDestination({
      targets,
      wantedTarget: this.handoffTarget,
      mode,
      restartLocks: shared(SH_RESTARTING),
      now: Date.now(),
    });
    if (!resolved.ok) {
      if (resolved.code === "no-targets" || resolved.code === "target-missing") {
        cx.write_to_clipboard(prompt);
      }
      this.error = resolved.reason;
      cx.notify();
      return;
    }
    const { dest, destAddr } = resolved;
    if (mode === "enqueue" || String(dest.status || "").toLowerCase() === "working") {
      this.sendOp({ kind: "enqueue", terminal: destAddr, text: prompt });
      notify({ title: "已加入目标 Agent 队列", body: `${dest.title || destAddr} 空闲后自动投递`, level: "success", timeout: 2600 });
      this.handedNote = note;
      if (this.overlayId) closeOverlay(this.overlayId);
      return;
    }

    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (hasActiveRestartLock(shared(SH_RESTARTING), destAddr, Date.now())) {
          throw new Error(`目标 ${dest.title || destAddr} 正在重启会话，已阻止直发。`);
        }
        const res = await hcSendClean(destAddr, prompt, cx);
        if (res.code !== 0) throw new Error((res.stderr || res.stdout || `hc send exit ${res.code}`).trim());
        notify({ title: "Handoff 已直发", body: dest.title || destAddr, level: "success", timeout: 2400 });
        this.handedNote = note;
        if (this.overlayId) closeOverlay(this.overlayId);
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  /** The folder and the machine a worktree dialog was opened for. null is this computer, also with another machine's space on the screen. */
  repoPlace() {
    const ctx = activeContext();
    return { folder: this.p.folder || ctx.folder, on: this.p.on !== undefined ? this.p.on : ctx.on };
  }

  // ---- Dialog Actions: Worktree Create

  /** The repository the dialog is about, and the setup command kept for it. */
  loadRepo(cx) {
    const { folder, on } = this.repoPlace();
    if (!folder || this.wtMain) return;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", ["--no-optional-locks", "worktree", "list", "--porcelain"], { cwd: folder, on, timeout: 30000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || "git worktree list failed").trim());
        const main = mainCheckout(r.stdout) || folder;
        this.wtSetup = { key: setupKey(main, on), saved: shared(SH_WORKTREES)?.setups?.[setupKey(main, on)] ?? "" };
        this.inSetup.set_value([this.wtSetup.saved, this.inSetup.value()].filter(Boolean).join("\n")); // someone may be typing already
        this.wtMain = main;
      } catch (e) {
        this.error = `${folder} 里读不到 Git 仓库：${e?.message ?? e}`;
      }
      cx.notify();
    });
  }

  /** The setup command is a setting: what is typed counts from the next worktree on, also when none is made now. */
  keepSetup() {
    const text = this.inSetup.value().trim();
    if (!this.wtSetup || text === this.wtSetup.saved) return;
    this.wtSetup.saved = text;
    this.sendOp({ kind: "worktree", act: "command", key: this.wtSetup.key, text });
  }

  createWorktree(cx) {
    const rawInput = this.inWtBranch.value().trim();
    const { folder, on } = this.repoPlace();
    if (!rawInput || !this.wtMain || this.busy) return;
    const picker = resolvePickerProfiles(this.profilesStore, this.wtProfileId);
    const many = this.wtStartAgent && this.wtMany, picked = many ? picker.items.filter((pf) => many.includes(pf.id)) : [this.wtStartAgent ? picker.activeProfile : null];
    const task = many ? this.inTask.value().trim() : "", batch = `wt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    if (many && (picked.length < 2 || !task)) return;
    let runs = [];
    try {
      const pull = this.wtSourceKind === "pr" ? buildPrRefspec(rawInput, this.wtForgeKind, this.wtRemote) : null;
      const base = pull?.localBranch ?? rawInput, dir = this.inWtBase.value(), ends = many ? branchEnds(picked.map((pf) => pf.name)) : [""];
      runs = picked.map((profile, i) => ({
        id: many ? `${batch}-${i}` : batch, at: Date.now(), step: "new", main: this.wtMain, cwd: folder, on: on ?? null,
        pr: pull && { remote: this.wtRemote, repo: this.p.prRepo ?? "", refspec: pull.refspec },
        branch: base + ends[i], path: computeWorktreePath(this.wtMain, many ? slugifyBranch(base).slice(0, 40) + ends[i] : base, dir),
        profile: profile?.id ?? "", name: profile?.name ?? "",
        ...(many && { group: batch, base, task, quiet: i > 0 }),
      }));
    } catch (e) {
      this.error = String(e?.message ?? e);
      cx.notify();
      return;
    }

    this.busy = true;
    this.error = null;
    this.statusMsg = `正在创建 Worktree: ${runs[0].path}…`;
    this.keepSetup();
    this.sendOp({ kind: "worktree", act: "new", runs });
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let now = [], waits = 1, seen = false;
        while (waits) {
          await cx.sleep(60);
          now = (shared(SH_WORKTREES)?.runs ?? []).filter((r) => runs.some((x) => x.id === r.id));
          seen ||= now.length > 0;
          waits = seen ? now.filter((r) => !r.error && (r.step === "new" || r.step === "make")).length : runs.length; // one taken off the list is not waited for
          if (many) this.statusMsg = `正在创建 Worktree，还剩 ${waits} 个…`;
          cx.notify();
        }
        const lost = now.filter((r) => r.error);
        if (lost.length < now.length) { // one that failed is in the list, with its task
          if (lost.length && now.some((r) => !r.error && r.step !== "done")) notify({ title: `${lost.length} 个 Worktree 没有建好，其他的继续`, body: `${lost.map((r) => r.name).join("、")}。点这里处理`, level: "warning", timeout: 60000, action: { name: `${MOD}.worktree-runs` } });
          this.inTask.set_value("");
          return this.overlayId && closeOverlay(this.overlayId);
        }
        this.error = [...new Set(now.map((r) => r.error))].join("；"); // and what was typed is still here, so the list needs no record of it
        for (const { id } of runs) this.sendOp({ kind: "worktree", act: "forget", id });
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  /** Opens the diff between what two agents made of the same task, or of one and where it began: both as they are on the disk now. */
  compareRuns(wt, other, cx) {
    if (this.busy) return;
    this.busy = true;
    this.error = null;
    this.statusMsg = "正在读取两边的改动…";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const [from, to] = await Promise.all([other ? snapshot(other.path, other.on) : wt.from, snapshot(wt.path, wt.on)]);
        this.statusMsg = null;
        if (from === to) { this.statusMsg = other ? `${other.name} 和 ${wt.name} 的文件完全一样` : `${wt.name} 还没有改动`; return; }
        const f = focused(), here = (panes() ?? []).filter((p) => p.tab === f?.tab), there = here.find((p) => p.mod === "git-diff"), beside = here.find((p) => p.pane === f.pane) ?? here[0];
        if (!beside) throw new Error("请先打开一个终端，对比会显示在它旁边");
        const source = { kind: "compare", from, to, title: `${other?.name ?? "起点"} → ${wt.name}`, sub: `${wt.base} · 含还没提交的改动` };
        setShared("git-diff.open", { tab: f.tab, root: wt.path, on: wt.on, source, at: Date.now() });
        if (there) run("pane.focus", { pane: there.pane });
        else run("pane.split", { pane: beside.pane, direction: "right", mod: "git-diff", props: { tab: f.tab } });
        if (this.overlayId) closeOverlay(this.overlayId);
      } catch (e) {
        this.statusMsg = null;
        this.error = String(e?.message ?? e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  openRun({ space, terminal: setup, agent, error }) {
    const terminal = error && setup ? setup : agent || setup;
    if (this.overlayId) closeOverlay(this.overlayId);
    run("space.select", { id: space });
    if (terminal && (panes() ?? []).some((p) => p.terminal === terminal)) run("pane.focus", { terminal });
  }

  // ---- Dialog Actions: Worktree Close & Cleanup

  loadWorktreeInspect(cx) {
    const { folder: wtPath, on } = this.repoPlace();
    if (!wtPath) return;
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let info;
        if (!on && isWinPlatform(app()?.platform)) {
          const exists = await fileExists(wtPath);
          if (!exists) {
            info = { exists: false, isWorktree: false, isMain: false, isLinked: false, top: "", commonDir: "", branch: "", headOid: "", locked: false, merged: false };
          } else {
            const git = (args) => exec("git", ["--no-optional-locks", ...args], { cwd: wtPath, timeout: 6000 }).catch(() => ({ code: 1, stdout: "" }));
            const [rev, br, head, baseRef] = await Promise.all([
              git(["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"]),
              git(["symbolic-ref", "--short", "-q", "HEAD"]),
              git(["rev-parse", "-q", "--verify", "HEAD"]),
              git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]),
            ]);
            const lines = rev.code === 0 ? rev.stdout.trim().split(/\r?\n/) : [];
            const top = lines[0]?.trim() ?? "";
            const gdir = normSlash(lines[1]?.trim() ?? "");
            const cdir = normSlash(lines[2]?.trim() ?? "");
            const isWorktree = Boolean(top);
            const isLinked = Boolean(isWorktree && gdir && cdir && gdir !== cdir && gdir.includes("/worktrees/"));
            const branch = br.code === 0 ? br.stdout.trim() : "";
            const locked = gdir ? await fileExists(`${gdir}/locked`) : false;
            let merged = false;
            if (branch) {
              const base = (baseRef.code === 0 ? baseRef.stdout.trim().replace(/^origin\//, "") : "") || "main";
              const anc = await git(["merge-base", "--is-ancestor", "HEAD", base]);
              merged = anc.code === 0;
            }
            info = {
              exists: true,
              isWorktree,
              isMain: isWorktree && !isLinked,
              isLinked,
              top,
              commonDir: cdir,
              branch,
              headOid: head.code === 0 ? head.stdout.trim() : "",
              locked,
              merged,
            };
          }
        } else {
          const boundary = `HERDR_WT_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
          const res = await exec("sh", ["-c", buildWorktreeInspectScript(), "wt-inspect", boundary, wtPath], { on, timeout: 10000 });
          if (res.code !== 0) throw new Error((res.stderr || "inspect failed").trim());
          info = parseWorktreeInspectOutput(res.stdout, boundary);
        }
        if (info.isLinked) Object.assign(info, await cleanupLoss(info, on));
        this.wtInspect = info;
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  closeSpaceOnly() {
    if (this.overlayId) closeOverlay(this.overlayId); // first: closing it later takes the keyboard from Herdr's "Close space?"
    if (this.p.space) run("space.close", { id: this.p.space });
  }

  /** `info` with the branch's own commits among the lost ones when the branch is to go too. */
  withBranchLoss(info) {
    return this.wtDeleteBranch && info?.branchCommits ? { ...info, commits: [...info.commits, ...info.branchCommits] } : info;
  }

  cleanupAndCloseWorktree(cx) {
    const shown = this.withBranchLoss(this.wtInspect);
    const plan = evaluateWorktreeCleanup(shown, { force: this.wtForce, deleteBranch: this.wtDeleteBranch, ignoredSeen: true });
    if (!plan.allowed) {
      this.error = plan.needsForce
        ? `检测到安全风险 (${plan.reasons.join(", ")})，请先勾选「强制清理」再确认。`
        : `无法清理此目录 (${plan.reasons.join(", ")})。`;
      cx.notify();
      return;
    }
    const { on } = this.repoPlace();
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const loss = await cleanupLoss(this.wtInspect, on);
        const more = losesMore(this.withBranchLoss(loss), shown);
        Object.assign(this.wtInspect, loss);
        if (more) throw new Error("还没有清理：打开后又多了会丢失的内容，请看过列表再点一次。");
        // Not from the worktree: its folder is gone when the branch's turn comes. --git-dir also suits a bare repository.
        const { commonDir } = this.wtInspect;
        const git = (args, timeout) => exec("git", ["--no-optional-locks", `--git-dir=${commonDir}`, ...args], { cwd: commonDir, on, timeout });
        const rm = await git(plan.gitWorktreeArgs, 600000); // cut off, it leaves half a folder
        if (rm.code !== 0) throw new Error((rm.stderr || rm.stdout || "git worktree remove failed").trim());
        this.sendOp({ kind: "worktree", act: "forget", path: this.wtInspect.top, on: on ?? null });
        const br = plan.gitBranchArgs && await git(plan.gitBranchArgs, 10000).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
        if (br && br.code !== 0) notify({ title: "Worktree 已删除，但分支删除失败", body: (br.stderr || br.stdout || "").trim(), level: "warning" });
        else notify({ title: "Worktree 已安全清理", body: this.wtInspect.branch || this.wtInspect.top, level: "success", timeout: 2400 });
        this.closeSpaceOnly();
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  // ---- Rendering

  fileNote(t, kind) {
    const files = shared(SH_FILES) ?? {};
    return [files[kind], files[`${kind}-unsaved`]].filter(Boolean).map((text) => div().flex_none().text_size(11).text_color(t.ansi1).child(text));
  }

  renderProfiles(t, cx) {
    const profs = this.profilesStore.profiles;
    const editing = this.editingProfileId !== null;
    return v_flex().flex_1().min_h(0).gap(10)
      .child(h_flex().items_center().justify_between()
        .child(div().font_semibold().text_size(14.5).child("Agent Launch Profiles"))
        .child(btn("ao-prof-new", "+ 新建 Profile", t, (_e, cx) => this.leaveOpenForm(cx, () => this.startEditProfile(null)), { accent: !editing })))
      .children(this.fileNote(t, "profiles"))
      .when(editing, (e) => e.child(v_flex().p(10).gap(7).rounded(7).bg(t.surface).border_1().border_color(t.border)
        .child(h_flex().gap(8)
          .child(v_flex().flex_1().gap(3).child(div().text_size(11).text_color(t.dim).child("名称"))
            .child(frame(h_flex().h(26).px(7).items_center().rounded(5).bg(t.background).border_1().border_color(t.input), "ao-f-inName", this.inName).child(Input.new(this.inName).flex_1().min_w(0).text_size(12))))
          .child(v_flex().flex_1().gap(3).child(div().text_size(11).text_color(t.dim).child("命令 (CLI)"))
            .child(frame(h_flex().h(26).px(7).items_center().rounded(5).bg(t.background).border_1().border_color(t.input), "ao-f-inCmd", this.inCmd).child(Input.new(this.inCmd).flex_1().min_w(0).text_size(12)))))
        .child(v_flex().gap(3).child(div().text_size(11).text_color(t.dim).child("参数 (Args)"))
          .child(frame(v_flex().flex_none(), "ao-f-inArgs", this.inArgs).child(Textarea.new(this.inArgs).h(44).px(7).py(4).rounded(5).bg(t.background).border_1().border_color(t.input))))
        .child(v_flex().gap(3).child(div().text_size(11).text_color(t.dim).child("环境变量 (可选，每行 KEY=VALUE)"))
          .child(frame(v_flex().flex_none(), "ao-f-inEnv", this.inEnv).child(Textarea.new(this.inEnv).h(44).px(7).py(4).rounded(5).bg(t.background).border_1().border_color(t.input))))
        .child(h_flex().justify_end().gap(6)
          .child(btn("ao-prof-cancel", "取消", t, (_e, cx) => this.leaveOpenForm(cx)))
          .child(btn("ao-prof-save", "保存 Profile", t, (_e, cx) => this.saveProfileEdit(cx), { accent: true })))))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("ao-profiles-scroll").absolute().inset_0().overflow_y_scroll().gap(6)
          .children(profs.map((pf) => {
            const isDef = pf.id === this.profilesStore.defaultId;
            const saved = () => this.profilesStore.profiles.find((x) => x.id === pf.id) ?? pf; // the form may just have saved it
            return h_flex().flex_none().p(8).gap(8).items_center().rounded(6).bg(t.surface)
              .child(v_flex().flex_1().min_w(0).gap(2)
                .child(h_flex().gap(6).items_center()
                  .child(div().font_medium().truncate().child(pf.name))
                  .child(div().px(5).rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(pf.badge))
                  .when(isDef, (x) => x.child(div().px(5).rounded(4).bg(t.raised).text_size(10).text_color(t.ansi2).child("默认"))))
                .child(div().text_size(11).text_color(t.dim).truncate().child(joinArgs([pf.command, ...(pf.args ?? [])]))))
              .child(btn(`ao-pf-run-${pf.id}`, "▶ 启动", t, (_e, cx) => this.leaveOpenForm(cx, () => this.launchProfileNow(saved())), { accent: true }))
              .when(!isDef, (x) => x.child(btn(`ao-pf-def-${pf.id}`, "设默认", t, (_e, cx) => this.setDefaultProfile(pf.id, cx))))
              .child(btn(`ao-pf-ed-${pf.id}`, "编辑", t, (_e, cx) => this.leaveOpenForm(cx, () => this.startEditProfile(saved()))))
              .child(btn(`ao-pf-del-${pf.id}`, "删", t, (_e, cx) => this.removeProfile(pf.id, cx), { danger: true }));
          })))
        .child(scrollLane("ao-profiles-scroll")));
  }

  renderQueue(t, cx) {
    const liveTerms = (terminals() ?? []).filter((x) => x && x.state !== "exited");
    if (!this.selectedTerminal && liveTerms[0]) this.selectedTerminal = String(liveTerms[0].address ?? liveTerms[0].id);
    const qState = shared(SH_QSTATE)?.byTerminal?.[this.selectedTerminal] ?? { items: [], paused: false, inFlight: false, lastStatus: "", lastError: null };
    const curTerm = liveTerms.find((x) => String(x.address ?? x.id) === this.selectedTerminal);
    const st = String(curTerm?.status || qState.lastStatus || "").toLowerCase();
    const waiting = qState.items.length > 0 && !qState.paused && qState.waiting;
    const heirs = qState.gone ? liveTerms.filter(isAgentTerminal) : [];
    const goneTerms = Object.entries(shared(SH_QSTATE)?.byTerminal ?? {}).filter(([, q]) => q.gone);
    const pick = (addr, label, cnt) => pill(`ao-qt-${addr.replace(/[^a-zA-Z0-9_-]/g, "_")}`, `${label}${cnt ? ` (${cnt})` : ""}`, t, addr === this.selectedTerminal,
      (_e, cx) => { this.selectedTerminal = addr; cx.notify(); });
    if (this.edit && !this.editedItem() && !this.leavingEdit) {
      this.leavingEdit = true;
      cx.spawn(async (cx) => { await cx.sleep(0); this.leavingEdit = false; if (this.edit && !this.editedItem()) this.dropEdit(); cx.notify(); });
    }
    const kind = limitKind(curTerm), held = qState.items[0]?.wait;
    const until = ({ at, seen }) => at ? `等额度恢复：${clock(at)} 后自动发` : !kind ? "等额度恢复：Claude 或 Codex 回到这个终端后再读时间" : !seen ? "等额度恢复：正在读取时间…" : `等额度恢复：还不知道 ${AGENT[kind]} 什么时候恢复，读到后自动发`;
    const canSend = isAgentTerminal(curTerm) && st !== "blocked" && !qState.inFlight;
    const statusLabel = qState.gone === "away" ? "终端不在线，机器连不上。指令都留着，回来后由你恢复队列" : qState.gone ? `终端已关闭，指令会保留 ${GONE_KEEP_DAYS} 天` : st === "blocked" ? "blocked（等待确认，队列自动暂停等待）" : st === "working" ? "working（忙碌中，空闲后自动投递）" : !st ? "未检测到 Agent（检测到空闲的 Agent 后自动投递）" : held && !qState.paused ? "第一条在等额度恢复" : st === "error" ? "error（上一轮出错，队列先不发。看一眼终端，再点「现在发送」）" : waiting || "idle / done（就绪）";

    return v_flex().flex_1().min_h(0).gap(9)
      .child(h_flex().items_center().justify_between()
        .child(div().font_semibold().text_size(14.5).child("Prompt Queue · 终端指令排队"))
        .child(h_flex().gap(6)
          .child(btn("ao-q-pause", qState.paused ? "▶ 恢复队列" : "⏸ 暂停队列", t, (_e, cx) => {
            this.sendOp({ kind: "pause", terminal: this.selectedTerminal, paused: !qState.paused, seen: qState.lastError });
            cx.notify();
          }, { enabled: Boolean(this.selectedTerminal) }))
          .child(btn("ao-q-clear", "清空", t, (_e, cx) => this.removeQueued({ kind: "clear", ids: qState.items.map((x) => x.id) }, qState.items, 0, cx), { enabled: qState.items.length > 0, danger: true }))))
      .children(this.fileNote(t, "queues"))
      .child(h_flex().id("ao-queue-targets").flex_none().max_h(80).overflow_y_scroll().gap(5).items_center().flex_wrap()
        .child(div().text_size(11).text_color(t.dim).child("目标终端:"))
        .children(liveTerms.map((tm) => [tm, String(tm.address ?? tm.id)]).filter(([tm, addr]) => isAgentTerminal(tm) || addr === this.selectedTerminal || shared(SH_QCOUNTS)?.[addr])
          .map(([tm, addr]) => pick(addr, tm.title || addr, shared(SH_QCOUNTS)?.[addr]?.count)))
        .children(goneTerms.map(([addr, q]) => pick(addr, `${q.title || addr} · ${q.gone === "away" ? "不在线" : "已关闭"}`, q.items.length))))
      .child(div().text_size(11).text_color(st === "blocked" ? t.ansi1 : t.dim).child(`状态: ${statusLabel}${qState.inFlight ? " · 正在投递…" : ""}`))
      .when(heirs.length > 0, (e) => e.child(h_flex().gap(5).items_center().flex_wrap()
        .child(div().text_size(11).text_color(t.dim).child("全部转给:"))
        .children(heirs.map((tm) => {
          const to = String(tm.address ?? tm.id);
          return pill(`ao-qm-${to.replace(/[^a-zA-Z0-9_-]/g, "_")}`, tm.title || to, t, false, (_e, cx) => {
            this.sendOp({ kind: "move-queue", terminal: this.selectedTerminal, to, seen: qState.lastError });
            this.selectedTerminal = to;
            cx.notify();
          });
        }))))
      .when(Boolean(qState.lastError) && !qState.gone, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`上次错误: ${qState.lastError}`)))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("ao-queue-scroll").absolute().inset_0().overflow_y_scroll().gap(6)
          .when(!qState.items.length, (e) => e.child(div().text_color(t.dim).text_size(12).child("当前队列为空。在下方输入指令加入队列，Agent 忙完进入 idle/done 后将自动按 FIFO 顺序发送。")))
          .children(qState.items.map((it, idx) => (this.edit?.id === it.id ? v_flex().flex_none().p(8).gap(6).rounded(6).bg(t.surface)
            .child(frame(v_flex().flex_none(), "ao-f-inEdit", this.inEdit).child(Textarea.new(this.inEdit).h(84).px(8).py(6).rounded(6).bg(t.background).border_1().border_color(t.input)))
            .child(h_flex().justify_end().gap(6).items_center()
              .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child("改完之前不会发出"))
              .child(btn(`ao-qx-${it.id}`, "取消", t, (_e, cx) => this.leaveOpenForm(cx)))
              .child(btn(`ao-qs-${it.id}`, "保存", t, (_e, cx) => this.saveEdit(cx), { enabled: Boolean(this.inEdit.value().trim()), accent: true }))) : h_flex().flex_none().p(8).gap(6).items_center().rounded(6).bg(t.surface)
            .child(div().flex_none().w(20).text_size(11).text_color(t.dim).child(`#${idx + 1}`))
            .child(v_flex().flex_1().min_w(0).child(div().text_size(12).truncate().child(it.text))
              .when(Boolean(it.wait), (e) => e.child(div().text_size(10.5).text_color(t.dim).truncate().child(until(it.wait)))))
            .child(btn(`ao-qu-${it.id}`, "↑", t, (_e, cx) => { this.sendOp({ kind: "move", terminal: this.selectedTerminal, itemId: it.id, delta: -1 }); cx.notify(); }, { enabled: idx > 0 }))
            .child(btn(`ao-qd-${it.id}`, "↓", t, (_e, cx) => { this.sendOp({ kind: "move", terminal: this.selectedTerminal, itemId: it.id, delta: 1 }); cx.notify(); }, { enabled: idx < qState.items.length - 1 }))
            .when(Boolean(kind || it.wait), (e) => e.child(btn(`ao-qw-${it.id}`, it.wait ? "不等了" : "等额度", t, (_e, cx) => { this.sendOp({ kind: "wait", terminal: this.selectedTerminal, itemId: it.id, on: !it.wait }); cx.notify(); })))
            .child(btn(`ao-qe-${it.id}`, "编辑", t, (_e, cx) => this.leaveOpenForm(cx, () => this.startEdit(it)), { enabled: !this.edit }))
            .child(btn(`ao-qn-${it.id}`, "现在发送", t, (_e, cx) => { this.sendOp({ kind: "send-now", terminal: this.selectedTerminal, itemId: it.id, seen: qState.lastError }); cx.notify(); }, { enabled: canSend }))
            .child(btn(`ao-qr-${it.id}`, "删", t, (_e, cx) => this.removeQueued({ kind: "remove", itemId: it.id }, [it], idx, cx), { danger: true }))))))
        .child(scrollLane("ao-queue-scroll")))
      .child(frame(v_flex().flex_none(), "ao-f-inQueueText", this.inQueueText).child(Textarea.new(this.inQueueText).h(64).px(8).py(6).rounded(6).bg(t.background).border_1().border_color(t.input)))
      .child(h_flex().justify_end().items_center().gap(6)
        .when(Boolean(kind), (e) => e.child(pill("ao-q-wait", this.waitNew ? "✓ 额度恢复后再发" : "□ 额度恢复后再发", t, Boolean(this.waitNew), (_e, cx) => { this.waitNew = !this.waitNew; cx.notify(); })))
        .child(btn("ao-q-enq", `＋ 加入排队 (${isWinPlatform(app()?.platform) ? "Ctrl+Enter" : "Cmd+Enter"})`, t, (_e, cx) => this.enqueueFromInput(cx), { enabled: Boolean(this.selectedTerminal && this.inQueueText.value().trim()), accent: true })));
  }

  renderHandoff(t, cx) {
    const liveTerms = (terminals() ?? []).filter((x) => x && x.state !== "exited");
    const destTerms = liveTerms.filter((x) => isAgentTerminal(x) && String(x.address ?? x.id) !== this.selectedTerminal);
    if (!this.handoffTarget && destTerms[0]) this.handoffTarget = String(destTerms[0].address ?? destTerms[0].id);
    const preview = this.rebuildHandoffPreview();

    return v_flex().flex_1().min_h(0).gap(9)
      .child(h_flex().flex_none().items_center().justify_between()
        .child(div().font_semibold().text_size(14.5).child("Agent Handoff · 一键上下文交接"))
        .child(btn("ao-ho-ref", this.busy ? "采集中…" : "↻ 重新采集", t, (_e, cx) => this.loadHandoffContext(cx), { enabled: !this.busy })))
      .child(h_flex().flex_none().gap(6).items_center()
        .child(div().text_size(11).text_color(t.dim).child("交接方式:"))
        .child(pill("ao-ho-existing", "发给已有 Agent", t, this.handoffDestKind === "existing", (_e, cx) => { this.handoffDestKind = "existing"; cx.notify(); }))
        .child(pill("ao-ho-newtab", "按 Profile 新开 Agent", t, this.handoffDestKind === "new-tab", (_e, cx) => { this.handoffDestKind = "new-tab"; cx.notify(); })))
      .when(this.handoffDestKind === "existing", (e) => e.child(h_flex().flex_none().gap(5).items_center().flex_wrap()
        .child(div().text_size(11).text_color(t.dim).child("目标 Agent:"))
        .when(!destTerms.length, (x) => x.child(div().text_size(11).text_color(t.muted).child("无其他运行中 Agent（可切换「按 Profile 新开」或复制）")))
        .children(destTerms.slice(0, 5).map((tm) => {
          const addr = String(tm.address ?? tm.id);
          return pill(`ao-hd-${addr.replace(/[^a-zA-Z0-9_-]/g, "_")}`, `${tm.title || addr} (${tm.status || "idle"})`, t, addr === this.handoffTarget,
            (_e, cx) => { this.handoffTarget = addr; cx.notify(); });
        }))))
      .when(this.handoffDestKind === "new-tab", (e) => {
        const picker = resolvePickerProfiles(this.profilesStore, this.handoffProfileId);
        const listH = Math.min(84, Math.max(28, Math.ceil(picker.items.length / 3) * 28));
        return e.child(v_flex().flex_none().gap(4)
          .child(h_flex().items_center().justify_between()
            .child(div().text_size(11).text_color(t.dim).child(`启动 Profile${picker.activeProfile ? ` · 已选: ${picker.activeProfile.name}` : ""}`))
            .when(picker.items.length > 6, (x) => x.child(div().text_size(10.5).text_color(t.dim).child(`共 ${picker.items.length} 项 · 可滚动`))))
          .child(div().h(listH).relative()
            .child(v_flex().id("ao-handoff-profiles-scroll").absolute().inset_0().overflow_y_scroll().pr(8)
              .child(h_flex().gap(5).flex_wrap()
                .children(picker.items.map((pf) => pill(
                  `ao-hp-${pf.id}`,
                  pf.id === picker.defaultId ? `★ ${pf.name}` : pf.name,
                  t,
                  pf.id === picker.activeId,
                  (_e, cx) => { this.handoffProfileId = pf.id; cx.notify(); },
                )))))
            .child(scrollLane("ao-handoff-profiles-scroll"))));
      })
      .child(frame(v_flex().flex_none(), "ao-f-inHandoffNote", this.inHandoffNote).child(Textarea.new(this.inHandoffNote).h(54).px(8).py(5).rounded(6).bg(t.background).border_1().border_color(t.input)))
      .child(div().flex_1().min_h(0).relative().rounded(6).bg(t.surface).border_1().border_color(t.border)
        .child(v_flex().id("ao-handoff-scroll").absolute().inset_0().overflow_y_scroll().p(8)
          .child(div().text_size(11).text_color(t.muted).child(preview || "正在采集最近终端输出与 Git 摘要…")))
        .child(scrollLane("ao-handoff-scroll")))
      .child(h_flex().justify_end().gap(6)
        .child(btn("ao-ho-copy", "复制上下文", t, (_e, cx) => this.executeHandoff("copy", cx)))
        .when(this.handoffDestKind === "existing" && destTerms.length > 0, (e) =>
          e.child(btn("ao-ho-enq", "入队等待空闲", t, (_e, cx) => this.executeHandoff("enqueue", cx))))
        .child(btn("ao-ho-send", this.handoffDestKind === "new-tab" ? "⚡ 新开 Agent 并交接" : "⚡ 立即交接", t,
          (_e, cx) => this.executeHandoff("send", cx), { enabled: !this.busy && (this.handoffDestKind === "new-tab" || destTerms.length > 0), accent: true })));
  }

  renderWorktreeCreate(t, cx) {
    const { folder, on } = this.repoPlace(), repoRoot = this.wtMain || folder;
    const raw = this.inWtBranch.value().trim(), runs = shared(SH_WORKTREES)?.runs ?? [];
    const many = this.wtStartAgent && this.wtMany, picker = resolvePickerProfiles(this.profilesStore, this.wtProfileId);
    let previewPath = "";
    try {
      if (raw) {
        const slug = this.wtSourceKind === "pr" ? buildPrRefspec(raw, this.wtForgeKind, this.wtRemote).localBranch : raw;
        previewPath = computeWorktreePath(repoRoot, slug, this.inWtBase.value());
      }
    } catch {}

    return v_flex().flex_1().min_h(0).justify_between().gap(8)
      .child(v_flex().flex_none().gap(8)
        .child(h_flex().flex_none().items_center().justify_between()
          .child(div().font_semibold().text_size(14.5).child("新建隔离 Worktree Space"))
          .when(runs.length > 0, (e) => e.child(pill("ao-wt-runs", `列表 (${runs.length})`, t, false, (_e, cx) => { this.mode = "worktree-runs"; this.error = null; cx.notify(); }))))
        .children(this.fileNote(t, "worktrees"))
        .child(div().flex_none().text_size(11).text_color(t.dim).truncate().child(`主仓库: ${repoRoot}${on ? ` (${on})` : ""}`))
        .child(h_flex().flex_none().gap(6).items_center()
          .child(div().text_size(11).text_color(t.dim).child("来源:"))
          .child(pill("ao-wt-branch", "分支 (新建/已有)", t, this.wtSourceKind === "branch", (_e, cx) => { this.wtSourceKind = "branch"; cx.notify(); }))
          .child(pill("ao-wt-pr", "PR / MR 编号", t, this.wtSourceKind === "pr", (_e, cx) => { this.wtSourceKind = "pr"; cx.notify(); }))
          .when(this.wtSourceKind === "pr", (e) => e
            .child(pill("ao-wt-gh", "GitHub PR", t, this.wtForgeKind === "github", (_e, cx) => { this.wtForgeKind = "github"; cx.notify(); }))
            .child(pill("ao-wt-gl", "GitLab MR", t, this.wtForgeKind === "gitlab", (_e, cx) => { this.wtForgeKind = "gitlab"; cx.notify(); }))))
        .child(v_flex().flex_none().gap(3)
          .child(div().flex_none().text_size(11).text_color(t.dim).child(this.wtSourceKind === "pr" ? `PR / MR 编号（从远端 ${this.wtRemote}${this.p.prRepo ? ` · ${this.p.prRepo}` : ""} 拉取）` : "分支名称"))
          .child(frame(h_flex().flex_none().h(28).px(8).items_center().rounded(6).bg(t.background).border_1().border_color(t.input), "ao-f-inWtBranch", this.inWtBranch).child(Input.new(this.inWtBranch).flex_1().min_w(0).text_size(12.5))))
        .child(v_flex().flex_none().gap(3)
          .child(div().flex_none().text_size(11).text_color(t.dim).child("Worktree 存放父目录（可选，留空放主仓库同级）"))
          .child(frame(h_flex().flex_none().h(28).px(8).items_center().rounded(6).bg(t.background).border_1().border_color(t.input), "ao-f-inWtBase", this.inWtBase).child(Input.new(this.inWtBase).flex_1().min_w(0).text_size(12))))
        .child(div().flex_none().text_size(11).text_color(previewPath ? t.ansi2 : t.dim).truncate().child(`目标路径: ${previewPath || "填好分支后显示"}${previewPath && many ? "-<Agent 名>" : ""}`))
        .child(v_flex().flex_none().gap(3)
          .child(div().flex_none().text_size(11).text_color(t.dim).child("初始化命令（可选，存在这台电脑，这个仓库以后都用它；成功后才启动 Agent）"))
          .child(frame(v_flex().flex_none(), "ao-f-inSetup", this.inSetup).child(Textarea.new(this.inSetup).h(48).px(8).py(4).rounded(6).bg(t.background).border_1().border_color(t.input))))
        .child(v_flex().flex_none().gap(5)
          .child(h_flex().flex_none().gap(6).items_center().justify_between()
            .child(pill("ao-wt-auto", this.wtStartAgent ? "✓ 创建后自动拉起 Agent" : "□ 仅创建 Space", t, this.wtStartAgent,
              (_e, cx) => { this.wtStartAgent = !this.wtStartAgent; cx.notify(); }))
            .when(this.wtStartAgent, (x) => x
              .child(pill("ao-wt-many", many ? "✓ 同一任务给多个 Agent" : "□ 同一任务给多个 Agent", t, Boolean(many),
                (_e, cx) => { this.wtMany = many ? null : [picker.activeId]; cx.notify(); }))
              .child(div().flex_1().min_w(0).text_size(10.5).text_color(t.dim).truncate().child(
                `${many ? `已选 ${many.length} 个（2 到 ${MANY} 个），各有自己的分支和 Space` : picker.activeProfile ? `已选: ${picker.activeProfile.name}` : ""}${picker.items.length > 6 ? ` · 共 ${picker.items.length} 项可滚动` : ""}`,
              ))))
          .when(this.wtStartAgent, (e) => {
            const listH = Math.min(84, Math.max(28, Math.ceil(picker.items.length / 3) * 28));
            return e.child(div().flex_none().h(listH).relative()
              .child(v_flex().id("ao-wt-profiles-scroll").absolute().inset_0().overflow_y_scroll().pr(8)
                .child(h_flex().gap(5).flex_wrap()
                  .children(picker.items.map((pf) => pill(
                    `ao-wp-${pf.id}`,
                    pf.id === picker.defaultId ? `★ ${pf.name}` : pf.name,
                    t,
                    many ? many.includes(pf.id) : pf.id === picker.activeId,
                    (_e, cx) => {
                      if (!many) this.wtProfileId = pf.id;
                      else if (many.includes(pf.id)) this.wtMany = many.filter((id) => id !== pf.id);
                      else if (many.length < MANY) this.wtMany = [...many, pf.id];
                      cx.notify();
                    },
                  )))))
              .child(scrollLane("ao-wt-profiles-scroll")));
          }))
        .when(Boolean(many), (e) => e.child(v_flex().flex_none().gap(3)
          .child(div().flex_none().text_size(11).text_color(t.dim).child("任务（Agent 准备好以后自动发给它）"))
          .child(frame(v_flex().flex_none(), "ao-f-inTask", this.inTask).child(Textarea.new(this.inTask).h(64).px(8).py(4).rounded(6).bg(t.background).border_1().border_color(t.input))))))
      .child(h_flex().flex_none().justify_end().gap(6)
        .child(btn("ao-wt-create-go", this.busy ? "创建中…" : many ? `⚡ 创建 ${many.length} 个 Worktree Space` : "⚡ 创建 Worktree Space", t, (_e, cx) => this.createWorktree(cx),
          { enabled: !this.busy && Boolean(raw && this.wtMain) && (!many || (many.length > 1 && Boolean(this.inTask.value().trim()))), accent: true })));
  }

  renderWorktreeRuns(t) {
    const runs = [...shared(SH_WORKTREES)?.runs ?? []].reverse(), live = terminals() ?? [], open = new Set((spaces() ?? []).map((s) => s.id));
    const act = (id, label, wt, op, opts) => btn(`${id}-${wt.id}`, label, t, (_e, cx) => { this.sendOp({ kind: "worktree", act: op, id: wt.id }); cx.notify(); }, opts);
    const says = (wt) => {
      if (wt.error) return `${wt.error}${wt.step === "setup" ? "。要改命令，在「新建 Worktree」里改好，再点重新运行" : ""}`;
      if (wt.step !== "done") return `${STEPS[wt.step]}…`;
      if (!wt.agent) return "已建好";
      if (wt.task && shared(SH_QSTATE)?.byTerminal?.[wt.agent]?.items.some((x) => x.id === wt.id)) return "任务在排队，Agent 空闲后自动发出";
      return { working: "Agent 正在工作", blocked: "Agent 在等你确认", idle: "Agent 空闲", done: "Agent 做完了" }[extractTerminalStatus(live.find((x) => x.address === wt.agent))] ?? "Agent 已启动";
    };
    return v_flex().flex_1().min_h(0).gap(9)
      .child(div().flex_none().font_semibold().text_size(14.5).child("Worktree 列表"))
      .children(this.fileNote(t, "worktrees"))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("ao-runs-scroll").absolute().inset_0().overflow_y_scroll().gap(6)
          .when(!runs.length, (e) => e.child(div().text_color(t.dim).text_size(12).child("还没有。从「新建 Worktree」建的会列在这里。")))
          .children(runs.map((wt) => v_flex().flex_none().p(8).gap(6).rounded(6).bg(t.surface)
            .child(h_flex().gap(6).items_center()
              .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().child(`${wt.branch}${wt.name ? ` · ${wt.name}` : ""}${wt.on ? ` · ${wt.on}` : ""}`))
              .when(wt.step === "setup", (e) => e
                .when(Boolean(wt.error), (x) => x.child(act("ao-wr-again", "重新运行", wt, "again")))
                .child(act("ao-wr-skip", wt.error ? "直接启动 Agent" : "不等了，启动 Agent", wt, "skip")))
              .when(Boolean(wt.error) && wt.step !== "setup", (e) => e.child(act("ao-wr-again", "重试", wt, "again")))
              .child(btn(`ao-wr-open-${wt.id}`, wt.error && wt.terminal ? "打开输出" : "打开", t, () => this.openRun(wt), { enabled: open.has(wt.space), accent: true }))
              .when(Boolean(wt.error) || wt.step === "done", (e) => e.child(act("ao-wr-gone", "移出列表", wt, "forget"))))
            .child(div().text_size(11).text_color(wt.error ? t.ansi1 : t.dim).child(says(wt)))
            .when(Boolean(wt.group) && Boolean(wt.space), (e) => e.child(h_flex().gap(5).items_center().flex_wrap()
              .child(div().text_size(11).text_color(t.dim).child("对比:"))
              .children([null, ...runs.filter((r) => r.group === wt.group && r !== wt && r.space).reverse()].map((other) => pill(`ao-wr-cmp-${wt.id}-${other?.id ?? "from"}`, other?.name ?? "任务开始时", t, false, (_e, cx) => this.compareRuns(wt, other, cx)))))))))
        .child(scrollLane("ao-runs-scroll")));
  }

  renderWorktreeClose(t, cx) {
    const info = this.withBranchLoss(this.wtInspect);
    const own = info?.branchCommits?.length ?? 0;
    const plan = info ? evaluateWorktreeCleanup(info, { force: this.wtForce, deleteBranch: this.wtDeleteBranch, ignoredSeen: true }) : null;
    const lost = info?.isLinked ? lossCount(info) : 0;
    return v_flex().flex_1().min_h(0).gap(10)
      .child(div().flex_none().font_semibold().text_size(14.5).child("关闭并清理 Worktree Space"))
      .child(div().flex_none().text_size(11.5).text_color(t.dim).truncate().child(`路径: ${this.p.folder || ""}`))
      .when(this.busy && !info, (e) => e.child(div().text_size(12).text_color(t.muted).child("正在检测 Worktree 脏状态、锁与分支合并情况…")))
      .when(Boolean(info), (e) => e.child(v_flex().p(10).gap(5).rounded(6).bg(t.surface).border_1().border_color(t.border)
        .child(div().text_size(12).child(`分支: ${info.branch || "(detached)"} · ${info.isLinked ? "Linked Worktree" : "主仓库（禁止移除）"}`))
        .when(info.isLinked, (x) => x.child(div().text_size(11.5).text_color(lost ? t.ansi1 : t.ansi2)
          .child(lost ? `⚠ 清理会永久删除下面 ${lost} 项，不进废纸篓` : "✓ 工作区干净，没有会丢失的文件或提交")))
        .when(info.locked, (x) => x.child(div().text_size(11.5).text_color(t.ansi1).child(`⚠ 已锁定${info.lockReason ? `：${info.lockReason}` : ""}。可能有人或程序还在用它，确定不用了再强制清理`)))
        .when(info.submodules, (x) => x.child(div().text_size(11.5).text_color(t.blocked).child("⚠ 里面有子模块，Git 只肯强制清理")))
        .when(Boolean(info.branch), (x) => x.child(div().text_size(11.5).text_color(info.merged && !own ? t.ansi2 : t.blocked)
          .child(own ? `⚠ 有 ${own} 个提交只在这个分支上，删除分支就会丢失` : info.merged ? "✓ 分支已合并至默认分支" : "⚠ 分支尚未合并至默认分支")))))
      .when(Boolean(info?.isLinked), (e) => e.child(h_flex().gap(8).flex_wrap()
        .when(Boolean(info.branch), (x) => x.child(pill("ao-wt-delbr", this.wtDeleteBranch ? "✓ 同时删除本地分支" : "□ 同时删除本地分支", t, this.wtDeleteBranch,
          (_e, cx) => { this.wtDeleteBranch = !this.wtDeleteBranch; cx.notify(); })))
        .when(Boolean(plan?.needsForce || this.wtForce), (x) => x.child(pill("ao-wt-force", this.wtForce ? "✓ 强制清理 (--force)" : "□ 强制清理 (--force)", t, this.wtForce,
          (_e, cx) => { this.wtForce = !this.wtForce; cx.notify(); })))))
      .child(lost ? lossList(t, info) : div().flex_1())
      .child(h_flex().flex_none().justify_end().gap(6)
        .child(btn("ao-wt-space-only", "仅关闭 Space", t, () => this.closeSpaceOnly()))
        .child(btn("ao-wt-rm", this.busy ? "清理中…" : lost ? `永久删除 ${lost} 项并清理` : "关闭并清理 Worktree", t, (_e, cx) => this.cleanupAndCloseWorktree(cx),
          { enabled: !this.busy && Boolean(plan?.allowed), danger: true })));
  }

  render(cx) {
    if (!this.mode) {
      // Subscribe to shared bus keys so cross-mod open & queue ops execute in 1 frame (<16ms).
      const openReq = shared(SH_OPEN);
      const ops = shared(SH_QOP);
      const hasWork = Boolean(
        (openReq && openReq.at && openReq.at !== this.lastOpenSeq)
        || (this.ready && Array.isArray(ops) && ops.length > 0) // else it would draw again and again until the files are read
        || (this.ready && ops && !Array.isArray(ops) && ops.kind),
      );
      if (hasWork && !this._busScheduled && !checking()) {
        this._busScheduled = true;
        cx.spawn(async (cx) => {
          await cx.sleep(0);
          this._busScheduled = false;
          this.drainSharedBus(cx);
          cx.notify();
        });
      }
      return div(); // 0px headless controller
    }
    const liveGen = shared(SH_DGEN);
    if (this.p.dialogGen && liveGen && liveGen !== this.p.dialogGen && this.overlayId) {
      if (!this._closing) {
        this._closing = true;
        cx.spawn(async (cx) => { await cx.sleep(0); this.leaveTyped(); closeOverlay(this.overlayId); });
      }
      return div();
    }
    // A dialog opened over another is there before that one closes and leaves its text.
    if (shared(SH_TYPED) && !this.left) cx.spawn(async (cx) => { await cx.sleep(0); this.takeTyped(); cx.notify(); });
    if (this.mode === "profiles" && this.editingProfileId === null && !this.edit) openKept(this, SH_DRAFTS, cx, (kept) => this.openKeptProfile(kept));
    const t = theme();
    const switchMode = (nextMode, cx) => {
      if (this.mode === nextMode) return;
      this.mode = nextMode;
      this.error = null;
      this.statusMsg = null;
      if (nextMode === "handoff") this.loadHandoffContext(cx);
      else if (nextMode === "worktree-close") this.loadWorktreeInspect(cx);
      else if (nextMode === "worktree-create") this.loadRepo(cx);
      cx.notify();
    };
    return v_flex().id("agent-orchestrator-dialog").track_focus(this.handle).relative().size_full().min_w(0).min_h(0).p(14).gap(8)
      .rounded(10).bg(t.popover).text_color(t.foreground).text_size(12.5)
      .key_context("LeaveForm").on_action(`${MOD}.leave-form`, (_e, cx) => this.closeDialog(cx))
      .on_key_down((e, cx) => {
        if (leaveKey(this, e, cx)) return;
        if (e.key === "escape" && this.overlayId) { this.closeDialog(cx); cx.stop_propagation(); }
      })
      .when(this.genericOverlay, (el) => el.child(h_flex().flex_none().gap(6).flex_wrap().pb(4).border_b(1).border_color(t.border)
        .child(pill("ao-tab-profiles", "Profiles", t, this.mode === "profiles", (_e, cx) => switchMode("profiles", cx)))
        .child(pill("ao-tab-queue", "Prompt Queue", t, this.mode === "queue", (_e, cx) => switchMode("queue", cx)))
        .child(pill("ao-tab-handoff", "Handoff", t, this.mode === "handoff", (_e, cx) => switchMode("handoff", cx)))
        .child(pill("ao-tab-wt-new", "新建 Worktree", t, this.mode === "worktree-create", (_e, cx) => switchMode("worktree-create", cx)))
        .child(pill("ao-tab-wt-runs", "Worktree 列表", t, this.mode === "worktree-runs", (_e, cx) => switchMode("worktree-runs", cx)))
        .child(pill("ao-tab-wt-rm", "清理 Worktree", t, this.mode === "worktree-close", (_e, cx) => switchMode("worktree-close", cx)))))
      .child(
        this.mode === "profiles" ? this.renderProfiles(t, cx)
          : this.mode === "queue" ? this.renderQueue(t, cx)
            : this.mode === "handoff" ? this.renderHandoff(t, cx)
              : this.mode === "worktree-create" ? this.renderWorktreeCreate(t, cx)
                : this.mode === "worktree-runs" ? this.renderWorktreeRuns(t)
                  : this.renderWorktreeClose(t, cx),
      )
      .when(Boolean(this.error), (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi1).child(this.error)))
      .child(h_flex().flex_none().gap(8).items_center().justify_end()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.ansi2).child((!this.error && this.statusMsg) || "")) // in this row, so that it moves nothing
        .child(btn("ao-close", "关闭 (Esc)", t, (_e, cx) => this.closeDialog(cx))))
      .when(Boolean(this.undo), (e) => e.child(this.undoBar(t)))
      .when(Boolean(this.leaving), (e) => e.child(leaveQuestion(this, t)));
  }
}
