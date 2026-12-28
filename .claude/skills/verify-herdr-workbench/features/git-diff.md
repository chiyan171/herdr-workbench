# Git Diff Viewer

A person reads the changes of one file at a time, looks for text in them, and hides the ones that are only whitespace.

## Sub-features

- `diff-find` finds text in the diff of the file shown, and goes from match to match.
- `diff-space` hides changes in whitespace. No hunk can be staged meanwhile.
- The same pane shows one turn of an agent: see [turns.md](turns.md).
- The same pane shows a pull request with its threads and drafts: see `pr-review` in [pull-requests.md](pull-requests.md).

## How to get to it (user POV)

- Click a changed file in the Git panel.
- `cmd-f` (Windows `ctrl-f`), `查找` in the bar over the diff, or the palette's `Git Diff: Find in File`.
- `I`, `忽略空白` in the same bar, or the palette's `Git Diff: Ignore Whitespace`. Below `640px` diff width, `查找` hides (`忽略空白` stays visible if already active). Below `490px` compact header width, `每轮改动` becomes icon-only, `1/3 Viewed` shortens to `1/3`, Split/Unified merges to one toggle, and prev/next file arrows hide.

## Driving it with verify.mjs

Preconditions:

- A changed file in `$D`. For a diff that is cut, change all lines of a file of 4000.
- The pane without a click: `node $V do tab.new '{"mod":"git-diff","name":"diff","folder":"'$D'"}'`, wait 3 s, `node $V do git-diff.focus`. It opens on the file that was shown last, else says `Click a file in the Git panel`. To choose one before the pane is first opened, write `data/git-diff/store.json` under the test home's `.config/herdr-app`: `{"last": "<JSON of {root, on: null, source: {kind: \"work\"}, path, group: \"unstaged\"}>"}`.

- **Find.** `node $V key cmd-f`, `node $V type needle`. The bar says `1/4 行` and the match is in the middle of the pane. `enter` and `shift-enter` go to the next and the one before. In a cut tracked diff (`MAX_PARSE_BYTES = 2 MB` / 6000 lines) it says `只查了前 6000 行`; untracked files over `950 KiB` slice to 256 KB and say `只查了前 256 KB`.
- **Find from the pane.** `node $V do git-diff.focus`, then `n` and `shift-n`. `s` changes the layout; the matches are counted again, a pair of lines as one.
- **Letters are text in the field.** `cmd-f`, `node $V type sovijwk`: `没有找到`, and the file and the layout stay. `escape` closes the bar and `j` goes to the next file.
- **Ignore whitespace.** `node $V key i` on a file with a changed line and lines that only moved right: only the changed line is marked, and `Stage hunk` is gone. A file with nothing else says `只改了空白，已忽略`.
- **Viewed from the list.** A right-click on a file that is not open marks it (`1/3 Viewed`). Open it: the mark stays. Change its text to as many lines: the mark goes.
- **A conflict.** Make one as in [git-commit.md](git-commit.md): the file is in the list once, with `!`, and not under `STAGED`. The list needs a pane 700 wide.
- **The buttons** `查找`, `忽略空白`, `gd-find-prev` / `gd-find-next` (SVG chevron icons, not literal `‹`/`›`), and `×` do the same. Take points for the icon buttons from a screenshot.

## Gotchas

- The person's own Git settings change nothing here: `git -C $D config diff.suppressBlankEmpty true` leaves empty lines and line numbers as they are.
- With the screen locked, take each screenshot twice and read the second: the first can show the picture before.
- Find looks through the lines shown. `W` shows the whole file, and the lines that did not change with it.
- With Wrap off, a match far to the right is on the line in the middle but can be out of view.
