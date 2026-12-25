// AV1-AV6: the Agents view as a person sees it: what a row says, where it stands while agents work and finish, and what
// the keys do in the menus beside it.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { W, all, find, install, makeCx, reset, words } from "./mod-window.mjs";
import { dice } from "./fuzz-rng.mjs";

const hooks = install();
after(() => hooks.deregister());
const load = async (n) => (await import(`../overlay/mods/${n}/main.js`)).default;
const Agents = await load("mark-agents-unread"), Recent = await load("back-and-forward"), Continue = await load("hopback-continue");

/** The view over `list` (address, status, title, space...), one tab each, sorted by `sort`. */
function view(list, sort, over = {}) {
  const by = new Map();
  for (const a of list) by.set(a.space, [...(by.get(a.space) ?? []), a]);
  Object.assign(W.D, {
    spaces: [...by].map(([id, l]) => ({ id, name: l[0].space_name, folder: "/w", machine: id.includes("/") ? id.split("/")[0] : null, tabs: l.map((a) => ({ id: a.tab, name: "1", named: false })) })),
    panes: list.map((a) => ({ pane: a.pane, tab: a.tab, terminal: a.address, cwd: "/w/app", title: a.title, program: a.program })),
    terminals: list.map((a) => ({ address: a.address, state: "live", pid: 1, foreground: { pid: 2, name: a.program.key, argv: [a.program.key] } })),
    agents: list, machines: [{ name: null, layout: "ready" }, { name: "box", layout: "ready" }], ...over,
  });
  Object.assign(W.shared, { "agents.sort": sort, "agents.sort.defaultActiveMigrated": true });
  const cx = makeCx(), v = new Agents();
  v.init({}, cx);
  v.idleOpen = true;
  return { v, cx, draw: () => v.render(cx) };
}
const agent = (i, over = {}) => ({ address: `t${i}`, pane: `p${i}`, tab: `b${i}`, space: "s0", space_name: "Shop", tab_name: "1", status: "working", title: "", program: { key: "claude", name: "Claude", icon: "c.svg", tint: true }, ...over });
/** The name in an agent row: its first text that is cut when it is too long. */
const nameOf = (tree, address) => words([...all(find(tree, `ag-${address}`))].find((n) => n.st.truncate));
const order = (tree, re) => [...all(tree)].map((n) => n.idName ?? "").filter((id) => re.test(id));

test("AV1: a row says the title alone, whatever marks the agent puts before it", () => {
  const MARKS = ["π - ", "π- ", "✦  ", "✳ ", "⠋ ", "⠙ - ", "· ", "[ ! ] ", "[ . ] ", "⏳ ", "✋ ", "* "];
  const CORES = ["Fix the login", "[web] login", "“Quoted” words", "🔴 login", "❤️ deploy", "登录修复", "πi estimates", "3 ways to sort", "(draft) notes", "Émigré list"];
  for (let i = 0; i < 400; i++) {
    const seed = 20270800 + i, d = dice(seed), core = d.pick(CORES) + (d.chance(0.5) ? ` ${d.hex(4)}` : ""), marks = Array.from({ length: d.int(3) }, () => d.pick(MARKS)).join("");
    const key = d.pick(["claude", "codex", "pi"]);
    reset();
    const a = agent(0, { title: marks + core, program: { key, name: key, icon: "a.svg", tint: true } });
    assert.equal(nameOf(view([a], d.pick(["priority", "grouped", "active-priority"])).draw(), "t0"), core, `seed ${seed}: ${JSON.stringify(marks + core)}`);
  }
});

test("AV2: in a flat row the machine stands before the space, so the spaces of all rows line up beside the time", () => {
  for (let i = 0; i < 60; i++) {
    const seed = 20270900 + i, d = dice(seed);
    reset();
    const list = Array.from({ length: 2 + d.int(6) }, (_, k) => { const m = d.chance(0.5) ? "box/" : "", s = d.int(3); return agent(k, { address: `${m}t${k}`, space: `${m}s${s}`, space_name: `Space ${s}`, title: `Task ${d.hex(5)}`, status: d.pick(["working", "blocked", "done", "idle"]), pinned: d.chance(0.2) }); });
    const tree = view(list, "priority").draw();
    for (const a of list) {
      const says = [...all(find(tree, `ag-${a.address}`))].filter((n) => n.st.truncate).map(words);
      assert.deepEqual(says, [a.title, ...(a.address.includes("/") ? ["box"] : []), a.space_name], `seed ${seed}, ${a.address}`);
    }
  }
});

test("AV3: grouped by space, only a start moves a space, and to the top; a finish, a look and a restart move none", () => {
  for (let i = 0; i < 40; i++) {
    const seed = 20271000 + i, d = dice(seed), n = 2 + d.int(4), sort = d.pick(["grouped", "space-priority"]);
    reset();
    let now = Date.now() - 1e6;
    let list = Array.from({ length: n + d.int(5) }, (_, k) => agent(k, { space: `s${k % n}`, space_name: `Space ${k % n}`, status: "idle", since: now }));
    let s = view(list, sort);
    const spaces = () => order(s.draw(), /^sp-s\d$/);
    // Every space has started once, in a random order.
    for (const k of d.shuffle([...Array(n).keys()])) { list = W.D.agents = list.map((a, j) => (j === k ? { ...a, status: "working", since: ++now } : a)); s.draw(); }
    let was = spaces();
    for (let step = 0; step < 25; step++) {
      const k = d.int(list.length), old = list[k], to = d.pick({ idle: ["working", "blocked"], done: ["idle", "working"], working: ["done", "idle", "blocked"], blocked: ["working", "done"] }[old.status]);
      const starts = to === "working" || to === "blocked", told = `seed ${seed}, step ${step}: ${old.space} ${old.status} -> ${to}`;
      list = W.D.agents = list.map((a, j) => (j === k ? { ...a, status: to, since: (now += 1 + d.int(50)) } : a));
      if (d.chance(0.15)) s = view(list, sort);
      const is = spaces();
      assert.deepEqual(is, starts ? [`sp-${old.space}`, ...was.filter((x) => x !== `sp-${old.space}`)] : was, told);
      was = is;
    }
  }
});

test("AV4: an agent that finishes while you look elsewhere shows as done until you look, also one that only says idle", () => {
  for (let i = 0; i < 40; i++) {
    const seed = 20271100 + i, d = dice(seed), news = new Set();
    reset();
    let list = Array.from({ length: 2 + d.int(5) }, (_, k) => agent(k, { title: `Task ${k}`, status: d.pick(["idle", "working"]) }));
    const s = view(list, "priority");
    s.draw();
    for (let step = 0; step < 25; step++) {
      const k = d.int(list.length), look = d.chance(0.3) ? list[d.int(list.length)].address : null;
      if (look) list = list.map((a) => ({ ...a, focused: a.address === look }));
      else list = list.map((a, j) => (j === k ? { ...a, status: a.status === "working" ? "idle" : "working" } : a));
      const at = list.find((a) => a.focused);
      if (!look && list[k].status === "idle" && list[k] !== at) news.add(list[k].address);
      if (!look && list[k].status === "working") news.delete(list[k].address);
      if (at) news.delete(at.address);
      W.D.agents = list;
      W.D.focused = at ? { pane: at.pane, agent: at.address, space: at.space, tab: at.tab } : { pane: "p-none" };
      const tree = s.draw(), shown = list.filter((a) => find(tree, `mark-${a.address}`)?.st.tooltip === "Mark as read").map((a) => a.address);
      assert.deepEqual(shown, list.filter((a) => news.has(a.address)).map((a) => a.address), `seed ${seed}, step ${step}`);
    }
  }
});

test("AV5: while an agent is restarted its row stays and the list does not scroll", () => {
  for (let i = 0; i < 60; i++) {
    const seed = 20271200 + i, d = dice(seed), n = 3 + d.int(8);
    reset();
    const k = d.int(n), look = d.chance(0.7) ? k : d.int(n);
    const list = Array.from({ length: n }, (_, j) => agent(j, { title: `Task ${j}`, status: d.pick(["idle", "working", "done"]), focused: j === look }));
    const s = view(list, d.pick(["priority", "grouped"]), { focused: { pane: `p${look}`, agent: `t${look}` } });
    s.draw();
    const rows = () => order(s.draw(), /^ag-t\d+$/).sort(), was = rows(), scrolls = W.scrolls.length, told = `seed ${seed}: t${k} of ${n}`;
    W.shared["session-manager.restarting"] = { [`t${k}`]: { expiresAt: Date.now() + 60000 } };
    W.D.agents = list.filter((_, j) => j !== k); // at its shell
    if (look === k) W.D.focused = d.pick([{ pane: `p${k}` }, null]); // the focus may leave with it
    assert.deepEqual(rows(), was, told);
    W.D.agents = list;
    W.D.focused = { pane: `p${look}`, agent: `t${look}` };
    if (d.chance(0.5)) W.shared["session-manager.restarting"] = {};
    assert.deepEqual(rows(), was, told);
    assert.equal(W.scrolls.length, scrolls, told);
  }
});

test("AV6: a menu beside the agents always has one row lit, Enter runs that one, and Escape closes it", async () => {
  for (let i = 0; i < 80; i++) {
    const seed = 20271300 + i, d = dice(seed), a = agent(0, { title: "Task", status: d.pick(["idle", "working"]) });
    reset();
    const { v, cx, draw } = view([a], "priority", { props: { overlay: 7, menu: { address: "t0" } } });
    const press = (key) => draw().on.on_key_down({ key }, cx), lit = () => order(draw(), /^mi-/).filter((id) => find(draw(), id).st.bg);
    for (let k = 0; k < 8; k++) {
      W.D.agents = d.chance(0.25) ? [] : [a]; // its row can go and come back while the menu is open
      press(d.pick(["down", "up", "x"]));
    }
    W.D.agents = [a];
    assert.equal(lit().length, 1, `seed ${seed}`);
    const at = lit()[0], did = JSON.stringify;
    const effect = () => did([W.shared, W.clip, W.notifies.map((n) => n.title)]).replace(/\d{13}(\.\d+)?(-\w+)?/g, "now");
    const keep = { ...W.shared };
    press("enter");
    const byKey = effect();
    W.shared = { ...keep }; W.clip = null; W.notifies = [];
    find(draw(), at).on.on_click({}, cx);
    assert.equal(byKey, effect(), `seed ${seed}: ${at}`);
    W.closed = [];
    W.D.props = d.pick([W.D.props, { menu: { address: "t0" } }]);
    press("escape");
    assert.deepEqual(W.closed, [7], `seed ${seed}`);
    v.close();
  }
  for (let i = 0; i < 20; i++) {
    const seed = 20271400 + i, d = dice(seed), ids = Array.from({ length: d.int(14) }, (_, k) => `s${k}`);
    reset();
    Object.assign(W.D, { spaces: ids.map((id) => ({ id, name: id, tabs: [] })), props: { overlay: 9, recent: ids } });
    const cx = makeCx(), v = new Recent();
    v.init({}, cx);
    assert.ok(W.focus, `seed ${seed}: the menu has no keys`);
    v.render(cx).on.on_key_down?.({ key: "escape" }, cx);
    assert.deepEqual(W.closed, [9], `seed ${seed}: ${ids.length} spaces`);
  }
  // The box of Continue goes when its search ends, however that ends and whatever became of what it was opened with.
  for (let i = 0; i < 20; i++) {
    const seed = 20271500 + i, d = dice(seed), out = d.pick(["", "/w\nclaude --resume x", "{"]), code = d.int(2);
    const answer = async () => { W.D.props = d.pick([undefined, {}, { overlay: 5 }]); return { code, stdout: out, stderr: "no" }; };
    reset({ exec: answer, hc: answer });
    Object.assign(W.D, { spaces: [], focused: { cwd: "/w" }, props: { overlay: 5 } });
    const cx = makeCx();
    new Continue().init({}, cx);
    await cx.idle();
    assert.deepEqual(W.closed, [5], `seed ${seed}`);
  }
});
