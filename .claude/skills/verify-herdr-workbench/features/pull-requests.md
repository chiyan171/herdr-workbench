# Pull requests and merge requests

The Git tab lists the GitHub pull requests and GitLab merge requests of the repository, shows one, and comments, reviews, merges, closes or checks it out. Every call goes through `gh` or `glab`, so stubs stand in for the network.

## Sub-features

- `pr-list` lists what is open, with the first one shown beside it.
- `pr-errors` says what is wrong when the CLI is offline, signed out or answers nonsense.
- `pr-act` comments, approves, merges and closes.
- `pr-create` opens a pull request from the current branch.
- `pr-agent` hands a pull request to an agent's terminal.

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

- **List.** `node $V key ctrl-cmd-g`, `node $V see "GitHub PR" 15`, `node $V click "GitHub PR"`, `node $V see "Change 7" 15`. `$W/forge.log` has a `gh pr list … --repo o/r` and a `gh pr view 7`. The click is **Not driven yet**. With the screen locked, this opens the same tab:
  1. `node $V key ctrl-cmd-g`, then `node $V restart`. The first restart gives the tab a new settings file, so it comes first.
  2. `echo x >> $D/README.md`, `node $V do tabs-names.tell-git-write` with a shell stub for `claude` (see [Commit](git-commit.md)), wait five seconds, `node $V shot draft` twice. The tab now has `$H/.config/herdr-app/data/git-panel/store-*.json`.
  3. Add `"mainTab": "github"` to that JSON.
  4. `node $V restart`, wait ten seconds, `node $V shot pr-list` twice and read the second one.
- **Errors.** `echo net > $W/forge-mode` (or `auth`, `bad`), delete `$H/.config/herdr-app/data/git-panel/forge-cache.json`, `node $V restart`. Within fifteen seconds the list says `GitHub 连接/读取异常`, the reason, `重试` and `打开配置`.
- **Comment and review.** **Not driven yet.** Select #8, type in `输入评论或评审意见…`, click `发表评论`. The log has `pr comment 8 --body …`. With mode `net` the text stays.
- **Merge and close.** **Not driven yet.** `Merge…` asks first and names the number; `确认合并` logs `pr merge 8 --merge`. `关闭` does not ask.
- **Create.** **Not driven yet.** `+ PR`, a title, `提交 PR`. The repository needs a push remote on the same host.

## Gotchas

- The mod looks for `gh` in `/opt/homebrew/bin`, `/usr/local/bin`, `$H/.local/bin` and `$H/.cargo/bin` before the path. A real one in the first two wins over the stub: check `$W/forge.log` before you trust a screen, and never go on without a line in it.
- The list is cached on disk for a while in `forge-cache.json`. Delete it before you change what the stub answers.
- The first seconds show `正在加载 PR 列表…`, also when the CLI fails at once.
- `🤖 交 Agent Review` types into the first agent of the space, or else of another space. With only shells open it types nothing, and the toast says to open an agent first.
