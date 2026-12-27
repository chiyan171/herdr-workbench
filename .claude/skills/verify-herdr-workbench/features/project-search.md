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
- **From a terminal, or with the dock open.** On a fresh `up`, `node $V key cmd-shift-f`, `node $V see "Type to search"`: it opens in the right dock and takes the keyboard. Again: Files. The command palette opens it too. A probe between the key and the typing takes the keyboard away.
- **Replace all, then undo.** **Not driven yet**: click the replace toggle arrow (`ps-replacing`, tooltip `Replace`), type the replacement in `"Replace"`, click the replace-all icon (`ps-all`, tooltip `Replace all`), confirm `"Replace"`, check `cat $D/lib/x.txt`, then click `"Undo replace"` or run `node $V do project-search.undo`.
- **Filters.** **Not driven yet**: click `Aa`, `ab`, or `.*` (OCR text), and toggle the `...` button (`ps-details`, tooltip `Filter the files searched` — an inline toggle, not a menu) to expand `files to include: src, *.ts, ./docs`, `files to exclude`, and `"Search ignored files too"`.

## Gotchas

- `verify.mjs` symlinks `rg` onto `$WBV_DIR/bin` when `rg` is present on the host's `PATH`. On hosts without `rg`, `PY_FALLBACK` (`project-search/ops.js`) runs instead (Windows local uses `search-files.mjs`). Check `test -L "$WBV_DIR/bin/rg"` before assuming which path ran.
- In `PY_FALLBACK`, files containing `\x00` in the first 8192 bytes (such as UTF-16) are skipped as binary; UTF-8 BOM `\ufeff` is not stripped from line 1, skewing byte offsets on replace against `search.js`.
- `cmd-shift-f` switches the panel back to `Files` (it does not hide the dock itself) and refocuses the editor after 60 ms, so what you type next goes into the file.
- When `width < 290`, the header hides the repo name and shortens `↙ 侧边栏` to `↙`. Clear/mode tooltips are Chinese (e.g. `清空搜索`).
