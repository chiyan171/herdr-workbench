#!/usr/bin/env node
// Pure local JSON persistence + portable JSON/Markdown import & export for prompt-manager.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  formatExportMarkdown,
  mergeImportedStore,
  normalizeStore,
  parseImportMarkdown,
} from "./core.js";

export const DEFAULT_STORE_PATH = path.join(os.homedir(), ".config", "herdr-app", "data", "prompt-manager", "prompts.json");
export const STARTER_STORE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "starter-prompts.json");

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === "EPERM"; }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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

function acquireStoreLock(storePath, timeoutMs = 5000) {
  const dir = path.dirname(storePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${storePath}.lock`;
  const token = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  const host = os.hostname();
  const payload = JSON.stringify({ pid: process.pid, host, token, createdAt: Date.now() }) + "\n";
  const candPath = `${lockPath}.cand.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const reclaimLockPath = `${lockPath}.reclaim.lock`;
  const reclaimToken = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  const reclaimCandPath = `${reclaimLockPath}.cand.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const reclaimPayload = JSON.stringify({ pid: process.pid, host, token: reclaimToken, createdAt: Date.now() }) + "\n";
  fs.writeFileSync(candPath, payload, { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(candPath, 0o600); } catch {}
  const deadline = Date.now() + timeoutMs;

  try {
    while (true) {
      try {
        fs.linkSync(candPath, lockPath);
        return { lockPath, token };
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
        let st1 = null;
        try {
          st1 = fs.lstatSync(lockPath);
        } catch (le) {
          if (le?.code === "ENOENT" || le?.code === "ENOTDIR") continue;
          throw le;
        }
        const r1 = readJsonClassified(lockPath);
        if (r1.status === "missing") continue;
        if (r1.status === "corrupt") {
          throw new Error(`Corrupted prompt store lock requires manual recovery: ${lockPath}`);
        }
        const raw1 = r1.data;
        const staleDeadPid = Boolean(raw1?.host === host && Number.isInteger(raw1?.pid) && !isPidAlive(raw1.pid));
        if (staleDeadPid) {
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
                // Fail-closed: NEVER auto-unlink .reclaim.lock (eliminates stat->unlink double-acquire race!).
                const rcurRes = readJsonClassified(reclaimLockPath);
                if (rcurRes.status === "corrupt") {
                  throw new Error(`Corrupted prompt store reclaim lock requires manual recovery: ${reclaimLockPath}`);
                }
                const rcur = rcurRes.data;
                const deadReclaimer = Boolean(rcur?.host === host && Number.isInteger(rcur?.pid) && !isPidAlive(rcur.pid));
                if (deadReclaimer) {
                  throw new Error(`Stale prompt store reclaim lock requires manual recovery: ${reclaimLockPath} (dead pid=${rcur.pid})`);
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
              const r2 = st2 ? readJsonClassified(lockPath) : { status: "missing", data: null };
              if (r2.status === "corrupt") {
                throw new Error(`Corrupted prompt store lock requires manual recovery: ${lockPath}`);
              }
              const raw2 = r2.data;
              let reclaimStillOurs = false;
              try {
                const rnow = fs.lstatSync(reclaimLockPath);
                const rcurNowRes = readJsonClassified(reclaimLockPath);
                reclaimStillOurs = rnow.ino === myReclaimIno && rcurNowRes.status === "ok" && rcurNowRes.data?.token === reclaimToken;
              } catch (reNow) {
                if (reNow?.code !== "ENOENT" && reNow?.code !== "ENOTDIR") throw reNow;
              }
              const stillSame = reclaimStillOurs && st2 && st1 && st2.ino === st1.ino && (raw2?.token ?? null) === (raw1?.token ?? null);
              const stillStale = stillSame && Boolean(raw2?.host === host && Number.isInteger(raw2?.pid) && !isPidAlive(raw2.pid));
              if (stillStale) {
                try { fs.unlinkSync(lockPath); } catch (ue) { if (ue?.code !== "ENOENT") throw ue; }
                try {
                  fs.linkSync(candPath, lockPath);
                  return { lockPath, token };
                } catch (le) {
                  if (le?.code !== "EEXIST") throw le;
                }
              }
            } finally {
              try {
                const rcur = JSON.parse(fs.readFileSync(reclaimLockPath, "utf8"));
                if (rcur?.token === reclaimToken) fs.unlinkSync(reclaimLockPath);
              } catch {}
            }
            continue;
          }
        }
        if (Date.now() >= deadline) throw new Error(`Prompt store lock timeout: ${lockPath}`);
        sleepSync(15);
      }
    }
  } finally {
    try { fs.unlinkSync(candPath); } catch {}
  }
}

function releaseStoreLock(lock) {
  if (!lock?.lockPath) return;
  try {
    const raw = JSON.parse(fs.readFileSync(lock.lockPath, "utf8"));
    if (raw?.token === lock.token) fs.unlinkSync(lock.lockPath);
  } catch {}
}

function revHwmPathOf(storePath) {
  return `${storePath}.rev`;
}

function readRevHwmUnlocked(storePath) {
  const res = readJsonClassified(revHwmPathOf(storePath));
  if (res.status === "missing") return 0;
  if (res.status === "corrupt") {
    throw new Error(`Prompt store revision high-water mark corrupted (${revHwmPathOf(storePath)})`);
  }
  const rev = Number(res.data?.revision);
  if (!Number.isSafeInteger(rev) || rev < 0) {
    throw new Error(`Prompt store revision high-water mark invalid (${revHwmPathOf(storePath)})`);
  }
  return rev;
}

function writeRevHwmUnlocked(storePath, rev) {
  const n = Number(rev) || 0;
  if (!Number.isSafeInteger(n) || n <= 0) return;
  const p = revHwmPathOf(storePath);
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ revision: n })}\n`, { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, p);
}

function saveStoreAtomicUnlocked(storePath, store, { skipBackupCopy = false } = {}) {
  const normalized = normalizeStore(store);
  const dir = path.dirname(storePath);
  fs.mkdirSync(dir, { recursive: true });
  if (!skipBackupCopy && fs.existsSync(storePath)) {
    try { fs.copyFileSync(storePath, `${storePath}.bak`); } catch {}
  }
  const tmp = `${storePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  let prevHwm = 0;
  try { prevHwm = readRevHwmUnlocked(storePath); } catch {}
  // Persist monotonic high-water mark BEFORE publishing primary so crashes never leave HWM lagging behind disk!
  writeRevHwmUnlocked(storePath, Math.max(prevHwm, Number(normalized.revision) || 0));
  fs.renameSync(tmp, storePath);
  return normalized;
}

function readDiskStoreUnlocked(storePath) {
  // Fail-closed: NEVER silently fall back to stale .bak or reset to rev 1 on primary I/O or JSON error!
  // Only confirmed ENOENT allows initialization; backup recovery is an explicit separate entrypoint.
  const res = readJsonClassified(storePath);
  if (res.status === "missing") return { existed: false, store: null };
  if (res.status === "corrupt") {
    throw new Error(`Prompt store JSON corrupted (${storePath}): ${res.error?.message ?? "invalid JSON"}`);
  }
  return { existed: true, store: normalizeStore(res.data) };
}

export function restoreStoreFromBackup(storePath = DEFAULT_STORE_PATH) {
  const lock = acquireStoreLock(storePath);
  try {
    const bakPath = `${storePath}.bak`;
    const res = readJsonClassified(bakPath);
    if (res.status !== "ok") {
      throw new Error(`Prompt store backup unavailable or invalid (${bakPath})`);
    }
    const bakStore = normalizeStore(res.data);
    // Propagate primary I/O errors (EIO/EACCES); only missing/corrupt/ok primary may proceed to explicit backup restore.
    const curRes = readJsonClassified(storePath);
    const primaryRev = curRes.status === "ok" ? (Number(curRes.data?.revision) || 0) : 0;
    const hwmRev = readRevHwmUnlocked(storePath);
    // Assign a strictly fresh CAS revision (> high-water mark, primary, and backup) AND preserve healthy .bak!
    const nextRev = Math.max(hwmRev, primaryRev, Number(bakStore.revision) || 0) + 1;
    const restored = saveStoreAtomicUnlocked(storePath, { ...bakStore, revision: nextRev }, { skipBackupCopy: true });
    return { ok: true, store: restored, revision: restored.revision };
  } finally {
    releaseStoreLock(lock);
  }
}

export function runStoreTx(storePath, { seedStarter = false, mutate }) {
  const lock = acquireStoreLock(storePath);
  try {
    const disk = readDiskStoreUnlocked(storePath);
    const hwmRev = readRevHwmUnlocked(storePath);
    let current = disk.store;
    let autoImported = null;
    if (!current) {
      if (seedStarter && fs.existsSync(STARTER_STORE_PATH)) {
        try {
          const starterRaw = JSON.parse(fs.readFileSync(STARTER_STORE_PATH, "utf8"));
          current = saveStoreAtomicUnlocked(storePath, { ...normalizeStore(starterRaw), revision: Math.max(1, hwmRev + 1) });
          autoImported = { source: "starter", count: current.prompts.length };
        } catch {}
      }
      if (!current) {
        current = normalizeStore({ revision: 0 });
      }
    }
    const txRes = mutate(current, { existed: disk.existed, autoImported });
    if (txRes?.write && txRes.nextStore) {
      const nextRev = Math.max(Number(current.revision) || 0, hwmRev) + 1;
      const saved = saveStoreAtomicUnlocked(storePath, { ...txRes.nextStore, revision: nextRev });
      return { ...(txRes.result ?? {}), store: saved, revision: saved.revision };
    }
    return { ...(txRes?.result ?? {}), store: current, revision: current.revision };
  } finally {
    releaseStoreLock(lock);
  }
}

export function saveStoreAtomic(storePath, store, { expectedRevision = null } = {}) {
  const res = runStoreTx(storePath, {
    seedStarter: false,
    mutate(cur) {
      if (expectedRevision !== null && Number.isSafeInteger(expectedRevision) && cur.revision !== expectedRevision) {
        return {
          write: false,
          result: { ok: false, conflict: true, expectedRevision, actualRevision: cur.revision },
        };
      }
      return { write: true, nextStore: store, result: { ok: true } };
    },
  });
  if (expectedRevision !== null && Number.isSafeInteger(expectedRevision)) {
    return res;
  }
  return res.store;
}

export async function loadOrSeedStore({ storePath = DEFAULT_STORE_PATH, seedStarter = true } = {}) {
  return runStoreTx(storePath, {
    seedStarter,
    mutate(cur, { existed, autoImported }) {
      if (!existed && !autoImported) {
        return { write: true, nextStore: cur, result: { ok: true, autoImported: null } };
      }
      return { write: false, result: { ok: true, autoImported } };
    },
  });
}

export function exportJsonFile(store, outPath = null) {
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
  const dest = outPath || path.join(os.homedir(), "Downloads", `herdr-prompts-${stamp}.json`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, JSON.stringify(normalizeStore(store), null, 2) + "\n", "utf8");
  return dest;
}

function parseJsonStorePayload(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (e) {
    return { ok: false, error: `JSON 解析失败：${e?.message ?? e}` };
  }
  if (Array.isArray(parsed)) {
    return { ok: true, rawStore: { prompts: parsed }, store: normalizeStore({ prompts: parsed }) };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "JSON 格式无效：顶层必须为对象或数组" };
  }
  const hasStoreShape = Array.isArray(parsed.prompts) || Array.isArray(parsed.trash) || Array.isArray(parsed.categories);
  if (!hasStoreShape) {
    return { ok: false, error: "JSON 缺少 prompts / categories / trash 字段，不是有效的 Prompt 备份" };
  }
  return { ok: true, rawStore: parsed, store: normalizeStore(parsed) };
}

function runImportTx({ storePath, rawStore, format, mode }) {
  return runStoreTx(storePath, {
    seedStarter: false,
    mutate(cur, { existed }) {
      const merged = mergeImportedStore(cur, rawStore, { mode });
      const hasChanges = merged.added > 0
        || merged.updated > 0
        || merged.trashSynced > 0
        || merged.categoriesUpdated > 0
        || merged.metaUpdated
        || !existed;
      return {
        write: hasChanges,
        nextStore: merged.store,
        result: {
          ok: true,
          format,
          mode,
          added: merged.added,
          updated: merged.updated,
          replaced: merged.replaced,
          skipped: merged.skipped,
          trashSynced: merged.trashSynced,
          categoriesUpdated: merged.categoriesUpdated,
          metaUpdated: Boolean(merged.metaUpdated),
        },
      };
    },
  });
}

export async function importJsonFile({ storePath = DEFAULT_STORE_PATH, inPath, mode = "merge" }) {
  if (!inPath || !fs.existsSync(inPath)) {
    return { ok: false, error: "未找到要导入的 JSON 文件", added: 0, updated: 0, skipped: 0, trashSynced: 0, categoriesUpdated: 0 };
  }
  const parsedRes = parseJsonStorePayload(fs.readFileSync(inPath, "utf8"));
  if (!parsedRes.ok) {
    return { ok: false, error: parsedRes.error, added: 0, updated: 0, skipped: 0, trashSynced: 0, categoriesUpdated: 0 };
  }
  return runImportTx({ storePath, rawStore: parsedRes.rawStore, format: "json", mode });
}

export async function importMarkdownFile({ storePath = DEFAULT_STORE_PATH, inPath, mode = "align" }) {
  if (!inPath || !fs.existsSync(inPath)) {
    return { ok: false, error: "未找到要导入的 Markdown 文件", added: 0, updated: 0, skipped: 0, trashSynced: 0, categoriesUpdated: 0 };
  }
  const parsedRes = parseImportMarkdown(fs.readFileSync(inPath, "utf8"));
  if (!parsedRes.ok) {
    return { ok: false, error: parsedRes.error, added: 0, updated: 0, skipped: 0, trashSynced: 0, categoriesUpdated: 0 };
  }
  return runImportTx({ storePath, rawStore: parsedRes.rawStore ?? parsedRes.store, format: parsedRes.format, mode });
}

export async function importFile({ storePath = DEFAULT_STORE_PATH, inPath, mode = "align" }) {
  if (!inPath || !fs.existsSync(inPath)) {
    return { ok: false, error: "未找到要导入的文件", added: 0, updated: 0, skipped: 0, trashSynced: 0, categoriesUpdated: 0 };
  }
  const ext = path.extname(inPath).toLowerCase();
  if (ext === ".md" || ext === ".markdown") {
    return importMarkdownFile({ storePath, inPath, mode });
  }
  if (ext === ".json") {
    return importJsonFile({ storePath, inPath, mode });
  }
  const head = fs.readFileSync(inPath, "utf8").trimStart();
  if (head.startsWith("{") || head.startsWith("[")) {
    return importJsonFile({ storePath, inPath, mode });
  }
  return importMarkdownFile({ storePath, inPath, mode });
}

export function exportMarkdownFile(store, outPath = null) {
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
  const dest = outPath || path.join(os.homedir(), "Downloads", `herdr-prompts-${stamp}.md`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, formatExportMarkdown(store), "utf8");
  return dest;
}

function parseCliArgs(argv) {
  const args = { cmd: argv[0] || "load", store: DEFAULT_STORE_PATH, out: null, inFile: null, inFiles: [], mode: null, expectedRev: null };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--store" && argv[i + 1]) args.store = argv[++i];
    else if (argv[i] === "--out" && argv[i + 1]) args.out = argv[++i];
    else if (argv[i] === "--in" && argv[i + 1]) args.inFiles.push(args.inFile = argv[++i]);
    else if (argv[i] === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (argv[i] === "--expected-rev" && argv[i + 1] != null) {
      const n = Number(argv[++i]);
      if (Number.isSafeInteger(n) && n >= 0) args.expectedRev = n;
    }
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.cmd === "load") {
    const res = await loadOrSeedStore({ storePath: args.store });
    process.stdout.write(JSON.stringify(res));
    return;
  }
  if (args.cmd === "save") {
    let raw = "";
    try {
      // The panel sends a large library in parts.
      raw = args.inFile ? args.inFiles.map((f) => fs.readFileSync(f, "utf8")).join("") : fs.readFileSync(0, "utf8");
    } finally {
      for (const f of args.inFiles) {
        try { fs.unlinkSync(f); } catch {}
      }
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) { throw new Error(`Invalid prompt store payload: ${e?.message ?? e}`); }
    if (args.expectedRev !== null) {
      const res = saveStoreAtomic(args.store, parsed, { expectedRevision: args.expectedRev });
      if (!res.ok) {
        process.stdout.write(JSON.stringify({
          ok: false,
          conflict: true,
          expectedRevision: res.expectedRevision,
          revision: res.actualRevision,
          store: res.store,
        }));
        return;
      }
      process.stdout.write(JSON.stringify({ ok: true, revision: res.revision, updatedAt: res.store.updatedAt }));
      return;
    }
    const saved = saveStoreAtomic(args.store, parsed);
    process.stdout.write(JSON.stringify({ ok: true, revision: saved.revision, updatedAt: saved.updatedAt }));
    return;
  }
  if (args.cmd === "import-json") {
    const res = await importJsonFile({ storePath: args.store, inPath: args.inFile, mode: args.mode || "merge" });
    process.stdout.write(JSON.stringify(res));
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (args.cmd === "import-md") {
    const res = await importMarkdownFile({ storePath: args.store, inPath: args.inFile, mode: args.mode || "align" });
    process.stdout.write(JSON.stringify(res));
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (args.cmd === "import-file") {
    const res = await importFile({ storePath: args.store, inPath: args.inFile, mode: args.mode || "align" });
    process.stdout.write(JSON.stringify(res));
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (args.cmd === "export-json") {
    const { store } = await loadOrSeedStore({ storePath: args.store });
    const outPath = exportJsonFile(store, args.out);
    const active = store.prompts.filter((p) => !p.archived).length;
    const archived = store.prompts.length - active;
    process.stdout.write(JSON.stringify({ ok: true, path: outPath, stats: { active, archived, trash: store.trash.length, categories: store.categories.length } }));
    return;
  }
  if (args.cmd === "export-md") {
    const { store } = await loadOrSeedStore({ storePath: args.store });
    const outPath = exportMarkdownFile(store, args.out);
    const active = store.prompts.filter((p) => !p.archived).length;
    const archived = store.prompts.length - active;
    process.stdout.write(JSON.stringify({ ok: true, path: outPath, stats: { active, archived, trash: store.trash.length, categories: store.categories.length } }));
    return;
  }
  process.stdout.write(JSON.stringify({ ok: false, error: `Unknown command: ${args.cmd}` }));
  process.exitCode = 1;
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    process.stdout.write(JSON.stringify({ ok: false, error: String(e?.message ?? e) }));
    process.exitCode = 1;
  });
}
