import test from "node:test";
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
  const bin = path.join(tmp, "herdr-webview");
  const src = path.join(REPO_ROOT, "overlay/mods/web-viewer/native/herdr-webview.swift");
  const sf = path.join(tmp, "daemon.json");
  const htmlFile = path.join(tmp, "test.html");
  const snapFile = path.join(tmp, "snap.png");
  fs.writeFileSync(htmlFile, "<!doctype html><html><head><title>WV E2E OK</title></head><body style='margin:0;background:#f8fafc'><h1>Hello Native WebView</h1></body></html>");

  // Reuse already-compiled binary if newer than source to keep test runs fast (<1s), else compile fresh
  const installedBin = path.join(os.homedir(), ".config/herdr-app/data/web-viewer/herdr-webview");
  let runBin = bin;
  if (fs.existsSync(installedBin) && fs.statSync(installedBin).mtimeMs >= fs.statSync(src).mtimeMs) {
    runBin = installedBin;
  } else {
    execFileSync(swiftc, ["-O", src, "-o", bin, "-framework", "AppKit", "-framework", "WebKit", "-framework", "CoreGraphics", "-framework", "Security"], { timeout: 30000 });
  }

  const child = spawn(runBin, [sf, tmp], { stdio: ["ignore", "pipe", "pipe"] });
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

    // Multi-tab isolation: background tab /sync(visible:false) must NOT steal activeTabId or hide foreground tab
    const opened2 = await req("POST", "/open", { tabId: "e2e_2", file: htmlFile, visible: false });
    assert.equal(opened2.status, 200);
    const syncBg = await req("POST", "/sync", { tabId: "e2e_1", visible: false });
    assert.equal(syncBg.status, 200);
    assert.equal(syncBg.data.tabId, "e2e_2", "background tab sync must not hijack activeTabId");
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
  const transformed = mainSrc
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']gpui-kit["'];\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']gpui-base["'];\s*$/m, "")
    .replace(/^import\s+\{[\s\S]*?\}\s+from\s+["']herdr["'];\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']fs\/promises["'];\s*$/m, "")
    .replace(/^import\s+\{[\s\S]*?\}\s+from\s+["']\.\/core\.js["'];\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']\.\/link-router\.js["'];\s*$/m, "")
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
    "View", "div", "h_flex", "v_flex", "Input", "InputState",
    "appHome", "checking", "exec", "focused", "home", "layout", "nextCommand", "notify", "panes", "props",
    "setShared", "settings", "shared", "spaces", "theme", "app", "readFile", "unlink",
    "TOOLBAR_HEIGHT", "estimateStageRect", "normalizeWebInput", "rectSignature", "shouldShowLiveWebView", "webTabLabel",
    "resolveExternalOpenCommand", "resolveRevealInFinderCommand", "revealInFinderLabel",
    transformed,
  );
  const WebViewer = fn(
    class View {}, makeEl, makeEl, makeEl, { new: makeEl }, { new: () => ({ on: () => {}, value: () => "", set_value: () => {}, release: () => {} }) },
    () => "/tmp/wv-smoke", () => false, async () => ({ code: 0, stdout: "", stderr: "" }),
    () => ({ tab: "t1", pane: "p1", cwd: "/tmp" }), () => "/tmp", () => ({ left: 220, right: 0 }),
    () => new Promise(() => {}), () => {}, () => [{ pane: "p1", tab: "t1", mod: "web-viewer", focused: true }],
    () => ({ url: "http://127.0.0.1:3425/a/test/" }), () => {}, () => ({}), () => false,
    () => [{ id: "sp1", active: true, tabs: [{ id: "t1", active: true }] }],
    () => ({ background: "#fff", foreground: "#000", chrome: "#eee", border: "#ddd", input: "#fff", raised: "#f5f5f5", hover: "#eaeaea", muted: "#666", dim: "#999", solid: "#111", solid_foreground: "#fff", blocked: "#c00" }),
    () => ({ visible: true, platform: "macos" }), async () => { throw new Error("ENOENT"); }, async () => {},
    coreMod.TOOLBAR_HEIGHT, coreMod.estimateStageRect, coreMod.normalizeWebInput, coreMod.rectSignature, coreMod.shouldShowLiveWebView, coreMod.webTabLabel,
    routerMod.resolveExternalOpenCommand, routerMod.resolveRevealInFinderCommand, routerMod.revealInFinderLabel,
  );
  const prevWin = globalThis.window;
  globalThis.window = { viewport_size: () => ({ width: 1440, height: 900 }), appearance: () => "light" };
  try {
    let inRender = false;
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
