# Pull requests and merge requests

The Git tab lists the GitHub pull requests and GitLab merge requests of the repository, shows one, and comments, reviews, merges, closes or checks it out. Every call goes through `gh` or `glab`, so stubs stand in for the network.

## Sub-features

- `pr-list` lists what is open, with the first one shown beside it.
- `pr-errors` says what is wrong when the CLI is offline, signed out or answers nonsense.
- `pr-act` comments, approves, merges and closes.
- `pr-create` opens a pull request from the current branch.
- `pr-agent` hands a pull request, or its failed checks with their logs, to an agent in the same repository.

## How to get to it (user POV)

- Press `ctrl-cmd-g`, then click `GitHub PR` or `GitLab MR` beside `Git`. In the dock (`cmd-shift-g`) it is the `PR/MR` tab.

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
- **Comment and review.** **Not driven yet.** Select #8, type in `输入评论或评审意见…`, click `发表评论`. The log has `pr comment 8 --body …`. With mode `net` the text stays. On GitLab `✓ Approve` logs `mr approve` and then `mr note` with the text. When only the note fails, the toast says `已批准，但评论没有发出` and the text stays.
- **To an agent.** Open the stub agent in `$D` and in a second repository with another `origin`, and look at the pull request of `$D` from either. `🤖 交 Agent Review` and `🤖 交 Agent 修 CI` type only into the agent of `$D`: `node $V hc read <terminal>` shows the prompt, the other terminal stays empty. With a second agent in a worktree of `$D` a card asks `发给哪个 Agent？`, and nothing is typed before the choice. With none, the toast says to open one in this repository. An agent in a folder of the same name on an SSH machine gets it only from the panel of that machine. For the CI button the stub's `pr view` needs a `statusCheckRollup` with a failed run (`detailsUrl` `https://github.com/o/r/actions/runs/11/job/22`), and `run view` prints the log. The buttons and the rows of the card need clicks, so they are **Not driven yet**; the sending behind them was.
- **Files.** `变更文件` says `已显示 100 / 共 230` when `changedFiles` is more than the list. `加载 Patch Diff` shows the first 16000 characters, and says so above and below them when there are more.
- **Merge and close.** **Not driven yet.** `Merge…` asks first and names the number; `确认合并` logs `pr merge 8 --merge`. `关闭` does not ask.
- **Create.** **Not driven yet.** `+ PR`, a title, `提交 PR`. The repository needs a push remote on the same host.

## Gotchas

- The mod looks for `gh` in `/opt/homebrew/bin`, `/usr/local/bin`, `$H/.local/bin` and `$H/.cargo/bin` before the path. A real one in the first two wins over the stub: check `$W/forge.log` before you trust a screen, and never go on without a line in it.
- The list is cached on disk for a while in `forge-cache.json`. Delete it before you change what the stub answers.
- The first seconds show `正在加载 PR 列表…`, also when the CLI fails at once.
- A pull request goes to an agent whose folder has the pull request's repository among its git remotes, on the machine of the panel. The remotes are read at the click, and a shell never counts.
