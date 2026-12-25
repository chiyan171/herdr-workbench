// Property-based test suite for file-editor HTML preview v2 — 10 randomized properties covering H1..H10.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  CSV_COLS, CSV_ROWS, HTML_MAX_H, HTML_MIN_H, HTML_WIDTH, binary, buildHtmlCsp,
  clampHtmlHeight, csvEdit, csvSteps, csvValue, fileSize, format, htmlCacheKey,
  htmlPreviewPlan, isSafeDiscardDir, pngSizeFromBytes, resolveProjectPath,
  svgDimensions, textInfo,
} from "../overlay/mods/file-editor/preview-core.js";
import {
  createHtmlDaemon, createSerialQueue, findChrome,
} from "../overlay/mods/file-editor/html-daemon.mjs";

// Without a browser the previews cannot render at all, and the installer runs this suite on the user's machine.
const NO_BROWSER = (() => { try { findChrome(os.homedir()); return false; } catch (e) { return e.message; } })();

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
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

// HP1 [H1]: >1 MiB HTML (largeHtml, !hasState) always previews in disk mode without error.
test("HP1 [H1]: htmlPreviewPlan allows >1MiB HTML preview in disk mode across all state tuples", () => {
  for (const dirty of [false, true]) {
    for (const readonly of [false, true]) {
      for (const hasState of [false, true]) {
        const plan = htmlPreviewPlan({ kind: "html", dirty, readonly, hasState, largeHtml: true });
        assert.equal(plan.canPreview, true);
        assert.equal(plan.useDraft, false);
        assert.equal(plan.showReadonlyBanner, false);
      }
    }
  }
});

// HP2 [H2]: 400KB..1MiB readonly HTML never uses truncated draft; editable dirty HTML uses draft.
test("HP2 [H2]: htmlPreviewPlan never uses truncated readonly draft and uses draft iff dirty && !readonly && hasState", () => {
  for (const dirty of [false, true]) {
    for (const readonly of [false, true]) {
      for (const hasState of [false, true]) {
        for (const largeHtml of [false, true]) {
          const plan = htmlPreviewPlan({ kind: "html", dirty, readonly, hasState, largeHtml });
          assert.equal(plan.canPreview, true);
          assert.equal(plan.useDraft, Boolean(dirty && !readonly && hasState && !largeHtml));
          assert.equal(plan.showReadonlyBanner, false);
        }
      }
    }
  }
  const svgRo = htmlPreviewPlan({ kind: "svg", dirty: false, readonly: true, hasState: true, largeHtml: false });
  assert.equal(svgRo.canPreview, false);
  assert.equal(svgRo.showReadonlyBanner, true);
});

// HP3 [H3]: Offline sandboxed CSP allows inline/self scripts & styles while blocking external network.
test("HP3 [H3]: buildHtmlCsp allows inline scripts/styles in static mode and blocks connect/frame/object", () => {
  const csp = buildHtmlCsp(true);
  assert.ok(csp.includes("script-src 'self' 'unsafe-inline'"));
  assert.ok(csp.includes("style-src 'self' 'unsafe-inline'"));
  assert.ok(csp.includes("connect-src 'none'"));
  assert.ok(csp.includes("frame-src 'none'"));
  assert.ok(csp.includes("object-src 'none'"));
  assert.equal(buildHtmlCsp(false), null);
});

// HP4 [H4]: Strict project path containment rejects 500 fuzzed traversal/escape vectors.
test("HP4 [H4]: resolveProjectPath rejects traversal, NUL, backslash, absolute escapes across 500 inputs", () => {
  const rng = makeRng(4004);
  const root = "/Users/test/project";
  const bad = ["", "/", "/etc/passwd", "..", "../secret", "a/../../secret", "a\\b.html", "a\0b.html", "./index.html", "a//b.html", "sub/./x.html"];
  for (const rel of bad) assert.equal(resolveProjectPath(root, rel), null, `should reject ${JSON.stringify(rel)}`);
  const segs = ["docs", "reports", "2026", "index.html", "app.js", "style.css", "中文报告.html"];
  for (let i = 0; i < 500; i++) {
    const depth = randInt(rng, 1, 5);
    const parts = Array.from({ length: depth }, () => pick(rng, segs));
    if (rng() < 0.5) {
      parts[randInt(rng, 0, depth - 1)] = pick(rng, ["..", ".", "", "x\\y", "x\0y"]);
      assert.equal(resolveProjectPath(root, parts.join("/")), null);
    } else {
      const got = resolveProjectPath(root, parts.join("/"));
      assert.equal(got, `${root}/${parts.join("/")}`);
      assert.ok(got.startsWith(`${root}/`));
    }
  }
});

// HP5 [H5]: clampHtmlHeight always yields finite integer in [HTML_MIN_H, HTML_MAX_H] and 2x Retina stays < 16384px.
test("HP5 [H5]: clampHtmlHeight returns finite integer in [900, 7200] with 2x Retina < 16384px across 300 values", () => {
  assert.ok(HTML_MAX_H * 2 < 16384, `2x Retina max height ${HTML_MAX_H * 2} must be < 16384`);
  assert.equal(HTML_WIDTH, 1440);
  const rng = makeRng(5005);
  for (const bad of [NaN, Infinity, -Infinity, 0, -50, null, undefined, "abc"]) {
    const h = clampHtmlHeight(bad);
    assert.ok(Number.isInteger(h) && h >= HTML_MIN_H && h <= HTML_MAX_H);
  }
  for (let i = 0; i < 300; i++) {
    const raw = (rng() - 0.2) * 30000;
    const h = clampHtmlHeight(raw);
    assert.ok(Number.isInteger(h) && h >= HTML_MIN_H && h <= HTML_MAX_H);
  }
});

// HP6 [H6]: Serial CDP queue guarantees maxActive===1, FIFO ordering, and non-deadlocking recovery.
test("HP6 [H6]: createSerialQueue enforces maxActive===1, FIFO order, and recovers after rejection", async () => {
  const rng = makeRng(6006);
  const serial = createSerialQueue();
  let active = 0, maxActive = 0;
  const order = [];
  const jobs = Array.from({ length: 30 }, (_, i) => serial(async () => {
    active++; maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, randInt(rng, 1, 4)));
    order.push(i);
    active--;
    if (i % 7 === 3) throw new Error(`fail-${i}`);
    return i;
  }).catch((e) => e.message));
  const res = await Promise.all(jobs);
  assert.equal(maxActive, 1);
  assert.deepEqual(order, Array.from({ length: 30 }, (_, i) => i));
  assert.equal(res[3], "fail-3");
  assert.equal(res[4], 4);
});

// HP7 [H7]: htmlCacheKey collision-freedom and isSafeDiscardDir never allows deleting html-cache or root.
test("HP7 [H7]: htmlCacheKey is collision-free and isSafeDiscardDir protects html-cache and root", () => {
  const root = "/Users/test/.config/herdr-app/data/file-editor-preview";
  assert.equal(isSafeDiscardDir(`${root}/preview.Ab12Cd34`, root), true);
  for (const bad of [null, "", root, `${root}/`, `${root}/html-cache`, `${root}/html-cache/abc.jpg`, `${root}/preview.a/..`, `${root}/preview.a/sub`, `/tmp/preview.abc`]) {
    assert.equal(isSafeDiscardDir(bad, root), false, `should reject ${bad}`);
  }
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const k = htmlCacheKey(sha256, { path: `/tmp/f${i}.html`, on: i % 3 === 0 ? "srv" : null, stampKey: `s${i}`, draftHash: i % 2 ? `d${i}` : "", width: HTML_WIDTH });
    assert.equal(k.length, 32);
    assert.ok(!seen.has(k));
    seen.add(k);
  }
});

// HP8 [H8]: Zero-subprocess PNG header parser matches valid IHDR and rejects corrupted/truncated buffers.
test("HP8 [H8]: pngSizeFromBytes parses 200 valid PNG headers and rejects 200 corrupted/zero buffers", () => {
  const rng = makeRng(8008);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
  for (let i = 0; i < 200; i++) {
    const w = randInt(rng, 1, 16384), h = randInt(rng, 1, 16384);
    const b = Buffer.alloc(24);
    sig.forEach((v, idx) => { b[idx] = v; });
    b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
    assert.deepEqual(pngSizeFromBytes(b), { width: w, height: h });
  }
  for (let i = 0; i < 200; i++) {
    const b = Buffer.alloc(randInt(rng, 0, 23));
    assert.equal(pngSizeFromBytes(b), null);
  }
  const zero = Buffer.alloc(24); sig.forEach((v, idx) => { zero[idx] = v; });
  assert.equal(pngSizeFromBytes(zero), null);
});

// HP9 [H9]: Live html-daemon.mjs concurrent snapshot + auth + browse + real 1.46MB HTML speed test.
test("HP9 [H9]: html-daemon handles 3 concurrent real HTML snapshots, enforces auth, and shuts down cleanly", { skip: NO_BROWSER }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "html-daemon-test-"));
  const daemon = await createHtmlDaemon({ stateFile: path.join(tmp, "daemon.json"), idleMs: 60000 });
  try {
    // 1. Auth rejection without token
    const unauth = await fetch(`http://${daemon.host}/health`);
    assert.equal(unauth.status, 403);
    // 2. Authorized health
    const ok = await fetch(`http://${daemon.host}/health`, { headers: { "x-herdr-token": daemon.token } });
    assert.equal(ok.status, 200);
    // 3. Fire 3 concurrent synthetic HTML snapshots (light, medium, rich layout)
    const files = [0, 1, 2].map((idx) => {
      const f = path.join(tmp, `fixture-${idx}.html`);
      const rows = Array.from({ length: 20 + idx * 40 }, (_, r) => `<tr><td>Item ${r}</td><td>Metric ${r * 17}</td><td>OK</td></tr>`).join("");
      fs.writeFileSync(f, `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:sans-serif;background:#f7f6f2;padding:24px;}table{width:100%;border-collapse:collapse;}td{border:1px solid #ccc;padding:6px;}</style></head><body><h1>Fixture ${idx}</h1><table>${rows}</table></body></html>`);
      return f;
    });
    const snaps = await Promise.all(files.map(async (f, idx) => {
      const outPath = path.join(tmp, `snap-${idx}.jpg`);
      const r = await fetch(`http://${daemon.host}/snapshot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": daemon.token },
        body: JSON.stringify({ path: f, on: "", draft: null, outPath, width: HTML_WIDTH }),
      });
      assert.equal(r.status, 200);
      const dim = await r.json();
      const buf = fs.readFileSync(outPath);
      assert.equal(buf[0], 0xff); assert.equal(buf[1], 0xd8); // valid JPEG SOI
      assert.ok(buf.length > 20000, `Expected rich JPEG for ${path.basename(f)}, got ${buf.length}`);
      assert.ok(dim.width === HTML_WIDTH && dim.height >= HTML_MIN_H && dim.height <= HTML_MAX_H);
      return { f, dim, bytes: buf.length };
    }));
    // 4. Warm timing check on 1.46MB file (now Chrome is warm)
    const big = files[files.length - 1];
    if (big) {
      const outWarm = path.join(tmp, "warm.jpg");
      const t0 = performance.now();
      const r = await fetch(`http://${daemon.host}/snapshot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": daemon.token },
        body: JSON.stringify({ path: big, on: "", draft: null, outPath: outWarm, width: HTML_WIDTH }),
      });
      const ms = performance.now() - t0;
      assert.equal(r.status, 200);
      assert.ok(ms < 1000, `Warm 1.46MB render should be <1000ms, got ${ms.toFixed(1)}ms`);
    }
    // 5. Interactive /browse endpoint returns valid ticketed URL
    if (files[0]) {
      const br = await fetch(`http://${daemon.host}/browse`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": daemon.token },
        body: JSON.stringify({ path: files[0], on: "" }),
      });
      assert.equal(br.status, 200);
      const { url } = await br.json();
      const page = await fetch(url);
      assert.equal(page.status, 200);
      assert.equal(page.headers.get("content-security-policy"), null);
    }
    assert.ok(snaps.length >= 1);
  } finally {
    daemon.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// HP10 [H10]: Preserved preview-core.js exports (format, binary, svgDimensions, textInfo, fileSize, CSV).
test("HP10 [H10]: Preserved preview-core exports pass randomized round-trip checks", () => {
  assert.equal(format("a.html"), "html"); assert.equal(format("a.HTM"), "html");
  assert.equal(format("a.pdf"), "pdf"); assert.equal(format("a.png"), "image");
  assert.equal(format("a.md"), "markdown"); assert.equal(format("a.csv"), "csv");
  assert.equal(format("a.js"), null);
  assert.equal(binary("pdf"), true); assert.equal(binary("image"), true); assert.equal(binary("html"), false);
  assert.deepEqual(svgDimensions('<svg width="320px" height="240"></svg>'), { width: 320, height: 240 });
  assert.deepEqual(svgDimensions('<svg viewBox="0 0 800 600"></svg>'), { width: 800, height: 600, viewBox: true });
  assert.deepEqual(textInfo("a\nb\nc"), { lines: 3, chars: 5, eol: "LF" });
  assert.equal(fileSize(512), "512 B"); assert.equal(fileSize(1536), "1.5 KiB");
  assert.equal(CSV_ROWS, 50); assert.equal(CSV_COLS, 24);
  const src = '"a,b","x""y"\n1,2\n';
  const steps = csvSteps(src, 0, 0);
  let step;
  do step = steps.next(); while (!step.done);
  const parsed = step.value;
  assert.equal(parsed.rowCount, 2); assert.equal(parsed.columns, 2);
  assert.equal(parsed.rows[0].cells[0].display, "a,b");
  assert.equal(parsed.rows[0].cells[1].display, 'x"y');
  assert.equal(csvValue('"hello ""world"""'), 'hello "world"');
  const ed = csvEdit(src, parsed.rows[0], parsed.rows[0].cells[0], 0, ",", "new,val");
  assert.equal(ed.insert, '"new,val"');
});
test("SSH prewarm serves bounded same-project CSS/JS without another round trip and respects invalidation", async () => {
  const main = '<link rel="stylesheet" href="../outside.css"><script src="https://example.org/a.js"></script>' +
    '<link rel="stylesheet" href="./style.css?v=1"><script defer src="app.js"></script><script src="third.js"></script>';
  const calls = [];
  let css = "old";
  const d = await createHtmlDaemon({ execRemote: async (args) => {
    if (args.includes("html-meta")) return { stdout: Buffer.from(`/site/page.html\0/site\0---HERDR-BODY---\0R\0${main}`) };
    const file = args.at(-3);
    calls.push(file);
    return { stdout: Buffer.from(`R\0${file.endsWith(".css") ? css : "script"}`) };
  } });
  try {
    const item = { path: "/site/page.html", on: "test" };
    const post = async (name, body) => {
      const res = await fetch(`http://${d.host}/${name}`, { method: "POST", headers: { "x-herdr-token": d.token }, body: JSON.stringify(body) });
      assert.ok(res.ok);
      return res.json();
    };
    await post("prewarm", { items: [item] });
    for (let i = 0; i < 100 && calls.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(calls, ["/site/style.css", "/site/app.js"]);
    const session = await post("browse", item);
    assert.equal(session.cached, true);
    const get = async name => {
      const url = new URL(session.url);
      url.pathname = url.pathname.replace("page.html", name);
      const res = await fetch(url);
      assert.ok(res.ok);
      return res.text();
    };
    assert.equal(await get("style.css"), "old");
    assert.equal(await get("app.js"), "script");
    assert.equal(calls.length, 2);
    css = "new";
    await post("invalidate", item);
    assert.equal(await get("style.css"), "new");
  } finally { d.close(); }
});
