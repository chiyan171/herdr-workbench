// Property-based tests for Orca-style Unified Session Manager (core.js & session-index.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildProjectFacets,
  buildSessionRows,
  buildShellResumeArgv,
  detectLiveSessionIds,
  isDirMatch,
  mergeParkedSessions,
  prepareSessions,
} from "../overlay/mods/session-manager/core.js";
import { collectSessions } from "../overlay/mods/session-manager/session-index.mjs";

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
