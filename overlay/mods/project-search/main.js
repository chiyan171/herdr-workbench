// Search in every file of the project, and replace: a panel beside Files and Changes.
//
// The project is the repository the focused pane is in, else its folder. ripgrep does the
// searching (search.js says what it is asked), on the project's own machine: what git ignores
// is left out unless asked for, and filters narrow it to some files. In a repository the search
// runs as the query is typed; elsewhere (a home folder is a lot to read) on Enter.
//
// A result opens in the tab's editor (the `file-editor` mod) with the match selected. Drag one
// onto a terminal to paste its path; right-click it for more (menu.js). With the replace row
// open every match shows what it becomes: replace one, a file's, or all of them. The files are
// written at once, and the last replace can be taken back from here.
//
// Others ask for a search through shared state, then run the command `project-search.open`:
//   project-search.ask  { query?, to?, folder?, on?, focus?, at }
// `to`: what to replace it with, which opens the replace row. `folder`: absolute, to search only
// there. `focus: false` leaves the keyboard where it is.
// A copy with props { keys: true, show: { stack, child, panel } } draws nothing: it sits in a
// block that is always shown, takes that command while the panel is hidden, and shows it.
// The panel's own props: { back: { stack, child } }, what its header's Files button shows, and
// { root, on }: a folder to search whatever pane has the focus.
//
// Key commands (keys.json): toggle, open, next, prev (to the next result, from anywhere), undo (the
// last replace), and for the panel's own keys: list, tab, back-tab, older, newer.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { spaces, panes, focused, exec, theme, settings, props, openOverlay, notify, nextCommand, run, shared, setShared, home, checking, layout, window as app } from "herdr";
import Menu from "./menu.js";
import Confirm from "./confirm.js";
import * as search from "./search.js";
import * as ops from "./ops.js";
import { openExternalTarget } from "./open-external.js";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";

const PENDING_WORKSPACE_MS = 1500;
function openInFilesWorkspace({ path, on = null, select = null, forceEditor = false }) {
  const sp = spaces().find((s) => s.active);
  if (!forceEditor && !select && /\.html?$/i.test(path) && !on && !sp?.machine) {
    if (shared("web.openPolicy") === "external" || shared("web.engine") === "external") {
      openExternalTarget(path, { exec, platform: app()?.platform ?? "macos", browserCfg: shared("web.externalBrowser") });
      return;
    }
  }
  const now = Date.now();
  const tabIds = new Set((sp?.tabs ?? []).map((t) => t.id));
  const tracked = sp?.id ? shared("herdr.toolTabs")?.[`${sp.id}\neditor`] : null;
  const existing = (tracked && tabIds.has(tracked) ? tracked : null)
    ?? panes().find((p) => p.mod === EDITOR && tabIds.has(p.tab))?.tab
    ?? (sp?.tabs ?? []).find((t) => t.name === "Files" && !(Array.isArray(t.terminals) && t.terminals.length > 0))?.id
    ?? null;
  if (existing) {
    setShared(`${EDITOR}.open`, { space: sp?.id ?? null, tab: existing, path, on, select, forceEditor, at: now });
    run("tab.select", { id: existing });
    return;
  }
  const curQ = Array.isArray(shared("herdr.fileOpenQueue")) ? shared("herdr.fileOpenQueue") : [];
  setShared("herdr.fileOpenQueue", [...curQ, { space: sp?.id ?? null, path, on, select, forceEditor, at: now }]);
  const pending = `herdr.pendingFilesWorkspace.${sp?.id}`;
  if (sp?.id && now - (shared(pending) ?? 0) < PENDING_WORKSPACE_MS) return;
  if (sp?.id) setShared(pending, now);
  run("tab.new", { name: "Files", space: sp?.id, mod: EDITOR, props: { workspace: sp?.id ?? null } });
}
import * as external from "./external-apps.js";
import * as fieldKeys from "./fieldkeys.js";
import { scrollLane } from "./scroll-lane.js";

const MOD = "project-search";
// The mod that shows a file, one pane a tab, and what it reads in shared state (its header).
const EDITOR = "file-editor";
const ASK = "project-search.ask";
const TOGGLE_ASK = "project-search.toggle-ask";
// Herdr's own: the panels its tab bar counts as enabled (ids of the layout's panel stack).
const PANELS = "workspace.panels";
// An ask older than this was left by a window that closed before it was taken.
const FRESH = 10000;
// How long after the last key the search runs, and the fields are put in localStorage.
const TYPE_AFTER = 150, STASH_AFTER = 800;
const STORE = "state";
const HISTORY = 30;
// The most text a replace keeps to be taken back, before and after together.
const UNDO_MOST = 24000000;
// The panel may not be drawn yet when it is asked to take the keyboard: it is tried again.
const REFOCUS = [150, 450];
// How long a folder's repository is remembered.
const TOP_FOR = 60000;
const ICON = {
  right: "mods/workspace-chrome/chevron-right.svg", down: "mods/workspace-chrome/chevron-down.svg",
  x: "mods/workspace-chrome/x.svg", files: "mods/workspace-chrome/files.svg",
  replace: `mods/${MOD}/replace.svg`, all: `mods/${MOD}/replace-all.svg`, collapse: `mods/${MOD}/collapse.svg`,
  expand: `mods/${MOD}/expand.svg`, refresh: `mods/${MOD}/refresh.svg`, more: `mods/${MOD}/more.svg`,
};

const num = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");
const count = (n, one, many) => `${num(n)} ${n === 1 ? one : many}`;
const clip = (s, most = 60) => (s.length > most ? `${s.slice(0, most)}…` : s);
// A theme color, see-through.
const tint = (color, alpha) => (/^#[0-9a-f]{6}$/i.test(color ?? "") ? color + alpha : color);
const fileKey = (path) => `\n${path}`;
const placeKey = ({ on, cwd }) => `${on ?? ""}\n${cwd ?? ""}`;
function findBlock(node, id) {
  if (!node || !id) return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const match = findBlock(child, id);
    if (match) return match;
  }
  return null;
}

// Whether the panel's block in the layout (this mod's, not the keys-only one) is inside the
// `sheet`, where Herdr 0.1.19 draws its own Files and Changes bare (`props: { bare: true }`).
// This one takes no new props: views with the same props share `localStorage`. One walk of the
// layout a draw, and only from `render()`.
function inSheet() {
  const walk = (node, inside) => {
    if (!node || typeof node !== "object") return null;
    const here = inside || node.id === "sheet";
    if (node.content?.mod === MOD && !node.content.props?.keys) return here;
    for (const child of node.children ?? []) {
      const found = walk(child, here);
      if (found !== null) return found;
    }
    return null;
  };
  return walk(layout(), false) === true;
}

export default class ProjectSearch extends View {
  init(_props, cx) {
    const p = props();
    // Down, Tab and Shift+Tab in the fields (keys.json, `mod:project-search > Input`): see fieldkeys.js.
    fieldKeys.bind(MOD, cx);
    // Opened by itself as a popup or a dialog: a result's menu, the Replace All question.
    const Other = p?.menu ? Menu : p?.confirm ? Confirm : null;
    if (Other) {
      this.overlay = p?.overlay ?? null;
      if (!checking() && this.overlay) enterOverlay(this.overlay, shared, setShared);
      this.other = new Other();
      this.other.init(cx);
      return;
    }
    // The copy that only listens for the key (see the header).
    if (p?.keys) {
      this.keysOnly = true;
      // Not in a check: the loop would be left stranded, and the shared state written.
      if (checking()) return;
      cx.spawn(async cx => {
        // Herdr's tab bar remembers which panel each space shows, among the ones listed in
        // its own shared state: listed there, Search is still shown on coming back to a space.
        const listed = shared(PANELS);
        if (p.show?.child && Array.isArray(listed) && !listed.includes(p.show.child)) setShared(PANELS, [...listed, p.show.child]);
        for (;;) {
          const name = await nextCommand();
          try {
            if (name === "open") this.summon(p.show);
            if (name === "toggle") this.toggle(p.show, cx);
          } catch (e) { console.log(`project-search keys command error: ${e?.message ?? e}`); }
        }
      });
      return;
    }
    this.back = p?.back ?? null;
    this.fixed = typeof p?.root === "string" && p.root ? { cwd: p.root, on: p.on ?? null } : null;
    this.held = new Map(); // tab: its last focused terminal pane (see location())
    this.tops = new Map(); // a folder: its repository's top folder, and when that was read
    this.where = null; // the pane's place, as last seen
    this.ctx = null; // what is searched: { key, root, on, name, repo, auto }
    this.placing = 0;
    this.handle = cx.focus_handle(); // the list's place for the keyboard
    this.scroll = VirtualListScrollHandle.new();
    this.foldedRev = 0;
    this._rowsCache = null;
    let kept = null;
    try { kept = JSON.parse(localStorage.getItem(STORE) ?? "null"); } catch { kept = null; }
    const text = (v) => (typeof v === "string" ? v : "");
    // cs: match case. word: whole words. ignored: also what git ignores. replacing, details:
    // the replace row and the filters are open (closed, they don't count).
    this.opt = { cs: Boolean(kept?.cs), word: Boolean(kept?.word), regex: Boolean(kept?.regex), ignored: Boolean(kept?.ignored), replacing: Boolean(kept?.replacing), details: Boolean(kept?.details) };
    this.history = Array.isArray(kept?.history) ? kept.history.filter((q) => typeof q === "string" && q).slice(0, HISTORY) : [];
    this.historyAt = -1; // which of them is in the field, -1: what was typed (`draft`)
    this.draft = "";
    this.query = InputState.new({ placeholder: "Search", value: text(kept?.query) });
    this.to = InputState.new({ placeholder: "Replace", value: text(kept?.to) });
    this.include = InputState.new({ placeholder: "files to include: src, *.ts, ./docs", value: text(kept?.include) });
    this.exclude = InputState.new({ placeholder: "files to exclude", value: text(kept?.exclude) });
    this.field = null; // the name of the field that has the keyboard
    for (const [name, input] of Object.entries(this.inputs())) {
      input.on("change", (_e, cx) => this.edited(name, cx));
      input.on("submit", (_e, cx) => { this.remember(); this.go(cx); });
      input.on("focus", (_e, cx) => { this.field = name; cx.notify(); });
      input.on("blur", (_e, cx) => { if (this.field === name) this.field = null; cx.notify(); });
    }
    this.result = null; // what search.parse() gave, with { want, o, root, on, repo }: the search it is of
    this.error = null; // or why there is none: { text, pattern }
    this.running = null; // the search under way, as `want` says it
    this.next = false; // another one is wanted when it ends
    this.search = null; // the search under way: { id: its token, on, stopped }
    this.turn = 0; // counts the keys, so that only the last one starts a search
    this.folded = new Set(); // the files whose matches are not shown
    this.cursor = null; // the row last opened or gone to: a match's id, or fileKey()
    this.busy = null; // what is being written, in words
    this.panelId = ops.token();
    this.revision = 0;
    this.undos = new Map(); // one per machine and project, within a single memory budget
    this.seen = 0; // the last ask taken
    this.pending = null; // an ask that waits for the project to be known
    // Not in a check: the loop would be left stranded.
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        try { this.command(command, cx); } catch (e) { console.log(`project-search command error: ${e?.message ?? e}`); }
        cx.notify();
      }
    });
  }

  // The panel is going (or the app): the fields are kept for the next time.
  async close() {
    if (!checking() && this.overlay) leaveOverlay(this.overlay, shared, setShared);
    this.other?.close?.();
    if (!this.other && !this.keysOnly) this.keep();
    if (this.search && !this.search.stopped) await ops.stop(this.search.id, this.search.on);
    this.query?.release?.();
    this.to?.release?.();
    this.include?.release?.();
    this.exclude?.release?.();
    this.scroll?.release?.();
  }

  resolveTarget(show) {
    if (!show) return show;
    const root = layout();
    if (findBlock(root, "wide-files-panel")) {
      const f = focused();
      const tabPanes = f?.tab ? panes().filter((p) => p.tab === f.tab) : [];
      if (tabPanes.length > 0 && tabPanes.every((p) => p.mod === EDITOR || p.mod === "docview")) {
        return { panel: "wide-files-panel", stack: "wide-files-body", child: "wide-search" };
      }
    }
    return show;
  }

  // The hidden copy's whole job: the panel is shown, and asked to take the keyboard unless
  // an ask is already waiting for it.
  summon(show) {
    const target = this.resolveTarget(show);
    if (target?.panel === "wide-files-panel") {
      const spId = focused()?.space || spaces().find((s) => s.active)?.id;
      if (spId) setShared("file-editor.wideTree", { ...(shared("file-editor.wideTree") ?? {}), [spId]: true });
      run("layout.select", { stack: target.stack, child: target.child });
      run("layout.show", { id: target.panel });
    } else run("tabs-names.show-search");
    const a = shared(ASK);
    if (!a || Date.now() - (a.at ?? 0) > FRESH) setShared(ASK, { at: Date.now() });
  }

  // The right dock is the tab bar's (`tabs-names`): moved behind its back, it puts back what it remembers.
  showFiles(back) {
    if (back?.stack === "wide-files-body") run("layout.select", { stack: back.stack, child: back.child });
    else run("tabs-names.show-files");
  }

  toggle(show, cx) {
    const target = this.resolveTarget(show);
    if (!target?.stack || !target.child) return;
    const a = shared(TOGGLE_ASK);
    if (a) setShared(TOGGLE_ASK, null);
    const root = layout(), stack = findBlock(root, target.stack), panel = findBlock(root, target.panel);
    if (stack?.active !== target.child || panel?.hidden) {
      if (a && Date.now() - a.at < FRESH) setShared(ASK, a);
      return this.summon(target);
    }
    this.showFiles(findBlock(stack, target.child)?.content?.props?.back);
    const id = focused()?.pane, pane = panes().find(p => p.pane === id);
    if (pane) {
      run("pane.focus", { pane: id });
      if (pane.mod === EDITOR) cx.timer.after(60, () => {
        if (focused()?.pane === id) run(`${EDITOR}.focus`);
      });
    }
  }

  // A task begun while the panel is drawn. Its first step would run inside the draw itself,
  // where asking for another draw (`cx.notify()`) is refused, and that ends the task: so it
  // waits one step, and runs once the draw is over. A sleep, not `await null`: that continuation
  // waits in the job queue every mod shares and can run under another mod, which would then own
  // what it makes (a localStorage write, a timer). A sleep resumes as this panel.
  after(cx, body) {
    cx.spawn(async (cx) => { await cx.sleep(0); await body(cx); });
  }

  inputs() {
    return { query: this.query, to: this.to, include: this.include, exclude: this.exclude };
  }

  keep() {
    try {
      localStorage.setItem(STORE, JSON.stringify({
        ...this.opt, history: this.history,
        query: this.query.value(), to: this.to.value(), include: this.include.value(), exclude: this.exclude.value(),
      }));
    } catch (e) { console.log(`${MOD}: could not keep the fields: ${e}`); }
  }

  // Soon: once for a burst of typing.
  stash(cx) {
    if (this.stashing) return;
    this.stashing = true;
    cx.timer.after(STASH_AFTER, () => { this.stashing = false; this.keep(); });
  }

  // The shown tab owns the search, even when a panel has the keyboard. Read the last terminal's
  // live folder when the editor is focused, or use the tab's first terminal on a fresh visit.
  location() {
    if (this.fixed) return this.fixed;
    const space = spaces().find((s) => s.active), f = focused();
    if (f?.pane === null && f.terminal && f.cwd && (!space || f.space === space.id)) {
      return { cwd: f.cwd, on: f.terminal.includes("/") ? f.terminal.split("/")[0] : null };
    }
    const tab = space?.tabs.find((t) => t.active)?.id;
    const allPanes = panes();
    const terminals = tab ? allPanes.filter((p) => p.tab === tab && p.terminal) : [];
    const pane = terminals.find((p) => p.pane === f?.pane);
    if (pane) this.held.set(tab, pane.pane);
    const last = terminals.find((p) => p.pane === this.held.get(tab));
    const first = terminals.find((p) => p.cwd);
    let cwd = pane?.cwd || (pane && f.cwd) || last?.cwd || first?.cwd || null;
    if (!cwd && space) {
      const spTabIds = new Set((space.tabs ?? []).map((t) => t.id));
      const spTerms = allPanes.filter((p) => p.terminal && p.cwd && spTabIds.has(p.tab));
      const h = space.machine ? null : home();
      const nonHome = spTerms.find((p) => !h || p.cwd !== h);
      cwd = nonHome?.cwd || spTerms[0]?.cwd || null;
      if (!cwd && tab) {
        const shown = shared(`${EDITOR}.shown`)?.[tab];
        if (shown?.path && (shown.on ?? null) === (space.machine ?? null) && shown.path.includes("/")) {
          cwd = shown.path.slice(0, shown.path.lastIndexOf("/")) || "/";
        }
      }
      if (!cwd) cwd = space.folder || null;
    }
    return { cwd, on: space?.machine ?? null };
  }

  // The top folder of the repository `cwd` is in, or null. Spelled as `cwd` is, where it can
  // be: git names the folder behind a link, and the Files panel and the editor know a file by
  // the path the terminal is in.
  async top(cwd, on) {
    const key = `${on ?? ""}\n${cwd}`, had = this.tops.get(key);
    if (had && Date.now() - had.at < TOP_FOR) return had.top;
    const done = await exec("git", ["rev-parse", "--show-toplevel", "--show-prefix"], { cwd, on, timeout: 10000 }).catch(() => null);
    let top = null;
    if (done?.code === 0) {
      const [real, inside = ""] = done.stdout.split("\n"), under = inside.replace(/\/+$/, "");
      top = !under ? cwd : cwd.endsWith(`/${under}`) ? cwd.slice(0, -under.length - 1) : real || null;
    }
    this.tops.set(key, { top, at: Date.now() });
    return top;
  }

  // Follows the focused pane: when it is in another project, that one is searched.
  place(cx) {
    const at = this.location(), where = placeKey(at);
    if (where === this.where || checking()) return;
    this.where = where;
    const turn = ++this.placing;
    this.placed = false;
    this.ctx = null;
    this.result = null; this.error = null; this.cursor = null;
    this.next = false;
    this.halt(cx);
    this.after(cx, async (cx) => {
      const top = at.cwd ? await this.top(at.cwd, at.on) : null;
      if (turn !== this.placing) return;
      if (where !== placeKey(this.location())) return this.place(cx);
      const root = top ?? at.cwd, key = root ? `${at.on ?? ""}\n${root}` : null;
      // Outside a repository nothing says where the project ends: the search waits for Enter.
      this.ctx = root ? { key, root, on: at.on, name: ops.base(root) || root, repo: Boolean(top), auto: Boolean(top) && !(!at.on && root === home()) } : null;
      this.placed = true;
      const requested = this.searchWhenPlaced;
      this.searchWhenPlaced = false;
      if (!this.answer(cx) && (this.ctx?.auto || requested)) this.go(cx);
      cx.notify();
    });
  }

  // Someone asked for a search (the header): taken once, by this copy alone.
  asked(cx) {
    const a = shared(ASK);
    if (!a || a.at === this.seen) return;
    this.seen = a.at;
    this.after(cx, async (cx) => {
      if (shared(ASK)?.at === a.at) setShared(ASK, null);
      if (Date.now() - a.at > FRESH) return;
      this.pending = a;
      this.place(cx);
      this.answer(cx);
      cx.notify();
    });
  }

  // Does what the waiting ask says, once the project is known. True when it began a search.
  answer(cx) {
    const a = this.pending, c = this.ctx;
    if (!a || !this.placed) return false;
    this.pending = null;
    let any = false;
    if (typeof a.query === "string" && a.query) { this.query.set_value(a.query); any = true; }
    if (typeof a.to === "string") { this.to.set_value(a.to); this.opt.replacing = true; any = true; }
    if (typeof a.folder === "string" && c && (a.on ?? null) === c.on) {
      const top = ops.under(c.root, "");
      const under = a.folder === c.root ? "" : a.folder.startsWith(top) ? a.folder.slice(top.length) : null;
      if (under !== null) {
        this.include.set_value(under ? `./${search.literal(under)}` : "");
        this.opt.details = true;
        any = true;
      }
    }
    if (a.focus !== false) this.focusQuery(cx);
    if (!any) return false;
    this.keep();
    this.go(cx);
    return true;
  }

  // The keyboard goes to the search field, with what is in it selected: typing replaces it.
  focusQuery(cx) {
    this.query.set_selected_range({ start: 0, end: this.query.value().length });
    this.query.focus();
    for (const after of REFOCUS) cx.timer.after(after, () => { if (!this.field && !this.handle.is_focused()) this.query.focus(); });
  }

  // The search as the fields say it now.
  options() {
    const o = this.opt;
    return {
      query: this.query.value(), cs: o.cs, word: o.word, regex: o.regex, ignored: o.details && o.ignored,
      include: o.details ? this.include.value() : "", exclude: o.details ? this.exclude.value() : "",
      replacing: o.replacing, to: o.replacing ? this.to.value() : "",
    };
  }

  want() {
    return this.ctx ? JSON.stringify([this.ctx.key, this.options()]) : null;
  }

  // The list is of the search the fields say: only then can it be replaced from.
  fresh() {
    return Boolean(this.result) && !this.running && this.result.want === this.want();
  }

  canReplace() {
    return this.fresh() && this.result.o.replacing && !this.busy;
  }

  // A field changed, by typing or by a command.
  edited(name, cx) {
    if (name === "query" && !(this.historyAt >= 0 && this.query.value() === this.history[this.historyAt])) this.historyAt = -1;
    this.stash(cx);
    if (this.ctx?.auto) this.later(cx);
    else { this.turn++; cx.notify(); }
  }

  // Soon: once for a burst of typing.
  later(cx) {
    const turn = ++this.turn;
    cx.notify();
    cx.timer.after(TYPE_AFTER, (cx) => { if (turn === this.turn) this.go(cx); });
  }

  // Searches now. One search at a time: asked again while one runs, that one is stopped, and
  // the next one starts when it ends, with the fields as they are then.
  go(cx) {
    this.place(cx);
    if (!this.placed) { this.searchWhenPlaced = true; return; }
    this.turn++;
    const c = this.ctx, o = this.options();
    if (!c || !o.query) {
      this.result = null; this.error = null; this.next = false; this.cursor = null;
      this.halt(cx);
      cx.notify();
      return;
    }
    const want = this.want();
    if (this.running) {
      this.next = this.running !== want;
      if (this.next) this.halt(cx);
      return;
    }
    this.running = want;
    const run = (this.search = { id: ops.token(), on: c.on, stopped: false });
    cx.notify();
    cx.spawn(async (cx) => {
      // Whatever happens, the search is over: nothing may leave it "running". An answer that
      // another search, another project or a cleared field has overtaken is not read, nor one
      // that was stopped: it is cut short.
      const stale = () => run.stopped || this.next || this.ctx !== c || !this.query.value();
      const found = await ops.find(c.root, c.on, o, stale, run.id).catch((e) => ({ error: String(e?.message ?? e) }));
      this.running = null; this.search = null;
      // Stopped, then asked for as it was (typed and taken back): it is run again.
      const again = this.next || (run.stopped && this.ctx === c && Boolean(this.query.value()));
      this.next = false;
      if (again) return this.go(cx);
      // Cleared, or another project, meanwhile.
      if (!found.stale && this.ctx === c && this.query.value()) this.take(found, { want, o, root: c.root, on: c.on, repo: c.repo });
      cx.notify();
    });
  }

  // Stops the search under way, once: Herdr can't cancel an exec, so ripgrep is ended on its
  // machine (ops.stop()), and the exec then comes back at once. In a task that waits a step:
  // go() may run in a draw.
  halt(cx) {
    const run = this.search;
    if (!run || run.stopped) return;
    run.stopped = true;
    this.after(cx, () => ops.stop(run.id, run.on));
  }

  take(found, of) {
    if (found.error) {
      this.result = null;
      this.error = { text: found.error, pattern: Boolean(found.pattern) };
      return;
    }
    this.error = null;
    this.result = { ...found, ...of, revision: ++this.revision };
    const paths = new Set(found.files.map((f) => f.path));
    this.folded = new Set([...this.folded].filter((path) => paths.has(path)));
    this.foldedRev++;
    this._rowsCache = null;
    if (this.cursor && !this.rows().some((r) => r.key === this.cursor)) this.cursor = null;
  }

  // The query goes to the top of the earlier ones: on Enter, a result opened, a replace.
  remember() {
    const q = this.query.value();
    if (!q) return;
    this.history = [q, ...this.history.filter((h) => h !== q)].slice(0, HISTORY);
    this.historyAt = -1;
    this.keep();
  }

  // An earlier query (`by` 1) or a later one (-1) comes back in the field.
  recall(by, cx) {
    if (!this.history.length) return;
    if (this.historyAt < 0) this.draft = this.query.value();
    const at = Math.max(-1, Math.min(this.history.length - 1, this.historyAt + by));
    if (at === this.historyAt) return;
    this.historyAt = at;
    const q = at < 0 ? this.draft : this.history[at];
    this.query.set_value(q);
    this.query.set_selected_range({ start: q.length, end: q.length });
    this.edited("query", cx);
  }

  // Every row there is to draw: a file ({ key, f, m: null }), then its matches unless folded.
  rows() {
    const rev = this.result?.revision ?? 0;
    if (this._rowsCache && this._rowsCache.result === this.result && this._rowsCache.rev === rev && this._rowsCache.foldedRev === this.foldedRev) {
      return this._rowsCache.out;
    }
    const out = [];
    for (const f of this.result?.files ?? []) {
      out.push({ key: fileKey(f.path), f, m: null });
      if (!this.folded.has(f.path)) for (const m of f.matches) out.push({ key: m.id, f, m });
    }
    this._rowsCache = { result: this.result, rev, foldedRev: this.foldedRev, out };
    return out;
  }

  // The cursor's row is brought into sight.
  show(key) {
    this.cursor = key;
    const at = this.rows().findIndex((r) => r.key === key);
    if (at < 0) return;
    this.scroll.scroll_to_item(at);
  }

  fold(f, folded) {
    if (folded) this.folded.add(f.path); else this.folded.delete(f.path);
    this.foldedRev++;
  }

  // Shows a result in the tab's editor, a pane split in beside the focused one when the tab
  // has none yet: the editor takes the file, and what to select in it, from shared state.
  open(f, m) {
    const r = this.result;
    if (!r) return;
    this.cursor = m ? m.id : fileKey(f.path);
    this.remember();
    const full = ops.under(r.root, f.path), on = r.on ?? null;
    const select = m ? { line: m.line, start: Math.max(0, m.start), end: Math.max(0, m.end) } : null;
    openInFilesWorkspace({ path: full, on, select, forceEditor: Boolean(select) });
  }

  // To the next match (`by` 1) or the one before (-1), from the cursor and going round: it
  // opens in the editor.
  step(by) {
    const all = [];
    for (const f of this.result?.files ?? []) for (const m of f.matches) all.push({ f, m });
    if (!all.length) return;
    let at = all.findIndex((o) => o.m.id === this.cursor);
    if (at >= 0) at = (at + by + all.length) % all.length;
    else {
      // From a file's row: its first match, or the last of the file before it.
      const first = all.findIndex((o) => fileKey(o.f.path) === this.cursor);
      at = first < 0 ? (by > 0 ? 0 : all.length - 1) : by > 0 ? first : (first - 1 + all.length) % all.length;
    }
    const { f, m } = all[at];
    this.fold(f, false);
    this.open(f, m);
    this.show(m.id);
  }

  // Out of the list, until the next search.
  dismiss(f, m) {
    const r = this.result;
    if (!r) return;
    const rows = this.rows(), at = rows.findIndex((row) => row.key === (m ? m.id : fileKey(f.path)));
    if (m) f.matches = f.matches.filter((o) => o !== m);
    const gone = m ? 1 : f.matches.length;
    if (!m || !f.matches.length) { r.files = r.files.filter((o) => o !== f); this.folded.delete(f.path); }
    r.count -= gone;
    r.revision = ++this.revision;
    this.foldedRev++;
    this._rowsCache = null;
    // The cursor stays where the row was.
    const left = this.rows();
    if (this.cursor && !left.some((row) => row.key === this.cursor)) this.cursor = left[Math.min(Math.max(0, at), left.length - 1)]?.key ?? null;
  }

  // What a replace would write: [{ path, edits }], for one match, one file, or every file.
  plan(path, id) {
    const out = [];
    for (const f of this.result?.files ?? []) {
      if (path && f.path !== path) continue;
      const edits = f.matches.filter((m) => (!id || m.id === id) && m.start >= 0 && typeof m.to === "string");
      if (edits.length) out.push({ path: f.path, edits });
    }
    return out;
  }

  // Replaces one match (`path`, `id`), the matches listed of one file (`path`), or all listed.
  replace(path, id, cx) {
    if (!this.canReplace()) return;
    const r = this.result, plan = this.plan(path, id);
    if (!plan.length) return notify({ title: "Nothing to replace", body: "What these matches become is not known here" });
    // While it runs there is nothing to take back: not the replace before it either.
    const project = this.ctx.key;
    this.undos.delete(project);
    this.busy = "Replacing…";
    this.remember();
    cx.notify();
    cx.spawn(async (cx) => {
      const done = await ops.replace(r.root, r.on, plan, (n) => { if (plan.length > 1) { this.busy = `Replacing… ${num(n)} of ${num(plan.length)}`; cx.notify(); } });
      this.busy = null;
      const n = done.changed.reduce((sum, f) => sum + f.count, 0), files = [...done.changed, ...done.unsure];
      if (files.length) {
        const size = files.reduce((sum, f) => sum + f.before.length + f.after.length, 0);
        if (size <= UNDO_MOST) {
          let total = size;
          for (const entry of this.undos.values()) total += entry.size;
          for (const [key, entry] of this.undos) {
            if (total <= UNDO_MOST) break;
            this.undos.delete(key);
            total -= entry.size;
          }
          this.undos.set(project, { on: r.on, files, count: files.reduce((sum, f) => sum + f.count, 0), size });
        }
      }
      const lost = this.undos.has(project) ? "" : " · too much text to undo from here";
      if (n) notify({ title: `Replaced ${count(n, "match", "matches")}`, body: `in ${done.changed.length === 1 ? `“${ops.base(done.changed[0].path)}”` : count(done.changed.length, "file", "files")}${lost}` });
      this.report(done.unsure, "may have been changed", "may have been changed", lost ? "Too much text to undo from here · " : "Undo replace puts back what was written · ");
      this.report(done.missed, "was left as it was", "were left as they were");
      if (!files.length && !done.missed.length) notify({ title: "Nothing was replaced", body: "The replacement is the same text" });
      this.go(cx);
      cx.notify();
    });
  }

  // The files a replace or its undo could not write, or not for sure, in one toast.
  report(missed, one, many, hint = "") {
    if (!missed.length) return;
    notify({
      title: missed.length === 1 ? `“${ops.base(missed[0].path)}” ${one}` : `${count(missed.length, "file", "files")} ${many}`,
      body: `${hint}${missed.length === 1 ? `It ${missed[0].why}` : `“${ops.base(missed[0].path)}” ${missed[0].why}, and ${count(missed.length - 1, "other", "others")}`}`,
      level: "warning",
    });
  }

  // Every match listed: asked about first (confirm.js).
  askAll() {
    if (!this.canReplace()) return;
    const r = this.result, plan = this.plan(), n = plan.reduce((sum, f) => sum + f.edits.length, 0);
    if (!n) return notify({ title: "Nothing to replace", body: "What these matches become is not known here" });
    const becomes = r.o.to ? `“${clip(r.o.query)}” becomes “${clip(r.o.to)}”.` : `“${clip(r.o.query)}” is deleted.`;
    openOverlay({ mod: MOD, kind: "dialog", width: 440, height: 196, props: { confirm: {
      title: `Replace ${count(n, "match", "matches")} in ${count(plan.length, "file", "files")}?`,
      detail: `${becomes} The files are written at once.${r.capped ? " Only the matches listed are replaced: there are more." : ""} Undo is available while the original and replaced text fit in memory.`,
      button: "Replace",
      request: { op: "replace-all", ...this.target(r) },
    } } });
  }

  // Takes the last replace back, once.
  unreplace(cx) {
    this.place(cx);
    const project = this.ctx?.key, u = this.undos.get(project);
    if (!u || this.busy) return;
    this.undos.delete(project);
    this.busy = "Undoing…";
    cx.notify();
    cx.spawn(async (cx) => {
      const done = await ops.restore(u.on, u.files);
      this.busy = null;
      if (done.left.length) this.undos.set(project, { ...u, files: done.left, count: done.left.reduce((sum, f) => sum + f.count, 0) });
      if (done.restored) notify({ title: `Put ${count(done.restored, "file", "files")} back`, body: "as before the replace" });
      this.report(done.unsure, "may not be back", "may not be back", "Undo replace tries again · ");
      this.report(done.missed, "was not put back", "were not put back");
      this.go(cx);
      cx.notify();
    });
  }

  target(r) {
    return { panel: this.panelId, revision: r.revision, root: r.root, on: r.on ?? null };
  }

  // The menu is this mod again, as a popup (menu.js).
  menu(f, m) {
    const r = this.result;
    if (!r) return;
    this.cursor = m ? m.id : fileKey(f.path);
    const replace = this.canReplace() && this.plan(f.path, m?.id).length > 0;
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: MOD, kind: "popup", width: 236, height: 530, props: { menu: {
      ...this.target(r), path: f.path, id: m?.id ?? null, line: m?.line ?? null, text: m?.full ?? null, replace,
    } } });
  }

  // Runs what the menu or the dialog asked for (ops.js).
  act(q, cx) {
    this.place(cx);
    const r = this.result;
    if (!r || q.panel !== this.panelId || q.revision !== r.revision ||
        q.root !== r.root || q.on !== r.on || r.want !== this.want()) return;
    if (q.op === "replace-all") return this.replace(null, null, cx);
    const f = r.files.find((o) => o.path === q.path), m = q.id ? f?.matches.find((o) => o.id === q.id) : null;
    if (!f || (q.id && !m)) return;
    if (q.op === "open") this.open(f, m);
    else if (q.op === "dismiss") this.dismiss(f, m);
    else if (q.op === "replace") this.replace(f.path, m?.id ?? null, cx);
    else if (q.op === "app" && q.root === r.root && !q.on && !r.on) cx.spawn(async () => {
      const done = await external.open(q.app, {
        path: ops.under(r.root, f.path), repo: r.repo ? r.root : null, on: r.on,
        line: m?.line, column: m ? Math.max(0, m.start) + 1 : null,
      });
      if (done.error) notify({ title: done.title, body: done.error, level: "error" });
    });
  }

  // The keyboard goes back to the pane: the editor's text, or the terminal. From a field, the
  // field gives it up (`blur()`) and Herdr hands it to the focused pane, a terminal block too.
  // The editor wants its text to have it, which only it can do; and the list is no field.
  leave() {
    const f = focused(), pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    const field = this.field ? this.inputs()[this.field] : null;
    if (pane?.mod === EDITOR) run(`${EDITOR}.focus`);
    else if (field) field.blur();
    else if (pane) run("pane.focus", { pane: pane.pane });
  }

  // A key command (keys.json).
  command(name, cx) {
    if (name === "open") return this.focusQuery(cx);
    if (name === "next") return this.step(1);
    if (name === "prev") return this.step(-1);
    if (name === "undo") return this.unreplace(cx);
    if (name === "older") return this.recall(1, cx);
    if (name === "newer") return this.recall(-1, cx);
    if (name === "list") {
      const rows = this.rows();
      if (!rows.length) return;
      this.handle.focus();
      return this.show(rows.some((r) => r.key === this.cursor) ? this.cursor : rows[0].key);
    }
    if (name === "tab" || name === "back-tab") {
      const shown = ["query", this.opt.replacing && "to", this.opt.details && "include", this.opt.details && "exclude"].filter(Boolean);
      const at = shown.indexOf(this.field), by = name === "tab" ? 1 : -1;
      this.inputs()[shown[(Math.max(0, at) + by + shown.length) % shown.length]].focus();
    }
  }

  // A key went down in the panel and no binding took it. Escape gives the keyboard back to
  // the pane; the rest is for the list, while it has the keyboard.
  key(e, cx) {
    const m = e.modifiers ?? {};
    if (e.key === "escape") {
      this.leave();
      cx.stop_propagation();
      return;
    }
    if (!this.handle.is_focused() || m.control || m.alt) return;
    const rows = this.rows(), at = rows.findIndex((r) => r.key === this.cursor), row = rows[at];
    if (e.key === "down") { if (rows.length) this.show(rows[Math.min(rows.length - 1, at + 1)].key); }
    else if (e.key === "up") { if (at <= 0) this.query.focus(); else this.show(rows[at - 1].key); }
    else if (!row) return;
    else if (e.key === "enter") { if (row.m) this.open(row.f, row.m); else this.fold(row.f, !this.folded.has(row.f.path)); }
    else if (e.key === "left") { if (row.m) this.show(fileKey(row.f.path)); else this.fold(row.f, true); }
    else if (e.key === "right") { if (!row.m) this.fold(row.f, false); }
    else if (e.key === "backspace" && m.platform) this.dismiss(row.f, row.m);
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  // A small button with an icon. `o`: { on: it is switched on, off: it can't be used now }.
  icon(t, id, path, tip, action, o = {}) {
    return h_flex().id(id).size(o.size ?? 24).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .when(Boolean(o.on), (el) => el.bg(t.selected))
      .when(Boolean(o.off), (el) => el.opacity(0.4))
      .hover((s) => s.bg(t.hover))
      .tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); if (!o.off) action(cx); cx.notify(); })
      .child(svg(path).size(o.glyph ?? 14).flex_none().text_color(o.on ? t.foreground : t.muted));
  }

  // One with a word on it.
  button(t, id, label, tip, action, o = {}) {
    return h_flex().id(id).h(24).min_w(24).px(6).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .text_size(12).text_color(o.on ? t.foreground : t.muted)
      .when(Boolean(o.on), (el) => el.bg(t.selected))
      .when(Boolean(o.off), (el) => el.opacity(0.4))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); if (!o.off) action(cx); cx.notify(); })
      .child(label);
  }

  // A switch of the search: it runs again at once, and the keyboard stays in the field.
  flip(name, cx) {
    this.opt[name] = !this.opt[name];
    this.keep();
    this.query.focus();
    this.go(cx);
  }

  form(t) {
    const o = this.opt, bad = Boolean(this.error?.pattern);
    const field = (state, name, clearId, clearTip, onClear) => h_flex().h(28).flex_1().min_w(60).pl(8).pr(4).gap(4).items_center().rounded(6).border_1()
      .border_color(name === "query" && bad ? t.blocked : this.field === name ? t.accent : t.input).bg(t.background)
      .child(Input.new(state).flex_1().min_w(0).text_size(13).text_color(t.foreground))
      .when(Boolean(state.value()), (el) => el.child(div().id(clearId).flex_none().px(4).py(2).rounded(4).cursor_pointer().text_size(11).text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(clearTip)
        .on_click((_e, cx) => { cx.stop_propagation(); onClear(cx); state.focus(); cx.notify(); }).child("✕")));
    const can = this.canReplace() && this.result.count > 0;
    return v_flex().id("ps-form").flex_none().px(8).pt(8).pb(6).gap(6)
      .child(h_flex().gap(4).items_center()
        .child(this.icon(t, "ps-replacing", o.replacing ? ICON.down : ICON.right, o.replacing ? "Hide the replace row" : "Replace", (cx) => {
          o.replacing = !o.replacing;
          this.keep();
          if (o.replacing) this.to.focus(); else this.query.focus();
          this.go(cx);
        }, { size: 22, glyph: 12 }))
        .child(field(this.query, "query", "ps-q-clear", "清空搜索", (cx) => { this.historyAt = -1; this.query.set_value(""); this.keep(); this.go(cx); }))
        .child(this.button(t, "ps-cs", "Aa", "Match case", (cx) => this.flip("cs", cx), { on: o.cs }))
        .child(this.button(t, "ps-word", "ab", "Match whole words", (cx) => this.flip("word", cx), { on: o.word }))
        .child(this.button(t, "ps-regex", ".*", "Regular expression", (cx) => this.flip("regex", cx), { on: o.regex })))
      .when(o.replacing, (el) => el.child(h_flex().gap(4).items_center().pl(24)
        .child(field(this.to, "to", "ps-to-clear", "清空替换内容", () => { this.to.set_value(""); this.keep(); }))
        .child(this.icon(t, "ps-all", ICON.all, can ? "Replace all" : "Replace all: when the search is done", () => this.askAll(), { off: !can }))))
      .when(o.details, (el) => el.child(v_flex().gap(6).pl(24)
        .child(field(this.include, "include", "ps-inc-clear", "清空包含路径过滤", (cx) => { this.include.set_value(""); this.keep(); this.go(cx); }))
        .child(field(this.exclude, "exclude", "ps-exc-clear", "清空排除路径过滤", (cx) => { this.exclude.set_value(""); this.keep(); this.go(cx); }))
        .child(h_flex().id("ps-ignored").h(24).gap(8).items_center().cursor_pointer().text_size(12).text_color(o.ignored ? t.foreground : t.muted)
          .tooltip("Also search what git ignores: node_modules, build output")
          .on_click((_e, cx) => { this.flip("ignored", cx); cx.notify(); })
          .child(h_flex().size(14).flex_none().items_center().justify_center().rounded(4).border_1().border_color(o.ignored ? t.accent : t.input).bg(o.ignored ? t.accent : t.background)
            .text_size(10).text_color(t.accent_foreground).child(o.ignored ? "✓" : ""))
          .child("Search ignored files too"))));
  }

  // One line under the fields: what the list is, or why there is none.
  status(t) {
    const r = this.result, c = this.ctx, o = this.opt, query = this.query.value();
    const undo = this.undos.get(c?.key);
    const waiting = Boolean(this.running) || (Boolean(c?.auto) && Boolean(query) && !this.fresh() && !this.error);
    let text = "", color = t.dim;
    if (!c) text = this.placed ? "No folder to search" : "";
    else if (this.busy) text = this.busy;
    else if (this.error && !waiting) { text = this.error.pattern ? `Not a pattern: ${this.error.text}` : this.error.text; color = t.blocked; }
    else if (!query) text = `In ${c.on ? `${c.on}: ` : ""}${c.name}`;
    else if (!r) text = waiting ? "Searching…" : "Press ↩ to search";
    else {
      text = !r.count ? "No results" : `${count(r.count, "result", "results")} in ${count(r.files.length, "file", "files")}`;
      if (r.capped) text += " · there are more";
      if (waiting) text += " · searching…"; else if (!this.fresh()) text += " · ↩ to search again";
    }
    return h_flex().id("ps-status").h(28).flex_none().pl(12).pr(8).gap(4).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(color).tooltip(text).child(text))
      .when(Boolean(undo) && !this.busy, (el) => el.child(this.button(t, "ps-undo", "Undo replace", `Put back the ${count(undo.count, "match", "matches")} last replaced`, (cx) => this.unreplace(cx))))
      .child(this.icon(t, "ps-details", ICON.more, o.details ? "Hide the filters" : "Filter the files searched", (cx) => {
        o.details = !o.details;
        this.keep();
        if (o.details) this.include.focus(); else this.query.focus();
        this.go(cx);
      }, { on: o.details, size: 22 }));
  }

  // Virtualized row (26px fixed height, zero .id() on virtual root/inner nodes per GPUI-6).
  row(t, row, s) {
    const { f, m, key } = row, on = this.cursor === key;
    const base = (el) => el.w_full().h(28).flex_none().items_center().cursor_pointer()
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((st) => st.bg(t.hover)))
      .drag_paths([ops.under(s.root, f.path)], { on: s.on });
    if (!m) {
      const folded = this.folded.has(f.path), dir = ops.parent(f.path);
      return base(h_flex().pl(6).pr(6).gap(6).rounded(6))
        .child(svg(folded ? ICON.right : ICON.down).size(12).flex_none().text_color(t.dim))
        .child(div().min_w(0).truncate().text_color(t.foreground).child(ops.base(f.path)))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(dir))
        .child(div().flex_none().h(16).min_w(17).px(6).rounded(8).bg(t.raised).text_size(11).text_color(t.muted).text_center().child(num(f.matches.length)));
    }
    const becomes = s.replace && m.start >= 0 && typeof m.to === "string", p = search.pieces(m);
    return base(h_flex().pl(24).pr(6).gap(6).rounded(6))
      .child(h_flex().flex_1().min_w(0).overflow_hidden().whitespace_nowrap().font_family(s.mono).text_size(12).text_color(t.muted)
        .child(div().flex_none().child(p.before))
        .child(div().flex_none().px(2).rounded(4).text_color(t.foreground)
          .when(becomes, (el) => el.bg(tint(t.ansi1, "40")).line_through())
          .when(!becomes, (el) => el.bg(t.selection))
          .child(p.shown))
        .when(becomes && m.to !== "", (el) => el.child(div().flex_none().px(2).rounded(4).bg(tint(t.ansi2, "40")).text_color(t.foreground).child(clip(m.to.replace(/[\t\r\n]/g, " "), 120))))
        .child(div().flex_1().min_w(0).truncate().child(p.after)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(String(m.line)));
  }

  list(t) {
    const r = this.result, rows = this.rows();
    const s = { root: r?.root, on: r?.on ?? null, replace: this.canReplace(), mono: settings().font_family };
    const say = (text) => div().p(12).text_size(12).text_color(t.dim).child(text);
    if (!rows.length) {
      const qVal = this.query.value();
      const emptyMsg = !this.ctx ? (this.placed ? "No folder to search." : "")
        : this.error ? (this.error.pattern ? `Invalid pattern: ${this.error.text}` : this.error.text)
        : this.running ? "Searching…"
        : !qVal ? (this.ctx?.auto ? "Type to search every file of the project. What git ignores is left out." : "Type, then press ↩ to search this folder: it is not in a repository.")
        : r ? "No matching results found." : "Press ↩ to search.";
      return v_flex().id("ps-list-empty").flex_1().min_h(0).p(6)
        .when(Boolean(emptyMsg), (el) => el.child(say(emptyMsg)));
    }
    return div().relative().flex_1().min_h(0).w_full().overflow_hidden()
      .child(div().absolute().inset_0().px(6).py(4)
        .child(v_virtual_list("ps-results-vlist", rows.length, 26, (i) => rows[i].key, (range) => {
          const out = [];
          for (let i = range.start; i < Math.min(rows.length, range.end); i++) {
            out.push(this.row(t, rows[i], s));
          }
          return out;
        }).track_scroll(this.scroll).size_full()
          .on_item_click((key, cx) => {
            const row = rows.find((x) => x.key === key);
            if (!row) return;
            if (!row.m) { this.fold(row.f, !this.folded.has(row.f.path)); this.cursor = key; }
            else this.open(row.f, row.m);
            cx.notify();
          })
          .on_item_secondary_click((key, _event, cx) => {
            const row = rows.find((x) => x.key === key);
            if (row) { this.menu(row.f, row.m); cx.notify(); }
          })))
      .child(scrollLane("ps-results-vlist"));
  }

  render(cx) {
    fieldKeys.watch(MOD, cx);
    if (this.other) return this.other.render(cx);
    if (this.keysOnly) return div();
    const p = props();
    const wideDock = p?.wideDock === true;
    const widePanelHidden = Boolean(findBlock(layout(), "wide-files-panel")?.hidden);
    if (wideDock && widePanelHidden) return div();
    const isActiveDock = wideDock ? !widePanelHidden : widePanelHidden;
    this.place(cx);
    if (isActiveDock) this.asked(cx);
    // A menu or a dialog left something to do. Taken in a task: only one copy gets it.
    if (isActiveDock && ops.waiting(this.panelId) && !this._opsScheduled) {
      this._opsScheduled = true;
      this.after(cx, async (cx) => { this._opsScheduled = false; const q = ops.take(this.panelId); if (q) this.act(q, cx); cx.notify(); });
    }
    const t = theme(), r = this.result, c = this.ctx;
    const all = Boolean(r?.files.length) && r.files.every((f) => this.folded.has(f.path));
    // Bare in the sheet, as Herdr's own Files and Changes: no frame of its own, a 32 px header
    // with no line. A window (`props().overlay`, a pinned folder) is never in the sheet;
    // `props().bare` says so outright.
    const bare = p?.bare === true || (!p?.overlay && !this.fixed && inSheet());
    const narrow = Boolean(this._narrow);
    return v_flex().id("project-search").size_full().min_w(0).min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .on_size_change(({ width }, cx) => {
        const next = width > 0 && width < 290;
        if (this._narrow !== next) { this._narrow = next; cx.notify(); }
      })
      .when(!bare, (el) => el.rounded(8).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .child(h_flex().id("ps-head").h(bare ? 32 : 36).flex_none().px(narrow ? 8 : 12).gap(4).items_center()
        .when(bare, (el) => el.text_size(13))
        .when(!bare, (el) => el.border_b(1).border_color(t.border))
        .child(h_flex().p(2).rounded(8).bg(t.raised).gap(2).flex_none()
          .child(h_flex().id("ps-mode-tree").h(24).px(narrow ? 6 : 8).items_center().rounded(6).cursor_pointer().text_size(12)
            .text_color(t.muted).hover((st) => st.bg(t.hover))
            .tooltip("文件树视图")
            .on_click(() => {
              setShared("file-explorer.switchMode", { mode: "tree", at: Date.now() });
              this.showFiles(this.back);
            })
            .child("Files"))
          .child(h_flex().id("ps-mode-docs").h(24).px(narrow ? 6 : 8).items_center().rounded(6).cursor_pointer().text_size(12)
            .text_color(t.muted).hover((st) => st.bg(t.hover))
            .tooltip("文档归类与搜索")
            .on_click(() => {
              setShared("file-explorer.switchMode", { mode: "docs", at: Date.now() });
              this.showFiles(this.back);
            })
            .child("Docs"))
          .child(h_flex().id("ps-mode-search").h(24).px(narrow ? 6 : 8).items_center().rounded(6).cursor_pointer().text_size(12)
            .bg(t.selected).text_color(t.foreground).font_semibold()
            .tooltip("项目全文搜索与替换")
            .child("Search")))
        .child(div().flex_1().min_w(0).truncate().text_right().pr(4).text_size(bare ? 12 : 11).text_color(t.dim).child(narrow ? "" : (c ? `${c.on ? `${c.on}: ` : ""}${c.name}` : "")))
        .child(this.icon(t, "ps-refresh", ICON.refresh, "Search again", (cx) => this.go(cx), { off: !this.query.value() || !c }))
        .child(this.icon(t, "ps-fold", all ? ICON.expand : ICON.collapse, all ? "Expand all" : "Collapse all", () => {
          this.folded = all ? new Set() : new Set(r.files.map((f) => f.path));
          this.foldedRev++;
        }, { off: !r?.files.length }))
        .child(this.icon(t, "ps-clear", ICON.x, "Clear the search", (cx) => { this.query.set_value(""); this.query.focus(); this.keep(); this.go(cx); }, { off: !this.query.value() }))
        .when(wideDock, (el) => el.child(h_flex().id("ps-dock-files").h(24).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted)
          .hover((st) => st.bg(t.hover).text_color(t.foreground))
          .tooltip("收起宽屏左侧目录并停靠回右侧 Files 边栏（保留全部已开文档标签）")
          .on_click(() => run("tabs-names.dock-files")).child(narrow ? "↙" : "↙ 侧边栏"))))
      .child(this.form(t))
      .child(this.status(t))
      .child(this.list(t));
  }
}
