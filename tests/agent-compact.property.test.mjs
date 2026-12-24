import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import {
  BARE_SHELL_KEYS,
  COMPACT_AGENT_REGISTRY,
  COMPACT_PRESETS,
  SH_COMPACT_STATE,
  decideCompactAction,
  detectTerminalAgent,
  findCompactPreset,
  isCompactCommandText,
  isShellKey,
  normalizeAgentKey,
  planCompactTransport,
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
                    }),
                    stderr: "",
                  };
                }
                if (joined.includes("send")) {
                  const timeoutMs = Number(args[2]);
                  if (timeoutMs >= opts.timeout) throw new Error("the exec ends before the send does");
                  if (timeoutMs < s.simulatedSendMs) {
                    return { code: 1, stdout: "", stderr: '{"error":{"kind":"timeout"}}' };
                  }
                  return { code: 0, stdout: '{"started":false,"status":"idle","turn":9}', stderr: "" };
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
    assert.equal(macToast?.title, "已发送压缩指令", "macOS compact should succeed, got: " + JSON.stringify(macToast));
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
    assert.equal(winToast?.title, "已发送压缩指令", "Windows compact should succeed, got: " + JSON.stringify(winToast));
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

test("AC7: planCompactTransport branches, native compact transports (send-key / hc-keys / paste-enter / background), and pane-names Codex supportsFocus", async () => {
  // 1. Pure planner coverage: all 4 transports, local vs remote, interactive vs background, empty text.
  assert.deepEqual(
    planCompactTransport({ text: "/compact", hasPane: true, isRemote: false, interactive: true }),
    { transport: "send-key", keys: ["/", "c", "o", "m", "p", "a", "c", "t", "enter"], enterDelayMs: 20 },
  );
  assert.deepEqual(
    planCompactTransport({ text: "  /COMPRESS  ", hasPane: true, isRemote: true, interactive: false }),
    { transport: "send-key", keys: ["/", "c", "o", "m", "p", "r", "e", "s", "s", "enter"], enterDelayMs: 50 },
  );
  assert.deepEqual(
    planCompactTransport({ text: "/compact", hasPane: false, isRemote: false, interactive: true }),
    { transport: "hc-keys", keys: ["/", "c", "o", "m", "p", "a", "c", "t", "enter"] },
  );
  assert.deepEqual(
    planCompactTransport({ text: "/compact 保留代码改动", hasPane: true, isRemote: false, interactive: true }),
    { transport: "paste-enter", text: "/compact 保留代码改动", gapMs: 60, restoreDelayMs: 60 },
  );
  assert.deepEqual(
    planCompactTransport({ text: "/compact keep tests", hasPane: true, isRemote: true, interactive: true }),
    { transport: "paste-enter", text: "/compact keep tests", gapMs: 120, restoreDelayMs: 60 },
  );
  assert.deepEqual(
    planCompactTransport({ text: "/compact 保留代码改动", hasPane: true, isRemote: false, interactive: false }),
    { transport: "hc-send", text: "/compact 保留代码改动" },
  );
  assert.deepEqual(
    planCompactTransport({ text: "/compact 保留代码改动", hasPane: false, isRemote: false, interactive: true }),
    { transport: "hc-send", text: "/compact 保留代码改动" },
  );
  assert.deepEqual(
    planCompactTransport({ text: "   ", hasPane: true, isRemote: false, interactive: true }),
    { transport: "hc-send", text: "" },
  );

  // 2. Runtime behavior of executeCompactOp & deliverQueuedItem across transports + fallbacks.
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
      failSendKey: false,
      failPaste: false,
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
                if (cmd === "terminal.send_key" && s.failSendKey) throw new Error("send_key unavailable");
                if (cmd === "terminal.paste" && s.failPaste) throw new Error("paste unavailable");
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
                    }),
                    stderr: "",
                  };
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

    const resetTrace = () => {
      state.runCalls.length = 0;
      state.sleepCalls.length = 0;
      state.execCalls.length = 0;
      state.notifications.length = 0;
      state.clipboardReads = 0;
      state.clipboardWrites.length = 0;
      state.failSendKey = false;
      state.failPaste = false;
    };

    // Case 1: Default /compact with attached pane -> terminal.send_key, zero clipboard, zero focus, zero hc send/keys.
    resetTrace();
    state.clipboard = "keep-my-clipboard";
    state.panes = [{ pane: "p1", tab: "tb2", focused: false, terminal: "t158", status: "idle", program: { key: "antigravity", agent: true, shell: false } }];
    mod.executeCompactOp({ kind: "compact", terminal: "t158", preset: "default" }, cx);
    await Promise.all(pending.splice(0));
    assert.deepEqual(
      state.runCalls,
      ["/", "c", "o", "m", "p", "a", "c", "t", "enter"].map((keys) => ({ cmd: "terminal.send_key", args: { keys, terminal: "t158" } })),
    );
    assert.deepEqual(state.sleepCalls, [4000, 20], "4000 is the limit on reading the input box");
    assert.equal(state.clipboardReads, 0, "default /compact must not read clipboard");
    assert.deepEqual(state.clipboardWrites, [], "default /compact must not write clipboard");
    assert.equal(state.clipboard, "keep-my-clipboard");
    assert.equal(
      state.execCalls.some((c) => {
        const j = [c.cmd, ...c.args].join(" ");
        return j.includes(" send ") || j.includes(" keys ");
      }),
      false,
      "default /compact with pane must not spawn hc send or hc keys",
    );
    assert.equal(state.notifications.at(-1)?.title, "已发送压缩指令");

    // Case 2a: Default /compact headless (macOS) -> hc keys --json, zero clipboard, zero send_key.
    resetTrace();
    state.platform = "macos";
    state.panes = [];
    mod.executeCompactOp({ kind: "compact", terminal: "t158", preset: "default" }, cx);
    await Promise.all(pending.splice(0));
    assert.deepEqual(state.runCalls, []);
    assert.equal(state.clipboardReads, 0);
    assert.deepEqual(state.clipboardWrites, []);
    const macKeysCall = state.execCalls.find((c) => [c.cmd, ...c.args].join(" ").includes("keys --json"));
    assert.ok(macKeysCall, "headless macOS /compact must invoke hc keys --json");
    assert.equal(macKeysCall.cmd, "env");
    assert.equal(macKeysCall.opts?.timeout, 15000);
    assert.deepEqual(macKeysCall.args.slice(-12), ["keys", "--json", "t158", "/", "c", "o", "m", "p", "a", "c", "t", "enter"]);
    assert.equal(state.notifications.at(-1)?.title, "已发送压缩指令");

    // Case 2b: Default /compact headless (Windows) -> powershell hc keys --json, zero clipboard.
    resetTrace();
    state.platform = "windows";
    state.panes = [];
    mod.executeCompactOp({ kind: "compact", terminal: "t158", preset: "default" }, cx);
    await Promise.all(pending.splice(0));
    assert.deepEqual(state.runCalls, []);
    assert.equal(state.clipboardReads, 0);
    assert.deepEqual(state.clipboardWrites, []);
    const winKeysCall = state.execCalls.find((c) => c.cmd === "powershell.exe" && c.args.join(" ").includes("keys --json"));
    assert.ok(winKeysCall, "headless Windows /compact must invoke powershell hc keys --json");
    assert.equal(winKeysCall.opts?.timeout, 15000);
    assert.ok(winKeysCall.args.join(" ").includes("Remove-Item Env:HC_TERMINAL_ID,Env:HC_SCOPE,Env:HC_TERMINAL_SOCKET"));
    assert.ok(winKeysCall.args.join(" ").includes("'enter'"));
    assert.equal(state.notifications.at(-1)?.title, "已发送压缩指令");

    // Case 3: Interactive focus preset with attached unfocused pane on inactive tab -> paste-enter + clipboard restore.
    resetTrace();
    state.platform = "macos";
    state.clipboard = "original-clip-text";
    state.panes = [{ pane: "p1", tab: "tb2", focused: false, terminal: "t158", status: "idle", program: { key: "antigravity", agent: true, shell: false } }];
    mod.executeCompactOp({ kind: "compact", terminal: "t158", preset: "code" }, cx);
    await Promise.all(pending.splice(0));
    assert.equal(state.clipboardReads, 1);
    assert.deepEqual(state.clipboardWrites, [
      "/compact 保留当前代码改动、关键决策、未完成事项与验证结论",
      "original-clip-text",
    ]);
    assert.equal(state.clipboard, "original-clip-text", "clipboard must be restored after paste-enter");
    assert.deepEqual(state.runCalls, [
      { cmd: "tab.select", args: { id: "tb2" } },
      { cmd: "pane.focus", args: { pane: "p1" } },
      { cmd: "terminal.paste", args: undefined },
      { cmd: "terminal.send_key", args: { keys: "enter", terminal: "t158" } },
    ]);
    assert.deepEqual(state.sleepCalls, [4000, 60, 40, 60, 60]);
    assert.equal(
      state.execCalls.some((c) => [c.cmd, ...c.args].join(" ").includes("agent-send.mjs")),
      false,
      "interactive focus preset with pane should not spawn hc send on success",
    );
    assert.equal(state.notifications.at(-1)?.title, "已发送压缩指令");

    // Case 4: Graceful fallbacks (send-key error -> hc-keys; paste-enter error -> hc-send + clipboard still restored).
    resetTrace();
    state.failSendKey = true;
    mod.executeCompactOp({ kind: "compact", terminal: "t158", preset: "default" }, cx);
    await Promise.all(pending.splice(0));
    assert.ok(state.execCalls.some((c) => [c.cmd, ...c.args].join(" ").includes("keys --json")), "send-key failure must fall back to hc keys");

    resetTrace();
    state.clipboard = "preserve-on-error";
    state.failPaste = true;
    mod.executeCompactOp({ kind: "compact", terminal: "t158", preset: "code" }, cx);
    await Promise.all(pending.splice(0));
    assert.ok(state.execCalls.some((c) => [c.cmd, ...c.args].join(" ").includes("agent-send.mjs")), "paste-enter failure must fall back to hc send");
    assert.equal(state.clipboard, "preserve-on-error", "clipboard must still restore when paste-enter falls back");

    // Case 5: Background queue delivery uses send-key for bare /compact (zero focus steal) and hc-send for CJK focus.
    resetTrace();
    state.clipboard = "bg-clip";
    mod.queueStore.byTerminal.t158 = { items: [], inFlight: true, inFlightItem: { id: "q1", text: "/compact" }, paused: false };
    mod.deliverQueuedItem("t158", { id: "q1", text: "/compact" }, cx);
    await Promise.all(pending.splice(0));
    assert.deepEqual(
      state.runCalls,
      ["/", "c", "o", "m", "p", "a", "c", "t", "enter"].map((keys) => ({ cmd: "terminal.send_key", args: { keys, terminal: "t158" } })),
    );
    assert.equal(state.clipboardReads, 0);
    assert.deepEqual(state.clipboardWrites, []);

    resetTrace();
    state.clipboard = "bg-clip";
    mod.queueStore.byTerminal.t158 = { items: [], inFlight: true, inFlightItem: { id: "q2", text: "/compact 保留要点" }, paused: false };
    mod.deliverQueuedItem("t158", { id: "q2", text: "/compact 保留要点" }, cx);
    await Promise.all(pending.splice(0));
    assert.deepEqual(state.runCalls, [], "background queued focus compact must not steal focus or paste");
    assert.equal(state.clipboardReads, 0);
    assert.deepEqual(state.clipboardWrites, []);
    assert.ok(state.execCalls.some((c) => [c.cmd, ...c.args].join(" ").includes("agent-send.mjs")));

    // Case 6: compact-active (omitted op.terminal) must resolve focused().terminal, NOT stale terminals()[0].
    resetTrace();
    state.terminals = [
      { address: "t001", state: "live", status: "idle", program: { key: "claude", agent: true, shell: false } },
      { address: "t158", state: "live", status: "idle", program: { key: "antigravity", agent: true, shell: false } },
    ];
    state.panes = [
      { pane: "p0", tab: "tb1", focused: false, terminal: "t001", status: "idle", program: { key: "claude", agent: true, shell: false } },
      { pane: "p2", tab: "tb2", focused: true, terminal: "t158", status: "idle", program: { key: "antigravity", agent: true, shell: false } },
    ];
    state.focused = { space: "sp1", tab: "tb2", pane: "p2", terminal: "t158", cwd: "/tmp" };
    mod.executeCompactOp({ kind: "compact", preset: "default" }, cx);
    await Promise.all(pending.splice(0));
    assert.deepEqual(
      state.runCalls,
      ["/", "c", "o", "m", "p", "a", "c", "t", "enter"].map((keys) => ({ cmd: "terminal.send_key", args: { keys, terminal: "t158" } })),
      "compact-active must target focused().terminal (t158), not terminals()[0] (t001)",
    );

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
