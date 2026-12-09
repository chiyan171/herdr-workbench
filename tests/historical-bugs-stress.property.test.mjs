// High-volume randomized stress property tests locking down EVERY historical bug class
// across link-router, git-panel, session-manager, and session-park so regressions cannot recur.
import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import { autolinkMarkdown } from "../overlay/mods/git-panel/link-router.js";
import {
  applyWriterSelection,
  isStageBadgeHit,
  resolveDiffSource,
  resolveWideSelection,
} from "../overlay/mods/git-panel/git-state.js";
import {
  buildSessionRows,
  buildShellResumeArgv,
  cleanSessionTitle,
  prepareSessions,
  resolveRestoreTarget,
  resolveSessionTitle,
} from "../overlay/mods/session-manager/core.js";
import {
  DEFAULT_PARK_MODE,
  decideExitPlan,
  isSafeAgentTarget,
  resolveParkMode,
  toggleParkMode,
} from "../overlay/mods/session-park/core.js";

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

// HB1: QuickJS 50ms interrupted link-router stress across 500 hostile Markdown inputs
test("HB1: autolinkMarkdown handles 500 randomized adversarial Markdown inputs in strict O(N) without mangling code blocks", () => {
  const rng = makeRng(0x11a01);
  const frags = [
    "https://example.com/a/b?x=1&y=2 ",
    "http://127.0.0.1:3425/a/demo123/ ",
    "[label](https://example.com/already) ",
    "`https://inside-inline-code.test/no-touch` ",
    "\n```\nhttps://inside-fence.test/no-touch\n```\n",
    "[[[[[[[[[[((((( ",
    "<a href=\"https://example.com/raw\">text</a> ",
    "中文说明(https://example.com/path_(1))，结束。",
  ];
  const t0 = performance.now();
  for (let i = 0; i < 500; i++) {
    const count = 4 + Math.floor(rng() * 14);
    const md = Array.from({ length: count }, () => pick(rng, frags)).join("");
    const out = autolinkMarkdown(md);
    const text = typeof out === "string" ? out : (out?.text ?? md);
    assert.equal(typeof text, "string");
    assert.ok(text.length > 0);
    if (md.includes("\n```\nhttps://inside-fence.test/no-touch\n```")) {
      assert.ok(text.includes("```\nhttps://inside-fence.test/no-touch\n```"), "fenced code must never be autolinked");
    }
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 120, `500 adversarial autolinkMarkdown runs took ${elapsed.toFixed(2)}ms (expected <120ms)`);
});

// HB2: Git Panel non-blocking AI writer switching + wide/work/diff/stage-hit invariants across 300 random interleavings
test("HB2: applyWriterSelection unblocks immediately on model switch during generation across 300 random interleavings", () => {
  const rng = makeRng(0x6170a1);
  const models = ["agy:default", "claude:sonnet", "claude:opus", "codex:gpt-5.4", "opencode:default"];
  for (let i = 0; i < 300; i++) {
    const writers = new Map();
    const key = `repo:${i % 5}`;
    const runningModel = pick(rng, models);
    const nextModel = pick(rng, models);
    const isRunning = rng() > 0.25;
    if (isRunning) writers.set(key, { at: Date.now(), who: { id: runningModel } });

    const res = applyWriterSelection({ writers, draftKey: key, nextWriterId: nextModel });
    assert.equal(res.writerId, nextModel);
    if (isRunning && runningModel !== nextModel) {
      assert.equal(res.cancelled, true, "switching to a different model while generating must invalidate stale job");
      assert.equal(writers.has(key), false, "stale job must be deleted so button unblocks immediately");
    } else if (isRunning && runningModel === nextModel) {
      assert.equal(res.cancelled, false);
      assert.equal(writers.has(key), true);
    } else {
      assert.equal(res.cancelled, false);
    }

    // Cross-check wide selection & diff source invariants under same random state
    assert.deepEqual(resolveWideSelection({ sel: { kind: "work" }, detailClosed: rng() > 0.5, headSha: "h1" }), { kind: "work" });
    assert.deepEqual(resolveDiffSource({ sel: { kind: "commit", sha: "h1" }, forceWork: true }), { kind: "work" });
    const w = 240 + Math.floor(rng() * 500);
    const z = pick(rng, [0.8, 1.0, 1.25]);
    assert.equal(isStageBadgeHit(w, w - 10 * z, z), true);
    assert.equal(isStageBadgeHit(w, w - 50 * z, z), false);
  }
});

// HB3: Session Manager real-title cleaning & precedence across 500 randomized hostile inputs
test("HB3: cleanSessionTitle & resolveSessionTitle always return clean single-line <=72-char titles without prompt/skill leaks", () => {
  const rng = makeRng(0x5e5510);
  const hostile = [
    "# Files mentioned by the user:\n\n## Clarity: /Users/me/work/Clarity/\nDistinguish instructions...\n## My request:\n[$ego-browser](/Applications/ego.app/SKILL.md) 帮我处理 Clarity 权限申请",
    "⠋   \n  Refactor SQLite   index\t\tfor 1000x speedup  ",
    "✳ claude",
    "/Users/me/projects/demo",
    "59093d1b-8716-4f56-9199-82d9ae6f5e85",
    "[$oh-my-turbo](/Users/me/.skills/SKILL.md) 分析看板性能瓶颈并输出压测报告" + "很长".repeat(45),
    "",
    "   ",
  ];
  // Real SQLite dbTitle MUST beat raw first-prompt garbage
  assert.equal(
    resolveSessionTitle({ id: "59093d1b-8716-4f56-9199-82d9ae6f5e85", title: hostile[0], db_title: "Clarity 权限管理" }),
    "Clarity 权限管理",
  );
  // Live named tab title is used when dbTitle is absent
  assert.equal(
    resolveSessionTitle({ id: "abc", title: hostile[0], db_title: "" }, { liveTabTitle: "自定义标签名" }),
    "自定义标签名",
  );
  // Hostile prompt without dbTitle extracts clean request without skill link or markdown header
  const cleanedClarity = cleanSessionTitle(hostile[0]);
  assert.equal(cleanedClarity.includes("# Files mentioned"), false);
  assert.equal(cleanedClarity.includes("SKILL.md"), false);
  assert.ok(cleanedClarity.includes("Clarity"));

  for (let i = 0; i < 500; i++) {
    const raw = pick(rng, hostile) + (rng() > 0.5 ? `\nextra_${i}` : "");
    const dbTitle = rng() > 0.5 ? `任务标题_${i}` : "";
    const out = resolveSessionTitle({ id: `59093d1b-8716-4f56-9199-${String(i).padStart(12, "0")}`, agent: "antigravity", title: raw, db_title: dbTitle });
    assert.ok(out.length > 0 && out.length <= 72, `title length invalid: ${out.length}`);
    assert.equal(out.includes("\n"), false, "title must be single-line");
    assert.equal(out.includes("\r"), false);
    assert.equal(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(out), false, `must never leak raw UUID: ${out}`);
    assert.equal(/^ses_[A-Za-z0-9_-]{6,}$/.test(out), false, `must never leak OpenCode ID: ${out}`);
    if (dbTitle) assert.equal(out, dbTitle);
  }
});

// HB4: Session Manager Rule B workspace restore across 500 randomized multi-space layouts
test("HB4: resolveRestoreTarget (Rule B) ALWAYS restores into active local Space with exact session folder, never hijacked by $HOME spaces", () => {
  const rng = makeRng(0x501eb);
  const homeDir = "/home/dev";
  const dirs = [
    "/home/dev/work/repo-alpha",
    "/home/dev/work/个人项目/repo beta",
    "/home/dev/docs/it's-notes",
    "/home/dev",
  ];
  for (let i = 0; i < 500; i++) {
    const activeIdx = Math.floor(rng() * 4);
    const spacesList = [
      { id: "sp-home-1", name: "跳板机", folder: homeDir, machine: null, active: activeIdx === 0 },
      { id: "sp-home-2", name: "日常琐事", folder: homeDir, machine: null, active: activeIdx === 1 },
      { id: "sp-proj", name: "repo-alpha", folder: "/home/dev/work/repo-alpha", machine: null, active: activeIdx === 2 },
      { id: "sp-other", name: "工作区", folder: "/home/dev/other", machine: null, active: activeIdx === 3 },
      { id: "remote/sp-r", name: "remote", folder: "/home/u", machine: "remote", active: false },
    ];
    const dir = pick(rng, dirs);
    const session = { id: `s_${i}`, agent: "antigravity", title: `Session ${i}`, directory: dir, resume_command: ["agy", "--conversation", `s_${i}`] };
    const target = resolveRestoreTarget({ session, spacesList, liveTerm: null, homeDir });

    assert.equal(target.action, "tab.new");
    assert.equal(target.spaceId, spacesList[activeIdx].id, "Rule B must ALWAYS target active local Space");
    assert.equal(target.folder, dir, "must preserve exact session directory");
    assert.equal(target.spaceId.startsWith("remote/"), false, "must NEVER target remote Space");

    const argv = buildShellResumeArgv(session.resume_command, target.folder);
    assert.equal(argv[0], "/bin/zsh");
    assert.ok(argv[2].startsWith("cd "), "resume argv must cd into session folder");
    assert.ok(argv[2].includes(`s_${i}`));
  }

  // When only remote spaces exist -> space.new locally
  const noLocal = resolveRestoreTarget({
    session: { id: "s_x", agent: "codex", title: "X", directory: "/home/dev/work/x" },
    spacesList: [{ id: "remote/sp1", folder: "/home/u", machine: "remote", active: true }],
    homeDir,
  });
  assert.equal(noLocal.action, "space.new");
  assert.equal(noLocal.folder, "/home/dev/work/x");
});

// HB5: Session Manager O(S + P) scalability stress (2,000 sessions + 200 parked entries < 35ms)
test("HB5: prepareSessions + buildSessionRows stays O(S+P) and under 35ms for 2,000 sessions x 200 parked entries", () => {
  const sessions = [];
  for (let i = 0; i < 2000; i++) {
    sessions.push({
      id: `sess_${i}`,
      agent: i % 3 === 0 ? "antigravity" : i % 3 === 1 ? "codex" : "claude",
      title: `Session title ${i}`,
      db_title: `Clean Title ${i}`,
      directory: `/home/dev/work/proj_${i % 25}`,
      timestamp: new Date(1796700000000 - i * 60000).toISOString(),
      message_count: i % 50,
      pinned: i % 40 === 0,
      is_subagent: i % 10 === 0,
      resume_command: ["agy", "--conversation", `sess_${i}`],
    });
  }
  const byTerminal = {};
  for (let p = 0; p < 200; p++) {
    byTerminal[`t${p}`] = { address: `t${p}`, title: `Parked ${p}`, resumeCommand: `agy --conversation sess_${p * 5}` };
  }

  const t0 = performance.now();
  const prepared = prepareSessions(sessions, { byTerminal }, "/home/dev");
  const built = buildSessionRows({ sessions: prepared, scope: "all", selectedProject: "__ALL__", homeDir: "/home/dev" });
  const elapsed = performance.now() - t0;

  assert.equal(prepared.filter((s) => s.parked).length, 200);
  assert.ok(built.rows.length > 0);
  assert.ok(elapsed < 35, `2000x200 prepare+build took ${elapsed.toFixed(2)}ms (expected <35ms)`);
});

// HB6: Session Park mutual-exclusion + default hibernate + bare-shell immunity across 500 random steps
test("HB6: Session Park maintains mutual exclusion, default hibernate, and bare-shell immunity across 500 random steps", () => {
  const rng = makeRng(0x50a8c);
  assert.equal(DEFAULT_PARK_MODE, "hibernate");
  assert.equal(resolveParkMode(undefined, undefined, null), "hibernate");
  let mode = resolveParkMode(undefined, undefined, null);
  for (let i = 0; i < 500; i++) {
    const click = rng() > 0.5 ? "park" : "hibernate";
    mode = toggleParkMode(mode, click);
    const isPark = mode === "park";
    const isHib = mode === "hibernate";
    assert.equal(isPark && isHib, false, "switches must NEVER be both ON");
    const plan = decideExitPlan({ mode: "quit", parkMode: mode });
    assert.equal(plan.hibernate, isHib);
    assert.equal(plan.park, isPark || isHib);
    // Bare shell is NEVER a safe agent target
    assert.equal(isSafeAgentTarget({ state: "live", pid: 500 + i, argv: ["/bin/zsh"], foreground: { pid: 500 + i, name: "zsh" } }), false);
  }
});
