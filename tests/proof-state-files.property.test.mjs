// What is written to queues.json, profiles.json, worktrees.json and jobs.json is what is read back, for every combination of a few
// values of each field. And what is not kept: fields and versions this release does not know.
import { test } from "node:test";
import assert from "node:assert/strict";
import { finds, load } from "./state-search.mjs";

const AO = "overlay/mods/agent-orchestrator/";
const Q = await load(`${AO}queue-core.js`), P = await load(`${AO}profiles-core.js`), S = await load("overlay/mods/scheduler/schedule-engine.js");
const { parseWorktrees } = await load(`${AO}worktree-runs.js`, { stubs: { herdr: "export const exec = 0, machines = 0, notify = 0, setShared = 0, spaces = 0, terminals = 0, window = 0;" } });
const disk = (x) => JSON.parse(JSON.stringify(x));
/** Every way to choose one value for each field. */
const all = (fields) => Object.entries(fields).reduce((out, [k, values]) => out.flatMap((o) => values.map((v) => (v === undefined ? o : { ...o, [k]: v }))), [{}]);
const NOW = 1e12;

/** The first queue that is not the same after it was written and read, or null. */
function queueLost({ normalizeQueueStore }) {
  const items = all({ id: ["a"], text: ["say it"], createdAt: [0, 5], uncertainDispatch: [undefined, true], wait: [undefined, { at: null }, { at: 9 }] });
  let n = 0;
  for (const entry of all({ items: [[], ...items.map((x) => [x]), [items[0], { ...items[3], id: "b" }]], paused: [false, true], lastError: [null, "why"], limited: ["", "week"], title: ["", "T"], created: [null, 7], goneAt: [null, 8],
    restartHold: [null, { token: "t", prevPaused: true, startedAt: 3, expiresAt: NOW + 1 }, { token: "t", prevPaused: false, startedAt: 3, expiresAt: NOW - 1 }] })) {
    n++;
    const got = normalizeQueueStore(disk({ v: 1, byTerminal: { t: entry } }), NOW).byTerminal.t, live = entry.restartHold?.expiresAt > NOW;
    if (!entry.items.length && !entry.paused && !entry.restartHold) { if (got) return { n, bad: entry }; continue; }
    const want = { ...entry, paused: entry.paused || Boolean(entry.restartHold), restartHold: live ? entry.restartHold : null, lastError: entry.lastError ?? (entry.restartHold ? got?.lastError : null) };
    if (!got || Object.keys(want).some((k) => JSON.stringify(got[k]) !== JSON.stringify(want[k]))) return { n, bad: [want, got] };
  }
  return { n, bad: null };
}

test("PF1: queues.json: every prompt, its place, the pause and its reason, the hold and the limit are read back", (t) => {
  const { n, bad } = queueLost(Q);
  assert.equal(bad, null);
  t.diagnostic(`${n} queues`);
});
test("PF2: profiles.json, jobs.json and worktrees.json: reading what was written changes nothing", (t) => {
  let n = 0;
  const twice = (read, x) => { n++; const once = read(disk(x)); assert.deepEqual(read(disk(once)), once); return once; };
  for (const p of all({ id: ["x"], name: ["", "N"], command: ["claude", "/a b/claude"], args: [[], ["-x", "a b"], undefined], env: [{}, { A: "1", B: "" }, undefined], badge: ["", "agy", undefined], builtin: [true, false, undefined] })) twice((x) => P.loadProfilesStore(JSON.stringify(x)), { v: 1, defaultId: "x", profiles: [p] });
  for (const j of all({ id: ["j"], name: ["N"], agent: ["claude", "shell"], prompt: ["p"], cwd: ["/"], enabled: [true, false], schedule: [{ mode: "once", at: "2027-01-01 10:00" }, { mode: "times", daysOfWeek: [1], times: ["09:00"] }], sessionMode: ["ephemeral", "single-session", "live-terminal"],
    sessionId: [null, "s"], yolo: [true, false], needsOk: [true, false], overlapPolicy: ["skip", "queue"], lastTriggeredSlot: [0, 5], noticedAt: [0, 4], createdAt: [1], updatedAt: [2] })) {
    const once = twice(S.normalizeJob, j);
    for (const k of ["enabled", "schedule", "sessionMode", "yolo", "needsOk", "overlapPolicy", "lastTriggeredSlot", "noticedAt", "prompt"]) assert.deepEqual(once[k], j[k], k);
  }
  for (const r of all({ id: ["r"], path: ["/r"], step: ["new", "make", "setup", "agent", "task", "done"], doing: [undefined, true], error: ["", "why"], later: [undefined, 1] })) { const x = { v: 1, setups: { k: "npm i" }, runs: [r] }; n++; assert.deepEqual(parseWorktrees(JSON.stringify(x)), x); }
  t.diagnostic(`${n} files`);
});

// Not kept. When this fails, the gap is closed: turn it into a proof.
test("PF3: a file of a newer version is read as version 1, and what this release does not know is gone at the next save", () => {
  const queue = Q.normalizeQueueStore({ v: 2, byTerminal: { t: { items: [{ id: "a", text: "x", later: 1 }], paused: false, later: 1 } } });
  assert.ok(queue.v === 1 && !queue.byTerminal.t.later && !queue.byTerminal.t.items[0].later);
  assert.ok(!P.loadProfilesStore(JSON.stringify({ v: 2, defaultId: "x", profiles: [{ id: "x", name: "N", command: "c", later: 1 }] })).profiles[0].later);
  assert.ok(!S.normalizeJob({ id: "j", later: 1 }).later);
});
test("PF0: a field that is not read back is noticed", async () => {
  finds("the limit is lost", { violation: queueLost(await load(`${AO}queue-core.js`, { change: [["limited: typeof entry.limited", "was: typeof entry.limited"]] })).bad });
});
