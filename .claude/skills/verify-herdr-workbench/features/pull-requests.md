# Pull requests and merge requests

The Git tab lists the GitHub pull requests and GitLab merge requests of the repository, shows one, and comments, reviews, merges, closes or checks it out. Every call goes through `gh` or `glab`, so stubs stand in for the network.

## Sub-features

- `pr-list` lists what is open, with the first one shown beside it.
- `pr-account` fixes an account to a repository or to its owner, so that nobody switches it by hand.
- `pr-errors` says what is wrong when the CLI is offline, signed out or answers nonsense.
- `pr-act` comments, approves and closes.
- `pr-create` pushes the current branch when it has to, and opens a pull request from it.
- `pr-land` merges it now or lets the server do it when its checks pass, takes a merged one back, and runs failed checks again.
- `pr-review` reads a pull request line by line: its real diff, the threads under their lines, comments kept as drafts and sent as one review.
- `pr-new` marks files as viewed (on GitHub itself, for GitLab here) and shows only what is new since the version marked as read.
- `pr-agent` hands a pull request, or its failed checks with their logs, to an agent in the same repository.
- `pr-watch` has the scheduler wake an agent when a check fails, somebody writes, a conflict appears, or it is merged or closed.

## How to get to it (user POV)

- Press `ctrl-cmd-g`, then click `GitHub PR` or `GitLab MR` beside `Git`. In the dock (`cmd-shift-g`) it is the `PR/MR` tab.
- For the review: `变更文件`, then `逐行评审`. The diff opens beside the terminal. Click a line to comment on it, `C` or `讨论` for the threads, `提交评审` to send.

## Driving it with verify.mjs

Preconditions: `$W` is the window's folder (`$WBV_DIR`), `$H` its home, `$D` the fixture, `$S` this skill's folder. `stub-forge.mjs` stands in for both programs. What it knows is in `$W/forge.json` (its first lines say what can be there: checks, comments, conflicts, merged, `"mode":"net"`), and each call is a line in `$W/forge.log`. Change the file while the window runs.

```sh
for p in gh glab; do printf '#!/bin/sh\nexec "%s" "%s" "%s" %s "$@"\n' "$(which node)" "$PWD/$S/stub-forge.mjs" "$W" $p > $W/bin/$p; chmod +x $W/bin/$p; done
echo '{"prs":{"7":{"checks":[{"name":"test","id":22,"state":"running"}]},"8":{}}}' > $W/forge.json
git -C $D remote add origin https://github.com/o/r.git
# The review and the checkout fetch for real. The panel keeps an address for three minutes, so a later `remote set-url` is too late: without
# this line it asks github.com itself.
git -C $D config url."git@github.com:".insteadOf https://github.com/; git -C $D config core.sshCommand false
```

- **List.** `node $V key ctrl-cmd-g`, `node $V see "GitHub PR" 15`, `node $V click "GitHub PR"`, `node $V see "Change 7" 15`. `$W/forge.log` has a `gh pr list … --repo o/r` and a `gh pr view 7`. With the screen locked, the dock can be opened on the same list: `mkdir -p $H/.config/herdr-app/data/git-panel`, `echo '{"sidebarTab":"forge"}' > $H/.config/herdr-app/data/git-panel/store.json`, `node $V restart`, `node $V key cmd-shift-g`, wait five seconds, `node $V shot pr-list` twice and read the second one.
- **Accounts.** Put two in `$H/.config/herdr-app/data/git-panel/forge-config.json` before the panel opens, each with a `proxy`: without one the panel asks GitHub over https itself, past the stub.
  `{"github":{"activeProfileId":"me","profiles":[{"id":"me","name":"个人","host":"github.com","token":"tok-me","proxy":"http://127.0.0.1:9"},{"id":"work","name":"公司","host":"github.com","token":"tok-work","proxy":"http://127.0.0.1:9"}]}}`
  The marks of the `Git` tab use the same account: after `"runs"` in `$W/forge.json` for the commit of `main`, a red dot stands beside it, and the lines `repo view`, `run list`, `release list` and the `pr list` with `headRefOid` in `$W/forge.log` begin with that account's token.
  Click the account (`个人`) over the list: under the accounts stand `仓库 <name>` and `所有者 <name>`, each with a button for every account of that server. Click `公司` beside the owner. It says `公司（固定）`, the config has `"bindings":{"github.com/<owner>":"work"}`, and the next lines of `$W/forge.log` begin with `gh tok-work`. A second click takes it back.
- **Errors.** Put `"mode":"net"` (or `auth`, `limit`) in `$W/forge.json`, delete `$H/.config/herdr-app/data/git-panel/forge-cache.json`, `node $V restart`. Within fifteen seconds the list says `GitHub 连接/读取异常`, the reason, `↻ 重试` and `⚙ 打开配置`.
- **An old gh.** With `"old":true` in `$W/forge.json` the page of a pull request shows all the same: `$W/forge.log` has its `pr view` twice, the second one without `autoMergeRequest`.
- **Comment and review.** `✓ Approve <7-char sha>` names the commit in its label; `Request Changes` omits the SHA from its label but still passes `sha: it.headSha`. The log has a look at the head, `api … repos/o/r/pulls/7 --jq .head.sha`, then `…/pulls/7/reviews -f event=APPROVE -f commit_id=… -f body=…`. With another `"sha"` in `$W/forge.json` after the page was read, only the look: `没有提交：你看过的是 …`, and the text stays. **Not driven yet** since it names the commit; `tests/git-panel-regressions.property.test.mjs` covers it. The rest is **Not driven yet.** Select #8, type in `输入评论或评审意见…`, click `发表评论`. The log has `pr comment 8 --body …`. With mode `net` the text stays. On GitLab `✓ Approve` logs `mr approve … --sha …` and then `mr note` with the text. When only the note fails, the toast says `已批准，但评论没有发出` and the text stays.
- **To an agent.** Open the stub agent in `$D` and in a second repository with another `origin`, and look at the pull request of `$D` from either. `🤖 交 Agent Review` and `🤖 交 Agent 修 CI` type only into the agent of `$D`: `node $V hc read <terminal>` shows the prompt, the other terminal stays empty. With a second agent in `$D` or a worktree of it a card asks `发给哪个 Agent？`, and nothing is typed before the choice. Two of one name have their tab beside them (`demo · 标签 2`), and in one tab their terminal. With none, the toast says to open one in this repository. An agent in a folder of the same name on an SSH machine gets it only from the panel of that machine. For the CI button a check in `$W/forge.json` needs `"state":"fail"`; `"log"` is what its job printed. All were driven with clicks. The card can take five seconds to open.
- **Watch.** `盯着这个 PR: 关` under the buttons of an open pull request. A click turns it on for the only agent of the repository; with two, `换 Agent` or the switch shows a list that names their tabs. With the screen locked the same can be done from a terminal of the window: `node ~/.config/herdr-app/mods/scheduler/sched-cli.mjs watch '{"provider":"github","repo":"o/r","number":7,"terminal":"t2","name":"Claude"}'` (put it in the file `$H/w.sh`, and have `node $V hc send t1 "sh ~/w.sh"` run it). It answers after the first look, which wakes nobody. Then:
  - `检查通过也说: 是`: `## 检查都通过了` comes when every check passed. With one that is not `"required"` failed or still running it is `## 必需的检查都通过了` and the names of the others. For GitLab `"may": true` on a failed check is one that may fail.
  - Kill the window's process (`pid` in `$W/run.json`), set the check to `fail`, and wait up to 2.5 minutes: `node $V hc read t2` ends with the name of the check and its log. A comment by someone else comes the same way, one by `me` does not. `"state":"merged"` is told once, and the watch stops.
  - `node $V hc kill t2`, then make a check fail: `$W/notices.log` gets one line. Open the conversation again in the same space (`tab.new` with `--resume` and the same id): the new terminal gets the news within about 2 minutes.
  - With an agent on the test SSH machine (`"terminal":"box/t2"`), `sshbox.sh cut`, a comment, `sshbox.sh restore`: it is told after the link is back, and nobody is bothered meanwhile.
  - `node $V restart` and the dock on the pull request show the switch on, its agent, the last look and what is wrong.
- **Files.** `变更文件` says `已显示 100 / 共 230` when `changedFiles` is more than the list. `加载 Patch Diff` shows the first 16000 characters, and says so above and below them when there are more.
- **Review line by line.** `tests/forge-stub.mjs` answers `gh api` and `glab api` from `$W/review.json` and refuses what the real ones refuse; the list stays with `stub-forge.mjs`. The commits come from a bare repository through `core.sshCommand`. For GitLab: `refs/merge-requests/7/head`, `git@gitlab.com:o/r.git`, `"provider":"gitlab"`, and threads as GitLab's discussions with a `position`.

  ```sh
  git init -q --bare -b main $W/origin.git; git clone -q $D $W/fork; cd $W/fork      # commit a base, then a branch
  git push -q $W/origin.git main; git push -q $W/origin.git feat:refs/pull/7/head
  printf '#!/bin/sh\nexec git-upload-pack %s\n' $W/origin.git > $W/ssh.sh; chmod +x $W/ssh.sh
  git -C $D remote add origin git@github.com:o/r.git; git -C $D config core.sshCommand $W/ssh.sh
  for p in gh glab; do mv $W/bin/$p $W/bin/$p-list; printf '#!/bin/sh\n[ "$1" = api ] || exec "%s" "$@"\nFORGE_STATE="%s" exec "%s" "%s" %s "$@"\n' $W/bin/$p-list $W/review.json "$(which node)" "$PWD/tests/forge-stub.mjs" $p > $W/bin/$p; chmod +x $W/bin/$p; done   # from this checkout
  # $W/review.json: {"me":"me","author":"alice","repo":"o/r","number":7,"title":"T","bare":"$W/origin.git","base":"<sha of main>","head":"<sha of feat>",
  #   "threads":[{"id":"T1","path":"a.js","line":21,"isResolved":false,"isOutdated":false,"comments":[{"databaseId":1,"author":"bob","body":"Why?","createdAt":"2026-01-01T00:00:00Z","url":"https://github.com/o/r/pull/7#d1"}]}],
  #   "reviews":[],"drafts":[],"viewed":{},"log":[],"faults":[],"next":100}
  ```

  - Without a click: before the pane is first opened write `$H/.config/herdr-app/data/git-diff/store.json`: `{"last":"<JSON of {root, on: null, source: {kind: \"pr\", provider: \"github\", repo: \"o/r\", number: 7, title: \"T\", remote: \"git@github.com:o/r.git\"}, path, group: null}>"}`. The running app writes this file again: later changes to it are lost.
  - The pane shows `讨论 (n 未解决)` and each thread under its line. `git -C $D for-each-ref` is as before. `c` opens the threads. `node $V do git-diff.review-send` opens the drafts, `cmd-enter` the last step with the count and the pull request, `enter` sends. `reviews` in `$W/review.json` has one review with every comment.
  - A new `head` in `$W/review.json` and `刷新` while the last step is open: the card closes, `没有提交：刚读到新的提交`. The card names the commit it is about. **Not driven yet**; `tests/pr-review.property.test.mjs` covers it.
  - A draft on code that is in the file more than once: after a push that adds one more of it the draft says `不止一处有这段代码`, and is not sent. **Not driven yet**, as above.
  - A lost answer: `"faults":[{"match":"/reviews$","times":1,"how":"lost","blind":true}]` (GitLab: `bulk_publish`). It says that nobody knows, and the drafts stay. Take the fault away and send again: `上次其实已经发出，没有重复发送`, and still one review.
  - After `node $V restart` the drafts are there. They are in `shared.json` under `git-diff.review.github%2Fo%2Fr%2F7`.
  - On the SSH machine the commits land in the repository there, and `gh` runs here. Check with `git -C <remote repo> cat-file -t <head>`: the pane can show the clone of this computer and look the same.
  - With clicks: `逐行评审`, a line, `＋` and `−` for more lines, `存为 PR #7 的草稿`, `回复、解决，或交给 Agent…` under a thread, `提交评审`, `确认提交`. All were driven, except `复制` (the person's clipboard), `网页` and `在网页查看` (they open a browser).
  - `type "…" --at` does not reach a field in the dock while a terminal beside it prints. Click the field, then `type` plain ASCII.
- **Viewed, and only what is new.** With the review open:

  - `v` or `Viewed` marks the file; so does a right-click in the list of files. `viewed` in `$W/review.json` gets the path within seconds. With `"faults":[{"match":"graphql Viewed$","times":1,"how":403}]` the mark goes back and a red line says why. For GitLab nothing is sent: the marks are in `shared.json`, under `viewed`.
  - `标记看到这里`, or a review that was sent: the button goes and the bar says `这一版已标记看过`. Commit on the branch, push it to the same ref, put the new `head` in `$W/review.json`, `刷新`: only the new commit shows, the bar says `只看新提交`, and `看全部` and `只看新提交` go back and forth (`隐藏已阅` also filters seen files). A click on a removed line offers only the note for an agent.
  - Rewrite the commit and push it with `-f`, `刷新`: `分支强制推送过…下面是全部改动`. After a rebase: `分支变基过，或合并了目标分支…`. Only files whose content changed lose their mark.
- **Close.** **Not driven yet.** `关闭` does not ask.
- **Create.** Before anything else in a fresh window: `sh $S/land.sh` (it replaces the two stubs, and makes the branch `feat/answer`, which was never pushed). Servers are bare repositories in `$W/srv`; `pulls` and `log` in `$W/review.json` say what arrived.

  - `+ PR`: `feat/answer 还没有推送。创建时会先推送到 origin（o/r）的 feat/answer`. A title, a description, `@bob`, `提交 PR…`. A card lists the push, the pull request and the reviewer; until `推送并创建 PR` nothing is in `$W/srv/o/r.git` or in `pulls`. After it `git -C $W/srv/o/r.git for-each-ref` has the branch, `pulls` has one entry, and the panel shows it.
  - The same under `GitLab MR` goes to the remote `lab`.
  - `✨ AI 写 · <writer>` runs the selected CLI. Confirm the selected writer is the `claude` stub in `$WBV_DIR/bin` before running, otherwise stop: `verify.mjs` only stubs `claude`, and `models.js`/`writer.js` append system directories to `PATH`, so selecting `codex`, `agy`, `pi`, `opencode`, or `gemini` can invoke a real host CLI and send the diff. Only the `claude` branch in `writer.js` passes `-p <text> [--model <m>] --tools "" --strict-mcp-config --disable-slash-commands --no-session-persistence --output-format text` (other CLIs use their own flags, without `--strict-mcp-config`). `stub-agent.c` already answers `-p` with `feat: message from the stub`, so assert that title with the default stub (wrap `$WBV_DIR/bin/claude` only when you need to inspect the prompt or customize output). The prompt holds the commits and the diff to the target branch, never a file that is not committed, nor the content of a committed `.env`.
  - A push the server refuses: an executable `$W/srv/o/r.git/hooks/update` that prints a reason and exits 1. The form says `没有推送成功，所以没有建 PR` with that reason, and `pulls` stays as it was. The hook's `remote:` lines are part of it.
  - A lost answer: `"faults":[{"match":"^POST repos/o/r/pulls$","times":1,"how":"lost","blind":true}]`. **Not driven yet**; `tests/pr-create.property.test.mjs` covers it, forks, a branch that is behind, and an SSH machine.
  - `取消`, then `+ PR` again: the text is still there. It is in `shared.json` under `git-panel.prForms`, by machine, folder, provider and branch.
- **Merge, automatic merge, take back.** Goes on from the pull request that Create made. Give it checks in `$W/review.json`: `"checks":[{"name":"CI","id":5001,"state":"running"}]` in its entry of `pulls`, then the `↻` of the list. Text recognition misses `通过后自动合并` and finds `取消` beside it. `click "Merge" --nth 2` is the button, the first is the `Merged` filter.

  - `Merge…`: the card names the repository, both branches and the commit, says `main 要求的检查或评审还没有完成`, and has only `通过后自动合并`. After it the toast and a line under the title say that it is not merged yet, `pulls` has `auto`, and `main` in `$W/srv/o/r.git` is as before. Set the check to `pass`, `↻`: `main` has the merge commit.
  - `取消自动合并` in that line: `auto` is null and the line is gone.
  - With every check passed the card has `立即合并`, the ways the repository allows, and `合并后删掉 …`.
  - `"queue":true`, `"auto":false`, `"may":"READ"` or `"methods":["squash"]` in the repository's entry of `repos`, `"draft":true` in the pull request: the card says what is not possible, and why. **Not driven yet**; `tests/pr-land.property.test.mjs` covers them, a push between the card and the merge, and lost answers.
  - A check with `"state":"fail"`, the tab `CI / Pipelines`, `重跑失败的检查`: its state is `running`. With one failed, the row of buttons is longer and the tabs shift down ~28 px (`h(24)` + `gap(4)`). Additional controls include `⚙ 配置`, `⬇ 同步`, `Worktree 打开`, `Rebase`/`更新分支`, `标为 Ready`/`转为 Draft`, and `重新打开`.
  - Under the filter `Merged`, `撤回…`: a card, then a new pull request from `revert-…`, which is shown. `main` stays as it is.
- **Create and merge on the SSH machine.** After `land.sh` replace the box's repository by a clone: `git clone -q $W/srv/o/r.git $Q`, the same `core.sshCommand` and `ssh.variant` as in `$D`, `git -C $Q remote set-url origin git@github.com:o/r.git`, a branch with a commit. The push runs there (`git -C $Q rev-parse --abbrev-ref @{u}`), `gh` runs here.

## Gotchas

- `tool-bin.js` checks `runtime-env.json` first, then `process.env.PATH` (when `noSubprocess: true`), then `/opt/homebrew/bin`, `/usr/local/bin`, `$H/.local/bin`, and `$H/.cargo/bin`. A real `gh` can win over the stub: check `$W/forge.log` before you trust a screen, and never go on without a line in it.
- A token is never in the arguments of a program: `env-run.mjs` takes it from a file that is gone at once, and an SSH machine gets it over stdin. `account-env.mjs` is the same rule for programs without the panel.
- A token goes over https to the account's own server and port (plus `api.github.com` and `raw.githubusercontent.com` when `own === "github.com"`), and nowhere else. `account-env.mjs` strips `GITLAB_TOKEN`, `GITLAB_ACCESS_TOKEN`, `OAUTH_TOKEN` (bound to `GITLAB_HOST`/`GITLAB_URI`/`GL_HOST`, default `gitlab.com`) and `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN` (bound to `GH_HOST`).
- An account whose server has a path (`corp.com/gitlab`) is not saved: `不能带路径`.
- The list is cached on disk for a while in `forge-cache.json`. Delete it before you change what the stub answers.
- The first seconds show `正在加载 PR 列表…`, also when the CLI fails at once.
- A pull request goes to an agent whose folder has the pull request's repository among its git remotes, on the machine of the panel. The remotes are read at the click, and a shell never counts.
