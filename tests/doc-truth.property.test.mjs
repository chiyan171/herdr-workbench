// LINT-DOC-2: claims docs make about checks are themselves checked, so prose can't drift from code.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { citedInvariantIds, missingInvariantIds, PROTECTED_INVARIANT_IDS } from "../scripts/lint-invariants.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("DOC1: cited ranges and LINT IDs expand exactly; bare short IDs in prose are not claims (800 docs)", () => {
  const rng = makeRng(20261219);
  for (let i = 0; i < 800; i++) {
    const want = new Set();
    const parts = [];
    for (let k = 0; k < 4; k++) {
      const lo = 1 + Math.floor(rng() * 20), hi = lo + Math.floor(rng() * 6);
      const kind = Math.floor(rng() * 4);
      if (kind === 0) { parts.push(`LINT-PERF-${lo}..${hi}`); for (let n = lo; n <= hi; n++) want.add(`LINT-PERF-${n}`); }
      else if (kind === 1) { parts.push(`FW${lo}..FW${hi}`); for (let n = lo; n <= hi; n++) want.add(`FW${n}`); }
      else if (kind === 2) { parts.push(`LINT-RC${lo}`); want.add(`LINT-RC${lo}`); }
      else parts.push(`see DV${lo} later`);
    }
    assert.deepEqual(new Set(citedInvariantIds(`Rules: ${parts.join(", ")}.`)), want, parts.join(", "));
  }
});

test("DOC2: removing any protected guard from the sources is reported, and the repo has all of them", () => {
  const sources = [fs.readFileSync(path.join(ROOT, "scripts/lint-invariants.mjs"), "utf8")];
  for (const f of fs.readdirSync(path.join(ROOT, "tests"))) if (f.endsWith(".mjs") && f !== "doc-truth.property.test.mjs") sources.push(fs.readFileSync(path.join(ROOT, "tests", f), "utf8"));
  assert.deepEqual(missingInvariantIds(PROTECTED_INVARIANT_IDS, sources), []);
  for (const id of PROTECTED_INVARIANT_IDS) {
    // Delete every definition of this one ID (DV1 must not survive as a prefix of DV10/DV11).
    const re = new RegExp(`${id.replace(/-/g, "\\-")}(?![0-9])`, "g");
    const stripped = sources.map((s) => s.replace(re, "GONE"));
    assert.deepEqual(missingInvariantIds(PROTECTED_INVARIANT_IDS, stripped), [id], id);
  }
});

test("DOC3: the lint fails on a doc citing a missing check, a wrong mod count, or a hardcoded test count", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-doc3-")));
  try {
    fs.cpSync(path.join(ROOT, "scripts"), path.join(tmp, "scripts"), { recursive: true });
    fs.symlinkSync(path.join(ROOT, "overlay"), path.join(tmp, "overlay"), "dir");
    fs.symlinkSync(path.join(ROOT, "tests"), path.join(tmp, "tests"), "dir");
    const lint = () => {
      try { execFileSync(process.execPath, [path.join(tmp, "scripts/lint-invariants.mjs")], { stdio: "pipe" }); return ""; }
      catch (e) { return String(e.stderr); }
    };
    const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    fs.writeFileSync(path.join(tmp, "README.md"), readme);
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "Never regress LINT-PERF-1..5.\n");
    assert.doesNotMatch(lint(), /LINT-DOC-2/, "the real docs pass");
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "Never regress LINT-PERF-1..5 and LINT-GHOST-1.\n");
    assert.match(lint(), /AGENTS\.md cites LINT-GHOST-1/);
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "ok\n");
    fs.writeFileSync(path.join(tmp, "README.md"), readme.replace(/\d+ 个 Mod/, "99 个 Mod"));
    assert.match(lint(), /README says 99 mods/);
    fs.writeFileSync(path.join(tmp, "README.md"), `${readme}\n# 全部 460 项属性测试\n`);
    assert.match(lint(), /hardcodes a test count/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
