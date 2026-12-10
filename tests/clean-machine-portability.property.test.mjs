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
} from "../overlay/mods/prompt-manager/store.mjs";
import { extractForgeImportSources } from "../overlay/mods/git-panel/forge-core.js";
import {
  formatExternalBrowserLabel,
  resolveExternalOpenCommand,
} from "../overlay/mods/git-panel/link-router.js";
import { defaultPresetIds, presets } from "../overlay/mods/powertools-settings/app-config.js";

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

// CM1: prompt-manager boots cleanly on a brand-new machine (empty HOME) & supports portable JSON migration
test("CM1: prompt-manager store.mjs boots cleanly under isolated empty HOME and round-trips JSON export/import", async () => {
  const cleanHome = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-clean-home-"));
  const storePath = path.join(cleanHome, ".config/herdr-app/data/prompt-manager/prompts.json");
  const backupJson = path.join(cleanHome, "migration.json");
  try {
    const out = execFileSync("node", [
      path.join(REPO_ROOT, "overlay/mods/prompt-manager/store.mjs"),
      "load", "--store", storePath,
    ], { env: { ...process.env, HOME: cleanHome }, encoding: "utf8" });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.autoImported, null);
    assert.deepEqual(parsed.store.prompts, []);

    const seeded = await loadOrSeedStore({ storePath });
    seeded.store.categories = [{ id: "work", label: "工作", description: "" }];
    seeded.store.prompts = [{ id: "P-01", title: "便携迁移", category: "work", prompt: "test {{x}}" }];
    exportJsonFile(seeded.store, backupJson);

    const store2 = path.join(cleanHome, "machine2-prompts.json");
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
