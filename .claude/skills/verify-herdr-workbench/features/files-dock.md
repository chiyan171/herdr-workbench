# Files: the tree and its file operations

A person browses the project's folders, makes, renames, moves and deletes files there, and takes the last step back.

## Sub-features

- `files-browse` shows the tree in the right dock or in the left `wide-files-panel` (`wideDock: true`) beside the `Files` tab.
- `files-enter` makes a folder the top of the tree, and goes back up.
- `files-change` creates, renames, moves, duplicates and deletes.
- `files-undo` takes back the last move, rename or delete.
- `files-docs` lists documents, with favourites.

## How to get to it (user POV)

- `cmd-alt-b` (restoring the last active dock module, defaulting to `files`), or the panel icon at the far top right, opens the dock.
- The header has `Files | Docs | Search` tabs. `↗ 宽屏` (`↗` when `width < 290`) opens the `Files` editor tab and moves the tree into the left `wide-files-panel`, hiding the right dock; `↙ 侧边栏` (`↙` when narrow) moves it back.
- The path bar offers `↑`, `跳转`, and `重置`; folder rows show `进入 ›`.
- Right-click a file or folder for its menu.
- `cmd-z` takes back the last change for five minutes.

## Driving it with verify.mjs

Preconditions: a fresh `up`.

- **Open the dock.** `node $V key cmd-alt-b`, `node $V see README.md`.
- **Go wide.** `mkdir -p $D/sub/deep`, `node $V do tabs-names.open-files-wide`, `node $V see "Click a file"`.
- **Enter a folder.** `node $V do file-explorer.focus`, `node $V key up` four times, `node $V key down`, `node $V shot files-cursor` to see that `sub` is marked, `node $V key cmd-down`, `node $V see deep 10`.
- **Go back up.** `node $V key cmd-up`, `node $V see README.md 10`.
- **Rename, duplicate, delete.** `verify.mjs click <text|x,y> --right` opens the context menu on an unlocked screen (`Rename…`, `Duplicate`, `Move to Trash…`, `进入此目录`, `Find in Folder…`, `复制绝对路径`, `复制相对路径`, `收藏文档`/`取消收藏`). Rename via `--right` was re-driven live (`wbv-a.txt` → `wbv-b.txt`, confirmed on disk) after fixing `verify.mjs` to pass `button: "right"` to `cua-driver` `click`; duplicate and delete remain **Not driven yet** in this pass.
- **Undo.** After the live menu rename above, `node $V do file-explorer.undo` restored `wbv-a.txt` on disk. (`cmd-z` and delete-undo remain **Not driven yet** in this pass.)

## Gotchas

- Delete moves the file to the real Trash on local macOS (Windows uses `~/.herdr-trash`, SSH hosts use soft-trash). Name fixtures `wbv-*`.
- `"Click a file in the Files panel to open it here"` renders in `file-editor`, not `file-explorer`.
- When `width < 290`, the header hides the remote host and root folder names and shortens `↗ 宽屏` / `↙ 侧边栏` to `↗` / `↙`.
- In a window that is not in front (a locked screen), the tree does not look for changes on disk by itself. Ask for it again with `do tabs-names.open-files-wide`.
- `cmd-z` pressed in a terminal also takes back the last rename in Files.
- An undo that is refused because the name is taken again is used up. A second `cmd-z` does nothing.
- The dock and the wide tab keep their favourites apart.
- A folder shows at most 500 entries.
