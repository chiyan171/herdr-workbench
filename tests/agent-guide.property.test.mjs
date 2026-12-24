// The guide for agents: what it puts in the person's own folders, what it leaves alone, and what a task that an agent makes may do.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { guideFiles } from "../overlay/mods/powertools-settings/agent-guide.mjs";
import { validateSchedule } from "../overlay/mods/scheduler/schedule-engine.js";

const repo = path.resolve(import.meta.dirname, "..");
const MOD = path.join(repo, "overlay/mods/powertools-settings");
const roots = [];
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }); });

/** A person's home with an app folder in it. */
function person() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "guide-")), app = path.join(home, ".config/herdr-app");
  roots.push(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData/Roaming"), HERDR_APP_HOME: app };
  const files = Object.keys(guideFiles({ home, env }));
  return {
    home, app, env, files, [Symbol.toPrimitive]: () => home,
    node: (script, args, more = {}) => spawnSync(process.execPath, [script, ...args], { env, cwd: home, encoding: "utf8", ...more }),
    guide(verb, script = path.join(MOD, "agent-guide.mjs")) {
      const r = this.node(script, [verb, app]);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    },
    there: () => files.filter((f) => fs.existsSync(f)),
    put(file, text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); },
  };
}

test("AG1: it comes only when asked, never over a file of the person's, and goes without a trace", () => {
  const p = person();
  for (const verb of ["status", "refresh", "off"]) assert.equal(p.guide(verb).on, false);
  assert.deepEqual(fs.readdirSync(p.home), [], "nothing before it is asked for");

  const [claude, agents, reviewer, implementer] = p.files;
  p.put(reviewer, "my own reviewer");
  const states = (res) => res.files.map((f) => f.state);
  assert.deepEqual(states(p.guide("on")), ["ours", "ours", "theirs", "ours"]);
  assert.equal(fs.readFileSync(reviewer, "utf8"), "my own reviewer");
  assert.match(fs.readFileSync(claude, "utf8"), /^---\nname: herdr-workbench\ndescription: .+\n---\n/);
  assert.ok(fs.readFileSync(agents, "utf8").includes(path.join(p.app, "mods/scheduler/sched-cli.mjs")), "it names the tool where it is");
  for (const [, cli] of fs.readFileSync(agents, "utf8").matchAll(/^node "(.*?)"/gm)) assert.ok(fs.existsSync(path.join(repo, "overlay", path.relative(p.app, cli))), cli);
  assert.deepEqual(states(p.guide("on")), ["ours", "ours", "theirs", "ours"], "twice is as once");

  fs.appendFileSync(agents, "my own note");
  fs.writeFileSync(path.join(path.dirname(claude), "extra.md"), "mine");
  p.guide("on");
  assert.ok(fs.readFileSync(agents, "utf8").endsWith("my own note"));
  assert.deepEqual(p.guide("off").files.map((f) => f.state), ["removed", "theirs", "removed"]);
  assert.deepEqual(p.there(), [agents, reviewer]);
  assert.ok(fs.existsSync(path.join(path.dirname(claude), "extra.md")));
  assert.equal(p.guide("status").on, false);
  assert.ok(!fs.existsSync(implementer));
});

test("AG1b: one skills folder that is a link to the other holds the guide once, and lets go of it", () => {
  const p = person();
  fs.mkdirSync(path.join(p.home, ".agents/skills"), { recursive: true });
  fs.mkdirSync(path.join(p.home, ".claude"));
  fs.symlinkSync(path.join(p.home, ".agents/skills"), path.join(p.home, ".claude/skills"), "junction");
  assert.deepEqual(p.guide("on").files.map((f) => f.state), ["ours", "ours", "ours", "ours"]);
  p.guide("off");
  assert.deepEqual([p.there(), fs.readdirSync(path.join(p.home, ".agents/skills"))], [[], []]);
});

test("AG2: an update renews what is still ours and brings back nothing that was deleted", () => {
  const p = person();
  // The version before: its texts differ.
  const old = path.join(p.home, "old");
  fs.cpSync(MOD, old, { recursive: true });
  for (const name of fs.readdirSync(path.join(old, "agent-guide"))) fs.appendFileSync(path.join(old, "agent-guide", name), "\nold text\n");
  p.guide("on", path.join(old, "agent-guide.mjs"));
  const [claude, agents, reviewer] = p.files;
  assert.match(fs.readFileSync(claude, "utf8"), /old text/);
  fs.unlinkSync(reviewer);
  fs.appendFileSync(agents, "mine");
  p.guide("refresh");
  assert.doesNotMatch(fs.readFileSync(claude, "utf8"), /old text/);
  assert.match(fs.readFileSync(agents, "utf8"), /old text\nmine$/);
  assert.ok(!fs.existsSync(reviewer));
  p.guide("off");
  assert.deepEqual(p.there(), [agents]);
});

test("AG3: on Windows the roles go where herdr-core reads its settings", () => {
  const files = Object.keys(guideFiles({ home: "C:\\Users\\me", platform: "win32", env: { APPDATA: "C:\\Users\\me\\AppData\\Roaming" } }));
  assert.deepEqual(files, [
    "C:\\Users\\me\\.claude\\skills\\herdr-workbench\\SKILL.md", "C:\\Users\\me\\.agents\\skills\\herdr-workbench\\SKILL.md",
    "C:\\Users\\me\\AppData\\Roaming\\herdr-core\\templates\\reviewer.md", "C:\\Users\\me\\AppData\\Roaming\\herdr-core\\templates\\implementer.md",
  ]);
});

const works = (bin) => spawnSync(bin, ["-NoProfile", "-Command", "exit 0"], { windowsHide: true }).status === 0;
const shell = process.platform === "win32" ? "powershell.exe" : "pwsh";
const windows = process.platform === "win32";
const ps1 = ["-NoProfile", ...(windows ? ["-ExecutionPolicy", "Bypass"] : []), "-File", path.join(repo, "install.ps1"), "-Target"];
const overlay = path.join(repo, "scripts/install-overlay.mjs"), sh = [path.join(repo, "install.sh"), "--skip-tests", "--target"];
for (const [how, skip, bin, install, guide, uninstall] of [
  ["install-overlay.mjs", false, process.execPath, (app) => [overlay, "install", app], (app) => [overlay, "install", app, "--agent-guide"], (app) => [overlay, "uninstall", app]],
  ["install.ps1", !works(shell) && "no PowerShell here", shell, (app) => [...ps1, app], (app) => [...ps1, app, "-AgentGuide"], (app) => [...ps1, app, "-Uninstall"]],
  ["install.sh", windows, "bash", (app) => [...sh, app], (app) => [...sh, app, "--agent-guide"], (app) => [...sh, app, "--uninstall"]],
]) {
  test(`AG4: ${how} adds the guide only with the option, keeps it through an update, and takes it along when it goes`, { skip }, () => {
    const p = person();
    for (const [args, there] of [[install, []], [guide, p.files], [install, p.files], [uninstall, []]]) {
      const r = spawnSync(bin, args(p.app), { env: { ...p.env, HERDR_SKIP_CHECK: "1" }, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(p.there(), there);
    }
  });
}

// The command line tool as an agent uses it, with the real daemon.
function agent(t) {
  const p = person(), CLI = path.join(repo, "overlay/mods/scheduler/sched-cli.mjs");
  const state = () => JSON.parse(fs.readFileSync(path.join(p.app, "data/scheduler/daemon.json"), "utf8"));
  t.after(() => { try { process.kill(state().pid); } catch {} });
  return {
    ...p,
    cli(args, input) {
      const r = p.node(CLI, args, { input: typeof input === "object" ? JSON.stringify(input) : input ?? "" });
      return r.status === 0 ? JSON.parse(r.stdout) : { failed: r.stderr };
    },
    // What the panel does.
    async panel(ep, body) {
      const st = state();
      return (await fetch(`http://127.0.0.1:${st.port}${ep}`, { method: "POST", headers: { "x-sched-token": st.token }, body: JSON.stringify(body) })).json();
    },
  };
}
const schedule = { mode: "times", times: ["09:00"], daysOfWeek: [1] };

test("AG5: a task that makes no sense is refused with a reason, and nothing is saved", (t) => {
  const { cli, home } = agent(t);
  const good = { name: "n", prompt: "p", schedule };
  for (const [task, why] of [
    ["{", /JSON/], ["[]", /JSON/], ["", /JSON/],
    [{ ...good, schedule: undefined }, /调度规则/], [{ ...good, prompt: " " }, /Prompt/], [{ ...good, schedule: { mode: "times", times: ["25:00"], daysOfWeek: [1] } }, /25:00/],
    [{ ...good, agent: "gpt" }, /agent.*claude/], [{ ...good, sessionMode: "x" }, /sessionMode/], [{ ...good, timeoutSec: "soon" }, /timeoutSec/],
    [{ ...good, cwd: path.join(home, "gone") }, /cwd/], [{ ...good, cwd: "." }, /cwd/], [{ ...good, shedule: 1 }, /shedule/],
    [{ ...good, yolo: true }, /用户/],
  ]) assert.match(cli(["save"], task).failed ?? "saved", why, JSON.stringify(task));
  assert.deepEqual(cli(["list"]).jobs, []);
  const { job } = cli(["save"], good);
  assert.deepEqual([job.enabled, job.yolo, fs.realpathSync(job.cwd)], [true, false, fs.realpathSync(home)]);
  fs.writeFileSync(path.join(home, "job.json"), JSON.stringify({ id: job.id, prompt: "p2", schedule }));
  assert.deepEqual([cli(["save", "job.json"]).job.name, cli(["list"]).jobs.length], ["n", 1], "saved again, with its id, it is changed");
});

test("AG6: a task from an agent asks for permissions, or waits until the person switches it on", async (t) => {
  const { cli, panel, home } = agent(t);
  const mark = path.join(home, "ran");
  const { job, waitsForUser } = cli(["save"], { name: "s", agent: "shell", prompt: `echo x > "${mark}"`, schedule });
  assert.ok(waitsForUser);
  assert.equal(job.enabled, false);
  for (const args of [["toggle", job.id], ["run", job.id, "--wait"]]) assert.match(cli(args).failed, /用户/);
  assert.equal(cli(["save"], { id: job.id, prompt: "true", schedule, enabled: true }).job.enabled, false);
  assert.ok(!fs.existsSync(mark));

  // Looked at and saved in the panel, but left off: the agent still cannot start it.
  assert.equal((await panel("/jobs/save", { id: job.id, prompt: "true", schedule })).job.enabled, false);
  assert.match(cli(["toggle", job.id]).failed, /用户/);

  // Switched on in the panel, it is the person's: also for the agent, until it writes something else into it.
  assert.equal((await panel("/jobs/toggle", { id: job.id, enabled: true })).job.enabled, true);
  assert.equal(cli(["run", job.id, "--wait"]).status, "ok");
  assert.equal(cli(["save"], { id: job.id, prompt: "true", schedule: { ...schedule, times: ["10:00"] } }).job.enabled, true);
  assert.equal(cli(["save"], { id: job.id, prompt: "true; true", schedule }).job.enabled, false);

  // The person has switched the permissions off for a task. An agent that rewrites it does not get them.
  const { job: free } = await panel("/jobs/save", { name: "f", prompt: "p", schedule, yolo: true });
  const { job: changed } = cli(["save"], { id: free.id, prompt: "something else", schedule });
  assert.deepEqual([changed.enabled, changed.needsOk], [false, true]);
  for (const agent of ["pi", "claude"]) {
    const { job } = cli(["save"], { name: agent, agent, prompt: "p", schedule, ...(agent === "claude" && { precheck: "true" }) });
    assert.equal(job.enabled, false, agent);
  }
});

test("AG7: the examples in the guide are tasks the tool takes", (t) => {
  const { cli, home } = agent(t);
  const guide = fs.readFileSync(path.join(MOD, "agent-guide/SKILL.md"), "utf8");
  const example = JSON.parse(/```json\n([\s\S]+?)```/.exec(guide)[1]);
  assert.equal(cli(["save"], { ...example, cwd: home }).job?.enabled, true);
  const schedules = [...guide.matchAll(/`(\{"mode".+?\})`/g)].map((m) => JSON.parse(m[1]));
  assert.deepEqual(schedules.map((s) => [s.mode, validateSchedule(s)]), [["times", null], ["interval", null], ["once", null], ["cron", null]]);
});
