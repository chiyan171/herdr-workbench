// A commit that holds a worktree as it is now, with what nobody has committed or added yet. It is on no branch, and the
// worktree's files, index and branch stay as they are: the files go into a copy of the index. git drops it after some weeks.
import { exec, window as app } from "herdr";
import { isWinPlatform } from "./platform-runtime.js";
import { resolveTargetPlatform } from "./profiles-core.js";

const WHO = "-c user.name=Herdr -c user.email=herdr@localhost", QUIET = "-c core.hooksPath=/dev/null"; // a hook runs for the copy too
// With the time of the original: git looks closer at files as new as the index, and would miss a change made in the same second.
const SH = `index=$(git rev-parse --git-path index) && copy="$index-herdr-$$" && trap 'rm -f "$copy" "$copy.lock"' EXIT || exit 1
if [ -f "$index" ]; then cp -p "$index" "$copy" || exit 1; fi
GIT_INDEX_FILE=$copy; export GIT_INDEX_FILE
git ${QUIET} add -A && tree=$(git ${QUIET} write-tree) || exit 1
if [ "$tree" = "$(git rev-parse 'HEAD^{tree}')" ]; then git rev-parse HEAD; else git ${WHO} commit-tree -p HEAD -m snapshot "$tree"; fi`;
const PS = `$ErrorActionPreference = 'Stop'
$index = git rev-parse --git-path index; if ($LASTEXITCODE) { exit 1 }
$copy = "$index-herdr-$PID"
try {
  if (Test-Path -LiteralPath $index) { Copy-Item -LiteralPath $index -Destination $copy }
  $env:GIT_INDEX_FILE = $copy
  git ${QUIET} add -A; if ($LASTEXITCODE) { exit 1 }
  $tree = git ${QUIET} write-tree; if ($LASTEXITCODE) { exit 1 }
  if ($tree -eq (git rev-parse 'HEAD^{tree}')) { git rev-parse HEAD } else { git ${WHO} commit-tree -p HEAD -m snapshot $tree }
  exit $LASTEXITCODE
} finally { Remove-Item -LiteralPath $copy, "$copy.lock" -ErrorAction SilentlyContinue }`;

/** The commit's ID: HEAD itself when there is nothing else to keep. */
export async function snapshot(path, on) {
  const [cmd, args] = isWinPlatform(resolveTargetPlatform({ on, folder: path, appPlatform: app()?.platform })) ? ["powershell.exe", ["-NoProfile", "-Command", PS]] : ["sh", ["-c", SH, "snapshot"]];
  const r = await exec(cmd, args, { cwd: path, on, timeout: 120000 });
  const id = r.stdout.trim().split(/\s+/).at(-1);
  if (r.code !== 0 || !/^[0-9a-f]{40,64}$/.test(id)) throw new Error(`读不到 ${path} 里的改动：${(r.stderr || r.stdout || "git failed").trim()}`);
  return id;
}
