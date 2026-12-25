// Property tests for the right-dock toggle (title-bar button + ⌘⌥B).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as dock from "../overlay/mods/tabs-names/dock-core.js";
import { adaptKeysForPlatform } from "../scripts/install-lib.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, list) => list[Math.floor(rng() * list.length)];

test("DT1: toggle hides keeping module+width, shows the remembered module, else Files, else the first enabled (2000 states)", () => {
  const rng = makeRng(2026121902);
  const slots = [...dock.DOCK_SLOTS, "git", "bogus", null];
  for (let i = 0; i < 2000; i++) {
    const enabled = dock.DOCK_SLOTS.filter(() => rng() < 0.6);
    const st = dock.normalizeDockState({ v: 1, open: rng() < 0.5, active: pick(rng, slots), width: 200 + Math.floor(rng() * 2000) });
    const visible = dock.dockVisible(st, rng() < 0.3);

    const next = dock.toggleDockVisibility(st, { visible, enabled });
    assert.equal(next.width, st.width, "toggling never resizes");
    if (visible) {
      assert.equal(next.open, false);
      assert.equal(next.active, st.active, "hiding keeps the module for the next show");
      continue;
    }
    const want = st.active && enabled.includes(st.active) ? st.active : enabled.includes("files") ? "files" : enabled[0] ?? null;
    assert.equal(dock.dockRestoreSlot(st, enabled), want);
    if (!want) { assert.deepEqual(next, st, "nothing enabled: nothing to show"); continue; }
    assert.equal(next.open, true);
    assert.equal(next.active, want);
    assert.ok(dock.dockVisible(next, false));
  }
});

test("DT2: hide then show always returns the module that was visible, across 1500 random module clicks, toggles and wide covers", () => {
  const rng = makeRng(2026121903);
  const enabled = ["files", "changes", "sessions", "prompts", "scheduler"];
  let st = dock.normalizeDockState({ v: 1, open: false, active: null, width: 980 });
  let wide = false, hiddenFrom = null;
  for (let i = 0; i < 1500; i++) {
    const r = rng();
    if (r < 0.35) { const slot = pick(rng, enabled); st = dock.normalizeDockState({ ...st, open: !(st.open && st.active === slot), active: slot }); hiddenFrom = null; }
    else if (r < 0.45) { wide = !wide; }
    else {
      const visible = dock.dockVisible(st, wide);
      const before = st.active;
      st = dock.toggleDockVisibility(st, { visible, enabled });
      if (visible) hiddenFrom = before;
      else {
        // Showing leaves the wide tab (main.js), so the dock is on screen again.
        wide = false;
        assert.ok(dock.dockVisible(st, wide));
        assert.equal(st.active, hiddenFrom ?? before ?? "files", "show restores the module last hidden");
        hiddenFrom = null;
      }
    }
    assert.equal(st.width, 980, "width survives every transition");
  }
});

test("DT3: ⌘⌥B (Windows Ctrl+Alt+Shift+B) and the title-bar button reach toggleRightDock without key conflicts", () => {
  const keys = JSON.parse(read("overlay/keys.json"));
  assert.equal(keys.global["cmd-alt-b"], "tabs-names.toggle-dock");
  const win = adaptKeysForPlatform(keys, "win32");
  assert.equal(win.global["ctrl-alt-shift-b"], "tabs-names.toggle-dock");
  assert.equal(Object.values(win.global).filter(c => c === "tabs-names.toggle-dock").length, 1);
  assert.equal(win.global["ctrl-alt-b"], "tabs-names.toggle-browser-tab", "existing Windows browser-tab key is kept");

  const src = read("overlay/mods/tabs-names/main.js");
  assert.match(src, /command === "toggle-dock"\) \{\n\s*this\.toggleRightDock\(cx\);/);
  assert.match(src, /toolButton\("dock-toggle",[\s\S]{0,300}\(_e, cx\) => this\.toggleRightDock\(cx\)/);
  const body = src.slice(src.indexOf("\n  toggleRightDock(cx) {"), src.indexOf("\n  // names: the toolbar and the Git shortcut"));
  assert.ok(body.includes("this.closeDockPanel(shown, cx)"), "hide goes through the persistent dock close");
  assert.ok(body.includes("dock.toggleDockVisibility("), "show picks the module from dock-core");
  assert.ok(body.includes("this.toggleSidebarPanel(kind, cx)") && body.includes("this.togglePanel(next.active, cx)"),
    "show keeps the single-surface wide/sidebar mutex");
  for (const icon of ["dock-right.svg", "dock-right-on.svg"]) {
    assert.ok(src.includes(`mods/tabs-names/${icon}`));
    assert.ok(fs.existsSync(path.join(REPO, "overlay/mods/tabs-names", icon)));
  }
});
