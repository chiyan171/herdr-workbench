#!/usr/bin/env node
// Pure local JSON persistence + portable JSON/Markdown import & export for prompt-manager.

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

export function saveStoreAtomic(storePath, store) {
  const normalized = normalizeStore(store);
  const dir = path.dirname(storePath);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(storePath)) {
    try { fs.copyFileSync(storePath, `${storePath}.bak`); } catch {}
  }
  const tmp = `${storePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, storePath);
  return normalized;
}

export async function loadOrSeedStore({ storePath = DEFAULT_STORE_PATH, seedStarter = true } = {}) {
  if (fs.existsSync(storePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(storePath, "utf8"));
      return { ok: true, store: normalizeStore(raw), autoImported: null };
    } catch {
      // Fallback to backup if primary was corrupted
      if (fs.existsSync(`${storePath}.bak`)) {
        try {
          const bak = JSON.parse(fs.readFileSync(`${storePath}.bak`, "utf8"));
          return { ok: true, store: normalizeStore(bak), autoImported: null };
        } catch {}
      }
    }
  }
  if (seedStarter && fs.existsSync(STARTER_STORE_PATH)) {
    try {
      const starterRaw = JSON.parse(fs.readFileSync(STARTER_STORE_PATH, "utf8"));
      const seeded = saveStoreAtomic(storePath, normalizeStore(starterRaw));
      return { ok: true, store: seeded, autoImported: { source: "starter", count: seeded.prompts.length } };
    } catch {}
  }
  const empty = saveStoreAtomic(storePath, normalizeStore({}));
  return { ok: true, store: empty, autoImported: null };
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
    return { ok: true, store: normalizeStore({ prompts: parsed }) };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "JSON 格式无效：顶层必须为对象或数组" };
  }
  const hasStoreShape = Array.isArray(parsed.prompts) || Array.isArray(parsed.trash) || Array.isArray(parsed.categories);
  if (!hasStoreShape) {
    return { ok: false, error: "JSON 缺少 prompts / categories / trash 字段，不是有效的 Prompt 备份" };
  }
  return { ok: true, store: normalizeStore(parsed) };
}

export async function importJsonFile({ storePath = DEFAULT_STORE_PATH, inPath, mode = "merge" }) {
  if (!inPath || !fs.existsSync(inPath)) {
    return { ok: false, error: "未找到要导入的 JSON 文件", added: 0, updated: 0, skipped: 0, trashSynced: 0, categoriesUpdated: 0 };
  }
  const parsedRes = parseJsonStorePayload(fs.readFileSync(inPath, "utf8"));
  if (!parsedRes.ok) {
    return { ok: false, error: parsedRes.error, added: 0, updated: 0, skipped: 0, trashSynced: 0, categoriesUpdated: 0 };
  }
  const curRes = await loadOrSeedStore({ storePath });
  const merged = mergeImportedStore(curRes.store, parsedRes.store, { mode });
  const hasChanges = merged.added > 0 || merged.updated > 0 || merged.trashSynced > 0 || merged.categoriesUpdated > 0;
  const saved = hasChanges ? saveStoreAtomic(storePath, merged.store) : curRes.store;
  return {
    ok: true,
    format: "json",
    mode,
    store: saved,
    added: merged.added,
    updated: merged.updated,
    skipped: merged.skipped,
    trashSynced: merged.trashSynced,
    categoriesUpdated: merged.categoriesUpdated,
  };
}

export async function importMarkdownFile({ storePath = DEFAULT_STORE_PATH, inPath, mode = "align" }) {
  if (!inPath || !fs.existsSync(inPath)) {
    return { ok: false, error: "未找到要导入的 Markdown 文件", added: 0, updated: 0, skipped: 0, trashSynced: 0, categoriesUpdated: 0 };
  }
  const parsedRes = parseImportMarkdown(fs.readFileSync(inPath, "utf8"));
  if (!parsedRes.ok) {
    return { ok: false, error: parsedRes.error, added: 0, updated: 0, skipped: 0, trashSynced: 0, categoriesUpdated: 0 };
  }
  const curRes = await loadOrSeedStore({ storePath });
  const merged = mergeImportedStore(curRes.store, parsedRes.store, { mode });
  const hasChanges = merged.added > 0 || merged.updated > 0 || merged.trashSynced > 0 || merged.categoriesUpdated > 0;
  const saved = hasChanges ? saveStoreAtomic(storePath, merged.store) : curRes.store;
  return {
    ok: true,
    format: parsedRes.format,
    mode,
    store: saved,
    added: merged.added,
    updated: merged.updated,
    skipped: merged.skipped,
    trashSynced: merged.trashSynced,
    categoriesUpdated: merged.categoriesUpdated,
  };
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
  const args = { cmd: argv[0] || "load", store: DEFAULT_STORE_PATH, out: null, inFile: null, mode: null };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--store" && argv[i + 1]) args.store = argv[++i];
    else if (argv[i] === "--out" && argv[i + 1]) args.out = argv[++i];
    else if (argv[i] === "--in" && argv[i + 1]) args.inFile = argv[++i];
    else if (argv[i] === "--mode" && argv[i + 1]) args.mode = argv[++i];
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
      raw = args.inFile ? fs.readFileSync(args.inFile, "utf8") : fs.readFileSync(0, "utf8");
    } finally {
      if (args.inFile) {
        try { fs.unlinkSync(args.inFile); } catch {}
      }
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) { throw new Error(`Invalid prompt store payload: ${e?.message ?? e}`); }
    const saved = saveStoreAtomic(args.store, parsed);
    process.stdout.write(JSON.stringify({ ok: true, updatedAt: saved.updatedAt }));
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    process.stdout.write(JSON.stringify({ ok: false, error: String(e?.message ?? e) }));
    process.exitCode = 1;
  });
}
