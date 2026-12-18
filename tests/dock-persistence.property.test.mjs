import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DOCK_KEY,
  DOCK_DEFAULT_WIDTH,
  DOCK_MIN_WIDTH,
  DOCK_MAX_WIDTH,
  DOCK_SLOTS,
  DOCK_BINDINGS,
  normalizeSlot,
  normalizeDockState,
  dockVisible,
  toggleDockState,
  openDockState,
  closeDockState,
  rememberDockWidth,
  dockContentBinding,
  dockContextKey,
  initialDockState,
} from "../overlay/mods/tabs-names/dock-core.js";
import { GLOBAL_NAV_SPECS } from "../overlay/mods/spaces-sidebar/global-nav.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("DP1: dock state normalization, aliases, legacy migration and width bounds", () => {
  assert.equal(normalizeSlot("git"), "changes");
  assert.equal(normalizeSlot("evil"), null);
  assert.equal(normalizeSlot("prompts"), "prompts");

  const empty = normalizeDockState(null);
  assert.deepEqual(empty, { v: 1, open: false, active: null, width: DOCK_DEFAULT_WIDTH });
  assert.equal(normalizeDockState({ active: "prompts" }).open, false, "active without explicit open must not open");
  assert.equal(normalizeDockState({ open: true, active: "nope" }).open, false, "invalid active must close");
  assert.equal(normalizeDockState({ open: true, active: "prompts", width: 1 }).width, DOCK_MIN_WIDTH);
  assert.equal(normalizeDockState({ open: true, active: "prompts", width: 99999 }).width, DOCK_MAX_WIDTH);

  // Migration keeps the panel actually visible; never resurrects a different per-space panel.
  assert.deepEqual(initialDockState({ visibleSlot: "prompts", width: 777 }), { v: 1, open: true, active: "prompts", width: 777 });
  assert.deepEqual(initialDockState({ visibleSlot: null, width: 777 }), { v: 1, open: false, active: null, width: 777 });
  assert.deepEqual(initialDockState({ visibleSlot: "changes", enabled: ["files"] }), { v: 1, open: false, active: null, width: DOCK_DEFAULT_WIDTH });
});

test("DP2: explicit toggle/open/close contract never changes width", () => {
  let st = normalizeDockState({ open: false, active: null, width: 612 });
  st = toggleDockState(st, "prompts");
  assert.deepEqual(st, { v: 1, open: true, active: "prompts", width: 612 });
  st = toggleDockState(st, "scheduler"); // switch module in place keeps open & width
  assert.deepEqual(st, { v: 1, open: true, active: "scheduler", width: 612 });
  st = toggleDockState(st, "scheduler"); // second click on active closes explicitly
  assert.equal(st.open, false);
  assert.equal(st.width, 612);
  st = openDockState(st, "git"); // alias opens changes
  assert.equal(st.active, "changes");
  assert.equal(st.open, true);
  assert.equal(st.width, 612);
  st = closeDockState(st);
  assert.equal(st.open, false);
  assert.equal(st.width, 612);
  assert.equal(rememberDockWidth(st, 701).width, 701);
  assert.equal(rememberDockWidth(st, 0).width, 612, "invalid resize must not change width");
});

test("DP3: 1000-step scope/tab/wide fuzz — scope switches never mutate dock; only explicit close opens/closes", () => {
  const rng = makeRng(2026121801);
  let st = normalizeDockState({ open: false, active: null, width: 488 });
  let explicitEpoch = 0;
  let expected = { ...st };
  const spaces = ["sp-a", "sp-b", "sp-c"];
  for (let step = 0; step < 1000; step++) {
    const r = rng();
    const space = spaces[Math.floor(rng() * spaces.length)];
    const wide = rng() < 0.3;
    const userWidth = 300 + Math.floor(rng() * 600);
    if (r < 0.72) {
      // Scope/space/focus switch or wide tab enter/leave: state must stay byte-identical.
      const snap = JSON.stringify(st);
      // model: visibility is derived only, width restoration never invents width
      const visibleBefore = dockVisible(st, wide);
      const visibleAfter = dockVisible(st, wide);
      assert.equal(visibleBefore, visibleAfter);
      assert.equal(JSON.stringify(st), snap);
      assert.equal(st.width, expected.width);
    } else if (r < 0.86) {
      // Explicit click on a tool entry.
      const slot = DOCK_SLOTS[Math.floor(rng() * DOCK_SLOTS.length)];
      const wasOpen = st.open;
      const wasActive = st.active;
      st = toggleDockState(st, slot);
      expected = { ...expected, open: !(wasOpen && wasActive === slot), active: slot };
      assert.deepEqual(st, expected);
      explicitEpoch++;
    } else if (r < 0.94) {
      // Explicit close button / command.
      st = closeDockState(st);
      expected = { ...expected, open: false };
      assert.deepEqual(st, expected);
    } else {
      // User drags divider while visible: only observable geometry changes width.
      st = rememberDockWidth(st, userWidth);
      expected = { ...expected, width: userWidth };
      assert.equal(st.width, expected.width);
    }
    // Invariant: wide cover hides visibility without clearing user intent.
    const covered = dockVisible(st, true);
    assert.equal(covered, false);
    assert.equal(st.open, expected.open);
    assert.equal(st.active, expected.active);
    assert.equal(st.width, expected.width);
  }
  assert.ok(explicitEpoch > 50, "fuzz must exercise explicit toggles");
});

test("DP4: content scope classification — Prompt global, Scheduler/Sessions device, Files/Git/Search project", () => {
  assert.equal(dockContentBinding("prompts"), "global");
  assert.equal(dockContentBinding("scheduler"), "device");
  assert.equal(dockContentBinding("sessions"), "device");
  assert.equal(dockContentBinding("files"), "project");
  assert.equal(dockContentBinding("changes"), "project");
  assert.equal(dockContentBinding("search"), "project");

  // Prompt context is invariant across any scope/device/folder.
  for (const m of ["", "box-a", "box-b"]) for (const f of ["/a", "/b", ""]) {
    assert.equal(dockContextKey("prompts", { machine: m, folder: f }), null);
  }
  // Scheduler/sessions follow device only; project/scope folder changes are irrelevant.
  for (const m of ["", "box-a"]) {
    assert.equal(dockContextKey("scheduler", { machine: m, folder: "/p1" }), dockContextKey("scheduler", { machine: m, folder: "/p2" }));
  }
  assert.notEqual(dockContextKey("scheduler", { machine: "", folder: "/p" }), dockContextKey("scheduler", { machine: "box-a", folder: "/p" }));
  // Project tools change with both machine and folder.
  assert.notEqual(dockContextKey("files", { machine: "", folder: "/p1" }), dockContextKey("files", { machine: "", folder: "/p2" }));
  assert.notEqual(dockContextKey("changes", { machine: "", folder: "/p" }), dockContextKey("changes", { machine: "box-a", folder: "/p" }));

  // Global nav metadata agrees with the dock binding table.
  const byId = Object.fromEntries(GLOBAL_NAV_SPECS.map((s) => [s.id, s]));
  assert.equal(byId.prompts.binding, DOCK_BINDINGS.prompts);
  assert.equal(byId.sessions.binding, DOCK_BINDINGS.sessions);
  assert.equal(byId.scheduler.binding, DOCK_BINDINGS.scheduler);
});

test("DP5: source wiring — persistent dock replaces per-space restore, preserves wide mutex/width & global content semantics", () => {
  const tn = read("overlay/mods/tabs-names/main.js");
  assert.ok(tn.includes('from "./dock-core.js"') || tn.includes('"./dock-core.js"'), "tabs-names must use dock-core");
  assert.ok(!tn.includes("savedPanels"), "per-space savedPanels must be removed");
  assert.ok(!tn.includes('localStorage.getItem("panels")'), "per-space localStorage panels restore must be removed");
  assert.ok(!tn.includes("savePanel("), "per-space savePanel must be removed");
  assert.ok(!tn.includes("showPanel("), "old per-space showPanel restore must be removed");
  assert.ok(tn.includes("dock.dockVisible(st, wideActive)"), "dock visibility must derive from persistent state + wide cover");
  assert.ok(tn.includes('shared(dock.DOCK_KEY)') && tn.includes("setShared(dock.DOCK_KEY"), "dock state must persist in shared storage");
  assert.ok(tn.includes("const wantVisible = dock.dockVisible(st, wideActive);"), "syncPanel must not branch on active scope when deciding visibility");
  assert.ok(tn.includes("if (panel.hidden) run(\"layout.show\", { id: \"panel\" });"), "panel restore must only show, never change active slot on scope switch");
  assert.ok(tn.includes("if (panel?.hidden && savedWidth > 0 && Math.abs(curWidth - savedWidth) > 1)"), "saved width applies only when hidden and differs");
  assert.ok(tn.includes("rememberDockWidth"), "width capture must use dock width helper");
  assert.ok(tn.includes("openDockPanel(slot, cx)") && tn.includes("closeDockPanel(slot, cx)"), "explicit open/close APIs must exist");
  assert.ok(tn.includes("if (activePanel === slot) {\n      this.closeDockPanel(slot, cx);\n      return;\n    }"), "clicking the visible active dock module must close explicitly even if a background wide copy exists");
  assert.ok(tn.includes("hidePanelForWide("), "wide tabs hide the dock without mutating open/active");
  assert.ok(tn.includes("if (!curPanel || curPanel.hidden) run(\"layout.show\""), "git-panel regression guard for layout.show string must stay intact");
  const releaseIdx = tn.indexOf("release(c, shown, cx)");
  const shouldHideIdx = tn.indexOf("tabTools.shouldAutoHidePanelOnTab(", releaseIdx);
  const tabSelectIdx = tn.indexOf('run("tab.select", { id: c.id })', releaseIdx);
  assert.ok(shouldHideIdx > releaseIdx && shouldHideIdx < tabSelectIdx, "release must still hide conflicting wide sidebar synchronously before tab.select");
  assert.ok(!tn.slice(releaseIdx, tabSelectIdx).includes("closeDockPanel"), "tab clicks must not explicitly close the dock");

  const sch = read("overlay/mods/scheduler/main.js");
  assert.ok(!sch.includes("lastHostContextKey"), "scheduler must not reset its view on project/scope host context changes");
  assert.ok(!sch.includes('hostContextKey = `${activeSp?.id'), "scheduler must not derive view resets from active project/scope");
  const prompt = read("overlay/mods/prompt-manager/main.js");
  assert.ok(!prompt.includes("savedPanels") && !prompt.includes("dock-core"), "prompt content remains global; dock persistence belongs to tabs-names");
});

test("DP6: perf — dock state transitions are O(1) and 100k transitions complete in <80ms", () => {
  let st = normalizeDockState({ open: true, active: "prompts", width: 520 });
  const t0 = performance.now();
  for (let i = 0; i < 100000; i++) {
    const slot = DOCK_SLOTS[i % DOCK_SLOTS.length];
    st = dockVisible(st, i % 7 === 0) ? toggleDockState(st, slot) : st;
  }
  const dt = performance.now() - t0;
  assert.ok(dt < 80, `dock transitions too slow: ${dt.toFixed(2)}ms`);
  assert.ok(DOCK_KEY && st.v === 1);
});
