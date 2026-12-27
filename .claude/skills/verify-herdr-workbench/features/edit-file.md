# Open, edit and save a file

A person finds a file by name, edits it in a tab and saves it to disk.

## Sub-features

- `edit-open` opens a file from Go to File.
- `edit-save` writes the change to disk and clears `Unsaved`.
- `edit-format` applies Markdown shortcuts.
- `edit-draft` keeps unsaved text over a restart.
- `edit-split` shows two files side by side.
- `edit-ask` sends the selected lines to an Agent, with path, line numbers, machine and a line of the person's own.
- `edit-conflict` offers a choice when the file changes on disk during an edit.

## How to get to it (user POV)

- Press `cmd-o`, type part of the name, press Enter.
- Click a file in the Files dock (`cmd-alt-b` toggles the right dock back to whichever module was last active, defaulting to `files`, or use the panel icon at the far top right). `cmd-shift-e` opens the editor tab, not the dock. Opening from the dock moves the tree into the left `wide-files-panel` and hides the right dock; when that tree is closed, a `◧` button in the editor strip re-expands it.

## Driving it with verify.mjs

Preconditions:

- `$D/src/app.js` holds one line, `export const answer = 41;`.

- **Find.** `node $V key cmd-o`, then `node $V see "app.js"`. The list shows `app.js src`.
- **Open.** `node $V type app.js`, `node $V key enter`, `node $V see "answer = 41"`. A `Files` tab shows the file.
- **Edit.** `node $V key cmd-down`, `node $V type "// typed by verify"`, `node $V see Unsaved`, `node $V shot edit-before-save`. `cat $D/src/app.js` still has one line.
- **Save.** `node $V key cmd-s`, `node $V gone Unsaved`, `node $V shot edit-after-save`. `cat $D/src/app.js` now has both lines.
- **Saved text survives a restart.** `node $V restart`, then `node $V see "typed by verify"`.
- **Unsaved text over the first restart.** On a fresh `up`, open `app.js`, `node $V key cmd-down`, `node $V type KEPT`, `node $V see Unsaved`, `node $V restart`, `node $V see KEPT`. Without commit `fix(file-editor): keep unsaved text over the first restart` the text is gone, and so are the other open files.
- **Unsaved text over a later restart.** Go on from there: open `app.js` again, `node $V key cmd-down`, `node $V type SECOND`, `node $V see Unsaved`, `node $V restart`, `node $V see SECOND`. This one is kept.
- **Too much unsaved text.** Herdr keeps 8 MiB of it for a `Files` tab. Make nine files of 340,000 Chinese characters and type a line in each: at the eighth or ninth the bar `Too much unsaved text to keep` shows and the status bar says `Unsaved, not kept`. Save any of them and the bar goes.
- **Split.** `node $V key 'cmd-\'`, `node $V shot edit-split`. `cmd-w` closes a side.
- **Format shortcut.** `node $V key cmd-b` in `app.js`, then `node $V text`. Today `**` lands in the JavaScript file. That is a known defect of all the format keys, in every file type; `node $V key cmd-z` takes it back.
- **Selected lines to an Agent.** `node $V agent` first, then go back to the file's tab. Select with `node $V key shift-down`, `node $V do file-editor.ask-agent`, `node $V see "问 Agent"`, `node $V type "why?"`, `node $V key enter`. `node $V hc read <terminal>` shows `[editor] <name> — lines a-b`, `file: <path>:a-b`, the lines and the question; with unsaved text also `unsaved:`. A right click in the text shows `发给 Agent`, which needs an unlocked screen.
- **Open from the dock.** `node $V key cmd-alt-b`, `node $V click "README.md"`, `node $V see "Seed text"`.
- **Changed on disk.** On a fresh `up`, open `app.js`, `node $V key cmd-down`, `node $V type "// my edit"`, then `echo "export const answer = 42;" > $D/src/app.js`. `node $V see "changed on disk" 15` shows a bar with two buttons. `node $V click "Load the file"`. The file's text shows, and `node $V key cmd-z` brings `// my edit` back.
- **Changed on disk, found by a save.** Edit `app.js` without saving, change the file on disk with `echo`, then `node $V key cmd-s`. `node $V see "changed on disk" 8` shows the same bar, and `cat $D/src/app.js` still has the text from disk.

## Gotchas

- A Markdown file opens as a preview, and typing does nothing there. `cmd-shift-v` switches to the source.
- Give `see` a short piece of the line. The recognizer reads `;` as a full-width semicolon.
- `cmd-b` hides the sidebar when the editor does not have the focus.
- In a window that is not in front (a locked screen), the editor does not look at the disk by itself. Only a save finds the change.
- Closing the `Files` tab with unsaved text asks nothing. The text comes back when any file of that space is opened again.
- `cmd-o` skips re-listing for 15 seconds (`LIST_CACHE_STALE_MS`), then shows the cached list while refreshing in the background up to 60 seconds (`LIST_CACHE_TTL_MS`), so a file made just now may briefly be missing.
- The editor action strip mixes English (`Wrap`, `Edit`, `Preview`, `Find`, `Save`) and Chinese (`定位`, `Finder`/`资源管理器`, `绝对路径`, `相对路径`, `外部打开`, `</> 源码`/`🌐 预览`) buttons.
