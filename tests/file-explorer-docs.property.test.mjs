import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mulberry32 } from "./fuzz-rng.mjs";
import { relativeToRoots } from "../overlay/mods/file-editor/edit.js";
import {
  DOC_CATEGORIES,
  DOCVIEW_EXT,
  SOURCE_EDITABLE_EXT,
  MAX_DOCS,
  RECENT_FALLBACK_LIMIT,
  MIN_DIRTY_COOLDOWN_MS,
  STALE_TTL_MS,
  docCategory,
  parseDocList,
  countByCategory,
  sortComparator,
  filterAndScoreDocs,
  buildDocRows,
  formatSize,
  formatRelativeTime,
  toggleFav,
  recordRecent,
  remapFavs,
  pruneFavs,
  remapRecents,
  pruneRecents,
  computeRelativePath,
  ancestorDirs,
  resolveActiveFileEntry,
  trimProjectStore,
  scanDocuments,
  normalizeIndex,
  buildIndexFromItems,
  computeViewCounts,
  buildDocRowPlan,
  rowKey,
  rowMeta,
  shouldRefreshIndex,
} from "../overlay/mods/file-explorer/docs.js";
import { indexDirectoryAsync, indexDirectorySync } from "../overlay/mods/file-explorer/doc-index.mjs";
import {
  DOCVIEW_EXT as CORE_DOCVIEW_EXT,
  FAST_SHEETS,
  LEGACY_SHEETS,
  DELIMITED,
  FAST_DOCS,
  LEGACY_OFFICE,
  IMAGES,
} from "../overlay/mods/docview/core.js";

const execFileAsync = promisify(execFile);

async function nodeExec(bin, args, opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd: opts.cwd,
      timeout: opts.timeout ?? 10000,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? err.message ?? ""),
    };
  }
}

// I1: Classification totality, pairwise disjointness, case-insensitivity, Office lock & non-doc rejection
test("D1 [I1]: docCategory is total & pairwise disjoint across all 6 categories and rejects non-docs & Office locks", () => {
  const seenExts = new Set();
  for (const cat of DOC_CATEGORIES) {
    if (!cat.exts) continue;
    for (const ext of cat.exts) {
      assert.ok(!seenExts.has(ext), `duplicate extension ${ext} across categories`);
      seenExts.add(ext);
      assert.equal(docCategory(`dir/file.${ext}`), cat.id);
      assert.equal(docCategory(`DIR/FILE.${ext.toUpperCase()}`), cat.id);
    }
  }
  for (const bad of ["src/main.js", "a.ts", "b.py", "c.json", "Makefile", ".gitignore", "dir/", "~$Report.xlsx", "a/~$Draft.docx", ""]) {
    assert.equal(docCategory(bad), null, `non-doc ${bad} must map to null`);
  }
});

// I2: Conservation invariant + fav/recent intersection prevents stale deleted-file counts
test("D2 [I2]: countByCategory satisfies conservation and intersects favSet/recentList with existing docs", () => {
  const exts = ["md", "docx", "pptx", "xlsx", "csv", "html", "pdf", "png", "svg", "heic", "js", "py"];
  let seed = 42;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000);
  const lines = [];
  for (let i = 0; i < 600; i++) {
    const ext = exts[Math.floor(rand() * exts.length)];
    lines.push(`${1700000000 + i}\t${i * 100}\t./dir${i % 13}/file_${i}.${ext}`);
  }
  const { items } = parseDocList(lines.join("\0"));
  // Include deleted ghost paths in favSet & recentList — must NOT inflate counts!
  const favSet = new Set([items[0].path, items[1].path, "deleted/ghost.md", "gone/old.xlsx"]);
  const recentList = [{ path: items[2].path, at: 500 }, { path: "deleted/ghost.pdf", at: 900 }];
  const counts = countByCategory(items, { favSet, recentList });
  assert.equal(counts.all, items.length);
  assert.equal(counts.md + counts.office + counts.sheet + counts.html + counts.pdf + counts.image, counts.all);
  assert.equal(counts.fav, 2, "deleted favs must not inflate fav count");
  assert.equal(counts.recent, 1, "deleted recents must not inflate recent count");

  // Empty recentList falls back to min(items.length, RECENT_FALLBACK_LIMIT)
  const fallbackCounts = countByCategory(items, { favSet: new Set(), recentList: [] });
  assert.equal(fallbackCounts.recent, Math.min(items.length, RECENT_FALLBACK_LIMIT));
});

// I3 & I9: NUL-delimited metadata parsing with special characters + unique virtual list keys
test("D3 [I3/I9]: parseDocList handles NUL records with CJK/spaces/quotes/newlines and buildDocRows guarantees unique keys", () => {
  const special = [
    "1765000100\t4096\t./notes/设计 方案 (v2).md",
    "1765000100\t4096\t././notes/设计 方案 (v2).md", // duplicate
    "1765000200\t81920\treports/2026 '财报' & 预算.xlsx",
    "1765000300\t1200\toutputs/line1\nline2.html", // embedded newline preserved by NUL delimiter!
    "1765000400\t500\tsrc/ignored.js",
    "1765000500\t500\t~$lock.docx",
  ].join("\0");

  const { items, truncated } = parseDocList(special, 100);
  assert.equal(truncated, false);
  assert.equal(items.length, 3);
  const xl = items.find((x) => x.ext === "xlsx");
  assert.equal(xl.mtime, 1765000200);
  assert.equal(xl.size, 81920);
  assert.ok(items.some((x) => x.path === "outputs/line1\nline2.html"));

  for (const category of ["all", "fav", "recent", "md", "sheet"]) {
    const rows = buildDocRows(items, {
      category,
      favSet: new Set([xl.path]),
      recentList: [{ path: xl.path, at: 1000 }],
      collapsed: new Set(["md"]),
    });
    const keys = rows.map((r) => r.key);
    assert.equal(new Set(keys).size, keys.length, `duplicate keys in category=${category}`);
  }
});

// I4: Strict weak ordering (antisymmetry, transitivity, determinism, NaN-safety) across all sort modes
test("D4 [I4]: sortComparator is antisymmetric, transitive, deterministic, and NaN-safe across all sortBy x sortDir", () => {
  let seed = 99;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000);
  const items = Array.from({ length: 60 }, (_, i) => ({
    path: `d${i % 5}/doc_${i % 15}_${i}.md`,
    name: `doc_${i % 15}_${i}.md`,
    nameLower: `doc_${i % 15}_${i}.md`,
    pathLower: `d${i % 5}/doc_${i % 15}_${i}.md`,
    mtime: i % 10 === 0 ? 0 : Math.floor(rand() * 1000000),
    size: i % 7 === 0 ? 0 : Math.floor(rand() * 500000),
  }));
  for (const by of ["mtime", "name", "size"]) {
    for (const dir of ["asc", "desc"]) {
      const cmp = sortComparator(by, dir);
      const sorted = items.slice().sort(cmp);
      for (let i = 0; i < sorted.length; i++) {
        assert.equal(cmp(sorted[i], sorted[i]), 0);
        for (let j = i + 1; j < sorted.length; j++) {
          const ab = cmp(sorted[i], sorted[j]);
          const ba = cmp(sorted[j], sorted[i]);
          assert.ok(Number.isFinite(ab) && ab < 0, `total order broken for ${by}/${dir}`);
          assert.equal(ab, -ba, `antisymmetry broken for ${by}/${dir}`);
        }
      }
    }
  }
});

// I5: 100% Format Opening Completeness — ZERO dead extensions!
test("D5 [I5]: every extension in DOC_CATEGORIES has an explicit working opener & docview handler (zero dead formats)", () => {
  assert.equal(DOCVIEW_EXT.source, CORE_DOCVIEW_EXT.source, "file-explorer and docview DOCVIEW_EXT must stay in sync");
  const docviewHandled = (ext) =>
    ext === "pdf" || FAST_SHEETS.has(ext) || LEGACY_SHEETS.has(ext) || DELIMITED.has(ext) || FAST_DOCS.has(ext) || LEGACY_OFFICE.has(ext) || IMAGES.has(ext);

  for (const cat of DOC_CATEGORIES) {
    if (!cat.exts) continue;
    for (const ext of cat.exts) {
      const sample = `dir/test.${ext}`;
      if (cat.id === "md") {
        assert.ok(!DOCVIEW_EXT.test(sample), `md ext .${ext} must route to file-editor`);
      } else if (cat.id === "html") {
        assert.ok(!DOCVIEW_EXT.test(sample), `html ext .${ext} must route to terminal-browser`);
        assert.ok(SOURCE_EDITABLE_EXT.test(sample), `html ext .${ext} must allow Open Source in Editor`);
      } else {
        assert.ok(DOCVIEW_EXT.test(sample), `${cat.id} ext .${ext} must route to docview`);
        assert.ok(docviewHandled(ext), `${cat.id} ext .${ext} must be handled in docview/engine.js (no Binary fallback!)`);
      }
    }
  }
  // SVG, CSV, TSV, HTML must all support Open Source in Editor
  for (const ext of ["html", "htm", "csv", "tsv", "svg"]) {
    assert.ok(SOURCE_EDITABLE_EXT.test(`a.${ext}`));
  }
});

// I7: Favorites & Recents coherence on toggle, rename (file & parent dir), trash, and LRU cap
test("D6 [I7]: favorites & recents maintain coherence across toggle, file/folder rename, trash, and LRU caps", () => {
  let favs = [];
  favs = toggleFav(favs, "notes/a.md");
  favs = toggleFav(favs, "notes/b.xlsx");
  assert.deepEqual(favs, ["notes/b.xlsx", "notes/a.md"]);
  favs = toggleFav(favs, "notes/a.md");
  assert.deepEqual(favs, ["notes/b.xlsx"]);
  favs = toggleFav(favs, "docs/sub/spec.pdf");

  // Folder rename remaps nested paths cleanly without duplicates
  favs = remapFavs(favs, "docs", "archive/docs");
  assert.ok(favs.includes("archive/docs/sub/spec.pdf"));
  assert.ok(!favs.includes("docs/sub/spec.pdf"));

  // Trash folder prunes all nested paths
  favs = pruneFavs(favs, "archive");
  assert.deepEqual(favs, ["notes/b.xlsx"]);

  // Recents deduplication, ordering, rename & prune
  let rec = [];
  rec = recordRecent(rec, "a.md", 100);
  rec = recordRecent(rec, "b/c.pdf", 200);
  rec = recordRecent(rec, "a.md", 300);
  assert.deepEqual(rec.map((r) => [r.path, r.at]), [["a.md", 300], ["b/c.pdf", 200]]);
  rec = remapRecents(rec, "b", "x");
  assert.equal(rec[1].path, "x/c.pdf");
  rec = pruneRecents(rec, "x");
  assert.equal(rec.length, 1);

  // Project store LRU cap
  const big = {};
  for (let i = 0; i < 60; i++) big[`p${i}`] = [i];
  const trimmed = trimProjectStore(big, 40);
  assert.equal(Object.keys(trimmed).length, 40);
  assert.ok("p59" in trimmed && !("p0" in trimmed));

  // Metadata formatters
  assert.equal(formatSize(0), "0 B");
  assert.equal(formatSize(1536), "1.5 KB");
  assert.equal(formatSize(5 * 1024 * 1024), "5.0 MB");
  assert.equal(formatRelativeTime(1000, 1020 * 1000), "刚刚");
  assert.equal(formatRelativeTime(1000, (1000 + 300) * 1000), "5分钟前");
  assert.equal(formatRelativeTime(0, 1000 * 1000), "");
});

// Performance & Synthetic Workspace Benchmarks (100x faster verification)
test("D7 [Perf]: 8,000-doc sort+filter < 40 ms and synthetic multi-dir workspace scan < 500 ms with mtime/size", { skip: process.platform === "win32" && "POSIX sh scan fallback (Windows doc-index.mjs covered by WR7)" }, async () => {
  const catExts = DOC_CATEGORIES.filter((c) => c.exts).map((c) => c.exts[0]);
  const bigRecs = [];
  for (let i = 0; i < 8000; i++) {
    bigRecs.push(`${1760000000 + i}\t${1024 + (i % 50000)}\tprojects/area_${i % 25}/report_${i}.${catExts[i % catExts.length]}`);
  }
  const { items } = parseDocList(bigRecs.join("\0"), MAX_DOCS);
  assert.equal(items.length, 8000);

  const t0 = performance.now();
  const rows = buildDocRows(items, { category: "all", query: "report_77", sortBy: "mtime", sortDir: "desc" });
  const dt = performance.now() - t0;
  assert.ok(rows.length > 0);
  assert.ok(dt < 40, `8,000-doc filter+sort took ${dt.toFixed(1)} ms (limit 40 ms)`);

  // Synthetic workspace with 300 documents across 10 nested directories
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-docs-ws-"));
  try {
    for (let d = 0; d < 10; d++) {
      const sub = path.join(ws, `group_${d}`);
      fs.mkdirSync(sub, { recursive: true });
      for (let i = 0; i < 30; i++) {
        const ext = catExts[(d * 30 + i) % catExts.length];
        fs.writeFileSync(path.join(sub, `doc_${d}_${i}.${ext}`), `sample ${d}-${i}`);
      }
    }
    const s0 = performance.now();
    const recScan = await scanDocuments(ws, null, nodeExec);
    const sdt = performance.now() - s0;
    assert.equal(recScan.items.length, 300);
    assert.ok(recScan.items.filter((x) => x.mtime > 0).length / recScan.items.length > 0.99, "expected >99% mtime populated");
    assert.ok(sdt < 500, `workspace scan took ${sdt.toFixed(1)} ms (limit 500 ms)`);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  // Empty 0-match scan (rg exit 1) must NOT throw
  const empty = await scanDocuments("/tmp", null, async () => ({ code: 1, stdout: "", stderr: "" }));
  assert.equal(empty.items.length, 0);
});

// I10 & I13: SWR cooldown policy blocks reload storms on clicks/watches, deduplicates inFlight, allows explicit force
test("D8 [I10/I13]: shouldRefreshIndex enforces SWR cooldown, deduplicates inFlight, and never reloads on normal clicks", () => {
  const now = 1_000_000;
  // Unscanned entry refreshes once
  assert.equal(shouldRefreshIndex({ index: { ts: 0 }, scannedAt: 0, inFlight: null }, now), true);
  // In-flight deduplicates everything including force
  assert.equal(shouldRefreshIndex({ index: { ts: now }, scannedAt: now, inFlight: Promise.resolve() }, now, { force: true }), false);
  // Fresh cache: normal click (force=false, dirty=false) NEVER refreshes
  assert.equal(shouldRefreshIndex({ index: { ts: now - 5000 }, scannedAt: now - 5000, inFlight: null }, now), false);
  // Watcher jitter within 15s cooldown NEVER triggers rescan
  assert.equal(shouldRefreshIndex({ index: { ts: now - 5000 }, scannedAt: now - 5000, inFlight: null }, now, { dirty: true }), false);
  // Watcher after 15s cooldown allows quiet background refresh
  assert.equal(shouldRefreshIndex({ index: { ts: now - MIN_DIRTY_COOLDOWN_MS }, scannedAt: now - MIN_DIRTY_COOLDOWN_MS, inFlight: null }, now, { dirty: true }), true);
  // Stale TTL after 120s allows quiet background refresh
  assert.equal(shouldRefreshIndex({ index: { ts: now - STALE_TTL_MS }, scannedAt: now - STALE_TTL_MS, inFlight: null }, now), true);
  // Explicit force (↻ button) always refreshes when not inFlight
  assert.equal(shouldRefreshIndex({ index: { ts: now - 100 }, scannedAt: now - 100, inFlight: null }, now, { force: true }), true);
});

// I11 & I12: Off-thread doc-index.mjs CLI + Int32Array zero-sort buildDocRowPlan < 8 ms with unique keys
test("D9 [I11/I12]: doc-index.mjs writes atomic v2 cache and buildDocRowPlan switches docs in <8 ms with unique keys", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doc-index-test-"));
  const ws = path.join(tmp, "ws");
  const catExts = DOC_CATEGORIES.filter((c) => c.exts).map((c) => c.exts[0]);
  try {
    for (let d = 0; d < 12; d++) {
      const sub = path.join(ws, `dir_${d}`);
      fs.mkdirSync(sub, { recursive: true });
      for (let i = 0; i < 30; i++) {
        const ext = catExts[(d * 30 + i) % catExts.length];
        fs.writeFileSync(path.join(sub, `item_${d}_${i}.${ext}`), "x".repeat(50 + i));
      }
    }
    const outJson = path.join(tmp, "workstation.json");
    const docIndexScript = fileURLToPath(new URL("../overlay/mods/file-explorer/doc-index.mjs", import.meta.url));
    const r = await nodeExec(process.execPath, [
      docIndexScript,
      ws,
      outJson,
      String(MAX_DOCS),
    ]);
    assert.equal(r.code, 0, r.stderr);
    const parsed = normalizeIndex(JSON.parse(fs.readFileSync(outJson, "utf8")));
    assert.equal(parsed.items.length, 360);
    assert.equal(parsed.counts.all, parsed.items.length);
    assert.equal(parsed.byName.length, parsed.items.length);
    assert.equal(parsed.bySize.length, parsed.items.length);

    // O(fav+recent) computeViewCounts (< 5 ms)
    const favList = [parsed.items[0][0], parsed.items[1][0], "nonexistent/ghost.md"];
    const recentList = [{ path: parsed.items[2][0], at: Date.now() }];
    const c0 = performance.now();
    const vc = computeViewCounts(parsed, { favList, recentList });
    const cdt = performance.now() - c0;
    assert.equal(vc.fav, 2);
    assert.equal(vc.recent, 1);
    assert.ok(cdt < 5, `computeViewCounts took ${cdt.toFixed(2)} ms`);

    // Zero-sort switching across sort modes & categories must be < 8 ms each!
    for (const [category, sortBy, sortDir] of [
      ["all", "mtime", "desc"],
      ["all", "mtime", "asc"],
      ["all", "name", "asc"],
      ["all", "size", "desc"],
      ["md", "name", "asc"],
      ["sheet", "mtime", "desc"],
      ["fav", "mtime", "desc"],
      ["recent", "mtime", "desc"],
    ]) {
      const t0 = performance.now();
      const plan = buildDocRowPlan(parsed, { category, sortBy, sortDir, favList, recentList });
      const dt = performance.now() - t0;
      assert.ok(plan.codes instanceof Int32Array);
      assert.ok(dt < 8, `switch (${category}/${sortBy}/${sortDir}) took ${dt.toFixed(2)} ms`);
      const sampleKeys = new Set();
      for (let i = 0; i < Math.min(plan.codes.length, 500); i++) {
        const k = rowKey(parsed, plan.codes[i]);
        assert.ok(!sampleKeys.has(k), `duplicate key ${k}`);
        sampleKeys.add(k);
        const m = rowMeta(parsed, plan.codes[i]);
        assert.ok(m.type === "group" || (m.type === "file" && m.name.length > 0));
      }
    }

    // In-process indexDirectorySync matches buildIndexFromItems counts
    const recDirect = indexDirectorySync(ws, MAX_DOCS);
    assert.equal(recDirect.items.length, 360);
    assert.equal(recDirect.counts.all, recDirect.items.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// D10: Context menu provides Copy Absolute Path & Copy Relative Path for both files and folders
test("D10: file-explorer/menu.js exposes copy absolute & relative path actions for files and folders", () => {
  const menuSrc = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/file-explorer/menu.js"),
    "utf8",
  );
  assert.ok(menuSrc.includes("复制绝对路径"), "missing Copy Absolute Path menu item");
  assert.ok(menuSrc.includes("复制相对路径"), "missing Copy Relative Path menu item");
  assert.ok(menuSrc.includes("复制项目路径"), "missing Copy Project Path menu item for workspace root");
  assert.ok(menuSrc.includes("已复制绝对路径") && menuSrc.includes("已复制相对路径"), "missing copy path toast confirmations");
  assert.ok(menuSrc.includes("cx?.write_to_clipboard?.(abs)") && menuSrc.includes("cx?.write_to_clipboard?.(m.path)"), "missing clipboard write calls for abs and rel paths");
});

// D11 [FP1/FP2]: Boundary-safe relative path math, ancestorDirs, relativeToRoots, and universal 3-tab-type resolveActiveFileEntry
test("D11 [FP1/FP2]: computeRelativePath, relativeToRoots, ancestorDirs & resolveActiveFileEntry enforce boundary safety across all 3 file tab types", () => {
  // Boundary safety: /home/dev/proj-2/a.md MUST NOT match root /home/dev/proj
  assert.equal(computeRelativePath("/home/dev/proj-2/a.md", "/home/dev/proj"), null);
  assert.equal(computeRelativePath("/home/dev/proj/a/b/c.md", "/home/dev/proj/"), "a/b/c.md");
  assert.equal(computeRelativePath("/home/dev/proj", "/home/dev/proj/"), "");
  assert.equal(computeRelativePath("/tmp/foo.md", "/"), "tmp/foo.md");
  assert.equal(computeRelativePath("/home/dev/文档/子目录/测试 1.md", "/home/dev/文档"), "子目录/测试 1.md");

  // 300-case fuzz on computeRelativePath + relativeToRoots longest-prefix selection
  for (let i = 0; i < 300; i++) {
    const r1 = `/home/dev/ws_${i % 10}`;
    const r2 = `${r1}/sub_${i % 5}`;
    const rel = `dir_${i % 7}/file_${i}.md`;
    const abs = `${r2}/${rel}`;
    assert.equal(computeRelativePath(abs, r2), rel);
    assert.equal(computeRelativePath(abs, r1), `sub_${i % 5}/${rel}`);
    assert.equal(computeRelativePath(`${r1}x/${rel}`, r1), null);
    const picked = relativeToRoots(abs, [r1, `${r1}x`, r2, "/other"]);
    assert.equal(picked.root, r2);
    assert.equal(picked.relative, rel);
  }
  assert.deepEqual(relativeToRoots("/tmp/outside.md", ["/home/dev/proj"]), { relative: null, root: null });

  // ancestorDirs
  assert.deepEqual(ancestorDirs("a/b/c/file.md"), ["a", "a/b", "a/b/c"]);
  assert.deepEqual(ancestorDirs("file.md"), []);
  assert.deepEqual(ancestorDirs(""), []);

  // resolveActiveFileEntry works across file-editor, docview, and html-browser tabs
  const root = "/home/dev/proj";
  const edHit = resolveActiveFileEntry({
    tabId: "t1", root, on: null,
    editorShown: { t1: { path: "/home/dev/proj/docs/readme.md", on: null } },
    tabPanes: [{ tab: "t1", mod: "file-editor" }],
  });
  assert.deepEqual(edHit, { absPath: "/home/dev/proj/docs/readme.md", relPath: "docs/readme.md", on: null });

  const dvHit = resolveActiveFileEntry({
    tabId: "t2", root, on: null,
    docviewShown: { t2: { path: "/home/dev/proj/specs/deck.pptx", on: null } },
    tabPanes: [{ tab: "t2", mod: "docview" }],
  });
  assert.deepEqual(dvHit, { absPath: "/home/dev/proj/specs/deck.pptx", relPath: "specs/deck.pptx", on: null });

  const htmlHit = resolveActiveFileEntry({
    tabId: "t3", root, on: null,
    fileTabs: { "sp1\nhtml-browser\n/home/dev/proj/dist/report.html": "t3" },
    tabPanes: [],
  });
  assert.deepEqual(htmlHit, { absPath: "/home/dev/proj/dist/report.html", relPath: "dist/report.html", on: null });
});

// D12 [FP3/FP4]: Reveal & copy-path contracts across file-explorer, file-editor & docview (plus dead this.scroll removal)
test("D12 [FP3/FP4]: file-explorer, file-editor & docview wire targeted reveal, copy abs/rel path, and remove dead this.scroll", () => {
  const baseDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods");
  const feMain = fs.readFileSync(path.join(baseDir, "file-explorer/main.js"), "utf8");
  assert.ok(!/\bthis\.scroll\b/.test(feMain), "file-explorer/main.js must remove dead this.scroll references");
  assert.ok(feMain.includes("this.pendingReveal") && feMain.includes("this.revealing"), "file-explorer must handle hidden-panel pendingReveal & revealing guard");
  assert.ok(feMain.includes('this.treeScroll.scroll_to_item(index, "center")'), "file-explorer must center-scroll revealed file");

  const edMain = fs.readFileSync(path.join(baseDir, "file-editor/main.js"), "utf8");
  for (const tok of ["reveal-in-files", "copy-path", "copy-rel-path", "fe-reveal-", "fe-copy-abs-", "fe-copy-rel-"]) {
    assert.ok(edMain.includes(tok), `file-editor/main.js missing ${tok}`);
  }
  assert.ok(!edMain.includes("if (!d || focused()?.tab !== this.tab) return;"), "revealInFiles must not silently drop during popup focus transition");

  const dvMain = fs.readFileSync(path.join(baseDir, "docview/main.js"), "utf8");
  for (const tok of ["dv-reveal", "dv-copy", "dv-copy-rel", "docview.shown", "file-explorer.reveal"]) {
    assert.ok(dvMain.includes(tok), `docview/main.js missing ${tok}`);
  }
});

// D13 [I-SEARCH-CLEAR-UNIFIED]: Zero-CLS inline ✕ clear buttons across all 5 modules (8 files, 17 search/filter boxes)
test("D13 [I-SEARCH-CLEAR-UNIFIED]: all 5 core modules expose Zero-CLS inline ✕ clear buttons with stop_propagation and refocus", () => {
  const baseDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods");
  const specs = [
    { file: "file-explorer/main.js", ids: ['id("docs-clear")'], extra: ["d.qTurn++", "d.input.focus()"] },
    { file: "project-search/main.js", ids: ['"ps-q-clear"', '"ps-to-clear"', '"ps-inc-clear"', '"ps-exc-clear"'], extra: ["this.historyAt = -1", "state.focus()", "cx.stop_propagation()"] },
    { file: "session-manager/main.js", ids: ['id("sm-pq-clear")', 'id("sm-sp-q-clear")', 'id("sm-q-clear")'], extra: ["this.projInput.focus()", "this.spaceSearchInput.focus()", "this.input.focus()"] },
    { file: "prompt-manager/main.js", ids: ['id("pm-q-clr")'], extra: ["this.searchInput.focus()", "this.scroll.scroll_to_item(0)"] },
    { file: "scheduler/main.js", ids: ['id("sc-ss-clear")', 'id("sc-jq-clear")'], extra: ["this.edSessSearch.focus()", "this.edJobSearch.focus()"] },
    { file: "git-panel/main.js", ids: ['id("git-graph-q-clear")', 'id("git-ref-q-clear")', 'id("git-wf-clear")'], extra: ["this.graphInput.focus()", "this.refInput.focus()", "this.workFilterInput.focus()"] },
    { file: "git-panel/review-base.js", ids: ['id("git-bp-clear")'], extra: ['this.match("")', "this.input.focus()"] },
    { file: "git-panel/pr-view.js", ids: ['id(`fg-${this.provider}-q-clr`)', 'id(`fg-${this.provider}-rq-clr`)', 'id(`fg-${this.provider}-ri-clr`)'], extra: ['this.repoInput.on("change"', "this.searchInput.focus()", "this.repoFilterInput.focus()", "this.repoInput.focus()"] },
  ];

  for (const spec of specs) {
    const src = fs.readFileSync(path.join(baseDir, spec.file), "utf8");
    for (const idTok of spec.ids) {
      const idx = src.indexOf(idTok);
      assert.ok(idx >= 0, `${spec.file} missing inline clear button ${idTok}`);
      if (spec.file !== "project-search/main.js") {
        const slice = src.slice(idx, idx + 520);
        assert.ok(slice.includes("cx.stop_propagation()"), `${spec.file} ${idTok} must call cx.stop_propagation()`);
        assert.ok(slice.includes(".focus()"), `${spec.file} ${idTok} must refocus input after clearing`);
        assert.ok(slice.includes('.child("✕")'), `${spec.file} ${idTok} must render unified ✕ glyph`);
      }
    }
    for (const tok of spec.extra) {
      assert.ok(src.includes(tok), `${spec.file} missing required clear contract token: ${tok}`);
    }
  }

  // Zero-CLS invariant: project-search & file-explorer must NOT render external sibling clear buttons outside input containers
  const psSrc = fs.readFileSync(path.join(baseDir, "project-search/main.js"), "utf8");
  assert.ok(!psSrc.includes('this.button(t, "ps-to-clear"'), "project-search must not render external ps-to-clear button");
  assert.ok(!psSrc.includes('this.button(t, "ps-inc-clear"'), "project-search must not render external ps-inc-clear button");
  assert.ok(!psSrc.includes('this.button(t, "ps-exc-clear"'), "project-search must not render external ps-exc-clear button");
  const feSrc = fs.readFileSync(path.join(baseDir, "file-explorer/main.js"), "utf8");
  assert.ok(!feSrc.includes('.child("×")'), "file-explorer Docs must use unified inline ✕ instead of external ×");
});

// D14 [I-SEARCH-CLEAR-BEHAVIOR]: Behavior-level property test proving type->clear ("") restores 100% identical state across core search engines
test("D14 [I-SEARCH-CLEAR-BEHAVIOR]: typing any query then clearing to empty string restores exact initial list across all core search engines", async () => {
  const docs = await import("../overlay/mods/file-explorer/docs.js");
  const pmCore = await import("../overlay/mods/prompt-manager/core.js");
  const smCore = await import("../overlay/mods/session-manager/core.js");
  const gitRefs = await import("../overlay/mods/git-panel/refs-tree.js");
  const forgeCore = await import("../overlay/mods/git-panel/forge-core.js");

  // 1. Files/Docs search clear round-trip
  const docsIdx = docs.buildIndexFromItems([
    { path: "specs/architecture.md", mtime: 300, size: 1024 },
    { path: "财务/Q4报告.xlsx", mtime: 200, size: 2048 },
    { path: "design/mockup.png", mtime: 100, size: 512 },
  ], false);
  const docsBase = docs.buildDocRowPlan(docsIdx, { query: "", category: "all", sortBy: "mtime", sortDir: "desc", favSet: new Set(), recentList: [] });
  for (const q of ["arch", "财务", "不存在-xyz", "xlsx", "  ", "mockup"]) {
    const filtered = docs.buildDocRowPlan(docsIdx, { query: q, category: "all", sortBy: "mtime", sortDir: "desc", favSet: new Set(), recentList: [] });
    assert.ok(filtered.codes.length <= docsBase.codes.length);
    const cleared = docs.buildDocRowPlan(docsIdx, { query: "", category: "all", sortBy: "mtime", sortDir: "desc", favSet: new Set(), recentList: [] });
    assert.deepEqual([...cleared.codes], [...docsBase.codes], `Docs clear after "${q}" must restore exact initial order`);
  }

  // 2. Prompt Manager search clear round-trip
  const pmPrepared = pmCore.preparePrompts([
    { id: "P-1", title: "Alpha", body: "Deploy pipeline", english: "Ship cleanly", cat: "general", use_count: 3 },
    { id: "P-2", title: "中文标题", body: "审计脚本", notes: "重要备注", cat: "general", use_count: 1 },
  ], [{ id: "general", name: "通用" }]);
  const pmBase = pmCore.buildPromptPlan(pmPrepared, { query: "", scope: "all", category: "all" });
  for (const q of ["deploy", "重要备注", "ship", "no-hit-999", "中文"]) {
    const filtered = pmCore.buildPromptPlan(pmPrepared, { query: q, scope: "all", category: "all" });
    assert.ok(filtered.items.length <= pmBase.items.length);
    const cleared = pmCore.buildPromptPlan(pmPrepared, { query: "", scope: "all", category: "all" });
    assert.deepEqual(cleared.items.map((x) => x.id), pmBase.items.map((x) => x.id), `Prompt clear after "${q}" must restore exact initial list`);
  }

  // 3. Session Manager search clear round-trip
  const smPrepared = smCore.prepareSessions([
    { id: "s1", agent: "claude", title: "Fix login race", cwd: "/repo/app", updatedAt: 2000, turns: 4 },
    { id: "s2", agent: "codex", title: "性能压测报告", cwd: "/repo/bench", updatedAt: 1000, turns: 2 },
  ]);
  const smBase = smCore.buildSessionRows(smPrepared, { query: "", scope: "all", agent: "all" });
  for (const q of ["login", "性能", "zzz-none"]) {
    const filtered = smCore.buildSessionRows(smPrepared, { query: q, scope: "all", agent: "all" });
    assert.ok(filtered.rows.length <= smBase.rows.length);
    const cleared = smCore.buildSessionRows(smPrepared, { query: "", scope: "all", agent: "all" });
    assert.deepEqual(cleared.rows.map((r) => r.key), smBase.rows.map((r) => r.key), `Session clear after "${q}" must restore exact rows`);
  }

  // 4. Git Refs & Forge search clear round-trip
  const refInput = {
    heads: [{ name: "main", head: true, oid: "a1" }, { name: "feat/search", head: false, oid: "b2" }],
    remotes: [{ name: "origin/main", remote: "origin", branch: "main", oid: "a1" }],
    tags: [{ name: "v2.0.0", oid: "a1" }],
    stashes: [],
    worktrees: [],
    folded: {},
    scope: "all",
  };
  const refBase = gitRefs.buildRefRows({ ...refInput, query: "" });
  for (const q of ["feat", "v2.0", "nonexistent"]) {
    gitRefs.buildRefRows({ ...refInput, query: q });
    const cleared = gitRefs.buildRefRows({ ...refInput, query: "" });
    assert.deepEqual(cleared.rows.map((r) => r.key), refBase.rows.map((r) => r.key), `Git refs clear after "${q}" must restore exact rows`);
  }

  const forgeItems = [
    { key: "gh:a/b#1", number: 1, title: "Add search clear", author: "alice", headBranch: "feat/clear", state: "open" },
    { key: "gh:a/b#2", number: 2, title: "Fix SSH timeout", author: "bob", headBranch: "fix/ssh", state: "open" },
  ];
  const forgeBase = forgeCore.filterForgeItems(forgeItems, { query: "", filter: "all" });
  for (const q of ["clear", "bob", "missing-999"]) {
    forgeCore.filterForgeItems(forgeItems, { query: q, filter: "all" });
    const cleared = forgeCore.filterForgeItems(forgeItems, { query: "", filter: "all" });
    assert.deepEqual(cleared.map((x) => x.key), forgeBase.map((x) => x.key), `Forge clear after "${q}" must restore exact items`);
  }
});

// ---- Over generated folders and lists
const rnd = (seed) => { const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)]; return { r, int, pick, some: (n, f) => Array.from({ length: n }, (_, i) => f(i)) }; };
const by = (...keys) => (a, b) => { for (const k of keys) { const x = k(a), y = k(b); if (x !== y) return x < y ? -1 : 1; } return 0; };
const lowName = (d) => path.posix.basename(d.path).toLowerCase(), lowPath = (d) => d.path.toLowerCase();

test("D15: the list is in the order asked for, ties by name and then by folder, also for what was opened last", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const g = rnd(seed), paths = [...new Set(g.some(5 + g.int(70), () => `${g.pick(["", "a/", "b/", "a/c/", "Z/"])}${g.pick(["report", "README", "notes", "说明", "ß"])}${g.pick(["", "1", "2"])}.${g.pick(["md", "pdf", "xlsx", "png"])}`))];
    const items = paths.map((p) => ({ path: p, m: 1700000000 + g.int(4) * 60, z: g.int(4) * 512 }));
    const index = buildIndexFromItems(parseDocList(items.map((d) => `${d.m}\t${d.z}\t${d.path}\0`).join("")).items);
    const favList = g.some(g.int(9), () => g.pick([...paths, "gone.md"])), recentList = g.some(g.int(9), () => ({ path: g.pick([...paths, "gone.md"]), at: 1 + g.int(4) }));
    for (const category of ["fav", "recent", "md", "image"]) for (const sortBy of ["mtime", "name", "size"]) for (const sortDir of ["asc", "desc"]) {
      const sign = sortDir === "asc" ? 1 : -1, key = { mtime: (d) => sign * d.m, size: (d) => sign * d.z }[sortBy];
      const order = key ? by(key, lowName, lowPath) : (a, b) => sign * by(lowName)(a, b) || by(lowPath)(a, b);
      const opened = items.filter((d) => recentList.some((r) => r.path === d.path)), at = (d) => -recentList.find((r) => r.path === d.path).at;
      const want = category === "fav" ? items.filter((d) => favList.includes(d.path)).sort(order)
        : category === "md" || category === "image" ? items.filter((d) => d.path.endsWith(category === "md" ? ".md" : ".png")).sort(order)
        : opened.length ? opened.sort((a, b) => at(a) - at(b) || order(a, b))
        // Nothing opened yet: the newest ones.
        : [...items].sort(by((d) => -d.m, lowName, lowPath)).slice(0, RECENT_FALLBACK_LIMIT).sort(order);
      const got = Array.from(buildDocRowPlan(index, { category, sortBy, sortDir, favList, recentList }).codes, (c) => rowMeta(index, c).path);
      assert.deepEqual(got, want.map((d) => d.path), `seed ${seed}, ${category} by ${sortBy} ${sortDir}`);
    }
  }
});

test("D16: of any folder the newest documents are listed, however many other files lie beside them, with rg and without it", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-docs-")), bin = path.join(tmp, "bin");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const posix = process.platform !== "win32", keep = process.env.PATH;
  // An rg that lists what the rules let through is not needed to know what the list makes of the names: this one lists all.
  if (posix) { fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, "rg"), "#!/bin/sh\nfind . -type f -print0\n", { mode: 0o755 }); }
  t.after(() => { process.env.PATH = keep; });
  for (let seed = 1; seed <= 8; seed++) {
    const g = rnd(seed), root = path.join(tmp, `t${seed}`), all = [], NAME = ["a", "中 文", "it's", "x.y", ...(posix ? ["b\\c", "n\nl", "q\"", "t\tb"] : [])];
    const dirs = ["", ...g.some(4, () => `${g.pick(NAME)}/`), ...g.some(3, () => `${g.pick(NAME)}/${g.pick(NAME)}/`)];
    const add = (rel, doc) => { const f = path.join(root, rel), at = 1700000000 + g.int(9) * 100; fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, "x".repeat(g.int(5))); fs.utimesSync(f, at, at); if (doc && !all.some((d) => d.path === rel)) all.push({ path: rel, m: at, z: fs.statSync(f).size }); };
    for (let i = 0; i < 25; i++) add(`${g.pick(dirs)}${g.pick(NAME)}${i}.${g.pick(["md", "PDF", "xlsx", "Html"])}`, true);
    for (let i = 0; i < 40; i++) add(`${g.pick(dirs)}${i}${g.pick([".js", ".md.bak", "", ".o"])}`, false);
    add(`${g.pick(dirs)}~$lock.docx`, false);
    const max = 3 + g.int(30), want = [...all].sort(by((d) => -d.m, lowName, lowPath)).slice(0, max).map((d) => [d.path, d.m, d.z]);
    // rg leaves these out by itself.
    if (posix) { process.env.PATH = `${bin}:${keep}`; const got = await indexDirectoryAsync(root, max); assert.deepEqual([got.items.map(([p, , m, z]) => [p, m, z]), got.truncated], [want, all.length > max], `seed ${seed}, with rg, ${max} at most`); process.env.PATH = keep; }
    add("node_modules/p/README.md", false); add(`${g.pick(dirs)}build/out.html`, false);
    const got = await indexDirectoryAsync(root, max, { forceFallback: true });
    assert.deepEqual([got.items.map(([p, , m, z]) => [p, m, z]), got.truncated], [want, all.length > max], `seed ${seed}, without rg, ${max} at most`);
  }
});

test("D17: a machine's documents are looked for at most some folders down, not in what programs keep, and no more than asked for", { skip: process.platform === "win32" && "POSIX shell" }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-docs-far-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // Two machines: one with python3, one with nothing but the plain tools.
  const plain = path.join(tmp, "plain"), py = path.join(tmp, "py"), where = (n) => (process.env.PATH ?? "").split(":").map((d) => path.join(d, n)).find((f) => fs.existsSync(f));
  for (const dir of [plain, py]) { fs.mkdirSync(dir); for (const n of ["sh", "find", "head", "perl"]) if (where(n)) fs.symlinkSync(where(n), path.join(dir, n)); }
  const python = where("python3"); if (python) fs.writeFileSync(path.join(py, "python3"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  for (let seed = 1; seed <= 3; seed++) {
    const g = rnd(seed), root = path.join(tmp, `t ${seed}`), want = [];
    for (let i = 0; i < 30; i++) {
      // python3 looks one folder further than find: five folders deep is left open here.
      const dirs = g.some(g.pick([0, 1, 2, 3, 4, 6, 7]), () => g.pick(["a", "b c", "文", "it's", "d"])), noise = i % 5 === 0 && dirs.length ? g.pick(["node_modules", "Library", "vendor", "dist"]) : null;
      if (noise) dirs[g.int(dirs.length)] = noise;
      const rel = [...dirs, `${g.pick(["n", "说 明", "q'"])}${i}.${g.pick(["md", "pdf", "CSV", "bin"])}`].join("/"), f = path.join(root, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, "x".repeat(i));
      if (!noise && dirs.length < 5 && !rel.endsWith(".bin")) want.push([rel, i]);
    }
    const max = seed % 2 ? 200 : 5;
    for (const [name, dir] of [["plain", plain], ...(python ? [["python", py]] : [])]) {
      const run = async (_cmd, args) => { try { const r = await execFileAsync("/bin/sh", [args[0], args[1].replace(/^PATH=.*$/m, `PATH='${dir}'`), ...args.slice(2)], { env: { PATH: dir } }); return { code: 0, ...r }; } catch (e) { return { code: e.code, stdout: e.stdout, stderr: e.stderr }; } };
      const { items, truncated } = await scanDocuments(root, "box", run, max), got = items.map((d) => [d.path, d.size]).sort(), sorted = [...want].sort(), say = `seed ${seed}, ${name}, ${max} at most`;
      if (want.length <= max) assert.deepEqual([got, truncated], [sorted, false], say);
      else { assert.deepEqual([got.length, truncated], [max, true], say); assert.ok(got.every((d) => sorted.some((w) => String(w) === String(d))), say); }
    }
  }
});
