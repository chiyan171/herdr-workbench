# Sessions: running, suspend, close

The Sessions panel lists past and running agent sessions, and can suspend, resume, close or delete them. The sidebar lists the running ones under their space.

## Sub-features

- `session-list` shows past sessions and marks the running ones.
- `session-suspend` stops every agent on the machine, or on all connected machines, and queues them for resuming.
- `session-resume` starts the queued agents again.
- `session-close` ends one session from the sidebar.
- `session-delete` removes a session's history for good.

## How to get to it (user POV)

- Click `会话` at the top of the sidebar, or press `cmd-shift-s` (dock) or `ctrl-cmd-s` (tab).
- For one session, use its row under the space in the sidebar.

## Driving it with verify.mjs

Preconditions:

- Fresh `up`. `L=~/.cache/wb-verify/run/home/stub-agent.log` records what each stub agent received.

- **List.** `node $V key ctrl-cmd-s`, `node $V see "Explain the seed answer"`.
- **Running.** `node $V agent`, `node $V see "Stub agent"`, `node $V key ctrl-cmd-s`. The row moves under `运行中`, and `node $V ls` shows `"app": "claude-code"`.
- **Leave a draft.** `node $V agent`, `node $V type "half written draft"`. `node $V hc read t3` ends with the draft (`agent` prints the terminal's address).
- **Make one busy.** `node $V agent`, `node $V type "long task"`, `node $V key enter`. `node $V hc ls --json` shows `working` for 6 s.
- **Suspend.** Within those 6 s: `node $V key ctrl-cmd-s`, `node $V shot suspend-before`, `node $V click "挂起" --nth 1`, `node $V shot suspend-after`. A dialog reports how many agents stop, hold unsent text, are busy, or had unreadable screens; the log has no `exit` yet. Enter and Esc cancel. The red button (`停止并挂起 (<n>)`) suspends: then the log shows an `exit` for every agent. If `suspended.json` is damaged or unwritable, suspend stops nothing. OCR misses the white text on the red button, so read the shot and click its point. `node $V do session-manager.suspend` asks too.
- **Suspend several machines.** With an agent here and one on the SSH box ([ssh.md](ssh.md)), suspend from either Space: the dialog has one line for each machine, `只挂起… (n)` for the one in front and `全部挂起 (N)`. `suspended.json` then has both under `byMachine`; each is resumed from its own Space.
- **Resume the queue.** In tab mode (`>= 460px`), the button at the top right reads `▶ 恢复 (n)`; in dock mode (`368px` default), it compacts to `▶ <n>`. Take its point from `node $V text`, then `click` it. `$L` shows a new `start --resume`.
- **Resume from the keyboard.** With a queue and the panel showing: `node $V do session-manager.resume`. It asks nothing. Run three times in a row, it starts each agent once.
- **Resume after the core stopped.** Suspend, quit the window, `node $V hc server stop`, `node $V restart`, then resume. The agent comes back and the queue is empty.
- **Resume over half-typed text.** Suspend, type `touch wbv-typed ` in the agent's old terminal without Enter, then resume. The text is still at the prompt, the agent runs in a new tab, and the folder has no `wbv-typed`. Look again after 60 s: the core holds a send behind fresh text for that long.
- **Resume in a folder that moved.** Suspend an agent, move its folder, resume. Its shell prints `no such file or directory` and the entry stays in the queue.
- **Close with a draft.** Fresh `up`, `node $V agent`, `node $V type "half draft"`. Open the space with `node $V click 22,130`, then `node $V click 243,157`, the `×` on the row of the session in front. A dialog says the agent holds unsent text. Enter and Esc keep it: `node $V ls` still lists the terminal. With an empty input box the tab closes at once.
- **Resume one that is running.** Fresh `up`, `node $V agent`, `node $V key ctrl-cmd-s`, `node $V click "Explain the seed answer"`. The detail offers only `运行中 · 跳转标签页`; `node $V gone "恢复对话到"` passes.
- **Running outside the window.** Fresh `up`, then start the seeded session in a process of its own: `R=~/.cache/wb-verify/run; (cd $R/home/demo; sleep 900 | HOME=$R/home $R/bin/claude --resume 11111111-1111-4111-8111-111111111111 >/dev/null &)`. The detail says `会话正在别处运行` and offers no restore, delete is off, and the sidebar row reads `运行中`; clicking that row starts nothing (`grep -c start $L`). End the process, `node $V click "↻ 已在那边退出，重新检查"`, and `恢复对话到` is back.
- **Restore a deleted one.** In the detail of a closed session `node $V click "删除"`, wait 8 s for the undo bar to go, `node $V restart`, then `node $V click "回收站"` and the `恢复` button at the right end of the row. The transcript is back in its project folder with the same bytes.
- **Delete with Enter.** Do **Close with a draft** first, so the row under the space is a closed session. `node $V click 152,157 --right`, `node $V click "彻底删除会话…"`, `node $V shot delete-dialog`, `node $V key enter`. Enter cancels, and the transcript stays under `~/.cache/wb-verify/run/home/.claude/projects/-demo`. Only the danger button (`t.blocked ?? t.ansi1 ?? t.solid`) deletes it, along with its Claude subagent folder.

## Gotchas

- Herdr stops a render after about 50 ms and shows `This view could not be re-rendered` until the next one that is in time; `status` still says `errors: []`. Look at a screenshot.
- `session-manager.*` commands fail with `unknown command` unless the Sessions panel is showing.
- `ctrl-cmd-s` closes the Sessions tab when it is already in front. If a `session-manager.*` command is unknown right after it, press it again.
- Resuming several agents starts four at a time (`batchSize: 4`, `450ms` inter-batch sleep plus RPC/poll time). Wait before counting `start` lines.
- Resume types into the old terminal only while that still ends in the bare prompt recorded at the suspend. If it ends in anything else, such as waiting text, a program's question or another folder after `cd`, the terminal is left alone and the agent starts in a new tab.
- Draft detection goes through `agent-draft.js` + `typed-screen.mjs` (`10s/12s` remote, `4s/5s` local; drafts whose first line looks like a hint are kept). In-place restart uses the single-owner `restart-lock.js` mirror (`LINT-RESTART-LOCK-1`) and scaled SSH timeouts (`send 20s`, `keys 8s`, `verify 24s`; unreadable screen forces confirm). Closing after `/clear` remembers the switched session, and `readAfterChanges` keeps pin/archive/delete done during a refresh.
- The stub reads whole lines, so ctrl+d hands it an unfinished draft as if it had been sent. A `got` line at the moment of a suspend comes from the stub, not from the mod.
- The stub leaves `~/.claude/sessions/<pid>.json` while it runs, as Claude does. Killed instead of quit, it leaves the file behind, like a crash.
- Every `agent` tab resumes the same seeded session. The first one takes its title; the others are listed as `新建 Claude 会话`.
- `isEphemeralDir` files `/tmp`, `/var/folders/.../T`, `/worktrees/`, `ablation-runs`, `BLIND-\d+`, `magpie-agy-models-`, `better-paseo-title-helper`, `/.orca/bots`, `/.herdr/bots`, and `/codex-[^/]*(?:audit|smoke)` under `子代理` and hides them (`is_scheduled` overrides `is_subagent`). Keep `WBV_DIR` out of them.
- Other unmapped panel controls include `↻ 重连刷新标题`, `改标题`, `☐ 批量` / `☐ 删项目` (8 s undo), origin-pinned Space banner, CLI/status filters, and `↗ 宽屏` / `↙ 侧边栏`.
