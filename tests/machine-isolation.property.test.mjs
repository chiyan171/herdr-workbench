// Property and behavior tests for remote Session isolation (`--session <name>`)
// and persistent remote-session / remote-machine mute guardrails.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MACHINE_META_KEY,
  OPEN_ISOLATION_KEY,
  classifySharedDefaultRisk,
  isSharedDefaultSession,
  normalizeMachineMetaMap,
} from "../overlay/mods/spaces-sidebar/machine-meta.js";
import {
  MUTED_AGENTS_KEY,
  extractMachineFromAddress,
  isAgentMuted,
  isMachineMuted,
  normalizeMutedStore,
  toggleMutedMachine,
} from "../overlay/mods/spaces-sidebar/muted-agents.js";
import {
  PEER_PROBE_RETRY_MS,
  PEER_PROBE_TTL_MS,
  SHARED_DISMISSED_KEY,
  SWITCH_SESSION_KEY,
  buildCarryOverResumeArgv,
  buildRemoteCarryOverShellArgv,
  buildSwitchSessionPlan,
  collectCarryOverCandidates,
  detectCarryOverAgentKind,
  extractCarryOverSessionId,
  groupCarryOverBySpace,
  parseDefaultPeersJson,
} from "../overlay/mods/spaces-sidebar/machine-isolation-core.js";
import { buildAddMachineArgs } from "../overlay/mods/machine-add-isolated/add-args.js";
import { canonMutedStore, clearMutedAll, filterMutedAgents, toggleMutedAgent } from "../overlay/mods/mark-agents-unread/muted-edit.js";
import { defaultIsolatedSessionName, validateSessionName } from "../overlay/mods/spaces-sidebar/session-name.js";
import { shouldSuppressToast } from "../overlay/mods/toast-names/toast-mute.js";
import {
  buildAgentGroups,
  detectBackgroundFinishAddresses,
  resolveAutoUnfoldTargets,
  stampScopeActivity,
} from "../overlay/mods/mark-agents-unread/sort-core.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("MI1: validateSessionName accepts clean slugs and rejects default/metachars/overflow", () => {
  for (const good of ["dev1", "Alice", "work_2026", "u.name-1", "a", "x".repeat(32), "  trimmed_1  "]) {
    const res = validateSessionName(good);
    assert.equal(res.ok, true, `expected valid: ${good}`);
    assert.equal(res.isDefault, false);
    assert.equal(res.session, good.trim());
  }

  for (const bad of [
    "",
    "   ",
    "default",
    "DEFAULT",
    "Default",
    "-lead-dash",
    ".lead-dot",
    "_lead-under",
    "has space",
    "a;rm -rf /",
    "$(whoami)",
    "`id`",
    "a|b",
    "a/b",
    "../escape",
    "中文名",
    "x".repeat(33),
  ]) {
    const res = validateSessionName(bad);
    assert.equal(res.ok, false, `expected invalid: ${bad}`);
    assert.ok(typeof res.reason === "string" && res.reason.length > 0);
  }

  for (const def of ["", "  ", null, undefined, "default", "DEFAULT"]) {
    const res = validateSessionName(def, { allowDefault: true });
    assert.deepEqual(res, { ok: true, session: null, isDefault: true });
  }
});

test("MI2: defaultIsolatedSessionName sanitizes POSIX and Windows home paths safely", () => {
  assert.equal(defaultIsolatedSessionName("/Users/test"), "test");
  assert.equal(defaultIsolatedSessionName("/Users/me/"), "me");
  assert.equal(defaultIsolatedSessionName("/home/Alice_Dev/"), "alice_dev");
  assert.equal(defaultIsolatedSessionName("C:\\Users\\Bob Smith\\"), "bob-smith");
  assert.equal(defaultIsolatedSessionName("/home/default"), "me");
  assert.equal(defaultIsolatedSessionName("/home/DEFAULT/"), "me");
  assert.equal(defaultIsolatedSessionName(""), "me");
  assert.equal(defaultIsolatedSessionName("/"), "me");
  assert.equal(defaultIsolatedSessionName("/home/___---"), "me");
  const longSlug = defaultIsolatedSessionName(`/home/${"a".repeat(60)}`);
  assert.equal(longSlug.length, 32);
  assert.equal(validateSessionName(longSlug).ok, true);
});

test("MI3: isSharedDefaultSession and buildSwitchSessionPlan handle ssh, --via, --temp, reset, and noop", () => {
  const sharedHost = { name: "gpu-box", target: "dev@gpu-box", via: false, temporary: false, session: null };
  const isolatedHost = { name: "gpu-box", target: "dev@gpu-box", via: true, temporary: true, session: "dev1" };

  assert.equal(isSharedDefaultSession(sharedHost), true);
  assert.equal(isSharedDefaultSession({ name: "gpu-box" }), true);
  assert.equal(isSharedDefaultSession(isolatedHost), false);
  assert.equal(isSharedDefaultSession(null), false);
  assert.equal(isSharedDefaultSession({ name: "" }), false);

  // Switch shared default -> isolated session
  const p1 = buildSwitchSessionPlan(sharedHost, "dev1");
  assert.equal(p1.noop, false);
  assert.equal(p1.name, "gpu-box");
  assert.equal(p1.targetSession, "dev1");
  assert.deepEqual(p1.rmArgs, ["machine", "rm", "gpu-box"]);
  assert.deepEqual(p1.addArgs, ["machine", "add", "dev@gpu-box", "--name", "gpu-box", "--session", "dev1"]);

  // Switch isolated -> another isolated (preserving --via and --temp)
  const p2 = buildSwitchSessionPlan(isolatedHost, "dev2");
  assert.equal(p2.noop, false);
  assert.deepEqual(p2.addArgs, ["machine", "add", "--via", "dev@gpu-box", "--name", "gpu-box", "--session", "dev2", "--temp"]);

  // Reset isolated -> shared default
  const p3 = buildSwitchSessionPlan(isolatedHost, null);
  assert.equal(p3.noop, false);
  assert.equal(p3.targetSession, null);
  assert.deepEqual(p3.addArgs, ["machine", "add", "--via", "dev@gpu-box", "--name", "gpu-box", "--temp"]);

  // Noop when unchanged
  assert.equal(buildSwitchSessionPlan(sharedHost, null).noop, true);
  assert.equal(buildSwitchSessionPlan(sharedHost, "default").noop, true);
  assert.equal(buildSwitchSessionPlan(isolatedHost, "dev1").noop, true);

  // Guard against invalid session or missing connection fields
  assert.equal(buildSwitchSessionPlan(sharedHost, "bad name!").noop, true);
  assert.equal(buildSwitchSessionPlan({ name: "gpu-box" }, "dev1").noop, true);
});

test("MI4: muted store normalization, prototype safety, machine-wide vs single-agent filtering", () => {
  // Prototype keys are stripped safely
  const raw = JSON.parse('{"agents":{"__proto__":{"at":1},"constructor":{"at":1},"vps/t1":{"title":"Other user","at":100}},"machines":{"prototype":{"at":1},"buildbox":{"at":200}}}');
  const norm = normalizeMutedStore(raw);
  assert.equal(Object.hasOwn(norm.agents, "__proto__"), false);
  assert.equal(Object.hasOwn(norm.agents, "constructor"), false);
  assert.equal(Object.hasOwn(norm.machines, "prototype"), false);
  assert.deepEqual(Object.keys(norm.agents), ["vps/t1"]);
  assert.deepEqual(Object.keys(norm.machines), ["buildbox"]);
  assert.equal(norm.agents["vps/t1"].machine, "vps");
  assert.equal(extractMachineFromAddress("vps/t1"), "vps");
  assert.equal(extractMachineFromAddress("t1"), null);

  // Toggle operations are pure and reversible
  let store = normalizeMutedStore(null);
  store = toggleMutedAgent(store, "vps/t1", { title: "Peer agent" }, 1000);
  assert.equal(isAgentMuted(store, "vps/t1"), true);
  assert.equal(isAgentMuted(store, "vps/t2"), false);
  assert.equal(isAgentMuted(store, "t1"), false);

  store = toggleMutedMachine(store, "buildbox", 2000);
  assert.equal(isMachineMuted(store, "buildbox"), true);
  assert.equal(isAgentMuted(store, { address: "buildbox/t9" }), true);
  assert.equal(isAgentMuted(store, { address: "buildbox/t10", space: "buildbox/sp1" }), true);
  assert.equal(isAgentMuted(store, { address: "other/t1" }), false);

  // Filter does not mutate input array
  const input = [
    { address: "t1", space: "s1", status: "working" },
    { address: "vps/t1", space: "vps/s1", status: "blocked" },
    { address: "vps/t2", space: "vps/s1", status: "working" },
    { address: "buildbox/t3", space: "buildbox/s2", status: "working" },
    { address: "buildbox/t4", space: "buildbox/s2", status: "done" },
  ];
  const snapshot = JSON.stringify(input);
  const { visible, muted } = filterMutedAgents(input, store);
  assert.equal(JSON.stringify(input), snapshot, "input must not be mutated");
  assert.deepEqual(visible.map((a) => a.address), ["t1", "vps/t2"]);
  assert.deepEqual(muted.map((a) => a.address), ["vps/t1", "buildbox/t3", "buildbox/t4"]);

  // Toggle off and clearAll
  store = toggleMutedAgent(store, "vps/t1");
  assert.equal(isAgentMuted(store, "vps/t1"), false);
  const cleared = clearMutedAll(store);
  assert.equal(canonMutedStore(cleared), canonMutedStore(null));
  assert.equal(isMachineMuted(cleared, "buildbox"), false);
});

test("MI5: muted remote agents never trigger background Done, scope float, grouping, or auto-unfold", () => {
  const store = toggleMutedMachine(toggleMutedAgent(normalizeMutedStore(null), "peer/t1", { title: "Peer" }, 100), "noisy", 100);
  const allAgents = [
    { address: "local1", space: "sp-local", space_name: "Local", status: "idle", focused: false, seq: 1 },
    { address: "peer/t1", space: "peer/sp-peer", space_name: "Peer", status: "idle", focused: false, seq: 2 },
    { address: "noisy/t2", space: "noisy/sp-noisy", space_name: "Noisy", status: "working", focused: true, seq: 3 },
  ];
  const { visible } = filterMutedAgents(allAgents, store);
  assert.deepEqual(visible.map((a) => a.address), ["local1"]);

  // 1) Never triggers background finish unread/Done detection
  const prevStatus = new Map([["local1", "idle"], ["peer/t1", "working"], ["noisy/t2", "working"]]);
  const doneAddrs = detectBackgroundFinishAddresses(visible, prevStatus, { focusedPane: "p-local" });
  assert.deepEqual(doneAddrs, []);

  // 2) Never floats muted remote spaces to top via stampScopeActivity
  const { next: scopeNext } = stampScopeActivity({ "sp-local": 1000 }, visible, { now: 5000 });
  assert.deepEqual(Object.keys(scopeNext), ["sp-local"]);

  // 3) Never appears in buildAgentGroups or agentOrder
  const grouped = buildAgentGroups(visible, { mode: "space-priority", scopeActiveAt: scopeNext });
  assert.deepEqual(grouped.agentOrder, ["local1"]);

  // 4) Never steals sidebar auto-unfold focus
  const unfold = resolveAutoUnfoldTargets(grouped.groups, "noisy/t2", "local1", new Set(["sp-sp-local"]), false);
  assert.deepEqual(unfold, { unfoldIdle: false, unfoldIds: [] });
});

test("MI6: mod wiring invariants for spaces-sidebar and mark-agents-unread", () => {
  const sbMain = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/main.js"), "utf8");
  const sbMenu = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/menu.js"), "utf8");
  const sbNaming = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/naming.js"), "utf8");
  const agMain = fs.readFileSync(path.join(REPO, "overlay/mods/mark-agents-unread/main.js"), "utf8");
  const agMenu = fs.readFileSync(path.join(REPO, "overlay/mods/mark-agents-unread/menu.js"), "utf8");

  assert.equal(SWITCH_SESSION_KEY, "spaces-sidebar.switchSession");
  assert.equal(MUTED_AGENTS_KEY, "agents.muted");

  // spaces-sidebar wires switchSession + identity migration + menu entries
  assert.match(sbMain, /switchMachineSession\(/);
  assert.match(sbMain, /this\._pendingMigration\s*=/);
  assert.match(sbMain, /SWITCH_SESSION_KEY/);
  assert.match(sbMenu, /专属 Session 隔离…/);
  assert.match(sbMenu, /在 Agents 中静音此机/);
  assert.match(sbNaming, /switchSession/);
  assert.match(sbNaming, /切回共享 default/);

  // mark-agents-unread filters muted agents BEFORE detectBackgroundFinishAddresses / track / trackScopes / buildAgentGroups
  const idxFilter = agMain.indexOf("filterMutedAgents(");
  const idxFinish = agMain.indexOf("detectBackgroundFinishAddresses(");
  const idxTrack = agMain.indexOf("this.track(");
  const idxScopes = agMain.indexOf("this.trackScopes(");
  const idxGroups = agMain.indexOf("buildAgentGroups(");
  const idxUnfold = agMain.indexOf("resolveAutoUnfoldTargets(");
  assert.ok(idxFilter > 0 && idxFilter < idxFinish, "filterMutedAgents must run before detectBackgroundFinishAddresses");
  assert.ok(idxFilter < idxTrack && idxFilter < idxScopes && idxFilter < idxGroups && idxFilter < idxUnfold);
  assert.match(agMain, /mutedMenu/);
  assert.match(agMain, /已屏蔽 \$\{totalMuted\}/);

  // mark-agents-unread/menu.js includes /compact queue-op & remote session mute
  assert.match(agMenu, /压缩上下文 \(\/compact\)/);
  assert.match(agMenu, /agent-orchestrator\.queue-op/);
  assert.match(agMenu, /kind:\s*"compact"/);
  assert.match(agMenu, /屏蔽此远端会话/);
});

test("MI7: normalizeMachineMetaMap and shouldSuppressToast guard muted hosts & agents cleanly", () => {
  const meta = normalizeMachineMetaMap([
    { name: "shared-host", id: "id-1", target: "shared-host", via: false, temporary: false, session: null, state: "connected" },
    { name: "iso-host", id: "id-2", target: "iso-host", via: true, temporary: false, session: "dev1", state: "connected" },
    { name: "__proto__", target: "evil" },
    { name: "", target: "empty" },
  ]);
  assert.deepEqual(Object.keys(meta), ["shared-host", "iso-host"]);
  assert.equal(isSharedDefaultSession(meta["shared-host"]), true);
  assert.equal(isSharedDefaultSession(meta["iso-host"]), false);
  assert.equal(meta["iso-host"].via, true);
  assert.equal(Object.hasOwn(meta, "__proto__"), false);

  const store = toggleMutedMachine(
    toggleMutedAgent(normalizeMutedStore(null), "peer/t9", { title: "Peer" }, 100),
    "noisy-box",
    200,
  );
  const panes = [
    { pane: "p-noisy", terminal: "noisy-box/t1" },
    { pane: "p-local", terminal: "t2" },
  ];
  const agents = [
    { pane: "p-peer", address: "peer/t9" },
    { pane: "p-ok", address: "peer/t10" },
  ];

  // Suppresses native agent.focus and pane.focus toasts targeting muted agent or muted machine
  assert.equal(shouldSuppressToast({ action: { name: "agent.focus", args: { terminal: "noisy-box/t7" } } }, store, { agents, panes }), true);
  assert.equal(shouldSuppressToast({ action: { name: "agent.focus", args: { terminal: "peer/t9" } } }, store, { agents, panes }), true);
  assert.equal(shouldSuppressToast({ action: { name: "pane.focus", args: { pane: "p-noisy" } } }, store, { agents, panes }), true);
  assert.equal(shouldSuppressToast({ action: { name: "pane.focus", args: { pane: "p-peer" } } }, store, { agents, panes }), true);

  // Never suppresses non-muted agents, local agents, or unrelated notification actions
  assert.equal(shouldSuppressToast({ action: { name: "agent.focus", args: { terminal: "peer/t10" } } }, store, { agents, panes }), false);
  assert.equal(shouldSuppressToast({ action: { name: "agent.focus", args: { terminal: "t2" } } }, store, { agents, panes }), false);
  assert.equal(shouldSuppressToast({ action: { name: "pane.focus", args: { pane: "p-local" } } }, store, { agents, panes }), false);
  assert.equal(shouldSuppressToast({ action: { name: "app.settings", args: {} } }, store, { agents, panes }), false);
  assert.equal(shouldSuppressToast({ title: "Plain toast", body: "hello" }, store, { agents, panes }), false);
});

test("MI8: cross-mod isolation bridge, shared-default badge, spaces urgency filter, and toast suppression wiring", () => {
  const sbMain = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/main.js"), "utf8");
  const agMenu = fs.readFileSync(path.join(REPO, "overlay/mods/mark-agents-unread/menu.js"), "utf8");
  const agMain = fs.readFileSync(path.join(REPO, "overlay/mods/mark-agents-unread/main.js"), "utf8");
  const toastMain = fs.readFileSync(path.join(REPO, "overlay/mods/toast-names/main.js"), "utf8");

  assert.equal(OPEN_ISOLATION_KEY, "spaces-sidebar.openIsolation");
  assert.equal(MACHINE_META_KEY, "spaces-sidebar.machineMeta");

  // spaces-sidebar publishes machineMeta, listens for OPEN_ISOLATION_KEY, filters muted agents from machine urgency, and renders multi-peer shared pill
  assert.match(sbMain, /setShared\(MACHINE_META_KEY,\s*normalizeMachineMetaMap\(/);
  assert.match(sbMain, /shared\(OPEN_ISOLATION_KEY\)/);
  assert.match(sbMain, /openIsolationDialog\(/);
  assert.match(sbMain, /if \(isAgentMuted\(mutedStore,\s*a\)\) continue;/);
  assert.match(sbMain, /共享·\$\{peerRisk\.peerCount\}人/);

  // mark-agents-unread exposes direct machine mute & Session isolation from Agents right-click menu + peer-aware tooltip
  assert.match(agMenu, /静音此机/);
  assert.match(agMenu, /专属 Session 隔离…/);
  assert.match(agMenu, /setShared\(OPEN_ISOLATION_KEY/);
  assert.match(agMain, /共享·\$\{peerRisk\.peerCount\}人（右键可隔离\/静音）/);
  assert.match(agMain, /default（右键可隔离\/静音）/);

  // toast-names suppresses muted agent/machine focus toasts
  assert.match(toastMain, /shouldSuppressToast\(/);
  assert.match(toastMain, /closeOverlay\(p\.overlay\)/);
});

test("MI9: buildAddMachineArgs defaults to --session <slug>, supports opt-out, validates slug, and builds clean CLI fallback", () => {
  const iso = buildAddMachineArgs("  alice@devbox  ", { isolate: true, sessionName: "alice" });
  assert.equal(iso.ok, true);
  assert.equal(iso.session, "alice");
  assert.deepEqual(iso.args, ["machine", "add", "alice@devbox", "--session", "alice", "--json"]);
  assert.deepEqual(iso.cliArgs, ["machine", "add", "alice@devbox", "--session", "alice"]);

  const noJson = buildAddMachineArgs("devbox", { isolate: true, sessionName: "dev_1", json: false });
  assert.equal(noJson.ok, true);
  assert.deepEqual(noJson.args, ["machine", "add", "devbox", "--session", "dev_1"]);
  assert.deepEqual(noJson.cliArgs, ["machine", "add", "devbox", "--session", "dev_1"]);

  const optOut = buildAddMachineArgs("devbox", { isolate: false, sessionName: "ignored" });
  assert.equal(optOut.ok, true);
  assert.equal(optOut.session, null);
  assert.deepEqual(optOut.args, ["machine", "add", "devbox", "--json"]);
  assert.deepEqual(optOut.cliArgs, ["machine", "add", "devbox"]);

  // Empty target and invalid session names rejected cleanly
  assert.equal(buildAddMachineArgs("   ", { isolate: true, sessionName: "alice" }).ok, false);
  assert.equal(buildAddMachineArgs("devbox", { isolate: true, sessionName: "default" }).ok, false);
  assert.equal(buildAddMachineArgs("devbox", { isolate: true, sessionName: "bad slug" }).ok, false);
  assert.equal(buildAddMachineArgs("devbox", { isolate: true, sessionName: "a".repeat(33) }).ok, false);
});

test("MI10: parseDefaultPeersJson handles 0/1/2/3+ peers, malformed JSON, empty stdout, prototype keys, and sorted deduped names", () => {
  assert.deepEqual(parseDefaultPeersJson(""), { ok: false, peerCount: 0, peers: [] });
  assert.deepEqual(parseDefaultPeersJson("   "), { ok: false, peerCount: 0, peers: [] });
  assert.deepEqual(parseDefaultPeersJson("{not-json"), { ok: false, peerCount: 0, peers: [] });
  assert.deepEqual(parseDefaultPeersJson("[]"), { ok: false, peerCount: 0, peers: [] });
  assert.deepEqual(parseDefaultPeersJson("null"), { ok: false, peerCount: 0, peers: [] });

  assert.deepEqual(parseDefaultPeersJson("{}"), { ok: true, peerCount: 0, peers: [] });
  assert.deepEqual(
    parseDefaultPeersJson(JSON.stringify({ peer1: { name: "alice-laptop", calls_me: "devbox" } })),
    { ok: true, peerCount: 1, peers: ["alice-laptop"] },
  );

  // Deduplicates display names, sorts alphabetically, falls back to key prefix, and strips prototype keys
  const raw = '{"__proto__":{"name":"evil"},"constructor":{"name":"bad"},"p-003":{"name":"carol-mac"},"p-001":{"name":"alice-mbp"},"p-002":{"name":"bob-win"},"p-004":{"name":"alice-mbp"},"abcdef123456":{"name":""}}';
  const parsed = parseDefaultPeersJson(raw);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.peerCount, 5);
  assert.deepEqual(parsed.peers, ["abcdef12", "alice-mbp", "bob-win", "carol-mac"]);
});

test("MI11: classifySharedDefaultRisk separates isolated, multi-peer, solo-default, and unknown-default with zero-noise solo invariant", () => {
  const sharedHost = { name: "devbox", target: "alice@devbox", session: null };
  const isolatedHost = { name: "devbox", target: "alice@devbox", session: "alice" };

  assert.deepEqual(classifySharedDefaultRisk(isolatedHost, { ok: true, peerCount: 4, peers: ["alice", "bob"] }), {
    kind: "isolated",
    peerCount: 0,
    peers: [],
    isMultiPeer: false,
  });

  assert.deepEqual(classifySharedDefaultRisk(sharedHost, { ok: true, peerCount: 3, peers: ["alice", "bob", "carol"] }), {
    kind: "multi-peer",
    peerCount: 3,
    peers: ["alice", "bob", "carol"],
    isMultiPeer: true,
  });

  // Zero-noise invariant: solo hosts (0 or 1 peer) and unprobed hosts are NOT multi-peer
  assert.deepEqual(classifySharedDefaultRisk(sharedHost, { ok: true, peerCount: 1, peers: ["alice"] }), {
    kind: "solo-default",
    peerCount: 1,
    peers: ["alice"],
    isMultiPeer: false,
  });
  assert.deepEqual(classifySharedDefaultRisk(sharedHost, { ok: true, peerCount: 0, peers: [] }), {
    kind: "solo-default",
    peerCount: 0,
    peers: [],
    isMultiPeer: false,
  });
  assert.deepEqual(classifySharedDefaultRisk(sharedHost, null), {
    kind: "unknown-default",
    peerCount: 0,
    peers: [],
    isMultiPeer: false,
  });
  assert.deepEqual(classifySharedDefaultRisk(sharedHost, { ok: false, peerCount: 0, peers: [] }), {
    kind: "unknown-default",
    peerCount: 0,
    peers: [],
    isMultiPeer: false,
  });

  // normalizeMachineMetaMap preserves peer probe metadata safely
  const meta = normalizeMachineMetaMap([
    { name: "devbox", target: "devbox", state: "connected", peerProbeOk: true, peerCount: 2, peers: ["alice", "bob", "", 123] },
  ]);
  assert.equal(meta.devbox.peerProbeOk, true);
  assert.equal(meta.devbox.peerCount, 2);
  assert.deepEqual(meta.devbox.peers, ["alice", "bob"]);
  assert.equal(SHARED_DISMISSED_KEY, "spaces-sidebar.sharedPromptDismissed");
  assert.equal(PEER_PROBE_TTL_MS, 180_000);
  assert.equal(PEER_PROBE_RETRY_MS, 60_000);
});

test("MI12: carry-over candidate collection, resume argv builders, remote shell wrapping, and space grouping", () => {
  // Resume argv builders across all 6 agents + shell
  assert.deepEqual(
    buildCarryOverResumeArgv({ agentKind: "claude", sessionId: "11111111-2222-3333-4444-555555555555", argv: ["claude", "--resume", "11111111-2222-3333-4444-555555555555"] }),
    ["claude", "--resume", "11111111-2222-3333-4444-555555555555"],
  );
  assert.deepEqual(
    buildCarryOverResumeArgv({
      agentKind: "claude",
      sessionId: "11111111-2222-3333-4444-555555555555",
      foregroundArgv: ["claude", "--dangerously-skip-permissions", "--resume", "11111111-2222-3333-4444-555555555555"],
    }),
    ["claude", "--dangerously-skip-permissions", "--resume", "11111111-2222-3333-4444-555555555555"],
  );
  assert.deepEqual(
    buildCarryOverResumeArgv({ agentKind: "codex", sessionId: "cx-999" }),
    ["codex", "--no-daemon", "resume", "cx-999"],
  );
  assert.deepEqual(
    buildCarryOverResumeArgv({ agentKind: "agy", sessionId: "conv-abc123" }),
    ["agy", "--conversation", "conv-abc123"],
  );
  assert.deepEqual(
    buildCarryOverResumeArgv({ agentKind: "opencode", sessionId: "oc-42" }),
    ["opencode", "--session", "oc-42"],
  );
  assert.deepEqual(
    buildCarryOverResumeArgv({ agentKind: "pi", sessionId: "pi-77" }),
    ["pi", "--session", "pi-77"],
  );
  assert.deepEqual(
    buildCarryOverResumeArgv({ agentKind: "gemini", sessionId: "gem-88" }),
    ["gemini", "--resume", "gem-88"],
  );
  assert.equal(buildCarryOverResumeArgv({ agentKind: "shell", sessionId: "abc" }), null);
  assert.equal(buildCarryOverResumeArgv({ agentKind: "claude", sessionId: "" }), null);

  // Remote shell wrapping (POSIX with quoting & Windows PowerShell)
  assert.deepEqual(
    buildRemoteCarryOverShellArgv(["claude", "--resume", "sid-1"], "/home/alice/my repo"),
    ["/bin/sh", "-c", "cd '/home/alice/my repo' && exec claude --resume sid-1"],
  );
  assert.deepEqual(
    buildRemoteCarryOverShellArgv(["codex", "--no-daemon", "resume", "cx-1"], ""),
    ["/bin/sh", "-c", "exec codex --no-daemon resume cx-1"],
  );
  assert.deepEqual(
    buildRemoteCarryOverShellArgv(["agy", "--conversation", "c-1"], "C:\\Users\\alice\\repo"),
    ["powershell.exe", "-NoExit", "-Command", "Set-Location -LiteralPath 'C:\\Users\\alice\\repo'; & 'agy' '--conversation' 'c-1'"],
  );
  assert.equal(buildRemoteCarryOverShellArgv(null, "/home/alice"), null);

  // Direct session ID & wrapped -lc / .jsonl extraction
  assert.equal(
    extractCarryOverSessionId({ agent_session_path: "/home/alice/.claude/projects/repo/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl" }),
    "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  );
  assert.equal(
    extractCarryOverSessionId({ argv: ["/bin/sh", "-lc", "cd /home/alice/app && exec codex --no-daemon resume sess_xyz99"] }),
    "sess_xyz99",
  );
  assert.equal(
    detectCarryOverAgentKind({ argv: ["/bin/sh", "-c", "cd /home/alice/app && exec agy --conversation conv_12345"] }),
    "agy",
  );

  // Candidate collection: multi-peer defaults unchecked; sorts resumable before shell; groups tabs sharing repo cwd
  const snapshot = {
    spaces: [
      { id: "devbox/sp1", machine: "devbox", name: "app", folder: "/home/alice/app", tabs: [{ id: "tb1", name: "Claude API" }, { id: "tb2", name: "Codex Fix" }, { id: "tb3", name: "Logs" }] },
      { id: "devbox/sp2", machine: "devbox", name: "docs", folder: "/home/alice/docs", tabs: [{ id: "tb4", name: "Gemini" }] },
    ],
    panes: [
      { pane: "p1", tab: "tb1", terminal: "devbox/t1", cwd: "/home/alice/app" },
      { pane: "p2", tab: "tb2", terminal: "devbox/t2", cwd: "/home/alice/app" },
      { pane: "p3", tab: "tb3", terminal: "devbox/t3", cwd: "/home/alice/app" },
      { pane: "p4", tab: "tb4", terminal: "devbox/t4", cwd: "/home/alice/docs" },
    ],
    agents: [
      { address: "devbox/t1", pane: "p1", space: "devbox/sp1", program: { key: "claude" }, status: "working" },
      { address: "devbox/t2", pane: "p2", space: "devbox/sp1", program: { key: "codex" }, status: "idle" },
      { address: "devbox/t4", pane: "p4", space: "devbox/sp2", program: { key: "gemini" }, status: "idle" },
    ],
    terminals: [
      { address: "devbox/t3", state: "live", cwd: "/home/alice/app", title: "bash", argv: ["/bin/bash"] },
      { address: "devbox/t1", state: "live", agent_session_id: "cl-111", foreground: { argv: ["claude", "--dangerously-skip-permissions", "--resume", "cl-111"] } },
      { address: "devbox/t2", state: "live", labels: { "herdr.session": "cx-222" } },
      { address: "devbox/t4", state: "live", argv: ["gemini", "--resume=gem-444"] },
      { address: "devbox/t-dead", state: "exited", agent_session_id: "dead-1" },
      { address: "otherbox/t9", state: "live", agent_session_id: "other-9" },
      { address: "t-local", state: "live", agent_session_id: "local-1" },
    ],
  };

  const multiPeerCandidates = collectCarryOverCandidates("devbox", snapshot, { defaultChecked: false });
  assert.equal(multiPeerCandidates.length, 4);
  assert.equal(multiPeerCandidates.every((c) => c.checked === false), true, "multi-peer must default to unchecked");
  // Resumable agents sorted ahead of shell
  assert.deepEqual(multiPeerCandidates.map((c) => c.address), ["devbox/t1", "devbox/t2", "devbox/t4", "devbox/t3"]);
  assert.equal(multiPeerCandidates[0].canResume, true);
  assert.deepEqual(multiPeerCandidates[0].resumeArgv, ["claude", "--dangerously-skip-permissions", "--resume", "cl-111"]);
  assert.equal(multiPeerCandidates[3].canResume, false);
  assert.equal(multiPeerCandidates[3].agentKind, "shell");

  const soloCandidates = collectCarryOverCandidates("devbox", snapshot, { defaultChecked: true });
  assert.deepEqual(soloCandidates.map((c) => c.checked), [true, true, true, false]);

  // Grouping merges devbox/t1 and devbox/t2 into one space group for /home/alice/app
  const groups = groupCarryOverBySpace(multiPeerCandidates.slice(0, 3));
  assert.equal(groups.length, 2);
  assert.equal(groups[0].spaceName, "app");
  assert.equal(groups[0].cwd, "/home/alice/app");
  assert.deepEqual(groups[0].items.map((x) => x.address), ["devbox/t1", "devbox/t2"]);

  // Fresh interactive remote agent (no --resume in argv) falls back to SpaceSessions catalogLinks
  const freshRes = collectCarryOverCandidates(
    "devbox",
    {
      terminals: [{ address: "devbox/t9", state: "live", agent: "claude-code", cwd: "/home/alice/app", argv: ["claude"] }],
      catalogLinks: { "devbox/t9": "devbox:claude:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" },
    },
    { defaultChecked: true },
  );
  assert.equal(freshRes.length, 1);
  assert.equal(freshRes[0].canResume, true);
  assert.equal(freshRes[0].sessionId, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  assert.deepEqual(freshRes[0].resumeArgv, ["claude", "--resume", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"]);
  assert.equal(groups[1].spaceName, "docs");
  assert.deepEqual(groups[1].items.map((x) => x.address), ["devbox/t4"]);
});

test("MI13: machine-add-isolated mod contract and all 4 workbench entry points routed away from built-in machine-add", () => {
  const modJsonPath = path.join(REPO, "overlay/mods/machine-add-isolated/mod.json");
  const modMainPath = path.join(REPO, "overlay/mods/machine-add-isolated/main.js");
  assert.equal(fs.existsSync(path.join(REPO, "overlay/mods/machine-add")), false, "must not collide with built-in machine-add");

  const modJson = JSON.parse(fs.readFileSync(modJsonPath, "utf8"));
  assert.equal(modJson.place, "none");
  assert.equal(modJson.overlay?.kind, "dialog");

  const modMain = fs.readFileSync(modMainPath, "utf8");
  assert.match(modMain, /this\.isolate\s*=\s*true/);
  assert.match(modMain, /buildAddMachineArgs\(/);
  assert.match(modMain, /defaultIsolatedSessionName\(/);
  assert.match(modMain, /ma-isolate-toggle/);

  // All 4 workbench entry points must target machine-add-isolated, with zero remaining built-in machine-add opens
  const entryFiles = [
    "overlay/mods/spaces-sidebar/menu.js",
    "overlay/mods/spaces-sidebar/main.js",
    "overlay/mods/side-names/menus.js",
    "overlay/mods/side-names/spaces.js",
  ];
  for (const rel of entryFiles) {
    const src = fs.readFileSync(path.join(REPO, rel), "utf8");
    assert.match(src, /machine-add-isolated/, `${rel} must route to machine-add-isolated`);
    assert.doesNotMatch(src, /name:\s*["']machine-add["']/, `${rel} must not mod.open built-in machine-add`);
    assert.doesNotMatch(src, /mod:\s*["']machine-add["']/, `${rel} must not openOverlay built-in machine-add`);
  }
});

test("MI14: end-to-end wiring for peers.json probe, multi-peer banner, carry-over checklist, and non-destructive restore", () => {
  const sbMain = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/main.js"), "utf8");
  const sbMenu = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/menu.js"), "utf8");
  const sbNaming = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/naming.js"), "utf8");

  // Low-frequency peers.json probe + multi-peer clickable pill + dismissible banner
  assert.match(sbMain, /probeSharedPeers\(/);
  assert.match(sbMain, /herdr-core\/default\/peers\.json/);
  assert.match(sbMain, /parseDefaultPeersJson\(/);
  assert.match(sbMain, /classifySharedDefaultRisk\(/);
  assert.match(sbMain, /machine-shared-\$\{m\}/);
  assert.match(sbMain, /spaces-shared-banner/);
  assert.match(sbMain, /spaces-shared-isolate/);
  assert.match(sbMain, /spaces-shared-dismiss/);
  assert.match(sbMain, /SHARED_DISMISSED_KEY/);

  // Single isolation dialog builder (menu.js delegates via OPEN_ISOLATION_KEY)
  assert.match(sbMenu, /setShared\(OPEN_ISOLATION_KEY/);
  assert.match(sbMain, /collectCarryOverCandidates\(/);

  // naming.js carry-over checklist
  assert.match(sbNaming, /this\.selectedCarry/);
  assert.match(sbNaming, /nm-carry-list/);
  assert.match(sbNaming, /nm-carry-all/);
  assert.match(sbNaming, /nm-carry-none/);
  assert.match(sbNaming, /carryOver/);

  // Post-switch non-destructive restore in main.js (uses focus: false and never sends close/kill to old default terminals)
  assert.match(sbMain, /async restoreCarriedSessions\(/);
  assert.match(sbMain, /groupCarryOverBySpace\(/);
  assert.match(sbMain, /buildRemoteCarryOverShellArgv\(/);
  const restoreIdx = sbMain.indexOf("async restoreCarriedSessions(");
  const switchIdx = sbMain.indexOf("switchMachineSession(");
  assert.ok(restoreIdx > 0 && switchIdx > restoreIdx);
  const restoreSlice = sbMain.slice(restoreIdx, switchIdx);
  assert.match(restoreSlice, /focus:\s*false/);
  assert.doesNotMatch(restoreSlice, /pane\.close|tab\.close|space\.close|kill/i);
});
