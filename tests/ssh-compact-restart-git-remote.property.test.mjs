// Regression tests for:
// 1. git-panel remote error parsing when Git servers emit blank `remote:` banner lines
// 2. typed-screen.mjs surviving >100ms packet gaps on SSH links before cursor terminator arrives
// 3. SSH session restart preflight filtering grey prompt suggestions, preserving confirmation across slow SSH preflight, and expiring stale SH_RESTARTING locks
// 4. SSH session compact using remote-aware timeouts, single-retry draft reads, and not prematurely declaring not-run on SSH status lag
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { draftState } from "../overlay/mods/session-manager/agent-draft.js";
import { runPreflightAction } from "../overlay/mods/session-manager/session-restart.mjs";
import * as restartUi from "../overlay/mods/pane-names/restart-ui.js";
import { W } from "./git-local-harness.mjs";

const { remoteTip } = await import("../overlay/mods/git-panel/ops.js");
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("GR1: git-panel remote error parsing skips blank `remote:` and decorative banner lines", async () => {
  const origExec = W.exec;
  const cases = [
    {
      name: "blank remote header + separator + real server error + generic fatal",
      stderr: [
        "remote:        ",
        "remote: ========================================================================",
        "remote: ",
        "remote: You are not allowed to push code to protected branches on this project.",
        "remote: ",
        "remote: ========================================================================",
        "fatal: Could not read from remote repository.",
      ].join("\n"),
      expectContains: "You are not allowed to push code to protected branches on this project.",
    },
    {
      name: "only blank remote line before generic fatal",
      stderr: "remote:   \nfatal: Could not read from remote repository.\n",
      expectContains: "Could not read from remote repository.",
    },
    {
      name: "only blank remote line with nothing else falls back to default",
      stderr: "remote:   \n",
      expectContains: "没有回应",
    },
  ];
  try {
    for (const c of cases) {
      W.exec = async () => ({ code: 128, stdout: "", stderr: c.stderr });
      const res = await remoteTip({ root: "/tmp", on: null, remote: "origin", branch: "main" });
      assert.ok(res.error, `${c.name}: expected error`);
      assert.notEqual(res.error.trim(), "remote:", `${c.name}: must not surface bare 'remote:'`);
      assert.ok(res.error.includes(c.expectContains), `${c.name}: got ${JSON.stringify(res.error)}, expected to include ${JSON.stringify(c.expectContains)}`);
    }
  } finally {
    W.exec = origExec;
  }
});

test("TS1: typed-screen.mjs waits for cursor terminator across >100ms SSH chunk gaps", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ts1-"));
  const fakeHc = path.join(dir, "hc");
  fs.writeFileSync(fakeHc, `#!/bin/sh
printf '\\033[2J\\033[H\\033[0m❯ \\033[0m\\033[2m等 T3 合并完再告诉我\\033[0m'
sleep 0.25
printf '\\033[2;3H'
exec sleep 5
`, { mode: 0o755 });
  try {
    const script = path.join(REPO_ROOT, "overlay/mods/agent-orchestrator/typed-screen.mjs");
    const res = await new Promise((resolve) => {
      execFile(process.execPath, [script, fakeHc, "ssh-box-a/t7"], { timeout: 6000 }, (err, stdout, stderr) => {
        resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr });
      });
    });
    assert.equal(res.code, 0, `expected exit 0 across 250ms SSH packet gap, got code=${res.code} stderr=${res.stderr}`);
    assert.ok(!res.stdout.includes("等 T3 合并完再告诉我"), `grey hint must be stripped, got: ${JSON.stringify(res.stdout)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SR-SSH1: runPreflightAction ignores Claude grey prompt suggestion on SSH terminals", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sr-ssh1-"));
  const fakeHc = path.join(dir, "hc");
  fs.writeFileSync(fakeHc, `#!/bin/sh
if [ "$1" = "attach" ]; then
  printf '\\033[2J\\033[H\\033[0m❯ \\033[0m\\033[2m等 T3 合并完再告诉我，我来推送\\033[0m\\033[2;3H'
  exec sleep 5
fi
exit 1
`, { mode: 0o755 });
  try {
    const runner = {
      hcGet: async () => ({
        address: "ssh-box-a/t7",
        state: "live",
        pid: 83138,
        argv: ["sh", "-c", "exec zsh -li"],
        foreground: { pid: 27790, name: "claude", argv: ["claude", "--resume", "c2899900-6ca8-4708-a007-f34f22e8d64c"], cwd: "/tmp/repo" },
        status: { app: "claude-code", state: "done" },
      }),
      hcRead: async () => "────────────────────────────────────────\n❯ 等 T3 合并完再告诉我，我来推送\n────────────────────────────────────────\n",
      hcExec: async () => ({ code: 0, stdout: "", stderr: "" }),
    };
    const res = await runPreflightAction({
      lockPath: path.join(dir, "restarting.json"),
      hcBin: fakeHc,
      runner,
      payload: { address: "ssh-box-a/t7", machineConnected: true, requestedMode: "resume" },
    });
    assert.equal(res.ok, true);
    assert.equal(res.allowed, true);
    assert.equal(res.hasDraft, false, "grey prompt suggestion must not be flagged as user draft");
    assert.equal(res.needsConfirm, false, "idle/done terminal with only grey suggestion must not require double-click confirmation");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SR-SSH2: expired SH_RESTARTING lock entries do not permanently block restart", () => {
  assert.equal(typeof restartUi.isRestartLockActive, "function", "restart-ui must export isRestartLockActive");
  const locks = {
    "ssh-box-a/t7": { token: "tok-expired", expiresAt: 1000 },
    "ssh-box-b/t10": { token: "tok-live", expiresAt: 5000 },
  };
  assert.equal(restartUi.isRestartLockActive(locks, "ssh-box-a/t7", 2000), false, "expired lock must not block");
  assert.equal(restartUi.isRestartLockActive(locks, "ssh-box-b/t10", 2000), true, "active lock must still block");
  assert.equal(restartUi.isRestartLockActive(locks, "t99", 2000), false);
});

test("SR-SSH3: pane-names honors 2nd click confirmation even when click 2 SSH preflight outlasts CONFIRM_TTL_MS", async () => {
  const paneMainHref = new URL("../overlay/mods/pane-names/main.js", import.meta.url).href;
  const driver = `
    import assert from "node:assert/strict";
    import { register } from "node:module";

    const state = {
      now: 10_000,
      notifications: [],
      sharedMap: new Map([
        ["session-manager.restarting", { "ssh-box-a/t7": { token: "stale-old", expiresAt: 1000 } }],
      ]),
      restartActions: [],
      timers: [],
    };
    globalThis.__PN_SSH_TEST__ = state;

    const hookSrc = \`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === "herdr" || specifier === "gpui-kit" || specifier === "gpui-base") {
          return { url: "mock:///" + specifier + ".mjs", shortCircuit: true };
        }
        return nextResolve(specifier, context);
      }
      export async function load(url, context, nextLoad) {
        if (url === "mock:///gpui-kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({});" };
        if (url === "mock:///gpui-base.mjs") return { format: "module", shortCircuit: true, source: "export const h_flex = () => ({}); export const v_flex = () => ({});" };
        if (url === "mock:///herdr.mjs") {
          return {
            format: "module",
            shortCircuit: true,
            source: \\\`
              const S = () => globalThis.__PN_SSH_TEST__;
              export const appHome = () => "/tmp/herdr-pn-ssh-test";
              export const home = () => "/tmp";
              export const checking = () => false;
              export const closeOverlay = () => {};
              export const openOverlay = () => {};
              export const exec = async () => ({ code: 1, stdout: "", stderr: "" });
              export const focused = () => null;
              export const hc = async () => ({ code: 0, stdout: "", stderr: "" });
              export const layout = () => null;
              export const machines = () => [{ name: "ssh-box-a", layout: "ready" }];
              export const notify = (n) => S().notifications.push(n);
              export const panes = () => [{ pane: "p1", terminal: "ssh-box-a/t7", tab: "tb1", cwd: "/tmp/repo", status: "working", program: { key: "claude", agent: true, shell: false } }];
              export const props = () => ({});
              export const readTextFile = async () => null;
              export const run = () => {};
              export const shared = (k) => S().sharedMap.get(k);
              export const setShared = (k, v) => S().sharedMap.set(k, v);
              export const spaces = () => [{ id: "sp1", machine: "ssh-box-a", folder: "/tmp/repo", tabs: [{ id: "tb1" }] }];
              export const terminals = () => [{
                address: "ssh-box-a/t7",
                state: "live",
                pid: 83138,
                argv: ["sh", "-c", "exec zsh -li"],
                foreground: { pid: 27790, name: "claude", argv: ["claude", "--resume", "c2899900-6ca8-4708-a007-f34f22e8d64c"], cwd: "/tmp/repo" },
                status: { app: "claude-code", state: "working" },
              }];
              export const theme = () => ({});
              export const window = () => ({ platform: "macos" });
            \\\`,
          };
        }
        return nextLoad(url, context);
      }
    \`;
    register("data:text/javascript," + encodeURIComponent(hookSrc));

    const origNow = Date.now;
    Date.now = () => state.now;

    const { default: Pane } = await import(${JSON.stringify(paneMainHref)});
    const view = new Pane();
    const pending = [];
    const cx = {
      notify() {},
      sleep: async () => {},
      timer: { after: (ms, fn) => { state.timers.push({ at: state.now + ms, fn }); } },
      spawn: (fn) => { pending.push(Promise.resolve().then(() => fn(cx))); },
    };
    view.init({}, cx);

    // Override _askAboutDraft to simulate 2200ms SSH preflight latency (also advancing timers that expire during the await)
    view._askAboutDraft = async (pre) => {
      state.now += 2200;
      for (const t of state.timers.splice(0)) {
        if (t.at <= state.now) t.fn(cx);
        else state.timers.push(t);
      }
      return pre;
    };
    view._runRestartWorker = async (action, payload) => {
      state.restartActions.push({ action, payload });
      return { ok: true, verified: true, mode: "resume", agent: "claude", newFgPid: 99999 };
    };

    const paneObj = { pane: "p1", terminal: "ssh-box-a/t7", tab: "tb1", cwd: "/tmp/repo", status: "working", program: { key: "claude", agent: true, shell: false } };
    const spaceObj = { id: "sp1", machine: "ssh-box-a", folder: "/tmp/repo" };

    // Click 1: stale expired SH_RESTARTING lock must NOT block, and busy status arms confirmation
    view.triggerSessionRestart(paneObj, spaceObj, "resume", cx);
    await Promise.all(pending.splice(0));
    assert.equal(state.restartActions.length, 0, "click 1 should arm, not restart immediately");
    assert.ok(state.notifications.some((n) => n.title.includes("再点一次确认重启")), "click 1 should prompt confirmation, got: " + JSON.stringify(state.notifications));

    // User clicks 2nd time 1.5s after arming; click 2's SSH preflight takes 2.2s (total 3.7s > 3.0s)
    state.now += 1500;
    view.triggerSessionRestart(paneObj, spaceObj, "resume", cx);
    await Promise.all(pending.splice(0));

    Date.now = origNow;
    assert.ok(
      state.restartActions.some((a) => a.action === "restart-shell-wrapped"),
      "click 2 within TTL must proceed to restart even when SSH preflight finishes after 3s; got actions=" + JSON.stringify(state.restartActions) + " notes=" + JSON.stringify(state.notifications),
    );
  `;
  const res = await new Promise((resolve) => {
    execFile(process.execPath, ["--input-type=module", "-e", driver], { timeout: 10000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr });
    });
  });
  assert.equal(res.code, 0, `SR-SSH3 failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
});

test("AC-SSH1: draftState retries once on transient SSH hc read failure", async () => {
  let calls = 0;
  const hc = async () => {
    calls++;
    if (calls === 1) return { code: 1, stdout: "", stderr: "ssh jitter" };
    return { code: 0, stdout: "done\n❯ \n", stderr: "" };
  };
  const why = await draftState(hc, "ssh-box-b/t10", async () => {});
  assert.equal(calls, 2, "remote draftState should retry once on transient read failure");
  assert.equal(why, "", "second read succeeded with empty box");
});

test("AC-SSH2: executeCompactOp uses >=10s hc get timeout on SSH and survives delayed remote working status in reportCompact", async () => {
  const aoMainHref = new URL("../overlay/mods/agent-orchestrator/main.js", import.meta.url).href;
  const driver = `
    import assert from "node:assert/strict";
    import { register } from "node:module";

    const state = {
      execCalls: [],
      notifications: [],
      sharedMap: new Map(),
      getCount: 0,
    };
    globalThis.__COMPACT_SSH_TEST__ = state;

    const hookSrc = \`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === "herdr" || specifier === "gpui-kit" || specifier === "gpui-base") {
          return { url: "mock:///" + specifier + ".mjs", shortCircuit: true };
        }
        return nextResolve(specifier, context);
      }
      export async function load(url, context, nextLoad) {
        if (url === "mock:///gpui-kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({});" };
        if (url === "mock:///gpui-base.mjs") {
          return { format: "module", shortCircuit: true, source: "const mk = () => ({ on() {}, set_value() {}, value() { return ''; } }); export const v_flex = () => ({}); export const h_flex = () => ({}); export const Input = () => ({}); export const Textarea = () => ({}); export const Scrollbar = () => ({}); export const v_virtual_list = () => ({}); export const InputState = { new: mk }; export const TextareaState = { new: mk };" };
        }
        if (url === "mock:///herdr.mjs") {
          return {
            format: "module",
            shortCircuit: true,
            source: \\\`
              const S = () => globalThis.__COMPACT_SSH_TEST__;
              export const appHome = () => "/tmp/herdr-compact-ssh-test";
              export const home = () => "/tmp";
              export const checking = () => false;
              export const closeOverlay = () => {};
              export const openOverlay = () => {};
              export const run = () => {};
              export const nextCommand = () => new Promise(() => {});
              export const keys = () => [];
              export const focused = () => ({ pane: "p1", terminal: "ssh-box-b/t10", cwd: "/tmp" });
              export const props = () => ({});
              export const spaces = () => [{ id: "sp1", machine: "ssh-box-b", active: true, folder: "/tmp", tabs: [{ id: "tb1", active: true }] }];
              export const terminals = () => [{ address: "ssh-box-b/t10", state: "live", status: "done", program: { key: "claude", agent: true, shell: false } }];
              export const panes = () => [{ pane: "p1", terminal: "ssh-box-b/t10", status: "done", program: { key: "claude", agent: true, shell: false } }];
              export const machines = () => [{ name: "ssh-box-b", layout: "ready" }];
              export const theme = () => ({});
              export const window = () => ({ platform: "macos" });
              export const shared = (k) => S().sharedMap.get(k);
              export const setShared = (k, v) => S().sharedMap.set(k, v);
              export const notify = (n) => S().notifications.push(n);
              export const readTextFile = async () => null;
              export const writeTextFile = async () => null;
              export const hc = async (args) => {
                if (args[0] === "read") return { code: 0, stdout: ["Conversation compacted", "❯ ", ""].join(String.fromCharCode(10)), stderr: "" };
                return { code: 0, stdout: "", stderr: "" };
              };
              export const exec = async (cmd, args = [], opts = {}) => {
                const s = S();
                s.execCalls.push({ cmd, args, opts });
                const joined = [cmd, ...args].join(" ");
                if (joined.includes("agent-send.mjs")) {
                  // Remote hc send returned before remote status transitioned (started: false, turn: 10)
                  return { code: 0, stdout: JSON.stringify({ started: false, turn: 10 }), stderr: "" };
                }
                if (joined.includes("hc get")) {
                  s.getCount++;
                  // Poll 1 (pre-check): done, turn 10
                  // Poll 2 (reportCompact #1): still done, turn 10 (SSH lag)
                  // Poll 3 (reportCompact #2): working, turn 10
                  // Poll 4 (reportCompact #3): done, turn 11
                  const payload = s.getCount <= 2
                    ? { address: "ssh-box-b/t10", state: "live", status: { app: "claude-code", state: "done" }, turn: 10, program: { key: "claude", agent: true, shell: false } }
                    : s.getCount === 3
                      ? { address: "ssh-box-b/t10", state: "live", status: { app: "claude-code", state: "working" }, turn: 10, program: { key: "claude", agent: true, shell: false } }
                      : { address: "ssh-box-b/t10", state: "live", status: { app: "claude-code", state: "done" }, turn: 11, program: { key: "claude", agent: true, shell: false } };
                  return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
                }
                return { code: 0, stdout: "hc", stderr: "" };
              };
            \\\`,
          };
        }
        return nextLoad(url, context);
      }
    \`;
    register("data:text/javascript," + encodeURIComponent(hookSrc));

    const { default: AgentOrchestrator } = await import(${JSON.stringify(aoMainHref)});
    const mod = new AgentOrchestrator();
    const pending = [];
    let captureSpawns = false;
    const cx = {
      notify() {},
      sleep: async () => {},
      timer: { every() {}, after() {} },
      focus_handle: () => ({ focus() {} }),
      spawn: (fn) => {
        const p = Promise.resolve().then(() => fn(cx));
        if (captureSpawns) pending.push(p);
      },
    };
    mod.init({}, cx);
    await mod.loaded;
    captureSpawns = true;

    mod.executeCompactOp({ kind: "compact", terminal: "ssh-box-b/t10", preset: "default" }, cx);
    await Promise.all(pending.splice(0));

    const getCalls = state.execCalls.filter((c) => [c.cmd, ...c.args].join(" ").includes("hc get"));
    assert.ok(getCalls.length > 0, "expected hc get calls");
    assert.ok(getCalls.every((c) => (c.opts?.timeout ?? 0) >= 10000), "remote hc get timeout must be >= 10000ms, got: " + JSON.stringify(getCalls.map((c) => c.opts?.timeout)));
    assert.deepEqual(state.notifications.map((n) => n.title), ["上下文已压缩"], "remote reportCompact must not falsely report not-run before SSH status propagates");
  `;
  const res = await new Promise((resolve) => {
    execFile(process.execPath, ["--input-type=module", "-e", driver], { timeout: 10000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr });
    });
  });
  assert.equal(res.code, 0, `AC-SSH2 failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
});

test("CORRECT1: restart-lock.js prunes expired locks, draftState filters grey hints natively, and all 4 new lint gates reject broken fixtures", async () => {
  const { setRestartLockMirror, isRestartLockActive, activeRestartAddresses, SH_RESTARTING } = await import("../overlay/mods/session-manager/restart-lock.js");
  const { formatGitError } = await import("../overlay/mods/agent-orchestrator/git-remote-err.js");
  const {
    checkRestartLockUsage,
    checkDraftTypedUsage,
    checkSshTimeoutsAndConfirm,
    checkGitRemoteErrorParsing,
  } = await import("../scripts/lint-invariants.mjs");

  // 1. setRestartLockMirror prunes expired entries on write and protects token mismatch on clear
  const store = new Map([[SH_RESTARTING, { stale: { token: "old", expiresAt: 100 }, live: { token: "ok", expiresAt: 9000 } }]]);
  const shared = (k) => store.get(k);
  const setShared = (k, v) => store.set(k, v);
  setRestartLockMirror(shared, setShared, "new", { token: "t1", expiresAt: 9000 }, { now: 5000 });
  assert.equal(isRestartLockActive(shared(SH_RESTARTING), "stale", 5000), false);
  assert.equal(shared(SH_RESTARTING).stale, undefined, "expired lock must be pruned on write");
  assert.deepEqual([...activeRestartAddresses(shared(SH_RESTARTING), 5000)].sort(), ["live", "new"]);
  setRestartLockMirror(shared, setShared, "new", null, { matchToken: "wrong", now: 5000 });
  assert.equal(isRestartLockActive(shared(SH_RESTARTING), "new", 5000), true, "wrong matchToken must not clear lock");
  setRestartLockMirror(shared, setShared, "new", null, { matchToken: "t1", now: 5000 });
  assert.equal(isRestartLockActive(shared(SH_RESTARTING), "new", 5000), false);

  // 2. formatGitError shared into agent-orchestrator strips blank remote: lines
  assert.equal(
    formatGitError({ stderr: "remote:   \nremote: ========\nremote: denied by hook\nfatal: Could not read from remote repository.\n", stdout: "" }, "fallback"),
    "denied by hook",
  );

  // 3. draftState with typed runtime clears grey hint directly without caller boilerplate
  const why = await draftState(
    async () => ({ code: 0, stdout: "❯ grey suggestion text\n", stderr: "" }),
    "ssh-box-a/t7",
    async () => {},
    undefined,
    {
      exec: async () => ({ code: 0, stdout: "❯ \n", stderr: "" }),
      home: "/tmp",
      appHome: "/tmp",
      platform: "macos",
    },
  );
  assert.equal(why, "", "draftState with typed runtime must clear grey hints");

  // 4. Synthetic fixture proves all 4 new lint gates catch violations and HEAD has 0 violations
  const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-correct-lint-"));
  try {
    const mk = (rel, content) => {
      const full = path.join(badRoot, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };
    mk("overlay/mods/pane-names/main.js", 'const x = shared("session-manager.restarting")?.["t1"]; matchesArmedConfirm(arm, pre, Date.now()); draftState(hc, addr, sleep);');
    mk("overlay/mods/agent-orchestrator/main.js", 'exec("hc", ["get", addr, "--json"], { timeout: 5000 });');
    mk("overlay/mods/agent-orchestrator/typed-screen.mjs", 'quiet = setTimeout(end, 100);');
    mk("overlay/mods/git-panel/ops.js", 'const why = lines.filter((l) => !/^error: failed to push some refs/.test(l));');
    mk("overlay/mods/agent-orchestrator/worktree-runs.js", 'const said = (r, w) => r.stderr || w;');

    assert.ok(checkRestartLockUsage(badRoot).length >= 1, "LINT-RESTART-LOCK-1 must fail on bad fixture");
    assert.ok(checkDraftTypedUsage(badRoot).length >= 1, "LINT-DRAFT-CHECK-1 must fail on bad fixture");
    assert.ok(checkSshTimeoutsAndConfirm(badRoot).length >= 3, "LINT-SSH-TIMEOUT-1 must fail on bad fixture");
    assert.ok(checkGitRemoteErrorParsing(badRoot).length >= 2, "LINT-GIT-REMOTE-ERR-1 must fail on bad fixture");

    assert.deepEqual(checkRestartLockUsage(REPO_ROOT), []);
    assert.deepEqual(checkDraftTypedUsage(REPO_ROOT), []);
    assert.deepEqual(checkSshTimeoutsAndConfirm(REPO_ROOT), []);
    assert.deepEqual(checkGitRemoteErrorParsing(REPO_ROOT), []);
  } finally {
    fs.rmSync(badRoot, { recursive: true, force: true });
  }
});

test("CORRECT2: remote-refresh-err SSOT, pollThrottleMs cap, and LINT-REMOTE-REFRESH-1 / LINT-POLL-BACKOFF-1 / LINT-REMOTE-EXEC-TIMEOUT-1 catch bad code and pass on HEAD", async () => {
  const {
    checkRemoteRefreshErrorHandling,
    checkPollThrottleBackoff,
    checkRemoteExecTimeouts,
  } = await import("../scripts/lint-invariants.mjs");
  const {
    isTransientRefreshError,
    formatRefreshError,
    pollThrottleMs,
  } = await import("../overlay/mods/git-panel/remote-refresh-err.js");

  // 1. Behavioral contracts of remote-refresh-err.js SSOT
  assert.equal(isTransientRefreshError("`herdr.exec`: sh took longer than 30 s on ssh-box and was stopped"), true);
  assert.equal(isTransientRefreshError("core: ssh-box sent nothing for 45 s: line given up"), true);
  assert.equal(isTransientRefreshError("fatal: Permission denied"), false);
  assert.equal(
    formatRefreshError("`herdr.exec`: sh took longer than 30 s on ssh-box and was stopped", "ssh-box"),
    "远程机 ssh-box 响应超时（>30s），恢复连接后会自动刷新",
  );
  assert.equal(formatRefreshError("fatal: Permission denied", "ssh-box"), "fatal: Permission denied");
  assert.equal(pollThrottleMs(0), 0);
  assert.equal(pollThrottleMs(500), 2000);
  assert.equal(pollThrottleMs(30000), 30000, "30s timeout must cap poll backoff at 30s instead of 120s");

  // 2. Synthetic bad fixtures prove all 3 new lint gates catch violations and HEAD has 0 violations
  const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-correct2-lint-"));
  try {
    const mk = (rel, content) => {
      const full = path.join(badRoot, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };
    mk("overlay/mods/git-panel/main.js", "if (now - this.last < this.cost * 4) return;\nif (this.root) { this.note = { error: String(err?.message ?? err), at: Date.now() }; }\n");
    mk("overlay/mods/git-diff/main.js", "if (Date.now() - this.listedAt < (this.cost ?? 0) * 4) return;\nif (this.req === req) this.error = String(e?.message ?? e);\nexec('sh', ['-c', 'true'], { cwd: req.root, on: req.on });\n");
    mk("overlay/mods/file-explorer/main.js", "if (!this.entries.size || force) this.error = String(e?.message ?? e);\nexec('sh', ['-c', 'ls'], { on });\n");

    assert.ok(checkRemoteRefreshErrorHandling(badRoot).length >= 6, "LINT-REMOTE-REFRESH-1 must fail on bad fixture");
    assert.ok(checkPollThrottleBackoff(badRoot).length >= 4, "LINT-POLL-BACKOFF-1 must fail on bad fixture");
    assert.ok(checkRemoteExecTimeouts(badRoot).length >= 2, "LINT-REMOTE-EXEC-TIMEOUT-1 must fail on bad fixture");

    assert.deepEqual(checkRemoteRefreshErrorHandling(REPO_ROOT), []);
    assert.deepEqual(checkPollThrottleBackoff(REPO_ROOT), []);
    assert.deepEqual(checkRemoteExecTimeouts(REPO_ROOT), []);
  } finally {
    fs.rmSync(badRoot, { recursive: true, force: true });
  }
});
