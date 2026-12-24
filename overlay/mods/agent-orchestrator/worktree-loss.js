// What is gone for good when a worktree's folder is deleted, and the list of it a person reads before
// saying yes. The same file is in agent-orchestrator and git-panel (scripts/sync-shared.mjs).
import { div } from "gpui-kit";
import { h_flex, v_virtual_list } from "gpui-base";
import { exec } from "herdr";
import { scrollLane } from "./scroll-lane.js";

const KINDS = { changes: "未提交的改动", ignored: "被 Git 忽略的文件" };
const ROW = 20;

// { changes, ignored }: paths in the worktree. A folder that is ignored as a whole ends in a slash, and
// comes after the files: what a person made by hand is not below a long list of build folders.
// Throws when git can't say: what is not known must not pass for clean.
export async function worktreeLoss(path, on) {
  const r = await exec("git", ["--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=normal", "--ignored=matching"], { cwd: path, on, timeout: 30000 });
  if (r.code !== 0) throw new Error(`无法检查 ${path} 里有什么：${(r.stderr || r.stdout || "git status failed").trim()}`);
  const loss = { changes: [], ignored: [] };
  for (const entry of r.stdout.split("\0")) if (entry) loss[entry.startsWith("!!") ? "ignored" : "changes"].push(entry.slice(3));
  loss.ignored.sort((a, b) => a.endsWith("/") - b.endsWith("/"));
  return loss;
}

export const lossCount = (loss) => Object.keys(KINDS).reduce((n, kind) => n + loss[kind].length, 0);

// Whether something would be lost that was not in `shown`.
export const losesMore = (loss, shown) => Object.keys(KINDS).some((kind) => { const had = new Set(shown[kind]); return loss[kind].some((x) => !had.has(x)); });

// Every item, none left out. Its name comes before its folder, so a long path never cuts the name off.
export function lossList(t, loss) {
  const rows = Object.entries(KINDS).flatMap(([kind, title]) => loss[kind].length ? [{ title: `⚠ ${title}（${loss[kind].length}）` }, ...loss[kind].map((path) => {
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
