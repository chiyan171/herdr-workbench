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

- **See the change.** In tab mode (`wide >= 760`): `node $V key ctrl-cmd-g`, `node $V see "工作区更改" 15`, `node $V shot git-changes` (Apple Vision OCR may read `全暂存` as `全暫存`). The right column is titled `工作区更改 & 提交 (1)` and lists `app.js`. In narrow dock mode (`< 760`, default `368px` / min `280px` in `overlay/layouts/herdr-powertools.json`; `380` is only the unmeasured fallback in `resolveLogicalWidth`), header shows 5 tabs (`更改`, `泳道`, `分支`, `标签·贮藏`, `PR/MR`); below `350px`, `标签·贮藏` shortens to `标签` (tooltip `标签·贮藏`) and `↗ 宽屏`/`↙ 侧边栏` shorten to `↗`/`↙`; below `340px`, the work toolbar wraps to two rows and `git-stage-all` is icon-only (`Stage all`).
- **Stage.** Click `全暂存` (wide mode; take its point from `text` / screenshot if OCR returns `全暫存`) or the `git-stage-all` icon (narrow dock). `git -C $D diff --cached --name-only` prints `src/app.js`.
- **Commit.** `node $V type "verify commit 中文" --at "Commit message"`, `node $V see "verify commit"`, `node $V click "Commit 1 file"`, `node $V shot git-committed`. `git -C $D log --oneline` has the new commit and `git -C $D status --short` prints nothing.
- **Without clicks.** `node $V do tabs-names.tell-git-write` fills the message from the selected agent CLI. Confirm the selected writer is the `claude` stub in `$WBV_DIR/bin` before running, otherwise stop: `verify.mjs` only creates a stub for `claude` (which answers `-p` with `feat: message from the stub`), and `models.js`/`writer.js` append system directories (`$HOME/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, etc., plus pinned NVM bin) to `PATH`, so selecting `codex`, `agy`, `pi`, `opencode`, or `gemini` can invoke a real host CLI and send your diff. `node $V do tabs-names.tell-git-push`, `tell-git-pull`, `tell-git-fetch`, `tell-git-refresh` and `tell-git-branches` press the panel's other buttons. A branch made from `origin/develop` follows that: its first push asks, and goes to a branch of its own name on the server. The tooltip of the button names where it goes. In the dock and in a Git tab, a draft is still there after `node $V restart` and after a look at another Space.
- **Finish a merge.** Make a conflict: on a clean `$D`, commit a different `src/app.js` on a branch `other` and on `main`, then `git -C $D merge other`. The panel shows `Merge in progress` with `Continue` and `Abort`. Write the resolved file, then `node $V click "全暂存"` and `node $V click "Continue"`. Before the file is resolved, `全暂存` says `Resolve first, or stage by itself:` and stages nothing (a rebase `Continue` with unstaged files says `Stage first, a rebase doesn't go on with unstaged changes:`). After it, the file is staged and `Continue` makes the merge commit. `git -C $D status --short` is empty and `git -C $D log --merges --oneline` lists it.

## Gotchas

- `Reading the repository…` can stay for a second or two after the tab opens.
- Everything after opening the panel needs clicks, so it needs an unlocked screen.
- The commit button reads `Commit all (n)` with nothing staged, `Commit 1 file` / `Commit n files` once something is, and `Commit` at 0.
- `✨ AI 生成提交` (`AI 生成中…` while running) calls the selected agent CLI (next to `模型: <label>`). `verify.mjs` only puts the `claude` stub in `$WBV_DIR/bin`, and `models.js`/`writer.js` append system directories to `PATH`, so selecting any other CLI (`codex`, `agy`, `pi`, `opencode`, `gemini`) can invoke a real host CLI and send the diff; confirm `claude` is selected (otherwise stop). The unmodified stub answers `-p` with `feat: message from the stub`, so its result proves nothing about real model output. On Windows what it is sent is cut to fit a command line: only `tests/pr-create.property.test.mjs` shows that. Over SSH, AI-commit diff redirects stderr to `/dev/null` instead of `$TMPDIR`.
- When the active pane sits at bare `$HOME` or root, the panel inherits a sibling terminal's project `cwd` in the same Space. Remote Git error toasts strip blank `remote:` banners and separator lines (`git-remote-err.js`, `LINT-GIT-REMOTE-ERR-1`).
- `gh` and `glab` are not on the path. For the pull request tabs, see [Pull requests](pull-requests.md).
- The window does not refresh the panel while the screen is locked. Take two shots and read the second, or close the tab and open it again.
- A message draft belongs to the repository: the dock and every Git tab on it show the same one. It is in `$H/.config/herdr-app/shared.json` under `git-panel.commitDrafts`.
- The panel lists up to 30000 changed files. Above that it says `超过 30000 个文件`; the filter, `全暂存` and the commit still work.
