// Property tests for the grouped Agents views' space order: most recently started space first
// (an agent in it began working, or stopped to ask), and a space stays where it rose to when its
// agents finish, until another space starts after it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RANK, SCOPE_KEEP_MS, buildAgentGroups, stampScopeActivity } from "../overlay/mods/mark-agents-unread/sort-core.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAIN = fs.readFileSync(path.join(REPO, "overlay/mods/mark-agents-unread/main.js"), "utf8");
const GROUPED = ["grouped", "space-priority"];

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// What the panel does each render: track() stamps state changes (done and idle as one), then
// trackScopes() moves the started spaces, then the groups are built with that record.
function makePanel() {
  return {
    changed: {}, started: {},
    render(list, now, mode) {
      for (const a of list) {
        const s = a.status === "done" ? "idle" : a.status;
        if (this.changed[a.address]?.s !== s) this.changed[a.address] = { s, at: now };
      }
      const { next, dirty } = stampScopeActivity(this.started, list, { enteredAt: (a) => this.changed[a.address]?.at ?? 0, now });
      if (dirty) this.started = next;
      const res = buildAgentGroups(list, { mode, sinceOf: (a) => this.changed[a.address]?.at ?? 0, scopeActiveAt: this.started });
      return res.groups.filter((g) => g.id !== "pinned").map((g) => g.space);
    },
  };
}
const agent = (address, space, status, extra = {}) => ({ address, space, space_name: space, status, pinned: false, seq: 1, ...extra });

test("AR1: the reported case — a space rises when it starts, stays on top after it finishes and is looked at, and steps down only when another starts", () => {
  for (const mode of GROUPED) {
    const p = makePanel();
    // The SSH machine's space is listed last (the sidebar puts a machine's spaces after this computer's).
    const fleet = { a: "idle", b: "idle", c: "idle" };
    const list = () => [agent("ta", "a", fleet.a), agent("tb", "b", fleet.b), agent("tc", "devbox/c", fleet.c)];
    assert.deepEqual(p.render(list(), 1000, mode), ["a", "b", "devbox/c"]);
    fleet.c = "working";
    assert.deepEqual(p.render(list(), 2000, mode), ["devbox/c", "a", "b"], "started: first");
    fleet.c = "done";
    assert.deepEqual(p.render(list(), 3000, mode), ["devbox/c", "a", "b"], "finished: stays");
    fleet.c = "idle"; // looked at
    assert.deepEqual(p.render(list(), 4000, mode), ["devbox/c", "a", "b"], "read: still stays");
    fleet.b = "working";
    assert.deepEqual(p.render(list(), 5000, mode), ["b", "devbox/c", "a"], "another starts: it goes first, the last one second");
    fleet.b = "blocked"; // asks: a start too
    assert.deepEqual(p.render(list(), 5500, mode), ["b", "devbox/c", "a"]);
    fleet.c = "working";
    assert.deepEqual(p.render(list(), 6000, mode), ["devbox/c", "b", "a"]);
    fleet.b = "working"; // answered: it starts again, after c
    assert.deepEqual(p.render(list(), 7000, mode), ["b", "devbox/c", "a"]);
    fleet.b = "idle"; fleet.c = "idle";
    assert.deepEqual(p.render(list(), 8000, mode), ["b", "devbox/c", "a"], "all finished: order kept");
  }
});

test("AR2: over 300 random timelines, spaces follow their last start, and a step with no start never reorders them", () => {
  const rng = makeRng(2026122201);
  const statuses = ["idle", "working", "blocked", "done"];
  for (let round = 0; round < 300; round++) {
    const mode = GROUPED[round % 2];
    const nSpaces = 2 + Math.floor(rng() * 6);
    const fleet = [];
    for (let i = 0; i < nSpaces * 2; i++) fleet.push(agent(`t${i}`, `${rng() < 0.4 ? "host/" : ""}s${i % nSpaces}`, "idle", { seq: i }));
    const p = makePanel();
    const lastStart = new Map(); // the model: space -> the step one of its agents last began working or blocked
    let prev = p.render(fleet, 1, mode);
    for (let step = 2; step < 40; step++) {
      let started = false;
      for (const a of fleet) {
        if (rng() > 0.25) continue;
        const next = statuses[Math.floor(rng() * statuses.length)];
        const was = a.status === "done" ? "idle" : a.status, now = next === "done" ? "idle" : next;
        if (now !== was && (next === "working" || next === "blocked")) { lastStart.set(a.space, step); started = true; }
        a.status = next;
      }
      const order = p.render(fleet, step, mode);
      // A space never started is placed once by a done agent, at when that agent finished.
      for (const a of fleet) {
        if (a.status !== "done" || lastStart.has(a.space)) continue;
        const at = Math.max(...fleet.filter((b) => b.space === a.space && b.status === "done").map((b) => p.changed[b.address].at));
        lastStart.set(a.space, at); started = true;
      }
      if (!started) assert.deepEqual(order, prev, `round ${round} step ${step}: no start, no move`);
      // Started spaces lead, latest first; the rest keep their relative order after them.
      const ranked = order.filter((s) => lastStart.has(s));
      assert.deepEqual(ranked, order.slice(0, ranked.length));
      for (let i = 1; i < ranked.length; i++) assert.ok(lastStart.get(ranked[i - 1]) >= lastStart.get(ranked[i]));
      prev = order;
    }
  }
});

test("AR3: stampScopeActivity only moves forward, stamps the entry time, keeps gone spaces a while and survives a bad record", () => {
  const now = 10_000_000;
  // Entry time comes from enteredAt, capped at now; unknown entry -> now.
  let r = stampScopeActivity({}, [agent("a", "s1", "working"), agent("b", "s2", "blocked"), agent("c", "s3", "done"), agent("d", "s4", "idle")],
    { enteredAt: (a) => (a.address === "a" ? now - 50 : a.address === "b" ? now + 999 : 0), now });
  // s3 (done, no record): placed once at its finish, unknown here -> now; s4 (idle): not at all.
  assert.deepEqual(r.next, { s1: now - 50, s2: now, s3: now });
  assert.equal(r.dirty, true);
  // Never back: an older entry leaves the record as it was; nothing to persist.
  const again = stampScopeActivity(r.next, [agent("a", "s1", "working")], { enteredAt: () => now - 5000, now });
  assert.deepEqual(again.next, r.next);
  assert.equal(again.dirty, false);
  // Finishing or a look never moves a space that has a record.
  for (const status of ["done", "idle", "error", undefined]) {
    assert.equal(stampScopeActivity({ s1: 5 }, [agent("a", "s1", status)], { now }).dirty, false);
  }
  // A done agent places a space with no record, once, at its finish; idle never does.
  assert.deepEqual(stampScopeActivity({}, [agent("a", "s1", "done"), agent("b", "s2", "idle")], { enteredAt: () => now - 70, now }).next, { s1: now - 70 });
  // No space: no record.
  assert.deepEqual(stampScopeActivity({}, [agent("a", "", "working")], { now }).next, {});
  // Gone and old: forgotten; gone but recent, or listed and old: kept (the list is empty right after a start).
  r = stampScopeActivity({ gone: now - SCOPE_KEEP_MS - 1, recent: now - 1000, here: now - SCOPE_KEEP_MS - 1 }, [agent("a", "here", "idle")], { now });
  assert.deepEqual(r.next, { recent: now - 1000, here: now - SCOPE_KEEP_MS - 1 });
  assert.equal(r.dirty, true);
  assert.deepEqual(stampScopeActivity({ recent: now - 1000 }, [], { now }).next, { recent: now - 1000 });
  // A bad stored record starts over; bad values are dropped.
  for (const bad of [null, undefined, [], "x", 3]) assert.deepEqual(stampScopeActivity(bad, [], { now }).next, {});
  r = stampScopeActivity({ s1: "x", s2: null, s3: 7 }, [], { now });
  assert.deepEqual(r.next, { s3: 7 });
  assert.equal(r.dirty, true);
  // The input record is never changed in place.
  const frozen = Object.freeze({ s1: 1 });
  assert.doesNotThrow(() => stampScopeActivity(frozen, [agent("a", "s1", "working")], { now }));
});

test("AR4: no record keeps the old order; Priority views and pinned rows ignore the record; inner order stays by priority", () => {
  const rng = makeRng(2026122202);
  const statuses = ["blocked", "done", "working", "idle"];
  for (let round = 0; round < 200; round++) {
    const list = [];
    for (let i = 0; i < 30; i++) list.push(agent(`t${i}`, `sp${Math.floor(rng() * 8)}`, statuses[Math.floor(rng() * 4)], { seq: i, pinned: rng() < 0.1 }));
    const record = {};
    for (let i = 0; i < 8; i++) if (rng() < 0.5) record[`sp${i}`] = Math.floor(rng() * 1000);
    for (const mode of ["priority", "active-priority"]) {
      assert.deepEqual(buildAgentGroups(list, { mode, scopeActiveAt: record }).agentOrder, buildAgentGroups(list, { mode }).agentOrder);
    }
    for (const mode of GROUPED) {
      // Empty record = the former order (urgency tier, then original order).
      assert.deepEqual(buildAgentGroups(list, { mode, scopeActiveAt: {} }).agentOrder, buildAgentGroups(list, { mode }).agentOrder);
      const res = buildAgentGroups(list, { mode, scopeActiveAt: new Map(Object.entries(record)) });
      const plain = buildAgentGroups(list, { mode, scopeActiveAt: record });
      assert.deepEqual(res.agentOrder, plain.agentOrder, "a Map and an object say the same");
      const pinned = res.groups.find((g) => g.id === "pinned");
      const basePinned = buildAgentGroups(list, { mode }).groups.find((g) => g.id === "pinned");
      assert.deepEqual(pinned?.members.map((a) => a.address), basePinned?.members.map((a) => a.address));
      if (pinned) assert.equal(res.groups[0].id, "pinned");
      const spaces = res.groups.filter((g) => g.id !== "pinned");
      const at = (g) => record[g.space] ?? 0;
      for (let i = 1; i < spaces.length; i++) {
        assert.ok(at(spaces[i - 1]) >= at(spaces[i]));
        if (at(spaces[i - 1]) === 0) assert.ok(spaces[i - 1].topRank >= spaces[i].topRank, "never-started spaces still by urgency");
      }
      for (const g of spaces) for (let j = 1; j < g.members.length; j++) assert.ok(RANK[g.members[j - 1].status] >= RANK[g.members[j].status]);
      assert.equal(res.agentOrder.length, list.length);
    }
  }
});

test("AR5: wiring — the panel stamps after track(), persists the record and hands it to the groups", () => {
  assert.match(MAIN, /import \{[^}]*\bstampScopeActivity\b[^}]*\} from "\.\/sort-core\.js"/);
  assert.match(MAIN, /this\.scopeStarted = JSON\.parse\(localStorage\.getItem\("scopes\.started"\) \?\? "\{\}"\)/);
  assert.match(MAIN, /this\.track\(list, now\);\n\s*this\.trackScopes\(list, now\);/);
  assert.match(MAIN, /stampScopeActivity\(this\.scopeStarted, list, \{ enteredAt: \(a\) => this\.since\(a\), now \}\)/);
  assert.match(MAIN, /localStorage\.setItem\("scopes\.started", JSON\.stringify\(next\)\)/);
  assert.match(MAIN, /scopeActiveAt: this\.scopeStarted,/);
});
