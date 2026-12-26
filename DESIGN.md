# Herdr Workbench DESIGN.md

Single source of truth for UI layout, tokens, GPUI invariants, and cross-surface visual verification in `git-herdr-workbench`.

`git-herdr-workbench` is a **multi-surface desktop overlay**, not a standalone web app:
1. **Primary surface — Native GPUI mods** (`overlay/mods/*/main.js`, typed against `gpui-kit.d.ts` + `gpui-base`, laid out by `overlay/layouts/herdr-powertools.json`).
2. **Secondary surface — Browser-injected Shadow DOM overlay** (`overlay/mods/browser-annotator/annotator-overlay.js`).
3. **Tertiary surface — Local HTML / DocView previews** (`overlay/mods/docview/`, `overlay/mods/file-editor/html-daemon.mjs`).

> Rules already enforced by `scripts/lint-invariants.mjs` are cited by rule ID (`LINT-*`), never duplicated in `AGENTS.md` (which stays `<= 600 B` per `LINT-DOC-1`).

## 1. Design System Choice

| System | Role in Herdr Workbench | Concrete Rule Adopted |
| :--- | :--- | :--- |
| **Microsoft Fluent 2** | Desktop tool density & `4px` grid | Strict `4px` spacing/height rhythm (aligned with `pane_gaps: off / 4 / 8 / 12`), calm bordered hierarchy, clear focus/active/disabled states |
| **IBM Carbon** | High-density lists & virtualized rows | Compact consistent row heights, monospace tabular metrics, clear keylines across `session-manager`, `git-panel`, `file-explorer`, `agent-usage` |
| **Apple HIG** | Native macOS window chrome & restraint | Titlebar-free layout with `traffic_lights: [12, 16]`, progressive disclosure (details in side panel/popover, not crammed into rows), crisp hierarchy |
| **Google Material Design 3** | Adaptive pane behavior | Adapt by **pane width** (`on_size_change` / compact checks), not assumptions about full-screen width; keep `List-Detail` and `Supporting Pane` resilient when panes shrink |

## 2. GPUI Surface Tokens (`overlay/mods/*/main.js`)

### 2.1 Color — Always Theme-Driven (Zero Hardcoded Palette Hexes)

GPUI mods must read colors from `cx.theme().colors` / `Theme` (`gpui-kit.d.ts`) so both light and dark Herdr themes stay coherent.

- **`gpui-base` `ColorToken` roles:** `background`, `foreground`, `surface`, `surface_foreground`, `primary`, `primary_foreground`, `secondary`, `secondary_foreground`, `muted`, `muted_foreground`, `accent`, `accent_foreground`, `destructive`, `destructive_foreground`, `border`, `input`, `ring`, `selection`.
- **Host theme properties currently used across mods:** `t.foreground`, `t.accent`, `t.dim`, `t.muted`, `t.border`, `t.hover`, `t.selected`, `t.background`, `t.popover`.

Hard color invariants:
- **No raw hex alpha concatenation** (`t.xxx + "22"` or `color + "33"`): enforced by `LINT-GPUI-3`. Use the repo's `tint()` helper with valid concrete hex strings.
- **No tinting `t.selected` or `t.hover`**: enforced by `LINT-GPUI-TINT-SELECTED` (use `t.selected` directly or `tint(t.accent, "16")`).
- **Translucent modal scrims** (`#00000028` / `#00000038`) are the only acceptable neutral hex literals inside GPUI modal backdrops.
- **Never signal state by color alone**: pair status dots with short text labels or distinct icons (`running`, `waiting`, `unread`, `failed`, `suspended`).

### 2.2 Typography (`TypographyTokens`)

Read `TypographyTokens` (`sans`, `mono`, `xs`, `sm`, `md`, `lg`, `xl`, `mono_md`) whenever the host API provides them. When explicit sizes are required inside compact GPUI mods, snap to these **5 steps** (stop adding half-pixel steps like `9.5`, `10.5`, `11.5`, `12.5`):

| Step | Size | Line Height | Weight | Usage |
| :--- | :--- | :--- | :--- | :--- |
| `xs` | `10px` | `14px` | `500` | Micro badges, keyboard hints, compact counters |
| `sm` | `11px` | `15px` | `400–500` | Dense sidebar rows, timestamps, metadata |
| `md` (base) | `12px` | `17px` | `400–500` | Primary list rows, buttons, inputs, diff/panel body |
| `lg` | `13px` | `18px` | `600` | Panel section headers, card titles, dialog headings |
| `xl` | `15px` | `20px` | `600` | Empty-state titles, primary modal headings |

Use `mono` + tabular alignment for branch names, SHAs, token counts, latencies, ports, and line numbers.

### 2.3 Spacing Scale (`SpacingTokens`, `4px` Base)

- Core scale: `0 · 2 (micro) · 4 · 6 (tight icon-label only) · 8 · 12 · 16 · 20 · 24 px`.
- Layout `pane_gaps` choice in `overlay/layouts/herdr-powertools.json`: `"off" | "4" | "8" | "12"` (strictly `4px` multiples).
- Inter-group gap should be `>= 2x` intra-group gap; prefer whitespace and `t.border` hairlines over nested bordered boxes.

### 2.4 Border Radius (`RadiusTokens`)

| Role | Target px | Usage |
| :--- | :--- | :--- |
| `none` | `0px` | Flush split dividers, full-bleed rows |
| `sm` | `4px` | Micro badges, inline tags, code chips, hover highlights |
| `md` | `6px` | Buttons, inputs, list row selections, compact cards |
| `lg` | `8px` | Popovers, menus, dialogs, embedded cards |
| `pane` | `11px` | Outer split pane/panel corners (locked in `herdr-powertools.json`) |
| `full` | `9999px` | Status dots, avatars |

Avoid introducing ad-hoc `3px`, `5px`, `7px`, or `9px` radii in new GPUI components.

### 2.5 Chrome & Pane Layout Metrics (`overlay/layouts/herdr-powertools.json`)

| Region | Default Size | Min / Max | Notes |
| :--- | :--- | :--- | :--- |
| `sidebar` | `268px` | `44 – 480px` | Folds to rail (`44px`) or hides per `sidebar_button` option |
| `sidebar-top` / `tabs` | `46px` | fixed | `window_drag: true` on macOS with `traffic_lights: [12, 16]` |
| `sidebar-footer` | `32px` | fixed | Quiet utility actions |
| `wide-files-panel` | `348px` | `200 – 680px` | File explorer + project search |
| `panel` | `368px` | `280 – 1800px` | Secondary inspector / Git / DocView / Web panel |
| `status-row` | `28px` | fixed | Status strip + `back-and-forward` (`76px`) + `quick-actions` (`34px`) |
| `terminal_padding` | `[6, 18]` | fixed | Vertical `6px`, horizontal `18px` |
| `sheet-left/right-margin` | `8px` | fixed | Outer sheet breathing room |

Control & row heights (snap new controls to `4px` grid):
- Compact badge / icon chip: `16px` or `20px`
- Dense list row / toolbar icon button: `24px` or `28px`
- Standard button / input / tab item: `28px` or `32px`
- Primary modal action / prominent header row: `36px`

### 2.6 Narrow-Pane Adaptation (In Place of Viewport Breakpoints)

Resizable Herdr panes must respond to **their own container width**, not the OS window width:
- Keep root containers `.size_full().min_w(0).min_h(0).overflow_hidden()` so narrow panes clip gracefully instead of overflowing sibling panels.
- Example standard (`overlay/mods/web-viewer/main.js:720`): collapse horizontal padding (`8px -> 6px`) and gap (`6px -> 4px`) when `narrow` is true, and always preserve toolbar height (`TOOLBAR_HEIGHT`).
- Hide secondary metadata/labels first, keep identifying name + status + primary affordance visible; truncate with ellipsis and offer full text via tooltip or detail view.

## 3. Secondary Surface: Browser-Injected Overlay (`annotator-overlay.js`)

Because this overlay injects into arbitrary third-party web pages, strict isolation rules apply:
- **100% Shadow DOM + `adoptedStyleSheets`** (zero inline `style="..."` attrs; CSP/sandbox-proof — `LINT-OVERLAY-1`).
- **Frame & shadow piercing:** maintain `CHILD_FRAME_PICKER` (`LINT-OVERLAY-2`).
- **No native blocking popups:** forbid `window.prompt` / `window.alert` (`LINT-OVERLAY-1`).
- **Deterministic light panel tokens:** crisp `#ffffff` panel, `#f8fafc` cards, `#cbd5e1` / `#e2e8f0` hairlines, `#0f172a` ink, `#64748b` muted copy, `#2563eb` selection/focus highlight, `#ef4444` pin badge; snap new radii to `4 / 6 / 8 / 12px` and keep fonts on the system stack (`-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif`).
- **Idempotent re-injection** and bounded DOM/list growth (`LINT-OVERLAY-1`).

## 4. Tertiary Surface: HTML / DocView Previews

For any standalone HTML generated inside `overlay/mods/docview/` or `overlay/mods/file-editor/`:
- Bright crisp canvas (`#f7f8fa`), white surface cards (`#ffffff`), `1px` border (`#e6e9ef`), single teal accent (`#0f766e`), zero external CDN loads.
- Responsive across narrow side panels (`>= 320px`) and full browser width (`>= 1200px`).
- Align NSPanel/backdrop frames to `panel.backingScaleFactor` rather than integer `.rounded()` (`LINT-OV-1`), and use `computeAlignedBackdropBox()` instead of unaligned `image(...).size_full()` (`LINT-OV-1`).

## 5. Hard GPUI & UI Invariants (Enforced by `scripts/lint-invariants.mjs`)

Do not bypass these; check `scripts/lint-invariants.mjs` for full patterns:
- `LINT-GPUI-1`: `v_virtual_list()` must pass all 5 required arguments.
- `LINT-GPUI-2` / `LINT-GPUI-5`: No nonexistent `.track` on `Scrollbar`; never pair `.overflow_y_scrollbar()` with sibling `Scrollbar.vertical()`.
- `LINT-GPUI-3`: Zero raw hex alpha concatenation on color tokens.
- `LINT-GPUI-4`: No inline event handlers inside `v_virtual_list` renderers.
- `LINT-GPUI-6`: No `InputState.new()` / `TextareaState.new()` inside render paths; scroll containers must use stable constant IDs (prevents tree flicker and scroll jump).
- `LINT-GPUI-TINT-SELECTED`: Never pass `t.selected` or `t.hover` to `tint()`.
- `LINT-OVERLAY-1/2`: CSP-safe `adoptedStyleSheets`, idempotent injection, iframe piercing.
- `LINT-OV-1`: Backing-scale snapping and aligned backdrop geometry.
- `LINT-DOC-1`: Root `AGENTS.md` must stay `<= 600` bytes.

## 6. Current Drift & Migration Ledger (Baseline: `main @ 2a3db26`)

Sampled across `overlay/mods/session-manager/main.js` and `overlay/mods/git-panel/main.js`:

| Category | Current Measured State | Target Standard | Priority |
| :--- | :--- | :--- | :--- |
| `text_size(...)` steps | **9 values**: `9` (7), `9.5` (10), `10` (31), `10.5` (41), `11` (68), `11.5` (29), `12` (33), `12.5` (6), `13` (4) | Converge incrementally to `10 / 11 / 12 / 13 / 15px` | MEDIUM |
| `rounded(...)` values | **7 values**: `3` (5), `4` (32), `5` (20), `6` (41), `7` (7), `8` (8), `9` (6) | Converge to `0 / 4 / 6 / 8 / 11px` | LOW |
| Explicit `h(...)` heights | **14 values** spanning `14` to `36px` (`14, 15, 16, 18, 20, 22, 23, 24, 26, 28, 30, 32, 34, 36`) | Converge new rows/controls to `16 / 20 / 24 / 28 / 32 / 36px` | LOW |

Keep cleanups scoped to the mod you are already editing; never sweep all mods in one unrelated commit.

## 7. Design → Build → Verify Workflow

1. **Read** `DESIGN.md`, `CLAUDE.md`, and `AGENTS.md` before changing any mod, layout, or overlay surface.
2. **Branch & worktree** per `CLAUDE.md` (check `git status`, `git log -3`, `git worktree list`; Mutagen syncs `.git` with remote mac).
3. **Run mandatory local checks** after edits:
   ```bash
   node scripts/lint-invariants.mjs && node scripts/check-privacy.mjs && node --test --test-concurrency=4 tests/*.test.mjs && bash install.sh --skip-tests
   ```
4. **Live GUI + SSH verification** (never run foreground GUI tests on the user's primary local desktop; verify macOS on remote mac and Windows on win test host via SSH from main machine):
   - Reload Herdr and confirm `herdr-app status` returns `errors: []`.
   - Exercise real interactions: reload, trigger, feedback, switch pane/tab and return, narrow/wide resize, light & dark theme readability, zero clipping or flicker.
   - Mark any Windows step not yet executed from remote mac as `待总机验收`.
5. **Finish** in the background via `node scripts/finish-work.mjs <branch...>` (agents do not push).
