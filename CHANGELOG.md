# Changelog

All notable changes to **Herdr Workbench** are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Agent 操作内置浏览器里的网页（仅 macOS）**: An agent can open, read, photograph, click and fill the page you have open, once you allow it on a card in that tab. Only one side works on a page at a time: as you click, type or drop something, the agent stops, and `交给 Agent` lets it go on. While it is its turn it sees and changes everything on the page, also what you wrote; passwords, one-time codes and secrets in addresses it never gets. Downloads, windows and other sites it leads to ask you first.
- **每轮改动**: The Diff view lists what each agent turn changed, on this computer and over SSH, and takes one turn back. What you changed later stays, a take-back can be undone, and content saved into a file meanwhile is offered in the list. Recording can be switched off at any time. Needs Git 2.40 or later; contents are kept for about eight days.
- **逐行评审 PR/MR**: The Git panel shows the real diff and the discussions of a pull request or merge request. Comments wait as drafts and go out as one review; threads can be answered, resolved or given to an agent.
- **已看文件与新提交**: Files of a review can be marked as seen (kept by GitHub, or on this computer for GitLab), and you can look only at the commits since your last mark. A rebase or force push is pointed out.
- **盯着这个 PR**: Herdr tells the agent you choose when a check fails, a comment comes, a conflict appears, or the pull request is merged or closed, also with the window closed. `定时任务` lists the watches and ends them.
- **没推送过的分支也能建 PR/MR**: Herdr asks, pushes, and creates it, with reviewers if you like. AI can write the title and the text, and a draft is never lost.
- **自动合并、撤回合并与重跑检查**: A pull request can merge by itself once its checks pass, a merged one can be reverted, and failed checks can run again. Only the commit you looked at is merged.
- **账号固定到仓库或所有者**: Choose an account once in the Git panel's account menu and that repository, or all of that owner's, always uses it.
- **侧边栏显示分支的 PR**: Each Space shows the number of its pull request, the state of its checks, and whether it is a draft, merged or closed, also on SSH machines. Without a login or a connection nothing is shown.
- **Diff 查找与忽略空白**: `Cmd+F` / `Ctrl+F` finds text in the Git diff, and `I` hides changes in white space. Blocks cannot be staged while those are hidden.
- **同一任务交给多个 Agent**: Two to four agents work on one task, each in its own worktree, and their results can be compared.
- **新建 Worktree 时先运行初始化命令**: The agent starts once the repository's setup command has succeeded. A failure can be tried again or skipped.
- **额度恢复后自动发送**: Queued prompts can wait until the limit of Claude or Codex has reset. At a limit the queue stops and shows when it goes on.
- **编辑排队的指令，或现在就发送**: A queued prompt can be edited, or sent into the turn that is running. It is not sent while the input box holds a draft.
- **Agent 指南（默认关闭）**: With it on, in Power Tools Settings or by `--agent-guide` / `-AgentGuide`, Claude Code, Codex and OpenCode know how to use Herdr to call in other agents, show you pages and files, and set up scheduled tasks. Files of yours with the same name stay, and switching it off or uninstalling removes it. Tasks an agent sets up never skip permissions, and one that runs a command directly waits until you turn it on.
- **Space 的端口**: A Space's right-click menu lists the ports its programs listen on and opens them in the built-in browser. For SSH machines a tunnel is made.
- **网页宽度、深浅色与自动刷新**: A page can be shown at phone, tablet or desktop width, light or dark. A local page loads again when it is saved, keeps its scroll position, and leaves alone what you filled in.
- **内置浏览器像普通浏览器一样可用**: Sign-in windows, downloads into the Downloads folder (never over a file of the same name), page dialogs, file choosers, password logins and `Cmd+F` work. A page cannot open window after window or download unasked, and never gets the camera or the microphone.
- **编辑器里选中几行发给 Agent**: Right-click a selection for `发给 Agent`. The path, the lines and the machine go along, and unsaved text is marked as such.
- **标签右键批量关闭**: `Close others`, `Close to the left` and `Close to the right`. Tabs with a busy agent, unsent text or unsaved files are asked about once, together: close all, only the rest, or none.

### Changed
- **`Cmd+W` 先关分屏**: In a split tab it closes the focused pane, and the tab once one pane is left. It also works with the keyboard in a web page. On Windows `Ctrl+Shift+W` and `Ctrl+Shift+X` now ask before work is lost; keys you changed yourself stay.
- **定时任务如实记录结果**: Each run says whether it succeeded, failed, ran out of time, waits for you, was refused a permission or was cut off, keeps its whole output, and notifies you of trouble. New tasks no longer skip permissions, and the form sets the time limit and what happens when runs overlap.
- **Ask agent 只发给正在运行的 Agent**: You write a question and choose the agent, and are told when there is none. It no longer uses the clipboard and never pastes into a plain terminal.
- **用量统计更快**: It reads only what was added to the transcripts: 0.1 s instead of 2.6 s for 1.3 GB.
- **没有 ripgrep 时搜索更快**: Search in 20,000 files takes about 2 to 5 s instead of more than 20 s, where it used to run out of time.
- **显示网页时占用更少 CPU**: A shown page or HTML preview takes about 2.4% of one core instead of about 70%, and follows at once when you switch tabs or drag a divider.

### Fixed
- **终端关闭或断线后排队的指令还在**: Prompts queued for a terminal that is gone can go to another agent, and a restart, a full disk or a double click no longer loses or repeats one. A handoff uses the project and branch of the terminal it comes from.
- **从 PR 打开 Worktree 用对远端和机器**: A worktree from a pull request uses the remote the pull request belongs to and opens its Space on the right machine.
- **PR 意见只发给同一仓库的 Agent**: Comments and failed checks go to an agent in the same repository on the same machine, and you choose when there are several. A CI fix takes the failed checks and their logs along, a GitLab approval keeps its comment, and notes on uncommitted changes carry the current line numbers. A shortened diff or file list says how much it shows.
- **一次挂起所有设备上的 Agent**: Suspending now also offers the agents on connected SSH machines. The dialog says what stops on each machine, and you can still suspend only the current one. Each machine's agents are resumed from its own Space.
- **会话很多时面板不再报 `This view could not be re-rendered`**: A long trash list on this computer and on SSH machines no longer makes the Sessions panel run out of time as it draws.
- **标记过的 Diff 不再丢失**: Files marked as seen in the list stay marked, a conflicting file is listed once, and control characters in a note never reach the terminal.
- **网页批注能直接发送**: The first note can be sent at once, an old one sent again is complete, goes out once and shows its result. Pages keep their content security policy, a slow picture is not taken twice, and only Herdr's own old helper is ended.
- **网页不会突然重载**: A busy computer no longer makes a page load again and lose what you filled in, nor starts a second page host. A host that cannot start is tried five times, and then the tab says why.
- **网页不再挡住弹窗**: A shown page or HTML preview gives way while Go to File, the command palette, the settings, a menu or any other dialog is open, and comes back after it. Before, it lay on top of them.
- **排队的指令只发给认得出的 Agent**: With python, ssh, tmux or another program in front, a prompt could be typed into it and run as a command. It now waits in the queue, with the reason and what to do. For an agent on another computer, add the computer as a machine or start the agent with `ssh -t host claude`; add an unusual agent's command to Agent Launch Profiles.
- **没发出的草稿不再被一起发走**: A draft that began with words such as "message" or "press" was taken for the grey hint of the input box and sent together with the queued prompt.
- **很长的指令也能送到，且不会发两次**: A prompt too long for a command line goes another way. A send that cannot start is tried once and says why, and when it is not clear whether the agent got the text, the queue stops and asks.
- **交接给新 Agent 时不会给错终端**: The text goes to the terminal that was opened for it, also when an SSH machine reconnects at that moment.
- **带子模块或已锁定的 Worktree 能清理**: The dialog names what would be lost and why it is locked, and offers to force it. A big worktree is no longer left half deleted, and trying again after a broken setup first writes the missing files.
- **Agent 不能自己打开「跳过权限」**: An odd way to write the option got a scheduled task past the check. Every field an agent sends is now checked.
- **写错的时间不再让定时面板打不开**: Such times are refused with a reason. A bad task from before is marked in red and can be edited or deleted.
- **首次运行失败的 Claude 任务能继续用**: The next run takes a new session instead of failing every time. Prompts that begin with `-` and Antigravity tasks run as well.
- **一次性任务不会悄悄消失**: One that falls due while you try it runs afterwards, and a missed one is shown and announced once.
- **定时任务不会送错 Agent 或串会话**: A prompt for a terminal goes only to the agent it was made for, and a change to the agent or the session during a run stays as you made it.
- **时钟和磁盘出问题时定时任务能恢复**: A clock that was ahead no longer stops tasks and PR watches, a daily task runs once on the days the clocks change, and with a full disk the scheduler stays and says why nothing runs.
- **Windows 上能运行用 npm 安装的命令行 Agent**: Scheduled tasks could not start them.
- **异常退出后网页能恢复显示**: After a crash with a menu open, pages stayed hidden. A small window beside the page, such as that of a failed check, no longer hides it.
- **连续两个确认框都会出现**: With a page shown, the second one was dropped and its tab stayed open. A menu opens where you clicked.
- **SSH 终端里的本机地址不再打开到这台电脑**: `127.1` or an address with a name and a password opened here and could send the password to a program on this computer. A tunnel is called connected only when ssh says so.
- **Windows 上打开链接不再误报失败**: A link opened in the browser was reported as not opened, or opened twice.
- **两个 Herdr 窗口不再抢网页**: A page shows only over the window it belongs to, a request on Windows is not sent twice, and the old helper ends before the new one starts.
- **更新后定时后台换成新版本**: The scheduler no longer runs the old code until the next restart. Uninstalling or rolling back ends it and its macOS login item; tasks and history stay.
- **定时任务不会重复执行**: Without an answer a task is neither run nor created a second time. The panel waits for a scheduler that starts slowly, a task that finished while the computer slept is not reported as out of time, and `多时刻` can always be chosen.
- **令牌不再出现在进程参数里**: Tokens of Git accounts are no longer visible in the list of processes, and cloning from another server never takes a token along that belongs to a different one.
- **令牌只发给它自己的服务器**: A picture in a pull request's text could make the panel send the account's token to a stranger's server. A token now goes only over https to the server and port of its account, and no redirect takes it along.
- **环境里的 GITLAB_TOKEN 不再发给别的服务器**: It goes to the server in `GITLAB_HOST`, or to gitlab.com without one, and `GH_ENTERPRISE_TOKEN` to the one in `GH_HOST`. A GitLab token saved without a server is for gitlab.com, and not for the server in glab's own settings.
- **Windows 上评论里的引号不再丢失**: A comment or review with quotes lost them, was cut off, or became an option of `gh` or `glab`. The arguments of an Agent profile arrive as you wrote them, too.
- **推送不会落到 develop 上**: A branch made from `origin/develop` or another shared branch was pushed onto that branch. The panel now says so and pushes to a branch of its own name.
- **批准只针对你看过的提交**: `Approve` and `Request Changes` took whatever commit was the newest. They now name the commit you saw, and stop when there is a newer one.
- **Git 自己的设置不再弄乱显示**: With `diff.suppressBlankEmpty` the Diff view left out empty lines and gave wrong line numbers. Other settings of yours could garble commit messages or keep a solved conflict from being staged.
- **发给 Agent 时不会选错**: Agents with the same name show their tab or terminal.
- **右键菜单恢复反应**: The right-click menus of the search, the browser list and the Git folders work again.
- **旧版 gh 也能打开 PR 页面**: When a field is missing, the page asks you to update `gh`.
- **Windows 上很大的改动也能生成提交信息**: The text no longer goes through the command line, which was too short for it.
- **~/.config 是符号链接时也能正常运行**: The helper programs start there as well.
- **比较多个 Agent 的结果时不漏改动**: A change made within the same second as the last look is seen, and the repository's hooks do not run for it.
- **重启会话接回的是当前对话**: Restarting an agent takes the conversation from the resume command the agent prints as it ends. After `/clear` or `/new` it no longer goes back to the conversation from before, and Pi no longer picks up another terminal's.
- **OpenCode 重启后能接回对话**: OpenCode names its session with `-s` when it ends. A restart no longer stops at the shell.
- **重启、挂起和关闭 Agent 不再误关终端**: An agent is ended with ctrl+c twice in one go, which also works over a slow SSH link and while it is busy. ctrl+d is no longer sent: it could reach the shell just after the agent had left and close the tab.
- **还没说过话的 Agent 也能重启，且只点一次**: Whether there is a conversation to go back to is read from what the agent prints as it ends. One nobody has talked to yet starts again as a new one, also in a tab with an earlier chat. When it is not clear, the restart stops, says so and opens nothing. It asks for a second click only when the agent is busy, waits for you, or holds unsent text.
- **重启更快**: A restart is finished about 2 s after the click instead of 6.5 s. It no longer waits for the typing command to report back once the agent is running.
- **没有 Shell 的终端里的 Agent 也能重启**: An agent started as the terminal's own program comes back in a pane in the same tab, with the conversation it had. Before, this was refused unless the session had been in its launch command.
- **压缩指令不再变成别的指令**: `/compact` goes to the agent in one piece, on this computer and over SSH, from the button, the shortcut and the queue. Typed key by key it opened OpenCode's command menu, which about every second time ran `/copy` and replaced the clipboard. Presets with a focus no longer borrow the clipboard or switch tabs.
- **压缩结果如实提示**: The compact button stays busy until the agent is through, and then says whether the context was compacted, there was nothing to compact, it failed (with the agent's reason) or the command did not run. Before, it always said the command was sent.
- **彻底删除不会删错对话**: Deleting an open conversation goes by the session the agent names as it ends. After `/clear` or `/new` that is another one than the list says: nothing is deleted then, and a second question names the one that was open.
- **挂起后恢复的是当前对话**: A suspended agent comes back with the session it names as it ends. After `/clear` or `/new` it used to come back with the conversation before that.
- **恢复挂起的会话更快**: A resume is finished once the agent reports that it is up, about 1 to 1.5 s instead of 5.5 s. One that quits again because its session is gone is not counted as resumed, and stays in the queue.
- **没存上的 Prompt 不会丢**: A text whose save is refused after its tab was closed is there again the next time. After failed or late saves the panel shows what is on the disk.
- **撤回一轮改动不再把 Git LFS 文件写成指针**: This happened when the rule for the file had been taken out of `.gitattributes` later. Turns recorded before this version keep the old behaviour.
- **挂起前先确认队列能写入**: When the list of agents to resume can't be written, no agent is ended.
- **两次重启不再互相影响**: Two restarts at once each keep their lock, and a second click counts only for the reason you were shown.
- **没发出的草稿认得更准**: A draft whose first line reads like a hint counts as unsent text.
- **彻底删除会带走子 Agent 的记录**: What the subagents of an erased session wrote goes too.
- **没有 zsh 的机器也能恢复会话**: A suspended session of such a machine opens again in a new tab.
- **关掉的定时任务不会自己打开**: A new time does not switch on a task that you switched off. A change that can't be saved is not made, and a turn that ended while the computer slept is not reported as never started.
- **同一个时间只运行一次定时任务**: Two schedulers at once no longer run each slot twice, and a queued run no longer goes missing.
- **PR 评论不再漏报或重报**: One that came while the agent was busy is told afterwards, and an old one once.
- **网页标签不再跳回旧地址**: An address given while the page host is slow is kept, a button acts once, and a closed tab leaves no page on the screen. Two tabs opened in a row each keep their page, and the page follows the sidebar and the zoom at once.
- **`localhost:3000?tab=1` 能直接打开**: It goes over http, and so does `[::1]`.
- **`app.js:12` 打开那一行**: Such a link beside a document was taken for an address.
- **文件名里的反斜杠不再当成文件夹**: On macOS and Linux it is a letter of the name, in Files, Docs and Search.
- **搜索替换的撤销不会丢**: A file that was written halfway keeps its Undo until the old text is back.
- **长结果不再被截断**: Answers of the search and of the file service on Windows were cut at 64 or 128 KB and still counted as complete.
- **交接时能选所有 Agent**: Only the first five were offered.
- **标题栏打开侧边栏更可靠**: The dock opens also in a Space with only tool tabs, and closing its last tab does not take the Space along.
- **变基继续不了时说明原因**: `Continue` names the unstaged files that hold it up.
- **Windows 上的提交图更完整**: It has every branch, also with more than 400 of them.
- **卸载后恢复原来的布局**: Uninstalling brings back the layout you had, and the background programs end also in a folder such as `Herdr (old)`.

## [1.2.0] - 2026-12-24

### Added
- **离线 Mermaid 预览与热常驻 Session 守护进程**: Added a vendored offline Mermaid bundle (`mermaid.min.js.gz`) that renders fenced diagrams into cached 2x PNGs with light/dark theme switching, source toggle, retry, and a zoomable lightbox, alongside responsive Markdown width presets. Added a token-authenticated loopback session daemon with idle exit, persistent `herdr-core` Unix-socket JSON-RPC, and CLI fallback routing restart, close, and Space-session actions through fast preflight paths.
- **SWR 远端文件缓存与条件树同步**: Added L1/L2 SWR remote text caches with 1-RTT background revalidation, conditional remote reads for editor loads/polls/saves, fingerprinted delta tree syncs with prefetch, offline host backoff, and bounded scan/save/git deadlines.
- **Git Forge 账号预设与本地仓库同步**: Migrated GitHub/GitLab settings into named Forge profiles with masked tokens and cached list reuse, and added HTTPS/SSH clone and local branch-tracking sync with native folder pickers.
- **SSH Host 芯片、作用域分组 Pinned 与主题滚动条**: Added deterministic `hostTint` server-icon chips across Agents, Files, and Git, scope-grouped Pinned agents in sidebar order, manual `↻` refresh controls in Files and Git, slim hover `scroll-lane` scrollbars across mods, and persistent right-dock state (`dock-core`).
- **统一右键菜单、会话引用复制与原地重启**: Added `menu-names` context popups, shared `session-ref.js` reference/location/ID copy controls, in-place session restarts with foreground-PID Claude session resolution, a read-only TUI selection observer, and title-leading Agents rows.
- **文档不变量门禁 (`LINT-DOC-2`) 与实机验证技能**: Added `LINT-DOC-2` to `scripts/lint-invariants.mjs` to enforce invariant citation integrity and accurate doc counts, plus the macOS throwaway-window verification harness under `.claude/skills/verify-herdr-workbench/`.
- **Agent 一键上下文压缩 (`Compact`)**: Added a single-owner, state-aware context compaction flow in `agent-orchestrator` (`compact-core.js` + `enqueueItemFront`), exposed as a compact Agent-only icon button in `pane-names` (separated from pane layout buttons by a 1px vertical hairline divider), a right-click preset menu (immediate `/compact`, keep code/verification points, focus remaining todos, or queue-after-turn), an Agents context-menu entry, and global shortcuts (`⌘⌥K` on macOS, `Alt+Shift+C` on Windows, plus command palette). Resolves per-agent commands (`claude`/`antigravity`/`codex`/`pi`/`opencode` `/compact`, `gemini` `/compress`), blocks bare shells and `blocked` approvals, preserves unsent drafts via `hc send` without `--force`, and auto-queues at head when an Agent is `working`. Locked by `AC1–AC5`.
- **远端共享主机专属 Session 隔离与 Agents 静音屏蔽**: Made `herdr-core --session <name>` isolation first-class in `spaces-sidebar` (`machine-isolation-core.js`, synced to `mark-agents-unread`): remote machines show `专属 Session 隔离…` in their right-click menu to switch cleanly to a dedicated isolated remote daemon (or back to shared `default`) while migrating pins, custom groups, and focus state seamlessly. Added persistent per-machine and per-remote-session mute/hide controls (`agents.muted`) filtered before unread/Done detection, scope recency float, grouping, and auto-unfold/scroll focus, with a compact `已屏蔽 N` restore pill shown in the `Agents` heading only when entries are muted. Locked by `MI1–MI6`.
- **Spaces 列出每个 Space 的全部会话（统一 Spaces/Agents 会话生命周期）**: Under each Space, its open agents come first, then its sessions that are not open (dimmed, newest first). Clicking an open one goes to its tab; clicking one that is not open focuses it if live, resumes in-place if it holds an active suspended slot (`suspended.json`, pruning it cleanly), or opens one clean new tab (zero duplicate zombie tabs). Closing a session (`×` in Spaces or idle `×` in Agents, or right-click `关闭会话`) gracefully exits the agent and closes its pane/tab (using a Space-Guard replacement shell tab when closing the last tab of a Space so the Space is never destroyed), asking first when busy, holding an unsent draft, or lacking a recoverable record; low-frequency `退回到 Shell` preserves the shell tab without binding a ghost placeholder, and any external exit (top Tab `×` / `Cmd+W` / `/exit`) automatically stamps `closedAt` so closed sessions rise to the top of their Space's list. Right-clicking any open or closed session also offers `彻底删除会话…` (permanent, irreversible hard-delete of local/SSH session files & CLI SQLite rows after explicit danger confirmation, terminating a live agent and Space-guardedly closing its pane/tab first). The `Spaces` header also provides a batch multi-select mode (plus `⌘/Ctrl+Click` quick select, `Shift+Click` within-group range select, and visible-only group checkboxes on expanded Spaces / `未归类会话`) with a sticky action bar supporting batch start (staggered with target-Space picker for unfiled sessions & soft confirmation above 8), batch close (multi-tab Space-Guard + busy/safe split confirmation), and batch permanent delete (single confirmation + per-machine remote purge). Conflicting `Close pane` was removed from the agent menu. Only sessions the user started are listed: no subagents, scheduled runs, helpers started by another agent, empty or archived sessions. Older sessions with no recorded Space go to the only Space of their project, or straight to a Space outside folders; when several Spaces of a folder share the project, they are listed once in the folder's `未归类会话` group, and resuming one there files it under the chosen Space. Locked by `SL1–SL24`.
- **Files 进入此目录**: Any folder in the Files tree can become its top folder, local and SSH alike: the `进入 ›` pill at the end of the selected folder row, a double-click, the folder's right-click `进入此目录`, or ⌘↓ (Ctrl+↓ elsewhere); ⌘↑ / `↑` go to the parent and `重置` back to the Space's own folder. The path bar (↑ / path / 跳转 / 重置) now also shows locally once the top folder has been changed. Locked by `FE1–FE6`.

### Changed
- **Space-Guarded Safe Close（关闭标签/窗格永不误删 Space）**: Closing tabs, panes, or empty agents via top tab `×`, pane header `×`, tab/pane right-click menus, `Cmd+W` / `Cmd+Shift+W`, or `session-manager` empty-agent cleanup now routes through a single serialized Space-guard queue in `tabs-names` (`tabs-names.safeClose` / `decideSafeClose`). Closing the last non-idle tab/pane spawns a replacement shell tab first (aborting if replacement fails), while closing the sole clean idle shell placeholder keeps it in place with a brief info toast pointing to Space right-click `Close` (`space.close` remains the only explicit Space removal path). Locked by `TT17`.
- **点 Space 折叠展开，点右侧跳转图标切换 Space（三级树形层级）**: Clicking a Space row with sessions now toggles expand/collapse of its session list (empty 0-session Spaces still select directly), while the dedicated right-side jump button (`open.svg`) always switches to that Space without changing fold state. Multi-machine Spaces also render a clear 3-level visual hierarchy (Level 1 semibold Device/Group headers with top divider, left chevron, and count pill; Level 2 indented Spaces with left fold chevron along a continuous 1px machine tree rail; Level 3 session rows along an inner 1px Space rail). Locked by `SL10`, `SL24`.
- **Agents grouped views keep a finished space in place**: `Grouped by space` and `Grouped by space · Priority` now order spaces by when one of their agents last started (working, or blocked asking), most recent first, as Codex / Claude Code / Paseo float the project last worked in. A space no longer drops back down the moment its agents finish or are read; it moves only when another space starts after it. The record persists across restarts (`scopes.started`); spaces never started keep the former urgency order after them. `Priority` and `Active · Priority` are unchanged. Locked by `AR1–AR5`.

### Fixed
- **A prompt no longer runs as a command in the shell an agent left behind**: the queue, handoffs, diff notes, pull requests, page annotations and scheduled tasks check which program has the terminal right before they send, also over SSH and when the agent was started from a shell inside the shell. The queue keeps the prompt and sends it when the agent is back.
- **排队的指令只发给 Agent**: A queued prompt may begin with a dash, and never runs in the shell an agent leaves behind. It waits until the agent is back.
- **清理 Worktree 时真的删除勾选的分支**: The ticked local branch is deleted and the Space closes. Commits that only this branch has are listed first.
- **编辑启动配置不再拆开参数**: Arguments with spaces, quotes, backslashes, line breaks or nothing in them stay as they are when a launch profile is edited.
- **损坏的队列和启动配置文件会保留**: A damaged queues.json or profiles.json is kept beside the new one, and the dialog says where.
- **排队的指令不会和没发送的草稿连在一起**: A queued prompt waits while the agent's input box holds text you have not sent, and says why. Handoff and compact no longer send that text either.
- **「新建 Worktree Space (+ Agent)…」能打开了**: The item in a worktree menu opens its dialog again.
- **改动文件很多时 Git 面板也能用**: The Git panel lists up to 30000 changed files. Above that it says so, and filtering, staging everything and committing still work.
- **提交信息重启后还在**: A commit message belongs to its repository: the dock and every Git tab show the same one, also after a restart. Messages from the last version are kept.
- **PR 评论只跟着它写给的那个 PR**: A comment typed for one pull request or merge request stays with it, and Approve on another one never sends it. The text of a new PR stays with its branch.
- **搜索面板在右侧栏正常打开**: Cmd+Shift+F opens Search in the right dock and it stays open.
- **没有 rg 时 Go to File 能找到中文名文件**: Go to File lists and opens files by any name, also in very large projects.
- **没有 rg 也能搜到中文名文件**: Search and replace find files with Chinese letters, quotes or tabs in their name.
- **POSIX 文件名中的反斜杠不再被改写为斜杠**: `search-files.mjs` now normalizes `\` to `/` only on Windows, keeping literal backslashes in macOS and Linux filenames intact during `rg` search and replace.
- **正则替换保留换行**: Replacing `\s+$` no longer joins lines without ripgrep, and keeps CRLF line ends with it.
- **SSH 断线时替换如实报告**: If the SSH line drops during a replace, every file that was or may have been changed is named and can be undone.
- **没有 rg 时替换不再改到项目外**: Without ripgrep, search and replace no longer follow links out of the project.
- **搜索回收站和大型 Prompt 库不再卡住**: Searching works with many or long prompts, also in `回收站`.
- **很大的 Prompt 库也能打开**: A library of several hundred long prompts loads instead of spinning for ever.
- **多行 Prompt 不会自己执行**: A prompt of several lines goes only into a terminal that won't run it line by line. Elsewhere it is copied, and the panel says so.
- **Prompt 填入你刚用的终端**: `填入终端` goes to the terminal you last used, also in a split, and the panel names it first.
- **手写的快捷操作不再被清空**: A quick-actions.json that can't be read is kept, and the panel says why, where it is and how to go on.
- **RTF 预览不再丢字**: RTF previews keep accents, Chinese and other scripts, and paragraphs.
- **Excel 单元格显示和 Excel 一致**: Previews show percent, currency, time, elapsed time and rounded numbers as Excel does.
- **长 CSV 不再一直转圈**: Long CSV files show their rows instead of "Loading" for ever.
- **SSH 上的大图片能预览**: Pictures and text over 8 MB on an SSH machine arrive whole.
- **SSH 上的大文档能打开**: Documents over 8 MB on an SSH machine open.
- **文档预览跟着文件走**: A document preview shows changes, deletion and return within seconds, on the same page, zoom and sheet.
- **hopback 打开的就是你选的会话**: In hopback, Enter and rename act on the session you meant while a search is still running.
- **Shell 启动慢时挂起不再误报失败**: Suspend no longer reports agents as failed when the shell starts slowly.
- **挂起中断后仍能恢复**: Agents stopped by a suspend that was cut short can be resumed.
- **彻底删除不再假装成功**: `彻底删除` says so when something could not be deleted, and the session stays listed.
- **会话记录损坏时会提示**: A damaged session record file is kept and reported instead of being replaced by an empty one.
- **同时操作会话不再丢改动**: Two session actions at the same moment no longer undo each other.
- **更新后定时后台用上新版本**: Installing an update restarts the scheduler also when its login item is off.
- **不打开定时面板任务也会执行**: Saved tasks run as soon as Herdr is open, and the list says when a reboot would hold them back.
- **提示词不会再落进 Shell**: If a task's agent terminal has turned into a plain shell, a new agent is started instead of running the prompt as a command.
- **以短横线开头的提示词能发送**: A live-terminal task whose prompt begins with `- ` is now sent.
- **定时后台重启后任务不再失控**: After the scheduler restarts, a task still running is shown, can be stopped, never starts twice, and its history says what happened.
- **不会误杀别的程序**: After a crash, the scheduler no longer ends an unrelated program that got its old process number.
- **定时任务能正常结束和停止**: A task ends when its command does, even if it leaves a helper running, and `停止` ends everything it started.
- **试跑一次性任务不再取消它**: Running a one-time task early no longer cancels its real run, and a finished one runs again when you give it a new time.
- **错过的定时任务会补跑**: A task missed while the scheduler was off now runs once when it is back, within its grace time.
- **重置 Shell 不会执行没打完的命令**: `重置 Shell` clears a command that was left half typed instead of running it.
- **恢复会话不会执行没打完的命令**: Resuming a suspended session leaves text waiting at the old terminal's prompt alone and opens the session in a new tab. Resuming several sessions at once starts all of them.
- **网页不能再自己向终端发送内容**: A page or iframe in the Web tab or terminal-browser could type into a terminal, and a plain shell ran it. The annotator now runs out of the page's reach, and an annotation goes only to a running agent.
- **大文件没保存的内容重启后也还在**: Unsaved text in the Files editor is kept over a restart when the files are large, on this machine or over SSH. Past 8 MiB in one tab, the file that no longer fits says so and offers to save.
- **SSH 大文件完整传输**: Files over 8 MB downloaded from, opened from or uploaded to an SSH machine arrive whole. A lost line, or a file that changes on the way, is reported as a failure and never leaves a cut file under its name.
- **定时任务文件损坏时不再清空**: A damaged task file is kept, and the panel says where it is and how to go on. It used to show no tasks, and the next save wiped the old ones.
- **一次删除再多也能撤销**: `回收站` keeps every deleted prompt. It used to keep the last 200, so a big delete lost the rest and pushed older ones out.
- **导入不再覆盖自己的 Prompt**: Importing prompts keeps your own text. A prompt that an import replaces goes to `回收站`, and the message says how many.
- **Diff 批注只直发给 Agent**: `保存并直发 Agent` never sends a note into a plain shell; when no agent is running, the dialog says so and the note can be copied.
- **游离 HEAD 的提交不再悄悄丢失**: Removing, cleaning up or pruning a worktree names the commits that no branch, tag or remote has, and asks first.
- **移除 Worktree 前列出会丢的文件**: Cleaning up or removing a worktree lists uncommitted and git-ignored files (`.env`, local databases) before deleting them, on this machine and over SSH.
- **PR 内容只交给 Agent**: `交 Agent Review` and the CI fix never type into a plain shell; when no agent can take it, a note says what to do.
- **Files 标签重启后不再丢内容**: Unsaved text and the open files of a Files tab are kept over the first restart after the tab was made, whichever way it was opened, on this machine or over SSH.
- **在别处运行的 Claude 会话也算运行中**: A Claude session open in another Herdr window, a plain terminal or over SSH is listed as running, on this machine and on remote ones. It cannot be restored, resumed from the suspend queue, opened from the scheduler or deleted until it ends there; the detail says so and has a button to check again. Each of these asks the machine right before it acts, so an old list does not start a second copy.
- **恢复命令只输入一次**: Resuming a suspended session no longer types the resume command a second time, which the agent then received as a message.
- **删除规则统一：能撤销，或者先问**: Deleted Launch Profiles, queued instructions, diff notes and page annotations can be undone, deleted prompts and sessions can be restored from `回收站` long after the undo bar is gone (sessions on remote machines too), removing a sidebar folder that holds spaces asks first, and in a dialog for something that cannot be undone Enter cancels.
- **AI 提交信息不再盖掉手写内容**: `AI 生成提交` leaves a commit message you typed alone and offers the generated one beside it; undo brings yours back after `采用建议`. Text typed in a new PR or MR stays until it is sent.
- **离开表单前先问**: Prompts, scheduled tasks, Launch Profiles, Quick Actions, the custom launcher and diff notes ask before unsaved text goes: keep editing, discard or save. The text also survives closing the tab or quitting.
- **运行中的会话不会再开第二份**: A running session can only be jumped to. The restore button and the Space list are gone from its detail, and the scheduler finds a session that was resumed inside a shell.
- **挂起前先确认**: Suspending every agent on a device asks first and says how many stop, how many are interrupted and how many hold unsent text. Enter and Escape cancel. Resuming does not ask.
- **关闭会话前先检查没发送的内容**: Closing, restarting, reconnecting or compacting an agent no longer throws away or sends text you had not sent. The sidebar's ×, a tab's or pane's ×, `Cmd+W`, `Cmd+Shift+W` and the tab menu all read the input box first, and ask when it holds text, when the agent is busy, or when its screen cannot be read. An empty one still closes at once.
- **“Load the file” 可以撤销**: Taking a file's text from disk is one undo step. `Cmd+Z` brings your text back as unsaved, and a save asks before it replaces the version on disk.
- **合并冲突可以在 Git 面板里走完**: A merge, rebase or cherry-pick with conflicts can be finished in the panel: resolve the files, stage them, press Continue. Files that still have conflict marks are named, and are never staged without a question.
- **恢复 Claude 会话不再跳过权限确认**: Resuming a past Claude session from Sessions or the sidebar, on this machine or over SSH, no longer adds `--dangerously-skip-permissions`. Lists and suspend queues saved by an older version are cleaned as they are read. A session you started with that flag yourself keeps it through suspend, restart and carry-over.
- **`Files | Git` missing from the title bar**: the dock now takes its modules from the layout. Herdr's welcome page saves an empty `workspace.panels` just by being looked at, which hid both buttons and made `Cmd+Shift+G` do nothing.
- **Scheduler stuck on its first open**: launching a background service no longer keeps the caller's output pipe open for the service's lifetime (scheduler, browser annotator, native web viewer).
- **Palette entries that were missing or did nothing**: entries for Git, Browser, Sessions and Scheduler are now declared by `tabs-names`, which shows the module before passing the command on.
- **Handoff offered plain shells**: only terminals running an agent can be picked or sent to.
- **RTF preview showed hidden groups as text** (`;;`, generator names).
- **Fresh Mac setup**: `install.sh` lists missing prerequisites (Herdr Desktop, Homebrew, Node.js) together before it changes anything, stops there without Homebrew or Node.js, finds Homebrew before it is on `PATH`, and `--install-deps` adds Chrome when no supported browser is installed. A missing browser no longer makes the install end in an error, and `--doctor` reports it.

## [1.1.0] - 2026-12-15

### Added
- **Windows 11 x64 Full Native Support**: Promoted Windows 11 from experimental preview to full first-class parity with macOS:
  - Zero-`sh` native Node helpers for file listing, search, filesystem operations, Chinese/CJK paths, case-only renames, Recycle Bin trash/restore, and local Git/Diff workflows.
  - Native DocView rendering via Poppler + LibreOffice (with Windows OpenCL/Skia disabled for fast cold start and process-tree cleanup) plus built-in OOXML fallback.
  - In-pane Chrome/Edge Headless CDP HTML live preview (`--do-not-de-elevate` safe under elevated terminals) and `[::1]` / `127.0.0.1` dual-loopback daemons.
  - Native Windows PowerShell scheduler execution and Windows `Ctrl+...` / `Alt+...` keybinding auto-mapping in `install.ps1`.
  - Complete Windows Fluent window-caption SVG icons (`win-min/max/restore/close.svg`), active-tab curved feet, and `file-explorer` chevrons locked by `LINT-ASSET-1`.
- **Sidebar Global Navigation (Codex-Style Layout)**: Moved global tools (`会话`, `Prompt`, `定时`) to the top of `spaces-sidebar` with seamless expanded, compact icon, and 44 px rail modes; automatically falls back to top-right when the sidebar is hidden.
- **Illustrated Module Showcase**: Added 10 sanitized real Windows 11 screenshots in `docs/images/` covering every core module in `README.md`.
- **Cross-Platform SSH Hardening**: Added `hc exec --stdin` streaming helpers (`hc-stream.mjs`) preventing 0-byte stdin truncation on Windows/macOS SSH writes, and 4-quadrant target-platform resolution (`resolveTargetPlatform`) for launching env-bearing Agent Profiles across local/SSH Windows & POSIX hosts.
- **Invariant & Regression Guardrails**: Added `LINT-MOD-2` (forbidding overlay mods from colliding with Herdr's 24 built-in mod names), `LINT-ASSET-1`, `WR1–WR20`, `TT15–TT16`, `NM1–NM5`, and `AO8–AO9` behavior-level property tests (460 total tests on macOS).

### Changed
- **Minimal Top-Right Titlebar**: Streamlined top-right controls to workspace-scoped pure icons (`Files`, `Git`) separated from Windows Fluent caption buttons by a vertical hairline divider and Fluent red close hover (`#c42b1c`).
- **Streamlined `+` New Tab Menu (`workbench-new-menu`)**: Renamed overlay `+` menu to avoid colliding with Herdr's built-in `new-menu`, removed duplicate `Launch Profiles` rows in favor of Herdr's native machine-aware `Start an agent` list (`1–9` shortcuts), and removed the fixed `512px` outer popup height lock so the menu hugs content tightly without bottom whitespace.
- **Scrollable Profile Picker in Handoff & Worktree**: Replaced the `.slice(0, 6)` cap with a scrollable full-list picker that pins the active default (`★`) first and surfaces newly created custom profiles immediately without reordering on click.

### Fixed
- Prevented Herdr cold-start/upgrade reconciliation on Windows from silently overwriting the `+` menu mod back to stock built-in `new-menu`.
- Fixed cold-open DocView and File Editor thumbnail loaders dropping repaint notifications (`WR19`).
- Fixed `renderWorktreeCreate` vertical truncation of the `主仓库:` header under compact heights, disabled primary button visibility in light theme, and square white corner bleed on rounded dialogs/popovers.
- Hardened `session-manager` suspend/resume stale-agent handling and `web-viewer` panel visibility self-healing after sleep, unhide, or space switching.

## [1.0.0] - 2026-12-13

### Added
- Initial public release of Herdr Workbench bundling 29 mods and the `herdr-powertools` layout for Herdr Desktop (`Files` + `DocView`, `Sessions`, `Prompt Manager`, `Scheduler`, `Git Panel` + `Diff`, `Browser Annotator`, `Web Viewer`, and `Agent Orchestrator`).
- Non-destructive `install.sh` (macOS/Linux) and `install.ps1` (Windows preview) with atomic generation snapshots, `--rollback`, `--uninstall`, and `doctor` capability checks.
