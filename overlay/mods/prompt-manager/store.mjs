#!/usr/bin/env node
// Local JSON persistence & read-only Magpie Prompt Library SQLite importer for prompt-manager.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CATEGORIES,
  formatExportMarkdown,
  mergeImportedStore,
  normalizeCategory,
  normalizePrompt,
  normalizeStore,
} from "./core.js";

export const DEFAULT_STORE_PATH = path.join(os.homedir(), ".config", "herdr-app", "data", "prompt-manager", "prompts.json");
export const DEFAULT_MAGPIE_DB = path.join(os.homedir(), ".config", "magpie", "artifacts", "wlfkazqruz36xvz5fklnhzv6l4", "data.db");

function querySqliteDocsReadOnly(dbPath) {
  // Prefer sqlite3 CLI in strict -readonly mode (zero experimental warnings, zero WAL lock risk).
  try {
    const out = execFileSync("sqlite3", ["-readonly", "-json", dbPath, "SELECT path, coll, body FROM docs ORDER BY path;"], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const parsed = JSON.parse(out || "[]");
    if (Array.isArray(parsed)) return parsed;
  } catch {}
  return null;
}

export async function readMagpiePromptDb(dbPath = DEFAULT_MAGPIE_DB) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let rows = querySqliteDocsReadOnly(dbPath);
  if (!rows) {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        rows = db.prepare("SELECT path, coll, body FROM docs ORDER BY path").all();
      } finally {
        db.close();
      }
    } catch {
      return null;
    }
  }

  let categories = [...DEFAULT_CATEGORIES];
  let nextPromptNum = 1;
  let nextPrincipleNum = 1;
  const prompts = [];

  for (const row of rows) {
    let body;
    try { body = JSON.parse(row.body); } catch { continue; }
    if (row.path === "meta/schema") {
      if (Array.isArray(body.categories) && body.categories.length) {
        const mapped = body.categories.map(normalizeCategory).filter(Boolean);
        if (mapped.length) categories = mapped;
      }
      if (Number(body.next_prompt_num) > nextPromptNum) nextPromptNum = Number(body.next_prompt_num);
      if (Number(body.next_principle_num) > nextPrincipleNum) nextPrincipleNum = Number(body.next_principle_num);
    } else if (row.coll === "prompts" || String(row.path).startsWith("prompts/")) {
      const np = normalizePrompt({ ...body, kind: "prompt" }, "general");
      if (np) prompts.push(np);
    } else if (row.coll === "principles" || String(row.path).startsWith("principles/")) {
      const composedBody = [body.insight, body.quote].map((s) => String(s ?? "").trim()).filter(Boolean).join("\n\n");
      const relNote = Array.isArray(body.related_prompts) && body.related_prompts.length
        ? `关联 Prompt：${body.related_prompts.join(", ")}`
        : "";
      const np = normalizePrompt({
        ...body,
        kind: "principle",
        prompt: composedBody || body.prompt || body.summary || body.principle || body.detail || body.title || "",
        dont_use_when: body.dont_use_when || body.watchout || "",
        notes: body.notes || relNote,
        category: body.category || "governance",
      }, "governance");
      if (np) prompts.push(np);
    }
  }

  return normalizeStore({
    version: 1,
    categories,
    prompts,
    trash: [],
    nextPromptNum,
    nextPrincipleNum,
    updatedAt: new Date().toISOString(),
  });
}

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

export async function loadOrSeedStore({ storePath = DEFAULT_STORE_PATH, magpieDbPath = DEFAULT_MAGPIE_DB } = {}) {
  if (fs.existsSync(storePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(storePath, "utf8"));
      return { ok: true, store: normalizeStore(raw), autoImported: null };
    } catch {
      // Fallback to backup if primary was corrupted
      if (fs.existsSync(`${storePath}.bak`)) {
        const bak = JSON.parse(fs.readFileSync(`${storePath}.bak`, "utf8"));
        return { ok: true, store: normalizeStore(bak), autoImported: null };
      }
    }
  }
  const magpieStore = await readMagpiePromptDb(magpieDbPath);
  if (magpieStore && magpieStore.prompts.length > 0) {
    const saved = saveStoreAtomic(storePath, magpieStore);
    const promptCount = saved.prompts.filter((p) => p.kind === "prompt").length;
    const principleCount = saved.prompts.filter((p) => p.kind === "principle").length;
    return {
      ok: true,
      store: saved,
      autoImported: { prompts: promptCount, principles: principleCount, categories: saved.categories.length },
    };
  }
  const empty = saveStoreAtomic(storePath, normalizeStore({}));
  return { ok: true, store: empty, autoImported: null };
}

export async function syncFromMagpie({ storePath = DEFAULT_STORE_PATH, magpieDbPath = DEFAULT_MAGPIE_DB } = {}) {
  const curRes = await loadOrSeedStore({ storePath, magpieDbPath });
  const magpieStore = await readMagpiePromptDb(magpieDbPath);
  if (!magpieStore) {
    return { ok: false, error: "未找到本机 Magpie 常用 Prompt 库数据库", store: curRes.store, added: 0, updated: 0, skipped: 0 };
  }
  const merged = mergeImportedStore(curRes.store, magpieStore);
  const saved = (merged.added > 0 || merged.updated > 0) ? saveStoreAtomic(storePath, merged.store) : curRes.store;
  return { ok: true, store: saved, added: merged.added, updated: merged.updated, skipped: merged.skipped };
}

export function exportMarkdownFile(store, outPath = null) {
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
  const dest = outPath || path.join(os.homedir(), "Downloads", `herdr-prompts-${stamp}.md`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, formatExportMarkdown(store), "utf8");
  return dest;
}

function parseCliArgs(argv) {
  const args = { cmd: argv[0] || "load", store: DEFAULT_STORE_PATH, magpieDb: DEFAULT_MAGPIE_DB, out: null, inFile: null };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--store" && argv[i + 1]) args.store = argv[++i];
    else if (argv[i] === "--magpie-db" && argv[i + 1]) args.magpieDb = argv[++i];
    else if (argv[i] === "--out" && argv[i + 1]) args.out = argv[++i];
    else if (argv[i] === "--in" && argv[i + 1]) args.inFile = argv[++i];
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.cmd === "load") {
    const res = await loadOrSeedStore({ storePath: args.store, magpieDbPath: args.magpieDb });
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
    const parsed = JSON.parse(raw);
    const saved = saveStoreAtomic(args.store, parsed);
    process.stdout.write(JSON.stringify({ ok: true, updatedAt: saved.updatedAt }));
    return;
  }
  if (args.cmd === "sync-magpie") {
    const res = await syncFromMagpie({ storePath: args.store, magpieDbPath: args.magpieDb });
    process.stdout.write(JSON.stringify(res));
    return;
  }
  if (args.cmd === "export-md") {
    const { store } = await loadOrSeedStore({ storePath: args.store, magpieDbPath: args.magpieDb });
    const outPath = exportMarkdownFile(store, args.out);
    process.stdout.write(JSON.stringify({ ok: true, path: outPath }));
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
