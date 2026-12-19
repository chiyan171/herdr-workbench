// Property tests for Agents › Pinned grouped by scope (sidebar order), priority inside a scope.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { RANK, SORTS, buildAgentGroups, comparePriority, machineOfSpace, sidebarScopeOrder } from "../overlay/mods/mark-agents-unread/sort-core.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const SPACES = ["s1", "s2", "s3", "s4", "devbox/s1", "devbox/s9", "vps/s2", "vps/s5"];

test("PS1: sidebarScopeOrder keeps sidebar order, folders in place, this computer first, machines by first appearance (1000 layouts)", () => {
  const rng = makeRng(2026121906);
  for (let i = 0; i < 1000; i++) {
    const pool = SPACES.filter(() => rng() < 0.8).sort(() => rng() - 0.5);
    const root = [];
    for (const id of pool) {
      if (rng() < 0.3 && root.length && typeof root.at(-1) === "object" && machineOfSpace(root.at(-1).spaces[0]) === machineOfSpace(id)) root.at(-1).spaces.push(id);
      else if (rng() < 0.3) root.push({ id: `f${root.length}`, name: "F", spaces: [id] });
      else root.push(id);
    }
    const extra = SPACES.filter((id) => !pool.includes(id) && rng() < 0.5);
    const order = sidebarScopeOrder(root, [...pool, ...extra]);
    const flat = root.flatMap((e) => (typeof e === "string" ? [e] : e.spaces));
    const expected = [...flat, ...extra];
    assert.equal(order.size, expected.length, "every listed space once");
    const ranked = [...order.keys()];
    // This computer's spaces come first.
    const firstAway = ranked.findIndex((id) => machineOfSpace(id) !== null);
    if (firstAway >= 0) assert.ok(ranked.slice(firstAway).every((id) => machineOfSpace(id) !== null));
    // Within a machine, the sidebar's order (then unlisted ones after).
    for (const m of new Set(ranked.map(machineOfSpace))) {
      assert.deepEqual(ranked.filter((id) => machineOfSpace(id) === m), expected.filter((id) => machineOfSpace(id) === m));
    }
    // Machines in the order they first appear.
    const machines = [...new Set(expected.map(machineOfSpace).filter(Boolean))];
    assert.deepEqual([...new Set(ranked.map(machineOfSpace).filter(Boolean))], machines);
  }
  assert.equal(sidebarScopeOrder(null, null).size, 0, "malformed store: empty order, no throw");
});

test("PS2: Pinned is contiguous per scope, scopes in sidebar order, priority inside; other groups unchanged (4 modes × 400 lists)", () => {
  const rng = makeRng(2026121907);
  const statuses = ["blocked", "done", "working", "idle"];
  for (const { id: mode } of SORTS) {
    for (let i = 0; i < 400; i++) {
      const n = 1 + Math.floor(rng() * 14);
      const list = Array.from({ length: n }, (_, k) => {
        const space = pick(rng, SPACES);
        return { address: `${machineOfSpace(space) ? machineOfSpace(space) + "/" : ""}t${k}`, space, space_name: space.split("/").pop(), status: pick(rng, statuses), pinned: rng() < 0.5, seq: Math.floor(rng() * 5) };
      });
      const since = new Map(list.map((a) => [a.address, Math.floor(rng() * 4)]));
      const known = SPACES.filter(() => rng() < 0.7).sort(() => rng() - 0.5);
      const scopeOrder = sidebarScopeOrder(known, []);
      const opts = { mode, sinceOf: (a) => since.get(a.address) };
      const res = buildAgentGroups(list, { ...opts, scopeOrder });
      const base = buildAgentGroups(list, opts);

      const pinnedGroup = res.groups.find((g) => g.id === "pinned");
      const eligible = list.filter((a) => a.pinned && (mode !== "active-priority" || RANK[a.status] >= RANK.working));
      if (!eligible.length) { assert.equal(pinnedGroup, undefined); continue; }
      assert.equal(res.groups[0], pinnedGroup, "Pinned stays first");
      assert.equal(pinnedGroup.members.length, eligible.length);
      assert.equal(pinnedGroup.showScopes, undefined, "Pinned stays flat: no scope headers");
      assert.deepEqual(pinnedGroup.members, pinnedGroup.scopes.flatMap((sc) => sc.members), "members are the scopes in order");

      // Contiguous: a scope never shows up again after another one.
      const seq = pinnedGroup.members.map((a) => a.space);
      const runs = seq.filter((sp, k) => k === 0 || sp !== seq[k - 1]).length;
      assert.equal(runs, new Set(seq).size, "each scope is one run");
      assert.equal(new Set(seq).size, pinnedGroup.scopes.length);

      // Scope order: sidebar index, unknown ones last.
      const at = (sp) => (scopeOrder.has(sp) ? scopeOrder.get(sp) : Infinity);
      for (let k = 1; k < pinnedGroup.scopes.length; k++) assert.ok(at(pinnedGroup.scopes[k - 1].space) <= at(pinnedGroup.scopes[k].space));
      for (const sc of pinnedGroup.scopes) {
        assert.equal(sc.machine, machineOfSpace(sc.space));
        const indexOf = new Map(list.map((a, k) => [a.address, k]));
        const cmp = (a, b) => comparePriority(a, b, { rankOf: (x) => RANK[x.status] ?? 0, sinceOf: (x) => since.get(x.address), indexOf });
        const sorted = [...sc.members].sort(cmp);
        assert.deepEqual(sc.members.map((a) => a.address), sorted.map((a) => a.address), "priority inside a scope");
      }
      // Keyboard order follows the screen, and the rest of the list is exactly as before.
      assert.deepEqual(res.agentOrder.slice(0, pinnedGroup.members.length), pinnedGroup.members.map((a) => a.address));
      assert.deepEqual(res.groups.slice(1).map((g) => [g.id, g.members.map((a) => a.address)]), base.groups.slice(1).map((g) => [g.id, g.members.map((a) => a.address)]));
    }
  }
});

test("PS3: the Agents list passes the sidebar order and keeps Pinned flat, one line a session, a gap between scopes", () => {
  const src = fs.readFileSync(path.join(REPO, "overlay/mods/mark-agents-unread/main.js"), "utf8");
  assert.ok(src.includes('scopeOrder: sidebarScopeOrder(shared("space.folders")?.root, spaces().map((s) => s.id))'));
  assert.match(src, /const full = byPriority \|\| isPinned;/, "pinned rows always read space · session");
  assert.match(src, /const underHeader = groupedBySpace && !isPinned;/);
  assert.ok(!/pinScopeHeader|showScopes|scopedPins/.test(src), "no scope headers inside Pinned");
  assert.match(src, /if \(g\.id === "pinned" && mIdx > 0 && a\.space !== g\.members\[mIdx - 1\]\.space\) rows\.push\(div\(\)\.h\(4\)\.flex_none\(\)\);/);
});
