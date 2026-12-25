// Property tests & formal safety proofs for Pillars 2 & 3:
// Agent Launch Profiles, FIFO Prompt Queue, 1-RTT Handoff, and Safe Worktree Lifecycle.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

import {
  DEFAULT_PROFILES, buildLaunchArgv, deleteProfile, formatEnvText,
  joinArgs, loadProfilesStore, parseEnvText, resolvePickerProfiles, resolveTargetPlatform,
  splitArgs, upsertProfile,
} from "../overlay/mods/agent-orchestrator/profiles-core.js";
import {
  beforeRemoval, canDrainTerminal, claimItem, claimNextItem, clearQueue, createQueueStore, editItem, enqueueItem,
  extractTerminalStatus, finishInFlight, holdQueueForRestart, isTerminalReady, moveItem, moveQueue, normalizeQueueStore, observeTerminalStatus,
  putBackItems, queueCountsMap, releaseQueueRestartHold, removeItem, requeueInFlight, resolveHandoffDestination, setPaused, trackGoneTerminals,
} from "../overlay/mods/agent-orchestrator/queue-core.js";
import {
  buildHandoffGitScript, packHandoffPrompt, parseHandoffGitOutput, stripAnsi,
} from "../overlay/mods/agent-orchestrator/handoff-core.js";
import {
  branchEnds, buildPrRefspec, buildWorktreeInspectScript, computeWorktreePath,
  evaluateWorktreeCleanup, parseWorktreeInspectOutput, slugifyBranch, remoteIsRepo,
} from "../overlay/mods/agent-orchestrator/worktree-core.js";
import { mulberry32 } from "./fuzz-rng.mjs";

const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const word = (rng, letters, most) => Array.from({ length: Math.floor(rng() * (most + 1)) }, () => pick(rng, letters)).join("");

test("AO1: 150-round Launch Profile CRUD, splitArgs, env & argv invariants", () => {
  const rng = mulberry32(1001);
  let store = loadProfilesStore("{{corrupted json");
  assert.equal(store.profiles.length, DEFAULT_PROFILES.length);

  assert.deepEqual(splitArgs('--model opus --system "hello world" \'single arg\''), [
    "--model", "opus", "--system", "hello world", "single arg",
  ]);
  // On Windows a backslash is part of a path.
  assert.deepEqual(splitArgs(String.raw`--config C:\Users\me\x.json "D:\My Dir\y" \\box\share\z C:\end\ --note "say \"hi\""`),
    ["--config", String.raw`C:\Users\me\x.json`, String.raw`D:\My Dir\y`, String.raw`\\box\share\z`, "C:\\end\\", "--note", 'say "hi"']);
  assert.deepEqual([splitArgs(String.raw`.\cfg\x.json`, true), splitArgs(String.raw`a\ b \\n`)], [[String.raw`.\cfg\x.json`], ["a b", String.raw`\n`]], "and elsewhere it is what a shell takes it for");
  assert.deepEqual(parseEnvText("FOO=bar\n# comment\n1INVALID=x\nAPI_MODE=fast"), {
    FOO: "bar",
    API_MODE: "fast",
  });
  assert.equal(formatEnvText({ A: "1", B: "2" }), "A=1\nB=2");

  // Reject empty or NUL commands
  assert.equal(upsertProfile(store, { name: "bad", command: "" }).ok, false);
  assert.equal(upsertProfile(store, { name: "bad", command: "claude\0evil" }).ok, false);

  for (let i = 0; i < 150; i++) {
    const r = rng();
    if (r < 0.6) {
      const hasEnv = rng() < 0.5;
      const res = upsertProfile(store, {
        id: `p-${i % 12}`,
        name: `Profile ${i}`,
        command: ["claude", "codex", "agy", "opencode"][i % 4],
        args: `--model m${i % 3}`,
        env: hasEnv ? { MODEL_TIER: `t${i % 2}` } : {},
      });
      assert.equal(res.ok, true);
      store = res.store;
      const argv = buildLaunchArgv(res.profile);
      assert.ok(Array.isArray(argv) && argv.length >= 1);
      if (hasEnv) assert.equal(argv[0], "/usr/bin/env");
    } else {
      const victim = store.profiles[Math.floor(rng() * store.profiles.length)];
      store = deleteProfile(store, victim.id);
    }
    assert.ok(store.profiles.length >= 1, "profiles store must never become empty");
    assert.ok(store.profiles.some((p) => p.id === store.defaultId), "defaultId must always exist");
  }
});

test("AO2: 300-step adversarial Prompt Queue safety proof (NEVER drains on blocked/working/exited/paused/inFlight/unsettled)", () => {
  const rng = mulberry32(2026);
  const store = createQueueStore();
  const addr = "t42";
  const statuses = ["working", "blocked", "idle", "done", "unknown"];
  let now = 10000;
  let seq = 0;
  const delivered = [];

  for (let step = 0; step < 300; step++) {
    now += Math.floor(rng() * 600) + 100;
    const op = rng();
    if (op < 0.25) {
      enqueueItem(store, addr, `task-${++seq}`, now);
    } else if (op < 0.32) {
      setPaused(store, addr, rng() < 0.5);
    } else if (op < 0.38 && store.byTerminal[addr]?.items.length >= 2) {
      moveItem(store, addr, store.byTerminal[addr].items[0].id, 1);
    }

    const isExited = rng() < 0.1;
    const status = statuses[Math.floor(rng() * statuses.length)];
    const liveTerm = isExited ? { address: addr, state: "exited", status: "idle" } : { address: addr, state: "live", status };
    observeTerminalStatus(store, addr, liveTerm, now);

    const allowed = canDrainTerminal(store, addr, liveTerm, now, 800);
    const entry = store.byTerminal[addr];
    if (allowed) {
      // Formal post-condition proof: every safety invariant MUST hold when allowed === true.
      assert.equal(liveTerm.state, "live");
      assert.ok(liveTerm.status === "idle" || liveTerm.status === "done");
      assert.equal(entry.paused, false);
      assert.equal(entry.inFlight, false);
      assert.ok(entry.items.length > 0);
      assert.ok(entry.idleSince != null && (now - entry.idleSince) >= 800);

      const claimed = claimNextItem(store, addr);
      assert.ok(claimed);
      assert.equal(canDrainTerminal(store, addr, liveTerm, now, 800), false, "must never double-drain while inFlight");

      if (rng() < 0.2) {
        // Simulate failure -> requeued at head & auto-paused.
        finishInFlight(store, addr, false, "simulated error", claimed);
        assert.equal(entry.paused, true);
        assert.equal(entry.items[0].id, claimed.id);
      } else {
        finishInFlight(store, addr, true);
        delivered.push(claimed.text);
      }
    } else if (entry) {
      // Verify blocked/working/exited NEVER passes canDrainTerminal.
      if (status === "blocked" || status === "working" || isExited) {
        assert.equal(allowed, false);
      }
    }
  }

  // Regression proof: extractTerminalStatus & isTerminalReady handle BOTH `hc ls` string status
  // AND `hc get --json` nested object `{ app, msg, state }`.
  assert.equal(extractTerminalStatus({ status: "idle" }), "idle");
  assert.equal(extractTerminalStatus({ status: { app: "antigravity", msg: "ok", state: "done" } }), "done");
  assert.equal(extractTerminalStatus({ status: { app: "claude", msg: "wait", state: "blocked" } }), "blocked");
  assert.equal(isTerminalReady({ state: "live", status: { app: "antigravity", state: "done" } }), true);
  assert.equal(isTerminalReady({ state: "live", status: { app: "antigravity", state: "idle" } }), true);
  assert.equal(isTerminalReady({ state: "live", status: { app: "antigravity", state: "working" } }), false);
  assert.equal(isTerminalReady({ state: "live", status: { app: "antigravity", state: "blocked" } }), false);
  assert.equal(isTerminalReady({ state: "exited", status: { app: "antigravity", state: "done" } }), false);

  // queueCountsMap stays consistent, and a closed terminal with nothing queued leaves no entry behind.
  clearQueue(store, addr);
  enqueueItem(store, "t99", "hello", now);
  assert.equal(queueCountsMap(store).t99.count, 1);
  assert.equal(removeItem(store, store.byTerminal.t99.items[0].id), true);
  assert.equal(queueCountsMap(store).t99, undefined);
  enqueueItem(store, "t-dead", "bye", now);
  assert.equal(trackGoneTerminals(store, new Map([["t99", {}]]), [{ name: null, layout: "ready" }], now).changed, true);
  assert.deepEqual(Object.keys(store.byTerminal), ["t99", "t-dead"]);
});

test("AO2c: an item on its way can't be changed or taken twice, and one that was not sent goes back to its place", () => {
  const store = createQueueStore(), [a, b, c] = ["a", "b", "c"].map((text) => enqueueItem(store, "t1", text, 1)), entry = store.byTerminal.t1;
  const order = () => entry.items.map((x) => x.text).join("");
  assert.equal(claimItem(store, "t1", b.id, 5).text, "b");
  assert.deepEqual([editItem(store, b.id, "B"), claimItem(store, "t1", c.id, 5), claimItem(store, "t1", b.id, 5), order()], [false, null, null, "ac"]);
  requeueInFlight(store, "t1");
  assert.deepEqual([order(), Object.keys(entry.items[1]).sort()], ["abc", ["createdAt", "id", "text"]]);
  claimItem(store, "t1", c.id, 5);
  finishInFlight(store, "t1", false, "no", c);
  assert.deepEqual([order(), entry.paused], ["abc", true]);
  assert.equal(claimNextItem(store, "t1"), null, "a paused queue sends nothing by itself");
  assert.deepEqual([editItem(store, b.id, "  "), editItem(store, b.id, " B2 "), order()], [false, true, "aB2c"]);
  setPaused(store, "t1", false);
  observeTerminalStatus(store, "t1", { state: "live", status: "idle" }, 1000);
  entry.editing = a.id;
  assert.equal(canDrainTerminal(store, "t1", { state: "live", status: "idle" }, 9000), false);
  assert.equal(normalizeQueueStore(JSON.stringify(store)).byTerminal.t1.editing, undefined, "a crash does not leave an item locked");
  entry.editing = null;
  assert.equal(canDrainTerminal(store, "t1", { state: "live", status: "idle" }, 9000), true);
  // The session restarts in a new terminal while an item is open: nobody could unlock it there.
  entry.editing = a.id;
  releaseQueueRestartHold(store, "t1", null, { sameSession: true, newAddr: "t9" });
  observeTerminalStatus(store, "t9", { state: "live", status: "idle" }, 10000);
  assert.equal(canDrainTerminal(store, "t9", { state: "live", status: "idle" }, 19000), true);
});

test("AO2d: a queue that was stopped stays stopped, and says why, whatever comes late, twice or at the same time", () => {
  const here = [{ name: null, layout: "ready" }], live = (created_ms) => new Map([["t1", { title: "one", created_ms }]]);
  const queue = (addr = "t1", store = createQueueStore()) => { const item = enqueueItem(store, addr, `for ${addr}`, 1000, 7); return { store, entry: store.byTerminal[addr], item }; };
  const same = { sameSession: true };

  // A release that comes a second time, after the person has paused the queue.
  let { store, entry, item } = queue();
  holdQueueForRestart(store, "t1", "r1", 1000);
  assert.equal(releaseQueueRestartHold(store, "t1", "r1", same).paused, false);
  setPaused(store, "t1", true);
  assert.equal(releaseQueueRestartHold(store, "t1", "r1", same).code, "token-mismatch");
  assert.equal(entry.paused, true);

  // A restart that never reported back says so. The next one that does lets the queue go on.
  ({ store, entry } = queue());
  holdQueueForRestart(store, "t1", "r1", 1000, 5000);
  trackGoneTerminals(store, live(7), here, 7000);
  assert.match(entry.lastError, /重启/);
  holdQueueForRestart(store, "t1", "r2", 8000);
  releaseQueueRestartHold(store, "t1", "r2", same);
  assert.deepEqual([entry.paused, entry.lastError], [false, null]);

  ({ store, entry, item } = queue());
  enqueueItem(store, "t1", "second", 1000);
  holdQueueForRestart(store, "t1", "r1", 1000, 5000);
  claimItem(store, "t1", item.id, 7000);
  assert.match(entry.lastError, /重启/, "sending one by hand hides why the others wait");

  // Another terminal under the address, during a restart, and while the only prompt is on its way.
  ({ store, entry } = queue());
  holdQueueForRestart(store, "t1", "r1", 1000);
  trackGoneTerminals(store, live(8), here, 2000);
  releaseQueueRestartHold(store, "t1", "r1", same);
  assert.equal(entry.paused, true, "the end of the restart sets it going for another terminal");
  assert.match(entry.lastError, /不是排队时的那个/);
  ({ store, entry } = queue());
  claimNextItem(store, "t1", 1000);
  trackGoneTerminals(store, live(8), here, 2000);
  requeueInFlight(store, "t1");
  assert.deepEqual([entry.paused, entry.items.length], [true, 1]);

  // Queued for a closed terminal and resumed: whose it was is not known, so the next terminal there does not get it.
  store = createQueueStore();
  enqueueItem(store, "t1", "for a closed one", 1000);
  for (const at of [1000, 60000]) trackGoneTerminals(store, new Map(), here, at);
  setPaused(store, "t1", false);
  trackGoneTerminals(store, live(8), here, 61000);
  assert.equal(store.byTerminal.t1.paused, true);

  // A stopped queue moves with its session into one that waits for a restart of its own.
  ({ store } = queue());
  enqueueItem(store, "t2", "second", 1000);
  finishInFlight(store, "t1", false, "nobody knows", claimNextItem(store, "t1", 1000));
  holdQueueForRestart(store, "t1", "r1", 1000);
  holdQueueForRestart(store, "t2", "r2", 1000);
  releaseQueueRestartHold(store, "t1", "r1", { ...same, newAddr: "t2" });
  releaseQueueRestartHold(store, "t2", "r2", same);
  assert.deepEqual([store.byTerminal.t2.paused, store.byTerminal.t2.items.length], [true, 2]);

  // The queue has gone to another terminal, and a click in the old one comes after that.
  ({ store, entry, item } = queue());
  moveQueue(store, "t1", "t2");
  assert.deepEqual([editItem(store, item.id, "changed"), store.byTerminal.t2.items[0].text, removeItem(store, item.id), store.byTerminal.t2.items.length], [true, "changed", true, 0]);

  // Undo: once, although it comes twice, with the reason, and not for another terminal. "Clear" takes what the person saw.
  ({ store, entry, item } = queue());
  finishInFlight(store, "t1", false, "nobody knows", claimNextItem(store, "t1", 1000));
  const was = beforeRemoval(entry), later = enqueueItem(store, "t1", "typed after the click", 2000);
  assert.equal(entry.lastError, "nobody knows", "a new prompt takes the reason away");
  clearQueue(store, "t1", [item.id]);
  assert.deepEqual(entry.items, [later]);
  setPaused(store, "t1", false);
  putBackItems(store, "t1", [item], [], was);
  putBackItems(store, "t1", [item], [], was);
  assert.deepEqual([entry.items.map((x) => x.id), entry.paused, entry.lastError], [[item.id, later.id], true, "nobody knows"]);
  ({ store, entry, item } = queue());
  const old = beforeRemoval(entry);
  clearQueue(store, "t1");
  trackGoneTerminals(store, live(8), here, 2000);
  putBackItems(store, "t1", [item], [], old);
  assert.equal(entry.paused, true, "a prompt that was taken back goes to another terminal");

  // The pause of an empty queue: a machine that is away for a while, a terminal that is out of the list for a moment.
  for (const [addr, layout, kept] of [["box/t1", "unavailable", true], ["t1", "ready", false]]) {
    store = createQueueStore();
    setPaused(store, addr, true);
    const at = [{ name: addr === "t1" ? null : "box", layout }];
    trackGoneTerminals(store, new Map(), at, 1000);
    assert.equal(store.byTerminal[addr]?.paused, true);
    trackGoneTerminals(store, new Map(), at, 60000);
    trackGoneTerminals(store, new Map(), at, 120000);
    assert.equal(store.byTerminal[addr]?.paused ?? false, kept, addr);
  }
});

test("AO2b: what is queued for a terminal that is gone stays 30 days after it was closed, as long as it takes while its machine is away, and never reaches another terminal", () => {
  const DAY = 86400000, here = { name: null, layout: "ready" }, box = (layout) => [here, { name: "box", layout }];
  const make = (addr) => { const s = createQueueStore(); enqueueItem(s, addr, "mine", 0); trackGoneTerminals(s, new Map([[addr, { title: "Claude", created_ms: 5 }]]), box("ready"), 0); return s; };
  const reload = (s) => normalizeQueueStore(JSON.stringify(s), 0);

  let s = make("box/t1");
  for (let day = 0; day < 400; day += 10) { trackGoneTerminals(s, new Map(), box("unavailable"), day * DAY); if (day % 50 === 0) s = reload(s); }
  assert.deepEqual([s.byTerminal["box/t1"].items[0].text, s.byTerminal["box/t1"].goneAt], ["mine", null]);
  trackGoneTerminals(s, new Map([["box/t1", { title: "Claude", created_ms: 5 }]]), box("ready"), 400 * DAY);
  assert.deepEqual([s.byTerminal["box/t1"].gone, s.byTerminal["box/t1"].paused], ["", true]);

  s = make("box/t1");
  assert.deepEqual(trackGoneTerminals(s, new Map(), box("ready"), 1000).closed, [], "a machine may be ready before its terminals are listed");
  assert.deepEqual(trackGoneTerminals(s, new Map(), box("ready"), 7000).closed, [{ addr: "box/t1", title: "Claude", count: 1 }]);
  s = reload(s); // a restart of the app neither says it again nor starts the 30 days again
  for (const at of [7000 + DAY, 7000 + 29 * DAY]) assert.deepEqual(trackGoneTerminals(s, new Map(), box("ready"), at).closed, []);
  assert.equal(s.byTerminal["box/t1"].title, "Claude");
  // Back for a while: the next time it is closed, the 30 days begin then.
  const back = reload(s);
  trackGoneTerminals(back, new Map([["box/t1", { title: "Claude", created_ms: 5 }]]), box("ready"), 7000 + 30 * DAY);
  for (const at of [40 * DAY, 40 * DAY + 6000, 41 * DAY]) trackGoneTerminals(back, new Map(), box("ready"), at);
  assert.equal(back.byTerminal["box/t1"].items.length, 1);
  trackGoneTerminals(s, new Map(), box("ready"), 7000 + 31 * DAY);
  assert.deepEqual(s.byTerminal, {});

  // The core that a terminal belonged to was thrown away, and a new one counts from t1 again.
  s = reload(make("t1"));
  trackGoneTerminals(s, new Map([["t1", { title: "Codex", created_ms: 9 }]]), [here], 1000);
  assert.deepEqual([s.byTerminal.t1.paused, s.byTerminal.t1.items.length], [true, 1]);
});

test("AO3: real-git 1-RTT Handoff script collects branch, status, staged & unstaged diff stat", { skip: process.platform === "win32" && "POSIX sh remote script" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-ao3-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "feat/handoff");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");
    writeFileSync(join(dir, "a.js"), "export const x = 1;\n");
    writeFileSync(join(dir, "b.js"), "export const y = 2;\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");

    writeFileSync(join(dir, "a.js"), "export const x = 42;\n");
    git("add", "a.js");
    writeFileSync(join(dir, "b.js"), "export const y = 99;\n");

    const boundary = "HERDR_AO3_BOUNDARY";
    const out = execFileSync("sh", ["-c", buildHandoffGitScript(), "ao3", boundary, dir], { encoding: "utf8" });
    const parsed = parseHandoffGitOutput(out, boundary);
    assert.equal(parsed.isGit, true);
    assert.equal(parsed.branch, "feat/handoff");
    assert.match(parsed.status, /M\s+a\.js/);
    assert.match(parsed.status, /M\s+b\.js/);
    assert.match(parsed.stagedStat, /a\.js/);
    assert.match(parsed.diffStat, /b\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AO4: 200-round ANSI strip & strict maxChars budget fuzz on packHandoffPrompt", () => {
  const rng = mulberry32(404);
  assert.equal(stripAnsi("\x1b[31mred\x1b[0m \x1b]0;title\x07ok"), "red ok");
  for (let i = 0; i < 200; i++) {
    const maxChars = 500 + Math.floor(rng() * 5500);
    const tail = ("\x1b[32mline\x1b[0m " + "A".repeat(40) + "\n").repeat(Math.floor(rng() * 300));
    const note = "\x1b[1mReview\x1b[0m " + "N".repeat(Math.floor(rng() * 800));
    const packed = packHandoffPrompt({
      sourceTitle: "Claude Session",
      sourceAgent: "claude",
      cwd: "/tmp/proj",
      gitSummary: { isGit: true, branch: "main", status: "M src/a.js", diffStat: "src/a.js | 4 ++--", stagedStat: "" },
      transcriptTail: tail,
      note,
      maxChars,
    });
    assert.ok(packed.length <= maxChars, `packed length ${packed.length} exceeded budget ${maxChars}`);
    assert.ok(!/\x1B\[/.test(packed), "packed prompt must not contain raw ANSI CSI escapes");
  }
});

test("AO5: real-git Worktree inspect + safety proof (main NEVER removable; dirty/locked/unmerged gated by force)", { skip: process.platform === "win32" && "POSIX sh remote script" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-ao5-"));
  const mainRepo = join(dir, "repo");
  const wtDir = join(dir, "repo-wt-feat");
  try {
    const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
    execFileSync("mkdir", ["-p", mainRepo]);
    git(mainRepo, "init", "-q", "-b", "main");
    git(mainRepo, "config", "user.name", "Test User");
    git(mainRepo, "config", "user.email", "test@example.com");
    writeFileSync(join(mainRepo, "index.js"), "console.log(1);\n");
    git(mainRepo, "add", ".");
    git(mainRepo, "commit", "-q", "-m", "init");

    // 1. Inspect main repo -> isMain=true, NEVER allowed to remove even with force=true!
    const b1 = "HERDR_AO5_B1";
    const mainOut = execFileSync("sh", ["-c", buildWorktreeInspectScript(), "ao5", b1, mainRepo], { encoding: "utf8" });
    const mainInfo = parseWorktreeInspectOutput(mainOut, b1);
    assert.equal(mainInfo.isMain, true);
    assert.equal(mainInfo.isLinked, false);
    assert.equal(evaluateWorktreeCleanup(mainInfo, { force: true, deleteBranch: true }).allowed, false);

    // 2. Create linked worktree with unmerged commit + dirty file + lock
    git(mainRepo, "worktree", "add", "-q", "-b", "feat/demo", wtDir);
    writeFileSync(join(wtDir, "feature.js"), "export const f = 1;\n");
    git(wtDir, "add", ".");
    git(wtDir, "commit", "-q", "-m", "unmerged commit");
    writeFileSync(join(wtDir, "dirty.tmp"), "uncommitted\n");
    git(mainRepo, "worktree", "lock", wtDir);

    const b2 = "HERDR_AO5_B2";
    const wtOut = execFileSync("sh", ["-c", buildWorktreeInspectScript(), "ao5", b2, wtDir], { encoding: "utf8" });
    const wtInfo = parseWorktreeInspectOutput(wtOut, b2);
    assert.equal(wtInfo.isLinked, true);
    assert.equal(wtInfo.isMain, false);
    assert.equal(wtInfo.branch, "feat/demo");
    assert.equal(wtInfo.locked, true);
    assert.equal(wtInfo.merged, false);

    Object.assign(wtInfo, { commits: [], changes: ["dirty.tmp"], ignored: [] }); // as worktreeLoss() reads them (NLG11, NLG12)

    // Without force -> MUST be blocked with needsForce=true and all 3 reasons
    const safePlan = evaluateWorktreeCleanup(wtInfo, { force: false, deleteBranch: true });
    assert.equal(safePlan.allowed, false);
    assert.equal(safePlan.needsForce, true);
    assert.ok(safePlan.reasons.some((r) => r.startsWith("dirty:")));
    assert.ok(safePlan.reasons.includes("locked"));
    assert.ok(safePlan.reasons.includes("unmerged-branch"));

    // With force=true -> allowed with --force and -D
    const forcePlan = evaluateWorktreeCleanup(wtInfo, { force: true, deleteBranch: true });
    assert.equal(forcePlan.allowed, true);
    assert.ok(forcePlan.gitWorktreeArgs.includes("--force"));
    assert.deepEqual(forcePlan.gitBranchArgs, ["branch", "-D", "feat/demo"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Worktrees for one task: the branches of agents with the same, long or odd names never meet", () => {
  assert.deepEqual(branchEnds(["Claude · Opus", "Codex CLI", "Codex CLI"]), ["-claude-opus", "-codex-cli", "-codex-cli-2"]);
  for (const names of [["a", "a", "a", "a"], ["Codex 2", "Codex", "Codex"], ["A very long profile name, one", "A very long profile name, two"], ["克劳德", "克劳德"], ["x..", "x/"], ["CON", "con"], ["-", "-"]]) {
    const ends = branchEnds(names), paths = ends.map((e) => computeWorktreePath("/tmp/repo", `feat${e}`).toLowerCase());
    assert.equal(new Set(paths).size, names.length, `${names}: ${ends}`);
    for (const e of ends) assert.equal(spawnSync("git", ["check-ref-format", "--branch", `feat${e}`]).status, 0, `feat${e}`);
  }
});

test("AO6: Worktree path-traversal fuzz & pure-Git PR/MR refspec builder", () => {
  assert.equal(slugifyBranch("refs/heads/feat/user/auth..v2"), "feat-user-auth-v2");
  const p = computeWorktreePath("/tmp/work/demo-repo", "feat/login");
  assert.equal(p, "/tmp/work/demo-repo-wt-feat-login");
  assert.ok(!p.split("/").includes(".."));

  assert.throws(() => computeWorktreePath("relative/path", "feat"));
  assert.throws(() => computeWorktreePath("/tmp/repo", "feat", "/tmp/../etc"));
  assert.throws(() => computeWorktreePath("/tmp/repo\0bad", "feat"));

  assert.deepEqual(buildPrRefspec("#42", "github"), {
    num: 42,
    localBranch: "pr-42",
    refspec: "refs/pull/42/head:refs/heads/pr-42",
    forgeKind: "github",
  });
  assert.deepEqual(buildPrRefspec("108", "gitlab"), {
    num: 108,
    localBranch: "mr-108",
    refspec: "refs/merge-requests/108/head:refs/heads/mr-108",
    forgeKind: "gitlab",
  });
  assert.throws(() => buildPrRefspec("0", "github"));
  assert.throws(() => buildPrRefspec("abc", "gitlab"));
});

test("AO7: cross-mod integration contracts (layout, sidebar, git-panel, new-menu, pane-names, agents, install.sh)", () => {
  const layout = JSON.parse(readFileSync(new URL("../overlay/layouts/herdr-powertools.json", import.meta.url), "utf8"));
  const workChildren = layout.children.find((c) => c.id === "work").children;
  const aoNode = workChildren.find((c) => c.id === "agent-orchestrator");
  assert.ok(aoNode, "herdr-powertools.json must mount agent-orchestrator");
  assert.equal(aoNode.size?.px, 0, "agent-orchestrator must be mounted as 0px headless controller");

  const checkFile = (rel, re, msg) => {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.match(src, re, msg);
  };
  checkFile("../overlay/mods/spaces-sidebar/menu.js", /agent-orchestrator\.open/, "spaces-sidebar must open worktree-create/close");
  checkFile("../overlay/mods/git-panel/pr-view.js", /fg-wt-/, "git-panel PR/MR view must expose Worktree 打开 button");
  checkFile("../overlay/mods/git-panel/menu.js", /agent-orchestrator\.open/, "git-panel menu must expose Worktree Space (+ Agent)");
  const newMenuSrc = readFileSync(new URL("../overlay/mods/workbench-new-menu/main.js", import.meta.url), "utf8");
  assert.doesNotMatch(newMenuSrc, /agent-orchestrator\.profiles|Launch Profiles/, "workbench-new-menu must delegate agents to native Start an agent instead of duplicating Launch Profiles");
  checkFile("../overlay/mods/agent-orchestrator/mod.json", /"command":\s*"agent-orchestrator\.profiles"/, "command palette must keep agent-orchestrator.profiles reachable");
  const aoMainSrc = readFileSync(new URL("../overlay/mods/agent-orchestrator/main.js", import.meta.url), "utf8");
  assert.doesNotMatch(aoMainSrc, /profilesStore\.profiles\.slice\(\s*0\s*,\s*6\s*\)/, "Handoff and Worktree pickers must not truncate custom profiles at 6");
  checkFile("../overlay/mods/pane-names/main.js", /ph-queue-/, "pane-names must render Queue actionPill");
  checkFile("../overlay/mods/pane-names/main.js", /ph-handoff-/, "pane-names must render Handoff actionPill");
  checkFile("../overlay/mods/mark-agents-unread/main.js", /agent-orchestrator\.queue-counts/, "mark-agents-unread must render Q·N badge");
  checkFile("../overlay/mods/mark-agents-unread/menu.js", /Prompt Queue/, "mark-agents-unread menu must expose Prompt Queue");
  checkFile("../install.sh", /"\$OVERLAY_DIR"\/mods\/\*\/|agent-orchestrator/, "install.sh must check all overlay mods including agent-orchestrator");
});

test("AO8: Handoff & Worktree profile picker keeps all custom profiles reachable and pins default visibly without click jumps", () => {
  let store = loadProfilesStore(null);
  assert.equal(store.profiles.length, DEFAULT_PROFILES.length);

  // Add the 7th profile (1st user custom profile) — previously invisible due to .slice(0, 6).
  const added = upsertProfile(store, {
    id: "custom-deep-review",
    name: "Claude · Deep Review",
    command: "claude",
    args: ["--model", "opus"],
    env: { CLAUDE_EFFORT: "high" },
    badge: "Custom",
    builtin: false,
  });
  assert.equal(added.ok, true);
  store = added.store;
  assert.equal(store.profiles.length, 7);

  // Even before making it default, 7th custom profile is present right after defaultId.
  const picker1 = resolvePickerProfiles(store, "");
  assert.equal(picker1.items.length, 7);
  assert.equal(picker1.items[0].id, store.defaultId);
  assert.equal(picker1.items[1].id, "custom-deep-review");
  assert.equal(picker1.activeId, store.defaultId);

  // Making the 7th custom profile default pins it to index 0 and selects it visibly.
  const storeDefCustom = { ...store, defaultId: "custom-deep-review" };
  const picker2 = resolvePickerProfiles(storeDefCustom, "custom-deep-review");
  assert.equal(picker2.items[0].id, "custom-deep-review");
  assert.equal(picker2.activeId, "custom-deep-review");
  assert.equal(picker2.activeProfile?.name, "Claude · Deep Review");

  // Clicking a different pill must NOT reorder items (zero jump on click).
  const picker3 = resolvePickerProfiles(storeDefCustom, "codex-default");
  assert.deepEqual(picker3.items.map((p) => p.id), picker2.items.map((p) => p.id));
  assert.equal(picker3.activeId, "codex-default");

  // Randomized 100-round fuzz with up to 24 profiles: zero drops, default always index 0.
  const rng = mulberry32(0x70f11e5);
  for (let r = 0; r < 100; r++) {
    let s = loadProfilesStore(null);
    const extra = 1 + Math.floor(rng() * 18);
    for (let i = 0; i < extra; i++) {
      s = upsertProfile(s, { id: `c-${r}-${i}`, name: `Custom ${i}`, command: "claude", args: [], env: {}, builtin: false }).store;
    }
    const defIdx = Math.floor(rng() * s.profiles.length);
    const selIdx = Math.floor(rng() * s.profiles.length);
    s = { ...s, defaultId: s.profiles[defIdx].id };
    const picked = resolvePickerProfiles(s, s.profiles[selIdx].id);
    assert.equal(picked.items.length, s.profiles.length, "picker must never drop profiles");
    assert.equal(picked.items[0].id, s.defaultId, "default profile must always be pinned at index 0");
    assert.equal(picked.activeId, s.profiles[selIdx].id);
    assert.equal(picked.activeProfile?.id, picked.activeId);
  }
});

test("AO9: cross-platform SSH resolveTargetPlatform & buildLaunchArgv handle all 4 client/host quadrants", () => {
  const profWithEnv = {
    id: "env-prof",
    name: "Claude Env",
    command: "claude",
    args: ["--model", "opus"],
    env: { ANTHROPIC_MODEL: "claude-opus-4-6", CUSTOM_MSG: "don't break’s" },
    builtin: false,
  };
  const profNoEnv = { id: "plain", name: "Codex", command: "codex", args: ["--full-auto"], env: {}, builtin: false };

  // 1. Local macOS
  const pLocalMac = resolveTargetPlatform({ on: null, folder: "/srv/demo/repo", appPlatform: "macos" });
  assert.equal(pLocalMac, "macos");
  assert.equal(buildLaunchArgv(profWithEnv, { platform: pLocalMac })[0], "/usr/bin/env");

  // 2. Local Windows
  const pLocalWin = resolveTargetPlatform({ on: null, folder: "C:\\work\\repo", appPlatform: "windows" });
  assert.equal(pLocalWin, "windows");
  const winArgv = buildLaunchArgv(profWithEnv, { platform: pLocalWin });
  assert.equal(winArgv[0], "powershell.exe");
  assert.match(winArgv[3], /don''t break’’s/);

  // 3. Windows client -> POSIX SSH host (CRITICAL: must NOT emit powershell.exe!)
  const pWinToPosix = resolveTargetPlatform({ on: "remote-posix", folder: "/srv/demo/repo", appPlatform: "windows" });
  assert.equal(pWinToPosix, "posix");
  assert.equal(buildLaunchArgv(profWithEnv, { platform: pWinToPosix })[0], "/usr/bin/env");

  // 4. macOS client -> Windows SSH host (drive path and UNC path)
  const pMacToWinDrive = resolveTargetPlatform({ on: "remote-win", folder: "C:\\work\\repo", appPlatform: "macos" });
  const pMacToWinUnc = resolveTargetPlatform({ on: "remote-win", folder: "\\\\server\\share\\repo", appPlatform: "macos" });
  assert.equal(pMacToWinDrive, "windows");
  assert.equal(pMacToWinUnc, "windows");
  assert.equal(buildLaunchArgv(profWithEnv, { platform: pMacToWinDrive })[0], "powershell.exe");

  // 5. Bare profile without env never wraps with env/powershell on any platform.
  for (const plat of ["macos", "windows", "posix", ""]) {
    assert.deepEqual(buildLaunchArgv(profNoEnv, { platform: plat }), ["codex", "--full-auto"]);
  }
});

test("AO-REPO: a remote is the PR's repository only when the whole path is the same, nested GitLab groups too", () => {
  for (const url of ["https://github.com/o/r.git", "git@github.com:O/R.git", "ssh://git@github.com:22/o/r/"]) assert.equal(remoteIsRepo(url, "o/r"), true, url);
  for (const url of ["https://github.com/fork/r.git", "", undefined]) assert.equal(remoteIsRepo(url, "o/r"), false, String(url));
  for (const repo of ["a/sub/x", "gitlab.example/a/sub/x", "gitlab.example:8443/a/sub/x"]) {
    assert.equal(remoteIsRepo("git@gitlab.example:a/sub/x.git", repo), true, repo);
    assert.equal(remoteIsRepo("git@gitlab.example:b/sub/x.git", repo), false, repo);
  }
  assert.equal(remoteIsRepo("https://github.com/o/r", ""), false);
});

test("AO10: the arguments of a profile are the same after the form has shown and split them again, and a typed Windows path stays whole", () => {
  const rng = mulberry32(4210), odd = [..."ab-= '\"\\$`*#\n\t中\u3000\u00a0’C:"];
  for (let i = 0; i < 3000; i++) {
    const args = Array.from({ length: Math.floor(rng() * 5) }, () => word(rng, odd, 8));
    for (const win of [undefined, true, false]) assert.deepEqual(splitArgs(joinArgs(args), win), args, `case ${i}, win ${win}: ${joinArgs(args)}`);
    // Typed by hand, plain or in quotes, on Windows or for a Windows machine.
    const paths = Array.from({ length: 1 + Math.floor(rng() * 3) }, () => `${pick(rng, ["C:\\", "d:\\", "\\\\box\\"])}${Array.from({ length: 1 + Math.floor(rng() * 3) }, () => pick(rng, ["new", "Users", "tmp", "x.json", "My Dir", "b"])).join("\\")}`);
    assert.deepEqual(splitArgs(paths.map((p) => (p.includes(" ") || rng() < 0.3 ? `"${p}"` : p)).join(" ")), paths, `case ${i}`);
  }
});

/** What PowerShell makes of a line of $env:K='…' and one & '…' '…'. It takes a typographic quote for a quote, and two of them for one. */
function powershell(line) {
  const words = [], env = {}, quote = /['‘’‚‛]/;
  for (let i = 0; i < line.length;) {
    const name = /^\$env:(\w+)=/.exec(line.slice(i))?.[1];
    if (name) i += name.length + 6;
    if (!quote.test(line[i])) { assert.ok(!name && /[ ;&]/.test(line[i]), `a word without quotes at ${i}: ${line}`); i++; continue; }
    let text = "";
    for (i++; i < line.length && (!quote.test(line[i]) || quote.test(line[i + 1] ?? "")); i++) { text += line[i]; if (quote.test(line[i])) i++; }
    i++;
    if (name) env[name] = text; else words.push(text.replace(/(\\*)\\"/g, (_all, back) => `${"\\".repeat(back.length / 2)}"`)); // as the program it starts reads them
  }
  return { env, words };
}

test("AO11: an agent gets its variables and arguments as they are in the profile, by the wrapper of the machine it runs on and not of this one", () => {
  const rng = mulberry32(4211), odd = [..."ab '\"’‘‚‛$`;&中"];
  for (let i = 0; i < 1500; i++) {
    const args = Array.from({ length: Math.floor(rng() * 4) }, () => word(rng, odd, 6)), env = Object.fromEntries(Array.from({ length: Math.floor(rng() * 3) }, (_, k) => [`K_${k}`, word(rng, odd, 6)]));
    const on = rng() < 0.5 ? "box" : null, win = rng() < 0.5, here = on ? pick(rng, ["macos", "windows"]) : win ? "windows" : "macos";
    const folder = win ? pick(rng, ["C:\\work\\x", "d:/work", "\\\\box\\share\\x"]) : "/srv/x";
    const argv = buildLaunchArgv({ id: "p", name: "P", command: "claude", args, env }, { platform: resolveTargetPlatform({ on, folder, appPlatform: here }) }), said = `case ${i}, from ${here} on ${on} in ${folder}: ${JSON.stringify(argv)}`;
    if (!Object.keys(env).length) assert.deepEqual(argv, ["claude", ...args], said);
    else if (win) {
      assert.deepEqual([argv.length, argv[0]], [4, "powershell.exe"], said);
      assert.deepEqual(powershell(argv[3]), { env, words: ["claude", ...args] }, said);
    } else assert.deepEqual(argv, ["/usr/bin/env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), "claude", ...args], said);
  }
});

test("AO12: a worktree gets one folder of its own beside the repository, in the way the machine writes paths, and is told from the main one", () => {
  const rng = mulberry32(4212), odd = [..."ab/.-_ \\:*中#~^"];
  for (let i = 0; i < 2000; i++) {
    const win = rng() < 0.5, sep = win ? pick(rng, ["\\", "/"]) : "/", dirs = Array.from({ length: Math.floor(rng() * 3) }, () => pick(rng, ["work", "My Code", "中文", "a.b"]));
    const parent = `${win ? "C:" : ""}${["", ...dirs].join(sep)}`, main = `${parent}${sep}app`, given = [main + (rng() < 0.2 ? sep : ""), word(rng, odd, 12)];
    assert.doesNotThrow(() => computeWorktreePath(...given), `case ${i}: ${given} has no place`);
    const at = computeWorktreePath(...given), said = `case ${i}: ${main} gives ${at}`;
    const same = (p) => (win ? p.replaceAll("\\", "/") : p);
    assert.ok(same(at).startsWith(`${same(parent)}/app-wt-`), said);
    assert.match(same(at).slice(same(parent).length + 1), /^[A-Za-z0-9._-]+$/, said);
    if (win) assert.ok(!at.includes("/"), said);
    // git on Windows answers with either slash.
    const git = `${main}${sep}.git`, linked = rng() < 0.7, B = `B${i}`, line = (tag, text) => `\n${B}:${tag}\n${text}`;
    const info = parseWorktreeInspectOutput(["EXISTS", "TOP", "GDIR", "CDIR", "BRANCH", "HEAD", "LOCKED", "MERGED", "END"].map((tag, k) => line(tag, ["1", linked ? at : main, linked ? [git, "worktrees", "x"].join(sep) : git, git, "b", "c0", "0", "1", ""][k])).join(""), B);
    assert.deepEqual([info.isLinked, info.isMain, evaluateWorktreeCleanup({ ...info, commits: [], changes: [], ignored: [] }, { force: true }).allowed], [linked, !linked, linked], said);
  }
});

test("AO13: a pull request is fetched from its own repository only, and two with one number get two branches", () => {
  const rng = mulberry32(4213), names = ["a", "b", "sub", "x", "o.r"];
  for (let i = 0; i < 3000; i++) {
    const path = () => Array.from({ length: 2 + Math.floor(rng() * 3) }, () => pick(rng, names)).join("/"), mine = path(), other = rng() < 0.4 ? mine : path(), host = pick(rng, ["gitlab.example", "git.example:8443"]);
    const url = pick(rng, [(p) => `https://${host}/${p}.git`, (p) => `git@${host.split(":")[0]}:${p.toUpperCase()}.git`, (p) => `ssh://git@${host}/${p}/`])(other);
    // The repository's name comes with its host where there are several, and always for a nested group: what is before the first slash is a host only with a dot in it.
    const repo = mine.split("/").length > 2 || rng() < 0.3 ? `${host}/${mine}` : mine;
    assert.equal(remoteIsRepo(url, repo), `/${other}`.endsWith(`/${mine}`), `case ${i}: ${url} and ${repo}`); // a server may have its groups below a folder
    const num = 1 + Math.floor(rng() * 9), forge = pick(rng, ["github", "gitlab"]), remotes = ["origin", "upstream", "fork-2"].map((r) => buildPrRefspec(num, forge, r));
    assert.equal(new Set(remotes.map((r) => r.localBranch)).size, 3, `case ${i}: ${remotes.map((r) => r.localBranch)}`);
    for (const r of remotes) assert.equal(r.refspec, `refs/${forge === "github" ? "pull" : "merge-requests"}/${num}/head:refs/heads/${r.localBranch}`, `case ${i}`);
  }
});

test("AO14: a handoff goes to the agent that was picked or to nobody, and never to a shell", () => {
  const rng = mulberry32(4214);
  for (let i = 0; i < 3000; i++) {
    const targets = Array.from({ length: Math.floor(rng() * 5) }, (_, k) => {
      const shell = rng() < 0.5;
      return { address: `t${k}`, shell, state: "live", status: shell ? "" : pick(rng, ["idle", "done", "working", "blocked", ""]), program: shell ? pick(rng, [{ shell: true, key: "zsh" }, { shell: true }]) : pick(rng, [{ agent: true }, { key: "claude" }, { agent: true, key: "codex" }]), foreground: { name: shell ? "zsh" : "claude" } };
    });
    const wanted = rng() < 0.6 ? `t${Math.floor(rng() * 5)}` : "", locks = rng() < 0.2 ? { t0: { token: "r", expiresAt: 99 } } : null, mode = pick(rng, ["send", "enqueue"]);
    const got = resolveHandoffDestination({ targets, wantedTarget: wanted, mode, restartLocks: locks, now: 1 }), agents = targets.filter((t) => !t.shell), meant = wanted ? agents.find((t) => t.address === wanted) : agents[0], said = `case ${i}: ${JSON.stringify({ wanted, targets, got })}`;
    assert.equal(got.dest?.address, meant?.address, said);
    assert.equal(got.ok, Boolean(meant && meant.status !== "blocked" && !(locks && meant.address === "t0")), said);
  }
});

test("AO15: a closed terminal's queue stays for 30 days from when it was closed and says so once, whatever is cleared, undone and restarted meanwhile", () => {
  const rng = mulberry32(4215), DAY = 86400000, ADDR = "box/t1", term = { title: "Claude", created_ms: 5 };
  for (let i = 0; i < 400; i++) {
    let s = createQueueStore(), now = 0, closedAt = null, told = 0, times = 0, was = "here";
    const log = [], track = () => { told += trackGoneTerminals(s, new Map(was === "here" ? [[ADDR, term]] : []), [{ name: null, layout: "ready" }, { name: "box", layout: was === "away" ? "unavailable" : "ready" }], now).closed.length; };
    enqueueItem(s, ADDR, "mine", 0, 5);
    track();
    for (let k = 0; k < 14; k++) {
      now += rng() < 0.5 ? 1000 + rng() * DAY : rng() * 12 * DAY;
      const step = pick(rng, ["here", "away", "closed", "closed", "undo", "undo", "restart", "wait"]);
      log.push(`${step} at day ${(now / DAY).toFixed(1)}`);
      if (step === "undo") { // cleared, and taken back 8 s later at most
        const e = s.byTerminal[ADDR], items = [...e.items], before = beforeRemoval(e);
        clearQueue(s, ADDR, items.map((x) => x.id));
        if (rng() < 0.7) track();
        putBackItems(s, ADDR, items, 0, before);
      } else if (step === "restart") s = normalizeQueueStore(JSON.stringify(s), now);
      else if (step !== "wait") was = step;
      const first = was === "closed" && closedAt === null;
      if (was === "here") closedAt = null;
      track();
      now += 6000; // it is believed after some seconds
      track();
      if (first) { closedAt = now; times++; }
      const said = `case ${i}: ${log.join(", ")}: ${JSON.stringify(s.byTerminal)}`;
      if (was === "closed" && now - closedAt > 30 * DAY) { assert.equal(s.byTerminal[ADDR], undefined, said); break; }
      const e = s.byTerminal[ADDR];
      assert.deepEqual([e?.items.map((x) => x.text), e?.title, told], [["mine"], "Claude", times], said);
      if (was !== "here") assert.ok(e.gone === was && e.paused && e.lastError, said);
    }
  }
});

test("AO16: a picker has every profile once, the default first, stands still when one is clicked, and a pick that is gone is the default", () => {
  const rng = mulberry32(4216);
  for (let i = 0; i < 300; i++) {
    let store = loadProfilesStore(null);
    for (let k = Math.floor(rng() * 20); k > 0; k--) store = upsertProfile(store, { id: `own-${k}`, name: `Own ${k}`, command: "claude", args: [], env: {}, builtin: false }).store;
    for (let k = Math.floor(rng() * 4); k > 0; k--) store = deleteProfile(store, pick(rng, store.profiles).id).store ?? store;
    store = { ...store, defaultId: pick(rng, store.profiles).id };
    const ids = store.profiles.map((p) => p.id), wanted = pick(rng, [...ids, "", "deleted-since"]), got = resolvePickerProfiles(store, wanted), said = `case ${i}: ${wanted || "nothing"} of ${ids.length}, ${store.defaultId} is the default`;
    assert.deepEqual([got.items.map((p) => p.id).sort(), got.items[0].id], [[...ids].sort(), store.defaultId], said);
    const meant = ids.includes(wanted) ? wanted : store.defaultId;
    assert.deepEqual([got.activeId, got.activeProfile?.id], [meant, meant], `one that is not there is picked (${said})`);
    assert.deepEqual(resolvePickerProfiles(store, pick(rng, ids)).items.map((p) => p.id), got.items.map((p) => p.id), `the others move at a click (${said})`);
  }
});
