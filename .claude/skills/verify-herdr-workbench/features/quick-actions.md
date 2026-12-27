# Quick Actions

A person saves a project command once and runs it from a list, in its own tab or in the background.

## Sub-features

- `qa-list` lists, searches and runs actions.
- `qa-form` makes and edits an action.
- `qa-variables` fills `{folder}`, `{branch}`, `{space}` and others, already quoted.
- `qa-confirm` asks before a risky action, and asks for `{ask:Name}` values.
- `qa-background` runs without a tab, with a time limit, a stop button and kept output.

## How to get to it (user POV)

- Press `alt-q`. `New` makes an action; Enter runs the selected one.

## Driving it with verify.mjs

Preconditions:

- Fresh `up`, with no actions. In the steps, `Q=$WBV_DIR/home/.config/herdr-app/data/quick-actions.json`.

- **Empty list.** `node $V key alt-q`, `node $V see "No actions yet"`.
- **Create.** `node $V do quick-actions.new`, `node $V type "hello"`, `node $V key tab`, `node $V type 'echo HELLO {branch} >> ~/qa.txt'`, `node $V do quick-actions.save`, `node $V see "hello"`. `$Q` holds the action.
- **Run.** `node $V key enter`, wait 2 s, `cat $WBV_DIR/home/qa.txt` says `HELLO main`. A tab named `hello` opened.
- **After a restart.** `node $V restart`, `node $V do quick-actions.run-<id>` with the id from `$Q`. `qa.txt` has a second line.
- **Damaged list.** Cut `$Q` in half, or write the actions as a bare `[…]`. On a cold open: `node $V key alt-q`, `node $V see "can't be read"` (`Your actions can't be read`). When actions are already loaded in memory, the bottom notice toast shows `quick-actions.json can't be used: ...` instead. The file, the reason and the way on are on screen, and a save is refused, so the file stays as it was. Put the good file back afterwards.
- **Background.** Set `"where": "background"` on an action in `$Q` and run it by id. A second run while it works says `This action is already running.` The output is in `data/quick-actions/output/run-<id>.txt`. It goes on through `node $V restart` (a `herdr-core` restart marks it `"lost"`).
- **Confirm and ask.** **Not driven yet** in an unchanged window: it needs an unlocked screen. Set `"confirm": true`, `node $V do quick-actions.run-<id>`, `node $V see "Run hello?"`, `node $V key escape` (nothing ran), then again with `node $V key enter` (it ran).
- **Stop a background action.** **Not driven yet**: the stop button needs a click.

## Gotchas

- With the screen locked the confirm view stays at `Reading the terminal…` and Enter does nothing. The mod waits until the window is visible. This is not a bug.
- Variables come with their quotes: write `cd {repo}`, not `cd "{repo}"`.
- An action in a tab needs a terminal that had the focus. Open one first.
- `do` answers `ok` before the action has run. Wait for the file it writes.
