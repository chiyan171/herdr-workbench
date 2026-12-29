#!/usr/bin/env node
// Zero-dependency deterministic repository AI-readiness audit & ratchet CLI (<200ms).
// Replaces mechanical prose from P-01 / P-21 / P-39 / P-40 / P-41 with executable checks.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SHARED_MIRRORS } from "./sync-shared.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SKIP_DIRS = new Set([".git", "node_modules", ".next", ".nuxt", ".cache", ".turbo", ".venv", "__pycache__"]);
const NOISE_DIR_RE = /(?:^|\/)(?:dist|build|out|vendor|archive|archives|backup|backups|old|legacy|tmp|temp|coverage|\.backup)(?:\/|$)/i;
const NOISE_FILE_RE = /(?:\.min\.(?:js|css|mjs)|\.map|\.bak(?:\.\d+)?|\.orig|~)$/i;
const CODE_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx)$/i;
const DOC_BASENAMES = new Set(["AGENTS.md", "CLAUDE.md", "CURSOR.md", ".cursorrules", "README.md", "GEMINI.md"]);
const ROOT_INSTRUCTION_NAMES = new Set(["AGENTS.md", "CLAUDE.md", "CURSOR.md", ".cursorrules", "GEMINI.md"]);

// Copies the mods must each have, and names every mod uses.
const KNOWN_DUPLICATES = new Set([
  ...SHARED_MIRRORS.map((g) => path.basename(g.source)),
  "main.js",
  "menu.js",
  "ops.js",
  "naming.js",
  "core.js",
  "mod.json",
  "index.js",
  "index.ts",
]);

function walkFiles(rootDir) {
  const out = [];
  function visit(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        const relDir = path.relative(rootDir, abs).split(path.sep).join("/");
        if (relDir === ".claude/worktrees") continue;
        visit(abs);
      } else if (ent.isFile()) {
        const rel = path.relative(rootDir, abs).split(path.sep).join("/");
        let size = 0;
        try {
          size = fs.statSync(abs).size;
        } catch {}
        out.push({ abs, rel, name: ent.name, size });
      }
    }
  }
  visit(rootDir);
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

function lineAt(src, idx) {
  let lines = 1;
  for (let i = 0; i < idx; i++) {
    if (src.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

function isBenignCleanupCatch(src, catchIdx) {
  // Single-line best-effort cleanup like `try { fs.unlinkSync(...); } catch {}`
  const lineStart = src.lastIndexOf("\n", catchIdx) + 1;
  const lineEnd = src.indexOf("\n", catchIdx);
  const line = src.slice(lineStart, lineEnd === -1 ? src.length : lineEnd);
  if (/\btry\s*\{[^}]*(?:unlinkSync|rmSync|rmdirSync|copyFileSync|kill|close|abort|focus|blur|stop|disconnect)\b[^}]*\}\s*catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(line)) {
    return true;
  }
  return false;
}

export function auditRepo(rootDir = DEFAULT_ROOT) {
  const startedAt = Date.now();
  const absRoot = path.resolve(rootDir);
  const files = walkFiles(absRoot);

  // 1. Unstructured Agent-Facing Docs Inventory
  const docs = [];
  let oversizedWarn = 0;
  let oversizedError = 0;
  for (const f of files) {
    const isAgentDoc = DOC_BASENAMES.has(f.name)
      || (/\.md$/i.test(f.name) && (/^(?:docs|\.github|\.cursor)\//i.test(f.rel) || !f.rel.includes("/")));
    if (!isAgentDoc) continue;
    let lines = 0;
    try {
      lines = fs.readFileSync(f.abs, "utf8").split("\n").length;
    } catch {}
    const isRootInstruction = ROOT_INSTRUCTION_NAMES.has(f.name);
    let status = "ok";
    if (isRootInstruction && f.size > 32768) {
      status = "error_truncation_risk";
      oversizedError++;
    } else if (isRootInstruction && f.size > 22000) {
      status = "warn_near_limit";
      oversizedWarn++;
    }
    docs.push({ path: f.rel, bytes: f.size, lines, isRootInstruction, status });
  }

  // 2. Input Noise & Duplicate Basename Audit
  let activeCount = 0, activeBytes = 0, noiseCount = 0, noiseBytes = 0;
  const byBasename = new Map();
  for (const f of files) {
    const isNoise = NOISE_DIR_RE.test(f.rel) || NOISE_FILE_RE.test(f.name);
    if (isNoise) {
      noiseCount++;
      noiseBytes += f.size;
    } else {
      activeCount++;
      activeBytes += f.size;
      if (CODE_EXT_RE.test(f.name) && !KNOWN_DUPLICATES.has(f.name)) {
        const list = byBasename.get(f.name) || [];
        list.push(f.rel);
        byBasename.set(f.name, list);
      }
    }
  }
  const duplicateFilenames = [];
  for (const [name, paths] of byBasename.entries()) {
    if (paths.length > 1) duplicateFilenames.push({ name, count: paths.length, paths });
  }
  duplicateFilenames.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));

  // 3. Code-Weeding / Suppression Inventory (P-21)
  const suppressions = [];
  const todoMarkers = [];
  const silentCatches = [];
  for (const f of files) {
    if (!CODE_EXT_RE.test(f.name) || NOISE_DIR_RE.test(f.rel) || NOISE_FILE_RE.test(f.name)) continue;
    // Skip self-definition lines inside this audit script
    if (f.rel === "scripts/repo-ai-audit.mjs") continue;
    let src;
    try {
      src = fs.readFileSync(f.abs, "utf8");
    } catch {
      continue;
    }
    for (const m of src.matchAll(/\b(?:eslint-disable(?:-next-line|-line)?|@ts-ignore|@ts-expect-error|@ts-nocheck)\b/g)) {
      suppressions.push({ path: f.rel, line: lineAt(src, m.index), marker: m[0] });
    }
    for (const m of src.matchAll(/\/\/[^\n]*\b(TODO|FIXME|HACK|WORKAROUND)\b/g)) {
      todoMarkers.push({ path: f.rel, line: lineAt(src, m.index), marker: m[1] });
    }
    for (const m of src.matchAll(/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g)) {
      if (isBenignCleanupCatch(src, m.index)) continue;
      silentCatches.push({ path: f.rel, line: lineAt(src, m.index) });
    }
  }

  // 4. Test Hygiene & Orphan Test Check (P-41)
  const testFiles = files
    .filter((f) => !NOISE_DIR_RE.test(f.rel) && /\.(?:test|spec)\.(?:m?js|ts)$/.test(f.rel))
    .map((f) => f.rel);

  let runnerConfigText = "";
  for (const cfgRel of ["package.json", "AGENTS.md", ".github/workflows/ci.yml", "install.sh"]) {
    const cfgAbs = path.join(absRoot, cfgRel);
    if (fs.existsSync(cfgAbs)) {
      try { runnerConfigText += "\n" + fs.readFileSync(cfgAbs, "utf8"); } catch {}
    }
  }
  const hasWildcardTests = /tests\/\*\.test\.mjs|tests\/\*\.property\.test\.mjs|node\s+--test\b/.test(runnerConfigText);
  const orphanTests = [];
  for (const tf of testFiles) {
    const coveredByWildcard = hasWildcardTests && /^tests\/[^/]+\.test\.mjs$/.test(tf);
    const mentionedExplicitly = runnerConfigText.includes(tf) || runnerConfigText.includes(path.basename(tf));
    if (!coveredByWildcard && !mentionedExplicitly) {
      orphanTests.push(tf);
    }
  }

  const totalBytes = activeBytes + noiseBytes;
  const noiseRatioPct = totalBytes > 0 ? Number(((noiseBytes / totalBytes) * 100).toFixed(2)) : 0;

  return {
    root: absRoot,
    elapsedMs: Date.now() - startedAt,
    docs: {
      count: docs.length,
      totalBytes: docs.reduce((s, d) => s + d.bytes, 0),
      oversizedWarn,
      oversizedError,
      files: docs,
    },
    noise: {
      activeCount,
      activeBytes,
      noiseCount,
      noiseBytes,
      noiseRatioPct,
      duplicateFilenames,
    },
    weeding: {
      suppressionsCount: suppressions.length,
      todoMarkersCount: todoMarkers.length,
      silentCatchesCount: silentCatches.length,
      suppressions,
      todoMarkers,
      silentCatches,
    },
    tests: {
      count: testFiles.length,
      orphanCount: orphanTests.length,
      files: testFiles,
      orphanTests,
    },
    metrics: {
      oversizedDocs: oversizedWarn + oversizedError,
      suppressions: suppressions.length,
      todoMarkers: todoMarkers.length,
      silentCatches: silentCatches.length,
      orphanTests: orphanTests.length,
      duplicateFilenames: duplicateFilenames.length,
    },
  };
}

export function evaluateRatchet(report, baseline) {
  const regressions = [];
  const improvements = [];
  const keys = ["oversizedDocs", "suppressions", "todoMarkers", "silentCatches", "orphanTests", "duplicateFilenames"];
  for (const k of keys) {
    const cur = Number(report.metrics?.[k] ?? 0);
    const base = Number(baseline?.[k] ?? 0);
    if (cur > base) {
      regressions.push({ metric: k, baseline: base, current: cur, delta: cur - base });
    } else if (cur < base) {
      improvements.push({ metric: k, baseline: base, current: cur, delta: cur - base });
    }
  }
  return { ok: regressions.length === 0, regressions, improvements };
}

function parseArgs(argv) {
  const args = { root: DEFAULT_ROOT, json: false, ratchet: null, updateRatchet: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") args.json = true;
    else if (a === "--root" && argv[i + 1]) args.root = path.resolve(argv[++i]);
    else if (a === "--ratchet" && argv[i + 1]) args.ratchet = path.resolve(argv[++i]);
    else if (a === "--update-ratchet" && argv[i + 1]) args.updateRatchet = path.resolve(argv[++i]);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = auditRepo(args.root);

  if (args.updateRatchet) {
    fs.mkdirSync(path.dirname(args.updateRatchet), { recursive: true });
    fs.writeFileSync(args.updateRatchet, JSON.stringify({ updatedAt: new Date().toISOString(), ...report.metrics }, null, 2) + "\n", "utf8");
  }

  let ratchetResult = null;
  if (args.ratchet) {
    const baseline = JSON.parse(fs.readFileSync(args.ratchet, "utf8"));
    ratchetResult = evaluateRatchet(report, baseline);
    report.ratchet = ratchetResult;
  }

  if (args.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    console.log(`[REPO AI AUDIT] ${report.root} (${report.elapsedMs}ms)`);
    console.log(`  Docs: ${report.docs.count} files, ${report.docs.totalBytes} B (warn=${report.docs.oversizedWarn}, err=${report.docs.oversizedError})`);
    console.log(`  Noise: active=${report.noise.activeCount} (${report.noise.activeBytes} B), noise=${report.noise.noiseCount} (${report.noise.noiseBytes} B, ${report.noise.noiseRatioPct}%), dupNames=${report.noise.duplicateFilenames.length}`);
    console.log(`  Weeding: suppressions=${report.weeding.suppressionsCount}, todo/hack=${report.weeding.todoMarkersCount}, silentCatches=${report.weeding.silentCatchesCount}`);
    console.log(`  Tests: total=${report.tests.count}, orphans=${report.tests.orphanCount}`);
    if (ratchetResult) {
      if (ratchetResult.ok) {
        console.log(`  Ratchet: PASS (improvements=${ratchetResult.improvements.length})`);
      } else {
        console.error(`  Ratchet: FAIL (${ratchetResult.regressions.length} regression(s))`);
        for (const r of ratchetResult.regressions) {
          console.error(`    - ${r.metric}: baseline=${r.baseline} -> current=${r.current} (+${r.delta})`);
        }
      }
    }
  }

  if (report.docs.oversizedError > 0 || (ratchetResult && !ratchetResult.ok)) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
