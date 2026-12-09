import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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
import { createAnnotatorDaemon } from "../overlay/mods/browser-annotator/annotator-daemon.mjs";
import { extractWebMatchHint, isWebTab } from "../overlay/mods/tabs-names/tab-tools.js";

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
