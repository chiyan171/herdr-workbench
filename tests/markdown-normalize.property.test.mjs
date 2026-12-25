import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mulberry32 } from "./fuzz-rng.mjs";
import { normalizeMarkdownForPreview } from "../overlay/mods/file-editor/markdown-normalize.js";

test("M1: fenced code blocks (``` and ~~~) are NEVER mutated", () => {
  const samples = [
    "```html\n<table><tr><td>raw</td></tr></table>\n```\n",
    "~~~markdown\nIntro:\n| a | b |\n|--|--|\n| x<br>y | `a|b` |\n~~~\n",
    "````md\n<table><tr><th>keep</th></tr></table>\n````\n",
  ];
  for (const s of samples) {
    assert.equal(normalizeMarkdownForPreview(s), s);
  }
});

test("M2: inline backtick HTML tokens preserved while raw pipes in backticks inside tables are escaped", () => {
  const md = [
    "| 操作 | 命令 |",
    "| --- | --- |",
    "| IAM 成员 | `bash cli.sh --profile <P> --project <ID>` |",
    "| 管道 | `foo|bar` 与 `baz|qux` |",
    "",
    "抓取 `<table id=\"pricing\">` 里的价格。",
  ].join("\n");
  const out = normalizeMarkdownForPreview(md);
  assert.match(out, /`bash cli\.sh --profile <P> --project <ID>`/);
  assert.match(out, /`foo\\\|bar` 与 `baz\\\|qux`/);
  assert.match(out, /`<table id="pricing">`/);
});

test("M3: HTML <table> blocks convert to valid GFM Markdown tables with zero raw table tags", () => {
  const htmlMd = [
    "Intro paragraph",
    "<table>",
    "  <thead><tr><th>Name</th><th colspan=\"2\">Details</th></tr></thead>",
    "  <tbody>",
    "    <tr><td><b>Alpha</b></td><td><a href=\"https://example.com\">Docs</a></td><td>Line1<br/>Line2 &amp; more</td></tr>",
    "    <tr><td><i>Beta</i></td><td><code>x|y</code></td><td><span>Clean</span></td></tr>",
    "  </tbody>",
    "</table>",
    "Outro paragraph",
  ].join("\n");
  const out = normalizeMarkdownForPreview(htmlMd);
  assert.equal(/<\/?(?:table|thead|tbody|tr|th|td|br|b|i|span)\b/i.test(out), false);
  assert.match(out, /\n\n\| Name \| Details \|  \|\n\| --- \| --- \| --- \|\n/);
  assert.match(out, /\*\*Alpha\*\*/);
  assert.match(out, /\[Docs\]\(https:\/\/example\.com\)/);
  assert.match(out, /Line1 · Line2 & more/);
  assert.match(out, /`x\\\|y`/);
});

test("M4: malformed GFM tables (no blank line, col mismatch, short rows, <br>, Unicode dashes) auto-repair", () => {
  const bad = [
    "**汇总如下：**",
    "| A | B | C |",
    "| : — : | -- | ---: | --- |",
    "| one | two<br>next | three |",
    "| Hephaestus",
  ].join("\n");
  const out = normalizeMarkdownForPreview(bad);
  const lines = out.split("\n");
  assert.equal(lines[0], "**汇总如下：**");
  assert.equal(lines[1], "");
  assert.equal(lines[2], "| A | B | C |  |");
  assert.equal(lines[3], "| :---: | --- | ---: | --- |");
  assert.equal(lines[4], "| one | two · next | three |  |");
  assert.equal(lines[5], "| Hephaestus |  |  |  |");
  assert.equal(out.includes("<br>"), false);
});

test("M5: normalizeMarkdownForPreview is strictly idempotent across 200 randomized Markdown docs", () => {
  const frags = [
    "Paragraph text",
    "**Bold heading**:",
    "| C1 | C2 |\n|---|---|\n| a<br>b | `x|y` |\n| short",
    "<table><tr><th>H1</th><th>H2</th></tr><tr><td><b>V1</b></td><td>V2</td></tr></table>",
    "```html\n<table><tr><td>code</td></tr></table>\n```",
    "Inline `<table id=\"x\">` mention",
  ];
  for (let i = 0; i < 200; i++) {
    const doc = Array.from({ length: 1 + (i % 5) }, (_, j) => frags[(i + j * 3) % frags.length]).join("\n");
    const once = normalizeMarkdownForPreview(doc);
    const twice = normalizeMarkdownForPreview(once);
    assert.equal(twice, once, `Not idempotent on case ${i}`);
  }
});

test("M6: synthetic rich & large Markdown corpus normalizes cleanly in <80ms", () => {
  const sample = [
    "# Notes",
    "**Table heading**:",
    "| Agent 名称 | 用途说明 | 适用场景 | 示例任务 |",
    "| --- | --- | --- | --- |",
    "| WorkerA | Core<br>Runner | Local | Build |",
    "| WorkerB | | | |",
  ].join("\n");
  const out = normalizeMarkdownForPreview(sample);
  assert.match(out, /\n\n\| Agent 名称 \| 用途说明 \| 适用场景 \| 示例任务 \|\n\| --- \| --- \| --- \| --- \|/);
  assert.match(out, /\| WorkerB \|  \|  \|  \|/);
  assert.equal(/\| WorkerA \|[^\n]*<br>/i.test(out), false);
  assert.equal(normalizeMarkdownForPreview(out), out);

  const big = Array.from({ length: 1200 }, (_, i) => `## Section ${i}\n| K | V |\n|---|---|\n| row_${i} | val<br>${i} |\n`).join("\n");
  const t0 = performance.now();
  const bigOut = normalizeMarkdownForPreview(big);
  const dt = performance.now() - t0;
  assert.ok(dt < 80, `Large Markdown took ${dt.toFixed(1)}ms`);
  assert.ok(bigOut.length > 0);
});

test("M7: each block is put right by itself: a line of ```code``` starts no block, and code in a block stays as it is", () => {
  const table = (g) => `| a | b${g.pick(["", " |"])}\n|--|--${g.pick(["", "|"])}\n| 1<br>2 | \`x|y\`${g.pick(["", " | 3"])}`;
  for (let seed = 1; seed <= 300; seed++) {
    const r = mulberry32(seed), g = { pick: (l) => l[Math.floor(r() * l.length)] }, t = "`".repeat(3 + Math.floor(r() * 2));
    const code = () => { const mark = g.pick([t, "~~~"]); return { raw: `${mark}${g.pick(["", "md", "sh -x"])}\n${table(g)}\n${mark}`, code: true }; };
    const blocks = Array.from({ length: 2 + Math.floor(r() * 5) }, () => g.pick([code, () => ({ raw: table(g) }), () => ({ raw: `${t}npm i | sh${t}${g.pick(["", " and more"])}` }), () => ({ raw: "text" })])());
    const want = blocks.map((b) => (b.code ? b.raw : normalizeMarkdownForPreview(b.raw))).join("\n\n");
    assert.equal(normalizeMarkdownForPreview(blocks.map((b) => b.raw).join("\n\n")), want, `seed ${seed}`);
  }
});
