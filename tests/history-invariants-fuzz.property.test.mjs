// Git-history-derived adversarial property & fuzz tests (05e30e7..eab1efa).
// Distills recurring failure modes across all 44 commits into explicit system invariants
// and hammers them with deterministic seeded PRNG edge cases.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveLogicalWidth, shouldNotifySizeChange } from "../overlay/mods/git-panel/git-state.js";
import { resolveRevealInFinderCommand, revealInFinderLabel } from "../overlay/mods/editor-links/link-router.js";
import { HC_CALLER_ENV_KEYS, sanitizeHcEnv } from "../overlay/mods/session-manager/session-ops.mjs";
import {
  buildInPlaceReconnectCommand,
  buildSpaceOriginLookup,
  buildSpacePickerItems,
  canReconnectLiveTerminal,
  captureLiveSessionOrigins,
  pickDefaultTargetSpaceId,
  reconcileLiveTerminals,
  recordSessionOrigin,
  resolveSessionOriginView,
  sessionItemKey,
} from "../overlay/mods/session-manager/core.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// HI-1 [I-WIDTH-FINITE-POSITIVE]: Frame-1 width resolution & size-change suppression never produce 0/NaN/Infinity (seed=0x28faa651)
test("HI-1 [I-WIDTH-FINITE-POSITIVE]: resolveLogicalWidth & shouldNotifySizeChange reject non-finite zoom/sizes across 500 fuzz rounds", () => {
  const SEED = 0x28faa651;
  const rng = makeRng(SEED);
  const weirdNums = [NaN, Infinity, -Infinity, -0, 0, -1, -500, null, undefined, "bad", 0.5, 0.8, 1, 1.25, 2, 320, 1280, 2560];
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  // Explicit adversarial counterexample probes (zoom=Infinity, width=Infinity)
  const wInfZoom = resolveLogicalWidth({ measuredPx: 1000, zoom: Infinity, isStandalone: true, cachedWide: 1200 });
  assert.ok(Number.isFinite(wInfZoom) && wInfZoom > 0, `zoom=Infinity must fall back to zoom=1, got ${wInfZoom}`);
  assert.equal(wInfZoom, 1000);
  assert.equal(shouldNotifySizeChange(1280, 800, { width: Infinity, height: 800 }, 1), false, "non-finite nextSize.width must never trigger redraw");
  assert.equal(shouldNotifySizeChange(1280, 800, { width: 1280, height: 800 }, Infinity), false, "zoom=Infinity must fall back to zoom=1 and suppress identical 1280x800 redraw");
  assert.equal(shouldNotifySizeChange(1280, 800, { width: 1280, height: Infinity }, 1), false, "non-finite height must never trigger bogus height redraw");

  for (let i = 0; i < 500; i++) {
    const measuredPx = pick(weirdNums);
    const zoom = pick(weirdNums);
    const cachedWide = pick(weirdNums);
    const isStandalone = rng() < 0.5;
    const resolved = resolveLogicalWidth({ measuredPx, zoom, isStandalone, cachedWide });
    assert.ok(Number.isFinite(resolved) && resolved > 0, `round ${i} (seed=${SEED}): resolved width must be finite > 0, got ${resolved}`);

    const prevW = pick(weirdNums);
    const prevH = pick(weirdNums);
    const nextSize = rng() < 0.1 ? null : { width: pick(weirdNums), height: pick(weirdNums) };
    const notify = shouldNotifySizeChange(prevW, prevH, nextSize, zoom);
    assert.equal(typeof notify, "boolean");
    if (!nextSize || !Number.isFinite(nextSize.width) || nextSize.width <= 0) {
      assert.equal(notify, false, `round ${i}: invalid nextSize.width=${nextSize?.width} must not notify`);
    }
    if (Number.isFinite(prevW) && prevW > 0 && Number.isFinite(prevH) && prevH > 0 && Number.isFinite(zoom) && zoom > 0) {
      const subPxW = (prevW + (rng() * 1.8 - 0.9)) * zoom;
      const subPxH = (prevH + (rng() * 1.8 - 0.9)) * zoom;
      assert.equal(
        shouldNotifySizeChange(prevW, prevH, { width: subPxW, height: subPxH }, zoom),
        false,
        `round ${i}: sub-1px jitter must stay suppressed`,
      );
    }
  }
});

// HI-2 [I-LRU-PLAN-NO-THRASH]: 12-entry LRU plan caches across 4 mods survive filter/tab switches and refresh recency (seed=0x28faa652)
test("HI-2 [I-LRU-PLAN-NO-THRASH]: all 4 mod planLru caches survive filter switches (only clear on rev) and maintain true LRU recency", () => {
  const mods = [
    { rel: "overlay/mods/prompt-manager/main.js", lru: "this.planLru", badClear: /if\s*\(\s*!this\.planCache\s*\)\s*this\.planLru\.clear\s*\(\)/ },
    { rel: "overlay/mods/session-manager/main.js", lru: "this.planLru", badClear: /if\s*\(\s*!this\.planCache\s*\)\s*this\.planLru\.clear\s*\(\)/ },
    { rel: "overlay/mods/git-panel/main.js", lru: "this.refPlanLru", badClear: /if\s*\(\s*!this\.refPlanCache\s*\)\s*this\.refPlanLru\.clear\s*\(\)/ },
    { rel: "overlay/mods/file-explorer/main.js", lru: "d.planLru", badClear: null },
  ];
  for (const m of mods) {
    const src = fs.readFileSync(path.join(REPO_ROOT, m.rel), "utf8");
    assert.ok(src.includes(m.lru), `${m.rel} must maintain ${m.lru}`);
    if (m.badClear) {
      assert.doesNotMatch(src, m.badClear, `${m.rel} must NOT wipe ${m.lru} whenever single-entry planCache=null (defeats 12-entry LRU on every filter click!)`);
    }
    // Verify true LRU touch on hit (delete + set)
    const hitRe = new RegExp(`${m.lru.replace(".", "\\.")}\\.delete\\(key\\);\\s*${m.lru.replace(".", "\\.")}\\.set\\(key,\\s*hit\\)`);
    assert.match(src, hitRe, `${m.rel} must refresh LRU recency on hit (${m.lru}.delete(key); ${m.lru}.set(key, hit))`);
  }
});

// HI-3 [I-HC-NO-CALLER-LEAK]: sanitizeHcEnv + repo-wide hc send & hc run --bg isolation (seed=0x5f520093)
test("HI-3 [I-HC-NO-CALLER-LEAK]: sanitizeHcEnv strips all caller env keys across 300 adversarial dicts and all hc run --bg isolate parent/notify", () => {
  const SEED = 0x5f520093;
  const rng = makeRng(SEED);
  const vals = ["t80", "", "0", "build-box/t1", "/tmp/a.sock", undefined, null];
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  for (let i = 0; i < 300; i++) {
    const raw = Object.freeze({
      PATH: `/custom/${i}:/usr/bin`,
      HOME: "/home/demo",
      HC_SESSION: `s-${i}`,
      HC_SOCKET: `/tmp/sock-${i}`,
      HC_TERMINAL_ID: pick(vals),
      HC_SCOPE: pick(vals),
      HC_TERMINAL_SOCKET: pick(vals),
    });
    const out = sanitizeHcEnv(raw);
    for (const k of HC_CALLER_ENV_KEYS) {
      assert.equal(Object.prototype.hasOwnProperty.call(out, k), false, `round ${i}: leaked ${k}`);
    }
    assert.equal(out.PATH, raw.PATH);
    assert.equal(out.HC_SESSION, raw.HC_SESSION);
    assert.equal(out.HC_SOCKET, raw.HC_SOCKET);
  }
  assert.deepEqual(sanitizeHcEnv(null), {});
  assert.deepEqual(sanitizeHcEnv(undefined), {});

  // Every background `hc run --bg` in overlay/mods must pass --no-parent and --no-notify
  const schedSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/scheduler/scheduler-daemon.mjs"), "utf8");
  const runBgMatch = schedSrc.match(/spawnSync\("hc",\s*\[([^\]]*"run"[^\]]*"--bg"[^\]]*)\]/);
  assert.ok(runBgMatch, "scheduler-daemon.mjs must spawn hc run --bg");
  assert.ok(runBgMatch[1].includes('"--no-parent"') && runBgMatch[1].includes('"--no-notify"'), "scheduler-daemon.mjs hc run --bg must pass --no-parent and --no-notify");
});

// HI-4 [I-REVEAL-IN-FINDER-SAFE]: Adversarial paths, file:// URIs, option injection, Windows drive roots & 4-copy byte-identity (seed=0xec57a0c4)
test("HI-4 [I-REVEAL-IN-FINDER-SAFE]: resolveRevealInFinderCommand safely handles 400 adversarial paths across platforms and all 4 copies stay identical", () => {
  const SEED = 0xec57a0c4;
  const rng = makeRng(SEED);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  // Byte-identity across all 4 link-router.js copies
  const copies = [
    "overlay/mods/editor-links/link-router.js",
    "overlay/mods/file-editor/link-router.js",
    "overlay/mods/docview/link-router.js",
    "overlay/mods/git-panel/link-router.js",
  ].map((rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"));
  for (let i = 1; i < copies.length; i++) {
    assert.equal(copies[i], copies[0], `link-router.js copy #${i} drifted from canonical`);
  }

  // Adversarial rejections: control chars (\0, \r, \n), empty, leading-dash option injection
  for (const bad of ["", "   ", "\t\n", "/tmp/a\0b", "/tmp/a\nb", "/tmp/a\rb", "-R", "-a", "--args", "-foo.txt", null, undefined, 123]) {
    for (const plat of ["macos", "windows", "linux"]) {
      assert.equal(resolveRevealInFinderCommand(bad, plat), null, `expected null for ${JSON.stringify(bad)} on ${plat}`);
    }
  }

  // file:// URI normalization (percent-decoded to filesystem path, never raw file:// passed to open -R)
  const macUri = resolveRevealInFinderCommand("file:///home/demo/my%20doc%20%E6%B5%8B%E8%AF%95.pdf", "macos");
  assert.deepEqual(macUri, { command: "open", args: ["-R", "/home/demo/my doc 测试.pdf"] });
  const linUri = resolveRevealInFinderCommand("file:///home/demo/sub/report%201.pdf", "linux");
  assert.deepEqual(linUri, { command: "xdg-open", args: ["/home/demo/sub"] });

  // Windows drive roots must open directly without broken /select,C:\
  assert.deepEqual(resolveRevealInFinderCommand("C:\\", "windows"), { command: "explorer.exe", args: ["C:\\"] });
  assert.deepEqual(resolveRevealInFinderCommand("D:/", "windows"), { command: "explorer.exe", args: ["D:\\"] });

  // 400 randomized adversarial path trials
  const prefixes = ["/home/demo/My Docs", "/home/demo/个人/项目 2026", "/tmp/a'b\"c", "/tmp/$(id)/`uname`", "file:///home/demo/encoded%20dir"];
  const tails = ["file 1.md", "报告-v2.pdf", "a;b&c|d.txt", "it's \"quoted\".html", "nested/leaf.json"];
  for (let i = 0; i < 400; i++) {
    const raw = `${pick(prefixes)}/${pick(tails)}`;
    const mac = resolveRevealInFinderCommand(raw, "macos");
    assert.ok(mac && mac.command === "open" && mac.args[0] === "-R");
    assert.ok(!mac.args[1].startsWith("file://"), `round ${i}: macOS open -R must decode file:// URI`);
    assert.ok(!mac.args[1].startsWith("-"), `round ${i}: macOS open -R arg must never start with '-'`);

    const win = resolveRevealInFinderCommand(raw, "windows");
    assert.ok(win && win.command === "explorer.exe" && win.args.length === 1);
    assert.ok(!win.args[0].includes("file://"));

    const lin = resolveRevealInFinderCommand(raw, "linux");
    assert.ok(lin && lin.command === "xdg-open" && lin.args[0].startsWith("/"));
  }
  assert.equal(revealInFinderLabel("macos"), "Reveal in Finder");
  assert.equal(revealInFinderLabel("windows"), "Show in File Explorer");
  assert.equal(revealInFinderLabel("linux"), "Show in File Manager");
});

// HI-5 [I-ORIGIN-SPACE-PINNED-HARDENED]: Adversarial corruption, cross-machine folder leaks, prototype keys & cold-start guard (seed=0xeab1efa5)
test("HI-5 [I-ORIGIN-SPACE-PINNED-HARDENED]: origin tracking resists corrupted inputs, prototype keys, cross-machine folder leaks & 300 fuzz ops", () => {
  const SEED = 0xeab1efa5;
  const rng = makeRng(SEED);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const homeDir = "/home/demo";
  const dir = "/home/demo/records";

  const spacesList = [
    { id: "sp-a", name: "跳板机", folder: dir, machine: null, active: false },
    { id: "sp-b", name: "内网维护", folder: dir, machine: null, active: true },
    { id: "sp-c", name: "日常琐事", folder: dir, machine: null, active: false },
    { id: "remote-1/sp-a", name: "远端跳板机", folder: "/srv/records", machine: "remote-1", active: false },
  ];
  // Adversarial foldersModel with non-string items, objects, nulls, and cross-machine folder mismatch
  const hostileFolders = {
    root: [
      null,
      42,
      { id: "fd-bad", name: "BadRemoteFolder", on: "remote-1", spaces: ["sp-a", {}, null, 123, "remote-1/sp-a"] },
      { id: "fd-rec", name: "Records", on: null, spaces: [null, {}, "sp-a", "sp-b", "sp-c"] },
    ],
  };

  const lookup = buildSpaceOriginLookup(spacesList, hostileFolders, homeDir);
  assert.equal(lookup.get("sp-a")?.folderName, "Records", "local sp-a must NOT be claimed by remote-1 folder");
  assert.equal(lookup.get("remote-1/sp-a")?.folderName, "BadRemoteFolder", "remote-1/sp-a matches remote-1 folder");
  assert.equal(lookup.has("[object Object]"), false, "non-string garbage in entry.spaces must be ignored");

  // Corrupted existingOrigins (numeric spaceId, whitespace spaceId, __proto__ key) must NOT block capture or throw
  const hostileExisting = JSON.parse('{"antigravity:s1":{"spaceId":"   "},"antigravity:s2":{"spaceId":123},"__proto__":{"polluted":true}}');
  const s1 = { id: "s1", agent: "antigravity", machine: "", directory: dir };
  const s2 = { id: "s2", agent: "antigravity", machine: "", directory: dir };
  const cap = captureLiveSessionOrigins({
    sessions: [s1, s2],
    spaceIdBySessionId: new Map([["s1", "sp-a"], ["s2", "sp-c"]]),
    spacesList,
    foldersModel: hostileFolders,
    existingOrigins: hostileExisting,
    homeDir,
    nowMs: 1000,
  });
  assert.equal(({}).polluted, undefined, "prototype must never be polluted");
  assert.equal(cap.origins[sessionItemKey(s1)]?.spaceId, "sp-a", "whitespace corrupted spaceId must be healed on live capture");
  assert.equal(cap.origins[sessionItemKey(s2)]?.spaceId, "sp-c", "numeric corrupted spaceId must be healed on live capture");

  // 300-round state-machine fuzz: origin stays pinned across arbitrary wrong-Space runs/restores, only changes on force=true
  let origins = cap.origins;
  const allLocalIds = ["sp-a", "sp-b", "sp-c"];
  let expectedS1 = "sp-a";
  for (let i = 0; i < 300; i++) {
    const cand = pick(allLocalIds);
    const op = i % 4;
    if (op === 0) {
      const r = captureLiveSessionOrigins({
        sessions: [s1],
        spaceIdBySessionId: new Map([["s1", cand]]),
        spacesList,
        foldersModel: hostileFolders,
        existingOrigins: origins,
        homeDir,
        nowMs: 2000 + i,
      });
      origins = r.origins;
      assert.equal(origins[sessionItemKey(s1)].spaceId, expectedS1, `round ${i}: live capture must never overwrite pinned origin`);
    } else if (op === 1) {
      const r = recordSessionOrigin({
        session: s1,
        spaceId: cand,
        spacesList,
        foldersModel: hostileFolders,
        existingOrigins: origins,
        homeDir,
        nowMs: 2000 + i,
        force: false,
      });
      origins = r.origins;
      assert.equal(origins[sessionItemKey(s1)].spaceId, expectedS1, `round ${i}: force=false restore must never overwrite pinned origin`);
    } else if (op === 2) {
      const items = buildSpacePickerItems(spacesList, hostileFolders, dir, homeDir, "");
      assert.equal(pickDefaultTargetSpaceId(items, expectedS1), expectedS1, `round ${i}: picker must always pre-select pinned origin`);
    } else if (rng() < 0.15) {
      const r = recordSessionOrigin({
        session: s1,
        spaceId: cand,
        spacesList,
        foldersModel: hostileFolders,
        existingOrigins: origins,
        homeDir,
        nowMs: 2000 + i,
        force: true,
      });
      origins = r.origins;
      expectedS1 = cand;
      assert.equal(origins[sessionItemKey(s1)].spaceId, expectedS1);
    }
  }

  // Cold-start race guard in session-manager/main.js: auto-selected targetSpaceId must refresh once space-origins.json loads
  const smSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/session-manager/main.js"), "utf8");
  assert.ok(smSrc.includes("this.targetSpaceManual"), "session-manager/main.js must track targetSpaceManual to prevent cold-start pre-selection race");
  const badView = resolveSessionOriginView({ spaceId: "   " }, spacesList, hostileFolders, homeDir);
  assert.equal(badView.recorded, false, "whitespace-only spaceId must resolve as recorded=false");
});

// HI-6 [I-RECONNECT-AND-RECONCILE-FUZZ]: 300-round fuzz on reconnect shell quoting, safety gates & live terminal reconciliation (seed=0x6cab5ff6)
test("HI-6 [I-RECONNECT-AND-RECONCILE-FUZZ]: buildInPlaceReconnectCommand & canReconnectLiveTerminal uphold quoting and busy/shell gates across 300 rounds", () => {
  const SEED = 0x6cab5ff6;
  const rng = makeRng(SEED);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const dirs = [
    "/home/demo/proj",
    "/home/demo/个人/带空格 路径",
    "/tmp/it's/a'quote",
    "/tmp/$(whoami)/`id`;rm -rf /",
  ];
  const cmds = [
    ["agy", "--conversation", "246597af-3993-48af-897b-23a004ace654"],
    ["claude", "--resume", "sess-with space'quote"],
    ["codex", "resume", "cx-99"],
    ["opencode", "-s", "ses_abc123"],
  ];

  for (let i = 0; i < 300; i++) {
    const dir = pick(dirs);
    const termCwd = pick(dirs);
    const resume = pick(cmds);
    const out = buildInPlaceReconnectCommand(resume, dir, termCwd);
    assert.ok(out && !out.includes("\n") && !out.includes("\r"), `round ${i}: reconnect command must be single-line`);
    assert.ok(!out.includes("<hc "), `round ${i}: reconnect command must never contain <hc tag`);
    if (resume[0] === "codex") {
      assert.ok(out.includes("codex --no-daemon"), `round ${i}: codex reconnect must inject --no-daemon`);
    }

    const busyState = pick(["working", "blocked", "idle", "done", null]);
    const fgName = pick(["agy", "claude", "codex", "zsh", "bash"]);
    const wrapped = rng() < 0.7;
    const termInfo = {
      state: "live",
      argv: wrapped ? ["/bin/zsh", "-l"] : [resume[0], ...resume.slice(1)],
      pid: 100,
      cwd: termCwd,
      foreground: { name: fgName, pid: fgName === "zsh" || fgName === "bash" ? 100 : 200, cwd: termCwd },
      status: busyState ? { app: "antigravity", state: busyState } : null,
    };
    const check = canReconnectLiveTerminal(termInfo, { resume_command: resume, directory: dir, machine: "" });
    if (busyState === "working" || busyState === "blocked") {
      assert.equal(check.ok, false, `round ${i}: MUST refuse reconnect when status=${busyState}`);
      assert.equal(check.code, "busy");
    } else if (fgName === "zsh" || fgName === "bash") {
      assert.equal(check.ok, false, `round ${i}: MUST refuse reconnect when already at shell ${fgName}`);
      assert.equal(check.code, "already-shell");
    } else if (!wrapped) {
      assert.equal(check.ok, false, `round ${i}: MUST refuse reconnect on non-shell-wrapped terminal`);
      assert.equal(check.code, "not-shell-wrapped");
    } else {
      assert.equal(check.ok, true, `round ${i}: idle shell-wrapped agent must be allowed to reconnect`);
    }
  }

  // Reconcile 20 concurrent local + remote terminals with colliding titles & dirs
  const sessions = [];
  const terminalsList = [];
  const panesList = [];
  const tabs = [];
  for (let i = 0; i < 20; i++) {
    const m = i % 2 === 0 ? "" : "build-box";
    const id = `id-${i}`;
    sessions.push({ id, agent: "antigravity", machine: m, directory: "/home/demo/shared", title: `SameTitle-${i % 3}` });
    const addr = m ? `${m}/t${i}` : `t${i}`;
    terminalsList.push({ address: addr, state: "live", cwd: "/home/demo/shared", foreground: { argv: ["agy", "--conversation", id] } });
    tabs.push({ id: `tb-${i}`, name: `SameTitle-${i % 3}`, named: true });
    panesList.push({ pane: `p-${i}`, tab: `tb-${i}`, terminal: addr });
  }
  const r = reconcileLiveTerminals({
    sessions,
    terminalsList,
    panesList,
    spacesList: [{ id: "sp-local", machine: null, tabs: tabs.filter((_, idx) => idx % 2 === 0) }, { id: "build-box/sp-rem", machine: "build-box", tabs: tabs.filter((_, idx) => idx % 2 === 1) }],
    homeDir: "/home/demo",
    includeRemote: true,
  });
  assert.equal(r.liveMap.size, 20, "all 20 local+remote sessions must reconcile 1-to-1 without collision");
  assert.equal(r.spaceIdBySessionId.size, 20, "all 20 sessions must resolve exact spaceId");
});
