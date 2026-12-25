// The times of a schedule (schedule-engine.js) where clocks are put forward and back: every change of every time zone Node knows,
// from 2024 to 2037. Zones whose changes look alike on the wall clock are done once.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { finds, load } from "./state-search.mjs";

const FILE = "overlay/mods/scheduler/schedule-engine.js", MIN = 60000, DAY = 1440, EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const TZ = process.env.TZ, inZone = (zone, fn) => { process.env.TZ = zone; try { return fn(); } finally { if (TZ === undefined) delete process.env.TZ; else process.env.TZ = TZ; } };
const offset = (m) => new Date(m * MIN).getTimezoneOffset(), wall = (m) => { const d = new Date(m * MIN); return d.getHours() * 60 + d.getMinutes(); };

/** [{ zone, at: the first minute with the new offset, jump: minutes put forward }] */
const CHANGES = Intl.supportedValuesOf("timeZone").flatMap((zone) => inZone(zone, () => {
  const out = [];
  for (let m = Date.UTC(2024) / MIN, to = Date.UTC(2038) / MIN, was = offset(m); m < to; m += DAY) {
    if (offset(m + DAY) === was) continue;
    let lo = m, hi = m + DAY;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (offset(mid) === was) lo = mid; else hi = mid; }
    out.push({ zone, at: hi, jump: was - offset(hi) });
    was = offset(m + DAY);
  }
  return out;
}));
const KINDS = [...new Map(CHANGES.map((c) => [inZone(c.zone, () => `${wall(c.at)} ${c.jump} ${c.at % 60}`), c])).values()];

const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
/** The times of day around a change: from two hours before what is skipped or shown twice until two hours after. */
const around = ({ at, jump }) => Array.from({ length: 240 + 2 * Math.abs(jump) }, (_, i) => (wall(at) - Math.abs(jump) - 120 + i + 2 * DAY) % DAY);

test("ST1: clocks are only ever put forward to a full quarter, by less than a day", (t) => {
  for (const { zone, at, jump } of CHANGES) if (jump > 0) inZone(zone, () => assert.ok(new Date(at * MIN).getMinutes() % 15 === 0 && jump < DAY, `${zone} ${new Date(at * MIN)}`));
  t.diagnostic(`${CHANGES.length} changes in ${new Set(CHANGES.map((c) => c.zone)).size} of ${Intl.supportedValuesOf("timeZone").length} zones, ${KINDS.length} kinds`);
});

/** The first time of day that does not run once a day over three days, or null. */
function notOnce({ matchesSchedule, parseCronExpr }) {
  let n = 0;
  for (const c of KINDS) {
    const bad = inZone(c.zone, () => {
      const d = new Date(c.at * MIN), from = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1).getTime() / MIN, to = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 2).getTime() / MIN;
      for (const time of around(c)) {
        for (const s of [{ mode: "times", daysOfWeek: EVERY_DAY, times: [hm(time)] }, { mode: "windows", daysOfWeek: EVERY_DAY, windows: [], extraTimes: [hm(time)] }, { mode: "cron", expr: `${time % 60} ${Math.floor(time / 60)} * * *` }]) {
          const cron = s.mode === "cron" ? parseCronExpr(s.expr) : null;
          let runs = 0;
          // Only there can it be: at that time of the clock, or where the clock was changed.
          for (let day = 0; day < 4; day++) for (const m of new Set([from + day * DAY + time, from + day * DAY + time - c.jump, from + day * DAY + time + c.jump])) if (m >= from && m < to && m !== c.at && matchesSchedule(s, new Date(m * MIN), cron)) runs++;
          if (matchesSchedule(s, d, cron)) runs++;
          n++;
          if (runs !== 3) return `${c.zone} ${d}: ${hm(time)} (${s.mode}) runs ${runs} times in 3 days`;
        }
      }
    });
    if (bad) return { bad, n };
  }
  return { bad: null, n };
}
/** Where the list of the next runs differs from what the daemon will do, minute by minute, or null. */
function notListed({ matchesSchedule, computeNextRuns, parseCronExpr }, kinds = KINDS) {
  let n = 0;
  for (const c of kinds) {
    const bad = inZone(c.zone, () => {
      const t = (wall(c.at) - Math.max(1, Math.abs(c.jump)) + 5 + DAY) % DAY, dow = new Date(c.at * MIN).getDay(), dom = new Date(c.at * MIN).getDate(), from = c.at - DAY - 7, to = c.at + DAY + 7;
      const all = [{ mode: "times", daysOfWeek: EVERY_DAY, times: [hm(t), "00:00", "23:59"] }, { mode: "times", daysOfWeek: [dow], times: [hm(t)] }, { mode: "times", daysOfMonth: [dom], times: [hm(t), "00:00"] },
        { mode: "windows", daysOfWeek: [dow], windows: [{ start: "00:10", end: "04:00" }], everyMinutes: 25, extraTimes: [hm(t)] }, { mode: "interval", daysOfWeek: EVERY_DAY, everyMinutes: 45 }, { mode: "interval", daysOfWeek: [dow], everyMinutes: 7 },
        { mode: "cron", expr: `${t % 60} ${Math.floor(t / 60)} * * *` }, { mode: "cron", expr: `*/20 * * * *\n${t % 60} ${Math.floor(t / 60)} ${dom} * *` }, { mode: "cron", expr: `15 */2 * * ${dow}` }];
      for (const s of all) {
        const cron = s.mode === "cron" ? parseCronExpr(s.expr) : null, want = [];
        for (let m = from + 1; m < to; m++) if (matchesSchedule(s, new Date(m * MIN), cron)) want.push(m);
        const got = computeNextRuns(s, from * MIN, 500).map((ms) => ms / MIN).filter((m) => m < to);
        n++;
        if (JSON.stringify(got) !== JSON.stringify(want)) return `${c.zone} ${JSON.stringify(s)}: lists ${got.filter((m) => !want.includes(m)).length} that never run, lacks ${want.filter((m) => !got.includes(m)).map((m) => new Date(m * MIN))}`;
      }
    });
    if (bad) return { bad, n };
  }
  return { bad: null, n };
}

test("ST2: a time of day runs once a day, also where the clock skips it or shows it twice", async (t) => {
  const { bad, n } = notOnce(await load(FILE));
  assert.equal(bad, null);
  t.diagnostic(`${n} pairs of a schedule and a change`);
});
test("ST3: the runs that are listed are the ones that happen", async (t) => {
  const { bad, n } = notListed(await load(FILE));
  assert.equal(bad, null);
  t.diagnostic(`${n} pairs of a schedule and a change, each minute of two days`);
});
test("ST0: each of these rules, broken on purpose, is noticed", async () => {
  finds("a time that is skipped is lost", { violation: notOnce(await load(FILE, { change: [["Math.max(0, jump)", "0"]] })).bad });
  finds("a time that is shown twice runs twice", { violation: notOnce(await load(FILE, { change: [[" && firstShown(date)", ""]] })).bad });
  finds("the list forgets where the clock was changed", { violation: notListed(await load(FILE, { change: [["if (shift !== (shift = d.getTimezoneOffset()) && matchesSchedule(schedule, d))", "if (false)"]] })).bad });
});
