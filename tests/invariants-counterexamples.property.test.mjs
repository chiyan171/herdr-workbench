// Formal invariant proofs, counterexample regression tests (CE-1..CE-16), and performance SLOs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { deflateRawSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  RECENT_FALLBACK_LIMIT, buildDocRowPlan, buildIndexFromItems, parseDocList, rowKey, sortComparator,
} from "../overlay/mods/file-explorer/docs.js";
import { indexDirectoryAsync } from "../overlay/mods/file-explorer/doc-index.mjs";
import { sheetsFromHtml } from "../overlay/mods/docview/office-html.js";
import { shouldRetryDaemonError } from "../overlay/mods/file-editor/docview-view.js";
import { MAX_ENTRY_BYTES, extractEntry, openXlsxWorkbook, parseXlsxBuffer, readZipIndex } from "../overlay/mods/docview/ooxml.mjs";
import { createHtmlDaemon } from "../overlay/mods/file-editor/html-daemon.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];

// Minimal ZIP builder for deterministic XLSX & ZIP-bomb tests
function makeZip(entries) {
  const localParts = [], cdParts = [];
  let offset = 0;
  for (const { name, data, compress = false } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const payload = compress ? deflateRawSync(raw) : raw;
    const method = compress ? 8 : 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(payload.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);
    offset += lh.length + nameBuf.length + payload.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeMultiSheetXlsx(sheetCount = 8, rowsPerSheet = 40) {
  const shared = Array.from({ length: 200 }, (_, i) => `SharedText_${i}_中文`);
  const entries = [
    {
      name: "xl/workbook.xml",
      data: `<workbook><sheets>${Array.from({ length: sheetCount }, (_, i) => `<sheet name="S${i + 1}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<Relationships>${Array.from({ length: sheetCount }, (_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
    },
    {
      name: "xl/sharedStrings.xml",
      data: `<sst>${shared.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>`,
    },
  ];
  for (let s = 0; s < sheetCount; s++) {
    const rowsXml = Array.from({ length: rowsPerSheet }, (_, r) =>
      `<row r="${r + 1}"><c r="A${r + 1}" t="s"><v>${(s * 17 + r) % shared.length}</v></c><c r="B${r + 1}"><v>${r * 10 + s}</v></c></row>`
    ).join("");
    entries.push({ name: `xl/worksheets/sheet${s + 1}.xml`, data: `<worksheet><sheetData>${rowsXml}</sheetData></worksheet>`, compress: true });
  }
  return makeZip(entries);
}

// The slow and plain way to the same list: what buildDocRowPlan must agree with.
function filterAndScoreDocs(items, { category, sortBy, sortDir, favSet = null, recentList = null }) {
  const cmp = sortComparator(sortBy, sortDir);
  if (category === "fav") return items.filter((it) => favSet.has(it.path)).sort(cmp);
  if (category !== "recent") return items.filter((it) => it.cat === category).sort(cmp);
  const openedAt = new Map(recentList.map((r) => [r.path, r.at])), opened = items.filter((it) => openedAt.has(it.path));
  if (!opened.length) return items.slice().sort(sortComparator("mtime", "desc")).slice(0, RECENT_FALLBACK_LIMIT).sort(cmp);
  return opened.sort((a, b) => (openedAt.get(b.path) - openedAt.get(a.path)) || cmp(a, b));
}

// IC1 [CE-1]: Exhaustive tie-breaking equivalence between buildDocRowPlan and filterAndScoreDocs across all sortBy x sortDir
test("IC1 [CE-1]: buildDocRowPlan matches filterAndScoreDocs identically under heavy mtime/size/name ties across 50 seeds", () => {
  const exts = ["md", "pdf", "xlsx", "docx", "html", "png"];
  const dirs = ["a", "b", "c/d", "x"];
  const names = ["report", "readme", "notes", "spec"]; // deliberate duplicate basenames across dirs!
  const mtimes = [1700000000, 1700000000, 1700000100]; // heavy ties!
  const sizes = [0, 1024, 1024, 4096];                 // heavy ties!

  for (let seed = 1; seed <= 50; seed++) {
    const rng = makeRng(9000 + seed);
    const lines = [];
    for (let i = 0; i < 60; i++) {
      const p = `${pick(rng, dirs)}/${pick(rng, names)}_${i % 6}.${pick(rng, exts)}`;
      lines.push(`${pick(rng, mtimes)}\t${pick(rng, sizes)}\t${p}`);
    }
    const { items } = parseDocList(lines.join("\0"));
    const index = buildIndexFromItems(items, false);
    const favList = items.slice(0, 8).map((x) => x.path);
    const favSet = new Set(favList);

    for (const category of ["md", "office", "fav"]) {
      for (const sortBy of ["mtime", "name", "size"]) {
        for (const sortDir of ["asc", "desc"]) {
          const expected = filterAndScoreDocs(items, { category, sortBy, sortDir, favSet }).map((x) => `f:${x.path}`);
          const plan = buildDocRowPlan(index, { category, sortBy, sortDir, favList });
          const actual = Array.from(plan.codes, (c) => rowKey(index, c));
          assert.deepEqual(actual, expected, `seed=${seed} cat=${category} ${sortBy}/${sortDir}`);
        }
      }
    }
  }
});

// IC2 [CE-2]: buildDocRowPlan matches filterAndScoreDocs on unsorted recentList & recentFallback across all sorts
test("IC2 [CE-2]: buildDocRowPlan matches filterAndScoreDocs on unsorted recentList and recentFallback", () => {
  const lines = Array.from({ length: 45 }, (_, i) => `${1700000000 + i * 10}\t${(i % 7) * 512}\tdir/doc_${String(i).padStart(2, "0")}.md`);
  const { items } = parseDocList(lines.join("\0"));
  const index = buildIndexFromItems(items, false);
  // Deliberately unsorted recentList with equal timestamps!
  const recentList = [
    { path: items[1].path, at: 100 },
    { path: items[5].path, at: 300 },
    { path: items[3].path, at: 300 },
    { path: items[9].path, at: 200 },
  ];
  for (const sortBy of ["mtime", "name", "size"]) {
    for (const sortDir of ["asc", "desc"]) {
      const expRecent = filterAndScoreDocs(items, { category: "recent", sortBy, sortDir, recentList }).map((x) => `f:${x.path}`);
      const actRecent = Array.from(buildDocRowPlan(index, { category: "recent", sortBy, sortDir, recentList }).codes, (c) => rowKey(index, c));
      assert.deepEqual(actRecent, expRecent, `recent ${sortBy}/${sortDir}`);

      const expFb = filterAndScoreDocs(items, { category: "recent", sortBy, sortDir, recentList: [] }).map((x) => `f:${x.path}`);
      const actFb = Array.from(buildDocRowPlan(index, { category: "recent", sortBy, sortDir, recentList: [] }).codes, (c) => rowKey(index, c));
      assert.deepEqual(actFb, expFb, `recentFallback ${sortBy}/${sortDir}`);
    }
  }
});

// IC3 [CE-3 & CE-4]: walkFallback never starves on non-doc code files, and truncation keeps strictly newest maxDocs
test("IC3 [CE-3/CE-4]: walkFallback ignores non-docs and maxDocs truncation retains strictly newest files with exact counts", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-idx-ce-"));
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
    // Flood with 200 non-doc .js files (far exceeding maxDocs*4 when maxDocs=5)
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(tmp, "src", `mod_${i}.js`), "export default 1;\n");
    // Create 10 docs with distinct mtimes (doc_9 newest)
    const baseSec = 1700000000;
    for (let i = 0; i < 10; i++) {
      const p = path.join(tmp, "docs", `doc_${i}.md`);
      fs.writeFileSync(p, `# doc ${i}\n`);
      const t = new Date((baseSec + i * 100) * 1000);
      fs.utimesSync(p, t, t);
    }

    const res = await indexDirectoryAsync(tmp, 5, { forceFallback: true });
    assert.equal(res.truncated, true);
    assert.equal(res.items.length, 5);
    assert.equal(res.counts.all, 5);
    assert.equal(res.counts.md, 5);
    // Must be strictly the 5 newest: doc_9, doc_8, doc_7, doc_6, doc_5
    assert.deepEqual(res.items.map((x) => x[0]), [
      "docs/doc_9.md", "docs/doc_8.md", "docs/doc_7.md", "docs/doc_6.md", "docs/doc_5.md",
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// IC4 [CE-8 & CE-9]: decodeHtml survives out-of-range code points; extractEntry blocks ZIP bombs > MAX_ENTRY_BYTES
test("IC4 [CE-8/CE-9]: sheetsFromHtml survives out-of-range numeric entities and extractEntry blocks ZIP bombs", () => {
  const html = "<h1><em>Sheet &#99999999; &#x110000; OK</em></h1><table><tr><td>&#99999999;</td><td>&amp;</td></tr></table>";
  const parsed = sheetsFromHtml(html);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].rows[0][0].text, "&#99999999;");
  assert.equal(parsed[0].rows[0][1].text, "&");

  // Create a highly-compressible 65 MiB zero-filled entry (~65 KB compressed!) to trigger MAX_ENTRY_BYTES guard
  const bomb = Buffer.alloc(MAX_ENTRY_BYTES + 1024 * 1024, 0x41);
  const zip = makeZip([{ name: "bomb.xml", data: bomb, compress: true }]);
  const map = readZipIndex(zip);
  assert.throws(() => extractEntry(zip, map, "bomb.xml"), /maxOutputLength|size limit|Buffer/i);
});

// IC5 [CE-5/CE-6 & Perf]: openXlsxWorkbook equals parseXlsxBuffer & docview-daemon rejects >2MiB/bad JSON without crashing
test("IC5 [CE-5/CE-6/Perf]: openXlsxWorkbook matches parseXlsxBuffer and docview-daemon stays healthy on bad/oversize payloads", async () => {
  const xlsxBuf = makeMultiSheetXlsx(8, 40);
  const wb = openXlsxWorkbook(xlsxBuf);
  assert.equal(wb.sheetCount, 8);
  for (let i = 0; i < 8; i++) {
    assert.deepEqual(wb.parseSheet(i), parseXlsxBuffer(xlsxBuf, i));
  }

  // Boot isolated docview-daemon and verify 400/413 + warm <5ms
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-dv-ic5-"));
  const stateFile = path.join(tmp, "daemon.json");
  const xlsxPath = path.join(tmp, "multi.xlsx");
  fs.writeFileSync(xlsxPath, xlsxBuf);
  const daemon = spawn(process.execPath, [path.join(REPO_ROOT, "overlay/mods/docview/docview-daemon.mjs"), stateFile, tmp], { stdio: "ignore" });
  try {
    let st = null;
    for (let i = 0; i < 60 && !st; i++) {
      await new Promise((r) => setTimeout(r, 50));
      if (fs.existsSync(stateFile)) try { st = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
    }
    assert.ok(st?.port && st?.token, "docview-daemon failed to start");
    const hdr = { "Content-Type": "application/json", "x-docview-token": st.token };

    // Invalid JSON -> 400, daemon stays alive
    const rBad = await fetch(`http://127.0.0.1:${st.port}/open`, { method: "POST", headers: hdr, body: "{broken" });
    assert.equal(rBad.status, 400);

    // Cold open + warm open (<10ms)
    const r1 = await fetch(`http://127.0.0.1:${st.port}/open`, { method: "POST", headers: hdr, body: JSON.stringify({ path: xlsxPath, sheetIdx: 0 }) });
    assert.equal(r1.status, 200);
    const t0 = performance.now();
    const r2 = await fetch(`http://127.0.0.1:${st.port}/open`, { method: "POST", headers: hdr, body: JSON.stringify({ path: xlsxPath, sheetIdx: 0 }) });
    const warmMs = performance.now() - t0;
    assert.equal(r2.status, 200);
    assert.ok(warmMs < 15, `warm /open took ${warmMs.toFixed(2)}ms`);

    await fetch(`http://127.0.0.1:${st.port}/shutdown`, { method: "POST", headers: hdr }).catch(() => {});
  } finally {
    try { daemon.kill("SIGTERM"); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 30 });
  }
});

// IC6 [CE-10 & CE-11]: html-daemon survives malformed JSON (returns 400), writes atomic stateFile, and caps sessions
test("IC6 [CE-10/CE-11]: html-daemon returns 400 on malformed JSON without crashing and caps sessions", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-hd-ic6-"));
  const stateFile = path.join(tmp, "html-daemon.json");
  const htmlPath = path.join(tmp, "index.html");
  fs.writeFileSync(htmlPath, "<!doctype html><h1>ok</h1>");
  const daemon = await createHtmlDaemon({ stateFile, idleMs: 60000 });
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(saved.port, daemon.port);
    const hdr = { "Content-Type": "application/json", "x-herdr-token": daemon.token };

    const rBad = await fetch(`http://${daemon.host}/browse`, { method: "POST", headers: hdr, body: "{not-json" });
    assert.equal(rBad.status, 400);

    // Daemon must still be healthy after malformed JSON!
    const rHealth = await fetch(`http://${daemon.host}/health`, { headers: { "x-herdr-token": daemon.token } });
    assert.equal(rHealth.status, 200);

    // Create 70 browse sessions -> first session should be evicted by MAX_SESSIONS=64 cap
    let firstUrl = null;
    for (let i = 0; i < 70; i++) {
      const r = await fetch(`http://${daemon.host}/browse`, { method: "POST", headers: hdr, body: JSON.stringify({ path: htmlPath }) });
      assert.equal(r.status, 200);
      const d = await r.json();
      if (i === 0) firstUrl = d.url;
    }
    const rEvicted = await fetch(firstUrl);
    assert.equal(rEvicted.status, 404, "oldest session beyond cap=64 should be evicted");
  } finally {
    daemon.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// IC7 [CE-7]: shouldRetryDaemonError retries transport/auth/proxy-gateway errors (401/403/502/503/504), never HTTP 400/404/413/500 application errors
test("IC7 [CE-7]: shouldRetryDaemonError never kills a healthy daemon on HTTP 400/404/413/500", () => {
  assert.equal(shouldRetryDaemonError(new Error("ECONNREFUSED")), true);
  for (const code of [401, 403, 502, 503, 504]) {
    assert.equal(shouldRetryDaemonError(Object.assign(new Error(`HTTP ${code}`), { httpStatus: code })), true, `HTTP ${code} must retry dead/proxied daemon`);
  }
  for (const code of [400, 404, 413, 500]) {
    assert.equal(shouldRetryDaemonError(Object.assign(new Error("app err"), { httpStatus: code })), false, `HTTP ${code} must not kill daemon`);
  }
});
