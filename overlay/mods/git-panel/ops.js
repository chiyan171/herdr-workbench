// What the panel does to a repository, and how its menu and dialogs ask for it.
//
// A menu or a dialog is a short-lived copy of this mod: it is gone before a program it started
// could answer. So it leaves a request in shared state, and the panel, which stays, takes it,
// runs it and reports what went wrong. Every request has { op, root, on }, and may have
// `expect`: what must still be true when it runs (below). A request is one of:
//   { op: "fetch" }                              every remote, pruning branches gone from them
//   { op: "pull" }                               the current branch, fast-forward only
//   { op: "push", branch, remote, remoteBranch?, track, told? }   never forced, and asks before it goes to another branch; track: also set the
//                                                upstream; remoteBranch: when its name differs
//   { op: "forward", branch, remote, remoteBranch }  a branch that is not the current one, up to
//                                                its remote's: git refuses unless it is a fast-forward
//   { op: "switch", branch }                     a local branch
//   { op: "track", name }                        a remote branch ("origin/x"), as a local one
//   { op: "branch", name, at, go }               a new branch at `at`; go: switch to it
//   { op: "branch-delete", name }                only one that is merged (`-d`)
//   { op: "tag", name, at }   { op: "tag-delete", name }   { op: "tag-push", name, remote }
//   { op: "stash", message? }                    everything uncommitted, untracked files too
//   { op: "stash-apply", ref }   { op: "stash-pop", ref }   { op: "stash-drop", ref }
//   { op: "stage", paths, anyway? }  { op: "unstage", paths }   paths under root; none: everything;
//                                                anyway: also a file that still looks unresolved
//   { op: "discard", path }                      the file's changes, staged ones too, kept as a stash
//   { op: "discard-all", includeUntracked }      both tracked groups, optionally untracked, kept as one stash
//   { op: "commit", message, all }               all: stage everything first
//   { op: "worktree-remove", path, force, seen? }   asks first, with what is lost for good; its yes has
//                                                that list as `seen`, and more than that asks again
//   { op: "worktree-prune", seen? }              the same, when commits go with it that no branch has
//   { op: "copy", text }   { op: "url", url }   { op: "edit", path }   { op: "show", sha }
//   { op: "failure", run }                        opens the failed run's read-only inspector
//   { op: "repo", to }   { op: "writer", id }    the panel's own (main.js): no program is run,
//                                                or none on the repository
//   { op: "open-checkout", branch, space? }      navigate to a terminal already on that branch
//
// `expect` is { branch?, refs?: [[name, sha]] }: the branch HEAD is on (null: detached) and
// what names must still lead to. The panel shows what was true a moment ago, and an agent may
// have switched branch, or a stash may have moved down the list, between the click and the
// run: then the request is refused and nothing is touched.

import { exec, shared, setShared, home, window as app } from "herdr";
import { readdir } from "fs/promises";
import { isOwnPlace, READ, parseStatus, parseWorktrees } from "./git.js";
import { guard, probe } from "./git-guard.js";
import { fileExists, isWinPlatform } from "./platform-runtime.js";
import { normSlash, pathParent } from "./paths.js";
import { goneLoss, losesMore, lossCount, worktreeLoss } from "./worktree-loss.js";
export { probe };

const KEY = "git-panel.request";
// A request older than this was left by a window that closed before taking it.
const FRESH = 10000;
// A push or a fetch waits for the network, and a commit for the repository's hooks.
const LONG = 120000;
const CHECKOUT = 600000; // a whole folder is written or deleted: cut off, half of it is left

export function request(r) {
  setShared(KEY, { ...r, at: Date.now() });
}

export const waiting = () => Boolean(shared(KEY));

// The waiting request, taken: nobody else gets it. `mine` says whether it is for the copy
// that asks (its repository): another copy's is left for that one, until it is too old.
export function take(mine) {
  const r = shared(KEY);
  if (!r) return null;
  const fresh = Date.now() - (r.at ?? 0) < FRESH;
  if (fresh && !mine(r)) return null;
  setShared(KEY, null);
  return fresh ? r : null;
}

// The repositories under a folder: the folders that hold a `.git`, as deep as $2 says, without
// going into one that was found, into the folders of installed packages or into a site's
// uploaded files (`uploads`: half a million of them in one WordPress site here, five seconds
// to walk). The script has no values in it: the folder and the depth are its arguments.
const BELOW = 'find "$1" -maxdepth "$2" \\( -name node_modules -o -name .venv -o -name venv -o -name target -o -name vendor -o -name uploads -o -name Library -o -name .cache -o -name .Trash \\) -prune -o -name .git -print -prune 2>/dev/null | head -n 80';
const SKIP_BELOW = new Set(["node_modules", ".venv", "venv", "target", "vendor", "uploads", "Library", ".cache", ".Trash", ".git"]);
// A folder that is not searched: a home folder, or the top of the disk, is too much to read.
const tooWide = (dir) => {
  const s = normSlash(dir).replace(/\/+$/, "") || "/";
  const h = normSlash(home()).replace(/\/+$/, "");
  return s === "/" || /^[a-zA-Z]:\/?$/.test(s) || (h && s.toLowerCase() === h.toLowerCase())
    || /^\/(Users|home)\/[^/]+$/.test(s) || /^[a-zA-Z]:\/Users\/[^/]+$/i.test(s) || s === "/root";
};

// The repositories inside `dir` (not `dir` itself), as their top folders, sorted.
export async function below(dir, on, depth) {
  if (tooWide(dir)) return [];
  if (!on && isWinPlatform(app()?.platform)) {
    const out = [];
    const maxD = Math.min(Math.max(1, Number(depth) || 3), 4);
    const rootClean = normSlash(dir).replace(/\/+$/, "");
    const queue = [{ cur: rootClean, d: 0 }];
    while (queue.length && out.length < 80) {
      const { cur, d } = queue.shift();
      if (d > 0 && await fileExists(`${cur}/.git`)) {
        out.push(cur);
        continue;
      }
      if (d >= maxD) continue;
      let ents;
      try { ents = await readdir(cur); } catch { continue; }
      for (const e of ents) {
        const name = typeof e === "string" ? e : e?.name;
        if (!name || SKIP_BELOW.has(name) || name.startsWith(".")) continue;
        queue.push({ cur: `${cur}/${name}`, d: d + 1 });
      }
    }
    return out.sort();
  }
  try {
    const r = await exec("sh", ["-c", BELOW, "git-panel", dir, String(depth)], { on, timeout: 10000 });
    return r.stdout.split("\n").filter((l) => l.endsWith("/.git")).map((l) => l.slice(0, -5)).filter((d) => d && d !== dir).sort();
  } catch { return []; }
}

// The repositories a repository is inside of, the outermost first: at most three.
export async function around(root, on) {
  const out = [];
  let dir = normSlash(root).replace(/\/+$/, "");
  for (let i = 0; i < 3; i++) {
    const up = pathParent(dir);
    if (!up || up === dir || tooWide(up)) break;
    const r = await exec("git", [...READ, "rev-parse", "--show-toplevel"], { cwd: up, on }).catch(() => null);
    const top = r?.code === 0 ? normSlash(r.stdout.trim()).replace(/\/+$/, "") : "";
    if (!top || top === dir || out.includes(top)) break;
    out.unshift(top);
    dir = top;
  }
  return out;
}

// The ops that only look, resolve an in-progress state, or manage linked worktrees safely.
const HARMLESS = new Set([
  "fetch", "state-abort", "state-continue",
  "branch-unset-upstream", "prune-gone-branches",
  "worktree-add", "worktree-remove", "worktree-lock", "worktree-unlock",
  "worktree-move", "worktree-prune", "worktree-repair",
]);
const STATE_CMD = { Merge: "merge", Rebase: "rebase", "Cherry-pick": "cherry-pick", Revert: "revert" };

// The lines git writes around the two sides of a conflict, at its default width or wider.
const MARKS = "^(<{7,}|>{7,}|[|]{7,})([[:space:]]|$)|^={7}[[:space:]]*$";

// The files git holds as in conflict, each with the versions it has of it: "123" is the common
// one and both sides, "12" a file the other side deleted.
async function conflicts(git) {
  const out = new Map();
  const index = await git(["ls-files", "--unmerged", "-z"]);
  for (const entry of index.stdout.split("\0")) {
    const tab = entry.indexOf("\t"), path = entry.slice(tab + 1);
    if (tab > 0) out.set(path, (out.get(path) ?? "") + entry[tab - 1]);
  }
  return out;
}

// Those of `paths` (none: of all) that nobody has clearly resolved: conflict marks are left in
// the text, or git wrote none (a binary file, or one side deleted it) and left one side's version.
async function unresolved(git, paths) {
  const named = paths?.length ? new Set(paths) : null, sides = await conflicts(git);
  const all = [...sides.keys()].filter((path) => !named || named.has(path)), clean = new Set();
  for (const batch of chunkPaths(all.filter((path) => sides.get(path).endsWith("23")))) {
    const text = await git(["--literal-pathspecs", "grep", "--no-color", "-I", "-L", "-z", "-E", "-e", MARKS, "--", ...batch]);
    if (text.code > 1) throw new Error(complaint(text, "The files in conflict could not be read"));
    for (const path of text.stdout.split("\0")) clean.add(path);
  }
  return all.filter((path) => !clean.has(path));
}

const some = (paths) => paths.slice(0, 3).join(", ") + (paths.length > 3 ? ` and ${paths.length - 3} more` : "");

// Why a request can't run now: { error }, with `confirm` when the person may say yes to it, or null.
async function refused(r, git) {
  const named = Boolean(r.paths?.length);
  // Staging a file is how a conflict is marked as resolved. Unstaging everything is not let
  // through: git ends the merge with it.
  const resolving = r.op === "stage" || (r.op === "unstage" && named);
  const reason = await guard(r.root, r.on, git, r.expect, !HARMLESS.has(r.op) && !resolving);
  if (reason) return { error: reason };
  if (r.op === "state-continue" || (r.op === "commit" && !r.all)) {
    const left = await conflicts(git);
    if (left.size) return { error: `Resolve and stage first: ${some([...left.keys()])}` };
  }
  if (r.op === "state-continue" && r.state === "Rebase") {
    // Git goes on with a rebase only when nothing is unstaged, and says so as if there were a conflict.
    const files = (await git(["diff", "--name-only", "-z", "--ignore-submodules"])).stdout.split("\0").filter(Boolean);
    if (files.length) return { error: `Stage first, a rebase doesn't go on with unstaged changes: ${some(files)}` };
  }
  if ((r.op === "commit" && r.all) || (r.op === "stage" && !r.anyway)) {
    const left = await unresolved(git, r.paths);
    if (left.length && named) return { error: `Not resolved yet: ${some(left)}`, confirm: {
      title: "Stage a file that looks unresolved?",
      detail: `${some(left)} still has conflict marks in it, or holds only one side's version. Staging it tells Git that it is final as it is now.`,
      button: "Stage Anyway", request: { ...r, anyway: true },
    } };
    if (left.length) return { error: `Resolve first, or stage by itself: ${some(left)}` };
  }
  return null;
}

// What git said went wrong, without the hints it adds for someone at a terminal.
function complaint(r, fallback) {
  const lines = `${r.stderr}\n${r.stdout}`.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("hint:"));
  if (lines.some((l) => l.includes("would be overwritten"))) return "Uncommitted changes would be overwritten: commit or stash them first";
  // These say only that it failed. What the server or ssh said of it is in the lines before them.
  const why = lines.filter((l) => !/^(error: failed to push some refs|fatal: Could not read from remote repository|To )/.test(l));
  const rejected = why.find((l) => l.includes("rejected]")), remote = why.filter((l) => /^remote: *\S/.test(l)).map((l) => l.replace(/^remote: */, ""));
  const said = why.find((l) => /^(fatal|error):/.test(l)) ?? (rejected ? [rejected.replace(/^! */, ""), ...remote.slice(0, 3)].join(" · ") : why[0] ?? lines[0]);
  return said ? said.replace(/^(fatal|error): /, "") : fallback;
}

// Stash restores deleted tracked paths. Git can overwrite an untracked or ignored
// replacement at the same path (or with a file/directory collision). An included
// replacement can also collide with the tracked copy when recovering the stash.
function discardCollision(deleted, entries, ignoreCase) {
  const normalize = (path) => ignoreCase ? path.toLowerCase() : path;
  const tracked = new Set(deleted.map(normalize)), parents = new Set();
  for (const path of tracked) {
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) parents.add(path.slice(0, slash));
  }
  for (const entry of entries.split("\0")) {
    if (!entry.startsWith("? ") && !entry.startsWith("! ")) continue;
    const name = entry.slice(2).replace(/\/$/, ""), path = normalize(name);
    if (tracked.has(path) || parents.has(path)) return name;
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      if (tracked.has(path.slice(0, slash))) return name;
    }
  }
  return null;
}

// Split large path lists into safe argv chunks to prevent macOS/Linux E2BIG (ARG_MAX) crashes
// when staging or unstaging 10,000-50,000+ files at once.
export function chunkPaths(paths, maxBytes = 64000, maxCount = 500) {
  if (!Array.isArray(paths) || paths.length === 0) return [];
  const chunks = [];
  let cur = [], bytes = 0;
  for (let i = 0; i < paths.length; i++) {
    const p = String(paths[i] ?? "");
    if (!p) continue;
    // Conservative UTF-8 byte estimate (3 bytes per UTF-16 code unit + null terminator)
    const pBytes = p.length * 3 + 1;
    if (cur.length > 0 && (cur.length >= maxCount || bytes + pBytes > maxBytes)) {
      chunks.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(p);
    bytes += pBytes;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

// Git over the network. A prompt for a password would wait for ever: nobody is there to answer it.
const windowsHere = (on) => !on && isWinPlatform(app()?.platform);
const network = (args, at, timeout = LONG) => (windowsHere(at.on)
  ? exec("git", ["-c", "credential.interactive=never", "-c", "core.askPass=", ...args], { ...at, timeout })
  : exec("env", ["GIT_TERMINAL_PROMPT=0", "git", ...args], { ...at, timeout }));

// What a branch of a remote is now, asked there: { sha } (null: there is none), or { error }.
export async function remoteTip({ root, on, remote, branch }) {
  const ref = `refs/heads/${branch}`, r = await network(["ls-remote", "--heads", "--", remote, ref], { cwd: root, on }, 30000);
  if (r.code !== 0) return { error: complaint(r, "没有回应") };
  // The pattern also finds "refs/heads/a/refs/heads/b".
  return { sha: r.stdout.split("\n").map((l) => l.trim().split("\t")).find(([, name]) => name === ref)?.[0] ?? null };
}

// Runs a request. Resolves with { error }, or with {} or { note } (something to say). An error
// may have `confirm`: the question to ask (confirm.js) whose yes makes the request run.
export async function perform(r) {
  const at = { cwd: r.root, on: r.on };
  const git = (args) => exec("git", [...READ, ...args], at);
  // A path is that file and no other: without this git reads `*`, `[` and a first `:` in a
  // name as a pattern, and "x*" would be every file that starts with x.
  const write = (args) => exec("git", ["--literal-pathspecs", ...args], { ...at, timeout: LONG });
  // Whole-worktree stashes have no path arguments. With --literal-pathspecs, Git can
  // save untracked files but leave them in the worktree when it cleans up.
  const stash = (args) => exec("git", ["stash", "push", ...args], { ...at, timeout: LONG });
  const localWin = windowsHere(r.on), net = (args) => network(args, at);
  const done = (result, fallback, note) => (result.code === 0 ? (note ? { note } : {}) : { error: complaint(result, fallback) });
  try {
    const why = await refused(r, git);
    if (why) return why;
    switch (r.op) {
      case "fetch": return done(await net(["fetch", "--all", "--prune"]), "The fetch failed");
      case "pull": return done(await net(["pull", "--ff-only"]), "The pull failed");
      case "push": {
        const there = r.remoteBranch ?? r.branch;
        if (!r.told && !isOwnPlace(r.branch, there)) return { error: `没有推送：${r.remote}/${there} 是别的分支`, confirm: { title: `推送到别的分支 ${there}？`,
          detail: `${r.branch} 的提交会直接进入 ${r.remote}/${there}，用这个分支的人都会拿到。`, button: `推送到 ${there}`, request: { ...r, told: true } } };
        return done(await net(["push", ...(r.track ? ["--set-upstream"] : []), r.remote, `refs/heads/${r.branch}:refs/heads/${there}`]), "The push failed");
      }
      case "forward": return done(await net(["fetch", r.remote, `refs/heads/${r.remoteBranch}:refs/heads/${r.branch}`]), "It could not be fast-forwarded");
      case "switch": return done(await write(["switch", "--", r.branch]), "The branch could not be switched to");
      case "track": return done(await write(["switch", "--track", "--", r.name]), "The branch could not be switched to");
      case "branch": return done(await write(r.go ? ["switch", "-c", r.name, r.at] : ["branch", "--", r.name, r.at]), "The branch could not be made");
      case "branch-delete": {
        const result = await write(["branch", "-d", "--", r.name]);
        if (result.code !== 0 && result.stderr.includes("not fully merged")) {
          return { error: `“${r.name}” has commits that are in no other branch. Right-click → Force Delete (-D) to delete anyway.` };
        }
        return done(result, "The branch could not be deleted");
      }
      case "branch-force-delete": return done(await write(["branch", "-D", "--", r.name]), "The branch could not be deleted");
      case "branch-unset-upstream": return done(await write(["branch", "--unset-upstream", "--", r.name]), "Could not unset upstream", `已取消 ${r.name} 的失效上游跟踪`);
      case "prune-gone-branches": {
        const listRes = await git(["for-each-ref", "--format=%(refname:short)%09%(upstream:track)%09%(HEAD)", "refs/heads"]);
        if (listRes.code !== 0) return done(listRes, "Could not list local branches");
        let deleted = 0, untracked = 0;
        for (const line of String(listRes.stdout || "").split("\n")) {
          if (!line.trim()) continue;
          const [bName, track = "", headMark = ""] = line.split("\t");
          if (!bName || !track.includes("gone")) continue;
          if (headMark !== "*") {
            const del = await write(["branch", "-d", "--", bName]);
            if (del.code === 0) { deleted++; continue; }
          }
          const unset = await write(["branch", "--unset-upstream", "--", bName]);
          if (unset.code === 0) untracked++;
        }
        return { note: `已清理 ${deleted} 个已合并分支，取消 ${untracked} 个未合并/当前分支的失效跟踪` };
      }
      case "branch-rename": return done(await write(["branch", "-m", "--", r.oldName, r.name]), "The branch could not be renamed");
      case "remote-delete": return done(await net(["push", r.remote, "--delete", r.branch]), "The remote branch could not be deleted");
      case "merge": return done(await write(["merge", "--no-edit", r.ref]), "The merge failed");
      case "rebase": return done(await write(["rebase", r.ref]), "The rebase failed");
      case "cherry-pick": return done(await write(["cherry-pick", r.sha]), "Cherry-pick failed");
      case "revert": return done(await write(["revert", "--no-edit", r.sha]), "Revert failed");
      case "reset-soft": return done(await write(["reset", "--soft", r.sha]), "Soft reset failed");
      case "reset-mixed": return done(await write(["reset", "--mixed", r.sha]), "Mixed reset failed");
      case "stash-branch": return done(await write(["stash", "branch", r.name, r.ref]), "Could not create branch from stash");
      case "state-abort": {
        const cmd = STATE_CMD[r.state];
        if (!cmd) return { error: `Cannot abort ${r.state || "operation"} from here` };
        return done(await write([cmd, "--abort"]), `Could not abort ${r.state}`);
      }
      case "state-continue": {
        const cmd = STATE_CMD[r.state];
        if (!cmd) return { error: `Cannot continue ${r.state || "operation"} from here` };
        return done(await (localWin
          ? exec("git", ["-c", "core.editor=true", cmd, "--continue"], { ...at, timeout: LONG })
          : exec("env", ["GIT_EDITOR=true", "git", "-c", "core.editor=true", cmd, "--continue"], { ...at, timeout: LONG })), `Could not continue ${r.state}`);
      }
      case "tag": return done(await write(["tag", "--", r.name, r.at]), "The tag could not be made");
      case "tag-delete": return done(await write(["tag", "-d", "--", r.name]), "The tag could not be deleted");
      case "tag-push": return done(await net(["push", r.remote, `refs/tags/${r.name}:refs/tags/${r.name}`]), "The push failed");
      case "stash": return done(await stash(["--include-untracked", ...(r.message ? ["-m", r.message] : [])]), "Nothing could be stashed");
      case "stash-apply": return done(await write(["stash", "apply", r.ref]), "The stash could not be applied");
      case "stash-pop": return done(await write(["stash", "pop", r.ref]), "The stash could not be applied");
      case "stash-drop": return done(await write(["stash", "drop", r.ref]), "The stash could not be dropped");
      case "stage": {
        if (!r.paths?.length) return done(await write(["add", "-A"]), "It could not be staged");
        for (const batch of chunkPaths(r.paths)) {
          const res = await write(["add", "-A", "--", ...batch]);
          if (res.code !== 0) return done(res, "It could not be staged");
        }
        return {};
      }
      // `reset` and not `restore --staged`: it also works before the first commit.
      case "unstage": {
        if (!r.paths?.length) return done(await write(["reset", "-q"]), "It could not be unstaged");
        // Not outside a merge: git keeps what it knew about an old, finished conflict.
        const underWay = (await probe(r.root, r.on))?.state;
        for (const batch of chunkPaths(r.paths)) {
          const res = await write(["reset", "-q", "--", ...batch]);
          if (res.code !== 0) return done(res, "It could not be unstaged");
          // A resolved file goes back to being in conflict. Left as HEAD has it, Continue would
          // commit without the other side's change. Git before 2.42 does it in a merge only.
          if (underWay) await write(["update-index", "--unresolve", "--", ...batch]);
        }
        return {};
      }
      case "discard": {
        // Nothing is thrown away: the file's changes become a stash, which can be applied
        // again. All of them, what is staged too: the file is as the last commit has it. Not
        // `--keep-index`, which would leave the staged part: that stash can't be applied
        // again over the staged part without a conflict.
        const result = await write(["stash", "push", "--include-untracked", "-m", `Discarded: ${r.path}`, "--", r.path]);
        return done(result, "It could not be discarded", "Kept as a stash");
      }
      case "discard-all": {
        const untracked = r.includeUntracked === true;
        const statusArgs = ["status", "--porcelain=v2", "-z", "--no-renames"];
        const status = await git([...statusArgs, untracked ? "--untracked-files=normal" : "--untracked-files=no"]);
        if (status.code !== 0) return { error: complaint(status, "The changes could not be checked") };
        if (!status.stdout) return { note: "No changes to discard" };
        const { staged, unstaged } = parseStatus(status.stdout);
        const deleted = [...staged, ...unstaged].filter((file) => file.mark === "D").map((file) => file.path);
        if (deleted.length) {
          const [current, caseSetting] = await Promise.all([
            git([...statusArgs, "--untracked-files=normal", "--ignored=matching"]),
            git(["config", "--type=bool", "--get", "core.ignoreCase"]),
          ]);
          if (current.code !== 0) return { error: complaint(current, "Untracked and ignored files could not be checked") };
          const collision = discardCollision(deleted, current.stdout, caseSetting.stdout.trim() === "true");
          if (collision) return { error: `Restoring a tracked file would overwrite “${collision}”. Move it out of the way first.` };
        }
        const result = await stash([...(untracked ? ["--include-untracked"] : []), "-m", "Discarded: all changes"]);
        return done(result, "The changes could not be discarded", "Kept as a stash");
      }
      case "commit": {
        if (r.all) {
          const staged = await write(["add", "-A"]);
          if (staged.code !== 0) return { error: complaint(staged, "The changes could not be staged") };
        }
        return done(await write(["commit", "-m", r.message]), "The commit failed");
      }
      case "worktree-add": {
        const target = String(r.path ?? "").trim();
        if (!target) return { error: "Worktree 路径不能为空" };
        const args = ["worktree", "add"];
        if (r.newBranch) {
          args.push("-b", String(r.newBranch).trim(), target);
          if (r.ref) args.push(String(r.ref).trim());
        } else {
          if (r.detach) args.push("--detach");
          args.push(target);
          if (r.ref) args.push(String(r.ref).trim());
        }
        return done(await exec("git", args, { ...at, timeout: CHECKOUT }), "创建 Worktree 失败", `已创建 Worktree: ${target}`);
      }
      case "worktree-remove": {
        const target = String(r.path ?? "").trim();
        if (!target) return { error: "Worktree 路径不能为空" };
        const known = parseWorktrees((await git(["worktree", "list", "--porcelain"])).stdout).find((w) => w.path === target);
        const loss = known?.prunable ? await goneLoss([known], r.root, r.on) : await worktreeLoss(target, r.on);
        const locked = known?.locked ? `已锁定${known.lockReason ? `（${known.lockReason}）` : ""}` : "";
        const no = loss.changes.length ? `有 ${loss.changes.length} 项改动未提交。先提交，或用「强制移除」` : locked ? `${locked}。先解锁，或用「强制移除」` : loss.submodules ? "里面有子模块，Git 只肯强制移除。请用「强制移除」" : "";
        if (no && !r.force) return { error: `没有移除：${no}` };
        if (!r.seen || losesMore(loss, r.seen)) {
          const n = lossCount(loss), what = r.force ? "强制移除" : "移除";
          return { error: "Removing it needs a yes", confirm: {
            title: `${what} Worktree “${target.slice(target.lastIndexOf("/") + 1)}”?`,
            detail: `将删除目录 ${target} 及其 worktree 注册信息。${locked ? `它${locked}，可能有人或程序还在用。` : ""}${n ? `${r.seen ? "列表有变化，请再看一遍：" : ""}下面 ${n} 项会永久删除，不进废纸篓：` : "里面没有会丢失的内容。"}`,
            loss: n ? loss : null, button: n ? `永久删除 ${n} 项并移除` : `${what} Worktree`, danger: true, request: { ...r, seen: loss },
          } };
        }
        const args = ["worktree", "remove", ...(r.force ? ["--force"] : []), ...(r.force && locked ? ["--force"] : []), target];
        return done(await exec("git", args, { ...at, timeout: CHECKOUT }), "移除 Worktree 失败", "已移除 Worktree");
      }
      case "worktree-lock": {
        const target = String(r.path ?? "").trim();
        if (!target) return { error: "Worktree 路径不能为空" };
        const args = ["worktree", "lock", ...(r.reason ? ["--reason", String(r.reason).trim()] : []), target];
        return done(await exec("git", args, { ...at, timeout: LONG }), "锁定 Worktree 失败", "已锁定 Worktree");
      }
      case "worktree-unlock": {
        const target = String(r.path ?? "").trim();
        if (!target) return { error: "Worktree 路径不能为空" };
        return done(await exec("git", ["worktree", "unlock", target], { ...at, timeout: LONG }), "解锁 Worktree 失败", "已解锁 Worktree");
      }
      case "worktree-move": {
        const from = String(r.from ?? "").trim(), to = String(r.to ?? "").trim();
        if (!from || !to) return { error: "源路径与目标路径不能为空" };
        return done(await exec("git", ["worktree", "move", from, to], { ...at, timeout: LONG }), "移动 Worktree 失败", `已移动到 ${to}`);
      }
      case "worktree-prune": {
        const list = await git(["worktree", "list", "--porcelain"]), plan = await git(["worktree", "prune", "--dry-run", "--verbose"]);
        for (const x of [list, plan]) if (x.code !== 0) return done(x, "清理失效 Worktree 失败");
        const all = parseWorktrees(list.stdout), gone = all.filter((w) => w.prunable);
        // git before 2.31 doesn't mark them.
        if (!gone.length && `${plan.stdout}${plan.stderr}`.trim() && all.some((w) => w.detached)) return { error: "没有清理：这个 git 说不清哪些 Worktree 已失效，请升级 git（2.31 起）" };
        const loss = await goneLoss(gone, r.root, r.on), n = lossCount(loss);
        if (n && (!r.seen || losesMore(loss, r.seen))) return { error: "Pruning needs a yes", confirm: {
          title: "清理失效 Worktree?", detail: `这些 Worktree 的目录已经不在，但 git 还留着它们的提交。清理后下面 ${n} 个提交会丢失：`,
          loss, button: `丢弃 ${n} 个提交并清理`, danger: true, request: { ...r, seen: loss },
        } };
        return done(await exec("git", ["worktree", "prune"], { ...at, timeout: LONG }), "清理失效 Worktree 失败", "已清理失效 Worktree");
      }
      case "worktree-repair":
        return done(await exec("git", ["worktree", "repair"], { ...at, timeout: LONG }), "修复 Worktree 引用失败", "已修复 Worktree 引用");
      default: return { error: `Unknown request “${r.op}”` };
    }
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}
