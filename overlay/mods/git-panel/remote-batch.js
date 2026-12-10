// Pure & 1-RTT remote Git batching engine: collapses 7–43 SSH execs into 1 single RTT.
// Uses per-invocation 128-bit random boundary tokens so commit subjects/filenames can never inject delimiters.
import { randomBytes } from "crypto";
import * as git from "./git.js";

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

// 1-RTT parallel-inside-shell Git snapshot script.
// Args: $1=boundary $2=cwd $3=limit $4=wantLog(1|0) $5=refFmt $6=stashFmt $7=logFmt
export function buildGitSnapshotScript() {
  return `B=$1; CWD=$2; LIMIT=$3; WANTLOG=$4; REFFMT=$5; STASHFMT=$6; LOGFMT=$7
cd "$CWD" 2>/dev/null || { printf '\\n%s:PROBE\\nNOT_REPO\\n%s:END\\n' "$B" "$B"; exit 0; }
OUT=$(git --no-optional-locks rev-parse --show-toplevel --git-dir --git-common-dir --is-inside-work-tree 2>/dev/null)
if [ $? -ne 0 ] || [ -z "$OUT" ]; then
  printf '\\n%s:PROBE\\nNOT_REPO\\n%s:END\\n' "$B" "$B"; exit 0
fi
ROOT=$(printf '%s\\n' "$OUT" | sed -n '1p')
GDIR=$(printf '%s\\n' "$OUT" | sed -n '2p')
CDIR=$(printf '%s\\n' "$OUT" | sed -n '3p')
INSIDE=$(printf '%s\\n' "$OUT" | sed -n '4p')
if [ "$INSIDE" != "true" ] || [ -z "$ROOT" ]; then
  printf '\\n%s:PROBE\\nNOT_REPO\\n%s:END\\n' "$B" "$B"; exit 0
fi
case "$GDIR" in /*) ;; *) GDIR="$CWD/$GDIR" ;; esac
case "$CDIR" in /*) ;; *) CDIR="$CWD/$CDIR" ;; esac
STATE=""
if [ -d "$GDIR/rebase-merge" ] || [ -d "$GDIR/rebase-apply" ]; then STATE="Rebase"
elif [ -f "$GDIR/MERGE_HEAD" ]; then STATE="Merge"
elif [ -f "$GDIR/CHERRY_PICK_HEAD" ]; then STATE="Cherry-pick"
elif [ -f "$GDIR/REVERT_HEAD" ]; then STATE="Revert"
elif [ -f "$GDIR/BISECT_LOG" ]; then STATE="Bisect"
fi
TMP=$(mktemp -d "\${TMPDIR:-/tmp}/herdr-git-snap.XXXXXX") || exit 1
trap 'rm -rf "$TMP"' EXIT
git -C "$ROOT" --no-optional-locks -c core.quotepath=false status --porcelain=v2 -z --branch --untracked-files=normal > "$TMP/status" 2>"$TMP/status.err" &
P1=$!
git -C "$ROOT" --no-optional-locks -c core.quotepath=false for-each-ref "--format=$REFFMT" refs/heads refs/remotes refs/tags > "$TMP/refs" 2>/dev/null &
P2=$!
git -C "$ROOT" --no-optional-locks -c core.quotepath=false stash list "--format=$STASHFMT" > "$TMP/stashes" 2>/dev/null &
P3=$!
git -C "$ROOT" --no-optional-locks remote -v > "$TMP/remotesv" 2>/dev/null &
P4=$!
git -C "$ROOT" --no-optional-locks worktree list --porcelain > "$TMP/wt" 2>/dev/null &
P5=$!
P6=""
if [ "$WANTLOG" = "1" ]; then
  if git -C "$ROOT" --no-optional-locks rev-parse -q --verify HEAD >/dev/null 2>&1; then
    git -C "$ROOT" --no-optional-locks -c core.quotepath=false log --branches --tags --remotes HEAD --date-order -n "$LIMIT" "--format=$LOGFMT" > "$TMP/log" 2>/dev/null &
  else
    git -C "$ROOT" --no-optional-locks -c core.quotepath=false log --branches --tags --remotes --date-order -n "$LIMIT" "--format=$LOGFMT" > "$TMP/log" 2>/dev/null &
  fi
  P6=$!
fi
wait $P1; SC=$?
wait $P2 $P3 $P4 $P5
LC=1
if [ -n "$P6" ]; then wait $P6; LC=$?; fi
printf '\\n%s:PROBE\\nOK\\n%s\\n%s\\n%s\\n%s' "$B" "$ROOT" "$CDIR" "$STATE" "$SC"
printf '\\n%s:STATUS_ERR\\n' "$B"; cat "$TMP/status.err" 2>/dev/null || true
printf '\\n%s:STATUS\\n' "$B"; cat "$TMP/status" 2>/dev/null || true
printf '\\n%s:REFS\\n' "$B"; cat "$TMP/refs" 2>/dev/null || true
printf '\\n%s:STASHES\\n' "$B"; cat "$TMP/stashes" 2>/dev/null || true
printf '\\n%s:REMOTESV\\n' "$B"; cat "$TMP/remotesv" 2>/dev/null || true
printf '\\n%s:WORKTREES\\n' "$B"; cat "$TMP/wt" 2>/dev/null || true
if [ "$WANTLOG" = "1" ]; then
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
  const sec = parseFramedSections(stdout, boundary);
  const probeRaw = sec.get("PROBE") ?? "";
  const probeLines = probeRaw.split("\n");
  if (probeLines[0] !== "OK") return { ok: false, at: null };
  const root = probeLines[1] || "";
  const common = probeLines[2] || "";
  const state = probeLines[3] || null;
  const statusCode = Number(probeLines[4] ?? 0);
  const remoteVText = sec.get("REMOTESV") ?? "";
  const remoteNames = [...new Set(remoteVText.split("\n").map((l) => l.split(/\s+/)[0]).filter(Boolean))];
  return {
    ok: true,
    at: { root, common, state: state || null },
    status: { code: statusCode, stdout: sec.get("STATUS") ?? "", stderr: sec.get("STATUS_ERR") ?? "" },
    refs: { code: 0, stdout: sec.get("REFS") ?? "" },
    stashes: { code: 0, stdout: sec.get("STASHES") ?? "" },
    remotes: { code: 0, stdout: remoteNames.join("\n"), remoteVText },
    worktrees: { code: 0, stdout: sec.get("WORKTREES") ?? "" },
    log: sec.has("LOG") ? { code: Number(sec.get("LOG_CODE") ?? 0), stdout: sec.get("LOG") ?? "" } : null,
  };
}

export async function batchGitSnapshot(cwd, on, { limit = 200, wantLog = true, execFn } = {}) {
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
