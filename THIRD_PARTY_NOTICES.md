# Third-Party Notices & Attribution

`herdr-workbench` builds on and extends the following open-source projects. All original copyrights and licenses are preserved.

## 1. herdr-powertools (Apache-2.0)
- **Repository**: https://github.com/stefanoginella/herdr-powertools
- **License**: Apache License 2.0
- **Included & Modified Modules**:
  - `overlay/layouts/herdr-powertools.json` (modified: mounted 0px `session-park`, removed `spotify-status` / `options.spotify_mini` / `usage-side`)
  - `overlay/mods/file-explorer` (modified: added Docs 5/5 management view, `doc-index.mjs` off-thread v2 indexer, `docs.js`, SWR caching & `globalThis` caches)
  - `overlay/mods/file-editor` (modified: standalone file tab support, `html-daemon.mjs`, `preview-core.js`, `preview.js`, `markdown-normalize.js`)
  - `overlay/mods/git-panel` (modified: standalone Git tab support, `tree.js` tree/flat view & folder stage/unstage, `naming.js` stash dialog, branch/tag/stash ref management)
  - `overlay/mods/tabs-names` (modified: hidden top-right Editor button, `tab-tools.js` per-space standalone Git tab & `O(P)` pane index)
  - `overlay/mods/go-to-file`, `overlay/mods/editor-links`, `overlay/mods/project-search` (modified: unified `DOCVIEW_EXT` document routing)
  - Unmodified upstream Power Tools modules included for complete one-command installation: `agent-usage`, `back-and-forward`, `git-diff`, `hide-names`, `mark-agents-unread`, `pane-names`, `powertools-settings`, `quick-actions`, `side-names`, `spaces-sidebar`, `toast-names`.

## 2. herdr-hopback (MIT)
- **Repository**: https://github.com/avgvi/herdr-hopback
- **License**: MIT
- **Included Modules**: `overlay/mods/hopback`, `overlay/mods/hopback-continue`

## 3. Embedded MIT Components
- `overlay/mods/back-and-forward/LICENSE`: MIT License, Copyright (c) 2026 PostHog Inc.
- `overlay/mods/file-explorer/icons/LICENSE`: MIT License, Copyright (c) 2025 Material Extensions
- `overlay/mods/quick-actions/LICENSE`: MIT License, Copyright (c) 2026 Douglas Cunha

## 4. Original Modules in This Repository (Apache-2.0)
- `overlay/mods/docview` & `overlay/mods/docview-slots`: Warm-daemon Office/PDF/spreadsheet/image direct-render engine (`docview-daemon.mjs`, `ooxml.mjs`, `engine.js`, `core.js`, `sheetview.js`, `viewer.js`)
- `overlay/mods/session-park`, `overlay/mods/session-manager`, `overlay/mods/scheduler` & `overlay/mods/browser-annotator`: Zero-pixel tab title sync, configurable `Cmd+Q` graceful agent parking (`park.mjs`), `Ctrl+Cmd+R` resume, Orca-style unified multi-CLI Session Manager (`session-index.mjs`), Claude-style single-session Scheduler (`schedule-engine.js`, `scheduler-daemon.mjs`, `sched-cli.mjs`), and live Browser/HTML Element & Screenshot Annotator (`annotator-daemon.mjs`, `annotator-overlay.js`)
- `tests/`: 17 property-based & contract test suites
- `install.sh`, `scripts/sync-from-local.sh`, `scripts/check-privacy.mjs`
