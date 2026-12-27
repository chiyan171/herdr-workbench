# Agents: queue, profiles, handoff, compact, unread, usage, hidden names

Small tools around running agents: prompts that wait until an agent is free, saved ways to start one, handing work to another, compacting, unread marks, usage figures, and made-up names for screenshots.

## Sub-features

- `agent-queue` holds prompts per terminal and sends them in order when the agent is idle. One can be changed in its place, or sent into the turn that is running.
- `agent-queue-limit` holds a prompt of Claude or Codex, and all behind it, until the usage limit resets.
- `agent-profiles` starts an agent with saved arguments and environment.
- `agent-handoff` packs the terminal's text and the Git state for another agent.
- `agent-worktree` makes a worktree of a branch or a pull request, its space, runs the repository's setup command there, and starts an agent when it has succeeded.
- `agent-worktree-many` gives one task to 2 to 4 agents, each in a worktree of its own from the same commit, and compares what they made.
- `agent-compact` sends the agent its compact command.
- `agent-unread` marks an idle agent as not read yet.
- `agent-usage` shows tokens and limits by project and model.
- `hide-names` replaces names of spaces, tabs, branches and machines.

## How to get to it (user POV)

- `Queue`, `Handoff` and the compact icon are in the header of a terminal pane.
- `cmd-alt-k` compacts, `cmd-shift-u` opens usage, `cmd-shift-h` hides names. The rest is in the palette, `cmd-shift-p`.

## Driving it with verify.mjs

Preconditions:

- Fresh `up`. `D=~/.cache/wb-verify/run`, `L=$D/home/stub-agent.log`, `Q=$D/home/.config/herdr-app/data/agent-orchestrator/queues.json`.

- **Open the queue.** `node $V do agent-orchestrator.queue`, `node $V key tab`, `node $V type "next task"`, `node $V shot queue`. The text is in the box. Without the Tab the box has no focus.
- **Add to the queue.** `node $V agent`, wait 3 s, open the queue and type as above, then `node $V key cmd-enter`. Within 5 s `$L` shows `got next task`.
- **Queue behind a draft.** `node $V agent`, `node $V type "half draft"`, add to the queue as above, `node $V see "没发送的内容"`. `$L` shows no new `got`, also after 65 s. Close the dialog, `node $V key enter`: `$L` shows `got half draft`, and `got next task` when that turn is over.
- **Compact.** `node $V agent`, `node $V key cmd-alt-k`. `$L` shows `got /compact`.
- **Queue for an agent that quit.** Queue a task for a working agent and end the agent. The item stays, the dialog says `未检测到 Agent`, and nothing is typed into the shell. Start the agent again: `$L` shows `got`. herdr-core still reports `idle` for up to 0.25 s after an agent has died, and for good when it was started from a shell inside the shell (`/bin/bash --norc`, then `claude`). There too nothing is typed, and the dialog says `就绪后会自动投递`. Run `clear` in the shell first: the stub's `❯` left on the screen looks like a draft.
- **Queue for an agent that quit inside another program.** In a terminal run `python3`, there `import os; os.system("claude")`, let the stub do a turn, then queue a prompt and end the stub at once. Python is in front, and the core goes on saying `idle`. Nothing is typed into python; the dialog names it (`终端里是 python3，不是认识的 Agent`) and says what to do. The same with `ssh`. `agent-send.mjs <hc> 5000 idle,done,none <terminal>` without a text only looks and prints the same reason.
- **A long prompt.** Queue 200 KB: it goes through a file under `data/agent-orchestrator/` and through `hc connect`, not on a command line. `$L` shows it once, and the file is gone. **Not driven in a window**; `tests/agent-orchestrator-live.property.test.mjs` sends one.
- **Delete, and undo, as it goes out.** Delete the first item while it is being sent: a message says `来不及删了` (and uncertain delivery records `store.unsure`, so undo restores items into a paused queue with `放回的指令可能已经送到，确认后点「恢复队列」`). **Not driven in a window**, the moment is too short; the same test file does it.
- **Queue dialog.** `node $V agent`, `work 100`, `node $V do agent-orchestrator.queue`. A click 3 px inside the border of the input focuses it. After `＋ 加入排队 (Cmd+Enter)` (Windows `Ctrl+Enter`) the message stands beside `关闭 (Esc)` and the button has not moved; with the queue paused it says so. `编辑` opens with the cursor behind the text. `清空` and `↩ 撤销` bring the items back; the recognition does not read `撤销`, so click its place from a screenshot.
- **Change a queued prompt, or send it now.** `node $V agent`, `node $V type "work 60"`, `node $V key enter`: the stub works for 60 s. Queue two prompts. `编辑` opens one in the row; `cmd-enter` saves it, and until then it is not sent. `现在发送` sends that one alone: `$L` shows `joined <text>` before the turn is over, and the other one stays. With unsent text in the agent's box nothing is sent and a message says so. `escape` during a change asks first, and `escape` again goes back into the text. The queue text, the handoff note and an open change are in the next dialog, also when the command opens it over the open one (there about 2 s later; once 7 s, with an SSH space on the screen). The clicks on `编辑` and `现在发送` are **Not driven yet**: what they do was driven from a patched test home, here and on `box`, the typing and saving with real keys.
- **Queue of a closed terminal.** Queue behind a draft as above, then `node $V do terminal.kill '{"terminal":"t2"}'`. After 6 s `$Q` still has the prompts, `paused`, with a `goneAt`; a message says so, and the queue dialog of any terminal shows `… · 已关闭 (n)` (or `… · 不在线 (n)` when an SSH machine is away) and gives them to another agent. The buttons there are **Not driven yet**.
- **Compact with a draft.** `node $V agent`, `node $V type "half draft"`, `node $V key cmd-alt-k`. `$L` shows no new `got`, and the draft is still there. `reportCompact()` checks `done`/`empty`/`failed`/`not-run` with remote quiet margins.
- **Handoff preview.** `node $V do agent-orchestrator.handoff`, `node $V shot handoff`. The preview holds the folder, the branch and the terminal's last lines, those of the terminal and not of the space on the screen: with an agent `box/t1` in the remote repo and `demo` on the screen, `node $V do tab.new '{"mod":"agent-orchestrator","props":{"mode":"handoff","terminal":"box/t1"}}'` shows the remote branch.
- **Send a handoff.** With a second agent open, click `⚡ 立即交接`: its `got` line is `[Agent Handoff · from <agent> (<title>)]` (omitting missing parts). `按 Profile 新开 Agent` (scrollable picker, no 5-item cap) and then `⚡ 新开 Agent 并交接` starts one and sends it there, and overwrites the person's clipboard. Look at a screenshot first: typed text can miss its field.
- **New worktree.** `node $V do agent-orchestrator.worktree-create`, `node $V shot wt`, `node $V key tab`, `node $V type feat-a`, `node $V key enter`, which does what the button does. `node $V ls` shows the space under the machine of the space that was on the screen, and `node $V hc ls` the agent in the worktree's folder. From a pull request the dialog names the remote and the repository; one that is not origin's gets the branch `pr-<n>-<remote>` (GitLab MRs use `mr-<n>` / `mr-<n>-<remote>`).
- **Setup command.** `printf 'KEY=1\n' > $D/home/demo/.env`, open the dialog, `node $V key tab` three times, `node $V type 'cp "$MAIN_REPO/.env" . && sleep 6'`, `node $V key escape`: closing keeps it in `worktrees.json` beside `$Q`. Make a worktree as above: the space opens with the command in its first terminal, and 6 s later the agent starts and `.env` is there. The same over SSH from a space on `box`. With `false` as the command no agent starts, the terminal and a message say so, and `node $V do agent-orchestrator.worktree-runs` lists it with `重新运行`, `直接启动 Agent` and `打开输出` (remote Git errors go through shared `git-remote-err.js`). `node $V restart` while the command runs: it goes on, and the agent starts once.
- **One task for several agents.** Commit nothing in `demo`, open the worktree dialog, type a branch, click `同一任务给多个 Agent`, type the task, and click two more `Claude` profiles: all three run the stub. The button reads `⚡ 创建 3 个 Worktree Space`; a double click still makes three. `$L` shows the task once for each. Only the first space comes to the front. Make a folder at the path of one of them first (`demo-wt-<branch>-claude-opus`): the others go on, a message names the one that failed, and `重试` in `node $V do agent-orchestrator.worktree-runs` goes on with it once the folder is gone.
- **Compare what they made.** Change a file in one of the worktrees and leave it, commit something in another, then click a name behind `对比` in that list. The Git Diff Viewer opens beside the terminal with both, untracked files too, and `git status` in the worktrees is the same as before.
- **Profiles.** `node $V do agent-orchestrator.profiles`, `node $V shot profiles`. Making and editing one: **Not driven yet.**
- **Damaged files.** Cut the last 20 characters off `$Q` or `profiles.json` beside it, `node $V restart`, open the queue or the profiles. Red text names `<file>.damaged-<time>`, which holds the damaged text. Put a good file back under the old name and restart: everything is there again.
- **Unread.** `node $V agent`, wait 3 s, `node $V do mark-agents-unread.toggle`, `node $V restart`, `node $V shot unread`. The agent is still under `Done`.
- **Usage with no data.** `node $V key cmd-shift-u`, wait 6 s, `node $V see "No weekly limit reading yet"`.
- **Usage from files.** `node overlay/mods/agent-usage/collect.mjs --home <dir> --state <dir>/state --no-devcontainers --now <ms>` prints the figures as JSON. Set `TZ` to try day boundaries.
- **Hide names.** `node $V do hide-names.toggle`, `node $V see "puffin"`. The space `demo` reads `puffin` in the sidebar. The same command shows the names again.

- **A disk that takes nothing.** `chmod 500` the folder of `$Q`, add to the queue with the stub at `work 60`. A message says that the queue was not saved, and the dialog keeps the line in red. `chmod 700`: within 7 s the line is gone and `$Q` has the item.
- **Wait for the usage limit.** `node $V agent`, `node $V type "limit 100"`, `node $V key enter`: the stub ends the turn as Claude Code does at a limit, and writes the reset into its session file. In the queue dialog click `额度恢复后再发` and add a prompt, click it again and add another. The first row says `等额度恢复：HH:MM 后自动发`. `node $V restart` in between changes nothing. `$L` shows the first about 60 s after the reset, once, and then the other.
- **Stopped at the limit.** Queue `work 6`, `limit 60` and two more. After `limit 60` nothing more goes out; the queue is paused in red with the time, and a message says it. `等额度` on the first row lifts that, and both go out after the reset. The same with an agent on `box`: its own files are read there.
- **Races and restarts, without a window.** `FUZZ_CASES=20000 node --test tests/agent-orchestrator-fuzz.property.test.mjs` runs the real controller against a clock, a disk, agents, git and Herdr that are slow, fail and close. A failure prints its seed and the shortest list of actions. `FUZZ_SEED=<seed>` runs that one again and prints every request, send and queue.

## Gotchas

- Tab stays inside a field of several lines (the setup command). Close the dialog and open it again to get back to the branch.
- A queue sends only to an agent. In a plain shell the dialog says ready, but the prompt stays in the queue. A program that is no known agent becomes one when its command is a launch profile. An agent inside an `ssh`, `tmux` or `docker` typed by hand is held: nobody can see from here that it is still there.
- Herdr's own `hc send` holds text for 60 s behind unsent text, then sends both. Clear the draft before you use it to set something up. The queue, compact and handoff look first and leave the draft alone.
- Agents draw suggestions in an empty box in grey. `agent-draft.js` invokes `typed-screen.mjs` internally (`LINT-DRAFT-CHECK-1`) to leave grey hints out while keeping drafts whose first line looks like a hint. Queue/compact checks also read the unified `restart-lock.js` mirror (`LINT-RESTART-LOCK-1`).
- Unmapped companion surfaces: `agent-orchestrator.turns` (see [turns.md](turns.md)), `agent-orchestrator.worktree-close` (cleanup loss dialog), `worktree-runs` (`不等了，启动 Agent`/`移出列表`/`任务开始时`), compact presets (`code`/`todo`/`queue`), and `agent-usage` sidebar glance/charts/heatmaps/keys (`1-4`/`r`/`h`/`Esc`).
- The stub draws an empty box when a turn ends, also over text that was typed during it and that its terminal still holds. The queue then sees no draft and sends behind that text. A real agent should draw the text again; nobody has checked.
- The stub never asks for permission, so a queue behind a permission question is not covered.
- Hidden names are shown again after `restart`. This is on purpose.
- Terminal text is never hidden.
