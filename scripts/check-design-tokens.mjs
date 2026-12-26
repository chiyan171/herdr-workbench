#!/usr/bin/env node
// Design-token & cross-surface UI invariant checker aligned with DESIGN.md.
// Usage:
//   node scripts/check-design-tokens.mjs                # audit all 3 surfaces (exit 1 on violations)
//   node scripts/check-design-tokens.mjs --mod <name>   # audit one or more comma-separated mods
//   node scripts/check-design-tokens.mjs --surface <gpui|overlay|html>
//   node scripts/check-design-tokens.mjs --json         # machine-readable summary
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const VALID_TEXT_SIZES = new Set([10, 11, 12, 13, 15]);
export const VALID_RADII = new Set([0, 4, 6, 8, 11, 9999]);
export const VALID_HEIGHTS = new Set([16, 20, 24, 28, 32, 36]);
export const VALID_SPACING = new Set([0, 2, 4, 6, 8, 12, 16, 20, 24]);

// Explicitly approved semantic/functional hex allowlist (see DESIGN.md & docs/ui-refactor-log.md).
const GLOBAL_SCRIM_HEX = new Set(["#00000028", "#00000038", "#00000000"]);
const MOD_HEX_ALLOWLIST = {
  // Windows 11 Fluent close-button hover red & WCAG contrast-pick fallback
  "tabs-names": new Set(["#c42b1c", "#ffffff", "#000000"]),
  // 6-color data series / space identity encoding (contrast-checked across light & dark)
  "agent-usage": new Set(["#5b8def", "#e3814f", "#8b7cf6", "#22a99a", "#b08d1e", "#d9649a", "#3fae6a"]),
  "spaces-sidebar": new Set(["#22a99a", "#e3814f", "#5b8def", "#8b7cf6", "#3fae6a", "#d9649a"]),
  // Mermaid offline render stage backdrop matching rendered dark/light SVG canvas
  "file-editor": new Set(["#18181b", "#ffffff"]),
};

const SECONDARY_SKIP_GPUI = new Set([
  "overlay/mods/browser-annotator/annotator-overlay.js",
  "overlay/mods/file-editor/html-daemon.mjs",
  "overlay/mods/docview/docview-daemon.mjs",
  "overlay/mods/docview/office-html.js",
]);

function walkJs(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".") || e.name === "vendor") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJs(p, acc);
    else if (/\.(js|mjs)$/.test(e.name)) acc.push(p);
  }
  return acc;
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
}

function lineAt(src, idx) {
  let line = 1;
  for (let i = 0; i < idx; i++) if (src.charCodeAt(i) === 10) line++;
  return line;
}

export function auditGpuiFile(src, rel, modName) {
  const issues = [];
  const clean = stripComments(src);
  const hasGpui = /\.(?:text_size|rounded|rounded_[tblr]+|bg|flex_col|flex_row|h_flex|v_flex)\(/.test(clean);
  if (!hasGpui) return issues;

  for (const m of clean.matchAll(/\.text_size\(\s*([0-9.]+)\s*\)/g)) {
    const v = Number(m[1]);
    if (!VALID_TEXT_SIZES.has(v)) {
      issues.push({ file: rel, line: lineAt(clean, m.index), rule: "DESIGN-TYPE-1", mod: modName, msg: `text_size(${v}) not in {10,11,12,13,15}` });
    }
  }
  for (const m of clean.matchAll(/\.rounded(?:_[tblr]+)?\(\s*([0-9.]+)\s*\)/g)) {
    const v = Number(m[1]);
    if (!VALID_RADII.has(v)) {
      issues.push({ file: rel, line: lineAt(clean, m.index), rule: "DESIGN-RADIUS-1", mod: modName, msg: `rounded(${v}) not in {0,4,6,8,11,9999}` });
    }
  }
  for (const m of clean.matchAll(/\.h\(\s*([0-9.]+)\s*\)/g)) {
    const v = Number(m[1]);
    if (v >= 12 && v <= 44 && !VALID_HEIGHTS.has(v)) {
      issues.push({ file: rel, line: lineAt(clean, m.index), rule: "DESIGN-HEIGHT-1", mod: modName, msg: `h(${v}) not on 4px control grid {16,20,24,28,32,36}` });
    }
  }
  for (const m of clean.matchAll(/\.(gap(?:_[xy])?|p|px|py|pt|pb|pl|pr)\(\s*([0-9.]+)\s*\)/g)) {
    const prop = m[1];
    const v = Number(m[2]);
    if (v <= 32 && !VALID_SPACING.has(v)) {
      issues.push({ file: rel, line: lineAt(clean, m.index), rule: "DESIGN-SPACE-1", mod: modName, msg: `${prop}(${v}) not in {0,2,4,6,8,12,16,20,24}` });
    }
  }
  const allow = MOD_HEX_ALLOWLIST[modName] || new Set();
  for (const m of clean.matchAll(/["'](#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8}))["']/g)) {
    const hex = m[1].toLowerCase();
    if (!GLOBAL_SCRIM_HEX.has(hex) && !allow.has(hex)) {
      issues.push({ file: rel, line: lineAt(clean, m.index), rule: "DESIGN-COLOR-1", mod: modName, msg: `hardcoded hex "${hex}" outside theme tokens/allowlist` });
    }
  }
  return issues;
}

export function auditSecondaryOverlay(repoRoot = REPO_ROOT) {
  const rel = "overlay/mods/browser-annotator/annotator-overlay.js";
  const full = path.join(repoRoot, rel);
  if (!fs.existsSync(full)) return [];
  const src = fs.readFileSync(full, "utf8");
  const issues = [];
  const validCssRadii = new Set(["0", "0px", "4px", "6px", "8px", "12px", "50%", "9999px"]);
  const validCssFont = new Set(["10px", "11px", "12px", "13px", "15px"]);

  for (const m of src.matchAll(/border-radius\s*:\s*([^;}"']+)/g)) {
    const raw = m[1].trim();
    const parts = raw.split(/\s+/);
    if (parts.some((p) => !validCssRadii.has(p))) {
      issues.push({ file: rel, line: lineAt(src, m.index), rule: "DESIGN-OVERLAY-RADIUS", mod: "browser-annotator", msg: `border-radius "${raw}" not in {0,4px,6px,8px,12px,50%,9999px}` });
    }
  }
  for (const m of src.matchAll(/font-size\s*:\s*([0-9.]+px)/g)) {
    if (!validCssFont.has(m[1])) {
      issues.push({ file: rel, line: lineAt(src, m.index), rule: "DESIGN-OVERLAY-TYPE", mod: "browser-annotator", msg: `font-size "${m[1]}" not in {10px,11px,12px,13px,15px}` });
    }
  }
  for (const m of src.matchAll(/#475569\b/gi)) {
    issues.push({ file: rel, line: lineAt(src, m.index), rule: "DESIGN-OVERLAY-COLOR", mod: "browser-annotator", msg: `use DESIGN.md §3 muted token #64748b instead of #475569` });
  }
  return issues;
}

export function auditTertiaryHtml(repoRoot = REPO_ROOT) {
  const rel = "overlay/mods/file-editor/html-daemon.mjs";
  const full = path.join(repoRoot, rel);
  if (!fs.existsSync(full)) return [];
  const src = fs.readFileSync(full, "utf8");
  const issues = [];
  for (const bad of ["#4338ca", "#eef2ff", "#a5b4fc", "#1e1b4b"]) {
    const re = new RegExp(bad, "gi");
    for (const m of src.matchAll(re)) {
      issues.push({ file: rel, line: lineAt(src, m.index), rule: "DESIGN-HTML-COLOR", mod: "file-editor", msg: `purple/indigo accent "${bad}" violates DESIGN.md §4 teal/neutral palette` });
    }
  }
  if (!src.includes("#0f766e")) {
    issues.push({ file: rel, line: 1, rule: "DESIGN-HTML-ACCENT", mod: "file-editor", msg: `missing DESIGN.md §4 teal accent #0f766e in html-daemon.mjs` });
  }
  if (!src.includes("#f7f8fa")) {
    issues.push({ file: rel, line: 1, rule: "DESIGN-HTML-CANVAS", mod: "file-editor", msg: `missing DESIGN.md §4 bright canvas #f7f8fa in html-daemon.mjs` });
  }
  return issues;
}

export function runDesignAudit({ repoRoot = REPO_ROOT, modsFilter = null, surfaceFilter = null } = {}) {
  const issues = [];
  const modsDir = path.join(repoRoot, "overlay/mods");

  if (!surfaceFilter || surfaceFilter === "gpui") {
    for (const f of walkJs(modsDir)) {
      const rel = path.relative(repoRoot, f).split(path.sep).join("/");
      if (SECONDARY_SKIP_GPUI.has(rel)) continue;
      const parts = rel.split("/");
      const modName = parts[2] || "";
      if (modsFilter && !modsFilter.has(modName)) continue;
      const src = fs.readFileSync(f, "utf8");
      issues.push(...auditGpuiFile(src, rel, modName));
    }
  }
  if (!surfaceFilter || surfaceFilter === "overlay") {
    if (!modsFilter || modsFilter.has("browser-annotator")) {
      issues.push(...auditSecondaryOverlay(repoRoot));
    }
  }
  if (!surfaceFilter || surfaceFilter === "html") {
    if (!modsFilter || modsFilter.has("file-editor")) {
      issues.push(...auditTertiaryHtml(repoRoot));
    }
  }
  return issues;
}

const isCli = process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isCli) {
  const args = process.argv.slice(2);
  let modsFilter = null;
  let surfaceFilter = null;
  let jsonOut = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--mod" && args[i + 1]) {
      modsFilter = new Set(args[++i].split(",").map((s) => s.trim()).filter(Boolean));
    } else if (args[i] === "--surface" && args[i + 1]) {
      surfaceFilter = args[++i];
    } else if (args[i] === "--json") {
      jsonOut = true;
    }
  }

  const issues = runDesignAudit({ modsFilter, surfaceFilter });
  const byRule = {};
  const byMod = {};
  for (const it of issues) {
    byRule[it.rule] = (byRule[it.rule] || 0) + 1;
    byMod[it.mod] = (byMod[it.mod] || 0) + 1;
  }

  if (jsonOut) {
    console.log(JSON.stringify({ total: issues.length, byRule, byMod, sample: issues.slice(0, 30) }, null, 2));
    process.exit(issues.length ? 1 : 0);
  }

  if (issues.length === 0) {
    console.log("[DESIGN TOKENS PASS] 0 violations.");
    process.exit(0);
  }

  console.error(`[DESIGN TOKENS FAIL] ${issues.length} violation(s):`);
  console.error("  By rule:", Object.entries(byRule).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(", "));
  console.error("  By mod:", Object.entries(byMod).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(", "));
  for (const it of issues.slice(0, 40)) {
    console.error(`  - ${it.file}:${it.line} [${it.rule}] ${it.msg}`);
  }
  if (issues.length > 40) console.error(`  ... and ${issues.length - 40} more`);
  process.exit(1);
}
