# Scheduler

A person sets up tasks that run a shell command or an agent at set times, and reads what each run did.

## Sub-features

- `sched-list` lists the tasks with their next run and last result.
- `sched-form` makes and edits a task.
- `sched-fire` runs a task when its time comes, or at once with `立即运行`.
- `sched-history` shows the runs of a task. A click on a run opens all it wrote in the Files tab.
- `sched-live` sends the prompt to an agent in a terminal and follows its turn to the end: done, failed, waits for you, quit, or out of time.
- `sched-notice` tells the person of a run that went badly, in the window or, when nobody can see that, through the system.
- `sched-cli` lets an agent make and run tasks: `node $H/mods/scheduler/sched-cli.mjs save`. A task that runs things without asking waits until the person switches it on.
- `sched-watches` lists the pull requests that are watched for an agent, below the tasks. The switch is on the page of the pull request: see [pull requests](pull-requests.md).
- `sched-agent-item` keeps the background process after a reboot (macOS login item).

## How to get to it (user POV)

- Click `定时` at the top of the sidebar, or press `ctrl-cmd-t` (tab) or `cmd-shift-t` (dock).
- `+ 新建` (`+` when `wide < 400`) makes a task. A click on a task shows its times, its buttons and its history.

## Driving it with verify.mjs

Preconditions:

- Fresh `up`. In the steps, `J=$WBV_DIR/home/.config/herdr-app/data/scheduler`.
- Write the task file before the window opens. The process behind the panel reads it only when it starts (while `damaged` is set, it re-reads `jobs.json` on every tick and HTTP request).

- **Seed a task.** `mkdir -p $J`, then write `$J/jobs.json`: `{"v":1,"jobs":[{"id":"job_demo","name":"demo task","agent":"shell","prompt":"date >> ~/ran.log","enabled":true,"schedule":{"mode":"interval","everyMinutes":1,"daysOfWeek":[0,1,2,3,4,5,6]}}]}`.
- **List.** `node $V key ctrl-cmd-t`, `node $V see "demo task"`, `node $V shot sched`.
- **Fire.** Wait 62 s. `cat $WBV_DIR/home/ran.log` has a line for each minute, and `$J/runs/job_demo.jsonl` has a record for each run.
- **Failed run, panel closed.** Seed a task with `"prompt":"echo why >&2; exit 2"` and never open the panel. After the first failure plus 10 s, `$WBV_DIR/notices.log` has one line for it, and still one after the next failures. `$J/outputs/<id>/` has a file of mode 600 for each run (30 at most, 1 MB each). Then `node $V do tabs-names.open-scheduler-tab`, `node $V see "完整输出"`: the panel opens on that task.
- **Live terminal.** Save a task with `"agent":"claude","sessionMode":"live-terminal"` through the panel's process (`POST /jobs/save`, port and token in `$J/daemon.json`), then `POST /jobs/run` with `"wait":true`. It answers after the stub's 6 s, not at once, and `$J/outputs/<id>/` holds the terminal's text.
- **Task from an agent.** In a terminal of the window: `echo '{"name":"Nightly build","prompt":"make","agent":"shell","schedule":{"mode":"times","times":["23:00"],"daysOfWeek":[1]}}' | node ~/.config/herdr-app/mods/scheduler/sched-cli.mjs save`. The answer has `waitsForUser`, and the panel shows `等你开启` in the row and why in the details. `toggle <id>` and `run <id>` are refused, and so is `"yolo":0` or any field outside `TASK_FIELDS` (`reasoningEffort`, `maxTurnsPerSession`, `enabled`, and `yolo: false` are accepted by `schedule-engine.js` even though omitted from `agent-guide/SKILL.md`). A click on `已暂停` in the details turns it on. With `"agent":"claude"` the task is on at once and `yolo` is false (enabled via Power Tools Settings `Agent 指南`).
- **Watched pull requests.** Turn one on as in [pull requests](pull-requests.md), `node $V key ctrl-cmd-t`, `node $V do scheduler.refresh`, `node $V shot watches`: `盯着的 PR (1)`, its agent, the last look, and in red what is wrong. Its file is `$J/watches/<id>.json`. `停止` removes its file. For `继续`, stop the process, set `"on":false` and a `why` in the file, and refresh.
- **Open a run's output.** `node $V click "完整输出 ↗"`: the Files tab shows the whole file.
- **Refresh.** `node $V do scheduler.refresh` reads the state again.
- **Damaged file.** Stop the process (see Gotchas), cut `$J/jobs.json` in half, `node $V do scheduler.refresh`, `node $V see "定时任务文件读不了"`. The file stays as it was. Put the good file back and refresh: the tasks return without a restart.
- **Wrong times on disk.** Stop the process, give the demo task `"schedule":{"mode":"times","times":["09:00"],"extraTimes":[],"daysOfWeek":["1"]}`, refresh. The row says in red what is wrong, the other tasks go on, and `✎ 编辑` then `保存任务` puts it right (`"daysOfWeek":[1]` in `$J/jobs.json`).
- **Missed one-time task.** Seed a task with `"schedule":{"mode":"once","at":"<an hour ago>"}`. Within 10 s the row says `已错过`, the history has one line for it, and one notice says so: in the window, or in `$WBV_DIR/notices.log` while that is hidden. It does not come again.
- **Nothing can be saved.** `chmod 500 $J`, wait for a task to come due, refresh: a red line above the list says why, nothing runs, and the process keeps its pid. `chmod 700 $J`: within 10 s it is gone and the task runs.
- **Leave the form.** `node $V do scheduler.new`, `node $V type "x"`, `node $V key escape`, `node $V shot sched-leave`. A dialog says `有未保存的修改`. Enter keeps editing.
- **Make a Shell task in the form.** `node $V click "+新建"` (source label is `+ 新建`; macOS OCR drops the space), click the pill `Shell` in the form (the list has badges of that name, so give a point) and wait for `命令直接执行`, click `固定间隔` (the prompt field is on the screen then), click the prompt field, wait a second, `node $V type "echo hi"`, `node $V click "保存任务"`. `$J/jobs.json` has it. Press `多时刻` and `多时段+步长` in turn: the preview changes each time and no red bar says `could not be re-rendered`.
- **Run now and stop.** `node $V click "demo task"`, `node $V click "▶ 立即运行"`, then read `ran.log`. A task with `sleep 120` shows `■ 停止` in the same place; after a click on it the run says `已手动停止`, and no `sleep` is left.
- **Notice in the window.** Run a task that fails with the window in sight: a card at the bottom right has its name and last lines. A click on it opens the panel.
- **Login item.** **Not driven yet**, and only the failure can be checked: `launchctl` is blocked in this harness on purpose. Switched off, only the file in `~/Library/LaunchAgents` goes: the process and its tasks go on until the person logs out.

## Gotchas

- `type --at` can reach the field that had the focus before. Click the field, wait a second, then `type` without `--at`. When other windows cover the test window it counts as hidden, and the panel does not refresh by itself.
- The harness has its own `osascript`: a system notice goes to `$WBV_DIR/notices.log`, not to the person's Notification Center. With the screen locked the window counts as hidden, so every notice goes there and the one in the window does not show.
- The panel waits up to 20 s for the daemon to start (`ensureDaemon`); per-request HTTP timeout is 5 s (`daemon-fetch.js`). Only what reads is asked again after a lost answer: a run, a save or a deletion says `没有收到定时后台的回应` instead.
- The background process starts with the window if a task is switched on or a pull request is watched, and is looked after each minute, also when the panel was never opened (the 0px block `scheduler-service` of the layout). Without a task there is no `daemon.json` until the panel opens.
- With the screen locked the window counts as hidden and the panel does not refresh by itself. Use `do scheduler.refresh`. The tasks still run.
- Commands such as `scheduler.refresh` do something only while the panel is open. `do` says ok either way.
- `verify.mjs restart` does not stop the background process: `daemon.json` keeps the same pid. To test a cold start, stop that pid first, and check that its command line holds `$WBV_DIR`.
- A window that finds the process slow gives it 8 s before sending `SIGTERM` (4 s wait), then `SIGKILL`. One stopped with `kill -STOP` is replaced after about 12 s (16 s worst-case cap).
- A task in a live terminal opens a new one only when its terminal is gone or holds another agent. While `hc get` fails for another reason it tries again (5 times, or up to the time limit for a one-time task) and then says `连不上终端`.
- The process adds folders such as `/opt/homebrew/bin` to its PATH, so an agent CLI without a stub could be the real one. Use Shell tasks, or the stub `claude`.
- A list without tasks but with red text means `jobs.json` can't be read. The text names the file and says how to go on.
