// Herdr Prompt Manager (Dual-Mode: Right Sidebar Drawer + Resizable 3-Pane Wide Workspace).
// - Pure local JSON truth (~/.config/herdr-app/data/prompt-manager/prompts.json) with portable JSON/Markdown import & export.
// - Instant O(1) SWR cache, variable fill-in ({{var}} / 【var】), multi-variant switcher, 1-click Copy & Paste-to-Terminal (no auto-Enter).
// - Strictly Zero-CLS (all overlays .absolute() with GPUI click-through guards), True 1-Frame Optimistic UI + 8s Undo.

import { View, div, svg } from "gpui-kit";
import {
  v_flex, h_flex, Input, InputState, Textarea, TextareaState, TextView,
  ScrollHandle, v_virtual_list, VirtualListScrollHandle,
} from "gpui-base";
import {
  appHome, checking, exec, focused, home, nextCommand, notify, panes, props, run, setShared, settings, shared, spaces, theme, window as app, writeTextFile,
} from "herdr";
import {
  applyPromptUsageBump, buildPromptNavModel, buildPromptPlan, computePromptLayout, extractVariables, findPromptMatchSnippet, inferLang, isRowMenuBadgeHit, listTrash, prepareTrash,
  mergeUndoState, nextPromptId, normalizePrompt, normalizeStore, preparePrompts, promptBodyMarkdown,
  renderPromptTemplate, slugifyCategoryId, todayIso, toggleBatchKey,
} from "./core.js";
import { formSaved, keepDraft, leaveForm, leaveKey, leaveQuestion, openKept } from "./leave-guard.js";
import { findNodeBin } from "./platform-runtime.js";
import { findToolBin } from "./tool-bin.js";
import { scrollLane } from "./scroll-lane.js";

const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;
const CACHE_KEY = "__herdrPromptManagerCache";
const DRAFTS_KEY = "prompt-manager.drafts"; // texts of editors that were closed unsaved (leave-guard.js)
const ROW_H = 62;
const CAT_ROW_H = 28;
const MAX_VAR_SLOTS = 12;
const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };

const cacheState = (globalThis[CACHE_KEY] ??= { store: null, loaded: false, rev: 0, sizeByMode: { wide: 0, narrow: 0 } });
if (!cacheState.sizeByMode) cacheState.sizeByMode = { wide: 0, narrow: 0 };

// One prepared list for all views: a view that catches up in a draw has no time to make its own.
const preparedLists = new WeakMap();
function preparedOf(store) {
  if (!preparedLists.has(store)) preparedLists.set(store, preparePrompts(store));
  return preparedLists.get(store);
}

const findNode = () => findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });

const storeScriptPath = () => `${appHome()}/mods/prompt-manager/store.mjs`;
const storeJsonPath = () => `${appHome()}/data/prompt-manager/prompts.json`;

function langBadge(lang) {
  if (lang === "bilingual") return "双语";
  if (lang === "en") return "EN";
  return "中文";
}

export default class PromptManager extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.standalone = Boolean(p.standalone);
    this.handle = cx.focus_handle();
    this.scroll = VirtualListScrollHandle.new();
    this.catScroll = VirtualListScrollHandle.new();
    this.detailScroll = ScrollHandle.new();
    this.size = null;

    this.store = normalizeStore(cacheState.store ?? {});
    this.prepared = preparedOf(cacheState.store ?? this.store);
    this.byId = new Map(this.prepared.items.map((x) => [x.id, x]));
    this.syncing = false;
    this.error = null;
    this.rev = cacheState.rev || 0;
    this.planCache = null;

    this.scope = "all"; // all | recent | archived | trash
    this.categoryId = "__ALL__";
    this.tagFilter = null;
    this.langFilter = null; // null | bilingual | zh | en
    this.sortBy = "used"; // used (count DESC) | smart (pinned first) | recent (updated DESC)
    this.query = "";

    this.detailId = null;
    this.activeVariantIdx = -1; // -1 = main prompt, >=0 = variants[idx]
    this.varSlotNames = new Array(MAX_VAR_SLOTS).fill(null); // slot idx -> varName
    this.varSlotInputs = []; // pre-allocated InputState pool (created once in init)
    this.varValues = {}; // varName -> string

    this.editing = null; // null | { isNew, id, kind, category, existingVariants }
    this.activeMenuId = null;
    this.hitMenuBadge = false;
    this.overlayClickGuardUntil = 0;

    this.batchMode = false;
    this.selectedIds = new Set();
    this.armedDelete = null; // { items, seq }
    this.armSeq = 0;
    this.undoSeq = 0;
    this.undoBanner = null; // { kind: "delete"|"archive", items, label }

    this.catModal = null; // null | { mode: "create"|"rename"|"batch-move", catId?, targetIds? }
    this.delCatModal = null; // null | { cat, count }
    this.saveQueue = Promise.resolve();
    this.saveSeq = 0;
    this.saveEpoch = 0;
    this.diskRevision = Number(this.store?.revision) || 0;
    this.queueChainEpoch = -1;
    this.queueChainRev = null;
    this.pendingConflictDrafts = [];
    this.deferredConflictDrafts = [];
    this.latestDraftSeqByKey = new Map();
    this.draftSeq = 0;

    this.leftWidth = Number(localStorage.getItem("pm.leftW")) || null;
    this.detailWidth = Number(localStorage.getItem("pm.detailW")) || null;
    this.colDragging = null;

    this.searchInput = InputState.new({ placeholder: "搜索标题、正文、英文、标签、ID…" });
    this.searchInput.on("change", (_e, cx) => {
      this.query = this.searchInput.value();
      this.planCache = null;
      this.scroll.scroll_to_item(0);
      cx.notify();
    });

    this.catNameInput = InputState.new({ placeholder: "输入场景分类名称…" });
    this.catDescInput = InputState.new({ placeholder: "可选：简短说明该场景用途…" });
    this.catNameInput.on("submit", (_e, cx) => this.commitCatModal(cx));

    this.edTitle = InputState.new({ placeholder: "Prompt 标题（简明清晰）" });
    this.edWhen = InputState.new({ placeholder: "适用时机（什么时候用这条 Prompt）" });
    this.edTags = InputState.new({ placeholder: "标签（逗号分隔，如 架构, 排障, Review）" });
    this.edNotes = InputState.new({ placeholder: "可选：补充备注或防踩坑提示" });
    this.edPrompt = TextareaState.new({ placeholder: "输入 Prompt 正文，支持 {{变量}} 或 【变量】 占位符…", rows: 8 });
    this.edEnVariant = TextareaState.new({ placeholder: "可选：English · Pro 专业英文变体（留空不生成）", rows: 5 });
    for (const f of [this.catNameInput, this.catDescInput, this.edTitle, this.edWhen, this.edTags, this.edNotes, this.edPrompt, this.edEnVariant]) {
      f.on("focus", () => { this.field = f; });
    }

    // Pre-allocate variable fill-in InputState pool in init() (GPUI forbids InputState.new during render).
    for (let i = 0; i < MAX_VAR_SLOTS; i++) {
      const inp = InputState.new({ placeholder: "输入变量值…" });
      inp.on("change", (_e, cx) => {
        const name = this.varSlotNames[i];
        if (!name) return;
        this.varValues[name] = inp.value();
        cx.notify();
      });
      this.varSlotInputs.push(inp);
    }

    if (checking()) return;

    this.loadStore(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        try {
          if (cmd === "refresh") this.loadStore(cx);
          else if (cmd === "new") this.openNewEditor(cx);
        } catch {}
      }
    });
  }

  close() {
    this.closed = true;
    for (const x of this.deferredConflictDrafts) keepDraft(DRAFTS_KEY, x.draft);
    if (this.editing && this.editorText() !== this.editing.opened) keepDraft(DRAFTS_KEY, this.editorDraft());
    this.scroll?.release?.();
    this.catScroll?.release?.();
    this.detailScroll?.release?.();
    this.scroll = null;
    this.catScroll = null;
    this.detailScroll = null;
    this.searchInput?.release?.();
    this.catNameInput?.release?.();
    this.catDescInput?.release?.();
    this.edTitle?.release?.();
    this.edWhen?.release?.();
    this.edTags?.release?.();
    this.edNotes?.release?.();
    this.edPrompt?.release?.();
    this.edEnVariant?.release?.();
    for (const inp of this.varSlotInputs) inp?.release?.();
    this.varSlotInputs = [];
    this.varSlotNames = [];
  }

  draftEntryKey(draft) {
    if (!draft) return "";
    if (draft.draftKey) return String(draft.draftKey);
    if (draft.ed?.draftKey) return String(draft.ed.draftKey);
    if (draft.ed?.id) return `id:${draft.ed.id}`;
    this.draftSeq = (this.draftSeq || 0) + 1;
    const key = `new:${this.draftSeq}`;
    draft.draftKey = key;
    return key;
  }

  enqueueDeferredDraft(draft, draftSeq = 0) {
    if (!draft) return false;
    if (this.closed) { keepDraft(DRAFTS_KEY, draft); return false; } // its save was on the way when the tab was closed
    if (!Array.isArray(this.deferredConflictDrafts)) this.deferredConflictDrafts = [];
    const key = this.draftEntryKey(draft);
    const seqNum = Number(draftSeq) || 0;
    const latestKnown = (this.latestDraftSeqByKey instanceof Map) ? (this.latestDraftSeqByKey.get(key) || 0) : 0;
    if (seqNum > 0 && latestKnown > seqNum) return false;
    const existing = this.deferredConflictDrafts.find((x) => x.key === key);
    if (existing && (existing.seq || 0) > seqNum) return false;
    this.deferredConflictDrafts = this.deferredConflictDrafts.filter((x) => x.key !== key);
    this.deferredConflictDrafts.push({ key, seq: seqNum, draft });
    return true;
  }

  flushDeferredConflictDrafts({ notifyUser = true, cx = null, fromRender = false } = {}) {
    let queue = Array.isArray(this.deferredConflictDrafts) ? this.deferredConflictDrafts : [];
    // Prune any stale deferred drafts superseded by a newer save for the same entry key BEFORE restoring!
    if (this.latestDraftSeqByKey instanceof Map && queue.length) {
      queue = queue.filter((x) => {
        const latest = this.latestDraftSeqByKey.get(x.key) || 0;
        return !(latest > 0 && (x.seq || 0) < latest);
      });
      this.deferredConflictDrafts = queue;
    }
    if (!queue.length) return false;
    if (this.editing) {
      if (notifyUser) {
        notify({
          title: "Prompt 库已由外部更新",
          body: `另有 ${queue.length} 份未落盘草稿暂存，将在当前编辑结束后自动恢复。`,
          level: "warning",
          timeout: 4500,
        });
      }
      if (!fromRender) cx?.notify?.();
      return true;
    }
    const next = queue.pop();
    this.deferredConflictDrafts = queue;
    const latestDraft = next.draft;
    this.editing = { ...latestDraft.ed, opened: null }; // unsaved also when nothing more is typed
    this.edTitle?.set_value?.(latestDraft.title || "");
    this.edWhen?.set_value?.(latestDraft.when || "");
    this.edTags?.set_value?.(latestDraft.tagsRaw || "");
    this.edNotes?.set_value?.(latestDraft.notes || "");
    this.edPrompt?.set_value?.(latestDraft.prompt || "");
    this.edEnVariant?.set_value?.(latestDraft.enText || "");
    if (notifyUser) {
      const more = queue.length > 0 ? `（尚有 ${queue.length} 份待恢复）` : "";
      notify({
        title: "Prompt 库已由外部更新",
        body: `已加载磁盘最新版本并恢复未落盘草稿${more}，请重新确认保存。`,
        level: "warning",
        timeout: 4500,
      });
    }
    if (!fromRender) cx?.notify?.();
    return true;
  }

  restorePendingConflictDraft(forEpoch, fallbackDraft = null, { fallbackSeq = 0, notifyUser = true, cx = null, fromRender = false } = {}) {
    const queued = (this.pendingConflictDrafts || []).filter((x) => x.epoch === forEpoch);
    this.pendingConflictDrafts = (this.pendingConflictDrafts || []).filter((x) => x.epoch !== forEpoch);
    let added = false;
    if (queued.length) {
      for (const item of queued) {
        if (this.enqueueDeferredDraft(item.draft, item.seq)) added = true;
      }
    } else if (fallbackDraft) {
      added = this.enqueueDeferredDraft(fallbackDraft, fallbackSeq);
    }
    if (!added && !(this.deferredConflictDrafts?.length > 0)) return false;
    if (!added && this.editing) return false;
    return this.flushDeferredConflictDrafts({ notifyUser, cx, fromRender });
  }

  syncFromSharedRev(sharedRev, cx, { fromRender = false } = {}) {
    if (!sharedRev?.rev || sharedRev.rev <= this.rev) return false;
    if (cacheState.store && cacheState.rev >= sharedRev.rev) {
      const nextStore = normalizeStore(cacheState.store);
      const nextDiskRev = Number(nextStore.revision) || 0;
      const prevEpoch = this.saveEpoch;
      const revChanged = nextDiskRev !== this.diskRevision;
      if (revChanged) {
        this.saveEpoch++;
        this.queueChainEpoch = -1;
        this.queueChainRev = null;
      }
      this.store = nextStore;
      this.diskRevision = nextDiskRev;
      this.prepared = preparedOf(cacheState.store);
      this.byId = new Map(this.prepared.items.map((x) => [x.id, x]));
      this.rev = cacheState.rev;
      this.planCache = null;
      if (revChanged) {
        this.restorePendingConflictDraft(prevEpoch, null, { notifyUser: true, cx, fromRender });
      }
      if (!fromRender) cx.notify();
      return true;
    }
    if (!this.syncing && !checking()) {
      this.rev = sharedRev.rev;
      cx.spawn(async (cx2) => { await cx2.sleep(0); this.loadStore(cx2); });
      return true;
    }
    return false;
  }

  rebuildPrepared({ broadcast = false } = {}) {
    this.store = normalizeStore(this.store);
    this.prepared = preparedOf(this.store);
    this.byId = new Map(this.prepared.items.map((x) => [x.id, x]));
    this.rev = Math.max(this.rev, cacheState.rev || 0) + 1;
    this.planCache = null;
    cacheState.store = this.store;
    cacheState.loaded = true;
    cacheState.rev = this.rev;
    if (broadcast && !checking()) {
      setShared("prompt-manager.rev", { rev: cacheState.rev, at: Date.now() });
    }
  }

  // What the editor holds, in the shape the conflict drafts have.
  editorDraft() {
    return {
      ed: this.editing, title: this.edTitle.value(), when: this.edWhen.value(), tagsRaw: this.edTags.value(),
      notes: this.edNotes.value(), prompt: this.edPrompt.value(), enText: this.edEnVariant.value(),
    };
  }

  editorText() {
    const { ed, ...text } = this.editorDraft();
    return JSON.stringify([text, ed.kind, ed.category, ed.archived]);
  }

  // leave-guard.js: the form is the category dialog while it is open, else the prompt editor.
  unsaved() {
    if (this.catModal) return this.catModal.mode !== "batch-move" && this.catText() !== this.catModal.opened;
    return Boolean(this.editing) && this.editorText() !== this.editing.opened;
  }

  saveForm(cx) {
    if (this.catModal) this.commitCatModal(cx);
    else this.saveEditor(cx);
  }

  endForm() {
    if (this.catModal) this.catModal = null;
    else this.editing = null;
  }

  // The one way out of the editor, for whatever was clicked.
  leaveEditor(cx, go = () => {}) {
    const was = this.editing;
    leaveForm(this, cx, (cx) => {
      go(cx);
      if (was) this.flushDeferredConflictDrafts({ notifyUser: true, cx });
    });
  }

  // Another list closes an editor stacked over it. Beside three panes the editor stays open.
  changeList(isThreePane, cx, go) {
    if (!isThreePane) { this.leaveEditor(cx, go); return; }
    go(cx);
    cx.notify();
  }

  // The editor again with this text, or as soon as the one that is open now is done.
  reopenDraft(draft, cx) {
    this.enqueueDeferredDraft({ ...draft, draftKey: `kept:${Date.now()}` });
    this.flushDeferredConflictDrafts({ notifyUser: false, cx });
  }

  exitStackedSubView(isThreePane = false) {
    this.activeMenuId = null;
    this.armedDelete = null;
    if (!isThreePane) this.detailId = null;
  }

  switchScope(nextScope, { isThreePane = false } = {}) {
    if (this.scope === nextScope && this.categoryId === "__ALL__" && !this.tagFilter && !this.activeMenuId && !this.armedDelete && (isThreePane || (!this.detailId && !this.editing))) return false;
    this.exitStackedSubView(isThreePane);
    this.scope = nextScope;
    if (nextScope === "trash") { this.batchMode = false; this.selectedIds.clear(); }
    this.categoryId = "__ALL__";
    this.tagFilter = null;
    this.scroll.scroll_to_item(0);
    return true;
  }

  /** An answer that is older than this comes too late. What another view has saved meanwhile is there at the next draw. */
  newestRevision() {
    return Math.max(Number(this.diskRevision) || 0, cacheState.store?.revision || 0);
  }

  persistStoreSilent(cx, onRollback = null, { conflictDraft = null } = {}) {
    const payload = JSON.stringify(this.store);
    const seq = ++this.saveSeq;
    const epoch = this.saveEpoch;
    const baseRev = Number.isSafeInteger(this.diskRevision) ? this.diskRevision : 0;
    if (!this.pendingConflictDrafts) this.pendingConflictDrafts = [];
    if (!(this.latestDraftSeqByKey instanceof Map)) this.latestDraftSeqByKey = new Map();
    if (conflictDraft) {
      const key = this.draftEntryKey(conflictDraft);
      this.latestDraftSeqByKey.set(key, Math.max(this.latestDraftSeqByKey.get(key) || 0, seq));
      this.pendingConflictDrafts = this.pendingConflictDrafts.filter((x) => !(x.epoch === epoch && x.key === key));
      this.pendingConflictDrafts.push({ seq, epoch, key, draft: conflictDraft });
      // Also discard any older deferred conflict draft for this same entry now superseded by this newer save!
      if (Array.isArray(this.deferredConflictDrafts) && this.deferredConflictDrafts.length) {
        this.deferredConflictDrafts = this.deferredConflictDrafts.filter((x) => !(x.key === key && (x.seq || 0) < seq));
      }
    }
    const task = async () => {
      if (this.saveEpoch !== epoch) return { ok: false, superseded: true };
      const node = await findNode();
      if (!node) return { ok: false, error: "未找到 Node.js 运行时" };
      const parts = payload.match(/[^]{1,250000}/gu); // writeTextFile takes 1 MiB at most, a character has up to 4 bytes
      const writeParts = async (base) => {
        const files = parts.map((_, i) => `${base}-${Date.now()}-${seq}-${i}.tmp`);
        for (let i = 0; i < files.length; i++) await writeTextFile(files[i], parts[i], null);
        return files;
      };
      const files = await writeParts(`${appHome()}/data/prompt-manager/.save`).catch(() => writeParts("/tmp/herdr-pm-save"));
      // Bind expectedRev strictly to this payload's baseRev or the previous successful receipt in the SAME saveEpoch chain!
      const expectedRev = (this.queueChainEpoch === epoch && this.queueChainRev !== null) ? this.queueChainRev : baseRev;
      const r = await exec(node, ["--no-warnings", storeScriptPath(), "save", "--store", storeJsonPath(), ...files.flatMap((f) => ["--in", f]), "--expected-rev", String(expectedRev)], {
        timeout: 8000,
      }).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) return { ok: false, error: r.stderr || `exit ${r.code}` };
      try {
        const j = JSON.parse(r.stdout || "{}");
        if (j.ok) {
          const revOk = !Number.isSafeInteger(j.revision) || j.revision >= this.diskRevision;
          if (this.saveEpoch !== epoch || !revOk) {
            return { ok: true, staleReceipt: true, revision: j.revision };
          }
          if (Number.isSafeInteger(j.revision)) {
            this.queueChainEpoch = epoch;
            this.queueChainRev = j.revision;
            this.diskRevision = j.revision;
            this.store.revision = j.revision;
          }
          return { ok: true, revision: j.revision };
        }
        if (j.conflict) {
          return { ok: false, conflict: true, store: j.store, revision: j.revision };
        }
        return { ok: false, error: j.error || "保存失败" };
      } catch {
        return { ok: false, error: "保存响应解析失败" };
      }
    };
    const next = this.saveQueue.then(task, task);
    this.saveQueue = next.catch(() => {});
    cx.spawn(async (cx) => {
      const res = await next.catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
      if (res?.superseded) {
        // Defensive: if saveEpoch was bumped externally while this draft was still queued, recover it cleanly!
        this.restorePendingConflictDraft(epoch, null, { notifyUser: true, cx });
        return;
      }
      if (res?.ok) {
        // This save holds what the ones before it held, also those that failed.
        this.pendingConflictDrafts = (this.pendingConflictDrafts || []).filter((x) => x.seq > seq);
        this.takeBack = null;
        if (res.staleReceipt) return;
        const revOk = !Number.isSafeInteger(res.revision) || res.revision >= this.newestRevision();
        if (this.saveEpoch === epoch && revOk && !checking()) {
          if (cacheState.store?.revision < res.revision) cacheState.store = this.store; // another view had read the file before this save
          cacheState.rev = Math.max(this.rev, cacheState.rev || 0) + 1;
          this.rev = cacheState.rev;
          setShared("prompt-manager.rev", { rev: cacheState.rev, at: Date.now(), saved: true });
        }
      } else if (res?.conflict) {
        const conflictRev = Number(res.store?.revision ?? res.revision) || 0;
        const isStaleConflict = (this.saveEpoch !== epoch) || (conflictRev < this.newestRevision());
        if (isStaleConflict) {
          // Stale conflict receipt MUST NEVER regress diskRevision/store/cacheState or overwrite a newer draft for the same key!
          this.restorePendingConflictDraft(epoch, conflictDraft, { fallbackSeq: seq, notifyUser: true, cx });
          return;
        }
        this.saveEpoch++;
        this.queueChainEpoch = -1;
        this.queueChainRev = null;
        ++this.undoSeq;
        this.undoBanner = null;
        if (res.store) {
          this.store = normalizeStore(res.store);
          this.diskRevision = Number(this.store.revision) || 0;
          this.rebuildPrepared({ broadcast: true });
          if (this.detailId) this.syncVarSlots(this.byId.get(this.detailId));
        }
        const restored = this.restorePendingConflictDraft(epoch, conflictDraft, { fallbackSeq: seq, notifyUser: true, cx });
        if (!restored) {
          cx.notify();
          notify({ title: "Prompt 库已由外部更新", body: "已加载磁盘最新版本，避免覆盖并发更改，请重新确认修改。", level: "warning", timeout: 4500 });
        }
      } else {
        if (this.saveEpoch === epoch) {
          // Of several saves that fail in a row, the first knows what is on the disk.
          if (this.takeBack?.epoch !== epoch) this.takeBack = { epoch, run: onRollback };
          if (this.saveSeq !== seq) return; // the next save holds this change too
        }
        notify({ title: "Prompt 库保存失败", body: res?.error || "未知错误", level: "error" });
        if (onRollback && this.saveEpoch === epoch) {
          this.takeBack.run();
          this.takeBack = null;
          ++this.undoSeq;
          this.undoBanner = null;
          this.rebuildPrepared({ broadcast: true });
          this.restorePendingConflictDraft(epoch, null, { notifyUser: false, cx });
          cx.notify();
        }
      }
    });
  }

  loadStore(cx) {
    if (this.syncing) return;
    this.syncing = true;
    const loadStartEpoch = this.saveEpoch;
    const loadStartSaveSeq = this.saveSeq;
    if (!cacheState.loaded) cx.notify();
    cx.spawn(async (cx) => {
      try {
        const node = await findNode();
        if (!node) { this.error = "未找到 Node.js 运行时"; return; }
        await this.saveQueue; // else the file is read without what is just being saved
        const r = await exec(node, ["--no-warnings", storeScriptPath(), "load", "--store", storeJsonPath()], { timeout: 10000 });
        if (r.code !== 0) { this.error = r.stderr || "加载失败"; return; }
        const data = JSON.parse(r.stdout || "{}");
        if (data?.ok && data.store) {
          const incomingRev = Number(data.store.revision) || 0;
          // Drop stale load results if a save/conflict/sync happened while loading or disk revision is older!
          if (this.saveEpoch !== loadStartEpoch || this.saveSeq !== loadStartSaveSeq || incomingRev < this.newestRevision()) {
            return;
          }
          this.saveEpoch++;
          this.queueChainEpoch = -1;
          this.queueChainRev = null;
          this.store = normalizeStore(data.store);
          this.diskRevision = incomingRev;
          this.error = null;
          this.rebuildPrepared();
          if (this.detailId) this.syncVarSlots(this.byId.get(this.detailId));
        }
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.syncing = false;
        cx.notify();
      }
    });
  }

  importJson(cx) {
    if (this.syncing) return;
    this.syncing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const pickRes = await (app()?.platform === "windows" ? exec("powershell.exe", [
          "-NoProfile", "-STA", "-Command",
          `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
           Add-Type -AssemblyName System.Windows.Forms
           $picker = New-Object System.Windows.Forms.OpenFileDialog
           $picker.Filter = 'Prompt (*.json, *.md)|*.json;*.md;*.markdown'
           if ($picker.ShowDialog() -eq 'OK') { $picker.FileName }`,
        ], { timeout: 60000 }) : exec(
          "osascript",
          ["-e", 'POSIX path of (choose file of type {"public.json","json","net.daringfireball.markdown","public.plain-text","md","markdown"} with prompt "选择要导入的 Prompt 备份文件（JSON / Markdown）")'],
          { timeout: 60000 },
        )).catch(() => null);
        const picked = String(pickRes?.stdout ?? "").trim();
        if (!picked) return;
        await this.saveQueue;
        const node = await findNode();
        if (!node) return;
        const r = await exec(node, ["--no-warnings", storeScriptPath(), "import-file", "--store", storeJsonPath(), "--in", picked, "--mode", "align"], { timeout: 15000 });
        const data = JSON.parse(r.stdout || "{}");
        if (data?.ok && data.store) {
          this.saveEpoch++;
          this.store = normalizeStore(data.store);
          this.diskRevision = Number(this.store.revision) || 0;
          this.rebuildPrepared({ broadcast: true });
          if (this.detailId) this.syncVarSlots(this.byId.get(this.detailId));
          const extra = data.trashSynced > 0 ? ` · 回收站 ${data.trashSynced} 条` : "";
          notify({
            title: data.format === "json" ? "已导入并对齐 JSON" : "已导入并对齐 Markdown",
            body: `新增 ${data.added || 0} 条 · 对齐更新 ${data.updated || 0} 条${data.replaced ? `（${data.replaced} 条旧内容在回收站）` : ""}${extra} · 无变更 ${data.skipped || 0} 条`,
            level: "success",
            timeout: 3800,
          });
        } else {
          notify({ title: "导入未完成", body: data?.error || r.stderr || "请检查 JSON / Markdown 文件格式", level: "warning" });
        }
      } catch (e) {
        notify({ title: "导入失败", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.syncing = false;
        cx.notify();
      }
    });
  }

  exportJson(cx) {
    cx.spawn(async () => {
      try {
        await this.saveQueue;
        const node = await findNode();
        if (!node) return;
        const r = await exec(node, ["--no-warnings", storeScriptPath(), "export-json", "--store", storeJsonPath()], { timeout: 8000 });
        const data = JSON.parse(r.stdout || "{}");
        if (data?.ok && data.path) {
          const st = data.stats ? `（活跃 ${data.stats.active} · 归档 ${data.stats.archived} · 回收站 ${data.stats.trash}）\n` : "";
          notify({ title: "已导出全量 JSON 备份", body: `${st}${data.path}`, level: "success", timeout: 4000 });
        } else {
          notify({ title: "导出失败", body: data?.error || "未知错误", level: "error" });
        }
      } catch (e) {
        notify({ title: "导出失败", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  exportMarkdown(cx) {
    cx.spawn(async () => {
      try {
        await this.saveQueue;
        const node = await findNode();
        if (!node) return;
        const r = await exec(node, ["--no-warnings", storeScriptPath(), "export-md", "--store", storeJsonPath()], { timeout: 8000 });
        const data = JSON.parse(r.stdout || "{}");
        if (data?.ok && data.path) {
          const st = data.stats ? `（活跃 ${data.stats.active} · 归档 ${data.stats.archived} · 回收站 ${data.stats.trash}）\n` : "";
          notify({ title: "已导出全量无损 Markdown", body: `${st}${data.path}`, level: "success", timeout: 4000 });
        } else {
          notify({ title: "导出失败", body: data?.error || "未知错误", level: "error" });
        }
      } catch (e) {
        notify({ title: "导出失败", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  /** Makes 回收站 ready for a search, beside the draw that asks for it. */
  prepareBin(cx) {
    const bin = this.bin = { store: this.store, prepared: null };
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      bin.prepared = prepareTrash(bin.store);
      this.planLru.clear();
      cx.notify();
    });
  }

  getPlan() {
    const key = `${this.rev}\0${this.scope}\0${this.categoryId}\0${this.tagFilter ?? ""}\0${this.langFilter ?? ""}\0${this.query}\0${this.sortBy}`;
    this.planLru ??= new Map();
    if (this.planLruRev !== this.rev) { this.planLru.clear(); this.planLruRev = this.rev; }
    const hit = this.planLru.get(key);
    if (hit) { this.planLru.delete(key); this.planLru.set(key, hit); return hit; }
    let plan = buildPromptPlan(this.prepared, {
      scope: this.scope,
      categoryId: this.categoryId,
      tagFilter: this.tagFilter,
      langFilter: this.langFilter,
      query: this.query,
      sortBy: this.sortBy,
    });
    plan = { ...plan, stats: { ...plan.stats, trashTotal: new Set(this.store.trash.map((p) => p.id)).size } };
    if (this.scope === "trash") plan.items = listTrash(this.store, this.query, this.bin?.prepared);
    this.planLru.set(key, plan);
    if (this.planLru.size > 12) this.planLru.delete(this.planLru.keys().next().value);
    this.planCache = { key, plan };
    return plan;
  }

  selectDetail(id, cx) {
    if (this.editing) { this.leaveEditor(cx, (cx) => this.selectDetail(id, cx)); return; }
    this.activeMenuId = null;
    if (this.detailId !== id) {
      this.detailId = id;
      this.activeVariantIdx = -1;
      this.varValues = {};
      this.syncVarSlots(this.byId.get(id));
      this.detailScroll?.scroll_to_item?.(0);
    }
    cx.notify();
  }

  getActiveText(p) {
    if (!p) return "";
    if (this.activeVariantIdx >= 0 && p.variants?.[this.activeVariantIdx]) {
      return p.variants[this.activeVariantIdx].text || "";
    }
    return p.prompt || "";
  }

  getRenderedText(p) {
    return renderPromptTemplate(this.getActiveText(p), this.varValues);
  }

  syncVarSlots(p) {
    const vars = p ? extractVariables(this.getActiveText(p)).slice(0, MAX_VAR_SLOTS) : [];
    for (let i = 0; i < MAX_VAR_SLOTS; i++) {
      const name = vars[i] ?? null;
      this.varSlotNames[i] = name;
      this.varSlotInputs[i]?.set_value?.(name ? String(this.varValues[name] ?? "") : "");
    }
  }

  bumpUsage(p, cx) {
    if (!p?.id) return false;
    const prevStore = JSON.parse(JSON.stringify(this.store));
    const res = applyPromptUsageBump(this.store, p.id, Date.now());
    if (!res.ok) return false;
    this.rebuildPrepared({ broadcast: true });
    this.persistStoreSilent(cx, () => { this.store = prevStore; });
    return true;
  }

  copyPrompt(p, cx, { useActiveVariant = true } = {}) {
    const text = (useActiveVariant ? this.getRenderedText(p) : (p.prompt || "")) || (p.variants?.[0]?.text || "") || p.title || "";
    if (!text) return;
    cx.write_to_clipboard(text);
    this.bumpUsage(p, cx);
    this.activeMenuId = null;
    notify({ title: "已复制到剪贴板", body: `${p.title}（${text.length} 字）`, level: "success", timeout: 2000 });
    cx.notify();
  }

  pasteToTerminal(p, cx, { useActiveVariant = true } = {}) {
    const text = (useActiveVariant ? this.getRenderedText(p) : (p.prompt || "")) || (p.variants?.[0]?.text || "") || p.title || "";
    if (!text) return;
    cx.write_to_clipboard(text);
    this.bumpUsage(p, cx);
    this.activeMenuId = null;
    cx.notify();

    const target = this.pasteTarget();
    if (!target) {
      notify({ title: "已复制到剪贴板", body: "当前 Space 未找到活跃终端，已复制到剪贴板。", level: "info", timeout: 2400 });
      return;
    }
    const restartLock = shared("session-manager.restarting")?.[target.terminal];
    if (restartLock?.token && (!Number.isFinite(Number(restartLock.expiresAt)) || Number(restartLock.expiresAt) > Date.now())) {
      notify({ title: "已复制到剪贴板", body: "目标终端正在重启会话，未向输入框粘贴，重启完成后可直接粘贴。", level: "warning", timeout: 2800 });
      return;
    }

    cx.spawn(async (cx) => {
      if (/\p{Cc}/u.test(text) && !(await this.takesLines(target.terminal))) {
        notify({ title: "没有填入，已复制到剪贴板", body: "这个终端会直接执行多行内容，请换到 Agent", level: "warning", timeout: 6000 });
        return;
      }
      if (target.tab !== focused()?.tab) {
        run("tab.select", { id: target.tab });
        await cx.sleep(80);
      }
      run("pane.focus", { pane: target.pane });
      await cx.sleep(50);
      // terminal.paste goes to whatever has the focus, and the chosen terminal may be gone by now.
      const at = focused();
      if (at?.pane !== target.pane || (at.shown || at.terminal) !== target.terminal) {
        notify({ title: "没有填入，已复制到剪贴板", body: "原来的终端已经关闭，请选好终端再填入", level: "warning", timeout: 4000 });
        return;
      }
      run("terminal.paste");
      notify({ title: `已填入 ${target.where}`, body: `${p.title}（未自动回车，可继续补充后发送）`, level: "success", timeout: 2400 });
    });
  }

  /** False when a newline in a paste would be Enter in this terminal, or when that can't be told. */
  async takesLines(terminal) {
    try {
      const node = await findNode();
      const hc = (await findToolBin("hc", { exec, home: home(), appHome: appHome(), platform: app()?.platform })) || "hc";
      const r = await exec(node, ["--no-warnings", `${appHome()}/mods/prompt-manager/paste-mode.mjs`, hc, terminal], { timeout: 8000 });
      return r.stdout === "1";
    } catch { return false; }
  }

  /** Where a prompt goes, with `where` for the person: the terminal in use, else the last used one of the shown tab, else of the space. */
  pasteTarget() {
    const terms = (panes() ?? []).filter((x) => x.terminal && !x.mod);
    const sp = (spaces() ?? []).find((s) => s.active), tabs = sp?.tabs ?? [];
    const f = focused(), shownTab = tabs.find((tb) => tb.active)?.id;
    const last = shared("quick-actions.target")?.terminal, lastTab = shared("tabs-names.lastTerminalTab"); // the bars of those mods keep them
    const here = terms.filter((x) => tabs.some((tb) => tb.id === x.tab));
    const used = here.find((x) => x.terminal === last);
    const x = terms.find((x) => x.pane === f?.pane)
      ?? (used?.tab === shownTab ? used : null)
      ?? here.find((x) => x.tab === shownTab)
      ?? used
      ?? here.find((x) => lastTab?.space === sp.id && x.tab === lastTab.tab)
      ?? here[0];
    if (!x) return null;
    const tab = tabs.find((tb) => tb.id === x.tab), split = terms.filter((y) => y.tab === x.tab);
    const nth = split.length > 1 ? `（第 ${split.indexOf(x) + 1} 个终端，共 ${split.length} 个）` : "";
    return {
      ...x,
      terminal: (x.pane === f?.pane && f.shown) || x.terminal,
      where: `${tab?.named ? `标签「${tab.name}」` : `标签 ${tab?.index}`} · ${x.name || x.program?.name || x.title}${nth}`,
    };
  }

  pasteTargetText() {
    const target = this.pasteTarget();
    return target ? `填入到 ${target.where}` : "当前 Space 没有终端，填入时只复制到剪贴板";
  }

  openNewEditor(cx) {
    if (this.editing) { this.leaveEditor(cx, (cx) => this.openNewEditor(cx)); return; }
    const defCat = this.categoryId !== "__ALL__" ? this.categoryId : (this.store.categories[0]?.id || "general");
    this.batchMode = false;
    this.selectedIds.clear();
    this.armedDelete = null;
    this.editing = {
      isNew: true,
      id: null,
      kind: "prompt",
      category: defCat,
      archived: false,
      wasArchived: false,
      existingVariants: [],
    };
    this.activeMenuId = null;
    this.edTitle.set_value("");
    this.edWhen.set_value("");
    this.edTags.set_value("");
    this.edNotes.set_value("");
    this.edPrompt.set_value("");
    this.edEnVariant.set_value("");
    this.editing.opened = this.editorText();
    this.edTitle.focus();
    this.detailScroll?.scroll_to_item?.(0);
    cx.notify();
  }

  openEditEditor(p, cx) {
    if (!p) return;
    if (this.editing) { this.leaveEditor(cx, (cx) => this.openEditEditor(this.byId.get(p.id), cx)); return; }
    const enVar = (p.variants || []).find((v) => v.lang === "en" && /english|pro|英文/i.test(v.label))
      || (p.variants || []).find((v) => v.lang === "en");
    const otherVars = (p.variants || []).filter((v) => v !== enVar);
    this.detailId = p.id;
    this.editing = {
      isNew: false,
      id: p.id,
      kind: p.kind || "prompt",
      category: p.category || "general",
      archived: Boolean(p.archived),
      wasArchived: Boolean(p.archived),
      existingVariants: otherVars,
      enLabel: enVar?.label || "English · Pro",
    };
    this.activeMenuId = null;
    this.edTitle.set_value(p.title || "");
    this.edWhen.set_value(p.when_to_use || "");
    this.edTags.set_value((p.tags || []).join(", "));
    this.edNotes.set_value(p.notes || "");
    this.edPrompt.set_value(p.prompt || "");
    this.edEnVariant.set_value(enVar?.text || "");
    this.editing.opened = this.editorText();
    this.edTitle.focus();
    this.detailScroll?.scroll_to_item?.(0);
    cx.notify();
  }

  saveEditor(cx) {
    const ed = this.editing;
    if (!ed) return;
    const title = this.edTitle.value().trim();
    const prompt = this.edPrompt.value().trim();
    if (!title || !prompt) {
      notify({ title: "请填写完整", body: "标题和 Prompt 正文不能为空。", level: "warning", timeout: 2200 });
      return;
    }
    const when = this.edWhen.value().trim();
    const notes = this.edNotes.value().trim();
    const tags = [...new Set(this.edTags.value().split(/[,，]/).map((s) => s.trim()).filter(Boolean))];
    const enText = this.edEnVariant.value().trim();
    const variants = [...(ed.existingVariants || [])];
    if (enText) variants.push({ label: ed.enLabel || "English · Pro", lang: "en", text: enText });

    const prevStore = JSON.parse(JSON.stringify(this.store));
    const today = todayIso();
    let savedId = ed.id;

    if (ed.isNew) {
      const alloc = nextPromptId(this.store, ed.kind);
      savedId = alloc.id;
      if (ed.kind === "principle") this.store.nextPrincipleNum = alloc.nextNum;
      else this.store.nextPromptNum = alloc.nextNum;
      const item = normalizePrompt({
        id: savedId,
        kind: ed.kind,
        title,
        category: ed.category || "general",
        prompt,
        variants,
        when_to_use: when,
        notes,
        tags,
        lang: inferLang(prompt, variants),
        pinned: false,
        archived: false,
        use_count: 0,
        added_at: today,
        updated_at: today,
      });
      this.store.prompts.unshift(item);
    } else {
      const idx = this.store.prompts.findIndex((x) => x.id === ed.id);
      if (idx < 0) {
        // Original entry was deleted or moved to trash concurrently: keep draft open and offer Save-as-New instead of silent loss!
        const missingId = ed.id;
        this.editing = { ...ed, isNew: true, id: null, missingOriginalId: missingId };
        cx.notify();
        notify({
          title: "原 Prompt 已被删除或移入回收站",
          body: `已保留您的编辑草稿（原 ID: ${missingId}），请再次点击保存以另存为新条目，或先从回收站恢复原条目。`,
          level: "warning",
          timeout: 5500,
        });
        return;
      }
      const cur = this.store.prompts[idx];
      this.store.prompts[idx] = normalizePrompt({
        ...cur,
        kind: ed.kind,
        title,
        category: ed.category || cur.category || "general",
        archived: Boolean(ed.archived),
        prompt,
        variants,
        when_to_use: when,
        notes,
        tags,
        lang: inferLang(prompt, variants),
        updated_at: today,
      });
    }

    this.store.updatedAt = new Date().toISOString();
    this.editing = null;
    this.detailId = savedId;
    this.activeVariantIdx = -1;
    this.varValues = {};
    this.rebuildPrepared({ broadcast: true });
    this.syncVarSlots(this.byId.get(savedId));
    cx.notify();

    this.draftSeq = (this.draftSeq || 0) + 1;
    const draftKey = ed.isNew
      ? (ed.draftKey || `new:${savedId}:${this.draftSeq}`)
      : `id:${ed.id}`;
    const conflictDraft = {
      draftKey,
      ed: { ...ed, draftKey },
      title,
      when,
      tagsRaw: this.edTags.value(),
      notes,
      prompt,
      enText,
    };
    this.persistStoreSilent(cx, () => { this.store = prevStore; }, { conflictDraft });
    notify({ title: ed.isNew ? "已新增 Prompt" : "已保存修改", body: title, level: "success", timeout: 2000 });
    if (this.leaving) formSaved(this, cx);
    else this.flushDeferredConflictDrafts({ notifyUser: true, cx });
  }

  togglePin(p, cx) {
    const raw = this.store.prompts.find((x) => x.id === p.id);
    if (!raw) return;
    const prevStore = JSON.parse(JSON.stringify(this.store));
    raw.pinned = !raw.pinned;
    this.activeMenuId = null;
    this.rebuildPrepared({ broadcast: true });
    cx.notify();
    this.persistStoreSilent(cx, () => { this.store = prevStore; });
  }

  toggleArchive(items, archiveFlag, cx) {
    const list = Array.isArray(items) ? items : [items];
    if (!list.length) return;
    const ids = new Set(list.map((x) => x.id));
    const prevStore = JSON.parse(JSON.stringify(this.store));
    const snapshots = [];
    for (const raw of this.store.prompts) {
      if (ids.has(raw.id)) {
        snapshots.push({ ...raw });
        raw.archived = archiveFlag;
      }
    }
    if (!snapshots.length) return;
    this.activeMenuId = null;
    for (const id of ids) this.selectedIds.delete(id);
    this.armedDelete = null;
    if (this.detailId && ids.has(this.detailId) && ((archiveFlag && this.scope !== "archived") || (!archiveFlag && this.scope === "archived"))) {
      this.detailId = null;
    }
    if (!archiveFlag && this.scope === "archived" && !this.store.prompts.some((p) => p.archived)) {
      this.scope = "all";
      this.categoryId = "__ALL__";
    }
    this.rebuildPrepared({ broadcast: true });
    if (archiveFlag) {
      this.undoBanner = mergeUndoState(this.undoBanner, {
        kind: "archive",
        items: snapshots,
        label: `已归档 ${snapshots.length} 条 Prompt`,
      });
      this.scheduleUndoDismiss(cx);
    } else {
      notify({ title: "已取消归档", body: `${snapshots.length} 条 Prompt`, level: "success", timeout: 2000 });
    }
    cx.notify();
    this.persistStoreSilent(cx, () => { this.store = prevStore; });
  }

  deleteImmediate(items, cx) {
    const list = Array.isArray(items) ? items : [items];
    if (!list.length) return;
    const ids = new Set(list.map((x) => x.id));
    const prevStore = JSON.parse(JSON.stringify(this.store));
    const snapshots = this.store.prompts.filter((x) => ids.has(x.id)).map((x) => ({ ...x }));
    if (!snapshots.length) return;

    this.store.prompts = this.store.prompts.filter((x) => !ids.has(x.id));
    this.store.trash = [...(this.store.trash || []), ...snapshots];
    this.activeMenuId = null;
    this.armedDelete = null;
    for (const id of ids) this.selectedIds.delete(id);
    // Clear detail pane to empty state if active item was deleted (NEVER jump into another prompt!)
    if (this.detailId && ids.has(this.detailId)) this.detailId = null;
    if (this.editing && ids.has(this.editing.id)) {
      // Asked for by name, so not asked again; undo brings the unsaved text back too.
      if (this.unsaved()) this.deletedDraft = this.editorDraft();
      this.editing = null;
    }
    this.rebuildPrepared({ broadcast: true });
    this.undoBanner = mergeUndoState(this.undoBanner, {
      kind: "delete",
      items: snapshots,
      label: `已删除 ${snapshots.length} 条 Prompt`,
    });
    this.scheduleUndoDismiss(cx);
    cx.notify();
    this.persistStoreSilent(cx, () => { this.store = prevStore; });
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

  executeUndo(cx) {
    const u = this.undoBanner;
    if (!u?.items?.length) return;
    ++this.undoSeq;
    this.undoBanner = null;
    const prevStore = JSON.parse(JSON.stringify(this.store));
    const ids = new Set(u.items.map((x) => x.id));
    if (u.kind === "delete") {
      const existing = new Set(this.store.prompts.map((x) => x.id));
      const toAdd = u.items.filter((x) => !existing.has(x.id));
      this.store.prompts = [...toAdd, ...this.store.prompts];
      // Of two with one number the last one is what this delete put there. The older one stays.
      const back = new Set(toAdd.map((x) => x.id));
      this.store.trash = [...(this.store.trash || [])].reverse().filter((x) => !back.delete(x.id)).reverse();
      if (ids.has(this.deletedDraft?.ed.id)) {
        this.reopenDraft(this.deletedDraft, cx);
        this.deletedDraft = null;
      }
    } else {
      for (const raw of this.store.prompts) {
        if (ids.has(raw.id)) raw.archived = false;
      }
    }
    this.rebuildPrepared({ broadcast: true });
    cx.notify();
    this.persistStoreSilent(cx, () => { this.store = prevStore; });
  }

  // One prompt out of the trash, to where it was. The undo bar is for what was deleted just now.
  restoreDeleted(id, cx) {
    const at = (this.store.trash || []).map((p) => p.id).lastIndexOf(id);
    if (at < 0) return;
    const prevStore = JSON.parse(JSON.stringify(this.store));
    const [p] = this.store.trash.splice(at, 1);
    if (this.store.prompts.some((x) => x.id === p.id)) p.id = nextPromptId(this.store, p.kind).id;
    if (!this.store.categories.some((c) => c.id === p.category)) p.category = "general"; // deleted since
    this.store.prompts.unshift(p);
    this.undoBanner = null;
    if (!this.store.trash.length) this.scope = "all";
    this.rebuildPrepared({ broadcast: true });
    if (this.deletedDraft?.ed.id === p.id) {
      this.reopenDraft(this.deletedDraft, cx);
      this.deletedDraft = null;
    }
    cx.notify();
    this.persistStoreSilent(cx, () => { this.store = prevStore; });
    notify({ title: "已恢复 Prompt", body: `「${p.title}」已放回「${p.archived ? "已归档" : this.byId.get(p.id)._catLabel}」`, level: "success", timeout: 2400 });
  }

  armBatchDelete(items, cx) {
    if (!items.length) return;
    const seq = ++this.armSeq;
    this.armedDelete = { items, seq };
    cx.notify();
    cx.timer.after(5000, (cx) => {
      if (this.armSeq === seq && this.armedDelete?.seq === seq) {
        this.armedDelete = null;
        cx.notify();
      }
    });
  }

  catText() {
    return JSON.stringify([this.catNameInput.value(), this.catDescInput.value()]);
  }

  openCreateCatModal(cx) {
    this.catModal = { mode: "create" };
    this.catNameInput.set_value("");
    this.catDescInput.set_value("");
    this.catModal.opened = this.catText();
    this.catNameInput.focus();
    cx.notify();
  }

  openRenameCatModal(cat, cx) {
    if (!cat) return;
    this.catModal = { mode: "rename", catId: cat.id };
    this.catNameInput.set_value(cat.label || "");
    this.catDescInput.set_value(cat.description || "");
    this.catModal.opened = this.catText();
    this.catNameInput.focus();
    cx.notify();
  }

  openBatchMoveModal(targetIds, cx) {
    if (!targetIds?.length) return;
    this.catModal = { mode: "batch-move", targetIds };
    cx.notify();
  }

  commitCatModal(cx) {
    const m = this.catModal;
    if (!m || m.mode === "batch-move") return;
    const label = this.catNameInput.value().trim();
    if (!label) return;
    const description = this.catDescInput.value().trim();
    const prevStore = JSON.parse(JSON.stringify(this.store));
    if (m.mode === "create") {
      const existing = new Set(this.store.categories.map((c) => c.id));
      const id = slugifyCategoryId(label, existing);
      this.store.categories.push({ id, label, description });
      this.categoryId = id;
    } else if (m.mode === "rename") {
      const cat = this.store.categories.find((c) => c.id === m.catId);
      if (cat) { cat.label = label; cat.description = description; }
    }
    this.catModal = null;
    formSaved(this, cx);
    this.rebuildPrepared({ broadcast: true });
    cx.notify();
    this.persistStoreSilent(cx, () => { this.store = prevStore; });
  }

  moveItemsToCategory(ids, targetCatId, cx) {
    const idSet = new Set(ids);
    const prevStore = JSON.parse(JSON.stringify(this.store));
    for (const raw of this.store.prompts) {
      if (idSet.has(raw.id)) raw.category = targetCatId;
    }
    this.catModal = null;
    this.selectedIds.clear();
    this.rebuildPrepared({ broadcast: true });
    cx.notify();
    this.persistStoreSilent(cx, () => { this.store = prevStore; });
    notify({ title: "已批量归类", body: `已移动 ${ids.length} 条 Prompt`, level: "success", timeout: 2000 });
  }

  confirmDeleteCategory(cat, cx) {
    if (!cat || cat.id === "general") return;
    const prevStore = JSON.parse(JSON.stringify(this.store));
    for (const raw of this.store.prompts) {
      if (raw.category === cat.id) raw.category = "general";
    }
    this.store.categories = this.store.categories.filter((c) => c.id !== cat.id);
    if (this.categoryId === cat.id) this.categoryId = "__ALL__";
    this.delCatModal = null;
    this.rebuildPrepared({ broadcast: true });
    cx.notify();
    this.persistStoreSilent(cx, () => { this.store = prevStore; });
    notify({ title: "已删除分类", body: `原条目已安全移入「通用场景」`, level: "info", timeout: 2400 });
  }

  startColDrag(side, e, from, cx) {
    cx.stop_propagation();
    if (e.click_count > 1) {
      if (side === "left") { this.leftWidth = null; try { localStorage.removeItem("pm.leftW"); } catch {} }
      else { this.detailWidth = null; try { localStorage.removeItem("pm.detailW"); } catch {} }
      this.colDragging = null;
      cx.notify();
      return;
    }
    this.colDragging = { side, x: e.position.x, from };
    cx.notify();
  }

  dragCol(e, zoom, wide, cx) {
    if (!this.colDragging) return;
    if (e.pressed_button !== "left") { this.dropCol(cx); return; }
    const dx = (e.position.x - this.colDragging.x) / zoom;
    if (this.colDragging.side === "left") {
      this.leftWidth = Math.max(180, Math.min(340, Math.round(this.colDragging.from + dx)));
    } else {
      this.detailWidth = Math.max(340, Math.min(680, Math.round(this.colDragging.from - dx)));
    }
    cx.notify();
  }

  dropCol(cx) {
    if (!this.colDragging) return;
    try {
      if (this.colDragging.side === "left" && this.leftWidth) localStorage.setItem("pm.leftW", String(this.leftWidth));
      if (this.colDragging.side === "right" && this.detailWidth) localStorage.setItem("pm.detailW", String(this.detailWidth));
    } catch {}
    this.colDragging = null;
    cx.notify();
  }

  colSplitter(t, side, from) {
    const active = this.colDragging?.side === side;
    const base = div().id(`pm-split-${side}`).absolute().top(0).bottom(0).w(7).cursor_col_resize()
      .when(active, (e) => e.bg(tint(t.accent, "55")))
      .when(!active, (e) => e.hover((s) => s.bg(tint(t.accent, "35"))))
      .on_mouse_down("left", (e, cx) => this.startColDrag(side, e, from, cx));
    return side === "left" ? base.right(-4) : base.left(-4);
  }

  // Virtual list item renderer (ZERO inline event handlers per LINT-GPUI-4!)
  promptRow(t, p) {
    const trash = this.scope === "trash";
    const sel = !trash && this.detailId === p.id;
    const checked = this.selectedIds.has(p.id);
    const activeMenu = this.activeMenuId === p.id;
    const isPrinciple = p.kind === "principle";
    const matchHit = this.query ? findPromptMatchSnippet(p, this.query) : null;
    return v_flex().w_full().min_w(0).h(ROW_H).flex_none().px(10).py(7).gap(4).when(!trash, (e) => e.cursor_pointer())
      .border_b(1).border_color(t.border)
      .when(activeMenu, (e) => e.bg(tint(t.accent, "16")))
      .when(!activeMenu && sel, (e) => e.bg(t.selected))
      .when(!sel && !activeMenu, (e) => e.hover((s) => s.bg(t.hover)))
      .child(h_flex().w_full().min_w(0).gap(5).items_center()
        .when(this.batchMode, (e) => e.child(div().flex_none().w(14).h(14).flex().items_center().justify_center().rounded(3).border_1()
          .border_color(checked ? t.accent : t.border).bg(checked ? t.accent : t.background).text_size(9).text_color(t.background).child(checked ? "✓" : "")))
        .when(p.pinned, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.accent).child("★")))
        .child(div().flex_none().px(4).h(16).flex().items_center().rounded(4)
          .bg(isPrinciple ? tint(t.blocked, "22") : tint(t.accent, "1c"))
          .text_size(9.5).font_medium().text_color(isPrinciple ? t.blocked : t.accent).child(p.id))
        .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(p.title))
        .when(p.archived && this.scope !== "archived", (e) => e.child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(t.raised).text_size(9).text_color(t.dim).child("归档")))
        .child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(t.raised).text_size(9).text_color(t.muted).child(langBadge(p.lang)))
        .when(p.use_count > 0, (e) => e.child(div().flex_none().text_size(9.5).text_color(t.dim).child(`${p.use_count}次`)))
        .when(trash, (e) => e.child(div().flex_none().w(32).h(20).flex().items_center().justify_center().rounded(5).cursor_pointer().bg(tint(t.accent, "1c")).text_size(10.5).font_medium().text_color(t.accent).child("恢复")))
        .when(!trash && !this.batchMode, (e) => e.child(div().flex_none().w(24).h(20).flex().items_center().justify_center().rounded(4).text_size(12).text_color(activeMenu ? t.accent : t.dim).child("⋯"))))
      .child(h_flex().w_full().min_w(0).gap(6).items_center()
        .child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(t.raised).text_size(9.5).text_color(t.dim).child(p._catLabel))
        .when(Boolean(matchHit), (e) => e.child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(tint(t.accent, "1c")).text_size(9.5).font_medium().text_color(t.accent).child(matchHit.field)))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(matchHit ? matchHit.text : (p._snippet || "(空正文)"))));
  }

  // Virtual list category row renderer (ZERO inline event handlers per LINT-GPUI-4!)
  categoryRow(t, cat) {
    const on = this.categoryId === cat.id;
    const countLabel = this.scope === "archived"
      ? String(cat.count)
      : (cat.archivedCount > 0 ? `${cat.count} · 归${cat.archivedCount}` : String(cat.count));
    return h_flex().w_full().min_w(0).h(CAT_ROW_H).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer()
      .when(on, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).child(cat.label))
      .child(div().flex_none().text_size(10).text_color(t.dim).child(countLabel));
  }

  categorySidebar(t, plan, lay) {
    const { stats, categoryFacets, tagFacets } = plan;
    const nav = buildPromptNavModel({
      stats,
      categoryFacets,
      scope: this.scope,
      categoryId: this.categoryId,
      tagFilter: this.tagFilter,
    });
    return v_flex().relative().flex_none().w(lay.leftWidth).h_full().min_h(0).border_r(1).border_color(this.colDragging?.side === "left" ? t.accent : t.border).bg(t.background)
      .child(v_flex().flex_none().p(8).gap(2).border_b(1).border_color(t.border)
        .children(nav.wideScopes.map((sc) => h_flex().id(sc.domId).h(26).px(8).gap(6).items_center().rounded(6).cursor_pointer().text_size(11.5)
          .when(sc.active, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
          .when(!sc.active, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_click((_e, cx) => this.changeList(lay.isThreePane, cx, () => this.switchScope(sc.id, { isThreePane: lay.isThreePane })))
          .child(div().flex_1().min_w(0).truncate().child(sc.label))
          .child(div().flex_none().text_size(10).text_color(t.dim).child(String(sc.count))))))
      .child(h_flex().flex_none().h(28).px(10).gap(4).items_center()
        .child(div().flex_1().text_size(10.5).font_semibold().text_color(t.dim).child(`场景分类 (${categoryFacets.length})`))
        .child(h_flex().id("pm-cat-add").h(20).px(6).items_center().rounded(5).cursor_pointer().text_size(10.5).text_color(t.accent).hover((s) => s.bg(t.hover))
          .tooltip("新建场景分类")
          .on_click((_e, cx) => this.openCreateCatModal(cx)).child("+ 新建")))
      .child(div().flex_1().w_full().min_h(0).relative().overflow_hidden()
        .child(div().absolute().inset_0().px(6)
          .child(v_virtual_list("pm-cat-vlist", categoryFacets.length, CAT_ROW_H, (i) => categoryFacets[i].id, (range) => {
            const out = [];
            for (let i = range.start; i < Math.min(categoryFacets.length, range.end); i++) {
              out.push(this.categoryRow(t, categoryFacets[i]));
            }
            return out;
          }).track_scroll(this.catScroll).size_full()
            .on_item_click((catId, cx) => {
              this.changeList(lay.isThreePane, cx, () => {
                this.exitStackedSubView(lay.isThreePane);
                if (this.scope !== "archived") this.scope = "all";
                this.categoryId = this.categoryId === catId ? "__ALL__" : catId;
                this.planCache = null;
                this.scroll.scroll_to_item(0);
              });
            })
            .on_item_secondary_click((catId, _e, cx) => {
              const cat = this.store.categories.find((c) => c.id === catId);
              if (cat) this.openRenameCatModal(cat, cx);
            })))
        .child(scrollLane("pm-cat-vlist")))
      .when(tagFacets.length > 0, (e) => e.child(v_flex().flex_none().max_h(120).px(8).py(6).gap(4).border_t(1).border_color(t.border).overflow_hidden()
        .child(div().text_size(10).font_semibold().text_color(t.dim).child("高频标签"))
        .child(h_flex().gap(4).flex_wrap()
          .children(tagFacets.slice(0, 10).map((tf) => {
            const on = this.tagFilter === tf.tag;
            return h_flex().id(`pm-tg-${tf.tag}`).h(19).px(6).items_center().rounded(5).cursor_pointer().text_size(10)
              .when(on, (x) => x.bg(tint(t.accent, "22")).text_color(t.accent).font_medium())
              .when(!on, (x) => x.bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover)))
              .on_click((_e, cx) => this.changeList(lay.isThreePane, cx, () => { this.exitStackedSubView(lay.isThreePane); if (this.scope === "trash") this.scope = "all"; this.tagFilter = on ? null : tf.tag; this.planCache = null; this.scroll.scroll_to_item(0); }))
              .child(`#${tf.tag}`);
          })))))
      .child(h_flex().flex_none().h(32).px(8).gap(4).items_center().border_t(1).border_color(t.border)
        .child(h_flex().id("pm-import-json").flex_1().h(22).px(5).items_center().justify_center().rounded(5).cursor_pointer().bg(t.raised).text_size(10.5).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("导入 JSON 或 Markdown 备份（100% 全字段对齐，自动保留 .bak）")
          .on_click((_e, cx) => this.importJson(cx)).child("↑ 导入"))
        .child(h_flex().id("pm-export-json").h(22).px(6).items_center().rounded(5).cursor_pointer().bg(t.raised).text_size(10.5).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("导出全量 JSON 备份到 Downloads（含全部字段、分类、归档与回收站）")
          .on_click((_e, cx) => this.exportJson(cx)).child("↓ JSON"))
        .child(h_flex().id("pm-export-md").h(22).px(6).items_center().rounded(5).cursor_pointer().bg(t.raised).text_size(10.5).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("导出全量无损 Markdown 到 Downloads（含全部字段，支持再次导入 100% 对齐）")
          .on_click((_e, cx) => this.exportMarkdown(cx)).child("↓ MD")))
      .child(this.colSplitter(t, "left", lay.leftWidth));
  }

  detailPanel(t, p, isThreePane, lay) {
    const wrapBase = v_flex().relative()
      .when(isThreePane, (e) => e.flex_none().w(lay.detailWidth).border_l(1).border_color(this.colDragging?.side === "right" ? t.accent : t.border))
      .when(!isThreePane, (e) => e.flex_1().min_w(0))
      .h_full().min_h(0).bg(t.background);

    if (this.editing) {
      const ed = this.editing;
      const catBtn = (c) => {
        const on = ed.category === c.id;
        return h_flex().id(`pm-ed-cat-${c.id}`).h(22).px(7).items_center().rounded(5).cursor_pointer().text_size(11)
          .when(on, (e) => e.bg(t.accent).text_color(t.background).font_medium())
          .when(!on, (e) => e.bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover)))
          .on_click((_e, cx) => { ed.category = c.id; cx.notify(); }).child(c.label);
      };
      return wrapBase
        .child(h_flex().flex_none().h(34).px(10).gap(6).items_center().border_b(1).border_color(t.border)
          .child(div().flex_1().text_size(12).font_semibold().child(ed.isNew ? "新建 Prompt" : `编辑 ${ed.id}`))
          .child(h_flex().id("pm-ed-cancel").h(22).px(8).items_center().rounded(5).cursor_pointer().bg(t.raised).text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.leaveEditor(cx)).child("取消"))
          .child(h_flex().id("pm-ed-save").h(22).px(10).items_center().rounded(5).cursor_pointer().bg(t.accent).text_size(11).font_semibold().text_color(t.background)
            .on_click((_e, cx) => this.saveEditor(cx)).child("保存")))
        .child(v_flex().relative().flex_1().w_full().min_w(0).min_h(0).child(v_flex().id("pm-d-scroll").flex_1().w_full().min_w(0).min_h(0).p(12).gap(10).overflow_y_scroll().track_scroll(this.detailScroll)
          .child(v_flex().gap(4)
            .child(div().text_size(11).text_color(t.muted).child("标题 *"))
            .child(h_flex().h(28).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
              .child(Input.new(this.edTitle).flex_1().min_w(0).text_size(12).text_color(t.foreground))))
          .child(h_flex().gap(6).items_center()
            .child(div().text_size(11).text_color(t.muted).child("类型:"))
            .child(h_flex().id("pm-ed-k-prompt").h(22).px(8).items_center().rounded(5).cursor_pointer().text_size(11)
              .bg(ed.kind === "prompt" ? t.selected : t.raised).text_color(ed.kind === "prompt" ? t.foreground : t.muted)
              .on_click((_e, cx) => { ed.kind = "prompt"; cx.notify(); }).child("Prompt 指令"))
            .child(h_flex().id("pm-ed-k-prin").h(22).px(8).items_center().rounded(5).cursor_pointer().text_size(11)
              .bg(ed.kind === "principle" ? t.selected : t.raised).text_color(ed.kind === "principle" ? t.foreground : t.muted)
              .on_click((_e, cx) => { ed.kind = "principle"; cx.notify(); }).child("思维心法")))
          .when(Boolean(ed.wasArchived || ed.archived), (x) => x.child(h_flex().id("pm-ed-arch-toggle").h(26).px(8).gap(6).items_center().rounded(6).cursor_pointer().text_size(11).border_1()
            .when(ed.archived, (b) => b.bg(tint(t.blocked, "18")).border_color(tint(t.blocked, "55")).text_color(t.blocked))
            .when(!ed.archived, (b) => b.bg(tint(t.ansi2, "16")).border_color(tint(t.ansi2, "50")).text_color(t.ansi2))
            .on_click((_e, cx) => { ed.archived = !ed.archived; cx.notify(); })
            .child(ed.archived ? "📦 当前已归档（仅在归档中显示）· 点此恢复为活跃" : "✓ 保存后将恢复为活跃条目（点此改回已归档）")))
          .child(v_flex().gap(4)
            .child(div().text_size(11).text_color(t.muted).child("场景分类"))
            .child(h_flex().gap(5).flex_wrap().children(this.store.categories.map(catBtn))))
          .child(v_flex().gap(4)
            .child(div().text_size(11).text_color(t.muted).child("适用时机"))
            .child(h_flex().h(26).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
              .child(Input.new(this.edWhen).flex_1().min_w(0).text_size(11.5).text_color(t.foreground))))
          .child(v_flex().gap(4)
            .child(div().text_size(11).text_color(t.muted).child("标签（逗号分隔）"))
            .child(h_flex().h(26).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
              .child(Input.new(this.edTags).flex_1().min_w(0).text_size(11.5).text_color(t.foreground))))
          .child(v_flex().gap(4)
            .child(div().text_size(11).text_color(t.muted).child("Prompt 正文 *（支持 {{变量}} / 【变量】 占位符）"))
            .child(Textarea.new(this.edPrompt).w_full().h(160).p(8).rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(12).text_color(t.foreground)))
          .child(v_flex().gap(4)
            .child(div().text_size(11).text_color(t.muted).child("English · Pro 变体（可选）"))
            .child(Textarea.new(this.edEnVariant).w_full().h(100).p(8).rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(11.5).text_color(t.foreground)))
          .child(v_flex().gap(4)
            .child(div().text_size(11).text_color(t.muted).child("备注 / 避坑说明"))
            .child(h_flex().h(26).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
              .child(Input.new(this.edNotes).flex_1().min_w(0).text_size(11.5).text_color(t.foreground)))))
        .child(scrollLane("pm-d-scroll")))
        .when(isThreePane, (e) => e.child(this.colSplitter(t, "right", lay.detailWidth)));
    }

    if (!p) {
      return wrapBase.items_center().justify_center().p(20).gap(6)
        .child(svg("mods/prompt-manager/prompts.svg").size(22).text_color(t.dim))
        .child(div().text_size(12.5).font_medium().text_color(t.muted).child(this.scope === "trash" ? "点「恢复」把 Prompt 放回原来的分类" : "点击左侧任意 Prompt 查看详情"))
        .when(this.scope !== "trash", (e) => e.child(div().text_size(11).text_color(t.dim).child("支持变量填空、双语变体切换、一键复制与无回车填入终端")))
        .when(isThreePane, (e) => e.child(this.colSplitter(t, "right", lay.detailWidth)));
    }

    const activeText = this.getActiveText(p);
    const vars = extractVariables(activeText);
    const rendered = renderPromptTemplate(activeText, this.varValues);
    const filledCount = vars.filter((v) => String(this.varValues[v] ?? "").trim()).length;

    const btn = (id, label, fn, { accent = false, danger = false, on = false, tip = null } = {}) => h_flex().id(id).h(24).px(8).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
      .when(accent, (e) => e.bg(t.accent).text_color(t.background).font_semibold().hover((s) => s.bg(tint(t.accent, "dd"))))
      .when(!accent && danger, (e) => e.bg(tint(t.ansi1, "1c")).text_color(t.ansi1).hover((s) => s.bg(tint(t.ansi1, "30"))))
      .when(!accent && !danger && on, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!accent && !danger && !on, (e) => e.bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .when(Boolean(tip), (e) => e.tooltip(tip))
      .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); })
      .child(label);

    return wrapBase
      .child(h_flex().flex_none().h(34).px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .when(!isThreePane, (e) => e.child(h_flex().id("pm-d-back").h(22).px(7).items_center().rounded(5).cursor_pointer().bg(t.raised).text_size(11).text_color(t.foreground).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.detailId = null; cx.notify(); }).child("← 返回列表")))
        .child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(tint(t.accent, "1e")).text_size(10).font_medium().text_color(t.accent).child(p.id))
        .child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(p._catLabel))
        .when(p.use_count > 0, (e) => e.child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(tint(t.accent, "16")).text_size(10).font_medium().text_color(t.accent).child(`已用 ${p.use_count} 次`)))
        .when(p.archived, (e) => e.child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child("已归档")))
        .child(div().flex_1())
        .when(isThreePane, (e) => e.child(div().id("pm-d-close").px(5).py(2).rounded(4).cursor_pointer().text_size(11).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.detailId = null; cx.notify(); }).child("✕"))))
      .child(v_flex().relative().flex_1().w_full().min_w(0).min_h(0).child(v_flex().id("pm-d-scroll").flex_1().w_full().min_w(0).min_h(0).p(12).gap(10).overflow_y_scroll().track_scroll(this.detailScroll)
        .child(v_flex().w_full().min_w(0).gap(6)
          .child(div().w_full().min_w(0).text_size(14).font_semibold().text_color(t.foreground).child(p.title))
          .child(h_flex().w_full().min_w(0).gap(5).flex_wrap()
            .child(btn("pm-d-paste", "⚡ 填入终端", (cx) => this.pasteToTerminal(p, cx), { accent: true, tip: "粘贴到下面写明的终端/Agent 输入框（不自动回车）" }))
            .child(btn("pm-d-copy", "📋 复制", (cx) => this.copyPrompt(p, cx), { tip: "复制当前渲染后的 Prompt 正文" }))
            .child(btn("pm-d-edit", "✎ 编辑", (cx) => this.openEditEditor(p, cx)))
            .child(btn("pm-d-pin", p.pinned ? "取消置顶" : "置顶", (cx) => this.togglePin(p, cx), { on: p.pinned }))
            .child(btn("pm-d-arch", p.archived ? "取消归档" : "归档", (cx) => this.toggleArchive([p], !p.archived, cx), { on: p.archived }))
            .child(btn("pm-d-del", "删除", (cx) => this.deleteImmediate([p], cx), { danger: true, tip: "移入回收站，之后仍可从「回收站」恢复" })))
          .child(div().id("pm-d-target").w_full().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(this.pasteTargetText())))
        // Variant switcher
        .when((p.variants || []).length > 0, (e) => e.child(h_flex().w_full().gap(4).flex_wrap().items_center()
          .child(btn("pm-var-main", "主正文", (cx) => { this.activeVariantIdx = -1; this.syncVarSlots(p); cx.notify(); }, { on: this.activeVariantIdx === -1 }))
          .children((p.variants || []).map((v, idx) =>
            btn(`pm-var-${idx}`, v.label, (cx) => { this.activeVariantIdx = idx; this.syncVarSlots(p); cx.notify(); }, { on: this.activeVariantIdx === idx })))))
        // Smart Variable Fill-in Card (uses pre-allocated InputState pool from init())
        .when(vars.length > 0, (e) => {
          const boundVars = vars.slice(0, MAX_VAR_SLOTS);
          return e.child(v_flex().w_full().min_w(0).p(10).gap(7).rounded(8).bg(tint(t.accent, "0c")).border_1().border_color(tint(t.accent, "38"))
            .child(h_flex().items_center().gap(6)
              .child(div().flex_1().text_size(11.5).font_semibold().text_color(t.accent).child(`智能占位符填空 (${filledCount}/${vars.length})`))
              .when(filledCount > 0, (x) => x.child(div().id("pm-vars-clear").px(5).cursor_pointer().text_size(10.5).text_color(t.dim).hover((s) => s.text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.varValues = {};
                  this.syncVarSlots(p);
                  cx.notify();
                }).child("清空"))))
            .children(boundVars.map((vName, idx) => {
              this.varSlotNames[idx] = vName;
              const slotInput = this.varSlotInputs[idx];
              return h_flex().w_full().min_w(0).gap(6).items_center()
                .child(div().flex_none().w(96).truncate().text_size(11).text_color(t.muted).child(vName))
                .child(h_flex().flex_1().min_w(0).h(24).px(7).items_center().rounded(5).bg(t.background).border_1().border_color(t.border)
                  .when(Boolean(slotInput), (x) => x.child(Input.new(slotInput).flex_1().min_w(0).text_size(11.5).text_color(t.foreground))));
            }))
            .when(vars.length > MAX_VAR_SLOTS, (x) => x.child(div().text_size(10.5).text_color(t.dim).child(`+${vars.length - MAX_VAR_SLOTS} 个变量超出快速填空上限，可在填入终端后补充`))));
        })
        // Prompt Body Card
        .child(v_flex().w_full().min_w(0).p(10).gap(6).rounded(8).bg(t.raised).border_1().border_color(t.border)
          .child(h_flex().items_center().gap(6)
            .child(div().flex_1().text_size(11).font_semibold().text_color(t.dim).child(this.activeVariantIdx >= 0 ? `变体正文 · ${p.variants[this.activeVariantIdx]?.label}` : "Prompt 正文"))
            .child(div().text_size(10).text_color(t.dim).child(`${rendered.length} 字`)))
          .child(div().w_full().min_w(0).text_size(12).text_color(t.foreground)
            .child(TextView.markdown("pm-d-body", promptBodyMarkdown(rendered)).raw_html(false).selectable(true))))
        // Usage Guidance Card
        .when(Boolean(p.when_to_use || p.dont_use_when || p.anti_pattern || p.notes || p.tags.length), (e) => e.child(v_flex().w_full().min_w(0).p(10).gap(6).rounded(8).bg(t.raised).border_1().border_color(t.border)
          .when(Boolean(p.when_to_use), (x) => x.child(v_flex().gap(2)
            .child(div().text_size(10.5).font_semibold().text_color(t.ansi2).child("适用时机"))
            .child(div().text_size(11.5).text_color(t.foreground).child(p.when_to_use))))
          .when(Boolean(p.dont_use_when), (x) => x.child(v_flex().gap(2)
            .child(div().text_size(10.5).font_semibold().text_color(t.blocked).child("何时勿用"))
            .child(div().text_size(11.5).text_color(t.muted).child(p.dont_use_when))))
          .when(Boolean(p.anti_pattern), (x) => x.child(v_flex().gap(2)
            .child(div().text_size(10.5).font_semibold().text_color(t.ansi1).child("常见反例"))
            .child(div().text_size(11.5).text_color(t.muted).child(p.anti_pattern))))
          .when(Boolean(p.notes), (x) => x.child(v_flex().gap(2)
            .child(div().text_size(10.5).font_semibold().text_color(t.dim).child("备注"))
            .child(div().text_size(11.5).text_color(t.muted).child(p.notes))))
          .when(p.tags.length > 0, (x) => x.child(h_flex().gap(4).flex_wrap().pt(2)
            .children(p.tags.map((tg) => div().px(6).h(18).flex().items_center().rounded(5).bg(t.background).text_size(10).text_color(t.muted).child(`#${tg}`)))))))
        .child(scrollLane("pm-d-scroll"))))
      .when(isThreePane, (e) => e.child(this.colSplitter(t, "right", lay.detailWidth)));
  }

  render(cx) {
    const sharedRev = shared("prompt-manager.rev");
    if (sharedRev?.rev && sharedRev.rev > this.rev) {
      this.syncFromSharedRev(sharedRev, cx, { fromRender: true });
    }
    if (!this.editing && !this.batchMode) openKept(this, DRAFTS_KEY, cx, (draft, cx) => this.reopenDraft(draft, cx));
    const t = theme();
    const zoom = Number(settings()?.zoom) || 1;
    const activeSpNow = (spaces() ?? []).find((s) => s.active) || null;
    const activeTabNow = (activeSpNow?.tabs ?? []).find((tb) => tb.active)?.id || "";
    const isStandaloneNow = this.standalone || Boolean(activeTabNow && (panes() ?? []).some((p) => p.tab === activeTabNow && p.mod === "prompt-manager"));
    const cachedWide = isStandaloneNow ? cacheState.sizeByMode.wide : cacheState.sizeByMode.narrow;
    const wide = this.size?.width > 0 ? this.size.width / zoom : (cachedWide > 0 ? cachedWide : (isStandaloneNow ? 1280 : 380));
    this._renderedWide = wide;
    this._renderedStandalone = isStandaloneNow;
    const lay = computePromptLayout(wide, this.leftWidth, this.detailWidth);
    const { isWide, isThreePane } = lay;
    const binSearch = this.scope === "trash" && Boolean(this.query.trim());
    if (binSearch && this.bin?.store !== this.store) this.prepareBin(cx);
    const plan = this.getPlan();
    const { items, stats, categoryFacets } = plan;
    const detailItem = this.detailId ? (this.byId.get(this.detailId) ?? null) : null;
    const activeMenuItem = this.activeMenuId ? (this.byId.get(this.activeMenuId) ?? null) : null;
    const showStackedDetail = !isThreePane && !this.batchMode && (Boolean(detailItem) || Boolean(this.editing));
    const compactHeader = wide > 0 && wide < 420;
    const selectedCount = this.selectedIds.size;
    const guardOverlay = (cx) => { this.overlayClickGuardUntil = Date.now() + 240; cx.stop_propagation(); };

    const pill = (id, label, on, fn, count = null, autoNotify = true) => h_flex().id(id).h(22).px(7).gap(3).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
      .when(on, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { cx.stop_propagation(); if (fn(cx) !== false && autoNotify) cx.notify(); })
      .child(label)
      .when(count !== null, (e) => e.child(div().text_size(9.5).text_color(t.dim).child(String(count))));

    const header = h_flex().flex_none().h(36).px(10).gap(5).items_center().border_b(1).border_color(t.border)
      .child(svg("mods/prompt-manager/prompts.svg").size(14).flex_none().text_color(t.accent))
      .child(div().font_semibold().text_size(13).child("Prompt 库"))
      .child(div().flex_none().px(5).h(18).flex().items_center().rounded(9).bg(t.raised).text_size(10).text_color(t.muted).child(
        this.scope === "trash" ? `回收站 ${items.length}/${stats.trashTotal}` : this.scope === "archived" ? `归档 ${stats.filteredTotal}/${stats.archivedTotal}` : `${stats.filteredTotal}/${stats.total}`,
      ))
      .child(div().flex_1())
      .child(h_flex().id("pm-new").h(23).px(7).flex_none().items_center().rounded(6).cursor_pointer().bg(t.accent).text_size(11).font_semibold().text_color(t.background)
        .on_click((_e, cx) => this.openNewEditor(cx)).child(compactHeader ? "+" : "+ 新建"))
      .when(this.scope !== "trash", (h) => h.child(h_flex().id("pm-batch").h(23).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
        .when(this.batchMode, (e) => e.bg(tint(t.accent, "22")).text_color(t.accent).font_medium())
        .when(!this.batchMode, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .tooltip("批量归类 / 归档 / 删除")
        .on_click((_e, cx) => this.leaveEditor(cx, () => {
          this.batchMode = !this.batchMode;
          this.activeMenuId = null;
          this.armedDelete = null;
          if (this.batchMode) this.detailId = null;
          else this.selectedIds.clear();
        })).child(this.batchMode ? `☑ (${selectedCount})` : (compactHeader ? "☐" : "☐ 批量"))))
      .child(h_flex().id("pm-sync").h(23).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("刷新本地 Prompt 列表")
        .on_click((_e, cx) => this.loadStore(cx))
        .child(this.syncing ? svg(CHROME("spinner")).size(12).spin(900) : div().child("↻")))
      .when(!isStandaloneNow, (e) => e.child(h_flex().id("pm-wide").h(23).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("在宽屏独立标签页打开三栏 Prompt 工作台 (Ctrl+Cmd+K)")
        .on_click(() => run("tabs-names.open-prompts-tab")).child(compactHeader ? "↗" : "↗ 宽屏")))
      .when(isStandaloneNow, (e) => e.child(h_flex().id("pm-dock-sidebar").h(23).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("关闭宽屏标签并回落到右侧边栏")
        .on_click(() => run("tabs-names.dock-prompts")).child(compactHeader ? "↙" : "↙ 侧边栏")));

    const narrowNav = !isWide
      ? buildPromptNavModel({ stats, categoryFacets, scope: this.scope, categoryId: this.categoryId, tagFilter: this.tagFilter })
      : null;

    const mainCol = v_flex().flex_1().h_full().min_w(0).min_h(0).overflow_hidden()
      // Narrow unified filter strip: 全部 + 常用 + 场景分类 (+ progressive 归档 when >0)
      .when(!isWide, (e) => e.child(h_flex().flex_none().px(8).py(5).gap(3).flex_wrap().border_b(1).border_color(t.border)
        .children(narrowNav.narrowPills.map((item) => pill(
          item.domId,
          item.label,
          item.active,
          (cx) => this.changeList(isThreePane, cx, () => {
            if (item.kind === "scope") { this.switchScope(item.id, { isThreePane }); return; }
            this.exitStackedSubView(isThreePane);
            if (this.scope !== "archived") this.scope = "all";
            this.categoryId = this.categoryId === item.id ? "__ALL__" : item.id;
            this.planCache = null;
            this.scroll.scroll_to_item(0);
          }),
          item.count,
        )))))
      // Search & Lang/Sort bar
      .child(h_flex().flex_none().h(34).px(8).gap(5).items_center().border_b(1).border_color(t.border)
        .child(h_flex().flex_1().min_w(0).h(24).pl(8).pr(4).gap(4).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
          .child(svg(CHROME("search")).size(12).flex_none().text_color(t.dim))
          .child(Input.new(this.searchInput).flex_1().min_w(0).text_size(12).text_color(t.foreground))
          .when(Boolean(this.query || this.searchInput.value()), (x) => x.child(div().id("pm-q-clr").flex_none().px(4).rounded(4).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("清空搜索")
            .on_click((_e, cx) => { cx.stop_propagation(); this.searchInput.set_value(""); this.query = ""; this.planCache = null; this.scroll.scroll_to_item(0); this.searchInput.focus(); cx.notify(); }).child("✕"))))
        .child(pill("pm-sort", this.sortBy === "used" ? "按次数" : this.sortBy === "smart" ? "置顶优先" : "最新", false, () => {
          this.sortBy = this.sortBy === "used" ? "smart" : this.sortBy === "smart" ? "recent" : "used";
          this.planCache = null;
        })))
      // Fixed-height Batch Toolbar (Zero-CLS!)
      .when(this.batchMode, (e) => {
        const armed = Boolean(this.armedDelete);
        return e.child(h_flex().flex_none().h(32).px(10).gap(5).items_center().overflow_hidden().bg(tint(t.accent, "10")).border_b(1).border_color(tint(t.accent, "44"))
          .when(!armed, (row) => row
            .child(div().flex_none().text_size(11).font_semibold().text_color(t.accent).child(`已选 ${selectedCount} 条`))
            .child(pill("pm-b-all", "全选", false, () => { for (const it of items) this.selectedIds.add(it.id); }))
            .when(selectedCount > 0, (x) => x
              .child(pill("pm-b-clr", "清空", false, () => { this.selectedIds.clear(); }))
              .child(pill("pm-b-cat", "归类…", false, (cx) => this.openBatchMoveModal([...this.selectedIds], cx), null, false))
              .child(pill("pm-b-arch", this.scope === "archived" ? "取消归档" : "归档", false, (cx) => {
                const targets = this.store.prompts.filter((p) => this.selectedIds.has(p.id));
                this.toggleArchive(targets, this.scope !== "archived", cx);
              }, null, false))
              .child(h_flex().id("pm-b-del").h(22).px(8).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).font_semibold()
                .bg(tint(t.ansi1, "20")).text_color(t.ansi1).hover((s) => s.bg(tint(t.ansi1, "32")))
                .on_click((_e, cx) => {
                  const targets = this.store.prompts.filter((p) => this.selectedIds.has(p.id));
                  this.armBatchDelete(targets, cx);
                }).child(`删除 (${selectedCount})`)))
            .child(div().flex_1())
            .child(pill("pm-b-done", "完成", false, () => { this.batchMode = false; this.selectedIds.clear(); this.armedDelete = null; })))
          .when(armed, (row) => row
            .child(div().flex_none().text_size(11).font_semibold().text_color(t.ansi1).child("移入回收站（可撤销）"))
            .child(h_flex().id("pm-b-del-ok").h(22).px(9).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).font_semibold()
              .bg(t.ansi1).text_color(t.background)
              .on_click((_e, cx) => this.deleteImmediate(this.armedDelete.items, cx)).child(`确认删除 ${this.armedDelete.items.length} 条？`))
            .child(div().flex_1())
            .child(pill("pm-b-del-no", "取消", false, () => { this.armedDelete = null; }))));
      })
      // Virtualized Prompt List
      .child(this.error && !this.store.prompts.length
        ? div().flex_1().p(14).text_size(12).text_color(t.ansi1).child(this.error)
        : binSearch && !this.bin.prepared
        ? div().flex_1().p(16).text_size(12.5).text_color(t.muted).child("正在搜索…")
        : items.length === 0
          ? (() => {
            const canExpandAll = Boolean(this.query) && (this.scope !== "all" || this.categoryId !== "__ALL__" || Boolean(this.tagFilter) || Boolean(this.langFilter));
            const allHits = canExpandAll ? buildPromptPlan(this.prepared, { scope: "all", categoryId: "__ALL__", query: this.query }).items.length : 0;
            const archHits = Boolean(this.query) && this.scope !== "archived"
              ? buildPromptPlan(this.prepared, { scope: "archived", categoryId: "__ALL__", query: this.query }).items.length
              : 0;
            return v_flex().flex_1().p(16).gap(6)
              .child(div().text_size(12.5).font_medium().text_color(t.muted).child(
                this.query
                  ? "未找到匹配的 Prompt"
                  : this.scope === "trash"
                    ? "回收站是空的"
                    : this.scope === "archived"
                    ? "暂无已归档 Prompt"
                    : this.scope === "recent"
                      ? "暂无常用 Prompt"
                      : "当前分类暂无 Prompt",
              ))
              .child(div().text_size(11).text_color(t.dim).child(
                this.query
                  ? (allHits > 0 || archHits > 0
                    ? "当前筛选范围内无匹配，可直接扩大范围查看命中结果。"
                    : "已全文检索标题、正文、英文变体、适用时机、何时勿用、反模式、备注与标签，均无命中。")
                  : this.scope === "archived"
                    ? "在任意 Prompt 的详情页或行菜单「⋯」中点击「归档」后，条目会收纳到这里并可随时恢复。"
                    : "点击右上角「+ 新建」收录新 Prompt，或点左下角「↑ 导入」恢复 JSON / Markdown 备份。",
              ))
              .when(allHits > 0 || archHits > 0, (e) => e.child(h_flex().gap(6).flex_wrap().mt(4)
                .when(allHits > 0, (x) => x.child(h_flex().id("pm-q-expand-all").h(24).px(9).flex_none().items_center().rounded(6).cursor_pointer().bg(tint(t.accent, "1c")).text_size(11).font_medium().text_color(t.accent).hover((s) => s.bg(tint(t.accent, "2c")))
                  .on_click((_e, cx) => {
                    this.scope = "all";
                    this.categoryId = "__ALL__";
                    this.tagFilter = null;
                    this.langFilter = null;
                    this.planCache = null;
                    this.scroll.scroll_to_item(0);
                    cx.notify();
                  }).child(`在全部 Prompt 中搜索 (${allHits})`)))
                .when(archHits > 0, (x) => x.child(h_flex().id("pm-q-expand-arch").h(24).px(9).flex_none().items_center().rounded(6).cursor_pointer().bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => {
                    this.scope = "archived";
                    this.categoryId = "__ALL__";
                    this.tagFilter = null;
                    this.langFilter = null;
                    this.planCache = null;
                    this.scroll.scroll_to_item(0);
                    cx.notify();
                  }).child(`查看已归档命中 (${archHits})`)))));
          })()
          : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
            .on_mouse_down("left", (e) => {
              this.hitMenuBadge = !this.batchMode && isRowMenuBadgeHit(e?.bounds?.width, e?.local_position?.x, settings()?.zoom);
            })
            .child(div().absolute().inset_0()
              .child(v_virtual_list("pm-vlist", items.length, ROW_H, (i) => items[i].id, (range) => {
                const rows = items.slice(range.start, range.end);
                return (this.scope === "trash" ? prepareTrash(this.store, rows).items : rows).map((p) => this.promptRow(t, p));
              }).track_scroll(this.scroll).size_full()
                .on_item_click((id, cx) => {
                  if (Date.now() < (this.overlayClickGuardUntil || 0)) return;
                  const hitMenu = this.hitMenuBadge;
                  this.hitMenuBadge = false;
                  if (this.scope === "trash") {
                    if (hitMenu) this.restoreDeleted(id, cx);
                  } else if (this.batchMode) {
                    this.selectedIds = toggleBatchKey(this.selectedIds, id);
                    this.armedDelete = null;
                    cx.notify();
                  } else if (hitMenu) {
                    this.activeMenuId = this.activeMenuId === id ? null : id;
                    cx.notify();
                  } else {
                    this.selectDetail(id, cx);
                  }
                })
                .on_item_secondary_click((id, _e, cx) => {
                  if (this.scope === "trash") return;
                  this.batchMode = false;
                  this.activeMenuId = id;
                  cx.notify();
                })))
            .child(scrollLane("pm-vlist")));

    const showRowDock = !this.batchMode && Boolean(activeMenuItem);
    return v_flex().id("prompt-manager").relative().size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(12.5)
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
        if (leaveKey(this, e, cx)) return;
        if (e.key === "escape") {
          if (this.catModal) { this.leaveEditor(cx); cx.stop_propagation(); }
          else if (this.delCatModal) { this.delCatModal = null; cx.stop_propagation(); cx.notify(); }
          else if (this.editing) { this.leaveEditor(cx); cx.stop_propagation(); }
          else if (this.armedDelete) { this.armedDelete = null; cx.stop_propagation(); cx.notify(); }
          else if (this.activeMenuId) { this.activeMenuId = null; cx.stop_propagation(); cx.notify(); }
          else if (this.batchMode) { this.batchMode = false; this.selectedIds.clear(); cx.stop_propagation(); cx.notify(); }
          else if (this.detailId) { this.detailId = null; cx.stop_propagation(); cx.notify(); }
        }
      })
      .when(Boolean(this.colDragging), (e) => e
        .on_window_mouse_move((m, cx) => this.dragCol(m, zoom, wide, cx))
        .on_window_mouse_up("left", (_m, cx) => this.dropCol(cx)))
      .child(header)
      .child(isThreePane
        ? h_flex().flex_1().w_full().min_w(0).min_h(0).items_stretch()
          .child(this.categorySidebar(t, plan, lay))
          .child(mainCol)
          .child(this.detailPanel(t, detailItem, true, lay))
        : isWide
          ? h_flex().flex_1().w_full().min_w(0).min_h(0).items_stretch()
            .child(this.categorySidebar(t, plan, lay))
            .child(showStackedDetail ? this.detailPanel(t, detailItem, false, lay) : mainCol)
          : (showStackedDetail ? this.detailPanel(t, detailItem, false, lay) : mainCol))
      // Floating Row Action Dock (Zero-CLS + GPUI click-through guard)
      .when(showRowDock, (e) => {
        const p = activeMenuItem;
        return e.child(h_flex().id("pm-row-dock").absolute().bottom(14).left(0).right(0).justify_center().px(12)
          .child(h_flex().max_w(560).px(10).h(36).gap(5).items_center().rounded(10).bg(t.popover).border_1().border_color(t.border).shadow_md()
            .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
            .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
            .child(div().max_w(130).min_w(0).truncate().text_size(11).font_medium().text_color(t.foreground).child(p.title))
            .child(div().w(1).h(14).bg(t.border))
            .child(pill("pm-act-paste", "⚡ 填入", true, (cx) => { guardOverlay(cx); this.pasteToTerminal(p, cx, { useActiveVariant: false }); }, null, false).tooltip(this.pasteTargetText()))
            .child(pill("pm-act-copy", "复制", false, (cx) => { guardOverlay(cx); this.copyPrompt(p, cx, { useActiveVariant: false }); }, null, false))
            .child(pill("pm-act-edit", "编辑", false, (cx) => { guardOverlay(cx); this.openEditEditor(p, cx); }, null, false))
            .child(pill("pm-act-pin", p.pinned ? "取消置顶" : "置顶", p.pinned, (cx) => { guardOverlay(cx); this.togglePin(p, cx); }, null, false))
            .child(pill("pm-act-arch", p.archived ? "取消归档" : "归档", p.archived, (cx) => { guardOverlay(cx); this.toggleArchive([p], !p.archived, cx); }, null, false))
            .child(h_flex().id("pm-act-del").h(22).px(7).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).bg(tint(t.ansi1, "1e")).text_color(t.ansi1).hover((s) => s.bg(tint(t.ansi1, "32")))
              .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
              .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
              .on_click((_e, cx) => { guardOverlay(cx); this.deleteImmediate([p], cx); }).child("删除"))
            .child(pill("pm-act-x", "✕", false, (cx) => { guardOverlay(cx); this.activeMenuId = null; }))));
      })
      // Floating Undo Toast (Zero-CLS + GPUI click-through guard)
      .when(Boolean(this.undoBanner), (e) => {
        const u = this.undoBanner;
        return e.child(h_flex().id("pm-undo-toast").absolute().bottom(showRowDock ? 58 : 14).left(0).right(0).justify_center().px(12)
          .child(h_flex().max_w(460).px(12).h(36).gap(10).items_center().rounded(10).bg(t.popover).border_1().border_color(tint(t.accent, "55")).shadow_md()
            .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
            .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
            .child(div().flex_none().w(7).h(7).rounded(4).bg(t.accent))
            .child(div().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(u.label))
            .child(h_flex().id("pm-undo-run").h(23).px(9).flex_none().items_center().rounded(6).cursor_pointer().bg(t.accent).text_size(11).font_semibold().text_color(t.background)
              .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
              .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
              .on_click((_e, cx) => { guardOverlay(cx); this.executeUndo(cx); }).child("↩ 撤销"))
            .child(div().id("pm-undo-x").px(4).flex_none().cursor_pointer().text_size(11).text_color(t.dim)
              .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
              .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
              .on_click((_e, cx) => { guardOverlay(cx); ++this.undoSeq; this.undoBanner = null; cx.notify(); }).child("✕"))));
      })
      // Floating Category Create / Rename / Batch-Move Modal (Zero-CLS + click-through guard)
      .when(Boolean(this.catModal), (e) => {
        const m = this.catModal;
        const isBatch = m.mode === "batch-move";
        const renCat = m.mode === "rename" ? this.store.categories.find((c) => c.id === m.catId) : null;
        return e.child(div().id("pm-cat-modal").absolute().inset_0().flex().items_center().justify_center().bg("#00000038")
          .on_mouse_down("left", (_e, cx) => { guardOverlay(cx); this.leaveEditor(cx); })
          .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
          .child(v_flex().id("pm-cat-card").w(340).p(16).gap(10).rounded(10).bg(t.popover).border_1().border_color(t.border).shadow_md()
            .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
            .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
            .child(div().text_size(13).font_semibold().child(isBatch ? `将 ${m.targetIds.length} 条 Prompt 归类到：` : m.mode === "create" ? "新建场景分类" : "编辑场景分类"))
            .when(isBatch, (x) => x.child(v_flex().gap(4)
              .children(this.store.categories.map((c) => h_flex().id(`pm-bm-${c.id}`).h(28).px(10).items_center().rounded(6).cursor_pointer().bg(t.raised).hover((s) => s.bg(t.hover))
                .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
                .on_click((_e, cx) => { guardOverlay(cx); this.moveItemsToCategory(m.targetIds, c.id, cx); }).child(c.label)))))
            .when(!isBatch, (x) => x
              .child(h_flex().h(28).px(8).items_center().rounded(6).bg(t.background).border_1().border_color(t.accent)
                .child(Input.new(this.catNameInput).flex_1().min_w(0).text_size(12).text_color(t.foreground)))
              .child(h_flex().h(26).px(8).items_center().rounded(6).bg(t.background).border_1().border_color(t.border)
                .child(Input.new(this.catDescInput).flex_1().min_w(0).text_size(11.5).text_color(t.foreground)))
              .child(h_flex().pt(4).gap(8).items_center()
                .when(Boolean(renCat && renCat.id !== "general"), (d) => d.child(h_flex().id("pm-cat-del-btn").h(25).px(9).items_center().rounded(6).cursor_pointer().bg(tint(t.ansi1, "1e")).text_size(11).text_color(t.ansi1)
                  .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
                  .on_click((_e, cx) => {
                    guardOverlay(cx);
                    const cnt = this.store.prompts.filter((p) => p.category === renCat.id).length;
                    this.catModal = null;
                    this.delCatModal = { cat: renCat, count: cnt };
                    cx.notify();
                  }).child("删除分类")))
                .child(div().flex_1())
                .child(h_flex().id("pm-cat-no").h(25).px(10).items_center().rounded(6).cursor_pointer().bg(t.raised).text_size(11).text_color(t.muted)
                  .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
                  .on_click((_e, cx) => { guardOverlay(cx); this.leaveEditor(cx); }).child("取消"))
                .child(h_flex().id("pm-cat-ok").h(25).px(12).items_center().rounded(6).cursor_pointer().bg(t.accent).text_size(11).font_semibold().text_color(t.background)
                  .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
                  .on_click((_e, cx) => { guardOverlay(cx); this.commitCatModal(cx); }).child("保存"))))));
      })
      // Floating Delete Category Confirm Modal
      .when(Boolean(this.delCatModal), (e) => {
        const d = this.delCatModal;
        return e.child(div().id("pm-del-cat-modal").absolute().inset_0().flex().items_center().justify_center().bg("#00000038")
          .on_mouse_down("left", (_e, cx) => { guardOverlay(cx); this.delCatModal = null; cx.notify(); })
          .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
          .child(v_flex().id("pm-del-cat-card").w(340).p(16).gap(10).rounded(10).bg(t.popover).border_1().border_color(tint(t.ansi1, "55")).shadow_md()
            .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
            .on_mouse_up("left", (_e, cx) => guardOverlay(cx))
            .child(div().text_size(13).font_semibold().child(`删除分类「${d.cat.label}」？`))
            .child(div().text_size(11.5).text_color(t.muted).child(d.count > 0 ? `该分类下的 ${d.count} 条 Prompt 不会被删除，将自动移入「通用场景」。` : "该分类当前为空，删除后不可恢复。"))
            .child(h_flex().pt(4).gap(8).justify_end()
              .child(h_flex().id("pm-dc-no").h(25).px(10).items_center().rounded(6).cursor_pointer().bg(t.raised).text_size(11).text_color(t.muted)
                .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
                .on_click((_e, cx) => { guardOverlay(cx); this.delCatModal = null; cx.notify(); }).child("取消"))
              .child(h_flex().id("pm-dc-ok").h(25).px(12).items_center().rounded(6).cursor_pointer().bg(t.ansi1).text_size(11).font_semibold().text_color(t.background)
                .on_mouse_down("left", (_e, cx) => guardOverlay(cx))
                .on_click((_e, cx) => { guardOverlay(cx); this.confirmDeleteCategory(d.cat, cx); }).child("确认删除")))));
      })
      .when(Boolean(this.leaving), (e) => e.child(leaveQuestion(this, t)));
  }
}
