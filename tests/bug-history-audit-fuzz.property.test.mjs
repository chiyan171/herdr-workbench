// Comprehensive behavioral adversarial fuzz test suite covering every bug class
// audited across git history (QuickJS fetch options, 1B true toggle, SSH BFS docs scan,
// HTML 1-RTT NUL protocol & path traversal, Git cross-machine SWR, porcelain v1/v2,
// session-manager non-resurrection, and mechanical lints).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  PANEL_TO_WIDE_KIND,
  TOOL_SPEC,
  WIDE_KIND_TO_PANEL,
  decidePanelAction,
  decideToolAction,
  findActiveWideKind,
  shouldAutoHidePanelOnTab,
} from "../overlay/mods/tabs-names/tab-tools.js";
import {
  IGNORE_DIRS as DOC_IGNORE_DIRS,
  REMOTE_MAX_DOCS,
  buildScanCommand,
  parseDocList,
} from "../overlay/mods/file-explorer/docs.js";
import { resolveProjectPath } from "../overlay/mods/file-editor/preview-core.js";
import {
  deserializeRepoSnapFromDisk,
  hydrateRepoSnap,
  resolveWorkspaceLocation,
  serializeRepoSnapForDisk,
} from "../overlay/mods/git-panel/git-state.js";
import {
  applySessionOverrides,
  detectLiveSessionIds,
  liveSessionKey,
  normalizeMachine,
  sessionItemKey,
} from "../overlay/mods/session-manager/core.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];
const readMod = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

function extractFunction(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `must locate ${signature}`);
  const bodyOpen = src.indexOf(") {", start);
  assert.ok(bodyOpen > start, `must locate ') {' for ${signature}`);
  let depth = 0, inBody = false, end = -1;
  for (let i = bodyOpen + 2; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") { depth++; inBody = true; }
    else if (ch === "}") {
      depth--;
      if (inBody && depth === 0) { end = i + 1; break; }
    }
  }
  assert.ok(end > start, `must find closing brace for ${signature}`);
  return src.slice(start, end);
}

// ---------------------------------------------------------------------------
// BH1: Herdr QuickJS fetchWithTimeout strict options + real timeout + zero unhandled rejections (500 fuzz rounds)
// ---------------------------------------------------------------------------
test("BH1: all QuickJS fetchWithTimeout helpers enforce strict ShellFetchOptions, fire real Promise.race timeouts, and prevent unhandled rejections across 500 fuzz rounds", async () => {
  const ALLOWED_KEYS = new Set(["method", "headers", "body"]);
  const rng = makeRng(0xfe7c01);

  const targets = [
    { rel: "overlay/mods/scheduler/main.js", hasClean: false, headersOnly: false },
    { rel: "overlay/mods/browser-annotator/main.js", hasClean: false, headersOnly: false },
    { rel: "overlay/mods/pane-names/main.js", hasClean: false, headersOnly: false },
    { rel: "overlay/mods/file-editor/preview.js", hasClean: true, headersOnly: false },
    { rel: "overlay/mods/docview/engine.js", hasClean: true, headersOnly: false },
    { rel: "overlay/mods/git-panel/forge-cli.js", hasClean: false, headersOnly: true },
  ];

  let unhandledCount = 0;
  const onUnhandled = () => { unhandledCount++; };
  process.on("unhandledRejection", onUnhandled);

  try {
    for (const t of targets) {
      const src = readMod(t.rel);
      const cleanFnSrc = t.hasClean ? extractFunction(src, "function cleanFetchInit(") : "";
      const fnSrc = extractFunction(src, "function fetchWithTimeout(");

      // Strict Herdr Rust-equivalent fetch mock: throws on ANY key outside { method, headers, body } or non-string header value
      let mode = "fast";
      const strictFetch = (url, opts) => {
        if (opts !== undefined) {
          assert.equal(typeof opts, "object", `${t.rel}: fetch opts must be object`);
          for (const k of Object.keys(opts)) {
            assert.ok(ALLOWED_KEYS.has(k), `${t.rel}: ILLEGAL fetch option '${k}' rejected by Herdr ShellFetchOptions`);
          }
          if (opts.headers !== undefined) {
            for (const [hk, hv] of Object.entries(opts.headers)) {
              assert.equal(typeof hv, "string", `${t.rel}: header '${hk}' must be string, got ${typeof hv}`);
            }
          }
        }
        if (mode === "fast") return Promise.resolve({ ok: true, status: 200, url });
        if (mode === "hang-reject") {
          return new Promise((_res, rej) => {
            setTimeout(() => rej(new Error("late network failure")), 18);
          });
        }
        return new Promise((res) => setTimeout(() => res({ ok: true, status: 200 }), 40));
      };

      const fetchWithTimeout = new Function("fetch", `${cleanFnSrc}\n${fnSrc}\nreturn fetchWithTimeout;`)(strictFetch);
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

      // 80 adversarial rounds per mod (~480 total)
      for (let i = 0; i < 80; i++) {
        mode = "fast";
        const hostileInit = t.headersOnly
          ? { Authorization: `Bearer tok_${i}`, "X-Num": i, "X-Null": null, "X-Undef": undefined }
          : {
            method: pick(rng, ["GET", "POST", undefined]),
            headers: { "X-Tok": `t${i}`, "X-Num": i, "X-Skip": undefined, "X-Null": null },
            body: rng() > 0.5 ? `{"i":${i}}` : undefined,
            timeout: 1234, // MUST be stripped!
            signal: { aborted: false }, // MUST be stripped!
            credentials: "include", // MUST be stripped!
            mode: "cors", // MUST be stripped!
          };
        const res = await fetchWithTimeout(`http://127.0.0.1:9999/t/${i}`, hostileInit, 200, sleep);
        assert.equal(res.ok, true);
      }

      // Real timeout firing + late rejection must NOT trigger unhandledRejection
      mode = "hang-reject";
      await assert.rejects(
        () => fetchWithTimeout("http://127.0.0.1:9999/hang", t.headersOnly ? { A: "1" } : { method: "GET" }, 5, sleep),
        /fetch timeout/,
        `${t.rel}: hung fetch must reject with timeout via Promise.race`,
      );
      await sleep(30); // let late rejection settle
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  // Also fuzz shared platform-runtime.js daemonFetch (strict ShellFetchOptions + Promise.race + zero unhandled rejections)
  {
    const prSrc = readMod("overlay/mods/file-editor/platform-runtime.js");
    const dfSrc = extractFunction(prSrc, "export async function daemonFetch(").replace(/^export\s+/, "");
    const baseSrc = "const daemonBaseUrl = (st) => `http://${st?.host || '127.0.0.1'}:${st?.port}`; const isWinPlatform = () => false;";
    let mode = "fast";
    const strictFetch = (url, opts) => {
      if (opts !== undefined) {
        for (const k of Object.keys(opts)) assert.ok(ALLOWED_KEYS.has(k), `platform-runtime.js daemonFetch: ILLEGAL fetch option '${k}'`);
        if (opts.headers !== undefined) {
          for (const [hk, hv] of Object.entries(opts.headers)) assert.equal(typeof hv, "string", `platform-runtime.js daemonFetch: header '${hk}' must be string`);
        }
      }
      if (mode === "fast") return Promise.resolve({ ok: true, status: 200, url });
      return new Promise((_res, rej) => setTimeout(() => rej(new Error("late network failure")), 18));
    };
    const daemonFetch = new Function("fetch", `${baseSrc}\n${dfSrc}\nreturn daemonFetch;`)(strictFetch);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 80; i++) {
      mode = "fast";
      const res = await daemonFetch(
        { host: "127.0.0.1", port: 9999 },
        `/p/${i}`,
        { method: pick(rng, ["GET", "POST", undefined]), headers: { "X-Tok": `t${i}`, "X-Num": i, "X-Null": null }, body: i % 2 ? `{"i":${i}}` : undefined, timeout: 999, credentials: "include" },
        { timeoutMs: 200, sleepFn: sleep, platform: "macos" },
      );
      assert.equal(res.ok, true);
    }
    mode = "hang-reject";
    await assert.rejects(
      () => daemonFetch({ host: "127.0.0.1", port: 9999 }, "/hang", { method: "GET" }, { timeoutMs: 5, sleepFn: sleep, platform: "macos" }),
      /fetch timeout/,
    );
    await sleep(30);
  }
  assert.equal(unhandledCount, 0, "post-timeout fetch rejection must NEVER cause unhandledRejection");

  // Verify callers actually thread sleepFn / cx (no dead timeout race)
  assert.match(readMod("overlay/mods/scheduler/main.js"), /(?:fetchWithTimeout\([^)]*3000,\s*sleepFn\)|schedRpcOpts\(sleepFn,\s*3000\))/);
  assert.match(readMod("overlay/mods/scheduler/main.js"), /(?:fetchWithTimeout\([^)]*5000,\s*sleepFn\)|schedRpcOpts\(sleepFn,\s*5000\))/);
  assert.match(readMod("overlay/mods/browser-annotator/main.js"), /(?:fetchWithTimeout\([^)]*3000,\s*sleepFn\)|annRpcOpts\(sleepFn,\s*3000\))/);
  assert.match(readMod("overlay/mods/browser-annotator/main.js"), /(?:fetchWithTimeout\([^)]*5000,\s*sleepFn\)|annRpcOpts\(sleepFn,\s*(?:5000|timeoutMs)\))/);
  assert.match(readMod("overlay/mods/docview/engine.js"), /(?:fetchWithTimeout\([\s\S]{0,260}?(?:15000|timeoutMs),\s*sleepFn\)|dvRpcOpts\(sleepFn,\s*timeoutMs\))/);
  assert.match(readMod("overlay/mods/pane-names/main.js"), /(?:fetchWithTimeout\([\s\S]{0,260}?5000,\s*cx\)|_rpcOpts\(cx,\s*5000\))/);
});

// ---------------------------------------------------------------------------
// BH2: tabs-names 1B True Toggle + Single-Surface Exclusivity + Sole-Tab Safety (1,000 fuzz steps)
// ---------------------------------------------------------------------------
test("BH2: tabs-names 1B toggle closes active wide tab, focuses background wide tab, toggles sidebars, and never opens duplicate surfaces across 1,000 fuzz steps", () => {
  const rng = makeRng(0x1b7099);
  const exclusivePanels = ["sessions", "prompts", "scheduler", "git", "browser"];
  const exclusiveKinds = ["sessions", "prompts", "scheduler", "git", "browser"];

  let nextId = 2;
  const space = { id: "sp-1", tabs: [{ id: "tab-term" }] };
  let selectedTabId = "tab-term";
  let activePanel = null;
  let lastReturnTab = "tab-term";
  const panesByTab = new Map([["tab-term", [{ id: "p-term", tab: "tab-term", mod: null }]]]);
  const toolTabs = {};
  const fileTabs = {};

  for (let step = 0; step < 1000; step++) {
    const r = rng();
    if (r < 0.45) {
      const panelId = rng() < 0.12 ? "files" : pick(rng, exclusivePanels);
      const slot = panelId === "git" ? "changes" : panelId;
      const wideKind = PANEL_TO_WIDE_KIND[slot] ?? null;
      const existingWide = wideKind ? toolTabs[`${space.id}\n${wideKind}`] ?? null : null;

      const dec = decidePanelAction({
        panelId, activePanel, space, selectedTabId, panesByTab, fileTabs, toolTabs, lastReturnTab,
      });

      if (existingWide) {
        if (existingWide === selectedTabId) {
          assert.equal(dec.action, "close-wide", `step=${step}: active wide ${panelId} MUST close-wide on click (1B)`);
          assert.equal(dec.tabId, existingWide);
          space.tabs = space.tabs.filter((t) => t.id !== dec.tabId);
          panesByTab.delete(dec.tabId);
          delete toolTabs[`${space.id}\n${wideKind}`];
          if (!space.tabs.length) {
            const nt = `tab-term-${nextId++}`;
            space.tabs.push({ id: nt });
            panesByTab.set(nt, [{ id: `p-${nt}`, tab: nt, mod: null }]);
            selectedTabId = nt;
          } else {
            selectedTabId = dec.backTabId ?? space.tabs[0].id;
          }
        } else {
          assert.equal(dec.action, "select", `step=${step}: background wide ${panelId} MUST focus first (1B)`);
          selectedTabId = dec.tabId;
        }
        if (dec.closePanel) activePanel = null;
      } else if (dec.action === "leave-wide-and-show-panel") {
        // 3A strict 5-module mutex: exits active wide module to working terminal before opening target sidebar
        selectedTabId = dec.backTabId ?? space.tabs[0].id;
        activePanel = dec.panelId;
      } else if (activePanel === slot) {
        assert.equal(dec.action, "hide-panel");
        activePanel = null;
      } else {
        assert.equal(dec.action, "show-panel");
        activePanel = dec.panelId;
      }
    } else if (r < 0.8) {
      const kind = rng() < 0.15 ? "editor" : pick(rng, exclusiveKinds);
      const cmd = rng() < 0.55 ? "open" : "toggle";
      const dec = decideToolAction({
        kind, space, selectedTabId, panesByTab, allPanes: [...panesByTab.values()].flat(),
        focus: { tab: selectedTabId, pane: panesByTab.get(selectedTabId)?.[0]?.id ?? null },
        fileTabs, toolTabs, lastReturnTab, command: cmd, now: 5000 + step * 30,
      });
      const matchPanel = WIDE_KIND_TO_PANEL[kind];
      if (matchPanel && (dec.action === "select" || dec.action === "create" || dec.action === "focus") && activePanel === matchPanel) {
        activePanel = null;
      }
      if (dec.action === "select") selectedTabId = dec.tabId;
      else if (dec.action === "close-wide") {
        space.tabs = space.tabs.filter((t) => t.id !== dec.tabId);
        panesByTab.delete(dec.tabId);
        delete toolTabs[`${space.id}\n${kind}`];
        if (!space.tabs.length) {
          const nt = `tab-term-${nextId++}`;
          space.tabs.push({ id: nt });
          panesByTab.set(nt, [{ id: `p-${nt}`, tab: nt, mod: null }]);
          selectedTabId = nt;
        } else {
          selectedTabId = dec.backTabId ?? space.tabs[0].id;
        }
      } else if (dec.action === "create") {
        const tid = `tab-w-${nextId++}`;
        space.tabs.push({ id: tid });
        panesByTab.set(tid, [{ id: `p-${tid}`, tab: tid, mod: TOOL_SPEC[kind].mod }]);
        toolTabs[`${space.id}\n${kind}`] = tid;
        selectedTabId = tid;
      }
    } else {
      const pickTab = pick(rng, space.tabs);
      selectedTabId = pickTab.id;
      if (!Object.values(toolTabs).includes(pickTab.id)) lastReturnTab = pickTab.id;
    }

    if (shouldAutoHidePanelOnTab({ activePanel, space, selectedTabId, panesByTab, fileTabs, toolTabs })) {
      activePanel = null;
    }
    const activeWide = findActiveWideKind(space, selectedTabId, panesByTab, fileTabs, toolTabs);
    if (activeWide && activePanel) {
      assert.notEqual(activePanel, activeWide.panelSlot, `step=${step}: duplicate sidebar ${activePanel} + wide ${activeWide.kind}`);
    }
    assert.ok(space.tabs.length >= 1, "Space must never become empty after close-wide");
  }
});

// ---------------------------------------------------------------------------
// BH3: file-explorer/docs.js Real Python3 BFS Execution on Adversarial Tree + 500 parseDocList Fuzz Rounds
// ---------------------------------------------------------------------------
test("BH3: remote BFS docs scanner executes cleanly on adversarial filesystem tree (symlinks, noise dirs, maxDepth, CJK, 0-byte, Office locks) + 500 parseDocList fuzz inputs", { skip: process.platform === "win32" && "POSIX sh remote script" }, () => {
  const cmd = buildScanCommand(50, { remote: true, maxDepth: 3 });
  // Must NOT contain Python 3.9 illegal backslash inside f-string {...}
  assert.equal(/f"[^"]*\{[^}]*\\[^}]*\}/.test(cmd), false, "Python 3.9 rejects backslashes inside f-string {...}");
  assert.equal(cmd.includes("sys.stdin.buffer.read()"), false, "must never buffer unbounded find stdout");
  assert.ok(cmd.includes('encode("utf-8","replace")'), "must guard against non-UTF-8 surrogate filenames");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-bh3-"));
  try {
    const mk = (rel, content = "x") => {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };
    // Valid user docs (depth <= 3)
    mk("README.md", "# root");
    mk("docs/报告 (最终版).pdf", "%PDF-1.4");
    mk("docs/empty.html", "");
    mk("docs/sub/INDEX.HTML", "<h1>hi</h1>");
    mk("docs/quote's file.csv", "a,b\n1,2\n");
    // Must be EXCLUDED:
    mk("docs/~$secret.docx", "lock");
    mk("Library/Application Support/Google/Chrome/ext.html", "<p>noise</p>");
    mk("third_party/pdfium/footer.html", "<p>noise</p>");
    mk("Pods/Spec/readme.md", "noise");
    mk(".nvm/versions/readme.md", "noise");
    mk(".hidden_top/secret.md", "noise");
    mk("d1/d2/d3/d4/too_deep.md", "too deep for maxDepth=3");
    // Symlink loop + broken symlink
    fs.symlinkSync(tmp, path.join(tmp, "docs/loop_dir"));
    fs.symlinkSync("/nonexistent/target.md", path.join(tmp, "docs/broken.md"));

    const stdout = execFileSync("sh", ["-c", cmd], { cwd: tmp, encoding: "utf8", timeout: 5000 });
    const parsed = parseDocList(stdout, 50);
    const paths = new Set(parsed.items.map((x) => x.path));

    for (const want of ["README.md", "docs/报告 (最终版).pdf", "docs/empty.html", "docs/sub/INDEX.HTML", "docs/quote's file.csv"]) {
      assert.ok(paths.has(want), `expected valid doc ${want} in scan output, got ${JSON.stringify([...paths])}`);
    }
    for (const bad of [
      "docs/~$secret.docx",
      "Library/Application Support/Google/Chrome/ext.html",
      "third_party/pdfium/footer.html",
      "Pods/Spec/readme.md",
      ".nvm/versions/readme.md",
      ".hidden_top/secret.md",
      "d1/d2/d3/d4/too_deep.md",
      "docs/broken.md",
    ]) {
      assert.equal(paths.has(bad), false, `noise/excluded file ${bad} must NEVER appear`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 500 randomized parseDocList fuzz rounds
  const rng = makeRng(0xd0c500);
  for (let i = 0; i < 500; i++) {
    const cap = 1 + (i % 12);
    const lines = [];
    for (let j = 0; j < cap + 5; j++) {
      const mtime = rng() > 0.2 ? String(1700000000 + j) : "NaN";
      const size = rng() > 0.2 ? String(j * 17) : "-5";
      const ext = pick(rng, ["md", "html", "pdf", "csv", "png", "docx", "exe", "bin"]);
      const p = rng() > 0.3 ? `./dir_${j % 4}/f_${j}\tpart.${ext}` : `plain_${j}.${ext}`;
      lines.push(`${mtime}\t${size}\t${p}`);
    }
    const raw = rng() > 0.5 ? lines.join("\0") + "\0" : lines.join("\n");
    const res = parseDocList(raw, cap);
    assert.ok(res.items.length <= cap, "parseDocList must never exceed maxDocs cap");
    const seen = new Set();
    for (const it of res.items) {
      assert.equal(seen.has(it.path), false, "parseDocList must deduplicate paths");
      seen.add(it.path);
      assert.ok(it.mtime >= 0 && Number.isFinite(it.mtime));
      assert.ok(it.size >= 0 && Number.isFinite(it.size));
    }
  }
});

// ---------------------------------------------------------------------------
// BH4: html-daemon.mjs 1-RTT NUL-Delimited Protocol & resolveProjectPath Traversal Fuzz (500 rounds)
// ---------------------------------------------------------------------------
test("BH4: html-daemon REMOTE_META_AND_BODY NUL protocol handles 0-byte, fake markers, spaces/CJK & resolveProjectPath blocks 500 traversal attacks", { skip: process.platform === "win32" && "POSIX sh remote script" }, () => {
  const rng = makeRng(0x47a104);
  const root = "/home/dev/project";
  const attacks = [
    "../etc/passwd",
    "../../secret.env",
    "sub/../../outside.html",
    "/etc/passwd",
    "a/%2e%2e/%2e%2e/etc/hosts",
    "bad\0null.html",
    "..\\..\\windows\\win.ini",
  ];
  for (let i = 0; i < 500; i++) {
    if (rng() < 0.6) {
      const atk = pick(rng, attacks);
      const out = resolveProjectPath(root, atk);
      if (out !== null) {
        assert.ok(out === root || out.startsWith(`${root}/`), `traversal escaped root: ${atk} -> ${out}`);
      }
    } else {
      const safe = `assets/dir_${i % 5}/file_${i}.html`;
      const out = resolveProjectPath(root, safe);
      assert.equal(out, `${root}/${safe}`);
    }
  }

  // Test ACTUAL REMOTE_META_AND_BODY shell snippet from html-daemon.mjs
  const hdSrc = readMod("overlay/mods/file-editor/html-daemon.mjs");
  const m = hdSrc.match(/const REMOTE_META_AND_BODY = '([^']+)';/);
  assert.ok(m, "must extract REMOTE_META_AND_BODY from html-daemon.mjs");
  const script = m[1].replace(/\\\\/g, "\\");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-bh4-"));
  try {
    const cases = [
      { name: "empty.html", content: "" },
      { name: "中文 报告 (1).html", content: "<h1>OK</h1>" },
      { name: "fake-marker.html", content: "before\n---HERDR-BODY---\n\0---HERDR-BODY---\0after" },
    ];
    const marker = Buffer.from("\0---HERDR-BODY---\0", "utf8");
    for (const c of cases) {
      const fp = path.join(tmp, c.name);
      fs.writeFileSync(fp, c.content, "utf8");
      const buf = execFileSync("sh", ["-c", script, "html-meta", fp, "1", "8388608"]);
      const idx = buf.indexOf(marker);
      assert.ok(idx > 0, `NUL marker must be present for ${c.name}`);
      const head = buf.subarray(0, idx).toString("utf8").split("\0");
      assert.equal(head.length, 2, `header must have exactly [realpath, root] for ${c.name}`);
      assert.equal(head[0], fs.realpathSync(fp));
      const body = buf.subarray(idx + marker.length).toString("utf8");
      assert.equal(body, c.content, `body round-trip mismatch for ${c.name}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// BH5: git-panel Mod-Pane Cross-Machine Isolation + SWR Map/Set + Non-Repo 1-RTT (500 rounds)
// ---------------------------------------------------------------------------
test("BH5: git-panel never leaks stale focused.cwd on mod panes, preserves SWR Map/Set, and skips duplicate SSH probe on non-repo", () => {
  const rng = makeRng(0x617b5);
  const machines = [null, "remote-a", "remote-b", "remote-c"];
  for (let i = 0; i < 500; i++) {
    const spM = pick(rng, machines);
    const otherM = pick(rng, machines.filter((m) => m !== spM));
    const spDir = spM ? `/srv/${spM}/work-${i % 4}` : `/home/dev/local-${i % 4}`;
    const badDir = otherM ? `/srv/${otherM}/bad-${i}` : `/home/dev/bad-${i}`;
    const space = { id: `sp-${i}`, machine: spM, folder: spDir, tabs: [{ id: "t-mod" }, { id: "t-term" }] };
    const allPanes = [
      { pane: "p-mod", tab: "t-mod", mod: "git-panel", cwd: null },
      { pane: "p-term", tab: "t-term", mod: null, cwd: spDir },
    ];
    const loc = resolveWorkspaceLocation({
      space,
      allPanes,
      focused: { pane: "p-mod", tab: "t-mod", cwd: badDir },
      heldByTab: new Map([["t-mod", { cwd: badDir, on: otherM }]]),
      heldBySpace: new Map([[space.id, { cwd: badDir, on: otherM }]]),
    });
    assert.equal(loc.on, spM);
    assert.equal(loc.cwd, spDir, "mod pane must NEVER adopt stale cross-machine focused.cwd");

    const snap = {
      root: spDir, on: spM, common: `${spDir}/.git`,
      status: { staged: [{ path: `s${i}.js` }], unstaged: [] },
      commits: [{ sha: `c${i}`, msg: "m" }],
      pills: new Map([[`c${i}`, [{ name: "main" }]]]),
    };
    const roundTrip = deserializeRepoSnapFromDisk(JSON.parse(JSON.stringify(serializeRepoSnapForDisk(snap))));
    assert.ok(roundTrip.pills instanceof Map && roundTrip.pills.size === 1);
    const tgt = {};
    assert.equal(hydrateRepoSnap(tgt, roundTrip), true);
    assert.ok(tgt.stagedSet instanceof Set && tgt.stagedSet.has(`s${i}.js`));
  }
  // Verify byte-budgeted partialStatus/partialRefs disk snapshot hydration safety
  const hugeDirty = Array.from({ length: 3000 }, (_, k) => ({ path: `packages/deep/module-${k}/very-long-filename-${k}.ts`, mark: "M" }));
  const hugeRefs = Array.from({ length: 1500 }, (_, k) => ({ name: `feature/long-branch-name-${k}`, sha: String(k).padStart(40, "b") }));
  const trimmed = serializeRepoSnapForDisk({
    root: "/remote/mega",
    on: "host-x",
    common: "/remote/mega/.git",
    status: { branch: "main", oid: "a".repeat(40), staged: hugeDirty, unstaged: hugeDirty },
    heads: hugeRefs,
    remotes: hugeRefs,
    commits: [{ sha: "WORK", parents: ["a".repeat(40)] }, ...Array.from({ length: 250 }, (_, k) => ({ sha: String(k).padStart(40, "c"), parents: [], subject: `c${k}` }))],
    pills: new Map(),
    stamp: "s-orig",
    remoteSig: "sig-orig",
  });
  const trimmedBytes = Buffer.byteLength(JSON.stringify(trimmed), "utf8");
  assert.ok(trimmedBytes <= 180 * 1024, `disk snap must obey <=180KB budget, got ${trimmedBytes}B`);
  assert.equal(trimmed.partialStatus, true);
  assert.equal(trimmed.partialRefs, true);
  const hydTrimmed = {};
  assert.equal(hydrateRepoSnap(hydTrimmed, deserializeRepoSnapFromDisk(JSON.parse(JSON.stringify(trimmed)))), true);
  assert.equal(hydTrimmed.stagedSet.size, 0, "partialStatus hydration must not synthesize misleading complete stagedSet");
  assert.equal(hydTrimmed.stamp, null, "partialRefs hydration must clear stamp so next live read refreshes refs");
  assert.equal(hydTrimmed.remoteSig, "", "partialRefs hydration must clear remoteSig");
  // Verify confirmed non-repo 1-RTT skip (while subcmd_error/retry preserve graph)
  const gp = readMod("overlay/mods/git-panel/main.js");
  assert.match(gp, /\} else if \(snap\.reason === "not_repo"\) \{\s*usedRemoteBatch = true;\s*at = null;\s*\}/);
  assert.match(gp, /\} else if \(snap\.reason === "retry"\) \{/);
  assert.match(gp, /\} else if \(snap\.reason === "subcmd_error"\) \{/);
});

// ---------------------------------------------------------------------------
// BH6: file-explorer gitMarks Porcelain v1/v2 Dual Parser Fuzz (500 rounds)
// ---------------------------------------------------------------------------
test("BH6: file-explorer gitMarks parses 500 adversarial porcelain v1 & v2 streams without rename origPath leaks", () => {
  const feSrc = readMod("overlay/mods/file-explorer/main.js");
  const start = feSrc.indexOf("function gitMarks(");
  const end = feSrc.indexOf("\nconst EMPTY_GIT", start + 1);
  const opsStub = {
    under: (r, rel) => `${r.replace(/\/$/, "")}/${rel.replace(/^\//, "")}`,
    parent: (p) => { const i = p.lastIndexOf("/"); return i > 0 ? p.slice(0, i) : "/"; },
  };
  const gitMarks = new Function("ops", "TOTAL", "mix", `return (${feSrc.slice(start, end)});`)(opsStub, 5000, (a, b) => a || b);

  const rng = makeRng(0x902c06);
  for (let i = 0; i < 500; i++) {
    const newP = `dir/中文 文件_${i}.js`;
    const origP = `old/orig_${i}.js`;
    const raw = [
      `1 .M N... 100644 100644 100644 aaa bbb ${newP}`,
      `2 R. N... 100644 100644 100644 aaa bbb R100 dir/ren_${i}.js`,
      origP,
      `u UU N... 100644 100644 100644 100644 a b c dir/conf_${i}.js`,
      `? dir/new_${i}.md`,
      `! dist_${i}/`,
      "",
    ].join("\0");
    const res = gitMarks(rng() > 0.5 ? raw : { code: 0, stdout: raw }, "/repo");
    assert.equal(res.marks[`/repo/${newP}`]?.mark, "M");
    assert.equal(res.marks[`/repo/dir/ren_${i}.js`]?.mark, "M");
    assert.equal(res.marks[`/repo/${origP}`], undefined, "origPath must never leak");
    assert.equal(res.marks[`/repo/dir/conf_${i}.js`]?.mark, "U");
    assert.equal(res.marks[`/repo/dir/new_${i}.md`]?.mark, "A");
    assert.ok(res.ignored.has(`/repo/dist_${i}`));
  }
});

// ---------------------------------------------------------------------------
// BH7: session-manager Delete Non-Resurrection + Rename Live-Link Fuzz (500 rounds)
// ---------------------------------------------------------------------------
test("BH7: session-manager syncByMachineCache prevents resurrection & rename preserves live terminal links across 500 rounds", () => {
  const smSrc = readMod("overlay/mods/session-manager/main.js");
  const m1 = smSrc.indexOf("function mergeMachineCaches()");
  const m2 = smSrc.indexOf("\nfunction detailCacheKey", m1);
  const s1 = smSrc.indexOf("function syncByMachineCache(");
  const s2 = smSrc.indexOf("\nfunction activeSpaceFolder", s1);
  const cacheState = { sessions: [], byMachine: new Map() };
  const h = new Function("cacheState", "normalizeMachine", `${smSrc.slice(m1, m2)}\n${smSrc.slice(s1, s2)}\nreturn { mergeMachineCaches, syncByMachineCache };`)(cacheState, normalizeMachine);

  const rng = makeRng(0x5e5507);
  let sessions = Array.from({ length: 40 }, (_, i) => ({
    id: `sid-${i}`, agent: pick(rng, ["claude", "codex", "antigravity"]),
    machine: pick(rng, ["", "remote-a", "remote-b"]), title: `T${i}`,
    directory: `/home/dev/p${i % 4}`, timestamp: new Date(1796800000000 - i * 1000).toISOString(),
  }));
  h.syncByMachineCache(sessions);
  const deleted = new Set();
  for (let i = 0; i < 500; i++) {
    if (rng() < 0.5 && sessions.length > 4) {
      const rm = sessions.splice(Math.floor(rng() * sessions.length), 1)[0];
      deleted.add(sessionItemKey(rm));
      h.syncByMachineCache(sessions);
    } else {
      const merged = h.mergeMachineCaches();
      for (const s of merged) assert.equal(deleted.has(sessionItemKey(s)), false);
      sessions = merged.slice();
    }
  }
  const sid = "01a23b39-bd70-7f80-9124-000000000001";
  const base = [{ id: sid, agent: "codex", machine: "", title: "Old", directory: "/home/dev/p0" }];
  const { sessions: renamed } = applySessionOverrides(base, { titles: { [sessionItemKey(base[0])]: "新标题 [v2]" } });
  assert.equal(renamed[0].id, sid);
  const live = detectLiveSessionIds([{ address: "t1", foreground: { name: "codex", argv: ["codex", "resume", sid] }, state: "live" }], new Set([sid]));
  assert.ok(live.has(liveSessionKey("", sid)));
});

// ---------------------------------------------------------------------------
// BH8: Cross-Mod Mechanical Contracts (byte-identical tab-tools + double-click guard)
// ---------------------------------------------------------------------------
test("BH8: tab-tools.js stays byte-identical across tabs-names & pane-names and closeWideTab guards rapid double-click", () => {
  assert.equal(
    readMod("overlay/mods/tabs-names/tab-tools.js"),
    readMod("overlay/mods/pane-names/tab-tools.js"),
    "tab-tools.js must remain byte-identical across tabs-names and pane-names",
  );
  assert.match(readMod("overlay/mods/tabs-names/main.js"), /_closingWideTabs/,
    "tabs-names closeWideTab must guard against rapid double-click on single-tab Spaces");
});
