#!/usr/bin/env node
// Pure, testable installer engine for Herdr Workbench:
// - Non-destructive settings.json & keys.json merge (never clobbers user appearance/zoom/custom keys)
// - Atomic generation snapshots + byte-exact --rollback + safe --uninstall (preserves personal data/)
// - Runtime environment discovery & initial web-prefs.json auto-selection (builtin vs external)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const WEB_POLICIES = new Set(["builtin", "split", "external"]);
const POWERTOOLS_LAYOUT = "herdr-powertools", LAYOUT_BEFORE = "herdr-workbench.layoutBefore";
const REPLACED_DEFAULT_KEYS = {
  "cmd-shift-l": { from: "layout.switch", to: "spaces-sidebar.layout-locked" },
  "cmd-n": { from: "space.new", to: "spaces-sidebar.new-space" },
  "cmd-w": { from: "tab.close", to: "tabs-names.close-tab" },
  "cmd-shift-w": { from: "pane.close", to: "tabs-names.close-pane" },
  "ctrl-shift-w": { from: "tab.close", to: "tabs-names.close-tab" },
  "ctrl-shift-x": { from: "pane.close", to: "tabs-names.close-pane" },
};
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

// Strict JSON reader: ENOENT/ENOTDIR -> missing, non-ENOENT I/O errors (EIO/EACCES) ALWAYS throw,
// and JSON parse failures return status="corrupt" instead of masquerading as missing.
function readJsonClassified(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
      return { status: "missing", data: null, error: null };
    }
    throw e;
  }
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") {
      return { status: "corrupt", data: null, error: new Error(`Invalid JSON root in ${filePath}`) };
    }
    return { status: "ok", data, error: null };
  } catch (e) {
    return { status: "corrupt", data: null, error: e };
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

// Conflict-free native Windows keybindings aligned with Herdr Windows defaults
// (preserves vanilla ctrl-shift-p/l/b/t/k/n/o/e/z, ctrl-1..9, alt-1..9, terminal ctrl-shift-c/v/f and ctrl-w;
// ctrl-shift-w/x still close a tab and a pane, but by way of the question that keeps work from being lost).
const WINDOWS_OVERLAY_KEYS = {
  global: {
    "ctrl-shift-w": "tabs-names.close-tab",
    "ctrl-shift-x": "tabs-names.close-pane",
    "ctrl-shift-r": "mod.open:hopback",
    "ctrl-shift-.": "mod.open:hopback-continue",
    "ctrl-o": "mod.open:go-to-file",
    "ctrl-alt-e": "tabs-names.toggle-editor",
    "ctrl-shift-s": "tabs-names.toggle-sessions",
    "ctrl-alt-s": "tabs-names.toggle-sessions-tab",
    "alt-shift-k": "tabs-names.toggle-prompts",
    "ctrl-alt-k": "tabs-names.toggle-prompts-tab",
    "alt-shift-c": "agent-orchestrator.compact-active",
    "alt-shift-t": "tabs-names.toggle-scheduler",
    "ctrl-alt-t": "tabs-names.toggle-scheduler-tab",
    "alt-shift-b": "tabs-names.toggle-browser",
    "ctrl-alt-b": "tabs-names.toggle-browser-tab",
    "ctrl-alt-shift-b": "tabs-names.toggle-dock",
    "ctrl-shift-g": "tabs-names.toggle-git",
    "ctrl-alt-g": "tabs-names.toggle-git-tab",
    "alt-q": "mod.open:quick-actions",
    "ctrl-shift-u": "mod.open:agent-usage",
    "ctrl-shift-h": "hide-names.toggle",
    "ctrl-alt-left": "back-and-forward.back",
    "ctrl-alt-right": "back-and-forward.forward",
    "ctrl-alt-z": "file-explorer.undo",
    "ctrl-shift-f": "project-search.toggle",
    "ctrl-alt-f": "project-search.toggle",
    "f4": "project-search.next",
    "shift-f4": "project-search.prev",
  },
  "mod:file-editor": {
    "ctrl-s": "file-editor.save",
    "ctrl-w": "file-editor.close",
    "ctrl-f": "file-editor.find",
    "ctrl-h": "file-editor.replace",
    "ctrl-alt-f": "file-editor.replace",
    "ctrl-g": "file-editor.find-next",
    "ctrl-shift-g": "file-editor.find-prev",
    "escape": "file-editor.escape",
    "ctrl-shift-v": "file-editor.preview",
    "ctrl-b": "file-editor.bold",
    "ctrl-i": "file-editor.italic",
    "ctrl-e": "file-editor.code",
    "ctrl-k": "file-editor.link",
    "ctrl-shift-x": "file-editor.strike",
    "ctrl-shift-8": "file-editor.bullets",
    "ctrl-shift-7": "file-editor.numbers",
    "ctrl-shift-9": "file-editor.tasks",
    "ctrl-/": "file-editor.comment",
    "alt-up": "file-editor.line-up",
    "alt-down": "file-editor.line-down",
    "ctrl-shift-d": "file-editor.duplicate",
    "ctrl-d": "file-editor.next-same",
    "alt-f3": "file-editor.next-change",
    "alt-shift-f3": "file-editor.prev-change",
    "ctrl-\\": "file-editor.split-right",
    "ctrl-alt-\\": "file-editor.other-side",
    "ctrl-shift-f": "file-editor.search-project",
  },
  "mod:file-editor > Input": {
    "ctrl-f": "file-editor.find",
    "ctrl-shift-f": "file-editor.search-project",
    "ctrl-w": "file-editor.close",
    "ctrl-shift-v": "file-editor.preview",
    "ctrl-\\": "file-editor.split-right",
    "ctrl-alt-\\": "file-editor.other-side",
  },
  "mod:git-diff": {
    "ctrl-f": "git-diff.find",
  },
  "mod:project-search": {
    "alt-up": "project-search.older",
    "alt-down": "project-search.newer",
  },
  "mod:project-search > Input": {
    "ctrl-shift-f": "project-search.toggle",
    "down": "project-search.list",
    "tab": "project-search.tab",
    "shift-tab": "project-search.back-tab",
  },
  "mod:go-to-file > Input": {
    "up": "go-to-file.up",
    "down": "go-to-file.down",
  },
};

export function adaptKeysForPlatform(overlayKeys, platform = process.platform) {
  if (platform === "win32") return WINDOWS_OVERLAY_KEYS;
  return isPlainObject(overlayKeys) ? overlayKeys : {};
}

export function mergeKeys(existing, overlayKeys, { platform = "darwin" } = {}) {
  const cur = isPlainObject(existing) ? existing : {};
  const add = adaptKeysForPlatform(overlayKeys, platform);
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
      // On Windows upgrades from earlier overlays, clean previously injected macOS-only cmd-* overlay bindings
      // when an equivalent Windows binding is being installed (keeps custom user bindings intact).
      if (platform === "win32" && /(?:^|-)cmd(?:-|$)/i.test(combo) && isPlainObject(overlayKeys?.[scope]) && overlayKeys[scope][combo] === cmd) {
        continue;
      }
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
      // Default app shortcuts whose behavior the workbench now routes explicitly.
      const replaced = REPLACED_DEFAULT_KEYS[combo];
      if (replaced && target[combo] === replaced.from && cmd === replaced.to) {
        target[combo] = cmd;
      } else if (!Object.hasOwn(target, combo)) target[combo] = cmd;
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

export function defaultExtraDirs(platform = process.platform, env = process.env) {
  const homeDir = env.USERPROFILE || env.HOME || os.homedir();
  if (platform === "win32") {
    const localApp = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    const progFiles = env.ProgramFiles || "C:\\Program Files";
    const progFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    return [
      path.join(localApp, "Programs", "nodejs"),
      path.join(progFiles, "nodejs"),
      path.join(localApp, "Programs", "herdr-app"),
      path.join(localApp, "Programs", "herdr-core"),
      path.join(localApp, "Programs", "ripgrep"),
      path.join(localApp, "Programs", "poppler", "Library", "bin"),
      path.join(localApp, "Programs", "poppler", "bin"),
      path.join(localApp, "Programs", "LibreOffice", "program"),
      path.join(progFiles, "LibreOffice", "program"),
      path.join(progFilesX86, "LibreOffice", "program"),
      path.join(localApp, "Programs", "gh", "bin"),
      path.join(progFiles, "GitHub CLI"),
      path.join(localApp, "Programs", "glab", "bin"),
      path.join(localApp, "Programs", "ImageMagick"),
      path.join(homeDir, ".volta", "bin"),
      path.join(homeDir, "scoop", "shims"),
      path.join(homeDir, ".cargo", "bin"),
      path.join(homeDir, ".local", "bin"),
      path.join(progFiles, "Git", "cmd"),
      path.join(progFiles, "Git", "bin"),
    ].filter(Boolean);
  }
  return [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(homeDir, ".local", "bin"),
    "/Applications/LibreOffice.app/Contents/MacOS",
  ].filter(Boolean);
}

export function detectExecutable(binName, { pathEnv = process.env.PATH || "", extraDirs = [], platform = process.platform } = {}) {
  const dirs = [
    ...String(pathEnv).split(platform === "win32" ? ";" : ":").filter(Boolean),
    ...extraDirs,
  ];
  const seen = new Set();
  const hasExt = Boolean(path.extname(binName));
  const exts = platform === "win32" && !hasExt ? [".exe", ".cmd", ".bat", ".com"] : [""];
  for (const d of dirs) {
    const key = platform === "win32" ? d.toLowerCase() : d;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const ext of exts) {
      const cand = path.join(d, `${binName}${ext}`);
      try {
        if (platform !== "win32") fs.accessSync(cand, fs.constants.X_OK);
        if (fs.statSync(cand).isFile()) return cand;
      } catch {}
    }
  }
  return null;
}

const MAX_GENERATIONS = 10;
const MANAGED_NATIVE_BINS = [
  "data/web-viewer/herdr-webview",
  "data/docview/herdr-docrender",
  "data/docview/herdr-loconvert",
];

function recoveryRoot(targetDir) {
  return path.join(targetDir, "data", "herdr-recovery");
}
function gensRootOf(targetDir) {
  return path.join(recoveryRoot(targetDir), "generations");
}
function objectsRoot(gensRoot) {
  return path.join(path.dirname(gensRoot), "objects");
}
function baselinePathOf(targetDir) {
  return path.join(recoveryRoot(targetDir), "baseline.json");
}
function txPathOf(targetDir) {
  return path.join(recoveryRoot(targetDir), "tx.json");
}
function recoveryTxPathOf(targetDir) {
  return path.join(recoveryRoot(targetDir), "tx-recovery.json");
}
function lockPathOf(targetDir) {
  return path.join(recoveryRoot(targetDir), ".op.lock");
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code !== "ESRCH";
  }
}

function isProcessGroupAlive(pgid) {
  if (process.platform === "win32") return false;
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e?.code !== "ESRCH";
  }
}

function isLockHolderAlive(cur, host) {
  if (!cur || cur.host !== host) return false;
  if (Number.isInteger(cur.pid) && isPidAlive(cur.pid)) return true;
  if (Number.isInteger(cur.pgid) && cur.pgid > 1 && isProcessGroupAlive(cur.pgid)) return true;
  return false;
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
}

function writeFileAtomic(filePath, text, mode = null) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, text, mode != null ? { encoding: "utf8", mode } : "utf8");
  if (mode != null) { try { fs.chmodSync(tmp, mode); } catch {} }
  fs.renameSync(tmp, filePath);
}

function writePrivateJsonAtomic(filePath, obj) {
  ensurePrivateDir(path.dirname(filePath));
  writeFileAtomic(filePath, `${JSON.stringify(obj, null, 2)}\n`, 0o600);
}

export function acquireTargetLock(targetDir, { ownerPid = process.pid, pgid = 0, timeoutMs = 10000 } = {}) {
  const lockPath = lockPathOf(targetDir);
  const recRoot = path.dirname(lockPath);
  ensurePrivateDir(recRoot);
  const host = os.hostname();
  const token = `${ownerPid}-${crypto.randomBytes(8).toString("hex")}`;
  const effPgid = Number.isInteger(pgid) && pgid > 1 ? pgid : 0;
  const payload = JSON.stringify({
    pid: ownerPid,
    ...(effPgid ? { pgid: effPgid } : {}),
    host,
    token,
    createdAt: new Date().toISOString(),
  }) + "\n";
  // Pre-populate a private candidate file BEFORE linking so lockPath can NEVER exist as 0 bytes!
  const candPath = `${lockPath}.cand.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const reclaimLockPath = `${lockPath}.reclaim.lock`;
  const reclaimToken = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  const reclaimCandPath = `${reclaimLockPath}.cand.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const reclaimPayload = JSON.stringify({ pid: process.pid, host, token: reclaimToken, createdAt: new Date().toISOString() }) + "\n";
  fs.writeFileSync(candPath, payload, { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(candPath, 0o600); } catch {}
  const deadline = Date.now() + timeoutMs;

  try {
    while (true) {
      try {
        fs.linkSync(candPath, lockPath);
        return { ok: true, lockPath, ownerPid, pgid: effPgid, token };
      } catch (e) {
        if (e?.code !== "EEXIST") throw e;
        let st1 = null;
        try {
          st1 = fs.lstatSync(lockPath);
        } catch (le) {
          if (le?.code === "ENOENT" || le?.code === "ENOTDIR") continue;
          throw le;
        }
        const curRes = readJsonClassified(lockPath);
        if (curRes.status === "missing") continue;
        if (curRes.status === "corrupt") {
          throw new Error(`Corrupted target recovery lock requires manual recovery (${lockPath})`);
        }
        const cur = curRes.data;
        if (cur && cur.host === host && cur.pid === ownerPid) {
          return { ok: true, lockPath, ownerPid, pgid: cur.pgid || effPgid, token: cur.token || token, reentrant: true };
        }
        const staleDeadHolder = Boolean(cur && cur.host === host && Number.isInteger(cur.pid) && !isLockHolderAlive(cur, host));
        if (staleDeadHolder) {
          // Serialize stale lock reclamation via PID-owned atomic reclaim lock (ONLY after valid lock record proves holder is dead!).
          let gotReclaim = false;
          let myReclaimIno = null;
          fs.writeFileSync(reclaimCandPath, reclaimPayload, { encoding: "utf8", mode: 0o600 });
          try { fs.chmodSync(reclaimCandPath, 0o600); } catch {}
          try {
            try {
              fs.linkSync(reclaimCandPath, reclaimLockPath);
              gotReclaim = true;
              myReclaimIno = fs.lstatSync(reclaimLockPath).ino;
            } catch (re) {
              if (re?.code === "EEXIST") {
                // Fail-closed: NEVER auto-unlink another holder's .reclaim.lock (eliminates stat->unlink double-acquire!).
                const rcurRes = readJsonClassified(reclaimLockPath);
                if (rcurRes.status === "corrupt") {
                  throw new Error(`Corrupted reclaim lock requires manual recovery (${reclaimLockPath})`);
                }
                const rcur = rcurRes.data;
                const deadReclaimer = Boolean(rcur && rcur.host === host && Number.isInteger(rcur.pid) && !isPidAlive(rcur.pid));
                if (deadReclaimer) {
                  throw new Error(`Stale reclaim lock requires manual recovery (${reclaimLockPath}, dead pid=${rcur.pid})`);
                }
              } else {
                throw re;
              }
            }
          } finally {
            try { fs.unlinkSync(reclaimCandPath); } catch {}
          }
          if (gotReclaim) {
            try {
              let st2 = null;
              try {
                st2 = fs.lstatSync(lockPath);
              } catch (le2) {
                if (le2?.code !== "ENOENT" && le2?.code !== "ENOTDIR") throw le2;
              }
              const cur2Res = st2 ? readJsonClassified(lockPath) : { status: "missing", data: null };
              if (cur2Res.status === "corrupt") {
                throw new Error(`Corrupted target recovery lock requires manual recovery (${lockPath})`);
              }
              const cur2 = cur2Res.data;
              let reclaimStillOurs = false;
              try {
                const rnow = fs.lstatSync(reclaimLockPath);
                const rcurNowRes = readJsonClassified(reclaimLockPath);
                reclaimStillOurs = rnow.ino === myReclaimIno && rcurNowRes.status === "ok" && rcurNowRes.data?.token === reclaimToken;
              } catch (reNow) {
                if (reNow?.code !== "ENOENT" && reNow?.code !== "ENOTDIR") throw reNow;
              }
              const stillSame = reclaimStillOurs && st2 && st1 && st2.ino === st1.ino && (cur2?.token ?? null) === (cur?.token ?? null);
              const stillStale = stillSame && Boolean(cur2 && cur2.host === host && Number.isInteger(cur2.pid) && !isLockHolderAlive(cur2, host));
              if (stillStale) {
                try { fs.unlinkSync(lockPath); } catch (ue) { if (ue?.code !== "ENOENT") throw ue; }
                try {
                  fs.linkSync(candPath, lockPath);
                  return { ok: true, lockPath, ownerPid, pgid: effPgid, token };
                } catch (le) {
                  if (le?.code !== "EEXIST") throw le;
                }
              }
            } finally {
              try {
                const rcur = readJsonSafe(reclaimLockPath, null);
                if (rcur?.token === reclaimToken) fs.unlinkSync(reclaimLockPath);
              } catch {}
            }
            continue;
          }
        }
        if (Date.now() >= deadline) {
          throw new Error(`Target recovery lock busy (${lockPath}, held by pid=${cur?.pid ?? "unknown"}${cur?.pgid ? `, pgid=${cur.pgid}` : ""})`);
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
  } finally {
    try { fs.unlinkSync(candPath); } catch {}
  }
}

export function updateTargetLockPgid(targetDir, { ownerPid = process.pid, token = "", pgid = 0 } = {}) {
  const lockPath = lockPathOf(targetDir);
  const cur = readJsonSafe(lockPath, null);
  if (!cur || cur.host !== os.hostname() || cur.pid !== ownerPid) return false;
  if (token && cur.token !== token) return false;
  writePrivateJsonAtomic(lockPath, { ...cur, pgid });
  return true;
}

export function releaseTargetLock(targetDir, { ownerPid = process.pid } = {}) {
  const lockPath = lockPathOf(targetDir);
  const cur = readJsonSafe(lockPath, null);
  if (cur && cur.host === os.hostname() && cur.pid === ownerPid) {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function withTargetLock(targetDir, heldPid, fn) {
  const lockPid = Number.isInteger(heldPid) && heldPid > 0 ? heldPid : process.pid;
  const acquired = acquireTargetLock(targetDir, { ownerPid: lockPid });
  try {
    return fn();
  } finally {
    if (!acquired.reentrant && !(Number.isInteger(heldPid) && heldPid > 0)) {
      releaseTargetLock(targetDir, { ownerPid: lockPid });
    }
  }
}

function storeBlob(objRoot, filePath, createdObjectsLog = "") {
  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch (e) {
    throw new Error(`Cannot snapshot unreadable file (${e?.code || "IO"}): ${filePath}`);
  }
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  const dst = path.join(objRoot, sha);
  ensurePrivateDir(path.dirname(objRoot));
  ensurePrivateDir(objRoot);
  // Fail-closed existence check: propagate EACCES/EIO instead of misclassifying an existing committed blob as new!
  const existed = pathExistsLstat(dst);
  let needsWrite = !existed;
  if (existed) {
    // Verify existing content-addressed blob integrity; self-heal atomically if corrupted so rollback never fails!
    let actual = "";
    try { actual = sha256File(dst); } catch {}
    if (actual !== sha) needsWrite = true;
  }
  if (needsWrite) {
    // Record brand-new SHA (or `tmp:<sha>` for self-heal) BEFORE writing/renaming so even a mid-capture SIGKILL
    // (or permanently corrupted older manifest) can reclaim uncommitted blobs / `.tmp.*` files safely!
    if (createdObjectsLog) {
      fs.appendFileSync(createdObjectsLog, existed ? `tmp:${sha}\n` : `${sha}\n`, { mode: 0o600 });
    }
    const tmp = `${dst}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`;
    try {
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch {}
      fs.renameSync(tmp, dst);
    } catch (writeErr) {
      try { unlinkIgnoreEnoent(tmp); } catch {}
      throw writeErr;
    }
  } else {
    try { fs.chmodSync(dst, 0o600); } catch {}
  }
  const mode = fs.lstatSync(filePath).mode & 0o7777;
  return { sha256: sha, mode };
}

function captureDirectory(rootDir, objRoot, createdObjectsLog = "") {
  const rootSt = fs.lstatSync(rootDir);
  const dirs = [];
  const files = [];
  const symlinks = [];
  const walk = (cur) => {
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (e) {
      throw new Error(`Cannot snapshot unreadable directory (${e?.code || "IO"}): ${cur}`);
    }
    for (const ent of entries) {
      if (ent.name === ".DS_Store") continue;
      const abs = path.join(cur, ent.name);
      const rel = path.relative(rootDir, abs).split(path.sep).join("/");
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        symlinks.push({ rel, target: fs.readlinkSync(abs) });
      } else if (st.isDirectory()) {
        dirs.push({ rel, mode: st.mode & 0o7777 });
        walk(abs);
      } else if (st.isFile()) {
        const blob = storeBlob(objRoot, abs, createdObjectsLog);
        files.push({ rel, sha256: blob.sha256, mode: blob.mode });
      }
    }
  };
  walk(rootDir);
  return { type: "dir", mode: rootSt.mode & 0o7777, dirs, files, symlinks };
}

function capturePathEntry(absPath, objRoot, createdObjectsLog = "") {
  let st;
  try {
    st = fs.lstatSync(absPath);
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  if (st.isSymbolicLink()) return { type: "symlink", target: fs.readlinkSync(absPath) };
  if (st.isDirectory()) return captureDirectory(absPath, objRoot, createdObjectsLog);
  if (st.isFile()) {
    const blob = storeBlob(objRoot, absPath, createdObjectsLog);
    return { type: "file", sha256: blob.sha256, mode: blob.mode };
  }
  return null;
}

function collectPreExistingGenKeys(gensRoot) {
  const keys = [];
  if (!pathExistsLstat(gensRoot)) return keys;
  for (const d of fs.readdirSync(gensRoot)) {
    if (d === "latest" || d === "objects" || d.startsWith(".")) continue;
    const dirPath = path.join(gensRoot, d);
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory()) continue;
    if (pathExistsLstat(path.join(dirPath, ".pending"))) continue;
    keys.push(`${d}:${st.dev}:${st.ino}`);
  }
  return keys.sort();
}

function collectReferencedShasForReclaim(gensRoot, preExistingKeys = null) {
  // Collect all SHAs referenced by valid committed generations and `baseline.json`.
  // Fail-closed on ANY I/O error (EIO/EACCES), corrupt/invalid baseline, OR any non-preexisting generation
  // whose manifest is corrupt/missing, tampered (`refsSha256` mismatch/missing), or references a missing object.
  // Only a generation directory proved to predate this snapshot (`name:dev:ino` in `preExistingKeys`)
  // may be skipped when its manifest is corrupt, because `.created-objects` only logs brand-new SHAs
  // that did not exist in `objects/` when that pre-existing generation was created.
  const used = new Set();
  const preSet = preExistingKeys instanceof Set ? preExistingKeys : new Set();
  const objRoot = objectsRoot(gensRoot);
  try {
    const baseRes = readJsonClassified(path.join(path.dirname(gensRoot), "baseline.json"));
    if (baseRes.status === "corrupt" || (baseRes.status === "ok" && !isValidBaseline(baseRes.data))) {
      return { ok: false, used };
    }
    if (baseRes.status === "ok") {
      if (!baseRes.data.refsSha256) return { ok: false, used };
      for (const rec of Object.values(baseRes.data.paths)) {
        if (rec?.existed === true) collectEntryShas(rec.entry, used);
      }
      for (const sha of used) {
        if (!pathExistsLstat(path.join(objRoot, sha))) return { ok: false, used };
      }
    }
    if (pathExistsLstat(gensRoot)) {
      for (const d of fs.readdirSync(gensRoot)) {
        if (d === "latest" || d === "objects" || d.startsWith(".")) continue;
        const dirPath = path.join(gensRoot, d);
        const st = fs.lstatSync(dirPath);
        if (!st.isDirectory()) continue;
        if (preExistingKeys && pathExistsLstat(path.join(dirPath, ".pending"))) continue;
        const isPreExisting = preSet.has(`${d}:${st.dev}:${st.ino}`);
        const mfRes = readJsonClassified(path.join(dirPath, "manifest.json"));
        if (mfRes.status === "ok" && isValidManifest(mfRes.data)) {
          if (!isPreExisting && mfRes.data.version >= 2 && typeof mfRes.data.refsSha256 !== "string") {
            return { ok: false, used };
          }
          const genShas = new Set();
          for (const f of mfRes.data.preExisting ?? []) collectEntryShas(f, genShas);
          for (const m of mfRes.data.preExistingMods ?? []) collectEntryShas(m, genShas);
          if (!isPreExisting) {
            for (const sha of genShas) {
              if (!pathExistsLstat(path.join(objRoot, sha))) {
                return { ok: false, used };
              }
            }
          }
          for (const sha of genShas) used.add(sha);
        } else if (!isPreExisting) {
          return { ok: false, used };
        }
      }
    }
    return { ok: true, used };
  } catch {
    return { ok: false, used };
  }
}

function reclaimCreatedObjectsLog(dirPath, gensRoot) {
  const logPath = path.join(dirPath, ".created-objects");
  const objRoot = objectsRoot(gensRoot);
  let hasLog = false;
  try {
    hasLog = pathExistsLstat(logPath);
  } catch {
    return { complete: false, removed: 0 };
  }
  if (!hasLog) return { complete: true, removed: 0 };
  let hasObjRoot = false;
  try {
    hasObjRoot = pathExistsLstat(objRoot);
  } catch {
    return { complete: false, removed: 0 };
  }
  if (!hasObjRoot) return { complete: true, removed: 0 };
  let raw;
  try {
    raw = fs.readFileSync(logPath, "utf8");
  } catch {
    return { complete: false, removed: 0 };
  }
  const preExistingKeys = new Set();
  const brandNewShas = [];
  const tmpOnlyShas = [];
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#pre:")) {
      try {
        const parsed = JSON.parse(line.slice(5));
        if (Array.isArray(parsed)) {
          for (const k of parsed) {
            if (typeof k === "string" && k) preExistingKeys.add(k);
          }
        }
      } catch {
        // Corrupt header fails closed by leaving preExistingKeys empty.
      }
      continue;
    }
    if (line.startsWith("tmp:")) {
      const sha = line.slice(4).trim();
      if (SHA256_RE.test(sha)) tmpOnlyShas.push(sha);
      continue;
    }
    if (SHA256_RE.test(line)) {
      brandNewShas.push(line);
    }
  }
  const uniqueBrandNew = [...new Set(brandNewShas)];
  const uniqueTmpAll = [...new Set([...tmpOnlyShas, ...brandNewShas])];
  if (!uniqueBrandNew.length && !uniqueTmpAll.length) return { complete: true, removed: 0 };
  let complete = true;
  let removed = 0;
  let objEntries = null;
  try {
    objEntries = fs.readdirSync(objRoot);
  } catch {
    complete = false;
  }
  if (objEntries) {
    for (const sha of uniqueTmpAll) {
      const tmpPrefix = `${sha}.tmp.`;
      for (const f of objEntries) {
        if (f.startsWith(tmpPrefix)) {
          try { unlinkIgnoreEnoent(path.join(objRoot, f)); removed++; } catch { complete = false; }
        }
      }
    }
  }
  if (uniqueBrandNew.length > 0) {
    const refRes = collectReferencedShasForReclaim(gensRoot, preExistingKeys);
    if (!refRes.ok) return { complete: false, removed };
    const used = refRes.used;
    for (const sha of uniqueBrandNew) {
      if (used.has(sha)) continue;
      try {
        unlinkIgnoreEnoent(path.join(objRoot, sha));
        removed++;
      } catch {
        complete = false;
      }
    }
  }
  return { complete, removed };
}

function collectEntryShas(entry, outSet) {
  if (!entry || typeof entry !== "object") return;
  if (entry.sha256) outSet.add(entry.sha256);
  for (const f of entry.files ?? []) if (f?.sha256) outSet.add(f.sha256);
}

const SHA256_RE = /^[0-9a-f]{64}$/;

function computeManifestRefsSha256(mf) {
  return crypto.createHash("sha256").update(JSON.stringify({
    preExisting: Array.isArray(mf?.preExisting) ? mf.preExisting : [],
    preExistingMods: Array.isArray(mf?.preExistingMods) ? mf.preExistingMods : [],
  })).digest("hex");
}

function isValidEntry(entry) {
  if (!isPlainObject(entry)) return false;
  if (entry.type === "symlink") return typeof entry.target === "string" && entry.target.length > 0;
  if (entry.type === "dir" || Array.isArray(entry.files)) {
    if (!Array.isArray(entry.files)) return false;
    return entry.files.every((f) => isPlainObject(f) && typeof f.rel === "string" && f.rel.length > 0 && typeof f.sha256 === "string" && SHA256_RE.test(f.sha256));
  }
  if (entry.type === "file" || typeof entry.sha256 === "string") {
    return typeof entry.sha256 === "string" && SHA256_RE.test(entry.sha256);
  }
  return typeof entry.rel === "string" && entry.rel.length > 0;
}

function isValidManifest(mf) {
  if (!isPlainObject(mf)) return false;
  if (typeof mf.id !== "string" || !mf.id.trim()) return false;
  if (!Array.isArray(mf.preExisting) || !Array.isArray(mf.absentBefore)) return false;
  if (mf.preExistingMods !== undefined && !Array.isArray(mf.preExistingMods)) return false;
  if (mf.absentModsBefore !== undefined && !Array.isArray(mf.absentModsBefore)) return false;
  for (const item of mf.preExisting) {
    if (!isPlainObject(item) || typeof item.rel !== "string" || !item.rel || !isValidEntry(item)) return false;
  }
  for (const mod of mf.preExistingMods ?? []) {
    if (!isPlainObject(mod) || typeof mod.mod !== "string" || !mod.mod || !isValidEntry(mod)) return false;
  }
  if (mf.refsSha256 !== undefined) {
    if (typeof mf.refsSha256 !== "string" || !SHA256_RE.test(mf.refsSha256)) return false;
    if (mf.refsSha256 !== computeManifestRefsSha256(mf)) return false;
  }
  return true;
}

function baselineDigest(base) {
  return crypto.createHash("sha256").update(JSON.stringify(base.paths)).digest("hex");
}

function writeBaseline(file, base) {
  // Check legacy blobs before sealing their references for the first time.
  if (!base.refsSha256) {
    const objRoot = path.join(path.dirname(file), "objects");
    for (const [rel, rec] of Object.entries(base.paths)) {
      if (rec.existed !== true) continue;
      const result = verifyEntryBlobs(rec.legacyGenDir || null, objRoot, rec.entry, rel);
      if (!result.ok) throw new Error(`Corrupted baseline backup: ${result.error}`);
    }
  }
  writePrivateJsonAtomic(file, { ...base, version: 2, refsSha256: baselineDigest(base) });
}

function isValidBaseline(base) {
  if (!isPlainObject(base) || !isPlainObject(base.paths)) return false;
  if ((base.version >= 2 || base.refsSha256 !== undefined) && base.refsSha256 !== baselineDigest(base)) return false;
  const entries = Object.entries(base.paths);
  if (entries.length === 0) return false;
  for (const [rel, rec] of entries) {
    if (!rel || !isPlainObject(rec)) return false;
    if (rec.existed === true) {
      if (!isValidEntry(rec.entry)) return false;
    } else if (rec.existed !== false && rec.existed !== "unknown") {
      return false;
    }
  }
  return true;
}

function isValidTxJournal(tx) {
  if (!isPlainObject(tx)) return false;
  if (tx.phase !== "applying" && tx.phase !== "committed") return false;
  if (tx.op !== "install" && tx.op !== "rollback" && tx.op !== "uninstall") return false;
  if (tx.op === "install") {
    if (typeof tx.genId !== "string" || !tx.genId.trim()) return false;
    if (tx.metadataOnly !== undefined && typeof tx.metadataOnly !== "boolean") return false;
    if (tx.prevLatest !== undefined && tx.prevLatest !== null && (typeof tx.prevLatest !== "string" || !tx.prevLatest.trim())) return false;
    if (tx.prevLatest === tx.genId) return false;
    if (tx.metadataOnly === true) {
      if (typeof tx.hadBaselineBefore !== "boolean") return false;
      if (tx.prevLatest === undefined) return false;
    }
    return true;
  }
  if (tx.phase === "applying") {
    if (Array.isArray(tx.plannedRels)) {
      if (!isPlainObject(tx.hadPrevMap)) return false;
      for (const rel of tx.plannedRels) {
        if (typeof rel !== "string" || !rel || typeof tx.hadPrevMap[rel] !== "boolean") return false;
      }
      return true;
    }
    if (Array.isArray(tx.swapped) && typeof tx.undoDir === "string" && tx.undoDir.length > 0) {
      return tx.swapped.every((s) => isPlainObject(s) && typeof s.rel === "string" && s.rel.length > 0 && typeof s.hadPrev === "boolean");
    }
    return false;
  }
  return Array.isArray(tx.plannedRels)
    || Array.isArray(tx.restoreRels)
    || Boolean(tx.retireGenerations || tx.popGenDir || tx.origInstallGenId);
}

function gcUnreferencedObjects(gensRoot) {
  const objRoot = objectsRoot(gensRoot);
  if (!fs.existsSync(objRoot)) return 0;
  const { ok, used } = collectReferencedShasForReclaim(gensRoot);
  if (!ok) return 0;
  let removed = 0;
  let entries;
  try {
    entries = fs.readdirSync(objRoot);
  } catch {
    return 0;
  }
  for (const f of entries) {
    if (!used.has(f)) {
      try { fs.rmSync(path.join(objRoot, f), { force: true }); removed++; } catch {}
    }
  }
  return removed;
}

function verifyBlobIntegrity(genDir, objRoot, item, label) {
  const objSrc = item?.sha256 ? path.join(objRoot, item.sha256) : "";
  const legacySrc = genDir && item?.rel ? path.join(genDir, "files", item.rel) : "";
  const src = (objSrc && fs.existsSync(objSrc)) ? objSrc : legacySrc;
  if (!src || !fs.existsSync(src)) {
    return { ok: false, error: `Missing backup object for ${label} (sha256=${item?.sha256 || "none"})` };
  }
  if (item?.sha256) {
    let actual = "";
    try { actual = sha256File(src); } catch (e) { return { ok: false, error: `Cannot read backup object for ${label}: ${e?.message ?? e}` }; }
    if (actual !== item.sha256) {
      return { ok: false, error: `Corrupted backup object for ${label} (expected ${item.sha256}, got ${actual})` };
    }
  }
  return { ok: true, src };
}

function verifyEntryBlobs(genDir, objRoot, entry, label) {
  if (!entry) return { ok: true };
  if (entry.type === "symlink") return { ok: true };
  if (entry.type === "dir" || Array.isArray(entry.files)) {
    for (const f of entry.files ?? []) {
      const v = verifyBlobIntegrity(null, objRoot, f, `${label}/${f.rel}`);
      if (!v.ok) return v;
    }
    return { ok: true };
  }
  return verifyBlobIntegrity(genDir, objRoot, entry, label);
}

function stageEntry(genDir, objRoot, entry, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (entry.type === "symlink") {
    fs.symlinkSync(entry.target, dst);
    return;
  }
  if (entry.type === "dir" || Array.isArray(entry.files)) {
    fs.mkdirSync(dst, { recursive: true });
    for (const d of entry.dirs ?? []) {
      const dPath = path.join(dst, d.rel);
      fs.mkdirSync(dPath, { recursive: true });
    }
    for (const f of entry.files ?? []) {
      const v = verifyBlobIntegrity(null, objRoot, f, f.rel);
      if (!v.ok) throw new Error(v.error);
      const fDst = path.join(dst, f.rel);
      fs.mkdirSync(path.dirname(fDst), { recursive: true });
      fs.copyFileSync(v.src, fDst);
      if (typeof f.mode === "number") {
        try { fs.chmodSync(fDst, f.mode); } catch {}
      }
    }
    for (const s of entry.symlinks ?? []) {
      const sDst = path.join(dst, s.rel);
      fs.mkdirSync(path.dirname(sDst), { recursive: true });
      fs.symlinkSync(s.target, sDst);
    }
    // Apply directory modes bottom-up after contents are written
    for (const d of [...(entry.dirs ?? [])].reverse()) {
      if (typeof d.mode === "number") {
        try { fs.chmodSync(path.join(dst, d.rel), d.mode); } catch {}
      }
    }
    if (typeof entry.mode === "number") {
      try { fs.chmodSync(dst, entry.mode); } catch {}
    }
    return;
  }
  const v = verifyBlobIntegrity(genDir, objRoot, entry, entry.rel || dst);
  if (!v.ok) throw new Error(v.error);
  fs.copyFileSync(v.src, dst);
  if (typeof entry.mode === "number") {
    try { fs.chmodSync(dst, entry.mode); } catch {}
  }
}

function listGenerations(gensRoot) {
  if (!pathExistsLstat(gensRoot)) return [];
  const out = [];
  for (const d of fs.readdirSync(gensRoot)) {
    if (d === "latest" || d.startsWith(".")) continue;
    const dirPath = path.join(gensRoot, d);
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory()) continue;
    // Propagate EACCES/EIO (e.g. mode-000 earliest generation dir) instead of silently skipping via fs.existsSync!
    if (pathExistsLstat(path.join(dirPath, "manifest.json"))) out.push(d);
  }
  return out.sort();
}

function findManifestlessLegacyDirs(gensRoot) {
  if (!pathExistsLstat(gensRoot)) return [];
  const bad = [];
  for (const d of fs.readdirSync(gensRoot)) {
    if (d === "latest" || d === "objects" || d.startsWith(".")) continue;
    const dirPath = path.join(gensRoot, d);
    if (!fs.lstatSync(dirPath).isDirectory()) continue;
    if (pathExistsLstat(path.join(dirPath, ".pending"))) continue;
    if (pathExistsLstat(path.join(dirPath, "manifest.json"))) continue;
    if (fs.readdirSync(dirPath).length > 0) bad.push(d);
  }
  return bad.sort();
}

function pathExistsLstat(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return false;
    throw e;
  }
}

function unlinkIgnoreEnoent(p) {
  try {
    fs.unlinkSync(p);
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
}

function removeGenDirAtomic(genDir, { requirePending = false, quarantinePrefix = ".trash", skipRm = false } = {}) {
  if (!pathExistsLstat(genDir)) return;
  if (requirePending && !pathExistsLstat(path.join(genDir, ".pending"))) {
    throw new Error(`Refusing to remove generation without .pending marker: ${genDir}`);
  }
  // Atomically move out of `generations/` into a dot-prefixed quarantine dir BEFORE unlinking any file,
  // so neither a SIGKILL mid-delete nor macOS `uchg`/EPERM can EVER leave an empty `genDir`, stall GC,
  // or strip `.pending` from a visible generation directory!
  // Use a short fixed-length quarantine name so legacy 250-byte generation IDs NEVER hit ENAMETOOLONG!
  const trashDir = path.join(path.dirname(genDir), `${quarantinePrefix}-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  fs.renameSync(genDir, trashDir);
  if (!skipRm) {
    // Once atomically quarantined into `.trash-*`, reclamation is best-effort so an immutable (`uchg`) dir
    // can NEVER block subsequent snapshots, rollbacks, or uninstalls; future recoveries retry cleanup automatically.
    try { fs.rmSync(trashDir, { recursive: true, force: true }); } catch {}
  }
}

function reclaimAndDisposeUncommittedDir(dirPath, gensRoot, { requirePending = false } = {}) {
  if (!dirPath) return { complete: true, disposed: false, removedBlobs: 0 };
  const baseName = path.basename(dirPath);
  const isDotQuarantine = baseName.startsWith(".staging-") || baseName.startsWith(".unreclaimed-");
  let exists = false;
  try {
    exists = pathExistsLstat(dirPath);
  } catch (e) {
    if (isDotQuarantine) return { complete: false, disposed: false, removedBlobs: 0 };
    throw e;
  }
  if (!exists) return { complete: true, disposed: false, removedBlobs: 0 };
  if (requirePending && !pathExistsLstat(path.join(dirPath, ".pending"))) {
    throw new Error(`Refusing to remove generation without .pending marker: ${dirPath}`);
  }
  const rec = reclaimCreatedObjectsLog(dirPath, gensRoot);
  if (rec.complete) {
    if (isDotQuarantine) {
      try { unlinkIgnoreEnoent(path.join(dirPath, ".created-objects")); } catch {}
      try { fs.rmSync(dirPath, { recursive: true, force: true }); } catch {}
      let stillExists = false;
      try { stillExists = pathExistsLstat(dirPath); } catch { stillExists = true; }
      if (!stillExists) {
        return { complete: true, disposed: true, removedBlobs: rec.removed };
      }
      // Directory still exists (e.g. macOS `uchg` on `.created-objects`): move atomically to `.trash-*`
      // so future recoveries NEVER replay `.created-objects` on it!
      try {
        removeGenDirAtomic(dirPath);
        return { complete: true, disposed: true, removedBlobs: rec.removed };
      } catch {
        return { complete: true, disposed: false, removedBlobs: rec.removed };
      }
    }
    removeGenDirAtomic(dirPath, { requirePending });
    return { complete: true, disposed: true, removedBlobs: rec.removed };
  }
  // Reclamation incomplete (transient EIO/EACCES): keep `.created-objects` intact so future recoveries retry!
  if (isDotQuarantine) {
    return { complete: false, disposed: false, removedBlobs: rec.removed };
  }
  removeGenDirAtomic(dirPath, { requirePending, quarantinePrefix: ".unreclaimed", skipRm: true });
  return { complete: false, disposed: true, removedBlobs: rec.removed };
}

/** When the workbench is gone, or this layout is, the app goes back to the layout the person had. */
function restoreLayout(targetDir, workbenchStays) {
  const file = path.join(targetDir, "shared.json"), shared = readJsonSafe(file, null);
  const there = pathExistsLstat(path.join(targetDir, "layouts", `${POWERTOOLS_LAYOUT}.json`));
  if (shared?.layout !== POWERTOOLS_LAYOUT || (workbenchStays && there)) return;
  const { [LAYOUT_BEFORE]: before, ...rest } = shared;
  if (before || !there) writeJsonAtomic(file, { ...rest, layout: before || "main" });
}

function executeCommittedTxCleanup(targetDir, tx, txFile = txPathOf(targetDir)) {
  const gensRoot = gensRootOf(targetDir);
  if (tx.op !== "install") restoreLayout(targetDir, Boolean(tx.nextLatest));
  if (tx.op === "install" && tx.genId) {
    // Fail-closed: remove `.created-objects` & `.pending` BEFORE removing tx.json!
    // If either unlink throws EIO, tx.json (phase="committed") stays on disk so recovery retries cleanly
    // instead of leaving a stale `.created-objects` log inside a committed generation!
    unlinkIgnoreEnoent(path.join(gensRoot, tx.genId, ".created-objects"));
    unlinkIgnoreEnoent(path.join(gensRoot, tx.genId, ".pending"));
  }
  const latestFile = path.join(gensRoot, "latest");
  if (!tx.retireGenerations) {
    if (tx.nextLatest) {
      writeFileAtomic(latestFile, `${tx.nextLatest}\n`);
    } else if (tx.nextLatest === null) {
      unlinkIgnoreEnoent(latestFile);
    } else if (tx.op === "install" && tx.genId) {
      writeFileAtomic(latestFile, `${tx.genId}\n`, 0o600);
    }
  }
  if (tx.op !== "install" && Array.isArray(tx.baselineAddedRels) && tx.baselineAddedRels.length > 0 && !tx.clearBaseline) {
    const bPath = baselinePathOf(targetDir);
    const bRes = readJsonClassified(bPath);
    if (bRes.status === "ok" && !isValidBaseline(bRes.data)) throw new Error(`Corrupted baseline manifest (${bPath})`);
    if (bRes.status === "ok") {
      let changed = false;
      for (const rel of tx.baselineAddedRels) {
        if (Object.hasOwn(bRes.data.paths, rel)) {
          delete bRes.data.paths[rel];
          changed = true;
        }
      }
      if (changed) writeBaseline(bPath, bRes.data);
    }
  }
  if (tx.clearBaseline) {
    unlinkIgnoreEnoent(baselinePathOf(targetDir));
  }
  if (tx.undoDir && pathExistsLstat(tx.undoDir)) fs.rmSync(tx.undoDir, { recursive: true, force: true });
  if (tx.stageDir && pathExistsLstat(tx.stageDir)) fs.rmSync(tx.stageDir, { recursive: true, force: true });
  // Remove parent install journal BEFORE deleting popGenDir and committed child txFile!
  // If unlinking parentTxPath hits transient EIO, committed txFile remains intact so the next recovery retries cleanly.
  if (tx.parentTxPath && tx.parentTxPath !== txFile) {
    unlinkIgnoreEnoent(tx.parentTxPath);
  }
  if (tx.retireGenerations) {
    if (pathExistsLstat(gensRoot)) {
      for (const d of fs.readdirSync(gensRoot)) {
        const entryPath = path.join(gensRoot, d);
        if (d.startsWith(".trash-") || d.startsWith(".staging-") || d.startsWith(".unreclaimed-")) {
          try { fs.rmSync(entryPath, { recursive: true, force: true }); } catch {}
        } else if (d !== "latest" && d !== "objects" && !d.startsWith(".") && fs.lstatSync(entryPath).isDirectory()) {
          removeGenDirAtomic(entryPath);
        } else {
          fs.rmSync(entryPath, { recursive: true, force: true });
        }
      }
      try { fs.rmdirSync(gensRoot); } catch {}
    }
  } else {
    if (tx.popGenDir && pathExistsLstat(tx.popGenDir)) {
      if (pathExistsLstat(path.join(tx.popGenDir, ".pending"))) {
        reclaimAndDisposeUncommittedDir(tx.popGenDir, gensRoot, { requirePending: true });
      } else {
        removeGenDirAtomic(tx.popGenDir);
      }
    }
    for (const orphanDir of Array.isArray(tx.orphanGenDirs) ? tx.orphanGenDirs : []) {
      if (orphanDir && pathExistsLstat(orphanDir)) {
        reclaimAndDisposeUncommittedDir(orphanDir, gensRoot, { requirePending: true });
      }
    }
  }
  unlinkIgnoreEnoent(txFile);
  if (tx.op === "install") {
    try { pruneGenerations(gensRoot); } catch {}
  }
  try { gcUnreferencedObjects(gensRoot); } catch {}
}

function compensateApplyingTx(targetDir, tx, txFile = txPathOf(targetDir)) {
  // Idempotent crash-proof compensation:
  // - If undoPath still exists: remove half-applied dst and move undoPath back to dst.
  // - If undoPath does NOT exist and hadPrev === false: remove newly staged dst (propagating non-ENOENT errors!).
  // - If undoPath does NOT exist and hadPrev === true: dst was either never moved or already restored -> preserve dst!
  const relList = Array.isArray(tx.plannedRels) && tx.plannedRels.length
    ? [...tx.plannedRels].reverse()
    : (Array.isArray(tx.swapped) ? [...tx.swapped].reverse().map((s) => s.rel) : []);
  const hadPrevMap = tx.hadPrevMap && typeof tx.hadPrevMap === "object" ? tx.hadPrevMap : null;
  const swappedByRel = new Map((Array.isArray(tx.swapped) ? tx.swapped : []).map((s) => [s.rel, s]));

  for (const rel of relList) {
    if (!rel) continue;
    const dst = path.join(targetDir, rel);
    const undoPath = tx.undoDir ? path.join(tx.undoDir, rel) : "";
    const hasUndo = Boolean(undoPath && pathExistsLstat(undoPath));
    const hadPrev = hadPrevMap
      ? Boolean(hadPrevMap[rel])
      : Boolean(swappedByRel.get(rel)?.hadPrev);
    if (hasUndo) {
      if (pathExistsLstat(dst)) fs.rmSync(dst, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(undoPath, dst);
    } else if (!hadPrev) {
      if (pathExistsLstat(dst)) fs.rmSync(dst, { recursive: true, force: true });
    }
  }
  if (tx.undoDir && fs.existsSync(tx.undoDir)) fs.rmSync(tx.undoDir, { recursive: true, force: true });
  if (tx.stageDir && fs.existsSync(tx.stageDir)) fs.rmSync(tx.stageDir, { recursive: true, force: true });
  try { fs.unlinkSync(txFile); } catch {}
}

function retireOrphanGenerations(targetDir) {
  const gensRoot = gensRootOf(targetDir);
  if (!pathExistsLstat(gensRoot)) return 0;
  // - `.trash-*` is strictly post-reclaim / post-commit quarantine: NEVER replay `.created-objects` on it!
  // - `.staging-*`, `.unreclaimed-*`, and `.pending` dirs replay `.created-objects` against live references and
  //   remain (or move to `.unreclaimed-*`) if reclamation hits transient EIO/EACCES so future recoveries retry!
  let removed = 0;
  for (const d of fs.readdirSync(gensRoot)) {
    if (d === "latest" || d === "objects") continue;
    const genDir = path.join(gensRoot, d);
    if (d.startsWith(".trash-")) {
      try { fs.rmSync(genDir, { recursive: true, force: true }); removed++; } catch {}
      continue;
    }
    if (d.startsWith(".staging-") || d.startsWith(".unreclaimed-")) {
      const res = reclaimAndDisposeUncommittedDir(genDir, gensRoot);
      if (res.disposed) removed++;
      continue;
    }
    if (d.startsWith(".")) continue;
    if (!fs.lstatSync(genDir).isDirectory()) continue;
    if (!pathExistsLstat(path.join(genDir, ".pending"))) continue;
    reclaimAndDisposeUncommittedDir(genDir, gensRoot, { requirePending: true });
    removed++;
  }
  if (removed > 0) gcUnreferencedObjects(gensRoot);
  return removed;
}

export function recoverInterruptedTx(targetDir) {
  // Recover any interrupted child recovery sub-transaction FIRST without disturbing parent install tx.json!
  // Fail-closed: ONLY ENOENT means absent; EIO/EACCES or corrupt journal aborts to protect unrecovered state.
  const recTxPath = recoveryTxPathOf(targetDir);
  const recTxRes = readJsonClassified(recTxPath);
  if (recTxRes.status === "corrupt" || (recTxRes.status === "ok" && !isValidTxJournal(recTxRes.data))) {
    throw new Error(`Corrupted recovery transaction journal (${recTxPath}): ${recTxRes.error?.message ?? "invalid schema"}`);
  }
  const recTx = recTxRes.data;
  if (recTx) {
    if (recTx.phase === "committed") {
      executeCommittedTxCleanup(targetDir, recTx, recTxPath);
      const recRestored = Array.isArray(recTx.restoreRels)
        ? recTx.restoreRels
        : (Array.isArray(recTx.plannedRels) ? recTx.plannedRels : []);
      const recRemoved = Array.isArray(recTx.removeRels) ? recTx.removeRels : [];
      if (recTx.origInstallGenId) {
        return {
          recovered: true,
          action: "compensated-install",
          op: "install",
          genId: recTx.origInstallGenId,
          restored: recRestored,
          removed: recRemoved,
          rollbackOk: true,
        };
      }
    } else {
      compensateApplyingTx(targetDir, recTx, recTxPath);
    }
  }

  const txPath = txPathOf(targetDir);
  const txRes = readJsonClassified(txPath);
  if (txRes.status === "corrupt" || (txRes.status === "ok" && !isValidTxJournal(txRes.data))) {
    throw new Error(`Corrupted transaction journal (${txPath}): ${txRes.error?.message ?? "invalid schema"}`);
  }
  const tx = txRes.data;
  if (!tx) {
    // With no active transaction, retire any uncommitted orphan gen dirs left by a crash before tx.json/latest!
    retireOrphanGenerations(targetDir);
    return recTx
      ? { recovered: true, action: recTx.phase === "committed" ? "rolled-forward" : "compensated", op: recTx.op }
      : { recovered: false };
  }
  if (tx.phase === "committed") {
    executeCommittedTxCleanup(targetDir, tx, txPath);
    return {
      recovered: true,
      action: "rolled-forward",
      op: tx.op,
      genId: tx.genId || null,
      restored: Array.isArray(tx.restoreRels) ? tx.restoreRels : [],
      removed: Array.isArray(tx.removeRels) ? tx.removeRels : [],
      degraded: Boolean(tx.degraded),
    };
  }
  if (tx.op === "install") {
    if (!tx.genId) {
      throw new Error("Interrupted install transaction missing genId; refusing to discard journal.");
    }
    const gensRoot = gensRootOf(targetDir);
    const genDir = path.join(gensRoot, tx.genId);
    // An applying install/snapshot transaction can ONLY reference an uncommitted (`.pending`) generation!
    // If `genDir` exists without `.pending`, tx.genId was corrupted/tampered to point at a committed backup -> fail closed!
    if (pathExistsLstat(genDir) && !pathExistsLstat(path.join(genDir, ".pending"))) {
      throw new Error(`Corrupted transaction journal (${txPath}): refusing to roll back or delete committed generation ${tx.genId}`);
    }
    if (tx.metadataOnly === true) {
      // Snapshot/pre-apply phase never mutates target user files — recover ONLY metadata
      // (`latest`, `baseline.json`, `genDir`, `tx.json`), fail-closed on any I/O, schema, or committed-gen error!
      const latestFile = path.join(gensRoot, "latest");
      if (tx.prevLatest) {
        writeFileAtomic(latestFile, `${tx.prevLatest}\n`, 0o600);
      } else {
        unlinkIgnoreEnoent(latestFile);
      }
      const bPath = baselinePathOf(targetDir);
      if (!tx.hadBaselineBefore) {
        unlinkIgnoreEnoent(bPath);
      } else if (Array.isArray(tx.baselineAddedRels) && tx.baselineAddedRels.length > 0) {
        const bRes = readJsonClassified(bPath);
        if (bRes.status === "corrupt" || (bRes.status === "ok" && !isValidBaseline(bRes.data))) {
          throw new Error(`Corrupted baseline manifest (${bPath}): ${bRes.error?.message ?? "invalid schema"}`);
        }
        if (bRes.status === "ok") {
          let changed = false;
          for (const rel of tx.baselineAddedRels) {
            if (Object.hasOwn(bRes.data.paths, rel)) {
              delete bRes.data.paths[rel];
              changed = true;
            }
          }
          if (changed) writeBaseline(bPath, bRes.data);
        }
      }
      reclaimAndDisposeUncommittedDir(genDir, gensRoot, { requirePending: true });
      unlinkIgnoreEnoent(txPath);
      try { gcUnreferencedObjects(gensRoot); } catch {}
      return {
        recovered: true,
        action: "compensated-snapshot",
        op: tx.op,
        genId: tx.genId,
        restored: [],
        removed: [],
      };
    }
    // Run recovery rollback in isolated tx-recovery.json so parent install tx.json is NEVER overwritten or deleted on failure!
    const rb = rollbackGenerationByIdInternal(targetDir, tx.genId, {
      skipRecovery: true,
      txFile: recTxPath,
      txPathToClear: txPath,
      origInstallGenId: tx.genId,
      baselineAddedRels: Array.isArray(tx.baselineAddedRels) ? tx.baselineAddedRels : [],
    });
    if (!rb.ok) {
      throw new Error(`Failed to recover interrupted install (${tx.genId}): ${rb.error || "unknown error"}`);
    }
    return {
      recovered: true,
      action: "compensated-install",
      op: tx.op,
      genId: tx.genId,
      restored: rb.restored ?? [],
      removed: rb.removed ?? [],
      rollbackOk: true,
    };
  }
  compensateApplyingTx(targetDir, tx, txPath);
  return { recovered: true, action: "compensated", op: tx.op };
}

function commitStagedPlan(targetDir, { op, stageDir, restoreRels, removeRels, nextLatest, clearBaseline = false, baselineAddedRels = [], retireGenerations = false, popGenDir = null, orphanGenDirs = [], faultAfterSwaps = 0, txFile = null, txPathToClear = null, origInstallGenId = null, genId = null, degraded = false }) {
  const recRoot = recoveryRoot(targetDir);
  ensurePrivateDir(recRoot);
  const txPath = txFile || txPathOf(targetDir);
  const undoDir = path.join(recRoot, `.undo-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
  ensurePrivateDir(undoDir);
  const plannedRels = [...new Set([...restoreRels, ...removeRels])];
  const hadPrevMap = {};
  for (const rel of plannedRels) {
    hadPrevMap[rel] = pathExistsLstat(path.join(targetDir, rel));
  }
  // Persist full intent & pre-existing map BEFORE mutating a single file!
  const tx = {
    op,
    phase: "applying",
    stageDir,
    undoDir,
    plannedRels,
    restoreRels: [...restoreRels],
    removeRels: [...removeRels],
    hadPrevMap,
    swapped: [],
    nextLatest,
    clearBaseline,
    baselineAddedRels: Array.isArray(baselineAddedRels) ? [...baselineAddedRels] : [],
    retireGenerations,
    popGenDir,
    orphanGenDirs: Array.isArray(orphanGenDirs) ? [...orphanGenDirs] : [],
    parentTxPath: txPathToClear && txPathToClear !== txPath ? txPathToClear : null,
    origInstallGenId: origInstallGenId || null,
    genId: genId || null,
    degraded: Boolean(degraded),
  };
  writePrivateJsonAtomic(txPath, tx);

  let swapsDone = 0;
  try {
    for (const rel of restoreRels) {
      const dst = path.join(targetDir, rel);
      const src = path.join(stageDir, rel);
      const hadPrev = Boolean(hadPrevMap[rel]);
      // Record intent BEFORE moving dst -> undoDst so a crash between rename & journal update still restores dst!
      tx.swapped.push({ rel, hadPrev });
      writePrivateJsonAtomic(txPath, tx);
      if (hadPrev && pathExistsLstat(dst)) {
        const undoDst = path.join(undoDir, rel);
        ensurePrivateDir(path.dirname(undoDst));
        fs.renameSync(dst, undoDst);
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      swapsDone++;
      if (faultAfterSwaps > 0 && swapsDone >= faultAfterSwaps) {
        throw new Error(`Injected fault after swap #${swapsDone}`);
      }
    }
    for (const rel of removeRels) {
      const dst = path.join(targetDir, rel);
      if (!pathExistsLstat(dst)) continue;
      tx.swapped.push({ rel, hadPrev: true });
      writePrivateJsonAtomic(txPath, tx);
      const undoDst = path.join(undoDir, rel);
      ensurePrivateDir(path.dirname(undoDst));
      fs.renameSync(dst, undoDst);
    }
  } catch (err) {
    compensateApplyingTx(targetDir, tx, txPath);
    throw err;
  }

  // SINGLE ATOMIC COMMIT POINT: from this write onward, recovery always rolls forward metadata cleanup!
  tx.phase = "committed";
  writePrivateJsonAtomic(txPath, tx);
  executeCommittedTxCleanup(targetDir, tx, txPath);
}

function loadBaselineSeed(targetDir, gensRoot) {
  const bPath = baselinePathOf(targetDir);
  const baseRes = readJsonClassified(bPath);
  if (baseRes.status === "corrupt" || (baseRes.status === "ok" && !isValidBaseline(baseRes.data))) {
    throw new Error(`Corrupted baseline manifest (${bPath}): ${baseRes.error?.message ?? "invalid schema"}`);
  }
  const hadBaselineBefore = baseRes.status === "ok";
  const prevRaw = hadBaselineBefore ? fs.readFileSync(bPath) : null;
  let base = baseRes.data;
  let migratedLegacy = false;
  if (!base || !isPlainObject(base.paths)) {
    base = { version: 1, createdAt: new Date().toISOString(), paths: {} };
    // Fail closed BEFORE capturing any objects if a non-empty legacy generation dir is missing manifest.json!
    const badLegacy = findManifestlessLegacyDirs(gensRoot);
    if (badLegacy.length > 0) {
      throw new Error(`Legacy generation(s) missing manifest.json (${badLegacy.join(", ")}); refusing to synthesize baseline.`);
    }
    // Migrate provable baseline from chronologically earliest legacy generation (honoring seq, parentGenId & legacy latest tip)
    const existingGens = orderedCommittedGenerations(gensRoot);
    if (existingGens.length > 0) {
      migratedLegacy = true;
      const earliestDir = path.join(gensRoot, existingGens[0]);
      const mfPath = path.join(earliestDir, "manifest.json");
      const mfRes = readJsonClassified(mfPath);
      if (mfRes.status !== "ok" || !isValidManifest(mfRes.data)) {
        throw new Error(`Legacy generation manifest unreadable or invalid (${mfPath}); refusing to synthesize baseline.`);
      }
      const mf = mfRes.data;
      const objRoot = objectsRoot(gensRoot);
      for (const item of mf.preExisting ?? []) {
        if (!item?.rel) continue;
        const v = verifyEntryBlobs(earliestDir, objRoot, item, item.rel);
        if (!v.ok) {
          throw new Error(`Legacy generation backup missing or corrupted (${earliestDir}): ${v.error}`);
        }
        base.paths[item.rel] = { existed: true, entry: item, legacyGenDir: earliestDir };
      }
      for (const rel of mf.absentBefore ?? []) base.paths[rel] = { existed: false };
      for (const m of mf.absentModsBefore ?? []) base.paths[`mods/${m}`] = { existed: false };
      for (const m of mf.preExistingMods ?? []) {
        if (!m?.mod) continue;
        const v = verifyEntryBlobs(null, objRoot, m, `mods/${m.mod}`);
        if (!v.ok) {
          throw new Error(`Legacy generation backup missing or corrupted (${earliestDir}): ${v.error}`);
        }
        base.paths[`mods/${m.mod}`] = { existed: true, entry: { type: "dir", ...m } };
      }
    }
  }
  return { bPath, hadBaselineBefore, prevRaw, base, migratedLegacy };
}

function prepareBaselineUpdate(seed, managedRels, capturedMap) {
  const { bPath, hadBaselineBefore, prevRaw, base, migratedLegacy } = seed;
  const addedRels = [];
  if (migratedLegacy) {
    // Existing paths with no proof in legacy gens[0] are marked "unknown" so uninstall preserves & reports them;
    // newly introduced overlay paths (not present before and not in legacy gens[0]) are tracked in `addedRels`
    // so an aborted legacy upgrade removes them cleanly from baseline.json!
    for (const rel of managedRels) {
      if (!Object.hasOwn(base.paths, rel)) {
        base.paths[rel] = capturedMap.has(rel) ? { existed: "unknown" } : { existed: false };
        if (!capturedMap.has(rel)) addedRels.push(rel);
      }
    }
  }
  for (const rel of managedRels) {
    if (!Object.hasOwn(base.paths, rel)) {
      const entry = capturedMap.get(rel) ?? null;
      base.paths[rel] = entry ? { existed: true, entry } : { existed: false };
      if (hadBaselineBefore || migratedLegacy) addedRels.push(rel);
    }
  }
  return { bPath, hadBaselineBefore, prevRaw, nextBase: base, addedRels };
}

function readGenMeta(gensRoot, genId) {
  // Fail-closed: readJsonClassified handles ENOENT/JSON errors as status and propagates real EIO/EACCES.
  const mf = readJsonClassified(path.join(gensRoot, genId, "manifest.json"));
  const parseable = mf.status === "ok" && isPlainObject(mf.data);
  const strictValid = parseable && isValidManifest(mf.data);
  if (!parseable) return { parseable: false, valid: false, seq: 0, parentGenId: null };
  const seq = Number.isInteger(mf.data.seq) && mf.data.seq > 0 ? mf.data.seq : 0;
  const parentGenId = typeof mf.data.parentGenId === "string" && mf.data.parentGenId ? mf.data.parentGenId : null;
  return { parseable: true, valid: strictValid, seq, parentGenId };
}

function orderedCommittedGenerations(gensRoot, { includeGenId = null, validOnly = false, outMetaMap = null } = {}) {
  const all = listGenerations(gensRoot).filter((g) => g === includeGenId || !pathExistsLstat(path.join(gensRoot, g, ".pending")));
  if (!all.length) return [];
  const metaMap = outMetaMap instanceof Map ? outMetaMap : new Map();
  for (const g of all) metaMap.set(g, readGenMeta(gensRoot, g));
  const anyStrictValid = all.some((g) => metaMap.get(g).valid);
  const nodes = validOnly
    ? all.filter((g) => g === includeGenId || (anyStrictValid ? metaMap.get(g).valid : metaMap.get(g).parseable))
    : all;
  if (nodes.length <= 1) return nodes;

  const nodeSet = new Set(nodes);
  const indeg = new Map();
  const children = new Map();
  for (const g of nodes) { indeg.set(g, 0); children.set(g, []); }
  for (const g of nodes) {
    const p = metaMap.get(g).parentGenId;
    if (p && p !== g && nodeSet.has(p)) {
      children.get(p).push(g);
      indeg.set(g, (indeg.get(g) ?? 0) + 1);
    }
  }
  // Legacy `7c64752` manifests lack both `seq` and `parentGenId`; if the wall clock stepped backward before upgrade,
  // the legacy `latest` tip (current `latest` leaf OR the `seq=0` parent of a `seq>0` generation) is known to be
  // chronologically newest among unlinked `seq=0` generations, so place it last among `seq=0` ties!
  const legacyTips = new Set();
  for (const g of nodes) {
    const mg = metaMap.get(g);
    const p = mg?.parentGenId;
    if (mg && mg.seq > 0 && p && nodeSet.has(p) && (metaMap.get(p)?.seq ?? 0) === 0) {
      legacyTips.add(p);
    }
  }
  const latestPath = path.join(gensRoot, "latest");
  try {
    if (fs.lstatSync(latestPath).isFile()) {
      const curLatest = fs.readFileSync(latestPath, "utf8").trim();
      if (curLatest && nodeSet.has(curLatest) && (metaMap.get(curLatest)?.seq ?? 0) === 0 && (children.get(curLatest)?.length ?? 0) === 0) {
        legacyTips.add(curLatest);
      }
    }
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  const cmp = (a, b) => {
    const ma = metaMap.get(a), mb = metaMap.get(b);
    if (ma.seq !== mb.seq) return ma.seq - mb.seq;
    if (ma.seq === 0) {
      const ta = legacyTips.has(a) ? 1 : 0;
      const tb = legacyTips.has(b) ? 1 : 0;
      if (ta !== tb) return ta - tb;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  };
  // Kahn topological sort ordered by (seq, id): guarantees `parentGenId` ALWAYS precedes child even for pre-`seq`
  // generations created during wall-clock step-backs, while `seq` preserves order across pruned gaps!
  const ready = nodes.filter((g) => indeg.get(g) === 0).sort(cmp);
  const ordered = [];
  const placed = new Set();
  while (ready.length > 0) {
    const cur = ready.shift();
    ordered.push(cur);
    placed.add(cur);
    for (const ch of children.get(cur)) {
      const nextDeg = (indeg.get(ch) ?? 1) - 1;
      indeg.set(ch, nextDeg);
      if (nextDeg === 0) {
        ready.push(ch);
        ready.sort(cmp);
      }
    }
  }
  if (ordered.length < nodes.length) {
    for (const g of nodes.filter((x) => !placed.has(x)).sort(cmp)) ordered.push(g);
  }
  return ordered;
}

export function pruneGenerations(gensRoot, maxKeep = MAX_GENERATIONS) {
  if (!gensRoot || !fs.existsSync(gensRoot) || maxKeep < 2) return { removed: 0, kept: 0 };
  const allCommitted = listGenerations(gensRoot).filter((g) => !pathExistsLstat(path.join(gensRoot, g, ".pending")));
  if (allCommitted.length <= maxKeep) {
    gcUnreferencedObjects(gensRoot);
    return { removed: 0, kept: allCommitted.length };
  }
  // Never let a corrupted/unparseable manifest occupy the protected `valid[0]` baseline slot and evict a valid backup!
  // Fail-closed: read each manifest ONCE into `metaMap`; any EIO/EACCES aborts pruning cleanly (never severs parentGenId!).
  const metaMap = new Map();
  let validOrdered;
  try {
    validOrdered = orderedCommittedGenerations(gensRoot, { validOnly: true, outMetaMap: metaMap });
  } catch {
    return { removed: 0, kept: allCommitted.length };
  }
  const keepSet = validOrdered.length <= maxKeep
    ? new Set(validOrdered)
    : new Set([validOrdered[0], ...validOrdered.slice(-(maxKeep - 1))]);

  // Never prune any generation directory still referenced by `baseline.json` (`legacyGenDir`), even if its manifest was corrupted!
  // Fail-closed: if baseline.json is corrupt or hits EIO/EACCES, skip pruning so we never delete an unknown legacyGenDir reference.
  const bPath = path.join(path.dirname(gensRoot), "baseline.json");
  let baseRes;
  try {
    baseRes = readJsonClassified(bPath);
  } catch {
    return { removed: 0, kept: allCommitted.length };
  }
  if (baseRes.status === "corrupt" || (baseRes.status === "ok" && !isValidBaseline(baseRes.data))) {
    return { removed: 0, kept: allCommitted.length };
  }
  if (baseRes.status === "ok" && isPlainObject(baseRes.data?.paths)) {
    for (const rec of Object.values(baseRes.data.paths)) {
      if (typeof rec?.legacyGenDir === "string" && rec.legacyGenDir) {
        const refName = path.basename(rec.legacyGenDir);
        if (refName && allCommitted.includes(refName)) keepSet.add(refName);
      }
    }
  }

  // Backfill strictly monotonic `seq` onto any legacy pre-seq (`seq === 0`) generations in `validOrdered` BEFORE
  // dropping or splicing any node (while the complete `parentGenId` chain is still intact!).
  // This makes `pruneGenerations` crash-safe at EVERY instruction:
  // - SIGKILL mid-backfill: all `parentGenId` edges remain intact -> Kahn topo sort preserves exact order.
  // - SIGKILL after backfill / before drop: monotonic `seq` + intact `parentGenId` -> exact order.
  // - SIGKILL after drop / before splice: surviving nodes already have monotonic `seq` -> exact order.
  if (validOrdered.some((g) => (metaMap.get(g)?.seq ?? 0) <= 0)) {
    try {
      // Compute strictly monotonic target `seq` forward, then persist in REVERSE order (newest -> oldest) so at EVERY
      // intermediate crash point k: unbackfilled older nodes (seq=0) strictly precede backfilled newer nodes (seq=k+1..N),
      // preserving exact rollback order even for legacy manifests lacking both `seq` and `parentGenId`!
      const targetSeqs = new Array(validOrdered.length);
      let nextSeq = 0;
      for (let i = 0; i < validOrdered.length; i++) {
        const curSeq = metaMap.get(validOrdered[i])?.seq ?? 0;
        nextSeq = Math.max(nextSeq + 1, curSeq);
        targetSeqs[i] = nextSeq;
      }
      for (let i = validOrdered.length - 1; i >= 0; i--) {
        const g = validOrdered[i];
        const meta = metaMap.get(g);
        const curSeq = meta?.seq ?? 0;
        if (curSeq !== targetSeqs[i]) {
          const mfPath = path.join(gensRoot, g, "manifest.json");
          const mfRes = readJsonClassified(mfPath);
          if (mfRes.status !== "ok" || !isPlainObject(mfRes.data)) {
            return { removed: 0, kept: allCommitted.length };
          }
          mfRes.data.seq = targetSeqs[i];
          writePrivateJsonAtomic(mfPath, mfRes.data);
          if (meta) meta.seq = targetSeqs[i];
        }
      }
    } catch {
      return { removed: 0, kept: allCommitted.length };
    }
  }

  let removed = 0;
  for (const g of allCommitted) {
    if (keepSet.has(g)) continue;
    try { removeGenDirAtomic(path.join(gensRoot, g)); removed++; } catch {}
  }

  // Post-drop linked-list splice: every surviving generation already has monotonic `seq`, so updating `parentGenId`
  // AFTER dropping pruned ancestors never leaves a pre-spliced child ahead of an undropped ancestor!
  for (const g of validOrdered) {
    if (!keepSet.has(g)) continue;
    const origParent = metaMap.get(g)?.parentGenId ?? null;
    if (!origParent || keepSet.has(origParent)) continue;
    let anc = origParent;
    const seen = new Set([g]);
    while (anc && !keepSet.has(anc) && !seen.has(anc)) {
      seen.add(anc);
      anc = metaMap.get(anc)?.parentGenId ?? null;
    }
    const nextParent = anc && keepSet.has(anc) ? anc : null;
    try {
      const mfPath = path.join(gensRoot, g, "manifest.json");
      const mfRes = readJsonClassified(mfPath);
      if (mfRes.status !== "ok" || !isPlainObject(mfRes.data)) continue;
      if (mfRes.data.parentGenId !== nextParent) {
        mfRes.data.parentGenId = nextParent;
        writePrivateJsonAtomic(mfPath, mfRes.data);
      }
    } catch {}
  }
  gcUnreferencedObjects(gensRoot);
  return { removed, kept: allCommitted.length - removed };
}

export function createGenerationSnapshot(targetDir, overlayDir, genId = null, { heldLockPid = 0, beginInstallTx = false } = {}) {
  return withTargetLock(targetDir, heldLockPid, () => {
    recoverInterruptedTx(targetDir);
    const gensRoot = gensRootOf(targetDir);
    const objRoot = objectsRoot(gensRoot);
    let id = genId || new Date().toISOString().replace(/[:.]/g, "-");
    if (genId) {
      const lower = typeof id === "string" ? id.toLowerCase() : "";
      // Reject empty, leading/trailing whitespace (`.trim()` collision on `latest`), path/control chars,
      // hidden dot-names, and case-insensitive reserved control names (`latest`, `objects` on APFS)!
      if (
        typeof id !== "string"
        || !id
        || id !== id.trim()
        || id.startsWith(".")
        || /[/\\\0\r\n]/.test(id)
        || lower === "objects"
        || lower === "latest"
      ) {
        throw new Error(`Invalid generation ID: ${JSON.stringify(id)}`);
      }
      if (pathExistsLstat(path.join(gensRoot, id))) {
        throw new Error(`Generation ID already exists: ${id}`);
      }
    } else if (pathExistsLstat(path.join(gensRoot, id))) {
      let n = 1;
      while (pathExistsLstat(path.join(gensRoot, `${id}-${n}`))) n++;
      id = `${id}-${n}`;
    }
    const existingValid = pathExistsLstat(gensRoot) ? orderedCommittedGenerations(gensRoot, { validOnly: true }) : [];
    let maxSeq = 0;
    for (const g of existingValid) {
      const s = readGenMeta(gensRoot, g).seq;
      if (s > maxSeq) maxSeq = s;
    }
    const seq = Math.max(maxSeq, existingValid.length) + 1;
    const latestPath = path.join(gensRoot, "latest");
    let prevLatest = null;
    if (pathExistsLstat(latestPath)) {
      const cand = fs.readFileSync(latestPath, "utf8").trim();
      if (cand && cand !== id && !pathExistsLstat(path.join(gensRoot, cand, ".pending")) && readGenMeta(gensRoot, cand).valid) {
        prevLatest = cand;
      }
    }
    if (!prevLatest && existingValid.length > 0) {
      prevLatest = existingValid[existingValid.length - 1];
    }
    const genDir = path.join(gensRoot, id);

    const overlayModsDir = path.join(overlayDir, "mods");
    const overlayMods = fs.existsSync(overlayModsDir)
      ? fs.readdirSync(overlayModsDir).filter((d) => fs.statSync(path.join(overlayModsDir, d)).isDirectory()).sort()
      : [];
    const trackedMods = [...new Set([...overlayMods, ...OBSOLETE_MODS])].sort();
    const managedFiles = [...MANAGED_CONFIG_FILES, ...MANAGED_NATIVE_BINS];
    const allManagedRels = [...managedFiles, ...trackedMods.map((m) => `mods/${m}`)];

    // Validate baseline & legacy generation integrity BEFORE creating staging dir or capturing any files into `objects/`
    // so rejected upgrades write ZERO unreferenced backup blobs!
    const baseSeed = loadBaselineSeed(targetDir, gensRoot);

    // Create the hidden `.staging-*` marker BEFORE capturing blobs into `objects/`, so even a mid-capture SIGKILL
    // leaves a `.staging-*` marker (with `.created-objects` log) that causes `retireOrphanGenerations` to reclaim blobs!
    let stageGenDir = "";
    let createdObjectsLog = "";
    const capturedMap = new Map();
    const preExisting = [];
    const absentBefore = [];
    const preExistingMods = [];
    const absentModsBefore = [];
    try {
      ensurePrivateDir(gensRoot);
      const preExistingKeys = collectPreExistingGenKeys(gensRoot);
      stageGenDir = path.join(gensRoot, `.staging-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
      ensurePrivateDir(stageGenDir);
      createdObjectsLog = path.join(stageGenDir, ".created-objects");
      writeFileAtomic(createdObjectsLog, `#pre:${JSON.stringify(preExistingKeys)}\n`, 0o600);
      for (const rel of managedFiles) {
        const entry = capturePathEntry(path.join(targetDir, rel), objRoot, createdObjectsLog);
        if (entry) {
          capturedMap.set(rel, entry);
          preExisting.push({ rel, ...entry });
        } else {
          absentBefore.push(rel);
        }
      }
      for (const m of trackedMods) {
        const rel = `mods/${m}`;
        const entry = capturePathEntry(path.join(targetDir, rel), objRoot, createdObjectsLog);
        if (entry) {
          capturedMap.set(rel, entry);
          preExistingMods.push({ mod: m, ...entry });
        } else {
          absentModsBefore.push(m);
        }
      }
    } catch (capErr) {
      if (stageGenDir && pathExistsLstat(stageGenDir)) {
        try { reclaimAndDisposeUncommittedDir(stageGenDir, gensRoot); } catch {}
      }
      try { gcUnreferencedObjects(gensRoot); } catch {}
      throw capErr;
    }

    const basePrep = prepareBaselineUpdate(baseSeed, allManagedRels, capturedMap);

    const manifest = {
      version: 2,
      id,
      seq,
      parentGenId: prevLatest,
      createdAt: new Date().toISOString(),
      targetDir,
      preExisting,
      absentBefore,
      overlayMods,
      trackedMods,
      preExistingMods,
      absentModsBefore,
      refsSha256: computeManifestRefsSha256({ preExisting, preExistingMods }),
    };
    let createdGenDir = false;
    let txDirty = false;
    let baselineDirty = false;
    let latestDirty = false;
    const txPath = txPathOf(targetDir);
    const latestFile = path.join(gensRoot, "latest");
    // Always start the WAL in `metadataOnly: true` phase because `createGenerationSnapshot` itself NEVER mutates
    // target user files! Only right before returning for `beginInstallTx: true` do we flip `metadataOnly: false`
    // so recovery restores user files if and only if the installer could have started mutating them.
    const tx = {
      op: "install",
      phase: "applying",
      genId: id,
      baselineAddedRels: basePrep.addedRels,
      metadataOnly: true,
      prevLatest: prevLatest || null,
      hadBaselineBefore: basePrep.hadBaselineBefore,
    };
    try {
      // Populate `.pending` + `manifest.json` inside the already-created `.staging-*` dir and rename atomically
      // into `genDir`, so a SIGKILL right after mkdir NEVER leaves an empty `genDir`!
      writeFileAtomic(path.join(stageGenDir, ".pending"), `${id}\n`, 0o600);
      writePrivateJsonAtomic(path.join(stageGenDir, "manifest.json"), manifest);
      fs.renameSync(stageGenDir, genDir);
      stageGenDir = "";
      createdGenDir = true;
      // Unified true WAL ordering for BOTH transactional and non-transactional snapshots:
      // persist tx.json BEFORE mutating baseline.json or advancing `latest`, so a SIGKILL or transient EIO
      // at any point cleanly recovers `baseline.json`, `latest`, and `genDir` without losing retry state!
      txDirty = true;
      writePrivateJsonAtomic(txPath, tx);
      baselineDirty = true;
      writeBaseline(basePrep.bPath, basePrep.nextBase);
      latestDirty = true;
      writeFileAtomic(latestFile, `${id}\n`, 0o600);
    } catch (snapErr) {
      // Restore `latest` & `baseline.json` FIRST; only unlink tx.json if BOTH were restored cleanly;
      // only dispose genDir if tx.json is NOT left on disk referencing it!
      let latestRestored = !latestDirty;
      if (latestDirty) {
        try {
          const curLatest = pathExistsLstat(latestFile) ? fs.readFileSync(latestFile, "utf8").trim() : null;
          if (curLatest === id) {
            if (prevLatest) writeFileAtomic(latestFile, `${prevLatest}\n`, 0o600);
            else unlinkIgnoreEnoent(latestFile);
          }
          latestRestored = true;
        } catch {}
      }
      let baselineRestored = !baselineDirty;
      if (baselineDirty) {
        try {
          if (basePrep.prevRaw !== null) writeFileAtomic(basePrep.bPath, basePrep.prevRaw, 0o600);
          else unlinkIgnoreEnoent(basePrep.bPath);
          baselineRestored = true;
        } catch {}
      }
      let txCleared = !txDirty;
      if (txDirty && latestRestored && baselineRestored) {
        try { unlinkIgnoreEnoent(txPath); txCleared = true; } catch {}
      }
      if (stageGenDir && pathExistsLstat(stageGenDir)) {
        try { reclaimAndDisposeUncommittedDir(stageGenDir, gensRoot); } catch {}
      } else if (createdGenDir && txCleared) {
        try { reclaimAndDisposeUncommittedDir(genDir, gensRoot, { requirePending: true }); } catch {}
      }
      if (txCleared) {
        try { gcUnreferencedObjects(gensRoot); } catch {}
      }
      throw snapErr;
    }
    if (beginInstallTx) {
      // Transition WAL from metadata-only snapshot to active install BEFORE returning to caller (`install.sh`).
      tx.metadataOnly = false;
      writePrivateJsonAtomic(txPath, tx);
    } else {
      // Single atomic commit point: from this write onward, recovery rolls forward (unlinks `.pending` + `tx.json` + prunes).
      tx.phase = "committed";
      writePrivateJsonAtomic(txPath, tx);
      executeCommittedTxCleanup(targetDir, tx, txPath);
    }
    return { id, genDir, manifest };
  });
}

export function commitInstallTx(targetDir, genId = "", { heldLockPid = 0 } = {}) {
  return withTargetLock(targetDir, heldLockPid, () => {
    const txPath = txPathOf(targetDir);
    const txRes = readJsonClassified(txPath);
    if (txRes.status === "corrupt" || (txRes.status === "ok" && !isValidTxJournal(txRes.data))) {
      throw new Error(`Corrupted install transaction journal (${txPath})`);
    }
    const tx = txRes.data;
    if (tx && tx.op === "install" && (!genId || tx.genId === genId)) {
      tx.phase = "committed";
      if (!tx.genId && genId) tx.genId = genId;
      writePrivateJsonAtomic(txPath, tx);
      executeCommittedTxCleanup(targetDir, tx, txPath);
    }
    return { ok: true };
  });
}

function rollbackGenerationByIdInternal(targetDir, genId, { skipRecovery = false, faultAfterSwaps = 0, txFile = null, txPathToClear = null, origInstallGenId = null, baselineAddedRels = [] } = {}) {
  if (!skipRecovery) recoverInterruptedTx(targetDir);
  const gensRoot = gensRootOf(targetDir);
  const objRoot = objectsRoot(gensRoot);
  if (!genId) {
    return { ok: false, error: "No recorded install generation found to roll back." };
  }
  const genDir = path.join(gensRoot, genId);
  let mfRes;
  try {
    mfRes = readJsonClassified(path.join(genDir, "manifest.json"));
  } catch (e) {
    return { ok: false, error: `Failed to read generation manifest (${genId}): ${e?.message ?? e}` };
  }
  if (mfRes.status !== "ok" || !isValidManifest(mfRes.data)) {
    return { ok: false, error: `Generation manifest missing or corrupted: ${genId}` };
  }
  const manifest = mfRes.data;
  const degraded = !Array.isArray(manifest.preExistingMods);

  // Phase 1: Pre-verify ALL blobs exist and match SHA-256 BEFORE touching targetDir!
  for (const item of manifest.preExisting ?? []) {
    const v = verifyEntryBlobs(genDir, objRoot, item, item.rel);
    if (!v.ok) return { ok: false, error: v.error };
  }
  for (const entry of manifest.preExistingMods ?? []) {
    const v = verifyEntryBlobs(null, objRoot, entry, `mods/${entry.mod}`);
    if (!v.ok) return { ok: false, error: v.error };
  }

  // Phase 2: Stage full restore tree into temporary staging directory
  const stageDir = path.join(recoveryRoot(targetDir), `.stage-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
  ensurePrivateDir(stageDir);
  const restoreRels = [];
  const removeRels = [];
  try {
    for (const item of manifest.preExisting ?? []) {
      stageEntry(genDir, objRoot, item, path.join(stageDir, item.rel));
      restoreRels.push(item.rel);
    }
    for (const entry of manifest.preExistingMods ?? []) {
      const rel = `mods/${entry.mod}`;
      stageEntry(null, objRoot, entry, path.join(stageDir, rel));
      restoreRels.push(rel);
    }
    for (const rel of manifest.absentBefore ?? []) removeRels.push(rel);
    for (const m of manifest.absentModsBefore ?? []) removeRels.push(`mods/${m}`);

    const allGens = listGenerations(gensRoot);
    const orphanGenDirs = allGens
      .filter((g) => g !== genId && pathExistsLstat(path.join(gensRoot, g, ".pending")))
      .map((g) => path.join(gensRoot, g));
    const otherCommittedDirs = allGens.filter((g) => g !== genId && !pathExistsLstat(path.join(gensRoot, g, ".pending")));
    // Also preserve baseline.json if it explicitly references another surviving legacy generation dir (`legacyGenDir`),
    // even when that legacy dir's manifest.json was deleted — while NEVER treating stray empty dirs as committed backups!
    let hasOtherLegacyRef = false;
    const baseRes = readJsonClassified(baselinePathOf(targetDir));
    if (baseRes.status === "ok" && isPlainObject(baseRes.data?.paths)) {
      for (const rec of Object.values(baseRes.data.paths)) {
        if (typeof rec?.legacyGenDir === "string" && rec.legacyGenDir) {
          const refName = path.basename(rec.legacyGenDir);
          if (refName && refName !== genId && pathExistsLstat(path.join(gensRoot, refName))) {
            hasOtherLegacyRef = true;
            break;
          }
        }
      }
    }
    // Walk strictly one step back in Kahn-topological `(seq, id)` order (`chain`), so rollback ALWAYS follows
    // `parentGenId` when no intermediate node exists AND never skips over an undropped generation left by a mid-prune crash!
    const chain = orderedCommittedGenerations(gensRoot, { includeGenId: genId, validOnly: true });
    const idx = chain.indexOf(genId);
    const earlier = idx > 0 ? chain.slice(0, idx) : [];
    const nextLatest = earlier.length > 0 ? earlier[earlier.length - 1] : null;
    commitStagedPlan(targetDir, {
      op: "rollback",
      stageDir,
      restoreRels,
      removeRels,
      nextLatest,
      // Only clear baseline.json when no other committed generations or baseline-referenced legacyGenDirs remain!
      clearBaseline: earlier.length === 0 && otherCommittedDirs.length === 0 && !hasOtherLegacyRef,
      baselineAddedRels,
      popGenDir: genDir,
      orphanGenDirs,
      faultAfterSwaps,
      txFile,
      txPathToClear,
      origInstallGenId,
      genId,
      degraded,
    });
    return { ok: true, genId, restored: restoreRels, removed: removeRels, degraded };
  } catch (e) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    return { ok: false, error: String(e?.message ?? e) };
  }
}

function rollbackLatestGenerationInternal(targetDir, { skipRecovery = false, faultAfterSwaps = 0 } = {}) {
  if (!skipRecovery) {
    const rec = recoverInterruptedTx(targetDir);
    if (rec.recovered && rec.action === "compensated-install") {
      return {
        ok: true,
        genId: rec.genId,
        restored: rec.restored ?? [],
        removed: rec.removed ?? [],
        recoveredInterruptedInstall: true,
      };
    }
    if (rec.recovered && rec.action === "rolled-forward" && rec.op === "rollback" && rec.genId) {
      return {
        ok: true,
        genId: rec.genId,
        restored: rec.restored ?? [],
        removed: rec.removed ?? [],
        degraded: Boolean(rec.degraded),
        resumedCommittedRollback: true,
      };
    }
  }
  const gensRoot = gensRootOf(targetDir);
  const latestFile = path.join(gensRoot, "latest");
  if (!pathExistsLstat(latestFile)) {
    return { ok: false, error: "No recorded install generation found to roll back." };
  }
  const genId = fs.readFileSync(latestFile, "utf8").trim();
  return rollbackGenerationByIdInternal(targetDir, genId, { skipRecovery: true, faultAfterSwaps });
}

export function rollbackLatestGeneration(targetDir, { heldLockPid = 0, faultAfterSwaps = 0 } = {}) {
  return withTargetLock(targetDir, heldLockPid, () => rollbackLatestGenerationInternal(targetDir, { faultAfterSwaps }));
}

export function uninstallWorkbench(targetDir, overlayDir, { heldLockPid = 0, faultAfterSwaps = 0 } = {}) {
  return withTargetLock(targetDir, heldLockPid, () => {
    recoverInterruptedTx(targetDir);
    const gensRoot = gensRootOf(targetDir);
    const objRoot = objectsRoot(gensRoot);
    const bPath = baselinePathOf(targetDir);
    let baseRes;
    try {
      baseRes = readJsonClassified(bPath);
    } catch (e) {
      return { ok: false, error: `Failed to read baseline manifest (${bPath}): ${e?.message ?? e}` };
    }
    if (baseRes.status === "corrupt" || (baseRes.status === "ok" && !isValidBaseline(baseRes.data))) {
      return { ok: false, error: `Baseline manifest corrupted or invalid (${bPath}); refusing to delete recovery data.` };
    }
    const base = baseRes.data;
    const overlayModsDir = path.join(overlayDir, "mods");
    const overlayMods = fs.existsSync(overlayModsDir)
      ? fs.readdirSync(overlayModsDir).filter((d) => fs.statSync(path.join(overlayModsDir, d)).isDirectory()).sort()
      : [];

    const restoreItems = [];
    const removeRels = [];
    const preservedUnknown = [];

    if (base) {
      for (const [rel, rec] of Object.entries(base.paths)) {
        if (rec?.existed === true && rec.entry) {
          const v = verifyEntryBlobs(rec.legacyGenDir || null, objRoot, rec.entry, rel);
          if (!v.ok) return { ok: false, error: v.error };
          restoreItems.push({ rel, entry: rec.entry, legacyGenDir: rec.legacyGenDir || null });
        } else if (rec?.existed === false) {
          removeRels.push(rel);
        } else if (rec?.existed === "unknown") {
          preservedUnknown.push(rel);
        }
      }
    } else {
      // Fallback ONLY when baseline.json is confirmed ENOENT: migrate provable configs from chronologically earliest generation.
      let badLegacy;
      let gens;
      try {
        badLegacy = findManifestlessLegacyDirs(gensRoot);
        if (badLegacy.length > 0) {
          return { ok: false, error: `Legacy generation(s) missing manifest.json (${badLegacy.join(", ")}); refusing to delete recovery data.` };
        }
        gens = orderedCommittedGenerations(gensRoot);
      } catch (e) {
        return { ok: false, error: `Failed to inspect legacy generations (${gensRoot}): ${e?.message ?? e}` };
      }
      if (gens.length > 0) {
        const earliestDir = path.join(gensRoot, gens[0]);
        const mfPath = path.join(earliestDir, "manifest.json");
        let mfRes;
        try {
          mfRes = readJsonClassified(mfPath);
        } catch (e) {
          return { ok: false, error: `Failed to read legacy generation manifest (${mfPath}): ${e?.message ?? e}` };
        }
        if (mfRes.status !== "ok" || !isValidManifest(mfRes.data)) {
          return { ok: false, error: `Legacy generation manifest missing or invalid (${mfPath}); refusing to delete recovery data.` };
        }
        const mf = mfRes.data;
        for (const item of mf?.preExisting ?? []) {
          const v = verifyEntryBlobs(earliestDir, objRoot, item, item.rel);
          if (!v.ok) return { ok: false, error: v.error };
          restoreItems.push({ rel: item.rel, entry: item, legacyGenDir: earliestDir });
        }
        for (const rel of mf?.absentBefore ?? []) removeRels.push(rel);
        for (const m of mf?.preExistingMods ?? []) {
          const v = verifyEntryBlobs(null, objRoot, m, `mods/${m.mod}`);
          if (!v.ok) return { ok: false, error: v.error };
          restoreItems.push({ rel: `mods/${m.mod}`, entry: m, legacyGenDir: null });
        }
        for (const m of mf?.absentModsBefore ?? []) removeRels.push(`mods/${m}`);
      } else {
        // No takeover baseline AND no generation history: do NOT delete existing user files!
        // Preserve every existing path and return idempotently (safe on repeated uninstall).
        const candidateRels = [
          ...overlayMods.map((m) => `mods/${m}`),
          "layouts/herdr-powertools.json",
          "data/herdr-workbench/runtime-env.json",
          ...MANAGED_NATIVE_BINS,
        ];
        for (const rel of candidateRels) {
          if (pathExistsLstat(path.join(targetDir, rel))) preservedUnknown.push(rel);
        }
        return {
          ok: true,
          alreadyUninstalled: true,
          restoredConfigs: [],
          restored: [],
          removed: [],
          preservedUnknown,
        };
      }
    }

    const stageDir = path.join(recoveryRoot(targetDir), `.stage-uninst-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
    ensurePrivateDir(stageDir);
    try {
      const restoreRels = [];
      for (const it of restoreItems) {
        stageEntry(it.legacyGenDir, objRoot, it.entry, path.join(stageDir, it.rel));
        restoreRels.push(it.rel);
      }
      commitStagedPlan(targetDir, {
        op: "uninstall",
        stageDir,
        restoreRels,
        removeRels: [...new Set(removeRels)],
        nextLatest: null,
        clearBaseline: true,
        retireGenerations: true,
        faultAfterSwaps,
      });
      // Personal user data under data/prompt-manager, data/scheduler, data/session-manager is NEVER deleted.
      return {
        ok: true,
        restoredConfigs: restoreRels.filter((r) => MANAGED_CONFIG_FILES.includes(r)),
        restored: restoreRels,
        removed: [...new Set(removeRels)],
        preservedUnknown,
      };
    } catch (e) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
      return { ok: false, error: String(e?.message ?? e) };
    }
  });
}

export function mergeInstallConfigs({ targetDir, overlayDir, applyUiPreset = false, hasTerminalBrowser = false, platform = process.platform }) {
  const existingSettings = readJsonSafe(path.join(targetDir, "settings.json"), null);
  const presetSettings = readJsonSafe(path.join(overlayDir, "settings.json"), {});
  const nextSettings = mergeSettings(existingSettings, presetSettings, { applyUiPreset });
  const settingsChanged = writeJsonAtomic(path.join(targetDir, "settings.json"), nextSettings);

  const existingKeys = readJsonSafe(path.join(targetDir, "keys.json"), null);
  const overlayKeys = readJsonSafe(path.join(overlayDir, "keys.json"), {});
  const nextKeys = mergeKeys(existingKeys, overlayKeys, { platform });
  const keysChanged = writeJsonAtomic(path.join(targetDir, "keys.json"), nextKeys);

  const webPrefsPath = path.join(targetDir, "data", "browser-annotator", "web-prefs.json");
  const existingWebPrefs = readJsonSafe(webPrefsPath, null);
  const nextWebPrefs = resolveInitialWebPrefs(existingWebPrefs, { hasTerminalBrowser });
  const webPrefsChanged = writeJsonAtomic(webPrefsPath, nextWebPrefs);

  // The workbench mods are built on the Power Tools layout; keep the app on it.
  const sharedPath = path.join(targetDir, "shared.json");
  const existingShared = readJsonSafe(sharedPath, null);
  const layoutChanged = !isPlainObject(existingShared) || existingShared.layout !== POWERTOOLS_LAYOUT;
  if (layoutChanged) writeJsonAtomic(sharedPath, { ...(isPlainObject(existingShared) ? existingShared : {}), layout: POWERTOOLS_LAYOUT, [LAYOUT_BEFORE]: existingShared?.layout });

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
    layoutChanged,
    openPolicy: nextWebPrefs.openPolicy,
    removedObsoleteMods,
  };
}

export function writeRuntimeEnvironment(target, { nodeBin = "", tbBin = "" } = {}) {
  const extraDirs = defaultExtraDirs(process.platform, process.env);
  const rt = {
    node: nodeBin || detectExecutable("node", { extraDirs }) || process.execPath,
    terminalBrowser: tbBin || detectExecutable("terminal-browser", { extraDirs }) || null,
    rg: detectExecutable("rg", { extraDirs }),
    gh: detectExecutable("gh", { extraDirs }),
    glab: detectExecutable("glab", { extraDirs }),
    pdftoppm: detectExecutable("pdftoppm", { extraDirs }),
    pdfinfo: detectExecutable("pdfinfo", { extraDirs }),
    pdftotext: detectExecutable("pdftotext", { extraDirs }),
    soffice: detectExecutable("soffice", { extraDirs }),
    hc: detectExecutable("hc", { extraDirs }),
    platform: process.platform,
    arch: process.arch,
    updatedAt: new Date().toISOString(),
  };
  const outPath = path.join(target, "data", "herdr-workbench", "runtime-env.json");
  writeJsonAtomic(outPath, rt);
  return { ok: true, path: outPath, runtime: rt };
}

function parseArgs(argv) {
  const opts = { cmd: argv[0] || "", target: "", overlay: "", applyUiPreset: false, hasTerminalBrowser: false, nodeBin: "", tbBin: "", lockPid: 0, pgid: 0, genId: "", beginInstallTx: false, rest: [] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { opts.rest = argv.slice(i + 1); break; }
    if (a === "--target" && argv[i + 1]) opts.target = argv[++i];
    else if (a === "--overlay" && argv[i + 1]) opts.overlay = argv[++i];
    else if (a === "--apply-ui-preset") opts.applyUiPreset = true;
    else if (a === "--has-terminal-browser") opts.hasTerminalBrowser = true;
    else if (a === "--node-bin" && argv[i + 1]) opts.nodeBin = argv[++i];
    else if (a === "--tb-bin" && argv[i + 1]) opts.tbBin = argv[++i];
    else if (a === "--lock-pid" && argv[i + 1]) opts.lockPid = Number(argv[++i]) || 0;
    else if (a === "--pgid" && argv[i + 1]) opts.pgid = Number(argv[++i]) || 0;
    else if (a === "--gen-id" && argv[i + 1]) opts.genId = argv[++i];
    else if (a === "--begin-install-tx") opts.beginInstallTx = true;
  }
  return opts;
}

function runLockedCommand(targetDir, cmdArgs) {
  if (!cmdArgs.length) {
    process.stderr.write("run-locked requires a command after --\n");
    process.exit(2);
  }
  const lock = acquireTargetLock(targetDir, { ownerPid: process.pid });
  let lockedTargetCanon = path.resolve(targetDir);
  try { lockedTargetCanon = fs.realpathSync(targetDir); } catch {}
  // Require exact "go" token on fd 3 so supervisor death/EOF before PGID registration aborts worker immediately!
  const child = spawn("sh", ["-c", 'IFS= read -r _tok <&3 && [ "$_tok" = "go" ] || exit 111; exec "$@"', "herdr-locked", ...cmdArgs], {
    detached: true,
    stdio: ["inherit", "inherit", "inherit", "pipe"],
    env: {
      ...process.env,
      HERDR_LOCKED_EXEC: "1",
      HERDR_LOCKED_TARGET: lockedTargetCanon,
      HERDR_LOCK_OWNER_PID: String(process.pid),
    },
  });
  const pgid = child.pid;
  const gate = child.stdio[3];
  gate.on("error", () => {});
  let registered = false;
  try {
    registered = Boolean(pgid && updateTargetLockPgid(targetDir, { ownerPid: process.pid, token: lock.token, pgid }));
  } catch {
    registered = false;
  }
  if (!registered) {
    gate.end("abort\n");
    if (pgid) { try { process.kill(-pgid, "SIGTERM"); } catch {} }
    releaseTargetLock(targetDir, { ownerPid: process.pid });
    process.stderr.write("Failed to register lock PGID; aborting worker.\n");
    process.exit(1);
  }
  gate.end("go\n");

  const forwardSignal = (sig) => {
    try { process.kill(-pgid, sig); } catch {}
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));

  child.on("exit", (code, signal) => {
    // Wait until EVERY writer process in the detached process group has exited before releasing the lock!
    const waitDeadline = Date.now() + 10000;
    while (isProcessGroupAlive(pgid) && Date.now() < waitDeadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    if (!isProcessGroupAlive(pgid)) {
      releaseTargetLock(targetDir, { ownerPid: process.pid });
    }
    if (signal) process.exit(128);
    process.exit(code ?? 1);
  });
}

function isMainCliEntry() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (path.resolve(process.argv[1]) === selfPath) return true;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (isMainCliEntry()) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.cmd === "run-locked") {
    runLockedCommand(opts.target, opts.rest);
  } else if (opts.cmd === "acquire-lock") {
    const res = acquireTargetLock(opts.target, { ownerPid: opts.lockPid || process.pid, pgid: opts.pgid || 0 });
    process.stdout.write(JSON.stringify(res) + "\n");
  } else if (opts.cmd === "release-lock") {
    releaseTargetLock(opts.target, { ownerPid: opts.lockPid || process.pid });
    process.stdout.write(JSON.stringify({ ok: true }) + "\n");
  } else if (opts.cmd === "snapshot") {
    const res = createGenerationSnapshot(opts.target, opts.overlay, opts.genId || null, { heldLockPid: opts.lockPid, beginInstallTx: opts.beginInstallTx });
    process.stdout.write(JSON.stringify({ ok: true, id: res.id, genDir: res.genDir }) + "\n");
  } else if (opts.cmd === "commit-install") {
    const res = commitInstallTx(opts.target, opts.genId, { heldLockPid: opts.lockPid });
    process.stdout.write(JSON.stringify(res) + "\n");
  } else if (opts.cmd === "merge-config") {
    const res = mergeInstallConfigs({
      targetDir: opts.target,
      overlayDir: opts.overlay,
      applyUiPreset: opts.applyUiPreset,
      hasTerminalBrowser: opts.hasTerminalBrowser,
    });
    process.stdout.write(JSON.stringify({ ok: true, ...res }) + "\n");
  } else if (opts.cmd === "write-runtime") {
    process.stdout.write(JSON.stringify(writeRuntimeEnvironment(opts.target, opts)) + "\n");
  } else if (opts.cmd === "rollback") {
    const res = rollbackLatestGeneration(opts.target, { heldLockPid: opts.lockPid });
    process.stdout.write(JSON.stringify(res) + "\n");
    if (!res.ok) process.exitCode = 1;
  } else if (opts.cmd === "uninstall") {
    const res = uninstallWorkbench(opts.target, opts.overlay, { heldLockPid: opts.lockPid });
    process.stdout.write(JSON.stringify(res) + "\n");
    if (!res.ok) process.exitCode = 1;
  } else {
    process.stderr.write(`Unknown install-lib command: ${opts.cmd}\n`);
    process.exitCode = 1;
  }
}
