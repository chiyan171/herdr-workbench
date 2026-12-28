import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OPEN_OVERLAYS_KEY,
  enterOverlay,
  leaveOverlay,
  withOverlayClosed,
  withOverlayOpen,
} from "../overlay/mods/web-viewer/overlay-guard.js";
import { activeOverlayIds, hasActiveOverlay, modsBeside } from "../overlay/mods/web-viewer/web-panel-guard.js";
import { placeOverlay } from "../overlay/mods/git-panel/overlay-place.js";
import { shouldCaptureOverlayBackdrop as shouldCaptureWv, shouldShowLiveWebView } from "../overlay/mods/web-viewer/core.js";
import { shouldCaptureOverlayBackdrop as shouldCaptureFe, shouldShowEmbeddedWebView } from "../overlay/mods/file-editor/workspace-core.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeRng(seed = 0x504f5055) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >> 17; x >>>= 0;
    x ^= x << 5; x >>>= 0;
    return (x >>> 0) / 0x100000000;
  };
}

function makeSharedStore(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    shared: (k) => (store.has(k) ? store.get(k) : null),
    setShared: (k, v) => {
      if (v === null || v === undefined) store.delete(k);
      else store.set(k, v);
    },
    dump: () => Object.fromEntries(store.entries()),
  };
}

test("OG1: overlay-to-overlay handoff (+ menu -> Open URL dialog) stays hidden with zero boolean race", () => {
  const s = makeSharedStore();
  // User clicks + (workbench-new-menu opens)
  enterOverlay("ov-new-menu", s.shared, s.setShared);
  assert.equal(hasActiveOverlay(s.shared(OPEN_OVERLAYS_KEY)), true);
  assert.equal(shouldShowLiveWebView({ isActiveSpace: true, isActiveTab: true, windowVisible: true, hasBlockingOverlay: hasActiveOverlay(s.shared(OPEN_OVERLAYS_KEY)), hasValidRect: true }), false);
  assert.equal(shouldShowEmbeddedWebView({ isHostTabActive: true, hasActiveHtmlDoc: true, appVisible: true, modalOpen: false, hasOverlay: hasActiveOverlay(s.shared(OPEN_OVERLAYS_KEY)), hasValidRect: true }), false);

  // User clicks "打开网页 / URL…": dialog opens BEFORE popup unmount finishes
  enterOverlay("ov-open-url", s.shared, s.setShared);
  leaveOverlay("ov-new-menu", s.shared, s.setShared);
  assert.deepEqual(activeOverlayIds(s.shared(OPEN_OVERLAYS_KEY)), ["ov-open-url"]);
  assert.equal(hasActiveOverlay(s.shared(OPEN_OVERLAYS_KEY)), true);

  // Dialog closes -> native WebView may show again immediately
  leaveOverlay("ov-open-url", s.shared, s.setShared);
  assert.equal(s.shared(OPEN_OVERLAYS_KEY), null);
  assert.equal(hasActiveOverlay(s.shared(OPEN_OVERLAYS_KEY)), false);
  assert.equal(shouldShowEmbeddedWebView({ isHostTabActive: true, hasActiveHtmlDoc: true, appVisible: true, modalOpen: false, hasOverlay: false, hasValidRect: true }), true);
});

test("OG2: 400-step randomized multi-overlay sequence matches exact active Set and clears to null", () => {
  const rng = makeRng(20261224);
  const pool = ["ov-1", "ov-2", "ov-3", "ov-4", "ov-5", "ov-6"];
  const truth = new Set();
  const s = makeSharedStore();

  for (let i = 0; i < 400; i++) {
    const id = pool[Math.floor(rng() * pool.length)];
    if (rng() < 0.5) {
      enterOverlay(id, s.shared, s.setShared);
      truth.add(id);
    } else {
      leaveOverlay(id, s.shared, s.setShared);
      truth.delete(id);
    }
    const got = new Set(activeOverlayIds(s.shared(OPEN_OVERLAYS_KEY)));
    assert.deepEqual(got, truth, `step ${i}: active overlay set mismatch`);
    assert.equal(hasActiveOverlay(s.shared(OPEN_OVERLAYS_KEY)), truth.size > 0);
    if (truth.size === 0) assert.equal(s.shared(OPEN_OVERLAYS_KEY), null);
  }

  for (const id of [...truth]) leaveOverlay(id, s.shared, s.setShared);
  assert.equal(s.shared(OPEN_OVERLAYS_KEY), null);
});

test("OG3: guards malformed persisted values", () => {
  for (const bad of [null, undefined, false, true, 0, 123, "ov-1", []]) {
    assert.deepEqual(activeOverlayIds(bad), []);
    assert.equal(hasActiveOverlay(bad), false);
    assert.equal(withOverlayClosed(bad, "ov-1"), null);
    const opened = withOverlayOpen(bad, "ov-1", 42);
    assert.deepEqual(opened, { "ov-1": 42 });
  }
  assert.equal(withOverlayOpen(null, "", 42), null);
  assert.equal(withOverlayClosed({ "ov-1": 1 }, "missing") !== null, true);
  assert.equal(withOverlayClosed({ "ov-1": 1 }, "ov-1"), null);
});

test("OG4: hosts read OPEN_OVERLAYS_KEY and delegated popup/dialog owners register+release without leaking", () => {
  const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");

  const wvMain = read("overlay/mods/web-viewer/main.js");
  assert.match(wvMain, /resolveOverlayPlan\(shared\(OPEN_OVERLAYS_KEY\),/);
  assert.match(wvMain, /_lastOverlaySig !== overlaySig/);

  const feMain = read("overlay/mods/file-editor/main.js");
  assert.doesNotMatch(feMain, /hasOverlay:\s*false\b/);
  assert.match(feMain, /resolveOverlayPlan\(shared\(OPEN_OVERLAYS_KEY\),/);
  assert.match(feMain, /enterOverlay\(this\.overlay,\s*shared,\s*setShared\)/);
  assert.match(feMain, /leaveOverlay\(this\.overlay,\s*shared,\s*setShared\)/);

  const guarded = [
    "overlay/mods/workbench-new-menu/main.js",
    "overlay/mods/browser-annotator/main.js",
    "overlay/mods/powertools-settings/main.js",
    "overlay/mods/menu-names/main.js",
    "overlay/mods/side-names/menus.js",
    "overlay/mods/back-and-forward/main.js",
    "overlay/mods/mark-agents-unread/menu.js",
    "overlay/mods/mark-agents-unread/main.js",
    "overlay/mods/spaces-sidebar/confirm.js",
    "overlay/mods/spaces-sidebar/menu.js",
    "overlay/mods/spaces-sidebar/naming.js",
    "overlay/mods/spaces-sidebar/target.js",
  ];
  for (const rel of guarded) {
    const src = read(rel);
    assert.match(src, /enterOverlay\(/, `${rel} must call enterOverlay`);
    assert.match(src, /leaveOverlay\(/, `${rel} must call leaveOverlay`);
  }

  // Delegating View wrappers must forward close() to child popup/dialog instances.
  assert.match(read("overlay/mods/spaces-sidebar/main.js"), /this\.other\?\.close\?\.\(\)/);
  assert.match(read("overlay/mods/mark-agents-unread/main.js"), /this\.other\?\.close\?\.\(\)/);
  assert.match(read("overlay/mods/side-names/main.js"), /this\.menu\?\.close\?\.\(\)/);
});

test("OG5: shouldCaptureOverlayBackdrop keeps live webpage visible behind popups without re-capturing or leaking", () => {
  const rng = makeRng(0xbad12345);
  for (let i = 0; i < 300; i++) {
    const f = {
      isActive: rng() < 0.7,
      windowVisible: rng() < 0.85,
      hiddenByOverlay: rng() < 0.5,
      hasValidRect: rng() < 0.85,
      panelOpened: rng() < 0.8,
      alreadyHasBackdrop: rng() < 0.3,
      disposed: rng() < 0.15,
    };
    const expected = !f.disposed && f.isActive && f.windowVisible && f.hiddenByOverlay && f.hasValidRect && f.panelOpened && !f.alreadyHasBackdrop;
    assert.equal(shouldCaptureWv(f), expected, `web-viewer step ${i} mismatch`);
    assert.equal(shouldCaptureFe(f), expected, `file-editor step ${i} mismatch`);
  }

  const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
  const swift = read("overlay/mods/web-viewer/native/herdr-webview.swift");
  assert.match(swift, /case "\/backdrop":/);
  assert.match(swift, /purgeOrphanedBackdrops\(\)/);
  assert.match(swift, /sanitizeBackdropId\(/);
  assert.match(swift, /\.jpeg, properties: \[\.compressionFactor: 0\.82\]/);
  assert.match(swift, /\.png, properties: \[:\]/);
  assert.match(swift, /panel\.animationBehavior = \.none/);
  assert.match(swift, /private func applyCutouts\(\)/);
  assert.match(read("overlay/mods/file-editor/main.js"), /computeAlignedBackdropBox\(/);
  assert.match(read("overlay/mods/file-editor/main.js"), /d\.wvBackdropRect/);
  assert.match(read("overlay/mods/web-viewer/main.js"), /computeAlignedBackdropBox\(/);
  assert.match(read("overlay/mods/web-viewer/main.js"), /this\.backdropRect/);
  assert.match(swift, /private func isOurs\(_ pid: Int32\) -> Bool\?/);
  assert.match(swift, /guard let mine = isOurs\(pid\) else/);
  assert.match(swift, /isOurs\(front\.processIdentifier\) == true/);
  // Regression guard: never call cx.notify() synchronously before the first await inside render-triggered sync spawns.
  assert.doesNotMatch(read("overlay/mods/file-editor/main.js"), /else if \(!job\.keepBackdrop\)[\s\S]{0,360}cx\.notify\(\);\s*\n\s*\}/);
  assert.doesNotMatch(read("overlay/mods/web-viewer/main.js"), /else if \(!job\.keepBackdrop && this\.backdropRel\)[\s\S]{0,220}cx\.notify\(\);/);
});

test("OG6: a window of ours beside the page leaves it there, over it or in an unknown place it does not", () => {
  const s = makeSharedStore(), stage = { x: 600, y: 100, w: 400, h: 500 }, raw = () => s.shared(OPEN_OVERLAYS_KEY), put = (x, width = 300) => placeOverlay("o1", "git-panel", { x, y: 120, width, height: 200 }, s.shared, s.setShared);
  enterOverlay("o1", s.shared, s.setShared);
  assert.deepEqual([hasActiveOverlay(raw(), stage), modsBeside(raw(), stage)], [true, []], "nobody knows yet where it is");
  put(200);
  assert.deepEqual([hasActiveOverlay(raw(), stage), hasActiveOverlay(raw()), modsBeside(raw(), stage)], [false, true, ["git-panel"]]);
  const before = raw();
  put(200.2);
  assert.equal(raw(), before, "a pointer that moves over it writes nothing");
  put(300);
  assert.equal(hasActiveOverlay(raw(), stage), false, "side by side");
  put(301);
  assert.deepEqual([hasActiveOverlay(raw(), stage), modsBeside(raw(), stage)], [true, []]);
  put(200);
  enterOverlay("o2", s.shared, s.setShared);
  assert.equal(hasActiveOverlay(raw(), stage), true, "a menu too");
  leaveOverlay("o2", s.shared, s.setShared);
  leaveOverlay("o1", s.shared, s.setShared);
  assert.equal(raw(), null);
});
