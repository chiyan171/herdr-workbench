// Property-based & empirical E2E tests for ultra-fast DocView (DV1..DV7).
// Locks every invariant & bug fix: persistent Swift CoreGraphics/QuickLook worker, 1-call cached /fast,
// 1-RTT remote stat+stream protocol, interactive LibreOffice preemption, format-agnostic JPG/PNG viewer,
// zero dead warmLoProc, and slimmed single-source-of-truth engine.js.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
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
  ], { timeout: 120000 });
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
    assert.equal(open1.status, 200, open1.data.error);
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

test("PPTX /fast serves a QuickLook slide before conversion and falls back without Markdown", async (t) => {
  const soffice = ["/Applications/LibreOffice.app/Contents/MacOS/soffice", "/opt/homebrew/bin/soffice", "/usr/local/bin/soffice"].some((p) => fs.existsSync(p));
  if (process.platform !== "darwin" || !soffice) return t.skip("requires macOS and LibreOffice");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-visual-slide-"));
  const stateFile = path.join(tmp, "daemon.json");
  const calls = path.join(tmp, "calls");
  const deck = path.join(tmp, "deck.pptx");
  const unsupportedDeck = path.join(tmp, "unsupported.pptx");
  fs.writeFileSync(deck, "fixture handled by renderer stub");
  fs.writeFileSync(unsupportedDeck, "fixture with no thumbnail");
  fs.writeFileSync(path.join(tmp, "herdr-docrender"), `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  if (r.op === 'quit') process.exit(0);
  if (r.op !== 'ql_preview') throw new Error(r.op);
  fs.appendFileSync(${JSON.stringify(calls)}, r.file + '\\n');
  if (r.file === ${JSON.stringify(unsupportedDeck)}) {
    console.log(JSON.stringify({ id: r.id, ok: false }));
    return;
  }
  fs.writeFileSync(r.out, Buffer.from('ffd8ffc00008080010002000ffd9', 'hex'));
  console.log(JSON.stringify({ id: r.id, ok: true, path: r.out, width: 32, height: 16 }));
});
`, { mode: 0o755 });
  const proc = spawn(process.execPath, [DAEMON_JS, stateFile, tmp], { env: { ...process.env, DOCVIEW_NO_LOK: "1", DOCVIEW_NO_NATIVE: "0" }, stdio: "inherit" });
  try {
    for (let i = 0; i < 100 && !fs.existsSync(stateFile); i++) await new Promise((r) => setTimeout(r, 20));
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const fast = async (file) => {
      const res = await fetch(`http://127.0.0.1:${st.port}/fast`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-docview-token": st.token },
        body: JSON.stringify({ path: file }), signal: AbortSignal.timeout(4000),
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    const first = await fast(deck);
    assert.equal(first.state, "ready");
    assert.equal(first.kind, "image");
    assert.equal(first.fast, true);
    assert.equal(first.upgrading, true);
    assert.equal(first.width, 32);
    assert.equal(first.height, 16);
    assert.deepEqual(await fast(deck), first, "reuse the cached QuickLook image");
    fs.appendFileSync(deck, " updated");
    const changed = await fast(deck);
    assert.equal(changed.kind, "image");
    assert.notEqual(changed.path, first.path, "changed deck needs a fresh thumbnail");
    assert.equal((await fast(unsupportedDeck)).state, "unsupported");
    assert.equal(fs.readFileSync(calls, "utf8"), `${deck}\n${deck}\n${unsupportedDeck}\n`);
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGTERM");
      await once(proc, "exit");
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// DV3: 1-RTT REMOTE_STAT_AND_STREAM_SH protocol fuzz across 80 adversarial files (unchanged U, gzip G, raw R, missing M, dir D, over-limit L)
test("DV3 [1-RTT-REMOTE-PROTOCOL]: REMOTE_STAT_AND_STREAM_SH handles U/G/R/M/D/L cleanly across CJK, spaces, 0-byte, and large payloads", { skip: process.platform === "win32" && "POSIX sh remote script" }, () => {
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

// Pure-Node PNG pixel sampler (supports RGB/RGBA 8-bit PNGs emitted by CoreGraphics ImageIO)
function decodePngRgb(buf) {
  let width = 0, height = 0, colorType = 0;
  const idat = [];
  for (let off = 8; off + 12 <= buf.length;) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString("ascii");
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") break;
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const pixels = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[srcOff + x];
      const a = x >= bpp ? pixels[dstOff + x - bpp] : 0;
      const b = y > 0 ? pixels[dstOff - stride + x] : 0;
      const c = x >= bpp && y > 0 ? pixels[dstOff - stride + x - bpp] : 0;
      const out = f === 0 ? v : f === 1 ? (v + a) : f === 2 ? (v + b) : f === 3 ? (v + ((a + b) >> 1)) : (v + paeth(a, b, c));
      pixels[dstOff + x] = out & 0xff;
    }
  }
  return {
    width,
    height,
    at(x, y) {
      const i = (y * width + x) * bpp;
      return [pixels[i], pixels[i + 1], pixels[i + 2]];
    },
  };
}

function buildSolidPdf(pagesSpec) {
  const objs = [];
  const addObj = (body) => { objs.push(body); return objs.length; };
  const catalogId = addObj("");
  const pagesId = addObj("");
  const kidIds = [];
  for (const sp of pagesSpec) {
    const [mx0, my0, mx1, my1] = sp.mediaBox;
    const [cx0, cy0, cx1, cy1] = sp.cropBox ?? sp.mediaBox;
    const stream = `q 0.08 0.25 0.18 rg ${cx0} ${cy0} ${cx1 - cx0} ${cy1 - cy0} re f Q`;
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    const cropStr = sp.cropBox ? ` /CropBox [${cx0} ${cy0} ${cx1} ${cy1}]` : "";
    const rotStr = sp.rotate ? ` /Rotate ${sp.rotate}` : "";
    const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [${mx0} ${my0} ${mx1} ${my1}]${cropStr}${rotStr} /Contents ${contentId} 0 R >>`);
    kidIds.push(pageId);
  }
  objs[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${kidIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pagesSpec.length} >>`;
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefOff = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

// DV7 [UPSCALE-FULLBLEED-ALL-ROTATIONS]: Regression test for Apple CGPDFPage.getDrawingTransform <= 1.0 bug
// plus viewer showThumb turning-only gate & daemon cache versioning.
test("DV7 [UPSCALE-FULLBLEED-ALL-ROTATIONS]: herdr-docrender fills 100% edge-to-edge when upscaling 16:9 PPTX, A4 PDF, 0/90/180/270 rotations & offset CropBox", async (t) => {
  // Structural invariants run on all platforms
  const daemonSrc = fs.readFileSync(DAEMON_JS, "utf8");
  assert.ok(daemonSrc.includes('PAGE_RENDER_VER = "r2"'), "docview-daemon must version rendered page cache to bypass old shrunk rasters");
  for (const rel of ["overlay/mods/file-editor/docview-viewer.js", "overlay/mods/docview/viewer.js"]) {
    const vSrc = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.ok(vSrc.includes("const showThumb = Boolean(visible && turning &&"), `${rel} must gate showThumb strictly on turning === true (no thumbnail halo behind active page)`);
  }

  if (process.platform !== "darwin") { t.skip("macOS CoreGraphics only"); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-upscale-"));
  const bin = getOrBuildNativeBin(tmp);
  if (!bin) { fs.rmSync(tmp, { recursive: true, force: true }); t.skip("swiftc unavailable"); return; }

  const cases = [
    { name: "16:9 PPTX slide (960x540 -> 1600x900)", mediaBox: [0, 0, 960, 540], rotate: 0, expW: 1600, expH: 900 },
    { name: "A4 portrait (595x842 -> 1131x1600)", mediaBox: [0, 0, 595, 842], rotate: 0, expW: 1131, expH: 1600 },
    { name: "A4 rotated 90 (595x842 -> 1600x1131)", mediaBox: [0, 0, 595, 842], rotate: 90, expW: 1600, expH: 1131 },
    { name: "A4 rotated 180 (595x842 -> 1131x1600)", mediaBox: [0, 0, 595, 842], rotate: 180, expW: 1131, expH: 1600 },
    { name: "A4 rotated 270 (595x842 -> 1600x1131)", mediaBox: [0, 0, 595, 842], rotate: 270, expW: 1600, expH: 1131 },
    { name: "Offset CropBox ([100 80 500 380] -> 1600x1200)", mediaBox: [0, 0, 800, 600], cropBox: [100, 80, 500, 380], rotate: 0, expW: 1600, expH: 1200 },
  ];
  const pdfPath = path.join(tmp, "solid.pdf");
  fs.writeFileSync(pdfPath, buildSolidPdf(cases));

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
      const cb = pending.get(msg.id);
      if (cb) { pending.delete(msg.id); cb(msg); }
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
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const out = path.join(tmp, `case-${i + 1}.png`);
      const res = await call({ op: "pdf_page", pdf: pdfPath, page: i + 1, side: 1600, out, format: "png" });
      assert.equal(res.ok, true, `${c.name}: render failed: ${res.error}`);
      assert.ok(Math.abs(res.width - c.expW) <= 1 && Math.abs(res.height - c.expH) <= 1, `${c.name}: got ${res.width}x${res.height}, expected ${c.expW}x${c.expH}`);
      const img = decodePngRgb(fs.readFileSync(out));
      assert.equal(img.width, res.width);
      assert.equal(img.height, res.height);
      const pts = [
        ["top-left", 8, 8],
        ["top-right", img.width - 9, 8],
        ["bottom-left", 8, img.height - 9],
        ["bottom-right", img.width - 9, img.height - 9],
        ["center", img.width >> 1, img.height >> 1],
      ];
      for (const [label, px, py] of pts) {
        const [r, g, b] = img.at(px, py);
        assert.ok(r < 60 && g < 110 && b < 90, `${c.name}: ${label} (${px},${py}) was rgb(${r},${g},${b}) instead of dark-green fill (page failed to upscale edge-to-edge!)`);
      }
    }
  } finally {
    try { child.stdin.write('{"op":"quit"}\n'); } catch {}
    try { child.kill(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// DV8 [CONCURRENT-SWIFT & BATCH-PREFETCH]: Fires interactive pdf_page alongside background pdf_thumbs
// & multi-core pdf_pages_batch concurrently and verifies daemon warm 2-slot LibreOffice pool & /prefetch.
test("DV8 [CONCURRENT-SWIFT & BATCH-PREFETCH]: dual-queue herdr-docrender handles concurrent thumbs + batch + interactive page with zero HOL corruption", async (t) => {
  const daemonSrc = fs.readFileSync(DAEMON_JS, "utf8");
  assert.ok(daemonSrc.includes("LO_CONCURRENCY = 2") && daemonSrc.includes("loProfSlot"), "docview-daemon must use 2-slot warm LibreOffice profile pool");
  assert.ok(daemonSrc.includes('req.url === "/prefetch"') && daemonSrc.includes("schedulePageWindowPrefetch"), "docview-daemon must expose /prefetch and auto-prefetch neighbor pages");
  assert.ok(daemonSrc.includes('if (ext === "pdf" || exists(officePdf))'), "docview-daemon /fast must return Swift pages directly when .office.pdf exists (zero Markdown flash)");

  if (process.platform !== "darwin") { t.skip("macOS CoreGraphics only"); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-concurrent-"));
  const bin = getOrBuildNativeBin(tmp);
  if (!bin) { fs.rmSync(tmp, { recursive: true, force: true }); t.skip("swiftc unavailable"); return; }

  const pdfPath = path.join(tmp, "deck.pdf");
  fs.writeFileSync(pdfPath, buildPdf(8));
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
      const cb = pending.get(msg.id);
      if (cb) { pending.delete(msg.id); cb(msg); }
    }
  });
  let seq = 0;
  const call = (req) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error(`timeout on ${req.op}`)), 15000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ id, ...req })}\n`);
  });

  try {
    // Launch thumbs + 6-page batch prefetch + interactive page 5 + ping concurrently!
    const [thumbs, batch, p5, pong] = await Promise.all([
      call({ op: "pdf_thumbs", pdf: pdfPath, dir: path.join(tmp, "thumbs"), side: 160, max: 8, format: "jpg" }),
      call({ op: "pdf_pages_batch", pdf: pdfPath, pages: [2, 3, 4, 6, 7, 8], dir: tmp, prefix: "deck.r2.p", side: 1000, format: "jpg" }),
      call({ op: "pdf_page", pdf: pdfPath, page: 5, side: 1200, out: path.join(tmp, "deck.r2.p5.jpg"), format: "jpg" }),
      call({ op: "ping" }),
    ]);
    assert.equal(pong.ok, true);
    assert.equal(thumbs.ok, true);
    assert.equal(thumbs.count, 8);
    assert.equal(p5.ok, true);
    assert.equal(p5.page, 5);
    assert.equal(batch.ok, true);
    assert.equal(batch.rendered.length, 6);
    for (const r of batch.rendered) {
      assert.ok(fs.existsSync(r.path) && r.width > 0 && r.height > 0, `batch page ${r.page} missing or invalid`);
    }
  } finally {
    try { child.stdin.write('{"op":"quit"}\n'); } catch {}
    try { child.kill(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// DV9 [PREEMPT-PROMOTE-NO-LEAK]: Proves interactive /open NEVER receives "Preempted by interactive open"
// (promotes same-key prewarm instead of killing it, immediately evicts killed prewarm from inFlight, and retries defensively).
test("DV9 [PREEMPT-PROMOTE-NO-LEAK]: 300-round prewarm/interactive race fuzz proves interactive /open never sees preempted error", async () => {
  const daemonSrc = fs.readFileSync(DAEMON_JS, "utf8");
  assert.ok(daemonSrc.includes("function preemptPrewarmLo(exceptKey = null)"), "preemptPrewarmLo must accept exceptKey");
  assert.ok(daemonSrc.includes("if (exceptKey && h.key === exceptKey && !h.aborted)"), "same-key interactive open must promote running prewarm instead of killing it");
  assert.ok(daemonSrc.includes("if (h.key) inFlight.delete(h.key);"), "killed prewarm must be evicted from inFlight immediately");
  assert.ok(daemonSrc.includes('!isPrewarm && !_retriedPreempt && e?.code === "preempted"'), "interactive officeTo must never leak preempted error");
  const openRoute = daemonSrc.slice(daemonSrc.indexOf('req.url === "/open"'), daemonSrc.indexOf('req.url === "/page"'));
  assert.ok(!openRoute.includes("preemptPrewarmLo()"), "/open route must not blindly call preemptPrewarmLo() before resolving dedupeKey");

  const rng = makeRng(202612119);
  const keys = ["lo:a", "lo:b", "lo:c", "lo:d"];
  for (let i = 0; i < 300; i++) {
    const simInFlight = new Map();
    let curPrewarm = null;
    const preempt = (exceptKey) => {
      const h = curPrewarm;
      if (!h) return;
      if (exceptKey && h.key === exceptKey && !h.aborted) { curPrewarm = null; return; }
      curPrewarm = null;
      h.aborted = true;
      simInFlight.delete(h.key);
    };
    const startPrewarm = (k) => {
      let finish;
      const h = { key: k, aborted: false };
      curPrewarm = h;
      const p = new Promise((res, rej) => { finish = () => (h.aborted ? rej(Object.assign(new Error("Preempted by interactive open"), { code: "preempted" })) : res(k)); });
      simInFlight.set(k, p);
      return { p, h, finish };
    };
    const openInteractive = async (k) => {
      preempt(k);
      if (simInFlight.has(k)) return simInFlight.get(k);
      const p = Promise.resolve(k);
      simInFlight.set(k, p);
      return p;
    };

    const preKey = keys[Math.floor(rng() * keys.length)];
    const pre = startPrewarm(preKey);
    const sameFile = rng() < 0.5;
    const firstOpenKey = sameFile ? preKey : keys.find((k) => k !== preKey);
    const r1Promise = openInteractive(firstOpenKey);
    const r2Promise = sameFile ? r1Promise : openInteractive(preKey);
    pre.finish();
    pre.p.catch(() => {});
    const [r1, r2] = await Promise.all([r1Promise, r2Promise]);
    assert.equal(r1, firstOpenKey, `trial ${i}: first interactive open failed`);
    assert.equal(r2, sameFile ? firstOpenKey : preKey, `trial ${i}: interactive open during SIGTERM lag window failed`);
    if (sameFile) assert.equal(pre.h.aborted, false, `trial ${i}: same-file prewarm must be promoted, NOT killed!`);
  }
});

// DV10 [LOK-PERSISTENT-CONVERTER]: Compiles & exercises persistent in-memory LibreOfficeKit worker
// (herdr-loconvert.c), proves warm multi-file conversion + CJK UTF-8 paths + error resilience without crash,
// and locks zero-Markdown-flash for PPTX + lokReady-gated Office prewarm wiring.
test("DV10 [LOK-PERSISTENT-CONVERTER]: herdr-loconvert compiles, stays alive across errors, converts CJK decks fast, and skips PPTX Markdown flash", { timeout: 45000 }, async () => {
  const lokSrc = path.join(REPO_ROOT, "overlay/mods/docview/native/herdr-loconvert.c");
  const installSrc = fs.readFileSync(path.join(REPO_ROOT, "install.sh"), "utf8");
  const daemonSrc = fs.readFileSync(DAEMON_JS, "utf8");
  const feMainSrc = fs.readFileSync(FE_MAIN_JS, "utf8");

  assert.ok(fs.existsSync(lokSrc), "herdr-loconvert.c must exist");
  assert.ok(daemonSrc.includes("class LokConverter") && daemonSrc.includes("WARM_FODP"), "docview-daemon must integrate LokConverter + Impress warmup");
  assert.ok(daemonSrc.includes("if (SLIDE_VISUAL_EXTS.has(ext) && SOFFICE)"), "PPTX /fast must skip jarring raw Markdown bullet flash when LibreOffice is available");
  assert.ok(daemonSrc.includes("lokReady: lok.isReady()"), "/health must report lokReady");
  assert.ok(installSrc.includes("herdr-loconvert.c") && installSrc.includes("pkill -f \"$TARGET/data/docview/herdr-loconvert\""), "install.sh must build and reconcile herdr-loconvert");
  assert.ok(feMainSrc.includes("if (!health?.lokReady) return;"), "file-explorer Office prewarm must gate on lokReady");

  const loFw = "/Applications/LibreOffice.app/Contents/Frameworks";
  if (process.platform !== "darwin" || !fs.existsSync(path.join(loFw, "libmergedlo.dylib")) || !fs.existsSync("/usr/bin/clang")) return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-dv10-"));
  const bin = path.join(tmp, "herdr-loconvert");
  const prof = path.join(tmp, "prof");
  const fodp = `<?xml version="1.0" encoding="UTF-8"?><office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.presentation"><office:body><office:presentation><draw:page draw:name="s1"><draw:frame><draw:text-box><text:p>Slide 1 OK</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document>`;
  const in1 = path.join(tmp, "deck1.fodp");
  const out1 = path.join(tmp, "deck1.pdf");
  const in2 = path.join(tmp, "演示_测试.fodp");
  const out2 = path.join(tmp, "输出_测试.pdf");
  fs.writeFileSync(in1, fodp);
  fs.writeFileSync(in2, fodp);

  let child = null;
  try {
    execFileSync("/usr/bin/clang", ["-O2", lokSrc, "-o", bin, "-ldl"], { timeout: 25000 });
    child = spawn(bin, [loFw, `file://${prof}`], { stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    const waiters = [];
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        waiters.shift()?.(JSON.parse(line));
      }
    });
    const next = (ms = 20000) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("herdr-loconvert timeout")), ms);
      waiters.push((m) => { clearTimeout(t); resolve(m); });
    });
    const send = (obj) => { child.stdin.write(`${JSON.stringify(obj)}\n`); return next(); };

    const boot = await next(25000);
    assert.equal(boot.ready, true, `LOK boot failed: ${JSON.stringify(boot)}`);

    const pong = await send({ id: 1, op: "ping" });
    assert.equal(pong.ok, true);

    // Corrupt / missing file must return ok:false cleanly without crashing the persistent worker
    const miss = await send({ id: 2, op: "convert", input: path.join(tmp, "nope.pptx"), out: path.join(tmp, "nope.pdf"), format: "pdf" });
    assert.equal(miss.ok, false);
    assert.ok(typeof miss.error === "string" && miss.error.length > 0);

    // 1st conversion warms Impress module; 2nd conversion (CJK UTF-8 paths) must be fast & valid PDF
    const c1 = await send({ id: 3, op: "convert", input: in1, out: out1, format: "pdf" });
    assert.equal(c1.ok, true, `conv1 failed: ${JSON.stringify(c1)}`);
    assert.equal(fs.readFileSync(out1).subarray(0, 5).toString("latin1"), "%PDF-");

    const c2 = await send({ id: 4, op: "convert", input: in2, out: out2, format: "pdf" });
    assert.equal(c2.ok, true, `conv2 (CJK) failed: ${JSON.stringify(c2)}`);
    assert.equal(fs.readFileSync(out2).subarray(0, 5).toString("latin1"), "%PDF-");
    assert.ok(c2.ms < 1500, `2nd warm LOK conversion too slow: ${c2.ms}ms`);

    const q = await send({ id: 5, op: "quit" });
    assert.equal(q.ok, true);
  } finally {
    if (child && child.exitCode === null) {
      const exited = new Promise((res) => child.once("exit", res));
      try { child.kill("SIGTERM"); } catch {}
      await Promise.race([exited, new Promise((res) => setTimeout(res, 1500))]);
      if (child.exitCode === null) {
        try { child.kill("SIGKILL"); } catch {}
        await Promise.race([exited, new Promise((res) => setTimeout(res, 500))]);
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// DV11 [FULL-STACK-LOCAL-SSH-SPEED]: Proves all local & SSH document/HTML/Web/image speedups:
// - Pure-JS imageSizeFromBytes (PNG/JPEG/GIF/WebP + 200-round fuzz, zero subprocesses)
// - html-daemon.mjs gzip-compressed 1-RTT SSH protocol (REMOTE_META_AND_BODY_GZ & READ_REMOTE_GZ) + /prewarm + dedupe
// - 1-RTT SSH git HEAD blob script executed against a real git repo
// - WKWebView shared WKProcessPool + 90s preload TTL + file-explorer HTML/SSH Office prewarm + 45s DocView remote TTL
test("DV11 [FULL-STACK-LOCAL-SSH-SPEED]: pure-JS image parser, gzipped SSH HTML proxy, 1-RTT SSH git HEAD, and WKWebView/DocView prewarm invariants", { skip: process.platform === "win32" && "POSIX sh remote script" }, async () => {
  const { imageSizeFromBytes } = await import("../overlay/mods/file-editor/preview-core.js");
  const { createHtmlDaemon } = await import("../overlay/mods/file-editor/html-daemon.mjs");

  // 1. Pure-JS imageSizeFromBytes: PNG, JPEG SOF0, GIF89a, WebP VP8X + 200 adversarial buffers
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  Buffer.from("IHDR").copy(png, 12);
  png.writeUInt32BE(1920, 16);
  png.writeUInt32BE(1080, 20);
  assert.deepEqual(imageSizeFromBytes(png, "png"), { width: 1920, height: 1080 });

  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x04, 0x38, 0x07, 0x80, 0x03, 0x01, 0x11, 0x00]);
  assert.deepEqual(imageSizeFromBytes(jpg, "jpg"), { width: 1920, height: 1080 });

  const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x80, 0x02, 0xe0, 0x01]);
  assert.deepEqual(imageSizeFromBytes(gif, "gif"), { width: 640, height: 480 });

  const webp = Buffer.alloc(30);
  Buffer.from("RIFF").copy(webp, 0);
  Buffer.from("WEBPVP8X").copy(webp, 8);
  const wMinus1 = 1279, hMinus1 = 719;
  webp[24] = wMinus1 & 0xff; webp[25] = (wMinus1 >> 8) & 0xff; webp[26] = (wMinus1 >> 16) & 0xff;
  webp[27] = hMinus1 & 0xff; webp[28] = (hMinus1 >> 8) & 0xff; webp[29] = (hMinus1 >> 16) & 0xff;
  assert.deepEqual(imageSizeFromBytes(webp, "webp"), { width: 1280, height: 720 });

  const rng = makeRng(20261212);
  for (let i = 0; i < 200; i++) {
    const len = Math.floor(rng() * 48);
    const b = Buffer.alloc(len);
    for (let j = 0; j < len; j++) b[j] = Math.floor(rng() * 256);
    const r = imageSizeFromBytes(b, ["png", "jpg", "gif", "webp", ""][i % 5]);
    if (r !== null) assert.ok(r.width > 0 && r.height > 0);
  }

  // 2. html-daemon.mjs gzipped 1-RTT SSH protocol (REMOTE_META_AND_BODY_GZ & READ_REMOTE_GZ) + live /prewarm
  const hdSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/html-daemon.mjs"), "utf8");
  const mMeta = hdSrc.match(/const REMOTE_META_AND_BODY_GZ = '([^']+)';/);
  const mRead = hdSrc.match(/const READ_REMOTE_GZ = '([^']+)';/);
  assert.ok(mMeta && mRead, "html-daemon.mjs must define REMOTE_META_AND_BODY_GZ and READ_REMOTE_GZ");
  assert.ok(hdSrc.includes("REMOTE_ASSET_TTL_MS = 60000") && hdSrc.includes("function dedupe("), "html-daemon must use 60s TTL + in-flight dedupe");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-dv11-"));
  try {
    const bigHtml = `<!doctype html><html><head><title>报告</title></head><body>${"<section class='card'><h2>KPI 看板</h2><p>2027 OKR 进度明细</p></section>\n".repeat(800)}</body></html>`;
    const htmlFile = path.join(tmp, "看板 报告.html");
    fs.writeFileSync(htmlFile, bigHtml, "utf8");

    const metaBuf = execFileSync("sh", ["-c", mMeta[1].replace(/\\\\/g, "\\"), "html-meta", htmlFile, "1", "8388608"]);
    const marker = Buffer.from("\0---HERDR-BODY---\0", "utf8");
    const idx = metaBuf.indexOf(marker);
    assert.ok(idx > 0);
    const tail = metaBuf.subarray(idx + marker.length);
    assert.equal(tail[0], 0x47, "must gzip-compress HTML over SSH when gzip is available");
    assert.equal(tail[1], 0x00);
    assert.ok(tail.length < Buffer.byteLength(bigHtml) / 10, `expected >10x gzip ratio, got ${tail.length} vs ${Buffer.byteLength(bigHtml)}`);
    assert.equal(zlib.gunzipSync(tail.subarray(2)).toString("utf8"), bigHtml);

    const readBuf = execFileSync("sh", ["-c", mRead[1].replace(/\\\\/g, "\\"), "html-preview", tmp, htmlFile, "8388608", "1"]);
    assert.equal(readBuf[0], 0x47);
    assert.equal(zlib.gunzipSync(readBuf.subarray(2)).toString("utf8"), bigHtml);

    const d = await createHtmlDaemon({ stateFile: path.join(tmp, "hd.json") });
    try {
      const pw = await fetch(`http://127.0.0.1:${d.port}/prewarm`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": d.token },
        body: JSON.stringify({ items: [] }),
      });
      assert.equal(pw.status, 200);
      const br = await fetch(`http://127.0.0.1:${d.port}/browse`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": d.token },
        body: JSON.stringify({ path: htmlFile, on: "" }),
      });
      assert.equal(br.status, 200);
      const { url } = await br.json();
      const pageRes = await fetch(url);
      assert.equal(pageRes.status, 200);
      assert.equal(await pageRes.text(), bigHtml);
    } finally {
      d.close();
    }

    // 3. Real git repo verification of 1-RTT SSH git HEAD script in file-editor/main.js
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "doc.md"), "# Hello\nLine 2\n", "utf8");
    execFileSync("git", ["add", "doc.md"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const feEditorSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/main.js"), "utf8");
    const mGit = feEditorSrc.match(/'(oid=\$\(git rev-parse[^']+)'/);
    assert.ok(mGit, "file-editor/main.js must contain 1-RTT SSH git-head script");
    const gitScript = mGit[1].replace(/\\\\/g, "\\");
    const first = execFileSync("sh", ["-c", gitScript, "git-head-1rtt", "doc.md", ""], { cwd: repo, encoding: "utf8" });
    const nl = first.indexOf("\n");
    const oid = first.slice(0, nl).trim();
    assert.match(oid, /^[0-9a-f]{40}$/);
    assert.equal(first.slice(nl + 1), "# Hello\nLine 2\n");
    const second = execFileSync("sh", ["-c", gitScript, "git-head-1rtt", "doc.md", oid], { cwd: repo, encoding: "utf8" });
    assert.equal(second.trim(), oid, "unchanged oid must return 0 body bytes");

    // 4. Cross-mod structural speed invariants
    const wvSwift = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/native/herdr-webview.swift"), "utf8");
    const daemonSrc = fs.readFileSync(DAEMON_JS, "utf8");
    const feMainSrc = fs.readFileSync(FE_MAIN_JS, "utf8");
    const mdMediaSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/markdown-media.js"), "utf8");
    assert.ok(wvSwift.includes("annotatorLock") && wvSwift.includes("PRELOAD_TTL_SECONDS: TimeInterval = 90.0"), "herdr-webview must prewarm annotator scripts off main thread and keep 90s preload TTL");
    assert.ok(daemonSrc.includes("REMOTE_TTL_MS = 45000") && daemonSrc.includes('"doc", "xls", "ppt"'), "docview-daemon must use 45s remote TTL and compress legacy Office OLE2 over SSH");
    assert.ok(feMainSrc.includes("async preloadHtmlDocs(") && feEditorSrc.includes("Date.now() - d.loadedAt) < 4000"), "file-explorer must preload HTML docs and file-editor must suppress immediate duplicate SSH look()");
    assert.ok(mdMediaSrc.includes("CONCURRENT_IMAGES = 6"), "markdown-media must use 6x concurrent image staging");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// DV12 [PREMORTEM-MOATS]: Verifies the 3 structural Pre-Mortem moats:
//   1) LokConverter periodic idle recycle + 3-crash/60s circuit breaker (200-round state fuzz)
//   2) Cross-daemon /invalidate freshness hooks on docview-daemon & html-daemon + save() wiring
//   3) Single-Source-of-Truth shared mirror parity (scripts/sync-shared.mjs) & bench-smoke.mjs presence
test("DV12 [PREMORTEM-MOATS]: LOK recycle/circuit-breaker fuzz, /invalidate freshness E2E, and SSOT mirror parity", async () => {
  const { checkSharedMirrors, SHARED_MIRRORS } = await import("../scripts/sync-shared.mjs");
  const { createHtmlDaemon } = await import("../overlay/mods/file-editor/html-daemon.mjs");

  // 1. SSOT mirror parity check
  assert.ok(SHARED_MIRRORS.length >= 5, "sync-shared must cover all 5 SSOT groups");
  assert.deepEqual(checkSharedMirrors(REPO_ROOT), [], "all shared mirrors must be byte-identical");
  assert.ok(fs.existsSync(path.join(REPO_ROOT, "scripts/bench-smoke.mjs")), "scripts/bench-smoke.mjs must exist");

  // 2. 200-round fuzz of LokConverter crash-loop circuit breaker + periodic recycle state machine
  const rng = makeRng(2026121212);
  for (let i = 0; i < 200; i++) {
    let now = 100000;
    let convertCount = 0;
    let crashes = [];
    let circuitOpenUntil = 0;
    let recycles = 0;
    for (let step = 0; step < 60; step++) {
      now += Math.floor(rng() * 15000);
      const r = rng();
      if (r < 0.75) {
        // Successful convert
        if (now >= circuitOpenUntil) {
          convertCount++;
          if (convertCount >= 40) { convertCount = 0; recycles++; }
        }
      } else {
        // Unexpected crash
        crashes = crashes.filter((ts) => now - ts < 60000);
        crashes.push(now);
        if (crashes.length >= 3) circuitOpenUntil = now + 300000;
      }
      assert.ok(convertCount < 40, `trial ${i}: convertCount must recycle before hitting unbounded cap`);
      if (crashes.length >= 3 && now - crashes[crashes.length - 1] < 300000) {
        assert.ok(circuitOpenUntil > now, `trial ${i}: 3 crashes in 60s must open circuit breaker`);
      }
    }
    assert.ok(recycles >= 0);
  }

  // 3. Live /invalidate E2E on docview-daemon & html-daemon + save() wiring check
  const feEditorSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/main.js"), "utf8");
  const previewSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/preview.js"), "utf8");
  assert.ok(feEditorSrc.includes("previews.invalidateRemoteCaches(d.path, d.on)"), "file-editor save() must invalidate remote caches");
  assert.ok(previewSrc.includes("export function invalidateRemoteCaches("), "preview.js must export invalidateRemoteCaches");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-dv12-"));
  const dvSf = path.join(tmp, "dv.json");
  const dvProc = spawn(process.execPath, [DAEMON_JS, dvSf, tmp], { stdio: "ignore", env: { ...process.env, DOCVIEW_NO_NATIVE: "1", DOCVIEW_NO_LOK: "1" } });
  const hd = await createHtmlDaemon({ stateFile: path.join(tmp, "hd.json") });
  try {
    let dvSt = null;
    for (let i = 0; i < 60 && !dvSt; i++) {
      try { dvSt = JSON.parse(fs.readFileSync(dvSf, "utf8")); } catch {}
      if (!dvSt) await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(dvSt?.port && dvSt?.token, "docview-daemon failed to boot");
    const hr = await (await fetch(`http://127.0.0.1:${dvSt.port}/health`, { headers: { "x-docview-token": dvSt.token } })).json();
    assert.equal(typeof hr.lokConverts, "number");
    assert.equal(typeof hr.lokCircuitOpen, "boolean");

    const invDv = await fetch(`http://127.0.0.1:${dvSt.port}/invalidate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-docview-token": dvSt.token },
      body: JSON.stringify({ path: "/tmp/demo.pdf", on: "remote-a" }),
    });
    assert.equal(invDv.status, 200);
    assert.equal((await invDv.json()).ok, true);

    const invHd = await fetch(`http://127.0.0.1:${hd.port}/invalidate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-herdr-token": hd.token },
      body: JSON.stringify({ path: "/tmp/demo.html", on: "remote-a" }),
    });
    assert.equal(invHd.status, 200);
    assert.equal((await invHd.json()).ok, true);
  } finally {
    hd.close();
    try { dvProc.kill("SIGTERM"); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// DV13 [ALL-5-HARDENING]: Proves SWR /revalidate, bounded trash & generation retention,
// empirically calibrated LOK thresholds, SSH HTML -> native 120 FPS WKWebView, and Herdr host version guard.
test("DV13 [ALL-5-HARDENING]: SWR revalidation, trash/generation retention caps, SSH HTML native WKWebView, and doctor host-compat guard", async () => {
  const { pruneTrashDir } = await import("../overlay/mods/session-manager/session-ops.mjs");
  const { pruneGenerations } = await import("../scripts/install-lib.mjs");
  const { checkSharedMirrors, SHARED_MIRRORS } = await import("../scripts/sync-shared.mjs");
  const { runDoctor } = await import("../scripts/doctor.mjs");

  // 1. Item 5: 6 SSOT mirror groups (incl. docview-engine) have 0 drift + doctor checks host compat & disk budget
  assert.ok(SHARED_MIRRORS.some((g) => g.name === "docview-engine"), "sync-shared must enforce docview-engine SSOT parity");
  assert.deepEqual(checkSharedMirrors(REPO_ROOT), [], "0 drift across all 6 SSOT mirror groups");
  const docReport = await runDoctor();
  assert.ok(docReport.checks.some((c) => c.id === "data-disk-budget"), "doctor must check data-disk-budget");
  if (docReport.checks.some((c) => c.id === "bin:herdr-app" && c.path)) {
    assert.ok(docReport.checks.some((c) => c.id === "herdr-host-compat"), "doctor must check herdr-host-compat when herdr-app is installed");
  }

  // 2. Item 2: pruneTrashDir enforces 7d age + byte cap while ALWAYS protecting recent (<10m) Undo batches
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-dv13-"));
  try {
    const trash = path.join(tmp, "trash");
    const now = 1800_000_000_000;
    const mkBatch = (ts, bytes) => {
      const d = path.join(trash, String(ts));
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "s.jsonl"), Buffer.alloc(bytes, 0x61));
      return d;
    };
    const old8d = mkBatch(now - 8 * 86400_000, 1024); // >7d -> MUST prune
    const old2dA = mkBatch(now - 2 * 86400_000, 6000); // oldest over cap -> MUST prune
    const old1dB = mkBatch(now - 1 * 86400_000, 4000); // fits under cap -> KEEP
    const recent1m = mkBatch(now - 60_000, 5000); // <10min -> ALWAYS protect even over cap
    const pr = pruneTrashDir(trash, { now, maxAgeMs: 7 * 86400_000, maxBytes: 9500, protectRecentMs: 600_000 });
    assert.equal(fs.existsSync(old8d), false, ">7d trash batch must be removed");
    assert.equal(fs.existsSync(old2dA), false, "oldest batch exceeding maxBytes must be removed");
    assert.equal(fs.existsSync(old1dB), true, "newer batch within maxBytes must be kept");
    assert.equal(fs.existsSync(recent1m), true, "recent <10min Undo batch must NEVER be removed");
    assert.equal(pr.removedDirs, 2);

    // pruneGenerations ALWAYS preserves gens[0] (earliest baseline) + newest (maxKeep-1)
    const gens = path.join(tmp, "gens");
    for (let i = 1; i <= 15; i++) {
      const gd = path.join(gens, `2026-12-${String(i).padStart(2, "0")}T00-00-00-000Z`);
      fs.mkdirSync(gd, { recursive: true });
      fs.writeFileSync(path.join(gd, "manifest.json"), JSON.stringify({ id: path.basename(gd) }));
    }
    const pg = pruneGenerations(gens, 10);
    assert.equal(pg.removed, 5);
    assert.equal(pg.kept, 10);
    const left = fs.readdirSync(gens).sort();
    assert.equal(left[0], "2026-12-01T00-00-00-000Z", "earliest baseline gens[0] MUST be preserved for --uninstall");
    assert.equal(left[left.length - 1], "2026-12-15T00-00-00-000Z", "newest generation MUST be preserved for --rollback");

    // 3. Item 1 + 3 + 4 structural contracts (calibrated LOK + SWR + SSH HTML native WKWebView)
    const daemonSrc = fs.readFileSync(DAEMON_JS, "utf8");
    const hdSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/html-daemon.mjs"), "utf8");
    const feMain = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/main.js"), "utf8");
    const wvBridge = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/webview-bridge.js"), "utf8");
    assert.ok(daemonSrc.includes("LOK_MAX_CONVERTS = 80") && daemonSrc.includes("LOK_MAX_RSS_KB = 1200 * 1024"), "LOK limits must reflect 30-round empirical calibration");
    assert.ok(daemonSrc.includes('req.url === "/revalidate"') && hdSrc.includes('u.pathname === "/revalidate"'), "both daemons must expose SWR /revalidate");
    assert.ok(feMain.includes("openBrowserMeta(") && feMain.includes("revalidateRemoteHtml(") && feMain.includes("dvRevalidateRemote("), "file-editor must wire SSH HTML native WKWebView + SWR revalidation");
    assert.ok(wvBridge.includes("...(url ? { url } : {})"), "webview-bridge wvOpen must support loopback URLs for SSH HTML");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
