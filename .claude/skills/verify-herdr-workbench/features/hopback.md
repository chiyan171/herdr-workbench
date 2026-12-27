# Hopback: find and reopen a past session

A pop-up that searches past agent sessions through the `hb` command and reopens one. A second mod, hopback-continue, reopens the newest session of the folder you are in without the pop-up.

## Sub-features

- `hopback-search` lists sessions and filters them while you type.
- `hopback-resume` opens the chosen session, or goes to its tab when it is open already.
- `hopback-edit` pins, renames and hides a session.
- `hopback-continue` reopens the newest session of the focused terminal's folder, or of a folder above it.

## How to get to it (user POV)

- `cmd-shift-r` opens the pop-up. `cmd-shift-.` continues in the current folder.
- In the pop-up: arrows pick, Enter resumes, `ctrl-o` opens the menu that lists the other keys, Esc closes the entire pop-up (Herdr intercepts `Esc`; close `menu`/`fork`/`rename` sub-modes with their toggle key `Ctrl+O`/`Ctrl+F`/`Ctrl+R`/`F2` or by typing in search). Also available: `Ctrl+S` scope (`Everywhere` / `This space`), `Tab`/`Shift+Tab` agent tabs, `Ctrl+Y` copy resume command, `F2` rename alias, `Show hidden sessions`, row `⋯` menu, `1–9` direct pick in Fork/Permission panels, and Codex `--no-daemon`.

## Driving it with verify.mjs

Preconditions:

- Fresh `up`. `D=~/.cache/wb-verify/run`.
- `hb` is not installed by `up`. Put a stub at `$D/bin/hb`, which comes first on the window's `PATH`. It must answer `--version` with 0.2.0 or later, `--json` (including `--all --no-refresh`) with `{"sessions": [...], "meta": {"total": n}}`, `config permission get`, `config permission set <normal|yolo|inherit>`, `pin`, `unpin`, `hide`, `unhide`, `rename` (and `rename --reset`), `fork --json [--dry-run]`, and `. --print` with a folder and a command on two lines. Have it log its arguments.

- **Not installed.** Without the stub: `node $V key cmd-shift-r`, `node $V see "hopback isn't installed"`.
- **Search and resume.** `node $V key cmd-shift-r`, `node $V type "weird"`, wait 1 s, `node $V key enter`. `$D/home/stub-agent.log` shows `start --resume` with that session's id.
- **Open already.** Do the same again. The log gains no new `start`, and the tab of the running session comes to the front.
- **Pin and hide.** `node $V key down`, `node $V key ctrl-t`, `node $V key ctrl-x`. The stub's log shows `pin` and `hide` with the id of the second row.
- **Rename.** `node $V key ctrl-r`, `node $V key cmd-a`, `node $V type "New name"`, `node $V key enter`. The stub's log shows `rename` with the id and the name.
- **Folder gone.** Resume a session whose folder does not exist. No agent starts.
- **Continue.** In a terminal in a subfolder of the project: `node $V key cmd-shift-.`. The newest session of the folder above starts.
- **Fork.** **Not driven yet.** `ctrl-f` lists the forks the session allows; Enter makes one.
- **Permission prompts.** **Not driven yet.** `ctrl-o`, then the last line of the menu.

## Gotchas

- Until the search answers, the old rows stay. Enter then waits and opens the first row of the answer; any other key drops that Enter. `ctrl-r`, `ctrl-o` and the other row keys act on the row that is shown, and the list does not change under an open menu or rename.
- The mod remembers where it found `hb`. `restart` after adding or removing the stub.
- `hb` runs with the test home, but the mod also checks `~/.cargo/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/home/linuxbrew/.linuxbrew/bin`, `~/.local/bin`, `~/.local/share/mise/shims`, `~/.nix-profile/bin`, and `/run/current-system/sw/bin`. Keep the stub in place on a Mac that has the real one.
