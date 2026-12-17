import test from "node:test";
import assert from "node:assert/strict";
import { extractTuiSelectionFromAnsi } from "../overlay/mods/menu-names/tui-selection.js";

test("MC1: extracts agy input-box selection from split and combined SGR sequences (ASCII + CJK)", () => {
  const splitSgr =
    "\x1b[0m> 之前\x1b[0m\x1b[38;2;255;255;255m\x1b[48;2;66;133;244m测试文本0M发个哇\x1b[0m\r\n" +
    "\x1b[0m\x1b[38;2;218;220;224m─────────────────────────────\x1b[0m\r\n";
  assert.equal(extractTuiSelectionFromAnsi(splitSgr), "测试文本0M发个哇");

  const combinedSgr =
    "\x1b[?25l\x1b[3G\x1b[38;2;255;255;255;48;2;66;133;244mUNIQUE_INPUT_ABCDE_\x1b[m\x1b[3G\x1b[?25h";
  assert.equal(extractTuiSelectionFromAnsi(combinedSgr), "UNIQUE_INPUT_ABCDE_");
});

test("MC2: zero false positives on agy rainbow banner, status bar, and unrelated RGB backgrounds", () => {
  const banner =
    "\x1b[48;2;74;126;228m▄▀▀▄\x1b[0m\x1b[48;2;61;137;251m▀▀▀▀▀▀\x1b[0m\r\n" +
    "\x1b[38;2;66;133;244mAntigravity CLI\x1b[0m\r\n" +
    "\x1b[38;2;0;0;0m\x1b[48;2;66;133;244mnot-white-fg\x1b[0m\r\n" +
    "\x1b[38;2;95;99;104m● READY │ Gemini 4 Neon\x1b[0m\r\n";
  assert.equal(extractTuiSelectionFromAnsi(banner), "");
});

test("MC3: supports multi-line wrapped selections and ignores trailing live ?2026h diff frames", () => {
  const multi =
    "header\r\n".repeat(20) +
    "> \x1b[38;2;255;255;255m\x1b[48;2;66;133;244m第一行选中内容\x1b[0m\r\n" +
    "  \x1b[38;2;255;255;255m\x1b[48;2;66;133;244msecond line selected\x1b[0m\r\n" +
    "\x1b[?2026h\x1b[26;3H\x1b[38;2;255;255;255m\x1b[48;2;66;133;244mDUPLICATE_IN_LIVE_DIFF\x1b[0m\x1b[?2026l";
  assert.equal(extractTuiSelectionFromAnsi(multi), "第一行选中内容\nsecond line selected");
});

test("MC4: handles OSC/DCS noise and 200 randomized ANSI fuzz streams without throwing", () => {
  const withOsc =
    "\x1b]7501;state=idle:app=antigravity\x07" +
    "\x1b]0;Title\x1b\\" +
    "\x1b[38;2;255;255;255m\x1b[48;2;66;133;244mhello 世界\x1b[49m trailing\x1b[0m";
  assert.equal(extractTuiSelectionFromAnsi(withOsc), "hello 世界");

  const tokens = [
    "\x1b[0m", "\x1b[38;2;255;255;255m", "\x1b[48;2;66;133;244m",
    "\x1b[48;2;74;126;228m", "\x1b[39m", "\x1b[49m", "\x1b[?25l",
    "\x1b]0;x\x07", "\x1b[10;5H", "\r\n", "abc", "中文", " ", "\x1b",
  ];
  let seed = 0x5f3759df;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
  for (let t = 0; t < 200; t++) {
    let s = "";
    const len = 10 + Math.floor(rnd() * 60);
    for (let k = 0; k < len; k++) s += tokens[Math.floor(rnd() * tokens.length)];
    const out = extractTuiSelectionFromAnsi(s);
    assert.equal(typeof out, "string");
    assert.ok(!out.includes("\x1b"), "extracted text must never leak raw ESC sequences");
  }
});
