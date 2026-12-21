// What the panel does to files, and how its menu and dialogs ask for it.
//
// A menu or a dialog is a short-lived copy of this mod: it is gone before a program it started
// could answer. So it leaves a request in shared state, and the panel, which stays, takes it,
// runs it and reports what went wrong. A request is one of:
//   { op: "move",    root, on, from, to }   paths under root; a rename is a move in place
//   { op: "copy",    root, on, from, dir }  a duplicate next to the original, named as Finder names it
//   { op: "make",    root, on, to, dir }    a new, empty file at `to`, or (dir) a new folder
//   { op: "trash",   root, on, from }
//   { op: "restore", root, on, trashed, to }   out of the Trash again; trashed is absolute
//   { op: "add",     root, on, to, sources }   copies of files from elsewhere on this Mac (absolute
//                                              paths) into the folder `to`: a drop from Finder
//   { op: "paste",   root, on, to }         the same, for the files on the clipboard
//   { op: "pick",    root, on, to }         the same, for files the person picks: the panel opens
//                                           the system's file picker when it takes this
//   { op: "clip",    root, on, from }       onto the clipboard, as a file Finder can paste
//   { op: "open",    app, path, on, dir, repo? }  an external-apps.js choice for an absolute path
//   { op: "enter",   root, on, path }       make the folder `path` (under root) the panel's top folder:
//                                           the Space's directory override, as 跳转 sets it
// `undo: true` on a request marks the reverse of an earlier one (main.js): it only changes the toast.

import { appHome, exec, focused, home, layout, panes, run, shared, setShared, spaces, window } from "herdr";
import * as external from "./external-apps.js";
import { buildRemoteTrashScript, downloadRemoteAndOpenLocal, downloadRemoteToDownloads, parseRemoteTrashOutput, uploadLocalFile } from "./remote-batch.js";
import { daemonBaseUrl, findNodeBin, isWinPlatform, normSlash, openExternalTarget, pathBase, pathParent, pathUnder } from "./platform-runtime.js";

const KEY = "file-explorer.request";
// A request older than this was left by a window that closed before taking it.
const FRESH = 10000;

export const join = (dir, name) => (dir ? `${dir}/${name}` : name);
// A path under an absolute folder: a root of `/` would give `//x` (Herdr's Files, 0.1.19).
export const under = (root, path) => pathUnder(root, path);
export const parent = (path) => {
  const s = normSlash(path);
  return s.includes("/") ? pathParent(s) : "";
};
export const base = (path) => pathBase(path);
export const within = (path, dir) => {
  const p = normSlash(path), d = normSlash(dir).replace(/\/+$/, "");
  return p === d || p.startsWith(`${d}/`);
};

export const isHtml = (path) => /\.html?$/i.test(String(path ?? ""));
const DOCVIEW_PREWARM_RE = /\.(pdf|docx?|docm|dotx?|rtf|odt|pptx?|pptm|ppsx?|odp|xlsx?|xlsm|xlsb|ods|hwp|hwpx|hml)$/i;
const PENDING_WORKSPACE_MS = 1500;

function fetchWithTimeout(url, init, ms = 1200, sleepFn = null) {
  const ac = typeof AbortController === "function" ? new AbortController() : null;
  const req = fetch(url, { ...init, ...(ac ? { signal: ac.signal } : {}) });
  req.catch(() => {});
  if (typeof sleepFn !== "function" || !(ms > 0)) return req;
  return Promise.race([req, sleepFn(ms).then(() => { try { ac?.abort(); } catch {} })]);
}

function speculativePreloadFile(path, on, sp, sleepFn = null) {
  try {
    if (!on && isHtml(path)) {
      const d = shared("web.daemon");
      if (d?.port && d?.token) {
        fetchWithTimeout(
          `http://127.0.0.1:${d.port}/preload`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-webview-token": String(d.token) },
            body: JSON.stringify({ file: path, ...(sp?.folder ? { readRoot: sp.folder } : {}) }),
          },
          1200,
          sleepFn,
        ).catch(() => {});
      }
      return;
    }
    if (DOCVIEW_PREWARM_RE.test(String(path ?? ""))) {
      const dv = shared("docview.daemon");
      if (dv?.port && dv?.token) {
        fetchWithTimeout(
          `${daemonBaseUrl(dv)}/prewarm`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-docview-token": String(dv.token) },
            body: JSON.stringify({ paths: [on ? { path, on } : path] }),
          },
          1500,
          sleepFn,
        ).catch(() => {});
      }
    }
  } catch {}
}

function enterWideFilesOnOpen(sp) {
  if (!sp?.id) return;
  try {
    const curW = shared("file-editor.wideTree");
    if (!curW || !curW[sp.id]) {
      setShared("file-editor.wideTree", { ...(curW && typeof curW === "object" ? curW : {}), [sp.id]: true });
    }
    const root = layout();
    const findNode = (n, id) => {
      if (!n || typeof n !== "object") return null;
      if (n.id === id) return n;
      for (const c of n.children ?? []) { const h = findNode(c, id); if (h) return h; }
      return null;
    };
    const rightPanel = findNode(root, "panel");
    if (rightPanel && !rightPanel.hidden) run("layout.hide", { id: "panel" });
    const widePanel = findNode(root, "wide-files-panel");
    if (widePanel && widePanel.hidden) run("layout.show", { id: "wide-files-panel" });
  } catch {}
}

function findFilesWorkspaceTab(sp) {
  if (!sp || !Array.isArray(sp.tabs)) return null;
  const tabIds = new Set(sp.tabs.map((t) => t.id));
  const tracked = shared("herdr.toolTabs")?.[`${sp.id}\neditor`];
  if (tracked && tabIds.has(tracked)) return tracked;
  const live = panes().find((p) => p.mod === "file-editor" && tabIds.has(p.tab));
  if (live) return live.tab;
  const named = sp.tabs.find((t) => t.name === "Files" && !(Array.isArray(t.terminals) && t.terminals.length > 0));
  return named?.id ?? null;
}

// Open any workspace document (code, Markdown, PDF, Office, Excel, image, local HTML) inside the
// Space's single outer `Files` tab A, managed as internal multi-tabs in strip B.
export function openWorkspaceFile({ path, on = null, select = null, forceEditor = false, sleep = null }) {
  if (!path) return;
  const sp = spaces().find((s) => s.active);
  if (!forceEditor && !select && isHtml(path) && !on && !sp?.machine) {
    const eng = String(shared("web.engine") || "auto");
    if (shared("web.openPolicy") === "external" || eng === "external") {
      openExternalTarget(path, { exec, platform: window()?.platform ?? "macos", browserCfg: shared("web.externalBrowser") });
      return;
    }
  }
  // Fire t=0ms speculative preload (/preload for HTML, /prewarm for PDF/Office/Excel) BEFORE tab switch!
  if (!forceEditor) speculativePreloadFile(path, on, sp, sleep);
  // 1A: Entering Files workspace from sidebar auto-docks directory to left wide-files-panel & hides right sidebar (zero duplicate dirs).
  enterWideFilesOnOpen(sp);
  const now = Date.now();
  const existing = findFilesWorkspaceTab(sp);
  if (existing) {
    setShared("file-editor.open", {
      space: sp?.id ?? null, tab: existing, path, on: on ?? null,
      select: select ?? null, forceEditor: Boolean(forceEditor), at: now,
    });
    run("tab.select", { id: existing });
    return;
  }
  const pend = shared("herdr.pendingFilesWorkspace");
  if (sp?.id && pend && pend.space === sp.id && now - (pend.at || 0) < PENDING_WORKSPACE_MS) {
    const curQ = Array.isArray(shared("herdr.fileOpenQueue")) ? shared("herdr.fileOpenQueue") : [];
    setShared("herdr.fileOpenQueue", [...curQ, {
      space: sp.id, path, on: on ?? null, select: select ?? null, forceEditor: Boolean(forceEditor), at: now,
    }]);
    return;
  }
  if (sp?.id) setShared("herdr.pendingFilesWorkspace", { space: sp.id, at: now });
  run("tab.new", {
    name: "Files",
    space: sp?.id,
    mod: "file-editor",
    props: {
      workspace: sp?.id ?? null,
      open: { path, on: on ?? null, select: select ?? null, forceEditor: Boolean(forceEditor) },
      ...(on ? { on } : {}),
      ...(sp?.folder ? { root: sp.folder } : {}),
    },
  });
}

// The editor and diff viewer each keep one pane per tab and read a request from shared state.
export function openPane(mod, tab, request) {
  if (!tab) return;
  const selected = focused()?.pane, here = panes().filter(p => p.tab === tab);
  const existing = here.find(p => p.mod === mod), beside = here.find(p => p.pane === selected) ?? here[0];
  if (!beside) return;
  setShared(`${mod}.open`, { ...request, tab, at: Date.now() });
  if (existing) run("pane.focus", { pane: existing.pane });
  else run("pane.split", { pane: beside.pane, direction: "right", mod, props: { tab } });
}

export function request(r) {
  setShared(KEY, { ...r, at: Date.now() });
}

export const waiting = () => Boolean(shared(KEY));

// The waiting request, taken: nobody else gets it.
export function take() {
  const r = shared(KEY);
  if (!r) return null;
  setShared(KEY, null);
  return Date.now() - (r.at ?? 0) < FRESH ? r : null;
}

// Why a name can't be used: null when it can, "" when there is nothing to say yet.
export function nameError(name) {
  if (!name) return "";
  if (name === "." || name === "..") return "That name is reserved";
  if (name.includes("/")) return "A name can't contain a slash";
  if (/[\x00-\x1f\x7f]/.test(name)) return "A name can't contain control characters";
  return null;
}

// Never onto something else: 17. Only a change of case ($3) may find its target there, and
// only as the same file (`-ef`), which is what it finds where names ignore case.
const MOVE = 'if { [ -e "$2" ] || [ -L "$2" ]; } && ! { [ "$3" = case ] && [ "$1" -ef "$2" ]; }; then exit 17; fi; [ -e "$1" ] || [ -L "$1" ] || exit 18; mv -- "$1" "$2"';

// A new, empty file at $1, or a folder ($3 = dir), in the folder $2 (gone: 20). Never onto
// something else (17): the check is for the message, and `mkdir` and the no-clobber create are
// what hold if a name is taken in between.
const MAKE = 'if [ -e "$1" ] || [ -L "$1" ]; then exit 17; fi; [ -d "$2" ] || exit 20; if [ "$3" = dir ]; then mkdir -- "$1"; else ( set -C; : > "$1" ); fi';

// A copy of $1 in the folder $2, never onto something else. The name is $3 + " copy" + $4, then
// " copy 2", " copy 3"… from $5 on, and the free one is claimed here ($5 = 0: the name itself or
// nothing, 17). Claiming is `mkdir` or a no-clobber create, so two copies at once can't pick the
// same name. Prints the name used. A copy that fails is removed: it was made here. A folder is
// never copied into itself (22), wherever links make that happen.
const COPY = 'src=$1; dir=$2; stem=$3; ext=$4; n=$5; '
  + '[ -e "$src" ] || [ -L "$src" ] || exit 18; [ -d "$dir" ] || exit 20; '
  + 'folder() { [ -d "$src" ] && [ ! -L "$src" ]; }; '
  + 'if folder; then a=$(cd "$src" && pwd -P) && b=$(cd "$dir" && pwd -P) || exit 21; case "$b/" in "$a"/*) exit 22;; esac; fi; '
  + 'while :; do case $n in 0) name=$stem$ext;; 1) name="$stem copy$ext";; *) name="$stem copy $n$ext";; esac; t=$dir/$name; '
  + 'if folder; then mkdir "$t" 2>/dev/null && break; else ( set -C; : > "$t" ) 2>/dev/null && break; fi; '
  + '[ -e "$t" ] || [ -L "$t" ] || exit 19; [ "$n" = 0 ] && exit 17; n=$((n+1)); [ "$n" -gt 999 ] && exit 19; done; '
  + 'if folder; then cp -pPR "$src/." "$t"; else cp -pPR "$src" "$t"; fi || { rm -rf "$t"; exit 21; }; printf %s "$name"';
// A big folder takes a while to copy; this is the most `exec` allows.
const COPY_TIMEOUT = 600000;

// How a duplicate of `name` is named: { stem, ext, n }, for COPY. "a.txt" gives "a copy.txt",
// and "a copy.txt" gives "a copy 2.txt". A folder, like a dotfile, is all name.
export function copyName(name, dir) {
  const dot = dir ? -1 : name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
  const again = /^(.+) copy(?: (\d+))?$/.exec(stem);
  return again ? { stem: again[1], ext, n: Number(again[2] ?? 1) + 1 } : { stem, ext, n: 1 };
}

// Where `trash -v` says it put the file: the line is `# Moved "<from>" to "<where>"`.
function trashedPath(out) {
  const line = out.split("\n").find((l) => l.startsWith('# Moved "') && l.endsWith('"')) ?? "";
  const at = line.lastIndexOf('" to "');
  const path = at < 0 ? "" : line.slice(at + 6, -1);
  return path.startsWith("/") ? path : null;
}

// Trash works locally on macOS (/usr/bin/trash), locally on Windows (~/.herdr-trash), AND remotely via soft-trash.
export const canTrash = (on) => Boolean(on) || window()?.platform === "macos" || window()?.platform === "windows";
export const canShare = (on) => !on && window()?.platform === "macos";

// Files on the clipboard, as Finder puts them there and takes them: `write <path>…` replaces
// what it holds, anything else prints the paths it holds as JSON. Text is not enough for this,
// and AppKit is reached through `osascript`, which asks no other app for anything.
const CLIP = 'ObjC.import("AppKit"); function run(argv) { const pb = $.NSPasteboard.generalPasteboard; '
  + 'if (argv[0] === "write") { pb.clearContents; const urls = $.NSMutableArray.alloc.init; '
  + 'for (const p of argv.slice(1)) urls.addObject($.NSURL.fileURLWithPath(p)); return String(pb.writeObjects(urls)); } '
  + 'const urls = pb.readObjectsForClassesOptions($.NSArray.arrayWithObject($.NSURL), $()), out = []; '
  + 'for (let i = 0; i < (urls.isNil() ? 0 : urls.count); i++) { const u = urls.objectAtIndex(i); if (u.isFileURL) out.push(ObjC.unwrap(u.path)); } '
  + 'return JSON.stringify(out); }';
const clip = (...args) => exec("osascript", ["-l", "JavaScript", "-e", CLIP, ...args]);

// The files on the clipboard: { paths } (absolute), or { error }.
export async function clipboardFiles() {
  try {
    const done = await clip("read");
    if (done.code !== 0) return { error: done.stderr.trim() || "The clipboard could not be read" };
    const paths = JSON.parse(done.stdout);
    return { paths: Array.isArray(paths) ? paths.filter((p) => typeof p === "string" && p.startsWith("/")) : [] };
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}

// Runs a request. Resolves with { error }, or with what it made: { name } for a copy,
// { trashed } (where it is in the Trash, when `trash` said) for a trash, else {}.
// "add" is run one source at a time, as { op: "add", root, on, to, source }; "paste" and "pick"
// are the panel's to turn into that (main.js).
export async function perform(r) {
  try {
    if (r.op === "open") return await external.open(r.app, r);
    const abs = (path) => under(r.root, path);
    const taken = (path) => ({ error: `“${base(path)}” already exists in ${parent(path) || "the top folder"}` });
    const localWin = !r.on && isWinPlatform(window()?.platform);
    const runWinFs = async (args, timeout = 15000) => {
      const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: window()?.platform });
      if (!node) return { code: 1, stdout: "", stderr: "Node.js not found" };
      return exec(node, [`${appHome()}/mods/file-explorer/fs-ops.mjs`, ...args], { timeout });
    };
    if (r.op === "move") {
      const recase = r.from !== r.to && r.from.toLowerCase() === r.to.toLowerCase() && parent(r.from) === parent(r.to);
      const done = localWin
        ? await runWinFs(["move", abs(r.from), abs(r.to), recase ? "case" : "move"])
        : await exec("sh", ["-c", MOVE, "file-explorer", abs(r.from), abs(r.to), recase ? "case" : "move"], { on: r.on });
      if (done.code === 17) return taken(r.to);
      if (done.code === 18) return { error: `“${base(r.from)}” is no longer there` };
      return done.code === 0 ? {} : { error: done.stderr.trim() || "It could not be moved" };
    }
    if (r.op === "copy" || r.op === "add") {
      // A duplicate goes next to the original under a new name; an added file keeps its name.
      const add = r.op === "add", from = add ? r.source : abs(r.from), name = base(from);
      if (add && !canShare(r.on)) return { error: "Only folders on this Mac can take files from it" };
      const { stem, ext, n } = add ? { stem: name, ext: "", n: 0 } : copyName(name, r.dir);
      const into = add ? (r.to ? abs(r.to) : r.root) : parent(from);
      const done = localWin
        ? await runWinFs(["copy", from, into, stem, ext, String(n)], COPY_TIMEOUT)
        : await exec("sh", ["-c", COPY, "file-explorer", from, into, stem, ext, String(n)], { on: r.on, timeout: COPY_TIMEOUT });
      if (done.code === 17) return taken(join(r.to, name));
      if (done.code === 18) return { error: `“${name}” is no longer there` };
      if (done.code === 19) return { error: "No free name could be made for the copy" };
      if (done.code === 20) return { error: "The folder it was going to is no longer there" };
      if (done.code === 22) return { error: "A folder can't be copied into itself" };
      return done.code === 0 ? { name: done.stdout } : { error: done.stderr.trim() || "It could not be copied" };
    }
    if (r.op === "make") {
      const done = localWin
        ? await runWinFs(["make", abs(r.to), parent(abs(r.to)), r.dir ? "dir" : "file"])
        : await exec("sh", ["-c", MAKE, "file-explorer", abs(r.to), parent(abs(r.to)), r.dir ? "dir" : "file"], { on: r.on });
      if (done.code === 17) return taken(r.to);
      if (done.code === 20) return { error: "The folder it was going to is no longer there" };
      return done.code === 0 ? {} : { error: done.stderr.trim() || "It could not be created" };
    }
    if (r.op === "clip") {
      if (!canShare(r.on)) return { error: "Only files on this Mac can go on its clipboard" };
      const done = await clip("write", abs(r.from));
      return done.code === 0 && done.stdout.trim() === "true" ? {} : { error: done.stderr.trim() || "The clipboard didn't take it" };
    }
    if (r.op === "trash") {
      if (r.on) {
        const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        const done = await exec("sh", ["-c", buildRemoteTrashScript(), "file-explorer-trash", abs(r.from), nonce], { on: r.on, timeout: 15000 });
        if (done.code === 18) return { error: `“${base(r.from)}” is no longer there` };
        return done.code === 0 ? { trashed: parseRemoteTrashOutput(done.stdout) } : { error: done.stderr.trim() || "Could not move to remote trash" };
      }
      if (localWin) {
        const done = await runWinFs(["trash", abs(r.from), home()]);
        if (done.code === 18) return { error: `“${base(r.from)}” is no longer there` };
        return done.code === 0 ? { trashed: done.stdout.trim() || null } : { error: done.stderr.trim() || "It could not be moved to Trash" };
      }
      if (!canTrash(r.on)) return { error: "Only files on this Mac can go to the Trash" };
      // The system's own, by its path: another `trash` on the PATH may not take `-v`, or not as this.
      const done = await exec("/usr/bin/trash", ["-v", abs(r.from)]);
      return done.code === 0 ? { trashed: trashedPath(`${done.stdout}\n${done.stderr}`) } : { error: done.stderr.trim() || "It could not be moved to the Trash" };
    }
    const remoteIoOpts = async () => {
      const plat = window()?.platform;
      const node = isWinPlatform(plat) ? await findNodeBin({ exec, home: home(), appHome: appHome(), platform: plat }) : null;
      return { platform: plat, appHome: appHome(), home: home(), node };
    };
    if (r.op === "download" && r.on) {
      const dst = await downloadRemoteToDownloads(r.on, abs(r.from), exec, home(), await remoteIoOpts());
      return { note: `已下载到 ${dst}` };
    }
    if (r.op === "open-local" && r.on) {
      await downloadRemoteAndOpenLocal(r.on, abs(r.from), exec, appHome(), await remoteIoOpts());
      return { note: `已用本机默认软件打开 ${base(r.from)}` };
    }
    if (r.op === "upload" && r.on && r.source) {
      const into = r.to ? abs(r.to) : r.root;
      return await uploadLocalFile(r.source, r.on, into, exec, await remoteIoOpts());
    }
    if (r.op === "restore") {
      const done = localWin
        ? await runWinFs(["restore", r.trashed, abs(r.to)])
        : await exec("sh", ["-c", MOVE, "file-explorer", r.trashed, abs(r.to), "move"], { on: r.on });
      if (done.code === 17) return taken(r.to);
      if (done.code === 18) return { error: `“${base(r.to)}” is no longer in the Trash` };
      return done.code === 0 ? {} : { error: done.stderr.trim() || "It could not be put back" };
    }
    return { error: `Unknown request “${r.op}”` };
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}
