import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { auditRepo, evaluateRatchet } from "../scripts/repo-ai-audit.mjs";

const CLI_PATH = fileURLToPath(new URL("../scripts/repo-ai-audit.mjs", import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(CLI_PATH), "..");

test("AUDIT1: repo-ai-audit.mjs runs cleanly on git-herdr-workbench in <1000ms with 0 oversized docs and 0 orphan tests", () => {
  const report = auditRepo(REPO_ROOT);
  assert.ok(report.elapsedMs < 1000, `audit took ${report.elapsedMs}ms`);
  assert.equal(report.docs.oversizedError, 0);
  assert.equal(report.docs.oversizedWarn, 0);
  assert.equal(report.tests.orphanCount, 0, `unexpected orphan tests: ${report.tests.orphanTests.join(", ")}`);
  assert.ok(report.docs.files.some((d) => d.path === "AGENTS.md"));
});

test("AUDIT2: detects oversized AGENTS.md, suppressions, TODO/HACK, silent catches, duplicate names, and orphan tests", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-audit-fixture-"));
  try {
    fs.mkdirSync(path.join(tmp, "src", "a"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src", "b"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests", "nested"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "dist"), { recursive: true });

    // Oversized AGENTS.md (>32KB)
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "# Rules\n" + "x".repeat(33000), "utf8");
    // Duplicate filename + suppressions + TODO + non-benign silent catch + benign unlink cleanup catch
    fs.writeFileSync(path.join(tmp, "src", "a", "helper.js"), [
      "// eslint-disable-next-line no-unused-vars",
      "// TODO: clean up workaround",
      "export function bad(raw) { try { return JSON.parse(raw); } catch {} }",
      "export function benign(p) { try { fs.unlinkSync(p); } catch {} }",
    ].join("\n"), "utf8");
    fs.writeFileSync(path.join(tmp, "src", "b", "helper.js"), "export const x = 1;\n", "utf8");
    // Noise file
    fs.writeFileSync(path.join(tmp, "dist", "bundle.min.js"), "console.log(1);".repeat(200), "utf8");
    // Ignored linked worktree checkout must not pollute metrics or orphan test counts
    fs.mkdirSync(path.join(tmp, ".claude", "worktrees", "wt1", "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".claude", "worktrees", "wt1", "tests", "wt-orphan.test.mjs"), "export {};\n", "utf8");
    // Orphan nested test not referenced anywhere
    fs.writeFileSync(path.join(tmp, "tests", "nested", "orphan.test.mjs"), "export {};\n", "utf8");

    const report = auditRepo(tmp);
    assert.equal(report.docs.oversizedError, 1);
    assert.equal(report.weeding.suppressionsCount, 1);
    assert.equal(report.weeding.todoMarkersCount, 1);
    assert.equal(report.weeding.silentCatchesCount, 1, "must flag JSON.parse silent catch and skip benign unlinkSync cleanup");
    assert.equal(report.noise.duplicateFilenames.length, 1);
    assert.equal(report.noise.duplicateFilenames[0].name, "helper.js");
    assert.equal(report.tests.orphanCount, 1);
    assert.ok(report.noise.noiseRatioPct > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AUDIT3: Ratchet mode passes when metrics stay <= baseline and exits non-zero when any metric regresses", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-audit-ratchet-"));
  const baselinePath = path.join(tmp, "ratchet.json");
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "# Small\n", "utf8");
    fs.writeFileSync(path.join(tmp, "src", "app.js"), "// TODO: legacy\nexport const a = 1;\n", "utf8");

    // Freeze baseline via CLI
    execFileSync(process.execPath, [CLI_PATH, "--root", tmp, "--update-ratchet", baselinePath], { encoding: "utf8" });
    // Verify pass at baseline
    const passOut = execFileSync(process.execPath, [CLI_PATH, "--root", tmp, "--ratchet", baselinePath, "--json"], { encoding: "utf8" });
    const passJson = JSON.parse(passOut);
    assert.equal(passJson.ratchet.ok, true);

    // Introduce 1 new suppression -> ratchet MUST fail
    fs.writeFileSync(path.join(tmp, "src", "app.js"), "// TODO: legacy\n// eslint-disable-next-line\nexport const a = 1;\n", "utf8");
    const r = evaluateRatchet(auditRepo(tmp), JSON.parse(fs.readFileSync(baselinePath, "utf8")));
    assert.equal(r.ok, false);
    assert.equal(r.regressions[0].metric, "suppressions");
    assert.throws(() => {
      execFileSync(process.execPath, [CLI_PATH, "--root", tmp, "--ratchet", baselinePath], { encoding: "utf8" });
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
