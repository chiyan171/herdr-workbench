import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const GUARDED_UI_FILES = [
  "overlay/mods/session-manager/main.js",
  "overlay/mods/scheduler/main.js",
  "overlay/mods/git-panel/main.js",
  "overlay/mods/git-panel/pr-view.js",
  "overlay/mods/browser-annotator/main.js",
];

test("GPUI-1: zero unsafe raw color alpha concatenation (t.xxx + 'xx') in guarded mods", () => {
  const rawAlphaRe = /\bt\.[a-zA-Z0-9_]+\s*\+\s*["'][0-9a-fA-F]{2}["']/g;
  for (const rel of GUARDED_UI_FILES) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    const hits = [...src.matchAll(rawAlphaRe)].map((m) => m[0]);
    assert.deepEqual(hits, [], `${rel} must use safe tint(color, aa) instead of raw string concat: ${hits.join(", ")}`);
  }
});

test("GPUI-2: every v_virtual_list in guarded mods is wrapped in absolute().inset_0() definite-height box", () => {
  for (const rel of GUARDED_UI_FILES) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    const lines = src.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes("v_virtual_list(")) continue;
      const prevWindow = lines.slice(Math.max(0, i - 6), i + 1).join("\n");
      assert.ok(
        prevWindow.includes(".absolute().inset_0()"),
        `${rel}:${i + 1} v_virtual_list must be inside div().absolute().inset_0() to prevent 0px Taffy height collapse`,
      );
    }
  }
});

test("GPUI-3: every overflow_y_scroll() in guarded mods has an .id(...) on the same chain", () => {
  for (const rel of GUARDED_UI_FILES) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    const lines = src.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes(".overflow_y_scroll(")) continue;
      assert.ok(
        lines[i].includes(".id("),
        `${rel}:${i + 1} overflow_y_scroll() must have .id(...) on the scrollable container`,
      );
    }
  }
});

test("GPUI-4: multi-column h_flex() split containers in guarded mods explicitly call .items_stretch()", () => {
  for (const rel of GUARDED_UI_FILES) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    assert.ok(
      src.includes(".items_stretch()"),
      `${rel} must use .items_stretch() on wide 2-column h_flex() split containers (h_flex defaults to items_center!)`,
    );
  }
});

test("GPUI-5: on_size_change handlers in guarded mods guard unchanged dimensions", () => {
  for (const rel of GUARDED_UI_FILES) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    if (!src.includes(".on_size_change(")) continue;
    assert.ok(
      src.includes("this.size?.width === size.width") || src.includes("width === this.rowWidth"),
      `${rel} on_size_change must guard unchanged dimensions to prevent re-render storms`,
    );
  }
});

test("GPUI-6: v_virtual_list item builders never assign .id(...) on roots or inner action buttons (prevents blank virtual list)", () => {
  const badRowIdRe = /out\.push\(\s*(?:h_flex|v_flex|div)\(\)\.id\(/g;
  for (const rel of GUARDED_UI_FILES) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    const hits = [...src.matchAll(badRowIdRe)].map((m) => m[0]);
    assert.deepEqual(hits, [], `${rel} must not call .id(...) on v_virtual_list root items; use .on_item_click() instead`);
  }
  const gp = fs.readFileSync(path.resolve("overlay/mods/git-panel/main.js"), "utf8");
  const refRowBody = gp.slice(gp.indexOf("  refRow(t, row)"), gp.indexOf("  refs(t, panelWidth"));
  assert.ok(!refRowBody.includes(".id("), "git-panel refRow() must not contain .id() descendants inside v_virtual_list");
  const sc = fs.readFileSync(path.resolve("overlay/mods/scheduler/main.js"), "utf8");
  const jobCardBody = sc.slice(sc.indexOf("  jobCard(t, job"), sc.indexOf("  editorPane(t, isWide)"));
  assert.ok(!jobCardBody.includes(".id("), "scheduler jobCard() must not contain .id() descendants inside v_virtual_list");
});

test("GPUI-7: every mod scrollbar goes through the shared theme-soft lane", () => {
  const root = path.resolve("overlay/mods");
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".js") ? [path.join(dir, e.name)] : []);
  for (const abs of walk(root)) {
    const base = path.basename(abs);
    if (base === "gpui-kit.d.ts" || base === "scroll-lane.js") continue;
    const raw = fs.readFileSync(abs, "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    assert.ok(!/overflow_[xy]?_?scrollbar\s*\(/.test(raw), `${path.relative(".", abs)} must use the shared scroll lane instead of a raw base scrollbar`);
    assert.ok(!/Scrollbar\.(?:vertical|horizontal)\s*\(/.test(raw), `${path.relative(".", abs)} must not paint the raw base Scrollbar`);
    if (raw.includes("scrollLane(")) assert.ok(raw.includes('from "./scroll-lane.js"'), `${path.relative(".", abs)} must import the shared scroll lane`);
  }
  const helper = fs.readFileSync(path.resolve(root, "spaces-sidebar/scroll-lane.js"), "utf8");
  assert.match(helper, /export function scrollLane\(id, axis = "vertical"/);
  assert.match(helper, /\.opacity\(o\.opacity\)/);
  assert.match(helper, /\.hover\(\(s\) => s\.opacity\(o\.hover\)\)/);
  assert.match(helper, /SCROLL_LANE = \{\s*width: 10,\s*opacity: 0\.42,\s*hover: 0\.86,\s*mode: "hover"/);
});
