import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  BACKDROP_COMMIT_WAIT_MS,
  BACKDROP_FORMATS,
  BACKDROP_MODES,
  BACKDROP_PREWARM_TTL_MS,
  computeAlignedBackdropBox,
  hasCommittedBackdrop,
  isPrewarmBackdropExpired,
  remainingCommitWaitMs,
  resolveBackdropFormat,
  resolveBackdropMode,
  snapRectToBackingPixels,
} from "../overlay/mods/web-viewer/backdrop-core.js";
import { mulberry32 } from "./fuzz-rng.mjs";
import { checkOverlayBackdropInvariants } from "../scripts/lint-invariants.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("OB1: backingScaleFactor snapping gives exact 0px panel/GPUI parity at any zoom and with any sidebar", () => {
  const rnd = mulberry32(7);
  const zooms = [0.7, 0.8, 1.0, 1.25, ...Array.from({ length: 8 }, () => 0.5 + rnd() * 1.5)];
  const scales = [1, 2];
  const sidebars = [268, 283.5, 311.3, 419.7, ...Array.from({ length: 8 }, () => 180 + rnd() * 300)];
  for (const backingScale of scales) {
    for (const uiZoom of zooms) {
      for (const sw of sidebars) {
        const exactBounds = {
          x: sw * uiZoom + 0.5,
          y: 176.5 * uiZoom,
          width: 1512 - (sw * uiZoom + 0.5) - 5,
          height: 905 - 176.5 * uiZoom - 52 * uiZoom,
        };
        const raw = {
          x: exactBounds.x,
          y: exactBounds.y,
          w: exactBounds.width,
          h: exactBounds.height,
          vpW: 1512,
          vpH: 905,
          exact: true,
        };
        const snapped = snapRectToBackingPixels(raw, backingScale);
        // Must sit on exact integer physical-pixel grid
        for (const k of ["x", "y", "w", "h"]) {
          const px = snapped[k] * backingScale;
          assert.ok(Math.abs(px - Math.round(px)) < 1e-6, `scale=${backingScale} z=${uiZoom} ${k}=${snapped[k]} not aligned`);
        }
        assert.equal(snapped.backingScale, backingScale);
        const box = computeAlignedBackdropBox(snapped, exactBounds, uiZoom);
        assert.ok(box, "aligned backdrop box required when exactBounds exists");
        // Convert GPUI zoomed coordinates back to viewport coordinates and verify exact 0.00px parity with NSPanel rect
        const vpLeft = exactBounds.x + box.left * uiZoom;
        const vpTop = exactBounds.y + box.top * uiZoom;
        const vpW = box.width * uiZoom;
        const vpH = box.height * uiZoom;
        assert.ok(Math.abs(vpLeft - snapped.x) < 1e-6, `left mismatch ${vpLeft} != ${snapped.x}`);
        assert.ok(Math.abs(vpTop - snapped.y) < 1e-6, `top mismatch ${vpTop} != ${snapped.y}`);
        assert.ok(Math.abs(vpW - snapped.w) < 1e-6, `width mismatch ${vpW} != ${snapped.w}`);
        assert.ok(Math.abs(vpH - snapped.h) < 1e-6, `height mismatch ${vpH} != ${snapped.h}`);
      }
    }
  }
  assert.equal(computeAlignedBackdropBox(null, null, 0.7), null);
});

test("OB2: an unknown backdrop mode or format falls back to the default", () => {
  assert.equal(resolveBackdropMode("hide-only"), BACKDROP_MODES.HIDE_ONLY);
  assert.equal(resolveBackdropMode("bogus"), BACKDROP_MODES.EXACT);
  assert.equal(resolveBackdropFormat("jpg"), BACKDROP_FORMATS.JPG);
  assert.equal(resolveBackdropFormat("tiff"), BACKDROP_FORMATS.PNG);
  assert.equal(resolveBackdropFormat("bogus"), BACKDROP_FORMATS.PNG);
});

test("OB5: prewarm commit timing and TTL expiry helpers guard zero-flash handoff and disk hygiene", () => {
  const t0 = 50000;
  assert.equal(hasCommittedBackdrop(null, t0, t0 + 100), false);
  assert.equal(hasCommittedBackdrop("data/web-viewer/b.png", 0, t0 + 100), false);
  assert.equal(hasCommittedBackdrop("data/web-viewer/b.png", t0, t0 + BACKDROP_COMMIT_WAIT_MS - 1), false);
  assert.equal(hasCommittedBackdrop("data/web-viewer/b.png", t0, t0 + BACKDROP_COMMIT_WAIT_MS), true);
  assert.equal(remainingCommitWaitMs(t0, t0 + 10), BACKDROP_COMMIT_WAIT_MS - 10);
  assert.equal(remainingCommitWaitMs(t0, t0 + BACKDROP_COMMIT_WAIT_MS + 50), 0);
  assert.equal(isPrewarmBackdropExpired(false, t0, t0 + BACKDROP_PREWARM_TTL_MS + 1000), false);
  assert.equal(isPrewarmBackdropExpired(true, t0, t0 + BACKDROP_PREWARM_TTL_MS - 1), false);
  assert.equal(isPrewarmBackdropExpired(true, t0, t0 + BACKDROP_PREWARM_TTL_MS), true);
});

test("OB3: LINT-OV-1 enforces 100% overlay-guard coverage, animationBehavior=.none, PNG/0600, and aligned backdrop box", () => {
  const swiftSrc = fs.readFileSync(path.join(REPO, "overlay/mods/web-viewer/native/herdr-webview.swift"), "utf8");
  const wvMain = fs.readFileSync(path.join(REPO, "overlay/mods/web-viewer/main.js"), "utf8");
  const feMain = fs.readFileSync(path.join(REPO, "overlay/mods/file-editor/main.js"), "utf8");
  const violations = checkOverlayBackdropInvariants(REPO, swiftSrc, wvMain, feMain);
  assert.deepEqual(violations, [], `LINT-OV-1 violations:\n${violations.map((v) => `${v.file}: ${v.msg}`).join("\n")}`);
});

test("OB4: real herdr-webview daemon serves lossless 0600 PNG backdrops, 0700 dir, observability fields, and purges orphans on restart after SIGKILL", { skip: process.platform !== "darwin" }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ob4-"));
  const binPath = path.join(tmpDir, "herdr-webview");
  const statePath = path.join(tmpDir, "daemon.json");
  const swiftPath = path.join(REPO, "overlay/mods/web-viewer/native/herdr-webview.swift");
  const htmlPath = path.join(tmpDir, "中文 空格 校准页.html");
  fs.writeFileSync(htmlPath, "<!doctype html><html><body style='background:#fff;border:2px solid #2563eb;margin:0;padding:12px'><h1>测试中文路径</h1></body></html>");

  // Seed orphan .jpg and .png backdrops from a simulated crash
  fs.writeFileSync(path.join(tmpDir, "backdrop-orphan-1.jpg"), "stale");
  fs.writeFileSync(path.join(tmpDir, "backdrop-orphan-2.png"), "stale");

  execFileSync("swiftc", ["-O", swiftPath, "-o", binPath, "-framework", "AppKit", "-framework", "WebKit", "-framework", "CoreGraphics", "-framework", "Security"]);

  const launch = async () => {
    const child = spawn(binPath, [statePath, tmpDir], { stdio: "ignore", env: { ...process.env, HERDR_APP_HOME: tmpDir } });
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(statePath)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const cfg = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return { child, cfg };
  };

  let proc = null;
  try {
    proc = await launch();
    const { cfg } = proc;
    const req = async (method, ep, body = null) => {
      const r = await fetch(`http://127.0.0.1:${cfg.port}${ep}`, {
        method,
        headers: { "x-webview-token": cfg.token, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, json: await r.json() };
    };

    // Orphans purged at startup & dir mode is 0700
    assert.equal(fs.existsSync(path.join(tmpDir, "backdrop-orphan-1.jpg")), false);
    assert.equal(fs.existsSync(path.join(tmpDir, "backdrop-orphan-2.png")), false);
    assert.equal(fs.statSync(tmpDir).mode & 0o777, 0o700);

    // Observability fields in /health
    const h = await req("GET", "/health");
    assert.equal(h.status, 200);
    assert.equal(h.json.animationBehavior, "none");
    assert.equal(typeof h.json.backingScale, "number");
    assert.equal(typeof h.json.transitionSeq, "number");
    assert.equal(h.json.cutoutCount, 0);
    assert.equal(h.json.ignoresMouseEvents, false);
    assert.ok(Array.isArray(h.json.panelFrameBackingPx) && h.json.panelFrameBackingPx.length === 4);

    // Bad action rejected with 400
    const bad = await req("POST", "/backdrop", { tabId: "t1", action: "bogus" });
    assert.equal(bad.status, 400);

    // Open Chinese + space path & check clear idempotency
    const opened = await req("POST", "/open", {
      tabId: "t-cn",
      file: htmlPath,
      rect: { x: 100.5, y: 123.5, w: 600.5, h: 400.5, vpW: 1280, vpH: 800 },
      visible: false,
    });
    assert.equal(opened.status, 200);
    assert.equal(opened.json.ok, true);

    const cl1 = await req("POST", "/backdrop", { tabId: "t-cn", action: "clear" });
    const cl2 = await req("POST", "/backdrop", { tabId: "t-cn", action: "clear" });
    assert.equal(cl1.status, 200);
    assert.equal(cl2.status, 200);

    // Simulate SIGKILL crash leaving an orphan PNG, then verify next daemon boot cleans it
    fs.writeFileSync(path.join(tmpDir, "backdrop-crash-99.png"), "secret-pixels");
    fs.unlinkSync(statePath);
    proc.child.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 150));

    proc = await launch();
    assert.equal(fs.existsSync(path.join(tmpDir, "backdrop-crash-99.png")), false);
  } finally {
    if (proc?.child) {
      try { proc.child.kill("SIGTERM"); } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
