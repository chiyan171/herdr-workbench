# Herdr Workbench verification map

How to reach and prove each user-facing feature. Read the matching file before driving.

## Baseline preconditions

- `node $V up` has returned and `node $V doctor` shows no `FAIL`.
- `V`, the seed data and the evidence folder are described in [SKILL.md](../SKILL.md).
- `D=~/.cache/wb-verify/run/home/demo` is the fixture repo.
- Never drive a window that this run did not start.
- UI layout and tokens follow `DESIGN.md`, enforced by `node scripts/check-design-tokens.mjs` (wired into `scripts/lint-invariants.mjs` as `LINT-DESIGN-1`). Check narrow minimum widths where noted: `sidebar` (`44px`), `wide-files-panel` (`200px`), and right `panel` (`280px`).

## Driving conventions

- Start each recipe from a fresh `up` unless it says otherwise. Edited files and stopped agents carry over.
- Steps that begin with `click` need an unlocked screen. If it is locked, report them as not run.
- Panels open in a tab with `ctrl-cmd-<letter>` and in the right dock with `cmd-shift-<letter>`. The two layouts differ, so say which one you drove. These keys are toggles: pressed on the panel that is showing, they close it.
- After `restart` the last tab is showing again, so go straight to `see`.

## Proof and skip reporting

- Name the feature ID and the entry point with every screenshot.
- A step reached with `do` proves the action, not its button. Say so.
- Report a path you could not reach with the command you tried and what was missing.

## Feature entry contract

One H1 and a paragraph, then `Sub-features`, `How to get to it (user POV)`, `Driving it with verify.mjs`, `Gotchas`. A line marked **Not driven yet** was written from the code and the screen and has never been run; remove the mark once it passes.

## Features

- [Open, edit and save a file](edit-file.md)
- [Files dock: tree, undo, enter folder](files-dock.md)
- [Search and replace in the project](project-search.md)
- [Document, Markdown, CSV, image and HTML previews](previews.md)
- [Web viewer and annotator](browser.md)
- [Sessions: running, suspend, close](sessions.md)
- [Agents: queue, profiles, handoff, compact, usage](agents.md)
- [Hopback](hopback.md)
- [Prompt library](prompts.md)
- [Scheduler](scheduler.md)
- [Quick Actions](quick-actions.md)
- [Power Tools Settings](settings.md)
- [Commit from the Git panel](git-commit.md)
- [Git Diff Viewer: find, ignore whitespace](git-diff.md)
- [Turns of an agent: list, diff, take back](turns.md)
- [Pull requests](pull-requests.md)
- [Sidebar, tabs and panes](sidebar.md)
- [SSH machines](ssh.md)

## Known unmapped minor surfaces

Secondary controls noted inline in their nearest feature file rather than split into standalone docs: `agent-usage` glance/charts/heatmaps and `agent-orchestrator.worktree-close` / `worktree-runs` (`agents.md`), `editor-links/link.js` terminal links and `browser-annotator` panel chrome (`browser.md`), global sidebar nav / `pane-names` / `hide-names` / `toast-names` / `back-and-forward` / `menu-names` / `workbench-new-menu` (`sidebar.md`), and `session-manager` batch delete / rename / origin banners (`sessions.md`).
