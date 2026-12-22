import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RANK,
  SORTS,
  buildAgentGroups,
  detectBackgroundFinishAddresses,
  isSectionOpen,
  isSpaceGroupedMode,
  normalizeSortMode,
  resolveAutoUnfoldGroup,
  resolveAutoUnfoldTargets,
  resolveSortMeta,
  toggleSectionOpen,
} from "../overlay/mods/mark-agents-unread/sort-core.js";
import {
  AGENT_FOLD_KEY, AGENT_VISIBLE_LIMIT, agentLabel, cleanAgentFold, isSpaceAgentsFolded,
  setAgentFold, setAllAgentFold, sortSpaceAgents, spaceAgentView,
} from "../overlay/mods/spaces-sidebar/space-agents.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");

function makeAgent(overrides = {}) {
  return {
    address: "t1",
    space: "s1",
    space_name: "atlas",
    status: "idle",
    pinned: false,
    seq: 1,
    ...overrides,
  };
}

test("AS1: sort mode normalization preserves all 4 modes and safely falls back to active-priority on invalid values", () => {
  assert.deepEqual(SORTS.map((s) => s.id), ["priority", "grouped", "space-priority", "active-priority"]);
  assert.equal(SORTS[2].label, "Grouped by space · Priority");
  assert.equal(SORTS[3].label, "Active · Priority");
  assert.equal(normalizeSortMode("priority"), "priority");
  assert.equal(normalizeSortMode("grouped"), "grouped");
  assert.equal(normalizeSortMode("space-priority"), "space-priority");
  assert.equal(normalizeSortMode("active-priority"), "active-priority");
  assert.equal(normalizeSortMode("bogus"), "active-priority");
  assert.equal(normalizeSortMode(null), "active-priority");
  assert.equal(isSpaceGroupedMode("priority"), false);
  assert.equal(isSpaceGroupedMode("grouped"), true);
  assert.equal(isSpaceGroupedMode("space-priority"), true);
  assert.equal(isSpaceGroupedMode("active-priority"), false);
  assert.equal(resolveSortMeta("space-priority").id, "space-priority");
  assert.equal(resolveSortMeta("active-priority").id, "active-priority");
});

test("AS2: space-priority groups strictly by space ID first (keeping same-named cross-machine spaces separate) and sorts inner members by priority", () => {
  const sinceMap = new Map([
    ["t-idle-old", 1000],
    ["t-idle-new", 5000],
    ["t-work", 3000],
    ["t-done", 2000],
    ["t-blocked", 1500],
    ["remote-a/t-work", 4000],
    ["remote-a/t-idle", 9000],
  ]);
  const list = [
    makeAgent({ address: "t-idle-old", space: "s1", space_name: "atlas", status: "idle", seq: 1 }),
    makeAgent({ address: "t-work", space: "s1", space_name: "atlas", status: "working", seq: 2 }),
    makeAgent({ address: "remote-a/t-idle", space: "remote-a/s1", space_name: "atlas", status: "idle", seq: 3 }),
    makeAgent({ address: "t-done", space: "s1", space_name: "atlas", status: "done", seq: 4 }),
    makeAgent({ address: "t-idle-new", space: "s1", space_name: "atlas", status: "idle", seq: 5 }),
    makeAgent({ address: "remote-a/t-work", space: "remote-a/s1", space_name: "atlas", status: "working", seq: 6 }),
    makeAgent({ address: "t-blocked", space: "s1", space_name: "atlas", status: "blocked", seq: 7 }),
  ];

  const res = buildAgentGroups(list, {
    mode: "space-priority",
    rankOf: (a) => RANK[a.status] ?? 0,
    sinceOf: (a) => sinceMap.get(a.address) ?? 0,
  });

  // Never splits s1 into multiple headers, and never merges local s1 with remote-a/s1 even with identical space_name!
  assert.deepEqual(res.groups.map((g) => g.id), ["sp-s1", "sp-remote-a/s1"]);
  assert.deepEqual(
    res.groups[0].members.map((a) => a.address),
    ["t-blocked", "t-done", "t-work", "t-idle-new", "t-idle-old"],
  );
  assert.deepEqual(
    res.groups[1].members.map((a) => a.address),
    ["remote-a/t-work", "remote-a/t-idle"],
  );
  // Visual order & agentOrder match 1:1
  assert.deepEqual(res.agentOrder, [
    "t-blocked", "t-done", "t-work", "t-idle-new", "t-idle-old",
    "remote-a/t-work", "remote-a/t-idle",
  ]);
});

test("AS3: sub-agent urgency propagates to both inner space sort AND folded space header topStatus", () => {
  // Parent t-parent-with-blocked-kid is idle itself, but has a blocked sub-agent (urgency=4).
  const urgencyMap = new Map([
    ["t-working", 2],
    ["t-parent-with-blocked-kid", 4],
    ["t-done", 3],
  ]);
  const list = [
    makeAgent({ address: "t-working", space: "s1", status: "working", seq: 10 }),
    makeAgent({ address: "t-done", space: "s1", status: "done", seq: 20 }),
    makeAgent({ address: "t-parent-with-blocked-kid", space: "s1", status: "idle", seq: 5 }),
  ];

  const res = buildAgentGroups(list, {
    mode: "space-priority",
    rankOf: (a) => urgencyMap.get(a.address) ?? RANK[a.status],
    sinceOf: () => 100,
  });

  assert.equal(res.groups.length, 1);
  assert.deepEqual(
    res.groups[0].members.map((a) => a.address),
    ["t-parent-with-blocked-kid", "t-done", "t-working"],
  );
  // Folded header badge MUST reflect blocked (from sub-agent urgency), not just parent's own idle/done status!
  assert.equal(res.groups[0].topRank, 4);
  assert.equal(res.groups[0].topStatus, "blocked");
});

test("AS4: Pinned stays top, deduplicates pinned sub-agents, and preserves complete agentOrder across folded groups", () => {
  const list = [
    makeAgent({ address: "t-pin-idle", space: "s1", status: "idle", pinned: true, seq: 1 }),
    makeAgent({ address: "t-pin-blocked", space: "s2", status: "blocked", pinned: true, seq: 2 }),
    // Defensive duplicate (e.g., pinned sub-agent)
    makeAgent({ address: "t-pin-blocked", space: "s2", status: "blocked", pinned: true, seq: 2 }),
    makeAgent({ address: "t-a", space: "s1", status: "idle", seq: 3 }),
    makeAgent({ address: "t-b", space: "s1", status: "done", seq: 4 }),
    makeAgent({ address: "t-c", space: "s2", status: "working", seq: 5 }),
  ];

  const res = buildAgentGroups(list, {
    mode: "space-priority",
    rankOf: (a) => RANK[a.status],
    sinceOf: () => 1000,
  });

  assert.deepEqual(res.groups.map((g) => g.id), ["pinned", "sp-s1", "sp-s2"]);
  // Pins are grouped by scope (sidebar order; first seen without one), priority inside a scope.
  assert.deepEqual(res.groups[0].members.map((a) => a.address), ["t-pin-idle", "t-pin-blocked"]);
  assert.deepEqual(res.groups[0].scopes.map((sc) => sc.space), ["s1", "s2"]);
  assert.deepEqual(res.agentOrder, ["t-pin-idle", "t-pin-blocked", "t-b", "t-a", "t-c"]);
  const ordered = buildAgentGroups(list, { mode: "space-priority", rankOf: (a) => RANK[a.status], sinceOf: () => 1000, scopeOrder: new Map([["s2", 0], ["s1", 1]]) });
  assert.deepEqual(ordered.groups[0].members.map((a) => a.address), ["t-pin-blocked", "t-pin-idle"], "sidebar order wins over first seen");
  assert.equal(new Set(res.agentOrder).size, res.agentOrder.length);
});

test("AS5: resolveAutoUnfoldGroup unfolds folded groups only on focus transition and never fights manual fold", () => {
  const { groups } = buildAgentGroups([
    makeAgent({ address: "t1", space: "s1", status: "working" }),
    makeAgent({ address: "t2", space: "s2", status: "idle" }),
  ], { mode: "space-priority" });

  const folded = new Set(["sp-s2"]);
  // Keyboard navigation transitions focus from t1 -> t2 inside folded sp-s2
  assert.deepEqual(resolveAutoUnfoldGroup(groups, "t2", "t1", folded, false), { kind: "group", id: "sp-s2" });
  // User already focused on t2 manually folds sp-s2: focus didn't change -> DO NOT force reopen!
  assert.equal(resolveAutoUnfoldGroup(groups, "t2", "t2", folded, false), null);

  // Priority mode Idle section auto-unfold on transition
  const prio = buildAgentGroups([
    makeAgent({ address: "t1", space: "s1", status: "working" }),
    makeAgent({ address: "t2", space: "s2", status: "idle" }),
  ], { mode: "priority" });
  assert.deepEqual(resolveAutoUnfoldGroup(prio.groups, "t2", "t1", new Set(), false), { kind: "idle", id: "sec-1" });
  assert.equal(resolveAutoUnfoldGroup(prio.groups, "t2", "t1", new Set(), true), null);
});

test("AS6: 100-agent deterministic fuzz & source wiring contract", () => {
  const statuses = ["blocked", "done", "working", "idle"];
  const agents = [];
  for (let i = 0; i < 100; i++) {
    const machine = i % 3 === 0 ? "" : `node-${i % 3}/`;
    const spIdx = i % 12;
    agents.push(makeAgent({
      address: `${machine}t${i}`,
      space: `${machine}sp${spIdx}`,
      space_name: `proj-${spIdx % 4}`,
      status: statuses[(i * 7) % statuses.length],
      pinned: i % 19 === 0,
      seq: i,
    }));
  }
  const r1 = buildAgentGroups(agents, { mode: "space-priority", sinceOf: (a) => a.seq * 10 });
  const r2 = buildAgentGroups(agents, { mode: "space-priority", sinceOf: (a) => a.seq * 10 });
  assert.deepEqual(r1.agentOrder, r2.agentOrder);
  assert.equal(r1.agentOrder.length, 100);
  // Every non-pinned space group is internally monotonically non-increasing by rank
  for (const g of r1.groups) {
    if (g.id === "pinned") continue;
    for (let i = 1; i < g.members.length; i++) {
      assert.ok(RANK[g.members[i - 1].status] >= RANK[g.members[i].status]);
    }
  }

  // Verify wiring in mark-agents-unread & minimal compat in side-names
  const mainSrc = fs.readFileSync(path.join(REPO, "overlay/mods/mark-agents-unread/main.js"), "utf8");
  assert.match(mainSrc, /buildAgentGroups/);
  assert.match(mainSrc, /resolveAutoUnfoldTargets/);
  assert.match(mainSrc, /g\.topStatus/);
  assert.match(mainSrc, /g\.showSubSections/);
  assert.match(mainSrc, /spaceSummary/);
  assert.match(mainSrc, /subHeader/);
  assert.match(mainSrc, /\.rounded\(10\)/);
  assert.doesNotMatch(mainSrc, /height:\s*140/);
  const sideAgentsSrc = fs.readFileSync(path.join(REPO, "overlay/mods/side-names/agents.js"), "utf8");
  assert.match(sideAgentsSrc, /space-priority/);
});

test("AS7: space-priority builds adaptive status sub-sections only for active spaces and preserves sub-agent urgency", () => {
  const urgencyMap = new Map([
    ["t-parent-blocked-kid", 4], // idle parent with blocked sub-agent -> counts as Needs you
  ]);
  const list = [
    makeAgent({ address: "t-pin", space: "s1", status: "working", pinned: true, seq: 1 }),
    makeAgent({ address: "t-done", space: "s1", status: "done", seq: 2 }),
    makeAgent({ address: "t-work", space: "s1", status: "working", seq: 3 }),
    makeAgent({ address: "t-idle-1", space: "s1", status: "idle", seq: 4 }),
    makeAgent({ address: "t-parent-blocked-kid", space: "s1", status: "idle", seq: 5 }),
    makeAgent({ address: "t-s2-idle-a", space: "s2", space_name: "jump", status: "idle", seq: 6 }),
    makeAgent({ address: "t-s2-idle-b", space: "s2", space_name: "jump", status: "idle", seq: 7 }),
  ];

  const sp = buildAgentGroups(list, {
    mode: "space-priority",
    rankOf: (a) => urgencyMap.get(a.address) ?? RANK[a.status],
    sinceOf: (a) => a.seq * 100,
  });

  const [pinned, g1, g2] = sp.groups;
  assert.equal(pinned.id, "pinned");
  assert.equal(pinned.showSubSections, false);

  // Active space s1: adaptive sub-sections enabled, ordered Needs you > Done > Working > Idle
  // Only Idle sub-section is defaultFolded; Needs you / Done / Working start expanded
  assert.equal(g1.id, "sp-s1");
  assert.equal(g1.hasActive, true);
  assert.equal(g1.showSubSections, true);
  assert.equal(g1.defaultFolded, false);
  assert.deepEqual(g1.statusCounts, { blocked: 1, done: 1, working: 1, idle: 1 });
  assert.deepEqual(
    g1.subSections.map((s) => ({ id: s.id, label: s.label, status: s.status, count: s.members.length, defaultFolded: s.defaultFolded })),
    [
      { id: "sp-s1::sec-4", label: "Needs you", status: "blocked", count: 1, defaultFolded: false },
      { id: "sp-s1::sec-3", label: "Done", status: "done", count: 1, defaultFolded: false },
      { id: "sp-s1::sec-2", label: "Working", status: "working", count: 1, defaultFolded: false },
      { id: "sp-s1::sec-1", label: "Idle", status: "idle", count: 1, defaultFolded: true },
    ],
  );
  assert.equal(g1.subSections[0].members[0].address, "t-parent-blocked-kid");

  // All-idle space s2: collapsed by default (defaultFolded=true), no redundant Idle sub-section header
  assert.equal(g2.id, "sp-s2");
  assert.equal(g2.hasActive, false);
  assert.equal(g2.showSubSections, false);
  assert.equal(g2.defaultFolded, true);
  assert.deepEqual(g2.statusCounts, { blocked: 0, done: 0, working: 0, idle: 2 });

  // Pinned stays expanded by default
  assert.equal(pinned.defaultFolded, false);

  // Pure "grouped" and "priority" modes never enable space sub-sections or space defaultFolded
  for (const mode of ["grouped", "priority"]) {
    const other = buildAgentGroups(list, { mode });
    for (const g of other.groups) {
      assert.equal(g.showSubSections, false);
      assert.equal(g.defaultFolded, false);
    }
  }
});

test("AS8: resolveAutoUnfoldTargets unfolds manually folded active sections but never auto-expands default-folded Idle in space-priority", () => {
  const { groups } = buildAgentGroups([
    makeAgent({ address: "t-work", space: "s1", status: "working", seq: 1 }),
    makeAgent({ address: "t-done", space: "s1", status: "done", seq: 2 }),
    makeAgent({ address: "t-idle", space: "s1", status: "idle", seq: 3 }),
    makeAgent({ address: "t-s2-idle", space: "s2", status: "idle", seq: 4 }),
  ], { mode: "space-priority" });

  // Manually folded outer active space + Working sub-section -> unfolds both on focus transition to t-work
  const foldedActive = new Set(["sp-s1", "sp-s1::sec-2"]);
  assert.deepEqual(
    resolveAutoUnfoldTargets(groups, "t-work", "t-done", foldedActive, false),
    { unfoldIdle: false, unfoldIds: ["sp-s1", "sp-s1::sec-2"] },
  );

  // Default-folded Idle sub-section inside active space -> NEVER auto-unfolds (even on focus transition or initial mount)
  assert.deepEqual(
    resolveAutoUnfoldTargets(groups, "t-idle", "t-work", new Set(), false),
    { unfoldIdle: false, unfoldIds: [] },
  );
  assert.deepEqual(
    resolveAutoUnfoldTargets(groups, "t-idle", null, new Set(), false),
    { unfoldIdle: false, unfoldIds: [] },
  );

  // Default-folded all-idle space -> NEVER auto-unfolds on focus transition
  assert.deepEqual(
    resolveAutoUnfoldTargets(groups, "t-s2-idle", "t-work", new Set(), false),
    { unfoldIdle: false, unfoldIds: [] },
  );

  // Focus unchanged (user manually folded while already focused on t-work) -> never fight user
  assert.deepEqual(
    resolveAutoUnfoldTargets(groups, "t-work", "t-work", foldedActive, false),
    { unfoldIdle: false, unfoldIds: [] },
  );
});

test("AS10: space-priority Idle collapse/expand state machine stays consistent across active <-> all-idle transitions", () => {
  const foldedSet = new Set();
  const idleExpandedSet = new Set();
  const ctx = { foldedSet, idleExpandedSet, idleOpen: false };

  const activeBuild = buildAgentGroups([
    makeAgent({ address: "t-blocked", space: "s1", status: "blocked", seq: 1 }),
    makeAgent({ address: "t-done", space: "s1", status: "done", seq: 2 }),
    makeAgent({ address: "t-work", space: "s1", status: "working", seq: 3 }),
    makeAgent({ address: "t-idle", space: "s1", status: "idle", seq: 4 }),
    makeAgent({ address: "t-s2-idle", space: "s2", status: "idle", seq: 5 }),
  ], { mode: "space-priority" });

  const [s1, s2] = activeBuild.groups;
  const [subBlocked, subDone, subWork, subIdle] = s1.subSections;

  // Default visibility: active space + Needs you / Done / Working open; Idle sub-section & all-idle space s2 collapsed
  assert.equal(isSectionOpen(s1, ctx), true);
  assert.equal(isSectionOpen(subBlocked, ctx), true);
  assert.equal(isSectionOpen(subDone, ctx), true);
  assert.equal(isSectionOpen(subWork, ctx), true);
  assert.equal(isSectionOpen(subIdle, ctx), false);
  assert.equal(isSectionOpen(s2, ctx), false);

  // Manual click expands Idle sub-section and all-idle space s2; second click collapses again
  toggleSectionOpen(subIdle, ctx);
  assert.equal(isSectionOpen(subIdle, ctx), true);
  toggleSectionOpen(subIdle, ctx);
  assert.equal(isSectionOpen(subIdle, ctx), false);

  toggleSectionOpen(s2, ctx);
  assert.equal(isSectionOpen(s2, ctx), true);

  // Dynamic transition: s2 becomes active (working) -> stays open seamlessly
  const s2Active = buildAgentGroups([
    makeAgent({ address: "t-s2-idle", space: "s2", status: "working", seq: 5 }),
  ], { mode: "space-priority" }).groups[0];
  assert.equal(s2Active.defaultFolded, false);
  assert.equal(isSectionOpen(s2Active, ctx), true);

  // User manually folds active s2 -> then s2 returns to all-idle -> MUST stay folded (no zombie reopen from stale idleExpandedSet)
  toggleSectionOpen(s2Active, ctx);
  assert.equal(isSectionOpen(s2Active, ctx), false);
  const s2IdleAgain = buildAgentGroups([
    makeAgent({ address: "t-s2-idle", space: "s2", status: "idle", seq: 5 }),
  ], { mode: "space-priority" }).groups[0];
  assert.equal(s2IdleAgain.defaultFolded, true);
  assert.equal(isSectionOpen(s2IdleAgain, ctx), false);

  // Priority mode Idle section still uses persisted idleOpen independently
  const prioIdle = buildAgentGroups([
    makeAgent({ address: "t-idle", space: "s1", status: "idle", seq: 1 }),
  ], { mode: "priority" }).groups[0];
  assert.equal(isSectionOpen(prioIdle, ctx), false);
  assert.deepEqual(toggleSectionOpen(prioIdle, ctx), { open: true, persistIdleOpen: true });
});

test("AS9: Option A auto-marks unfocused working->idle agents as Done while protecting focused, restarting, initial, and done->idle transitions", () => {
  const prev = new Map([
    ["t-bg-pi", "working"],      // background Pi/Codex finished directly to idle -> MUST mark Done!
    ["t-focused", "working"],    // user is actively viewing this pane -> MUST NOT mark Done
    ["t-restarting", "working"], // undergoing in-place restart -> MUST NOT mark Done
    ["t-was-done", "done"],      // native done cleared to idle -> MUST NOT re-mark Done
    ["t-already", "working"],    // already marked unread -> skip duplicate
  ]);
  const raw = [
    makeAgent({ address: "t-bg-pi", pane: "p1", status: "idle", focused: false }),
    makeAgent({ address: "t-focused", pane: "p2", status: "idle", focused: true }),
    makeAgent({ address: "t-restarting", pane: "p3", status: "idle", focused: false }),
    makeAgent({ address: "t-was-done", pane: "p4", status: "idle", focused: false }),
    makeAgent({ address: "t-initial", pane: "p5", status: "idle", focused: false }), // no prev entry
    makeAgent({ address: "t-already", pane: "p6", status: "idle", focused: false }),
  ];

  const toMark = detectBackgroundFinishAddresses(raw, prev, {
    focusedPane: "p2",
    focusedAgent: "t-focused",
    activeRestarts: new Set(["t-restarting"]),
    existingMarks: { "t-already": { left: true } },
  });
  assert.deepEqual(toMark, ["t-bg-pi"]);

  // Verify wiring in mark-agents-unread/main.js
  const mainSrc = fs.readFileSync(path.join(REPO, "overlay/mods/mark-agents-unread/main.js"), "utf8");
  assert.match(mainSrc, /detectBackgroundFinishAddresses/);
  assert.match(mainSrc, /_prevRawStatus/);
});

test("AS11: both grouped and space-priority float spaces by priority (Needs you > Done > Working > Idle), keep original order within same tier, and sort inner agents by priority", () => {
  const urgencyMap = new Map([
    ["t-s5-sub-blocked", 4], // idle parent with blocked sub-agent -> promotes space s5 to top tier (rank 4)
  ]);
  const sinceMap = new Map([
    ["t-s1-idle-a", 100],
    ["t-s2-work-old", 200],
    ["t-s2-idle-new", 900],
    ["t-s3-done", 300],
    ["t-s4-work-a", 400],
    ["t-s4-idle", 500],
    ["t-s5-sub-blocked", 150],
    ["t-s6-idle-b", 600],
    ["t-pin-idle", 100],
    ["t-pin-done", 200],
  ]);
  // Deliberately place idle spaces before working/done/blocked spaces to verify outer-space priority lift
  const list = [
    makeAgent({ address: "t-pin-idle", space: "s1", space_name: "idle-first", status: "idle", pinned: true, seq: 1 }),
    makeAgent({ address: "t-pin-done", space: "s3", space_name: "done-sp", status: "done", pinned: true, seq: 2 }),
    makeAgent({ address: "t-s1-idle-a", space: "s1", space_name: "idle-first", status: "idle", seq: 3 }),
    makeAgent({ address: "t-s2-idle-new", space: "s2", space_name: "work-first", status: "idle", seq: 4 }),
    makeAgent({ address: "t-s2-work-old", space: "s2", space_name: "work-first", status: "working", seq: 5 }),
    makeAgent({ address: "t-s3-done", space: "s3", space_name: "done-sp", status: "done", seq: 6 }),
    makeAgent({ address: "t-s4-idle", space: "s4", space_name: "work-second", status: "idle", seq: 7 }),
    makeAgent({ address: "t-s4-work-a", space: "s4", space_name: "work-second", status: "working", seq: 8 }),
    makeAgent({ address: "t-s5-sub-blocked", space: "s5", space_name: "sub-blocked-sp", status: "idle", seq: 9 }),
    makeAgent({ address: "t-s6-idle-b", space: "s6", space_name: "idle-second", status: "idle", seq: 10 }),
  ];

  for (const mode of ["grouped", "space-priority"]) {
    const res = buildAgentGroups(list, {
      mode,
      rankOf: (a) => urgencyMap.get(a.address) ?? RANK[a.status],
      sinceOf: (a) => sinceMap.get(a.address) ?? 0,
    });

    // Expected outer group order:
    //   pinned (by scope, first seen without a sidebar order: s1 then s3)
    //   sp-s5  (rank 4 via sub-agent blocked)
    //   sp-s3  (rank 3 done)
    //   sp-s2  (rank 2 working, original order 1 before s4)
    //   sp-s4  (rank 2 working, original order 3 after s2)
    //   sp-s1  (rank 1 idle, original order 0 before s6)
    //   sp-s6  (rank 1 idle, original order 5 after s1)
    assert.deepEqual(
      res.groups.map((g) => g.id),
      ["pinned", "sp-s5", "sp-s3", "sp-s2", "sp-s4", "sp-s1", "sp-s6"],
      `outer space order mismatch in mode=${mode}`,
    );
    assert.deepEqual(res.groups[0].members.map((a) => a.address), ["t-pin-idle", "t-pin-done"]);
    // Inner members inside s2 and s4 MUST sort working before idle even when idle has newer sinceOf
    assert.deepEqual(res.groups[3].members.map((a) => a.address), ["t-s2-work-old", "t-s2-idle-new"]);
    assert.deepEqual(res.groups[4].members.map((a) => a.address), ["t-s4-work-a", "t-s4-idle"]);
    // agentOrder matches visual order 1:1
    assert.deepEqual(res.agentOrder, [
      "t-pin-idle", "t-pin-done",
      "t-s5-sub-blocked",
      "t-s3-done",
      "t-s2-work-old", "t-s2-idle-new",
      "t-s4-work-a", "t-s4-idle",
      "t-s1-idle-a",
      "t-s6-idle-b",
    ]);

    // Mode distinction preserved: grouped stays flat & open; space-priority keeps adaptive sub-sections & folds all-idle spaces
    if (mode === "grouped") {
      for (const g of res.groups) {
        assert.equal(g.showSubSections, false);
        assert.equal(g.defaultFolded, false);
      }
    } else {
      assert.equal(res.groups[1].defaultFolded, false); // sp-s5 active
      assert.equal(res.groups[1].showSubSections, true);
      assert.equal(res.groups[5].defaultFolded, true);  // sp-s1 all-idle clustered at bottom
      assert.equal(res.groups[6].defaultFolded, true);  // sp-s6 all-idle clustered at bottom
    }
  }

  // Fuzz monotonicity: for both grouped & space-priority, non-pinned outer spaces have non-increasing topRank
  const statuses = ["idle", "working", "done", "blocked"];
  const fuzz = [];
  for (let i = 0; i < 80; i++) {
    fuzz.push(makeAgent({
      address: `f${i}`,
      space: `sp${i % 16}`,
      space_name: `s-${i % 16}`,
      status: statuses[(i * 5 + Math.floor(i / 16)) % statuses.length],
      seq: i,
    }));
  }
  for (const mode of ["grouped", "space-priority"]) {
    const res = buildAgentGroups(fuzz, { mode, sinceOf: (a) => a.seq * 10 });
    const spacesOnly = res.groups.filter((g) => g.id !== "pinned");
    for (let i = 1; i < spacesOnly.length; i++) {
      assert.ok(spacesOnly[i - 1].topRank >= spacesOnly[i].topRank, `mode=${mode} space topRank must be non-increasing`);
    }
    for (const g of spacesOnly) {
      for (let j = 1; j < g.members.length; j++) {
        assert.ok(RANK[g.members[j - 1].status] >= RANK[g.members[j].status], `mode=${mode} inner rank must be non-increasing`);
      }
    }
  }
});

test("AS12: active-priority default shows only blocked/done/working, keeps priority order and pins, and drops idle", () => {
  const urgencyMap = new Map([
    ["t-parent-blocked-kid", 4],
  ]);
  const list = [
    makeAgent({ address: "t-idle-pin", space: "s1", status: "idle", pinned: true, seq: 1 }),
    makeAgent({ address: "t-work", space: "s1", status: "working", seq: 2 }),
    makeAgent({ address: "t-idle", space: "s1", status: "idle", seq: 3 }),
    makeAgent({ address: "t-done", space: "s1", status: "done", pin: false, seq: 4 }),
    makeAgent({ address: "t-parent-blocked-kid", space: "s1", status: "idle", seq: 5 }),
    makeAgent({ address: "t-blocked-pin", space: "s2", status: "blocked", pinned: true, seq: 6 }),
  ];
  const res = buildAgentGroups(list, {
    mode: "active-priority",
    rankOf: (a) => urgencyMap.get(a.address) ?? RANK[a.status],
    sinceOf: (a) => a.seq * 10,
  });
  assert.deepEqual(res.orderedAgents.map((a) => a.address), [
    "t-blocked-pin", "t-parent-blocked-kid", "t-done", "t-work",
  ]);
  assert.deepEqual(res.groups.map((g) => g.id), ["pinned", "sec-4", "sec-3", "sec-2"]);
  assert.deepEqual(res.groups[0].members.map((a) => a.address), ["t-blocked-pin"]);
  assert.ok(res.orderedAgents.every((a) => (urgencyMap.get(a.address) ?? RANK[a.status]) >= RANK.working));
  assert.ok(!res.orderedAgents.some((a) => a.address === "t-idle" || a.address === "t-idle-pin"));
  assert.ok(res.agentOrder.includes("t-parent-blocked-kid"));
  assert.ok(!res.agentOrder.includes("t-idle"));
});

test("AS13: spaces-sidebar lists each space's agents sorted by priority under its row", () => {
  const list = [
    makeAgent({ address: "a-idle", space: "s1", status: "idle", seq: 1 }),
    makeAgent({ address: "a-work", space: "s1", status: "working", seq: 2 }),
    makeAgent({ address: "a-done", space: "s1", status: "done", seq: 3 }),
    makeAgent({ address: "a-blocked", space: "s1", status: "blocked", seq: 4 }),
    makeAgent({ address: "b-idle", space: "s2", status: "idle", seq: 5 }),
  ];
  const sorted = sortSpaceAgents(list, { "b-idle": { left: true } });
  assert.deepEqual(sorted.map((a) => a.address), ["a-blocked", "b-idle", "a-done", "a-work", "a-idle"]);
  assert.deepEqual(sorted.filter((a) => a.space === "s1").map((a) => a.address), ["a-blocked", "a-done", "a-work", "a-idle"]);
  assert.equal(sorted.find((a) => a.address === "b-idle").status, "done");

  const mainSrc = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/main.js"), "utf8");
  assert.match(mainSrc, /sortSpaceAgents/);
  assert.match(mainSrc, /agentRows\(/);
  assert.match(mainSrc, /space-agent-/);
  assert.equal(agentLabel({ address: "t1", tab_name: "4", title: "✳ Checking", program: { name: "pi" } }), "Checking");
  assert.equal(agentLabel({ address: "t2", tab_name: "4", title: "π - records", program: { name: "pi" } }), "records");
});

test("AS14: space agent groups fold by default, persist overrides, and cap long lists at 5 with show all/less", () => {
  assert.equal(AGENT_FOLD_KEY, "spaces-sidebar.agentFold");
  assert.equal(AGENT_VISIBLE_LIMIT, 5);
  const idleOnly = [makeAgent({ address: "i1", status: "idle" }), makeAgent({ address: "i2", status: "idle" })];
  const active = [makeAgent({ address: "w1", status: "working" }), makeAgent({ address: "i3", status: "idle" })];
  assert.equal(isSpaceAgentsFolded({}, "s1", idleOnly), true);
  assert.equal(isSpaceAgentsFolded({}, "s2", active), false);
  assert.equal(isSpaceAgentsFolded(setAgentFold({}, "s1", { folded: false }), "s1", idleOnly), false);
  assert.equal(isSpaceAgentsFolded(setAgentFold({}, "s2", { folded: true }), "s2", active), true);

  const many = Array.from({ length: 7 }, (_, i) => makeAgent({ address: `m${i}`, status: i === 0 ? "working" : "idle" }));
  const part = spaceAgentView({}, "s3", many);
  assert.equal(part.folded, false);
  assert.equal(part.visible.length, 5);
  assert.equal(part.hidden, 2);
  const expanded = spaceAgentView(setAgentFold({}, "s3", { showAll: true }), "s3", many);
  assert.equal(expanded.visible.length, 7);
  assert.equal(expanded.hidden, 0);
  const folded = spaceAgentView(setAgentFold({}, "s3", { folded: true }), "s3", many);
  assert.equal(folded.visible.length, 0);
  assert.equal(folded.hidden, 7);

  const allFold = setAllAgentFold({ s1: { showAll: true }, s2: {} }, ["s1", "s2"], true);
  assert.deepEqual(allFold, { s1: { folded: true, showAll: false }, s2: { folded: true, showAll: false } });
  assert.deepEqual(setAllAgentFold(allFold, ["s1", "s2"], false), {
    s1: { folded: false, showAll: true }, s2: { folded: false, showAll: true },
  });
  assert.deepEqual(cleanAgentFold({ s1: { folded: "yes", showAll: true, junk: 1 }, s2: null, "": {} }), { s1: { showAll: true } });
});

test("AS15: sidebar wires fold-all, per-space +, platform badges, overflow rows and single-selection parent tint", () => {
  const mainSrc = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/main.js"), "utf8");
  assert.match(mainSrc, /spaces-fold-toggle/);
  assert.match(mainSrc, /toggleAllFolded/);
  assert.match(mainSrc, /space-new-agent-/);
  assert.match(mainSrc, /openOverlay\(\{ mod: "workbench-new-menu", kind: "popup", width: 250, props: \{ space: w\.id \} \}\)/);
  assert.match(mainSrc, /agentPlatform\(a, t\)/);
  assert.match(mainSrc, /space-agent-more-/);
  assert.match(mainSrc, /space-agent-less-/);
  assert.match(mainSrc, /childFocused/);
  assert.match(mainSrc, /on && childFocused, \(el\) => el\.bg\(t\.raised\)/);
  assert.doesNotMatch(mainSrc, /if \(sessions > 0\) this\.toggleAgentFold/, "a click on a space row selects it; only its arrow folds");
  assert.match(mainSrc, /scrollHoldUntil/);
  assert.doesNotMatch(mainSrc, /this\.hotSpace === w\.id/);
  assert.doesNotMatch(mainSrc, /this\.hotFolder === f\.id/);
  const tabsSrc = fs.readFileSync(path.join(REPO, "overlay/mods/tabs-names/main.js"), "utf8");
  assert.match(tabsSrc, /toggleSidebarPanel\(kind, cx\)/);
  assert.match(tabsSrc, /toggle-sidebar-sessions/);
  const navSrc = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/global-nav.js"), "utf8");
  assert.match(navSrc, /button === "right" \? item\.toggleWideCmd : item\.togglePanelCmd/);
  const newMenuSrc = fs.readFileSync(path.join(REPO, "overlay/mods/workbench-new-menu/main.js"), "utf8");
  assert.match(newMenuSrc, /spaces\(\)\.find\(s => s\.id === props\(\)\?\.space\)/);
});
