# Changelog

All notable changes to **Herdr Workbench** are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Agent 一键上下文压缩 (`Compact`)**: Added a single-owner, state-aware context compaction flow in `agent-orchestrator` (`compact-core.js` + `enqueueItemFront`), exposed as a compact Agent-only icon button in `pane-names` (separated from pane layout buttons by a 1px vertical hairline divider), a right-click preset menu (immediate `/compact`, keep code/verification points, focus remaining todos, or queue-after-turn), an Agents context-menu entry, and global shortcuts (`⌘⌥K` on macOS, `Alt+Shift+C` on Windows, plus command palette). Resolves per-agent commands (`claude`/`antigravity`/`codex`/`pi`/`opencode` `/compact`, `gemini` `/compress`), blocks bare shells and `blocked` approvals, preserves unsent drafts via `hc send` without `--force`, and auto-queues at head when an Agent is `working`. Locked by `AC1–AC5`.
- **远端共享主机专属 Session 隔离与 Agents 静音屏蔽**: Made `herdr-core --session <name>` isolation first-class in `spaces-sidebar` (`machine-isolation-core.js`, synced to `mark-agents-unread`): remote machines show `专属 Session 隔离…` in their right-click menu to switch cleanly to a dedicated isolated remote daemon (or back to shared `default`) while migrating pins, custom groups, and focus state seamlessly. Added persistent per-machine and per-remote-session mute/hide controls (`agents.muted`) filtered before unread/Done detection, scope recency float, grouping, and auto-unfold/scroll focus, with a compact `已屏蔽 N` restore pill shown in the `Agents` heading only when entries are muted. Locked by `MI1–MI6`.
- **Spaces 列出每个 Space 的全部会话（统一 Spaces/Agents 会话生命周期）**: Under each Space, its open agents come first, then its sessions that are not open (dimmed, newest first). Clicking an open one goes to its tab; clicking one that is not open focuses it if live, resumes in-place if it holds an active suspended slot (`suspended.json`, pruning it cleanly), or opens one clean new tab (zero duplicate zombie tabs). Closing a session (`×` in Spaces or idle `×` in Agents, or right-click `关闭会话`) gracefully exits the agent and closes its pane/tab (using a Space-Guard replacement shell tab when closing the last tab of a Space so the Space is never destroyed), asking first when busy, holding an unsent draft, or lacking a recoverable record; low-frequency `退回到 Shell` preserves the shell tab without binding a ghost placeholder, and any external exit (top Tab `×` / `Cmd+W` / `/exit`) automatically stamps `closedAt` so closed sessions rise to the top of their Space's list. Right-clicking any open or closed session also offers `彻底删除会话…` (permanent, irreversible hard-delete of local/SSH session files & CLI SQLite rows after explicit danger confirmation, terminating a live agent and Space-guardedly closing its pane/tab first). The `Spaces` header also provides a batch multi-select mode (plus `⌘/Ctrl+Click` quick select, `Shift+Click` within-group range select, and visible-only group checkboxes on expanded Spaces / `未归类会话`) with a sticky action bar supporting batch start (staggered with target-Space picker for unfiled sessions & soft confirmation above 8), batch close (multi-tab Space-Guard + busy/safe split confirmation), and batch permanent delete (single confirmation + per-machine remote purge). Conflicting `Close pane` was removed from the agent menu. Only sessions the user started are listed: no subagents, scheduled runs, helpers started by another agent, empty or archived sessions. Older sessions with no recorded Space go to the only Space of their project, or straight to a Space outside folders; when several Spaces of a folder share the project, they are listed once in the folder's `未归类会话` group, and resuming one there files it under the chosen Space. Locked by `SL1–SL24`.
- **Files 进入此目录**: Any folder in the Files tree can become its top folder, local and SSH alike: the `进入 ›` pill at the end of the selected folder row, a double-click, the folder's right-click `进入此目录`, or ⌘↓ (Ctrl+↓ elsewhere); ⌘↑ / `↑` go to the parent and `重置` back to the Space's own folder. The path bar (↑ / path / 跳转 / 重置) now also shows locally once the top folder has been changed. Locked by `FE1–FE6`.

### Changed
- **Space-Guarded Safe Close（关闭标签/窗格永不误删 Space）**: Closing tabs, panes, or empty agents via top tab `×`, pane header `×`, tab/pane right-click menus, `Cmd+W` / `Cmd+Shift+W`, or `session-manager` empty-agent cleanup now routes through a single serialized Space-guard queue in `tabs-names` (`tabs-names.safeClose` / `decideSafeClose`). Closing the last non-idle tab/pane spawns a replacement shell tab first (aborting if replacement fails), while closing the sole clean idle shell placeholder keeps it in place with a brief info toast pointing to Space right-click `Close` (`space.close` remains the only explicit Space removal path). Locked by `TT17`.
- **点 Space 折叠展开，点右侧跳转图标切换 Space（三级树形层级）**: Clicking a Space row with sessions now toggles expand/collapse of its session list (empty 0-session Spaces still select directly), while the dedicated right-side jump button (`open.svg`) always switches to that Space without changing fold state. Multi-machine Spaces also render a clear 3-level visual hierarchy (Level 1 semibold Device/Group headers with top divider, left chevron, and count pill; Level 2 indented Spaces with left fold chevron along a continuous 1px machine tree rail; Level 3 session rows along an inner 1px Space rail). Locked by `SL10`, `SL24`.
- **Agents grouped views keep a finished space in place**: `Grouped by space` and `Grouped by space · Priority` now order spaces by when one of their agents last started (working, or blocked asking), most recent first, as Codex / Claude Code / Paseo float the project last worked in. A space no longer drops back down the moment its agents finish or are read; it moves only when another space starts after it. The record persists across restarts (`scopes.started`); spaces never started keep the former urgency order after them. `Priority` and `Active · Priority` are unchanged. Locked by `AR1–AR5`.

### Fixed
- **`Files | Git` missing from the title bar**: the dock now takes its modules from the layout. Herdr's welcome page saves an empty `workspace.panels` just by being looked at, which hid both buttons and made `Cmd+Shift+G` do nothing.
- **Scheduler stuck on its first open**: launching a background service no longer keeps the caller's output pipe open for the service's lifetime (scheduler, browser annotator, native web viewer).
- **Palette entries that were missing or did nothing**: entries for Git, Browser, Sessions and Scheduler are now declared by `tabs-names`, which shows the module before passing the command on.
- **Handoff offered plain shells**: only terminals running an agent can be picked or sent to.
- **RTF preview showed hidden groups as text** (`;;`, generator names).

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
