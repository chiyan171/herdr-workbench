#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Strictly block personal usernames, company identifiers, internal hostnames, LAN IPs, and secrets.
const RULES = [
  { name: "hardcoded-user-path", re: /\/Users\/(?!me\b|test\b|<)/g },
  { name: "personal-name", re: /\bluozhipeng\b/gi },
  { name: "company-identifier", re: /\b(kdan|kdanmobile|compdf|lynxpdf|docslight|pdfreaderpro|pdf-xchange)\b/gi },
  { name: "internal-hostname", re: /\b(tw-1222|tw-2222)\b/gi },
  { name: "private-local-dir", re: /(个人工作站|记录_Backup)/g },
  { name: "private-lan-ip", re: /\b(192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g },
  { name: "secret-token", re: /\b(sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9-]{15,}|AIza[A-Za-z0-9_-]{30,})\b/g },
];

const IGNORE_DIRS = new Set([".git", "node_modules"]);
const TEXT_EXT = /\.(js|mjs|cjs|json|md|sh|yml|yaml|txt|svg|css|html|jxa)$/i;

const violations = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    const rel = path.relative(repoRoot, full);
    if (rel === "scripts/check-privacy.mjs") continue;
    if (/\.svg$/i.test(entry.name)) continue;
    if (!TEXT_EXT.test(entry.name) && entry.name !== "LICENSE") continue;
    const st = fs.statSync(full);
    if (st.size > 2_000_000) continue;
    const lines = fs.readFileSync(full, "utf8").split("\n");
    lines.forEach((line, idx) => {
      for (const rule of RULES) {
        rule.re.lastIndex = 0;
        const m = line.match(rule.re);
        if (m) {
          violations.push({
            file: rel,
            line: idx + 1,
            rule: rule.name,
            matches: [...new Set(m)],
            snippet: line.trim().slice(0, 110),
          });
        }
      }
    });
  }
}

walk(repoRoot);

if (violations.length > 0) {
  console.error(`[PRIVACY GATE FAILED] Found ${violations.length} violation(s):`);
  for (const v of violations.slice(0, 50)) {
    console.error(`  - ${v.file}:${v.line} [${v.rule}] ${v.matches.join(", ")} -> ${v.snippet}`);
  }
  process.exit(1);
}

console.log("[PRIVACY GATE PASS] 0 PII / company / secret violations across repository.");
