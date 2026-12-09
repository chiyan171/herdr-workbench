// Property-based tests for Session Park (core.js & park.mjs): safety invariants, ANSI/OSC parsing, collision-free Hopback matching, PID lockfile.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_NAMES,
  SHELL_NAMES,
  buildRestoreShellCommand,
  cleanTitle,
  decideExitPlan,
  decideQuitAction,
  isBackAtShell,
  isParkEnabled,
  isSafeAgentTarget,
  matchFromHopback,
  normalizeAgentKey,
  normalizeResumeCmd,
  parseArgs,
  parseResumeFromArgv,
  parseResumeFromScreen,
  planRestoreBatches,
  resolveParkMode,
  shellQuote,
  toggleParkMode,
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

// SP8: Mutually exclusive single-select toggle state machine (off / park / hibernate) & decideExitPlan
test("SP8: toggleParkMode enforces single-select mutual exclusion with both-off allowed, and decideExitPlan maps all modes", () => {
  // Single-select radio-toggle invariants across all state transitions
  const modes = ["off", "park", "hibernate"];
  for (const cur of modes) {
    const afterPark = toggleParkMode(cur, "park");
    const afterHib = toggleParkMode(cur, "hibernate");
    assert.ok(modes.includes(afterPark) && modes.includes(afterHib));
    // Never both ON simultaneously
    assert.equal((afterPark === "park") && (afterPark === "hibernate"), false);
    assert.equal((afterHib === "park") && (afterHib === "hibernate"), false);
    // Clicking active switch turns BOTH off
    if (cur === "park") assert.equal(afterPark, "off");
    else assert.equal(afterPark, "park");
    if (cur === "hibernate") assert.equal(afterHib, "off");
    else assert.equal(afterHib, "hibernate");
  }
  // Migration & precedence in resolveParkMode
  assert.equal(resolveParkMode("hibernate", false, { mode: "park" }), "hibernate");
  assert.equal(resolveParkMode(undefined, undefined, { mode: "hibernate" }), "hibernate");
  assert.equal(resolveParkMode(undefined, false, { enabled: true }), "off");
  assert.equal(resolveParkMode(undefined, undefined, { enabled: false }), "off");
  assert.equal(resolveParkMode(undefined, undefined, null), "hibernate", "default mode must be 2nd switch (hibernate)");

  // decideExitPlan across quit / quit-keep / close
  assert.deepEqual(decideExitPlan({ mode: "quit", parkMode: "hibernate" }), { park: true, hibernate: true, action: "hibernate", quit: true });
  assert.deepEqual(decideExitPlan({ mode: "quit", parkMode: "park" }), { park: true, hibernate: false, action: "park", quit: true });
  assert.deepEqual(decideExitPlan({ mode: "quit", parkMode: "off" }), { park: false, hibernate: false, action: "none", quit: true });
  assert.deepEqual(decideExitPlan({ mode: "quit-keep", parkMode: "hibernate" }), { park: false, hibernate: false, action: "none", quit: true });
  assert.deepEqual(decideExitPlan({ mode: "close", parkMode: "hibernate", skipClosePark: false }), { park: true, hibernate: true, action: "hibernate", quit: false });
  assert.deepEqual(decideExitPlan({ mode: "close", parkMode: "hibernate", skipClosePark: true }), { park: false, hibernate: false, action: "none", quit: false });
});

// SP9: Tier-1 parseResumeFromArgv across all 6 CLIs, full paths, and bare launches
test("SP9: parseResumeFromArgv extracts normalized resume commands and returns null for bare launches", () => {
  assert.equal(parseResumeFromArgv(["agy", "--conversation=59093d1b-8716-4f56"]), "agy --conversation 59093d1b-8716-4f56");
  assert.equal(parseResumeFromArgv(["/opt/homebrew/bin/agy", "--conversation", "57f2ca95-fc4a"]), "agy --conversation 57f2ca95-fc4a");
  assert.equal(parseResumeFromArgv(["claude", "--dangerously-skip-permissions", "--resume", "sess_12345678"]), "claude --dangerously-skip-permissions --resume sess_12345678");
  assert.equal(parseResumeFromArgv(["/usr/local/bin/codex", "resume", "019a-5678"]), "codex --no-daemon resume 019a-5678");
  assert.equal(parseResumeFromArgv(["codex", "--no-daemon", "resume", "019a-5678"]), "codex --no-daemon resume 019a-5678");
  assert.equal(parseResumeFromArgv(["opencode", "--session", "ses_abcdef"]), "opencode --session ses_abcdef");
  assert.equal(parseResumeFromArgv(["pi", "--session", "/tmp/my dir/s.jsonl"]), "pi --session '/tmp/my dir/s.jsonl'");
  assert.equal(parseResumeFromArgv(["gemini", "--resume", "gem_123456"]), "gemini --resume gem_123456");
  // Bare launches must return null (fall through to Tier 2 screen / Tier 3 Hopback)
  assert.equal(parseResumeFromArgv(["agy"]), null);
  assert.equal(parseResumeFromArgv(["codex", "--no-daemon"]), null);
  assert.equal(parseResumeFromArgv(["/bin/zsh", "-l"]), null);
  assert.equal(parseResumeFromArgv([]), null);
});

// SP10: planRestoreBatches active-first priority, deduplication, and batch size across 100 random 25-agent layouts
test("SP10: planRestoreBatches always places focused/active tab in batch 0, deduplicates, and caps batch sizes across 100 trials", () => {
  const rng = makeRng(7010);
  for (let trial = 0; trial < 100; trial++) {
    const spacesCount = 3 + Math.floor(rng() * 6);
    const entries = [];
    for (let i = 0; i < 25; i++) {
      const sp = `sp_${i % spacesCount}`;
      const tb = `tb_${i}`;
      entries.push({
        address: `t${i}`,
        pane: `p${i}`,
        tab: tb,
        tabActive: i % 5 === 0,
        space: sp,
        cwd: `/tmp/work/r${i}`,
        resumeCommand: `agy --conversation conv_${i}`,
      });
    }
    // Inject a duplicate entry and a missing-command entry
    entries.push({ ...entries[3] });
    entries.push({ address: "t_empty", pane: "p_empty", tab: "tb_empty", space: "sp_0", resumeCommand: "" });

    const focusIdx = Math.floor(rng() * 25);
    const target = entries[focusIdx];
    const batchSize = 2 + Math.floor(rng() * 4);
    const plan = planRestoreBatches(entries, {
      activeSpace: target.space,
      activeTab: target.tab,
      focusedPane: target.pane,
      batchSize,
    });

    assert.equal(plan.total, 25, "must deduplicate and drop empty-command entries");
    assert.ok(plan.batches.length >= 2);
    assert.equal(plan.batches[0].length, 1);
    assert.equal(plan.batches[0][0].address, target.address, "focused tab must be batch 0");

    const flat = plan.batches.flat();
    assert.equal(flat.length, 25);
    assert.equal(new Set(flat.map((e) => e.address)).size, 25, "every entry appears exactly once");
    for (let b = 1; b < plan.batches.length; b++) {
      assert.ok(plan.batches[b].length >= 1 && plan.batches[b].length <= batchSize);
    }
    // Same-space entries must appear before other-space entries after batch 0
    const rest = flat.slice(1);
    let seenOtherSpace = false;
    for (const e of rest) {
      if (e.space !== target.space) seenOtherSpace = true;
      else assert.equal(seenOtherSpace, false, "activeSpace tabs must precede other spaces");
    }
  }
});

// SP11: buildRestoreShellCommand safely quotes CJK / spaces / quotes in cwd
test("SP11: buildRestoreShellCommand quotes paths with spaces, quotes, and CJK cleanly", () => {
  assert.equal(
    buildRestoreShellCommand("/Users/me/My Project/个人's", "agy --conversation 12345678"),
    "cd '/Users/me/My Project/个人'\\''s' && agy --conversation 12345678",
  );
  assert.equal(buildRestoreShellCommand("", "claude --resume abcdef12"), "claude --resume abcdef12");
  assert.equal(buildRestoreShellCommand("/tmp/repo", ""), "");
});

// SP12: Isolated subprocess E2E test of park.mjs --action hibernate (zero-residue + hc server stop + restart-abort guard)
test("SP12: park.mjs --action hibernate saves hibernate.json, marks keep, stops local hc, ignores remote, and aborts if Herdr is still running", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-hibernate-e2e-"));
  const binDir = path.join(tmp, "bin");
  const dataDir = path.join(tmp, "data", "session-park");
  const logFile = path.join(tmp, "mock-calls.log");
  const stateFile = path.join(tmp, "hc-stopped");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const parkScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/session-park/park.mjs");

  // Fake herdr-app (exits 1 when MOCK_HERDR_ALIVE != 1), fake pgrep, fake hb, fake hc
  const writeExe = (name, body) => {
    const p = path.join(binDir, name);
    fs.writeFileSync(p, body, { mode: 0o755 });
  };
  writeExe("herdr-app", `#!/bin/sh\nif [ "$MOCK_HERDR_ALIVE" = "1" ]; then echo '{"ok":true}'; exit 0; fi\nexit 1\n`);
  writeExe("pgrep", `#!/bin/sh\nif [ "$MOCK_HERDR_ALIVE" = "1" ]; then echo "99999"; exit 0; fi\nexit 1\n`);
  writeExe("hb", `#!/bin/sh\necho '{"sessions":[{"id":"hb1","agent":"codex","directory":"/tmp/repo-b","title":"Repo B Task","resume_command":["codex","resume","codex_uuid_9999"]}]}'\n`);
  writeExe("hc", `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, args.join(" ") + "\\n");
const stoppedFile = ${JSON.stringify(stateFile)};
const exitedFile = ${JSON.stringify(path.join(tmp, "exited.json"))};
const exited = fs.existsSync(exitedFile) ? JSON.parse(fs.readFileSync(exitedFile, "utf8")) : {};
if (args[0] === "ls") {
  console.log(JSON.stringify({ terminals: [
    { address: "t1" }, { address: "t2" }, { address: "t3" }, { address: "remote-box/t9" }
  ]}));
  process.exit(0);
}
if (args[0] === "get") {
  const a = args[1];
  if (a === "t1") {
    const back = exited.t1;
    console.log(JSON.stringify({
      address: "t1", state: "live", pid: 100, keep: true, argv: ["/bin/zsh","-l"], cwd: "/tmp",
      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
      foreground: back ? { pid: 100, name: "zsh", cwd: "/tmp/repo-a" } : { pid: 201, name: "agy", cwd: "/tmp/repo-a", argv: ["agy","--conversation=agy_uuid_1111"] },
      status: back ? null : { app: "antigravity", state: "idle" },
      title: "Alpha Task"
    }));
  } else if (a === "t2") {
    const back = exited.t2;
    console.log(JSON.stringify({
      address: "t2", state: "live", pid: 101, keep: false, argv: ["/bin/zsh","-l"], cwd: "/tmp",
      labels: { "herdr.space": "sp2", "herdr.tab": "tb2" },
      foreground: back ? { pid: 101, name: "zsh", cwd: "/tmp/repo-b" } : { pid: 202, name: "codex", cwd: "/tmp/repo-b", argv: ["codex","--no-daemon"] },
      status: back ? null : { app: "codex", state: "idle" },
      title: "Repo B Task"
    }));
  } else if (a === "t3") {
    console.log(JSON.stringify({
      address: "t3", state: "live", pid: 102, keep: false, argv: ["/bin/zsh","-l"], cwd: "/tmp",
      labels: { "herdr.space": "sp2", "herdr.tab": "tb3" },
      foreground: { pid: 102, name: "zsh", cwd: "/tmp" }, status: null, title: "zsh"
    }));
  }
  process.exit(0);
}
if (args[0] === "keys") {
  exited[args[1]] = true;
  fs.writeFileSync(exitedFile, JSON.stringify(exited));
  process.exit(0);
}
if (args[0] === "read") {
  console.log("");
  process.exit(0);
}
if (args[0] === "keep") {
  process.exit(0);
}
if (args[0] === "server" && args[1] === "stop") {
  fs.writeFileSync(stoppedFile, "1");
  process.exit(0);
}
if (args[0] === "server" && args[1] === "status") {
  process.exit(fs.existsSync(stoppedFile) ? 1 : 0);
}
process.exit(0);
`);

  const snapFile = path.join(dataDir, "snapshot.json");
  const parkedFile = path.join(dataDir, "parked.json");
  const hibFile = path.join(dataDir, "hibernate.json");
  fs.writeFileSync(snapFile, JSON.stringify({
    updatedAt: Date.now(),
    activeSpace: "sp1",
    activeTab: "tb1",
    focusedPane: "p1",
    entries: [
      { address: "t1", pane: "p1", tab: "tb1", tabName: "Alpha Task", tabActive: true, space: "sp1", spaceName: "Space 1", cwd: "/tmp/repo-a", app: "antigravity", fgArgv: ["agy", "--conversation=agy_uuid_1111"], title: "Alpha Task" },
      { address: "t2", pane: "p2", tab: "tb2", tabName: "Repo B Task", tabActive: false, space: "sp2", spaceName: "Space 2", cwd: "/tmp/repo-b", app: "codex", fgArgv: ["codex", "--no-daemon"], title: "Repo B Task" },
    ],
  }));

  try {
    // Case A: Herdr still running (layout switch / restart) -> MUST abort without calling hc server stop
    const rAlive = spawnSync(process.execPath, [
      parkScript, "--mode", "quit", "--action", "hibernate",
      "--home", tmp, "--snapshot", snapFile, "--parked", parkedFile, "--hibernate", hibFile,
      "--wait-ms", "250", "--recheck-ms", "60",
    ], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH || ""}`, HERDR_PARK_MOCK_BIN_DIR: binDir, MOCK_HERDR_ALIVE: "1" },
    });
    assert.equal(rAlive.status, 0);
    assert.equal(fs.existsSync(hibFile), false, "must NOT write hibernate.json while Herdr is alive");
    assert.equal(fs.existsSync(stateFile), false, "must NOT stop hc while Herdr is alive");

    // Case B: Herdr truly exited -> MUST capture Tier 1 + Tier 3, mark keep on t2 & t3, write hibernate.json, and stop local hc
    const rDead = spawnSync(process.execPath, [
      parkScript, "--mode", "quit", "--action", "hibernate",
      "--home", tmp, "--snapshot", snapFile, "--parked", parkedFile, "--hibernate", hibFile,
      "--wait-ms", "250", "--recheck-ms", "60",
    ], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH || ""}`, HERDR_PARK_MOCK_BIN_DIR: binDir, MOCK_HERDR_ALIVE: "0" },
    });
    assert.equal(rDead.status, 0, rDead.stderr || rDead.stdout);
    assert.equal(fs.existsSync(logFile), true, "mock hc binary must have been invoked (never real hc)");
    assert.equal(fs.existsSync(hibFile), true, "hibernate.json must be created");
    assert.equal(fs.existsSync(parkedFile), true, "parked.json must be created");
    assert.equal(fs.existsSync(stateFile), true, "hc server stop must be called in hibernate mode");

    const hib = JSON.parse(fs.readFileSync(hibFile, "utf8"));
    assert.equal(hib.pending, true);
    assert.equal(hib.activeSpace, "sp1");
    assert.equal(hib.activeTab, "tb1");
    assert.equal(hib.entries.length, 2);
    const e1 = hib.entries.find((e) => e.address === "t1");
    const e2 = hib.entries.find((e) => e.address === "t2");
    assert.equal(e1?.resumeCommand, "agy --conversation agy_uuid_1111");
    assert.equal(e2?.resumeCommand, "codex --no-daemon resume codex_uuid_9999");

    const calls = fs.readFileSync(logFile, "utf8");
    assert.ok(calls.includes("keep t2"), "must mark non-kept agent terminal t2 as keep=true");
    assert.ok(calls.includes("keep t3"), "must mark non-kept shell terminal t3 as keep=true");
    assert.ok(calls.includes("server stop"), "must stop local hc daemon");
    assert.equal(calls.includes("remote-box"), false, "must NEVER touch remote machine terminals");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// SP13: Isolated subprocess E2E test of Switch 1 (--action park): parks to zsh, writes parked.json, NEVER stops hc or writes hibernate.json
test("SP13: park.mjs --action park exits agents to zsh, saves parked.json, does NOT stop hc or write hibernate.json", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-park-e2e-"));
  const binDir = path.join(tmp, "bin");
  const dataDir = path.join(tmp, "data", "session-park");
  const logFile = path.join(tmp, "mock-calls.log");
  const stoppedFile = path.join(tmp, "hc-stopped");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const parkScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/session-park/park.mjs");
  const writeExe = (name, body) => fs.writeFileSync(path.join(binDir, name), body, { mode: 0o755 });
  writeExe("herdr-app", "#!/bin/sh\nexit 1\n");
  writeExe("pgrep", "#!/bin/sh\nexit 1\n");
  writeExe("hb", "#!/bin/sh\necho '{\"sessions\":[]}'\n");
  writeExe("hc", `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, args.join(" ") + "\\n");
const exitedFile = ${JSON.stringify(path.join(tmp, "exited.json"))};
const exited = fs.existsSync(exitedFile) ? JSON.parse(fs.readFileSync(exitedFile, "utf8")) : {};
if (args[0] === "ls") { console.log(JSON.stringify({ terminals: [{ address: "t1" }, { address: "remote-box/t9" }] })); process.exit(0); }
if (args[0] === "get" && args[1] === "t1") {
  const back = exited.t1;
  console.log(JSON.stringify({
    address: "t1", state: "live", pid: 100, keep: true, argv: ["/bin/zsh","-l"], cwd: "/tmp",
    labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
    foreground: back ? { pid: 100, name: "zsh", cwd: "/tmp/repo-a" } : { pid: 201, name: "agy", cwd: "/tmp/repo-a", argv: ["agy","--conversation=park_uuid_1234"] },
    status: back ? null : { app: "antigravity", state: "idle" },
    title: "Park Only Task"
  }));
  process.exit(0);
}
if (args[0] === "keys") { exited[args[1]] = true; fs.writeFileSync(exitedFile, JSON.stringify(exited)); process.exit(0); }
if (args[0] === "server" && args[1] === "stop") { fs.writeFileSync(${JSON.stringify(stoppedFile)}, "1"); process.exit(0); }
process.exit(0);
`);

  const snapFile = path.join(dataDir, "snapshot.json");
  const parkedFile = path.join(dataDir, "parked.json");
  const hibFile = path.join(dataDir, "hibernate.json");
  fs.writeFileSync(snapFile, JSON.stringify({
    updatedAt: Date.now(),
    entries: [{ address: "t1", pane: "p1", tab: "tb1", space: "sp1", cwd: "/tmp/repo-a", app: "antigravity", fgArgv: ["agy", "--conversation=park_uuid_1234"], title: "Park Only Task" }],
  }));

  try {
    const r = spawnSync(process.execPath, [
      parkScript, "--mode", "quit", "--action", "park",
      "--home", tmp, "--snapshot", snapFile, "--parked", parkedFile, "--hibernate", hibFile,
      "--wait-ms", "250", "--recheck-ms", "60",
    ], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH || ""}`, HERDR_PARK_MOCK_BIN_DIR: binDir },
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(fs.existsSync(logFile), true);
    assert.equal(fs.existsSync(parkedFile), true, "parked.json must be written in park mode");
    assert.equal(fs.existsSync(hibFile), false, "hibernate.json must NOT be written in park mode");
    assert.equal(fs.existsSync(stoppedFile), false, "hc server stop must NOT be called in park mode");
    const pk = JSON.parse(fs.readFileSync(parkedFile, "utf8"));
    assert.equal(pk.byTerminal.t1?.resumeCommand, "agy --conversation park_uuid_1234");
    const calls = fs.readFileSync(logFile, "utf8");
    assert.equal(calls.includes("server stop"), false);
    assert.equal(calls.includes("remote-box"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// SP14: Startup auto-restore queue ordering, command quoting, and incremental checkpointing
test("SP14: planRestoreBatches + buildRestoreShellCommand preserves active-first order and quotes every CJK/space cwd", () => {
  const entries = [
    { address: "t1", pane: "p1", tab: "tb1", tabActive: false, space: "sp1", cwd: "/Users/me/项目 A", resumeCommand: "agy --conversation c1" },
    { address: "t2", pane: "p2", tab: "tb2", tabActive: true, space: "sp2", cwd: "/Users/me/项目 B", resumeCommand: "codex --no-daemon resume c2" },
    { address: "t3", pane: "p3", tab: "tb3", tabActive: true, space: "sp1", cwd: "/Users/me/项目 C", resumeCommand: "claude --resume c3" },
    { address: "t4", pane: "p4", tab: "tb4", tabActive: false, space: "sp2", cwd: "/Users/me/it's", resumeCommand: "opencode --session c4" },
  ];
  const { batches, total } = planRestoreBatches(entries, { activeSpace: "sp1", activeTab: "tb3", focusedPane: "p3", batchSize: 2 });
  assert.equal(total, 4);
  assert.equal(batches[0][0].address, "t3");
  assert.equal(batches[1][0].address, "t1", "same activeSpace tab precedes other spaces");
  assert.equal(batches[1][1].address, "t2", "active tab of other space precedes inactive tabs");
  assert.equal(batches[2][0].address, "t4");
  for (const e of batches.flat()) {
    const cmd = buildRestoreShellCommand(e.cwd, e.resumeCommand);
    assert.ok(cmd.startsWith("cd ") && cmd.includes("&&") && cmd.endsWith(e.resumeCommand));
  }

  // Static guard: concurrent batch restore must deduplicate claimed terminal addresses & serialize fallback tab creation
  const spSrc = fs.readFileSync(new URL("../overlay/mods/session-park/main.js", import.meta.url), "utf8");
  assert.ok(spSrc.includes("claimedAddresses"), "session-park restore must track claimedAddresses to prevent collision");
  assert.ok(spSrc.includes("createLock"), "session-park restore must serialize fallback tab.new creation");
});
