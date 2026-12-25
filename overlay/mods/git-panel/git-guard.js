// Shared with git-diff. Check the checkout and any refs a write was based on.
import { exec, window as app } from "herdr";
import { fileExists, isWinPlatform } from "./platform-runtime.js";
import { normSlash } from "./paths.js";

// Start the shell on the target machine even when the checkout has disappeared.
// Git's C-locale discovery error distinguishes a missing folder from a denied chdir.
const PROBE = `
export LC_ALL=C
unset CDPATH
top=$(git -C "$1" rev-parse --show-toplevel) || exit 3
cd -P "$1" || exit 1
dir=$(git rev-parse --absolute-git-dir) || exit 1
common=$(git rev-parse --git-common-dir) || exit 1
common=$(cd -P "$common" && pwd -P) || exit 1
printf '%s\\n' "$top" "$dir" "$common"
for f in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG; do
  if [ -e "$dir/$f" ]; then echo "$f"; fi
done`;
const UNDER_WAY = { "rebase-merge": "Rebase", "rebase-apply": "Rebase", MERGE_HEAD: "Merge", CHERRY_PICK_HEAD: "Cherry-pick", REVERT_HEAD: "Revert", BISECT_LOG: "Bisect" };

const UNDER_WAY_KEYS = Object.keys(UNDER_WAY);

export async function probe(cwd, on) {
  if (!cwd) return null;
  if (!on && isWinPlatform(app()?.platform)) {
    const r = await exec("git", ["--no-optional-locks", "-C", cwd, "rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], { timeout: 5000 });
    if (r.code !== 0) {
      const message = r.stderr.trim();
      if (
        /fatal: cannot change to /i.test(message) ||
        /^fatal: not a git repository(?: \(|:|$)/i.test(message) ||
        /^fatal: this operation must be run in a work tree/i.test(message)
      ) return null;
      throw new Error(message || "Could not read the Git checkout");
    }
    const lines = r.stdout.replace(/\r/g, "").trim().split("\n");
    const root = normSlash(lines[0] ?? "").replace(/\/+$/, "");
    const dir = normSlash(lines[1] ?? "").replace(/\/+$/, "");
    let common = normSlash(lines[2] ?? "").replace(/\/+$/, "");
    if (common === ".git" || (common && !/^(?:\/|[a-zA-Z]:\/)/.test(common))) {
      common = `${root}/${common}`.replace(/\/+/g, "/");
    }
    if (!root) return null;
    const found = await Promise.all(UNDER_WAY_KEYS.map(async (f) => ((await fileExists(`${dir}/${f}`)) ? f : null)));
    const state = UNDER_WAY[found.find(Boolean)] ?? null;
    return { root, dir, common: common || dir, state };
  }
  const r = await exec("sh", ["-c", PROBE, "git-probe", cwd], { on });
  if (r.code !== 0) {
    const message = r.stderr.trim();
    if (r.code === 3 && (
      message === `fatal: cannot change to '${cwd}': No such file or directory` ||
      message === `fatal: cannot change to '${cwd}': Not a directory` ||
      /^fatal: not a git repository(?: \(|:|$)/.test(message) ||
      message === "fatal: this operation must be run in a work tree"
    )) return null;
    throw new Error(message || "Could not read the Git checkout");
  }
  const [root, dir, common, ...rest] = r.stdout.split("\n");
  if (!root) return null;
  return { root, dir, common, state: UNDER_WAY[rest.find((line) => UNDER_WAY[line])] ?? null };
}

export async function guard(root, on, git, expect, checkOperation = true) {
  const at = await probe(root, on);
  const sameRoot = at && (isWinPlatform(app()?.platform) && !on
    ? normSlash(at.root).replace(/\/+$/, "").toLowerCase() === normSlash(root).replace(/\/+$/, "").toLowerCase()
    : at.root === root);
  if (!sameRoot) return "This is no longer the same Git checkout";
  if (checkOperation && at.state) {
    // The panel has no buttons for a bisect.
    return at.state === "Bisect" ? "Bisect in progress: end it with “git bisect reset” first" : `${at.state} in progress: press Continue or Abort first`;
  }
  if (!expect) return null;
  if ("branch" in expect) {
    // --short can say "heads/main" when a tag is called main too.
    const head = await git(["symbolic-ref", "-q", "HEAD"]);
    const branch = head.code === 0 ? head.stdout.trim().replace(/^refs\/heads\//, "") : null;
    if (branch !== (expect.branch ?? null)) return `The branch changed (now ${branch ?? "no branch"}): nothing was done`;
  }
  for (const [name, sha] of expect.refs ?? []) {
    const now = await git(["rev-parse", "-q", "--verify", name]);
    const found = now.code === 0 ? now.stdout.trim() : null;
    if (found !== sha) return `${name} is not what it was a moment ago: nothing was done`;
  }
  return null;
}
