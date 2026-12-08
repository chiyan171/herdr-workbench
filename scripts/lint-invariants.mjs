#!/usr/bin/env node
// Zero-dependency static invariant lint gate for Herdr Workbench (<150ms).
// Turns recurring runtime/UI/QuickJS/CSP bugs into permanent compile-time rejections.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODS_DIR = path.join(REPO_ROOT, "overlay", "mods");
const violations = [];

const fail = (file, line, rule, msg) => violations.push(`${file}:${line} [${rule}] ${msg}`);
const lineAt = (src, idx) => src.slice(0, idx).split("\n").length;

// Helper: count top-level arguments inside call starting at open-paren index `openIdx`
function countCallArgs(src, openIdx) {
  let depth = 0, commas = 0, inStr = null, esc = false, hasToken = false;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; hasToken = true; continue; }
    if (ch === "(" || ch === "[" || ch === "{") { depth++; if (depth > 1) hasToken = true; continue; }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return hasToken ? commas + 1 : 0;
      continue;
    }
    if (depth === 1 && ch === ",") { commas++; continue; }
    if (depth >= 1 && !/\s/.test(ch)) hasToken = true;
  }
  return -1;
}

const mods = fs.readdirSync(MODS_DIR).filter((d) => fs.statSync(path.join(MODS_DIR, d)).isDirectory()).sort();

for (const mod of mods) {
  const modDir = path.join(MODS_DIR, mod);
  const files = fs.readdirSync(modDir).filter((f) => /\.(m?js)$/.test(f)).sort();
  for (const file of files) {
    const abs = path.join(modDir, file);
    const rel = `overlay/mods/${mod}/${file}`;
    const src = fs.readFileSync(abs, "utf8");
    const isQuickJsMod = file.endsWith(".js") && !(mod === "browser-annotator" && file === "annotator-overlay.js");

    // LINT-QJS-1: Zero setTimeout/setInterval in Herdr QuickJS mods (use cx.timer / cx.sleep)
    if (isQuickJsMod) {
      for (const m of src.matchAll(/\b(setTimeout|setInterval)\s*\(/g)) {
        // Ignore occurrences inside line comments
        const lineStart = src.lastIndexOf("\n", m.index) + 1;
        if (/^\s*\/\//.test(src.slice(lineStart, m.index))) continue;
        fail(rel, lineAt(src, m.index), "LINT-QJS-1", `${m[1]}() is unavailable in Herdr QuickJS (use cx.timer / cx.sleep)`);
      }
    }

    // LINT-JS-1: Operator-precedence trap `(cond ? await a() : await b()).catch(...)`
    for (const m of src.matchAll(/:\s*await\s+[^\n;]+\n?\s*\)\s*\.catch\s*\(/g)) {
      fail(rel, lineAt(src, m.index), "LINT-JS-1", "Ternary await .catch() precedence bug — wrap promise or catch inside try/catch");
    }

    // LINT-ARCH-1: Zero cross-mod `../` imports
    for (const m of src.matchAll(/from\s+["'](\.\.\/[^"']+)["']/g)) {
      fail(rel, lineAt(src, m.index), "LINT-ARCH-1", `Cross-mod relative import "${m[1]}" violates RC1 self-contained mod boundary`);
    }

    // LINT-GPUI-1: v_virtual_list MUST take 5 arguments (id, count, height, keyFn, rangeFn)
    for (const m of src.matchAll(/\bv_virtual_list\s*\(/g)) {
      const openIdx = m.index + m[0].length - 1;
      const argc = countCallArgs(src, openIdx);
      if (argc !== 5) {
        fail(rel, lineAt(src, m.index), "LINT-GPUI-1", `v_virtual_list() requires 5 args (id, count, height, keyFn, rangeFn); got ${argc}`);
      }
    }

    // LINT-GPUI-2: Scrollbar.vertical/horizontal MUST NOT call nonexistent .track_scroll()
    for (const m of src.matchAll(/Scrollbar\.(?:vertical|horizontal)\([^)]*\)\.track_scroll\(/g)) {
      fail(rel, lineAt(src, m.index), "LINT-GPUI-2", "Scrollbar does not have .track_scroll() — use .viewport_from_layout().absolute().inset_0()");
    }

    // LINT-PERF-1: Reject known QuickJS ReDoS nested-quantifier regexes (causes 50ms render interrupted)
    if (isQuickJsMod) {
      if (src.includes("(?:[^()]|\\([^()]*\\))*") || src.includes("`+[^`]*`+")) {
        fail(rel, 1, "LINT-PERF-1", "Nested-quantifier ReDoS regex detected (causes QuickJS 50ms interrupted); use linear O(N) scanner");
      }
    }
  }
}

// LINT-OVERLAY-1: Browser-injected overlay must be CSP/sandbox-proof & non-blocking
const overlayRel = "overlay/mods/browser-annotator/annotator-overlay.js";
const overlaySrc = fs.readFileSync(path.join(REPO_ROOT, overlayRel), "utf8");
if (!overlaySrc.includes("adoptedStyleSheets")) {
  fail(overlayRel, 1, "LINT-OVERLAY-1", "Overlay must use adoptedStyleSheets (inline <style> is blocked by sandbox/strict CSP)");
}
if (!overlaySrc.includes("panelEl.style.display") || overlaySrc.includes("fab-wrap") || overlaySrc.includes('class="bar"')) {
  fail(overlayRel, 1, "LINT-OVERLAY-1", "Overlay must use single-panel explicit style.display without duplicate floating .fab-wrap pill or bottom .bar toolbar");
}
if (!overlaySrc.includes("> VERSION") || !overlaySrc.includes("window !== window.top")) {
  fail(overlayRel, 1, "LINT-OVERLAY-1", "Overlay must enforce anti-downgrade (> VERSION) and top-frame-only (window !== window.top) guards");
}
if (/\bwindow\.(?:prompt|alert)\s*\(/.test(overlaySrc)) {
  fail(overlayRel, 1, "LINT-OVERLAY-1", "Overlay must not call window.prompt/window.alert (blocked in sandboxed Electron pages)");
}
if (/if\s*\(window\.__herdrAnnotatorLoaded\)\s*\{\s*window\.__herdrAnnotatorToggle/.test(overlaySrc)) {
  fail(overlayRel, 1, "LINT-OVERLAY-1", "Overlay re-injection must be idempotent and MUST NOT force-open the drawer");
}
if (!overlaySrc.includes("__herdrAnnotatorMountedVersion") || !overlaySrc.includes("__herdrAnnotatorCleanup") || !overlaySrc.includes('querySelectorAll("#" + HOST_ID)')) {
  fail(overlayRel, 1, "LINT-OVERLAY-1", "Overlay must enforce strict DOM & listener singleton via __herdrAnnotatorMountedVersion, __herdrAnnotatorCleanup, and querySelectorAll cleanup");
}
// LINT-OVERLAY-2: Overlay must pierce Shadow DOM, same-origin iframes & OOPIF/sandboxed iframes + isolate CSS
if (
  !overlaySrc.includes("export const CHILD_FRAME_PICKER_SCRIPT")
  || !overlaySrc.includes("deepElementFromPoint")
  || !overlaySrc.includes("bindSameOriginIframe")
  || !overlaySrc.includes("all: initial !important")
  || !overlaySrc.includes("__herdrChildPick")
) {
  fail(overlayRel, 1, "LINT-OVERLAY-2", "Overlay must export CHILD_FRAME_PICKER_SCRIPT, implement deepElementFromPoint + bindSameOriginIframe, isolate :host CSS, and handle __herdrChildPick");
}

// LINT-ARCH-2: Specific regression guards (pr-view selectedNum, file-explorer dead this.scroll)
const prRel = "overlay/mods/git-panel/pr-view.js";
const prSrc = fs.readFileSync(path.join(REPO_ROOT, prRel), "utf8");
if (/\bselectedNum\b/.test(prSrc)) {
  fail(prRel, 1, "LINT-ARCH-2", "pr-view.js must use composite selectedKey, never selectedNum");
}

const feRel = "overlay/mods/file-explorer/main.js";
const feSrc = fs.readFileSync(path.join(REPO_ROOT, feRel), "utf8");
if (/\bthis\.scroll\b/.test(feSrc)) {
  fail(feRel, 1, "LINT-ARCH-2", "file-explorer/main.js must not reference dead this.scroll (use this.treeScroll)");
}

// LINT-LINKS-1: Every TextView.markdown(...) in file-editor, docview, and git-panel must wire .on_link_click(
for (const mdRel of ["overlay/mods/file-editor/main.js", "overlay/mods/docview/main.js", "overlay/mods/git-panel/pr-view.js"]) {
  const mdSrc = fs.readFileSync(path.join(REPO_ROOT, mdRel), "utf8");
  for (const m of mdSrc.matchAll(/\bTextView\.markdown\s*\(/g)) {
    const windowSlice = mdSrc.slice(m.index, m.index + 260);
    if (!windowSlice.includes(".on_link_click(")) {
      fail(mdRel, lineAt(mdSrc, m.index), "LINT-LINKS-1", "TextView.markdown() must wire .on_link_click() for unified in-Herdr / external-app routing");
    }
  }
}

// LINT-RC2: Byte-identical duplicated helper files across mods
for (const [file, groupMods] of [
  ["app-config.js", ["powertools-settings", "file-explorer", "project-search", "spaces-sidebar"]],
  ["link-router.js", ["docview", "editor-links", "file-editor", "git-panel"]],
  ["tab-tools.js", ["pane-names", "tabs-names"]],
]) {
  const base = fs.readFileSync(path.join(MODS_DIR, groupMods[0], file), "utf8");
  for (let i = 1; i < groupMods.length; i++) {
    const cur = fs.readFileSync(path.join(MODS_DIR, groupMods[i], file), "utf8");
    if (cur !== base) {
      fail(`overlay/mods/${groupMods[i]}/${file}`, 1, "LINT-RC2", `Drifted from overlay/mods/${groupMods[0]}/${file}`);
    }
  }
}

if (violations.length > 0) {
  console.error(`[INVARIANT LINT FAILED] Found ${violations.length} violation(s):`);
  for (const v of violations) console.error("  - " + v);
  process.exit(1);
}
console.log(`[INVARIANT LINT PASS] 0 violations across ${mods.length} mods.`);
