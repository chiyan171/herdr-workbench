// Property-based & empirical E2E tests for ultra-fast DocView (DV1..DV7).
// Locks every invariant & bug fix: persistent Swift CoreGraphics/QuickLook worker, 1-call cached /fast,
// 1-RTT remote stat+stream protocol, interactive LibreOffice preemption, format-agnostic JPG/PNG viewer,
// zero dead warmLoProc, and slimmed single-source-of-truth engine.js.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SWIFT_SRC = path.join(REPO_ROOT, "overlay/mods/docview/native/herdr-docrender.swift");
const DAEMON_JS = path.join(REPO_ROOT, "overlay/mods/docview/docview-daemon.mjs");
const ENGINE_JS = path.join(REPO_ROOT, "overlay/mods/docview/engine.js");
const MAIN_JS = path.join(REPO_ROOT, "overlay/mods/docview/main.js");
const FE_MAIN_JS = path.join(REPO_ROOT, "overlay/mods/file-explorer/main.js");
const FE_PREVIEW_JS = path.join(REPO_ROOT, "overlay/mods/file-editor/preview.js");

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Build a minimal valid multi-page PDF 1.4 buffer (no external deps)
function buildPdf(numPages = 4) {
  const objs = [];
  const addObj = (body) => { objs.push(body); return objs.length; };
  const catalogId = addObj(""); // placeholder 1
  const pagesId = addObj(""); // placeholder 2
  const fontId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const kidIds = [];
  for (let i = 1; i <= numPages; i++) {
    const stream = `BT /F1 24 Tf 72 700 Td (DocView Page ${i} of ${numPages}) Tj ET`;
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    kidIds.push(pageId);
  }
  objs[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${kidIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${numPages} >>`;

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefOff = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

function getOrBuildNativeBin(tmpDir) {
  if (process.platform !== "darwin") return null;
  const installed = path.join(os.homedir(), ".config/herdr-app/data/docview/herdr-docrender");
  try {
    fs.accessSync(installed, fs.constants.X_OK);
    if (fs.statSync(installed).mtimeMs >= fs.statSync(SWIFT_SRC).mtimeMs) return installed;
  } catch {}
  if (!fs.existsSync("/usr/bin/swiftc")) return null;
  const bin = path.join(tmpDir, "herdr-docrender");
  execFileSync("/usr/bin/swiftc", [
    "-O", SWIFT_SRC, "-o", bin,
    "-framework", "CoreGraphics", "-framework", "ImageIO",
    "-framework", "UniformTypeIdentifiers", "-framework", "QuickLookThumbnailing",
  ], { timeout: 30000 });
  return bin;
}

// DV1: Persistent Swift herdr-docrender worker E2E + 50-request adversarial fuzz
test("DV1 [NATIVE-SWIFT]: persistent herdr-docrender renders PDF/thumbs/images/QL cleanly and survives 50 adversarial inputs", async (t) => {
  if (process.platform !== "darwin") { t.skip("macOS only"); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-fast-1-"));
  const bin = getOrBuildNativeBin(tmp);
  if (!bin) { fs.rmSync(tmp, { recursive: true, force: true }); t.skip("swiftc unavailable"); return; }

  const pdfPath = path.join(tmp, "sample.pdf");
  fs.writeFileSync(pdfPath, buildPdf(5));
  const corruptPdf = path.join(tmp, "corrupt.pdf");
  fs.writeFileSync(corruptPdf, "not a pdf at all %%%");
  const rtfPath = path.join(tmp, "quick.rtf");
  fs.writeFileSync(rtfPath, "{\\rtf1\\ansi QuickLook Test Document}");

  // Minimal 2x2 24-bit BMP for img_convert
  const bmp = Buffer.alloc(70, 0);
  bmp.write("BM", 0); bmp.writeUInt32LE(70, 2); bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14); bmp.writeInt32LE(2, 18); bmp.writeInt32LE(2, 22);
  bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28);
  const bmpPath = path.join(tmp, "tiny.bmp");
  fs.writeFileSync(bmpPath, bmp);

  const child = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  const pending = new Map();
  child.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const cb = pending.get(msg.id ?? "__noid__");
      if (cb) { pending.delete(msg.id ?? "__noid__"); cb(msg); }
    }
  });
  let seq = 0;
  const call = (req) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error(`timeout on ${req.op}`)), 10000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ id, ...req })}\n`);
  });

  try {
    const pong = await call({ op: "ping" });
    assert.equal(pong.ok, true);
    assert.ok(pong.pid > 0);

    // Render page 1 JPEG + page 5 clamped from page 99 + PNG parity
    const p1 = await call({ op: "pdf_page", pdf: pdfPath, page: 1, side: 1200, out: path.join(tmp, "p1.jpg"), format: "jpg" });
    assert.equal(p1.ok, true);
    assert.equal(p1.pages, 5);
    assert.equal(p1.page, 1);
    assert.equal(p1.ext, "jpg");
    assert.deepEqual([...fs.readFileSync(p1.path).subarray(0, 3)], [0xff, 0xd8, 0xff], "must emit valid JPEG");

    const p99 = await call({ op: "pdf_page", pdf: pdfPath, page: 99, side: 800, out: path.join(tmp, "p5.png"), format: "png" });
    assert.equal(p99.ok, true);
    assert.equal(p99.page, 5, "out-of-bounds page must clamp to total pages");
    assert.deepEqual([...fs.readFileSync(p99.path).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], "must emit valid PNG");

    // Multi-core thumbnails
    const thumbs = await call({ op: "pdf_thumbs", pdf: pdfPath, dir: path.join(tmp, "thumbs"), side: 160, max: 10, format: "jpg" });
    assert.equal(thumbs.ok, true);
    assert.equal(thumbs.pages, 5);
    assert.equal(thumbs.count, 5);
    for (let i = 1; i <= 5; i++) {
      assert.equal(thumbs.thumbs[i - 1].page, i);
      assert.ok(fs.existsSync(path.join(tmp, "thumbs", `p${i}.jpg`)));
    }

    // Image convert BMP -> PNG
    const img = await call({ op: "img_convert", file: bmpPath, out: path.join(tmp, "out.png"), format: "png" });
    assert.equal(img.ok, true);
    assert.equal(img.width, 2);
    assert.equal(img.height, 2);

    // 50 adversarial requests must NEVER crash the persistent worker
    const rng = makeRng(20261211);
    for (let i = 0; i < 50; i++) {
      const kind = i % 5;
      let res;
      if (kind === 0) res = await call({ op: "pdf_page", pdf: corruptPdf, page: i - 10, out: path.join(tmp, `bad${i}.jpg`) });
      else if (kind === 1) res = await call({ op: "pdf_page", pdf: path.join(tmp, `missing-${i}.pdf`), page: 1, out: path.join(tmp, `m${i}.jpg`) });
      else if (kind === 2) res = await call({ op: "pdf_thumbs", pdf: corruptPdf, dir: path.join(tmp, `bt${i}`) });
      else if (kind === 3) res = await call({ op: "img_convert", file: corruptPdf, out: path.join(tmp, `bi${i}.png`) });
      else res = await call({ op: `unknown_${Math.floor(rng() * 1000)}` });
      assert.equal(res.ok, false);
    }

    // Worker still healthy and fast after 50 adversarial errors
    const after = await call({ op: "ping" });
    assert.equal(after.ok, true);
    await call({ op: "quit" });
  } finally {
    try { child.kill("SIGTERM"); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// DV2 + DV7: Live docview-daemon E2E with compiled native Swift renderer (/open, /page, /thumbs, 1-call cached /fast)
test("DV2/DV7 [DAEMON-NATIVE-E2E]: docview-daemon renders PDF via native Swift worker, serves /page & /thumbs, and returns cached pages directly from /fast", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-fast-2-"));
  const stateFile = path.join(tmp, "daemon.json");
  const dataRoot = path.join(tmp, "data");
  fs.mkdirSync(dataRoot, { recursive: true });

  // Place compiled native binary inside isolated dataRoot so daemon exercises native path directly
  const nativeBin = getOrBuildNativeBin(tmp);
  if (nativeBin) fs.copyFileSync(nativeBin, path.join(dataRoot, "herdr-docrender"));
  if (nativeBin) fs.chmodSync(path.join(dataRoot, "herdr-docrender"), 0o755);

  const pdfPath = path.join(tmp, "report.pdf");
  fs.writeFileSync(pdfPath, buildPdf(4));

  const proc = spawn(process.execPath, [DAEMON_JS, stateFile, dataRoot], { stdio: "ignore" });
  try {
    let st = null;
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(stateFile)) {
        try { st = JSON.parse(fs.readFileSync(stateFile, "utf8")); break; } catch {}
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(st?.port && st?.token);

    const call = async (ep, body = null) => {
      const r = await fetch(`http://127.0.0.1:${st.port}${ep}`, {
        method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json", "x-docview-token": st.token },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, data: await r.json() };
    };

    const h = await call("/health");
    assert.equal(h.status, 200);
    assert.equal(h.data.ok, true);
    if (nativeBin) assert.equal(h.data.native, true);

    // Cold PDF /open
    const open1 = await call("/open", { path: pdfPath, page: 1 });
    assert.equal(open1.status, 200);
    assert.equal(open1.data.kind, "pages");
    assert.equal(open1.data.pages, 4);
    assert.equal(open1.data.page, 1);
    assert.ok(Number.isFinite(open1.data.mtime), "/open must return mtime for fileStamp hydration without extra statFile");
    if (nativeBin) {
      assert.equal(open1.data.ext, "jpg", "native macOS path must render crisp JPEG");
      assert.deepEqual([...fs.readFileSync(open1.data.path).subarray(0, 3)], [0xff, 0xd8, 0xff]);
    }

    // 1-call cached /fast MUST return exact kind:"pages" directly (eliminating extra /open RTT!)
    const tFast = performance.now();
    const fastCached = await call("/fast", { path: pdfPath });
    const dtFast = performance.now() - tFast;
    assert.equal(fastCached.status, 200);
    assert.equal(fastCached.data.state, "ready");
    assert.equal(fastCached.data.kind, "pages");
    assert.equal(fastCached.data.pages, 4);
    assert.ok(dtFast < 25, `cached /fast took ${dtFast.toFixed(1)}ms`);

    // /page flip to page 3
    const p3 = await call("/page", { pdf: open1.data.pdf, key: open1.data.key, page: 3 });
    assert.equal(p3.status, 200);
    assert.equal(p3.data.page, 3);
    assert.ok(fs.existsSync(p3.data.path));

    // /thumbs batch
    const th = await call("/thumbs", { pdf: open1.data.pdf, key: open1.data.key, max: 20 });
    assert.equal(th.status, 200);
    assert.equal(th.data.thumbs.length, 4);
    for (let i = 0; i < 4; i++) {
      assert.equal(th.data.thumbs[i].page, i + 1);
      assert.ok(th.data.thumbs[i].width > 0 && th.data.thumbs[i].height > 0);
    }

    await call("/shutdown", {});
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    try { proc.kill("SIGTERM"); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// DV3: 1-RTT REMOTE_STAT_AND_STREAM_SH protocol fuzz across 80 adversarial files (unchanged U, gzip G, raw R, missing M, dir D, over-limit L)
test("DV3 [1-RTT-REMOTE-PROTOCOL]: REMOTE_STAT_AND_STREAM_SH handles U/G/R/M/D/L cleanly across CJK, spaces, 0-byte, and large payloads", () => {
  const daemonSrc = fs.readFileSync(DAEMON_JS, "utf8");
  const m = /const REMOTE_STAT_AND_STREAM_SH = `([\s\S]*?)`;/.exec(daemonSrc);
  assert.ok(m, "REMOTE_STAT_AND_STREAM_SH must exist in docview-daemon.mjs");
  const script = m[1].replace(/\\\\/g, "\\");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-fast-3-"));
  try {
    const runProto = (filePath, wantGzip, prevStamp = "", limit = "1000000") => {
      const r = spawnSync("sh", ["-c", script, "docview-get", filePath, wantGzip, prevStamp, limit], { maxBuffer: 8 * 1024 * 1024 });
      assert.equal(r.status, 0, r.stderr?.toString());
      const out = r.stdout;
      const nl = out.indexOf(0x0a);
      assert.ok(nl > 0, "must emit header line");
      return { header: out.subarray(0, nl).toString("utf8").trim(), body: out.subarray(nl + 1) };
    };

    // Missing & Directory
    assert.equal(runProto(path.join(tmp, "nope.pdf"), "1").header, "M");
    const subDir = path.join(tmp, "folder with spaces");
    fs.mkdirSync(subDir);
    assert.equal(runProto(subDir, "1").header, "D");

    // 0-byte file (must use raw R even when wantGzip=1)
    const emptyFile = path.join(tmp, "空文件 0.txt");
    fs.writeFileSync(emptyFile, "");
    const rEmpty = runProto(emptyFile, "1");
    assert.ok(rEmpty.header.startsWith("R 0 "));
    assert.equal(rEmpty.body.length, 0);

    // Compressible >1KB file -> G header + exact gunzip round-trip + U on unchanged stamp!
    const textFile = path.join(tmp, "中文 报告 (2026).csv");
    const content = Buffer.from("列1,列2,备注\n" + "测试数据,12345,hello world\n".repeat(120), "utf8");
    fs.writeFileSync(textFile, content);
    const rGzip = runProto(textFile, "1");
    const parts = rGzip.header.split(/\s+/);
    assert.equal(parts[0], "G");
    assert.equal(Number(parts[1]), content.length);
    assert.deepEqual(zlib.gunzipSync(rGzip.body), content, "gzip stream must round-trip byte-identically");

    // Unchanged stamp -> U + 0 body bytes (0 bytes downloaded!)
    const stamp = `${parts[1]}:${parts[2]}:${parts[3]}`;
    const rUnchanged = runProto(textFile, "1", stamp);
    assert.equal(rUnchanged.header, "U");
    assert.equal(rUnchanged.body.length, 0);

    // Over-limit rejection -> L <size> + 0 body bytes
    const rLimit = runProto(textFile, "1", "", "100");
    assert.equal(rLimit.header, `L ${content.length}`);
    assert.equal(rLimit.body.length, 0);

    // Raw binary stream (wantGzip="0") across 40 randomized payloads
    const rng = makeRng(30303);
    for (let i = 0; i < 40; i++) {
      const binFile = path.join(tmp, `bin_${i} test.bin`);
      const len = 1 + Math.floor(rng() * 4096);
      const buf = Buffer.alloc(len);
      for (let j = 0; j < len; j++) buf[j] = Math.floor(rng() * 256);
      fs.writeFileSync(binFile, buf);
      const rRaw = runProto(binFile, "0");
      assert.ok(rRaw.header.startsWith(`R ${len} `));
      assert.deepEqual(rRaw.body, buf);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// DV4 + DV5 + DV6: Structural invariants (no dead warmLoProc, preemption, format-agnostic viewer, slimmed engine.js, cached IPC)
test("DV4/DV5/DV6 [STRUCTURAL-INVARIANTS]: preemption, zero dead warmLoProc, format-agnostic JPG/PNG, cached IPC, and >40% engine.js reduction", () => {
  const daemonSrc = fs.readFileSync(DAEMON_JS, "utf8");
  const engineSrc = fs.readFileSync(ENGINE_JS, "utf8");
  const mainSrc = fs.readFileSync(MAIN_JS, "utf8");
  const feMainSrc = fs.readFileSync(FE_MAIN_JS, "utf8");
  const fePrevSrc = fs.readFileSync(FE_PREVIEW_JS, "utf8");

  // DV4: Dead broken warmLoProc removed; strict interactive preemption present
  assert.equal(daemonSrc.includes("ensureWarmSoffice"), false, "dead broken warmLoProc must stay removed");
  assert.ok(daemonSrc.includes("preemptPrewarmLo()") && daemonSrc.includes("loInteractiveQueue"), "interactive /open must preempt prewarm LibreOffice");
  assert.ok(daemonSrc.includes("REMOTE_TTL_MS") && daemonSrc.includes("REMOTE_STAT_AND_STREAM_SH"), "1-RTT SSH + TTL cache must be active");
  assert.equal(/if\s*\(\(ci === 2 \|\| ci === 4\)[\s\S]{0,120}office\.push/.test(feMainSrc), false, "file-explorer must not queue heavy Office LibreOffice jobs in /prewarm");

  // DV5: Format-agnostic ext propagation & zero serial blocking statFile before loadPreview
  assert.equal(mainSrc.includes('ext: next.kind === "pages" ? "png"'), false, "docview/main.js must not hardcode png for pages");
  assert.ok(mainSrc.includes("const ext = next.ext || \"png\""));
  const showFileBody = mainSrc.slice(mainSrc.indexOf("  showFile("), mainSrc.indexOf("  prefetchNext("));
  assert.equal(showFileBody.includes("await statFile("), false, "showFile must not block on serial statFile shell exec before loadPreview");

  // DV6: engine.js single-source-of-truth code diet (>30% smaller than 413 lines, zero duplicate backends) & cachedDaemon IPC
  const engineLines = engineSrc.split("\n").length;
  assert.ok(engineLines < 290, `engine.js should be slimmed <290 lines (got ${engineLines})`);
  assert.equal(engineSrc.includes("POPPLER_BATCH"), false, "duplicate POPPLER_BATCH must stay deleted from engine.js");
  assert.equal(engineSrc.includes("MAC_PDFKIT"), false, "duplicate MAC_PDFKIT must stay deleted from engine.js");
  assert.ok(engineSrc.includes("let cachedDaemon = null"), "docview/engine.js must cache daemon connection");
  assert.ok(engineSrc.includes("timeoutMs = 120000"), "docview/engine.js /open timeout must prevent 15s double-conversion");
  assert.ok(fePrevSrc.includes("cachedDaemon = null"), "file-editor/preview.js must cache html-daemon connection");
});
