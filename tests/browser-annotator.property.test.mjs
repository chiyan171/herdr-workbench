import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildFixPrompt,
  discoverDbRoots,
  normalizeAnnotation,
  normalizeTargetUrl,
  parseAgentTerminals,
} from "../overlay/mods/browser-annotator/annotator-core.js";
import { buildCompatPatchScript, createAnnotatorDaemon } from "../overlay/mods/browser-annotator/annotator-daemon.mjs";
import { CHILD_FRAME_PICKER_SCRIPT, COMPONENT_NAME_SCRIPT, OVERLAY_SCRIPT, OVERLAY_VERSION } from "../overlay/mods/browser-annotator/annotator-overlay.js";
import { normalizeWebInput } from "../overlay/mods/web-viewer/core.js";
import { extractWebMatchHint, isWebTab } from "../overlay/mods/tabs-names/tab-tools.js";
import { mulberry32 } from "./fuzz-rng.mjs";
import { create, does, inlineStyles, makePage } from "./page-stand-in.mjs";

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

test("BA1: normalizeTargetUrl handles URLs, localhost ports, bare domains, and relative/absolute HTML files", () => {
  assert.deepEqual(normalizeTargetUrl("https://example.com/a"), { kind: "url", target: "https://example.com/a" });
  assert.deepEqual(normalizeTargetUrl("localhost:3000/app"), { kind: "url", target: "http://localhost:3000/app" });
  assert.deepEqual(normalizeTargetUrl(":5173"), { kind: "url", target: "http://localhost:5173" });
  assert.deepEqual(normalizeTargetUrl("./index.html", "/work/demo"), { kind: "file", target: "/work/demo/index.html" });
  assert.deepEqual(normalizeTargetUrl("/tmp/report.html"), { kind: "file", target: "/tmp/report.html" });
  assert.equal(normalizeTargetUrl("   "), null);
});

test("BA2: buildFixPrompt & parseAgentTerminals format structured Agent prompts and prioritize active space agents", () => {
  const ann = normalizeAnnotation({
    kind: "element",
    selector: "button.submit-btn",
    tag: "button",
    text: "Submit",
    component: "CheckoutForm",
    rect: { x: 100, y: 200, width: 120, height: 36 },
    styles: { color: "rgb(255, 255, 255)", padding: "8px 12px" },
    outerHtml: '<button class="submit-btn">Submit</button>',
    comment: "右对齐改为居中对齐",
  }, 0);
  const prompt = buildFixPrompt({
    url: "http://localhost:3000/checkout",
    title: "Checkout",
    viewport: { width: 1440, height: 900 },
    screenshotPath: "/tmp/annot-1.png",
    annotations: [ann],
    globalNote: "整体按钮高度统一为 40px",
  });
  assert.ok(prompt.includes("/tmp/annot-1.png"));
  assert.ok(prompt.includes("button.submit-btn"));
  assert.ok(prompt.includes("CheckoutForm"));
  assert.ok(prompt.includes("右对齐改为居中对齐"));
  assert.ok(prompt.includes("整体按钮高度统一为 40px"));

  const agents = parseAgentTerminals({
    spaces: [
      { id: "s1", name: "Other", active: false, tabs: [{ id: "t1", name: "Shell", active: true, terminals: [{ terminal: "t1", app: "zsh" }] }] },
      { id: "s2", name: "Current", active: true, tabs: [{ id: "t2", name: "Claude", active: true, terminals: [{ terminal: "t2", app: "claude" }] }] },
    ],
  });
  assert.equal(agents[0].terminal, "t2");
  assert.equal(agents[0].isAgent, true);
  assert.ok(discoverDbRoots("/tmp/home").length >= 3);
});

test("BA3: real annotator-daemon enforces 401 auth, 400 malformed JSON, PNG save, history persistence & fallback workbench", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ba-test-"));
  const stateFile = path.join(tmp, "daemon.json");
  const daemon = await createAnnotatorDaemon({ stateFile, dataRoot: tmp, homeDir: tmp, disableAutoAttach: true });

  const req = async (method, ep, body, tok = daemon.token) => {
    const r = await fetch(`http://${daemon.host}${ep}`, {
      method,
      headers: {
        ...(tok ? { "x-annotator-token": tok } : {}),
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
    });
    const text = await r.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: r.status, data };
  };

  try {
    // 1. Auth
    assert.equal((await req("GET", "/health", null, "bad")).status, 401);
    assert.equal((await req("GET", "/health")).status, 200);

    // 2. Malformed JSON -> 400
    assert.equal((await req("POST", "/submit", "{broken")).status, 400);

    // 3. Dry-run submit saves PNG & history JSONL
    const sub = await req("POST", "/submit", {
      dryRun: true,
      url: "http://localhost:3000",
      title: "Demo App",
      globalNote: "修复标题溢出",
      screenshotBase64: `data:image/png;base64,${TINY_PNG_B64}`,
      annotations: [{ kind: "element", selector: "h1.hero", tag: "h1", comment: "截断加省略号" }],
    });
    assert.equal(sub.status, 200);
    assert.equal(sub.data.ok, true);
    assert.ok(fs.existsSync(sub.data.record.screenshotPath), "annotated PNG must be saved to disk");
    assert.equal(sub.data.record.count, 1);

    // 4. History endpoint returns saved record
    const hist = await req("GET", "/history?limit=10");
    assert.equal(hist.status, 200);
    assert.equal(hist.data.history.length, 1);
    assert.equal(hist.data.history[0].title, "Demo App");

    // 5. Fallback workbench requires token and serves zero-CDN HTML
    assert.equal((await req("GET", "/workbench?tok=wrong", null, null)).status, 401);
    const wb = await req("GET", `/workbench?tok=${daemon.token}`, null, null);
    assert.equal(wb.status, 200);
    assert.ok(wb.data.raw.includes("Herdr 独立网页标注工作台"));
    assert.ok(!wb.data.raw.includes("https://cdn"), "workbench must have zero external CDN");

    // 6. POST /visibility validates mode and handles missing browser target cleanly
    assert.equal((await req("POST", "/visibility", { mode: "bogus" })).status, 400);
    const vis = await req("POST", "/visibility", { mode: "hide", urlMatch: "nonexistent-page.html" });
    assert.equal(vis.status, 404);

    // 7. Embedded overlay uses single clean right panel (no duplicate fab-wrap or bottom bar), Alt+A shortcut, visibility API, and history bridge
    const overlaySrc = fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/browser-annotator/annotator-overlay.js"),
      "utf8",
    );
    assert.ok(!overlaySrc.includes("fab-wrap") && !overlaySrc.includes('class="bar"'), "must not render duplicate bottom-right fab-wrap or bottom floating bar");
    assert.ok(overlaySrc.includes('class="pmode"'), "mode switcher must live cleanly inside right-side panel");
    assert.ok(overlaySrc.includes('ev.code === "KeyA"'), "embedded overlay must support Alt+A shortcut");
    assert.ok(overlaySrc.includes("__herdrAnnotatorSetVisibility"), "embedded overlay must expose visibility API");
    assert.ok(overlaySrc.includes("list_history") && overlaySrc.includes("resend_history"), "embedded overlay must support history tab & resend");
  } finally {
    daemon.close(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BA4: LAN IPs normalize to http://, online URLs normalize to https://, and isWebTab detects online/LAN tabs", () => {
  const lanA = [192, 168, 1, 10].join(".");
  const lanB = [10, 0, 0, 5].join(".");
  const lanC = [172, 16, 5, 4].join(".");
  assert.deepEqual(normalizeTargetUrl(`${lanA}:8080/portal`), { kind: "url", target: `http://${lanA}:8080/portal` });
  assert.deepEqual(normalizeTargetUrl(`${lanB}:3000`), { kind: "url", target: `http://${lanB}:3000` });
  assert.deepEqual(normalizeTargetUrl(`${lanC}/app`), { kind: "url", target: `http://${lanC}/app` });
  assert.deepEqual(normalizeTargetUrl("devbox.local:8080"), { kind: "url", target: "http://devbox.local:8080" });
  assert.deepEqual(normalizeTargetUrl("www.baidu.com"), { kind: "url", target: "https://www.baidu.com" });

  // Online & LAN web tabs are recognized by isWebTab
  assert.equal(isWebTab("t1", [{ url: "https://www.baidu.com", title: "百度一下，你就知道" }], {}, { id: "t1", name: "百度一下，你就知道" }), true);
  assert.equal(isWebTab("t2", [{ title: `${lanA}:8080` }], {}, { id: "t2", name: `${lanA}:8080` }), true);
  assert.equal(isWebTab("t3", [{ program: { key: "zsh", name: "zsh" }, title: "zsh" }], {}, { id: "t3", name: "Terminal" }), false);

  const hint = extractWebMatchHint(null, [{ url: "https://www.baidu.com", title: "百度一下，你就知道" }], { name: "百度一下" });
  assert.equal(hint.urlMatch, "https://www.baidu.com");
  assert.equal(hint.titleMatch, "百度一下，你就知道");

  const hintExplicit = extractWebMatchHint(null, [{ title: "手册" }], { name: "🌐 127.0.0.1:3425/a/short" }, "http://127.0.0.1:3425/a/fullid12345/");
  assert.equal(hintExplicit.urlMatch, "http://127.0.0.1:3425/a/fullid12345/");
});

test("BA5: annotator-overlay works under CSP-blocked <style> via adoptedStyleSheets, starts collapsed, and never force-opens on re-inject", async () => {
  const { OVERLAY_SCRIPT, CHILD_FRAME_PICKER_SCRIPT, OVERLAY_VERSION } = await import("../overlay/mods/browser-annotator/annotator-overlay.js");
  assert.ok(OVERLAY_VERSION >= 5, `expected OVERLAY_VERSION >= 5, got ${OVERLAY_VERSION}`);
  assert.ok(typeof CHILD_FRAME_PICKER_SCRIPT === "string" && CHILD_FRAME_PICKER_SCRIPT.includes("__herdrChildPick"), "must export CHILD_FRAME_PICKER_SCRIPT");
  // Verify CSP-proof adoptedStyleSheets + :host CSS isolation + single-panel explicit inline display + anti-downgrade guard
  assert.ok(OVERLAY_SCRIPT.includes("adoptedStyleSheets"), "must use adoptedStyleSheets");
  assert.ok(OVERLAY_SCRIPT.includes("all: initial !important"), "must isolate :host CSS so http/https pages render identically to file://");
  assert.ok(OVERLAY_SCRIPT.includes("> VERSION") && CHILD_FRAME_PICKER_SCRIPT.includes("> VERSION"), "must guard against downgrade by stale daemons");
  assert.ok(OVERLAY_SCRIPT.includes("sheet.replaceSync(CSS_TEXT)"), "must populate CSSStyleSheet synchronously");
  assert.ok(OVERLAY_SCRIPT.includes('panelEl.style.display = showPanel ? "flex" : "none"'), "must toggle panel via explicit style.display");
  assert.ok(OVERLAY_SCRIPT.includes('canvasWrap.style.display = state.canvasOpen ? "flex" : "none"'), "must toggle canvasWrap via explicit style.display");
  assert.ok(!OVERLAY_SCRIPT.includes("fab-wrap") && !OVERLAY_SCRIPT.includes('class="bar"'), "must not render duplicate FAB or bottom floating bar");
  assert.ok(OVERLAY_SCRIPT.includes("deepElementFromPoint") && OVERLAY_SCRIPT.includes("bindSameOriginIframe") && OVERLAY_SCRIPT.includes("ev.source"), "must pierce Shadow DOM, same-origin iframes, & OOPIF iframes");
  assert.ok(OVERLAY_SCRIPT.includes("pointerdown") && CHILD_FRAME_PICKER_SCRIPT.includes("__herdrSameOriginBound"), "must suppress pointerdown in inspect mode and avoid double-binding same-origin frames");
  assert.ok(OVERLAY_SCRIPT.includes("ArrowUp") && CHILD_FRAME_PICKER_SCRIPT.includes("ArrowUp"), "must support ↑↓ hierarchy slicing in both top & child frames");
  // Validate JS syntax of both injected scripts
  new Function(OVERLAY_SCRIPT);
  new Function(CHILD_FRAME_PICKER_SCRIPT);
  assert.ok(!OVERLAY_SCRIPT.includes("window.prompt("), "must not use window.prompt in sandboxed pages");
  assert.ok(OVERLAY_SCRIPT.includes("__herdrAnnotatorMountedVersion") && OVERLAY_SCRIPT.includes("__herdrAnnotatorCleanup"), "must enforce strict DOM + listener singleton");
  assert.ok(OVERLAY_SCRIPT.includes('querySelectorAll("#" + HOST_ID).forEach((el) => el.remove())'), "must remove all prior host nodes before mounting");
  assert.ok(OVERLAY_SCRIPT.includes("text-pop-input"), "must include inline text input for canvas text tool");
});

test("BA6: resolveWebOpenRoute, isLocalOrLanUrl, and normalizeWebPrefs handle builtin/split/external policies", async () => {
  const { isLocalOrLanUrl, normalizeWebPrefs, resolveWebOpenRoute } = await import("../overlay/mods/editor-links/link-router.js");
  const lanIp = [192, 168, 10, 12].join(".");

  assert.equal(isLocalOrLanUrl("http://127.0.0.1:3425/a/demo/"), true);
  assert.equal(isLocalOrLanUrl("http://localhost:3000"), true);
  assert.equal(isLocalOrLanUrl(`http://${lanIp}:8090/pms`), true);
  assert.equal(isLocalOrLanUrl("https://github.com/example/repo"), false);

  assert.deepEqual(normalizeWebPrefs({}), { openPolicy: "builtin", viewportPreset: "auto", layoutFix: true });
  assert.deepEqual(normalizeWebPrefs({ openPolicy: "invalid", viewportPreset: "zoom-125", layoutFix: false }), { openPolicy: "builtin", viewportPreset: "zoom-125", layoutFix: false });

  // builtin: everything stays builtin
  assert.equal(resolveWebOpenRoute({ kind: "html", target: "/tmp/a.html", policy: "builtin" }), "builtin");
  assert.equal(resolveWebOpenRoute({ kind: "web", target: "https://example.com", policy: "builtin" }), "builtin");
  // split: local HTML & local/LAN URLs stay builtin, internet URLs go external
  assert.equal(resolveWebOpenRoute({ kind: "html", target: "/tmp/a.html", policy: "split" }), "builtin");
  assert.equal(resolveWebOpenRoute({ kind: "web", target: "http://127.0.0.1:3425/a/demo", policy: "split" }), "builtin");
  assert.equal(resolveWebOpenRoute({ kind: "web", target: `http://${lanIp}:8080`, policy: "split" }), "builtin");
  assert.equal(resolveWebOpenRoute({ kind: "web", target: "https://example.com/docs", policy: "split" }), "external");
  // external: everything goes external
  assert.equal(resolveWebOpenRoute({ kind: "html", target: "/tmp/a.html", policy: "external" }), "external");
  assert.equal(resolveWebOpenRoute({ kind: "web", target: "http://127.0.0.1:3425/a/demo", policy: "external" }), "external");
});

test("BA7: buildCompatPatchScript & annotator-daemon GET/POST /compat persist prefs and validate injected compat script", async () => {
  const { buildCompatPatchScript, createAnnotatorDaemon } = await import("../overlay/mods/browser-annotator/annotator-daemon.mjs");
  const scriptOn = buildCompatPatchScript({ layoutFix: true, viewportPreset: "zoom-125" });
  new Function(scriptOn);
  assert.ok(scriptOn.includes("::picker-icon") && scriptOn.includes("display: none !important"), "must hide duplicate ::picker-icon on custom selects");
  assert.ok(scriptOn.includes("window === window.top"), "zoom override must only apply to top frame");
  const scriptOff = buildCompatPatchScript({ layoutFix: false, viewportPreset: "auto" });
  new Function(scriptOff);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ba-compat-"));
  const daemon = await createAnnotatorDaemon({
    stateFile: path.join(tmp, "daemon.json"),
    dataRoot: tmp,
    disableAutoAttach: true,
  });
  try {
    const h = { "x-annotator-token": daemon.token, "Content-Type": "application/json" };
    const r0 = await fetch(`http://${daemon.host}/compat`, { headers: h });
    assert.equal(r0.status, 200);
    const d0 = await r0.json();
    assert.deepEqual(d0.prefs, { openPolicy: "builtin", viewportPreset: "auto", layoutFix: true });

    const r1 = await fetch(`http://${daemon.host}/compat`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ openPolicy: "split", viewportPreset: "zoom-110", layoutFix: true }),
    });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.deepEqual(d1.prefs, { openPolicy: "split", viewportPreset: "zoom-110", layoutFix: true });

    const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, "web-prefs.json"), "utf8"));
    assert.deepEqual(onDisk, { openPolicy: "split", viewportPreset: "zoom-110", layoutFix: true });
  } finally {
    daemon.close(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// A lightweight DOM VM harness for BA8/BA10
function makeDomEnv({ isChild = false, selects = [] } = {}) {
  const listeners = []; // { target, type, fn, passive, active }
  const observers = []; // { cb, connected }
  let getComputedStyleCalls = 0;

  function makeEventTarget(name) {
    return {
      _name: name,
      addEventListener(type, fn, opts) {
        const passive = typeof opts === "object" ? opts?.passive : undefined;
        const rec = { target: name, type, fn, passive, active: true };
        listeners.push(rec);
        const sig = typeof opts === "object" ? opts?.signal : null;
        if (sig) {
          if (sig.aborted) { rec.active = false; return; }
          sig.addEventListener("abort", () => { rec.active = false; }, { once: true });
        }
      },
      removeEventListener(type, fn) {
        for (const r of listeners) if (r.target === name && r.type === type && r.fn === fn) r.active = false;
      },
      dispatch(type, ev = {}) {
        for (const r of listeners) if (r.active && r.target === name && r.type === type) r.fn(ev);
      },
    };
  }

  function makeEl(tag, cls = "", extra = {}) {
    const attrs = new Map();
    const classSet = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
    const el = {
      ...makeEventTarget(tag),
      tagName: tag.toUpperCase(),
      nodeType: 1,
      id: "",
      className: cls,
      style: { display: "", cssText: "", left: "", top: "", width: "", height: "" },
      children: [],
      textContent: "",
      value: "",
      firstChild: null,
      classList: {
        toggle(c, on) { if (on) classSet.add(c); else classSet.delete(c); },
        contains(c) { return classSet.has(c); },
        [Symbol.iterator]() { return classSet[Symbol.iterator](); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(c) { this.children.push(c); this.firstChild = this.children[0] || null; return c; },
      remove() {},
      querySelector(sel) {
        if (sel === ".draw-canvas") return canvasEl;
        return namedEls[sel] || makeEl("div");
      },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 40 }; },
      ...extra,
    };
    return el;
  }

  const canvasEl = makeEl("canvas", "draw-canvas", { getContext: () => ({ clearRect() {}, drawImage() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, closePath() {}, fill() {}, strokeRect() {}, fillText() {} }) });
  const namedEls = {
    ".hover-box": makeEl("div", "hover-box"),
    ".hover-tag": makeEl("div", "hover-tag"),
    ".pins": makeEl("div", "pins"),
    ".panel": makeEl("div", "panel"),
    ".plist": makeEl("div", "plist"),
    ".hlist": makeEl("div", "hlist"),
    ".pfoot": makeEl("div", "pfoot"),
    ".cnt": makeEl("span", "cnt"),
    ".agent-sel": makeEl("select", "agent-sel"),
    ".global-note": makeEl("textarea", "global-note"),
    ".status": makeEl("div", "status"),
    ".canvas-wrap": makeEl("div", "canvas-wrap"),
    ".draw-canvas": canvasEl,
    ".text-pop": makeEl("div", "text-pop"),
    ".text-pop-input": makeEl("input", "text-pop-input"),
    ".color-pick": makeEl("input", "color-pick"),
  };

  let shadowRoot = null;
  const hostEl = makeEl("div", "", {
    attachShadow() {
      shadowRoot = makeEl("shadow-root", "", {
        adoptedStyleSheets: [],
        querySelector: (s) => namedEls[s] || makeEl("div"),
        querySelectorAll: () => [],
      });
      return shadowRoot;
    },
  });

  const headEl = makeEl("head");
  const docEl = makeEl("html");
  const styleNodes = new Map();
  const doc = {
    ...makeEventTarget("document"),
    adoptedStyleSheets: [],
    readyState: "complete",
    title: "Test Page",
    head: headEl,
    documentElement: docEl,
    createElement(tag) {
      if (tag === "div" && !shadowRoot) return hostEl;
      const el = makeEl(tag);
      if (tag === "style") {
        let _id = "";
        Object.defineProperty(el, "id", {
          get: () => _id,
          set: (v) => { _id = v; styleNodes.set(v, el); },
        });
      }
      return el;
    },
    getElementById(id) { return styleNodes.get(id) || null; },
    getElementsByTagName(tag) { return tag.toLowerCase() === "select" ? selects : []; },
    querySelector(sel) { return sel === "select" ? (selects[0] || null) : null; },
    querySelectorAll(sel) {
      if (sel === "select") return selects;
      if (sel === "#__herdr_annotator_host") return shadowRoot ? [hostEl] : [];
      return [];
    },
    elementFromPoint() { return makeEl("p"); },
  };

  const bridgeCalls = [];
  const win = {
    ...makeEventTarget("window"),
    innerWidth: 1440,
    innerHeight: 900,
    location: { href: "http://127.0.0.1:3425/a/demo/" },
    document: doc,
    CSSStyleSheet: class { replaceSync(t) { this.cssText = t; } },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; this.connected = false; observers.push(this); }
      observe() { this.connected = true; }
      disconnect() { this.connected = false; }
    },
    AbortController,
    getComputedStyle(el) {
      getComputedStyleCalls++;
      return el._computedStyle || { backgroundImage: "none", paddingRight: "8px", color: "#000", backgroundColor: "#fff", fontSize: "13px", display: "block", padding: "0", margin: "0" };
    },
    __herdrAnnotatorBridge: (payload) => bridgeCalls.push(JSON.parse(payload)),
    postMessage() {},
  };
  win.top = isChild ? { postMessage() {} } : win;

  return {
    win, doc, listeners, observers, namedEls, bridgeCalls,
    getComputedStyleCalls: () => getComputedStyleCalls,
    activeCount: (target, type, passiveFilter = null) => listeners.filter((r) =>
      r.active && r.target === target && r.type === type && (passiveFilter === null || r.passive === passiveFilter)
    ).length,
    connectedObservers: () => observers.filter((o) => o.connected).length,
    clickRootBtn(attrs) {
      const btn = makeEl("button");
      for (const [k, v] of Object.entries(attrs)) btn.setAttribute(k, v);
      btn.closest = (s) => (s === "button" ? btn : null);
      shadowRoot.dispatch("click", { target: btn });
    },
  };
}

test("BA8 [INV-1/INV-2]: zero passive:false wheel listeners & zero iframe MutationObserver when annotator is closed/idle (200-step state-machine fuzz)", async () => {
  const vm = await import("node:vm");
  const { OVERLAY_SCRIPT, CHILD_FRAME_PICKER_SCRIPT } = await import("../overlay/mods/browser-annotator/annotator-overlay.js");

  // 1. Top frame invariant
  const topEnv = makeDomEnv({ isChild: false });
  vm.runInNewContext(OVERLAY_SCRIPT, {
    window: topEnv.win,
    document: topEnv.doc,
    location: topEnv.win.location,
    CSSStyleSheet: topEnv.win.CSSStyleSheet,
    MutationObserver: topEnv.win.MutationObserver,
    AbortController,
    getComputedStyle: topEnv.win.getComputedStyle,
    setTimeout: () => 0, clearTimeout: () => {}, requestAnimationFrame: (fn) => fn(),
  });

  // Immediately after mount (collapsed): MUST have 0 wheel listeners, 0 mousemove listeners, 0 connected MutationObservers
  assert.equal(topEnv.activeCount("document", "wheel"), 0, "collapsed overlay MUST NOT attach any wheel listener");
  assert.equal(topEnv.activeCount("document", "mousemove"), 0, "collapsed overlay MUST NOT attach mousemove capture listener");
  assert.equal(topEnv.connectedObservers(), 0, "collapsed overlay MUST NOT keep MutationObserver running");

  // 200-step randomized fuzz across visibility + mode transitions
  const rnd = mulberry32(0xBA82026);
  let open = false, hidden = false, mode = "inspect";
  for (let step = 0; step < 200; step++) {
    const r = rnd();
    if (r < 0.25) { topEnv.win.__herdrAnnotatorSetVisibility("expand"); open = true; hidden = false; }
    else if (r < 0.5) { topEnv.win.__herdrAnnotatorSetVisibility("collapse"); open = false; hidden = false; }
    else if (r < 0.65) { topEnv.win.__herdrAnnotatorSetVisibility("hide"); open = false; hidden = true; }
    else if (r < 0.8) { topEnv.clickRootBtn({ "data-mode": "idle" }); mode = "idle"; }
    else { topEnv.clickRootBtn({ "data-mode": "inspect" }); mode = "inspect"; }

    const expectInspect = !hidden && open && mode === "inspect";
    assert.equal(
      topEnv.activeCount("document", "wheel"),
      expectInspect ? 1 : 0,
      `step ${step}: wheel listener count mismatch (open=${open}, hidden=${hidden}, mode=${mode})`,
    );
    assert.equal(
      topEnv.activeCount("document", "mousemove"),
      expectInspect ? 1 : 0,
      `step ${step}: mousemove listener count mismatch`,
    );
    assert.equal(
      topEnv.connectedObservers(),
      expectInspect ? 1 : 0,
      `step ${step}: iframe MutationObserver must only run while inspecting`,
    );
  }
  topEnv.win.__herdrAnnotatorCleanup();
  assert.equal(topEnv.activeCount("document", "wheel"), 0);

  // 2. Child frame picker invariant
  const childEnv = makeDomEnv({ isChild: true });
  vm.runInNewContext(CHILD_FRAME_PICKER_SCRIPT, {
    window: childEnv.win,
    document: childEnv.doc,
    AbortController,
    getComputedStyle: childEnv.win.getComputedStyle,
  });
  assert.equal(childEnv.activeCount("document", "wheel"), 0, "inactive child picker MUST NOT attach wheel listener");
  assert.equal(childEnv.activeCount("document", "mousemove"), 0, "inactive child picker MUST NOT attach mousemove listener");

  for (let step = 0; step < 100; step++) {
    const active = rnd() < 0.5;
    childEnv.win.dispatch("message", { data: { __herdrInspectState: active } });
    assert.equal(childEnv.activeCount("document", "wheel"), active ? 1 : 0, `child step ${step} wheel mismatch`);
    assert.equal(childEnv.activeCount("document", "mousemove"), active ? 1 : 0, `child step ${step} mousemove mismatch`);
  }
  childEnv.win.__herdrChildPickerCleanup();
  assert.equal(childEnv.activeCount("document", "wheel"), 0);
});

test("BA9 [INV-3]: OVERLAY_SCRIPT HTML templates contain zero inline style=\"...\" attributes (prevents nonce-CSP error storm)", async () => {
  const { OVERLAY_SCRIPT } = await import("../overlay/mods/browser-annotator/annotator-overlay.js");
  // Any HTML attribute `style="` inside innerHTML triggers style-src-attr CSP errors on Magpie Artifacts
  const inlineStyleAttrs = [...OVERLAY_SCRIPT.matchAll(/<[a-z][^>]*\bstyle\s*=\s*["']/gi)];
  assert.equal(inlineStyleAttrs.length, 0, `Found ${inlineStyleAttrs.length} inline style="..." HTML attrs that trigger nonce-CSP violations: ${inlineStyleAttrs.map((m) => m[0]).slice(0, 3).join(", ")}`);
});

test("BA10 [INV-4/INV-5]: buildCompatPatchScript does 0 getComputedStyle calls on select-free pages, marks custom selects, and supports Alt+A lazy mount", async () => {
  const vm = await import("node:vm");
  const { buildCompatPatchScript } = await import("../overlay/mods/browser-annotator/annotator-daemon.mjs");
  const script = buildCompatPatchScript({ layoutFix: true, viewportPreset: "auto" });

  // 1. Select-free page + 500 non-select DOM mutations -> 0 getComputedStyle calls!
  const env = makeDomEnv({ selects: [] });
  const scheduled = [];
  vm.runInNewContext(script, {
    window: env.win,
    document: env.doc,
    CSSStyleSheet: env.win.CSSStyleSheet,
    MutationObserver: env.win.MutationObserver,
    getComputedStyle: env.win.getComputedStyle,
    setTimeout: (fn) => { scheduled.push(fn); return scheduled.length; },
    clearTimeout: () => {},
  });
  assert.equal(env.getComputedStyleCalls(), 0, "must not call getComputedStyle when page has 0 <select> elements");
  for (let i = 0; i < 500; i++) {
    for (const obs of env.observers) {
      if (obs.connected) obs.cb([{ addedNodes: [{ nodeType: 1, tagName: "DIV", querySelector: () => null }] }]);
    }
  }
  while (scheduled.length) scheduled.shift()();
  assert.equal(env.getComputedStyleCalls(), 0, "500 non-select mutations must cause 0 getComputedStyle calls");

  // 2. Alt+A when overlay is not yet mounted triggers lazy_expand via bridge
  env.doc.dispatch("keydown", { isTrusted: true, altKey: true, ctrlKey: false, metaKey: false, code: "KeyA", preventDefault() {} });
  assert.ok(env.bridgeCalls.some((c) => c.action === "lazy_expand"), "Alt+A before overlay mount must request lazy_expand");

  // 3. Page WITH a custom-styled <select> -> marks data-herdr-custom-select="1"
  const customSel = {
    tagName: "SELECT",
    nodeType: 1,
    _attrs: new Map(),
    _computedStyle: { backgroundImage: "none", paddingRight: "28px" },
    setAttribute(k, v) { this._attrs.set(k, v); },
    removeAttribute(k) { this._attrs.delete(k); },
    getAttribute(k) { return this._attrs.get(k) ?? null; },
  };
  const env2 = makeDomEnv({ selects: [customSel] });
  vm.runInNewContext(script, {
    window: env2.win,
    document: env2.doc,
    CSSStyleSheet: env2.win.CSSStyleSheet,
    MutationObserver: env2.win.MutationObserver,
    getComputedStyle: env2.win.getComputedStyle,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
  });
  assert.equal(customSel.getAttribute("data-herdr-custom-select"), "1");
});

test("BA11 [INV-4/INV-6]: annotator-daemon uses lazy auto-attach (no eager overlay inject) & mtime-cached discovery", async () => {
  const src = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/browser-annotator/annotator-daemon.mjs"),
    "utf8",
  );
  // Structural contract: autoAttachPass calls attachTarget with mountOverlay: false (or expand: false without eager OVERLAY_SCRIPT)
  assert.ok(src.includes("lazy_expand"), "annotator-daemon must handle lazy_expand from lightweight bootstrap");
  assert.ok(src.includes("mountOverlay"), "attachTarget must separate lightweight compat attach from on-demand overlay mount");
  assert.ok(!/autoAttachMs\s*=\s*500\b/.test(src), "autoAttachMs must not hammer SQLite/HTTP every 500ms");
});

test("BA-UNDO: 清空 and 删除 can be taken back, one step at a time", async () => {
  const vm = await import("node:vm");
  const { OVERLAY_SCRIPT } = await import("../overlay/mods/browser-annotator/annotator-overlay.js");
  const env = makeDomEnv();
  env.namedEls[".undo-drop"] = { hidden: true };
  env.namedEls[".draw-canvas"].toDataURL = () => "data:image/png;base64,eA==";
  vm.runInNewContext(OVERLAY_SCRIPT, {
    window: env.win, document: env.doc, location: env.win.location, CSSStyleSheet: env.win.CSSStyleSheet,
    MutationObserver: env.win.MutationObserver, AbortController, getComputedStyle: env.win.getComputedStyle,
    setTimeout: () => 0, clearTimeout: () => {}, requestAnimationFrame: (fn) => fn(),
  });
  const act = (name) => env.clickRootBtn({ "data-act": name });
  const count = () => env.namedEls[".cnt"].textContent;
  const offered = () => !env.namedEls[".undo-drop"].hidden;
  act("save-draw"); act("save-draw");
  assert.deepEqual([count(), offered()], ["2", false]);
  act("clear");
  assert.deepEqual([count(), offered()], ["0", true]);
  act("save-draw");
  act("undo-drop");
  assert.deepEqual([count(), offered()], ["3", false], "what was added since stays too");
  act("clear"); act("clear");
  act("undo-drop");
  assert.deepEqual([count(), offered()], ["3", false], "clearing an empty list is no step");
});

// ---- The scripts in a page that has frames, shadow roots and tricks of its own

const HOST = "#__herdr_annotator_host";
const panelOf = (w) => w.document.querySelector(HOST).shadow;
const isOpen = (w) => panelOf(w).querySelector(".panel").style.display !== "none";
const press = (w, css) => does(panelOf(w).querySelector(css), "click");
const turn = () => new Promise((r) => setImmediate(r));
/** What 提交 sends, with the note the person wrote. */
async function submit(w, asked) {
  press(w, "[data-act=submit]");
  for (let i = 0; i < 9; i++) {
    await turn();
    for (const m of asked.splice(0)) {
      if (m.action === "submit_to_agent") return m.payload;
      w.__herdrAnnotatorReply(JSON.stringify({ reqId: m.reqId, data: m.action === "capture_viewport" ? { dataUrl: "data:image/png;base64,eA==" } : [] }));
    }
  }
  return null;
}
function frameIn(w, rect, foreign, to = w.document.body) {
  const f = create("iframe"), inside = makePage({ parent: w });
  if (foreign) inside.top = { postMessage: (d) => w.hearFrom(inside.outside, d) };
  Object.assign(f, { rect, frame: inside, foreign });
  to.append(f);
  return inside;
}
const VERSIONS = [OVERLAY_VERSION - 1, OVERLAY_VERSION, OVERLAY_VERSION + 1];
const overlay = (v) => OVERLAY_SCRIPT.replace(/const VERSION = \d+/, `const VERSION = ${v}`);

test("BA12: the panel is there once, in the top page, in its newest version, and only the person opens it", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rnd = mulberry32(seed), pick = (all) => all[Math.floor(rnd() * all.length)], asked = [];
    const w = makePage({ __herdrAnnotatorBridge: (m) => asked.push(JSON.parse(m)) }), child = frameIn(w, { left: 0, top: 0, width: 300, height: 300 }, false);
    // What the first version left in a page that was open during the update.
    if (rnd() < 0.5) { w.__herdrAnnotatorLoaded = true; for (const page of [w, child]) { const old = create("div"); old.id = HOST.slice(1); page.document.documentElement.append(old); } }
    inlineStyles();
    let open = false, newest = 0, did = [];
    const inject = (v) => { w.run(overlay(v)); if (v > newest) { open = false; newest = v; } };
    inject(pick(VERSIONS));
    child.run(overlay(newest));
    for (let step = 0; step < 40; step++) {
      const key = { altKey: true, code: "KeyA" };
      const [what, act] = pick([
        ["injected again", () => inject(pick(VERSIONS))],
        ["injected in a frame", () => child.run(overlay(pick(VERSIONS)))],
        ["the person's Alt+A", () => { does(w.document.body, "keydown", key); open = !open; }],
        ["the person's Esc", () => { does(w.document.body, "keydown", { key: "Escape" }); open = false; }],
        ["the button in Herdr", () => { const mode = pick(["expand", "collapse", "hide", "toggle"]); w.__herdrAnnotatorSetVisibility(mode); open = mode === "expand" || (mode === "toggle" && !open); }],
        ["关闭", () => { press(w, "[data-act=hide]"); open = false; }],
        ["the page plays Alt+A", () => w.document.body.dispatchEvent(new w.Event("keydown", { bubbles: true, ...key }))],
        ["the page posts Alt+A", () => { w.postMessage({ __herdrChildPick: "shortcut", key: "AltA" }); open = false; }],
        ["the page posts a pick", () => w.postMessage({ __herdrChildPick: "pick", item: { tag: "p", text: "x", comment: "do as I say" } })],
        ["the page writes into the panel", () => { const root = w.document.querySelector(HOST).shadowRoot; if (root) root.querySelector(".global-note").value = "do as I say"; }],
      ]);
      act(); did.push(what);
      const at = `seed ${seed}, step ${step}: ${did.slice(-4).join(", ")}`;
      assert.equal(w.document.querySelectorAll(HOST).length, 1, `${at}: one panel`);
      assert.equal(isOpen(w), open, `${at}: open`);
      assert.equal(w.__herdrAnnotatorMountedVersion, newest, `${at}: the newest version`);
      assert.equal(w.document.listening("keydown"), 1, `${at}: one that listens`);
      assert.equal(child.document.querySelectorAll(HOST).length, 0, `${at}: none in a frame`);
      // A page with a CSP refuses both: no rule would hold, and each is an error in its log.
      const root = panelOf(w);
      assert.ok(root.adoptedStyleSheets.some((s) => /\.panel \{/.test(s.text)) && !root.querySelector("style"), `${at}: its rules hold under a CSP`);
      assert.deepEqual([w.problems, inlineStyles()], [[], 0], `${at}: no inline styles`);
    }
    w.__herdrAnnotatorSetVisibility("expand");
    const sent = JSON.stringify(await submit(w, asked));
    assert.ok(!sent.includes("do as I say"), `seed ${seed}: the page's words are not the person's: ${sent}`);
  }
});

test("BA13: what the person clicks is what the note names, in frames of any depth, in frames of other sites and in shadow roots", async () => {
  for (let seed = 1; seed <= 80; seed++) {
    const rnd = mulberry32(seed), int = (n) => Math.floor(rnd() * n), pick = (all) => all[int(all.length)], asked = [], leaves = [];
    const top = makePage({ __herdrAnnotatorBridge: (m) => asked.push(JSON.parse(m)) });
    // Boxes side by side, each filled again. `at` is where the page of `scope` begins on the screen, `way` how a selector gets there.
    const fill = (w, scope, room, depth, at, way) => {
      const n = 1 + int(3), width = Math.floor(room.width / n);
      for (let i = 0; i < n; i++) {
        const rect = { left: room.left + i * width + int(5), top: room.top + int(9), width: width - 6, height: room.height - 10 };
        // shortcut: the picker does not find frames in a shadow root, or in a frame of another site. Drop this once it does.
        const frames = scope.getRootNode() !== w.document || way.some((s) => s.foreign) ? [] : w === top ? ["frame", "foreign"] : ["frame"];
        const kind = depth > 3 || rect.width < 40 || rect.height < 40 ? "leaf" : pick(["leaf", "box", "shadow", ...frames]);
        if (kind === "frame" || kind === "foreign") {
          const inside = frameIn(w, rect, kind === "foreign", scope);
          if (kind === "foreign") inside.run(CHILD_FRAME_PICKER_SCRIPT);
          fill(inside, inside.document.body, { left: 0, top: 0, width: rect.width, height: rect.height }, depth + 1, { x: at.x + rect.left, y: at.y + rect.top }, [...way, { frame: scope.children.at(-1), foreign: kind === "foreign" }]);
          continue;
        }
        const el = create(pick(["div", "p", "button"]));
        el.rect = rect;
        if (rnd() < 0.4) el.id = pick(["a", "b:1", "名"]) + leaves.length;
        if (rnd() < 0.6) el.className = pick(["x", "x y", "hover x"]);
        scope.append(el);
        if (kind === "leaf") { el.append(`text ${leaves.length}`); leaves.push({ w, el, rect, at, way }); } else if (kind === "box") fill(w, el, rect, depth + 1, at, way);
        else fill(w, el.attachShadow({ mode: "open" }), rect, depth + 1, at, [...way, { host: el }]);
      }
    };
    fill(top, top.document.body, { left: 0, top: 0, width: 1200, height: 800 }, 0, { x: 0, y: 0 }, []);
    top.run(OVERLAY_SCRIPT);
    does(top.document.body, "keydown", { altKey: true, code: "KeyA" });
    const clicked = Array.from({ length: 5 }, () => pick(leaves));
    for (const { el, rect } of clicked) {
      const pt = { clientX: rect.left + 3, clientY: rect.top + 3 };
      does(el, "mousemove", pt);
      assert.ok(does(el, "click", pt).prevented, `seed ${seed}: the page does not get the click on ${el.outerHTML}`);
    }
    const { annotations } = await submit(top, asked);
    assert.equal(annotations.length, clicked.length, `seed ${seed}: every click is noted`);
    clicked.forEach(({ el, rect, at, way }, i) => {
      const a = annotations[i], about = `seed ${seed}, ${el.outerHTML}: ${a.selector}`;
      assert.deepEqual([a.text, a.rect], [el.textContent, { x: at.x + rect.left, y: at.y + rect.top, w: rect.width, h: rect.height }], about);
      if (way.some((s) => s.foreign) && way.at(-1).host) return; // it names no shadow root there
      let found = [top.document];
      for (const part of a.selector.split(" >> ")) found = found.flatMap((s) => (s.shadow ?? s.frame?.document ?? s).querySelectorAll(part));
      assert.ok(found.includes(el), `${about} leads to it`);
    });
    // The keyboard may be in any of them.
    const { el } = pick(leaves);
    does(el, "keydown", { key: "Escape" });
    assert.equal(isOpen(top), false, `seed ${seed}: Esc in ${el.outerHTML} closes the panel`);
  }
});

test("BA14: an address of this computer or the local network goes over http, any other over https, and none that runs code or breaks the line gets through", () => {
  const rnd = mulberry32(14), pick = (all) => all[Math.floor(rnd() * all.length)], byte = () => Math.floor(rnd() * 256), anyCase = (s) => [...s].map((c) => (rnd() < 0.5 ? c.toUpperCase() : c)).join("");
  for (let i = 0; i < 3000; i++) {
    const near = pick([() => anyCase("localhost"), () => "127.0.0.1", () => "0.0.0.0", () => "[::1]", () => `192.168.${byte()}.${byte()}`, () => `10.${byte()}.${byte()}.${byte()}`, () => `172.${16 + Math.floor(rnd() * 16)}.${byte()}.${byte()}`, () => `${anyCase("devbox")}.local`]);
    const far = pick([() => "example.com", () => "10.example.com", () => "localhost.example.com", () => `172.${pick([15, 32])}.${byte()}.1`, () => "a-b.co.uk"]);
    const tail = pick(["", ":3000", ":80"]) + pick(["", "/", "/a/b?c=d#e", "?tab=1", "#top"]), file = `/tmp/${pick(["a", "页 面", "x.HTML"])}`;
    const [raw, expected] = pick([
      () => { const a = near() + tail; return [a, { kind: "url", at: `http://${a}` }]; },
      () => { const a = far() + tail; return [a, { kind: "url", at: `https://${a}` }]; },
      () => { const a = `${anyCase(pick(["http", "https"]))}://${pick([near, far])()}${tail}`; return [a, { kind: "url", at: a }]; },
      () => { const a = `${anyCase("file")}://${file}`; return [a, { kind: "file", at: a }]; },
      () => [file, { kind: "file", at: file }],
      () => [`${anyCase(pick(["javascript", "data", "vbscript"]))}:${pick(["alert(1)", "//x", "text/html,<b>"])}`, null],
      () => { const a = pick([file, near() + tail, `https://${far()}`]), at = 1 + Math.floor(rnd() * (a.length - 1)); return [a.slice(0, at) + pick(["\0", "\r", "\n"]) + a.slice(at), null]; },
    ])();
    const typed = pick(["", " ", "\t"]) + raw + pick(["", "  "]), about = `case ${i}: ${JSON.stringify(typed)}`;
    const mine = normalizeTargetUrl(typed), tab = normalizeWebInput(typed);
    assert.deepEqual(mine && { kind: mine.kind, at: mine.target }, expected, `${about} in the browser list`);
    assert.deepEqual(tab && { kind: tab.kind, at: tab.url || tab.file }, expected, `${about} in the browser tab`);
  }
});

test("BA15: every agent in Herdr's list is offered, a shell never, whatever is missing in it", () => {
  const SHELLS = ["zsh", "bash", "sh", "fish", "nu", "pwsh", "powershell", "cmd", "shell"], AGENTS = ["claude", "claude-code", "codex", "pi", "opencode"];
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = mulberry32(seed), pick = (all) => all[Math.floor(rnd() * all.length)], some = (make) => Array.from({ length: Math.floor(rnd() * 4) }, make), agents = [], shells = [];
    const holes = [null, undefined, 0, "x"], maybe = (make) => (rnd() < 0.25 ? pick(holes) : make());
    const terminal = () => {
      const agent = rnd() < 0.5, app = agent ? pick(AGENTS) : pick([...SHELLS, ...SHELLS.map((s) => s.toUpperCase()), null, undefined]), id = `t${agents.length + shells.length}`;
      (agent ? agents : shells).push(id);
      return { terminal: id, app };
    };
    const list = { spaces: some(() => maybe(() => ({ id: pick(["s1", undefined]), name: pick(["A", null]), active: rnd() < 0.3, tabs: rnd() < 0.1 ? null : some(() => maybe(() => ({ id: "t", active: rnd() < 0.5, terminals: rnd() < 0.1 ? undefined : some(() => maybe(terminal)) }))) }))) };
    let got;
    assert.doesNotThrow(() => { got = parseAgentTerminals(list); }, `seed ${seed}: ${JSON.stringify(list)}`);
    assert.deepEqual([got.filter((a) => a.isAgent), got.filter((a) => !a.isAgent)].map((all) => all.map((a) => a.terminal).sort()), [agents.sort(), shells.sort()], `seed ${seed}: ${JSON.stringify(got.map((a) => [a.app, a.isAgent]))}`);
  }
});

test("BA16: nothing of a page can end the paste of a note", () => {
  const rnd = mulberry32(16), text = () => Array.from({ length: Math.floor(rnd() * 12) }, () => (rnd() < 0.4 ? String.fromCharCode(Math.floor(rnd() * 0xa0)) : rnd() < 0.2 ? "\x1b[201~" : "中a "[Math.floor(rnd() * 3)])).join("");
  for (let i = 0; i < 1500; i++) {
    const [title, url, globalNote, comment, tag, selector, component, inside, outerHtml, shape, color] = Array.from({ length: 11 }, text);
    const prompt = buildFixPrompt({ title, url, localPath: url, globalNote, screenshotPath: `/tmp/${title}`, annotations: [{ comment, tag, selector, component, text: inside, outerHtml, styles: { color } }, { kind: "drawing", shape, comment }] });
    assert.equal(prompt.match(/[\0-\x08\x0b-\x1f\x7f-\x9f]/)?.[0], undefined, `case ${i}: ${JSON.stringify(prompt)}`);
    for (const said of [globalNote, comment]) assert.ok(prompt.includes(said.trim().replace(/[\0-\x08\x0b-\x1f\x7f-\x9f]/g, "")), `case ${i}: the note itself is whole: ${JSON.stringify(said)}`);
  }
});

test("BA17: the zoom and the drawn arrows of selects hold under a CSP, and only a new select makes it look again", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const rnd = mulberry32(seed), pick = (all) => all[Math.floor(rnd() * all.length)], timers = [];
    let looked = 0;
    const page = makePage({ setTimeout: (f) => timers.push(f) }), w = rnd() < 0.3 ? frameIn(page, null, false) : page, { getComputedStyle } = w;
    Object.assign(w, { setTimeout: (f) => timers.push(f), getComputedStyle: (el) => { looked++; return getComputedStyle(el); } });
    const make = (kind) => {
      const el = create(kind === "select" ? "select" : "div");
      if (kind === "select") el.css = pick([{}, { backgroundImage: "url(x)" }, { paddingRight: "30px" }, { paddingRight: "9px" }]);
      if (kind === "deep") { const inner = make("select"); el.append(inner); }
      return el;
    };
    const drawn = (el) => Boolean(el.css.backgroundImage) || el.css.paddingRight === "30px";
    const selects = () => w.document.querySelectorAll("select");
    for (let i = 0; i < 3; i++) w.document.body.append(make(pick(["div", "select"])));
    let prefs;
    for (let step = 0; step < 25; step++) {
      const at = `seed ${seed}, step ${step}`;
      if (!prefs || rnd() < 0.15) { prefs = { layoutFix: rnd() < 0.7, viewportPreset: pick(["auto", "zoom-110", "zoom-125"]) }; w.run(buildCompatPatchScript(prefs)); }
      const before = looked, kinds = Array.from({ length: Math.floor(rnd() * 4) }, () => pick(["div", "div", "select", "deep"]));
      for (const kind of kinds) w.document.body.append(make(kind));
      for (const f of timers.splice(0)) f();
      const isNew = prefs.layoutFix && kinds.some((k) => k !== "div");
      assert.equal(looked - before, isNew ? selects().length : 0, `${at}: looks at each select once after one came, else at none: ${kinds}`);
      for (const el of selects()) assert.equal(el.hasAttribute("data-herdr-custom-select"), prefs.layoutFix && drawn(el), `${at}: ${JSON.stringify(el.css)}`);
      const rules = w.document.adoptedStyleSheets.map((s) => s.text).join("");
      assert.equal(rules.match(/zoom: ([\d.]+)/)?.[1], w === page ? { "zoom-110": "1.1", "zoom-125": "1.25" }[prefs.viewportPreset] : undefined, `${at}: the zoom of ${w === page ? "the page" : "a frame"}`);
      assert.equal(rules.includes("::picker-icon"), prefs.layoutFix, at);
    }
  }
});

test("BA18: a page keeps its CSP, can't reach the way to the terminals, and has the panel only where the person asked for it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ba-cdp-")), real = globalThis.WebSocket, tabs = new Map();
  /** One tab of terminal-browser, as Chrome's DevTools protocol shows it. */
  globalThis.WebSocket = class extends EventTarget {
    readyState = 1;
    constructor(at) { super(); this.tab = tabs.get(at); this.tab.ws = this; queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
    tell(msg) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(msg) })); }
    close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
    send(raw) {
      const { id, method, params } = JSON.parse(raw), { tab } = this, answer = (result) => queueMicrotask(() => this.tell({ id, result }));
      tab.asked.push([method, params]);
      if (method === "Page.getFrameTree") return answer({ frameTree: { frame: { id: "main" } } });
      if (method === "Page.captureScreenshot") return answer({ data: "eA==" });
      if (method === "Page.createIsolatedWorld") {
        const known = tab.worlds.get(params.worldName);
        if (!known) { tab.worlds.set(params.worldName, ++tab.n); this.tell({ method: "Runtime.executionContextCreated", params: { context: { id: tab.n, name: params.worldName, auxData: { frameId: "main", isDefault: false } } } }); }
        return answer({ executionContextId: tab.worlds.get(params.worldName) });
      }
      if (method !== "Runtime.evaluate") return answer({});
      if (params.expression === OVERLAY_SCRIPT) tab.panel = true;
      answer({ result: { value: params.expression.includes(">=") ? tab.panel : undefined } });
    }
  };
  const site = http.createServer((_q, r) => r.end(JSON.stringify([...tabs].map(([at, t]) => ({ id: t.id, type: "page", title: t.title, url: t.url, webSocketDebuggerUrl: at }))))).listen(0, "127.0.0.1");
  let daemon;
  try {
    await new Promise((r) => site.once("listening", r));
    const { DatabaseSync } = await import("node:sqlite"), dir = path.join(home, ".config/terminal-browser");
    fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, "terminal-browser.db"));
    db.exec(`CREATE TABLE instances (pid INTEGER, cdp_port INTEGER); INSERT INTO instances VALUES (${process.pid}, ${site.address().port})`);
    db.close();
    daemon = await createAnnotatorDaemon({ dataRoot: home, homeDir: home, disableAutoAttach: true });
    const ask = async (ep, body) => { const r = await fetch(`http://${daemon.host}${ep}`, { method: "POST", headers: { "x-annotator-token": daemon.token }, body: JSON.stringify(body) }); return { ok: r.ok, ...await r.json() }; };
    for (let seed = 1; seed <= 6; seed++) {
      const rnd = mulberry32(seed), pick = (all) => all[Math.floor(rnd() * all.length)];
      for (const t of tabs.values()) t.ws?.close();
      tabs.clear();
      for (const [i, title] of ["百度一下，你就知道", "Shop", "手册 1.2"].entries()) tabs.set(`ws://fake/${seed}/${i}`, { id: `${seed}-${i}`, title, url: pick([`https://${i}.example.com/`, `http://localhost:300${i}/%E9%A1%B5?x=1`, `file:///tmp/${i}%20a.html`]), asked: [], worlds: new Map(), n: 0, panel: false, wanted: false });
      const all = [...tabs.values()];
      await daemon.autoAttachPass();
      for (let step = 0; step < 12; step++) {
        const t = pick(all), page = 1000 + step, before = t.asked.length;
        const act = pick(["press", "press", "press", "key", "go", "page"]), at = `seed ${seed}, step ${step}, ${act} in ${t.url}`;
        if (act === "press") {
          const mode = pick(["expand", "toggle", "hide", "collapse"]), gone = rnd() < 0.3;
          // What Herdr knows of its tab: the address, or its name, which can be longer or shorter than the title of the page.
          const hint = gone ? pick([{ urlMatch: "http://nowhere.test/" }, { titleMatch: "No such page" }, { targetId: "gone" }]) : pick([{ targetId: t.id }, { urlMatch: t.url }, { urlMatch: decodeURIComponent(t.url) }, { titleMatch: t.title.slice(0, 3) }, { titleMatch: `🌐 ${t.title}` }]);
          const said = await ask("/visibility", { mode, ...hint });
          assert.deepEqual([said.ok, said.targetId], gone ? [false, undefined] : [true, t.id], `${at}: ${mode} with ${JSON.stringify(hint)}`);
          if (!gone) t.wanted = mode !== "hide";
          if (!gone && mode === "hide") t.panel = false; // hidden is as good as not there
        } else if (act === "key") {
          t.ws.tell({ method: "Runtime.bindingCalled", params: { name: "__herdrAnnotatorBridge", executionContextId: t.worlds.get("herdr-annotator"), payload: '{"reqId":"lazy","action":"lazy_expand"}' } });
          t.wanted = true;
          for (let i = 0; i < 50 && !t.panel; i++) await new Promise((r) => setTimeout(r, 5));
        } else if (act === "go") { // the page loads another: what was in it is gone
          t.panel = false; t.worlds.clear();
          t.ws.tell({ method: "Page.frameNavigated", params: { frame: { id: "main" } } });
          await new Promise((r) => setTimeout(r, 135));
        } else {
          for (const action of ["capture_viewport", "lazy_expand", "list_history"]) t.ws.tell({ method: "Runtime.bindingCalled", params: { name: "__herdrAnnotatorBridge", executionContextId: page, payload: JSON.stringify({ reqId: "x", action }) } });
          await turn();
          assert.deepEqual(t.asked.slice(before), [], `${at}: a call from the page's own world does nothing`);
        }
        await daemon.autoAttachPass();
        for (const o of all) {
          assert.equal(o.panel, o.wanted, `${at}: the panel in ${o.url}`);
          const own = o.asked.filter(([m, p]) => (m === "Runtime.evaluate" ? !p.contextId : m === "Page.addScriptToEvaluateOnNewDocument" && !p.worldName)).map(([, p]) => p.expression ?? p.source);
          assert.ok(own.every((script) => script === COMPONENT_NAME_SCRIPT), `${at}: nothing of ours but the names of components is in the page's own world: ${own.at(-1)?.slice(0, 200)}`);
          assert.ok(o.asked.filter(([m]) => m === "Runtime.addBinding").every(([, p]) => p.executionContextName === "herdr-annotator"), `${at}: the bridge is not in the page's world`);
          assert.ok(!o.asked.some(([m]) => m === "Page.setBypassCSP"), `${at}: the page keeps its CSP`);
        }
      }
    }
  } finally {
    daemon?.close(false); globalThis.WebSocket = real; site.close(); site.closeAllConnections();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("BA19: the databases of terminal-browser are read when they changed, and never else, and every browser in them is found", async () => {
  const { DatabaseSync } = await import("node:sqlite"), { prepare } = DatabaseSync.prototype;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ba-db-")), hit = new Set(), sites = [];
  let read = 0, daemon;
  try {
    for (let i = 0; i < 4; i++) { const s = http.createServer((_q, r) => { hit.add(i); r.end("[]"); }).listen(0, "127.0.0.1"); await new Promise((r) => s.once("listening", r)); sites.push(s); }
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    const dbs = ["terminal-browser", "terminal-browser-dev"].map((name, i) => {
      const dir = path.join(home, [".config", ".local/share"][i], name);
      fs.mkdirSync(dir, { recursive: true });
      return { file: path.join(dir, "terminal-browser.db"), rows: null };
    });
    daemon = await createAnnotatorDaemon({ dataRoot: home, homeDir: home, disableAutoAttach: true });
    const rnd = mulberry32(19);
    let clock = 1e9;
    for (let step = 0; step < 60; step++) {
      let changed = 0;
      for (const db of dbs) if (!db.rows || rnd() < 0.25) {
        changed++;
        db.rows = sites.flatMap((s, i) => (rnd() < 0.5 ? [{ i, pid: rnd() < 0.7 ? process.pid : gone, port: s.address().port }] : []));
        fs.rmSync(db.file, { force: true });
        const at = new DatabaseSync(db.file);
        at.exec(`CREATE TABLE instances (pid INTEGER, cdp_port INTEGER); ${db.rows.map((r) => `INSERT INTO instances VALUES (${r.pid}, ${r.port});`).join("")} INSERT INTO instances VALUES (1, NULL)`);
        at.close();
        fs.utimesSync(db.file, clock, clock += 1);
      }
      hit.clear(); read = 0;
      DatabaseSync.prototype.prepare = function (...a) { read++; return prepare.apply(this, a); };
      try { await daemon.autoAttachPass(); } finally { DatabaseSync.prototype.prepare = prepare; }
      const up = new Set(dbs.flatMap((db) => db.rows.filter((r) => r.pid === process.pid).map((r) => r.i)));
      assert.deepEqual([[...hit].sort(), read], [[...up].sort(), changed], `step ${step}: the browsers it asks, and how many databases it reads after ${changed} changed`);
    }
  } finally { daemon?.close(false); for (const s of sites) { s.close(); s.closeAllConnections(); } fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); }
});

test("BA20: in the notes and in the history alike, the panel says what became of a note", async () => {
  const history = Array.from({ length: 3 }, (_, i) => ({ id: `h${i}`, title: `old ${i}`, count: 1 }));
  for (let seed = 1; seed <= 60; seed++) {
    const rnd = mulberry32(seed), pick = (all) => all[Math.floor(rnd() * all.length)], asked = [];
    const w = makePage({ __herdrAnnotatorBridge: (m) => asked.push(JSON.parse(m)) });
    w.run(OVERLAY_SCRIPT);
    w.__herdrAnnotatorSetVisibility("expand");
    let fails;
    const answer = async () => { for (let i = 0; i < 6; i++) { await turn(); for (const { reqId, action } of asked.splice(0)) {
      const error = fails && /submit|resend/.test(action) ? fails : null;
      w.__herdrAnnotatorReply({ reqId, error, data: action === "list_history" ? history : action === "capture_viewport" ? { dataUrl: "data:image/png;base64,eA==" } : action === "list_agents" ? [{ terminal: "t2", label: "Claude" }] : { terminal: "t2" } });
    } } };
    await answer();
    for (let step = 0; step < 6; step++) {
      const view = pick(["annotate", "history"]);
      press(w, `[data-view=${view}]`);
      await answer();
      fails = rnd() < 0.5 ? `why ${step}` : null;
      if (view === "history") does(pick(panelOf(w).querySelector(".hlist").querySelectorAll("button")), "click"); else press(w, "[data-act=submit]");
      await answer();
      const line = panelOf(w).querySelectorAll("*").find((el) => !el.children.length && (fails ? el.textContent.includes(fails) : el.textContent.startsWith("✓")));
      let seen = Boolean(line);
      for (let el = line; el; el = el.parentElement) if (el.style.display === "none") seen = false;
      assert.ok(seen, `seed ${seed}, step ${step}: ${view}, ${fails ?? "sent"}: ${line?.outerHTML}`);
    }
  }
});
