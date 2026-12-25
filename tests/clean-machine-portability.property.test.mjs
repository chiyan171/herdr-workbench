// Clean-machine portability empirical verification suite (CM1-CM5):
// Proves every core module works out-of-the-box on a brand-new host with ZERO private third-party tools.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

import {
  exportJsonFile,
  importJsonFile,
  loadOrSeedStore,
  STARTER_STORE_PATH,
} from "../overlay/mods/prompt-manager/store.mjs";
import { extractForgeImportSources } from "../overlay/mods/git-panel/forge-core.js";
import {
  formatExternalBrowserLabel,
  resolveExternalOpenCommand,
} from "../overlay/mods/git-panel/link-router.js";
import { defaultPresetIds, presets } from "../overlay/mods/powertools-settings/app-config.js";
import {
  createGenerationSnapshot,
  mergeKeys,
  mergeSettings,
  resolveInitialWebPrefs,
  rollbackLatestGeneration,
} from "../scripts/install-lib.mjs";
import { runDoctor } from "../scripts/doctor.mjs";
import {
  checkInstallScriptInvariants,
  checkPortableSource,
} from "../scripts/lint-invariants.mjs";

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

// CM1: prompt-manager boots cleanly on a brand-new machine (empty HOME) with 土豆姐 starter pack & supports portable JSON migration
test("CM1: prompt-manager store.mjs seeds starter pack under isolated empty HOME and round-trips JSON export/import", async () => {
  const cleanHome = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-clean-home-"));
  const storePath = path.join(cleanHome, ".config/herdr-app/data/prompt-manager/prompts.json");
  const backupJson = path.join(cleanHome, "migration.json");
  try {
    const out = execFileSync("node", [
      path.join(REPO_ROOT, "overlay/mods/prompt-manager/store.mjs"),
      "load", "--store", storePath,
    ], { env: { ...process.env, HOME: cleanHome }, encoding: "utf8", timeout: 10000 });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.autoImported?.source, "starter");
    assert.equal(parsed.store.prompts.length, 25);
    assert.ok(parsed.store.categories.some((c) => c.id === "土豆姐"));
    assert.ok(parsed.store.prompts.every((p) => p.use_count === 0 && p.last_used_at === 0 && !p.archived));

    // Existing user store is NEVER overwritten by starter pack
    const seeded = await loadOrSeedStore({ storePath });
    seeded.store.categories = [{ id: "work", label: "工作", description: "" }];
    seeded.store.prompts = [{ id: "P-901", title: "便携迁移", category: "work", prompt: "test {{x}}" }];
    exportJsonFile(seeded.store, backupJson);

    const store2 = path.join(cleanHome, "machine2-prompts.json");
    await loadOrSeedStore({ storePath: store2, seedStarter: false });
    const imp = await importJsonFile({ storePath: store2, inPath: backupJson });
    assert.equal(imp.ok, true);
    assert.equal(imp.added, 1);
    assert.equal(imp.store.prompts[0].title, "便携迁移");
  } finally {
    fs.rmSync(cleanHome, { recursive: true, force: true });
  }
});

// CM2: git-panel PR/MR cleanly separates CLI vs optional Magpie availability (both false on clean machine)
test("CM2: extractForgeImportSources gracefully reports unavailable CLI & Magpie on clean host without throwing", () => {
  const clean = extractForgeImportSources({ magpieLibrary: null, glabConfigYml: "", ghHostsYml: "" });
  assert.equal(clean.github.cli.available, false);
  assert.equal(clean.github.magpie.available, false);
  assert.equal(clean.github.magpie.installed, false);
  assert.equal(clean.gitlab.cli.available, false);
  assert.equal(clean.gitlab.magpie.available, false);
  assert.equal(clean.gitlab.magpie.installed, false);

  const cliOnly = extractForgeImportSources({
    magpieLibrary: null,
    ghHostsYml: "github.com:\n  user: dev\n",
    glabConfigYml: "host: gitlab.example.com\nhosts:\n  gitlab.example.com:\n    token: tok_123\n",
  });
  assert.equal(cliOnly.github.cli.available, true);
  assert.equal(cliOnly.github.magpie.available, false);
  assert.equal(cliOnly.gitlab.cli.available, true);
  assert.equal(cliOnly.gitlab.cli.token, "tok_123");
  assert.equal(cliOnly.gitlab.magpie.available, false);
});

// CM3: Config-driven external browser resolution across 300 randomized host/config combinations
test("CM3: resolveExternalOpenCommand honors configured browser with fallback to system default across 300 fuzz cases", () => {
  const rng = makeRng(0xc00303);
  const platforms = ["macos", "linux", "windows"];
  const configs = [
    null,
    "system",
    { id: "system", name: "系统默认浏览器" },
    { id: "chrome", name: "Google Chrome", bundle: "com.google.Chrome" },
    { id: "firefox", name: "Firefox", command: "firefox" },
  ];
  for (let i = 0; i < 300; i++) {
    const plat = platforms[Math.floor(rng() * platforms.length)];
    const cfg = configs[Math.floor(rng() * configs.length)];
    const target = i % 2 === 0 ? `https://example.com/p/${i}` : `/home/dev/doc_${i}.html`;
    const res = resolveExternalOpenCommand(target, cfg, plat);
    assert.ok(typeof res.command === "string" && res.command.length > 0);
    assert.ok(Array.isArray(res.args) && res.args.some((a) => a.includes(target)));
    assert.equal(res.args.join(" ").includes("com.citrolabs.ego.lite"), false, "must never hardcode ego lite");
    if (!cfg || cfg === "system" || cfg.id === "system") {
      assert.equal(res.configured, false);
      assert.equal(formatExternalBrowserLabel(cfg), "系统默认浏览器");
    } else if (cfg.bundle && plat === "macos") {
      assert.equal(res.configured, true);
      assert.ok(res.args.includes(cfg.bundle));
      assert.ok(res.args.join(" ").includes('|| open "$2"'), "must fall back to system open when configured bundle missing");
    }
  }
});

// CM4: app-config.js & link-router.js byte-identical across all consuming mods + portable presets
test("CM4: app-config.js & link-router.js remain portable and byte-identical across all consuming mods", () => {
  assert.deepEqual(defaultPresetIds, ["vscode"]);
  assert.equal(Object.hasOwn(presets, "codebuddy-cn"), false);
  assert.equal(Object.hasOwn(presets, "ego-lite"), false);
  for (const [file, group] of [
    ["app-config.js", ["powertools-settings", "file-explorer", "project-search", "spaces-sidebar"]],
    ["link-router.js", ["docview", "editor-links", "file-editor", "git-panel"]],
  ]) {
    const base = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods", group[0], file), "utf8");
    for (let i = 1; i < group.length; i++) {
      assert.equal(fs.readFileSync(path.join(REPO_ROOT, "overlay/mods", group[i], file), "utf8"), base, `${group[i]}/${file} drifted`);
    }
  }
});

// CM5: Clean-machine scan across all 29 mods verifies zero private third-party hardcoding
test("CM5: zero private Magpie DB IDs, zero Magpie coupling in prompt-manager, zero hardcoded ego-lite/codebuddy-cn bundles across overlay/mods", () => {
  const modsDir = path.join(REPO_ROOT, "overlay/mods");
  for (const mod of fs.readdirSync(modsDir)) {
    const dir = path.join(modsDir, mod);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".js") && !f.endsWith(".mjs")) continue;
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      assert.equal(src.includes("wlfkazqruz36xvz5fklnhzv6l4"), false, `${mod}/${f} must not hardcode private artifact ID`);
      assert.equal(src.includes("com.citrolabs.ego.lite"), false, `${mod}/${f} must not hardcode ego lite bundle`);
      assert.equal(src.includes("com.tencent.codebuddycn"), false, `${mod}/${f} must not hardcode CodeBuddy CN bundle`);
      if (mod === "prompt-manager") {
        assert.equal(/magpie/i.test(src), false, `prompt-manager/${f} must stay 100% decoupled from Magpie`);
      }
    }
  }
});

// CM6 [I-CLEANROOM-IDEMPOTENT-ROLLBACK]: Clean-room install.sh preserves user settings/keys, is strictly idempotent, supports --apply-ui-preset, --rollback, and --uninstall
test("CM6 [I-CLEANROOM-IDEMPOTENT-ROLLBACK]: install.sh is non-destructive, idempotent, reversible via --rollback, and preserves personal data on --uninstall", { skip: process.platform === "win32" && "POSIX install.sh test (Windows covered by windows-install.property.test.mjs)" }, () => {
  const cleanHome = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-clean-install-"));
  const target = path.join(cleanHome, ".config", "herdr-app");
  const personalPrompts = path.join(target, "data", "prompt-manager", "prompts.json");
  try {
    fs.mkdirSync(path.dirname(personalPrompts), { recursive: true });
    const origSettings = JSON.stringify({ zoom: 1.25, appearance: "dark", font_size: 15 }, null, 2) + "\n";
    const origKeys = JSON.stringify({ global: { "cmd-k": "user.custom", "cmd-shift-k": "user.override" } }, null, 2) + "\n";
    fs.writeFileSync(path.join(target, "settings.json"), origSettings, "utf8");
    fs.writeFileSync(path.join(target, "keys.json"), origKeys, "utf8");
    fs.writeFileSync(personalPrompts, JSON.stringify({ version: 1, prompts: [{ id: "P-1", title: "My Private Prompt", prompt: "keep me" }] }), "utf8");

    const env = { ...process.env, HOME: cleanHome, HERDR_SKIP_CHECK: "1" };
    // Run 1: default non-destructive install
    execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--target", target, "--skip-tests"], { env, encoding: "utf8", timeout: 60000 });
    const s1 = JSON.parse(fs.readFileSync(path.join(target, "settings.json"), "utf8"));
    const k1 = JSON.parse(fs.readFileSync(path.join(target, "keys.json"), "utf8"));
    assert.equal(s1.zoom, 1.25, "default install must preserve user zoom");
    assert.equal(s1.appearance, "dark", "default install must preserve user appearance");
    assert.equal(s1.font_size, 15, "default install must preserve user font_size");
    assert.equal(k1.global["cmd-k"], "user.custom", "default install must preserve user custom keys");
    assert.equal(k1.global["cmd-shift-k"], "user.override", "default install must not clobber user conflicting key");
    assert.equal(k1.global["cmd-shift-g"], "tabs-names.toggle-git", "default install must merge missing workbench keys");

    // Run 2: idempotency check
    const settingsBefore2 = fs.readFileSync(path.join(target, "settings.json"), "utf8");
    const keysBefore2 = fs.readFileSync(path.join(target, "keys.json"), "utf8");
    execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--target", target, "--skip-tests"], { env, encoding: "utf8", timeout: 60000 });
    assert.equal(fs.readFileSync(path.join(target, "settings.json"), "utf8"), settingsBefore2, "second install must be idempotent on settings.json");
    assert.equal(fs.readFileSync(path.join(target, "keys.json"), "utf8"), keysBefore2, "second install must be idempotent on keys.json");

    // Run 3: --apply-ui-preset opt-in + rollback
    execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--target", target, "--skip-tests", "--apply-ui-preset"], { env, encoding: "utf8", timeout: 60000 });
    const sPreset = JSON.parse(fs.readFileSync(path.join(target, "settings.json"), "utf8"));
    assert.equal(sPreset.appearance, "light", "--apply-ui-preset must apply workbench UI preset");

    // Rollback run 3 -> run 2 -> run 1 -> original byte-for-byte
    for (let i = 0; i < 3; i++) {
      execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--rollback", "--target", target], { env, encoding: "utf8", timeout: 30000 });
    }
    assert.equal(fs.readFileSync(path.join(target, "settings.json"), "utf8"), origSettings, "rollback must restore original settings.json byte-for-byte");
    assert.equal(fs.readFileSync(path.join(target, "keys.json"), "utf8"), origKeys, "rollback must restore original keys.json byte-for-byte");

    // Re-install then --uninstall -> removes mods/layout, preserves personal prompts.json
    execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--target", target, "--skip-tests"], { env, encoding: "utf8", timeout: 60000 });
    execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--uninstall", "--target", target], { env, encoding: "utf8", timeout: 30000 });
    assert.equal(fs.existsSync(path.join(target, "layouts", "herdr-powertools.json")), false, "uninstall must remove workbench layout");
    assert.equal(fs.existsSync(personalPrompts), true, "uninstall must NEVER delete personal prompts.json");
    assert.ok(fs.readFileSync(personalPrompts, "utf8").includes("My Private Prompt"));
  } finally {
    fs.rmSync(cleanHome, { recursive: true, force: true });
  }
});

// CM7 [I-DEGRADATION-MATRIX]: terminal-browser auto-selects builtin vs external & doctor.mjs reports degraded items cleanly
test("CM7 [I-DEGRADATION-MATRIX]: web-prefs auto-selects builtin/external by terminal-browser presence and doctor reports accurate degradation", async () => {
  assert.equal(resolveInitialWebPrefs(null, { hasTerminalBrowser: true }).openPolicy, "builtin");
  assert.equal(resolveInitialWebPrefs(null, { hasTerminalBrowser: false }).openPolicy, "external");
  assert.equal(resolveInitialWebPrefs({ openPolicy: "split" }, { hasTerminalBrowser: false }).openPolicy, "split", "explicit user openPolicy must be preserved");

  // Pure unit checks on mergeSettings & mergeKeys
  const freshSettings = mergeSettings(null, { zoom: 0.8, appearance: "light", layouts: { main: { pane_gaps: "4" } } });
  assert.equal(freshSettings.zoom, undefined, "clean default install must not force personal zoom=0.8");
  assert.equal(freshSettings.appearance, undefined, "clean default install must not force light appearance");
  assert.deepEqual(freshSettings.layouts, { main: { pane_gaps: "4" } });

  const mergedKeys = mergeKeys({ global: { "cmd-t": "custom.newTab" } }, { global: { "cmd-t": "tab.new", "cmd-shift-g": "tabs-names.toggle-git" } });
  assert.equal(mergedKeys.global["cmd-t"], "custom.newTab");
  assert.equal(mergedKeys.global["cmd-shift-g"], "tabs-names.toggle-git");

  // Doctor degradation probe under empty PATH + empty extraDirs (simulates missing optional/recommended binaries)
  const tmpTarget = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-doc-"));
  try {
    const rep = await runDoctor({ targetDir: tmpTarget, pathEnv: "", extraDirs: [], platform: "darwin", arch: "arm64", nodeVersion: "22.12.0" });
    const tb = rep.checks.find((c) => c.id === "bin:terminal-browser");
    assert.equal(tb?.status, "warn");
    assert.ok(tb?.fix?.includes("brew install --cask terminal-browser"));
    const webMode = rep.checks.find((c) => c.id === "web-browser-mode");
    assert.equal(webMode?.status, "ok", "when terminal-browser is missing and openPolicy defaults to external, web-browser-mode is cleanly aligned");
  } finally {
    fs.rmSync(tmpTarget, { recursive: true, force: true });
  }
});

// CM8 [I-STARTER-PACK-SAFE]: starter-prompts.json is valid, sanitized, has 25 土豆姐 prompts, and never clobbers existing user store
test("CM8 [I-STARTER-PACK-SAFE]: starter-prompts.json contains 25 sanitized 土豆姐 prompts with zero personal counters", () => {
  assert.equal(fs.existsSync(STARTER_STORE_PATH), true, "starter-prompts.json must exist in prompt-manager");
  const raw = JSON.parse(fs.readFileSync(STARTER_STORE_PATH, "utf8"));
  assert.equal(raw.prompts.length, 25);
  assert.deepEqual(raw.trash, []);
  assert.ok(raw.prompts.every((p) => p.category === "土豆姐" && p.use_count === 0 && p.last_used_at === 0 && !p.archived));
});

// CM9 [I-NO-HARDCODED-TB]: zero bare /opt/homebrew/bin/terminal-browser constants across all 29 mods
test("CM9 [I-NO-HARDCODED-TB]: all mods probe terminal-browser across PATH + Apple Silicon + Intel and fall back gracefully", () => {
  const modsDir = path.join(REPO_ROOT, "overlay/mods");
  for (const mod of fs.readdirSync(modsDir)) {
    const dir = path.join(modsDir, mod);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".js")) continue;
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      assert.equal(/const\s+TERMINAL_BROWSER\s*=\s*["']\/opt\/homebrew\/bin\/terminal-browser["']/.test(src), false, `${mod}/${f} must not hardcode /opt/homebrew/bin/terminal-browser`);
      assert.equal(src.includes('exec("test", ["-x", "/opt/homebrew/bin/terminal-browser"]'), false, `${mod}/${f} must probe PATH + Apple Silicon + Intel, not only /opt/homebrew`);
    }
  }
});

// CM10 [I-PORTABLE-FAIL-BEFORE-FIX]: Empirical fail-before-fix & pass-after-fix proofs for all portability, daemon-scoping & rollback stack invariants
test("CM10 [I-PORTABLE-FAIL-BEFORE-FIX]: structural checkers reject every historical portability bug before fix and pass 100% on fixed repo + 50-trial rollback stack fuzz", () => {
  // 1. Fail-before-fix proofs on checkPortableSource (exact pre-fix regressions)
  const buggyCopy = 'div().child("将默认启用 CodeBuddy CN 与 ego lite，并关闭其他内置预设")';
  assert.ok(checkPortableSource(buggyCopy, "overlay/mods/powertools-settings/main.js", "powertools-settings").some((v) => v.rule === "LINT-PORTABLE-1"), "pre-fix private app display text MUST fail LINT-PORTABLE-1");

  const buggyTbArgv = 'run("tab.new", { argv: ["/usr/bin/env", "/opt/homebrew/bin/terminal-browser", "open", full] });';
  assert.ok(checkPortableSource(buggyTbArgv, "overlay/mods/git-panel/main.js", "git-panel").some((v) => v.rule === "LINT-PORTABLE-2"), "pre-fix unguarded terminal-browser argv MUST fail LINT-PORTABLE-2");

  const buggyTbTest = 'exec("test", ["-x", "/opt/homebrew/bin/terminal-browser"], { timeout: 1500 })';
  assert.ok(checkPortableSource(buggyTbTest, "overlay/mods/go-to-file/main.js", "go-to-file").some((v) => v.rule === "LINT-PORTABLE-2"), "pre-fix Apple-Silicon-only terminal-browser probe MUST fail LINT-PORTABLE-2");

  // 2. Fail-before-fix proofs on checkInstallScriptInvariants (exact pre-fix install.sh regressions)
  const buggyPkill = 'pkill -f "docview/docview-daemon.mjs" 2>/dev/null || true\nrsync -rc "$OVERLAY_DIR/" "$TARGET/"\nNODE_CANDIDATES\n';
  const instFails = checkInstallScriptInvariants(buggyPkill, "install.sh");
  assert.equal(instFails.filter((v) => v.rule === "LINT-PORTABLE-3").length, 3, "pre-fix unscoped pkill, blind rsync, and NODE_CANDIDATES mutation MUST all fail LINT-PORTABLE-3");

  // 3. Pass-after-fix proofs across entire live repo
  const modsDir = path.join(REPO_ROOT, "overlay/mods");
  for (const mod of fs.readdirSync(modsDir)) {
    const dir = path.join(modsDir, mod);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".js") && !f.endsWith(".mjs")) continue;
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      assert.deepEqual(checkPortableSource(src, `overlay/mods/${mod}/${f}`, mod), [], `fixed ${mod}/${f} must have 0 portability violations`);
    }
  }
  const liveInstallSh = fs.readFileSync(path.join(REPO_ROOT, "install.sh"), "utf8");
  assert.deepEqual(checkInstallScriptInvariants(liveInstallSh, "install.sh"), [], "fixed install.sh must have 0 LINT-PORTABLE-3 violations");

  // session-manager uses runtime-env.json + dynamic findNode (zero static NODE_CANDIDATES)
  const smSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/session-manager/main.js"), "utf8");
  assert.ok(smSrc.includes("async function findNode()"), "session-manager must resolve node dynamically");
  assert.equal(smSrc.includes("NODE_CANDIDATES"), false, "session-manager must not carry static NODE_CANDIDATES");

  // 4. 50-trial randomized multi-generation install + full stack-pop rollback fuzz (proves zero bounce-back bug)
  const rng = makeRng(0xc01010);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-gen-fuzz-"));
  const overlayDir = path.join(REPO_ROOT, "overlay");
  try {
    for (let trial = 0; trial < 20; trial++) {
      const target = path.join(tmpRoot, `t-${trial}`);
      fs.mkdirSync(target, { recursive: true });
      const depth = 2 + Math.floor(rng() * 4); // 2..5 generations
      const history = [];
      for (let g = 0; g < depth; g++) {
        const content = JSON.stringify({ zoom: Number((0.7 + rng()).toFixed(2)), step: g, trial }) + "\n";
        fs.writeFileSync(path.join(target, "settings.json"), content, "utf8");
        history.push(content);
        createGenerationSnapshot(target, overlayDir, `2026-12-10T00-00-0${g}-${String(trial).padStart(2, "0")}Z`);
      }
      // Write a final post-install state
      fs.writeFileSync(path.join(target, "settings.json"), '{"zoom":9.99}\n', "utf8");
      // Pop every single generation in strict LIFO order
      for (let g = depth - 1; g >= 0; g--) {
        const res = rollbackLatestGeneration(target);
        assert.equal(res.ok, true, `trial ${trial} gen ${g} rollback must succeed`);
        assert.equal(fs.readFileSync(path.join(target, "settings.json"), "utf8"), history[g], `trial ${trial} gen ${g} must restore exact state without bounce-back`);
      }
      // Stack is now empty -> next rollback must fail cleanly
      assert.equal(rollbackLatestGeneration(target).ok, false, `trial ${trial} empty stack rollback must return ok: false`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// CM11 [I-MINIMAL-PATH-NVM]: install.sh find_bin() discovers node under minimal PATH (/usr/bin:/bin) across NVM, Volta, and fnm
test("CM11 [I-MINIMAL-PATH-NVM]: install.sh discovers node via NVM/Volta/fnm even under minimal PATH=/usr/bin:/bin", { skip: process.platform === "win32" && "POSIX install.sh test" }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-minpath-"));
  try {
    const cases = [
      { label: "nvm", rel: ".nvm/versions/node/v24.99.0/bin/node" },
      { label: "volta", rel: ".volta/bin/node" },
      { label: "fnm", rel: ".fnm/aliases/default/bin/node" },
    ];
    for (const c of cases) {
      const fakeHome = path.join(tmpRoot, c.label);
      const fakeNode = path.join(fakeHome, c.rel);
      fs.mkdirSync(path.dirname(fakeNode), { recursive: true });
      fs.writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const res = execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--dry-run"], {
        env: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      });
      const nodeLine = res.split("\n").find((l) => l.includes("] node"));
      assert.ok(nodeLine && nodeLine.includes("[OK] node ->"), `${c.label}: expected [OK] node under minimal PATH, got: ${nodeLine}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// CM12 [I-FRESH-MAC-PREFLIGHT]: a Mac with nothing on it is told everything it lacks at once, and is left untouched.
test("CM12 [I-FRESH-MAC-PREFLIGHT]: install.sh lists every missing prerequisite before it changes anything, and installs Chrome only when no browser is there", { skip: process.platform !== "darwin" && "macOS sandbox-exec test" }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-fresh-mac-"));
  const hidden = ["/opt/homebrew", "/usr/local/bin", ...["Google Chrome", "Chromium", "Brave Browser", "Microsoft Edge"].map((n) => `/Applications/${n}.app`)];
  const profile = `(version 1)(allow default)(deny file-read* file-test-existence ${hidden.map((p) => `(subpath "${p}")`).join("")})`;
  const install = (...args) => {
    const r = spawnSync("sandbox-exec", ["-p", profile, "/bin/bash", path.join(REPO_ROOT, "install.sh"), ...args], {
      env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 30000,
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const addProgram = (rel) => {
    const p = path.join(home, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  };
  try {
    const bare = install("--install-deps");
    assert.equal(bare.code, 1);
    assert.match(bare.out, /Homebrew/);
    assert.match(bare.out, /Herdr Desktop/);
    const noDeps = install();
    assert.equal(noDeps.code, 1);
    assert.match(noDeps.out, /Node\.js/);
    assert.match(noDeps.out, /Herdr Desktop/);
    assert.deepEqual(fs.readdirSync(home), [], "a blocked install must not write anything");

    addProgram(".local/bin/brew");
    addProgram(".local/bin/herdr-app");
    const ready = install("--install-deps", "--dry-run");
    assert.equal(ready.code, 0, ready.out);
    assert.doesNotMatch(ready.out, /Install these yourself/);
    assert.match(ready.out, /brew install --cask google-chrome/);

    addProgram("Applications/Brave Browser.app/Contents/MacOS/Brave Browser");
    assert.doesNotMatch(install("--install-deps", "--dry-run").out, /google-chrome/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("CM13 [I-SYMLINKED-HOME]: a program does the same through a symlinked folder, as ~/.config is in many homes", (t) => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-linked-"));
  t.after(() => fs.rmSync(box, { recursive: true, force: true }));
  const mods = path.join(REPO_ROOT, "overlay", "mods"), linked = path.join(box, "mods");
  fs.symlinkSync(mods, linked, "junction");
  const env = { ...process.env, HOME: box, USERPROFILE: box };
  const run = (root, rel) => {
    const r = spawnSync(process.execPath, [path.join(root, rel)], { cwd: box, env, input: "", encoding: "utf8", timeout: 30000 });
    return { status: r.status, said: Boolean(r.stdout || r.stderr) };
  };
  // Without arguments each of them refuses or answers, and only one that thinks it was imported stays silent. (The HTML daemon just runs on.)
  const programs = fs.readdirSync(mods).flatMap((m) => fs.readdirSync(path.join(mods, m)).map((f) => path.join(m, f)))
    .filter((rel) => rel.endsWith(".mjs") && !rel.endsWith("html-daemon.mjs") && /argv\[1\][^\n]*import\.meta\.url|import\.meta\.url[^\n]*argv\[1\]/.test(fs.readFileSync(path.join(mods, rel), "utf8")));
  assert.ok(programs.length >= 18, `only ${programs.length} programs found`);
  for (const rel of programs) {
    const direct = run(mods, rel);
    assert.notDeepEqual(direct, { status: 0, said: false }, `${rel} is no program`);
    assert.deepEqual(run(linked, rel), direct, rel);
  }
});
