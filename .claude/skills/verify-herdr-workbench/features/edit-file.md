# Open, edit and save a file

A person finds a file by name, edits it in a tab and saves it to disk.

## Sub-features

- `edit-open` opens a file from Go to File.
- `edit-save` writes the change to disk and clears `Unsaved`.
- `edit-format` applies Markdown shortcuts.
- `edit-conflict` offers a choice when the file changes on disk during an edit.

## How to get to it (user POV)

- Press `cmd-o`, type part of the name, press Enter.
- Click a file in the Files dock (`cmd-alt-b`, or the panel icon at the far top right). `cmd-shift-e` opens the editor tab, not the dock.

## Driving it with verify.mjs

Preconditions:

- `$D/src/app.js` holds one line, `export const answer = 41;`.

- **Find.** `node $V key cmd-o`, then `node $V see "app.js"`. The list shows `app.js src`.
- **Open.** `node $V type app.js`, `node $V key enter`, `node $V see "answer = 41"`. A `Files` tab shows the file.
- **Edit.** `node $V key cmd-down`, `node $V type "// typed by verify"`, `node $V see Unsaved`, `node $V shot edit-before-save`. `cat $D/src/app.js` still has one line.
- **Save.** `node $V key cmd-s`, `node $V gone Unsaved`, `node $V shot edit-after-save`. `cat $D/src/app.js` now has both lines.
- **Survives a restart.** `node $V restart`, then `node $V see "typed by verify"`.
- **Format shortcut.** `node $V key cmd-b` in `app.js`, then `node $V text`. Today `**` lands in the JavaScript file. That is a known defect; `node $V key cmd-z` takes it back.
- **Open from the dock.** `node $V key cmd-alt-b`, `node $V click "README.md"`, `node $V see "Seed text"`.
- **Changed on disk.** On a fresh `up`, open `app.js`, `node $V key cmd-down`, `node $V type "// my edit"`, then `echo "export const answer = 42;" > $D/src/app.js`. `node $V see "changed on disk" 15` shows a bar with two buttons. `node $V click "Load the file"`. The file's text shows, and `node $V key cmd-z` brings `// my edit` back.

## Gotchas

- A Markdown file opens as a preview, and typing does nothing there. `cmd-shift-v` switches to the source.
- Give `see` a short piece of the line. The recognizer reads `;` as a full-width semicolon.
- `cmd-b` hides the sidebar when the editor does not have the focus.
