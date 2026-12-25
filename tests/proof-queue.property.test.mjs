// The prompt queue (queue-core.js), in every order its actions can come in: sends that arrive, get lost or are cut off, a crash at any
// moment, a restart of the session, and the person. The functions are the real ones. What main.js does with them (save before the
// text leaves, load after a crash) is a model of a few lines here; agent-orchestrator-fuzz runs the real one at random.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BIG, Wrong, finds, holds, load, search } from "./state-search.mjs";

const FILE = "overlay/mods/agent-orchestrator/queue-core.js", NOW = 1000, TERMS = ["t1", "t2"];
const copy = (x) => JSON.parse(JSON.stringify(x));
const there = (e) => [...(e?.items ?? []), e?.inFlightItem].filter(Boolean);
const has = (store, id) => Object.values(store.byTerminal).some((e) => there(e).some((x) => x.id === id));

/** `can`: which actions there are besides the sends. `items`: how many prompts. Each of the others at most as often as it says. */
function model(Q, { items = 2, can = {} }) {
  const terms = new Map(TERMS.map((a) => [a, { address: a, created_ms: 1, title: "" }]));
  // One state for all that differ only in a time.
  const tidy = (s) => {
    for (const e of Object.values(s.mem.byTerminal)) {
      delete e.failedAt;
      if (e.inFlightItem) e.inFlightItem.dispatchedAt = 0;
      Object.assign(e, { idleSince: null, lastStatus: "", missingSince: null, title: "" });
    }
    return s;
  };
  const start = { mem: Q.createQueueStore(), disk: "", sends: {}, of: {}, person: {}, saved: {}, mixed: false, undo: null, used: {}, tokens: [] };
  const names = "abc".slice(0, items);

  function next(was) {
    const out = [], left = (kind) => (was.used[kind] ?? 0) < (can[kind] ?? 0);
    const step = (label, change, kind) => {
      if (kind && !left(kind)) return;
      const s = copy(was);
      if (kind) s.used[kind] = (s.used[kind] ?? 0) + 1;
      try { if (change(s, s.mem.byTerminal) !== false) out.push([label, tidy(s)]); } catch (e) { if (e instanceof Wrong) e.step = label; throw e; }
    };
    const entries = was.mem.byTerminal, id = names[Object.keys(was.of).length];
    for (const t of can.two ? TERMS : ["t1"]) if (id) step(`add ${id} to ${t}`, (s) => {
      Q.enqueueItem(s.mem, t, id, NOW, 1).id = id;
      s.of[id] = { got: 0, asked: true, gone: false };
      for (const e of Object.values(s.mem.byTerminal)) for (const x of e.items) x.createdAt = 0;
    });
    step("save", (s) => { s.disk = JSON.stringify(s.mem); s.saved = { ...s.person }; return s.disk !== was.disk; });
    step("crash", (s) => {
      const kept = JSON.parse(s.disk || '{"byTerminal":{}}');
      s.mem = Q.normalizeQueueStore(s.disk || null, NOW);
      s.sends = {}; s.undo = null;
      for (const [x, o] of Object.entries(s.of)) {
        const e = Object.values(kept.byTerminal).find((e) => there(e).some((i) => i.id === x)), flight = e?.inFlightItem?.id === x && e.inFlightItem;
        if (flight?.dropped && has(s.mem, x)) throw new Wrong(`${x} was deleted, and is back after the crash`);
        if (!e || flight?.dropped) { if (!o.got) o.gone = true; } else o.gone = false; // the last clicks go with the app
        if (flight) {
          const now = Object.values(s.mem.byTerminal).find((q) => q.items[0]?.id === x);
          if (!flight.dropped && !(now?.paused && now.lastError)) throw new Wrong(`${x} was on its way, and its queue is not paused with it at the head`);
          o.asked = false;
          s.mixed ||= flight.ahead.length > 0;
        }
      }
      s.person = { ...s.saved };
    }, "crash");

    for (const t of TERMS) {
      const e = entries[t], send = was.sends[t];
      if (!e) continue;
      const claim = (s, item, by) => {
        if (!item) return false;
        if (Q.isLockActive(e.restartHold, NOW)) throw new Wrong(`${item.id} goes out while the session restarts`);
        if (by === "itself" && was.person[t]) throw new Wrong(`${item.id} goes out of a queue that the person has paused`);
        s.sends[t] = { id: item.id, gone: false, arrived: false };
      };
      if (!e.inFlight) {
        step(`${t} takes the next`, (s) => claim(s, Q.claimNextItem(s.mem, t, NOW), "itself"));
        for (const x of e.items) step(`send ${x.id} now`, (s) => { s.of[x.id].asked = true; return claim(s, Q.claimItem(s.mem, t, x.id, NOW), "hand"); }, "now");
        step(`hold ${t}`, (s) => { const token = `r${s.tokens.length}`; s.tokens.push(token); return Q.holdQueueForRestart(s.mem, t, token, NOW).ok; }, "hold");
        for (const to of TERMS) if (to !== t) step(`give ${t} to ${to}`, (s) => {
          for (const x of e.items) s.of[x.id].asked = true;
          s.mixed = true; s.person[t] = false;
          return Q.moveQueue(s.mem, t, to);
        }, "give");
      }
      if (send) {
        const end = (s, ok, how) => { how(s); delete s.sends[t]; };
        // main.js waits for the disk before the text leaves.
        const flight = was.disk && JSON.parse(was.disk).byTerminal[t]?.inFlightItem?.id === send.id;
        if (!send.gone && flight) for (const arrives of [true, false]) step(`${send.id} leaves and ${arrives ? "arrives" : "is lost"}`, (s) => {
          const o = s.of[send.id];
          if (arrives) {
            if (o.got && !o.asked) throw new Wrong(`${send.id} arrives a second time, and nobody asked for that`);
            Object.assign(o, { got: 1, asked: false });
          }
          s.sends[t] = { ...send, gone: true, arrived: arrives };
        });
        if (send.arrived) step(`${send.id} was sent`, (s) => end(s, true, () => Q.finishInFlight(s.mem, t, true)));
        if (send.gone) step(`nobody knows of ${send.id}`, (s) => end(s, false, () => { Q.finishInFlight(s.mem, t, false, "who knows", { ...e.inFlightItem }); s.of[send.id].asked = false; }));
        if (!send.arrived) step(`${send.id} was held up`, (s) => end(s, false, () => Q.requeueInFlight(s.mem, t)));
      }
      step(`pause ${t}`, (s) => { Q.setPaused(s.mem, t, true, NOW); s.person[t] = true; }, "pause");
      if (e.paused) step(`resume ${t}`, (s) => { Q.setPaused(s.mem, t, false, NOW); s.person[t] = false; for (const x of e.items) s.of[x.id].asked = true; });
      for (const [at, x] of [...e.items.entries(), [-1, e.inFlightItem]]) if (x) step(`delete ${x.id}`, (s) => {
        s.undo = { t, items: [x], ahead: at < 0 ? x.ahead : Q.aheadOf(e, at), was: Q.beforeRemoval(e) };
        Q.removeItem(s.mem, x.id);
        s.of[x.id].gone = true;
      }, "delete");
      if (e.restartHold && Q.isLockActive(e.restartHold, NOW)) step(`the hold of ${t} runs out`, (s, all) => { all[t].restartHold.expiresAt = NOW - 1; Q.trackGoneTerminals(s.mem, terms, [{ name: null, layout: "ready" }], NOW); });
      for (const token of was.tokens) for (const [how, o] of Object.entries({ "to the same session": { sameSession: true }, "to nothing": {}, "to another terminal": { sameSession: true, newAddr: "t2" } })) if (can.hold && (t === "t1" || !o.newAddr)) step(`release ${t} by ${token} ${how}`, (s) => {
        const mine = e.restartHold?.token === token;
        const r = Q.releaseQueueRestartHold(s.mem, t, token, o);
        if (!mine) { if (r.ok || JSON.stringify(s.mem) !== JSON.stringify(was.mem)) throw new Wrong(`a release by ${token}, which does not hold ${t}, changes its queue`); return false; }
        if (o.newAddr && r.migrated) { s.mixed = true; if (s.person[t]) Object.assign(s.person, { [t]: false, t2: true }); }
      });
    }
    if (was.undo) step(`undo of ${was.undo.items[0].id}`, (s) => {
      const u = was.undo, x = u.items[0].id;
      Q.putBackItems(s.mem, u.t, copy(u.items), u.ahead, u.was);
      s.undo = null;
      s.of[x].gone = false;
    });
    return out;
  }
  function wrong(s) {
    const all = Object.values(s.mem.byTerminal).flatMap(there).map((x) => x.id);
    if (new Set(all).size < all.length) return `a prompt is there twice: ${all}`;
    for (const [id, o] of Object.entries(s.of)) if (!o.gone && !o.got && !all.includes(id)) return `${id} is gone, and nobody took it away`;
    for (const [t, e] of Object.entries(s.mem.byTerminal)) {
      const order = e.items.map((x) => x.id).join("");
      if (!s.mixed && order !== [...order].sort().join("")) return `the order in ${t} is ${order}`;
      if (Boolean(e.inFlight) !== Boolean(e.inFlightItem)) return `${t}: a flight without a prompt, or the other way round`;
      if (Q.isLockActive(e.restartHold, NOW) && !e.paused) return `${t} is held, and not paused`;
      if (e.paused && e.items.length && !e.lastError && !s.person[t] && !Q.isLockActive(e.restartHold, NOW)) return `${t} stands still and does not say why`;
    }
    return "";
  }
  return { start, next, wrong };
}

/** An undo that comes after the queue goes on: too many steps for PQ1 without PROOF=big. */
const LATE = ["add a to t1", "t1 takes the next", "save", "a leaves and arrives", "delete a", "nobody knows of a", "resume t1", "undo of a", "t1 takes the next"];

/** One terminal that closes, comes back or is replaced by another one at its address, on a machine that can be away. Time goes on in steps. */
function places(Q) {
  const DAY = 86400000, STEPS = { "0.9 s": 900, "6 s": 6000, "31 days": 31 * DAY };
  const start = { mem: Q.createQueueStore(), now: 0, term: 1, last: 1, layout: "ready", items: {}, told: 0, closes: 0 };
  // Only how long ago something was, and no longer than it matters.
  const key = (s) => JSON.stringify([s.term, s.last, s.layout, s.items, s.told, s.closes, Object.values(s.mem.byTerminal).map((e) => [e.items.map((x) => x.id), e.paused, e.lastError, e.created, e.gone,
    e.missingSince && Math.min(s.now - e.missingSince, 6000), e.goneAt && Math.min(s.now - e.goneAt, 30 * DAY + 1), e.restartHold && [Q.isLockActive(e.restartHold, s.now), e.restartHold.prevPaused]])]);
  function next(was) {
    const out = [], step = (label, change) => { const s = copy(was); try { if (change(s, s.mem.byTerminal.t) !== false) out.push([label, s]); } catch (e) { if (e instanceof Wrong) e.step = label; throw e; } };
    const e = was.mem.byTerminal.t, n = Object.keys(was.items).length;
    if (n < 2 && was.term) step(`add ${n}`, (s) => { Q.enqueueItem(s.mem, "t", `${n}`, was.now, was.term).id = `${n}`; s.items[n] = { meant: was.term }; });
    if (was.term) step("close the terminal", (s) => { s.term = 0; });
    else step("it comes back", (s) => { s.term = s.last; });
    if (was.last < 3) step("another terminal takes its address", (s) => { s.term = s.last = was.last + 1; });
    for (const layout of ["ready", "loading", "unavailable"]) if (layout !== was.layout) step(`the machine is ${layout}`, (s) => { s.layout = layout; });
    if (e?.paused && was.term && was.layout === "ready") step("resume", (s) => { Q.setPaused(s.mem, "t", false, was.now); for (const x of e.items) s.items[x.id].meant = 0; });
    if (e && !e.restartHold) step("hold", (s) => Q.holdQueueForRestart(s.mem, "t", "r", was.now).ok);
    if (e?.restartHold) for (const sameSession of [true, false]) step(`release, ${sameSession ? "the same" : "no"} session`, (s) => { Q.releaseQueueRestartHold(s.mem, "t", "r", { sameSession }); });
    for (const [label, ms] of Object.entries(STEPS)) step(`a tick after ${label}`, (s) => {
      s.now += ms;
      const live = was.layout === "ready" && was.term ? { address: "t", created_ms: was.term, state: "live", status: "idle" } : null;
      const { closed } = Q.trackGoneTerminals(s.mem, new Map(live ? [["t", live]] : []), [{ name: null, layout: was.layout }], s.now);
      s.told = closed.length;
      const now = s.mem.byTerminal.t;
      if (e?.items.length && !now && !(e.goneAt && s.now - e.goneAt > 30 * DAY)) throw new Wrong("a queue with prompts is dropped before its time");
      if (closed.length && e.goneAt) throw new Wrong("the same closing is told twice");
      if (!now) return;
      now.idleSince = s.now - 10000;
      if (!Q.canDrainTerminal(s.mem, "t", live, s.now)) return;
      const { id } = Q.claimNextItem(s.mem, "t", s.now), { meant } = s.items[id];
      if (meant && meant !== was.term) throw new Wrong(`${id} goes to terminal ${was.term}, and was meant for ${meant}`);
      Q.finishInFlight(s.mem, "t", true);
    });
    return out;
  }
  return { start, next, key };
}

const REAL = await load(FILE);
const run = (Q, bounds, depth) => search({ ...model(Q, bounds), depth });
const SENDS = { items: 3, can: { crash: 2, pause: 1, now: 1, delete: 1 } };
const RESTARTS = { items: 2, can: { crash: 1, pause: 1, hold: 2, now: 1 } };
const TWO = { items: 2, can: { two: 1, crash: 1, pause: 1, hold: 1, give: 1 } };

test("PQ1: sends, crashes and deletions: nothing arrives twice unasked, nothing is lost, the order stays", async (t) => {
  holds(t, "sends", await run(REAL, SENDS, BIG ? 10 : 8));
});
test("PQ1b: a prompt that was deleted on its way, and may have arrived, comes back into a queue that waits for the person", () => {
  const { start, next } = model(REAL, SENDS);
  let s = start;
  for (const label of LATE.slice(0, -1)) s = next(s).find(([l]) => l === label)[1];
  assert.ok(s.mem.byTerminal.t1.paused && s.mem.byTerminal.t1.lastError);
  assert.ok(!next(s).some(([l]) => l === LATE.at(-1)));
});
test("PQ2: restarts of the session: held, nothing goes out; only the token that holds it lets it go, and a pause of the person's stays", async (t) => {
  holds(t, "restarts", await run(REAL, RESTARTS, BIG ? 10 : 8));
});
test("PQ3: two terminals, and a queue that goes from one to the other", async (t) => {
  holds(t, "two terminals", await run(REAL, TWO, BIG ? 9 : 7));
});
test("PQ4: a terminal that closes, comes back or is replaced: no prompt goes to another one unasked, none is dropped early, a closing is told once", async (t) => {
  holds(t, "places", await search({ ...places(REAL), depth: BIG ? 10 : 7 }));
});

test("PQ0: each of these rules, broken on purpose, is noticed", async () => {
  const broken = async (what, from, to, look) => finds(what, await look(await load(FILE, { change: [[from, to]] })));
  await broken("a crash forgets what was on its way", "if (recoveredInFlight) {", "if (false) {", (Q) => run(Q, SENDS, 7));
  await broken("a crash sends it again by itself", "        paused = true;\n        lastError = \"上次投递", "        lastError = \"上次投递", (Q) => run(Q, SENDS, 8));
  await broken("a prompt that was deleted on its way is back after a crash", "entry.inFlightItem?.dropped ? null : ", "", (Q) => run(Q, SENDS, 7));
  await broken("a place is counted from the front", "ahead.includes(x.id) ? i + 1 : at, 0)", "at, Math.min(items.length, ahead.length))", (Q) => run(Q, SENDS, 7));
  await broken("a late release is taken", "if (token && entry.restartHold?.token !== token)", "if (false)", (Q) => run(Q, RESTARTS, 7));
  await broken("a restart ends the person's pause", "entry.paused = prevPaused;", "entry.paused = false;", (Q) => run(Q, RESTARTS, 7));
  await broken("a queue that moves leaves its last prompt behind", "ensureEntry(store, to).items.push(...items);", "ensureEntry(store, to).items.push(...items.slice(1));", (Q) => run(Q, TWO, 6));
  await broken("another terminal gets the prompts", "halt(entry, REPLACED);\n      }", "}", (Q) => search({ ...places(Q), depth: 6 }));
});
