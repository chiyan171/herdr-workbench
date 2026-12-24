# Sidebar, tabs and panes

Spaces and folders are on the left, tabs on top, panes in the middle. Closing the last tab of a space puts a new shell in its place, so the space stays.

## Sub-features

- `side-spaces` lists spaces by machine.
- `side-folders` keeps spaces in folders.
- `tab-safe-close` asks before a busy or drafting agent is closed, and keeps the space.
- `tab-new-menu` starts a terminal or an agent.
- `pane-restart` restarts an agent in its own pane.

## How to get to it (user POV)

- `cmd-t` opens a tab, `cmd-w` closes it, `cmd-d` splits, `cmd-shift-w` closes a pane.
- The folder button over the list makes a folder. Right-click a space or a folder for the rest.

## Driving it with verify.mjs

Preconditions:

- Fresh `up`.

- **Last tab.** `node $V type "sleep 500"`, `node $V key enter`, `node $V key cmd-w`. `node $V ls` still has the space, with one new terminal. Pressing `cmd-w` five times fast gives the same.
- **Busy agent.** `node $V do mod.open '{"name":"workbench-new-menu"}'`, wait 1.5 s, `node $V key 1`, wait 2 s, `node $V type "long task"`, `node $V key enter`, at once `node $V key cmd-w`. `node $V see "关闭标签页"`. `node $V key enter` keeps the agent.
- **Draft.** Wait 7 s, `node $V type "draft"`, `node $V key cmd-w`. The question says that text was not sent. `node $V key escape`.
- **New folder.** `node $V do spaces-sidebar.new-folder`, wait 1 s, `node $V type "Folder A"`, `node $V key enter`, `node $V see "Folder A"`. After `node $V restart` it is still there.
- **No space.** Close each space with `node $V do space.close '{"id":"<id>","confirmed":true}'`, `node $V see "No space open"`. `node $V key cmd-t` makes a space.
- **Names.** `node $V do tab.rename '{"id":"<id>","name":"长名字🎉"}'`, `node $V restart`. The name and the tab order are kept.
- **Add a machine.** `node $V do mod.open '{"name":"machine-add-isolated"}'`, wait 2 s, `node $V type "nobody@wbv-no-such-host.invalid"`, `node $V key enter`, `node $V see "cannot reach"`. Nothing is added.
- **Menus, dragging, batch select, the pane's buttons.** **Not driven yet**: they need an unlocked screen.

## Gotchas

- `space.select` takes `{"index": n}` and counts from 1.
- The stub agent works for 6 s, then it is idle and closes with no question.
- Dangerous questions need a click: Enter there means cancel.
- With the screen locked frames are drawn only when asked for. Take a `shot` or two after a key before you judge the result.
- `node $V ls` lists the spaces of every machine.
