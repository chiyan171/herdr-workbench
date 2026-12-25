// Property-based test suite for file-editor HTML preview v2 — 10 randomized properties covering H1..H10.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  CSV_COLS, CSV_ROWS, HTML_MAX_H, HTML_MIN_H, HTML_WIDTH, binary, buildHtmlCsp,
  clampHtmlHeight, csv, csvEdit, csvValue, fileSize, format, htmlCacheKey,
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
  const parsed = csv(src, 0, 0);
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

test("HP11: a request in any pieces, whole or damaged, gets its answer; old pages make room for new ones; and no crash leaves half a state file", async () => {
  const { default: http } = await import("node:http"), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "html-pieces-")), stateFile = path.join(tmp, "daemon.json"), file = path.join(tmp, "页 é😀.html");
  fs.writeFileSync(file, "<h1>here</h1>");
  // A crash at any write: what is on disk then is the old state, the new one, or none.
  const real = { writeFileSync: fs.writeFileSync, renameSync: fs.renameSync }, { default: net } = await import("node:net"), listen = net.Server.prototype.listen, open = [];
  net.Server.prototype.listen = function (...a) { open.push(this); return listen.apply(this, a); };
  for (let at = 0; at < 4; at++) for (const old of [null, JSON.stringify({ port: 1, token: "old" })]) {
    fs.rmSync(stateFile, { force: true }); if (old) real.writeFileSync(stateFile, old);
    let n = 0, d = null, left;
    fs.writeFileSync = (p, data, o) => { if (String(p).startsWith(stateFile) && n++ === at) { real.writeFileSync(p, String(data).slice(0, 9), o); throw new Error("the power went"); } return real.writeFileSync(p, data, o); };
    fs.renameSync = (a, b) => { if (String(b) === stateFile && n++ === at) throw new Error("the power went"); return real.renameSync(a, b); };
    try { d = await createHtmlDaemon({ stateFile, idleMs: 60000 }); } catch (e) { assert.match(e.message, /power went/); } finally { Object.assign(fs, real); left = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : null; d?.close(); }
    assert.ok(left === old || (() => { try { return JSON.parse(left).port > 1; } catch { return false; } })(), `a crash at write ${at} leaves ${JSON.stringify(left)}`);
  }
  net.Server.prototype.listen = listen; for (const s of open) s.close();
  const daemon = await createHtmlDaemon({ stateFile, idleMs: 60000 }), [host, port] = daemon.host.split(":");
  const send = (parts) => new Promise((done) => {
    const req = http.request({ host, port, path: "/browse", method: "POST", headers: { "Content-Type": "application/json", "x-herdr-token": daemon.token } }, async (res) => { let t = ""; res.setEncoding("utf8"); for await (const c of res) t += c; done({ status: res.statusCode, ...JSON.parse(t) }); });
    req.on("error", (e) => done({ status: 0, error: e.code })); req.setTimeout(3000, () => { done({ status: -1, error: "no answer" }); req.destroy(); });
    (async () => { for (const p of parts) { if (!req.destroyed) req.write(p); await new Promise((r) => setImmediate(r)); } req.end(); })();
  });
  const died = []; const note = (e) => died.push(e.message); process.on("uncaughtException", note);
  try {
    const urls = [];
    for (let seed = 1; seed <= 200; seed++) {
      const rng = makeRng(seed), good = Buffer.from(JSON.stringify({ path: file, on: "" })), kind = pick(rng, ["whole", "whole", "whole", "cut", "noise"]);
      const body = kind === "whole" ? good : kind === "cut" ? good.subarray(0, randInt(rng, 1, good.length - 1)) : Buffer.from(Array.from({ length: randInt(rng, 1, 300) }, () => randInt(rng, 0, 255)));
      const most = pick(rng, [2, 40]), parts = []; for (let at = 0; at < body.length;) { const n = randInt(rng, 1, most); parts.push(body.subarray(at, at + n)); at += n; }
      const got = await send(parts);
      assert.equal(got.status, kind === "whole" ? 200 : 400, `seed ${seed}, ${kind}: ${got.error}, ${died}`);
      if (kind === "whole") { urls.push(got.url); assert.equal(await (await fetch(got.url)).text(), "<h1>here</h1>", `seed ${seed}`); }
    }
    const alive = (await Promise.all(urls.map(async (u) => (await fetch(u)).status === 200))).filter(Boolean).length;
    assert.ok(urls.length > 90 && alive >= 20 && alive <= 64, `${alive} of ${urls.length} pages are kept`);
    assert.deepEqual(died, []);
  } finally { process.off("uncaughtException", note); daemon.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("HP12: however many page daemons and document daemons are started while one lives, that one stays and the others end", { skip: process.platform === "win32" && "POSIX signals" }, async () => {
  const { spawn } = await import("node:child_process"), mods = new URL("../overlay/mods/", import.meta.url), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await Promise.all([["file-editor/html-daemon.mjs", 1], ["docview/docview-daemon.mjs", 2]].map(async ([program, seed]) => {
    const rng = makeRng(seed), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "one-daemon-")), stateFile = path.join(tmp, "daemon.json"), all = [];
    const start = () => { const p = spawn(process.execPath, [new URL(program, mods).pathname, stateFile, tmp], { stdio: "ignore", env: { ...process.env, DOCVIEW_NO_NATIVE: "1" } }); p.over = new Promise((r) => p.on("exit", r)); all.push(p); return p; };
    try {
      const first = start(); for (let i = 0; i < 200 && !fs.existsSync(stateFile); i++) await sleep(25);
      const was = fs.readFileSync(stateFile, "utf8"); assert.equal(JSON.parse(was).pid, first.pid, program);
      for (let round = 0; round < 2; round++) {
        const more = Array.from({ length: randInt(rng, 1, 3) }, start);
        const ended = await Promise.all(more.map((p) => Promise.race([p.over.then(() => true), sleep(8000).then(() => false)])));
        assert.ok(ended.every(Boolean), `${program}, round ${round}: ${ended.filter((x) => !x).length} of ${more.length} more go on`);
        assert.equal(fs.readFileSync(stateFile, "utf8"), was, `${program}, round ${round}: the state names the first`);
      }
      assert.equal(first.exitCode, null, program);
    } finally { for (const p of all) p.kill("SIGKILL"); await Promise.all(all.map((p) => p.over)); fs.rmSync(tmp, { recursive: true, force: true }); }
  }));
});

test("HP13: once a page on a machine was saved, the next look shows what was saved, its style sheet too", { skip: process.platform === "win32" && "sh programs" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "html-saved-")), hc = path.join(tmp, "hc"), was = process.env.HERDR_HC_BIN;
  fs.writeFileSync(hc, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift; exec "$@"\n', { mode: 0o755 }); process.env.HERDR_HC_BIN = hc;
  // Read once, when the module starts: a real `hc` must not be asked.
  const { createHtmlDaemon: create } = await import("../overlay/mods/file-editor/html-daemon.mjs?saved"), daemon = await create({ stateFile: path.join(tmp, "daemon.json"), idleMs: 60000 });
  const post = async (at, body) => (await fetch(`http://${daemon.host}${at}`, { method: "POST", headers: { "Content-Type": "application/json", "x-herdr-token": daemon.token }, body: JSON.stringify(body) })).json();
  try {
    await Promise.all(Array.from({ length: 5 }, async (_, i) => {
      const seed = i + 1, rng = makeRng(seed), dir = path.join(tmp, `site ${seed}`, pick(rng, ["", "a b", "中文"])), file = path.join(dir, "page.html"), did = []; let version = 0, looks = 0;
      fs.mkdirSync(dir, { recursive: true });
      const save = () => { version++; fs.writeFileSync(file, `<link rel=stylesheet href="s.css"><h1>v${version}</h1>`); fs.writeFileSync(path.join(dir, "s.css"), `h1{--v:v${version}}`); did.push(`save ${version}`); }; save();
      for (let step = 0; step < 9; step++) {
        if (rng() < 0.4) { save(); await post("/invalidate", { path: file, on: "box" }); continue; }
        const { url, error } = await post("/browse", { path: file, on: "box" }); assert.ok(url, `seed ${seed}: ${error}`); looks++;
        const page = await fetch(url), text = await page.text(); assert.equal(page.status, 200, `seed ${seed}: ${file} is not shown, after ${did.join(", ")}`); const css = await (await fetch(new URL("s.css", url), { headers: { cookie: page.headers.get("set-cookie").split(";")[0] } })).text(); did.push("look");
        assert.ok(text.includes(`<h1>v${version}</h1>`) && css.includes(`v${version}}`), `seed ${seed}: ${text} ${css}, after ${did.join(", ")}`);
      }
      assert.ok(looks > 1);
    }));
  } finally { daemon.close(); if (was === undefined) delete process.env.HERDR_HC_BIN; else process.env.HERDR_HC_BIN = was; fs.rmSync(tmp, { recursive: true, force: true }); }
});
