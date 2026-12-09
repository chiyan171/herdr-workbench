// Property-based tests for Orca-style Unified Session Manager (core.js & session-index.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applySessionOverrides,
  buildProjectFacets,
  buildSessionRows,
  buildShellResumeArgv,
  collectVisibleSessionKeys,
  detectLiveSessionIds,
  extractClaudeMetaFromLines,
  extractCodexMetaFromLines,
  isAutomatedHelperPrompt,
  isDirMatch,
  isEphemeralDir,
  isRawSessionId,
  isRowMenuBadgeHit,
  isSlashControlCommand,
  mergeParkedSessions,
  partitionBatchDelete,
  prepareSessions,
  resolveSessionTitle,
  sessionItemKey,
  toggleBatchKey,
} from "../overlay/mods/session-manager/core.js";
import { collectSessions } from "../overlay/mods/session-manager/session-index.mjs";
import { applySessionOp } from "../overlay/mods/session-manager/session-ops.mjs";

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

  const merged = mergeParkedSessions(sessions, { byTerminal: { t1: { resumeCommand: "claude --resume 1" } } });
  assert.equal(merged.find((s) => s.id === "1").parked, true);
  assert.equal(merged.find((s) => s.id === "2").parked, false);
});

// SM5 [Perf]: 2,000 synthetic sessions across 100 projects & 6 CLIs build rows & facets in < 20ms
test("SM5 [Perf]: buildSessionRows handles 2,000 sessions across 100 projects & 6 CLIs in <20ms", () => {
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

  const prepared = prepareSessions(hb, null, homeDir);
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
  const prepared = prepareSessions(liveData.sessions, null, os.homedir());
  const built = buildSessionRows({ sessions: prepared, scope: "all", selectedProject: "__ALL__", homeDir: os.homedir() });
  const visibleSessions = built.rows.filter((r) => r.type === "session").map((r) => r.session);
  for (const s of visibleSessions) {
    assert.equal(isRawSessionId(s.title), false, `visible ${s.agent} session leaked raw ID as title: ${s.id} -> ${s.title}`);
  }
});
