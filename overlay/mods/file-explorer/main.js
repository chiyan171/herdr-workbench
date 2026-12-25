// A lazy file browser for the focused pane's folder. A click on a file opens it in the tab's
// editor, a pane beside the terminals (the `file-editor` mod). The file that editor shows is
// highlighted, or the closed folder it is in.
// Each entry has its file type's icon; what its repository ignores is faded, and a folder with
// changes inside has a dot. Right-click an entry for its diff or external apps, to rename it,
// duplicate it, move it to the Trash or make a new file or folder by it (menu.js). Right-click
// the header or the room under the list for the project and the folder shown.
// Drag an entry onto a folder, or under the list for the top folder, to move it, or onto a
// terminal to paste its path there: its name follows the pointer (Herdr's own file drag).
// Files dropped from Finder, pasted from the clipboard or picked (the menu's "Add Files…") are
// copied in.
// The header's lens, and a folder's "Find in Folder…", go to the Search panel (`project-search`).
// The key command `file-explorer.undo` takes back the last move, rename or Trash.
// Modified from Herdr's `files` mod (version 0.1.16, Apache-2.0): see NOTICE at the repository root.
import { createHash } from "crypto";
import { mkdir, readFile, writeFile } from "fs/promises";
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { appHome, spaces, panes, focused, exec, home, machines, watchFolder, pickFiles, theme, settings, window, props, layout, openOverlay, notify, nextCommand, keys, checking, run, shared, setShared } from "herdr";
import Menu, { any } from "./menu.js";
import Naming from "./naming.js";
import Confirm from "./confirm.js";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";
import { fileIcon, folderIcon } from "./icons.js";
import * as ops from "./ops.js";
import * as docs from "./docs.js";
import {
  batchGitStatusRemote, batchListDirsRemote, batchPrefetchChildren, batchSyncRemote,
  computeRemoteBackoffMs, decideRemoteTreeSync, downloadRemoteAndOpenLocal, hostTint,
  isStaleInFlight, parentDir, PREFETCH_SKIP_DIRS, pruneStaleInFlightMap, raceWithSleep,
  REMOTE_ENTRY_TTL_MS, REMOTE_EXEC_TIMEOUT_MS, REMOTE_FRESH_TTL_MS,
  REMOTE_POLL_INTERVAL_MS, REMOTE_SYNC_DEADLINE_MS, resolveSpaceLocationForFiles,
} from "./remote-batch.js";
const tint = (c, aa) => { const s = String(c ?? ""); return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s; };
import { formatShortcut } from "./shortcut.js";
import { daemonBaseUrl, findNodeBin as resolveNodeBin, isWinPlatform, openExternalTarget, pathBase } from "./platform-runtime.js";
import { scrollLane } from "./scroll-lane.js";

const MOD = "file-explorer";
const DOC_ROW_H = 38;
const DOC_KEYS = { mode: "file-explorer.viewMode", sort: "file-explorer.docSort", favs: "file-explorer.docFavs", recent: "file-explorer.docRecent" };
const readStore = (k, fb) => { try { const v = localStorage.getItem(k); return v === null ? fb : JSON.parse(v); } catch { return fb; } };
const writeStore = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const docsCache = globalThis[Symbol.for("file-explorer.docsCache.v2")] instanceof Map
  ? globalThis[Symbol.for("file-explorer.docsCache.v2")]
  : (globalThis[Symbol.for("file-explorer.docsCache.v2")] = new Map());
const treeCache = globalThis[Symbol.for("file-explorer.treeCache.v1")] instanceof Map
  ? globalThis[Symbol.for("file-explorer.treeCache.v1")]
  : (globalThis[Symbol.for("file-explorer.treeCache.v1")] = new Map());
const treeSyncInFlight = globalThis[Symbol.for("file-explorer.treeSyncInFlight.v1")] instanceof Map
  ? globalThis[Symbol.for("file-explorer.treeSyncInFlight.v1")]
  : (globalThis[Symbol.for("file-explorer.treeSyncInFlight.v1")] = new Map());
const remoteHealth = globalThis[Symbol.for("file-explorer.remoteHealth.v1")] instanceof Map
  ? globalThis[Symbol.for("file-explorer.remoteHealth.v1")]
  : (globalThis[Symbol.for("file-explorer.remoteHealth.v1")] = new Map());
const remoteHomeCache = globalThis[Symbol.for("file-explorer.remoteHomes.v1")] instanceof Map
  ? globalThis[Symbol.for("file-explorer.remoteHomes.v1")]
  : (globalThis[Symbol.for("file-explorer.remoteHomes.v1")] = new Map());
// Hot-reload sanitizer: clear any QuickJS Promises stranded by `herdr-app reload` so UI never sticks on 同步中 / 正在刷新.
treeSyncInFlight.clear();
for (const entry of docsCache.values()) {
  if (entry && typeof entry === "object") entry.inFlight = null;
}
const lruSet = (map, k, v, max = 40) => { map.delete(k); map.set(k, v); if (map.size > max) map.delete(map.keys().next().value); };
const DOC_SCAN_DEADLINE_MS = 16000;
const isRemoteMachineOnline = (on) => {
  if (!on) return true;
  const mInfo = (machines() ?? []).find((m) => m?.name === on);
  return !mInfo || mInfo.layout === "ready";
};
const recordRemoteSuccess = (on) => {
  if (!on) return;
  remoteHealth.set(on, { failures: 0, backoffUntil: 0, lastError: null, lastOkAt: Date.now() });
};
const recordRemoteFailure = (on, err) => {
  if (!on) return 0;
  const prev = remoteHealth.get(on) ?? { failures: 0, backoffUntil: 0, lastError: null, lastOkAt: 0 };
  const failures = (prev.failures || 0) + 1;
  const delay = computeRemoteBackoffMs(failures);
  const backoffUntil = Date.now() + delay;
  remoteHealth.set(on, { failures, backoffUntil, lastError: String(err?.message ?? err), lastOkAt: prev.lastOkAt });
  return backoffUntil;
};
const serializeGit = (git) => ({
  checkout: git?.checkout ?? null,
  marks: git?.marks ?? {},
  changed: git?.changed ?? {},
  ignored: git?.ignored instanceof Set ? [...git.ignored].slice(0, 1000) : [],
  rootMark: git?.rootMark ?? null,
});
const hydrateGit = (raw) => {
  if (!raw || typeof raw !== "object") return EMPTY_GIT;
  return {
    checkout: raw.checkout ?? null,
    marks: raw.marks && typeof raw.marks === "object" ? raw.marks : {},
    changed: raw.changed && typeof raw.changed === "object" ? raw.changed : {},
    ignored: new Set(Array.isArray(raw.ignored) ? raw.ignored : []),
    rootMark: raw.rootMark ?? undefined,
  };
};
const docCachePath = (pk) => `${appHome()}/data/file-explorer/docs-cache/${createHash("sha256").update(pk).digest("hex").slice(0, 16)}.json`;
const treeCachePath = (tk) => `${appHome()}/data/file-explorer/tree-cache/${createHash("sha256").update(tk).digest("hex").slice(0, 16)}.json`;
const findNodeBin = () => resolveNodeBin({ exec, home: home(), appHome: appHome(), platform: window()?.platform });
// The mod that shows a file, one pane a tab, and what it reads in shared state (its header).
const EDITOR = "file-editor";
const DOCVIEW = "docview";
// The Search panel, which its own command shows.
const SEARCH = "project-search";
const CLEAR = "#00000000";
// How far the pointer goes from where it was pressed before the press is a drag, in window
// pixels: where Herdr's own drag begins too.
const DRAG_FROM = 2;
// The header's height with its border: under it, the pointer is over the list. Bare (in the
// sheet, as Herdr 0.1.19 draws its own Files there) it is 32 and has no border.
const HEAD = 43, BARE_HEAD = 32;
// The 进入 pill on the selected folder row: its width, and how far from the tree's right edge a
// press counts as on it (the tree's border and padding, the row's own, the pill; panel pixels).
const ENTER_W = 42, ENTER_HIT = 62;
// How long the last change can be taken back. The key for it works wherever the keyboard is,
// so one pressed by habit, long after, must find nothing.
const UNDO_FOR = 5 * 60000;

// Whether this mod's block in the layout is inside the `sheet`, where Herdr 0.1.19 draws its own
// Files bare (`props: { bare: true }`). This one takes no new props: views with the same props
// share `localStorage`. One walk of the layout a draw, and only from `render()`.
function findLayoutNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findLayoutNode(child, id);
    if (found) return found;
  }
  return null;
}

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

// What a folder shows for the changes inside it: the one kind they all are, a conflict if there
// is one, else "M".
const mix = (a, b) => (!a || a === b ? b : a === "U" || b === "U" ? "U" : "M");
const markColor = (t, mark) => (mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked);

// What went wrong, as a toast's title.
function failed(r) {
  if (r.op === "clip") return "Couldn't copy it to the clipboard";
  if (r.op === "trash") return "Couldn't move it to the Trash";
  if (r.op === "copy") return "Couldn't duplicate it";
  if (r.op === "make") return `Couldn't create the ${r.dir ? "folder" : "file"}`;
  if (r.op === "restore") return "Couldn't put it back";
  if (r.op === "download") return "Couldn't download it";
  if (r.op === "open-local") return "Couldn't open it locally";
  if (r.op === "upload") return "Couldn't upload it";
  const what = ops.parent(r.from) === ops.parent(r.to) ? "rename" : "move";
  return r.undo ? `Couldn't undo the ${what}` : `Couldn't ${what} it`;
}

// The request that takes `r` back, once it has been done (`done`: what ops.perform said), or null.
function reverse(r, done) {
  if (r.undo) return null;
  if (r.op === "move") return { op: "move", root: r.root, on: r.on, from: r.to, to: r.from, undo: true };
  if (r.op === "trash" && done.trashed) return { op: "restore", root: r.root, on: r.on, trashed: done.trashed, to: r.from, undo: true };
  return null;
}

// The key bound to an action, when there is one, as Herdr's own labels write it
// ("cmd-z": "⌘Z" on a Mac, "Super Z" elsewhere).
function keyOf(action) {
  const bound = keys().find(k => k.action === action && !k.keys.includes(" "));
  return bound ? formatShortcut(bound.keys, window()?.platform === "macos") : null;
}
// The key bound to undo: said after a drop.
const undoKey = () => keyOf(`${MOD}.undo`);

// A mod pane (the editor) is in no folder: while one has the focus, the panel goes on showing
// the folder of the terminal that had it before, in that tab. With nothing held (a reload of
// the mod empties `held`, and a tab can come back with its mod pane focused) it is the tab's
// first terminal's, else the space's first terminal's. The space's `folder` is the last
// resort: it is where the space was made, often another project.
const held = new Map(), lastSpaceLoc = new Map();
function location(spaceDirOverrides = null) {
  return resolveSpaceLocationForFiles({
    space: spaces().find(s => s.active) ?? null,
    focused: focused(),
    allPanes: panes(),
    heldByTab: held,
    lastSpaceLoc,
    spaceDirOverrides,
  });
}
const PER_FOLDER = 500, TOTAL = 5000;

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const script = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
      & { param($p)
        @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object {
          $dir = $_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))
          @{ name=$_.Name; dir=$dir; gitMarker=($dir -and (Test-Path -LiteralPath (Join-Path $_.FullName '.git'))) }
        }) | ConvertTo-Json -Compress
      } '${path.replace(/['‘’‚‛]/g, "$&$&")}'`;
    const r = await exec("powershell", ["-NoProfile", "-Command", script], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    let result = [];
    try { result = JSON.parse(r.stdout || "[]"); } catch { result = []; }
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = `n=0
    for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do
      [ -e "$p" ] || [ -L "$p" ] || continue
      name=\${p##*/}
      [ "$name" = .git ] && continue
      kind=f
      if [ -d "$p" ]; then
        kind=d
        if [ -d "$p/.git" ] || [ -f "$p/.git" ]; then kind=g; fi
      fi
      printf "%s\\0%s\\0" "$kind" "$name"
      n=$((n+1)); [ "$n" -gt 500 ] && break
    done
    test -d "$1"`;
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] !== "f", gitMarker: fields[i] === "g" });
  return out;
}

async function gitRoot(cwd, on, atRoot = false) {
  const args = ["rev-parse", "--show-toplevel"];
  if (atRoot) args.push("--show-prefix");
  const r = await exec("git", args, { cwd, on }).catch(() => null);
  if (r?.code !== 0) return null;
  // Check for an empty prefix: a directory with a stray .git can resolve to its parent repo.
  const end = atRoot ? /\r?\n\r?\n$/ : /\r?\n$/;
  return end.test(r.stdout) ? r.stdout.replace(end, "") : null;
}

// One git scan of a repository at a time, shared by every copy of this panel (as Herdr's own
// Files and Changes share theirs, from 0.1.18). A scan that took long is reused for longer: a
// folder watch waits until `watchAt`, a poll until `pollAt`. While the window isn't active none
// starts, unless `allowInactive`.
// The key is this mod's own: its scan lists what git ignores too (`--ignored=matching`), which
// Herdr's (`herdr.repoStatus.v2`) doesn't. Made once, and found again after a reload.
const scans = globalThis[Symbol.for("file-explorer.repoStatus.v1")] ??= new Map();
for (const [k, s] of [...scans.entries()]) {
  if (!s?.pollAt) scans.delete(k);
}

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would see it.
          // An ignored folder is listed alone ("!! node_modules/"), not file by file.
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function gitMarks(status, root, checkout = root) {
  const marks = {}, changed = {}, ignored = new Set();
  let marked = 0, rootMark;
  const raw = typeof status === "string" ? status : (status?.code === 0 ? String(status.stdout ?? "") : "");
  if (raw && root) {
    const entries = raw.split("\0").filter(Boolean);
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      let xy = "", relative = "";
      // Support BOTH `--porcelain=v2 -z` (remote-batch) and `--porcelain=v1 -z` (local)
      if (entry.startsWith("1 ") || entry.startsWith("2 ") || entry.startsWith("u ")) {
        const parts = entry.split(" ");
        xy = (parts[1] ?? "..").replace(/\./g, " ");
        const pathIdx = entry.startsWith("2 ") ? 9 : entry.startsWith("u ") ? 10 : 8;
        relative = parts.slice(pathIdx).join(" ");
        if (entry.startsWith("2 ") && i + 1 < entries.length) i++; // skip origPath field in v2 rename
      } else if (entry.startsWith("? ")) {
        xy = "??";
        relative = entry.slice(2);
      } else if (entry.startsWith("! ")) {
        xy = "!!";
        relative = entry.slice(2);
      } else if (entry.length > 3 && entry[2] === " ") {
        xy = entry.slice(0, 2);
        relative = entry.slice(3);
      } else {
        continue;
      }
      if (!relative) continue;
      const path = ops.under(root, relative);
      if (xy === "!!") { if (ignored.size < TOTAL) ignored.add(path.replace(/\/$/, "")); }
      else if (marked++ < TOTAL) {
        const mark = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
        marks[path] = { mark, path: relative, group: xy[1] === " " ? "staged" : "unstaged" };
        rootMark = mix(rootMark, mark);
        for (let dir = ops.parent(path); dir.length > root.length; dir = ops.parent(dir)) changed[dir] = mix(changed[dir], mark);
      }
    }
  }
  return { checkout, marks, changed, ignored, rootMark };
}

const EMPTY_GIT = gitMarks(null);

export default class Files extends View {
  init(_props, cx) {
    // Opened by itself as a popup or a dialog: the menu, the name prompt, the Trash question.
    const p = props();
    const Other = p?.menu ? Menu : p?.naming ? Naming : p?.confirm ? Confirm : null;
    if (Other) {
      this.overlay = p?.overlay ?? null;
      if (!checking() && this.overlay) enterOverlay(this.overlay, shared, setShared);
      this.other = new Other();
      this.other.init(cx);
      return;
    }
    this.handle = cx.focus_handle();
    this.treeScroll = VirtualListScrollHandle.new();
    this.treePlanCache = null;
    this.treeRev = 0;
    this.pendingReveal = null;
    this.revealing = false;
    const savedMode = (() => { try { return localStorage.getItem(DOC_KEYS.mode); } catch { return null; } })();
    const savedSort = readStore(DOC_KEYS.sort, null);
    this.doc = {
      mode: savedMode === "docs" || savedMode === '"docs"' ? "docs" : "tree",
      cat: "all", query: "", rawQuery: "", qTurn: 0, focused: false,
      sortBy: savedSort?.by === "name" || savedSort?.by === "size" ? savedSort.by : "mtime",
      sortDir: savedSort?.dir === "asc" ? "asc" : "desc",
      collapsed: new Set(), index: docs.EMPTY_INDEX, syncing: false, error: null,
      rev: 0, countsKey: null, countsMemo: null, memoKey: null, memoView: null,
      favs: readStore(DOC_KEYS.favs, {}), recents: readStore(DOC_KEYS.recent, {}),
      input: InputState.new({ placeholder: "筛选文档名或路径…" }),
      scroll: VirtualListScrollHandle.new(),
    };
    this.doc.input.on("change", (_e, cx) => {
      const val = this.doc.input.value();
      this.doc.rawQuery = val;
      const qTurn = ++this.doc.qTurn;
      if (this.doc.index.items.length <= 500) {
        this.doc.query = val; this.doc.scroll.scroll_to_item(0); cx.notify();
      } else {
        cx.notify();
        cx.timer.after(60, cx => {
          if (this.doc.qTurn !== qTurn) return;
          this.doc.query = this.doc.rawQuery; this.doc.scroll.scroll_to_item(0); cx.notify();
        });
      }
    });
    this.doc.input.on("submit", () => {
      const { plan } = this.getDocView();
      for (let i = 0; i < plan.codes.length; i++) if (plan.codes[i] >= 0) { this.open(this.doc.index.items[plan.codes[i]][0]); break; }
    });
    this.doc.input.on("focus", (_e, cx) => { this.doc.focused = true; cx.notify(); });
    this.doc.input.on("blur", (_e, cx) => { this.doc.focused = false; cx.notify(); });
    this.spacePathOverrides = {};
    this.remotePathInput = InputState.new({ placeholder: "输入目录路径后回车跳转…" });
    this.remotePathInput.on("submit", (_e, cx) => {
      const nextDir = this.remotePathInput.value().trim();
      const spId = this.context?.space;
      if (!nextDir || !spId) return;
      this.setSpaceDir(spId, nextDir, cx);
    });
    this.tree = [];
    this.cursor = null;
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set();
    this.entryTimes = new Map(); this.fingerprints = new Map(); this.prefetching = new Set();
    this.pendingTimes = new Map();
    this.loadingStartedAt = 0;
    this.gitFingerprint = ""; this.gitSynced = false;
    this._lastMachineOnline = null;
    this._diskPersistAt = 0;
    this.git = EMPTY_GIT;
    this.nestedGit = new Map(); // status for expanded checkouts, by their tree path
    this.inIgnored = false; // the folder shown is itself inside an ignored one
    this.top = null; // the repo's top folder, null outside a repo
    // The entry pressed: { path, name, dir, x, y } (where, in the window). Once the pointer has
    // left that spot it is `moving`; `out`: the pointer is outside the panel now (follow()).
    this.drag = null;
    this.over = null; // where it would land: { dir } (a folder's path, "" for the top), null: nowhere
    this.last = null; // the request that takes back the last move, rename or Trash, or null
    this.wideDock = props()?.wideDock === true;
    this.lastAt = 0; // when it was done
    this.turn = 0; // counts the changes begun, so that one ending late doesn't speak for the last
    if (!this.wideDock || !findLayoutNode(layout(), "wide-files-panel")?.hidden) this.refresh(cx);
    // Background work: not in a check, which would leave the timer and the loop stranded.
    if (checking()) return;
    this._pollTimer = cx.timer.every(500, cx => {
      if (window()?.visible === false) return;
      if (this.wideDock && findLayoutNode(layout(), "wide-files-panel")?.hidden) return;
      const now = Date.now();
      // Self-heal stranded in-flight remote promises so loading / pending / docs syncing can never deadlock.
      pruneStaleInFlightMap(treeSyncInFlight, now);
      if (this.loading && this.loadingStartedAt > 0 && (now - this.loadingStartedAt) > REMOTE_SYNC_DEADLINE_MS + 4000) {
        this.loading = false;
        this.loadingStartedAt = 0;
        if (this.on) recordRemoteFailure(this.on, "Remote refresh timed out");
        if (!this.entries.size) this.error = "远端同步超时，请点击刷新重试";
        this.finishRefreshNote(cx);
        cx.notify();
      }
      if (this.pendingTimes?.size) {
        for (const [p, t0] of [...this.pendingTimes.entries()]) {
          if (now - t0 > REMOTE_EXEC_TIMEOUT_MS + 4000) {
            this.pending.delete(p);
            this.pendingTimes.delete(p);
          }
        }
      }
      if (this.doc?.syncing && this.root) {
        const dEntry = docsCache.get(this.docProjKey());
        if (!dEntry?.inFlight || isStaleInFlight(dEntry.inFlight, now, DOC_SCAN_DEADLINE_MS + 2000)) {
          if (dEntry) dEntry.inFlight = null;
          this.doc.syncing = false;
          if (this.doc.mode === "docs") cx.notify();
        }
      }
      if (this.on) {
        const online = isRemoteMachineOnline(this.on);
        if (this._lastMachineOnline === false && online) {
          remoteHealth.delete(this.on);
          if (this.context) this.context.catchUp = true;
        }
        this._lastMachineOnline = online;
      } else {
        this._lastMachineOnline = null;
      }
      this.refreshIfDue(cx);
    });
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        try {
          if (command === "undo") this.undo(cx);
          if (command === "focus") { this.handle.focus(); cx.notify(); }
          if (command === "reveal") this.reveal(cx);
        } catch {}
      }
    });
  }

  close() {
    this._pollTimer?.cancel?.();
    if (!checking() && this.overlay) leaveOverlay(this.overlay, shared, setShared);
    if (this.other) { this.other.close?.(); return; }
    this.context?.watch?.pending?.cancel?.();
    this.doc.input?.release?.();
    this.doc.scroll?.release?.();
    this.treeScroll?.release?.();
    this.remotePathInput?.release?.();
  }

  docProjKey(root = this.root, on = this.on) { return `${on ?? ""}\n${root ?? ""}`; }
  docFavList(pk = this.docProjKey()) { return this.doc.favs[pk] ?? []; }
  docFavSet(pk = this.docProjKey()) { return new Set(this.docFavList(pk)); }
  docRecentList(pk = this.docProjKey()) { return this.doc.recents[pk] ?? []; }
  isDocFav(path) { return Boolean(path && this.docFavList().includes(path)); }

  toggleDocFav(path, root = this.root, on = this.on) {
    const pk = this.docProjKey(root, on);
    this.doc.favs = docs.trimProjectStore({ ...this.doc.favs, [pk]: docs.toggleFav(this.docFavList(pk), path) });
    writeStore(DOC_KEYS.favs, this.doc.favs);
    this.doc.rev++;
  }

  touchDocRecent(path) {
    if (!this.root || !docs.docCategory(path)) return;
    const pk = this.docProjKey();
    this.doc.recents = docs.trimProjectStore({ ...this.doc.recents, [pk]: docs.recordRecent(this.docRecentList(pk), path) });
    writeStore(DOC_KEYS.recent, this.doc.recents);
    this.doc.rev++;
  }

  syncDocPaths(op, from, to) {
    const pk = this.docProjKey();
    const nextFav = op === "move" ? docs.remapFavs(this.docFavList(pk), from, to) : docs.pruneFavs(this.docFavList(pk), from);
    const nextRec = op === "move" ? docs.remapRecents(this.docRecentList(pk), from, to) : docs.pruneRecents(this.docRecentList(pk), from);
    this.doc.favs = docs.trimProjectStore({ ...this.doc.favs, [pk]: nextFav });
    this.doc.recents = docs.trimProjectStore({ ...this.doc.recents, [pk]: nextRec });
    writeStore(DOC_KEYS.favs, this.doc.favs);
    writeStore(DOC_KEYS.recent, this.doc.recents);
    this.doc.rev++;
  }

  setViewMode(mode, cx) {
    if (mode !== "tree" && mode !== "docs") return;
    if (this.doc.mode === mode) return;
    this.doc.mode = mode;
    try { localStorage.setItem(DOC_KEYS.mode, mode); } catch {}
    if (mode === "docs") {
      const entry = this.root ? docsCache.get(this.docProjKey()) : null;
      if (entry?.index?.items?.length && this.doc.index !== entry.index) { this.doc.index = entry.index; this.doc.rev++; }
      this.ensureDocs(cx, { force: false, dirty: false });
    }
    cx.notify();
  }

  setDocSort(by, cx) {
    this.doc.sortDir = this.doc.sortBy === by ? (this.doc.sortDir === "desc" ? "asc" : "desc") : (by === "name" ? "asc" : "desc");
    this.doc.sortBy = by;
    writeStore(DOC_KEYS.sort, { by: this.doc.sortBy, dir: this.doc.sortDir });
    this.doc.scroll.scroll_to_item(0);
    cx.notify();
  }

  getDocView() {
    const d = this.doc, pk = this.docProjKey();
    const key = `${d.rev}\0${d.cat}\0${d.query}\0${d.sortBy}\0${d.sortDir}\0${pk}`;
    d.planLru ??= new Map();
    if (d.planLruRev !== d.rev) { d.planLru.clear(); d.planLruRev = d.rev; }
    const hit = d.planLru.get(key);
    if (hit) { d.planLru.delete(key); d.planLru.set(key, hit); return hit; }
    const cKey = `${d.rev}\0${pk}`;
    if (d.countsKey !== cKey || !d.countsMemo) {
      const favList = this.docFavList(pk), recentList = this.docRecentList(pk);
      const counts = docs.computeViewCounts(d.index, { favList, recentList });
      d.countsKey = cKey;
      d.countsMemo = { counts, favList, favSet: new Set(favList), recentList };
    }
    const { counts, favList, favSet, recentList } = d.countsMemo;
    const plan = docs.buildDocRowPlan(d.index, {
      category: d.cat, query: d.query, sortBy: d.sortBy, sortDir: d.sortDir,
      collapsed: d.collapsed, favList, recentList,
    });
    const view = { counts, plan, favSet, recentList };
    d.planLru.set(key, view);
    if (d.planLru.size > 12) d.planLru.delete(d.planLru.keys().next().value);
    d.memoKey = key;
    d.memoView = view;
    return view;
  }

  async prewarmDocview(cx, cwd, items = [], on = null) {
  if (this._prewarmBusy) return;
  this._prewarmBusy = true;
  try {
  // Always ensure docview-daemon + herdr-docrender is warm and published in shared("docview.daemon")
  // so first PDF/Word/PPT/Excel click has 0ms daemon discovery/boot delay.
  const fast = [];
  if (cwd && Array.isArray(items)) {
    for (let i = 0; i < items.length && fast.length < 18; i++) {
      const [rel, ci, , sz] = items[i];
      if (!(sz > 0 && sz <= 15 * 1024 * 1024)) continue;
      if (ci === 2 || ci === 4) fast.push(on ? { path: ops.under(cwd, rel), on } : ops.under(cwd, rel));
    }
  }
  const paths = fast;
  const sf = `${appHome()}/data/docview/daemon.json`, root = `${appHome()}/data/docview`;
  const fetchWithTimeout = (u, init = {}, ms = 2000) => {
    const clean = {};
    if (init?.method) clean.method = String(init.method);
    if (init?.headers && typeof init.headers === "object") {
      const h = {};
      for (const [k, v] of Object.entries(init.headers)) if (v !== undefined && v !== null) h[String(k)] = String(v);
      clean.headers = h;
    }
    if (init?.body !== undefined) clean.body = init.body;
    const req = fetch(u, clean);
    if (!cx?.sleep || !(ms > 0)) return req;
    req.catch(() => {});
    return Promise.race([req, cx.sleep(ms).then(() => { throw new Error(`fetch timeout (${ms}ms)`); })]);
  };
  const readLive = async () => {
    try {
      const st = JSON.parse(await readFile(sf, "utf8"));
      if (st?.v !== 1 || !st.port || !st.token) return null;
      const r = await fetchWithTimeout(`${daemonBaseUrl(st)}/health`, { headers: { "x-docview-token": st.token } }, 1500);
      return r.ok ? st : null;
    } catch { return null; }
  };
  let st = await readLive();
  if (!st) {
    const node = await findNodeBin();
    if (!node) return;
    if (isWinPlatform(window()?.platform)) {
      await exec(node, [`${appHome()}/mods/docview/docview-daemon.mjs`, sf, root, "--detach"], { timeout: 4000 }).catch(() => {});
    } else {
      await exec("sh", ["-c", 'mkdir -p "$4" && LOCK="$4/boot.lock"; if ! mkdir "$LOCK" 2>/dev/null; then [ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ] && rmdir "$LOCK" 2>/dev/null && mkdir "$LOCK" 2>/dev/null || exit 0; fi; trap \'rmdir "$LOCK" 2>/dev/null || true\' EXIT; nohup "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 & sleep 0.2', "boot-docview", node, `${appHome()}/mods/docview/docview-daemon.mjs`, sf, root], { timeout: 4000 }).catch(() => {});
    }
    for (let i = 0; i < 40 && !st; i++) { await cx.sleep(25); st = await readLive(); }
  }
  if (st?.port && st?.token) {
    try { setShared("docview.daemon", { port: st.port, host: st.host, token: st.token }); } catch {}
  }
  if (!st) return;
  if (paths.length) {
    await fetchWithTimeout(`${daemonBaseUrl(st)}/prewarm`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-docview-token": st.token },
      body: JSON.stringify({ paths }),
    }, 5000).catch(() => {});
  }
  if (cwd && Array.isArray(items) && items.length) {
    cx.spawn(async (cx2) => {
      await cx2.sleep(1500);
      await this.prewarmOfficeDocs(cx2, cwd, items, on).catch(() => {});
    });
  }
  } finally {
    this._prewarmBusy = false;
  }
}

  async prewarmOfficeDocs(cx, cwd, items = [], on = null) {
    if (!cwd || !Array.isArray(items) || !items.length || this._officePrewarmBusy) return;
    this._officePrewarmBusy = true;
    try {
      const sf = `${appHome()}/data/docview/daemon.json`;
      let st = null;
      try { st = JSON.parse(await readFile(sf, "utf8")); } catch { return; }
      if (st?.v !== 1 || !st.port || !st.token) return;
      const pollHealth = async () => {
        const req = fetch(`${daemonBaseUrl(st)}/health`, { headers: { "x-docview-token": st.token } });
        req.catch(() => {});
        const hr = cx?.sleep
          ? await Promise.race([req, cx.sleep(1500).then(() => null)]).catch(() => null)
          : await req.catch(() => null);
        return hr?.ok ? await hr.json().catch(() => null) : null;
      };
      let health = await pollHealth();
      for (let i = 0; i < 5 && health?.lok && !health.lokReady && cx?.sleep; i++) {
        await cx.sleep(500 * (i + 1));
        if (cwd !== this.root || on !== this.on) return;
        health = await pollHealth();
      }
      // Only background-prewarm Office decks when persistent in-memory LibreOfficeKit worker is live
      // (zero soffice subprocess storms; ~1s/deck in background -> 1-2ms instant click-to-slide!).
      if (!health?.lokReady) return;
      const maxBytes = on ? 5 * 1024 * 1024 : 15 * 1024 * 1024;
      const maxTotal = on ? 3 : 8;
      const decks = [], others = [];
      for (let i = 0; i < items.length && (decks.length + others.length) < maxTotal + 2; i++) {
        const [rel, ci, , sz] = items[i];
        if (ci !== 1 || !(sz > 0 && sz <= maxBytes)) continue;
        const abs = ops.under(cwd, rel);
        const entry = on ? { path: abs, on } : abs;
        if (/\.(pptx|pptm|ppsx|ppt|odp)$/i.test(rel)) {
          if (decks.length < maxTotal) decks.push(entry);
        } else if (others.length < Math.min(4, maxTotal)) {
          others.push(entry);
        }
      }
      const queued = [...decks, ...others].slice(0, maxTotal);
      if (!queued.length) return;
      await fetch(`${daemonBaseUrl(st)}/prewarm`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-docview-token": st.token },
        body: JSON.stringify({ paths: queued }),
      }).catch(() => {});
    } finally {
      this._officePrewarmBusy = false;
    }
  }

  // Proactively preload top 2 recent local HTML files into herdr-webview GPU slots (1-2ms click-to-paint!)
  // and top 3 remote SSH HTML files into html-daemon's compressed cache.
  async preloadHtmlDocs(cx, cwd, items = [], on = null) {
    if (!cwd || !Array.isArray(items) || !items.length || this._htmlPreloadBusy) return;
    this._htmlPreloadBusy = true;
    try {
      const maxCount = on ? 3 : 2;
      const maxBytes = on ? 4 * 1024 * 1024 : 10 * 1024 * 1024;
      const picked = [];
      for (let i = 0; i < items.length && picked.length < maxCount; i++) {
        const [rel, ci, , sz] = items[i];
        if (ci !== 3 || !(sz > 0 && sz <= maxBytes)) continue;
        picked.push(ops.under(cwd, rel));
      }
      if (!picked.length) return;
      if (!on) {
        if ((window()?.platform ?? "macos") !== "macos") return;
        const eng = String(shared("web.engine") || "auto");
        if (shared("web.openPolicy") === "external" || eng === "external" || eng === "terminal-browser") return;
        const wd = shared("web.daemon");
        if (!wd?.port || !wd?.token) return;
        for (const file of picked) {
          await fetch(`http://127.0.0.1:${wd.port}/preload`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-webview-token": String(wd.token) },
            body: JSON.stringify({ file, readRoot: cwd }),
          }).catch(() => {});
        }
        return;
      }
      const root = `${appHome()}/data/file-editor-preview`;
      const hsf = `${root}/html-daemon.json`;
      const readState = async () => {
        const st = JSON.parse(await readFile(hsf, "utf8").catch(() => "null"));
        if (st?.v !== 3 || !st.port || !st.token) return null;
        const health = await fetch(`${daemonBaseUrl(st)}/health`, { headers: { "x-herdr-token": st.token } }).catch(() => null);
        return health?.ok ? st : null;
      };
      let hst = await readState();
      if (!hst) {
        const node = await findNodeBin();
        if (!node) return;
        await mkdir(root, { recursive: true });
        if (isWinPlatform(window()?.platform)) {
          await exec(node, [`${appHome()}/mods/file-editor/html-daemon.mjs`, hsf, home(), root, "--detach"], { timeout: 4000 }).catch(() => {});
        } else {
          // Share the editor's launch lock so a click during prewarm cannot start a second daemon.
          await exec("sh", ["-c", 'mkdir "$5/html-daemon.lock" 2>/dev/null || exit 0; nohup "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 & sleep 0.1; rmdir "$5/html-daemon.lock"',
            "warm-html", node, `${appHome()}/mods/file-editor/html-daemon.mjs`, hsf, home(), root], { timeout: 3000 });
        }
        for (let i = 0; i < 30 && !hst; i++) {
          await cx.sleep(30);
          hst = await readState();
        }
        if (!hst) return;
      }
      await fetch(`${daemonBaseUrl(hst)}/prewarm`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": String(hst.token) },
        body: JSON.stringify({ items: picked.map((p) => ({ path: p, on })) }),
      }).catch(() => {});
    } finally {
      this._htmlPreloadBusy = false;
    }
  }

  // Lazily pre-warm macOS native herdr-webview daemon (0% idle CPU, 1 warm spare WKWebView) so first HTML/HTTP click is instant
  prewarmWebViewer(cx, cwd = null, items = [], on = null) {
    if (this._wvWarmed || (window()?.platform ?? "macos") !== "macos") {
      if (cwd && items?.length) this.preloadHtmlDocs(cx, cwd, items, on).catch(() => {});
      return;
    }
    if (shared("web.engine") === "external" || shared("web.engine") === "terminal-browser") return;
    this._wvWarmed = true;
    const bin = `${appHome()}/data/web-viewer/herdr-webview`;
    const root = `${appHome()}/data/web-viewer`;
    const sf = `${root}/daemon.json`;
    const HOST_VERSION = 12; // DAEMON_VERSION in herdr-webview.swift
    cx.spawn(async (cx) => {
      const readWv = async () => {
        try {
          const st = JSON.parse(await readFile(sf, "utf8"));
          if (st?.v !== HOST_VERSION || !st.port || !st.token) return null;
          const req = fetch(`http://127.0.0.1:${st.port}/health`, { headers: { "x-webview-token": st.token } });
          req.catch(() => {});
          const r = await Promise.race([req, cx.sleep(1500).then(() => ({ ok: true }))]); // late, but there: a second host would end it
          return r.ok ? st : null;
        } catch { return null; }
      };
      let st = await readWv();
      if (!st) {
        await exec("sh", ["-c", '[ -x "$1" ] || exit 0; nohup "$1" "$2" "$3" </dev/null >/dev/null 2>&1 &', "warm-wv", bin, sf, root], { timeout: 2500 }).catch(() => {});
        for (let i = 0; i < 30 && !st; i++) { await cx.sleep(30); st = await readWv(); }
      }
      if (st?.port && st?.token) {
        setShared("web.daemon", { v: st.v, port: st.port, token: st.token });
        if (cwd && items?.length) await this.preloadHtmlDocs(cx, cwd, items, on).catch(() => {});
      }
    });
  }

  // Strictly asynchronous, non-blocking, SWR + two-tier cache (globalThis + disk JSON) for BOTH local & remote.
  // NEVER calls cx.notify() synchronously (safe when scheduled from render()/refresh()).
  ensureDocs(cx, { force = false, dirty = false, silent = false } = {}) {
    if (checking() || !this.context?.cwd) return;
    const context = this.context, { cwd, on } = context, pk = this.docProjKey(cwd, on);
    let entry = docsCache.get(pk);
    if (!entry) { entry = { index: docs.EMPTY_INDEX, scannedAt: 0, inFlight: null, diskLoaded: false }; lruSet(docsCache, pk, entry, 20); }
    if (entry.index !== docs.EMPTY_INDEX && this.doc.index !== entry.index) { this.doc.index = entry.index; this.doc.rev++; }
    cx.spawn(async cx => {
      await cx.sleep(0); // strictly outside any render() draw!
      if (!this.current(context)) return;
      // Tier 2: fast native disk cache hydration (<5ms) for BOTH local and remote projects
      if (!entry.diskLoaded) {
        entry.diskLoaded = true;
        try {
          const raw = JSON.parse(await readFile(docCachePath(pk), "utf8"));
          const idx = docs.normalizeIndex(raw);
          if (idx.items.length && !entry.index.items.length) {
            entry.index = idx; entry.scannedAt = idx.ts || Date.now();
            if (this.current(context)) {
              this.doc.index = idx; this.doc.error = null; this.doc.rev++;
              if (!silent && this.doc.mode === "docs") cx.notify();
            }
          }
        } catch {}
      }
      if (!this.current(context)) return;
      if (entry.inFlight && isStaleInFlight(entry.inFlight, Date.now(), DOC_SCAN_DEADLINE_MS + 2000)) {
        entry.inFlight = null;
      }
      if (on && !force) {
        if (!isRemoteMachineOnline(on)) return;
        const health = remoteHealth.get(on);
        if (health?.backoffUntil && Date.now() < health.backoffUntil) return;
      }
      if (!docs.shouldRefreshIndex(entry, Date.now(), { force, dirty })) {
        if (entry.index.items.length && this._warmedIndex !== entry.index) {
          this._warmedIndex = entry.index;
          this.prewarmDocview(cx, cwd, entry.index.items, on).catch(() => {});
          this.prewarmWebViewer(cx, cwd, entry.index.items, on);
        }
        return;
      }
      if (!entry.inFlight) {
        const startedAt = Date.now();
        const flight = {
          startedAt,
          deadlineAt: startedAt + DOC_SCAN_DEADLINE_MS,
          promise: null,
        };
        flight.promise = (async () => {
          const outFile = docCachePath(pk);
          const node = !on ? await findNodeBin() : null;
          if (!on && node) {
            const r = await raceWithSleep(
              exec(node, [`${appHome()}/mods/file-explorer/doc-index.mjs`, cwd, outFile, String(docs.MAX_DOCS)], { timeout: 15000 }),
              DOC_SCAN_DEADLINE_MS,
              (ms) => cx.sleep(ms),
              "local doc-index",
            );
            if (r.code !== 0) throw new Error(r.stderr?.trim() || `doc-index failed (exit ${r.code})`);
            let parsedIdx = null;
            try { parsedIdx = JSON.parse(await readFile(outFile, "utf8")); } catch { parsedIdx = null; }
            if (parsedIdx) return docs.normalizeIndex(parsedIdx);
          }
          const scanned = await docs.scanDocuments(cwd, on, exec, docs.MAX_DOCS, { sleepFn: (ms) => cx.sleep(ms), timeoutMs: 12000 });
          const idx = docs.buildIndexFromItems(scanned.items, scanned.truncated);
          mkdir(`${appHome()}/data/file-explorer/docs-cache`, { recursive: true })
            .then(() => writeFile(outFile, JSON.stringify(idx), "utf8"))
            .catch(() => {});
          return idx;
        })().finally(() => { if (entry.inFlight === flight) entry.inFlight = null; });
        entry.inFlight = flight;
      }
      this.doc.syncing = true; this.doc.error = null;
      if (!silent && this.doc.mode === "docs") cx.notify();
      try {
        const nextIdx = await raceWithSleep(entry.inFlight.promise, DOC_SCAN_DEADLINE_MS + 1000, (ms) => cx.sleep(ms), "docs sync");
        entry.index = nextIdx; entry.scannedAt = Date.now();
        if (this.current(context)) { this.doc.index = nextIdx; this.doc.error = null; this.doc.rev++; }
        if (!this.current(context)) return;
        this._warmedIndex = nextIdx;
        this.prewarmDocview(cx, cwd, nextIdx.items, on).catch(() => {});
        this.prewarmWebViewer(cx, cwd, nextIdx.items, on);
      } catch (e) {
        if (this.current(context) && !this.doc.index.items.length) this.doc.error = String(e?.message ?? e);
      } finally {
        if (this.current(context)) {
          this.doc.syncing = Boolean(entry.inFlight);
          if (!silent && this.doc.mode === "docs") cx.notify();
        }
      }
    });
  }

  openFullTextSearch() {
    setShared("project-search.ask", { query: this.doc.query.trim(), folder: this.root, on: this.on ?? null, at: Date.now() });
    if (this.wideDock) {
      run("layout.select", { stack: "wide-files-body", child: "wide-search" });
      return;
    }
    run(`${SEARCH}.open`);
  }

  // Refreshes when it is time to: the window came back to the front after something changed,
  // the folder changed and the last scan's wait is over, or the poll is due. Never while the
  // window isn't active, or while a load runs.
  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  // Watches the folder shown (here only), for as long as it is shown: the watch is the
  // context's, and cancelled when another folder is shown.
  watchRoot(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          // A cancelled watch answers with nothing.
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && this.resolveKey() === context.key;
  }

  persistRemoteTreeCache(context, { writeDisk = true } = {}) {
    if (!context?.key) return;
    const now = Date.now();
    const syncedAt = context.syncedAt || now;
    lruSet(treeCache, context.key, {
      entries: new Map(this.entries),
      entryTimes: new Map(this.entryTimes),
      fingerprints: new Map(this.fingerprints),
      git: this.git,
      gitFingerprint: this.gitFingerprint || "",
      gitSynced: Boolean(this.gitSynced),
      nestedGit: new Map(this.nestedGit),
      top: this.top,
      inIgnored: this.inIgnored,
      syncedAt,
    }, 40);
    if (!writeDisk) return;
    if (now - (this._diskPersistAt || 0) < 600 && this._diskPersistKey === context.key) return;
    this._diskPersistAt = now;
    this._diskPersistKey = context.key;
    const payload = {
      v: 2,
      entries: [...this.entries.entries()],
      entryTimes: [...this.entryTimes.entries()],
      fingerprints: [...this.fingerprints.entries()],
      git: serializeGit(this.git),
      gitFingerprint: this.gitFingerprint || "",
      top: this.top,
      inIgnored: Boolean(this.inIgnored),
      ts: syncedAt,
    };
    mkdir(`${appHome()}/data/file-explorer/tree-cache`, { recursive: true })
      .then(() => writeFile(treeCachePath(context.key), JSON.stringify(payload), "utf8"))
      .catch(() => {});
  }

  prefetchVisibleChildren(parentRels, context, cx) {
    if (!context?.on || checking() || !isRemoteMachineOnline(context.on)) return;
    const parents = Array.isArray(parentRels) ? parentRels : [parentRels];
    const targets = [];
    for (const parentRel of parents) {
      const list = this.entries.get(parentRel);
      if (!Array.isArray(list)) continue;
      for (const e of list) {
        if (!e?.dir || PREFETCH_SKIP_DIRS.has(e.name)) continue;
        const childRel = parentRel ? `${parentRel}/${e.name}` : e.name;
        if (this.entries.has(childRel) || this.prefetching.has(childRel)) continue;
        targets.push(childRel);
        if (targets.length >= 20) break;
      }
      if (targets.length >= 20) break;
    }
    if (!targets.length) return;
    for (const t of targets) this.prefetching.add(t);
    cx.spawn(async (cx2) => {
      try {
        const fetched = await batchPrefetchChildren(context.cwd, targets, context.on, exec, {
          maxDirs: 20, perDirLimit: 300, sleepFn: (ms) => cx2.sleep(ms),
        });
        if (!this.current(context)) return;
        const now = Date.now();
        let touchedExpanded = false;
        for (const [rel, list] of fetched.entries()) {
          if (list === null) continue;
          const sorted = list.slice(0, PER_FOLDER).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
          this.entries.set(rel, sorted);
          this.entryTimes.set(rel, now);
          if (this.folders.has(rel)) touchedExpanded = true;
        }
        this.persistRemoteTreeCache(context);
        if (touchedExpanded) { this.treeRev++; cx2.notify(); }
      } catch {}
      finally {
        if (this.context === context) {
          for (const t of targets) this.prefetching.delete(t);
        }
      }
    });
  }

  async loadFolder(path, context, sleepFn = null) {
    const { on, cwd: root } = context;
    let entries;
    if (on) {
      const dirs = await batchListDirsRemote(root, [path || "."], on, exec, {
        perDirLimit: PER_FOLDER, includeRoot: !path, sleepFn,
      });
      entries = dirs.get(path) ?? [];
    } else {
      const cwd = path ? ops.under(root, path) : root;
      entries = await directory(cwd, on);
      const gitEntries = entries.filter((e) => e.gitMarker);
      if (gitEntries.length) {
        const roots = await Promise.all(gitEntries.map((e) => gitRoot(ops.under(cwd, e.name), on, true)));
        if (!this.current(context) || (path && !this.folders.has(path))) return;
        for (let i = 0; i < gitEntries.length; i++) gitEntries[i].repo = roots[i];
      }
    }
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    this.entryTimes.set(path, Date.now());
    this.treeRev++;
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
    if (on) this.persistRemoteTreeCache(context);
  }

  entry(path) {
    const name = ops.base(path);
    return this.entries.get(ops.parent(path))?.find(entry => entry.name === name);
  }

  resolveLocation() {
    const at = location(this.spacePathOverrides);
    if (at.on && !at.cwd && remoteHomeCache.has(at.on)) {
      return { ...at, cwd: remoteHomeCache.get(at.on) };
    }
    return at;
  }

  resolveKey() {
    return JSON.stringify(this.resolveLocation());
  }

  setSpaceDir(spaceId, dir, cx) {
    if (!spaceId) return;
    const clean = String(dir ?? "").trim().replace(/\/+$/, "") || "/";
    this.spacePathOverrides = { ...this.spacePathOverrides, [spaceId]: clean };
    this.refresh(cx, true);
    cx.notify();
  }

  // 进入: a folder of the tree (`path`, under root) becomes its top folder, as 跳转 to its path
  // would make it: the Space's override, so ↑ and 重置 lead back. Local and SSH alike.
  enterDir(path, cx) {
    const space = this.context?.space;
    if (!path || !this.root || !space) return;
    this.setSpaceDir(space, ops.under(this.root, path), cx);
  }

  // ↑: the parent of the top folder, by the same override.
  upDir(cx) {
    const space = this.context?.space;
    if (!this.root || !space) return;
    this.setSpaceDir(space, parentDir(this.root), cx);
  }

  // The path bar (↑, the path, 跳转, 重置): always over SSH; locally once the top folder was
  // changed (进入, ↑, 跳转), until 重置.
  pathBarShown() {
    return Boolean(this.on || (this.context?.space && this.spacePathOverrides[this.context.space]));
  }

  // The ↻ button: re-reads the folder shown now, local or SSH, keeping the path (跳转 records an
  // override). Folders not expanded drop what was read before: on SSH their listing times, so
  // opening one re-reads it over the cached rows; locally their rows, which are read again fast.
  manualRefresh(cx) {
    if (!this.root) return;
    if (this.on) {
      this.entryTimes = new Map();
      this.fingerprints?.clear?.();
      this.gitFingerprint = "";
      this.gitSynced = false;
    } else for (const path of [...this.entries.keys()]) if (path && !this.folders.has(path)) this.entries.delete(path);
    this.refreshNote = { state: "running" };
    this.refresh(cx, true);
    if (!this.loading) this.finishRefreshNote(cx);
    cx.notify();
  }

  // Ends the ↻ feedback once no load is left of the one it asked for: "✓ 已刷新" (or "刷新失败",
  // the error in its tooltip) for a moment, then ↻ again. A later click's note is never cleared
  // by an earlier one's timer.
  finishRefreshNote(cx) {
    if (this.refreshNote?.state !== "running" || this.loading) return;
    const note = this.error ? { state: "error", error: this.error } : { state: "done" };
    this.refreshNote = note;
    if (checking()) return;
    cx.spawn(async cx2 => {
      await cx2.sleep(note.state === "error" ? 4000 : 1600);
      if (this.refreshNote === note) { this.refreshNote = null; cx2.notify(); }
    });
  }

  refreshButton(t, id) {
    const note = this.refreshNote?.state, busy = this.loading || note === "running", size = this.on ? 20 : 24;
    const label = note === "done" ? "✓ 已刷新" : note === "error" ? "刷新失败" : null;
    return h_flex().id(id).h(size).when(!label, el => el.w(size)).when(Boolean(label), el => el.px(6)).flex_none().items_center().justify_center()
      .rounded(this.on ? 4 : 6).cursor_pointer().when(Boolean(this.on), el => el.bg(t.raised))
      .text_size(label ? (this.on ? 10.5 : 11) : (this.on ? 12 : 14))
      .text_color(note === "done" ? t.ansi2 : note === "error" ? t.error : busy ? t.accent : t.muted)
      .hover(st => st.bg(t.hover).text_color(note === "done" ? t.ansi2 : note === "error" ? t.error : t.foreground))
      .tooltip(note === "error" ? `刷新失败：${this.refreshNote.error}` : busy ? "正在刷新…" : this.on ? `刷新目录（重新读取 SSH 远程机 ${this.on}）` : "刷新目录")
      .on_click((_e, cx) => this.manualRefresh(cx))
      // Same icon and spinner as Git's ↻.
      .child(label ?? (busy ? svg("mods/workspace-chrome/spinner.svg").size(this.on ? 12 : 13).flex_none().spin(900) : svg("mods/file-explorer/refresh.svg").size(this.on ? 12 : 13).flex_none()));
  }

  resetSpaceDir(spaceId, cx) {
    if (!spaceId || !this.spacePathOverrides[spaceId]) return;
    const next = { ...this.spacePathOverrides };
    delete next[spaceId];
    this.spacePathOverrides = next;
    this.refresh(cx, true);
    cx.notify();
  }

  // `force`: this panel just changed a file (act(), bring()). The scan is then made after the
  // change, also while the window isn't active.
  refresh(cx, force = false) {
    const loc = this.resolveLocation(), { cwd, on, space } = loc, next = JSON.stringify(loc);
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders });
        // At most 64 folders can have a watch waiting: the one no longer shown lets go.
        this.context.watch?.pending?.cancel();
      }
      this.cursor = this.scrollTo = null;
      const saved = this.saved.get(next), cachedTree = treeCache.get(next);
      this.context = { key: next, cwd, on, space, dirtyAt: 0, syncedAt: cachedTree?.syncedAt || 0 }; this.root = cwd; this.on = on;
      if (cwd && this.remotePathInput) this.remotePathInput.set_value(cwd);
      if (on && !cwd && !remoteHomeCache.has(on) && !checking() && isRemoteMachineOnline(on)) {
        cx.spawn(async (cx2) => {
          const r = await raceWithSleep(
            exec("sh", ["-c", 'printf %s "$HOME"'], { on, timeout: 5000 }),
            6000,
            (ms) => cx2.sleep(ms),
            `remote home (${on})`,
          ).catch(() => null);
          const h = r?.code === 0 ? r.stdout.trim() : "";
          if (h.startsWith("/")) {
            remoteHomeCache.set(on, h);
            const curHomes = shared("herdr.remoteHomes");
            setShared("herdr.remoteHomes", { ...(curHomes && typeof curHomes === "object" ? curHomes : {}), [on]: h });
            this.refresh(cx2, true);
            cx2.notify();
          }
        });
      }
      this.entries = cachedTree ? new Map(cachedTree.entries) : new Map();
      this.folders = new Set(saved?.folders);
      this.pending = new Set();
      this.pendingTimes = new Map();
      this.entryTimes = cachedTree?.entryTimes ? new Map(cachedTree.entryTimes) : new Map();
      this.fingerprints = cachedTree?.fingerprints ? new Map(cachedTree.fingerprints) : new Map();
      this.prefetching = new Set();
      this.git = cachedTree?.git ?? EMPTY_GIT;
      this.gitFingerprint = cachedTree?.gitFingerprint ?? "";
      this.gitSynced = Boolean(cachedTree?.gitSynced);
      this.nestedGit = cachedTree ? new Map(cachedTree.nestedGit) : new Map();
      this.error = null; this.limited = false;
      this.inIgnored = Boolean(cachedTree?.inIgnored); this.top = cachedTree?.top ?? null;
      this.treeRev++;
      this.drag = null; this.over = null;
      // What undo takes back is of the folder that was shown.
      this.last = null;
      this.loading = false; this.again = false;
      this.refreshNote = null; // ↻ spoke of the folder that was shown
      this.loadingStartedAt = 0;
      if (this.pendingReveal && this.root) {
        const pr = this.pendingReveal;
        this.pendingReveal = null;
        cx.spawn(async cx => { await cx.sleep(0); this.reveal(cx, pr); });
      }
      const pk = this.docProjKey(cwd, on), cachedDocs = cwd ? docsCache.get(pk) : null;
      this.doc.index = cachedDocs?.index ?? docs.EMPTY_INDEX;
      this.doc.syncing = Boolean(cachedDocs?.inFlight && !isStaleInFlight(cachedDocs.inFlight, Date.now(), DOC_SCAN_DEADLINE_MS + 2000));
      this.doc.error = null; this.doc.rev++;
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    // A change that lands while a load runs (a move just made) is read by one more load, forced
    // if any of the asks was.
    if (this.loading) { this.again = this.again === "force" || force ? "force" : true; return; }
    if (on) {
      if (force) remoteHealth.delete(on);
      const online = isRemoteMachineOnline(on);
      const health = remoteHealth.get(on);
      const decision = decideRemoteTreeSync({
        isOnline: online,
        force,
        visiting,
        hasEntries: this.entries.size > 0,
        syncedAt: context.syncedAt || 0,
        backoffUntil: health?.backoffUntil || 0,
        now,
        freshTtlMs: REMOTE_FRESH_TTL_MS,
      });
      if (decision === "skip-offline") {
        context.catchUp = false;
        context.pollAt = context.watchAt = now + 5000;
        if (!this.entries.size) this.error = `SSH 远程机 ${on} 当前未连接`;
        return;
      }
      if (decision === "fresh-hit") {
        context.catchUp = false;
        context.pollAt = context.watchAt = (context.syncedAt || now) + REMOTE_POLL_INTERVAL_MS;
        return;
      }
      if (decision === "skip-backoff") {
        context.catchUp = false;
        context.pollAt = context.watchAt = health.backoffUntil;
        return;
      }
    }
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + (on ? REMOTE_POLL_INTERVAL_MS : 10000);
    // The scan, the watch and the git calls run for real: not in a check.
    if (checking()) return;
    if (!on && visiting && this.doc.mode === "tree") {
      // Overlap local cached document index with the tree load (on SSH, defer until Phase 1 finishes to avoid channel contention).
      this.ensureDocs(cx, { silent: true });
    }
    this.loading = true;
    this.loadingStartedAt = now;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        // Tier-2 disk cache hydration (<2ms) for BOTH remote and local trees on cold visit
        if (visiting && !treeCache.has(context.key)) {
          try {
            const disk = JSON.parse(await readFile(treeCachePath(context.key), "utf8"));
            if (Array.isArray(disk?.entries) && this.current(context) && !this.entries.size) {
              this.entries = new Map(disk.entries);
              if (Array.isArray(disk.entryTimes)) this.entryTimes = new Map(disk.entryTimes);
              if (Array.isArray(disk.fingerprints)) this.fingerprints = new Map(disk.fingerprints);
              if (disk.git) this.git = hydrateGit(disk.git);
              this.gitFingerprint = typeof disk.gitFingerprint === "string" ? disk.gitFingerprint : "";
              this.top = disk.top ?? null;
              this.inIgnored = Boolean(disk.inIgnored);
              this.treeRev++;
              cx.notify();
            }
          } catch {}
        }
        // Phase 1 (FAST 1-RTT Super-Snapshot + Conditional Delta Sync + Built-in Depth-2 Prefetch + Git Fingerprint)
        if (on) {
          const sleepFn = (ms) => cx.sleep(ms);
          pruneStaleInFlightMap(treeSyncInFlight, Date.now());
          const flightKey = `${context.key}\0${[...this.folders].sort().join("\n")}`;
          let flight = !force ? treeSyncInFlight.get(flightKey) : null;
          if (!flight) {
            const startedAt = Date.now();
            flight = {
              startedAt,
              deadlineAt: startedAt + REMOTE_SYNC_DEADLINE_MS,
              promise: batchSyncRemote(cwd, [...this.folders], on, exec, {
                perDirLimit: PER_FOLDER,
                prefetchMax: 24,
                prefetchLimit: 300,
                prevFingerprints: force ? null : this.fingerprints,
                force,
                sleepFn,
              }).finally(() => {
                if (treeSyncInFlight.get(flightKey) === flight) treeSyncInFlight.delete(flightKey);
              }),
            };
            treeSyncInFlight.set(flightKey, flight);
          }
          const res = await raceWithSleep(flight.promise, REMOTE_SYNC_DEADLINE_MS + 1000, sleepFn, `remote sync (${on})`);
          if (!this.current(context)) return;
          recordRemoteSuccess(on);
          const nowTs = Date.now();
          for (const [rel, fp] of res.fingerprints.entries()) this.fingerprints.set(rel, fp);
          if (res.unchanged && this.entries.size > 0) {
            for (const rel of ["", ...this.folders]) {
              if (this.entries.has(rel)) this.entryTimes.set(rel, nowTs);
            }
            context.syncedAt = nowTs;
            context.pollAt = nowTs + REMOTE_POLL_INTERVAL_MS;
            context.watchAt = context.pollAt;
            context.dirtyAt = 0;
            this.error = null;
            this.persistRemoteTreeCache(context, { writeDisk: false });
          } else {
            let used = 0;
            for (const [rel, list] of res.dirs.entries()) {
              if (list === null) {
                this.folders.delete(rel);
                this.entries.delete(rel);
                this.entryTimes.delete(rel);
                this.fingerprints.delete(rel);
                continue;
              }
              const sliced = list.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used)))
                .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
              this.entries.set(rel, sliced);
              this.entryTimes.set(rel, nowTs);
              used += sliced.length;
              if (list.length > PER_FOLDER || used >= TOTAL) this.limited = true;
            }
            this.nestedGit = new Map();
            this.error = null;
            this.treeRev++;
            context.syncedAt = nowTs;
            context.pollAt = nowTs + REMOTE_POLL_INTERVAL_MS;
            context.watchAt = context.pollAt;
            context.dirtyAt = 0;
            this.persistRemoteTreeCache(context);
          }
          // Phase 2: Only run separate child prefetch when remote fell back to POSIX sh (Python3 super-sync already prefetched 24 child dirs in Phase 1!)
          if (!res.hasGitInfo) {
            this.prefetchVisibleChildren(["", ...this.folders], context, cx);
          }
          // Phase 2 Git: Skip completely when not in a git repo OR when git fingerprint is unchanged!
          const needGit = !res.hasGitInfo
            ? true
            : Boolean(res.gitTop && (force || !this.gitSynced || res.gitTop !== this.top || res.gitFingerprint !== this.gitFingerprint));
          if (res.hasGitInfo && !res.gitTop) {
            if (this.top !== null || this.git !== EMPTY_GIT) {
              this.git = EMPTY_GIT;
              this.top = null;
              this.gitFingerprint = "";
              this.gitSynced = true;
              this.inIgnored = false;
              this.treeRev++;
              this.persistRemoteTreeCache(context);
            } else {
              this.gitSynced = true;
            }
          } else if (needGit) {
            const targetGitFp = res.gitFingerprint || "";
            cx.spawn(async (cx2) => {
              try {
                const gs = await batchGitStatusRemote(cwd, on, exec, { sleepFn: (ms) => cx2.sleep(ms) });
                if (!this.current(context)) return;
                const git = gs.gitRoot ? gitMarks(gs.gitStatus, gs.gitRoot) : EMPTY_GIT;
                this.git = git;
                this.top = gs.gitRoot;
                this.gitFingerprint = targetGitFp;
                this.gitSynced = true;
                this.inIgnored = [...git.ignored].some((p) => ops.within(cwd, p));
                this.treeRev++;
                this.persistRemoteTreeCache(context);
                cx2.notify();
              } catch {}
            });
          }
          if (visiting && this.doc.mode === "tree") {
            this.ensureDocs(cx, { silent: true });
          }
          return;
        }
        this.watchRoot(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        const localTargets = ["", ...this.folders].filter((p) => !p || this.folders.has(p));
        await Promise.all(localTargets.map((p) => this.loadFolder(p, context)));
        if (!this.current(context)) return;
        // Paint local directory rows immediately without waiting behind slow git status!
        cx.notify();
        const root = await gitRoot(cwd, on);
        if (!this.current(context)) return;
        const repos = new Map();
        if (root) repos.set("", root);
        for (const path of this.folders) {
          const repo = this.entry(path)?.repo;
          if (repo) repos.set(path, repo);
        }
        const nestedGit = new Map();
        let git = EMPTY_GIT, watchAt = Infinity, pollAt = Infinity, deferredWatchAt = Infinity;
        let covered = dirtyAtListing;
        for (const [path, repo] of repos) {
          const scan = await repoStatus(repo, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started } = scan;
          pollAt = Math.min(pollAt, scan.pollAt);
          watchAt = Math.min(watchAt, scan.watchAt);
          covered = Math.min(covered, started);
          if (dirtyAtListing > started) deferredWatchAt = Math.min(deferredWatchAt, scan.watchAt);
          // The scan reused began before what had to be seen: one more, at the next tick.
          if (request.urgent && request.after > started) context.catchUp = true;
          if (path) nestedGit.set(path, gitMarks(status, ops.under(cwd, path), repo));
          else git = gitMarks(status, root);
        }
        // Retry a watch that reused an older scan when that repository's cooldown ends.
        context.watchAt = Number.isFinite(deferredWatchAt) ? deferredWatchAt : Number.isFinite(watchAt) ? watchAt : Date.now();
        context.pollAt = Number.isFinite(pollAt) ? pollAt : Date.now() + 10000;
        context.syncedAt = Date.now();
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.git = git; this.nestedGit = nestedGit; this.top = root; this.error = null;
        this.inIgnored = [...git.ignored].some(path => ops.within(cwd, path));
        this.treeRev++;
        this.persistRemoteTreeCache(context);
      } catch (e) {
        if (this.current(context)) {
          if (on) {
            const backoffUntil = recordRemoteFailure(on, e);
            context.pollAt = Math.max(context.pollAt || 0, backoffUntil);
            // Keep cached remote tree visible on transient background sync errors; surface error on cold empty or manual refresh.
            if (!this.entries.size || force) this.error = String(e?.message ?? e);
          } else {
            this.error = String(e);
          }
        }
      }
      finally {
        if (this.context === context) {
          this.loading = false;
          this.loadingStartedAt = 0;
          if (this.again) { const forced = this.again === "force"; this.again = false; this.refresh(cx, forced); }
          this.finishRefreshNote(cx);
        }
        cx.notify();
      }
    });
    if (this.doc.mode === "docs") this.ensureDocs(cx, { force: false, dirty: !visiting && Boolean(force || context.dirtyAt) });
  }

  // The menu is this mod again, as a popup (menu.js). No entry means the project alone.
  menu(entry) {
    if (!this.root) return;
    const project = this.top ?? this.root;
    const m = {
      root: this.root, on: this.on, path: entry?.path ?? null, dir: Boolean(entry?.dir),
      project, repo: this.top, tab: focused()?.tab ?? null, diff: entry?.diff ?? null,
      fav: Boolean(entry && !entry.dir && this.isDocFav(entry.path)),
      isDoc: Boolean(entry && !entry.dir && docs.docCategory(entry.path)),
    };
    // A popup is as tall as its items; height is only the most.
    if (any(m)) openOverlay({ mod: MOD, kind: "popup", width: 236, height: 620, props: { menu: m } });
  }

  // Runs what the menu, a dialog or a drop asked for (ops.js), then shows what became of it.
  act(r, cx) {
    if (r.op === "fav") { this.toggleDocFav(r.path, r.root, r.on); cx.notify(); return; }
    // Only into the tree the menu was opened on: the Space may have moved on since.
    if (r.op === "enter") {
      if (r.root === this.root && (r.on ?? null) === (this.on ?? null)) this.enterDir(r.path, cx);
      return;
    }
    if (r.op === "add" || r.op === "paste" || r.op === "pick") return this.bring(r, cx);
    // These change no file: the tree, and what undo takes back, stay as they are.
    const quiet = r.op === "open" || r.op === "clip";
    // While a change runs there is nothing to take back: not the one before it either, which
    // is no longer the last. If it fails, and nothing else began meanwhile, that one is again.
    const before = this.last, turn = quiet ? this.turn : ++this.turn;
    if (!quiet) this.last = null;
    // 1-frame Optimistic UI for same-root tree mutations
    const sameRoot = !quiet && r.root === this.root && (r.on ?? null) === (this.on ?? null);
    let appliedOptimistic = false;
    const open = new Set(this.folders);
    if (sameRoot) {
      if (r.op === "move") { this.moved(r.from, r.to); appliedOptimistic = true; }
      else if (r.op === "trash") { this.gone(r.from); appliedOptimistic = true; }
      else if (r.op === "make") { this.made(r.to, Boolean(r.dir)); appliedOptimistic = true; }
      if (appliedOptimistic) cx.notify();
    }
    cx.spawn(async cx => {
      const done = await ops.perform(r);
      if (done.error) {
        notify({ title: done.title ?? failed(r), body: done.error, level: "error" });
        if (!quiet && !r.undo && turn === this.turn) this.last = before;
        if (appliedOptimistic) { if (turn === this.turn) this.folders = open; this.refresh(cx, true); }
      }
      else if (r.op === "clip") notify({ title: `Copied “${ops.base(r.from)}”`, body: "Paste it in Finder, or in a folder here" });
      else if (done.note) notify({ title: ops.base(r.from || r.to || ""), body: done.note, level: "info", timeout: 2400 });
      else if (!quiet) {
        if (!appliedOptimistic && r.root === this.root && (r.on ?? null) === (this.on ?? null)) {
          if (r.op === "move") this.moved(r.from, r.to); else if (r.op === "trash") this.gone(r.from);
          else if (r.op === "make") this.made(r.to, Boolean(r.dir));
        }
        // The stars and the last opened documents follow once it is done: one that failed changes none.
        if (r.root === this.root && (r.on ?? null) === (this.on ?? null)) {
          if (r.op === "move") this.syncDocPaths("move", r.from, r.to); else if (r.op === "trash") this.syncDocPaths("gone", r.from);
        }
        // The editor goes on with a file it has open under its new name.
        if (r.op === "move") setShared(`${EDITOR}.moved`, { from: ops.under(r.root, r.from), to: ops.under(r.root, r.to), on: r.on ?? null, at: Date.now() });
        // Only the last thing done can be taken back: after a duplicate, nothing can.
        if (turn === this.turn) { this.last = reverse(r, done); this.lastAt = Date.now(); }
        // A new file is made to be written: it opens in the editor.
        if (r.op === "make" && !r.dir && r.root === this.root && (r.on ?? null) === (this.on ?? null)) this.open(r.to);
        const where = ops.parent(r.to ?? "") || ops.base(r.root), name = ops.base(r.to ?? "");
        // A drop is easy to make by accident: say where the entry went. An undo says what it did.
        if (r.dropped) notify({ title: `Moved “${name}”`, body: [`to ${where}`, undoKey() && `${undoKey()} to undo`].filter(Boolean).join(" · ") });
        else if (r.op === "restore") notify({ title: `Put “${name}” back`, body: `in ${where}` });
        else if (r.undo && ops.parent(r.from) === ops.parent(r.to)) notify({ title: `Renamed “${ops.base(r.from)}” back`, body: `to “${name}”` });
        else if (r.undo) notify({ title: `Moved “${name}” back`, body: `to ${where}` });
      }
      if (!quiet && !done.error) this.refresh(cx, true);
      if (!appliedOptimistic || done.error) cx.notify();
    });
  }

  // Copies files from elsewhere on this Mac into the folder `r.to`: the ones dropped from Finder
  // (`r.sources`), the ones on the clipboard ("paste"), or the ones picked in the system's file
  // picker ("pick"). Each keeps its name, and is refused if taken.
  bring(r, cx) {
    cx.spawn(async cx => {
      let sources = r.sources ?? [];
      if (r.op === "paste") {
        const got = await ops.clipboardFiles();
        if (got.error) return notify({ title: "Couldn't paste", body: got.error, level: "error" });
        if (!got.paths.length) return notify({ title: "Nothing to paste", body: "The clipboard holds no files: copy some in Finder first" });
        sources = got.paths;
      }
      if (r.op === "pick") {
        // A request is taken while the panel draws: the picker opens once that is over.
        await cx.sleep(0);
        let got;
        try { got = await pickFiles({ prompt: "Add", multiple: true }); }
        catch (e) { return notify({ title: "Couldn't add files", body: String(e?.message ?? e), level: "error" }); }
        // Cancelled.
        if (!got?.length) return;
        sources = got;
      }
      const made = [], missed = [];
      const isUpload = Boolean(r.on);
      // As in act(): nothing to take back while this runs, nor after it unless it all failed.
      const before = this.last, turn = ++this.turn;
      this.last = null;
      for (const source of sources) {
        const opName = r.on ? "upload" : "add";
        const done = await ops.perform({ op: opName, root: r.root, on: r.on, to: r.to, source });
        if (done.error) missed.push({ name: ops.base(source), error: done.error }); else made.push(done.name);
      }
      if (made.length) {
        // The folder that took them opens, so they are seen.
        if (r.to && r.root === this.root && (r.on ?? null) === (this.on ?? null)) this.folders.add(r.to);
        const what = isUpload ? "Uploaded" : "Copied";
        notify({ title: made.length === 1 ? `${what} “${made[0]}”` : `${what} ${made.length} items`, body: `to ${r.to || ops.base(r.root)}` });
      }
      else if (turn === this.turn) this.last = before;
      if (missed.length) {
        const errVerb = isUpload ? "upload" : "copy";
        notify({ title: missed.length === 1 ? `Couldn't ${errVerb} “${missed[0].name}”` : `Couldn't ${errVerb} ${missed.length} items`, body: missed[0].error, level: "error" });
      }
      this.refresh(cx, true);
      cx.notify();
    });
  }

  // Files dragged in from outside the app were let go over the folder `to`.
  dropped(paths, to, cx) {
    this.drag = null;
    this.over = null;
    this.act({ op: "add", root: this.root, on: this.on, to, sources: paths }, cx);
  }

  // Takes back the last move, rename or Trash, once.
  undo(cx) {
    const r = this.last;
    this.last = null;
    if (r && Date.now() - this.lastAt < UNDO_FOR) this.act(r, cx);
  }

  // No drag is under way, whatever was pressed before.
  still(cx) {
    if (!this.drag && !this.over) return;
    this.drag = null;
    this.over = null;
    cx.notify();
  }

  // An entry has a new path: what was open in it stays open, and it shows in its new place
  // at once (the reload that follows only confirms it).
  moved(from, to) {
    const swap = path => path === from ? to : path.startsWith(from + "/") ? to + path.slice(from.length) : path;
    if (this.cursor) this.cursor = swap(this.cursor);
    const entry = this.take(from);
    this.folders = new Set([...this.folders].map(swap));
    this.entries = new Map([...this.entries].map(([path, list]) => [swap(path), list]));
    const list = this.entries.get(ops.parent(to));
    if (entry && list) {
      list.push({ ...entry, name: ops.base(to) });
      list.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    }
    this.treeRev++;
  }

  // A new entry: the folder it is in opens, so it is seen, and it shows there at once.
  made(path, dir) {
    const into = ops.parent(path), list = this.entries.get(into);
    if (into) this.folders.add(into);
    if (list && !list.some(e => e.name === ops.base(path))) {
      list.push({ name: ops.base(path), dir });
      list.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    }
    this.treeRev++;
  }

  gone(path) {
    if (this.cursor && ops.within(this.cursor, path)) this.cursor = ops.parent(path);
    this.take(path);
    for (const folder of [...this.folders]) if (ops.within(folder, path)) { this.folders.delete(folder); this.entries.delete(folder); }
    this.treeRev++;
  }

  // Takes an entry out of its folder's list, and returns it.
  take(path) {
    const list = this.entries.get(ops.parent(path)), at = list?.findIndex(e => e.name === ops.base(path)) ?? -1;
    return at < 0 ? null : list.splice(at, 1)[0];
  }

  // A drag is over `dir`. It can land there unless it is where the entry already is, or inside itself.
  aim(dir, cx) {
    const d = this.drag;
    const next = d && dir !== null && dir !== ops.parent(d.path) && !(d.dir && ops.within(dir, d.path)) ? dir : null;
    if (next === (this.over?.dir ?? null)) return;
    this.over = next === null ? null : { dir: next };
    cx.notify();
  }

  // The button went up: a drop where the drag was aimed, else a click on what was pressed.
  release(cx, path, clickCount, alt = false) {
    const d = this.drag, o = this.over;
    this.drag = null;
    this.over = null;
    if (d && o) {
      const to = ops.join(o.dir, d.name);
      this.act({ op: "move", root: this.root, on: this.on, from: d.path, to, dropped: true }, cx);
    } else if (d && !d.moving && d.path === path) {
      if (d.dir) this.toggle(path, cx);
      // With Alt the file opens on the editor's other side, to stay.
      else this.open(path, clickCount === 1 && !alt, alt);
    }
    cx.notify();
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
      }
    } else {
      this.folders.add(path);
      const context = this.context;
      if (this.on) {
        if (this.entries.has(path)) {
          this.prefetchVisibleChildren(path, context, cx);
          const age = Date.now() - (this.entryTimes.get(path) || 0);
          if (age > REMOTE_ENTRY_TTL_MS && !this.pending.has(path) && isRemoteMachineOnline(this.on)) {
            this.pending.add(path);
            this.pendingTimes.set(path, Date.now());
            cx.spawn(async (cx2) => {
              try { await this.loadFolder(path, context, (ms) => cx2.sleep(ms)); }
              catch {}
              finally { if (this.context === context) { this.pending.delete(path); this.pendingTimes.delete(path); } cx2.notify(); }
            });
          }
        } else if (!this.pending.has(path)) {
          this.pending.add(path);
          this.pendingTimes.set(path, Date.now());
          cx.spawn(async (cx2) => {
            try {
              await this.loadFolder(path, context, (ms) => cx2.sleep(ms));
              if (this.current(context)) this.prefetchVisibleChildren(path, context, cx2);
            } catch (e) { if (this.current(context) && !this.entries.size) this.error = String(e?.message ?? e); }
            finally { if (this.context === context) { this.pending.delete(path); this.pendingTimes.delete(path); } cx2.notify(); }
          });
        }
      } else if (this.entry(path)?.repo) {
        this.refresh(cx);
      } else if (!this.entries.has(path) && !this.pending.has(path)) {
        this.pending.add(path);
        this.pendingTimes.set(path, Date.now());
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) { this.pending.delete(path); this.pendingTimes.delete(path); } cx.notify(); }
        });
      }
    }
    this.treeRev++;
    cx.notify();
  }

  // Shows a file in the tab's editor: a pane of the `file-editor` mod, split in beside the
  // focused pane when the tab has none yet. The editor takes the file from shared state.
  // `aside`: on the editor's other side, which it makes when it has one side only.
  open(path, temporary = false, aside = false) {
    if (!this.root) return;
    this.touchDocRecent(path);
    const abs = ops.under(this.root, path);
    if (docs.isExternalOnlyFile(abs)) {
      if (this.on) {
        const plat = window()?.platform;
        (isWinPlatform(plat) ? resolveNodeBin({ exec, home: home(), appHome: appHome(), platform: plat }) : Promise.resolve(null))
          .then((node) => downloadRemoteAndOpenLocal(this.on, abs, exec, appHome(), { platform: plat, appHome: appHome(), home: home(), node }))
          .then(() => {
            notify({ title: "已下载并用本机默认软件打开", body: pathBase(abs), level: "info", timeout: 2000 });
          }, (e) => notify({ title: "远端文件外部打开失败", body: String(e?.message ?? e), level: "error" }));
        return;
      }
      openExternalTarget(abs, { exec, platform: window()?.platform ?? "macos" }).then((r) => {
        if (r && r.code !== 0) notify({ title: "外部打开失败", body: r.stderr?.trim() || abs, level: "error" });
        else notify({ title: "已用系统默认软件打开", body: pathBase(abs), level: "info", timeout: 1800 });
      }, (e) => notify({ title: "外部打开失败", body: String(e?.message ?? e), level: "error" }));
      return;
    }
    if (aside) {
      ops.openPane(EDITOR, focused()?.tab, { path: abs, on: this.on ?? null, temporary: false, aside: true });
      return;
    }
    ops.openWorkspaceFile({ path: abs, on: this.on ?? null });
  }

  // The row that stands for the file the tab's editor shows (its `file-editor.shown`): the
  // file's own, or the closed folder it is in, the topmost one. A path under the folder shown,
  // or null: the tab has no editor, the editor no file, or the file is not under this folder.
  activeFile() {
    const tab = focused()?.tab;
    if (!tab || !this.root) return null;
    const hit = docs.resolveActiveFileEntry({
      tabId: tab,
      root: this.root,
      on: this.on ?? null,
      editorShown: shared(`${EDITOR}.shown`),
      docviewShown: shared(`${DOCVIEW}.shown`),
      fileTabs: shared("herdr.fileTabs"),
      tabPanes: panes(),
    });
    return hit ? hit.relPath : null;
  }

  shown(path) {
    if (!path) return null;
    for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) {
      if (!this.folders.has(path.slice(0, at))) return path.slice(0, at);
    }
    return path;
  }

  reveal(cx, explicit = null) {
    const target = explicit && typeof explicit.path === "string"
      ? { path: explicit.path, on: explicit.on ?? null }
      : (() => {
        const rel = this.activeFile();
        return rel ? { path: ops.under(this.root, rel), on: this.on ?? null } : null;
      })();
    if (!target?.path) return notify({ title: "无法在 Files 中定位", body: "当前打开的文件不在 Files 侧边栏显示的目录内。" });
    if (!this.root) {
      this.pendingReveal = target;
      this.refresh(cx);
      return;
    }
    if ((target.on ?? null) !== (this.on ?? null)) {
      return notify({ title: "无法在 Files 中定位", body: "目标文件位于另一台主机，与当前 Files 目录不一致。" });
    }
    const rel = docs.computeRelativePath(target.path, this.root);
    if (rel === null) {
      return notify({ title: "无法在 Files 中定位", body: `文件不在当前项目目录 (${this.root}) 下。` });
    }
    if (this.doc.mode === "docs") { this.doc.mode = "tree"; try { localStorage.setItem(DOC_KEYS.mode, "tree"); } catch {} }
    const ancs = docs.ancestorDirs(rel);
    for (const a of ancs) this.folders.add(a);
    this.handle.focus();
    this.cursor = this.scrollTo = rel;
    this.treeRev++;
    this.treePlanCache = null;
    const missing = ["", ...ancs].filter((d) => !this.entries.has(d));
    if (missing.length === 0) {
      cx.notify();
      return;
    }
    const context = this.context;
    this.revealing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (context.on && missing.length > 0) {
          // 1-RTT batched ancestor load on SSH instead of N parallel SSH execs!
          const dirs = await batchListDirsRemote(context.cwd, missing.map((d) => d || "."), context.on, exec, {
            perDirLimit: PER_FOLDER,
            includeRoot: missing.includes(""),
            sleepFn: (ms) => cx.sleep(ms),
          });
          if (this.current(context)) {
            const nowTs = Date.now();
            for (const [rel, list] of dirs.entries()) {
              if (!Array.isArray(list)) continue;
              this.entries.set(rel, list.slice(0, PER_FOLDER).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
              this.entryTimes.set(rel, nowTs);
            }
            this.treeRev++;
            this.persistRemoteTreeCache(context);
          }
        } else {
          await Promise.all(missing.map((dir) => this.loadFolder(dir, context)));
        }
      } catch {}
      finally {
        this.revealing = false;
        this.treePlanCache = null;
        cx.notify();
      }
    });
  }

  treeKey(e, cx) {
    if (e.key === "escape" && !Object.values(e.modifiers ?? {}).some(Boolean)) {
      if (this.doc.mode === "docs" && (this.doc.rawQuery || this.doc.query)) {
        this.doc.qTurn++;
        this.doc.input.set_value("");
        this.doc.rawQuery = this.doc.query = "";
        this.doc.scroll.scroll_to_item(0);
        cx.stop_propagation();
        cx.notify();
        return;
      }
      const pane = focused()?.pane;
      if (pane) {
        run("pane.focus", { pane });
        if (panes().some(p => p.pane === pane && p.mod === EDITOR)) run("file-editor.focus");
        cx.stop_propagation();
        cx.notify();
      }
      return;
    }
    if (this.doc.mode === "docs" || this.doc.focused) return;
    // ⌘↓ goes into the selected folder, ⌘↑ to the top folder's parent, as in Finder (Ctrl elsewhere).
    const m = e.modifiers ?? {};
    if (this.handle.is_focused() && (e.key === "down" || e.key === "up") && (m.platform || m.control) && !m.shift && !m.alt) {
      if (e.key === "up") this.upDir(cx);
      else if (this.cursor && this.entry(this.cursor)?.dir) this.enterDir(this.cursor, cx);
      else return;
      cx.stop_propagation();
      return;
    }
    if (!this.handle.is_focused() || Object.values(e.modifiers ?? {}).some(Boolean)) return;
    const at = this.tree.indexOf(this.cursor), path = this.tree[at];
    let next = path;
    if (!this.tree.length) return;
    else if (e.key === "down" || e.key === "up") {
      next = this.tree[Math.max(0, Math.min(this.tree.length - 1, at + (e.key === "down" ? 1 : -1)))];
    } else if (e.key === "left") {
      if (this.folders.has(path)) this.toggle(path, cx);
      else if (path) next = ops.parent(path) || path;
    } else if (e.key === "right" || e.key === "enter") {
      if (this.entry(path ?? "")?.dir) {
        if (e.key === "enter" || !this.folders.has(path)) this.toggle(path, cx);
        else if (ops.parent(this.tree[at + 1] ?? "") === path) next = this.tree[at + 1];
      } else if (path && e.key === "enter") this.open(path);
    } else return;
    if (next) { this.cursor = next; this.treeScroll.scroll_to_item(this.tree.indexOf(next)); }
    cx.stop_propagation();
    cx.notify();
  }

  // Memoized flat tree rows for virtualized Files view (prevents 50ms QuickJS `interrupted` on large repos).
  flatTreeRows(dark) {
    const cacheKey = `${this.treeRev}|${dark ? 1 : 0}|${this.root ?? ""}`;
    if (this.treePlanCache?.key === cacheKey) return this.treePlanCache.rows;
    const out = [];
    const walk = (prefix, depth, parentName, ignoredParent, git) => {
      if (out.length >= TOTAL || depth > 40) return;
      const list = this.entries.get(prefix);
      if (!list) return;
      for (let i = 0; i < list.length; i++) {
        if (out.length >= TOTAL) break;
        const entry = list[i];
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        const open = this.folders.has(path);
        const absolute = ops.under(this.root, path);
        const nested = entry.repo && open ? this.nestedGit.get(path) : null;
        const change = git.marks[absolute];
        let mark = (entry.dir ? git.changed[absolute] : null) ?? change?.mark;
        if (nested?.rootMark) mark = mix(mark, nested.rootMark);
        const ignored = ignoredParent || git.ignored.has(absolute);
        const icon = entry.dir ? folderIcon(entry.name, parentName, open, dark) : fileIcon(entry.name, parentName, dark);
        out.push({ path, entry, depth, open, absolute, change, mark, ignored, icon, git, into: entry.dir ? path : prefix });
        if (entry.dir && open) {
          walk(path, depth + 1, entry.name, !entry.repo && ignored, entry.repo ? nested ?? EMPTY_GIT : git);
        }
      }
    };
    walk("", 0, this.root?.split("/").pop(), this.inIgnored, this.git);
    this.treePlanCache = { key: cacheKey, rows: out };
    return out;
  }

  renderTreeRow(t, r, highlight) {
    const { path, entry, depth, open, ignored, icon, mark } = r;
    const isSel = path === highlight;
    return h_flex().w_full().min_w(0).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer()
      .drag_paths([r.absolute], { on: this.on })
      .when(isSel, el => el.bg(t.selected))
      .when(!isSel, el => el.hover(st => st.bg(t.hover)))
      .child(entry.dir ? svg(`mods/file-explorer/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
      .child(image(icon).size(16).flex_none().when(ignored, el => el.opacity(0.45)))
      .child(div().flex_1().min_w(0).truncate().text_color(ignored ? t.dim : t.foreground).child(entry.name))
      .when(Boolean(entry.repo) && ignored, el => el.child(div().size(14).flex_none().child(image("mods/file-explorer/icons/git.svg").size(14))))
      .when(Boolean(mark), el => el.child(entry.dir ? div().size(7).mx(1).flex_none().rounded(4).bg(markColor(t, mark)) : div().text_size(11).text_color(markColor(t, mark)).child(mark)))
      // 进入 on the selected folder, at the row's end. No handler can live in a virtual list's
      // row: the list's on_item_click takes it, by where the press was (treePress()).
      .when(entry.dir && isSel, el => el.child(h_flex().w(ENTER_W).h(20).flex_none().items_center().justify_center().rounded(4)
        .bg(t.raised).text_size(10.5).text_color(t.muted).hover(st => st.bg(t.hover).text_color(t.foreground))
        .child("进入 ›")));
  }

  // A press on the tree, kept for the click it becomes: on_item_click knows the row, not where in
  // it, nor a double-click. `edge` is how far left of the tree's right edge, in panel pixels.
  treePress(e) {
    const zoom = Number(settings()?.zoom) || 1, w = e.bounds?.width, x = e.local_position?.x;
    const edge = Number.isFinite(w) && Number.isFinite(x) ? (w - x) / zoom : Infinity;
    this.press = { edge, count: e.click_count ?? 1, at: Date.now(), shown: this.treeShownSel };
  }

  // Whether the click on folder row `path` asks to go into it: on its 进入 pill (drawn then on the
  // row pressed), or a double-click.
  entering(path) {
    const p = this.press;
    this.press = null;
    if (!p || Date.now() - p.at > 2000) return false;
    return p.count >= 2 || (p.shown === path && p.edge >= 0 && p.edge <= ENTER_HIT);
  }

  // The room under the list: a drop there goes to the top folder. Right-click: the project.
  tail() {
    return div().id("files-tail").flex_1().min_h(24)
      // A press here drags nothing: it also ends a drag whose release was never seen.
      .on_mouse_down("left", () => { this.drag = null; this.over = null; })
      .on_mouse_move((e, cx) => { if (this.drag) { this.stir(e, cx); this.aim("", cx); } })
      .on_mouse_up("left", (_e, cx) => { this.aim("", cx); this.release(cx); })
      // Taken here, not left to the list around it: a drop from Finder is a release too, and this
      // element's own on_drop runs before its on_mouse_up, and stops it.
      .on_drop((e, cx) => this.dropped(e.paths, "", cx))
      .on_mouse_down("right", () => this.menu());
  }

  // The pointer moved, anywhere in the window, with an entry pressed: on_window_mouse_move on
  // the panel's root, so `e.local_position` is against the panel's box (both in window pixels).
  // Only what is drawn follows from where it is: outside the panel, or over its header, nothing
  // is aimed at; outside, nothing is faded. The drag itself goes on, and may come back.
  follow(e, cx) {
    const d = this.drag;
    if (!d) return;
    // No button held: the release was never seen (the drag went out of the window and ended
    // there, where Herdr hears nothing more of it). What is left of it must not be a drop.
    if (e.pressed_button !== "left") return this.still(cx);
    this.stir(e, cx);
    const l = e.local_position, b = e.bounds;
    const out = l.x < 0 || l.y < 0 || l.x >= b.width || l.y >= b.height;
    // The header is in the panel's pixels: at a zoom, the window has more of them.
    if (out || l.y < (this.bare ? BARE_HEAD : HEAD) * (Number(settings()?.zoom) || 1)) this.aim(null, cx);
    if (out !== Boolean(d.out)) { d.out = out; cx.notify(); }
  }

  // The left button went up, anywhere in the window: every drag of this panel ends with it.
  // Herdr's window observers run between GPUI's capture and bubble phases, so this comes before
  // the handlers of the same release in the panel: a row's or the tail's on_mouse_up, which drop
  // or click (release()), and an on_drop, which takes a drop from Finder (dropped()) and stops
  // the release there. Ending the drag here would take it from them. So it ends once the release
  // has been through them, a step later, unless one of them ended it, or a new press began
  // another.
  ended(cx) {
    const d = this.drag;
    if (d) cx.timer.after(0, cx => { if (this.drag === d) this.still(cx); });
  }

  // The pointer moved with an entry pressed: far enough from the press, the drag is `moving`,
  // and the entry is faded.
  stir(e, cx) {
    const d = this.drag;
    if (!d.moving && Math.hypot(e.position.x - d.x, e.position.y - d.y) > DRAG_FROM) { d.moving = true; cx.notify(); }
  }

  renderDocs(t, active, dark, cx) {
    const d = this.doc, idx = d.index;
    const { counts, plan, favSet } = this.getDocView();
    const codes = plan.codes, rootName = this.root?.split(/[\\/]/).pop() ?? "", now = Date.now();
    const pill = (id, text, on, onClick) => h_flex().id(id).h(22).px(7).items_center().rounded(6).border_1().cursor_pointer().text_size(11)
      .when(on, el => el.bg(t.selected).border_color(t.accent).text_color(t.foreground).font_medium())
      .when(!on, el => el.bg(t.raised).border_color(t.border).text_color(t.muted).hover(st => st.bg(t.hover)))
      .on_click(onClick).child(text);
    const chipSpecs = [{ id: "all", label: "全部" }, { id: "fav", label: "★" }, { id: "recent", label: "最近" }, ...docs.DOC_CATEGORIES.slice(1)];
    const chips = chipSpecs.filter(c => c.id === "all" || c.id === "fav" || c.id === "recent" || (counts[c.id] ?? 0) > 0 || d.cat === c.id)
      .map(c => pill(`docs-cat-${c.id}`, `${c.label} ${counts[c.id] ?? 0}`, d.cat === c.id, (_e, cx) => {
        if (d.cat === c.id) return;
        d.cat = c.id; d.scroll.scroll_to_item(0); cx.notify();
        if ((c.id === "office" || c.id === "recent") && this.root && idx.items.length) {
          this.prewarmOfficeDocs(cx, this.root, idx.items, this.on).catch(() => {});
        } else if (c.id === "html" && this.root && idx.items.length) {
          this.preloadHtmlDocs(cx, this.root, idx.items, this.on).catch(() => {});
        }
      }));
    const sorts = [["mtime", "时间"], ["name", "名称"], ["size", "大小"]].map(([id, label]) =>
      pill(`docs-sort-${id}`, d.sortBy === id ? `${label}${d.sortDir === "desc" ? "↓" : "↑"}` : label, d.sortBy === id, (_e, cx) => this.setDocSort(id, cx)));
    const renderCode = (code) => {
      const m = docs.rowMeta(idx, code);
      if (m.type === "group") {
        const collapsed = d.query.trim() ? false : d.collapsed.has(m.id);
        return h_flex().h(DOC_ROW_H).w_full().px(8).pt(4).gap(6).items_center().rounded(6).cursor_pointer().hover(st => st.bg(t.hover))
          .child(svg(`mods/file-explorer/chevron-${collapsed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_semibold().text_color(t.muted).child(m.label))
          .child(div().px(6).py(1).rounded(10).bg(t.raised).text_size(10.5).text_color(t.dim).flex_none().child(String(plan.groupCounts[m.ci] ?? 0)));
      }
      const abs = this.root ? ops.under(this.root, m.path) : m.path;
      const mark = this.git.marks[abs]?.mark ?? null, ignored = this.inIgnored || this.git.ignored.has(abs);
      const icon = fileIcon(m.name, m.dir ? m.dir.slice(m.dir.lastIndexOf("/") + 1) : rootName, dark);
      const meta = [m.dir || ".", docs.formatRelativeTime(m.mtime, now), m.size > 0 ? docs.formatSize(m.size) : ""].filter(Boolean).join(" · ");
      return h_flex().h(DOC_ROW_H).w_full().px(8).gap(7).items_center().rounded(6).cursor_pointer()
        .when(m.path === active, el => el.bg(t.selected)).when(m.path !== active, el => el.hover(st => st.bg(t.hover)))
        .child(image(icon).size(16).flex_none().when(ignored, el => el.opacity(0.45)))
        .child(v_flex().flex_1().min_w(0).justify_center()
          .child(div().truncate().text_size(12.5).text_color(ignored ? t.dim : t.foreground).child(m.name))
          .child(div().truncate().text_size(10.5).text_color(t.dim).child(meta)))
        .when(favSet.has(m.path), el => el.child(div().flex_none().text_size(11).text_color(t.accent).child("★")))
        .when(Boolean(mark), el => el.child(div().flex_none().text_size(11).text_color(markColor(t, mark)).child(mark)));
    };
    const emptyText = d.error || (d.syncing && !idx.items.length ? "正在后台索引项目文档…" : d.cat === "fav" && !d.query.trim() ? "暂无收藏文档（右键文档可收藏）" : d.query.trim() ? "未找到匹配的文档" : this.root ? "当前目录未发现文档" : "No folder");
    const statusText = d.syncing && idx.items.length ? "同步中…" : d.cat === "recent" && plan.recentFallback ? "按最近修改" : `${counts.all} 份`;
    return v_flex().id("files-docs").flex_1().min_h(0).overflow_hidden()
      .child(h_flex().px(8).pt(7).pb(5).gap(5).items_center().flex_none()
        .child(h_flex().h(26).flex_1().min_w(0).pl(8).pr(4).gap(3).items_center().rounded(6).border_1().border_color(d.focused ? t.accent : t.border).bg(t.background)
          .child(Input.new(d.input).flex_1().min_w(0).text_size(12).text_color(t.foreground))
          .when(Boolean(d.rawQuery || d.input.value()), el => el.child(div().id("docs-clear").flex_none().px(4).py(1).rounded(4).cursor_pointer().text_size(11).text_color(t.dim).hover(st => st.bg(t.hover).text_color(t.foreground)).tooltip("清空筛选")
            .on_click((_e, cx) => { cx.stop_propagation(); d.qTurn++; d.input.set_value(""); d.rawQuery = d.query = ""; d.scroll.scroll_to_item(0); d.input.focus(); cx.notify(); }).child("✕"))))
        .child(h_flex().id("docs-fulltext").h(26).px(7).flex_none().items_center().justify_center().rounded(6).border_1().border_color(t.border).cursor_pointer().text_size(11).text_color(t.muted).hover(st => st.bg(t.hover)).tooltip("在 Search 面板中全文搜索当前关键词").on_click(() => this.openFullTextSearch()).child("全文"))
        .child(h_flex().id("docs-refresh").size(26).flex_none().items_center().justify_center().rounded(6).border_1().border_color(t.border).cursor_pointer().text_size(12).text_color(t.muted).hover(st => st.bg(t.hover)).tooltip("重新扫描项目文档").on_click((_e, cx) => this.ensureDocs(cx, { force: true })).child("↻")))
      .child(h_flex().px(8).pb(5).gap(4).items_center().flex_none().children(sorts)
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(10.5).text_color(t.dim).child(statusText)))
      .child(h_flex().px(8).pb(6).gap(4).flex_wrap().flex_none().border_b(1).border_color(t.border).children(chips))
      .child(codes.length > 0
        ? div().relative().flex_1().w_full().min_h(0).overflow_hidden()
          .child(div().absolute().inset_0().p(4)
            .child(v_virtual_list("files-docs-list", codes.length, DOC_ROW_H, i => docs.rowKey(idx, codes[i]), range => { const out = []; for (let i = range.start; i < range.end; i++) out.push(renderCode(codes[i])); return out; })
              .track_scroll(d.scroll).size_full()
              .on_item_click((k, cx) => { if (k.startsWith("g:")) { const id = k.slice(2); d.collapsed.has(id) ? d.collapsed.delete(id) : d.collapsed.add(id); d.rev++; cx.notify(); } else if (k.startsWith("f:")) this.open(k.slice(2)); })
              .on_item_secondary_click((k) => { if (!k.startsWith("f:") || !this.root) return; const path = k.slice(2), ch = this.git.marks[ops.under(this.root, path)]; this.menu({ path, dir: false, diff: ch ? { root: this.git.checkout, path: ch.path, group: ch.group } : null }); })))
          .child(scrollLane("files-docs-list"))
        : v_flex().flex_1().min_h(0).p(12).child(div().text_size(12).text_color(t.dim).child(emptyText)))
      .when(idx.truncated, el => el.child(div().px(10).py(4).border_t(1).border_color(t.border).text_size(10.5).text_color(t.dim).child(`最多展示 ${docs.MAX_DOCS.toLocaleString()} 个文档`)));
  }

  render(cx) {
    if (this.other) return this.other.render(cx);
    const widePanelHidden = Boolean(findLayoutNode(layout(), "wide-files-panel")?.hidden);
    if (this.wideDock && widePanelHidden) return div();
    const isActiveDock = this.wideDock ? !widePanelHidden : widePanelHidden;
    if (this.resolveKey() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    // A menu or a dialog left something to do. Taken in a task: only one copy gets it.
    // Waits one step first, in its own scope and outside the draw: act() notifies. A second render
    // meanwhile finds nothing to take.
    if (isActiveDock && ops.waiting() && !this._opsScheduled) {
      this._opsScheduled = true;
      cx.spawn(async cx => {
        await cx.sleep(0);
        this._opsScheduled = false;
        const r = ops.take();
        if (r) this.act(r, cx);
      });
    }
    const t = theme();
    const dark = settings().dark !== false;
    const active = this.activeFile(), shown = this.shown(active);
    const reveal = shared("file-explorer.reveal");
    if (isActiveDock && reveal && typeof reveal.path === "string" && reveal.at !== this.lastRevealAt && Date.now() - (reveal.at ?? 0) < 10000) {
      this.lastRevealAt = reveal.at;
      cx.spawn(async cx => {
        await cx.sleep(0);
        if (shared("file-explorer.reveal")?.at === reveal.at) setShared("file-explorer.reveal", null);
        this.reveal(cx, { path: reveal.path, on: reveal.on ?? null });
      });
    }
    const switchReq = shared("file-explorer.switchMode");
    if (isActiveDock && switchReq && switchReq.at !== this.lastSwitchModeAt && Date.now() - (switchReq.at ?? 0) < 10000) {
      this.lastSwitchModeAt = switchReq.at;
      const targetMode = switchReq.mode === "docs" ? "docs" : "tree";
      // Apply targetMode synchronously before first paint so Search -> Docs/Files never flashes the old tab for 1 frame!
      this.doc.mode = targetMode;
      try { localStorage.setItem(DOC_KEYS.mode, targetMode); } catch {}
      if (targetMode === "docs") {
        const entry = this.root ? docsCache.get(this.docProjKey()) : null;
        if (entry?.index?.items?.length && this.doc.index !== entry.index) { this.doc.index = entry.index; this.doc.rev++; }
      }
      cx.spawn(async cx => {
        await cx.sleep(0);
        if (shared("file-explorer.switchMode")?.at === switchReq.at) setShared("file-explorer.switchMode", null);
        if (targetMode === "docs") this.ensureDocs(cx, { force: false, dirty: false });
      });
    }
    const isDocs = this.doc.mode === "docs";
    let treeRows = [], treeHighlight = shown;
    if (!isDocs) {
      treeHighlight = this.handle.is_focused() ? this.cursor ?? shown ?? this.entries.get("")?.[0]?.name : shown;
      treeRows = this.flatTreeRows(dark);
      this.tree = treeRows.map((r) => r.path);
      this.treeShownSel = treeHighlight;
      if (this.scrollTo) {
        const index = this.tree.indexOf(this.scrollTo);
        if (index >= 0) { this.treeScroll.scroll_to_item(index, "center"); this.scrollTo = null; }
        else if (!this.loading && !this.revealing) {
          this.scrollTo = null;
          cx.spawn(async cx => { await cx.sleep(0); notify({ title: "File is outside the visible tree", body: this.error || "The file is missing or the folder listing reached its limit." }); });
        }
      }
      if (!this.scrollTo && !this.tree.includes(this.cursor)) this.cursor = this.tree.includes(shown) ? shown : this.tree[0] ?? null;
    }
    // Bare in the sheet, as Herdr's own Files: no frame of its own, a 32 px header with no line.
    // A window (`props().overlay`) is never in the sheet; `props().bare` says so outright.
    const p = props(), bare = this.bare = p?.bare === true || (!p?.overlay && inSheet());
    return v_flex().id("files").track_focus(this.handle).on_key_down((e, cx) => this.treeKey(e, cx)).size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).border_1().border_color(t.border))
      // Only while an entry is pressed: every move in the window is a call into the script.
      .when(Boolean(this.drag), el => el
        .on_window_mouse_move((e, cx) => this.follow(e, cx))
        .on_window_mouse_up("left", (_e, cx) => this.ended(cx)))
      // A release is not always seen (outside the window), and a drag left behind would turn a
      // later release into a drop. So every press that is not the one that began the drag ends
      // it too: here (a row's own press comes first, and is this very event), and anywhere else
      // in the window. A window can be pressed with no move seen before it (back from another
      // Space), so this stays beside follow()'s.
      .on_mouse_down("left", (e, cx) => { const d = this.drag; if (d && (d.x !== e.position.x || d.y !== e.position.y)) this.still(cx); })
      .on_mouse_down_out((_e, cx) => this.still(cx))
      .child(h_flex().id("files-head").h(bare ? BARE_HEAD : 42).flex_none().px(10).gap(6).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .on_mouse_down("right", () => this.menu())
        .child(h_flex().p(2).rounded(7).bg(t.raised).gap(2).flex_none()
          .child(h_flex().id("files-mode-tree").h(22).px(7).items_center().rounded(5).cursor_pointer().text_size(12)
            .when(!isDocs, el => el.bg(t.selected).text_color(t.foreground).font_semibold())
            .when(isDocs, el => el.text_color(t.muted).hover(st => st.bg(t.hover)))
            .tooltip("文件树视图")
            .on_click((_e, cx) => this.setViewMode("tree", cx))
            .child("Files"))
          .child(h_flex().id("files-mode-docs").h(22).px(7).items_center().rounded(5).cursor_pointer().text_size(12)
            .when(isDocs, el => el.bg(t.selected).text_color(t.foreground).font_semibold())
            .when(!isDocs, el => el.text_color(t.muted).hover(st => st.bg(t.hover)))
            .tooltip("文档归类与搜索")
            .on_click((_e, cx) => this.setViewMode("docs", cx))
            .child("Docs"))
          .child(h_flex().id("files-mode-search").h(22).px(7).items_center().rounded(5).cursor_pointer().text_size(12)
            .text_color(t.muted).hover(st => st.bg(t.hover))
            .tooltip(keyOf(`${SEARCH}.open`) ? `项目全文搜索与替换 (${keyOf(`${SEARCH}.open`)})` : "项目全文搜索与替换")
            .on_click(() => {
              if (this.wideDock) run("layout.select", { stack: "wide-files-body", child: "wide-search" });
              else run(`${SEARCH}.open`);
            })
            .child("Search")))
        .when(Boolean(this.on), el => {
          const mInfo = (machines() ?? []).find((m) => m?.name === this.on);
          const ready = !mInfo || mInfo.layout === "ready";
          // The SSH host chip shared with Agents and Git (hostTint): server icon, one color per host, grey offline.
          const ink = ready ? (t[hostTint(this.on)] ?? t.accent) : t.dim;
          return el.child(h_flex().id("fe-remote-badge").h(18).px(5).gap(3).flex_none().items_center().rounded(5).bg(tint(ink, "1F")).text_size(10.5).font_medium().text_color(ink)
            .tooltip(ready ? `SSH 远程机 ${this.on} · 已连接` : `SSH 远程机 ${this.on} · 未连接 (${mInfo.layout})`)
            .child(svg("mods/workspace-chrome/server.svg").size(10).flex_none())
            .child(this.on));
        })
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12 : 11.5).text_color(t.dim).child(this.root?.split(/[\\/]/).pop() ?? ""))
        .when(!this.on && !isDocs && Boolean(this.root), el => el.child(this.refreshButton(t, "files-refresh")))
        .when(Boolean(active), el => el.child(h_flex().id("files-reveal").size(24).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
          .hover(st => st.bg(t.hover)).tooltip("Reveal active file in Files").on_click((_e, cx) => this.reveal(cx))
          .child(svg("mods/file-explorer/reveal.svg").size(15).text_color(t.muted))))
        .child(h_flex().id("files-open-tab").h(23).px(6).flex_none().items_center().rounded(6).cursor_pointer().text_size(11).text_color(t.muted)
          .hover(st => st.bg(t.hover).text_color(t.foreground))
          .tooltip(this.wideDock ? "收起宽屏左侧目录并停靠回右侧 Files 边栏（保留全部已开文档标签）" : "在宽屏 Files 工作台打开（左侧可调宽目录 + 右侧多文档标签）")
          .on_click(() => run(this.wideDock ? "tabs-names.dock-files" : "tabs-names.open-files-wide"))
          .child(this.wideDock ? "↙ 侧边栏" : "↗ 宽屏")))
      .when(this.pathBarShown(), el => el.child(h_flex().id("fe-remote-path-bar").flex_none().h(28).px(8).gap(4).items_center().border_b(1).border_color(t.border).bg(t.background)
        .child(h_flex().id("fe-remote-up").h(20).px(5).flex_none().items_center().rounded(4).cursor_pointer().text_size(10.5).text_color(t.muted).bg(t.raised).hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("返回上一级目录")
          .on_click((_e, cx) => this.upDir(cx)).child("↑"))
        .child(div().flex_1().min_w(0).child(Input.new(this.remotePathInput).h(21).text_size(11)))
        .child(h_flex().id("fe-remote-go").h(20).px(6).flex_none().items_center().rounded(4).cursor_pointer().text_size(10.5).text_color(t.muted).bg(t.raised).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            const nextDir = this.remotePathInput.value().trim();
            if (nextDir) this.setSpaceDir(this.context?.space, nextDir, cx);
          }).child("跳转"))
        // Locally the header has ↻ already.
        .when(Boolean(this.on), x => x.child(this.refreshButton(t, "fe-remote-refresh")))
        .when(Boolean(this.context?.space && this.spacePathOverrides[this.context.space]), x => x.child(h_flex().id("fe-remote-reset").h(20).px(5).flex_none().items_center().rounded(4).cursor_pointer().text_size(10.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("回到当前 Space 默认目录")
          .on_click((_e, cx) => this.resetSpaceDir(this.context?.space, cx)).child("重置")))))
      .child(isDocs
        ? this.renderDocs(t, active, dark, cx)
        : v_flex().id("files-tree").flex_1().min_h(0).overflow_hidden().border_1().border_color(this.over?.dir === "" ? t.accent : CLEAR).rounded_b(10)
          .on_mouse_down("left", (e) => this.treePress(e))
          .on_mouse_up("left", (_e, cx) => this.still(cx))
          .on_drop((e, cx) => this.dropped(e.paths, "", cx))
          .child(treeRows.length > 0
            ? div().flex_1().w_full().min_h(0).relative().overflow_hidden()
              .child(div().absolute().inset_0().p(5)
                .child(v_virtual_list("files-tree-vlist", treeRows.length, 28, (i) => treeRows[i].path, (range) => {
                  const out = [];
                  for (let i = range.start; i < Math.min(treeRows.length, range.end); i++) {
                    out.push(this.renderTreeRow(t, treeRows[i], treeHighlight));
                  }
                  return out;
                }).track_scroll(this.treeScroll).size_full()
                  .on_item_click((path, cx) => {
                    const r = treeRows.find((x) => x.path === path);
                    if (!r) return;
                    this.cursor = path;
                    this.handle.focus();
                    if (r.entry.dir && this.entering(path)) this.enterDir(path, cx);
                    else if (r.entry.dir) this.toggle(path, cx);
                    else this.open(path);
                    cx.notify();
                  })
                  .on_item_secondary_click((path) => {
                    const r = treeRows.find((x) => x.path === path);
                    if (!r) return;
                    const diff = !r.entry.dir && r.change ? { root: r.git.checkout, path: r.change.path, group: r.change.group } : null;
                    this.menu({ path: r.path, dir: r.entry.dir, diff });
                  })))
              .child(scrollLane("files-tree-vlist"))
            : div().flex_1().p(8).text_size(12).text_color(t.dim).on_mouse_down("right", () => this.menu()).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder")))
          .when(this.limited, el => el.child(div().flex_none().px(8).py(4).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total"))));
  }
}
