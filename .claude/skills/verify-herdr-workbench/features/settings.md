# Power Tools Settings

A person chooses the apps in the `Open in` menus, how web pages open, the options of Quick Actions and Agent Usage, and whether agents get a guide to Herdr.

## Sub-features

- `settings-apps` turns apps on and off and adds launchers.
- `settings-web` chooses the web engine, the opening rule, the zoom and the outside browser.
- `settings-quick` sets the script folder and the time limit of background actions.
- `settings-usage` turns the collection from dev containers on and off.
- `settings-guide` puts a skill for Claude Code, Codex and OpenCode and two `hc` roles in the person's own folders, and takes them away.

## How to get to it (user POV)

- Use `"Configure external apps…"` at the end of an `Open in` menu in Files, Search or Spaces, or the gear in the Quick Actions dialog.
- The left column has `External Apps`, `网页与 HTML`, `Quick Actions`, `Agent Usage` and `Agent 指南`. `External Apps` includes macOS `"从本机应用添加…"` and `"Restore defaults…"`.

## Driving it with verify.mjs

Preconditions:

- Fresh `up`. In the steps, `H=$WBV_DIR/home/.config/herdr-app`.

- **Open.** `node $V do mod.open '{"name":"powertools-settings"}'`, `node $V see "Open in menus"`, `node $V shot settings`, `node $V key escape`.
- **Damaged app list.** `printf '{"apps":["vscode",' > $H/external-apps.json`, open it again, `node $V see "Invalid JSON"`. The file stays as it was. Remove it afterwards.
- **Other sections.** **Not driven yet** (clicks): `node $V click "网页与 HTML"`, `node $V click "Quick Actions" --nth 1`, `node $V click "Agent Usage"`, with a `shot` after each.
- **Guide for agents.** `HOME=$WBV_DIR/home node $H/mods/powertools-settings/agent-guide.mjs on $H` does what the switch does. Then in a terminal of the window, `hc templates` lists `reviewer` and `implementer`. `off` deletes the files, except those with changes of the person. The HOME matters: without it the files land in your own folders.
- **Guide in the dialog.** Click `Agent指南` in the left column (source label is `Agent 指南`; macOS OCR drops the space — do not rely on pre-`DESIGN.md` fixed coordinates), then the switch: four lines change from `没有` to `已放好`, and the files are under `$WBV_DIR/home`. A second click takes them away. To see it without a click, change the default section `"apps"` to `"guide"` in the window's copy `$H/mods/powertools-settings/main.js`.
- **Helper in the sidebar.** `node $V agent`, send its terminal a prompt, then with `HC_TERMINAL_ID` of that terminal: `hc run --bg --name review --cwd $WBV_DIR/home/demo reviewer "x"`. The helper is under its agent in the sidebar. One started from a plain shell is not listed.
- **Turn an app on.** **Not driven yet** (clicks): use the switch in the `Obsidian` row, then read `$H/external-apps.json`.

## Gotchas

- The `mod.open` CLI command takes only `name`, so a CLI call cannot open a certain section (JS callers can pass `props: { section: "quick" }` via `openOverlay`). It also closes the dialog when it is open.
- The settings are in three places: `external-apps.json`, `data/browser-annotator/web-prefs.json`, and `shared.json` (time limit, script folder, dev containers).
- Which guide files are ours is in `$H/data/agent-guide.json`: a hash of every text we wrote. A file with another text is never changed or deleted.
