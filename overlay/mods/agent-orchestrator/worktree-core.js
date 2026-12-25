// Pure Worktree path sanitizer, PR/MR refspec builder, 1-RTT inspector & safety-checked cleanup planner.
// Zero Herdr/GPUI dependencies — 100% testable under Node.

import { isWinPlatform, psQuote } from "./platform-runtime.js";

export function slugifyBranch(raw) {
  const s = String(raw ?? "").trim()
    .replace(/^refs\/(heads|remotes)\//, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[-./]+|[-./]+$/g, "");
  return (s || "worktree").slice(0, 64);
}

const isWinDrivePath = (p) => /^[a-zA-Z]:[\\/]/.test(String(p ?? ""));

/** What tells apart the branches of several agents with the same task: "-claude-opus", "-codex", "-codex-2". */
export function branchEnds(names) {
  const ends = [];
  for (const name of names) {
    const end = `-${slugifyBranch(name).slice(0, 20).replace(/[-.]+$/, "").toLowerCase()}`;
    let free = end;
    for (let n = 2; ends.includes(free); n++) free = `${end}-${n}`;
    ends.push(free);
  }
  return ends;
}

export function computeWorktreePath(repoRoot, branchOrPr, baseDir = "") {
  const rawRoot = String(repoRoot ?? "");
  const winStyle = isWinDrivePath(rawRoot);
  const normRoot = winStyle ? rawRoot.replace(/\\/g, "/") : rawRoot;
  const cleanRoot = normRoot.replace(/\/+$/, "");
  if (!cleanRoot || (!cleanRoot.startsWith("/") && !isWinDrivePath(cleanRoot)) || /[\0\r\n]/.test(cleanRoot)) {
    throw new Error("Invalid repository root path.");
  }
  const slash = cleanRoot.lastIndexOf("/");
  const parent = slash > 0 ? cleanRoot.slice(0, slash) : (winStyle ? `${cleanRoot.slice(0, 2)}/` : "/");
  const repoName = cleanRoot.slice(slash + 1) || "repo";
  const slug = slugifyBranch(branchOrPr);
  const rawBase = String(baseDir ?? "").trim();
  const normBase = rawBase ? (isWinDrivePath(rawBase) || winStyle ? rawBase.replace(/\\/g, "/") : rawBase) : "";
  const targetParent = normBase.replace(/\/+$/, "") || parent;
  if ((!targetParent.startsWith("/") && !isWinDrivePath(targetParent)) || targetParent.split("/").includes("..") || /[\0\r\n]/.test(targetParent)) {
    throw new Error("Invalid worktree base directory.");
  }
  const candidate = `${targetParent === "/" ? "" : targetParent}/${repoName}-wt-${slug}`;
  if (candidate === cleanRoot || candidate.split("/").includes("..")) {
    throw new Error("Unsafe worktree destination path.");
  }
  return winStyle && !rawBase ? candidate.replace(/\//g, "\\") : candidate;
}

/** `remote`: where the PR's repository is. Two repositories can both have a #42, so only origin's gets the short branch name. */
export function buildPrRefspec(prNumber, forgeKind = "github", remote = "origin") {
  const num = Number(String(prNumber ?? "").replace(/^#/, "").trim());
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error("PR/MR number must be a positive integer.");
  }
  const isGitLab = String(forgeKind ?? "").toLowerCase().includes("gitlab");
  const localBranch = `${isGitLab ? "mr" : "pr"}-${num}${remote === "origin" ? "" : `-${remote}`}`;
  const refspec = isGitLab
    ? `refs/merge-requests/${num}/head:refs/heads/${localBranch}`
    : `refs/pull/${num}/head:refs/heads/${localBranch}`;
  return { num, localBranch, refspec, forgeKind: isGitLab ? "gitlab" : "github" };
}

/** The main checkout, from `git worktree list --porcelain` in any of its worktrees. "" for a bare repository, which has none. */
export function mainCheckout(porcelain) {
  const [first, second] = String(porcelain ?? "").split(/\r?\n/);
  return first.startsWith("worktree ") && second !== "bare" ? first.slice(9) : "";
}

// Ctrl+C stops the command and not the script, which then says how it ended. -e: a line that fails is not lost behind the next.
const SETUP_SH = `git config --file "$1" "$2" running
MAIN_REPO=$3; export MAIN_REPO
trap : INT
sh -ec "$4"
code=$?
git config --file "$1" "$2" "$code"
[ "$code" = 0 ] || printf '\\n\\033[31m%s\\033[0m\\n' "初始化命令失败，退出码 \${code}。Agent 没有启动，worktree 还在。"`;

// PowerShell has no -e for programs: each statement runs by itself, and the first that fails ends it. In a PowerShell of its own, for `exit`.
const SETUP_PS = "$ErrorActionPreference='Stop'; foreach ($s in [scriptblock]::Create($env:HERDR_SETUP).Ast.EndBlock.Statements) { $global:LASTEXITCODE=0; . ([scriptblock]::Create($s.Extent.Text)); if ($LASTEXITCODE) { exit $LASTEXITCODE } }";

/** The program that runs a setup command in a terminal and writes how it ended to `result`, [file, key] for git config: "running", then the exit code. */
export function buildSetupArgv({ platform = "", result: [file, key], main, command }) {
  if (!isWinPlatform(platform)) return ["sh", "-c", SETUP_SH, "setup", file, key, main, command];
  const say = `git config --file ${psQuote(file)} ${psQuote(key)}`;
  return ["powershell.exe", "-NoLogo", "-NoProfile", "-NoExit", "-Command", [
    `${say} running`, `$env:MAIN_REPO=${psQuote(main)}`, `$env:HERDR_SETUP=${psQuote(command)}`,
    `powershell.exe -NoLogo -NoProfile -Command ${psQuote(SETUP_PS)}`, "$code=$LASTEXITCODE", `${say} "$code"`,
    "if ($code) { Write-Host \"`n初始化命令失败，退出码 ${code}。Agent 没有启动，worktree 还在。\" -ForegroundColor Red }",
  ].join("; ")];
}

// Finishes a worktree whose checkout was cut off, and leaves one alone that has an index: git writes that last, and someone may be
// at work there since. Every file that is there stays as it is; those that differ from the commit are printed, because one may be
// half written. git brings a `sh` for its aliases, on Windows too.
// shortcut: a sparse checkout gets all its files; `git sparse-checkout reapply` when somebody misses it.
const FINISH_SH = `unset GIT_DIR GIT_WORK_TREE
dir=$(git rev-parse --absolute-git-dir) || exit
if [ ! -f "$dir/index" ]; then
  export GIT_INDEX_FILE="$dir/herdr-index"
  rm -f "$GIT_INDEX_FILE" "$GIT_INDEX_FILE.lock"
  git read-tree HEAD || exit
  git checkout-index -a -q -u
  git update-index -q --refresh
  left=$(git ls-files -d | head -n 1)
  [ -z "$left" ] || { echo "$left" >&2; exit 1; }
  git -c core.quotePath=false diff-files --name-only
  mv "$GIT_INDEX_FILE" "$dir/index" && rm -f "$dir/index.lock" || exit
fi
[ "$(cat "$dir/locked" 2>/dev/null)" != initializing ] || rm -f "$dir/locked"`;
export const FINISH_ARGS = ["-c", "checkout.workers=0", "-c", "alias.sh=!sh", "sh", "-c", FINISH_SH, "finish"];

/** Whether a remote's address still leads to `repo` (owner/name, or host/group/name). */
export function remoteIsRepo(url, repo) {
  const parts = (x) => String(x ?? "").trim().toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "").split(/[/:]/).filter(Boolean);
  const want = parts(repo), path = want.length > 2 && want[0].includes(".") ? want.slice(/^\d+$/.test(want[1]) ? 2 : 1) : want;
  return path.length > 1 && parts(url).slice(-path.length).join("/") === path.join("/");
}

export function buildWorktreeInspectScript() {
  return `B=$1; WT=$2
cd "$WT" 2>/dev/null || { printf '\\n%s:EXISTS\\n0\\n%s:END\\n' "$B" "$B"; exit 0; }
printf '\\n%s:EXISTS\\n1' "$B"
TOP=$(git --no-optional-locks rev-parse --show-toplevel 2>/dev/null || true)
GDIR=$(git --no-optional-locks rev-parse --git-dir 2>/dev/null || true)
CDIR=$(git --no-optional-locks rev-parse --git-common-dir 2>/dev/null || true)
printf '\\n%s:TOP\\n%s' "$B" "$TOP"
printf '\\n%s:GDIR\\n%s' "$B" "$GDIR"
printf '\\n%s:CDIR\\n%s' "$B" "$CDIR"
printf '\\n%s:BRANCH\\n' "$B"
git --no-optional-locks symbolic-ref --short -q HEAD 2>/dev/null || true
printf '\\n%s:HEAD\\n' "$B"
git --no-optional-locks rev-parse -q --verify HEAD 2>/dev/null || true
LOCKED=0
if [ -n "$GDIR" ] && [ -f "$GDIR/locked" ]; then LOCKED=1; fi
printf '\\n%s:LOCKED\\n%s' "$B" "$LOCKED"
MERGED=0
BR=$(git --no-optional-locks symbolic-ref --short -q HEAD 2>/dev/null || true)
if [ -n "$BR" ]; then
  BASE=$(git --no-optional-locks symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' || true)
  [ -z "$BASE" ] && BASE="main"
  if git --no-optional-locks rev-parse -q --verify "$BASE" >/dev/null 2>&1; then
    if git --no-optional-locks merge-base --is-ancestor HEAD "$BASE" 2>/dev/null; then MERGED=1; fi
  fi
fi
printf '\\n%s:MERGED\\n%s' "$B" "$MERGED"
printf '\\n%s:END\\n' "$B"`;
}

export function parseWorktreeInspectOutput(stdout, boundary) {
  const sec = new Map();
  const parts = String(stdout ?? "").split(`\n${boundary}:`);
  for (let i = 1; i < parts.length; i++) {
    const nl = parts[i].indexOf("\n");
    if (nl < 0) continue;
    const tag = parts[i].slice(0, nl);
    if (tag === "END") break;
    sec.set(tag, parts[i].slice(nl + 1).trim());
  }
  const exists = sec.get("EXISTS") === "1";
  const top = sec.get("TOP") ?? "";
  const gdir = sec.get("GDIR") ?? "";
  const cdir = sec.get("CDIR") ?? "";
  const gdirNorm = gdir.replace(/\\/g, "/");
  const cdirNorm = cdir.replace(/\\/g, "/");
  const isWorktree = Boolean(exists && top);
  const isLinked = Boolean(isWorktree && gdirNorm && cdirNorm && gdirNorm !== cdirNorm && gdirNorm.includes("/worktrees/"));
  return {
    exists,
    isWorktree,
    isMain: isWorktree && !isLinked,
    isLinked,
    top,
    commonDir: cdir,
    branch: sec.get("BRANCH") ?? "",
    headOid: sec.get("HEAD") ?? "",
    locked: sec.get("LOCKED") === "1",
    merged: sec.get("MERGED") === "1",
  };
}

// Formal safety planner for Worktree removal & optional branch deletion. `info` also has what
// worktreeLoss() found. `ignoredSeen`: the person has the list of ignored files on the screen.
export function evaluateWorktreeCleanup(info, { force = false, deleteBranch = false, ignoredSeen = false } = {}) {
  if (!info || !info.exists || !info.isWorktree) {
    return { allowed: false, needsForce: false, reasons: ["not-a-worktree"], gitWorktreeArgs: null, gitBranchArgs: null };
  }
  if (info.isMain || !info.isLinked) {
    return { allowed: false, needsForce: false, reasons: ["main-worktree"], gitWorktreeArgs: null, gitBranchArgs: null };
  }
  const reasons = [];
  if (info.commits.length) reasons.push(`commits:${info.commits.length}`);
  if (info.pushes?.length) reasons.push(`unpushed:${info.pushes.length}`);
  if (info.changes.length) reasons.push(`dirty:${info.changes.length}`);
  if (info.ignored.length && !ignoredSeen) reasons.push(`ignored:${info.ignored.length}`);
  if (info.locked) reasons.push("locked");
  if (info.submodules) reasons.push("submodules"); // git removes no worktree that has some, clean or not, without --force
  if (deleteBranch && info.branch && !info.merged) reasons.push("unmerged-branch");

  if (reasons.length > 0 && !force) {
    return { allowed: false, needsForce: true, reasons, gitWorktreeArgs: null, gitBranchArgs: null };
  }

  const gitWorktreeArgs = ["worktree", "remove", ...(force ? ["--force"] : []), ...(force && info.locked ? ["--force"] : []), info.top];
  // Not -d: git would compare with the branch the main folder happens to be on. The reasons above have settled it.
  const gitBranchArgs = deleteBranch && info.branch ? ["branch", "-D", info.branch] : null;
  return { allowed: true, needsForce: false, reasons, gitWorktreeArgs, gitBranchArgs };
}
