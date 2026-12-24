// Scheduled tasks run when they should, once, can be stopped, and touch no program that is not theirs.
// The real daemon with real shell commands; only the clock is set where a test needs another time.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSchedulerDaemon } from "../overlay/mods/scheduler/scheduler-daemon.mjs";

const NO_SH = process.platform === "win32" && "the commands are for sh";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 10000) {
  for (const end = performance.now() + ms; ;) {
    const v = await fn();
    if (v) return v;
    if (performance.now() > end) assert.fail(`timed out: ${what}`);
    await sleep(50);
  }
}

const daily = (...times) => ({ mode: "times", daysOfWeek: [0, 1, 2, 3, 4, 5, 6], daysOfMonth: [], times });
const once = (at) => ({ mode: "once", at });
const never = once("2099-01-01 09:00");

// One data folder. `open` starts a daemon in this process on it, as often as a test needs.
function box(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-runs-"));
  const stateFile = path.join(dir, "daemon.json");
  const b = {
    dir, stateFile, daemon: null,
    file: (name) => path.join(dir, name),
    text: (name) => { try { return fs.readFileSync(path.join(dir, name), "utf8"); } catch { return ""; } },
    async open() { b.daemon = await createSchedulerDaemon({ stateFile, dataRoot: dir, disableTick: true }); },
    async req(ep, body) {
      const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const r = await fetch(`http://127.0.0.1:${st.port}${ep}`, { method: body ? "POST" : "GET", headers: { "x-sched-token": st.token }, body: body && JSON.stringify(body) });
      return r.json();
    },
    save: async (prompt, more = {}) => (await b.req("/jobs/save", { name: "t", agent: "shell", cwd: dir, prompt, schedule: never, ...more })).job,
    job: async (id) => (await b.req("/jobs")).jobs.find((j) => j.id === id),
    runs: async (id) => (await b.req("/jobs/runs", { id })).runs,
    idle: (id) => until("the run ends", async () => !(await b.job(id)).running),
    // What the clock does, then one tick of the daemon, and the end of whatever that started.
    async tickAt(iso) {
      t.mock.timers.setTime(new Date(iso).getTime());
      b.daemon.tick();
      await until("the runs end", async () => (await b.req("/jobs")).jobs.every((j) => !j.running));
    },
  };
  t.after(async () => { await b.daemon?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return b;
}
const clock = (t, iso) => t.mock.timers.enable({ apis: ["Date"], now: new Date(iso).getTime() });

test("SR1: a run missed while the daemon was off is caught up once, within the grace time, and never for a paused or changed task", { skip: NO_SH }, async (t) => {
  clock(t, "2027-03-01T08:50:00");
  const b = box(t);
  await b.open();
  const ran = async () => (await b.req("/jobs")).jobs.map((j) => `${j.name} ${j.runCount}`).sort().join(", ");
  const { id: paused } = await b.save("true", { name: "paused", schedule: daily("09:00") });
  const { id: resumed } = await b.save("true", { name: "resumed", schedule: daily("09:00") });
  const { id: moved } = await b.save("true", { name: "moved", schedule: daily("10:00") });
  await b.save("true", { name: "daily", schedule: daily("09:00") });
  await b.save("true", { name: "once", schedule: once("2027-03-01 09:00") });
  await b.save("true", { name: "late", schedule: daily("08:55"), missedRunGraceMinutes: 5 });
  for (const id of [paused, resumed]) await b.req("/jobs/toggle", { id, enabled: false });
  b.daemon.close();

  t.mock.timers.setTime(new Date("2027-03-01T09:03:00").getTime());
  await b.open();
  await b.req("/jobs/toggle", { id: resumed, enabled: true });
  await b.save("true", { id: moved, name: "moved", schedule: daily("09:00") });
  await b.tickAt("2027-03-01T09:03:10");
  await b.tickAt("2027-03-01T09:03:20");
  assert.equal(await ran(), "daily 1, late 0, moved 0, once 1, paused 0, resumed 0");

  // Off and on again within the grace time: what has run is not run again.
  b.daemon.close();
  await b.open();
  await b.tickAt("2027-03-01T09:05:00");
  assert.equal(await ran(), "daily 1, late 0, moved 0, once 1, paused 0, resumed 0");

  // The clock was ahead when the tasks were written and has been set right: nothing old is caught up, the next time counts.
  const file = JSON.parse(b.text("jobs.json"));
  b.daemon.close();
  for (const j of file.jobs) Object.assign(j, { updatedAt: new Date("2027-03-20T09:00:00").getTime(), lastTriggeredSlot: 0 });
  fs.writeFileSync(b.file("jobs.json"), JSON.stringify(file));
  t.mock.timers.setTime(new Date("2027-03-02T08:58:00").getTime());
  await b.open();
  await b.tickAt("2027-03-02T08:58:10");
  assert.equal(await ran(), "daily 1, late 0, moved 0, once 1, paused 0, resumed 0");
  await b.tickAt("2027-03-02T09:02:00");
  assert.equal(await ran(), "daily 2, late 0, moved 1, once 1, paused 0, resumed 1");
});

test("SR2: a task whose start can't be noted does not run, or it would run again after each restart", { skip: NO_SH || (process.getuid() === 0 && "root may write anywhere") }, async (t) => {
  clock(t, "2027-03-01T08:59:00");
  const b = box(t);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "sched-out-"));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  await b.open();
  await b.save(`echo x >> '${out}/ran'`, { schedule: daily("09:00") });
  t.mock.timers.setTime(new Date("2027-03-01T09:00:10").getTime());
  fs.chmodSync(b.dir, 0o500);
  try { b.daemon.tick(); } catch {}
  await sleep(400);
  fs.chmodSync(b.dir, 0o700);
  assert.deepEqual(fs.readdirSync(out), []);
});
