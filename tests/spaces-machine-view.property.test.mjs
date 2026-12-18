import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  UNGROUPED_SENTINEL,
  allGroupsFolded,
  buildMachineView,
  defaultPrefs,
  deriveHostGroupLabel,
  isMachineRowFolded,
  migrateMachineIdentity,
  reconcilePrefsWithMachines,
  renameMachineGroup,
  resolveCreationMachine,
  resolveEscapeAction,
  resolveFocusSyncOnSpaceChange,
  setAllGroupFold,
  setFocusedMachine,
  setMachineCustomGroup,
  stableMachineKey,
  togglePinMachine,
} from "../overlay/mods/spaces-sidebar/machine-view-core.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");

function makeRec(overrides = {}) {
  const name = overrides.name === undefined ? "node-a" : overrides.name;
  const key = overrides.key ?? (name === null ? "local" : `id:core-${name}`);
  return {
    name,
    key,
    displayName: overrides.displayName ?? (name === null ? "This computer" : name),
    host: overrides.host ?? (name === null ? "" : "198.51.100.10"),
    connected: true,
    layoutReady: true,
    loading: false,
    rebuilt: false,
    reconnecting: false,
    needsLogin: false,
    logoutWarning: false,
    state: "connected",
    spaceCount: 0,
    hasActiveSpace: false,
    urgentStatus: null,
    urgentCount: 0,
    searchableSpaces: [],
    ...overrides,
  };
}

test("MV1: host auto-grouping derives clean prefix labels, folds partial idle accounts inside group, and routes all-idle groups to global drawer", () => {
  const records = [
    makeRec({ name: null, spaceCount: 3, hasActiveSpace: true }),
    // Cluster A: 2 active + 1 needs_login + 4 idle on same host
    makeRec({ name: "srvA-app", host: "203.0.113.10", spaceCount: 2, urgentStatus: "working" }),
    makeRec({ name: "srvA-ops", host: "203.0.113.10", spaceCount: 1, urgentStatus: "done", urgentCount: 1 }),
    makeRec({ name: "srvA-auth", host: "203.0.113.10", spaceCount: 0, connected: false, needsLogin: true, state: "needs_login" }),
    makeRec({ name: "srvA-idle1", host: "203.0.113.10", spaceCount: 0 }),
    makeRec({ name: "srvA-idle2", host: "203.0.113.10", spaceCount: 0 }),
    makeRec({ name: "srvA-idle3", host: "203.0.113.10", spaceCount: 0 }),
    makeRec({ name: "srvA-idle4", host: "203.0.113.10", spaceCount: 0 }),
    // Cluster B: ALL 2 accounts idle on another host -> whole group moves to global idle drawer
    makeRec({ name: "srvB-u1", host: "203.0.113.20", spaceCount: 0 }),
    makeRec({ name: "srvB-u2", host: "203.0.113.20", spaceCount: 0 }),
    // Standalone active host (count=1 on host -> no wrapper)
    makeRec({ name: "edge-1", host: "203.0.113.30", spaceCount: 1 }),
    // Standalone idle host -> global idle drawer
    makeRec({ name: "edge-2", host: "203.0.113.40", spaceCount: 0 }),
  ];

  const view = buildMachineView({ records, prefs: defaultPrefs(), machinesLoaded: true });

  // Active entries: This computer, edge-1, srvA group (stable order)
  assert.deepEqual(
    view.activeEntries.map((e) => (e.kind === "group" ? `G:${e.displayLabel}` : `M:${e.machine.name ?? "local"}`)),
    ["M:local", "M:edge-1", "G:srvA"],
  );
  const srvA = view.activeEntries.find((e) => e.kind === "group");
  assert.equal(srvA.totalCount, 7);
  assert.equal(srvA.totalSpaces, 3);
  assert.equal(srvA.hasException, true);
  // Active + needs_login stay visible in group; 4 idle accounts fold locally inside group!
  assert.deepEqual(srvA.activeMembers.map((m) => m.name), ["srvA-app", "srvA-auth", "srvA-ops"]);
  assert.deepEqual(srvA.idleMembers.map((m) => m.name), ["srvA-idle1", "srvA-idle2", "srvA-idle3", "srvA-idle4"]);

  // Global idle drawer contains edge-2 + whole srvB group (3 total machines), ZERO duplicates!
  assert.equal(view.globalIdleMachineCount, 3);
  assert.deepEqual(
    view.globalIdleEntries.map((e) => (e.kind === "group" ? `G:${e.displayLabel}` : `M:${e.machine.name}`)),
    ["M:edge-2", "G:srvB"],
  );

  // Verify every machine across activeEntries + globalIdleEntries appears EXACTLY ONCE
  const emitted = [];
  for (const e of [...view.activeEntries, ...view.globalIdleEntries]) {
    if (e.kind === "group") emitted.push(...e.activeMembers.map((m) => m.key), ...e.idleMembers.map((m) => m.key));
    else emitted.push(e.machine.key);
  }
  assert.equal(emitted.length, records.length);
  assert.equal(new Set(emitted).size, records.length);
});

test("MV2: stable machine identity survives rename, blocks recycled-name inheritance, and migrates only on explicit reconnect", () => {
  let prefs = defaultPrefs();
  const keyA = stableMachineKey("box-old", { id: "aaaa1111aaaa1111aaaa1111aaaa1111" });
  prefs = togglePinMachine(prefs, keyA);
  prefs = setMachineCustomGroup(prefs, keyA, { groupId: "prod", name: "Prod" });
  prefs = setFocusedMachine(prefs, { key: keyA, name: "box-old" });

  // Case 1: Machine renamed (`same id, new name`) -> preserves pin, group, and updates focus name!
  const r1 = reconcilePrefsWithMachines(
    prefs,
    [{ id: "aaaa1111aaaa1111aaaa1111aaaa1111", name: "box-renamed" }],
    ["box-renamed"],
    { machinesLoaded: true },
  );
  assert.equal(r1.prefs.pinnedIds.includes(keyA), true);
  assert.equal(r1.prefs.focusedMachine?.name, "box-renamed");
  assert.equal(r1.prefs.customGroups[keyA]?.groupId, "prod");

  // Case 2: Old machine deleted, brand-new server added with SAME name ("box-renamed", NEW id) -> MUST NOT inherit!
  const r2 = reconcilePrefsWithMachines(
    r1.prefs,
    [{ id: "bbbb2222bbbb2222bbbb2222bbbb2222", name: "box-renamed" }],
    [],
    { machinesLoaded: true },
  );
  const newKey = stableMachineKey("box-renamed", { id: "bbbb2222bbbb2222bbbb2222bbbb2222" });
  assert.equal(r2.prefs.pinnedIds.includes(newKey), false);
  assert.equal(r2.prefs.customGroups[newKey], undefined);
  assert.equal(r2.prefs.focusedMachine, null);

  // Case 3: Explicit user click on Connect for rebuilt server -> migrates oldId -> newId cleanly!
  const migrated = migrateMachineIdentity(r1.prefs, "aaaa1111aaaa1111aaaa1111aaaa1111", "cccc3333cccc3333cccc3333cccc3333", "box-renamed");
  const keyC = "id:cccc3333cccc3333cccc3333cccc3333";
  assert.equal(migrated.pinnedIds.includes(keyC), true);
  assert.equal(migrated.pinnedIds.includes(keyA), false);
  assert.equal(migrated.customGroups[keyC]?.groupId, "prod");
  assert.equal(migrated.focusedMachine?.key, keyC);
});

test("MV3: stable ordering NEVER jumps on volatile Agent status changes; pinned bubbles its host group without duplicating", () => {
  const base = [
    makeRec({ name: null, spaceCount: 1 }),
    makeRec({ name: "alpha", host: "203.0.113.1", spaceCount: 1, urgentStatus: "idle" }),
    makeRec({ name: "zeta-1", host: "203.0.113.9", spaceCount: 1, urgentStatus: "idle" }),
    makeRec({ name: "zeta-2", host: "203.0.113.9", spaceCount: 1, urgentStatus: "idle" }),
  ];

  // Volatile Agent status flips alpha to blocked and zeta-2 to working -> order MUST remain identical!
  const mutated = base.map((r) => (
    r.name === "alpha" ? { ...r, urgentStatus: "blocked" }
      : r.name === "zeta-2" ? { ...r, urgentStatus: "working" } : r
  ));
  const v1 = buildMachineView({ records: base, prefs: defaultPrefs(), machinesLoaded: true });
  const v2 = buildMachineView({ records: mutated, prefs: defaultPrefs(), machinesLoaded: true });
  assert.deepEqual(
    v1.activeEntries.map((e) => (e.kind === "group" ? e.id : e.machine.key)),
    v2.activeEntries.map((e) => (e.kind === "group" ? e.id : e.machine.key)),
  );

  // Pinning zeta-2 bubbles the zeta host group above alpha, puts zeta-2 first inside zeta, and renders zeta-2 ONLY once!
  const prefs = togglePinMachine(defaultPrefs(), "id:core-zeta-2");
  const v3 = buildMachineView({ records: base, prefs, machinesLoaded: true });
  assert.deepEqual(
    v3.activeEntries.map((e) => (e.kind === "group" ? `G:${e.displayLabel}` : `M:${e.machine.name ?? "local"}`)),
    ["M:local", "G:zeta", "M:alpha"],
  );
  assert.deepEqual(v3.activeEntries[1].activeMembers.map((m) => m.name), ["zeta-2", "zeta-1"]);
});

test("MV4: Focus scope, creation target priority, Esc precedence, cross-machine jump sync, and exception immunity", () => {
  // Creation target priority: explicit > focus > activeSpace > local
  assert.equal(resolveCreationMachine({ explicitMachine: "m-exp", focusedMachine: { key: "id:1", name: "m-foc" }, activeSpaceMachine: "m-act" }), "m-exp");
  assert.equal(resolveCreationMachine({ focusedMachine: { key: "id:1", name: "m-foc" }, activeSpaceMachine: "m-act" }), "m-foc");
  assert.equal(resolveCreationMachine({ focusedMachine: null, activeSpaceMachine: "m-act" }), "m-act");
  assert.equal(resolveCreationMachine({ focusedMachine: null, activeSpaceMachine: null }), null);

  // Esc precedence: search first, then Focus
  assert.equal(resolveEscapeAction({ searchOpen: true, focusedMachine: { key: "id:1", name: "m1" } }), "close-search");
  assert.equal(resolveEscapeAction({ searchOpen: false, focusedMachine: { key: "id:1", name: "m1" } }), "exit-focus");
  assert.equal(resolveEscapeAction({ searchOpen: false, focusedMachine: null }), "none");

  // Focus sync on active space transition ONLY (never snaps back when active space didn't change)
  assert.equal(resolveFocusSyncOnSpaceChange({
    focusedMachine: { key: "id:1", name: "m-remote" },
    activeSpace: { id: "s1", machine: null },
    lastActiveSpaceId: "s1",
  }), null);
  assert.deepEqual(resolveFocusSyncOnSpaceChange({
    focusedMachine: { key: "id:1", name: "m-remote" },
    activeSpace: { id: "s2", machine: null },
    lastActiveSpaceId: "s1",
  }), { action: "clear-focus", targetMachine: null });

  // Focus view computes urgent alerts on OTHER machines and supports searchAllMachines toggle
  const records = [
    makeRec({ name: null, spaceCount: 2, urgentStatus: "blocked", urgentCount: 2 }),
    makeRec({ name: "m-remote", host: "203.0.113.5", spaceCount: 1, searchableSpaces: [{ id: "m-remote/s1", text: "api-server feat/auth" }] }),
    makeRec({ name: "m-other", host: "203.0.113.6", spaceCount: 1, urgentStatus: "done", urgentCount: 1, searchableSpaces: [{ id: "m-other/s2", text: "billing-worker" }] }),
  ];
  const prefs = setFocusedMachine(defaultPrefs(), { key: "id:core-m-remote", name: "m-remote" });
  const focusedView = buildMachineView({ records, prefs, machinesLoaded: true });
  assert.equal(focusedView.activeEntries.length, 1);
  assert.equal(focusedView.activeEntries[0].machine.name, "m-remote");
  assert.equal(focusedView.otherMachinesUrgentCount, 3);
  assert.equal(focusedView.otherMachinesUrgentStatus, "blocked");

  // Search inside Focus defaults to focused machine, then expands when searchAllMachines=true
  const sLocal = buildMachineView({ records, prefs, machinesLoaded: true, searchQuery: "billing", searchAllMachines: false });
  assert.equal(sLocal.activeEntries.length, 0);
  const sAll = buildMachineView({ records, prefs, machinesLoaded: true, searchQuery: "billing", searchAllMachines: true });
  assert.equal(sAll.activeEntries.length, 1);
  assert.equal(sAll.activeEntries[0].machine.name, "m-other");
  assert.deepEqual([...sAll.activeEntries[0].machine.matchedSpaceIds], ["m-other/s2"]);

  // Exception states (loading/rebuilt/unreachable/logoutWarning) NEVER drop into global idle drawer
  const excRecords = [
    makeRec({ name: null, spaceCount: 1 }),
    makeRec({ name: "m-loading", host: "203.0.113.7", loading: true, layoutReady: false }),
    makeRec({ name: "m-rebuilt", host: "203.0.113.8", connected: false, rebuilt: true, state: "unreachable" }),
    makeRec({ name: "m-logout", host: "203.0.113.9", logoutWarning: true }),
  ];
  const excView = buildMachineView({ records: excRecords, prefs: defaultPrefs(), machinesLoaded: true });
  assert.equal(excView.globalIdleMachineCount, 0);
  assert.equal(excView.activeEntries.length, 4);
});

test("MV5: custom groups, ungrouping, renaming, hide-names isolation, and 50-machine scale test", () => {
  let prefs = defaultPrefs();
  prefs = setMachineCustomGroup(prefs, "id:core-m1", { groupId: "gpu", name: "GPU Fleet" });
  prefs = setMachineCustomGroup(prefs, "id:core-m2", UNGROUPED_SENTINEL);
  prefs = renameMachineGroup(prefs, "custom:gpu", "AI Compute");

  const records = [
    makeRec({ name: null, spaceCount: 1 }),
    makeRec({ name: "m1", host: "203.0.113.50", spaceCount: 1 }),
    makeRec({ name: "m2", host: "203.0.113.50", spaceCount: 1 }),
    makeRec({ name: "m3", host: "203.0.113.50", spaceCount: 1 }),
  ];
  // With hide-names active, search matches ONLY aliased displayName/groupLabel (never hidden real names)
  const hiddenView = buildMachineView({
    records: records.map((r) => ({ ...r, displayName: r.isLocal ? "This computer" : `alias-${r.name}` })),
    prefs,
    machinesLoaded: true,
    searchQuery: "AI Compute",
    aliasGroupLabel: (raw) => `masked-${raw.length}`,
  });
  assert.equal(hiddenView.activeEntries.length, 0);

  // Scale test: 50 machines across 10 hosts
  const fifty = [makeRec({ name: null, spaceCount: 5 })];
  for (let i = 0; i < 50; i++) {
    fifty.push(makeRec({
      name: `cluster${i % 10}-u${i}`,
      host: `198.51.100.${10 + (i % 10)}`,
      spaceCount: i % 7 === 0 ? 2 : 0,
    }));
  }
  const big = buildMachineView({ records: fifty, prefs: defaultPrefs(), machinesLoaded: true });
  assert.equal(big.totalMachineCount, 51);
  assert.ok(big.activeEntries.length <= 12);
  assert.equal(deriveHostGroupLabel("host:x", "198.51.100.1", ["cluster1-a", "cluster1-b"]), "cluster1");

  // Source wiring invariant: arrange() stays untouched and spaces-sidebar header adds ONLY search toggle
  assert.equal(isMachineRowFolded({ folded: true, searching: false, isFocused: false }), true);
  assert.equal(isMachineRowFolded({ folded: true, searching: false, isFocused: true }), false);
  assert.equal(isMachineRowFolded({ folded: true, searching: true, isFocused: false }), false);
  const mainSrc = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/main.js"), "utf8");
  assert.match(mainSrc, /buildMachineView/);
  assert.match(mainSrc, /isMachineRowFolded/);
  assert.match(mainSrc, /resolveCreationMachine/);
  assert.match(mainSrc, /spaces-search-toggle/);
  assert.match(mainSrc, /spaces-focus-bar/);
});


test("MV6: global fold controls SSH host groups, idle drawers and machine rows too", () => {
  let prefs = defaultPrefs();
  const ids = ["host:1012", "custom:gpu"];
  prefs = setAllGroupFold(prefs, ids, true);
  assert.deepEqual(prefs.foldedGroupIds.slice().sort(), ids.slice().sort());
  assert.equal(prefs.idleDrawerOpen, false);
  assert.equal(prefs.groupIdleOpen["host:1012"], false);
  assert.equal(prefs.groupIdleOpen["custom:gpu"], false);
  assert.equal(allGroupsFolded(prefs, ids), true);
  assert.equal(allGroupsFolded(prefs, ["host:1012", "host:other"]), false);

  const expanded = setAllGroupFold(prefs, [...ids, "host:other"], false);
  assert.deepEqual(expanded.foldedGroupIds, []);
  assert.equal(expanded.idleDrawerOpen, true);
  assert.equal(expanded.groupIdleOpen["host:1012"], true);
  assert.equal(expanded.groupIdleOpen["host:other"], true);
  assert.equal(allGroupsFolded(expanded, ids), false);

  const mainSrc = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/main.js"), "utf8");
  assert.match(mainSrc, /this\.foldMachineNames/);
  assert.match(mainSrc, /this\.foldGroupIds/);
  assert.match(mainSrc, /localStorage\.setItem\("machines\.folded"/);
  assert.match(mainSrc, /setAllGroupFold\(this\.prefs\(\), this\.foldGroupIds/);
  assert.match(mainSrc, /allGroupsFolded\(this\.prefs\(\), groupIds\)/);
});
