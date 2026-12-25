// Executable CI contract tests replacing prose documentation claims across the repository.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DOC_CATEGORIES, DOCVIEW_EXT, IGNORE_DIRS } from "../overlay/mods/file-explorer/docs.js";
import { CAT_IDS as IDX_CAT_IDS, EXT_TO_CI as IDX_EXT_TO_CI, IGNORE_DIRS as IDX_IGNORE_DIRS } from "../overlay/mods/file-explorer/doc-index.mjs";
import { DOCVIEW_EXT as LINK_DOCVIEW_EXT } from "../overlay/mods/docview/link-router.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODS_DIR = path.join(REPO_ROOT, "overlay", "mods");

function listModDirs() {
  return fs.readdirSync(MODS_DIR)
    .filter((d) => fs.statSync(path.join(MODS_DIR, d)).isDirectory())
    .sort();
}

function sha256File(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

// RC1: Every mod has valid mod.json, valid JS/MJS syntax, and zero ../ cross-mod imports (QuickJS sandbox invariant)
test("RC1: every mod has valid mod.json, valid JS/MJS syntax, and zero cross-mod ../ imports", () => {
  const mods = listModDirs();
  assert.ok(mods.length > 0, "must have at least one mod");
  for (const m of mods) {
    const dir = path.join(MODS_DIR, m);
    const modJsonPath = path.join(dir, "mod.json");
    assert.ok(fs.existsSync(modJsonPath), `${m}/mod.json missing`);
    const mj = JSON.parse(fs.readFileSync(modJsonPath, "utf8"));
    assert.equal(typeof mj, "object", `${m}/mod.json must be object`);
    for (const f of fs.readdirSync(dir)) {
      if (!/\.(js|mjs)$/.test(f)) continue;
      const full = path.join(dir, f);
      execFileSync(process.execPath, ["--check", full], { stdio: "pipe" });
      const src = fs.readFileSync(full, "utf8");
      const cross = [...src.matchAll(/from\s+["'](\.\.[^"']+)["']/g)].map((x) => x[1]);
      assert.deepEqual(cross, [], `${m}/${f} must not use cross-mod relative imports: ${cross.join(", ")}`);
    }
  }
});

// RC2: Byte-identical parity across all shared helper copies duplicated due to Herdr per-mod isolation
test("RC2: duplicated helper files across mods remain byte-identical (zero silent drift)", () => {
  const sharedGroups = {
    "agent-targets.js": ["git-diff", "git-panel"],
    "alias.js": ["agent-usage", "back-and-forward", "hide-names", "mark-agents-unread", "pane-names", "side-names", "spaces-sidebar", "tabs-names", "toast-names"],
    "shortcut.js": ["file-editor", "file-explorer", "mark-agents-unread", "spaces-sidebar"],
    "app-config.js": ["file-explorer", "powertools-settings", "project-search", "spaces-sidebar"],
    "external-apps.js": ["file-explorer", "project-search", "spaces-sidebar"],
    "fieldkeys.js": ["file-editor", "go-to-file", "project-search"],
    "markdown-normalize.js": ["docview", "file-editor"],
    "remote.js": ["file-editor", "project-search"],
    "git-guard.js": ["git-diff", "git-panel"],
    "lib.js": ["hopback", "hopback-continue"],
    "link-router.js": ["docview", "editor-links", "file-editor", "git-panel", "web-viewer"],
    "models.js": ["git-panel", "scheduler"],
    "platform-runtime.js": [
      "agent-orchestrator", "agent-usage", "browser-annotator", "docview", "editor-links",
      "file-editor", "file-explorer", "git-diff", "git-panel", "go-to-file",
      "pane-names", "powertools-settings", "project-search", "prompt-manager", "scheduler", "session-manager",
    ],
    "sidebar.js": ["side-names", "tabs-names"],
    "tab-tools.js": ["pane-names", "tabs-names"],
    "turn-ask.js": ["agent-orchestrator", "git-diff"],
    "worktree-loss.js": ["agent-orchestrator", "git-panel"],
  };
  for (const [file, mods] of Object.entries(sharedGroups)) {
    const hashes = new Map();
    for (const m of mods) {
      const p = path.join(MODS_DIR, m, file);
      assert.ok(fs.existsSync(p), `expected ${m}/${file}`);
      hashes.set(m, sha256File(p));
    }
    const unique = new Set(hashes.values());
    assert.equal(unique.size, 1, `${file} drifted across mods: ${JSON.stringify(Object.fromEntries(hashes))}`);
  }
});

// RC3: Single-source extension & ignore-dir parity across file-explorer/docs.js, doc-index.mjs, and link-router.js
test("RC3: docs.js, doc-index.mjs, and link-router.js share identical extension & ignore tables", () => {
  assert.deepEqual([...IDX_IGNORE_DIRS].sort(), [...IGNORE_DIRS].sort());
  const expectedExts = new Map();
  for (const c of DOC_CATEGORIES) {
    if (!c.exts) continue;
    const ci = IDX_CAT_IDS.indexOf(c.id);
    assert.ok(ci >= 0, `unknown category ${c.id}`);
    for (const e of c.exts) expectedExts.set(e, ci);
  }
  assert.equal(IDX_EXT_TO_CI.size, expectedExts.size);
  for (const [ext, ci] of expectedExts) {
    assert.equal(IDX_EXT_TO_CI.get(ext), ci, `doc-index.mjs mismatch on .${ext}`);
    const cat = IDX_CAT_IDS[ci];
    if (cat !== "md" && cat !== "html") {
      assert.ok(DOCVIEW_EXT.test(`file.${ext}`), `docs.js DOCVIEW_EXT missing .${ext}`);
      assert.ok(LINK_DOCVIEW_EXT.test(`file.${ext}`), `link-router.js DOCVIEW_EXT missing .${ext}`);
    }
  }
});

// RC4: overlay/keys.json references only existing mods (or built-in picker/core commands)
test("RC4: overlay/keys.json bindings reference valid mods and valid JSON", () => {
  const mods = new Set(listModDirs());
  const builtinTargets = new Set(["app", "window", "tab", "space", "agent", "layout", "pane", "terminal", "send", "mod"]);
  const builtinModOverlays = new Set(["picker"]);
  const keys = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "overlay", "keys.json"), "utf8"));
  for (const [scope, map] of Object.entries(keys)) {
    for (const [chord, action] of Object.entries(map)) {
      if (action.startsWith("mod.open:")) {
        const target = action.slice("mod.open:".length);
        assert.ok(mods.has(target) || builtinModOverlays.has(target), `keys.json [${scope}] ${chord} -> unknown mod ${target}`);
      } else if (!action.startsWith("send:")) {
        const prefix = action.split(".")[0];
        assert.ok(builtinTargets.has(prefix) || mods.has(prefix), `keys.json [${scope}] ${chord} -> unknown command prefix ${prefix}`);
      }
    }
  }
});

// RC5: README.md mechanical truth gate (extensions, mod count, test suite files)
test("RC5: README.md documented extensions, mod count, and test suites match repository truth", () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const mods = listModDirs();
  assert.ok(readme.includes(`${mods.length} 个`), `README.md must reflect actual mod count (${mods.length})`);

  const allDocExts = new Set(DOC_CATEGORIES.flatMap((c) => c.exts ?? []));
  // Extract backticked extensions from the 6-category table (indented or top-level | **...)
  const tableLines = readme.split("\n").filter((l) => /^\s*\| \*\*(?:MD|Office|表格|HTML|PDF|图片)/.test(l));
  assert.equal(tableLines.length, 6, "README.md should document all 6 doc categories");
  const readmeExts = new Set();
  for (const line of tableLines) {
    for (const m of line.matchAll(/`\.([a-z0-9]+)`/gi)) readmeExts.add(m[1].toLowerCase());
  }
  assert.deepEqual([...readmeExts].sort(), [...allDocExts].sort(), "README.md extension table drifted from DOC_CATEGORIES");

  // Every test suite mentioned in README.md must exist on disk
  for (const m of readme.matchAll(/`(tests\/[a-z0-9_.-]+\.test\.mjs)`/gi)) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, m[1])), `README.md references missing test file ${m[1]}`);
  }
});

// RC6: Shell scripts pass syntax check and referenced executable scripts exist
test("RC6: install.sh and scripts/sync-from-local.sh pass bash -n and reference existing overlay scripts", () => {
  const bashBin = process.platform === "win32"
    ? ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe"].find((p) => fs.existsSync(p))
    : "bash";
  if (bashBin) {
    for (const rel of ["install.sh", "scripts/sync-from-local.sh"]) {
      execFileSync(bashBin, ["-n", path.join(REPO_ROOT, rel)], { stdio: "pipe" });
    }
  }
  const install = fs.readFileSync(path.join(REPO_ROOT, "install.sh"), "utf8");
  for (const m of install.matchAll(/\$TARGET\/(mods\/[a-z0-9_/-]+\.mjs)/g)) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, "overlay", m[1])), `install.sh references missing overlay/${m[1]}`);
  }
});

// RC7: Static invariant lint gate passes cleanly across all mods
test("RC7: scripts/lint-invariants.mjs passes with 0 violations", () => {
  const out = execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts/lint-invariants.mjs")], { encoding: "utf8" });
  assert.ok(out.includes("[INVARIANT LINT PASS]"), out);
});
