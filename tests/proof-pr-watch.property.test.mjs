// What the scheduler tells an agent about a pull request (pr-watch.mjs), in every order that comments, checks, looks, a busy agent, cut
// sends and crashes can come in. The real program runs, with a forge, an agent and a disk that are objects. The lists are short so
// that a few comments fill them: a look shows the last 2 comments and the last review (really 50 and 20), and 4 ids are kept (really 300).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { BIG, Wrong, finds, holds, load, search } from "./state-search.mjs";

const START = Date.UTC(2027, 0, 5, 10), MIN = 60000, COMMENTS = 2, REVIEWS = 1;
const G = globalThis.__watch = { W: null }, W = "const W = () => globalThis.__watch.W;";
const FILE = "overlay/mods/scheduler/pr-watch.mjs", KEPT = [".slice(-300)", `.slice(-${COMMENTS + REVIEWS + 1})`];
const STUBS = {
  "node:fs": `${W} export default { mkdirSync() {}, readdirSync: () => [...W().files.keys()].filter((f) => f.startsWith("/d/s/watches/")).map((f) => f.slice(13)), existsSync: (p) => W().files.has(p),
    readFileSync: (p) => W().files.get(p), writeFileSync: (p, text) => { W().files.set(p, text); }, rmSync: (p) => { W().files.delete(p); } };`,
  globals: `${W} const R = globalThis.Date; export class Date extends R { static now() { return W().now; } } export const setTimeout = () => {};`,
};
const watcher = (change = []) => load(FILE, { stubs: STUBS, globals: "Date, setTimeout", change: [KEPT, ...change] });

class World {
  constructor(module) {
    Object.assign(this, { module, now: START, files: new Map(), said: [], failing: [], checks: 0, conflict: false, busy: false, turn: 0, cut: "", got: [], notices: [], unseen: 0 });
    this.said.push({ id: "c0", kind: "评论", at: START - MIN });
  }
  open() {
    this.watch = this.module.createPrWatch({ dataRoot: "/d/s", restarting: () => false, notice: (...a) => this.notices.push(a), write: (file, value) => this.files.set(file, JSON.stringify(value)), run: async (bin, args, o) => this.run(bin, args, o) });
  }
  run(bin, args, { input } = {}) {
    const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
    const job = input && JSON.parse(input);
    if (bin === "hc") return ok({ address: "t1", state: "live", turn: this.turn, status: { app: "claude-code", state: this.busy ? "working" : "idle" }, foreground: { name: "claude", pid: 1 } });
    if (job?.op === "who") return ok({ logins: ["me"] });
    if (job?.op === "text") return ok({ ok: true, text: JSON.stringify(job.news) });
    if (job?.op === "look") {
      const last = (kind, n) => this.said.filter((c) => c.kind === kind).slice(-n), talk = [...last("评论", COMMENTS), ...last("评审", REVIEWS)].sort((a, b) => a.at - b.at);
      this.unseen = 0;
      return ok({ ok: true, item: { state: "open", title: "t", updatedAt: this.now }, sha: "s", failing: this.failing.map((id) => ({ id })), passed: false, rest: [], conflict: this.conflict,
        talk: talk.filter((c) => !c.own).map((c) => ({ ...c, author: "bob", text: c.id, trusted: true })), newest: talk.at(-1)?.at ?? 0, quota: null });
    }
    if (/agent-send/.test(args[0])) {
      const lost = this.cut === "lost", cut = this.cut;
      this.cut = "";
      if (!lost) { this.got.push(JSON.parse(this.files.get(args.at(-1)))); this.turn++; }
      return cut ? { code: 1, stdout: "", stderr: `{"error":{"kind":"cut_off","said":"?"}}` } : ok({});
    }
    return ok({ running: [] });
  }
  async tick() { this.watch.tick(); await this.watch.idle(); }
  get saved() { return JSON.parse([...this.files].find(([f]) => f.startsWith("/d/s/watches/"))[1]); }
}

function model(module, can) {
  async function play(steps) {
    const w = G.W = new World(module), used = {}, told = new Map();
    let ambiguous = false, blind = false;
    w.open();
    await w.watch.save({ provider: "github", repo: "o/r", number: 7, terminal: "t1", name: "Claude", onPass: false });
    for (const step of steps) {
      const fail = (why) => { throw new Wrong(why, step); }, n = w.got.length;
      const [kind, arg] = step.split(": ");
      used[kind] = (used[kind] ?? 0) + 1;
      if (kind === "says") { w.said.push({ id: `c${w.said.length}`, kind: arg === "review" ? "评审" : "评论", own: arg === "the agent itself", at: w.now + w.said.length }); w.unseen++; }
      else if (kind === "check fails") w.failing = [`k${++w.checks}`];
      else if (kind === "checks run anew") w.failing = [];
      else if (kind === "conflict") w.conflict = !w.conflict;
      else if (kind === "agent") w.busy = !w.busy;
      else if (kind === "send is cut") { w.cut = arg; ambiguous = true; }
      else if (kind === "crash") { w.open(); blind = true; }
      else { w.now += 2 * MIN; await w.tick(); }
      for (const news of w.got.slice(n)) {
        for (const x of [...news.talk, ...news.failing]) { if (told.has(x.id)) fail(`${x.id} is told twice`); told.set(x.id, 1); }
        if (!news.talk.length && !news.failing.length && !news.conflict) fail("the agent is woken for nothing");
      }
      const { sending, note, on } = w.saved;
      // The agent is free and the watch is at rest, so everything is told. A send that was cut and may have arrived is said to the person.
      if (kind === "tick" && on && !sending && !w.busy && !note && !(ambiguous && w.notices.length) && !blind) {
        const missing = w.said.slice(1).find((c) => !c.own && !told.has(c.id));
        if (missing) fail(`${missing.id} is never told, and nothing says so`);
        if (w.failing.some((id) => !told.has(id))) fail("a check that failed is never told");
      }
    }
    return { w, used, told, ambiguous, blind };
  }
  async function next({ steps, used, unseen }) {
    const all = ["tick"], more = (kind, ...args) => { if ((used[kind] ?? 0) < (can[kind] ?? 0)) all.push(...args.length ? args.map((a) => `${kind}: ${a}`) : [kind]); };
    if (unseen < 1) more("says", "comment", "review", "the agent itself"); // more than a list holds, between two looks, nobody can see
    for (const kind of ["check fails", "checks run anew", "conflict", "agent", "crash"]) more(kind);
    more("send is cut", "lost", "arrived");
    const out = [];
    for (const step of all) {
      const to = [...steps, step], { w, used: u, told, ambiguous, blind } = await play(to);
      const { lookedAt, changedAt, ...file } = w.saved;
      out.push([step, { steps: to, used: u, unseen: w.unseen, state: [file, w.said, w.failing, w.conflict, w.busy, w.cut, w.unseen, u, [...told.keys()], ambiguous, blind, w.now - lookedAt] }]);
    }
    return out;
  }
  // Ids and times of what was said differ by when; what follows depends on their order only, which the list has.
  return { start: { steps: [], used: {}, unseen: 0, state: [] }, next, key: (s) => JSON.stringify(s.state).replace(/"(at|since)":\d+/g, "") };
}
const TALK = { says: 7, agent: 2 }, ALL = { says: 3, "check fails": 2, "checks run anew": 1, conflict: 2, agent: 2, "send is cut": 1, crash: 1 };
const run = (module, can, depth) => search({ ...model(module, can), depth });
const REAL = await watcher();

test("PN1: comments and reviews: each is told once, however many come and whatever the agent does meanwhile", async (t) => {
  holds(t, "comments", await run(REAL, TALK, BIG ? 12 : 9));
  holds(t, "more ids than are kept", await run(REAL, { says: 5 }, 11));
});
test("PN2: with checks, conflicts, cut sends and crashes: nothing is told twice, and what is not told is said", async (t) => {
  holds(t, "everything", await run(REAL, ALL, BIG ? 6 : 4));
});
test("PN0: each of these rules, broken on purpose, is noticed", async () => {
  const broken = async (what, from, to, can, depth) => finds(what, await run(await watcher([[from, to]]), can, depth));
  await broken("what newer comments pushed out while the agent was busy is not told", "seen.talk = [...last?.talk.filter(pushedOut) ?? [], ...seen.talk];", "", TALK, 7);
  await broken("a send that may have arrived is made again", "Written before the text leaves: whoever finds this later knows that it may have arrived.\n    w.sending", "\n    w.nothing", ALL, 5);
  await broken("a check that failed is told again", "news.failing.length ||", "seen.failing.length ||", ALL, 4);
  // As it was: of the ids, the ones that came last were kept, and an old review that is still shown came first.
  const old = await load(FILE, { stubs: STUBS, globals: "Date, setTimeout", change: [["[...ids.filter((id) => !seen.talk.some((c) => c.id === id)).slice(-300), ...seen.talk.map((c) => c.id)]", `[...new Set([...ids, ...seen.talk.map((c) => c.id)])].slice(-${COMMENTS + REVIEWS + 1})`]] });
  finds("an old review is told twice, once more ids came than are kept", await run(old, { says: 5 }, 11));
});

/** What `newsOf` says is told, and after `knowing` it is not said again: for every state of three comments and two checks. */
test("PN3: newsOf: what is new is said, what was told is not, and nobody is woken for nothing", async (t) => {
  const { newsOf, knowing } = await load(FILE, { expose: ["knowing"] });
  const subsets = (list) => list.reduce((all, x) => [...all, ...all.map((s) => [...s, x])], [[]]), TALKS = [["a", 1, true], ["b", 2, true], ["c", 3, false]].map(([id, at, trusted]) => ({ id, at, trusted }));
  let n = 0;
  for (const state of ["open", "merged", "closed"]) for (const failing of subsets(["x", "y"])) for (const conflict of [true, false, null]) for (const passed of [true, false]) for (const talk of subsets(TALKS))
    for (const since of [0, 2]) for (const seen of subsets(["a", "b", "c"])) for (const known of subsets(["x", "y"])) for (const was of [true, false, null]) for (const before of [true, false]) for (const onPass of [true, false]) {
      n++;
      const look = { item: { state }, failing: failing.map((id) => ({ id })), conflict, passed, rest: [], talk, newest: 3 }, told = { since, seen, failing: known, conflict: was, passed: before };
      const news = newsOf({ told, onPass }, look), end = state !== "open";
      const want = { talk: talk.filter((c) => c.trusted && c.at >= since && !seen.includes(c.id)).map((c) => c.id), failing: end ? [] : failing.filter((x) => !known.includes(x)), conflict: !end && conflict === true && !was, passed: !end && onPass && passed && !before };
      assert.equal(Boolean(news), end || Boolean(want.talk.length || want.failing.length || want.conflict || want.passed));
      if (news) assert.deepEqual({ talk: news.talk.map((c) => c.id), failing: news.failing.map((c) => c.id), conflict: news.conflict, passed: news.passed }, want);
      const again = newsOf({ told: knowing(look, told), onPass }, look);
      assert.ok(end ? !again.talk.length : !again, "told, and new all the same");
    }
  t.diagnostic(`${n} pairs of a look and what was told, all there are of 3 comments and 2 checks`);
});

test("PN4: the kinds of a send that certainly did not arrive are the same in both programs", () => {
  const read = (f) => fs.readFileSync(new URL(`../overlay/mods/scheduler/${f}`, import.meta.url), "utf8");
  const here = read("pr-watch.mjs").match(/"kind":"\(([\w|]+)\)"/)[1].split("|"), there = JSON.parse(read("agent-send.mjs").match(/const UNSENT = (\[.*?\]);/)[1]);
  assert.deepEqual(here.sort(), there.sort());
});
