// RN1-RN9: a session renamed in the panel, down to the files of its agent and the restart that shows the new title.
// The index, the records and the SSH side are the real programs on a made home; the terminals are those of agent-desk.mjs.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { runRetryLaunchAction, runShellWrappedRestart } from "../overlay/mods/session-manager/session-restart.mjs";
import { AGENTS, makeDesk, noTime } from "./agent-desk.mjs";
import { W, find, install, makeCx, reset, words } from "./mod-window.mjs";

const FS = `data:text/javascript,${encodeURIComponent(`import fs from "node:fs"; const now = (k) => async (...a) => fs[k + "Sync"](...a);
export const readFile = now("readFile"), writeFile = now("writeFile"), unlink = now("unlink"), mkdir = now("mkdir"), stat = now("stat"), access = now("access"), readdir = now("readdir"); export default { readFile, writeFile, unlink, mkdir, stat, access, readdir };`)}`;
const hooks = [install(), registerHooks({ resolve: (spec, ctx, next) => (spec === "fs/promises" && ctx.parentURL?.includes("/mods/") ? { url: FS, shortCircuit: true } : next(spec, ctx)) })];
after(() => hooks.forEach((h) => h.deregister()));
globalThis[Symbol.for("herdr.nodeBin.v1")] = process.execPath;
const MODS = fileURLToPath(new URL("../overlay/mods/session-manager/", import.meta.url));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ID = { antigravity: "3aa8b3fa-52ec-4ec3-b3ef-28b6e955b46c", claude: "11111111-2222-4333-8444-555555555555", codex: "01999999-2222-7333-8444-555555555555", opencode: "ses_1a2b3c4d5e6fABCDEFGHIJKLMN", pi: "22222222-2222-4333-8444-555555555555" };
const OLD = "Look into the login page", NEW = "登录页排查";
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const sql = (file, make, ...rows) => { fs.mkdirSync(path.dirname(file), { recursive: true }); const db = new DatabaseSync(file); db.exec(make); for (const [q, ...v] of rows) db.prepare(q).run(...v); db.close(); };
const agyDir = (home) => path.join(home, ".gemini", "antigravity-cli"), codexDir = (home) => path.join(home, ".codex");
const claudeFile = (home) => path.join(home, ".claude/projects/-w-app", `${ID.claude}.jsonl`), openDb = (home) => path.join(home, ".local/share/opencode/opencode.db");

/** One past session of `agent` in its own store, last written at `at`. */
function seed(home, agent, at) {
  const id = ID[agent];
  if (agent === "antigravity") sql(path.join(agyDir(home), "conversation_summaries.db"), "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time INTEGER, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER);",
    ["INSERT INTO conversation_summaries VALUES (?, ?, ?, 5, ?, ?, '', 0)", id, OLD, OLD, at, JSON.stringify(["file:///w/app"])]);
  if (agent === "codex") sql(path.join(codexDir(home), "state_5.sqlite"), "CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, name TEXT, preview TEXT, first_user_message TEXT, rollout_path TEXT, has_user_event INTEGER, tokens_used INTEGER, updated_at INTEGER, updated_at_ms INTEGER, source TEXT, is_pinned INTEGER, archived INTEGER, archived_at INTEGER, attached_thread_parent_id TEXT);",
    ["INSERT INTO threads VALUES (?, '/w/app', ?, '', '', ?, '', 1, 100, ?, ?, 'cli', 0, 0, NULL, '')", id, OLD, OLD, Math.floor(at / 1000), at]);
  if (agent === "opencode") sql(openDb(home), "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT, time_updated INTEGER, time_archived INTEGER);", ["INSERT INTO session_v2 VALUES (?, ?, '/w/app', '', ?, NULL)", id, OLD, at]);
  const file = agent === "claude" ? claudeFile(home) : path.join(home, ".pi", "agent", "sessions", "-w-app", `x_${id}.jsonl`);
  if (agent === "claude") put(file, `${JSON.stringify({ type: "user", cwd: "/w/app", sessionId: id, message: { content: OLD } })}\n`);
  if (agent === "pi") put(file, `${JSON.stringify({ type: "session", id, cwd: "/w/app" })}\n${JSON.stringify({ type: "message", message: { role: "user", content: OLD } })}\n`);
  if (agent === "claude" || agent === "pi") fs.utimesSync(file, at / 1000, at / 1000);
}

/** The title the agent itself will show: what its own store says. */
function native(home, agent) {
  const read = (file, q) => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare(q).get(ID[agent]); } finally { db.close(); } };
  if (agent === "antigravity") return /title:"(.*?)"/.exec(fs.readFileSync(path.join(agyDir(home), "annotations", `${ID[agent]}.pbtxt`), "utf8"))?.[1];
  if (agent === "codex") return read(path.join(codexDir(home), "state_5.sqlite"), "SELECT name FROM threads WHERE id = ?").name;
  if (agent === "opencode") return read(openDb(home), "SELECT title FROM session_v2 WHERE id = ?").title;
  return fs.readFileSync(claudeFile(home), "utf8").trim().split("\n").map((l) => JSON.parse(l)).findLast((x) => x.type === "custom-title")?.customTitle;
}

let made = 0;
/**
 * A window with the panel and one terminal, in which `agent` talks in a session of that computer (`on`: of that SSH machine).
 * `bare`: started without naming the session. `lock`: an agy that holds the lock of its conversation. `term`: more about the terminal.
 */
async function office({ agent = "antigravity", on = "", bare = false, lock = false, at = Date.now() - 3600e3, turn = 5, tab = { name: "zsh", named: false }, stored = true, fail = null, busy = false, draft = "", argv = null, worker = null } = {}) {
  const root = path.join(fs.realpathSync(W.home), `r${++made}`), home = path.join(root, "home"), far = path.join(root, "far"), appHome = path.join(root, "app"), bin = path.join(root, "bin");
  for (const d of [home, far, bin, path.join(appHome, "data/session-manager"), path.join(appHome, "mods")]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(MODS, path.join(appHome, "mods/session-manager"));
  const desk = makeDesk({ sendMs: 300 }), host = on ? far : home, a = AGENTS[agent], address = `${on ? `${on}/` : ""}t1`, restarts = [], ops = [];
  const t = desk.add({ address, agent, id: ID[agent], argv: argv ?? (bare ? [a.bin] : [a.bin, ...a.resume(ID[agent])]), busy, draft });
  if (stored) seed(host, agent, at);
  if (lock) put(path.join(agyDir(host), "presence", `${ID.antigravity}.lock`), "");
  // Every other open file of an agy is noise; only the lock names the conversation.
  put(path.join(bin, "lsof"), `#!/bin/sh\n${lock ? `printf 'p${t.fg.pid}\\nn${agyDir(host)}/brain/99999999-2222-4333-8444-555555555555/x\\nn${agyDir(host)}/presence/${ID.antigravity}.lock\\n'` : "exit 1"}\n`);
  fs.chmodSync(path.join(bin, "lsof"), 0o755);
  const spaces = [{ id: "s1", name: "app", folder: "/w/app", machine: on, active: true, tabs: [{ id: "tab1", index: 1, active: true, ...tab }] }], first = t.fg;
  const say = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
  const real = (cmd, args, where) => {
    try { return { code: 0, stdout: execFileSync(cmd, args, { encoding: "utf8", env: { ...process.env, HOME: where, HERDR_REMOTE_HOME: where, PATH: `${bin}:${process.env.PATH}` }, cwd: where, stdio: ["ignore", "pipe", "pipe"] }), stderr: "" }; }
    catch (e) { return { code: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? String(e) }; }
  };
  reset({ appHome, home, hc: desk.runner.hcExec, onRun: (what, x) => { if (what === "tab.rename") Object.assign(spaces[0].tabs[0], x.name ? { name: x.name, named: true } : { name: "1", named: false }); },
    exec: async (cmd, args, opts = {}) => {
      const name = path.basename(String(args[0]));
      const k = args.indexOf("op"), op = name === "session-ops.mjs" ? args[3] : k >= 0 ? args[k + 1] : "";
      if (op) { ops.push(op); if (op === fail) return { code: 1, stdout: "", stderr: "the records are locked" }; if (op === fail?.garbled) return { code: 0, stdout: "Killed", stderr: "" }; }
      if (name === "session-restart.mjs") {
        const payload = JSON.parse(fs.readFileSync(args[3], "utf8"));
        restarts.push(args[2]);
        return say(worker ? await worker(args[2], payload) : await (args[2] === "retry-launch" ? runRetryLaunchAction : runShellWrappedRestart)({ lockPath: args[1], payload, runner: desk.runner, killFn: desk.kill, homeDir: home }));
      }
      if (cmd === "test") return say({});
      return real(cmd, args, opts.on ? far : home);
    } });
  Object.defineProperties(W.D, Object.getOwnPropertyDescriptors({
    props: { standalone: true }, machines: [{ name: null, layout: "ready" }, ...(on ? [{ name: on, layout: "ready" }] : [])], spaces, panes: [{ pane: "p1", tab: "tab1", terminal: address }],
    get terminals() { return desk.terminals().map((x) => ({ ...x, turn, created_ms: at - 7200e3, status_ms: at + 3 * 60000 })); },
  }));
  delete globalThis.__herdrSessionManagerCache2;
  const { default: Panel } = await import(`../overlay/mods/session-manager/main.js?rename=${made}`);
  const cx = makeCx(), p = new Panel();
  cx.sleep = wait;
  p.init({}, cx);
  await wait(30000);
  const key = `${on ? `${on}:` : ""}${agent}:${ID[agent]}`;
  return {
    p, cx, t, first, restarts, ops, tab: spaces[0].tabs[0], home: host, appHome,
    row: () => p.prepared.find((s) => s._liveOnly || s.id === ID[agent]),
    told: () => W.notifies.map((n) => `${n.level}|${n.title}|${n.body}`),
    async rename(title = NEW, { auto = null } = {}) {
      W.notifies.length = 0;
      p.startRename(this.row(), cx);
      p.renameInput.set_value(title);
      if (auto !== null) p.renameAutoReconnect = auto;
      find(p.render(cx), "sm-ren-ok").on.on_click({}, cx);
      const now = this.tab.name;
      await wait(120000);
      return now;
    },
    saved: () => { const f = on ? path.join(far, ".config/herdr-session-manager/overrides.json") : path.join(appHome, "data/session-manager/overrides.json"); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")).titles?.[`${agent}:${ID[agent]}`] ?? null : null; },
    log: () => { const f = path.join(appHome, "data/session-manager/recent-renames.json"); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : []; },
    key,
  };
}
const again = (w) => assert.ok(w.t.fg && w.t.fg !== w.first && w.t.fg.id === w.first.id, `the same session, in a new process: ${w.told()}`);
const untouched = (w) => assert.deepEqual([w.t.fg === w.first, w.restarts], [true, []], `${w.told()}`);

for (const on of ["", "box"]) {
  test(`RN1${on && " over SSH"}: an agy started bare, quiet for more than two minutes, gets its new title saved and is restarted with it`, async () => {
    await noTime(async () => {
      const w = await office({ on, bare: true, lock: true, tab: { name: "my own label", named: true } });
      assert.equal(w.row().id, ID.antigravity, "the lock says which session it is");
      assert.equal(await w.rename(), NEW, "the tab changes at once");
      assert.deepEqual([w.saved(), native(w.home, "antigravity")], [NEW, NEW]);
      again(w);
      assert.deepEqual(w.told().length, 1);
      assert.match(w.told()[0], /^success\|.*重启/);
    });
  });

  test(`RN2${on && " over SSH"}: an agent whose session is not listed yet is linked by the title it had, not by the new one`, async () => {
    await noTime(async () => {
      const w = await office({ on, bare: true, stored: false, tab: { name: OLD, named: true } });
      assert.ok(w.row()._liveOnly);
      seed(w.home, "antigravity", Date.now() - 3600e3);
      await w.rename();
      assert.deepEqual([w.saved(), native(w.home, "antigravity")], [NEW, NEW]);
      again(w);
      assert.match(w.told().join(), /^success\|.*重启/);
    });
  });

  test(`RN3${on && " over SSH"}: a terminal no session can be found for only gets its label, and that is said`, async () => {
    await noTime(async () => {
      for (const turn of [0, 5]) {
        const w = await office({ on, bare: true, turn, tab: { name: "my own label", named: true } });
        assert.ok(w.row()._liveOnly);
        await w.rename();
        assert.equal(w.tab.name, NEW);
        assert.deepEqual([w.saved(), w.ops.includes("rename")], [null, false]);
        untouched(w);
        assert.equal(w.told().length, 1);
        assert.match(w.told()[0], /^warning\|只改了标签/);
        assert.equal(w.log().at(-1).result, "label-only");
      }
    });
  });

  for (const agent of Object.keys(ID)) test(`RN4${on && " over SSH"}: ${agent} keeps a new title in its own records where it can, and restarts only then`, async () => {
    await noTime(async () => {
      const w = await office({ agent, on });
      await w.rename();
      assert.deepEqual([w.tab.name, w.saved(), w.row().title], [NEW, NEW, NEW]);
      if (agent === "pi") {
        untouched(w);
        assert.match(w.told().join(), /没有重启.*Pi/);
      } else {
        assert.equal(native(w.home, agent), NEW);
        again(w);
        assert.match(w.told().join(), /^success\|.*重启/);
      }
      assert.equal(w.told().length, 1);
    });
  });

  test(`RN5${on && " over SSH"}: work, unsent text and a restart nobody wanted leave the agent alone; the title is saved, and why is said`, async () => {
    await noTime(async () => {
      for (const [how, opts, why, code] of [[{ busy: true }, {}, /正在执行任务/, "busy"], [{ draft: "and then the rest" }, {}, /没发送的内容/, "draft"], [{}, { auto: false }, /没有勾选/, "not-chosen"]]) {
        const w = await office({ agent: "claude", on, ...how });
        await w.rename(NEW, opts);
        assert.deepEqual([w.tab.name, w.saved(), native(w.home, "claude")], [NEW, NEW, NEW]);
        untouched(w);
        assert.equal(w.told().length, 1);
        assert.match(w.told()[0], /标题已改并保存.*没有重启/);
        assert.match(w.told()[0], why);
        assert.deepEqual([w.log().at(-1).result, w.log().at(-1).restart], ["saved", code]);
      }
    });
  });

  test(`RN6${on && " over SSH"}: a title that could not be saved is taken back everywhere, and no restart follows`, async () => {
    await noTime(async () => {
      for (const fail of ["rename", { garbled: "rename" }]) for (const tab of [{ name: "my tab", named: true }, { name: "1", named: false }]) {
        const w = await office({ agent: "claude", on, fail, tab }), before = w.row().title;
        assert.equal(await w.rename(), NEW);
        assert.deepEqual([{ name: w.tab.name, named: w.tab.named }, w.row().title, w.saved()], [tab, before, null], "as it was");
        untouched(w);
        assert.equal(w.told().length, 1);
        assert.match(w.told()[0], /^error\|标题没有改成/);
        assert.equal(w.log().at(-1).result, "save-failed");
      }
    });
  });
}

test("RN7: a restart that fails is not called done: the title is kept, and what went wrong is said", async () => {
  await noTime(async () => {
    const w = await office({ agent: "claude", worker: async () => ({ ok: false, verified: false, code: "crashed-after-launch", reason: "新会话启动后立即退出", shellAlive: true }) });
    await w.rename();
    assert.equal(w.saved(), NEW);
    assert.equal(w.told().length, 1);
    assert.match(w.told()[0], /^warning\|标题已改并保存.*新会话启动后立即退出.*Shell/);
    assert.equal(w.log().at(-1).restart, "crashed-after-launch");
    // Back at its shell, it is started once more, and only that has to work.
    const asked = [];
    const r = await office({ agent: "claude", worker: async (action, payload) => { asked.push(payload); return action === "retry-launch" ? { ok: true, verified: true } : { ok: false, code: "timeout", retryAvailable: true, retrySpec: { address: payload.address, launchArgv: payload.targetArgv } }; } });
    await r.rename();
    assert.deepEqual(r.restarts, ["restart-shell-wrapped", "retry-launch"]);
    assert.deepEqual([asked[0].sessionId, asked[0].abortIfEscalatedFromIdle, asked[1].launchArgv], [ID.claude, true, ["claude", "--resume", ID.claude]]);
    assert.match(r.told().join(), /^success\|.*重启/);
    // A worker that breaks down is a failed restart as well, and the next one is not held up by it.
    const b = await office({ agent: "claude", worker: async () => ({ ok: true, verified: true }) });
    b.p.runRestartWorker = async () => { throw new Error("EMFILE"); };
    await b.rename();
    assert.match(b.told().join(), /^warning\|标题已改并保存.*EMFILE/);
    assert.equal(b.p.reconnectingKeys.size, 0);
  });
});

test("RN7b: a Claude over SSH that ignores its keys and has to be killed comes back in its own session", async () => {
  await noTime(async () => {
    const w = await office({ agent: "claude", on: "box", bare: true, tab: { name: OLD, named: true } });
    w.t.fg.deaf = w.t.record = true;
    await w.rename();
    again(w);
    assert.match(w.told().join(), /^success\|.*重启/);
  });
});

test("RN8: a store without the session does not count as saved in it, so no restart is made for a title it would not show", async () => {
  await noTime(async () => {
    const w = await office({ agent: "opencode" });
    const db = new DatabaseSync(openDb(w.home));
    db.exec("DELETE FROM session_v2");
    db.close();
    await w.rename();
    assert.equal(w.saved(), NEW);
    untouched(w);
    assert.match(w.told().join(), /没能写进 OpenCode/);
  });
});

test("RN9: what is kept about a rename names no title, session, folder or machine, and a tab or pane renamed by itself restarts nothing", async () => {
  await noTime(async () => {
    const w = await office({ agent: "claude", on: "box" });
    for (let i = 0; i < 3; i++) await w.rename(`${NEW} ${i}`, { auto: false });
    const log = w.log();
    assert.equal(log.length, 3);
    for (const e of log) assert.deepEqual(Object.keys(e).sort(), ["agent", "at", "remote", "restart", "result"]);
    assert.doesNotMatch(JSON.stringify(log), new RegExp(`${NEW}|${ID.claude}|/w/|box`));
    // As a double click on the tab, F2 or the menu does it.
    w.ops.length = 0;
    Object.assign(w.tab, { name: "just a label", named: true });
    w.p.rebuildPrepared();
    await wait(60000);
    assert.equal(w.row().title, `${NEW} 2`, "the session keeps the title it was given");
    assert.deepEqual([w.ops.includes("rename"), w.t.fg === w.first, w.restarts], [false, true, []]);
  });
});
