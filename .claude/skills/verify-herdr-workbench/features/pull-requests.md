# Pull requests and merge requests

The Git tab lists the GitHub pull requests and GitLab merge requests of the repository, shows one, and comments, reviews, merges, closes or checks it out. Every call goes through `gh` or `glab`, so stubs stand in for the network.

## Sub-features

- `pr-list` lists what is open, with the first one shown beside it.
- `pr-errors` says what is wrong when the CLI is offline, signed out or answers nonsense.
- `pr-act` comments, approves, merges and closes.
- `pr-create` opens a pull request from the current branch.
- `pr-review` reads a pull request line by line: its real diff, the threads under their lines, comments kept as drafts and sent as one review.
- `pr-new` marks files as viewed (on GitHub itself, for GitLab here) and shows only what is new since the version marked as read.
- `pr-agent` hands a pull request, or its failed checks with their logs, to an agent in the same repository.

## How to get to it (user POV)

- Press `ctrl-cmd-g`, then click `GitHub PR` or `GitLab MR` beside `Git`. In the dock (`cmd-shift-g`) it is the `PR/MR` tab.
- For the review: `变更文件`, then `逐行评审`. The diff opens beside the terminal. Click a line to comment on it, `C` or `讨论` for the threads, `提交评审` to send.

## Driving it with verify.mjs

Preconditions: `$W` is the window's folder (`$WBV_DIR`), `$H` its home, `$D` the fixture. The stub logs each call in `$W/forge.log` and does what `$W/forge-mode` says.

```sh
cat > $W/bin/gh <<'S'
#!/bin/sh
W=$(cd "$(dirname "$0")/.." && pwd)
echo "$(basename "$0") $*" >> "$W/forge.log"
case "$(cat "$W/forge-mode" 2>/dev/null)" in
  net) echo 'dial tcp: lookup api.github.com: no such host' >&2; exit 1;;
  auth) echo 'To get started with GitHub CLI, please run: gh auth login' >&2; exit 4;;
  bad) echo '<html>502'; exit 0;;
esac
pr() { printf '{"number":%s,"title":"Change %s","body":"Body","state":"OPEN","headRefName":"f%s","baseRefName":"main","author":{"login":"alice"},"updatedAt":"2026-01-01T00:00:00Z","url":"https://github.com/o/r/pull/%s","comments":[],"files":[],"commits":[]}' $1 $1 $1 $1; }
case "$1 $2" in
  "pr list") echo "[$(pr 7),$(pr 8)]";;
  "pr view") pr "$3";;
  "api user") echo me;;
  *) echo '[]';;
esac
S
chmod +x $W/bin/gh; cp $W/bin/gh $W/bin/glab
git -C $D remote add origin https://github.com/o/r.git
```

- **List.** `node $V key ctrl-cmd-g`, `node $V see "GitHub PR" 15`, `node $V click "GitHub PR"`, `node $V see "Change 7" 15`. `$W/forge.log` has a `gh pr list … --repo o/r` and a `gh pr view 7`. The click is **Not driven yet**. With the screen locked, the dock can be opened on the same list: `mkdir -p $H/.config/herdr-app/data/git-panel`, `echo '{"sidebarTab":"forge"}' > $H/.config/herdr-app/data/git-panel/store.json`, `node $V restart`, `node $V key cmd-shift-g`, wait five seconds, `node $V shot pr-list` twice and read the second one.
- **Errors.** `echo net > $W/forge-mode` (or `auth`, `bad`), delete `$H/.config/herdr-app/data/git-panel/forge-cache.json`, `node $V restart`. Within fifteen seconds the list says `GitHub 连接/读取异常`, the reason, `重试` and `打开配置`.
- **Comment and review.** On GitHub `✓ Approve` was driven: with text the log has `pr review 7 --approve --body …`. The rest is **Not driven yet.** Select #8, type in `输入评论或评审意见…`, click `发表评论`. The log has `pr comment 8 --body …`. With mode `net` the text stays. On GitLab `✓ Approve` logs `mr approve` and then `mr note` with the text. When only the note fails, the toast says `已批准，但评论没有发出` and the text stays.
- **To an agent.** Open the stub agent in `$D` and in a second repository with another `origin`, and look at the pull request of `$D` from either. `🤖 交 Agent Review` and `🤖 交 Agent 修 CI` type only into the agent of `$D`: `node $V hc read <terminal>` shows the prompt, the other terminal stays empty. With a second agent in a worktree of `$D` a card asks `发给哪个 Agent？`, and nothing is typed before the choice. With none, the toast says to open one in this repository. An agent in a folder of the same name on an SSH machine gets it only from the panel of that machine. For the CI button the stub's `pr view` needs a `statusCheckRollup` with a failed run (`detailsUrl` `https://github.com/o/r/actions/runs/11/job/22`), and `run view` prints the log. All were driven with clicks. The card can take five seconds to open.
- **Files.** `变更文件` says `已显示 100 / 共 230` when `changedFiles` is more than the list. `加载 Patch Diff` shows the first 16000 characters, and says so above and below them when there are more.
- **Review line by line.** `tests/forge-stub.mjs` answers `gh api` and `glab api` from one JSON file and refuses what the real ones refuse. The commits come from a bare repository through `core.sshCommand`. For GitLab: `refs/merge-requests/7/head`, `git@gitlab.com:o/r.git`, `"provider":"gitlab"`, and threads as GitLab's discussions with a `position`.

  ```sh
  git init -q --bare -b main $W/origin.git; git clone -q $D $W/fork; cd $W/fork      # commit a base, then a branch
  git push -q $W/origin.git main; git push -q $W/origin.git feat:refs/pull/7/head
  printf '#!/bin/sh\nexec git-upload-pack %s\n' $W/origin.git > $W/ssh.sh; chmod +x $W/ssh.sh
  git -C $D remote add origin git@github.com:o/r.git; git -C $D config core.sshCommand $W/ssh.sh
  # in the stub above:  "api "*) FORGE_STATE=$W/forge.json exec node <this checkout>/tests/forge-stub.mjs "$(basename "$0")" "$@";;
  # $W/forge.json: {"me":"me","author":"alice","repo":"o/r","number":7,"title":"T","bare":"$W/origin.git","base":"<sha of main>","head":"<sha of feat>",
  #   "threads":[{"id":"T1","path":"a.js","line":21,"isResolved":false,"isOutdated":false,"comments":[{"databaseId":1,"author":"bob","body":"Why?","createdAt":"2026-01-01T00:00:00Z","url":"https://github.com/o/r/pull/7#d1"}]}],
  #   "reviews":[],"drafts":[],"viewed":{},"log":[],"faults":[],"next":100}
  ```

  - Without a click: before the pane is first opened write `$H/.config/herdr-app/data/git-diff/store.json`: `{"last":"<JSON of {root, on: null, source: {kind: \"pr\", provider: \"github\", repo: \"o/r\", number: 7, title: \"T\", remote: \"git@github.com:o/r.git\"}, path, group: null}>"}`. The running app writes this file again: later changes to it are lost.
  - The pane shows `讨论 (n 未解决)` and each thread under its line. `git -C $D for-each-ref` is as before. `c` opens the threads. `node $V do git-diff.review-send` opens the drafts, `cmd-enter` the last step with the count and the pull request, `enter` sends. `reviews` in `$W/forge.json` has one review with every comment.
  - A lost answer: `"faults":[{"match":"/reviews$","times":1,"how":"lost","blind":true}]` (GitLab: `bulk_publish`). It says that nobody knows, and the drafts stay. Take the fault away and send again: `上次其实已经发出，没有重复发送`, and still one review.
  - After `node $V restart` the drafts are there. They are in `shared.json` under `git-diff.review.github%2Fo%2Fr%2F7`.
  - On the SSH machine the commits land in the repository there, and `gh` runs here. Check with `git -C <remote repo> cat-file -t <head>`: the pane can show the clone of this computer and look the same.
  - With clicks: `逐行评审`, a line, `＋` and `−` for more lines, `存为 PR #7 的草稿`, `回复、解决，或交给 Agent…` under a thread, `提交评审`, `确认提交`. All were driven, except `复制` (the person's clipboard), `网页` and `在网页查看` (they open a browser).
  - `type "…" --at` does not reach a field in the dock while a terminal beside it prints. Click the field, then `type` plain ASCII.
- **Viewed, and only what is new.** With the review open:

  - `v` or `Viewed` marks the file; so does a right-click in the list of files. `viewed` in `$W/forge.json` gets the path within seconds. With `"faults":[{"match":"graphql Viewed$","times":1,"how":403}]` the mark goes back and a red line says why. For GitLab nothing is sent: the marks are in `shared.json`, under `viewed`.
  - `标记看到这里`. Commit on the branch, push it to the same ref, put the new `head` in `$W/forge.json`, `刷新`: only the new commit shows, the bar says `只看新提交`, and `看全部` and `只看新提交` go back and forth. A click on a removed line offers only the note for an agent.
  - Rewrite the commit and push it with `-f`, `刷新`: `分支强制推送过…下面是全部改动`. After a rebase: `分支变基过，或合并了目标分支…`. Only files whose content changed lose their mark.
- **Merge and close.** **Not driven yet.** `Merge…` asks first and names the number; `确认合并` logs `pr merge 8 --merge`. `关闭` does not ask.
- **Create.** **Not driven yet.** `+ PR`, a title, `提交 PR`. The repository needs a push remote on the same host.

## Gotchas

- The mod looks for `gh` in `/opt/homebrew/bin`, `/usr/local/bin`, `$H/.local/bin` and `$H/.cargo/bin` before the path. A real one in the first two wins over the stub: check `$W/forge.log` before you trust a screen, and never go on without a line in it.
- The list is cached on disk for a while in `forge-cache.json`. Delete it before you change what the stub answers.
- The first seconds show `正在加载 PR 列表…`, also when the CLI fails at once.
- A pull request goes to an agent whose folder has the pull request's repository among its git remotes, on the machine of the panel. The remotes are read at the click, and a shell never counts.
