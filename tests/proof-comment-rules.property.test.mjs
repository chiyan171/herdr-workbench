// Rules that so far only a comment said ("never", "at most", "always"), each over the whole of a small domain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { finds, load } from "./state-search.mjs";

const LRU = "overlay/mods/file-editor/workspace-core.js", ORIGINS = "overlay/mods/session-manager/core.js", VARS = "overlay/mods/quick-actions/vars.js";
const lists = (kinds, n) => (n ? lists(kinds, n - 1).flatMap((l) => [l, ...kinds.map((k) => [...l, k])]) : [[]]);

/** The first set of tabs where one is put to sleep that must not be, or more or fewer than there have to be. */
function lruWrong({ planLruEvictions }) {
  const kinds = ["free", "active", "dirty", "saving", "csv"].flatMap((how) => [1, 2].map((at) => [how, at]));
  let n = 0;
  for (const l of lists(kinds, 4)) for (const cap of [1, 2]) {
    n++;
    const docs = l.map(([how, at], id) => ({ id, state: {}, lastActiveAt: at, dirty: how === "dirty", saving: how === "saving", csvEdit: { changed: how === "csv" } }));
    const out = planLruEvictions(docs, l.flatMap(([how], id) => (how === "active" ? [id] : [])), { maxWarmText: cap }), free = docs.filter((_, i) => l[i][0] === "free");
    if (out.some((d) => !free.includes(d)) || out.length !== Math.min(free.length, Math.max(0, docs.length - cap)) || free.some((d) => !out.includes(d) && out.some((e) => e.lastActiveAt > d.lastActiveAt))) return { n, bad: l };
  }
  return { n, bad: null };
}
test("PC1: no tab that is shown, unsaved or being saved is put to sleep, and the ones used longest ago go first", async (t) => {
  const { n, bad } = lruWrong(await load(LRU));
  assert.equal(bad, null);
  t.diagnostic(`${n} sets of up to 4 tabs`);
  finds("an unsaved tab goes", { violation: lruWrong(await load(LRU, { change: [["      || d.dirty\n", ""]] })).bad });
});

test("PC2: the space a session began in stays, whatever space it is seen in later, for every way through three spaces", async (t) => {
  const { captureLiveSessionOrigins, sessionItemKey } = await load(ORIGINS), s = { id: "s1", agent: "claude", machine: null }, key = sessionItemKey(s);
  let n = 0;
  for (const way of lists(["a", "b", "c"], 4)) for (const alive of [["a", "b", "c"], ["b", "c"], ["c"]]) {
    let origins = {}, first = null;
    for (const at of way) {
      const got = captureLiveSessionOrigins({ sessions: [s], spaceIdBySessionId: new Map([["s1", at], [`:${"s1"}`, at]]), spacesList: alive.map((id) => ({ id, name: id })), existingOrigins: origins });
      origins = got.origins ?? got.next ?? got;
      first ??= origins[key]?.spaceId ?? null;
      n++;
      assert.equal(origins[key]?.spaceId ?? null, first);
    }
    if (way.some((x) => alive.includes(x))) assert.ok(first);
  }
  t.diagnostic(`${n} looks`);
});

test("PC3: the value of a variable reaches sh as one word, unchanged, whatever is in it", { skip: process.platform === "win32" && "needs sh" }, async (t) => {
  const { expand } = await load(VARS, { stubs: { herdr: "export const [exec, focused, panes, spaces, shared, setShared, home, appHome, window, writeTextFile, notify, readTextFile, keys] = Array(13).fill(() => null);" } });
  const parts = ["'", "\"", "$(echo no)", "`echo no`", "{branch}", "{ask:x=y}", "\\", " ", "$&", "*"], values = lists(parts, 2).filter((l) => l.length).map((l) => l.join(""));
  const script = values.map((v) => `printf '%s\\0' ${expand("{folder} {ask:q}", { folder: v, branch: "no" }, "sh", { q: v })}`).join("\n");
  assert.deepEqual(execFileSync("sh", ["-c", script], { encoding: "utf8" }).split("\0").slice(0, -1), values.flatMap((v) => [v, v]));
  t.diagnostic(`${values.length} values`);
});
