# Search and replace in the project

A person looks for a word in every file of the project, opens a result, and can replace all of them.

## Sub-features

- `search-find` lists the matches by file, with a count.
- `search-open` opens a result at its line.
- `search-toggle` closes the panel and brings it back with the last query.
- `search-replace` replaces matches on disk and can take that back.
- `search-filter` narrows by file, case, whole word or regex.

## How to get to it (user POV)

- With a `Files` tab in front, press `cmd-shift-f`. Press it again to go back to the tree.
- Click `Search` beside `Files` and `Docs`.
- Run "Search in Project" from the command palette (`cmd-shift-p`).

## Driving it with verify.mjs

Preconditions: a fresh `up`, then `mkdir -p $D/lib && printf 'answer a\nanswer b\n' > $D/lib/x.txt`.

- **Open the Files tab.** `node $V key cmd-o`, `node $V see app.js`, `node $V type app.js`, `node $V key enter`, `node $V see "answer = 41"`.
- **Find.** `node $V key cmd-shift-f`, `node $V see "Type to search"`, `node $V type answer`, `node $V see "3 results in 2 files" 15`, `node $V shot search-results`.
- **Open a result.** `node $V key down` twice with `node $V see "3 results"` after each, then `node $V key enter`. `node $V see "x.txt x"` shows the new tab.
- **Close and reopen.** `node $V key cmd-shift-f`, `node $V gone "3 results"`, `node $V key cmd-shift-f`, `node $V see "3 results" 10`.
- **From a terminal, or with the dock open.** On a fresh `up`, `node $V key cmd-shift-f`, `node $V see "Type to search"`. Known defect: the panel is hidden again at once, so `see` fails. The command palette does the same.
- **Replace all, then undo.** **Not driven yet**: open the replace row with the arrow left of the field, type the new text, click the replace-all button and confirm. Check `cat $D/lib/x.txt`, then undo from the panel.
- **Filters.** **Not driven yet**: the `Aa`, `ab` and `.*` buttons, and the `...` menu.

## Gotchas

- The test window has no `rg` on its PATH, so a Python fallback runs. Results with a real `rg` can differ.
- Known defects of the fallback: it leaves out files with a Chinese name, follows symbolic links out of the project, joins lines when `\s+$` is replaced by nothing, and refuses files with a BOM.
- `cmd-shift-f` is a toggle. Pressed in the editor while the panel shows, it closes the panel, and what you type next goes into the file.
