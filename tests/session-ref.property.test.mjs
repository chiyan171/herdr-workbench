import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildSessionReference,
  cleanRefTitle,
  extractSessionIdFromArgv,
  formatHerdrLocation,
  resolveLiveSessionId,
} from "../overlay/mods/session-manager/session-ref.js";

test("SREF1: extractSessionIdFromArgv resolves all 5 CLIs including flags, .jsonl paths, and nested zsh -ilc", () => {
  assert.equal(extractSessionIdFromArgv(["agy", "--conversation", "a2f44f31-67e4-4fab-9cdd-a950da8c8b69"]), "a2f44f31-67e4-4fab-9cdd-a950da8c8b69");
  assert.equal(extractSessionIdFromArgv(["codex", "--no-daemon", "resume", "01a26e93-88d7-76e2-a7d1-d87cf1285f7b"]), "01a26e93-88d7-76e2-a7d1-d87cf1285f7b");
  assert.equal(extractSessionIdFromArgv(["claude", "--resume=cl-123456"]), "cl-123456");
  assert.equal(extractSessionIdFromArgv(["pi", "--session", "/tmp/sessions/2026-12-17T03-40-25-723Z_01a28216-3efa-761e-b08c-58f6b78c8423.jsonl"]), "01a28216-3efa-761e-b08c-58f6b78c8423");
  assert.equal(extractSessionIdFromArgv(["opencode", "-s", "oc_abc12345"]), "oc_abc12345");
  assert.equal(
    extractSessionIdFromArgv(["/bin/zsh", "-ilc", "cd '/proj/my repo' && codex resume 01a2814a-14ec-7292-b977-62f5673a0c45; exec /bin/zsh -il"]),
    "01a2814a-14ec-7292-b977-62f5673a0c45",
  );
  assert.equal(extractSessionIdFromArgv(["pi", ""]), "");
  assert.equal(extractSessionIdFromArgv(["codex"]), "");
});

test("SREF2: resolveLiveSessionId prioritizes explicit fields, then foreground.argv, then argv", () => {
  assert.equal(resolveLiveSessionId({ agent_session_id: "sid-direct", foreground: { argv: ["agy", "--conversation", "sid-fg"] } }), "sid-direct");
  assert.equal(resolveLiveSessionId({ foreground: { argv: ["agy", "--conversation", "sid-fg-123"] }, argv: ["agy", "--conversation", "sid-old-456"] }), "sid-fg-123");
  assert.equal(resolveLiveSessionId({ foreground: { argv: ["zsh"] }, argv: ["claude", "-r", "sid-argv-789"] }), "sid-argv-789");
  assert.equal(resolveLiveSessionId({ agent_session_path: "/x/2026_01a28216-3efa-761e-b08c-58f6b78c8423.jsonl" }), "01a28216-3efa-761e-b08c-58f6b78c8423");
  assert.equal(resolveLiveSessionId(null), "");
});

test("SREF3: formatHerdrLocation & buildSessionReference handle local, remote, offline, and title prefixes", () => {
  const local = formatHerdrLocation({ address: "t12q", machine: "", pane: "p1", tab: "tb1", space: "sp1" });
  assert.equal(local.terminalRef, "t12q");
  assert.equal(local.fullLocation, "terminal=t12q pane=p1 tab=tb1 space=sp1");

  const remote = formatHerdrLocation({ address: "t4", machine: "win-me" });
  assert.equal(remote.terminalRef, "win-me:t4");

  const alreadyPrefixed = formatHerdrLocation({ address: "win-me:t4", machine: "win-me" });
  assert.equal(alreadyPrefixed.terminalRef, "win-me:t4");

  assert.equal(cleanRefTitle("π - 检查GitLab同步按钮防抖 - records"), "检查GitLab同步按钮防抖 - records");

  const liveRef = buildSessionReference({
    title: "π - 检查防抖",
    agent: "Pi",
    sessionId: "01a28216-3efa-761e-b08c-58f6b78c8423",
    address: "t12q",
    pane: "p1",
  });
  assert.equal(liveRef, "[Pi · 检查防抖] herdr=t12q session=01a28216-3efa-761e-b08c-58f6b78c8423 pane=p1 (hc read t12q)");

  const offlineRef = buildSessionReference({
    title: "旧会话",
    agent: "Codex",
    sessionId: "01a26e93-88d7-76e2-a7d1-d87cf1285f7b",
    cwd: "/proj/app",
  });
  assert.equal(offlineRef, "[Codex · 旧会话] session=01a26e93-88d7-76e2-a7d1-d87cf1285f7b cwd=/proj/app");
});

test("SREF4: session-ref.js stays byte-identical across all 3 mods", () => {
  const mods = ["session-manager", "mark-agents-unread", "pane-names"];
  const base = fs.readFileSync(path.resolve("overlay/mods", mods[0], "session-ref.js"), "utf8");
  for (const m of mods.slice(1)) {
    assert.equal(fs.readFileSync(path.resolve("overlay/mods", m, "session-ref.js"), "utf8"), base, `${m}/session-ref.js drifted`);
  }
});
