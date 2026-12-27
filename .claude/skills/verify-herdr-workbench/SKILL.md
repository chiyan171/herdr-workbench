---
name: verify-herdr-workbench
description: Drive the Herdr Workbench mods in a real but throwaway Herdr Desktop window on macOS, and capture proof. Use to reproduce a UI bug, check a mod change in the live app, or take before/after screenshots of Files, Editor, Git, Sessions, Prompts, Scheduler or the sidebar. Never touches the person's own Herdr window, terminals or accounts.
---

# Verify Herdr Workbench

The surface is a desktop window: Herdr Desktop (GPUI, no DOM) running the mods in `overlay/mods`. `verify.mjs` installs this checkout into an empty home, opens a second Herdr window on it, sends real keys and clicks, and reads the screen back with on-device text recognition.

```bash
V=.claude/skills/verify-herdr-workbench/verify.mjs   # run from the repo root
node $V up
node $V key cmd-o && node $V type app.js && node $V key enter
node $V see "answer = 41" && node $V shot opened
node $V down
```

Needs: macOS, Herdr Desktop opened once, Node 22.5+, Xcode command line tools, `cua-driver` with Accessibility and Screen Recording on (`cua-driver permissions status`). Windows is not covered (mark Windows-only items `待总机验收` per `CLAUDE.md`). Per `CLAUDE.md`, run live window verification on `远程机-mac`, not on the operator's workstation when foreground GUI use is disallowed. For an SSH machine, `sshbox.sh up` starts a loopback one with its own home; see [features/ssh.md](features/ssh.md).

## Launch

`node $V up` takes about 10 s, or about 40 s the first time while helpers compile. It is ready when it returns: the installer ran, the window answers with the `herdr-powertools` layout, the welcome is closed, and a space called `demo` is in the sidebar with one shell.

The seed data is a git repo with one commit (`README.md`, `src/app.js`), one past Claude session titled `Explain the seed answer`, the 25 starter prompts, and a stub `claude`.

It refuses to start over an existing run. For two at once, give each its own short path: `WBV_DIR=~/.cache/wb-verify/b node $V up`, with the same variable on every later command.

After editing `overlay/mods`, run `node $V sync`; Herdr reloads the mod. After editing layouts, keys or settings, run `down` and `up`. `node $V restart` reopens the window on the same home, to prove that something was saved.

## Repo gates and landing

Per `AGENTS.md` and `CLAUDE.md`, run `node scripts/lint-invariants.mjs && node scripts/check-privacy.mjs` (which includes `LINT-DESIGN-1`, `LINT-RESTART-LOCK-1`, `LINT-DRAFT-CHECK-1`, `LINT-SSH-TIMEOUT-1`, `LINT-GIT-REMOTE-ERR-1`, and `LINT-SSOT-1`) and the affected targeted test files. For isolated verification, use `node $V up` (it runs `install.sh --skip-tests --target "$APP"` with isolated `HOME`, `HERDR_APP_HOME`, and `HERDR_SKIP_CHECK=1`). Repo-level default `bash install.sh --skip-tests` writes to `${HERDR_APP_HOME:-$HOME/.config/herdr-app}` and may stop running background daemons when `HERDR_SKIP_CHECK!=1`; run it separately only after explicit authorization, and do not mark it passed when skipped. After committing on an isolated branch/worktree, `CLAUDE.md` uses `node scripts/finish-work.mjs <branch...>` (targeted top-level reruns via `planReruns`/`runReruns`, `ID_ENV_VARS` lab isolation tested by `FIN13`, optional `HERDR_FINISH_CONCURRENCY`, no log polling). Do not run `finish-work.mjs` when asked to leave a branch unmerged.

## Doctor

`node $V doctor` is read-only. It checks that the window is ours, that `errors` is `[]`, that the mods match this checkout, and that the core is our own. Run it first whenever something looks off. It exits 1 on a failure.

`warn pointer screen locked` means macOS delivers no clicks. Keys, typing, commands and screenshots still work. Ask the person to unlock the Mac; do not look for another way to click.

## Drive

| Command | Does |
|---|---|
| `key cmd-shift-g` | Presses one key, written as in `overlay/keys.json` |
| `type "text" --at "Commit message"` | Clicks that field (visible text or `x,y`), then types. Takes any language |
| `type "text"` | Types where the focus already is. Plain ASCII only, about 0.6 s a character |
| `click "全暂存"` | Clicks visible text. If it appears more than once the command lists the matches; add `--nth 2`. Also `--right`, `--double`, or a point: `click 1254,257` |
| `see "text" [s]`, `gone "text" [s]` | Waits up to 8 s for text to appear or go. Exits 1 if it does not |
| `text` | Prints everything readable, with positions |
| `do <command> [--arg v]` | Runs a Herdr command (`herdr-app commands` lists them) |
| `agent` | Opens the stub Claude in a new tab, resumed on the seeded session |
| `ls`, `status`, `hc ...` | Tabs and terminals, overlays and errors, the test core |

`click` and `type` report that the input was sent, not that it worked. Follow each one with `see`, or read the file.

Prefer `key`, then `click` on text, then a point read from `text`. Icon buttons have no text: take the point from a screenshot. Use `do` for setup. It skips the button a person would press, so it is not proof that the button works.

A mod's own commands, such as `session-manager.suspend`, exist only while its panel is showing.

## Evidence

`up` prints the evidence folder, `~/.cache/wb-verify/evidence/<time>-<run folder>/`. It holds every `shot`, `log.jsonl` with each step and its result, `app.log`, `install.log`, and `blocked.log` if a mod tried to leave the test home. `down` keeps it.

A proof has:

- a screenshot before the action and one after, not only the end state;
- the side effect read back outside the window: the file on disk, `git -C ~/.cache/wb-verify/run/home/demo log`, `hc read <terminal>`, or `~/.cache/wb-verify/run/home/stub-agent.log`;
- `status` with `errors: []`;
- for a bug fix, the same steps failing before the change and passing after it.

Text recognition misreads small marks (`···`, `×`, full-width punctuation) and sometimes Chinese glyphs or spacing: `恢复` can come back as `懷复`, `全暂存` as `全暫存`, and `+ 新建` / `Agent 指南` without spaces (`+新建` / `Agent指南`). Match a few plain words, and look at the screenshot before calling a miss a bug.

## What is replaced

- `claude` is `stub-agent.c`. It reports idle and working, echoes messages, answers `-p`/`--print` with `feat: message from the stub`, and quits on ctrl+c. `verify.mjs` puts no other agent CLI in `$WBV_DIR/bin`, **but** `git-panel` (`models.js`/`writer.js`/`write.js`) appends system directories (and pinned NVM bin) when probing and running writer CLIs, so selecting any writer other than the stubbed `claude` may invoke a real host CLI and send diffs. It shows how the mods treat an agent, not how Claude Code itself behaves.
- `rg`, `node`, `hc`, `herdr-app`, `pdftoppm`, and `soffice` are symlinked into `$WBV_DIR/bin` when present on the host.
- `stub-forge.mjs` is still used by PR tests (`tests/pr-watch.property.test.mjs`, `tests/space-prs.property.test.mjs`) and list flows in `pull-requests.md`; `land.sh` wires `tests/forge-stub.mjs` for `gh api`/`glab api`, create, merge, and revert.
- `launchctl` is blocked. The scheduler's login agent has one label per user, so its toggle would unload the person's real one.
- `open` is logged and not run, so links do not open the person's browser.
- The clipboard and `/usr/bin/trash` are real and shared. Copy buttons overwrite the person's clipboard; deleting in Files puts the fixture file in their Trash.

## Cleanup

`node $V down` stops the window it started, its core and its mods' background programs, then deletes the test home. Run it after a failed run too. It matches programs by this run's folder and never by name. If anything is still running it says so and keeps the folder.

## Features

Start from [features/README.md](features/README.md). When the app and the map disagree, fix the map with `/maintain-verification-skill`.
