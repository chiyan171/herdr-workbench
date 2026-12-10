import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { config, defaultPresetIds, defaults, presets } from "../overlay/mods/powertools-settings/app-config.js";
import {
  addInstalledApp,
  appLabel,
  defaultDisabledIds,
  defaultEnabledIds,
  parseInstalledAppsOutput,
  readApps,
  slugifyAppId,
} from "../overlay/mods/powertools-settings/apps.js";

test("EA1: default external apps use universal portable presets with zero hardcoded private apps", () => {
  assert.deepEqual(defaultPresetIds, ["vscode"]);
  assert.deepEqual(defaults.map((d) => d.id), ["vscode"]);
  assert.equal(Object.hasOwn(presets, "codebuddy-cn"), false);
  assert.equal(Object.hasOwn(presets, "ego-lite"), false);

  const doc = readApps(null);
  assert.deepEqual(doc.apps, defaultEnabledIds);
  assert.deepEqual(doc.disabledApps, defaultDisabledIds);
  assert.ok(doc.apps.includes("vscode"));
  assert.ok(doc.disabledApps.includes("obsidian"));
  assert.ok(doc.disabledApps.includes("textedit"));
});

test("EA2: parseInstalledAppsOutput parses, deduplicates by bundle ID, and sorts macOS apps", () => {
  const raw = [
    "Zed\tdev.zed.Zed\t/Applications/Zed.app",
    "CodeBuddy CN\tcom.tencent.codebuddycn\t/Applications/CodeBuddy CN.app",
    "CodeBuddy CN Dup\tCOM.TENCENT.CODEBUDDYCN\t/home/dev/Applications/CodeBuddy CN.app",
    "ego lite\tcom.citrolabs.ego.lite\t/Applications/ego lite.app",
    "BrokenLineWithoutBundle",
  ].join("\n");
  const parsed = parseInstalledAppsOutput(raw);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed.map((x) => x.name), ["CodeBuddy CN", "ego lite", "Zed"]);
  assert.equal(parsed[0].bundle, "com.tencent.codebuddycn");
});

test("EA3: addInstalledApp re-enables matching presets without duplicating and creates valid custom launchers", () => {
  let doc = readApps(null);
  // Adding already-enabled VS Code is a no-op
  const same = addInstalledApp(doc, { name: "Visual Studio Code", bundle: "com.microsoft.VSCode" });
  assert.deepEqual(same.apps, doc.apps);

  // Adding disabled Obsidian re-enables the built-in preset instead of adding a duplicate custom entry
  doc = addInstalledApp(doc, { name: "Obsidian", bundle: "md.obsidian" });
  assert.ok(doc.apps.includes("obsidian"));
  assert.ok(!doc.disabledApps.includes("obsidian"));

  // Adding a brand-new app (including CJK name) generates a valid unique ID passing config()
  doc = addInstalledApp(doc, { name: "Cursor", bundle: "com.todesktop.230313mzl4w4u92" });
  doc = addInstalledApp(doc, { name: "微信", bundle: "com.tencent.xinWeChat" });
  const parsed = config(JSON.stringify(doc));
  assert.ok(parsed.some((a) => a.label === "Cursor" && a.launch.macos[0].bundle === "com.todesktop.230313mzl4w4u92"));
  assert.ok(parsed.some((a) => a.label === "微信" && a.launch.macos[0].bundle === "com.tencent.xinWeChat"));

  // slugifyAppId avoids reserved IDs & collisions
  assert.notEqual(slugifyAppId("default", new Set()), "default");
  assert.notEqual(slugifyAppId("reveal", new Set()), "reveal");
  assert.equal(slugifyAppId("Cursor", new Set(["cursor"])), "cursor-2");
});

test("EA4 [RC2]: app-config.js is byte-identical across all 4 consuming mods", () => {
  const mods = ["powertools-settings", "file-explorer", "project-search", "spaces-sidebar"];
  const contents = mods.map((m) => fs.readFileSync(path.resolve(`overlay/mods/${m}/app-config.js`), "utf8"));
  for (let i = 1; i < contents.length; i++) {
    assert.equal(contents[i], contents[0], `app-config.js mismatch between ${mods[0]} and ${mods[i]}`);
  }
});

test("EA5 [I-APPS-UPGRADE-SAFE]: 500 fuzz legacy external-apps.json with retired preset strings never throw and auto-heal defaults", () => {
  // Exact real-world counterexample from legacy upgrade
  const legacyRaw = JSON.stringify({
    apps: ["codebuddy-cn", "ego-lite"],
    disabledApps: ["vscode", "obsidian", "textedit"],
  });
  const healed = readApps(legacyRaw);
  assert.deepEqual(healed.apps, defaultEnabledIds);
  assert.ok(!healed.disabledApps.includes("vscode"));
  assert.ok(healed.disabledApps.includes("obsidian") && healed.disabledApps.includes("textedit"));
  const resolved = config(legacyRaw);
  assert.deepEqual(resolved.map((x) => x.id), defaultPresetIds);

  // Explicit empty apps array with no retired presets stays empty
  assert.deepEqual(config(JSON.stringify({ apps: [] })), []);
  assert.deepEqual(readApps(JSON.stringify({ apps: [], disabledApps: ["vscode"] })).apps, []);

  // appLabel never crashes on unknown bare string
  assert.equal(appLabel("retired-app"), "retired-app");

  // Deterministic PRNG fuzz across 500 randomized legacy/mixed payloads
  let seed = 0x51a7f3c1;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const retiredPool = ["codebuddy-cn", "ego-lite", "old-editor", "legacy-browser", "retired-1", "deleted-preset"];
  const validPool = Object.keys(presets);

  for (let trial = 0; trial < 500; trial++) {
    const apps = [];
    const disabledApps = [];
    const nApps = Math.floor(rnd() * 6);
    for (let i = 0; i < nApps; i++) {
      const r = rnd();
      if (r < 0.45) apps.push(retiredPool[Math.floor(rnd() * retiredPool.length)]);
      else if (r < 0.8) apps.push(validPool[Math.floor(rnd() * validPool.length)]);
      else {
        const cid = `custom-${trial}-${i}`;
        apps.push({ id: cid, label: `Custom ${i}`, targets: ["file"], launch: { macos: { bundle: `com.example.c${i}` } } });
      }
    }
    const nDis = Math.floor(rnd() * 5);
    for (let i = 0; i < nDis; i++) {
      disabledApps.push(rnd() < 0.5 ? retiredPool[Math.floor(rnd() * retiredPool.length)] : validPool[Math.floor(rnd() * validPool.length)]);
    }
    const payload = JSON.stringify({ apps, disabledApps });
    const doc = readApps(payload);
    assert.ok(Array.isArray(doc.apps));
    for (const item of [...doc.apps, ...(doc.disabledApps ?? [])]) {
      if (typeof item === "string") {
        assert.ok(Object.hasOwn(presets, item), `retired preset "${item}" must be stripped`);
      }
    }
    const allIds = [...doc.apps, ...(doc.disabledApps ?? [])].map((e) => (typeof e === "string" ? e : e.id));
    assert.equal(new Set(allIds).size, allIds.length, "cleaned doc must have unique IDs");
    // config() must accept the cleaned doc without throwing
    const cfgOut = config(JSON.stringify({ apps: doc.apps }));
    assert.ok(Array.isArray(cfgOut));
  }
});
