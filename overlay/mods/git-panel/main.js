// The Git panel: the history of the repository the focused pane is in, as a graph, with its
// branches, remotes, tags and stashes, and what is not committed yet. A click on a file shows
// its diff in the tab's `git-diff` pane, beside the terminals.
//
//   refresh()   reads the repository (status, refs, stashes), and the log again only when
//               something in it moved (`stamp`)
//   graph()     the list of commits; cell() draws one row's lines; near its end (nearEnd())
//               the next page of the log is read by itself (loadMore())
//   refs()      the lists of branches, remotes, tags and stashes
//   detail()    what is selected: the uncommitted files, a commit's, a stash's, or what
//               two commits differ by (compare(), pair(), compared())
//   act()       runs a request (ops.js) and says what went wrong
//   show()      asks the tab's diff pane for a file; edit() asks its editor
//
// The panel reads only while it is on screen (shows()), and writes only what ops.js lists.

import { createHash } from "crypto";
import { mkdir, readdir, readFile, writeFile } from "fs/promises";
import { View, div, svg, PathBuilder } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, TextareaState, Textarea, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { appHome, spaces, panes, focused, exec, home, machines, readTextFile, watchFolder, theme, settings, props, openOverlay, nextCommand, run, shared, setShared, layout, checking, window as app } from "herdr";
import Menu, { any, height } from "./menu.js";
import Naming from "./naming.js";
import BranchPicker, { missingUpstreamBadge } from "./review-base.js";
import Confirm from "./confirm.js";
import PullReview from "./pr-review.js";
import Failure from "./failure.js";
import { RUN, enterOverlay, leaveOverlay } from "./overlay-guard.js";
import * as ops from "./ops.js";
import * as hub from "./hub.js";
import * as git from "./git.js";
import * as write from "./write.js";
import * as checkout from "./checkout.js";
import { layout as lanes } from "./lanes.js";
import { buildChangeTree, collectDirKeys, flattenChangeTree } from "./tree.js";
import { buildRefRows, collectReachableShas, computeGitLayout, filterCommitIndices } from "./refs-tree.js";
import { detectSessionAgent } from "./models.js";
import { resolveDefaultWriter } from "./writer.js";
import { applyWriterSelection, buildRemoteMenuPayload, computeGitHeaderState, hostTint, deserializeRepoSnapFromDisk, formatRepoIdentity, hydrateRepoSnap, isGitPanelVisible, isStageBadgeHit, resolveDiffSource, resolveEmptyRepoLabel, resolveLogicalWidth, resolveWideSelection, resolveWorkspaceLocation, serializeRepoSnap, serializeRepoSnapForDisk, shouldNotifySizeChange } from "./git-state.js";
import { formatRefreshError, isTransientRefreshError, pollThrottleMs } from "./remote-refresh-err.js";
import { ForgeController } from "./pr-view.js";
import * as forgeCli from "./forge-cli.js";
import { batchGitSnapshot, batchSurveyAndPeek, extractSampledTips, readShallowSig, runPinnedGitLog } from "./remote-batch.js";
import { resolveRevealInFinderCommand } from "./open-command.js";
import { normSlash, pathBase, pathParent, pathUnder } from "./paths.js";
import { openExternalTarget } from "./open-external.js";
import { scrollLane } from "./scroll-lane.js";

const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };
const gitSizeCache = (globalThis[Symbol.for("git-panel.sizeCache.v1")] ??= { wide: 0, narrow: 0 });
const repoSnapCache = globalThis[Symbol.for("git-panel.repoSnap.v1")] instanceof Map
  ? globalThis[Symbol.for("git-panel.repoSnap.v1")]
  : (globalThis[Symbol.for("git-panel.repoSnap.v1")] = new Map());
const lruSnapSet = (k, v) => { repoSnapCache.delete(k); repoSnapCache.set(k, v); if (repoSnapCache.size > 16) repoSnapCache.delete(repoSnapCache.keys().next().value); };
const repoRootCache = globalThis[Symbol.for("git-panel.repoRootSnap.v1")] instanceof Map
  ? globalThis[Symbol.for("git-panel.repoRootSnap.v1")]
  : (globalThis[Symbol.for("git-panel.repoRootSnap.v1")] = new Map());
const lruRootSnapSet = (on, root, v) => {
  if (!root) return;
  const k = `${on ?? ""}\0${root}`;
  repoRootCache.delete(k);
  repoRootCache.set(k, v);
  if (repoRootCache.size > 20) repoRootCache.delete(repoRootCache.keys().next().value);
};
const findRepoRootSnap = (on, probePath) => {
  if (!probePath) return null;
  let best = null;
  for (const snap of repoRootCache.values()) {
    if ((snap?.on ?? null) !== (on ?? null) || !snap?.root) continue;
    const r = snap.root.replace(/\/+$/, "") || "/";
    if (probePath === r || probePath.startsWith(r === "/" ? "/" : `${r}/`)) {
      if (!best || r.length > best.root.length) best = snap;
    }
  }
  return best;
};
const snapDiskPath = (k) => `${appHome()}/data/git-panel/snap-cache/${createHash("sha256").update(k).digest("hex").slice(0, 16)}.json`;

const MOD = "git-panel";
// The diff pane and the editor: what they read in shared state.
const DIFF = "git-diff", EDITOR = "file-editor";
// The commit messages not used yet, { [JSON of a repository's machine and folder]: text }. In shared
// state, not localStorage: that one goes by a view's props, and the dock, the Git tab of each space
// and a tab after a restart show the same repository with other props.
const DRAFTS = "git-panel.commitDrafts";
const ICON = (name) => `mods/${MOD}/${name}.svg`;
const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;

// The graph: a row's height, a column's width, the room left of the first column, and the
// most columns drawn (a wider history is drawn with its last columns on top of each other).
const ROW = 26, REF_ROW = 28, LANE = 12, PAD = 9, LANES = 9;
// In a row: the circle with the author's initials, and the least room the date has.
const AVATAR = 16, AGO = 28;
// The key of the row for what is not committed yet.
const WORK = "WORK";
// Commits read at first (fast initial render), and more with each "Load more" (supports 100k+ commits).
const PAGE = 200, MOST = 100000;
const FILE_ROW = 25;
// The most files listed: their rows take relist() 100 to 200 ms of the 500 it has.
const LIST_MAX = 30000;
// Skip automatic blocking `git diff --numstat` when working tree exceeds this many dirty files.
const NUMSTAT_AUTO_MAX = 5000;
// The lower half's height, as a share of the panel's (`split`, dragged on the line above it,
// kept; null: SPLIT). Neither half is ever shorter than SPLIT_LEAST.
const SPLIT = 0.42, SPLIT_LEAST = 120;
// How often the timer looks (it does nothing unless something is due), and when a look is due
// with no word from the folder watch: on this machine, and on another, which has no watch.
const TICK = 1500, HERE_EVERY = 15000, THERE_EVERY = 8000;
// GitHub is asked this often, and this often while a workflow runs. A repository that is not
// there is asked about again after a while: a remote may have been added.
const HUB_EVERY = 60000, HUB_RUNNING = 15000, HUB_AGAIN = 600000;
const NOTE_FOR = 5000;
// How deep repositories are looked for under the pane's folder, and how long what was found is
// believed. The depth is that of the `.git` inside one, so 6 finds a repository five folders
// down. A WordPress theme is four down (wordpress/wp-content/themes/<name>): at 4 a project
// folder that is no repository itself, with its only ones there, showed none.
const DEPTH = 6, SURVEY_EVERY = 300000;
// With several repositories, how each one stands (branch, changes, ahead, behind) is read this
// often, and not sooner than ten times as long as the last round took; for the first PEEK_MOST
// of them, PEEK_AT_ONCE at a time. Up to STRIP_MOST are shown as a strip under the header.
const PEEK_EVERY = 30000, PEEK_MOST = 12, PEEK_AT_ONCE = 4, STRIP_MOST = 6;
// No request runs longer than this (ops.js waits two minutes for the network). One still
// marked as running after it was cut off (the mod was reloaded under it), and is let go.
const BUSY_MOST = 135000;

const short = (sha) => sha.slice(0, 7);
const base = (path) => pathBase(path);
const parent = (path) => {
  const s = normSlash(path);
  return s.includes("/") ? pathParent(s) : "";
};
// A commit's message is wrapped for a terminal: its paragraphs are joined again, to wrap at
// the panel's width. Lists, quotes, trailers and indented lines stay as they are.
function unwrap(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const last = out[out.length - 1];
    const own = !line.trim() || /^(\s|[-*+>#]|\d+[.)]\s|[\w-]+: )/.test(line);
    if (!own && last && last.trim() && !/^([\w-]+: )/.test(last)) out[out.length - 1] = `${last} ${line}`;
    else out.push(line);
  }
  return out.join("\n");
}
// How a repository stands, from its status: { branch, changes (files), ahead, behind }.
const stands = (st) => ({ branch: st.branch, changes: new Set([...st.staged, ...st.unstaged].map((f) => f.path)).size, ahead: st.ahead, behind: st.behind });
const markColor = (t, mark) => (mark === "A" || mark === "U" ? t.ansi2 : mark === "D" || mark === "!" ? t.ansi1 : t.blocked);
const checkColor = (t, state) => (state === "fail" ? t.ansi1 : state === "running" ? t.blocked : t.ansi2);
const branchPill = (p) => p.kind === "head" || p.kind === "remote";

// A mod pane (the diff, the editor) is in no folder: while one has the focus, the panel goes
// on showing the repository of the terminal that had it before, in that tab. With nothing
// held (a reload of the mod empties `held`, and a tab can come back with its mod pane
// focused) it is the tab's first terminal's, else the space's first terminal's. The space's
// `folder` is the last resort: it is where the space was made, often another project.
const heldByTab = new Map();
const heldBySpace = new Map();
function location() {
  const space = spaces().find((s) => s.active);
  return resolveWorkspaceLocation({
    space,
    allPanes: panes(),
    focused: focused(),
    heldByTab,
    heldBySpace,
    homeDir: space?.machine ? "" : home(),
  });
}

// Whether a copy of this mod in the layout is on screen: no block around it hidden, and every
// stack around it showing its way. A copy in a window can't be told from that one: it is
// on screen as long as it is open (`shows()`).
function visible() {
  const walk = (node, shown) => {
    if (!node || typeof node !== "object") return null;
    const here = shown && !node.hidden;
    if (node.content?.mod === MOD) return here;
    let found = null;
    for (const child of node.children ?? []) {
      const r = walk(child, here && (node.type !== "stack" || node.active === child.id));
      if (r) return true;
      if (r === false) found = false;
    }
    return found;
  };
  return walk(layout(), true) !== false;
}

// Once, the messages of the version that kept them in localStorage: Herdr writes that to a file for
// each set of props. When two views had written different ones for a repository, both stay.
async function takeOldDrafts() {
  const dir = `${appHome()}/data/${MOD}`, found = {};
  for (const name of await readdir(dir).catch(() => [])) {
    if (!/^store.*\.json$/.test(name)) continue;
    try {
      const kept = JSON.parse(JSON.parse(await readFile(`${dir}/${name}`, "utf8")).commitDrafts ?? "{}");
      for (const [key, text] of Object.entries(kept)) {
        if (typeof text === "string" && !found[key]?.includes(text)) found[key] = found[key] ? `${found[key]}\n\n${text}` : text;
      }
    } catch (e) { console.log(`git-panel ${name}: ${e?.message ?? e}`); }
  }
  setShared(DRAFTS, { ...found, ...shared(DRAFTS) });
}

// Whether this mod's block in the layout is inside the `sheet`, where Herdr 0.1.19 draws its own
// Changes bare (`props: { bare: true }`). This one takes no new props: views with the same props
// share `localStorage`, and what the dock was set to is kept there. One walk a draw, from `render()`.
function inSheet() {
  const walk = (node, inside) => {
    if (!node || typeof node !== "object") return null;
    const here = inside || node.id === "sheet";
    if (node.content?.mod === MOD) return here;
    for (const child of node.children ?? []) {
      const found = walk(child, here);
      if (found !== null) return found;
    }
    return null;
  };
  return walk(layout(), false) === true;
}

export default class GitPanel extends View {
  init(_props, cx) {
    // Opened by itself as a popup or a dialog: the menu, the name prompt, the question.
    const p = (_props && typeof _props === "object" && Object.keys(_props).length) ? _props : (props() ?? {});
    const Other = p?.reviewBase || p?.branchPicker ? BranchPicker : p?.failure ? Failure : p?.menu ? Menu : p?.naming ? Naming : p?.confirm ? Confirm : p?.prReview ? PullReview : null;
    if (Other) {
      this.overlay = p?.overlay ?? null;
      if (!checking() && this.overlay) enterOverlay(this.overlay, shared, setShared, p.failure ? { run: RUN, window: true } : RUN);
      this.other = new Other();
      this.other.init(cx);
      return;
    }
    // Props { root, on } pin the folder shown, whatever has the focus: for a test window. Read
    // here and kept: after an `await`, `props()` and `localStorage` may answer for another
    // copy, the one that drew last.
    this.standalone = Boolean(p?.standalone);
    this.pin = (!this.standalone && typeof p?.root === "string") ? { cwd: p.root, on: p.on ?? null } : null;
    this.initialTarget = (typeof p?.root === "string" && p.root) ? { cwd: p.root, on: p.on ?? null } : null;
    this.ownTab = null;
    this.pending = {};
    this.handle = cx.focus_handle();
    this.scroll = VirtualListScrollHandle.new();
    this.refScroll = VirtualListScrollHandle.new();
    this.workScroll = VirtualListScrollHandle.new();
    this.changedScroll = VirtualListScrollHandle.new();
    this.tasks = [];
    this.cost = 0;
    this.paths = new Map();
    this.view = (p?.view ?? localStorage.getItem("view")) === "refs" ? "refs" : "graph";
    const savedMainTab = localStorage.getItem("mainTab");
    this.mainTab = ["git", "github", "gitlab"].includes(savedMainTab) ? savedMainTab : "git";
    const savedSidebarTab = localStorage.getItem("sidebarTab");
    this.sidebarTab = ["work", "graph", "branches", "tags-stashes", "forge"].includes(savedSidebarTab) ? savedSidebarTab : "work";
    this.sidebarForgeProvider = localStorage.getItem("sidebarForgeProvider") === "gitlab" ? "gitlab" : "github";
    this.forgeRemotes = { all: [], github: null, gitlab: null };
    this.forgeRemotesRoot = null;
    this.ghForge = new ForgeController("github");
    this.glForge = new ForgeController("gitlab");
    this.fileView = localStorage.getItem("fileView") === "flat" ? "flat" : "tree";
    this.refGrouped = localStorage.getItem("refGrouped") !== "0";
    this.refSidebar = localStorage.getItem("refSidebar") !== "0";
    this.refScope = "all";
    this.refQuery = "";
    this.graphQuery = "";
    this.graphBranchFilter = null;
    this.refsRev = 0;
    this.refFoldRev = 0;
    this.refHot = null;
    this.refPlanCache = null;
    this.graphFilterCache = null;
    this.refInput = InputState.new({ placeholder: "筛选分支 / 标签 / 贮藏…" });
    this.refInput.on("change", (_e, cx) => { this.refQuery = this.refInput.value(); this.refScroll.scroll_to_item(0); cx.notify(); });
    this.refInput.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.refInput.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.graphInput = InputState.new({ placeholder: "搜索提交 / 作者 / SHA…" });
    this.graphInput.on("change", (_e, cx) => {
      this.graphQuery = this.graphInput.value();
      this.historySearchResults = null;
      this.searchHits = null;
      this.scroll.scroll_to_item(0);
      cx.notify();
    });
    this.graphInput.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.graphInput.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.workFileQuery = "";
    this.workFilterInput = InputState.new({ placeholder: "过滤变更文件…" });
    this.workFilterInput.on("change", (_e, cx) => { this.workFileQuery = this.workFilterInput.value(); this.relist(); this.workScroll.scroll_to_item(0); cx.notify(); });
    this.workFilterInput.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.workFilterInput.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.statusRev = 0;
    this.statsRev = 0;
    this.treeFoldRev = 0;
    this.workPlanCache = null;
    this.changedPlanCache = null;
    this.stagedSet = new Set();
    this.unstagedSet = new Set();
    this.workFolded = new Set();
    this.skipNextWorkClick = false;
    this.loadingMore = false;
    this.historySearchResults = null;
    this.historySearching = false;
    this.treeFolded = new Set();
    try { this.folded = JSON.parse(localStorage.getItem("folded") ?? "{}") ?? {}; } catch { this.folded = {}; }
    // Which repository is shown for a folder, when it is not the one the folder is in:
    // { folder's key: top folder }. And who writes commit messages.
    try { this.choice = JSON.parse(localStorage.getItem("choice") ?? "{}") ?? {}; } catch { this.choice = {}; }
    this.savedWriterId = localStorage.getItem("writer");
    this.modelCatalog = null;
    this.sessionAgent = null;
    this.modelsLoadedFor = undefined;
    this.writer = write.writer(this.savedWriterId).id;
    const split = Number(localStorage.getItem("split"));
    this.split = split > 0 && split < 1 ? split : null;
    const savedWorkW = Number(localStorage.getItem("workWidth"));
    this.workWidth = Number.isFinite(savedWorkW) && savedWorkW >= 280 ? savedWorkW : null;
    const savedRefW = Number(localStorage.getItem("refWidth"));
    this.refWidth = Number.isFinite(savedRefW) && savedRefW >= 170 ? savedRefW : null;
    this.colDragging = null;
    this.worktrees = [];
    this.wtStamp = "";
    this.prewarmedKey = "";
    this.surveys = new Map();
    this.bad = new Set();
    this.drafts = new Map(); // what this view did to a message: { revision, generated?, suggestion? }
    this.writers = new Map();
    this.message = "";
    this.input = TextareaState.new({ placeholder: "Commit message" });
    this.input.set_auto_grow(1, 9);
    this.input.on("change", (_e, cx) => {
      if (!this.draftKey) return;
      this.setDraft(this.draftKey, this.input.value());
      cx.notify();
    });
    // Enter is a new line: a message has a body. Cmd+Enter commits.
    this.input.on("submit", (e, cx) => { if (e?.secondary) this.commit(cx); });
    this.input.on("focus", (_e, cx) => { this.typing = true; this.commitTyping = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; this.commitTyping = false; cx.notify(); });
    this.reset();
    if (checking()) return;
    if (!shared(DRAFTS)) cx.spawn(takeOldDrafts);
    const initCtx = this.key();
    if (this.hydrateSnap(initCtx)) this.context = initCtx;
    if (this.shows()) {
      this.after(cx, async (cx) => {
        if (this.shows() && (this.key() !== this.context || this.stale) && !this.loading) this.refresh(cx);
      });
    }
    cx.timer.every(TICK, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        try {
          // Just shown for this command, it holds no repository yet, or the last folder's.
          if (c !== "refresh") {
            if (this.key() !== this.context) this.refresh(cx);
            for (let i = 0; i < 100 && !this.root && !this.error; i++) await cx.sleep(50);
          }
          if (c === "refresh") { this.stale = true; this.refresh(cx); }
          else if (c === "fetch") this.ask({ op: "fetch" }, cx);
          else if (c === "pull") this.pull(cx);
          else if (c === "push") this.push(cx);
          else if (c === "write") this.generate(cx);
          else if (c === "branches") this.branches();
        } catch (e) { console.log(`git-panel command error: ${e?.message ?? e}`); }
        cx.notify();
      }
    });
  }

  close() {
    if (!checking() && this.overlay) leaveOverlay(this.overlay, shared, setShared);
    this.other?.close?.();
    this.turn = (this.turn ?? 0) + 1;
    for (const w of this.watches ?? []) w?.cancel?.();
    this.watches = [];
    this.watching = null;
    for (const h of [this.scroll, this.refScroll, this.workScroll, this.changedScroll, this.refInput, this.graphInput, this.workFilterInput, this.input]) {
      h?.release?.();
    }
    this.ghForge?.close?.();
    this.glForge?.close?.();
    this.other?.close?.();
  }

  where() {
    if (this.pin) return this.pin;
    const loc = location();
    if (loc?.on && !loc.cwd) {
      const rh = shared("herdr.remoteHomes");
      if (rh && typeof rh[loc.on] === "string" && rh[loc.on]) return { ...loc, cwd: rh[loc.on] };
    }
    if (!loc?.cwd && this.standalone && this.initialTarget && (loc?.on ?? null) === (this.initialTarget.on ?? null)) return this.initialTarget;
    return loc;
  }

  // Whether this copy is on screen. One pinned to a folder is a test window, which is not in
  // the layout: without this it read only while the layout's own panel was shown.
  shows() {
    return isGitPanelVisible({
      pin: this.pin,
      standalone: this.standalone,
      ownTab: this.ownTab,
      layoutVisible: visible(),
      activeSpace: spaces().find((s) => s.active) ?? null,
      allPanes: panes(),
      modName: MOD,
    });
  }

  // The folder the pane is in, and the repository chosen for it when one was.
  folder() { return JSON.stringify(this.where()); }

  key() { const at = this.folder(); return `${at}|${this.choice[at] ?? ""}`; }

  // Something to remember, written at the next draw (see `pin` in init for why not here).
  remember(name, value) { this.pending[name] = value; }

  get writing() { return this.writers.get(this.draftKey); }

  draftText(key) { return shared(DRAFTS)?.[key] ?? ""; }

  showDraft(key) {
    this.draftKey = key;
    const text = this.draftText(key);
    if (text !== this.input.value()) this.input.set_value(text);
    this.message = text;
  }

  setDraft(key, text) {
    const { [key]: was = "", ...others } = shared(DRAFTS) ?? {};
    if (text !== was) {
      const draft = this.drafts.get(key) ?? { revision: 0 };
      draft.revision++;
      this.drafts.set(key, draft);
      setShared(DRAFTS, text ? { ...others, [key]: text } : others);
    }
    if (key === this.draftKey) this.showDraft(key);
  }

  // A generated message goes in, in the field as typing would: undo brings back what was there.
  fill(key, text) {
    const draft = this.drafts.get(key);
    delete draft.suggestion;
    draft.generated = text;
    if (key === this.draftKey) {
      this.input.set_selected_range({ start: 0, end: this.input.value().length });
      this.input.replace(text);
    }
    this.setDraft(key, text);
  }

  useGenerated() {
    const text = this.drafts.get(this.draftKey)?.suggestion;
    if (text) this.fill(this.draftKey, text);
  }

  // Nothing is known about the repository shown: another one is, or none.
  reset() {
    this.context = null; this.root = null; this.on = null; this.common = null; this.state = null;
    this.status = git.parseStatus(""); this.heads = []; this.remotes = []; this.tags = []; this.stashes = []; this.worktrees = []; this.remoteNames = [];
    this.wtStamp = "";
    this.stats = { staged: {}, unstaged: {} };
    this.commits = []; this.rows = []; this.width = 1; this.index = new Map(); this.pills = new Map();
    this.baseCommits = [];
    this.limit = PAGE; this.more = false; this.paged = null; this.stamp = null; this.remoteSig = ""; this.shallowSig = ""; this.sampledTips = []; this.loadedWindow = 0; this.loadedLimit = 0; this.partialStatus = false; this.partialRefs = false; this.stashStamp = null;
    this.ctxGen = (this.ctxGen ?? 0) + 1;
    this.windowGen = (this.windowGen ?? 0) + 1;
    this.loadMoreSeq = (this.loadMoreSeq ?? 0) + 1;
    this.refsRev = (this.refsRev ?? 0) + 1;
    this.statusRev = (this.statusRev ?? 0) + 1;
    this.statsRev = (this.statsRev ?? 0) + 1;
    this.refPlanCache = null; this.graphFilterCache = null; this.graphBranchFilter = null;
    this.workPlanCache = null; this.changedPlanCache = null;
    this.stagedSet = new Set(); this.unstagedSet = new Set();
    this.historySearchResults = null; this.searchHits = null; this.historySearching = false; this.loadingMore = false;
    for (const fg of [this.ghForge, this.glForge]) {
      if (!fg) continue;
      fg.items = []; fg.selectedKey = null; fg.detail = null; fg.loadedKey = ""; fg.error = null;
      fg.creating = false; fg.configuring = false; fg.landing.close(); fg.agentPick = null; fg.diffPreview = "";
    }
    this.sel = null; this.detailClosed = false; this.details = new Map(); this.empty = null; this.offer = null; this.wanted = null;
    this.treeFolded = new Set(); this.workFolded = new Set();
    this.job = null;
    this.error = null; this.note = null; this.busy = null; this.stale = true; this.last = 0;
    this.refreshFailures = 0;
    this.refreshNote = null; // ↻ spoke of the repository that was shown
    this.turn = (this.turn ?? 0) + 1;
    this.hub = null; this.hubAt = 0; this.hubRoot = null;
    for (const w of this.watches ?? []) w?.cancel?.();
    this.watches = []; this.watching = null;
  }

  // A task begun while the panel is drawn. Its first step would run inside the draw itself,
  // where asking for another draw is refused, and that ends the task: so it waits one step.
  // A sleep, not `await null`: that continuation waits in the job queue every mod shares and
  // can run under another mod, which would then own what it makes. A sleep resumes as this one.
  // Not in a check: it ends before the sleep does, and would warn of a stranded task.
  after(cx, body) {
    if (checking()) return;
    cx.spawn(async (cx) => { await cx.sleep(0); await body(cx); });
  }

  tick(cx) {
    const now = Date.now();
    if (this.busy && now - this.busyAt > BUSY_MOST) { this.busy = null; cx.notify(); }
    for (const [key, job] of this.writers) {
      if (now - job.at > BUSY_MOST * 1.5) { this.writers.delete(key); cx.notify(); }
    }
    // While Herdr is not the active app nothing is read or asked of GitHub: a watch only marks
    // the panel stale, and the first tick with Herdr active again reads at once. A request or a
    // command still runs, and reads after it (`act()`, `refresh`): it doesn't wait for a tick.
    // `app` is Herdr's `window()`: the name `window` is the drawing one (`paint_path`).
    if (app()?.active === false) { this.away = true; return; }
    if (this.away) { this.away = false; this.stale = true; }
    if (!this.shows()) return;
    // Scrolled to the end with the scrollbar, which says nothing as it moves: the wheel does
    // (`graph()`), and this is for the rest.
    if (this.mainTab === "git" && this.view === "graph" && !this.getGraphIndices() && this.nearEnd()) this.loadMore(cx);
    // A read that took long is not started again at once: in a big repository an agent at
    // work changes files all the time, and the reads would run back to back.
    // Context switch (Space / repo changed) ALWAYS bypasses the previous repo's cost throttle!
    if (this.key() !== this.context) { this.refresh(cx); return; }
    if (now - this.last < pollThrottleMs(this.cost)) return;
    if (this.stale || now - this.last > (this.on ? THERE_EVERY : HERE_EVERY)) this.refresh(cx);
    this.peek(now, cx);
    if (this.root && now - this.hubAt > (!this.hub?.repo ? HUB_AGAIN : this.hub.running ? HUB_RUNNING : HUB_EVERY)) this.readHub(cx);
    if (this.note && !this.note.error && now - this.note.at > NOTE_FOR) { this.note = null; cx.notify(); }
  }

  // Changes under the folder make the next tick read again. Only on this machine: another
  // one's folder can't be watched, and is read on a timer.
  watch(cx) {
    if (this.on || !this.root || this.watching === this.root) return;
    const root = this.root, dirs = [root];
    // A worktree keeps its refs in its repository's folder, which is somewhere else.
    if (this.common && !this.common.startsWith(`${root}/`)) dirs.push(this.common);
    // `turn` ends the loops of an earlier watch of the same folder: left alone, coming back
    // to a repository would add a loop every time.
    const turn = (this.turn = (this.turn ?? 0) + 1);
    this.watching = root;
    dirs.forEach((dir, i) => cx.spawn(async () => {
      try {
        while (this.turn === turn) {
          this.watches[i] = watchFolder(dir);
          await this.watches[i];
          if (this.turn === turn) this.stale = true;
        }
      } catch { if (this.turn === turn) this.watching = null; }
    }));
  }

  hydrateSnap(context) {
    const snap = repoSnapCache.get(context);
    if (!hydrateRepoSnap(this, snap)) return false;
    this.showDraft(JSON.stringify([snap.on ?? null, snap.root]));
    this.relist();
    return true;
  }

  saveSnap(context) {
    if (!this.root) return;
    const snap = serializeRepoSnap(this);
    lruSnapSet(context, snap);
    lruRootSnapSet(this.on, this.root, snap);
    if (this.on && !checking()) {
      const payload = JSON.stringify(serializeRepoSnapForDisk(this));
      mkdir(`${appHome()}/data/git-panel/snap-cache`, { recursive: true })
        .then(() => writeFile(snapDiskPath(context), payload, "utf8"))
        .catch(() => {});
    }
  }

  refresh(cx) {
    const { cwd, on } = this.where(), context = this.key();
    const switched = context !== this.context;
    if (!switched && this.loading) { this.again = true; return; }
    if (switched) {
      this.reset();
      this.context = context;
      this.loading = false;
      this.again = false;
      this.cost = 0;
      if (!this.hydrateSnap(context)) this.showDraft(null);
    }
    if (!cwd) { this.stale = false; this.error = "No folder"; cx.notify(); return; }
    const reqId = (this.reqSeq = (this.reqSeq ?? 0) + 1);
    this.loading = true; this.stale = false; this.last = Date.now();
    cx.notify();
    cx.spawn(async (cx) => {
      // Tier-2 disk SWR cache hydration (<2ms) for cold remote repo visits
      if (on && !repoSnapCache.has(context)) {
        try {
          const parsed = JSON.parse(await readFile(snapDiskPath(context), "utf8"));
          const snap = deserializeRepoSnapFromDisk(parsed);
          if (snap && this.key() === context && this.reqSeq === reqId && !this.root && hydrateRepoSnap(this, snap)) {
            this.showDraft(JSON.stringify([snap.on ?? null, snap.root]));
            this.relist();
            lruSnapSet(context, snap);
            cx.notify();
          }
        } catch {}
      }
      try { await this.read(cwd, on, context, reqId, cx); }
      catch (e) { if (this.key() === context && this.reqSeq === reqId) this.error = formatRefreshError(e, on); }
      if (this.reqSeq !== reqId) return;
      this.loading = false; this.cost = Date.now() - this.last;
      // A ↻ that came during this read reads again now, not at a throttled tick.
      if (this.again) { this.again = false; this.stale = true; if (this.refreshNote?.state === "running") this.refresh(cx); }
      this.finishRefreshNote(cx);
      cx.notify();
      if (this.key() === context) this.watch(cx);
    });
  }

  noteRefreshError(err, on) {
    const manual = this.refreshNote?.state === "running";
    const transient = isTransientRefreshError(err);
    this.refreshFailures = (this.refreshFailures ?? 0) + 1;
    if (!manual && transient && this.refreshFailures < 2) return;
    this.note = { error: formatRefreshError(err, on), at: Date.now(), source: "refresh" };
  }

  async read(cwd, on, context, reqId, cx) {
    const origCtxGen = this.ctxGen;
    const origWindowGen = this.windowGen ?? 0;
    const stale = () => this.ctxGen !== origCtxGen || this.key() !== context || (reqId != null && this.reqSeq !== reqId);
    const folder = this.folder(), chosen = this.choice[folder];
    const probeTarget = chosen ?? cwd;
    const rootHint = (!this.root && on) ? findRepoRootSnap(on, probeTarget) : null;
    const hintWin = Number(rootHint?.loadedWindow ?? rootHint?.loadedLimit) || 0;
    const limit = Math.min(MOST, Math.max(this.limit, this.loadedWindow || 0, hintWin));
    let at, status, refs, stashes, remotes, worktreesRes, coldLog;
    let snapRemoteSig = "";
    let snapShallowSig = "";
    let snapSampledTips = null;
    // 1-RTT batched remote snapshot (collapses probe + 6 parallel git execs + conditional log into ONE SSH round-trip!)
    let usedRemoteBatch = false;
    if (on) {
      const sameRootLikely = Boolean(this.root && (probeTarget === this.root || probeTarget.startsWith(`${this.root}/`)));
      const hintUsable = Boolean(rootHint && !rootHint.partialRefs && (rootHint.loadedWindow || 0) >= limit && rootHint.remoteSig);
      const knownSig = (this.stamp && !this.partialRefs && sameRootLikely && this.loadedWindow >= limit && this.remoteSig)
        ? this.remoteSig
        : (hintUsable ? rootHint.remoteSig : "");
      try {
        const snap = await batchGitSnapshot(probeTarget, on, { limit, wantLog: true, knownSig, execFn: exec });
        if (stale()) return;
        if (snap.ok) {
          usedRemoteBatch = true;
          at = snap.at;
          status = snap.status;
          refs = snap.refs;
          stashes = snap.stashes;
          remotes = snap.remotes;
          worktreesRes = snap.worktrees;
          coldLog = snap.log;
          snapRemoteSig = snap.remoteSig || "";
          snapShallowSig = snap.shallowSig || "";
          snapSampledTips = Array.isArray(snap.sampledTips) ? snap.sampledTips : null;
          // Confirm repo identity before reusing (on, root) history window across subdirectories of the same repo!
          if (!this.root && rootHint && snap.at.root === rootHint.root) {
            hydrateRepoSnap(this, rootHint);
          }
        } else if (snap.reason === "not_repo") {
          usedRemoteBatch = true;
          at = null;
        } else if (snap.reason === "retry") {
          // History moved concurrently during git log: preserve previous valid graph & retry on next tick.
          this.stale = true;
          return;
        } else if (snap.reason === "subcmd_error") {
          // Confirmed permission/IO/subcommand error: never fall through to unchecked fallback or report "Not a git repository".
          if (this.root) {
            this.noteRefreshError(snap.error || "git snapshot failed", on);
            return;
          }
          const err = new Error(snap.error || "git snapshot failed");
          err.confirmedSubcmdError = true;
          throw err;
        } else {
          // Protocol/truncated frame error -> fall back cleanly to validated probe/local path
          usedRemoteBatch = false;
        }
      } catch (err) {
        if (stale()) return;
        if (err?.confirmedSubcmdError) throw err;
        if (this.root) {
          this.noteRefreshError(err, on);
          return;
        }
        usedRemoteBatch = false;
      }
    }
    if (!usedRemoteBatch) {
      at = await ops.probe(probeTarget, on);
      if (stale()) return;
    }
    if (!at) {
      // The repository chosen is gone: back to the folder's own. Or the folder is in none:
      // the first one under it is shown, and the others are in the header's list.
      const under = chosen ? [] : (await ops.below(cwd, on, DEPTH)).filter((d) => !this.bad.has(d));
      if (stale()) return;
      // One that can't be read is not tried again: it would be chosen, fail, and be chosen.
      if (chosen) { this.bad.add(chosen); delete this.choice[folder]; } else if (under.length) this.choice[folder] = under[0];
      if (chosen || under.length) { this.remember("choice", JSON.stringify(this.choice)); this.stale = true; return; }
      const was = this.context; this.reset(); this.context = was; this.stale = false; this.last = Date.now(); this.error = "Not a git repository"; return;
    }
    this.survey(cwd, on, folder);
    const ask = (args) => exec("git", [...git.READ, ...args], { cwd: at.root, on, timeout: 30000 });
    const rootChanged = at.root !== this.root;
    if (!usedRemoteBatch) {
      [status, refs, stashes, remotes, worktreesRes, snapShallowSig] = await Promise.all([
        ask(git.statusArgs), ask(git.refArgs), ask(git.stashArgs), ask(["remote"]),
        ask(["worktree", "list", "--porcelain"]).catch(() => ({ code: 1, stdout: "" })),
        readShallowSig(at.root, on, exec, { platform: app()?.platform }),
      ]);
      if (stale()) return;
      if (refs.code !== 0 || stashes.code !== 0 || remotes.code !== 0 || worktreesRes.code !== 0) {
        if (this.root) {
          this.noteRefreshError("git metadata read failed", on);
          return;
        }
        throw new Error(refs.stderr?.trim() || stashes.stderr?.trim() || remotes.stderr?.trim() || worktreesRes.stderr?.trim() || "git metadata read failed");
      }
    }
    if (status.code !== 0) throw new Error(status.stderr.trim() || "git status failed");
    if (stale()) return;
    const st = git.parseStatus(status.stdout), dirty = st.staged.length + st.unstaged.length > 0;
    const sampledTips = snapSampledTips ?? extractSampledTips(refs.stdout, st.oid);
    const logStamp = `${git.hash(refs.stdout)}:${st.oid}:${st.branch}:${snapShallowSig}`;
    const stashStamp = String(git.hash(stashes.stdout));
    const wtStamp = String(git.hash(worktreesRes?.stdout ?? ""));
    let log = coldLog;
    const needHistory = logStamp !== this.stamp || this.partialRefs || rootChanged || this.loadedWindow < limit;
    if (!log && needHistory) {
      if (sampledTips.length === 0) {
        // 0-commit empty repo: avoid `git log HEAD` exit-128 so stamp establishes on turn 1.
        log = { code: 0, stdout: "" };
      } else {
        const pinned = await runPinnedGitLog({
          root: at.root,
          on,
          tips: sampledTips,
          skip: 0,
          limit,
          expectedShallowSig: snapShallowSig,
          execFn: exec,
          platform: app()?.platform,
        });
        if (stale()) return;
        if (pinned.shallowChanged) {
          this.stale = true;
          return;
        }
        log = { code: pinned.code, stdout: pinned.stdout };
      }
    }
    if (rootChanged && log && log.code !== 0) {
      // Repo identity changed and history read failed: NEVER mix old repo's graph/refs/tips with new repo's root/status!
      const was = this.context;
      this.reset();
      this.context = was;
      this.stale = false;
      this.last = Date.now();
      throw new Error("git log failed");
    }
    if (rootChanged) {
      this.details = new Map();
      this.sel = null;
    }
    this.root = at.root; this.on = on; this.common = at.common; this.state = at.state; this.error = null;
    this.refreshFailures = 0;
    if (this.note?.source === "refresh") this.note = null;
    this.showDraft(JSON.stringify([on ?? null, at.root]));
    this.status = st;
    this.partialStatus = false;
    this.statusRev++;
    this.stagedSet = new Set(st.staged.map((f) => f.path));
    this.unstagedSet = new Set(st.unstaged.map((f) => f.path));
    if (!dirty) { this.stats = { unstaged: {}, staged: {} }; this.statsRev++; }
    this.remoteNames = remotes.stdout.split("\n").filter(Boolean);
    if (stashStamp !== this.stashStamp || rootChanged) {
      this.stashes = git.parseStashes(stashes.stdout);
      this.stashStamp = stashStamp;
      this.refsRev++;
      this.refPlanCache = null;
    }
    if (wtStamp !== this.wtStamp || rootChanged) {
      this.worktrees = worktreesRes?.code === 0 ? git.parseWorktrees(worktreesRes.stdout, at.root) : [];
      this.wtStamp = wtStamp;
      this.refsRev++;
      this.refPlanCache = null;
    }
    if (log) {
      if (log.code === 0) {
        const r = git.parseRefs(refs.stdout, this.remoteNames);
        this.heads = r.heads; this.remotes = r.remotes; this.tags = r.tags.sort((a, b) => b.time - a.time);
        this.partialRefs = false;
        const windowGrew = !rootChanged && (this.windowGen ?? 0) !== origWindowGen;
        if (windowGrew) {
          // Preserve larger loadMore() window; never truncate back to a smaller in-flight read() limit!
          this.updateWorkRow(dirty);
          if (logStamp !== this.stamp) this.stale = true;
        } else {
          this.history(git.parseLog(log.stdout), dirty, limit);
          this.stamp = logStamp;
          this.shallowSig = snapShallowSig;
          this.sampledTips = sampledTips;
          this.limit = limit;
          this.loadedWindow = limit;
          this.loadedLimit = limit;
          if (snapRemoteSig) this.remoteSig = snapRemoteSig;
        }
        this.refsRev++;
        this.refPlanCache = null;
        this.graphFilterCache = null;
      } else {
        // git log failed: preserve existing graph and do NOT advance stamp so next refresh retries
        this.updateWorkRow(dirty);
      }
    } else {
      // Fast path: ONLY dirty changed -> update WORK row in <0.1ms with 0 git log & 0 parseRefs!
      if (snapRemoteSig) this.remoteSig = snapRemoteSig;
      if (snapShallowSig) this.shallowSig = snapShallowSig;
      if (sampledTips.length) this.sampledTips = sampledTips;
      this.updateWorkRow(dirty);
    }
    this.saveSnap(context);
    const dirtyCount = st.staged.length + st.unstaged.length;
    if (dirty && dirtyCount <= NUMSTAT_AUTO_MAX && cx) {
      const rRoot = at.root;
      cx.spawn(async (cx) => {
        const [u, s] = await Promise.all([
          st.unstaged.length ? ask(["diff", "--numstat", "-z", "--no-renames"]).catch(() => ({ stdout: "" })) : Promise.resolve({ stdout: "" }),
          st.staged.length ? ask(["diff", "--cached", "--numstat", "-z", "--no-renames"]).catch(() => ({ stdout: "" })) : Promise.resolve({ stdout: "" }),
        ]);
        if (stale() || this.root !== rRoot) return;
        this.stats = { unstaged: git.parseNumstat(u.stdout), staged: git.parseNumstat(s.stdout) };
        this.statsRev++;
        this.relist();
        this.saveSnap(context);
        cx.notify();
      });
    }
    // What was selected may be gone: a commit rewritten, the last change committed.
    if (this.offer && this.offer.branch !== st.branch) this.offer = null;
    if (this.sel?.kind === "work" && !dirty && !this.offer) this.sel = null;
    // Of two commits compared, the one still there stays selected by itself.
    if (this.sel?.kind === "commit" && this.sel.other && !this.index.has(this.sel.other)) this.sel = { kind: "commit", sha: this.sel.sha };
    if (this.sel?.kind === "commit" && !this.index.has(this.sel.sha)) this.sel = this.sel.other ? { kind: "commit", sha: this.sel.other } : null;
    if (this.sel?.kind === "stash" && !this.stashes.some((s) => s.sha === this.sel.sha)) this.sel = null;
    if (!this.sel) this.sel = dirty ? { kind: "work" } : st.oid && this.index.has(st.oid) ? { kind: "commit", sha: st.oid } : null;
    if (this.sel?.kind === "commit") this.load(this.sel.sha);
    this.relist();
    this.between();
  }

  // The repositories there are to choose from, for the folder the pane is in: the one it is
  // in, those that one is inside of, and those under it. Looked for once in a while, apart
  // from the reading of the one shown.
  survey(cwd, on, folder) {
    const had = this.surveys.get(folder);
    if (had && Date.now() - had.at < SURVEY_EVERY) return;
    const entry = had ?? { repos: [] };
    entry.at = Date.now(); entry.on = on;
    this.surveys.set(folder, entry);
    if (this.surveys.size > 30) this.surveys.delete(this.surveys.keys().next().value);
    this.spawn(async (cx) => {
      try {
        if (on) {
          const began = Date.now();
          const res = await batchSurveyAndPeek(cwd, on, DEPTH, PEEK_MOST, exec);
          entry.base = res.base || cwd;
          entry.repos = res.repos;
          const states = {};
          for (const [rRoot, raw] of res.rawStates.entries()) {
            if (raw) states[rRoot] = stands(git.parseStatus(raw));
          }
          entry.states = states;
          entry.peekedAt = Date.now();
          entry.peekCost = Date.now() - began;
          cx.notify();
          return;
        }
        const here = (await ops.probe(cwd, on))?.root ?? null, base = here ?? cwd;
        const [outside, inside] = await Promise.all([here ? ops.around(here, on) : [], ops.below(base, on, DEPTH)]);
        entry.base = base;
        entry.repos = [...outside.map((root) => ({ root, kind: "around" })), ...(here ? [{ root: here, kind: "here" }] : []), ...inside.map((root) => ({ root, kind: "inside" }))];
      } catch { /* the list stays as it was */ }
      cx.notify();
    });
  }

  // How each of the folder's repositories stands, for the strip and the list: { root: { branch,
  // changes, ahead, behind } }. The one shown is read with the panel; the others here, once in
  // a while and only while the panel is on screen (`tick()`).
  peek(now, cx) {
    const survey = this.surveys.get(this.folder());
    if (!survey || survey.repos.length < 2 || survey.peeking) return;
    if (now - (survey.peekedAt ?? 0) < Math.max(PEEK_EVERY, (survey.peekCost ?? 0) * 10)) return;
    survey.peeking = true;
    const on = survey.on ?? null, roots = survey.repos.slice(0, PEEK_MOST).map((r) => r.root);
    cx.spawn(async (cx) => {
      const began = Date.now(), states = {};
      try {
        for (let i = 0; i < roots.length; i += PEEK_AT_ONCE) {
          await Promise.all(roots.slice(i, i + PEEK_AT_ONCE).map(async (root) => {
            try {
              const r = await exec("git", [...git.READ, ...git.statusArgs], { cwd: root, on, timeout: 10000 });
              if (r.code === 0) states[root] = stands(git.parseStatus(r.stdout));
            } catch { /* left out: the list shows it without */ }
          }));
        }
      } finally {
        survey.states = states; survey.peekedAt = Date.now(); survey.peekCost = Date.now() - began; survey.peeking = false;
      }
      cx.notify();
    });
  }

  // What is known of how the folder's repositories stand, the one shown as read just now.
  states(survey) {
    const out = { ...(survey?.states ?? {}) };
    if (this.root) out[this.root] = stands(this.status);
    return out;
  }

  // Shows another of the folder's repositories (`to`: its top folder).
  choose(to) {
    const folder = this.folder(), survey = this.surveys.get(folder);
    // The folder's own is the default: choosing it is choosing nothing.
    if (survey?.repos.some((r) => r.kind === "here" && r.root === to)) delete this.choice[folder]; else this.choice[folder] = to;
    this.remember("choice", JSON.stringify(this.choice));
    this.stale = true;
  }

  // The rows of the graph, from the commits read (`limit`: as many as were asked for). What is
  // not committed yet is a row of its own on top, hanging from HEAD.
  history(commits, dirty, limit) {
    const head = this.status.oid;
    this.more = commits.length >= limit && limit < MOST;
    this.paged = limit;
    this.baseCommits = commits.slice();
    if (dirty && head) commits.unshift({ sha: WORK, parents: [head], loose: true, subject: "Uncommitted changes", time: 0, author: "" });
    const placed = lanes(commits);
    this.commits = commits; this.rows = placed.rows; this.width = Math.max(1, Math.min(placed.width, LANES));
    this.index = new Map(commits.map((c, i) => [c.sha, i]));
    this.graphFilterCache = null;
    // What points at each commit: a local branch and its remote one in the same place are one.
    const pills = new Map(), add = (sha, pill) => { if (!pills.has(sha)) pills.set(sha, []); pills.get(sha).push(pill); };
    const remoteShaByName = new Map();
    for (let i = 0; i < this.remotes.length; i++) remoteShaByName.set(this.remotes[i].name, this.remotes[i].sha);
    const synced = new Set();
    for (const h of this.heads) {
      const same = Boolean(h.upstream && remoteShaByName.get(h.upstream) === h.sha);
      if (same) synced.add(h.upstream);
      add(h.sha, { kind: "head", name: h.name, current: h.name === this.status.branch, synced: same });
    }
    for (const r of this.remotes) if (!synced.has(r.name)) add(r.sha, { kind: "remote", name: r.name });
    for (const t of this.tags) add(t.sha, { kind: "tag", name: t.name });
    if (head && !this.status.branch) add(head, { kind: "detached", name: "HEAD", current: true });
    for (const list of pills.values()) list.sort((a, b) => Number(Boolean(b.current)) - Number(Boolean(a.current)));
    this.pills = pills;
  }

  updateWorkRow(dirty) {
    const head = this.status.oid;
    const hasWork = this.commits[0]?.sha === WORK;
    const wantWork = Boolean(dirty && head);
    if (hasWork === wantWork) return;
    const base = this.baseCommits.length ? this.baseCommits : this.commits.filter((c) => c.sha !== WORK);
    const next = base.slice();
    if (wantWork) next.unshift({ sha: WORK, parents: [head], loose: true, subject: "Uncommitted changes", time: 0, author: "" });
    const placed = lanes(next);
    this.commits = next; this.rows = placed.rows; this.width = Math.max(1, Math.min(placed.width, LANES));
    this.index = new Map(next.map((c, i) => [c.sha, i]));
    this.graphFilterCache = null;
  }

  // A commit's message and files (a stash is a commit too), read once. `base`: the files
  // that differ between that commit and this one instead, kept under both their names.
  load(sha, stash, base) {
    const key = base ? `${base}..${sha}` : sha;
    if (this.details.has(key)) return;
    const root = this.root, on = this.on, entry = { loading: true };
    this.details.set(key, entry);
    if (this.details.size > 60) this.details.delete(this.details.keys().next().value);
    const ask = (args) => exec("git", [...git.READ, ...args], { cwd: root, on, timeout: 30000 });
    this.spawn(async (cx) => {
      try {
        const hitCommit = this.searchHits?.commits?.[this.searchHits?.index?.get(sha)];
        const parents = base ? [base] : stash ? [`${sha}^1`] : (this.commits[this.index.get(sha)] ?? hitCommit)?.parents ?? [];
        let from = parents[0];
        if (!from) {
          // A first commit is compared with nothing: git's empty tree.
          this.empty ??= (await ask(["hash-object", "-t", "tree", "/dev/null"])).stdout.trim();
          from = this.empty;
        }
        const [body, names, stats, line] = await Promise.all([
          base ? null : ask(["show", "-s", "--format=%B", sha]),
          ask(["diff", "--name-status", "-z", "--no-renames", from, sha]),
          ask(["diff", "--numstat", "-z", "--no-renames", from, sha]),
          base ? ask(["merge-base", "--is-ancestor", base, sha]) : null,
        ]);
        if (base && names.code !== 0) throw new Error(names.stderr.trim() || "git diff failed");
        // Git answers 1 when the older commit is not behind the newer one: the two are on
        // separate lines of history, and the diff also undoes what only the older one has.
        entry.apart = line?.code === 1;
        const counts = git.parseNumstat(stats.stdout);
        entry.files = git.parseNameStatus(names.stdout).map((f) => ({ ...f, ...(counts[f.path] ?? {}) }));
        entry.body = body?.stdout.trim() ?? "";
        if (stash) {
          // The files git didn't have yet are in a commit of their own, when there were any.
          const extra = await ask(["rev-parse", "-q", "--verify", `${sha}^3`]);
          if (extra.code === 0) {
            const list = await ask(["ls-tree", "-r", "-z", "--name-only", `${sha}^3`]);
            for (const path of list.stdout.split("\0").filter(Boolean)) entry.files.push({ path, mark: "U", untracked: true });
          }
        }
      } catch (e) { entry.error = String(e?.message ?? e); }
      entry.loading = false;
      this.relist();
      if (this.wanted?.key === key) this.first();
      cx.notify();
    });
  }

  // Starts a task from where there is no cx to start one with: the next draw does (every
  // caller asks for one).
  spawn(body) { this.tasks.push(body); }

  readHub(cx) {
    if (this.hubBusy || !this.root) return;
    const root = this.root, on = this.on;
    this.hubBusy = true; this.hubAt = Date.now();
    cx.spawn(async (cx) => {
      try {
        const repo = this.hubRoot === root && this.hub?.repo ? this.hub.repo : await hub.repo(root, on);
        const data = repo ? await hub.read(root, on, repo.spec) : {};
        if (this.root === root) { this.hub = { repo, ...data }; this.hubRoot = root; cx.notify(); }
      } catch { /* no marks */ }
      this.hubBusy = false;
    });
  }

  // The open pull request of a branch. One from a fork (the person's own, when this
  // repository is a fork) counts only when it is of the commit the branch, or its upstream,
  // is at: a branch of the same name somewhere else is not this one.
  pullOf(h) {
    const upstream = h.upstream ? this.remotes.find((r) => r.name === h.upstream)?.sha : null;
    return (this.hub?.prs ?? []).find((p) => p.branch === h.name && (!p.cross || p.oid === h.sha || (upstream && p.oid === upstream))) ?? null;
  }

  // What every request and menu needs to know about the repository as it is shown.
  about() {
    return { root: this.root, on: this.on, branch: this.status.branch, head: this.status.oid, remotes: this.remoteNames, hub: this.hub?.repo?.url ?? null };
  }

  // Runs a request, from a button here or left by a menu or a dialog.
  ask(r, cx) {
    if (!this.root) return;
    const request = { root: this.root, on: this.on, ...r };
    cx.spawn(async (cx) => { await this.act(request, cx); cx.notify(); });
  }

  async act(r, cx) {
    if (r.op === "failure") {
      const repo = hub.runRepo(r.run, this.hub?.repo?.url);
      if (repo) openOverlay({ mod: MOD, kind: "window", key: "git-graph.failure", width: 0.65, height: 0.67,
        props: { failure: { root: r.root, on: r.on, repo, run: r.run } } });
      else if (/^https:\/\//.test(r.run?.url || "")) cx.open_url(r.run.url);
      return;
    }
    if (r.op === "copy") { cx.write_to_clipboard(String(r.text ?? "")); this.say("Copied"); return; }
    if (r.op === "url") { if (/^https:\/\//.test(r.url ?? "")) cx.open_url(r.url); return; }
    if (r.op === "edit") { this.edit(r.path); return; }
    if (r.op === "reveal-file" && this.root && r.path) {
      const fullPath = `${this.root.replace(/\/+$/, "")}/${String(r.path).replace(/^\/+/, "")}`;
      setShared("file-explorer.reveal", { path: fullPath, on: this.on ?? null, at: Date.now() });
      run("layout.select", { stack: "panel-body", child: "files" });
      run("layout.show", { id: "panel" });
      return;
    }
    if (r.op === "reveal-finder" && this.root && r.path) {
      if (this.on) {
        const fullPath = `${this.root.replace(/\/+$/, "")}/${String(r.path).replace(/^\/+/, "")}`;
        setShared("file-explorer.reveal", { path: fullPath, on: this.on, at: Date.now() });
        run("layout.select", { stack: "panel-body", child: "files" });
        run("layout.show", { id: "panel" });
      } else {
        const fullPath = `${this.root.replace(/\/+$/, "")}/${String(r.path).replace(/^\/+/, "")}`;
        const c = resolveRevealInFinderCommand(fullPath, app()?.platform || "macos");
        if (c) await exec(c.command, c.args, { timeout: 4000 }).catch(() => {});
      }
      return;
    }
    if (r.op === "choose-review-base") { this.branches(r); return; }
    if (r.op === "review-branch") {
      this.pane(DIFF, { root: this.root, source: { kind: "branch", branch: r.branch, base: r.base } }, r.tab);
      return;
    }
    if (r.op === "show") { this.go(r.sha, true); return; }
    if (r.op === "compare") {
      // With the commit that was selected when the menu opened, if both are still shown. The
      // menu's choice is a command, where a click on a row only selects: Git Diff opens on
      // the first file that differs, in the tab the menu was opened in.
      if (!this.index.has(r.sha) || !this.index.has(r.with) || r.sha === r.with) return;
      this.pick({ kind: "commit", sha: r.with, other: r.sha });
      const p = this.pair();
      this.wanted = { key: `${p.from.sha}..${p.to.sha}`, tab: r.tab ?? null };
      if (this.details.get(this.wanted.key)?.loading === false) this.first();
      return;
    }
    if (r.op === "pick-branch") { await this.pickBranch(r, cx); return; }
    if (r.op === "repo") { this.choose(r.to); this.refresh(cx); return; }
    if (r.op === "open-checkout") { await this.openCheckout(r, cx); return; }
    if (r.op === "worktree-open-tab") {
      const sp = (spaces() ?? []).find((s) => s.active);
      run("tab.new", { name: r.name || base(r.path) || "Worktree", space: sp?.id, folder: r.path });
      this.say(`已在新标签页打开 ${base(r.path)}`);
      return;
    }
    if (r.op === "worktree-open-space") {
      run("space.new", { folder: r.path, ...(this.on ? { machine: this.on } : {}) });
      this.say(`已在新 Space 打开 ${base(r.path)}`);
      return;
    }
    if (r.op === "worktree-reveal") {
      if (this.on) {
        setShared("file-explorer.reveal", { path: r.path, on: this.on, at: Date.now() });
        run("tabs-names.toggle-files");
      } else {
        const c = resolveRevealInFinderCommand(r.path, app()?.platform || "macos");
        if (c) await exec(c.command, c.args, { timeout: 4000 }).catch(() => {});
      }
      return;
    }
    if (r.op === "writer") {
      const list = this.modelCatalog?.writers?.length ? this.modelCatalog.writers : write.WRITERS;
      this.writer = write.writer(r.id, list).id;
      this.savedWriterId = this.writer;
      this.remember("writer", this.writer);
      const sw = applyWriterSelection({ writers: this.writers, draftKey: this.draftKey, nextWriterId: this.writer });
      if (sw.cancelled) this.note = null;
      return;
    }
    if (this.busy) { this.note = { error: "Something is still running: try again in a moment", at: Date.now() }; return; }
    this.job = r;
    this.busy = r.op; this.busyAt = Date.now(); this.note = null;
    // Synchronous 1-frame optimistic status update for stage/unstage/discard
    let prevStatus = null;
    if ((r.op === "stage" || r.op === "unstage" || r.op === "discard") && this.status) {
      prevStatus = { ...this.status, staged: [...this.status.staged], unstaged: [...this.status.unstaged] };
      const pSet = Array.isArray(r.paths) ? new Set(r.paths) : (r.path ? new Set([r.path]) : null);
      if (r.op === "stage") {
        const moving = pSet ? this.status.unstaged.filter((f) => pSet.has(f.path)) : [...this.status.unstaged];
        const stagedPaths = new Set(this.status.staged.map((f) => f.path));
        this.status.unstaged = pSet ? this.status.unstaged.filter((f) => !pSet.has(f.path)) : [];
        for (const f of moving) if (!stagedPaths.has(f.path)) this.status.staged.push(f);
      } else if (r.op === "unstage") {
        const moving = pSet ? this.status.staged.filter((f) => pSet.has(f.path)) : [...this.status.staged];
        const unstagedPaths = new Set(this.status.unstaged.map((f) => f.path));
        this.status.staged = pSet ? this.status.staged.filter((f) => !pSet.has(f.path)) : [];
        for (const f of moving) if (!unstagedPaths.has(f.path)) this.status.unstaged.push(f);
      } else if (r.op === "discard" && pSet) {
        this.status.unstaged = this.status.unstaged.filter((f) => !pSet.has(f.path));
      }
      this.stagedSet = new Set(this.status.staged.map((f) => f.path));
      this.unstagedSet = new Set(this.status.unstaged.map((f) => f.path));
      this.statusRev++;
      this.relist();
    }
    cx.notify();
    const key = JSON.stringify([r.on ?? null, r.root]);
    const revision = this.drafts.get(key)?.revision;
    const done = await ops.perform(r);
    if (!done.error && r.op === "commit") {
      this.writers.delete(key);
      const draft = this.drafts.get(key);
      if (draft) delete draft.suggestion;
      if (draft?.revision === revision && this.draftText(key).trim() === r.message) this.setDraft(key, "");
    }
    if (this.job !== r || key !== this.draftKey) return;
    this.job = null; this.busy = null;
    if (done.error) {
      if (prevStatus) {
        this.status = prevStatus;
        this.stagedSet = new Set(this.status.staged.map((f) => f.path));
        this.unstagedSet = new Set(this.status.unstaged.map((f) => f.path));
        this.statusRev++;
        this.relist();
      }
      if (done.confirm) this.openConfirm(done.confirm);
      else this.note = { error: done.error, at: Date.now() };
    } else {
      if (done.note) this.say(done.note);
      // A commit offers its push in the Commit button's place, until something else is chosen.
      if (r.op === "commit") { this.offer = { branch: r.expect?.branch ?? null }; this.sel = { kind: "work" }; }
      if (r.op === "push") this.offer = null;
      // A new branch or tag is somewhere in the graph: show where.
      if ((r.op === "branch" || r.op === "tag") && this.index.has(r.at)) this.pick({ kind: "commit", sha: r.at }, true);
    }
    this.stale = true;
    this.refresh(cx);
    if (!done.error && (r.op === "push" || r.op === "tag-push")) this.hubAt = 0;
  }

  say(text) { this.note = { text, at: Date.now() }; }

  // ↻: reads status, refs, stashes (and the log if they moved) again now, with no network: for
  // a copy another tool writes to (Mutagen, an agent on another machine) that the watch or the
  // timer has not caught yet. A read already running is followed by one more at once.
  manualRefresh(cx) {
    if (!this.where().cwd) return;
    this.refresh(cx);
    this.refreshNote = { state: "running", before: this.note };
    if (!this.loading) this.finishRefreshNote(cx);
  }

  // Ends the ↻ feedback when no read is left of the one it asked for: "✓ 已刷新", or "刷新失败"
  // with the error in its tooltip, for a moment. Only this read's errors count, not an older note.
  finishRefreshNote(cx) {
    const asked = this.refreshNote;
    if (asked?.state !== "running" || this.loading) return;
    const error = this.error || (this.note !== asked.before && this.note?.error) || null;
    const note = error ? { state: "error", error: String(error) } : { state: "done" };
    this.refreshNote = note;
    if (checking()) return;
    cx.spawn(async (cx2) => {
      await cx2.sleep(error ? 4000 : 1600);
      if (this.refreshNote === note) { this.refreshNote = null; cx2.notify(); }
    });
  }

  refreshButton(t) {
    const note = this.refreshNote?.state, running = note === "running";
    const ink = note === "done" ? t.ansi2 : note === "error" ? t.ansi1 : t.muted;
    const tip = note === "error" ? `刷新失败：${this.refreshNote.error}`
      : running ? "正在刷新…"
      : this.on ? `刷新：重新读取 SSH 远程机 ${this.on} 上的 Git 状态（不联网）` : "刷新：重新读取本地 Git 状态（不联网）";
    return h_flex().id("git-refresh").flex_none().h(24).px(note === "done" || note === "error" ? 6 : 5).gap(4).items_center().rounded(6).text_size(11)
      .text_color(ink).tooltip(tip).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(note ? ink : t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); this.manualRefresh(cx); cx.notify(); })
      .when(note !== "done", (e) => e.child(running ? svg(CHROME("spinner")).size(13).flex_none().spin(900) : svg(ICON("refresh")).size(13).flex_none()))
      .when(note === "done", (e) => e.child(div().child("✓ 已刷新")))
      .when(note === "error", (e) => e.child(div().child("刷新失败")));
  }

  current() { return this.heads.find((h) => h.name === this.status.branch) ?? null; }

  branches(review = null) {
    if (!this.root) return;
    const { root, on, branch } = this.about();
    const local = this.heads.map((h) => ({ ...h, ref: "refs/heads/" + h.name, current: h.name === branch, remote: false }));
    const tracks = new Map(local.filter((h) => h.upstream).map((h) => [h.upstream, h]));
    const remote = this.remotes.map((h) => {
      const tracking = tracks.get(h.name);
      return { ...h, ref: "refs/remotes/" + h.name, remote: true, checkedOut: Boolean(tracking?.checkedOut && !tracking.current), ahead: tracking?.ahead, behind: tracking?.behind };
    });
    const recent = (a, b) => Number(Boolean(b.current)) - Number(Boolean(a.current)) || b.time - a.time || a.name.localeCompare(b.name);
    const refs = [...local.sort(recent), ...remote.sort(recent)];
    const target = { root, on, branch, refs };
    if (review) {
      const preferred = ["refs/remotes/origin/main", "refs/heads/main", "refs/remotes/origin/master", "refs/heads/master"];
      const rank = (ref) => preferred.includes(ref) ? preferred.indexOf(ref) : preferred.length;
      target.refs = refs.sort((a, b) => rank(a.ref) - rank(b.ref));
      target.tab = review.tab;
      target.branch = review.branch;
    }
    openOverlay({ mod: MOD, kind: "dialog", width: 540, height: 430, props: {
      [review ? "reviewBase" : "branchPicker"]: target,
    } });
  }

  async pickBranch(r, cx) {
    const row = r.row;
    const local = row.remote
      ? this.heads.find((h) => h.upstream === row.name && h.name === row.branch)
        ?? this.heads.find((h) => h.upstream === row.name)
      : this.heads.find((h) => h.name === row.name);
    if (local?.name === this.status.branch) return;
    if (local?.checkedOut) {
      await this.openCheckout({ ...r, branch: local.name }, cx);
      return;
    }
    if (row.remote && !local && this.heads.some((h) => h.name === row.branch)) {
      this.note = { error: `Local branch “${row.branch}” already exists with a different upstream.`, at: Date.now() };
      return;
    }
    const expect = local && row.remote ? { ...r.expect, refs: [...r.expect.refs, ["refs/heads/" + local.name, local.sha]] } : r.expect;
    await this.act(row.remote && !local
      ? { ...r, op: "track", name: row.ref, expect }
      : { ...r, op: "switch", branch: local?.name ?? row.name, expect }, cx);
  }

  async openCheckout(r, cx) {
    const tab = focused()?.tab, key = this.key();
    this.checkoutRequest = r;
    this.say("Looking for open checkouts…");
    cx.notify();
    try {
      const places = await checkout.find(r);
      if (this.checkoutRequest !== r || this.key() !== key || focused()?.tab !== tab) return;
      if (!places.length) { this.say("No open terminal is in this branch’s checkout."); return; }
      this.note = null;
      if (places.length > 1) { this.menu({ kind: "checkouts", name: r.branch, places }); return; }
      run("tab.select", { id: places[0].tab });
      run("pane.focus", { pane: places[0].pane });
    } catch (e) {
      if (this.checkoutRequest === r && this.key() === key) this.note = { error: String(e?.message ?? e), at: Date.now() };
    }
  }

  pull(cx) {
    const h = this.current();
    if (h?.upstream && !h.gone) this.ask({ op: "pull", expect: { branch: h.name } }, cx);
  }

  // Where the current branch is pushed: its upstream, or `origin` (and it starts tracking it). `instead`: the upstream, when that is another branch.
  pushTarget() {
    const h = this.current();
    if (!h) return null;
    if (h.upstream && !h.gone && h.remote && h.remoteBranch) return git.isOwnPlace(h.name, h.remoteBranch)
      ? { remote: h.remote, remoteBranch: h.remoteBranch, track: false, label: h.upstream }
      : { remote: h.remote, remoteBranch: h.name, track: true, label: `${h.remote}/${h.name}`, instead: h.upstream };
    if (h.upstream) return null;
    const remote = this.remoteNames.includes("origin") ? "origin" : this.remoteNames[0];
    return remote ? { remote, remoteBranch: h.name, track: true, label: `${remote}/${h.name}` } : null;
  }

  push(cx) {
    const h = this.current(), to = this.pushTarget();
    if (!h || !to) return;
    const request = { op: "push", branch: h.name, remote: to.remote, remoteBranch: to.remoteBranch, track: to.track, expect: { refs: [[`refs/heads/${h.name}`, h.sha]] } };
    if (to.instead) this.openConfirm({ title: `推送到 ${to.label}？`, button: `推送到 ${to.label}`, request,
      detail: `${h.name} 跟踪的 ${to.instead} 是别的分支，不会推到那里。推送后改为跟踪 ${to.label}。真要推到 ${to.instead}，右键点这个分支来选。` });
    else this.ask(request, cx);
  }

  activeWriter() {
    const list = this.modelCatalog?.writers?.length ? this.modelCatalog.writers : write.WRITERS;
    return write.writer(this.writer, list);
  }

  // What the pull request view knows of the checkout.
  forgeCtx() {
    return {
      root: this.root,
      on: this.on,
      branch: this.status?.branch || "",
      remotes: this.forgeRemotes,
      writer: () => this.activeWriter(),
      onGitChanged: (cx) => { this.stale = true; this.refresh(cx); },
      openDiff: (source) => this.pane(DIFF, { root: this.root, source }),
    };
  }

  syncModels(cx, activeSpace = null, allPanes = null, foc = null) {
    if (checking() || this._modelsLoading) return;
    if (this._modelsFailedAt && Date.now() - this._modelsFailedAt < 30000) return;
    const sp = activeSpace ?? (spaces() ?? []).find((s) => s.active);
    const agent = detectSessionAgent(sp, allPanes ?? panes(), foc ?? focused());
    if (this.modelsLoadedFor === agent && this.modelCatalog) return;
    this._modelsLoading = true;
    this.modelsLoadedFor = agent;
    this.sessionAgent = agent;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      try {
        const catalog = await write.discoverWriters({ sessionAgent: agent });
        if (this.modelsLoadedFor !== agent) return;
        this.modelCatalog = catalog;
        this._modelsFailedAt = 0;
        const resolved = resolveDefaultWriter(catalog.writers, this.savedWriterId, agent);
        this.writer = resolved.id;
        cx.notify();
      } catch {
        this._modelsFailedAt = Date.now();
      } finally {
        this._modelsLoading = false;
      }
    });
  }

  // Asks the chosen program for the commit message, and puts what it wrote in the field. Text a
  // person wrote stays: the message is then offered beside it (useGenerated()).
  generate(cx) {
    const st = this.status, root = this.root, on = this.on;
    if (this.writing || !root || !(st.staged.length + st.unstaged.length)) return;
    const who = this.activeWriter(), key = this.draftKey;
    const draft = this.drafts.get(key) ?? { revision: 0 };
    this.drafts.set(key, draft);
    const job = { at: Date.now(), who };
    this.writers.set(key, job); this.note = null;
    cx.spawn(async (cx) => {
      let done;
      try {
        const facts = await write.gather({
          root, on, staged: st.staged.length > 0, head: Boolean(st.oid),
          fresh: st.unstaged.filter((f) => f.mark === "U").map((f) => f.path),
          read: (path) => readTextFile(path, { on }),
        });
        done = facts.error ? facts : await write.write(who, write.prompt({ ...facts, branch: st.branch }));
      } catch (e) { done = { error: String(e?.message ?? e) }; }
      if (this.writers.get(key) !== job) return;
      this.writers.delete(key);
      if (done.error) {
        if (key === this.draftKey) this.note = { error: done.error, at: Date.now() };
      } else if (!this.draftText(key).trim() || this.draftText(key) === draft.generated) {
        this.fill(key, done.message);
      } else {
        draft.suggestion = done.message;
      }
      cx.notify();
    });
  }

  commit(cx) {
    const message = this.message.trim(), st = this.status;
    if (!message || this.busy || !(st.staged.length + st.unstaged.length)) return;
    // With nothing staged, everything is committed: the common case needs no staging.
    this.ask({ op: "commit", message, all: st.staged.length === 0, expect: { branch: st.branch } }, cx);
  }

  // `reveal`: also scroll the graph to it. Not for a click on a row, which is on screen.
  pick(sel, reveal) {
    this.sel = sel;
    if (sel.kind !== "work") {
      this.offer = null;
      this.detailClosed = false;
    }
    if (sel.kind === "work") {
      this.workScroll?.scroll_to_item?.(0);
    } else if (sel.kind === "commit") {
      this.changedScroll?.scroll_to_item?.(0);
      this.load(sel.sha);
      this.between();
      const rawAt = this.index.get(sel.sha);
      if (reveal && rawAt !== undefined) {
        const filtered = this.getGraphIndices();
        const at = filtered ? filtered.indexOf(rawAt) : rawAt;
        if (at >= 0) this.scroll.scroll_to_item(at, "center");
      }
    } else if (sel.kind === "stash") { this.changedScroll?.scroll_to_item?.(0); this.load(sel.sha, true); }
    this.relist();
  }

  // A second commit, to compare with the one selected (a Shift-click on its row, or the
  // menu's "Compare with Selected Commit"): `sel.other`. The first one stays, so another
  // Shift-click changes the second. With no commit selected, or on the selected one itself,
  // it is a plain click.
  compare(sha) {
    const s = this.sel;
    if (s?.kind !== "commit" || s.sha === sha || !this.index.has(sha)) this.pick({ kind: "commit", sha });
    else this.pick({ kind: "commit", sha: s.sha, other: sha });
  }

  // The two commits compared, the older one first: { from, to }, or null with one selected.
  // The older one is the lower row. The log is read with `--date-order`, which shows no
  // commit before its children, so the lower row is never a child of the upper one: whichever
  // was clicked first, the diff reads forward in time.
  pair() {
    const s = this.sel;
    if (s?.kind !== "commit" || !s.other) return null;
    const a = this.index.get(s.sha), b = this.index.get(s.other);
    if (a === undefined || b === undefined || a === b) return null;
    return { from: this.commits[Math.max(a, b)], to: this.commits[Math.min(a, b)] };
  }

  // Reads what the two commits compared differ by, once.
  between() {
    const p = this.pair();
    if (p) this.load(p.to.sha, false, p.from.sha);
  }

  // Opens the first file of the comparison the menu asked for (`wanted`), now that its files
  // are read. Not when something else was selected meanwhile.
  first() {
    const w = this.wanted, p = this.pair();
    this.wanted = null;
    if (!w || !p || w.key !== `${p.from.sha}..${p.to.sha}`) return;
    const file = this.details.get(w.key)?.files?.[0];
    if (file) this.show(file.path, null, w.tab);
  }

  // Whether a press on a commit adds it to the one selected: with Shift, or with the key that
  // adds one item to a selection, Cmd on a Mac and Ctrl elsewhere (on a Mac a Ctrl-click is
  // a right-click).
  adds(m) {
    return Boolean(m?.shift || (app()?.platform === "macos" ? m?.platform : m?.control));
  }

  // Scrolls the graph to a commit and leaves the selection as it is: for the two commits of
  // a comparison, which can be far apart.
  reveal(sha) {
    const rawAt = this.index.get(sha);
    if (rawAt === undefined) return;
    if (this.view !== "graph") this.setView("graph");
    const filtered = this.getGraphIndices();
    const at = filtered ? filtered.indexOf(rawAt) : rawAt;
    if (at >= 0) this.scroll.scroll_to_item(at, "center");
  }

  // Selects the commit a branch or a tag leads to. `graph`: and goes to it in the graph. A
  // click in the Refs view stays there: a second click must find the same row (it switches).
  go(sha, graph) {
    if (!this.index.has(sha)) { this.note = { error: `That commit is not among the ${this.commits.length} read: load more in the graph`, at: Date.now() }; return; }
    if (graph) this.setView("graph");
    this.pick({ kind: "commit", sha }, true);
  }

  // Whether the graph is shown scrolled to within a screen of its end. The handle tells of the
  // last layout: one of another list (another repository, before a page came) is not believed.
  // A row is drawn a whole number of the screen's pixels tall, so at a zoom the list is up to a
  // pixel a row longer than ROW says (26154 for 1000 rows at 1.3).
  nearEnd() {
    const s = this.scroll, high = s.content_size().height, view = s.viewport_size().height, n = this.commits.length;
    if (!high || !view || Math.abs(high - Math.max(n * ROW, view)) > n + ROW * 2) return false;
    return s.offset().y + view >= high - Math.max(view, ROW * 20);
  }

  // Incremental --skip pagination over pinned sampledTips with shallow-boundary verification:
  // never splices new background-fetch history onto an old prefix and never mutates on failure.
  loadMore(cx) {
    if (!this.more || this.loadingMore || this.limit >= MOST || !this.root) return;
    if (this.partialRefs) { this.stale = true; this.refresh(cx); return; }
    const tips = Array.isArray(this.sampledTips) ? this.sampledTips.slice() : [];
    if (!tips.length) { this.more = false; return; }
    const loaded = this.baseCommits.length;
    const step = loaded < 500 ? 500 : loaded < 2000 ? 1000 : loaded < 8000 ? 2500 : 5000;
    const nextLimit = Math.min(MOST, loaded + step);
    const askCount = nextLimit - loaded;
    if (askCount <= 0) { this.more = false; return; }
    if (!this.context || this.key() !== this.context) { this.refresh(cx); return; }
    const origCtxGen = this.ctxGen;
    const origKey = this.context;
    const origStamp = this.stamp;
    const origShallowSig = this.shallowSig;
    const seq = (this.loadMoreSeq = (this.loadMoreSeq ?? 0) + 1);
    this.loadingMore = true;
    const root = this.root, on = this.on;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await runPinnedGitLog({
          root,
          on,
          tips,
          skip: loaded,
          limit: askCount,
          expectedShallowSig: origShallowSig,
          execFn: exec,
          timeout: 20000,
          platform: app()?.platform,
        });
        if (
          this.ctxGen !== origCtxGen
          || this.context !== origKey
          || this.key() !== origKey
          || this.stamp !== origStamp
          || this.shallowSig !== origShallowSig
          || this.root !== root
          || this.on !== on
          || this.loadMoreSeq !== seq
        ) return;
        if (res.shallowChanged) {
          this.stale = true;
          return;
        }
        if (res.code !== 0) return;
        const extra = git.parseLog(res.stdout);
        const seen = new Set(this.baseCommits.map((c) => c.sha));
        const appended = [];
        for (let i = 0; i < extra.length; i++) {
          if (!seen.has(extra[i].sha)) { seen.add(extra[i].sha); appended.push(extra[i]); }
        }
        const merged = this.baseCommits.concat(appended);
        const dirty = this.status.staged.length + this.status.unstaged.length > 0;
        this.limit = nextLimit;
        this.loadedWindow = nextLimit;
        this.loadedLimit = nextLimit;
        this.windowGen = (this.windowGen ?? 0) + 1;
        this.history(merged, dirty, nextLimit);
        this.more = extra.length >= askCount && merged.length < MOST;
        this.saveSnap(origKey);
      } catch {} finally {
        if (this.loadMoreSeq === seq) {
          this.loadingMore = false;
          cx.notify();
        }
      }
    });
  }

  searchFullHistory(cx) {
    const q = this.graphQuery.trim();
    if (!q || !this.root || this.historySearching) return;
    this.historySearching = true;
    const root = this.root, on = this.on, hasHead = Boolean(this.status?.oid);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await exec("git", [...git.READ, ...git.searchLogArgs(q, 200, hasHead)], { cwd: root, on, timeout: 15000 });
        if (this.root !== root || this.on !== on || this.graphQuery.trim() !== q) return;
        const hits = res.code === 0 ? git.parseLog(res.stdout) : [];
        const laid = lanes(hits);
        this.searchHits = { query: q, commits: hits, rows: laid.rows, index: new Map(hits.map((c, i) => [c.sha, i])) };
        this.historySearchResults = hits.length;
      } catch {} finally {
        this.historySearching = false;
        cx.notify();
      }
    });
  }

  setView(view) {
    if (this.view === view) return false;
    this.view = view;
    this.remember("view", view);
    return true;
  }

  setSidebarTab(tab) {
    if (this.sidebarTab === tab) return false;
    this.sidebarTab = tab;
    this.remember("sidebarTab", tab);
    if (tab === "branches") {
      this.refScope = "branches";
      this.refScroll.scroll_to_item(0);
    } else if (tab === "tags-stashes") {
      this.refScope = "tags-stashes";
      this.refScroll.scroll_to_item(0);
    }
    return true;
  }

  fold(name) {
    this.folded[name] = !this.folded[name];
    this.refFoldRev++;
    this.refPlanCache = null;
    this.remember("folded", JSON.stringify(this.folded));
  }

  toggleRefGrouped() {
    this.refGrouped = !this.refGrouped;
    this.refPlanCache = null;
    this.remember("refGrouped", this.refGrouped ? "1" : "0");
  }

  toggleRefSidebar() {
    this.refSidebar = !this.refSidebar;
    this.remember("refSidebar", this.refSidebar ? "1" : "0");
  }

  setGraphBranchFilter(filter) {
    if (filter && this.graphBranchFilter?.sha === filter.sha && this.graphBranchFilter?.label === filter.label) {
      this.graphBranchFilter = null;
    } else {
      this.graphBranchFilter = filter;
    }
    this.graphFilterCache = null;
    this.scroll.scroll_to_item(0);
  }

  getRefPlan() {
    const key = `${this.refsRev}\0${this.refFoldRev}\0${this.refQuery}\0${this.refScope}\0${this.refGrouped ? 1 : 0}\0${this.status.branch ?? ""}`;
    this.refPlanLru ??= new Map();
    if (this.refPlanLruRev !== this.refsRev) { this.refPlanLru.clear(); this.refPlanLruRev = this.refsRev; }
    const hit = this.refPlanLru.get(key);
    if (hit) { this.refPlanLru.delete(key); this.refPlanLru.set(key, hit); return hit; }
    const plan = buildRefRows({
      heads: this.heads,
      remotes: this.remotes,
      remoteNames: this.remoteNames,
      tags: this.tags,
      stashes: this.stashes,
      worktrees: this.worktrees,
      currentBranch: this.status.branch,
      query: this.refQuery,
      scope: this.refScope,
      groupByPrefix: this.refGrouped,
      folded: this.folded,
    });
    this.refPlanLru.set(key, plan);
    if (this.refPlanLru.size > 12) this.refPlanLru.delete(this.refPlanLru.keys().next().value);
    this.refPlanCache = { key, plan };
    return plan;
  }

  getGraphIndices() {
    const bf = this.graphBranchFilter;
    const key = `${this.refsRev}\0${this.commits.length}\0${this.graphQuery}\0${bf?.sha ?? ""}`;
    if (this.graphFilterCache?.key === key) return this.graphFilterCache.indices;
    if (!this.graphQuery.trim() && !bf) {
      this.graphFilterCache = { key, indices: null };
      return null;
    }
    const allowedShas = bf?.sha ? collectReachableShas(this.commits, bf.sha) : null;
    const indices = filterCommitIndices(this.commits, { query: this.graphQuery, allowedShas });
    this.graphFilterCache = { key, indices };
    return indices;
  }

  menu(m) {
    const about = this.about();
    const all = m.kind === "remote"
      ? { ...m, ...about, remoteBranch: m.branch, tab: focused()?.tab }
      : { ...about, tab: focused()?.tab, ...m };
    if (m.kind === "work" || (m.kind === "file" && m.work)) {
      const { staged, unstaged } = this.status;
      all.untrackedOnly = !staged.length && unstaged.every((file) => file.mark === "U");
    }
    if (this.root && any(all)) openOverlay({ mod: MOD, kind: "popup", width: m.kind === "repos" ? 360 : 268, height: height(all), props: { menu: all } });
  }

  // The pane of `mod` in the focused tab takes what was left for it in shared state, or one
  // is split in beside the focused pane.
  pane(mod, ask, targetTab) {
    const f = focused(), tab = targetTab ?? f?.tab;
    if (targetTab && targetTab !== f?.tab) return;
    if (!tab || !this.root) return;
    const here = panes().filter((p) => p.tab === tab), there = here.find((p) => p.mod === mod);
    const beside = here.find((p) => p.pane === f.pane) ?? here[0];
    if (!there && !beside) return;
    setShared(`${mod}.open`, { tab, on: this.on ?? null, at: Date.now(), ...ask });
    if (there) run("pane.focus", { pane: there.pane });
    else run("pane.split", { pane: beside.pane, direction: "right", mod, props: { tab } });
    return true;
  }

  // Shows a file's diff: of what is not committed (`group`: "staged" or "unstaged"), of a
  // commit, of a stash or between two commits.
  // `tab`: only when that tab is still the focused one (a menu's choice, answered later).
  show(path, group, tab, { forceWork = false } = {}) {
    const source = resolveDiffSource({
      sel: this.sel,
      pair: this.pair(),
      stashes: this.stashes,
      commits: this.commits,
      index: this.index,
      details: this.details,
      forceWork,
      short,
      when: git.when,
    });
    if (!source) return;
    this.pane(DIFF, { root: this.root, source, path, group: group ?? null }, tab);
  }

  edit(path) {
    if (!this.root) return;
    const full = pathUnder(this.root, path), on = this.on ?? null;
    const sp = spaces().find((s) => s.active);
    if (/\.html?$/i.test(full) && !on && !sp?.machine && (shared("web.openPolicy") === "external" || shared("web.engine") === "external")) {
      openExternalTarget(full, { exec, platform: app()?.platform ?? "macos", browserCfg: shared("web.externalBrowser") });
      return;
    }
    const now = Date.now();
    const tabIds = new Set((sp?.tabs ?? []).map((t) => t.id));
    const tracked = sp?.id ? shared("herdr.toolTabs")?.[`${sp.id}\neditor`] : null;
    const existing = (tracked && tabIds.has(tracked) ? tracked : null)
      ?? panes().find((p) => p.mod === EDITOR && tabIds.has(p.tab))?.tab
      ?? (sp?.tabs ?? []).find((t) => t.name === "Files" && !(Array.isArray(t.terminals) && t.terminals.length > 0))?.id
      ?? null;
    if (existing) {
      setShared(`${EDITOR}.open`, { space: sp?.id ?? null, tab: existing, path: full, on, select: null, forceEditor: false, at: now });
      run("tab.select", { id: existing });
      return;
    }
    const curQ = Array.isArray(shared("herdr.fileOpenQueue")) ? shared("herdr.fileOpenQueue") : [];
    setShared("herdr.fileOpenQueue", [...curQ, { space: sp?.id ?? null, path: full, on, select: null, forceEditor: false, at: now }]);
    const pending = `herdr.pendingFilesWorkspace.${sp?.id}`;
    if (sp?.id && now - (shared(pending) ?? 0) < 1500) return;
    if (sp?.id) setShared(pending, now);
    run("tab.new", { name: "Files", space: sp?.id, mod: EDITOR, props: { workspace: sp?.id ?? null } });
  }

  // ---- drawing

  color(t, n) {
    const palette = [t.ansi4, t.ansi5, t.ansi2, t.ansi3, t.ansi6, t.ansi1, t.ansi12, t.ansi13];
    return palette[n % palette.length];
  }

  // Whose commit a row is: the author's initials in a circle, in a color of the theme that is
  // always the same for a name. So one author among others stands out without being read.
  author(name, t) {
    const palette = [t.ansi4, t.ansi2, t.ansi5, t.ansi3, t.ansi6, t.ansi1, t.ansi12, t.ansi10, t.ansi13, t.ansi11, t.ansi14, t.ansi9];
    const color = palette[Math.abs(git.hash(name)) % palette.length];
    return div().flex_none().w(AVATAR).h(AVATAR).rounded(AVATAR / 2).bg(tint(color, "30")).flex().items_center().justify_center()
      .text_size(10).font_semibold().text_color(color).child(git.initials(name));
  }

  // One line of the graph, as a shape. The same few shapes make every row, so each is made
  // once and kept: making them again on every draw fills the memory all mods share.
  path(x1, y1, x2, y2, loose) {
    const id = `${x1},${y1},${x2},${y2},${loose}`;
    let p = this.paths.get(id);
    if (!p) {
      const b = PathBuilder.stroke(1.5).move_to(x1, y1);
      if (x1 === x2) b.line_to(x2, y2);
      // Into a commit from above, the line leaves straight down and arrives level; out of
      // one to below, it leaves level and arrives straight down.
      else if (y1 === 0) b.cubic_bezier_to(x2, y2, x1, y2 * 0.7, x1, y2);
      else b.cubic_bezier_to(x2, y2, x2, y1, x2, y1 + (y2 - y1) * 0.3);
      if (loose) b.dash_array([2, 2]);
      p = b.build();
      if (this.paths.size > 4000) this.paths.clear();
      this.paths.set(id, p);
    }
    return p;
  }

  cell(row, commit, t, head) {
    const x = (lane) => PAD + Math.min(lane, LANES - 1) * LANE, ys = [0, ROW / 2, ROW];
    const color = this.color(t, row.color), cx = x(row.lane);
    const el = div().relative().w(PAD * 2 + (this.width - 1) * LANE).h(ROW).flex_none();
    for (const [a, ay, b, by, c, loose] of row.lines) {
      el.child(window.paint_path(this.path(x(a), ys[ay], x(b), ys[by], loose ? 1 : 0), this.color(t, c)).absolute().top(0).left(0).size_full());
    }
    const work = commit.sha === WORK, merge = commit.parents.length > 1;
    // HEAD is a ring; what is not committed, and a merge, are hollow; the rest are dots.
    if (head) el.child(div().absolute().left(cx - 5).top(ROW / 2 - 5).w(10).h(10).rounded(6).bg(t.background).border(2).border_color(color));
    else if (work || merge) el.child(div().absolute().left(cx - 4).top(ROW / 2 - 4).w(8).h(8).rounded(4).bg(t.background).border(1.5).border_color(color));
    else el.child(div().absolute().left(cx - 3.5).top(ROW / 2 - 3.5).w(7).h(7).rounded(4).bg(color));
    return el;
  }

  pill(p, t, color) {
    const el = h_flex().flex_shrink(1).min_w(28).max_w(104).h(16).px(6).gap(4).items_center().rounded(4).text_size(11);
    if (p.kind === "tag") el.border_1().border_color(t.border).text_color(t.muted);
    else if (p.current) el.bg(color).text_color(t.background).font_semibold();
    else if (p.kind === "head") el.border_1().border_color(color).text_color(t.foreground);
    else el.border_1().border_color(t.border).text_color(t.muted);
    if (branchPill(p)) el.tooltip(p.name);
    if (p.kind === "tag") el.child(svg(ICON("tag")).size(9).flex_none());
    el.child(div().min_w(0).truncate().child(p.name));
    if (p.synced) el.child(svg(ICON("remote")).size(9).flex_none().opacity(0.75));
    return el;
  }

  // `end`: "from" or "to" on the two rows of a comparison.
  graphRow(c, row, pills, t, end, widthHint = 0) {
    const work = c.sha === WORK;
    const selected = work ? this.sel?.kind === "work" : this.sel?.kind === "commit" && (this.sel.sha === c.sha || this.sel.other === c.sha);
    const runState = this.hub?.runs?.[c.sha]?.state;
    // The virtual list can size rows from their content. Pin them to its viewport so the
    // subject and ref labels can shrink around the lanes and trailing marks.
    const zoom = Number(settings()?.zoom) || 1;
    const wide = this.scroll?.viewport_size?.().width || widthHint || (this.size?.width ?? 0) / zoom;
    const el = h_flex().w(wide > 0 ? wide : "auto").max_w_full().min_w(0).overflow_hidden().h(ROW).flex_none().pr(12).gap(6).items_center().cursor_pointer()
      .when(selected, (e) => e.bg(t.selected))
      .when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
      .child(this.cell(row, c, t, c.sha === this.status.oid));
    // Limit the ref labels to about half the row and let them shrink further on crowded rows.
    if (pills.length) el.child(h_flex().flex_shrink(1).min_w(0).max_w("52%").gap(4).items_center().overflow_hidden()
      .children(pills.slice(0, 2).map((p) => this.pill(p, t, this.color(t, row.color))))
      .when(pills.length > 2, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(`+${pills.length - 2}`))));
    if (work) {
      const n = this.status.staged.length + this.status.unstaged.length;
      el.child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`Uncommitted changes (${n})`));
    } else {
      el.child(div().flex_1().min_w(0).truncate().text_color(c.parents.length > 1 ? t.muted : t.foreground).child(c.subject));
      // Which end of a comparison the row is: both are selected and look the same.
      if (end) el.child(div().flex_none().text_size(10).text_color(t.accent).child(end));
      if (runState) el.child(div().flex_none().w(6).h(6).rounded(4).bg(checkColor(t, runState)));
      // The author, then the date in a column of its own width: the circles line up down
      // the list, whatever the dates are.
      el.child(this.author(c.author, t));
      el.child(div().flex_none().min_w(AGO).flex().justify_end().text_size(11).text_color(t.dim).child(git.ago(c.time)));
    }
    return el;
  }

  graphToolbar(t) {
    const bf = this.graphBranchFilter, cur = this.current();
    const curFiltered = Boolean(bf && cur && bf.sha === cur.sha && bf.label === cur.name);
    const pill = (id, label, active, tip, fn) => h_flex().id(id).h(20).px(8).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).tooltip(tip)
      .when(active, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!active, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { fn(cx); cx.notify(); }).child(label);
    return h_flex().flex_none().h(32).px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(h_flex().flex_1().min_w(0).h(24).pl(8).pr(4).gap(4).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
        .child(Input.new(this.graphInput).flex_1().min_w(0).text_size(12).text_color(t.foreground))
        .when(Boolean(this.graphQuery || this.graphInput.value()), (e) => e.child(div().id("git-graph-q-clear").flex_none().px(4).rounded(4).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("清空提交搜索")
          .on_click((_e, cx) => { cx.stop_propagation(); this.graphInput.set_value(""); this.graphQuery = ""; this.graphFilterCache = null; this.searchHits = null; this.historySearchResults = null; this.graphInput.focus(); cx.notify(); }).child("✕"))))
      .when(Boolean(this.graphQuery.trim()) && this.more, (e) => e.child(pill("git-search-all", this.historySearching ? "搜索中…" : "搜全仓", false, "用 git log --grep 搜索全仓所有历史提交（支持十万级 commit）", (cx) => this.searchFullHistory(cx))))
      .when(Boolean(bf), (e) => e.child(h_flex().id("git-bf-chip").flex_none().h(20).px(8).gap(4).items_center().rounded(6).bg(tint(t.accent, "22")).text_size(11).text_color(t.foreground).cursor_pointer().tooltip("点击清除分支过滤")
        .on_click((_e, cx) => { this.setGraphBranchFilter(null); cx.notify(); })
        .child(div().max_w(130).truncate().child(`分支: ${bf.label}`)).child(div().text_color(t.dim).child("✕"))))
      .when(Boolean(cur), (e) => e.child(pill("git-bf-cur", curFiltered ? "当前分支 ✓" : "当前分支", curFiltered, "只看当前分支提交历史", () => this.setGraphBranchFilter(curFiltered ? null : { label: cur.name, sha: cur.sha }))))
      .when(this.detailClosed, (e) => e.child(pill("git-open-inspect", "显示提交详情", false, "展开底部提交详情面板", () => {
        this.detailClosed = false;
        if (!this.sel || this.sel.kind === "work") {
          const headSha = (this.status?.oid && this.index.has(this.status.oid)) ? this.status.oid : (this.commits.find((c) => c.sha !== WORK)?.sha ?? null);
          if (headSha) this.pick({ kind: "commit", sha: headSha });
        }
      })));
  }

  graph(t, widthHint = 0) {
    // A previous list can ask for its rows while a checkout jump loads a shorter history.
    // Its count, keys and lane geometry must all come from the same read.
    const useHits = Boolean(this.searchHits && this.searchHits.query === this.graphQuery.trim());
    const commits = useHits ? this.searchHits.commits : this.commits;
    const rows = useHits ? this.searchHits.rows : this.rows;
    const pills = this.pills, root = this.root, on = this.on;
    const filtered = useHits ? null : this.getGraphIndices();
    const n = filtered ? filtered.length : commits.length;
    const pair = this.pair(), end = (sha) => (!pair ? null : sha === pair.from.sha ? "from" : sha === pair.to.sha ? "to" : null);
    if (!this.commits.length) return div().flex_1().h_full().min_h(0).p(16).text_color(t.dim).child(this.error ?? (this.loading ? "Reading the repository…" : "No commits yet"));
    return v_flex().flex_1().h_full().min_w(0).min_h(0).overflow_hidden()
      .child(this.graphToolbar(t))
      .when(n === 0, (e) => e.child(div().flex_1().p(16).text_size(12).text_color(t.dim).child("没有匹配的提交记录")))
      .when(n > 0, (e) => e.child(div().flex_1().w_full().min_h(0).relative().overflow_hidden()
        .on_scroll_wheel((_e, cx) => { if (!useHits && !filtered && this.nearEnd()) this.loadMore(cx); })
        .on_mouse_down("left", (e) => { this.adding = this.adds(e.modifiers); })
        .child(div().absolute().inset_0()
          .child(v_virtual_list("git-panel", n, ROW, (i) => commits[filtered ? filtered[i] : i].sha, (range) => {
            const out = [];
            for (let i = range.start; i < Math.min(n, range.end); i++) {
              const idx = filtered ? filtered[i] : i;
              const c = commits[idx];
              out.push(this.graphRow(c, rows[idx], pills.get(c.sha) ?? [], t, end(c.sha), widthHint));
            }
            return out;
          }).track_scroll(this.scroll).size_full()
            .on_item_click((sha, cx) => {
              const adding = this.adding;
              this.adding = false;
              const hasSha = useHits ? this.searchHits.index.has(sha) : this.index.has(sha);
              if (root !== this.root || on !== this.on || (!hasSha && sha !== WORK)) return;
              if (sha === WORK) this.pick({ kind: "work" });
              else if (adding && !useHits) this.compare(sha);
              else this.pick({ kind: "commit", sha });
              cx.notify();
            })
            .on_item_secondary_click((sha) => {
              if (root !== this.root || on !== this.on) return;
              if (sha === WORK) return this.menu({ kind: "work", staged: this.status.staged.length, unstaged: this.status.unstaged.length });
              const c = useHits ? this.searchHits.commits[this.searchHits.index.get(sha)] : this.commits[this.index.get(sha)];
              if (c) {
                const branches = (pills.get(sha) ?? []).filter(branchPill).map((p) => p.name);
                const selected = this.sel?.kind === "commit" && this.sel.sha !== sha && this.index.has(this.sel.sha) ? this.sel.sha : null;
                this.menu({ kind: "commit", sha, subject: c.subject, branches, selected, run: this.hub?.runs?.[sha] ?? null });
              }
            })))
        .child(scrollLane("git-panel"))))
      .when(this.more && !filtered && !useHits, (el) => el.child(h_flex().id("git-more").flex_none().h(28).px(12).items_center().border_t(1).border_color(t.border).text_size(12).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.loadMore(cx))
        .child(!this.loadingMore ? `${commits.length} commits shown · Load more` : `${commits.length} commits shown · Loading more…`)));
  }

  // A small button with an icon: `o.label` beside it, `o.spin` while it runs.
  button(t, id, icon, tip, act, o = {}) {
    const off = Boolean(o.off || this.busy);
    return h_flex().id(id).flex_none().h(24).px(o.label ? 6 : 5).gap(4).items_center().rounded(6).text_size(11).text_color(off ? t.dim : t.muted).tooltip(tip)
      .when(!off, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
      // A button in a row: the click is not the row's too.
      .on_click((_e, cx) => { cx.stop_propagation(); if (off) return; act(cx); if (!o.noNotify) cx.notify(); })
      .child(o.spin ? svg(CHROME("spinner")).size(13).flex_none().spin(900) : svg(icon).size(13).flex_none())
      .when(Boolean(o.label), (e) => e.child(div().child(o.label)));
  }

  head(t, lay, wide = 0) {
    const isWide3 = lay?.mode === "wide3";
    const showWorkColumn = Boolean(lay?.showWorkColumn);
    const hdr = computeGitHeaderState({ isStandalone: this.isStandaloneNow(), showWorkColumn, wide });
    const compactHeader = hdr.compactHeader;
    const wideTabBtn = (compact = false) => h_flex().id("git-open-tab").h(24).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip("在宽屏独立标签页打开三栏 Git 工作台 (Ctrl+Cmd+G)")
      .on_click(() => run("tabs-names.open-git-tab")).child(compact ? "↗" : "↗ 宽屏");
    const st = this.status, h = this.current(), to = this.pushTarget();
    const repoId = formatRepoIdentity({ root: this.root, on: this.on });
    const name = repoId?.name ?? "";
    const copyRepoPath = (_e, cx) => {
      cx.stop_propagation();
      if (!repoId) return;
      cx.write_to_clipboard(repoId.copyText);
      this.say("已复制仓库路径");
      cx.notify();
    };
    const survey = this.surveys.get(this.folder()), repos = survey?.repos ?? [], many = Boolean(this.root) && repos.length > 1;
    const states = many ? this.states(survey) : {}, strip = many && repos.length <= STRIP_MOST;
    const branch = st.branch ?? (st.oid ? `detached at ${short(st.oid)}` : this.root ? "no commits yet" : "");
    const tab = (view, label) => div().id(`git-view-${view}`).px(8).h(24).flex().items_center().rounded(6).text_size(12).cursor_pointer()
      .when(this.view === view, (e) => e.bg(t.selected).text_color(t.foreground)).when(this.view !== view, (e) => e.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
      .on_click((_e, cx) => { if (this.setView(view)) cx.notify(); }).child(label);
    const bare = this.bare;
    const mainTabBtn = (id, label, count = null) => h_flex().id(`git-mtab-${id}`).h(24).px(8).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(12)
      .when(this.mainTab === id, (e) => e.bg(t.selected).text_color(t.foreground).font_semibold())
      .when(this.mainTab !== id, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { if (this.mainTab === id) return; this.mainTab = id; this.remember("mainTab", id); cx.notify(); })
      .child(label)
      .when(count !== null && count > 0, (e) => e.child(div().px(4).h(16).flex().items_center().rounded(8).bg(tint(t.accent, "22")).text_size(10).text_color(t.accent).child(String(count))));
    const ghCount = this.ghForge?.items?.length || this.hub?.prs?.length || 0;
    const glCount = this.glForge?.items?.length || 0;
    const workCount = st.staged.length + st.unstaged.length;

    const activeOn = this.on ?? this.where()?.on ?? null;
    const mInfo = activeOn ? (machines() ?? []).find((m) => m?.name === activeOn) : null;
    const mReady = mInfo?.layout === "ready";
    const remoteBadge = activeOn
      // The SSH host chip shared with Agents and Files (hostTint): server icon, one color per host, grey offline.
      ? h_flex().id("git-remote-badge").h(20).px(6).gap(4).flex_none().items_center().rounded(6).bg(tint(mReady ? (t[hostTint(activeOn)] ?? t.accent) : t.dim, "1F")).text_size(11).font_medium()
        .text_color(mReady ? (t[hostTint(activeOn)] ?? t.accent) : t.dim)
        .tooltip(mReady ? `SSH 远程机 ${activeOn} · 已连接` : `SSH 远程机 ${activeOn} · 未连接（${mInfo?.layout || "离线"}）`)
        .child(svg("mods/workspace-chrome/server.svg").size(10).flex_none())
        .child(activeOn)
      : null;

    // Dedicated compact sidebar header & 5-tab bar when docked in narrow right sidebar
    if (!showWorkColumn) {
      const sbTab = (id, label, count = null, tip = null) => {
        const on = this.sidebarTab === id;
        return h_flex().id(`git-sbtab-${id}`).h(24).px(compactHeader ? 6 : 8).gap(compactHeader ? 2 : 4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
          .when(Boolean(tip), (e) => e.tooltip(tip))
          .when(on, (e) => e.bg(t.selected).text_color(t.foreground).font_semibold())
          .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_click((_e, cx) => { if (this.setSidebarTab(id)) cx.notify(); })
          .child(label)
          .when(count !== null && count > 0, (e) => e.child(div().px(4).h(16).flex().items_center().rounded(8).bg(on ? tint(t.accent, "24") : t.raised).text_size(10).text_color(on ? t.accent : t.dim).child(String(count))));
      };
      return v_flex().flex_none().border_b(1).border_color(t.border)
        .child(h_flex().id("git-head").w_full().min_w(0).overflow_hidden().h(36).px(12).gap(6).items_center()
          .on_mouse_down("right", () => this.menu({ kind: "repo", name }))
          .child(svg("mods/changes/changes.svg").size(13).flex_none().text_color(t.accent))
          .child(div().flex_none().font_semibold().text_size(13).child("Git"))
          .when(Boolean(remoteBadge), (e) => e.child(remoteBadge))
          .when(Boolean(this.root), (e) => e.child(h_flex().id("git-branch-picker-button").flex_1().min_w(0).overflow_hidden().h(24).px(6).gap(4).items_center().rounded(6)
            .bg(t.raised).text_size(11).text_color(t.foreground).tooltip(`切换分支 (${name} · ${branch})`).cursor_pointer()
            .hover((s) => s.bg(t.hover)).on_click(() => this.branches())
            .child(svg(CHROME("git-branch")).size(11).flex_none().text_color(t.accent))
            .child(div().flex_1().min_w(0).truncate().child(branch))
            .child(svg(CHROME("chevron-down")).size(9).flex_none().text_color(t.dim))))
          .when(!this.root, (e) => e.child(div().flex_1()))
          .when(Boolean(this.root), (e) => e
            .child(this.refreshButton(t))
            .child(this.button(t, "git-fetch", ICON("fetch"), "Fetch：从所有远端拉取最新提交（联网，git fetch --all --prune）", (cx) => this.ask({ op: "fetch" }, cx), { spin: this.busy === "fetch" }))
            .child(this.button(t, "git-pull", ICON("down"), h?.upstream ? `Pull from ${h.upstream}` : "No upstream branch", (cx) => this.pull(cx),
              { off: !h?.upstream || h.gone, label: st.behind ? String(st.behind) : null, spin: this.busy === "pull" }))
            .child(this.button(t, "git-push", ICON("up"), to ? `Push to ${to.label}` : "No remote to push to", (cx) => this.push(cx),
              { off: !to, label: st.ahead ? String(st.ahead) : null, spin: this.busy === "push" })))
          .when(!this.isStandaloneNow(), (e) => e.child(wideTabBtn(compactHeader)))
          .when(this.isStandaloneNow(), (e) => e.child(h_flex().id("gp-dock-sidebar-narrow").h(24).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("关闭宽屏标签并回落到右侧边栏")
            .on_click(() => run("tabs-names.dock-git")).child(compactHeader ? "↙" : "↙ 侧边栏"))))
        .when(Boolean(repoId), (e) => e.child(v_flex().id("git-sb-repo-info").flex_none().px(12).py(4).gap(2).bg(t.raised).border_t(1).border_color(t.border)
          .child(h_flex().w_full().min_w(0).gap(6).items_center()
            .child(svg(CHROME("folder")).size(12).flex_none().text_color(t.accent))
            .child(many
              ? h_flex().id("git-sb-repo-switch").flex_shrink(1).min_w(0).gap(4).items_center().rounded(4).px(4).py(2).cursor_pointer()
                .tooltip(`${repos.length} 个仓库：点击切换`).hover((s) => s.bg(t.hover))
                .on_click(() => this.menu({ kind: "repos", repos, base: survey.base, states }))
                .child(div().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(repoId.name))
                .child(svg(CHROME("chevron-down")).size(10).flex_none().text_color(t.muted))
              : div().flex_shrink(1).min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(repoId.name))
            .when(Boolean(repoId.machine), (x) => x.child(div().flex_none().px(6).h(16).flex().items_center().rounded(4).bg(tint(t.accent, "20")).text_size(10).text_color(t.accent).child(repoId.machine)))
            .child(div().flex_1())
            .child(h_flex().id("git-sb-copy-path").flex_none().h(20).px(6).items_center().rounded(4).cursor_pointer().text_size(10).text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip(`复制仓库完整绝对路径：${repoId.fullPath}`)
              .on_click(copyRepoPath).child("复制路径")))
          .child(div().id("git-sb-repo-path").w_full().min_w(0).text_size(11).text_color(t.muted).cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .tooltip(`点击复制完整路径：${repoId.fullPath}`)
            .on_click(copyRepoPath)
            .child(repoId.fullPath))))
        .when(strip, (e) => e.child(h_flex().flex_wrap().px(12).pb(4).gap(4).children(repos.map((r, i) => this.chip(t, r, i, states[r.root])))))
        .when(Boolean(this.root), (e) => e.child(h_flex().flex_none().flex_wrap().min_h(32).px(compactHeader ? 6 : 8).py(4).gap(2).items_center().border_t(1).border_color(t.border)
          .child(sbTab("work", "更改", workCount))
          .child(sbTab("graph", "泳道"))
          .child(sbTab("branches", "分支", this.heads.length))
          .child(sbTab("tags-stashes", compactHeader ? "标签" : "标签·贮藏", this.tags.length + this.stashes.length, compactHeader ? "标签·贮藏" : null))
          .child(sbTab("forge", "PR/MR", ghCount + glCount))));
    }

    return v_flex().flex_none().when(!bare, (e) => e.border_b(1).border_color(t.border))
      .child(h_flex().id("git-head").min_h(bare ? 34 : 42).px(12).py(4).gap(6).items_center().flex_wrap()
        .on_mouse_down("right", () => this.menu({ kind: "repo", name }))
        .child((bare ? div().font_medium() : div().font_semibold()).flex_none().child("Git Panel"))
        .when(Boolean(remoteBadge), (e) => e.child(remoteBadge))
        .child(many
          ? h_flex().id("git-repo").flex_shrink(1).min_w(0).h(24).px(6).gap(4).items_center().rounded(6).text_size(12).text_color(t.muted).cursor_pointer().tooltip(`${repos.length} repositories here: choose which one to show`)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => this.menu({ kind: "repos", repos, base: survey.base, states }))
            .child(div().min_w(0).truncate().child(name)).child(svg(CHROME("chevron-down")).size(11).flex_none())
          : div().flex_shrink(1).min_w(0).truncate().text_size(12).text_color(t.dim).child(name))
        .when(Boolean(this.root), (e) => e.child(h_flex().flex_none().p(2).gap(2).rounded(8).bg(t.raised)
          .child(mainTabBtn("git", "Git"))
          .child(mainTabBtn("github", "GitHub PR", ghCount))
          .child(mainTabBtn("gitlab", "GitLab MR", glCount))))
        .child(div().flex_1())
        .when(Boolean(this.root) && this.mainTab === "git", (e) => e
          .when(!showWorkColumn, (x) => x.child(this.button(t, "git-open-commit", ICON("commit"), "切换到工作区更改与 AI 提交面板", () => { this.pick({ kind: "work" }); }, { label: st.staged.length + st.unstaged.length ? `提交(${st.staged.length + st.unstaged.length})` : "提交" })))
          .child(this.button(t, "git-new-branch", CHROME("git-branch"), "新建并切换分支", () => this.openNaming({ what: "branch", at: st.oid, go: true }), { off: !st.oid, label: "+分支" }))
          .child(this.button(t, "git-new-wt", CHROME("folder"), "新建 Git Worktree…", () => this.openNaming({ what: "worktree-add", at: st.oid, newBranch: true }), { off: !st.oid, label: "+WT" }))
          .child(this.button(t, "git-new-tag", ICON("tag"), "在当前提交新建 Tag", () => this.openNaming({ what: "tag", at: st.oid }), { off: !st.oid, label: "+Tag" }))
          .child(this.button(t, "git-quick-stash", ICON("stash"), st.staged.length + st.unstaged.length ? "贮藏当前更改…" : "查看贮藏列表", (cx) => {
            if (st.staged.length + st.unstaged.length) this.openNaming({ what: "stash", branch: st.branch ?? null });
            else {
              this.folded.stashes = false; this.refFoldRev++; this.refScope = "stashes"; this.refPlanCache = null;
              if (isWide3) this.refSidebar = true; else this.setView("refs");
              cx.notify();
            }
          }, { label: this.stashes.length ? `贮藏(${this.stashes.length})` : "贮藏" }))
          .child(this.refreshButton(t))
          .child(this.button(t, "git-fetch", ICON("fetch"), "Fetch：从所有远端拉取最新提交（联网，git fetch --all --prune）", (cx) => this.ask({ op: "fetch" }, cx), { spin: this.busy === "fetch" }))
          .child(this.button(t, "git-pull", ICON("down"), h?.upstream ? `Pull from ${h.upstream} (fast-forward only)` : "No upstream branch to pull from", (cx) => this.pull(cx),
            { off: !h?.upstream || h.gone, label: st.behind ? String(st.behind) : null, spin: this.busy === "pull" }))
          .child(this.button(t, "git-push", ICON("up"), to ? `Push to ${to.label}` : "No remote to push to", (cx) => this.push(cx),
            { off: !to, label: st.ahead ? String(st.ahead) : null, spin: this.busy === "push" })))
        .when(!this.isStandaloneNow(), (e) => e.child(wideTabBtn(false)))
        .when(this.isStandaloneNow(), (e) => e.child(h_flex().id("gp-dock-sidebar").h(24).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("关闭宽屏标签并回落到右侧边栏")
          .on_click(() => run("tabs-names.dock-git")).child("↙ 侧边栏"))))
      .when(Boolean(repoId), (e) => e.child(h_flex().id("git-wide-repo-path").flex_none().px(12).pb(4).gap(6).items_center()
        .child(svg(CHROME("folder")).size(11).flex_none().text_color(t.dim))
        .when(Boolean(repoId.machine), (x) => x.child(div().flex_none().px(6).h(16).flex().items_center().rounded(4).bg(tint(t.accent, "20")).text_size(10).text_color(t.accent).child(repoId.machine)))
        .child(div().id("git-wide-path-text").flex_1().min_w(0).text_size(11).text_color(t.muted).cursor_pointer()
          .hover((s) => s.text_color(t.foreground))
          .tooltip(`点击复制完整路径：${repoId.fullPath}`)
          .on_click(copyRepoPath)
          .child(repoId.fullPath))
        .child(h_flex().id("git-wide-copy-path").flex_none().h(20).px(6).items_center().rounded(4).cursor_pointer().text_size(11).text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(`复制仓库完整绝对路径：${repoId.fullPath}`)
          .on_click(copyRepoPath).child("复制路径"))))
      .when(strip, (e) => e.child(h_flex().flex_wrap().px(12).pb(6).gap(4).children(repos.map((r, i) => this.chip(t, r, i, states[r.root])))))
      .when(Boolean(this.root) && this.mainTab === "git", (e) => e.child(h_flex().h(32).px(12).pb(6).gap(8).items_center()
        .child(h_flex().id("git-branch-picker-button").flex_1().min_w(0).h(24).px(4).gap(6).items_center().rounded(6)
          .text_size(12).text_color(t.muted).tooltip("Switch branch…").cursor_pointer()
          .hover((e) => e.bg(t.hover)).on_click(() => this.branches())
          .child(svg(CHROME("git-branch")).size(12).flex_none())
          .child(div().min_w(0).truncate().text_color(t.foreground).child(branch))
          .child(svg(CHROME("chevron-down")).size(10).flex_none())
          .when(Boolean(h?.gone), (x) => x.child(missingUpstreamBadge(t, h, { strong: true }))))
        .when(isWide3, (x) => x.child(h_flex().id("git-toggle-ref-sidebar").flex_none().h(24).px(8).gap(6).items_center().rounded(6).cursor_pointer().text_size(12)
          .tooltip("显示/隐藏左侧分支·标签·贮藏树")
          .when(this.refSidebar, (s) => s.bg(t.selected).text_color(t.foreground))
          .when(!this.refSidebar, (s) => s.bg(t.raised).text_color(t.muted).hover((h2) => h2.bg(t.hover).text_color(t.foreground)))
          .on_click((_e, cx) => { this.toggleRefSidebar(); cx.notify(); })
          .child(svg(CHROME("git-branch")).size(12).flex_none())
          .child(`分支·标签·贮藏 (${this.heads.length}/${this.tags.length}/${this.stashes.length})`)))
        .when(!isWide3, (x) => x.child(h_flex().flex_none().p(2).gap(2).rounded(8).bg(t.raised).child(tab("graph", "Graph")).child(tab("refs", "分支·标签·贮藏"))))));
  }

  // One of the folder's repositories in the strip: its name, a dot when it has changes, and
  // how far it is ahead of its upstream and behind it. A click shows it.
  chip(t, r, i, st) {
    const shown = r.root === this.root;
    const tip = [r.root, st?.branch ? `on ${st.branch}` : null, st ? (st.changes ? `${st.changes} changed` : "nothing to commit") : null].filter(Boolean).join(" · ");
    return h_flex().id(`git-chip-${i}`).flex_none().max_w(170).h(24).px(8).gap(4).items_center().rounded(6).text_size(12).cursor_pointer().tooltip(tip)
      .when(shown, (e) => e.bg(t.selected).text_color(t.foreground))
      .when(!shown, (e) => e.text_color(t.muted).hover((x) => x.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { if (!shown) { this.choose(r.root); this.refresh(cx); } cx.notify(); })
      .child(div().min_w(0).truncate().child(base(r.root)))
      .when(Boolean(st?.changes), (e) => e.child(div().flex_none().w(6).h(6).rounded(4).bg(t.blocked)))
      .when(Boolean(st?.ahead), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(`↑${st.ahead}`)))
      .when(Boolean(st?.behind), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(`↓${st.behind}`)));
  }

  openNaming(n) {
    if (!this.root) return;
    openOverlay({ mod: MOD, kind: "dialog", width: n.what === "worktree-add" ? 460 : 440, height: n.what === "worktree-add" ? 298 : 214, props: { naming: { root: this.root, on: this.on, ...n } } });
  }

  openConfirm(c) {
    if (!this.root) return;
    openOverlay({ mod: MOD, kind: "dialog", width: 440, height: c.loss ? 360 : 188, props: { confirm: { ...c, request: { root: this.root, on: this.on, ...c.request } } } });
  }

  // Virtualized JetBrains-style Refs tree row renderer (fixed REF_ROW = 28px, .flex_none(), zero squishing!).
  refRow(t, row, rowW = 0) {
    const small = (text, color) => div().flex_none().text_size(11).text_color(color ?? t.dim).child(text);
    const selectedCommit = (sha) => this.sel?.kind === "commit" && (this.sel.sha === sha || this.sel.other === sha);
    const rowBox = (el) => el.w(rowW > 0 ? rowW : "auto").max_w_full().min_w(0).overflow_hidden().h(REF_ROW).flex_none();

    if (row.type === "section") {
      return rowBox(h_flex()).pl(8).pr(12).gap(6).items_center().rounded(6).cursor_pointer()
        .text_size(11).font_semibold().text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .child(svg(CHROME(row.collapsed ? "chevron-right" : "chevron-down")).size(11).flex_none())
        .child(div().min_w(0).truncate().child(row.label.toUpperCase()))
        .child(div().flex_none().px(6).h(16).flex().items_center().rounded(8).bg(t.raised).text_size(10).text_color(t.muted).child(String(row.count)))
        .child(div().flex_1());
    }

    if (row.type === "dir") {
      const padL = 8 + row.depth * 14;
      return rowBox(h_flex()).pl(padL).pr(12).gap(6).items_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .child(svg(CHROME(row.collapsed ? "chevron-right" : "chevron-down")).size(11).flex_none().text_color(t.dim))
        .child(svg(CHROME("folder")).size(12).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(row.name))
        .when(row.ahead > 0, (e) => e.child(small(`↑${row.ahead}`, t.muted)))
        .when(row.behind > 0, (e) => e.child(small(`↓${row.behind}`, t.muted)))
        .child(small(String(row.count)));
    }

    const padL = 8 + row.depth * 14 + 4;
    let icon = CHROME("git-branch"), color = t.dim, strong = false, isSel = false, isFiltered = false;
    const after = [];

    if (row.type === "head") {
      const h = row.item, current = Boolean(row.current);
      icon = CHROME(current ? "check" : "git-branch"); color = current ? t.accent : t.dim; strong = current;
      isSel = selectedCommit(h.sha);
      isFiltered = Boolean(this.graphBranchFilter?.sha === h.sha && this.graphBranchFilter?.label === h.name);
      if (h.gone) after.push(missingUpstreamBadge(t, h));
      if (h.ahead) after.push(small(`↑${h.ahead}`, t.muted));
      if (h.behind) after.push(small(`↓${h.behind}`, t.muted));
      after.push(small(git.ago(h.time)));
    } else if (row.type === "remote") {
      const r = row.item;
      icon = ICON("remote"); isSel = selectedCommit(r.sha);
      isFiltered = Boolean(this.graphBranchFilter?.sha === r.sha && this.graphBranchFilter?.label === r.name);
      after.push(small(git.ago(r.time)));
    } else if (row.type === "tag") {
      const tag = row.item, release = this.hub?.releases?.[tag.name];
      icon = ICON("tag"); isSel = selectedCommit(tag.sha);
      if (release) after.push(small(release.latest ? "latest" : release.pre ? "pre" : "rel", release.latest ? t.ansi2 : t.muted));
      after.push(small(git.ago(tag.time)));
    } else if (row.type === "stash") {
      const s = row.item;
      icon = ICON("stash"); isSel = this.sel?.kind === "stash" && this.sel.sha === s.sha;
      after.push(small(git.ago(s.time)));
    } else if (row.type === "worktree") {
      const wt = row.item;
      icon = CHROME("folder");
      color = wt.isCurrent ? t.accent : wt.prunable ? t.ansi1 : wt.locked ? t.blocked : t.muted;
      strong = Boolean(wt.isCurrent);
      isSel = Boolean(wt.isCurrent);
      if (wt.isCurrent) after.push(small("当前", t.accent));
      else if (wt.isMain) after.push(small("主", t.dim));
      if (wt.locked) after.push(small("锁", t.blocked));
      if (wt.prunable) after.push(small("失效", t.ansi1));
      if (wt.branch && wt.name && wt.name !== wt.branch) after.push(small(wt.name, t.dim));
    }

    return rowBox(h_flex()).pl(padL).pr(12).gap(6).items_center().rounded(6).cursor_pointer()
      .when(isSel || isFiltered, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .child(svg(icon).size(12).flex_none().text_color(color))
      .when(row.type === "stash", (e) => e.child(div().flex_none().px(4).h(16).flex().items_center().rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child(`#${row.item.index}`)))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(strong ? t.foreground : t.muted).when(strong, (e) => e.font_medium()).child(row.label))
      .children(after);
  }

  refs(t, panelWidth = 0) {
    const plan = this.getRefPlan(), rows = plan.rows, counts = plan.counts, folderKeys = plan.folderKeys;
    const zoom = Number(settings()?.zoom) || 1;
    const rowW = panelWidth > 0 ? Math.max(180, panelWidth - 4) : Math.max(200, (this.size?.width ?? 0) / zoom - 4);
    const scopeBtn = (id, label, count) => {
      const on = this.refScope === id;
      return h_flex().id(`git-rscope-${id}`).h(20).px(6).gap(4).flex_none().items_center().rounded(6).cursor_pointer().text_size(11)
        .when(on, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
        .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => { this.refScope = id; this.refPlanCache = null; this.refScroll.scroll_to_item(0); cx.notify(); })
        .child(label).when(count !== null, (e) => e.child(div().text_size(10).text_color(t.dim).child(String(count))));
    };
    const miniBtn = (id, label, tip, active, fn) => h_flex().id(id).h(20).px(6).flex_none().items_center().rounded(4).cursor_pointer().text_size(11).tooltip(tip)
      .when(active, (e) => e.bg(t.selected).text_color(t.foreground))
      .when(!active, (e) => e.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { fn(cx); cx.notify(); }).child(label);

    return v_flex().id("git-refs-view").size_full().min_w(0).min_h(0)
      .on_mouse_down("back", (_e, cx) => { this.setView("graph"); cx.notify(); })
      // Search + Group/Expand controls
      .child(h_flex().flex_none().h(32).px(6).gap(4).items_center().border_b(1).border_color(t.border)
        .child(h_flex().flex_1().min_w(0).h(24).pl(6).pr(4).gap(4).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
          .child(Input.new(this.refInput).flex_1().min_w(0).text_size(12).text_color(t.foreground))
          .when(Boolean(this.refQuery || this.refInput.value()), (e) => e.child(div().id("git-ref-q-clear").flex_none().px(4).rounded(4).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("清空分支/标签筛选")
            .on_click((_e, cx) => { cx.stop_propagation(); this.refInput.set_value(""); this.refQuery = ""; this.refPlanCache = null; this.refInput.focus(); cx.notify(); }).child("✕"))))
        .child(miniBtn("git-ref-group", this.refGrouped ? "树" : "平", "切换按斜杠前缀分组（JetBrains 风格）", this.refGrouped, () => this.toggleRefGrouped()))
        .when(this.refGrouped && folderKeys.length > 0, (e) => e
          .child(miniBtn("git-ref-exp", "展", "展开全部分支目录", false, () => { for (const k of folderKeys) this.folded[k] = false; this.refFoldRev++; this.refPlanCache = null; this.remember("folded", JSON.stringify(this.folded)); }))
          .child(miniBtn("git-ref-col", "收", "收起全部分支目录", false, () => { for (const k of folderKeys) this.folded[k] = true; this.refFoldRev++; this.refPlanCache = null; this.remember("folded", JSON.stringify(this.folded)); })))
        .when(this.heads.some((h) => h.gone), (e) => {
          const goneCount = this.heads.filter((h) => h.gone).length;
          return e.child(miniBtn("git-prune-gone", `清(${goneCount})`, `安全清理 ${goneCount} 个远端已删分支（已合并的用 -d 删除，未合并的仅取消失效上游跟踪）`, false, () => {
            this.openConfirm({
              title: `清理 ${goneCount} 个远端已删分支？`,
              detail: "已合并到其他分支的本地分支将用 git branch -d 安全删除；未合并或当前分支仅取消失效的 upstream 跟踪，绝不丢失任何提交，也不触碰远端。",
              button: "安全清理",
              request: { op: "prune-gone-branches" },
            });
          }));
        }))
      // Scope filter strip (flex_wrap so WT/贮藏 never clip on narrow panes)
      .child(h_flex().flex_none().px(6).py(4).gap(2).items_center().flex_wrap().border_b(1).border_color(t.border)
        .child(scopeBtn("all", "全部", null))
        .child(scopeBtn("local", "本地", counts.local))
        .child(scopeBtn("remote", "远程", counts.remote))
        .child(scopeBtn("tags", "Tag", counts.tags))
        .child(scopeBtn("stashes", "贮藏", counts.stashes))
        .child(scopeBtn("worktrees", "WT", counts.worktrees)))
      // Virtualized list (fixed REF_ROW=28px, 60fps even with 10,000 refs, NEVER squished!)
      .child(rows.length === 0
        ? div().flex_1().p(12).text_size(12).text_color(t.dim).child("没有匹配的分支、标签或贮藏")
        : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
          .child(div().absolute().inset_0()
            .child(v_virtual_list("git-refs-vlist", rows.length, REF_ROW, (i) => rows[i].key, (range) => {
              const out = [];
              for (let i = range.start; i < Math.min(rows.length, range.end); i++) {
                out.push(this.refRow(t, rows[i], rowW));
              }
              return out;
            }).track_scroll(this.refScroll).size_full()
              .on_item_click((key, cx) => {
                const row = rows.find((r) => r.key === key);
                if (!row) return;
                if (row.type === "section" || row.type === "dir") this.fold(row.foldKey);
                else if (row.type === "head" || row.type === "remote" || row.type === "tag") this.go(row.item.sha);
                else if (row.type === "stash") this.pick({ kind: "stash", sha: row.item.sha });
                else if (row.type === "worktree") {
                  if (!row.item.isCurrent) { this.choose(row.item.path); this.refresh(cx); }
                }
                cx.notify();
              })
              .on_item_secondary_click((key) => {
                const row = rows.find((r) => r.key === key);
                if (!row) return;
                if (row.type === "head") this.menu({ kind: "branch", ...row.item, pr: this.pullOf(row.item) ?? null });
                else if (row.type === "remote") this.menu(buildRemoteMenuPayload(row.item, this.heads));
                else if (row.type === "tag") this.menu({ kind: "tag", ...row.item, release: this.hub?.releases?.[row.item.name] ?? null });
                else if (row.type === "stash") this.menu({ kind: "stash", ref: row.item.ref, sha: row.item.sha, subject: row.item.subject });
                else if (row.type === "worktree") this.menu({ kind: "worktree", ...row.item });
              })))
          .child(scrollLane("git-refs-vlist")));
  }

  setFileView(next) {
    if (next !== "tree" && next !== "flat") return;
    this.fileView = next;
    this.relist();
    this.remember("fileView", next);
  }

  fileViewToggle(t, idPrefix, dirKeys = []) {
    const pill = (mode, label) => {
      const on = this.fileView === mode;
      return h_flex().id(`${idPrefix}-${mode}`).h(20).px(6).items_center().rounded(4).cursor_pointer().text_size(11)
        .when(on, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
        .when(!on, (e) => e.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => { this.setFileView(mode); cx.notify(); })
        .child(label);
    };
    const treeBtn = (id, label, tip, fn) => h_flex().id(id).h(20).px(6).items_center().rounded(4).cursor_pointer().text_size(11)
      .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((_e, cx) => { fn(); this.treeFoldRev++; this.relist(); cx.notify(); }).child(label);
    return h_flex().gap(4).items_center().flex_none()
      .when(this.fileView === "tree" && dirKeys.length > 0, (e) => e
        .child(treeBtn(`${idPrefix}-expand`, "展开", "一键展开全部文件夹", () => { for (const k of dirKeys) this.treeFolded.delete(k); }))
        .child(treeBtn(`${idPrefix}-collapse`, "收起", "一键收缩全部文件夹", () => { for (const k of dirKeys) this.treeFolded.add(k); })))
      .child(h_flex().p(2).rounded(6).bg(t.raised).gap(2).flex_none().tooltip("切换树状目录 / 平铺视图")
        .child(pill("tree", "树状"))
        .child(pill("flat", "平铺")));
  }

  // Whoever changes what a list of files shows calls this. Herdr stops a draw after 50 ms, which the
  // rows of 6000 files once took; an event or a task has 500 ms.
  relist() {
    this.getWorkFilePlan();
    const pair = this.pair(), key = pair ? `${pair.from.sha}..${pair.to.sha}` : this.sel?.sha;
    const files = this.details.get(key)?.files;
    if (files) this.getChangedFilePlan(key, files);
  }

  // The rows of Staged and Changes, kept until something in them changes.
  getWorkFilePlan() {
    const q = this.workFileQuery.trim().toLowerCase();
    const key = `${this.statusRev}\0${this.statsRev}\0${this.treeFoldRev}\0${this.fileView}\0${q}\0${this.workFolded.has("staged") ? 1 : 0}\0${this.workFolded.has("unstaged") ? 1 : 0}`;
    if (this.workPlanCache?.key === key) return this.workPlanCache.plan;
    const st = this.status;
    const filterList = (list) => {
      if (!q) return list;
      const out = [];
      for (let i = 0; i < list.length; i++) {
        if (list[i].path.toLowerCase().includes(q)) out.push(list[i]);
      }
      return out;
    };
    const staged = filterList(st.staged);
    const unstaged = filterList(st.unstaged);
    const rows = [];
    const dirKeys = [];
    const over = staged.length + unstaged.length > LIST_MAX;
    const pushGroup = (group, label, list) => {
      if (!list.length) return;
      const secKey = `sec:${group}`;
      const collapsed = this.workFolded.has(group);
      rows.push({ type: "section", key: secKey, group, label: `${label} · ${list.length}`, count: list.length, collapsed });
      if (collapsed) return;
      const withStats = list.map((f) => {
        const s = this.stats[group]?.[f.path];
        return s ? { ...f, ...s } : f;
      });
      if (this.fileView !== "tree") {
        for (let i = 0; i < withStats.length; i++) {
          const f = withStats[i];
          rows.push({ type: "file", key: `f:w-${group}:${f.path}`, group, file: f, depth: 0, tree: false });
        }
      } else {
        const tree = buildChangeTree(withStats);
        const dks = collectDirKeys(tree, `w-${group}:`);
        for (let i = 0; i < dks.length; i++) dirKeys.push(dks[i]);
        const flat = flattenChangeTree(tree, this.treeFolded, `w-${group}:`);
        for (let i = 0; i < flat.length; i++) {
          const r = flat[i];
          r.group = group;
          if (r.type !== "dir") r.tree = true;
          rows.push(r);
        }
      }
    };
    if (!over) {
      pushGroup("staged", "Staged", staged);
      pushGroup("unstaged", st.staged.length ? "Not staged" : "Changes", unstaged);
    }
    const plan = { rows, dirKeys, over };
    this.workPlanCache = { key, plan };
    return plan;
  }

  // The rows of a commit's, a stash's or a comparison's files, kept in the same way.
  getChangedFilePlan(sha, files) {
    const scope = `c-${String(sha).slice(0, 12)}`;
    const key = `${sha}\0${files.length}\0${this.treeFoldRev}\0${this.fileView}`;
    if (this.changedPlanCache?.key === key) return this.changedPlanCache.plan;
    const rows = [];
    const dirKeys = [];
    const over = files.length > LIST_MAX;
    if (over) {
      // Said instead.
    } else if (this.fileView !== "tree") {
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        rows.push({ type: "file", key: `f:${scope}:${f.path}`, file: f, depth: 0, tree: false });
      }
    } else {
      const tree = buildChangeTree(files);
      const dks = collectDirKeys(tree, `${scope}:`);
      for (let i = 0; i < dks.length; i++) dirKeys.push(dks[i]);
      const flat = flattenChangeTree(tree, this.treeFolded, `${scope}:`);
      for (let i = 0; i < flat.length; i++) {
        const r = flat[i];
        rows.push(r.type === "dir" ? r : { ...r, tree: true });
      }
    }
    const plan = { rows, dirKeys, over };
    this.changedPlanCache = { key, plan };
    return plan;
  }

  // Virtual row renderer for Changes & Commit files: ZERO .id() and ZERO event handlers (GPUI v_virtual_list compliant!).
  virtualFileRow(t, row, { workMode = false } = {}) {
    if (row.type === "section") {
      return h_flex().w_full().min_w(0).h(FILE_ROW).flex_none().px(8).gap(6).items_center().cursor_pointer()
        .text_size(11).font_semibold().text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .child(svg(CHROME(row.collapsed ? "chevron-right" : "chevron-down")).size(11).flex_none())
        .child(div().flex_1().min_w(0).truncate().child(row.label.toUpperCase()));
    }
    if (row.type === "dir") {
      const padL = 8 + row.depth * 14;
      const canStage = workMode && (row.stageableCount ?? row.fileCount) > 0;
      return h_flex().w_full().min_w(0).h(FILE_ROW).flex_none().pl(padL).pr(8).gap(6).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .child(svg(CHROME(row.collapsed ? "chevron-right" : "chevron-down")).size(11).flex_none().text_color(t.dim))
        .child(svg(CHROME("folder")).size(13).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(row.name))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(String(row.fileCount)))
        .when(row.add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${row.add}`)))
        .when(row.del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${row.del}`)))
        .when(canStage, (e) => e.child(div().flex_none().w(18).h(20).flex().items_center().justify_center().rounded(4).text_size(12).text_color(t.muted)
          .hover((s) => s.bg(t.selected).text_color(t.foreground))
          .child(row.group === "staged" ? "−" : "+")));
    }
    const f = row.file;
    const isTree = Boolean(row.tree);
    const dir = isTree ? "" : parent(f.path);
    const padL = isTree ? 8 + (row.depth ?? 0) * 14 + 14 : 8;
    return h_flex().w_full().min_w(0).h(FILE_ROW).flex_none().pl(padL).pr(8).gap(6).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .child(div().w(10).flex_none().text_size(11).text_color(markColor(t, f.mark)).child(f.mark))
      .child(isTree ? div().flex_1().min_w(0).truncate().text_size(12).child(base(f.path)) : div().flex_none().max_w(180).truncate().text_size(12).child(base(f.path)))
      .when(!isTree, (e) => e.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(dir)))
      .when(f.add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${f.add}`)))
      .when(f.del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${f.del}`)))
      .when(workMode, (e) => e.child(div().flex_none().w(18).h(20).flex().items_center().justify_center().rounded(4).text_size(12).text_color(t.muted)
        .hover((s) => s.bg(t.selected).text_color(t.foreground))
        .child(row.group === "staged" ? "−" : "+")));
  }

  handleWorkRowClick(row, hitStage, here, cx) {
    if (row.type === "section") {
      if (this.workFolded.has(row.group)) this.workFolded.delete(row.group);
      else this.workFolded.add(row.group);
      this.relist();
      cx.notify();
    } else if (row.type === "dir") {
      if (hitStage && (row.stageableCount ?? row.fileCount) > 0) {
        const paths = row.stagePaths;
        if (paths.length) this.ask({ op: row.group === "staged" ? "unstage" : "stage", paths, expect: here }, cx);
        return;
      }
      if (this.treeFolded.has(row.key)) this.treeFolded.delete(row.key);
      else this.treeFolded.add(row.key);
      this.treeFoldRev++;
      this.relist();
      cx.notify();
    } else if (row.type === "file") {
      if (hitStage) {
        this.ask({ op: row.group === "staged" ? "unstage" : "stage", paths: [row.file.path], expect: here }, cx);
        return;
      }
      this.show(row.file.path, row.group, null, { forceWork: true });
      cx.notify();
    }
  }

  heading(t, label, after) {
    return h_flex().h(24).flex_none().px(8).gap(6).items_center().text_size(11).text_color(t.dim).child(div().flex_1().child(label.toUpperCase())).children(after ?? []);
  }

  work(t) {
    const st = this.status, here = { branch: st.branch };
    const total = st.staged.length + st.unstaged.length;
    const count = st.staged.length || st.unstaged.length;
    const commitLabel = st.staged.length ? `Commit ${count} file${count === 1 ? "" : "s"}` : count ? `Commit all (${count})` : "Commit";
    const enabled = Boolean(this.message.trim() && total && !this.busy && !this.state);
    // Just committed, with no new message typed: the button pushes. Only once the graph shows
    // the commit (the push checks the branch is still on what was read).
    const to = this.pushTarget(), h = this.current();
    const offering = Boolean(this.offer && !this.message.trim() && to && h && h.sha === st.oid && (st.ahead > 0 || to.track) && !this.state);
    const pushable = offering && !this.busy;
    const writingJob = this.writing, suggestion = this.drafts.get(this.draftKey)?.suggestion;
    const selectedWho = this.activeWriter();
    const cat = this.modelCatalog;
    const chooseWriter = () => this.menu({
      kind: "writer",
      sessionLabel: cat?.sessionLabel ?? null,
      currentWriters: cat?.currentWriters ?? [],
      otherWriters: cat?.otherWriters ?? [],
      writers: (cat?.writers?.length ? cat.writers : write.WRITERS).map((w) => ({ id: w.id, label: w.label })),
      writer: this.writer,
    });
    const plan = this.getWorkFilePlan();
    const rows = plan.rows;
    const zoom = Number(settings()?.zoom) || 1;
    const narrowWork = (this.size?.width ?? 0) > 0 && (this.size.width / zoom) < 340;
    const filterBox = h_flex().flex_1().min_w(0).h(24).pl(6).pr(2).gap(2).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
      .child(Input.new(this.workFilterInput).flex_1().min_w(0).text_size(11).text_color(t.foreground))
      .when(Boolean(this.workFileQuery || this.workFilterInput.value()), (x) => x.child(div().id("git-wf-clear").flex_none().px(4).rounded(4).text_size(10).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("清空变更文件过滤")
        .on_click((_e, cx) => { cx.stop_propagation(); this.workFilterInput.set_value(""); this.workFileQuery = ""; this.relist(); this.workFilterInput.focus(); cx.notify(); }).child("✕")));
    const workActions = h_flex().flex_none().gap(4).items_center()
      .child(this.fileViewToggle(t, "git-w-view", plan.dirKeys))
      .when(st.staged.length > 0, (x) => x.child(this.button(t, "git-unstage-all", CHROME("minus"), "Unstage all", (cx) => this.ask({ op: "unstage", expect: here }, cx))))
      .when(st.unstaged.length > 0, (x) => x
        .child(this.button(t, "git-stash-all", ICON("stash"), "Stash all", (cx) => this.ask({ op: "stash", expect: here }, cx)))
        .child(this.button(t, "git-stage-all", CHROME("plus"), "Stage all", (cx) => this.ask({ op: "stage", expect: here }, cx))));
    return v_flex().size_full().min_w(0).min_h(0).overflow_hidden()
      .when(total > 0 && !narrowWork, (e) => e.child(h_flex().flex_none().h(28).px(8).gap(4).items_center().border_b(1).border_color(t.border)
        .child(filterBox)
        .child(workActions)))
      .when(total > 0 && narrowWork, (e) => e.child(v_flex().flex_none().px(8).py(4).gap(4).border_b(1).border_color(t.border)
        .child(h_flex().w_full().min_w(0).items_center().child(filterBox))
        .child(h_flex().w_full().min_w(0).items_center().justify_between().gap(4).child(workActions))))
      .child(total === 0
        ? div().flex_1().px(12).py(12).text_size(12).text_color(t.dim).child("Committed. Nothing else to commit.")
        : rows.length === 0
          ? div().flex_1().px(12).py(12).text_size(12).text_color(t.dim).child(plan.over ? `超过 ${LIST_MAX} 个文件，无法逐个列出。请用上方的过滤框缩小范围，或直接全部暂存、提交。` : "没有匹配的变更文件")
          : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
            .on_mouse_down("left", (e) => { this.workHitStage = isStageBadgeHit(e?.bounds?.width, e?.local_position?.x, settings()?.zoom); })
            .child(div().absolute().inset_0()
              .child(v_virtual_list("git-work-vlist", rows.length, FILE_ROW, (i) => rows[i].key, (range) => {
                const out = [];
                for (let i = range.start; i < Math.min(rows.length, range.end); i++) {
                  out.push(this.virtualFileRow(t, rows[i], { workMode: true }));
                }
                return out;
              }).track_scroll(this.workScroll).size_full()
                .on_item_click((key, cx) => {
                  const hit = Boolean(this.workHitStage);
                  this.workHitStage = false;
                  const row = rows.find((r) => r.key === key);
                  if (row) this.handleWorkRowClick(row, hit, here, cx);
                })
                .on_item_secondary_click((key, _event, cx) => {
                  const row = rows.find((r) => r.key === key);
                  if (!row) return;
                  if (row.type === "file") {
                    const f = row.file;
                    this.menu({ kind: "file", path: f.path, mark: f.mark, staged: row.group === "staged", work: true, both: this.stagedSet.has(f.path) && this.unstagedSet.has(f.path) });
                  } else if (row.type === "dir" && (row.stageableCount ?? row.fileCount) > 0) {
                    const paths = row.stagePaths;
                    if (paths.length) this.ask({ op: row.group === "staged" ? "unstage" : "stage", paths, expect: here }, cx);
                  }
                })))
            .child(scrollLane("git-work-vlist")))
      .child(v_flex().flex_none().p(12).gap(6).border_t(1).border_color(t.border)
        // Explicit AI Commit Writer toolbar: visible model selector + 1-click AI generate (cancelable, non-blocking switch)
        .child(h_flex().w_full().gap(6).items_center()
          .child(h_flex().id("git-write").flex_none().h(24).px(8).gap(4).items_center().rounded(6).bg(total ? tint(t.accent, "20") : t.raised).text_size(11).font_medium().text_color(writingJob ? t.accent : total ? t.accent : t.dim)
            .tooltip(writingJob ? `点击取消当前生成（${writingJob.who?.label ?? selectedWho.label} 生成中…）` : `使用 ${selectedWho.label} 自动生成提交信息`)
            .when(Boolean(total), (e) => e.cursor_pointer().hover((s) => s.bg(tint(t.accent, "32"))))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              if (this.writing) { this.writers.delete(this.draftKey); this.note = null; }
              else this.generate(cx);
              cx.notify();
            })
            .child(writingJob ? svg(CHROME("spinner")).size(12).spin(900) : svg(ICON("write")).size(12))
            .child(writingJob ? "AI 生成中…" : "✨ AI 生成提交"))
          .child(h_flex().id("git-choose-writer").flex_1().min_w(0).h(24).px(8).gap(4).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(t.foreground).cursor_pointer()
            .tooltip(`点击切换用于自动生成 Commit 信息的 AI 模型（当前：${selectedWho.label}；生成中也可随时切换）`)
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); chooseWriter(); cx.notify(); })
            .child(div().flex_1().min_w(0).truncate().child(`模型: ${selectedWho.label}`))
            .child(svg(CHROME("chevron-down")).size(11).flex_none().text_color(t.dim))))
        .when(Boolean(suggestion), (e) => e.child(h_flex().w_full().pl(8).gap(6).items_center().rounded(6).bg(tint(t.accent, "14"))
          .child(div().id("git-generated").flex_1().min_w(0).truncate().text_size(11).text_color(t.foreground).tooltip(suggestion).child(`AI 建议：${suggestion.split("\n")[0]}`))
          .child(this.button(t, "git-use-generated", ICON("write"), "用 AI 建议替换输入框内容，撤销可恢复原文", () => this.useGenerated(), { label: "采用建议" }))))
        .child(h_flex().w_full().gap(8).items_end()
          .child(h_flex().id("git-message").flex_1().min_w(0).min_h(32).px(12).py(2).items_start().rounded(8).border_1().border_color(this.commitTyping ? t.accent : t.border).cursor_text()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_key_down((e, cx) => { if (e.key === "enter" && e.modifiers?.platform) { this.commit(cx); cx.stop_propagation(); } })
            .child(div().flex_1().min_w(0).py(2).child(Textarea.new(this.input).w_full().text_size(12).text_color(t.foreground))))
          .child(offering
            ? h_flex().id("git-offer-push").h(32).px(12).gap(6).flex_none().items_center().rounded(8).bg(pushable ? t.solid : t.raised).text_color(pushable ? t.solid_foreground : t.dim).text_size(12)
              .tooltip(`Push to ${to.label}`)
              .when(pushable, (e) => e.cursor_pointer().on_click((_e, cx) => { this.push(cx); }))
              .child(this.busy === "push" ? "Pushing…" : st.ahead ? `Push ↑${st.ahead}` : "Push")
            : div().id("git-commit").h(32).px(12).flex().flex_none().items_center().rounded(8).bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12)
              .tooltip("Commit (Cmd+Enter in the message)")
              .when(enabled, (e) => e.cursor_pointer().on_click((_e, cx) => { this.commit(cx); }))
              .child(this.busy === "commit" ? "Committing…" : commitLabel))));
  }

  // Compact uncommitted-changes list for the wide-mode lower detail pane when `Uncommitted changes`
  // is selected in the center graph. Uses `git-changed-vlist` & `changedScroll` (mutually exclusive
  // with `changed()`) so ZERO element IDs collide with the right-hand `workCol`.
  workDetail(t) {
    const st = this.status, here = { branch: st.branch };
    const total = st.staged.length + st.unstaged.length;
    const plan = this.getWorkFilePlan();
    const rows = plan.rows;
    return v_flex().size_full().min_h(0).overflow_hidden()
      .child(h_flex().flex_none().h(28).px(12).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
          .child(`已暂存 ${st.staged.length} · 未暂存 ${st.unstaged.length}`))
        .when(total > 0, (e) => e.child(this.fileViewToggle(t, "git-c-view", plan.dirKeys)))
        .when(st.staged.length > 0, (x) => x.child(this.button(t, "git-wd-unstage-all", CHROME("minus"), "Unstage all", (cx) => this.ask({ op: "unstage", expect: here }, cx))))
        .when(st.unstaged.length > 0, (x) => x.child(this.button(t, "git-wd-stage-all", CHROME("plus"), "Stage all", (cx) => this.ask({ op: "stage", expect: here }, cx)))))
      .child(total === 0
        ? div().flex_1().px(12).py(12).text_size(12).text_color(t.dim).child("工作区干净，没有未提交更改。")
        : rows.length === 0
          ? div().flex_1().px(12).py(12).text_size(12).text_color(t.dim).child(plan.over ? `超过 ${LIST_MAX} 个文件，无法逐个列出。请用上方的过滤框缩小范围，或直接全部暂存、提交。` : "没有匹配的变更文件")
          : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
            .on_mouse_down("left", (e) => { this.workDetailHitStage = isStageBadgeHit(e?.bounds?.width, e?.local_position?.x, settings()?.zoom); })
            .child(div().absolute().inset_0()
              .child(v_virtual_list("git-changed-vlist", rows.length, FILE_ROW, (i) => rows[i].key, (range) => {
                const out = [];
                for (let i = range.start; i < Math.min(rows.length, range.end); i++) {
                  out.push(this.virtualFileRow(t, rows[i], { workMode: true }));
                }
                return out;
              }).track_scroll(this.changedScroll).size_full()
                .on_item_click((key, cx) => {
                  const hit = Boolean(this.workDetailHitStage);
                  this.workDetailHitStage = false;
                  const row = rows.find((r) => r.key === key);
                  if (row) this.handleWorkRowClick(row, hit, here, cx);
                })
                .on_item_secondary_click((key, _event, cx) => {
                  const row = rows.find((r) => r.key === key);
                  if (!row) return;
                  if (row.type === "file") {
                    const f = row.file;
                    this.menu({ kind: "file", path: f.path, mark: f.mark, staged: row.group === "staged", work: true, both: this.stagedSet.has(f.path) && this.unstagedSet.has(f.path) });
                  } else if (row.type === "dir" && (row.stageableCount ?? row.fileCount) > 0) {
                    const paths = row.stagePaths;
                    if (paths.length) this.ask({ op: row.group === "staged" ? "unstage" : "stage", paths, expect: here }, cx);
                  }
                })))
            .child(scrollLane("git-changed-vlist")));
  }

  // The files of a commit or a stash.
  changed(t, sha, top) {
    const d = this.details.get(sha);
    const files = d?.files ?? [];
    const plan = this.getChangedFilePlan(sha, files);
    const rows = plan.rows;
    let add = 0, del = 0;
    for (let i = 0; i < files.length; i++) { add += files[i].add || 0; del += files[i].del || 0; }
    return v_flex().size_full().min_h(0).overflow_hidden()
      .child(v_flex().flex_none().p(6).pb(0)
        .child(top(d))
        .child(this.heading(t, d?.loading || !d ? "Reading…" : d.error ? "Could not be read" : `${files.length} file${files.length === 1 ? "" : "s"}`, [
          ...(files.length ? [this.fileViewToggle(t, "git-c-view", plan.dirKeys)] : []),
          div().text_color(t.ansi2).child(add ? `+${add}` : ""),
          div().text_color(t.ansi1).child(del ? `−${del}` : ""),
        ])))
      .child(rows.length === 0
        ? div().flex_1().px(12).py(8).text_size(12).text_color(t.dim).child(d?.loading || !d ? "" : plan.over ? `超过 ${LIST_MAX} 个文件，无法逐个列出。` : "No files changed")
        : div().flex_1().w_full().min_h(0).relative().overflow_hidden()
          .child(div().absolute().inset_0()
            .child(v_virtual_list("git-changed-vlist", rows.length, FILE_ROW, (i) => rows[i].key, (range) => {
              const out = [];
              for (let i = range.start; i < Math.min(rows.length, range.end); i++) {
                out.push(this.virtualFileRow(t, rows[i], { workMode: false }));
              }
              return out;
            }).track_scroll(this.changedScroll).size_full()
              .on_item_click((key, cx) => {
                const row = rows.find((r) => r.key === key);
                if (!row) return;
                if (row.type === "dir") {
                  if (this.treeFolded.has(row.key)) this.treeFolded.delete(row.key);
                  else this.treeFolded.add(row.key);
                  this.treeFoldRev++;
                  this.relist();
                  cx.notify();
                } else if (row.type === "file") {
                  this.show(row.file.path, row.file.untracked ? "untracked" : null);
                  cx.notify();
                }
              })
              .on_item_secondary_click((key) => {
                const row = rows.find((r) => r.key === key);
                if (row?.type === "file") this.menu({ kind: "file", path: row.file.path, mark: row.file.mark, staged: false, work: false });
              })))
          .child(scrollLane("git-changed-vlist")));
  }

  detail(t) {
    const s = this.sel;
    if (!s) return div().p(16).text_size(12).text_color(t.dim).child(this.root ? "Select a commit to see what it changed" : "");
    if (s.kind === "work") return this.work(t);
    if (s.kind === "stash") {
      const stash = this.stashes.find((x) => x.sha === s.sha);
      if (!stash) return div();
      const same = { refs: [[stash.ref, stash.sha]] };
      return this.changed(t, s.sha, () => v_flex().px(8).pt(4).pb(6).gap(6)
        .child(div().text_color(t.foreground).child(stash.subject || stash.ref))
        .child(h_flex().gap(4).items_center().text_size(11).text_color(t.dim)
          .child(div().flex_1().child(`${stash.ref} · ${git.when(stash.time)}`))
          .child(this.button(t, "git-stash-apply", ICON("down"), "Apply, and keep the stash", (cx) => this.ask({ op: "stash-apply", ref: stash.ref, expect: same }, cx), { label: "Apply" }))
          .child(this.button(t, "git-stash-pop", ICON("down"), "Apply, and drop the stash", (cx) => this.ask({ op: "stash-pop", ref: stash.ref, expect: same }, cx), { label: "Pop" }))));
    }
    const pair = this.pair();
    if (pair) return this.changed(t, `${pair.from.sha}..${pair.to.sha}`, (d) => this.compared(t, pair, d));
    const c = this.commits[this.index.get(s.sha)] ?? this.searchHits?.commits?.[this.searchHits?.index?.get(s.sha)];
    if (!c) return div();
    const runInfo = this.hub?.runs?.[c.sha];
    return this.changed(t, c.sha, (d) => {
      const body = (d?.body ?? c.subject).split("\n"), rest = unwrap(body.slice(1).join("\n").trim());
      return v_flex().px(8).pt(4).pb(6).gap(6)
        .child(div().text_color(t.foreground).font_medium().child(body[0] || c.subject))
        .when(Boolean(rest), (e) => e.child(div().text_size(12).text_color(t.muted).child(rest.length > 1200 ? `${rest.slice(0, 1200)}…` : rest)))
        .child(h_flex().gap(6).items_center().text_size(11).text_color(t.dim)
          .child(div().flex_1().min_w(0).truncate().child(`${c.author} · ${git.when(c.time)}`))
          .when(Boolean(runInfo), (e) => e.child(h_flex().id("git-run").flex_none().gap(4).items_center().cursor_pointer().hover((x) => x.text_color(t.foreground)).tooltip(`${runInfo?.name} · ${runInfo?.state === "fail" ? "Show failed step" : "Open workflow run"}`)
            .on_click((_e, cx) => this.ask(runInfo.state === "fail" ? { op: "failure", run: runInfo } : { op: "url", url: runInfo.url }, cx))
            .child(div().w(6).h(6).rounded(4).bg(checkColor(t, runInfo?.state)))
            .child(div().child(runInfo?.state === "fail" ? "failed" : runInfo?.state === "running" ? "running" : "passed"))))
          .child(h_flex().id("git-sha").flex_none().gap(4).items_center().cursor_pointer().hover((x) => x.text_color(t.foreground)).tooltip("Copy the commit ID")
            .on_click((_e, cx) => this.ask({ op: "copy", text: c.sha }, cx))
            .child(div().font_family(settings().font_family ?? "JetBrains Mono").child(short(c.sha)))
            .child(svg(ICON("copy")).size(10))));
    });
  }

  // Above the files two commits differ by: the two of them, the older one first. A click on
  // one scrolls the graph to its row. `d`: what was read of them.
  compared(t, pair, d) {
    const mono = settings().font_family ?? "JetBrains Mono";
    const end = (label, c) => h_flex().id(`git-end-${label}`).h(20).mx(-4).px(4).gap(6).items_center().rounded(6).text_size(12).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip("Show in the graph")
      .on_click((_e, cx) => { this.reveal(c.sha); cx.notify(); })
      .child(div().flex_none().w(28).text_size(10).text_color(t.accent).child(label))
      .child(div().flex_none().text_size(11).text_color(t.dim).font_family(mono).child(short(c.sha)))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(c.subject))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(git.ago(c.time)));
    return v_flex().px(8).pt(4).pb(6).gap(6)
      .child(div().text_color(t.foreground).font_medium().child("Changes between two commits"))
      .child(v_flex().gap(2).child(end("from", pair.from)).child(end("to", pair.to)))
      // Not one after the other: the diff is of one commit's files with the other's.
      .when(Boolean(d?.apart), (e) => e.child(div().text_size(11).text_color(t.muted)
        .child("Separate lines of history: what only the first commit has shows as removed.")));
  }

  // The lower half's height, from `split`: before it was ever dragged, 42% of the panel
  // between 170 and 460 px, as it always was.
  lower(tall) {
    const want = this.split === null ? Math.max(170, Math.min(460, tall * SPLIT)) : tall * this.split;
    return Math.round(Math.max(SPLIT_LEAST, Math.min(tall - SPLIT_LEAST - 80, want)));
  }

  // The line between the graph and the lower half: dragged, it moves; a double-click puts it
  // back where it was at first. It reaches 3 px above the line, over the graph's last row.
  splitter(t, lower) {
    return div().id("git-split").absolute().left(0).right(0).top(-4).h(7).cursor_row_resize()
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (e.click_count > 1) { this.split = null; this.remember("split", ""); this.dragging = null; cx.notify(); return; }
        // The next frame draws the window's observers: the drag follows the pointer from there.
        this.dragging = { y: e.position.y, from: lower };
        cx.notify();
      });
  }

  // The pointer moved with the line held. Positions come in the window's pixels.
  drag(m, zoom, tall, cx) {
    const d = this.dragging;
    if (!d) return;
    // Its release went outside the window and was never seen.
    if (m.pressed_button !== "left") { this.drop(cx); return; }
    // Kept inside lower()'s limits, so dragging back past one moves the line at once.
    const to = Math.max(SPLIT_LEAST, Math.min(tall - SPLIT_LEAST - 80, d.from + (d.y - m.position.y) / zoom));
    this.split = to / tall;
    cx.notify();
  }

  drop(cx) {
    if (!this.dragging) return;
    this.dragging = null;
    if (this.split !== null) this.remember("split", String(this.split));
    cx.notify();
  }

  colSplitter(t, side, curWidth) {
    const isLeft = side === "left";
    const el = div().id(isLeft ? "git-ref-split" : "git-work-split").absolute().top(0).bottom(0).w(7).cursor_col_resize()
      .hover((s) => s.bg(tint(t.accent, "35")))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (e.click_count > 1) {
          if (isLeft) { this.refWidth = null; this.remember("refWidth", ""); }
          else { this.workWidth = null; this.remember("workWidth", ""); }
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
      this.refWidth = computeGitLayout(wide, true, this.workWidth, want).refWidth;
    } else {
      const want = d.from + (d.x - m.position.x) / zoom;
      this.workWidth = computeGitLayout(wide, this.refSidebar, want, this.refWidth).workWidth;
    }
    cx.notify();
  }

  dropCol(cx) {
    const d = this.colDragging;
    if (!d) return;
    this.colDragging = null;
    if (d.side === "left" && this.refWidth !== null) this.remember("refWidth", String(this.refWidth));
    if (d.side === "right" && this.workWidth !== null) this.remember("workWidth", String(this.workWidth));
    cx.notify();
  }

  isStandaloneNow() {
    if (this.standalone || this.ownTab) return true;
    return Boolean(this._inTabPane);
  }

  render(cx) {
    if (this.other) return this.other.render(cx);
    const allSpaces = spaces() ?? [];
    const allPanes = panes() ?? [];
    const foc = focused();
    const activeSpace = allSpaces.find((s) => s.active) ?? null;
    if (this.standalone && !this.ownTab) {
      if (foc?.tab && allPanes.some((x) => x.tab === foc.tab && x.mod === MOD)) this.ownTab = foc.tab;
    }
    const activeTabId = activeSpace?.tabs?.find((tb) => tb.active)?.id ?? foc?.tab ?? null;
    this._inTabPane = Boolean(activeTabId && allPanes.some((x) => x.tab === activeTabId && x.mod === MOD));
    for (const [name, value] of Object.entries(this.pending)) localStorage.setItem(name, value);
    this.pending = {};
    // Written, or committed, in another view of the repository.
    if (this.draftKey && this.draftText(this.draftKey) !== this.message) this.showDraft(this.draftKey);
    const shown = isGitPanelVisible({
      pin: this.pin,
      standalone: this.standalone,
      ownTab: this.ownTab,
      layoutVisible: visible(),
      activeSpace,
      allPanes,
      modName: MOD,
    });
    if (shown && this.key() !== this.context) {
      if (!this._contextScheduled) {
        this._contextScheduled = true;
        this.after(cx, async (cx) => { this._contextScheduled = false; if (this.key() !== this.context) this.refresh(cx); });
      }
    } else if (shown && this.stale && !this.loading) {
      if (!this._staleScheduled && Date.now() - (this.last ?? 0) >= pollThrottleMs(this.cost)) {
        this._staleScheduled = true;
        this.after(cx, async (cx) => { this._staleScheduled = false; if (this.stale && !this.loading) this.refresh(cx); });
      }
    }
    const index = shown && shared("git-panel.index-changed");
    if (index && index.at !== this.indexChange && index.root === this.root && (index.on ?? null) === this.on) {
      this.indexChange = index.at;
      this.after(cx, async (cx) => { this.stale = true; this.refresh(cx); });
    }
    // A menu or a dialog left something to do. Deduplicated by request timestamp so non-matching copies never storm.
    const waitReq = shown ? shared("git-panel.request") : null;
    if (waitReq && waitReq.at !== this._lastWaitReqAt && !this._opsScheduled) {
      this._lastWaitReqAt = waitReq.at;
      this._opsScheduled = true;
      this.after(cx, async (cx) => {
        this._opsScheduled = false;
        const r = ops.take((r) => r.root === this.root && (r.on ?? null) === (this.on ?? null));
        if (r) { await this.act(r, cx); cx.notify(); }
      });
    }
    const t = theme();
    // Seed Frame-1 logical width from cached mode width so wide tabs never flash narrow before on_size_change fires.
    const standaloneNow = this.isStandaloneNow();
    const zoom = Number(settings()?.zoom) || 1;
    const tall = (this.size?.height ?? 700) / zoom;
    const wide = resolveLogicalWidth({
      measuredPx: this.size?.width ?? null,
      zoom,
      isStandalone: standaloneNow,
      cachedWide: standaloneNow ? gitSizeCache.wide : gitSizeCache.narrow,
      defaultWide: 1280,
      defaultNarrow: 380,
    });
    this._renderedWide = wide;
    this._renderedTall = tall;
    const lay = computeGitLayout(wide, this.refSidebar, this.workWidth, this.refWidth);
    const isWide = lay.showWorkColumn;
    const lower = this.lower(tall);
    if (shown) this.syncModels(cx, activeSpace, allPanes, foc);
    // Bare in the sheet, as Herdr's own Changes: no frame of its own, a 32 px header with no
    // line. A window (`props().overlay`, a pinned folder) is never in the sheet; `props().bare`
    // says so outright.
    const p = props(), bare = this.bare = p?.bare === true || (!p?.overlay && !this.pin && inSheet());
    const el = v_flex().id("git-panel").relative().size_full().min_w(0).min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .when(!bare, (e) => e.rounded(8).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_size_change((size, cx) => {
        if (this.size?.width === size.width && this.size?.height === size.height) return;
        const z = Number(settings()?.zoom) || 1;
        const nextW = size.width / z;
        if (nextW > 0) {
          if (this.isStandaloneNow()) gitSizeCache.wide = nextW;
          else gitSizeCache.narrow = nextW;
        }
        const needNotify = shouldNotifySizeChange(this._renderedWide, this._renderedTall, size, z);
        this.size = size;
        if (needNotify) cx.notify();
      })
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      })
      .when(Boolean(this.dragging || this.colDragging), (e) => e
        .on_window_mouse_move((m, cx) => {
          if (this.dragging) this.drag(m, zoom, tall, cx);
          if (this.colDragging) this.dragCol(m, zoom, wide, cx);
        })
        .on_window_mouse_up("left", (_m, cx) => {
          if (this.dragging) this.drop(cx);
          if (this.colDragging) this.dropCol(cx);
        }))
      .child(this.head(t, lay, wide));
    if (this.root && this.forgeRemotesRoot !== `${this.on ?? ""}\0${this.root}`) {
      const remKey = `${this.on ?? ""}\0${this.root}`, rRoot = this.root, rOn = this.on;
      this.forgeRemotesRoot = remKey;
      this.after(cx, async (cx) => {
        const rem = await forgeCli.readRemotes(rRoot, rOn);
        if (this.forgeRemotesRoot === remKey) {
          this.forgeRemotes = rem;
          cx.notify();
          if (this.prewarmedKey !== remKey) {
            this.prewarmedKey = remKey;
            await cx.sleep(350);
            if (this.forgeRemotesRoot === remKey) forgeCli.prewarmForge?.(rRoot, rOn, rem);
          }
        }
      });
    }
    if (!this.root) el.child(div().p(16).text_color(t.dim).child(resolveEmptyRepoLabel({ error: this.error, loading: this.loading, stale: this.stale, contextChanged: this.key() !== this.context })));
    else if (lay.showWorkColumn && (this.mainTab === "github" || this.mainTab === "gitlab")) {
      const ctrl = this.mainTab === "gitlab" ? this.glForge : this.ghForge;
      el.child(ctrl.render(t, this.forgeCtx(), isWide, cx));
    } else if (lay.showWorkColumn) {
      const nextSel = resolveWideSelection({
        sel: this.sel,
        detailClosed: this.detailClosed,
        headSha: (this.status?.oid && this.index.has(this.status.oid)) ? this.status.oid : null,
        fallbackSha: this.commits.find((c) => c.sha !== WORK)?.sha ?? null,
      });
      if (nextSel && nextSel !== this.sel) this.pick(nextSel);
      const inspectSel = !this.detailClosed && Boolean(this.sel);
      const inspectH = lower;
      const workTotal = this.status.staged.length + this.status.unstaged.length;
      const workFocused = this.sel?.kind === "work";
      const centerPane = v_flex().flex_1().h_full().min_w(0).min_h(0).overflow_hidden()
        .child(lay.mode === "wide3" ? this.graph(t, lay.graphWidth) : (this.view === "refs" ? this.refs(t, lay.graphWidth) : this.graph(t, lay.graphWidth)))
        .when(inspectSel, (x) => x.child(v_flex().flex_none().relative().h(inspectH).border_t(1).border_color(this.dragging ? t.accent : t.border).overflow_hidden()
          .child(h_flex().flex_none().h(28).px(12).gap(6).items_center().bg(t.raised).border_b(1).border_color(t.border)
            .child(div().flex_1().text_size(11).font_semibold().text_color(workFocused ? t.accent : t.muted).child(workFocused ? `未提交更改 (${workTotal})` : this.sel?.kind === "stash" ? "贮藏详情" : this.pair() ? "提交对比" : "提交详情"))
            .child(h_flex().id("git-close-inspect").h(20).px(6).items_center().rounded(4).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("关闭详情").on_click((_e, cx) => { this.detailClosed = true; cx.notify(); }).child("✕")))
          .child(div().flex_1().min_h(0).relative().child(workFocused ? this.workDetail(t) : this.detail(t)))
          .child(this.splitter(t, inspectH))));
      const workCol = v_flex().flex_none().relative().w(lay.workWidth).h_full().min_h(0).overflow_hidden().border_l(1).border_color(this.colDragging?.side === "right" ? t.accent : workFocused ? tint(t.accent, "66") : t.border)
        .child(h_flex().flex_none().h(32).px(12).gap(6).items_center().border_b(1).border_color(workFocused ? tint(t.accent, "44") : t.border).when(workFocused, (x) => x.bg(tint(t.accent, "14")))
          .child(div().flex_1().text_size(12).font_semibold().text_color(workFocused ? t.accent : t.foreground).child(`工作区更改 & 提交 (${workTotal})`))
          .when(this.status.unstaged.length > 0, (x) => x.child(this.button(t, "git-col-stage-all", CHROME("plus"), "暂存全部更改", (cx) => this.ask({ op: "stage", expect: { branch: this.status.branch } }, cx), { label: "全暂存" }))))
        .child(v_flex().flex_1().w_full().min_h(0).overflow_hidden().child(this.work(t)))
        .child(this.colSplitter(t, "right", lay.workWidth));
      el.child(h_flex().flex_1().w_full().min_w(0).min_h(0).items_stretch().overflow_hidden()
        .when(lay.showRefColumn, (x) => x.child(v_flex().flex_none().relative().w(lay.refWidth).h_full().min_h(0).overflow_hidden().border_r(1).border_color(this.colDragging?.side === "left" ? t.accent : t.border)
          .child(this.refs(t, lay.refWidth))
          .child(this.colSplitter(t, "left", lay.refWidth))))
        .child(centerPane)
        .child(workCol));
    } else {
      // Narrow right-sidebar mode: dedicated tab content (default = work: Changes + Stage + Tree/Flat + AI Commit)
      const st = this.status;
      if (this.sidebarTab === "work") {
        el.child(v_flex().flex_1().w_full().min_h(0).overflow_hidden().child(this.work(t)));
      } else if (this.sidebarTab === "graph") {
        const showDet = Boolean(this.sel && this.sel.kind !== "work" && !this.detailClosed);
        el.child(this.graph(t, wide))
          .when(showDet, (x) => x.child(v_flex().flex_none().relative().h(lower).border_t(1).border_color(this.dragging ? t.accent : t.border).overflow_hidden()
            .child(h_flex().flex_none().h(24).px(12).gap(6).items_center().bg(t.raised).border_b(1).border_color(t.border)
              .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child(this.sel?.kind === "stash" ? "贮藏详情" : this.pair() ? "提交对比" : "提交详情"))
              .child(div().id("git-sb-close-det").px(6).rounded(4).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => { this.detailClosed = true; cx.notify(); }).child("✕")))
            .child(div().flex_1().min_h(0).relative().child(this.detail(t)))
            .child(this.splitter(t, lower))));
      } else if (this.sidebarTab === "branches") {
        if (!["branches", "local", "remote", "worktrees"].includes(this.refScope)) {
          this.refScope = "branches";
          this.refPlanCache = null;
        }
        el.child(h_flex().flex_none().h(32).px(8).gap(6).items_center().border_b(1).border_color(t.border)
          .child(this.button(t, "git-sb-new-br", CHROME("git-branch"), "新建并切换分支", () => this.openNaming({ what: "branch", at: st.oid, go: true }), { off: !st.oid, label: "+ 新建分支" }))
          .child(this.button(t, "git-sb-new-wt", CHROME("folder"), "新建 Git Worktree…", () => this.openNaming({ what: "worktree-add", at: st.oid, newBranch: true }), { off: !st.oid, label: "+ Worktree" })))
          .child(v_flex().flex_1().w_full().min_h(0).overflow_hidden().child(this.refs(t, wide)));
      } else if (this.sidebarTab === "tags-stashes") {
        if (!["tags-stashes", "tags", "stashes"].includes(this.refScope)) {
          this.refScope = "tags-stashes";
          this.refPlanCache = null;
        }
        el.child(h_flex().flex_none().h(32).px(8).gap(6).items_center().border_b(1).border_color(t.border)
          .child(this.button(t, "git-sb-new-tag", ICON("tag"), "在当前提交新建 Tag", () => this.openNaming({ what: "tag", at: st.oid }), { off: !st.oid, label: "+ 新建 Tag" }))
          .child(this.button(t, "git-sb-new-stash", ICON("stash"), "贮藏当前工作区更改…", () => this.openNaming({ what: "stash", branch: st.branch ?? null }), { off: !(st.staged.length + st.unstaged.length), label: "+ 贮藏更改" })))
          .child(v_flex().flex_1().w_full().min_h(0).overflow_hidden().child(this.refs(t, wide)))
          .when(this.sel?.kind === "stash" && !this.detailClosed, (x) => x.child(div().flex_none().relative().h(Math.min(220, lower)).border_t(1).border_color(t.border)
            .child(this.detail(t))));
      } else {
        const ctrl = this.sidebarForgeProvider === "gitlab" ? this.glForge : this.ghForge;
        el.child(h_flex().flex_none().h(32).px(8).gap(4).items_center().border_b(1).border_color(t.border)
          .child(h_flex().id("git-sbf-gh").h(20).px(8).items_center().rounded(6).cursor_pointer().text_size(11)
            .bg(this.sidebarForgeProvider === "github" ? t.selected : t.raised)
            .text_color(this.sidebarForgeProvider === "github" ? t.foreground : t.muted)
            .on_click((_e, cx) => { if (this.sidebarForgeProvider === "github") return; this.sidebarForgeProvider = "github"; this.remember("sidebarForgeProvider", "github"); cx.notify(); }).child("GitHub PR"))
          .child(h_flex().id("git-sbf-gl").h(20).px(8).items_center().rounded(6).cursor_pointer().text_size(11)
            .bg(this.sidebarForgeProvider === "gitlab" ? t.selected : t.raised)
            .text_color(this.sidebarForgeProvider === "gitlab" ? t.foreground : t.muted)
            .on_click((_e, cx) => { if (this.sidebarForgeProvider === "gitlab") return; this.sidebarForgeProvider = "gitlab"; this.remember("sidebarForgeProvider", "gitlab"); cx.notify(); }).child("GitLab MR")))
          .child(ctrl.render(t, this.forgeCtx(), false, cx));
      }
    }
    // Floating state & note overlays (Zero-CLS + click-through protected)
    if (this.state) {
      el.child(h_flex().id("git-state-bar").absolute().bottom(this.note ? 54 : 12).left(0).right(0).justify_center().px(12)
        .child(h_flex().max_w(480).px(12).h(36).gap(8).items_center().rounded(8).bg(t.popover).border_1().border_color(tint(t.blocked, "66")).shadow_md().text_size(12).text_color(t.foreground)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .child(div().flex_none().w(7).h(7).rounded(4).bg(t.blocked))
          .child(div().min_w(0).truncate().child(`${this.state} in progress`))
          .when(this.state !== "Bisect", (x) => x
            .child(h_flex().id("git-state-continue").h(20).px(8).items_center().rounded(6).bg(t.solid).text_color(t.solid_foreground).text_size(11).cursor_pointer().hover((s) => s.opacity(0.88))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.ask({ op: "state-continue", state: this.state }, cx); }).child("Continue"))
            .child(h_flex().id("git-state-abort").h(20).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border).text_color(t.ansi1).text_size(11).cursor_pointer().hover((s) => s.bg(t.hover))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.openConfirm({
                  title: `Abort ${this.state}?`,
                  detail: `确定中止当前正在进行的 ${this.state} 操作并回退工作区状态吗？`,
                  button: `Abort ${this.state}`, danger: true,
                  request: { op: "state-abort", state: this.state },
                });
              }).child("Abort")))));
    }
    if (this.note) {
      el.child(h_flex().id("git-note").absolute().bottom(12).left(0).right(0).justify_center().px(12).tooltip(this.note.error ?? this.note.text ?? "")
        .child(h_flex().max_w(520).px(12).h(36).gap(8).items_center().rounded(8).bg(t.popover).border_1().border_color(this.note?.error ? tint(t.ansi1, "66") : t.border).shadow_md().text_size(12)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .text_color(this.note?.error ? t.ansi1 : t.muted)
          .child(div().min_w(0).truncate().child(this.note?.error ?? this.note?.text ?? ""))
          .child(div().id("git-note-x").flex_none().px(4).cursor_pointer().text_color(t.dim).hover((s) => s.text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.note = null; cx.notify(); }).child("✕"))));
    }
    const tasks = this.tasks;
    this.tasks = [];
    for (const body of tasks) this.after(cx, body);
    return el;
  }
}
