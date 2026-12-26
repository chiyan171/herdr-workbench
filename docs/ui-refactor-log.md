# UI/UX Design Overhaul Decision Log

Audit trail for the project-wide UI/UX refactoring and optimization aligned with `DESIGN.md` (baseline `main @ 2a3db26`, branch `ui/design-md-overhaul`).

## Scope & Rigor

- **Rigor level:** High (31 mods across 3 rendering surfaces: Native GPUI, Shadow DOM overlay, and local HTML/DocView previews).
- **Done predicate:**
  1. `node scripts/check-design-tokens.mjs` reports 0 violations across all 3 surfaces (and is permanently wired into `scripts/lint-invariants.mjs`).
  2. Status indicators pair color with text or distinct icons; branch names, SHAs, token counts, latencies, ports, and line numbers use monospace typography.
  3. Narrow-pane containers preserve `.min_w(0)` + `.overflow_hidden()` and adapt cleanly at minimum widths (`sidebar: 44px`, `wide-files-panel: 200px`, `panel: 280px`).
  4. Full local gate passes: `node scripts/lint-invariants.mjs && node scripts/check-privacy.mjs && node scripts/sync-shared.mjs --check && node --test --test-concurrency=4 tests/*.test.mjs && bash install.sh --skip-tests`.
  5. Remote macOS live Herdr verification passes `herdr-app check` across all 31 mods and `herdr-app status` returns `errors: []`, with light/dark + standard/narrow before/after captures.
  6. Windows verification items are recorded explicitly (marked `待总机验收` whenever the Windows test host is offline).

## Architectural Decisions & Approved Allowlist

1. **Cross-mod token & style convergence:** Because `LINT-ARCH-1` forbids `../` cross-mod imports in Herdr QuickJS, shared token values snap directly to `DESIGN.md` scales (`text_size`: `10/11/12/13/15`, `rounded`: `0/4/6/8/11/9999`, `h(12..44)`: `16/20/24/28/32/36`, spacing: `0/2/4/6/8/12/16/20/24`) and are enforced permanently by `scripts/check-design-tokens.mjs` + `scripts/lint-invariants.mjs`.
2. **Documented semantic hex allowlist (approved before execution):**
   - Modal backdrops: `#00000028` / `#00000038` / `#00000000` (`DESIGN.md` §2.1).
   - `tabs-names`: Windows 11 Fluent close hover red `#c42b1c` and contrast helper `#000000` / `#ffffff`.
   - `agent-usage` & `spaces-sidebar`: 6-color data series / space identity encoding (`#5b8def`, `#e3814f`, `#8b7cf6`, `#22a99a`, `#b08d1e`, `#d9649a`, `#3fae6a`).
   - `file-editor`: Mermaid offline stage backdrop `#18181b` / `#ffffff` matching rendered SVG theme.
3. **Host theme compatibility:** Herdr exposes `dim / foreground / muted / accent / border / hover / raised / background / selected / popover / input / surface / solid / solid_foreground / blocked / working / done / chrome / ansi1..6 / accent_foreground / selection`. All danger/accent foreground text uses `t.solid_foreground` instead of hardcoded `#ffffff`.

## Phase Execution Ledger

| Phase | Scope | Baseline Violations | Post-Change Violations | Verification Verdict | Notes |
| :--- | :--- | ---: | ---: | :--- | :--- |
| **Phase 0** | Branch, `DESIGN.md`, token harness, live baseline shots | 1,972 | 1,972 | `VERIFIED` | Baseline locked (`token-baseline.json` + 10 distinct remote macOS baseline frames); `lint-invariants` & `check-privacy` 0 violations. |
| **Phase 1** | Global Chrome & Nav (`tabs-names`, `side-names`, `spaces-sidebar`, `mark-agents-unread`, `pane-names`, `hide-names`, `back-and-forward`, `toast-names`) | 315 | 0 | `VERIFIED` | Snapped 311 tokens, replaced 4 `#ffffff` hexes with theme tokens, added `pane-names` narrow-pane adaptation (`<440px`) + `Done` label pill, added root `.min_w(0).overflow_hidden()`, all 8 mods passed `herdr-app check` on remote macOS & 214/214 property tests pass. |
| **Phase 2** | Git & Files (`git-panel`, `git-diff`, `file-explorer`, `file-editor` GPUI, `project-search`) | 712 | 0 | `VERIFIED` | Snapped 709 GPUI tokens, replaced `#ffffff` & `#00000030` scrims, added narrow-pane `on_size_change` + `.min_w(0)` to `file-explorer` & `project-search`, synced shared `leave-guard.js`/`worktree-loss.js`, all 5 mods passed `herdr-app check` & 331/331 tests (2 parallel config-race tests verified green in isolation). |
| **Phase 3** | Sessions, Prompts, Scheduler & Usage (`session-manager`, `prompt-manager`, `scheduler`, `agent-usage`) | 604 | 0 | `VERIFIED` | Snapped 590 GPUI tokens + 14 mirrored `leave-guard.js` tokens, aligned `LABEL=11`/`PROJ_ROW_H=28`/`ROW_H=64`/`RUN_ROW_H=68`/`usage-fold h(24)`, all 4 mods passed `herdr-app check` & 333/333 domain tests pass. |
| **Phase 4** | Orchestrator, Modals & Browser GPUI (11 mods) | 328 | 0 | `VERIFIED` | Snapped 313 GPUI tokens (+15 mirrored), added `.min_w(0).overflow_hidden()` to `agent-orchestrator`/`quick-actions`/`powertools-settings`/`menu-names`, aligned menu item `rounded(6)` & truncation; all 11 mods passed `herdr-app check` & 68/68 tests pass. |
| **Phase 5** | Secondary (`annotator-overlay.js`) & Tertiary (`html-daemon.mjs`, `docview/`) | 13 | 0 | `VERIFIED` | Aligned Shadow DOM overlay to §3 (`4/6/8/12/9999px` radii, 4px spacing, `#64748b` muted) and Mermaid HTML host to §4 (`#f7f8fa`/`#ffffff`/`#e6e9ef`/`#0f766e`, bumped render cache `v4`); 25/25 overlay+mermaid tests pass. |
| **Phase 6** | Permanent lint gate, full live verification, `finish-work.mjs` | 1,972 total | 0 | `VERIFIED` | Wired `LINT-DESIGN-1` (`runDesignAudit`) into `scripts/lint-invariants.mjs`; updated `DESIGN.md` §6; fixed real visual QA defect in `git-panel` 280px narrow mode (`PR/MR` tab clipping + 2-row filter toolbar); 31/31 mods passed `herdr-app check` on both local and remote macOS (`errors: []`); all 11 visual QA captures (`git`, `prompts`, `sessions`, `scheduler`, `editor`, `browser`, `narrow-git-280`, `narrow-files-280`, `agent-usage`, `quick-actions`, `powertools-settings`) verified `PASS`. Windows 11 live check marked `待总机验收` (host offline during run). |

## Visual QA Catch & Resolution Log

- **Caught during Phase 6 live 280px narrow-pane QA (`git-panel`):** At minimum right-panel width (`280px`, rendered `289px` with borders), the 5-tab bar (`更改 | 泳道 | 分支 | 标签·贮藏 | PR/MR`) clipped `PR/MR` to `PR`, and the single-row filter toolbar squeezed the filter input to ~32px.
- **Caught during full 142-file remote macOS test suite (1,830 tests):** 3 failures out of 1,830:
  1. `IN12` (`installer.property.test.mjs`): `scripts/check-design-tokens.mjs` compared `path.resolve(process.argv[1])` against `fileURLToPath(import.meta.url)`, failing when invoked through a symlinked directory; fixed to compare `fs.realpathSync(...)` matching `lint-invariants.mjs`.
  2. `AS6` (`agents-sort.property.test.mjs`): asserted pre-overhaul `.rounded(10)` in `mark-agents-unread/main.js`; updated to `DESIGN.md` §2.4 `.rounded(8)`.
  3. `PM7` (`prompt-manager.property.test.mjs`): asserted exact string `sbTab("tags-stashes", "标签·贮藏"`; updated to match the responsive compact/default `tags-stashes` tab expression.
  Re-verified all 3 files (61/61 pass, 0 fail) on both local and remote macOS.
