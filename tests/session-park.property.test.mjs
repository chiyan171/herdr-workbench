// Property-based tests for Session Park (core.js & park.mjs): safety invariants, ANSI/OSC parsing, collision-free Hopback matching, PID lockfile.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_NAMES,
  SHELL_NAMES,
  cleanTitle,
  decideQuitAction,
  isBackAtShell,
  isParkEnabled,
  isSafeAgentTarget,
  matchFromHopback,
  normalizeAgentKey,
  normalizeResumeCmd,
  parseArgs,
  parseResumeFromScreen,
  shellQuote,
} from "../overlay/mods/session-park/core.js";
import { acquireLock, isPidAlive, releaseLock } from "../overlay/mods/session-park/park.mjs";

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];

// SP1: cleanTitle filters noise, paths, IDs, cwd basenames, and caps length <= 64
test("SP1: cleanTitle filters spinners, paths, user@host, IDs, cwd basenames, and enforces <=64 chars across 300 inputs", () => {
  const rejected = [
    "", "   ", "~", "zsh", "Claude Code", "Antigravity CLI",
    "/Users/me/project", "~/code/app", "C:\\work\\repo",
    "dev@box:~/repo", "t1a", "box/t4h", "12345",
    "⠋ ", "✳ claude", "π - pi", "OC | opencode",
  ];
  for (const r of rejected) assert.equal(cleanTitle(r, "claude", "/tmp/my-repo"), null, `should reject ${JSON.stringify(r)}`);
  assert.equal(cleanTitle("my-repo", "claude", "/tmp/my-repo/"), null);
  assert.equal(cleanTitle("⠋ Fix auth race condition", "claude", "/tmp/repo"), "Fix auth race condition");
  assert.equal(cleanTitle("✳ Refactor SQLite WAL", "claude", "/tmp/repo"), "Refactor SQLite WAL");

  const rng = makeRng(7001);
  const words = ["Fix", "Refactor", "Audit", "优化", "测试", "Parser", "Daemon", "Cache", "Index"];
  for (let i = 0; i < 300; i++) {
    const len = 1 + Math.floor(rng() * 18);
    const body = Array.from({ length: len }, () => pick(rng, words)).join(" ");
    const out = cleanTitle("⠋ " + body, "claude", "/tmp/other");
    assert.ok(typeof out === "string" && out.length > 0 && out.length <= 64);
    if (body.length > 64) assert.ok(out.endsWith("…"));
  }
});

// SP2: Formal safety invariant — isSafeAgentTarget NEVER targets bare shells, dead terms, same-PID, or non-agents
test("SP2: isSafeAgentTarget strictly rejects bare shells, dead terms, same-PID, and unknown processes across 500 states", () => {
  const rng = makeRng(7002);
  const shells = [...SHELL_NAMES];
  const agents = [...AGENT_NAMES];
  for (let i = 0; i < 500; i++) {
    const shell = pick(rng, shells);
    const agent = pick(rng, agents);
    const pid = 1000 + i;

    // Bare shell must NEVER be targeted (would close user's zsh tab with ctrl+d!)
    assert.equal(isSafeAgentTarget({ state: "live", pid, argv: [`/bin/${shell}`], foreground: { pid, name: shell } }), false);
    assert.equal(isBackAtShell({ state: "live", pid, foreground: { pid, name: shell } }), true);

    // Dead terminal must NEVER be targeted
    assert.equal(isSafeAgentTarget({ state: "dead", pid, argv: [`/bin/${shell}`], foreground: { pid: pid + 1, name: agent } }), false);

    // Non-shell-wrapped standalone agent (argv0 is agent, fgPid === pid) must NEVER be targeted
    assert.equal(isSafeAgentTarget({ state: "live", pid, argv: [agent], foreground: { pid, name: agent }, status: { app: agent } }), false);

    // Shell-wrapped live agent with distinct fgPid MUST be targeted
    assert.equal(isSafeAgentTarget({ state: "live", pid, argv: [`-${shell}`], foreground: { pid: pid + 50, name: agent } }), true);
    assert.equal(isBackAtShell({ state: "live", pid, foreground: { pid: pid + 50, name: agent } }), false);
  }
});

// SP3: parseResumeFromScreen strips OSC + CSI ANSI escapes and extracts clean resume commands (CE-12 regression)
test("SP3 [CE-12]: parseResumeFromScreen strips CSI/OSC escapes, normalizes codex, and trims trailing punctuation", () => {
  const cases = [
    ["\x1b]8;;https://example.com\x07\x1b[32magy --conversation 59093d1b-8716-4f56\x1b[0m\x1b]8;;\x07", "agy --conversation 59093d1b-8716-4f56"],
    ["Run: \x1b[1mclaude --resume sess_abc12345\x1b[0m\r\n", "claude --resume sess_abc12345"],
    ["Resume with codex resume 019a1234-5678-9abc\n", "codex --no-daemon resume 019a1234-5678-9abc"],
    ["codex --no-daemon resume 019a1234-5678-9abc", "codex --no-daemon resume 019a1234-5678-9abc"],
    ["opencode --session ses_98765432", "opencode --session ses_98765432"],
    ["\x1b]0;pi title\x07Hint: (pi --session /tmp/s-123.jsonl).\n", "pi --session /tmp/s-123.jsonl"],
    ["gemini --resume gem_abcdef12", "gemini --resume gem_abcdef12"],
  ];
  for (const [screen, expected] of cases) {
    assert.equal(parseResumeFromScreen(screen), expected);
  }
  assert.equal(normalizeResumeCmd("codex resume abcdef1234"), "codex --no-daemon resume abcdef1234");
  assert.equal(normalizeAgentKey("agy", ""), "antigravity");
  assert.deepEqual(parseArgs(["--detach", "--mode", "quit", "--wait-ms", "500"]), { detach: true, mode: "quit", "wait-ms": "500" });
});

// SP4: matchFromHopback collision-freedom for multiple panes in same cwd (CE-13 regression)
test("SP4 [CE-13]: matchFromHopback assigns distinct sessions to multiple panes in the same cwd", () => {
  const sessions = [
    { id: "s1", agent: "claude", directory: "/tmp/repo", title: "Alpha", resume_command: ["claude", "--resume", "id_11111111"] },
    { id: "s2", agent: "claude", directory: "/tmp/repo", title: "Beta", resume_command: ["claude", "--resume", "id_22222222"] },
    { id: "s3", agent: "codex", directory: "/tmp/repo", title: "Gamma", resume_command: ["codex", "resume", "id_33333333"] },
  ];
  const used = new Set();
  const cmd1 = matchFromHopback(sessions, { app: "claude", cwd: "/tmp/repo", title: "" }, used);
  const cmd2 = matchFromHopback(sessions, { app: "claude", cwd: "/tmp/repo", title: "" }, used);
  const cmd3 = matchFromHopback(sessions, { app: "claude", cwd: "/tmp/repo", title: "" }, used);
  const cmd4 = matchFromHopback(sessions, { app: "codex", cwd: "/tmp/repo", title: "" }, used);

  assert.equal(cmd1, "claude --resume id_11111111");
  assert.equal(cmd2, "claude --resume id_22222222");
  assert.equal(cmd3, null, "exhausted pool must not reuse already-assigned session");
  assert.equal(cmd4, "codex --no-daemon resume id_33333333");
});

// SP5: shellQuote safety across 200 adversarial strings
test("SP5: shellQuote safely quotes spaces, quotes, metacharacters, and empty strings across 200 inputs", () => {
  assert.equal(shellQuote(""), "''");
  assert.equal(shellQuote("simple-flag_1.2"), "simple-flag_1.2");
  const rng = makeRng(7005);
  const chars = ["a", " ", "'", '"', "$", "`", ";", "&", "|", "(", ")", "\n", "中", "/"];
  for (let i = 0; i < 200; i++) {
    const s = Array.from({ length: 1 + Math.floor(rng() * 16) }, () => pick(rng, chars)).join("");
    const q = shellQuote(s);
    assert.ok(q.length > 0);
    if (!/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) {
      assert.ok(q.startsWith("'") && q.endsWith("'"), `unsafe token must be single-quoted: ${q}`);
    }
  }
});

// SP6: PID-aware lockfile blocks live PID and immediately reclaims dead PID (CE-14 regression)
test("SP6 [CE-14]: acquireLock blocks live holder and immediately reclaims dead-PID lock without 60s stall", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-park-lock-"));
  const lockDir = path.join(tmp, ".park.lock");
  try {
    assert.equal(isPidAlive(process.pid), true);
    assert.equal(isPidAlive(99999999), false);

    assert.equal(acquireLock(lockDir, { pid: process.pid }), true);
    // Live holder must block concurrent acquire
    assert.equal(acquireLock(lockDir, { pid: process.pid }), false);

    // Simulate dead process holding the lock (without waiting 60s!)
    fs.writeFileSync(path.join(lockDir, "pid"), "99999999\n", "utf8");
    assert.equal(acquireLock(lockDir, { pid: process.pid }), true, "dead PID lock must be reclaimed immediately");
    assert.equal(fs.readFileSync(path.join(lockDir, "pid"), "utf8").trim(), String(process.pid));

    releaseLock(lockDir);
    assert.equal(fs.existsSync(lockDir), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// SP7: Session Park Cmd+Q toggle switch (isParkEnabled & decideQuitAction) across all combinations
test("SP7: isParkEnabled defaults true and decideQuitAction respects toggle across quit, quit-keep, and close", () => {
  assert.equal(isParkEnabled(undefined, undefined), true);
  assert.equal(isParkEnabled(undefined, false), false);
  assert.equal(isParkEnabled(undefined, true), true);
  assert.equal(isParkEnabled(false, true), false);
  assert.equal(isParkEnabled(true, false), true);

  // Cmd+Q with toggle ON -> parks and quits; with toggle OFF -> quits without parking
  assert.deepEqual(decideQuitAction({ mode: "quit", enabled: true }), { park: true, quit: true });
  assert.deepEqual(decideQuitAction({ mode: "quit", enabled: false }), { park: false, quit: true });

  // Cmd+Alt+Q always quits without parking regardless of toggle
  assert.deepEqual(decideQuitAction({ mode: "quit-keep", enabled: true }), { park: false, quit: true });
  assert.deepEqual(decideQuitAction({ mode: "quit-keep", enabled: false }), { park: false, quit: true });

  // Window close respects both enabled and skipClosePark
  assert.deepEqual(decideQuitAction({ mode: "close", enabled: true, skipClosePark: false }), { park: true, quit: false });
  assert.deepEqual(decideQuitAction({ mode: "close", enabled: false, skipClosePark: false }), { park: false, quit: false });
  assert.deepEqual(decideQuitAction({ mode: "close", enabled: true, skipClosePark: true }), { park: false, quit: false });
});
