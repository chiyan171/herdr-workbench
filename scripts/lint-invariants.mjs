#!/usr/bin/env node
// Zero-dependency static invariant lint gate for Herdr Workbench (<150ms).
// Turns recurring runtime/UI/QuickJS/CSP bugs into permanent compile-time rejections.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkSharedMirrors } from "./sync-shared.mjs";
import { runDesignAudit } from "./check-design-tokens.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODS_DIR = path.join(REPO_ROOT, "overlay", "mods");
const violations = [];

const fail = (file, line, rule, msg) => violations.push(`${file}:${line} [${rule}] ${msg}`);
const lineAt = (src, idx) => src.slice(0, idx).split("\n").length;

// Both ratchets are now zeroed out (0 legacy unguarded JSON.parse, 0 timeout-less .mjs subprocess calls).
export const LEGACY_UNGUARDED_JSON_PARSE_RATCHET = Object.freeze({});

export const LEGACY_MJS_SUBPROC_TIMEOUT_RATCHET = Object.freeze({});

// LINT-DOC-2 inputs. Instant-open/stability guards that must never be deleted or renamed away: each ID has to
// stay a lint rule (`"LINT-PERF-1"`) or a test title (`test("DV7 ...`, `"DV4/DV5/DV6 [...]"`).
const idRange = (prefix, from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}`);
export const PROTECTED_INVARIANT_IDS = Object.freeze([
  ...idRange("LINT-PERF-", 1, 5), ...idRange("DV", 1, 11), ...idRange("FW", 18, 21), ...idRange("WV", 1, 12),
]);

// IDs a doc names, ranges spelled out: "LINT-PERF-1..5", "DV1..DV11", "LINT-SSOT-1".
export function citedInvariantIds(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/\b(LINT-[A-Z0-9]+(?:-[A-Z0-9]+)*?-?|[A-Z]{2,3})(\d+)(?:\.\.(?:\1)?(\d+))?\b/g)) {
    if (!m[1].startsWith("LINT-") && !m[3]) continue; // bare "DV7" in prose is too ambiguous; ranges and LINT-* are not
    const lo = Number(m[2]), hi = m[3] ? Number(m[3]) : lo;
    for (let i = lo; i <= Math.min(hi, lo + 200); i++) out.add(`${m[1]}${i}`);
  }
  return [...out];
}

// The IDs with no lint rule or test of that name in `sources` (the lint script and the test files).
export function missingInvariantIds(ids, sources) {
  const all = sources.join("\n");
  return ids.filter((id) => !new RegExp(`["'\`(/]${id.replace(/-/g, "\\-")}(?![0-9])`).test(all));
}

// Zero-dependency JS tokenizer skipping comments, strings, template literals (with ${} nesting), and regex literals.
export function tokenizeJs(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  const tplBraceStack = [];
  let prevTok = null;

  const canStartRegex = () => {
    if (!prevTok) return true;
    if (prevTok.type === "punct") {
      return !["}", ")", "]", "++", "--"].includes(prevTok.value);
    }
    if (prevTok.type === "id") {
      return ["return", "case", "throw", "in", "instanceof", "typeof", "void", "delete", "new", "yield", "await", "of", "else", "do"].includes(prevTok.value);
    }
    return false;
  };

  const scanTemplateChunk = () => {
    const start = i, startLine = line;
    while (i < n) {
      if (src[i] === "\\") { if (src[i + 1] === "\n") line++; i += 2; continue; }
      if (src[i] === "`") { i++; break; }
      if (src[i] === "$" && src[i + 1] === "{") {
        prevTok = { type: "tpl", value: src.slice(start, i), start, end: i, line: startLine };
        tokens.push(prevTok);
        prevTok = { type: "punct", value: "${", start: i, end: i + 2, line };
        tokens.push(prevTok);
        tplBraceStack.push(0);
        i += 2;
        return;
      }
      if (src[i] === "\n") line++;
      i++;
    }
    prevTok = { type: "tpl", value: src.slice(start, i), start, end: i, line: startLine };
    tokens.push(prevTok);
  };

  while (i < n) {
    const ch = src[i];
    if (ch === "\n") { line++; i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }

    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "/" && canStartRegex()) {
      const start = i, startLine = line;
      i++;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        if (c === "\\") { i += 2; continue; }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) { i++; break; }
        else if (c === "\n") break;
        i++;
      }
      while (i < n && /[a-z]/i.test(src[i])) i++;
      prevTok = { type: "regex", value: src.slice(start, i), start, end: i, line: startLine };
      tokens.push(prevTok);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch, start = i, startLine = line;
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === "\\") { if (src[i + 1] === "\n") line++; i += 2; continue; }
        if (src[i] === "\n") line++;
        i++;
      }
      if (i < n) i++;
      prevTok = { type: "str", value: src.slice(start, i), start, end: i, line: startLine };
      tokens.push(prevTok);
      continue;
    }
    if (ch === "`") {
      i++;
      scanTemplateChunk();
      continue;
    }
    if (ch === "{" && tplBraceStack.length > 0) {
      tplBraceStack[tplBraceStack.length - 1]++;
      prevTok = { type: "punct", value: "{", start: i, end: i + 1, line };
      tokens.push(prevTok);
      i++;
      continue;
    }
    if (ch === "}" && tplBraceStack.length > 0) {
      if (tplBraceStack[tplBraceStack.length - 1] === 0) {
        tplBraceStack.pop();
        prevTok = { type: "punct", value: "}", start: i, end: i + 1, line };
        tokens.push(prevTok);
        i++;
        scanTemplateChunk();
        continue;
      }
      tplBraceStack[tplBraceStack.length - 1]--;
      prevTok = { type: "punct", value: "}", start: i, end: i + 1, line };
      tokens.push(prevTok);
      i++;
      continue;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[a-zA-Z0-9_$]/.test(src[i])) i++;
      prevTok = { type: "id", value: src.slice(start, i), start, end: i, line };
      tokens.push(prevTok);
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[0-9a-fA-FxXoObBn._]/.test(src[i])) i++;
      prevTok = { type: "num", value: src.slice(start, i), start, end: i, line };
      tokens.push(prevTok);
      continue;
    }
    const two = src.slice(i, i + 2);
    if (["++", "--", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?."].includes(two)) {
      prevTok = { type: "punct", value: two, start: i, end: i + 2, line };
      tokens.push(prevTok);
      i += 2;
      continue;
    }
    prevTok = { type: "punct", value: ch, start: i, end: i + 1, line };
    tokens.push(prevTok);
    i++;
  }
  return tokens;
}

// LINT-JSON-1: Find unguarded JSON.parse() calls outside try/catch (ignoring JSON.parse(JSON.stringify(...)) deep clones).
export function findUnguardedJsonParse(src) {
  const toks = tokenizeJs(src);
  const braceStack = [];
  const hits = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === "punct" && (t.value === "{" || t.value === "${")) {
      const prev = toks[i - 1];
      const prev2 = toks[i - 2];
      const isTry = t.value === "{" && prev?.type === "id" && prev.value === "try" && !(prev2?.type === "punct" && prev2.value === ".");
      braceStack.push(isTry ? "try" : "other");
    } else if (t.type === "punct" && t.value === "}") {
      braceStack.pop();
    } else if (
      t.type === "id" && t.value === "JSON" &&
      toks[i + 1]?.type === "punct" && toks[i + 1].value === "." &&
      toks[i + 2]?.type === "id" && toks[i + 2].value === "parse" &&
      toks[i + 3]?.type === "punct" && toks[i + 3].value === "("
    ) {
      const isDeepClone =
        toks[i + 4]?.type === "id" && toks[i + 4].value === "JSON" &&
        toks[i + 5]?.type === "punct" && toks[i + 5].value === "." &&
        toks[i + 6]?.type === "id" && toks[i + 6].value === "stringify" &&
        toks[i + 7]?.type === "punct" && toks[i + 7].value === "(";
      if (isDeepClone) continue;
      if (!braceStack.includes("try")) {
        hits.push({ line: t.line });
      }
    }
  }
  return hits;
}

export function checkUnguardedJsonParse(src, rel, ratchet = LEGACY_UNGUARDED_JSON_PARSE_RATCHET) {
  const hits = findUnguardedJsonParse(src);
  const allowed = ratchet[rel] ?? 0;
  if (hits.length <= allowed) return [];
  const excess = allowed > 0 ? hits.slice(allowed) : hits;
  const suffix = allowed > 0 ? ` (ratchet baseline: ${allowed}, found: ${hits.length})` : "";
  return excess.map((h) => ({
    file: rel,
    line: h.line,
    rule: "LINT-JSON-1",
    msg: `Unguarded JSON.parse() outside try/catch${suffix} — wrap in try { JSON.parse(...) } catch { ... } with a safe fallback or error return`,
  }));
}

// Helper: extract top-level call arguments as token slices starting at the "(" token index.
function splitCallArgTokens(toks, openParenIdx) {
  const args = [];
  let cur = [];
  let depth = 0;
  for (let i = openParenIdx; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === "punct" && (t.value === "(" || t.value === "[" || t.value === "{" || t.value === "${")) {
      depth++;
      if (depth > 1) cur.push(t);
      continue;
    }
    if (t.type === "punct" && (t.value === ")" || t.value === "]" || t.value === "}")) {
      depth--;
      if (depth === 0) {
        if (cur.length > 0) args.push(cur);
        return args;
      }
      cur.push(t);
      continue;
    }
    if (depth === 1 && t.type === "punct" && t.value === ",") {
      args.push(cur);
      cur = [];
      continue;
    }
    if (depth >= 1) cur.push(t);
  }
  return args;
}

// Check if an object-literal token slice `{ ... }` has a top-level property key `propName` (either `prop:` or shorthand `prop`).
function objectLiteralHasKey(argToks, propName) {
  if (!argToks || argToks.length < 2 || argToks[0].value !== "{") return false;
  let depth = 0;
  for (let i = 0; i < argToks.length; i++) {
    const t = argToks[i];
    if (t.type === "punct" && (t.value === "{" || t.value === "[" || t.value === "(" || t.value === "${")) {
      depth++;
      continue;
    }
    if (t.type === "punct" && (t.value === "}" || t.value === "]" || t.value === ")")) {
      depth--;
      continue;
    }
    if (depth === 1) {
      const prev = argToks[i - 1];
      const next = argToks[i + 1];
      const atPropStart = prev?.type === "punct" && (prev.value === "{" || prev.value === ",");
      if (!atPropStart) continue;
      if (t.type === "id" && t.value === propName) {
        if (next?.type === "punct" && (next.value === ":" || next.value === "," || next.value === "}")) return true;
      }
      if (t.type === "str" && (t.value === `"${propName}"` || t.value === `'${propName}'`) && next?.type === "punct" && next.value === ":") {
        return true;
      }
    }
  }
  return false;
}

function isFunctionTokenSlice(argToks) {
  if (!argToks || argToks.length === 0) return false;
  if (argToks[0].type === "id" && (argToks[0].value === "function" || argToks[0].value === "async")) return true;
  return argToks.some((t) => t.type === "punct" && t.value === "=>");
}

// LINT-SUBPROC-1 & LINT-SUBPROC-2: Audit child_process calls in .mjs helpers for missing timeout & unsupported { stdin }.
export function checkMjsSubprocessCalls(src, rel, timeoutRatchet = LEGACY_MJS_SUBPROC_TIMEOUT_RATCHET) {
  if (!/from\s+["'](?:node:)?child_process["']/.test(src)) return [];
  const toks = tokenizeJs(src);
  const timeoutRequiredFns = new Set(["execFileSync", "execSync", "spawnSync", "execFile", "exec"]);
  const stdinCheckFns = new Set(["execFileSync", "execSync", "spawnSync", "execFile", "exec", "spawn"]);
  const missingTimeoutHits = [];
  const stdinViolations = [];

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type !== "id" || !stdinCheckFns.has(t.value)) continue;
    const prev = toks[i - 1];
    // Skip property accesses like regex.exec(...) and import/function declarations
    if (prev?.type === "punct" && (prev.value === "." || prev.value === "?.")) continue;
    if (prev?.type === "id" && (prev.value === "function" || prev.value === "import")) continue;
    if (toks[i + 1]?.type !== "punct" || toks[i + 1].value !== "(") continue;

    const fn = t.value;
    const args = splitCallArgTokens(toks, i + 1);

    // Resolve options argument based on child_process signature
    let optsArg = null;
    if (fn === "execSync" || fn === "exec") {
      if (args.length >= 2 && !isFunctionTokenSlice(args[1])) optsArg = args[1];
    } else {
      // execFileSync / spawnSync / execFile / spawn: (file, [args], [options], [cb])
      if (args.length >= 3 && !isFunctionTokenSlice(args[2])) {
        optsArg = args[2];
      } else if (args.length === 2 && args[1]?.[0]?.value === "{") {
        optsArg = args[1];
      }
    }

    // LINT-SUBPROC-2: Reject unsupported { stdin } option in Node child_process calls
    if (optsArg && objectLiteralHasKey(optsArg, "stdin")) {
      stdinViolations.push({
        file: rel,
        line: t.line,
        rule: "LINT-SUBPROC-2",
        msg: `${fn}() does not support { stdin } in Node child_process — use { input: data } for sync calls or { stdio: [...] } / child.stdin.write() for spawn`,
      });
    }

    // LINT-SUBPROC-1: Require explicit timeout option on execFileSync/execSync/spawnSync/execFile/exec
    if (timeoutRequiredFns.has(fn)) {
      const hasTimeout = optsArg
        ? (optsArg[0]?.value === "{" ? objectLiteralHasKey(optsArg, "timeout") : true)
        : false;
      if (!hasTimeout) {
        missingTimeoutHits.push({ line: t.line, fn });
      }
    }
  }

  const out = [...stdinViolations];
  const allowed = timeoutRatchet[rel] ?? 0;
  if (missingTimeoutHits.length > allowed) {
    const excess = allowed > 0 ? missingTimeoutHits.slice(allowed) : missingTimeoutHits;
    const suffix = allowed > 0 ? ` (ratchet baseline: ${allowed}, found: ${missingTimeoutHits.length})` : "";
    for (const h of excess) {
      out.push({
        file: rel,
        line: h.line,
        rule: "LINT-SUBPROC-1",
        msg: `${h.fn}() in .mjs helper is missing a timeout option${suffix} — pass { ..., timeout: 5000 } (ms) in the options object so stuck subprocesses cannot hang`,
      });
    }
  }
  return out;
}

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

const HERDR_BUILTIN_MODS = new Set([
  "agents", "changes", "confirm", "files", "help", "machine-add", "menu", "new-menu",
  "pane", "peek", "picker", "prompt", "sheet-pane", "sheet-side", "sheet-tabs",
  "spaces", "tabs", "terminals-bar", "terminals-pane", "toast", "win98",
  "workspace-chrome", "workspace-status", "worktree",
]);

export function runLint() {
  violations.length = 0;
  const mods = fs.readdirSync(MODS_DIR).filter((d) => fs.statSync(path.join(MODS_DIR, d)).isDirectory()).sort();

for (const mod of mods) {
  if (HERDR_BUILTIN_MODS.has(mod)) {
    fail(`overlay/mods/${mod}`, 1, "LINT-MOD-2", `Mod name "${mod}" collides with a Herdr built-in mod; Herdr startup/upgrade overwrites built-in mods in installed.json`);
  }
  const modDir = path.join(MODS_DIR, mod);
  const modJsonPath = path.join(modDir, "mod.json");
  if (fs.existsSync(modJsonPath)) {
    try {
      const mj = JSON.parse(fs.readFileSync(modJsonPath, "utf8"));
      if (typeof mj?.place !== "string" || !mj.place.trim()) {
        fail(`overlay/mods/${mod}/mod.json`, 1, "LINT-MOD-1", 'mod.json must explicitly declare "place" (e.g. "none") so Herdr Desktop never auto-docks an unintended sidebar column');
      }
    } catch (e) {
      fail(`overlay/mods/${mod}/mod.json`, 1, "LINT-MOD-1", `Invalid mod.json: ${e.message}`);
    }
  }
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

    // LINT-JS-2: Catch undefined `this.<method>()` calls on ALL classes across ALL QuickJS mod `.js` files
    if (isQuickJsMod) {
      const classMatches = [...src.matchAll(/(?:^|\n)(?:export\s+(?:default\s+)?)?class\s+[a-zA-Z_$][a-zA-Z0-9_$]*(?:\s+extends\s+[a-zA-Z_$][a-zA-Z0-9_$]*)?\s*\{/g)];
      for (let ci = 0; ci < classMatches.length; ci++) {
        const clsIdx = classMatches[ci].index;
        const nextClsIdx = ci + 1 < classMatches.length ? classMatches[ci + 1].index : src.length;
        const clsBody = src.slice(clsIdx, nextClsIdx);
        const defs = new Set(["constructor", ...[...clsBody.matchAll(/\n  (?:async\s+)?([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g)].map((m) => m[1])]);
        const props = new Set([...clsBody.matchAll(/\bthis\.([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=/g)].map((m) => m[1]));
        for (const m of clsBody.matchAll(/\bthis\.([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g)) {
          const lineStart = clsBody.lastIndexOf("\n", m.index) + 1;
          if (/^\s*\/\//.test(clsBody.slice(lineStart, m.index))) continue;
          const name = m[1];
          if (!defs.has(name) && !props.has(name)) {
            fail(rel, lineAt(src, clsIdx + m.index), "LINT-JS-2", `Undefined method call this.${name}() on class`);
          }
        }
      }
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

    // LINT-GPUI-5: Never pair .overflow_y_scrollbar() with sibling Scrollbar.vertical(...)
    if (isQuickJsMod) {
      for (const m of src.matchAll(/\.overflow_y_scrollbar\s*\(\s*\)/g)) {
        const after = src.slice(m.index, m.index + 320);
        if (/Scrollbar\.vertical\s*\(/.test(after)) {
          fail(rel, lineAt(src, m.index), "LINT-GPUI-5", "Do not pair .overflow_y_scrollbar() with Scrollbar.vertical(...) (use .overflow_y_scroll())");
        }
      }
    }

    // LINT-GPUI-3: Zero raw hex alpha concatenation (`t.xxx + "22"` or `color + "30"`) across ALL QuickJS mods
    if (isQuickJsMod) {
      for (const m of src.matchAll(/\b(?:t\.[a-zA-Z0-9_]+|color)\s*\+\s*["'][0-9a-fA-F]{2}["']/g)) {
        fail(rel, lineAt(src, m.index), "LINT-GPUI-3", `Raw hex alpha concatenation "${m[0]}" breaks on 8-digit themes; use safe tint(c, aa)`);
      }

      // LINT-GPUI-6: Forbid direct InputState.new()/TextareaState.new() inside render() outside event handlers
      for (const rm of src.matchAll(/\n  render\s*\([^)]*\)\s*\{/g)) {
        const start = rm.index + rm[0].length;
        const nextMethod = src.slice(start).search(/\n  (?:async\s+)?[a-zA-Z_][a-zA-Z0-9_]*\s*\(/);
        const body = nextMethod >= 0 ? src.slice(start, start + nextMethod) : src.slice(start);
        let stripped = "";
        let i = 0;
        while (i < body.length) {
          const rest = body.slice(i);
          const ev = /^\.(?:on_click|on_mouse_down|on_mouse_up|on_key_down|on_change|on_submit|on)\s*\(/.exec(rest);
          if (ev) {
            let depth = 0;
            let j = i + ev[0].length - 1;
            let quote = null;
            while (j < body.length) {
              const ch = body[j];
              if (quote) {
                if (ch === "\\" && j + 1 < body.length) { j += 2; continue; }
                if (ch === quote) quote = null;
              } else if (ch === "'" || ch === '"' || ch === "`") {
                quote = ch;
              } else if (ch === "(") {
                depth++;
              } else if (ch === ")") {
                depth--;
                if (depth === 0) { j++; break; }
              }
              j++;
            }
            stripped += body.slice(i, j).replace(/[^\n]/g, " ");
            i = j;
            continue;
          }
          stripped += body[i];
          i++;
        }
        for (const bad of stripped.matchAll(/\b(?:InputState|TextareaState)\.new\s*\(/g)) {
          fail(rel, lineAt(src, start + bad.index), "LINT-GPUI-6", `${bad[0]}...) cannot run directly inside render() — create in init() or an event handler`);
        }
      }
    }

    // LINT-REMOTE-1: Forbid slow --ignored=matching in remote batch scripts (ignore // comments)
    if (file === "remote-batch.js") {
      const codeNoLineComments = src.replace(/^\s*\/\/.*$/gm, "");
      if (codeNoLineComments.includes("--ignored=matching")) {
        fail(rel, lineAt(src, src.indexOf("--ignored=matching")), "LINT-REMOTE-1", "Remote batch scripts must not use --ignored=matching (causes 50KB/+1.1s remote stalls)");
      }
    }

    // LINT-PERF-1: Reject known QuickJS ReDoS nested-quantifier regexes (causes 50ms render interrupted)
    if (isQuickJsMod) {
      if (src.includes("(?:[^()]|\\([^()]*\\))*") || src.includes("`+[^`]*`+")) {
        fail(rel, 1, "LINT-PERF-1", "Nested-quantifier ReDoS regex detected (causes QuickJS 50ms interrupted); use linear O(N) scanner");
      }
    }

    // LINT-PERF-2: Reject dotall `[\s\S]*?` and lookbehind `(?<` in hot render parsers (forge-core.js, link-target.js & link-scan.js)
    if (rel === "overlay/mods/git-panel/forge-core.js" || file === "link-target.js" || file === "link-scan.js") {
      if (src.includes("[\\s\\S]*?") || /\(\?<[!=]/.test(src)) {
        fail(rel, 1, "LINT-PERF-2", "Dotall/lookbehind regex forbidden in hot render scanner; use strict linear O(N) scan");
      }
    }

    // LINT-JSON-1: Unguarded JSON.parse() outside try/catch (ratcheted for legacy files)
    for (const v of checkUnguardedJsonParse(src, rel)) {
      fail(v.file, v.line, v.rule, v.msg);
    }

    // LINT-SUBPROC-1 & LINT-SUBPROC-2: .mjs child_process calls require timeout and forbid { stdin }
    if (file.endsWith(".mjs")) {
      for (const v of checkMjsSubprocessCalls(src, rel)) {
        fail(v.file, v.line, v.rule, v.msg);
      }
    }

    // LINT-HC-1: Every `hc send` across mods/.mjs must strip HC_TERMINAL_ID, HC_SCOPE, HC_TERMINAL_SOCKET
    // so herdr-core never tags UI/shell commands with `<hc from="tXX">...</hc>` (causes `zsh: parse error`).
    const codeNoComments = src.replace(/^\s*\/\/.*$/gm, "");
    if (isQuickJsMod) {
      for (const m of codeNoComments.matchAll(/\b(?:hc\s*\(\s*\[\s*["']send["']|exec\s*\(\s*["']hc["']\s*,\s*\[\s*["']send["'])/g)) {
        fail(rel, lineAt(src, m.index), "LINT-HC-1", "Direct hc/exec(\"hc\", [\"send\", ...]) inherits Herdr.app's HC_TERMINAL_ID and triggers <hc from=...> wrapping; use env -u HC_TERMINAL_ID -u HC_SCOPE -u HC_TERMINAL_SOCKET");
      }
    } else if (file.endsWith(".mjs") && /\[\s*["']send["']\s*,/.test(codeNoComments)) {
      // The keys are in the file itself, or in the hc-rpc.mjs beside it whose sanitizeHcEnv the file calls.
      const rpc = path.join(path.dirname(abs), "hc-rpc.mjs");
      const viaRpc = /\bsanitizeHcEnv\(/.test(codeNoComments) && /import \{[^}]*\bsanitizeHcEnv\b[^}]*\} from "\.\/hc-rpc\.mjs"/.test(codeNoComments) && fs.existsSync(rpc);
      const stripping = viaRpc ? codeNoComments + (/HC_CALLER_ENV_KEYS = \[[^\]]*\]/.exec(fs.readFileSync(rpc, "utf8"))?.[0] ?? "") : codeNoComments;
      for (const key of ["HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET"]) {
        if (!stripping.includes(key)) {
          fail(rel, 1, "LINT-HC-1", `.mjs helper calling hc send must strip ${key} from child env to prevent <hc from=...> tag injection`);
        }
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

// LINT-LINKS-1: Every TextView.markdown(...) in file-editor and git-panel must wire .on_link_click(
for (const mdRel of ["overlay/mods/file-editor/main.js", "overlay/mods/git-panel/pr-view.js"]) {
  const mdSrc = fs.readFileSync(path.join(REPO_ROOT, mdRel), "utf8");
  for (const m of mdSrc.matchAll(/\bTextView\.markdown\s*\(/g)) {
    const windowSlice = mdSrc.slice(m.index, m.index + 260);
    if (!windowSlice.includes(".on_link_click(")) {
      fail(mdRel, lineAt(mdSrc, m.index), "LINT-LINKS-1", "TextView.markdown() must wire .on_link_click() for unified in-Herdr / external-app routing");
    }
  }
}

// LINT-GIT-1: Git Panel structural invariants (menu schema, lazy tree getters, snap baseCommits, no pill .id())
const gpMainRel = "overlay/mods/git-panel/main.js";
const gpMainSrc = fs.readFileSync(path.join(REPO_ROOT, gpMainRel), "utf8");
if (!gpMainSrc.includes("buildRemoteMenuPayload(") || gpMainSrc.includes('kind: "remote", ...row.item, hasLocal')) {
  fail(gpMainRel, 1, "LINT-GIT-1", "git-panel/main.js must use buildRemoteMenuPayload() for remote branch menu (short + local contract)");
}
if (gpMainSrc.includes("git-graph-branch-")) {
  fail(gpMainRel, 1, "LINT-GIT-1", "git-panel/main.js pill() inside v_virtual_list must not assign .id()");
}
if (!gpMainSrc.includes("forceWork: true")) {
  fail(gpMainRel, 1, "LINT-GIT-1", "git-panel/main.js work() file click must pass { forceWork: true } to show()");
}
if (gpMainSrc.includes("graph.layout(")) {
  fail(gpMainRel, 1, "LINT-JS-3", "git-panel/main.js must call lanes(hits), never undefined graph.layout()");
}
if (!gpMainSrc.includes("resolveWideSelection(") || gpMainSrc.includes('!this.detailClosed && (!this.sel || this.sel.kind === "work")')) {
  fail(gpMainRel, 1, "LINT-GIT-1", "git-panel/main.js wide mode must use resolveWideSelection() and never overwrite { kind: 'work' } back to HEAD");
}
// LINT-GPUI-4: GPUI v_virtual_list renderers forbid inline event handlers (throw during layout -> blank list)
for (const methodName of ["virtualFileRow", "graphRow", "refRow"]) {
  const re = new RegExp(`\\n  ${methodName}\\s*\\([^)]*\\)\\s*\\{`);
  const m = gpMainSrc.match(re);
  if (!m) continue;
  const start = m.index + m[0].length;
  const nextMethod = gpMainSrc.slice(start).search(/\n  [a-zA-Z_][a-zA-Z0-9_]*\s*\(/);
  const body = nextMethod >= 0 ? gpMainSrc.slice(start, start + nextMethod) : gpMainSrc.slice(start);
  const bad = body.match(/\.(on_click|on_mouse_down|on_mouse_up|on_hover|on_key_down|on_scroll_wheel)\s*\(/);
  if (bad) {
    fail(gpMainRel, lineAt(gpMainSrc, start + bad.index), "LINT-GPUI-4", `${methodName}() is called inside v_virtual_list and must not attach ${bad[0]} (GPUI throws in layout pass -> blank list)`);
  }
}
const smMainRel = "overlay/mods/session-manager/main.js";
const smMainSrc = fs.readFileSync(path.join(REPO_ROOT, smMainRel), "utf8");
// LINT-REMOTE-2: Files / Git / Session Manager must strictly follow active Space (no manual device switcher bars)
for (const [fRel, fSrc, barId] of [
  [feRel, feSrc, "fe-dev-bar"],
  [gpMainRel, gpMainSrc, "git-dev-bar"],
  [smMainRel, smMainSrc, "sm-dev-bar"],
]) {
  if (fSrc.includes(`id("${barId}")`)) {
    fail(fRel, lineAt(fSrc, fSrc.indexOf(`id("${barId}")`)), "LINT-REMOTE-2", `${fRel} must strictly follow active Space and not re-introduce manual ${barId}`);
  }
}
for (const methodName of ["sessionRow", "projectRow"]) {
  const m = smMainSrc.match(new RegExp(`\\n  ${methodName}\\s*\\([^)]*\\)\\s*\\{`));
  if (m) {
    const start = m.index + m[0].length;
    const nextMethod = smMainSrc.slice(start).search(/\n  [a-zA-Z_][a-zA-Z0-9_]*\s*\(/);
    const body = nextMethod >= 0 ? smMainSrc.slice(start, start + nextMethod) : smMainSrc.slice(start);
    const bad = body.match(/\.(on_click|on_mouse_down|on_mouse_up|on_hover|on_key_down|on_scroll_wheel)\s*\(/);
    if (bad) {
      fail(smMainRel, lineAt(smMainSrc, start + bad.index), "LINT-GPUI-4", `${methodName}() is called inside v_virtual_list and must not attach ${bad[0]}`);
    }
  }
}
// LINT-GPUI-6: Scroll containers must use stable constant IDs (dynamic ID causes GPUI subtree teardown flash)
if (smMainSrc.includes("sm-d-scroll-${") || !smMainSrc.includes('id("sm-d-scroll")')) {
  fail(smMainRel, 1, "LINT-GPUI-6", 'session-manager/main.js detail scroll container must use constant id("sm-d-scroll"), never dynamic per-item ID');
}
if (prSrc.includes("fg-det-${this.provider}-${this.subTab}")) {
  fail(prRel, 1, "LINT-GPUI-6", "git-panel/pr-view.js detail scroll container must use constant fg-det-${this.provider}, never dynamic subTab ID");
}
const feEditRel = "overlay/mods/file-editor/main.js";
const feEditSrc = fs.readFileSync(path.join(REPO_ROOT, feEditRel), "utf8");
if (
  feEditSrc.includes("fe-view-${d.n}")
  || feEditSrc.includes("fe-media-frame-${d.n}")
  || feEditSrc.includes("fe-source-links-${d.n}")
  || feEditSrc.includes("fe-status-${n}")
  || feEditSrc.includes("fe-dv-md-wrap-${pfx}")
  || feEditSrc.includes("fe-dv-sh-tabs-${pfx}")
) {
  fail(feEditRel, 1, "LINT-GPUI-6", "file-editor/main.js preview/media/source-links/status/docview scroll containers must use constant per-side IDs, never dynamic d.n");
}
const psSetRel = "overlay/mods/powertools-settings/main.js";
const psSetSrc = fs.readFileSync(path.join(REPO_ROOT, psSetRel), "utf8");
if (psSetSrc.includes('"body-" + this.section')) {
  fail(psSetRel, 1, "LINT-GPUI-6", 'powertools-settings/main.js body scroll container must use constant id("settings-body")');
}

// LINT-GPUI-7: Floating overlays over v_virtual_list must carry stop_propagation + click-through guard
if (!smMainSrc.includes("overlayClickGuardUntil") || !smMainSrc.includes("guardOverlay(cx)")) {
  fail(smMainRel, 1, "LINT-GPUI-7", "session-manager/main.js floating overlays (#sm-row-dock/#sm-undo-toast) must guard against GPUI click-through");
}

// LINT-PM: prompt-manager GPUI invariants (virtual list no inline handlers, constant detail scroll ID, overlay click-through guard)
const pmMainRel = "overlay/mods/prompt-manager/main.js";
const pmMainSrc = fs.readFileSync(path.join(REPO_ROOT, pmMainRel), "utf8");
for (const methodName of ["promptRow", "categoryRow"]) {
  const m = pmMainSrc.match(new RegExp(`\\n  ${methodName}\\s*\\([^)]*\\)\\s*\\{`));
  if (m) {
    const start = m.index + m[0].length;
    const nextMethod = pmMainSrc.slice(start).search(/\n  [a-zA-Z_][a-zA-Z0-9_]*\s*\(/);
    const body = nextMethod >= 0 ? pmMainSrc.slice(start, start + nextMethod) : pmMainSrc.slice(start);
    const bad = body.match(/\.(on_click|on_mouse_down|on_mouse_up|on_hover|on_key_down|on_scroll_wheel)\s*\(/);
    if (bad) {
      fail(pmMainRel, lineAt(pmMainSrc, start + bad.index), "LINT-GPUI-4", `${methodName}() is called inside v_virtual_list and must not attach ${bad[0]}`);
    }
  }
}
if (!pmMainSrc.includes('id("pm-d-scroll")') || pmMainSrc.includes("pm-d-scroll-${")) {
  fail(pmMainRel, 1, "LINT-GPUI-6", 'prompt-manager/main.js detail scroll container must use constant id("pm-d-scroll")');
}
if (!pmMainSrc.includes("overlayClickGuardUntil") || !pmMainSrc.includes("guardOverlay(cx)")) {
  fail(pmMainRel, 1, "LINT-GPUI-7", "prompt-manager/main.js floating overlays must guard against GPUI click-through");
}

const schedMainRel = "overlay/mods/scheduler/main.js";
const schedMainSrc = fs.readFileSync(path.join(REPO_ROOT, schedMainRel), "utf8");
for (const methodName of ["jobCard"]) {
  const m = schedMainSrc.match(new RegExp(`\\n  ${methodName}\\s*\\([^)]*\\)\\s*\\{`));
  if (m) {
    const start = m.index + m[0].length;
    const nextMethod = schedMainSrc.slice(start).search(/\n  [a-zA-Z_][a-zA-Z0-9_]*\s*\(/);
    const body = nextMethod >= 0 ? schedMainSrc.slice(start, start + nextMethod) : schedMainSrc.slice(start);
    const bad = body.match(/\.(on_click|on_mouse_down|on_mouse_up|on_hover|on_key_down|on_scroll_wheel)\s*\(/);
    if (bad) {
      fail(schedMainRel, lineAt(schedMainSrc, start + bad.index), "LINT-GPUI-4", `${methodName}() is called inside v_virtual_list and must not attach ${bad[0]}`);
    }
  }
}

// LINT-PARK-1: Daemons/workers must NEVER prepend EXTRA_PATH ahead of process.env.PATH (breaks test/user PATH isolation)
for (const daemonRel of ["overlay/mods/session-manager/session-suspend.mjs", "overlay/mods/scheduler/scheduler-daemon.mjs"]) {
  const daemonSrc = fs.readFileSync(path.join(REPO_ROOT, daemonRel), "utf8");
  if (daemonSrc.includes("[...EXTRA_PATH, process.env.PATH")) {
    fail(daemonRel, 1, "LINT-PARK-1", `${daemonRel} must append EXTRA_PATH after process.env.PATH, never prepend`);
  }
}

// LINT-RETIRED-1: Retired session-park must not be resurrected in mods, keys.json, or layout (Cmd+Q stays native app.quit)
if (fs.existsSync(path.join(REPO_ROOT, "overlay/mods/session-park"))) {
  fail("overlay/mods/session-park", 1, "LINT-RETIRED-1", "Retired session-park mod must stay deleted (replaced by session-manager Suspend/Resume)");
}
try {
  const keysJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "overlay/keys.json"), "utf8"));
  if (keysJson?.global?.["cmd-q"] !== "app.quit") {
    fail("overlay/keys.json", 1, "LINT-RETIRED-1", 'overlay/keys.json global["cmd-q"] must stay native "app.quit"');
  }
  for (const [scope, map] of Object.entries(keysJson || {})) {
    if (!map || typeof map !== "object") continue;
    for (const [combo, cmd] of Object.entries(map)) {
      if (typeof cmd === "string" && cmd.startsWith("session-park.")) {
        fail("overlay/keys.json", 1, "LINT-RETIRED-1", `Stale retired keybinding ${scope}.${combo} -> ${cmd}`);
      }
    }
  }
} catch (e) {
  fail("overlay/keys.json", 1, "LINT-RETIRED-1", `Invalid overlay/keys.json: ${e.message}`);
}
const layoutRaw = fs.readFileSync(path.join(REPO_ROOT, "overlay/layouts/herdr-powertools.json"), "utf8");
if (layoutRaw.includes('"session-park"')) {
  fail("overlay/layouts/herdr-powertools.json", 1, "LINT-RETIRED-1", "Retired session-park must not be mounted in herdr-powertools.json");
}
const gpTreeRel = "overlay/mods/git-panel/tree.js";
const gpTreeSrc = fs.readFileSync(path.join(REPO_ROOT, gpTreeRel), "utf8");
if (!gpTreeSrc.includes("enumerable: false")) {
  fail(gpTreeRel, 1, "LINT-GIT-1", "git-panel/tree.js lazy paths/stagePaths getters must be enumerable: false");
}
const gpStateRel = "overlay/mods/git-panel/git-state.js";
const gpStateSrc = fs.readFileSync(path.join(REPO_ROOT, gpStateRel), "utf8");
if (!gpStateSrc.includes("baseCommits") || !gpStateSrc.includes("heldBySpace")) {
  fail(gpStateRel, 1, "LINT-GIT-1", "git-panel/git-state.js must preserve baseCommits in snap and heldBySpace in location resolution");
}

// LINT-TASK-1: Repo-wide nextCommand() loop guard across ALL 29 mods (zero hardcoded whitelist)
// LINT-TASK-2: Repo-wide fetch() timeout guard across ALL 29 mods (.js & .mjs, excluding browser overlay)
// LINT-GPUI-4 (repo-wide): All v_virtual_list() range callbacks across ALL 29 mods forbid inline event handlers
for (const modName of mods) {
  const modDir = path.join(MODS_DIR, modName);
  for (const entry of fs.readdirSync(modDir)) {
    if (!/\.(m?js)$/.test(entry)) continue;
    if (modName === "browser-annotator" && entry === "annotator-overlay.js") continue;
    const rel = `overlay/mods/${modName}/${entry}`;
    const src = fs.readFileSync(path.join(modDir, entry), "utf8");
    if (entry.endsWith(".js")) {
      for (const v of checkNextCommandGuards(src, rel)) fail(v.file, v.line, v.rule, v.msg);
      for (const v of checkVirtualListInlineHandlers(src, rel)) fail(v.file, v.line, v.rule, v.msg);
      for (const v of checkUnguardedRenderSpawn(src, rel)) fail(v.file, v.line, v.rule, v.msg);
    }
    for (const v of checkFetchTimeoutGuards(src, rel)) fail(v.file, v.line, v.rule, v.msg);
  }
}

// LINT-HERDR-FETCH-OPTS: Herdr QuickJS fetch() strictly accepts ONLY { method, headers, body } (gpui-kit.d.ts ShellFetchOptions).
// Passing { timeout } or { signal: AbortSignal.timeout(...) } throws at runtime in Rust and breaks daemon healthchecks.
for (const modName of mods) {
  const modDir = path.join(MODS_DIR, modName);
  for (const entry of fs.readdirSync(modDir)) {
    if (!entry.endsWith(".js")) continue;
    if (modName === "browser-annotator" && entry === "annotator-overlay.js") continue;
    const rel = `overlay/mods/${modName}/${entry}`;
    const src = fs.readFileSync(path.join(modDir, entry), "utf8");
    const mAbort = src.match(/AbortSignal\.timeout\s*\(/);
    if (mAbort) {
      fail(rel, lineAt(src, mAbort.index), "LINT-HERDR-FETCH-OPTS", "Herdr QuickJS fetch() does not support AbortSignal.timeout; use Promise.race([fetch(url, cleanInit), cx.sleep(ms)])");
    }
    const mFetchTimeout = src.match(/\bfetch\s*\([\s\S]{0,220}?\btimeout\s*:/);
    if (mFetchTimeout) {
      fail(rel, lineAt(src, mFetchTimeout.index), "LINT-HERDR-FETCH-OPTS", "Herdr QuickJS fetch() rejects { timeout }; pass ONLY { method, headers, body } and use Promise.race with cx.sleep()");
    }
  }
}

// LINT-TASK-3: Every mod file calling watchFolder() must implement close() that cancels its watcher(s)
for (const modName of mods) {
  const modDir = path.join(MODS_DIR, modName);
  for (const entry of fs.readdirSync(modDir)) {
    if (!entry.endsWith(".js")) continue;
    const rel = `overlay/mods/${modName}/${entry}`;
    const src = fs.readFileSync(path.join(modDir, entry), "utf8");
    if (!src.includes("watchFolder(")) continue;
    const hasClose = /\b(?:async\s+)?close\s*\(\s*\)\s*\{/.test(src);
    const hasCancel = src.includes(".cancel?.()") || src.includes(".cancel()");
    if (!hasClose || !hasCancel) {
      fail(rel, 1, "LINT-TASK-3", `${rel} calls watchFolder() and must define close() that cancels active watchers`);
    }
  }
}

// LINT-PORTABLE-1 & LINT-PORTABLE-2: Run portable source checks across all mods
for (const modName of mods) {
  const modDir = path.join(MODS_DIR, modName);
  for (const entry of fs.readdirSync(modDir)) {
    if (!entry.endsWith(".js") && !entry.endsWith(".mjs")) continue;
    const rel = `overlay/mods/${modName}/${entry}`;
    const src = fs.readFileSync(path.join(modDir, entry), "utf8");
    for (const v of checkPortableSource(src, rel, modName)) {
      fail(v.file, v.line, v.rule, v.msg);
    }
  }
}

// LINT-PORTABLE-3: Installer script structural invariants
const installShPath = path.join(REPO_ROOT, "install.sh");
if (fs.existsSync(installShPath)) {
  const installSrc = fs.readFileSync(installShPath, "utf8");
  for (const v of checkInstallScriptInvariants(installSrc, "install.sh")) {
    fail(v.file, v.line, v.rule, v.msg);
  }
}

// LINT-HERDR-EXEC-STDIN: herdr.exec() only supports { cwd, on, timeout }, NEVER { stdin }
for (const modName of mods) {
  const modDir = path.join(MODS_DIR, modName);
  for (const entry of fs.readdirSync(modDir)) {
    if (!entry.endsWith(".js")) continue;
    const rel = `overlay/mods/${modName}/${entry}`;
    const src = fs.readFileSync(path.join(modDir, entry), "utf8");
    const m = src.match(/\bexec\s*\([\s\S]{0,240}?\bstdin\s*:/);
    if (m) {
      fail(rel, lineAt(src, m.index), "LINT-HERDR-EXEC-STDIN", "herdr.exec() does not support { stdin }; write to a temp file via writeTextFile() and pass --in <path>");
    }
  }
}

// LINT-GPUI-TINT-SELECTED: t.selected / t.hover already carry low alpha in light themes (#00000014);
// passing them to tint(..., "88"/"99") replaces alpha and turns rows dark charcoal.
for (const modName of mods) {
  const modDir = path.join(MODS_DIR, modName);
  for (const entry of fs.readdirSync(modDir)) {
    if (!entry.endsWith(".js")) continue;
    const rel = `overlay/mods/${modName}/${entry}`;
    const src = fs.readFileSync(path.join(modDir, entry), "utf8");
    const m = src.match(/\btint\s*\(\s*t\.(?:selected|hover)\b/);
    if (m) {
      fail(rel, lineAt(src, m.index), "LINT-GPUI-TINT-SELECTED", "Never pass t.selected or t.hover to tint(): use t.selected directly or tint(t.accent, '16')");
    }
  }
}

// LINT-BA-1: browser-annotator overlay must never embed inline style="..." HTML attrs (causes nonce-CSP storm)
// and must scope passive:false wheel listeners strictly inside dynamic inspect lifecycle helpers.
{
  const ovRel = "overlay/mods/browser-annotator/annotator-overlay.js";
  const ovPath = path.join(REPO_ROOT, ovRel);
  if (fs.existsSync(ovPath)) {
    const ovSrc = fs.readFileSync(ovPath, "utf8");
    const mStyle = ovSrc.match(/<[a-z][^>]*\bstyle\s*=\s*["']/i);
    if (mStyle) {
      fail(ovRel, lineAt(ovSrc, mStyle.index), "LINT-BA-1", "annotator-overlay HTML must use adoptedStyleSheets classes, never inline style=\"...\" attrs (breaks nonce-CSP pages)");
    }
    if (!ovSrc.includes("syncInspectListeners") || !ovSrc.includes("syncChildInspect")) {
      fail(ovRel, 1, "LINT-BA-1", "annotator-overlay must scope passive:false wheel/mousemove listeners inside syncInspectListeners/syncChildInspect");
    }
  }
}

// LINT-UI-PANE-CONTROLS: pane-names split/zoom/close buttons must stay permanently visible (zero hover-shift)
const pnMainRel = "overlay/mods/pane-names/main.js";
const pnMainSrc = fs.readFileSync(path.join(REPO_ROOT, pnMainRel), "utf8");
for (const btnId of ["ph-r-${pane}", "ph-d-${pane}", "ph-z-${pane}", "ph-x-${pane}"]) {
  if (!pnMainSrc.includes(btnId)) {
    fail(pnMainRel, 1, "LINT-UI-PANE-CONTROLS", `pane-names/main.js missing permanent header control ${btnId}`);
  }
}
if (/\bthis\.hovered\b|\bhovered\s*\?\s*this\.button/.test(pnMainSrc)) {
  fail(pnMainRel, 1, "LINT-UI-PANE-CONTROLS", "pane-names/main.js must not gate split/zoom/close buttons on hover state (causes layout shift)");
}

// LINT-DOC-1: Keep root/core instructions compact — enforce invariants in lints/tests, not prose
for (const [rel, maxBytes] of [["AGENTS.md", 600], ["CLAUDE.md", 3200], ["DESIGN.md", 7200]]) {
  const abs = path.join(REPO_ROOT, rel);
  if (!fs.existsSync(abs)) continue;
  const bytes = fs.statSync(abs).size;
  if (bytes > maxBytes) {
    fail(rel, 1, "LINT-DOC-1", `${rel} is ${bytes} B (> ${maxBytes} B budget); convert enforceable rules into lints/tests instead of adding prose`);
  }
}

// LINT-DOC-2: what docs claim about checks is itself checked — protected guards still exist, every invariant
// a doc cites exists, skill map links resolve, and README counts/bindings match source.
{
  const testsDir = path.join(REPO_ROOT, "tests");
  const sources = [fs.readFileSync(fileURLToPath(import.meta.url), "utf8")];
  if (fs.existsSync(testsDir)) {
    for (const f of fs.readdirSync(testsDir)) if (f.endsWith(".mjs")) sources.push(fs.readFileSync(path.join(testsDir, f), "utf8"));
  }
  for (const id of missingInvariantIds(PROTECTED_INVARIANT_IDS, sources)) {
    fail("scripts/lint-invariants.mjs", 1, "LINT-DOC-2", `protected invariant ${id} no longer exists as a lint rule or test; restore it instead of deleting the guard`);
  }
  const checkedDocs = [
    "AGENTS.md",
    "CLAUDE.md",
    "DESIGN.md",
    "README.md",
    ".claude/skills/verify-herdr-workbench/SKILL.md",
    ".claude/skills/verify-herdr-workbench/features/README.md",
  ];
  for (const doc of checkedDocs) {
    const abs = path.join(REPO_ROOT, doc);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, "utf8");
    for (const id of missingInvariantIds(citedInvariantIds(text), sources)) {
      fail(doc, 1, "LINT-DOC-2", `${doc} cites ${id}, which no lint rule or test defines`);
    }
    if (doc.endsWith("features/README.md")) {
      const base = path.dirname(abs);
      for (const m of text.matchAll(/\[[^\]]+\]\(([^)#]+\.md)\)/g)) {
        if (!fs.existsSync(path.resolve(base, m[1]))) {
          fail(doc, lineAt(text, m.index), "LINT-DOC-2", `broken feature map link: ${m[1]}`);
        }
      }
    }
    if (doc === "README.md") {
      const claimed = /(\d+) 个 Mod/.exec(text);
      if (claimed && Number(claimed[1]) !== mods.length) fail(doc, lineAt(text, claimed.index), "LINT-DOC-2", `README says ${claimed[1]} mods; overlay/mods has ${mods.length}`);
      const count = /全部 (\d+) 项/.exec(text);
      if (count) fail(doc, lineAt(text, count.index), "LINT-DOC-2", "README hardcodes a test count that goes stale; say what the command runs instead");
      const extTable = /## 支持的文档格式[\s\S]*?(?=\n## )/.exec(text);
      if (extTable) {
        const uniqueExts = new Set([...extTable[0].matchAll(/`(\.[a-z0-9]+)`/gi)].map((m) => m[1].toLowerCase()));
        for (const m of text.matchAll(/(\d+) 种(?:格式|扩展名)/g)) {
          if (Number(m[1]) !== uniqueExts.size) {
            fail(doc, lineAt(text, m.index), "LINT-DOC-2", `README claims ${m[1]} formats/extensions; table lists ${uniqueExts.size} unique extensions`);
          }
        }
      }
      const keysPath = path.join(REPO_ROOT, "overlay/keys.json");
      if (fs.existsSync(keysPath) && /切换布局.*(?:Cmd|Ctrl)\+Shift\+L/.test(text)) {
        const keys = JSON.parse(fs.readFileSync(keysPath, "utf8"));
        if (keys.global?.["cmd-shift-l"] === "spaces-sidebar.layout-locked") {
          fail(doc, 1, "LINT-DOC-2", "README says Cmd/Ctrl+Shift+L switches layout, but overlay/keys.json binds cmd-shift-l to spaces-sidebar.layout-locked");
        }
      }
    }
  }
}

// LINT-NOTIFY-1: Herdr notify() expects `body`, not `message` (passing `message` renders an empty notification body).
for (const modName of mods) {
  const modDir = path.join(MODS_DIR, modName);
  for (const entry of fs.readdirSync(modDir)) {
    if (!entry.endsWith(".js")) continue;
    const rel = `overlay/mods/${modName}/${entry}`;
    const src = fs.readFileSync(path.join(modDir, entry), "utf8");
    for (const m of src.matchAll(/\bnotify\s*\(\s*\{([^}]*)\}\s*\)/g)) {
      if (/\bmessage\s*:/.test(m[1]) && !/\bbody\s*:/.test(m[1])) {
        fail(rel, lineAt(src, m.index), "LINT-NOTIFY-1", "notify() uses `body`, not `message` (replace `message:` with `body:` so notification text renders)");
      }
    }
  }
}

// LINT-GPUI-8: InputState/TextareaState/EditorState/ScrollHandle/VirtualListScrollHandle.new() MUST NEVER run synchronously during render()
for (const modName of mods) {
  const modDir = path.join(MODS_DIR, modName);
  for (const entry of fs.readdirSync(modDir)) {
    if (!entry.endsWith(".js")) continue;
    if (modName === "browser-annotator" && entry === "annotator-overlay.js") continue;
    const rel = `overlay/mods/${modName}/${entry}`;
    const src = fs.readFileSync(path.join(modDir, entry), "utf8");
    for (const v of checkRenderStateCreation(src, rel)) {
      fail(v.file, v.line, v.rule, v.msg);
    }
    for (const v of checkDaemonRetryInvariants(src, rel)) {
      fail(v.file, v.line, v.rule, v.msg);
    }
  }
}

// LINT-WV-1: Native macOS WKWebView host + web-viewer mod structural invariants
{
  const wvSwiftRel = "overlay/mods/web-viewer/native/herdr-webview.swift";
  const wvMainRel = "overlay/mods/web-viewer/main.js";
  const wvSwiftPath = path.join(REPO_ROOT, wvSwiftRel);
  const wvMainPath = path.join(REPO_ROOT, wvMainRel);
  if (fs.existsSync(wvSwiftPath) && fs.existsSync(wvMainPath)) {
    const swiftSrc = fs.readFileSync(wvSwiftPath, "utf8");
    const mainSrc = fs.readFileSync(wvMainPath, "utf8");
    for (const v of checkWebViewerHostInvariants(swiftSrc, mainSrc, wvSwiftRel, wvMainRel)) {
      fail(v.file, v.line, v.rule, v.msg);
    }
    const feMainRel = "overlay/mods/file-editor/main.js";
    const feMainPath = path.join(REPO_ROOT, feMainRel);
    const feMainSrc = fs.existsSync(feMainPath) ? fs.readFileSync(feMainPath, "utf8") : "";
    for (const v of checkOverlayBackdropInvariants(REPO_ROOT, swiftSrc, mainSrc, feMainSrc)) {
      fail(v.file, v.line, v.rule, v.msg);
    }
    for (const v of checkPreHideOverlayGateInvariants(REPO_ROOT)) {
      fail(v.file, v.line, v.rule, v.msg);
    }
    // A mod that asks for another version than the host has would start a new host every time.
    const version = swiftSrc.match(/^let DAEMON_VERSION = (\d+)$/m)?.[1];
    for (const rel of [wvMainRel, "overlay/mods/web-viewer/page-cli.mjs", "overlay/mods/file-editor/webview-bridge.js", "overlay/mods/file-explorer/main.js"]) {
      if (!fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").includes(`const HOST_VERSION = ${version};`)) fail(rel, 1, "LINT-WV-1", `must ask for version ${version} of the web view host (DAEMON_VERSION in ${wvSwiftRel})`);
    }
  }
}

// LINT-PERF-1..5: Instant-open & zero-regression performance guardrails across Local + SSH Docs, Images, HTML & WebView.
// Prevents future features/refactors from reintroducing slow cold boots, duplicate SSH RTTs, shrunken renders, or page-flip deadlocks.
{
  const readRel = (rel) => {
    const p = path.join(REPO_ROOT, rel);
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  };
  const mustHave = (rel, rule, checks) => {
    const src = readRel(rel);
    if (!src) return;
    for (const [ok, msg] of checks(src)) {
      if (!ok) fail(rel, 1, rule, msg);
    }
  };
  mustHave("overlay/mods/docview/docview-daemon.mjs", "LINT-PERF-1", (s) => {
    const ttl = Number(/REMOTE_TTL_MS\s*=\s*(\d+)/.exec(s)?.[1] || 0);
    return [
      [s.includes("class LokConverter") && s.includes("WARM_FODP"), "must keep persistent LokConverter + WARM_FODP warmup (prevents 3-5s soffice cold-boot regression)"],
      [s.includes("SLIDE_VISUAL_EXTS") && s.includes("if (SLIDE_VISUAL_EXTS.has(ext) && SOFFICE)"), "must keep zero-Markdown-flash PPTX fast path when LibreOffice is installed"],
      [ttl >= 30000, `REMOTE_TTL_MS (${ttl}) must stay >= 30000ms to prevent redundant SSH revalidation RTTs on tab switch`],
      [s.includes("hasLiveSiblingDaemon") && s.includes("preemptPrewarmLo(exceptKey") && s.includes("LO_CONCURRENCY = 2"), "must keep single-daemon guard, same-key prewarm promotion, and 2-slot soffice fallback"],
      [s.includes("LOK_MAX_CONVERTS") && s.includes("LOK_CRASH_LIMIT") && s.includes('req.url === "/invalidate"') && s.includes('req.url === "/revalidate"'), "must keep LokConverter periodic recycle, crash-loop circuit breaker, /invalidate, and SWR /revalidate"],
    ];
  });
  mustHave("overlay/mods/docview/native/herdr-docrender.swift", "LINT-PERF-2", (s) => [
    [s.includes("interactiveQueue") && s.includes("backgroundQueue") && s.includes("emitLock") && s.includes("pdf_pages_batch"), "must keep dual-queue concurrent GCD Swift renderer + pdf_pages_batch (prevents head-of-line blocking)"],
    [s.includes("ctx.scaleBy("), "must keep explicit ctx.scaleBy upscale before CGPDFPage drawing (prevents 72-DPI shrunken-canvas bug)"],
  ]);
  mustHave("overlay/mods/file-editor/preview.js", "LINT-PERF-3", (s) => [
    [s.includes("NATIVE_FAST_IMAGES") && s.includes("imageSizeFromBytes") && s.includes("stampCache"), "must keep 0-subprocess native raster fast path and stampCache (prevents 7-spawn local image regression)"],
  ]);
  mustHave("overlay/mods/file-editor/html-daemon.mjs", "LINT-PERF-3", (s) => {
    const ttl = Number(/REMOTE_ASSET_TTL_MS\s*=\s*(\d+)/.exec(s)?.[1] || 0);
    return [
      [s.includes("REMOTE_META_AND_BODY_GZ") && s.includes("READ_REMOTE_GZ") && s.includes("function dedupe(") && s.includes('u.pathname === "/invalidate"'), "must keep gzipped 1-RTT SSH HTML protocol, in-flight dedupe, and /invalidate freshness hook"],
      [ttl >= 30000, `REMOTE_ASSET_TTL_MS (${ttl}) must stay >= 30000ms for SSH HTML cache hits`],
    ];
  });
  mustHave("overlay/mods/file-editor/markdown-media.js", "LINT-PERF-3", (s) => {
    const conc = Number(/CONCURRENT_IMAGES\s*=\s*(\d+)/.exec(s)?.[1] || 0);
    return [[conc >= 4, `CONCURRENT_IMAGES (${conc}) must stay >= 4 for multi-image Markdown performance`]];
  });
  mustHave("overlay/mods/file-editor/main.js", "LINT-PERF-4", (s) => [
    [s.includes("git-head-1rtt") && s.includes("d.loadedAt = Date.now()"), "must keep 1-RTT SSH git HEAD lookup and d.loadedAt duplicate-look suppression"],
    [s.includes("tabsScroll:") && s.includes("dvStripScroll:") && s.includes("dvSheetTabsScroll:"), "must keep O(1) side-owned scroll handles (zero per-tab ScrollHandle allocations)"],
    [s.includes("nav.page = page"), "must keep in-place nav.page mutation (prevents permanent page-flip freeze deadlock)"],
  ]);
  mustHave("overlay/mods/web-viewer/native/herdr-webview.swift", "LINT-PERF-5", (s) => {
    const ttl = Number(/PRELOAD_TTL_SECONDS:\s*TimeInterval\s*=\s*([0-9.]+)/.exec(s)?.[1] || 0);
    return [
      [s.includes("annotatorLock") && ttl >= 60, `herdr-webview must keep background annotator script warmup and PRELOAD_TTL_SECONDS >= 60 (got ${ttl})`],
    ];
  });
  mustHave("overlay/mods/file-explorer/main.js", "LINT-PERF-5", (s) => [
    [s.includes("async preloadHtmlDocs(") && s.includes("async prewarmOfficeDocs(") && s.includes("if (!health?.lokReady) return;"), "must keep HTML GPU preloading and lokReady-gated Office prewarm"],
  ]);
}

// LINT-SHARED-1: a mod reads no key of ours that nothing sets. Two reads used a name that was never written.
{
  const mods = fs.readdirSync(MODS_DIR), all = mods.flatMap((mod) => fs.readdirSync(path.join(MODS_DIR, mod)).filter((f) => /\.m?js$/.test(f))
    .map((f) => [`overlay/mods/${mod}/${f}`, fs.readFileSync(path.join(MODS_DIR, mod, f), "utf8")]));
  for (const [rel, src] of all) for (const m of src.matchAll(/(?<![\w.])shared\("([\w-]+)(\.[\w.-]+)"\)/g)) {
    const key = m[1] + m[2];
    if (mods.includes(m[1]) && !all.some(([, s]) => s.replaceAll(`shared("${key}")`, "").includes(key))) fail(rel, lineAt(src, m.index), "LINT-SHARED-1", `Reads "${key}", which no mod sets`);
  }
}

// LINT-SSOT-1: All shared cross-mod mirror files must stay byte-identical (prevents copy-paste drift)
for (const d of checkSharedMirrors(REPO_ROOT)) {
  fail(d.mirror, 1, "LINT-SSOT-1", `Shared mirror drifted from ${d.source} (${d.reason}) — run 'node scripts/sync-shared.mjs --sync'`);
}

// LINT-ASSET-1: Every SVG/PNG asset referenced under an overlay-owned mod MUST exist in overlay/ (never rely on leftover host files)
for (const v of checkOverlayAssetRefs(REPO_ROOT)) {
  fail(v.file, v.line, v.rule, v.msg);
}

// LINT-DESIGN-1: Enforce DESIGN.md scales across GPUI mods, Shadow DOM overlay, and HTML/Mermaid previews
for (const v of runDesignAudit({ repoRoot: REPO_ROOT })) {
  fail(v.file, v.line, v.rule, v.msg);
}

// LINT-RESTART-LOCK-1: Every mod must read/write `session-manager.restarting` through `./restart-lock.js`
for (const v of checkRestartLockUsage(REPO_ROOT)) {
  fail(v.file, v.line, v.rule, v.msg);
}

// LINT-DRAFT-CHECK-1: Every mod call to draftState() must pass the typed-screen runtime option so grey prompt hints never false-positive
for (const v of checkDraftTypedUsage(REPO_ROOT)) {
  fail(v.file, v.line, v.rule, v.msg);
}

// LINT-SSH-TIMEOUT-1: Guard SSH-sensitive timeouts and pre-await confirmation timestamps
for (const v of checkSshTimeoutsAndConfirm(REPO_ROOT)) {
  fail(v.file, v.line, v.rule, v.msg);
}

// LINT-GIT-REMOTE-ERR-1: Remote git error formatting must go through ./git-remote-err.js (strips blank `remote:` banners)
for (const v of checkGitRemoteErrorParsing(REPO_ROOT)) {
  fail(v.file, v.line, v.rule, v.msg);
}

// LINT-REMOTE-REFRESH-1: Remote-polling panels must route refresh errors through ./remote-refresh-err.js and clear stale refresh notes on recovery
for (const v of checkRemoteRefreshErrorHandling(REPO_ROOT)) {
  fail(v.file, v.line, v.rule, v.msg);
}

// LINT-POLL-BACKOFF-1: Background poll throttling must cap backoff via pollThrottleMs() from ./remote-refresh-err.js
for (const v of checkPollThrottleBackoff(REPO_ROOT)) {
  fail(v.file, v.line, v.rule, v.msg);
}

// LINT-REMOTE-EXEC-TIMEOUT-1: Remote QuickJS exec(..., { on }) calls must pass an explicit timeout
for (const v of checkRemoteExecTimeouts(REPO_ROOT)) {
  fail(v.file, v.line, v.rule, v.msg);
}

  return { violations: [...violations], modCount: mods.length };
}

export function checkRestartLockUsage(repoRoot = REPO_ROOT) {
  const found = [];
  const modsDir = path.join(repoRoot, "overlay", "mods");
  if (!fs.existsSync(modsDir)) return found;
  for (const mod of fs.readdirSync(modsDir).sort()) {
    const dir = path.join(modsDir, mod);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const file of fs.readdirSync(dir).filter((f) => /\.m?js$/.test(f)).sort()) {
      if (file === "restart-lock.js") continue;
      const rel = `overlay/mods/${mod}/${file}`;
      const src = fs.readFileSync(path.join(dir, file), "utf8");
      for (const m of src.matchAll(/["'`]session-manager\.restarting["'`]/g)) {
        found.push({
          file: rel,
          line: lineAt(src, m.index),
          rule: "LINT-RESTART-LOCK-1",
          msg: 'Direct "session-manager.restarting" key access bypasses TTL expiry/pruning; import SH_RESTARTING, isRestartLockActive, activeRestartAddresses, or setRestartLockMirror from "./restart-lock.js"',
        });
      }
      for (const m of src.matchAll(/\bshared\s*\(\s*SH_RESTARTING\s*\)\s*(?:\?\.)?\[/g)) {
        found.push({
          file: rel,
          line: lineAt(src, m.index),
          rule: "LINT-RESTART-LOCK-1",
          msg: 'Direct indexing of shared(SH_RESTARTING) skips expiresAt check; use isRestartLockActive(shared(SH_RESTARTING), addr) from "./restart-lock.js"',
        });
      }
    }
  }
  return found;
}

export function checkDraftTypedUsage(repoRoot = REPO_ROOT) {
  const found = [];
  const modsDir = path.join(repoRoot, "overlay", "mods");
  if (!fs.existsSync(modsDir)) return found;
  for (const mod of fs.readdirSync(modsDir).sort()) {
    const dir = path.join(modsDir, mod);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const file of fs.readdirSync(dir).filter((f) => /\.m?js$/.test(f)).sort()) {
      if (file === "agent-draft.js") continue;
      const rel = `overlay/mods/${mod}/${file}`;
      const src = fs.readFileSync(path.join(dir, file), "utf8");
      for (const m of src.matchAll(/\bdraftState\s*\(/g)) {
        const prefix = src.slice(Math.max(0, m.index - 24), m.index);
        if (/\bfunction\s+$/.test(prefix) || /^\s*\/\//.test(src.slice(src.lastIndexOf("\n", m.index) + 1, m.index))) continue;
        let depth = 0, args = 1, i = m.index + m[0].length, inStr = "";
        for (; i < src.length; i++) {
          const ch = src[i];
          if (inStr) { if (ch === "\\") { i++; continue; } if (ch === inStr) inStr = ""; continue; }
          if (ch === "'" || ch === '"' || ch === "`") { inStr = ch; continue; }
          if (ch === "(" || ch === "{" || ch === "[") depth++;
          else if (ch === ")" || ch === "}" || ch === "]") {
            if (depth === 0 && ch === ")") break;
            depth = Math.max(0, depth - 1);
          } else if (ch === "," && depth === 0) args++;
        }
        if (args < 5) {
          found.push({
            file: rel,
            line: lineAt(src, m.index),
            rule: "LINT-DRAFT-CHECK-1",
            msg: 'draftState() called without typed-screen verification (5th arg); pass { exec, home, appHome, platform, findNodeBin, findToolBin } from "./agent-draft.js" so grey prompt hints never false-positive',
          });
        }
      }
    }
  }
  return found;
}

export function checkSshTimeoutsAndConfirm(repoRoot = REPO_ROOT) {
  const found = [];
  const modsDir = path.join(repoRoot, "overlay", "mods");
  if (!fs.existsSync(modsDir)) return found;
  for (const mod of fs.readdirSync(modsDir).sort()) {
    const dir = path.join(modsDir, mod);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const file of fs.readdirSync(dir).filter((f) => /\.m?js$/.test(f)).sort()) {
      const rel = `overlay/mods/${mod}/${file}`;
      const src = fs.readFileSync(path.join(dir, file), "utf8");
      // 1. `hc get` via exec() must not hardcode a numeric timeout < 10000ms (SSH RTT + jitter breaks 5s timeouts)
      for (const m of src.matchAll(/\bexec\s*\([\s\S]{0,260}?(?:\[\s*["']get["']|hc\s+get\b)[\s\S]{0,220}?timeout\s*:\s*(\d+)\b/g)) {
        if (Number(m[1]) < 10000) {
          found.push({
            file: rel,
            line: lineAt(src, m.index),
            rule: "LINT-SSH-TIMEOUT-1",
            msg: `Hardcoded hc get timeout (${m[1]}ms < 10000ms) fails on SSH terminals; use String(addr).includes("/") ? 12000 : 5000 (or hc-rpc.mjs hcGet)`,
          });
        }
      }
      // 2. matchesArmedConfirm must evaluate against clickAt snapshotted before async preflight, never post-await Date.now()
      for (const m of src.matchAll(/\bmatchesArmedConfirm\s*\([^,\n]+,[^,\n]+,\s*Date\.now\s*\(\s*\)\s*\)/g)) {
        found.push({
          file: rel,
          line: lineAt(src, m.index),
          rule: "LINT-SSH-TIMEOUT-1",
          msg: "matchesArmedConfirm(..., Date.now()) expires during slow SSH preflight; snapshot clickAt = Date.now() before await and pass clickAt",
        });
      }
      // 3. typed-screen.mjs quiet timer must branch on remote address, never a bare <=200ms constant
      if (file === "typed-screen.mjs") {
        for (const m of src.matchAll(/\bsetTimeout\s*\(\s*end\s*,\s*(\d+)\s*\)/g)) {
          if (Number(m[1]) <= 200) {
            found.push({
              file: rel,
              line: lineAt(src, m.index),
              rule: "LINT-SSH-TIMEOUT-1",
              msg: `typed-screen.mjs quiet timer hardcoded to ${m[1]}ms cuts off multi-packet SSH paints; branch on isRemote (terminal.includes("/"))`,
            });
          }
        }
      }
    }
  }
  return found;
}

export function checkGitRemoteErrorParsing(repoRoot = REPO_ROOT) {
  const found = [];
  const required = [
    "overlay/mods/git-panel/ops.js",
    "overlay/mods/agent-orchestrator/worktree-runs.js",
  ];
  for (const rel of required) {
    const full = path.join(repoRoot, rel);
    if (!fs.existsSync(full)) continue;
    const src = fs.readFileSync(full, "utf8");
    if (!src.includes("./git-remote-err.js") || !src.includes("formatGitError(")) {
      found.push({
        file: rel,
        line: 1,
        rule: "LINT-GIT-REMOTE-ERR-1",
        msg: 'Remote git error formatting must import and use formatGitError() from "./git-remote-err.js" so blank `remote:` banners are stripped',
      });
    }
  }
  const modsDir = path.join(repoRoot, "overlay", "mods");
  if (!fs.existsSync(modsDir)) return found;
  for (const mod of fs.readdirSync(modsDir).sort()) {
    const dir = path.join(modsDir, mod);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const file of fs.readdirSync(dir).filter((f) => /\.m?js$/.test(f)).sort()) {
      if (file === "git-remote-err.js") continue;
      const rel = `overlay/mods/${mod}/${file}`;
      const src = fs.readFileSync(path.join(dir, file), "utf8");
      const m = /error: failed to push some refs|fatal: Could not read from remote repository/.exec(src);
      if (m) {
        found.push({
          file: rel,
          line: lineAt(src, m.index),
          rule: "LINT-GIT-REMOTE-ERR-1",
          msg: 'Duplicated remote git stderr parser; use formatGitError() from "./git-remote-err.js" instead',
        });
      }
    }
  }
  return found;
}

export function checkRemoteRefreshErrorHandling(repoRoot = REPO_ROOT) {
  const found = [];
  const targets = [
    { rel: "overlay/mods/git-panel/main.js", needTransient: true, needRefreshClear: true },
    { rel: "overlay/mods/git-diff/main.js", needTransient: true, needRefreshClear: false },
    { rel: "overlay/mods/file-explorer/main.js", needTransient: false, needRefreshClear: false },
  ];
  for (const { rel, needTransient, needRefreshClear } of targets) {
    const full = path.join(repoRoot, rel);
    if (!fs.existsSync(full)) continue;
    const src = fs.readFileSync(full, "utf8");
    if (!src.includes("./remote-refresh-err.js") || !src.includes("formatRefreshError(")) {
      found.push({
        file: rel,
        line: 1,
        rule: "LINT-REMOTE-REFRESH-1",
        msg: 'Remote-polling refresh error handling must import and use formatRefreshError() from "./remote-refresh-err.js" so transient herdr.exec 30s timeouts never leak raw English banners',
      });
    }
    if (needTransient && !src.includes("isTransientRefreshError(")) {
      found.push({
        file: rel,
        line: 1,
        rule: "LINT-REMOTE-REFRESH-1",
        msg: 'Background remote refresh must check isTransientRefreshError() from "./remote-refresh-err.js" before surfacing a 1st transient timeout',
      });
    }
    if (needRefreshClear && !src.includes('this.note?.source === "refresh"')) {
      found.push({
        file: rel,
        line: 1,
        rule: "LINT-REMOTE-REFRESH-1",
        msg: 'git-panel/main.js must tag refresh notes with source: "refresh" and clear them on successful read() without wiping unrelated user action errors',
      });
    }
    // Catch regressions back to raw `String(err?.message ?? err)` in remote refresh error paths
    if (rel === "overlay/mods/git-panel/main.js") {
      const m = /if\s*\(\s*this\.root\s*\)\s*\{\s*this\.note\s*=\s*\{\s*error:\s*String\(err\?\.message/.exec(src);
      if (m) {
        found.push({
          file: rel,
          line: lineAt(src, m.index),
          rule: "LINT-REMOTE-REFRESH-1",
          msg: 'Route refresh failures through noteRefreshError() using formatRefreshError() from "./remote-refresh-err.js", never raw String(err?.message ?? err)',
        });
      }
    } else if (rel === "overlay/mods/git-diff/main.js") {
      const m = /if\s*\(\s*this\.req\s*===\s*req\s*\)\s*this\.error\s*=\s*String\(e\?\.message/.exec(src);
      if (m) {
        found.push({
          file: rel,
          line: lineAt(src, m.index),
          rule: "LINT-REMOTE-REFRESH-1",
          msg: 'Route git-diff refresh failures through isTransientRefreshError() + formatRefreshError() from "./remote-refresh-err.js", never raw String(e?.message ?? e)',
        });
      }
    } else if (rel === "overlay/mods/file-explorer/main.js") {
      const m = /if\s*\(\s*!this\.entries\.size\s*\|\|\s*force\s*\)\s*this\.error\s*=\s*String\(e\?\.message/.exec(src);
      if (m) {
        found.push({
          file: rel,
          line: lineAt(src, m.index),
          rule: "LINT-REMOTE-REFRESH-1",
          msg: 'Route file-explorer remote refresh errors through formatRefreshError(e, on) from "./remote-refresh-err.js", never raw String(e?.message ?? e)',
        });
      }
    }
  }
  return found;
}

export function checkPollThrottleBackoff(repoRoot = REPO_ROOT) {
  const found = [];
  const modsDir = path.join(repoRoot, "overlay", "mods");
  if (!fs.existsSync(modsDir)) return found;
  for (const mod of fs.readdirSync(modsDir).sort()) {
    const dir = path.join(modsDir, mod);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js")).sort()) {
      if (file === "remote-refresh-err.js") continue;
      const rel = `overlay/mods/${mod}/${file}`;
      const src = fs.readFileSync(path.join(dir, file), "utf8");
      const codeNoLineComments = src.replace(/^\s*\/\/.*$/gm, (s) => " ".repeat(s.length));
      for (const m of codeNoLineComments.matchAll(/(?:\(\s*this\.cost\s*\?\?\s*0\s*\)|this\.cost)\s*\*\s*\d+/g)) {
        const lineStart = codeNoLineComments.lastIndexOf("\n", m.index) + 1;
        const lineText = codeNoLineComments.slice(lineStart, codeNoLineComments.indexOf("\n", m.index) >>> 0);
        if (/\bMath\.min\s*\(/.test(lineText) || /\bpollThrottleMs\s*\(/.test(lineText)) continue;
        found.push({
          file: rel,
          line: lineAt(src, m.index),
          rule: "LINT-POLL-BACKOFF-1",
          msg: 'Uncapped cost-multiplier poll throttle stalls recovery for 120s after a 30s remote timeout; use pollThrottleMs(this.cost) from "./remote-refresh-err.js"',
        });
      }
    }
  }
  for (const rel of ["overlay/mods/git-panel/main.js", "overlay/mods/git-diff/main.js"]) {
    const full = path.join(repoRoot, rel);
    if (!fs.existsSync(full)) continue;
    const src = fs.readFileSync(full, "utf8");
    if (!src.includes("pollThrottleMs(")) {
      found.push({
        file: rel,
        line: 1,
        rule: "LINT-POLL-BACKOFF-1",
        msg: 'Background poll throttling must import and call pollThrottleMs(this.cost) from "./remote-refresh-err.js"',
      });
    }
  }
  return found;
}

function splitCallArgs(src, openIdx) {
  const args = [];
  let depth = 0, inStr = null, esc = false, start = openIdx + 1;
  for (let i = openIdx + 1; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (ch === "/" && src[i + 1] === "*") { i += 2; while (i + 1 < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++; i++; continue; }
    if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0 && ch === ")") { args.push(src.slice(start, i).trim()); return { args, end: i }; }
      depth--;
    } else if (ch === "," && depth === 0) {
      args.push(src.slice(start, i).trim());
      start = i + 1;
    }
  }
  return { args, end: src.length };
}

export function checkRemoteExecTimeouts(repoRoot = REPO_ROOT) {
  const found = [];
  const modsDir = path.join(repoRoot, "overlay", "mods");
  if (!fs.existsSync(modsDir)) return found;
  for (const mod of fs.readdirSync(modsDir).sort()) {
    const dir = path.join(modsDir, mod);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js")).sort()) {
      if (mod === "browser-annotator" && file === "annotator-overlay.js") continue;
      const rel = `overlay/mods/${mod}/${file}`;
      const src = fs.readFileSync(path.join(dir, file), "utf8");
      const clean = src.replace(/^\s*\/\/.*$/gm, (s) => " ".repeat(s.length));
      for (const m of clean.matchAll(/(?<![.\w$])(?:exec|execFn)\s*\(/g)) {
        const prefix = clean.slice(Math.max(0, m.index - 16), m.index);
        if (/\bfunction\s+$/.test(prefix)) continue;
        const openIdx = m.index + m[0].length - 1;
        const { args } = splitCallArgs(clean, openIdx);
        const opts = args[2] || "";
        if (!opts.startsWith("{")) continue;
        if (/[{,\s]on\s*[:,}]/.test(opts) && !/[{,\s]timeout\s*[:,}]/.test(opts)) {
          found.push({
            file: rel,
            line: lineAt(src, m.index),
            rule: "LINT-REMOTE-EXEC-TIMEOUT-1",
            msg: "Remote exec(..., { on }) omits explicit timeout and silently inherits Herdr's 30s default; pass an explicit timeout (e.g. timeout: 15000, 30000, or 60000)",
          });
        }
      }
    }
  }
  return found;
}

// LINT-ASSET-1 pure checker: verifies every static & template asset reference under overlay/mods/<overlayMod>/ exists in git
export function checkOverlayAssetRefs(repoRoot = REPO_ROOT) {
  const found = [];
  const overlayDir = path.join(repoRoot, "overlay");
  const modsDir = path.join(overlayDir, "mods");
  if (!fs.existsSync(modsDir)) return found;
  const overlayMods = new Set(
    fs.readdirSync(modsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name),
  );
  const existsAsset = (rel) => fs.existsSync(path.join(overlayDir, rel));

  // Explicit required asset groups for dynamic template paths (e.g. win-${name}.svg, foot-${side}.svg, chevron-${open}.svg)
  const requiredDynamic = [
    ["overlay/mods/tabs-names/main.js", /mods\/tabs-names\/foot-\$\{/, ["mods/tabs-names/foot-left.svg", "mods/tabs-names/foot-right.svg"]],
    ["overlay/mods/tabs-names/main.js", /mods\/tabs-names\/win-\$\{/, ["mods/tabs-names/win-min.svg", "mods/tabs-names/win-max.svg", "mods/tabs-names/win-restore.svg", "mods/tabs-names/win-close.svg"]],
    ["overlay/mods/file-explorer/main.js", /mods\/file-explorer\/chevron-\$\{/, ["mods/file-explorer/chevron-down.svg", "mods/file-explorer/chevron-right.svg"]],
  ];
  for (const [srcRel, re, assets] of requiredDynamic) {
    const full = path.join(repoRoot, srcRel);
    if (!fs.existsSync(full)) continue;
    const txt = fs.readFileSync(full, "utf8");
    const m = re.exec(txt);
    if (!m) continue;
    const ln = lineAt(txt, m.index);
    for (const asset of assets) {
      if (!existsAsset(asset)) {
        found.push({ file: srcRel, line: ln, rule: "LINT-ASSET-1", msg: `Missing overlay asset '${asset}' referenced by dynamic svg()/image() template (would render blank on fresh/Windows installs)` });
      }
    }
  }

  // Static literal paths `mods/<overlayMod>/.../*.svg|png` & `mods/${MOD}/literal.svg|png` across overlay/
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name.endsWith(".d.ts")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(full); continue; }
      if (!/\.(js|mjs|json)$/.test(ent.name)) continue;
      const rel = path.relative(repoRoot, full).split(path.sep).join("/");
      const modMatch = rel.match(/^overlay\/mods\/([^/]+)\//);
      const curMod = modMatch ? modMatch[1] : null;
      const txt = fs.readFileSync(full, "utf8");
      for (const m of txt.matchAll(/(["'`])(mods\/([a-z0-9-]+)\/([a-zA-Z0-9._/-]+\.(?:svg|png)))\1/g)) {
        const [, , assetRel, targetMod] = m;
        if (overlayMods.has(targetMod) && !existsAsset(assetRel)) {
          found.push({ file: rel, line: lineAt(txt, m.index), rule: "LINT-ASSET-1", msg: `Missing overlay asset '${assetRel}' (never rely on pre-existing host files)` });
        }
      }
      if (curMod && overlayMods.has(curMod)) {
        for (const m of txt.matchAll(/`mods\/\$\{MOD\}\/([a-zA-Z0-9._/-]+\.(?:svg|png))`/g)) {
          const assetRel = `mods/${curMod}/${m[1]}`;
          if (!existsAsset(assetRel)) {
            found.push({ file: rel, line: lineAt(txt, m.index), rule: "LINT-ASSET-1", msg: `Missing overlay asset '${assetRel}' referenced via mods/\${MOD}/...` });
          }
        }
      }
    }
  };
  walk(overlayDir);

  // Also verify every icon listed in file-explorer/icons/map.js exists in overlay/mods/file-explorer/icons/
  const mapPath = path.join(modsDir, "file-explorer", "icons", "map.js");
  const iconsDir = path.join(modsDir, "file-explorer", "icons");
  if (fs.existsSync(mapPath) && fs.existsSync(iconsDir)) {
    const mapTxt = fs.readFileSync(mapPath, "utf8");
    const present = new Set(fs.readdirSync(iconsDir).filter((f) => f.endsWith(".svg")).map((f) => f.slice(0, -4)));
    for (const m of mapTxt.matchAll(/:\s*"([a-z0-9_-]+)"/gi)) {
      if (!present.has(m[1])) {
        found.push({ file: "overlay/mods/file-explorer/icons/map.js", line: lineAt(mapTxt, m.index), rule: "LINT-ASSET-1", msg: `Missing file-explorer icon SVG '${m[1]}.svg'` });
      }
    }
  }
  return found;
}

// LINT-DAEMON-RETRY: Loopback daemon request retries must never suppress timeout recovery or hardcode forceRefresh=false
export function checkDaemonRetryInvariants(src, rel = "<inline>") {
  const found = [];
  if (/\b(?:daemonReq|daemonPost)\s*\(/.test(src)) {
    const mTimeoutBlock = src.match(/!\s*\/[^/\n]*(?:timeout|timed out)[^/\n]*\/i\.test\s*\(/);
    if (mTimeoutBlock) {
      found.push({
        file: rel,
        line: lineAt(src, mTimeoutBlock.index),
        rule: "LINT-DAEMON-RETRY",
        msg: "Loopback daemon retry must NOT suppress retries on timeout (blocks stale-port recovery after daemon restart)",
      });
    }
    if (/function\s+ensureDaemon\s*\([^)]*forceRefresh/.test(src)) {
      const mHardFalse = src.match(/await\s+ensureDaemon\s*\(\s*sleepFn\s*,\s*false\s*\)/);
      if (mHardFalse) {
        found.push({
          file: rel,
          line: lineAt(src, mHardFalse.index),
          rule: "LINT-DAEMON-RETRY",
          msg: "daemonReq/daemonPost must pass !retry (not hardcoded false) to ensureDaemon(sleepFn, !retry) so retries bypass stale cached ports",
        });
      }
    }
  }
  return found;
}

// LINT-WV-1: Structural enforcement for native macOS WKWebView docked panel (zero flicker, child-iframe picking, multi-tab isolation, hot-reload & daemon-restart auto-heal)
export function checkWebViewerHostInvariants(swiftSrc, mainSrc, relSwift = "herdr-webview.swift", relMain = "web-viewer/main.js") {
  const found = [];
  // 1. Dynamic window level (normal + 1 when Herdr active, normal when inactive) + single-source-of-truth policy
  if (!swiftSrc.includes("let DOCKED_ACTIVE_LEVEL = NSWindow.Level(rawValue: NSWindow.Level.normal.rawValue + 1)")) {
    found.push({ file: relSwift, line: 1, rule: "LINT-WV-1", msg: "Must define DOCKED_ACTIVE_LEVEL = normal + 1 to prevent toolbar-click WindowServer white flicker" });
  }
  if (!swiftSrc.includes("applyDockedWindowPolicy(") || !swiftSrc.includes("panel.orderFrontRegardless()") || !swiftSrc.includes("panel.order(.above, relativeTo: herdrWinId)")) {
    found.push({ file: relSwift, line: 1, rule: "LINT-WV-1", msg: "Must route all window level/order changes through applyDockedWindowPolicy() using orderFrontRegardless() for L1 and order(.above, relativeTo:) for L0" });
  }
  // 2. findHerdrWindow must record panelZ BEFORE filtering layer == 0
  const findStart = swiftSrc.indexOf("private func findHerdrWindow()");
  const findEnd = swiftSrc.indexOf("private func isHostAppActive()");
  if (findStart >= 0 && findEnd > findStart) {
    const findBody = swiftSrc.slice(findStart, findEnd);
    const selfIdx = findBody.indexOf("if selfNum > 0 && num == selfNum");
    const layerIdx = findBody.indexOf("guard let layer = w[kCGWindowLayer as String] as? Int, layer == 0");
    if (!(selfIdx > 0 && layerIdx > selfIdx)) {
      found.push({ file: relSwift, line: lineAt(swiftSrc, findStart), rule: "LINT-WV-1", msg: "findHerdrWindow() must record panelZ BEFORE filtering layer == 0 so L1 panel is tracked accurately" });
    }
  }
  // 3. Child/sandboxed iframe element picking + mouse hover + annotator-daemon auto-boot
  if (!swiftSrc.includes("WKUserScript(source: s.child, injectionTime: .atDocumentEnd, forMainFrameOnly: false, in: ANNOTATOR_WORLD)")) {
    found.push({ file: relSwift, line: 1, rule: "LINT-WV-1", msg: "TabSlot must register CHILD_FRAME_PICKER_SCRIPT in ANNOTATOR_WORLD with forMainFrameOnly: false so sandboxed/cross-origin iframes (e.g., Magpie Artifacts) support element picking" });
  }
  if (!swiftSrc.includes("panel.acceptsMouseMovedEvents = true")) {
    found.push({ file: relSwift, line: 1, rule: "LINT-WV-1", msg: "Non-activating WebHostPanel must enable acceptsMouseMovedEvents = true for live hover highlight" });
  }
  if (!swiftSrc.includes("ensureAnnotatorDaemon()")) {
    found.push({ file: relSwift, line: 1, rule: "LINT-WV-1", msg: "forwardToAnnotatorDaemon() must auto-boot annotator-daemon.mjs via ensureAnnotatorDaemon()" });
  }
  // 4. Background /open(visible:false) must never hijack activeTabId / desiredVisible / stageRect; /annotate hide must not show panel
  if (!swiftSrc.includes('if (body["visible"] as? Bool) != false') || !swiftSrc.includes("if wantVis {")) {
    found.push({ file: relSwift, line: 1, rule: "LINT-WV-1", msg: "Background /open(visible:false) must not hijack activeTabId, desiredVisible, or stageRect" });
  }
  if (!/if mode != "hide"[\s\S]{0,120}desiredVisible = true/.test(swiftSrc)) {
    found.push({ file: relSwift, line: 1, rule: "LINT-WV-1", msg: "/annotate mode=hide must not set desiredVisible = true" });
  }
  // 5. web-viewer/main.js multi-tab ownership, hot-reload safety, Frame-0 zoom alignment, preload adoption, auto-heal & overflow clamping
  if (mainSrc.includes('shared("web.claimedPanes")') || !mainSrc.includes("const livePaneOwners = new Map()")) {
    found.push({ file: relMain, line: 1, rule: "LINT-WV-1", msg: "Pane ownership must use module-local livePaneOwners Map (never shared('web.claimedPanes') which deadlocks after mod hot-reload)" });
  }
  if (mainSrc.includes('|| allPanes.find((p) => p.mod === "web-viewer")')) {
    found.push({ file: relMain, line: 1, rule: "LINT-WV-1", msg: "Never fall back to an arbitrary background web-viewer pane (causes 2nd tab invisible-panel hijack)" });
  }
  if (!mainSrc.includes("uiZoom: Number(settings()?.zoom) || 1")) {
    found.push({ file: relMain, line: 1, rule: "LINT-WV-1", msg: "computeCurrentRect() must pass uiZoom so Frame-0 stageRect aligns at non-1.0 Herdr zoom" });
  }
  if (!/if \(this\.targetUrl \|\| this\.targetFile\) \{\s*this\.scheduleSync\(cx, false, \{ allowBind: false \}\)/.test(mainSrc)) { // the call in init(), not those of the timer
    found.push({ file: relMain, line: 1, rule: "LINT-WV-1", msg: "init() must call scheduleSync(cx, false, { allowBind: false }) so /open adopts /preload instead of reloading" });
  }
  if (!mainSrc.includes('ep === "/sync" && res?.exists === false') || !mainSrc.includes("ensureTabOpenForCommand")) {
    found.push({ file: relMain, line: 1, rule: "LINT-WV-1", msg: "web-viewer/main.js must auto-heal via /open on exists:false / 404 after daemon restart" });
  }
  if (!mainSrc.includes('id("wv-root").size_full().min_w(0).min_h(0).overflow_hidden()') || !mainSrc.includes('id("wv-bar").h(TOOLBAR_HEIGHT).min_w(0)')) {
    found.push({ file: relMain, line: 1, rule: "LINT-WV-1", msg: "wv-root and wv-bar must clamp min_w(0) and overflow_hidden() so right-side toolbar controls never clip" });
  }
  return found;
}

// LINT-OV-1: Overlay guard coverage, exact backing-pixel backdrop geometry, PNG/0600 hygiene, and animationBehavior=.none
export function checkOverlayBackdropInvariants(repoRoot, swiftSrc = "", wvMainSrc = "", feMainSrc = "") {
  const found = [];
  const relSwift = "overlay/mods/web-viewer/native/herdr-webview.swift";
  if (swiftSrc) {
    if (!swiftSrc.includes("panel.animationBehavior = .none")) {
      found.push({ file: relSwift, line: 1, rule: "LINT-OV-1", msg: "Set panel.animationBehavior = .none in setupPanel() to eliminate cross-space translucent ghost frames on orderOut" });
    }
    if (!swiftSrc.includes("backingScaleFactor")) {
      found.push({ file: relSwift, line: 1, rule: "LINT-OV-1", msg: "Snap computePanelFrame() to panel.backingScaleFactor instead of integer .rounded() to eliminate 1-2px jump at non-1.0 zoom" });
    }
    const bdStart = swiftSrc.indexOf('case "/backdrop":');
    const bdEnd = bdStart >= 0 ? swiftSrc.indexOf('case "/close":', bdStart) : -1;
    const bdBlock = bdStart >= 0 && bdEnd > bdStart ? swiftSrc.slice(bdStart, bdEnd) : "";
    if (!bdBlock.includes("0o600") && !bdBlock.includes("posixPermissions")) {
      found.push({ file: relSwift, line: 1, rule: "LINT-OV-1", msg: "Write sensitive backdrop snapshots with 0600 permissions (and dataRoot 0700) before atomic rename inside /backdrop" });
    }
    if (!bdBlock.includes(".png") || !swiftSrc.includes('name.hasPrefix("backdrop-")')) {
      found.push({ file: relSwift, line: 1, rule: "LINT-OV-1", msg: "Default /backdrop to lossless PNG (0.000 RMSE, smaller than JPEG 0.82) and purge both .png and .jpg orphans" });
    }
    if (!swiftSrc.includes('"transitionSeq"') || !swiftSrc.includes('"panelFrameBackingPx"') || !swiftSrc.includes('"backingScale"')) {
      found.push({ file: relSwift, line: 1, rule: "LINT-OV-1", msg: "Expose transitionSeq, backingScale, and panelFrameBackingPx in /health for live observability" });
    }
  }
  const bdCorePath = path.join(repoRoot, "overlay/mods/web-viewer/backdrop-core.js");
  if (fs.existsSync(bdCorePath)) {
    const bdCoreCode = fs.readFileSync(bdCorePath, "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    if (/\bTIFF\b|:\s*"tiff"/.test(bdCoreCode) || !/return raw === BACKDROP_FORMATS\.JPG \? BACKDROP_FORMATS\.JPG : BACKDROP_FORMATS\.PNG;/.test(bdCoreCode)) {
      found.push({ file: "overlay/mods/web-viewer/backdrop-core.js", line: 1, rule: "LINT-OV-1", msg: "Default resolveBackdropFormat() to PNG and avoid uncompressed TIFF (44.6 MB at 4396x2534 Retina fails in Herdr image() loader)" });
    }
  }
  for (const [rel, src] of [
    ["overlay/mods/web-viewer/main.js", wvMainSrc],
    ["overlay/mods/file-editor/main.js", feMainSrc],
  ]) {
    if (!src) continue;
    if (/image\([^)]*[Bb]ackdropRel[^)]*\)\.size_full\(\)/.test(src)) {
      found.push({ file: rel, line: 1, rule: "LINT-OV-1", msg: "Replace unaligned image(backdropRel).size_full() with computeAlignedBackdropBox() absolute box so backdrop matches NSPanel pixel-for-pixel" });
    }
    if (/(?:cx\.)?sleep\(\s*28\s*\)|sleepFn\(\s*28\s*\)/.test(src)) {
      found.push({ file: rel, line: 1, rule: "LINT-OV-1", msg: "Remove hardcoded sleep(28); the page leaves at once and its picture follows (takePicture)" });
    }
  }
  const modsDir = path.join(repoRoot, "overlay/mods");
  if (fs.existsSync(modsDir)) {
    for (const mod of fs.readdirSync(modsDir).sort()) {
      const dir = path.join(modsDir, mod);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const name of fs.readdirSync(dir).sort()) {
        if (!name.endsWith(".js") || name === "overlay-guard.js" || name === "backdrop-core.js") continue;
        const abs = path.join(dir, name);
        const rel = `overlay/mods/${mod}/${name}`;
        const txt = fs.readFileSync(abs, "utf8");
        if (!/(?:props\(\)\??\.overlay|\bp\?\.overlay\b)/.test(txt)) continue;
        const hasEnter = /\benterOverlay\s*\(/.test(txt);
        const hasLeave = /\bleaveOverlay\s*\(/.test(txt);
        if (!hasEnter || !hasLeave) {
          found.push({
            file: rel,
            line: 1,
            rule: "LINT-OV-1",
            msg: `Mod reads props()?.overlay without calling enterOverlay() and leaveOverlay(); mirror overlay-guard.js via scripts/sync-shared.mjs and register on init/close`,
          });
        }
      }
    }
  }
  return found;
}

// LINT-OV-2: Chrome trigger sites must gate openOverlay() behind openOverlayAfterWebViewHide()
// so a visible native WKWebView NSPanel is captured & hidden BEFORE the popup renders (zero "图一 → 图二" flash).
export function checkPreHideOverlayGateInvariants(repoRoot) {
  const found = [];
  const gatedTriggerFiles = [
    "overlay/mods/tabs-names/main.js",
  ];
  for (const rel of gatedTriggerFiles) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    const src = fs.readFileSync(abs, "utf8");
    const rawMatches = [...src.matchAll(/\bopenOverlay\s*\(/g)];
    if (rawMatches.length > 0) {
      found.push({
        file: rel,
        line: lineAt(src, rawMatches[0].index),
        rule: "LINT-OV-2",
        msg: `Found ${rawMatches.length} raw openOverlay() call(s); route through openOverlayAfterWebViewHide(spec, { cx, shared, setShared, openOverlay }) from ./overlay-gate.js so NSPanel hides BEFORE the popup opens`,
      });
    }
    if (!src.includes("openOverlayAfterWebViewHide")) {
      found.push({
        file: rel,
        line: 1,
        rule: "LINT-OV-2",
        msg: "Must import and call openOverlayAfterWebViewHide() from ./overlay-gate.js",
      });
    }
  }
  for (const rel of ["overlay/mods/file-editor/main.js", "overlay/mods/web-viewer/main.js"]) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    const src = fs.readFileSync(abs, "utf8");
    if (!src.includes("WEB_PANEL_LIVE_KEY") || !src.includes("OVERLAY_PREP_KEY") || !src.includes("OVERLAY_PREP_ACK_KEY")) {
      found.push({
        file: rel,
        line: 1,
        rule: "LINT-OV-2",
        msg: "Host must publish WEB_PANEL_LIVE_KEY and acknowledge OVERLAY_PREP_KEY -> OVERLAY_PREP_ACK_KEY after panel.orderOut(nil) so popups open directly in final state",
      });
    }
  }
  return found;
}

// LINT-PORTABLE-1 & LINT-PORTABLE-2: Pure portable source checker (zero private apps/IDs, zero Apple-Silicon-only terminal-browser hardcoding)
export function checkPortableSource(src, rel, modName = "") {
  const found = [];
  if (src.includes("wlfkazqruz36xvz5fklnhzv6l4")) {
    found.push({ file: rel, line: lineAt(src, src.indexOf("wlfkazqruz36xvz5fklnhzv6l4")), rule: "LINT-PORTABLE-1", msg: "Never hardcode private Magpie artifact IDs in portable Herdr mods" });
  }
  if (modName === "prompt-manager" && /magpie/i.test(src)) {
    found.push({ file: rel, line: 1, rule: "LINT-PORTABLE-1", msg: "prompt-manager must stay 100% local and decoupled from Magpie" });
  }
  if (src.includes("com.citrolabs.ego.lite") || src.includes("com.tencent.codebuddycn")) {
    found.push({ file: rel, line: 1, rule: "LINT-PORTABLE-1", msg: "Never hardcode private app bundle IDs (ego lite / CodeBuddy CN); use config-driven web.externalBrowser or External Apps picker" });
  }
  const privName = src.match(/\b(?:ego\s+lite|codebuddy\s*cn)\b/i);
  if (privName) {
    found.push({ file: rel, line: lineAt(src, privName.index), rule: "LINT-PORTABLE-1", msg: `Never hardcode private app display name "${privName[0]}" in portable mods` });
  }
  if (rel.endsWith(".js")) {
    const mConst = src.match(/const\s+TERMINAL_BROWSER\s*=\s*["']\/opt\/homebrew\/bin\/terminal-browser["']/);
    if (mConst) {
      found.push({ file: rel, line: lineAt(src, mConst.index), rule: "LINT-PORTABLE-2", msg: "Never hardcode /opt/homebrew/bin/terminal-browser; use findTerminalBrowser() across PATH + Apple Silicon + Intel + external fallback" });
    }
    const mTest = src.match(/exec\s*\(\s*["']test["']\s*,\s*\[\s*["']-x["']\s*,\s*["']\/opt\/homebrew\/bin\/terminal-browser["']/);
    if (mTest) {
      found.push({ file: rel, line: lineAt(src, mTest.index), rule: "LINT-PORTABLE-2", msg: "Never probe only /opt/homebrew/bin/terminal-browser; probe PATH + Apple Silicon + Intel" });
    }
    const mArgv = src.match(/argv\s*:\s*\[[^\]]*["']\/opt\/homebrew\/bin\/terminal-browser["']/);
    if (mArgv) {
      found.push({ file: rel, line: lineAt(src, mArgv.index), rule: "LINT-PORTABLE-2", msg: "Never launch hardcoded /opt/homebrew/bin/terminal-browser in argv; use resolved binary with external fallback" });
    }
  }
  return found;
}

// LINT-PORTABLE-3: Installer script structural invariants (scoped daemon pkill, no in-place JS mutation, non-destructive rsync)
export function checkInstallScriptInvariants(src, rel = "install.sh") {
  const found = [];
  for (const m of src.matchAll(/\bpkill\s+-f\s+([^\n|;&]+)/g)) {
    const arg = m[1].trim();
    if (!arg.includes("$TARGET/")) {
      found.push({ file: rel, line: lineAt(src, m.index), rule: "LINT-PORTABLE-3", msg: `Unscoped pkill -f ${arg} can kill parallel test daemons; scope strictly to "$TARGET/mods/$daemon"` });
    }
  }
  if (src.includes("NODE_CANDIDATES")) {
    found.push({ file: rel, line: lineAt(src, src.indexOf("NODE_CANDIDATES")), rule: "LINT-PORTABLE-3", msg: "Do not mutate installed mod JS source via NODE_CANDIDATES regex; use data/herdr-workbench/runtime-env.json + dynamic findNode()" });
  }
  if (src.includes("rsync ") && (!src.includes("rsync -rc") || !src.includes('--exclude="settings.json"') || !src.includes('--exclude="keys.json"'))) {
    found.push({ file: rel, line: lineAt(src, src.indexOf("rsync ")), rule: "LINT-PORTABLE-3", msg: "install.sh must use rsync -rc (prevents unnecessary hot-reloads) and exclude settings.json & keys.json" });
  }
  if (src.includes("find_bin()") && !src.includes(".nvm/versions/node")) {
    found.push({ file: rel, line: lineAt(src, src.indexOf("find_bin()")), rule: "LINT-PORTABLE-3", msg: "install.sh find_bin() must probe NVM/fnm/Volta/mise/asdf node paths for minimal-PATH shells" });
  }
  if (src.includes("herdr-app check") && !src.includes('"$OVERLAY_DIR"/mods/*/')) {
    found.push({ file: rel, line: lineAt(src, src.indexOf("herdr-app check")), rule: "LINT-PORTABLE-3", msg: "install.sh herdr-app check loop must iterate all overlay mods dynamically, not a hardcoded subset" });
  }
  return found;
}

// Repo-wide LINT-TASK-1 pure checker: every `await nextCommand()` loop must wrap dispatch in try/catch
export function checkNextCommandGuards(src, rel = "<inline>") {
  const found = [];
  let idx = 0;
  while ((idx = src.indexOf("await nextCommand()", idx)) >= 0) {
    const lineStart = src.lastIndexOf("\n", idx) + 1;
    if (!/^\s*\/\//.test(src.slice(lineStart, idx))) {
      const forIdx = src.lastIndexOf("for", idx);
      const braceIdx = forIdx >= 0 && idx - forIdx < 160 ? src.indexOf("{", forIdx) : -1;
      const loopBody = braceIdx >= 0 && braceIdx < idx
        ? src.slice(braceIdx, skipBalanced(src, braceIdx, "{", "}"))
        : src.slice(Math.max(0, idx - 120), idx + 240);
      if (!/\btry\s*\{/.test(loopBody)) {
        found.push({ file: rel, line: lineAt(src, idx), rule: "LINT-TASK-1", msg: `${rel} nextCommand() loop must wrap command handling in try/catch` });
      }
    }
    idx += 19;
  }
  return found;
}

// Repo-wide LINT-TASK-2 pure checker: every file calling fetch() must carry timeout protection
export function checkFetchTimeoutGuards(src, rel = "<inline>") {
  const codeNoComments = src.replace(/^\s*\/\/.*$/gm, "");
  if (!/\bfetch\s*\(/.test(codeNoComments)) return [];
  const hasTimeout = src.includes("fetchWithTimeout") || src.includes("Promise.race(") || src.includes("AbortSignal.timeout") || src.includes("AbortController");
  if (hasTimeout) return [];
  const m = /\bfetch\s*\(/.exec(src);
  return [{ file: rel, line: m ? lineAt(src, m.index) : 1, rule: "LINT-TASK-2", msg: `${rel} must guard fetch() calls with Promise.race / fetchWithTimeout / AbortController` }];
}

// Repo-wide LINT-TASK-4 pure checker: forbid top-level unguarded cx.spawn() directly in render()
// (must be inside an if/state-change guard or deferred event callback to prevent QuickJS 1024 host-task leaks).
export function checkUnguardedRenderSpawn(src, rel = "<inline>") {
  const found = [];
  for (const rm of src.matchAll(/\n  render\s*\([^)]*\)\s*\{/g)) {
    const start = rm.index + rm[0].length;
    const nextMethod = src.slice(start).search(/\n  (?:async\s+)?[a-zA-Z_][a-zA-Z0-9_]*\s*\(/);
    const body = nextMethod >= 0 ? src.slice(start, start + nextMethod) : src.slice(start);
    const stripped = stripDeferredCalls(body, { keepSpawn: true });
    // Track brace depth inside render() body; depth === 0 means unconditional top-level statement in render()
    let depth = 0, inStr = null, esc = false;
    for (let i = 0; i < stripped.length; i++) {
      const ch = stripped[i];
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === "\\") { esc = true; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === "/" && stripped[i + 1] === "/") {
        while (i < stripped.length && stripped[i] !== "\n") i++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; continue; }
      if (ch === "{") { depth++; continue; }
      if (ch === "}") { depth = Math.max(0, depth - 1); continue; }
      if (depth === 0 && ch === "c" && stripped.startsWith("cx.spawn(", i)) {
        const lineStart = stripped.lastIndexOf("\n", i) + 1;
        const linePrefix = stripped.slice(lineStart, i);
        if (!/\bif\s*\(/.test(linePrefix) && !/&&\s*$/.test(linePrefix.trimEnd())) {
          found.push({
            file: rel,
            line: lineAt(src, start + i),
            rule: "LINT-TASK-4",
            msg: "Unconditional cx.spawn() at top level of render() causes QuickJS 1024 host-task leaks; guard with state-change/single-flight check or move to init()/event handler",
          });
        }
      }
    }
  }
  return found;
}

// Repo-wide LINT-GPUI-4 pure checker: inspect 5th arg (rangeFn) of every v_virtual_list() call for inline event handlers
export function checkVirtualListInlineHandlers(src, rel = "<inline>") {
  const found = [];
  const evRe = /\.(on_click|on_mouse_down|on_mouse_up|on_hover|on_key_down|on_scroll_wheel)\s*\(/;
  for (const m of src.matchAll(/\bv_virtual_list\s*\(/g)) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = skipBalanced(src, openIdx, "(", ")");
    const callBody = src.slice(openIdx + 1, Math.max(openIdx + 1, closeIdx - 1));
    const bad = evRe.exec(callBody);
    if (bad) {
      found.push({
        file: rel,
        line: lineAt(src, openIdx + 1 + bad.index),
        rule: "LINT-GPUI-4",
        msg: `v_virtual_list() range builder must not attach inline ${bad[0]} (GPUI throws during layout pass -> blank list)`,
      });
    }
  }
  return found;
}

// Pure checker for LINT-GPUI-8: walks synchronous class method call graph from render()
// while ignoring deferred event/async callbacks (.on_*, .on, cx.spawn, cx.timer, (e, cx) => / cx => handlers).
function isDeferredDotCall(name, keepSpawn = false) {
  return name === "on" || (!keepSpawn && name === "spawn") || name === "timer" || name.startsWith("on_");
}

function skipBalanced(body, startIdx, openCh, closeCh) {
  let depth = 0, inStr = null, esc = false, j = startIdx;
  const n = body.length;
  for (; j < n; j++) {
    const ch = body[j];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; continue; }
    if (ch === openCh) depth++;
    else if (ch === closeCh) { depth--; if (depth === 0) return j + 1; }
  }
  return n;
}

function stripDeferredCalls(body, { keepSpawn = false } = {}) {
  let out = "";
  let i = 0;
  const n = body.length;
  while (i < n) {
    // 1. Deferred method calls: .on_*(...), .on(...), .spawn(...), .timer(...)
    if (body[i] === ".") {
      const m = /^\.([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/.exec(body.slice(i));
      if (m && isDeferredDotCall(m[1], keepSpawn)) {
        const end = skipBalanced(body, i + m[0].length - 1, "(", ")");
        out += body.slice(i, end).replace(/[^\n]/g, " ");
        i = end;
        continue;
      }
    }
    // 2. Deferred event-handler arrow functions passed to button/action helpers:
    //    `cx => ...` or `(cx) => ...` or `(_e, cx) => ...` or `(e, cx) => ...`
    if (body[i] === "(" || (body[i] === "c" && body[i + 1] === "x")) {
      const m = /^(?:cx|\(\s*(?:(?:_?e|_?ev|event)\s*,\s*)?cx\s*\))\s*=>\s*/.exec(body.slice(i));
      if (m) {
        const afterArrow = i + m[0].length;
        let end = afterArrow;
        if (body[afterArrow] === "{") {
          end = skipBalanced(body, afterArrow, "{", "}");
        } else {
          // Expression arrow: scan until matching ')' or ',' at depth 0
          let depth = 0, inStr = null, esc = false;
          for (let j = afterArrow; j < n; j++) {
            const ch = body[j];
            if (inStr) {
              if (esc) { esc = false; continue; }
              if (ch === "\\") { esc = true; continue; }
              if (ch === inStr) inStr = null;
              continue;
            }
            if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; continue; }
            if (ch === "(" || ch === "[" || ch === "{") depth++;
            else if (ch === ")" || ch === "]" || ch === "}") {
              if (depth === 0) { end = j; break; }
              depth--;
            } else if (ch === "," && depth === 0) {
              end = j;
              break;
            }
            end = j + 1;
          }
        }
        out += body.slice(i, end).replace(/[^\n]/g, " ");
        i = end;
        continue;
      }
    }
    out += body[i++];
  }
  return out;
}

export function checkRenderStateCreation(src, rel = "<inline>") {
  const found = [];
  const classMatches = [...src.matchAll(/(?:^|\n)(?:export\s+(?:default\s+)?)?class\s+[a-zA-Z_$][a-zA-Z0-9_$]*(?:\s+extends\s+[a-zA-Z_$][a-zA-Z0-9_$]*)?\s*\{/g)];
  for (let ci = 0; ci < classMatches.length; ci++) {
    const clsIdx = classMatches[ci].index;
    const nextClsIdx = ci + 1 < classMatches.length ? classMatches[ci + 1].index : src.length;
    const clsBody = src.slice(clsIdx, nextClsIdx);
    const methodRe = /\n  (?:async\s+)?([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\([^)]*\)\s*\{/g;
    const mList = [...clsBody.matchAll(methodRe)];
    const methods = new Map();
    for (let mi = 0; mi < mList.length; mi++) {
      const name = mList[mi][1];
      if (name === "if" || name === "for" || name === "while" || name === "switch" || name === "catch") continue;
      const start = mList[mi].index + mList[mi][0].length;
      const end = mi + 1 < mList.length ? mList[mi + 1].index : clsBody.length;
      methods.set(name, { start, body: clsBody.slice(start, end) });
    }
    if (!methods.has("render")) continue;

    // BFS synchronous call graph from render()
    const visited = new Set(["render"]);
    const queue = [{ name: "render", chain: ["render"] }];
    while (queue.length > 0) {
      const { name, chain } = queue.shift();
      const entry = methods.get(name);
      if (!entry) continue;
      const syncBody = stripDeferredCalls(entry.body);
      for (const m of syncBody.matchAll(/\b(InputState|TextareaState|EditorState|ScrollHandle|VirtualListScrollHandle)\.new\s*\(/g)) {
        const lineStart = syncBody.lastIndexOf("\n", m.index) + 1;
        if (/^\s*\/\//.test(syncBody.slice(lineStart, m.index))) continue;
        found.push({
          file: rel,
          line: lineAt(src, clsIdx + entry.start + m.index),
          rule: "LINT-GPUI-8",
          msg: `${m[1]}.new() cannot run during render() (via ${chain.join(" -> ")}); pre-allocate in init() or create in an event handler`,
        });
      }
      for (const m of syncBody.matchAll(/\bthis\.([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g)) {
        const callee = m[1];
        if (!visited.has(callee) && methods.has(callee)) {
          visited.add(callee);
          queue.push({ name: callee, chain: [...chain, callee] });
        }
      }
    }
  }
  return found;
}

const isCli = process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const { violations: found, modCount } = runLint();
  if (found.length > 0) {
    console.error(`[INVARIANT LINT FAILED] Found ${found.length} violation(s):`);
    for (const v of found) console.error("  - " + v);
    process.exit(1);
  }
  console.log(`[INVARIANT LINT PASS] 0 violations across ${modCount} mods.`);
}
