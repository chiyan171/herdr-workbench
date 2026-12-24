// Scheduled tasks run when they should, once, can be stopped, and touch no program that is not theirs.
// The real daemon with real shell commands; only the clock is set where a test needs another time.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// The daemon looks for its login item in the home folder. It must not find the one of the person who runs the tests.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sched-home-"));
process.env.HOME = process.env.USERPROFILE = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
// Stands in for `hc`, with a file per terminal that says what `hc get` says. Like the real one it takes a text that begins
// with "-" for an option unless "--" comes first, types with --if only at that status, and gives no name twice.
// What is typed goes into <terminal>.typed. <terminal>.now is what the terminal turns into right after a look at it.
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
  printf '%s\\n' "$2" >> "$1.typed" ;;
esac
`, { mode: 0o755 });
process.env.PATH = `${path.join(HOME, "bin")}${path.delimiter}${process.env.PATH}`;
const DAEMON = fileURLToPath(new URL("../overlay/mods/scheduler/scheduler-daemon.mjs", import.meta.url));
const { createSchedulerDaemon } = await import("../overlay/mods/scheduler/scheduler-daemon.mjs");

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
    async open() { b.daemon = await createSchedulerDaemon({ stateFile, dataRoot: dir, disableTick: true }); },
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
  assert.deepEqual([typed("t4"), res.status, res.addr], ["", "error", "t4"], "one that waits for an answer keeps its question");
  assert.equal((await run("t5", at("working"))).status, "ok");
  assert.equal(typed("t5"), "for t5\n");
  // An agent that never says how it is works as before, as long as it is the terminal's own program.
  res = await run("t6", { state: "live", argv: ["opencode"], reported: false, status: null }, { agent: "opencode" });
  assert.deepEqual([typed("t6"), res.status, res.addr], ["for t6\n", "ok", "t6"]);
});

// The panel's code runs whole, on elements that only keep their texts, with the real shell behind `exec`.
const ui = globalThis.__sched = { props: {}, exec: (cmd, args) => new Promise((r) => execFile(cmd, args, (e, stdout, stderr) => r({ code: e ? 1 : 0, stdout, stderr }))) };
const stubs = {
  kit: `const el = () => new Proxy({ texts: [] }, { get: (o, k, me) => k in o ? o[k] : (...a) => {
      if (k === "when") return a[0] ? a[1](me) : me;
      if (k === "child") o.texts.push(...(typeof a[0] === "string" ? [a[0]] : a[0]?.texts ?? []));
      return me;
    } });
    class Field { value() { return ""; } set_value() {} on() {} release() {} }
    export class View {}
    export const div = el, svg = el, v_flex = el, h_flex = el, v_virtual_list = el, Input = { new: el }, Textarea = Input, Scrollbar = { vertical: el };
    export const InputState = { new: () => new Field() }, TextareaState = InputState, VirtualListScrollHandle = InputState, ScrollHandle = InputState;`,
  herdr: `const ui = globalThis.__sched, none = () => null, list = () => [];
    export const appHome = () => ui.appHome, home = () => ${JSON.stringify(HOME)}, checking = () => false, settings = () => ({}), props = () => ui.props;
    export const window = () => ({ platform: "macos", visible: true }), theme = () => new Proxy({}, { get: () => "#112233" });
    export const focused = none, shared = none, setShared = none, notify = none, openOverlay = none, closeOverlay = none, run = none, panes = list, spaces = list, terminals = list, keys = list;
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
  return { view, texts: () => view.render(cx).texts, tick: () => timers.forEach((fn) => fn()) };
}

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

test("SR14: an update replaces the running daemon, or it would keep the old code until the next reboot", () => {
  const install = fs.readFileSync(new URL("../install.sh", import.meta.url), "utf8");
  assert.match(install, /kickstart -k "gui\/\$\(id -u\)\/com\.herdr\.scheduler"[^\n]*\n\s*else\n[^\n]*\n\s*pkill -f "\$TARGET\/mods\/scheduler\/scheduler-daemon\.mjs"/);
});
