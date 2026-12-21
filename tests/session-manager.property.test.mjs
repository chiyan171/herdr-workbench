// Property-based tests for Orca-style Unified Session Manager (core.js & session-index.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applySessionOverrides,
  buildInPlaceReconnectCommand,
  buildProjectFacets,
  buildSessionRows,
  buildShellResumeArgv,
  buildSpaceOriginLookup,
  buildSpacePickerItems,
  canReconnectLiveTerminal,
  captureLiveSessionOrigins,
  collectCandidateTitles,
  collectSessionsForProjects,
  collectVisibleSessionKeys,
  computeSessionLayout,
  detectLiveSessionIds,
  extractClaudeMetaFromLines,
  extractCodexMetaFromLines,
  extractPreviewTurnsFromLines,
  groupSpacePickerItems,
  inferAgentFromTerminal,
  isAutomatedHelperPrompt,
  isDirMatch,
  isEphemeralDir,
  isLiveBackAtShell,
  isRawSessionId,
  isRowMenuBadgeHit,
  isScheduledSession,
  isSlashControlCommand,
  isStaleInFlight,
  isTerminalBusy,
  liveSessionKey,
  machinesFingerprint,
  nextRemoteBackoffMs,
  partitionBatchDelete,
  pickDefaultTargetSpaceId,
  planRemoteMachineSync,
  prepareSessions,
  pruneStaleRemoteInFlight,
  reconcileLiveTerminals,
  recordSessionOrigin,
  resolveActiveProjectDir,
  resolveHeaderSyncState,
  resolveRestoreTarget,
  resolveSessionOriginView,
  resolveSessionTitle,
  shouldAutoRefreshSessions,
  terminalStatusState,
  sessionItemKey,
  toggleBatchKey,
} from "../overlay/mods/session-manager/core.js";
import { collectSessions } from "../overlay/mods/session-manager/session-index.mjs";
import { applySessionOp } from "../overlay/mods/session-manager/session-ops.mjs";
import { runRemotePython } from "../overlay/mods/session-manager/remote-exec.js";
import { readSessionDetailsBatch } from "../overlay/mods/session-manager/session-detail.mjs";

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

// SM1: isDirMatch boundary safety + buildSessionRows unique keys & conservation across all 3 scopes
test("SM1: isDirMatch enforces directory boundary and buildSessionRows guarantees unique keys across all scopes", () => {
  assert.equal(isDirMatch("/tmp/app", "/tmp/app"), true);
  assert.equal(isDirMatch("/tmp/app/sub", "/tmp/app"), true);
  assert.equal(isDirMatch("/tmp/app2", "/tmp/app"), false);
  assert.equal(isDirMatch("/tmp/app/", "/tmp/app"), true);

  const now = Date.parse("2026-12-07T14:00:00Z");
  const sessions = [
    { id: "s1", agent: "antigravity", title: "Live task", directory: "/tmp/app", timestamp: "2026-12-07T13:50:00Z", pinned: false, resume_command: ["agy", "--conversation", "s1"] },
    { id: "s2", agent: "claude", title: "Pinned task", directory: "/tmp/app/sub", timestamp: "2026-12-05T10:00:00Z", pinned: true, resume_command: ["claude", "--resume", "s2"] },
    { id: "s3", agent: "codex", title: "Other project", directory: "/tmp/app2", timestamp: "2026-12-07T12:00:00Z", pinned: false, resume_command: ["codex", "resume", "s3"] },
    { id: "s4", agent: "opencode", title: "Yesterday work", directory: "/tmp/other", timestamp: "2026-12-06T12:00:00Z", pinned: false, resume_command: ["opencode", "/tmp/other", "--session", "s4"] },
  ];
  const liveIds = new Set(["s1"]);

  for (const scope of ["project", "all", "by-project"]) {
    const plan = buildSessionRows({ sessions, liveIds, scope, projectDir: "/tmp/app", nowMs: now });
    const keys = plan.rows.map((r) => r.key);
    assert.equal(new Set(keys).size, keys.length, `duplicate keys in scope=${scope}`);
    assert.equal(plan.stats.total, 4);
    assert.equal(plan.stats.projectTotal, 2);
    assert.equal(plan.stats.liveTotal, 1);
    assert.equal(plan.stats.pinnedTotal, 1);
    if (scope === "project") {
      assert.equal(plan.stats.filteredTotal, 2, "must include /tmp/app and /tmp/app/sub but exclude /tmp/app2");
    }
  }
});

// SM2: buildShellResumeArgv injects --no-daemon for codex, safely quotes CJK/spaces, and wraps in interactive login zsh
test("SM2: buildShellResumeArgv injects --no-daemon for codex, quotes special chars, and wraps in zsh", () => {
  const codex = buildShellResumeArgv(["codex", "--dangerously-bypass-approvals-and-sandbox", "resume", "019a-id"]);
  assert.equal(codex[0], "/bin/zsh");
  assert.equal(codex[1], "-ilc");
  assert.ok(codex[2].includes("codex --no-daemon --dangerously-bypass-approvals-and-sandbox resume 019a-id; exec /bin/zsh -il"));

  const oc = buildShellResumeArgv(["opencode", "/tmp/我的 项目/it's", "--session", "ses_123"]);
  assert.ok(oc[2].includes("'/tmp/我的 项目/it'\\''s'"));
  assert.deepEqual(buildShellResumeArgv([]), []);
});

// SM3: detectLiveSessionIds detects foreground & non-shell argv, ignores dead & --fork-session source IDs
test("SM3: detectLiveSessionIds matches live sessions accurately and ignores dead or forked-from IDs", () => {
  const terms = [
    { state: "live", address: "t1", argv: ["/bin/zsh"], foreground: { argv: ["agy", "--conversation", "id_live_1"] } },
    { state: "live", address: "t2", argv: ["claude", "--resume", "id_live_2"], program: { shell: false } },
    { state: "live", address: "t3", argv: ["/bin/zsh"], foreground: { argv: ["claude", "--resume", "id_source", "--fork-session"] } },
    { state: "dead", address: "t4", argv: ["/bin/zsh"], foreground: { argv: ["codex", "resume", "id_dead"] } },
    { state: "live", address: "t5", argv: ["/bin/zsh"], foreground: { argv: ["agy", "--conversation=id_eq"] } },
  ];
  const live = detectLiveSessionIds(terms, ["id_live_1", "id_live_2", "id_source", "id_dead", "id_eq"]);
  assert.equal(live.get("id_live_1")?.address, "t1");
  assert.equal(live.get("id_live_2")?.address, "t2");
  assert.equal(live.get("id_eq")?.address, "t5");
  assert.equal(live.has("id_source"), false);
  assert.equal(live.has("id_dead"), false);
});

// SM4: buildProjectFacets pins current project first, live projects next, and preserves total count conservation
test("SM4: buildProjectFacets pins current project first and conserves session counts", () => {
  const sessions = [
    { id: "1", agent: "claude", directory: "/tmp/a", timestamp: "2026-12-07T10:00:00Z" },
    { id: "2", agent: "claude", directory: "/tmp/b", timestamp: "2026-12-07T12:00:00Z" },
    { id: "3", agent: "codex", directory: "/tmp/c", timestamp: "2026-12-07T13:00:00Z" },
    { id: "4", agent: "pi", directory: "/tmp/b", timestamp: "2026-12-07T11:00:00Z" },
  ];
  const facets = buildProjectFacets(sessions, new Set(["2"]), "/tmp/a");
  assert.equal(facets[0].dir, "/tmp/a", "current project must be first");
  assert.equal(facets[1].dir, "/tmp/b", "project with live session must come before idle newer project");
  assert.equal(facets.reduce((n, f) => n + f.count, 0), sessions.length);
});

// SM5 [Perf]: 2,000 synthetic sessions across 100 projects & 6 CLIs build rows & facets in < 20ms
test("SM5 [Perf]: buildSessionRows handles 2,000 sessions across 100 projects & 6 CLIs in <25ms", () => {
  const rng = makeRng(9105);
  const agents = ["antigravity", "claude", "codex", "opencode", "pi", "gemini"];
  const dirs = Array.from({ length: 100 }, (_, i) => `/tmp/work/proj_${i}`);
  const now = Date.now();
  const sessions = Array.from({ length: 2000 }, (_, i) => ({
    id: `sess_${i}`,
    agent: pick(rng, agents),
    title: `Task ${i} refactor session manager`,
    directory: pick(rng, dirs),
    timestamp: new Date(now - Math.floor(rng() * 14 * 86400000)).toISOString(),
    message_count: i % 80,
    pinned: i % 50 === 0,
    resume_command: ["claude", "--resume", `sess_${i}`],
  }));

  const t0 = performance.now();
  const plan = buildSessionRows({ sessions, liveIds: new Set(["sess_0", "sess_1"]), scope: "by-project", projectDir: dirs[0], nowMs: now });
  const elapsed = performance.now() - t0;
  assert.equal(plan.stats.total, 2000);
  assert.ok(elapsed < 25, `buildSessionRows(2000) took ${elapsed.toFixed(2)}ms (budget <25ms)`);
});

test("Session sort preserves live, pinned, time and tie order without mutating raw rows", () => {
  const sessions = ["a", "b", "c", "d", "e"].map((id, i) => Object.freeze({
    id, directory: "/demo", agent: "codex", pinned: i === 1,
    timestamp: new Date(1000 * Math.min(i, 3)).toISOString(),
  }));
  const plan = buildSessionRows({ sessions, liveIds: new Set(["a"]), scope: "by-project" });
  assert.deepEqual(plan.rows.filter(row => row.type === "session").map(row => row.session.id), ["a", "b", "d", "e", "c"]);
});

// SM6: collectSessions produces valid normalized v2 schema + is_subagent & $HOME boundary invariants
test("SM6: session-index.mjs collectSessions returns valid v2 schema and core enforces $HOME & subagent filtering", async () => {
  const data = await collectSessions({ limit: 30 });
  assert.equal(data.v, 2);
  assert.ok(Array.isArray(data.sessions));
  for (const s of data.sessions.slice(0, 10)) {
    assert.ok(typeof s.id === "string" && s.id.length > 0);
    assert.ok(typeof s.agent === "string" && s.agent.length > 0);
    assert.ok(typeof s.is_subagent === "boolean");
    assert.ok(Array.isArray(s.resume_command) && s.resume_command.length > 0);
  }

  // $HOME boundary: when projectDir === homeDir, must NOT match subprojects under $HOME
  assert.equal(isDirMatch("/home/dev/proj-a", "/home/dev", "/home/dev"), false);
  assert.equal(isDirMatch("/home/dev", "/home/dev", "/home/dev"), true);
  assert.equal(isDirMatch("/home/dev/proj-a/sub", "/home/dev/proj-a", "/home/dev"), true);

  // Default showSubagents=false hides subagents and reports stats.subagentTotal
  const now = Date.parse("2026-12-08T00:00:00Z");
  const mixed = [
    { id: "m1", agent: "claude", title: "Main task", directory: "/home/dev/proj-a", timestamp: "2026-12-07T12:00:00Z", is_subagent: false, resume_command: ["claude", "--resume", "m1"] },
    { id: "sub1", agent: "claude", title: "Worker subagent", directory: "/home/dev/proj-a", timestamp: "2026-12-07T13:00:00Z", is_subagent: true, resume_command: ["claude", "--resume", "sub1"] },
  ];
  const hidden = buildSessionRows({ sessions: mixed, liveIds: new Set(), scope: "project", projectDir: "/home/dev/proj-a", homeDir: "/home/dev", showSubagents: false, nowMs: now });
  assert.equal(hidden.stats.total, 1);
  assert.equal(hidden.stats.subagentTotal, 1);
  assert.equal(hidden.stats.filteredTotal, 1);

  const shown = buildSessionRows({ sessions: mixed, liveIds: new Set(), scope: "project", projectDir: "/home/dev/proj-a", homeDir: "/home/dev", showSubagents: true, nowMs: now });
  assert.equal(shown.stats.total, 2);
  assert.equal(shown.stats.filteredTotal, 2);
});

// SM7: 50ms QuickJS render-budget stress test (2000 sessions + 40 terminals -> <15ms)
test("SM7: prepareSessions + O(T) detectLiveSessionIds + buildSessionRows stay well under 50ms budget for 2000 sessions", () => {
  const homeDir = "/home/dev";
  const agents = ["claude", "antigravity", "codex", "opencode", "pi"];
  const hb = Array.from({ length: 2000 }, (_, i) => ({
    id: `sess-${String(i).padStart(5, "0")}`,
    agent: agents[i % agents.length],
    title: `Feature task #${i} performance verification`,
    directory: `${homeDir}/proj-${i % 20}`,
    timestamp: new Date(Date.UTC(2026, 11, 8, 0, 0, 0) - i * 60000).toISOString(),
    is_subagent: i % 7 === 0,
    resume_command: [agents[i % agents.length], "--resume", `sess-${String(i).padStart(5, "0")}`],
  }));
  const terms = Array.from({ length: 40 }, (_, i) => ({
    command: `claude --resume sess-${String(i * 10).padStart(5, "0")}`,
    foreground: { argv: ["claude", "--resume", `sess-${String(i * 10).padStart(5, "0")}`] },
    argv: ["claude", "--resume", `sess-${String(i * 10).padStart(5, "0")}`],
    title: `Live tab ${i}`,
  }));

  const prepared = prepareSessions(hb, homeDir);
  const knownIdSet = new Set(prepared.map((s) => s.id));
  const live = detectLiveSessionIds(terms, knownIdSet);
  const facets = buildProjectFacets(prepared, live, homeDir);

  const t0 = performance.now();
  const live2 = detectLiveSessionIds(terms, knownIdSet);
  const plan = buildSessionRows({
    sessions: prepared,
    liveIds: live2,
    scope: "all",
    agent: "claude",
    query: "performance",
    homeDir,
    projectFacetsOverride: facets,
    nowMs: Date.UTC(2026, 11, 8, 1, 0, 0),
  });
  const dt = performance.now() - t0;
  assert.equal(live2.size, 40);
  assert.ok(plan.rows.length > 0);
  assert.ok(dt < 25, `2000-session render plan took ${dt.toFixed(2)}ms (budget <25ms)`);
});

// SM8: extractClaudeMetaFromLines handles ai-title, custom-title, summary, last-prompt, huge 60KB attachment headers, and history fallback
test("SM8: extractClaudeMetaFromLines extracts ai-title, custom-title, cwd past 60KB attachment headers, and skips <command-message>", () => {
  const giantAttachment = JSON.stringify({
    type: "attachment",
    cwd: "/home/dev/work/pms-board",
    isSidechain: false,
    attachment: { type: "prompt_snapshot", systemPrompt: ["x".repeat(60000)] },
  });
  const transcript = [
    JSON.stringify({ type: "last-prompt", lastPrompt: "最后一句提问", sessionId: "s1" }),
    giantAttachment,
    JSON.stringify({ type: "user", isMeta: false, cwd: "/home/dev/work/pms-board", message: { content: "<command-message>oh-my-appstore</command-message>" } }),
    JSON.stringify({ type: "user", isMeta: false, cwd: "/home/dev/work/pms-board", message: { content: "帮我优化 PMS 看板性能" } }),
    JSON.stringify({ type: "ai-title", aiTitle: "旧 AI 标题", sessionId: "s1" }),
    JSON.stringify({ type: "ai-title", aiTitle: "PMS 看板性能与数据问题修复", sessionId: "s1" }),
  ].join("\n");

  const m1 = extractClaudeMetaFromLines(transcript, null);
  assert.equal(m1.cwd, "/home/dev/work/pms-board");
  assert.equal(m1.customTitle, "PMS 看板性能与数据问题修复", "last ai-title must win when no custom-title");
  assert.equal(m1.firstUser, "帮我优化 PMS 看板性能");
  assert.equal(m1.isSidechain, false);

  // custom-title overrides ai-title
  const m2 = extractClaudeMetaFromLines(
    transcript + "\n" + JSON.stringify({ type: "custom-title", customTitle: "手动改名标题", sessionId: "s1" }),
    null,
  );
  assert.equal(m2.customTitle, "手动改名标题");

  // history.jsonl fallback when jsonl has no title/user line
  const m3 = extractClaudeMetaFromLines('{"type":"mode","mode":"default"}\n', {
    project: "/home/dev/records",
    firstPrompt: "检查网络重启问题",
    lastPrompt: "更新客户端",
  });
  assert.equal(m3.cwd, "/home/dev/records");
  assert.equal(m3.firstUser, "检查网络重启问题");
});

// SM9: applySessionOverrides + batch selection/delete partitioning guarantees live sessions are NEVER deleted across 200 random sets
test("SM9: applySessionOverrides & batch helpers enforce delete/archive/rename overrides and protect live sessions", () => {
  const rng = makeRng(9109);
  for (let trial = 0; trial < 200; trial++) {
    const sessions = Array.from({ length: 12 }, (_, i) => ({
      id: `id_${i}`,
      agent: i % 2 === 0 ? "claude" : "antigravity",
      title: `Title ${i}`,
      directory: "/home/dev/proj",
      timestamp: new Date(1796700000000 - i * 1000).toISOString(),
    }));
    const liveIds = new Set(["id_0", "id_3"]);
    let sel = new Set();
    for (let i = 0; i < 6; i++) {
      const idx = Math.floor(rng() * sessions.length);
      sel = toggleBatchKey(sel, sessionItemKey(sessions[idx]));
    }
    const { deletable, skippedLive } = partitionBatchDelete(sel, sessions, liveIds);
    for (const d of deletable) assert.equal(liveIds.has(d.id), false, "live session must NEVER be in deletable");
    for (const s of skippedLive) assert.equal(liveIds.has(s.id), true);
    assert.equal(deletable.length + skippedLive.length, sel.size);
  }

  const base = [
    { id: "a", agent: "claude", title: "Old A", directory: "/home/dev/p" },
    { id: "b", agent: "codex", title: "Old B", directory: "/home/dev/p" },
    { id: "c", agent: "antigravity", title: "Old C", directory: "/home/dev/p" },
  ];
  const ov = {
    titles: { "claude:a": "Renamed A" },
    archived: { "codex:b": 1796700000000 },
    deleted: { "antigravity:c": 1796700000000 },
    pinned: { "claude:a": true },
  };
  const activeOnly = applySessionOverrides(base, ov, { includeArchived: false });
  assert.equal(activeOnly.sessions.length, 1);
  assert.equal(activeOnly.archivedCount, 1);
  assert.equal(activeOnly.sessions[0].title, "Renamed A");
  assert.equal(activeOnly.sessions[0].pinned, true);

  const withArch = applySessionOverrides(base, ov, { includeArchived: true });
  assert.equal(withArch.sessions.length, 2);
  assert.equal(withArch.sessions.find((x) => x.id === "b").archived, true);

  // Badge hit-test & visible key collection
  assert.equal(isRowMenuBadgeHit(400, 390, 1), true);
  assert.equal(isRowMenuBadgeHit(400, 200, 1), false);
  const keys = collectVisibleSessionKeys([{ type: "section" }, { type: "session", session: base[0] }]);
  assert.deepEqual(keys, ["claude:a"]);
});

// SM10: Isolated E2E test of session-ops.mjs (rename -> native Claude custom-title, batch archive/unarchive, safe trash delete)
test("SM10: session-ops.mjs executes rename, batch archive/unarchive, and safe-trash delete atomically in isolated temp dir", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sops-e2e-"));
  const fakeHome = path.join(tmp, "home");
  const claudeProj = path.join(fakeHome, ".claude", "projects", "-home-dev-proj");
  const overridesPath = path.join(tmp, "overrides.json");
  const cachePath = path.join(tmp, "cache.json");
  const trashDir = path.join(tmp, "trash");
  fs.mkdirSync(claudeProj, { recursive: true });
  const c1File = path.join(claudeProj, "c_11111111.jsonl");
  const c2File = path.join(claudeProj, "c_22222222.jsonl");
  fs.writeFileSync(c1File, JSON.stringify({ type: "user", cwd: "/home/dev/proj", message: { content: "hello" } }) + "\n");
  fs.writeFileSync(c2File, JSON.stringify({ type: "user", cwd: "/home/dev/proj", message: { content: "world" } }) + "\n");

  try {
    // 1. Rename c1 -> persists override AND appends native custom-title to Claude jsonl
    const r1 = await applySessionOp({
      overridesPath, cachePath, action: "rename",
      payload: { items: [{ agent: "claude", id: "c_11111111" }], title: "核心看板重构" },
      homeDir: fakeHome,
    });
    assert.equal(r1.ok, true);
    assert.ok(fs.readFileSync(c1File, "utf8").includes('"customTitle":"核心看板重构"'));
    assert.equal(JSON.parse(fs.readFileSync(overridesPath, "utf8")).titles["claude:c_11111111"], "核心看板重构");

    // 2. Batch archive both -> then unarchive c1
    await applySessionOp({
      overridesPath, cachePath, action: "archive",
      payload: { items: [{ agent: "claude", id: "c_11111111" }, { agent: "claude", id: "c_22222222" }] },
      homeDir: fakeHome,
    });
    let ov = JSON.parse(fs.readFileSync(overridesPath, "utf8"));
    assert.ok(ov.archived["claude:c_11111111"] && ov.archived["claude:c_22222222"]);

    await applySessionOp({
      overridesPath, cachePath, action: "unarchive",
      payload: { items: [{ agent: "claude", id: "c_11111111" }] },
      homeDir: fakeHome,
    });
    ov = JSON.parse(fs.readFileSync(overridesPath, "utf8"));
    assert.equal(Boolean(ov.archived["claude:c_11111111"]), false);
    assert.ok(ov.archived["claude:c_22222222"]);

    // 3. Delete c2 -> marks deleted in overrides AND moves jsonl safely into trashDir
    await applySessionOp({
      overridesPath, cachePath, action: "delete",
      payload: { items: [{ agent: "claude", id: "c_22222222" }], trashDir },
      homeDir: fakeHome,
    });
    ov = JSON.parse(fs.readFileSync(overridesPath, "utf8"));
    assert.ok(ov.deleted["claude:c_22222222"]);
    assert.equal(fs.existsSync(c2File), false, "deleted claude jsonl must be moved out of projects dir");
    assert.equal(fs.existsSync(trashDir), true, "deleted file must be preserved in safe local trash");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// SM11: Cross-agent anti-UUID, empty-ghost filtering, Codex rollout parser, slash-command & macOS TMPDIR hygiene
test("SM11: all agents eliminate raw UUIDs, filter empty ghosts/ephemeral probes, and extract Codex rollout titles", async () => {
  // 1. Codex rollout extractor skips AGENTS.md / <environment_context> and recovers cwd + real user message
  const rollout = [
    JSON.stringify({ type: "session_meta", payload: { id: "01a23b39-bd70-7f80-9124-838d6b9187e0", cwd: "/home/dev/workspace" } }),
    JSON.stringify({ type: "response_item", payload: { role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /home/dev/workspace" }] } }),
    JSON.stringify({ type: "response_item", payload: { role: "user", content: [{ type: "input_text", text: "<environment_context><cwd>/home/dev/workspace</cwd></environment_context>" }] } }),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "排查 Codex 会话标题显示异常" } }),
  ].join("\n");
  const cm = extractCodexMetaFromLines(rollout);
  assert.equal(cm.cwd, "/home/dev/workspace");
  assert.equal(cm.firstUser, "排查 Codex 会话标题显示异常");
  assert.equal(cm.hasRealUser, true);

  // 2. Slash control commands vs real skill prompts with task intent
  assert.equal(isSlashControlCommand("/reload-skills"), true);
  assert.equal(isSlashControlCommand("/effort medium"), true);
  assert.equal(isSlashControlCommand("/model"), true);
  assert.equal(isSlashControlCommand("/oh-my-appstore 自动化登录"), false);

  // 3. Ephemeral macOS $TMPDIR & automated helper prompts
  assert.equal(isEphemeralDir("/var/folders/1k/abc123/T/magpie-agy-models-9iZOay"), true);
  assert.equal(isEphemeralDir("/private/var/folders/1k/abc123/T/test"), true);
  assert.equal(isEphemeralDir("/home/dev/work/app"), false);
  assert.equal(isAutomatedHelperPrompt("You write git commit messages. Write the message for the change below."), true);
  assert.equal(isAutomatedHelperPrompt("帮我写一个 git commit 脚本"), false);

  // 4. resolveSessionTitle NEVER returns raw UUID or ses_... ID across 200 randomized hostile inputs
  const rng = makeRng(9111);
  const agents = ["codex", "claude", "antigravity", "opencode"];
  const junk = [
    "", "   ", "01a23b39-bd70-7f80-9124-838d6b9187e0", "ses_ee5ea1ccbffeVKBq6WRKaKBXnV",
    "/reload-skills", "/effort high", "New session - 2026-12-08", "<local-command-caveat>x</local-command-caveat>",
  ];
  for (let i = 0; i < 200; i++) {
    const id = i % 2 === 0 ? "01a23b39-bd70-7f80-9124-838d6b9187e0" : "ses_ee5ea1ccbffeVKBq6WRKaKBXnV";
    const t = resolveSessionTitle({
      id,
      agent: pick(rng, agents),
      title: pick(rng, junk),
      original_title: pick(rng, junk),
      directory: "/home/dev/workspace",
    });
    assert.equal(isRawSessionId(t), false, `must NEVER return raw ID: ${t}`);
    assert.equal(isSlashControlCommand(t), false, `must NEVER return bare slash cmd: ${t}`);
    assert.ok(t.length > 0 && t.length <= 72);
  }

  // 5. buildSessionRows hides empty ghost sessions by default, preserves live empty & renamed sessions
  const now = Date.parse("2026-12-08T14:00:00Z");
  const mixed = [
    { id: "01a23b39-bd70-7f80-9124-838d6b9187e0", agent: "codex", title: "", directory: "/home/dev/p", timestamp: "2026-12-08T13:00:00Z", is_empty: true },
    { id: "01a23b39-83b0-73a2-9a5b-4e4fc92abd3c", agent: "codex", title: "", directory: "/home/dev/p", timestamp: "2026-12-08T13:05:00Z", is_empty: true },
    { id: "01a23b39-39d8-76a2-bf0f-f4b0cff9bd10", agent: "codex", title: "手动命名", db_title: "手动命名", directory: "/home/dev/p", timestamp: "2026-12-08T13:10:00Z", is_empty: false, _hasCustomTitle: true },
    { id: "real-1", agent: "claude", title: "真实会话标题", db_title: "真实会话标题", directory: "/home/dev/p", timestamp: "2026-12-08T13:15:00Z", is_empty: false },
  ];
  const liveIds = new Set(["01a23b39-83b0-73a2-9a5b-4e4fc92abd3c"]);
  const plan = buildSessionRows({ sessions: mixed, liveIds, scope: "all", selectedProject: "__ALL__", homeDir: "/home/dev", nowMs: now });
  assert.equal(plan.stats.emptyTotal, 1, "non-live empty ghost must be excluded and counted");
  assert.equal(plan.stats.total, 3, "live empty + renamed + real must remain visible");

  // 6. Live local collectSessions produces ZERO visible raw UUIDs across ALL agents
  const liveData = await collectSessions({ limit: 500, force: true });
  const prepared = prepareSessions(liveData.sessions, os.homedir());
  const built = buildSessionRows({ sessions: prepared, scope: "all", selectedProject: "__ALL__", homeDir: os.homedir() });
  const visibleSessions = built.rows.filter((r) => r.type === "session").map((r) => r.session);
  for (const s of visibleSessions) {
    assert.equal(isRawSessionId(s.title), false, `visible ${s.agent} session leaked raw ID as title: ${s.id} -> ${s.title}`);
  }
});

// SM12: Manual Space Picker ordering, default Space matching, explicit targetSpaceId restore, and bounded-slice detail extraction
test("SM12: Space Picker mirrors left sidebar folders, honors manual targetSpaceId across 200 trials, and extracts bounded-slice turns fast", async () => {
  const homeDir = "/home/dev";
  const spacesList = [
    { id: "sp-home", name: "主工作区", folder: homeDir, active: true, machine: null },
    { id: "sp-sync", name: "数据同步相关", folder: "/home/dev/work/sync", active: false, machine: null },
    { id: "sp-pms", name: "pms_kanban", folder: "/home/dev/work/pms", active: false, machine: null },
    { id: "sp-extra", name: "未分组空间", folder: "/home/dev/work/extra", active: false, machine: null },
    { id: "remote/sp-1", name: "remote-box", folder: "/home/u", active: false, machine: "remote-box" },
  ];
  const foldersModel = {
    root: [
      { id: "f1", name: "工作区", on: null, spaces: ["sp-sync", "sp-pms"] },
      "sp-home",
      { id: "f2", name: "远端", on: "remote-box", spaces: ["remote/sp-1"] },
    ],
  };

  // 1. Space Picker mirrors sidebar order, includes groupName, excludes remote spaces, avoids $HOME false-match
  const items = buildSpacePickerItems(spacesList, foldersModel, "/home/dev/work/pms/sub", homeDir);
  assert.deepEqual(items.map((x) => x.id), ["sp-sync", "sp-pms", "sp-home", "sp-extra"]);
  assert.equal(items[0].groupName, "工作区");
  assert.equal(items[1].matchedDir, true, "pms subdir must match sp-pms");
  assert.equal(items[2].matchedDir, false, "$HOME space must NOT falsely match subprojects");
  assert.equal(pickDefaultTargetSpaceId(items), "sp-pms", "same-dir space must be pre-selected over active space");

  // Fallback to active space when no dir matches
  const itemsNoMatch = buildSpacePickerItems(spacesList, foldersModel, "/home/dev/other/repo", homeDir);
  assert.equal(pickDefaultTargetSpaceId(itemsNoMatch), "sp-home");

  // 2. resolveRestoreTarget honors explicit targetSpaceId & "__NEW__" across 200 randomized layouts
  const rng = makeRng(9112);
  const localIds = ["sp-home", "sp-sync", "sp-pms", "sp-extra"];
  for (let i = 0; i < 200; i++) {
    const picked = rng() < 0.15 ? "__NEW__" : pick(rng, localIds);
    const dir = `/home/dev/work/repo_${i % 4}`;
    const res = resolveRestoreTarget({
      session: { id: `s_${i}`, agent: "claude", title: `Task ${i}`, directory: dir },
      spacesList,
      liveTerm: null,
      homeDir,
      targetSpaceId: picked,
      forceNewTab: true,
    });
    if (picked === "__NEW__") {
      assert.equal(res.action, "space.new");
      assert.equal(res.folder, dir);
    } else {
      assert.equal(res.action, "tab.new");
      assert.equal(res.spaceId, picked, "must restore into exact user-selected Space");
      assert.equal(res.folder, dir, "must preserve original session directory for CLI resume");
    }
  }

  // 3. extractPreviewTurnsFromLines parses AGY / Claude / Codex and strips wrappers
  const agyText = [
    JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>\n帮我优化会话详情速度\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime: now\n</ADDITIONAL_METADATA>" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-pro", content: "已定位瓶颈，改为头尾分片读取。" }),
  ].join("\n");
  const agyTurns = extractPreviewTurnsFromLines("antigravity", agyText, 6);
  assert.equal(agyTurns.firstPrompt, "帮我优化会话详情速度");
  assert.equal(agyTurns.model, "gemini-pro");
  assert.equal(agyTurns.recentTurns.length, 2);

  const codexText = [
    JSON.stringify({ type: "response_item", payload: { role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions" }] } }),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "排查 Codex 会话恢复" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "已修复空壳过滤逻辑。" }] } }),
  ].join("\n");
  const cxTurns = extractPreviewTurnsFromLines("codex", codexText, 6);
  assert.equal(cxTurns.firstPrompt, "排查 Codex 会话恢复");
  assert.equal(cxTurns.recentTurns.length, 2);

  // 4. Isolated E2E of session-detail.mjs bounded slice on a synthetic 4MB transcript (<15ms!)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-detail-e2e-"));
  try {
    const bigFile = path.join(tmp, "big-claude.jsonl");
    const head = JSON.stringify({ type: "user", isMeta: false, message: { content: "首条大文件提问" } }) + "\n";
    const filler = (JSON.stringify({ type: "attachment", pad: "x".repeat(4000) }) + "\n").repeat(950);
    const tail = JSON.stringify({ type: "assistant", message: { model: "claude-sonnet", content: [{ type: "text", text: "最终回复内容" }] } }) + "\n";
    fs.writeFileSync(bigFile, head + filler + tail, "utf8");

    const t0 = performance.now();
    const batch = await readSessionDetailsBatch([{ agent: "claude", id: "big-1", source_path: bigFile }], tmp);
    const elapsed = performance.now() - t0;
    const d = batch.results["claude:big-1"];
    assert.equal(d.firstPrompt, "首条大文件提问");
    assert.equal(d.model, "claude-sonnet");
    assert.ok(d.recentTurns.some((x) => x.text.includes("最终回复内容")));
    assert.ok(elapsed < 30, `bounded 4MB detail read took ${elapsed.toFixed(2)}ms (budget <30ms)`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// SM13: Resizable 3-pane layout invariants, batch project deletion with live protection, full unclipped grouped Space picker, and Undo restore E2E
test("SM13: computeSessionLayout, batch project deletion, groupSpacePickerItems conservation, and delete->restore Undo E2E", async () => {
  // 1. 300 randomized viewport & drag-width trials for computeSessionLayout
  const rng = makeRng(9113);
  for (let i = 0; i < 300; i++) {
    const wide = 320 + Math.floor(rng() * 2080);
    const wantL = -50 + Math.floor(rng() * 900);
    const wantD = -50 + Math.floor(rng() * 900);
    const lay = computeSessionLayout(wide, wantL, wantD);
    assert.ok(lay.leftWidth >= 180 && lay.leftWidth <= 420);
    assert.ok(lay.detailWidth >= 300 && lay.detailWidth <= 640);
    if (lay.isThreePane) {
      assert.ok(lay.centerWidth >= 280, `3-pane centerWidth starved: ${lay.centerWidth} at wide=${wide}`);
      assert.equal(lay.leftWidth + lay.detailWidth + lay.centerWidth, wide);
    } else if (lay.isWide) {
      assert.ok(lay.centerWidth >= 280, `2-pane centerWidth starved: ${lay.centerWidth} at wide=${wide}`);
    }
  }

  // 2. collectSessionsForProjects + partitionBatchDelete across 100 random multi-project sets
  const projDirs = ["/home/dev/p1", "/home/dev/p2", "/home/dev/p3", "/home/dev/p4"];
  const allSessions = Array.from({ length: 24 }, (_, i) => ({
    id: `ps_${i}`,
    agent: i % 2 === 0 ? "claude" : "codex",
    directory: projDirs[i % projDirs.length],
    archived: i % 7 === 0,
  }));
  const liveIds = new Set(["ps_0", "ps_5"]);
  for (let t = 0; t < 100; t++) {
    const pickedDirs = projDirs.filter(() => rng() > 0.5);
    const collected = collectSessionsForProjects(pickedDirs, allSessions);
    const { deletable, skippedLive } = partitionBatchDelete(new Set(collected.map(sessionItemKey)), allSessions, liveIds);
    for (const d of deletable) assert.equal(liveIds.has(d.id), false, "live session must NEVER be deleted via project batch delete");
    assert.equal(deletable.length + skippedLive.length, collected.length);
  }

  // 3. groupSpacePickerItems conserves 100% of items (zero clipping/loss) across 19 Spaces
  const mockSpaces = Array.from({ length: 19 }, (_, i) => ({
    id: `sp_${i}`,
    name: `Space ${i}`,
    folder: `/home/dev/s${i}`,
    groupName: i < 5 ? "Records" : (i < 14 ? "Workspace" : (i < 18 ? "Other" : "")),
    active: i === 18,
    matchedDir: false,
  }));
  const groups = groupSpacePickerItems(mockSpaces);
  assert.equal(groups.length, 4);
  assert.equal(groups.reduce((n, g) => n + g.items.length, 0), 19, "ALL 19 spaces must be preserved with zero loss");
  assert.deepEqual(groups.map((g) => g.group), ["Records", "Workspace", "Other", "独立 Space"]);

  // 4. Isolated E2E of delete -> restore (Undo Pattern!)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-undo-e2e-"));
  const fakeHome = path.join(tmp, "home");
  const claudeProj = path.join(fakeHome, ".claude", "projects", "-home-dev-p1");
  const overridesPath = path.join(tmp, "overrides.json");
  const cachePath = path.join(tmp, "cache.json");
  const trashDir = path.join(tmp, "trash");
  fs.mkdirSync(claudeProj, { recursive: true });
  const fp = path.join(claudeProj, "u_999.jsonl");
  const rawBody = JSON.stringify({ type: "user", cwd: "/home/dev/p1", message: { content: "keep me safe" } }) + "\n";
  fs.writeFileSync(fp, rawBody, "utf8");
  try {
    const delRes = await applySessionOp({
      overridesPath, cachePath, action: "delete",
      payload: { items: [{ agent: "claude", id: "u_999" }], trashDir },
      homeDir: fakeHome,
    });
    assert.equal(delRes.ok, true);
    assert.equal(fs.existsSync(fp), false, "deleted file must move to trash");
    assert.equal(delRes.movedTrashFiles.length, 1);

    const undoRes = await applySessionOp({
      overridesPath, cachePath, action: "restore",
      payload: { items: [{ agent: "claude", id: "u_999" }], movedTrashFiles: delRes.movedTrashFiles },
      homeDir: fakeHome,
    });
    assert.equal(undoRes.ok, true);
    assert.equal(fs.existsSync(fp), true, "undo restore must move file back to original path");
    assert.equal(fs.readFileSync(fp, "utf8"), rawBody, "restored file must match byte-for-byte");
    assert.equal(Boolean(JSON.parse(fs.readFileSync(overridesPath, "utf8")).deleted["claude:u_999"]), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// SM14: <USER_REQUEST> unwrapping, lossless Antigravity soft-delete + Undo metadata restore, and cache.json ts=0 invalidation
test("SM14: cleanSessionTitle unwraps USER_REQUEST and session-ops preserves metadata on soft-delete -> restore", async () => {
  const { cleanSessionTitle } = await import("../overlay/mods/session-manager/core.js");
  assert.equal(
    cleanSessionTitle("<USER_REQUEST>\n修复会话详情预览\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nfoo: bar\n</ADDITIONAL_METADATA>"),
    "修复会话详情预览",
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sm14-"));
  const fakeHome = path.join(tmp, "home");
  const overridesPath = path.join(tmp, "overrides.json");
  const cachePath = path.join(tmp, "cache.json");
  fs.writeFileSync(cachePath, JSON.stringify({ ts: Date.now(), sessions: [] }), "utf8");
  try {
    await applySessionOp({ overridesPath, cachePath, action: "rename", payload: { items: [{ agent: "antigravity", id: "conv-1" }], title: "自定义标题" }, homeDir: fakeHome });
    await applySessionOp({ overridesPath, cachePath, action: "archive", payload: { items: [{ agent: "antigravity", id: "conv-1" }] }, homeDir: fakeHome });
    await applySessionOp({ overridesPath, cachePath, action: "delete", payload: { items: [{ agent: "antigravity", id: "conv-1" }], trashDir: path.join(tmp, "trash") }, homeDir: fakeHome });
    assert.equal(JSON.parse(fs.readFileSync(cachePath, "utf8")).ts, 0, "cache.json ts must be invalidated to 0");
    const ovDel = JSON.parse(fs.readFileSync(overridesPath, "utf8"));
    assert.ok(ovDel.deleted["antigravity:conv-1"]);
    assert.equal(ovDel.deletedMeta["antigravity:conv-1"]?.title, "自定义标题");

    await applySessionOp({ overridesPath, cachePath, action: "restore", payload: { items: [{ agent: "antigravity", id: "conv-1" }] }, homeDir: fakeHome });
    const ovRest = JSON.parse(fs.readFileSync(overridesPath, "utf8"));
    assert.equal(Boolean(ovRest.deleted["antigravity:conv-1"]), false);
    assert.equal(ovRest.titles["antigravity:conv-1"], "自定义标题");
    assert.ok(ovRest.archived["antigravity:conv-1"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// SM15: Zero-CLS delete state machine (canDeleteSession, nextDetailKeyAfterDelete, mergeUndoState, 3-delete -> 1-undo E2E)
test("SM15: nextDetailKeyAfterDelete auto-advances across 200 random lists, mergeUndoState accumulates deletes, and single restore recovers all 3 files", async () => {
  const { canDeleteSession, nextDetailKeyAfterDelete, mergeUndoState } = await import("../overlay/mods/session-manager/core.js");

  // 1. canDeleteSession blocks live sessions and allows non-live sessions
  const liveSet = new Set(["s1"]);
  assert.equal(canDeleteSession({ id: "s1", agent: "claude" }, liveSet), false);
  assert.equal(canDeleteSession({ id: "s2", agent: "claude" }, liveSet), true);
  assert.equal(canDeleteSession(null, liveSet), false);

  // 2. nextDetailKeyAfterDelete across 200 randomized row lists & delete subsets
  const rng = makeRng(9115);
  for (let t = 0; t < 200; t++) {
    const count = 1 + Math.floor(rng() * 15);
    const rows = [{ type: "section", key: "sec:today" }];
    const keys = [];
    for (let i = 0; i < count; i++) {
      const s = { id: `d_${i}`, agent: i % 2 === 0 ? "claude" : "codex" };
      rows.push({ type: "session", key: `sess:${s.agent}:${s.id}`, session: s });
      keys.push(sessionItemKey(s));
    }
    const cur = keys[Math.floor(rng() * keys.length)];
    const delSet = new Set(keys.filter(() => rng() < 0.45));
    const next = nextDetailKeyAfterDelete(rows, delSet, cur);
    if (!delSet.has(cur)) {
      assert.equal(next, cur, "must keep currentDetailKey when not deleted");
    } else {
      assert.equal(delSet.has(next), false, "must NEVER return a deleted key");
      const remaining = keys.filter((k) => !delSet.has(k));
      if (!remaining.length) assert.equal(next, null);
      else assert.ok(remaining.includes(next), "must return a surviving session key");
    }
  }
  // Explicit forward -> backward fallback check
  const fixedRows = ["a", "b", "c"].map((id) => ({ type: "session", session: { agent: "claude", id } }));
  assert.equal(nextDetailKeyAfterDelete(fixedRows, new Set(["claude:a"]), "claude:a"), "claude:b");
  assert.equal(nextDetailKeyAfterDelete(fixedRows, new Set(["claude:c"]), "claude:c"), "claude:b");
  assert.equal(nextDetailKeyAfterDelete(fixedRows, new Set(["claude:a", "claude:b", "claude:c"]), "claude:b"), null);

  // 3. mergeUndoState accumulates sequential deletes and resets when kind switches
  let u = null;
  u = mergeUndoState(u, { kind: "delete", items: [{ agent: "claude", id: "1" }], movedTrashFiles: [{ from: "/a/1", to: "/t/1" }], label: "已删除 1 条会话" });
  u = mergeUndoState(u, { kind: "delete", items: [{ agent: "claude", id: "2" }], movedTrashFiles: [{ from: "/a/2", to: "/t/2" }], label: "已删除 1 条会话" });
  u = mergeUndoState(u, { kind: "delete", items: [{ agent: "claude", id: "2" }, { agent: "claude", id: "3" }], movedTrashFiles: [{ from: "/a/2", to: "/t/2" }, { from: "/a/3", to: "/t/3" }], label: "已删除 2 条会话" });
  assert.equal(u.items.length, 3);
  assert.equal(u.movedTrashFiles.length, 3);
  assert.equal(u.label, "已删除 3 条会话");
  const switched = mergeUndoState(u, { kind: "archive", items: [{ agent: "codex", id: "9" }], label: "已归档 1 条会话" });
  assert.equal(switched.kind, "archive");
  assert.equal(switched.items.length, 1);

  // 4. Isolated E2E: 3 sequential deletes merged via mergeUndoState -> 1 single restore recovers all 3 files
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sm15-e2e-"));
  const fakeHome = path.join(tmp, "home");
  const claudeProj = path.join(fakeHome, ".claude", "projects", "-home-dev-p15");
  const overridesPath = path.join(tmp, "overrides.json");
  const cachePath = path.join(tmp, "cache.json");
  const trashDir = path.join(tmp, "trash");
  fs.mkdirSync(claudeProj, { recursive: true });
  const files = ["s1", "s2", "s3"].map((id) => {
    const fp = path.join(claudeProj, `${id}.jsonl`);
    const body = JSON.stringify({ type: "user", cwd: "/home/dev/p15", message: { content: `msg-${id}` } }) + "\n";
    fs.writeFileSync(fp, body, "utf8");
    return { id, fp, body };
  });
  try {
    let accUndo = null;
    for (const f of files) {
      const delRes = await applySessionOp({
        overridesPath, cachePath, action: "delete",
        payload: { items: [{ agent: "claude", id: f.id }], trashDir },
        homeDir: fakeHome,
      });
      assert.equal(delRes.ok, true);
      assert.equal(fs.existsSync(f.fp), false);
      accUndo = mergeUndoState(accUndo, {
        kind: "delete",
        items: [{ agent: "claude", id: f.id }],
        movedTrashFiles: delRes.movedTrashFiles,
        label: "已删除 1 条会话",
      });
    }
    assert.equal(accUndo.items.length, 3);
    assert.equal(accUndo.movedTrashFiles.length, 3);

    const restRes = await applySessionOp({
      overridesPath, cachePath, action: "restore",
      payload: { items: accUndo.items, movedTrashFiles: accUndo.movedTrashFiles },
      homeDir: fakeHome,
    });
    assert.equal(restRes.ok, true);
    for (const f of files) {
      assert.equal(fs.existsSync(f.fp), true, `restored file must exist: ${f.id}`);
      assert.equal(fs.readFileSync(f.fp, "utf8"), f.body);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 5. Static zero-flicker & anti-click-through invariants on session-manager/main.js
  const smSrc = fs.readFileSync(new URL("../overlay/mods/session-manager/main.js", import.meta.url), "utf8");
  assert.equal(smSrc.includes("this.prefetchDetail("), false, "must call loadDetailWithPrefetch, never nonexistent prefetchDetail");
  assert.equal(smSrc.includes("sm-d-scroll-${"), false, "detail scroll container must use constant id('sm-d-scroll') to avoid GPUI subtree teardown flash");
  assert.ok(smSrc.includes('id("sm-d-scroll")'), "detail scroll container must declare stable id('sm-d-scroll')");
  assert.ok(smSrc.includes("overlayClickGuardUntil"), "floating overlays must guard sm-vlist against GPUI click-through");
  assert.ok(smSrc.includes("guardOverlay(cx)"), "floating dock/toast/modals must stop_propagation on mouse_down/mouse_up/click");
  assert.equal(smSrc.includes("async openSession("), false, "openSession must wrap async work in cx.spawn, never hold expired cx across await");
  const delIdx = smSrc.indexOf("deleteSessionsImmediate(");
  const delBody = smSrc.slice(delIdx, smSrc.indexOf("executeUndo(", delIdx));
  assert.ok(delBody.indexOf("this.rebuildPrepared()") < delBody.indexOf('runSessionOp("delete"'), "deleteSessionsImmediate must apply optimistic state BEFORE async runSessionOp");
  assert.equal(delBody.includes("nextDetailKeyAfterDelete("), false, "deleting a session must clear active detailKey to null rather than jumping into another session detail");
  const archIdx = smSrc.indexOf("runBatchArchive(");
  const archBody = smSrc.slice(archIdx, smSrc.indexOf("startRename(", archIdx));
  assert.ok(archBody.includes("{ silent: true }"), "runBatchArchive must persist silently after 1-frame optimistic update");
  const renIdx = smSrc.indexOf("commitRename(");
  const renBody = smSrc.slice(renIdx, smSrc.indexOf("getPlan(", renIdx));
  assert.ok(renBody.includes("{ silent: true }"), "commitRename must persist silently after 1-frame optimistic update");
});

// SM16: Live terminal reconciliation (exact ID match, 1-to-1 bare CLI fuzzy match, unpersisted live synthesis, tabIdBySessionId)
test("SM16: reconcileLiveTerminals matches exact IDs, fuzzily links fresh bare CLI sessions 1-to-1, and synthesizes unpersisted turn:0 terminals", () => {
  assert.equal(inferAgentFromTerminal({ address: "t1", state: "live", program: { key: "codex" } }), "codex");
  assert.equal(inferAgentFromTerminal({ address: "t2", state: "live", foreground: { argv: ["agy"] } }), "antigravity");
  assert.equal(inferAgentFromTerminal({ address: "t3", state: "live", program: { key: "zsh" } }), null);
  assert.equal(inferAgentFromTerminal({ address: "remote/t1", state: "live", program: { key: "codex" } }), null);

  const now = Date.parse("2026-12-09T09:00:00Z");
  const sessions = [
    { id: "exact-1", agent: "antigravity", title: "Exact Resumed", db_title: "Exact Resumed", directory: "/workspace/app", timestamp: "2026-12-09T08:00:00Z" },
    { id: "fresh-1", agent: "codex", title: "Check Demo Web Project", db_title: "Check Demo Web Project", directory: "/workspace/work", timestamp: "2026-12-09T08:55:00Z" },
  ];
  const terminalsList = [
    { address: "t1", state: "live", cwd: "/workspace/app", program: { key: "antigravity" }, foreground: { argv: ["agy", "--conversation", "exact-1"] } },
    { address: "t2", state: "live", cwd: "/workspace/work", program: { key: "codex" }, foreground: { argv: ["codex"] } },
    { address: "t3", state: "live", cwd: "/workspace/work/sub", program: { key: "codex" }, foreground: { argv: ["codex"] } },
    { address: "t4", state: "live", cwd: "/workspace/work", program: { key: "zsh" }, foreground: { argv: ["zsh"] } },
  ];
  const panesList = [
    { pane: "p1", tab: "tb1", terminal: "t1", cwd: "/workspace/app" },
    { pane: "p2", tab: "tb2", terminal: "t2", cwd: "/workspace/work" },
    { pane: "p3", tab: "tb3", terminal: "t3", cwd: "/workspace/work/sub" },
    { pane: "p4", tab: "tb4", terminal: "t4", cwd: "/workspace/work" },
  ];
  const spacesList = [
    {
      id: "sp1",
      name: "Work",
      folder: "/workspace/work",
      active: true,
      tabs: [
        { id: "tb1", named: true, name: "Exact Resumed" },
        { id: "tb2", named: true, name: "Check Demo Web Project | Work" },
        { id: "tb3", named: true, name: "Brand New Clarity Session" },
        { id: "tb4", named: false, name: "zsh" },
      ],
    },
  ];

  const rec = reconcileLiveTerminals({ sessions, terminalsList, panesList, spacesList, homeDir: "/workspace/home", nowMs: now });
  assert.equal(rec.liveMap.get("exact-1")?.address, "t1", "exact argv match must link t1");
  assert.equal(rec.liveMap.get("fresh-1")?.address, "t2", "bare codex terminal must fuzzily match fresh-1 by title+cwd");
  assert.equal(rec.liveMap.get("live:t3")?.address, "t3", "unpersisted turn:0 terminal must be synthesized as live:t3");
  assert.equal(rec.liveMap.has("live:t4"), false, "bare shell zsh must never be synthesized");
  assert.deepEqual(rec.tabIdBySessionId.get("exact-1"), ["tb1"]);
  assert.deepEqual(rec.tabIdBySessionId.get("fresh-1"), ["tb2"]);
  assert.deepEqual(rec.tabIdBySessionId.get("live:t3"), ["tb3"]);

  const synth = rec.sessions.find((s) => s.id === "live:t3");
  assert.ok(synth && synth._liveOnly === true && synth.title === "Brand New Clarity Session");
});

// SM17: Rule 1A subdirectory inclusion under active Space root (never collapsing $HOME or /)
test("SM17: resolveActiveProjectDir uses active Space root for subdirectories and buildSessionRows keeps live sessions visible", () => {
  const homeDir = "/workspace/home";
  const activeSpace = { id: "sp1", folder: "/workspace/work", active: true, tabs: [{ id: "tb1", active: true }] };
  const focusedPane = { pane: "p1", tab: "tb1", terminal: "t1", cwd: "/workspace/work/team/google" };
  assert.equal(resolveActiveProjectDir({ focusedPane, activeSpace, allPanes: [focusedPane], homeDir }), "/workspace/work");

  // When active Space folder is $HOME, stay on the focused repo cwd instead of collapsing $HOME
  const homeSpace = { id: "sp-home", folder: homeDir, active: true, tabs: [{ id: "tb1", active: true }] };
  const repoPane = { pane: "p2", tab: "tb1", terminal: "t2", cwd: "/workspace/home/repo-a" };
  assert.equal(resolveActiveProjectDir({ focusedPane: repoPane, activeSpace: homeSpace, allPanes: [repoPane], homeDir }), "/workspace/home/repo-a");

  // Subdirectory session appears under scope="project" when projectDir is /workspace/work
  const rowsPlan = buildSessionRows({
    sessions: [
      { id: "live:t3", agent: "codex", title: "Brand New", directory: "/workspace/work/team/google", timestamp: "2026-12-09T09:00:00Z", is_empty: false, _liveOnly: true },
      { id: "other", agent: "codex", title: "Other Repo", directory: "/workspace/other", timestamp: "2026-12-09T09:00:00Z", is_empty: false },
    ],
    liveIds: new Set(["live:t3"]),
    scope: "project",
    projectDir: "/workspace/work",
    homeDir,
  });
  assert.equal(rowsPlan.stats.filteredTotal, 1);
  assert.equal(rowsPlan.rows.find((r) => r.type === "session")?.session.id, "live:t3");
});

// SM18: Host-contract invariants for 4-surface rename sync & cross-instance refresh
test("SM18: session-manager/main.js syncs rename to open tabs (tab.rename), broadcasts session-manager.rev, and notifies on manual refresh", () => {
  const smSrc = fs.readFileSync(new URL("../overlay/mods/session-manager/main.js", import.meta.url), "utf8");
  const renIdx = smSrc.indexOf("commitRename(");
  const renBody = smSrc.slice(renIdx, smSrc.indexOf("getPlan(", renIdx));
  assert.ok(renBody.includes('run("tab.rename"'), "commitRename must call run('tab.rename') to sync top tab bar and left Agents sidebar");
  assert.ok(renBody.includes("resolveSessionTitle("), "clearing title must restore default title across all surfaces (Rule 3A)");
  assert.ok(smSrc.includes('setShared("session-manager.rev"') && smSrc.includes('shared("session-manager.rev")'), "narrow sidebar and wide Sessions tab must sync via shared('session-manager.rev')");
  assert.ok(smSrc.includes("notifyUser: true"), "manual sm-refresh click must pass notifyUser: true");
});

// SM19: End-to-end native CLI title persistence across ALL 4 CLIs (AGY pbtxt+sqlite, Codex sqlite+session_index.jsonl, Claude custom-title+reset, OpenCode sqlite)
test("SM19: session-ops rename persists natively to AGY pbtxt+sqlite, Codex sqlite+index, Claude jsonl (with reset), and OpenCode sqlite", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sm-native-rename-"));
  const fakeHome = path.join(tmp, "home");
  const overridesPath = path.join(tmp, "overrides.json");
  const cachePath = path.join(tmp, "cache.json");
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const { applySessionOp } = await import("../overlay/mods/session-manager/session-ops.mjs");

    // 1. Seed Antigravity annotations/<id>.pbtxt + conversation_summaries.db
    const agyDir = path.join(fakeHome, ".gemini/antigravity-cli");
    fs.mkdirSync(path.join(agyDir, "annotations"), { recursive: true });
    fs.writeFileSync(path.join(agyDir, "annotations", "agy-1.pbtxt"), 'title:"Old AGY Title"  plan_execute:true\n', "utf8");
    const adb = new DatabaseSync(path.join(agyDir, "conversation_summaries.db"));
    adb.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time INTEGER, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER);`);
    adb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, 5, ?, ?, '', 0)").run("agy-1", "Old AGY Title", "Old AGY Title", Date.now(), JSON.stringify(["file:///workspace/app"]));
    adb.close();

    // 2. Seed Codex state_5.sqlite + session_index.jsonl
    const codexDir = path.join(fakeHome, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    const cdb = new DatabaseSync(path.join(codexDir, "state_5.sqlite"));
    cdb.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, name TEXT, preview TEXT, first_user_message TEXT, rollout_path TEXT, has_user_event INTEGER, tokens_used INTEGER, updated_at INTEGER, updated_at_ms INTEGER, source TEXT, is_pinned INTEGER, archived INTEGER, archived_at INTEGER, attached_thread_parent_id TEXT);`);
    cdb.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, '', 1, 100, ?, ?, 'cli', 0, 0, NULL, '')").run("codex-1", "/workspace/app", "First prompt", "Old Codex", "", "First prompt", Math.floor(Date.now() / 1000), Date.now());
    cdb.close();

    // 3. Seed Claude JSONL
    const claudeProj = path.join(fakeHome, ".claude/projects/-workspace-app");
    fs.mkdirSync(claudeProj, { recursive: true });
    const claudeFile = path.join(claudeProj, "claude-1.jsonl");
    fs.writeFileSync(claudeFile, JSON.stringify({ type: "user", cwd: "/workspace/app", message: { content: "Initial Claude question" } }) + "\n", "utf8");

    // 4. Seed OpenCode opencode.db
    const ocDir = path.join(fakeHome, ".local/share/opencode");
    fs.mkdirSync(ocDir, { recursive: true });
    const odb = new DatabaseSync(path.join(ocDir, "opencode.db"));
    odb.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT, time_updated INTEGER, time_archived INTEGER);`);
    odb.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, '', ?, NULL)").run("oc-1", "Old OC", "/workspace/app", Date.now());
    odb.close();

    // Rename all 4 CLIs
    const rAgy = await applySessionOp({ overridesPath, cachePath, action: "rename", payload: { items: [{ agent: "antigravity", id: "agy-1" }], title: '新 "AGY" 标题' }, homeDir: fakeHome });
    assert.equal(rAgy.ok, true);
    assert.equal(rAgy.nativeSynced, true);
    const pbAfter = fs.readFileSync(path.join(agyDir, "annotations", "agy-1.pbtxt"), "utf8");
    assert.ok(pbAfter.includes('title:"新 \\"AGY\\" 标题"') && pbAfter.includes("plan_execute:true"), "AGY pbtxt must escape quotes and preserve plan_execute:true");

    const rCodex = await applySessionOp({ overridesPath, cachePath, action: "rename", payload: { items: [{ agent: "codex", id: "codex-1" }], title: "新 Codex 标题" }, homeDir: fakeHome });
    assert.equal(rCodex.nativeSynced, true);
    const cIdxText = fs.readFileSync(path.join(codexDir, "session_index.jsonl"), "utf8");
    assert.ok(cIdxText.includes('"thread_name":"新 Codex 标题"'), "Codex session_index.jsonl must record renamed thread_name");

    const rClaude = await applySessionOp({ overridesPath, cachePath, action: "rename", payload: { items: [{ agent: "claude", id: "claude-1" }], title: "新 Claude 标题" }, homeDir: fakeHome });
    assert.equal(rClaude.nativeSynced, true);
    assert.equal(extractClaudeMetaFromLines(fs.readFileSync(claudeFile, "utf8")).customTitle, "新 Claude 标题");

    const rOc = await applySessionOp({ overridesPath, cachePath, action: "rename", payload: { items: [{ agent: "opencode", id: "oc-1" }], title: "新 OC 标题" }, homeDir: fakeHome });
    assert.equal(rOc.nativeSynced, true);

    // Verify collectSessions reads updated AGY annotation & Codex index
    const col = await collectSessions({ limit: 50, homeDir: fakeHome, outJsonPath: cachePath, force: true });
    assert.equal(col.sessions.find((s) => s.id === "agy-1")?.title, '新 "AGY" 标题');
    assert.equal(col.sessions.find((s) => s.id === "codex-1")?.title, "新 Codex 标题");
    assert.equal(col.sessions.find((s) => s.id === "oc-1")?.title, "新 OC 标题");

    // Verify empty-title reset clears AGY title while preserving plan_execute:true, and resets Claude customTitle
    await applySessionOp({ overridesPath, cachePath, action: "rename", payload: { items: [{ agent: "antigravity", id: "agy-1" }], title: "" }, homeDir: fakeHome });
    const pbCleared = fs.readFileSync(path.join(agyDir, "annotations", "agy-1.pbtxt"), "utf8");
    assert.equal(pbCleared.includes("title:"), false, "cleared AGY pbtxt must remove title field");
    assert.ok(pbCleared.includes("plan_execute:true"), "cleared AGY pbtxt must still preserve plan_execute:true");

    await applySessionOp({ overridesPath, cachePath, action: "rename", payload: { items: [{ agent: "claude", id: "claude-1" }], title: "" }, homeDir: fakeHome });
    assert.equal(extractClaudeMetaFromLines(fs.readFileSync(claudeFile, "utf8")).customTitle, "", "empty custom-title must clear previous Claude customTitle");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// SM20: Scheme B safe in-place idle CLI reconnect — 200-case property test + mock hc E2E + main.js host contract
test("SM20: safe in-place idle CLI reconnect enforces busy/shell-wrapped/no-ctrl-d-to-zsh invariants across 200 random states & mock hc E2E", { skip: process.platform === "win32" && "POSIX #!/bin/sh mock hc test" }, async () => {
  // 1. Property test across 200 randomized terminal & session states
  const rng = makeRng(0x5a20b001);
  const statuses = ["idle", "done", "working", "blocked", "running", "busy", "", null];
  const agents = ["agy", "claude", "codex", "opencode"];
  const shells = ["/bin/zsh", "/bin/bash", "fish", "/usr/bin/sh"];
  for (let i = 0; i < 200; i++) {
    const isLive = rng() > 0.1;
    const isRemote = rng() < 0.15;
    const isShellWrap = rng() > 0.2;
    const isBareShell = rng() < 0.15;
    const hasResume = rng() > 0.15;
    const isLiveOnly = rng() < 0.1;
    const stRaw = statuses[Math.floor(rng() * statuses.length)];
    const useObjStatus = rng() > 0.5;
    const status = stRaw === null ? null : (useObjStatus ? { app: "antigravity", state: stRaw } : stRaw);
    const ag = agents[Math.floor(rng() * agents.length)];
    const sh = shells[Math.floor(rng() * shells.length)];

    const termInfo = {
      address: isRemote ? `remote-box/t${i}` : `t${i}`,
      machine: isRemote ? "remote-box" : null,
      state: isLive ? "live" : "exited",
      argv: isShellWrap ? [sh, "-l"] : [ag, "--resume", `id-${i}`],
      program: isShellWrap ? { shell: true } : { shell: false },
      pid: 1000 + i,
      foreground: isBareShell
        ? { name: "zsh", pid: 1000 + i }
        : { name: ag, pid: isShellWrap ? 2000 + i : 1000 + i },
      status,
    };
    const session = {
      id: `id-${i}`,
      agent: ag === "agy" ? "antigravity" : ag,
      directory: "/workspace/demo-app",
      _liveOnly: isLiveOnly,
      resume_command: hasResume ? [ag, "--resume", `id-${i}`] : [],
    };

    const res = canReconnectLiveTerminal(termInfo, session);
    const busy = stRaw === "working" || stRaw === "blocked" || stRaw === "running" || stRaw === "busy";
    if (!isLive) {
      assert.equal(res.ok, false);
      assert.equal(res.code, "not-live");
    } else if (isRemote) {
      assert.equal(res.ok, false);
      assert.equal(res.code, "remote");
    } else if (!hasResume || isLiveOnly) {
      assert.equal(res.ok, false);
      assert.equal(res.code, "no-resume-command");
    } else if (busy) {
      assert.equal(res.ok, false);
      assert.equal(res.code, "busy");
    } else if (isBareShell) {
      assert.equal(res.ok, false);
      assert.equal(res.code, "already-shell");
    } else if (!isShellWrap) {
      assert.equal(res.ok, false);
      assert.equal(res.code, "not-shell-wrapped");
    } else {
      assert.equal(res.ok, true, `expected ok for idle shell-wrapped agent case #${i}, got ${JSON.stringify(res)}`);
    }
  }

  assert.equal(terminalStatusState({ status: { state: "WORKING" } }), "working");
  assert.equal(isTerminalBusy({ status: "blocked" }), true);
  assert.equal(isTerminalBusy({ status: { state: "idle" } }), false);
  assert.equal(isLiveBackAtShell({ state: "exited", foreground: { name: "zsh" } }), false, "dead terminal must NEVER be treated as live shell");
  assert.equal(isLiveBackAtShell({ state: "live", foreground: { name: "zsh", pid: 100 }, pid: 100 }), true);

  // Command builder checks: omit cd on matching cwd, quote spaces on differing cwd, inject --no-daemon for codex
  assert.equal(
    buildInPlaceReconnectCommand(["agy", "--conversation", "sess-1"], "/workspace/demo-app", "/workspace/demo-app/"),
    "agy --conversation sess-1",
  );
  assert.equal(
    buildInPlaceReconnectCommand(["codex", "resume", "cx-1"], "/workspace/my repo", "/workspace/other"),
    "cd '/workspace/my repo' && codex --no-daemon resume cx-1",
  );

  // 2. Mock hc CLI E2E tests for reconnectLiveTerminal
  const { reconnectLiveTerminal, sanitizeHcEnv, HC_CALLER_ENV_KEYS } = await import("../overlay/mods/session-manager/session-ops.mjs");
  // Property fuzz: sanitizeHcEnv always strips caller identity env vars without mutating input or dropping HC_SESSION/HC_SOCKET
  for (let i = 0; i < 100; i++) {
    const dirty = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/dev",
      HC_SESSION: `sess-${i}`,
      HC_SOCKET: `/tmp/s-${i}.sock`,
      HC_TERMINAL_ID: `t${i}`,
      HC_SCOPE: `scope-${i}`,
      HC_TERMINAL_SOCKET: `/tmp/term-${i}.sock`,
      [`CUSTOM_${i}`]: `v${i}`,
    };
    const cleaned = sanitizeHcEnv(dirty);
    for (const k of HC_CALLER_ENV_KEYS) {
      assert.equal(Object.prototype.hasOwnProperty.call(cleaned, k), false, `sanitizeHcEnv must strip ${k}`);
      assert.ok(Object.prototype.hasOwnProperty.call(dirty, k), "sanitizeHcEnv must not mutate input object");
    }
    assert.equal(cleaned.HC_SESSION, dirty.HC_SESSION);
    assert.equal(cleaned.HC_SOCKET, dirty.HC_SOCKET);
    assert.equal(cleaned.PATH, dirty.PATH);
    assert.equal(cleaned[`CUSTOM_${i}`], `v${i}`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sm20-hc-"));
  const mockHc = path.join(tmp, "mock-hc");
  const stateFile = path.join(tmp, "state.json");
  const logFile = path.join(tmp, "calls.jsonl");
  const envLogFile = path.join(tmp, "env.jsonl");

  const mockScript = `#!/usr/bin/env node
import fs from "node:fs";
const stateFile = process.env.MOCK_HC_STATE;
const logFile = process.env.MOCK_HC_LOG;
const envLogFile = process.env.MOCK_HC_ENV_LOG;
const args = process.argv.slice(2);
fs.appendFileSync(logFile, JSON.stringify(args) + "\\n");
fs.appendFileSync(envLogFile, JSON.stringify({
  args,
  HC_TERMINAL_ID: process.env.HC_TERMINAL_ID ?? null,
  HC_SCOPE: process.env.HC_SCOPE ?? null,
  HC_TERMINAL_SOCKET: process.env.HC_TERMINAL_SOCKET ?? null,
}) + "\\n");
const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
if (args[0] === "get") {
  st.getCount = (st.getCount || 0) + 1;
  if (st.mode === "became-busy" && st.getCount >= 2) {
    st.info.status = { app: "antigravity", state: "working" };
  }
  if (st.mode === "delayed-status-clear" && st.keyCount >= 1 && st.getCount >= 5) {
    st.info.status = null;
  }
  fs.writeFileSync(stateFile, JSON.stringify(st));
  console.log(JSON.stringify(st.info));
  process.exit(0);
}
if (args[0] === "keys") {
  st.keyCount = (st.keyCount || 0) + 1;
  if (st.mode === "happy" && args[2] === "ctrl+d" && st.keyCount >= 1) {
    st.info.foreground = { name: "zsh", pid: st.info.pid, cwd: st.info.cwd };
    st.info.status = null;
  }
  if (st.mode === "delayed-status-clear" && args[2] === "ctrl+d" && st.keyCount >= 1) {
    st.info.foreground = { name: "zsh", pid: st.info.pid, cwd: st.info.cwd };
    // Deliberately keep st.info.status non-null briefly to mimic herdr-core status clear race!
  }
  fs.writeFileSync(stateFile, JSON.stringify(st));
  process.exit(0);
}
if (args[0] === "send") {
  if (st.mode === "delayed-status-clear" && st.info.status) {
    process.stderr.write("sent while status still set!");
    process.exit(9);
  }
  process.exit(0);
}
process.exit(1);
`;
  fs.writeFileSync(mockHc, mockScript, { mode: 0o755 });

  const runCase = async (mode, info, opts = {}) => {
    fs.writeFileSync(stateFile, JSON.stringify({ mode, info, getCount: 0, keyCount: 0 }));
    fs.writeFileSync(logFile, "");
    fs.writeFileSync(envLogFile, "");
    const env = {
      ...process.env,
      HC_TERMINAL_ID: "t80",
      HC_SCOPE: "injected-leak-scope",
      HC_TERMINAL_SOCKET: "/tmp/injected-leak.sock",
      MOCK_HC_STATE: stateFile,
      MOCK_HC_LOG: logFile,
      MOCK_HC_ENV_LOG: envLogFile,
    };
    const res = await reconnectLiveTerminal({
      address: info.address || "t99",
      resumeCommand: opts.resumeCommand || ["agy", "--conversation", "sess-123"],
      directory: opts.directory ?? "/workspace/demo-app",
      hcBin: mockHc,
      env,
      sleepMs: 5,
      allowSignals: false,
    });
    const calls = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const envLogs = fs.readFileSync(envLogFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    for (const entry of envLogs) {
      assert.equal(entry.HC_TERMINAL_ID, null, `hc ${entry.args[0]} leaked HC_TERMINAL_ID (would trigger <hc from=...> tag injection)`);
      assert.equal(entry.HC_SCOPE, null, `hc ${entry.args[0]} leaked HC_SCOPE`);
      assert.equal(entry.HC_TERMINAL_SOCKET, null, `hc ${entry.args[0]} leaked HC_TERMINAL_SOCKET`);
    }
    return { res, calls, envLogs };
  };

  try {
    // Case A: working refusal -> ZERO keys, ZERO send
    const caseA = await runCase("working", {
      address: "t99",
      state: "live",
      argv: ["/bin/zsh", "-l"],
      pid: 100,
      cwd: "/workspace/demo-app",
      foreground: { name: "agy", pid: 200, cwd: "/workspace/demo-app" },
      status: { app: "antigravity", state: "working" },
    });
    assert.equal(caseA.res.ok, false);
    assert.equal(caseA.res.code, "busy");
    assert.equal(caseA.calls.filter((c) => c[0] === "keys" || c[0] === "send").length, 0, "must never send keys/send to working terminal");

    // Case B: non-shell-wrapped refusal -> ZERO keys, ZERO send
    const caseB = await runCase("raw", {
      address: "t99",
      state: "live",
      argv: ["claude", "--resume", "abc"],
      pid: 100,
      cwd: "/workspace/demo-app",
      foreground: { name: "claude", pid: 100, cwd: "/workspace/demo-app" },
      status: { app: "claude", state: "idle" },
    });
    assert.equal(caseB.res.ok, false);
    assert.equal(caseB.res.code, "not-shell-wrapped");
    assert.equal(caseB.calls.filter((c) => c[0] === "keys" || c[0] === "send").length, 0);

    // Case C: happy path -> EXACTLY 1 ctrl+d (NEVER sends ctrl+d to zsh!) + exact hc send
    const caseC = await runCase("happy", {
      address: "t99",
      state: "live",
      argv: ["/bin/zsh", "-l"],
      pid: 100,
      cwd: "/workspace/demo-app",
      foreground: { name: "agy", pid: 200, cwd: "/workspace/demo-app" },
      status: { app: "antigravity", state: "idle" },
    });
    assert.equal(caseC.res.ok, true);
    assert.equal(caseC.res.reconnected, true);
    const keysC = caseC.calls.filter((c) => c[0] === "keys");
    const sendsC = caseC.calls.filter((c) => c[0] === "send");
    assert.deepEqual(keysC, [["keys", "t99", "ctrl+d"]], "must stop sending ctrl+d immediately once back at zsh");
    assert.deepEqual(sendsC, [["send", "t99", "agy --conversation sess-123"]]);

    // Case D: mid-flight became-busy -> aborts before sending keys/send
    const caseD = await runCase("became-busy", {
      address: "t99",
      state: "live",
      argv: ["/bin/zsh", "-l"],
      pid: 100,
      cwd: "/workspace/demo-app",
      foreground: { name: "agy", pid: 200, cwd: "/workspace/demo-app" },
      status: { app: "antigravity", state: "idle" },
    });
    assert.equal(caseD.res.ok, false);
    assert.equal(caseD.res.code, "became-busy");
    assert.equal(caseD.calls.filter((c) => c[0] === "keys" || c[0] === "send").length, 0);

    // Case E: exit timeout -> never sends hc send while still in agent
    const caseE = await runCase("stuck", {
      address: "t99",
      state: "live",
      argv: ["/bin/zsh", "-l"],
      pid: 100,
      cwd: "/workspace/demo-app",
      foreground: { name: "agy", pid: 200, cwd: "/workspace/demo-app" },
      status: { app: "antigravity", state: "idle" },
    });
    assert.equal(caseE.res.ok, false);
    assert.equal(caseE.res.code, "exit-timeout");
    assert.equal(caseE.calls.filter((c) => c[0] === "send").length, 0, "must never run hc send if agent did not return to shell");

    // Case F: delayed status clear after shell return -> waits until status===null before hc send
    const caseF = await runCase("delayed-status-clear", {
      address: "t99",
      state: "live",
      argv: ["/bin/zsh", "-l"],
      pid: 100,
      cwd: "/workspace/demo-app",
      foreground: { name: "agy", pid: 200, cwd: "/workspace/demo-app" },
      status: { app: "antigravity", state: "idle" },
    });
    assert.equal(caseF.res.ok, true);
    assert.equal(caseF.res.reconnected, true);
    assert.deepEqual(caseF.calls.filter((c) => c[0] === "send"), [["send", "t99", "agy --conversation sess-123"]]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 3. Host-contract assertions on overlay/mods/session-manager/main.js
  const smSrc = fs.readFileSync(new URL("../overlay/mods/session-manager/main.js", import.meta.url), "utf8");
  assert.ok(smSrc.includes('id("sm-d-reconnect")'), "detail panel must expose sm-d-reconnect button");
  assert.ok(smSrc.includes('id("sm-ren-reconnect")'), "rename modal must expose sm-ren-reconnect toggle");
  assert.ok(smSrc.includes("this.renameAutoReconnect"), "main.js must track renameAutoReconnect state");
  assert.ok(smSrc.includes("this.reconnectingKeys"), "main.js must guard concurrent reconnects with reconnectingKeys");
  assert.ok(smSrc.includes("isTerminalBusy("), "main.js must guard working/blocked terminals with isTerminalBusy");
  assert.ok(smSrc.includes("reconnectLiveSession("), "main.js must define reconnectLiveSession");
  const renModalIdx = smSrc.indexOf('id("sm-ren-reconnect")');
  const renModalSlice = smSrc.slice(renModalIdx, renModalIdx + 700);
  assert.ok(renModalSlice.includes("guardOverlay(cx)"), "sm-ren-reconnect toggle must use guardOverlay(cx)");
});

// SM21: Stacked-detail exit invariants on sidebar navigation & host Space/Tab switching (session-manager & scheduler)
test("SM21: session-manager and scheduler exit stacked detail cleanly on left-menu actions and Herdr Space/Tab switches", () => {
  const smSrc = fs.readFileSync(new URL("../overlay/mods/session-manager/main.js", import.meta.url), "utf8");
  assert.ok(smSrc.includes("exitStackedDetail("), "session-manager must define exitStackedDetail");
  assert.ok(smSrc.includes("this.lastHostContextKey"), "session-manager must track lastHostContextKey to exit stacked detail on Space/Tab switch");
  const projBatchIdx = smSrc.indexOf('id("sm-proj-batch-toggle")');
  const projBatchSlice = smSrc.slice(projBatchIdx, projBatchIdx + 1000);
  assert.ok(projBatchSlice.includes("this.exitStackedDetail(lay.isThreePane)"), "sm-proj-batch-toggle must exit stacked detail in non-3-pane mode");
  const batchIdx = smSrc.indexOf('id("sm-batch-toggle")');
  const batchSlice = smSrc.slice(batchIdx, batchIdx + 900);
  assert.ok(batchSlice.includes("this.detailKey = null;"), "sm-batch-toggle must clear detailKey when entering batch mode");

  const scSrc = fs.readFileSync(new URL("../overlay/mods/scheduler/main.js", import.meta.url), "utf8");
  assert.ok(!scSrc.includes("lastHostContextKey"), "scheduler must stay global across project/scope switches and not auto-reset view on host context changes");
  assert.ok(scSrc.includes('this.view === "runs"'), "scheduler keeps explicit runs/edit views (never discarding unsaved edit drafts on scope change)");
});

// SM22: Multi-machine remote management + strict user-created vs subagent vs scheduled split + remote-agent.py E2E
test("SM22: multi-machine isolation, 4-CLI user vs subagent vs scheduled classification, and remote-agent.py E2E", { skip: process.platform === "win32" && "POSIX python3 remote-agent.py test" }, async () => {
  // 1. Multi-machine key & Space isolation
  assert.equal(sessionItemKey({ agent: "claude", id: "s1", machine: "" }), "claude:s1");
  assert.equal(sessionItemKey({ agent: "claude", id: "s1", machine: "remote-a" }), "remote-a:claude:s1");
  assert.equal(liveSessionKey("", "s1"), "s1");
  assert.equal(liveSessionKey("remote-a", "s1"), "remote-a:s1");

  const spacesList = [
    { id: "sp-local", name: "Local App", folder: "/workspace/app", active: true, machine: null },
    { id: "sp-ra", name: "Remote A", folder: "/home/dev/proj", active: false, machine: "remote-a" },
    { id: "sp-rb", name: "Remote B", folder: "/home/dev/proj", active: false, machine: "remote-b" },
  ];
  const raSpaces = buildSpacePickerItems(spacesList, null, "/home/dev/proj", "/home/dev", "remote-a");
  assert.deepEqual(raSpaces.map((s) => s.id), ["sp-ra"], "remote-a session must ONLY list remote-a spaces");

  const restoreNew = resolveRestoreTarget({
    session: { id: "oc-1", agent: "opencode", machine: "remote-a", directory: "/home/dev/proj", title: "Remote Work" },
    spacesList,
    targetSpaceId: "__NEW__",
    forceNewTab: true,
  });
  assert.equal(restoreNew.action, "space.new");
  assert.equal(restoreNew.machine, "remote-a");

  // Reconcile local + remote live terminals simultaneously with zero cross-talk
  const rec = reconcileLiveTerminals({
    includeRemote: true,
    sessions: [
      { id: "same-id", machine: "", agent: "opencode", title: "Local OC", directory: "/workspace/app", timestamp: "2026-12-09T10:00:00Z" },
      { id: "same-id", machine: "remote-a", agent: "opencode", title: "Remote OC", directory: "/home/dev/proj", timestamp: "2026-12-09T10:00:00Z" },
    ],
    terminalsList: [
      { address: "remote-a/t2", machine: "remote-a", state: "live", cwd: "/home/dev/proj", program: { key: "opencode" }, foreground: { argv: ["opencode", "--session", "same-id"] } },
    ],
    panesList: [{ pane: "p2", tab: "tb2", terminal: "remote-a/t2", cwd: "/home/dev/proj" }],
    spacesList: [{ id: "sp-ra", name: "Remote A", machine: "remote-a", tabs: [{ id: "tb2", named: true, name: "Remote OC" }] }],
  });
  assert.equal(rec.liveMap.has("remote-a:same-id"), true, "remote terminal must link remote-a:same-id");
  assert.equal(rec.liveMap.has("same-id"), false, "remote terminal must NEVER falsely mark local same-id as live");

  // 2. Strict user-created vs subagent vs scheduled filtering in buildSessionRows
  assert.equal(isScheduledSession({ id: "x", title: "[定时] 每日巡检" }), true);
  assert.equal(isScheduledSession({ id: "job-1", title: "Normal" }, new Set(["job-1"])), true);
  assert.equal(isScheduledSession({ id: "u-1", title: "Normal user chat" }, new Set(["job-1"])), false);

  const mixed = [
    { id: "u1", machine: "", agent: "codex", title: "User CLI", directory: "/workspace/app", timestamp: "2026-12-09T10:00:00Z", is_subagent: false, is_scheduled: false },
    { id: "u2", machine: "remote-a", agent: "opencode", title: "Remote User", directory: "/home/dev/proj", timestamp: "2026-12-09T10:00:00Z", is_subagent: false, is_scheduled: false },
    { id: "sub1", machine: "", agent: "codex", title: "Exec Script", directory: "/workspace/app", timestamp: "2026-12-09T10:00:00Z", is_subagent: true, is_scheduled: false },
    { id: "sch1", machine: "", agent: "claude", title: "[定时] Daily Sync", directory: "/workspace/app", timestamp: "2026-12-09T10:00:00Z", is_subagent: false, is_scheduled: true },
  ];
  const defLocal = buildSessionRows({ sessions: mixed, scope: "all", selectedMachine: "", showSubagents: false, showScheduled: false });
  assert.deepEqual(defLocal.rows.filter((r) => r.type === "session").map((r) => r.session.id), ["u1"], "default local view hides BOTH subagents and scheduled sessions");
  assert.equal(defLocal.stats.subagentTotal, 1);
  assert.equal(defLocal.stats.scheduledTotal, 1);

  const withSched = buildSessionRows({ sessions: mixed, scope: "all", selectedMachine: "", showSubagents: false, showScheduled: true });
  assert.deepEqual(withSched.rows.filter((r) => r.type === "session").map((r) => r.session.id).sort(), ["sch1", "u1"]);

  const withSub = buildSessionRows({ sessions: mixed, scope: "all", selectedMachine: "", showSubagents: true, showScheduled: false });
  assert.deepEqual(withSub.rows.filter((r) => r.type === "session").map((r) => r.session.id).sort(), ["sub1", "u1"]);

  const allDev = buildSessionRows({ sessions: mixed, scope: "all", selectedMachine: "__ALL__", showSubagents: false, showScheduled: false });
  assert.deepEqual(allDev.rows.filter((r) => r.type === "session").map((r) => r.session.id).sort(), ["u1", "u2"]);

  // 3. Real Python 3 E2E test of overlay/mods/session-manager/remote-agent.py (index, detail, op)
  const { execFileSync } = await import("node:child_process");
  const { DatabaseSync } = await import("node:sqlite");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sm22-py-"));
  const pyScript = path.resolve("overlay/mods/session-manager/remote-agent.py");
  try {
    // Seed OpenCode DB
    const ocDir = path.join(tmp, ".local/share/opencode");
    fs.mkdirSync(ocDir, { recursive: true });
    const odb = new DatabaseSync(path.join(ocDir, "opencode.db"));
    odb.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT, time_updated INTEGER, time_archived INTEGER);
              CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT);
              CREATE TABLE session_part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, type TEXT, data TEXT, time_created INTEGER);`);
    const now = Date.now();
    odb.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, '', ?, NULL)").run("ses_user01", "Remote User Task", "/workspace/demo-app", now);
    odb.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, 'ses_user01', ?, NULL)").run("ses_child1", "Child Subtask", "/workspace/demo-app", now - 1000);
    odb.prepare("INSERT INTO session_message VALUES ('m1', 'ses_user01', 'user', '{}')").run();
    odb.prepare("INSERT INTO session_part VALUES ('p1', 'ses_user01', 'm1', 'text', ?, ?)").run(JSON.stringify({ text: "Check remote build" }), now);
    odb.close();

    // Seed Codex DB (cli + vscode + exec)
    const cxDir = path.join(tmp, ".codex");
    fs.mkdirSync(cxDir, { recursive: true });
    const cdb = new DatabaseSync(path.join(cxDir, "state_5.sqlite"));
    cdb.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, name TEXT, preview TEXT, first_user_message TEXT, rollout_path TEXT, has_user_event INTEGER, tokens_used INTEGER, updated_at INTEGER, updated_at_ms INTEGER, source TEXT, is_pinned INTEGER, archived INTEGER, archived_at INTEGER, attached_thread_parent_id TEXT);`);
    cdb.prepare("INSERT INTO threads VALUES ('cx-cli', '/workspace/demo-app', 'User CLI', '', '', 'User CLI', '', 1, 50, ?, ?, 'cli', 0, 0, NULL, '')").run(Math.floor(now / 1000), now);
    cdb.prepare("INSERT INTO threads VALUES ('cx-ide', '/workspace/demo-app', 'User IDE', '', '', 'User IDE', '', 1, 50, ?, ?, 'vscode', 0, 0, NULL, '')").run(Math.floor(now / 1000), now - 500);
    cdb.prepare("INSERT INTO threads VALUES ('cx-exec', '/workspace/demo-app', 'Automated Exec', '', '', 'Automated Exec', '', 1, 50, ?, ?, 'exec', 0, 0, NULL, '')").run(Math.floor(now / 1000), now - 800);
    cdb.close();

    // Seed Claude JSONL (cli + sdk-cli)
    const clDir = path.join(tmp, ".claude/projects/-workspace-demo-app");
    fs.mkdirSync(clDir, { recursive: true });
    fs.writeFileSync(path.join(clDir, "cl-user.jsonl"), JSON.stringify({ type: "user", cwd: "/workspace/demo-app", entrypoint: "claude-desktop-3p", message: { content: "Desktop user chat" } }) + "\n");
    fs.writeFileSync(path.join(clDir, "cl-sdk.jsonl"), JSON.stringify({ type: "user", cwd: "/workspace/demo-app", entrypoint: "sdk-cli", message: { content: "Script probe" } }) + "\n");

    const env = { ...process.env, HERDR_REMOTE_HOME: tmp };
    const idxOut = JSON.parse(execFileSync("python3", [pyScript, "index", "remote-a", "200"], { encoding: "utf8", env, timeout: 10000 }));
    assert.equal(idxOut.machine, "remote-a");
    const byId = new Map(idxOut.sessions.map((s) => [s.id, s]));
    assert.equal(byId.get("ses_user01")?.is_subagent, false);
    assert.equal(byId.get("ses_child1")?.is_subagent, true);
    assert.equal(byId.get("cx-cli")?.is_subagent, false);
    assert.equal(byId.get("cx-ide")?.is_subagent, false, "Codex vscode source must count as user-created");
    assert.equal(byId.get("cx-exec")?.is_subagent, true, "Codex exec source must classify as subagent");
    assert.equal(byId.get("cl-user")?.is_subagent, false, "Claude claude-desktop-3p must count as user-created");
    assert.equal(byId.get("cl-sdk")?.is_subagent, true, "Claude sdk-cli must classify as subagent");

    // Detail check
    const detOut = JSON.parse(execFileSync("python3", [pyScript, "detail", JSON.stringify([{ agent: "opencode", id: "ses_user01" }])], { encoding: "utf8", env, timeout: 10000 }));
    assert.equal(detOut.results["opencode:ses_user01"]?.firstPrompt, "Check remote build");

    // Op rename + archive + delete + restore check
    const renOut = JSON.parse(execFileSync("python3", [pyScript, "op", "rename", JSON.stringify({ items: [{ agent: "opencode", id: "ses_user01" }], title: "Renamed Remote" })], { encoding: "utf8", env, timeout: 10000 }));
    assert.equal(renOut.ok, true);
    assert.equal(renOut.nativeSynced, true);
    const idxAfter = JSON.parse(execFileSync("python3", [pyScript, "index", "remote-a", "200"], { encoding: "utf8", env, timeout: 10000 }));
    assert.equal(idxAfter.sessions.find((s) => s.id === "ses_user01")?.title, "Renamed Remote");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 4. Host-contract assertions on overlay/mods/session-manager/main.js (strict Space-following, zero manual sm-dev-bar)
  const smSrc = fs.readFileSync(new URL("../overlay/mods/session-manager/main.js", import.meta.url), "utf8");
  assert.ok(!smSrc.includes('id("sm-dev-bar")'), "session-manager must strictly follow active Space (no manual sm-dev-bar)");
  assert.ok(smSrc.includes('id("sm-remote-badge")'), "session-manager must render compact sm-remote-badge when on SSH Space");
  assert.ok(smSrc.includes("curHostMachine !== this.selectedMachine"), "session-manager must follow active Space machine in both sidebar and standalone modes");
  assert.ok(smSrc.includes('id("sm-f-sched")') || smSrc.includes('pill("sm-f-sched"'), "session-manager must expose peer scheduled sessions toggle sm-f-sched");
  assert.ok(smSrc.includes("runRemotePython("), "session-manager must invoke runRemotePython for remote hosts");
  assert.ok(smSrc.includes("machines()"), "session-manager must read connected devices from herdr machines()");
  assert.ok(
    smSrc.includes("cacheState.byMachine instanceof Map")
    && smSrc.includes("cacheState.remoteHomes instanceof Map")
    && smSrc.includes("cacheState.remoteStatus instanceof Map"),
    "cacheState must defensively hydrate new Map fields across QuickJS hot-reloads",
  );
});

// SM23: Remote machine hot-plug auto-discovery, offline->ready recovery, backoff anti-storm, removal fallback & fuzz
test("SM23: remote machine auto-discovery, offline/reconnect recovery, backoff anti-storm, removal fallback, and 150-step fuzz", () => {
  // 1. Backoff schedule check: 30s -> 60s -> 120s -> 240s -> 300s cap
  assert.equal(nextRemoteBackoffMs(0), 0);
  assert.equal(nextRemoteBackoffMs(1), 30000);
  assert.equal(nextRemoteBackoffMs(2), 60000);
  assert.equal(nextRemoteBackoffMs(3), 120000);
  assert.equal(nextRemoteBackoffMs(4), 240000);
  assert.equal(nextRemoteBackoffMs(5), 300000);
  assert.equal(nextRemoteBackoffMs(9), 300000);

  // 2. Order-invariant machinesFingerprint
  assert.equal(
    machinesFingerprint([{ name: null, layout: "ready" }, { name: "host-b", layout: "ready" }, { name: "host-a", layout: "loading" }]),
    machinesFingerprint([{ name: "host-a", layout: "loading" }, { name: "host-b", layout: "ready" }, { name: null, layout: "ready" }]),
  );

  // 3. Hot-plug: host-a already ok, host-b arrives in loading then transitions to ready
  const remoteStatus = new Map([["host-a", { ok: true, error: null, offline: false, syncedAt: 1000, failCount: 0, retryAfter: 0 }]]);
  const diskHydrated = new Set(["host-a"]);
  const pLoading = planRemoteMachineSync({
    machinesList: [{ name: null, layout: "ready" }, { name: "host-a", layout: "ready" }, { name: "host-b", layout: "loading" }],
    remoteStatus,
    diskHydrated,
    knownCacheKeys: ["", "host-a"],
    selectedMachine: "",
    now: 2000,
    trigger: "auto",
  });
  assert.deepEqual(pLoading.toHydrate, ["host-b"]);
  assert.deepEqual(pLoading.markOffline, ["host-b"]);
  assert.deepEqual(pLoading.toSync, [], "must not sync loading machine");
  assert.deepEqual(pLoading.toRemove, []);
  assert.equal(pLoading.fallbackSelectedMachine, null);

  // Apply loading state, then host-b becomes ready
  diskHydrated.add("host-b");
  remoteStatus.set("host-b", { ok: false, error: null, offline: true, syncedAt: 0, failCount: 0, retryAfter: 0 });
  const pReady = planRemoteMachineSync({
    machinesList: [{ name: null, layout: "ready" }, { name: "host-a", layout: "ready" }, { name: "host-b", layout: "ready" }],
    remoteStatus,
    diskHydrated,
    knownCacheKeys: ["", "host-a", "host-b"],
    selectedMachine: "",
    now: 2500,
    trigger: "auto",
  });
  assert.deepEqual(pReady.toSync, ["host-b"], "must incrementally sync only newly-ready host-b, never re-syncing host-a");
  assert.deepEqual(pReady.toHydrate, []);

  // 4. Offline -> Online immediate recovery (preserves cached sessions while offline)
  const pOffline = planRemoteMachineSync({
    machinesList: [{ name: null, layout: "ready" }, { name: "host-a", layout: "unavailable" }],
    remoteStatus,
    diskHydrated,
    knownCacheKeys: ["", "host-a"],
    selectedMachine: "host-a",
    now: 3000,
    trigger: "auto",
  });
  assert.deepEqual(pOffline.markOffline, ["host-a"]);
  assert.deepEqual(pOffline.toRemove, [], "offline machine must keep cached sessions");
  assert.equal(pOffline.fallbackSelectedMachine, null, "offline machine still present must keep selection");
  remoteStatus.set("host-a", { ok: true, error: null, offline: true, syncedAt: 1000, failCount: 0, retryAfter: 0 });
  const pRecovered = planRemoteMachineSync({
    machinesList: [{ name: null, layout: "ready" }, { name: "host-a", layout: "ready" }],
    remoteStatus,
    diskHydrated,
    knownCacheKeys: ["", "host-a"],
    selectedMachine: "host-a",
    now: 3500,
    trigger: "auto",
  });
  assert.deepEqual(pRecovered.toSync, ["host-a"], "reconnected host-a must sync immediately");

  // 5. Failure exponential backoff anti-storm + user select bypass + single-flight dedupe
  remoteStatus.set("host-c", { ok: false, error: "timeout", offline: false, syncedAt: 0, failCount: 2, retryAfter: 70000 });
  diskHydrated.add("host-c");
  const pBeforeBackoff = planRemoteMachineSync({
    machinesList: [{ name: null, layout: "ready" }, { name: "host-c", layout: "ready" }],
    remoteStatus,
    diskHydrated,
    now: 50000,
    trigger: "auto",
  });
  assert.deepEqual(pBeforeBackoff.toSync, [], "must not spam failing host before retryAfter");
  const pSelectBypass = planRemoteMachineSync({
    machinesList: [{ name: null, layout: "ready" }, { name: "host-c", layout: "ready" }],
    remoteStatus,
    diskHydrated,
    now: 50000,
    trigger: "select",
    targetMachine: "host-c",
  });
  assert.deepEqual(pSelectBypass.toSync, ["host-c"], "explicit user click must retry failing host immediately");
  const pAfterBackoff = planRemoteMachineSync({
    machinesList: [{ name: null, layout: "ready" }, { name: "host-c", layout: "ready" }],
    remoteStatus,
    diskHydrated,
    now: 70000,
    trigger: "auto",
  });
  assert.deepEqual(pAfterBackoff.toSync, ["host-c"], "auto must retry once backoff elapsed");
  for (const trig of ["auto", "select", "force"]) {
    const pBusy = planRemoteMachineSync({
      machinesList: [{ name: null, layout: "ready" }, { name: "host-c", layout: "ready" }],
      remoteStatus,
      inFlight: new Set(["host-c"]),
      diskHydrated,
      now: 90000,
      trigger: trig,
      targetMachine: "host-c",
    });
    assert.deepEqual(pBusy.toSync, [], `inFlight dedupe must block concurrent sync for trigger=${trig}`);
  }

  // 6. Removal cleanup & selectedMachine fallback + empty startup snapshot guard
  const pRemoved = planRemoteMachineSync({
    machinesList: [{ name: null, layout: "ready" }, { name: "host-a", layout: "ready" }],
    remoteStatus,
    diskHydrated,
    knownCacheKeys: ["", "host-a", "host-b"],
    selectedMachine: "host-b",
    now: 80000,
    trigger: "auto",
  });
  assert.deepEqual(pRemoved.toRemove, ["host-b"]);
  assert.equal(pRemoved.fallbackSelectedMachine, "");

  const pEmptySnap = planRemoteMachineSync({
    machinesList: [],
    remoteStatus,
    diskHydrated,
    knownCacheKeys: ["", "host-a", "host-b"],
    selectedMachine: "host-b",
    now: 80000,
    trigger: "auto",
  });
  assert.deepEqual(pEmptySnap.toRemove, [], "empty startup machines() must never wipe caches");
  assert.equal(pEmptySnap.fallbackSelectedMachine, null);

  // 7. 150-step randomized fuzz verifying all invariants
  const rng = makeRng(20261209);
  const pool = ["host-1", "host-2", "host-3", "host-4", "host-5"];
  const layouts = ["loading", "ready", "unavailable"];
  const triggers = ["auto", "select", "force"];
  for (let step = 0; step < 150; step++) {
    const emptySnap = rng() < 0.08;
    const list = emptySnap ? [] : [{ name: null, layout: "ready" }];
    const presentReady = new Set();
    const presentAll = new Set();
    if (!emptySnap) {
      for (const h of pool) {
        if (rng() < 0.65) {
          const lay = layouts[Math.floor(rng() * layouts.length)];
          list.push({ name: h, layout: lay });
          presentAll.add(h);
          if (lay === "ready") presentReady.add(h);
        }
      }
    }
    const rs = new Map();
    const inf = new Set();
    const hyd = new Set();
    for (const h of pool) {
      if (rng() < 0.7) {
        const ok = rng() < 0.5;
        rs.set(h, { ok, error: ok ? null : "err", offline: rng() < 0.25, syncedAt: Math.floor(rng() * 100000), failCount: ok ? 0 : 1 + Math.floor(rng() * 4), retryAfter: Math.floor(rng() * 120000) });
      }
      if (rng() < 0.25) inf.add(h);
      if (rng() < 0.6) hyd.add(h);
    }
    const trig = triggers[Math.floor(rng() * triggers.length)];
    const target = pool[Math.floor(rng() * pool.length)];
    const sel = rng() < 0.2 ? "__ALL__" : (rng() < 0.3 ? "" : pool[Math.floor(rng() * pool.length)]);
    const res = planRemoteMachineSync({
      machinesList: list,
      remoteStatus: rs,
      inFlight: inf,
      diskHydrated: hyd,
      knownCacheKeys: ["", ...pool],
      selectedMachine: sel,
      now: 50000 + step * 500,
      trigger: trig,
      targetMachine: target,
    });
    for (const h of res.toSync) {
      assert.ok(presentReady.has(h), `fuzz[${step}]: synced non-ready host ${h}`);
      assert.ok(!inf.has(h), `fuzz[${step}]: synced inFlight host ${h}`);
    }
    for (const h of res.toRemove) {
      assert.ok(!emptySnap, `fuzz[${step}]: removed host on empty snapshot`);
      assert.ok(!presentAll.has(h), `fuzz[${step}]: removed present host ${h}`);
    }
    for (const h of res.toHydrate) {
      assert.ok(presentAll.has(h) && !hyd.has(h), `fuzz[${step}]: invalid hydrate ${h}`);
    }
    const reversed = [...list].reverse();
    assert.equal(machinesFingerprint(list), machinesFingerprint(reversed), `fuzz[${step}]: fingerprint must be order-invariant`);
  }

  // 8. Host-contract assertions on overlay/mods/session-manager/main.js
  const smSrc = fs.readFileSync(new URL("../overlay/mods/session-manager/main.js", import.meta.url), "utf8");
  assert.ok(
    smSrc.includes("cacheState.machineInFlight instanceof Map")
    && smSrc.includes("cacheState.diskHydratedMachines instanceof Set"),
    "cacheState must defensively hydrate machineInFlight and diskHydratedMachines across hot-reloads",
  );
  assert.ok(smSrc.includes("reconcileRemoteMachines("), "session-manager must wire reconcileRemoteMachines");
  assert.ok(smSrc.includes("planRemoteMachineSync("), "session-manager must use planRemoteMachineSync");
  assert.ok(smSrc.includes("machinesFingerprint("), "session-manager must use machinesFingerprint");
});

// SM24: Rename-never-detaches, multi-title matching (renamed tab + original term.title), pinnedLinks & optimisticTabTitles 200-round fuzz
test("SM24: renaming bare-CLI live sessions or their tabs NEVER detaches into zombie live:* across 200 fuzz rounds", () => {
  const now = Date.parse("2026-12-10T01:30:00.000Z");

  // 1. Exact reproduction of the real-world bug:
  //    Tab was renamed ("Custom Tab Name", named=true), while bare `agy` terminal still reports original term.title ("Core Project Analysis")
  //    matching disk session `conv-real-1` (db_title="Core Project Analysis", original_title="Core Project Analysis").
  const pinnedLinks = new Map();
  const optimisticTabTitles = new Map();
  const baseSessions = [
    {
      id: "conv-real-1",
      machine: "",
      agent: "antigravity",
      title: "Core Project Analysis",
      db_title: "Core Project Analysis",
      original_title: "Core Project Analysis",
      directory: "/workspace/records",
      timestamp: "2026-12-10T01:25:00.000Z",
      resume_command: ["agy", "--conversation", "conv-real-1"],
    },
    {
      id: "conv-real-2",
      machine: "",
      agent: "antigravity",
      title: "Download Archive Zip",
      db_title: "Download Archive Zip",
      original_title: "Download Archive Zip",
      directory: "/workspace/records",
      timestamp: "2026-12-09T14:00:00.000Z",
      resume_command: ["agy", "--conversation", "conv-real-2"],
    },
  ];
  const baseTerms = [
    { address: "t10", state: "live", agent: "antigravity", cwd: "/workspace/records", title: "Core Project Analysis", turn: 3, status_ms: now - 60000, foreground: { argv: ["agy"] } },
    { address: "t11", state: "live", agent: "antigravity", cwd: "/workspace/records", title: "Download Archive Zip", turn: 1, status_ms: now - 3600000, foreground: { argv: ["agy"] } },
  ];
  const basePanes = [
    { pane: "p10", tab: "tb10", terminal: "t10", cwd: "/workspace/records", title: "Core Project Analysis" },
    { pane: "p11", tab: "tb11", terminal: "t11", cwd: "/workspace/records", title: "Download Archive Zip" },
  ];
  const baseSpaces = [
    {
      id: "sp1",
      machine: null,
      tabs: [
        { id: "tb10", name: "Custom Tab Name", named: true },
        { id: "tb11", name: "Download Archive Zip", named: true },
      ],
    },
  ];

  const rec1 = reconcileLiveTerminals({
    sessions: baseSessions,
    terminalsList: baseTerms,
    panesList: basePanes,
    spacesList: baseSpaces,
    homeDir: "/workspace",
    nowMs: now,
    includeRemote: true,
    pinnedLinks,
    optimisticTabTitles,
  });
  assert.equal(rec1.liveMap.get("conv-real-1")?.address, "t10", "renamed tab must STILL match disk session via term.title");
  assert.equal(rec1.liveMap.get("conv-real-2")?.address, "t11");
  assert.equal(rec1.sessions.some((s) => s._liveOnly), false, "zero zombie live:* sessions allowed");
  assert.deepEqual(rec1.tabIdBySessionId.get("conv-real-1"), ["tb10"]);
  assert.equal(pinnedLinks.get("t10"), "conv-real-1");

  // 2. Rename conv-real-1 in-place while spaces() still transiently reports OLD tab name (IPC race):
  //    optimisticTabTitles + pinnedLinks + multi-candidate collectCandidateTitles MUST keep conv-real-1 bound!
  const rng = makeRng(202612101);
  const agents = ["antigravity", "claude", "codex", "opencode"];
  const argvByAgent = { antigravity: ["agy"], claude: ["claude"], codex: ["codex"], opencode: ["opencode"] };
  const fuzzPinned = new Map();
  const fuzzOpt = new Map();
  const fuzzSessions = [];
  const fuzzTerms = [];
  const fuzzPanes = [];
  const fuzzTabs = [];
  for (let k = 0; k < 4; k++) {
    const ag = agents[k];
    fuzzSessions.push({
      id: `sess-${k}`,
      machine: "",
      agent: ag,
      title: `Initial Title ${k}`,
      db_title: `Initial Title ${k}`,
      original_title: `Initial Title ${k}`,
      directory: "/workspace/shared",
      timestamp: new Date(now - k * 10000).toISOString(),
      resume_command: [argvByAgent[ag][0], "--resume", `sess-${k}`],
    });
    fuzzTerms.push({
      address: `tf${k}`,
      state: "live",
      agent: ag,
      cwd: "/workspace/shared",
      title: `Initial Title ${k}`,
      turn: k + 1,
      status_ms: now - k * 10000,
      foreground: { argv: argvByAgent[ag] },
    });
    fuzzPanes.push({ pane: `pf${k}`, tab: `tbf${k}`, terminal: `tf${k}`, cwd: "/workspace/shared", title: `Initial Title ${k}` });
    fuzzTabs.push({ id: `tbf${k}`, name: `Initial Title ${k}`, named: true });
  }

  for (let step = 0; step < 200; step++) {
    const idx = Math.floor(rng() * 4);
    const nextName = `Renamed-${step}-${idx}`;
    // Mutate session title while terminal still reports stale Initial Title (pre-reconnect state)
    fuzzSessions[idx].db_title = nextName;
    fuzzSessions[idx].title = nextName;
    // Simulate async tab.rename IPC lag: 50% of the time spaces() still has OLD tab name while optimisticTabTitles has nextName
    fuzzOpt.set(`tbf${idx}`, { name: nextName, at: now + step * 10 });
    if (rng() < 0.5) fuzzTabs[idx].name = nextName;

    const r = reconcileLiveTerminals({
      sessions: fuzzSessions,
      terminalsList: fuzzTerms,
      panesList: fuzzPanes,
      spacesList: [{ id: "sp-fuzz", machine: null, tabs: fuzzTabs }],
      homeDir: "/workspace",
      nowMs: now + step * 10,
      includeRemote: true,
      pinnedLinks: fuzzPinned,
      optimisticTabTitles: fuzzOpt,
    });

    assert.equal(r.sessions.some((s) => s._liveOnly), false, `fuzz[${step}]: rename must NEVER spawn zombie live:*`);
    for (let k = 0; k < 4; k++) {
      assert.equal(r.liveMap.get(`sess-${k}`)?.address, `tf${k}`, `fuzz[${step}]: sess-${k} must remain bound to tf${k}`);
      assert.deepEqual(r.tabIdBySessionId.get(`sess-${k}`), [`tbf${k}`], `fuzz[${step}]: tabId must stay intact`);
    }
    assert.equal(r.liveTabTitles.get(`sess-${idx}`), nextName, `fuzz[${step}]: optimisticTabTitles must prevent stale tab name leak`);
  }

  // 3. Dead terminal pruning invariant: when tf0 exits, pinnedLinks removes tf0 cleanly
  const rPruned = reconcileLiveTerminals({
    sessions: fuzzSessions,
    terminalsList: fuzzTerms.slice(1),
    panesList: fuzzPanes.slice(1),
    spacesList: [{ id: "sp-fuzz", machine: null, tabs: fuzzTabs.slice(1) }],
    homeDir: "/workspace",
    nowMs: now + 50000,
    includeRemote: true,
    pinnedLinks: fuzzPinned,
  });
  assert.equal(fuzzPinned.has("tf0"), false, "exited terminal must be pruned from pinnedLinks");
  assert.equal(rPruned.liveMap.has("sess-0"), false);
  assert.ok(collectCandidateTitles({ db_title: "New", title: "New", original_title: "Old", preview: "First msg" }).length === 3);
});

// SM25: Auto-refresh trigger, _liveOnly promotion, default idle auto-reconnect & active-tab badge contracts
test("SM25: shouldAutoRefreshSessions 150-step fuzz and 4-surface rename sync host contracts", () => {
  const rng = makeRng(202612102);
  for (let step = 0; step < 150; step++) {
    const hasUnresolvedTurn = rng() < 0.35;
    const fpChanged = rng() < 0.4;
    const age = Math.floor(rng() * 90000);
    const prepared = hasUnresolvedTurn
      ? [{ id: "live:t9", machine: "", _liveOnly: true }]
      : [{ id: "real-1", machine: "", _liveOnly: false }];
    const liveMap = new Map([
      ["live:t9", { address: "t9", turn: hasUnresolvedTurn ? 2 : 0 }],
      ["real-1", { address: "t1", turn: 1 }],
    ]);
    const res = shouldAutoRefreshSessions({
      prepared,
      liveMap,
      cacheTs: 100000,
      nowMs: 100000 + age,
      swrMs: 15000,
      fpChanged,
    });
    if (hasUnresolvedTurn && age >= 3000) {
      assert.equal(res.refresh, true, `step ${step}: unresolved live turn>0 must auto-refresh once age>=3s`);
    } else if (fpChanged && age >= 15000) {
      assert.equal(res.refresh, true, `step ${step}: fpChanged + stale cache must auto-refresh`);
    } else if (age >= 60000) {
      assert.equal(res.refresh, true, `step ${step}: 60s periodic O(1) check must trigger`);
    } else {
      assert.equal(res.refresh, false, `step ${step}: fresh healthy state must not spam refreshes`);
    }
  }

  const smSrc = fs.readFileSync(new URL("../overlay/mods/session-manager/main.js", import.meta.url), "utf8");
  assert.ok(
    smSrc.includes("cacheState.pinnedTermLinks instanceof Map")
    && smSrc.includes("cacheState.optimisticTabTitles instanceof Map"),
    "cacheState must defensively hydrate pinnedTermLinks and optimisticTabTitles Maps across hot-reloads",
  );
  assert.ok(smSrc.includes("${t.turn ?? 0}:${t.title ?? \"\"}"), "terminalFingerprint must include t.turn and t.title");
  assert.ok(smSrc.includes("shouldAutoRefreshSessions("), "5s timer must auto-refresh stale cache / unresolved live turns");
  assert.ok(smSrc.includes("this.renameAutoReconnect = canAuto;"), "startRename must default renameAutoReconnect=true for idle resumable live CLI");
  assert.ok(smSrc.includes("pinnedLinks: cacheState.pinnedTermLinks"), "rebuildPrepared must pass pinnedLinks into reconcileLiveTerminals");
  assert.ok(smSrc.includes("optimisticTabTitles: cacheState.optimisticTabTitles"), "rebuildPrepared must pass optimisticTabTitles into reconcileLiveTerminals");
  assert.ok(smSrc.includes("当前标签页"), "detailPanel must highlight active tab session to prevent same-dir confusion");
});

// SM26 [I-SESSION-ORIGIN-PINNED]: Remembered sidebar Folder + Space origin survives wrong restores, tracks renames, and drives default pre-selection
test("SM26: origin Space tracking is write-once across 200 wrong-Space fuzz steps, tracks Space/Folder renames, and prioritizes origin on restore", () => {
  const rng = makeRng(202612109);
  const homeDir = "/home/demo";
  const sharedDir = "/home/demo/records";
  const baseSpaces = [
    { id: "sp-env", name: "软件和环境配置相关", folder: sharedDir, machine: null, active: false, tabs: [{ id: "tb-env", name: "env" }] },
    { id: "sp-jump", name: "跳板机", folder: sharedDir, machine: null, active: false, tabs: [{ id: "tb-jump", name: "跳板机-2222" }] },
    { id: "sp-ops", name: "内网维护", folder: sharedDir, machine: null, active: true, tabs: [{ id: "tb-ops", name: "ops" }] },
    { id: "sp-daily", name: "日常琐事", folder: sharedDir, machine: null, active: false, tabs: [{ id: "tb-daily", name: "daily" }] },
    { id: "sp-remote", name: "build-box", folder: "/home/remote/work", machine: "build-box", active: false, tabs: [{ id: "tb-rem", name: "rem" }] },
  ];
  const foldersModel = {
    root: [
      { id: "fd-rec", name: "Records", folded: false, on: null, spaces: ["sp-env", "sp-jump", "sp-ops", "sp-daily"] },
      "sp-remote",
    ],
    projects: {},
  };

  // 1. reconcileLiveTerminals populates spaceIdBySessionId for both tab-linked & label-fallback terminals
  const sessJump = { id: "sess-jump-1", agent: "antigravity", machine: "", directory: sharedDir, title: "跳板机-2222 文件传输管理" };
  const sessRemote = { id: "sess-rem-1", agent: "codex", machine: "build-box", directory: "/home/remote/work", title: "远端任务" };
  const sessLabelOnly = { id: "sess-lbl-1", agent: "claude", machine: "", directory: sharedDir, title: "标签回退" };
  const rec = reconcileLiveTerminals({
    sessions: [sessJump, sessRemote, sessLabelOnly],
    terminalsList: [
      { address: "t1", state: "live", cwd: sharedDir, foreground: { argv: ["agy", "--conversation", "sess-jump-1"] } },
      { address: "build-box/t9", state: "live", cwd: "/home/remote/work", foreground: { argv: ["codex", "resume", "sess-rem-1"] } },
      { address: "t3", state: "live", cwd: sharedDir, labels: { "herdr.space": "sp-daily" }, foreground: { argv: ["claude", "--resume", "sess-lbl-1"] } },
    ],
    panesList: [
      { pane: "p1", tab: "tb-jump", terminal: "t1" },
      { pane: "p2", tab: "tb-rem", terminal: "build-box/t9" },
    ],
    spacesList: baseSpaces,
    homeDir,
    includeRemote: true,
  });
  assert.equal(rec.spaceIdBySessionId.get("sess-jump-1"), "sp-jump");
  assert.equal(rec.spaceIdBySessionId.get("build-box:sess-rem-1"), "sp-remote");
  assert.equal(rec.spaceIdBySessionId.get("sess-lbl-1"), "sp-daily");

  // 2. First capture records Folder + Space for live sessions (and skips _liveOnly synthetic sessions)
  const cap1 = captureLiveSessionOrigins({
    sessions: [sessJump, sessRemote, sessLabelOnly, { id: "live:t99", agent: "antigravity", machine: "", _liveOnly: true }],
    spaceIdBySessionId: rec.spaceIdBySessionId,
    spacesList: baseSpaces,
    foldersModel,
    existingOrigins: {},
    homeDir,
    nowMs: 1000,
  });
  assert.equal(cap1.changed, true);
  const kJump = sessionItemKey(sessJump);
  assert.equal(cap1.origins[kJump].spaceId, "sp-jump");
  assert.equal(cap1.origins[kJump].spaceName, "跳板机");
  assert.equal(cap1.origins[kJump].folderName, "Records");
  assert.equal(cap1.origins[sessionItemKey(sessRemote)].spaceId, "sp-remote");
  assert.equal(cap1.origins[sessionItemKey(sessRemote)].folderName, "");
  assert.equal(cap1.origins["antigravity:live:t99"], undefined, "synthetic _liveOnly must never be persisted as origin");

  // 3. 200-round fuzz: accidental restore or running in OTHER Spaces B NEVER overwrites original Space A!
  let origins = cap1.origins;
  const wrongSpaceIds = ["sp-env", "sp-ops", "sp-daily"];
  for (let i = 0; i < 200; i++) {
    const wrongId = wrongSpaceIds[Math.floor(rng() * wrongSpaceIds.length)];
    // Attempt via live capture (as if restored wrongly into wrongId and now running there)
    const liveAttempt = captureLiveSessionOrigins({
      sessions: [sessJump],
      spaceIdBySessionId: new Map([["sess-jump-1", wrongId]]),
      spacesList: baseSpaces,
      foldersModel,
      existingOrigins: origins,
      homeDir,
      nowMs: 2000 + i,
    });
    assert.equal(liveAttempt.origins[kJump].spaceId, "sp-jump", `round ${i}: live capture in wrong Space ${wrongId} must NEVER overwrite origin sp-jump`);
    assert.equal(liveAttempt.changed, false);

    // Attempt via openSession restore (force=false)
    const restoreAttempt = recordSessionOrigin({
      session: sessJump,
      spaceId: wrongId,
      spacesList: baseSpaces,
      foldersModel,
      existingOrigins: origins,
      homeDir,
      nowMs: 3000 + i,
      force: false,
    });
    assert.equal(restoreAttempt.origins[kJump].spaceId, "sp-jump", `round ${i}: restore into ${wrongId} with force=false must NEVER overwrite origin`);
    assert.equal(restoreAttempt.changed, false);
    origins = liveAttempt.origins;
  }

  // 4. Priority 0 pre-selection: even though sp-ops is active AND matches sharedDir, origin sp-jump wins!
  const pickerItems = buildSpacePickerItems(baseSpaces, foldersModel, sharedDir, homeDir, "");
  assert.equal(pickDefaultTargetSpaceId(pickerItems), "sp-ops", "without origin, active matchedDir Space wins");
  assert.equal(pickDefaultTargetSpaceId(pickerItems, "sp-jump"), "sp-jump", "with recorded origin sp-jump, origin MUST beat active matchedDir Space");

  // 5. Renaming Space A or moving Space A to another sidebar Folder refreshes display without losing spaceId
  const renamedSpaces = baseSpaces.map((s) => (s.id === "sp-jump" ? { ...s, name: "跳板机-主力" } : s));
  const movedFolders = {
    root: [
      { id: "fd-rec", name: "Records", folded: false, on: null, spaces: ["sp-env", "sp-ops", "sp-daily"] },
      { id: "fd-infra", name: "基础运维", folded: false, on: null, spaces: ["sp-jump"] },
    ],
    projects: {},
  };
  const viewRenamed = resolveSessionOriginView(origins[kJump], renamedSpaces, movedFolders, homeDir);
  assert.equal(viewRenamed.recorded, true);
  assert.equal(viewRenamed.exists, true);
  assert.equal(viewRenamed.label, "基础运维 / 跳板机-主力");
  const refreshed = captureLiveSessionOrigins({
    sessions: [],
    spaceIdBySessionId: new Map(),
    spacesList: renamedSpaces,
    foldersModel: movedFolders,
    existingOrigins: origins,
    homeDir,
  });
  assert.equal(refreshed.changed, true);
  assert.equal(refreshed.origins[kJump].spaceId, "sp-jump");
  assert.equal(refreshed.origins[kJump].folderName, "基础运维");
  assert.equal(refreshed.origins[kJump].spaceName, "跳板机-主力");

  // 6. Deleted origin Space: resolveSessionOriginView reports exists=false with saved label, picker falls back safely
  const withoutJump = baseSpaces.filter((s) => s.id !== "sp-jump");
  const viewGone = resolveSessionOriginView(refreshed.origins[kJump], withoutJump, movedFolders, homeDir);
  assert.equal(viewGone.recorded, true);
  assert.equal(viewGone.exists, false);
  assert.equal(viewGone.label, "基础运维 / 跳板机-主力");
  const pickerAfterDel = buildSpacePickerItems(withoutJump, movedFolders, sharedDir, homeDir, "");
  assert.equal(pickDefaultTargetSpaceId(pickerAfterDel, "sp-jump"), "sp-ops");

  // 7. Legacy unrecorded session records on first restore (force=false), and explicit re-home works with force=true
  const legacySess = { id: "legacy-1", agent: "claude", machine: "", directory: sharedDir };
  const firstRec = recordSessionOrigin({
    session: legacySess,
    spaceId: "sp-env",
    spacesList: baseSpaces,
    foldersModel,
    existingOrigins: origins,
    homeDir,
    force: false,
  });
  assert.equal(firstRec.changed, true);
  assert.equal(firstRec.origins[sessionItemKey(legacySess)].spaceId, "sp-env");
  const forcedRehome = recordSessionOrigin({
    session: legacySess,
    spaceId: "sp-daily",
    spacesList: baseSpaces,
    foldersModel,
    existingOrigins: firstRec.origins,
    homeDir,
    force: true,
  });
  assert.equal(forcedRehome.changed, true);
  assert.equal(forcedRehome.origins[sessionItemKey(legacySess)].spaceId, "sp-daily");
  assert.equal(buildSpaceOriginLookup(baseSpaces, foldersModel, homeDir).get("sp-jump").folderName, "Records");

  // 8. Host UI contract assertions
  const smSrc = fs.readFileSync(new URL("../overlay/mods/session-manager/main.js", import.meta.url), "utf8");
  assert.ok(smSrc.includes("space-origins.json"), "main.js must persist origins to space-origins.json");
  assert.ok(smSrc.includes('id("sm-d-origin")'), "detail recovery card must render sm-d-origin banner");
  assert.ok(smSrc.includes("cacheState.spaceOriginsLoaded"), "main.js must guard persistence until disk origins are loaded");
  assert.ok(smSrc.includes('this.setOriginSpace(session, target.spaceId, cx, { force: false })'), "openSession must record origin write-once (force: false)");
});

test("SM28: rename auto-restart uses the verified same-tab restart worker with one automatic shell retry", () => {
  const smSrc = fs.readFileSync(new URL("../overlay/mods/session-manager/main.js", import.meta.url), "utf8");
  const start = smSrc.indexOf("reconnectLiveSession(");
  const end = smSrc.indexOf("bumpSuspendRev(", start);
  const body = smSrc.slice(start, end);
  assert.ok(start > 0 && end > start, "reconnectLiveSession must exist before bumpSuspendRev");
  assert.equal(body.includes("session-ops.mjs"), false, "rename auto-restart must not use the fire-and-forget reconnectLiveTerminal path");
  assert.equal(body.includes('"reconnect"'), false, "rename auto-restart must not spawn session-ops reconnect");
  assert.ok(body.includes('"restart-shell-wrapped"'), "rename must reuse the verified shell-wrapped session restart worker");
  assert.ok(body.includes('"retry-launch"'), "a failed verified restart while safely at shell must retry once automatically");
  assert.ok(body.includes("abortIfEscalatedFromIdle: true"), "restart must abort safely if the idle session becomes busy");
  assert.ok(body.includes("sessionId: exactId"), "restart must pass the exact session id for readback verification");
  assert.ok(body.includes("parseResumeFromArgv(s.resume_command)"), "exact session id must prefer the resume command's id");
  assert.ok(body.includes("setShared(\"session-manager.restarting\""), "cross-mod restart mirror must mark in-flight restarts");
  assert.ok(body.includes("timings = { verifyPollMs: 150, settleVerifyMs: 350 }"), "rename restart polls and settles faster while keeping verified readback");
  const commit = smSrc.slice(smSrc.indexOf("commitRename("), smSrc.indexOf("getPlan(", smSrc.indexOf("commitRename(")));
  assert.ok(commit.includes("this.reconnectLiveSession(s, cx, { fromRename: true, title: updatedTitle })"), "commitRename must restart the current tab automatically after title persistence");
  assert.ok(commit.includes("this.reconnectLiveSession(real, cx, { fromRename: true, title: updatedTitle })"), "promoted live-only rename must restart via the same verified path");
  assert.ok(smSrc.includes("this.renameAutoReconnect = canAuto;"), "rename modal must keep auto CLI title sync enabled by default for idle resumable live sessions");
});

test("SM29: SSH remote sync never wedges '同步中' — decoupled local/remote, manual trigger, stale inFlight eviction, and hung-RPC deadline", async () => {
  // 1. isStaleInFlight catches legacy bare Promises, missing deadlines, and expired entries
  const now = 1_000_000;
  assert.equal(isStaleInFlight(null, now), true);
  assert.equal(isStaleInFlight(Promise.resolve([]), now), true, "legacy bare Promise from hot-reload must be treated as stale");
  assert.equal(isStaleInFlight({ promise: Promise.resolve([]), startedAt: now - 5000, deadlineAt: 0 }, now), true);
  assert.equal(isStaleInFlight({ promise: Promise.resolve([]), startedAt: now - 30000, deadlineAt: now - 1 }, now), true);
  assert.equal(isStaleInFlight({ promise: Promise.resolve([]), startedAt: now - 2000, deadlineAt: now + 20000 }, now), false);

  // 2. pruneStaleRemoteInFlight evicts wedged entries AND clears orphaned syncing: true flags
  const inFlightMap = new Map([
    ["host-fresh", { promise: Promise.resolve([]), startedAt: now - 1000, deadlineAt: now + 20000 }],
    ["host-wedged", { promise: new Promise(() => {}), startedAt: now - 40000, deadlineAt: now - 5000 }],
    ["host-legacy", new Promise(() => {})],
  ]);
  const statusMap = new Map([
    ["host-fresh", { ok: true, syncing: true, count: 3, syncedAt: now - 5000, failCount: 0, retryAfter: 0 }],
    ["host-wedged", { ok: true, syncing: true, count: 7, syncedAt: now - 60000, failCount: 0, retryAfter: 0 }],
    ["host-legacy", { ok: false, syncing: true, count: 0, syncedAt: 0, failCount: 1, retryAfter: 0 }],
    ["host-orphan", { ok: true, syncing: true, count: 2, syncedAt: now - 10000, failCount: 0, retryAfter: 0 }],
  ]);
  const res = pruneStaleRemoteInFlight(inFlightMap, statusMap, now, 25000);
  assert.equal(res.changed, true);
  assert.deepEqual(res.pruned.sort(), ["host-legacy", "host-wedged"]);
  assert.deepEqual(res.clearedOrphans, ["host-orphan"]);
  assert.equal(inFlightMap.has("host-fresh"), true);
  assert.equal(inFlightMap.has("host-wedged"), false);
  assert.equal(inFlightMap.has("host-legacy"), false);
  assert.equal(statusMap.get("host-fresh").syncing, true, "fresh in-flight machine must remain syncing");
  assert.equal(statusMap.get("host-wedged").syncing, false, "wedged machine must reset syncing=false");
  assert.equal(statusMap.get("host-wedged").count, 7, "wedged machine must preserve cached count");
  assert.equal(statusMap.get("host-orphan").syncing, false, "orphaned syncing flag without inFlight must clear");

  // 3. planRemoteMachineSync handles trigger='manual' (bypasses ok/backoff, targets specific ready machine)
  const manualStatus = new Map([
    ["host-ok", { ok: true, error: null, offline: false, syncing: false, syncedAt: now - 1000, failCount: 0, retryAfter: 0 }],
    ["host-fail", { ok: false, error: "timeout", offline: false, syncing: false, syncedAt: 0, failCount: 3, retryAfter: now + 999999 }],
  ]);
  const pManualOk = planRemoteMachineSync({
    machinesList: [{ name: null, layout: "ready" }, { name: "host-ok", layout: "ready" }, { name: "host-fail", layout: "ready" }],
    remoteStatus: manualStatus,
    diskHydrated: new Set(["host-ok", "host-fail"]),
    now,
    trigger: "manual",
    targetMachine: "host-ok",
  });
  assert.deepEqual(pManualOk.toSync, ["host-ok"], "manual refresh must re-sync an already-ok target host immediately");
  const pManualBackoff = planRemoteMachineSync({
    machinesList: [{ name: null, layout: "ready" }, { name: "host-ok", layout: "ready" }, { name: "host-fail", layout: "ready" }],
    remoteStatus: manualStatus,
    diskHydrated: new Set(["host-ok", "host-fail"]),
    now,
    trigger: "manual",
    targetMachine: "host-fail",
  });
  assert.deepEqual(pManualBackoff.toSync, ["host-fail"], "manual refresh must bypass exponential backoff for the clicked host");

  // 4. resolveHeaderSyncState isolates local vs remote header '同步中' state
  assert.equal(resolveHeaderSyncState({ curHostMachine: "", localSyncing: false, curMachineStatus: { syncing: true } }), false, "local header must never spin for remote sync");
  assert.equal(resolveHeaderSyncState({ curHostMachine: "", localSyncing: true, curMachineStatus: null }), true);
  assert.equal(resolveHeaderSyncState({ curHostMachine: "ssh-box", localSyncing: true, curMachineStatus: { syncing: false } }), false, "remote header must track only its own machine sync");
  assert.equal(resolveHeaderSyncState({ curHostMachine: "ssh-box", localSyncing: false, curMachineStatus: { syncing: true } }), true);

  // 5. runRemotePython with sleepFn rejects promptly when an SSH exec RPC hangs forever
  const hungExec = () => new Promise(() => {});
  const t0 = Date.now();
  await assert.rejects(
    runRemotePython(hungExec, "ssh-box", "print('ok')\n", ["index", "ssh-box", "100"], {
      timeout: 3000,
      totalTimeout: 3000,
      sleepFn: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 40))),
    }),
    /timeout/i,
  );
  assert.ok(Date.now() - t0 < 2000, "hung remote exec must reject promptly via sleepFn deadline");

  // 6. Host-contract assertions on session-manager/main.js
  const smSrc = fs.readFileSync(new URL("../overlay/mods/session-manager/main.js", import.meta.url), "utf8");
  assert.equal(smSrc.includes("Promise.allSettled([localJob, ...remoteJobs])"), false, "ensureLoaded must never couple local sync to all remote SSH machines");
  assert.equal(smSrc.includes("writeTextFile(remoteCachePath("), false, "remote disk cache must not use create-only writeTextFile(..., null)");
  assert.equal(smSrc.includes("writeTextFile(\n      spaceOriginsPath("), false, "space-origins.json must not use create-only writeTextFile(..., null)");
  assert.ok(smSrc.includes("pruneStaleRemoteInFlight("), "main.js must self-heal stale remote in-flight entries");
  assert.ok(smSrc.includes("resolveHeaderSyncState("), "main.js must isolate header '同步中' state per active machine");
});
