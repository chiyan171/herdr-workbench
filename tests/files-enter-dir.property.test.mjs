// Property tests for Files 进入此目录: a folder of the tree becomes the top folder (the Space's
// directory override, as 跳转 sets it), ↑ goes back to the parent, local and SSH alike.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parentDir, resolveSpaceLocationForFiles } from "../overlay/mods/file-explorer/remote-batch.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = fs.readFileSync(path.join(REPO, "overlay/mods/file-explorer/main.js"), "utf8");
const MENU = fs.readFileSync(path.join(REPO, "overlay/mods/file-explorer/menu.js"), "utf8");
const ENTER_HIT = Number(SRC.match(/ENTER_HIT = (\d+)/)?.[1]);

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The real method body (`\n  name(args) {` … its closing brace), to run against a fake panel.
function methodBody(signature) {
  const start = SRC.indexOf(`\n  ${signature} {`);
  assert.ok(start >= 0, `${signature} must exist`);
  let i = SRC.indexOf("{", start + signature.length), depth = 0;
  const open = i;
  for (; i < SRC.length; i++) {
    if (SRC[i] === "{") depth++;
    else if (SRC[i] === "}" && --depth === 0) break;
  }
  return SRC.slice(open + 1, i);
}

const under = (root, p) => (root === "/" ? `/${p}` : `${root}/${p}`);
const NAMES = ["a", "src", ".local", "share", ".ws-cache", "git-herdr-workbench", "C:", "名字", "with space"];
const randPath = (rng, depth) => Array.from({ length: depth }, () => NAMES[Math.floor(rng() * NAMES.length)]).join("/");

// The panel's real enterDir / upDir / setSpaceDir, on a fake panel whose refresh is recorded.
function fakePanel(root, on, space = "sp") {
  const fns = {
    enterDir: new Function("ops", "parentDir", "path", "cx", methodBody("enterDir(path, cx)")),
    upDir: new Function("ops", "parentDir", "cx", methodBody("upDir(cx)")),
    setSpaceDir: new Function("spaceId", "dir", "cx", methodBody("setSpaceDir(spaceId, dir, cx)")),
    resetSpaceDir: new Function("spaceId", "cx", methodBody("resetSpaceDir(spaceId, cx)")),
    pathBarShown: new Function(methodBody("pathBarShown()")),
  };
  const ops = { under };
  const panel = {
    root, on, context: space ? { space } : null, spacePathOverrides: {}, refreshes: 0,
    refresh() {
      this.refreshes++;
      // What refresh() reads: the override, else the Space's own folder.
      this.root = this.spacePathOverrides[this.context.space] ?? this.home;
    },
    home: root,
    enterDir(p, cx) { return fns.enterDir.call(this, ops, parentDir, p, cx); },
    upDir(cx) { return fns.upDir.call(this, ops, parentDir, cx); },
    setSpaceDir(s, d, cx) { return fns.setSpaceDir.call(this, s, d, cx); },
    resetSpaceDir(s, cx) { return fns.resetSpaceDir.call(this, s, cx); },
    pathBarShown() { return fns.pathBarShown.call(this); },
  };
  return panel;
}
const cx = { notify() {} };

test("FE1: parentDir is the folder a path was made under, never climbs past / or a drive, over 600 random paths", () => {
  const rng = makeRng(2026122101);
  for (let i = 0; i < 600; i++) {
    const parent = "/" + randPath(rng, Math.floor(rng() * 5));
    const p = parent === "/" ? parent : parent.replace(/\/+$/, "");
    const name = NAMES[Math.floor(rng() * NAMES.length)];
    assert.equal(parentDir(under(p, name)), p);
    assert.equal(parentDir(under(p, name) + "/"), p, "a trailing slash names the same folder");
    assert.ok(parentDir(p).length <= p.length);
  }
  assert.equal(parentDir("/"), "/");
  assert.equal(parentDir(""), "/");
  assert.equal(parentDir("C:\\"), "C:\\");
  assert.equal(parentDir("C:\\Users"), "C:\\");
  assert.equal(parentDir("C:\\Users\\k\\proj"), "C:\\Users\\k");
});

test("FE2: 进入 a folder then ↑ lands back on the top folder; 重置 drops the override, local and SSH, over 400 walks", () => {
  const rng = makeRng(2026122102);
  for (let round = 0; round < 400; round++) {
    const on = rng() < 0.5 ? "devbox" : null;
    const home = "/" + randPath(rng, 1 + Math.floor(rng() * 3));
    const panel = fakePanel(home, on);
    assert.equal(panel.pathBarShown(), Boolean(on), "locally the path bar waits for a changed top folder");
    const stack = [home];
    for (let step = 0; step < 8; step++) {
      if (rng() < 0.6) {
        const name = NAMES[Math.floor(rng() * NAMES.length)];
        const before = panel.root, n = panel.refreshes;
        panel.enterDir(name, cx);
        assert.equal(panel.root, under(before, name));
        assert.equal(panel.refreshes, n + 1, "one re-read per 进入");
        stack.push(panel.root);
      } else if (stack.length > 1) {
        stack.pop();
        panel.upDir(cx);
        assert.equal(panel.root, stack[stack.length - 1]);
      }
      if (panel.spacePathOverrides.sp) assert.equal(panel.pathBarShown(), true, "↑ and 重置 stay reachable after 进入");
    }
    panel.resetSpaceDir("sp", cx);
    assert.equal(panel.root, home);
    assert.deepEqual(panel.spacePathOverrides, {});
    assert.equal(panel.pathBarShown(), Boolean(on));
  }
});

test("FE3: 进入 does nothing without a tree, a Space or a folder", () => {
  for (const [root, space, p] of [[null, "sp", "a"], ["/r", null, "a"], ["/r", "sp", ""], ["/r", "sp", null]]) {
    const panel = fakePanel(root, null, space);
    panel.enterDir(p, cx);
    assert.deepEqual(panel.spacePathOverrides, {});
    assert.equal(panel.refreshes, 0);
  }
});

test("FE4: the override 进入 writes is what Files resolves for that Space only", () => {
  const rng = makeRng(2026122103);
  for (let i = 0; i < 200; i++) {
    const on = rng() < 0.5 ? "host-a" : null;
    const space = { id: on ? "host-a/sp" : "sp", machine: on, folder: "/proj", tabs: [] };
    const other = { id: "other", machine: null, folder: "/elsewhere", tabs: [] };
    const panel = fakePanel("/proj", on, space.id);
    const rel = randPath(rng, 1 + Math.floor(rng() * 3));
    panel.enterDir(rel, cx);
    const loc = resolveSpaceLocationForFiles({ space, spaceDirOverrides: panel.spacePathOverrides });
    assert.deepEqual(loc, { cwd: `/proj/${rel}`, on, space: space.id });
    assert.equal(resolveSpaceLocationForFiles({ space: other, spaceDirOverrides: panel.spacePathOverrides }).cwd, "/elsewhere");
  }
});

test("FE5: a click goes into a folder only on its 进入 pill (the selected row's end) or as a double-click, over 2000 presses", () => {
  assert.ok(ENTER_HIT > 0);
  const treePress = new Function("settings", "e", methodBody("treePress(e)"));
  const enteringFn = new Function("ENTER_HIT", "path", methodBody("entering(path)"));
  const entering = { call: (self, p) => enteringFn.call(self, ENTER_HIT, p) };
  const rng = makeRng(2026122104);
  for (let i = 0; i < 2000; i++) {
    const zoom = [1, 1.25, 2][Math.floor(rng() * 3)];
    const width = 200 + Math.floor(rng() * 600), x = Math.floor(rng() * width * zoom) / zoom;
    const shown = rng() < 0.5 ? "a/b" : rng() < 0.5 ? "a" : null, path = rng() < 0.6 ? "a/b" : "c";
    const count = rng() < 0.2 ? 2 : 1;
    const panel = { treeShownSel: shown };
    treePress.call(panel, () => ({ zoom }), { click_count: count, bounds: { width: width * zoom }, local_position: { x: x * zoom } });
    const edge = (width * zoom - x * zoom) / zoom;
    const want = count >= 2 || (shown === path && edge >= 0 && edge <= ENTER_HIT);
    assert.equal(entering.call(panel, path), want, JSON.stringify({ zoom, width, x, shown, path, count }));
    assert.equal(entering.call(panel, path), false, "a press is used by one click only");
  }
  // A press left from long ago (one whose click went elsewhere) is not taken.
  const stale = { press: { edge: 1, count: 2, at: Date.now() - 5000, shown: "a" } };
  assert.equal(entering.call(stale, "a"), false);
  // No position known: never the pill.
  const blind = { treeShownSel: "a" };
  treePress.call(blind, () => ({}), { click_count: 1 });
  assert.equal(entering.call(blind, "a"), false);
});

test("FE6: wiring — menu item, act(), the row pill, the tree press, ⌘↓/⌘↑, the local path bar", () => {
  // Menu: folders only, and it asks the panel (the menu is gone before it could act).
  assert.match(MENU, /if \(m\.dir\) out\.push\(\{ label: "进入此目录", icon: "enter", act: \(\) => ops\.request\(\{ op: "enter", root: m\.root, on: m\.on, path: m\.path \}\) \}\)/);
  assert.match(MENU, /enter: "mods\/workspace-chrome\/folder\.svg"/);
  // act(): only into the tree the menu was opened on, and before any file operation runs.
  const act = methodBody("act(r, cx)");
  const enterAt = act.indexOf('r.op === "enter"');
  assert.ok(enterAt >= 0 && enterAt < act.indexOf("this.bring(r, cx)"));
  const calls = [];
  const runAct = new Function("r", "cx", act);
  for (const [r, want] of [
    [{ op: "enter", root: "/r", on: null, path: "a" }, ["a"]],
    [{ op: "enter", root: "/other", on: null, path: "a" }, []],
    [{ op: "enter", root: "/r", on: "host", path: "a" }, []],
  ]) {
    calls.length = 0;
    runAct.call({ root: "/r", on: null, enterDir: (p) => calls.push(p) }, r, cx);
    assert.deepEqual(calls, want);
  }
  // The pill is drawn on the selected folder only, and a virtual list's row carries no handler.
  const row = methodBody("renderTreeRow(t, r, highlight)");
  assert.match(row, /\.when\(entry\.dir && isSel, el => el\.child\(h_flex\(\)\.w\(ENTER_W\)/);
  assert.doesNotMatch(row, /on_click|on_mouse_down|on_mouse_up/);
  // The press is read on the tree around the list, and its click decides 进入 vs. expand.
  assert.match(SRC, /v_flex\(\)\.id\("files-tree"\)[^\n]*\n\s*\.on_mouse_down\("left", \(e\) => this\.treePress\(e\)\)/);
  assert.match(SRC, /if \(r\.entry\.dir && this\.entering\(path\)\) this\.enterDir\(path, cx\);\n\s*else if \(r\.entry\.dir\) this\.toggle\(path, cx\);/);
  assert.match(SRC, /this\.treeShownSel = treeHighlight;/);
  // Keys: ⌘↓ into the selected folder, ⌘↑ up.
  const key = methodBody("treeKey(e, cx)");
  assert.match(key, /if \(e\.key === "up"\) this\.upDir\(cx\);\n\s*else if \(this\.cursor && this\.entry\(this\.cursor\)\?\.dir\) this\.enterDir\(this\.cursor, cx\);/);
  // Path bar: shown by pathBarShown(), its ↑ is upDir(), its ↻ only over SSH (the local header has one).
  assert.match(SRC, /\.when\(this\.pathBarShown\(\), el => el\.child\(h_flex\(\)\.id\("fe-remote-path-bar"\)/);
  assert.match(SRC, /\.on_click\(\(_e, cx\) => this\.upDir\(cx\)\)\.child\("↑"\)/);
  assert.match(SRC, /\.when\(Boolean\(this\.on\), x => x\.child\(this\.refreshButton\(t, "fe-remote-refresh"\)\)\)/);
  // Its input shows the top folder locally too, and 跳转 by Enter works there too.
  assert.match(SRC, /if \(cwd && this\.remotePathInput\) this\.remotePathInput\.set_value\(cwd\);/);
  assert.match(SRC, /if \(!nextDir \|\| !spId\) return;/);
});
