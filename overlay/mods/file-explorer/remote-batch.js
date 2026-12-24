// Pure & 1-RTT remote file-explorer helpers: fast dir batching, speculative child prefetch,
// lightweight async git status, reversible ~/.herdr-trash/ soft-trash, and streaming download/upload.
import { randomBytes } from "crypto";

export function makeBoundary() {
  return `HERDR_FE_${randomBytes(16).toString("hex")}`;
}

export const REMOTE_FRESH_TTL_MS = 20000;
export const REMOTE_POLL_INTERVAL_MS = 30000;
export const REMOTE_ENTRY_TTL_MS = 60000;
export const REMOTE_EXEC_TIMEOUT_MS = 12000;
export const REMOTE_SYNC_DEADLINE_MS = 18000;

export const PREFETCH_SKIP_DIRS = new Set([
  ".git", "node_modules", "build", "dist", "target", ".venv", "venv",
  ".cache", "__pycache__", ".next", ".nuxt", "vendor", ".Trash", "Library",
  "DerivedData", "Pods",
]);

const remoteShellCaps = globalThis[Symbol.for("file-explorer.remoteShellCaps.v1")] instanceof Map
  ? globalThis[Symbol.for("file-explorer.remoteShellCaps.v1")]
  : (globalThis[Symbol.for("file-explorer.remoteShellCaps.v1")] = new Map());

export function raceWithSleep(promise, ms, sleepFn, label = "remote operation") {
  const p = Promise.resolve(promise);
  if (typeof sleepFn !== "function" || !(ms > 0)) return p;
  p.catch(() => {});
  let settled = false;
  return new Promise((resolve, reject) => {
    p.then(
      (v) => { if (!settled) { settled = true; resolve(v); } },
      (e) => { if (!settled) { settled = true; reject(e); } },
    );
    Promise.resolve(sleepFn(ms)).then(
      () => { if (!settled) { settled = true; reject(new Error(`${label} timed out after ${ms}ms`)); } },
      () => {},
    );
  });
}

export function computeRemoteBackoffMs(failures) {
  const n = Math.max(0, Math.floor(Number(failures) || 0));
  if (n <= 0) return 0;
  return Math.min(120000, 15000 * (2 ** Math.min(n - 1, 3)));
}

export function isStaleInFlight(entry, now = Date.now(), maxAgeMs = REMOTE_SYNC_DEADLINE_MS + 4000) {
  if (!entry) return false;
  if (typeof entry.then === "function") return true; // legacy bare Promise stranded across reload
  const startedAt = Number(entry.startedAt) || 0;
  const deadlineAt = Number(entry.deadlineAt) || 0;
  if (!(startedAt > 0) || !(deadlineAt > 0)) return true;
  if (now >= deadlineAt) return true;
  return (now - startedAt) >= maxAgeMs;
}

export function pruneStaleInFlightMap(map, now = Date.now(), maxAgeMs = REMOTE_SYNC_DEADLINE_MS + 4000) {
  const evicted = [];
  if (!(map instanceof Map)) return evicted;
  for (const [key, entry] of [...map.entries()]) {
    if (isStaleInFlight(entry, now, maxAgeMs)) {
      map.delete(key);
      evicted.push(key);
    }
  }
  return evicted;
}

export function decideRemoteTreeSync({
  isOnline = true,
  force = false,
  visiting = false,
  hasEntries = false,
  syncedAt = 0,
  backoffUntil = 0,
  now = Date.now(),
  freshTtlMs = REMOTE_FRESH_TTL_MS,
} = {}) {
  if (force) return "full-sync";
  if (!isOnline) return "skip-offline";
  if (backoffUntil > 0 && now < backoffUntil) return "skip-backoff";
  if (hasEntries && syncedAt > 0 && (now - syncedAt) < freshTtlMs) return "fresh-hit";
  if (hasEntries && !visiting) return "delta-sync";
  return hasEntries ? "delta-sync" : "full-sync";
}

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

export async function batchListDirsRemote(root, relFolders, on, execFn, { perDirLimit = 500, includeRoot = true, sleepFn = null, timeoutMs = REMOTE_EXEC_TIMEOUT_MS } = {}) {
  const boundary = makeBoundary();
  const extra = [...new Set((relFolders ?? []).filter((f) => typeof f === "string" && f && f !== "."))];
  const rels = includeRoot ? [".", ...extra] : (extra.length ? extra : ["."]);
  const cap = Math.max(1, Number(perDirLimit) || 500);
  const effTimeout = Math.max(2000, Number(timeoutMs) || REMOTE_EXEC_TIMEOUT_MS);
  if (on && remoteShellCaps.get(on) === "windows") {
    return batchListDirsRemoteWindows(root, rels, on, execFn, { perDirLimit: cap, sleepFn, timeoutMs: effTimeout });
  }
  let r;
  try {
    r = await raceWithSleep(
      execFn("sh", ["-c", buildBatchDirsScript(), "files-dirs", boundary, root, String(cap), ...rels], { on, timeout: effTimeout }),
      effTimeout + 2000,
      sleepFn,
      `remote dir list (${on || "local"})`,
    );
  } catch (e) {
    if (on && /cannot start sh|program not found/i.test(String(e?.message ?? e))) {
      remoteShellCaps.set(on, "windows");
      return batchListDirsRemoteWindows(root, rels, on, execFn, { perDirLimit: cap, sleepFn, timeoutMs: effTimeout });
    }
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr?.trim() || "Cannot list remote folder");
  return parseBatchDirsOutput(r.stdout, boundary);
}

// 1-RTT speculative prefetch of up to maxDirs visible child folders (skips heavy/ignored dirs; 0 execs when empty).
export async function batchPrefetchChildren(root, childDirs, on, execFn, { maxDirs = 16, perDirLimit = 300, sleepFn = null, timeoutMs = REMOTE_EXEC_TIMEOUT_MS } = {}) {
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
  return batchListDirsRemote(root, targets, on, execFn, { perDirLimit, includeRoot: false, sleepFn, timeoutMs });
}

// 1-RTT PowerShell fallback when an SSH remote runs Windows (no POSIX sh).
export function buildBatchDirsWindowsScript(root, rels, perDirLimit = 500) {
  const q = (s) => `'${String(s ?? "").replace(/['‘’‚‛]/g, "$&$&")}'`;
  const listExpr = (rels ?? ["."]).map(q).join(",");
  const cap = Math.max(1, Number(perDirLimit) || 500) + 1;
  return `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$root=${q(root)}
if(-not (Test-Path -LiteralPath $root -PathType Container)){ [Console]::Error.WriteLine("Not a directory: $root"); exit 2 }
$rels=@(${listExpr})
$out=@{}
foreach($rel in $rels){
  $key = if($rel -eq '.' -or -not $rel){ '' } else { $rel.Trim('/\\') }
  $dir = if($key){ Join-Path $root $key } else { $root }
  if(-not (Test-Path -LiteralPath $dir -PathType Container)){ $out[$key]=$null; continue }
  $items=@(Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue | Where-Object Name -ne '.git' | Select-Object -First ${cap} | ForEach-Object {
    $d = [bool]$_.PSIsContainer
    $g = $d -and (Test-Path -LiteralPath (Join-Path $_.FullName '.git'))
    @($_.Name, $(if($g){2}elseif($d){1}else{0}))
  })
  $out[$key]=$items
}
@{c=$out} | ConvertTo-Json -Depth 4 -Compress`;
}

export function parseBatchDirsWindowsOutput(stdout) {
  const dirs = new Map();
  let parsed = null;
  try { parsed = JSON.parse(String(stdout ?? "").trim() || "{}"); } catch { return dirs; }
  const mapObj = parsed?.c && typeof parsed.c === "object" ? parsed.c : {};
  for (const [rel, arr] of Object.entries(mapObj)) {
    if (arr === null) { dirs.set(rel, null); continue; }
    const out = [];
    if (Array.isArray(arr)) {
      for (const row of arr) {
        if (!Array.isArray(row) || !row[0]) continue;
        const kind = Number(row[1]) || 0;
        out.push({ name: String(row[0]), dir: kind > 0, gitMarker: kind === 2 });
      }
    }
    dirs.set(rel, out);
  }
  return dirs;
}

async function batchListDirsRemoteWindows(root, rels, on, execFn, { perDirLimit = 500, sleepFn = null, timeoutMs = REMOTE_EXEC_TIMEOUT_MS } = {}) {
  const script = buildBatchDirsWindowsScript(root, rels, perDirLimit);
  const r = await raceWithSleep(
    execFn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { on, timeout: timeoutMs }),
    timeoutMs + 2000,
    sleepFn,
    `remote win dir list (${on || "local"})`,
  );
  if (r.code !== 0) throw new Error(r.stderr?.trim() || "Cannot list remote Windows folder");
  return parseBatchDirsWindowsOutput(r.stdout);
}

// 1-RTT Super-Snapshot + Conditional Delta Sync + Built-in Depth-2 Child Prefetch + 0-Subprocess Git Fingerprint.
// Uses Python3 os.scandir (C-speed d_type, zero extra per-file stat) with automatic zero-extra-RTT POSIX sh fallback.
// Args: $1=boundary, $2=root, $3=perDirLimit, $4=prefetchMax, $5=prefetchLimit, $6=prevFpJson, $7..$N=relFolders ("." for root).
const SUPER_SYNC_PY = `
import os, sys, json
root = sys.argv[1]
limit = int(sys.argv[2])
pf_max = int(sys.argv[3])
pf_limit = int(sys.argv[4])
prev_json = sys.argv[5]
rels = sys.argv[6:]
if not os.path.isdir(root):
    sys.stderr.write("Not a directory: " + root + "\\n")
    sys.exit(2)
skip = ${JSON.stringify([...PREFETCH_SKIP_DIRS])}
skip_set = set(skip)
prev_fp = {}
if prev_json:
    try:
        loaded = json.loads(prev_json)
        if isinstance(loaded, dict): prev_fp = loaded
    except Exception:
        prev_fp = {}
def dir_fp(p):
    try:
        st = os.stat(p)
        return "%d:%d:%d" % (getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9)), st.st_size, st.st_ino)
    except OSError:
        return None
def list_one(p, cap):
    out = []
    try:
        with os.scandir(p) as it:
            for e in it:
                n = e.name
                if n == ".git": continue
                try:
                    is_d = e.is_dir(follow_symlinks=True)
                except OSError:
                    is_d = False
                g = False
                if is_d:
                    g = os.path.exists(os.path.join(p, n, ".git"))
                out.append([n, 2 if g else (1 if is_d else 0)])
                if len(out) > cap:
                    break
    except OSError:
        return None
    return out
req_rels = []
seen = set()
for r in rels:
    rel = "" if r in ("", ".") else r.strip("/")
    if rel not in seen:
        seen.add(rel)
        req_rels.append(rel)
fps = {}
changed = {}
missing = []
all_unchanged = bool(prev_fp)
for rel in req_rels:
    full = root if not rel else os.path.join(root, rel)
    fp = dir_fp(full)
    if fp is None:
        missing.append(rel)
        all_unchanged = False
        continue
    fps[rel] = fp
    if prev_fp.get(rel) != fp:
        all_unchanged = False
        lst = list_one(full, limit)
        if lst is None:
            missing.append(rel)
        else:
            changed[rel] = lst
if pf_max > 0 and changed:
    pf_seen = set(seen)
    pf_targets = []
    for rel, lst in changed.items():
        for item in lst:
            if item[1] == 0 or item[0] in skip_set: continue
            child = (rel + "/" + item[0]) if rel else item[0]
            if child in pf_seen: continue
            pf_seen.add(child)
            pf_targets.append(child)
            if len(pf_targets) >= pf_max: break
        if len(pf_targets) >= pf_max: break
    for child in pf_targets:
        full = os.path.join(root, child)
        fp = dir_fp(full)
        if fp is None: continue
        fps[child] = fp
        if prev_fp.get(child) != fp:
            lst = list_one(full, pf_limit)
            if lst is not None:
                changed[child] = lst
git_top = None
try:
    cur = os.path.realpath(root)
    while True:
        if os.path.exists(os.path.join(cur, ".git")):
            git_top = cur
            break
        par = os.path.dirname(cur)
        if par == cur: break
        cur = par
except OSError:
    git_top = None
git_fp = ""
if git_top:
    gd = os.path.join(git_top, ".git")
    if os.path.isfile(gd):
        try:
            with open(gd, "r", encoding="utf-8", errors="ignore") as f:
                txt = f.read().strip()
            if txt.startswith("gitdir:"):
                gd = os.path.normpath(os.path.join(git_top, txt[7:].strip()))
        except OSError:
            pass
    gparts = []
    for fn in ("HEAD", "index", "packed-refs"):
        fp_g = dir_fp(os.path.join(gd, fn))
        if fp_g: gparts.append(fp_g)
    git_fp = "|".join(gparts)
sys.stdout.write(json.dumps({"u": all_unchanged and not changed and not missing, "f": fps, "c": changed, "m": missing, "gt": git_top, "gf": git_fp}, separators=(",", ":")))
`.trim();

export function buildSuperSyncScript() {
  const pyEscaped = SUPER_SYNC_PY.replace(/'/g, "'\"'\"'");
  return `B=$1; ROOT=$2; LIMIT=$3; PFMAX=$4; PFLIMIT=$5; PREVFP=$6; shift 6
if command -v python3 >/dev/null 2>&1; then
  printf '\\n%s:PYJSON\\n' "$B"
  python3 -c '${pyEscaped}' "$ROOT" "$LIMIT" "$PFMAX" "$PFLIMIT" "$PREVFP" "$@"
  code=$?
  printf '\\n%s:END\\n' "$B"
  exit $code
fi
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

export function parseSuperSyncOutput(stdout, boundary) {
  const text = String(stdout ?? "");
  const marker = `\n${boundary}:`;
  const parts = text.split(marker);
  for (let i = 1; i < parts.length; i++) {
    const chunk = parts[i];
    const nl = chunk.indexOf("\n");
    if (nl < 0) continue;
    const header = chunk.slice(0, nl);
    const body = chunk.slice(nl + 1);
    if (header === "PYJSON") {
      let raw = null;
      try { raw = JSON.parse(body.trim()); } catch { raw = null; }
      if (!raw || typeof raw !== "object") break;
      const dirs = new Map();
      const missing = Array.isArray(raw.m) ? raw.m.filter((x) => typeof x === "string") : [];
      for (const m of missing) dirs.set(m, null);
      const changedObj = raw.c && typeof raw.c === "object" ? raw.c : {};
      for (const [rel, arr] of Object.entries(changedObj)) {
        if (!Array.isArray(arr)) { dirs.set(rel, null); continue; }
        const out = [];
        for (let j = 0; j < arr.length; j++) {
          const row = arr[j];
          if (!Array.isArray(row) || !row[0]) continue;
          const k = Number(row[1]) || 0;
          out.push({ name: String(row[0]), dir: k > 0, gitMarker: k === 2 });
        }
        dirs.set(rel, out);
      }
      const fingerprints = new Map();
      const fpObj = raw.f && typeof raw.f === "object" ? raw.f : {};
      for (const [rel, fp] of Object.entries(fpObj)) {
        if (typeof fp === "string" && fp) fingerprints.set(rel, fp);
      }
      return {
        unchanged: Boolean(raw.u),
        dirs,
        missing,
        fingerprints,
        gitTop: typeof raw.gt === "string" && raw.gt ? raw.gt : null,
        gitFingerprint: typeof raw.gf === "string" ? raw.gf : "",
        hasGitInfo: true,
        engine: "python3",
      };
    }
  }
  const fallbackDirs = parseBatchDirsOutput(stdout, boundary);
  const missing = [];
  for (const [rel, list] of fallbackDirs.entries()) if (list === null) missing.push(rel);
  return {
    unchanged: false,
    dirs: fallbackDirs,
    missing,
    fingerprints: new Map(),
    gitTop: null,
    gitFingerprint: "",
    hasGitInfo: false,
    engine: "sh",
  };
}

export async function batchSyncRemote(root, relFolders, on, execFn, {
  perDirLimit = 500,
  prefetchMax = 24,
  prefetchLimit = 300,
  prevFingerprints = null,
  force = false,
  sleepFn = null,
  timeoutMs = REMOTE_EXEC_TIMEOUT_MS,
} = {}) {
  const extra = [...new Set((relFolders ?? []).filter((f) => typeof f === "string" && f && f !== "."))];
  const rels = [".", ...extra];
  const cap = Math.max(1, Number(perDirLimit) || 500);
  const effTimeout = Math.max(2000, Number(timeoutMs) || REMOTE_EXEC_TIMEOUT_MS);
  if (on && remoteShellCaps.get(on) === "windows") {
    const dirs = await batchListDirsRemoteWindows(root, rels, on, execFn, { perDirLimit: cap, sleepFn, timeoutMs: effTimeout });
    const missing = [];
    for (const [rel, list] of dirs.entries()) if (list === null) missing.push(rel);
    return { unchanged: false, dirs, missing, fingerprints: new Map(), gitTop: null, gitFingerprint: "", hasGitInfo: false, engine: "powershell" };
  }
  const boundary = makeBoundary();
  let prevFpJson = "";
  if (!force && prevFingerprints && prevFingerprints.size > 0) {
    const subset = {};
    for (const r of rels) {
      const k = r === "." ? "" : r.replace(/^\/+|\/+$/g, "");
      if (prevFingerprints.has(k)) subset[k] = prevFingerprints.get(k);
    }
    if (Object.keys(subset).length > 0) prevFpJson = JSON.stringify(subset);
  }
  let r;
  try {
    r = await raceWithSleep(
      execFn(
        "sh",
        ["-c", buildSuperSyncScript(), "files-sync", boundary, root, String(cap), String(Math.max(0, Number(prefetchMax) || 0)), String(Math.max(1, Number(prefetchLimit) || 300)), prevFpJson, ...rels],
        { on, timeout: effTimeout },
      ),
      effTimeout + 2000,
      sleepFn,
      `remote sync (${on || "local"})`,
    );
  } catch (e) {
    if (on && /cannot start sh|program not found/i.test(String(e?.message ?? e))) {
      remoteShellCaps.set(on, "windows");
      const dirs = await batchListDirsRemoteWindows(root, rels, on, execFn, { perDirLimit: cap, sleepFn, timeoutMs: effTimeout });
      const missing = [];
      for (const [rel, list] of dirs.entries()) if (list === null) missing.push(rel);
      return { unchanged: false, dirs, missing, fingerprints: new Map(), gitTop: null, gitFingerprint: "", hasGitInfo: false, engine: "powershell" };
    }
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr?.trim() || "Cannot list remote folder");
  return parseSuperSyncOutput(r.stdout, boundary);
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

export async function batchGitStatusRemote(root, on, execFn, { sleepFn = null, timeoutMs = REMOTE_EXEC_TIMEOUT_MS } = {}) {
  if (on && remoteShellCaps.get(on) === "windows") return { gitRoot: null, gitStatus: "" };
  const boundary = makeBoundary();
  const effTimeout = Math.max(2000, Number(timeoutMs) || REMOTE_EXEC_TIMEOUT_MS);
  const r = await raceWithSleep(
    execFn("sh", ["-c", buildGitStatusRemoteScript(), "files-git", boundary, root], { on, timeout: effTimeout }),
    effTimeout + 2000,
    sleepFn,
    `remote git status (${on || "local"})`,
  );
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

export async function batchRefreshRemote(root, relFolders, on, execFn, { sleepFn = null, timeoutMs = REMOTE_SYNC_DEADLINE_MS } = {}) {
  const boundary = makeBoundary();
  const rels = [".", ...new Set((relFolders ?? []).filter((f) => typeof f === "string" && f && f !== "."))];
  const effTimeout = Math.max(2000, Number(timeoutMs) || REMOTE_SYNC_DEADLINE_MS);
  const r = await raceWithSleep(
    execFn("sh", ["-c", buildBatchTreeScript(), "files-batch", boundary, root, ...rels], { on, timeout: effTimeout }),
    effTimeout + 2000,
    sleepFn,
    `remote tree refresh (${on || "local"})`,
  );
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

// `hc exec` carries 8 MB per call: more output is cut, with exit code 0, and more input is refused. So a file crosses
// in pieces, under a temporary name, and gets its own name only when both ends have the same `cksum`.
// file-editor/hc-stream.mjs does the same on Windows.
// A piece is smaller than it could be: a terminal on that machine answers only once the piece under way is over.
const PIECE = 2 * 1024 * 1024;
const FIND_HC = 'HC=$(command -v hc 2>/dev/null || echo "$HOME/.local/bin/hc"); [ -x "$HC" ] || exit 127';
const NOT_WHOLE = "It changed while it was being copied, or did not arrive whole. Try again.";
const TOO_SLOW = "This line is too slow for a file this big: a transfer can take 10 minutes at most.";
// shortcut: one `exec` runs the whole transfer and Herdr kills it after 10 minutes; give each piece its own `exec` when people hit that.
const TRANSFER_TIMEOUT = 600000;
// So no piece starts after 450 s: with the 120 s it may take, there is time left to clean up.
const CLOCK = `end=$(($(date +%s) + 450)); late() { [ "$(date +%s)" -ge "$end" ] && echo "${TOO_SLOW}" >&2; }`;

// The size is the one at the start, so a log that is being written to arrives as it was then.
const DOWNLOAD = `${FIND_HC}
${CLOCK}
on=$1; src=$2; dst=$3
there() { cmd=$1; shift; "$HC" exec --on "$on" --timeout 120 -- sh -c "$cmd" files-download "$src" "$@"; }
d=\${dst%/*}; [ "$d" = "$dst" ] && d=.; [ -z "$d" ] && d=/; mkdir -p "$d" || exit 1
tmp="$dst.herdr-dl.$$"; trap 'rm -f "$tmp"' EXIT
sum=$(there 'cksum < "$1"') || exit 1
size=\${sum#* }; have=0; : > "$tmp" || exit 1
while [ "$have" -lt "$size" ]; do
  late && exit 1
  want=$((size - have)); [ "$want" -gt ${PIECE} ] && want=${PIECE}
  there 'exec < "$1" || exit 1; tail -c "+$2" | head -c "$3"' "$((have + 1))" "$want" >> "$tmp" || exit 1
  have=$((have + want)); [ "$(($(wc -c < "$tmp")))" = "$have" ] || break
done
[ "$(cksum < "$tmp")" = "$sum" ] || { echo "${NOT_WHOLE}" >&2; exit 1; }
[ ! -e "$dst" ] || { echo "$dst already exists" >&2; exit 1; }
mv -f "$tmp" "$dst"`;

// Runs there, once per piece: $1 the file, $2 its temporary name, $3 where the piece starts, $4 "more" or the file's cksum.
const TAKE_PIECE = `[ -e "$1" ] && exit 17
[ "$3" = 0 ] && : > "$2"
cat >> "$2" || exit 1
[ "$4" = more ] && exit 0
[ "$(cksum < "$2")" = "$4" ] || { echo "${NOT_WHOLE}" >&2; exit 1; }
mv -f "$2" "$1"`;

const UPLOAD = `${FIND_HC}
${CLOCK}
sum=$(cksum < "$2") || exit 1
size=\${sum#* }; at=0; tmp="$3.herdr-up.$$"; last=more
while [ "$last" = more ]; do
  [ "$((at + ${PIECE}))" -ge "$size" ] && last=$sum
  if late; then false; else tail -c "+$((at + 1))" < "$2" | head -c ${PIECE} | "$HC" exec --stdin --on "$1" --timeout 120 -- sh -c "$4" files-upload "$3" "$tmp" "$at" "$last"; fi
  code=$?; [ "$code" = 0 ] || { "$HC" exec --on "$1" --timeout 10 -- rm -f "$tmp" >/dev/null 2>&1; exit "$code"; }
  at=$((at + ${PIECE}))
done`;

export async function downloadRemoteFile(on, remotePath, localDest, execFn, opts = {}) {
  // Do not mkdir localDest via the mod's fs/promises: Herdr grants fs writes only to the
  // mod data root, so Downloads is rejected with "outside every granted write root".
  // The local shell runs as the user (same path as move/copy) and creates the destination.
  const r = isWinOpt(opts) && opts.node && opts.appHome
    ? await execFn(opts.node, [`${opts.appHome}/mods/file-editor/hc-stream.mjs`, "get", on, remotePath, localDest], { timeout: TRANSFER_TIMEOUT })
    : await execFn("sh", ["-c", DOWNLOAD, "files-download", on, remotePath, localDest], { timeout: TRANSFER_TIMEOUT });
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

// Never onto a file that is there.
export async function uploadLocalFile(localPath, on, remoteDir, execFn, opts = {}) {
  const name = String(localPath || "").replace(/\\/g, "/").split("/").filter(Boolean).pop() || "file";
  const remoteDest = `${remoteDir.endsWith("/") ? remoteDir : remoteDir + "/"}${name}`;
  const r = isWinOpt(opts) && opts.node && opts.appHome
    ? await execFn(opts.node, [`${opts.appHome}/mods/file-editor/hc-stream.mjs`, "upload", on, remoteDest, localPath], { timeout: TRANSFER_TIMEOUT })
    : await execFn("sh", ["-c", UPLOAD, "files-upload", on, localPath, remoteDest, TAKE_PIECE], { timeout: TRANSFER_TIMEOUT });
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
