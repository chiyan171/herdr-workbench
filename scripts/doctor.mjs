#!/usr/bin/env node
// Preflight & runtime capability doctor for Herdr Workbench.
// Usage: node scripts/doctor.mjs [--json] [--target <dir>]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultExtraDirs, detectExecutable } from "./install-lib.mjs";
import { findChrome } from "../overlay/mods/file-editor/html-daemon.mjs";
import { trashBatchTimestampMs } from "../overlay/mods/session-manager/session-ops.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TESTED_HERDR_MIN = "0.1.16";
const TESTED_HERDR_MAX_EXCL = "0.2.0";

function parseSemver(v) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ""));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

function semverGte(a, b) {
  const av = parseSemver(a), bv = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (av[i] !== bv[i]) return av[i] > bv[i];
  }
  return true;
}

const WIN_FIX_HINTS = {
  node: "winget install OpenJS.NodeJS.LTS  # or download Node 24 LTS zip from https://nodejs.org",
  "herdr-app": 'powershell -c "irm https://releases.herdr.dev/app/install.ps1 | iex"',
  rg: "winget install BurntSushi.ripgrep.MSVC",
  "terminal-browser": "Optional on Windows (Microsoft Edge / Chrome handles HTML previews)",
  pdftoppm: "winget install oschwartz10612.Poppler  # or extract poppler-windows into %LOCALAPPDATA%\\Programs\\poppler",
  soffice: "winget install TheDocumentFoundation.LibreOffice",
  gh: "winget install GitHub.cli && gh auth login",
  glab: "winget install GLab.GLab && glab auth login",
  hb: "Install hopback (hb) from https://github.com/avgvi/hopback",
  sips: "Optional on Windows (install ImageMagick: winget install ImageMagick.ImageMagick)",
};

function detectWindowsBrowser() {
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const cands = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(localApp, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(localApp, "Microsoft", "Edge", "Application", "msedge.exe"),
  ];
  return cands.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || null;
}

export async function runDoctor({
  targetDir = process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app"),
  pathEnv = process.env.PATH || "",
  extraDirs = null,
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.versions.node,
} = {}) {
  const resolvedExtraDirs = Array.isArray(extraDirs) ? extraDirs : defaultExtraDirs(platform, process.env);
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "manifest.json"), "utf8"));
  } catch {
    manifest = { engines: { node: ">=22.5.0", os: ["darwin"], osExperimental: ["linux", "win32"] }, dependencies: {} };
  }

  let hasNodeSqlite = false;
  try {
    await import("node:sqlite");
    hasNodeSqlite = true;
  } catch {
    hasNodeSqlite = false;
  }

  const checks = [];
  const osSupported = (manifest.engines?.os ?? ["darwin"]).includes(platform);
  const osExp = (manifest.engines?.osExperimental ?? []).includes(platform);
  checks.push({
    id: "platform",
    level: "required",
    status: osSupported ? "ok" : osExp ? "warn" : "fail",
    detail: `${platform}/${arch}${osSupported ? " (supported)" : osExp ? " (experimental)" : " (unsupported)"}`,
    fix: osSupported ? null : platform === "win32"
      ? "Windows x64 support is active; run doctor after installing recommended tools."
      : "Herdr Workbench is macOS-first (Apple Silicon & Intel); Linux support is experimental.",
  });

  const minNode = String(manifest.engines?.node ?? ">=22.5.0").replace(/^>=/, "");
  const nodeOk = semverGte(nodeVersion, minNode) && hasNodeSqlite;
  checks.push({
    id: "node-runtime",
    level: "required",
    status: nodeOk ? "ok" : "warn",
    detail: `Node v${nodeVersion} (node:sqlite: ${hasNodeSqlite ? "available" : "missing, requires >= 22.5.0"})`,
    fix: nodeOk ? null : platform === "win32"
      ? WIN_FIX_HINTS.node
      : "brew install node  # upgrade to Node >= 22.5 for node:sqlite (Annotator CDP & SQLite sessions)",
  });

  const deps = manifest.dependencies ?? {};
  for (const level of ["required", "recommended", "optional"]) {
    for (const dep of deps[level] ?? []) {
      if (platform === "win32" && dep.bin === "sips") {
        const magickPath = detectExecutable("magick", { pathEnv, extraDirs: resolvedExtraDirs, platform });
        checks.push({
          id: "bin:sips",
          level,
          status: "ok",
          bin: dep.bin,
          path: magickPath,
          feature: dep.feature,
          detail: magickPath ? `sips skipped on win32 (magick -> ${magickPath})` : "sips is macOS-only (native PNG/JPG/GIF/WebP/SVG work without sips)",
          fix: null,
        });
        continue;
      }
      const binPath = detectExecutable(dep.bin, { pathEnv, extraDirs: resolvedExtraDirs, platform });
      const fixHint = platform === "win32" ? (WIN_FIX_HINTS[dep.bin] || dep.install) : dep.install;
      checks.push({
        id: `bin:${dep.bin}`,
        level,
        status: binPath ? "ok" : (level === "required" ? "fail" : "warn"),
        bin: dep.bin,
        path: binPath,
        feature: dep.feature,
        detail: binPath ? `${dep.bin} -> ${binPath}` : `${dep.bin} not found (${dep.feature})`,
        fix: binPath ? null : fixHint,
      });
    }
  }

  if (platform === "darwin") {
    let browser = null;
    try { browser = findChrome(os.homedir()); } catch {}
    checks.push({
      id: "html-browser",
      level: "recommended",
      status: browser ? "ok" : "warn",
      detail: browser ? `browser -> ${browser}` : "no Chrome, Chromium, Brave or Edge (HTML and Mermaid previews)",
      fix: browser ? null : "brew install --cask google-chrome",
    });
  }

  // Check installed overlay state
  const installer = platform === "win32" ? "powershell -ExecutionPolicy Bypass -File .\\install.ps1" : "bash install.sh";
  const modsDir = path.join(targetDir, "mods");
  const modCount = fs.existsSync(modsDir)
    ? fs.readdirSync(modsDir).filter((d) => { try { return fs.statSync(path.join(modsDir, d)).isDirectory(); } catch { return false; } }).length
    : 0;
  const layoutOk = fs.existsSync(path.join(targetDir, "layouts", "herdr-powertools.json"));
  checks.push({
    id: "overlay-installed",
    level: "recommended",
    status: modCount >= 20 && layoutOk ? "ok" : "warn",
    detail: `${modCount} mod(s) in ${targetDir}, layout=${layoutOk ? "present" : "missing"}`,
    fix: modCount >= 20 && layoutOk ? null : installer,
  });

  const webPrefsPath = path.join(targetDir, "data", "browser-annotator", "web-prefs.json");
  let webPrefs = null;
  if (fs.existsSync(webPrefsPath)) {
    try { webPrefs = JSON.parse(fs.readFileSync(webPrefsPath, "utf8")); } catch {}
  }
  const hasTb = Boolean(checks.find((c) => c.id === "bin:terminal-browser")?.path);
  const wvBin = path.join(targetDir, "data", "web-viewer", "herdr-webview");
  const drBin = path.join(targetDir, "data", "docview", "herdr-docrender");
  const hasSwiftc = platform === "darwin" && Boolean(detectExecutable("swiftc", { pathEnv, extraDirs: [...resolvedExtraDirs, "/usr/bin"], platform }));
  const hasNativeWv = platform === "darwin" && (fs.existsSync(wvBin) || hasSwiftc);
  const winBrowser = platform === "win32" ? detectWindowsBrowser() : null;
  const effectivePolicy = webPrefs?.openPolicy || ((hasNativeWv || hasTb) ? "builtin" : "external");
  const effectiveEngine = webPrefs?.engine || "auto";
  const webAligned = !(effectivePolicy === "builtin" && !hasNativeWv && !hasTb);
  checks.push({
    id: "web-browser-mode",
    level: "recommended",
    status: webAligned ? "ok" : "warn",
    detail: platform === "win32"
      ? `openPolicy=${effectivePolicy}, engine=${effectiveEngine}, html-browser=${winBrowser ? path.basename(winBrowser) : "missing"}, docrender=${checks.find((c) => c.id === "bin:pdftoppm")?.path ? "poppler" : "pure-js-ooxml"}`
      : `openPolicy=${effectivePolicy}, engine=${effectiveEngine}, native-webview=${fs.existsSync(wvBin) ? "compiled" : hasNativeWv ? "swiftc-ready" : "unavailable"}, native-docrender=${fs.existsSync(drBin) ? "compiled" : (platform === "darwin" && hasSwiftc) ? "swiftc-ready" : "poppler-fallback"}, terminal-browser=${hasTb ? "installed" : "missing"}`,
    fix: webAligned ? null : (platform === "win32" ? "Set openPolicy=external in Power Tools Settings or install Microsoft Edge / Chrome" : "xcode-select --install  # or brew install --cask terminal-browser"),
  });

  // Upstream Herdr host version compatibility guard (catches 0.2.x breaking host jumps early)
  const herdrBin = checks.find((c) => c.id === "bin:herdr-app")?.path;
  if (herdrBin) {
    let rawVer = "";
    try { rawVer = execFileSync(herdrBin, ["--version"], { encoding: "utf8", timeout: 3000 }).trim(); } catch {}
    const parsed = parseSemver(rawVer);
    const hasVer = parsed[0] > 0 || parsed[1] > 0 || parsed[2] > 0;
    const inRange = hasVer && semverGte(rawVer, TESTED_HERDR_MIN) && !semverGte(rawVer, TESTED_HERDR_MAX_EXCL);
    checks.push({
      id: "herdr-host-compat",
      level: "recommended",
      status: !hasVer ? "warn" : inRange ? "ok" : "warn",
      detail: hasVer
        ? `${rawVer} (tested: >=${TESTED_HERDR_MIN} <${TESTED_HERDR_MAX_EXCL})`
        : "could not parse herdr-app --version",
      fix: inRange ? null : `Herdr upgraded outside tested 0.1.x range; run '${installer}' and check all mods via 'herdr-app check'.`,
    });
  }

  // Disk budget guard for session-manager trash & recovery generations
  const dirSize = (p) => {
    let n = 0;
    try {
      const st = fs.lstatSync(p);
      if (!st.isDirectory()) return st.size;
      for (const e of fs.readdirSync(p)) n += dirSize(path.join(p, e));
    } catch {}
    return n;
  };
  const trashDir = path.join(targetDir, "data", "session-manager", "trash");
  const nowMs = Date.now();
  let reclaimableTrashBytes = 0;
  let protectedUndoBytes = 0;
  if (fs.existsSync(trashDir)) {
    for (const ent of fs.readdirSync(trashDir)) {
      const full = path.join(trashDir, ent);
      const sz = dirSize(full);
      const ts = trashBatchTimestampMs(ent, full);
      if (nowMs - ts < 10 * 60 * 1000) protectedUndoBytes += sz;
      else reclaimableTrashBytes += sz;
    }
  }
  const trashMb = +(reclaimableTrashBytes / (1024 * 1024)).toFixed(1);
  const undoMb = +(protectedUndoBytes / (1024 * 1024)).toFixed(1);
  const gensRoot = path.join(targetDir, "data", "herdr-recovery", "generations");
  const genCount = fs.existsSync(gensRoot)
    ? fs.readdirSync(gensRoot).filter((d) => d !== "latest" && fs.existsSync(path.join(gensRoot, d, "manifest.json"))).length
    : 0;
  const objectsMb = +(dirSize(path.join(targetDir, "data", "herdr-recovery", "objects")) / (1024 * 1024)).toFixed(1);
  const diskOk = trashMb <= 100 && genCount <= 10;
  checks.push({
    id: "data-disk-budget",
    level: "optional",
    status: diskOk ? "ok" : "warn",
    detail: `session-trash=${trashMb} MB${undoMb > 0 ? ` (+${undoMb} MB undo)` : ""} (cap 100 MB), recovery-generations=${genCount} (cap 10), recovery-objects=${objectsMb} MB`,
    fix: diskOk ? null : "Run: node ~/.config/herdr-app/mods/session-manager/session-ops.mjs ~/.config/herdr-app/data/session-manager/overrides.json '' prune '{}'",
  });

  const summary = {
    ok: checks.filter((c) => c.status === "ok").length,
    warn: checks.filter((c) => c.status === "warn").length,
    fail: checks.filter((c) => c.status === "fail").length,
    ready: checks.every((c) => !(c.level === "required" && c.status === "fail")),
  };
  return { version: manifest.version || "1.0.0", targetDir, platform, arch, summary, checks };
}

if (process.argv[1] && (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) || (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })())) {
  const argv = process.argv.slice(2);
  let json = false;
  let targetDir = process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");
  let noExtraDirs = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") json = true;
    else if (argv[i] === "--target" && argv[i + 1]) targetDir = argv[++i];
    else if (argv[i] === "--strict-path") noExtraDirs = true;
  }
  runDoctor({ targetDir, ...(noExtraDirs ? { extraDirs: [] } : {}) }).then((report) => {
    if (json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      console.log(`Herdr Workbench Doctor (v${report.version}) — target: ${report.targetDir}`);
      for (const c of report.checks) {
        const icon = c.status === "ok" ? "[OK]" : c.status === "warn" ? "[WARN]" : "[FAIL]";
        console.log(`  ${icon.padEnd(6)} ${c.id.padEnd(22)} ${c.detail}`);
        if (c.fix) console.log(`         -> fix: ${c.fix}`);
      }
      console.log(`Summary: ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.fail} fail (ready=${report.summary.ready})`);
    }
    if (!report.summary.ready) process.exitCode = 1;
  });
}
