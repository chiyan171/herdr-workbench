import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSuspendedIdSet,
  collectSuspendCandidates,
  getMachineSuspendSnapshot,
  getSuspendButtonState,
  isShellWrappedTerminal,
  isSuspendableAgentTerminal,
  matchStrictSessionFallback,
  normalizeSuspendStore,
  parseResumeFromArgv,
  parseResumeFromScreen,
  pendingSuspendSnapshot,
  planSuspendRestoreBatches,
  resolveSuspendedEntryAction,
} from "../overlay/mods/session-manager/core.js";
import {
  runSaveStateAction,
  runSendBatchAction,
  runSuspendAction,
  terminateAgentTerminal,
} from "../overlay/mods/session-manager/session-suspend.mjs";
import { sanitizeHcEnv } from "../overlay/mods/session-manager/hc-rpc.mjs";
import { mergeInstallConfigs, mergeKeys } from "../scripts/install-lib.mjs";

function makeRng(seed = 20261211) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x100000000;
  };
}

test("SS1: collectSuspendCandidates strictly isolates per-machine scope and preserves Space/Tab/Pane order", () => {
  const rng = makeRng(0x50501);
  const machines = ["", "remote-a", "remote-b"];

  for (let round = 0; round < 120; round++) {
    const spacesList = [];
    const panesList = [];
    const terminalsList = [];
    const expectedByMachine = new Map(machines.map((m) => [m, []]));

    for (const m of machines) {
      const spCount = 1 + Math.floor(rng() * 3);
      for (let s = 0; s < spCount; s++) {
        const spId = `sp-${m || "local"}-${s}`;
        const tabs = [];
        const tbCount = 1 + Math.floor(rng() * 3);
        for (let t = 0; t < tbCount; t++) {
          const tbId = `tb-${m || "local"}-${s}-${t}`;
          tabs.push({
            id: tbId,
            index: t + 1,
            name: `Tab ${s}-${t}`,
            named: rng() > 0.4,
            active: t === 0,
          });
          const pCount = 1 + Math.floor(rng() * 2);
          for (let p = 0; p < pCount; p++) {
            const addr = m ? `${m}/t${s}${t}${p}` : `t${s}${t}${p}`;
            const paneId = `p-${m || "local"}-${s}-${t}-${p}`;
            const isAgent = rng() > 0.35;
            const isMod = !isAgent && rng() > 0.5;
            panesList.push({
              pane: paneId,
              tab: tbId,
              terminal: isMod ? null : addr,
              mod: isMod ? "file-explorer" : undefined,
              cwd: `/work/${m || "local"}/proj-${s}`,
              title: isAgent ? `Task ${s}-${t}-${p}` : "zsh",
              focused: s === 0 && t === 0 && p === 0,
              program: isAgent ? { key: "agy", name: "Antigravity", shell: false, agent: true } : { key: "zsh", name: "zsh", shell: true, agent: false },
              status: isAgent ? (rng() > 0.7 ? "working" : "idle") : null,
            });
            if (!isMod) {
              const sid = `11111111-2222-3333-4444-${String(round * 100 + s * 10 + t * 2 + p).padStart(12, "0")}`;
              terminalsList.push({
                address: addr,
                state: "live",
                pid: 1000 + s * 10 + t,
                argv: ["/bin/zsh", "-l"],
                cwd: `/work/${m || "local"}/proj-${s}`,
                foreground: isAgent
                  ? { pid: 2000 + s * 10 + t + p, name: "agy", argv: ["agy", `--conversation=${sid}`], cwd: `/work/${m || "local"}/proj-${s}` }
                  : { pid: 1000 + s * 10 + t, name: "zsh", argv: ["-zsh"], cwd: `/work/${m || "local"}/proj-${s}` },
                status: isAgent ? { state: "idle", app: "antigravity" } : null,
              });
              if (isAgent) expectedByMachine.get(m).push(addr);
            }
          }
        }
        spacesList.push({
          id: spId,
          name: `Space ${m || "local"} ${s}`,
          folder: `/work/${m || "local"}/proj-${s}`,
          machine: m || null,
          active: s === 0,
          tabs,
        });
      }
    }

    for (const m of machines) {
      const res = collectSuspendCandidates({
        machine: m,
        spacesList,
        panesList,
        terminalsList,
        focusedInfo: { pane: `p-${m || "local"}-0-0-0` },
      });
      assert.equal(res.machine, m);
      assert.deepEqual(
        res.candidates.map((c) => c.address),
        expectedByMachine.get(m),
        `round ${round} machine=${m} candidate mismatch`,
      );
      for (const c of res.candidates) {
        assert.equal(c.machine, m);
        assert.ok(c.space && c.tab && c.pane);
        assert.ok(c.preResume?.sessionId, "Tier-1 argv session ID must be pre-captured");
        assert.equal(c.shellWrapped, true);
      }
    }
  }
});

test("SS2: parseResumeFromArgv & parseResumeFromScreen handle all CLIs, ANSI codes, and adversarial noise", () => {
  const argvCases = [
    [["agy", "--conversation=589ad223-d72b-4948-8d80-94968fbd13b6"], "agy --conversation 589ad223-d72b-4948-8d80-94968fbd13b6", "589ad223-d72b-4948-8d80-94968fbd13b6"],
    [["claude", "--dangerously-skip-permissions", "--resume", "abc12345-def6-7890-abcd-ef1234567890"], "claude --dangerously-skip-permissions --resume abc12345-def6-7890-abcd-ef1234567890", "abc12345-def6-7890-abcd-ef1234567890"],
    [["codex", "resume", "019c1234-5678-7abc-def0-123456789abc"], "codex --no-daemon resume 019c1234-5678-7abc-def0-123456789abc", "019c1234-5678-7abc-def0-123456789abc"],
    [["opencode", "--session", "ses_abcdef1234"], "opencode --session ses_abcdef1234", "ses_abcdef1234"],
    [["gemini", "-r", "gem_12345678"], "gemini --resume gem_12345678", "gem_12345678"],
    [["pi", "--session", "/tmp/my session.jsonl"], "pi --session '/tmp/my session.jsonl'", "/tmp/my session.jsonl"],
    [["agy"], null, null],
    [["zsh", "-l"], null, null],
  ];
  for (const [argv, wantCmd, wantId] of argvCases) {
    const r = parseResumeFromArgv(argv);
    if (!wantCmd) assert.equal(r, null);
    else {
      assert.equal(r?.command, wantCmd);
      assert.equal(r?.sessionId, wantId);
    }
  }

  const ansiScreen = "\x1b[32mResume this session with:\x1b[0m\r\n  \x1b[1mclaude --resume 12345678-aaaa-bbbb-cccc-1234567890ab\x1b[0m\r\nuser@host % ";
  const parsed = parseResumeFromScreen(ansiScreen);
  assert.equal(parsed?.command, "claude --resume 12345678-aaaa-bbbb-cccc-1234567890ab");
  assert.equal(parsed?.sessionId, "12345678-aaaa-bbbb-cccc-1234567890ab");

  // Brand-new empty exit screen with no resume command MUST return null
  assert.equal(parseResumeFromScreen("Welcome to Claude Code\nGoodbye!\nuser@host % "), null);
  assert.equal(parseResumeFromScreen(""), null);
});

test("SS3: matchStrictSessionFallback NEVER steals unrelated sessions for empty brand-new agents", () => {
  const existingSessions = [
    {
      id: "old-session-1",
      agent: "antigravity",
      machine: "",
      directory: "/work/records",
      title: "跳板机维护",
      resume_command: ["agy", "--conversation", "old-session-1"],
      timestamp: Date.now() - 3600_000,
      message_count: 42,
    },
    {
      id: "old-session-2",
      agent: "antigravity",
      machine: "",
      directory: "/work/records",
      title: "电脑优化",
      resume_command: ["agy", "--conversation", "old-session-2"],
      timestamp: Date.now() - 1800_000,
      message_count: 15,
    },
  ];

  // Brand-new empty agent in /work/records with generic title and recent start -> MUST return null!
  const emptyAgent = {
    machine: "",
    agent: "antigravity",
    cwd: "/work/records",
    title: "agy",
    startedAt: Date.now() - 5000,
  };
  assert.equal(matchStrictSessionFallback(existingSessions, emptyAgent, new Set()), null);

  // Ambiguous duplicate titles -> MUST return null rather than guessing wrong
  const dupSessions = [
    ...existingSessions,
    {
      id: "old-session-3",
      agent: "antigravity",
      machine: "",
      directory: "/work/records",
      title: "电脑优化",
      resume_command: ["agy", "--conversation", "old-session-3"],
      timestamp: Date.now() - 600_000,
      message_count: 8,
    },
  ];
  assert.equal(matchStrictSessionFallback(dupSessions, { machine: "", agent: "antigravity", cwd: "/work/records", title: "电脑优化" }, new Set()), null);

  // Unique exact non-generic title match (including "Title | SpaceName" suffix) -> rescued accurately and marked used
  const used = new Set();
  const hit = matchStrictSessionFallback(existingSessions, { machine: "", agent: "antigravity", cwd: "/work/records", title: "跳板机维护 | 工作空间A" }, used);
  assert.equal(hit?.sessionId, "old-session-1");
  // Second terminal cannot steal the already-claimed session
  assert.equal(matchStrictSessionFallback(existingSessions, { machine: "", agent: "antigravity", cwd: "/work/records", title: "跳板机维护" }, used), null);
});

test("SS4: planSuspendRestoreBatches & resolveSuspendedEntryAction preserve focus-first order, idempotency, and fallback recreation", () => {
  const rng = makeRng(0x50504);
  for (let r = 0; r < 100; r++) {
    const n = 1 + Math.floor(rng() * 35);
    const entries = [];
    for (let i = 0; i < n; i++) {
      entries.push({
        address: `t${i}`,
        pane: `p${i}`,
        tab: `tb${i}`,
        tabIndex: (i % 5) + 1,
        tabName: `Agent ${i}`,
        tabNamed: true,
        tabActive: i % 5 === 0,
        panesInTab: 1,
        space: `sp${Math.floor(i / 5)}`,
        spaceName: `Space ${Math.floor(i / 5)}`,
        machine: "",
        cwd: `/work/p${i}`,
        agent: "antigravity",
        sessionId: `sid-${i}`,
        resumeCommand: `agy --conversation sid-${i}`,
        resumeArgv: ["agy", "--conversation", `sid-${i}`],
      });
    }
    const focusIdx = Math.floor(rng() * n);
    const { batches, total } = planSuspendRestoreBatches(entries, {
      activeSpace: entries[focusIdx].space,
      activeTab: entries[focusIdx].tab,
      focusedPane: entries[focusIdx].pane,
      batchSize: 4,
    });
    assert.equal(total, n);
    const flat = batches.flat();
    assert.equal(flat.length, n);
    assert.equal(new Set(flat.map((e) => e.address)).size, n);
    assert.ok(batches[0].some((e) => e.pane === entries[focusIdx].pane), "focused pane MUST be in batch 0");
  }

  // Case 1: live shell terminal -> in-place
  const claimed = new Set();
  const baseEntry = {
    address: "t1", pane: "p1", tab: "tb1", tabName: "跳板机", tabNamed: true, panesInTab: 1,
    space: "sp1", spaceName: "跳板机", spaceFolder: "/work/a", machine: "", cwd: "/work/a",
    agent: "antigravity", sessionId: "sid-1", title: "跳板机",
    resumeCommand: "agy --conversation sid-1", resumeArgv: ["agy", "--conversation", "sid-1"],
  };
  const actInPlace = resolveSuspendedEntryAction(baseEntry, {
    spacesList: [{ id: "sp1", name: "跳板机", folder: "/work/a", machine: null, tabs: [{ id: "tb1", name: "跳板机", named: true }] }],
    panesList: [{ pane: "p1", tab: "tb1", terminal: "t1", cwd: "/work/a", program: { key: "zsh", shell: true } }],
    terminalsList: [{ address: "t1", state: "live", pid: 100, argv: ["/bin/zsh", "-l"], foreground: { pid: 100, name: "zsh", cwd: "/work/a" } }],
    claimedAddresses: claimed,
  });
  assert.equal(actInPlace.action, "in-place");
  assert.equal(actInPlace.address, "t1");
  assert.equal(actInPlace.command, "agy --conversation sid-1");

  // Case 2: already-running agent -> already-live (idempotent)
  const actLive = resolveSuspendedEntryAction(baseEntry, {
    spacesList: [{ id: "sp1", name: "跳板机", folder: "/work/a", machine: null, tabs: [{ id: "tb1", name: "跳板机", named: true }] }],
    panesList: [{ pane: "p1", tab: "tb1", terminal: "t1", cwd: "/work/a", program: { key: "agy", shell: false, agent: true }, status: "idle" }],
    terminalsList: [{ address: "t1", state: "live", pid: 100, argv: ["/bin/zsh", "-l"], foreground: { pid: 200, name: "agy", argv: ["agy", "--conversation", "sid-1"] }, status: { state: "idle" } }],
  });
  assert.equal(actLive.action, "already-live");

  // Case 3: tab was closed while suspended -> tab.new in exact original Space with buildShellResumeArgv
  const actRecreateTab = resolveSuspendedEntryAction(baseEntry, {
    spacesList: [{ id: "sp1", name: "跳板机", folder: "/work/a", machine: null, tabs: [] }],
    panesList: [],
    terminalsList: [],
  });
  assert.equal(actRecreateTab.action, "tab.new");
  assert.equal(actRecreateTab.spaceId, "sp1");
  assert.equal(actRecreateTab.name, "跳板机");
  assert.equal(actRecreateTab.argv[0], "/bin/zsh");
  assert.ok(actRecreateTab.argv[2].includes("agy --conversation sid-1"));

  // Case 4: original Space was deleted -> space.new with exact machine, name, folder, tab
  const actRecreateSpace = resolveSuspendedEntryAction({ ...baseEntry, machine: "remote-a" }, {
    spacesList: [],
    panesList: [],
    terminalsList: [],
  });
  assert.equal(actRecreateSpace.action, "space.new");
  assert.equal(actRecreateSpace.machine, "remote-a");
  assert.equal(actRecreateSpace.name, "跳板机");
});

test("SS5: getSuspendButtonState prioritizes resume over suspend when snapshot exists, and handles busy/idle", () => {
  assert.equal(getSuspendButtonState({ snapshot: null, liveCount: 0 }).mode, "idle");
  assert.equal(getSuspendButtonState({ snapshot: null, liveCount: 32 }).mode, "suspend");
  // Even if user manually opened 1 agent while 32 are suspended, button stays in resume mode so snapshot is never lost
  const resWithLive = getSuspendButtonState({ snapshot: { entries: [{ sessionId: "a" }, { sessionId: "b" }] }, liveCount: 1 });
  assert.equal(resWithLive.mode, "resume");
  assert.equal(resWithLive.label, "恢复 (2)");
  const busyRes = getSuspendButtonState({ snapshot: { entries: [{ sessionId: "a" }] }, liveCount: 0, busyPhase: "resuming", progress: { done: 5, total: 32 } });
  assert.equal(busyRes.mode, "busy");
  assert.equal(busyRes.label, "恢复 5/32");
});

test("SS6: real session-suspend.mjs subprocess with mock hc handles idle, busy force-interrupt, empty-agent close, remote SSH isolation, and HC env sanitization", { skip: process.platform === "win32" && "POSIX #!/bin/sh mock hc test" }, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-suspend-test-"));
  const mockBinDir = path.join(tmpDir, "bin");
  const stateDir = path.join(tmpDir, "hc-state");
  const logFile = path.join(tmpDir, "mock-hc.log");
  const suspendedPath = path.join(tmpDir, "data/session-manager/suspended.json");
  const reqFile = path.join(tmpDir, "req.json");
  fs.mkdirSync(mockBinDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  // Mock hc state (one file per terminal address so parallel hc workers never race):
  // t_idle: idle shell-wrapped agy with argv session ID
  // t_busy: working shell-wrapped claude with NO argv ID -> prints resume ID to screen upon exit
  // t_empty: brand-new empty agy with NO argv ID & NO screen ID -> must be flagged in emptyToClose!
  // remote-a/t_rem: remote agent on remote-a -> independent per-machine snapshot!
  const initialHcState = {
    t_vim: { state: "live", argv: ["zsh"], pid: 41, foreground: { name: "vim", pid: 42 } },
    t_idle: {
      address: "t_idle", state: "live", pid: 100, argv: ["/bin/zsh", "-l"], cwd: "/work/a",
      foreground: { pid: 101, name: "agy", argv: ["agy", "--conversation=11111111-1111-1111-1111-111111111111"], cwd: "/work/a" },
      status: { state: "idle", app: "antigravity" },
      exitAfterKey: "ctrl+c",
      screenAfterExit: "bye\nuser % ",
    },
    t_busy: {
      address: "t_busy", state: "live", pid: 200, argv: ["/bin/zsh", "-l"], cwd: "/work/b",
      foreground: { pid: 201, name: "claude", argv: ["claude"], cwd: "/work/b" },
      status: { state: "working", app: "claude" },
      requiresInterrupt: true,
      exitAfterKey: "ctrl+c",
      screenAfterExit: "\x1b[32mResume:\x1b[0m claude --resume 22222222-2222-2222-2222-222222222222\nuser % ",
    },
    t_empty: {
      address: "t_empty", state: "live", pid: 300, argv: ["/bin/zsh", "-l"], cwd: "/work/a",
      foreground: { pid: 301, name: "agy", argv: ["agy"], cwd: "/work/a" },
      status: { state: "idle", app: "antigravity" },
      exitAfterKey: "ctrl+c",
      screenAfterExit: "Antigravity CLI exited.\nuser % ",
    },
    "remote-a/t_rem": {
      address: "remote-a/t_rem", state: "live", pid: 400, argv: ["/bin/zsh", "-l"], cwd: "/srv/app",
      foreground: { pid: 401, name: "codex", argv: ["codex", "resume", "33333333-3333-3333-3333-333333333333"], cwd: "/srv/app" },
      status: { state: "idle", app: "codex" },
      exitAfterKey: "ctrl+c",
      screenAfterExit: "user % ",
    },
  };
  for (const [addr, obj] of Object.entries(initialHcState)) {
    fs.writeFileSync(path.join(stateDir, `${encodeURIComponent(addr)}.json`), JSON.stringify(obj, null, 2));
  }

  const mockHcPath = path.join(mockBinDir, "hc");
  fs.writeFileSync(mockHcPath, `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const stateDir = ${JSON.stringify(stateDir)};
const logFile = ${JSON.stringify(logFile)};
const args = process.argv.slice(2);
const envDirty = ["HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET"].filter((k) => Boolean(process.env[k]));
fs.appendFileSync(logFile, JSON.stringify({ args, envDirty }) + "\\n");

const cmd = args[0];
const addr = (cmd === "send" && args[1] === "--force") ? args[2] : args[1];
const fp = path.join(stateDir, encodeURIComponent(addr || "") + ".json");
const readTerm = () => (fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, "utf8")) : null);
const writeTerm = (obj) => {
  const tmp = fp + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, fp);
};
const t = readTerm();
if (cmd === "get") {
  if (!t) { process.stderr.write(JSON.stringify({error:{kind:"not_found"}})); process.exit(1); }
  process.stdout.write(JSON.stringify(t));
  process.exit(0);
}
if (cmd === "keys") {
  const key = args[2];
  if (!t) process.exit(1);
  // Assert we NEVER send ctrl+d to zsh!
  if (key === "ctrl+d" && t.foreground?.name === "zsh") {
    fs.appendFileSync(logFile, JSON.stringify({ FATAL: "CTRL_D_TO_ZSH", addr }) + "\\n");
    process.exit(99);
  }
  if (t.requiresInterrupt && (key === "esc" || key === "ctrl+c")) {
    t.requiresInterrupt = false;
    t.status = { ...t.status, state: "idle" };
  } else if (!t.requiresInterrupt && key === t.exitAfterKey) {
    t.foreground = { pid: t.pid, name: "zsh", argv: ["-zsh"], cwd: t.cwd };
    t.status = null;
  }
  writeTerm(t);
  process.exit(0);
}
if (cmd === "read") {
  process.stdout.write(t?.screenAfterExit || "");
  process.exit(0);
}
if (cmd === "send") {
  if (!t || t.state !== "live") process.exit(1);
  t.lastSent = args[1] === "--force" ? args[3] : args[2];
  writeTerm(t);
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });

  try {
    const workerScript = path.resolve("overlay/mods/session-manager/session-suspend.mjs");
    const dirtyEnv = {
      ...process.env,
      HERDR_SUSPEND_MOCK_BIN_DIR: mockBinDir,
      HC_TERMINAL_ID: "t_caller_poison",
      HC_SCOPE: "poison-scope",
      HC_TERMINAL_SOCKET: "/tmp/poison.sock",
    };

    // 1. Suspend local machine (""): 2 real sessions + 1 brand-new empty agent
    const fastTimings = { escWait: 5, busyCtrlC1: 5, busyCtrlC2: 5, ctrlD1: 5, ctrlD2: 5, ctrlC1: 5, ctrlC2: 5, settleWait: 5 };
    fs.writeFileSync(reqFile, JSON.stringify({
      machine: "",
      activeSpace: "sp1",
      activeTab: "tb_busy",
      focusedPane: "p_busy",
      timings: fastTimings,
      sessionsHint: [
        {
          id: "unrelated-old-session",
          agent: "antigravity",
          machine: "",
          directory: "/work/a",
          title: "无关老会话",
          resume_command: ["agy", "--conversation", "unrelated-old-session"],
          timestamp: Date.now() - 86400_000,
          message_count: 10,
        },
      ],
      candidates: [
        {
          address: "t_idle", pane: "p_idle", tab: "tb_idle", tabIndex: 1, tabName: "Idle Tab", tabNamed: true, tabActive: false, panesInTab: 1,
          space: "sp1", spaceName: "Space 1", spaceFolder: "/work/a", machine: "", cwd: "/work/a", agent: "antigravity", title: "Idle Tab",
          shellWrapped: true, busy: false, fgName: "agy", fgArgv: ["agy", "--conversation=11111111-1111-1111-1111-111111111111"],
          preResume: parseResumeFromArgv(["agy", "--conversation=11111111-1111-1111-1111-111111111111"]),
        },
        {
          address: "t_busy", pane: "p_busy", tab: "tb_busy", tabIndex: 2, tabName: "Busy Tab", tabNamed: true, tabActive: true, panesInTab: 1,
          space: "sp1", spaceName: "Space 1", spaceFolder: "/work/b", machine: "", cwd: "/work/b", agent: "claude", title: "Busy Tab",
          shellWrapped: true, busy: true, fgName: "claude", fgArgv: ["claude"], preResume: null,
        },
        {
          address: "t_empty", pane: "p_empty", tab: "tb_empty", tabIndex: 3, tabName: "3", tabNamed: false, tabActive: false, panesInTab: 1,
          space: "sp1", spaceName: "Space 1", spaceFolder: "/work/a", machine: "", cwd: "/work/a", agent: "antigravity", title: "agy",
          shellWrapped: true, busy: false, fgName: "agy", fgArgv: ["agy"], preResume: null, startedAt: Date.now() - 2000,
        },
      ],
    }));

    const outLocal = JSON.parse(execFileSync(process.execPath, [workerScript, suspendedPath, "suspend", reqFile], { encoding: "utf8", env: dirtyEnv, timeout: 15000 }));
    assert.equal(outLocal.ok, true);
    assert.equal(outLocal.suspendedCount, 2, "idle + busy agents must be suspended");
    assert.equal(outLocal.closedEmptyCount, 1, "brand-new empty agent must be closed, NOT stolen from unrelated-old-session");
    assert.equal(outLocal.failedCount, 0);
    assert.equal(outLocal.emptyToClose[0].pane, "p_empty");
    assert.deepEqual(outLocal.snapshot.entries.map((e) => e.sessionId), [
      "11111111-1111-1111-1111-111111111111",
      "22222222-2222-2222-2222-222222222222",
    ]);

    // 2. Suspend remote machine ("remote-a") -> must NOT overwrite local snapshot!
    fs.writeFileSync(reqFile, JSON.stringify({
      machine: "remote-a",
      activeSpace: "sp_rem",
      activeTab: "tb_rem",
      focusedPane: "p_rem",
      timings: fastTimings,
      candidates: [
        {
          address: "remote-a/t_rem", pane: "p_rem", tab: "tb_rem", tabIndex: 1, tabName: "Remote Codex", tabNamed: true, tabActive: true, panesInTab: 1,
          space: "sp_rem", spaceName: "remote-a", spaceFolder: "/srv/app", machine: "remote-a", cwd: "/srv/app", agent: "codex", title: "Remote Codex",
          shellWrapped: true, busy: false, fgName: "codex", fgArgv: ["codex", "resume", "33333333-3333-3333-3333-333333333333"],
          preResume: parseResumeFromArgv(["codex", "resume", "33333333-3333-3333-3333-333333333333"]),
        },
      ],
    }));
    const outRemote = JSON.parse(execFileSync(process.execPath, [workerScript, suspendedPath, "suspend", reqFile], { encoding: "utf8", env: dirtyEnv, timeout: 15000 }));
    assert.equal(outRemote.ok, true);
    assert.equal(outRemote.suspendedCount, 1);

    // Verify BOTH machines co-exist cleanly in suspended.json
    const diskStore = normalizeSuspendStore(JSON.parse(fs.readFileSync(suspendedPath, "utf8")));
    assert.equal(getMachineSuspendSnapshot(diskStore, "")?.entries.length, 2);
    assert.equal(getMachineSuspendSnapshot(diskStore, "remote-a")?.entries.length, 1);
    assert.equal(buildSuspendedIdSet(diskStore, "").has("11111111-1111-1111-1111-111111111111"), true);
    assert.equal(buildSuspendedIdSet(diskStore, "").has("33333333-3333-3333-3333-333333333333"), false);

    // 3. Resume local via send-batch, each at the prompt its suspend recorded (with dirty HC env vars -> MUST be stripped!)
    const prompt = (address) => getMachineSuspendSnapshot(diskStore, "").entries.find((e) => e.address === address).prompt;
    fs.writeFileSync(reqFile, JSON.stringify({
      timings: { shellPollWait: 5, shellMaxPolls: 2 },
      items: [
        { address: "t_idle", command: "agy --conversation 11111111-1111-1111-1111-111111111111", prompt: prompt("t_idle") },
        { address: "t_busy", command: "claude --resume 22222222-2222-2222-2222-222222222222", prompt: prompt("t_busy") },
        { address: "t_vim", command: "agy --conversation dead" },
        { address: "t_gone", command: "agy --conversation dead" },
      ],
    }));
    const sendOut = JSON.parse(execFileSync(process.execPath, [workerScript, suspendedPath, "send-batch", reqFile], { encoding: "utf8", env: dirtyEnv, timeout: 15000 }));
    assert.equal(sendOut.ok, true);
    assert.equal(sendOut.results.find((r) => r.address === "t_idle")?.ok, true);
    assert.equal(sendOut.results.find((r) => r.address === "t_busy")?.ok, true);
    assert.equal(sendOut.results.find((r) => r.address === "t_vim")?.reason, "terminal-busy");
    assert.equal(sendOut.results.find((r) => r.address === "t_gone")?.reason, "terminal-closed");

    // 4. Verify mock hc logs: ZERO dirty HC_* env vars, no ctrl+d at all, and the busy agent interrupted, then ended
    const logs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(logs.some((l) => l.FATAL === "CTRL_D_TO_ZSH"), false, "NEVER send ctrl+d to zsh!");
    assert.equal(logs.some((l) => Array.isArray(l.envDirty) && l.envDirty.length > 0), false, "HC_TERMINAL_ID/HC_SCOPE/HC_TERMINAL_SOCKET MUST be stripped!");
    assert.equal(logs.filter((l) => l.args?.[0] === "keys" && l.args?.[1] === "t_busy").length, 2, "one pair of ctrl+c stops its work, the next ends it");

    // 5. Verify save-state clears local without touching remote
    const clearOut = runSaveStateAction({ suspendedPath, payload: { machine: "", snapshot: null } });
    assert.equal(getMachineSuspendSnapshot(clearOut.store, ""), null);
    assert.equal(getMachineSuspendSnapshot(clearOut.store, "remote-a")?.entries.length, 1);

    // 6. Verify ZERO interference with session-park files
    assert.equal(fs.existsSync(path.join(tmpDir, "data/session-park/hibernate.json")), false);
    assert.equal(fs.existsSync(path.join(tmpDir, "data/session-park/parked.json")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SS7: normalizeSuspendStore & sanitizeHcEnv are resilient to adversarial/corrupt inputs", () => {
  for (const bad of [null, undefined, "", 42, [], { byMachine: null }, { byMachine: { "": { entries: [null, {}, { resumeCommand: "" }] } } }]) {
    const norm = normalizeSuspendStore(bad);
    assert.deepEqual(norm, { version: 2, byMachine: {} });
  }
  const clean = sanitizeHcEnv({ PATH: "/usr/bin", HC_TERMINAL_ID: "t1", HC_SCOPE: "s1", HC_TERMINAL_SOCKET: "/tmp/a.sock", HOME: "/home/testuser" });
  assert.equal(clean.HC_TERMINAL_ID, undefined);
  assert.equal(clean.HC_SCOPE, undefined);
  assert.equal(clean.HC_TERMINAL_SOCKET, undefined);
  assert.equal(clean.PATH, "/usr/bin");
});

test("SS8: force-quit / cold-restart survival (disk reload, regenerated hc addresses, hc keep, and legacy session-park migration)", async () => {
  // 1. Force-quit + hc server restart where terminal addresses & pane IDs regenerated:
  //    - Entry A: pane ID survived, terminal address changed (t4n -> t99) -> MUST restore in-place on t99!
  //    - Entry B: address, pane, AND tab ID all regenerated, same Space + tabName -> MUST restore in-place via Tier 4 without creating duplicate tab!
  //    - Entry C: tab disappeared completely after crash -> MUST recreate in exact original Space with original tabName & cwd!
  const entries = [
    {
      address: "t4n", pane: "p1", tab: "tb1", tabName: "跳板机-1222", tabNamed: true, panesInTab: 1,
      space: "sp1", spaceName: "跳板机", spaceFolder: "/work/a", machine: "", cwd: "/work/a",
      agent: "antigravity", sessionId: "sid-a", title: "跳板机-1222",
      resumeCommand: "agy --conversation sid-a", resumeArgv: ["agy", "--conversation", "sid-a"],
    },
    {
      address: "t5q", pane: "p2-old", tab: "tb2-old", tabName: "电脑优化", tabNamed: true, panesInTab: 1,
      space: "sp1", spaceName: "跳板机", spaceFolder: "/work/b", machine: "", cwd: "/work/b",
      agent: "codex", sessionId: "sid-b", title: "电脑优化",
      resumeCommand: "codex --no-daemon resume sid-b", resumeArgv: ["codex", "--no-daemon", "resume", "sid-b"],
    },
    {
      address: "t6z", pane: "p3-gone", tab: "tb3-gone", tabName: "已关闭页", tabNamed: true, panesInTab: 1,
      space: "sp1", spaceName: "跳板机", spaceFolder: "/work/c", machine: "", cwd: "/work/c",
      agent: "claude", sessionId: "sid-c", title: "已关闭页",
      resumeCommand: "claude --resume sid-c", resumeArgv: ["claude", "--resume", "sid-c"],
    },
  ];

  // Round-trip through disk JSON (simulating complete Herdr process termination & fresh process startup)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-restart-proof-"));
  try {
    const suspPath = path.join(tmpDir, "data/session-manager/suspended.json");
    runSaveStateAction({
      suspendedPath: suspPath,
      payload: {
        machine: "",
        snapshot: { machine: "", suspendedAt: Date.now(), activeSpace: "sp1", activeTab: "tb1", focusedPane: "p1", entries },
      },
    });
    const reloaded = normalizeSuspendStore(JSON.parse(fs.readFileSync(suspPath, "utf8")));
    const snap = getMachineSuspendSnapshot(reloaded, "");
    assert.equal(snap?.entries.length, 3, "cold restart MUST reload all 3 suspended entries from disk");
    assert.equal(getSuspendButtonState({ snapshot: snap, liveCount: 0 }).label, "恢复 (3)");

    const postRestartState = {
      spacesList: [{
        id: "sp1", name: "跳板机", folder: "/work/a", machine: null, active: true,
        tabs: [
          { id: "tb1", name: "跳板机-1222", named: true, active: true },
          { id: "tb2-new", name: "电脑优化", named: true, active: false },
        ],
      }],
      panesList: [
        { pane: "p1", tab: "tb1", terminal: "t99", cwd: "/work/a", program: { key: "zsh", shell: true } },
        { pane: "p2-new", tab: "tb2-new", terminal: "t100", cwd: "/work/b", program: { key: "zsh", shell: true } },
      ],
      terminalsList: [
        { address: "t99", state: "live", pid: 1001, argv: ["/bin/zsh", "-l"], foreground: { pid: 1001, name: "zsh", cwd: "/work/a" } },
        { address: "t100", state: "live", pid: 1002, argv: ["/bin/zsh", "-l"], foreground: { pid: 1002, name: "zsh", cwd: "/work/b" } },
      ],
      claimedAddresses: new Set(),
    };

    const actA = resolveSuspendedEntryAction(snap.entries[0], postRestartState);
    assert.equal(actA.action, "in-place");
    assert.equal(actA.address, "t99", "must pick up regenerated hc address via surviving pane ID");

    const actB = resolveSuspendedEntryAction(snap.entries[1], postRestartState);
    assert.equal(actB.action, "in-place");
    assert.equal(actB.address, "t100", "must restore in-place via Space + tabName even if address/pane/tab IDs all regenerated");

    const actC = resolveSuspendedEntryAction(snap.entries[2], postRestartState);
    assert.equal(actC.action, "tab.new");
    assert.equal(actC.spaceId, "sp1");
    assert.equal(actC.name, "已关闭页");

    // 2. Verify terminateAgentTerminal marks keep=true on non-kept local shell terminals so tabs survive hc restart
    const hcCalls = [];
    let termLive = {
      address: "t_unkept", state: "live", keep: false, pid: 500, argv: ["/bin/zsh", "-l"],
      foreground: { pid: 501, name: "agy", argv: ["agy", "--conversation=abcd1234-0000-0000-0000-000000000000"] },
      status: { state: "idle", app: "antigravity" },
    };
    const termRes = await terminateAgentTerminal(
      { address: "t_unkept", preResume: { argv: ["agy", "--conversation", "abcd1234-0000-0000-0000-000000000000"], command: "agy --conversation abcd1234-0000-0000-0000-000000000000", sessionId: "abcd1234-0000-0000-0000-000000000000" } },
      {
        timings: { ctrlD1: 1, settleWait: 1 },
        hcGet: async () => termLive,
        hcRead: async () => "",
        hcExec: async (args) => {
          hcCalls.push(args);
          if (args[0] === "keys" && args[2] === "ctrl+c") {
            termLive = { ...termLive, foreground: { pid: 500, name: "zsh", argv: ["-zsh"] }, status: null };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    );
    assert.equal(termRes.exited, true);
    assert.equal(hcCalls.some((c) => c[0] === "keep" && c[1] === "t_unkept"), true, "non-kept suspended local terminal must be marked hc keep for crash/restart survival");

    // 3. Verify upgrade migration prunes retired session-park.* keys, restores cmd-q -> app.quit, preserves custom keys, and removes mods/session-park
    const mergedKeys = mergeKeys(
      { global: { "cmd-q": "session-park.quit", "cmd-alt-q": "session-park.quit-keep", "ctrl-cmd-r": "session-park.resume", "cmd-k": "my.custom.cmd" } },
      { global: { "cmd-q": "app.quit", "cmd-h": "app.hide" } },
    );
    assert.equal(mergedKeys.global["cmd-q"], "app.quit");
    assert.equal(mergedKeys.global["cmd-alt-q"], undefined);
    assert.equal(mergedKeys.global["ctrl-cmd-r"], undefined);
    assert.equal(mergedKeys.global["cmd-k"], "my.custom.cmd");
    assert.equal(mergedKeys.global["cmd-h"], "app.hide");

    const fakeTarget = path.join(tmpDir, "herdr-app");
    fs.mkdirSync(path.join(fakeTarget, "mods/session-park"), { recursive: true });
    fs.writeFileSync(path.join(fakeTarget, "mods/session-park/main.js"), "// old");
    fs.writeFileSync(path.join(fakeTarget, "keys.json"), JSON.stringify({ global: { "cmd-q": "session-park.quit" } }));
    const mig = mergeInstallConfigs({ targetDir: fakeTarget, overlayDir: path.resolve("overlay"), hasTerminalBrowser: true });
    assert.deepEqual(mig.removedObsoleteMods, ["session-park"]);
    assert.equal(fs.existsSync(path.join(fakeTarget, "mods/session-park")), false);
    const migratedKeys = JSON.parse(fs.readFileSync(path.join(fakeTarget, "keys.json"), "utf8"));
    if (process.platform === "win32") {
      assert.equal(migratedKeys.global["cmd-q"], undefined, "Windows migration strips retired session-park cmd-q without injecting macOS cmd-q");
      assert.equal(migratedKeys.global["ctrl-shift-g"], "tabs-names.toggle-git");
    } else {
      assert.equal(migratedKeys.global["cmd-q"], "app.quit");
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Suspend requires stable exit evidence and never targets a replacement process', async () => {
  const agent = { state: 'live', pid: 3, argv: ['zsh'], foreground: { name: 'agy', pid: 4, argv: ['agy', '--conversation', 'one'] } };
  const shell = { ...agent, foreground: { name: 'zsh', pid: 3 } };
  for (const transient of [null, shell]) {
    const queue = [agent, agent, transient];
    const keys = [];
    const res = await terminateAgentTerminal({ address: 't1', preResume: {sessionId:'one'} }, {
      hcGet: async () => queue.length ? queue.shift() : { ...agent, foreground: { ...agent.foreground, pid: 5 } },
      hcExec: async args => keys.push(args), timings: { ctrlD1: 1, settleWait: 1 }, allowSignals: false,
    });
    assert.equal(res.exited, false);
    assert.equal(keys.length, 1);
  }
});

test('Restore never clobbers an occupied terminal and falls back to recreating a new tab/space (zero deadlock)', () => {
  const entry = {
    address: 't1', pane: 'p1', tab: 'tb1', tabName: 'Work', panesInTab: 2,
    space: 'sp1', spaceName: 'Work', cwd: '/proj',
    sessionId: 'one', resumeArgv: ['agy', '--conversation', 'one'],
  };
  const occupiedTerm = { address: 't1', state: 'live', argv: ['zsh'], foreground: { name: 'agy', argv: ['agy', '--conversation', 'two'] } };
  // 1) Even if original address is occupied by another agent, never return `in-place` or dead-end `skip`: recreate in original Space
  const actWithSpace = resolveSuspendedEntryAction(entry, {
    spacesList: [{ id: 'sp1', name: 'Work', machine: '', tabs: [{ id: 'tb1', name: 'Work' }] }],
    panesList: [{ pane: 'p1', tab: 'tb1', terminal: 't1' }],
    terminalsList: [occupiedTerm],
  });
  assert.equal(actWithSpace.action, 'tab.new');
  assert.equal(actWithSpace.spaceId, 'sp1');

  // 2) Without original Space, fall back to `space.new` (still never clobbering `t1`)
  const actNoSpace = resolveSuspendedEntryAction(entry, { terminalsList: [occupiedTerm] });
  assert.equal(actNoSpace.action, 'space.new');

  // 3) Multi-pane tab whose original pane/terminal disappeared must NEVER hijack a sibling pane occupied by another agent
  const siblingOccupied = { address: 't58', state: 'live', argv: ['zsh'], foreground: { name: 'agy', argv: ['agy', '--conversation', 'other'] } };
  const actMultiPane = resolveSuspendedEntryAction(entry, {
    spacesList: [{ id: 'sp1', name: 'Work', machine: '', tabs: [{ id: 'tb1', name: 'Work' }] }],
    panesList: [{ pane: 'p-sibling', tab: 'tb1', terminal: 't58' }],
    terminalsList: [siblingOccupied],
  });
  assert.equal(actMultiPane.action, 'tab.new');
  assert.equal(actMultiPane.spaceId, 'sp1');

  // 4) If the suspended session is already live in a DIFFERENT terminal on the same machine, mark `already-live` (and drop from pending)
  const movedTerm = { address: 't99', state: 'live', argv: ['zsh'], foreground: { name: 'agy', argv: ['agy', '--conversation', 'one'] } };
  const actMoved = resolveSuspendedEntryAction(entry, {
    spacesList: [{ id: 'sp1', name: 'Work', machine: '', tabs: [{ id: 'tb9', name: 'Work' }] }],
    panesList: [{ pane: 'p99', tab: 'tb9', terminal: 't99' }],
    terminalsList: [occupiedTerm, movedTerm],
  });
  assert.equal(actMoved.action, 'already-live');
  assert.equal(actMoved.address, 't99');
  assert.equal(pendingSuspendSnapshot({ entries: [entry] }, [occupiedTerm, movedTerm]), null);
});


test("Only exact live sessions leave the pending set", () => {
  const entries = [{ address: "t1", sessionId: "one" }, { address: "t2", sessionId: "two" }];
  const term = { address: "t1", state: "live", foreground: { argv: ["agy", "--conversation", "one"] } };
  assert.deepEqual(pendingSuspendSnapshot({ entries }, [term]).entries, [entries[1]]);
  assert.equal(pendingSuspendSnapshot({ entries: [entries[0]] }, [term]), null);
  assert.equal(entries.length, 2);
});

test("Lagging foreground metadata never gets an EOF, which would close the shell", async () => {
  const keys = [];
  const term = { state: "live", pid: 3, argv: ["zsh"], foreground: { name: "agy", pid: 4, argv: ["agy"] } };
  await terminateAgentTerminal({ address: "t1" }, {
    hcGet: async () => term, hcExec: async args => keys.push(args.slice(2)), allowSignals: false,
    timings: { ctrlD1: 1, ctrlC1: 1, ctrlC2: 1 },
  });
  assert.deepEqual(keys, [["ctrl+c", "ctrl+c"], ["ctrl+c", "ctrl+c"]]);
});

test("Nested interactive zsh with stale AGY idle status releases the terminal and preserves resume", async () => {
  const shell = { address: "t1", state: "live", pid: 100, argv: ["zsh", "-lic", "wrapper"],
    foreground: { pid: 101, name: "zsh", argv: ["/bin/zsh", "-il"] },
    status: { app: "antigravity", state: "idle" }, program: { agent: true, key: "agy" } };
  const agent = { ...shell, foreground: { pid: 102, name: "agy", argv: ["agy", "--conversation", "one"] } };
  let current = agent;
  const result = await terminateAgentTerminal({ address: "t1", preResume: { sessionId: "one" } }, {
    hcGet: async () => current, hcExec: async () => { current = shell; }, hcRead: async () => "% ",
    timings: { ctrlD1: 1, settleWait: 1 }, allowSignals: false,
  });
  assert.equal(result.exited, true);
  assert.equal(result.shellAlive, true);
  const { visibleAgents } = await import("../overlay/mods/mark-agents-unread/agent-state.js");
  const rows = [{ address: "t1" }, { address: "other/t1" }];
  assert.deepEqual(visibleAgents(rows, [shell]), [rows[1]]);
  for (const term of [agent, { ...shell, foreground: null }, { ...shell, foreground: { ...shell.foreground, argv: ["zsh", "-ilc", "agy"] } }]) {
    assert.deepEqual(visibleAgents(rows, [term]), rows);
  }
});

test("SS21: pi scrubbed argv still counts as live, pending, and resumed for the recorded terminal", async () => {
  const entry = {
    address: "t12s", pane: "p1", tab: "tb1", tabName: "Clash", space: "sp1", spaceName: "Clash",
    cwd: "/records", agent: "pi", sessionId: "01a2827a-8b9e-7536-b0e8-1fc63e6d14af",
    title: "SSH跳板机加速GitLab拉取配置 - records",
    resumeArgv: ["pi", "--session", "01a2827a-8b9e-7536-b0e8-1fc63e6d14af"],
    resumeCommand: "pi --session 01a2827a-8b9e-7536-b0e8-1fc63e6d14af",
  };
  const piTerm = {
    address: "t12s", state: "live", argv: ["/bin/zsh", "-ilc", "pi"],
    foreground: { pid: 9, name: "node", argv: ["pi", "", "", ""] },
    status: "idle", program: { key: "pi", name: "Pi", agent: true, shell: false },
    title: "π - SSH跳板机加速GitLab拉取配置 - records",
  };
  const otherPi = { ...piTerm, title: "π - 另一个会话 - records" };
  const otherAddr = { ...piTerm, address: "t99" };

  assert.equal(pendingSuspendSnapshot({ entries: [entry] }, [piTerm]), null);
  assert.deepEqual(pendingSuspendSnapshot({ entries: [entry] }, [otherPi]).entries, [entry], "another pi session never clears the pending entry");
  assert.deepEqual(pendingSuspendSnapshot({ entries: [entry] }, [otherAddr]).entries, [entry], "another terminal never matches by title alone");

  const spacesList = [{ id: "sp1", name: "Clash", machine: "", tabs: [{ id: "tb1", name: "Clash", terminals: [] }] }];
  const panesList = [{ pane: "p1", tab: "tb1", terminal: "t12s" }];
  assert.equal(resolveSuspendedEntryAction(entry, { spacesList, panesList, terminalsList: [piTerm] }).action, "already-live");
  assert.equal(resolveSuspendedEntryAction(entry, { spacesList, panesList, terminalsList: [otherPi] }).action, "tab.new");

  // Worker send-batch confirmation: after hc send, hc get reports scrubbed pi argv + same title -> started.
  if (process.platform === "win32") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-pi-resume-"));
  try {
    const mockBinDir = path.join(tmpDir, "bin");
    fs.mkdirSync(mockBinDir);
    const state = path.join(tmpDir, "state.json");
    const after = path.join(tmpDir, "after.json");
    const shellTerm = {
      address: "t12s", state: "live", pid: 1, argv: ["/bin/zsh", "-il"],
      foreground: { pid: 1, name: "zsh", argv: ["-zsh"] },
    };
    fs.writeFileSync(state, JSON.stringify(shellTerm));
    fs.writeFileSync(after, JSON.stringify(piTerm));
    fs.writeFileSync(path.join(mockBinDir, "hc"), `#!/bin/sh
if [ "$1" = get ]; then cat ${JSON.stringify(state)}; exit 0; fi
if [ "$1" = send ]; then cp ${JSON.stringify(after)} ${JSON.stringify(state)}; exit 0; fi
exit 0
`, { mode: 0o755 });
    const res = await runSendBatchAction({
      payload: {
        timings: { shellPollWait: 1, shellMaxPolls: 2 },
        items: [
          { address: "t12s", command: entry.resumeCommand, sessionId: entry.sessionId, agent: "pi", title: entry.title },
          { address: "t99", command: entry.resumeCommand, sessionId: entry.sessionId, agent: "pi", title: "wrong title" },
        ],
      },
      mockBinDir,
      env: process.env,
      homeDir: tmpDir,
    });
    const started = res.results.find((r) => r.address === "t12s");
    assert.equal(started?.ok, true);
    assert.equal(started?.reason, "started");
    const wrong = res.results.find((r) => r.address === "t99");
    assert.equal(wrong?.ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
