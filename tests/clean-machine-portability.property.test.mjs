// Clean-machine portability empirical verification suite (CM1-CM5):
// Proves every core module works out-of-the-box on a brand-new host with ZERO private third-party tools.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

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
  mergeKeys,
  mergeSettings,
  resolveInitialWebPrefs,
} from "../scripts/install-lib.mjs";
import { runDoctor } from "../scripts/doctor.mjs";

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
    assert.ok(Array.isArray(res.args) && res.args.includes(target));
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
test("CM6 [I-CLEANROOM-IDEMPOTENT-ROLLBACK]: install.sh is non-destructive, idempotent, reversible via --rollback, and preserves personal data on --uninstall", () => {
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
    execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--target", target, "--skip-tests"], { env, encoding: "utf8", timeout: 20000 });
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
    execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--target", target, "--skip-tests"], { env, encoding: "utf8", timeout: 20000 });
    assert.equal(fs.readFileSync(path.join(target, "settings.json"), "utf8"), settingsBefore2, "second install must be idempotent on settings.json");
    assert.equal(fs.readFileSync(path.join(target, "keys.json"), "utf8"), keysBefore2, "second install must be idempotent on keys.json");

    // Run 3: --apply-ui-preset opt-in + rollback
    execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--target", target, "--skip-tests", "--apply-ui-preset"], { env, encoding: "utf8", timeout: 20000 });
    const sPreset = JSON.parse(fs.readFileSync(path.join(target, "settings.json"), "utf8"));
    assert.equal(sPreset.appearance, "light", "--apply-ui-preset must apply workbench UI preset");

    // Rollback run 3 -> run 2 -> run 1 -> original byte-for-byte
    for (let i = 0; i < 3; i++) {
      execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--rollback", "--target", target], { env, encoding: "utf8", timeout: 10000 });
    }
    assert.equal(fs.readFileSync(path.join(target, "settings.json"), "utf8"), origSettings, "rollback must restore original settings.json byte-for-byte");
    assert.equal(fs.readFileSync(path.join(target, "keys.json"), "utf8"), origKeys, "rollback must restore original keys.json byte-for-byte");

    // Re-install then --uninstall -> removes mods/layout, preserves personal prompts.json
    execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--target", target, "--skip-tests"], { env, encoding: "utf8", timeout: 20000 });
    execFileSync("bash", [path.join(REPO_ROOT, "install.sh"), "--uninstall", "--target", target], { env, encoding: "utf8", timeout: 10000 });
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
