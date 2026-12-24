# Scheduler

A person sets up tasks that run a shell command or an agent at set times, and reads what each run did.

## Sub-features

- `sched-list` lists the tasks with their next run and last result.
- `sched-form` makes and edits a task.
- `sched-fire` runs a task when its time comes, or at once with `立即运行`.
- `sched-history` shows the runs of a task.
- `sched-agent-item` keeps the background process after a reboot (macOS login item).

## How to get to it (user POV)

- Click `定时` at the top of the sidebar, or press `ctrl-cmd-t`.
- `+新建` makes a task. A click on a task shows its times, its buttons and its history.

## Driving it with verify.mjs

Preconditions:

- Fresh `up`. In the steps, `J=$WBV_DIR/home/.config/herdr-app/data/scheduler`.
- Write the task file before the window opens. The process behind the panel reads it only when it starts.

- **Seed a task.** `mkdir -p $J`, then write `$J/jobs.json`: `{"v":1,"jobs":[{"id":"job_demo","name":"demo task","agent":"shell","prompt":"date >> ~/ran.log","enabled":true,"schedule":{"mode":"interval","everyMinutes":1,"daysOfWeek":[0,1,2,3,4,5,6]}}]}`.
- **List.** `node $V key ctrl-cmd-t`, `node $V see "demo task"`, `node $V shot sched`.
- **Fire.** Wait 62 s. `cat $WBV_DIR/home/ran.log` has a line for each minute, and `$J/runs/job_demo.jsonl` has a record for each run.
- **Refresh.** `node $V do scheduler.refresh` reads the state again.
- **Damaged file.** Stop the process (see Gotchas), cut `$J/jobs.json` in half, `node $V do scheduler.refresh`, `node $V see "定时任务文件读不了"`. The file stays as it was. Put the good file back and refresh: the tasks return without a restart.
- **Leave the form.** `node $V do scheduler.new`, `node $V type "x"`, `node $V key escape`, `node $V shot sched-leave`. A dialog says `有未保存的修改`. Enter keeps editing.
- **Make a Shell task in the form.** **Not driven yet**: the agent and the kind of schedule are chosen with clicks. `node $V do scheduler.new`, `node $V click "Shell"`, `node $V click "多时刻"`, `node $V type "09:00, 18:00" --at "09:00"`, `node $V click "保存"`.
- **Run now.** **Not driven yet** in the window: `node $V click "demo task"`, `node $V click "立即运行"`, then read `ran.log`.
- **Login item.** **Not driven yet**, and only the failure can be checked: `launchctl` is blocked in this harness on purpose.

## Gotchas

- The background process starts with the window if a task is switched on, and is looked after each minute, also when the panel was never opened (the 0px block `scheduler-service` of the layout). Without a task there is no `daemon.json` until the panel opens.
- With the screen locked the window counts as hidden and the panel does not refresh by itself. Use `do scheduler.refresh`. The tasks still run.
- Commands such as `scheduler.refresh` do something only while the panel is open. `do` says ok either way.
- `verify.mjs restart` does not stop the background process: `daemon.json` keeps the same pid. To test a cold start, stop that pid first, and check that its command line holds `$WBV_DIR`.
- The process adds folders such as `/opt/homebrew/bin` to its PATH, so an agent CLI without a stub could be the real one. Use Shell tasks, or the stub `claude`.
- A list without tasks but with red text means `jobs.json` can't be read. The text names the file and says how to go on.
