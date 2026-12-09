// Property-based & static contract tests for universal URL/link highlighting and unified routing.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DOCVIEW_EXT,
  HTML_EXT,
  EXTERNAL_ONLY_EXT,
  classifyTarget,
  scanLinks,
  autolinkMarkdown,
} from "../overlay/mods/editor-links/link-router.js";
import * as edit from "../overlay/mods/file-editor/edit.js";
import { DOC_CATEGORIES, DOCVIEW_EXT as FE_DOCVIEW_EXT, SOURCE_EDITABLE_EXT, isExternalOnlyFile } from "../overlay/mods/file-explorer/docs.js";
import { activeWebUrlForTab, isWebTab } from "../overlay/mods/tabs-names/tab-tools.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// LK1: 300-case randomized fuzz of classifyTarget across URLs, file://, local/relative docs, line jumps, and external-only binaries
test("LK1: classifyTarget routes web URLs, Files docs, HTML, editable code, and external-only formats accurately (300 cases)", () => {
  const rng = mulberry32(0x11a2b3c4);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const docExts = ["pdf", "docx", "xlsx", "pptx", "rtf", "csv", "tsv", "png", "jpg", "svg", "webp", "odt"];
  const extOnlyExts = ["zip", "tar", "gz", "7z", "rar", "dmg", "pkg", "mp4", "mov", "mp3", "wav", "psd", "sketch", "fig", "key", "pages", "numbers", "sqlite", "db", "apk", "ipa", "epub"];
  const codeExts = ["md", "ts", "js", "py", "rs", "json", "yaml", "txt", "css"];
  const extSchemes = ["mailto:dev@example.com", "vscode://file/home/dev/a.ts", "obsidian://open?vault=notes", "tel:+15550100"];

  for (let i = 0; i < 300; i++) {
    const mode = i % 6;
    if (mode === 0) {
      // Web URLs
      const variants = [
        `https://example.com/docs/page-${i}?q=1#sec`,
        `http://127.0.0.1:${3000 + (i % 5000)}/a/test-${i}`,
        `www.example.org/guide/${i}`,
        `localhost:${4000 + (i % 4000)}/status`,
        `203.0.113.${1 + (i % 200)}:8080/dashboard`,
      ];
      const res = classifyTarget(pick(variants), { cwd: "/home/dev/proj" });
      assert.equal(res.kind, "web");
      assert.ok(/^https?:\/\//i.test(res.url), `expected normalized http(s) url, got ${res.url}`);
    } else if (mode === 1) {
      // External non-http(s) URI schemes
      const res = classifyTarget(pick(extSchemes), { cwd: "/home/dev/proj" });
      assert.equal(res.kind, "external-url");
    } else if (mode === 2) {
      // DocView files (absolute, relative, file://)
      const ext = pick(docExts);
      const form = i % 3;
      const raw = form === 0
        ? `/home/dev/proj/docs/report-${i}.${ext}`
        : form === 1
          ? `../docs/report-${i}.${ext}`
          : `file:///home/dev/proj/docs/report-${i}.${ext}`;
      const res = classifyTarget(raw, { cwd: "/home/dev/proj", baseFile: "/home/dev/proj/sub/README.md" });
      assert.equal(res.kind, "docview", `expected docview for ${raw}, got ${JSON.stringify(res)}`);
      assert.equal(res.path, `/home/dev/proj/docs/report-${i}.${ext}`);
      // With :line jump -> editor
      const jumped = classifyTarget(`/home/dev/proj/docs/report-${i}.${ext}:12`, { cwd: "/home/dev/proj" });
      assert.equal(jumped.kind, "editor");
      assert.equal(jumped.line, 12);
    } else if (mode === 3) {
      // Local HTML -> html; remote HTML -> editor
      const local = classifyTarget(`./preview-${i}.html`, { baseFile: "/home/dev/proj/README.md" });
      assert.equal(local.kind, "html");
      assert.equal(local.path, `/home/dev/proj/preview-${i}.html`);
      const remote = classifyTarget(`./preview-${i}.html`, { baseFile: "/home/dev/proj/README.md", machine: "build-box" });
      assert.equal(remote.kind, "editor");
    } else if (mode === 4) {
      // Unsupported binary/archive/media/design/iWork -> external-file
      const ext = pick(extOnlyExts);
      const raw = i % 2 === 0 ? `/home/dev/files/asset-${i}.${ext}` : `file:///home/dev/files/asset-${i}.${ext}`;
      const res = classifyTarget(raw, { cwd: "/home/dev/proj" });
      assert.equal(res.kind, "external-file", `expected external-file for ${raw}, got ${JSON.stringify(res)}`);
    } else {
      // Editable code/Markdown with line & col forms
      const ext = pick(codeExts);
      const line = 1 + (i % 900);
      const col = 1 + (i % 80);
      const forms = [
        [`src/mod-${i}.${ext}:${line}:${col}`, line, col],
        [`src/mod-${i}.${ext}#L${line}-L${line + 5}`, line, null],
        [`src/mod-${i}.${ext}(${line},${col})`, line, col],
      ];
      const [raw, expLine, expCol] = pick(forms);
      const res = classifyTarget(raw, { cwd: "/home/dev/proj" });
      assert.equal(res.kind, "editor");
      assert.equal(res.path, `/home/dev/proj/src/mod-${i}.${ext}`);
      assert.equal(res.line, expLine);
      assert.equal(res.col, expCol);
    }
  }
});

// LK2: 200-case randomized fuzz of autolinkMarkdown / edit.markdownLinks (highlighting, idempotency, exact offset round-trip)
test("LK2: autolinkMarkdown highlights all standard URLs & paths, stays idempotent, and preserves exact offset round-trip (200 cases)", () => {
  const rng = mulberry32(0x55aa33cc);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const bareLinks = [
    "https://example.com/a/b?x=1",
    "http://127.0.0.1:3425/a/demo/",
    "file:///home/dev/docs/guide.pdf",
    "www.example.org/docs",
    "localhost:8080/health",
    "203.0.113.42:9000/metrics",
    "/home/dev/docs/spec.pdf",
    "/home/dev/src/app.ts:42:7",
  ];
  const protectedBlocks = [
    "`https://inline.example.com`",
    "[existing](https://already.example.com)",
    "<https://angle.example.com>",
    "```\nhttps://fenced.example.com\n/home/dev/ignored.pdf\n```",
  ];

  for (let i = 0; i < 200; i++) {
    const l1 = pick(bareLinks);
    const l2 = pick(bareLinks);
    const prot = pick(protectedBlocks);
    const doc = `# Heading ${i}\n\nCheck ${l1} and (${l2}).\n\n${prot}\n`;

    const res = edit.markdownLinks(doc);
    assert.ok(res, `expected autolink transform for doc ${i}`);
    assert.ok(res.text.includes(l1), "original link text must remain visible");
    assert.ok(res.text.includes(l2), "second link text must remain visible");
    // Protected blocks must stay intact
    assert.ok(res.text.includes(prot), `protected block mutated: ${prot}`);
    // Idempotency: running autolinkMarkdown again must return null (nothing left to wrap!)
    assert.equal(autolinkMarkdown(res.text), null, `autolinkMarkdown must be idempotent on case ${i}: ${res.text}`);

    // Offset monotonicity & exact source(start(pos)) === pos round-trip
    let prevSrc = 0;
    for (let outPos = 0; outPos <= res.text.length; outPos++) {
      const s = res.source(outPos);
      assert.ok(s >= prevSrc && s <= doc.length, `source(${outPos})=${s} out of order (prev=${prevSrc})`);
      prevSrc = s;
    }
    for (let srcPos = 0; srcPos <= doc.length; srcPos++) {
      const mapped = res.start(srcPos);
      assert.equal(res.source(mapped), srcPos, `round-trip failed at srcPos=${srcPos} -> mapped=${mapped}`);
      assert.ok(res.end(srcPos) <= mapped, `end(${srcPos}) must be <= start(${srcPos})`);
    }
  }

  // Ensure scanLinks ignores HTML closing tags & non-path slashes
  const nonLinks = [...scanLinks("Use and/or </div> or 2026/12/08 in prose.")];
  assert.deepEqual(nonLinks, []);
});

// LK3: Disjointness invariant between EXTERNAL_ONLY_EXT and Files-supported formats
test("LK3: file-explorer EXTERNAL_ONLY_EXT is strictly disjoint from DOCVIEW_EXT, SOURCE_EDITABLE_EXT, and DOC_CATEGORIES", () => {
  for (const c of DOC_CATEGORIES) {
    if (!c.exts) continue;
    for (const ext of c.exts) {
      assert.equal(isExternalOnlyFile(`sample.${ext}`), false, `.${ext} is in DOC_CATEGORIES(${c.id}) and must NOT be external-only`);
      assert.equal(EXTERNAL_ONLY_EXT.test(`sample.${ext}`), false, `.${ext} drifted into EXTERNAL_ONLY_EXT`);
    }
  }
  const externalSamples = ["a.zip", "a.tar", "a.gz", "a.dmg", "a.mp4", "a.psd", "a.key", "a.pages", "a.numbers", "a.sqlite", "a.apk", "a.ipa"];
  for (const f of externalSamples) {
    assert.equal(isExternalOnlyFile(f), true, `${f} must be classified external-only`);
    assert.equal(FE_DOCVIEW_EXT.test(f), false, `${f} must not overlap DOCVIEW_EXT`);
    assert.equal(DOCVIEW_EXT.test(f), false);
    assert.equal(HTML_EXT.test(f), false);
    assert.equal(SOURCE_EDITABLE_EXT.test(f), false);
  }
});

// LK4: Static wiring contracts & tabs-names web URL extraction
test("LK4: all Herdr link handlers, Markdown views, and top-right external-open buttons are wired", () => {
  const modJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/editor-links/mod.json"), "utf8"));
  const kinds = new Set((modJson.link_handlers ?? []).map((h) => h.kind));
  assert.ok(kinds.has("file") && kinds.has("url"), "editor-links/mod.json must register both file and url link_handlers");

  const feMain = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/main.js"), "utf8");
  assert.ok(feMain.includes("fe-open-ext-"), "file-editor must render top-right 外部打开 button");
  assert.ok(feMain.includes(".on_link_click("), "file-editor Markdown view must wire .on_link_click");

  const dvMain = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/docview/main.js"), "utf8");
  assert.ok(dvMain.includes("外部打开"), "docview must label top-right external open button 外部打开");
  assert.ok(dvMain.includes(".on_link_click("), "docview Markdown view must wire .on_link_click");

  const prView = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/git-panel/pr-view.js"), "utf8");
  assert.ok(prView.includes(".on_link_click("), "git-panel pr-view Markdown must wire .on_link_click");

  const tnMain = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/tabs-names/main.js"), "utf8");
  const pnMain = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/pane-names/main.js"), "utf8");
  assert.ok(tnMain.includes("herdr.pendingWebTab") && !tnMain.includes("open-external-web"), "tabs-names must claim web tabs without cluttering global bar");
  assert.ok(pnMain.includes("open-external-web") && pnMain.includes("外部打开"), "pane-names must render 外部打开 in opened pane header");

  // tabs-names web URL helper unit check
  const webTabs = { "sp1\nweb-browser\nhttps://example.com/docs": "tab-42" };
  assert.equal(activeWebUrlForTab(webTabs, "tab-42", [], null), "https://example.com/docs");
  assert.equal(isWebTab("tab-42", [], {}, null, webTabs), true);
  assert.equal(
    activeWebUrlForTab({}, "tab-99", [{ argv: ["/opt/homebrew/bin/terminal-browser", "open", "http://127.0.0.1:3425/a/demo/"] }], null),
    "http://127.0.0.1:3425/a/demo/",
  );
});

// LK5: Adversarial ReDoS & 50ms QuickJS render budget stress test (strict O(N) guarantee)
test("LK5: scanLinks and autolinkMarkdown stay strictly O(N) (<20ms) under catastrophic ReDoS & 50KB PR inputs", () => {
  const cases = [
    ["unclosed-parens", `[label](${"(".repeat(2000)}${"a".repeat(2000)} https://example.com/ok`],
    ["unclosed-backticks", `text ${"`".repeat(200)} ${"a ".repeat(2000)}https://example.com/ok`],
    ["slash-storm", `${"/seg".repeat(3000)}/tail https://example.com/ok`],
    ["dot-storm", `www.${"a.".repeat(2000)}com https://example.com/ok`],
    ["nested-links", `${"[a](b(c(d ".repeat(500)} https://example.com/ok`],
    ["50kb-pr-comments", Array.from({ length: 200 }, (_, i) => `### Comment ${i}\nSee https://example.com/pr/${i} and /home/dev/docs/spec-${i}.pdf and [ref](https://example.org/${i})`).join("\n\n")],
  ];

  for (const [name, input] of cases) {
    const t0 = performance.now();
    const scanned = [...scanLinks(input)];
    const linked = autolinkMarkdown(input);
    const ms = performance.now() - t0;
    assert.ok(ms < 20, `${name} took ${ms.toFixed(2)} ms (must be <20ms for QuickJS 50ms budget)`);
    assert.ok(scanned.length >= 1, `${name} should still extract valid URL`);
    assert.ok(linked && linked.text.includes("https://example.com/"), `${name} should autolink valid URL`);
  }
});

// LK6: Home-relative ~/ path expansion and scanning
test("LK6: classifyTarget expands leading ~/ paths and scanLinks detects ~/ files", () => {
  const docTarget = classifyTarget("~/docs/spec.pdf", { cwd: "/home/dev/proj", home: "/home/dev" });
  assert.equal(docTarget.kind, "docview");
  assert.equal(docTarget.path, "/home/dev/docs/spec.pdf");

  const codeTarget = classifyTarget("~/proj/app.js:42", { cwd: "/home/dev/other" });
  assert.equal(codeTarget.kind, "editor");
  assert.equal(codeTarget.path, "/home/dev/proj/app.js");
  assert.equal(codeTarget.line, 42);

  const scanned = [...scanLinks("Check ~/notes/plan.md for details.")];
  assert.equal(scanned.length, 1);
  assert.equal(scanned[0].raw, "~/notes/plan.md");
});
