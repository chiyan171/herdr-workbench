import test from "node:test";
import assert from "node:assert/strict";
import { mulberry32 } from "./fuzz-rng.mjs";
import { readFileSync, existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import {
  BARE_SHELL_KEYS,
  COMPACT_AGENT_REGISTRY,
  COMPACT_PRESETS,
  SH_COMPACT_STATE,
  compactOutcome,
  decideCompactAction,
  detectTerminalAgent,
  findCompactPreset,
  isCompactCommandText,
  isShellKey,
  normalizeAgentKey,
  resolveCompactCommand,
} from "../overlay/mods/agent-orchestrator/compact-core.js";
import {
  claimNextItem,
  createQueueStore,
  enqueueItem,
  enqueueItemFront,
  finishInFlight,
  hasQueuedCompact,
} from "../overlay/mods/agent-orchestrator/queue-core.js";
import { adaptKeysForPlatform, mergeKeys } from "../scripts/install-lib.mjs";

test("AC1: Agent alias normalization, registry coverage, focus handling, and bare shell rejection", () => {
  assert.equal(SH_COMPACT_STATE, "agent-orchestrator.compact-state");
  assert.equal(COMPACT_PRESETS.length, 4);
  assert.deepEqual(COMPACT_PRESETS.map((p) => p.id), ["default", "code", "todo", "queue"]);
  assert.equal(findCompactPreset("code").id, "code");
  assert.equal(findCompactPreset("missing").id, "default");

  const aliasCases = [
    ["claude", "claude"],
    ["claude-code", "claude"],
    ["Claude Code", "claude"],
    ["agy", "antigravity"],
    ["antigravity-cli", "antigravity"],
    ["Antigravity CLI", "antigravity"],
    ["codex", "codex"],
    ["OpenAI Codex", "codex"],
    ["pi", "pi"],
    ["opencode", "opencode"],
    ["gemini", "gemini"],
    ["Gemini CLI", "gemini"],
    ["/usr/local/bin/claude", "claude"],
    ["-zsh", "zsh"],
    ["/bin/zsh", "zsh"],
    ["C:\\Windows\\System32\\cmd.exe", "cmd"],
    ["pwsh.exe", "pwsh"],
  ];
  for (const [raw, expected] of aliasCases) {
    assert.equal(normalizeAgentKey(raw), expected, `normalizeAgentKey(${raw})`);
  }

  for (const key of [
    "claude", "antigravity", "codex", "pi", "opencode", "gemini",
    "kimi", "cursor", "copilot-cli", "goose", "crush", "vibe", "grok", "kiro",
  ]) {
    assert.ok(COMPACT_AGENT_REGISTRY[key]?.supported, `registry should support ${key}`);
  }

  const claudeFocused = resolveCompactCommand("claude-code", "保留代码改动与验证结论");
  assert.equal(claudeFocused.ok, true);
  assert.equal(claudeFocused.command, "/compact");
  assert.equal(claudeFocused.supportsFocus, true);
  assert.equal(claudeFocused.focusApplied, true);
  assert.equal(claudeFocused.text, "/compact 保留代码改动与验证结论");

  const agyRes = resolveCompactCommand("agy", "keep tests");
  assert.equal(agyRes.agentKey, "antigravity");
  assert.equal(agyRes.text, "/compact keep tests");

  const codexRes = resolveCompactCommand("openai codex", "focus todo");
  assert.equal(codexRes.ok, true);
  assert.equal(codexRes.agentKey, "codex");
  assert.equal(codexRes.command, "/compact");
  assert.equal(codexRes.supportsFocus, false);
  assert.equal(codexRes.focusApplied, false);
  assert.equal(codexRes.text, "/compact");

  const piRes = resolveCompactCommand("pi", "keep diff");
  assert.equal(piRes.text, "/compact keep diff");

  const opencodeRes = resolveCompactCommand("opencode", "should be dropped");
  assert.equal(opencodeRes.ok, true);
  assert.equal(opencodeRes.command, "/compact");
  assert.equal(opencodeRes.supportsFocus, false);
  assert.equal(opencodeRes.focusApplied, false);
  assert.equal(opencodeRes.text, "/compact");

  const geminiRes = resolveCompactCommand("gemini cli", "should be dropped");
  assert.equal(geminiRes.ok, true);
  assert.equal(geminiRes.agentKey, "gemini");
  assert.equal(geminiRes.command, "/compress");
  assert.equal(geminiRes.supportsFocus, false);
  assert.equal(geminiRes.focusApplied, false);
  assert.equal(geminiRes.text, "/compress");

  const unknownAgent = resolveCompactCommand("custom-next-agent", "keep notes");
  assert.equal(unknownAgent.ok, true);
  assert.equal(unknownAgent.command, "/compact");
  assert.equal(unknownAgent.text, "/compact keep notes");

  for (const sh of ["zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "pwsh", "powershell", "cmd", "nu", "nushell"]) {
    assert.equal(BARE_SHELL_KEYS.has(sh), true, `${sh} must be in BARE_SHELL_KEYS`);
    assert.equal(isShellKey(sh), true);
    const r = resolveCompactCommand(sh, "ignored");
    assert.equal(r.ok, false, `shell ${sh} must not be supported`);
    assert.equal(r.supported, false);
    assert.equal(r.reason, "shell");
  }

  assert.equal(isCompactCommandText("/compact"), true);
  assert.equal(isCompactCommandText("  /compact 保留要点 "), true);
  assert.equal(isCompactCommandText("/compress"), true);
  assert.equal(isCompactCommandText("/COMPRESS"), true);
  assert.equal(isCompactCommandText("please /compact"), false);
  assert.equal(isCompactCommandText("/compactor"), false);
  assert.equal(isCompactCommandText(""), false);
});

test("AC2: decideCompactAction covers every state and upholds safety invariants across 200 fuzz rounds", () => {
  assert.equal(decideCompactAction({ terminal: "" }).code, "no-terminal");
  assert.equal(decideCompactAction({ terminal: "t1", isShell: true, agentKey: "claude" }).code, "shell");
  assert.equal(decideCompactAction({ terminal: "t1", isShell: false, agentKey: "zsh" }).code, "shell");
  assert.equal(decideCompactAction({ terminal: "t1", isRestarting: true, status: "idle", agentKey: "claude" }).code, "restarting");
  assert.equal(decideCompactAction({ terminal: "t1", status: "blocked", agentKey: "claude" }).code, "blocked");

  const already = decideCompactAction({
    terminal: "t1",
    status: "working",
    agentKey: "claude",
    existingQueueItems: [{ id: "q1", text: "/compact" }],
  });
  assert.equal(already.action, "noop");
  assert.equal(already.code, "already-queued");

  const working = decideCompactAction({
    terminal: "t1",
    status: "working",
    agentKey: "agy",
    existingQueueItems: [{ id: "q1", text: "run tests" }],
  });
  assert.equal(working.action, "enqueue-front");
  assert.equal(working.text, "/compact");

  const forced = decideCompactAction({
    terminal: "t1",
    status: "idle",
    agentKey: "gemini",
    forceQueue: true,
    focusNote: "ignored for gemini",
  });
  assert.equal(forced.action, "enqueue-front");
  assert.equal(forced.text, "/compress");

  for (const st of ["idle", "done", ""]) {
    const sendNow = decideCompactAction({
      terminal: "t1",
      status: st,
      agentKey: "claude",
      focusNote: "保留核心改动",
    });
    assert.equal(sendNow.action, "send-now");
    assert.equal(sendNow.text, "/compact 保留核心改动");

    const codexSendNow = decideCompactAction({
      terminal: "t1",
      status: st,
      agentKey: "codex",
      focusNote: "保留核心改动",
    });
    assert.equal(codexSendNow.action, "send-now");
    assert.equal(codexSendNow.text, "/compact");
  }

  // 200-round adversarial invariant sweep: unsafe states NEVER dispatch or enqueue.
  const statuses = ["idle", "done", "working", "blocked", ""];
  const agents = ["claude", "agy", "codex", "gemini", "opencode", "zsh", "pwsh", "unknown-agent"];
  for (let i = 0; i < 200; i++) {
    const terminal = i % 13 === 0 ? "" : `t${i}`;
    const status = statuses[i % statuses.length];
    const agentKey = agents[i % agents.length];
    const isShell = i % 7 === 0;
    const isRestarting = i % 11 === 0;
    const forceQueue = i % 5 === 0;
    const existingQueueItems = i % 6 === 0 ? [{ text: "/compact" }] : [{ text: "other prompt" }];

    const d = decideCompactAction({ terminal, status, agentKey, isShell, isRestarting, existingQueueItems, forceQueue });
    if (!terminal || isShell || isShellKey(agentKey) || isRestarting || status === "blocked") {
      assert.equal(d.action, "reject", `unsafe combo must reject at round ${i}`);
    } else if (existingQueueItems.some((x) => isCompactCommandText(x.text))) {
      assert.equal(d.action, "noop", `duplicate queued compact must noop at round ${i}`);
    } else if (forceQueue || status === "working") {
      assert.equal(d.action, "enqueue-front");
      assert.ok(isCompactCommandText(d.text));
    } else {
      assert.equal(d.action, "send-now");
      assert.ok(isCompactCommandText(d.text));
    }
  }
});

test("AC3: detectTerminalAgent classifies live agents, shell-hosted agents, exited-to-shell, and bare shells", () => {
  assert.deepEqual(
    detectTerminalAgent({ state: "live", status: { app: "claude", state: "idle" }, program: { key: "claude", agent: true, shell: false } }),
    { isShell: false, agentKey: "claude" },
  );
  // Agent launched inside a shell wrapper
  assert.deepEqual(
    detectTerminalAgent({ state: "live", status: { app: "codex", state: "working" }, program: { key: "zsh", shell: true }, foreground: { name: "codex" } }),
    { isShell: false, agentKey: "codex" },
  );
  // Agent exited back to bare shell: must reject even if stale UI hint says claude
  assert.deepEqual(
    detectTerminalAgent(
      { state: "live", status: null, program: { key: "zsh", shell: true }, foreground: { name: "zsh" } },
      { hintAgent: "claude" },
    ),
    { isShell: true, agentKey: "zsh" },
  );
  // Bare PowerShell on Windows
  assert.deepEqual(
    detectTerminalAgent({ state: "live", status: null, program: { key: "pwsh", shell: true }, foreground: { name: "pwsh.exe" } }),
    { isShell: true, agentKey: "pwsh" },
  );
  // Unknown live agent with active status
  assert.deepEqual(
    detectTerminalAgent({ state: "live", status: { state: "idle" }, program: { key: "my-agent", agent: true } }),
    { isShell: false, agentKey: "my-agent" },
  );
});

test("AC4: enqueueItemFront prioritizes head insertion, deduplicates trimmed text, and integrates with hasQueuedCompact", () => {
  const store = createQueueStore();
  assert.equal(hasQueuedCompact(store, "t1"), false);

  const p1 = enqueueItem(store, "t1", "first task", 100);
  const p2 = enqueueItem(store, "t1", "second task", 200);
  assert.ok(p1 && p2);
  assert.equal(hasQueuedCompact(store, "t1"), false);

  const c1 = enqueueItemFront(store, "t1", "  /compact 保留关键改动  ", 300);
  assert.equal(c1.duplicate, false);
  assert.equal(c1.item.text, "/compact 保留关键改动");
  assert.equal(store.byTerminal.t1.items[0].id, c1.item.id);
  assert.deepEqual(store.byTerminal.t1.items.map((x) => x.text), ["/compact 保留关键改动", "first task", "second task"]);
  assert.equal(hasQueuedCompact(store, "t1", isCompactCommandText), true);

  // Exact trimmed duplicate returns existing item without inserting again.
  const dup = enqueueItemFront(store, "t1", "/compact 保留关键改动", 400);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.item.id, c1.item.id);
  assert.equal(store.byTerminal.t1.items.length, 3);

  // Head item is claimed first; hasQueuedCompact stays true while in-flight, clears on success.
  const claimed = claimNextItem(store, "t1", 500);
  assert.equal(claimed.id, c1.item.id);
  assert.equal(hasQueuedCompact(store, "t1", isCompactCommandText), true);
  finishInFlight(store, "t1", true);
  assert.equal(hasQueuedCompact(store, "t1", isCompactCommandText), false);
  assert.deepEqual(store.byTerminal.t1.items.map((x) => x.text), ["first task", "second task"]);
});

test("AC5: Hotkeys, palette entry, SVG icon, and cross-mod integration contracts", () => {
  const keys = JSON.parse(readFileSync(new URL("../overlay/keys.json", import.meta.url), "utf8"));
  assert.equal(keys.global["cmd-alt-k"], "agent-orchestrator.compact-active");

  const winKeys = adaptKeysForPlatform(keys, "win32");
  assert.equal(winKeys.global["alt-shift-c"], "agent-orchestrator.compact-active");
  const mergedWin = mergeKeys({ global: {} }, keys, { platform: "win32" });
  assert.equal(mergedWin.global["alt-shift-c"], "agent-orchestrator.compact-active");

  const modJson = JSON.parse(readFileSync(new URL("../overlay/mods/agent-orchestrator/mod.json", import.meta.url), "utf8"));
  assert.ok(
    modJson.palette.some((e) => e.command === "agent-orchestrator.compact-active"),
    "agent-orchestrator/mod.json must register compact-active palette command",
  );

  const svgUrl = new URL("../overlay/mods/pane-names/compact.svg", import.meta.url);
  assert.equal(existsSync(svgUrl), true, "pane-names/compact.svg must exist");
  const svgSrc = readFileSync(svgUrl, "utf8");
  assert.match(svgSrc, /viewBox="0 0 24 24"/);
  assert.match(svgSrc, /stroke-width="2"/);

  const aoSrc = readFileSync(new URL("../overlay/mods/agent-orchestrator/main.js", import.meta.url), "utf8");
  assert.ok(aoSrc.includes('cmd === "compact-active"'));
  assert.ok(aoSrc.includes('op.kind === "compact"'));
  assert.ok(aoSrc.includes("SH_COMPACT_STATE"));
  const hcSendBlock = aoSrc.slice(aoSrc.indexOf("function hcSendClean("), aoSrc.indexOf("async function hcGetJson("));
  assert.ok(hcSendBlock.includes("send") && !hcSendBlock.includes("--force"), "hcSendClean must never pass --force");

  const pnSrc = readFileSync(new URL("../overlay/mods/pane-names/main.js", import.meta.url), "utf8");
  assert.ok(pnSrc.includes("ph-compact-${pane}"));
  assert.ok(pnSrc.includes("compactMenu"));
  assert.ok(pnSrc.includes("props()?.compactMenu"));
  assert.ok(pnSrc.includes('kind: "compact"'));
  assert.ok(pnSrc.includes("mods/pane-names/compact.svg"));
  assert.ok(pnSrc.includes("SH_COMPACT_STATE"));
});

test("AC6: executeCompactOp survives a send the person holds up by typing on macOS & Windows, and cuts it off before herdr-core types behind their text", async () => {
  const aoMainHref = new URL("../overlay/mods/agent-orchestrator/main.js", import.meta.url).href;
  const driver = `
    import assert from "node:assert/strict";
    import { register } from "node:module";

    const state = {
      platform: "macos",
      simulatedSendMs: 45000,
      notifications: [],
      sharedMap: new Map(),
      execCalls: [],
      terminals: [{ address: "t158", state: "live", status: { app: "antigravity", state: "idle" }, program: { key: "antigravity", agent: true, shell: false } }],
      panes: [],
    };
    globalThis.__COMPACT_TEST__ = state;

    const hookSrc = \`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === "herdr" || specifier === "gpui-kit" || specifier === "gpui-base") {
          return { url: "mock:///" + specifier + ".mjs", shortCircuit: true };
        }
        return nextResolve(specifier, context);
      }
      export async function load(url, context, nextLoad) {
        if (url === "mock:///gpui-kit.mjs") {
          return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({});" };
        }
        if (url === "mock:///gpui-base.mjs") {
          return {
            format: "module",
            shortCircuit: true,
            source: \\\`
              const mk = () => ({ on() {}, set_value() {}, value() { return ""; } });
              export const v_flex = () => ({});
              export const h_flex = () => ({});
              export const Input = () => ({});
              export const Textarea = () => ({});
              export const Scrollbar = () => ({});
              export const v_virtual_list = () => ({});
              export const InputState = { new: mk };
              export const TextareaState = { new: mk };
            \\\`,
          };
        }
        if (url === "mock:///herdr.mjs") {
          return {
            format: "module",
            shortCircuit: true,
            source: \\\`
              const S = () => globalThis.__COMPACT_TEST__;
              export const appHome = () => "/tmp/herdr-compact-test";
              export const home = () => "/tmp";
              export const checking = () => false;
              export const closeOverlay = () => {};
              export const openOverlay = () => {};
              export const run = () => {};
              export const nextCommand = () => new Promise(() => {});
              export const keys = () => [];
              export const focused = () => S().focused || { pane: "p1", terminal: "t158", cwd: "/tmp" };
              export const props = () => ({});
              export const spaces = () => [{ id: "sp1", active: true, folder: "/tmp", tabs: [{ id: "tb1", active: true }] }];
              export const terminals = () => S().terminals;
              export const panes = () => S().panes;
              export const machines = () => [];
              export const theme = () => ({});
              export const window = () => ({ platform: S().platform });
              export const shared = (k) => S().sharedMap.get(k);
              export const setShared = (k, v) => S().sharedMap.set(k, v);
              export const notify = (n) => S().notifications.push(n);
              export const readTextFile = async () => null;
              export const writeTextFile = async () => null;
              export const hc = async () => ({ code: 0, stdout: "> ", stderr: "" });
              export const exec = async (cmd, args = [], opts = {}) => {
                const s = S();
                s.execCalls.push({ cmd, args, opts });
                const joined = [cmd, ...args].join(" ");
                if (joined.includes("where.exe") || joined.includes("command -v")) {
                  return { code: 0, stdout: "hc", stderr: "" };
                }
                if (joined.includes(" get ") && joined.includes("--json")) {
                  return {
                    code: 0,
                    stdout: JSON.stringify({
                      address: "t158",
                      state: "live",
                      status: { app: "antigravity", state: "idle" },
                      foreground: { name: "agy" },
                      turn: s.execCalls.some((c) => c.args.includes("t158") && c.args.some((a) => /agent-send/.test(a))) ? 10 : 9,
                    }),
                    stderr: "",
                  };
                }
                if (joined.includes("send")) {
                  const timeoutMs = Number(args[2]);
                  if (timeoutMs >= opts.timeout) throw new Error("the exec ends before the send does");
                  if (timeoutMs < s.simulatedSendMs) {
                    return { code: 1, stdout: "", stderr: '{"error":{"kind":"timeout","said":"55 秒内没有发完"}}' };
                  }
                  return { code: 0, stdout: '{"started":true,"status":"idle","turn":9}', stderr: "" };
                }
                return { code: 0, stdout: "", stderr: "" };
              };
            \\\`,
          };
        }
        return nextLoad(url, context);
      }
    \`;
    register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));

    const { default: AgentOrchestrator } = await import(${JSON.stringify(aoMainHref)});
    const mod = new AgentOrchestrator();
    const pending = [];
    let captureSpawns = false;
    const cx = {
      focus_handle: () => ({}),
      notify: () => {},
      sleep: async () => {},
      timer: { every: () => {} },
      spawn: (fn) => {
        const p = Promise.resolve().then(() => fn(cx));
        if (captureSpawns) pending.push(p);
      },
    };
    mod.init({}, cx);
    captureSpawns = true;

    // 1. macOS/Unix: headless focus compact falls back to hc send (their own text sent after 35s + post-Enter) -> must succeed without timeout.
    state.platform = "macos";
    state.simulatedSendMs = 45000;
    state.notifications.length = 0;
    state.execCalls.length = 0;
    mod.executeCompactOp({ kind: "compact", terminal: "t158", preset: "code" }, cx);
    await Promise.all(pending.splice(0));
    const macToast = state.notifications.at(-1);
    assert.equal(macToast?.title, "上下文已压缩", "macOS compact should succeed, got: " + JSON.stringify(macToast));
    const macSendCall = state.execCalls.find((c) => [c.cmd, ...c.args].join(" ").includes("send"));
    assert.ok(macSendCall, "macOS headless focus compact must invoke hc send");
    assert.equal([macSendCall.cmd, ...macSendCall.args].join(" ").includes("--force"), false, "macOS compact must never pass --force");
    assert.equal(state.sharedMap.get("agent-orchestrator.compact-state")?.t158, undefined, "sending state must clear after macOS completion");

    // 2. Windows: same send -> must succeed without timeout.
    state.platform = "windows";
    state.simulatedSendMs = 45000;
    state.notifications.length = 0;
    state.execCalls.length = 0;
    mod.executeCompactOp({ kind: "compact", terminal: "t158", preset: "code" }, cx);
    await Promise.all(pending.splice(0));
    const winToast = state.notifications.at(-1);
    assert.equal(winToast?.title, "上下文已压缩", "Windows compact should succeed, got: " + JSON.stringify(winToast));
    const winSendCall = state.execCalls.find((c) => [c.cmd, ...c.args].join(" ").includes("send"));
    assert.ok(winSendCall, "Windows headless focus compact must invoke hc send");
    assert.equal([winSendCall.cmd, ...winSendCall.args].join(" ").includes("--force"), false, "Windows compact must never pass --force");
    assert.equal(state.sharedMap.get("agent-orchestrator.compact-state")?.t158, undefined, "sending state must clear after Windows completion");

    // 3. Paired failure case: at 60s (draft_wait) the core would send their text too. The cut warns and releases the sending lock so retry works.
    state.platform = "macos";
    state.simulatedSendMs = 60000;
    state.notifications.length = 0;
    mod.executeCompactOp({ kind: "compact", terminal: "t158", preset: "code" }, cx);
    await Promise.all(pending.splice(0));
    const failToast = state.notifications.at(-1);
    assert.equal(failToast?.title, "发送压缩指令未完成");
    assert.match(failToast?.body, /55 秒内没有发完/);
    assert.equal(failToast?.level, "warning");
    assert.equal(state.sharedMap.get("agent-orchestrator.compact-state")?.t158, undefined, "sending lock must clear after genuine timeout");
    console.log("AC6_OK");
  `;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", driver], { timeout: 15000 });
  assert.ok(stdout.includes("AC6_OK"));
});

test("AC7: a compact goes to the agent in one piece, whatever is on show, and the toast says what the agent made of it", async () => {
  const aoMainHref = new URL("../overlay/mods/agent-orchestrator/main.js", import.meta.url).href;
  const pnMainHref = new URL("../overlay/mods/pane-names/main.js", import.meta.url).href;
  const driver = `
    import assert from "node:assert/strict";
    import { register } from "node:module";

    const state = {
      platform: "macos",
      clipboard: "keep-my-clipboard",
      clipboardReads: 0,
      clipboardWrites: [],
      runCalls: [],
      sleepCalls: [],
      execCalls: [],
      notifications: [],
      overlays: [],
      sharedMap: new Map(),
      agent: null,
      spaces: [{ id: "sp1", active: true, folder: "/tmp", tabs: [{ id: "tb1", active: true }, { id: "tb2", active: false }] }],
      terminals: [{ address: "t158", state: "live", status: { app: "antigravity", state: "idle" }, program: { key: "antigravity", agent: true, shell: false } }],
      panes: [{ pane: "p1", tab: "tb1", focused: true, terminal: "t158", status: "idle", program: { key: "antigravity", agent: true, shell: false } }],
    };
    globalThis.__AC7_TEST__ = state;

    const hookSrc = \`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === "herdr" || specifier === "gpui-kit" || specifier === "gpui-base") {
          return { url: "mock:///" + specifier + ".mjs", shortCircuit: true };
        }
        return nextResolve(specifier, context);
      }
      export async function load(url, context, nextLoad) {
        if (url === "mock:///gpui-kit.mjs") {
          return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({});" };
        }
        if (url === "mock:///gpui-base.mjs") {
          return {
            format: "module",
            shortCircuit: true,
            source: \\\`
              const mk = () => ({ on() {}, set_value() {}, value() { return ""; } });
              export const v_flex = () => ({});
              export const h_flex = () => ({});
              export const Input = () => ({});
              export const Textarea = () => ({});
              export const Scrollbar = () => ({});
              export const v_virtual_list = () => ({});
              export const InputState = { new: mk };
              export const TextareaState = { new: mk };
            \\\`,
          };
        }
        if (url === "mock:///herdr.mjs") {
          return {
            format: "module",
            shortCircuit: true,
            source: \\\`
              const S = () => globalThis.__AC7_TEST__;
              export const appHome = () => "/tmp/herdr-compact-ac7";
              export const home = () => "/tmp";
              export const checking = () => false;
              export const closeOverlay = () => {};
              export const openOverlay = (o) => S().overlays.push(o);
              export const run = (cmd, args) => {
                const s = S();
                s.runCalls.push({ cmd, args });
              };
              export const nextCommand = () => new Promise(() => {});
              export const keys = () => [];
              export const focused = () => S().focused || { pane: "p1", terminal: "t158", cwd: "/tmp" };
              export const props = () => ({});
              export const spaces = () => S().spaces;
              export const terminals = () => S().terminals;
              export const panes = () => S().panes;
              export const layout = () => ({});
              export const machines = () => [];
              export const theme = () => ({});
              export const window = () => ({ platform: S().platform });
              export const shared = (k) => S().sharedMap.get(k);
              export const setShared = (k, v) => S().sharedMap.set(k, v);
              export const notify = (n) => S().notifications.push(n);
              export const readTextFile = async () => null;
              export const writeTextFile = async () => null;
              export const hc = async () => ({ code: 0, stdout: S().agent.sent ? S().agent.after : "> ", stderr: "" });
              export const exec = async (cmd, args = [], opts = {}) => {
                const s = S();
                s.execCalls.push({ cmd, args, opts });
                const joined = [cmd, ...args].join(" ");
                if (joined.includes("where.exe") || joined.includes("command -v")) {
                  return { code: 0, stdout: "hc", stderr: "" };
                }
                if (joined.includes(" get ") && joined.includes("--json")) {
                  return {
                    code: 0,
                    stdout: JSON.stringify({
                      address: "t158",
                      state: "live",
                      foreground: { name: "agy" },
                      ...s.agent.look(),
                    }),
                    stderr: "",
                  };
                }
                if (joined.includes("agent-send.mjs")) {
                  s.agent.sent = true;
                  return { code: 0, stdout: JSON.stringify({ started: s.agent.runs, status: "idle", turn: 3 }), stderr: "" };
                }
                return { code: 0, stdout: "{}", stderr: "" };
              };
            \\\`,
          };
        }
        return nextLoad(url, context);
      }
    \`;
    register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));

    const { default: AgentOrchestrator } = await import(${JSON.stringify(aoMainHref)});
    const { default: Pane } = await import(${JSON.stringify(pnMainHref)});
    const mod = new AgentOrchestrator();
    mod.saveQueuesDisk = async () => ({ ok: true });
    const pending = [];
    let captureSpawns = false;
    const cx = {
      focus_handle: () => ({}),
      notify: () => {},
      sleep: async (ms) => { state.sleepCalls.push(ms); },
      read_from_clipboard: () => { state.clipboardReads++; return state.clipboard; },
      write_to_clipboard: (val) => { state.clipboardWrites.push(val); state.clipboard = val; },
      timer: { every: () => {} },
      spawn: (fn) => {
        const p = Promise.resolve().then(() => fn(cx));
        if (captureSpawns) pending.push(p);
      },
    };
    mod.init({}, cx);
    captureSpawns = true;

    // An agent that works on the command for three looks, then has one more turn; one that does not run it stays as it was.
    const agent = (after, { runs = true, status = { app: "antigravity", state: "idle" }, was = "idle" } = {}) => {
      let looks = 0;
      state.agent = {
        after, runs, sent: false,
        look() {
          if (!this.sent) return { status: was && { app: "antigravity", state: was }, turn: 3 };
          if (runs && ++looks <= 3) return { status: { app: "antigravity", state: "working" }, turn: 3 };
          return { status, turn: runs ? 4 : 3 };
        },
      };
      for (const list of [state.runCalls, state.sleepCalls, state.execCalls, state.notifications, state.clipboardWrites]) list.length = 0;
      state.clipboardReads = 0;
    };
    const sends = () => state.execCalls.filter((c) => c.args.some((x) => /agent-send\.mjs/.test(x))).map((c) => c.args.slice(-2));
    const inOnePiece = (text) => {
      assert.deepEqual(sends(), [["t158", text]]);
      assert.deepEqual(state.runCalls, [], "no key, paste, tab or focus change");
      assert.equal(state.clipboardReads + state.clipboardWrites.length, 0, "the clipboard is the person's");
    };
    const compact = async (op = {}) => { mod.executeCompactOp({ kind: "compact", terminal: "t158", preset: "default", ...op }, cx); await Promise.all(pending.splice(0)); return state.notifications.map((n) => n.title); };
    const attached = state.panes, focus = "/compact 保留当前代码改动、关键决策、未完成事项与验证结论";

    for (const platform of ["macos", "windows"]) {
      for (const panes of [attached, []]) {
        Object.assign(state, { platform, panes });
        agent("Conversation compacted");
        assert.deepEqual(await compact(), ["上下文已压缩"]);
        inOnePiece("/compact");
        agent("Conversation compacted");
        await compact({ preset: "code" });
        inOnePiece(focus);
      }
    }
    Object.assign(state, { platform: "macos", panes: attached });

    // The button stays lit, and a second click sends nothing, until the agent is through.
    agent("Conversation compacted");
    const slow = cx.sleep; let during;
    cx.sleep = async (ms) => { if (state.agent.sent) { during ??= state.sharedMap.get("agent-orchestrator.compact-state")?.t158?.status; mod.executeCompactOp({ kind: "compact", terminal: "t158" }, cx); } return slow(ms); };
    await compact();
    cx.sleep = slow;
    assert.equal(during, "sending");
    assert.equal(sends().length, 1);
    assert.equal(state.sharedMap.get("agent-orchestrator.compact-state")?.t158, undefined);

    agent("> /automation", { runs: false });
    assert.deepEqual(await compact(), ["压缩没有执行"]);
    agent("Error", { status: { app: "pi", state: "error", msg: "Compaction failed: 400 mock refused" } });
    assert.deepEqual(await compact(), ["压缩没有成功"]);
    assert.match(state.notifications[0].body, /400 mock refused/);

    // It may be asked again after that: an agent whose last turn failed waits for input like any other.
    agent("Conversation compacted", { was: "error" });
    assert.deepEqual(await compact(), ["上下文已压缩"]);
    assert.ok(state.execCalls.some((c) => c.args.some((x) => /(^|,)error(,|$)/.test(x))));

    // An agent that reports no status can't be followed.
    agent("", { runs: false, status: null, was: "" });
    assert.deepEqual(await compact(), ["已发送压缩指令"]);

    // From the queue it goes the same way.
    for (const text of ["/compact", focus]) {
      agent("Conversation compacted");
      const item = { id: "q1", text };
      mod.queueStore.byTerminal.t158 = { items: [], inFlight: true, inFlightItem: item, paused: false };
      mod.deliverQueuedItem("t158", item, cx);
      while (pending.length) await Promise.all(pending.splice(0));
      inOnePiece(text);
      assert.deepEqual(state.notifications.map((n) => n.title), ["Prompt Queue 已自动投递", "上下文已压缩"]);
    }

    // The shortcut names no terminal: it is the focused one, not the first.
    agent("Conversation compacted");
    state.terminals = ["t001", "t158"].map((address) => ({ address, state: "live", status: "idle", program: { key: "antigravity", agent: true, shell: false } }));
    state.focused = { space: "sp1", tab: "tb2", pane: "p2", terminal: "t158", cwd: "/tmp" };
    await compact({ terminal: undefined });
    inOnePiece("/compact");

    // Case 7: pane-names openCompactMenu marks Codex variants as supportsFocus: false (matching compact-core).
    const paneView = new Pane();
    for (const key of ["codex", "codex-cli", "codex cli", "openai codex", "openai-codex"]) {
      state.overlays.length = 0;
      paneView.openCompactMenu({ pane: "p1", terminal: "t158", status: "idle", program: { key } }, { id: "sp1" });
      assert.equal(state.overlays.length, 1);
      assert.equal(state.overlays[0].props.compactMenu.supportsFocus, false, key + " must set supportsFocus: false");
      assert.equal(state.overlays[0].props.compactMenu.cmdHint, "/compact");
    }
    state.overlays.length = 0;
    paneView.openCompactMenu({ pane: "p1", terminal: "t158", status: "idle", program: { key: "claude" } }, { id: "sp1" });
    assert.equal(state.overlays[0].props.compactMenu.supportsFocus, true, "claude must keep supportsFocus: true");

    console.log("AC7_OK");
  `;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", driver], { timeout: 15000 });
  assert.ok(stdout.includes("AC7_OK"));

  // Static guard on pane-names/main.js
  const pnSrc = readFileSync(new URL("../overlay/mods/pane-names/main.js", import.meta.url), "utf8");
  const openMenuBlock = pnSrc.slice(pnSrc.indexOf("openCompactMenu("), pnSrc.indexOf("renderCompactMenu("));
  assert.ok(openMenuBlock.includes("isCodex"), "openCompactMenu must detect Codex");
  assert.ok(openMenuBlock.includes("!isGemini && !isOpencode && !isCodex"), "openCompactMenu must exclude Codex from supportsFocus");
});

test("AC8: compactOutcome reads what the real agents print", () => {
  const box = ["────────", "❯", "────────", "  ⏵⏵ auto mode on (shift+tab to cycle)"];
  const said = (...lines) => ({ ran: true, status: { state: "done" }, screen: [...lines, ...box].join("\n") });
  // Claude Code 2.1.358, Codex 0.174.0, OpenCode 2.4.5, agy 1.6.4 and Pi 1.11.0
  for (const ok of [
    ["❯ /compact", "  ⎿  Compacted (ctrl+o to see full summary)"],
    ["• Context compacted · 0s", "  Worked for <1s • 4:13 PM"],
    ["  ──────── Compaction ────────", "     Objective", "     - fix the login bug"],
    ["──── Conversation compacted ────", "5 steps summarized · context 5 → ~16.2k (3 summary) · took 0s"],
    [" [compaction]", " Compacted from 1,811 tokens (ctrl+o to expand)"],
    ["     a summary so long that its heading is off the screen"],
    // An older attempt further up.
    ["  ──────── ✗ Compaction ────────", "     mock refused", "  more", "  ──────── Compaction ────────", "     Objective"],
    ["  ⎿  Error during compaction: API Error: 400", "❯ /compact", "  ⎿  Compacted (ctrl+o to see full summary)"],
  ]) assert.equal(compactOutcome(said(...ok)).kind, "done", ok.join(" / "));

  assert.deepEqual(compactOutcome(said("❯ /compact", "  ⎿  Error during compaction: API Error: 400 mock refused")), { kind: "failed", reason: "Error during compaction: API Error: 400 mock refused" });
  assert.deepEqual(compactOutcome(said("  ──────── ✗ Compaction ────────", "     mock refused")), { kind: "failed", reason: "mock refused" });
  assert.equal(compactOutcome(said("❯ /compact", "  ⎿  Error: No messages to compact")).kind, "empty");
  assert.equal(compactOutcome({ ran: true, status: { state: "error", msg: "Compaction failed: Nothing to compact (session too small)" }, screen: "" }).kind, "empty");
  assert.deepEqual(compactOutcome({ ran: true, status: { state: "error" }, screen: "■ mock refused\n› Ask Codex to do anything" }), { kind: "failed", reason: "mock refused" });

  // Claude keeps the error of the turn before, also when the compaction after it went well.
  assert.equal(compactOutcome({ ran: true, status: { state: "error", msg: "API Error: 400 mock refused" }, screen: "∷ API Error: 400 mock refused\n❯ /compact\n  ⎿  Compacted (ctrl+o to see full summary)" }).kind, "done");
  const agy = "agent executor error: pre-invocation hook: context summarization: Error 400";
  assert.deepEqual(compactOutcome({ ran: true, status: { state: "error", msg: agy }, screen: `── Conversation compacted ──\n> /compact\n⚠ ${agy}\n>` }), { kind: "failed", reason: agy });
  assert.equal(compactOutcome(said("• Context compacted · 0s", "⚠ Heads up: Long threads and multiple compactions can cause the model to be less accurate.")).kind, "done", "a warning is no failure");
  assert.deepEqual(compactOutcome({ ran: true, status: { state: "error", msg: "no such model" }, screen: "" }), { kind: "failed", reason: "no such model" });

  assert.equal(compactOutcome({ ran: false, status: { state: "idle" }, screen: "> Nothing to compact yet.\n? for shortcuts" }).kind, "empty");
  assert.equal(compactOutcome({ ran: false, status: { state: "idle" }, screen: "Conversation compacted\n┃  /automation" }).kind, "not-run", "an older success is no proof");
});

test("AC9: the message says what became of the last compaction, whatever was tried before it and whatever stands around it", () => {
  // What Claude Code, Codex, OpenCode, agy and Pi write at the end of one.
  const SAID = {
    done: [["  ⎿  Compacted (ctrl+o to see full summary)"], ["• Context compacted · 0s"], ["  ──────── Compaction ────────"], ["──── Conversation compacted ────"], [" Compacted from 1,811 tokens (ctrl+o to expand)"]],
    failed: [["  ⎿  Error during compaction: API Error: 400 WHY"], ["  ──────── ✗ Compaction ────────", "     WHY"], ["⚠ agent executor error: pre-invocation hook: context summarization: Error 400 WHY"]],
    empty: [["  ⎿  Error: No messages to compact"], ["  Compaction failed: Nothing to compact (session too small)"]],
  };
  const TALK = ["     - fix the login bug", "● I read the file.", "$ npm test", "  12 passed", "⚠ Heads up: Long threads can make the model less accurate.", "     Objective", "正文"];
  for (let seed = 4900; seed < 5900; seed++) {
    const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)], talk = (n) => Array.from({ length: int(n) }, () => pick(TALK));
    const tried = Array.from({ length: 1 + int(3) }, () => pick(["done", "failed", "empty"])), why = (i) => `reason ${seed}-${i}`, last = tried.length - 1;
    const screen = [...tried.flatMap((kind, i) => [...talk(4), "❯ /compact", ...pick(SAID[kind]).map((l) => l.replace("WHY", why(i))), ...(kind === "done" ? talk(4) : [])]), "────────", "❯", "────────"].join("\n");
    // Claude keeps the error of a turn before, also when the compaction after it went well.
    const status = r() < 0.4 ? { state: "error", msg: `API Error: 400 ${why(0)}` } : { state: pick(["done", "idle"]) };
    const got = compactOutcome({ ran: true, status, screen }), at = `seed ${seed}: ${JSON.stringify(got)} for\n${screen}`;
    assert.equal(got.kind, tried[last], at);
    if (got.kind === "failed") assert.ok(got.reason.includes(why(last)), `the person is told why. ${at}`);
    // Nothing on the screen: the agent's own word is what there is. It never ran: an older success is no proof.
    if (status.state === "error") assert.deepEqual(compactOutcome({ ran: true, status, screen: talk(5).join("\n") }), { kind: "failed", reason: status.msg }, at);
    assert.notEqual(compactOutcome({ ran: false, status: { state: "idle" }, screen }).kind, "done", at);
  }
});
