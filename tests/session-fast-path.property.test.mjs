import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { promisify } from "node:util";
import { createFastHcRunner, resolveHerdrCoreSocketPath, sanitizeHcEnv } from "../overlay/mods/session-manager/hc-rpc.mjs";
import { createSessionDaemonServer } from "../overlay/mods/session-manager/session-daemon.mjs";
import { runShellWrappedRestart } from "../overlay/mods/session-manager/session-restart.mjs";
import { terminateAgentTerminal } from "../overlay/mods/session-manager/session-suspend.mjs";
import { cleanState, runBatchClose, runClose } from "../overlay/mods/session-manager/space-sessions.mjs";

const execFileAsync = promisify(execFile);
const posix = { skip: process.platform === "win32" && "POSIX Unix socket / mock binary test" };
const tmp = (pfx = "herdr-sf-") => fs.mkdtempSync(path.join(os.tmpdir(), pfx));

function httpJson(port, { method = "GET", path: reqPath = "/health", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body != null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          ...(raw != null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(raw) } : {}),
          ...headers,
        },
        timeout: 5000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, text, json });
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    if (raw != null) req.write(raw);
    req.end();
  });
}
import { classifyRestartPreflight } from "../overlay/mods/session-manager/restart-core.js";

test("SF1: hc-rpc.mjs Unix socket JSON-RPC 2.0 roundtrip, not_found mapping, fallback on disconnect, and mockBinDir isolation", posix, async () => {
  const dir = tmp("herdr-sf1-");
  const sockPath = path.join(dir, "herdr-core", "default", "default.sock");
  fs.mkdirSync(path.dirname(sockPath), { recursive: true });

  // Path resolution checks
  assert.equal(resolveHerdrCoreSocketPath({ homeDir: dir, env: { XDG_STATE_HOME: dir }, platform: "win32" }), "");
  assert.equal(resolveHerdrCoreSocketPath({ homeDir: dir, env: { XDG_STATE_HOME: dir }, platform: "darwin" }), "");

  const rpcCalls = [];
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        rpcCalls.push(msg);
        if (msg.method === "terminal.get") {
          if (msg.params.terminal === "missing-99") {
            conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, data: { kind: "not_found" }, message: "not found" } })}\n`);
          } else {
            conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { address: msg.params.terminal, state: "live", pid: 42 } })}\n`);
          }
        } else if (msg.method === "terminal.read") {
          conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { complete: true, how: "history", text: "hello from rpc\n❯ " } })}\n`);
        } else if (msg.method === "terminal.keys") {
          conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { status: null, turn: 0 } })}\n`);
        } else if (msg.method === "terminal.send") {
          assert.equal("caller" in msg.params, false, "terminal.send MUST never inject caller");
          conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { started: null, status: null, turn: 0 } })}\n`);
        } else if (msg.method === "terminal.kill") {
          conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { address: msg.params.terminal, state: "finished", reason: "killed" } })}\n`);
        } else if (msg.method === "terminal.keep") {
          conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { address: msg.params.terminal, keep: true } })}\n`);
        }
      }
    });
  });

  await new Promise((res) => server.listen(sockPath, res));
  try {
    assert.equal(resolveHerdrCoreSocketPath({ homeDir: dir, env: { XDG_STATE_HOME: dir }, platform: "darwin" }), sockPath);

    const env = sanitizeHcEnv({ PATH: process.env.PATH, HC_TERMINAL_ID: "t1", HC_SCOPE: "s", HC_TERMINAL_SOCKET: "/bad" });
    assert.equal(env.HC_TERMINAL_ID, undefined);
    assert.equal(env.HC_SCOPE, undefined);
    assert.equal(env.HC_TERMINAL_SOCKET, undefined);

    const runner = createFastHcRunner({ hcBin: "hc", env, homeDir: dir, socketPath: sockPath });
    assert.equal(runner.isRpcEnabled, true);

    const g1 = await runner.hcGet("t7");
    assert.deepEqual(g1, { address: "t7", state: "live", pid: 42 });
    const gMissing = await runner.hcGet("missing-99");
    assert.deepEqual(gMissing, { state: "missing" });
    const readText = await runner.hcRead("t7", 20);
    assert.equal(readText, "hello from rpc\n❯ ");
    const kRes = await runner.hcExec(["keys", "t7", "ctrl+c", "ctrl+c"]);
    assert.equal(kRes.code, 0);
    const sRes = await runner.hcExec(["send", "--force", "t7", "echo ok"]);
    assert.equal(sRes.code, 0);
    const kpRes = await runner.hcExec(["keep", "t7"]);
    assert.equal(kpRes.code, 0);
    const klRes = await runner.hcKill("t7");
    assert.equal(klRes.code, 0);
    assert.equal(klRes.viaRpc, true);
    assert.equal(klRes.result.state, "finished");

    assert.deepEqual(rpcCalls.map((c) => c.method), [
      "terminal.get",
      "terminal.get",
      "terminal.read",
      "terminal.keys",
      "terminal.send",
      "terminal.keep",
      "terminal.kill",
    ]);
    assert.deepEqual(rpcCalls[3].params, { terminal: "t7", keys: ["ctrl+c", "ctrl+c"] });
    assert.deepEqual(rpcCalls[4].params, { terminal: "t7", text: "echo ok", force: true });

    // Mock-bin runner MUST bypass Unix socket even when XDG_STATE_HOME has a live socket
    const mockDir = path.join(dir, "mock-bin");
    fs.mkdirSync(mockDir, { recursive: true });
    fs.writeFileSync(path.join(mockDir, "hc"), '#!/bin/sh\necho \'{"address":"m1","state":"live","mock":true}\'\n', { mode: 0o755 });
    const mockRunner = createFastHcRunner({ hcBin: "hc", env: { ...env, XDG_STATE_HOME: dir }, mockBinDir: mockDir, homeDir: dir });
    assert.equal(mockRunner.isRpcEnabled, false);
    const mGet = await mockRunner.hcGet("m1");
    assert.equal(mGet.mock, true);

    // Fallback to CLI when Unix socket server shuts down
    runner.close();
    await new Promise((res) => server.close(res));
    const fallbackRunner = createFastHcRunner({ hcBin: path.join(mockDir, "hc"), env, homeDir: dir, socketPath: sockPath });
    const fbGet = await fallbackRunner.hcGet("m1");
    assert.equal(fbGet.mock, true);
    fallbackRunner.close();
  } finally {
    try { server.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SF2: session-daemon.mjs enforces loopback + token auth, serves warm /restart & /space-session, and supports --detach", posix, async () => {
  const dir = tmp("herdr-sf2-");
  const mockCalls = [];
  const fakeRunner = {
    isRpcEnabled: true,
    hcGet: async (addr) => {
      mockCalls.push(["get", addr]);
      return {
        address: addr, state: "live", pid: 100, argv: ["/bin/zsh", "-il"], cwd: dir,
        status: { app: "claude-code", state: "idle" },
        foreground: { pid: 200, name: "claude", argv: ["claude", "--resume", "11111111-1111-1111-1111-111111111111"], cwd: dir },
      };
    },
    hcRead: async () => "❯ ",
    hcExec: async (args) => { mockCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    hcKill: async (addr) => { mockCalls.push(["kill", addr]); return { code: 0, stdout: "", stderr: "", viaRpc: true, result: { state: "finished" } }; },
    close: () => {},
  };

  const daemon = createSessionDaemonServer({ dataDir: dir, homeDir: dir, runner: fakeRunner, token: "secret-tok", idleMs: 60000 });
  await new Promise((res) => daemon.server.listen(0, "127.0.0.1", res));
  const { port } = daemon.server.address();
  try {
    // Reject unauthorized & non-loopback Host
    const unauth = await httpJson(port, { path: "/health" });
    assert.equal(unauth.status, 401);
    const badHost = await httpJson(port, { path: "/health", headers: { Host: "evil.example.com", "x-herdr-token": "secret-tok" } });
    assert.equal(badHost.status, 403);

    // Health OK
    const health = await httpJson(port, { path: "/health", headers: { "x-herdr-token": "secret-tok" } });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.rpc, true);

    // Warm /restart preflight
    const pre = await httpJson(port, {
      method: "POST",
      path: "/restart",
      headers: { "x-herdr-token": "secret-tok" },
      body: { action: "preflight", payload: { address: "t5", requestedMode: "resume" } },
    });
    assert.equal(pre.status, 200);
    assert.equal(pre.json.ok, true);
    assert.equal(pre.json.tier, "A");
    assert.equal(pre.json.sessionId, "11111111-1111-1111-1111-111111111111");

    // Warm /space-session fastClose
    const cl = await httpJson(port, {
      method: "POST",
      path: "/space-session",
      headers: { "x-herdr-token": "secret-tok" },
      body: {
        action: "close",
        payload: {
          address: "t5",
          key: "claude:11111111-1111-1111-1111-111111111111",
          space: "sp1",
          title: "Test Session",
          fastClose: true,
        },
      },
    });
    assert.equal(cl.status, 200);
    assert.equal(cl.json.ok, true);
    assert.equal(cl.json.closePane, true);
    assert.ok(mockCalls.some((c) => c[0] === "kill" && c[1] === "t5"), "fastClose must call hcKill directly");

    // Verify detached CLI boot writes stateFile and responds to /health, then cleanly terminate it
    const stateFile = path.join(dir, "daemon.json");
    const daemonScript = path.resolve("overlay/mods/session-manager/session-daemon.mjs");
    await execFileAsync(process.execPath, [daemonScript, stateFile, dir, "--detach"], { timeout: 5000 });
    let booted = null;
    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(stateFile)) {
        try { booted = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
        if (booted?.port && booted?.token) break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(booted?.port && booted?.token && booted?.pid, "detached daemon must write daemon.json");
    try {
      const h2 = await httpJson(booted.port, { path: "/health", headers: { "x-herdr-token": booted.token } });
      assert.equal(h2.status, 200);
      assert.equal(h2.json.ok, true);
    } finally {
      try { process.kill(booted.pid, "SIGTERM"); } catch {}
    }
  } finally {
    daemon.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SF3: terminateAgentTerminal fastClose (local SIGTERM & single-RPC remote hcKill), and the TOCTOU guard", async () => {
  // 1) Local fastClose via killFn SIGTERM exits on first adaptive 15ms poll
  const signals = [];
  let alive = true;
  const term = {
    address: "t10", state: "live", pid: 100, argv: ["/bin/zsh", "-il"],
    status: { app: "claude-code", state: "idle" },
    foreground: { pid: 222, name: "claude", argv: ["claude", "--resume", "sid-1"] },
  };
  let getCalls = 0;
  const t0 = performance.now();
  const localRes = await terminateAgentTerminal(
    { address: "t10", fgPid: 222, fgName: "claude", preResume: { sessionId: "sid-1" } },
    {
      hcExec: async () => ({ code: 0, stdout: "", stderr: "" }),
      hcGet: async () => {
        getCalls++;
        return alive ? term : { ...term, status: null, foreground: { pid: 100, name: "zsh", argv: ["/bin/zsh", "-il"] } };
      },
      hcRead: async () => "",
      killFn: (pid, sig) => { signals.push([pid, sig]); alive = false; },
      initialInfo: term,
      initialInfoFreshMs: 5,
      fastClose: true,
      allowExplicitProcess: true,
      timings: { settleWait: 5 },
    },
  );
  const elapsed = performance.now() - t0;
  assert.equal(localRes.exited, true);
  assert.equal(localRes.method, "fast-SIGTERM");
  assert.deepEqual(signals, [[222, "SIGTERM"]]);
  assert.ok(elapsed < 120, `local fastClose with adaptive poll should be <120ms, got ${elapsed.toFixed(1)}ms`);

  // 2) Remote fastClose executes ONE single hcKill RPC (zero interactive keystrokes!)
  const remoteOps = [];
  const remoteTerm = {
    address: "ssh-box/t1", state: "live", pid: 500, argv: ["sh", "-c", "exec zsh"],
    status: { app: "claude-code", state: "idle" },
    foreground: { pid: 600, name: "claude", argv: ["claude", "--resume", "sid-r1"] },
  };
  const remoteRes = await terminateAgentTerminal(
    { address: "ssh-box/t1", fgPid: 600, fgName: "claude", preResume: { sessionId: "sid-r1" } },
    {
      hcExec: async (args) => { remoteOps.push(["exec", ...args]); return { code: 0, stdout: "", stderr: "" }; },
      hcGet: async () => { remoteOps.push(["get"]); return remoteTerm; },
      hcRead: async () => "",
      hcKill: async (addr) => { remoteOps.push(["kill", addr]); return { code: 0, viaRpc: true, result: { state: "finished" } }; },
      initialInfo: remoteTerm,
      initialInfoFreshMs: 5,
      fastClose: true,
      allowExplicitProcess: true,
    },
  );
  assert.equal(remoteRes.exited, true);
  assert.equal(remoteRes.method, "fast-remote-hc-kill");
  assert.deepEqual(remoteOps, [["kill", "ssh-box/t1"]], "remote fastClose must complete in 1 single hcKill RPC");

  // 3) fastClose STILL enforces TOCTOU abortIfEscalatedFromIdle guard!
  let killCalled = false;
  const toctouRes = await terminateAgentTerminal(
    { address: "ssh-box/t2", fgPid: 600, fgName: "claude", preResume: { sessionId: "sid-r2" } },
    {
      hcExec: async () => ({ code: 0, stdout: "", stderr: "" }),
      hcGet: async () => ({ ...remoteTerm, address: "ssh-box/t2", status: { app: "claude-code", state: "working" } }),
      hcRead: async () => "",
      hcKill: async () => { killCalled = true; return { code: 0, viaRpc: true, result: { state: "finished" } }; },
      initialInfo: { ...remoteTerm, address: "ssh-box/t2" },
      abortIfEscalatedFromIdle: true,
      fastClose: true,
      allowExplicitProcess: true,
    },
  );
  assert.equal(toctouRes.status, "aborted-became-busy");
  assert.equal(killCalled, false, "fastClose MUST NOT kill when terminal escalated to working!");
});

test("SF4: session-restart.mjs earlyReturn skips blocking 450ms settle + 600ms Codex lock wait while still auto-recovering Codex lock in background", async () => {
  const dir = tmp("herdr-sf4-");
  const lockPath = path.join(dir, "restarting.json");
  let phase = "old";
  const sentCmds = [];
  const bgTasks = [];

  const runner = {
    isRpcEnabled: true,
    hcGet: async () => {
      if (phase === "old") {
        return {
          address: "t77", state: "live", pid: 100, argv: ["/bin/zsh", "-il"], cwd: dir,
          status: { app: "codex", state: "idle" },
          foreground: { pid: 200, name: "codex", argv: ["codex", "--no-daemon", "resume", "019d0000-0000-7000-8000-000000000001"], cwd: dir },
        };
      }
      if (phase === "shell") {
        return {
          address: "t77", state: "live", pid: 100, argv: ["/bin/zsh", "-il"], cwd: dir,
          status: null, foreground: { pid: 100, name: "zsh", argv: ["/bin/zsh", "-il"], cwd: dir },
        };
      }
      return {
        address: "t77", state: "live", pid: 100, argv: ["/bin/zsh", "-il"], cwd: dir,
        status: { app: "codex", state: "idle" },
        foreground: {
          pid: phase === "relaunched2" ? 400 : 300,
          name: "codex",
          argv: phase === "relaunched2"
            ? ["codex", "resume", "019d0000-0000-7000-8000-000000000001"]
            : ["codex", "--no-daemon", "resume", "019d0000-0000-7000-8000-000000000001"],
          cwd: dir,
        },
      };
    },
    hcRead: async () => {
      if (phase === "relaunched1") return "This conversation is open in another app.\nPress q to exit.";
      if (phase === "shell") return "To continue this session, run:\n  codex resume 019d0000-0000-7000-8000-000000000001\n% ";
      return "Codex ready";
    },
    hcExec: async (args) => {
      if (args[0] === "keys" && (args[2] === "q" || phase === "old")) phase = "shell";
      if (args[0] === "send") {
        const cmd = args[args.length - 1];
        sentCmds.push(cmd);
        phase = sentCmds.length === 1 ? "relaunched1" : "relaunched2";
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    hcKill: async () => ({ code: 0, stdout: "", stderr: "" }),
  };

  try {
    const t0 = performance.now();
    const res = await runShellWrappedRestart({
      lockPath,
      runner,
      killFn: () => { phase = "shell"; },
      onBackgroundTask: (p) => bgTasks.push(p),
      payload: {
        address: "t77",
        mode: "resume",
        agent: "codex",
        sessionId: "019d0000-0000-7000-8000-000000000001",
        expectedFgPid: 200,
        expectedFgName: "codex",
        fastPath: true,
        earlyReturn: true,
        reuseInitialInfo: true,
        timings: { preSendClearMs: 5, settleWait: 5, settleVerifyMs: 180, codexLockCheckMs: 180 },
      },
    });
    const foregroundElapsed = performance.now() - t0;
    assert.equal(res.ok, true);
    assert.equal(res.verified, true);
    assert.equal(res.earlyReturned, true);
    assert.equal(res.newFgPid, 300);
    assert.ok(foregroundElapsed < 160, `earlyReturn MUST NOT block on 180+180ms settle/lock waits; took ${foregroundElapsed.toFixed(1)}ms`);
    assert.equal(bgTasks.length, 1, "background settle + Codex lock task must be scheduled");

    await Promise.all(bgTasks);
    assert.equal(sentCmds.length, 2, "background task must auto-relaunch Codex without --no-daemon when lock screen detected");
    assert.equal(sentCmds[1].includes("--no-daemon"), false, "background recovery command must strip --no-daemon");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SF5: space-sessions.mjs fastClose persists closedAt even when optimistic pane.close already terminated keep=false terminal, and batchClose propagates fastClose", async () => {
  const dir = tmp("herdr-sf5-");
  try {
    // Case 1: Optimistic pane.close already killed terminal -> hcGet returns { state: "missing" }
    const goneRunner = {
      isRpcEnabled: true,
      hcGet: async () => ({ state: "missing" }),
      hcRead: async () => "",
      hcExec: async () => ({ code: 0, stdout: "", stderr: "" }),
      hcKill: async () => ({ code: 0, alreadyGone: true, viaRpc: true }),
    };
    const r1 = await runClose({
      dataDir: dir,
      homeDir: dir,
      runner: goneRunner,
      payload: {
        address: "t88",
        key: "claude:sess-opt-1",
        space: "sp1",
        title: "Optimistic Close Session",
        dir: "/work/repo",
        fastClose: true,
      },
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.optimisticAlreadyGone, true);
    assert.equal(r1.id, "sess-opt-1");
    const saved = cleanState(JSON.parse(fs.readFileSync(path.join(dir, "space-homes.json"), "utf8"))).homes["claude:sess-opt-1"];
    assert.ok(saved && saved.space === "sp1" && saved.closedAt > 0 && saved.title === "Optimistic Close Session");

    // Case 2: runBatchClose forwards fastClose, reuses 1 shared runner, and leaves an agent with unsent text open
    const kills = [];
    const liveRunner = {
      isRpcEnabled: true,
      hcGet: async (addr) => ({
        address: addr, state: "live", pid: 100, argv: ["/bin/zsh", "-il"], cwd: "/work/repo",
        status: { app: "claude-code", state: "idle" },
        foreground: { pid: 201, name: "claude", argv: ["claude", "--resume", `sid-${addr}`], cwd: "/work/repo" },
      }),
      hcRead: async (addr) => (addr === "t93" ? "❯ half a thought" : "❯ "),
      hcExec: async () => ({ code: 0, stdout: "", stderr: "" }),
      hcKill: async (addr) => { kills.push(addr); return { code: 0, viaRpc: true, result: { state: "finished" } }; },
    };
    const br = await runBatchClose({
      dataDir: dir,
      homeDir: dir,
      runner: liveRunner,
      payload: {
        fastClose: true,
        items: [
          { address: "t91", key: "claude:sid-t91", space: "sp1", pane: "p91", tab: "tb91", title: "One" },
          { address: "t92", key: "claude:sid-t92", space: "sp1", pane: "p92", tab: "tb92", title: "Two" },
          { address: "t93", key: "claude:sid-t93", space: "sp1", pane: "p93", tab: "tb93", title: "Three" },
        ],
      },
    });
    assert.equal(br.ok, true);
    assert.equal(br.closed.length, 2);
    assert.deepEqual(kills.sort(), ["t91", "t92"]);
    assert.deepEqual(br.skippedConfirm.map((x) => [x.address, x.confirm]), [["t93", "draft"]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SF6: spaces-sidebar optimistic close reads the input box, then updates catalog & closes pane without waiting for the worker (with rollback on error) and pane-names 0ms in-memory preflight skips worker on Tier A", async () => {
  globalThis.__sf6 = { shared: {}, runs: [], notifies: [], data: {} };
  const kit = `
    export class View {}
    export const div = () => ({}), svg = () => ({}), image = () => ({}), v_flex = div, h_flex = div;`;
  const herdr = `
    const S = globalThis.__sf6, D = S.data, soon = async () => ({ code: 1, stdout: "", stderr: "" });
    export const spaces = () => D.spaces ?? [], panes = () => D.panes ?? [], agents = () => D.agents ?? [], terminals = () => D.terminals ?? [];
    export const machines = () => [{ name: null, layout: "ready" }], shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.shared[k] = v; };
    export const run = (...a) => { S.runs.push(a); }, notify = (n) => { S.notifies.push(n); }, openOverlay = () => {}, closeOverlay = () => {};
    export const theme = () => ({}), window = () => ({ visible: true, platform: "macos" }), layout = () => ({}), props = () => ({}), focused = () => null;
    export const home = () => "/tmp", appHome = () => "/none", checking = () => false, readTextFile = async () => null, exec = soon, hc = (args) => S.hc(args), knownAgents = async () => [];
    export const app = window;`;
  const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
  const hooks = registerHooks({
    resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base")
      ? { url: url(kit), shortCircuit: true }
      : spec === "herdr"
        ? { url: url(herdr), shortCircuit: true }
        : next(spec, ctx),
  });
  globalThis.localStorage ??= { getItem: () => null, setItem() {} };
  try {
    const { SpaceSessions } = await import("../overlay/mods/spaces-sidebar/space-sessions.js");
    const S = globalThis.__sf6;
    S.data.spaces = [{ id: "sp1", name: "Work", folder: "/w", tabs: [{ id: "tb1" }, { id: "tb2" }] }];
    S.data.panes = [{ pane: "p1", tab: "tb1", terminal: "t1", cwd: "/w" }, { pane: "p2", tab: "tb2", terminal: "t2", cwd: "/w" }];
    S.data.terminals = [{
      address: "t1", state: "live", pid: 10, argv: ["/bin/zsh", "-il"],
      status: { app: "claude-code", state: "idle" },
      foreground: { pid: 20, name: "claude", argv: ["claude", "--resume", "uuid-1111"], cwd: "/w" },
    }];

    const ss = new SpaceSessions();
    ss.catalog = { bySpace: { sp1: [] }, byFolder: {}, links: { t1: "claude:uuid-1111" } };
    ss.refresh = () => {};
    let resolveWorker;
    let workerArgs = null;
    ss.worker = (action, payload) => {
      workerArgs = { action, payload };
      return new Promise((res) => { resolveWorker = res; });
    };
    let screen;
    S.hc = (args) => { assert.deepEqual(args, ["read", "t1"]); return new Promise((res) => { screen = (stdout) => res({ code: 0, stdout, stderr: "" }); }); };
    let notifyCount = 0;
    let job;
    const cx = {
      notify: () => { notifyCount++; },
      sleep: () => new Promise(() => {}),
      spawn: (fn) => { job = fn(cx); },
    };

    ss.close({ address: "t1", pane: "p1", tab: "tb1", space: "sp1", status: "idle", program: { key: "claude" } }, "Fast Close Task", cx);
    // Nothing is closed until the input box was seen to be empty.
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(S.runs, []);
    assert.equal(workerArgs, null);
    screen("❯ ");
    await new Promise((r) => setImmediate(r));

    // BEFORE worker resolves: sidebar already has the closed row AND pane.close already fired!
    assert.ok(ss.optimisticClosed.has("t1"));
    assert.equal(ss.catalog.bySpace.sp1[0]?.id, "uuid-1111");
    assert.deepEqual(S.runs.at(-1), ["pane.close", { pane: "p1" }]);
    assert.equal(workerArgs?.action, "close");
    assert.equal(workerArgs?.payload?.fastClose, true);
    assert.equal(workerArgs?.payload?.force, true, "the pane is gone, the worker has nothing left to ask about");
    assert.ok(notifyCount >= 2);

    // Simulate worker failure -> optimistic state MUST roll back cleanly!
    resolveWorker({ ok: false, reason: "simulated error" });
    await job;
    assert.equal(ss.optimisticClosed.has("t1"), false);
    assert.equal(ss.catalog.bySpace.sp1.length, 0, "failed optimistic close must roll back catalog entry");
    assert.equal(ss.catalog.links.t1, "claude:uuid-1111", "failed optimistic close must restore catalog link");

    // Verify pane-names 0ms in-memory preflight + 0ms queue hold when queue is empty
    const { default: Pane } = await import("../overlay/mods/pane-names/main.js");
    const paneView = new Pane();
    paneView.init({}, { focus_handle: () => ({ focus() {} }) });
    const preTierA = paneView._inMemoryRestartPreflight(
      { pane: "p1", terminal: "t1", cwd: "/w", program: { key: "claude" } },
      { id: "sp1", folder: "/w", machine: null },
      "resume",
      true,
    );
    assert.equal(preTierA?.ok, true);
    assert.equal(preTierA?.tier, "A");
    assert.equal(preTierA?.sessionId, "uuid-1111");
    assert.equal(preTierA?.fastPreflight, true);

    // Tier B (no session ID on resume) MUST return null so it falls back to worker preflight!
    S.data.terminals = [{
      address: "t2", state: "live", pid: 10, argv: ["/bin/zsh", "-il"],
      status: { app: "claude-code", state: "idle" },
      foreground: { pid: 21, name: "claude", argv: ["claude"], cwd: "/w" },
    }];
    const preTierB = paneView._inMemoryRestartPreflight(
      { pane: "p2", terminal: "t2", cwd: "/w", program: { key: "claude" } },
      { id: "sp1", folder: "/w", machine: null },
      "resume",
      true,
    );
    assert.equal(preTierB, null, "unknown sessionId on resume must fall back to worker preflight");

    // Empty queue hold completes in 0ms without sleeping
    let slept = false;
    const hold = await paneView._acquireQueueHold("t1", "tok-q", { sleep: async () => { slept = true; } });
    assert.equal(hold.ok, true);
    assert.equal(hold.code, "no-queue");
    assert.equal(slept, false, "empty queue must NOT sleep 350ms!");

    // The queue answers too late: the restart does not begin, and the hold that may still come has to go again.
    S.shared = { "agent-orchestrator.queue-counts": { t1: { count: 2 } } };
    const now = Date.now;
    let at = 0;
    Date.now = () => (at += 200);
    const late = await paneView._acquireQueueHold("t1", "tok-late", { sleep: async () => {} }).finally(() => { Date.now = now; });
    assert.equal(late.code, "hold-timeout");
    assert.deepEqual(S.shared["agent-orchestrator.queue-op"].map((o) => [o.kind, o.token, o.sameSession]), [["restart-hold", "tok-late", undefined], ["restart-release", "tok-late", true]]);

    // An agent without a shell: Herdr closes its pane as the agent ends, and that pane's copy of the mod with it.
    const sid = "11111111-1111-4111-8111-111111111111", argv = ["claude", "--resume", sid];
    for (const busy of [false, true]) {
      S.runs = [];
      S.shared = {};
      S.data.spaces = [{ id: "sp1", folder: "/w", tabs: [{ id: "tb1" }] }];
      const old = { pane: "p1", tab: "tb1", terminal: "t7", cwd: "/w", name: "Fix login", program: { key: "claude" } };
      S.data.panes = [old];
      S.data.terminals = [{ address: "t7", state: "live", pid: 21, argv, status: { app: "claude-code", state: "idle" }, foreground: { pid: 21, name: "claude", argv, cwd: "/w" } }];
      const asked = [];
      const copy = (pane) => {
        const view = new Pane();
        view.init({}, { focus_handle: () => ({ focus() {} }) });
        view._runRestartWorker = async (action, payload) => {
          asked.push([action, payload]);
          if (action === "preflight") return { ok: true, ...classifyRestartPreflight({ termInfo: S.data.terminals[0], screenText: "❯ " }) };
          if (action === "end-direct") {
            if (busy) return { ok: false, ended: false, reason: "busy" };
            S.data.panes = S.data.panes.filter((p) => p !== old);
            if (pane === "p1") await new Promise(() => {});
            return { ok: true, mode: "resume", sessionId: sid, launchArgv: argv };
          }
          return { ok: true, verified: true, mode: "resume" };
        };
        return view;
      };
      let first;
      const cx = {
        notify: () => {}, timer: { after: () => {} }, spawn: (body) => { first = body(cx); },
        sleep: async () => { if (S.runs.some(([c]) => c === "pane.split") && S.data.panes.length < 2) S.data.panes.push({ pane: "p8", tab: "tb1", terminal: "t8", cwd: "/w" }); },
      };
      copy("p1").triggerSessionRestart(old, S.data.spaces[0], "resume", cx);
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      const job = S.shared["pane-names.restart-takeover"];
      assert.equal(job?.pane, "p8", "the new pane's copy is asked to go on");
      await copy("p8")._takeOverRestart(JSON.parse(JSON.stringify(job)), cx);
      await first;
      const launched = asked.find(([action]) => action === "retry-launch")?.[1];
      const closed = S.runs.filter(([c]) => c === "pane.close").map(([, a]) => a.pane);
      if (busy) {
        assert.equal(launched, undefined);
        assert.deepEqual(closed, ["p8"], "the agent stays where it is");
      } else {
        assert.deepEqual([launched?.address, launched?.launchArgv], ["t8", argv], "it comes back in the pane beside it");
        assert.deepEqual(closed, []);
        assert.ok(S.runs.some(([c, a]) => c === "pane.rename" && a.pane === "p8" && a.name === "Fix login"));
      }
      assert.deepEqual(S.shared["session-manager.restarting"] ?? S.shared["pane-names.restarting"] ?? {}, {}, "nothing is left marked as restarting");
      const release = Object.values(S.shared).flat().find((o) => o?.kind === "restart-release");
      assert.deepEqual([release.sameSession, release.newTerminal], [true, busy ? null : "t8"], "its queue goes with it");
      assert.equal(asked.filter(([a]) => a === "lock-release").length, 1);
    }
  } finally {
    hooks.deregister();
    delete globalThis.__sf6;
  }
});
