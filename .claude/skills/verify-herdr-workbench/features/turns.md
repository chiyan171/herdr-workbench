# Turns of an agent

A person sees what an agent changed in one turn, and takes one turn back without losing their own work.

## Sub-features

- `turn-record` takes a snapshot when an agent starts to work and when it stops, on this computer and on SSH machines.
- `turn-list` lists the turns that changed files: when, which agent, how much.
- `turn-diff` shows the files of one turn in the Git Diff Viewer.
- `turn-back` takes one turn back after a page that lists what changes, and puts it back again.
- `turn-refuse` says why a turn cannot be taken back, and then changes nothing.
- `turn-partly` names each file that could not be written, keeps the rest, and goes on with it later. It also mends a taking back that was killed.
- `turn-beside` puts what an undo cannot put in its place beside it, as `name.herdr-MMDD-HHMM`.
- `turn-late` offers what a program that had a file open wrote into it after a taking back or an undo took it away.

## How to get to it (user POV)

- `每轮改动` in the head of the Git Diff Viewer (icon-only below `490px`), or the palette's `Turns: 查看并撤回 Agent 每一轮的改动` from a terminal.
- A click on a turn opens its files. `撤回…` in the list and `撤回这一轮…` over the files open the page that lists what changes.
- `停止记录` in the list turns the recording off, for every folder.

## Driving it with verify.mjs

Preconditions:

- Fresh `up`, `D=~/.cache/wb-verify/run/home/demo`, `node $V agent`. Its terminal is `t2`.
- `T() { git --git-dir=$1/.git/herdr-turns for-each-ref --format='%(refname:short) %(contents:subject)'; }` prints what is recorded. In a linked worktree the folder is `$(git rev-parse --absolute-git-dir)/herdr-turns`.
- The stand-in agent changes no files. Do it for it: `node $V hc send t2 'work 7'`, wait 2.5 s, edit in `$D`, wait 8 s. An edit in the first 1.5 s can count as made before the turn (code windows: `JUST = 5000 ms`, `LONG = 3000 ms`, `start` timeout `15000 ms`).

- **Record.** Two turns, each with an edit. `T $D` has two lines with `"kind":"turn"`. `git -C $D log --all`, `status` and `stash list` show nothing of them.
- **List.** `node $V do agent-orchestrator.turns`, wait 2 s, `node $V shot list`.
- **Show one.** `node $V click 600,250` takes the first row. The pane opens beside the terminal with the files of that turn.
- **Take back.** Write a file of your own and `shasum` every file. Click `撤回这一轮…`, `node $V shot plan`, click `撤回 2 个文件`. The files of that turn are as before it; the first turn and your file stay.
- **Put back.** Click `恢复…` in the first row, then `恢复 2 个文件`. Every checksum is the first one again. Read `.git/index` before you run `git status`: that command writes it.
- **Partly.** `chmod 500` a folder with a file of the turn, take it back: the line on top names that file and why, the turn is `撤回了一部分`. `chmod 700`, then `撤回…` does the rest, or `恢复…` in the first row undoes the part.
- **Killed.** Take back a turn of some hundred files and `pkill -9 -f 'turns.mjs back'` with the `home` of this window in the pattern. Open the list again: it says what was done, no file is missing, and both buttons work.
- **Saved since.** Take a turn back, write one of its files again, `恢复…`: the page lists `找回 name.herdr-…`. After it the saved file is as it was, and what was there before lies beside it. The first row now has `撤回…`.
- **A late write.** `exec 9>>$D/a.txt` before a taking back, `echo late >&9; exec 9>&-` after it. Open the list again: the first row says `收起后又有新内容`. When that taking back was undone by then, its row says `已恢复，之后又有新内容` and has its `恢复…` again.
- **Two agents in one folder.** `node $V agent` again, then `撤回…`: the page names the other agent and has no button to go on.
- **Off.** Click `停止记录`, run a turn: `T $D` has no new line. Click `开始记录`.
- **Herdr restarts in a turn.** `work 14`, edit, `node $V restart`, edit again, wait 14 s: one turn with both edits and `"late":true`.
- **SSH.** With the box of [ssh.md](ssh.md): `node $V hc send box/t1 claude`, then the same steps with `~/.cache/wb-verify/box/home/remote-demo`. `sshbox.sh cut` in a turn and `restore` after its end: the turn ends about 4 s later with `"late":true`. `cut` on the page before the last click: it says `撤回中途断了` and no file changed; after `restore` the list opens again and the same step works.
- **Real Claude Code.** Two short turns in a linked worktree of a repository that it already trusts. In a new folder it asks whether to trust it, and the answer stays in the person's `~/.claude.json`.

## Gotchas

- Herdr's `terminals()` gives the time of a status from when the list was read, not from the last change.
- The box shares this disk, so `t2` here and `box/t2` in one folder are in one record. They are told apart by when each terminal was made, which is in the name of the turn.
- What a taking back takes away lies in `herdr-turns/back/<id>/old`, by the SHA-1 of its name. In a worktree on another disk than its repository that is `.herdr-turns-<uuid>` (hex digits and hyphens) in the worktree; the uuid is in `herdr-turns/beside`. Filter rules (such as Git LFS) are saved in `meta.filters` at turn end so removing `.gitattributes` or running `git gc --prune=now` later still blocks writing pointer text. Concurrent `back` calls serialize via an atomic `wx` lock (`herdr-turns/busy`).
- A button is on each row that is not undone, and on one with something new in it. `恢复…` undoes a taking back, `撤回…` a turn or a `恢复`.
- A name that only changed its upper and lower case is left out of a turn. The turn says so when the new name was staged; otherwise it is silent, as `git status` is. Taking the turn back leaves the name.
- A start that takes more than 15 s is given up, and its folder is left alone for ten minutes. The list says so. All the rest has three minutes: 20,000 new files took 33 s to record and 53 s to take back, and more on a busy Mac. A new worktree on a busy Mac can get there: Git reads most of its files the first time.
- Turns are retained for 7 days and capped at 50 (`KEEP = 50`, `KEEP_FOR = 7 * DAY`); a day later they are gone from disk. What only a pruned turn had goes with it, or an hour later.
- `Esc` closes the whole dialog, also from the page of one turn.
- Codex, and a Windows computer, are **Not driven yet**. `tests/turns.property.test.mjs` and `tests/turns-view.property.test.mjs` run the Windows branches with a faked platform.
- `tests/turns-odd.property.test.mjs` has the names, modes and settings that make Git go wrong. `tests/turns-safe.property.test.mjs` stops and disturbs a taking back at each step. `tests/turns-after.property.test.mjs` has what lies around it: later writes, two computers, clocks, damaged records. `TURN_STEPS=all` takes every step and every way to save, `TURN_ATTACK=300` so many random rounds: minutes on four cores.
