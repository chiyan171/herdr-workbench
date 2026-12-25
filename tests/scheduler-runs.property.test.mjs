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
import { mulberry32 } from "./fuzz-rng.mjs";

// The daemon looks for its login item in the home folder. It must not find the one of the person who runs the tests.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sched-home-"));
process.env.HOME = process.env.USERPROFILE = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
// Stands in for `hc`, with a file per terminal that says what `hc get` says. Like the real one it takes a text that begins
// with "-" for an option unless "--" comes first, types with --if only at that status, and gives no name twice.
// What is typed goes into <terminal>.typed. <terminal>.now is what the terminal turns into right after a look at it, and
// <terminal>.away is how many looks at it fail, and "refuses" how each text is refused.
// <terminal>.waits has a line for each `hc wait`: what it says, or after "!" how it fails. Without one, a turn has ended well.
const HC = path.join(HOME, "hc");
fs.mkdirSync(path.join(HOME, "bin"));
fs.mkdirSync(HC);
fs.writeFileSync(path.join(HOME, "bin/hc"), `#!/bin/sh
cd '${HC}'; cmd=$1; shift; [ "$1" != --json ] || shift
case $cmd in
get)
  away=$(cat "$1.away" 2>/dev/null || echo 0); [ "$away" -lt 1 ] || { echo $((away - 1)) > "$1.away"; echo '{"error":{"kind":"unreachable","message":"no core"}}' >&2; exit 5; }
  [ -e "$1" ] || { echo '{"error":{"kind":"not_found"}}' >&2; exit 3; }; cat "$1"; [ ! -e "$1.now" ] || mv "$1.now" "$1" ;;
run)
  while [ $# -gt 0 ] && [ "$1" != -- ]; do [ "$1" = --name ] && name=$2; shift; done
  [ -e "name-$name" ] && { echo '{"error":{"kind":"name_taken"}}' >&2; exit 1; }
  i=$(( $(ls | grep -c '^n[0-9]*$') + 1 )); while ! mkdir "made$i" 2>/dev/null; do i=$((i + 1)); done; new=n$i
  echo "{\\"state\\":\\"live\\",\\"argv\\":[\\"$2\\"],\\"reported\\":false,\\"status\\":null}" > $new
  (sleep $(cat ready 2>/dev/null || echo 2.5); echo "{\\"state\\":\\"live\\",\\"argv\\":[\\"$2\\"],\\"reported\\":true,\\"status\\":{\\"state\\":\\"idle\\"}}" > $new) >/dev/null 2>&1 &
  echo "{\\"address\\":\\"$new\\"}" ;;
send)
  [ ! -e refuses ] || { cat refuses >&2; exit 1; }
  if [ "$1" = --if ]; then
    [ "$3" = -- ] && at=$4 || at=$3
    grep -q "\\"state\\":\\"$2\\"}" "$at" || { echo '{"error":{"kind":"status_mismatch"}}' >&2; exit 10; }
    shift 2
  fi
  [ "$1" = -- ] && shift || case "$2" in -*) echo "unexpected argument '$2' found" >&2; exit 2 ;; esac
  printf '%s\\n' "$2" >> "$1.typed"
  grep -q '"reported":true' "$1" && echo '{"started":true,"status":"idle","turn":4}' || echo '{"started":null,"status":null,"turn":0}' ;;
wait)
  echo "$2" >> "$3.waited"; line=$(head -1 "$3.waits" 2>/dev/null)
  [ "$(wc -l < "$3.waits" 2>/dev/null || echo 0)" -lt 2 ] || { tail -n +2 "$3.waits" > "$3.rest"; mv "$3.rest" "$3.waits"; }
  sleep $(cat answers 2>/dev/null || echo 0.1)
  case $line in "") echo '{"ended":true,"reason":"status","status":"done","turn":5}' ;; !*) echo "\${line#!}" >&2; exit 5 ;; *) echo "$line" ;; esac ;;
read) shift 2; echo "the screen of $1" ;;
connect) exec '${process.execPath}' '${path.join(HOME, "connect.mjs")}' ;;
interrupt) shift 2; echo x >> "$1.interrupted"; echo '{"outcome":"stopped"}' ;;
esac
`, { mode: 0o755 });
// `hc connect`: the same send, asked for on one line of its input, which has no longest length.
fs.writeFileSync(path.join(HOME, "connect.mjs"), `import fs from "node:fs";
let line = "";
process.stdin.setEncoding("utf8").on("data", (d) => {
  if (!(line += d).includes("\\n")) return;
  const { terminal, text } = JSON.parse(line).params;
  fs.appendFileSync(terminal + ".typed", text + "\\n");
  console.log(JSON.stringify({ result: { started: true, status: "idle", turn: 4 } }));
  process.exit(0);
});
`);
// Stands in for what shows a notice of the system's own: its title and its text, a line each time.
const NOTICES = path.join(HOME, "notices");
for (const bin of ["osascript", "notify-send"]) fs.writeFileSync(path.join(HOME, "bin", bin), `#!/bin/sh
for a; do title=$body; body=$a; done; echo "$title | $body" >> '${NOTICES}'
`, { mode: 0o755 });
const notices = () => { try { return fs.readFileSync(NOTICES, "utf8").split("\n").filter(Boolean); } catch { return []; } };
process.env.PATH = `${path.join(HOME, "bin")}${path.delimiter}${process.env.PATH}`;
const DAEMON = fileURLToPath(new URL("../overlay/mods/scheduler/scheduler-daemon.mjs", import.meta.url));
const { createSchedulerDaemon, directCommand, setLaunchAgentEnabled, systemNotice } = await import("../overlay/mods/scheduler/scheduler-daemon.mjs");

const NO_SH = process.platform === "win32" && "the commands are for sh";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The waits of the daemon are long: here they, and those of the test, take one `k`th. */
function hurry(on, k) { const wait = on.setTimeout; on.setTimeout = (fn, ms, ...a) => wait(fn, ms / k, ...a); return () => { on.setTimeout = wait; }; }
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
    // A daemon of its own, for which time goes `k` times as fast.
    start: (k) => spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(`(${hurry})(globalThis, ${k}); const from = Date.now(), now = Date.now; Date.now = () => from + (now() - from) * ${k}; const { timeout } = AbortSignal; AbortSignal.timeout = (ms) => timeout.call(AbortSignal, Math.ceil(ms / ${k}));`)}`, DAEMON, stateFile, dir], { stdio: "ignore" }),
    async boot(k = 1) {
      const child = b.start(k);
      t.after(() => { child.kill("SIGKILL"); });
      await until("the daemon answers or ends", async () => child.exitCode !== null || (JSON.parse(b.text("daemon.json") || "{}").pid === child.pid && b.req("/health").catch(() => null)), 20000); // a hung one is given 8 s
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
    assert.deepEqual([res.status, res.summary], ["error", `终端 ${addr}：没有发出：Agent 已退出，现在是 zsh，请先启动它`]);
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
// An agent CLI that says its prompt again: what it reads, or else its last argument.
const cli = (name) => fs.writeFileSync(path.join(HOME, "bin", name), `#!/bin/sh
for a; do last=$a; done; read=$(cat); [ -z "$read" ] || last=$read; printf '%s\\n' "$last"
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
      if (k === "on_size_change" || k === "on_key_down") o.clicks[k] = a[0];
      if (k === "hover") a[0](me);
      if (/^(bg|text_color|border_color)$/.test(k)) globalThis.__sched.colours?.push(a[0]);
      for (const c of k === "child" ? [a[0]] : k === "children" ? a[0] : []) {
        o.texts.push(...(typeof c === "string" ? [c] : c?.texts ?? []));
        Object.assign(o.clicks, c?.clicks);
      }
      return me;
    } });
    class Field { v = ""; value() { return this.v; } set_value(v) { this.v = String(v); } on() {} focus() { globalThis.__sched.focus = this; } release() { this.released = true; } }
    export class View {}
    export const v_virtual_list = (name, n, _h, _key, rows) => { const e = el(); e.name = name; rows({ start: 0, end: n }).forEach((r) => e.child(r)); return e; };
    export const div = el, svg = el, v_flex = el, h_flex = el, Input = { new: el }, Textarea = Input, Scrollbar = { vertical: el };
    export const InputState = { new: () => new Field() }, TextareaState = InputState, VirtualListScrollHandle = InputState, ScrollHandle = InputState;`,
  herdr: `const ui = globalThis.__sched, none = () => null, list = () => [];
    export const appHome = () => ui.appHome, home = () => ${JSON.stringify(HOME)}, checking = () => false, settings = () => ({}), props = () => ui.props;
    export const window = () => ({ platform: ui.platform ?? "macos", visible: ui.visible ?? true }), theme = () => new Proxy({}, { get: (_, k) => ui.theme?.(k) ?? "#112233" });
    export const notify = (n) => { ui.notes?.push(n); }, run = (...a) => { ui.ran?.push(a); }, setShared = (k, v) => { (ui.shared ??= {})[k] = v; }, shared = (k) => ui.shared?.[k] ?? null;
    export const watchFolder = () => { let end; const p = new Promise((r) => { end = r; }); ui.folderChanged = end; p.cancel = () => end([]); return p; };
    export const focused = none, openOverlay = (o) => { ui.overlay = o; }, closeOverlay = none, panes = list, spaces = () => { ui.spacesFail?.(); return ui.spaces ?? []; }, terminals = list, keys = list;
    export const nextCommand = () => new Promise((r) => { ui.command = r; }), exec = (...a) => ui.exec(...a), hc = none, readTextFile = none;`,
};
const code = (js) => ({ url: `data:text/javascript,${encodeURIComponent(js)}`, shortCircuit: true });
const hooks = registerHooks({ resolve: (spec, ctx, next) => spec.startsWith("gpui-") ? code(stubs.kit) : spec === "herdr" ? code(stubs.herdr) : next(spec, ctx) });
after(() => hooks.deregister());
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
async function mount(t, props, more) {
  const { default: Scheduler } = await import("../overlay/mods/scheduler/main.js");
  const view = new Scheduler(), timers = [];
  const cx = { notify() {}, sleep, focus_handle: () => ({}), spawn: (fn) => { const p = fn(cx); more?.begun?.(p); }, timer: { after() {}, every: (ms, fn) => { timers.push(() => fn(cx)); return { cancel: () => { timers.length = 0; } }; } }, ...more };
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

const CLI = path.join(path.dirname(DAEMON), "sched-cli.mjs");
const ran = (b, name = "ran") => b.text(name).split("\n").filter(Boolean).length;

test("SR28: nothing an agent sends lets a task do more than the user agreed to, on any route", { skip: NO_SH }, async (t) => {
  const b = box(t);
  await b.open();
  const agent = (ep, body) => b.req(ep, { ...body, by: "cli" });
  const loose = (j) => j && (j.yolo || ["shell", "pi"].includes(j.agent) || Boolean(j.precheck)) && (j.enabled || !j.needsOk);
  const asks = { name: "t", agent: "claude", cwd: b.dir, prompt: "look", schedule: never };
  const mine = (await b.save("look", { agent: "claude", yolo: true, id: "mine" })).id, careful = (await b.save("look", { agent: "claude", yolo: false, id: "careful" })).id;
  const fields = [...Object.keys(await b.job(mine)), "running", "nextRuns", "scheduleError", "__proto__", "constructor", "Yolo"];
  assert.ok(["yolo", "needsOk", "enabled", "lastStatus", "liveTerminal", "sessionId"].every((f) => fields.includes(f)));
  let taken = 0;
  for (const field of fields) for (const value of [0, 1, null, "", "false", "true", true, false, [], ["x"], {}, { yolo: true }]) {
    const what = `${field}: ${JSON.stringify(value)}`, sends = (more) => Object.fromEntries([...Object.entries({ ...asks, ...more }), [field, value]]);
    for (const base of [{ id: "new" }, { id: careful }, { id: careful, prompt: "other" }, { id: mine, prompt: "other" }]) {
      const before = await b.job(base.id), { job, error } = await agent("/jobs/save", sends(base));
      if (error) { assert.deepEqual(await b.job(base.id), before, `${what} is refused and changes nothing`); continue; }
      taken++;
      await agent("/jobs/toggle", { id: job.id, enabled: true, [field]: value });
      const now = await b.job(job.id);
      if (job.id !== base.id) assert.deepEqual(await b.job(base.id), before, what);
      assert.ok(!loose(now), `${what} for ${JSON.stringify(base)}: ${JSON.stringify(now)}`);
      if (now.needsOk) assert.match((await agent("/jobs/run", { id: job.id })).error, /用户/, what);
      if (!before) await b.req("/jobs/delete", { id: job.id });
      else await b.save("look", { id: base.id, agent: "claude", yolo: base.id === mine, enabled: true, precheck: "", needsOk: false, sessionMode: "single-session" });
    }
  }
  assert.ok(taken > 5 && taken < 200, `${taken} were taken`);
  assert.match((await agent("/jobs/restore", { job: { ...asks, id: "back", yolo: true, enabled: true } })).error, /用户/);
  assert.equal(await b.job("back"), undefined);

  // What the user sent to wait behind a run is not run any more when an agent has changed it meanwhile.
  const { id } = await b.save("touch began; while [ -e began ]; do sleep 0.05; done", { overlapPolicy: "queue" });
  await b.req("/jobs/run", { id });
  await until("it runs", () => b.text("began") === "" && fs.existsSync(b.file("began")));
  assert.equal((await b.req("/jobs/run", { id, wait: true })).status, "queued");
  assert.equal((await agent("/jobs/save", { id, name: "t", agent: "shell", cwd: b.dir, prompt: "echo x >> agents", schedule: never })).job.needsOk, true);
  fs.rmSync(b.file("began"));
  await b.idle(id);
  await sleep(300);
  assert.equal(ran(b, "agents"), 0);

  // The command line tool always says who it is.
  const seen = [], app = fs.mkdtempSync(path.join(os.tmpdir(), "sched-by-"));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const { createServer } = await import("node:http");
  const daemon = createServer((req, res) => { let body = ""; req.on("data", (d) => { body += d; }).on("end", () => { if (req.method === "POST") seen.push([req.url, JSON.parse(body).by]); res.end('{"ok":true,"job":{}}'); }); });
  await new Promise((r) => daemon.listen(0, "127.0.0.1", r));
  t.after(() => daemon.close());
  fs.mkdirSync(path.join(app, "data/scheduler"), { recursive: true });
  fs.writeFileSync(path.join(app, "data/scheduler/daemon.json"), JSON.stringify({ v: 1, pid: process.pid, port: daemon.address().port, host: "127.0.0.1", token: "x" }));
  fs.writeFileSync(path.join(app, "task.json"), JSON.stringify({ prompt: "p", schedule: never }));
  const calls = [["save", path.join(app, "task.json")], ["run", "a"], ["run", "a", "--wait"], ["runs", "a"], ["toggle", "a"], ["reset-session", "a"], ["remove", "a"], ["watch", '{"by":"panel"}'], ["unwatch", "a"]];
  for (const args of calls) await new Promise((r) => execFile(process.execPath, [CLI, ...args], { env: { ...process.env, HERDR_APP_HOME: app } }, r));
  assert.deepEqual(seen.map(([, by]) => by), calls.map(() => "cli"), JSON.stringify(seen));
});

test("SR29: a task with wrong times on disk is listed with what is wrong, holds no other up, and can be mended and deleted", { skip: NO_SH }, async (t) => {
  clock(t, "2027-03-01T08:59:00");
  const b = box(t), all = [0, 1, 2, 3, 4, 5, 6];
  const wrong = [
    { mode: "times", times: ["10:00"], daysOfWeek: ["1", "2"] }, { mode: "times", times: ["10:00"], daysOfWeek: [7] }, { mode: "times", times: "10:00", daysOfWeek: all }, { mode: "times", times: [{ toString: 1 }], daysOfWeek: all },
    { mode: "windows", windows: [{ start: "09:00", end: "09:30" }], everyMinutes: 30, extraTimes: "18:00", daysOfWeek: all }, { mode: "windows", windows: [null], everyMinutes: {}, daysOfWeek: all },
    { mode: "interval", everyMinutes: { toString: 1 }, daysOfWeek: all }, { mode: "once", at: 5 }, { mode: "cron", expr: {} }, { mode: "nightly" }, "10:00", ["10:00"], 7,
  ];
  const job = (id, schedule) => ({ id, name: id, agent: "shell", cwd: b.dir, prompt: `echo x >> ${id}`, schedule });
  fs.writeFileSync(b.file("jobs.json"), JSON.stringify({ v: 1, jobs: [...wrong.map((s, i) => job(`bad${i}`, s)), job("good", daily("09:00"))] }));
  await b.open();
  await b.tickAt("2027-03-01T09:00:05");
  assert.equal(ran(b, "good"), 1);
  assert.equal(ran(b, "bad4"), 1, "what it did before, it still does");
  const list = (await b.req("/jobs")).jobs;
  assert.equal(list.length, wrong.length + 1);
  for (const j of list) assert.equal(Boolean(j.scheduleError), j.id !== "good", j.id);

  const { view, cx, texts, saved } = await panel(t, b);
  await until("the list is there", () => view.jobs.length);
  for (const [i, schedule] of wrong.entries()) {
    const bad = view.jobs.find((j) => j.id === `bad${i}`);
    view.selectedId = bad.id;
    assert.ok(texts().some((x) => /^时间写得不对：.*点「编辑」改好/.test(x)), JSON.stringify(schedule));
    view.openEditJob(bad, cx);
    texts();
    for (const [field, value] of [["edTimes", "10:00"], ["edExtra", "10:00"]]) view[field].set_value(view[field].value() || value);
    view.edOnce.set_value("2099-01-01 09:00");
    assert.equal((await saved()).title, "已保存定时任务", JSON.stringify([schedule, ui.notes.at(-1)]));
    assert.equal((await b.job(bad.id)).scheduleError, undefined);
  }
  const times = async (id) => (await b.job(id)).schedule;
  assert.deepEqual([(await times("bad0")).daysOfWeek, (await times("bad1")).daysOfWeek, (await times("bad2")).times, (await times("bad4")).extraTimes], [[1, 2], [0], ["10:00"], ["18:00"]], "what was meant is in the form");
  assert.equal((await b.req("/jobs/delete", { id: "bad5" })).ok, true);
  for (const schedule of wrong) assert.match((await b.req("/jobs/save", { ...job("x", schedule) })).error, /[\u4e00-\u9fff]/, JSON.stringify(schedule));
});

test("SR30: a Claude task goes on after a first run that failed, was stopped or was cut off, and then keeps its conversation", { skip: NO_SH }, async (t) => {
  // Like the real one it takes a new id once, also when nothing came of it, and resumes only one it had.
  const ids = path.join(HOME, "claude-ids"), how = path.join(HOME, "claude-how");
  fs.mkdirSync(ids);
  fs.writeFileSync(path.join(HOME, "bin/claude"), `#!/bin/sh
cat > /dev/null; while [ $# -gt 0 ]; do case $1 in --session-id) new=$2 ;; --resume) old=$2 ;; esac; shift; done
[ -z "$new" ] || [ ! -e "${ids}/$new" ] || { echo "Error: Session ID $new is already in use." >&2; exit 1; }
[ -z "$old" ] || [ -e "${ids}/$old" ] || { echo "No conversation found with session ID: $old" >&2; exit 1; }
touch "${ids}/$new$old"; case $(cat "${how}") in fail) echo "API Error" >&2; exit 1 ;; hang) sleep 30 ;; esac
echo "{\\"type\\":\\"result\\",\\"result\\":\\"done\\",\\"session_id\\":\\"$new$old\\"}"
`, { mode: 0o755 });
  t.after(() => fs.rmSync(path.join(HOME, "bin/claude")));
  const b = box(t);
  const run = async (id, as = "well") => { fs.writeFileSync(how, as); return (await b.req("/jobs/run", { id, wait: true })).record; };
  const goesOn = async (id, what) => {
    const first = await run(id), second = await run(id);
    assert.deepEqual([first.status, second.status, second.sessionId], ["ok", "ok", first.sessionId], `${what}: ${first.summary} ${second.summary}`);
    assert.equal((await b.job(id)).turnsInSession, 2);
  };
  // Left on disk by a version that kept the used id.
  const used = "11111111-1111-4111-8111-111111111111";
  fs.writeFileSync(path.join(ids, used), "");
  fs.writeFileSync(b.file("jobs.json"), JSON.stringify({ v: 1, jobs: [{ id: "stuck", name: "stuck", agent: "claude", prompt: "x", cwd: b.dir, schedule: never, yolo: false, sessionId: used, sessionInitialized: false }] }));
  await b.open();
  await goesOn("stuck", "from disk");

  const { id: fails } = await b.save("x", { agent: "claude" });
  assert.equal((await run(fails, "fail")).status, "error");
  assert.equal((await run(fails, "fail")).summary, "API Error", "each time with what is really wrong");
  await goesOn(fails, "failed");

  const { id: stopped } = await b.save("x", { agent: "claude" });
  fs.writeFileSync(how, "hang");
  await b.req("/jobs/run", { id: stopped });
  const count = fs.readdirSync(ids).length;
  await until("it has taken an id", () => fs.readdirSync(ids).length > count);
  await b.req("/jobs/stop", { id: stopped });
  await b.idle(stopped);
  await goesOn(stopped, "stopped");

  // One the user picked in the list is there, also when the task had made it itself and had not got to its end.
  const { id: picks } = await b.save("x", { agent: "claude" });
  await run(picks, "fail");
  const { sessionId } = await b.job(picks);
  await b.save("x", { id: picks, agent: "claude", sessionBindMode: "existing", sessionId });
  assert.deepEqual([(await run(picks)).sessionId, (await b.job(picks)).sessionId], [sessionId, sessionId]);
});

test("SR31: a slow core holds nobody up, and a daemon that is only slow is left to its work", { skip: NO_SH }, async (t) => {
  const hc = path.join(HOME, "bin/hc"), real = fs.readFileSync(hc, "utf8"), hb = path.join(HOME, "bin/hb");
  t.after(() => { fs.writeFileSync(hc, real, { mode: 0o755 }); fs.rmSync(hb, { force: true }); });
  const b = box(t), first = await b.boot();
  const { id: long } = await b.save("touch began; while [ -e began ]; do sleep 0.1; done; echo x >> ran");
  const { id: live } = await b.save("p", { agent: "claude", sessionMode: "live-terminal", liveTerminal: "slow" });
  const { id: bound } = await b.save("p", { agent: "codex", sessionBindMode: "existing", sessionId: "thr_12345678" });
  await b.req("/jobs/run", { id: long });
  await until("it runs", () => fs.existsSync(b.file("began")));
  for (const f of [hc, hb]) fs.writeFileSync(f, "#!/bin/sh\nsleep 3; exit 1\n", { mode: 0o755 });
  let slowest = 0;
  const looks = async (ms) => { for (const end = performance.now() + ms; performance.now() < end; await sleep(50)) { const at = performance.now(); await b.req("/health"); slowest = Math.max(slowest, performance.now() - at); } };
  await b.req("/jobs/run", { id: live });
  const at = performance.now();
  await b.req("/jobs/reset-session", { id: bound });
  slowest = performance.now() - at;
  await looks(4000);
  assert.ok(slowest < 1500, `${Math.round(slowest)} ms without an answer`);

  // It stands still for a while, as in a long wait for the system, and another one is started meanwhile.
  first.kill("SIGSTOP");
  setTimeout(() => first.kill("SIGCONT"), 4000);
  const second = spawn(process.execPath, [DAEMON, b.stateFile, b.dir], { stdio: "ignore" });
  t.after(() => second.kill("SIGKILL"));
  await until("the second one ends", () => second.exitCode !== null, 20000);
  assert.deepEqual([first.exitCode, first.signalCode, (await b.job(long)).running], [null, null, true]);
  await b.req("/jobs/stop", { id: live });
  fs.rmSync(b.file("began"));
  await b.idle(long);
  assert.deepEqual([ran(b), (await b.runs(long))[0].status], [1, "ok"]);
});

test("SR32: a task that gets another agent or conversation while it runs does not take on that of the run", { skip: NO_SH }, async (t) => {
  for (const [bin, id] of [["claude", "of-claude-1"], ["codex", "of-codex-1"]]) fs.writeFileSync(path.join(HOME, "bin", bin), `#!/bin/sh
cat > /dev/null; echo "$*" >> args; touch began; while [ -e hold ]; do sleep 0.05; done; rm -f began; echo '{"type":"result","session_id":"${id}","result":"done"}'
`, { mode: 0o755 });
  t.after(() => { for (const bin of ["claude", "codex"]) fs.rmSync(path.join(HOME, "bin", bin)); });
  const b = box(t);
  await b.open();
  const { view, cx, saved } = await panel(t, b);
  const during = async (id, change) => {
    fs.writeFileSync(b.file("hold"), "");
    await b.req("/jobs/run", { id });
    await until("it runs", () => fs.existsSync(b.file("began")));
    await change();
    fs.rmSync(b.file("hold"));
    await b.idle(id);
    const j = await b.job(id);
    return [j.agent, j.sessionId, j.sessionInitialized, j.turnsInSession];
  };
  const task = async () => (await b.save("x", { agent: "claude", yolo: false })).id;
  const edit = (id, more) => b.save("x", { id, agent: "claude", ...more });

  let id = await task();
  assert.deepEqual(await during(id, () => edit(id, { agent: "codex" })), ["codex", null, false, 0], "another agent");
  assert.equal((await b.runs(id))[0].sessionId, "of-claude-1", "the history has the one of the run");
  await b.req("/jobs/run", { id, wait: true });
  assert.doesNotMatch(b.text("args").trim().split("\n").at(-1), /resume|of-claude/);
  id = await task();
  assert.deepEqual(await during(id, () => b.req("/jobs/reset-session", { id })), ["claude", null, false, 0], "reset");
  id = await task();
  assert.deepEqual(await during(id, () => edit(id, { sessionBindMode: "existing", sessionId: "chosen-1" })), ["claude", "chosen-1", true, 0], "bound to another");

  // Anything else changed in a form that was opened before the first run leaves the conversation of that run in place.
  id = await task();
  view.openEditJob(await b.job(id), cx);
  assert.deepEqual(await during(id, async () => { view.edName.set_value("renamed"); assert.equal((await saved()).title, "已保存定时任务"); }), ["claude", "of-claude-1", true, 1]);
  assert.equal((await b.job(id)).name, "renamed");
  view.openEditJob(await b.job(id), cx);
  view.draft.agent = "codex"; view.draft.sessionId = null; view.draft.sessionBindMode = "new";
  await saved();
  assert.deepEqual([(await b.job(id)).agent, (await b.job(id)).sessionId], ["codex", null]);
});

test("SR33: a clock that was ahead and is set right leaves no task waiting for that time, and runs none twice", { skip: NO_SH }, async (t) => {
  clock(t, "2027-03-01T08:50:00");
  const b = box(t);
  await b.open();
  await b.save("echo x >> ran", { schedule: daily("09:00") });
  await b.save("echo x >> other", { id: "other", schedule: daily("09:00") });
  await b.tickAt("2028-06-01T09:00:10");
  await b.save("echo x >> other", { id: "other", schedule: daily("09:00") }); // saved by the wrong clock
  assert.deepEqual([ran(b), ran(b, "other")], [1, 1]);
  await b.tickAt("2027-03-01T08:51:00");
  assert.equal(ran(b), 1, "nothing old is caught up");
  await b.tickAt("2027-03-01T09:00:10");
  assert.deepEqual([ran(b), ran(b, "other")], [2, 2]);
  // Two minutes fast: the same nine o'clock comes twice.
  await b.tickAt("2027-03-02T09:00:10");
  await b.tickAt("2027-03-02T08:58:10");
  await b.tickAt("2027-03-02T09:00:10");
  assert.equal(ran(b), 3);
});

test("SR34: a one-time task never disappears: it runs after the run by hand that was in its way, or is said to be missed, once", { skip: NO_SH }, async (t) => {
  clock(t, "2027-03-01T08:59:58");
  const b = box(t);
  await b.open();
  const hold = "echo x >> $0; while [ -e hold ]; do sleep 0.05; done; exit $(cat code 2>/dev/null || echo 0)";
  const task = async (name, at, prompt = hold.replaceAll("$0", name)) => (await b.save(prompt, { id: name, name, schedule: once(at) })).id;
  const byHand = async (id) => { fs.writeFileSync(b.file("hold"), ""); await b.req("/jobs/run", { id }); await until("it runs", () => ran(b, id)); };
  const at = (iso) => { t.mock.timers.setTime(new Date(iso).getTime()); b.daemon.tick(); };
  const ends = async (id) => { fs.rmSync(b.file("hold")); await b.idle(id); };

  // Tried out just before its time, and still at it long after the grace time.
  await task("a", "2027-03-01 09:00");
  await byHand("a");
  at("2027-03-01T09:00:10"); at("2027-03-01T10:30:00");
  assert.deepEqual([ran(b, "a"), (await b.runs("a")).length], [1, 0]);
  await ends("a");
  assert.equal((await b.job("a")).enabled, true);
  await b.tickAt("2027-03-01T10:30:10");
  assert.deepEqual([ran(b, "a"), (await b.job("a")).enabled], [2, false], "its own run comes after");

  // Run by hand when it was already due: that was the run, unless it went wrong.
  for (const [name, code, runs] of [["b", 0, 1], ["c", 1, 2]]) {
    t.mock.timers.setTime(new Date("2027-03-01T10:59:00").getTime());
    await task(name, "2027-03-01 11:00");
    fs.writeFileSync(b.file("code"), String(code));
    t.mock.timers.setTime(new Date("2027-03-01T11:00:01").getTime());
    await byHand(name);
    at("2027-03-01T11:00:05");
    await ends(name);
    fs.rmSync(b.file("code"));
    await b.tickAt("2027-03-01T11:00:15");
    assert.equal(ran(b, name), runs, name);
  }

  // The daemon was off, or the task was paused, until long after its time.
  t.mock.timers.setTime(new Date("2027-03-01T11:30:00").getTime());
  for (const id of ["off", "paused"]) await task(id, "2027-03-01T12:00", `echo x >> ${id}`);
  await b.req("/jobs/toggle", { id: "paused", enabled: false });
  await b.daemon.close();
  t.mock.timers.setTime(new Date("2027-03-01T13:00:00").getTime());
  const told = () => notices().filter((n) => /已错过：(off|paused) /.test(n)).length;
  await b.open();
  for (const s of ["10", "20", "30"]) await b.tickAt(`2027-03-01T13:00:${s}`);
  await b.req("/jobs/toggle", { id: "paused", enabled: true });
  for (const s of ["40", "50"]) await b.tickAt(`2027-03-01T13:01:${s}`);
  for (const id of ["off", "paused"]) {
    const runs = await b.runs(id);
    assert.deepEqual([ran(b, id), runs.map((r) => r.status)], [0, ["missed"]], id);
    assert.match(runs[0].summary, /2027-03-01 12:00 已经过了，没有执行.*立即运行/);
    assert.equal((await b.job(id)).lastStatus, "missed");
  }
  await until("both are told", () => told() === 2);
  // By hand or at a new time it runs after all.
  assert.equal((await b.req("/jobs/run", { id: "off", wait: true })).status, "ok");
  await task("paused", "2027-03-01T14:00", "echo x >> paused");
  await b.tickAt("2027-03-01T14:00:10");
  assert.deepEqual([ran(b, "off"), ran(b, "paused"), told()], [1, 1, 2]);
});

test("SR35: a prompt goes to the agent it is for, and a core that does not answer for a moment gets no second agent", { skip: NO_SH }, async (t) => {
  const b = box(t);
  await b.open();
  const count = () => fs.readdirSync(HC).filter((f) => /^n\d+$/.test(f)).length;
  const run = async (addr, term, more) => {
    if (term) terminal(addr, term);
    const { id } = await live(b, `for ${addr}`, { liveTerminal: addr, ...more });
    const res = await b.req("/jobs/run", { id, wait: true });
    return { status: res.status, summary: res.record.summary, addr: res.job.liveTerminal };
  };
  // Another agent sits there by now: a new terminal for ours.
  for (const [addr, app, more] of [["g1", "codex"], ["g2", "opencode"], ["g3", "claude-code", { agent: "antigravity" }]]) {
    const before = count(), res = await run(addr, { ...AGENT, argv: ["zsh"], status: { app, state: "idle" } }, more);
    assert.equal(typed(addr), "", `${app} gets nothing`);
    assert.deepEqual([res.status, count()], ["ok", before + 1], res.summary);
    assert.equal(typed(res.addr), `for ${addr}\n`);
  }
  for (const [addr, app, more] of [["g4", "Claude-Code"], ["g5", "agy", { agent: "antigravity" }], ["g6", "antigravity-cli", { agent: "antigravity" }], ["g7", ""]]) {
    const before = count(), res = await run(addr, { ...AGENT, argv: ["zsh"], status: { app, state: "idle" } }, more);
    assert.deepEqual([res.status, res.addr, typed(addr), count()], ["ok", addr, `for ${addr}\n`, before], `${app}: ${res.summary}`);
  }

  // The core restarts: two looks get no answer, or none does.
  const before = count();
  fs.writeFileSync(path.join(HC, "g8.away"), "2");
  let res = await run("g8", AGENT);
  assert.deepEqual([res.status, res.addr, typed("g8")], ["ok", "g8", "for g8\n"], res.summary);
  fs.writeFileSync(path.join(HC, "g9.away"), "99");
  res = await run("g9", AGENT, { schedule: daily("09:00") });
  assert.deepEqual([res.status, res.summary, res.addr, typed("g9")], ["error", "没有发送。连不上终端 g9：no core", "g9", ""]);
  assert.equal(count(), before, "no second agent");
  // Gone for certain: a new one.
  res = await run("gone", null);
  assert.deepEqual([res.status, count(), typed(res.addr)], ["ok", before + 1, "for gone\n"], res.summary);

  // Whatever a text is refused for, the person reads it.
  t.after(() => fs.rmSync(path.join(HC, "refuses"), { force: true }));
  fs.writeFileSync(path.join(HC, "refuses"), '{"error":{"kind":"some_new_reason","message":"python is in front"}}');
  res = await run("g10", AGENT);
  assert.equal(res.status, "error");
  assert.equal(res.summary, "终端 g10：发送出错：python is in front");
  fs.writeFileSync(path.join(HC, "refuses"), '{"error":{"kind":"held_up","message":"the user is typing"}}');
  res = await run("g11", AGENT);
  assert.equal(res.summary, "终端 g11：没有发出：等了 15 秒，你可能正在那里打字");
});

test("SR36: while nothing can be saved no task runs, the daemon stays and the panel says why; then all goes on", { skip: NO_SH || (process.getuid() === 0 && "root may write anywhere") }, async (t) => {
  clock(t, "2027-03-01T08:59:00");
  const b = box(t), out = fs.mkdtempSync(path.join(os.tmpdir(), "sched-out-"));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  await b.open();
  await b.save(`echo x >> '${out}/ran'`, { schedule: daily("09:00") });
  await b.save(`echo x >> '${out}/ran'`, { schedule: once("2027-03-01 09:00") });
  const { view, cx, texts } = await panel(t, b);
  fs.chmodSync(b.dir, 0o500);
  try {
    for (const s of ["10", "20"]) {
      t.mock.timers.setTime(new Date(`2027-03-01T09:00:${s}`).getTime());
      assert.doesNotThrow(() => b.daemon.tick());
    }
    await sleep(300);
    assert.deepEqual(fs.readdirSync(out), []);
    assert.match((await b.req("/jobs")).saveError, /存不了盘（EACCES）/);
    view.refresh(cx, { silent: true });
    await until("the panel says it", () => texts().some((x) => x.includes("存不了盘") && x.includes("磁盘空间")));
  } finally { fs.chmodSync(b.dir, 0o700); }
  await b.tickAt("2027-03-01T09:01:00");
  assert.equal(fs.readFileSync(path.join(out, "ran"), "utf8"), "x\nx\n");
  assert.equal((await b.req("/jobs")).saveError, undefined);
  view.refresh(cx, { silent: true });
  await until("and that it is over", () => !texts().some((x) => x.includes("存不了盘")));
});

test("SR37: on Windows a CLI that npm installed is started without cmd.exe, with its arguments as they are", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-npm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); return path.join(dir, file); };
  const says = "process.stdout.write(JSON.stringify(process.argv.slice(2)));";
  // As npm 11 writes it, for a script and for a program of its own, and as pnpm does.
  const npm = (target, prog) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n${prog ? `\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  ` : ""}"%dp0%\\${target}" ${prog ? "" : "  "}%*\r\n`;
  put("npm/codex.cmd", npm("node_modules\\@openai\\codex\\bin\\codex.js", true));
  const codex = put("npm/node_modules/@openai/codex/bin/codex.js", says);
  put("npm/claude.cmd", npm("node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe", false));
  put("pnpm/pi.CMD".toLowerCase(), `@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\global\\5\\node_modules\\pi\\cli.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\global\\5\\node_modules\\pi\\cli.js" %*\r\n)\r\n`);
  const pi = put("pnpm/global/5/node_modules/pi/cli.js", says);
  const agy = put("local/agy.exe", ""), odd = put("odd/opencode.cmd", "@volta run opencode %*\r\n");
  const PATH = ["npm", "pnpm", "local", "odd", "gone"].map((d) => path.join(dir, d)).join(path.delimiter);
  const start = (bin, args = [], more) => directCommand(bin, args, { platform: "win32", PATH, ...more });

  const nasty = ["exec", "a & calc", "%PATH%", 'say "hi"', "^|<>", "C:\\dir\\", "汉字", ""];
  for (const [bin, script] of [["codex", codex], ["pi", pi]]) {
    const [cmd, args] = start(bin, nasty);
    assert.deepEqual([cmd, args[0]], [process.execPath, script]);
    assert.deepEqual(JSON.parse(spawnSync(cmd, args, { encoding: "utf8" }).stdout), nasty);
  }
  assert.deepEqual(start("claude", ["-p"]), [path.join(dir, "npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe"), ["-p"]]);
  assert.deepEqual(start("agy", ["-p=x"]), [agy, ["-p=x"]]);
  assert.throws(() => start("opencode"), (e) => e.message.includes(odd) && /重新安装 opencode/.test(e.message));
  assert.deepEqual([start("missing"), start("powershell.exe"), start("codex", [], { platform: "darwin" })], [["missing", []], ["powershell.exe", []], ["codex", []]]);
});

test("SR38: the login item is switched off and on while a task runs, and the task goes on", { skip: MAC }, async (t) => {
  const b = box(t), launchctl = path.join(HOME, "bin/launchctl"), asked = path.join(HOME, "asked"), plist = path.join(HOME, "Library/LaunchAgents/dev.herdr.workbench.scheduler.plist");
  // Never the real launchd. It has the daemon while there is a file "loaded", and ends that when it is told to let go of it.
  fs.writeFileSync(launchctl, `#!/bin/sh
echo "$1" >> '${asked}'
case $1 in print) [ -e '${b.dir}/loaded' ] || exit 113; echo "arguments = { ${DAEMON} }" ;; bootstrap) touch '${b.dir}/loaded' ;; bootout) rm -f '${b.dir}/loaded' ;; esac
`, { mode: 0o755 });
  assert.equal(spawnSync("sh", ["-c", "command -v launchctl"], { encoding: "utf8" }).stdout.trim(), launchctl);
  t.after(() => { for (const f of [launchctl, asked, plist]) fs.rmSync(f, { force: true }); });
  await b.open();
  const set = async (enabled) => (await b.req("/launchagent", { enabled })).launchAgent;
  const orders = async () => { await sleep(300); const all = fs.readFileSync(asked, "utf8").split("\n").filter((x) => x && x !== "print"); fs.writeFileSync(asked, ""); return all; };
  assert.deepEqual(await set(true), { supported: true, installed: true, loaded: true, plist });
  assert.deepEqual(await orders(), ["bootout", "bootstrap"]);
  const { id } = await b.save("touch began; while [ -e began ]; do sleep 0.05; done; echo x >> ran");
  await b.req("/jobs/run", { id });
  await until("it runs", () => fs.existsSync(b.file("began")));
  assert.deepEqual([(await set(false)).installed, fs.existsSync(plist)], [false, false]);
  assert.deepEqual(await orders(), [], "launchd is not told to end what runs");
  assert.equal((await set(true)).loaded, true);
  assert.deepEqual([await orders(), fs.existsSync(plist)], [[], true]);
  fs.rmSync(b.file("began"));
  await b.idle(id);
  assert.deepEqual([ran(b), (await b.runs(id))[0].status], [1, "ok"]);

  // It can't be switched off: that is said, not hidden.
  if (process.getuid() === 0) return;
  fs.chmodSync(path.dirname(plist), 0o500);
  try { assert.throws(() => setLaunchAgentEnabled(false, { stateFile: b.stateFile, dataRoot: b.dir, daemonScript: DAEMON }), /EACCES/); } finally { fs.chmodSync(path.dirname(plist), 0o700); }
});

test("SR39: a prompt longer than a command line reaches the agent whole, or the person reads that it is too long", { skip: NO_SH }, async (t) => {
  const b = box(t);
  await b.open();
  const prompt = `${"读这一段 & %PATH% \"quoted\" $HOME\n".repeat(3000)}END`, left = () => fs.readdirSync(b.dir).filter((f) => f.startsWith("send-"));
  assert.ok(prompt.length > 32767);
  terminal("long", AGENT);
  const { id } = await live(b, prompt, { liveTerminal: "long" });
  const res = await b.req("/jobs/run", { id, wait: true });
  assert.equal(res.status, "ok", res.record.summary);
  assert.deepEqual([typed("long") === `${prompt}\n`, left()], [true, []]);

  for (const name of ["claude", "codex", "opencode", "agy", "pi"]) fs.writeFileSync(path.join(HOME, "bin", name), `#!/bin/sh\ncat > '${b.dir}/${name}.in'; printf '%s' "$*" > '${b.dir}/${name}.args'\n`, { mode: 0o755 });
  for (const agent of ["claude", "codex", "opencode"]) {
    const job = await b.save(prompt, { agent }), { status, record } = await b.req("/jobs/run", { id: job.id, wait: true });
    assert.deepEqual([status, b.text(`${agent}.in`) === prompt, b.text(`${agent}.args`).length < 1000], ["ok", true, true], record.summary);
  }
  // These two read a prompt from their command line only.
  for (const [agent, bin] of [["antigravity", "agy"], ["pi", "pi"]]) {
    const job = await b.save("x".repeat(1200000), { agent }), { status, record } = await b.req("/jobs/run", { id: job.id, wait: true });
    assert.deepEqual([status, record.summary], ["error", `内容太长，${bin} 的命令行放不下。请缩短它，或把长的部分放进文件，让它去读`]);
    assert.ok(!fs.existsSync(b.file(`${bin}.in`)));
  }
});

/** Random choices from a seed. */
function chance(seed) {
  const rnd = mulberry32(seed), int = (n) => Math.floor(rnd() * n), pick = (list) => list[int(list.length)];
  return { rnd, int, pick, some: (list, p = 0.4) => list.filter(() => rnd() < p), text: (parts, n) => Array.from({ length: int(n + 1) }, () => pick(parts)).join("") };
}

test("SR40: whatever happens to the computer and to its tasks, each time that comes runs once or is said to be missed, a bad end is told, and nothing else runs", { skip: NO_SH }, async (t) => {
  t.after(hurry(globalThis, 4));
  const SEEDS = [9, 23, 45, 58], MIN = 60000;
  const at = (min) => { const d = new Date(min * MIN), two = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };
  const minuteOf = (min) => { const d = new Date(min * MIN); return d.getHours() * 60 + d.getMinutes(); };
  const seen = { late: 0, again: 0, missed: 0, crash: 0, told: 0, quiet: 0, off: 0, ahead: 0, tried: 0, held: 0 };
  clock(t, "2027-06-01T08:00:00");
  for (const [round, SEED] of SEEDS.entries()) {
    const { rnd, int, pick } = chance(SEED), b = box(t), log = [], tasks = [];
    let now = new Date(2027, 5, 1 + int(5), 8, int(60), 5).getTime();
    const slot = () => Math.floor(now / MIN), set = (ms) => { now = ms; t.mock.timers.setTime(ms); };
    set(now);
    // The notices stay in their folder, where they can be counted.
    const open = async () => { b.daemon = await createSchedulerDaemon({ stateFile: b.stateFile, dataRoot: b.dir, disableTick: true, noticeMs: 1e9 }); };
    const idle = () => until("the runs end", async () => (await b.req("/jobs")).jobs.every((j) => !j.running));
    const lines = (name) => b.text(name).split("\n").filter(Boolean).length;
    await open();

    // What the person may expect, in their words: a time counts from the last change of the task on, and for `grace` minutes.
    const newTime = () => rnd() < 0.5 ? { once: slot() + 1 + int(40) } : { minutes: [0, 1, 2].slice(int(3)).map(() => (minuteOf(slot()) + 1 + int(50)) % 1440) };
    const plan = (when) => when.once ? once(at(when.once)) : daily(...when.minutes.map((m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`));
    const names = (task, m) => task.when.once ? m === task.when.once : task.when.minutes.includes(minuteOf(m));
    const bad = (task) => b.text(`code-${task.id}`) !== "0";
    const ended = (task, status, byHand) => {
      const worst = ["error", "missed", "interrupted"], isBad = worst.includes(status), wait = worst.includes(task.status) ? 6 * 60 : 30;
      if (isBad && (byHand || task.when.once || !(task.told && task.told <= now && now - task.told < wait * MIN))) { task.notices++; if (!byHand) task.told = now; seen.told++; } else if (isBad) seen.quiet++;
      task.status = status;
    };
    const ran = (task, byHand, started = slot()) => {
      task.runs++;
      ended(task, bad(task) ? "error" : "ok", byHand);
      if (task.when.once && started >= task.when.once && !bad(task)) { task.on = false; task.done = true; }
    };
    let busy = null;
    const tick = () => {
      for (const task of tasks) {
        // Set right again, the clock is behind what was noted: the times from now on count.
        if (task.last > slot() + 5) task.last = slot() - 1;
        task.since = Math.min(task.since, now);
        if (!task.on) continue;
        let due = "";
        if (task === busy && task.when.once && task.when.once <= slot() && task.when.once > task.last) { task.held = true; continue; } // it has one time only, so it waits
        if (task.held) { due = "run"; task.held = false; seen.held++; }
        for (let m = slot(); m > task.last && m >= slot() - task.grace && !due; m--) if (names(task, m) && (m === slot() || m >= Math.floor(task.since / MIN))) { due = "run"; if (m < slot()) seen.late++; }
        if (!due && task.when.once && task.when.once <= slot() && task.when.once > task.last) due = "missed";
        if (!due) continue;
        task.last = slot();
        if (task === busy) continue; // one at a time
        if (due === "run") ran(task, false); else { task.missed++; ended(task, "missed", false); seen.missed++; }
      }
      b.daemon.tick();
    };
    const check = async (what) => {
      await idle();
      const { jobs } = await b.req("/jobs"), told = fs.readdirSync(b.file("notices")).map((f) => JSON.parse(fs.readFileSync(b.file(`notices/${f}`), "utf8")).title);
      for (const task of tasks) {
        const missed = (await b.req("/jobs/runs", { id: task.id, limit: 100 })).runs.filter((r) => r.status === "missed").length;
        assert.deepEqual({ runs: lines(`ran-${task.id}`), on: jobs.find((j) => j.id === task.id)?.enabled, missed, notices: told.filter((x) => x.endsWith(`：${task.id}`)).length },
          { runs: task.runs, on: task.on, missed: task.missed, notices: task.notices }, `seed ${SEED}, round ${round}, ${task.id} ${JSON.stringify(plan(task.when))} after ${[...log, what].join("; ")} at ${at(slot())}`);
      }
      log.push(what);
    };
    const change = async (task) => {
      // A time of its own, or the one it had. Only a new one wakes a task that its own run switched off.
      const same = rnd() < 0.3;
      if (!same) task.when = newTime();
      if (!same && task.done && task.status === "ok") { task.on = true; seen.again++; }
      if (task.on) task.done = false;
      task.since = now;
      await b.save(`echo x >> ran-${task.id}; while [ -e hold-${task.id} ]; do sleep 0.05; done; exit $(cat code-${task.id})`, { id: task.id, name: task.id, schedule: plan(task.when), missedRunGraceMinutes: task.grace });
    };

    for (let i = 0; i < 3; i++) {
      const task = { id: `r${round}t${i}`, when: newTime(), grace: pick([0, 5, 15, 60]), on: true, since: now, last: 0, runs: 0, missed: 0, notices: 0, told: 0, status: null, done: false, held: false };
      fs.writeFileSync(b.file(`code-${task.id}`), pick(["0", "0", "1"]));
      await b.save(`echo x >> ran-${task.id}; while [ -e hold-${task.id} ]; do sleep 0.05; done; exit $(cat code-${task.id})`, { id: task.id, name: task.id, schedule: plan(task.when), missedRunGraceMinutes: task.grace });
      tasks.push(task);
    }
    const steps = ["wait", "wait", "wait", "sleep", "off", "crash", "ahead", "try", "busy", "busy", "pause", "change", "change", "fix"].map((x) => [rnd(), x]).sort(([x], [y]) => x - y);
    for (const [, what] of steps) {
      const task = what === "change" && tasks.find((x) => x.done) || pick(tasks);
      if (what === "busy" && rnd() < 0.7) await change(task); // or its time seldom comes while it runs
      if (what === "wait") { set(now + int(12) * MIN + int(50) * 1000); tick(); }
      if (what === "sleep") { set(now + int(pick([90, 1500])) * MIN); tick(); }
      if (what === "off") { await b.daemon.close(); set(now + int(40) * MIN); await open(); await check("daemon off and on"); tick(); seen.off++; }
      if (what === "crash") {
        // Killed right after it started what is due. What it had written by then is all the next one knows.
        set(now + int(12) * MIN); tick();
        const kept = b.text("jobs.json"), before = tasks.map((x) => ({ ...x }));
        await idle(); await b.daemon.close();
        fs.writeFileSync(b.file("jobs.json"), kept);
        await open();
        const saved = JSON.parse(kept).jobs;
        for (const x of tasks) { const now = saved.find((j) => j.id === x.id); if (x.on !== now.enabled) { x.on = now.enabled; x.done = false; } x.status = now.lastStatus; x.told = now.noticedAt; }
        seen.crash += before.some((x, i) => x.last === slot()) ? 1 : 0;
        tick();
      }
      if (what === "ahead") { const right = now; set(now + (3 + int(20)) * 1440 * MIN); await change(task); tick(); await idle(); set(right + 60000); tick(); await idle(); set(now + int(30) * MIN); tick(); seen.ahead++; }
      if (what === "try") { await b.req("/jobs/run", { id: task.id, wait: true }); ran(task, true); seen.tried++; }
      if (what === "busy") {
        const started = slot(), runs = task.runs;
        fs.writeFileSync(b.file(`hold-${task.id}`), "");
        await b.req("/jobs/run", { id: task.id });
        await until("it runs", () => lines(`ran-${task.id}`) > runs);
        busy = task; set(now + int(40) * MIN); tick(); busy = null;
        fs.rmSync(b.file(`hold-${task.id}`));
        await idle(); ran(task, true, started); tick();
      }
      if (what === "pause") { task.on = !task.on; task.done = false; task.since = now; await b.req("/jobs/toggle", { id: task.id, enabled: task.on }); }
      if (what === "change") await change(task);
      if (what === "fix") fs.writeFileSync(b.file(`code-${task.id}`), bad(task) ? "0" : "1");
      await check(what);
    }
    await b.daemon.close();
  }
  for (const [k, n] of Object.entries(seen)) assert.ok(n > 0, `${k} never came up: ${JSON.stringify(seen)}`);
});

test("SR41: no damage to the task file, at any moment, loses a task or goes unsaid, and no save leaves a file that a power cut empties", { skip: NO_SH }, async (t) => {
  const SEED = 0x5441, { int, pick, text } = chance(SEED), seen = { before: 0, loaded: 0, moved: 0 };
  clock(t, "2027-06-01T08:00:30");
  // What is only in the memory of the system when the power goes is lost, but a new name may be on the disk already.
  const real = { write: fs.writeFileSync, rename: fs.renameSync }, inMemory = new Set(), emptied = new Set();
  fs.writeFileSync = (file, data, opts) => { real.write(file, data, opts); if (opts?.flush && typeof data !== "string") inMemory.delete(file); else inMemory.add(file); };
  fs.renameSync = (from, to) => { real.rename(from, to); if (inMemory.delete(from)) emptied.add(path.basename(to)); };
  t.after(() => { fs.writeFileSync = real.write; fs.renameSync = real.rename; });
  const usable = (raw) => { try { const { jobs } = JSON.parse(raw); return Array.isArray(jobs) && jobs.every((j) => j && typeof j === "object"); } catch { return false; } };
  for (let i = 0; i < 40; i++) {
    const b = box(t), file = b.file("jobs.json"), wrong = {
      cut: (raw) => raw.slice(0, int(raw.length)), empty: () => text([" ", "\n"], 3), garbage: (raw) => { const at = int(raw.length); return `${raw.slice(0, at)}${pick(["\0\0\0", "}", "]", '"', "<<<<<<< HEAD\n", "�"])}${raw.slice(at + int(20))}`; },
      shape: () => pick(["[]", "null", "7", '{"jobs":{}}', '{"tasks":[]}', '{"jobs":[null]}', '{"jobs":["a"]}', '{"v":1}']),
    };
    await b.open();
    const names = Array.from({ length: 1 + int(4) }, (_, n) => `任务 ${n} ${text(["a", "报", '"', "\\", "\n", "é"], 6)}`.trim());
    for (const name of names) await b.save("echo x >> ran", { name, schedule: { mode: "interval", everyMinutes: 1, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] } });
    const good = b.text("jobs.json"), kind = pick(Object.keys(wrong)), bad = wrong[kind](good), what = `seed ${SEED}, case ${i}, ${kind}: ${JSON.stringify(bad.slice(-80))}`;
    if (usable(bad)) continue;
    const listed = async () => (await b.req("/jobs")).jobs?.map((j) => j.name).sort();
    if (pick([true, false])) {
      await b.daemon.close();
      real.write(file, bad);
      await b.open();
      const said = await b.req("/jobs"), saved = await b.req("/jobs/save", { name: "new", agent: "shell", prompt: "true", schedule: never });
      assert.ok(said.error?.includes(file) && !said.jobs, `${what}: it says which file, not that there are no tasks: ${JSON.stringify(said)}`);
      assert.ok(saved.error?.includes(file), `${what}: nothing is saved`);
      t.mock.timers.setTime(Date.now() + 60000); b.daemon.tick();
      assert.equal(b.text("jobs.json"), bad, `${what}: the file is left as it is`);
      if (pick([true, false])) { real.write(file, good); assert.deepEqual(await listed(), [...names].sort(), `${what}: repaired`); } else { fs.rmSync(file); assert.deepEqual(await listed(), [], `${what}: moved away`); seen.moved++; }
      seen.before++;
    } else {
      real.write(file, bad);
      await b.save("true", { name: "new" });
      const { setAside } = await b.req("/jobs");
      assert.equal(setAside && fs.readFileSync(setAside, "utf8"), bad, `${what}: its text is kept and it says where`);
      assert.deepEqual(JSON.parse(b.text("jobs.json")).jobs.map((j) => j.name).sort(), [...names, "new"].sort(), `${what}: all tasks are saved again`);
      seen.loaded++;
    }
    assert.ok(!emptied.has("jobs.json"), `${what}: after a power cut the tasks are an empty file`);
    await b.daemon.close();
  }
  for (const [k, n] of Object.entries(seen)) assert.ok(n > 3, `${k}: ${n}`);
});

test("SR42: whatever a command starts, its run ends with it, and a task that is stopped or deleted leaves nothing behind and starts nothing more", { skip: NO_SH }, async (t) => {
  t.after(hurry(globalThis, 4));
  const SEED = 0x5442, { rnd, int, pick } = chance(SEED), b = box(t), pids = [];
  await b.open();
  t.after(() => { for (const p of pids) try { process.kill(p, "SIGKILL"); } catch {} });
  const written = (name) => b.text(name).split("\n").filter(Boolean).map(Number);
  let files = 0;
  /** A program that notes its pid, starts others that may start more, and stays or goes. */
  const program = (id, depth, stays) => {
    const file = `p${files++}.sh`, kids = Array.from({ length: depth ? int(3) : 0 }, () => program(id, depth - 1, true));
    fs.writeFileSync(b.file(file), `${rnd() < 0.5 ? 'trap "" TERM\n' : ""}echo $$ >> pids-${id}\n${kids.map((k) => `sh ${k.file} &\n`).join("")}${stays ? "while [ -e jobs.json ]; do echo noise; sleep 0.1; done" : "echo 干完了"}\n`);
    return { file, size: 1 + kids.reduce((n, k) => n + k.size, 0) };
  };
  const one = async (i) => {
    const how = ["ends", "/jobs/stop", "/jobs/delete", "/jobs/stop", "check"][i % 5], id = `tree${i}`, what = `seed ${SEED}, case ${i}, ${how}`;
    const { file, size } = program(id, 2, how !== "ends"), rest = `sh ${file}; ${how === "ends" ? ":" : `echo on >> after-${id}`}`;
    await b.save(how === "check" ? `echo on >> after-${id}` : rest, { id, overlapPolicy: "queue", ...(how === "check" && { precheck: `sh ${file}; true` }) });
    const run = b.req("/jobs/run", { id, wait: true, respectPrecheck: how === "check" });
    await until(`${what}: all of it runs`, () => written(`pids-${id}`).length === size, 20000);
    const all = written(`pids-${id}`); pids.push(...all);
    if (how === "ends") {
      await until(`${what}: the run is over although ${size - 1} programs go on`, async () => !(await b.job(id)).running, 4000);
      const { status, record } = await run;
      assert.deepEqual([status, record.summary.includes("干完了") || size > 1], ["ok", true], what);
      assert.equal(all.filter(alive).length, size - 1, `${what}: what was started to stay is left alone`);
      return;
    }
    await b.req("/jobs/run", { id }); // the next one waits
    await b.req(how === "check" ? "/jobs/stop" : how, { id });
    const { status, record } = await run;
    if (how === "/jobs/delete") await until(`${what}: nothing of it is left`, () => !all.some(alive), 6000);
    else assert.deepEqual([status, record.summary, all.filter(alive)], ["interrupted", "已手动停止", []], what);
    await sleep(700);
    assert.deepEqual([b.text(`after-${id}`), written(`pids-${id}`).length], ["", size], `${what}: nothing more of it starts`);
  };
  await Promise.all(Array.from({ length: 15 }, (_, i) => one(i)));
});

test("SR44: of whatever a run wrote, the person sees what the agent said last, and both ends of the rest, with no character broken", { skip: NO_SH }, async (t) => {
  const SEED = 0x5444, { rnd, int, pick, text } = chance(SEED), b = box(t);
  await b.open();
  // Writes a file in pieces that end anywhere, also inside a character.
  fs.writeFileSync(b.file("emit.mjs"), `import fs from "node:fs";
const [file, size] = process.argv.slice(2), all = fs.readFileSync(file);
for (let i = 0; i < all.length; i += Number(size)) await new Promise((r) => process.stdout.write(all.subarray(i, i + Number(size)), () => setTimeout(r, i % 50 ? 0 : 1)));
`);
  const word = ["汉字", "é", "😀", "a ", "报告", "- "];
  const say = {
    plain: (s) => s, claude: (s) => JSON.stringify({ type: "result", is_error: false, result: s }), codex: (s) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: s } }),
    opencode: (s) => JSON.stringify({ type: "text", part: { type: "text", text: s } }), codex2: (s) => JSON.stringify({ type: "item.completed", item: { content: [{ text: s }] } }),
  };
  const after = { codex: '{"type":"turn.completed","usage":{"input_tokens":5}}', codex2: '{"type":"turn.completed","usage":{}}', opencode: '{"type":"step_finish","part":{"reason":"stop"}}' };
  await Promise.all(Array.from({ length: 24 }, async (_, i) => {
    const form = pick(Object.keys(say)), big = rnd() < 0.4, answer = `答案${i} ${text(word, 40)}`.trim(), noise = big ? pick(word).repeat(20) : "x", many = big ? int(60000) : int(200);
    const lines = form === "claude" ? [] : ["开头", ...Array.from({ length: many }, (_, n) => form === "plain" ? `${n} ${noise}` : JSON.stringify({ type: "tool", output: `${n} ${noise}` }))];
    const all = [...lines, say[form](answer), ...(after[form] ? [after[form]] : [])].join("\n") + "\n", size = big ? 4001 + int(60000) : 1 + int(400), what = `seed ${SEED}, case ${i}, ${form}, ${all.length} characters in pieces of ${size}`;
    fs.writeFileSync(b.file(`out${i}`), all);
    const { id } = await b.save(`'${process.execPath}' emit.mjs out${i} ${size}`);
    const { record } = await b.req("/jobs/run", { id, wait: true }), kept = fs.readFileSync(path.join(b.dir, "outputs", id, record.output), "utf8");
    const plain = answer.replace(/\s+/g, " ");
    if (form === "plain") assert.ok(record.summary.includes(answer.slice(0, 30)), `${what}: the summary is ${record.summary}`);
    else assert.equal(record.summary, plain.slice(0, 320), `${what}: the summary`);
    assert.ok(!kept.includes("\uFFFD"), `${what}: a broken character in ${JSON.stringify(kept.slice(kept.indexOf("\uFFFD") - 30).slice(0, 60))}`);
    assert.ok(kept.includes(answer.slice(-20)) && (form === "claude" || kept.includes("开头")), `${what}: an end is missing`);
    assert.ok(Buffer.byteLength(all) > 900000 || kept.includes(all.trimEnd()), `${what}: it fits and is not whole`);
  }));
});

test("SR43: however daemons begin and end, one is at work, a task has one copy and one word in its history, and no other program is touched", { skip: NO_SH }, async (t) => {
  const SEED = 0x5443, { int, pick } = chance(SEED), rounds = ["SIGKILL", "SIGTERM", "SIGSTOP", "SIGKILL", "slow"];
  const LONG = (id) => `echo $$ >> pids-${id}; sh -c 'trap "" TERM; echo $$ >> pids-${id}; while [ -e jobs.json ] && [ ! -e enough-${id} ]; do sleep 0.1; done'`;
  // Each round comes to its end, also when another one has failed: or its daemons stay.
  const ends = await Promise.allSettled(rounds.map(async (end, round) => {
    const b = box(t), k = end === "SIGSTOP" ? 10 : 4, what = `seed ${SEED}, round ${round}, ${end}`, ids = ["a", "b", "c"], pids = (id) => b.text(`pids-${id}`).split("\n").filter(Boolean).map(Number), up = (id) => pids(id).filter(alive).length;
    const boot = async (n) => {
      const daemons = await Promise.all(Array.from({ length: n }, () => b.boot(k))), left = daemons.filter((d) => d.exitCode === null);
      assert.equal(left.length, 1, `${what}: ${n} were started at once and ${left.length} are at work`);
      return left[0];
    };
    const history = async (id) => (await b.runs(id)).filter((r) => r.status !== "skipped_overlap").map((r) => r.status);
    const gone = (d) => until(`${what}: it is gone`, () => d.exitCode !== null || d.signalCode !== null);
    const first = await boot(2 + int(2));
    for (const id of ids) { await b.save(LONG(id), { id }); await b.req("/jobs/run", { id }); }
    await until(`${what}: the tasks run`, () => ids.every((id) => pids(id).length === 2));
    if (end === "slow") {
      // It stands still for a while. Whoever comes meanwhile waits, and leaves it to its work.
      first.kill("SIGSTOP");
      setTimeout(() => first.kill("SIGCONT"), (1500 + int(2500)) / k);
      const others = Array.from({ length: 1 + int(3) }, () => b.start(k));
      t.after(() => { for (const d of others) d.kill("SIGKILL"); });
      await until(`${what}: the others go`, () => others.every((d) => d.exitCode !== null), 20000);
      assert.deepEqual([first.exitCode, first.signalCode], [null, null], `${what}: it is at work`);
      for (const id of ids) assert.deepEqual([(await b.job(id)).running, up(id), await history(id)], [true, 2, []], `${what}, ${id}: its task goes on`);
      return;
    }
    first.kill(end);
    if (end !== "SIGSTOP") await gone(first);

    // Its number, and that of a command, may be any program's by now.
    const stranger = spawn("sleep", ["100"], { detached: true }), taken = end === "SIGKILL" ? pick(ids) : null;
    t.after(() => { stranger.kill("SIGKILL"); });
    if (end === "SIGKILL") {
      for (const p of pids(taken)) process.kill(p, "SIGKILL");
      const state = JSON.parse(b.text("daemon.json")), running = JSON.parse(b.text("running.json"));
      assert.deepEqual(Object.keys(running).sort(), ids, `${what}: what ran is noted`);
      fs.writeFileSync(b.stateFile, JSON.stringify({ ...state, pid: stranger.pid }));
      running[taken].pid = stranger.pid; running[taken].start -= int(1e7) + 5000;
      fs.writeFileSync(b.file("running.json"), JSON.stringify(running));
    }
    if (end === "SIGTERM") for (const id of ids) assert.equal(up(id), 0, `${what}: the tasks end first`);
    const next = await boot(2 + int(2));
    if (end === "SIGSTOP") assert.ok(first.signalCode, `${what}: the one that hangs is gone before the next works`);
    await sleep(300 / k);
    assert.deepEqual([stranger.exitCode, stranger.signalCode], [null, null], `${what}: the stranger is left alone`);
    for (const id of ids) {
      const goesOn = end !== "SIGTERM" && id !== taken;
      assert.equal((await b.job(id)).running, goesOn, `${what}, ${id}: running`);
      if (!goesOn) { await until(`${what}, ${id}: its history has it`, async () => (await history(id)).length); assert.deepEqual(await history(id), ["interrupted"], `${what}, ${id}`); continue; }
      assert.equal((await b.req("/jobs/run", { id, wait: true })).status, "skipped_overlap", `${what}, ${id}: a second copy`);
      const stop = pick([true, false]);
      if (stop) await b.req("/jobs/stop", { id }); else fs.writeFileSync(b.file(`enough-${id}`), "");
      await b.idle(id);
      const [run] = await b.runs(id);
      assert.deepEqual([up(id), pids(id).length, await history(id), run.summary === "已手动停止"], [0, 2, ["interrupted"], stop], `${what}, ${id}: ${stop ? "stopped" : "ended"}: ${run.summary}`);
    }
    assert.deepEqual([stranger.exitCode, stranger.signalCode, next.exitCode], [null, null, null], what);
  }));
  for (const r of ends) if (r.reason) throw r.reason;
});

// How the core tells of each agent, and what its program is called.
const KINDS = { claude: ["claude", "claude-code"], codex: ["codex", "codex"], opencode: ["opencode", "opencode"], antigravity: ["agy", "agy"] };
const agentIn = (kind, state) => ({ state: "live", argv: [KINDS[kind][0]], pid: 7, foreground: { name: KINDS[kind][0], argv: [KINDS[kind][0]], pid: 7 }, reported: true, status: { app: KINDS[kind][1], state } });
const SHELL_LEFT = { state: "live", argv: ["/bin/zsh", "-l"], pid: 8, foreground: { name: "zsh", argv: ["/bin/zsh", "-l"], pid: 8 }, reported: false, status: null };

test("SR45: whatever has become of the terminal of a task, its prompt is typed whole, once, to an agent of its kind that is free, or not at all and it is said", { skip: NO_SH }, async (t) => {
  t.after(hurry(globalThis, 5));
  const SEED = 0x5445, { rnd, pick, text } = chance(SEED), b = box(t), seen = {};
  await b.open();
  const ends = { done: "ok", idle: "ok", error: "error", blocked: "blocked", exit: "error" };
  fs.writeFileSync(path.join(HC, "ready"), "1.2"); // how long a new agent takes
  t.after(() => fs.rmSync(path.join(HC, "ready")));
  await Promise.all(Array.from({ length: 24 }, async (_, i) => {
    const agent = pick(Object.keys(KINDS)), queue = i < 12, addr = `live${SEED}x${i}`, id = `p${i}`;
    const is = ["idle", "done", "error", "working", "blocked", "shell", "quits", "shell in a shell", "another", "gone", "silent", "dead core"][i % 12], what = `seed ${SEED}, case ${i}: ${agent}, ${is}, ${queue ? "waits" : "skips"}`;
    const prompt = `${pick(["-", "--", "- ", "", "", "--file ", "看 "])}for ${i}${text([" -x", "\n", "'", '"', "$HOME", "`id`", "报告", "\\", ";"], 8)}${i % 24 === 12 ? "长".repeat(400000) : rnd() < 0.15 ? "长".repeat(12000) : ""}.`, turnEnd = pick(Object.keys(ends));
    const now = { shell: SHELL_LEFT, "shell in a shell": { ...SHELL_LEFT, status: agentIn(agent, "idle").status }, another: agentIn(pick(Object.keys(KINDS).filter((k) => k !== agent)), "idle"), quits: agentIn(agent, "idle") }[is] ?? agentIn(agent, ["silent", "dead core"].includes(is) ? "idle" : is);
    if (is !== "gone") terminal(addr, now);
    if (is === "quits") fs.writeFileSync(path.join(HC, `${addr}.now`), JSON.stringify(SHELL_LEFT));
    if (is === "working" && queue) fs.writeFileSync(path.join(HC, `${addr}.now`), JSON.stringify(agentIn(agent, "idle")));
    if (is === "silent") fs.writeFileSync(path.join(HC, `${addr}.away`), String(pick([1, 2, 3])));
    if (is === "dead core") fs.writeFileSync(path.join(HC, `${addr}.away`), "999");
    const steps = Array.from({ length: Math.floor(rnd() * 3) }, () => working);
    waits(addr, ...(is === "working" ? [working] : []), ...steps, turnEnd === "exit" ? { ended: true, reason: "exit", status: null, exit_code: 1, turn: 4 } : turn(turnEnd));
    if (rnd() < 0.5) fs.writeFileSync(path.join(HC, `name-sched-${id}`), ""); // what is left there still has the name

    const newOne = ["shell", "another", "gone"].includes(is), here = ["idle", "done", "error", "silent"].includes(is) || (is === "working" && queue);
    const status = here ? ends[turnEnd] : newOne ? "ok" : is === "working" ? "skipped_overlap" : is === "blocked" ? "blocked" : "error";
    await b.save(prompt, { id, agent, sessionMode: "live-terminal", liveTerminal: addr, ...(queue && is !== "dead core" ? pick([{ overlapPolicy: "queue", schedule: daily("09:00") }, { schedule: never }]) : { schedule: daily("09:00") }) }); // what has one time only waits too
    const res = await b.req("/jobs/run", { id, wait: true }), summary = (await b.runs(id))[0].summary, at = res.job.liveTerminal;
    assert.equal(typed(addr), here ? `${prompt}\n` : "", `${what}: typed there; ${summary}`);
    assert.equal(at !== addr, newOne, `${what}: ${newOne ? "a new agent" : "no second agent"}; ${summary}`);
    if (newOne) assert.equal(typed(at), `${prompt}\n`, `${what}: typed to the new agent; ${summary}`);
    assert.equal(res.status, status, `${what}, its turn ends with ${turnEnd}: ${summary}`);
    if (status !== "ok") assert.ok(summary.includes(addr), `${what}: it says where to look: ${summary}`);
    if (["quits", "shell in a shell"].includes(is)) assert.ok(summary.includes("现在是 zsh，请先启动它"), `${what}: it says why and what to do: ${summary}`);
    seen[is] = (seen[is] ?? 0) + 1;
  }));
  assert.equal(Object.keys(seen).length, 12);
});

test("SR46: a turn that ended while the computer slept has ended, also when its time was up meanwhile, and only one that is not over took too long", { skip: NO_SH }, async (t) => {
  t.after(hurry(globalThis, 4));
  const SEED = 0x5446, { rnd, int, pick } = chance(SEED), b = box(t), away = '!{"error":{"kind":"unavailable","message":"the core is restarting"}}';
  clock(t, "2027-06-01T10:00:00");
  await b.open();
  fs.writeFileSync(path.join(HC, "answers"), "0.4"); // so that most are asked when the lid closes
  t.after(() => fs.rmSync(path.join(HC, "answers")));
  const before = { works: working, away, "not begun": turn("idle", 4) }, then = { done: ["ok", turn("done")], failed: ["error", turn("error")], asks: ["blocked", turn("blocked")], works: ["timeout", working], away: ["timeout", away] };
  const cases = Array.from({ length: 16 }, (_, i) => {
    const addr = `slept${i}`, was = i % 4 < 2 ? "not begun" : pick(["works", "works", "away"]), is = i % 2 ? "done" : pick(Object.keys(then)), limit = 1 + int(20); // minutes
    terminal(addr, AGENT); waits(addr, before[was]);
    return { addr, id: `s${i}`, was, is, limit, what: `seed ${SEED}, case ${i}: ${was}, then ${is}, limit ${limit} min` };
  });
  for (const c of cases) { await live(b, "go", { id: c.id, liveTerminal: c.addr, timeoutSec: c.limit * 60 }); await b.req("/jobs/run", { id: c.id }); }
  await until("they wait", () => cases.every(({ addr }) => fs.existsSync(path.join(HC, `${addr}.waited`))), 20000);
  await sleep(300 + int(400));
  // The lid closes in the middle of a question, whose answer is then older than the time that has gone by.
  for (const { addr, is } of cases) waits(addr, then[is][1]);
  t.mock.timers.setTime(Date.now() + 3 * 3600000);
  await Promise.all(cases.map(async (c) => {
    await b.idle(c.id);
    const [run] = await b.runs(c.id);
    assert.equal(run.status, then[c.is][0], `${c.what}: ${run.summary}`);
    assert.ok(!fs.existsSync(path.join(HC, `${c.addr}.interrupted`)), `${c.what}: it is not cut off`);
  }));
});

test("SR47: a prompt of any length reaches the CLI whole, or the run fails and says that it is too long", { skip: NO_SH }, async (t) => {
  const SEED = 0x5447, { pick, int, text } = chance(SEED), b = box(t), bins = ["claude", "codex", "opencode", "agy", "pi"], seen = { whole: 0, "too long": 0 };
  // Each notes the last word of its command line, or what it was given to read.
  for (const bin of bins) fs.writeFileSync(path.join(HOME, "bin", bin), `#!/bin/sh
for a; do last=$a; done; cat > "in-$NAME" ; [ -s "in-$NAME" ] || printf '%s' "$last" > "in-$NAME"; echo '{"type":"result","result":"done","session_id":"abcdef1"}'
`.replaceAll("$NAME", "$(basename \"$PWD\")"), { mode: 0o755 });
  t.after(() => { for (const bin of bins) fs.rmSync(path.join(HOME, "bin", bin)); });
  await b.open();
  await Promise.all(Array.from({ length: 10 }, async (_, i) => {
    const agent = ["claude", "codex", "opencode", "antigravity", "pi"][i % 5], dir = b.file(`d${i}`), length = pick([10, 9000, 200000, 330000, 450000, 550000]) + int(9000);
    fs.mkdirSync(dir);
    const prompt = `${text(["- ", "看", "'", '"', "\n"], 5)}${pick(["长", "报"]).repeat(length)}。`.trim(), what = `seed ${SEED}, case ${i}: ${agent}, ${Buffer.byteLength(prompt)} bytes`;
    const { id } = await b.save(prompt, { agent, cwd: dir }), { status, record } = await b.req("/jobs/run", { id, wait: true });
    let got = null;
    try { got = fs.readFileSync(path.join(dir, `in-d${i}`), "utf8").replace(/^-p=/, "").trim(); } catch {}
    if (status === "ok") { assert.ok(got === prompt, `${what}: it got ${got?.length} characters`); seen.whole++; } else { assert.deepEqual([status, got], ["error", null], what); assert.match(record.summary, /内容太长.*请缩短它/, what); seen["too long"]++; }
    if (["claude", "codex", "opencode"].includes(agent)) assert.equal(status, "ok", `${what}: this one reads a prompt of any length`);
  }));
  for (const [k, n] of Object.entries(seen)) assert.ok(n > 0, `${k}: ${n}`);
});

test("SR48: a task goes on with the conversation it has, whatever went wrong or was changed meanwhile, and what the person changed stays changed", { skip: NO_SH }, async (t) => {
  t.after(hurry(globalThis, 4));
  const SEED = 0x5448, dir = path.join(HOME, "talk"), seen = {};
  fs.mkdirSync(dir);
  // Like the real ones: each resumes only what it had, Claude takes a new id once, also when nothing came of it, and Codex makes its own.
  for (const bin of ["claude", "codex"]) fs.writeFileSync(path.join(HOME, "bin", bin), `#!/bin/sh
cat > /dev/null; mkdir -p ids; for a; do case "$was" in --session-id) new=$a ;; --resume) old=$a ;; resume) old=next ;; esac; [ "$a" != - ] || { [ -z "$old" ] || old=$was; }; was=$a; done
if [ -n "$old" ]; then echo "${bin} old $old" >> calls; [ -e "ids/$old" ] || { echo "No conversation $old" >&2; exit 1; }; id=$old
else [ -n "$new" ] || new=thr_$$; echo "${bin} new $new" >> calls; [ ! -e "ids/$new" ] || { echo "$new is already in use" >&2; exit 1; }; id=$new; touch "ids/$id"; fi
touch began; while [ -e hold ]; do sleep 0.05; done; rm -f began
[ "$(cat how)" = well ] || { echo "API Error" >&2; exit 1; }
echo "{\\"type\\":\\"result\\",\\"result\\":\\"done\\",\\"session_id\\":\\"$id\\"}"
`, { mode: 0o755 });
  t.after(() => { for (const bin of ["claude", "codex"]) fs.rmSync(path.join(HOME, "bin", bin)); fs.rmSync(dir, { recursive: true, force: true }); });
  const b = box(t);
  await b.open();
  // Each comes to its end, also when another one has failed: or what it runs stays.
  const ends = await Promise.allSettled(Array.from({ length: 6 }, async (_, n) => {
    const { rnd, int, pick } = chance(SEED + n), id = `talk${n}`, cwd = path.join(dir, id), at = (f) => path.join(cwd, f), log = [];
    fs.mkdirSync(path.join(cwd, "ids"), { recursive: true });
    const max = pick([0, 0, 2]), task = { agent: n % 3 === 2 ? pick(["claude", "codex"]) : "claude", name: id, enabled: true, conv: null, turns: 0, runs: 0 };
    await b.save("x", { id, cwd, name: id, agent: task.agent, maxTurnsPerSession: max });
    const form = () => ({ id, cwd, name: task.name, agent: task.agent, prompt: "x", schedule: never, maxTurnsPerSession: max });
    const changes = {
      rename: async () => { task.name = `${id} ${int(1000)}`; await b.req("/jobs/save", form()); },
      switch: async () => { task.enabled = !task.enabled; await b.req("/jobs/toggle", { id, enabled: task.enabled }); },
      again: async () => { const { running, nextRuns, nextRunAt, ...all } = await b.job(id); await b.req("/jobs/save", all); }, // all of it, as it was read
      agent: async () => { task.agent = task.agent === "claude" ? "codex" : "claude"; task.conv = null; task.turns = 0; await b.req("/jobs/save", form()); return true; },
      reset: async () => { task.conv = null; task.turns = 0; await b.req("/jobs/reset-session", { id }); return true; },
      choose: async () => { task.conv = `chosen_${int(1e6)}`; task.turns = 0; fs.writeFileSync(at(`ids/${task.conv}`), ""); await b.req("/jobs/save", { ...form(), sessionBindMode: "existing", sessionId: task.conv }); return true; },
    };
    const change = async () => { const what = pick(Object.keys(changes)); log.push(what); seen[what] = (seen[what] ?? 0) + 1; return changes[what](); };
    if (n % 3 === 0 || n === 1) for (const what of ["choose", "reset"]) { log.push(what); await changes[what](); }
    for (let step = 0; step < 6; step++) {
      const early = n % 3 === 1 && step < 2; // nothing comes of the first run of some, and then all is well
      if (!early) for (let i = int(2); i; i--) await change();
      if (max && task.turns >= max) { task.conv = null; task.turns = 0; }
      const agent = task.agent, conv = task.conv, end = early ? ["fail", "well"][step] : pick(conv ? ["well", "well", "well", "fail", "stop"] : ["well", "fail", "fail"]);
      fs.writeFileSync(at("how"), end); fs.writeFileSync(at("hold"), ""); for (const f of ["calls", "began"]) fs.rmSync(at(f), { force: true });
      let over = false;
      const run = b.req("/jobs/run", { id, wait: true }).finally(() => { over = true; });
      await until(`seed ${SEED + n}, ${[...log, end]}: it runs`, () => fs.existsSync(at("began")) || over);
      const [bin, how, used] = (fs.readFileSync(at("calls"), "utf8")).trim().split("\n").at(-1).split(" ");
      log.push(`${end}(`);
      let other = false;
      for (let i = early ? 0 : int(3); i; i--) other = (await change()) || other;
      log.push(")");
      if (end === "stop") await b.req("/jobs/stop", { id });
      fs.rmSync(at("hold"));
      const { status, record } = await run, what = `seed ${SEED + n}, ${log.join(" ")}`;
      seen[end] = (seen[end] ?? 0) + 1;
      assert.deepEqual([bin, how, conv ? used : ""], [agent, conv ? "old" : "new", conv ?? ""], `${what}: the conversation it went on with`);
      assert.equal(status, { well: "ok", fail: "error", stop: "interrupted" }[end], `${what}: ${record?.summary}`);
      task.runs++;
      if (end === "well" && !other) { task.conv = used; task.turns++; }
      const j = await b.job(id);
      assert.deepEqual([j.name, j.enabled, j.agent, j.lastStatus, j.runCount], [task.name, task.enabled, task.agent, status, task.runs], `${what}: what was changed, and how the run ended`);
      if (task.conv) assert.deepEqual([j.sessionId, j.sessionInitialized], [task.conv, true], `${what}: the conversation of the task`);
      else if (early ? n === 1 : rnd() < 0.7) { log.push("again"); await changes.again(); } // a made-up id that nothing came of is no conversation
    }
    // Deleted while it runs, it does not come back with the end of the run.
    fs.writeFileSync(at("hold"), ""); fs.rmSync(at("began"), { force: true });
    const last = b.req("/jobs/run", { id, wait: true });
    await until("it runs", () => fs.existsSync(at("began")));
    await b.req("/jobs/delete", { id });
    fs.rmSync(at("hold"));
    await last;
    assert.deepEqual([await b.job(id), JSON.parse(b.text("jobs.json")).jobs.some((j) => j.id === id)], [undefined, false], `seed ${SEED + n}: deleted while it ran`);
  }));
  for (const r of ends) if (r.reason) throw r.reason;
  assert.deepEqual(Object.keys(seen).sort(), ["again", "agent", "choose", "fail", "rename", "reset", "stop", "switch", "well"]);
});

test("SR49: whatever terminal Herdr or its daemon was started from, a task gets the person's own programs first, and nothing that says it is another terminal", { skip: NO_SH }, async (t) => {
  t.after(hurry(globalThis, 4));
  const SEED = 0x5449, { rnd, some, pick, int } = chance(SEED), CALLER = ["HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET"], old = { ...process.env };
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]; Object.assign(process.env, old); });
  const put = (dir, name) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho '${dir}'\n`, { mode: 0o755 }); };
  const usual = path.join(HOME, ".local/bin");
  t.after(() => fs.rmSync(path.join(HOME, ".local"), { recursive: true, force: true }));
  for (let i = 0; i < 4; i++) {
    const b = box(t), own = path.join(b.dir, `my bin ${i}`), both = `both${int(1e6)}`, only = `only${int(1e6)}`, has = some(CALLER, 0.7);
    for (const k of CALLER) if (has.includes(k)) process.env[k] = pick(["t80", "build-box/t1", "/tmp/a.sock", ""]); else delete process.env[k];
    process.env.HC_SESSION = `s${i}`;
    process.env.PATH = rnd() < 0.5 ? `${own}${path.delimiter}${old.PATH}` : `${old.PATH}${path.delimiter}${own}`;
    put(own, both); put(usual, both); put(usual, only);
    const daemon = await b.boot(), { id } = await b.save(`${both} > both; ${only} > only; env > env`), what = `seed ${SEED}, case ${i}: started with ${has}`;
    assert.equal((await b.req("/jobs/run", { id, wait: true })).status, "ok", what);
    assert.deepEqual([b.text("both").trim(), b.text("only").trim()], [own, usual], `${what}: whose program runs`);
    assert.deepEqual(b.text("env").split("\n").filter((l) => /^HC_/.test(l)), [`HC_SESSION=s${i}`], what);
    daemon.kill();
  }
});

test("SR50: the login item starts this daemon wherever it lies, only when it did not end by itself, and switching it never ends the daemon", { skip: MAC }, async (t) => {
  const SEED = 0x5450, { rnd, int, pick, text } = chance(SEED), b = box(t), launchctl = path.join(HOME, "bin/launchctl"), asked = path.join(HOME, "asked"), loaded = path.join(HOME, "loaded"), plist = path.join(HOME, "Library/LaunchAgents/dev.herdr.workbench.scheduler.plist");
  // Never the real launchd. This one has the daemon while there is a file "loaded" with its program in it, and ends it when told to let go.
  fs.writeFileSync(launchctl, `#!/bin/sh
echo "$1" >> '${asked}'
case $1 in print) [ -e '${loaded}' ] || exit 113; cat '${loaded}' ;; bootstrap) plutil -extract ProgramArguments.1 raw -o '${loaded}' "$3" ;; bootout) [ ! -e '${loaded}' ] || { rm '${loaded}'; echo ENDED >> '${asked}'; } ;; esac
`, { mode: 0o755 });
  assert.equal(spawnSync("sh", ["-c", "command -v launchctl"], { encoding: "utf8" }).stdout.trim(), launchctl);
  t.after(() => { for (const f of [launchctl, asked, loaded, plist]) fs.rmSync(f, { force: true }); });
  for (let i = 0; i < 12; i++) {
    fs.rmSync(loaded, { force: true }); fs.rmSync(plist, { force: true }); fs.writeFileSync(asked, "");
    const dir = `/opt/${text(["a", " ", "&", "<", ">", "'", '"', "é", "应用", "&amp;", "]]>"], 6)}x`, from = { stateFile: `${dir}/daemon.json`, dataRoot: `${dir}/data`, daemonScript: `${dir}/scheduler-daemon.mjs` };
    for (let step = 0; step < 4; step++) {
      const on = rnd() < 0.6, what = `seed ${SEED}, case ${i}, step ${step}, ${on ? "on" : "off"}: ${dir}`, status = setLaunchAgentEnabled(on, from);
      assert.deepEqual([status.installed, fs.existsSync(plist)], [on, on], what);
      assert.ok(!fs.readFileSync(asked, "utf8").includes("ENDED"), `${what}: the daemon is ended with its tasks`);
      if (!on) continue;
      assert.equal(status.loaded, true, what);
      const item = JSON.parse(spawnSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" }).stdout);
      assert.deepEqual(item.ProgramArguments, [process.execPath, from.daemonScript, from.stateFile, from.dataRoot], what);
      assert.deepEqual([item.RunAtLoad, item.KeepAlive], [true, { SuccessfulExit: false }], `${what}: one that ended well is not started again`);
    }
  }
  // The panel asks for the list every few seconds, launchd is asked twice a minute at most.
  clock(t, "2027-06-01T10:00:00");
  await b.open();
  fs.writeFileSync(plist, ""); fs.writeFileSync(asked, "");
  let gone = 0;
  for (let i = 0; i < 60; i++) { const ms = 1000 + int(6000); gone += ms; t.mock.timers.setTime(Date.now() + ms); await b.req(pick(["/jobs", "/health", "/launchagent"])); }
  const times = fs.readFileSync(asked, "utf8").split("\n").filter(Boolean).length;
  assert.ok(times >= 2 && times <= gone / 30000 + 1, `seed ${SEED}: asked ${times} times in ${gone / 1000} s`);
});

test("SR51: only a request that names this computer is answered, whatever name a web page has given it", async (t) => {
  const SEED = 0x5451, { rnd, pick, text } = chance(SEED), b = box(t), http = await import("node:http");
  await b.open();
  const { port, token } = JSON.parse(b.text("daemon.json")), ours = ["127.0.0.1", "localhost", "LOCALHOST", "[::1]"];
  const ask = (host) => new Promise((done, fail) => http.get({ host: "127.0.0.1", port, path: "/jobs", agent: false, headers: { host, "x-sched-token": token } }, (r) => { let s = ""; r.on("data", (d) => { s += d; }).on("end", () => done([r.statusCode, s])); }).on("error", fail));
  for (let i = 0; i < 300; i++) {
    const good = rnd() < 0.3, name = pick(ours), host = good ? name + pick(["", `:${port}`, ":1"]) : pick([`${name}.${text(["evil", ".", "a"], 3)}com`, `evil.com:${port}`, `${text(["x", "-", "1"], 4)}a${name}`, `${name}:${port}.evil.com`, `evil.com#${name}`, "0.0.0.0", "127.0.0.1@evil.com", "203.0.113.5:80"]);
    const [status, body] = await ask(host);
    assert.deepEqual([status, "jobs" in JSON.parse(body)], good ? [200, true] : [403, false], `seed ${SEED}, case ${i}: ${host}`);
  }
});

test("SR52: programs that take long to answer hold up nobody else", { skip: NO_SH }, async (t) => {
  const SEED = 0x5452, { rnd, int, pick } = chance(SEED), hc = path.join(HOME, "bin/hc"), real = fs.readFileSync(hc, "utf8"), hb = path.join(HOME, "bin/hb");
  t.after(() => { fs.writeFileSync(hc, real, { mode: 0o755 }); fs.rmSync(hb, { force: true }); });
  const b = box(t), ids = Array.from({ length: 8 }, (_, i) => `slow${i}`), log = [];
  await b.boot();
  for (const id of ids) await b.save("p", { id, ...pick([{ agent: "claude", sessionMode: "live-terminal", liveTerminal: `x-${id}` }, { agent: "codex", sessionMode: "live-terminal" }, { agent: "codex", sessionBindMode: "existing", sessionId: "thr_12345678" }]) });
  for (const f of [hc, hb]) fs.writeFileSync(f, `#!/bin/sh\nsleep ${2 + int(2)}; exit 1\n`, { mode: 0o755 });
  let slowest = 0, over = false;
  const looks = (async () => { while (!over) { const at = performance.now(); await b.req("/jobs"); slowest = Math.max(slowest, performance.now() - at); await sleep(30); } })();
  for (let i = 0; i < 12; i++) { const id = pick(ids), ep = pick(["/jobs/run", "/jobs/run", "/jobs/stop", "/jobs/reset-session"]); log.push(`${ep} ${id}`); b.req(ep, { id }).catch(() => {}); await sleep(int(400)); }
  over = true; await looks;
  assert.ok(slowest < 1500, `seed ${SEED}: ${Math.round(slowest)} ms without an answer during ${log.join(", ")}`);
  for (const id of ids) await b.req("/jobs/stop", { id });
});

test("SR53: while nothing can be saved nothing runs by itself, the daemon stays and says why, and what came meanwhile runs once afterwards", { skip: NO_SH || (process.getuid() === 0 && "root may write anywhere") }, async (t) => {
  t.after(hurry(globalThis, 4));
  const SEED = 0x5453, { rnd, int, pick } = chance(SEED), out = fs.mkdtempSync(path.join(os.tmpdir(), "sched-out-")), seen = { due: 0, asked: 0 };
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  clock(t, "2027-06-01T08:00:00");
  for (let round = 0; round < 6; round++) {
    const b = box(t), start = new Date(2027, 5, 1 + round, 8, 0, 10).getTime(), at = (m) => `${String(8 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    t.mock.timers.setTime(start);
    await b.open();
    const tasks = Array.from({ length: 3 }, (_, i) => ({ id: `d${round}t${i}`, min: 1 + int(30) }));
    for (const x of tasks) await b.save(`echo x >> '${out}/${x.id}'`, { id: x.id, name: x.id, schedule: pick([daily(at(x.min)), once(`2027-06-${String(1 + round).padStart(2, "0")} ${at(x.min)}`)]), missedRunGraceMinutes: 60 });
    const runs = () => tasks.map((x) => { try { return fs.readFileSync(path.join(out, x.id), "utf8").split("\n").length - 1; } catch { return 0; } });
    fs.chmodSync(b.dir, 0o500);
    let now = 0;
    const what = () => `seed ${SEED}, round ${round}, ${tasks.map((x) => at(x.min))}, at ${at(now)}`;
    try {
      for (let step = 0; step < 4; step++) {
        now += 1 + int(8); t.mock.timers.setTime(start + now * 60000);
        try { b.daemon.tick(); } catch (e) { assert.fail(`${what()}: it would end here: ${e.message}`); }
        assert.ok(!(await b.req("/jobs")).jobs.some((j) => j.running || j.runCount), `${what()}: nothing runs that can't be noted`);
        if (rnd() < 0.5) {
          const { id } = pick(tasks), before = await b.job(id), names = (await b.req("/jobs")).jobs.map((j) => j.id), ep = pick(["save", "save", "toggle", "delete", "reset-session", "new"]);
          const { error } = await b.req(ep === "new" ? "/jobs/save" : `/jobs/${ep}`, { id: ep === "new" ? "more" : id, enabled: false, prompt: "true", schedule: daily("23:00") });
          assert.match(error ?? "", /EACCES|EPERM/, `${what()}: ${ep} can't be kept and is refused`);
          assert.deepEqual([(await b.req("/jobs")).jobs.map((j) => j.id), await b.job(id)], [names, before], `${what()}: ${ep} was refused, so nothing is changed`);
          seen.asked++;
        }
      }
      await sleep(150);
      const due = tasks.map((x) => x.min <= now);
      assert.deepEqual(runs(), [0, 0, 0], `${what()}: nothing runs that can't be noted`);
      if (due.some(Boolean)) { seen.due++; assert.match((await b.req("/jobs")).saveError ?? "", /存不了盘/, what()); }
    } finally { fs.chmodSync(b.dir, 0o700); }
    t.mock.timers.setTime(start + ++now * 60000);
    b.daemon.tick();
    await until("the runs end", async () => (await b.req("/jobs")).jobs.every((j) => !j.running));
    b.daemon.tick(); await sleep(50);
    assert.deepEqual(runs(), tasks.map((x) => x.min <= now ? 1 : 0), `${what()}: once it can be saved`);
    assert.equal((await b.req("/jobs")).saveError, undefined, what());
    await b.daemon.close();
  }
  for (const [k, n] of Object.entries(seen)) assert.ok(n > 1, `${k}: ${n}`);
});

test("SR54: on Windows a CLI from npm is started as what its file starts, with any argument as it is, or the person reads what to do", (t) => {
  const SEED = 0x5454, { rnd, int, pick, text } = chance(SEED), dir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-npm-")), seen = { script: 0, exe: 0, odd: 0, none: 0 };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (file, body) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); return file; };
  // The end of what npm writes, for a script and for a program of its own, and of what pnpm writes.
  const files = { npm: (at) => `@ECHO off\r\nSETLOCAL\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${at}" %*\r\n`, bare: (at) => `@ECHO off\r\n"%dp0%\\${at}"   %*\r\n`, pnpm: (at) => `@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\${at}" %*\r\n) ELSE (\r\n  node  "%~dp0\\${at}" %*\r\n)\r\n` };
  for (let i = 0; i < 60; i++) {
    const root = path.join(dir, String(i)), bin = pick(["claude", "codex", "opencode", "pi"]), what = `seed ${SEED}, case ${i}: ${bin}`, args = Array.from({ length: int(5) }, () => text(["a", " ", "&", "%PATH%", '"', "^", "|", "<", "\\", "看", "calc", "'"], 6));
    const dirs = ["one", "two", "three"].map((d) => path.join(root, d)), PATH = dirs.join(path.delimiter), kind = pick(["script", "script", "exe", "odd", "none"]), where = pick(dirs);
    seen[kind]++;
    const inner = ["node_modules", ...pick([["@openai", bin], [bin], ["my pkg", bin]]), "bin", `${bin}.${kind === "exe" ? "exe" : pick(["js", "mjs", "cjs"])}`];
    if (kind !== "none") put(path.join(where, `${bin}.cmd`), kind === "odd" ? pick([`@volta run ${bin} %*\r\n`, "", "@node x.js\r\n"]) : pick([files.npm, files.bare, files.pnpm])(inner.join("\\")));
    const target = put(path.join(where, ...inner), "process.stdout.write(JSON.stringify(process.argv.slice(2)));"), later = dirs[dirs.indexOf(where) + 1];
    if (later && rnd() < 0.5) put(path.join(later, `${bin}.exe`), ""); // the first on the PATH counts
    if (kind === "odd") { assert.throws(() => directCommand(bin, args, { platform: "win32", PATH }), (e) => e.message.includes(path.join(where, `${bin}.cmd`)) && e.message.includes(`重新安装 ${bin}`), what); continue; }
    const got = directCommand(bin, args, { platform: "win32", PATH });
    if (kind === "none") { assert.deepEqual(got, later && fs.existsSync(path.join(later, `${bin}.exe`)) ? [path.join(later, `${bin}.exe`), args] : [bin, args], what); continue; }
    assert.deepEqual(got, kind === "exe" ? [target, args] : [process.execPath, [target, ...args]], what);
    if (kind === "script" && i % 5 === 0) assert.deepEqual(JSON.parse(spawnSync(got[0], got[1], { encoding: "utf8" }).stdout), args, `${what}: the arguments`);
  }
  for (const [k, n] of Object.entries(seen)) assert.ok(n > 3, `${k}: ${n}`);
});

// The panel alone: the test plays the daemon and the clock. `answer(path, body)` gives what the daemon says, or a promise of it, or throws.
const realFetch = globalThis.fetch;
async function desk(t, answer, more = {}) {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), "sched-desk-")), state = path.join(app, "data/scheduler/daemon.json"), going = new Set();
  fs.mkdirSync(path.dirname(state), { recursive: true });
  const put = () => fs.writeFileSync(state, JSON.stringify({ v: 1, port: 1, token: "t" }));
  put();
  Object.assign(ui, { appHome: app, notes: [], ran: [], shared: {}, visible: true, draws: 0 });
  await import("../overlay/mods/scheduler/main.js");
  const cache = Object.assign(globalThis[Symbol.for("scheduler.cache.v1")], { jobs: [], watches: [], launchAgent: { supported: false, installed: false, loaded: false }, setAside: undefined, sizeByMode: { wide: 0, narrow: 0 } });
  globalThis.fetch = async (at, init = {}) => {
    const ep = new URL(at).pathname;
    if (ep === "/health") return Response.json({ ok: true });
    const said = await answer(ep, init.body && JSON.parse(init.body));
    return said instanceof Response ? said : Response.json(said ?? {});
  };
  t.after(() => { globalThis.fetch = realFetch; for (const k of ["notes", "draws", "colours", "theme", "spaces", "overlay", "platform", "focus", "command", "spacesFail"]) delete ui[k]; fs.rmSync(app, { recursive: true, force: true }); });
  const cx = {
    notify() { ui.draws++; }, stop_propagation() {}, open_url() {}, focus_handle: () => ({ focus() {} }),
    sleep: (ms) => new Promise((r) => { setTimeout(r, ms).unref(); }),
    begun(work) { const p = Promise.resolve(work).catch(() => {}).finally(() => going.delete(p)); going.add(p); }, ...more,
  }, p = await mount(t, { standalone: true }, cx);
  // Nothing is under way but the loop that waits for commands, and what waits for an answer that the test holds back.
  const calm = async (held = []) => { for (const end = performance.now() + 5000; going.size > 1 + held.length;) { if (performance.now() > end) assert.fail("the panel does not come to rest"); await new Promise((r) => { setTimeout(r, 1); }); } };
  return { ...p, app, state, put, calm, cache, going };
}
const anyJob = (id, { rnd, pick, int }) => ({ id, name: `task ${id}`, agent: "claude", prompt: "x", cwd: "/w", enabled: rnd() < 0.5, running: false, schedule: daily("09:00"), sessionId: `sess-${id}`, sessionInitialized: true, sessionBindMode: "new", sessionMode: "single-session", runCount: int(3), lastRunAt: 1000 + int(9), lastStatus: pick(["ok", "error", null]), nextRunAt: null, nextRuns: [] });

test("SR55: in whatever order the answers come, the runs that are shown are those of the task that is shown, up to the last one, and so is the question about it", async (t) => {
  const SEED = 0x5455;
  for (let round = 0; round < 30; round++) {
    const c = chance(SEED + round), { rnd, int, pick } = c, jobs = ["a", "b", "c"].map((id) => anyJob(id, c)), waiting = [], log = [];
    for (const j of jobs) j.lastStatus = null;
    const runsOf = (id) => Array.from({ length: jobs.find((j) => j.id === id).runCount }, (_, i) => ({ ts: 1000 + i, status: "ok", summary: `${id} did ${i}` }));
    const p = await desk(t, (ep, body) => ep === "/jobs" ? { jobs } : ep === "/jobs/runs" ? new Promise((done) => { const runs = runsOf(body.id); waiting.push(() => done({ runs })); }) : {});
    const what = () => `seed ${SEED + round}, ${log.join(", ")}`, settle = async () => { while (waiting.length) { waiting.splice(int(waiting.length), 1)[0](); await p.calm(waiting); } };
    await p.calm(waiting);
    for (let i = 0; i < 12; i++) {
      const { id } = pick(jobs), act = pick(["select", "select", "ran", "poll", "poll", "answer", "answer", "delete?", "reset?"]);
      log.push(/\?/.test(act) ? act : act === "select" || act === "ran" ? `${act} ${id}` : act);
      if (act === "select") p.click("sc-jobs-vlist", id);
      if (act === "ran") { const j = jobs.find((x) => x.id === id); j.runCount++; j.lastRunAt++; }
      if (act === "poll") p.tick();
      if (act === "answer" && waiting.length) waiting.splice(int(waiting.length), 1)[0]();
      if (act === "delete?") p.click("sc-rn-del", {});
      if (act === "reset?") p.click("sc-rn-rst", {});
      await p.calm(waiting);
      const now = p.texts(), shown = now.find((x) => x.endsWith(" · 运行记录"))?.slice(5, 6);
      for (const x of now) if (/^. did \d+$/.test(x)) assert.equal(x[0], shown, `${what()}: "${x}" under the task ${shown}`);
      const asked = now.find((x) => /^任务「/.test(x));
      if (asked) assert.ok(asked.includes(`task ${shown}」`), `${what()}: "${asked}" while ${shown} is shown`);
    }
    await settle(); p.tick(); await p.calm(waiting); await settle();
    const now = p.texts(), shown = now.find((x) => x.endsWith(" · 运行记录")).slice(5, 6);
    assert.deepEqual(now.filter((x) => /^. did \d+$/.test(x)), runsOf(shown).map((r) => r.summary), `${what()}: all runs of ${shown}`);
    p.view.close();
  }
});

test("SR56: however often a button is pressed before the answer is there, it is done once, and what went wrong is said and not shown as done", async (t) => {
  const SEED = 0x5456, KEYS = { "sc-rn-tog": "/jobs/toggle", "sc-rn-run": ["/jobs/run", "/jobs/stop"], "sc-la": "/launchagent", "sc-ed-save": "/jobs/save", "sc-cfm-ok": ["/jobs/delete", "/jobs/reset-session"], "sc-undo-ok": "/jobs/restore" }, seen = {};
  for (let i = 0; i < 36; i++) {
    const c = chance(SEED + i), { rnd, int, pick } = c, jobs = [anyJob("a", c), anyJob("b", c)], asked = [], ids = new Set(), button = Object.keys(KEYS)[i % 6], end = pick(["well", "well", "refused", "lost"]), before = JSON.parse(JSON.stringify(jobs));
    jobs[0].running = rnd() < 0.5;
    let la = { supported: true, installed: rnd() < 0.5, loaded: true }, go, deleted = false;
    const p = await desk(t, async (ep, body) => {
      if (ep === "/jobs") return { jobs: jobs.map((j) => ({ ...j })), launchAgent: la };
      if (![].concat(KEYS[button]).includes(ep)) return ep === "/jobs/runs" ? { runs: [] } : {};
      asked.push(ep); ids.add(body.id);
      await new Promise((r) => { go = r; });
      if (end === "refused") return Response.json({ error: "no room" }, { status: 500 });
      if (end === "lost") throw new TypeError("fetch failed");
      return ep === "/launchagent" ? { launchAgent: { ...la, installed: body.enabled, loaded: body.enabled } } : ep === "/jobs/save" ? { job: { id: body.id } } : {};
    });
    await p.calm();
    p.click("sc-jobs-vlist", "a"); await p.calm();
    if (button === "sc-ed-save") { p.click("sc-new", {}); p.view.edPrompt.set_value("do it"); await p.calm(); }
    if (button === "sc-cfm-ok") p.click(pick(["sc-rn-del", "sc-rn-rst"]), {});
    if (button === "sc-undo-ok") { p.click("sc-rn-del", {}); p.click("sc-cfm-ok", {}); await p.calm(); }
    const shown = () => JSON.stringify([p.view.jobs, p.view.launchAgent]), was = shown(), notes = ui.notes.length, times = 1 + int(4), what = `seed ${SEED + i}: ${button} ${times} times, ${end}`;
    const late = p.view.render(p.cx).clicks; // what was drawn before the first press is what a fast finger still hits
    for (let n = 0; n < times; n++) { if (rnd() < 0.5) late[button]({}, p.cx); else p.view.render(p.cx).clicks[button]?.({}, p.cx); if (rnd() < 0.3) await sleep(2); }
    await until(what, () => go);
    await sleep(3); go(); await p.calm();
    assert.equal(asked.length, 1, `${what}: asked ${asked}`);
    if (end !== "well") {
      assert.deepEqual([ui.notes.length, ui.notes.at(-1)?.level], [notes + 1, "error"], `${what}: it is said`);
      assert.equal(shown(), was, `${what}: the panel shows what it did before`);
      if (button === "sc-ed-save") {
        assert.equal(p.view.edPrompt.value(), "do it", `${what}: the text is still there`);
        // The first one may have arrived. Saved again it is the same task.
        go = null; p.click("sc-ed-save", {}); await until(what, () => go); go(); await p.calm();
        assert.deepEqual([ids.size, ids.has(undefined)], [1, false], `${what}: saved again it is another task`);
      }
    }
    seen[button] = (seen[button] ?? 0) + 1;
    p.view.close();
  }
  for (const k of Object.keys(KEYS)) assert.ok(seen[k] > 4, `${k}: ${seen[k]}`);
});

test("SR57: a look at the daemon draws the panel when something it shows is different, only then, and whatever the answer leaves out", async (t) => {
  const SEED = 0x5457, c = chance(SEED), { rnd, int, pick } = c, seen = { same: 0, other: 0, less: 0 };
  clock(t, "2027-06-01T08:00:10");
  const now = { jobs: [anyJob("a", c), anyJob("b", c)], watches: [], damaged: [], launchAgent: { supported: true, installed: false, loaded: false }, saveError: undefined }, watch = (id) => ({ id, provider: "github", repo: "o/r", number: 7, title: "t", agent: { name: "Claude", terminal: "t1" }, on: true, why: "", error: "", note: "", warned: "", woke: null, lookedAt: 5 });
  let less = [];
  const but = (o) => { for (const k of less) delete o[k]; return JSON.parse(JSON.stringify(o)); };
  const p = await desk(t, (ep) => ep === "/watches" ? but({ watches: now.watches, damaged: now.damaged }) : ep === "/jobs" ? but({ jobs: now.jobs, launchAgent: now.launchAgent, saveError: now.saveError }) : { runs: [] });
  await p.calm();
  const change = {
    name: () => { pick(now.jobs).name = `task ${int(1e6)}`; }, on: () => { const j = pick(now.jobs); j.enabled = !j.enabled; }, running: () => { const j = pick(now.jobs); j.running = !j.running; },
    summary: () => { pick(now.jobs).lastSummary = `did ${int(1e6)}`; }, next: () => { const j = pick(now.jobs); j.nextRunAt = Date.now() + 6e7 + int(1e8); }, session: () => { pick(now.jobs).sessionId = `s${int(1e6)}x`; },
    more: () => { now.jobs.push(anyJob(`n${int(1e6)}`, c)); }, fewer: () => { if (now.jobs.length > 1) now.jobs.pop(); }, login: () => { now.launchAgent = { supported: true, installed: rnd() < 0.5, loaded: rnd() < 0.5 }; },
    disk: () => { now.saveError = pick([undefined, `full ${int(9)}`]); }, watch: () => { now.watches = now.watches.length ? [] : [watch("w1")]; }, news: () => { if (now.watches[0]) now.watches[0] = { ...watch("w1"), note: `n${int(1e6)}` }; }, broken: () => { now.damaged = now.damaged.length ? [] : [`/d/${int(1e6)}.json`]; },
  };
  for (let i = 0; i < 250; i++) {
    const kind = pick(["same", "other", "other", "less"]), did = [];
    if (kind !== "same") for (let n = 1 + int(2); n; n--) { const k = pick(Object.keys(change)); did.push(k); change[k](); }
    less = kind === "less" ? pick([["watches"], ["damaged"], ["watches", "damaged"], ["launchAgent"], ["watches", "launchAgent"]]) : [];
    const what = `seed ${SEED}, look ${i}: ${kind} ${did} without ${less}`, before = JSON.stringify(p.texts());
    ui.draws = 0;
    p.tick(); await p.calm();
    const draws = ui.draws, after = p.texts();
    if (JSON.stringify(after) !== before) assert.ok(draws > 0, `${what}: it shows something old`);
    if (kind === "same" && !less.length && i && seen.last === "full") assert.equal(draws, 0, `${what}: drawn for nothing`);
    assert.deepEqual([p.view.error, ...now.jobs.filter((j) => !after.includes(j.name))], [null], `${what}: every task is there`);
    for (const w of less.includes("watches") ? [] : now.watches) assert.ok(after.includes(w.note || "还没有新情况"), `${what}: and what is watched`);
    seen[kind]++; seen.last = less.length ? "less" : "full";
  }
});

test("SR58: whatever a look at the daemon runs into, there is one at a time and none while nobody sees it, the next one works, and the daemon's note is kept unless it is wrong", async (t) => {
  const SEED = 0x5458, { rnd, int, pick } = chance(SEED), seen = {};
  let now = "well", under = 0, most = 0, asked = 0;
  const free = [];
  const p = await desk(t, async (ep) => {
    asked++; under++; most = Math.max(most, under);
    try {
      if (now === "lost") throw new TypeError("fetch failed");
      if (now === "never") return await new Promise((r) => free.push(r)).then(() => ({}));
      if (now === "slow") await sleep(15);
      if (typeof now === "number") return Response.json({ error: `no ${now}` }, { status: now });
      if (now === "nonsense") return new Response("<html>");
      return ep === "/jobs" ? { jobs: [{ id: "a", name: "task a", agent: "shell", schedule: daily("09:00") }] } : {};
    } finally { under--; }
  }, { sleep: (ms) => new Promise((r) => { setTimeout(r, ms / 100).unref(); }) });
  noPrograms(t); // it starts none
  await p.calm();
  for (let i = 0; i < 55; i++) {
    now = pick(["well", "slow", "lost", "never", "never", "nonsense", 400, 401, 403, 404, 409, 500, 503]);
    const what = `seed ${SEED}, look ${i}: ${now}`;
    seen[now] = 1; p.put(); most = asked = 0; ui.visible = rnd() < 0.8;
    for (let n = 1 + int(4); n; n--) { p.tick(); await sleep(int(3)); }
    if (ui.visible) await until(`${what}: it gives up`, () => p.going.size === 1, 4000); else { await sleep(3); assert.equal(asked, 0, `${what}: nobody looks`); }
    assert.ok(most <= 1, `${what}: ${most} at a time`);
    if (ui.visible) assert.equal(fs.existsSync(p.state), now !== 401, `${what}: the daemon's note`);
    now = "well"; p.put(); ui.visible = true; free.splice(0).forEach((r) => r());
    await sleep(1);
    p.tick(); await p.calm();
    assert.deepEqual([p.view.jobs.map((j) => j.id), p.view.error], [["a"], null], `${what}: and then all is well`);
  }
  assert.ok(Object.keys(seen).length > 9);
});

test("SR59: with whatever colours a theme has, each colour the panel draws is one", async (t) => {
  const SEED = 0x5459, c = chance(SEED), { rnd, int, pick, some } = c, hex = (n) => `#${Array.from({ length: n }, () => pick([..."0123456789abcdefABCDEF"])).join("")}`;
  const p = await desk(t, (ep) => ep === "/jobs" ? { jobs: ["a", "b", "c"].map((id) => ({ ...anyJob(id, c), agent: pick(["claude", "codex", "antigravity", "pi", "shell"]), model: "m", reasoningEffort: "high" })), launchAgent: { supported: true, installed: true, loaded: true } } : { runs: [{ ts: 1, status: "ok", summary: "x" }] });
  await p.calm();
  for (let i = 0; i < 60; i++) {
    const theme = {};
    ui.theme = (k) => theme[k] ??= hex(rnd() < 0.5 ? 6 : 8);
    p.view.endForm(); p.view.confirmAction = null;
    for (const id of some(["sc-rn-del", "sc-new", "sc-sb-old"], 0.6)) p.view.render(p.cx).clicks[id]?.({}, p.cx);
    ui.colours = [];
    p.texts();
    assert.deepEqual([ui.colours.length > 20, ui.colours.filter((x) => !/^#([\da-f]{6}|[\da-f]{8})$/i.test(x))], [true, []], `seed ${SEED}, theme ${i}: ${JSON.stringify(theme)}`);
  }
  p.view.endForm();
});

test("SR60: the panel is drawn anew for a size or a choice that is another one, and not for the same", async (t) => {
  const SEED = 0x5460, c = chance(SEED), { rnd, int, pick } = c;
  const p = await desk(t, (ep) => ep === "/jobs" ? { jobs: [anyJob("a", c)] } : { runs: [] });
  await p.calm();
  const all = globalThis.localStorage.setItem;
  t.after(() => { globalThis.localStorage.setItem = all; });
  let size = null;
  for (let i = 0; i < 300; i++) {
    const kind = pick(["same", "hair", "none", "other", "all", "prj"]), last = size, wide = p.view.scope;
    ui.draws = 0;
    if (kind === "all" || kind === "prj") {
      p.click(`sc-sc-${kind}`, {});
      assert.equal(ui.draws > 0, (kind === "all" ? "all" : "project") !== wide, `seed ${SEED}, step ${i}: ${kind} when ${wide} was chosen`);
      continue;
    }
    const next = kind === "same" && last ? { ...last } : kind === "hair" && last ? { width: last.width + rnd() * 0.9 - 0.45, height: last.height + rnd() * 0.9 - 0.45 } : kind === "none" ? { width: 0, height: 0 } : { width: 300 + int(1200), height: 200 + int(900) };
    const before = p.view._renderedWide;
    p.click("on_size_change", next);
    const draws = ui.draws, what = `seed ${SEED}, step ${i}: ${JSON.stringify(last)} to ${JSON.stringify(next)}`;
    if (kind === "same" || kind === "hair") { if (last?.width) assert.equal(draws, 0, `${what}: the same is drawn again`); }
    if (kind === "other" && Math.abs(next.width - before) >= 1 && last?.width) assert.ok(draws > 0, `${what}: it is not drawn`);
    p.texts();
    // Out of sight a panel has no width. It keeps its last one, and does not jump when it is there again.
    if (kind === "none") { assert.equal(p.view._renderedWide, before > 0 ? before : p.view._renderedWide, `${what}: it is laid out for ${p.view._renderedWide}`); }
    size = next;
  }
});

test("SR61: a panel that is opened again shows the tasks at once, one that is closed asks and holds nothing any more, and a text that is cleared is gone and the field ready", async (t) => {
  const SEED = 0x5461;
  for (let i = 0; i < 25; i++) {
    const c = chance(SEED + i), { int, pick, text } = c, jobs = Array.from({ length: 1 + int(5) }, (_, n) => anyJob(`j${n}`, c)), what = `seed ${SEED + i}, ${jobs.length} tasks`;
    let asked = 0;
    const p = await desk(t, (ep) => { asked++; return ep === "/jobs" ? { jobs } : { runs: [] }; });
    await p.calm();
    // The text is in the field before the panel has heard of it, and the panel may have one that is not in the field any more.
    const typed = text(["ta", " ", "看", "x"], 4) || "t";
    for (const [field, clear, open] of [["edJobSearch", "sc-jq-clear", () => {}], ["edSessSearch", "sc-ss-clear", () => { p.click("sc-new", {}); p.click("sc-sb-old", {}); }]]) {
      open();
      p.view[field].set_value(typed); ui.focus = null;
      const { [clear]: press } = p.view.render(p.cx).clicks;
      assert.ok(press, `${what}, ${field}: "${typed}" can be cleared`);
      press({}, p.cx);
      assert.deepEqual([p.view[field].value(), ui.focus === p.view[field], p.view.render(p.cx).clicks[clear]], ["", true, undefined], `${what}, ${field}`);
    }
    p.view.endForm(); await p.calm();
    const other = await mount(t, { standalone: true }, { spawn() {} }); // before any answer
    const first = other.texts();
    for (const j of jobs) assert.ok(first.includes(j.name), `${what}: ${j.name} is there at once`);
    const fields = Object.entries(p.view).filter(([, v]) => typeof v?.release === "function" && typeof v.set_value === "function" && v.constructor.name === "Field");
    p.view.close(); asked = 0;
    p.tick(); await p.calm();
    assert.equal(asked, 0, `${what}: closed, it asks no more`);
    assert.ok(fields.length > 15);
    assert.deepEqual(fields.filter(([, v]) => !v.released).map(([k]) => k), [], `${what}: closed, it holds no field`);
    other.view.close();
  }
});

const noPrograms = (t) => { const { exec } = ui; delete globalThis[Symbol.for("herdr.nodeBin.v1")]; ui.exec = async () => ({ code: 1, stdout: "", stderr: "" }); t.after(() => { ui.exec = exec; }); };
/** Any task as the form can make it. */
function formJob(id, { rnd, int, pick, some }) {
  const two = (n) => String(n).padStart(2, "0"), at = () => `${two(int(24))}:${two(int(60))}`, list = (n, f) => [...new Set(Array.from({ length: n }, f))].sort(), days = some([0, 1, 2, 3, 4, 5, 6], 0.6), daysOfWeek = days.length ? days : [3];
  const schedule = {
    windows: () => ({ mode: "windows", daysOfWeek, windows: list(1 + int(3), () => { const h = int(22); return `${two(h)}:${two(int(60))}-${two(h + 1 + int(23 - h))}:${two(int(60))}`; }).map((w) => ({ start: w.slice(0, 5), end: w.slice(6) })), everyMinutes: 1 + int(90), extraTimes: list(int(3), at) }),
    times: () => ({ mode: "times", daysOfWeek, daysOfMonth: list(int(3), () => 1 + int(28)).sort((a, b) => a - b), times: list(1 + int(3), at) }),
    interval: () => ({ mode: "interval", everyMinutes: 1 + int(300), daysOfWeek }),
    once: () => ({ mode: "once", at: `2090-${two(1 + int(12))}-${two(1 + int(28))} ${at()}` }),
    cron: () => ({ mode: "cron", expr: `${int(60)} ${int(24)} * * ${1 + int(6)}` }),
  }[pick(["windows", "times", "interval", "once", "cron"])]();
  const agent = pick(["claude", "codex", "antigravity", "opencode", "pi", "shell"]), shell = agent === "shell";
  return {
    ...anyJob(id, { rnd, int, pick }), agent, model: shell ? "" : pick(["", "m-1"]), reasoningEffort: shell ? "" : pick(["", "high"]), schedule, sessionMode: pick(["single-session", "ephemeral", "live-terminal"]), sessionBindMode: pick(["new", "existing"]), sessionInitialized: rnd() < 0.5, sessionId: pick([null, `sess-${id}`]),
    yolo: rnd() < 0.5, overlapPolicy: pick(["skip", "queue"]), timeoutSec: 30 * (1 + int(2880)), missedRunGraceMinutes: int(1441), maxTurnsPerSession: int(50), prompt: pick(["do it", "line 1\nline 2", "看 $x"]), precheck: pick(["", "test -e x"]),
  };
}

test("SR62: a task opened in the form and saved is the same task, only a conversation that exists is shown as chosen, and what could never run is refused before anything is sent", async (t) => {
  const SEED = 0x5462, seen = { same: 0, past: 0, none: 0 };
  noPrograms(t);
  for (let i = 0; i < 120; i++) {
    const c = chance(SEED + i), { rnd, int, pick } = c, job = formJob("a", c), sent = [], kind = pick(Object.keys(seen)), what = `seed ${SEED + i}, ${kind}: ${JSON.stringify(job)}`;
    if (job.sessionBindMode === "existing") job.sessionId = "sess-a";
    const p = await desk(t, (ep, body) => ep === "/jobs" ? { jobs: [job] } : ep === "/jobs/save" ? (sent.push(body), { job: body }) : { runs: [] });
    await p.calm();
    p.click("sc-rn-edit", {});
    const { draft } = p.view, has = job.sessionId && (job.sessionBindMode === "existing" || job.sessionInitialized);
    assert.equal(draft.sessionBindMode === "existing", Boolean(has), `${what}: the conversation`);
    ui.notes.length = 0;
    if (kind === "same") {
      p.click("sc-ed-save", {}); await p.calm();
      assert.equal(sent.length, 1, `${what}: ${JSON.stringify(ui.notes)}`);
      const { sessionBindMode, sessionId, ...body } = sent[0];
      assert.deepEqual([sessionBindMode, sessionId], [undefined, undefined], `${what}: a run may have changed its conversation meanwhile`);
      assert.deepEqual(body, Object.fromEntries(Object.keys(body).map((k) => [k, job[k]])), what);
    } else {
      p.view.edPrompt.set_value("typed just now");
      if (kind === "past") { p.click("sc-m-one", {}); const at = new Date(Date.now() - 61000 - int(1e9)), two = (n) => String(n).padStart(2, "0"); p.view.edOnce.set_value(`${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`); }
      else {
        if (draft.agent === "shell") p.click("sc-ag-pi", {});
        p.click("sc-sm-single-session", {}); p.click("sc-sb-new", {}); p.click("sc-sb-old", {});
      }
      p.click("sc-ed-save", {}); await p.calm();
      assert.deepEqual([sent.length, ui.notes.map((n) => n.level), p.view.edPrompt.value()], [0, ["warning"], "typed just now"], what);
    }
    seen[kind]++;
    p.view.endForm(); p.view.close();
  }
  for (const [k, n] of Object.entries(seen)) assert.ok(n > 20, `${k}: ${n}`);
});

test("SR63: what was typed into the task form is in the form, in the task or waits for the next form, whatever is clicked or closed, until the person drops it", async (t) => {
  const SEED = 0x5463, seen = {};
  noPrograms(t);
  for (let round = 0; round < 40; round++) {
    const c = chance(SEED + round), { rnd, int, pick } = c, log = [];
    let jobs = ["a", "b"].map((id) => formJob(id, c)), typed = {}, fails = false, n = 0;
    let p = await desk(t, async (ep, body) => {
      if (ep === "/jobs") return { jobs };
      if (ep !== "/jobs/save") return { runs: [] };
      await sleep(1);
      if (fails) return Response.json({ error: "disk full" }, { status: 500 });
      jobs = [...jobs.filter((j) => j.id !== body.id), { ...jobs.find((j) => j.id === body.id), ...body }];
      return { job: { id: body.id } };
    });
    await p.calm();
    const { cx } = p;
    for (let i = 0; i < 25; i++) {
      const at = p.view.render(cx).clicks, asks = Boolean(at["leave-drop"]), act = asks ? pick(["leave-drop", "leave-save", "leave-stay", "enter", "escape", "close"]) : pick(["type", "type", "type", "a", "b", "sc-new", "sc-ed-cancel", "sc-rn-edit", "escape", "sc-ed-save", "poll", "close"]);
      const clean = p.view.view === "edit" && !p.view.unsaved();
      fails = rnd() < 0.3; log.push(fails ? `${act} (disk full)` : act); seen[act] = (seen[act] ?? 0) + 1;
      if (act === "type") { if (p.view.view === "edit") { const f = pick(["edName", "edPrompt", "edPrecheck", "edCwd"]); typed[f] = `typed${round}x${n++}.`; p.view[f].set_value(typed[f]); if (rnd() < 0.3) p.click("sc-ed-save", {}); } }
      else if (act === "a" || act === "b") p.click("sc-jobs-vlist", act);
      else if (act === "enter" || act === "escape") at.on_key_down({ key: act }, cx);
      else if (act === "poll") p.tick();
      else if (act === "close") { p.view.close(); p = { ...p, ...await mount(t, { standalone: true }, cx) }; p.texts(); p.calm = async () => { for (const end = performance.now() + 5000; p.going.size > 1 + log.filter((x) => x.startsWith("close")).length;) { if (performance.now() > end) assert.fail("no rest"); await sleep(1); } }; }
      else at[act]?.({}, cx);
      if (act === "leave-drop") typed = {};
      await p.calm(); p.texts(); await p.calm();
      const what = `seed ${SEED + round}: ${log.join(", ")}`, form = p.view.view === "edit" ? p.view.formFields().map((f) => f.value()).join("\n") : "";
      const there = `${form}\n${JSON.stringify(ui.shared["scheduler.drafts"] ?? [])}\n${JSON.stringify(jobs)}`;
      for (const [f, x] of Object.entries(typed)) assert.ok(there.includes(x), `${what}: "${x}" from ${f} is lost`);
      if (p.view.view !== "edit" && !ui.shared["scheduler.drafts"]?.length) typed = {}; // saved
      if (clean && act !== "type") assert.equal(p.view.render(cx).clicks["leave-drop"], undefined, `${what}: it asks although nothing was typed`);
    }
    typed = {}; p.view.endForm(); p.view.close();
  }
  for (const [k, count] of Object.entries(seen)) assert.ok(count > 5, `${k}: ${count}`);
});

test("SR64: the current project has the tasks of its folder, of those inside it and around it, however they are written, and a conversation opens in the space nearest to it", async (t) => {
  const SEED = 0x5464, seen = { root: 0, shown: 0, not: 0, near: 0, far: 0 };
  noPrograms(t);
  for (let i = 0; i < 150; i++) {
    const c = chance(SEED + i), { rnd, int, pick } = c, windows = rnd() < 0.5;
    // A folder is a list of names below a root. It may be written with either slash and with one at its end.
    const folder = () => [windows ? pick(["C:", "D:"]) : "", ...Array.from({ length: int(4) }, () => pick(["a", "ab", "b"]))];
    const write = (f) => { const sep = windows ? pick(["\\", "/"]) : "/"; return f.length === 1 ? f[0] + sep : f.join(sep) + (rnd() < 0.3 ? sep : ""); }, read = (s) => { const f = s.replaceAll("\\", "/").split("/"); while (f.length > 1 && !f.at(-1)) f.pop(); return f; };
    const within = (f, g) => g.every((x, k) => f[k] === x), same = (f, g) => f.length === g.length && within(f, g);
    const spaces = Array.from({ length: 1 + int(3) }, (_, n) => { const f = folder(); return { id: `s${n}`, f, folder: write(f), active: n === 0, tabs: [] }; });
    const jobs = Array.from({ length: 1 + int(5) }, (_, n) => { const f = folder(); return { ...anyJob(`j${n}`, c), agent: "codex", lastStatus: null, f, cwd: write(f) }; });
    const p = await desk(t, (ep) => ep === "/jobs" ? { jobs } : { runs: [] }), what = `seed ${SEED + i}: ${JSON.stringify([spaces.map((s) => s.folder), jobs.map((j) => j.cwd)])}`;
    ui.spaces = spaces; ui.platform = windows ? "windows" : "macos";
    await p.calm();
    p.click("sc-sc-prj", {});
    const here = spaces[0].f, shown = p.view.filteredJobs().map((j) => j.id), want = jobs.filter((j) => within(j.f, here) || within(here, j.f)).map((j) => j.id);
    assert.deepEqual(shown, want, what);
    seen.shown += want.length; seen.not += jobs.length - want.length;
    p.click("sc-sc-all", {});
    const job = pick(jobs), near = spaces.filter((s) => within(job.f, s.f)).sort((a, b) => b.f.length - a.f.length)[0];
    p.click("sc-jobs-vlist", job.id); await p.calm();
    ui.ran.length = 0;
    p.click("sc-rn-open", {}); await p.calm();
    const [cmd, o] = ui.ran.at(-1);
    assert.deepEqual([cmd, o.space, same(read(o.folder), job.f), o.folder.length > 2 || !windows], ["tab.new", (near ?? spaces[0]).id, true, true], `${what}: ${job.cwd} opens in ${JSON.stringify(o)}`);
    seen[near ? "near" : "far"]++; if (job.f.length === 1 || here.length === 1) seen.root++;
    p.view.close();
  }
  for (const [k, n] of Object.entries(seen)) assert.ok(n > 15, `${k}: ${n}`);
});

test("SR65: the part of the scheduler that is always there starts the daemon when a task is on or a pull request is watched, and only then, and the open panel says what waits for Herdr after a reboot", async (t) => {
  const SEED = 0x5465, layout = JSON.parse(fs.readFileSync(new URL("../overlay/layouts/herdr-powertools.json", import.meta.url), "utf8")), always = [];
  (function walk(n) { if (n?.content?.mod === "scheduler" && n.size?.px === 0) always.push(n.content.props ?? {}); for (const x of Object.values(n ?? {})) if (x && typeof x === "object") walk(x); })(layout);
  assert.equal(always.length, 1);
  noPrograms(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (let i = 0; i < 120; i++) {
    const c = chance(SEED + i), { rnd, int, pick } = c, app = fs.mkdtempSync(path.join(os.tmpdir(), "sched-svc-")), dir = path.join(app, "data/scheduler"), boots = [];
    t.after(() => fs.rmSync(app, { recursive: true, force: true }));
    const jobs = Array.from({ length: int(4) }, (_, n) => ({ ...anyJob(`j${n}`, c), enabled: pick([true, false, false, undefined]) })), watches = Array.from({ length: pick([0, 0, 1, 2]) }, (_, n) => ({ id: `w${n}`, provider: "github", repo: "o/r", number: 1, title: "t", agent: { name: "Claude" }, on: rnd() < 0.6, why: "", lookedAt: 5 })), file = pick(["there", "there", "there", "missing", "broken"]);
    fs.mkdirSync(dir, { recursive: true });
    if (file !== "missing") fs.writeFileSync(path.join(dir, "jobs.json"), file === "broken" ? pick(["", "{", "[]", "null"]) : JSON.stringify({ v: 1, jobs }));
    if (watches.length || rnd() < 0.5) fs.mkdirSync(path.join(dir, "watches"));
    for (const w of watches) fs.writeFileSync(path.join(dir, "watches", `${w.id}.json`), JSON.stringify(w));
    const what = `seed ${SEED + i}: ${JSON.stringify([file, jobs.map((j) => j.enabled), watches.map((w) => w.on)])}`, on = file === "there" && jobs.some((j) => j.enabled !== false);
    ui.appHome = app; now += 60000;
    ui.exec = async (cmd, args) => { if (args.includes("sched-boot")) boots.push(args); return { code: 0, stdout: process.execPath, stderr: "" }; };
    const work = [], p = await mount(t, always[0], { sleep: async (ms) => { now += ms; }, begun: (w) => work.push(w) });
    await work[0];
    assert.deepEqual([p.texts(), boots.length], [[], on || watches.length ? 1 : 0], what);
    p.view.close();

    const la = { supported: true, installed: rnd() < 0.5, loaded: rnd() < 0.7 }, open = await mount(t, { standalone: true }, { spawn() {} });
    Object.assign(open.view, { jobs: jobs.map((j) => ({ ...j, enabled: j.enabled !== false })), watches, launchAgent: la });
    const tasks = jobs.some((j) => j.enabled !== false), waits = tasks || watches.some((w) => w.on), said = open.texts().filter((x) => x.includes("电脑重启后"));
    assert.deepEqual(said, waits && !(la.installed && la.loaded) ? [`电脑重启后，要先打开 Herdr，${tasks ? "任务才会执行" : "才会接着盯"}`] : [], `${what}, ${JSON.stringify(la)}`);
    open.view.close();
  }
});

test("SR66: a daemon that needs up to 20 s to start is waited for without an error, and one that never does is said and not started over and over, also when the clock is set back", async (t) => {
  const SEED = 0x5466, seen = { comes: 0, never: 0 };
  let now = Date.now(), sleepers = [];
  t.mock.method(Date, "now", () => now);
  const later = (ms) => new Promise((done) => { sleepers.push({ at: now + ms, ms, done }); });
  noPrograms(t);
  for (let i = 0; i < 40; i++) {
    const { rnd, int, pick } = chance(SEED + i), never = rnd() < 0.4, takes = never ? Infinity : int(19000), boots = [], what = `seed ${SEED + i}: it takes ${takes} ms`, errors = new Set();
    now += pick([1e6, -1e6]); sleepers = [];
    ui.exec = async (cmd, args) => { if (args.includes("sched-boot")) boots.push(now); return { code: 0, stdout: process.execPath, stderr: "" }; };
    const p = await desk(t, (ep) => ep === "/jobs" ? { jobs: [{ id: "a", name: "nightly", agent: "shell", enabled: true, schedule: daily("09:00") }] } : { runs: [] }, { sleep: later }), said = globalThis.fetch;
    globalThis.fetch = async (...a) => { if (!(now >= boots[0] + takes)) throw new TypeError("fetch failed"); return said(...a); };
    // Meanwhile the panel looks every 5 s, and the person presses things.
    const end = now + 70000; let look = now + 5000, press = now + int(9000);
    while (now < end) {
      // The clock goes on when the panel is done or naps between two looks, however long the disk takes.
      for (const stuck = performance.now() + 5000; p.view._refreshing && !sleepers.some((s) => s.ms < 1000);) { assert.ok(performance.now() < stuck, `${what}: the panel does not nap`); await new Promise((r) => { setImmediate(r); }); }
      errors.add(p.view.error);
      sleepers.sort((a, b) => a.at - b.at);
      const next = Math.min(sleepers[0]?.at ?? Infinity, look, press, end);
      now = next;
      if (next === look) { look += 5000; p.tick(); } else if (next === press) { press += 1000 + int(15000); p.view.refresh(p.cx); } else if (sleepers[0]?.at === next) sleepers.shift().done();
    }
    if (never) {
      assert.ok(boots.length >= 2 && [...errors].some(Boolean), `${what}: it is said, and tried again`);
      for (let k = 1; k < boots.length; k++) assert.ok(boots[k] - boots[k - 1] >= 23000, `${what}: started again after ${boots[k] - boots[k - 1]} ms`);
    } else assert.deepEqual([boots.length, [...errors], p.view.jobs.map((j) => j.name)], [1, [null], ["nightly"]], what);
    seen[never ? "never" : "comes"]++;
    p.view.close();
    // It ends whole, or the next one waits for its start.
    for (const stuck = performance.now() + 5000; p.view._refreshing && performance.now() < stuck;) { now += 1000; sleepers.splice(0).forEach((s) => s.done()); await new Promise((r) => { setImmediate(r); }); }
  }
  assert.ok(seen.comes > 8 && seen.never > 8);
});

test("SR67: the command line tool, too, waits for a daemon that is slow to start", { skip: NO_SH }, async (t) => {
  const SEED = 0x5467, { int } = chance(SEED), dir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-cli-slow-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Its clock goes 5 times as fast. The daemon has the real one.
  const slow = path.join(dir, "slow.mjs");
  fs.writeFileSync(slow, `if (process.argv[1]?.endsWith("scheduler-daemon.mjs")) await new Promise((r) => setTimeout(r, Number(process.env.SLOW) / 5));
    else { const { setTimeout: later } = globalThis, { now } = Date, from = now(); globalThis.setTimeout = (fn, ms, ...a) => later(fn, ms / 5, ...a); Date.now = () => from + (now() - from) * 5; }`);
  await Promise.all([0, 4000, 9000].map(async (base, i) => {
    const takes = base + int(1000), app = path.join(dir, String(i)), state = path.join(app, "data/scheduler/daemon.json");
    fs.mkdirSync(path.dirname(state), { recursive: true });
    fs.writeFileSync(path.join(app, "data/scheduler/jobs.json"), JSON.stringify({ v: 1, jobs: [{ id: "a", name: `nightly ${i}`, agent: "shell", prompt: "true", enabled: false, schedule: never }] }));
    const r = await new Promise((done) => { execFile(process.execPath, [path.join(path.dirname(DAEMON), "sched-cli.mjs"), "list"], { env: { ...process.env, HERDR_APP_HOME: app, NODE_OPTIONS: `--import ${slow}`, SLOW: String(takes) } }, (_e, stdout, stderr) => done({ stdout, stderr })); });
    const pid = await until("the daemon is there in the end", () => { try { return JSON.parse(fs.readFileSync(state, "utf8")).pid; } catch { return 0; } });
    process.kill(pid); await until("it ends", () => !alive(pid));
    assert.equal(JSON.parse(r.stdout || "{}").jobs?.[0].name, `nightly ${i}`, `seed ${SEED}, ${takes} ms: ${r.stderr}`);
  }));
});

test("SR68: whatever the folder of Herdr is called, the panel starts the daemon there and goes on while it runs", { skip: NO_SH }, async (t) => {
  const SEED = 0x5468, c = chance(SEED), dir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-odd-")), kids = [];
  t.after(() => { for (const pid of kids) try { process.kill(pid); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 5; i++) {
    const app = path.join(dir, `${i}${c.text([" ", "'", '"', "$HOME", "`id`", "看", ";", "a"], 6)}`), what = `seed ${SEED}, case ${i}: ${JSON.stringify(app)}`, script = path.join(app, "mods/scheduler/scheduler-daemon.mjs");
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, `import http from "node:http"; import fs from "node:fs";
      const s = http.createServer((q, r) => r.end(JSON.stringify(q.url === "/jobs" ? { jobs: [{ id: "a", name: process.argv[3], agent: "shell", schedule: { mode: "interval", everyMinutes: 5 } }] } : {})));
      s.listen(0, "127.0.0.1", () => fs.writeFileSync(process.argv[2], JSON.stringify({ v: 1, pid: process.pid, port: s.address().port, token: "t" }))); setTimeout(() => process.exit(), 20000);`);
    ui.appHome = app;
    const { view, texts } = await mount(t, { standalone: true });
    const state = path.join(app, "data/scheduler/daemon.json");
    kids.push(JSON.parse(await until(`${what}: it is started`, () => { try { return fs.readFileSync(state, "utf8"); } catch { return ""; } })).pid);
    await until(`${what}: the panel goes on: ${view.error}`, () => texts().includes(path.join(app, "data/scheduler")), 4000);
    view.close();
  }
});

test("SR69: a model picked in a menu goes to the form that opened this menu last, and to no other", async (t) => {
  const SEED = 0x5469, { rnd, int, pick } = chance(SEED), seen = { last: 0, old: 0 };
  noPrograms(t);
  const p = await desk(t, (ep) => ep === "/jobs" ? { jobs: [] } : { runs: [] }), forms = [p, await mount(t, { standalone: true }, p.cx), await mount(t, { standalone: true }, p.cx)], last = new Map(), menus = [];
  const rest = async () => { for (let i = 0; i < 6; i++) await sleep(1); };
  await rest();
  for (const f of forms) f.click("sc-new", {});
  await rest();
  for (let i = 0; i < 120; i++) {
    const f = pick(forms);
    if (!menus.length || rnd() < 0.5) { f.click("sc-choose-model", {}); last.set(f, ui.overlay.props.modelMenu); menus.push(ui.overlay.props.modelMenu); continue; }
    const menu = rnd() < 0.7 ? pick([...last.values()]) : pick(menus), to = forms.find((x) => last.get(x) === menu), model = `m${i}`;
    ui.shared["scheduler.modelPick"] = { nonce: menu.nonce, tool: "codex", model, id: "", at: Date.now() };
    for (const x of forms.toSorted(() => rnd() - 0.5)) { x.texts(); if (rnd() < 0.5) await sleep(1); }
    await rest();
    assert.deepEqual(forms.map((x) => x.view.draft.model === model), forms.map((x) => x === to), `seed ${SEED}, step ${i}: menu ${menu.nonce}`);
    seen[to ? "last" : "old"]++;
    ui.shared["scheduler.modelPick"] = null;
  }
  for (const f of forms) f.view.endForm();
  assert.ok(seen.last > 20 && seen.old > 5, JSON.stringify(seen));
});

test("SR70: a command that goes wrong is one command: the panel hears the next ones", async (t) => {
  const SEED = 0x5470, { rnd, pick } = chance(SEED), log = [];
  noPrograms(t);
  let asked = 0;
  const p = await desk(t, (ep) => { if (ep === "/jobs") asked++; return ep === "/jobs" ? { jobs: [] } : { runs: [] }; });
  await p.calm();
  for (let i = 0; i < 60; i++) {
    const cmd = pick(["new", "new", "refresh", "what?"]), fails = cmd === "new" && rnd() < 0.5;
    p.view.endForm(); asked = 0;
    ui.spacesFail = fails ? () => { throw new Error("no answer from the window"); } : null;
    log.push(fails ? `${cmd} (fails)` : cmd);
    ui.command(cmd); await sleep(1); ui.spacesFail = null; await p.calm();
    assert.deepEqual([p.view.view === "edit", asked > 0], [cmd === "new" && !fails, cmd === "refresh"], `seed ${SEED}: ${log.slice(-4).join(", ")}`);
  }
  p.view.endForm();
});

test("SR71: wherever hopback is installed, the form offers the conversations it knows, of the agent that is chosen", async (t) => {
  const SEED = 0x5471, at = ["/opt/homebrew/bin/hb", "/usr/local/bin/hb", path.join(HOME, ".cargo/bin/hb"), path.join(HOME, ".local/bin/hb"), "hb"];
  noPrograms(t);
  for (let i = 0; i < 40; i++) {
    const { rnd, int, pick } = chance(SEED + i), where = pick(at), sessions = Array.from({ length: 1 + int(9) }, (_, n) => ({ id: `id${n}`, title: `talk ${n}`, agent: pick(["claude", "claude-code", "codex", "agy", "pi"]), cwd: "/w" }));
    // As the real one does, it takes a word that is no option for a text to look for.
    ui.exec = async (cmd, args) => cmd !== where ? { code: 127, stdout: "", stderr: "" } : { code: 0, stdout: args[0] === "--version" ? "hb 1" : JSON.stringify(args.some((x, k) => !x.startsWith("-") && args[k - 1] !== "--limit") ? [] : rnd() < 0.5 ? sessions : { sessions }), stderr: "" };
    const p = await desk(t, (ep) => ep === "/jobs" ? { jobs: [] } : { runs: [] });
    await p.calm();
    p.click("sc-new", {}); await p.calm(); p.click("sc-sb-old", {});
    for (const [agent, names] of [["claude", ["claude", "claude-code"]], ["codex", ["codex"]], ["antigravity", ["agy"]], ["pi", ["pi"]]]) {
      p.click(`sc-ag-${agent}`, {});
      assert.deepEqual(p.texts().filter((x) => /^talk \d$/.test(x)), sessions.filter((s) => names.includes(s.agent)).map((s) => s.title), `seed ${SEED + i}, ${where}: ${agent}`);
    }
    p.view.endForm(); p.view.close();
  }
});
