import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { config, defaultPresetIds, defaults, presets } from "../overlay/mods/powertools-settings/app-config.js";
import {
  addInstalledApp,
  defaultDisabledIds,
  defaultEnabledIds,
  parseInstalledAppsOutput,
  readApps,
  slugifyAppId,
} from "../overlay/mods/powertools-settings/apps.js";

test("EA1: default external apps enable CodeBuddy CN & ego lite and disable legacy 3 presets", () => {
  assert.deepEqual(defaultPresetIds, ["codebuddy-cn", "ego-lite"]);
  assert.deepEqual(defaults.map((d) => d.id), ["codebuddy-cn", "ego-lite"]);
  assert.equal(presets["codebuddy-cn"].launch.macos[0].bundle, "com.tencent.codebuddycn");
  assert.equal(presets["ego-lite"].launch.macos[0].bundle, "com.citrolabs.ego.lite");

  const doc = readApps(null);
  assert.deepEqual(doc.apps, defaultEnabledIds);
  assert.deepEqual(doc.disabledApps, defaultDisabledIds);
  assert.ok(doc.disabledApps.includes("vscode"));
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
  // Adding already-enabled CodeBuddy CN is a no-op
  const same = addInstalledApp(doc, { name: "CodeBuddy CN", bundle: "com.tencent.codebuddycn" });
  assert.deepEqual(same.apps, doc.apps);

  // Adding disabled VS Code re-enables the built-in preset instead of adding a duplicate custom entry
  doc = addInstalledApp(doc, { name: "Visual Studio Code", bundle: "com.microsoft.VSCode" });
  assert.ok(doc.apps.includes("vscode"));
  assert.ok(!doc.disabledApps.includes("vscode"));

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
