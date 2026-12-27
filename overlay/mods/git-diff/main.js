// The diff pane: what the Git panel's selection changed, file by file, beside the terminals.
// One a tab (props { tab }). What it shows is asked for through shared `git-diff.open`:
//   { tab, root, on, source, path, group, at }
// `source` is { kind: "work" } (what is not committed), { kind: "commit", sha, parent, title,
// sub }, { kind: "compare", from, to, title, sub } (two commit IDs, the older one first),
// { kind: "branch", branch, base } (two full refs), { kind: "stash", sha, title, sub } or a pull request, { kind: "pr", provider,
// repo, number, title, remote } (`remote`: where Git reads it from). A comparison with `turn` is of one turn of an agent
// (turns.js), whose two commits are in a repository of their own, `turn.store`. `path` is the file to show first, and `group`
// which list it is in when there are two: "staged" or "unstaged", "untracked" in a stash. `line` ({ side, line }) is one in it.
//
//   take()      a request: reads the lists of files (lists(), read()) and shows one (open())
//   open()      reads one file's diff and makes its rows (diff.js)
//   table()     draws them, side by side or one under the other
//   mark()      a file as viewed; a mark goes when the file changes again
//
// Only the explicit hunk actions in a working-tree diff change the Git index.
//
// Keys, while the pane has the keyboard: J/K or ↓/↑ the next and the previous file, V viewed
// (and on to the next one not viewed), S side by side or not, W the whole file, I without the
// changes in whitespace, O the editor, C the review of a pull request. `find` (keys.json) opens the find bar: Enter and
// Shift+Enter in it, N and Shift+N out of it, are the next and the previous match, Esc closes it.
// The mouse's back and forward buttons, over the pane: the previous and the next file.
//
// A task begun in render() (title(), requests(), filePicked(), wrapPlan(), and the pickers' and
// the notes' in their files) first waits `cx.sleep(0)`, never `await null`: out of the draw,
// where cx.notify() and commands are refused, and still this view. A plain await's continuation
// waits in the job queue every mod shares and can run under another mod, which would then own
// what it makes (key bindings, a localStorage write) and release it when it reloads.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, v_virtual_list, Input, InputState, VirtualListScrollHandle } from "gpui-base";
import { appHome, spaces, panes, exec, home, readTextFile, watchFolder, theme, settings, props, openOverlay, run, shared, setShared, nextCommand, checking, window as app } from "herdr";
import * as diff from "./diff.js";
import * as review from "./review.js";
import * as syntax from "./syntax.js";
import * as wrap from "./wrap.js";
import * as talk from "./talk.js";
import { askReview, prId, READ_AGAIN, savedReview, withoutSent } from "./pr-store.js";
import { findRanges, findRows, foundPart, foundPieces } from "./find.js";
import { guard } from "./git-guard.js";
import FilePicker, { FILE_PICK } from "./file-picker.js";
import ReviewNotes from "./notes.js";
import Turns, { turnSaid, verbOf } from "./turns.js";
import { findNodeBin, isWinPlatform } from "./platform-runtime.js";
import { pathUnder } from "./paths.js";
import { formatRefreshError, isTransientRefreshError, pollThrottleMs } from "./remote-refresh-err.js";
import { scrollLane } from "./scroll-lane.js";

const MOD = "git-diff";
// The pane's name: a mod pane's own title is its folder's name.
const TITLE = "Git Diff Viewer";
const OPEN = `${MOD}.open`;
const EDITOR = "file-editor";
const ICON = (name) => `mods/${MOD}/${name}.svg`;
const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;
// A read writes nothing under .git: the pane watches that folder. And a path is that file and
// no other: without `--literal-pathspecs` git reads `*`, `[` and a first `:` as a pattern.
// The rest is what the person's own settings would change in a diff that diff.js reads: an empty line without its space is lost there,
// and every line after it gets a wrong number.
const READ = ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false",
  "-c", "diff.suppressBlankEmpty=false", "-c", "diff.interHunkContext=0", "-c", "diff.indentHeuristic=true", "-c", "diff.submodule=short"];
const DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
const PATCH = [...DIFF, "--full-index", "--src-prefix=a/", "--dst-prefix=b/", "--line-prefix="];
const patchArgs = (range, context, ...paths) => [...PATCH, `-U${context}`, ...range, "--", ...paths];
// These scripts take data as arguments on the checkout's machine.
const APPLY = 'patch=$1; shift; printf "%s" "$patch" | git -c apply.ignoreWhitespace=no apply --cached --whitespace=nowarn "$@" -';
const READ_CONTEXT = `[ -z "$4" ] || export GIT_DIR="$4"; git cat-file blob "$1" | LC_ALL=C awk -v first="$2" -v last="$3" 'NR >= first {print substr($0, 1, 8004)} NR == last {exit}'`;
const storeArgs = (req) => (req.source?.turn ? [`--git-dir=${req.source.turn.store}`] : []);
const INDEX_CHANGED = "git-panel.index-changed";
const staging = new Set();
// A request older than this was left by a window that closed before taking it.
const FRESH = 10000;
// The text: its size, a character's width at that size, a row's height, a line number's room.
// The size is the terminals' (as Herdr's own Changes diff has it since 0.1.17), else BASE; the
// rest grow with it from what they were at 12 px. fit() sets them, as each draw begins.
const BASE = 12, SIGN = 16;
let SIZE = BASE, CHAR = 7.23, ROW = 20, NUMBER = 44;
function fit() {
  SIZE = Number(settings()?.font_size) || BASE;
  CHAR = SIZE * (7.23 / 12);
  ROW = Math.round(SIZE * (20 / 12));
  NUMBER = Math.round(SIZE * (44 / 12));
}
// The list of files: its width, row height, and the pane's width under which it is left out.
const LIST = 250, FILE_ROW = 25, NARROW = 700, LARGE_FILE_BYTES = 950 * 1024;
// Side by side by itself only in a pane at least this wide.
const WIDE = 900;
// Lines around a change, and "all of them" for the whole file.
const CONTEXT = 3, WHOLE = 100000;
const GAP_LINES = 80, EXPANDED_LINES = 640;
// How much comparing of words one file gets (the lengths of two lines, multiplied, summed).
const WORDS = 6000000;
const COLOR_CHARS = 18000;
// Uncommitted files are read again when the folder changes, at most this often, and on a
// timer on another machine, whose folder can't be watched.
const TICK = 2000, THERE_EVERY = 8000;
const VIEWED_MOST = 800;

const base = (path) => path.slice(path.lastIndexOf("/") + 1);
const parent = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const markColor = (t, mark) => (mark === "A" || mark === "U" ? t.ansi2 : mark === "D" || mark === "!" ? t.ansi1 : t.blocked);
const alphaTint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };
const toneColor = { keyword: "ansi5", string: "ansi2", number: "ansi6", comment: "muted" };
// A space the text element can't drop at the start or the end of a piece of a line.
const hard = (text) => (text.includes(" ") ? text.replace(/ /g, "\u00a0") : text);
const sourceKey = review.sourceKey;

// Shared file-row mapper (eliminates 3x duplication across local & remote 1-RTT paths).
function mapDiffFiles(namesText, statsText) {
  const counts = diff.parseNumstat(statsText ?? "");
  const files = diff.parseNameStatus(namesText ?? "");
  // Git names a file in conflict twice: as that, and as changed.
  const conflicts = new Set(files.filter((f) => f.mark === "U").map((f) => f.path));
  return files.filter((f) => f.mark === "U" || (counts[f.path] && !conflicts.has(f.path)))
    .map((f) => ({ ...f, mark: f.mark === "U" ? "!" : f.mark, ...(counts[f.path] ?? {}) }));
}

export default class GitDiff extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.reviewNotes) {
      this.notes = new ReviewNotes();
      this.notes.init(p, (args) => this.gitOf(p.reviewNotes, args), cx);
      return;
    }
    if (p.turns) {
      this.turns = new Turns();
      this.turns.init(p, cx);
      return;
    }
    if (p.filePicker) {
      this.picker = new FilePicker();
      this.picker.init(p, cx);
      return;
    }
    this.tab = p.tab ?? null;
    this.pending = {};
    this.handle = cx.focus_handle();
    this.scroll = VirtualListScrollHandle.new();
    this.fileScroll = VirtualListScrollHandle.new();
    this.seen = 0; this.req = null; this.groups = []; this.cur = null; this.doc = null; this.whole = false;
    this.noSpace = false; // without the changes in whitespace
    this.finding = null; // while the find bar shows: { rows, query, hits (row indexes), at (in hits, or -1) }
    this.query = InputState.new({ placeholder: "查找" });
    this.query.on("change", (_e, cx) => { this.found(); cx.notify(); });
    this.query.on("submit", (e, cx) => { this.findNext(e.shift ? -1 : 1); cx.notify(); });
    this.notesKey = null; this.reviewKey = null; this.reviewText = null; this.workHeadOid = "";
    this.pull = null; // what the server says of the pull request shown (pr-store.js)
    this.marks = new Map(); // viewed marks on their way to GitHub
    this.folds = new Map(); // threads the person opened or closed: { <id>: open }
    this.viewedVer = 0;
    this.mode = ["split", "unified"].includes(localStorage.getItem("mode")) ? localStorage.getItem("mode") : "auto";
    this.wrap = localStorage.getItem("wrap") !== "false";
    this.hideViewed = localStorage.getItem("hideViewed") === "true";
    try { this.viewed = JSON.parse(localStorage.getItem("viewed") ?? "{}") ?? {}; } catch { this.viewed = {}; }
    if (checking()) return;
    // What it showed before the app was closed.
    try {
      const last = JSON.parse(localStorage.getItem("last") ?? "null");
      if (last?.root && last?.source) this.take(last, cx);
    } catch { /* nothing to restore */ }
    cx.timer.every(TICK, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        try {
          if (c === "focus") this.handle.focus();
          else this.command(c, cx);
        } catch (e) { console.log(`git-diff command error: ${e?.message ?? e}`); }
        cx.notify();
      }
    });
  }

  // Something to remember, written at the next draw: after an `await`, `localStorage` may be
  // another copy's, the one that drew last.
  remember(name, value) { this.pending[name] = value; }

  async close() {
    this.watched?.cancel?.();
    this.scroll?.release?.();
    this.fileScroll?.release?.();
    this.query?.release?.();
    this.notes?.close?.();
    this.picker?.close?.();
  }

  // Whether this pane's tab is the one on screen.
  shown() {
    return spaces().some((s) => s.active && s.tabs.some((t) => t.active && t.id === this.tab));
  }

  git(args) {
    return this.gitOf(this.req, args);
  }

  // The same for the request `req`, which may no longer be the one shown when it answers.
  gitOf(req, args, options) {
    return exec("git", [...storeArgs(req), ...READ, ...args], { cwd: req.root, on: req.on, timeout: 30000, ...options });
  }

  // A request from the Git panel, or the one kept from last time.
  take(o, cx) {
    if (o.line && !o.scope && this.pull && this.req.root === o.root && (this.req.on ?? null) === (o.on ?? null) && sourceKey(this.req.source) === sourceKey(o.source)) { this.goTo(o, cx); return; }
    const same = o.source.kind !== "branch" && o.source.kind !== "pr" && this.req && this.req.root === o.root && (this.req.on ?? null) === (o.on ?? null) && sourceKey(this.req.source) === sourceKey(o.source);
    this.req = { root: o.root, on: o.on ?? null, source: o.source };
    this.scope = o.scope ?? "auto"; this.range = null; this.pull = null; this.error = null; this.refreshFailures = 0;
    this.given = o.pull ?? null; // what was read of the pull request, when only the range changes
    this.actionError = null;
    this.reviewKey = o.source.kind === "branch" || o.source.kind === "pr" ? review.storeKey(this.req) : null;
    this.notesKey = review.notesStoreKey(this.req);
    this.want = { path: o.path ?? null, group: o.group ?? null, line: o.line ?? null };
    this.remember("last", JSON.stringify({ ...this.req, path: o.path ?? null, group: o.group ?? null }));
    if (!same) { this.groups = []; this.cur = null; this.doc = null; this.whole = false; this.loaded = false; }
    this.lists(cx);
    this.watch(cx);
  }

  watch(cx) {
    const root = this.req?.source.kind === "work" && !this.req.on ? this.req.root : null;
    if (this.watching === root) return;
    this.watched?.cancel?.();
    this.watching = root;
    if (root) cx.spawn(async () => {
      try {
        while (this.watching === root) {
          this.watched = watchFolder(root);
          await this.watched;
          this.stale = true;
        }
      } catch { if (this.watching === root) this.watching = null; }
    });
  }

  tick(cx) {
    if (this.req?.source.kind !== "work" || !this.shown()) return;
    // While Herdr is not the active app the lists aren't read: a watch only marks them stale,
    // and the first tick with Herdr active again reads at once. A request (`take()`) still
    // reads at once. `app` is Herdr's `window()`, as in the Git panel.
    if (app()?.active === false) { this.away = true; return; }
    if (this.away) { this.away = false; this.stale = true; }
    // A reading that took long is not started again at once: in a big repository an agent at
    // work changes files all the time, and the readings would run back to back.
    if (Date.now() - (this.listedAt ?? 0) < pollThrottleMs(this.cost)) return;
    if (this.stale || (this.req.on && Date.now() - (this.listedAt ?? 0) > THERE_EVERY)) { this.stale = false; this.lists(cx, { background: true }); }
  }

  // The files of what is shown, in one list or two.
  lists(cx, { background = false } = {}) {
    // One at a time: asked again meanwhile, it starts over when this one ends.
    if (this.listing) { this.relist = true; return; }
    const req = this.req, s = req.source;
    this.listing = true; this.listedAt = Date.now();
    cx.spawn(async (cx) => {
      try { await this.read(cx, req, s); }
      catch (e) {
        if (this.req === req) {
          this.refreshFailures = (this.refreshFailures ?? 0) + 1;
          if (!(background && this.loaded && isTransientRefreshError(e) && this.refreshFailures < 2)) {
            this.error = formatRefreshError(e, req.on);
          }
        }
        if (s.kind === "pr") setShared(READ_AGAIN, { id: prId(s), at: Date.now(), error: formatRefreshError(e, req.on) });
      }
      this.cost = Date.now() - this.listedAt;
      // Whatever happened above, the next one can start: a request for another commit ends
      // this one early, and must not leave the pane waiting for ever.
      this.listing = false;
      if (this.relist) { this.relist = false; this.lists(cx); }
      cx.notify();
    });
  }

  async read(cx, req, s) {
    const files = async (label, id, args) => {
      const [names, stats] = await Promise.all([this.gitOf(req, [...DIFF, "--name-status", "-z", ...args]), this.gitOf(req, [...DIFF, "--numstat", "-z", ...args])]);
      if (s.turn && (names.code || stats.code)) throw new Error("这一轮的记录已经不在了。记录只保留 7 天、最近 50 轮，worktree 删掉时也会一起删掉");
      if (names.code !== 0) throw new Error(names.stderr.trim() || "git diff failed");
      // Only what `--numstat` lists too: without refreshing the index (which a read must not
      // do), `--name-status` also names files that were only touched.
      return { id, label, files: mapDiffFiles(names.stdout, stats.stdout) };
    };
    let groups, from = null, range = null, head = null, pull = null, fullFiles = null;
    if (s.kind === "work") {
      let staged, unstaged, fresh, branch, tip;
      let batchedOk = false;
      if (req.on) {
        try {
          const b = `HERDR_GD_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
          const script = `B=$1; ROOT=$2; cd "$ROOT" || exit 1
TMP=$(mktemp -d "\${TMPDIR:-/tmp}/herdr-gd.XXXXXX") || exit 1
trap 'rm -rf "$TMP"' EXIT
git --no-optional-locks -c core.quotepath=false diff --no-ext-diff --no-textconv --no-color --no-renames --name-status -z --cached > "$TMP/sn" 2>"$TMP/sn.err" & P1=$!
git --no-optional-locks -c core.quotepath=false diff --no-ext-diff --no-textconv --no-color --no-renames --numstat -z --cached > "$TMP/ss" 2>/dev/null & P2=$!
git --no-optional-locks -c core.quotepath=false diff --no-ext-diff --no-textconv --no-color --no-renames --name-status -z > "$TMP/un" 2>"$TMP/un.err" & P3=$!
git --no-optional-locks -c core.quotepath=false diff --no-ext-diff --no-textconv --no-color --no-renames --numstat -z > "$TMP/us" 2>/dev/null & P4=$!
git --no-optional-locks -c core.quotepath=false ls-files --others --exclude-standard -z > "$TMP/fr" 2>/dev/null & P5=$!
git --no-optional-locks symbolic-ref -q HEAD > "$TMP/br" 2>/dev/null; BRC=$?
git --no-optional-locks rev-parse -q --verify HEAD > "$TMP/tip" 2>/dev/null; TIPC=$?
wait $P1; SNC=$?; wait $P2; wait $P3; UNC=$?; wait $P4 $P5
printf '\\n%s:CODES\\n%s %s %s %s' "$B" "$SNC" "$UNC" "$BRC" "$TIPC"
printf '\\n%s:SN_ERR\\n' "$B"; cat "$TMP/sn.err" 2>/dev/null || true
printf '\\n%s:UN_ERR\\n' "$B"; cat "$TMP/un.err" 2>/dev/null || true
printf '\\n%s:SN\\n' "$B"; cat "$TMP/sn" 2>/dev/null || true
printf '\\n%s:SS\\n' "$B"; cat "$TMP/ss" 2>/dev/null || true
printf '\\n%s:UN\\n' "$B"; cat "$TMP/un" 2>/dev/null || true
printf '\\n%s:US\\n' "$B"; cat "$TMP/us" 2>/dev/null || true
printf '\\n%s:FR\\n' "$B"; cat "$TMP/fr" 2>/dev/null || true
printf '\\n%s:BR\\n' "$B"; cat "$TMP/br" 2>/dev/null || true
printf '\\n%s:TIP\\n' "$B"; cat "$TMP/tip" 2>/dev/null || true
printf '\\n%s:END\\n' "$B"`;
          const r = await exec("sh", ["-c", script, "git-diff-work", b, req.root], { on: req.on, timeout: 25000 });
          if (r.code === 0) {
            const sec = new Map();
            const parts = String(r.stdout ?? "").split(`\n${b}:`);
            for (let i = 1; i < parts.length; i++) {
              const nl = parts[i].indexOf("\n");
              if (nl < 0) continue;
              const tag = parts[i].slice(0, nl);
              if (tag === "END") break;
              sec.set(tag, parts[i].slice(nl + 1));
            }
            const [snc = 0, unc = 0, brc = 1, tipc = 1] = (sec.get("CODES") ?? "").trim().split(/\s+/).map(Number);
            if (snc !== 0) throw new Error((sec.get("SN_ERR") ?? "").trim() || "git diff failed");
            if (unc !== 0) throw new Error((sec.get("UN_ERR") ?? "").trim() || "git diff failed");
            staged = { id: "staged", label: "Staged", files: mapDiffFiles(sec.get("SN"), sec.get("SS")) };
            unstaged = { id: "unstaged", label: "Not staged", files: mapDiffFiles(sec.get("UN"), sec.get("US")) };
            fresh = { stdout: sec.get("FR") ?? "" };
            branch = { code: brc, stdout: sec.get("BR") ?? "" };
            tip = { code: tipc, stdout: sec.get("TIP") ?? "" };
            batchedOk = true;
          }
        } catch (e) {
          if (isTransientRefreshError(e)) throw e;
        }
      }
      if (!batchedOk) {
        [staged, unstaged, fresh, branch, tip] = await Promise.all([
          files("Staged", "staged", ["--cached"]), files("Not staged", "unstaged", []),
          this.gitOf(req, ["ls-files", "--others", "--exclude-standard", "-z"]),
          this.gitOf(req, ["symbolic-ref", "-q", "HEAD"]),
          this.gitOf(req, ["rev-parse", "-q", "--verify", "HEAD"]),
        ]);
      }
      head = { branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : null,
        refs: [["HEAD", tip.code === 0 ? tip.stdout.trim() : null]] };
      for (const path of fresh.stdout.split("\0").filter(Boolean)) unstaged.files.push({ path, mark: "U" });
      staged.files = staged.files.filter((f) => f.mark !== "!"); // in conflict: it is not staged, and stands below
      if (!staged.files.length) unstaged.label = "Changes";
      groups = [staged, unstaged];
    } else if (s.kind === "branch" || s.kind === "pr") {
      const git = (args, options) => this.gitOf(req, args, options);
      if (s.kind === "pr") {
        pull = this.given ?? await this.readPull(s);
        this.given = null;
      }
      const checkpoint = shared(review.storeKey(req))?.checkpoint ?? null;
      range = await (pull ? review.pullRange(git, s, pull, checkpoint, this.scope) : review.range(git, s, checkpoint, this.scope));
      from = range.from;
      const renames = pull ? ["--find-renames"] : [], args = [...renames, from, range.tip, "--"];
      const [raw, stats, full] = await Promise.all([
        git([...DIFF, "--raw", "--no-abbrev", "-z", ...args]), git([...DIFF, "--numstat", "-z", ...args]),
        range.incremental ? git([...DIFF, "--raw", "--no-abbrev", "-z", ...renames, range.fork, range.tip, "--"]) : null,
      ]);
      if (raw.code || stats.code || full?.code) throw new Error(raw.stderr.trim() || stats.stderr.trim() || full?.stderr.trim() || "Could not compare the branch.");
      fullFiles = full ? review.rawFiles(full.stdout) : null;
      const counts = diff.parseNumstat(stats.stdout);
      groups = [{ id: "files", label: "Files", files: [...review.rawFiles(raw.stdout)].map(([path, info]) => ({ path, ...info, full: fullFiles?.get(path), ...counts[path] })) }];
    } else {
      let tip;
      [from, tip] = review.sourceEnds(s);
      // A first commit is compared with nothing: git's empty tree.
      if (!from) from = (await this.gitOf(req, ["hash-object", "-t", "tree", "/dev/null"])).stdout.trim();
      groups = [await files("Files", "files", [from, tip])];
      if (s.kind === "stash") {
        // The files git didn't have yet are in a commit of their own, when there were any.
        const extra = await this.gitOf(req, ["rev-parse", "-q", "--verify", `${s.sha}^3`]);
        if (extra.code === 0) {
          const list = await this.gitOf(req, ["ls-tree", "-r", "-z", "--name-only", `${s.sha}^3`]);
          groups.push({ id: "untracked", label: "Untracked", files: list.stdout.split("\0").filter(Boolean).map((path) => ({ path, mark: "U" })) });
        }
      }
    }
    if (this.req !== req) return;
    if (pull) await this.moveDrafts(req, range, fullFiles ? [...fullFiles].map(([path, info]) => ({ path, ...info })) : groups[0].files, pull);
    if (this.req !== req) return;
    this.from = from; this.range = range; this.workHead = head; this.pull = pull && this.withMarks(pull);
    this.workHeadOid = head?.refs?.[0]?.[1] ?? "";
    groups = groups.filter((g) => g.files.length);
    this.groups = groups; this.error = null; this.refreshFailures = 0; this.loaded = true;
    this.viewedVer++;
    this.prune();
    // The file asked for, else the one shown, else the first.
    const all = this.all(), want = this.want;
    this.want = null;
    const found = (w) => (w?.path ? all.find((f) => f.path === w.path && (!w.group || f.group === w.group)) ?? all.find((f) => f.path === w.path) : null);
    const next = found(want) ?? found(this.cur) ?? all[0] ?? null;
    if (!next) { this.cur = null; this.doc = null; return; }
    const other = !this.cur || next.path !== this.cur.path || next.group !== this.cur.group;
    if (other) { this.whole = false; this.cur = { group: next.group, path: next.path }; }
    // A commit's file never changes; an uncommitted one is read again every time, since the
    // same line can be edited twice and the list would look the same.
    if (other || !this.doc || s.kind === "work") await this.open(cx, other);
    if (want?.line) this.goTo(want, cx);
  }

  // Every file, in the order drawn, each with its group + O(1) lookup index.
  all() {
    if (this._allGroups === this.groups && this._allCache) return this._allCache;
    this._allGroups = this.groups;
    const list = [];
    const index = new Map();
    for (const g of this.groups) {
      for (const f of g.files) {
        const entry = { ...f, group: g.id };
        index.set(`${g.id}\0${f.path}`, { file: entry, idx: list.length });
        list.push(entry);
      }
    }
    this._allCache = list;
    this._fileIndex = index;
    return list;
  }

  file() {
    if (!this.cur) return null;
    this.all();
    return this._fileIndex.get(`${this.cur.group}\0${this.cur.path}`)?.file ?? null;
  }

  filePos(f) {
    if (!f) return -1;
    this.all();
    return this._fileIndex.get(`${f.group}\0${f.path}`)?.idx ?? -1;
  }

  // Reads the diff of the file shown. `fresh`: another file than before, so from its top.
  async open(cx, fresh) {
    const req = this.req, s = req.source, cur = this.cur, f = this.file(), from = this.from;
    if (!f) return;
    const turn = this.opening = (this.opening ?? 0) + 1;
    const whole = this.whole, noSpace = this.noSpace, expect = this.workHead;
    // Without whitespace a hunk is no patch that fits the file, so none can be staged.
    const editable = s.kind === "work" && !whole && !noSpace && f.mark !== "U" && f.mark !== "!";
    let parsed, raw, all = null; // `all`: the diff with the changes in whitespace, when `parsed` has none
    try {
      if (s.kind === "work" && f.mark === "U") {
        const fullPath = pathUnder(req.root, f.path);
        const localWin = !req.on && isWinPlatform(app()?.platform);
        if (localWin) {
          raw = await readTextFile(fullPath).catch(() => null);
          if (raw === null) {
            parsed = { note: "This file can't be shown (too large, binary, or gone)" };
          } else if (raw.includes("\0")) {
            parsed = { binary: true, hunks: [] };
          } else if (raw.length > LARGE_FILE_BYTES) {
            parsed = { ...diff.added(raw.slice(0, 262144)), cut: true, cutBytes: true };
          } else {
            parsed = diff.added(raw);
          }
        } else {
          const sz = await exec("sh", ["-c", 'stat -f%z "$1" 2>/dev/null || stat -c%s "$1" 2>/dev/null || echo 0', "gd-sz", fullPath], { on: req.on, timeout: 3000 }).catch(() => ({ stdout: "0" }));
          const bytes = Number(String(sz?.stdout ?? "0").trim()) || 0;
          if (bytes > LARGE_FILE_BYTES) {
            const headRes = await exec("head", ["-c", "262144", fullPath], { on: req.on, timeout: 5000 }).catch(() => null);
            raw = headRes?.code === 0 ? headRes.stdout : null;
            parsed = raw === null ? { note: `大文件 (${(bytes / 1048576).toFixed(1)} MB) 无法预览` }
              : raw.includes("\0") ? { binary: true, hunks: [] }
                : { ...diff.added(raw), cut: true, cutBytes: true };
          } else {
            raw = await readTextFile(fullPath, { on: req.on });
            if (raw === null) {
              const probe = await exec("head", ["-c", "4096", fullPath], { on: req.on, timeout: 3000 }).catch(() => null);
              parsed = probe?.code === 0 && probe.stdout.includes("\0")
                ? { binary: true, hunks: [] }
                : { note: "This file can't be shown (too large, binary, or gone)" };
            } else {
              parsed = raw.includes("\0") ? { binary: true, hunks: [] } : diff.added(raw);
            }
          }
        }
      } else if (cur.group === "untracked") {
        const r = await this.gitOf(req, ["show", `${s.sha}^3:${f.path}`]);
        raw = r.stdout;
        parsed = r.code !== 0 ? { note: "This file can't be read" } : raw.includes("\0") ? { binary: true, hunks: [] } : diff.added(raw);
      } else {
        const range = s.kind === "work" ? (cur.group === "staged" ? ["--cached"] : []) : [from, this.range?.tip ?? review.sourceEnds(s)[1]];
        const read = async (flags) => {
          const r = await this.gitOf(req, patchArgs([...flags, ...(this.pull ? ["--find-renames"] : []), ...range], whole ? WHOLE : CONTEXT, ...(f.from ? [f.from] : []), f.path));
          if (r.code !== 0) throw new Error(r.stderr.trim() || "git diff failed");
          return r.stdout;
        };
        const [shown, plain] = await Promise.all([read(noSpace ? ["-w"] : []), noSpace ? read([]) : null]);
        raw = shown + (plain ?? "");
        parsed = diff.parse(shown, true, editable);
        if (noSpace) all = diff.parse(plain);
        if (parsed.conflict) parsed = { note: "This file is in conflict: open it in the editor to resolve it" };
      }
    } catch (e) {
      parsed = { note: `This diff can't be shown: ${String(e?.message ?? e)}` };
    }
    if (this.req !== req || this.cur !== cur || this.opening !== turn || this.whole !== whole || this.noSpace !== noSpace) return;
    // `sum` is of what changed, the same with three lines around it or the whole file: a
    // tick is kept with it. `raw` is of everything read: the rows are made again when it moves.
    const sum = diff.changes(all ?? parsed), text = diff.hash(raw ?? "");
    // A file marked as viewed that changed since is to be looked at again.
    const key = this.key(f), seen = this.viewed[key];
    if (seen && s.kind === "work" && seen.h !== sum) {
      // One marked in the list, before its text was read, is kept with the text it has now.
      if (seen.h) delete this.viewed[key]; else seen.h = sum;
      this.keep();
    }
    const state = JSON.stringify(expect);
    if (this.doc && !fresh && this.doc.text === text && this.doc.whole === whole && this.doc.noSpace === noSpace && this.doc.state === state) return;
    const hunks = parsed.hunks ?? [];
    const doc = { sum, text, whole, noSpace, state, onlySpace: Boolean(all?.hunks.length), binary: Boolean(parsed.binary), cut: Boolean(parsed.cut), note: parsed.note ?? null,
      hunks, oldBlob: parsed.oldBlob, expanded: new Map(), baseWidth: diff.widest({ hunks }), styles: new Map(),
      wordsSpent: 0, unified: null, split: null, anchors: null,
      oneSided: f.mark === "A" || f.mark === "D" || f.mark === "U",
      grammar: syntax.language(f.path), colorLeft: COLOR_CHARS };
    const patches = editable ? hunks.map((_, i) => diff.hunkPatch(parsed, i)) : [];
    if (expect && patches.some(Boolean)) doc.stage = { patches, raw, expect, staged: cur.group === "staged" };
    this.buildRows(doc);
    this.doc = doc;
    if (fresh) {
      this.scrollGoal = this.wrap ? { doc, index: 0 } : null;
      this.scroll.scroll_to_item(0, "top");
    }
  }

  buildRows(doc) {
    doc.unified = null;
    doc.split = null;
    doc.widest = doc.baseWidth;
    for (const lines of doc.expanded.values()) {
      for (const line of lines) doc.widest = Math.max(doc.widest, line.length);
    }
  }

  getRows(doc, side) {
    if (side) {
      if (!doc.split) doc.split = this.withTalk(doc, diff.split(doc, doc.expanded));
      return doc.split;
    }
    if (!doc.unified) doc.unified = this.withTalk(doc, diff.unified(doc, doc.expanded));
    return doc.unified;
  }

  // ---- a pull request

  runtime() { return { exec, home: home(), appHome: appHome(), platform: app()?.platform }; }

  // What its server says of it, or what it said last time (`late`: why).
  async readPull(source) {
    let late = null;
    try { await askReview("load", source, {}, this.runtime()); } catch (e) { late = e.message; }
    const pull = await savedReview(appHome(), source);
    if (!pull) throw new Error(late ?? "没有读到这个 PR");
    return { ...pull, late };
  }

  // The lines of a file that can have a comment on the pull request.
  async pullLines(req, range, f) {
    const patch = await this.gitOf(req, review.pullPatchArgs(f, range.fork, range.tip));
    if (patch.code) throw new Error(patch.stderr.trim() || "git diff failed");
    return review.anchors(diff.parse(patch.stdout, true), true);
  }

  // The drafts that went out go, whoever sent them. The others are put on the same lines of this version.
  async moveDrafts(req, range, files, pull) {
    const key = review.storeKey(req), reads = new Map(), moved = new Map(), texts = new Map();
    const text = (commit, path) => {
      const name = `${commit}:${path}`;
      if (!texts.has(name)) texts.set(name, this.gitOf(req, ["show", name]).then((r) => (r.code ? null : r.stdout)));
      return texts.get(name);
    };
    for (const d of withoutSent(shared(key), pull.sent)?.drafts ?? []) {
      if (d.at?.tip === range.tip && d.at.fork === range.fork) continue;
      const f = files.find((x) => x.path === d.path || x.from === d.path);
      if (f && !reads.has(f)) reads.set(f, await this.pullLines(req, range, f));
      moved.set(d.id, await review.moveDraft(d, range, f, reads.get(f), text));
    }
    const state = shared(key), now = withoutSent(state, pull.sent);
    if (moved.size) setShared(key, { ...now, drafts: now.drafts.map((d) => moved.get(d.id) ?? d) });
    else if (now !== state) setShared(key, now);
    // The review dialog shows what was read, too.
    this.readAt = Date.now();
    setShared(READ_AGAIN, { id: prId(req.source), at: this.readAt, tip: range.tip, fork: range.fork });
  }

  // The dialog changed something on the server and read the pull request again.
  readAgain(cx) {
    const o = shared(READ_AGAIN), req = this.req;
    if (!this.pull || !o || o.at === this.readAt || o.id !== prId(req.source)) return;
    this.readAt = o.at;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      const pull = await savedReview(appHome(), req.source);
      if (!pull || !this.pull || this.req !== req) return;
      this.pull = this.withMarks(pull);
      // A review of this version was sent: it is marked as seen. What shows stays.
      const { tip, fork } = this.range, seen = shared(this.reviewKey)?.checkpoint;
      if (seen?.tip === tip && seen.fork === fork) this.range = { ...this.range, checkpoint: seen, notice: review.SEEN };
      cx.notify();
    });
  }

  // `f` as the whole pull request changes it, also while only the new commits show. Undefined: it does not.
  inPull(f) { return this.range.incremental ? f.full && { ...f.full, path: f.path } : f; }

  talkOf(f) {
    const drafts = (this.reviewState?.drafts ?? []).filter((d) => d.path === f.path), from = this.inPull(f)?.from;
    return { threads: this.pull.threads.filter((t) => t.path === f.path || (from && t.path === from)), drafts };
  }

  withTalk(doc, rows) {
    const f = this.pull && this.file();
    if (!f) return rows;
    const columns = this.talkColumns(), talked = this.talkOf(f);
    doc.talk = { pull: this.pull, drafts: this.reviewState?.drafts, columns: talked.threads.length || talked.drafts.length ? columns : 0 };
    return talk.withTalk(rows, { ...talked, folds: this.folds, columns, old: !this.range.incremental });
  }

  talkColumns() { return Math.max(24, Math.floor((this.width() - (this.narrow() ? 0 : LIST) - 60) / CHAR)); }

  // The rows are made again when the talk in them changed, a step after the draw that saw it.
  talkMoved(cx) {
    const doc = this.doc, was = doc?.talk;
    if (!this.pull || !was || (was.pull === this.pull && was.drafts === this.reviewState?.drafts && (!was.columns || was.columns === this.talkColumns()))) return;
    cx.spawn(async (cx) => { await cx.sleep(0); if (this.doc === doc) { this.retalk(doc); cx.notify(); } });
  }

  // The line at the top stays there.
  retalk(doc) {
    const drawn = this.drawn, code = drawn ? drawn.rows.filter((row) => row.kind !== "talk") : [];
    let at = drawn ? this.topRow() : 0;
    while (at > 0 && drawn.rows[at]?.kind === "talk") at--;
    const nth = code.indexOf(drawn?.rows[at]);
    this.buildRows(doc);
    if (nth <= 0) return;
    const rows = this.getRows(doc, this.layout() === "split");
    let left = nth;
    const index = rows.findIndex((row) => row.kind !== "talk" && left-- === 0);
    this.scrollGoal = this.wrap ? { doc, rows, index } : null;
    this.scroll.scroll_to_item(index, "top");
  }

  pressTalk(row, cx) {
    if (row.part === "head") {
      const doc = this.doc, open = this.getRows(doc, this.layout() === "split").some((r) => r.id === row.id && r.part === "foot");
      this.folds.set(row.id, !open);
      this.retalk(doc);
      cx.notify();
    } else this.openReview(row.part === "draft" ? { draft: row.id } : row.part === "apart" ? { path: this.cur.path } : { thread: row.id });
  }

  // The threads, the drafts and the sending of them: a dialog of the Git panel (git-panel/pr-review.js).
  openReview(at = {}) {
    if (!this.pull) return;
    const { root, on, source } = this.req;
    openOverlay({ mod: "git-panel", kind: "dialog", width: 780, height: 640, props: { prReview: { pr: source, tip: this.range.tip, fork: this.range.fork, root, on, tab: this.tab, shown: this.cur?.path ?? null, ...at } } });
  }

  // To a line of a file, when the review asks for it.
  goTo({ path, line }, cx) {
    const f = this.all().find((x) => x.path === path || x.from === path);
    // The new commits alone do not have every line.
    const whole = () => { if (this.range?.incremental) this.take({ ...this.req, path, line, scope: "full", pull: this.pull }, cx); };
    if (!f || (line.side === "old" && this.range?.incremental)) { whole(); return; }
    cx.spawn(async (cx) => {
      if (this.cur?.path !== f.path) {
        this.cur = { group: f.group, path: f.path }; this.whole = false;
        await this.open(cx, true);
      }
      const rows = this.doc ? this.getRows(this.doc, this.layout() === "split") : [], index = talk.rowOf(rows, line);
      if (index >= 0) {
        const plan = this.drawn?.rows === rows ? this.drawn.plan : null;
        if (this.wrap && !plan) this.scrollGoal = { doc: this.doc, rows, index };
        this.scroll.scroll_to_item(plan?.starts[index] ?? index, plan || !this.wrap ? "center" : "top");
      } else whole();
      cx.notify();
    });
  }

  // Asks for a comment on the line of `row`. `choices`: where a note for an agent can be.
  commentLine(row, split, choices, cx) {
    const doc = this.doc, req = this.req, range = this.range, f = this.inPull(this.file());
    // The old lines are the pull request's only while all of it shows.
    const at = (split ? [row.left?.kind === "-" && `old${row.left.n}`, row.right && `new${row.right.n}`] : [row.kind === "-" ? `old${row.old}` : `new${row.next}`]).filter((key) => key && !(range.incremental && key.startsWith("old")));
    this.actionError = null;
    cx.spawn(async (cx) => {
      try {
        const lines = f ? await (doc.pullLines ??= this.pullLines(req, range, f)) : new Map();
        if (this.doc !== doc || this.req !== req) return;
        const places = at.map((key) => lines.get(key)).filter(Boolean).map((line) => ({ ...line, over: review.linesOver(line, lines) }));
        if (places.length || choices.length) this.reviewNotes(choices, { places, range: { tip: range.tip, fork: range.fork }, file: { path: this.file().path, from: f?.from ?? null } });
        else this.actionError = `${this.kindName()} 的差异里没有这一行，不能评论它`;
      } catch (e) {
        doc.pullLines = null;
        this.actionError = `没有读到这个文件的差异：${e.message}`;
      }
      cx.notify();
    });
  }

  kindName() { return this.req.source.provider === "gitlab" ? "MR" : "PR"; }

  expand(doc, row, cx) {
    if (this.doc !== doc || !doc.oldBlob || this.gapBusy) return;
    this.actionError = null;
    const rebuild = () => {
      this.buildRows(doc);
      const rows = this.getRows(doc, this.layout() === "split");
      const index = rows.findIndex((item) => item.kind === "gap" && item.hunk === row.hunk);
      if (index >= 0) {
        this.scrollGoal = this.wrap ? { doc, rows, index } : null;
        this.scroll.scroll_to_item(index);
      }
      cx.notify();
    };
    if (row.action === "hide") { doc.expanded.delete(row.hunk); rebuild(); return; }
    const visible = doc.expanded.get(row.hunk) ?? [];
    const used = [...doc.expanded.values()].reduce((total, lines) => total + lines.length, 0);
    const count = Math.min(row.count - visible.length, GAP_LINES, EXPANDED_LINES - used);
    if (count <= 0) { this.actionError = "Collapse an expanded gap to show more context."; cx.notify(); return; }
    const last = row.old + row.count - visible.length - 1, first = last - count + 1, req = this.req;
    this.gapBusy = { doc, hunk: row.hunk };
    cx.spawn(async (cx) => {
      try {
        let lines;
        if (!req.on && isWinPlatform(app()?.platform)) {
          const blob = await this.gitOf(req, ["cat-file", "blob", doc.oldBlob]);
          if (blob.code !== 0) throw new Error("Could not read the unchanged lines from Git.");
          lines = blob.stdout.split("\n").slice(first - 1, last).map((l) => l.slice(0, 8004));
        } else {
          const result = await exec("sh", ["-c", READ_CONTEXT, "git-diff-context", doc.oldBlob, String(first), String(last), req.source.turn?.store ?? ""], { cwd: req.root, on: req.on, timeout: 20000 });
          lines = result.stdout.replace(/\n$/, "").split("\n");
          if (result.code !== 0) throw new Error("Could not read the unchanged lines from Git.");
        }
        if (lines.length !== count) throw new Error("Could not read the unchanged lines from Git.");
        if (this.doc !== doc || this.req !== req) return;
        doc.expanded.set(row.hunk, [...lines.map((line) => diff.showLine(line.replace(/\r$/, ""))), ...visible]);
        rebuild();
      } catch (e) {
        if (this.doc === doc && this.req === req) this.actionError = String(e?.message ?? e);
      } finally {
        this.gapBusy = null;
        cx.notify();
      }
    });
  }

  stageHunk(doc, index, cx) {
    const req = this.req, cur = this.cur, stage = doc.stage, patch = stage?.patches[index];
    if (this.doc !== doc || this.whole || req?.source.kind !== "work" || !patch || this.hunkBusy) return;
    const key = JSON.stringify([req.on, req.root]);
    if (staging.has(key)) { this.actionError = "A hunk is already being staged in this checkout."; cx.notify(); return; }
    const staged = cur.group === "staged";
    const git = (args) => this.gitOf(req, args);
    this.actionError = null;
    this.hunkBusy = { doc, index };
    staging.add(key);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        // A hunk may be staged during a merge: only a file that is not in conflict has any.
        const why = await guard(req.root, req.on, git, stage.expect, false);
        if (why) throw new Error(why);
        const now = await git(patchArgs(staged ? ["--cached"] : [], CONTEXT, cur.path));
        if (now.code !== 0 || now.stdout !== stage.raw) throw new Error("The file changed. Review the refreshed diff and try again.");
        let result;
        if (!req.on && isWinPlatform(app()?.platform)) {
          const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });
          if (!node) throw new Error("Node.js not found to apply hunk.");
          const script = 'const { spawnSync } = require("child_process"); const r = spawnSync("git", ["-c", "apply.ignoreWhitespace=no", "apply", "--cached", "--whitespace=nowarn", ...process.argv.slice(2), "-"], { input: process.argv[1], encoding: "utf8", timeout: 10000, windowsHide: true }); if (r.stdout) process.stdout.write(r.stdout); if (r.stderr) process.stderr.write(r.stderr); process.exit(r.status ?? 1);';
          result = await exec(node, ["-e", script, patch, ...(staged ? ["--reverse"] : [])], { cwd: req.root, timeout: 12000 });
        } else {
          result = await exec("sh", ["-c", APPLY, "git-diff-apply", patch, ...(staged ? ["--reverse"] : [])], { cwd: req.root, on: req.on, timeout: 30000 });
        }
        if (result.code !== 0) throw new Error(result.stderr.trim() || "Git could not apply the hunk to the index.");
        setShared(INDEX_CHANGED, { root: req.root, on: req.on, at: Date.now() });
      } catch (e) {
        if (this.req === req && this.cur === cur) this.actionError = String(e?.message ?? e);
      } finally {
        this.hunkBusy = null;
        staging.delete(key);
        if (this.req === req) this.lists(cx);
        cx.notify();
      }
    });
  }

  select(f, cx) {
    if (!f || (this.cur && this.cur.path === f.path && this.cur.group === f.group)) return;
    this.cur = { group: f.group, path: f.path }; this.whole = false; this.actionError = null;
    this.remember("last", JSON.stringify({ ...this.req, path: f.path, group: f.group }));
    cx.spawn(async (cx) => { await this.open(cx, true); cx.notify(); });
  }

  step(by, cx) {
    const all = this.all(), at = all.findIndex((f) => f.path === this.cur?.path && f.group === this.cur?.group);
    if (all.length) this.select(all[(Math.max(0, at) + by + all.length) % all.length], cx);
  }

  // ---- viewed

  key(f) {
    return review.viewedKey(this.req, f, this.workHeadOid);
  }

  // A commit never changes; an uncommitted file is still as it was viewed while it adds and
  // removes as many lines (open() looks closer, at the text, when the file is shown).
  isViewed(f) {
    if (this.pull?.viewed) return this.pull.viewed[f.path] === "VIEWED";
    if (this.range) return this.reviewState?.viewed?.[this.reviewFileKey(f)] === f.signature;
    const v = this.viewed[this.key(f)];
    if (!v) return false;
    return this.req.source.kind !== "work" || (v.a === (f.add ?? 0) && v.d === (f.del ?? 0));
  }

  // The marks of a review: GitHub has its own, which go when the file changes. Else they are here, each for one content.
  reviewMarks() { return this.pull?.viewed ?? (this.range ? this.reviewState?.viewed : null); }

  viewedCount() {
    const revRef = this.reviewMarks();
    if (this._vcVer === this.viewedVer && this._vcGroups === this.groups && this._vcRev === revRef) return this._vcVal;
    let n = 0;
    for (const f of this.all()) if (this.isViewed(f)) n++;
    this._vcVer = this.viewedVer;
    this._vcGroups = this.groups;
    this._vcRev = revRef;
    this._vcVal = n;
    return n;
  }

  keep() {
    this.viewedVer++;
    const keys = Object.keys(this.viewed);
    for (const k of keys.slice(0, Math.max(0, keys.length - VIEWED_MOST))) delete this.viewed[k];
    this.remember("viewed", JSON.stringify(this.viewed));
  }

  // Toggle viewed mark on any sidebar file (including right-click without opening it).
  toggleViewedFile(f, cx, advance = false) {
    if (!f) return;
    if (this.pull?.viewed) {
      const on = !this.isViewed(f);
      this.markOnServer(f.path, on, cx);
      if (on && advance) this.nextUnread(f, cx);
      return;
    }
    if (this.range) {
      const state = shared(this.reviewKey) ?? {}, viewed = { ...state.viewed }, key = this.reviewFileKey(f);
      const had = viewed[key] === f.signature;
      if (had) delete viewed[key]; else viewed[key] = f.signature;
      if (this.range.incremental) {
        const fullKey = JSON.stringify(["full", f.path]);
        if (!had) review.markSince(viewed, f, fullKey);
        else if (viewed[fullKey] === f.full?.signature) delete viewed[fullKey];
      }
      this.updateReview({ ...state, viewed });
      if (!had && advance) this.nextUnread(f, cx);
      return;
    }
    const k = this.key(f);
    if (this.isViewed(f)) { delete this.viewed[k]; this.keep(); return; }
    const sum = (this.cur?.path === f.path && this.cur?.group === f.group && this.doc) ? this.doc.sum : 0;
    this.viewed[k] = this.req.source.kind === "work" ? { a: f.add ?? 0, d: f.del ?? 0, h: sum } : 1;
    this.keep();
    if (advance) this.nextUnread(f, cx);
  }

  // The mark shows at once and goes to GitHub after it, one at a time. A refused one is taken back.
  markOnServer(path, on, cx) {
    const { source } = this.req, id = prId(source), key = `${id} ${path}`, was = this.marks.get(key)?.was ?? this.pull.viewed[path];
    this.marks.set(key, { id, source, nodeId: this.pull.nodeId, path, now: on ? "VIEWED" : "UNVIEWED", was });
    this.pull = this.withMarks(this.pull);
    if (this.marking) return;
    this.marking = true;
    cx.spawn(async (cx) => {
      while (this.marks.size) {
        const [key, m] = this.marks.entries().next().value;
        let error = null;
        try { await askReview("viewed", m.source, { nodeId: m.nodeId, path: m.path, on: m.now === "VIEWED" }, this.runtime()); } catch (e) { error = e.message; }
        const newer = this.marks.get(key);
        if (newer !== m) { if (!error) newer.was = m.now; continue; }
        this.marks.delete(key);
        if (error && this.pull && prId(this.req.source) === m.id) {
          this.pull = { ...this.pull, viewed: { ...this.pull.viewed, [m.path]: m.was } };
          this.actionError = `“${base(m.path)}”的已看标记没有同步到 GitHub，已恢复原样：${error}`;
        }
        cx.notify();
      }
      this.marking = false;
    });
  }

  // `pull` with the marks that GitHub does not have yet.
  withMarks(pull) {
    const mine = [...this.marks.values()].filter((m) => m.id === prId(pull));
    return mine.length ? { ...pull, viewed: { ...pull.viewed, ...Object.fromEntries(mine.map((m) => [m.path, m.now])) } } : pull;
  }

  // Marks of uncommitted files that changed since go, so the list says so at once.
  prune() {
    if (this.req.source.kind !== "work") return;
    let any = false;
    for (const f of this.all()) {
      const k = this.key(f), v = this.viewed[k];
      if (v && (v.a !== (f.add ?? 0) || v.d !== (f.del ?? 0))) { delete this.viewed[k]; any = true; }
    }
    if (any) this.keep();
  }

  mark(cx) {
    const f = this.file();
    if (!f || !this.doc) return;
    this.toggleViewedFile(f, cx, true);
  }

  nextUnread(f, cx) {
    // On to the next file not viewed yet, when there is one.
    const all = this.all(), at = all.findIndex((x) => x.path === f.path && x.group === f.group);
    const next = [...all.slice(at + 1), ...all.slice(0, at)].find((x) => !this.isViewed(x));
    if (next) this.select(next, cx);
  }

  reviewFileKey(f) {
    return JSON.stringify([this.range.incremental ? "since" : "full", f.path]);
  }

  updateReview(state) {
    this.reviewState = state;
    setShared(this.reviewKey, state);
  }

  checkpoint(cx) {
    const range = this.range, state = shared(this.reviewKey) ?? {};
    if (!range || state.checkpoint?.tip === range.tip && state.checkpoint.fork === range.fork) return;
    if (JSON.stringify(state.checkpoint ?? null) !== JSON.stringify(range.checkpoint ?? null)) {
      this.take({ ...this.req, path: this.cur?.path, pull: this.pull }, cx);
      return;
    }
    const checkpoint = { tip: range.tip, fork: range.fork };
    this.updateReview({ ...state, checkpoint });
    this.take({ ...this.req, path: this.cur?.path, scope: "full", pull: this.pull }, cx);
  }

  reviewNotes(choices, pull) {
    if (!this.notesKey || !this.req) return;
    const { root, on, source } = this.req;
    const tip = this.range?.tip ?? (source.kind === "work" ? (this.workHeadOid || "HEAD") : (source.sha ?? source.to ?? "HEAD"));
    const fork = this.range?.fork ?? null;
    const from = this.range?.from ?? this.from ?? null;
    const file = this.file();
    openOverlay({ mod: MOD, kind: "dialog", width: 580, height: pull ? 320 : choices ? 275 : 440, props: {
      reviewNotes: { key: this.notesKey, tab: this.tab, root, on, source, tip, fork, from,
        ...(choices ? { choices, path: file?.path ?? "", signature: file?.signature ?? null } : {}), ...(pull && { pull }) },
    } });
  }

  // The changed lines of the file shown, which can have notes.
  anchors() { return this.doc.anchors ??= review.anchors({ hunks: this.doc.hunks }); }

  noteLine(row, split, cx) {
    if (!this.notesKey || !row || !this.doc) return;
    const anchors = this.anchors(), choices = [];
    if (split) {
      if (row.left?.kind === "-") choices.push(anchors.get("old" + row.left.n));
      if (row.right?.kind === "+") choices.push(anchors.get("new" + row.right.n));
    } else if (row.kind === "-") choices.push(anchors.get("old" + row.old));
    else if (row.kind === "+") choices.push(anchors.get("new" + row.next));
    const usable = choices.filter(Boolean);
    if (this.pull) this.commentLine(row, split, usable, cx);
    else if (usable.length) this.reviewNotes(usable);
  }

  // ---- commands

  // Side by side when the pane is wide and the longest line fits in half of it, unless told.
  layout() {
    if (this.mode !== "auto") return this.mode;
    const room = this.width() - (this.narrow() ? 0 : LIST);
    return room >= WIDE && this.doc && !this.doc.oneSided && (this.doc.widest + 1) * CHAR + NUMBER + 12 <= room / 2 ? "split" : "unified";
  }

  // The pane's width in its own pixels: the size comes in the window's, which at a zoom are
  // more of them.
  width() { return (this.size?.width ?? 0) / (Number(settings()?.zoom) || 1); }

  narrow() { return this.size ? this.width() < NARROW : false; }

  command(name, cx) {
    if (name === "review-refresh" || name === "review-scope") {
      if (!this.reviewKey) return;
      const again = name === "review-refresh";
      this.take({ ...this.req, path: this.cur?.path, scope: again ? "auto" : this.range?.incremental ? "full" : "since", pull: again ? null : this.pull }, cx);
    } else if (name === "checkpoint" && this.range) this.checkpoint(cx);
    else if (name === "review-notes") this.reviewNotes();
    else if (name === "review") this.openReview();
    else if (name === "review-send") this.openReview({ page: "send" });
    else if (name === "hide-viewed") {
      this.hideViewed = !this.hideViewed;
      this.remember("hideViewed", String(this.hideViewed));
    }
    else if (name === "next") this.step(1, cx);
    else if (name === "prev") this.step(-1, cx);
    else if (name === "viewed") this.mark(cx);
    else if (name === "files") this.pickFile();
    else if (name === "turns" || name === "turn-back") this.openTurns(name === "turn-back" ? this.req.source.turn.id : null);
    else if (name === "wrap") {
      this.wrap = !this.wrap;
      this.remember("wrap", String(this.wrap));
      const drawn = this.drawn, ready = this.wrapReady;
      if (!this.wrap) {
        this.scrollGoal = null;
        if (drawn?.plan) this.reflow(drawn.rows, null);
      } else if (ready && ready.rows === drawn?.rows) this.reflow(ready.rows, ready.plan);
    } else if (["mode", "unified", "split", "auto"].includes(name)) {
      this.mode = name === "mode" ? (this.layout() === "split" ? "unified" : "split") : name;
      this.remember("mode", this.mode);
    } else if (name === "find") this.openFind();
    else if (name === "whole" || name === "space") {
      if (!this.cur) return;
      if (name === "whole") this.whole = !this.whole; else this.noSpace = !this.noSpace;
      cx.spawn(async (cx) => { await this.open(cx, false); cx.notify(); });
    } else if (name === "edit") this.edit();
    else if (name === "reveal-finder") this.revealInFinder();
  }

  // ---- finding

  openFind() {
    this.finding ??= { rows: null, query: "", hits: [], at: -1 };
    this.query.set_selected_range({ start: 0, end: this.query.value().length });
    this.query.focus();
  }

  closeFind() {
    this.finding = null;
    this.handle.focus();
  }

  // The rows shown with the text looked for in them. Other rows than before have no current match.
  hits(rows) {
    const f = this.finding, query = this.query.value();
    if (f.rows !== rows || f.query !== query) Object.assign(f, { rows, query, hits: findRows(rows, query), at: -1 });
    return f.hits;
  }

  // The text looked for changed: to its first match from where the reader is.
  found() {
    const f = this.finding, rows = this.drawn?.rows;
    if (!f || !rows) return;
    const from = f.rows === rows && f.at >= 0 ? f.hits[f.at] : this.topRow();
    if (this.hits(rows).length) this.goToHit(Math.max(0, f.hits.findIndex((i) => i >= from)));
  }

  // To the next match (`by` 1) or the one before (-1), going round.
  findNext(by) {
    const f = this.finding, rows = this.drawn?.rows;
    const n = f && rows ? this.hits(rows).length : 0;
    if (!n) return;
    let next = f.at + 1; // the first match after the current one, else after the top of what shows
    if (f.at < 0) for (const top = this.topRow(); next < n && f.hits[next] < top;) next++;
    this.goToHit(by > 0 ? next % n : (next - (f.at < 0 ? 1 : 2) + n) % n);
  }

  goToHit(at) {
    const f = this.finding, { rows, plan } = this.drawn, index = f.hits[at];
    f.at = at;
    // The rows are drawn unwrapped until their plan is made: reflow() goes there again then.
    if (this.wrap && !plan) this.scrollGoal = { doc: this.doc, rows, index };
    this.scroll.scroll_to_item(plan ? plan.starts[index] + foundPart(rows[index], plan.ends[index], f.query) : index, "center");
  }

  findBar(t) {
    const f = this.finding, n = this.drawn ? f.hits.length : 0;
    const go = (id, icon, tip, by) => h_flex().id(id).flex_none().h(24).px(6).items_center().rounded(6).tooltip(tip).text_color(n ? t.muted : t.dim)
      .when(n > 0, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { this.findNext(by); cx.notify(); }))
      .child(svg(CHROME(icon)).size(13).flex_none());
    return h_flex().id("gd-find").flex_none().h(36).px(12).gap(6).items_center().border_b(1).border_color(t.border).bg(t.surface)
      .child(Input.new(this.query).flex_1().min_w(60).h(24).px(8).rounded(6).border_1().border_color(f.query && !n ? t.blocked : t.input).bg(t.background).text_size(12))
      .child(div().flex_none().text_size(11).text_color(f.query && !n ? t.blocked : t.dim)
        .child(!f.query || !this.doc ? "" : !n ? "没有找到" : f.at >= 0 ? `${f.at + 1}/${n} 行` : `${n} 行`))
      .when(Boolean(this.doc?.cut), (e) => e.child(div().flex_none().text_size(11).text_color(t.blocked)
        .child(this.doc.cutBytes ? "只查了前 256 KB" : `只查了前 ${diff.MOST} 行`)))
      .child(go("gd-find-prev", "chevron-left", "上一处（Shift+Enter，或在差异里按 Shift+N）", -1))
      .child(go("gd-find-next", "chevron-right", "下一处（Enter，或在差异里按 N）", 1))
      .child(h_flex().id("gd-find-close").flex_none().h(24).px(8).items_center().rounded(6).tooltip("关闭（Esc）").text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { this.closeFind(); cx.notify(); }).child("×"));
  }

  revealInFinder() {
    const f = this.file();
    if (!f || !this.req?.root || this.req.on || f.mark === "D") return;
    const full = `${this.req.root.replace(/\/+$/, "")}/${String(f.path).replace(/^\/+/, "")}`;
    const plat = app()?.platform || "macos";
    const [command, args] = plat === "windows"
      ? ["explorer.exe", [`/select,${full.replace(/\//g, "\\")}`]]
      : plat === "linux"
        ? ["xdg-open", [full.replace(/\/+$/, "").slice(0, Math.max(1, full.replace(/\/+$/, "").lastIndexOf("/"))) || "/"]]
        : ["open", ["-R", full]];
    exec(command, args, { timeout: 5000 }).catch(() => {});
  }

  pickFile() {
    const files = this.groups.flatMap((g) => g.files.map((f) => ({ path: f.path, group: g.id, label: g.id === "files" ? "" : g.label })));
    if (!files.length) return;
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
    this.fileChoice = { id, req: this.req };
    openOverlay({ mod: MOD, kind: "dialog", width: 500, height: 386, props: {
      filePicker: { id, files, current: this.cur },
    } });
  }

  openTurns(id) {
    if (this.req) openOverlay({ mod: MOD, kind: "dialog", width: 640, height: 480, props: { turns: { root: this.req.root, on: this.req.on, tab: this.tab, id } } });
  }

  filePicked(cx) {
    const choice = this.fileChoice, result = choice && shared(FILE_PICK);
    if (!result || result.target !== choice.id) return;
    this.fileChoice = null;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (shared(FILE_PICK)?.target === choice.id) setShared(FILE_PICK, null);
      if (choice.req === this.req) this.select(this.all().find((file) => file.path === result.path && file.group === result.group), cx);
      cx.notify();
    });
  }

  // The file as it is now, in the tab's editor, at the first line that changed.
  edit() {
    const f = this.file(), r = this.req;
    if (!f || !this.tab) return;
    const here = panes().filter((p) => p.tab === this.tab), editor = here.find((p) => p.mod === EDITOR);
    const me = here.find((p) => p.mod === MOD) ?? here[0];
    if (!editor && !me) return;
    const rows = this.doc ? this.getRows(this.doc, false) : [];
    const first = rows.find((row) => row.kind === "+" && row.next != null)
      ?? rows.find((row) => (row.kind === "+" || row.kind === "-") && row.next != null)
      ?? rows.find((row) => row.next != null);
    const line = first?.next ?? null;
    setShared(`${EDITOR}.open`, { tab: this.tab, path: `${r.root}/${f.path}`, on: r.on ?? null, at: Date.now(), ...(line && r.source.kind === "work" ? { select: { line, start: 0, end: 0 } } : {}) });
    if (editor) run("pane.focus", { pane: editor.pane });
    else run("pane.split", { pane: me.pane, direction: "down", mod: EDITOR, props: { tab: this.tab } });
  }

  // Names the pane TITLE, once, when it has no name: a name someone gave it stays. From render(),
  // so a step later (a command is not run inside the draw).
  title(cx) {
    if (this.titled || !this.tab || checking()) return;
    const me = panes().find((p) => p.mod === MOD && p.tab === this.tab);
    if (!me) return;
    this.titled = true;
    if (!me.name) cx.spawn(async (cx) => { await cx.sleep(0); run("pane.rename", { pane: me.pane, name: TITLE }); });
  }

  // What the Git panel left in shared state, for this tab's pane.
  requests(cx) {
    const o = shared(OPEN);
    if (!o || o.tab !== this.tab || o.at === this.seen || typeof o.root !== "string" || !o.source) return;
    this.seen = o.at;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (shared(OPEN)?.at === o.at) setShared(OPEN, null);
      if (Date.now() - o.at < FRESH) this.take(o, cx);
      cx.notify();
    });
  }

  // The pane became the focused one: Herdr gives a mod pane no keyboard by that, so it is
  // taken here, a moment later.
  arrived(cx) {
    const me = panes().find((p) => p.mod === MOD && p.tab === this.tab);
    const now = Boolean(me?.focused);
    if (now && !this.wasFocused) cx.timer.after(60, () => this.handle.focus());
    this.wasFocused = now;
  }

  // ---- drawing

  button(t, id, icon, tip, name, o = {}) {
    return h_flex().id(id).flex_none().h(24).px(o.label ? 7 : 5).gap(4).items_center().rounded(6).text_size(11).tooltip(tip).cursor_pointer()
      .text_color(o.on ? t.foreground : t.muted).when(Boolean(o.on), (e) => e.bg(t.selected))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); this.command(name, cx); if (name !== "review-notes" && name !== "find") this.handle.focus(); cx.notify(); })
      .when(Boolean(icon), (e) => e.child(svg(icon).size(13).flex_none()))
      .when(Boolean(o.label), (e) => e.child(div().child(o.label)));
  }

  head(t) {
    const s = this.req?.source, all = this.all(), seen = this.viewedCount();
    const noteTotal = (this.notesState?.notes ?? []).length;
    const title = !s ? "Diff" : s.kind === "work" ? "Uncommitted changes" : s.kind === "branch" ? review.branchName(s.branch) : s.kind === "pr" ? `${s.provider === "gitlab" ? "!" : "#"}${s.number} ${this.pull?.title ?? s.title}` : s.title || (s.kind === "compare" ? `${String(s.from).slice(0, 7)} → ${String(s.to).slice(0, 7)}` : s.sha.slice(0, 7));
    const sub = !s ? "" : s.kind === "work" ? base(this.req.root) : s.kind === "branch" ? "against " + review.branchName(s.base) : s.kind === "pr" ? s.repo : s.sub ?? "";
    const side = this.layout() === "split", compact = this.width() < 490;
    return h_flex().flex_none().h(36).px(12).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().flex_none().max_w(compact ? "32%" : "45%").truncate().font_semibold().child(title))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(sub))
      .when(Boolean(s), (e) => e.child(this.button(t, "gd-turns", CHROME("clock"), "看 Agent 每一轮改了什么，或撤回一轮", "turns", { label: compact ? "" : "每轮改动", on: Boolean(s.turn) })))
      .when(all.length > 0, (e) => e
        .child(div().flex_none().px(6).h(20).flex().items_center().rounded(6).bg(t.raised).text_size(11)
          .text_color(seen === all.length ? t.ansi2 : t.dim).child(compact ? `${seen}/${all.length}` : `${seen}/${all.length} Viewed`))
        .when(seen > 0 || this.hideViewed, (x) => x.child(this.button(t, "gd-hide-viewed", null,
          this.hideViewed ? "显示全部文件（含已阅）" : "隐藏已标记 Viewed 的文件", "hide-viewed", { label: "隐藏已阅", on: this.hideViewed })))
        .when(Boolean(this.notesKey), (x) => x.child(this.button(t, "gd-head-notes", null,
          "查看批注并直发 Agent（点击任意变更行可新增批注）", "review-notes", { label: (s.kind === "pr" ? "给 Agent 的批注" : "批注") + (noteTotal ? ` (${noteTotal})` : ""), on: noteTotal > 0 })))
        .child(compact
          ? this.button(t, "gd-mode", ICON(side ? "split" : "unified"), "Switch diff layout (S)", "mode", { label: side ? "Split" : "Unified", on: true })
          : h_flex().flex_none().rounded(8).gap(2).p(2).bg(t.raised)
            .child(this.button(t, "gd-unified", ICON("unified"), "Show one column (S)", "unified", { label: "Unified", on: !side }))
            .child(this.button(t, "gd-split", ICON("split"), "Show side by side (S)", "split", { label: "Split", on: side }))
            .when(this.mode !== "auto", (x) => x.child(this.button(t, "gd-auto", null, "Choose the layout to fit the pane", "auto", { label: "Auto" }))))
        .child(this.button(t, "gd-whole", compact ? null : ICON("whole"), this.whole ? "Show changes only (W)" : "Show the whole file (W)", "whole", { label: "Whole file", on: this.whole })));
  }

  turnBar(t) {
    const { note, warn } = turnSaid(this.req.source.turn);
    return v_flex().flex_none().px(8).py(4).gap(4).border_b(1).border_color(t.border)
      .child(h_flex().items_center().gap(8)
        .child(this.button(t, "gd-turn-back", null, "先列出会改动哪些文件，再决定", "turn-back", { label: this.req.source.turn.kind === "back" ? `${verbOf(this.req.source.turn)}…` : "撤回这一轮…" }))
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).child(note)))
      .children(warn.map((text) => div().text_size(11).text_color(t.blocked).child(text)));
  }

  pullBar(t) {
    const p = this.pull, r = this.range, drafts = (this.reviewState?.drafts ?? []).length, open = p?.threads.filter((x) => !x.resolved).length;
    const warn = !p ? null : p.late ? `没有读到最新的评审，下面是上次读到的。${p.late}` : p.head !== r.tip ? "有新的提交，请点“刷新”" : p.unsure ? "上次提交没有收到回应。再点一次“提交评审”会先核对，不会重复发送" : null;
    const read = r?.checkpoint?.tip === r?.tip && r?.checkpoint?.fork === r?.fork;
    return v_flex().flex_none().px(8).py(4).gap(4).border_b(1).border_color(t.border)
      .child(h_flex().flex_wrap().items_center().gap(4)
        .child(this.button(t, "gd-refresh-review", null, "重新读取提交和讨论", "review-refresh", { label: "刷新" }))
        .when(Boolean(p), (e) => e
          .child(this.button(t, "gd-threads", null, "看全部讨论，回复、解决，或交给 Agent（C）", "review", { label: open ? `讨论 (${open} 未解决)` : "讨论" }))
          .child(this.button(t, "gd-submit", null, `把草稿作为一次评审发到 ${this.kindName()}`, "review-send", { label: drafts ? `提交评审 (${drafts} 条草稿)` : "提交评审", on: drafts > 0 }))
          .when(r.since, (x) => x.child(this.button(t, "gd-scope", null, "换看全部改动，或只看上次标记以后的提交", "review-scope", { label: r.incremental ? "看全部" : "只看新提交", on: r.incremental })))
          .when(!read, (x) => x.child(this.button(t, "gd-checkpoint", null, "记住这一版。下次有新提交时，只看新的部分", "checkpoint", { label: "标记看到这里" })))))
      .when(Boolean(p), (e) => e.child(div().text_size(11).text_color(t.dim)
        .child(`${p.headRef} → ${p.baseRef} · ${r.incremental ? "只看新提交 " : ""}${r.from.slice(0, 7)} → ${r.tip.slice(0, 7)}${p.state === "open" ? "" : p.state === "merged" ? " · 已合并" : " · 已关闭"} · ${this.marks.size ? `正在同步 ${this.marks.size} 个已看标记…` : read ? r.notice : "点一行就能评论"}`)))
      .children([warn, !read && r?.notice].filter(Boolean).map((text) => div().text_size(11).text_color(t.blocked).child(text)));
  }

  reviewBar(t) {
    const r = this.range, state = this.reviewState ?? {}, count = (state.notes ?? []).length;
    const marked = r && state.checkpoint?.tip === r.tip && state.checkpoint.fork === r.fork;
    return v_flex().flex_none().px(8).py(4).gap(4).border_b(1).border_color(t.border)
      .child(h_flex().flex_wrap().items_center().gap(4)
        .child(this.button(t, "gd-refresh-review", null, "Read both branch tips again", "review-refresh", { label: "Refresh" }))
        .when(Boolean(r?.since), (e) => e.child(this.button(t, "gd-scope", null, "Switch the comparison range", "review-scope",
          { label: r.incremental ? "Show whole branch" : "Since my last review" })))
        .when(Boolean(r && !marked), (e) =>
          e.child(this.button(t, "gd-checkpoint", null, "Remember the displayed branch tip", "checkpoint", { label: "Mark this revision reviewed" })))
        .when(Boolean(r), (e) => e.child(this.button(t, "gd-notes", null, "Read and copy saved feedback. Click a changed line to add a note.", "review-notes",
          { label: count ? "Notes (" + count + ")" : "Notes" }))))
      .when(Boolean(r), (e) => e.child(div().text_size(11).text_color(t.dim)
        .child((r.incremental ? "Since your review" : "Whole branch") + " · " + r.from.slice(0, 7) + " → " + r.tip.slice(0, 7) + (r.notice ? " · " + r.notice : ""))));
  }

  list(t) {
    const revRef = this.reviewMarks();
    let rows = this._listRowsCache;
    if (this._listRowsGroups !== this.groups || this._listRowsHide !== this.hideViewed || this._listRowsVer !== this.viewedVer || this._listRowsRev !== revRef || !rows) {
      const visibleGroups = review.filterFilesForSidebar(this.groups, (f) => this.isViewed(f), this.hideViewed);
      rows = [];
      const byKey = new Map();
      for (const g of visibleGroups) {
        if (visibleGroups.length > 1 || g.id !== "files") {
          const r = { kind: "hdr", key: `hdr:${g.id}`, label: `${g.label.toUpperCase()} · ${g.files.length}` };
          rows.push(r);
          byKey.set(r.key, r);
        }
        for (let i = 0; i < g.files.length; i++) {
          const f = g.files[i];
          const r = { kind: "file", key: `f:${g.id}:${f.path}`, file: { ...f, group: g.id } };
          rows.push(r);
          byKey.set(r.key, r);
        }
      }
      this._listRowsGroups = this.groups;
      this._listRowsHide = this.hideViewed;
      this._listRowsVer = this.viewedVer;
      this._listRowsRev = revRef;
      this._listRowsCache = rows;
      this._listRowByKey = byKey;
    }
    const noteMap = this._fileNoteCounts, talked = this.pull && this.talkCounts();
    return div().w(LIST).flex_none().h_full().min_h(0).relative().overflow_hidden().border_r(1).border_color(t.border)
      .child(div().absolute().inset_0()
        .child(v_virtual_list("gd-files-vlist", rows.length, FILE_ROW, (i) => rows[i].key, (range) => {
          const out = [];
          for (let i = range.start; i < Math.min(rows.length, range.end); i++) {
            const r = rows[i];
            if (r.kind === "hdr") {
              out.push(div().w_full().h(FILE_ROW).flex_none().px(8).flex().items_center().text_size(11).text_color(t.dim).child(r.label));
            } else {
              const file = r.file;
              const on = this.cur?.path === file.path && this.cur?.group === file.group;
              const viewed = this.isViewed(file);
              const nCount = noteMap?.get(file.path) ?? 0;
              out.push(h_flex().w_full().min_w(0).h(FILE_ROW).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer()
                .when(on, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
                .child(viewed ? svg(CHROME("check")).size(11).flex_none().text_color(t.ansi2) : div().w(11).flex_none())
                .child(div().w(10).flex_none().text_size(11).text_color(markColor(t, file.mark)).child(file.mark))
                .child(div().flex_none().max_w(122).truncate().text_color(viewed ? t.muted : t.foreground).child(base(file.path)))
                .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(parent(file.path)))
                .when(Boolean(talked?.get(file.path)), (e) => e.child(div().flex_none().px(4).rounded(4).bg(t.raised).text_size(10).text_color(t.accent).child(`💬${talked.get(file.path)}`)))
                .when(nCount > 0, (e) => e.child(div().flex_none().px(4).rounded(4).bg(t.raised).text_size(10).text_color(t.accent).child(`${this.pull ? "⚡" : "💬"}${nCount}`)))
                .child(this.counts(t, file)));
            }
          }
          return out;
        }).track_scroll(this.fileScroll).size_full().on_item_click((key, cx) => {
          const r = this._listRowByKey?.get(key);
          if (r?.kind === "file") { this.select(r.file, cx); this.handle.focus(); cx.notify(); }
        }).on_item_secondary_click((key, _event, cx) => {
          const r = this._listRowByKey?.get(key);
          if (r?.kind === "file") { this.toggleViewedFile(r.file, cx, false); cx.notify(); }
        })))
      .child(scrollLane("gd-files-vlist"));
  }

  // How many threads that are not resolved, and drafts, each file has.
  talkCounts() {
    const pull = this.pull, drafts = this.reviewState?.drafts;
    if (this._talkCounts?.pull !== pull || this._talkCounts.drafts !== drafts) {
      const map = review.countNotesByFile([...pull.threads.filter((x) => !x.resolved), ...(drafts ?? [])]);
      for (const f of this.all()) {
        const from = this.inPull(f)?.from;
        if (from && map.has(from)) map.set(f.path, (map.get(f.path) ?? 0) + map.get(from));
      }
      this._talkCounts = { pull, drafts, map };
    }
    return this._talkCounts.map;
  }

  counts(t, file) {
    return h_flex().flex_none().gap(4).items_center().text_size(11)
      .when(Boolean(file.binary), (e) => e.child(div().px(4).rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child("BIN")))
      .when(!file.binary && file.add > 0, (e) => e.child(div().text_color(t.ansi2).child(`+${file.add}`)))
      .when(!file.binary && file.del > 0, (e) => e.child(div().text_color(t.ansi1).child(`−${file.del}`)));
  }

  // The bar over a file's diff: which file, how much changed, and what can be done with it.
  bar(t) {
    const f = this.file(), all = this.all();
    if (!f) return div();
    const at = this.filePos(f), viewed = this.isViewed(f), dir = f.from ? `原名 ${f.from}` : parent(f.path);
    const narrow = this.narrow(), compact = this.width() < 490;
    const roomy = this.width() - (narrow ? 0 : LIST) >= 640; // else the file's name has no place left
    return h_flex().flex_none().h(36).px(12).gap(8).items_center().border_b(1).border_color(t.border).bg(t.surface)
      .child(div().flex_none().text_size(11).text_color(markColor(t, f.mark)).child(f.mark))
      .child(h_flex().id("gd-current-file").flex_1().min_w(0).h(24).gap(6).items_center()
        .when(narrow, (e) => e.px(4).rounded(6).cursor_pointer().hover((x) => x.bg(t.hover))
          .tooltip(`Choose a changed file (F) · ${f.path}`).on_click(() => this.pickFile()))
        .child(div().flex_none().max_w(narrow ? "85%" : "45%").truncate().font_medium().child(base(f.path)))
        .when(!narrow, (e) => e.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(dir)))
        .when(narrow, (e) => e.child(svg(CHROME("chevron-down")).size(10).flex_none().text_color(t.muted))))
      .child(this.counts(t, f))
      .when(all.length > 1, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(`${at + 1} / ${all.length}`)))
      .when(all.length > 1 && !compact, (e) => e
        .child(this.button(t, "gd-prev", CHROME("chevron-left"), "The previous file (K)", "prev"))
        .child(this.button(t, "gd-next", CHROME("chevron-right"), "The next file (J)", "next")))
      .when(f.mark !== "D", (e) => e.child(this.button(t, "gd-edit", ICON("edit"), "Open the file in the editor (O)", "edit")))
      .when(f.mark !== "D" && !this.req?.on, (e) => e.child(this.button(t, "gd-finder", null, isWinPlatform(app()?.platform) ? "在文件资源管理器中显示" : "Reveal in Finder", "reveal-finder", { label: isWinPlatform(app()?.platform) ? "资源管理器" : "Finder" })))
      .when(Boolean(this.doc?.hunks.length), (e) => e.child(this.button(t, "gd-wrap", null,
        this.wrap ? "Turn off line wrapping" : "Wrap long lines to fit the pane", "wrap", { label: "Wrap", on: this.wrap })))
      .when(roomy, (e) => e.child(this.button(t, "gd-search", null, "在这个文件的差异里查找", "find", { label: "查找", on: Boolean(this.finding) })))
      .when(roomy || this.noSpace, (e) => e.child(this.button(t, "gd-space", null,
        this.noSpace ? "显示空白改动（I）。忽略空白时不能按块暂存" : "忽略只改了空白的行（I）", "space", { label: "忽略空白", on: this.noSpace })))
      .child(this.button(t, "gd-viewed", CHROME("check"), viewed ? "Viewed: click to take the mark back (V)" : "Mark as viewed, and go to the next file (V)", "viewed", { label: "Viewed", on: viewed }));
  }

  themeTints(t) {
    if (this._tintTheme === t && this._tints) return this._tints;
    this._tintTheme = t;
    this._tints = {
      addBg: alphaTint(t.ansi2, "40"),
      delBg: alphaTint(t.ansi1, "40"),
      addStrong: alphaTint(t.ansi2, "50"),
      delStrong: alphaTint(t.ansi1, "50"),
      emptySplit: alphaTint(t.raised, "70"),
      found: alphaTint(t.ansi3, "55"),
    };
    return this._tints;
  }

  // The text of one line: lazily styled once per visible row, with pre-baked non-breaking spaces.
  text(doc, line, t, part, ends) {
    if (part > 0 && (!ends || part >= ends.length)) return div();
    const tints = this.themeTints(t);
    const strong = line.kind === "+" ? tints.addStrong : tints.delStrong;
    const styled = review.ensureLineStyle(doc, line, diff, syntax, WORDS);
    const found = this.finding ? findRanges(line.text, this.finding.query) : [];
    const all = found.length ? foundPieces(styled?.pieces ?? [{ text: line.text }], found) : styled?.pieces;
    if (!all) {
      if (!ends && styled?.hardText) return div().flex_none().whitespace_nowrap().child(styled.hardText);
      const start = ends?.[part - 1] ?? 0, end = ends?.[part] ?? line.text.length;
      return div().flex_none().whitespace_nowrap().child(hard(line.text.slice(start, end)) || "\u00a0");
    }
    if (!ends && !found.length) {
      return h_flex().flex_none().children(styled.hardPieces.map((p) => div().flex_none().whitespace_nowrap()
        .when(Boolean(p.tone), (e) => e.text_color(t[toneColor[p.tone]]))
        .when(p.marked, (e) => e.bg(strong).rounded(4)).child(p.hardText)));
    }
    const hit = found.length && this.finding.rows?.[this.finding.hits[this.finding.at]];
    const here = hit && (hit === line || hit.left === line || hit.right === line);
    const start = ends?.[part - 1] ?? 0, end = ends?.[part] ?? line.text.length;
    const pieces = wrap.clipPieces(all, start, end);
    return h_flex().flex_none().children(pieces.map((p) => div().flex_none().whitespace_nowrap()
      .when(Boolean(p.tone), (e) => e.text_color(t[toneColor[p.tone]]))
      .when(p.marked, (e) => e.bg(strong).rounded(4))
      .when(Boolean(p.found), (e) => (here ? e.bg(t.ansi3).text_color(t.background) : e.bg(tints.found)).rounded(4)).child(hard(p.text))));
  }

  gap(doc, row, t) {
    const hide = row.action === "hide", remaining = row.count - row.showing;
    const count = hide ? row.showing : Math.min(remaining, GAP_LINES);
    const words = `${count}${!hide && count < remaining ? ` of ${remaining}` : ""} unchanged line${count === 1 ? "" : "s"}`;
    const reading = !hide && this.gapBusy?.doc === doc && this.gapBusy.hunk === row.hunk;
    return h_flex().w_full().h(ROW).flex_none().px(12).gap(6).items_center().bg(t.surface)
      .font_family(".SystemUIFont").text_size(11).text_color(doc.oldBlob ? t.accent : t.dim)
      .when(Boolean(doc.oldBlob), (e) => e.cursor_pointer())
      .child(div().flex_none().child(hide ? "▴" : "▾"))
      .child(div().min_w(0).truncate().child(doc.oldBlob ? (reading ? "Reading context…" : `${hide ? "Hide" : "Show"} ${words}`) : words));
  }

  hunk(doc, row, t) {
    const action = doc.stage?.patches[row.hunk];
    const busy = this.hunkBusy?.doc === doc && this.hunkBusy.index === row.hunk;
    return h_flex().w_full().h(ROW).flex_none().px(12).gap(8).items_center().bg(t.raised).border_t(1).border_color(t.border)
      .text_size(11).when(Boolean(action && !this.hunkBusy), (e) => e.cursor_pointer())
      .when(Boolean(action), (e) => e.child(div().flex_none().px(8).rounded(4).bg(t.surface).font_family(".SystemUIFont")
        .text_color(busy ? t.muted : t.foreground).child(busy ? "Updating index…" : doc.stage.staged ? "Unstage hunk" : "Stage hunk")))
      .child(div().flex_none().text_color(t.dim).child(`@@ ${row.old} → ${row.next}`))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(hard(row.note || "")));
  }

  talk(row, t) {
    const press = ["head", "foot", "apart", "draft"].includes(row.part);
    return h_flex().w_full().h(ROW).flex_none().pl(12).pr(12).gap(8).items_center().overflow_hidden().bg(t.surface).border_l(3)
      .border_color(row.part === "draft" ? t.blocked : row.resolved ? t.border : t.accent).cursor_pointer()
      .child(div().flex_none().max_w("96%").truncate().whitespace_nowrap().when(press || row.part === "who", (e) => e.text_size(Math.max(11, SIZE - 1)))
        .text_color(row.part === "foot" || row.part === "apart" ? t.accent : row.part === "body" ? t.foreground : t.muted).child(hard(row.say) || "\u00a0"))
      .when(Boolean(row.note), (e) => e.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(row.part === "draft" ? t.blocked : t.dim).child(row.note)));
  }

  tint(kind, t) {
    const tints = this.themeTints(t);
    return kind === "+" ? tints.addBg : kind === "-" ? tints.delBg : null;
  }

  number(n, t) {
    return div().w(NUMBER).flex_none().pr(8).text_right().text_color(t.dim).child(n === undefined || n === null ? "" : String(n));
  }

  hasLineNote(side, n) {
    return Boolean(n != null && this._lineNoteCounts?.get(side + n));
  }

  unifiedRow(doc, row, t, part, ends) {
    if (row.kind === "gap") return this.gap(doc, row, t);
    if (row.kind === "hunk") return this.hunk(doc, row, t);
    if (row.kind === "talk") return this.talk(row, t);
    const bg = this.tint(row.kind, t);
    const noted = !part && ((row.kind === "-" && this.hasLineNote("old", row.old)) || (row.kind === "+" && this.hasLineNote("new", row.next)));
    return h_flex().w_full().h(ROW).flex_none().items_center().when(Boolean(bg), (e) => e.bg(bg))
      .child(this.number(part ? null : row.old, t)).child(this.number(part ? null : row.next, t))
      .child(div().w(SIGN).flex_none().text_color(noted ? t.accent : row.kind === "+" ? t.ansi2 : row.kind === "-" ? t.ansi1 : t.dim)
        .child(noted ? "●" : part || row.kind === " " ? "" : row.kind === "-" ? "−" : "+"))
      .child(this.text(doc, row, t, part, ends));
  }

  splitRow(doc, row, t, part, ends) {
    if (row.kind === "gap") return this.gap(doc, row, t);
    if (row.kind === "hunk") return this.hunk(doc, row, t);
    if (row.kind === "talk") return this.talk(row, t);
    const tints = this.themeTints(t);
    const half = (side, cuts, sideName) => {
      const el = h_flex().flex_1().flex_basis(0).min_w(0).h_full().overflow_hidden().items_center();
      if (!side) return el.bg(tints.emptySplit);
      const bg = this.tint(side.kind, t);
      const noted = !part && (side.kind === "+" || side.kind === "-") && this.hasLineNote(sideName, side.n);
      return el.when(Boolean(bg), (e) => e.bg(bg))
        .child(this.number(part ? null : side.n, t))
        .when(noted, (e) => e.child(div().w(8).flex_none().text_size(10).text_color(t.accent).child("●")))
        .child(this.text(doc, side, t, part, cuts));
    };
    return h_flex().w_full().h(ROW).flex_none().child(half(row.left, ends?.[0], "old")).child(div().w(1).h_full().flex_none().bg(t.border)).child(half(row.right, ends?.[1], "new"));
  }

  // The row at the top of what was drawn last.
  topRow() {
    const { plan, height } = this.drawn, top = Math.floor(this.scroll.offset().y / height);
    return plan ? wrap.logicalRow(plan.starts, top) : top;
  }

  // Keep the logical row at the top when reflow changes its visual index.
  reflow(rows, plan) {
    const drawn = this.drawn;
    const goal = this.scrollGoal;
    if (goal?.doc === this.doc && (!goal.rows || goal.rows === rows)) {
      this.scrollGoal = null;
      this.scroll.scroll_to_item(plan?.starts[goal.index] ?? goal.index, "top");
      return;
    }
    if (drawn?.rows !== rows || drawn.plan === plan) return;
    const index = this.topRow();
    this.scroll.scroll_to_item(plan?.starts[index] ?? index, "top");
  }

  wrapPlan(rows, side, cx) {
    if (!this.wrap || !this.size) return null;
    const room = this.width() - (this.narrow() ? 0 : LIST);
    const code = side ? (room - 1) / 2 - NUMBER : room - NUMBER * 2 - SIGN;
    const columns = Math.max(2, Math.floor((code - 10) / CHAR));
    const matches = (entry) => entry?.rows === rows && entry.columns === columns;
    if (matches(this.wrapReady)) {
      this.wrapJob = null;
      return this.wrapReady.plan;
    }
    if (!matches(this.wrapJob) && !checking()) {
      const doc = this.doc, job = this.wrapJob = { rows, columns };
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        const plan = { starts: [0], ends: [] };
        let since = Date.now();
        for (let i = 0; i < rows.length; i++) {
          wrap.appendRow(plan, rows[i], side, columns);
          if (i % 64 === 63 && Date.now() - since >= 12) {
            await cx.sleep(0);
            if (this.wrapJob !== job) return;
            since = Date.now();
          }
        }
        if (this.wrapJob !== job || this.doc !== doc) return;
        this.wrapReady = { ...job, plan };
        this.wrapJob = null;
        if (this.wrap) this.reflow(rows, plan);
        cx.notify();
      });
    }
    return this.wrapReady?.rows === rows ? this.wrapReady.plan : null;
  }

  table(t, cx) {
    const doc = this.doc, f = this.file();
    this.drawn = null;
    const say = (text) => div().p(16).text_color(t.dim).child(text);
    if (!doc) return say(this.error ?? (!this.req ? "Click a file in the Git panel to see its diff here" : this.cur || !this.loaded ? "Reading…" : "Nothing changed here"));
    if (doc.note) return say(doc.note);
    if (doc.binary) return say("A binary file: there are no lines to compare");
    const side = this.layout() === "split", rows = this.getRows(doc, side);
    if (!rows.length && doc.onlySpace) return say("只改了空白，已忽略");
    if (!rows.length) return say(f?.mark === "R" ? "只改了文件名，内容没有变" : f?.mark === "D" ? "The file was deleted, and it was empty" : "No lines changed (only the file's mode, or it is empty)");
    const plan = this.wrapPlan(rows, side, cx);
    this.drawn = { rows, plan, height: ROW };
    if (this.finding) this.hits(rows);
    const width = side || this.wrap ? 0 : NUMBER * 2 + SIGN + (doc.widest + 2) * CHAR;
    const index = (i) => plan ? wrap.logicalRow(plan.starts, i) : i;
    const count = plan?.starts[rows.length] ?? rows.length;
    const lines = v_virtual_list("gd-rows", count, ROW, (i) => `${index(i)}:${i}`, (range) => {
      const out = [];
      let n = plan ? wrap.logicalRow(plan.starts, range.start) : range.start;
      for (let i = range.start; i < range.end; i++) {
        if (plan) {
          while (n + 1 < rows.length && plan.starts[n + 1] <= i) n++;
        } else {
          n = i;
        }
        const part = plan ? i - plan.starts[n] : 0, ends = plan?.ends[n];
        out.push(side ? this.splitRow(doc, rows[n], t, part, ends) : this.unifiedRow(doc, rows[n], t, part, ends?.[0]));
      }
      return out;
    }).track_scroll(this.scroll).size_full()
      .on_item_click((key, cx) => {
        if (doc !== this.doc) return;
        const row = rows[parseInt(key, 10)];
        if (row?.kind === "gap") this.expand(doc, row, cx);
        else if (row?.kind === "hunk") this.stageHunk(doc, row.hunk, cx);
        else if (row?.kind === "talk") this.pressTalk(row, cx);
        else this.noteLine(row, side, cx);
      });
    return div().size_full().relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(SIZE)
      .child(side || this.wrap ? lines : v_flex().relative().size_full().child(v_flex().id("gd-x").size_full().overflow_x_scroll().child(div().w_full().min_w(width).h_full().child(lines))).child(scrollLane("gd-x", "horizontal")))
      .child(scrollLane("gd-rows"))
      .when(doc.cut, (e) => e.child(div().absolute().bottom(8).right(16).px(8).py(2).rounded(6).bg(t.raised).text_size(11).text_color(t.muted).child(doc.cutBytes ? "Only the first 256 KB are shown" : `Only the first ${diff.MOST} lines are shown`)));
  }

  render(cx) {
    if (this.picker) return this.picker.render(cx);
    if (this.notes) return this.notes.render(cx);
    if (this.turns) return this.turns.render(cx);
    // shared() gives another copy each time: the same one stays until something in it changed.
    const state = this.notesKey ? shared(this.notesKey) : null, text = this.notesKey + JSON.stringify(state);
    if (text !== this.reviewText) { this.reviewText = text; this.notesState = state; this.reviewState = this.reviewKey && state; }
    const rawNotes = this.notesState?.notes ?? null;
    if (this._notesRef !== rawNotes) {
      this._notesRef = rawNotes;
      this._fileNoteCounts = review.countNotesByFile(rawNotes);
      this._lineNotePath = null;
    }
    const curPath = this.cur?.path ?? null;
    if (this._lineNotePath !== curPath || this._lineNoteDoc !== this.doc) {
      this._lineNotePath = curPath;
      this._lineNoteDoc = this.doc;
      this._lineNoteCounts = this.doc && this._fileNoteCounts?.has(curPath) ? review.countNotesByLine(rawNotes, curPath, this.anchors()) : null;
    }
    fit();
    this.title(cx);
    for (const [name, value] of Object.entries(this.pending)) localStorage.setItem(name, value);
    this.pending = {};
    this.requests(cx);
    this.filePicked(cx);
    this.arrived(cx);
    this.readAgain(cx);
    this.talkMoved(cx);
    const t = theme(), table = this.table(t, cx);
    return v_flex().id("git-diff").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_size_change((size, cx) => {
        if (this.size?.width === size.width && this.size?.height === size.height) return;
        this.size = size;
        cx.notify();
      })
      // The mouse's side buttons: back to the file before, forward to the next one.
      .on_mouse_down("back", (_e, cx) => { this.command("prev", cx); cx.notify(); })
      .on_mouse_down("forward", (_e, cx) => { this.command("next", cx); cx.notify(); })
      .on_key_down((e, cx) => {
        const m = e.modifiers ?? {};
        if (m.control || m.alt || m.platform) return;
        const typing = this.finding && !this.handle.is_focused(); // into the find bar
        if (this.finding && (e.key === "escape" || (e.key === "n" && !typing))) {
          if (e.key === "escape") this.closeFind(); else this.findNext(m.shift ? -1 : 1);
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if (typing) return;
        const name = { j: "next", down: "next", k: "prev", up: "prev", v: "viewed", s: "mode", w: "whole", i: "space", o: "edit", f: "files", ...(this.pull && { c: "review" }) }[e.key];
        if (!name) return;
        this.command(name, cx);
        cx.stop_propagation();
        cx.notify();
      })
      .child(this.head(t))
      .when(Boolean(this.req?.source.turn), (e) => e.child(this.turnBar(t)))
      .when(Boolean(this.reviewKey), (e) => e.child(this.req.source.kind === "pr" ? this.pullBar(t) : this.reviewBar(t)))
      .child(h_flex().flex_1().min_h(0).items_stretch()
        .when(!this.narrow() && this.groups.length > 0, (e) => e.child(this.list(t)))
        .child(v_flex().flex_1().min_w(0).min_h(0)
          .child(this.bar(t))
          .when(Boolean(this.finding), (e) => e.child(this.findBar(t)))
          .child(div().flex_1().min_h(0).relative()
            .child(table)
            .when(Boolean(this.actionError), (e) => e.child(h_flex().id("gd-error-toast").absolute().bottom(12).left(12).right(12).px(12).py(6).gap(8).items_center().rounded(8).bg(t.popover).border_1().border_color(t.ansi1).shadow_md()
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
              .child(div().flex_1().min_w(0).text_size(11).text_color(t.ansi1).child(this.actionError))
              .child(div().id("gd-dismiss-error").px(4).cursor_pointer().text_color(t.muted).tooltip("Dismiss")
                .on_click((_e, cx) => { cx.stop_propagation(); this.actionError = null; cx.notify(); }).child("×")))))));
  }
}
