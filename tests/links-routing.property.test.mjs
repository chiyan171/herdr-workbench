// Property-based & static contract tests for universal URL/link highlighting and unified routing.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DOCVIEW_EXT, HTML_EXT, EXTERNAL_ONLY_EXT, classifyTarget } from "../overlay/mods/editor-links/link-target.js";
import { scanLinks, autolinkMarkdown } from "../overlay/mods/file-editor/link-scan.js";
import { revealInFinderLabel, resolveExternalOpenCommand, resolveRevealInFinderCommand } from "../overlay/mods/editor-links/open-command.js";
import * as edit from "../overlay/mods/file-editor/edit.js";
import { DOC_CATEGORIES, DOCVIEW_EXT as FE_DOCVIEW_EXT, SOURCE_EDITABLE_EXT, isExternalOnlyFile } from "../overlay/mods/file-explorer/docs.js";
import { activeWebUrlForTab, isWebTab } from "../overlay/mods/pane-names/active-page.js";
import { mulberry32 } from "./fuzz-rng.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");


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

// LK7 [I-REVEAL-IN-FINDER-ALIGNED]: Cross-platform Reveal in Finder command builder + all 8 file modules aligned
test("LK7: resolveRevealInFinderCommand handles adversarial paths across platforms and all 8 file modules expose Reveal in Finder", () => {
  assert.equal(revealInFinderLabel("macos"), "Reveal in Finder");
  assert.equal(revealInFinderLabel("windows"), "Show in File Explorer");
  assert.equal(revealInFinderLabel("linux"), "Show in File Manager");

  // Reject empty, whitespace, non-string, and NUL-injected paths
  for (const bad of ["", "   ", null, undefined, 42, "/tmp/bad\0name.txt", "\0"]) {
    for (const plat of ["macos", "windows", "linux"]) {
      assert.equal(resolveRevealInFinderCommand(bad, plat), null, `expected null for ${JSON.stringify(bad)} on ${plat}`);
    }
  }

  const rng = mulberry32(0x77c0ffee);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const dirs = [
    "/home/demo/My Docs",
    "/home/demo/个人/项目 2026",
    "/tmp/a'b\"c",
    "/tmp/$(whoami)/`id`",
    "/var/data/semi;colon&pipe|test",
    "/",
  ];
  const names = [
    "report final.pdf",
    "需求评审-v2.md",
    "it's \"quoted\".html",
    "$(touch pwned).js",
    "a;b&c.txt",
    "dir-with-slash/",
  ];

  for (let i = 0; i < 200; i++) {
    const dir = pick(dirs);
    const name = pick(names);
    const raw = dir === "/" ? `/${name}` : `${dir}/${name}`;
    const trimmed = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;

    const mac = resolveRevealInFinderCommand(raw, "macos");
    assert.deepEqual(mac, { command: "open", args: ["-R", raw] });
    assert.equal(mac.args[1], raw, "macOS open -R must pass exact path via argv without shell interpolation");

    const win = resolveRevealInFinderCommand(raw, "windows");
    assert.deepEqual([win.command, win.args.at(-1)], ["powershell.exe", `Start-Process -FilePath 'explorer.exe' -ArgumentList '/select,"${raw.replace(/\//g, "\\").replaceAll("'", "''")}"'`]);

    const lin = resolveRevealInFinderCommand(raw, "linux");
    const slash = trimmed.lastIndexOf("/");
    const expectedParent = slash > 0 ? trimmed.slice(0, slash) : "/";
    assert.deepEqual(lin, { command: "xdg-open", args: [expectedParent] });
  }

  // Verify all 8 file-capable modules wire Reveal in Finder and guard remote SSH files
  const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

  const feMain = read("overlay/mods/file-editor/main.js");
  assert.ok(feMain.includes("revealInFinder(") && feMain.includes('"reveal-in-finder"') && feMain.includes("fe-finder-"), "file-editor must wire tab menu, command, and header Reveal in Finder");
  assert.ok(feMain.includes("Boolean(d?.path && !d?.on)") && feMain.includes("!d.on"), "file-editor must guard remote SSH files for Reveal in Finder");

  const pnMain = read("overlay/mods/pane-names/main.js");
  assert.ok(pnMain.includes("revealHtmlInFinder(") && pnMain.includes("reveal-html-finder-"), "pane-names must wire Reveal in Finder for opened HTML tabs");
  assert.ok(pnMain.includes("!paneHtml.on"), "pane-names must guard remote SSH HTML files");

  const gpMenu = read("overlay/mods/git-panel/menu.js");
  const gpMain = read("overlay/mods/git-panel/main.js");
  assert.ok(gpMenu.includes('op: "reveal-finder"') && gpMenu.includes('op: "reveal-file"'), "git-panel file menu must expose both 在 Files 中定位 and Reveal in Finder");
  assert.ok(gpMenu.includes('!m.on && m.mark !== "D"'), "git-panel file menu must guard remote SSH and deleted files");
  assert.ok(!gpMenu.includes("在 Finder 中显示"), "git-panel worktree label must be aligned to Reveal in Finder");
  assert.ok(gpMain.includes('r.op === "reveal-finder"') && gpMain.includes("resolveRevealInFinderCommand"), "git-panel main must execute reveal-finder via resolveRevealInFinderCommand");

  const gdMain = read("overlay/mods/git-diff/main.js");
  assert.ok(gdMain.includes("gd-finder") && gdMain.includes("revealInFinder(") && gdMain.includes('"reveal-finder"'), "git-diff must wire Reveal in Finder in diff bar");
  assert.ok(gdMain.includes('f.mark !== "D" && !this.req?.on'), "git-diff must guard deleted and remote SSH files");

  // Existing 3 modules via external-apps.js + app-config.js stay intact
  const extApps = read("overlay/mods/file-explorer/external-apps.js");
  const appCfg = read("overlay/mods/file-explorer/app-config.js");
  assert.ok(extApps.includes('REVEAL = "reveal"') && extApps.includes('exec("open", ["-R", path])') && appCfg.includes("Reveal in Finder"), "external-apps.js + app-config.js must preserve Reveal in Finder");
  for (const menuPath of [
    "overlay/mods/file-explorer/menu.js",
    "overlay/mods/project-search/menu.js",
    "overlay/mods/spaces-sidebar/menu.js",
  ]) {
    const src = read(menuPath);
    assert.ok(src.includes("./external-apps.js") && src.includes("external.choices("), `${menuPath} must keep external-apps Reveal in Finder wiring`);
  }
});

// ---- Over generated input
const rnd = (seed) => { const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)]; return { r, int, pick, some: (n, f) => Array.from({ length: n }, (_, i) => f(i)) }; };

test("LK8: a path in a link means the same file as the system's own path rules say, from ~, from a folder and from another document", () => {
  const SEG = ["a", "文档", "my file", "..", ".", "x.y", "it's", "b-c", "a~", "é"];
  for (let seed = 1; seed <= 500; seed++) {
    const g = rnd(seed), win = g.int(3) === 0, p = win ? path.win32 : path.posix, sep = win && g.int(2) ? "\\" : "/";
    const home = win ? "C:\\Users\\dev" : g.pick(["/home/dev", "/srv/homes/开发", "/root"]), cwd = win ? "D:\\work\\proj" : "/work/proj";
    const rel = [...g.some(g.int(4), () => g.pick(SEG)), `f${seed}.${g.pick(["md", "pdf", "ts", "html"])}`].join(sep), line = g.pick([null, null, 1 + g.int(900)]);
    const from = g.pick(["~", "abs", "cwd", "doc"]), doc = p.join(cwd, "sub", "README.md");
    const raw = (from === "~" ? `~${sep}` : from === "abs" ? `${p.join(cwd, "q")}${sep}` : from === "doc" ? `.${sep}` : "") + rel + (line ? `:${line}` : "");
    const got = classifyTarget(raw, { cwd, home, ...(from === "doc" && { baseFile: doc }) });
    const want = p.resolve(from === "~" ? home : from === "doc" ? p.dirname(doc) : from === "abs" ? p.join(cwd, "q") : cwd, rel).replaceAll("\\", "/");
    assert.deepEqual([got.path, got.line ?? null], [want, line], `seed ${seed}: ${raw}, home ${home}`);
  }
});

test("LK9: hostile text of any mix costs time that grows with its length only", () => {
  const PARTS = ["(", "[", "[a](", "`", "``", "```", "` ", "<", "\"", "[x](y \"", "[x](y '", "](", "][", "\\", "www.", "a.", "a-", "/s", "://", "https://e.org/", "1.2.3.", "{", ")", "*", "~/", ":1"];
  const fastest = (f) => Math.min(...[1, 2, 3].map(() => { const t = performance.now(); f(); return performance.now() - t; }));
  for (let seed = 1; seed <= 60; seed++) {
    const g = rnd(seed), unit = g.some(1 + g.int(3), () => g.pick(PARTS)).join("");
    // Runs of growing length, too: none of them closes another.
    const long = seed % 4 ? unit.repeat(Math.ceil(16000 / unit.length)) : Array.from({ length: 170 }, (_, i) => g.pick(["`", "[", "("]).repeat(i + 1)).join(" ");
    const say = `seed ${seed}: ${JSON.stringify(unit)} over and over`;
    const link = fastest(() => autolinkMarkdown(`${long.slice(0, 16300)} https://example.com/ok`));
    assert.ok(link < 60, `${say}: marking the links took ${link.toFixed(0)} ms`);
    const text = unit.repeat(Math.ceil(120000 / unit.length)), scan = fastest(() => [...scanLinks(text)]);
    assert.ok(scan < 150, `${say}: finding the links took ${scan.toFixed(0)} ms`);
  }
});

test("LK10: only a bare address is made a link; code, titles, labels and what is a link already stay letter for letter", () => {
  for (let seed = 1; seed <= 600; seed++) {
    const g = rnd(seed), u = () => `https://${g.pick(["e.org", "例子.cn", "a.b.dev"])}/${g.pick(["x", "wiki/A_(b)", "p?q=1"])}`;
    const code = () => { const t = "`".repeat(1 + g.int(3)); return `${t} ${g.pick(["see ", "", "a ] b "])}${u()}${t.length > 1 ? " ` " : ""} ${t}`; };
    const dest = () => g.pick([u(), `<${u()}>`, "docs/a_(b_(c)).md", "/w/spec.pdf"]);
    const title = () => { const t = `${g.pick(["see ", ""])}${u()}${g.pick(["", " \\) x", " it"])}`; return g.pick([`"1) ${t} (more)"`, `"${t}"`, `'${t} b)'`, `(${t})`]); };
    const kept = () => g.pick([code, () => `[${g.pick(["label", `l ${code()} l`])}](${dest()})`, () => `[t](${dest()} ${title()})`, () => `![img](${dest()} ${title()} )`, () => `[a][${u()}]`, () => `<${u()}>`])();
    const words = g.some(2 + g.int(5), () => (g.int(3) ? { keep: kept() } : { bare: u() }));
    const line = (as) => `${g2.pick(["", "- ", "Text: "])}${words.map((w) => w.keep ?? as(w.bare)).join(" , ")}\n`;
    let g2 = rnd(seed); const src = line((b) => b); g2 = rnd(seed); const want = line((b) => `<${b}>`);
    assert.equal(autolinkMarkdown(src)?.text ?? src, want, `seed ${seed}`);
  }
});

// What a line for PowerShell opens: its quoted text, where '' is one quote.
const psText = (args) => {
  assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  const m = /^Start-Process -FilePath '((?:[^']|'')*)'(?: -ArgumentList '((?:[^']|'')*)')?$/.exec(args[3]);
  assert.ok(m, `not one plain Start-Process: ${args[3]}`);
  return m.slice(1).map((t) => t?.replaceAll("''", "'"));
};
test("LK11: Reveal shows the very file, by its path or its file:// address, and nothing that could be an option or a second line", () => {
  const NAME = ["a", "中文", "it's", "100%", "a b", "&x", "$(id)", "`q`", "^", ";", "#1", "?", "(c)", "%20"];
  for (let seed = 1; seed <= 500; seed++) {
    const g = rnd(seed), platform = g.pick(["macos", "windows", "linux"]), win = platform === "windows", say = (raw) => `seed ${seed}, ${platform}: ${JSON.stringify(raw)}`;
    const segs = g.some(1 + g.int(3), () => g.some(1 + g.int(2), () => g.pick(NAME.filter((n) => !win || n !== "?"))).join("")).concat("end.txt");
    const file = win ? `C:\\${segs.join("\\")}` : `/${segs.join("/")}`;
    const as = win ? g.pick([file, file.replaceAll("\\", "/")]) : g.pick([file, pathToFileURL(file, { windows: false }).href, pathToFileURL(file, { windows: false }).href.replace("file://", "FILE://localhost")]);
    const got = resolveRevealInFinderCommand(as, platform);
    if (win) assert.deepEqual([got.command, psText(got.args)], ["powershell.exe", ["explorer.exe", `/select,"${file}"`]], say(as));
    else assert.deepEqual(got, platform === "macos" ? { command: "open", args: ["-R", file] } : { command: "xdg-open", args: [path.posix.dirname(file)] }, say(as));
    // The top of a drive or of a share has nothing it could be selected in.
    if (win) for (const top of [`${g.pick(["C", "d", "Z"])}:\\`, `\\\\${g.pick(["srv", "nas.lan"])}\\${g.pick(["share", "共享"])}${g.pick(["", "\\"])}`]) assert.deepEqual(psText(resolveRevealInFinderCommand(top, platform).args), [top, undefined], say(top));
    const cut = 1 + g.int(file.length - 1), bad = [`${file.slice(0, cut)}${g.pick(["\r", "\n", "\r\n", "\0"])}${file.slice(cut)}x`, `${"-".repeat(1 + g.int(2))}${segs[0]}`, `file://${encodeURI("/a")}${g.pick(["%0A", "%0D", "%00"])}b`, `file://-${segs.length}`];
    for (const raw of bad) assert.equal(resolveRevealInFinderCommand(raw, platform), null, say(raw));
  }
});

// The link handler, with Herdr faked: what it opens, and what opens because it passes a link on.
const W = globalThis.__links = { shared: new Map(), platform: "macos", ran: [], notes: [], exec: null, hc: async () => { throw new Error("no hc"); } };
const herdr = `const W = globalThis.__links; export const appHome = () => "/app", home = () => W.home, notify = (n) => { W.notes.push(n); }, panes = () => [], terminals = panes, spaces = () => [{ id: "s", active: true, machine: W.on ?? null, tabs: [] }], run = (...a) => { W.ran.push(a); }, window = () => ({ platform: W.platform });
  export const exec = (...a) => W.exec(...a), hc = (...a) => W.hc(...a), shared = (k) => W.shared.get(k) ?? null, setShared = (k, v) => { W.shared.set(k, v); };`;
registerHooks({ resolve: (spec, ctx, next) => (spec === "herdr" ? { url: `data:text/javascript,${encodeURIComponent(herdr)}`, shortCircuit: true } : next(spec, ctx)) });
const { handleLink } = await import("../overlay/mods/editor-links/link.js");
const clock = (t, start) => { let now = start; t.mock.method(Date, "now", () => now); return (ms) => { now += ms; }; };
const URLS = (g) => `http${g.pick(["", "s"])}://${g.pick(["e.org", "203.0.113.9", "例子.cn"])}/${g.pick(["", "a", "it's", "x y"])}?q=${g.pick(["1", "a&b=2", "%20", "'", "^|<", "$x"])}&n=`;

test("LK12: on Windows an address opens once, as it is, and no error is told of", async (t) => {
  const tick = clock(t, 1e12);
  W.platform = "windows"; W.on = null;
  for (let seed = 1; seed <= 200; seed++) {
    const g = rnd(seed), url = `${URLS(g)}${seed}`.trim(), opened = [];
    W.exec = async (cmd, args) => {
      // Windows' own Explorer opens it and still ends with 1. cmd takes the & for a second command.
      if (cmd === "explorer.exe") { opened.push(args[0]); return { code: 1, stdout: "", stderr: "" }; }
      if (cmd === "cmd") { opened.push(args.at(-1).split("&")[0]); return { code: 0, stdout: "", stderr: "" }; }
      if (cmd === "powershell.exe") { opened.push(psText(args)[0]); return { code: 0, stdout: "", stderr: "" }; }
      return { code: 1, stdout: "", stderr: "" };
    };
    W.notes = []; tick(10000);
    // Herdr opens a link itself when a handler passes it on.
    if (await handleLink({ link: { kind: "url", url }, source: { tab: "t", cwd: "C:\\w" } }) === "pass") opened.push(url);
    assert.deepEqual([opened, W.notes], [[url], []], `seed ${seed}`);
    assert.deepEqual(psText(resolveExternalOpenCommand(url, null, "windows").args)[0], url, `seed ${seed}`);
  }
});

test("LK13: one press opens a link once, however often it is told of; a second press later opens it again", async (t) => {
  const tick = clock(t, 2e12);
  W.platform = "macos"; W.on = null; W.home = "/home/me";
  for (let seed = 1; seed <= 120; seed++) {
    const g = rnd(seed), opened = [], links = g.some(1 + g.int(3), (i) => g.pick([{ kind: "url", url: `https://e.org/${seed}/${i}` }, { kind: "file", raw: `src/${seed}-${i}.md:3`, path: `/w/src/${seed}-${i}.md`, line: 3 }]));
    W.exec = async (cmd, args) => { if (cmd === "open") opened.push(args[0]); return { code: cmd === "sh" ? 1 : 0, stdout: "", stderr: "" }; };
    W.ran = []; W.shared.clear();
    let presses = 0;
    for (let i = 0; i < 6; i++) {
      tick(700); presses++;
      const link = g.pick(links);
      for (let n = 1 + g.int(3); n; n--) { assert.equal(await handleLink({ link, source: { tab: "t", cwd: "/w" } }), "handled", `seed ${seed}`); tick(g.int(150)); }
    }
    const files = (W.shared.get("herdr.fileOpenQueue") ?? []).length;
    assert.equal(opened.length + files, presses, `seed ${seed}: ${JSON.stringify(links)}`);
  }
});

test("LK14: in a machine's terminal, ~ is that machine's home and every name of itself goes through a tunnel, without the password", async (t) => {
  const tick = clock(t, 3e12);
  const SELF = ["localhost", "LOCALHOST", "localhost.", "app.localhost", "127.0.0.1", "127.1", "127.0.1", "127.8.9.10", "2130706433", "0x7f.1", "0.0.0.0", "0", "[::1]", "[0:0:0:0:0:0:0:1]", "[::]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]"];
  const OTHER = ["e.org", "localhost.e.org", "127.0.0.1.e.org", "notlocalhost", "128.0.0.1", "203.0.113.7", "[2001:db8::1]", "[::ffff:203.0.113.7]"];
  W.platform = "macos"; W.home = "/home/here";
  for (let seed = 1; seed <= 300; seed++) {
    const g = rnd(seed), on = g.pick(["box", "gpu-2"]), there = { box: "/home/dev", "gpu-2": "/data/homes/开发" }[on], asked = [];
    W.on = on; W.ran = []; W.notes = []; W.shared.clear(); tick(10000);
    W.exec = async (cmd, args, o) => { asked.push([cmd, args, o?.on ?? null]); return { code: 0, stdout: cmd === "sh" && o?.on ? there : "", stderr: "" }; };
    W.hc = async (args) => { asked.push(["hc", args, null]); throw new Error("no line"); };
    const self = seed % 2, host = g.pick(self ? SELF : OTHER), user = g.pick(["", "me:s3cret@", "me@"]), port = 1 + g.int(65535);
    const did = await handleLink({ link: { kind: "url", url: `${g.pick(["http", "https", "HTTP"])}://${user}${host}:${port}/p?x=${seed}` }, source: { tab: "t", machine: on, cwd: there } });
    const say = `seed ${seed}: ${user}${host}:${port} on ${on}`;
    assert.equal(did, self ? "handled" : "pass", say);
    if (self) assert.match(W.notes[0]?.title ?? "", new RegExp(`${on}:${port}$`), `${say}: a tunnel to it was asked for`);
    assert.ok(!JSON.stringify([W.ran, asked, W.notes]).includes("s3cret"), `${say}: the password was passed on`);

    const file = `${g.pick(["notes", "文档"])}/n${seed}.md`;
    assert.equal(await handleLink({ link: { kind: "file", raw: `~/${file}` }, source: { tab: "t", machine: on, cwd: "/tmp" } }), "handled", say);
    assert.deepEqual((W.shared.get("herdr.fileOpenQueue") ?? []).map((o) => [o.path, o.on]), [[`${there}/${file}`, on]], `${say}: ~/${file}`);
  }
});

test("LK15: the browser that is chosen opens the page, the system's when that one is gone, and terminal-browser is found wherever it is", { skip: process.platform === "win32" && "sh programs" }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-links-")), log = path.join(tmp, "log");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const tool = (dir, name, text) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 }); return path.join(dir, name); };
  // The system's own way to open: it knows the apps whose bundle ends in ".here", and says what it opened.
  for (const name of ["open", "xdg-open"]) tool(path.join(tmp, "bin"), name, `if [ "$1" = -b ]; then case $2 in *.here) ;; *) exit 1;; esac; printf '%s' "$2:$3" >> '${log}'; else printf '%s' "system:$1" >> '${log}'; fi`);
  const run = (PATH) => (cmd, args) => new Promise((done) => { execFile(cmd, args, { env: { PATH } }, (e, stdout, stderr) => done({ code: e ? 1 : 0, stdout, stderr })); });
  for (let seed = 1; seed <= 24; seed++) {
    const g = rnd(seed), platform = g.pick(["macos", "linux"]), url = `${URLS(g)}${seed}`.trim(), here = g.int(2);
    const own = here ? tool(path.join(tmp, `my apps ${seed}`), "browse", `printf '%s' "own:$1" >> '${log}'`) : path.join(tmp, "gone", "browse");
    const cfg = g.pick([null, "system", { id: "system" }, { id: "a", bundle: `org.e${seed}.${here ? "here" : "gone"}`, name: "A" }, { id: "b", command: own, name: "B" }]);
    const want = cfg?.command ? (here ? "own" : "system") : cfg?.bundle && platform === "macos" && here ? cfg.bundle : "system";
    fs.writeFileSync(log, "");
    const cmd = resolveExternalOpenCommand(url, cfg, platform);
    await run(`${path.join(tmp, "bin")}:/bin:/usr/bin`)(cmd.command, cmd.args);
    assert.equal(fs.readFileSync(log, "utf8"), `${want}:${url}`, `seed ${seed}, ${platform}: ${JSON.stringify(cfg)}`);

    if (seed > 8) continue;
    // Each time a mod that has not looked yet.
    const { findTerminalBrowser } = await import(`../overlay/mods/editor-links/link-router.js?look=${seed}`), dir = path.join(tmp, g.pick(["homebrew", "my bin", "本地"]) + seed);
    const bin = seed % 4 ? tool(dir, "terminal-browser", "") : null;
    const known = ["/opt/homebrew/bin/terminal-browser", "/usr/local/bin/terminal-browser"].find((f) => fs.existsSync(f)) ?? null;
    assert.equal(await findTerminalBrowser(run(`${dir}:/bin:/usr/bin`)), bin ?? known, `seed ${seed}`);
  }
});

test("LK16: whatever is installed and chosen, a press on a web page opens it in one place, and what is installed is looked up once", async () => {
  let outside = 0, tabs = 0;
  for (let seed = 1; seed <= 200; seed++) {
    // Each time a mod that has not looked yet.
    const g = rnd(seed), { openBuiltinWebOrHtml } = await import(`../overlay/mods/editor-links/link-router.js?one=${seed}`), platform = g.pick(["macos", "macos", "linux"]), has = { native: g.int(3) === 0, terminal: g.int(3) === 0 }, probes = [], opened = [];
    const shared = { "web.engine": g.pick([null, "auto", "native", "terminal-browser", "external"]), "web.openPolicy": g.pick([null, null, "external"]) }, said = JSON.stringify({ seed, platform, has, shared });
    const exec = async (cmd, args) => {
      const line = [cmd, ...args].join(" "), last = args.at(-1);
      if (line.includes("page-")) { opened.push(last); return { code: 0, stdout: "", stderr: "" }; }
      probes.push(line.slice(0, 200)); const there = /terminal-browser/.test(line) ? has.terminal : has.native;
      return { code: there ? 0 : 1, stdout: there ? "/x/program" : "", stderr: "" };
    };
    for (let n = 0, m = 1 + g.int(3); n < m; n++) {
      const kind = g.pick(["web", "html"]), target = kind === "web" ? `https://e.org/page-${seed}-${n}` : `/w/page-${seed}-${n}.html`, ran = []; opened.length = 0;
      const did = await openBuiltinWebOrHtml({ kind, target, name: "p", space: { id: "s1", tabs: [] }, key: `k${n}`, exec, run: (...a) => ran.push(JSON.stringify(a)), setShared: (k, v) => { shared[k] = v; }, shared: (k) => shared[k] ?? null, appHome: "/app", platform });
      assert.equal(ran.length + opened.length, 1, `${said}, ${target}: ${did}, ${ran}, ${opened}`); assert.ok([...ran, ...opened][0].includes(target), `${said}: ${ran}${opened}`); assert.notEqual(did, "failed", said);
      if (ran.length) tabs++; else outside++;
    }
    assert.equal(new Set(probes).size, probes.length, `${said}: asked again, ${probes}`);
  }
  assert.ok(tabs > 30 && outside > 30, `${tabs} in Herdr, ${outside} outside`);
});
