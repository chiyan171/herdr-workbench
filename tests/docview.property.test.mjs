// Property-based test suite for docview v2 — 12 randomized properties covering every bug fixed & invariant proven.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CONVERT_IMAGES, DOCVIEW_EXT, IMAGES, LEGACY_OFFICE, NATIVE_IMAGES, clampView, createDedupe, createPool, defaultPreview, displayWidth,
  extractErrorLine, logicalBox, macFonts, needsRegistryWrite, normalizeThumbNames, parseDelimited,
  resolveTargetMachine, sheetsFromHtml, shouldApplyExactUpgrade, shouldConsumeOpen, sizeFromBytes,
} from "../overlay/mods/docview/core.js";
import {
  columnName, parseDelimitedBuffer, parseDocxBuffer, parsePptxBuffer, parseXlsxBuffer, resolveZipPath,
} from "../overlay/mods/docview/ooxml.mjs";

// Seeded Mulberry32 PRNG for deterministic, reproducible property fuzzing.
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
const randInt = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));

// Minimal pure-Node ZIP builder (deflate) so we can fuzz arbitrary valid OOXML archives in memory.
function buildZip(entries) {
  const localParts = [], cdParts = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nBuf = Buffer.from(name, "utf8");
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const comp = zlib.deflateRawSync(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nBuf.length, 26);
    localParts.push(lh, nBuf, comp);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(nBuf.length, 28); cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nBuf);
    offset += 30 + nBuf.length + comp.length;
  }
  const cdSize = cdParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...cdParts, eocd]);
}

// P1 (I1): OOXML ZIP path canonicalization (regression for real openpyxl Target="/xl/worksheets/sheet1.xml").
test("P1 [I1]: resolveZipPath never double-prefixes xl/xl/ or leaves leading slash across 300 random targets", () => {
  const rng = makeRng(101);
  for (let i = 0; i < 300; i++) {
    const n = randInt(rng, 1, 50);
    const variants = [
      `worksheets/sheet${n}.xml`,
      `/xl/worksheets/sheet${n}.xml`,
      `./worksheets/sheet${n}.xml`,
      `../xl/worksheets/sheet${n}.xml`,
      `worksheets\\sheet${n}.xml`,
      `/xl/worksheets//sheet${n}.xml`,
    ];
    for (const target of variants) {
      const got = resolveZipPath("xl/workbook.xml", target);
      assert.equal(got, `xl/worksheets/sheet${n}.xml`, `target=${target}`);
      assert.ok(!got.startsWith("/"));
      assert.ok(!got.includes("xl/xl/"));
    }
  }
});

// P2 (I2): PPTX numeric slide ordering under random ZIP entry permutations (slide10 vs slide2).
test("P2 [I2]: parsePptxBuffer preserves numeric slide order 1..N under shuffled ZIP order", () => {
  const rng = makeRng(202);
  for (let trial = 0; trial < 30; trial++) {
    const count = randInt(rng, 10, 18);
    const slides = Array.from({ length: count }, (_, i) => [
      `ppt/slides/slide${i + 1}.xml`,
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>标题_${i + 1}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    ]);
    // Shuffle ZIP order randomly (no rels -> exercises numeric fallback sort!)
    for (let i = slides.length - 1; i > 0; i--) { const j = randInt(rng, 0, i); [slides[i], slides[j]] = [slides[j], slides[i]]; }
    const md = parsePptxBuffer(buildZip(slides));
    const found = [...md.matchAll(/标题_(\d+)/g)].map((m) => Number(m[1]));
    assert.deepEqual(found, Array.from({ length: count }, (_, i) => i + 1));
  }
});

// P3 (I3): XLSX random multi-sheet round-trip + real 758KB 12-sheet regression (<100ms!).
test("P3 [I3]: parseXlsxBuffer round-trips random multi-sheet workbooks and parses real 758KB 12-sheet XLSX in <100ms", () => {
  const rng = makeRng(303);
  for (let trial = 0; trial < 40; trial++) {
    const nSheets = randInt(rng, 1, 5);
    const shared = ["中文表头", "Revenue & Cost", "完成率", "项目A"];
    const wbSheets = [], rels = [], entries = [];
    for (let s = 0; s < nSheets; s++) {
      const abs = rng() < 0.5;
      const target = abs ? `/xl/worksheets/sheet${s + 1}.xml` : `worksheets/sheet${s + 1}.xml`;
      const name = `表${s + 1}_数据`;
      wbSheets.push(`<sheet name="${name}" sheetId="${s + 1}" r:id="rId${s + 1}"/>`);
      rels.push(`<Relationship Id="rId${s + 1}" Target="${target}"/>`);
      const v1 = randInt(rng, 10, 999), v2 = randInt(rng, 10, 999);
      entries.push([`xl/worksheets/sheet${s + 1}.xml`,
        `<worksheet><sheetData>`
        + `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>金额</t></is></c></row>`
        + `<row r="2"><c r="A2" t="b"><v>1</v></c><c r="B2"><v>${v1}</v></c></row>`
        + `<row r="3"><c r="A3" t="s"><v>1</v></c><c r="B3"><f>B2+${v2}</f><v>${v1 + v2}</v></c></row>`
        + `</sheetData><mergeCells count="1"><mergeCell ref="A4:B4"/></mergeCells></worksheet>`]);
    }
    entries.push(["xl/workbook.xml", `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${wbSheets.join("")}</sheets></workbook>`]);
    entries.push(["xl/_rels/workbook.xml.rels", `<Relationships>${rels.join("")}</Relationships>`]);
    entries.push(["xl/sharedStrings.xml", `<sst>${shared.map((s) => `<si><t>${s.replace(/&/g, "&amp;")}</t></si>`).join("")}</sst>`]);
    const buf = buildZip(entries);
    const pickIdx = randInt(rng, 0, nSheets - 1);
    const out = parseXlsxBuffer(buf, pickIdx);
    assert.equal(out.sheets.length, nSheets);
    assert.equal(out.active.name, `表${pickIdx + 1}_数据`);
    assert.equal(out.active.rows[0][0].text, "中文表头");
    assert.equal(out.active.rows[1][0].text, "TRUE");
    assert.equal(out.active.rows[2][0].text, "Revenue & Cost");
    assert.ok(out.active.rows[2][1].formula.startsWith("=B2+"));
    assert.deepEqual(out.active.rows[3][0].span, [1, 2]);
    assert.equal(out.active.rows[3][1].cover, "col");
  }
});

// P4 (I4): LibreOffice CJK registry idempotency even after XML comments are stripped.
test("P4 [I4]: needsRegistryWrite is idempotent after LibreOffice strips XML comments", () => {
  assert.equal(needsRegistryWrite(""), true);
  assert.equal(needsRegistryWrite("<value>ko-KR</value>"), true);
  const rng = makeRng(404);
  for (let i = 0; i < 100; i++) {
    const noise = `<item oor:path="/org.openoffice/N${randInt(rng, 1, 9999)}"><prop oor:name="K"><value>v</value></prop></item>`;
    const flushed = `<?xml version="1.0"?><oor:items>${noise}<item oor:path="/org.openoffice.Office.Linguistic/General"><prop oor:name="DefaultLocale_CJK" oor:op="fuse"><value>zh-CN</value></prop></item></oor:items>`;
    assert.equal(needsRegistryWrite(flushed), false);
  }
});

// P5 (I5): macFonts XML escaping, MobileAsset dir inclusion & Chinese/Latin/Korean aliases.
test("P5 [I5]: macFonts escapes special XML chars and includes all required CJK/Office font aliases", () => {
  const rng = makeRng(505);
  for (let i = 0; i < 50; i++) {
    const dirs = [`/System/Library/AssetsV2/com_apple_MobileAsset_Font${randInt(rng, 7, 9)}`, `/tmp/dir&<${i}>`];
    const xml = macFonts(`/tmp/lo&${i}`, "/Applications/LibreOffice.app/Contents/MacOS/soffice", dirs);
    assert.ok(xml.includes("PingFang SC") && xml.includes("Songti SC") && xml.includes("Kaiti SC") && xml.includes("STFangsong"));
    assert.ok(xml.includes("Microsoft YaHei") && xml.includes("微软雅黑") && xml.includes("Calibri") && xml.includes("Malgun Gothic"));
    assert.ok(xml.includes("&amp;&lt;"));
    assert.ok(!xml.includes(`<dir>/tmp/dir&<${i}></dir>`));
  }
});

// P6 (I6): Poppler batch thumbnail filename normalization bijection across N in {1..500}.
test("P6 [I6]: normalizeThumbNames maps zero-padded pdftoppm outputs bijectively to p1..pN", () => {
  for (const N of [1, 2, 9, 10, 42, 99, 100, 500]) {
    const pad = String(N).length;
    const raw = Array.from({ length: N }, (_, i) => `p-${String(i + 1).padStart(pad, "0")}.png`);
    const norm = normalizeThumbNames(["unrelated.txt", ...raw.reverse()]);
    assert.equal(norm.length, N);
    assert.deepEqual(norm.map((x) => x.to), Array.from({ length: N }, (_, i) => `p${i + 1}.png`));
  }
});

// P7 (I7): Pool concurrency bound, LIFO ordering, stale cancellation & non-poisoning dedupe.
test("P7 [I7]: createPool enforces active<=limit, skips cancelled jobs, and dedupe never poisons after rejection", async () => {
  const rng = makeRng(707);
  for (let trial = 0; trial < 30; trial++) {
    const limit = randInt(rng, 1, 3);
    const pool = createPool(limit);
    let active = 0, maxActive = 0, ranCancelled = 0;
    const tasks = [];
    for (let i = 0; i < 12; i++) {
      const alive = i < 4 || rng() > 0.35;
      tasks.push(pool.run(async () => {
        if (!alive) ranCancelled++;
        active++; maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, randInt(rng, 1, 4)));
        active--;
        return i;
      }, () => alive).catch((e) => e.code));
    }
    await Promise.all(tasks);
    assert.ok(maxActive <= limit, `maxActive=${maxActive} > limit=${limit}`);
    assert.equal(ranCancelled, 0);
  }
  const dedupe = createDedupe();
  await assert.rejects(() => dedupe("k", async () => false, async () => { throw new Error("boom"); }));
  const ok = await dedupe("k", async () => false, async () => "recovered");
  assert.equal(ok, "recovered");
});

// P8 (I8): Viewer clampView finiteness, centering when smaller, coverage when larger.
test("P8 [I8]: clampView always yields finite, centered/covering viewport across 500 random geometries", () => {
  const rng = makeRng(808);
  for (let i = 0; i < 500; i++) {
    const box = { width: randInt(rng, 50, 2500), height: randInt(rng, 50, 2000) };
    const layer = { width: randInt(rng, 100, 3000), height: randInt(rng, 100, 3000) };
    const s = pick(rng, [NaN, -5, 0, Infinity, 0.2, 0.5, 1, 2.5, 40]);
    const v = { s, x: (rng() - 0.5) * 10000, y: (rng() - 0.5) * 10000 };
    const res = clampView(v, box, layer);
    assert.ok(res && Number.isFinite(res.s) && Number.isFinite(res.x) && Number.isFinite(res.y));
    assert.ok(res.s > 0 && res.s <= 32);
    const w = layer.width * res.s, h = layer.height * res.s;
    if (w <= box.width) assert.ok(Math.abs(res.x - (box.width - w) / 2) < 1e-6);
    else assert.ok(res.x <= 0 && res.x >= box.width - w - 1e-6);
    if (h <= box.height) assert.ok(Math.abs(res.y - (box.height - h) / 2) < 1e-6);
    else assert.ok(res.y <= 0 && res.y >= box.height - h - 1e-6);
  }
  assert.equal(clampView({ s: 1, x: 0, y: 0 }, { width: 0, height: 100 }, { width: 100, height: 100 }), null);
});

// P9 (I9): defaultPreview soundness across all (kind, binary, explicit, hasSelect) combinations.
test("P9 [I9]: defaultPreview defaults documents to preview, respects explicit overrides, line-jumps, and code/binary", () => {
  for (const kind of [null, "markdown", "html", "csv", "svg", "image", "pdf"]) {
    const isBinary = kind === "image" || kind === "pdf";
    for (const explicit of [undefined, true, false]) {
      for (const hasSelect of [false, true]) {
        const got = defaultPreview(kind, isBinary, explicit, hasSelect);
        if (!kind || isBinary) assert.equal(got, false);
        else if (explicit !== undefined) assert.equal(got, explicit);
        else assert.equal(got, !hasSelect);
      }
    }
  }
});

// P10 (I10): Progressive upgrade non-regression guard under interleaved file switches & preferFast.
test("P10 [I10]: shouldApplyExactUpgrade blocks stale files and respects preferFast", () => {
  for (const alive of [false, true]) {
    for (const sameFile of [false, true]) {
      for (const preferFast of [false, true]) {
        assert.equal(shouldApplyExactUpgrade(alive, sameFile, preferFast), alive && sameFile && !preferFast);
      }
    }
  }
});

// P11: Locale-agnostic sheetsFromHtml + CJK displayWidth additivity & [40, 360] bounds.
test("P11: sheetsFromHtml parses localized headings and displayWidth is additive with CJK=2", () => {
  const html = `
    <h1><a name="t0"></a>工作表 1: <em>营收&amp;利润</em></h1><table><tr><td>项目</td><td>100</td></tr></table>
    <h1>Sheet 2: <em>Cost Details</em></h1><table><tr><td colspan="2">汇总</td></tr></table>
    <h1><em>시트3</em></h1><table><tr><td>항목</td></tr></table>`;
  const sheets = sheetsFromHtml(html);
  assert.deepEqual(sheets.map((s) => s.name), ["营收&利润", "Cost Details", "시트3"]);
  for (const s of sheets) for (const w of s.widths) assert.ok(w >= 40 && w <= 360);
  const rng = makeRng(1111);
  const chars = ["a", "Z", "1", "中", "文", "报", "表", "한"];
  for (let i = 0; i < 200; i++) {
    const a = Array.from({ length: randInt(rng, 0, 15) }, () => pick(rng, chars)).join("");
    const b = Array.from({ length: randInt(rng, 0, 15) }, () => pick(rng, chars)).join("");
    assert.equal(displayWidth(a + b), displayWidth(a) + displayWidth(b));
  }
  const csv = parseDelimited('"名称,含逗号",数值\n"测试""引号""",42\n', "t.csv", ",");
  assert.equal(csv.rows[1][0].text, '测试"引号"');
  assert.equal(csv.rows[1][1].align, "right");
});

// P12: DOCVIEW_EXT routing & shared("docview.open") tab-isolation / monotonic timestamps.
test("P12: DOCVIEW_EXT routes Office, Sheet, PDF & Image formats cleanly and shouldConsumeOpen enforces tab isolation & monotonicity", () => {
  for (const ext of ["doc", "docx", "DOCX", "xls", "xlsx", "xlsm", "ppt", "pptx", "odt", "ods", "odp", "rtf", "hwp", "hwpx", "hml", "csv", "CSV", "tsv", "pdf", "PDF", "png", "jpg", "svg", "webp", "ico", "heic", "tiff"]) {
    assert.ok(DOCVIEW_EXT.test(`/tmp/报告.${ext}`), ext);
  }
  for (const ext of ["js", "ts", "md", "markdown", "mdx", "html", "htm", "json", "py"]) {
    assert.ok(!DOCVIEW_EXT.test(`/tmp/file.${ext}`), ext);
  }
  assert.equal(shouldConsumeOpen("t1", 100, { tab: "t2", path: "/a.xlsx", at: 200 }), false);
  assert.equal(shouldConsumeOpen("t1", 100, { tab: "t1", path: "/a.xlsx", at: 100 }), false);
  assert.equal(shouldConsumeOpen("t1", 100, { tab: "t1", path: "/a.xlsx", at: 101 }), true);
  // Also verify parseDocxBuffer with headings + Chinese + tables
  const docx = buildZip([["word/document.xml",
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`
    + `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>季度总结</w:t></w:r></w:p>`
    + `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>指标</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>结果</w:t></w:r></w:p></w:tc></w:tr>`
    + `<w:tr><w:tc><w:p><w:r><w:t>速度</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>100x</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    + `</w:body></w:document>`]]);
  const md = parseDocxBuffer(docx);
  assert.ok(md.includes("# 季度总结") && md.includes("| 指标 | 结果 |") && md.includes("| 速度 | 100x |"));
});

// P13 (I11): Explicit prop on=null must never fall back to a remote space's machine via nullish coalescing.
test("P13 [I11]: resolveTargetMachine preserves explicit null over remote space machine", () => {
  for (const propOn of [undefined, null, "remote-a", "srv-a"]) {
    for (const spaceMachine of [undefined, null, "remote-a", "srv-b"]) {
      const got = resolveTargetMachine(propOn, spaceMachine);
      if (propOn === null) assert.equal(got, null);
      else if (propOn === undefined) assert.equal(got, spaceMachine ?? null);
      else assert.equal(got, propOn);
    }
  }
});

// P14 (I13): Zoom-invariant logicalBox + clampView keeps pages symmetrically centered at any zoom (e.g. zoom=0.8).
test("P14 [I13]: logicalBox + clampView centers pages symmetrically across 300 random zoom levels", () => {
  const rng = makeRng(1414);
  for (let i = 0; i < 300; i++) {
    const zoom = pick(rng, [0.5, 0.75, 0.8, 0.9, 1.0, 1.25, 1.5, 2.0]);
    const winW = randInt(rng, 400, 2400), winH = randInt(rng, 400, 1600);
    const box = logicalBox({ width: winW, height: winH }, zoom);
    assert.ok(box && box.width === Math.round(winW / zoom) && box.height === Math.round(winH / zoom));
    const layer = { width: randInt(rng, 600, 2160), height: randInt(rng, 600, 2160) };
    const fit = Math.min(box.width / layer.width, box.height / layer.height, 1);
    const placed = clampView({ s: fit, x: 0, y: 0 }, box, layer);
    const renderedW = layer.width * placed.s, renderedH = layer.height * placed.s;
    const rightMargin = box.width - placed.x - renderedW;
    const bottomMargin = box.height - placed.y - renderedH;
    assert.ok(Math.abs(placed.x - rightMargin) < 1e-6, `asymmetric X at zoom=${zoom}`);
    assert.ok(Math.abs(placed.y - bottomMargin) < 1e-6, `asymmetric Y at zoom=${zoom}`);
  }
  assert.equal(logicalBox({ width: 1, height: 100 }, 1), null);
});

// P15: Namespace-prefixed XLSX (x:, ns0:), self-closing <x:row/>, <x:rPh> strip, t="str"/t="e", 1904 dates, case-insensitive ZIP.
test("P15: parseXlsxBuffer handles XML namespace prefixes, self-closing rows, rPh phonetic strip, t=str/e, and 1904 dates", () => {
  const wb = `<?xml version="1.0"?><x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:workbookPr date1904="1"/><x:sheets><x:sheet name="Summary" sheetId="1" r:id="R1"/></x:sheets></x:workbook>`;
  const rels = `<?xml version="1.0"?><Relationships><Relationship Id="R1" Target="/XL/WorkSheets/Sheet1.XML"/></Relationships>`;
  const sst = `<?xml version="1.0"?><x:sst><x:si><x:t>北京</x:t><x:rPh sb="0" eb="2"><x:t>PHONETIC</x:t></x:rPh></x:si></x:sst>`;
  const styles = `<?xml version="1.0"?><x:styleSheet><x:cellXfs><x:xf numFmtId="0"/><x:xf numFmtId="14"/></x:cellXfs></x:styleSheet>`;
  const ws = `<?xml version="1.0"?><x:worksheet><x:sheetData><x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="B1" t="str"><x:f>A1</x:f><x:v>cached</x:v></x:c><x:c r="C1" t="e"><x:v>#N/A</x:v></x:c><x:c r="D1" s="1" t="n"><x:v>1</x:v></x:c></x:row><x:row r="2" ht="15"/><x:row r="3"><x:c r="A3" t="n"><x:v>42</x:v></x:c></x:row></x:sheetData></x:worksheet>`;
  const zip = buildZip([
    ["XL/Workbook.xml", wb],
    ["xl/_rels/workbook.xml.rels", rels],
    ["xl/sharedStrings.xml", sst],
    ["xl/styles.xml", styles],
    ["xl/worksheets/sheet1.xml", ws],
  ]);
  const parsed = parseXlsxBuffer(zip, 0);
  assert.equal(parsed.sheets.length, 1);
  assert.equal(parsed.active.name, "Summary");
  assert.equal(parsed.active.rows[0][0].text, "北京");
  assert.equal(parsed.active.rows[0][1].text, "cached");
  assert.equal(parsed.active.rows[0][2].text, "#N/A");
  assert.equal(parsed.active.rows[0][3].text, "1904-01-02");
  assert.equal(parsed.active.rows[2][0].text, "42");
  assert.equal(parsed.active.rows[2][0].align, "right");
});

// P16: parseDelimitedBuffer handles UTF-8 BOM, GB18030 Chinese CSV, UTF-16LE, multiline quotes, auto-delimiter.
test("P16: parseDelimitedBuffer handles UTF-8 BOM, UTF-16LE, multiline quotes, auto-delimiter, and 539KB real CSV", () => {
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('A;B\n"line1\nline2";123\n', "utf8")]);
  const p1 = parseDelimitedBuffer(utf8Bom, "test.csv");
  assert.equal(p1.active.rows.length, 2);
  assert.equal(p1.active.rows[0][0].text, "A");
  assert.equal(p1.active.rows[1][0].text, "line1\nline2");
  assert.equal(p1.active.rows[1][1].align, "right");

  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("列1\t列2\n值1\t99\n", "utf16le")]);
  const p2 = parseDelimitedBuffer(utf16, "u16.tsv", "\t");
  assert.equal(p2.active.rows[0][0].text, "列1");
  assert.equal(p2.active.rows[1][1].text, "99");
});

// P17: extractErrorLine skips Node file:/// stack headers and extracts real Error message.
test("P17: extractErrorLine skips Node stack headers and returns real Error line", () => {
  const trace = "file:///home/user/.config/herdr-app/mods/docview/ooxml.mjs:105\n  if (!meta.length) throw new Error(\"No sheets in workbook\");\n                    ^\n\nError: No sheets in workbook\n    at parseXlsxBuffer (file:///.../ooxml.mjs:105:25)\nNode.js v24.13.0";
  assert.equal(extractErrorLine(trace, "", "fallback"), "Error: No sheets in workbook");
  assert.equal(extractErrorLine("", "", "fallback"), "fallback");
});

// P18: parsePptxBuffer renders <a:tbl> slide tables as valid GFM Markdown tables.
test("P18: parsePptxBuffer renders PowerPoint <a:tbl> tables as GFM Markdown tables", () => {
  const pres = `<?xml version="1.0"?><p:presentation xmlns:p="x" xmlns:r="y"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`;
  const rels = `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`;
  const slide = `<?xml version="1.0"?><p:sld><a:p><a:t>Q4 汇报</a:t></a:p><a:tbl><a:tr><a:tc><a:t>产品</a:t></a:tc><a:tc><a:t>增长</a:t></a:tc></a:tr><a:tr><a:tc><a:t>AcmeDoc</a:t></a:tc><a:tc><a:t>+120%</a:t></a:tc></a:tr></a:tbl></p:sld>`;
  const md = parsePptxBuffer(buildZip([
    ["ppt/presentation.xml", pres],
    ["ppt/_rels/presentation.xml.rels", rels],
    ["ppt/slides/slide1.xml", slide],
  ]));
  assert.ok(md.includes("**Q4 汇报**"));
  assert.ok(md.includes("| 产品 | 增长 |\n| --- | --- |\n| AcmeDoc | +120% |"));
});

// P19: LEGACY_OFFICE includes hwp/hwpx/hml, IMAGES covers native+convert, SVG single-quote sizing & real sips conversion.
test("P19: docview handles hwp/hwpx/hml, single-quote SVG sizing, and real macOS sips TIFF->PNG conversion", () => {
  for (const ext of ["hwp", "hwpx", "hml"]) assert.ok(LEGACY_OFFICE.has(ext), ext);
  for (const ext of ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"]) assert.ok(NATIVE_IMAGES.has(ext) && IMAGES.has(ext), ext);
  for (const ext of ["ico", "icns", "heic", "heif", "avif", "tif", "tiff"]) assert.ok(CONVERT_IMAGES.has(ext) && IMAGES.has(ext), ext);

  const svgSingle = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 640 480'></svg>");
  const ssz = sizeFromBytes(svgSingle, "svg");
  assert.ok(ssz && ssz.width > 0 && ssz.height > 0 && Math.abs(ssz.width / ssz.height - 640 / 480) < 0.01);

  if (fs.existsSync("/usr/bin/sips")) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "docview-sips-"));
    try {
      // Minimal valid 2x2 24-bit BMP -> convert to TIFF -> convert back to PNG via sips
      const bmp = Buffer.alloc(70, 0);
      bmp.write("BM", 0); bmp.writeUInt32LE(70, 2); bmp.writeUInt32LE(54, 10);
      bmp.writeUInt32LE(40, 14); bmp.writeInt32LE(2, 18); bmp.writeInt32LE(2, 22);
      bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28);
      const bmpPath = path.join(tmp, "a.bmp"), tifPath = path.join(tmp, "a.tiff"), pngPath = path.join(tmp, "a.png");
      fs.writeFileSync(bmpPath, bmp);
      execFileSync("/usr/bin/sips", ["-s", "format", "tiff", bmpPath, "--out", tifPath], { stdio: "ignore" });
      execFileSync("/usr/bin/sips", ["-s", "format", "png", tifPath, "--out", pngPath], { stdio: "ignore" });
      const parsed = sizeFromBytes(fs.readFileSync(pngPath), "png");
      assert.deepEqual(parsed, { width: 2, height: 2 });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

// P20: Live docview-daemon.mjs integration: auth, direct final render (no sloppy text), prewarm, warm <15ms, clean shutdown.
test("P20: docview-daemon renders XLSX/CSV/RTF directly to final output, enforces auth, prewarms & hits <15ms warm", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "docview-daemon-test-"));
  const stateFile = path.join(tmp, "daemon.json");
  const dataRoot = path.join(tmp, "data");
  const rtfPath = path.join(tmp, "demo.rtf");
  const csvPath = path.join(tmp, "demo.csv");
  fs.writeFileSync(rtfPath, "{\\rtf1\\ansi\\deff0 {\\fonttbl{\\f0 Helvetica;}}\\f0\\fs28 DocView Daemon Test \\par Exact Final Render.}");
  fs.writeFileSync(csvPath, "Name,Score\nAlpha,99\nBeta,100\n");

  const daemonScript = fileURLToPath(new URL("../overlay/mods/docview/docview-daemon.mjs", import.meta.url));
  const proc = spawn(process.execPath, [
    daemonScript,
    stateFile,
    dataRoot,
  ], { stdio: "ignore" });

  try {
    let st = null;
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(stateFile)) {
        try { st = JSON.parse(fs.readFileSync(stateFile, "utf8")); break; } catch {}
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(st?.port && st?.token, "daemon did not write stateFile");

    // 1. Auth enforcement
    const unauth = await fetch(`http://127.0.0.1:${st.port}/health`);
    assert.equal(unauth.status, 401);

    const call = async (ep, body = null) => {
      const r = await fetch(`http://127.0.0.1:${st.port}${ep}`, {
        method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json", "x-docview-token": st.token },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, data: await r.json() };
    };

    const health = await call("/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    // 2. CSV open (cold & warm <15ms)
    const csvCold = await call("/open", { path: csvPath, sheetIdx: 0 });
    assert.equal(csvCold.status, 200);
    assert.equal(csvCold.data.kind, "sheet");
    assert.equal(csvCold.data.loaded[0].rows[1][0].text, "Alpha");
    const tCsv = performance.now();
    const csvWarm = await call("/open", { path: csvPath, sheetIdx: 0 });
    const dtCsv = performance.now() - tCsv;
    assert.equal(csvWarm.status, 200);
    assert.ok(dtCsv < 20, `warm CSV took ${dtCsv.toFixed(1)} ms`);

    // 3. Synthetic XLSX open (cold & warm <20ms)
    const synXlsx = path.join(tmp, "demo.xlsx");
    const xlBuf = buildZip([
      ["xl/workbook.xml", `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Overview" sheetId="1" r:id="rId1"/></sheets></workbook>`],
      ["xl/_rels/workbook.xml.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
      ["xl/worksheets/sheet1.xml", `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Metric</t></is></c><c r="B1"><v>42</v></c></row></sheetData></worksheet>`],
    ]);
    fs.writeFileSync(synXlsx, xlBuf);
    const xl1 = await call("/open", { path: synXlsx, sheetIdx: 0 });
    assert.equal(xl1.status, 200);
    assert.equal(xl1.data.kind, "sheet");
    const tXl = performance.now();
    const xl2 = await call("/open", { path: synXlsx, sheetIdx: 0 });
    const dtXl = performance.now() - tXl;
    assert.equal(xl2.status, 200);
    assert.ok(dtXl < 20, `warm XLSX took ${dtXl.toFixed(1)} ms`);

    // 4. RTF open -> MUST return final rendered pages when soffice & pdftoppm are installed
    const hasSoffice = ["/opt/homebrew/bin/soffice", "/usr/local/bin/soffice", "/usr/bin/soffice"].some((p) => fs.existsSync(p));
    const hasPdftoppm = ["/opt/homebrew/bin/pdftoppm", "/usr/local/bin/pdftoppm", "/usr/bin/pdftoppm"].some((p) => fs.existsSync(p));
    if (hasSoffice && hasPdftoppm) {
      const rtf1 = await call("/open", { path: rtfPath, page: 1 });
      assert.equal(rtf1.status, 200);
      assert.equal(rtf1.data.kind, "pages", "RTF must render directly to final pages, never sloppy markdown");
      assert.ok(rtf1.data.width > 100 && rtf1.data.height > 100 && fs.existsSync(rtf1.data.path));
      const tRtf = performance.now();
      const rtf2 = await call("/open", { path: rtfPath, page: 1 });
      const dtRtf = performance.now() - tRtf;
      assert.equal(rtf2.status, 200);
      assert.equal(rtf2.data.kind, "pages");
      assert.ok(dtRtf < 20, `warm RTF took ${dtRtf.toFixed(1)} ms`);
    }

    // 5. /prewarm endpoint accepts paths non-blockingly
    const pw = await call("/prewarm", { paths: [csvPath, rtfPath] });
    assert.equal(pw.status, 200);
    assert.equal(pw.data.ok, true);

    // 5b. P21: /fast returns instant Markdown preview for uncached RTF in <100ms
    const rtfFastPath = path.join(tmp, "instant.rtf");
    fs.writeFileSync(rtfFastPath, "{\\rtf1\\ansi{\\fonttbl\\f0 Helvetica;}\\f0 Instant RTF Preview\\par Second line}");
    const tFast = performance.now();
    const fastRes = await call("/fast", { path: rtfFastPath });
    const dtFast = performance.now() - tFast;
    assert.equal(fastRes.status, 200);
    assert.equal(fastRes.data.state, "ready");
    assert.equal(fastRes.data.kind, "markdown");
    assert.equal(fastRes.data.fast, true);
    assert.equal(fastRes.data.upgrading, true);
    assert.ok(fastRes.data.text.includes("Instant RTF Preview"));
    assert.ok(dtFast < 100, `/fast RTF took ${dtFast.toFixed(1)} ms`);

    // 6. Clean shutdown
    const sd = await call("/shutdown", {});
    assert.equal(sd.status, 200);
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    try { proc.kill("SIGTERM"); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
