# Herdr Workbench DESIGN.md

Judgment guide for UI layout and visual quality across the three rendering surfaces of `git-herdr-workbench`:
1. **Native GPUI mods** (`overlay/mods/*/main.js`, laid out by `overlay/layouts/herdr-powertools.json`).
2. **Browser-injected Shadow DOM overlay** (`overlay/mods/browser-annotator/annotator-overlay.js`).
3. **Local HTML / DocView previews** (`overlay/mods/docview/`, `overlay/mods/file-editor/html-daemon.mjs`).

Mechanical token scales (`text_size`, `rounded`, `h`, spacing, hex allowlist, overlay radii/type, HTML palette) live in `scripts/check-design-tokens.mjs`. Structural GPUI/overlay/backdrop invariants live in `scripts/lint-invariants.mjs`. Layout dimensions live in `overlay/layouts/herdr-powertools.json`. Do not duplicate those numbers here.

## 1. Design System Roles

| System | Role | Concrete Judgment Rule |
| :--- | :--- | :--- |
| **Fluent 2** | Desktop density | Strict `4px` rhythm, calm bordered hierarchy, distinct focus/active/disabled states |
| **Carbon** | High-density lists | Compact consistent rows, monospace tabular metrics for SHAs, counts, latencies, ports, line numbers |
| **Apple HIG** | Native macOS chrome | Titlebar-free layout, progressive disclosure in side panel/popover rather than crammed rows |
| **Material 3** | Adaptive panes | Adapt by pane width (`on_size_change` / compact flags), never full-screen width assumptions |

## 2. Color & State Semantics

- Always read theme roles (`t.foreground`, `t.accent`, `t.dim`, `t.muted`, `t.border`, `t.hover`, `t.selected`, `t.background`, `t.popover`, `t.solid_foreground`) so light and dark themes stay coherent.
- Never signal state by color alone; pair status dots with short text labels or distinct icons (`running`, `waiting`, `unread`, `failed`, `suspended`).
- Use whitespace and `t.border` hairlines before adding nested bordered boxes; keep inter-group gap `>= 2x` intra-group gap.

## 3. Narrow-Pane Adaptation

- Keep root containers `.size_full().min_w(0).min_h(0).overflow_hidden()` so narrow panes clip instead of overflowing siblings.
- Hide secondary metadata/labels first and preserve identifying name, status, and primary affordance with ellipsis truncation.
- Preserve fixed toolbar height across compact and wide modes (reference: `overlay/mods/web-viewer/main.js`).

## 4. Secondary & Tertiary Surface Rationale

- **Shadow DOM overlay (`annotator-overlay.js`):** Injected into arbitrary third-party pages, so isolation is mandatory: Shadow DOM + `adoptedStyleSheets` (no inline `style` attrs), no `window.prompt`/`window.alert`, deterministic light panel tokens, system font stack, idempotent re-injection.
- **HTML / DocView previews:** Bright neutral canvas, single teal accent, zero external CDN loads, responsive from narrow side panels (`>= 320px`) to full browser width (`>= 1200px`).

## 5. Verification

Run the checks in `AGENTS.md` (which invoke `scripts/check-design-tokens.mjs` via `scripts/lint-invariants.mjs`), then follow `CLAUDE.md` for live macOS/Windows verification (reload, trigger, feedback, switch/return, narrow/wide resize, light/dark readability, zero clipping or flicker).
