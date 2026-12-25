// What is gone for good when a worktree's folder is deleted, and the list of it a person reads before
// saying yes. The same file is in agent-orchestrator and git-panel (scripts/sync-shared.mjs).
import { div } from "gpui-kit";
import { h_flex, v_virtual_list } from "gpui-base";
import { exec } from "herdr";
import { scrollLane } from "./scroll-lane.js";

const KINDS = { commits: "不在任何分支上的提交，要保留请先建分支", pushes: "子模块里没有推送的提交，要保留请先推送", changes: "未提交的改动", ignored: "被 Git 忽略的文件" };
const ROW = 20;

// Commits that no branch, tag or remote has, as "sha subject". With its worktree goes the only name git has for them.
async function strayCommits(heads, cwd, on) {
  const r = await exec("git", ["log", "--no-show-signature", "--format=%h %s", ...heads, "--not", "--branches", "--tags", "--remotes", "--"], { cwd, on, timeout: 30000 });
  if (r.code !== 0) throw new Error(`无法检查 ${cwd} 里的提交：${(r.stderr || r.stdout || "git log failed").trim()}`);
  return r.stdout.split("\n").filter(Boolean);
}

// The same for worktrees whose folder is gone already, as `git worktree list` has them: only commits are left.
export async function goneLoss(entries, cwd, on) {
  const heads = entries.filter((w) => w.detached).map((w) => w.sha);
  return { commits: heads.length ? await strayCommits(heads, cwd, on) : [], pushes: [], changes: [], ignored: [] };
}

// Why it is locked, and its submodules, each with its changes and what no remote has. Their whole repositories are in the folder
// that goes. Every record ends in a NUL and begins with what it is: # / = or the two letters of git status. git brings a `sh` for
// its aliases, on Windows too.
const REST_SH = `unset GIT_DIR GIT_WORK_TREE
lock=$(git rev-parse --git-path locked) && [ -f "$lock" ] && printf '#%s\\0' "$(cat "$lock")"
[ -d "$(git rev-parse --git-path modules)" ] && printf '/\\0'
git submodule foreach --quiet --recursive '
  printf "/%s\\0" "$displaypath"
  git --no-optional-locks status --porcelain -z --no-renames --untracked-files=normal --ignored=matching || exit
  git --no-pager log -z --no-show-signature --format="=%h %s" --all --not --remotes --tags'`;

async function addRest(loss, path, on) {
  const r = await exec("git", ["-c", "alias.sh=!sh", "sh", "-c", REST_SH, "rest"], { cwd: path, on, timeout: 60000 });
  let sub = "";
  for (const record of r.stdout.split("\0").filter(Boolean)) {
    const text = record.slice(1);
    if (record[0] === "#") Object.assign(loss, { locked: true, lockReason: text.replace(/\s+/g, " ").trim() });
    else if (record[0] === "/") { sub = text; loss.submodules = true; }
    else if (record[0] === "=") loss.pushes.push(`${sub} ${text.replace(" ", "\t")}`);
    else loss[record.startsWith("!!") ? "ignored" : "changes"].push(`${sub}/${record.slice(3)}`);
  }
  if (r.code !== 0) loss.pushes.push(`${sub || "?"}\t读不出子模块里有什么：${(r.stderr || "git submodule failed").trim().split("\n")[0]}`);
}

// { commits, pushes, changes, ignored, submodules, locked, lockReason }: changes and ignored are paths in the worktree. A folder that is ignored as a whole ends in a slash, and
// comes after the files: what a person made by hand is not below a long list of build folders.
// Throws when git can't say: what is not known must not pass for clean.
export async function worktreeLoss(path, on) {
  const r = await exec("git", ["--no-optional-locks", "status", "--porcelain", "--branch", "-z", "--no-renames", "--untracked-files=normal", "--ignored=matching"], { cwd: path, on, timeout: 30000 });
  if (r.code !== 0) throw new Error(`无法检查 ${path} 里有什么：${(r.stderr || r.stdout || "git status failed").trim()}`);
  const [head, ...entries] = r.stdout.split("\0");
  const loss = { commits: head === "## HEAD (no branch)" ? await strayCommits(["HEAD"], path, on) : [], pushes: [], changes: [], ignored: [], submodules: false, locked: false, lockReason: "" };
  for (const entry of entries) if (entry) loss[entry.startsWith("!!") ? "ignored" : "changes"].push(entry.slice(3));
  await addRest(loss, path, on);
  loss.ignored.sort((a, b) => a.endsWith("/") - b.endsWith("/"));
  return loss;
}

export const lossCount = (loss) => Object.keys(KINDS).reduce((n, kind) => n + (loss[kind]?.length ?? 0), 0);

// Whether something would be lost that was not in `shown`.
export const losesMore = (loss, shown) => Object.keys(KINDS).some((kind) => { const had = new Set(shown[kind]); return loss[kind]?.some((x) => !had.has(x)); });

// Every item, none left out. Its name comes before its folder (a commit's subject before its sha), so a long path never cuts the name off.
export function lossList(t, loss) {
  const rows = Object.entries(KINDS).flatMap(([kind, title]) => loss[kind]?.length ? [{ title: `⚠ ${title}（${loss[kind].length}）` }, ...loss[kind].map((path) => {
    const cut = kind === "commits" ? path.indexOf(" ") : kind === "pushes" ? path.indexOf("\t") : -1;
    if (cut >= 0) return { name: path.slice(cut + 1), folder: path.slice(0, cut) };
    const at = path.lastIndexOf("/", path.length - 2) + 1;
    return { name: path.slice(at), folder: path.slice(0, at) };
  })] : []);
  return div().flex_1().min_h(0).relative()
    .child(div().absolute().inset_0().child(v_virtual_list("worktree-loss", rows.length, ROW, (i) => String(i), (range) => rows.slice(range.start, range.end).map((row) =>
      row.title ? h_flex().w_full().h(ROW).items_center().text_size(11.5).text_color(t.ansi1).child(row.title)
        : h_flex().w_full().h(ROW).pl(16).pr(12).gap(8).items_center().text_size(11.5)
          .child(div().flex_none().max_w(300).truncate().text_color(t.foreground).child(row.name))
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(row.folder)))).size_full()))
    .child(scrollLane("worktree-loss"));
}
