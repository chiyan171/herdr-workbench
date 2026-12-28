# Sidebar, tabs and panes

Spaces and folders are on the left, tabs on top, panes in the middle. Closing the last tab of a space puts a new shell in its place, so the space stays.

## Sub-features

- `side-spaces` lists spaces by machine.
- `side-folders` keeps spaces in folders.
- `side-pr` shows the pull request of a space's branch, its checks and whether it is a draft, merged or closed.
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
- **Pull requests.** Set up the stubs of [pull-requests.md](pull-requests.md) before the first space, and accounts with a `proxy`. Make a repository `$H/w/api` with `origin` `https://github.com/acme/api.git` and worktrees on the branches `feat`, `pr-7` and `none`, and in `$W/forge.json`
  `{"repos":{"acme/api":{"7":{"checks":[{"name":"t","id":1,"state":"running"}]},"12":{"head":"feat","draft":true,"checks":[{"name":"t","id":1,"state":"fail"}]}}}}`
  `space.new` for each folder. Within 15 s the rows say `#12 草稿 ✕` and `#7 ●`; the row of `none` is as without this. `$W/forge.log` has one line for all of them: `query acme/api(feat,none,7)`. `"state":"merged"` or `"closed"` with `"shas":["<tip of the branch>"]` says `已合并` or `已关闭`. On GitLab `!` is a pipeline that passed while a job that may fail did not.
  - `"mode":"net"` (or `auth`, `limit`): at the next round, at most 4 minutes later while a check runs, the numbers are gone, without a toast. The names have their room again.
  - A space on the test SSH machine shows its number too. The machine only reads its git; `gh` runs here.
  - A click opens the page in the person's own browser: `open` is replaced, `cx.open_url` is not. So don't click one with the shipped mod. To drive it, change that one call in `$H/.config/herdr-app/mods/spaces-sidebar/space-prs.js` to write the address to a file. The space that is open stays open.
- **No space.** Close each space with `node $V do space.close '{"id":"<id>","confirmed":true}'`, `node $V see "No space open"`. `node $V key cmd-t` makes a space.
- **Names.** `node $V do tab.rename '{"id":"<id>","name":"长名字🎉"}'`, `node $V restart`. The name and the tab order are kept.
- **Add a machine.** `node $V do mod.open '{"name":"machine-add-isolated"}'`, wait 2 s, `node $V type "nobody@wbv-no-such-host.invalid"`, `node $V key enter`, `node $V see "cannot reach"`. The mod surfaces `hc machine add`'s raw error (which emits `cannot reach ...` on DNS failure) or wraps other errors with `Couldn't add <target> here: …`. Nothing is added.
- **Menus, dragging, batch select, the pane's buttons.** **Not driven yet**: they need an unlocked screen.

## Gotchas

- `space.select` takes `{"index": n}` and counts from 1.
- The stub agent works for 6 s, then it is idle and closes with no question.
- Dangerous questions need a click: Enter there means cancel.
- With the screen locked frames are drawn only when asked for. Take a `shot` or two after a key before you judge the result.
- `node $V ls` lists the spaces of every machine.
- `side-names` renders only the `top` fold toggle and `footer` machine-switcher/Settings chrome; `spaces-sidebar` owns the global nav (`会话`, `Prompt`, `定时`), spaces, folders, and batch bar. Dev-server port menus are documented in [browser.md](browser.md) and [ssh.md](ssh.md).
- Narrow-pane cutoffs: `spaces-sidebar` skips `prs.look` and `mark-agents-unread` shrinks below `160px`; `tabs-names` compacts below `145px`; `pane-names` drops `Done`/`Queue`/`Handoff` labels below `440px`.
- Companion chrome mods share this surface: `hide-names` (`cmd-shift-h`), `toast-names`, `back-and-forward` (`cmd-shift-left`/`right`), `menu-names`, and `workbench-new-menu` (incl. `打开网页 / URL…`). Known product quirk: `spaces-sidebar/main.js` `layout-locked` notify payload passes `message:` instead of `body:`.
