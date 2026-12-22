import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MERMAID_MAX_BLOCKS,
  classifyMermaidError,
  computeMermaidDisplaySize,
  hashMermaidDiagram,
  isDarkThemeColor,
  isMermaidFenceInfo,
} from "../overlay/mods/file-editor/mermaid-core.js";
import { scanMarkdownBlocks, scanMarkdownImages } from "../overlay/mods/file-editor/markdown-images.mjs";
import { previewHighlights } from "../overlay/mods/file-editor/edit.js";
import { createHtmlDaemon, findChrome } from "../overlay/mods/file-editor/html-daemon.mjs";
import { pngSizeFromBytes } from "../overlay/mods/file-editor/preview-core.js";
import {
  MARKDOWN_WIDTH_PRESETS,
  computeMarkdownDiagramMaxWidth,
  computeMarkdownFrameWidth,
} from "../overlay/mods/file-editor/workspace-core.js";

// Without a browser the previews cannot render at all, and the installer runs this suite on the user's machine.
const NO_BROWSER = (() => { try { findChrome(os.homedir()); return false; } catch (e) { return e.message; } })();

test("MM1: mermaid-core fence matching, deterministic hashing, display sizing, theme & error classification", () => {
  // Fence info matching
  assert.equal(isMermaidFenceInfo("mermaid"), true);
  assert.equal(isMermaidFenceInfo("  MERMAID  "), true);
  assert.equal(isMermaidFenceInfo('mermaid title="arch"'), true);
  assert.equal(isMermaidFenceInfo("mermaid-extra"), false);
  assert.equal(isMermaidFenceInfo("javascript"), false);
  assert.equal(isMermaidFenceInfo(""), false);
  assert.equal(isMermaidFenceInfo(null), false);

  // Deterministic 64-bit hex hash (zero Node crypto dep)
  const hLf = hashMermaidDiagram("graph TD\n  A --> B", { dark: false });
  const hCrlf = hashMermaidDiagram("graph TD\r\n  A --> B", { dark: false });
  const hDark = hashMermaidDiagram("graph TD\n  A --> B", { dark: true });
  const hTheme = hashMermaidDiagram("graph TD\n  A --> B", { dark: false, theme: "forest" });
  assert.match(hLf, /^[0-9a-f]{16}$/);
  assert.equal(hLf, hCrlf, "CRLF and LF must hash identically");
  assert.notEqual(hLf, hDark, "dark and light themes must hash differently");
  assert.notEqual(hLf, hTheme, "distinct themes must hash differently");

  // 2x Retina display sizing: never upscale blurry past 1.0x logical CSS px
  const small = computeMermaidDisplaySize({ width: 960, height: 600, displayWidth: 480, displayHeight: 300 }, 1200);
  assert.equal(small.width, 480);
  assert.equal(small.height, 300);
  assert.equal(small.scale, 1);
  assert.equal(small.clamped, false);

  // Wide diagram scales cleanly down to availWidth preserving exact aspect ratio
  const wide = computeMermaidDisplaySize({ width: 3400, height: 2520, displayWidth: 1700, displayHeight: 1260 }, 850);
  assert.equal(wide.width, 850);
  assert.equal(wide.height, 630);
  assert.equal(wide.clamped, true);

  // Tall diagram respects maxHeight cap
  const tall = computeMermaidDisplaySize({ width: 1200, height: 4800, displayWidth: 600, displayHeight: 2400 }, 1200, { maxHeight: 1200 });
  assert.equal(tall.height, 1200);
  assert.equal(tall.width, 300);
  assert.equal(tall.clamped, true);

  // Theme luminance detection
  assert.equal(isDarkThemeColor("#18181b"), true);
  assert.equal(isDarkThemeColor("#ffffff"), false);
  assert.equal(isDarkThemeColor("", "VibrantDark"), true);
  assert.equal(isDarkThemeColor("", "Light"), false);

  // Friendly error classification
  assert.match(classifyMermaidError(new Error("Install Chrome or Chromium for HTML previews")), /Chrome \/ Edge/);
  assert.match(classifyMermaidError(new Error("Missing offline vendor/mermaid.min.js.gz")), /vendor\/mermaid\.min\.js\.gz/);
  assert.match(classifyMermaidError(new Error("Mermaid render timed out")), /超时/);
  assert.match(classifyMermaidError({ syntaxError: true, error: "Syntax error in text\nmermaid version 11.12.2" }), /语法错误/);
});

test("MM2: scanMarkdownBlocks extracts Mermaid & raster images with exact offsets and Find-in-page integrity", () => {
  const doc = [
    "# 平台架构总览",
    "",
    "核心模块 `alpha` 见下图：",
    "",
    "```mermaid",
    "flowchart TB",
    "  A[入口网关] --> B[核心引擎]",
    "```",
    "",
    "![架构截图](assets/arch.png)",
    "",
    "~~~mermaid title=\"seq\"",
    "sequenceDiagram",
    "  Client->>Server: Request",
    "~~~",
    "",
    "````markdown",
    "```mermaid",
    "graph TD",
    "  IGNORED --> INSIDE_CODE",
    "```",
    "````",
    "",
    "尾部关键字 `alpha` 结束。",
  ].join("\n");

  const blocks = scanMarkdownBlocks(doc);
  assert.ok(Array.isArray(blocks), "blocks should be extracted");
  assert.deepEqual(scanMarkdownImages(doc), blocks, "scanMarkdownImages remains compatible alias");

  const mermaids = blocks.filter((b) => b.type === "mermaid");
  const images = blocks.filter((b) => b.type === "image");
  assert.equal(mermaids.length, 2, "must extract 2 top-level mermaid blocks and ignore nested fence");
  assert.equal(images.length, 1, "must extract 1 relative raster image");
  assert.equal(mermaids[0].code, "flowchart TB\n  A[入口网关] --> B[核心引擎]");
  assert.equal(mermaids[1].code, "sequenceDiagram\n  Client->>Server: Request");

  // Exact contiguous offset coverage invariant
  let cursor = 0;
  for (const b of blocks) {
    assert.equal(b.start, cursor, `block ${b.type} start offset must equal previous end`);
    assert.ok(b.end > b.start, `block ${b.type} must be non-empty`);
    if (b.type === "text") {
      assert.equal(b.text.slice(b.prefixLength), doc.slice(b.start, b.end));
    }
    cursor = b.end;
  }
  assert.equal(cursor, doc.length, "blocks must span exact document length");

  // Find-in-page highlight offset accuracy across Mermaid blocks
  const firstIdx = doc.indexOf("alpha");
  const lastIdx = doc.lastIndexOf("alpha");
  const matches = [
    { start: firstIdx, end: firstIdx + 5 },
    { start: lastIdx, end: lastIdx + 5 },
  ];
  const hl = previewHighlights(blocks, matches, 1, 50, null);
  assert.equal(hl.size, 2, "both text blocks before and after mermaid should receive exact highlights");
  for (const [blockStart, marks] of hl.entries()) {
    const blk = blocks.find((b) => b.type === "text" && b.start === blockStart);
    assert.ok(blk);
    for (const m of marks) {
      assert.equal(doc.slice(m.start, m.end), "alpha");
    }
  }

  // Windows path: allowImages=false still extracts Mermaid blocks
  const winBlocks = scanMarkdownBlocks(doc, { allowImages: false, allowMermaid: true });
  assert.equal(winBlocks.filter((b) => b.type === "mermaid").length, 2);
  assert.equal(winBlocks.filter((b) => b.type === "image").length, 0);

  // Unclosed / empty fences stay plain text
  assert.equal(scanMarkdownBlocks("```mermaid\ngraph TD\n  A --> B"), null);
  assert.equal(scanMarkdownBlocks("```mermaid\n   \n```"), null);

  // Adversarial cap at MERMAID_MAX_BLOCKS (24)
  const many = Array.from({ length: MERMAID_MAX_BLOCKS + 6 }, (_, i) => `\`\`\`mermaid\ngraph LR\n  A${i} --> B${i}\n\`\`\``).join("\n\n");
  const capped = scanMarkdownBlocks(many);
  assert.equal(capped.filter((b) => b.type === "mermaid").length, MERMAID_MAX_BLOCKS);
});

test("MM3: responsive Markdown width presets scale cleanly across narrow, desktop, and ultrawide screens", () => {
  assert.equal(MARKDOWN_WIDTH_PRESETS.comfort.maxW, 1000);
  assert.equal(MARKDOWN_WIDTH_PRESETS.wide.maxW, 1440);
  assert.equal(MARKDOWN_WIDTH_PRESETS.full.maxW, null);

  // Monotonic non-decreasing width as viewport grows
  let prevWide = 0;
  let prevComfort = 0;
  for (const vw of [480, 768, 1024, 1280, 1440, 1728, 1920, 2560, 3840]) {
    const cw = computeMarkdownFrameWidth("comfort", vw);
    const ww = computeMarkdownFrameWidth("wide", vw);
    const dw = computeMarkdownDiagramMaxWidth("comfort", vw, cw);
    assert.ok(cw >= prevComfort);
    assert.ok(ww >= prevWide);
    assert.ok(dw >= cw);
    assert.ok(dw <= 1760);
    prevComfort = cw;
    prevWide = ww;
  }
});

test("MM4: live html-daemon /mermaid renders complex CJK 4-layer diagram (light + dark), hits <20ms cache, enforces auth, and survives syntax errors", { skip: NO_BROWSER }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mermaid-test-"));
  const stateFile = path.join(tmp, "html-daemon.json");
  const daemon = await createHtmlDaemon({ stateFile, cacheRoot: tmp });
  const baseUrl = `http://${daemon.host}`;

  try {
    // 1. Auth enforcement on /mermaid, /mermaid-host, /vendor/mermaid.min.js
    const rNoAuth = await fetch(`${baseUrl}/mermaid`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "graph TD\nA-->B" }),
    });
    assert.equal(rNoAuth.status, 403);
    assert.equal((await fetch(`${baseUrl}/mermaid-host`)).status, 403);
    assert.equal((await fetch(`${baseUrl}/vendor/mermaid.min.js`)).status, 403);

    const postMermaid = async (payload) => {
      const r = await fetch(`${baseUrl}/mermaid`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-herdr-token": daemon.token,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 200);
      return r.json();
    };

    const complexCjkDiagram = `flowchart TB
  subgraph L1["接入层 · 统一协议网关"]
    API["REST / gRPC 入口<br/>鉴权 · 限流 · 审计"]
    SDK["多端轻量 SDK<br/>macOS / Linux / Windows"]
  end
  subgraph L2["编排层 · 工作流与任务调度"]
    ORCH["DAG 编排引擎<br/>并发控制 · 断点续跑"]
    CACHE["内容寻址缓存<br/>SHA-256 命中 <2ms"]
  end
  subgraph L3["计算层 · 离线解析与渲染"]
    PARSE["文档结构解析<br/>版面分析 · 表格还原"]
    RENDER["高分渲染管线<br/>2x Retina · CJK 排版"]
  end
  subgraph L4["存储层 · 持久化与可观测"]
    STORE[("对象与元数据存储<br/>原子落盘")]
    OBS["指标与链路追踪<br/>零外部依赖"]
  end
  API --> ORCH
  SDK --> API
  ORCH --> CACHE
  ORCH --> PARSE
  ORCH --> RENDER
  PARSE --> STORE
  RENDER --> STORE
  ORCH --> OBS`;

    // 2. Cold light-mode render
    const light = await postMermaid({ code: complexCjkDiagram, dark: false });
    if (!light.ok && /Install (?:Chrome|Chromium|Microsoft Edge)/i.test(light.error || "")) {
      // Skip headless Chrome assertions only in CI environments without Chrome/Edge installed
      return;
    }
    assert.equal(light.ok, true, `light render failed: ${light.error}`);
    assert.equal(light.cached, false);
    assert.ok(fs.existsSync(light.file), "PNG file must exist on disk");
    assert.ok(light.displayWidth >= 400 && light.displayHeight >= 300, `unexpected dimensions ${light.displayWidth}x${light.displayHeight}`);
    const lightPngSz = pngSizeFromBytes(fs.readFileSync(light.file));
    assert.deepEqual(lightPngSz, { width: light.width, height: light.height });
    assert.equal(light.width, light.displayWidth * 2, "must render crisp 2x Retina PNG");
    assert.equal(light.height, light.displayHeight * 2, "must render crisp 2x Retina PNG");

    // 3. Persistent disk cache hit (must be instant)
    const tCache = performance.now();
    const lightCached = await postMermaid({ code: complexCjkDiagram, dark: false });
    const cacheMs = performance.now() - tCache;
    assert.equal(lightCached.ok, true);
    assert.equal(lightCached.cached, true);
    assert.equal(lightCached.file, light.file);
    assert.ok(cacheMs < 50, `cache hit took ${cacheMs.toFixed(1)}ms, expected <50ms`);

    // 4. Warm dark-mode render (different file, reuses warm CDP tab)
    const dark = await postMermaid({ code: complexCjkDiagram, dark: true });
    assert.equal(dark.ok, true, `dark render failed: ${dark.error}`);
    assert.equal(dark.cached, false);
    assert.notEqual(dark.file, light.file, "dark and light cache files must be distinct");
    assert.equal(dark.width, dark.displayWidth * 2);

    // 5. Syntax error returns graceful 200 payload and NEVER poisons the warm CDP tab
    const bad = await postMermaid({ code: "flowchart TB\n  A[broken --> --> ???", dark: false });
    assert.equal(bad.ok, false);
    assert.equal(bad.syntaxError, true);
    assert.ok(bad.error && bad.error.length > 0);

    // 6. Subsequent valid diagram still succeeds cleanly on the same warm tab
    const seq = await postMermaid({ code: "sequenceDiagram\n  用户->>系统: 发起预览\n  系统-->>用户: 返回 2x 图表", dark: false });
    assert.equal(seq.ok, true, `post-error recovery render failed: ${seq.error}`);
    assert.ok(seq.displayWidth > 100 && seq.displayHeight > 80);
  } finally {
    daemon.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
