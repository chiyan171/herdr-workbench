// Pure & 1-RTT remote Git batching engine: collapses 7–43 SSH execs into 1 single RTT.
// Uses per-invocation 128-bit random boundary tokens so commit subjects/filenames can never inject delimiters.
import { createHash, randomBytes } from "crypto";
import { readFile } from "fs/promises";
import * as git from "./git.js";
const isWinPlat = (p) => {
  const s = String(p ?? "").toLowerCase();
  if (s) return s === "windows" || s === "win32";
  return typeof process !== "undefined" && process.platform === "win32";
};

export function makeBoundary() {
  return `HERDR_GIT_${randomBytes(16).toString("hex")}`;
}

export function parseGitHubRepoFromRemotes(remoteVText) {
  const lines = String(remoteVText ?? "").split(/\r?\n/);
  const candidates = [];
  for (const line of lines) {
    const m = /^(\S+)\s+(\S+)\s+\(fetch\)/.exec(line.trim());
    if (!m) continue;
    const [, remoteName, url] = m;
    const gh = /^(?:https?:\/\/|ssh:\/\/(?:[^@]+@)?|git@)([^/:]+)[:/]([^/]+\/[^/\s]+?)(?:\.git)?$/i.exec(url);
    if (!gh) continue;
    const host = gh[1].toLowerCase();
    if (!host.includes("github")) continue;
    candidates.push({ remoteName, host, ownerRepo: gh[2], full: host === "github.com" ? gh[2] : `${host}/${gh[2]}`, url: `https://${host}/${gh[2]}` });
  }
  return candidates.find((c) => c.remoteName === "origin") ?? candidates[0] ?? null;
}

export function buildPureGitCheckoutSpec(provider, number, remoteName = "origin") {
  const num = String(number ?? "").replace(/[^\d]/g, "");
  if (!num) return null;
  const rem = String(remoteName || "origin").trim() || "origin";
  if (provider === "gitlab") {
    const branch = `mr-${num}`;
    return { remote: rem, refspec: `refs/merge-requests/${num}/head:refs/heads/${branch}`, branch };
  }
  const branch = `pr-${num}`;
  return { remote: rem, refspec: `refs/pull/${num}/head:refs/heads/${branch}`, branch };
}

export function stripLocalProxyEnv(envPairs = [], isRemote = false) {
  if (!isRemote || !Array.isArray(envPairs)) return Array.isArray(envPairs) ? envPairs : [];
  return envPairs.filter((pair) => {
    const s = String(pair ?? "");
    const eq = s.indexOf("=");
    if (eq < 0) return true;
    const k = s.slice(0, eq).toUpperCase();
    const v = s.slice(eq + 1).toLowerCase();
    if (k.includes("PROXY") && (v.includes("127.0.0.1") || v.includes("localhost") || v.includes("::1"))) return false;
    return true;
  });
}

// Extract unique commit/tag OIDs from `git for-each-ref` output + optional HEAD OID.
export function extractSampledTips(refsStdout = "", headOid = "") {
  const tips = new Set();
  const hex = /^[0-9a-f]{40,64}$/i;
  const head = String(headOid ?? "").trim();
  if (hex.test(head)) tips.add(head);
  for (const record of String(refsStdout ?? "").split("\x1e")) {
    const f = record.replace(/^\n/, "").split("\x1f");
    if (f.length < 3) continue;
    const ref = f[0] || "";
    if (ref.startsWith("refs/remotes/") && ref.endsWith("/HEAD")) continue;
    const oid = hex.test(f[2]) ? f[2] : (hex.test(f[1]) ? f[1] : "");
    if (oid) tips.add(oid);
  }
  return [...tips].sort();
}

// POSIX sh helper for pinned tip pagination with shallow-boundary verification.
// Avoids unsupported Herdr exec `stdin` option (PM12) via `printf '%s\n' "$@" | git log --stdin`.
// Exit 75 indicates the shallow boundary changed before/during pagination (caller must retry/refresh).
export function buildPinnedLogScript() {
  return `LC_ALL=C; export LC_ALL
ROOT=$1; SKIP=$2; ASK=$3; FMT=$4; EXPECT_SHALLOW=$5; shift 5
TMP=$(mktemp -d "\${TMPDIR:-/tmp}/herdr-git-page.XXXXXX") || exit 1
trap 'rm -rf "$TMP"' EXIT
SHALLOW_PATH=$(git -C "$ROOT" --no-optional-locks rev-parse --git-path shallow 2>/dev/null || true)
case "$SHALLOW_PATH" in ""|/*) ;; *) SHALLOW_PATH="$ROOT/$SHALLOW_PATH" ;; esac
shallow_sig() {
  if [ -n "$SHALLOW_PATH" ] && [ -f "$SHALLOW_PATH" ]; then
    cksum < "$SHALLOW_PATH" 2>/dev/null | awk '{print $1 "-" $2}'
  else
    printf 'none'
  fi
}
S_BEFORE=$(shallow_sig)
if [ -n "$EXPECT_SHALLOW" ] && [ "$S_BEFORE" != "$EXPECT_SHALLOW" ]; then
  exit 75
fi
if [ "$#" -eq 0 ]; then
  exit 0
fi
printf '%s\\n' "$@" | git -C "$ROOT" --no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=true -c diff.autoRefreshIndex=false -c core.quotepath=false log --stdin --date-order "--skip=$SKIP" "-n$ASK" "--format=$FMT" > "$TMP/out" 2>"$TMP/err"
LC=$?
S_AFTER=$(shallow_sig)
if [ "$S_AFTER" != "$S_BEFORE" ]; then
  exit 75
fi
if [ "$LC" -ne 0 ]; then
  cat "$TMP/err" >&2
  exit "$LC"
fi
cat "$TMP/out"`;
}

const PINNED_LOG_ARGV_CHUNK = 1500;

export function buildPinnedLogFromFileScript() {
  return `LC_ALL=C; export LC_ALL
ROOT=$1; SKIP=$2; ASK=$3; FMT=$4; EXPECT_SHALLOW=$5; TIPS_FILE=$6
TMP=$(mktemp -d "\${TMPDIR:-/tmp}/herdr-git-page.XXXXXX") || exit 1
trap 'rm -rf "$TMP"' EXIT
SHALLOW_PATH=$(git -C "$ROOT" --no-optional-locks rev-parse --git-path shallow 2>/dev/null || true)
case "$SHALLOW_PATH" in ""|/*) ;; *) SHALLOW_PATH="$ROOT/$SHALLOW_PATH" ;; esac
shallow_sig() {
  if [ -n "$SHALLOW_PATH" ] && [ -f "$SHALLOW_PATH" ]; then
    cksum < "$SHALLOW_PATH" 2>/dev/null | awk '{print $1 "-" $2}'
  else
    printf 'none'
  fi
}
S_BEFORE=$(shallow_sig)
if [ -n "$EXPECT_SHALLOW" ] && [ "$S_BEFORE" != "$EXPECT_SHALLOW" ]; then
  exit 75
fi
if [ ! -s "$TIPS_FILE" ]; then
  exit 0
fi
git -C "$ROOT" --no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=true -c diff.autoRefreshIndex=false -c core.quotepath=false log --stdin --date-order "--skip=$SKIP" "-n$ASK" "--format=$FMT" < "$TIPS_FILE" > "$TMP/out" 2>"$TMP/err"
LC=$?
S_AFTER=$(shallow_sig)
if [ "$S_AFTER" != "$S_BEFORE" ]; then
  exit 75
fi
if [ "$LC" -ne 0 ]; then
  cat "$TMP/err" >&2
  exit "$LC"
fi
cat "$TMP/out"`;
}

export async function runPinnedGitLog({
  root,
  on = null,
  tips = [],
  skip = 0,
  limit = 200,
  expectedShallowSig = "",
  execFn,
  timeout = 20000,
  platform = "",
} = {}) {
  const cleanTips = [...new Set((Array.isArray(tips) ? tips : []).map((s) => String(s ?? "").trim()).filter((s) => /^[0-9a-f]{40,64}$/i.test(s)))];
  if (!cleanTips.length) return { code: 0, stdout: "", stderr: "", shallowChanged: false };
  const logFmt = git.logArgs(limit, true).find((a) => a.startsWith("--format="))?.slice(9) ?? "";
  if (!on && isWinPlat(platform)) {
    const preSig = expectedShallowSig ? await readShallowSig(root, null, execFn, { platform }) : "";
    if (expectedShallowSig && preSig && preSig !== expectedShallowSig) {
      return { code: 75, stdout: "", stderr: "", shallowChanged: true };
    }
    const cappedTips = cleanTips.slice(0, 400);
    const args = [
      "-C", root, "--no-optional-locks", "log",
      "--date-order", "--decorate=full", "--decorate-refs-exclude=refs/stash",
      `--skip=${Math.max(0, Number(skip) || 0)}`,
      "-n", String(Math.max(1, Number(limit) || 200)),
      `--format=${logFmt}`,
      ...cappedTips, "--",
    ];
    const r = await execFn("git", args, { cwd: root, timeout });
    if (r.code === 0 && expectedShallowSig) {
      const postSig = await readShallowSig(root, null, execFn, { platform });
      if (postSig && postSig !== expectedShallowSig) {
        return { code: 75, stdout: "", stderr: "", shallowChanged: true };
      }
    }
    return { code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "", shallowChanged: false };
  }
  if (cleanTips.length <= PINNED_LOG_ARGV_CHUNK) {
    const r = await execFn("sh", [
      "-c",
      buildPinnedLogScript(),
      "git-pinned-log",
      root,
      String(Math.max(0, Number(skip) || 0)),
      String(Math.max(1, Number(limit) || 200)),
      logFmt,
      String(expectedShallowSig || ""),
      ...cleanTips,
    ], { on, timeout });
    return {
      code: r.code,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      shallowChanged: r.code === 75,
    };
  }
  const mk = await execFn("sh", ["-c", 'mktemp -d "${TMPDIR:-/tmp}/herdr-git-tips.XXXXXX"', "git-tips-mk"], { on, timeout: 10000 });
  if (mk.code !== 0 || !String(mk.stdout ?? "").trim()) {
    return { code: mk.code || 1, stdout: "", stderr: mk.stderr || "mktemp failed", shallowChanged: false };
  }
  const tipDir = String(mk.stdout).trim();
  const tipFile = `${tipDir}/tips`;
  try {
    for (let i = 0; i < cleanTips.length; i += PINNED_LOG_ARGV_CHUNK) {
      const chunk = cleanTips.slice(i, i + PINNED_LOG_ARGV_CHUNK);
      const app = await execFn("sh", ["-c", 'f=$1; shift; printf "%s\\n" "$@" >> "$f"', "git-tips-append", tipFile, ...chunk], { on, timeout: 10000 });
      if (app.code !== 0) return { code: app.code, stdout: "", stderr: app.stderr || "append tips failed", shallowChanged: false };
    }
    const r = await execFn("sh", [
      "-c",
      buildPinnedLogFromFileScript(),
      "git-pinned-log-file",
      root,
      String(Math.max(0, Number(skip) || 0)),
      String(Math.max(1, Number(limit) || 200)),
      logFmt,
      String(expectedShallowSig || ""),
      tipFile,
    ], { on, timeout });
    return {
      code: r.code,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      shallowChanged: r.code === 75,
    };
  } finally {
    await execFn("sh", ["-c", 'rm -rf -- "$1"', "git-tips-rm", tipDir], { on, timeout: 5000 }).catch(() => {});
  }
}

export async function readShallowSig(root, on, execFn, { platform = "" } = {}) {
  if (!on && isWinPlat(platform)) {
    const r = await execFn("git", ["-C", root, "--no-optional-locks", "rev-parse", "--git-path", "shallow"], { cwd: root, timeout: 5000 }).catch(() => null);
    if (!r || r.code !== 0) return "";
    let sp = String(r.stdout ?? "").replace(/\r/g, "").trim();
    if (!sp) return "none";
    if (!/^(?:[a-zA-Z]:[\\/]|\/)/.test(sp)) sp = `${String(root).replace(/[\\/]+$/, "")}/${sp}`;
    try {
      const raw = await readFile(sp);
      return `${createHash("sha256").update(raw).digest("hex").slice(0, 12)}-${raw.length}`;
    } catch {
      return "none";
    }
  }
  const script = `LC_ALL=C; export LC_ALL
ROOT=$1
SP=$(git -C "$ROOT" --no-optional-locks rev-parse --git-path shallow 2>/dev/null || true)
case "$SP" in ""|/*) ;; *) SP="$ROOT/$SP" ;; esac
if [ -n "$SP" ] && [ -f "$SP" ]; then
  cksum < "$SP" 2>/dev/null | awk '{print $1 "-" $2}'
else
  printf 'none'
fi`;
  const r = await execFn("sh", ["-c", script, "git-shallow-sig", root], { on, timeout: 5000 });
  if (r.code !== 0) return "";
  return String(r.stdout ?? "").trim() || "none";
}

// 1-RTT parallel-inside-shell Git snapshot script.
// Args: $1=boundary $2=cwd $3=limit $4=wantLog(1|0) $5=refFmt $6=stashFmt $7=logFmt $8=knownSig(optional)
export function buildGitSnapshotScript() {
  return `LC_ALL=C; export LC_ALL
B=$1; CWD=$2; LIMIT=$3; WANTLOG=$4; REFFMT=$5; STASHFMT=$6; LOGFMT=$7; KNOWNSIG=$8
TMP=$(mktemp -d "\${TMPDIR:-/tmp}/herdr-git-snap.XXXXXX") || exit 1
trap 'rm -rf "$TMP"' EXIT
if ! cd "$CWD" 2>"$TMP/cd.err"; then
  CD_ERR=$(cat "$TMP/cd.err" 2>/dev/null || true)
  case "$CD_ERR" in
    *"No such file"*|*"Not a directory"*|*"cannot find"*|*"does not exist"*)
      printf '\\n%s:PROBE\\nNOT_REPO\\n%s:END\\n' "$B" "$B"; exit 0 ;;
    *)
      printf '\\n%s:PROBE\\nPROBE_ERR\\n%s\\n%s:END\\n' "$B" "$CD_ERR" "$B"; exit 0 ;;
  esac
fi
git --no-optional-locks rev-parse --show-toplevel --git-dir --git-common-dir --is-inside-work-tree > "$TMP/probe.out" 2>"$TMP/probe.err"
PC=$?
if [ "$PC" -ne 0 ] || [ ! -s "$TMP/probe.out" ]; then
  PERR=$(cat "$TMP/probe.err" 2>/dev/null || true)
  case "$PERR" in
    *"not a git repository"*|*"Not a git repository"*|*"must be run in a work tree"*)
      printf '\\n%s:PROBE\\nNOT_REPO\\n%s:END\\n' "$B" "$B"; exit 0 ;;
    *)
      printf '\\n%s:PROBE\\nPROBE_ERR\\n%s\\n%s:END\\n' "$B" "$PERR" "$B"; exit 0 ;;
  esac
fi
ROOT=$(sed -n '1p' "$TMP/probe.out")
GDIR=$(sed -n '2p' "$TMP/probe.out")
CDIR=$(sed -n '3p' "$TMP/probe.out")
INSIDE=$(sed -n '4p' "$TMP/probe.out")
if [ "$INSIDE" != "true" ] || [ -z "$ROOT" ]; then
  printf '\\n%s:PROBE\\nNOT_REPO\\n%s:END\\n' "$B" "$B"; exit 0
fi
case "$GDIR" in /*) ;; *) GDIR="$CWD/$GDIR" ;; esac
case "$CDIR" in /*) ;; *) CDIR="$CWD/$CDIR" ;; esac
SHALLOW_PATH=$(git -C "$ROOT" --no-optional-locks rev-parse --git-path shallow 2>/dev/null || true)
case "$SHALLOW_PATH" in ""|/*) ;; *) SHALLOW_PATH="$ROOT/$SHALLOW_PATH" ;; esac
shallow_sig() {
  if [ -n "$SHALLOW_PATH" ] && [ -f "$SHALLOW_PATH" ]; then
    cksum < "$SHALLOW_PATH" 2>/dev/null | awk '{print $1 "-" $2}'
  else
    printf 'none'
  fi
}
STATE=""
if [ -d "$GDIR/rebase-merge" ] || [ -d "$GDIR/rebase-apply" ]; then STATE="Rebase"
elif [ -f "$GDIR/MERGE_HEAD" ]; then STATE="Merge"
elif [ -f "$GDIR/CHERRY_PICK_HEAD" ]; then STATE="Cherry-pick"
elif [ -f "$GDIR/REVERT_HEAD" ]; then STATE="Revert"
elif [ -f "$GDIR/BISECT_LOG" ]; then STATE="Bisect"
fi
git -C "$ROOT" --no-optional-locks -c core.quotepath=false status --porcelain=v2 -z --branch --no-renames --untracked-files=all > "$TMP/status" 2>"$TMP/status.err" &
P1=$!
git -C "$ROOT" --no-optional-locks -c core.quotepath=false for-each-ref "--format=$REFFMT" refs/heads refs/remotes refs/tags > "$TMP/refs" 2>"$TMP/refs.err" &
P2=$!
git -C "$ROOT" --no-optional-locks -c core.quotepath=false stash list "--format=$STASHFMT" > "$TMP/stashes" 2>"$TMP/stashes.err" &
P3=$!
git -C "$ROOT" --no-optional-locks remote -v > "$TMP/remotesv" 2>"$TMP/remotesv.err" &
P4=$!
git -C "$ROOT" --no-optional-locks worktree list --porcelain > "$TMP/wt" 2>"$TMP/wt.err" &
P5=$!
HEAD_OID=$(git -C "$ROOT" --no-optional-locks rev-parse -q --verify HEAD 2>/dev/null || true)
wait $P2; RC=$?
SHALLOW_BEFORE=$(shallow_sig)
HIST_SIG=$( (printf '%s\\n%s\\n' "$HEAD_OID" "$SHALLOW_BEFORE"; cat "$TMP/refs") | cksum | awk '{print $1 "-" $2}' )
US=$(printf '\\037')
{
  [ -n "$HEAD_OID" ] && printf '%s\\n' "$HEAD_OID"
  tr '\\036' '\\n' < "$TMP/refs" | awk -F "$US" '{
    if ($1 ~ /^refs\\/remotes\\/.*\\/HEAD$/) next
    o = ($3 ~ /^[0-9a-f]{40,64}$/) ? $3 : $2
    if (o ~ /^[0-9a-f]{40,64}$/) print o
  }'
} | sort -u > "$TMP/tips"
RUNLOG=0
LOG_SKIPPED=0
LC=0
SIG_MISMATCH=0
if [ "$WANTLOG" = "1" ] && [ "$RC" -eq 0 ]; then
  if [ -n "$KNOWNSIG" ] && [ "$HIST_SIG" = "$KNOWNSIG" ]; then
    LOG_SKIPPED=1
  else
    RUNLOG=1
    if [ -s "$TMP/tips" ]; then
      git -C "$ROOT" --no-optional-locks -c core.quotepath=false log --stdin --date-order -n "$LIMIT" "--format=$LOGFMT" < "$TMP/tips" > "$TMP/log" 2>"$TMP/log.err"
      LC=$?
    else
      : > "$TMP/log"
      LC=0
    fi
    HEAD_AFTER=$(git -C "$ROOT" --no-optional-locks rev-parse -q --verify HEAD 2>/dev/null || true)
    SHALLOW_AFTER=$(shallow_sig)
    git -C "$ROOT" --no-optional-locks -c core.quotepath=false for-each-ref "--format=$REFFMT" refs/heads refs/remotes refs/tags > "$TMP/refs2" 2>"$TMP/refs2.err"
    RC2=$?
    if [ "$RC2" -ne 0 ]; then
      RC=$RC2
    else
      HIST_SIG_AFTER=$( (printf '%s\\n%s\\n' "$HEAD_AFTER" "$SHALLOW_AFTER"; cat "$TMP/refs2") | cksum | awk '{print $1 "-" $2}' )
      if [ "$HIST_SIG_AFTER" != "$HIST_SIG" ]; then
        SIG_MISMATCH=1
      fi
    fi
  fi
fi
wait $P1; SC=$?
wait $P3; STC=$?
wait $P4; RMC=$?
wait $P5; WTC=$?
if [ "$SIG_MISMATCH" = "1" ]; then
  printf '\\n%s:PROBE\\nSIG_MISMATCH\\n%s:END\\n' "$B" "$B"
  exit 0
fi
printf '\\n%s:PROBE\\nOK\\n%s\\n%s\\n%s\\n%s' "$B" "$ROOT" "$CDIR" "$STATE" "$SC"
printf '\\n%s:SUB_CODES\\n%s %s %s %s' "$B" "$RC" "$STC" "$RMC" "$WTC"
printf '\\n%s:HIST_SIG\\n%s' "$B" "$HIST_SIG"
printf '\\n%s:SHALLOW_SIG\\n%s' "$B" "$SHALLOW_BEFORE"
printf '\\n%s:TIPS\\n' "$B"; cat "$TMP/tips" 2>/dev/null || true
printf '\\n%s:LOG_SKIPPED\\n%s' "$B" "$LOG_SKIPPED"
printf '\\n%s:STATUS_ERR\\n' "$B"; cat "$TMP/status.err" 2>/dev/null || true
printf '\\n%s:STATUS\\n' "$B"; cat "$TMP/status" 2>/dev/null || true
printf '\\n%s:REFS\\n' "$B"; cat "$TMP/refs" 2>/dev/null || true
printf '\\n%s:STASHES\\n' "$B"; cat "$TMP/stashes" 2>/dev/null || true
printf '\\n%s:REMOTESV\\n' "$B"; cat "$TMP/remotesv" 2>/dev/null || true
printf '\\n%s:WORKTREES\\n' "$B"; cat "$TMP/wt" 2>/dev/null || true
if [ "$RUNLOG" = "1" ]; then
  printf '\\n%s:LOG_CODE\\n%s' "$B" "$LC"
  printf '\\n%s:LOG\\n' "$B"; cat "$TMP/log" 2>/dev/null || true
fi
printf '\\n%s:END\\n' "$B"`;
}

export function parseFramedSections(stdout, boundary) {
  const sections = new Map();
  const text = String(stdout ?? "");
  const marker = `\n${boundary}:`;
  const parts = text.split(marker);
  for (let i = 1; i < parts.length; i++) {
    const chunk = parts[i];
    const nl = chunk.indexOf("\n");
    if (nl < 0) continue;
    const tag = chunk.slice(0, nl);
    if (tag === "END") break;
    sections.set(tag, chunk.slice(nl + 1));
  }
  return sections;
}

export function parseGitSnapshotOutput(stdout, boundary) {
  const text = String(stdout ?? "");
  const sec = parseFramedSections(text, boundary);
  const hasEnd = text.includes(`\n${boundary}:END\n`) || text.endsWith(`\n${boundary}:END`);
  if (!sec.has("PROBE") || !hasEnd) return { ok: false, reason: "protocol_error", at: null };
  const probeRaw = sec.get("PROBE") ?? "";
  const probeLines = probeRaw.split("\n");
  if (probeLines[0] === "NOT_REPO") return { ok: false, reason: "not_repo", at: null };
  if (probeLines[0] === "PROBE_ERR") {
    return { ok: false, reason: "subcmd_error", at: null, error: probeLines.slice(1).join("\n").trim() || "git probe failed" };
  }
  if (probeLines[0] === "SIG_MISMATCH") return { ok: false, reason: "retry", at: null };
  if (probeLines[0] !== "OK" || probeLines.length < 5) return { ok: false, reason: "protocol_error", at: null };
  const root = probeLines[1] || "";
  const common = probeLines[2] || "";
  const state = probeLines[3] || null;
  const statusCodeStr = (probeLines[4] ?? "").trim();
  if (!root || !/^\d+$/.test(statusCodeStr)) return { ok: false, reason: "protocol_error", at: null };
  for (const req of ["STATUS", "REFS", "STASHES", "REMOTESV", "WORKTREES", "SUB_CODES", "HIST_SIG", "SHALLOW_SIG", "TIPS", "LOG_SKIPPED"]) {
    if (!sec.has(req)) return { ok: false, reason: "protocol_error", at: null };
  }
  const statusCode = Number(statusCodeStr);
  const toks = (sec.get("SUB_CODES") ?? "").trim().split(/\s+/);
  if (toks.length !== 4 || !toks.every((t) => /^\d+$/.test(t))) {
    return { ok: false, reason: "protocol_error", at: null };
  }
  const [rc, stc, rmc, wtc] = toks.map(Number);
  if (rc !== 0 || stc !== 0 || rmc !== 0 || wtc !== 0) {
    return {
      ok: false,
      reason: "subcmd_error",
      at: null,
      codes: { status: statusCode, refs: rc, stashes: stc, remotes: rmc, worktrees: wtc },
      error: `git snapshot subcommand failed (rc=${rc}, stc=${stc}, rmc=${rmc}, wtc=${wtc})`,
    };
  }
  const logSkippedRaw = (sec.get("LOG_SKIPPED") ?? "").trim();
  if (logSkippedRaw !== "0" && logSkippedRaw !== "1") {
    return { ok: false, reason: "protocol_error", at: null };
  }
  const logSkipped = logSkippedRaw === "1";
  if (logSkipped && (sec.has("LOG") || sec.has("LOG_CODE"))) {
    return { ok: false, reason: "protocol_error", at: null };
  }
  if (sec.has("LOG_CODE") && !sec.has("LOG")) {
    return { ok: false, reason: "protocol_error", at: null };
  }
  let log = null;
  if (sec.has("LOG")) {
    const lcStr = (sec.get("LOG_CODE") ?? "").trim();
    if (!sec.has("LOG_CODE") || !/^\d+$/.test(lcStr)) return { ok: false, reason: "protocol_error", at: null };
    log = { code: Number(lcStr), stdout: sec.get("LOG") ?? "" };
  }
  const remoteVText = sec.get("REMOTESV") ?? "";
  const remoteNames = [...new Set(remoteVText.split("\n").map((l) => l.split(/\s+/)[0]).filter(Boolean))];
  const sampledTips = (sec.get("TIPS") ?? "")
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => /^[0-9a-f]{40,64}$/i.test(s));
  return {
    ok: true,
    reason: "ok",
    at: { root, common, state: state || null },
    remoteSig: (sec.get("HIST_SIG") ?? "").trim(),
    shallowSig: (sec.get("SHALLOW_SIG") ?? "").trim(),
    sampledTips,
    logSkipped,
    status: { code: statusCode, stdout: sec.get("STATUS") ?? "", stderr: sec.get("STATUS_ERR") ?? "" },
    refs: { code: rc, stdout: sec.get("REFS") ?? "" },
    stashes: { code: stc, stdout: sec.get("STASHES") ?? "" },
    remotes: { code: rmc, stdout: remoteNames.join("\n"), remoteVText },
    worktrees: { code: wtc, stdout: sec.get("WORKTREES") ?? "" },
    log,
  };
}

export async function batchGitSnapshot(cwd, on, { limit = 200, wantLog = true, knownSig = "", execFn } = {}) {
  const boundary = makeBoundary();
  const refFmt = git.refArgs.find((a) => a.startsWith("--format="))?.slice(9) ?? "";
  const stashFmt = git.stashArgs.find((a) => a.startsWith("--format="))?.slice(9) ?? "";
  const logFmt = git.logArgs(limit, true).find((a) => a.startsWith("--format="))?.slice(9) ?? "";
  const r = await execFn("sh", [
    "-c",
    buildGitSnapshotScript(),
    "git-snap",
    boundary,
    cwd,
    String(limit),
    wantLog ? "1" : "0",
    refFmt,
    stashFmt,
    logFmt,
    String(knownSig || ""),
  ], { on, timeout: 30000 });
  if (r.code !== 0) throw new Error(r.stderr?.trim() || "Remote git snapshot failed");
  return parseGitSnapshotOutput(r.stdout, boundary);
}

// 1-RTT multi-repo survey + peek (discovers parent + child repos and reads compact status for up to 12 repos).
export function buildSurveyPeekScript() {
  return `B=$1; CWD=$2; DEPTH=$3; MAXR=$4
HERE=$(git -C "$CWD" rev-parse --show-toplevel 2>/dev/null || true)
BASE="$CWD"; [ -n "$HERE" ] && BASE="$HERE"
printf '\\n%s:BASE\\n%s\\n%s' "$B" "$BASE" "$HERE"
printf '\\n%s:AROUND\\n' "$B"
if [ -n "$HERE" ]; then
  d="$HERE"
  for i in 1 2 3; do
    up=$(dirname "$d")
    [ "$up" = "/" ] || [ "$up" = "/root" ] || [ "$up" = "$HOME" ] || [ "$up" = "$d" ] && break
    top=$(git -C "$up" rev-parse --show-toplevel 2>/dev/null || true)
    [ -z "$top" ] || [ "$top" = "$d" ] && break
    printf '%s\\n' "$top"
    d="$top"
  done
fi
printf '\\n%s:BELOW\\n' "$B"
case "$BASE" in
  /|/root) ;;
  *) find "$BASE" -maxdepth "$DEPTH" \\( -name node_modules -o -name .venv -o -name venv -o -name target -o -name vendor -o -name uploads -o -name Library -o -name .cache -o -name .Trash \\) -prune -o -name .git -print -prune 2>/dev/null | head -n 80 ;;
esac
printf '\\n%s:STATES\\n' "$B"
n=0
check_repo() {
  [ -n "$1" ] || return
  [ "$n" -ge "$MAXR" ] && return
  n=$((n+1))
  printf '\\n%s:ST:%s\\n' "$B" "$1"
  git -C "$1" --no-optional-locks -c core.quotepath=false status --porcelain=v2 -z --branch --untracked-files=normal 2>/dev/null || true
}
[ -n "$HERE" ] && check_repo "$HERE"
case "$BASE" in
  /|/root) ;;
  *)
    for g in $(find "$BASE" -maxdepth "$DEPTH" \\( -name node_modules -o -name .venv -o -name venv -o -name target -o -name vendor -o -name uploads -o -name Library -o -name .cache -o -name .Trash \\) -prune -o -name .git -print -prune 2>/dev/null | head -n "$MAXR"); do
      r="\${g%/.git}"
      [ "$r" != "$HERE" ] && check_repo "$r"
    done ;;
esac
printf '\\n%s:END\\n' "$B"`;
}

export function parseSurveyPeekOutput(stdout, boundary) {
  const sec = parseFramedSections(stdout, boundary);
  const [base = "", here = ""] = (sec.get("BASE") ?? "").split("\n");
  const outside = [...new Set((sec.get("AROUND") ?? "").split("\n").filter(Boolean))].reverse();
  const inside = [...new Set((sec.get("BELOW") ?? "").split("\n").filter((l) => l.endsWith("/.git")).map((l) => l.slice(0, -5)).filter((d) => d && d !== base))].sort();
  const repos = [
    ...outside.map((root) => ({ root, kind: "around" })),
    ...(here ? [{ root: here, kind: "here" }] : []),
    ...inside.filter((r) => r !== here).map((root) => ({ root, kind: "inside" })),
  ];
  const rawStates = new Map();
  for (const [tag, body] of sec.entries()) {
    if (tag.startsWith("ST:")) rawStates.set(tag.slice(3), body);
  }
  return { base, here: here || null, repos, rawStates };
}

export async function batchSurveyAndPeek(cwd, on, depth = 6, maxRepos = 12, execFn) {
  const boundary = makeBoundary();
  const r = await execFn("sh", ["-c", buildSurveyPeekScript(), "git-survey", boundary, cwd, String(depth), String(maxRepos)], { on, timeout: 15000 });
  if (r.code !== 0) throw new Error(r.stderr?.trim() || "Remote survey failed");
  return parseSurveyPeekOutput(r.stdout, boundary);
}

// 1-RTT AI Commit gather: diff --stat + diff + log + capped heads of up to 40 untracked files!
export function buildAiGatherScript() {
  return `B=$1; ROOT=$2; STAGED=$3; HASHEAD=$4; EARLIER=$5; FILEMOST=$6; FILESMOST=$7; shift 7
cd "$ROOT" || exit 1
if [ "$STAGED" = "1" ]; then
  S1="--cached"
elif [ "$HASHEAD" = "1" ]; then
  S1="HEAD"
else
  S1=""
fi
printf '\\n%s:STAT\\n' "$B"
git --no-optional-locks -c core.quotepath=false diff --no-ext-diff --no-textconv --no-color --stat=100,80 $S1 2>/dev/null || true
printf '\\n%s:DIFF\\n' "$B"
git --no-optional-locks -c core.quotepath=false diff --no-ext-diff --no-textconv --no-color $S1 2>"$TMPDIR/gdiff.err.$$" || true
printf '\\n%s:LOG\\n' "$B"
if [ "$HASHEAD" = "1" ]; then
  git --no-optional-locks -c core.quotepath=false log --no-merges -n "$EARLIER" --format="%s%n%b%x1e" 2>/dev/null || true
fi
room="$FILESMOST"
for rel do
  printf '\\n%s:NEW:%s\\n' "$B" "$rel"
  if [ "$room" -gt 0 ] && [ -f "$rel" ]; then
    take="$FILEMOST"; [ "$room" -lt "$take" ] && take="$room"
    head -c "$take" -- "$rel" 2>/dev/null || true
    got=$(wc -c < "$rel" 2>/dev/null | tr -d ' ')
    [ -n "$got" ] && [ "$got" -lt "$take" ] && take="$got"
    room=$((room - take))
  fi
done
printf '\\n%s:END\\n' "$B"`;
}

export function parseAiGatherOutput(stdout, boundary, { diffMost = 60000, fileMost = 3000, bodyMost = 500 } = {}) {
  const cut = (text, most) => (text.length > most ? `${text.slice(0, most)}\n[… cut: ${text.length - most} more characters]` : text);
  const sec = parseFramedSections(stdout, boundary);
  const stat = (sec.get("STAT") ?? "").trim();
  const diff = cut(sec.get("DIFF") ?? "", diffMost);
  const logRaw = sec.get("LOG") ?? "";
  const earlier = logRaw.split("\x1e").map((m) => m.trim()).filter(Boolean)
    .map((m) => { const [subject, ...body] = m.split("\n"); const rest = body.join("\n").trim(); return rest ? `${subject}\n\n${cut(rest, bodyMost)}` : subject; });
  let added = "";
  for (const [tag, body] of sec.entries()) {
    if (!tag.startsWith("NEW:")) continue;
    const rel = tag.slice(4);
    if (!body || body.includes("\0")) added += `--- new file: ${rel} (not shown)\n`;
    else added += `--- new file: ${rel}\n${cut(body, fileMost)}\n`;
  }
  return { stat, diff, added, earlier };
}

export async function batchGatherForAiCommit({ root, on, staged, head, fresh = [], execFn }) {
  const boundary = makeBoundary();
  const freshList = staged ? [] : (Array.isArray(fresh) ? fresh : []);
  const freshCap = freshList.slice(0, 40);
  const r = await execFn("sh", [
    "-c",
    buildAiGatherScript(),
    "git-ai-gather",
    boundary,
    root,
    staged ? "1" : "0",
    head ? "1" : "0",
    "12",
    "3000",
    "12000",
    ...freshCap,
  ], { on, timeout: 30000 });
  if (r.code !== 0) return { error: r.stderr?.trim() || "git diff failed" };
  const parsed = parseAiGatherOutput(r.stdout, boundary);
  if (freshList.length > freshCap.length) {
    parsed.added += `--- ... and ${freshList.length - freshCap.length} more untracked files\n`;
  }
  return parsed;
}

// 1-RTT git-diff work-list snapshot (replaces 7 parallel SSH execs with 1 RTT).
export function buildGitDiffWorkScript() {
  return `B=$1; ROOT=$2
cd "$ROOT" || exit 1
TMP=$(mktemp -d "\${TMPDIR:-/tmp}/herdr-gdiff.XXXXXX") || exit 1
trap 'rm -rf "$TMP"' EXIT
git --no-optional-locks -c core.quotepath=false diff --no-ext-diff --no-textconv --no-color --no-renames --name-status -z --cached > "$TMP/sn" 2>"$TMP/sn.err" & P1=$!
git --no-optional-locks -c core.quotepath=false diff --no-ext-diff --no-textconv --no-color --no-renames --numstat -z --cached > "$TMP/ss" 2>/dev/null & P2=$!
git --no-optional-locks -c core.quotepath=false diff --no-ext-diff --no-textconv --no-color --no-renames --name-status -z > "$TMP/un" 2>"$TMP/un.err" & P3=$!
git --no-optional-locks -c core.quotepath=false diff --no-ext-diff --no-textconv --no-color --no-renames --numstat -z > "$TMP/us" 2>/dev/null & P4=$!
git --no-optional-locks -c core.quotepath=false ls-files --others --exclude-standard -z > "$TMP/fr" 2>/dev/null & P5=$!
git --no-optional-locks symbolic-ref -q HEAD > "$TMP/br" 2>/dev/null; BRC=$?
git --no-optional-locks rev-parse -q --verify HEAD > "$TMP/tip" 2>/dev/null; TIPC=$?
wait $P1; SNC=$?
wait $P2
wait $P3; UNC=$?
wait $P4 $P5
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
}

export function parseGitDiffWorkOutput(stdout, boundary) {
  const sec = parseFramedSections(stdout, boundary);
  const [snc = 0, unc = 0, brc = 1, tipc = 1] = (sec.get("CODES") ?? "").trim().split(/\s+/).map(Number);
  return {
    stagedNames: { code: snc, stdout: sec.get("SN") ?? "", stderr: sec.get("SN_ERR") ?? "" },
    stagedStats: { code: 0, stdout: sec.get("SS") ?? "" },
    unstagedNames: { code: unc, stdout: sec.get("UN") ?? "", stderr: sec.get("UN_ERR") ?? "" },
    unstagedStats: { code: 0, stdout: sec.get("US") ?? "" },
    fresh: { code: 0, stdout: sec.get("FR") ?? "" },
    branch: { code: brc, stdout: sec.get("BR") ?? "" },
    tip: { code: tipc, stdout: sec.get("TIP") ?? "" },
  };
}
