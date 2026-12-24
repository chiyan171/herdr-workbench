#!/usr/bin/env node
// Fast empirical latency regression smoke gate (<15s) for Herdr Workbench.
// Verifies actual runtime performance budgets (not just static symbol checks) across:
//   1. Local PNG 0-subprocess dimension probe + cache write (<10ms)
//   2. SSH HTML 1-RTT gzipped transfer protocol (>5x ratio, <80ms)
//   3. Persistent herdr-docrender PDF page render + 4-page concurrent batch (<150ms, macOS)
//   4. Persistent herdr-webview /preload -> /open adoption (<30ms, macOS)
//   5. Persistent herdr-loconvert warm presentation conversion (<1500ms, macOS + LibreOffice)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { imageSizeFromBytes } from "../overlay/mods/file-editor/preview-core.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
let targetDir = path.join(os.homedir(), ".config/herdr-app");
let strictNative = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--target" && argv[i + 1]) targetDir = path.resolve(argv[++i]);
  else if (argv[i] === "--strict-native") strictNative = true;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let failed = 0;

function record(name, measured, budget, pass, detail = "") {
  results.push({ name, measured, budget, pass, detail });
  if (!pass) failed++;
  const tag = pass ? "PASS" : "FAIL";
  console.log(`[BENCH ${tag}] ${name}: ${measured} (budget: ${budget})${detail ? ` — ${detail}` : ""}`);
}
function recordSkip(name, reason) {
  console.log(`[BENCH SKIP] ${name}: ${reason}`);
}

function makeMinimalPdf(pages = 6) {
  const objs = [];
  const kids = [];
  const basePageId = 3;
  for (let i = 0; i < pages; i++) kids.push(`${basePageId + i * 2} 0 R`);
  objs.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objs.push(`2 0 obj\n<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pages} >>\nendobj\n`);
  for (let i = 0; i < pages; i++) {
    const pid = basePageId + i * 2;
    const cid = pid + 1;
    const stream = `0.95 0.96 0.98 rg 0 0 612 792 re f 0.1 0.2 0.3 rg 40 700 532 40 re f\n`;
    objs.push(`${pid} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${cid} 0 R >>\nendobj\n`);
    objs.push(`${cid} 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream\nendobj\n`);
  }
  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (const o of objs) { offsets.push(Buffer.byteLength(out)); out += o; }
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-bench-smoke-"));
try {
  // 1. Local PNG 0-subprocess probe + cache write
  const pngBuf = Buffer.alloc(64 * 1024);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBuf, 0);
  Buffer.from("IHDR").copy(pngBuf, 12);
  pngBuf.writeUInt32BE(1600, 16);
  pngBuf.writeUInt32BE(900, 20);
  const pngPath = path.join(tmp, "sample.png");
  fs.writeFileSync(pngPath, pngBuf);
  const tPng0 = performance.now();
  const readBack = fs.readFileSync(pngPath);
  const sz = imageSizeFromBytes(readBack, "png");
  fs.writeFileSync(path.join(tmp, "cached.png"), readBack);
  const pngMs = +(performance.now() - tPng0).toFixed(2);
  record("local-png-zero-spawn", `${pngMs} ms`, "< 10 ms", Boolean(sz?.width === 1600 && pngMs < 10));

  // 2. SSH HTML 1-RTT gzipped protocol
  const hdSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/html-daemon.mjs"), "utf8");
  const mMeta = hdSrc.match(/const REMOTE_META_AND_BODY_GZ = '([^']+)';/);
  const htmlFile = path.join(tmp, "report.html");
  const bigHtml = `<!doctype html><html><body>${"<article><h2>Section</h2><p>Benchmark payload row</p></article>\n".repeat(1200)}</body></html>`;
  fs.writeFileSync(htmlFile, bigHtml, "utf8");
  const tGz0 = performance.now();
  const rawOut = execFileSync("sh", ["-c", mMeta[1].replace(/\\\\/g, "\\"), "html-meta", htmlFile, "1", "8388608"], { timeout: 5000 });
  const marker = Buffer.from("\0---HERDR-BODY---\0", "utf8");
  const tail = rawOut.subarray(rawOut.indexOf(marker) + marker.length);
  const decoded = zlib.gunzipSync(tail.subarray(2)).toString("utf8");
  const gzMs = +(performance.now() - tGz0).toFixed(2);
  const ratio = +(Buffer.byteLength(bigHtml) / tail.length).toFixed(1);
  record("ssh-html-gzip-1rtt", `${gzMs} ms (${ratio}x)`, "< 80 ms & > 5x", decoded === bigHtml && gzMs < 80 && ratio > 5);

  // 3. Persistent Swift herdr-docrender (macOS)
  const drBin = path.join(targetDir, "data/docview/herdr-docrender");
  if (process.platform === "darwin") {
    if (!fs.existsSync(drBin)) {
      if (strictNative) record("swift-docrender-concurrent-5pages", "missing binary", "< 150 ms", false, drBin);
      else recordSkip("swift-docrender-concurrent-5pages", `binary not built at ${drBin}`);
    } else {
    const pdfPath = path.join(tmp, "deck.pdf");
    fs.writeFileSync(pdfPath, makeMinimalPdf(6));
    const child = spawn(drBin, [], { stdio: ["pipe", "pipe", "ignore"] });
    const pending = new Map();
    let buf = "", seq = 0;
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!l.trim()) continue;
        const m = JSON.parse(l);
        pending.get(m.id)?.(m);
        pending.delete(m.id);
      }
    });
    const call = (req) => new Promise((res, rej) => {
      const id = ++seq;
      const tm = setTimeout(() => rej(new Error("docrender timeout")), 10000);
      pending.set(id, (m) => { clearTimeout(tm); res(m); });
      child.stdin.write(`${JSON.stringify({ id, ...req })}\n`);
    });
    try {
      await call({ op: "ping" });
      const t0 = performance.now();
      const [p1, batch] = await Promise.all([
        call({ op: "pdf_page", pdf: pdfPath, page: 1, side: 1200, out: path.join(tmp, "p1.jpg"), format: "jpg", quality: 0.9 }),
        call({ op: "pdf_pages_batch", pdf: pdfPath, pages: [2, 3, 4, 5], dir: tmp, prefix: "b.p", side: 1200, format: "jpg", quality: 0.9 }),
      ]);
      const dt = +(performance.now() - t0).toFixed(2);
      record("swift-docrender-concurrent-5pages", `${dt} ms`, "< 150 ms", Boolean(p1.ok && batch.ok && batch.rendered?.length === 4 && dt < 150));
    } finally {
      try { child.stdin.write('{"op":"quit"}\n'); } catch {}
      try { child.kill(); } catch {}
    }
    }
  }

  // 4. Persistent Swift herdr-webview /preload -> /open adoption (macOS)
  const wvBin = path.join(targetDir, "data/web-viewer/herdr-webview");
  if (process.platform === "darwin") {
    if (!fs.existsSync(wvBin)) {
      if (strictNative) record("wkwebview-preload-adopt", "missing binary", "< 30 ms", false, wvBin);
      else recordSkip("wkwebview-preload-adopt", `binary not built at ${wvBin}`);
    } else {
    const sf = path.join(tmp, "wv.json");
    const child = spawn(wvBin, [sf, tmp], { stdio: "ignore", env: { ...process.env, CFFIXED_USER_HOME: tmp } });
    try {
      let st = null;
      for (let i = 0; i < 60 && !st; i++) { try { st = JSON.parse(fs.readFileSync(sf, "utf8")); } catch {} await sleep(40); }
      await sleep(250);
      const req = async (ep, body) => {
        const t0 = performance.now();
        const r = await fetch(`http://127.0.0.1:${st.port}${ep}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-webview-token": st.token },
          body: JSON.stringify(body),
        });
        return { ms: +(performance.now() - t0).toFixed(2), data: await r.json() };
      };
      await req("/preload", { file: htmlFile, readRoot: tmp });
      await sleep(120);
      const open = await req("/open", { tabId: "bench_1", file: htmlFile, readRoot: tmp, visible: false });
      await req("/shutdown", {});
      record("wkwebview-preload-adopt", `${open.ms} ms`, "< 30 ms", Boolean(open.data.adoptedPreload && open.ms < 30));
    } finally {
      try { child.kill(); } catch {}
    }
    }
  }

  // 5. Persistent C herdr-loconvert warm conversion (macOS + LibreOffice)
  const lokBin = path.join(targetDir, "data/docview/herdr-loconvert");
  const loFw = "/Applications/LibreOffice.app/Contents/Frameworks";
  if (process.platform === "darwin") {
    if (!fs.existsSync(lokBin)) {
      if (strictNative) record("lok-warm-deck-convert", "missing binary", "< 1500 ms", false, lokBin);
      else recordSkip("lok-warm-deck-convert", `binary not built at ${lokBin}`);
    } else if (!fs.existsSync(path.join(loFw, "libmergedlo.dylib"))) {
      recordSkip("lok-warm-deck-convert", `LibreOffice framework absent (${loFw})`);
    } else {
    const fodp = `<?xml version="1.0" encoding="UTF-8"?><office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.presentation"><office:body><office:presentation><draw:page draw:name="s1"><draw:frame><draw:text-box><text:p>Bench</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document>`;
    const d1 = path.join(tmp, "w1.fodp"), d2 = path.join(tmp, "w2.fodp");
    fs.writeFileSync(d1, fodp); fs.writeFileSync(d2, fodp);
    const child = spawn(lokBin, [loFw, `file://${path.join(tmp, "lok-prof")}`], { stdio: ["pipe", "pipe", "ignore"] });
    const waiters = [];
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 1);
        if (l.trim()) waiters.shift()?.(JSON.parse(l));
      }
    });
    const next = (ms = 20000) => new Promise((res, rej) => {
      const tm = setTimeout(() => rej(new Error("loconvert timeout")), ms);
      waiters.push((m) => { clearTimeout(tm); res(m); });
    });
    const send = (o) => { child.stdin.write(`${JSON.stringify(o)}\n`); return next(); };
    try {
      const boot = await next(25000);
      await send({ id: 1, op: "convert", input: d1, out: path.join(tmp, "w1.pdf"), format: "pdf" });
      const warm = await send({ id: 2, op: "convert", input: d2, out: path.join(tmp, "w2.pdf"), format: "pdf" });
      await send({ id: 3, op: "quit" });
      record("lok-warm-deck-convert", `${warm.ms} ms`, "< 1500 ms", Boolean(boot.ready && warm.ok && warm.ms < 1500));
    } finally {
      try { child.kill(); } catch {}
    }
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`[BENCH SMOKE FAILED] ${failed}/${results.length} budget(s) exceeded.`);
  process.exit(1);
}
console.log(`[BENCH SMOKE PASS] ${results.length}/${results.length} real latency budgets passed.`);
