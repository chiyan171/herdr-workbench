# Files: the tree and its file operations

A person browses the project's folders, makes, renames, moves and deletes files there, and takes the last step back.

## Sub-features

- `files-browse` shows the tree in the right dock or in the wide `Files` tab.
- `files-enter` makes a folder the top of the tree, and goes back up.
- `files-change` creates, renames, moves, duplicates and deletes.
- `files-undo` takes back the last move, rename or delete.
- `files-docs` lists documents, with favourites.

## How to get to it (user POV)

- `cmd-alt-b`, or the panel icon at the far top right, opens the dock.
- The wide-screen button in the dock's header opens the same tree in a tab.
- Right-click a file or folder for its menu.
- `cmd-z` takes back the last change for five minutes.

## Driving it with verify.mjs

Preconditions: a fresh `up`.

- **Open the dock.** `node $V key cmd-alt-b`, `node $V see README.md`.
- **Go wide.** `mkdir -p $D/sub/deep`, `node $V do tabs-names.open-files-wide`, `node $V see "Click a file"`.
- **Enter a folder.** `node $V do file-explorer.focus`, `node $V key up` four times, `node $V key down`, `node $V shot files-cursor` to see that `sub` is marked, `node $V key cmd-down`, `node $V see deep 10`.
- **Go back up.** `node $V key cmd-up`, `node $V see README.md 10`.
- **Rename, duplicate, delete.** **Not driven yet**: these are in the right-click menu, and `verify.mjs` has no right click.
- **Undo.** **Not driven yet** after a menu action. The command is `node $V do file-explorer.undo`. A rename and a delete left as a `file-explorer.request` in shared state, which is how the menu asks, were both taken back.

## Gotchas

- Delete moves the file to the real Trash. Name fixtures `wbv-*`.
- In a window that is not in front (a locked screen), the tree does not look for changes on disk by itself. Ask for it again with `do tabs-names.open-files-wide`.
- `cmd-z` pressed in a terminal also takes back the last rename in Files.
- An undo that is refused because the name is taken again is used up. A second `cmd-z` does nothing.
- The dock and the wide tab keep their favourites apart.
- A folder shows at most 500 entries.
