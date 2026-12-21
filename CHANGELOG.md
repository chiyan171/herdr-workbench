# Changelog

All notable changes to **Herdr Workbench** are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Files 进入此目录**: Any folder in the Files tree can become its top folder, local and SSH alike: the `进入 ›` pill at the end of the selected folder row, a double-click, the folder's right-click `进入此目录`, or ⌘↓ (Ctrl+↓ elsewhere); ⌘↑ / `↑` go to the parent and `重置` back to the Space's own folder. The path bar (↑ / path / 跳转 / 重置) now also shows locally once the top folder has been changed. Locked by `FE1–FE6`.

### Changed
- **Agents grouped views keep a finished space in place**: `Grouped by space` and `Grouped by space · Priority` now order spaces by when one of their agents last started (working, or blocked asking), most recent first, as Codex / Claude Code / Paseo float the project last worked in. A space no longer drops back down the moment its agents finish or are read; it moves only when another space starts after it. The record persists across restarts (`scopes.started`); spaces never started keep the former urgency order after them. `Priority` and `Active · Priority` are unchanged. Locked by `AR1–AR5`.

## [1.1.0] - 2026-12-15

### Added
- **Windows 11 x64 Full Native Support**: Promoted Windows 11 from experimental preview to full first-class parity with macOS:
  - Zero-`sh` native Node helpers for file listing, search, filesystem operations, Chinese/CJK paths, case-only renames, Recycle Bin trash/restore, and local Git/Diff workflows.
  - Native DocView rendering via Poppler + LibreOffice (with Windows OpenCL/Skia disabled for fast cold start and process-tree cleanup) plus built-in OOXML fallback.
  - In-pane Chrome/Edge Headless CDP HTML live preview (`--do-not-de-elevate` safe under elevated terminals) and `[::1]` / `127.0.0.1` dual-loopback daemons.
  - Native Windows PowerShell scheduler execution and Windows `Ctrl+...` / `Alt+...` keybinding auto-mapping in `install.ps1`.
  - Complete Windows Fluent window-caption SVG icons (`win-min/max/restore/close.svg`), active-tab curved feet, and `file-explorer` chevrons locked by `LINT-ASSET-1`.
- **Sidebar Global Navigation (Codex-Style Layout)**: Moved global tools (`会话`, `Prompt`, `定时`) to the top of `spaces-sidebar` with seamless expanded, compact icon, and 44 px rail modes; automatically falls back to top-right when the sidebar is hidden.
- **Illustrated Module Showcase**: Added 10 sanitized real Windows 11 screenshots in `docs/images/` covering every core module in `README.md`.
- **Cross-Platform SSH Hardening**: Added `hc exec --stdin` streaming helpers (`hc-stream.mjs`) preventing 0-byte stdin truncation on Windows/macOS SSH writes, and 4-quadrant target-platform resolution (`resolveTargetPlatform`) for launching env-bearing Agent Profiles across local/SSH Windows & POSIX hosts.
- **Invariant & Regression Guardrails**: Added `LINT-MOD-2` (forbidding overlay mods from colliding with Herdr's 24 built-in mod names), `LINT-ASSET-1`, `WR1–WR20`, `TT15–TT16`, `NM1–NM5`, and `AO8–AO9` behavior-level property tests (460 total tests on macOS).

### Changed
- **Minimal Top-Right Titlebar**: Streamlined top-right controls to workspace-scoped pure icons (`Files`, `Git`) separated from Windows Fluent caption buttons by a vertical hairline divider and Fluent red close hover (`#c42b1c`).
- **Streamlined `+` New Tab Menu (`workbench-new-menu`)**: Renamed overlay `+` menu to avoid colliding with Herdr's built-in `new-menu`, removed duplicate `Launch Profiles` rows in favor of Herdr's native machine-aware `Start an agent` list (`1–9` shortcuts), and removed the fixed `512px` outer popup height lock so the menu hugs content tightly without bottom whitespace.
- **Scrollable Profile Picker in Handoff & Worktree**: Replaced the `.slice(0, 6)` cap with a scrollable full-list picker that pins the active default (`★`) first and surfaces newly created custom profiles immediately without reordering on click.

### Fixed
- Prevented Herdr cold-start/upgrade reconciliation on Windows from silently overwriting the `+` menu mod back to stock built-in `new-menu`.
- Fixed cold-open DocView and File Editor thumbnail loaders dropping repaint notifications (`WR19`).
- Fixed `renderWorktreeCreate` vertical truncation of the `主仓库:` header under compact heights, disabled primary button visibility in light theme, and square white corner bleed on rounded dialogs/popovers.
- Hardened `session-manager` suspend/resume stale-agent handling and `web-viewer` panel visibility self-healing after sleep, unhide, or space switching.

## [1.0.0] - 2026-12-13

### Added
- Initial public release of Herdr Workbench bundling 29 mods and the `herdr-powertools` layout for Herdr Desktop (`Files` + `DocView`, `Sessions`, `Prompt Manager`, `Scheduler`, `Git Panel` + `Diff`, `Browser Annotator`, `Web Viewer`, and `Agent Orchestrator`).
- Non-destructive `install.sh` (macOS/Linux) and `install.ps1` (Windows preview) with atomic generation snapshots, `--rollback`, `--uninstall`, and `doctor` capability checks.
