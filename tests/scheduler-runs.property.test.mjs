// Scheduled tasks run when they should, once, can be stopped, and touch no program that is not theirs.
// The real daemon with real shell commands; only the clock is set where a test needs another time.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, spawnSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// The daemon looks for its login item in the home folder. It must not find the one of the person who runs the tests.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sched-home-"));
process.env.HOME = process.env.USERPROFILE = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
// Stands in for `hc`, with a file per terminal that says what `hc get` says. Like the real one it takes a text that begins
// with "-" for an option unless "--" comes first, types with --if only at that status, and gives no name twice.
// What is typed goes into <terminal>.typed. <terminal>.now is what the terminal turns into right after a look at it, and
// <terminal>.waits has a line for each `hc wait`: what it says, or after "!" how it fails. Without one, a turn has ended well.
const HC = path.join(HOME, "hc");
fs.mkdirSync(path.join(HOME, "bin"));
fs.mkdirSync(HC);
fs.writeFileSync(path.join(HOME, "bin/hc"), `#!/bin/sh
cd '${HC}'; cmd=$1; shift; [ "$1" != --json ] || shift
case $cmd in
get) cat "$1" || exit 1; [ ! -e "$1.now" ] || mv "$1.now" "$1" ;;
run)
  while [ $# -gt 0 ] && [ "$1" != -- ]; do [ "$1" = --name ] && name=$2; shift; done
  [ -e "name-$name" ] && { echo '{"error":{"kind":"name_taken"}}' >&2; exit 1; }
  new=n$(( $(ls | grep -c '^n[0-9]*$') + 1 ))
  echo "{\\"state\\":\\"live\\",\\"argv\\":[\\"$2\\"],\\"reported\\":false,\\"status\\":null}" > $new
  (sleep 2.5; echo "{\\"state\\":\\"live\\",\\"argv\\":[\\"$2\\"],\\"reported\\":true,\\"status\\":{\\"state\\":\\"idle\\"}}" > $new) >/dev/null 2>&1 &
  echo "{\\"address\\":\\"$new\\"}" ;;
send)
  if [ "$1" = --if ]; then
    [ "$3" = -- ] && at=$4 || at=$3
    grep -q "\\"state\\":\\"$2\\"}" "$at" || { echo '{"error":{"kind":"status_mismatch"}}' >&2; exit 10; }
    shift 2
  fi
  [ "$1" = -- ] && shift || case "$2" in -*) echo "unexpected argument '$2' found" >&2; exit 2 ;; esac
  printf '%s\\n' "$2" >> "$1.typed"
  grep -q '"reported":true' "$1" && echo '{"started":true,"status":"idle","turn":4}' || echo '{"started":null,"status":null,"turn":0}' ;;
wait)
  sleep 0.1; echo "$2" >> "$3.waited"; line=$(head -1 "$3.waits" 2>/dev/null)
  [ "$(wc -l < "$3.waits" 2>/dev/null || echo 0)" -lt 2 ] || { tail -n +2 "$3.waits" > "$3.rest"; mv "$3.rest" "$3.waits"; }
  case $line in "") echo '{"ended":true,"reason":"status","status":"done","turn":5}' ;; !*) echo "\${line#!}" >&2; exit 5 ;; *) echo "$line" ;; esac ;;
read) shift 2; echo "the screen of $1" ;;
interrupt) shift 2; echo x >> "$1.interrupted"; echo '{"outcome":"stopped"}' ;;
esac
`, { mode: 0o755 });
// Stands in for what shows a notice of the system's own: its title and its text, a line each time.
const NOTICES = path.join(HOME, "notices");
for (const bin of ["osascript", "notify-send"]) fs.writeFileSync(path.join(HOME, "bin", bin), `#!/bin/sh
for a; do title=$body; body=$a; done; echo "$title | $body" >> '${NOTICES}'
`, { mode: 0o755 });
const notices = () => { try { return fs.readFileSync(NOTICES, "utf8").split("\n").filter(Boolean); } catch { return []; } };
process.env.PATH = `${path.join(HOME, "bin")}${path.delimiter}${process.env.PATH}`;
const DAEMON = fileURLToPath(new URL("../overlay/mods/scheduler/scheduler-daemon.mjs", import.meta.url));
const { createSchedulerDaemon, systemNotice } = await import("../overlay/mods/scheduler/scheduler-daemon.mjs");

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

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const daily = (...times) => ({ mode: "times", daysOfWeek: [0, 1, 2, 3, 4, 5, 6], daysOfMonth: [], times });
const once = (at) => ({ mode: "once", at });
const never = once("2099-01-01 09:00");

// One data folder. `open` starts a daemon in this process on it, `boot` one as a program of its own, each as often as a test needs.
function box(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-runs-"));
  const stateFile = path.join(dir, "daemon.json");
  const b = {
    dir, stateFile, daemon: null,
    file: (name) => path.join(dir, name),
    text: (name) => { try { return fs.readFileSync(path.join(dir, name), "utf8"); } catch { return ""; } },
    async open() { b.daemon = await createSchedulerDaemon({ stateFile, dataRoot: dir, disableTick: true, noticeMs: 300 }); },
    async boot() {
      const child = spawn(process.execPath, [DAEMON, stateFile, dir], { stdio: "ignore" });
      t.after(() => { child.kill("SIGKILL"); });
      await until("the daemon answers or ends", async () => child.exitCode !== null || (JSON.parse(b.text("daemon.json") || "{}").pid === child.pid && b.req("/health").catch(() => null)));
      return child;
    },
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

test("SR3: trying a one-time task out leaves its real run in place, and a finished one runs again when given a new time", { skip: NO_SH }, async (t) => {
  clock(t, "2027-03-01T10:00:00");
  const b = box(t);
  await b.open();
  const lines = (name) => b.text(name).split("\n").filter(Boolean).length;
  const { id } = await b.save("echo x >> ran", { schedule: once("2027-03-02 09:00") });
  await b.req("/jobs/run", { id, wait: true });
  assert.equal((await b.job(id)).enabled, true, "tried out the day before: still on");
  await b.tickAt("2027-03-02T09:00:05");
  assert.equal(lines("ran"), 2);
  assert.equal((await b.job(id)).enabled, false, "done: off");

  // Tried out just before its time and still running then: the real run is not lost.
  const { id: close } = await b.save("echo x >> close; sleep 0.5", { schedule: once("2027-03-02 10:00") });
  t.mock.timers.setTime(new Date("2027-03-02T09:59:58").getTime());
  await b.req("/jobs/run", { id: close });
  await until("it runs", () => lines("close") === 1);
  t.mock.timers.setTime(new Date("2027-03-02T10:00:01").getTime());
  await b.idle(close);
  await b.tickAt("2027-03-02T10:00:09");
  assert.equal(lines("close"), 2);

  // A new time switches a finished task on again, whatever else is saved with it. A paused one stays paused.
  const edit = (id, prompt, schedule) => b.req("/jobs/save", { id, name: "t", agent: "shell", cwd: b.dir, prompt, schedule });
  assert.equal((await edit(id, "echo x >> ran; true", once("2027-03-02 09:00"))).job.enabled, false, "same time: stays off");
  assert.equal((await edit(id, "echo x >> ran", once("2027-03-03 09:00"))).job.enabled, true);
  const { id: paused } = await b.save("echo x >> paused", { schedule: once("2027-03-02 12:00") });
  await b.req("/jobs/run", { id: paused, wait: true });
  await b.req("/jobs/toggle", { id: paused, enabled: false });
  assert.equal((await edit(paused, "echo x >> paused", once("2027-03-03 09:00"))).job.enabled, false);
  await b.tickAt("2027-03-03T09:00:05");
  assert.equal(lines("ran"), 3);
  assert.equal(lines("paused"), 1);

  // Missed for good, then run by hand: that was the run.
  const { id: missed } = await b.save("echo x >> missed", { schedule: once("2027-03-03 08:00") });
  await b.req("/jobs/run", { id: missed, wait: true });
  assert.equal((await b.job(missed)).enabled, false);
});

test("SR4: a run is over when its command is, whatever it leaves running, and stopping ends all of it", { skip: NO_SH }, async (t) => {
  const b = box(t);
  await b.open();
  const pid = (name) => until(`${name} is written`, () => Number(b.text(name)));
  const left = [];
  t.after(() => { for (const p of left) try { process.kill(p, "SIGKILL"); } catch {} });

  // It leaves a program behind that holds the output open.
  const { id: leaves } = await b.save(`sh -c 'trap "" TERM; echo $$ > left; sleep 1; while :; do echo noise; sleep 0.1; done' & echo finished`);
  for (const n of [1, 2]) {
    await b.req("/jobs/run", { id: leaves });
    left.push(await pid("left"));
    await until(`run ${n} is over`, async () => !(await b.job(leaves)).running, 3000);
    fs.rmSync(b.file("left"));
  }
  assert.deepEqual((await b.runs(leaves)).map((r) => [r.status, r.summary.includes("finished")]), [["ok", true], ["ok", true]]);
  await sleep(1500);
  assert.ok(left.every(alive), "a program that was started to stay is left alone, also when it writes something");

  // Neither the command nor its child cares about a polite request.
  for (const [what, ep] of [["child", "/jobs/stop"], ["both", "/jobs/stop"], ["both", "/jobs/delete"]]) {
    const { id } = await b.save(`${what === "both" ? 'trap "" TERM; ' : ""}sh -c 'trap "" TERM; echo $$ > stubborn; while :; do sleep 0.1; done'; echo on >> after`);
    fs.rmSync(b.file("stubborn"), { force: true });
    await b.req("/jobs/run", { id });
    const child = await pid("stubborn");
    left.push(child);
    await b.req(ep, { id });
    if (ep === "/jobs/stop") {
      await b.idle(id);
      assert.ok(!alive(child), `${what}: over means nothing of it is left`);
      const [run] = await b.runs(id);
      assert.deepEqual([run.status, run.summary], ["interrupted", "已手动停止"]);
    } else await until("a deleted task ends", () => !alive(child), 5000);
  }
  assert.equal(b.text("after"), "", "the rest of a stopped command does not run");

  // Stopped during the check before it: the task itself does not start either.
  const { id: checked } = await b.save("echo on >> after", { precheck: 'trap "exit 0" TERM; echo $$ > checking; while :; do sleep 0.1; done' });
  const run = b.req("/jobs/run", { id: checked, wait: true, respectPrecheck: true });
  await pid("checking");
  await b.req("/jobs/stop", { id: checked });
  assert.equal((await run).status, "interrupted");
  assert.equal(b.text("after"), "");
});

test("SR5: a new daemon ends a hung one, and no other program that has its old pid", { skip: NO_SH }, async (t) => {
  const b = box(t);
  // The last daemon was cut off, and its pid now belongs to: any program, one that reads the same file, a daemon on other data.
  const other = box(t);
  const strangers = [spawn("sleep", ["60"]), spawn("tail", ["-F", b.file("daemon.json")]), await other.boot()];
  t.after(() => { for (const p of strangers) p.kill("SIGKILL"); });
  for (const p of strangers) {
    fs.writeFileSync(b.stateFile, JSON.stringify({ v: 1, pid: p.pid, port: 1, host: "127.0.0.1", token: "old" }));
    const daemon = await b.boot();
    assert.equal(daemon.exitCode, null, "it starts");
    await sleep(200);
    assert.deepEqual([p.exitCode, p.signalCode], [null, null], `${p.spawnargs.join(" ")} is left alone`);
    daemon.kill("SIGKILL");
    await until("it is gone", () => daemon.signalCode);
  }

  const hung = await b.boot();
  hung.kill("SIGSTOP");
  const next = await b.boot();
  assert.equal(next.exitCode, null);
  assert.ok(hung.signalCode, "the hung one is gone before the new one works");
  const second = await b.boot();
  assert.equal(second.exitCode, 0, "one that answers is left to work");
  assert.equal(next.exitCode, null);
});

// Each copy of this task notes its pid and that of a child that ignores the request to end. It ends when there is a file "enough", or no folder any more.
const LONG = `echo $$ >> pids; sh -c 'trap "" TERM; echo $$ >> pids; while [ -e pids ] && [ ! -e enough ]; do sleep 0.1; done'`;
const copies = (b) => b.text("pids").split("\n").filter(Boolean).map(Number);
async function cutOff(b, sig, id) {
  const daemon = await b.boot();
  id ??= (await b.save(LONG)).id;
  await b.req("/jobs/run", { id });
  await until("the task runs", () => copies(b).length === 2);
  daemon.kill(sig);
  await until("the daemon is gone", () => daemon.exitCode !== null || daemon.signalCode !== null);
  return id;
}

test("SR6: a daemon that is told to quit ends its tasks first and says so in their history", { skip: NO_SH }, async (t) => {
  const b = box(t);
  const id = await cutOff(b, "SIGTERM");
  assert.deepEqual(copies(b).filter(alive), []);
  await b.boot();
  const [run, ...rest] = await b.runs(id);
  assert.deepEqual([run.status, run.summary, rest.length], ["interrupted", "定时后台退出，任务被中断", 0]);
  assert.equal((await b.job(id)).lastStatus, "interrupted");
  fs.writeFileSync(b.file("enough"), "");
  assert.equal((await b.req("/jobs/run", { id, wait: true })).status, "ok");
});

test("SR7: after a daemon that was killed, the next one knows the task still runs, can stop it, and says what happened", { skip: NO_SH }, async (t) => {
  const b = box(t);
  const id = await cutOff(b, "SIGKILL");
  assert.equal(copies(b).filter(alive).length, 2);
  let daemon = await b.boot();
  assert.equal((await b.job(id)).running, true);
  assert.equal((await b.req("/jobs/run", { id, wait: true })).status, "skipped_overlap");
  await b.req("/jobs/stop", { id });
  await b.idle(id);
  assert.deepEqual(copies(b).filter(alive), [], "stopped, with its child");
  assert.equal(copies(b).length, 2, "there was never a second copy");
  assert.deepEqual((await b.runs(id)).map((r) => `${r.status} ${r.summary}`), ["interrupted 已手动停止", "skipped_overlap 上一轮仍在运行，已跳过并发重叠"]);
  assert.equal((await b.job(id)).lastStatus, "interrupted");

  // It ends by itself, first with the new daemon looking on, then while there is none.
  for (const watched of [true, false]) {
    daemon.kill("SIGKILL");
    await until("the daemon is gone", () => daemon.signalCode);
    fs.rmSync(b.file("pids")); fs.rmSync(b.file("runs"), { recursive: true });
    await cutOff(b, "SIGKILL", id);
    if (watched) daemon = await b.boot();
    fs.writeFileSync(b.file("enough"), "");
    await until("it ends", () => !copies(b).some(alive));
    if (!watched) daemon = await b.boot();
    await b.idle(id);
    const runs = await b.runs(id);
    assert.deepEqual(runs.map((r) => r.status), ["interrupted"], `watched: ${watched}`);
    assert.match(runs[0].summary, /没收到结果/);
    fs.rmSync(b.file("enough"));
  }

  // It keeps its time limit.
  daemon.kill("SIGKILL");
  await until("the daemon is gone", () => daemon.signalCode);
  fs.rmSync(b.file("pids"));
  await cutOff(b, "SIGKILL", id);
  clock(t, new Date(Date.now() + 3600000).toISOString());
  await b.open();
  await b.idle(id);
  assert.deepEqual(copies(b).filter(alive), []);
  assert.equal((await b.runs(id))[0].status, "timeout");
});

test("SR8: a pid noted before a crash that is another program's by now is not taken for the task", { skip: NO_SH }, async (t) => {
  const b = box(t);
  const stranger = spawn("sleep", ["60"], { detached: true });
  t.after(() => stranger.kill("SIGKILL"));
  await sleep(2100); // `ps` tells when a program started to the second
  const id = await cutOff(b, "SIGKILL");
  const noted = b.text("running.json");
  for (const p of copies(b)) process.kill(p, "SIGKILL");
  assert.ok(noted.includes(String(copies(b)[0])), "the pid of the command is noted");
  fs.writeFileSync(b.file("running.json"), noted.replace(String(copies(b)[0]), String(stranger.pid)));
  await b.boot();
  assert.equal((await b.job(id)).running, false);
  await b.req("/jobs/stop", { id });
  await b.req("/jobs/delete", { id });
  await sleep(300);
  assert.deepEqual([stranger.exitCode, stranger.signalCode], [null, null]);
});

test("SR9: a list of running tasks that can't be read does not keep the daemon from starting", { skip: NO_SH }, async (t) => {
  for (const text of ["", "null", "[]", "[null]", '{"a":null}', '{"a":{"pid":"1"}}', '{"a":{"pid":1,"start":0,"startedAt":1}}', '{"a":{"pid":0,"start":0,"startedAt":1}}', "{"]) {
    const b = box(t);
    fs.writeFileSync(b.file("running.json"), text);
    await b.open();
    const { id } = await b.save("true");
    assert.equal((await b.req("/jobs/run", { id, wait: true })).status, "ok", text);
  }
});

const AGENT = { state: "live", argv: ["claude"], pid: 7, foreground: { name: "claude", argv: ["claude"], pid: 7 }, reported: true, status: { app: "claude-code", state: "idle" } };
const terminal = (addr, term) => fs.writeFileSync(path.join(HC, addr), JSON.stringify({ address: addr, ...term }));
const typed = (addr) => { try { return fs.readFileSync(path.join(HC, `${addr}.typed`), "utf8"); } catch { return ""; } };
const live = (b, prompt, more = {}) => b.save(prompt, { agent: "claude", sessionMode: "live-terminal", ...more });

test("SR10: a prompt for a live terminal may begin with a dash", { skip: NO_SH }, async (t) => {
  const b = box(t);
  await b.open();
  terminal("t1", AGENT);
  const { id } = await live(b, "- check the PR\n--force it", { liveTerminal: "t1" });
  const res = await b.req("/jobs/run", { id, wait: true });
  assert.equal(res.status, "ok", res.record.summary);
  assert.equal(typed("t1"), "- check the PR\n--force it\n");
});

test("SR11: a prompt goes to an agent only, never into a shell that has taken its place", { skip: NO_SH }, async (t) => {
  const b = box(t);
  await b.open();
  const SHELL = { state: "live", argv: ["/bin/zsh", "-l"], pid: 8, foreground: { name: "zsh", argv: ["/bin/zsh", "-l"], pid: 8 }, reported: false, status: null };
  const at = (state) => ({ ...AGENT, status: { app: "claude-code", state } });
  const run = async (addr, term, more) => {
    terminal(addr, term);
    const { id } = await live(b, `for ${addr}`, { liveTerminal: addr, ...more });
    const res = await b.req("/jobs/run", { id, wait: true });
    return { ...res, summary: res.record.summary, addr: res.job.liveTerminal };
  };

  // The core was restarted and opened a shell where the agent was, under the same address and name.
  fs.writeFileSync(path.join(HC, "name-sched-shell"), "");
  let res = await run("t2", SHELL, { id: "shell" });
  assert.equal(typed("t2"), "", "the shell gets nothing");
  assert.deepEqual([res.status, res.addr], ["ok", "n1"], res.summary);
  assert.equal(typed("n1"), "for t2\n", "a new agent gets it, once it is ready");

  // The agent quits between the look and the typing.
  // Where it was started from a shell in the shell, the core still calls the terminal idle.
  for (const [addr, left] of [["t3", SHELL], ["t7", { ...SHELL, status: at("idle").status }]]) {
    fs.writeFileSync(path.join(HC, `${addr}.now`), JSON.stringify(left));
    res = await run(addr, at("idle"));
    assert.equal(typed(addr), "");
    assert.deepEqual([res.status, res.summary], ["error", `没有发送。终端 ${addr} 里的 Agent 已退出或在等确认，请先看它`]);
  }

  res = await run("t4", at("blocked"));
  assert.deepEqual([typed("t4"), res.status, res.addr], ["", "blocked", "t4"], "one that waits for an answer keeps its question");
  // An agent that never says how it is works as before, as long as it is the terminal's own program.
  res = await run("t6", { state: "live", argv: ["opencode"], reported: false, status: null }, { agent: "opencode" });
  assert.deepEqual([typed("t6"), res.status, res.addr], ["for t6\n", "sent", "t6"], "and nobody can say how it went");
});

const waits = (addr, ...lines) => fs.writeFileSync(path.join(HC, `${addr}.waits`), lines.map((l) => `${typeof l === "string" ? l : JSON.stringify(l)}\n`).join(""));
const turn = (status, n = 5) => ({ ended: status !== "working", reason: status === "working" ? "timeout" : "status", status, turn: n });
const working = turn("working", 4);

test("SR15: a run in a live terminal ends when the agent's turn does, and says how the turn went", { skip: NO_SH }, async (t) => {
  const b = box(t);
  await b.open();
  const gone = '!{"error":{"kind":"not_found","message":"no such terminal"}}', away = '!{"error":{"kind":"unavailable","message":"the core is restarting"}}';
  const cases = {
    done: ["ok", working, turn("done")], idle: ["ok", turn("idle", 4), working, turn("idle")], failed: ["error", working, turn("error")],
    asks: ["blocked", working, turn("blocked")], quits: ["error", working, { ended: true, reason: "exit", status: null, exit_code: 1, turn: 4 }],
    closed: ["error", working, gone], core: ["ok", away, away, turn("done")],
  };
  for (const [addr, [status, ...lines]] of Object.entries(cases)) {
    terminal(addr, AGENT);
    waits(addr, ...lines);
    const { id } = await live(b, "go", { liveTerminal: addr });
    const res = await b.req("/jobs/run", { id, wait: true });
    assert.deepEqual([res.status, res.job.lastStatus], [status, status], `${addr}: ${res.record.summary}`);
    assert.ok(res.record.summary.includes(addr), "it says where to look");
    assert.match(fs.readFileSync((await b.runs(id))[0].output, "utf8"), new RegExp(`the screen of ${addr}`));
  }

  // The time limit holds for the turn, whether the agent still works, never began or can't be reached. It is not cut off.
  clock(t, "2027-03-01T10:00:00");
  for (const [addr, status, line, late] of [["slow", "timeout", working], ["lost", "timeout", away], ["deaf", "error", turn("idle", 4)], ["slept", "ok", away, turn("done")]]) {
    terminal(addr, AGENT);
    waits(addr, line);
    const { id } = await live(b, "go", { liveTerminal: addr, timeoutSec: 7200 });
    await b.req("/jobs/run", { id });
    await until("it waits", () => fs.existsSync(path.join(HC, `${addr}.waited`)));
    await sleep(600);
    assert.equal((await b.job(id)).running, true, addr);
    // `late`: the turn ended while this computer slept, past the limit.
    if (late) waits(addr, late);
    t.mock.timers.setTime(Date.now() + 3 * 3600000);
    await b.idle(id);
    assert.equal((await b.job(id)).lastStatus, status, addr);
    assert.ok(!fs.existsSync(path.join(HC, `${addr}.interrupted`)));
  }
});

test("SR16: a busy agent gets nothing typed: the run is skipped, or waits its turn, as the task says", { skip: NO_SH }, async (t) => {
  const b = box(t);
  await b.open();
  const busy = { ...AGENT, status: { app: "claude-code", state: "working" } };
  terminal("busy", busy);
  const { id } = await live(b, "go", { liveTerminal: "busy", schedule: daily("09:00") });
  assert.equal((await b.req("/jobs/run", { id, wait: true })).status, "skipped_overlap");
  assert.equal(typed("busy"), "");
  assert.deepEqual((await b.runs(id)).map((r) => r.status), ["skipped_overlap"], "and the history says so");

  // It begins a turn between the look and the typing.
  terminal("begins", AGENT);
  fs.writeFileSync(path.join(HC, "begins.now"), JSON.stringify(busy));
  const { id: begins } = await live(b, "go", { liveTerminal: "begins", schedule: daily("09:00") });
  assert.equal((await b.req("/jobs/run", { id: begins, wait: true })).status, "skipped_overlap");
  assert.equal(typed("begins"), "");

  for (const [addr, more] of [["later", { overlapPolicy: "queue" }], ["only", { schedule: once("2099-01-01 09:00") }]]) {
    terminal(addr, busy);
    const { id: queued } = await live(b, "go", { liveTerminal: addr, schedule: daily("09:00"), ...more });
    const run = b.req("/jobs/run", { id: queued, wait: true });
    await until("it waits", () => fs.existsSync(path.join(HC, `${addr}.waited`)));
    assert.equal(typed(addr), "");
    terminal(addr, AGENT);
    assert.equal((await run).status, "ok");
    assert.equal(typed(addr), "go\n");
  }
});

test("SR17: stopping a run in a live terminal stops the turn it started, and no other", { skip: NO_SH }, async (t) => {
  const b = box(t);
  await b.open();
  const busy = { ...AGENT, status: { app: "claude-code", state: "working" } };
  const interrupted = (addr) => fs.existsSync(path.join(HC, `${addr}.interrupted`));
  for (const [addr, term, ours] of [["ours", AGENT, true], ["theirs", busy, false]]) {
    terminal(addr, term);
    waits(addr, working);
    const { id } = await live(b, "go", { liveTerminal: addr, overlapPolicy: "queue" });
    await b.req("/jobs/run", { id });
    await until("it waits", () => fs.existsSync(path.join(HC, `${addr}.waited`)));
    terminal(addr, busy);
    await b.req("/jobs/stop", { id });
    await b.idle(id);
    assert.equal(interrupted(addr), ours, addr);
    assert.deepEqual([(await b.job(id)).lastStatus, typed(addr)], ["interrupted", ours ? "go\n" : ""]);
  }
});

// Stands in for the CLIs: it prints what the prompt says.
const cli = (name) => fs.writeFileSync(path.join(HOME, "bin", name), `#!/bin/sh
for a; do last=$a; done; printf '%s\\n' "$last"
`, { mode: 0o755 });

test("SR18: a new task does not skip permissions, a stored one keeps what it had, and a refused permission is no success", { skip: NO_SH }, async (t) => {
  const b = box(t);
  fs.writeFileSync(b.file("jobs.json"), JSON.stringify({ v: 1, jobs: [
    { id: "old", name: "old", agent: "claude", prompt: "x", schedule: never }, { id: "off", name: "off", agent: "claude", prompt: "x", schedule: never, yolo: false },
  ] }));
  await b.open();
  assert.deepEqual([(await b.job("old")).yolo, (await b.job("off")).yolo], [true, false]);
  await b.req("/jobs/save", { id: "old", name: "renamed", prompt: "x", schedule: never });
  assert.equal((await b.job("old")).yolo, true, "also when it is changed by someone who does not know the setting");
  assert.equal((await b.save("x")).yolo, false);

  for (const bin of ["claude", "opencode"]) cli(bin);
  const result = (more) => JSON.stringify({ type: "result", result: "I could not write it", is_error: false, permission_denials: [], ...more });
  const denials = { permission_denials: [{ tool_name: "Write" }, { tool_name: "Write" }, { tool_name: "Bash" }] };
  for (const [agent, prompt, yolo, status, says] of [
    ["claude", result({}), false, "ok", /^I could not write it$/],
    ["claude", result(denials), false, "denied", /Write、Bash.*I could not write it/],
    ["claude", result(denials), true, "ok", /^I could not/],
    ["claude", result({ is_error: true, result: "API Error" }), true, "error", /^API Error$/],
    ["opencode", "! permission requested: edit (a.txt); auto-rejecting", false, "denied", /edit \(a\.txt\)/],
  ]) {
    const { id } = await b.save(prompt, { agent, yolo, sessionMode: "ephemeral" });
    const res = await b.req("/jobs/run", { id, wait: true });
    assert.equal(res.status, status, `${agent} ${prompt}`);
    assert.match(res.record.summary, says);
  }
});

test("SR19: a failed run gives one notice, a task that goes on failing does not flood, and one that was stopped is silent", { skip: NO_SH }, async (t) => {
  clock(t, "2027-03-01T08:59:00");
  const b = box(t);
  await b.open();
  fs.rmSync(NOTICES, { force: true });
  const waiting = () => fs.readdirSync(b.file("notices"));
  const { id } = await b.save("echo secret; exit 3", { name: "Nightly", schedule: { mode: "interval", everyMinutes: 1, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] } });
  for (let m = 0; m < 20; m++) await b.tickAt(`2027-03-01T09:${String(m).padStart(2, "0")}:05`);
  assert.ok((await b.runs(id)).length > 3, "it ran and failed again and again");
  await until("the system shows it", () => notices().length);
  await sleep(600);
  assert.equal(notices().length, 1, notices().join("\n"));
  assert.match(notices()[0], /失败：Nightly/);
  assert.ok(!notices()[0].includes("secret"), "what the task wrote is not for a lock screen");
  assert.deepEqual(waiting(), []);
  await b.tickAt("2027-03-01T16:00:05");
  await until("still failing hours later, it says so again", () => notices().length === 2);
  await b.req("/jobs/run", { id, wait: true });
  await until("a run started by hand always answers", () => notices().length === 3);

  // The open window has taken it.
  await b.req("/jobs/run", { id, wait: true });
  const [name] = waiting();
  const notice = JSON.parse(b.text(`notices/${name}`));
  assert.deepEqual([notice.title, notice.body], ["定时任务失败：Nightly", "secret"]);
  assert.match(fs.readFileSync(notice.output, "utf8"), /secret/);
  fs.unlinkSync(b.file(`notices/${name}`));
  await b.req("/jobs/run", { id: (await b.save("true")).id, wait: true });
  const { id: long } = await b.save("touch began; sleep 30");
  await b.req("/jobs/run", { id: long });
  await until("it runs", () => fs.existsSync(b.file("began")));
  await b.req("/jobs/stop", { id: long });
  await b.idle(long);
  await sleep(600);
  assert.equal(notices().length, 3, "taken by the window, a success, stopped by hand: nothing to say");

  // The daemon went away before anyone saw it: the next one passes it on.
  await b.req("/jobs/run", { id, wait: true });
  fs.renameSync(b.file(`notices/${waiting()[0]}`), b.file("kept"));
  await b.daemon.close();
  await sleep(400);
  fs.renameSync(b.file("kept"), b.file("notices/1.json"));
  await b.open();
  await until("it is not lost", () => notices().length === 4);
});

test("SR20: all a run wrote is in a file for this user only, within limits, and goes and comes back with its task", { skip: NO_SH }, async (t) => {
  const b = box(t);
  await b.open();
  const { id } = await b.save("i=0; while [ $i -lt 60 ]; do echo \"line $i\"; i=$((i+1)); done; echo 警告 >&2; exit 2");
  await b.req("/jobs/run", { id, wait: true });
  const [{ output }] = await b.runs(id);
  const text = fs.readFileSync(output, "utf8");
  for (let i = 0; i < 60; i++) assert.ok(text.includes(`line ${i}\n`));
  assert.ok(text.includes("警告"));
  assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(output)).mode & 0o777, 0o700);

  const files = () => { try { return fs.readdirSync(path.dirname(output)); } catch { return []; } };
  const { id: loud } = await b.save("echo first; yes 汉字汉字汉字汉字汉字 | head -c 6000000; echo; echo last");
  await b.req("/jobs/run", { id: loud, wait: true });
  const big = fs.readFileSync((await b.runs(loud))[0].output);
  assert.ok(big.length <= 1024 * 1024 && big.length > 900000, String(big.length));
  assert.ok(big.includes("first") && big.includes("last") && big.includes("中间省略"));

  for (let i = 0; i < 33; i++) fs.writeFileSync(path.join(path.dirname(output), `2020-01-01 00.00.${String(i).padStart(2, "0")}-aa.txt`), "old");
  await b.save("echo again", { id });
  await b.req("/jobs/run", { id, wait: true });
  assert.equal(files().length, 30);
  assert.ok(files().includes(path.basename(output)), "the oldest went first");

  const { deletedJob, trashedLog } = await b.req("/jobs/delete", { id });
  assert.deepEqual(files(), []);
  await b.req("/jobs/restore", { job: deletedJob, trashedLog });
  assert.equal(files().length, 30);
  assert.equal((await b.runs(id))[1].output, output);
  await b.req("/jobs/delete", { id });
  await b.daemon.close();
  await b.open();
  await until("nothing of a deleted task stays", () => !fs.readdirSync(b.file("trash")).some((n) => n.endsWith(".outputs")));
});

// The panel's code runs whole, on elements that only keep their texts, with the real shell behind `exec`.
const ui = globalThis.__sched = { props: {}, exec: (cmd, args) => new Promise((r) => execFile(cmd, args, (e, stdout, stderr) => r({ code: e ? 1 : 0, stdout, stderr }))) };
const stubs = {
  kit: `const el = () => new Proxy({ texts: [], clicks: {} }, { get: (o, k, me) => k in o ? o[k] : (...a) => {
      if (k === "when") return a[0] ? a[1](me) : me;
      if (k === "id") o.name = a[0];
      if (k === "on_click" || k === "on_item_click") o.clicks[o.name] = a[0];
      for (const c of k === "child" ? [a[0]] : k === "children" ? a[0] : []) {
        o.texts.push(...(typeof c === "string" ? [c] : c?.texts ?? []));
        Object.assign(o.clicks, c?.clicks);
      }
      return me;
    } });
    class Field { v = ""; value() { return this.v; } set_value(v) { this.v = String(v); } on() {} focus() {} release() {} }
    export class View {}
    export const v_virtual_list = (name, n, _h, _key, rows) => { const e = el(); e.name = name; rows({ start: 0, end: n }).forEach((r) => e.child(r)); return e; };
    export const div = el, svg = el, v_flex = el, h_flex = el, Input = { new: el }, Textarea = Input, Scrollbar = { vertical: el };
    export const InputState = { new: () => new Field() }, TextareaState = InputState, VirtualListScrollHandle = InputState, ScrollHandle = InputState;`,
  herdr: `const ui = globalThis.__sched, none = () => null, list = () => [];
    export const appHome = () => ui.appHome, home = () => ${JSON.stringify(HOME)}, checking = () => false, settings = () => ({}), props = () => ui.props;
    export const window = () => ({ platform: "macos", visible: ui.visible ?? true }), theme = () => new Proxy({}, { get: () => "#112233" });
    export const notify = (n) => { ui.notes?.push(n); }, run = (...a) => { ui.ran?.push(a); }, setShared = (k, v) => { (ui.shared ??= {})[k] = v; }, shared = (k) => ui.shared?.[k] ?? null;
    export const watchFolder = () => { let end; const p = new Promise((r) => { end = r; }); ui.folderChanged = end; p.cancel = () => end([]); return p; };
    export const focused = none, openOverlay = none, closeOverlay = none, panes = list, spaces = list, terminals = list, keys = list;
    export const nextCommand = () => new Promise(() => {}), exec = (...a) => ui.exec(...a), hc = none, readTextFile = none;`,
};
const code = (js) => ({ url: `data:text/javascript,${encodeURIComponent(js)}`, shortCircuit: true });
const hooks = registerHooks({ resolve: (spec, ctx, next) => spec.startsWith("gpui-") ? code(stubs.kit) : spec === "herdr" ? code(stubs.herdr) : next(spec, ctx) });
after(() => hooks.deregister());
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
async function mount(t, props) {
  const { default: Scheduler } = await import("../overlay/mods/scheduler/main.js");
  const view = new Scheduler(), timers = [];
  const cx = { notify() {}, sleep, focus_handle: () => ({}), spawn: (fn) => { fn(cx); }, timer: { after() {}, every: (ms, fn) => { timers.push(() => fn(cx)); return { cancel: () => { timers.length = 0; } }; } } };
  ui.props = props;
  view.init(props, cx);
  t.after(() => view.close());
  return { view, cx, click: (id, ...a) => view.render(cx).clicks[id](...a, cx), texts: () => view.render(cx).texts, tick: () => timers.forEach((fn) => fn()) };
}

test("SR26: a program that takes its time to start is waited for, by the panel and by the command line tool", { skip: NO_SH }, async (t) => {
  const app = ui.appHome = fs.mkdtempSync(path.join(os.tmpdir(), "sched-slow-")), state = path.join(app, "data/scheduler/daemon.json");
  fs.mkdirSync(path.join(app, "mods"));
  fs.mkdirSync(path.dirname(state), { recursive: true });
  fs.symlinkSync(path.dirname(DAEMON), path.join(app, "mods/scheduler"));
  fs.writeFileSync(path.join(app, "data/scheduler/jobs.json"), JSON.stringify({ v: 1, jobs: [{ id: "a", name: "nightly", agent: "shell", prompt: "true", enabled: false, schedule: never }] }));
  const pid = () => { try { return JSON.parse(fs.readFileSync(state, "utf8")).pid; } catch { return 0; } };
  const end = async () => { const last = pid(); if (last) { process.kill(last); await until("it ends", () => !alive(last)); } };
  const slow = path.join(app, "slow.mjs");
  fs.writeFileSync(slow, `if (process.argv[1]?.endsWith("scheduler-daemon.mjs")) await new Promise((r) => setTimeout(r, 4000));`);
  process.env.NODE_OPTIONS = `--import ${slow}`;
  t.after(async () => { delete process.env.NODE_OPTIONS; await end(); fs.rmSync(app, { recursive: true, force: true }); });
  const { view, texts } = await mount(t, {});
  const seen = new Set();
  await until("the task is there", () => { const now = texts(); seen.add(view.error); return now.includes("nightly"); }, 20000);
  assert.deepEqual([...seen], [null]);
  await end();
  const r = spawnSync(process.execPath, [path.join(path.dirname(DAEMON), "sched-cli.mjs"), "list"], { encoding: "utf8", env: { ...process.env, HERDR_APP_HOME: app } });
  assert.equal(JSON.parse(r.stdout || "{}").jobs?.[0].name, "nightly", r.stderr);
});

test("SR27: a request whose answer got lost is not sent again: one run, one task, one deletion", { skip: NO_SH }, async (t) => {
  const b = box(t), app = path.join(b.dir, "app"), real = globalThis.fetch;
  ui.appHome = app;
  fs.mkdirSync(path.join(app, "data"), { recursive: true });
  fs.symlinkSync(b.dir, path.join(app, "data/scheduler"));
  await b.open();
  const { id } = await b.save("sleep 1", { overlapPolicy: "queue" });
  let lose = "", asked = 0;
  globalThis.fetch = async (at, init) => {
    const answer = await real(at, init);
    if (new URL(at).pathname !== lose) return answer;
    asked++; throw new TypeError("fetch failed");
  };
  t.after(() => { globalThis.fetch = real; delete ui.notes; });
  const notes = ui.notes = [], { view, cx } = await mount(t, {});
  const press = async (ep, act) => { lose = ep; asked = 0; notes.length = 0; act(); await until("the panel says it", () => notes.length); lose = ""; assert.equal(asked, 1, ep); assert.match(notes[0].body, /没有收到.*可能已经/); };
  const job = (id) => view.jobs.find((j) => j.id === id);
  await until("the task shows", () => job(id));

  await press("/jobs/run", () => view.runOrStopJob(job(id), cx));
  await b.idle(id); await sleep(300); await b.idle(id);
  assert.equal((await b.runs(id)).length, 1);

  view.openNewEditor(cx);
  view.edName.set_value("only one"); view.edPrompt.set_value("true"); view.edCwd.set_value(b.dir);
  await press("/jobs/save", () => view.saveDraft(cx));
  assert.equal(view.draft?.id, null, "what was typed is still there");
  view.saveDraft(cx);
  await until("it is saved", () => !view.draft);
  assert.equal((await b.req("/jobs")).jobs.filter((j) => j.name === "only one").length, 1);

  view.confirmAction = { kind: "delete", job: job(id) };
  await press("/jobs/delete", () => view.executeConfirmedAction(cx));
  assert.equal(await b.job(id), undefined);
});

test("SR12: saved tasks run although nobody opened the panel, and nothing is started without one", { skip: NO_SH }, async (t) => {
  const layout = JSON.parse(fs.readFileSync(new URL("../overlay/layouts/herdr-powertools.json", import.meta.url), "utf8"));
  const block = layout.children.find((c) => c.id === "work").children.find((c) => c.content?.mod === "scheduler");
  assert.equal(block?.size.px, 0, "a part of the scheduler is always there, without taking room");
  ui.appHome = fs.mkdtempSync(path.join(os.tmpdir(), "sched-app-"));
  fs.mkdirSync(path.join(ui.appHome, "mods"));
  fs.symlinkSync(path.dirname(DAEMON), path.join(ui.appHome, "mods/scheduler"));
  const dir = path.join(ui.appHome, "data/scheduler"), state = path.join(dir, "daemon.json");
  const pid = () => { try { return JSON.parse(fs.readFileSync(state, "utf8")).pid; } catch { return 0; } };
  t.after(async () => {
    const last = pid();
    if (last && alive(last)) process.kill(last);
    await until("the daemon is gone", () => !last || !alive(last));
    fs.rmSync(ui.appHome, { recursive: true, force: true });
  });
  const save = (enabled) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "jobs.json"), JSON.stringify({ v: 1, jobs: [{ id: "a", name: "a", agent: "shell", prompt: "true", enabled, schedule: daily("09:00") }] }));
  };

  const { tick, texts } = await mount(t, block.content.props);
  assert.deepEqual(texts(), []);
  await sleep(500);
  save(false);
  tick();
  await sleep(500);
  assert.equal(pid(), 0, "no task, or only a paused one");
  save(true);
  tick();
  const first = await until("the daemon is up", pid);
  await sleep(500); // the panel's code has seen that too: a start it takes for failed holds the next one back for 3 s
  process.kill(first, "SIGKILL");
  await until("it is gone", () => !alive(first));
  await until("it is up again", () => { tick(); return pid() !== first && pid(); }, 30000);
});

test("SR13: the panel says when saved tasks will not run by themselves", async (t) => {
  ui.appHome = path.join(HOME, "no-app");
  const { exec } = ui;
  ui.exec = async () => ({ code: 1, stdout: "", stderr: "" }); // it starts nothing here
  t.after(() => { ui.exec = exec; });
  const { view, texts } = await mount(t, {});
  const hint = () => texts().includes("电脑重启后，要先打开 Herdr，任务才会执行");
  view.jobs = [];
  assert.equal(hint(), false);
  view.jobs = [{ id: "a", name: "a", agent: "shell", enabled: true, schedule: daily("09:00") }];
  assert.equal(hint(), true);
  view.launchAgent = { supported: true, installed: true, loaded: true };
  assert.equal(hint(), false);
});

// The panel against a daemon in this process.
async function panel(t, b) {
  ui.appHome = fs.mkdtempSync(path.join(os.tmpdir(), "sched-panel-"));
  fs.mkdirSync(path.join(ui.appHome, "data"));
  fs.symlinkSync(b.dir, path.join(ui.appHome, "data/scheduler"));
  t.after(() => fs.rmSync(ui.appHome, { recursive: true, force: true }));
  Object.assign(ui, { notes: [], ran: [], shared: {}, visible: true });
  const p = await mount(t, { standalone: true });
  const saved = async () => { const n = ui.notes.length; p.view.saveDraft(p.cx); await until("the save answers", () => ui.notes.length > n && !p.view.saving); return ui.notes.at(-1); };
  return { ...p, saved, list: async () => (await b.req("/jobs")).jobs };
}

test("SR21: the form starts without skipped permissions, says what that means, and keeps what a stored task has", { skip: NO_SH }, async (t) => {
  const b = box(t);
  fs.writeFileSync(b.file("jobs.json"), JSON.stringify({ v: 1, jobs: [{ id: "old", name: "old", agent: "claude", prompt: "x", schedule: never, timeoutSec: 45 }] }));
  await b.open();
  const { view, cx, texts, click, saved, list } = await panel(t, b);
  const field = (f, v) => view[f].set_value(v);
  const byName = async (name) => (await list()).find((j) => j.name === name);

  view.openNewEditor(cx);
  assert.ok(texts().includes("自动放行权限: 关") && texts().some((x) => x.includes("权限不足")));
  field("edName", "new"); field("edPrompt", "do it"); field("edTimeout", "90"); field("edGrace", "0");
  click("sc-ov-queue", {});
  assert.equal((await saved()).title, "已保存定时任务");
  const { yolo, timeoutSec, overlapPolicy, missedRunGraceMinutes } = await byName("new");
  assert.deepEqual([yolo, timeoutSec, overlapPolicy, missedRunGraceMinutes], [false, 5400, "queue", 0]);

  view.openEditJob(await byName("old"), cx);
  assert.ok(texts().includes("自动放行权限: 开"));
  field("edTimeout", "ten");
  assert.equal((await saved()).title, "时间填得不对");
  assert.equal(view.edTimeout.value(), "ten", "nothing typed is lost");
  field("edTimeout", "");
  assert.equal((await saved()).title, "已保存定时任务");
  assert.deepEqual([(await byName("old")).yolo, (await byName("old")).timeoutSec], [true, 600]);

  // Where the setting does nothing it is not offered.
  view.openNewEditor(cx);
  click("sc-ag-shell", {});
  assert.ok(!texts().some((x) => x.startsWith("自动放行权限")) && texts().some((x) => x.includes("没有权限开关")));
  // A text kept by a version with fewer fields.
  view.openKeptDraft({ draft: { ...view.draft }, values: view.formFields().slice(0, -2).map(() => "kept") }, cx);
  assert.deepEqual([view.edPrompt.value(), view.edTimeout.value()], ["kept", ""]);
  view.endForm();
});

test("SR22: a click on a run opens all it wrote, and the panel opens on the task that failed", { skip: NO_SH }, async (t) => {
  const b = box(t);
  await b.open();
  const { id } = await b.save("echo why; exit 1", { name: "broken" });
  await b.req("/jobs/run", { id, wait: true });
  await b.save("true", { name: "newer" });
  const { view, cx, click, texts } = await panel(t, b);
  await until("the runs are there", () => { texts(); view.refresh(cx, { silent: true }); return view.runs.length; });
  assert.equal(view.selectedId, id);
  assert.ok(texts().includes("● 失败"));
  click("sc-runs-vlist", `${view.runs[0].ts}-0`);
  assert.equal(ui.ran.at(-1)[1].mod, "file-editor");
  assert.match(fs.readFileSync(ui.shared["herdr.fileOpenQueue"][0].path, "utf8"), /why/);
});

test("SR23: the open window shows a notice and takes it from the daemon; a hidden one leaves it", { skip: NO_SH }, async (t) => {
  const b = box(t);
  await b.open();
  await panel(t, b);
  const service = await mount(t, { service: true });
  await until("it watches", () => ui.folderChanged);
  const left = () => fs.readdirSync(b.file("notices")).length;
  const post = (name) => { fs.writeFileSync(b.file(`notices/${name}.json`), JSON.stringify({ title: name, body: "why" })); ui.folderChanged([]); };
  post("seen");
  await until("it is taken", () => !left());
  assert.deepEqual(ui.notes.map((n) => [n.title, n.level, n.action.name]), [["seen", "error", "tabs-names.open-scheduler-tab"]]);
  ui.visible = false;
  post("away");
  await sleep(300);
  assert.deepEqual([left(), ui.notes.length], [1, 1]);
  service.view.close();
});

const PWSH = process.platform !== "win32" && spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;
test("SR24: Windows shows a notice through PowerShell, whatever is in its title", { skip: !PWSH && "needs a PowerShell without Windows' own classes" }, () => {
  // Classes with the names of Windows' own, which only Windows has, keep what they are given.
  const fake = `Add-Type 'namespace Windows.UI.Notifications { using System; using System.Xml;
    public enum ToastTemplateType { ToastText02 }
    public class ToastNotification { public XmlDocument X; public ToastNotification(XmlDocument x) { X = x; } }
    public class Notifier { public void Show(ToastNotification n) { foreach (XmlNode t in n.X.GetElementsByTagName("text")) Console.WriteLine(t.InnerText); } }
    public class ToastNotificationManager {
      public static XmlDocument GetTemplateContent(ToastTemplateType t) { var x = new XmlDocument(); x.LoadXml("<t><text/><text/></t>"); return x; }
      public static Notifier CreateToastNotifier(string id) { Console.WriteLine(id); return new Notifier(); } } }' -ReferencedAssemblies System.Xml.ReaderWriter,System.Console; `;
  const title = "失败：it's ’quoted’ \"$(whoami)\" `x` <b>&; exit", [bin, args] = systemNotice(title, "看一看", "win32");
  assert.equal(bin, "powershell.exe");
  const script = args.at(-1).replace("ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]", "ToastNotificationManager]");
  const r = spawnSync("pwsh", [...args.slice(0, -1), `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${fake}${script}`], { encoding: "utf8" });
  assert.deepEqual(r.stdout.trim().split(/\r?\n/), ["{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe", title, "看一看"], r.stderr);
});

const MAC = process.platform !== "darwin" && "launchd is on macOS";
for (const [how, skip, loginItem, comesBack, program] of [
  ["install.sh, with the login item", MAC, true, true, (app) => ["bash", ["install.sh", "--skip-tests", "--target", app]]],
  ["install.sh, without it", MAC, false, false, (app) => ["bash", ["install.sh", "--skip-tests", "--target", app]]],
  ["install-overlay.mjs, as install.ps1 runs it", false, false, false, (app) => [process.execPath, ["scripts/install-overlay.mjs", "install", app]]],
]) test(`SR14: an update replaces the running daemon, or it would keep the old code until the next reboot: ${how}`, { skip }, async (t) => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), "sched-update-")), data = path.join(app, "data/scheduler"), bin = path.join(app, "bin");
  const script = path.join(app, "mods/scheduler/scheduler-daemon.mjs"), state = path.join(data, "daemon.json");
  const pid = () => { try { return JSON.parse(fs.readFileSync(state, "utf8")).pid; } catch { return 0; } };
  t.after(async () => {
    const last = pid();
    if (last) { process.kill(last); await until("it ends", () => !alive(last)); }
    fs.rmSync(app, { recursive: true, force: true });
  });
  fs.mkdirSync(bin);
  // The login item of this test and no other: the label of the real one, but nothing here asks the real launchd.
  const label = `gui/${process.getuid?.()}/dev.herdr.workbench.scheduler`;
  fs.writeFileSync(path.join(bin, "launchctl"), `#!/bin/sh
[ "$*" = "kickstart -k ${label}" ] && ${loginItem} || { echo "Could not find service" >&2; exit 113; }
"${process.execPath}" "${script}" "${state}" "${data}" --detach
`, { mode: 0o755 });
  const plist = path.join(HOME, "Library/LaunchAgents/dev.herdr.workbench.scheduler.plist");
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  if (loginItem) fs.writeFileSync(plist, `<string>${script}</string>`);
  t.after(() => fs.rmSync(plist, { force: true }));
  fs.writeFileSync(path.join(bin, "herdr-app"), "#!/bin/sh\n", { mode: 0o755 });
  for (const compiler of ["swiftc", "clang"]) fs.writeFileSync(path.join(bin, compiler), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.cpSync(path.dirname(DAEMON), path.dirname(script), { recursive: true });
  spawn(process.execPath, [script, state, data], { stdio: "ignore" });
  const old = await until("the old daemon is up", pid);
  const [cmd, args] = program(app);
  const r = spawnSync(cmd, args, { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", env: { ...process.env, HERDR_APP_HOME: app, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  await until("the old daemon is gone", () => !alive(old));
  if (comesBack) await until("the new one is up", () => pid() && pid() !== old && alive(pid()));
  else assert.equal(pid(), 0);
});

// The program that is left when the product goes, or goes back: the old one never, and its login item only with its program.
const sh = (app, ...how) => ["bash", ["install.sh", "--target", app, ...how]], overlay = (app, how) => [process.execPath, ["scripts/install-overlay.mjs", how, app]];
for (const [how, skip, installs, stays, install, back] of [
  ["install.sh --uninstall", MAC, 1, false, (app) => sh(app, "--skip-tests"), (app) => sh(app, "--uninstall")],
  ["install.sh --rollback", MAC, 1, false, (app) => sh(app, "--skip-tests"), (app) => sh(app, "--rollback")],
  ["install.sh --rollback to an older one", MAC, 2, true, (app) => sh(app, "--skip-tests"), (app) => sh(app, "--rollback")],
  ["install-overlay.mjs, as install.ps1 -Uninstall runs it", false, 1, false, (app) => overlay(app, "install"), (app) => overlay(app, "uninstall")],
  ["install-overlay.mjs, as install.ps1 -Rollback runs it", false, 1, false, (app) => overlay(app, "install"), (app) => overlay(app, "rollback")],
]) test(`SR25: no task runs any more, and none is lost: ${how}`, { skip }, async (t) => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), "sched-gone-")), data = path.join(app, "data/scheduler"), bin = path.join(app, "bin");
  const script = path.join(app, "mods/scheduler/scheduler-daemon.mjs"), state = path.join(data, "daemon.json"), asked = path.join(app, "launchctl.log");
  const pid = () => { try { return JSON.parse(fs.readFileSync(state, "utf8")).pid; } catch { return 0; } };
  const plist = path.join(HOME, "Library/LaunchAgents/dev.herdr.workbench.scheduler.plist");
  t.after(() => { if (pid()) process.kill(pid()); fs.rmSync(app, { recursive: true, force: true }); fs.rmSync(plist, { force: true }); });
  fs.mkdirSync(bin);
  // Never the real launchd: the label is the one of the person's own login item.
  fs.writeFileSync(path.join(bin, "launchctl"), `#!/bin/sh\necho "$*" >> "${asked}"\n`, { mode: 0o755 });
  for (const compiler of ["swiftc", "clang"]) fs.writeFileSync(path.join(bin, compiler), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const run = ([cmd, args]) => {
    const r = spawnSync(cmd, args, { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", env: { ...process.env, HERDR_SKIP_CHECK: "1", HERDR_APP_HOME: app, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  };
  const boot = async () => { spawn(process.execPath, [script, state, data], { stdio: "ignore" }); return until("it is up", pid); };
  const login = (program) => { fs.mkdirSync(path.dirname(plist), { recursive: true }); fs.writeFileSync(plist, `<string>${program}</string>`); };

  for (let i = 0; i < installs; i++) run(install(app));
  const jobs = path.join(data, "jobs.json"), past = path.join(data, "runs/a.jsonl");
  fs.mkdirSync(path.dirname(past), { recursive: true });
  fs.writeFileSync(jobs, JSON.stringify({ jobs: [{ id: "a", name: "mine", prompt: "true", agent: "shell", schedule: never, enabled: true }] }));
  fs.writeFileSync(past, "{}\n");
  login(script);
  const old = await boot();
  run(back(app));
  await until("the program is gone", () => !alive(old));
  assert.equal(fs.existsSync(script), stays);
  assert.equal(JSON.parse(fs.readFileSync(jobs, "utf8")).jobs[0].name, "mine");
  assert.equal(fs.readFileSync(past, "utf8"), "{}\n");
  if (install(app)[0] !== "bash") return; // Windows has no login item
  const label = `gui/${process.getuid()}/dev.herdr.workbench.scheduler`;
  assert.deepEqual([fs.existsSync(plist), fs.readFileSync(asked, "utf8")], stays ? [true, `kickstart -k ${label}\n`] : [false, `bootout ${label}\n`]);

  // Another Herdr's login item is not ours to end.
  if (!how.endsWith("--uninstall")) return;
  fs.rmSync(asked);
  run(install(app));
  login("/elsewhere/mods/scheduler/scheduler-daemon.mjs");
  run(back(app));
  assert.deepEqual([fs.existsSync(plist), fs.existsSync(asked)], [true, false]);
});

test("PW20: the panel lists the watched pull requests with their agent and what is wrong, also without a task", { skip: NO_SH }, async (t) => {
  const b = box(t), dir = b.file("watches"), id = (n) => `github%3Ao%2Fr%3A${n}`;
  const watch = (n, more) => fs.writeFileSync(path.join(dir, `${id(n)}.json`), JSON.stringify({ id: id(n), provider: "github", repo: "o/r", number: n, title: `Change ${n}`, url: "", agent: { terminal: "t1", name: "Claude · app" }, told: {}, on: true,
    lookedAt: Date.now(), changedAt: 0, failures: 0, byTalk: 0, endedAt: Date.now(), error: "", note: "", woke: null, sending: null, ...more }));
  fs.mkdirSync(dir, { recursive: true });
  watch(1, { woke: { at: Date.now(), what: "1 个检查失败" } });
  watch(2, { error: "GitHub 登录已过期", failures: 2 });
  watch(3, { on: false, why: "已合并" });
  watch(4, { on: false, why: "连续 8 次读不到它" });
  fs.writeFileSync(path.join(dir, "broken.json"), "{");
  await b.open();
  const { view, cx, click, texts } = await panel(t, b);
  view.refresh(cx);
  await until("the list is there", () => texts().includes("盯着的 PR (4)"));
  const all = texts().join("\n");
  assert.match(all, /#1 Change 1\n停止\no\/r · Claude · app · .* 看过\n.* 告诉过它：1 个检查失败/);
  assert.match(all, /#2 Change 2\n停止\n.*\nGitHub 登录已过期/);
  assert.match(all, /#3 Change 3\n移除\n.*\n已停止：已合并/);
  assert.match(all, /#4 Change 4\n继续\n移除\n.*\n已停止：连续 8 次读不到它/);
  assert.match(all, /记录读不了.*broken\.json/);
  assert.ok(texts().includes("电脑重启后，要先打开 Herdr，才会接着盯"));

  click(`sc-w-stop-${id(1)}`, {});
  await until("it is gone", () => texts().includes("盯着的 PR (3)"));
  assert.equal(fs.existsSync(path.join(dir, `${id(1)}.json`)), false);
  click(`sc-w-go-${id(4)}`, {});
  await until("it goes on", async () => (await b.req("/watches")).watches.find((w) => w.number === 4).on);
});
