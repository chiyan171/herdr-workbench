// Property tests for Agents rows: the session's title leads, scope follows muted, never repeated.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { base, tidyTitle } from "../overlay/mods/mark-agents-unread/row-label.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = fs.readFileSync(path.join(REPO, "overlay/mods/mark-agents-unread/main.js"), "utf8");

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const SEPS = [" - ", " | ", " · ", " — ", " – "];
const WORDS = ["records", "日常琐事", "git-herdr-workbench", "修复故障", "Clash Verge", "a-b", "x|y", "工作区", "Fix", "π"];

test("RL1: tidyTitle drops only a separated tail that repeats a known name, and nothing else (4000 cases)", () => {
  const rng = makeRng(2026121901);
  const pick = (xs) => xs[Math.floor(rng() * xs.length)];
  for (let i = 0; i < 4000; i++) {
    const head = Array.from({ length: 1 + Math.floor(rng() * 3) }, () => pick(WORDS)).join(pick([" ", "", "-"]));
    const tails = Array.from({ length: Math.floor(rng() * 3) }, () => pick(WORDS));
    const title = head + tails.map((w) => pick(SEPS) + (rng() < 0.3 ? w.toUpperCase() : w)).join("");
    const repeats = Array.from({ length: Math.floor(rng() * 3) }, () => pick([...WORDS, "", null, undefined, "  records  "]));
    const out = tidyTitle(title, repeats);
    assert.ok(out.length > 0, "a title never disappears");
    assert.ok(title.startsWith(out), "only a tail goes");
    assert.equal(tidyTitle(out, repeats), out, "idempotent");
    const known = new Set(repeats.map((r) => String(r ?? "").trim().toLowerCase()).filter(Boolean));
    const m = /^(.*\S)\s+[-|·—–]\s+(.*\S)$/u.exec(out);
    assert.ok(!m || !known.has(m[2].trim().toLowerCase()), "no known tail left");
    if (!known.size) assert.equal(out, title.trim(), "nothing known, nothing dropped");
  }
});

test("RL2: real titles from the list read cleanly; hyphenated names stay whole", () => {
  assert.equal(tidyTitle("按活跃度克隆并修复故障 - records", ["日常琐事", "records"]), "按活跃度克隆并修复故障");
  assert.equal(tidyTitle("用户表示没理解请求澄清 - git-herdr-workbench", ["git-herdr-workbench", "git-herdr-workbench"]), "用户表示没理解请求澄清");
  assert.equal(tidyTitle("检查 Clash Verge 专线状态 | records", ["软件和环境配置相关", "records"]), "检查 Clash Verge 专线状态");
  assert.equal(tidyTitle("GitLab Repository Integration Setup", ["Git_lynx_ocr", "Git_lynx_ocr"]), "GitLab Repository Integration Setup");
  assert.equal(tidyTitle("fix git-herdr-workbench", ["workbench", "herdr-workbench"]), "fix git-herdr-workbench");
  assert.equal(tidyTitle("records", ["records"]), "records", "a bare name stays");
  assert.equal(tidyTitle(" - records", ["records"]), "- records", "no empty head");
});

test("RL3: base() is the last folder for / and \\ paths", () => {
  const rng = makeRng(2026121902);
  for (let i = 0; i < 2000; i++) {
    const parts = Array.from({ length: 1 + Math.floor(rng() * 4) }, (_, k) => `d${k}${Math.floor(rng() * 99)}`);
    const sep = rng() < 0.5 ? "/" : "\\";
    const p = (rng() < 0.5 ? sep : "") + parts.join(sep) + (rng() < 0.3 ? sep : "");
    assert.equal(base(p), parts.at(-1));
  }
  assert.equal(base(null), "");
  assert.equal(base("~/records"), "records");
});

test("RL4: rows read title, host, space, time; space is muted only without a header; title never capped", () => {
  const row = src.slice(src.indexOf("const row = (a, i, subs"), src.indexOf("// A group's header, as sheet-side draws it"));
  assert.match(row, /const scoped = full && Boolean\(a\.space_name\) && more != null;/);
  assert.match(row, /tidyTitle\(own, \[a\.space_name, base\(cwdOf\.get\(a\.pane\)\)\]\)/);
  assert.match(row, /div\(\)\.flex_1\(\)\.min_w\(0\)\.truncate\(\)\.text_color\(idle \? t\.muted : t\.foreground\)\.child\(shownName\)/);
  assert.match(row, /\.when\(scoped, el => el\.child\(div\(\)\.flex_none\(\)\.max_w\(\d+\)\.truncate\(\)\.text_size\(11\)\.text_color\(t\.dim\)\.child\(shownScope\)\)\)/);
  assert.ok(!row.includes("max_w(130)") && !row.includes("`· ${shownMore}`"), "the old 'space · title' line is gone");
  assert.ok(row.indexOf(".child(shownName)") < row.indexOf("hostChip(machine,"), "title before host");
  assert.ok(row.indexOf("hostChip(machine,") < row.indexOf(".child(shownScope)"), "host before space: spaces line up beside the time");
  // The hover tip keeps the untouched title.
  assert.match(row, /const tip = \[[^\n]*shownMore[^\n]*\]/);
  assert.match(row, /const shownMore = hidden && more \? alias\.label\(more, a\.program\?\.name\) : more;/);
  // One pane snapshot per render (instant-open): cwd comes from the same read as the lead panes.
  assert.equal((src.match(/\bpanes\(\)/g) ?? []).length, 1);
});
