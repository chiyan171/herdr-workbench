// Unit and property tests for static lint rules in scripts/lint-invariants.mjs
// (LINT-JSON-1, LINT-SUBPROC-1, LINT-SUBPROC-2) and ratchet integrity.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LEGACY_MJS_SUBPROC_TIMEOUT_RATCHET,
  LEGACY_UNGUARDED_JSON_PARSE_RATCHET,
  checkDaemonRetryInvariants,
  checkFetchTimeoutGuards,
  checkInstallScriptInvariants,
  checkMjsSubprocessCalls,
  checkNextCommandGuards,
  checkRenderStateCreation,
  checkUnguardedJsonParse,
  checkUnguardedRenderSpawn,
  checkVirtualListInlineHandlers,
  checkWebViewerHostInvariants,
  findUnguardedJsonParse,
  runLint,
} from "../scripts/lint-invariants.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("LINT-JSON-1: passes guarded JSON.parse, deep-clone idiom, comments, and strings", () => {
  const safeSrc = `
    // JSON.parse(commentedOut)
    /* JSON.parse(blockCommented) */
    const s = "JSON.parse(inString)";
    const t = \`JSON.parse(inTemplate)\`;
    const re = /[{}"']/g;
    function load(raw, obj) {
      const cloned = JSON.parse(JSON.stringify(obj));
      try {
        if (raw) {
          return JSON.parse(raw);
        }
      } catch {
        return cloned;
      }
      return null;
    }
  `;
  const violations = checkUnguardedJsonParse(safeSrc, "overlay/mods/test-mod/main.js", {});
  assert.deepEqual(violations, []);
});

test("LINT-JSON-1: rejects unguarded JSON.parse outside try, inside catch/finally, and inside template expressions", () => {
  const badSrc = `
    function a(stdout) {
      return JSON.parse(stdout);
    }
    function b(raw, bak) {
      try {
        return JSON.parse(raw);
      } catch {
        return JSON.parse(bak);
      } finally {
        const x = JSON.parse("{}");
      }
    }
    function c(raw) {
      return \`val=\${JSON.parse(raw)}\`;
    }
  `;
  const violations = checkUnguardedJsonParse(badSrc, "overlay/mods/test-mod/main.js", {});
  assert.equal(violations.length, 4, `expected 4 violations, got ${JSON.stringify(violations)}`);
  for (const v of violations) {
    assert.equal(v.rule, "LINT-JSON-1");
    assert.match(v.msg, /try \{ JSON\.parse\(\.\.\.\) \} catch/);
  }
});

test("LINT-JSON-1: ratchet freezes legacy count and blocks any newly added unguarded JSON.parse", () => {
  const rel = "overlay/mods/legacy-mod/main.js";
  const ratchet = { [rel]: 1 };
  const oneCall = `const a = JSON.parse(raw);`;
  const twoCalls = `const a = JSON.parse(raw);\nconst b = JSON.parse(raw2);`;

  assert.deepEqual(checkUnguardedJsonParse(oneCall, rel, ratchet), []);
  const res = checkUnguardedJsonParse(twoCalls, rel, ratchet);
  assert.equal(res.length, 1);
  assert.equal(res[0].rule, "LINT-JSON-1");
  assert.match(res[0].msg, /ratchet baseline: 1, found: 2/);
});

test("LINT-JSON-1 property: ratchet table matches exact current legacy counts with zero stale entries", () => {
  for (const [rel, expectedCount] of Object.entries(LEGACY_UNGUARDED_JSON_PARSE_RATCHET)) {
    const abs = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(abs), `ratchet references missing file: ${rel}`);
    const src = fs.readFileSync(abs, "utf8");
    const actual = findUnguardedJsonParse(src).length;
    assert.equal(actual, expectedCount, `ratchet drift for ${rel}: expected ${expectedCount}, found ${actual}`);
  }
});

test("LINT-SUBPROC-1: passes subprocess calls with explicit or shorthand timeout and ignores RegExp.exec", () => {
  const safeSrc = `
    import { execFileSync, execSync, spawnSync, execFile, exec } from "node:child_process";
    export function run(args, timeout) {
      const m = /^foo/.exec("foobar");
      execFileSync("git", ["status"], { encoding: "utf8", timeout: 5000 });
      spawnSync("hc", args, { encoding: "utf8", timeout, env: process.env });
      execSync("ls -la", { timeout: 3000 });
      execFile("git", ["log"], { timeout: 4000 }, () => {});
      exec("echo ok", { timeout: 1000 }, () => {});
      return m;
    }
  `;
  const violations = checkMjsSubprocessCalls(safeSrc, "overlay/mods/test-mod/helper.mjs", {});
  assert.deepEqual(violations, []);
});

test("LINT-SUBPROC-1: rejects missing timeout even when '--timeout' appears in args array", () => {
  const badSrc = `
    import { execFileSync, execSync, spawnSync, execFile, exec } from "node:child_process";
    export function run(args) {
      execFileSync("which", ["chrome"], { encoding: "utf8" });
      execFileSync("hc", ["exec", "--timeout", "8"], { maxBuffer: 4096 });
      execFileSync("git", ["status"]);
      spawnSync("rg", args, { cwd: "/tmp" });
      execSync("ls");
      exec("echo hi", (err, out) => out);
      execFile("git", ["status"], (err, out) => out);
    }
  `;
  const violations = checkMjsSubprocessCalls(badSrc, "overlay/mods/test-mod/helper.mjs", {});
  assert.equal(violations.length, 7, `expected 7 violations, got ${JSON.stringify(violations)}`);
  for (const v of violations) {
    assert.equal(v.rule, "LINT-SUBPROC-1");
    assert.match(v.msg, /timeout: 5000/);
  }
});

test("LINT-SUBPROC-1: ratchet freezes legacy count and blocks newly added timeout-less subprocess calls", () => {
  const rel = "overlay/mods/legacy-mod/helper.mjs";
  const ratchet = { [rel]: 1 };
  const oneCall = `
    import { execFileSync } from "node:child_process";
    execFileSync("which", ["rg"], { encoding: "utf8" });
  `;
  const twoCalls = `
    import { execFileSync } from "node:child_process";
    execFileSync("which", ["rg"], { encoding: "utf8" });
    execFileSync("which", ["git"], { encoding: "utf8" });
  `;
  assert.deepEqual(checkMjsSubprocessCalls(oneCall, rel, ratchet), []);
  const res = checkMjsSubprocessCalls(twoCalls, rel, ratchet);
  assert.equal(res.length, 1);
  assert.equal(res[0].rule, "LINT-SUBPROC-1");
  assert.match(res[0].msg, /ratchet baseline: 1, found: 2/);
});

test("LINT-SUBPROC-1 property: ratchet table matches exact current legacy counts with zero stale entries", () => {
  for (const [rel, expectedCount] of Object.entries(LEGACY_MJS_SUBPROC_TIMEOUT_RATCHET)) {
    const abs = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(abs), `ratchet references missing file: ${rel}`);
    const src = fs.readFileSync(abs, "utf8");
    const actual = checkMjsSubprocessCalls(src, rel, {}).filter((v) => v.rule === "LINT-SUBPROC-1").length;
    assert.equal(actual, expectedCount, `ratchet drift for ${rel}: expected ${expectedCount}, found ${actual}`);
  }
});

test("LINT-SUBPROC-2: rejects unsupported { stdin } in .mjs child_process calls and passes { input } / { stdio }", () => {
  const safeSrc = `
    import { execFileSync, spawnSync, spawn } from "node:child_process";
    execFileSync("cat", [], { input: "ok", timeout: 3000 });
    spawnSync("cat", [], { stdio: ["pipe", "pipe", "ignore"], timeout: 3000 });
    spawn("cat", [], { stdio: ["pipe", "pipe", "pipe"] });
  `;
  assert.deepEqual(checkMjsSubprocessCalls(safeSrc, "overlay/mods/test-mod/helper.mjs", {}), []);

  const badSrc = `
    import { execFileSync, spawnSync, spawn, exec } from "node:child_process";
    const stdin = "payload";
    execFileSync("cat", [], { stdin: "hello", timeout: 3000 });
    spawnSync("cat", [], { stdin, timeout: 3000 });
    spawn("cat", [], { stdin: "pipe" });
    exec("cat", { stdin: "data", timeout: 3000 }, () => {});
  `;
  const violations = checkMjsSubprocessCalls(badSrc, "overlay/mods/test-mod/helper.mjs", {});
  assert.equal(violations.length, 4, `expected 4 violations, got ${JSON.stringify(violations)}`);
  for (const v of violations) {
    assert.equal(v.rule, "LINT-SUBPROC-2");
    assert.match(v.msg, /\{ input: data \}/);
  }
});

test("LINT-GPUI-8: blocks direct and transitive InputState/TextareaState/EditorState.new() during render() while allowing init/on_click/spawn", () => {
  const safeSrc = `
export default class SafeView extends View {
  init(cx) {
    this.inp = InputState.new({ placeholder: "ok" });
  }
  makeDynamic() {
    return TextareaState.new({ rows: 2 });
  }
  render(cx) {
    return div()
      .on_click(() => { this.dyn = this.makeDynamic(); InputState.new({}); })
      .child(cx.spawn(async () => { this.ed = EditorState.new({}); }));
  }
}
`;
  assert.deepEqual(checkRenderStateCreation(safeSrc, "overlay/mods/test/safe.js"), []);

  const badSrc = `
export default class BadView extends View {
  ensureVarInput(name) {
    return InputState.new({ placeholder: name });
  }
  detailPanel() {
    return this.ensureVarInput("repo");
  }
  render(cx) {
    return this.detailPanel();
  }
}
`;
  const v = checkRenderStateCreation(badSrc, "overlay/mods/test/bad.js");
  assert.equal(v.length, 1);
  assert.equal(v[0].rule, "LINT-GPUI-8");
  assert.match(v[0].msg, /render -> detailPanel -> ensureVarInput/);

  // Regression guard for ScrollHandle.new() / VirtualListScrollHandle.new() called transitively during render()
  const badScrollSrc = `
export default class BadScrollView extends View {
  ensureDocViewSession() {
    return { a: ScrollHandle.new(), b: VirtualListScrollHandle.new() };
  }
  renderEmbeddedDocView() {
    return this.ensureDocViewSession();
  }
  render(cx) {
    return this.renderEmbeddedDocView();
  }
}
`;
  const sv = checkRenderStateCreation(badScrollSrc, "overlay/mods/test/bad-scroll.js");
  assert.equal(sv.length, 2);
  assert.equal(sv[0].rule, "LINT-GPUI-8");
  assert.match(sv[0].msg, /ScrollHandle\.new\(\) cannot run during render\(\) \(via render -> renderEmbeddedDocView -> ensureDocViewSession\)/);
  assert.match(sv[1].msg, /VirtualListScrollHandle\.new\(\) cannot run during render\(\)/);
});

test("Zero-ratchet invariant: both legacy ratchets remain empty (0 unguarded JSON.parse, 0 timeout-less subprocesses)", () => {
  assert.equal(Object.keys(LEGACY_UNGUARDED_JSON_PARSE_RATCHET).length, 0, "LEGACY_UNGUARDED_JSON_PARSE_RATCHET must stay empty");
  assert.equal(Object.keys(LEGACY_MJS_SUBPROC_TIMEOUT_RATCHET).length, 0, "LEGACY_MJS_SUBPROC_TIMEOUT_RATCHET must stay empty");
});

test("LINT-TASK-1 / LINT-TASK-2 / LINT-GPUI-4 / LINT-PORTABLE-3: repo-wide checkers fail before fix and pass after fix", () => {
  // LINT-TASK-1: even a try{} right after the loop must NOT mask an unguarded nextCommand() loop
  const badLoop = `
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        this.runCmd(c);
      }
    });
    function helper() { try { return 1; } catch { return 0; } }
  `;
  const goodLoop = `
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        try { this.runCmd(c); } catch {}
      }
    });
  `;
  assert.equal(checkNextCommandGuards(badLoop, "overlay/mods/x/main.js").length, 1);
  assert.deepEqual(checkNextCommandGuards(goodLoop, "overlay/mods/x/main.js"), []);

  // LINT-TASK-2: bare fetch() rejected; Promise.race / fetchWithTimeout / AbortController accepted
  assert.equal(checkFetchTimeoutGuards(`async function f(){ return fetch("http://127.0.0.1:9/x"); }`, "overlay/mods/x/main.js").length, 1);
  assert.deepEqual(checkFetchTimeoutGuards(`async function f(){ return Promise.race([fetch("http://127.0.0.1:9/x"), sleep(1000)]); }`, "overlay/mods/x/main.js"), []);

  // LINT-GPUI-4: inline .on_click inside v_virtual_list range callback rejected
  const badVlist = `v_virtual_list("id", n, 24, i => String(i), r => items.map(x => div().on_click(() => ok(x))))`;
  const goodVlist = `v_virtual_list("id", n, 24, i => String(i), r => items.map(x => div().child(x.name)))`;
  assert.equal(checkVirtualListInlineHandlers(badVlist, "overlay/mods/x/main.js").length, 1);
  assert.deepEqual(checkVirtualListInlineHandlers(goodVlist, "overlay/mods/x/main.js"), []);

  // LINT-TASK-4: unconditional top-level cx.spawn() in render() rejected; guarded or event-handler cx.spawn() allowed
  const badRenderSpawn = `
export default class Bad {
  render(cx) {
    cx.spawn(async () => { await fetch("http://127.0.0.1:9"); });
    return div();
  }
}
`;
  const goodRenderSpawn = `
export default class Good {
  render(cx) {
    if (!this._booted) {
      this._booted = true;
      cx.spawn(async () => { await this.load(); });
    }
    return div().on_click((_e, cx) => cx.spawn(async () => {}));
  }
}
`;
  assert.equal(checkUnguardedRenderSpawn(badRenderSpawn, "overlay/mods/x/main.js").length, 1);
  assert.deepEqual(checkUnguardedRenderSpawn(goodRenderSpawn, "overlay/mods/x/main.js"), []);

  // LINT-PORTABLE-3: find_bin() without nvm and hardcoded herdr-app check subset rejected
  const badInstall = `
    find_bin() { for dir in /opt/homebrew/bin /usr/local/bin; do :; done; }
    for m in file-explorer git-panel; do herdr-app check "$TARGET/mods/$m"; done
  `;
  const vInst = checkInstallScriptInvariants(badInstall, "install.sh");
  assert.equal(vInst.length, 2, `expected 2 LINT-PORTABLE-3 violations, got ${JSON.stringify(vInst)}`);
});

test("LINT-DAEMON-RETRY & LINT-WV-1: counterfactual fail-before / pass-after proofs for all native WebView & daemon retry regressions", () => {
  // 1. LINT-DAEMON-RETRY: pre-fix timeout suppression & hardcoded forceRefresh=false MUST fail; fixed code MUST pass
  const badRetryTimeout = `
    async function daemonReq(m, ep, p, retry = true, sleepFn = null) {
      try { return await fetch("http://127.0.0.1:9" + ep); }
      catch (e) { if (retry && !/host task limit|timeout|timed out/i.test(String(e))) return daemonReq(m, ep, p, false, sleepFn); throw e; }
    }`;
  const badHardFalse = `
    async function ensureDaemon(sleepFn, forceRefresh = false) { return null; }
    async function daemonPost(ep, p, retry = true, sleepFn = null) { const st = await ensureDaemon(sleepFn, false); return st; }`;
  const goodRetry = `
    async function ensureDaemon(sleepFn, forceRefresh = false) { return null; }
    async function daemonReq(m, ep, p, retry = true, sleepFn = null) {
      const st = await ensureDaemon(sleepFn, !retry);
      try { return st; } catch (e) { if (retry && !/host task limit/i.test(String(e))) return daemonReq(m, ep, p, false, sleepFn); throw e; }
    }`;
  assert.equal(checkDaemonRetryInvariants(badRetryTimeout, "overlay/mods/x/main.js").length, 1);
  assert.equal(checkDaemonRetryInvariants(badHardFalse, "overlay/mods/x/main.js").length, 1);
  assert.deepEqual(checkDaemonRetryInvariants(goodRetry, "overlay/mods/x/main.js"), []);

  // 2. LINT-WV-1: real repo files pass with 0 violations; every single pre-fix mutation MUST fail!
  const realSwift = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/native/herdr-webview.swift"), "utf8");
  const realMain = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/main.js"), "utf8");
  assert.deepEqual(checkWebViewerHostInvariants(realSwift, realMain), []);

  const swiftMutations = [
    ["L0-only flicker (no DOCKED_ACTIVE_LEVEL)", realSwift.replace("let DOCKED_ACTIVE_LEVEL = NSWindow.Level(rawValue: NSWindow.Level.normal.rawValue + 1)", "let DOCKED_ACTIVE_LEVEL = NSWindow.Level.normal")],
    ["cross-level order(.above) on L1 (no orderFrontRegardless)", realSwift.replace("panel.orderFrontRegardless()", "panel.order(.above, relativeTo: herdrWinId)")],
    ["missing CHILD_FRAME_PICKER_SCRIPT WKUserScript", realSwift.replaceAll("WKUserScript(source: s.child, injectionTime: .atDocumentEnd, forMainFrameOnly: false, in: ANNOTATOR_WORLD)", "// omitted")],
    ["missing acceptsMouseMovedEvents", realSwift.replace("panel.acceptsMouseMovedEvents = true", "")],
    ["missing ensureAnnotatorDaemon auto-boot", realSwift.replaceAll("ensureAnnotatorDaemon()", "readLiveAnnotatorDaemon()")],
    ["background /open(visible:false) hijacking activeTabId", realSwift.replace("if wantVis {", "if true {")],
  ];
  for (const [label, mutated] of swiftMutations) {
    const v = checkWebViewerHostInvariants(mutated, realMain);
    assert.ok(v.length >= 1, `LINT-WV-1 MUST fail on pre-fix Swift mutation: ${label}`);
  }

  const mainMutations = [
    ["stale shared('web.claimedPanes') hot-reload deadlock", realMain.replace("const livePaneOwners = new Map()", 'const x = shared("web.claimedPanes")')],
    ["background web-viewer pane fallback hijack", realMain + '\nconst bad = x || allPanes.find((p) => p.mod === "web-viewer");'],
    ["missing Frame-0 uiZoom scaling", realMain.replace("uiZoom: Number(settings()?.zoom) || 1", "")],
    ["init() forceOpen=true discarding /preload", realMain.replace("this.scheduleSync(cx, false, { allowBind: false })", "this.scheduleSync(cx, true, { allowBind: false })")],
    ["missing daemon-restart exists:false auto-heal", realMain.replace('ep === "/sync" && res?.exists === false', "false")],
    ["toolbar clipping without min_w(0)", realMain.replace('id("wv-bar").h(TOOLBAR_HEIGHT).min_w(0)', 'id("wv-bar").h(TOOLBAR_HEIGHT)')],
  ];
  for (const [label, mutated] of mainMutations) {
    const v = checkWebViewerHostInvariants(realSwift, mutated);
    assert.ok(v.length >= 1, `LINT-WV-1 MUST fail on pre-fix main.js mutation: ${label}`);
  }
});

test("Full repository runLint() passes with 0 violations across all 31 mods", () => {
  const { violations, modCount } = runLint();
  assert.equal(modCount, 31);
  assert.deepEqual(violations, []);
});

test("menu-names starts with no pre-selected item (this.at = -1) and preserves Copy wiring", () => {
  const menuSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/menu-names/main.js"), "utf8");
  const paneSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/pane-names/main.js"), "utf8");
  assert.ok(menuSrc.includes("this.at = -1;"), "menu-names must not pre-select Copy on open");
  assert.ok(menuSrc.includes('["Copy", "terminal.copy"'), "menu-names must expose Copy item on pane menu");
  assert.ok(menuSrc.includes("readSelectedText("), "menu-names must capture Herdr selection in init()");
  assert.ok(paneSrc.includes('SH_COPY_REQ = "pane-names.copy-req"'), "pane-names must consume deferred copy-req");
  assert.ok(paneSrc.includes('keys: "ctrl-shift-c"'), "pane-names must forward ctrl-shift-c for TUI selections");
});
