// SQ1-SQ6: what a person could lose by one click or key in the sidebar and its menus: text they had not sent, a running
// agent, folders, a worktree. Each is asked about first, by a dialog that no web page covers.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runBatchClose, runClose } from "../overlay/mods/session-manager/space-sessions.mjs";
import { AGENTS, NAMES, makeDesk, noTime } from "./agent-desk.mjs";
import { dice } from "./fuzz-rng.mjs";
import { W, all, find, install, makeCx, reset } from "./mod-window.mjs";

const hooks = install();
after(() => hooks.deregister());
const load = async (f) => import(`../overlay/mods/${f}`);
const { SpaceSessions, CLOSE_KEY } = await load("spaces-sidebar/space-sessions.js");
const { BATCH_CLOSE_KEY } = await load("spaces-sidebar/space-batch.js");
const { detectUnsentDraftHeuristic } = await load("session-manager/agent-draft.js");
const { resolveCreateRequest } = await load("spaces-sidebar/create-target-core.js");
const model = await load("spaces-sidebar/model.js");
const Sidebar = (await load("spaces-sidebar/main.js")).default, MenuNames = (await load("menu-names/main.js")).default;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const LINE = "─".repeat(60);

/** What an empty box says, by itself or after a word the agents put there. */
const HINTS = ["", "", "Ask Codex to do anything", 'Try "fix lint errors"', "Type your message or @path/to/file", "Ask anything... \"Fix a TODO in the codebase\""];
const WORDS = ["fix", "the", "login", "ask", "codex", "anything", "try", "message", "press", "修复", "解析器", "y", "?", "ok", "/compact", "a"];
/** A screen with an agent's box in it: `lines` of text nobody sent, or a hint. */
function screen(d, lines, hint = "") {
  const mark = d.pick(["›", "❯", ">"]), edged = d.chance(0.5), cursor = d.chance(0.3) ? "█" : "";
  const above = Array.from({ length: d.int(30) }, () => d.pick([`${mark} /compact`, `${mark} do the first part`, "● Done.", "", "  12 + const a = 1;"]));
  const text = lines.length ? lines.map((l, i) => (i ? `  ${l}` : `${mark} ${l}`)) : [`${mark} ${hint}`];
  text[text.length - 1] += cursor;
  if (!lines.length && d.chance(0.3)) text[0] += `${" ".repeat(20)}tab to accept`;
  return [...above, ...(edged ? [LINE, ...text, LINE] : ["", ...text, ""]), d.pick(["  ? for shortcuts", "  gpt-5 · 50% left", "  ⏵⏵ accept edits on (shift+tab to cycle)"])].join("\n");
}
/** What a person may have typed: one letter, or a page of it; its first line may be empty. */
function typed(d) {
  const line = () => Array.from({ length: 1 + d.int(7) }, () => d.pick(WORDS)).join(" "), n = d.pick([1, 1, 1, 2, 5, 40]);
  return d.chance(0.15) ? [d.pick(["a", "y", "5", "修"])] : [...(d.chance(0.15) ? [""] : []), ...Array.from({ length: n }, line)];
}

test("SQ1: whatever stands in an agent's box that the agent did not write there itself is unsent text", () => {
  for (let i = 0; i < 3000; i++) {
    const seed = 20277000 + i, d = dice(seed), has = d.chance(0.6), lines = has ? typed(d) : [], hint = d.pick(HINTS), text = screen(d, lines, hint);
    if (has && HINTS.includes(lines.join(" ").trim())) continue;
    // Without edges around the box, a second line could be the agent's status line.
    if (/^(?:ask (?:codex|anything)|\? for shortcuts)$/i.test(lines[0]) && !text.includes(`${LINE}\n`)) continue;
    assert.equal(detectUnsentDraftHeuristic("", text).hasDraft, has, `seed ${seed}:\n${text}`);
  }
});

test("SQ2: closing one agent or many ends none that works, has unsent text or can't be read, until the person says yes", async () => {
  await noTime(async () => {
    for (let i = 0; i < 60; i++) {
      const seed = 20277100 + i, d = dice(seed), desk = makeDesk({ sendMs: 300 }), dir = path.join(W.home, `side${seed}`), known = d.chance(0.7);
      reset();
      const ends = [], items = Array.from({ length: 1 + d.int(5) }, (_, k) => {
        const agent = d.pick(NAMES), id = d.uuid(), a = AGENTS[agent], t = desk.add({ address: `t${k}`, agent, argv: [a.bin, ...a.resume(id)], id, busy: d.chance(0.25) });
        t.fate = t.busy ? "busy" : d.pick(["draft", "unread", "", "", ""]);
        t.screen = t.fate === "unread" ? ["", ""] : screen(d, t.fate === "draft" ? typed(d) : [], d.pick(HINTS)).split("\n");
        return { t, a: { address: t.address, status: t.busy ? "working" : "idle", pane: `p${k}`, tab: `b${k}`, space: "s1", program: { key: agent } }, id, agent };
      });
      const spare = { id: "bx", name: "zsh" };
      Object.defineProperties(W.D, Object.getOwnPropertyDescriptors({
        spaces: [{ id: "s1", name: "one", folder: "/w/app", tabs: [...items.map((x) => ({ id: x.a.tab, name: "1" })), spare] }],
        panes: items.map((x) => ({ pane: x.a.pane, tab: x.a.tab, terminal: x.t.address, cwd: "/w/app" })), get terminals() { return desk.terminals(); }, get agents() { return items.filter((x) => x.t.fg).map((x) => x.a); },
      }));
      W.hc = desk.runner.hcExec;
      W.onRun = (what, a) => { if (what === "pane.close") { const x = items.find((x) => x.a.pane === a.pane); x.t.closed = true; x.t.fg = null; ends.push(x); } };
      const s = new SpaceSessions(), cx = makeCx(), run = { dataDir: dir, homeDir: W.home, runner: desk.runner, killFn: desk.kill };
      cx.sleep = wait;
      fs.mkdirSync(dir, { recursive: true });
      s.worker = async (action, payload) => (action === "close" ? runClose({ ...run, payload }) : action === "batch-close" ? runBatchClose({ ...run, payload }) : { ok: false, reason: "not now" });
      if (known) for (const x of items) s.catalog.links[x.t.address] = `${x.agent}:${x.id}`;
      const over = (x) => Boolean(!x.t.fg || x.t.closed), bad = items.filter((x) => x.t.fate), many = d.chance(0.5), keepShell = !many && d.chance(0.3), x = d.pick(items);
      const told = `seed ${seed}: ${items.map((y) => `${y.agent} ${y.t.fate || "idle"}`).join(", ")}; ${many ? "all" : `${items.indexOf(x)}${keepShell ? " to its shell" : ""}`}${known ? "" : ", sessions not known"}`;
      const settle = async () => {
        await wait(60000);
        for (let n = 0; n < 500 && (s.closing.size > 0 || s.batchBusy); n++) await new Promise((r) => setImmediate(r));
        await wait(60000);
      };
      if (many) s.batchClose(items.map((y) => ({ ...y.a, spaceId: "s1" })), cx); else s.close(x.a, "a title", cx, false, keepShell);
      await settle();
      const asked = W.overlays.map((o) => o.props.confirm);
      assert.deepEqual(bad.filter(over).map((y) => y.t.address), [], told);
      if (!many) {
        assert.equal(asked.length, x.t.fate ? 1 : 0, told);
        assert.equal(over(x), !x.t.fate, told);
        if (x.t.fate) { assert.equal(asked[0].danger, true, told); W.shared[CLOSE_KEY] = { ...asked[0].request, at: Date.now() }; s.takeRequest(cx); await settle(); assert.ok(over(x), `${told}: they said yes`); }
      } else if (asked.length && asked[0].button.startsWith("仅")) {
        W.shared[BATCH_CLOSE_KEY] = { ...asked[0].request, at: Date.now() };
        s.takeRequest(cx);
        await settle();
        assert.deepEqual(bad.filter(over).map((y) => y.t.address), [], `${told}: only the safe ones`);
      }
    }
  });
});

/** A popup of a mod with these props; `close` as Herdr closes it. */
function popup(View, props, over = {}) {
  Object.assign(W.D, over, { props: { overlay: "o1", ...props } });
  const cx = makeCx(), v = new View();
  v.init({}, cx);
  return { v, cx, draw: () => v.render(cx), key: (key, more) => { const e = { key, modifiers: {}, ...more }; const n = [...all(v.render(cx))].find((x) => x.on.on_key_down); n.on.on_key_down(e, cx); } };
}

test("SQ3: Enter never carries out what can't be undone, and never answers with the key that opened the question", () => {
  for (let i = 0; i < 300; i++) {
    const seed = 20277300 + i, d = dice(seed), danger = d.chance(0.5), folder = d.chance(0.3), held = d.chance(0.3), key = d.pick(["enter", "enter", "escape", "a"]), told = `seed ${seed}: ${JSON.stringify({ danger, folder, held, key })}`;
    reset({ shared: { "space.folders": { root: [{ id: "f1", name: "one", on: null, spaces: ["s1"] }], projects: {} } } });
    const p = popup(Sidebar, { confirm: { title: "?", detail: "", key: "ask", danger, ...(folder ? { folder: "f1" } : { request: { n: i } }) } });
    p.key(key, { is_held: held });
    const done = folder ? !model.folder(model.load(), "f1") : W.shared.ask?.n === i, enter = key === "enter" && !held;
    assert.equal(done, enter && !danger, told);
    assert.equal(W.closed.length > 0, enter || key === "escape", told);
    // A click on the button is a clear yes.
    if (!W.closed.length) { find(p.draw(), "yes").on.on_click({}, p.cx); assert.ok(folder ? !model.folder(model.load(), "f1") : W.shared.ask?.n === i, told); }
  }
});

test("SQ4: a menu removes a folder with spaces, closes a tab or pane, or removes a worktree only through the question that says what is lost", async () => {
  for (let i = 0; i < 120; i++) {
    const seed = 20277600 + i, d = dice(seed), what = d.pick(["folder", "tab", "pane", "worktree", "sidebar"]), n = d.int(4), told = `seed ${seed}: ${what}, ${n} spaces`;
    const machine = d.pick([null, "box"]), at = machine ? "box/" : "", ids = Array.from({ length: n }, (_, k) => `${at}s${k}`);
    const fresh = () => reset({ shared: { "space.folders": { root: [{ id: "f1", name: "one", on: machine, spaces: ids }], projects: {} } }, exec: async (_c, a) => ({ code: 0, stdout: a.includes("--show-toplevel") ? "/w/app-2\n" : "/w/app/.git\n", stderr: "" }) });
    const D = { spaces: [{ id: `${at}w`, name: "w", folder: "/w/app-2", machine, tabs: [{ id: "b1", name: "1" }] }], panes: [{ pane: "p1", tab: "b1", terminal: "t1", cwd: "/w/app-2" }], terminals: [{ address: "t1" }] };
    const props = { folder: { menu: "folder", target: { id: "f1" } }, sidebar: { menu: "space", target: { id: `${at}w`, git: "linked", on: machine, stacks: [] } }, tab: { tab: "tab", target: { id: "b1" } }, pane: { tab: "pane", target: { pane: "p1", terminal: "t1" } }, worktree: { tab: "space", target: { id: `${at}w` } } }[what];
    const open = async () => { fresh(); const p = popup(what === "folder" || what === "sidebar" ? Sidebar : MenuNames, props, D); await p.cx.idle(); return p; };
    let p = await open();
    const rows = [...all(p.draw())].map((x) => x.idName ?? "").filter((x) => /^mi-\d+$/.test(x));
    // Every row that ends something, by key or by click.
    for (const id of rows) {
      p = await open();
      const row = find(p.draw(), id), label = row.kids.flatMap((x) => (typeof x === "object" ? x.kids : [x])).filter((x) => typeof x === "string").join(" ");
      if (!/Remove|Close|Cleanup/.test(label)) continue;
      row.on.on_click({}, p.cx);
      const one = `${told}, ${label}`, gone = !model.folder(model.load(), "f1");
      assert.deepEqual(W.runs.filter(([c]) => /close|remove/.test(c)), what === "sidebar" || what === "worktree" ? W.runs.filter(([c]) => c === "space.close" && what === "worktree") : [], one);
      assert.equal(gone, what === "folder" && n === 0, one);
      if (what === "folder" && n) assert.deepEqual([W.overlays[0]?.props.confirm.folder, W.overlays[0]?.props.confirm.danger], ["f1", true], one);
      if (what === "tab" || what === "pane") assert.deepEqual([W.shared["tabs-names.safeClose"].tabId, W.shared["tabs-names.safeClose"].paneId], what === "tab" ? ["b1", undefined] : [undefined, "p1"], one);
      if (/worktree/i.test(label)) assert.deepEqual([W.shared["agent-orchestrator.open"]?.mode, W.shared["agent-orchestrator.open"]?.on, W.overlays.length], ["worktree-close", machine, 0], one);
    }
  }
});

test("SQ5: every popup and dialog of the sides stands in the list of open ones from its first moment to its end, so no web page covers it", async () => {
  const kinds = [["spaces-sidebar", [{ menu: "space", target: { id: "s1", stacks: [] } }, { menu: "folder", target: { id: "f1" } }, { menu: "root", target: {} }, { naming: { title: "x" } }, { confirm: { title: "x", request: {} } }, { createTarget: { kind: "space" } }, { createTarget: { kind: "folder" } }]],
    ["menu-names", [{ tab: "pane", target: { pane: "p1", terminal: "t1" } }, { tab: "tab", target: { id: "b1" } }, { tab: "space", target: { id: "s1" } }, { tab: "global" }]],
    ["mark-agents-unread", [{ menu: "agent", target: { address: "t1" } }, { sortMenu: true }, { mutedMenu: true }]], ["side-names", [{ menu: "machines" }]], ["machine-add-isolated", [{}]], ["hopback", [{}]], ["hopback-continue", [{}]], ["back-and-forward", [{ recent: [] }]]];
  for (const [name, list] of kinds) {
    const { default: View } = await load(`${name}/main.js`);
    for (let i = 0; i < 6 * list.length; i++) {
      const seed = 20277800 + i, d = dice(seed), props = list[i % list.length], others = Object.fromEntries(Array.from({ length: d.int(3) }, (_, k) => [`o${k + 5}`, 1])), told = `seed ${seed}: ${name} ${JSON.stringify(props)}`;
      reset({ shared: { "herdr.openOverlays": Object.keys(others).length ? others : null }, exec: async () => ({ code: 1, stdout: "", stderr: "" }) });
      const id = `o${100 + d.int(900)}`, p = popup(View, { ...props, overlay: id }, { spaces: [{ id: "s1", name: "one", folder: "/w", tabs: [{ id: "b1" }] }], panes: [{ pane: "p1", tab: "b1", terminal: "t1" }], terminals: [{ address: "t1" }] });
      const open = () => Object.keys(W.shared["herdr.openOverlays"] ?? {}).sort();
      assert.deepEqual(open(), [...Object.keys(others), id].sort(), `${told}: open`);
      p.draw();
      // It ends by its own closing, or because Herdr closes it.
      p.v.close?.(p.cx);
      assert.deepEqual(open(), Object.keys(others).sort(), `${told}: closed`);
    }
  }
});

test("SQ6: a request for a space goes to the folder's own machine, in the old form with only a folder too, and to none when that folder is gone", () => {
  for (let i = 0; i < 500; i++) {
    const seed = 20278000 + i, d = dice(seed), folders = Array.from({ length: d.int(6) }, (_, k) => ({ id: `f${k}`, on: d.pick([null, "box", "nas"]) })), id = `f${d.int(7)}`, machine = d.pick([undefined, null, "box"]), named = d.chance(0.7);
    const request = { at: 1, ...(named ? { folder: id } : {}), ...(machine === undefined ? {} : { machine }) }, there = folders.find((f) => f.id === id);
    const want = named ? (there ? { machine: there.on, folderId: id } : null) : machine === undefined ? null : { machine, folderId: null };
    assert.deepEqual(resolveCreateRequest(request, folders), want, `seed ${seed}: ${JSON.stringify({ request, folders })}`);
  }
});
