// Property tests for the SSH host chip shared by Agents, Files and Git.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as agentsHost from "../overlay/mods/mark-agents-unread/host.js";
import * as filesHost from "../overlay/mods/file-explorer/remote-batch.js";
import * as gitHost from "../overlay/mods/git-panel/git-state.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("HC1: one host, one color in Agents, Files and Git; always a theme tint; hosts spread over the palette (3000 names)", () => {
  assert.deepEqual(filesHost.HOST_TINTS, agentsHost.HOST_TINTS);
  assert.deepEqual(gitHost.HOST_TINTS, agentsHost.HOST_TINTS);
  const rng = makeRng(2026121908);
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789-_.远端机跳板🙂";
  const used = new Set();
  for (let i = 0; i < 3000; i++) {
    const len = Math.floor(rng() * 16);
    let name = "";
    for (let k = 0; k < len; k++) name += [...alphabet][Math.floor(rng() * [...alphabet].length)];
    const c = agentsHost.hostTint(name);
    assert.ok(agentsHost.HOST_TINTS.includes(c));
    assert.equal(filesHost.hostTint(name), c, `Files differs for ${JSON.stringify(name)}`);
    assert.equal(gitHost.hostTint(name), c, `Git differs for ${JSON.stringify(name)}`);
    assert.equal(agentsHost.hostTint(name), c, "deterministic");
    used.add(c);
  }
  assert.equal(used.size, agentsHost.HOST_TINTS.length, "every tint is reachable");
  assert.equal(agentsHost.hostTint(null), agentsHost.hostTint(""));
});

test("HC2: Agents marks only SSH hosts, right after the space on flat rows or on the space header; Files/Git use the same chip", () => {
  const agents = read("overlay/mods/mark-agents-unread/main.js");
  assert.match(agents, /const underHeader = groupedBySpace && !isPinned;/);
  // "title  [host] space": the chip follows the session's title, the muted space comes last.
  assert.match(agents, /\.child\(shownName\)\)\n[^\n]*\n[^\n]*\n\s*\.when\(Boolean\(machine\) && !underHeader, el => el\.child\(hostChip\(machine, `host-\$\{a\.address\}`\)\)\)\n\s*\.when\(scoped, [^\n]*\.child\(shownScope\)\)\)\)/);
  assert.equal((agents.match(/hostChip\(machineOfSpace\(g\.space\), `host-\$\{g\.id\}`\)/g) ?? []).length, 2, "both space header styles");
  const chip = agents.slice(agents.indexOf("const hostChip = (name, id) => {"), agents.indexOf("const row = (a, i, subs"));
  for (const s of ["readyHosts.has(name)", "hostTint(name)", "t.dim", "mods/workspace-chrome/server.svg", "已连接", "未连接", "alias.machine(name)"]) assert.ok(chip.includes(s), s);
  assert.ok(!/text_color\(t\.dim\)\.child\(shownMachine\)/.test(agents), "the old plain machine text is gone");

  for (const [rel, id] of [["overlay/mods/file-explorer/main.js", "fe-remote-badge"], ["overlay/mods/git-panel/main.js", "git-remote-badge"]]) {
    const src = read(rel);
    const at = src.indexOf(`id("${id}")`);
    assert.ok(at > 0, id);
    const badge = src.slice(at - 300, at + 700);
    assert.ok(badge.includes("hostTint(") && badge.includes("mods/workspace-chrome/server.svg") && badge.includes("t.dim"), `${id} uses the shared chip`);
    assert.ok(!badge.includes("bg(ready ? t.ansi2") && !badge.includes("bg(mReady ? t.ansi2"), `${id} drops the green dot`);
  }
});
