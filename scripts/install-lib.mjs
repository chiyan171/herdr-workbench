#!/usr/bin/env node
// Pure, testable installer engine for Herdr Workbench:
// - Non-destructive settings.json & keys.json merge (never clobbers user appearance/zoom/custom keys)
// - Atomic generation snapshots + byte-exact --rollback + safe --uninstall (preserves personal data/)
// - Runtime environment discovery & initial web-prefs.json auto-selection (builtin vs external)

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const WEB_POLICIES = new Set(["builtin", "split", "external"]);
const MANAGED_CONFIG_FILES = [
  "settings.json",
  "keys.json",
  "layouts/herdr-powertools.json",
  "data/browser-annotator/web-prefs.json",
  "data/herdr-workbench/runtime-env.json",
];

function readJsonSafe(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = JSON.stringify(obj, null, 2) + "\n";
  if (fs.existsSync(filePath)) {
    try {
      if (fs.readFileSync(filePath, "utf8") === content) return false;
    } catch {}
  }
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
  return true;
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function mergeSettings(existing, preset, { applyUiPreset = false } = {}) {
  const cur = isPlainObject(existing) ? existing : null;
  const pre = isPlainObject(preset) ? preset : {};
  if (applyUiPreset) {
    const base = cur ? { ...cur } : {};
    return {
      ...base,
      ...pre,
      layouts: {
        ...(isPlainObject(base.layouts) ? base.layouts : {}),
        ...(isPlainObject(pre.layouts) ? pre.layouts : {}),
      },
    };
  }
  if (!cur || Object.keys(cur).length === 0) {
    return {
      layouts: isPlainObject(pre.layouts) ? pre.layouts : { main: { pane_gaps: "4" } },
    };
  }
  const next = { ...cur };
  if (isPlainObject(pre.layouts)) {
    const curLayouts = isPlainObject(cur.layouts) ? { ...cur.layouts } : {};
    for (const [k, v] of Object.entries(pre.layouts)) {
      if (!Object.hasOwn(curLayouts, k)) curLayouts[k] = v;
    }
    next.layouts = curLayouts;
  }
  return next;
}

export const OBSOLETE_MODS = ["session-park"];
export const OBSOLETE_KEY_COMMAND_PREFIXES = ["session-park."];

export function mergeKeys(existing, overlayKeys) {
  const cur = isPlainObject(existing) ? existing : {};
  const add = isPlainObject(overlayKeys) ? overlayKeys : {};
  const out = {};
  for (const [scope, bindings] of Object.entries(cur)) {
    if (!isPlainObject(bindings)) {
      out[scope] = bindings;
      continue;
    }
    const cleaned = {};
    for (const [combo, cmd] of Object.entries(bindings)) {
      const cmdStr = typeof cmd === "string" ? cmd : "";
      if (OBSOLETE_KEY_COMMAND_PREFIXES.some((p) => cmdStr.startsWith(p))) continue;
      cleaned[combo] = cmd;
    }
    out[scope] = cleaned;
  }
  for (const [scope, bindings] of Object.entries(add)) {
    if (!isPlainObject(bindings)) {
      if (!Object.hasOwn(out, scope)) out[scope] = bindings;
      continue;
    }
    const target = isPlainObject(out[scope]) ? { ...out[scope] } : {};
    for (const [combo, cmd] of Object.entries(bindings)) {
      if (!Object.hasOwn(target, combo)) target[combo] = cmd;
    }
    out[scope] = target;
  }
  return out;
}

export function resolveInitialWebPrefs(existingPrefs, { hasTerminalBrowser = false } = {}) {
  const cur = isPlainObject(existingPrefs) ? existingPrefs : {};
  const hasExplicitPolicy = typeof cur.openPolicy === "string" && WEB_POLICIES.has(cur.openPolicy);
  return {
    ...cur,
    openPolicy: hasExplicitPolicy ? cur.openPolicy : (hasTerminalBrowser ? "builtin" : "external"),
    viewportPreset: typeof cur.viewportPreset === "string" && cur.viewportPreset ? cur.viewportPreset : "auto",
    layoutFix: cur.layoutFix !== false,
  };
}

export function detectExecutable(binName, { pathEnv = process.env.PATH || "", extraDirs = [] } = {}) {
  const dirs = [
    ...String(pathEnv).split(path.delimiter).filter(Boolean),
    ...extraDirs,
  ];
  const seen = new Set();
  for (const d of dirs) {
    if (seen.has(d)) continue;
    seen.add(d);
    const cand = path.join(d, binName);
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      if (fs.statSync(cand).isFile()) return cand;
    } catch {}
  }
  return null;
}

const MAX_GENERATIONS = 10;

export function pruneGenerations(gensRoot, maxKeep = MAX_GENERATIONS) {
  if (!gensRoot || !fs.existsSync(gensRoot) || maxKeep < 2) return { removed: 0, kept: 0 };
  const gens = fs.readdirSync(gensRoot)
    .filter((d) => d !== "latest" && fs.existsSync(path.join(gensRoot, d, "manifest.json")))
    .sort();
  if (gens.length <= maxKeep) return { removed: 0, kept: gens.length };
  // Always preserve gens[0] (pre-install baseline for --uninstall) + newest (maxKeep - 1) generations
  const keepSet = new Set([gens[0], ...gens.slice(-(maxKeep - 1))]);
  let removed = 0;
  for (const g of gens) {
    if (keepSet.has(g)) continue;
    try { fs.rmSync(path.join(gensRoot, g), { recursive: true, force: true }); removed++; } catch {}
  }
  return { removed, kept: gens.length - removed };
}

export function createGenerationSnapshot(targetDir, overlayDir, genId = null) {
  const id = genId || new Date().toISOString().replace(/[:.]/g, "-");
  const gensRoot = path.join(targetDir, "data", "herdr-recovery", "generations");
  const genDir = path.join(gensRoot, id);
  const filesDir = path.join(genDir, "files");
  fs.mkdirSync(filesDir, { recursive: true });

  const preExisting = [];
  const absentBefore = [];
  for (const rel of MANAGED_CONFIG_FILES) {
    const abs = path.join(targetDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const bak = path.join(filesDir, rel);
      fs.mkdirSync(path.dirname(bak), { recursive: true });
      fs.copyFileSync(abs, bak);
      preExisting.push({ rel, sha256: sha256File(abs) });
    } else {
      absentBefore.push(rel);
    }
  }

  const overlayModsDir = path.join(overlayDir, "mods");
  const overlayMods = fs.existsSync(overlayModsDir)
    ? fs.readdirSync(overlayModsDir).filter((d) => fs.statSync(path.join(overlayModsDir, d)).isDirectory()).sort()
    : [];
  const absentModsBefore = overlayMods.filter((m) => !fs.existsSync(path.join(targetDir, "mods", m)));

  const manifest = {
    id,
    createdAt: new Date().toISOString(),
    targetDir,
    preExisting,
    absentBefore,
    overlayMods,
    absentModsBefore,
  };
  writeJsonAtomic(path.join(genDir, "manifest.json"), manifest);
  fs.writeFileSync(path.join(gensRoot, "latest"), `${id}\n`, "utf8");
  pruneGenerations(gensRoot);
  return { id, genDir, manifest };
}

export function rollbackLatestGeneration(targetDir) {
  const gensRoot = path.join(targetDir, "data", "herdr-recovery", "generations");
  const latestFile = path.join(gensRoot, "latest");
  if (!fs.existsSync(latestFile)) {
    return { ok: false, error: "No recorded install generation found to roll back." };
  }
  const genId = fs.readFileSync(latestFile, "utf8").trim();
  const genDir = path.join(gensRoot, genId);
  const manifest = readJsonSafe(path.join(genDir, "manifest.json"), null);
  if (!manifest) {
    return { ok: false, error: `Generation manifest missing or corrupted: ${genId}` };
  }

  const restored = [];
  for (const item of manifest.preExisting ?? []) {
    const src = path.join(genDir, "files", item.rel);
    const dst = path.join(targetDir, item.rel);
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      restored.push(item.rel);
    }
  }
  const removed = [];
  for (const rel of manifest.absentBefore ?? []) {
    const dst = path.join(targetDir, rel);
    if (fs.existsSync(dst)) {
      fs.rmSync(dst, { force: true });
      removed.push(rel);
    }
  }
  for (const m of manifest.absentModsBefore ?? []) {
    const modDir = path.join(targetDir, "mods", m);
    if (fs.existsSync(modDir)) {
      fs.rmSync(modDir, { recursive: true, force: true });
      removed.push(`mods/${m}`);
    }
  }

  // Pop the rolled-back generation so repeated --rollback walks strictly backwards (gen3 -> gen2 -> gen1 -> empty)
  fs.rmSync(genDir, { recursive: true, force: true });
  const remaining = fs.readdirSync(gensRoot)
    .filter((d) => d !== "latest" && fs.existsSync(path.join(gensRoot, d, "manifest.json")))
    .sort();
  if (remaining.length > 0) {
    fs.writeFileSync(latestFile, `${remaining[remaining.length - 1]}\n`, "utf8");
  } else {
    try { fs.unlinkSync(latestFile); } catch {}
  }

  return { ok: true, genId, restored, removed };
}

export function uninstallWorkbench(targetDir, overlayDir) {
  const gensRoot = path.join(targetDir, "data", "herdr-recovery", "generations");
  let restoredConfigs = [];
  if (fs.existsSync(gensRoot)) {
    const gens = fs.readdirSync(gensRoot)
      .filter((d) => d !== "latest" && fs.existsSync(path.join(gensRoot, d, "manifest.json")))
      .sort();
    if (gens.length > 0) {
      // Restore pre-install settings/keys from the earliest snapshot
      const earliestDir = path.join(gensRoot, gens[0]);
      const manifest = readJsonSafe(path.join(earliestDir, "manifest.json"), null);
      for (const item of manifest?.preExisting ?? []) {
        if (item.rel !== "settings.json" && item.rel !== "keys.json") continue;
        const src = path.join(earliestDir, "files", item.rel);
        const dst = path.join(targetDir, item.rel);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, dst);
          restoredConfigs.push(item.rel);
        }
      }
      for (const rel of manifest?.absentBefore ?? []) {
        if (rel === "settings.json" || rel === "keys.json") {
          const dst = path.join(targetDir, rel);
          if (fs.existsSync(dst)) fs.rmSync(dst, { force: true });
        }
      }
    }
  }

  const removed = [];
  const overlayModsDir = path.join(overlayDir, "mods");
  if (fs.existsSync(overlayModsDir)) {
    for (const m of fs.readdirSync(overlayModsDir)) {
      const dst = path.join(targetDir, "mods", m);
      if (fs.existsSync(dst)) {
        fs.rmSync(dst, { recursive: true, force: true });
        removed.push(`mods/${m}`);
      }
    }
  }
  const layoutFile = path.join(targetDir, "layouts", "herdr-powertools.json");
  if (fs.existsSync(layoutFile)) {
    fs.rmSync(layoutFile, { force: true });
    removed.push("layouts/herdr-powertools.json");
  }
  const runtimeFile = path.join(targetDir, "data", "herdr-workbench", "runtime-env.json");
  if (fs.existsSync(runtimeFile)) {
    fs.rmSync(runtimeFile, { force: true });
    removed.push("data/herdr-workbench/runtime-env.json");
  }
  // Personal user data under data/prompt-manager, data/scheduler, data/session-manager is NEVER deleted.
  return { ok: true, restoredConfigs, removed };
}

export function mergeInstallConfigs({ targetDir, overlayDir, applyUiPreset = false, hasTerminalBrowser = false }) {
  const existingSettings = readJsonSafe(path.join(targetDir, "settings.json"), null);
  const presetSettings = readJsonSafe(path.join(overlayDir, "settings.json"), {});
  const nextSettings = mergeSettings(existingSettings, presetSettings, { applyUiPreset });
  const settingsChanged = writeJsonAtomic(path.join(targetDir, "settings.json"), nextSettings);

  const existingKeys = readJsonSafe(path.join(targetDir, "keys.json"), null);
  const overlayKeys = readJsonSafe(path.join(overlayDir, "keys.json"), {});
  const nextKeys = mergeKeys(existingKeys, overlayKeys);
  const keysChanged = writeJsonAtomic(path.join(targetDir, "keys.json"), nextKeys);

  const webPrefsPath = path.join(targetDir, "data", "browser-annotator", "web-prefs.json");
  const existingWebPrefs = readJsonSafe(webPrefsPath, null);
  const nextWebPrefs = resolveInitialWebPrefs(existingWebPrefs, { hasTerminalBrowser });
  const webPrefsChanged = writeJsonAtomic(webPrefsPath, nextWebPrefs);

  const removedObsoleteMods = [];
  for (const modName of OBSOLETE_MODS) {
    const modDir = path.join(targetDir, "mods", modName);
    if (fs.existsSync(modDir)) {
      fs.rmSync(modDir, { recursive: true, force: true });
      removedObsoleteMods.push(modName);
    }
  }

  return {
    settingsChanged,
    keysChanged,
    webPrefsChanged,
    openPolicy: nextWebPrefs.openPolicy,
    removedObsoleteMods,
  };
}

function parseArgs(argv) {
  const opts = { cmd: argv[0] || "", target: "", overlay: "", applyUiPreset: false, hasTerminalBrowser: false, nodeBin: "", tbBin: "" };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--target" && argv[i + 1]) opts.target = argv[++i];
    else if (a === "--overlay" && argv[i + 1]) opts.overlay = argv[++i];
    else if (a === "--apply-ui-preset") opts.applyUiPreset = true;
    else if (a === "--has-terminal-browser") opts.hasTerminalBrowser = true;
    else if (a === "--node-bin" && argv[i + 1]) opts.nodeBin = argv[++i];
    else if (a === "--tb-bin" && argv[i + 1]) opts.tbBin = argv[++i];
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.cmd === "snapshot") {
    const res = createGenerationSnapshot(opts.target, opts.overlay);
    process.stdout.write(JSON.stringify({ ok: true, id: res.id, genDir: res.genDir }) + "\n");
  } else if (opts.cmd === "merge-config") {
    const res = mergeInstallConfigs({
      targetDir: opts.target,
      overlayDir: opts.overlay,
      applyUiPreset: opts.applyUiPreset,
      hasTerminalBrowser: opts.hasTerminalBrowser,
    });
    process.stdout.write(JSON.stringify({ ok: true, ...res }) + "\n");
  } else if (opts.cmd === "write-runtime") {
    const extraDirs = ["/opt/homebrew/bin", "/usr/local/bin", path.join(process.env.HOME || "", ".local/bin")];
    const rt = {
      node: opts.nodeBin || detectExecutable("node", { extraDirs }) || process.execPath,
      terminalBrowser: opts.tbBin || detectExecutable("terminal-browser", { extraDirs }) || null,
      rg: detectExecutable("rg", { extraDirs }),
      gh: detectExecutable("gh", { extraDirs }),
      glab: detectExecutable("glab", { extraDirs }),
      platform: process.platform,
      arch: process.arch,
      updatedAt: new Date().toISOString(),
    };
    const outPath = path.join(opts.target, "data", "herdr-workbench", "runtime-env.json");
    writeJsonAtomic(outPath, rt);
    process.stdout.write(JSON.stringify({ ok: true, path: outPath, runtime: rt }) + "\n");
  } else if (opts.cmd === "rollback") {
    const res = rollbackLatestGeneration(opts.target);
    process.stdout.write(JSON.stringify(res) + "\n");
    if (!res.ok) process.exitCode = 1;
  } else if (opts.cmd === "uninstall") {
    const res = uninstallWorkbench(opts.target, opts.overlay);
    process.stdout.write(JSON.stringify(res) + "\n");
  } else {
    process.stderr.write(`Unknown install-lib command: ${opts.cmd}\n`);
    process.exitCode = 1;
  }
}
