import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  buildInteractiveResumeArgv,
  buildRunSpec,
  computeNextRuns,
  describeSchedule,
  extractSessionIdFromOutput,
  matchesSchedule,
  normalizeJob,
  parseCronExpr,
  parseDaysOfMonthText,
  parseTimesText,
  parseWindowsText,
  validateSchedule,
} from "../overlay/mods/scheduler/schedule-engine.js";
import { buildModelCatalog, probeLocalModelEnv } from "../overlay/mods/scheduler/models.js";
import { buildModelMenuRows, findMatchingWriter, schedulerAgentToTool, toolToSchedulerAgent } from "../overlay/mods/scheduler/agent-models.js";
import { createSchedulerDaemon } from "../overlay/mods/scheduler/scheduler-daemon.mjs";
import { mulberry32 } from "./fuzz-rng.mjs";

test("SC1: non-contiguous windows + extraTimes + non-contiguous weekdays strictly skip gaps", () => {
  const sched = {
    mode: "windows",
    daysOfWeek: [1, 3, 5], // Mon, Wed, Fri
    windows: parseWindowsText("09:00-11:30, 13:30-18:00"),
    everyMinutes: 30,
    extraTimes: parseTimesText("20:30"),
  };
  assert.equal(validateSchedule(sched), null);
  assert.deepEqual(sched.windows, [
    { start: "09:00", end: "11:30" },
    { start: "13:30", end: "18:00" },
  ]);

  // Monday 2026-12-07 08:50 local time
  const start = new Date(2026, 11, 7, 8, 50, 0, 0).getTime();
  const runs = computeNextRuns(sched, start, 20);
  assert.equal(runs.length, 20);

  for (let i = 0; i < runs.length; i++) {
    if (i > 0) assert.ok(runs[i] > runs[i - 1], "runs must be strictly monotonic");
    const d = new Date(runs[i]);
    assert.ok([1, 3, 5].includes(d.getDay()), `must only run Mon/Wed/Fri, got day=${d.getDay()}`);
    const mins = d.getHours() * 60 + d.getMinutes();
    const inWin1 = mins >= 540 && mins <= 690 && (mins - 540) % 30 === 0;
    const inWin2 = mins >= 810 && mins <= 1080 && (mins - 810) % 30 === 0;
    const isExtra = mins === 20 * 60 + 30;
    assert.ok(inWin1 || inWin2 || isExtra, `unexpected trigger minute ${d.getHours()}:${d.getMinutes()}`);
    assert.equal(matchesSchedule(sched, d), true);
  }

  // First 6 triggers on Mon morning: 09:00..11:30; 7th jumps over lunch to 13:30
  const seventh = new Date(runs[6]);
  assert.equal(seventh.getHours(), 13);
  assert.equal(seventh.getMinutes(), 30);

  // 17th trigger (index 16) is extraTime 20:30 on Monday; 18th jumps over Tuesday to Wednesday 09:00
  const extra = new Date(runs[16]);
  assert.equal(extra.getDay(), 1);
  assert.equal(extra.getHours(), 20);
  assert.equal(extra.getMinutes(), 30);

  const wedFirst = new Date(runs[17]);
  assert.equal(wedFirst.getDay(), 3);
  assert.equal(wedFirst.getHours(), 9);
  assert.equal(wedFirst.getMinutes(), 0);
});

test("SC2: times (non-contiguous daysOfMonth), interval, once, multi-line cron & validation", () => {
  // Multi-times on specific days of month across month boundary
  const domSched = {
    mode: "times",
    daysOfWeek: [],
    daysOfMonth: parseDaysOfMonthText("1, 15, 28"),
    times: parseTimesText("09:00, 18:30"),
  };
  assert.equal(validateSchedule(domSched), null);
  const start = new Date(2026, 0, 27, 23, 0, 0, 0).getTime(); // Jan 27 23:00
  const domRuns = computeNextRuns(domSched, start, 4);
  assert.equal(domRuns.length, 4);
  assert.deepEqual(
    domRuns.map((t) => { const d = new Date(t); return `${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`; }),
    ["1-28 9:00", "1-28 18:30", "2-1 9:00", "2-1 18:30"],
  );

  // Multi-line cron union
  const cronSched = { mode: "cron", expr: "0 9 * * 1-5\n30 20 * * 1,3,5" };
  assert.equal(validateSchedule(cronSched), null);
  assert.equal(parseCronExpr(cronSched.expr).length, 2);
  const monStart = new Date(2026, 11, 7, 8, 0, 0, 0).getTime();
  const cronRuns = computeNextRuns(cronSched, monStart, 4);
  assert.deepEqual(
    cronRuns.map((t) => { const d = new Date(t); return `${d.getDay()}@${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`; }),
    ["1@9:00", "1@20:30", "2@9:00", "3@9:00"],
  );

  // Interval
  const intSched = { mode: "interval", everyMinutes: 45, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] };
  assert.equal(validateSchedule(intSched), null);
  const intRuns = computeNextRuns(intSched, monStart, 3);
  assert.equal(intRuns[1] - intRuns[0], 45 * 60000);
  assert.equal(intRuns[2] - intRuns[1], 45 * 60000);

  // Once
  const futureOnce = { mode: "once", at: "2027-01-02 10:15" };
  assert.equal(validateSchedule(futureOnce), null);
  assert.equal(computeNextRuns(futureOnce, monStart, 5).length, 1);

  // Validation rejects invalid schedules
  assert.ok(validateSchedule({ mode: "windows", daysOfWeek: [], windows: [] }));
  assert.ok(validateSchedule({ mode: "cron", expr: "invalid cron" }));
  assert.ok(validateSchedule({ mode: "once", at: "not-a-date" }));
  assert.ok(describeSchedule(domSched).includes("1,15,28"));
});

test("SC3: buildRunSpec enforces single-session across all 5 CLIs + extractSessionIdFromOutput", () => {
  // Claude: first run uses --session-id, second run uses --resume
  const c1 = buildRunSpec({
    agent: "claude", sessionMode: "single-session", sessionId: "11111111-1111-4111-8111-111111111111",
    sessionInitialized: false, yolo: true, prompt: "check PRs",
  });
  assert.equal(c1.bin, "claude");
  assert.ok(c1.args.includes("--session-id"));
  assert.ok(!c1.args.includes("--resume"));
  assert.ok(c1.args.includes("--dangerously-skip-permissions"));

  const c2 = buildRunSpec({
    agent: "claude", sessionMode: "single-session", sessionId: "11111111-1111-4111-8111-111111111111",
    sessionInitialized: true, yolo: true, prompt: "check PRs again",
  });
  assert.ok(c2.args.includes("--resume"));
  assert.ok(!c2.args.includes("--session-id"));

  // Claude ephemeral: --no-session-persistence
  const cEph = buildRunSpec({ agent: "claude", sessionMode: "ephemeral", prompt: "one-off" });
  assert.ok(cEph.args.includes("--no-session-persistence"));

  // Antigravity (agy): --conversation on reuse
  const agy2 = buildRunSpec({
    agent: "antigravity", sessionMode: "single-session", sessionId: "conv-abcdef12",
    sessionInitialized: true, yolo: true, prompt: "audit",
  });
  assert.equal(agy2.bin, "agy");
  assert.ok(agy2.args.includes("--conversation"));
  assert.ok(agy2.args.includes("conv-abcdef12"));

  // Codex: exec --json first, exec resume --json <id> second
  const cx1 = buildRunSpec({ agent: "codex", sessionMode: "single-session", sessionId: null, sessionInitialized: false, prompt: "p1" });
  assert.equal(cx1.bin, "codex");
  assert.deepEqual(cx1.args.slice(0, 2), ["exec", "--json"]);
  const cx2 = buildRunSpec({ agent: "codex", sessionMode: "single-session", sessionId: "thr_12345678", sessionInitialized: true, prompt: "p2" });
  assert.deepEqual(cx2.args.slice(0, 3), ["exec", "resume", "--json"]);
  assert.ok(cx2.args.includes("thr_12345678"));

  // OpenCode & Pi
  const oc2 = buildRunSpec({ agent: "opencode", sessionMode: "single-session", sessionId: "ses_abc12345", sessionInitialized: true, prompt: "p" });
  assert.equal(oc2.bin, "opencode");
  assert.ok(oc2.args.includes("--session"));
  const pi1 = buildRunSpec({ agent: "pi", sessionMode: "single-session", sessionId: "pi_abc12345", sessionInitialized: false, name: "daily", prompt: "p" });
  assert.equal(pi1.bin, "pi");
  assert.ok(pi1.args.includes("--session-id"));

  // Session ID extraction from JSON, NDJSON, and banner text
  assert.equal(extractSessionIdFromOutput("claude", '{"type":"result","session_id":"uuid-12345678","result":"ok"}'), "uuid-12345678");
  assert.equal(extractSessionIdFromOutput("codex", '{"type":"thread.started","thread_id":"thr_98765432"}\n{"type":"turn.completed"}'), "thr_98765432");
  assert.equal(extractSessionIdFromOutput("antigravity", '{"conversation_id":"conv-deadbeef"}'), "conv-deadbeef");
  assert.equal(extractSessionIdFromOutput("opencode", '{"part":{"sessionID":"ses_feed1234"}}'), "ses_feed1234");
});

test("SC4: buildInteractiveResumeArgv wraps in login zsh with safe quoting & codex --no-daemon", () => {
  const argvCodex = buildInteractiveResumeArgv({ agent: "codex", sessionId: "thr_12345678", yolo: true });
  assert.equal(argvCodex[0], "/bin/zsh");
  assert.equal(argvCodex[1], "-ilc");
  assert.ok(argvCodex[2].includes("codex --no-daemon"));
  assert.ok(argvCodex[2].includes("resume thr_12345678"));
  assert.ok(argvCodex[2].endsWith("; exec /bin/zsh -il"));

  const argvOc = buildInteractiveResumeArgv({ agent: "opencode", sessionId: "ses_123456", cwd: "/tmp/my dir's/proj" });
  assert.ok(argvOc[2].includes("'/tmp/my dir'\\''s/proj'"));

  assert.deepEqual(buildInteractiveResumeArgv({ agent: "shell", sessionId: "x" }), []);
  assert.deepEqual(buildInteractiveResumeArgv({ agent: "claude", sessionId: null }), []);
});

test("SC5: real scheduler-daemon e2e auth, 400 validation, shell run, precheck skip, overlap skip & reset-session", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sched-test-"));
  const stateFile = path.join(tmp, "daemon.json");
  const daemon = await createSchedulerDaemon({ stateFile, dataRoot: tmp, disableTick: true });

  const req = async (method, ep, body, tok = daemon.token) => {
    const r = await fetch(`http://${daemon.host}${ep}`, {
      method,
      headers: {
        ...(tok ? { "x-sched-token": tok } : {}),
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };

  try {
    // 1. Auth enforcement
    assert.equal((await req("GET", "/health", null, "wrong")).status, 401);
    // A web page that made its own name point here has the token of nobody, and would not get in with one either.
    const rebound = await new Promise((resolve, reject) => {
      http.get(`http://${daemon.host}/health`, { headers: { Host: "evil.example", "x-sched-token": daemon.token } }, resolve).on("error", reject);
    });
    assert.equal(rebound.resume().statusCode, 403);
    const health = await req("GET", "/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    // 2. Malformed JSON -> 400
    assert.equal((await req("POST", "/jobs/save", "{bad json")).status, 400);

    // 3. Invalid schedule -> 400
    const badSched = await req("POST", "/jobs/save", {
      name: "bad", prompt: "echo hi", agent: "shell",
      schedule: { mode: "cron", expr: "not valid" },
    });
    assert.equal(badSched.status, 400);

    // 4. Save valid shell job & run with wait
    const saved = await req("POST", "/jobs/save", {
      name: "shell-smoke",
      cwd: tmp,
      agent: "shell",
      prompt: "echo SCHED_OK_42",
      schedule: { mode: "interval", everyMinutes: 30, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] },
    });
    assert.equal(saved.status, 200);
    const jobId = saved.data.job.id;

    const runRes = await req("POST", "/jobs/run", { id: jobId, wait: true });
    assert.equal(runRes.status, 200);
    assert.equal(runRes.data.status, "ok");
    assert.ok(runRes.data.record.summary.includes("SCHED_OK_42"));

    // 5. Run history persisted in JSONL
    const runsRes = await req("POST", "/jobs/runs", { id: jobId, limit: 10 });
    assert.equal(runsRes.status, 200);
    assert.equal(runsRes.data.runs.length, 1);
    assert.equal(runsRes.data.runs[0].status, "ok");

    // 6. Precheck failure skips cleanly when respectPrecheck=true
    await req("POST", "/jobs/save", {
      id: jobId,
      name: "shell-smoke",
      cwd: tmp,
      agent: "shell",
      precheck: "exit 1",
      prompt: "echo SHOULD_NOT_RUN",
      schedule: { mode: "interval", everyMinutes: 30, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] },
    });
    const skipped = await req("POST", "/jobs/run", { id: jobId, wait: true, respectPrecheck: true });
    assert.equal(skipped.data.status, "skipped_precheck");

    // 7. Concurrent overlap skip
    const slowSaved = await req("POST", "/jobs/save", {
      name: "slow-job",
      cwd: tmp,
      agent: "shell",
      prompt: "sleep 0.4; echo SLOW_DONE",
      schedule: { mode: "interval", everyMinutes: 30, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] },
    });
    const slowId = slowSaved.data.job.id;
    const p1 = daemon.executeJob(slowId, { manual: true });
    const p2 = daemon.executeJob(slowId, { manual: true });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, "ok");
    assert.equal(r2.status, "skipped_overlap");

    // 8. Reset session clears sessionId & turnsInSession
    const rst = await req("POST", "/jobs/reset-session", { id: jobId, hideOld: false });
    assert.equal(rst.status, 200);
    assert.equal(rst.data.job.sessionId, null);
    assert.equal(rst.data.job.turnsInSession, 0);

    // 9. jobs.json exists on disk and is valid JSON
    const disk = JSON.parse(fs.readFileSync(path.join(tmp, "jobs.json"), "utf8"));
    assert.equal(disk.jobs.length, 2);
  } finally {
    daemon.close(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("SC6: unified local CLI model discovery, menu rows, agent mapping, reasoning effort flags & session bind", async () => {
  assert.equal(schedulerAgentToTool("antigravity"), "agy");
  assert.equal(toolToSchedulerAgent("agy"), "antigravity");
  assert.equal(schedulerAgentToTool("claude-code"), "claude");
  assert.equal(toolToSchedulerAgent("codex"), "codex");

  const fakeFiles = new Map([
    ["/fake/.claude/settings.json", JSON.stringify({
      model: "group/flagship-claude",
      env: { ANTHROPIC_SMALL_FAST_MODEL: "opencode-zen/claude-haiku-5-5" },
    })],
    ["/fake/.codex/config.toml", 'model = "group/flagship-max"\nmodel_catalog_json = "/fake/.codex/catalog.json"\n'],
    ["/fake/.codex/catalog.json", JSON.stringify({
      models: [
        { slug: "group/flagship-max", display_name: "flagship-max · routing group" },
        { slug: "acme-gpt/gpt-6.2-sol", display_name: "GPT-6.2 Sol · acme-gpt" },
      ],
    })],
    ["/fake/.gemini/antigravity-cli/settings.json", JSON.stringify({ model: "Orchestrator (Neon)" })],
    ["/fake/.pi/agent/settings.json", JSON.stringify({ defaultModel: "group/flagship-max" })],
    ["/fake/.pi/agent/models.json", JSON.stringify({ providers: { workbuddy: { models: [{ id: "hy4std", name: "Hy4 · WorkBuddy" }] } } })],
    ["/fake/.config/opencode/opencode.json", JSON.stringify({})],
  ]);

  const env = await probeLocalModelEnv({
    homeDir: "/fake",
    force: true,
    exec: async () => ({ code: 0, stdout: "claude\ncodex\nagy\npi\nopencode\n" }),
    readFile: async (p) => {
      if (!fakeFiles.has(p)) throw new Error("ENOENT");
      return fakeFiles.get(p);
    },
  });

  const cat = buildModelCatalog({ installedTools: env.installedTools, sessionAgent: "agy", configs: env.configs });
  assert.equal(cat.currentWriters.length, 1);
  assert.equal(cat.currentWriters[0].id, "agy:default");
  assert.equal(cat.currentWriters[0].label, "Antigravity · Orchestrator (Neon)");
  assert.ok(cat.otherWriters.some((w) => w.id === "claude:group/flagship-claude"));
  assert.ok(cat.otherWriters.some((w) => w.id === "codex:acme-gpt/gpt-6.2-sol" && w.label === "Codex · GPT-6.2 Sol · acme-gpt"));
  assert.ok(cat.otherWriters.some((w) => w.id === "pi:workbuddy/hy4std"));

  const matchedAgy = findMatchingWriter(cat.writers, { tool: "antigravity", model: "" });
  assert.equal(matchedAgy?.id, "agy:default");
  const matchedCodex = findMatchingWriter(cat.writers, { tool: "codex", model: "acme-gpt/gpt-6.2-sol" });
  assert.equal(matchedCodex?.label, "Codex · GPT-6.2 Sol · acme-gpt");

  const menuRows = buildModelMenuRows({
    currentWriters: cat.currentWriters,
    otherWriters: cat.otherWriters,
    writers: cat.writers,
    sessionLabel: cat.sessionLabel,
    selectedId: matchedAgy?.id,
  });
  assert.equal(menuRows[0].section, "当前会话支持 (Antigravity)");
  assert.equal(menuRows[1].selected, true);
  assert.ok(menuRows.some((r) => r.section === "其他本机可用 CLI 模型" && r.rule === true));

  // Claude: --model + --effort + existing session resume
  const cl = normalizeJob({ agent: "claude", model: "opus", reasoningEffort: "high", sessionBindMode: "existing", sessionId: "sid-1", sessionInitialized: true, prompt: "check" });
  const clSpec = buildRunSpec(cl);
  assert.ok(clSpec.args.includes("--model") && clSpec.args.includes("opus"));
  assert.ok(clSpec.args.includes("--effort") && clSpec.args.includes("high"));
  assert.ok(clSpec.args.includes("--resume") && clSpec.args.includes("sid-1"));

  // Antigravity: --model + --effort
  const ag = normalizeJob({ agent: "antigravity", model: "gemini-3.1-pro", reasoningEffort: "max", prompt: "check" });
  const agSpec = buildRunSpec(ag);
  assert.equal(agSpec.bin, "agy");
  assert.ok(agSpec.args.includes("--model") && agSpec.args.includes("gemini-3.1-pro"));
  assert.ok(agSpec.args.includes("--effort") && agSpec.args.includes("max"));

  // Codex: --model + -c model_reasoning_effort="xhigh" (max mapped to xhigh)
  const cx = normalizeJob({ agent: "codex", model: "gpt-5.4", reasoningEffort: "max", prompt: "check" });
  const cxSpec = buildRunSpec(cx);
  assert.ok(cxSpec.args.includes("--model") && cxSpec.args.includes("gpt-5.4"));
  assert.ok(cxSpec.args.includes('-c') && cxSpec.args.includes('model_reasoning_effort="xhigh"'));

  // Pi: --model + --thinking
  const pi = normalizeJob({ agent: "pi", model: "gpt-5.4", reasoningEffort: "medium", prompt: "check" });
  const piSpec = buildRunSpec(pi);
  assert.ok(piSpec.args.includes("--model") && piSpec.args.includes("--thinking") && piSpec.args.includes("medium"));

  // OpenCode: --model provider/model#effort
  const oc = normalizeJob({ agent: "opencode", model: "anthropic/claude-sonnet-4-6", reasoningEffort: "high", prompt: "check" });
  const ocSpec = buildRunSpec(oc);
  assert.ok(ocSpec.args.includes("anthropic/claude-sonnet-4-6#high"));

  // Interactive resume also carries model & effort
  const resumeArgv = buildInteractiveResumeArgv(cl);
  assert.ok(resumeArgv[2].includes("--model opus") && resumeArgv[2].includes("--effort high"));
});

test("SC7: fast-skip impossible cron, daysOfMonth without weekday intersection, Codex/AGY flags, and /jobs/restore Undo E2E", async () => {
  const { computeNextRuns } = await import("../overlay/mods/scheduler/schedule-engine.js");
  // 1. Impossible cron (Feb 31) returns empty in <15ms (not 400ms brute-force)
  const t0 = performance.now();
  const impossible = computeNextRuns({ mode: "cron", expr: "0 0 31 2 *" }, Date.parse("2026-01-01T00:00:00Z"), 3);
  const elapsed = performance.now() - t0;
  assert.deepEqual(impossible, []);
  assert.ok(elapsed < 15, `impossible cron took ${elapsed.toFixed(2)}ms (budget <15ms)`);

  // 2. mode:"times" with daysOfMonth matches weekends too (2026-02-01 is Sunday)
  const feb1 = computeNextRuns(
    { mode: "times", times: ["09:00"], daysOfWeek: [1, 2, 3, 4, 5], daysOfMonth: [1] },
    new Date(2026, 0, 31, 10, 0, 0).getTime(),
    1,
  );
  assert.equal(feb1.length, 1);
  assert.equal(new Date(feb1[0]).getDate(), 1);
  assert.equal(new Date(feb1[0]).getMonth(), 1);

  // 3. Codex --skip-git-repo-check & --ephemeral + AGY --dangerously-skip-permissions
  const cxEph = buildRunSpec({ agent: "codex", sessionMode: "ephemeral", prompt: "audit" });
  assert.ok(cxEph.args.includes("--skip-git-repo-check") && cxEph.args.includes("--ephemeral"));
  const agyResume = buildInteractiveResumeArgv({ agent: "antigravity", sessionId: "conv-123", yolo: true });
  assert.ok(agyResume[2].includes("--dangerously-skip-permissions"));

  // 4. Delete -> Restore Undo E2E on scheduler-daemon
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sched-undo-"));
  const daemon = await createSchedulerDaemon({ stateFile: path.join(tmp, "daemon.json"), dataRoot: tmp, disableTick: true });
  const req = async (ep, body) => {
    const r = await fetch(`http://${daemon.host}${ep}`, {
      method: "POST",
      headers: { "x-sched-token": daemon.token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, data: await r.json() };
  };
  try {
    const saved = await req("/jobs/save", { name: "undo-me", cwd: tmp, agent: "shell", prompt: "echo ok", schedule: { mode: "interval", everyMinutes: 60, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] } });
    assert.equal(saved.status, 200);
    const id = saved.data.job.id;
    const del = await req("/jobs/delete", { id });
    assert.equal(del.status, 200);
    assert.equal(del.data.deletedJob.id, id);
    const rest = await req("/jobs/restore", { job: del.data.deletedJob, trashedLog: del.data.trashedLog });
    assert.equal(rest.status, 200);
    assert.equal(rest.data.job.id, id);
  } finally {
    daemon.close(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 5. Static Zero-CLS & confirm isolation invariants on scheduler/main.js
  const schedSrc = fs.readFileSync(new URL("../overlay/mods/scheduler/main.js", import.meta.url), "utf8");
  assert.ok(schedSrc.includes('id("sc-cfm-modal").absolute()'), "scheduler confirm dialog must be .absolute() overlay (Zero-CLS)");
  assert.ok(schedSrc.includes('id("sc-undo-toast").absolute()'), "scheduler undo toast must be .absolute() overlay (Zero-CLS)");
  const loadRunsIdx = schedSrc.indexOf("loadRuns(");
  const loadRunsBody = schedSrc.slice(loadRunsIdx, schedSrc.indexOf("applyScheduleToInputs(", loadRunsIdx));
  assert.ok(loadRunsBody.includes("this.confirmAction = null"), "switching jobs in loadRuns must clear stale confirmAction");
});

test("SC8: a task file that can't be used is kept and named by the daemon and sched-cli until it is repaired or moved", async () => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sched-damaged-"));
  const dataRoot = path.join(app, "data/scheduler"), jobsFile = path.join(dataRoot, "jobs.json");
  const cliFile = fileURLToPath(new URL("../overlay/mods/scheduler/sched-cli.mjs", import.meta.url));
  let daemon = null;
  const start = async () => { daemon = await createSchedulerDaemon({ stateFile: path.join(dataRoot, "daemon.json"), dataRoot, disableTick: true }); };
  const req = async (ep, body) => {
    const r = await fetch(`http://${daemon.host}${ep}`, { method: body ? "POST" : "GET", headers: { "x-sched-token": daemon.token }, body: body && JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  const cli = (...args) => new Promise((done) => execFile(process.execPath, [cliFile, ...args], { env: { ...process.env, HOME: app, USERPROFILE: app, HERDR_APP_HOME: app } }, (e, out, err) => done({ ok: !e, text: out + err })));
  const task = (name) => ({ name, agent: "shell", prompt: `echo ${name}`, schedule: { mode: "interval", everyMinutes: 30, daysOfWeek: [1] } });
  const names = async () => (await req("/jobs")).jobs?.map((j) => j.name);
  try {
    await start();
    assert.deepEqual(await names(), [], "no file yet is a first run");
    for (const name of ["A", "B"]) assert.equal((await req("/jobs/save", task(name))).status, 200);
    const [{ id }] = (await req("/jobs")).jobs;
    daemon.close();
    const good = fs.readFileSync(jobsFile, "utf8");

    const damaged = {
      "cut in half": good.slice(0, good.length / 2),
      "empty after a cut write": "",
      "git conflict": `<<<<<<< HEAD\n${good}`,
      "null": "null",
      "a bare list": JSON.stringify(JSON.parse(good).jobs),
      "another key": good.replace('"jobs"', '"Jobs"'),
      "jobs is no list": '{"jobs":{}}',
      "a hole in the list": '{"v":1,"jobs":[null]}',
    };
    if (process.platform !== "win32" && process.getuid() !== 0) damaged["no permission"] = good;
    for (const [what, text] of Object.entries(damaged)) {
      fs.writeFileSync(jobsFile, text);
      if (what === "no permission") fs.chmodSync(jobsFile, 0);
      await start();
      for (const [ep, body] of [["/jobs"], ["/jobs/save", task("new")], ["/jobs/toggle", { id }], ["/jobs/delete", { id }], ["/jobs/restore", { job: { id: "x", ...task("undone") } }], ["/jobs/reset-session", { id }], ["/jobs/run", { id }]]) {
        const res = await req(ep, body);
        assert.equal(res.status, 409, `${what}: ${ep} is refused`);
        assert.ok(res.error.includes(jobsFile), `${what}: ${ep} says which file`);
      }
      assert.ok((await req("/health")).error.includes(jobsFile), `${what}: health says it`);
      const list = await cli("list");
      assert.ok(!list.ok && list.text.includes(jobsFile), `${what}: sched-cli list fails and says it`);
      if (what === "no permission") fs.chmodSync(jobsFile, 0o644);
      assert.equal(fs.readFileSync(jobsFile, "utf8"), text, `${what}: the file is as it was`);

      // Going on needs no restart: repaired, the tasks are back; moved away, it starts anew.
      fs.writeFileSync(jobsFile, good);
      assert.deepEqual(await names(), ["B", "A"], `${what}: repaired`);
      assert.equal((await req("/health")).error, undefined);
      daemon.close();
      fs.writeFileSync(jobsFile, "{");
      await start();
      fs.renameSync(jobsFile, path.join(app, "moved.json"));
      assert.equal((await req("/jobs/save", task("new"))).status, 200);
      assert.deepEqual(await names(), ["new"], `${what}: moved away`);
      daemon.close();
    }

    // Damaged while the daemon has the tasks in memory: they are saved, and the damaged file stays beside them.
    fs.writeFileSync(jobsFile, good);
    await start();
    fs.writeFileSync(jobsFile, damaged["git conflict"]);
    assert.equal((await req("/jobs/save", task("C"))).status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(jobsFile, "utf8")).jobs.map((j) => j.name), ["C", "B", "A"]);
    assert.equal(fs.readFileSync((await req("/jobs")).setAside, "utf8"), damaged["git conflict"]);
  } finally {
    daemon.close();
    fs.rmSync(app, { recursive: true, force: true });
  }
});

// The form works the next runs out as it draws. Herdr ends a drawing that takes too long, and the form then no longer changes.
test("SC20: the next runs are those of each minute looked at, found with few looks, also when the clock changes", (t) => {
  const zone = process.env.TZ;
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const week = [1, 2, 3, 4, 5], all = [0, ...week, 6];
  const schedules = [
    { mode: "times", times: ["09:00"], daysOfWeek: week }, { mode: "times", times: ["02:30", "23:59"], daysOfWeek: all }, { mode: "times", times: ["00:05"], daysOfWeek: all, daysOfMonth: [1, 29] },
    { mode: "windows", windows: [{ start: "09:00", end: "11:30" }, { start: "13:30", end: "18:00" }], everyMinutes: 45, daysOfWeek: week }, { mode: "windows", windows: [{ start: "01:10", end: "03:40" }], everyMinutes: 200, extraTimes: ["20:30"], daysOfWeek: [0] },
    { mode: "interval", everyMinutes: 7, daysOfWeek: all }, { mode: "interval", everyMinutes: 600, daysOfWeek: week },
  ];
  const Real = Date;
  let looks = 0;
  class Counted extends Real { constructor(...a) { super(...a); looks++; } }
  for (process.env.TZ of ["Asia/Shanghai", "America/New_York", "Australia/Lord_Howe"]) for (const from of [new Date(2026, 2, 7, 22, 26), new Date(2026, 9, 31, 22, 26), new Date(2026, 3, 4, 22, 26)]) for (const schedule of schedules) {
    const want = [];
    for (let m = Math.floor(from / 60000) + 1; want.length < 5; m++) if (matchesSchedule(schedule, new Date(m * 60000))) want.push(m * 60000);
    looks = 0;
    globalThis.Date = Counted;
    let runs;
    try { runs = computeNextRuns(schedule, from.getTime(), 5); } finally { globalThis.Date = Real; }
    assert.deepEqual(runs, want, JSON.stringify([process.env.TZ, from, schedule]));
    assert.ok(looks < 1200, `${looks} looks for ${JSON.stringify(schedule)}`);
  }
});

/** Sets the time zone for a test. */
function inZones(t, zones, fn) {
  const was = process.env.TZ;
  t.after(() => { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; });
  for (const zone of zones) { process.env.TZ = zone; fn(zone); }
}

test("SC21: a schedule of a wrong shape is refused with a reason, and none, whatever it is, breaks what reads it", () => {
  const all = [0, 1, 2, 3, 4, 5, 6], win = [{ start: "09:00", end: "11:30" }];
  const good = [
    { mode: "times", times: ["9:05", "18:00"], daysOfWeek: all }, { mode: "times", times: ["09:00"], daysOfMonth: [1, 31] }, { mode: "times", times: ["09:00"], daysOfWeek: [], daysOfMonth: [3] },
    { mode: "windows", windows: win, everyMinutes: 30, daysOfWeek: [1], extraTimes: [] }, { mode: "windows", windows: [], everyMinutes: 30, daysOfWeek: [1], extraTimes: ["20:30"] },
    { mode: "windows", windows: win, everyMinutes: "30", daysOfWeek: [1] }, { mode: "windows", daysOfWeek: [1], extraTimes: ["20:30"], windows: null },
    { mode: "interval", everyMinutes: 45, daysOfWeek: all }, { mode: "once", at: "2027-01-02 10:15" }, { mode: "cron", expr: "0 9 * * 1-5\n30 20 * * 7" },
  ];
  const odd = ["18:00", "1", "", 7, -1, 1.5, true, {}, { start: 1 }, { toString: 1 }, [null], ["1"], [7], [-1], [1.5], ["25:00"], [900], [["09:00"]], [{ toString: 1 }], [{ start: "09:00" }], [{ start: { toString: 1 }, end: 2 }], [{ start: "11:00", end: "09:00" }], ["09:00", null]];
  const day = new Date(2026, 11, 7, 9, 0), fits = (field, value) => ({ // the odd ones that are right for some field
    everyMinutes: ["1", 7], windows: [], extraTimes: [], times: [], daysOfWeek: [], daysOfMonth: [[7]], at: [], expr: [], mode: [],
  })[field].some((x) => JSON.stringify(x) === JSON.stringify(value));
  let bad = 0;
  for (const schedule of good) {
    assert.equal(validateSchedule(schedule), null, JSON.stringify(schedule));
    for (const field of Object.keys(schedule)) for (const value of odd) {
      const wrong = { ...schedule, [field]: value }, said = validateSchedule(wrong), what = JSON.stringify(wrong);
      if (fits(field, value)) assert.equal(said, null, what);
      else { assert.match(said ?? "", /[\u4e00-\u9fff]/, what); bad++; }
      assert.doesNotThrow(() => { describeSchedule(wrong); computeNextRuns(wrong, day.getTime(), 5); }, what);
      if (said) { assert.match(describeSchedule(wrong), /不对/, what); assert.deepEqual(computeNextRuns(wrong, day.getTime()), []); }
    }
  }
  assert.ok(bad > 500, String(bad));
  for (const schedule of [null, undefined, 0, "09:00", [], ["09:00"], true]) assert.match(validateSchedule(schedule), /调度规则/);
  assert.match(validateSchedule({ mode: "times", times: ["25:00"], daysOfWeek: [1] }), /无效时刻："25:00"/);
  assert.match(validateSchedule({ mode: "times", times: ["09:00"], daysOfWeek: [7] }), /无效星期：7.*0 是周日/);
  assert.match(validateSchedule({ mode: "times", times: ["09:00"], daysOfWeek: ["1"] }), /无效星期："1"，要写成 \[1, 3, 5\]/, "that it is a text is the fault");
});

test("SC22: a prompt reaches each CLI as the prompt, however it begins, and nothing in a task is taken for another option", () => {
  // How each CLI reads its command line, as its installed version did it: claude 2.1.358, codex 0.174.0, opencode 2.4.5, agy 1.6.1. Pi is not installed here, so that it takes `-…` for an option and `@…` for a file is assumed.
  const takes = ["--model", "--effort", "--output-format", "--session-id", "--resume", "--conversation", "--session", "--title", "--format", "--thinking", "--name", "-c"];
  const flags = ["--no-session-persistence", "--dangerously-skip-permissions", "--dangerously-bypass-approvals-and-sandbox", "--json", "--skip-git-repo-check", "--ephemeral", "--auto", "--archived", "--no-session"];
  function understood({ bin, args, input }) {
    const words = [], had = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (takes.includes(a)) { had.push(a); i++; assert.ok(i < args.length, `${a} has no value`); } else if (flags.includes(a)) had.push(a);
      else if (bin === "agy" && /^-p(=|$)/.test(a)) { if (a === "-p") i++; words.push(a === "-p" ? args[i] : a.slice(3)); } else if (a === "-p") continue;
      else if (a.startsWith("-") && a !== "-") throw new Error(`${bin}: unknown option ${a}`);
      else if (bin === "agy") break; // the rest is ignored
      else words.push(a);
    }
    if (bin === "codex") { assert.equal(words.shift(), "exec"); if (words[0] === "resume") words.splice(0, 2); else assert.ok(!["review", "help", "resume"].includes(words[0]), "a command of codex"); }
    if (bin === "claude") assert.ok(!["mcp", "update", "doctor"].includes(words[0]), "a command of claude");
    if (bin === "opencode") assert.equal(words.shift(), "run");
    if (bin === "pi" && words[0]?.startsWith("@")) throw new Error("pi: a file to attach");
    const typed = words.filter((w) => w !== "-");
    assert.ok(typed.length + (input == null ? 0 : 1) === 1, `one prompt: ${JSON.stringify({ args, input })}`);
    return { prompt: (typed[0] ?? input).trim(), had };
  }
  const SEED = 0x5c22, { text, pick } = chance(SEED), keepsNothing = { claude: "--no-session-persistence", codex: "--ephemeral", opencode: "--archived", pi: "--no-session" };
  const prompts = Array.from({ length: 60 }, () => `${pick(["-", "--", "-p", "--model x", "@", "=", "resume", "exec ", "看", "mcp", "\"", "'", "$"])}${text(["-", " ", "a", "\n", "--yolo", "@", "'", "\"", "%", "看一看", "{", "\\"], 8)}`.trim());
  for (const agent of ["claude", "codex", "opencode", "pi", "antigravity"]) for (const prompt of ["check the PRs", "- check the PRs\n- then rest", "--help", "-p", "review", "update", "@notes.txt look", 'say "hi" & del %PATH%', ...prompts])
    for (const sessionMode of ["single-session", "ephemeral"]) for (const sessionId of [null, "ses_12345678"]) for (const [model, reasoningEffort, yolo] of [["", "", false], ["m-1", "high", true]]) {
      const job = { agent, prompt, sessionMode, sessionId, sessionInitialized: Boolean(sessionId), model, reasoningEffort, yolo, name: "--nightly" };
      const { prompt: got, had } = understood(buildRunSpec(job));
      const what = `seed ${SEED}: ${JSON.stringify(job)}`;
      assert.equal(got, prompt, what);
      if (sessionMode === "ephemeral" && keepsNothing[agent]) assert.ok(had.includes(keepsNothing[agent]), `${what}: leaves a conversation`);
      if (agent === "codex") assert.ok(had.includes("--skip-git-repo-check"), `${what}: codex stops in a folder without git`);
      if (model) assert.ok(had.includes("--model"), agent);
      if (agent === "antigravity") assert.ok(had.includes("--output-format"), "it answers in JSON only when asked before the prompt");
    }
});

test("SC23: what has a time of day runs once a day, also when the clock is put forward over it or back before it; a beat goes on", (t) => {
  const all = [0, 1, 2, 3, 4, 5, 6], MIN = 60000;
  const dayOf = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}-${d.getDate()}`; };
  let changes = 0;
  // Changes at night, at midnight, of half an hour, and one that skips the last hour of a Saturday.
  inZones(t, ["America/New_York", "Europe/London", "Africa/Cairo", "Australia/Lord_Howe", "America/Nuuk"], (zone) => {
    for (let h = Date.UTC(2027, 0, 2) / 3600000; h < Date.UTC(2028, 0, 2) / 3600000; h++) {
      const at = h * 3600000, turn = new Date(at - 3600000).getTimezoneOffset() - new Date(at).getTimezoneOffset();
      if (!turn) continue;
      changes++;
      const noon = new Date(at); noon.setHours(12, 0, 0, 0); noon.setDate(noon.getDate() - 2);
      const from = noon.getTime(), until = new Date(noon).setDate(noon.getDate() + 4);
      const runsOf = (schedule) => { const runs = []; for (let m = from + MIN; m <= until; m += MIN) if (matchesSchedule(schedule, new Date(m))) runs.push(m); return runs; };
      for (let hm = 0; hm < 1440; hm += hm < 300 || hm >= 1320 ? 30 : 1020) {
        const time = `${String(Math.floor(hm / 60)).padStart(2, "0")}:${String(hm % 60).padStart(2, "0")}`, what = `${zone} ${new Date(at)} ${time}`;
        const daily = { mode: "times", times: [time], daysOfWeek: all }, runs = runsOf(daily);
        assert.equal(runs.length, 4, `${what}: ${runs.map((r) => new Date(r))}`);
        for (const same of [{ mode: "windows", windows: [], extraTimes: [time], daysOfWeek: all }, { mode: "cron", expr: `${hm % 60} ${Math.floor(hm / 60)} * * *` }]) assert.deepEqual(runsOf(same), runs, what);
        assert.deepEqual(computeNextRuns(daily, from, 4), runs, `${what}: as the panel shows it`);
        assert.deepEqual(computeNextRuns({ mode: "cron", expr: `${hm % 60} ${Math.floor(hm / 60)} * * *` }, from, 4), runs, what);
      }
      for (const beat of [{ mode: "interval", everyMinutes: 30, daysOfWeek: all }, { mode: "cron", expr: "*/30 * * * *" }, { mode: "windows", windows: [{ start: "00:00", end: "23:59" }], everyMinutes: 30, daysOfWeek: all }]) {
        const runs = runsOf(beat);
        assert.ok(runs.every((r, i) => !i || r - runs[i - 1] === 30 * MIN), `${zone} ${new Date(at)} ${JSON.stringify(beat)}`);
        assert.deepEqual(computeNextRuns(beat, from, runs.length), runs);
      }
    }
  });
  assert.equal(changes, 10);
  // In Nuuk the last hour of that Saturday is skipped: what is for Saturdays only runs then, at the first minute there is.
  process.env.TZ = "America/Nuuk";
  for (const schedule of [{ mode: "times", times: ["23:30"], daysOfWeek: [6] }, { mode: "cron", expr: "30 23 * * 6" }]) {
    assert.deepEqual(computeNextRuns(schedule, new Date(2027, 2, 27, 12).getTime(), 2), [new Date(2027, 2, 28, 0, 0).getTime(), new Date(2027, 3, 3, 23, 30).getTime()]);
  }
});

/** Random choices from a seed. */
function chance(seed) {
  const rnd = mulberry32(seed), int = (n) => Math.floor(rnd() * n), pick = (list) => list[int(list.length)];
  return { rnd, int, pick, some: (list, p = 0.4) => list.filter(() => rnd() < p), text: (parts, n) => Array.from({ length: int(n + 1) }, () => pick(parts)).join("") };
}
const two = (n) => String(n).padStart(2, "0"), hm = (min) => `${two(Math.floor(min / 60))}:${two(min % 60)}`;

/** The numbers a cron field stands for as `man 5 crontab` has it, or null. Tries every number instead of counting up. A step without an end goes to `last`: 7 is Sunday too. */
function cronNumbers(field, min, max, last = max) {
  const all = new Set();
  for (const part of field.split(",")) {
    const m = /^(?:(\*)|([0-9]+)(?:-([0-9]+))?)(?:\/([0-9]+))?$/.exec(part);
    if (!m) return null;
    const step = Number(m[4] ?? 1), from = m[1] ? min : Number(m[2]), to = m[1] ? last : m[3] ? Number(m[3]) : m[4] ? last : from;
    if (!step || from < min || to > max || from > to) return null;
    for (let n = min; n <= max; n++) if (n >= from && n <= to && (n - from) % step === 0) all.add(n);
  }
  return all;
}

test("SC24: any task is due at the minutes its schedule names and at no other, found with few looks, and what is no schedule is never due", (t) => {
  const SEED = 0x5c24, { int, pick, some, rnd } = chance(SEED), MIN = 60000, DAYS = 9;
  const Real = Date;
  let looks = 0;
  class Counted extends Real { constructor(...a) { super(...a); if (++looks > 600000) throw new Error("looks without end"); } }
  const nextRuns = (...args) => { looks = 0; globalThis.Date = Counted; try { return computeNextRuns(...args); } finally { globalThis.Date = Real; } };
  const range = (from, to) => { const a = from + int(to - from + 1), b = from + int(to - from + 1); return [Math.min(a, b), Math.max(a, b)]; };
  const field = (from, to) => Array.from({ length: 1 + int(3) }, () => {
    const [a, b] = range(from, to);
    return pick(["*", `${a}`, `${a}`, `${a}-${b}`]) + pick(["", "", `/${1 + int(to)}`]);
  }).join(",");
  const spoil = (text) => { const at = int(text.length + 1); return text.slice(0, at) + pick(["-", "/", ",", ".", ".5", "+", "x", "e1", "0", "9", "*", "–"]) + text.slice(at + int(2)); };
  const week = (days) => (d) => days.includes(d.getUTCDay());
  const make = {
    // The month days win over the weekdays: the form says "留空按星期".
    times() { const days = some([0, 1, 2, 3, 4, 5, 6]), dom = some(Array.from({ length: 31 }, (_, i) => i + 1), pick([0, 0.2])), times = Array.from({ length: 1 + int(3) }, () => int(1440));
      return { schedule: { mode: "times", times: times.map(hm), daysOfWeek: days, daysOfMonth: dom }, ok: days.length + dom.length > 0, due: (d, m) => times.includes(m) && (dom.length ? dom.includes(d.getUTCDate()) : week(days)(d)) }; },
    windows() { const days = some([0, 1, 2, 3, 4, 5, 6]), wins = Array.from({ length: int(3) }, () => range(0, 1439)), extra = Array.from({ length: int(3) }, () => int(1440)), step = 1 + int(pick([20, 720]));
      return { schedule: { mode: "windows", daysOfWeek: days, windows: wins.map(([a, b]) => ({ start: hm(a), end: hm(b) })), everyMinutes: step, extraTimes: extra.map(hm) }, ok: days.length > 0 && wins.length + extra.length > 0, due: (d, m) => week(days)(d) && (extra.includes(m) || wins.some(([a, b]) => m >= a && m <= b && (m - a) % step === 0)) }; },
    interval() { const days = some([0, 1, 2, 3, 4, 5, 6]), step = 1 + int(1440);
      return { schedule: { mode: "interval", everyMinutes: step, daysOfWeek: days }, ok: days.length > 0, due: (d, m) => week(days)(d) && m % step === 0 }; },
    cron() {
      const never = rnd() < 0.15; // the 30th of February
      const lines = Array.from({ length: never ? 1 : 1 + int(2) }, () => { const f = [field(0, 59), field(0, 23), never ? pick(["30", "31", "30-31"]) : pick(["*", field(1, 31)]), never ? "2" : pick(["*", field(1, 12)]), never ? "*" : pick(["*", field(0, 7)])]; if (rnd() < 0.3) { const at = int(5); f[at] = spoil(f[at]); } return f; });
      const sets = lines.map((f) => f.map((x, i) => cronNumbers(x, [0, 0, 1, 1, 0][i], [59, 23, 31, 12, 7][i], [59, 23, 31, 12, 6][i])));
      return { schedule: { mode: "cron", expr: lines.map((f) => f.join(" ")).join("\n") }, ok: sets.every((s) => s.every(Boolean)), due: (d, m) => sets.some(([min, hour, dom, mon, dow], i) => {
        const byDate = dom.has(d.getUTCDate()), byDay = dow.has(d.getUTCDay()) || (dow.has(7) && d.getUTCDay() === 0), anyDate = lines[i][2] === "*", anyDay = lines[i][4] === "*";
        return min.has(m % 60) && hour.has(Math.floor(m / 60)) && mon.has(d.getUTCMonth() + 1) && (anyDate ? byDay : anyDay ? byDate : byDate || byDay);
      }) };
    },
  };
  const seen = { ok: 0, refused: 0, runs: 0, none: 0 };
  // China's clock is never changed and always 8 hours ahead, so the wall clock is plain arithmetic.
  inZones(t, ["Asia/Shanghai"], () => {
    const AHEAD = 8 * 60 * MIN;
    for (let i = 0; i < 700; i++) {
      const mode = pick(["times", "windows", "interval", "cron", "cron"]), { schedule, ok, due } = make[mode](), from = Real.UTC(2027, int(12), 1 + int(31)) + int(86400000), count = 1 + int(6);
      const what = `seed ${SEED}, case ${i}: ${JSON.stringify(schedule)} from ${new Real(from).toISOString()}, ${count} runs`;
      assert.equal(validateSchedule(schedule) === null, ok, what);
      const runs = nextRuns(schedule, from, count);
      if (!ok) { assert.deepEqual(runs, [], what); seen.refused++; continue; }
      seen.ok++;
      const want = [], end = (Math.floor(from / MIN) + DAYS * 1440) * MIN;
      for (let at = (Math.floor(from / MIN) + 1) * MIN; at <= end && want.length < count; at += MIN) { const d = new Real(at + AHEAD); if (due(d, d.getUTCHours() * 60 + d.getUTCMinutes())) want.push(at); }
      assert.deepEqual(runs.filter((r) => r <= end), want, what);
      assert.ok(runs.every((r) => { const d = new Real(r + AHEAD); return due(d, d.getUTCHours() * 60 + d.getUTCMinutes()); }), `${what}: a later run`);
      assert.ok(looks < (mode === "cron" ? 20000 : 3500), `${what}: ${looks} looks`);
      for (const at of [...runs, from + int(1e8)]) { const d = new Real(at + AHEAD); assert.equal(matchesSchedule(schedule, new Real(at)), due(d, d.getUTCHours() * 60 + d.getUTCMinutes()), `${what}: at ${new Real(at).toISOString()}`); }
      seen.runs += runs.length; if (!runs.length) seen.none++;
      const odd = pick([NaN, Infinity, -Infinity]);
      assert.deepEqual(nextRuns(schedule, odd, count), [], `${what}: from ${odd}`);
      const many = pick([Infinity, 1e12, 501.5]), long = i % 20 ? [] : nextRuns({ mode: "interval", everyMinutes: 1, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] }, from, many);
      assert.ok(long.length <= 500, `${what}: ${long.length} runs for a count of ${many}`);
    }
  });
  for (const [k, n] of Object.entries(seen)) assert.ok(n > 25, `${k}: ${n} cases`);
});

test("SC25: a one-time task is due once, at the time that was written as this computer's clock shows it, and never at a day that does not exist", (t) => {
  const SEED = 0x5c25, { int, pick, rnd } = chance(SEED), seen = { real: 0, no: 0, now: 0 };
  // Zones that never change their clock: hours ahead of UTC.
  const AHEAD = { "Asia/Shanghai": 8, "Asia/Kolkata": 5.5, "America/Phoenix": -7, "Pacific/Kiritimati": 14 };
  inZones(t, Object.keys(AHEAD), (zone) => {
    for (let i = 0; i < 400; i++) {
      const y = 2026 + int(4), mo = 1 + int(rnd() < 0.1 ? 14 : 12), d = 1 + int(31), h = int(rnd() < 0.1 ? 27 : 24), mi = int(rnd() < 0.1 ? 70 : 60), sec = pick([null, 0, int(60)]), form = pick(["day", " ", "T"]);
      const at = `${y}-${two(mo)}-${two(d)}` + (form === "day" ? "" : `${form}${pick([two(h), String(h)])}:${two(mi)}${sec === null ? "" : `:${two(sec)}`}`);
      const days = mo > 12 ? 0 : [31, y % 4 ? 28 : 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1], real = d <= days && (form === "day" || (h < 24 && mi < 60));
      const ms = Date.UTC(y, mo - 1, d) + (form === "day" ? 0 : ((h * 60 + mi) * 60 + (sec ?? 0)) * 1000) - AHEAD[zone] * 3600000;
      const schedule = { mode: "once", at }, what = `seed ${SEED}, ${zone}, case ${i}: ${at}`;
      assert.equal(validateSchedule(schedule) === null, real, what);
      if (!real) { assert.deepEqual(computeNextRuns(schedule, 0, 5), [], what); seen.no++; continue; }
      seen.real++;
      assert.equal(matchesSchedule(schedule, new Date(ms)), true, what);
      assert.equal(matchesSchedule(schedule, new Date(ms + pick([-1, 1]) * (60 + int(86400)) * 1000)), false, what);
      const from = ms + pick([-1, 1]) * int(pick([60, 1e6])) * 1000, runs = computeNextRuns(schedule, from, 5);
      assert.equal(runs.length, from < ms ? 1 : 0, `${what} from ${new Date(from).toISOString()}`);
      if (runs.length) { assert.ok(runs[0] > from && Math.floor(runs[0] / 60000) === Math.floor(ms / 60000), `${what}: ${runs[0]} from ${from}`); if (Math.floor(from / 60000) === Math.floor(ms / 60000)) seen.now++; }
      assert.deepEqual(computeNextRuns(schedule, pick([NaN, Infinity]), 5), [], `${what}: from no time`);
    }
  });
  for (const [k, n] of Object.entries(seen)) assert.ok(n > 5, `${k}: ${n} cases`);
});

test("SC26: 打开会话 gives the shell of either system exactly the task's own words, and the rights the task has", () => {
  const SEED = 0x5c26, { rnd, pick, text } = chance(SEED), cases = [];
  const parts = ["a", "模型", " ", "'", "''", "’", "‘", "‚", "‛", '"', "$HOME", "$(id)", "`id`", ";", "&", "|", "\\", "#", "*", "~", "%PATH%", "\n", "-"];
  /** The words PowerShell reads: it takes each of five signs for a quote, and two of them for one in the text. */
  function powershell(line) {
    const words = [], quote = "'‘’‚‛";
    assert.ok(line.startsWith("& "), line);
    for (let i = 2; i < line.length; i++) {
      assert.ok(quote.includes(line[i]), `${line}: something outside of quotes at ${i}`);
      let word = "";
      for (i++; ; i++) { assert.ok(i < line.length, `${line}: no end`); if (quote.includes(line[i]) && !quote.includes(line[++i] ?? " ")) break; word += line[i]; }
      words.push(word);
      assert.ok(i >= line.length || line[i] === " ", `${line}: words run together at ${i}`);
    }
    return words;
  }
  for (let i = 0; i < 400; i++) {
    const job = { agent: pick(["claude", "antigravity", "codex", "opencode", "pi"]), sessionId: `ses_${i}${text(parts, 2)}`, model: rnd() < 0.7 ? `m${text(parts, 5)}`.trim() : "", reasoningEffort: pick(["", "high", "max"]), cwd: `/work/${text(parts, 6)}`, yolo: pick([true, false]) };
    const what = `seed ${SEED}, case ${i}: ${JSON.stringify(job)}`, win = buildInteractiveResumeArgv(job, { platform: pick(["windows", "win32"]) }), mac = buildInteractiveResumeArgv(job, { platform: "macos" });
    assert.deepEqual([win.slice(0, -1), mac.slice(0, 2)], [["powershell.exe", "-NoExit", "-Command"], ["/bin/zsh", "-ilc"]], what);
    const words = powershell(win.at(-1));
    assert.ok(words.includes(job.sessionId), what);
    if (job.model) assert.ok(words.some((w) => w === job.model || (job.agent === "opencode" && w === `${job.model}#${job.reasoningEffort}`)), what);
    if (job.agent === "opencode") assert.ok(words.includes(job.cwd), what);
    if (["claude", "antigravity", "codex"].includes(job.agent)) assert.equal(words.some((w) => w.startsWith("--dangerously-")), job.yolo, `${what}: the rights`);
    cases.push({ what, words, line: mac[2].slice(0, mac[2].lastIndexOf("; exec /bin/zsh -il")) });
  }
  // The same words, as a real shell takes them.
  const r = spawnSync("/bin/sh", ["-c", `f() { printf '%s\\0' "$@"; printf '\\001\\0'; }\n${cases.map((c) => `f ${c.line}`).join("\n")}`], { encoding: "utf8" });
  const got = r.stdout.split("\x01\0").map((x) => x.split("\0").slice(0, -1));
  cases.forEach((c, i) => assert.deepEqual(got[i], c.words, c.what));
});

test("SC27: the CLIs offered are the ones that are on this computer, wherever they were installed, also when Herdr was started from the Dock", async (t) => {
  const SEED = 0x5c27, { rnd, pick, some, int } = chance(SEED), CLIS = ["claude", "codex", "agy", "pi", "opencode", "gemini"], dir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (file) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 }); };
  const everywhere = CLIS.filter((c) => ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].some((d) => fs.existsSync(`${d}/${c}`))); // this computer has them for every home
  const seen = { nvm: 0, windows: 0 };
  for (let i = 0; i < 25; i++) {
    const home = path.join(dir, `home ${i}`), version = `${18 + int(8)}.${int(20)}.${int(9)}`, here = some(CLIS), other = `${version.split(".")[0]}.99.0`;
    fs.mkdirSync(home);
    // nvm puts what `npm -g` installs beside its own Node, and only the version named as the default is on the PATH of a shell.
    const nvm = rnd() < 0.5 ? path.join(home, ".nvm") : path.join(home, "my nvm"), env = { HOME: home, PATH: "/usr/bin:/bin", ...(nvm.endsWith("my nvm") && { NVM_DIR: nvm }) };
    put(path.join(nvm, `versions/node/v${version}/bin/node`)); put(path.join(nvm, `versions/node/v${other}/bin/node`));
    fs.mkdirSync(path.join(nvm, "alias"), { recursive: true });
    fs.writeFileSync(path.join(nvm, "alias/default"), `${pick(["", "v"])}${version}\n`);
    for (const c of here) { const at = pick(["nvm", ".local/bin", ".bun/bin", ".cargo/bin"]); put(at === "nvm" ? path.join(nvm, `versions/node/v${version}/bin`, c) : path.join(home, at, c)); if (at === "nvm") seen.nvm++; }
    const hidden = pick(CLIS); put(path.join(nvm, `versions/node/v${other}/bin`, hidden));
    const exec = async (bin, args, opts) => { const r = spawnSync(bin, args, { cwd: opts.cwd, env, encoding: "utf8" }); return { code: r.status, stdout: r.stdout }; };
    const want = CLIS.filter((c) => here.includes(c) || everywhere.includes(c)), what = `seed ${SEED}, case ${i}: ${here} in ${home}`;
    const { installedTools } = await probeLocalModelEnv({ homeDir: home, exec, readFile: fs.promises.readFile, force: true });
    assert.deepEqual([...installedTools].sort(), (want.length ? want : ["claude", "codex"]).sort(), what);
    // Windows has no sh.
    const windows = async (bin, [name]) => { if (bin !== "where.exe") throw new Error(`${bin}: not found`); return here.includes(name) ? { code: 0, stdout: `C:\\npm\\${name}.cmd\r\n` } : { code: 1, stdout: "" }; };
    const win = await probeLocalModelEnv({ homeDir: pick(["C:\\Home\\a", "D:/Home/a"]) + i, exec: windows, readFile: async () => { throw new Error("no file"); }, force: true });
    assert.deepEqual([...win.installedTools].sort(), (here.length ? [...here] : ["claude", "codex"]).sort(), `${what}, on Windows`);
    seen.windows++;
  }
  assert.ok(seen.nvm > 5, JSON.stringify(seen));
});

test("SC28: on Windows a command goes to PowerShell as it was written, and nowhere else", (t) => {
  const SEED = 0x5c28, { text } = chance(SEED), was = Object.getOwnPropertyDescriptor(process, "platform");
  t.after(() => Object.defineProperty(process, "platform", was));
  for (const platform of ["win32", "darwin", "linux"]) for (let i = 0; i < 100; i++) {
    Object.defineProperty(process, "platform", { ...was, value: platform });
    const prompt = `dir${text([" ", "'", '"', "$env:A", ";", "|", "看", "\n", "%A%", "-"], 8)}.`, what = `seed ${SEED}, ${platform}, case ${i}: ${JSON.stringify(prompt)}`, { bin, args } = buildRunSpec({ agent: "shell", prompt });
    if (platform !== "win32") { assert.deepEqual([bin, args], ["sh", ["-c", prompt]], what); continue; }
    assert.equal(bin, "powershell.exe", what);
    assert.equal(args[args.length - 2], "-Command", what);
    assert.ok(args.at(-1).endsWith(`; ${prompt}`), what);
  }
});

test("SC29: of a list in a schedule the first wrong value is shown as it was written, so that a text is told from a number", () => {
  const SEED = 0x5c29, rnd = mulberry32(SEED), int = (n) => Math.floor(rnd() * n), pick = (list) => list[int(list.length)];
  const time = () => `${String(int(24)).padStart(2, "0")}:${String(int(60)).padStart(2, "0")}`;
  const lists = { times: ["时刻", time], daysOfWeek: ["星期", () => int(7)], daysOfMonth: ["日期", () => 1 + int(31)] };
  for (let i = 0; i < 400; i++) {
    const field = pick(Object.keys(lists)), [what, good] = lists[field], list = Array.from({ length: int(4) }, good);
    const wrong = () => pick([String(good()) + (field === "times" ? "x" : ""), field === "times" ? int(2400) : `${1 + int(6)}`, 99, -1 - int(9), 1.5, "", "25:61", true, null, { a: int(9) }, [good()], '"', "\\"]);
    const bad = wrong(), at = int(list.length + 1);
    list.splice(at, 0, bad, ...(rnd() < 0.3 ? [wrong()] : []));
    const said = validateSchedule({ mode: "times", times: ["09:00"], daysOfWeek: [1], [field]: list });
    assert.ok(said?.startsWith(`无效${what}：${JSON.stringify(bad)}，`), `seed ${SEED}, case ${i}: ${field} ${JSON.stringify(list)}: ${said}`);
  }
});
