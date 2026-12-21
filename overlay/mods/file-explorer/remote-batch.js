// Pure & 1-RTT remote file-explorer helpers: fast dir batching, speculative child prefetch,
// lightweight async git status, reversible ~/.herdr-trash/ soft-trash, and streaming download/upload.
import { randomBytes } from "crypto";

export function makeBoundary() {
  return `HERDR_FE_${randomBytes(16).toString("hex")}`;
}

export const PREFETCH_SKIP_DIRS = new Set([
  ".git", "node_modules", "build", "dist", "target", ".venv", "venv",
  ".cache", "__pycache__", ".next", ".nuxt", "vendor", ".Trash", "Library",
  "DerivedData", "Pods",
]);

// Strict Space-following location resolver for Files:
// - Active local Space -> on = null, local cwd (never leaks stale SSH focused() or held state)
// - Active SSH Space   -> on = space.machine, SSH cwd (never leaks stale local Mac focused().cwd)
// - Optional per-Space remote directory override (spaceDirOverrides[space.id]) stays scoped to that Space only.
export function resolveSpaceLocationForFiles({
  space = null,
  focused = null,
  allPanes = [],
  heldByTab = null,
  lastSpaceLoc = null,
  spaceDirOverrides = null,
} = {}) {
  const spaceMachine = space?.machine ?? null;
  const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
  const rawPane = focused?.pane ? (allPanes ?? []).find((p) => p.pane === focused.pane) : null;
  const pane = rawPane && tabIds.has(rawPane.tab) ? rawPane : null;
  const focusInSpace = Boolean(focused?.tab && tabIds.has(focused.tab));

  if (space?.id && spaceDirOverrides && typeof spaceDirOverrides[space.id] === "string" && spaceDirOverrides[space.id]) {
    return { cwd: spaceDirOverrides[space.id], on: spaceMachine, space: space.id };
  }

  if (pane?.mod) {
    const keep = heldByTab?.get?.(pane.tab) ?? lastSpaceLoc?.get?.(space?.id);
    if (keep && (keep.on ?? null) === spaceMachine) return keep;
  }

  const isLayoutTerminal = focused?.pane === null && typeof focused?.terminal === "string";
  const on = isLayoutTerminal
    ? (focused.terminal.includes("/") ? focused.terminal.split("/")[0] : null)
    : spaceMachine;

  const sameMachine = on === spaceMachine;
  const termPanes = (allPanes ?? []).filter((p) => p.terminal && p.cwd && tabIds.has(p.tab));
  const tabTerm = pane?.tab ? termPanes.find((p) => p.tab === pane.tab) : (focusInSpace ? termPanes.find((p) => p.tab === focused.tab) : null);
  const spaceTerm = tabTerm ?? termPanes[0] ?? null;

  const cwd = isLayoutTerminal
    ? (focused?.cwd || (sameMachine ? spaceTerm?.cwd || space?.folder : null) || null)
    : (pane?.cwd || (focusInSpace ? focused?.cwd : null) || spaceTerm?.cwd || space?.folder || null);

  const at = { cwd, on, space: space?.id };
  if (pane && !pane.mod && cwd) {
    heldByTab?.set?.(pane.tab, at);
    if (space?.id) lastSpaceLoc?.set?.(space.id, at);
  }
  return at;
}

// An absolute folder's parent, for ↑: `/` stays `/`, and a Windows drive's top stays `C:\`.
export function parentDir(dir) {
  const cur = String(dir ?? "").replace(/[\\/]+$/, "");
  const at = Math.max(cur.lastIndexOf("/"), cur.lastIndexOf("\\"));
  const up = at > 0 ? cur.slice(0, at) : at === 0 ? "/" : cur;
  return /^[A-Za-z]:$/.test(up) ? `${up}\\` : up || "/";
}

// 1-RTT POSIX sh script: lists requested folders (up to $3 entries each) with ZERO git status blocking.
// Args: $1 = boundary, $2 = root, $3 = perDirLimit, $4..$N = relative folder paths ("." for root).
export function buildBatchDirsScript() {
  return `B=$1; ROOT=$2; LIMIT=$3; shift 3
[ -d "$ROOT" ] || { echo "Not a directory: $ROOT" >&2; exit 2; }
for arg do
  if [ "$arg" = "." ] || [ -z "$arg" ]; then dir="$ROOT"; rel=""; else dir="$ROOT/$arg"; rel="$arg"; fi
  printf '\\n%s:DIR:%s\\n' "$B" "$rel"
  if [ -d "$dir" ]; then
    n=0
    for p in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
      [ -e "$p" ] || [ -L "$p" ] || continue
      name=\${p##*/}
      [ "$name" = .git ] && continue
      kind=f
      if [ -d "$p" ]; then
        kind=d
        if [ -d "$p/.git" ] || [ -f "$p/.git" ]; then kind=g; fi
      fi
      printf '%s\\0%s\\0' "$kind" "$name"
      n=$((n+1)); [ "$n" -gt "$LIMIT" ] && break
    done
  else
    printf '__MISSING__'
  fi
done
printf '\\n%s:END\\n' "$B"`;
}

export function parseBatchDirsOutput(stdout, boundary) {
  const dirs = new Map();
  const text = String(stdout ?? "");
  const marker = `\n${boundary}:`;
  const parts = text.split(marker);
  for (let i = 1; i < parts.length; i++) {
    const chunk = parts[i];
    const nl = chunk.indexOf("\n");
    if (nl < 0) continue;
    const header = chunk.slice(0, nl);
    const body = chunk.slice(nl + 1);
    if (header === "END") break;
    if (header.startsWith("DIR:")) {
      const rel = header.slice(4);
      if (body === "__MISSING__") {
        dirs.set(rel, null);
        continue;
      }
      const fields = body.split("\0");
      const out = [];
      for (let j = 0; j + 1 < fields.length; j += 2) {
        if (!fields[j + 1]) continue;
        out.push({ name: fields[j + 1], dir: fields[j] !== "f", gitMarker: fields[j] === "g" });
      }
      dirs.set(rel, out);
    }
  }
  return dirs;
}

export async function batchListDirsRemote(root, relFolders, on, execFn, { perDirLimit = 500, includeRoot = true } = {}) {
  const boundary = makeBoundary();
  const extra = [...new Set((relFolders ?? []).filter((f) => typeof f === "string" && f && f !== "."))];
  const rels = includeRoot ? [".", ...extra] : (extra.length ? extra : ["."]);
  const cap = Math.max(1, Number(perDirLimit) || 500);
  const r = await execFn("sh", ["-c", buildBatchDirsScript(), "files-dirs", boundary, root, String(cap), ...rels], { on, timeout: 20000 });
  if (r.code !== 0) throw new Error(r.stderr?.trim() || "Cannot list remote folder");
  return parseBatchDirsOutput(r.stdout, boundary);
}

// 1-RTT speculative prefetch of up to maxDirs visible child folders (skips heavy/ignored dirs; 0 execs when empty).
export async function batchPrefetchChildren(root, childDirs, on, execFn, { maxDirs = 16, perDirLimit = 300 } = {}) {
  const targets = [];
  const seen = new Set();
  for (const raw of (childDirs ?? [])) {
    if (typeof raw !== "string") continue;
    const rel = raw.replace(/^\/+|\/+$/g, "");
    if (!rel || rel === "." || seen.has(rel)) continue;
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    if (PREFETCH_SKIP_DIRS.has(base)) continue;
    seen.add(rel);
    targets.push(rel);
    if (targets.length >= maxDirs) break;
  }
  if (!targets.length) return new Map();
  return batchListDirsRemote(root, targets, on, execFn, { perDirLimit, includeRoot: false });
}

// 1-RTT lightweight remote git status (NO --ignored=matching, avoiding 49KB/+1.1s remote stalls).
export function buildGitStatusRemoteScript() {
  return `B=$1; ROOT=$2
printf '\\n%s:GITROOT\\n' "$B"
top=$(git -C "$ROOT" rev-parse --show-toplevel 2>/dev/null || true)
printf '%s' "$top"
printf '\\n%s:GITSTATUS\\n' "$B"
if [ -n "$top" ]; then
  git -C "$top" --no-optional-locks status --porcelain=v2 -z --untracked-files=normal 2>/dev/null || true
fi
printf '\\n%s:END\\n' "$B"`;
}

export function parseGitStatusRemoteOutput(stdout, boundary) {
  let gitRoot = null;
  let gitStatus = "";
  const text = String(stdout ?? "");
  const marker = `\n${boundary}:`;
  const parts = text.split(marker);
  for (let i = 1; i < parts.length; i++) {
    const chunk = parts[i];
    const nl = chunk.indexOf("\n");
    if (nl < 0) continue;
    const header = chunk.slice(0, nl);
    const body = chunk.slice(nl + 1);
    if (header === "END") break;
    if (header === "GITROOT") gitRoot = body.trim() || null;
    else if (header === "GITSTATUS") gitStatus = body;
  }
  return { gitRoot, gitStatus };
}

export async function batchGitStatusRemote(root, on, execFn) {
  const boundary = makeBoundary();
  const r = await execFn("sh", ["-c", buildGitStatusRemoteScript(), "files-git", boundary, root], { on, timeout: 15000 });
  if (r.code !== 0) return { gitRoot: null, gitStatus: "" };
  return parseGitStatusRemoteOutput(r.stdout, boundary);
}

// 1-RTT combined POSIX sh script (retained for callers/tests; uses lightweight git status without --ignored=matching).
// Args: $1 = boundary, $2 = root, $3..$N = relative expanded folder paths ("." for root so no empty arg crosses RPC).
export function buildBatchTreeScript() {
  return `B=$1; ROOT=$2; shift 2
[ -d "$ROOT" ] || { echo "Not a directory: $ROOT" >&2; exit 2; }
for arg do
  if [ "$arg" = "." ] || [ -z "$arg" ]; then dir="$ROOT"; rel=""; else dir="$ROOT/$arg"; rel="$arg"; fi
  printf '\\n%s:DIR:%s\\n' "$B" "$rel"
  if [ -d "$dir" ]; then
    n=0
    for p in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
      [ -e "$p" ] || [ -L "$p" ] || continue
      name=\${p##*/}
      [ "$name" = .git ] && continue
      kind=f
      if [ -d "$p" ]; then
        kind=d
        if [ -d "$p/.git" ] || [ -f "$p/.git" ]; then kind=g; fi
      fi
      printf '%s\\0%s\\0' "$kind" "$name"
      n=$((n+1)); [ "$n" -gt 500 ] && break
    done
  else
    printf '__MISSING__'
  fi
done
printf '\\n%s:GITROOT\\n' "$B"
top=$(git -C "$ROOT" rev-parse --show-toplevel 2>/dev/null || true)
printf '%s' "$top"
printf '\\n%s:GITSTATUS\\n' "$B"
if [ -n "$top" ]; then
  git -C "$top" --no-optional-locks status --porcelain=v2 -z --untracked-files=normal 2>/dev/null || true
fi
printf '\\n%s:END\\n' "$B"`;
}

export function parseBatchTreeOutput(stdout, boundary) {
  const dirs = new Map();
  let gitRoot = null;
  let gitStatus = "";
  const text = String(stdout ?? "");
  const marker = `\n${boundary}:`;
  const parts = text.split(marker);
  for (let i = 1; i < parts.length; i++) {
    const chunk = parts[i];
    const nl = chunk.indexOf("\n");
    if (nl < 0) continue;
    const header = chunk.slice(0, nl);
    const body = chunk.slice(nl + 1);
    if (header === "END") break;
    if (header === "GITROOT") {
      const trimmed = body.trim();
      gitRoot = trimmed || null;
      continue;
    }
    if (header === "GITSTATUS") {
      gitStatus = body;
      continue;
    }
    if (header.startsWith("DIR:")) {
      const rel = header.slice(4);
      if (body === "__MISSING__") {
        dirs.set(rel, null);
        continue;
      }
      const fields = body.split("\0");
      const out = [];
      for (let j = 0; j + 1 < fields.length; j += 2) {
        if (!fields[j + 1]) continue;
        out.push({ name: fields[j + 1], dir: fields[j] !== "f", gitMarker: fields[j] === "g" });
      }
      dirs.set(rel, out);
    }
  }
  return { dirs, gitRoot, gitStatus };
}

export async function batchRefreshRemote(root, relFolders, on, execFn) {
  const boundary = makeBoundary();
  const rels = [".", ...new Set((relFolders ?? []).filter((f) => typeof f === "string" && f && f !== "."))];
  const r = await execFn("sh", ["-c", buildBatchTreeScript(), "files-batch", boundary, root, ...rels], { on, timeout: 25000 });
  if (r.code !== 0) throw new Error(r.stderr?.trim() || "Cannot list remote folder");
  return parseBatchTreeOutput(r.stdout, boundary);
}

// Reversible remote soft-trash into ~/.herdr-trash/<ts>-<rand>/<basename> so Undo restore works identically to macOS Trash.
export function buildRemoteTrashScript() {
  return `src=$1; nonce=$2
[ -e "$src" ] || [ -L "$src" ] || exit 18
base=\${src##*/}
tdir="\${HOME:-/tmp}/.herdr-trash/$nonce"
mkdir -p "$tdir" || exit 1
dst="$tdir/$base"
mv -- "$src" "$dst" || exit 1
printf '%s' "$dst"`;
}

export function parseRemoteTrashOutput(stdout) {
  const p = String(stdout ?? "").trim();
  return p.startsWith("/") ? p : null;
}

const isWinOpt = (opts) => opts?.platform === "windows" || opts?.platform === "win32" || (!opts?.platform && typeof process !== "undefined" && process.platform === "win32");

// 1-RTT streaming binary download from remote machine to local file (zero Base64).
export async function downloadRemoteFile(on, remotePath, localDest, execFn, opts = {}) {
  let r;
  if (isWinOpt(opts) && opts.node && opts.appHome) {
    r = await execFn(opts.node, [`${opts.appHome}/mods/file-editor/hc-stream.mjs`, "get", on, remotePath, localDest], { timeout: 130000 });
  } else {
    // Do not mkdir localDest via the mod's fs/promises: Herdr grants fs writes only to the
    // mod data root, so Downloads is rejected with "outside every granted write root".
    // The local shell runs as the user (same path as move/copy) and creates the destination.
    r = await execFn("sh", [
      "-c",
      'HC=$(command -v hc 2>/dev/null || echo "$HOME/.local/bin/hc"); [ -x "$HC" ] || exit 127; '
      + 'dst=$3; d=${dst%/*}; [ "$d" = "$dst" ] && d=.; [ -z "$d" ] && d=/; mkdir -p "$d" || exit 1; '
      + 'tmp="$dst.herdr-dl.$$"; "$HC" exec --on "$1" --timeout 120 -- cat -- "$2" > "$tmp" '
      + '&& mv -f "$tmp" "$dst" || { rm -f "$tmp"; exit 1; }',
      "files-download",
      on,
      remotePath,
      localDest,
    ], { timeout: 130000 });
  }
  if (r.code !== 0) throw new Error(r.stderr?.trim() || "Remote download failed");
  return localDest;
}

export async function downloadRemoteToDownloads(on, remotePath, execFn, homeDir, opts = {}) {
  const name = remotePath.split("/").filter(Boolean).pop() || "download";
  let pick;
  if (isWinOpt(opts) && opts.node && opts.appHome) {
    pick = await execFn(opts.node, [`${opts.appHome}/mods/file-editor/hc-stream.mjs`, "pick-dl", homeDir, name], { timeout: 5000 });
  } else {
    pick = await execFn("sh", [
      "-c",
      'dir="$2/Downloads"; mkdir -p "$dir"; b="${1%.*}"; e="${1##*.}"; [ "$b" = "$1" ] && e="" || e=".$e"; d="$dir/$1"; n=1; while [ -e "$d" ]; do d="$dir/$b ($n)$e"; n=$((n+1)); done; printf %s "$d"',
      "pick-dl",
      name,
      homeDir,
    ], { timeout: 5000 });
  }
  const dst = pick.stdout.trim();
  if (pick.code !== 0 || !dst) throw new Error("Cannot allocate Downloads path");
  await downloadRemoteFile(on, remotePath, dst, execFn, opts);
  return dst;
}

export async function downloadRemoteAndOpenLocal(on, remotePath, execFn, appHomeDir, opts = {}) {
  const name = remotePath.split("/").filter(Boolean).pop() || "file";
  const safe = name.replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, "_");
  const cacheDir = `${appHomeDir}/data/file-explorer/remote-open`;
  const dst = `${cacheDir}/${Date.now().toString(36)}-${safe}`;
  const effOpts = { ...opts, appHome: opts.appHome || appHomeDir };
  await downloadRemoteFile(on, remotePath, dst, execFn, effOpts);
  let r;
  if (isWinOpt(effOpts)) {
    const winTarget = dst.replace(/\//g, "\\");
    r = await execFn("cmd.exe", ["/c", "start", "", winTarget], { timeout: 5000 });
  } else {
    r = await execFn("open", [dst], { timeout: 5000 });
  }
  if (r.code !== 0) throw new Error(r.stderr?.trim() || "Open failed");
  return dst;
}

// 1-RTT streaming binary upload from local file to remote destination (no-clobber).
export async function uploadLocalFile(localPath, on, remoteDir, execFn, opts = {}) {
  const name = String(localPath || "").replace(/\\/g, "/").split("/").filter(Boolean).pop() || "file";
  const remoteDest = `${remoteDir.endsWith("/") ? remoteDir : remoteDir + "/"}${name}`;
  let r;
  if (isWinOpt(opts) && opts.node && opts.appHome) {
    r = await execFn(opts.node, [`${opts.appHome}/mods/file-editor/hc-stream.mjs`, "upload", on, remoteDest, localPath], { timeout: 130000 });
  } else {
    r = await execFn("sh", [
      "-c",
      'HC=$(command -v hc 2>/dev/null || echo "$HOME/.local/bin/hc"); [ -x "$HC" ] || exit 127; "$HC" exec --stdin --on "$1" --timeout 120 -- sh -c \'[ -e "$1" ] && exit 17; tmp="$1.herdr-up.$$"; cat > "$tmp" && mv -f "$tmp" "$1" || { rm -f "$tmp"; exit 1; }\' up "$2" < "$3"',
      "files-upload",
      on,
      remoteDest,
      localPath,
    ], { timeout: 130000 });
  }
  if (r.code === 17) throw new Error(`“${name}” already exists on ${on}`);
  if (r.code !== 0) throw new Error(r.stderr?.trim() || "Remote upload failed");
  return { name, path: remoteDest };
}

// SSH host chip color: one theme color per host, the same as Agents (mark-agents-unread/host.js).
export const HOST_TINTS = ["ansi4", "ansi5", "ansi6", "ansi3"];
export function hostTint(name) {
  let h = 2166136261;
  for (const ch of String(name ?? "")) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return HOST_TINTS[h % HOST_TINTS.length];
}
