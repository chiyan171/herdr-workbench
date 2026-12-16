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
  isSpaceGroupedMode,
  normalizeSortMode,
  resolveAutoUnfoldGroup,
  resolveAutoUnfoldTargets,
  resolveSortMeta,
} from "../overlay/mods/mark-agents-unread/sort-core.js";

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

test("AS1: sort mode normalization preserves all 3 modes and safely falls back on invalid values", () => {
  assert.deepEqual(SORTS.map((s) => s.id), ["priority", "grouped", "space-priority"]);
  assert.equal(SORTS[2].label, "Grouped by space · Priority");
  assert.equal(normalizeSortMode("priority"), "priority");
  assert.equal(normalizeSortMode("grouped"), "grouped");
  assert.equal(normalizeSortMode("space-priority"), "space-priority");
  assert.equal(normalizeSortMode("bogus"), "priority");
  assert.equal(normalizeSortMode(null), "priority");
  assert.equal(isSpaceGroupedMode("priority"), false);
  assert.equal(isSpaceGroupedMode("grouped"), true);
  assert.equal(isSpaceGroupedMode("space-priority"), true);
  assert.equal(resolveSortMeta("space-priority").id, "space-priority");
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
  assert.deepEqual(res.groups[0].members.map((a) => a.address), ["t-pin-blocked", "t-pin-idle"]);
  assert.deepEqual(res.agentOrder, ["t-pin-blocked", "t-pin-idle", "t-b", "t-a", "t-c"]);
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
  assert.equal(g1.id, "sp-s1");
  assert.equal(g1.hasActive, true);
  assert.equal(g1.showSubSections, true);
  assert.deepEqual(g1.statusCounts, { blocked: 1, done: 1, working: 1, idle: 1 });
  assert.deepEqual(
    g1.subSections.map((s) => ({ id: s.id, label: s.label, status: s.status, count: s.members.length })),
    [
      { id: "sp-s1::sec-4", label: "Needs you", status: "blocked", count: 1 },
      { id: "sp-s1::sec-3", label: "Done", status: "done", count: 1 },
      { id: "sp-s1::sec-2", label: "Working", status: "working", count: 1 },
      { id: "sp-s1::sec-1", label: "Idle", status: "idle", count: 1 },
    ],
  );
  assert.equal(g1.subSections[0].members[0].address, "t-parent-blocked-kid");

  // All-idle space s2: no redundant Idle sub-section header, header summary gets idle count = 2
  assert.equal(g2.id, "sp-s2");
  assert.equal(g2.hasActive, false);
  assert.equal(g2.showSubSections, false);
  assert.deepEqual(g2.statusCounts, { blocked: 0, done: 0, working: 0, idle: 2 });

  // Pure "grouped" and "priority" modes never enable space sub-sections
  for (const mode of ["grouped", "priority"]) {
    const other = buildAgentGroups(list, { mode });
    for (const g of other.groups) {
      assert.equal(g.showSubSections, false);
    }
  }
});

test("AS8: resolveAutoUnfoldTargets unfolds both folded space and folded status sub-section on focus transition", () => {
  const { groups } = buildAgentGroups([
    makeAgent({ address: "t-work", space: "s1", status: "working", seq: 1 }),
    makeAgent({ address: "t-idle", space: "s1", status: "idle", seq: 2 }),
  ], { mode: "space-priority" });

  // Both outer space and inner Idle sub-section folded
  const foldedBoth = new Set(["sp-s1", "sp-s1::sec-1"]);
  assert.deepEqual(
    resolveAutoUnfoldTargets(groups, "t-idle", "t-work", foldedBoth, false),
    { unfoldIdle: false, unfoldIds: ["sp-s1", "sp-s1::sec-1"] },
  );

  // Only inner Idle sub-section folded
  const foldedSubOnly = new Set(["sp-s1::sec-1"]);
  assert.deepEqual(
    resolveAutoUnfoldTargets(groups, "t-idle", "t-work", foldedSubOnly, false),
    { unfoldIdle: false, unfoldIds: ["sp-s1::sec-1"] },
  );

  // Focus unchanged (user manually folded while already focused on t-idle) -> never fight user
  assert.deepEqual(
    resolveAutoUnfoldTargets(groups, "t-idle", "t-idle", foldedSubOnly, false),
    { unfoldIdle: false, unfoldIds: [] },
  );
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
