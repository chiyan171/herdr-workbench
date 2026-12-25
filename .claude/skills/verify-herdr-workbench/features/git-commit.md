# Commit from the Git panel

A person reviews changed files, stages them, writes a message and commits.

## Sub-features

- `git-changes` lists changed files.
- `git-stage` stages one file or all of them.
- `git-commit` commits with the typed message.
- `git-merge` finishes or aborts a merge that has conflicts.

## How to get to it (user POV)

- Press `cmd-shift-g` (dock) or `ctrl-cmd-g` (tab), or click the branch icon at the top right.

## Driving it with verify.mjs

Preconditions:

- A change on disk: `echo '// change' >> $D/src/app.js`.

- **See the change.** `node $V key ctrl-cmd-g`, `node $V see "全暂存" 15`, `node $V shot git-changes`. The right column is titled `工作区更改 & 提交 (1)` and lists `app.js`.
- **Stage.** `node $V click "全暂存"`. `git -C $D diff --cached --name-only` prints `src/app.js`.
- **Commit.** `node $V type "verify commit 中文" --at "Commit message"`, `node $V see "verify commit"`, `node $V click "Commit 1 file"`, `node $V shot git-committed`. `git -C $D log --oneline` has the new commit and `git -C $D status --short` prints nothing.
- **Without clicks.** `node $V do tabs-names.tell-git-write` fills the message from the agent CLI: put a shell stub for `claude` that prints one line for `-p` in `$WBV_DIR/bin` first. `node $V do tabs-names.tell-git-push`, `tell-git-pull`, `tell-git-fetch`, `tell-git-refresh` and `tell-git-branches` press the panel's other buttons. A branch made from `origin/develop` follows that: its first push asks, and goes to a branch of its own name on the server. The tooltip of the button names where it goes. In the dock and in a Git tab, a draft is still there after `node $V restart` and after a look at another Space.
- **Finish a merge.** Make a conflict: on a clean `$D`, commit a different `src/app.js` on a branch `other` and on `main`, then `git -C $D merge other`. The panel shows `Merge in progress` with `Continue` and `Abort`. Write the resolved file, then `node $V click "全暂存"` and `node $V click "Continue"`. Before the file is resolved, `全暂存` says `Resolve first` and stages nothing. After it, the file is staged and `Continue` makes the merge commit. `git -C $D status --short` is empty and `git -C $D log --merges --oneline` lists it.

## Gotchas

- `Reading the repository…` can stay for a second or two after the tab opens.
- Everything after opening the panel needs clicks, so it needs an unlocked screen.
- The commit button reads `Commit all (n)` with nothing staged and `Commit n file` once something is.
- `AI生成提交` would call an agent CLI. Only the stub is on the path, so its result proves nothing about the real one. On Windows what it is sent is cut to fit a command line: only `tests/pr-create.property.test.mjs` shows that.
- `gh` and `glab` are not on the path. For the pull request tabs, see [Pull requests](pull-requests.md).
- The window does not refresh the panel while the screen is locked. Take two shots and read the second, or close the tab and open it again.
- A message draft belongs to the repository: the dock and every Git tab on it show the same one. It is in `$H/.config/herdr-app/shared.json` under `git-panel.commitDrafts`.
- The panel lists up to 30000 changed files. Above that it says `超过 30000 个文件`; the filter, `全暂存` and the commit still work.
