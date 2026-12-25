// What the popup runs: the listing of the project's files. And the files opened lately.

import { appHome, exec, home, shared, setShared, window as app } from "herdr";
import * as match from "./match.js";
import { findNodeBin, isWinPlatform } from "./platform-runtime.js";
import { pathUnder } from "./paths.js";

// How long a listing may take, and the most it may say, in bytes.
const TIMEOUT = 10000, BYTES = 4000000;
// The files opened lately, by project: { "<machine>\n<folder>": [path under it, newest first] }.
const RECENT = "go-to-file.recent";
// How many are kept for a project, and for how many projects.
const PER = 12, PROJECTS = 40;

// The project's files, as ripgrep lists them: all but what git ignores and git's own folder,
// dotfiles too. That is what the Search panel searches.
//   $1: the most lines, $2: the most bytes. The rest: patterns, each of which a path must match
//   (match.pattern()). A word typed is only ever one of these arguments, never part of this text.
// It says the repository's top folder (empty outside one) and the folder it runs in, under that
// top, each on a line, then the files from the top (from the folder itself outside a
// repository), sorted, and an empty line: what tells a whole answer from one cut short.
// 127: there is no ripgrep.
// Lists project files: rg --files (fastest) -> git ls-files (in git repos) -> pruned find (anywhere).
// Works 100% on remote SSH hosts even when ripgrep (rg) is not installed!
const LIST = `PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
n=$1; c=$2; shift 2
if top=$(git rev-parse --show-toplevel 2>/dev/null); then pre=$(git rev-parse --show-prefix 2>/dev/null); cd "$top" || exit 1; else top=; pre=; fi
# Every name ends in a NUL, as git escapes some names otherwise. A line feed inside one becomes \\001 (match.read()).
lines() { LC_ALL=C tr '\\n\\0' '\\001\\n'; }
if command -v rg >/dev/null 2>&1; then
  narrow() { if [ $# -eq 0 ]; then cat; else p=$1; shift; rg --ignore-case --no-line-number --no-filename --color never --regexp "$p" - | narrow "$@"; fi; }
  list_all() { rg --files --null --hidden --glob '!.git' ./ 2>/dev/null | lines; }
else
  narrow() { if [ $# -eq 0 ]; then cat; else p=$1; shift; grep -iE -- "$p" | narrow "$@"; fi; }
  if [ -n "$top" ]; then
    list_all() { git ls-files -z -co --exclude-standard 2>/dev/null | lines | LC_ALL=C sed 's|^|./|'; }
  else
    list_all() { find . \\( -name .git -o -name node_modules -o -name .venv -o -name venv -o -name target -o -name dist -o -name build -o -name .cache \\) -prune -o -type f -print0 2>/dev/null | lines; }
  fi
fi
{ printf '%s\\n%s\\n' "$top" "$pre"; list_all | narrow "$@" | head -n "$n" | LC_ALL=C sort; echo; } | head -c "$c"`;

export { LIST as LIST_SCRIPT };

const listCache = globalThis[Symbol.for("go-to-file.listCache.v1")] instanceof Map
  ? globalThis[Symbol.for("go-to-file.listCache.v1")]
  : (globalThis[Symbol.for("go-to-file.listCache.v1")] = new Map());
const LIST_CACHE_TTL_MS = 60000;
const LIST_CACHE_STALE_MS = 15000;
const LIST_CACHE_MAX = 20;

export function getCachedList(cwd, on, now = Date.now()) {
  const k = key(cwd, on);
  const hit = listCache.get(k);
  if (!hit || now - hit.at > LIST_CACHE_TTL_MS) return null;
  return { data: hit.data, stale: now - hit.at > LIST_CACHE_STALE_MS };
}

export function setCachedList(cwd, on, data, now = Date.now()) {
  if (!data || data.error) return;
  const k = key(cwd, on);
  listCache.delete(k);
  listCache.set(k, { data, at: now });
  if (listCache.size > LIST_CACHE_MAX) listCache.delete(listCache.keys().next().value);
}

// Lists the files of the project the folder `cwd` is in, on the machine `on`: those that match
// every one of `patterns`, all of them with none. Resolves with what match.read() gives, or
// with { error }.
export async function list(cwd, on, patterns = []) {
  let done;
  try {
    if (!on && isWinPlatform(app()?.platform)) {
      const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });
      if (!node) return { error: "Node.js not found to list files" };
      done = await exec(node, [`${appHome()}/mods/go-to-file/list-files.mjs`, cwd, String(match.MOST + 1), String(BYTES), ...patterns], { cwd, timeout: TIMEOUT });
    } else {
      done = await exec("sh", ["-c", LIST, "go-to-file", String(match.MOST + 1), String(BYTES), ...patterns], { cwd, on, timeout: TIMEOUT });
    }
  }
  catch (e) {
    const said = String(e?.message ?? e);
    return { error: /tim(ed|e) ?out/i.test(said) ? "Listing the files took too long" : said };
  }
  if (done.code !== 0) return { error: done.stderr.trim() || "The files could not be listed" };
  const parsed = match.read(done.stdout, cwd);
  if (!patterns.length && !parsed.error) setCachedList(cwd, on, parsed);
  return parsed;
}

export const key = (root, on) => `${on ?? ""}\n${root}`;

// A path under an absolute folder: a root of `/` would give `//x` (Herdr's Files, 0.1.19).
// The root keeps the terminal's spelling; only the one slash between is added.
export const under = (root, path) => pathUnder(root, path);

// The files opened lately in a project, newest first.
export function recent(project) {
  const kept = shared(RECENT)?.[project];
  return Array.isArray(kept) ? kept.filter((p) => typeof p === "string") : [];
}

// `path` was opened: it is the newest of its project, and its project the newest of all.
export function remember(project, path) {
  const all = shared(RECENT), kept = all && typeof all === "object" && !Array.isArray(all) ? { ...all } : {};
  const mine = [path, ...recent(project).filter((p) => p !== path)].slice(0, PER);
  delete kept[project];
  const names = Object.keys(kept);
  for (const old of names.slice(0, Math.max(0, names.length - PROJECTS + 1))) delete kept[old];
  setShared(RECENT, { ...kept, [project]: mine });
}
