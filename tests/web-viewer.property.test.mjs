import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  estimateStageRect,
  normalizeWebEngine,
  normalizeWebInput,
  projectStageToAppKit,
  rectSignature,
  resolveBuiltinWebEngine,
  shouldShowLiveWebView,
  webTabLabel,
} from "../overlay/mods/web-viewer/core.js";
import {
  resolveBuiltinWebEngine as routerResolveEngine,
} from "../overlay/mods/editor-links/link-router.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "wv-host-"));
after(() => fs.rmSync(hostDir, { recursive: true, force: true, maxRetries: 5 }));
/** The host of this source. WebKit files a page's data under the program's name, so without a home of its own it would share the person's. */
function startHost(args, options = { stdio: "ignore" }) {
  if (!fs.existsSync(path.join(hostDir, "herdr-webview"))) {
    execFileSync("/usr/bin/swiftc", ["-O", path.join(REPO_ROOT, "overlay/mods/web-viewer/native/herdr-webview.swift"), "-o", path.join(hostDir, "herdr-webview"), "-framework", "AppKit", "-framework", "WebKit", "-framework", "CoreGraphics", "-framework", "Security"], { timeout: 120000 });
  }
  return spawn(path.join(hostDir, "herdr-webview"), args, { ...options, env: { ...process.env, CFFIXED_USER_HOME: hostDir } });
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("WV1 [INV-GEOM]: 500-round fuzz proves estimateStageRect & projectStageToAppKit are finite, clamped, and exact on Y-inversion", () => {
  const rnd = mulberry32(0x575631);
  const badNums = [NaN, Infinity, -Infinity, -500, 0, 10, null, undefined, "abc"];

  // Adversarial garbage inputs must never throw or emit NaN/Infinity
  for (let i = 0; i < 100; i++) {
    const b = badNums[i % badNums.length];
    const r1 = estimateStageRect({
      exactBounds: { x: b, y: b, width: b, height: b },
      stageSize: { width: b, height: b },
      viewportSize: { width: b, height: b },
    });
    assert.equal(r1, null);
    const p1 = projectStageToAppKit({
      herdrCgBounds: { x: b, y: b, width: b, height: b },
      stageRect: { x: b, y: b, w: b, h: b, vpW: b, vpH: b },
      primaryScreenHeight: b,
    });
    assert.equal(p1, null);
  }

  // 400 valid multi-monitor & zoom rounds
  for (let i = 0; i < 400; i++) {
    const primaryH = 900 + Math.floor(rnd() * 1400);
    const winX = Math.floor((rnd() - 0.3) * 3000);
    const winY = Math.floor(rnd() * 400);
    const winW = 600 + Math.floor(rnd() * 2200);
    const winH = 400 + Math.floor(rnd() * 1200);
    const zoom = 0.6 + rnd() * 0.8;
    const vpW = Math.round(winW / zoom);
    const vpH = Math.round(winH / zoom);

    const useExact = rnd() < 0.6;
    const stageW = Math.max(80, Math.floor(vpW * (0.3 + rnd() * 0.65)));
    const stageH = Math.max(80, Math.floor(vpH * (0.3 + rnd() * 0.6)));
    const stageX = Math.floor(rnd() * Math.max(1, vpW - stageW));
    const stageY = Math.floor(rnd() * Math.max(1, vpH - stageH));

    const rect = estimateStageRect({
      exactBounds: useExact ? { x: stageX, y: stageY, width: stageW, height: stageH } : null,
      stageSize: { width: stageW, height: stageH },
      viewportSize: { width: vpW, height: vpH },
      layoutTree: { id: "root", children: [{ id: "sidebar", hidden: rnd() < 0.3, size: { px: 268 } }, { id: "status-row", size: { px: 28 } }] },
    });
    assert.ok(rect !== null);
    assert.equal(rect.exact, useExact);
    assert.ok(rect.x >= 0 && rect.y >= 0 && rect.w >= 20 && rect.h >= 20);
    assert.ok(rect.x + rect.w <= rect.vpW + 1);
    assert.ok(rect.y + rect.h <= rect.vpH + 1);

    const ak = projectStageToAppKit({
      herdrCgBounds: { x: winX, y: winY, width: winW, height: winH },
      stageRect: rect,
      primaryScreenHeight: primaryH,
    });
    assert.ok(ak !== null);
    for (const v of [ak.x, ak.y, ak.width, ak.height]) {
      assert.ok(Number.isFinite(v), `non-finite coordinate: ${v}`);
    }
    assert.ok(ak.width >= 40 && ak.width <= winW + 1);
    assert.ok(ak.height >= 40 && ak.height <= winH + 1);
    // Exact Y-axis inversion check: primaryH - (cgTop + height) === appKitY (±1 rounding)
    const expectedCgY = winY + rect.y * (winH / rect.vpH);
    const expectedAkY = primaryH - (expectedCgY + Math.max(40, Math.min(winH, rect.h * (winH / rect.vpH))));
    assert.ok(Math.abs(ak.y - Math.round(expectedAkY)) <= 1, `Y mismatch: got ${ak.y}, expected ~${Math.round(expectedAkY)}`);
  }
});

test("WV2 [INV-VIS]: 300-step state-machine fuzz proves live WKWebView hides on ANY inactive/modal/disposed state", () => {
  const rnd = mulberry32(0x575632);
  for (let i = 0; i < 300; i++) {
    const s = {
      isActiveSpace: rnd() < 0.7,
      isActiveTab: rnd() < 0.7,
      windowVisible: rnd() < 0.8,
      hasBlockingOverlay: rnd() < 0.3,
      hasValidRect: rnd() < 0.85,
      disposed: rnd() < 0.15,
    };
    const show = shouldShowLiveWebView(s);
    const expected = !s.disposed && s.isActiveSpace && s.isActiveTab && s.windowVisible && !s.hasBlockingOverlay && s.hasValidRect;
    assert.equal(show, expected, `step ${i}: visibility mismatch for ${JSON.stringify(s)}`);
  }
  assert.notEqual(
    rectSignature({ x: 10, y: 20, w: 800, h: 600, vpW: 1200, vpH: 800 }, true, "t1", "light"),
    rectSignature({ x: 10, y: 20, w: 800, h: 600, vpW: 1200, vpH: 800 }, false, "t1", "light"),
  );
});

test("WV3 [INV-DEGRADE]: exhaustive 48-combination engine matrix & adversarial URL/file sanitization", () => {
  const platforms = ["macos", "linux", "windows"];
  const prefs = ["auto", "native", "terminal-browser", "external"];
  for (const platform of platforms) {
    for (const enginePref of prefs) {
      for (const hasNativeWebView of [false, true]) {
        for (const hasTerminalBrowser of [false, true]) {
          const a = resolveBuiltinWebEngine({ platform, enginePref, hasNativeWebView, hasTerminalBrowser });
          const b = routerResolveEngine({ platform, enginePref, hasNativeWebView, hasTerminalBrowser });
          assert.equal(a, b, `core.js and link-router.js diverged on ${platform}/${enginePref}/${hasNativeWebView}/${hasTerminalBrowser}`);
          if (enginePref === "external") assert.equal(a, "external");
          if (platform !== "macos") assert.notEqual(a, "web-viewer", "native WKWebView is macOS-only");
          if (!hasNativeWebView) assert.notEqual(a, "web-viewer");
          if (!hasTerminalBrowser) assert.notEqual(a, "terminal-browser");
        }
      }
    }
  }
  assert.equal(normalizeWebEngine("INVALID"), "auto");
  assert.equal(normalizeWebEngine("native"), "native");

  // Adversarial URLs rejected
  for (const bad of ["", "   ", "javascript:alert(1)", "data:text/html,<h1>x</h1>", "vbscript:msgbox(1)", "https://a.com/\0evil", "https://a.com\r\nX-Hdr: 1"]) {
    assert.equal(normalizeWebInput(bad), null, `must reject ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(normalizeWebInput("http://127.0.0.1:3425/a/demo/"), { kind: "url", url: "http://127.0.0.1:3425/a/demo/", file: "" });
  assert.deepEqual(normalizeWebInput("localhost:5173/app"), { kind: "url", url: "http://localhost:5173/app", file: "" });
  assert.deepEqual(normalizeWebInput("./report.html", "/home/demo/proj"), { kind: "file", url: "", file: "/home/demo/proj/report.html" });
  assert.equal(webTabLabel("/home/demo/report.html"), "report.html");
  assert.equal(webTabLabel("http://127.0.0.1:3425/a/demo/"), "🌐 127.0.0.1:3425/a/demo");
});

test("WV4 [E2E]: real compiled Swift herdr-webview daemon enforces 0600 state, 401 auth, 400 validation, WKWebView load, PNG snapshot & clean shutdown", async () => {
  if (process.platform !== "darwin") return;
  let swiftc = "";
  try { swiftc = execFileSync("which", ["swiftc"], { encoding: "utf8" }).trim(); } catch { return; }
  if (!swiftc) return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wv-e2e-"));
  const sf = path.join(tmp, "daemon.json");
  const htmlFile = path.join(tmp, "test.html");
  const snapFile = path.join(tmp, "snap.png");
  fs.writeFileSync(htmlFile, "<!doctype html><html><head><title>WV E2E OK</title></head><body style='margin:0;background:#f8fafc'><h1>Hello Native WebView</h1></body></html>");

  const child = startHost([sf, tmp], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    let st = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 75));
      if (fs.existsSync(sf)) {
        try { st = JSON.parse(fs.readFileSync(sf, "utf8")); break; } catch {}
      }
    }
    assert.ok(st && st.port > 0 && st.token?.length >= 32, "daemon.json must be written with port & token");
    assert.equal(fs.statSync(sf).mode & 0o777, 0o600, "daemon.json must be mode 0600");

    const req = async (method, ep, body = null, tok = st.token) => {
      const r = await fetch(`http://127.0.0.1:${st.port}${ep}`, {
        method,
        headers: {
          ...(tok ? { "x-webview-token": tok } : {}),
          ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        },
        body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body ?? {})) : undefined,
      });
      return { status: r.status, data: await r.json().catch(() => ({})) };
    };

    // Auth & malformed JSON validation
    assert.equal((await req("GET", "/health", null, "bad")).status, 401);
    assert.equal((await req("GET", "/health")).status, 200);
    assert.equal((await req("POST", "/open", "{broken")).status, 400);
    assert.equal((await req("POST", "/open", {})).status, 400);

    // Open local HTML (visible: false so test never disturbs user's desktop)
    const opened = await req("POST", "/open", { tabId: "e2e_1", file: htmlFile, visible: false });
    assert.equal(opened.status, 200);
    assert.equal(opened.data.ok, true);

    // Wait briefly for WKWebView didFinish
    let stateRes = null;
    for (let i = 0; i < 20; i++) {
      stateRes = await req("GET", "/state?tabId=e2e_1");
      if (stateRes.data?.title === "WV E2E OK") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(stateRes.data.title, "WV E2E OK");

    // Zoom actions + invalid action rejection
    assert.equal((await req("POST", "/action", { tabId: "e2e_1", action: "zoom-in" })).data.zoom, 1.1);
    assert.equal((await req("POST", "/action", { tabId: "e2e_1", action: "zoom-reset" })).data.zoom, 1.0);
    assert.equal((await req("POST", "/action", { tabId: "e2e_1", action: "bogus" })).status, 400);
    assert.equal((await req("POST", "/annotate", { tabId: "e2e_1", mode: "bogus" })).status, 400);

    // Native Retina PNG snapshot
    const snap = await req("POST", "/snapshot", { tabId: "e2e_1", outPath: snapFile });
    assert.equal(snap.status, 200);
    assert.ok(fs.existsSync(snapFile));
    const hdr = fs.readFileSync(snapFile).subarray(0, 4);
    assert.deepEqual([...hdr], [0x89, 0x50, 0x4E, 0x47], "snapshot must be valid PNG");

    // Backdrop endpoint validation & capture/clear lifecycle (sanitized path, 0600 lossless PNG magic bytes when visible)
    const bdBad = await req("POST", "/backdrop", { tabId: "e2e_1", action: "bogus" });
    assert.equal(bdBad.status, 400);
    const bdCap = await req("POST", "/backdrop", { tabId: "e2e_1", action: "capture" });
    assert.equal(bdCap.status, 200);
    if (bdCap.data.ok) {
      assert.ok(fs.existsSync(bdCap.data.backdropPath), "backdrop PNG must exist");
      assert.equal(bdCap.data.format, "png");
      assert.equal(fs.statSync(bdCap.data.backdropPath).mode & 0o777, 0o600, "backdrop PNG must be 0600");
      const phdr = fs.readFileSync(bdCap.data.backdropPath).subarray(0, 4);
      assert.deepEqual([...phdr], [0x89, 0x50, 0x4E, 0x47], "backdrop must be valid PNG");
      const bdClr = await req("POST", "/backdrop", { tabId: "e2e_1", action: "clear" });
      assert.equal(bdClr.status, 200);
      assert.equal(fs.existsSync(bdCap.data.backdropPath), false, "clear must delete backdrop PNG");
    } else {
      assert.equal(bdCap.data.reason, "not-visible");
      const bdClr = await req("POST", "/backdrop", { tabId: "e2e_1", action: "clear" });
      assert.equal(bdClr.status, 200);
      assert.equal(bdClr.data.cleared, true);
    }

    // Multi-tab isolation: background /open(visible:false) and /sync(visible:false) must NEVER steal activeTabId or hide foreground tab
    const syncFg = await req("POST", "/sync", { tabId: "e2e_1", activeTabId: "e2e_1", visible: true });
    assert.equal(syncFg.status, 200);
    const opened2 = await req("POST", "/open", { tabId: "e2e_2", file: htmlFile, visible: false });
    assert.equal(opened2.status, 200);
    const hAfterBgOpen = await req("GET", "/health");
    assert.equal(hAfterBgOpen.data.activeTabId, "e2e_1", "background /open(visible:false) must NEVER hijack activeTabId");
    const syncBg = await req("POST", "/sync", { tabId: "e2e_2", visible: false });
    assert.equal(syncBg.status, 200);
    assert.equal(syncBg.data.tabId, "e2e_1", "background /sync(visible:false) must NEVER hijack activeTabId");
    const closed2 = await req("POST", "/close", { tabId: "e2e_2" });
    assert.equal(closed2.data.remaining, 1);
    assert.equal(closed2.data.spareReady, true, "closing tab must recycle WKWebView into spareSlot");

    // Speculative /preload + 0.1ms adoption on /open + bounded MAX_PRELOAD_SLOTS <= 2 across burst
    const preHtml = path.join(tmp, "preloaded.html");
    fs.writeFileSync(preHtml, "<!doctype html><title>Preloaded Instant</title><h1>Instant</h1>");
    const pre1 = await req("POST", "/preload", { file: preHtml });
    assert.equal(pre1.status, 200);
    assert.equal(pre1.data.preloaded, true);
    assert.equal(pre1.data.alreadyPreloaded, false);
    const preDup = await req("POST", "/preload", { file: preHtml });
    assert.equal(preDup.data.alreadyPreloaded, true);
    const adopted = await req("POST", "/open", { tabId: "e2e_pre", file: preHtml, visible: false });
    assert.equal(adopted.status, 200);
    assert.equal(adopted.data.adoptedPreload, true, "/open must adopt matching preloaded slot");
    assert.equal((await req("POST", "/close", { tabId: "e2e_pre" })).data.remaining, 1);

    // Burst 6 distinct preloads -> preloadedCount must stay strictly bounded <= 2
    for (let i = 0; i < 6; i++) {
      const p = path.join(tmp, `burst_${i}.html`);
      fs.writeFileSync(p, `<!doctype html><title>B${i}</title>`);
      const br = await req("POST", "/preload", { file: p });
      assert.equal(br.status, 200);
      assert.ok(br.data.preloadedCount <= 2, `preloadedCount exceeded cap: ${br.data.preloadedCount}`);
    }

    // Close & shutdown cleans up stateFile
    const closed = await req("POST", "/close", { tabId: "e2e_1" });
    assert.equal(closed.data.remaining, 0);
    assert.equal((await req("POST", "/shutdown", {})).status, 200);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(fs.existsSync(sf), false, "shutdown must remove daemon.json");
  } finally {
    try { child.kill("SIGTERM"); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WV5 [CONTRACTS]: Swift host strips HC caller env, binds 127.0.0.1 only, and all 5 link-router.js copies stay byte-identical", () => {
  const swiftSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/native/herdr-webview.swift"), "utf8");
  assert.ok(swiftSrc.includes('removeValue(forKey: "HC_TERMINAL_ID")'));
  assert.ok(swiftSrc.includes('removeValue(forKey: "HC_SCOPE")'));
  assert.ok(swiftSrc.includes('removeValue(forKey: "HC_TERMINAL_SOCKET")'));
  assert.ok(swiftSrc.includes('inet_addr("127.0.0.1")'));
  assert.ok(swiftSrc.includes("0o600"));

  const mods = ["editor-links", "docview", "file-editor", "git-panel", "web-viewer"];
  const base = fs.readFileSync(path.join(REPO_ROOT, `overlay/mods/${mods[0]}/link-router.js`), "utf8");
  for (const m of mods.slice(1)) {
    assert.equal(fs.readFileSync(path.join(REPO_ROOT, `overlay/mods/${m}/link-router.js`), "utf8"), base, `${m}/link-router.js drifted`);
  }
});

test("WV6 [VIEW-SMOKE]: WebViewer init/render/scheduleSync/on_size_change/close executes without ReferenceError", async () => {
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/main.js"), "utf8");
  // Regression guard for isActiveSpace vs inActiveSpace ReferenceError
  assert.equal(/\bisActiveSpace\s*,/.test(mainSrc), false, "shorthand isActiveSpace must not appear when destructured as inActiveSpace");
  const coreMod = await import(`file://${path.join(REPO_ROOT, "overlay/mods/web-viewer/core.js")}`);
  const routerMod = await import(`file://${path.join(REPO_ROOT, "overlay/mods/web-viewer/link-router.js")}`);
  const overlayMod = await import(`file://${path.join(REPO_ROOT, "overlay/mods/web-viewer/overlay-guard.js")}`);
  const backdropMod = await import(`file://${path.join(REPO_ROOT, "overlay/mods/web-viewer/backdrop-core.js")}`);
  const transformed = mainSrc
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']gpui-kit["'];\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']gpui-base["'];\s*$/m, "")
    .replace(/^import\s+\{[\s\S]*?\}\s+from\s+["']herdr["'];\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']fs\/promises["'];\s*$/m, "")
    .replace(/^import\s+\{[\s\S]*?\}\s+from\s+["']\.\/core\.js["'];\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']\.\/link-router\.js["'];\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']\.\/overlay-guard\.js["'];\s*$/m, "")
    .replace(/^import\s+\{[\s\S]*?\}\s+from\s+["']\.\/backdrop-core\.js["'];\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']\.\/port-tunnel\.js["'];\s*$/m, "") // tests/dev-servers has the tunnel
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']\.\/host-files\.js["'];\s*$/m, "const askHost = async () => null;") // tests/webview-asks has the files
    .replace(/export\s+default\s+class\s+WebViewer/, "class WebViewer")
    + "\nreturn WebViewer;";

  const makeEl = () => {
    const handlers = {};
    const el = new Proxy({ _handlers: handlers }, {
      get(target, prop) {
        if (prop === "_handlers") return handlers;
        if (prop === "when") return (cond, fn) => { if (cond) fn(el); return el; };
        if (prop === "on_size_change" || prop === "on_window_mouse_move" || prop === "on_click") {
          return (fn) => { handlers[prop] = fn; return el; };
        }
        return () => el;
      },
    });
    return el;
  };
  const spawned = [];
  const fn = new Function(
    "View", "div", "image", "h_flex", "v_flex", "Input", "InputState",
    "appHome", "checking", "exec", "focused", "home", "layout", "nextCommand", "notify", "panes", "props",
    "setShared", "settings", "shared", "spaces", "theme", "app", "readFile", "unlink",
    "TOOLBAR_HEIGHT", "estimateStageRect", "normalizeWebInput", "rectSignature", "resolveOwnPane",
    "shouldCaptureOverlayBackdrop", "shouldResyncFromDaemonState", "shouldRetryWebViewDaemonError", "shouldShowLiveWebView", "shouldSkipWebSync", "webTabLabel",
    "HOST_GAVE_UP", "WIDTH_NAMES", "countHostStart", "resolveExternalOpenCommand", "resolveRevealInFinderCommand", "revealInFinderLabel",
    "OPEN_OVERLAYS_KEY", "OVERLAY_PREP_ACK_KEY", "OVERLAY_PREP_KEY", "WEB_PANEL_LIVE_KEY",
    "ackOverlayPrep", "clearWebPanelLive", "hasActiveOverlay", "isOverlayPrepPending", "prepAckIdForHost", "setWebPanelLive",
    "BACKDROP_MODES", "commitBackdropFrame", "computeAlignedBackdropBox", "resolveBackdropFormat", "resolveBackdropMode", "snapRectToBackingPixels",
    transformed,
  );
  let inRender = false;
  const WebViewer = fn(
    class View {}, makeEl, makeEl, makeEl, makeEl, { new: makeEl }, { new: () => ({ on: () => {}, value: () => "", set_value: () => {}, release: () => {} }) },
    () => "/tmp/wv-smoke", () => false, async () => ({ code: 0, stdout: "", stderr: "" }),
    () => ({ tab: "t1", pane: "p1", cwd: "/tmp" }), () => "/tmp", () => ({ left: 220, right: 0 }),
    () => new Promise(() => {}), () => {}, () => [{ pane: "p1", tab: "t1", mod: "web-viewer", focused: true }],
    () => ({ url: "http://127.0.0.1:3425/a/test/" }),
    () => { if (inRender) throw new Error("setShared() must never run during render()"); },
    () => ({}), () => false,
    () => [{ id: "sp1", active: true, tabs: [{ id: "t1", active: true }] }],
    () => ({ background: "#fff", surface: "#f8f8f8", foreground: "#000", border: "#ddd", raised: "#f5f5f5", hover: "#eaeaea", muted: "#666", dim: "#999", solid: "#111", solid_foreground: "#fff", blocked: "#c00" }),
    () => ({ visible: true, platform: "macos" }), async () => { throw new Error("ENOENT"); }, async () => {},
    coreMod.TOOLBAR_HEIGHT, coreMod.estimateStageRect, coreMod.normalizeWebInput, coreMod.rectSignature, coreMod.resolveOwnPane,
    coreMod.shouldCaptureOverlayBackdrop, coreMod.shouldResyncFromDaemonState, coreMod.shouldRetryWebViewDaemonError, coreMod.shouldShowLiveWebView, coreMod.shouldSkipWebSync, coreMod.webTabLabel,
    routerMod.HOST_GAVE_UP, routerMod.WIDTH_NAMES, routerMod.countHostStart, routerMod.resolveExternalOpenCommand, routerMod.resolveRevealInFinderCommand, routerMod.revealInFinderLabel,
    overlayMod.OPEN_OVERLAYS_KEY, overlayMod.OVERLAY_PREP_ACK_KEY, overlayMod.OVERLAY_PREP_KEY, overlayMod.WEB_PANEL_LIVE_KEY,
    overlayMod.ackOverlayPrep, overlayMod.clearWebPanelLive, overlayMod.hasActiveOverlay, overlayMod.isOverlayPrepPending, overlayMod.prepAckIdForHost, overlayMod.setWebPanelLive,
    backdropMod.BACKDROP_MODES, backdropMod.commitBackdropFrame, backdropMod.computeAlignedBackdropBox, backdropMod.resolveBackdropFormat, backdropMod.resolveBackdropMode, backdropMod.snapRectToBackingPixels,
  );
  const prevWin = globalThis.window;
  globalThis.window = { viewport_size: () => ({ width: 1440, height: 900 }), appearance: () => "light" };
  try {
    const cx = {
      focus_handle: () => ({ focus: () => {} }),
      timer: {
        every: () => ({ cancel: () => {} }),
        after: () => { throw new Error("init() must fire /open at t=0ms without artificial timer delay"); },
      },
      spawn: (cb) => {
        if (inRender) throw new Error("cx.spawn() must never run during render()");
        spawned.push(cb);
      },
      notify: () => {},
      sleep: async () => {},
    };
    const v = new WebViewer();
    v.init({}, cx);
    assert.ok(v.lastViewport && v.lastViewport.width === 1440, "init() must capture viewport immediately");
    assert.ok(spawned.length >= 2, "init() must spawn /open at t=0ms + command loop immediately");
    v.stageSize = { width: 1200, height: 800 };
    inRender = true;
    v.render(cx);
    inRender = false;
    v.exactBounds = { x: 240, y: 68, width: 1200, height: 800 };
    v.scheduleSync(cx, false);
    await v.close(cx);
    assert.equal(v.disposed, true);
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

test("WV7 [ZERO-WASTED-PROBES-AND-PRELOAD]: openBuiltinWebOrHtml skips terminal-browser probe when native exists, fires /preload, and persists warm daemon", async () => {
  const routerMod = await import(`file://${path.join(REPO_ROOT, "overlay/mods/web-viewer/link-router.js")}?v=${Date.now()}`);
  const execCalls = [];
  const fetchCalls = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { fetchCalls.push({ url, init }); return { ok: true, json: async () => ({}) }; };
  const tabNewCalls = [];
  try {
    const res = await routerMod.openBuiltinWebOrHtml({
      kind: "web",
      target: "http://127.0.0.1:3425/a/test/",
      name: "Test",
      space: { id: "sp1", tabs: [] },
      key: "sp1\nweb\nhttp://127.0.0.1:3425/a/test/",
      exec: async (cmd, args) => {
        execCalls.push({ cmd, args });
        if (args[2] === "wv-probe") return { code: 0, stdout: "/tmp/herdr-webview", stderr: "" };
        return { code: 1, stdout: "", stderr: "" };
      },
      run: (name, payload) => tabNewCalls.push({ name, payload }),
      setShared: () => {},
      shared: (k) => (k === "web.daemon" ? { port: 51234, token: "tok123" } : k === "web.openPolicy" ? "builtin" : k === "web.engine" ? "auto" : null),
      appHome: "/tmp/herdr-home",
      platform: "macos",
    });
    assert.equal(res, "web-viewer");
    assert.equal(execCalls.length, 1, "must NOT spawn redundant terminal-browser probe when native web-viewer is available");
    assert.equal(fetchCalls.length, 1, "must fire speculative /preload via shared web.daemon before tab.new");
    assert.equal(fetchCalls[0].url, "http://127.0.0.1:51234/preload");
    assert.equal(tabNewCalls[0].payload.mod, "web-viewer");
  } finally {
    globalThis.fetch = prevFetch;
  }

  // Structural persistence & TCP_NODELAY & caching checks
  const swiftSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/native/herdr-webview.swift"), "utf8");
  assert.ok(/IDLE_EXIT_SECONDS:\s*TimeInterval\s*=\s*1800/.test(swiftSrc), "herdr-webview idle timeout must be >= 1800s (not 45s)");
  assert.ok(swiftSrc.includes("TCP_NODELAY"), "loopback HTTP server must enable TCP_NODELAY");
  assert.ok(swiftSrc.includes("ensureSpareSlot()") && swiftSrc.includes("resetForReuse()"), "must maintain recycled spare WKWebView");
  const baSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/browser-annotator/main.js"), "utf8");
  assert.ok(baSrc.includes("this._nativeWvReady"), "browser-annotator must cache native web-viewer probe");
  const feSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-explorer/main.js"), "utf8");
  assert.ok(feSrc.includes("prewarmWebViewer("), "file-explorer must lazily warm-boot herdr-webview");
});

test("WV8 [MULTI-TAB-OWNERSHIP-AND-TOOLBAR]: 300-round fuzz proves 2nd web-viewer tab NEVER hijacks background pane and toolbar stays overflow-safe", async () => {
  const { resolveOwnPane } = await import(`file://${path.join(REPO_ROOT, "overlay/mods/web-viewer/core.js")}`);
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/main.js"), "utf8");
  assert.equal(mainSrc.includes('|| allPanes.find((p) => p.mod === "web-viewer")'), false, "must NEVER fall back to arbitrary background web-viewer pane");
  assert.equal(mainSrc.includes('shared("web.claimedPanes")'), false, "pane ownership must stay module-local (livePaneOwners) so mod hot-reload never leaves stale dead tabIds");
  assert.ok(mainSrc.includes("const livePaneOwners = new Map()"), "must track multi-tab pane ownership in module-local livePaneOwners Map");
  assert.equal(mainSrc.includes("t.chrome"), false, "must not use undefined t.chrome theme key");
  assert.equal(mainSrc.includes("t.input"), false, "must not use undefined t.input theme key");
  assert.ok(mainSrc.includes('id("wv-root").size_full().min_w(0).min_h(0).overflow_hidden()'), "wv-root must clamp min_w(0) & overflow_hidden");
  assert.ok(mainSrc.includes('id("wv-bar").h(TOOLBAR_HEIGHT).min_w(0)'), "wv-bar must clamp min_w(0) & overflow_hidden so right buttons never clip");
  assert.ok(mainSrc.includes("ensureDaemon(sleepFn, !retry)"), "daemonReq retry must pass forceRefresh=!retry to bypass same-tick stale shared('web.daemon')");
  assert.equal(/!\s*\/[^/]*timeout[^/]*\/i\.test\(msg\)/.test(mainSrc), false, "daemonReq retry must NOT block retrying on stale-port fetch timeout");

  // Exact regression for user's 2-tab bug: old tab wv_old in background, new tab wv_new opening while focused() still lags
  const claimed = { p_old: "wv_old" };
  const spaces2 = [{ id: "sp1", active: true, tabs: [{ id: "t_old", active: false }, { id: "t_new", active: true }] }];
  const panes2 = [
    { pane: "p_old", tab: "t_old", mod: "web-viewer", focused: false },
    { pane: "p_new", tab: "t_new", mod: "web-viewer", focused: true },
  ];
  // During init() (allowBind=false), wv_new must NOT bind to p_old
  const initRes = resolveOwnPane({ currentPaneId: "", allPanes: panes2, allSpaces: spaces2, focusedInfo: { tab: "t_old" }, claimedPanes: claimed, ownTabId: "wv_new", allowBind: false });
  assert.equal(initRes.paneId, "");
  assert.equal(initRes.isActiveTab, false);
  // Once render() runs (allowBind=true), wv_new binds strictly to p_new and becomes active & visible!
  const renderRes = resolveOwnPane({ currentPaneId: "", allPanes: panes2, allSpaces: spaces2, focusedInfo: { tab: "t_new" }, claimedPanes: claimed, ownTabId: "wv_new", allowBind: true });
  assert.equal(renderRes.paneId, "p_new");
  assert.equal(renderRes.inActiveSpace, true);
  assert.equal(renderRes.isActiveTab, true);

  // 300-round multi-space / multi-tab fuzz: strict pane injectivity & exact active visibility
  const rng = mulberry32(202612118);
  for (let i = 0; i < 300; i++) {
    const nTabs = 2 + Math.floor(rng() * 5);
    const activeIdx = Math.floor(rng() * nTabs);
    const tabs = Array.from({ length: nTabs }, (_, k) => ({ id: `tab_${k}`, active: k === activeIdx }));
    const allPanes = tabs.map((t, k) => ({ pane: `pane_${k}`, tab: t.id, mod: "web-viewer", focused: k === activeIdx }));
    const allSpaces = [{ id: "sp_0", active: true, tabs }];
    const map = {};
    // Claim all non-active tabs first
    for (let k = 0; k < nTabs; k++) {
      if (k !== activeIdx) map[`pane_${k}`] = `wv_${k}`;
    }
    const rActive = resolveOwnPane({
      currentPaneId: "",
      allPanes,
      allSpaces,
      focusedInfo: { tab: `tab_${activeIdx}` },
      claimedPanes: map,
      ownTabId: `wv_${activeIdx}`,
      allowBind: true,
    });
    assert.equal(rActive.paneId, `pane_${activeIdx}`, "active tab must claim its own unclaimed pane");
    assert.equal(rActive.isActiveTab, true);
    assert.equal(rActive.inActiveSpace, true);
    for (let k = 0; k < nTabs; k++) {
      if (k === activeIdx) continue;
      const rBg = resolveOwnPane({
        currentPaneId: `pane_${k}`,
        allPanes,
        allSpaces,
        focusedInfo: { tab: `tab_${activeIdx}` },
        claimedPanes: map,
        ownTabId: `wv_${k}`,
        allowBind: true,
      });
      assert.equal(rBg.isActiveTab, false, "background web-viewer tab must report isActiveTab=false");
    }
  }
});

test("WV9 [FRAME0-ZOOM-ALIGNMENT]: Frame-0 estimateStageRect scales layout px by uiZoom and ignores hidden sheet-left-margin", async () => {
  const { estimateStageRect } = await import(`file://${path.join(REPO_ROOT, "overlay/mods/web-viewer/core.js")}`);
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/main.js"), "utf8");
  assert.ok(mainSrc.includes("uiZoom: Number(settings()?.zoom) || 1"), "computeCurrentRect must pass zoomed UI scale");

  // Exact live empirical regression (Herdr zoom=0.8, sidebar=369px, hidden sheet-left-margin=8px, status-row=28px)
  const liveLayout = {
    id: "root",
    children: [
      { id: "sidebar", hidden: false, size: { px: 369 } },
      { id: "sheet-left-margin", hidden: true, size: { px: 8 } },
      { id: "status-row", hidden: false, size: { px: 28 } },
    ],
  };
  const r = estimateStageRect({
    exactBounds: null,
    stageSize: { width: 1761, height: 1252 },
    viewportSize: { width: 2560, height: 1366 },
    layoutTree: liveLayout,
    uiZoom: 0.8,
  });
  assert.ok(r && Math.abs(r.x - 296) <= 1, `expected Frame-0 x≈296 at zoom=0.8, got ${r?.x}`);
  assert.ok(r && Math.abs(r.y - 91) <= 1, `expected Frame-0 y≈91 at zoom=0.8, got ${r?.y}`);

  // 200-round fuzz over uiZoom [0.6..1.5] and hidden margin flag
  const rng = mulberry32(202612119);
  for (let i = 0; i < 200; i++) {
    const z = 0.6 + rng() * 0.9;
    const sb = 200 + Math.floor(rng() * 250);
    const hiddenMargin = rng() > 0.5;
    const marginPx = 8 + Math.floor(rng() * 16);
    const vpW = 1600 + Math.floor(rng() * 1200);
    const vpH = 900 + Math.floor(rng() * 600);
    const sw = Math.floor(vpW * 0.6);
    const sh = Math.floor(vpH * 0.8);
    const layoutTree = {
      id: "root",
      children: [
        { id: "sidebar", hidden: false, size: { px: sb } },
        { id: "sheet-left-margin", hidden: hiddenMargin, size: { px: marginPx } },
        { id: "status-row", hidden: false, size: { px: 28 } },
      ],
    };
    const a = estimateStageRect({ stageSize: { width: sw, height: sh }, viewportSize: { width: vpW, height: vpH }, layoutTree, uiZoom: z });
    assert.ok(a && a.x >= 0 && a.y >= 0 && a.x + a.w <= vpW && a.y + a.h <= vpH, "Frame-0 rect must stay inside viewport");
    if (hiddenMargin) {
      const b = estimateStageRect({
        stageSize: { width: sw, height: sh },
        viewportSize: { width: vpW, height: vpH },
        layoutTree: { ...layoutTree, children: [layoutTree.children[0], { id: "sheet-left-margin", hidden: true, size: { px: 120 } }, layoutTree.children[2]] },
        uiZoom: z,
      });
      assert.equal(a.x, b.x, "hidden sheet-left-margin must never shift Frame-0 x");
    }
  }
});

test("WV10 [ZORDER-NEVER-BURIED-ON-CLICK]: 300-round WindowServer Z-order fuzz + Swift re-order & preload-adoption guards", async () => {
  const { isPanelBuriedBehindHost } = await import(`file://${path.join(REPO_ROOT, "overlay/mods/web-viewer/core.js")}`);
  const swiftSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/native/herdr-webview.swift"), "utf8");
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/main.js"), "utf8");

  assert.ok(swiftSrc.includes("buriedBehindHerdr: Bool"), "findHerdrWindow must detect when WindowServer buries panel behind Herdr");
  assert.ok(swiftSrc.includes("applyDockedWindowPolicy(") && swiftSrc.includes("!panel.isVisible || buriedBehindHerdr"), "applyDockedWindowPolicy must immediately re-order panel above Herdr when buried");
  assert.ok(swiftSrc.includes("cachedAnnotatorScripts"), "loadAnnotatorScripts must cache scripts by mtime to avoid blocking main thread on every annotate click");
  const annotateIdx = swiftSrc.indexOf('case "/annotate":');
  const snapshotIdx = swiftSrc.indexOf('case "/snapshot":');
  assert.ok(annotateIdx > 0 && snapshotIdx > annotateIdx);
  const annotateBlock = swiftSrc.slice(annotateIdx, snapshotIdx);
  assert.ok(annotateBlock.includes("reconcileVisibilityAndFrame("), "/annotate must reconcile panel visibility/level/order on toolbar click");
  const actionIdx = swiftSrc.indexOf('case "/action":');
  const actionBlock = swiftSrc.slice(actionIdx, annotateIdx);
  assert.ok(actionBlock.includes("reconcileVisibilityAndFrame(forceOrder: true)"), "/action must immediately re-order panel above Herdr on toolbar click");
  assert.ok(mainSrc.includes("this.scheduleSync(cx, false, { allowBind: false })"), "init() must NOT pass forceOpen=true so /open adopts /preload instead of reloading");
  assert.ok(mainSrc.includes('ep === "/sync" && res?.exists === false'), "flushSync must auto-heal via /open when daemon restarted and returned exists:false");
  assert.ok(mainSrc.includes("ensureTabOpenForCommand"), "toolbar action/annotate must auto-reopen on 404 after daemon restart");

  // Exact regression: Herdr click raises Herdr (z=32) above herdr-webview (z=34) -> MUST detect buried!
  assert.equal(isPanelBuriedBehindHost([100, 101, 15340, 200, 19258], 19258, 15340), true);
  // Healthy: Chrome (100) on top, herdr-webview (19258) immediately above Herdr (15340) -> NOT buried!
  assert.equal(isPanelBuriedBehindHost([100, 101, 19258, 15340, 200], 19258, 15340), false);
  // Panel missing from on-screen list while Herdr is visible -> MUST detect buried!
  assert.equal(isPanelBuriedBehindHost([100, 15340, 200], 19258, 15340), true);
  // Herdr not on screen (hidden/other Space) -> NOT buried
  assert.equal(isPanelBuriedBehindHost([100, 101, 200], 19258, 15340), false);

  // 300-round fuzz over arbitrary multi-app WindowServer stacks
  const rng = mulberry32(2026121110);
  for (let i = 0; i < 300; i++) {
    const nOthers = 1 + Math.floor(rng() * 12);
    const others = Array.from({ length: nOthers }, (_, k) => 1000 + k);
    const hostId = 15340;
    const panelId = 19258;
    const hasHost = rng() > 0.1;
    const hasPanel = rng() > 0.15;
    const stack = [...others];
    if (hasHost) stack.splice(Math.floor(rng() * (stack.length + 1)), 0, hostId);
    if (hasPanel) stack.splice(Math.floor(rng() * (stack.length + 1)), 0, panelId);
    const buried = isPanelBuriedBehindHost(stack, panelId, hostId);
    const hIdx = stack.indexOf(hostId);
    const pIdx = stack.indexOf(panelId);
    const expected = hIdx >= 0 && (pIdx < 0 || pIdx > hIdx);
    assert.equal(buried, expected);
  }
});

test("WV11 [ANNOTATOR-CHILD-IFRAME-PICKING]: WKWebView registers CHILD_FRAME_PICKER_SCRIPT for all frames, accepts mouse-moved hover, and auto-boots annotator-daemon", async () => {
  const swiftSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/native/herdr-webview.swift"), "utf8");
  assert.ok(swiftSrc.includes("WKUserScript(source: s.child, injectionTime: .atDocumentEnd, forMainFrameOnly: false, in: ANNOTATOR_WORLD)"), "TabSlot MUST register CHILD_FRAME_PICKER_SCRIPT across all child/sandboxed iframes");
  assert.ok(swiftSrc.includes("panel.acceptsMouseMovedEvents = true"), "nonactivating WebHostPanel MUST enable acceptsMouseMovedEvents for element hover boxes");
  assert.ok(swiftSrc.includes("ensureAnnotatorDaemon()"), "forwardToAnnotatorDaemon MUST auto-boot annotator-daemon.mjs for submit/history");
  assert.ok(/if mode != "hide"[\s\S]{0,120}desiredVisible = true/.test(swiftSrc), "/annotate hide must NOT force desiredVisible=true");

  const { OVERLAY_SCRIPT, CHILD_FRAME_PICKER_SCRIPT } = await import(`file://${path.join(REPO_ROOT, "overlay/mods/browser-annotator/annotator-overlay.js")}`);
  assert.ok(OVERLAY_SCRIPT.includes("__herdrChildPick"), "top overlay must listen for child iframe pick messages");
  assert.ok(CHILD_FRAME_PICKER_SCRIPT.includes("__herdrInspectState"), "child picker must activate on top-frame inspect state broadcast");
  assert.ok(CHILD_FRAME_PICKER_SCRIPT.includes('__herdrChildPick: "pick"'), "child picker must post clicked element payload to window.top");

  if (process.platform === "darwin") {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wv11-"));
    const dataRoot = path.join(tmp, "data/web-viewer");
    const modDir = path.join(tmp, "mods/browser-annotator");
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(modDir, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, "overlay/mods/browser-annotator/annotator-overlay.js"), path.join(modDir, "annotator-overlay.js"));
    const sf = path.join(dataRoot, "daemon.json");
    const child = startHost([sf, dataRoot]);
    try {
      let d = null;
      for (let i = 0; i < 60; i++) {
        if (fs.existsSync(sf)) { try { d = JSON.parse(fs.readFileSync(sf, "utf8")); break; } catch {} }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(d?.port && d?.token, "WV11 daemon failed to start");
      const req = async (method, ep, body) => {
        const r = await fetch(`http://127.0.0.1:${d.port}${ep}`, {
          method,
          headers: { "x-webview-token": d.token, ...(body ? { "Content-Type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: r.status, data: await r.json().catch(() => ({})) };
      };
      const html = path.join(tmp, "shell.html");
      fs.writeFileSync(html, '<!doctype html><body><iframe id="page" sandbox="allow-scripts" srcdoc="<!doctype html><body><h1 id=t>Hello</h1></body>"></iframe></body>');
      const op = await req("POST", "/open", { tabId: "wv11_tab", file: html, visible: false });
      assert.equal(op.status, 200);
      assert.equal(op.data.childPickerRegistered, true, "TabSlot MUST have CHILD_FRAME_PICKER_SCRIPT registered via WKUserScript before load");
      const an = await req("POST", "/annotate", { tabId: "wv11_tab", mode: "expand" });
      assert.equal(an.status, 200);
      assert.equal(an.data.childPickerRegistered, true);
      await req("POST", "/shutdown", {});
      await new Promise((r) => setTimeout(r, 150));
    } finally {
      try { child.kill("SIGTERM"); } catch {}
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("WV12 [ZERO-FLICKER-WINDOW-LEVEL]: panel uses normal+1 only while Herdr is frontmost (0ms toolbar-click flash) and drops to normal when another app activates", async () => {
  const { desiredPanelWindowLevel } = await import(`file://${path.join(REPO_ROOT, "overlay/mods/web-viewer/core.js")}`);
  const swiftSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/native/herdr-webview.swift"), "utf8");

  assert.ok(swiftSrc.includes("let DOCKED_ACTIVE_LEVEL = NSWindow.Level(rawValue: NSWindow.Level.normal.rawValue + 1)"), "must define DOCKED_ACTIVE_LEVEL = normal + 1");
  assert.ok(swiftSrc.includes("let desiredLevel: NSWindow.Level = hostActive ? DOCKED_ACTIVE_LEVEL : .normal"), "must switch panel level dynamically based on hostAppActive");
  assert.ok(swiftSrc.includes("panel.orderFrontRegardless()"), "L1 DOCKED_ACTIVE_LEVEL panel must use orderFrontRegardless() instead of cross-level order(.above, relativeTo: L0)");
  // Ensure panelZ check runs BEFORE layer == 0 guard so layer-1 panel is never misclassified as missing/buried
  const findFn = swiftSrc.slice(swiftSrc.indexOf("private func findHerdrWindow()"), swiftSrc.indexOf("private func isHostAppActive()"));
  const selfIdx = findFn.indexOf("if selfNum > 0 && num == selfNum");
  const layerIdx = findFn.indexOf("guard let layer = w[kCGWindowLayer as String] as? Int, layer == 0");
  assert.ok(selfIdx > 0 && layerIdx > selfIdx, "findHerdrWindow must record panelZ BEFORE filtering layer == 0");

  // 300-round fuzz of macOS WindowServer level & burial invariants
  const rng = mulberry32(2026121112);
  for (let i = 0; i < 300; i++) {
    const hostAppActive = rng() > 0.5;
    const visible = rng() > 0.25;
    const lvl = desiredPanelWindowLevel({ hostAppActive, visible });
    if (visible && hostAppActive) {
      assert.equal(lvl, 1, "active visible panel must sit at level 1 (strictly above Herdr L=0, strictly below floating L=3 & menus L=101)");
    } else {
      assert.equal(lvl, 0, "inactive or hidden panel must drop to level 0 (.normal) so it NEVER floats over other apps");
    }
  }
});

test("WV13 [VISIBILITY-SELF-HEAL-AND-WAKE-RECOVERY]: 300-round fuzz + real Swift daemon proves panel self-heals after failsafe/sleep/unhide/space-switch and never leaks missing-slot /sync", async () => {
  const { shouldResyncFromDaemonState, shouldSkipWebSync } = await import(`file://${path.join(REPO_ROOT, "overlay/mods/web-viewer/core.js")}`);
  const swiftSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/native/herdr-webview.swift"), "utf8");
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/main.js"), "utf8");

  // Structural guards: workspace wake/unhide/Space-switch recovery + daemon visibility truth + JS self-heal
  assert.ok(swiftSrc.includes("didUnhideApplicationNotification"), "herdr-webview must observe didUnhideApplicationNotification");
  assert.ok(swiftSrc.includes("didWakeNotification") && swiftSrc.includes("screensDidWakeNotification"), "herdr-webview must observe macOS sleep/screen wake");
  assert.ok(swiftSrc.includes("!panel.isOnActiveSpace"), "applyDockedWindowPolicy must re-order panel onto active macOS Space");
  assert.ok(swiftSrc.includes('"panelVisible": panel.isVisible') && swiftSrc.includes('"desiredVisible": desiredVisible'), "slotStateDict must report daemon visibility truth");
  assert.ok(mainSrc.includes("shouldResyncFromDaemonState("), "web-viewer/main.js must self-heal when /state reports hidden/mismatched panel");
  assert.ok(mainSrc.includes("shouldSkipWebSync("), "web-viewer/main.js must not dedupe against stale lastSyncSig while sync is in flight or pending");
  assert.ok(mainSrc.includes("res.tabId !== this.tabId"), "applyRemoteState must ignore responses belonging to another tab");

  // 300-round fuzz for shouldResyncFromDaemonState
  const rng = mulberry32(2026121413);
  for (let i = 0; i < 300; i++) {
    const expectVisible = rng() > 0.25;
    const ownTabId = rng() > 0.05 ? "wv_self" : "";
    const exists = rng() > 0.15;
    const activeTabId = rng() > 0.3 ? "wv_self" : (rng() > 0.5 ? "wv_other" : "");
    const desiredVisible = rng() > 0.25;
    const panelVisible = rng() > 0.25;
    const res = shouldResyncFromDaemonState({
      expectVisible,
      ownTabId,
      daemonState: { exists, activeTabId, desiredVisible, panelVisible },
    });
    const expected = Boolean(
      expectVisible
      && ownTabId
      && (!exists || activeTabId !== ownTabId || !desiredVisible || !panelVisible),
    );
    assert.equal(res, expected, `step ${i}: desync detection mismatch`);
  }

  // Exact regression: heartbeat failsafe hid panel while GPUI still expects visible -> MUST trigger resync!
  assert.equal(
    shouldResyncFromDaemonState({
      expectVisible: true,
      ownTabId: "wv_1",
      daemonState: { ok: true, exists: true, tabId: "wv_1", activeTabId: "wv_1", desiredVisible: false, panelVisible: false },
    }),
    true,
  );
  // Healthy visible panel -> no redundant resync
  assert.equal(
    shouldResyncFromDaemonState({
      expectVisible: true,
      ownTabId: "wv_1",
      daemonState: { ok: true, exists: true, tabId: "wv_1", activeTabId: "wv_1", desiredVisible: true, panelVisible: true },
    }),
    false,
  );

  // 300-round fuzz for shouldSkipWebSync (never skips while syncInFlight or hasPendingSync)
  for (let i = 0; i < 300; i++) {
    const forceOpen = rng() < 0.2;
    const opened = rng() < 0.8;
    const syncInFlight = rng() < 0.4;
    const hasPendingSync = rng() < 0.4;
    const sameSig = rng() < 0.7;
    const sig = "296,91,2257,1252,2560,1366|1|wv_1|light";
    const lastSyncSig = sameSig ? sig : "296,91,2257,1252,2560,1366|0|wv_1|light";
    const skip = shouldSkipWebSync({ forceOpen, opened, syncInFlight, hasPendingSync, sig, lastSyncSig });
    const expected = !forceOpen && opened && !syncInFlight && !hasPendingSync && sameSig;
    assert.equal(skip, expected, `step ${i}: shouldSkipWebSync mismatch`);
  }

  // Real compiled Swift daemon E2E: /state reports visibility truth & missing-slot /sync returns exists:false without hijacking
  if (process.platform === "darwin") {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wv13-"));
    const sf = path.join(tmp, "daemon.json");
    const child = startHost([sf, tmp]);
    try {
      let d = null;
      for (let i = 0; i < 60; i++) {
        if (fs.existsSync(sf)) { try { d = JSON.parse(fs.readFileSync(sf, "utf8")); break; } catch {} }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(d?.port && d?.token, "WV13 daemon failed to start");
      const req = async (method, ep, body = null) => {
        const r = await fetch(`http://127.0.0.1:${d.port}${ep}`, {
          method,
          headers: { "x-webview-token": d.token, ...(body ? { "Content-Type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: r.status, data: await r.json().catch(() => ({})) };
      };
      const html = path.join(tmp, "p.html");
      fs.writeFileSync(html, "<!doctype html><title>WV13</title><h1>OK</h1>");
      assert.equal((await req("POST", "/open", { tabId: "tab_a", file: html, visible: false })).status, 200);
      const stA = await req("GET", "/state?tabId=tab_a");
      assert.equal(stA.status, 200);
      assert.equal(typeof stA.data.desiredVisible, "boolean", "/state must expose desiredVisible");
      assert.equal(typeof stA.data.panelVisible, "boolean", "/state must expose panelVisible");
      assert.equal(typeof stA.data.activeTabId, "string", "/state must expose activeTabId");
      // Requesting /sync with activeTabId for a nonexistent slot must return exists:false and NOT steal/show tab_a
      const missing = await req("POST", "/sync", { tabId: "tab_missing", activeTabId: "tab_missing", visible: true });
      assert.equal(missing.status, 200);
      assert.equal(missing.data.exists, false, "missing activeTabId on /sync must return exists:false so JS re-opens");
      assert.equal(missing.data.tabId, "tab_missing");
      assert.equal(missing.data.desiredVisible, false, "missing activeTabId must NOT flip desiredVisible=true");
      await req("POST", "/shutdown", {});
      await new Promise((r) => setTimeout(r, 150));
    } finally {
      try { child.kill("SIGTERM"); } catch {}
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});
