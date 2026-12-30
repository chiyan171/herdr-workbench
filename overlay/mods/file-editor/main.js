// A text editor that opens as a pane beside the terminals: the files of a tab as a strip of
// tabs, long lines wrapped (or not, a file at a time), find and replace, Markdown shortcuts and a
// rendered preview, the find bar's matches lit in it too.
//
// One editor a tab. The Files panel (`file-explorer`) and the Search panel (`project-search`)
// split it in with props { tab } and ask for a file through shared state; the editor that
// belongs to that tab takes the request:
//   file-editor.open   { tab, path, on, at, select?, temporary?, aside? }   path is absolute; on: the
//                      machine, null for here; select: { line (from 1), start, end (in that line) },
//                      what a search found there, to show selected; aside: on the other side
// The Files tab of a space has props { workspace }, the space's id. A file asked for while that
// tab is being made waits in a list, which the space's editor takes:
//   herdr.fileOpenQueue   [{ space, path, on, at, select?, forceEditor? }]
//   herdr.pendingFilesWorkspace.<space>   when that tab was asked for, so that it is asked for once
//
// The pane has one side or two, left and right or one above the other (`sides`, `split`): each
// has its own strip of tabs, file shown and find bar, and a file is on one side at a time. The
// side that last took the keyboard (`cur`) is the one key commands and requests go to. A side
// left with no file goes. A Markdown file's rendered page can be a tab of the other side while
// its text is edited on this one (a doc with `of`: no file of its own).
//   file-editor.moved  { from, to, on, at }     a file or a folder was renamed or moved
// And it says which file it shows, for the panel to mark it in the tree:
//   file-editor.shown  { [tab]: { path, on } }  no entry: the tab's editor shows no file
// And how many of its files are unsaved, for who closes the tab (tabs-names):
//   file-editor.unsaved  { [tab]: { count, lost } }  lost: whose text does not come back in a new Files tab of this space
//
// Only whole files are edited: one cut short for its size is shown read-only. A file on another
// machine is saved through a shell script there (remote.js). Nothing is saved until asked
// (`save`), and a save is refused when the file changed since it was read: the editor then asks.
// What is open, and every unsaved text, is kept in this copy's localStorage as it is typed, so
// closing the pane, a reload of the mod or a restart loses nothing. Herdr finds that localStorage
// by the props as written, and gives a saved tab its props back with the keys sorted: so they say
// only which tab it is, with their keys in alphabetical order. It takes 8 MiB: a file whose
// unsaved text no longer fits says so (`unkept`).
//
// A file git has is held against the last commit: a strip beside the text marks where its
// lines were added, changed or deleted (diff.js), and next-change and prev-change go there.
//
// The editing itself is Herdr's `Editor`: undo, several cursors (Alt-click, Cmd-Alt-Up/Down),
// indenting, bracket pairs, folding. What this mod adds is in edit.js, and reaches it as key
// commands (keys.json, section `mod:file-editor`): save, find, replace, find-next, find-prev,
// escape, preview, wrap, close, close-all, close-others, close-right, toggle-pin,
// split-right, split-down, rotate, other-side, preview-aside,
// bold, italic, code, strike, link, bullets, numbers, tasks, comment,
// line-up, line-down, duplicate, next-same, next-change, prev-change, search-project.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input, TextareaState, Textarea, TextView, v_virtual_list, VirtualListScrollHandle, ScrollHandle } from "gpui-base";
import { appHome, props, shared, setShared, readTextFile, writeTextFile, exec, theme, settings, nextCommand, notify, keys, checking, panes, focused, layout, run, spaces, openOverlay, closeOverlay, terminals, window as app } from "herdr";
import * as edit from "./edit.js";
import * as diff from "./diff.js";
import * as remote from "./remote.js";
import { getCachedRemoteText, loadCachedRemoteText, readFast } from "./remote-read.js";
import * as fieldKeys from "./fieldkeys.js";
import * as previews from "./preview.js";
import { formatShortcut } from "./shortcut.js";
import { scanMarkdownBlocks } from "./markdown-images.mjs";
import { closeMedia, closeMermaid, mediaFor, mermaidFor, prepareMedia, prepareMermaid, retryMedia, retryMermaid } from "./markdown-media.js";
import { computeMermaidDisplaySize, hashMermaidDiagram, isDarkThemeColor } from "./mermaid-core.js";
import { normalizeMarkdownForPreview } from "./markdown-normalize.js";
import { HOST_GAVE_UP, WIDTH_NAMES } from "./host-files.js";
import { classifyTarget } from "./link-target.js";
import { openBuiltinWebOrHtml } from "./link-router.js";
import { resolveRevealInFinderCommand, revealInFinderLabel } from "./open-command.js";
import {
  classifyWorkspaceDoc, computeEmbeddedHtmlRect, computeImageScale,
  computeMarkdownDiagramMaxWidth, computeMarkdownFrameWidth,
  computeTabStripScrollTarget, DEFAULT_LRU_LIMITS, embeddedWebViewSignature, IMAGE_ZOOM_STEPS,
  MARKDOWN_WIDTH_PRESETS, needsHtmlReopenFromSync, normalizeViewPrefs, planHtmlSwitchSync,
  planLruEvictions, planTabManagerAction, resolveFileEditorTab, resolveMarkdownLayout,
  shouldCaptureOverlayBackdrop, shouldSendWebViewHeartbeat, shouldShowEmbeddedWebView, stepZoomPreset, summarizeWorkspaceMemory,
  tabChipMaxWidth, VIEW_PREFS_KEY, WV_HEARTBEAT_INTERVAL_MS,
} from "./workspace-core.js";
import {
  address as dvAddress, cachedDocPreviewSync as dvCachedDocPreviewSync,
  cachedPageSync as dvCachedPageSync, docPreviewEpoch as dvDocPreviewEpoch,
  extension as dvExtension,
  invalidatePreviewCache as dvInvalidatePreviewCache, invalidateStat as dvInvalidateStat,
  loadPreview as dvLoadPreview, loadXlsxSheet as dvLoadXlsxSheet,
  pageOf as dvPageOf, pagesOf as dvPagesOf, pageText as dvPageText,
  prefetchPages as dvPrefetchPages, relAppPath as dvRelAppPath,
  revalidateRemote as dvRevalidateRemote, thumbsOf as dvThumbsOf,
} from "./docview-engine.js";
import { shouldApplyExactUpgrade as dvShouldApplyExactUpgrade } from "./docview-view.js";
import { Viewer as DvViewer, markDecodedPath as dvMarkDecodedPath, renderStrip as dvRenderStrip, stripPlacement as dvStripPlacement } from "./docview-viewer.js";
import { SheetView as DvSheetView } from "./docview-sheet.js";
import { wvAction, wvAnnotate, wvBackdrop, wvClose, wvOpen, wvState, wvSync } from "./webview-bridge.js";
import { autolinkMarkdown } from "./link-scan.js";
import { fileExists, isWinPlatform } from "./platform-runtime.js";
import { openExternalTarget } from "./open-external.js";
import { pathBase, pathParent } from "./paths.js";
import { scrollLane } from "./scroll-lane.js";
import { OPEN_OVERLAYS_KEY, enterOverlay, leaveOverlay } from "./overlay-guard.js";
import {
  OVERLAY_PREP_ACK_KEY, OVERLAY_PREP_KEY, OVERLAY_PREWARM_KEY, WEB_PANEL_LIVE_KEY, ackOverlayPrep, clearWebPanelLive,
  cutoutsSignature, hasActiveOverlay, isOverlayPrepPending, modsBeside, prepAckIdForHost, prewarmReqIdForHost,
  resolveOverlayPlan, setWebPanelLive,
} from "./web-panel-guard.js";
import {
  BACKDROP_COMMIT_WAIT_MS, BACKDROP_MODES, BACKDROP_SYNC_CAPTURE_BUDGET_MS, computeAlignedBackdropBox,
  hasCommittedBackdrop, isPrewarmBackdropExpired, remainingCommitWaitMs, resolveBackdropFormat, resolveBackdropMode,
  snapRectToBackingPixels,
} from "./backdrop-core.js";

const DV_SLIDES = new Set(["ppt", "pptx", "pptm", "pps", "ppsx", "odp"]);
const dvBytes = (n) => (n == null ? "" : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

const MOD = "file-editor";
// The pane's name while it shows no file.
const TITLE = "Files";
const OPEN = "file-editor.open", MOVED = "file-editor.moved", SHOWN = "file-editor.shown", UNSAVED = "file-editor.unsaved";
const OPEN_QUEUE = "herdr.fileOpenQueue";
const WIDE_TREE_KEY = "file-editor.wideTree";
const TAB_ACTION = "file-editor.tab-action";
const TAB_ACTIONS = {
  "close": "Close",
  "close-others": "Close Others",
  "close-right": "Close to the Right",
  "close-all": "Close All",
};
// The Search panel (`project-search`), and what it reads in shared state (its header).
const SEARCH = "project-search", ASK = "project-search.toggle-ask";
// A request older than this was left by a window that closed before it was taken.
const FRESH = 10000;
// More text than this is shown cut short, and read-only.
const MOST = 400000;
// More of a file's lines than this don't go into one message: a Windows command line ends at 32767 characters.
const ASK_MOST = 12000;
// How often the file shown is read again, to notice a change made elsewhere (an agent, git),
// and how often the timer asks whether that is due: coming back to Herdr reads at the next tick.
const LOOK_EVERY = 5000, LOOK_TICK = 1000;
// How long after the last key the unsaved text is put in localStorage.
const STASH_AFTER = 800;
// How long after a key the marks of what changed are worked out again, and the least time
// between two looks at what the last commit has.
const MARK_AFTER = 200, HEAD_EVERY = 2000;
// The strip of marks: its width, and the least height of a mark.
const RULER = 8, MARK = 4;
// The text's size: the terminals' (as Herdr's own Files preview has it since 0.1.17), else SIZE.
// And how tall a row of it is for that size (GPUI's line height, the golden ratio, on whole
// pixels of the zoomed window).
const SIZE = 13;
const textSize = () => Number(settings()?.font_size) || SIZE;
const rowHeight = (zoom, size) => Math.round(size * 1.618034 * zoom) / zoom;
const NO_MARKS = { marks: [], lines: 1 };
// Going to a change: how many lines around it are brought into sight with it, and how long
// the editor is given to scroll between two moves of the cursor.
const AROUND = 3, MOVE_AFTER = 40;
// How long a place asked for is gone to again, when the file turns out to have changed on disk.
const GOAL_FOR = 3000;
const STORE = "state";
// The most characters of a text in one value of localStorage. Herdr takes 1 MiB, counted as JSON,
// where a character can be 6 bytes.
const PART = 170000;
const REFOCUS = 300, REFOCUS_SOON = 60;
const CSV_WIDTH = 150, CSV_MIN_WIDTH = 64, CSV_MAX_WIDTH = 800, CSV_GUTTER = 52;
const CSV_ROW = 27, CSV_EDIT_ROW = 76;
const csvWidth = width => Math.max(CSV_MIN_WIDTH, Math.min(CSV_MAX_WIDTH, width));
const linkModifier = e => (app()?.platform === "macos" ? e.modifiers?.platform : e.modifiers?.control)
  && !e.modifiers?.alt && !e.modifiers?.shift;
function webTabName(url) {
  try {
    const u = new URL(url);
    const tail = u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "").slice(0, 24) : "";
    return `🌐 ${u.host}${tail}`;
  } catch {
    return `🌐 ${String(url).replace(/^https?:\/\//i, "").slice(0, 32)}`;
  }
}
// At most this many of the find bar's matches are lit in the preview: each is a call in render().
const LIT_MOST = 300;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html", markdown: "md", mdx: "md" };
// The step a task begun in render() waits before it does anything: out of the draw, and
// still this pane's. Not `await null`: that continuation waits in the one job queue every mod
// shares, and runs in whichever view's drain comes first, under that mod's scope. What it then
// makes (a file's EditorState, a task) belongs to that mod and is released when that mod
// reloads, and localStorage goes to that mod's store. A sleep is resumed in this task's own.
// A task begun by a click (sourceLink()) waits the same step, to keep one rule.
const step = cx => cx.sleep(0);

// The two sides. The share of the pane the first one may have.
const SHARE_MIN = 0.15, SHARE_MAX = 0.85;
const share = n => Math.max(SHARE_MIN, Math.min(SHARE_MAX, Number(n) || 0.5));
// A tab is dragged once the pointer is this far from its press. With one side, a drop within
// EDGE of the pane from an edge makes a side there; the strip (STRIP tall) takes none.
const DRAG_FROM = 6, EDGE = 0.3, STRIP = 36;
const SPLIT_SAYS = { left: "Split left", right: "Split right", up: "Split up", down: "Split down" };

const base = path => pathBase(path);
const same = (a, b) => Boolean(a && b) && a.start === b.start && a.end === b.end;
const idOf = (path, on) => `${on ?? ""}\n${path}`;
// The tab that shows a file's rendered page on the other side.
const pageOf = id => `page\n${id}`;
// How much the tab block's panes fade when they are not the one in use (the layout's `veil`).
const veilOf = node => (node?.content?.tab ? Number(node.content.pane?.veil) || 0
  : (node?.children ?? []).reduce((found, child) => found || veilOf(child), 0));
// A theme color at `alpha` (two hex digits), when it is a plain #rrggbb.
const tint = (color, alpha) => (/^#[0-9a-f]{6}$/i.test(color ?? "") ? color + alpha : color);
const isDarkTheme = (t) => isDarkThemeColor(t?.background, globalThis.window?.appearance?.() ?? "");
// The editor's indent for a text (edit.indent()).
const indentOf = d => edit.indent(d.text, d.name);

// A key as Herdr's own labels write it ("cmd-shift-z": "⇧⌘Z" on a Mac, "Super ⇧ Z" elsewhere).
const keyLabel = chord => formatShortcut(chord, app()?.platform === "macos");
// What a control says when pointed at: what it does, and the key bound to it.
function hint(text, command) {
  const bound = keys().find(k => k.action === `${MOD}.${command}` && !k.keys.includes(" "));
  return bound ? `${text} (${keyLabel(bound.keys)})` : text;
}

function* readCsv(d, src) {
  let result = yield* previews.csvSteps(src, d.csvPage, d.csvColumnPage);
  const lastRowPage = Math.max(0, Math.ceil(result.rowCount / previews.CSV_ROWS) - 1);
  const lastColumnPage = Math.max(0, Math.ceil(result.columns / previews.CSV_COLS) - 1);
  if (d.csvPage > lastRowPage || d.csvColumnPage > lastColumnPage) {
    d.csvPage = Math.min(d.csvPage, lastRowPage);
    d.csvColumnPage = Math.min(d.csvColumnPage, lastColumnPage);
    result = yield* previews.csvSteps(src, d.csvPage, d.csvColumnPage);
  }
  for (const row of result.rows) for (const cell of row.cells) {
    cell.link = Boolean(edit.firstUrl(cell.display));
    cell.label = cell.display.replace(/\r\n|\r|\n/g, " ↵ ");
  }
  d.csv = { ...result, text: src, page: d.csvPage, columnPage: d.csvColumnPage };
}

// Module-local tab ownership table (auto-cleared on mod hot-reload, prevents cross-Space tab hijack).
const liveFileEditorTabs = new Map();

export default class FileEditor extends View {
  init(_props, cx) {
    const menu = props()?.tabMenu;
    if (menu) {
      this.overlay = props()?.overlay ?? null;
      this.menu = menu;
      this.menuAt = 0;
      if (!checking() && this.overlay) enterOverlay(this.overlay, shared, setShared);
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    const tabList = props()?.tabList;
    if (tabList) {
      this.overlay = props()?.overlay ?? null;
      this.tabList = tabList;
      this.tabListAt = Math.max(0, (tabList.items ?? []).findIndex(item => item.active));
      this.tabListScroll = ScrollHandle.new();
      if (!checking() && this.overlay) enterOverlay(this.overlay, shared, setShared);
      this.handle = cx.focus_handle();
      this.handle.focus();
      if (this.tabListAt > 0) cx.timer.after(0, () => { this.tabListScroll?.scroll_to_item?.(this.tabListAt); });
      return;
    }
    const initProps = props() ?? {};
    this.tab = initProps.tab ?? null;
    this.initWorkspace = typeof initProps.workspace === "string" && initProps.workspace ? initProps.workspace : null;
    this.isFilesTab = Object.keys(initProps).join() === "workspace"; // as every new one: they find the same localStorage
    const activeSp = spaces().find(s => s.active) || null;
    this.spaceId = this.initWorkspace ?? (focused()?.space ?? activeSp?.id ?? null);
    this.workspaceMode = true;
    this.root = initProps.root || (spaces().find(s => s.id === this.initWorkspace) ?? activeSp)?.folder || null;
    this.initOpen = initProps.open && typeof initProps.open.path === "string"
      ? initProps.open
      : (typeof initProps.file === "string" && initProps.file
        ? { path: initProps.file, on: initProps.on !== undefined ? initProps.on : null, select: initProps.select ?? null, forceEditor: Boolean(initProps.forceEditor) }
        : null);
    this.editor = `${Date.now()}-${Math.random()}`;
    this.docs = []; // the open files: each side's are its strip, in this order (see load())
    this.sides = [this.newSide()]; // one, or two: left and right, or one above the other
    this.cur = this.sides[0]; // the side that last took the keyboard
    this.split = null; // with two sides: { dir: "right" | "down", ratio: the first side's share }
    this.drag = null; // a tab pressed, or being dragged (pointer())
    this.sizing = false; // the line between the sides is being dragged
    this.lruSeq = 0;
    this.wvLastSig = "";
    this.wvSyncInFlight = false;
    this.wvPendingSync = null;
    this.wvLastTabId = null;
    this.wvVisibleTabId = null;
    this.wvLastHeartbeatAt = 0;
    this.wvHeartbeatInFlight = false;
    this.wvStageSize = null;
    this.wvExactBounds = null;
    this.wvLastViewport = null;
    this.wvLastAppearance = "light";
    this.viewPrefs = (() => {
      try { return normalizeViewPrefs(JSON.parse(localStorage.getItem(VIEW_PREFS_KEY) || "null")); }
      catch { return normalizeViewPrefs(null); }
    })();
    this.disposed = false;
    this.closing = null;
    this.serial = 0;
    this.seen = { open: 0, moved: Date.now() };
    this.handle = cx.focus_handle();
    fieldKeys.bind(MOD, cx);
    this.restore(cx);
    if (checking()) return;
    if (this.initOpen) this.load(this.initOpen, cx, true);
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        try { this.command(command, cx); } catch (e) { console.log(`file-editor command error: ${e?.message ?? e}`); }
        cx.notify();
      }
    });
    previews.prune();
    cx.timer.every(LOOK_TICK, cx => this.poll(cx));
    this._wvTimer = cx.timer.every(20, cx => {
      if (this.disposed || app()?.visible === false) return;
      const curDoc = this.doc(this.cur);
      const hasActiveHtml = Boolean(curDoc && !curDoc.of && curDoc.workspaceKind === "native-html" && !curDoc.hibernated && !curDoc.wvSourceMode);
      if (this.wvLastTabId || hasActiveHtml) {
        this.scheduleEmbeddedWebViewSync(cx, false);
        this.maybePrewarmWebViewBackdrop(cx);
        this.tickEmbeddedWebViewHeartbeat(cx);
      }
    });
  }

  // The timed look at the file shown. Not while Herdr is not the active app; the first tick
  // with Herdr active again looks at once, since the file may have been changed in another
  // app. Only the timer waits: a save, a request and a tab shown look by themselves.
  // `app` is Herdr's `window()`, null in a check.
  poll(cx) {
    if (app()?.visible !== false) for (const side of this.sides) this.checkDocView(this.doc(side), cx);
    if (app()?.active === false) { this.away = true; return; }
    const now = Date.now();
    if (!this.away && now - (this.lookedAt ?? 0) < LOOK_EVERY) return;
    this.away = false; this.lookedAt = now;
    for (const side of this.sides) {
      const d = this.doc(side);
      if (d && !d.on) { this.look(d, cx); this.head(d, cx); }
    }
  }

  // The pane is going (or the app): what was typed is kept for the next time.
  async close() {
    if (this.menu) {
      if (!checking() && this.overlay) leaveOverlay(this.overlay, shared, setShared);
      return;
    }
    if (this.tabList) {
      if (!checking() && this.overlay) leaveOverlay(this.overlay, shared, setShared);
      this.tabListScroll?.release?.();
      this.tabListScroll = null;
      return;
    }
    this.disposed = true;
    this._webPanelLiveAt = 0;
    clearWebPanelLive("file-editor", null, shared, setShared);
    this.wvPendingSync = null;
    this._wvTimer?.cancel?.();
    // Fire instant file-IPC /close BEFORE any async teardown (clearMarkdown/previews) so NSPanel hides in <1ms
    // even if Herdr drops pending async tasks during tab/pane destruction.
    const wvCloseIds = [...new Set([...this.docs.map(d => d.wvTabId), this.wvLastTabId, this.wvVisibleTabId].filter(Boolean))];
    this.wvLastTabId = null;
    this.wvVisibleTabId = null;
    const wvClosePromise = Promise.all(wvCloseIds.map(id => wvClose(id)));
    this.store();
    if (this.tab) {
      if (liveFileEditorTabs.get(this.tab) === this.editor) liveFileEditorTabs.delete(this.tab);
      this.say(null);
      this.sayUnsaved(null);
      const tMap = shared("herdr.toolTabs");
      if (tMap && this.spaceId && tMap[`${this.spaceId}\neditor`] === this.tab) {
        const next = { ...tMap };
        delete next[`${this.spaceId}\neditor`];
        setShared("herdr.toolTabs", next);
      }
      const pending = `herdr.pendingFilesWorkspace.${this.spaceId}`;
      if (shared(pending)) setShared(pending, null);
    }
    await Promise.all(this.docs.map(d => this.clearMarkdown(d)));
    await Promise.all(this.docs.map(d => previews.discard(d.media?.dir)));
    await wvClosePromise;
    for (const d of this.docs) {
      this.releaseDocViewSession(d);
      d.state?.release?.();
      d.csvEdit?.state?.release?.();
    }
    for (const side of this.sides ?? []) this.releaseSideHandles(side);
  }

  releaseSideHandles(side) {
    if (!side) return;
    side.query?.release?.();
    side.to?.release?.();
    side.tabsScroll?.release?.();
    side.dvStripScroll?.release?.();
    side.dvSheetTabsScroll?.release?.();
    side.dvSheetXScroll?.release?.();
    side.dvSheetYScroll?.release?.();
    side.csvScroll?.release?.();
  }

  // A side of the pane: the file it shows (`active`, an id), its find bar, its two fields,
  // and its O(1) pre-allocated GPUI scroll handles (shared across all tabs on this side).
  newSide() {
    const side = {
      k: this.sideSerial = (this.sideSerial ?? 0) + 1, active: null, mediaSize: null,
      find: { open: false, replacing: false, cs: false, regex: false, matches: [], at: -1, error: null, focused: null },
      query: InputState.new({ placeholder: "Find" }), to: InputState.new({ placeholder: "Replace" }),
      tabsScroll: ScrollHandle.new(),
      dvStripScroll: ScrollHandle.new(),
      dvSheetTabsScroll: ScrollHandle.new(),
      dvSheetXScroll: ScrollHandle.new(),
      dvSheetYScroll: VirtualListScrollHandle.new(),
      csvScroll: VirtualListScrollHandle.new(),
    };
    side.query.on("change", (_e, cx) => {
      const d = this.doc(side);
      const turn = side.findTurn = (side.findTurn ?? 0) + 1;
      if ((d?.text?.length ?? 0) > 50000) {
        cx.notify();
        cx.timer.after(70, cx => { if (side.findTurn === turn) { this.search(true, side); cx.notify(); } });
      } else {
        this.search(true, side);
        cx.notify();
      }
    });
    side.query.on("submit", (e, cx) => { if (e.secondary) this.goTo(cx, side); else this.step(e.shift ? -1 : 1, side); cx.notify(); });
    side.to.on("submit", (_e, cx) => { this.replaceOne(side); cx.notify(); });
    for (const [name, input] of [["query", side.query], ["to", side.to]]) {
      input.on("focus", (_e, cx) => { side.find.focused = name; this.enter(side); cx.notify(); });
      input.on("blur", (_e, cx) => { if (side.find.focused === name) side.find.focused = null; cx.notify(); });
    }
    return side;
  }

  // The keyboard is on `side` now: key commands and requests go there.
  enter(side) {
    if (this.sides.includes(side)) this.cur = side;
  }

  // The file `side` shows.
  doc(side = this.cur) {
    return this.docs.find(d => d.id === side.active) ?? null;
  }

  // Whether `d` is the file its side shows.
  shown(d) {
    return d.side.active === d.id;
  }

  // The tabs of `side`, in its strip's order.
  of(side) {
    return this.docs.filter(d => d.side === side);
  }

  other(side = this.cur) {
    return this.sides.find(s => s !== side) ?? null;
  }

  // The tab that shows `d`'s rendered page on the other side (a doc with `of`), if there is one.
  pageBeside(d) {
    return this.docs.find(o => o.of === d) ?? null;
  }

  // The file `side` shows, when it can be changed now.
  editable(side = this.cur) {
    const d = this.doc(side);
    return d && d.state && !d.readonly && !d.preview ? d : null;
  }

  storeKey() {
    return this.spaceId ? `${STORE}:${this.spaceId}` : STORE;
  }

  // What is open and what is unsaved, in localStorage (scoped per Space). An unsaved text is kept
  // as the text it began from (`base`) and what differs from it (`draft`), both in values of their
  // own that the state names. New ones are written before the state, and the ones it no longer
  // names are removed after it, so a crash in between leaves the old text or the new one, whole.
  store() {
    const key = this.storeKey(), kept = new Map();
    const names = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
    const there = new Set(names());
    const put = (text, had) => {
      if (had?.text === text && had.parts.every(name => there.has(name))) return had;
      const parts = [];
      for (let from = 0, to; from < text.length; from = to) {
        to = from + PART;
        if (/[\udc00-\udfff]/.test(text[to])) to--; // the two halves of a character stay together
        const name = `${key}/${this.editor}/${this.parts = (this.parts ?? 0) + 1}`;
        localStorage.setItem(name, text.slice(from, to));
        parts.push(name);
      }
      return { text, parts };
    };
    const keep = (d, text) => {
      const { range, insert } = edit.become(d.base ?? "", text);
      let now = d.kept, unkept = false;
      try { now = { ...range, base: d.base === null ? null : put(d.base, d.kept?.base), insert: put(insert, d.kept?.insert) }; }
      catch (e) { unkept = true; console.log(`${MOD}: could not keep the unsaved text of ${d.path}: ${e}`); }
      kept.set(d, { now, unkept });
      return now ? { draft: { start: now.start, end: now.end, parts: now.insert.parts }, base: now.base?.parts ?? null } : {};
    };
    try {
      localStorage.setItem(key, JSON.stringify({
        active: this.sides[0].active,
        ...(this.split ? { split: this.split, shown: this.sides.map(s => s.active), at: this.sides.indexOf(this.cur) } : {}),
        open: this.docs.map(d => {
          const side = this.sides.indexOf(d.side) === 1 ? { side: 1 } : {};
          if (d.of) return { path: d.path, on: d.on, page: true, ...side };
          const cell = this.csvReplacement(d);
          const draft = cell ? d.text.slice(0, cell.range.start) + cell.insert + d.text.slice(cell.range.end) : d.text;
          return {
            path: d.path, on: d.on, preview: d.preview, wrap: d.wrap, pinned: d.pinned, temporary: d.temporary, ...side,
            ...(d.workspaceKind ? { workspaceKind: d.workspaceKind } : {}),
            ...(d.docPage > 1 ? { docPage: d.docPage } : {}),
            ...(d.docSheet > 0 ? { docSheet: d.docSheet } : {}),
            ...(d.wvSourceMode ? { wvSourceMode: true } : {}),
            ...(d.csvWidths ? { csvWidths: d.csvWidths } : {}),
            ...(d.dirty || Boolean(cell) ? keep(d, draft) : {}),
          };
        }),
      }));
      for (const d of this.docs) { d.kept = kept.get(d)?.now ?? null; d.unkept = kept.get(d)?.unkept ?? false; }
    } catch (e) {
      for (const d of kept.keys()) d.unkept = true;
      console.log(`${MOD}: could not keep the open files: ${e}`);
    }
    const state = localStorage.getItem(key) ?? "";
    for (const name of names()) if (name.startsWith(`${key}/`) && !state.includes(JSON.stringify(name))) localStorage.removeItem(name);
  }

  // The unsaved text of a file of the state store() left. An older version has it in the state itself.
  unsaved({ draft, base }) {
    if (!draft?.parts) return {};
    const whole = parts => { const texts = parts.map(name => localStorage.getItem(name)); return texts.includes(null) ? null : { text: texts.join(""), parts }; };
    const from = base && whole(base), insert = whole(draft.parts);
    if (!insert || (base && !from)) return { draft: null, base: null };
    const text = from?.text ?? "";
    return { draft: text.slice(0, draft.start) + insert.text + text.slice(draft.end), base: from?.text ?? null, kept: { start: draft.start, end: draft.end, base: from, insert } };
  }

  stash(cx) {
    if (this.stashing) return;
    this.stashing = true;
    cx.timer.after(STASH_AFTER, cx => { this.stashing = false; this.store(); cx.notify(); });
  }

  restore(cx) {
    let kept = null;
    try {
      kept = JSON.parse(localStorage.getItem(this.storeKey()) ?? "null");
    } catch { kept = null; }
    const two = kept?.split?.dir === "right" || kept?.split?.dir === "down";
    if (two) {
      this.sides.push(this.newSide());
      this.split = { dir: kept.split.dir, ratio: share(kept.split.ratio) };
    }
    const pages = [];
    for (const o of kept?.open ?? []) {
      if (typeof o?.path !== "string") continue;
      const side = this.sides[two && o.side === 1 ? 1 : 0];
      if (o.page) pages.push({ id: idOf(o.path, o.on), side });
      else this.load({ ...o, ...this.unsaved(o), side, lazyRestore: true }, cx, false);
    }
    for (const p of pages) {
      const d = this.docs.find(d => d.id === p.id && d.markdown);
      if (d && d.side !== p.side && !this.pageBeside(d)) this.docs.push(this.pageDoc(d, p.side));
    }
    this.sides.forEach((side, i) => {
      const id = two ? kept.shown?.[i] : kept?.active, mine = this.of(side);
      if (mine.some(d => d.id === id)) side.active = id;
      else if (!mine.some(d => d.id === side.active)) side.active = mine[0]?.id ?? null;
    });
    this.cur = this.sides[two && kept.at === 1 ? 1 : 0];
    this.settle();
    if (!checking()) {
      for (const side of this.sides) {
        const activeDoc = this.doc(side);
        if (activeDoc && (!this.initOpen || side !== this.cur)) this.hydrateDoc(activeDoc, cx);
      }
      cx.timer.after(0, () => {
        for (const side of this.sides) this.scrollActiveTabIntoView(side);
      });
    }
  }

  setViewPref(key, val, cx) {
    this.viewPrefs = normalizeViewPrefs({ ...this.viewPrefs, [key]: val });
    try { localStorage.setItem(VIEW_PREFS_KEY, JSON.stringify(this.viewPrefs)); } catch {}
    cx?.notify?.();
  }

  sideViewportWidth(side = null) {
    if (side?.viewportWidth > 0) return side.viewportWidth;
    const totalW = Number(this.size?.width) || 0;
    if (!(totalW > 0)) return 0;
    if (this.sides.length > 1 && this.split?.dir !== "down" && side) {
      const ratio = this.split?.ratio ?? 0.5;
      return Math.floor(totalW * (side === this.sides[0] ? ratio : 1 - ratio));
    }
    return Math.floor(totalW);
  }

  renderMarkdownFrame(t, id, content, side = null, { selfFramed = false } = {}) {
    const vpW = this.sideViewportWidth(side);
    const frameW = computeMarkdownFrameWidth(this.viewPrefs?.markdownWidth, vpW);
    const inner = selfFramed
      ? div().w_full().child(content)
      : frameW
        ? div().w_full().flex().justify_center().child(div().w_full().max_w(frameW).child(content))
        : div().w_full().child(content);
    return v_flex().relative().flex_1().min_h(0).child(v_flex().id(id).flex_1().min_h(0).overflow_y_scroll().px(frameW ? 24 : 20).py(20)
      .on_size_change((size, cx) => {
        if (!side) return;
        const w = Math.floor(size.width / (settings().zoom || 1));
        if (w > 0 && Math.abs((side.viewportWidth ?? 0) - w) >= 2) {
          side.viewportWidth = w;
          cx.notify();
        }
      })
      .on_mouse_down("left", () => this.handle.focus())
      .child(inner)).child(scrollLane(id));
  }

  // Opens `path` on the side the keyboard is on: on the other one for `aside` (made for it when
  // there is none), on `side` when it is given (restore()). One open already is shown where it is.
  // `draft`, `base`, `kept`: what was unsaved the last time (unsaved()).
  load(o, cx, show = true) {
    const wKind = classifyWorkspaceDoc(o.path, {
      on: o.on ?? null,
      forceEditor: Boolean(o.forceEditor),
      webOpenPolicy: shared("web.openPolicy") || "builtin",
      webEngine: shared("web.engine") || "auto",
      platform: app()?.platform ?? "macos",
    });
    if (wKind === "external-html") {
      this.openExternalFile({ path: o.path, on: o.on ?? null, name: base(o.path), kind: "html" }, cx);
      return;
    }
    const id = idOf(o.path, o.on);
    let d = this.docs.find(d => d.id === id);
    if (show) cx.timer.after(REFOCUS, () => {
      const curDoc = this.docs.find(x => x.id === id);
      if (curDoc && this.shown(curDoc) && curDoc.side === this.cur && !curDoc.side.find.focused) this.focus();
    });
    const reveal = doc => { if (show && o.select) cx.timer.after(REFOCUS_SOON, cx => { if (this.docs.includes(doc) && this.shown(doc)) this.reveal(doc, o.select, cx); }); };
    const aside = show && o.aside === true && this.of(this.cur).length > 0;
    if (d) {
      if (o.forceEditor && d.workspaceKind === "native-html") {
        d.wvSourceMode = true;
        if (!d.state) this.hydrateDoc(d, cx, { show: true });
      }
      if (show) {
        if (this.doc(d.side) !== d || o.select) this.finishCsv(this.doc(d.side), cx);
        if (!o.temporary) d.temporary = false;
        if (o.select && !d.state) d._pendingReveal = o.select;
        this.show(d, cx);
        reveal(d);
      }
      return;
    }
    const side = o.side ?? (aside ? this.other() ?? this.addSide("right") : this.cur);
    if (show) this.finishCsv(this.doc(side), cx);
    const draft = typeof o.draft === "string" ? o.draft : null;
    const kind = previews.format(o.path);
    const autoPreview = o.preview !== undefined ? Boolean(o.preview) : (!o.select && Boolean(kind && !previews.binary(kind)));
    d = {
      id, side, n: ++this.serial, path: o.path, on: o.on ?? null, name: base(o.path), kind,
      workspaceKind: o.workspaceKind && !o.forceEditor ? o.workspaceKind : wKind,
      lastActiveAt: ++this.lruSeq,
      hibernated: Boolean(o.lazyRestore && draft === null),
      docview: null, docPage: Math.max(1, Number(o.docPage) || 1), docSheet: Math.max(0, Number(o.docSheet) || 0), docZoom: 1, docLoadSeq: 0,
      wvTabId: null, wvOpened: false, wvZoom: 1, wvAnnotating: false, wvSourceMode: Boolean(o.wvSourceMode || o.forceEditor),
      state: null,
      base: o.base ?? null,
      text: draft ?? "", prev: draft ?? "",
      dirty: draft !== null, readonly: null,
      kept: o.kept ?? null, unkept: false, // what localStorage has of the unsaved text, and whether the last changes are missing there (store())
      preview: autoPreview, error: null,
      info: null, stats: null, media: null, mediaError: null, page: 1, csvPage: 0, csvColumnPage: 0,
      csvWidths: o.csvWidths && typeof o.csvWidths === "object" ? o.csvWidths : null,
      wrap: o.wrap !== false,
      pinned: Boolean(o.pinned),
      temporary: o.temporary === true && !o.pinned && draft === null,
      place: null, picked: "",
      notice: null,
      disk: null, taken: null, saving: false, looking: false,
      head: null, oid: null,
      diff: NO_MARKS, drawn: "",
      stale: false, marking: false, cost: 0, heading: false, headAt: 0,
      _pendingReveal: o.select || null,
    };
    d.markdown = d.kind === "markdown";
    d.preview = Boolean(d.kind && !previews.binary(d.kind) && d.preview);
    const previous = d.temporary && this.docs.find(file => file.temporary && file.side === side);
    if (previous?.state && !previous.readonly) this.changed(previous, cx);
    if (previous?.temporary && !previous.dirty && !previous.saving) {
      this.docs.splice(this.docs.indexOf(previous), 1, d);
      if (this.closing?.back === previous) this.closing.back = d;
      this.releaseDoc(previous);
    } else {
      this.docs.push(d);
    }
    this.labels = null;
    if (show || !side.active) { side.active = id; this.found(side); }
    if (show) { this.enter(side); this.scrollActiveTabIntoView(side); this.store(); }
    if (d.hibernated && !show) return;
    this.hydrateDoc(d, cx, { show, draft, origBase: o.base ?? null });
    this.enforceLruBudget(cx);
  }

  hydrateDoc(d, cx, opts = {}) {
    if (!d || !this.docs.includes(d)) return;
    d.hibernated = false;
    d._hydrating = false;
    d.lastActiveAt = ++this.lruSeq;
    const show = opts.show ?? this.shown(d);

    if (d.workspaceKind === "docview") {
      const stuckUpgrade = Boolean(d.dv && d.docview?.fast && d.docview?.upgrading && !d.dv.exactBackup && !d.dv.upgradingInFlight);
      const readyAndDone = Boolean(
        d.dv
        && d.docview?.state === "ready"
        && !d.docNeedsUpgrade
        && !stuckUpgrade
        && !(d.docview.fast && d.docview.upgrading && !d.dv.exactBackup && !d.dv.upgradingInFlight),
      );
      const activeLoading = Boolean(d.dv && d.dv.upgradingInFlight && !d.docNeedsUpgrade);
      if (!opts.fresh && (readyAndDone || activeLoading)) return;
      d.docNeedsUpgrade = false;
      this.loadEmbeddedDocView(d, cx, { fresh: Boolean(opts.fresh) });
      return;
    }

    if (d.workspaceKind === "native-html" && !d.wvSourceMode) {
      if (!d.wvTabId) d.wvTabId = `fe-wv-${this.spaceId || "local"}-${d.n}`;
      this.wvLastSig = "";
      this.scheduleEmbeddedWebViewSync(cx, false);
      return;
    }

    if (previews.binary(d.kind)) {
      if (show || this.shown(d)) this.refreshPreview(d, cx);
      return;
    }
    if (d.state) return;
    const draft = opts.draft !== undefined ? opts.draft : (d.dirty ? d.text : null);
    const origBase = opts.origBase !== undefined ? opts.origBase : d.base;
    // Looked up once the text is there: load() may ask for a place while it is still being read.
    const reveal = doc => {
      const select = doc._pendingReveal;
      doc._pendingReveal = null;
      if (select) cx.timer.after(REFOCUS_SOON, cx => { if (this.docs.includes(doc) && this.shown(doc)) this.reveal(doc, select, cx); });
    };
    if (d.kind === "html" && d.preview && !d.wvSourceMode && (show || this.shown(d))) this.refreshPreview(d, cx);
    if (d.kind === "html") this.measure(d, cx);
    const mountEditorText = (text, cx) => {
      const long = (text?.length ?? 0) > MOST;
      d.readonly = long ? "Read-only: the file is too large to edit here"
        : d.on && text?.includes("\ufffd") ? "Read-only: the file is not plain UTF-8 text" : null;
      const shown = draft ?? (long ? text.slice(0, MOST) + "\n… (cut short)" : text);
      d.base = draft !== null ? origBase : text;
      d.text = d.prev = shown;
      if (!long || draft !== null) this.textStats(d, draft ?? text);
      d.dirty = draft !== null && (draft !== d.base || draft !== text);
      if (draft !== null && text !== d.base) { if (text === null) { d.base = null; d.notice = "gone"; } else { d.notice = "changed"; d.disk = text; } }
      const t = theme(), ext = d.name.includes(".") ? d.name.split(".").pop().toLowerCase() : "txt";
      const indent = indentOf(d);
      d.state = EditorState.new({
        language: LANG[ext] ?? ext, value: shown, readonly: Boolean(d.readonly), soft_wrap: d.wrap,
        font_family: settings().font_family, font_size: textSize(), tab_size: indent.size, hard_tabs: indent.hard,
        syntax: {
          keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6,
          heading: t.ansi5, list: t.ansi5, code: t.ansi2, quote: t.dim, link: t.ansi4, strong: t.ansi3, emphasis: t.ansi6,
        },
      });
      d.state.on("change", (_e, cx) => this.changed(d, cx));
      d.state.on("submit", (e, cx) => this.entered(d, e, cx));
      d.state.on("focus", (_e, cx) => {
        if (this.cur !== d.side) { this.enter(d.side); cx.notify(); }
        this.look(d, cx); this.head(d, cx);
      });
      if (this.shown(d)) this.found(d.side);
      if (show && this.shown(d) && d.side === this.cur) this.focus();
      reveal(d);
      if (d.on) cx.timer.after(60, (cx) => { if (this.docs.includes(d) && !d.hibernated) this.head(d, cx); });
      else this.head(d, cx);
      if (d.preview && this.shown(d) && (d.kind !== "html" || (!d.media && d.workspaceKind !== "native-html"))) this.refreshPreview(d, cx);
      if (this.pageBeside(d)) this.refreshMarkdown(d, cx);
      this.enforceLruBudget(cx);
    };
    // Frame-0 L1 synchronous SWR hit for remote text files: 0ms open + background 1-RTT conditional revalidation!
    const l1Cached = d.on ? getCachedRemoteText(d.path, d.on) : null;
    if (l1Cached) {
      d.loadedAt = Date.now();
      if (l1Cached.stampKey) { d.info = { key: l1Cached.stampKey, size: l1Cached.size }; d.infoAt = Date.now(); }
      mountEditorText(l1Cached.text, cx);
      cx.notify();
      cx.spawn(async cx => {
        try {
          const rv = await readFast(d.path, d.on, { prevStamp: l1Cached.stampKey || "", maxBytes: 1048576, sleepFn: (ms) => cx.sleep(ms) });
          if (!this.docs.includes(d) || d.hibernated || d.saving || d.csvEdit) return;
          d.loadedAt = Date.now();
          if (rv.stampKey) { d.info = { key: rv.stampKey, size: rv.size }; d.infoAt = Date.now(); }
          if (rv.status === "missing") {
            if (d.base !== null && !d.readonly) { d.base = null; d.dirty = true; d.temporary = false; d.notice = "gone"; this.store(); cx.notify(); }
          } else if (rv.status === "ok" && rv.text !== d.base && rv.text.length <= MOST) {
            if (d.dirty && d.text !== rv.text) { d.notice = "changed"; d.disk = rv.text; cx.notify(); }
            else { this.take(d, rv.text, cx); cx.notify(); }
          }
        } catch {}
      });
      return;
    }
    cx.spawn(async cx => {
      try {
        let text;
        if (d.on) {
          // L2 disk cache hydration (<2ms) before SSH RTT
          const l2 = await loadCachedRemoteText(d.path, d.on);
          if (!this.docs.includes(d) || d.hibernated) return;
          if (l2) {
            d.loadedAt = Date.now();
            if (l2.stampKey) { d.info = { key: l2.stampKey, size: l2.size }; d.infoAt = Date.now(); }
            mountEditorText(l2.text, cx);
            cx.notify();
            const rv = await readFast(d.path, d.on, { prevStamp: l2.stampKey || "", maxBytes: 1048576, sleepFn: (ms) => cx.sleep(ms) }).catch(() => null);
            if (!rv || !this.docs.includes(d) || d.hibernated || d.saving || d.csvEdit) return;
            d.loadedAt = Date.now();
            if (rv.stampKey) { d.info = { key: rv.stampKey, size: rv.size }; d.infoAt = Date.now(); }
            if (rv.status === "missing") {
              if (d.base !== null && !d.readonly) { d.base = null; d.dirty = true; d.temporary = false; d.notice = "gone"; this.store(); }
            } else if (rv.status === "ok" && rv.text !== d.base && rv.text.length <= MOST) {
              if (d.dirty && d.text !== rv.text) { d.notice = "changed"; d.disk = rv.text; }
              else this.take(d, rv.text, cx);
            }
            return;
          }
          // Cold 1-RTT read + stat (eliminates separate measure() RTT & detects binary/too-large in 0 body bytes)
          const res = await readFast(d.path, d.on, { maxBytes: 1048576, sleepFn: (ms) => cx.sleep(ms) });
          if (!this.docs.includes(d) || d.hibernated) return;
          d.loadedAt = Date.now();
          if (res.stampKey) { d.info = { key: res.stampKey, size: res.size }; d.infoAt = Date.now(); }
          if (res.status === "missing") {
            if (draft === null) { d.error = "This file is no longer there"; return; }
            text = null;
          } else if (res.status === "binary") {
            d.error = "A binary file: there is no text to show"; return;
          } else if (res.status === "too-large") {
            throw new Error("Remote file exceeds 1 MiB fast read limit");
          } else {
            text = res.text;
          }
        } else {
          text = await readTextFile(d.path, { on: d.on });
          if (!this.docs.includes(d) || d.hibernated) return;
          d.loadedAt = Date.now();
          if (text === null && draft === null) { d.error = "This file is no longer there"; return; }
          if (text?.includes("\0")) { d.error = "A binary file: there is no text to show"; return; }
        }
        mountEditorText(text, cx);
      } catch (e) {
        if (d.kind === "html") {
          const info = await previews.stamp(d.path, d.on).catch(() => null);
          if (!this.docs.includes(d)) return;
          if (info) {
            d.info = info; d.largeHtml = true; d.error = null;
            d.readonly = "Read-only: file is too large to edit here (full file previewed)";
            if (d.preview && this.shown(d) && d.workspaceKind !== "native-html") this.refreshPreview(d, cx);
          } else {
            d.error = "This file is no longer there";
          }
        } else if (d.kind === "csv" || d.markdown) {
          const full = await previews.readLargeText(d.path, d.on).catch(() => null);
          if (!this.docs.includes(d)) return;
          if (full !== null) {
            d.fullText = full; d.text = full; d.error = null;
            d.readonly = "Read-only: file is too large to edit here (full file previewed)";
            d.preview = true;
            if (this.shown(d)) this.refreshPreview(d, cx);
          } else {
            d.error = "This file can't be shown (too large, or unreadable)";
          }
        } else {
          const headText = await previews.readLargeText(d.path, d.on, MOST + 4096).catch(() => null);
          if (!this.docs.includes(d)) return;
          if (headText !== null && !headText.includes("\0")) {
            const shown = headText.length > MOST ? headText.slice(0, MOST) + "\n… (cut short)" : headText;
            const t = theme(), ext = d.name.includes(".") ? d.name.split(".").pop().toLowerCase() : "txt";
            const indent = indentOf(d);
            d.text = d.prev = shown; d.base = shown; d.error = null;
            d.readonly = "Read-only: file exceeds 1 MiB (showing first 400,000 characters)";
            d.state = EditorState.new({
              language: LANG[ext] ?? ext, value: shown, readonly: true, soft_wrap: d.wrap,
              font_family: settings().font_family, font_size: textSize(), tab_size: indent.size, hard_tabs: indent.hard,
              syntax: {
                keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6,
                heading: t.ansi5, list: t.ansi5, code: t.ansi2, quote: t.dim, link: t.ansi4, strong: t.ansi3, emphasis: t.ansi6,
              },
            });
            if (show && this.shown(d) && d.side === this.cur) this.focus();
            reveal(d);
          } else {
            d.error = headText?.includes("\0") ? "A binary file: there is no text to show" : "This file can't be shown (too large, or unreadable)";
            console.log(`${MOD}: ${d.path}: ${e}`);
          }
        }
      } finally {
        cx.notify();
      }
    });
  }

  // Pure JS session state for an embedded DocView tab (zero GPUI ScrollHandle allocations:
  // all scroll handles are O(1) pre-allocated on `d.side` in `newSide()`).
  ensureDocViewSession(d) {
    if (d.dv) return d.dv;
    const slot = String((d.n % 4) + 1);
    const viewer = new DvViewer(slot, d.n, (orient) =>
      orient === "landscape-doc" ? this.viewPrefs?.landscapeDocMode || "fit-page" : this.viewPrefs?.portraitDocMode || "auto");
    viewer.onFlip = (dir, cx) => this.turnDocViewPage(d, dir, cx);
    const strip = {
      key: null,
      thumbs: null,
      box: null,
      go: (n, cx) => this.goDocViewPage(d, n, cx),
    };
    const dv = {
      viewer,
      sheet: new DvSheetView(d.n, () => ({
        x: d.side?.dvSheetXScroll ?? null,
        y: d.side?.dvSheetYScroll ?? null,
        sideKey: String(d.side?.k ?? "1"),
      })),
      strip,
      preview: { state: "loading", label: "正在渲染文档…" },
      fastBackup: null,
      exactBackup: null,
      table: null,
      preferFast: false,
      nav: null,
      token: 0,
      upgradingInFlight: false,
      status: null,
      busy: null,
      mdSrc: null,
      mdNorm: "",
    };
    d.dv = dv;
    d.docview = dv.preview;
    return dv;
  }

  releaseDocViewSession(d) {
    if (!d?.dv) return;
    d.dv.token++;
    d.dv.upgradingInFlight = false;
    d.dv.nav = null;
    d.dv = null;
    d.docview = null;
  }

  hibernateDoc(d) {
    if (!d || d.of || d.dirty || d.csvEdit?.changed || d.saving) return false;
    d.hibernated = true;
    d._hydrating = false;
    d.docNeedsUpgrade = false;
    this.clearMarkdown(d);
    d.state?.release?.();
    d.state = null;
    d.csv = null;
    d.fullText = null;
    d.text = "";
    d.prev = "";
    d.base = null;
    d.head = null;
    d.oid = null;
    d.diff = NO_MARKS;
    d.drawn = "";
    d.sourceLinks = null;
    d.stats = null;
    d.info = null;
    d.disk = null;
    d.taken = null;
    d.imageFailed = null;
    if (d.media?.dir) previews.discard(d.media.dir);
    d.media = null;
    this.releaseDocViewSession(d);
    if (d.wvTabId) {
      const closingId = d.wvTabId;
      d.wvOpened = false;
      d.wvAnnotating = false;
      if (this.wvLastTabId === closingId) this.wvLastTabId = null;
      if (this.wvVisibleTabId === closingId) this.wvVisibleTabId = null;
      wvClose(closingId);
    }
    return true;
  }

  enforceLruBudget(cx) {
    const activeIds = new Set(this.sides.map(s => s.active).filter(Boolean));
    const toEvict = planLruEvictions(this.docs, activeIds, DEFAULT_LRU_LIMITS);
    if (!toEvict.length) return;
    for (const d of toEvict) this.hibernateDoc(d);
    cx?.notify?.();
  }

  hibernateAllBackground(cx) {
    const activeIds = new Set(this.sides.map(s => s.active).filter(Boolean));
    let count = 0;
    for (const d of this.docs) {
      if (d.of || activeIds.has(d.id) || d.hibernated) continue;
      if (this.hibernateDoc(d)) count++;
    }
    if (count > 0) {
      notify({ title: "Files 工作区", body: `已释放 ${count} 个后台标签内存（标签已保留，点击即可秒恢复）`, level: "info", timeout: 2400 });
    }
    cx.notify();
  }

  async loadDocViewThumbs(d, p, cx) {
    const dv = d?.dv;
    if (!dv || p.kind !== "pages" || !(p.pages > 1) || !this.shown(d)) return;
    const tok = dv.token;
    dv.strip.key = p.key;
    dv.strip.thumbs = null;
    try {
      await cx.sleep(80);
      if (this.disposed || !this.docs.includes(d) || d.hibernated || !this.shown(d) || d.dv !== dv || dv.token !== tok || dv.strip.key !== p.key) return;
      const list = await dvThumbsOf(p, (ms) => cx.sleep(ms));
      if (this.disposed || !this.docs.includes(d) || d.hibernated || d.dv !== dv || dv.token !== tok || dv.strip.key !== p.key) return;
      dv.strip.thumbs = list.map((x) => (x?.path ? { ...x, rel: dvRelAppPath(x.path) || x.rel } : x));
      cx.notify();
    } catch {}
  }

  prefetchDocViewNext(d, p, tok, cx) {
    const dv = d?.dv;
    if (!dv || p.kind !== "pages" || !(p.pages > 1) || !this.shown(d)) return;
    const win = [];
    for (let k = 1; k <= 6; k++) if (p.page + k <= p.pages) win.push(p.page + k);
    if (p.page > 1) win.push(p.page - 1);
    if (!win.length) return;
    cx.spawn(async (cx2) => {
      await cx2.sleep(30);
      if (this.disposed || !this.docs.includes(d) || d.hibernated || !this.shown(d) || d.dv !== dv || dv.token !== tok) return;
      const rendered = await dvPrefetchPages(p.pdf, p.key, win, p.pages, (ms) => cx2.sleep(ms)).catch(() => []);
      for (const r of rendered) if (r?.path) dvMarkDecodedPath(r.path);
    });
  }

  async applyEmbeddedDocViewUpdate(d, dv, next, tok, wantPage, wantSheet, cx, alive) {
    if (!alive()) return;
    if (next?._epoch != null && dvDocPreviewEpoch(d.on, d.path) !== next._epoch) return;
    if (next.state === "ready" && next.fast && next.kind === "markdown") {
      dv.fastBackup = next;
      dv.preview = next;
      d.docview = next;
      cx.notify();
      return;
    }
    if (next.state === "ready" && (next.kind === "pages" || next.kind === "image")) {
      let shown = next;
      if (next.kind === "pages") {
        const readWant = () => Math.max(1, Math.min(next.pages || 1, Number(this.docViewTargetPage(d) || wantPage || next.page) || 1));
        for (let tries = 0; tries < 3; tries++) {
          const liveWant = readWant();
          if (liveWant === shown.page) break;
          const jumped = await dvPageOf(next.pdf, next.key, liveWant, next.pages, (ms) => cx.sleep(ms)).catch(() => null);
          if (!alive() || (next._epoch != null && dvDocPreviewEpoch(d.on, d.path) !== next._epoch)) return;
          if (!jumped) break;
          shown = { ...next, ...jumped };
        }
      }
      if (!shown.fast) dv.exactBackup = shown;
      if (!dvShouldApplyExactUpgrade(alive(), true, dv.preferFast)) {
        cx.notify();
        return;
      }
      const view = dv.preview?.kind === shown.kind ? dv.viewer.view : null;
      const ok = await dv.viewer.show({ path: shown.path, ext: shown.ext || "png", width: shown.width, height: shown.height }, cx, alive);
      if (ok) dv.viewer.view = view;
      if (!ok || !alive() || (next._epoch != null && dvDocPreviewEpoch(d.on, d.path) !== next._epoch)) return;
      const handoffPage = shown.kind === "pages"
        ? Math.max(1, Math.min(shown.pages || 1, Number(this.docViewTargetPage(d) || wantPage || shown.page) || 1))
        : null;
      if (dv.nav && dv.preview?.key !== shown.key) dv.nav = null;
      dv.preview = shown;
      d.docview = shown;
      if (shown.kind === "pages" && shown.page) d.docPage = shown.page;
      if (shown.kind === "pages") {
        if (alive() && handoffPage && handoffPage !== shown.page) {
          this.goDocViewPage(d, handoffPage, cx);
        }
        this.prefetchDocViewNext(d, shown, tok, cx);
      }
      if (!shown.fast) dv.upgradingInFlight = false;
      this.enforceLruBudget(cx);
      cx.notify();
      if (shown.kind === "pages") await this.loadDocViewThumbs(d, shown, cx);
      return;
    }
    if (next.state === "ready" && next.kind === "sheet") {
      const old = dv.preview?.kind === "sheet" ? dv.preview : null;
      const same = next.sheets.findIndex((s) => s.name === old?.sheets[old.sheet]?.name);
      const liveSheet = same >= 0 ? same : Math.max(0, Math.min(next.sheets.length - 1, Number(d.docSheet ?? wantSheet) || 0));
      dv.preview = { ...next, sheet: liveSheet };
      d.docview = dv.preview;
      if (!old) dv.sheet.top();
      if (liveSheet !== d.docSheet || !next.loaded?.[liveSheet]) this.selectDocViewSheet(d, liveSheet, cx);
      this.enforceLruBudget(cx);
      cx.notify();
      return;
    }
    dv.preview = next;
    d.docview = next;
    cx.notify();
  }

  loadEmbeddedDocView(d, cx, { fresh = false } = {}) {
    const dv = this.ensureDocViewSession(d);
    const tok = ++dv.token;
    dv.nav = null;
    dv.fastBackup = null;
    dv.exactBackup = null;
    dv.table = null;
    dv.preferFast = false;
    dv.status = null;
    dv.checkAt = 0;
    d.error = null;
    if (fresh) {
      dvInvalidateStat(d.on, d.path);
      dvInvalidatePreviewCache(d.on, d.path);
    }
    const wantPage = Math.max(1, Number(d.docPage) || 1);
    const wantSheet = Math.max(0, Number(d.docSheet) || 0);
    const alive = () => !this.disposed && this.docs.includes(d) && !d.hibernated && d.dv === dv && dv.token === tok;
    // Frame-0 synchronous cache hit: re-opening / un-hibernating a hot PDF or Excel renders in 0ms with zero loading flash!
    if (!fresh) {
      const hot = dvCachedDocPreviewSync(d.on, d.path);
      if (hot?.state === "ready" && hot.kind === "sheet") {
        dv.preview = hot;
        d.docview = hot;
        dv.sheet.top();
        if (wantSheet !== hot.sheet) this.selectDocViewSheet(d, wantSheet, cx);
        cx.notify();
        this.checkDocView(d, cx);
        return;
      }
      if (hot?.state === "ready" && (hot.kind === "pages" || hot.kind === "image")) {
        const pic = hot.kind === "pages" && wantPage !== hot.page
          ? (dvCachedPageSync(hot.pdf, hot.key, wantPage, hot.pages) || hot)
          : hot;
        if (dv.viewer.showSyncIfReady({ path: pic.path, ext: pic.ext || "png", width: pic.width, height: pic.height })) {
          const shown = { ...hot, ...pic };
          dv.preview = shown;
          dv.exactBackup = shown;
          d.docview = shown;
          if (shown.kind === "pages") {
            cx.spawn(async (cx2) => { await this.loadDocViewThumbs(d, shown, cx2); });
            this.prefetchDocViewNext(d, shown, tok, cx);
          }
          cx.notify();
          this.checkDocView(d, cx);
          return;
        }
      }
    }
    const slideExt = /\.(pptx|pptm|ppsx|ppt|odp)$/i.test(d.path || "");
    dv.preview = { state: "loading", label: slideExt ? "正在渲染幻灯片…" : "正在渲染文档…" };
    dv.upgradingInFlight = true;
    d.docview = dv.preview;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await dvLoadPreview({ path: d.path, on: d.on }, {
          alive,
          sleep: (ms) => cx.sleep(ms),
          fresh,
          page: wantPage,
          update: (next) => this.applyEmbeddedDocViewUpdate(d, dv, next, tok, wantPage, wantSheet, cx, alive),
        });
      } finally {
        if (d.dv === dv && dv.token === tok) {
          dv.upgradingInFlight = false;
          if (dv.preview?.fast && dv.preview?.upgrading && !dv.exactBackup) {
            dv.preview = { ...dv.preview, upgrading: false };
            d.docview = dv.preview;
          }
          cx.notify();
        }
      }
    });
  }

  // Asks whether the file of a document is still the one shown, and puts what is there now in its place:
  // the same page, sheet and scroll.
  checkDocView(d, cx) {
    const dv = d?.dv, from = Date.now();
    if (!dv || dv.checking || dv.upgradingInFlight || dv.busy || from < (dv.checkAt ?? 0)) return;
    if (!this.resolveOwnTab(Boolean(this._renderedOnce)).isHostTabActive) return;
    const tok = dv.token, alive = () => !this.disposed && this.docs.includes(d) && !d.hibernated && d.dv === dv && dv.token === tok;
    dv.checking = true;
    cx.spawn(async (cx) => {
      let rv;
      try {
        rv = await dvRevalidateRemote(d.on, d.path, dv.preview?.key, this.docViewTargetPage(d), d.docSheet, (ms) => cx.sleep(ms));
        const before = dv.bad;
        if (rv) dv.bad = rv.result?.state === "error" ? rv.key : null;
        if (!rv?.changed || !alive()) return;
        // Half written, or away for the moment of a save: it is said when the next look finds the same.
        if (dv.bad && dv.bad !== before) return;
        dv.preferFast = false; dv.fastBackup = dv.exactBackup = dv.table = null;
        await this.applyEmbeddedDocViewUpdate(d, dv, rv.result, tok, d.docPage, d.docSheet, cx, alive);
      } finally {
        dv.checking = false;
        // Here a look is one stat. Over a line, and on Windows, it can start a process: the slower that is, the less often.
        const now = Date.now(), took = now - from;
        dv.checkAt = now + Math.min(LOOK_EVERY, !rv ? LOOK_EVERY : rv.changed ? took : d.on || app()?.platform === "windows" ? 5 * took : 0);
      }
    });
  }

  docViewTargetPage(d) {
    const dv = d?.dv;
    if (!dv) return 1;
    return dv.nav?.page ?? dv.preview?.page ?? d.docPage ?? 1;
  }

  turnDocViewPage(d, dir, cx) {
    this.goDocViewPage(d, this.docViewTargetPage(d) + dir, cx);
  }

  goDocViewPage(d, nextPage, cx) {
    const dv = d?.dv, p = dv?.preview;
    if (!dv || !p || p.state !== "ready" || p.kind !== "pages") return;
    const page = Math.max(1, Math.min(p.pages || 1, Number(nextPage) || 1));
    if (page === this.docViewTargetPage(d)) return;
    const running = dv.nav && dv.nav.token === dv.token ? dv.nav : null;
    if (!running) {
      const c = dvCachedPageSync(p.pdf, p.key, page, p.pages);
      if (c && dv.viewer.showSyncIfReady({ path: c.path, ext: c.ext || "png", width: c.width, height: c.height })) {
        dv.preview = { ...p, ...c };
        dv.exactBackup = dv.preview;
        d.docview = dv.preview;
        d.docPage = page;
        d.side?.dvStripScroll?.scroll_to_item(page - 1);
        this.prefetchDocViewNext(d, dv.preview, dv.token, cx);
        this.stash(cx);
        cx.notify();
        return;
      }
    }
    // Mutate `nav.page` in place on the active worker's nav object so rapid flips coalesce
    // seamlessly without breaking `dv.nav === nav` or stranding `dv.nav` forever!
    const nav = running ?? { page, token: dv.token };
    nav.page = page;
    dv.nav = nav;
    d.side?.dvStripScroll?.scroll_to_item(page - 1);
    if (!running) {
      cx.spawn(async (cx) => {
        try {
          const sessionAlive = () => !this.disposed && this.docs.includes(d) && !d.hibernated && d.dv === dv && dv.nav === nav && dv.token === nav.token;
          while (sessionAlive() && dv.preview.page !== nav.page) {
            const pg = nav.page, cur = dv.preview, origKey = cur.key;
            const stillWanted = () => sessionAlive() && nav.page === pg && dv.preview?.key === origKey;
            const res = await dvPageOf(cur.pdf, cur.key, pg, cur.pages, (ms) => cx.sleep(ms));
            if (!sessionAlive() || dv.preview?.key !== origKey) break;
            if (nav.page !== pg) continue; // Coalesce directly to the newest requested page!
            const shownOk = await dv.viewer.show({ path: res.path, ext: res.ext || "png", width: res.width, height: res.height }, cx, stillWanted);
            if (!sessionAlive() || dv.preview?.key !== origKey) break;
            if (!shownOk || nav.page !== pg) continue;
            dv.preview = { ...dv.preview, ...res };
            dv.exactBackup = dv.preview;
            d.docview = dv.preview;
            d.docPage = pg;
            this.stash(cx);
            this.prefetchDocViewNext(d, dv.preview, dv.token, cx);
            cx.notify();
          }
        } catch (e) {
          notify({ title: "翻页失败", body: String(e?.message ?? e), level: "error" });
        } finally {
          if (dv.nav === nav) { dv.nav = null; cx.notify(); }
        }
      });
    }
    cx.notify();
  }

  selectDocViewSheet(d, idx, cx) {
    const dv = d?.dv, p = dv?.preview;
    if (!dv || !p || p.kind !== "sheet" || idx < 0 || idx >= (p.sheets?.length ?? 0)) return;
    d.docSheet = idx;
    dv.preview = { ...p, sheet: idx };
    d.docview = dv.preview;
    dv.sheet.top();
    d.side?.dvSheetTabsScroll?.scroll_to_item(idx);
    if (p.loaded?.[idx]) {
      this.stash(cx);
      cx.notify();
      return;
    }
    const tok = dv.token, origKey = p.key;
    cx.spawn(async (cx) => {
      try {
        const res = await dvLoadXlsxSheet(p.local || d.path, p.key, idx, (ms) => cx.sleep(ms));
        if (!this.docs.includes(d) || d.hibernated || d.dv !== dv || dv.token !== tok) return;
        const cur = dv.preview;
        if (cur.kind !== "sheet" || cur.key !== origKey) return;
        dv.preview = { ...cur, loaded: { ...(cur.loaded ?? {}), [idx]: res.active } };
        d.docview = dv.preview;
        this.stash(cx);
      } catch (e) {
        notify({ title: "切换工作表失败", body: String(e?.message ?? e), level: "error" });
      }
      cx.notify();
    });
    cx.notify();
  }

  docViewAct(d, action, cx) {
    const dv = d?.dv;
    if (!dv) return;
    if (action === "table" && dv.table) {
      dv.nav = null;
      dv.preview = dv.table;
      d.docview = dv.preview;
      dv.table = null;
      cx.notify();
      return;
    }
    if (action === "fast" && dv.fastBackup) {
      dv.preferFast = true;
      dv.preview = dv.fastBackup;
      d.docview = dv.preview;
      cx.notify();
      return;
    }
    if (action === "exact" && dv.exactBackup) {
      dv.preferFast = false;
      const ex = dv.exactBackup, tok = dv.token;
      const alive = () => this.docs.includes(d) && !d.hibernated && d.dv === dv && dv.token === tok;
      cx.spawn(async (cx) => {
        if (await dv.viewer.show({ path: ex.path, ext: ex.ext || "png", width: ex.width, height: ex.height }, cx, alive)) {
          dv.preview = ex;
          d.docview = ex;
          cx.notify();
          await this.loadDocViewThumbs(d, ex, cx);
        }
      });
      return;
    }
    if (action === "pages" && dv.preview?.kind === "sheet" && !dv.busy) {
      const sh = dv.preview, tok = dv.token;
      const alive = () => this.docs.includes(d) && !d.hibernated && d.dv === dv && dv.token === tok;
      dv.busy = "pages";
      dv.status = "Converting with LibreOffice…";
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const pages = await dvPagesOf(sh.local || d.path, sh.ext, sh.key, { size: sh.size }, alive, (ms) => cx.sleep(ms));
          if (alive() && await dv.viewer.show({ path: pages.path, ext: pages.ext || "png", width: pages.width, height: pages.height }, cx, alive)) {
            dv.table = sh;
            dv.preview = pages;
            d.docview = pages;
            dv.busy = null;
            dv.status = null;
            cx.notify();
            await this.loadDocViewThumbs(d, pages, cx);
          }
        } catch (e) {
          notify({ title: "页面渲染失败", body: String(e?.message ?? e), level: "error" });
        } finally {
          dv.busy = null;
          dv.status = null;
          cx.notify();
        }
      });
      return;
    }
    if (action === "agent" && !dv.busy) {
      if (!this.agentRuns()) return;
      dv.busy = "agent";
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const p = dv.preview, name = d.name, loc = d.on ? `on machine "${d.on}"` : "on this computer";
          const out = [`[docview] ${name}`, `file: ${d.path} (${loc})`];
          if (p.kind === "pages") {
            const what = DV_SLIDES.has(dvExtension(d.path)) ? "slide" : "page";
            out[0] = `[docview] ${name} — ${what} ${p.page} of ${p.pages}`;
            out.push(`picture: ${p.path}`);
            const txt = (await dvPageText(p.pdf, p.page)).slice(0, 3000);
            if (txt) out.push(`text:\n${txt}`);
          } else if (p.kind === "sheet") {
            const sh = p.loaded?.[p.sheet], at = dv.sheet.sel;
            if (at && sh) {
              const c = sh.rows[at.row]?.[at.col];
              out[0] = `[docview] ${name} — sheet "${sh.name}", cell ${dvAddress(at.row, at.col)}`;
              out.push(`value: ${c?.text ?? "(empty)"}`);
              if (c?.formula) out.push(`formula: ${c.formula}`);
            } else {
              out[0] = `[docview] ${name} — sheet "${p.sheets?.[p.sheet]?.name ?? ""}"`;
            }
          }
          this.askAgent(d, { title: `问 Agent · ${name}`, detail: out.slice(0, 2).join("\n"), prompt: out.join("\n"), picture: p.kind === "pages" ? p.path : null });
        } catch (e) {
          notify({ title: "Ask agent 失败", body: String(e?.message ?? e), level: "error" });
        } finally {
          dv.busy = null;
          cx.notify();
        }
      });
    }
  }

  // A shell would run the text line by line.
  agentRuns() {
    if ((terminals() ?? []).some(x => x.program?.agent && x.state !== "exited")) return true;
    notify({ title: "没有正在运行的 Agent", body: "请先在终端里打开一个 Agent，再点一次", level: "warning" });
    return false;
  }

  // The dialog of git-diff/notes.js: a line of the person's own, which Agent, and the sending.
  askAgent(d, ask) {
    openOverlay({ mod: "git-diff", kind: "dialog", width: 480, height: 270, props: { reviewNotes: { root: pathParent(d.path), on: d.on ?? null, ask } } });
  }

  // The selected lines of a text, and where they are.
  askLines(d) {
    if (!this.agentRuns()) return;
    const { first, last, text } = edit.wholeLines(d.text, this.cursor(d)), most = text.slice(0, ASK_MOST), cut = most.length < text.length;
    const fence = "`".repeat(Math.max(3, ...(most.match(/`+/g) ?? []).map(run => run.length + 1)));
    const at = first === last ? `${first}` : `${first}-${last}`;
    const out = [`[editor] ${d.name} — ${first === last ? "line" : "lines"} ${at}`, `file: ${d.path}:${at} (${d.on ? `on machine "${d.on}"` : "on this computer"})`];
    const detail = [...out];
    if (d.dirty) { out.push("unsaved: the file on disk does not have this text yet"); detail.push("有未保存的修改：发送的是编辑器里的内容，磁盘上的文件还不一样"); }
    if (cut) { out.push(`cut: only the first ${ASK_MOST} characters of these lines are here`); detail.push(`选中的内容太长：只发送前 ${ASK_MOST} 个字符`); }
    this.askAgent(d, { title: `问 Agent · ${d.name}`, detail: detail.join("\n"), prompt: [...out, "", fence, most, fence].join("\n") });
  }

  docViewKey(d, e, cx) {
    const dv = d?.dv, p = dv?.preview;
    if (!dv || !p || p.state !== "ready") return false;
    if (e.modifiers?.platform || e.modifiers?.control || e.modifiers?.alt) return false;
    if (p.kind === "sheet") {
      if (e.key === "escape" && dv.sheet.sel) { dv.sheet.sel = null; cx.stop_propagation(); cx.notify(); return true; }
      const step = { left: [0, -1], right: [0, 1], up: [-1, 0], down: [1, 0], pageup: [-20, 0], pagedown: [20, 0], tab: [0, 1], enter: [1, 0] }[e.key];
      const sh = step && p.loaded?.[p.sheet];
      if (sh) { cx.stop_propagation(); dv.sheet.move(sh, ...step); cx.notify(); return true; }
      return false;
    }
    if (p.kind === "pages" || p.kind === "image") {
      if (e.key === "=" || e.key === "+") { cx.stop_propagation(); dv.viewer.stepZoom(1, cx); return true; }
      if (e.key === "-") { cx.stop_propagation(); dv.viewer.stepZoom(-1, cx); return true; }
      if (e.key === "0") { cx.stop_propagation(); dv.viewer.view = null; cx.notify(); return true; }
    }
    if (p.kind === "pages") {
      const t = this.docViewTargetPage(d);
      const pg = { left: t - 1, up: t - 1, pageup: t - 1, right: t + 1, down: t + 1, pagedown: t + 1, space: t + 1, home: 1, end: p.pages }[e.key];
      if (pg != null) { cx.stop_propagation(); this.goDocViewPage(d, pg, cx); return true; }
    }
    return false;
  }

  resolveOwnTab(allowBind = false) {
    const allPanes = panes() ?? [];
    const liveTabIds = new Set(allPanes.filter(p => p.mod === MOD && p.tab).map(p => p.tab));
    for (const k of Array.from(liveFileEditorTabs.keys())) {
      if (!liveTabIds.has(k)) liveFileEditorTabs.delete(k);
    }
    const res = resolveFileEditorTab({
      currentTabId: this.tab,
      currentSpaceId: this.spaceId,
      initWorkspace: this.initWorkspace,
      allPanes,
      allSpaces: spaces() ?? [],
      focusedInfo: focused(),
      claimedTabs: Object.fromEntries(liveFileEditorTabs.entries()),
      ownEditorId: this.editor,
      allowBind,
      modName: MOD,
    });
    if (res.tabId && res.tabId !== this.tab) {
      if (this.tab && liveFileEditorTabs.get(this.tab) === this.editor) liveFileEditorTabs.delete(this.tab);
      this.tab = res.tabId;
      liveFileEditorTabs.set(res.tabId, this.editor);
    }
    if (res.spaceId && res.spaceId !== this.spaceId) {
      this.spaceId = res.spaceId;
    }
    return res;
  }

  // As takePicture in web-viewer: prewarmed behind opaque NSPanel or bounded-sync on cold overlay open.
  takeWebViewPicture(job, tabId, cx, { prewarm = false } = {}) {
    const mine = this.wvPicture = {};
    const runCapture = (async () => {
      const bd = await wvBackdrop(tabId, "capture", (ms) => cx.sleep(ms), job.backdropFormat);
      if (this.wvPicture !== mine) return false;
      this.wvPicture = null;
      this.wvPicturePromise = null;
      if (!bd?.backdropRel || !job.doc || this.disposed) return false;
      if (job.doc.wvBackdropRel && job.doc.wvBackdropRel !== bd.backdropRel) {
        job.doc.wvPrevBackdropRel = job.doc.wvBackdropRel;
        job.doc.wvPrevBackdropRect = job.doc.wvBackdropRect;
      }
      job.doc.wvBackdropRel = bd.backdropRel;
      job.doc.wvBackdropRect = job.rect ?? this.wvRect;
      this.wvBackdropDoc = job.doc;
      this.wvBackdropReadyAt = Date.now();
      const plan = resolveOverlayPlan(shared(OPEN_OVERLAYS_KEY), shared(OVERLAY_PREP_KEY), this.wvRect);
      const hasOv = Boolean(this.closing || this.mermaidLightbox || plan.mode === "hide");
      this._wvPrewarmed = Boolean(prewarm && !hasOv);
      cx.notify();
      return true;
    })();
    this.wvPicturePromise = runCapture;
    return runCapture;
  }

  maybePrewarmWebViewBackdrop(cx) {
    if (this.disposed || checking() || this.wvSyncInFlight || !this.wvVisibleTabId) return;
    const tid = this.wvVisibleTabId;
    const curDoc = this.doc(this.cur);
    if (!curDoc || curDoc.wvTabId !== tid || curDoc.hibernated || curDoc.wvSourceMode) return;
    const now = Date.now();
    if (this._wvPrewarmed && isPrewarmBackdropExpired(true, this.wvBackdropReadyAt, now)) {
      if (this.forgetWebViewPicture()) {
        wvBackdrop(tid, "clear", (ms) => cx.sleep(ms));
        cx.notify();
      }
    }
    const plan = resolveOverlayPlan(shared(OPEN_OVERLAYS_KEY), shared(OVERLAY_PREP_KEY), this.wvRect);
    if (app()?.visible === false || this.closing || this.mermaidLightbox || plan.mode !== "live") return;
    const reqId = prewarmReqIdForHost(shared(OVERLAY_PREWARM_KEY), "file-editor", tid, now);
    if (!reqId || reqId === this._lastPrewarmReqId) return;
    this._lastPrewarmReqId = reqId;
    if (this.wvPicture || !this.wvRect) return;
    if (resolveBackdropMode(shared("web.overlayBackdropMode")) === BACKDROP_MODES.HIDE_ONLY) return;
    const backdropFormat = resolveBackdropFormat(shared("web.overlayBackdropFormat"));
    cx.spawn((cx) => this.takeWebViewPicture({ doc: curDoc, rect: this.wvRect, backdropFormat }, tid, cx, { prewarm: true }));
  }

  // The host removes the file when it shows the page again. True when there was a picture.
  forgetWebViewPicture() {
    const doc = this.wvBackdropDoc;
    this.wvPicture = this.wvPicturePromise = this.wvBackdropDoc = null;
    this.wvBackdropReadyAt = 0;
    this._wvPrewarmed = false;
    if (doc) doc.wvBackdropRel = doc.wvBackdropRect = doc.wvPrevBackdropRel = doc.wvPrevBackdropRect = null;
    return Boolean(doc);
  }

  scheduleEmbeddedWebViewSync(cx, forceOpen = false) {
    if (checking() || this.disposed) return;
    try {
      const vp = globalThis.window?.viewport_size?.();
      if (vp && vp.width > 0 && vp.height > 0) this.wvLastViewport = vp;
      const ap = globalThis.window?.appearance?.();
      if (ap) this.wvLastAppearance = ap;
    } catch {}
    const { isHostTabActive } = this.resolveOwnTab(Boolean(this._renderedOnce));
    const curDoc = this.doc(this.cur);
    if (curDoc?.wvError === HOST_GAVE_UP && !forceOpen && !shared("web.daemon")) return;
    const hasActiveHtmlDoc = Boolean(curDoc && !curDoc.of && curDoc.workspaceKind === "native-html" && !curDoc.hibernated);
    const isHtmlSourceMode = Boolean(curDoc?.wvSourceMode);
    const modalOpen = Boolean(this.closing || this.mermaidLightbox);
    const two = this.sides.length > 1;
    const down = this.split?.dir === "down";
    const ratio = this.split?.ratio ?? 0.5;
    const sideIdx = this.sides.indexOf(this.cur);
    const sideOffsetX = (two && !down && sideIdx === 1) ? (this.size?.width ?? 0) * ratio : 0;

    const rawRect = hasActiveHtmlDoc
      ? computeEmbeddedHtmlRect({
          exactBounds: this.wvExactBounds,
          stageSize: this.wvStageSize,
          viewport: this.wvLastViewport,
          layoutRoot: layout(),
          uiZoom: Number(settings()?.zoom) || 1,
          sideOffsetX,
          bottomStatusPx: 24,
        })
      : null;
    const rect = this.wvRect = rawRect ? snapRectToBackingPixels(rawRect, this.wvBackingScale || 2) : null;
    if (this._wvPrewarmed && curDoc?.wvBackdropRect && rect && (curDoc.wvBackdropRect.x !== rect.x || curDoc.wvBackdropRect.y !== rect.y || curDoc.wvBackdropRect.w !== rect.w || curDoc.wvBackdropRect.h !== rect.h)) {
      if (this.forgetWebViewPicture() && curDoc.wvTabId) wvBackdrop(curDoc.wvTabId, "clear", (ms) => cx.sleep(ms));
    }

    const prep = shared(OVERLAY_PREP_KEY);
    const plan = resolveOverlayPlan(shared(OPEN_OVERLAYS_KEY), prep, rect);
    const hasOverlay = plan.mode === "hide";
    const cutouts = plan.cutouts;
    const beside = plan.beside;
    const hiddenByOverlay = Boolean(modalOpen || hasOverlay);
    const backdropMode = resolveBackdropMode(shared("web.overlayBackdropMode"));
    const backdropFormat = resolveBackdropFormat(shared("web.overlayBackdropFormat"));
    const visible = shouldShowEmbeddedWebView({
      isHostTabActive,
      hasActiveHtmlDoc,
      isHtmlSourceMode,
      appVisible: app()?.visible !== false,
      modalOpen,
      hasOverlay,
      hasValidRect: Boolean(rect),
    });

    if (hasActiveHtmlDoc && !curDoc.wvTabId) {
      curDoc.wvTabId = `fe-wv-${this.spaceId || "local"}-${curDoc.n}`;
    }
    const captureBackdrop = backdropMode !== BACKDROP_MODES.HIDE_ONLY && shouldCaptureOverlayBackdrop({
      isActive: isHostTabActive && hasActiveHtmlDoc && !isHtmlSourceMode,
      windowVisible: app()?.visible !== false,
      hiddenByOverlay,
      hasValidRect: Boolean(rect),
      panelOpened: Boolean(curDoc?.wvOpened && this.wvLastTabId === curDoc?.wvTabId),
      alreadyHasBackdrop: Boolean(curDoc?.wvBackdropRel && !this._wvPrewarmed),
      disposed: this.disposed,
    });
    const keepBackdrop = Boolean(backdropMode !== BACKDROP_MODES.HIDE_ONLY && hiddenByOverlay && isHostTabActive && hasActiveHtmlDoc && !isHtmlSourceMode && curDoc?.wvBackdropRel);
    const tid = visible ? curDoc.wvTabId : (this.wvLastTabId || curDoc?.wvTabId || null);
    const prepReqId = prepAckIdForHost(prep, "file-editor", this.wvLastTabId || tid);
    const sig = `${embeddedWebViewSignature(rect, visible, tid, this.wvLastAppearance)}|${beside}|${cutoutsSignature(cutouts)}`;
    // Never dedupe against wvLastSig while a sync IPC is in flight or another sync is pending:
    // wvLastSig reflects the state BEFORE the in-flight job (e.g. "hidden" while a reactivation show is in flight)!
    const needsPrepAck = Boolean(prepReqId && prepReqId !== this._lastAckedPrepReqId);
    if (!forceOpen && !needsPrepAck && !this.wvSyncInFlight && !this.wvPendingSync && sig === this.wvLastSig && (!visible || (curDoc?.wvOpened && this.wvLastTabId === tid))) return;

    this.wvPendingSync = {
      doc: curDoc,
      tid,
      path: curDoc?.path || "",
      on: curDoc?.on || null,
      rect,
      visible,
      captureBackdrop,
      keepBackdrop,
      backdropFormat,
      prepReqId,
      beside,
      cutouts,
      appearance: this.wvLastAppearance,
      forceOpen: forceOpen || Boolean(this.wvPendingSync?.forceOpen && this.wvPendingSync.tid === tid),
      sig,
    };
    if (this.wvSyncInFlight) return;
    this.flushEmbeddedWebViewSync(cx);
  }

  flushEmbeddedWebViewSync(cx) {
    if (this.wvSyncInFlight || !this.wvPendingSync || this.disposed) return;
    this.wvSyncInFlight = true;
    cx.spawn(async (cx) => {
      const sleepFn = (ms) => cx.sleep(ms);
      try {
        while (this.wvPendingSync && !this.disposed) {
          const job = this.wvPendingSync;
          this.wvPendingSync = null;
          if (!job.visible) this.wvVisibleTabId = null;
          const safeRect = job.rect || { x: 0, y: 0, w: 100, h: 100, vpW: 1280, vpH: 800 };
          const plan = planHtmlSwitchSync({
            prevTabId: this.wvLastTabId,
            nextTabId: job.visible ? job.tid : null,
            visible: job.visible,
          });
          let ok = true;
          for (const stepOp of plan) {
            if (this.disposed) break;
            if (stepOp.op === "hide") {
              if (this.wvVisibleTabId === stepOp.tabId) this.wvVisibleTabId = null;
              if (job.captureBackdrop) {
                const now = Date.now();
                if (hasCommittedBackdrop(job.doc?.wvBackdropRel, this.wvBackdropReadyAt, now, BACKDROP_COMMIT_WAIT_MS)) {
                  // Reuse already-decoded prewarmed backdrop without swapping files mid-overlay (avoids decode white flash).
                  this._wvPrewarmed = false;
                } else {
                  const budgetEnd = now + BACKDROP_SYNC_CAPTURE_BUDGET_MS;
                  const pendingPic = this.wvPicturePromise || this.takeWebViewPicture(job, stepOp.tabId, cx);
                  await Promise.race([pendingPic, sleepFn(BACKDROP_SYNC_CAPTURE_BUDGET_MS)]);
                  if (!this.disposed && !(this.wvPendingSync?.visible) && job.doc?.wvBackdropRel) {
                    this._wvPrewarmed = false;
                    const commitLeft = Math.min(
                      remainingCommitWaitMs(this.wvBackdropReadyAt, Date.now(), BACKDROP_COMMIT_WAIT_MS),
                      Math.max(16, budgetEnd - Date.now()),
                    );
                    if (commitLeft > 0) await sleepFn(commitLeft);
                  }
                }
              } else if (!job.keepBackdrop && !job.captureBackdrop && this.forgetWebViewPicture()) {
                wvBackdrop(stepOp.tabId, "clear", sleepFn);
              }
              await wvSync(stepOp.tabId, safeRect, false, job.appearance, sleepFn).catch(() => {});
              this._webPanelLiveAt = 0;
              clearWebPanelLive("file-editor", stepOp.tabId, shared, setShared);
              if (this.wvLastTabId === stepOp.tabId) this.wvLastTabId = null;
              if (this.wvPendingSync && !this.wvPendingSync.visible && !this.wvPendingSync.forceOpen && this.wvPendingSync.sig === job.sig) {
                this.wvPendingSync = null;
              }
              if (job.prepReqId && job.prepReqId !== this._lastAckedPrepReqId) {
                this._lastAckedPrepReqId = job.prepReqId;
                ackOverlayPrep(job.prepReqId, "file-editor", setShared, true);
              }
            } else if (stepOp.op === "show") {
              // Drop stale activation if user already switched to another tab while previous IPC ran
              if (this.wvPendingSync) { ok = false; break; }
              const curNow = this.doc(this.cur);
              if (!curNow || curNow.wvTabId !== stepOp.tabId || curNow.hibernated || curNow.wvSourceMode) {
                ok = false;
                break;
              }
              try {
                let res;
                const readRoot = !job.on && this.root && job.path && job.path.startsWith(`${this.root.replace(/\/+$/, "")}/`) ? this.root : null;
                const openTarget = async (forceFlag) => {
                  const openSeq = job.doc ? (job.doc.wvOpenSeq = (job.doc.wvOpenSeq ?? 0) + 1) : 0;
                  if (job.doc) job.doc.wvPendingReval = null;
                  if (!job.on) {
                    const localOpened = await wvOpen(stepOp.tabId, job.path, job.rect, true, job.appearance, forceFlag, sleepFn, readRoot, job.beside, job.cutouts ?? [], this.tab);
                    if (!this.disposed && !(this.wvPendingSync && !this.wvPendingSync.visible)) {
                      this.wvVisibleTabId = stepOp.tabId;
                    }
                    return localOpened;
                  }
                  const meta = await previews.openBrowserMeta(job.path, job.on, sleepFn, { fresh: Boolean(forceFlag) });
                  if (this.disposed || (this.wvPendingSync && !this.wvPendingSync.visible)) {
                    return { ok: false, cancelled: true };
                  }
                  if (job.doc) {
                    job.doc.wvRemoteUrl = meta.url;
                    job.doc.wvRemoteSid = meta.sid || "";
                    job.doc.wvRemoteSha = meta.sha || "";
                  }
                  const opened = await wvOpen(stepOp.tabId, { url: meta.url }, job.rect, true, job.appearance, forceFlag, sleepFn, null, job.beside, job.cutouts ?? [], this.tab);
                  if (this.disposed || (this.wvPendingSync && !this.wvPendingSync.visible)) {
                    this.wvVisibleTabId = null;
                    await wvSync(stepOp.tabId, safeRect, false, job.appearance, sleepFn).catch(() => {});
                    return { ok: false, cancelled: true };
                  }
                  this.wvVisibleTabId = stepOp.tabId;
                  if (meta?.sid || ((meta?.cached || meta?.needsRevalidate) && meta?.sha)) {
                    cx.spawn(async (cx2) => {
                      const docAliveForSeq = () => !this.disposed
                        && this.docs.includes(job.doc)
                        && job.doc.wvTabId === stepOp.tabId
                        && job.doc.wvOpenSeq === openSeq
                        && !job.doc.hibernated;
                      const canApplyNow = () => docAliveForSeq()
                        && job.doc === this.doc(this.cur)
                        && !job.doc.wvSourceMode
                        && this.wvVisibleTabId === stepOp.tabId
                        && !(this.wvPendingSync && !this.wvPendingSync.visible)
                        && this.wvLastSig !== "hidden";
                      const mergePendingRv = (rv) => {
                        const prev = job.doc.wvPendingReval?.openSeq === openSeq ? job.doc.wvPendingReval.rv : null;
                        return (prev?.reopen && prev?.url && !rv.reopen)
                          ? { ...rv, reopen: true, url: prev.url, sid: rv.sid || prev.sid }
                          : rv;
                      };
                      const applyReval = async (rv) => {
                        if (!rv?.ok || !rv?.changed || !docAliveForSeq()) return false;
                        const effRv = mergePendingRv(rv);
                        if (!canApplyNow()) {
                          // Tab or outer Herdr host panel is hidden/inactive: retain update for reactivation!
                          job.doc.wvPendingReval = { openSeq, rv: effRv };
                          return true;
                        }
                        if (effRv.reopen && effRv.url) {
                          const openRes = await wvOpen(stepOp.tabId, { url: effRv.url }, job.rect, true, job.appearance, true, (ms) => cx2.sleep(ms), null, undefined, undefined, this.tab).catch(() => null);
                          if (!canApplyNow()) {
                            // Outer tab/panel hid while reopen IPC was in flight: re-hide immediately so WKWebView never stays visible!
                            await wvSync(stepOp.tabId, safeRect, false, job.appearance, (ms) => cx2.sleep(ms)).catch(() => {});
                          }
                          if (openRes && openRes.ok !== false && docAliveForSeq()) {
                            job.doc.wvPendingReval = null;
                            job.doc.wvRemoteUrl = effRv.url;
                            job.doc.wvRemoteSid = effRv.sid || "";
                            job.doc.wvRemoteSha = effRv.sha || "";
                            return true;
                          }
                          if (docAliveForSeq()) {
                            job.doc.wvPendingReval = { openSeq, rv: effRv };
                            this.wvLastSig = "";
                          }
                          return false;
                        } else {
                          const actRes = await wvAction(stepOp.tabId, "reload", (ms) => cx2.sleep(ms)).catch(() => null);
                          if (actRes && actRes.ok !== false && docAliveForSeq()) {
                            job.doc.wvPendingReval = null;
                            job.doc.wvRemoteSha = effRv.sha || "";
                            return true;
                          }
                          if (docAliveForSeq()) {
                            job.doc.wvPendingReval = { openSeq, rv: effRv };
                            this.wvLastSig = "";
                          }
                          return false;
                        }
                      };
                      let curSid = meta?.sid || "";
                      if ((meta?.cached || meta?.needsRevalidate) && meta?.sha) {
                        const first = await previews.revalidateRemoteHtml(job.path, job.on, meta.sha, curSid, (ms) => cx2.sleep(ms));
                        if (first?.ok && first?.changed) {
                          if (first.reopen && first.sid) curSid = first.sid;
                          await applyReval(first);
                        }
                      }
                      // Event-driven wait: stays alive across initial reload & subsequent shared-cache asset hits
                      // (0 SSH cost while idle) until tab closes, switches openSeq, hibernates, or daemon closes!
                      while (curSid && docAliveForSeq()) {
                        const late = await previews.waitRemoteReval(curSid, (ms) => cx2.sleep(ms), 10000);
                        if (late?.ok && late?.changed) {
                          if (late.reopen && late.sid) curSid = late.sid;
                          await applyReval(late);
                          continue;
                        }
                        if (!late?.ok || late?.closed) break;
                      }
                    });
                  }
                  return opened;
                };
                let reloadApplyFailed = false;
                if (!job.doc?.wvOpened || job.forceOpen) {
                  res = await openTarget(job.forceOpen);
                  if (res?.cancelled) {
                    if (this.wvVisibleTabId === stepOp.tabId) this.wvVisibleTabId = null;
                    ok = false;
                    break;
                  }
                  if (job.doc) job.doc.wvOpened = true;
                } else {
                  const pending = job.doc?.wvPendingReval;
                  if (pending && pending.openSeq === job.doc.wvOpenSeq && pending.rv?.ok && pending.rv?.changed) {
                    const rv = pending.rv;
                    if (rv.reopen && rv.url) {
                      try {
                        res = await wvOpen(stepOp.tabId, { url: rv.url }, job.rect, true, job.appearance, true, sleepFn, null, undefined, undefined, this.tab);
                        if (!res || res.ok === false) throw new Error(res?.error || "WebView reopen failed");
                        if (job.doc.wvOpenSeq === pending.openSeq) {
                          job.doc.wvRemoteUrl = rv.url;
                          job.doc.wvRemoteSid = rv.sid || "";
                          job.doc.wvRemoteSha = rv.sha || "";
                          if (job.doc.wvPendingReval === pending) {
                            job.doc.wvPendingReval = null;
                          } else if (job.doc.wvPendingReval) {
                            // A newer reval event arrived concurrently while reopen was in flight; re-run sync immediately!
                            ok = false;
                            this.wvLastSig = "";
                            if (!this.wvPendingSync) this.wvPendingSync = { ...job, forceOpen: false };
                          }
                        }
                      } catch (reopenErr) {
                        reloadApplyFailed = true;
                        job.doc.wvError = String(reopenErr?.message ?? reopenErr);
                        this.wvLastSig = "";
                        ok = false;
                        cx.notify();
                      }
                    } else {
                      res = await wvSync(stepOp.tabId, job.rect, true, job.appearance, sleepFn, job.beside, job.cutouts ?? [], this.tab);
                      if (needsHtmlReopenFromSync(res, stepOp.tabId)) {
                        res = await openTarget(false);
                        if (res?.cancelled) {
                          if (this.wvVisibleTabId === stepOp.tabId) this.wvVisibleTabId = null;
                          if (job.doc) job.doc.wvOpened = false;
                          ok = false;
                          break;
                        }
                        if (job.doc) job.doc.wvOpened = true;
                      } else {
                        try {
                          const reloadRes = await wvAction(stepOp.tabId, "reload", sleepFn);
                          if (reloadRes && reloadRes.ok === false) throw new Error(reloadRes.error || "WebView reload failed");
                          if (job.doc.wvOpenSeq === pending.openSeq) {
                            if (job.doc.wvPendingReval === pending) {
                              job.doc.wvPendingReval = null;
                              job.doc.wvRemoteSha = rv.sha || "";
                            } else if (job.doc.wvPendingReval) {
                              // Preserve concurrently-arrived newer reopen/reload and apply it on the very next sync loop tick!
                              ok = false;
                              this.wvLastSig = "";
                              if (!this.wvPendingSync) this.wvPendingSync = { ...job, forceOpen: false };
                            }
                          }
                        } catch (reloadErr) {
                          // Retain wvPendingReval & old wvRemoteSha on reload timeout/failure so next sync retries cleanly!
                          reloadApplyFailed = true;
                          job.doc.wvError = String(reloadErr?.message ?? reloadErr);
                          this.wvLastSig = "";
                          ok = false;
                          cx.notify();
                        }
                      }
                    }
                  } else {
                    res = await wvSync(stepOp.tabId, job.rect, true, job.appearance, sleepFn, job.beside, job.cutouts ?? [], this.tab);
                    if (needsHtmlReopenFromSync(res, stepOp.tabId)) {
                      res = await openTarget(false);
                      if (res?.cancelled) {
                        if (this.wvVisibleTabId === stepOp.tabId) this.wvVisibleTabId = null;
                        if (job.doc) job.doc.wvOpened = false;
                        ok = false;
                        break;
                      }
                      if (job.doc) job.doc.wvOpened = true;
                    }
                  }
                }
                if (job.doc && !reloadApplyFailed) {
                  job.doc.wvError = res?.error || null;
                  this.takeWebViewLook(job.doc, res);
                }
                if (!(this.wvPendingSync && !this.wvPendingSync.visible)) {
                  this.wvLastTabId = stepOp.tabId;
                  this.wvVisibleTabId = stepOp.tabId;
                  this.wvLastHeartbeatAt = Date.now();
                  this._webPanelLiveAt = this.wvLastHeartbeatAt;
                  if (res?.failed) clearWebPanelLive("file-editor", stepOp.tabId, shared, setShared);
                  else setWebPanelLive("file-editor", stepOp.tabId, setShared, this.wvLastHeartbeatAt);
                  // While something else is open over the page, as the palette of Herdr, the picture stays.
                  if (res?.panelVisible !== false && !this._wvPrewarmed && this.forgetWebViewPicture()) cx.notify();
                } else {
                  // The native view was just shown while a hide arrived concurrently: record wvLastTabId so the
                  // queued hide job emits `{ op: "hide", tabId }` and immediately hides it on the next loop tick!
                  this.wvLastTabId = stepOp.tabId;
                  this.wvVisibleTabId = null;
                  ok = false;
                }
              } catch (err) {
                const msg = String(err?.message ?? err ?? "原生 WebView 渲染失败");
                console.log(`${MOD}: webview sync failed (${stepOp.tabId}): ${msg}`);
                if (job.doc) {
                  job.doc.wvOpened = false;
                  job.doc.wvError = msg;
                }
                if (this.wvVisibleTabId === stepOp.tabId) this.wvVisibleTabId = null;
                this.wvLastSig = "";
                ok = false;
                cx.notify();
              }
            }
          }
          if (ok) {
            if (job.prepReqId && job.prepReqId !== this._lastAckedPrepReqId && (!job.visible || job.cutouts?.length > 0 || job.beside?.length > 0)) {
              this._lastAckedPrepReqId = job.prepReqId;
              if (!job.visible) clearWebPanelLive("file-editor", this.wvLastTabId || job.tid, shared, setShared);
              ackOverlayPrep(job.prepReqId, "file-editor", setShared, true);
            }
            this.wvLastSig = job.sig;
            // Asked for again while this one was under way: sent again each time, a slow answer would never end it.
            const next = this.wvPendingSync;
            if (next && !next.forceOpen && next.sig === job.sig && (!next.visible || next.doc?.wvOpened)) this.wvPendingSync = null;
          }
        }
      } finally {
        this.wvSyncInFlight = false;
        if (this.wvPendingSync && !this.disposed) this.flushEmbeddedWebViewSync(cx);
      }
    });
  }

  // How the page is shown, as the host says. True when that is news.
  takeWebViewLook(d, res) {
    const was = `${d.wvZoom} ${d.wvWidth} ${d.wvDark} ${d.wvError ?? ""}`;
    if (Number(res?.zoom) > 0) d.wvZoom = Number(res.zoom);
    if (typeof res?.width === "string") d.wvWidth = res.width;
    if (typeof res?.failed === "boolean") d.wvFailed = res.failed;
    if (typeof res?.error === "string") d.wvError = res.error || null;
    if (typeof res?.dark === "boolean") d.wvDark = res.dark;
    return was !== `${d.wvZoom} ${d.wvWidth} ${d.wvDark} ${d.wvError ?? ""}`;
  }

  // Periodic 1.2s heartbeat (`GET /state?tabId=...`) keeps `herdr-webview.swift`'s 8.0s failsafe
  // alive while an embedded HTML tab is open and detects daemon restart/slot loss immediately.
  tickEmbeddedWebViewHeartbeat(cx) {
    if (this.disposed || this.wvSyncInFlight || this.wvHeartbeatInFlight) return;
    const tid = this.wvLastTabId;
    const curDoc = this.doc(this.cur);
    const active = Boolean(
      tid && curDoc && curDoc.wvTabId === tid && !curDoc.hibernated && !curDoc.wvSourceMode
      && !this.closing && !this.mermaidLightbox
      && resolveOverlayPlan(shared(OPEN_OVERLAYS_KEY), shared(OVERLAY_PREP_KEY), this.wvRect).mode !== "hide",
    );
    const now = Date.now();
    // Refresh web.panelLive every 5s while reading a static HTML page so the 15s TTL never expires.
    if (active && !curDoc.wvFailed && this.wvVisibleTabId === tid && now - (this._webPanelLiveAt ?? 0) >= 5000) {
      this._webPanelLiveAt = now;
      setWebPanelLive("file-editor", tid, setShared, now);
    }
    if (!shouldSendWebViewHeartbeat({
      visible: active,
      activeTabId: tid,
      lastHeartbeatAt: this.wvLastHeartbeatAt,
      now,
      intervalMs: WV_HEARTBEAT_INTERVAL_MS,
    })) return;
    this.wvHeartbeatInFlight = true;
    this.wvLastHeartbeatAt = now;
    cx.spawn(async (cx) => {
      try {
        const res = await wvState(tid, (ms) => cx.sleep(ms));
        if (this.disposed || this.wvLastTabId !== tid) return;
        if (needsHtmlReopenFromSync(res, tid)) {
          if (curDoc && curDoc.wvTabId === tid) curDoc.wvOpened = false;
          this.wvLastSig = "";
          this.scheduleEmbeddedWebViewSync(cx, true);
        } else if (res && (res.desiredVisible === false || (res.panelVisible === false && !res.failed) || Boolean(res.failed) !== Boolean(curDoc?.wvFailed) || (typeof res.activeTabId === "string" && res.activeTabId !== tid))) {
          this.wvLastSig = "";
          this.scheduleEmbeddedWebViewSync(cx, false);
        } else {
          const gone = res?.panelVisible && !this.wvSyncInFlight && !this._wvPrewarmed && this.forgetWebViewPicture();
          if ((curDoc?.wvTabId === tid && this.takeWebViewLook(curDoc, res)) || gone) cx.notify();
        }
      } catch {
        // Daemon likely exited/restarted; force re-sync on next tick so it auto-recovers
        if (!this.disposed && this.wvLastTabId === tid) {
          if (curDoc && curDoc.wvTabId === tid) curDoc.wvOpened = false;
          this.wvLastSig = "";
          clearWebPanelLive("file-editor", tid, shared, setShared);
        }
      } finally {
        this.wvHeartbeatInFlight = false;
      }
    });
  }

  // The keyboard comes here: to the text, or to the pane itself when there is none to type in.
  focus() {
    const d = this.doc();
    if (d?.csvEdit) d.csvEdit.state.focus();
    else if (d?.state && !d.preview) d.state.focus();
    else this.handle.focus();
  }

  // The text changed, by typing or by a command.
  changed(d, cx) {
    if (!this.docs.includes(d)) return;
    const text = d.state.value();
    if (text === d.text) return;
    d.prev = d.text;
    d.text = text;
    // Undo went back over take(), or redo over it again: a save must not replace what is on disk
    // unasked, so what the text was based on, and the question, are as they were on that side.
    if (text === d.taken?.mine) { d.base = d.taken.base; d.disk = d.taken.theirs; d.notice = "changed"; }
    else if (text === d.taken?.theirs) { d.base = text; d.disk = null; d.notice = null; }
    const dirty = !d.readonly && (text !== d.base || d.notice === "changed");
    if (dirty) d.temporary = false;
    const searching = d.side.find.open && this.shown(d);
    if (searching) this.search(false, d.side);
    if (dirty !== d.dirty || searching) { d.dirty = dirty; cx.notify(); }
    if (!d.counting) {
      d.counting = true;
      cx.timer.after(140, cx => {
        d.counting = false;
        if (!this.docs.includes(d)) return;
        this.textStats(d);
        // The page beside follows the typing, a burst at a time.
        if (this.pageBeside(d)) this.refreshMarkdown(d, cx);
        cx.notify();
      });
    }
    if (!d.readonly) this.stash(cx);
    this.remark(d, cx);
  }

  // Enter was pressed: its line break is in already. In Markdown, a list goes on.
  entered(d, e, cx) {
    if (!d.markdown || d.readonly || e?.shift || e?.secondary) return;
    const sel = d.state.selected_range();
    if (sel.start !== sel.end) return;
    this.apply(d, edit.continued(d.prev, d.text, sel.start));
    cx.notify();
  }

  // One change to the text, and where the selection goes after it (edit.js).
  apply(d, r) {
    if (!r || !d?.state) return false;
    if (r.range) { d.state.set_selected_range(r.range); d.state.replace(r.insert); }
    if (r.select) d.state.set_selected_range(r.select);
    return true;
  }

  // Reads the file again: a change made elsewhere is shown at once when nothing is unsaved
  // here, and asked about when something is.
  look(d, cx, opts = {}) {
    if (!d || d.hibernated || d.workspaceKind === "docview" || (d.workspaceKind === "native-html" && !d.wvSourceMode)) return;
    // A page beside has no file of its own: its text's is the one to read.
    if (d.of) return this.look(d.of, cx, opts);
    if (previews.binary(d.kind)) return this.refreshPreview(d, cx);
    // Avoid immediate duplicate SSH RTTs triggered by focus/tab-switch right after readTextFile()
    if (!opts.force && d.on && d.loadedAt && (Date.now() - d.loadedAt) < 4000) return;
    if (!d.on) this.measure(d, cx);
    const page = d.markdown && this.pageBeside(d);
    if ((d.preview && this.shown(d)) || (page && this.shown(page))) this.refreshPreview(d, cx);
    if (!d.state || d.looking || d.saving || d.csvEdit || d.notice === "changed") return;
    const path = d.path;
    d.looking = true;
    cx.spawn(async cx => {
      try {
        let text;
        if (d.on) {
          // 1-RTT conditional remote check (combines stat + conditional read -> 0 body bytes when unchanged!)
          const rv = await readFast(path, d.on, { prevStamp: d.info?.key || "", maxBytes: 1048576, sleepFn: (ms) => cx.sleep(ms) });
          if (!this.docs.includes(d) || d.path !== path || d.saving || d.csvEdit) return;
          d.loadedAt = Date.now();
          if (rv.stampKey) { d.info = { key: rv.stampKey, size: rv.size }; d.infoAt = Date.now(); }
          if (rv.status === "unchanged" || rv.status === "too-large" || rv.status === "binary") return;
          text = rv.status === "missing" ? null : rv.text;
        } else {
          text = await readTextFile(path, { on: d.on });
          if (!this.docs.includes(d) || d.path !== path || d.saving || d.csvEdit) return;
          d.loadedAt = Date.now();
        }
        if (text === null) {
          if (d.base !== null && !d.readonly) { d.base = null; d.dirty = true; d.temporary = false; d.notice = "gone"; this.store(); cx.notify(); }
          return;
        }
        if (text === d.base || text.includes("\0") || text.length > MOST) return;
        if (d.dirty && d.text !== text) { d.notice = "changed"; d.disk = text; }
        else {
          this.take(d, text, cx);
          // The place just asked for is another one in the new text.
          if (d.goal && Date.now() - d.goal.at < GOAL_FOR && this.shown(d)) this.reveal(d, d.goal.select, cx);
        }
        cx.notify();
      } catch { /* unreadable for now: the next look tries again */ }
      finally { d.looking = false; }
    });
  }

  measure(d, cx) {
    const { path, on } = d;
    if (d.measuring === path) return;
    d.measuring = path;
    cx.spawn(async cx => {
      try {
        const info = await remote.withDeadline(previews.stamp(path, on), on ? 8000 : 5000, (ms) => cx.sleep(ms), "file stamp");
        if (!this.docs.includes(d) || d.path !== path) return;
        d.infoAt = Date.now();
        if (d.info?.key === info?.key && !d.infoError) return;
        d.info = info; d.infoError = false;
        cx.notify();
      } catch {
        if (this.docs.includes(d) && d.path === path && !d.info && !d.infoError) {
          d.infoError = true;
          cx.notify();
        }
      } finally {
        if (d.measuring === path) d.measuring = null;
      }
    });
  }

  refreshMarkdown(d, cx, mode) {
    if (!d.markdown) return;
    const raw = d.fullText ?? (d.readonly && !d.dirty && d.base ? d.base : d.text) ?? "";
    const dark = isDarkTheme(theme());
    let preview = d.markdownPreview;
    if (preview?.source !== raw) {
      const normalized = normalizeMarkdownForPreview(raw);
      const links = edit.markdownLinks(normalized);
      const rendered = links?.text ?? normalized;
      const allowImages = app()?.platform !== "windows";
      const maybeRich = (allowImages && rendered.includes("!["))
        || ((rendered.includes("```") || rendered.includes("~~~")) && /mermaid/i.test(rendered));
      const blocks = maybeRich ? scanMarkdownBlocks(rendered, { allowImages, allowMermaid: true }) : null;
      const paths = blocks?.filter(block => block.type === "image").map(block => block.path) ?? [];
      const mermaids = blocks?.filter(block => block.type === "mermaid") ?? [];
      if (!paths.length && preview?.paths?.length) closeMedia(d);
      if (!mermaids.length && preview?.mermaids?.length) closeMermaid(d);
      preview = d.markdownPreview = { source: raw, normalized, links, blocks, paths, mermaids, dark };
      this.indexPreviewMatches(d);
    } else if (preview) {
      preview.dark = dark;
    }
    if (preview.paths.length) prepareMedia(d, preview.paths, cx, mode);
    if (preview.mermaids?.length) prepareMermaid(d, preview.mermaids, dark, cx, mode);
  }

  clearMarkdown(d, cx) {
    const preview = d.markdownPreview;
    d.markdownPreview = null;
    if (this.mermaidLightbox?.docId === d.id) this.mermaidLightbox = null;
    if (preview?.mermaids?.length) closeMermaid(d);
    if (preview?.paths?.length) return closeMedia(d, cx);
  }

  // Text previews use the draft. Raster and PDF data is refreshed when the file changes.
  refreshPreview(d, cx, force = false) {
    d = d.of ?? d;
    if (!this.docs.includes(d)) return;
    if (d.markdown && (d.state || d.fullText) && (d.preview || this.pageBeside(d))) {
      return this.refreshMarkdown(d, cx, force ? "reload" : "check");
    }
    const { kind, path, on, text } = d, binary = previews.binary(kind), isHtml = kind === "html";
    const plan = previews.htmlPreviewPlan({ kind, dirty: d.dirty, readonly: d.readonly, hasState: Boolean(d.state), largeHtml: d.largeHtml });
    if (kind === "csv" && d.preview && (d.state || d.fullText)) { this.loadCsv(d, cx); return; }
    if (!binary && !isHtml && (!d.preview || !d.state)) return;
    if (isHtml && !d.preview) return;
    if (!binary && kind !== "svg" && !isHtml) return;
    const mode = isHtml ? (plan.useDraft ? "draft" : "disk") : "text";
    if (d.previewJob) {
      if ((force && kind !== "image") || path !== d.previewJob.path || kind !== d.previewJob.kind || (mode === "draft" && text !== d.previewJob.text) || (!binary && !isHtml && text !== d.previewJob.text)) d.previewAgain = true;
      return;
    }
    if (!binary && !isHtml && !force && d.media?.text === text && d.media.path === path) return;
    if (isHtml && !force && d.media?.path === path && d.media?.mode === mode && (mode === "draft" ? d.media.text === text : Boolean(d.media.key && d.info?.key && d.media.key === d.info.key))) return;
    const job = d.previewJob = { text, path, kind, mode }, old = d.media;
    const current = () => d.previewJob === job && this.docs.includes(d) && d.path === path && d.kind === kind
      && (binary || (isHtml ? (mode === "disk" ? !d.dirty : d.text === text) : d.text === text));
    if (force) d.mediaError = null;
    if (kind === "image") cx.timer.after(on ? 600000 : 20000, cx => {
      if (d.previewJob !== job) return;
      const wasCurrent = current();
      d.previewJob = null;
      if (wasCurrent) {
        d.mediaError = "Image preview timed out";
        d.imageFailed = { path, key: job.key };
      }
      if (d.previewAgain) { d.previewAgain = false; this.refreshPreview(d, cx, true); }
      cx.notify();
    });
    cx.spawn(async cx => {
      let result;
      try {
        if (binary) {
          const info = await previews.stamp(path, on);
          if (!current()) return;
          d.info = info;
          job.key = info?.key ?? null;
          if (kind === "image" && !force && d.imageFailed?.path === path && d.imageFailed.key === job.key) return;
          result = await previews.readMedia(path, on, kind, info, force ? null : old, d.page);
        } else if (isHtml) {
          const freshInfo = !force && d.info && d.infoAt && (Date.now() - d.infoAt) < 4000 ? d.info : null;
          const info = freshInfo ?? await previews.stamp(path, on).catch(() => null);
          if (!current()) return;
          if (info) { d.info = info; d.infoAt = Date.now(); }
          result = await previews.readTextPreview("html", path, on, text, { useDraft: plan.useDraft, info, force, sleep: (ms) => cx.sleep(ms) });
        } else {
          if (d.readonly) throw new Error(d.readonly);
          result = await previews.readTextPreview(kind, path, on, text);
        }
        if (!current()) {
          if (result.dir !== old?.dir) await previews.discard(result.dir);
          else if (result.file !== old?.file) await previews.removePage(result.file);
          return;
        }
        d.media = binary ? result : isHtml ? { ...result, mode, path, text: mode === "draft" ? text : null } : { ...result, text, path };
        d.mediaError = null;
        d.imageFailed = null;
        if (result.page) d.page = result.page;
        if (old?.dir && old.dir !== result.dir) await previews.discard(old.dir);
        else if (old?.file && old.file !== result.file) await previews.removePage(old.file);
      } catch (e) {
        if (current()) {
          d.mediaError = String(e.message ?? e);
          if (kind === "image") d.imageFailed = { path, key: job.key };
        }
      } finally {
        if (d.previewJob === job) {
          d.previewJob = null;
          if (d.previewAgain) { d.previewAgain = false; this.refreshPreview(d, cx, true); }
          cx.notify();
        }
      }
    });
  }

  textStats(d, text = d.text) {
    d.stats = previews.textInfo(text);
    if (d.kind === "svg") d.stats.dimensions = previews.svgDimensions(text);
    if (d.kind === "csv") this.loadCsv(d);
    if (d.kind === "html" || d.kind === "svg") d.sourceLinks = edit.sourceUrls(text);
  }

  loadCsv(d, cx) {
    const src = d.fullText ?? (d.readonly && !d.dirty && d.base ? d.base : d.text) ?? "";
    if (!src || (d.csv?.text === src && d.csv.page === d.csvPage && d.csv.columnPage === d.csvColumnPage)) return;
    const reading = readCsv(d, src);
    if (!d.fullText) { while (!reading.next().done); return; }
    const job = d.csvJob;
    if (job?.src === src && job.page === d.csvPage && job.columnPage === d.csvColumnPage) return;
    const own = d.csvJob = { src, page: d.csvPage, columnPage: d.csvColumnPage };
    cx.spawn(async cx => {
      while (d.csvJob === own && this.docs.includes(d) && !reading.next().done) await cx.sleep(0);
      if (d.csvJob === own) { d.csvJob = null; cx.notify(); }
    });
  }

  startCsv(d, rowIndex, column, cx) {
    if (!this.shown(d) || !d.preview || d.readonly || d.csv?.unclosed || this.closing) return;
    if (d.csvEdit?.rowIndex === rowIndex && d.csvEdit.column === column) return;
    this.finishCsv(d, cx);
    const result = d.csv, row = result.rows[rowIndex], cell = row?.cells[column - result.columnPage * previews.CSV_COLS];
    if (!row || column >= result.columns) return;
    const value = cell ? previews.csvValue(d.text.slice(cell.start, cell.end)) : "";
    const state = TextareaState.new({ value, rows: 2 });
    const editing = d.csvEdit = { state, row, cell, rowIndex, column, separator: result.separator, text: d.text, initial: state.value(), changed: false };
    state.on("change", (_e, cx) => {
      if (d.csvEdit !== editing) return;
      const changed = state.value() !== editing.initial;
      if (changed) d.temporary = false;
      if (changed !== editing.changed) { editing.changed = changed; cx.notify(); }
      this.stash(cx);
    });
    cx.timer.after(REFOCUS_SOON, () => { if (d.csvEdit === editing && this.shown(d)) state.focus(); });
  }

  csvReplacement(d) {
    const e = d?.csvEdit;
    if (!e || e.text !== d.text) return null;
    const value = e.state.value();
    return value === e.initial ? null : previews.csvEdit(d.text, e.row, e.cell, e.column, e.separator, value);
  }

  finishCsv(d, cx, cancel = false) {
    if (!d?.csvEdit) return;
    const replacement = cancel ? null : this.csvReplacement(d);
    const { state } = d.csvEdit;
    d.csvEdit = null;
    if (this.doc() === d) this.handle.focus();
    state.release();
    if (this.apply(d, replacement)) {
      this.changed(d, cx);
      if (d.kind === "csv") this.loadCsv(d, cx);
    }
    this.store();
    if (cancel) this.look(d, cx);
  }

  previewPage(d, step, cx) {
    if (!d || d.previewJob) return;
    if (d.kind === "pdf" && d.media) {
      d.page = Math.max(1, Math.min(d.media.pages, d.media.page + step));
      if (d.page !== d.media.page) this.refreshPreview(d, cx);
    }
    if (d.kind === "csv" && d.preview && d.csv) {
      this.finishCsv(d, cx);
      d.csvPage = Math.max(0, Math.min(Math.ceil(d.csv.rowCount / previews.CSV_ROWS) - 1, d.csvPage + step));
      this.loadCsv(d, cx);
    }
  }

  csvColumns(d, step, cx) {
    this.finishCsv(d, cx);
    const last = Math.max(0, Math.ceil(d.csv.columns / previews.CSV_COLS) - 1);
    d.csvColumnPage = Math.max(0, Math.min(last, d.csvColumnPage + step));
    this.loadCsv(d, cx);
  }

  // The file's text, as it is on disk, becomes the editor's. It is one step for undo, so the text
  // that was here can be brought back: changed() then asks about the disk again.
  take(d, text, cx) {
    const sel = d.state.selected_range(), mine = d.state.value();
    if (mine !== text) d.taken = { mine, base: d.base, theirs: text };
    d.base = d.text = d.prev = text;
    this.textStats(d);
    d.dirty = false; d.notice = null; d.disk = null;
    if (d.readonly) d.state.set_value(text);
    else if (mine !== text) this.apply(d, edit.become(mine, text));
    const indent = indentOf(d);
    d.state.set_tab_size(indent.size, indent.hard);
    d.place = null;
    const at = Math.min(sel.start, text.length);
    d.state.set_selected_range({ start: at, end: at });
    if (d.side.find.open && this.shown(d)) this.search(false, d.side);
    this.mark(d);
    this.store();
    if (d.preview && this.shown(d)) this.refreshPreview(d, cx);
    if (this.pageBeside(d)) this.refreshMarkdown(d, cx);
  }

  // Reads the file as the last commit has it, when that is not what was read before: the
  // lines that differ from it are marked. A file git doesn't have, in a repository or outside
  // one, has no marks. Only whole files: one cut short would differ in its end.
  head(d, cx) {
    const cooldown = d?.on ? 15000 : HEAD_EVERY;
    if (!d?.state || d.hibernated || d.workspaceKind === "docview" || (d.workspaceKind === "native-html" && !d.wvSourceMode) || d.readonly || d.heading || Date.now() - d.headAt < cooldown) return;
    d.heading = true; d.headAt = Date.now();
    const path = d.path, here = () => this.docs.includes(d) && d.path === path;
    const cwd = pathParent(path) || "/";
    const git = (...args) => exec("git", args, { cwd, on: d.on, timeout: 10000 });
    cx.spawn(async cx => {
      try {
        if (d.on) {
          // 1-RTT SSH git HEAD lookup: combines rev-parse + conditional cat-file blob into a single SSH exec
          const r = await remote.withDeadline(
            exec("sh", [
              "-c",
              'oid=$(git rev-parse --verify --quiet "HEAD:./$1" 2>/dev/null) || exit 0; printf "%s\\n" "$oid"; [ "$oid" = "$2" ] && exit 0; git cat-file blob "$oid" 2>/dev/null',
              "git-head-1rtt",
              d.name,
              d.oid || "",
            ], { cwd, on: d.on, timeout: 10000 }),
            12000,
            (ms) => cx.sleep(ms),
            "remote git HEAD",
          );
          if (!here() || r.code !== 0) return;
          const nl = r.stdout.indexOf("\n");
          const oid = (nl >= 0 ? r.stdout.slice(0, nl) : r.stdout).trim() || null;
          if (oid === d.oid) return;
          const body = nl >= 0 ? r.stdout.slice(nl + 1) : "";
          const text = oid && !body.includes("\0") && body.length <= MOST ? body : null;
          d.oid = oid; d.head = text;
          if (this.mark(d)) cx.notify();
          return;
        }
        const at = await git("rev-parse", "--verify", "--quiet", `HEAD:./${d.name}`);
        const oid = at.code === 0 ? at.stdout.trim() : null;
        if (!here() || oid === d.oid) return;
        let text = null;
        if (oid) {
          const blob = await git("cat-file", "blob", oid);
          if (!here() || blob.code !== 0) return;
          if (!blob.stdout.includes("\0") && blob.stdout.length <= MOST) text = blob.stdout;
        }
        d.oid = oid; d.head = text;
        if (this.mark(d)) cx.notify();
      } catch { /* no git, or the machine is away: the next look tries again */ }
      finally { d.heading = false; }
    });
  }

  // Works the marks out again. True when they are no longer the ones drawn.
  mark(d) {
    const began = Date.now();
    d.stale = false;
    d.diff = d.head === null ? NO_MARKS : diff.compare(d.head, d.text);
    d.cost = Date.now() - began;
    const now = JSON.stringify(d.diff), differs = now !== d.drawn;
    d.drawn = now;
    return differs;
  }

  // Soon, and once for a burst of typing: the longer the last time took, the later.
  remark(d, cx) {
    d.stale = true;
    if (d.marking || d.head === null) return;
    d.marking = true;
    cx.timer.after(Math.max(MARK_AFTER, d.cost * 10), cx => {
      d.marking = false;
      if (d.stale && this.docs.includes(d) && this.mark(d)) cx.notify();
    });
  }

  // To the next change (`by` 1) or the one before (-1), from the cursor and going round, or
  // to `mark`. Its lines are selected, which is what shows them: the keyboard goes to the text.
  //
  // The editor scrolls only as far as the first line selected needs, which coming from above
  // is the pane's last row: the change itself would stay out of sight. And of two moves made
  // at once it follows the last only. So the cursor goes there in three moves, a frame or
  // two apart: under the change, above it, then the change. Whichever side it comes from,
  // the change's first lines end up in sight, with a few of the lines around them.
  change(by, mark, cx, d = this.doc()) {
    if (!d?.state || d.preview) return;
    if (d.stale) this.mark(d);
    const m = mark ?? diff.next(d.diff.marks, edit.position(d.text, d.state.selected_range().start).line - 1, by);
    if (!m) return;
    const text = d.text, lines = d.diff.lines;
    const at = line => { const o = diff.range(text, { line: Math.max(0, Math.min(lines - 1, line)), count: 0 }).start; return { start: o, end: o }; };
    this.travel(d, [at(m.line + m.count + AROUND), at(m.line - AROUND), diff.range(text, m)], cx);
  }

  // The cursor goes through `moves` (selections of the text as it is now), a frame or two
  // apart, and the keyboard goes to the text: see change().
  travel(d, moves, cx) {
    const text = d.text;
    const turn = this.turn = (this.turn ?? 0) + 1;
    const move = (i, cx) => {
      // Not when another jump began meanwhile, or the text is no longer what was measured.
      if (turn !== this.turn || !this.docs.includes(d) || !this.shown(d) || d.text !== text) return;
      d.state.set_selected_range(moves[i]);
      if (i + 1 < moves.length) cx.timer.after(MOVE_AFTER, cx => move(i + 1, cx));
    };
    move(0, cx);
    d.state.focus();
  }

  // Shows what a search found: `select` is { line (from 1), start, end (in that line) }. Its
  // text is selected, which is what shows it, and brought into sight as a change is. The line
  // is counted in the editor's text: with unsaved typing above it, it is the wrong one.
  //
  // A file in preview goes back to its text: the rendered page can light the match, but can't
  // be scrolled to it, and the match may be anywhere in the file.
  reveal(d, select, cx) {
    const line = Math.floor(Number(select?.line)) - 1;
    if (!d?.state || !(line >= 0)) return;
    d.goal = { select, at: d.goal?.select === select ? d.goal.at : Date.now() };
    const text = d.text, whole = diff.range(text, { line, count: 1 });
    const within = n => Math.max(whole.start, Math.min(whole.end, whole.start + (Number(n) || 0)));
    const range = { start: within(select.start), end: within(select.end) };
    if (d.preview) { this.unpreview(d, range, cx); cx.notify(); return; }
    this.bring(d, range, cx);
  }

  // `range` of the text is selected and brought into sight, a few lines around it, and the
  // keyboard goes to the text: as a change is gone to (change()).
  bring(d, range, cx) {
    const text = d.text, end = text.length;
    const sel = { start: Math.min(range.start, end), end: Math.min(range.end, end) };
    const line = edit.position(text, sel.start).line - 1;
    const at = n => { const o = diff.range(text, { line: Math.max(0, n), count: 0 }).start; return { start: o, end: o }; };
    this.travel(d, [at(line + AROUND), at(line - AROUND), sel], cx);
  }

  save(d, cx) {
    this.finishCsv(d, cx);
    if (!d?.state || d.readonly || d.saving || !d.dirty) return;
    const text = d.state.value();
    d.saving = true;
    cx.spawn(async cx => {
      try {
        if (d.on) await remote.write(d.path, d.on, text, d.base, { sleepFn: (ms) => cx.sleep(ms) }); else await writeTextFile(d.path, text, d.base);
        d.base = text;
        d.loadedAt = Date.now();
        d.dirty = d.state.value() !== text;
        d.notice = null; d.disk = null; d.taken = null;
        if (d.on) d.info = null;
        previews.invalidateRemoteCaches(d.path, d.on);
        this.measure(d, cx);
        this.store();
      } catch (e) {
        // Refused: the file is not what was read. See what it is now, and ask.
        const disk = await remote.withDeadline(readTextFile(d.path, { on: d.on }), 12000, (ms) => cx.sleep(ms), "conflict read").catch(() => undefined);
        if (disk === null) { d.base = null; d.notice = "gone"; }
        else if (typeof disk === "string" && disk !== d.base) { d.notice = "changed"; d.disk = disk; }
        else notify({ title: `Couldn't save “${d.name}”`, body: String(e?.message ?? e), level: "error" });
      } finally {
        d.saving = false;
        if (!d.dirty && this.closing?.files.includes(d)) this.advanceClose(null, cx);
        cx.notify();
      }
    });
  }

  // Clean tabs close together. Ask about each remaining file before closing it. The files
  // are of one side.
  closeFiles(files, preferred, bulk, cx = null) {
    if (!files.length) return;
    const side = files[0].side, active = this.doc(side);
    this.closing = { side, files, bulk, back: files.includes(active) ? preferred : active };
    this.advanceClose(null, cx);
  }

  advanceClose(discard = null, cx = null) {
    const closing = this.closing;
    const gone = new Set(closing.files.filter(d => !d.saving && (!d.dirty || d === discard)));
    const was = this.fronts();
    this.drop(gone, closing.back);
    closing.files = closing.files.filter(d => !gone.has(d));
    if (closing.files.length) closing.side.active = closing.files[0].id;
    else this.closing = null;
    this.resettle(was, cx);
    this.store();
    if (gone.size && !this.docs.length && !this.closing) this.leave();
  }

  // What each side shows, to tell afterwards which of them shows another file (resettle()).
  fronts() {
    return new Map(this.sides.map(side => [side, this.doc(side)]));
  }

  // Takes the files in `gone` out of their strips, each with its page beside. A side whose
  // shown file went shows `back`, else the tab after it, else the one before.
  drop(gone, back = null) {
    for (const d of [...gone]) { const page = this.pageBeside(d); if (page) gone.add(page); }
    for (const side of this.sides) {
      const active = this.doc(side);
      if (!active || !gone.has(active)) continue;
      const mine = this.of(side), at = mine.indexOf(active);
      const next = (back?.side === side && !gone.has(back) ? back : null)
        ?? mine.slice(at + 1).find(d => !gone.has(d)) ?? mine.slice(0, at).reverse().find(d => !gone.has(d));
      side.active = next?.id ?? null;
    }
    this.docs = this.docs.filter(d => !gone.has(d));
    this.labels = null;
    if (this.closing && gone.has(this.closing.back)) this.closing.back = null;
    for (const d of gone) this.releaseDoc(d);
  }

  // A side left with no tab goes, and the other is the whole pane again.
  settle() {
    if (this.sides.length < 2) return;
    const empty = this.sides.find(side => !this.docs.some(d => d.side === side));
    if (!empty) return;
    this.sides = this.sides.filter(side => side !== empty);
    this.split = null;
    if (this.cur === empty) this.cur = this.sides[0];
    if (this.closing?.side === empty) this.closing = null;
    this.releaseSideHandles(empty);
  }

  // After tabs went or changed sides: an empty side goes, and a side that shows another file
  // than in `was` (fronts()) finds again, hydrates if hibernated, scrolls tab into view, and looks at it.
  resettle(was, cx = null) {
    this.settle();
    let moved = this.sides.length !== was.size;
    for (const side of this.sides) {
      const now = this.doc(side);
      if (now === was.get(side)) continue;
      moved = true;
      this.found(side);
      if (now) {
        now.lastActiveAt = ++this.lruSeq;
        if (cx && (now.hibernated || now.docNeedsUpgrade || (now.workspaceKind === "docview" && !now.dv))) {
          this.hydrateDoc(now, cx, { show: true });
        } else {
          now.needsLook = true;
        }
        this.scrollActiveTabIntoView(side);
      }
    }
    if (cx && moved) {
      this.enforceLruBudget(cx);
      this.scheduleEmbeddedWebViewSync(cx);
    }
    if (moved) this.focus();
  }

  // A second side: to the right of the first or below it (`dir`), or before it (`first`).
  // Whoever makes it puts a tab on it at once: a side with none goes (settle()).
  addSide(dir, first = false) {
    const side = this.newSide();
    if (first) this.sides.unshift(side); else this.sides.push(side);
    this.split = { dir: dir === "down" ? "down" : "right", ratio: 0.5 };
    return side;
  }

  // The tab `d` goes to the other side, which is made for it when there is none (`dir`, `first`:
  // addSide()), and is shown there, with the keyboard. A file is on one side at a time, so the
  // last tab of the only side stays where it is. Its page beside comes over to the side it left.
  send(d, dir, cx, first = false) {
    // A page beside stays beside its text: it has no other side to go to.
    if (d.of) return;
    const from = d.side;
    if (!this.other(from) && this.of(from).length < 2) {
      return void notify({ title: "Open another file first", body: "A file gets a side to itself next to another one.", level: "info" });
    }
    this.finishCsv(this.doc(from), cx);
    const to = this.other(from) ?? this.addSide(dir, first);
    this.finishCsv(this.doc(to), cx);
    if (this.closing?.files.includes(d) || this.closing?.back === d) this.closing = null;
    const was = this.fronts(), mine = this.of(from), at = mine.indexOf(d);
    if (from.active === d.id) from.active = (mine[at + 1] ?? mine[at - 1])?.id ?? null;
    d.side = to;
    d.temporary = false;
    this.docs.splice(this.docs.indexOf(d), 1);
    this.docs.push(d);
    if (d.pinned) this.place(d);
    to.active = d.id;
    // Its page beside was on that side: the two change places.
    const page = this.pageBeside(d);
    if (page) {
      page.side = from;
      this.docs.splice(this.docs.indexOf(page), 1);
      this.docs.push(page);
      from.active = page.id;
    }
    this.cur = to;
    this.resettle(was, cx);
    this.focus();
    this.store();
  }

  // `d` goes where its strip keeps it: a pinned tab after the other pinned ones of its side,
  // one not pinned before the others.
  place(d) {
    this.docs.splice(this.docs.indexOf(d), 1);
    const at = this.docs.findIndex(o => o.side === d.side && !o.pinned);
    this.docs.splice(at < 0 ? this.docs.length : at, 0, d);
  }

  // The two sides side by side, or one above the other.
  rotate() {
    if (!this.split) return;
    this.split.dir = this.split.dir === "right" ? "down" : "right";
    this.store();
  }

  // The tab of the other side that shows `d`'s rendered page while its text is edited here: it
  // has no file of its own (`of`), and goes with `d`. Markdown only.
  pageDoc(d, side) {
    return {
      id: pageOf(d.id), side, n: ++this.serial, of: d, path: d.path, on: d.on, name: d.name, kind: null, markdown: false,
      state: null, base: null, text: "", prev: "", dirty: false, readonly: null, preview: false, error: null,
      info: null, stats: null, media: null, mediaError: null, wrap: true, pinned: false, temporary: false,
      notice: null, disk: null, saving: false, looking: false, head: null, oid: null, diff: NO_MARKS,
    };
  }

  // Shows `d`'s rendered page on the other side, made for it when there is none, or closes
  // that page when it is open. The keyboard stays in the text.
  previewAside(d, cx) {
    if (d?.of) d = d.of;
    if (!d) return;
    const was = this.fronts(), page = this.pageBeside(d);
    if (page) this.drop(new Set([page]));
    else if (!d.markdown || !d.state) return;
    else {
      const to = this.other(d.side) ?? this.addSide("right");
      this.finishCsv(this.doc(to), cx);
      d.temporary = false;
      this.docs.push(this.pageDoc(d, to));
      this.labels = null;
      to.active = pageOf(d.id);
      this.refreshMarkdown(d, cx);
    }
    this.resettle(was, cx);
    this.store();
  }

  leave() {
    const here = panes().filter(p => p.tab === this.tab);
    const me = here.find(p => p.mod === MOD);
    if (me && here.length > 1) run("pane.close", { pane: me.pane });
  }

  releaseDoc(d) {
    const source = d.of ?? d;
    if (!d.of || !source.preview) this.clearMarkdown(source);
    d.state?.release();
    d.csvEdit?.state?.release?.();
    previews.discard(d.media?.dir);
    this.releaseDocViewSession(d);
    if (d.wvTabId) {
      const id = d.wvTabId;
      d.wvTabId = null;
      d.wvOpened = false;
      if (this.wvLastTabId === id) this.wvLastTabId = null;
      if (this.wvVisibleTabId === id) this.wvVisibleTabId = null;
      wvClose(id);
    }
  }

  cancelClose() {
    this.closing = null;
    this.focus();
  }

  // The tabs an action closes: `d`, or those of its side.
  closeTargets(action, d) {
    if (!d) return [];
    if (action === "close") return [d];
    const mine = this.of(d.side);
    if (action === "close-all") return mine.filter(o => !o.pinned);
    if (action === "close-others") return mine.filter(o => !o.pinned && o !== d);
    if (action === "close-right") return mine.slice(mine.indexOf(d) + 1).filter(o => !o.pinned);
    return [];
  }

  tabAction(action, d, cx) {
    if (action === "hibernate-bg") return this.hibernateAllBackground(cx);
    if (action === "close-hibernated") {
      const side = d?.side ?? this.cur;
      const targets = planTabManagerAction(this.of(side), { activeId: side.active, action: "close-hibernated" });
      if (targets.length) {
        this.closeFiles(targets, this.doc(side), true, cx);
        notify({ title: "Files 工作区", body: `已关闭 ${targets.length} 个已休眠的干净标签`, level: "info", timeout: 2200 });
      }
      return;
    }
    if (!d) return;
    if (action === "select") { this.show(d, cx); return; }
    // What it asks, it asks on the tab's side: the keyboard goes there.
    this.enter(d.side);
    if (action === "ask-agent") return this.askLines(d);
    if (action === "reveal-in-files") return this.revealInFiles(d);
    if (action === "reveal-in-finder") return this.revealInFinder(d);
    if (action === "copy-path") return this.copyDocPath(d, false, cx);
    if (action === "copy-rel-path") return this.copyDocPath(d, true, cx);
    if (action === "split-right" || action === "split-down") return this.send(d, action === "split-down" ? "down" : "right", cx);
    if (action === "preview-aside") return this.previewAside(d, cx);
    if (action === "toggle-pin") {
      if (d.of) return;
      d.temporary = false;
      d.pinned = !d.pinned;
      this.place(d);
      if (d.pinned && this.closing?.bulk && this.closing.files.includes(d)) {
        this.closing.files = this.closing.files.filter(o => o !== d);
        this.advanceClose(null, cx);
        return;
      }
      this.store();
      return;
    }
    this.finishCsv(this.doc(d.side), cx);
    this.closeFiles(this.closeTargets(action, d), action === "close-others" || action === "close-right" ? d : null, action !== "close", cx);
  }

  // Back from the preview to the text, at `range` when there is one: selected and in sight. The
  // editor is not drawn yet, so that waits a moment (it also has to be drawn to scroll).
  unpreview(d, range, cx) {
    if (!d?.preview) return;
    if (!this.pageBeside(d)) this.clearMarkdown(d);
    this.finishCsv(d, cx);
    d.preview = false; d.place = null;
    this.store();
    this.enter(d.side);
    this.focus();
    if (range) cx.timer.after(REFOCUS_SOON, cx => { if (this.docs.includes(d) && this.shown(d) && !d.preview && d.state) this.bring(d, range, cx); });
  }

  // Where finding goes on from: the text's selection, or in the preview the place there (the
  // reader's last selection, or the match the find bar is at). The preview doesn't move the
  // text's selection: going back to the text goes to that place (command("preview")).
  cursor(d) {
    return d.preview && d.place ? d.place : d.state.selected_range();
  }

  // The current match `m` becomes where the reader is.
  at(d, m) {
    if (d.preview) d.place = { start: m.start, end: m.end };
    else d.state.set_selected_range(m);
  }

  // Finds the query again in the file `side` shows. `reveal`: go to the first match from the cursor on.
  search(reveal, side = this.cur) {
    const f = side.find, d = this.doc(side);
    const r = d?.state ? edit.find(d.text, side.query.value(), f) : { matches: [] };
    f.matches = r.matches; f.error = r.error ?? null;
    const sel = d?.state ? this.cursor(d) : { start: 0, end: 0 };
    f.at = f.matches.findIndex(m => same(m, sel));
    if (reveal && f.matches.length && d) {
      const from = f.at >= 0 ? f.at : f.matches.findIndex(m => m.start >= sel.start);
      f.at = from < 0 ? 0 : from;
      this.at(d, f.matches[f.at]);
    }
    this.indexPreviewMatches(d);
  }

  indexPreviewMatches(d) {
    if (!d || !this.shown(d)) return;
    const f = d.side.find;
    f.highlights = null;
    if (!f.open || !f.matches.length || (!d.preview && !this.pageBeside(d))) return;
    const preview = d.markdownPreview?.source === d.text ? d.markdownPreview : null;
    const length = (preview?.links?.text ?? d.text).length;
    const blocks = preview?.blocks ?? [{ type: "text", start: 0, end: length }];
    f.highlights = edit.previewHighlights(blocks, f.matches, f.at, LIT_MOST, preview?.links);
  }

  // Another file is shown on `side`: its find bar's matches are of it.
  found(side = this.cur) {
    if (side.find.open) this.search(false, side);
  }

  // To the next match (`by` 1) or the one before (-1), from the cursor, going round. In the
  // preview the match is lit, and the page stays where it is: it can't be scrolled to it.
  step(by, side = this.cur) {
    const f = side.find, d = this.doc(side), n = f.matches.length;
    if (!d?.state || !n) return;
    const sel = this.cursor(d);
    let at = f.matches.findIndex(m => same(m, sel));
    if (at >= 0) at = (at + by + n) % n;
    else if (by > 0) { at = f.matches.findIndex(m => m.start >= sel.start); if (at < 0) at = 0; }
    else { at = n - 1; while (at > 0 && f.matches[at].end > sel.start) at--; if (f.matches[at].end > sel.start) at = n - 1; }
    f.at = at;
    this.at(d, f.matches[at]);
    this.indexPreviewMatches(d);
  }

  // The keyboard goes to the text, with the current match selected: there it shows. From the
  // preview too, which can't be scrolled to it.
  goTo(cx, side = this.cur) {
    const f = side.find, d = this.doc(side);
    if (!d?.state) return;
    const m = f.at >= 0 ? f.matches[f.at] : null;
    if (d.preview) return this.unpreview(d, m, cx);
    if (m) d.state.set_selected_range(m);
    d.state.focus();
  }

  // Replaces the match selected and goes to the next; with none selected, only goes to one.
  replaceOne(side = this.cur) {
    const f = side.find, d = this.editable(side);
    if (!d || !f.matches.length) return;
    const sel = d.state.selected_range(), m = f.matches.find(m => same(m, sel));
    if (!m) return this.step(1, side);
    const insert = edit.replacement(d.text.slice(m.start, m.end), side.query.value(), f, side.to.value());
    const at = m.start + insert.length;
    this.apply(d, { range: m, insert, select: { start: at, end: at } });
    this.search(false, side);
    this.step(1, side);
  }

  replaceAll(side = this.cur) {
    const d = this.editable(side);
    if (!d) return;
    const r = edit.replaceAll(d.text, side.query.value(), side.find, side.to.value());
    if (!r.count) return;
    const at = Math.min(d.state.selected_range().start, r.text.length);
    this.apply(d, { range: { start: 0, end: d.text.length }, insert: r.text, select: { start: at, end: at } });
    this.search(false, side);
    notify({ title: `Replaced ${r.count} ${r.count === 1 ? "match" : "matches"}`, body: `in ${d.name}` });
  }

  openFind(replacing, side = this.cur) {
    const f = side.find, d = this.doc(side);
    f.open = true;
    if (replacing && !d?.preview) f.replacing = true;
    // What is selected, on one line, is what is looked for: in the preview, what its selection says.
    const sel = d?.state && !d.preview ? d.state.selected_range() : null;
    const picked = d?.preview ? d.picked ?? "" : sel && sel.end > sel.start ? d.text.slice(sel.start, sel.end) : "";
    if (picked && !picked.includes("\n")) side.query.set_value(picked);
    side.query.set_selected_range({ start: 0, end: side.query.value().length });
    side.query.focus();
    this.search(false, side);
  }

  closeFind(side = this.cur) {
    side.find.open = false;
    side.find.replacing = false;
    this.enter(side);
    this.focus();
  }

  copyDocPath(d, relative, cx) {
    if (!d?.path) return;
    if (!relative) {
      cx.write_to_clipboard(d.path);
      notify({ title: "已复制绝对路径", body: d.path, level: "info", timeout: 2000 });
      return;
    }
    const sp = spaces().find(s => s.active);
    const tabIds = new Set((sp?.tabs ?? []).map(t => t.id));
    const roots = [
      sp?.folder,
      focused()?.cwd,
      ...panes().filter(p => p.terminal && p.cwd && tabIds.has(p.tab)).map(p => p.cwd),
    ].filter(Boolean);
    const { relative: rel } = edit.relativeToRoots(d.path, roots);
    if (rel !== null && rel !== "") {
      cx.write_to_clipboard(rel);
      notify({ title: "已复制相对路径", body: rel, level: "info", timeout: 2000 });
    } else {
      cx.write_to_clipboard(d.path);
      notify({ title: "不在当前项目目录，已复制绝对路径", body: d.path, level: "info", timeout: 2200 });
    }
  }

  revealInFiles(d) {
    if (!d?.path) return;
    const root = layout();
    const findById = (node, id) => {
      if (!node || typeof node !== "object") return null;
      if (node.id === id) return node;
      for (const child of node.children ?? []) {
        const hit = findById(child, id);
        if (hit) return hit;
      }
      return null;
    };
    const widePanel = findById(root, "wide-files-panel");
    setShared("file-explorer.reveal", { tab: this.tab || focused()?.tab || null, path: d.path, on: d.on ?? null, at: Date.now() });
    if (widePanel && !widePanel.hidden) {
      run("layout.select", { stack: "wide-files-body", child: "wide-files" });
      return;
    }
    const find = (node) => {
      if (node?.content?.mod === "file-explorer" && !node?.content?.props?.wideDock) return [node];
      for (const child of node?.children ?? []) {
        const path = find(child);
        if (path) return [node, ...path];
      }
    };
    const path = find(root);
    if (!path) return notify({ title: "This layout has no File Explorer panel" });
    for (let i = 0; i < path.length; i++) {
      const node = path[i];
      if (node.type === "stack") run("layout.select", { stack: node.id, child: path[i + 1].id });
      if (node.hidden) run("layout.show", { id: node.id });
    }
  }

  revealInFinder(d) {
    if (!d?.path) return;
    if (d.on) {
      notify({ title: revealInFinderLabel(app()?.platform), body: "远程 SSH 文件请使用「在 Files 中定位」", level: "info", timeout: 2400 });
      return;
    }
    const cmd = resolveRevealInFinderCommand(d.path, app()?.platform || "macos");
    if (!cmd) return;
    exec(cmd.command, cmd.args, { timeout: 5000 }).then((r) => {
      if (r.code !== 0) notify({ title: `${revealInFinderLabel(app()?.platform)} 失败`, body: r.stderr?.trim() || `exit ${r.code}`, level: "error" });
    }, (e) => notify({ title: `${revealInFinderLabel(app()?.platform)} 失败`, body: String(e?.message ?? e), level: "error" }));
  }

  // A key command (keys.json), or a button here.
  command(name, cx) {
    const side = this.cur, d = this.doc(), f = side.find;
    if (name === "close" && !d) return void run("tabs-names.close-tab");
    if (name === "focus") return this.focus();
    if (name === "split-right" || name === "split-down") return d ? this.tabAction(name, d, cx) : undefined;
    if (name === "preview-aside") return this.previewAside(d, cx);
    if (name === "rotate") return this.rotate();
    if (name === "other-side") {
      if (this.other()) { this.cur = this.other(); this.focus(); this.store(); }
      return;
    }
    if (name === "reveal" || name === "reveal-in-files") return this.revealInFiles(d);
    if (name === "reveal-in-finder") return this.revealInFinder(d);
    if (name === "copy-path") return this.copyDocPath(d, false, cx);
    if (name === "copy-rel-path") return this.copyDocPath(d, true, cx);
    if (name === "open-external" && d?.path) return this.openExternalFile(d, cx);
    if (name === "save") return this.save(d, cx);
    // The page's own find bar, in the web view.
    if (name === "find" && d?.workspaceKind === "native-html" && !d.wvSourceMode && d.wvTabId) {
      return cx.spawn(async (cx) => { await wvAction(d.wvTabId, "find", (ms) => cx.sleep(ms)).catch((e) => notify({ title: "查找没有打开", body: String(e?.message ?? e), level: "warning" })); });
    }
    if ((name === "find" || name === "replace") && d?.state) {
      if (d.preview && !d.markdown) this.unpreview(d, null, cx);
      return this.openFind(name === "replace");
    }
    if (name === "open-browser" && d?.kind === "html") {
      const { path, on } = d;
      return cx.spawn(async cx => {
        try { cx.open_url(await previews.openBrowser(path, on, (ms) => cx.sleep(ms))); }
        catch (e) { notify({ title: "Couldn't open the HTML file", body: String(e.message ?? e), level: "error" }); }
      });
    }
    if (name === "open-live-tab" && d?.kind === "html" && !d.on) {
      const { path } = d, sp = spaces().find(s => s.active);
      if (sp?.machine) return;
      const tabName = path.split("/").filter(Boolean).pop() || path;
      cx.spawn(async () => {
        await openBuiltinWebOrHtml({
          kind: "html", target: path, name: tabName, space: sp,
          key: `${sp?.id ?? ""}\nhtml-browser\n${path}`,
          exec, run, setShared, shared, appHome: appHome(), platform: app()?.platform ?? "macos",
        });
      });
      return;
    }
    if (name === "open-link" && d?.state && !d.preview) {
      const url = edit.urlAt(d.text, d.state.selected_range());
      if (url) this.openLinkTarget(url, d, cx);
      else notify({ title: "No link at the cursor", level: "info" });
      return;
    }
    if (name === "refresh-preview" && d) {
      if (d.dv) d.dv.checkAt = 0;
      return d.workspaceKind === "docview" ? this.checkDocView(d, cx) : this.refreshPreview(d, cx, true);
    }
    if (name === "page-next" || name === "page-prev") return this.previewPage(d, name === "page-next" ? 1 : -1, cx);
    if (name === "ask-agent" && d?.dv?.preview?.state === "ready") return this.docViewAct(d, "agent", cx);
    if (name === "ask-agent") {
      if (d?.state && (!d.preview || d.markdown)) return this.askLines(d);
      return notify({ title: "没有可以发的内容", body: "先切到文件的文本视图，或等文档预览显示出来", level: "warning" });
    }
    if (name === "find-next") return this.step(1);
    if (name === "find-prev") return this.step(-1);
    if (name === "escape") {
      if (this.mermaidLightbox) this.mermaidLightbox = null;
      else if (this.drag?.moving) this.drag = null;
      else if (d?.csvEdit) this.finishCsv(d, cx, true);
      else if (this.closing) this.cancelClose();
      else if (f.open) this.closeFind();
      return;
    }
    if (name === "toggle-pin" || Object.hasOwn(TAB_ACTIONS, name)) return this.tabAction(name, d, cx);
    if (name === "next-change") return this.change(1, null, cx);
    if (name === "prev-change") return this.change(-1, null, cx);
    if (name === "search-project") {
      // What is selected, on one line, is what is looked for: as in the find bar.
      const sel = d?.state && !d.preview ? d.state.selected_range() : null;
      const picked = sel && sel.end > sel.start ? d.text.slice(sel.start, sel.end) : "";
      setShared(ASK, { ...(picked && !picked.includes("\n") ? { query: picked } : {}), at: Date.now() });
      return void run(`${SEARCH}.toggle`);
    }
    if (name === "preview") {
      if (!d?.kind || !d.state) return;
      // Back to the text where the reader was in the page: what they selected last there.
      if (d.preview) return this.unpreview(d, d.place, cx);
      d.preview = true; d.place = null; d.picked = "";
      f.replacing = false;
      if (!d.markdown) f.open = false;
      this.refreshPreview(d, cx, false);
      this.store();
      return this.focus();
    }
    if (name === "wrap") {
      if (!d?.state) return;
      d.wrap = !d.wrap;
      d.state.set_soft_wrap(d.wrap);
      this.store();
      return this.focus();
    }
    // The rest changes the text: not while a find field has the keyboard.
    const e = this.editable();
    if (!e || f.focused) return;
    const text = e.text, sel = e.state.selected_range();
    const r = name === "bold" ? edit.wrap(text, sel, "**") : name === "italic" ? edit.wrap(text, sel, "_")
      : name === "code" ? edit.wrap(text, sel, "`") : name === "strike" ? edit.wrap(text, sel, "~~")
      : name === "link" ? edit.link(text, sel)
      : name === "bullets" ? edit.list(text, sel, "bullet") : name === "numbers" ? edit.list(text, sel, "number") : name === "tasks" ? edit.list(text, sel, "task")
      : name === "comment" ? edit.comment(text, sel, edit.commentOf(e.name))
      : name === "line-up" ? edit.move(text, sel, -1) : name === "line-down" ? edit.move(text, sel, 1)
      : name === "duplicate" ? edit.duplicate(text, sel)
      : name === "next-same" ? edit.nextSame(text, sel) : null;
    this.apply(e, r);
  }

  // What the Files panel left in shared state, for this tab's editor.
  requests(cx) {
    if (shared(TAB_ACTION)?.editor === this.editor && !this._tabActionScheduled) {
      this._tabActionScheduled = true;
      cx.spawn(async cx => {
        await step(cx);
        this._tabActionScheduled = false;
        const action = shared(TAB_ACTION);
        if (action?.editor !== this.editor) return;
        setShared(TAB_ACTION, null);
        this.tabAction(action.name, this.docs.find(d => d.n === action.tab), cx);
        cx.notify();
      });
    }
    const o = shared(OPEN);
    if (o && (o.tab === this.tab || (this.spaceId && o.space === this.spaceId)) && o.at !== this.seen.open && typeof o.path === "string") {
      this.seen.open = o.at;
      cx.spawn(async cx => {
        await step(cx);
        if (shared(OPEN)?.at === o.at) setShared(OPEN, null);
        if (Date.now() - o.at < FRESH) {
          this.load({
            path: o.path, on: o.on ?? null, select: o.select ?? null,
            temporary: o.temporary === true, aside: o.aside === true, forceEditor: Boolean(o.forceEditor),
          }, cx);
        }
        cx.notify();
      });
    }
    const q = shared(OPEN_QUEUE);
    if (Array.isArray(q) && q.length > 0 && this.spaceId && !this._drainingQueue) {
      const mine = q.filter(item => item && item.space === this.spaceId && typeof item.path === "string");
      if (mine.length > 0) {
        this._drainingQueue = true;
        cx.spawn(async cx => {
          try {
            await step(cx);
            const curQ = shared(OPEN_QUEUE);
            if (!Array.isArray(curQ)) return;
            const take = [];
            const rest = [];
            const now = Date.now();
            for (const item of curQ) {
              if (item && item.space === this.spaceId && typeof item.path === "string" && now - (item.at || 0) < FRESH) take.push(item);
              else if (item && now - (item.at || 0) < FRESH) rest.push(item);
            }
            setShared(OPEN_QUEUE, rest.length ? rest : null);
            for (let i = 0; i < take.length; i++) {
              const item = take[i];
              const isLast = i === take.length - 1;
              this.load({
                path: item.path, on: item.on ?? null, select: item.select ?? null,
                forceEditor: Boolean(item.forceEditor),
                lazyRestore: !isLast,
              }, cx, isLast);
            }
            cx.notify();
          } finally {
            this._drainingQueue = false;
          }
        });
      }
    }
    const m = shared(MOVED);
    if (m && m.at > this.seen.moved && typeof m.from === "string" && typeof m.to === "string") {
      this.seen.moved = m.at;
      let any = false;
      for (const d of this.docs) {
        if (d.of || (d.on ?? null) !== (m.on ?? null) || !(d.path === m.from || d.path.startsWith(m.from + "/"))) continue;
        const was = d.id;
        this.labels = null;
        d.path = m.to + d.path.slice(m.from.length); d.name = base(d.path); d.id = idOf(d.path, d.on);
        const kind = previews.format(d.path);
        if (previews.binary(kind) === previews.binary(d.kind)) {
          if (d.csvEdit && kind !== d.kind) {
            const editing = d.csvEdit;
            cx.spawn(async cx => {
              await step(cx);
              if (this.docs.includes(d) && d.csvEdit === editing) this.finishCsv(d, cx);
              cx.notify();
            });
          }
          if (d.markdownPreview && kind !== "markdown") this.clearMarkdown(d, cx);
          d.kind = kind; d.markdown = kind === "markdown";
          if (!kind) d.preview = false;
        }
        d.needsLook = true;
        if (d.side.active === was) d.side.active = d.id;
        if (d.notice === "gone") d.notice = null;
        // Under its new name git may have another file, or none.
        d.head = d.oid = null; d.headAt = 0; this.mark(d);
        // Its page beside is named after it.
        const page = this.pageBeside(d);
        if (page) {
          if (page.side.active === page.id) page.side.active = pageOf(d.id);
          page.id = pageOf(d.id); page.path = d.path; page.name = d.name;
        }
        any = true;
      }
      if (any) cx.spawn(async () => this.store());
    }
  }

  // Leaves the file shown in shared state, where the Files panel reads it. Only when it is
  // another one than the last told: setting shared state draws every mod again, this one too.
  tell(cx) {
    this.tellUnsaved(cx);
    const now = this.doc()?.id ?? "";
    if (!this.tab || now === this.told) return;
    this.told = now;
    cx.spawn(async cx => { const d = this.doc(); this.told = d?.id ?? ""; this.say(d); await step(cx); this.name(d); });
  }

  // The pane is named after the file it shows (its header says so), and TITLE with none: a mod
  // pane's own title is its folder's name. A name someone gave it is left alone: one that is
  // none of TITLE, the last this copy gave and an open file's. Herdr keeps the name with the tab,
  // so after a restart it is one of those.
  name(d) {
    const me = panes().find(p => p.mod === MOD && p.tab === this.tab);
    if (!me) return;
    const want = d?.name ?? TITLE, has = me.name ?? "";
    const ours = !has || has === TITLE || has === this.named || this.docs.some(o => o.name === has);
    if (!ours) return;
    this.named = want;
    if (has !== want) run("pane.rename", { pane: me.pane, name: want });
  }

  say(d) {
    const all = { ...shared(SHOWN) };
    if (d) all[this.tab] = { path: d.path, on: d.on }; else delete all[this.tab];
    setShared(SHOWN, all);
  }

  unsavedFiles() {
    const all = this.docs.filter(d => d.dirty || d.csvEdit?.changed);
    const comesBack = this.isFilesTab && this.initWorkspace === this.spaceId;
    return all.length ? { count: all.length, lost: comesBack ? all.filter(d => d.unkept).length : all.length } : null;
  }

  // Held against what is told, not against the last told: that also corrects what a Herdr that crashed left there.
  tellUnsaved(cx) {
    const now = this.unsavedFiles(), told = shared(UNSAVED)?.[this.tab];
    if (!this.tab || this.tellingUnsaved || (now?.count === told?.count && now?.lost === told?.lost)) return;
    this.tellingUnsaved = true;
    cx.spawn(async cx => {
      await step(cx);
      this.tellingUnsaved = false;
      if (!this.disposed) this.sayUnsaved(this.unsavedFiles());
    });
  }

  sayUnsaved(now) {
    const { [this.tab]: was, ...others } = shared(UNSAVED) ?? {};
    if (was || now) setShared(UNSAVED, now ? { ...others, [this.tab]: now } : others);
  }

  scrollActiveTabIntoView(side = this.cur) {
    if (!side?.tabsScroll || !side.active) return;
    const idx = this.of(side).findIndex(d => d.id === side.active);
    if (idx >= 0) side.tabsScroll.scroll_to_item(idx);
  }

  stepTabStrip(side, dir, cx, stepItems = 3) {
    const mine = this.of(side);
    if (!mine.length || !side?.tabsScroll) return;
    const activeIndex = Math.max(0, mine.findIndex(d => d.id === side.active));
    const off = side.tabsScroll.offset?.() ?? { x: 0 };
    const vp = side.tabsScroll.viewport_size?.() ?? { width: 0 };
    const cs = side.tabsScroll.content_size?.() ?? { width: 0 };
    const target = computeTabStripScrollTarget({
      count: mine.length,
      activeIndex,
      offsetX: off.x,
      viewportW: vp.width,
      contentW: cs.width,
      dir,
      stepItems,
    });
    if (target >= 0) {
      side.tabsScroll.scroll_to_item(target);
      cx?.notify?.();
    }
  }

  scrollTabStrip(side, e, cx) {
    const dx = Number(e?.delta?.x) || 0, dy = Number(e?.delta?.y) || 0;
    // Preserve native 120 FPS GPUI horizontal trackpad scrolling; only translate pure vertical mouse-wheel
    if (Math.abs(dx) >= Math.abs(dy) || Math.abs(dy) < 0.5) return;
    const now = Date.now();
    if (now - (side._tabWheelAt ?? 0) < 40) return;
    side._tabWheelAt = now;
    this.stepTabStrip(side, dy < 0 ? 1 : -1, cx, 2);
  }

  // Shows the open file `o`: a tab of the strip clicked, or a mouse's back or forward button.
  show(o, cx) {
    const side = o.side;
    const prev = this.doc(side);
    if (prev && prev !== o) {
      this.finishCsv(prev, cx);
      // Cancel unfinished background DocView upgrade when switching away so stale /open fetches
      // do not saturate Herdr's host task limit; switching back seamlessly resumes exact rendering.
      if (prev.workspaceKind === "docview" && prev.dv && (prev.docview?.state === "loading" || (prev.docview?.fast && prev.docview?.upgrading && !prev.dv.exactBackup))) {
        prev.dv.token++;
        prev.dv.upgradingInFlight = false;
        prev.docNeedsUpgrade = true;
      }
    }
    side.active = o.id;
    o.lastActiveAt = ++this.lruSeq;
    this.enter(side);
    this.scrollActiveTabIntoView(side);
    const stuckDvUpgrade = Boolean(o.workspaceKind === "docview" && o.dv && o.docview?.fast && !o.dv.exactBackup && !o.dv.upgradingInFlight);
    if (o.hibernated || o.docNeedsUpgrade || stuckDvUpgrade || (o.workspaceKind === "docview" && (!o.dv || (o.docview?.state === "loading" && !o.dv.upgradingInFlight)))) {
      this.hydrateDoc(o, cx, { show: true });
    }
    this.found(side);
    this.focus();
    if (o.workspaceKind === "text") { this.look(o, cx); this.head(o, cx); }
    this.enforceLruBudget(cx);
    this.scheduleEmbeddedWebViewSync(cx);
    this.stash(cx);
  }

  // The tab of `side` before (`by` -1) or after (1) the one shown, not going round.
  cycle(by, cx, side = this.cur) {
    const mine = this.of(side), at = mine.findIndex(d => d.id === side.active), o = mine[at + by];
    if (at >= 0 && o) this.show(o, cx);
  }

  // The tab's menu: what closes, the pin, and the other side. With one side a tab can make a
  // second one (not the only tab: send()); with two it goes across.
  openTabMenu(d) {
    const items = Object.entries(TAB_ACTIONS).map(([name, label]) => [name, label, this.closeTargets(name, d).length > 0]);
    items.splice(1, 0,
      ["toggle-pin", d.pinned ? "Unpin" : "Pin", !d.of],
      ["reveal-in-files", "在 Files 中定位", Boolean(d?.path)],
      ["reveal-in-finder", revealInFinderLabel(app()?.platform), Boolean(d?.path && !d?.on)],
      ["copy-path", "复制绝对路径", Boolean(d?.path)],
      ["copy-rel-path", "复制相对路径", Boolean(d?.path)],
    );
    if (this.split) items.push(["split-right", "Move to Other Side", !d.of]);
    else {
      const can = this.of(d.side).length > 1;
      items.push(["split-right", "Split Right", can], ["split-down", "Split Down", can]);
    }
    const src = d.of ?? d;
    if (this.pageBeside(src)) items.push(["preview-aside", "Close Preview to the Side", true]);
    else if (src.markdown && src.state) items.push(["preview-aside", "Preview to the Side", true]);
    openOverlay({ mod: MOD, kind: "popup", width: 208, height: items.length * 28 + 14,
      props: { tabMenu: { editor: this.editor, tab: d.n, items } } });
  }

  // A right click in the text.
  openTextMenu(d) {
    openOverlay({ mod: MOD, kind: "popup", width: 208, height: 42, props: { tabMenu: { editor: this.editor, tab: d.n, items: [["ask-agent", "发给 Agent", true]] } } });
  }

  renderTabMenu() {
    const t = theme();
    const { editor, tab } = this.menu;
    const items = this.menu.items;
    const available = name => items.some(item => item[0] === name && item[2]);
    const choose = name => {
      if (!available(name)) return;
      closeOverlay(props().overlay);
      setShared(TAB_ACTION, { editor, tab, name });
    };
    return v_flex().id("fe-tab-menu").w_full().p(6).bg(t.popover).text_size(13).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "enter") choose(items[this.menuAt][0]);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else if (e.key === "up" || e.key === "down") {
          const by = e.key === "up" ? -1 : 1;
          for (let tries = 0; tries < items.length; tries++) {
            this.menuAt = (this.menuAt + by + items.length) % items.length;
            if (available(items[this.menuAt][0])) break;
          }
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .children(items.map(([name, label], i) => h_flex().id(`fe-menu-${name}`).h(28).px(8).items_center().rounded(6)
        .text_color(available(name) ? t.foreground : t.dim)
        .when(i === this.menuAt, el => el.bg(t.selected))
        .when(available(name), el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click(() => choose(name)))
        .child(label)));
  }

  button(t, id, label, tip, action, o = {}) {
    return h_flex().id(id).h(24).min_w(24).px(8).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .text_size(12).text_color(o.on ? t.foreground : t.muted)
      .when(Boolean(o.on), el => el.bg(t.selected))
      .when(Boolean(o.bold), el => el.font_semibold())
      .when(Boolean(o.italic), el => el.italic())
      .when(Boolean(o.off), el => el.opacity(0.4))
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => { if (o.off) return; action(cx); if (!o.noNotify) cx.notify(); })
      .child(label);
  }

  openTabListMenu(side) {
    const mine = this.of(side);
    if (!mine.length) return;
    const labels = this.labels ??= edit.tabLabels(this.docs.filter(o => !o.of));
    const activeDoc = this.doc(side) ?? mine[0];
    const items = mine.map(o => {
      const src = o.of ?? o;
      return {
        tab: o.n,
        label: labels.get(src.id) ?? src.name,
        path: o.on ? `${o.on}: ${o.path}` : o.path,
        active: o.id === side.active,
        dirty: Boolean(o.dirty || o.csvEdit?.changed),
        pinned: Boolean(o.pinned),
        hibernated: Boolean(o.hibernated),
        badge: o.of ? "MD" : o.workspaceKind === "docview" ? "DOC" : o.workspaceKind === "native-html" ? "WEB" : null,
      };
    });
    const hibernatedClosable = planTabManagerAction(mine, { activeId: side.active, action: "close-hibernated" }).length;
    const height = Math.min(440, Math.max(112, items.length * 30 + 68));
    openOverlay({
      mod: MOD, kind: "popup", width: 320, height,
      props: {
        tabList: {
          editor: this.editor,
          activeTab: activeDoc?.n ?? null,
          hibernatedClosable,
          items,
        },
      },
    });
  }

  renderTabListMenu() {
    const t = theme();
    const { editor, activeTab, hibernatedClosable, items } = this.tabList;
    const send = (name, tab = activeTab) => {
      closeOverlay(props().overlay);
      setShared(TAB_ACTION, { editor, tab, name });
    };
    const footerBtn = (id, label, on, fn) => h_flex().id(id).h(24).px(8).flex_none().items_center().rounded(6)
      .text_size(11).text_color(on ? t.muted : t.dim).opacity(on ? 1 : 0.45)
      .when(on, el => el.cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).on_click(() => fn()))
      .child(label);
    return v_flex().id("fe-tab-list").size_full().p(6).gap(4).bg(t.popover).text_size(13).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") closeOverlay(props().overlay);
        else if (e.key === "enter" && items[this.tabListAt]) send("select", items[this.tabListAt].tab);
        else if ((e.key === "up" || e.key === "down") && items.length) {
          this.tabListAt = (this.tabListAt + (e.key === "up" ? -1 : 1) + items.length) % items.length;
          this.tabListScroll?.scroll_to_item?.(this.tabListAt);
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .child(h_flex().h(24).px(6).flex_none().items_center().justify_between().text_size(11).text_color(t.dim)
        .child(`全部打开标签 (${items.length})`)
        .child("↑↓ 选择 · Enter 跳转"))
      .child(div().relative().flex_1().min_h(0).w_full()
        .child(v_flex().id("fe-tablist-scroll").size_full().gap(2).pr(6).overflow_y_scroll().track_scroll(this.tabListScroll)
          .children(items.map((item, i) => h_flex().id(`fe-tl-${item.tab}`).h(28).px(8).gap(6).flex_none().items_center().rounded(6).cursor_pointer()
            .text_color(item.active ? t.foreground : item.hibernated ? t.dim : t.muted)
            .when(i === this.tabListAt || item.active, el => el.bg(i === this.tabListAt ? t.selected : t.hover))
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip(item.path)
            .on_click(() => send("select", item.tab))
            .when(item.pinned, el => el.child(svg("mods/workspace-chrome/pin.svg").size(11).flex_none().text_color(t.accent)))
            .when(Boolean(item.badge), el => el.child(div().flex_none().px(4).h(16).flex().items_center().rounded(4)
              .bg(tint(item.badge === "WEB" ? t.ansi4 : t.accent, "1c")).text_size(10).font_semibold()
              .text_color(item.badge === "WEB" ? t.ansi4 : t.accent).child(item.badge)))
            .child(div().flex_1().min_w(0).truncate().child(item.label))
            .when(item.hibernated, el => el.child(div().flex_none().text_size(10).text_color(t.dim).child("休眠")))
            .child(h_flex().id(`fe-tl-x-${item.tab}`).size(18).flex_none().items_center().justify_center().rounded(4)
              .text_size(item.dirty ? 9 : 12).text_color(item.dirty ? t.foreground : t.dim)
              .hover(s => s.bg(t.raised).text_color(t.foreground))
              .on_click((_e, cx) => { cx.stop_propagation(); send("close", item.tab); })
              .child(item.dirty ? "●" : "×")))))
        .child(scrollLane("fe-tablist-scroll")))
      .child(h_flex().h(28).flex_none().pt(4).gap(4).items_center().border_t(1).border_color(t.border)
        .child(footerBtn("fe-tl-hib", "释放后台", items.some(x => !x.active && !x.hibernated && !x.dirty), () => send("hibernate-bg")))
        .child(footerBtn("fe-tl-clhib", `关休眠(${hibernatedClosable})`, hibernatedClosable > 0, () => send("close-hibernated")))
        .child(div().flex_1())
        .child(footerBtn("fe-tl-others", "关其他", items.length > 1, () => send("close-others")))
        .child(footerBtn("fe-tl-all", "关全部", items.some(x => !x.pinned), () => send("close-all"))));
  }

  // A side's full-width horizontal scrollable tab strip with pinned ‹ / › / tab-manager controls.
  // File action buttons live in the dedicated `fe-acts-${k}` toolbar row below (zero CLS, 100% tab width).
  strip(t, side) {
    const labels = this.labels ??= edit.tabLabels(this.docs.filter(o => !o.of));
    const k = side.k, here = side === this.cur;
    const mine = this.of(side);
    const wideTreeOpen = Boolean(this.spaceId && shared(WIDE_TREE_KEY)?.[this.spaceId]);
    const showTreeToggle = side === this.sides[0] && !wideTreeOpen;
    // Hoist keys() shortcut lookup ONCE per strip (eliminates O(N) Rust IPC storm on high tab counts!)
    const closeTip = hint("Close", "close");
    const dirtyCloseTip = hint("Unsaved · close", "close");
    const maxTabW = tabChipMaxWidth(mine.length);
    const tabsId = `fe-tabs-${k}`;
    const navBtn = (id, label, tip, fn) => h_flex().id(id).h(24).min_w(22).px(6).flex_none().items_center().justify_center()
      .rounded(6).cursor_pointer().text_size(12).text_color(t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); })
      .child(label);
    return h_flex().id(`fe-strip-${k}`).w_full().min_w(0).h(STRIP).flex_none().pl(6).pr(6).gap(2).items_center().border_b(1).border_color(t.border).bg(t.background)
      .on_click(() => { this.enter(side); this.focus(); })
      .when(showTreeToggle, el => el.child(h_flex().id(`fe-tree-expand-${k}`).h(24).px(6).mr(2).flex_none().items_center().rounded(6).cursor_pointer()
        .text_size(11).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
        .tooltip("展开左侧宽屏目录树（宽屏工作台）")
        .on_click((_e, cx) => { cx.stop_propagation(); run("tabs-names.open-files-wide"); })
        .child("◧")))
      .child(div().relative().flex_1().min_w(0).h_full()
        .child(h_flex().id(tabsId).size_full().gap(2).pr(4).items_center().justify_start()
          .overflow_x_scroll().track_scroll(side.tabsScroll)
          .on_scroll_wheel((e, cx) => this.scrollTabStrip(side, e, cx))
          .children(mine.map(o => {
            const on = o.id === side.active;
            const dirty = o.dirty || o.csvEdit?.changed;
            const src = o.of ?? o, label = labels.get(src.id) ?? src.name, where = o.on ? `${o.on}: ${o.path}` : o.path;
            const badge = o.workspaceKind === "docview" ? "DOC" : o.workspaceKind === "native-html" ? "WEB" : null;
            return h_flex().id(`fe-tab-${o.n}`).h(28).flex_none().max_w(maxTabW).pl(8).pr(4).gap(6).items_center().rounded(8).cursor_pointer()
              .text_size(13).text_color(on && here ? t.foreground : (o.hibernated ? t.dim : t.muted))
              .when(on, el => el.bg(here ? t.selected : t.hover))
              .when(!on, el => el.hover(s => s.bg(t.hover)))
              .when(Boolean(this.drag?.moving && this.drag.doc === o), el => el.opacity(0.45))
              .tooltip(o.of ? `The rendered page of ${where}` : `${o.pinned ? "Pinned · " : ""}${o.hibernated ? "已休眠释放内存（点击秒恢复）· " : ""}${where}`)
              .on_mouse_down("left", e => { this.drag = { doc: o, x: e.position.x, y: e.position.y, moving: false, zone: null, at: null }; })
              .on_click((e, cx) => { if (e.click_count === 2) o.temporary = false; this.show(o, cx); cx.notify(); })
              .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openTabMenu(o); })
              .when(o.pinned, el => el.child(svg("mods/workspace-chrome/pin.svg").size(12).flex_none().text_color(t.accent)))
              .when(Boolean(o.of), el => el.child(div().flex_none().text_color(t.dim).child("Preview")))
              .when(Boolean(badge && !o.of), el => el.child(div().flex_none().px(4).h(16).flex().items_center().rounded(4).bg(tint(badge === "WEB" ? t.ansi4 : t.accent, "1c")).text_size(10).font_semibold().text_color(badge === "WEB" ? t.ansi4 : t.accent).child(badge)))
              .child(div().min_w(0).truncate().when(o.temporary, el => el.font_family("Geist Mono").italic()).child(label))
              .child(h_flex().id(`fe-shut-${o.n}`).size(18).flex_none().items_center().justify_center().rounded(6)
                .text_size(dirty ? 9 : 13).text_color(dirty ? t.foreground : t.dim)
                .hover(s => s.bg(t.raised).text_color(t.foreground))
                .tooltip(dirty ? dirtyCloseTip : closeTip)
                .on_click((_e, cx) => { cx.stop_propagation(); this.tabAction("close", o, cx); cx.notify(); })
                .child(dirty ? "●" : "×"));
          })))
        .when(mine.length > 1, el => el.child(
          scrollLane(tabsId, "horizontal", { bottom: 0 }))))
      .when(mine.length > 1, el => el
        .child(div().w(1).h(16).mx(1).flex_none().bg(t.border))
        .child(navBtn(`fe-tabs-prev-${k}`, "‹", "向左滚动标签栏", (cx) => this.stepTabStrip(side, -1, cx)))
        .child(navBtn(`fe-tabs-next-${k}`, "›", "向右滚动标签栏", (cx) => this.stepTabStrip(side, 1, cx)))
        .child(navBtn(`fe-tabs-all-${k}`, `${mine.length} ▾`, "查看并管理全部已打开标签", () => this.openTabListMenu(side))));
  }

  // The buttons of the file `side` shows: beside its tabs, or under them when the side is narrow.
  acts(t, side, d) {
    const k = side.k, out = [];
    // A button's command is for its own side, which the keyboard may not be on yet.
    const does = name => cx => { this.enter(side); this.command(name, cx); };
    if (d?.path) {
      out.push(this.button(t, `fe-reveal-${k}`, "定位", "打开 Files 侧边栏并定位此文件", does("reveal-in-files")));
      if (!d.on) out.push(this.button(t, `fe-finder-${k}`, isWinPlatform(app()?.platform) ? "资源管理器" : "Finder", revealInFinderLabel(app()?.platform), does("reveal-in-finder")));
      out.push(this.button(t, `fe-copy-abs-${k}`, "绝对路径", `复制绝对路径: ${d.path}`, does("copy-path")));
      out.push(this.button(t, `fe-copy-rel-${k}`, "相对路径", "复制相对于当前项目目录的路径", does("copy-rel-path")));
      out.push(this.button(t, `fe-open-ext-${k}`, "外部打开", `用系统默认软件打开 ${d.name}`, does("open-external")));
    }
    if (d?.state && !(d.workspaceKind === "native-html" && !d.wvSourceMode)) {
      if (!d.preview) out.push(this.button(t, `fe-wrap-${k}`, "Wrap", hint(d.wrap ? "Long lines wrap: scroll them sideways instead" : "Long lines scroll sideways: wrap them instead", "wrap"), does("wrap"), { on: d.wrap }));
      if (d.kind && d.workspaceKind !== "native-html") out.push(this.button(t, `fe-preview-${k}`, d.preview ? "Edit" : "Preview", hint(d.preview ? "Back to the text" : "Show it rendered", "preview"), does("preview"), { on: d.preview }));
      if (d.diff.marks.length > 0 && !d.preview) out.push(this.button(t, `fe-changes-${k}`, `±${d.diff.marks.length}`,
        hint(`${d.diff.marks.length === 1 ? "1 change" : `${d.diff.marks.length} changes`} since the last commit: go to the next`, "next-change"), does("next-change")));
      out.push(this.button(t, `fe-find-${k}`, "Find", hint("Find in this file", "find"), does("find"), { on: side.find.open }));
      if (!d.readonly) {
        const dirty = d.dirty || d.csvEdit?.changed;
        out.push(this.button(t, `fe-save-${k}`, d.saving ? "Saving…" : "Save", hint(dirty ? "Save" : "Nothing to save", "save"), does("save"), { off: !dirty }));
      }
    }
    if (d?.kind && d.markdown && (d.preview || d.of)) {
      const curW = resolveMarkdownLayout(this.viewPrefs?.markdownWidth).id;
      for (const preset of Object.values(MARKDOWN_WIDTH_PRESETS)) {
        out.push(this.button(t, `fe-md-w-${preset.id}-${k}`, preset.label,
          `Markdown 阅读篇幅：${preset.label}${preset.maxW ? ` (自适应宽幅，基准 ${preset.maxW}px 居中)` : " (100% 左对齐)"}`,
          (cx) => this.setViewPref("markdownWidth", preset.id, cx), { on: curW === preset.id }));
      }
    }
    if (d?.workspaceKind === "native-html") {
      out.push(this.button(t, `fe-html-src-${k}`, d.wvSourceMode ? "🌐 预览" : "</> 源码",
        d.wvSourceMode ? "切回 120 FPS 原生网页渲染" : "切换到 HTML 源码编辑器", (cx) => {
          d.wvSourceMode = !d.wvSourceMode;
          this.wvLastSig = "";
          if (d.wvSourceMode) {
            this.scheduleEmbeddedWebViewSync(cx, false);
            if (!d.state) this.hydrateDoc(d, cx, { show: true });
          } else {
            this.scheduleEmbeddedWebViewSync(cx, false);
          }
          this.store();
          cx.notify();
        }, { on: d.wvSourceMode }));
    } else if (d?.kind === "html") {
      if (!d.on && !spaces().find(s => s.active)?.machine) {
        out.push(this.button(t, `fe-live-tab-${k}`, "Live Tab",
          "Open this HTML file as a live interactive browser tab in Herdr", does("open-live-tab")));
      }
    }
    if (d?.kind === "image" && d.media && !d.mediaError) out.push(this.button(t, `fe-reload-image-${k}`, "Reload",
      "Reload this image", cx => this.refreshPreview(d, cx, true), { off: Boolean(d.previewJob) }));
    return out;
  }

  // Markdown's own row: what the shortcuts do, as buttons.
  tools(t, side) {
    const b = (name, label, tip, o) => this.button(t, `fe-md-${name}-${side.k}`, label, hint(tip, name), cx => { this.enter(side); this.command(name, cx); this.focus(); }, o);
    return h_flex().id(`fe-tools-${side.k}`).h(32).flex_none().px(6).gap(2).items_center().border_b(1).border_color(t.border).overflow_hidden()
      .child(b("bold", "B", "Bold", { bold: true }))
      .child(b("italic", "I", "Italic", { italic: true }))
      .child(b("strike", "S", "Strikethrough"))
      .child(b("code", "</>", "Code"))
      .child(b("link", "Link", "Link"))
      .child(div().w(1).h(16).mx(5).flex_none().bg(t.border))
      .child(b("bullets", "• List", "Bulleted list"))
      .child(b("numbers", "1. List", "Numbered list"))
      .child(b("tasks", "☐ Tasks", "Task list: again ticks them"));
  }

  finder(t, side, d) {
    const f = side.find, k = side.k, n = f.matches.length, has = Boolean(side.query.value());
    const count = f.error ? "Not a pattern" : !has ? "" : !n ? "No results" : f.at >= 0 ? `${f.at + 1} of ${n}` : `${n} found`;
    const field = (state, name) => Input.new(state).h(28).flex_1().min_w(60).px(8).rounded(6).border_1()
      .border_color(name === "query" && (f.error || (has && !n)) ? t.blocked : f.focused === name ? t.accent : t.input).bg(t.background).text_size(13).text_color(t.foreground);
    const can = !d.readonly && !d.preview;
    // Where the match is: the text shows a selection only while it has the keyboard, and here
    // the field has it. So the bar says the line, and shows the match in it.
    const m = f.at >= 0 ? f.matches[f.at] : null;
    const at = m ? edit.position(d.text, m.start) : null;
    const lineEnd = m ? (d.text.indexOf("\n", m.end) < 0 ? d.text.length : d.text.indexOf("\n", m.end)) : 0;
    const part = m ? {
      before: d.text.slice(Math.max(m.start - at.column + 1, m.start - 32), m.start).trimStart(),
      hit: d.text.slice(m.start, Math.min(m.end, m.start + 80)).split("\n")[0],
      after: d.text.slice(m.end, Math.max(m.end, Math.min(lineEnd, m.end + 80))),
    } : null;
    return v_flex().id(`fe-find-bar-${k}`).flex_none().px(8).py(6).gap(6).border_b(1).border_color(t.border).bg(t.surface)
      .child(h_flex().gap(4).items_center()
        .child(this.button(t, `fe-find-more-${k}`, f.replacing ? "▾" : "▸", hint("Replace", "replace"), () => { f.replacing = !f.replacing; }, { off: !can }))
        .child(field(side.query, "query"))
        .when(has, el => el.child(this.button(t, `fe-find-clear-${k}`, "×", "Clear search", () => { side.query.set_value(""); this.search(true, side); })))
        .child(div().w(74).flex_none().text_right().text_size(12).text_color(f.error || (has && !n) ? t.blocked : t.dim).child(count))
        .child(this.button(t, `fe-find-cs-${k}`, "Aa", "Match case", () => { f.cs = !f.cs; this.search(true, side); }, { on: f.cs }))
        .child(this.button(t, `fe-find-re-${k}`, ".*", "Regular expression", () => { f.regex = !f.regex; this.search(true, side); }, { on: f.regex }))
        .child(this.button(t, `fe-find-prev-${k}`, "↑", hint("Previous match", "find-prev"), () => this.step(-1, side), { off: !n }))
        .child(this.button(t, `fe-find-next-${k}`, "↓", hint("Next match", "find-next"), () => this.step(1, side), { off: !n }))
        .child(this.button(t, `fe-find-shut-${k}`, "×", hint("Close", "escape"), () => this.closeFind(side))))
      .when(Boolean(part), el => el.child(h_flex().id(`fe-find-line-${k}`).ml(26).pl(4).pr(4).h(24).gap(8).items_center().rounded(6).cursor_pointer().text_size(12)
        .hover(s => s.bg(t.hover))
        .tooltip(`${d.preview ? "Go to this line in the text, with the keyboard there" : "Go to this line, with the keyboard in the text"} (${keyLabel("secondary-enter")})`)
        .on_click((_e, cx) => { this.goTo(cx, side); cx.notify(); })
        .child(div().flex_none().text_color(t.accent).child(`Go to line ${at.line}`))
        .child(h_flex().flex_1().min_w(0).overflow_hidden().whitespace_nowrap().text_color(t.muted)
          .child(div().flex_none().child(part.before))
          .child(div().flex_none().px(2).rounded(4).bg(t.selection).text_color(t.foreground).child(part.hit))
          .child(div().flex_1().min_w(0).truncate().child(part.after)))))
      .when(f.replacing && can, el => el.child(h_flex().gap(4).items_center().pl(24)
        .child(field(side.to, "to"))
        .when(Boolean(side.to.value()), el => el.child(this.button(t, `fe-find-to-clear-${k}`, "×", "Clear replace", () => { side.to.set_value(""); })))
        .child(this.button(t, `fe-find-one-${k}`, "Replace", `Replace this match, and go to the next (${keyLabel("enter")})`, () => this.replaceOne(side), { off: !n }))
        .child(this.button(t, `fe-find-all-${k}`, "Replace all", "Replace every match", () => this.replaceAll(side), { off: !n }))));
  }

  // The strip beside the text: the file from top to bottom, with a mark where its lines differ
  // from the last commit. It is a map and not a margin: Herdr's editor gives a mod nothing to
  // draw beside a line, and doesn't say how far it is scrolled. So the strip is as tall as the
  // file's lines would be, and no taller than the pane: a short file's marks are level with
  // their lines (until a long line wraps above them), a long file's show where to scroll to.
  // A click goes to the lines.
  ruler(t, d) {
    const lines = Math.max(1, d.diff.lines), color = { added: t.ansi2, changed: t.ansi4, deleted: t.ansi1 };
    return div().w(RULER).flex_none().border_l(1).border_color(t.border)
      .child(div().id(`fe-ruler-${d.n}`).relative().w_full().h(lines * rowHeight(settings().zoom || 1, textSize())).max_h("100%").overflow_hidden()
        .children(d.diff.marks.map((m, i) => {
          // What reaches the last line hangs from the bottom, so its least height stays inside.
          const last = m.line + Math.max(1, m.count) >= lines;
          return div().id(`fe-mark-${d.n}-${i}`).absolute().left(0).w_full().min_h(MARK).cursor_pointer()
            .when(last, el => el.bottom(0))
            .when(!last, el => el.top(`${(m.line / lines) * 100}%`))
            .h(`${(m.count / lines) * 100}%`)
            .tooltip(diff.say(m))
            .on_click((_e, cx) => { this.change(0, m, cx, d); cx.notify(); })
            .child(div().ml(2).w(4).h_full().min_h(MARK).rounded(4).bg(color[m.kind]));
        })));
  }

  // The rendered Markdown. HTML in it is shown as text. What the reader selects is kept (`place`,
  // in the text), for going back to the text there. While the find bar has a query its matches
  // are lit, the one it is at in the theme's yellow: no more than LIT_MOST of them, and found
  // by search(), never here.
  //
  // `tab`: the tab that shows the page. Another one than `d` is its page beside, on the other
  // side: what is selected there is not a place in a preview to go back from, and the matches
  // lit are those of the find bar over the text, while the text is what its side shows.
  renderMermaidBlock(t, d, tab, block, dark, diagramMaxW) {
    const hash = hashMermaidDiagram(block.code, { dark });
    const state = mermaidFor(d, hash);
    const showSource = Boolean(d.mermaidSourceToggle?.has(hash));
    const ready = state?.status === "ready";
    const isErr = state?.status === "error";
    const statusText = ready
      ? `${state.displayWidth} × ${state.displayHeight}`
      : isErr
        ? (state.syntaxError ? "语法错误" : "渲染失败")
        : "渲染中…";
    const openLightbox = (cx) => {
      if (!ready) return;
      this.mermaidLightbox = { docId: d.id, title: d.name, code: block.code, media: state, mode: "fit", customScale: null, dark, box: null };
      cx.notify();
    };
    const header = h_flex().h(32).px(12).gap(6).items_center().border_b(1).border_color(t.border).bg(t.surface)
      .child(div().px(6).py(2).rounded(4).bg(tint(t.accent, "1c")).text_size(11).font_semibold().text_color(t.accent).child("Mermaid"))
      .child(div().text_size(11).text_color(isErr ? t.ansi1 : t.dim).child(statusText))
      .child(div().flex_1())
      .child(this.button(t, `fe-mmd-src-${tab.n}-${block.start}`, showSource ? "图表" : "源码",
        showSource ? "切回 Mermaid 图表视图" : "查看 Mermaid 源码", (cx) => {
          if (!d.mermaidSourceToggle) d.mermaidSourceToggle = new Set();
          if (d.mermaidSourceToggle.has(hash)) d.mermaidSourceToggle.delete(hash);
          else d.mermaidSourceToggle.add(hash);
          cx.notify();
        }, { on: showSource }))
      .when(ready && !showSource, el => el.child(this.button(t, `fe-mmd-zoom-${tab.n}-${block.start}`, "放大",
        "全屏交互放大查看图表", openLightbox)))
      .child(this.button(t, `fe-mmd-copy-${tab.n}-${block.start}`, "复制", "复制 Mermaid 源码", (cx) => {
        cx.write_to_clipboard(block.code);
        notify({ title: "Mermaid", body: "已复制 Mermaid 源码", level: "info", timeout: 1800 });
      }));
    let body;
    if (showSource) {
      body = div().w_full().p(12).bg(t.background).child(
        TextView.markdown(`fe-mmd-code-${tab.n}-${block.start}`, "```mermaid\n" + block.code + "\n```")
          .raw_html(false).selectable(true).scrollable(false)
          .on_link_click((url, cx) => this.openLinkTarget(url, d, cx)));
    } else if (!state || state.status === "loading") {
      body = h_flex().w_full().py(24).px(16).items_center().justify_center().bg(t.background)
        .child(div().text_size(12).text_color(t.muted).child("正在离线渲染 Mermaid 图表…"));
    } else if (isErr) {
      body = v_flex().w_full().bg(t.background)
        .child(h_flex().w_full().px(12).py(8).gap(8).items_center().bg(tint(t.ansi1, "14")).border_b(1).border_color(t.border)
          .child(div().flex_1().min_w(0).text_size(12).text_color(t.ansi1).child(state.error))
          .child(this.button(t, `fe-mmd-retry-${tab.n}-${block.start}`, "重试", "重新渲染此 Mermaid 图表",
            (cx) => retryMermaid(d, hash, cx))))
        .child(div().w_full().p(12).child(
          TextView.markdown(`fe-mmd-errsrc-${tab.n}-${block.start}`, "```mermaid\n" + block.code + "\n```")
            .raw_html(false).selectable(true).scrollable(false)
            .on_link_click((url, cx) => this.openLinkTarget(url, d, cx))));
    } else {
      const availCardW = Math.max(240, (tab.markdownWidth ? Math.min(tab.markdownWidth, diagramMaxW) : diagramMaxW) - 24);
      const sz = computeMermaidDisplaySize(state, availCardW, { maxHeight: 1400 });
      body = div().id(`fe-mmd-img-${tab.n}-${block.start}`).w_full().p(12).flex().items_center().justify_center()
        .bg(dark ? "#18181b" : "#ffffff").cursor_pointer().tooltip("点击放大查看图表")
        .on_click((_e, cx) => { cx.stop_propagation(); openLightbox(cx); })
        .child(image(state.asset).w(sz.width).h(sz.height));
    }
    return v_flex().id(`fe-mmd-card-${tab.n}-${block.start}`).w_full().min_w(0).flex_none()
      .rounded(6).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
      .child(header)
      .child(body);
  }

  renderMermaidLightbox(t) {
    const lb = this.mermaidLightbox;
    if (!lb?.media?.asset) return null;
    const dark = isDarkTheme(t);
    const box = lb.box ?? { width: Math.max(400, (this.size?.width ?? 1200) - 48), height: Math.max(300, (this.size?.height ?? 800) - 96) };
    const layout = computeImageScale(box, lb.media, {
      mode: lb.mode === "fit" ? "fit-auto" : lb.mode,
      customScale: lb.customScale,
    });
    const setMode = (mode, customScale, cx) => {
      if (!this.mermaidLightbox) return;
      this.mermaidLightbox.mode = mode;
      this.mermaidLightbox.customScale = customScale ?? null;
      cx.notify();
    };
    const closeLb = (cx) => {
      this.mermaidLightbox = null;
      cx.notify();
    };
    return v_flex().id("fe-mmd-lightbox").absolute().inset_0().bg(tint(t.background, "f2"))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
      .child(h_flex().h(36).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border).bg(t.surface)
        .child(div().px(6).py(2).rounded(4).bg(tint(t.accent, "1c")).text_size(11).font_semibold().text_color(t.accent).child("Mermaid"))
        .child(div().text_size(12).font_medium().text_color(t.foreground).child(lb.title || "图表预览"))
        .child(div().text_size(11).text_color(t.dim).child(`${lb.media.displayWidth} × ${lb.media.displayHeight}`))
        .child(div().flex_1())
        .child(this.button(t, "fe-mmd-lb-fit", "适配", "自适应窗口大小", (cx) => setMode("fit", null, cx), { on: lb.mode === "fit" }))
        .child(this.button(t, "fe-mmd-lb-100", "100%", "100% 原始清晰度", (cx) => setMode("actual", null, cx), { on: lb.mode === "actual" }))
        .child(this.button(t, "fe-mmd-lb-zo", "−", "缩小", (cx) => setMode("custom", stepZoomPreset(layout.scale, -1, IMAGE_ZOOM_STEPS), cx)))
        .child(div().px(4).text_size(12).text_color(t.muted).child(`${Math.round(layout.scale * 100)}%`))
        .child(this.button(t, "fe-mmd-lb-zi", "+", "放大", (cx) => setMode("custom", stepZoomPreset(layout.scale, 1, IMAGE_ZOOM_STEPS), cx)))
        .child(this.button(t, "fe-mmd-lb-copy", "复制源码", "复制 Mermaid 源码", (cx) => {
          cx.write_to_clipboard(lb.code);
          notify({ title: "Mermaid", body: "已复制 Mermaid 源码", level: "info", timeout: 1800 });
        }))
        .child(this.button(t, "fe-mmd-lb-close", "关闭", "关闭预览 (Esc)", closeLb)))
      .child(div().id("fe-mmd-lb-stage").flex_1().min_h(0).min_w(0).overflow_scroll().p(20).bg(dark ? "#18181b" : "#ffffff")
        .on_size_change((size, cx) => {
          if (!this.mermaidLightbox) return;
          const zoom = settings().zoom || 1;
          const w = size.width / zoom, h = size.height / zoom;
          if (lb.box && Math.abs(lb.box.width - w) < 1 && Math.abs(lb.box.height - h) < 1) return;
          this.mermaidLightbox.box = { width: w, height: h };
          cx.notify();
        })
        .child(div().w(Math.max(box.width - 40, layout.width)).min_h(Math.max(box.height - 40, layout.height))
          .flex().items_center().justify_center()
          .child(image(lb.media.asset).w(layout.width).h(layout.height))));
  }

  page(t, d, tab = d, side = tab.side) {
    const raw = d.fullText ?? (d.readonly && !d.dirty && d.base ? d.base : d.text) ?? "";
    const preview = d.markdownPreview?.source === raw ? d.markdownPreview : (d.markdownPreview ?? null);
    const links = preview?.links;
    const source = links?.text ?? preview?.normalized ?? normalizeMarkdownForPreview(raw);
    const blocks = preview?.blocks;
    const mode = this.viewPrefs?.markdownWidth;
    const vpW = this.sideViewportWidth(side);
    const frameW = computeMarkdownFrameWidth(mode, vpW);
    const diagramMaxW = computeMarkdownDiagramMaxWidth(mode, vpW, frameW);
    const wrapProse = (el) => (frameW ? div().w_full().flex().justify_center().child(div().w_full().max_w(frameW).child(el)) : div().w_full().child(el));
    const wrapDiagram = (el) => (frameW ? div().w_full().flex().justify_center().child(div().w_full().max_w(diagramMaxW).child(el)) : div().w_full().child(el));
    if (!blocks) return wrapProse(this.markdownText(t, d, tab, links, { text: source, start: 0, end: source.length }));
    const dark = isDarkTheme(t);
    return v_flex().id(`fe-md-page-${tab.n}`).w_full().min_w(0).gap(8)
      .on_size_change((size, cx) => {
        const width = Math.floor(size.width / (settings().zoom || 1));
        if (width > 0 && width !== tab.markdownWidth) { tab.markdownWidth = width; cx.notify(); }
      })
      .children(blocks.map(block => {
        if (block.type === "text") return wrapProse(this.markdownText(t, d, tab, links, block).scrollable(false));
        if (block.type === "mermaid") return wrapDiagram(this.renderMermaidBlock(t, d, tab, block, dark, diagramMaxW));
        const media = mediaFor(d, block.path);
        const label = block.alt || block.path;
        const figure = div().id(`fe-md-figure-${tab.n}-${block.start}`).min_w(0).flex_none();
        if (!media) return wrapDiagram(figure.text_color(t.muted).child(label));
        if (media.error) return wrapDiagram(figure.child(h_flex().gap(8).items_center()
          .child(div().text_color(t.muted).child(label + " — " + media.error))
          .when(media.retryable, el => el.child(this.button(t, `fe-md-retry-${tab.n}-${block.start}`, "Retry",
            "Reload this image", cx => retryMedia(d, block.path, cx))))));
        const natural = Math.min(media.width, media.displayWidth);
        const availW = tab.markdownWidth ? Math.min(tab.markdownWidth, diagramMaxW) : diagramMaxW;
        const width = Math.min(availW || 960, natural);
        const height = width * media.displayHeight / media.displayWidth;
        return wrapDiagram(figure.flex().justify_center().child(image(media.asset).w(width).h(height)).tooltip(label));
      }));
  }

  markdownText(t, d, tab, links, block) {
    const { text, start, end, prefixLength = 0 } = block;
    const original = pos => {
      const offset = Math.max(start, Math.min(end, start + pos - prefixLength));
      return links?.source(offset) ?? offset;
    };
    let view = TextView.markdown(`fe-md-${tab.n}-${start}`, text).raw_html(false).selectable(true)
      .on_link_click((url, cx) => this.openLinkTarget(url, d, cx));
    if (tab === d) view = view.on_selection_change(s => {
      if (!this.docs.includes(d) || !d.preview) return;
      d.place = s?.range ? { start: original(s.range.start), end: original(s.range.end) } : null;
      d.picked = s?.text ?? "";
    });
    if (d.side.find.open && this.shown(d)) for (const mark of d.side.find.highlights?.get(start) ?? []) {
      const color = mark.active ? tint(t.ansi3, "66") : t.selection;
      view = view.highlight_range(prefixLength + mark.start - start, prefixLength + mark.end - start, color);
    }
    return view;
  }

  pager(t, d, label, before, after) {
    return h_flex().h(32).flex_none().gap(8).items_center().justify_center()
      .border_b(1).border_color(t.border).bg(t.surface).text_size(12).text_color(t.muted)
      .child(this.button(t, `fe-prev-page-${d.n}`, "‹", "Previous page", cx => this.previewPage(d, -1, cx), { off: !before }))
      .child(label)
      .child(this.button(t, `fe-next-page-${d.n}`, "›", "Next page", cx => this.previewPage(d, 1, cx), { off: !after }));
  }

  csvTable(t, d, empty) {
    const result = d.csv;
    if (!result?.rowCount) return empty(d.readonly ? "Loading CSV preview…" : "This CSV file is empty");
    const firstCol = result.columnPage * previews.CSV_COLS;
    const cols = Math.min(result.columns - firstCol, previews.CSV_COLS);
    const id = `fe-csv-${d.side?.k ?? "a"}`, first = result.page * previews.CSV_ROWS;
    const widths = Array.from({ length: cols }, (_, i) => {
      const width = d.csvWidths?.[firstCol + i];
      return Number.isFinite(width) ? csvWidth(width) : CSV_WIDTH;
    });
    const editing = d.csvEdit;
    const sizes = editing ? result.rows.map((_, i) => i === editing.rowIndex ? CSV_EDIT_ROW : CSV_ROW) : null;
    const cell = width => div().w(width).h_full().flex_none().flex().items_center().px(8).border_r(1).border_color(t.border);
    const label = (value, color) => div().min_w(0).truncate().text_color(color).child(value);
    const gutter = value => cell(CSV_GUTTER).child(label(value, t.dim));
    const row = (record, index) => h_flex().h(editing?.rowIndex === index ? CSV_EDIT_ROW : CSV_ROW)
      .items_center().border_b(1).border_color(t.border).bg(index % 2 ? t.surface : t.background)
      .child(gutter(String(first + index + 1)))
      .children(widths.map((width, i) => {
        const value = record.cells[i];
        if (editing?.rowIndex === index && editing.column === firstCol + i) {
          return cell(width).px(4).child(Textarea.new(editing.state).w_full().h(CSV_EDIT_ROW - 8).p(4).rounded(4)
            .bg(t.background).border(1).border_color(t.accent).text_size(12));
        }
        return cell(width).child(value?.link ? label(value?.label ?? "", t.accent).underline() : label(value?.label ?? "", t.foreground));
      }));
    const header = h_flex().h(CSV_ROW).flex_none().items_center().border_b(1).border_color(t.border).bg(t.raised)
      .child(gutter("#")).children(widths.map((width, i) => {
        const col = firstCol + i;
        return cell(width).relative().child(label(String(col + 1), t.dim))
          .child(div().id(`fe-csv-grip-${d.n}-${col}`).absolute().right(0).top(0).bottom(0).w(8).cursor_col_resize()
            .when(this.csvDrag?.doc === d && this.csvDrag.col === col, el => el.bg(t.accent))
            .hover(s => s.bg(t.accent)).tooltip("Drag to resize column")
            .on_mouse_down("left", (e, cx) => {
              cx.stop_propagation();
              if (e.click_count === 2) {
                if (d.csvWidths) delete d.csvWidths[col];
                this.csvDrag = null;
                this.store();
              } else this.csvDrag = { doc: d, col, x: e.position.x, width };
              cx.notify();
            }));
      }));
    const hitCell = (e, cx) => {
      if (!e.local_position || (!linkModifier(e) && e.click_count !== 2)) return;
      const zoom = settings().zoom || 1;
      let x = e.local_position.x / zoom - CSV_GUTTER;
      if (x < 0) return;
      let y = e.local_position.y / zoom + (d.side?.csvScroll?.offset?.()?.y ?? 0);
      let index = 0;
      while (index < result.rows.length && y >= (sizes?.[index] ?? CSV_ROW)) {
        y -= sizes?.[index] ?? CSV_ROW;
        index++;
      }
      if (y < 0 || index >= result.rows.length) return;
      let col = 0;
      while (col < cols && x >= widths[col]) x -= widths[col++];
      if (col >= cols || (editing?.rowIndex === index && editing.column === firstCol + col)) return;
      if (linkModifier(e)) {
        const field = result.rows[index].cells[col];
        const url = field && edit.firstUrl(previews.csvValue(d.text.slice(field.start, field.end)));
        if (url) { cx.stop_propagation(); this.openLinkTarget(url, d, cx); }
      } else {
        cx.stop_propagation();
        this.startCsv(d, index, firstCol + col, cx);
        cx.notify();
      }
    };
    return v_flex().id(`fe-csv-${d.n}`).flex_1().min_h(0)
      .on_window_mouse_move((e, cx) => {
        const drag = this.csvDrag;
        if (drag?.doc !== d) return;
        if (e.pressed_button !== "left") { this.csvDrag = null; this.store(); cx.notify(); return; }
        const width = csvWidth(Math.round(drag.width + (e.position.x - drag.x) / (settings().zoom || 1)));
        if (width === (d.csvWidths?.[drag.col] ?? CSV_WIDTH)) return;
        (d.csvWidths ??= {})[drag.col] = width;
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => {
        if (this.csvDrag?.doc !== d) return;
        this.csvDrag = null;
        this.store();
        cx.notify();
      })
      .child(this.pager(t, d, `Rows ${first + 1}–${first + result.rows.length} of ${result.rowCount}`,
        first > 0, first + result.rows.length < result.rowCount))
      .when(result.columns > previews.CSV_COLS, el => el.child(h_flex().h(32).flex_none().gap(6).items_center().justify_center()
        .text_size(11).text_color(t.muted).border_b(1).border_color(t.border)
        .child(this.button(t, `fe-prev-col-${d.n}`, "‹", "Previous columns", cx => this.csvColumns(d, -1, cx), { off: !firstCol }))
        .child(`Columns ${firstCol + 1}–${firstCol + cols} of ${result.columns}`)
        .child(this.button(t, `fe-next-col-${d.n}`, "›", "Next columns", cx => this.csvColumns(d, 1, cx), { off: firstCol + cols >= result.columns }))))
      .when(result.clipped || result.unclosed, el => el.child(div().px(8).py(4).flex_none().text_size(11).text_color(t.muted)
        .child([result.clipped ? "Long cells shortened in the grid" : "", result.unclosed ? "Fix the unclosed quote in source to edit cells" : ""].filter(Boolean).join(" · "))))
      .child(div().relative().flex_1().min_h(0).min_w(0)
        .child(div().id(`fe-csv-scroll-${d.side?.k ?? "a"}`).size_full().overflow_x_scroll()
          .child(v_flex().w(CSV_GUTTER + widths.reduce((sum, width) => sum + width, 0)).h_full().min_h(0)
            .child(header)
            .child(v_flex().id(`${id}-body`).relative().flex_1().min_h(0).on_mouse_down("left", hitCell)
              .child(v_virtual_list(id, result.rows.length, sizes ?? CSV_ROW,
                i => String(first + i),
                range => result.rows.slice(range.start, range.end).map((record, i) => row(record, i + range.start)))
                .track_scroll(d.side.csvScroll).flex_1().min_h(0)))))
        .child(scrollLane(`fe-csv-scroll-${d.side?.k ?? "a"}`, "horizontal", { bottom: 4 }))
        .child(scrollLane(id, "vertical", { top: CSV_ROW, bottom: 12 })))
      .child(h_flex().h(28).flex_none().items_center().px(8).gap(6).border_t(1).border_color(t.border).text_size(11).text_color(t.muted)
        .child(div().flex_1().min_w(0).truncate().child(editing ? "Editing cell · changes are saved with the file" : d.readonly ? "Read-only large CSV preview · drag a column edge to resize" : "Double-click a cell to edit · drag a column edge to resize"))
        .when(Boolean(editing), el => el
          .child(this.button(t, `fe-csv-cancel-${d.n}`, "Cancel", "Discard typing in this cell", cx => this.finishCsv(d, cx, true)))
          .child(this.button(t, `fe-csv-apply-${d.n}`, "Apply cell", "Apply to the unsaved CSV draft", cx => this.finishCsv(d, cx), { on: true }))));
  }

  previewContent(t, d, empty) {
    if (d.kind === "csv") return this.csvTable(t, d, empty);
    const media = d.media;
    const message = d.mediaError ?? "Loading preview…";
    if (!media || d.mediaError) return v_flex().flex_1().min_h(0)
      .child(empty(message))
      .when(!d.previewJob && Boolean(d.mediaError), el => el.child(h_flex().justify_center().pb(16)
        .child(this.button(t, `fe-retry-${d.n}`, "Retry", "Try the preview again", cx => this.refreshPreview(d, cx, true)))));
    const shown = image(media.asset);
    const viewport = d.side.mediaSize ?? { width: 360, height: 360 };
    const width = media.displayWidth || media.width || 300, height = media.displayHeight || media.height || 150;
    const isHtml = d.kind === "html";
    const imgMode = d.imageZoomMode ?? this.viewPrefs?.imageMode ?? "fit-auto";
    const imgLayout = computeImageScale(viewport, media, { mode: imgMode, customScale: d.imageZoomScale });
    const htmlWidth = Math.min(width, Math.max(20, viewport.width - 32));
    const setImgMode = (mode, customScale, cx) => {
      d.imageZoomMode = mode;
      d.imageZoomScale = customScale ?? null;
      if (mode === "fit-auto" || mode === "actual") this.setViewPref("imageMode", mode, cx);
      else cx.notify();
    };
    const body = div().id(`fe-media-frame-${d.side?.k ?? "a"}`).flex_1().min_h(0).min_w(0)
      .on_size_change((size, cx) => {
        const zoom = settings().zoom || 1;
        const w = size.width / zoom, h = size.height / zoom;
        if (d.side.mediaSize && Math.abs(d.side.mediaSize.width - w) < 0.5 && Math.abs(d.side.mediaSize.height - h) < 0.5) return;
        d.side.mediaSize = { width: w, height: h };
        cx.notify();
      })
      .when(isHtml, el => el.child(v_flex().relative().size_full().child(v_flex().id(`fe-html-scroll-${d.side?.k ?? "a"}`).size_full().overflow_y_scroll().px(16).py(16)
        .child(div().w_full().flex().justify_center()
          .child(shown.w(htmlWidth).h(htmlWidth * height / width)))).child(scrollLane(`fe-html-scroll-${d.side?.k ?? "a"}`))))
      .when(!isHtml && !imgLayout.overflow, el => el.flex().items_center().justify_center().overflow_hidden().p(16)
        .child(shown.w(imgLayout.width).h(imgLayout.height)))
      .when(!isHtml && imgLayout.overflow, el => el.overflow_scroll().p(16)
        .child(div().w(Math.max(viewport.width - 32, imgLayout.width)).min_h(Math.max(viewport.height - 32, imgLayout.height))
          .flex().items_center().justify_center()
          .child(shown.w(imgLayout.width).h(imgLayout.height))));
    return v_flex().flex_1().min_h(0)
      .when(d.kind === "pdf", el => el.child(this.pager(t, d, `Page ${media.page} of ${media.pages}`,
        !d.previewJob && media.page > 1, !d.previewJob && media.page < media.pages)))
      .when(!isHtml && d.kind !== "pdf", el => el.child(h_flex().h(32).flex_none().px(12).gap(4).items_center().border_b(1).border_color(t.border).bg(t.surface)
        .child(this.button(t, `fe-img-fit-${d.n}`, "自适应", "大图自适应画布，小图按 100% 原尺寸不拉糊", (cx) => setImgMode("fit-auto", null, cx), { on: imgMode === "fit-auto" }))
        .child(this.button(t, `fe-img-100-${d.n}`, "100%", "100% 原始尺寸", (cx) => setImgMode("actual", null, cx), { on: imgMode === "actual" }))
        .child(div().flex_1())
        .child(this.button(t, `fe-img-zo-${d.n}`, "−", "缩小", (cx) => setImgMode("custom", stepZoomPreset(imgLayout.scale, -1, IMAGE_ZOOM_STEPS), cx)))
        .child(div().px(4).text_size(12).text_color(t.muted).child(`${Math.round(imgLayout.scale * 100)}%`))
        .child(this.button(t, `fe-img-zi-${d.n}`, "+", "放大", (cx) => setImgMode("custom", stepZoomPreset(imgLayout.scale, 1, IMAGE_ZOOM_STEPS), cx)))))
      .when(d.kind === "html", el => el.child(h_flex().h(32).flex_none().px(8).items_center()
        .border_b(1).border_color(t.border).bg(t.surface)
        .child(this.button(t, `fe-refresh-${d.n}`, d.previewJob ? "Rendering…" : "Refresh", "Refresh this HTML snapshot",
          cx => this.refreshPreview(d, cx, true), { off: Boolean(d.previewJob) }))))
      .when(Boolean(d.sourceLinks?.length), el => el.child(h_flex().id(`fe-source-links-${d.side?.k ?? "a"}`).h(32).flex_none().min_w(0).gap(8).px(8)
        .items_center().overflow_x_scroll().border_b(1).border_color(t.border).text_size(11)
        .child(div().flex_none().text_color(t.muted).child("Source links"))
        .children(d.sourceLinks.map((url, i) => div().id(`fe-source-link-${d.side?.k ?? "a"}-${i}`).max_w(240).flex_none().truncate()
          .text_color(t.accent).underline().cursor_pointer().tooltip(url)
          .on_click((_e, cx) => this.openLinkTarget(d.kind === "html" ? url.replace(/&amp;/gi, "&") : url, d, cx)).child(url)))))
      .child(body);
  }

  statusBar(t, d, sideKey = d.side?.k ?? "a") {
    const info = d.info, media = d.media, stats = d.stats;
    const items = [];
    if (info) items.push([previews.fileSize(info.size), `${info.size.toLocaleString()} bytes on disk`]);
    else if (d.infoError || d.error || d.mediaError || d.notice === "gone") items.push(["Size unavailable"]);
    if (stats) {
      items.push([`${stats.lines.toLocaleString()} ${stats.lines === 1 ? "line" : "lines"}`],
        [`${stats.chars.toLocaleString()} ${stats.chars === 1 ? "char" : "chars"}`]);
      if (stats.eol) items.push([stats.eol, "Line endings"]);
    }
    const dimensions = d.kind === "svg" ? stats?.dimensions : media;
    if (d.kind === "pdf" && media) items.push([`${media.pages.toLocaleString()} ${media.pages === 1 ? "page" : "pages"}`]);
    if ((d.kind === "image" || d.kind === "svg") && dimensions?.width && dimensions.height) {
      items.push([`${dimensions.width} × ${dimensions.height}${dimensions.viewBox ? " viewBox" : " px"}`]);
    }
    if (d.kind === "csv" && d.csv) items.push([`${d.csv.rowCount.toLocaleString()} rows × ${d.csv.columns.toLocaleString()} cols`]);
    if (d.dirty || d.csvEdit?.changed) items.push([d.unkept ? "Unsaved, not kept" : "Unsaved"]);
    else if (d.readonly) items.push(["Read-only"]);
    if (d.on) items.push(["SSH", "Remote file"]);
    const mem = summarizeWorkspaceMemory(this.docs);
    const activeCount = this.sides.filter(s => Boolean(this.doc(s))).length;
    const canSweep = mem.active > activeCount;
    return h_flex().id(`fe-status-${sideKey}`).h(24).flex_none().min_w(0).px(12).gap(12).items_center().overflow_x_scroll()
      .border_t(1).border_color(t.border).bg(t.surface).text_color(t.muted).text_size(11)
      .children(items.map(([label, description], i) => div().id(`fe-stat-${sideKey}-${i}`).flex_none().whitespace_nowrap()
        .when(Boolean(description), el => el.tooltip(description)).child(label)))
      .child(div().flex_1().min_w(0))
      .child(div().flex_none().whitespace_nowrap().text_size(11).text_color(t.dim)
        .child(`${mem.total} 标签 · ${mem.active} 活跃${mem.hibernated > 0 ? ` · ${mem.hibernated} 已休眠` : ""}`))
      .when(canSweep, el => el.child(div().id(`fe-sweep-${sideKey}`).flex_none().px(6).h(16).flex().items_center().rounded(4).cursor_pointer()
        .bg(t.raised).text_size(10).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
        .tooltip("释放所有非当前且已保存的后台标签内存（标签不关闭，点击瞬间恢复）")
        .on_click((_e, cx) => { cx.stop_propagation(); this.hibernateAllBackground(cx); })
        .child("释放后台")));
  }

  // A line that asks about a disk change or a pending close.
  notice(t, d, closing = false) {
    const act = (id, label, action, primary) => h_flex().id(id).h(24).px(12).flex_none().items_center().rounded(6).cursor_pointer()
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .text_size(12).hover(s => s.opacity(0.88)).on_click((_e, cx) => { action(cx); cx.notify(); }).child(label);
    const row = (text, ...actions) => h_flex().id(closing ? `fe-close-notice-${d.n}` : `fe-notice-${d.n}`).flex_none().min_h(38).px(12).py(6).gap(8).items_center().border_b(1).border_color(t.border).bg(t.surface)
      .child(div().flex_1().min_w(0).text_size(13).text_color(t.foreground).child(text)).children(actions);
    if (closing) {
      const cancel = act(`fe-n-cancel-${d.n}`, "Cancel", () => this.cancelClose());
      if (d.saving) return row(`Saving “${d.name}”…`, cancel);
      if (!d.dirty) return row(`Close “${d.name}”?`, cancel, act(`fe-n-close-${d.n}`, "Close", cx => this.advanceClose(null, cx), true));
      const discard = act(`fe-n-discard-${d.n}`, "Discard", cx => this.advanceClose(d, cx));
      if (!d.state || d.readonly || d.notice === "changed") return row(`“${d.name}” has unsaved changes.`, cancel, discard);
      return row(`“${d.name}” has unsaved changes.`, cancel, discard, act(`fe-n-save-${d.n}`, "Save", cx => this.save(d, cx), true));
    }
    if (d.notice === "changed") return row("This file changed on disk while it was being edited here.",
      act(`fe-n-theirs-${d.n}`, "Load the file", cx => {
        this.take(d, d.disk, cx);
        if (!d.dirty && this.closing?.files.includes(d)) this.advanceClose(null, cx);
      }),
      // What is on disk now is what a save may replace.
      act(`fe-n-mine-${d.n}`, "Keep my text", () => { d.base = d.disk; d.disk = null; d.notice = null; d.taken = null; d.dirty = d.text !== d.base; this.store(); this.focus(); }, true));
    if (d.notice === "gone") return row("This file is no longer on disk: it was moved or deleted. Saving writes it again.",
      act(`fe-n-ok-${d.n}`, "OK", () => { d.notice = null; this.focus(); }));
    if (d.unkept) return row("Too much unsaved text to keep. Save this file, or its last changes are lost when this tab or Herdr closes.",
      act(`fe-n-keep-${d.n}`, "Save", cx => this.save(d, cx), true));
    return null;
  }

  // The pane became the focused one (its header was clicked, `pane.focus`): Herdr gives a mod
  // pane no keyboard by that, so it is taken here. A moment later, and not from a find field,
  // which a click may just have given it.
  arrived(cx) {
    const me = panes().find(p => p.mod === MOD && p.tab === this.tab);
    const focused = Boolean(me?.focused);
    if (focused && !this.wasFocused) cx.timer.after(REFOCUS_SOON, () => { if (!this.cur.find.focused) this.focus(); });
    this.wasFocused = focused;
  }

  // A key went down in the text of `d` and no binding took it: it is about to be typed. Over a
  // selection, a character that opens a pair wraps the selection instead (edit.js).
  typed(d, e, cx) {
    const m = e.modifiers ?? {}, ch = e.key_char;
    if (!ch || ch.length !== 1 || m.control || m.alt || m.platform || m.function) return;
    if (!d.state || d.readonly || d.preview || d.side.find.focused) return;
    if (!this.apply(d, edit.surround(d.text, d.state.selected_range(), ch, d.markdown))) return;
    cx.stop_propagation();
    cx.notify();
  }

  openExternalFile(d, cx) {
    if (!d?.path) return;
    if (d.kind === "html" && d.on) {
      return cx.spawn(async cx => {
        try { cx.open_url(await previews.openBrowser(d.path, d.on, (ms) => cx.sleep(ms))); }
        catch (e) { notify({ title: "Couldn't open the HTML file", body: String(e.message ?? e), level: "error" }); }
      });
    }
    if (d.on) {
      notify({ title: "远端文件暂不支持直接调用本机外部软件，请先下载到本地", level: "info", timeout: 2200 });
      return;
    }
    openExternalTarget(d.path, { exec, platform: app()?.platform ?? "macos" }).then((r) => {
      if (r && r.code !== 0) notify({ title: "外部打开失败", body: r.stderr?.trim() || d.path, level: "error" });
    }, (e) => notify({ title: "外部打开失败", body: String(e?.message ?? e), level: "error" }));
  }

  openLinkTarget(rawUrl, d, cx) {
    const sp = spaces().find(s => s.active);
    const on = d?.on ?? null;
    const target = classifyTarget(rawUrl, {
      cwd: sp?.folder || focused()?.cwd || "",
      baseFile: d?.path || "",
      machine: on,
    });
    if (target.kind === "noop") return;
    if (target.kind === "web") {
      if (!on && !sp?.machine) {
        cx.spawn(async (cx) => {
          const res = await openBuiltinWebOrHtml({
            kind: "web", target: target.url, name: webTabName(target.url), space: sp,
            key: `${sp?.id ?? ""}\nweb-browser\n${target.url}`,
            exec, run, setShared, shared, appHome: appHome(), platform: app()?.platform ?? "macos",
          });
          if (res === "failed") { try { cx.open_url(target.url); } catch {} }
        });
        return;
      }
      try { cx.open_url(target.url); } catch { notify({ title: "无法打开链接", body: target.url, level: "info" }); }
      return;
    }
    if (target.kind === "external-url") {
      try { cx.open_url(target.url); } catch { notify({ title: "无法打开链接", body: target.url, level: "info" }); }
      return;
    }
    if (target.kind === "external-file") {
      if (on) { notify({ title: "远端非文本文件暂不支持外部软件打开", body: target.path, level: "info" }); return; }
      openExternalTarget(target.path, { exec, platform: app()?.platform ?? "macos" }).then((r) => {
        if (r && r.code !== 0) notify({ title: "外部打开失败", body: r.stderr?.trim() || target.path, level: "error" });
        else notify({ title: "已用系统默认软件打开", body: base(target.path), level: "info", timeout: 1800 });
      }, (e) => notify({ title: "外部打开失败", body: String(e?.message ?? e), level: "error" }));
      return;
    }
    cx.spawn(async (cx) => {
      const exists = !on && isWinPlatform(app()?.platform)
        ? await fileExists(target.path)
        : await exec("test", ["-f", target.path], { on, timeout: 4000 }).then((r) => r.code === 0, () => false);
      if (!exists) { notify({ title: "文件不存在", body: target.path, level: "warning", timeout: 2400 }); return; }
      const at = target.col ? target.col - 1 : 0;
      const select = target.line ? { line: target.line, start: at, end: at } : null;
      this.load({ path: target.path, on, select }, cx, true);
      cx.notify();
    });
  }

  renderEmbeddedDocView(t, side, d, empty) {
    if (d.hibernated || !d.dv) {
      return v_flex().flex_1().min_h(0).relative().child(empty("正在恢复文档…"));
    }
    const dv = d.dv;
    const p = dv.preview;
    const pfx = String(d.n);
    const sk = String(side.k);
    const dvBtn = (id, label, fn, strong = false, tip = null) =>
      div().id(id).px(8).h(24).flex().items_center().rounded(6).text_size(12).cursor_pointer().flex_none()
        .when(strong, (el) => el.bg(t.accent).text_color(t.background))
        .when(!strong, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover)))
        .when(Boolean(tip), (el) => el.tooltip(tip))
        .on_click((_e, cx) => fn(cx)).child(label);

    if (!p || p.state === "loading") {
      return v_flex().flex_1().min_h(0).relative()
        .child(empty(p?.label || "正在渲染文档…"))
        .child(dv.viewer.render(false));
    }
    if (p.state === "error") {
      return v_flex().flex_1().min_h(0).items_center().justify_center().gap(8).p(24)
        .child(div().text_size(13).text_color(t.ansi1).child(p.message || "文档预览失败"))
        .child(h_flex().gap(8)
          .child(this.button(t, `fe-dv-retry-${pfx}`, "重试", "重新渲染文档", (cx) => this.loadEmbeddedDocView(d, cx, { fresh: true })))
          .child(this.button(t, `fe-dv-ext-${pfx}`, "外部打开", "用系统默认软件打开", (cx) => this.openExternalFile(d, cx))));
    }
    if (p.kind === "markdown" && p.text) {
      if (dv.mdSrc !== p.text) {
        dv.mdSrc = p.text;
        const norm = normalizeMarkdownForPreview(p.text);
        dv.mdNorm = autolinkMarkdown(norm)?.text ?? norm;
      }
      return v_flex().flex_1().min_h(0).overflow_hidden()
        .child(this.renderMarkdownFrame(t, `fe-dv-md-wrap-${sk}`,
          TextView.markdown(`fe-dv-md-${pfx}`, dv.mdNorm)
            .selectable(true)
            .on_link_click((url, cx) => this.openLinkTarget(url, d, cx)), side))
        .when(Boolean(p.fast || dv.exactBackup), (el) => el.child(h_flex().h(32).flex_none().px(12).gap(8).items_center().border_t(1).border_color(t.border).text_size(12)
          .child(div().flex_1().text_color(t.dim).child(p.upgrading && dv.upgradingInFlight ? "Instant Preview · Rendering exact pages…" : "Fast Text Preview"))
          .when(Boolean(dv.exactBackup), (b) => b.child(dvBtn(`fe-dv-exact-${pfx}`, "Exact Pages", (cx) => this.docViewAct(d, "exact", cx), true)))
          .when(!dv.exactBackup && !dv.upgradingInFlight, (b) => b.child(dvBtn(`fe-dv-retry-ex-${pfx}`, "加载精确排版", (cx) => this.loadEmbeddedDocView(d, cx, { fresh: false }), true)))
          .child(dvBtn(`fe-dv-agent-md-${pfx}`, "Ask agent", (cx) => this.docViewAct(d, "agent", cx)))))
        .child(dv.viewer.render(false));
    }
    if (p.kind === "sheet") {
      const sh = p.loaded?.[p.sheet], at = dv.sheet.sel, cell = at && sh ? sh.rows[at.row]?.[at.col] : null;
      const multi = (p.sheets?.length ?? 0) > 1;
      const stepBtn = (id, lbl, on, idx) => div().id(id).w(24).h(24).flex_none().flex().items_center().justify_center().rounded(4).text_size(15)
        .text_color(on ? t.foreground : t.dim).opacity(on ? 1 : 0.35)
        .when(on, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.selectDocViewSheet(d, idx, cx))).child(lbl);
      const tabsId = `fe-dv-sh-tabs-${sk}`;
      return v_flex().flex_1().min_h(0).overflow_hidden()
        .child(sh ? dv.sheet.render(sh, t) : div().flex_1().p(16).text_color(t.dim).child("Loading sheet…"))
        .child(h_flex().id(`fe-dv-sh-bar-${sk}`).h(32).flex_none().w_full().min_w(0).px(6).gap(4).items_center().border_t(1).border_color(t.border).bg(t.surface ?? t.background).text_size(12)
          .when(multi, (el) => el
            .child(stepBtn(`fe-dv-sh-prev-${pfx}`, "‹", p.sheet > 0, p.sheet - 1))
            .child(stepBtn(`fe-dv-sh-next-${pfx}`, "›", p.sheet < p.sheets.length - 1, p.sheet + 1))
            .child(div().flex_none().px(4).text_size(11).text_color(t.dim).whitespace_nowrap().child(`${p.sheet + 1} / ${p.sheets.length}`)))
          .child(div().relative().flex_1().min_w(0).h_full()
            .child(h_flex().id(tabsId).h_full().items_center().justify_start().gap(4).px(4).overflow_x_scroll().track_scroll(side.dvSheetTabsScroll)
              .children((p.sheets ?? []).map((s, i) => div().id(`fe-dv-sh-tab-${pfx}-${i}`).flex_none().whitespace_nowrap().px(12).h(24).flex().items_center().rounded(6).cursor_pointer()
                .when(i === p.sheet, (x) => x.bg(t.selected).text_color(t.foreground).font_medium())
                .when(i !== p.sheet, (x) => x.text_color(t.muted).hover((h) => h.bg(t.hover).text_color(t.foreground)))
                .on_click((_e, cx) => this.selectDocViewSheet(d, i, cx)).child(s.name))))
            .when(multi, (el) => el.child(scrollLane(tabsId, "horizontal", { bottom: 0 })))))
        .child(h_flex().h(32).flex_none().px(12).gap(8).items_center().border_t(1).border_color(t.border).text_size(12)
          .child(div().flex_none().font_semibold().child(at ? dvAddress(at.row, at.col) : `${sh?.rows.length ?? 0} rows`))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(cell ? (cell.formula ? `${cell.text}   ${cell.formula}` : cell.text) : ""))
          .when(Boolean(dv.status), (el) => el.child(div().flex_none().text_color(t.dim).child(dv.status)))
          .when(Boolean(cell?.text), (el) => el.child(dvBtn(`fe-dv-copy-cell-${pfx}`, "Copy", (cx) => cx.write_to_clipboard(cell.text))))
          .when(p.ext !== "csv" && p.ext !== "tsv", (el) => el.child(dvBtn(`fe-dv-pages-${pfx}`, dv.busy === "pages" ? "Converting…" : "Pages", (cx) => this.docViewAct(d, "pages", cx))))
          .child(dvBtn(`fe-dv-ref-sh-${pfx}`, "↻", (cx) => this.loadEmbeddedDocView(d, cx, { fresh: true }), false, "刷新文档"))
          .child(dvBtn(`fe-dv-agent-sh-${pfx}`, dv.busy === "agent" ? "Sending…" : "Ask agent", (cx) => this.docViewAct(d, "agent", cx), true)))
        .child(dv.viewer.render(false));
    }

    // Full original DocView pages / image viewer (fit-to-canvas + thumbnail strip + pinch/wheel zoom + drag pan)
    const paged = p.kind === "pages" && p.pages > 1;
    const target = paged ? this.docViewTargetPage(d) : (p.page || 1);
    const pending = paged && target !== p.page;
    const thumb = paged && dv.strip.key === p.key ? dv.strip.thumbs?.[target - 1] : null;
    const where = paged ? dvStripPlacement(dv.strip.box, p) : null;
    const scale = dv.viewer.scale();
    const stepBtn = (id, lbl, on, pg) => div().id(id).w(26).h(24).flex().items_center().justify_center().rounded(4).text_size(15)
      .text_color(on ? t.foreground : t.dim).opacity(on ? 1 : 0.4)
      .when(on, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.goDocViewPage(d, pg, cx))).child(lbl);
    const stage = !paged ? dv.viewer.render(true)
      : (where === "below" ? v_flex() : h_flex().items_stretch()).id(`fe-dv-stage-${sk}`).flex_1().min_w(0).min_h(0)
        .on_size_change((sz, cx) => {
          const z = settings().zoom || 1, box = { width: Math.round(sz.width / z), height: Math.round(sz.height / z) };
          if (box.width >= 2 && box.height >= 2 && (dv.strip.box?.width !== box.width || dv.strip.box?.height !== box.height)) {
            dv.strip.box = box;
            cx.spawn(async (cx) => cx.notify());
          }
        })
        .when(where === "beside", (el) => el.child(dvRenderStrip(pending ? { ...p, page: target } : p, dv.strip, where, pfx, side.dvStripScroll, sk)))
        .child(dv.viewer.render(true, thumb, pending))
        .when(where === "below", (el) => el.child(dvRenderStrip(pending ? { ...p, page: target } : p, dv.strip, where, pfx, side.dvStripScroll, sk)));

    const curOrient = dv.viewer.orientation();
    const prefKey = curOrient === "landscape-doc" ? "landscapeDocMode" : "portraitDocMode";
    const curMode = dv.viewer.view ? null : dv.viewer.effectiveMode();
    const activeFitMode = curMode === "auto" ? (curOrient === "landscape-doc" ? "fit-page" : "fit-width") : curMode;
    const setDocMode = (mode, cx) => {
      dv.viewer.setMode(mode, cx);
      this.setViewPref(prefKey, mode, cx);
    };
    const modeChip = (id, lbl, mode, tip) => div().id(id).px(6).h(24).flex().items_center().rounded(4).cursor_pointer().flex_none()
      .text_size(11).text_color(activeFitMode === mode ? t.foreground : t.muted)
      .when(activeFitMode === mode, (el) => el.bg(t.selected))
      .when(activeFitMode !== mode, (el) => el.hover((s) => s.bg(t.hover)))
      .tooltip(tip)
      .on_click((_e, cx) => setDocMode(mode, cx))
      .child(lbl);

    return v_flex().flex_1().min_h(0).overflow_hidden()
      .on_mouse_down("left", () => this.handle.focus())
      .child(stage)
      .child(h_flex().h(32).flex_none().px(12).gap(6).items_center().border_t(1).border_color(t.border).bg(t.surface ?? t.background).text_size(12)
        .when(p.kind === "pages", (el) => el
          .child(stepBtn(`fe-dv-prev-${pfx}`, "‹", target > 1, target - 1).tooltip("上一页 (←/↑)"))
          .child(div().text_color(t.muted).child(`${thumb?.rel ? target : p.page} / ${p.pages}`))
          .child(stepBtn(`fe-dv-next-${pfx}`, "›", target < p.pages, target + 1).tooltip("下一页 (→/↓/Space)")))
        .when(!pending, (el) => el
          .child(div().w(1).h(16).mx(2).bg(t.border))
          .child(modeChip(`fe-dv-m-page-${pfx}`, "适应页面", "fit-page", "整页居中完整显示（适合 PPT / 概览）"))
          .child(modeChip(`fe-dv-m-width-${pfx}`, "适应宽度", "fit-width", "居中铺宽阅读（适合 A4 PDF / Word）"))
          .child(modeChip(`fe-dv-m-100-${pfx}`, "100%", "actual", "原始 100% 大小"))
          .child(div().id(`fe-dv-zout-${pfx}`).w(22).h(24).flex().items_center().justify_center().rounded(4).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
            .tooltip("缩小 (-)").on_click((_e, cx) => dv.viewer.stepZoom(-1, cx)).child("−"))
          .child(div().id(`fe-dv-zoom-${pfx}`).px(4).h(24).flex().items_center().rounded(4).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
            .tooltip("切换适应页面 / 适应宽度 (0 重置)").on_click((_e, cx) => dv.viewer.toggleFit(null, cx))
            .child(scale ? `${Math.round(scale * 100)}%` : ""))
          .child(div().id(`fe-dv-zin-${pfx}`).w(22).h(24).flex().items_center().justify_center().rounded(4).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
            .tooltip("放大 (+)").on_click((_e, cx) => dv.viewer.stepZoom(1, cx)).child("+")))
        .child(div().flex_1())
        .child(div().flex_none().text_size(11).text_color(t.dim).child(dvBytes(p.size)))
        .child(dvBtn(`fe-dv-ref-${pfx}`, "↻", (cx) => this.loadEmbeddedDocView(d, cx, { fresh: true }), false, "重新渲染"))
        .when(Boolean(dv.fastBackup), (el) => el.child(dvBtn(`fe-dv-fast-${pfx}`, "Text", (cx) => this.docViewAct(d, "fast", cx))))
        .when(Boolean(dv.table), (el) => el.child(dvBtn(`fe-dv-table-${pfx}`, "Table", (cx) => this.docViewAct(d, "table", cx))))
        .when(p.kind === "pages" && !pending, (el) => el.child(dvBtn(`fe-dv-agent-${pfx}`, dv.busy === "agent" ? "Sending…" : "Ask agent", (cx) => this.docViewAct(d, "agent", cx), true))));
  }

  renderNativeHtmlView(t, side, d) {
    const k = side.k;
    const runWv = (act, cx) => {
      if (!d.wvTabId) return;
      cx.spawn(async (cx) => {
        const res = await wvAction(d.wvTabId, act, (ms) => cx.sleep(ms)).catch(() => null);
        this.takeWebViewLook(d, res);
        cx.notify();
      });
    };
    return v_flex().flex_1().min_h(0).overflow_hidden()
      .child(h_flex().h(32).px(8).gap(4).flex_none().items_center().border_b(1).border_color(t.border).bg(t.surface)
        .child(this.button(t, `fe-wv-bk-${k}`, "←", "后退", (cx) => runWv("back", cx)))
        .child(this.button(t, `fe-wv-fw-${k}`, "→", "前进", (cx) => runWv("forward", cx)))
        .child(this.button(t, `fe-wv-rl-${k}`, "↻", "刷新", (cx) => {
          if (d.on) { d.wvOpened = false; this.wvLastSig = ""; this.scheduleEmbeddedWebViewSync(cx, true); return; }
          runWv("reload", cx);
        }))
        .child(div().flex_1().min_w(0).px(6).truncate().text_size(11).text_color(t.dim).child(d.on ? `[${d.on}] ${d.path}` : d.path))
        .child(this.button(t, `fe-wv-zo-${k}`, "−", "缩小网页", (cx) => runWv("zoom-out", cx)))
        .child(this.button(t, `fe-wv-zr-${k}`, `${Math.round((d.wvZoom || 1) * 100)}%`, "重置缩放", (cx) => runWv("zoom-reset", cx)))
        .child(this.button(t, `fe-wv-zi-${k}`, "+", "放大网页", (cx) => runWv("zoom-in", cx)))
        .child(this.button(t, `fe-wv-w-${k}`, WIDTH_NAMES[d.wvWidth] ?? "全宽", "网页宽度：全宽、手机、平板、桌面", (cx) => runWv("width", cx), { on: Boolean(d.wvWidth) }))
        .child(this.button(t, `fe-wv-dk-${k}`, (d.wvDark ?? this.wvLastAppearance?.includes("dark")) ? "深色" : "浅色", "切换网页的深色和浅色", (cx) => runWv("scheme", cx)))
        .child(this.button(t, `fe-wv-ann-${k}`, "🎯 标注", "切换网页元素/截图标注工具条", (cx) => {
          if (!d.wvTabId) return;
          cx.spawn(async (cx) => {
            const res = await wvAnnotate(d.wvTabId, "toggle", (ms) => cx.sleep(ms)).catch(() => null);
            if (typeof res?.annotating === "boolean") d.wvAnnotating = res.annotating;
            cx.notify();
          });
        }, { on: d.wvAnnotating })))
      .child(v_flex().id(`fe-wv-stage-${k}`).relative().flex_1().min_w(0).min_h(0).w_full().items_center().justify_center().overflow_hidden().bg(t.background)
        .on_size_change((size, cx) => {
          if (!size || size.width <= 0 || size.height <= 0) return;
          try {
            const vp = globalThis.window?.viewport_size?.();
            if (vp && vp.width > 0 && vp.height > 0) this.wvLastViewport = vp;
          } catch {}
          const changed = !this.wvStageSize || Math.abs(this.wvStageSize.width - size.width) > 0.5 || Math.abs(this.wvStageSize.height - size.height) > 0.5;
          if (!changed) return;
          this.wvStageSize = { width: size.width, height: size.height };
          // Invalidate cached origin x/y so left wide-files-panel resize immediately recomputes x from live layout()
          this.wvExactBounds = null;
          this.wvLastSig = "";
          this.scheduleEmbeddedWebViewSync(cx, false);
        })
        .on_window_mouse_move((ev, cx) => {
          const b = ev?.bounds;
          if (!b || !(b.width > 20) || !(b.height > 20)) return;
          const prev = this.wvExactBounds;
          if (prev && Math.abs(prev.x - b.x) < 1 && Math.abs(prev.y - b.y) < 1 && Math.abs(prev.width - b.width) < 1 && Math.abs(prev.height - b.height) < 1) return;
          this.wvExactBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
          this.scheduleEmbeddedWebViewSync(cx, false);
        })
        .child(d.wvError
          ? v_flex().gap(8).items_center().px(20)
            .child(div().text_size(12).text_color(t.blocked).child(`原生 WebView 加载失败：${d.wvError}`))
            .child(this.button(t, `fe-wv-retry-${k}`, "重试渲染", "重新启动并加载原生 WebView", (cx) => {
              d.wvError = null;
              d.wvOpened = false;
              this.wvLastSig = "";
              setShared("web.starts", null);
              this.scheduleEmbeddedWebViewSync(cx, true);
            }))
            .child(this.button(t, `fe-wv-ext-${k}`, "↗ 外部浏览器打开", `用系统默认软件打开 ${d.name}`, (cx) => this.openExternalFile(d, cx)))
          : d.wvBackdropRel
            ? (() => {
                const z = Number(settings()?.zoom) || 1;
                const renderImg = (rel, rect) => {
                  const box = computeAlignedBackdropBox(rect, this.wvExactBounds, z);
                  return box
                    ? image(rel).absolute().left(box.left).top(box.top).w(box.width).h(box.height)
                    : image(rel).w(rect ? rect.w / z : "100%").h(rect ? rect.h / z : "100%");
                };
                return d.wvPrevBackdropRel
                  ? div().relative().size_full().child(renderImg(d.wvPrevBackdropRel, d.wvPrevBackdropRect)).child(renderImg(d.wvBackdropRel, d.wvBackdropRect))
                  : renderImg(d.wvBackdropRel, d.wvBackdropRect);
              })()
            : div().text_size(12).text_color(t.dim).child(`正在以原生 120 FPS WebView 渲染 ${d.name}…`)));
  }

  // Herdr does the native hit test and places the caret, including on wrapped
  // lines. Read it after the mouse dispatch instead of guessing from pixels.
  sourceLink(d, e, cx) {
    const press = this.linkPress;
    this.linkPress = null;
    if (press?.doc !== d || !linkModifier(e) || Math.hypot(e.position.x - press.x, e.position.y - press.y) > 5) return;
    cx.spawn(async cx => {
      await step(cx);
      if (!this.docs.includes(d) || !this.shown(d) || d.preview || !d.state) return;
      const selection = d.state.selected_range();
      if (selection.start !== selection.end) return; // a drag is not a link click
      const url = edit.urlAt(d.text, selection);
      if (url) this.openLinkTarget(url, d, cx);
    });
  }

  // The pointer moved, anywhere in the window: the line between the sides follows it while it
  // is dragged, and so does a tab that was pressed. `e`'s positions are against the pane's box.
  // A drag whose release was not seen (outside the window) ends at the first move with no
  // button down.
  pointer(e, cx) {
    const held = e.pressed_button === "left", p = e.local_position, box = e.bounds;
    if (this.sizing) {
      if (!held || !this.split) { this.sizing = false; this.store(); cx.notify(); return; }
      if (!p || !box?.width || !box.height) return;
      const ratio = share(this.split.dir === "down" ? p.y / box.height : p.x / box.width);
      if (Math.abs(ratio - this.split.ratio) < 0.002) return;
      this.split.ratio = ratio;
      cx.notify();
      return;
    }
    const g = this.drag;
    if (!g) return;
    if (!held || !this.docs.includes(g.doc)) { this.drag = null; if (g.moving) cx.notify(); return; }
    if (!g.moving && Math.hypot(e.position.x - g.x, e.position.y - g.y) < DRAG_FROM) return;
    if (!p || !box) return;
    const zoom = settings().zoom || 1, zone = this.zone(g.doc, p, box);
    const at = { x: p.x / zoom, y: p.y / zoom };
    // Drawn again when the tab would land somewhere else, or its name has some way to go.
    if (g.moving && zone?.key === g.zone?.key && g.at && Math.hypot(at.x - g.at.x, at.y - g.at.y) < 3) return;
    g.moving = true; g.zone = zone; g.at = at;
    cx.notify();
  }

  // Where the dragged tab `d` would land, with the pointer at `p` in the pane's box: with two
  // sides, on the other one; with one, on a new side at the edge the pointer is near (not the
  // only tab: send()). null: nowhere. Its own side, the strip and outside the pane take none.
  zone(d, p, box) {
    if (p.x < 0 || p.y < 0 || p.x > box.width || p.y > box.height) return null;
    const x = p.x / box.width, y = p.y / box.height;
    if (d.of) return null;
    if (this.split) {
      const side = this.sides[(this.split.dir === "down" ? y : x) < this.split.ratio ? 0 : 1];
      return side === d.side ? null : { key: "across", side };
    }
    if (this.of(d.side).length < 2 || p.y < STRIP * (settings().zoom || 1)) return null;
    const [edge, far] = [["left", x], ["right", 1 - x], ["up", y], ["down", 1 - y]].sort((a, b) => a[1] - b[1])[0];
    return far < EDGE ? { key: edge, edge } : null;
  }

  // The button went up, anywhere in the window: a dragged tab lands where it was aimed.
  released(cx) {
    if (this.sizing) { this.sizing = false; this.store(); cx.notify(); return; }
    const g = this.drag;
    this.drag = null;
    if (!g?.moving) return;
    const z = g.zone;
    if (z && this.docs.includes(g.doc)) {
      this.send(g.doc, z.edge === "up" || z.edge === "down" ? "down" : "right", cx, z.edge === "left" || z.edge === "up");
    }
    cx.notify();
  }

  // What shows a drag is under way, over the pane: the tab's name beside the pointer from its
  // first move on, and where it would land, lit, with what the drop does.
  dragged(t) {
    const g = this.drag;
    if (!g?.moving || !g.at) return [];
    const out = [], z = g.zone, r = this.split?.ratio ?? 0.5, pct = n => `${n * 100}%`;
    if (z) {
      const first = z.side === this.sides[0], down = this.split?.dir === "down";
      // left, top, width, height: shares of the pane.
      const box = z.side ? (down ? [0, first ? 0 : r, 1, first ? r : 1 - r] : [first ? 0 : r, 0, first ? r : 1 - r, 1])
        : { left: [0, 0, 0.5, 1], right: [0.5, 0, 0.5, 1], up: [0, 0, 1, 0.5], down: [0, 0.5, 1, 0.5] }[z.edge];
      out.push(div().absolute().left(pct(box[0])).top(pct(box[1])).w(pct(box[2])).h(pct(box[3])).p(4)
        .child(h_flex().size_full().items_center().justify_center().rounded(8).border(2).border_color(t.accent).bg(tint(t.accent, "26"))
          .child(div().px(12).py(4).rounded(6).bg(t.popover).border(1).border_color(t.border).text_size(12).text_color(t.foreground)
            .child(z.side ? "Move here" : SPLIT_SAYS[z.edge]))));
    }
    out.push(h_flex().absolute().left(g.at.x + 12).top(g.at.y + 14).h(24).px(8).gap(6).items_center().rounded(6)
      .bg(t.popover).border(1).border_color(z ? t.accent : t.border).text_size(12).text_color(t.foreground)
      .when(Boolean(g.doc.of), el => el.child(div().text_color(t.dim).child("Preview")))
      .child(g.doc.name));
    return out;
  }

  // One side: its full-width scrollable tab strip, its dedicated action toolbar, the file, and status bar.
  sideView(t, side, veil, cx) {
    const d = this.doc(side), k = side.k;
    const stuckDv = Boolean(d?.workspaceKind === "docview" && d.dv && !d.dv.upgradingInFlight && ((d.docview?.state === "loading") || (d.docview?.fast && d.docview?.upgrading && !d.dv.exactBackup)));
    if (d && !d.of && !checking() && !d._hydrating && (d.hibernated || d.docNeedsUpgrade || stuckDv || (d.workspaceKind === "docview" && !d.dv))) {
      d._hydrating = true;
      cx.spawn(async cx => {
        await step(cx);
        d._hydrating = false;
        if (!this.disposed && this.docs.includes(d) && this.shown(d)) {
          this.hydrateDoc(d, cx, { show: true });
          this.enforceLruBudget(cx);
          this.scheduleEmbeddedWebViewSync(cx);
          cx.notify();
        }
      });
    }
    if (d?.needsLook) {
      d.needsLook = false;
      cx.spawn(async cx => { await step(cx); if (this.docs.includes(d)) { this.look(d, cx); this.head(d, cx); } });
    }
    const mdDoc = d?.of ?? d;
    const curDark = isDarkTheme(t);
    if (mdDoc?.markdownPreview?.mermaids?.length && mdDoc.markdownPreview.dark !== curDark && !checking()) {
      mdDoc.markdownPreview.dark = curDark;
      const previewRef = mdDoc.markdownPreview;
      cx.spawn(async cx => {
        await step(cx);
        if (!this.disposed && this.docs.includes(mdDoc) && mdDoc.markdownPreview === previewRef) {
          prepareMermaid(mdDoc, previewRef.mermaids, curDark, cx, "theme");
          cx.notify();
        }
      });
    }
    const empty = text => v_flex().id(`fe-empty-${k}`).flex_1().min_h(0).items_center().justify_center().p(24).text_size(13).text_color(t.dim)
      .on_mouse_down("left", () => this.handle.focus()).child(text);
    const acts = this.acts(t, side, d);
    return v_flex().id(`fe-side-${k}`).relative().min_w(0).min_h(0)
      // A press anywhere on a side brings the keyboard's commands to it.
      .on_mouse_down("left", (_e, cx) => { if (this.cur !== side) { this.enter(side); cx.notify(); } })
      // A mouse's side buttons go through the strip's tabs.
      .on_mouse_down("back", (_e, cx) => { this.cycle(-1, cx, side); cx.notify(); })
      .on_mouse_down("forward", (_e, cx) => { this.cycle(1, cx, side); cx.notify(); })
      .child(this.strip(t, side))
      .when(acts.length > 0, el => el.child(h_flex().id(`fe-acts-${k}`).w_full().min_w(0).h(32).flex_none().px(8).gap(2).items_center().justify_end()
        .border_b(1).border_color(t.border).bg(t.surface).overflow_x_scroll().children(acts)))
      .when(Boolean(d?.state && d.markdown && !d.preview && !d.readonly), el => el.child(this.tools(t, side)))
      .child(v_flex().relative().flex_1().min_w(0).min_h(0).overflow_hidden()
        .child(!d ? empty("Click a file in the Files panel to open it here")
          : d.of ? this.renderMarkdownFrame(t, `fe-view-${k}`, this.page(t, d.of, d, side), side, { selfFramed: true })
          : d.workspaceKind === "docview" ? this.renderEmbeddedDocView(t, side, d, empty)
          : d.workspaceKind === "native-html" && !d.wvSourceMode ? this.renderNativeHtmlView(t, side, d)
          : previews.binary(d.kind) || (d.preview && d.kind === "html" && !d.error && d.workspaceKind !== "native-html") || (d.preview && (d.state || d.fullText) && d.kind !== "markdown") ? this.previewContent(t, d, empty)
          : d.preview && d.markdown && (d.state || d.fullText) ? this.renderMarkdownFrame(t, `fe-view-${k}`, this.page(t, d, d, side), side, { selfFramed: true })
          : !d.state ? empty(d.error ?? "Loading…")
          : d.preview ? this.renderMarkdownFrame(t, `fe-view-${k}`, this.page(t, d, d, side), side, { selfFramed: true })
          : h_flex().flex_1().min_h(0).items_stretch()
              .child(v_flex().id(`fe-text-${d.n}`).flex_1().min_w(0).min_h(0).on_key_down((e, cx) => this.typed(d, e, cx))
                .on_mouse_down("left", e => {
                  this.linkPress = linkModifier(e) && e.click_count === 1 ? { doc: d, x: e.position.x, y: e.position.y } : null;
                })
                .on_mouse_up("left", (e, cx) => this.sourceLink(d, e, cx))
                .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openTextMenu(d); })
                .child(Editor.new(d.state).font_family(settings().font_family).text_size(textSize()).flex_1().min_h(0)))
              .when(d.head !== null, el => el.child(this.ruler(t, d))))
        // Floating overlays inside content wrapper (Zero-CLS + click-through protected)
        .when(Boolean(d?.state && side.find.open), el => el.child(div().absolute().top(6).right(12).left(12).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md().overflow_hidden()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .child(this.finder(t, side, d))))
        .when(Boolean(d?.state && (d.notice || d.unkept)), el => el.child(div().absolute().bottom(10).right(12).left(12).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md().overflow_hidden()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .child(this.notice(t, d))))
        .when(Boolean(d && this.closing?.files[0] === d), el => el.child(div().absolute().bottom(10).right(12).left(12).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md().overflow_hidden()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .child(this.notice(t, d, true))))
        .when(Boolean(d?.state && d.readonly && !(d.preview && d.kind === "html")), el => el.child(div().absolute().top(6).right(12).px(12).py(4).rounded(6).bg(t.popover).border_1().border_color(t.border).shadow_xs().text_size(11).text_color(t.dim)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(d.readonly))))
      .when(Boolean(d), el => el.child(this.statusBar(t, d.of ?? d, side.k)))
      // No id: presses go through it to the side.
      .when(veil > 0, el => el.child(div().absolute().inset_0().bg(tint(t.background, Math.round(veil * 255).toString(16).padStart(2, "0")))));
  }

  render(cx) {
    if (this.menu) return this.renderTabMenu();
    if (this.tabList) return this.renderTabListMenu();
    this._renderedOnce = true;
    const prevSpace = this.spaceId;
    this.resolveOwnTab(true);
    if (this.spaceId && this.spaceId !== prevSpace && this.docs.length === 0 && !this.initOpen && !this._deferredRestoreSpace) {
      this._deferredRestoreSpace = this.spaceId;
      cx.spawn(async (cx) => {
        await step(cx);
        if (!this.disposed && this.docs.length === 0) {
          this.restore(cx);
          cx.notify();
        }
      });
    }
    if (this.tab) {
      const ownerSp = (spaces() ?? []).find(s => s.tabs?.some(t => t.id === this.tab));
      if (ownerSp?.id) this.spaceId = ownerSp.id;
      const ownTabObj = ownerSp?.tabs?.find(t => t.id === this.tab);
      if (!checking() && ownTabObj?.name === "Editor" && !this._renamedLegacyTab) {
        this._renamedLegacyTab = true;
        const tid = this.tab;
        cx.spawn(async (cx) => { await step(cx); run("tab.rename", { id: tid, name: "Files" }); });
      }
    }
    if (!checking() && this.tab && this.spaceId && this._registeredToolTab !== this.tab) {
      this._registeredToolTab = this.tab;
      const spId = this.spaceId, tid = this.tab;
      cx.spawn(async (cx) => {
        await step(cx);
        const cur = shared("herdr.toolTabs");
        if (!cur || cur[`${spId}\neditor`] !== tid) {
          setShared("herdr.toolTabs", { ...(cur && typeof cur === "object" ? cur : {}), [`${spId}\neditor`]: tid });
        }
        const pending = `herdr.pendingFilesWorkspace.${spId}`;
        if (shared(pending)) setShared(pending, null);
      });
    }
    fieldKeys.watch(MOD, cx);
    this.requests(cx);
    this.arrived(cx);
    this.tell(cx);
    this.scheduleEmbeddedWebViewSync(cx);
    this.maybePrewarmWebViewBackdrop(cx);
    const t = theme(), g = this.csvDrag?.doc;
    if (g && !(this.docs.includes(g) && this.shown(g) && g.kind === "csv" && g.preview)) this.csvDrag = null;
    const two = this.sides.length > 1, down = this.split?.dir === "down", ratio = this.split?.ratio ?? 1;
    const veil = two && this.wasFocused ? Math.min(1, veilOf(layout())) : 0;
    const part = (side, i) => {
      const el = this.sideView(t, side, side === this.cur ? 0 : veil, cx);
      if (!two || i) return el.flex_1();
      const first = down ? el.h(`${ratio * 100}%`).border_b(1) : el.w(`${ratio * 100}%`).border_r(1);
      return first.flex_none().border_color(t.border);
    };
    return div().id("file-editor").relative().size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.mermaidLightbox) {
          this.mermaidLightbox = null;
          cx.stop_propagation();
          cx.notify();
          return;
        }
        const cur = this.doc(this.cur);
        if (cur && !cur.of && cur.workspaceKind === "docview" && !cur.hibernated && !this.cur.find.focused) {
          this.docViewKey(cur, e, cx);
        }
      })
      .on_size_change((size, cx) => {
        const zoom = settings().zoom || 1;
        const w = size.width / zoom, h = size.height / zoom;
        if (this.size && Math.abs(this.size.width - w) < 0.5 && Math.abs(this.size.height - h) < 0.5) return;
        this.size = { width: w, height: h };
        this.wvLastSig = "";
        this.scheduleEmbeddedWebViewSync(cx, false);
        cx.notify();
      })
      .on_window_mouse_move((e, cx) => this.pointer(e, cx))
      .on_window_mouse_up("left", (_e, cx) => this.released(cx))
      .child((down ? v_flex() : h_flex()).size_full().min_h(0).items_stretch().children(this.sides.map(part)))
      .when(two, el => {
        const grip = div().id("fe-split-grip").absolute().hover(s => s.bg(tint(t.accent, "80")))
          .when(this.sizing, grip => grip.bg(tint(t.accent, "80")))
          .tooltip("Drag to resize · double-click to share evenly")
          .on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            if (e.click_count === 2) { this.sizing = false; this.split.ratio = 0.5; this.store(); } else this.sizing = true;
            cx.notify();
          });
        return el.child(down ? grip.left(0).right(0).top(`${ratio * 100}%`).h(5).cursor_row_resize()
          : grip.top(0).bottom(0).left(`${ratio * 100}%`).w(5).cursor_col_resize());
      })
      .when(Boolean(this.mermaidLightbox), el => el.child(this.renderMermaidLightbox(t)))
      .children(this.dragged(t));
  }
}
