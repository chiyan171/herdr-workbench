// MW1-MW6: what every mod of the sides owes the window: it starts whatever it finds in its store, goes on listening after a
// command failed, rests while the window is hidden, draws only real colours, and gives back what it took.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { W, all, install, makeCx, reset, words } from "./mod-window.mjs";
import { dice } from "./fuzz-rng.mjs";

const hooks = install();
after(() => hooks.deregister());
const NAMES = ["session-manager", "spaces-sidebar", "side-names", "mark-agents-unread", "hide-names", "back-and-forward", "menu-names", "hopback", "machine-add-isolated"];
const MODS = new Map(await Promise.all(NAMES.map(async (n) => [n, (await import(`../overlay/mods/${n}/main.js`)).default])));
const JUNK = ["", "{", "null", "[]", "{}", "5", "true", "\"x\"", "[null]", "[{}]", "{\"machines\":5}", "\u0000"];
const SAID = ["", "{", "[]", "{}", "error: no such machine", "<html>"];
const log = console.log;
console.log = (...a) => { if (!/command error|spaces-sidebar sessions/.test(String(a[0]))) log(...a); };

/** A window with a few spaces, tabs, terminals and agents, some on a machine. */
function desk(d) {
  const spaces = [], panes = [], terminals = [], agents = [], machines = [{ name: null, layout: "ready" }, { name: "box", layout: d.pick(["ready", "offline"]) }];
  for (let i = 0, n = 1 + d.int(4); i < n; i++) {
    const machine = d.pick([null, null, "box"]), m = machine ? `${machine}/` : "", tabs = [];
    for (let j = 0; j < 1 + d.int(3); j++) {
      const k = `${i}${j}`, app = d.pick(["claude", "codex", "pi"]), status = d.pick(["idle", "working", "blocked", "done"]), on = d.chance(0.7);
      tabs.push({ id: `${m}b${k}`, name: d.pick(["1", "2", "Review"]), named: d.chance(0.5), active: j === 0 });
      panes.push({ pane: `${m}p${k}`, tab: `${m}b${k}`, terminal: `${m}t${k}`, cwd: `/w/${i}`, title: "Work", program: { key: app, name: app, agent: on, icon: "a.svg", tint: true }, status: on ? status : undefined });
      terminals.push({ address: `${m}t${k}`, state: "live", pid: 10, argv: ["/bin/zsh"], cwd: `/w/${i}`, title: "Work", turn: 1, program: { key: app, agent: on }, status: on ? { app, state: status } : null, foreground: { pid: 11, name: on ? app : "zsh", argv: [on ? app : "/bin/zsh"], cwd: `/w/${i}` } });
      if (on) agents.push({ address: `${m}t${k}`, pane: `${m}p${k}`, tab: `${m}b${k}`, space: `${m}s${i}`, space_name: `Space ${i}`, tab_name: "1", status, title: `Title ${k}`, pinned: d.chance(0.2), focused: i + j === 0, since: Date.now() - d.int(1e7), program: { key: app, name: app, icon: "a.svg", tint: true } });
    }
    spaces.push({ id: `${m}s${i}`, name: `Space ${i}`, folder: `/w/${i}`, machine, active: i === 0, tabs });
  }
  return { spaces, panes, terminals, agents, machines, focused: { space: spaces[0].id, tab: panes[0].tab, pane: panes[0].pane, terminal: panes[0].terminal, agent: agents[0]?.address, cwd: "/w/0" } };
}
/** Starts a mod; what it says about its own fault is thrown. */
function start(name, over = {}) {
  const cx = makeCx(), v = new (MODS.get(name))();
  Object.assign(W.D, over);
  v.init({}, cx);
  return { v, cx, draw: () => v.render(cx) };
}
const rest = () => new Promise((r) => setTimeout(r, 4));
const quit = ({ v, cx }) => { v.close?.(cx); for (const t of W.timers) t.off = true; };

test("MW1: a mod starts and draws whatever stands in its store and whatever Herdr answers", async () => {
  for (const [m, name] of NAMES.entries()) {
    reset();
    quit(start(name, desk(dice(1))));
    const keys = W.asked;
    for (let i = 0; i < 12; i++) {
      const seed = 20270300 + m * 100 + i, d = dice(seed), store = Object.fromEntries([...keys].map((k) => [k, d.pick(JUNK)])), said = d.pick(SAID), told = `${name}, seed ${seed}: ${JSON.stringify({ store, said })}`;
      const answer = async () => ({ code: d.pick([0, 0, 1]), stdout: said, stderr: "" });
      reset({ store, exec: answer, hc: answer });
      const s = start(name, { ...desk(d), ...(name === "side-names" ? { props: { part: d.pick(["spaces", "agents"]) } } : {}) });
      assert.doesNotThrow(s.draw, told);
      for (const t of W.timers) if (t.every) assert.doesNotThrow(() => t.fn(s.cx), told);
      await rest();
      assert.doesNotThrow(s.draw, told);
      await s.cx.idle();
      assert.equal(W.crash, null, `${told}: ${W.crash?.stack}`);
      quit(s);
    }
  }
});

test("MW2: after a command that failed the next one is still heard", async () => {
  const CMDS = { "session-manager": ["refresh", "suspend", "resume", "toggle-suspend"], "spaces-sidebar": ["new-folder", "fold-all", "unfold-all"], "mark-agents-unread": ["toggle"], "hide-names": ["toggle"], "back-and-forward": ["back", "forward"] };
  for (const [name, cmds] of Object.entries(CMDS)) {
    for (let i = 0; i < 12; i++) {
      const seed = 20270400 + i, d = dice(seed);
      reset();
      const s = start(name, desk(d));
      if (name === "back-and-forward") for (const sp of W.D.spaces) for (const tb of sp.tabs) { W.D.focused = { space: sp.id, tab: tb.id }; s.draw(); }
      await rest();
      const heard = W.waiting.length;
      // The host refuses: every write and every call throws.
      const no = () => { throw new Error("the host says no"); }, { spaces, agents } = W.D;
      W.onRun = no;
      const shared = W.shared;
      W.shared = new Proxy(shared, { set: no });
      Object.defineProperty(W.D, "agents", { configurable: true, get: no });
      Object.defineProperty(W.D, "spaces", { configurable: true, get: no });
      const said = cmds.concat(d.pick(cmds), d.pick(cmds));
      for (const c of said) { W.waiting.at(-1)(c); await rest(); }
      assert.equal(W.waiting.length - heard, said.length, `${name}, seed ${seed}: deaf after ${said.slice(0, W.waiting.length - heard + 1)}`);
      for (const [k, value] of Object.entries({ spaces, agents })) Object.defineProperty(W.D, k, { configurable: true, writable: true, enumerable: true, value });
      quit(s);
    }
  }
});

test("MW3: a panel that closes gives back every scroll position and input it took", async () => {
  const OPEN = { "side-names": [{ part: "spaces" }, { part: "agents" }, { menu: "machines" }, { menu: "space", space: "s0" }], "mark-agents-unread": [{}, { mutedMenu: true, overlay: 1 }, { menu: { address: "t00" } }], "spaces-sidebar": [{}], "session-manager": [{}, { standalone: true }] };
  for (const [name, ways] of Object.entries(OPEN)) {
    for (const [i, props] of ways.entries()) {
      const seed = 20270500 + i;
      reset();
      const s = start(name, { ...desk(dice(seed)), props });
      s.draw();
      await rest();
      quit(s);
      const kept = W.made.filter((h) => !W.released.includes(h));
      assert.equal(kept.length, 0, `${name}, seed ${seed}, ${JSON.stringify(props)}: ${kept.map((h) => h.constructor.name)}`);
    }
  }
});

test("MW4: while the window is hidden no timer of the sides asks the core, a machine or the disk", async () => {
  for (const [m, name] of NAMES.entries()) {
    for (let i = 0; i < 6; i++) {
      const seed = 20270600 + m * 10 + i, asked = [];
      reset();
      const s = start(name, { ...desk(dice(seed)), window: { visible: true, active: true } });
      s.draw();
      await s.cx.idle();
      const ask = async (...a) => { asked.push(a); return { code: 1, stdout: "", stderr: "" }; };
      W.exec = W.hc = ask;
      W.D.window = { visible: false, active: false };
      const redraws = W.redraws;
      for (let k = 0; k < 3; k++) for (const t of W.timers) if (t.every && !t.off) t.fn(s.cx);
      await rest();
      assert.deepEqual(asked, [], `${name}, seed ${seed}`);
      assert.equal(W.redraws, redraws, `${name}, seed ${seed}: drawn for nobody`);
      quit(s);
    }
  }
});

test("MW5: every colour drawn is a colour, whatever the theme writes its colours like", async () => {
  const COLOR = ["bg", "text_color", "border_color"];
  for (const [m, name] of NAMES.entries()) {
    for (let i = 0; i < 6; i++) {
      const seed = 20270700 + m * 10 + i, d = dice(seed), theme = new Proxy({}, { get: (t, k) => (t[k] ??= `#${d.hex(d.pick([6, 8]))}`) });
      reset();
      const s = start(name, { ...desk(d), theme });
      s.draw();
      await rest();
      for (const el of all(s.draw())) {
        for (const k of COLOR) if (typeof el.st[k] === "string") assert.match(el.st[k], /^#([0-9a-f]{6}|[0-9a-f]{8})$/i, `${name}, seed ${seed}: ${k} of ${el.idName}`);
      }
      quit(s);
    }
  }
});

test("MW7: an agent whose session restarts keeps its row while its shell is in front, and only then", async () => {
  let looked = 0;
  for (let i = 0; i < 60; i++) {
    const seed = 20270800 + i, d = dice(seed), its = `Fix ${i} here`;
    reset({ store: {} });
    const s = start("mark-agents-unread", desk(d)), a = W.D.agents.length ? d.pick(W.D.agents) : null;
    if (!a) { quit(s); continue; }
    const t = W.D.terminals.find((x) => x.address === a.address), pane = W.D.panes.find((x) => x.terminal === a.address), row = () => words(s.draw()).includes(its);
    a.title = t.title = pane.title = its;
    for (const x of W.D.agents) x.status = d.pick(["working", "blocked"]);
    if (!row()) { quit(s); continue; } // not every tab shows the title
    looked++;
    const on = d.chance(0.7), late = d.chance(0.3);
    // The agent has quit: Herdr no longer lists it, and the terminal shows its shell.
    W.D.agents = W.D.agents.filter((x) => x !== a);
    Object.assign(t, { status: null, program: { key: "zsh", agent: false }, foreground: { pid: 10, name: "zsh" } });
    if (on) W.shared["session-manager.restarting"] = { [a.address]: { token: "k", expiresAt: Date.now() + (late ? -1 : 60000) } };
    assert.equal(row(), on && !late, `seed ${seed}: ${a.address}, restarting ${on}, over ${late}`);
    quit(s);
  }
  assert.ok(looked > 20, `only ${looked} rows were looked at`);
});
