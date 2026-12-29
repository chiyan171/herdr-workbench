#!/usr/bin/env node
import { spawnSync } from "node:child_process";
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
const TEXT_EXT = /\.(js|mjs|cjs|json|md|sh|ps1|swift|py|yml|yaml|txt|svg|css|html|jxa)$/i;

const violations = [];

function scanFile(rel) {
  const name = path.posix.basename(rel);
  if (rel === "scripts/check-privacy.mjs") return;
  const full = path.join(repoRoot, rel);
  // Git also lists a tracked file that is deleted here. For a symlink, git commits its target path text, never the target's contents.
  const st = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!st) return;
  let lines;
  if (st.isSymbolicLink()) {
    lines = fs.readlinkSync(full, "utf8").split("\n");
  } else {
    if (/\.svg$/i.test(name) && !rel.startsWith("docs/")) return;
    if (!TEXT_EXT.test(name) && name !== "LICENSE") return;
    if (!st.isFile() || st.size > 2_000_000) return;
    lines = fs.readFileSync(full, "utf8").split("\n");
  }
  lines.forEach((line, idx) => {
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      const m = line.match(rule.re);
      if (m) {
        violations.push({
          file: rel,
          line: idx + 1,
          rule: rule.name,
        });
      }
    }
  });
}

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else scanFile(path.relative(repoRoot, full).split(path.sep).join("/"));
  }
}

/** The files git has or would take with `git add`, or null where this is not the root of a repository or git does not say. */
function gitFiles() {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: repoRoot, encoding: "utf8", timeout: 10000 });
  if (top.status !== 0 || fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(repoRoot)) return null;
  const ls = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 1 << 26, timeout: 15000 });
  return ls.status === 0 ? new Set(ls.stdout.split("\0").filter(Boolean)) : null; // a file in a merge conflict is listed once per side
}

const files = gitFiles();
if (files) files.forEach((rel) => scanFile(rel));
else walk(repoRoot);

if (violations.length > 0) {
  console.error(`[PRIVACY GATE FAILED] Found ${violations.length} violation(s):`);
  for (const v of violations.slice(0, 50)) {
    console.error(`  - ${v.file}:${v.line} [${v.rule}]`);
  }
  process.exit(1);
}

console.log("[PRIVACY GATE PASS] 0 PII / company / secret violations across repository.");
