// LS1-LS13: what the list of sessions says and offers. Each session is made from known parts, so the test knows
// what must be shown without reading it back the way the mod does.
import test from "node:test";
import assert from "node:assert/strict";
import * as C from "../overlay/mods/session-manager/core.js";
import { dice } from "./fuzz-rng.mjs";

const WORDS = ["修复", "登录", "build", "the", "parser", "工作区", "review", "PR", "42", "为什么", "slow", "tests"];
const AGENTS = ["claude", "codex", "antigravity", "opencode", "pi", "gemini"];
const human = (d, n = 6) => Array.from({ length: 2 + d.int(n) }, () => d.pick(WORDS)).join(" ");

test("LS1: a title keeps the person's words and loses only what an agent wrapped around them", () => {
  const d = dice(20261225);
  const wraps = [
    (s) => `<environment_context>\n<cwd>/x</cwd>\n</environment_context>\n${s}`,
    (s) => `<local-command-stdout>ok\n1</local-command-stdout> ${s}`,
    (s) => `<command-name>/model</command-name>\n${s}`,
    (s) => `<USER_REQUEST>\n${s}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time: now\n</ADDITIONAL_METADATA>`,
    (s) => `${s}\n<ADDITIONAL_METADATA> cut off`,
    (s) => `# Files mentioned by the user:\n\n## a.md: /x/a.md\n\n## My request:\n${s}`,
    (s) => `[$ego-browser](/Applications/x y/SKILL.md) ${s}`,
    (s) => `${d.pick(["⠋ ", "● ", "✔ ", "⚠  ", "○"])}${s}`,
    (s) => `${d.pick(["π - ", "OC | ", "✳ "])}${s}`,
  ];
  for (let i = 0; i < 1500; i++) {
    const said = Array.from({ length: 1 + d.int(24) }, () => d.pick(WORDS));
    let raw = "";
    for (const [k, w] of said.entries()) raw += (k ? d.pick([" ", "  ", "\n", "\t "]) : "") + w;
    // Two words at least, so that none is a command or a bare name of an agent.
    raw = `Look ${raw}`;
    const full = `Look ${said.join(" ")}`;
    const wrapped = d.chance(0.8) ? d.pick(wraps)(raw) : raw;
    const want = full.length > 72 ? `${full.slice(0, 71).trimEnd()}…` : full;
    assert.equal(C.cleanSessionTitle(wrapped, ""), want, `case ${i}: ${JSON.stringify(wrapped)}`);
  }
});

test("LS2: an id, a command, a path or an agent's bare name is never a title: the next one that says something is", () => {
  const d = dice(20261226);
  const junk = [() => d.uuid(), () => `ses_${d.hex(20)}`, () => `/${d.pick(["clear", "model opus", "foo:bar", "compact"])}`, () => d.pick(["Claude Code", "zsh", "codex", "~", "Pi"]),
    () => `/Users/me/${d.hex(6)}`, () => d.pick(["New session - 2026", "untitled", "new chat", "未命名会话"]), () => "<system>", () => "", () => null];
  for (let i = 0; i < 1500; i++) {
    const fields = Array.from({ length: 4 }, () => (d.chance(0.35) ? human(d) : d.pick(junk)()));
    const isJunk = fields.map((f) => !WORDS.some((w) => String(f ?? "").startsWith(`${w} `)));
    const agent = d.pick(AGENTS), dir = d.chance(0.8) ? `/work/p${d.int(9)}` : "";
    const got = C.resolveSessionTitle({ agent, directory: dir, db_title: fields[0], title: fields[2], original_title: fields[3], id: d.uuid() }, { liveTabTitle: fields[1] });
    const k = isJunk.indexOf(false);
    if (k >= 0) assert.equal(got, fields[k].length > 72 ? `${fields[k].slice(0, 71).trimEnd()}…` : fields[k], `case ${i}: ${JSON.stringify(fields)}`);
    else {
      assert.ok(got.includes(C.agentMeta(agent).label) && got.startsWith("未命名"), `case ${i}: ${got}`);
      if (dir) assert.ok(got.endsWith(dir.slice(6)), `case ${i}: ${got}`);
    }
  }
});

test("LS3: a Claude transcript gives its folder, its best title and the first thing the person said, whatever stands around them", () => {
  const d = dice(20261227);
  const noise = [
    () => ({ type: "user", isMeta: true, message: { content: "Caveat: generated" } }),
    () => ({ type: "user", message: { content: "<command-message>init</command-message>" } }),
    () => ({ type: "user", message: { content: "/model opus" } }),
    () => ({ type: "assistant", message: { content: [{ type: "text", text: "said by the agent" }] } }),
    () => ({ type: "attachment", data: "x".repeat(200) }),
    () => "{ cut off",
    () => "",
  ];
  for (let i = 0; i < 600; i++) {
    const cwd = `/work/${d.hex(5)}/"quoted" 目录`;
    const said = Array.from({ length: d.int(3) }, () => human(d));
    const custom = Array.from({ length: d.int(3) }, () => human(d)), ai = d.chance(0.5) ? [human(d)] : [], sum = d.chance(0.5) ? [human(d)] : [];
    const rest = d.shuffle([
      ...custom.map((t) => ["c", { type: "custom-title", customTitle: t }]), ...ai.map((t) => ["a", { type: "ai-title", aiTitle: t }]), ...sum.map((t) => ["s", { type: "summary", summary: t }]),
      ...said.map((t) => ["u", { type: "user", cwd, message: { content: d.chance(0.5) ? t : [{ type: "tool_result" }, { type: "text", text: t }] } }]),
      ...Array.from({ length: d.int(6) }, () => ["n", d.pick(noise)()]),
    ]);
    // The folder can first stand in one very long line.
    const lines = [["n", { type: "attachment", content: "y".repeat(d.pick([10, 9000])), cwd }], ...rest];
    const of = (k) => lines.filter((l) => l[0] === k).map((l) => l[1]);
    const got = C.extractClaudeMetaFromLines(lines.map(([, l]) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));
    const why = `case ${i}`;
    assert.equal(got.cwd, cwd, why);
    assert.equal(got.customTitle, of("c").at(-1)?.customTitle ?? ai[0] ?? sum[0] ?? "", why);
    const first = of("u")[0]?.message.content;
    assert.equal(got.firstUser, first === undefined ? "" : typeof first === "string" ? first : first[1].text, why);
    assert.equal(got.hasRealUser, Boolean(said.length || custom.length || ai.length || sum.length), why);
  }
});

test("LS4: a Codex rollout gives its folder and the person's first words, not the instructions put before them", () => {
  const d = dice(20261228);
  const noise = [
    () => ({ type: "response_item", payload: { role: "user", content: [{ type: "input_text", text: d.pick(["# AGENTS.md instructions for /x", "<environment_context>\n<cwd>/x", "<user_instructions>\nbe kind"]) }] } }),
    () => ({ type: "event_msg", payload: { type: "user_message", message: "/status" } }),
    () => ({ type: "response_item", payload: { role: "assistant", content: [{ type: "output_text", text: "from the agent" }] } }),
    () => "{ half",
  ];
  for (let i = 0; i < 600; i++) {
    const cwd = `/work/${d.hex(6)}`, said = d.chance(0.8) ? human(d) : "";
    const lines = [{ type: "session_meta", payload: { id: d.uuid(), cwd } }, ...Array.from({ length: d.int(5) }, () => d.pick(noise)())];
    if (said) lines.push(d.chance(0.5) ? { type: "event_msg", payload: { type: "user_message", message: said } }
      : { type: "response_item", payload: { role: "user", content: [{ type: "input_text", text: "<environment_context>x" }, { type: "input_text", text: said }] } });
    lines.push({ type: "event_msg", payload: { type: "user_message", message: said && "a later one" } });
    const got = C.extractCodexMetaFromLines(lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));
    assert.deepEqual(got, { cwd, firstUser: said, hasRealUser: Boolean(said) }, `case ${i}`);
  }
});

/** Which session it is: the mod has its own key for this. */
const who = (s) => `${s.machine}/${s.agent}/${s.id}`;
/** Sessions of a few machines with every mark they can carry; the same id can be on two machines and in two agents. */
function sessions(d, n, now) {
  const ids = Array.from({ length: Math.max(2, n >> 2) }, () => d.uuid()), seen = new Set(), out = [];
  while (out.length < n) {
    const s = { id: d.chance(0.6) ? d.pick(ids) : d.uuid(), agent: d.pick(AGENTS.slice(0, 3)), machine: d.pick(["", "", "box", "vps"]), directory: d.pick(["/home/me", "/home/me/app", "/home/me/app/api", "/home/me/apple", "/srv/x"]), title: human(d),
      timestamp: new Date(now - d.int(20) * 86400000 - d.int(1000)).toISOString(), pinned: d.chance(0.2), archived: d.chance(0.2), is_empty: d.chance(0.2), is_subagent: d.chance(0.2), is_scheduled: d.chance(0.15), _hasCustomTitle: d.chance(0.1) };
    if (seen.has(who(s))) continue;
    seen.add(who(s));
    out.push(s);
  }
  return out;
}

test("LS5: the list shows each session it should exactly once, running first, then pinned, then newest", () => {
  const d = dice(20261229), now = Date.parse("2026-12-20T12:00:00Z");
  for (let i = 0; i < 500; i++) {
    const all = sessions(d, 2 + d.int(30), now);
    const live = new Set(d.some(all).filter(() => d.chance(0.4)).map((s) => C.liveSessionKey(s.machine, s.id)));
    // The key of a session here is its id, of one on a machine that and the machine: an id open there says nothing about here.
    const on = (s) => live.has(s.machine ? `${s.machine}:${s.id}` : s.id);
    const o = { showSubagents: d.chance(0.3), showScheduled: d.chance(0.3), onlyLive: d.chance(0.2), onlyPinned: d.chance(0.2), agentFilter: d.chance(0.2) ? d.pick(AGENTS) : null,
      selectedMachine: d.pick(["__ALL__", "__ALL__", "", "box"]), scope: d.pick(["all", "all", "archived", "project", "by-project"]), projectDir: d.pick(["", "/home/me", "/home/me/app"]), homeDir: "/home/me" };
    const kept = (s) => on(s) || s._hasCustomTitle || s.pinned;
    const inProject = (s) => !o.projectDir || s.directory === o.projectDir || (o.projectDir !== "/home/me" && s.directory.startsWith(`${o.projectDir}/`));
    const want = all.filter((s) => (o.selectedMachine === "__ALL__" || s.machine === o.selectedMachine)
      && (!s.is_scheduled || o.showScheduled || kept(s)) && (!s.is_subagent || s.is_scheduled || o.showSubagents || kept(s))
      && (!s.is_empty || on(s) || s._hasCustomTitle) && s.archived === (o.scope === "archived")
      && (o.scope !== "project" || inProject(s)) && (!o.agentFilter || s.agent === o.agentFilter) && (!o.onlyLive || on(s)) && (!o.onlyPinned || s.pinned));
    const { rows, stats } = C.buildSessionRows({ sessions: d.chance(0.5) ? all : C.prepareSessions(all, "/home/me"), liveIds: live, nowMs: now, ...o });
    const why = `case ${i}: ${JSON.stringify(o)}`;
    const shown = rows.filter((r) => r.type === "session");
    assert.deepEqual(shown.map((r) => who(r.session)).sort(), want.map(who).sort(), why);
    assert.equal(new Set(rows.map((r) => r.key)).size, rows.length, `${why}: two rows with one key`);
    assert.equal(stats.filteredTotal, want.length, why);
    assert.ok(shown.every((r) => r.live === on(r.session)), `${why}: a running mark on the wrong one`);
    if (o.scope === "by-project") continue;
    const rank = (s) => [on(s) ? 0 : 1, s.pinned ? 0 : 1, -Date.parse(s.timestamp)];
    for (let k = 1; k < shown.length; k++) {
      const [a, b] = [rank(shown[k - 1].session), rank(shown[k].session)], j = a.findIndex((x, m) => x !== b[m]);
      assert.ok(j < 0 || a[j] < b[j], `${why}: row ${k} is out of order`);
    }
  }
});

test("LS6: a rename, pin, archive or delete changes that one session, not one with the same id elsewhere", () => {
  const d = dice(20261230), now = Date.now();
  for (let i = 0; i < 400; i++) {
    const all = sessions(d, 12, now).map((s) => ({ ...s, archived: false })), key = (s) => C.sessionItemKey(s);
    const marked = Object.fromEntries(["titles", "archived", "deleted", "pinned"].map((k) => [k, d.some(all).filter(() => d.chance(0.4))]));
    const rec = { titles: Object.fromEntries(marked.titles.map((s) => [key(s), `Named ${key(s).slice(-6)}`])), archived: Object.fromEntries(marked.archived.map((s) => [key(s), now])),
      deleted: Object.fromEntries(marked.deleted.map((s) => [key(s), now])), pinned: Object.fromEntries(marked.pinned.map((s) => [key(s), !s.pinned])) };
    const got = C.applySessionOverrides(all, rec, { includeArchived: true }).sessions;
    assert.deepEqual(got.map(who), all.filter((s) => !marked.deleted.includes(s)).map(who), `case ${i}`);
    for (const g of got) {
      const s = all.find((x) => who(x) === who(g));
      assert.equal(g.title, marked.titles.includes(s) ? rec.titles[key(s)] : s.title, `case ${i}: ${who(s)}`);
      assert.equal(g.archived, marked.archived.includes(s), `case ${i}: ${who(s)}`);
      assert.equal(g.pinned, marked.pinned.includes(s) ? !s.pinned : s.pinned, `case ${i}: ${who(s)}`);
      // One the person gave a name is no empty leftover.
      if (marked.titles.includes(s)) assert.equal(g.is_empty, false, `case ${i}: ${who(s)}`);
    }
  }
});

test("LS7: running sessions are kept out of every delete, those running in another window too", () => {
  const d = dice(20261231), now = Date.now();
  for (let i = 0; i < 400; i++) {
    const all = sessions(d, 14, now).map((s) => (d.chance(0.2) ? { ...s, running_pid: 1 + d.int(9999) } : s));
    const open = new Set(d.some(all).filter(() => d.chance(0.4)).map((s) => C.liveSessionKey(s.machine, s.id)));
    const on = (s) => Boolean(s.running_pid) || open.has(s.machine ? `${s.machine}:${s.id}` : s.id);
    const picked = d.some(all);
    const got = C.partitionBatchDelete(new Set(picked.map((s) => C.sessionItemKey(s))), all, open);
    assert.deepEqual(got.deletable.map(who), picked.filter((s) => !on(s)).map(who), `case ${i}`);
    assert.deepEqual(got.skippedLive.map(who), picked.filter(on).map(who), `case ${i}`);
    for (const s of all) assert.equal(C.canDeleteSession(s, open), !on(s), `case ${i}: ${who(s)}`);
  }
});

test("LS8: after a delete the detail shows the next session still listed, else the one before", () => {
  const d = dice(20270101);
  for (let i = 0; i < 800; i++) {
    const all = sessions(d, 2 + d.int(10), Date.now()), rows = all.flatMap((s) => [...(d.chance(0.2) ? [{ type: "section", key: "x" }] : []), { type: "session", session: s }]);
    const keys = all.map((s) => C.sessionItemKey(s)), gone = new Set(d.some(keys)), at = d.int(keys.length);
    const want = !gone.has(keys[at]) ? keys[at] : keys.slice(at + 1).find((k) => !gone.has(k)) ?? keys.slice(0, at).findLast((k) => !gone.has(k)) ?? null;
    assert.equal(C.nextDetailKeyAfterDelete(rows, gone, keys[at]), want, `case ${i}`);
  }
});

test("LS9: undo after several deletes in a row brings all of them back, each once", () => {
  const d = dice(20270102);
  for (let i = 0; i < 400; i++) {
    const all = sessions(d, 12, Date.now()), steps = Array.from({ length: 1 + d.int(4) }, () => d.some(all));
    let undo = null;
    for (const items of steps) undo = C.mergeUndoState(undo, { kind: "delete", items, projectCount: 0, skippedLiveCount: 0, label: "x" });
    const want = [...new Set(steps.flat().map(who))];
    if (!want.length) continue;
    assert.deepEqual(undo.items.map(who), want, `case ${i}`);
    if (steps.filter((x) => x.length).length > 1) assert.ok(undo.label.includes(String(want.length)), `case ${i}: ${undo.label}`);
  }
});

test("LS10: a session comes back in its own folder, in the space picked, or in the one looked at on its machine", () => {
  const d = dice(20270103);
  for (let i = 0; i < 800; i++) {
    const spaces = Array.from({ length: d.int(6) }, (_, k) => ({ id: `s${k}`, name: `S${k}`, machine: d.pick([null, null, "box", "vps"]), folder: d.pick(["/home/me", "/home/me/app", "/srv/x"]), active: false }));
    if (spaces.length && d.chance(0.8)) d.pick(spaces).active = true;
    const s = { id: d.uuid(), agent: "claude", title: human(d), machine: d.pick(["", "box", "vps"]), directory: d.pick(["/home/me/app/api", "/srv/x/y", "/home/me"]) };
    const here = spaces.filter((x) => (x.machine ?? "") === s.machine), pick = d.pick([null, "__NEW__", ...spaces.map((x) => x.id)]);
    const open = d.chance(0.2) ? { address: "t1" } : null;
    const got = C.resolveRestoreTarget({ session: s, spacesList: spaces, liveTerm: open, homeDir: "/home/me", targetSpaceId: pick });
    const why = `case ${i}: ${JSON.stringify({ spaces, s, pick })}`;
    // One that runs is only gone to, whatever space was picked: a second copy would write to the same conversation.
    if (open) { assert.deepEqual(got, { action: "jump", terminal: open }, why); continue; }
    assert.equal(got.folder, s.directory, why);
    assert.equal(got.machine ?? "", s.machine, why);
    const want = pick === "__NEW__" ? null : here.find((x) => x.id === pick) ?? here.find((x) => x.active) ?? here[0] ?? null;
    assert.equal(got.action, want ? "tab.new" : "space.new", why);
    assert.equal(got.spaceId, want?.id, why);
  }
});

test("LS11: the resume command starts in the session's folder and reaches the agent word for word, on every system", () => {
  const d = dice(20270104);
  const odd = () => d.pick(["a b", "it's", "$HOME", "`x`", "a;b", "目录", "x\"y", "--flag=1 2", "plain"]);
  // How each shell reads a command line back into words.
  const sh = (line) => [...line.matchAll(/(?:'[^']*'|\\.|[^\s'\\])+/g)].map((m) => m[0].replace(/'([^']*)'|\\(.)/g, (_a, q, e) => q ?? e));
  const ps = (line) => [...line.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replaceAll("''", "'"));
  for (let i = 0; i < 600; i++) {
    const cmd = ["claude", "--resume", d.uuid(), ...Array.from({ length: d.int(3) }, odd)], dir = `/work/${odd()}/${odd()}`;
    const kind = d.pick(["mac", "linux", "windows"]);
    const why = `case ${i}: ${kind} ${JSON.stringify([cmd, dir])}`;
    if (kind === "windows") {
      const [bin, noExit, flag, body] = C.buildShellResumeArgv(cmd, `C:${dir}`, { platform: "windows" });
      assert.deepEqual([bin, noExit, flag], ["powershell.exe", "-NoExit", "-Command"], why);
      assert.deepEqual(ps(body), [`C:${dir}`.replaceAll("/", "\\"), ...cmd], why);
      continue;
    }
    const [bin, flag, body] = C.buildShellResumeArgv(cmd, dir, kind === "linux" ? { platform: "linux" } : {});
    assert.deepEqual([bin, flag], kind === "linux" ? ["/bin/sh", "-c"] : ["/bin/zsh", "-ilc"], why);
    // The login shell can move elsewhere while it starts, so the folder is part of the command. On a Mac a shell stays when the agent ends.
    const line = kind === "linux" ? body.replace(" && exec ", " && ") : body.slice(0, body.lastIndexOf("; exec /bin/zsh -il"));
    assert.deepEqual(sh(line), ["cd", dir, "&&", ...cmd], why);
    assert.ok(kind === "linux" ? body.includes(" && exec ") : body.endsWith("; exec /bin/zsh -il"), why);
  }
});

test("LS12: the spaces to resume into are the machine's, each once, in the sidebar's order, and the session's own space comes first", () => {
  const d = dice(20270105);
  for (let i = 0; i < 600; i++) {
    const spaces = Array.from({ length: 1 + d.int(9) }, (_, k) => ({ id: `s${k}`, name: `S${k}`, machine: d.pick([null, null, "box"]), folder: d.pick(["/home/me", "/home/me/app", "/home/me/app/api", "/srv"]), active: false }));
    d.pick(spaces).active = true;
    const loose = d.shuffle(spaces.map((s) => s.id)), root = [];
    while (loose.length) root.push(d.chance(0.4) ? loose.pop() : { id: `f${root.length}`, name: `F${root.length}`, on: d.pick([null, "box"]), spaces: [...loose.splice(0, 1 + d.int(3)), "gone"] });
    const machine = d.pick(["", "box"]), dir = d.pick(["/home/me/app/api/x", "/home/me/note", "/srv"]);
    const items = C.buildSpacePickerItems(spaces, { root }, dir, "/home/me", machine);
    const here = spaces.filter((s) => (s.machine ?? "") === machine).map((s) => s.id);
    const order = root.flatMap((e) => (typeof e === "string" ? [e] : (e.on ?? "") === machine ? e.spaces : [])).filter((id) => here.includes(id));
    const why = `case ${i}`;
    assert.deepEqual(items.map((x) => x.id), [...order, ...here.filter((id) => !order.includes(id))], why);
    assert.deepEqual(C.groupSpacePickerItems(items).flatMap((g) => g.items.map((x) => x.id)).sort(), here.sort(), why);
    // A space on the home folder holds every project; it is no match for one.
    const fits = (id) => { const f = spaces.find((s) => s.id === id).folder; return dir === f || (f !== "/home/me" && dir.startsWith(`${f}/`)); };
    for (const x of items) assert.equal(x.matchedDir, fits(x.id), `${why}: ${x.id}`);
    const own = d.pick([null, "gone", ...spaces.map((s) => s.id)]), ids = items.map((x) => x.id), act = spaces.find((s) => s.active).id;
    const want = ids.includes(own) ? own : ids.includes(act) && fits(act) ? act : ids.find(fits) ?? (ids.includes(act) ? act : ids[0] ?? "__NEW__");
    assert.equal(C.pickDefaultTargetSpaceId(items, own), want, `${why}: own space ${own}`);
  }
});

test("LS13: the panes of the wide view never overlap and stay usable, at any width and after any drag", () => {
  const d = dice(20270106);
  for (let i = 0; i < 2000; i++) {
    const w = d.pick([0, NaN, d.int(3000), 700 + d.int(500)]), l = C.computeSessionLayout(w, d.pick([null, NaN, -5, d.int(3000)]), d.pick([null, Infinity, d.int(3000)]));
    const wide = w || 0, sum = (l.isWide ? l.leftWidth : 0) + (l.isThreePane ? l.detailWidth : 0) + l.centerWidth;
    assert.equal(sum, wide, `case ${i}: ${w}`);
    if (l.isWide) assert.ok(l.centerWidth >= 280 && l.leftWidth >= 180, `case ${i}: ${JSON.stringify(l)}`);
    if (l.isThreePane) assert.ok(l.detailWidth >= 300, `case ${i}: ${JSON.stringify(l)}`);
  }
});
