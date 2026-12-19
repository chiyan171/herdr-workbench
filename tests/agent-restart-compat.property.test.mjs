// Property tests for in-place session restart across agents (claude, codex, agy, opencode):
// exact Claude IDs by PID (here and over SSH), resume argv that never re-sends the launch prompt,
// and exit-screen IDs a narrow pane wrapped.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildPreservedRestartArgv } from "../overlay/mods/session-manager/restart-core.js";
import { parseResumeFromScreen } from "../overlay/mods/session-manager/core.js";
import { parseClaudePidSession, resolveClaudeSessionIdByPid, runPreflightAction } from "../overlay/mods/session-manager/session-restart.mjs";

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const hex = (rng, n) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(rng() * 16)]).join("");
const uuid = (rng) => `${hex(rng, 8)}-${hex(rng, 4)}-${hex(rng, 4)}-${hex(rng, 4)}-${hex(rng, 12)}`;

test("RC1: Claude's per-process record gives the session only for that very PID and a real UUID (1500 inputs)", () => {
  const rng = makeRng(2026121909);
  for (let i = 0; i < 1500; i++) {
    const pid = 1000 + Math.floor(rng() * 90000);
    const sid = uuid(rng);
    const kind = Math.floor(rng() * 5);
    const rec = kind === 0 ? { pid, sessionId: sid, kind: "interactive" }
      : kind === 1 ? { pid: pid + 1, sessionId: sid }
      : kind === 2 ? { pid, sessionId: `${sid}x` }
      : kind === 3 ? { pid: String(pid), sessionId: sid.toUpperCase() }
      : null;
    const text = rec ? JSON.stringify(rec) : pick(rng, ["", "{", "null", "[]", "not json"]);
    const want = kind === 0 ? sid : kind === 3 ? sid.toUpperCase() : "";
    assert.equal(parseClaudePidSession(text, pid), want, text);
  }
});

test("RC2: the PID lookup reads this computer's file, or the machine's through hc exec, and never runs a non-numeric PID", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rc2-"));
  try {
    const sid = "0473951a-63ff-451c-9ade-ddaecab62357";
    fs.mkdirSync(path.join(home, ".claude", "sessions"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "sessions", "4242.json"), JSON.stringify({ pid: 4242, sessionId: sid }));
    assert.equal(await resolveClaudeSessionIdByPid({ pid: 4242, homeDir: home, env: {} }), sid);
    assert.equal(await resolveClaudeSessionIdByPid({ pid: 4243, homeDir: home, env: {} }), "", "no record for that PID");
    const custom = path.join(home, "cfg");
    fs.mkdirSync(path.join(custom, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(custom, "sessions", "77.json"), JSON.stringify({ pid: 77, sessionId: sid }));
    assert.equal(await resolveClaudeSessionIdByPid({ pid: 77, homeDir: home, env: { CLAUDE_CONFIG_DIR: custom } }), sid, "CLAUDE_CONFIG_DIR is honored");

    const calls = [];
    const hcExec = async (args) => { calls.push(args); return { code: 0, stdout: JSON.stringify({ pid: 9001, sessionId: sid }), stderr: "" }; };
    assert.equal(await resolveClaudeSessionIdByPid({ pid: 9001, machine: "devbox", hcExec }), sid);
    assert.deepEqual(calls[0].slice(0, 7), ["exec", "--on", "devbox", "--timeout", "5", "sh", "-c"]);
    assert.equal(calls[0][7], 'cat "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions/9001.json"');
    for (const bad of ["9001; rm -rf ~", "$(id)", "", null, "12a", "-1"]) {
      calls.length = 0;
      assert.equal(await resolveClaudeSessionIdByPid({ pid: bad, machine: "devbox", hcExec }), "");
      assert.equal(calls.length, 0, `no command for PID ${JSON.stringify(bad)}`);
    }
    const failing = async () => ({ code: 127, stdout: "", stderr: "sh: not found" });
    assert.equal(await resolveClaudeSessionIdByPid({ pid: 9001, machine: "winbox", hcExec: failing }), "", "no shell there: no ID");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("RC3: a bare `claude` on an SSH machine restarts in one click with its exact ID; without a record it asks first", async () => {
  if (process.platform === "win32") return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rc3-"));
  const binDir = path.join(tmp, "bin"), stateFile = path.join(tmp, "state.json");
  fs.mkdirSync(binDir, { recursive: true });
  const sid = "11111111-2222-4333-8444-555555555555";
  const write = (record) => fs.writeFileSync(stateFile, JSON.stringify({
    record,
    execs: [],
    term: {
      address: "devbox/t9", state: "live", pid: 500, cwd: "/home/u/proj", status: { app: "claude", state: "idle" },
      argv: ["/bin/zsh", "-il"],
      foreground: { pid: 4242, name: "claude", argv: ["claude", "--model", "opus", "fix the login bug"], cwd: "/home/u/proj" },
    },
  }));
  fs.writeFileSync(path.join(binDir, "hc"), `#!/usr/bin/env node
const fs = require("fs");
const sf = ${JSON.stringify(stateFile)};
const st = JSON.parse(fs.readFileSync(sf, "utf8"));
const a = process.argv.slice(2);
if (a[0] === "get") process.stdout.write(JSON.stringify(st.term));
else if (a[0] === "read") process.stdout.write("Claude Code\\n> \\n");
else if (a[0] === "exec") {
  st.execs.push(a); fs.writeFileSync(sf, JSON.stringify(st));
  if (st.record && a.includes("devbox") && a.join(" ").includes("/sessions/4242.json")) process.stdout.write(JSON.stringify(st.record));
  else { process.stderr.write("No such file"); process.exit(1); }
}
`, { mode: 0o755 });
  try {
    write({ pid: 4242, sessionId: sid });
    const a = await runPreflightAction({ lockPath: path.join(tmp, "lock.json"), mockBinDir: binDir, homeDir: tmp, payload: { address: "devbox/t9" } });
    assert.equal(a.tier, "A", JSON.stringify(a));
    assert.equal(a.sessionId, sid);
    assert.equal(a.needsConfirm, false, "idle with an exact ID: one click");
    assert.deepEqual(a.targetArgv, ["claude", "--model", "opus", "--resume", sid], "launch prompt is not sent again");

    write(null);
    const b = await runPreflightAction({ lockPath: path.join(tmp, "lock.json"), mockBinDir: binDir, homeDir: tmp, payload: { address: "devbox/t9" } });
    assert.equal(b.tier, "B");
    assert.equal(b.needsConfirm, true);
    assert.match(b.confirmReason, /^3 秒内再点一次确认：/, "the ask comes first in a toast that cuts text");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("RC4: resume argv keeps every flag and value, drops the launch prompt and 'continue last' (4 agents × 500)", () => {
  const rng = makeRng(2026121910);
  const specs = {
    claude: { bin: "claude", value: [["--model", "opus"], ["--effort", "high"], ["--permission-mode", "plan"], ["-n", "work"]], many: [["--add-dir", "a", "b"], ["--allowedTools", "Bash", "Read"]], bool: ["--dangerously-skip-permissions", "--ide", "--chrome"], cont: ["--continue", "-c"], tail: (id) => ["--resume", id] },
    codex: { bin: "codex", value: [["-m", "gpt-5"], ["-p", "work"], ["-s", "workspace-write"], ["-C", "/tmp/x"]], many: [["-i", "a.png", "b.png"]], bool: ["--search", "--no-alt-screen", "--oss"], cont: [], tail: (id) => ["resume", id] },
    antigravity: { bin: "agy", value: [["--model", "gemini"], ["--mode", "plan"], ["--effort", "max"]], many: [], bool: ["--sandbox", "--dangerously-skip-permissions"], cont: ["--continue", "-c"], tail: (id) => ["--conversation", id] },
    opencode: { bin: "opencode", value: [], many: [], bool: ["--auto", "--standalone"], cont: ["--continue", "-c"], tail: (id) => ["--session", id] },
  };
  for (const [agent, sp] of Object.entries(specs)) {
    for (let i = 0; i < 500; i++) {
      const kept = [];
      const argv = [sp.bin];
      const groups = [...sp.value, ...sp.many, ...sp.bool.map((b) => [b])].filter(() => rng() < 0.5).sort(() => rng() - 0.5);
      // "Continue last" lands between flag groups (never between a flag and its value).
      const contAt = sp.cont.length && rng() < 0.3 ? Math.floor(rng() * (groups.length + 1)) : -1;
      groups.forEach((g, k) => { if (k === contAt) argv.push(pick(rng, sp.cont)); argv.push(...g); kept.push(...g); });
      if (contAt === groups.length) argv.push(pick(rng, sp.cont));
      let prompt = null;
      if (agent === "opencode") {
        if (rng() < 0.5) { argv.push("--prompt", "do it"); }
        if (rng() < 0.5) { argv.push("/srv/app"); kept.push("/srv/app"); }
      } else if (rng() < 0.6) {
        prompt = pick(rng, ["fix the login bug", "review src/x.rs", "go"]);
        // After a multi-value flag the CLI itself reads it as one more value: there it goes first.
        if (sp.many.some((g) => g === groups.at(-1))) argv.splice(1, 0, prompt);
        else argv.push(prompt);
      }
      const id = uuid(rng);
      const resumed = buildPreservedRestartArgv({ fgArgv: argv, agent, sessionId: id, mode: "resume" });
      assert.deepEqual(resumed, [sp.bin, ...kept, ...sp.tail(id)], `${agent}: ${JSON.stringify(argv)}`);
      const fresh = buildPreservedRestartArgv({ fgArgv: argv, agent, mode: "fresh" });
      for (const c of sp.cont) assert.ok(!fresh.includes(c), `${agent}: fresh never continues the last session`);
      if (prompt) assert.ok(fresh.includes(prompt), "a fresh start runs the same command, prompt included");
    }
  }
  // codex resume --last / --all pick a session themselves: replaced by the exact one.
  assert.deepEqual(buildPreservedRestartArgv({ fgArgv: ["codex", "resume", "--last"], agent: "codex", sessionId: "s-12345678", mode: "resume" }), ["codex", "resume", "s-12345678"]);
  assert.deepEqual(buildPreservedRestartArgv({ fgArgv: ["agy", "--new-project", "-i", "start"], agent: "antigravity", sessionId: "c-12345678", mode: "resume" }), ["agy", "--conversation", "c-12345678"]);
});

test("RC5: the exit screen's ID is read whole when the pane wrapped it, after any flags, and never runs into the next line (600 screens)", () => {
  const rng = makeRng(2026121911);
  for (let i = 0; i < 600; i++) {
    const id = uuid(rng);
    const agent = pick(rng, ["claude", "codex"]);
    const flags = agent === "claude" ? pick(rng, ["", "--model opus ", "--dangerously-skip-permissions ", "--effort high --model opus "]) : pick(rng, ["", "--no-daemon "]);
    const cmd = agent === "claude" ? `claude ${flags}--resume ${id}` : `codex ${flags}resume ${id}`;
    const width = 20 + Math.floor(rng() * 50);
    const indent = rng() < 0.5 ? "  " : "";
    const wrapped = (indent + cmd).match(new RegExp(`.{1,${width}}`, "g")).join("\r\n");
    const after = pick(rng, ["\nuser@host % ", "\nabcdef12 something", "\n\x1b[0m$ "]);
    const screen = `\x1b[32mResume this session with:\x1b[0m\n${wrapped}${after}`;
    const parsed = parseResumeFromScreen(screen);
    assert.equal(parsed?.sessionId, id, JSON.stringify(screen));
    if (agent === "claude") assert.deepEqual(parsed.argv.slice(-2), ["--resume", id]);
  }
  assert.equal(parseResumeFromScreen("Welcome to Claude Code\nGoodbye!\nuser@host % "), null);
});
