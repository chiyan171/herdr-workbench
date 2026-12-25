// Has a snapshot taken where an agent begins a turn and where it ends one (git-diff/turns.mjs). Nothing waits for it and
// nothing fails with it: what went wrong is told in the list of turns (git-diff/turns.js), not here.
//
// A turn goes from the moment the agent works until it neither works nor waits for an answer. Herdr's own `turn` number also
// rises at each question the agent asks.
import { appHome, exec, home, machines, openOverlay, setShared, shared, window as app } from "herdr";
import { askTurns, TURNS, TURNS_OFF } from "./turn-ask.js";
import { extractTerminalStatus, GONE_SETTLE_MS } from "./queue-core.js";

const HOUR = 3600000, PAUSE = 600000, DAY = 24 * HOUR, WEEK = 7 * DAY, TROUBLES = 20;
// A turn is recorded only from its beginning. Seen or got to later than this, its first changes would be missing.
const JUST = 5000;

export const openTurns = (turns) => openOverlay({ mod: "git-diff", kind: "dialog", width: 640, height: 480, props: { turns } });

export class TurnWatch {
  constructor() {
    // `open`: by terminal, { root, id, on, at, late }. `roots`: where turns are kept, { on, root, where, at, due }. `lost`: turns whose
    // end could not be told to their machine.
    this.state = { open: {}, roots: {}, trouble: {}, lost: [], ...shared(TURNS) };
    this.busy = new Map(); // by terminal, whether its agent worked at the last tick
    this.gone = new Map(); // since when a terminal is not in the list
    this.tasks = new Map(); // by terminal, the last thing asked for: the end of a turn comes before the next start
    this.swept = 0;
  }

  save() { setShared(TURNS, this.state); }

  // `live`: the terminals there are, by address.
  tick(live, cx, now = Date.now()) {
    for (const [address, t] of live) {
      this.gone.delete(address);
      const status = extractTerminalStatus(t), busy = Boolean(t.program?.agent) && (status === "working" || status === "blocked"), was = this.busy.get(address);
      this.busy.set(address, busy);
      const going = was === undefined && this.state.open[address]; // it began before Herdr, or the machine, was away
      if (going) going.late = true;
      if (busy && !was && !going && (was === false || Math.abs(now - t.status_ms) < JUST)) this.start(address, t, cx, now);
      else if (!busy && was !== false) this.end(address, cx, now, t.status_ms);
    }
    for (const address of new Set([...this.busy.keys(), ...Object.keys(this.state.open)])) if (!live.has(address)) this.missing(address, cx, now);
    if (Math.abs(now - this.swept) > HOUR) { this.swept = now; this.sweep(cx, now); }
  }

  // A closed terminal ends its turn. One on a machine that is away does not.
  missing(address, cx, now) {
    const layout = (machines() ?? []).find((m) => m.name === machineOf(address))?.layout;
    if (layout !== "ready") { this.busy.delete(address); this.gone.delete(address); return; }
    if (!this.gone.has(address)) this.gone.set(address, now);
    if (now - this.gone.get(address) < GONE_SETTLE_MS) return;
    this.gone.delete(address);
    this.busy.delete(address);
    this.end(address, cx, now);
  }

  then(key, cx, work) {
    const before = this.tasks.get(key);
    const task = new Promise((done) => cx.spawn(async () => {
      await before;
      try { await work(); } catch (e) { console.log(`turns: ${e?.message ?? e}`); }
      if (this.tasks.get(key) === task) this.tasks.delete(key);
      done();
    }));
    this.tasks.set(key, task);
  }

  ask(command, data, on) { return askTurns(command, data, on, { exec, home: home(), appHome: appHome(), platform: app()?.platform }); }

  start(address, t, cx, now) {
    const on = machineOf(address), cwd = t.foreground?.cwd ?? t.cwd, key = JSON.stringify([on, cwd]), trouble = this.state.trouble[key];
    if (!cwd || shared(TURNS_OFF) || (trouble?.slow && Math.abs(now - trouble.at) < PAUSE)) return;
    const title = String(t.title ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 120);
    this.then(address, cx, async () => {
      if (Date.now() - now > JUST) { this.failed(on, cwd, new Error("上一轮还没有记录完，这一轮就开始了")); this.save(); return; }
      try {
        const made = await this.ask("start", { cwd, terminal: address.slice(address.lastIndexOf("/") + 1), born: t.created_ms, agent: t.program.name ?? t.program.agent, title }, on);
        const cured = [key, JSON.stringify([on, made.root])].filter((k) => this.state.trouble[k]);
        for (const k of cured) delete this.state.trouble[k];
        if (made.none && !cured.length) return;
        if (!made.none) {
          this.state.open[address] = { root: made.root, id: made.id, on, at: now };
          const root = JSON.stringify([on, made.root]), due = this.state.roots[root]?.due ?? now + WEEK;
          this.state.roots[root] = { on, root: made.root, where: made.where, at: now, due };
        }
      } catch (e) { this.failed(on, cwd, e); }
      this.save();
    });
  }

  // `since`: when the status changed, if it did after the turn began. Herdr has that from when it last read the list of
  // terminals, not of each change, so mostly it is an older one.
  end(address, cx, now, since) {
    if (!this.tasks.has(address) && !this.state.open[address]) return;
    this.then(address, cx, async () => {
      const turn = this.state.open[address];
      if (!turn) return;
      delete this.state.open[address];
      try {
        const { next } = await this.ask("end", { root: turn.root, id: turn.id, late: Boolean(turn.late) || Date.now() - (since > turn.at ? since : now) > JUST }, turn.on), kept = this.state.roots[JSON.stringify([turn.on, turn.root])];
        if (kept && next) kept.due = next;
      } catch (e) {
        this.failed(turn.on, turn.root, e);
        // Told once more later: as long as it counts as under way, no turn of another agent in that folder can be taken back.
        this.state.lost = [...this.state.lost, { root: turn.root, id: turn.id, on: turn.on, at: Date.now() }].slice(-TROUBLES);
      }
      this.save();
    });
  }

  failed(on, cwd, e) {
    const key = JSON.stringify([on, cwd]);
    delete this.state.trouble[key];
    this.state.trouble[key] = { on, cwd, at: Date.now(), error: String(e?.message ?? e).slice(0, 400), slow: Boolean(e?.slow) };
    for (const old of Object.keys(this.state.trouble).slice(0, -TROUBLES)) delete this.state.trouble[old];
  }

  // Where agents work, old turns go with each new one. Elsewhere they go here, when the oldest is a week old, until none is left. A
  // folder that is gone can have been moved: it is asked for a month.
  sweep(cx, now) {
    const ready = (on) => (machines() ?? []).find((m) => m.name === on)?.layout === "ready";
    for (const turn of this.state.lost.filter(({ on }) => ready(on))) {
      this.then(turn.id, cx, async () => {
        await this.ask("end", { root: turn.root, id: turn.id, gone: turn.at }, turn.on);
        this.state.lost = this.state.lost.filter((t) => t.id !== turn.id);
        this.save();
      });
    }
    for (const [key, kept] of Object.entries(this.state.roots)) {
      const due = kept.due ?? kept.at + WEEK;
      if ((now < due && due - now <= WEEK) || !ready(kept.on)) continue; // later than that, a clock was ahead when it was set
      this.then(key, cx, async () => {
        const { left, next, gone } = await this.ask("trim", { root: kept.root, ...kept.where }, kept.on);
        if (left) kept.due = next;
        else if (gone && now - kept.at < 30 * DAY) kept.due = now + DAY;
        else delete this.state.roots[key];
        this.save();
      });
    }
  }
}

const machineOf = (address) => (address.includes("/") ? address.slice(0, address.lastIndexOf("/")) : null);
