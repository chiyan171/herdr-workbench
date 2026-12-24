// SR1-SR4: the session list, the trash and the resume queue stay true when two actions run at once and when a program dies
// half way. Real worker processes on real files; the assertions are what is listed next.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SM = path.join(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/session-manager");
const posix = { skip: process.platform === "win32" };
const uuid = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;

// A home with its session records, and the workers the panel, the sidebar and an SSH machine's list start on it.
function box() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-records-")), app = path.join(home, ".config/herdr-app"), data = path.join(app, "data/session-manager");
  fs.mkdirSync(data, { recursive: true });
  const run = (cmd, args) => new Promise((resolve) => {
    execFile(cmd, args, { env: { PATH: process.env.PATH, HOME: home, HERDR_APP_HOME: app }, timeout: 60000 }, (e, stdout, stderr) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch {}
      resolve({ code: e ? (Number(e.code) || 1) : 0, stdout, stderr, json });
    });
  });
  const node = (script, ...args) => run(process.execPath, [path.join(SM, script), ...args]);
  const b = {
    home, data, node,
    file: (name) => path.join(data, name),
    claude(id, text = `session ${id}`) {
      const file = path.join(home, ".claude/projects/-demo", `${id}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ type: "user", cwd: home, sessionId: id, entrypoint: "cli", message: { role: "user", content: text } })}\n`);
      return file;
    },
    // The sidebar's own worker.
    async sidebar(action, payload) {
      const req = b.file(`.req-${Math.random()}.json`);
      fs.writeFileSync(req, JSON.stringify(payload));
      return node("space-sessions.mjs", data, action, req);
    },
    done: () => { try { fs.chmodSync(path.join(home, ".claude/projects/-demo"), 0o755); } catch {} fs.rmSync(home, { recursive: true, force: true }); },
  };
  // How the list on this computer and the one on an SSH machine are changed and read.
  b.here = {
    records: b.file("overrides.json"),
    op: (action, items, more = {}) => node("session-ops.mjs", b.file("overrides.json"), b.file("cache.json"), action, JSON.stringify({ items, ...more })),
    list: async () => { const r = await node("session-index.mjs", b.file("cache.json"), "2000", "--force"); assert.equal(r.code, 0, r.stderr); return JSON.parse(fs.readFileSync(b.file("cache.json"), "utf8")); },
  };
  b.ssh = {
    records: path.join(home, ".config/herdr-session-manager/overrides.json"),
    op: (action, items, more = {}) => run("python3", [path.join(SM, "remote-agent.py"), "op", action, JSON.stringify({ items, ...more })]),
    list: async () => (await run("python3", [path.join(SM, "remote-agent.py"), "index", "devbox", "2000"])).json,
  };
  return b;
}
const SIDES = [["this computer", "here"], ["an SSH machine", "ssh"]];
const one = (n) => [{ agent: "claude", id: uuid(n) }];

for (const [name, side] of SIDES) {
  test(`SR1: on ${name}, actions at the same moment all count: none is undone by another one's save`, posix, async () => {
    for (let round = 0; round < 12; round++) {
      const b = box(), m = b[side];
      try {
        for (const n of [1, 2, 3, 4]) b.claude(uuid(n));
        const results = await Promise.all([m.op("delete", one(1)), m.op("rename", one(2), { title: "My name" }), m.op("pin", one(3)), m.op("archive", one(4))]);
        assert.deepEqual(results.map((r) => r.code), [0, 0, 0, 0], results.map((r) => r.stderr).join());
        const { sessions, trashed } = await m.list(), row = (n) => sessions.find((s) => s.id === uuid(n));
        assert.deepEqual(
          [trashed.map((s) => s.id), row(1), row(2).title, row(3).pinned, row(4).archived],
          [[uuid(1)], undefined, "My name", true, true], `round ${round + 1}`,
        );
      } finally { b.done(); }
    }
  });
}

test("SR2: the resume queue keeps every machine's agents when they are saved, resumed and erased at the same moment", posix, async () => {
  const entry = (n, machine = "") => ({ address: `t${n}`, machine, agent: "claude", sessionId: uuid(n), title: `s${n}`, resumeCommand: `claude --resume ${uuid(n)}`, resumeArgv: ["claude", "--resume", uuid(n)] });
  for (let round = 0; round < 12; round++) {
    const b = box(), queue = b.file("suspended.json");
    try {
      for (const n of [1, 2]) b.claude(uuid(n));
      const save = (machine, entries) => b.node("session-suspend.mjs", queue, "save-state", JSON.stringify({ machine, snapshot: { entries } }));
      await save("", [entry(1), entry(2)]);
      const results = await Promise.all([
        save("devbox", [entry(3, "devbox")]),
        save("nas", [entry(4, "nas")]),
        b.sidebar("delete", { key: `claude:${uuid(1)}`, agent: "claude", id: uuid(1) }),
      ]);
      assert.deepEqual(results.map((r) => r.code), [0, 0, 0], results.map((r) => r.stderr).join());
      const { byMachine } = JSON.parse(fs.readFileSync(queue, "utf8"));
      assert.deepEqual(Object.fromEntries(Object.entries(byMachine).map(([m, s]) => [m, s.entries.map((e) => e.sessionId)])),
        { "": [uuid(2)], devbox: [uuid(3)], nas: [uuid(4)] }, `round ${round + 1}`);
    } finally { b.done(); }
  }
});

for (const [name, side] of SIDES) {
  test(`SR3: on ${name}, a program that dies or hangs in the middle of a change holds nobody up`, posix, async () => {
    const b = box(), m = b[side];
    try {
      for (const n of [1, 2]) b.claude(uuid(n));
      assert.equal((await m.op("pin", one(1))).code, 0);
      const holder = spawn(process.execPath, ["--input-type=module", "-e", `
        const { withFileLock } = await import(${JSON.stringify(pathToFileURL(path.join(SM, "state-file.mjs")).href)});
        withFileLock(${JSON.stringify(m.records)}, () => { process.stdout.write("in"); for (;;); });`], { stdio: ["ignore", "pipe", "inherit"] });
      await new Promise((resolve, reject) => { holder.stdout.once("data", resolve); holder.once("exit", () => reject(new Error("there is no lock to hold"))); });
      const kept = fs.readFileSync(m.records, "utf8");
      // As long as it lives the change waits, and in the end says why nothing happened.
      const [late] = await Promise.all([m.op("delete", one(2)), new Promise((r) => setTimeout(r, 300)).then(() => assert.equal(fs.readFileSync(m.records, "utf8"), kept))]);
      assert.notEqual(late.code, 0);
      assert.match(late.stderr.trim().split("\n").pop(), /另一个会话操作还没结束/);
      assert.equal(fs.readFileSync(m.records, "utf8"), kept);

      const waiting = m.op("delete", one(2));
      await new Promise((r) => setTimeout(r, 300));
      const died = Date.now();
      holder.kill("SIGKILL");
      assert.equal((await waiting).code, 0);
      assert.ok(Date.now() - died < 3000, `waited ${Date.now() - died} ms for a program that was gone`);
      const { sessions, trashed } = await m.list();
      assert.deepEqual([sessions.map((s) => [s.id, s.pinned]), trashed.map((s) => s.id)], [[[uuid(1), true]], [uuid(2)]]);
    } finally { b.done(); }
  });
}

test("SR4: a change that waits for a busy agent database does not undo the ones made meanwhile", posix, async () => {
  const { DatabaseSync } = await import("node:sqlite");
  for (const [, side] of SIDES) {
    const b = box(), m = b[side];
    fs.mkdirSync(path.join(b.home, ".codex"));
    const db = new DatabaseSync(path.join(b.home, ".codex/state_5.sqlite"));
    try {
      b.claude(uuid(1));
      db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, archived INTEGER, archived_at INTEGER); BEGIN IMMEDIATE");
      const slow = m.op("archive", [{ agent: "codex", id: uuid(9) }]);
      await new Promise((r) => setTimeout(r, 800));
      assert.equal((await m.op("delete", one(1))).code, 0);
      assert.equal((await slow).code, 0);
      db.exec("ROLLBACK");
      assert.deepEqual((await m.list()).trashed.map((s) => s.id), [uuid(1)]);
      assert.equal((await m.op("restore", one(1))).json.failed.length, 0);
      const ov = JSON.parse(fs.readFileSync(m.records, "utf8"));
      assert.deepEqual([Object.keys(ov.archived), ov.deleted], [[`codex:${uuid(9)}`], {}]);
    } finally { db.close(); b.done(); }
  }
});
