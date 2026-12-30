// TC1-TC17: Cmd+W, Cmd+Shift+W and the tab's right-click menu close a pane, a tab or several, and never silently lose an
// agent's work, unsaved files or a space. The title bar, the menu, the question and the web tab are the real ones; Herdr is a small one here.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { W, all, find, install, makeCx, reset, words } from "./mod-window.mjs";

const hooks = install();
after(() => hooks.deregister());
const load = async (f) => import(`../overlay/mods/${f}`);
const { default: Tabs } = await load("tabs-names/main.js");
const { default: Menu } = await load("menu-names/main.js");
const { default: Sidebar } = await load("spaces-sidebar/main.js");
const { default: WebViewer } = await load("web-viewer/main.js");
const { enterOverlay, leaveOverlay } = await load("tabs-names/overlay-guard.js");
const { placeOverlay } = await load("git-panel/overlay-place.js");

const OPEN = "herdr.openOverlays", SAFE = "tabs-names.safeClose", UNSAVED = "file-editor.unsaved";
const shared = (k) => W.shared[k] ?? null, setShared = (k, v) => { W.shared[k] = v; };
const click = { stop_propagation() {} };
const RULE = "─".repeat(40), box = (text) => `Agent\n${RULE}\n❯ ${text}\n${RULE}\n  ? for shortcuts`;

/**
 * A Herdr with these spaces, the first one shown. A tab is `{ id, name, panes, zoomed }`; a pane is "zsh", "idle", "busy" or "draft"
 * (an agent and what it is doing) or a mod. The first tab of a space is the active one and the last pane of a tab has the keyboard,
 * unless `active` or `focus` say otherwise. `slow` is how long a tab takes to come and to go, `boot` the shell of a new one to start.
 */
function herdr(spaces, { slow = 0, boot = 0, wide = false } = {}) {
  const h = {
    slow, runs: [], dialogs: [], stuck: false, seen: 0, made: 0, focus: undefined,
    spaces: spaces.map((tabs, i) => ({ id: `s${i + 1}`, name: `Space ${i + 1}`, active: i === 0, tabs: tabs.map((t, k) => ({ active: k === 0, ...t, panes: (t.panes ?? ["zsh"]).map((what, n) => ({ id: `${t.id}-${n}`, what })) })) })),
    get tabs() { return h.spaces[0].tabs.map((t) => t.id); },
    tab: (id) => h.spaces.flatMap((s) => s.tabs).find((t) => t.id === id),
    pane: (id) => h.spaces.flatMap((s) => s.tabs).flatMap((t) => t.panes).find((p) => p.id === id),
    show: (id) => { for (const s of h.spaces) if (s.tabs.some((t) => t.id === id)) for (const t of s.tabs) t.active = t.id === id; },
    ends: () => h.runs.filter(([c]) => /^(tab|pane)\./.test(c)).map(([c, a]) => `${c} ${a.id ?? a.pane ?? a.space}`),
  };
  const isMod = (p) => p.what.includes("-"), shown = (s, t) => s.active && t.active;
  const later = (fn) => (h.slow ? setTimeout(fn, h.slow) : fn());
  reset();
  // Herdr lists a mod's pane only while it is drawn: not in a tab behind, and not behind a zoom.
  const listed = () => h.spaces.flatMap((s) => s.tabs.flatMap((t) => t.panes.filter((p, i) => !isMod(p) || (shown(s, t) && (!t.zoomed || i === t.panes.length - 1))).map((p) => ({ s, t, p }))));
  const keyboard = () => { const s = h.spaces.find((x) => x.active), t = s?.tabs.find((x) => x.active); return { t, p: t?.panes.at(-1) }; };
  Object.defineProperties(W.D, Object.getOwnPropertyDescriptors({
    get spaces() { return h.spaces.map((s) => ({ ...s, folder: "/w", machine: null, tabs: s.tabs.map((t, i) => ({ id: t.id, name: t.name ?? "Terminal", named: Boolean(t.name), index: i + 1, active: t.active, status: null, panes: t.panes.length, zoomed: Boolean(t.zoomed) })) })); },
    get panes() { return listed().map(({ t, p }) => ({ pane: p.id, tab: t.id, title: "", focused: h.flagged === undefined ? p === keyboard().p : p.id === h.flagged, zoomed: Boolean(t.zoomed) && p === t.panes.at(-1), ...(isMod(p) ? { mod: p.what, terminal: null } : { terminal: `x-${p.id}`, cwd: "/w", status: p.what === "zsh" ? null : p.what === "busy" ? "working" : "idle", program: { key: p.what === "zsh" ? "zsh" : "claude", name: p.what === "zsh" ? "zsh" : "Claude", agent: p.what !== "zsh" } }) })); },
    get terminals() { return h.spaces.flatMap((s) => s.tabs).flatMap((t) => t.panes).filter((p) => !isMod(p)).map((p) => ({ address: `x-${p.id}`, id: `x-${p.id}`, state: "live", pid: 1, status: p.what === "zsh" ? null : { state: "idle" }, foreground: p.from > Date.now() ? null : p.what === "zsh" ? { pid: 1, name: "zsh", argv: ["zsh", "-il"] } : { pid: 2, name: "claude", argv: ["claude"] } })); },
    get focused() { const { t, p } = keyboard(); return h.focus === undefined ? { space: h.spaces[0].id, tab: t?.id, pane: p?.id ?? null } : h.focus; },
    get layout() { return { id: "root", children: [{ id: "wide-files-panel", hidden: !wide }] }; },
  }));
  W.hc = async ([, address]) => ({ code: 0, stdout: box(h.pane(address.slice(2))?.what === "draft" ? "half a thought" : ""), stderr: "" });
  W.onRun = (what, a = {}) => {
    h.runs.push([what, a]);
    if (h.stuck && what !== "tab.select") return;
    if (what === "tab.new") later(() => { const s = h.spaces.find((x) => x.id === a.space), id = `new${++h.made}`; for (const t of s.tabs) t.active = false; s.tabs.push({ id, active: true, panes: [{ id: `${id}-0`, what: "zsh", from: Date.now() + boot }] }); });
    if (what === "tab.select") h.show(a.id);
    if (what === "tab.close" || what === "pane.close") later(() => {
      for (const s of h.spaces) for (const t of [...s.tabs]) {
        if (what === "pane.close" ? !t.panes.some((p) => p.id === a.pane) : t.id !== a.id) continue;
        if (what === "pane.close") { t.panes = t.panes.filter((p) => p.id !== a.pane); if (t.panes.length < 2) t.zoomed = false; if (t.panes.length) continue; }
        const at = s.tabs.indexOf(t);
        s.tabs.splice(at, 1);
        if (t.active && s.tabs.length) (s.tabs[at] ?? s.tabs[at - 1]).active = true;
      }
    });
  };
  const cx = makeCx(), view = h.view = new Tabs();
  view.init({}, cx);
  h.cx = cx;
  const tick = () => new Promise((r) => setTimeout(r, 1));
  /** What Herdr does by itself: the timer of the title bar, and a question that opens is there a moment later. */
  const turn = () => {
    view.drainSharedSafeClose(cx);
    for (; h.seen < W.overlays.length; h.seen++) {
      const o = W.overlays[h.seen], id = h.seen + 1;
      if (o.mod !== "spaces-sidebar") continue;
      const props = { ...o.props, overlay: String(id) }, d = { ask: o.props.confirm, open: true, view: new Sidebar() }, as = (fn) => { W.D.props = props; return fn(); };
      as(() => d.view.init({}, cx));
      d.press = (button) => { const n = as(() => find(d.view.render(cx), button)); as(() => n.on.on_click(click, cx)); d.view.close(); d.open = false; };
      d.escape = () => { as(() => d.view.close()); d.open = false; };
      h.dialogs.push(d);
    }
  };
  h.until = async (what, done) => {
    for (let i = 0; i < 3000; i++) { turn(); if (done()) return; await tick(); }
    assert.fail(`it never came to this: ${what}; ${JSON.stringify(h.runs)}`);
  };
  h.rest = () => h.until("rest", () => !view._safeClosing && !view._safeCloseKeys.size && !shared(SAFE));
  h.asks = (n = h.dialogs.length + 1) => h.until(`question ${n}`, () => h.dialogs.length >= n && !view._safeCloseKeys.size);
  h.key = async (command) => { await h.until("it listens", () => W.waiting.length > 0); W.waiting.shift()(command); await tick(); };
  /** The right-click menu of a tab, as the tab strip opens it. */
  h.menu = (id) => {
    find(view.render(cx), `tab-${id}`).on["on_mouse_down:right"](click, cx);
    const o = W.overlays.at(-1), props = { ...o.props, overlay: "menu" }, menu = new Menu();
    h.seen = W.overlays.length;
    W.D.props = props;
    menu.init({}, cx);
    const draw = () => { W.D.props = props; return menu.render(cx); }, node = draw();
    const rows = [...all(node)].filter((n) => /^mi-\d+$/.test(n.idName ?? ""));
    const lines = [...all(node)].filter((n) => n.st?.h === 1).length;
    menu.close();
    return { labels: rows.map((r) => words(r)), lines, high: o.cutoutHeight, choose: (label) => { W.D.props = props; rows.find((r) => words(r) === label).on.on_click(click, cx); } };
  };
  return h;
}
const agent = (id, what = "idle") => ({ id, name: id, panes: [what] }), shell = (id) => ({ id, panes: ["zsh"] });

test("TC1: Cmd+W closes the panes of a split tab one by one, then the tab, and Cmd+Shift+W the pane with the keyboard", async () => {
  const h = herdr([[{ id: "a", panes: ["zsh", "git-panel", "idle"] }, shell("b")]]);
  for (let i = 0; i < 3; i++) { await h.key("close-tab"); await h.rest(); }
  assert.deepEqual(h.ends(), ["pane.close a-2", "pane.close a-1", "tab.close a"]);
  assert.deepEqual(h.tabs, ["b"]);
  const p = herdr([[{ id: "a", panes: ["zsh", "zsh"] }, shell("b")]]);
  await p.key("close-pane"); await p.rest();
  assert.deepEqual(p.ends(), ["pane.close a-1"]);
});

test("TC2: when the keyboard is in no pane of the tab, Cmd+W takes the pane marked as focused there, and without one it closes nothing", async () => {
  for (const focus of [null, { tab: "a", pane: null }, { tab: "b", pane: "b-0" }]) {
    const h = herdr([[{ id: "a", panes: ["zsh", "zsh"] }, shell("b")]]);
    h.focus = focus; h.flagged = "a-0";
    await h.key("close-tab"); await h.rest();
    assert.deepEqual(h.ends(), ["pane.close a-0"], JSON.stringify(focus));
    const none = herdr([[{ id: "a", panes: ["zsh", "zsh"] }, shell("b")]]);
    none.focus = focus; none.flagged = null;
    await none.key("close-tab"); await none.rest();
    assert.deepEqual(none.ends(), [], `${JSON.stringify(focus)}: never the whole tab`);
  }
});

test("TC3: a zoomed pane in the only tab of a space closes alone, although the pane behind it is not listed: no new terminal", async () => {
  for (const key of ["close-tab", "close-pane"]) {
    const h = herdr([[{ id: "a", zoomed: true, panes: ["git-panel", "zsh"] }]]);
    assert.equal(W.D.panes.length, 1);
    await h.key(key); await h.rest();
    assert.deepEqual(h.ends(), ["pane.close a-1"], key);
    assert.deepEqual(h.tab("a").panes.map((p) => p.what), ["git-panel"]);
  }
});

test("TC4: Cmd+W pressed again and again closes once, makes one new terminal and asks once", async () => {
  const h = herdr([[agent("a"), agent("b"), agent("c")]], { slow: 20 });
  for (let i = 0; i < 5; i++) await h.key("close-tab");
  await h.rest();
  assert.deepEqual(h.ends(), ["tab.close a"]);

  const last = herdr([[agent("a")]], { slow: 20 });
  for (let i = 0; i < 25; i++) await last.key("close-tab");
  await last.rest();
  assert.deepEqual(last.ends(), ["tab.new s1", "tab.close a"]);
  assert.deepEqual(last.tabs, ["new1"], "the new terminal stays");

  const busy = herdr([[agent("a", "busy"), agent("b")]]);
  for (let i = 0; i < 5; i++) await busy.key("close-tab");
  await busy.asks(1);
  for (let i = 0; i < 5; i++) await busy.key("close-tab");
  await busy.rest();
  assert.equal(busy.dialogs.length, 1);
  assert.deepEqual(busy.ends(), []);

  // While the screen is read, and the answer is no: it does not ask again.
  const read = herdr([[agent("a", "draft"), agent("b")]]), { hc } = W;
  W.hc = async (args) => { await new Promise((r) => setTimeout(r, 30)); return hc(args); };
  for (let i = 0; i < 5; i++) await read.key("close-tab");
  await read.asks(1);
  read.dialogs[0].press("no");
  await read.rest();
  assert.equal(W.overlays.length, 1);

  // While the new terminal does not come, and while its shell starts: one is enough.
  const never = herdr([[agent("a")]]);
  never.stuck = true;
  for (let i = 0; i < 5; i++) await never.key("close-tab");
  await never.rest();
  assert.deepEqual(never.ends(), ["tab.new s1"]);
  const starts = herdr([[agent("a")]], { boot: 25 });
  for (let i = 0; i < 12; i++) await starts.key("close-tab");
  await starts.rest();
  assert.deepEqual(starts.ends(), ["tab.new s1", "tab.close a"]);
});

test("TC5: Cmd+W and Cmd+Shift+W do nothing under an open menu or dialog, and work beside a window that stays open", async () => {
  for (const key of ["close-tab", "close-pane"]) {
    const h = herdr([[agent("a"), agent("b")]]);
    enterOverlay("o9", shared, setShared);
    await h.key(key); await h.rest();
    assert.deepEqual(h.ends(), [], key);
    leaveOverlay("o9", shared, setShared);
    placeOverlay("w1", "git-panel", { x: 1, y: 1, width: 300, height: 200 }, shared, setShared);
    await h.key(key); await h.rest();
    assert.equal(h.ends().length, 1, key);
  }
});

test("TC6: a space keeps a terminal: its last tab is replaced, an empty terminal stays, and without a new one nothing closes", async () => {
  const h = herdr([[agent("a")]]);
  await h.key("close-tab"); await h.rest();
  assert.deepEqual(h.ends(), ["tab.new s1", "tab.close a"]);
  await h.key("close-tab"); await h.rest();
  assert.deepEqual(h.tabs, ["new1"]);
  assert.match(W.notifies.at(-1).title, /已保留占位终端/);
  const stuck = herdr([[agent("a")]]);
  stuck.stuck = true;
  await stuck.key("close-tab"); await stuck.rest();
  assert.deepEqual(stuck.ends(), ["tab.new s1"]);
});

test("TC7: Close in the menu of a tab closes that whole tab, not the pane with the keyboard", async () => {
  const h = herdr([[shell("a"), { id: "b", panes: ["zsh", "zsh"] }, shell("c")]]);
  h.menu("b").choose("Close"); await h.rest();
  assert.deepEqual(h.ends(), ["tab.close b"]);
});

test("TC8: the menu closes the others, those to the left or to the right, as they are when it is clicked, and offers only what there is", async () => {
  const first = ["Rename", "New tab", "Close"], O = "Close others", L = "Close to the left", R = "Close to the right";
  for (const [ids, on, rows, gone] of [
    [["a"], "a", [], {}],
    [["a", "b", "c"], "a", [O, R], { [O]: ["b", "c"], [R]: ["b", "c"] }],
    [["a", "b", "c"], "c", [O, L], { [O]: ["a", "b"], [L]: ["a", "b"] }],
    [["a", "b", "c", "d"], "b", [O, L, R], { [O]: ["a", "c", "d"], [L]: ["a"], [R]: ["c", "d"] }],
  ]) {
    const { labels, lines, high } = herdr([ids.map(shell), [shell("z")]]).menu(on);
    assert.deepEqual(labels, [...first, ...rows], on);
    assert.equal(lines, 1, "one line before all that close");
    assert.equal(high, 12 + 9 + 32 * labels.length, "the hole in a page is as high as the menu");
    for (const [label, closed] of Object.entries(gone)) {
      const h = herdr([ids.map(shell), [shell("z")]]);
      h.menu(on).choose(label); await h.rest();
      assert.deepEqual(h.tabs, ids.filter((id) => !closed.includes(id)), `${label} of ${on} in ${ids}`);
      assert.equal(h.spaces[1].tabs.length, 1);
    }
  }
  // The row that was seen is the one that acts, on the tabs of that moment.
  const h = herdr([["a", "b", "c"].map(shell)]), menu = h.menu("b");
  h.spaces[0].tabs.shift();
  h.spaces[0].tabs.push({ ...shell("d"), panes: [{ id: "d-0", what: "zsh" }] });
  h.show("b");
  menu.choose(R); await h.rest();
  assert.deepEqual(h.tabs, ["b"]);
  const left = herdr([["a", "b", "c"].map(shell)]), stale = left.menu("b");
  left.spaces[0].tabs.shift(); left.show("b");
  stale.choose(L); await left.rest();
  assert.deepEqual(left.tabs, ["b", "c"], "nothing is to the left any more");
});

const MIXED = () => [[{ id: "keep", name: "Keep", panes: ["zsh"] }, shell("zsh"), agent("busy", "busy"), agent("draft", "draft"), agent("idle"), { id: "files", name: "Files", panes: ["file-editor"] }, { id: "git", name: "Git", panes: ["git-panel"] }]];
const mixed = () => {
  const h = herdr(MIXED());
  W.shared["herdr.toolTabs"] = { "s1\neditor": "files", "s1\ngit": "git" };
  W.shared[UNSAVED] = { files: { count: 3, lost: 1 } };
  return h;
};

test("TC9: several tabs are asked about once, with names and reasons; all, only the rest, or nothing", async () => {
  const want = { yes: ["keep"], alt: ["keep", "busy", "draft", "files"], no: ["keep", "zsh", "busy", "draft", "idle", "files", "git"] };
  for (const [button, left] of Object.entries(want)) {
    const h = mixed(), menu = h.menu("keep");
    await h.cx.idle(); // the title bar notes the last terminal it has drawn
    const before = structuredClone(W.shared);
    menu.choose("Close others");
    await h.asks(1);
    const { ask } = h.dialogs[0];
    assert.equal(ask.title, "关闭 6 个标签页？");
    for (const line of [/「busy」Agent 正在执行任务/, /「draft」输入框里有没发送的内容/, /「Files」2 个文件没保存，草稿会保留；1 个文件没保存，关闭后会丢失/, /重新打开 Files 时恢复/]) assert.match(ask.detail, line);
    assert.doesNotMatch(ask.detail, /「(idle|Git|Keep)」/);
    assert.deepEqual([ask.danger, ask.button, ask.altButton], [true, "全部关闭", "只关闭其余 3 个"]);
    assert.deepEqual(h.ends(), [], "nothing closes before the answer");
    h.dialogs[0].press(button);
    await h.rest();
    assert.deepEqual(h.tabs, left, button);
    assert.equal(h.dialogs.length, 1);
    if (button === "yes") assert.deepEqual(W.shared["herdr.toolTabs"], {});
    if (button === "no") {
      assert.deepEqual(JSON.parse(JSON.stringify({ ...W.shared, [SAFE]: null, [OPEN]: null })), { ...before, [SAFE]: null, [OPEN]: null }, "cancel leaves nothing behind");
      assert.deepEqual([h.view._safeCloseQueue.length, h.view._safeCloseKeys.size, h.runs.length], [0, 0, 0]);
    }
  }
  // A long list is cut, and says so; with nothing else to close there is no third button; names stay hidden.
  const many = herdr([[shell("keep"), ...Array.from({ length: 9 }, (_, i) => agent(`secret${i}`, "busy"))]]);
  W.shared["names.hidden"] = true;
  many.menu("keep").choose("Close others");
  await many.asks(1);
  const { ask } = many.dialogs[0];
  assert.match(ask.detail, /还有 3 个/);
  assert.equal(ask.altButton, undefined);
  assert.doesNotMatch(JSON.stringify([ask.title, ask.detail]), /secret/);
});

test("TC10: a tab that closes is forgotten as the place of its module, and the file tree goes only with the tab it stands beside", async () => {
  for (const [shown, hides] of [["files", false], ["git", true]]) {
    const h = herdr([[{ id: "files", name: "Files", panes: ["file-editor"] }, { id: "git", name: "Git", panes: ["git-panel"] }, shell("a")]], { wide: true });
    W.shared["herdr.toolTabs"] = { "s1\neditor": "files", "s1\ngit": "git" };
    h.show(shown);
    h.view.enqueueSafeClose({ kind: "tab", tabId: "git" }, h.cx); await h.rest();
    assert.deepEqual(W.shared["herdr.toolTabs"], { "s1\neditor": "files" });
    assert.equal(h.runs.some(([c]) => c === "layout.hide"), hides, `beside ${shown}`);
  }
  // Also when its last pane closes, and when it is replaced; a pane beside another one leaves the tab as it is.
  for (const [tabs, forgotten] of [[[{ id: "git", panes: ["git-panel"] }, shell("a")], true], [[{ id: "git", panes: ["git-panel"] }], true], [[{ id: "git", panes: ["git-panel", "zsh"] }], false]]) {
    const h = herdr([tabs]);
    W.shared["herdr.toolTabs"] = { "s1\ngit": "git" };
    await h.key("close-pane"); await h.rest();
    assert.deepEqual(W.shared["herdr.toolTabs"], forgotten ? {} : { "s1\ngit": "git" });
  }
});

test("TC11: yes counts for what the person was told: an agent that got busy meanwhile is asked about, and a tab made meanwhile stays", async () => {
  const h = mixed();
  h.menu("keep").choose("Close others");
  await h.asks(1);
  h.pane("idle-0").what = "busy";
  h.spaces[0].tabs.push({ id: "late", active: false, panes: [{ id: "late-0", what: "zsh" }] });
  h.dialogs[0].press("yes");
  await h.asks(2);
  assert.deepEqual(h.ends(), [], "still nothing has closed");
  assert.match(h.dialogs[1].ask.detail, /「idle」/);
  assert.doesNotMatch(h.dialogs[1].ask.detail, /「(busy|draft|Files)」/);
  h.dialogs[1].press("yes");
  await h.rest();
  assert.deepEqual(h.tabs, ["keep", "late"]);
  assert.equal(h.dialogs.length, 2);
});

test("TC12: when the tab that was to stay is gone by the answer, the space still keeps a terminal", async () => {
  const h = herdr([[agent("keep"), agent("a", "busy"), agent("b")]]);
  h.menu("keep").choose("Close others");
  await h.asks(1);
  h.spaces[0].tabs.shift(); h.show("a");
  h.dialogs[0].press("yes");
  await h.rest();
  assert.deepEqual(h.tabs, ["new1"]);
  assert.deepEqual(h.ends(), ["tab.close a", "tab.new s1", "tab.close b"]);
});

test("TC13: when the shown tab closes with others, the tab that stays is shown first, and only after the answer; one alone leaves that to Herdr", async () => {
  const h = herdr([[agent("a", "busy"), shell("keep"), shell("c")]]);
  h.menu("keep").choose("Close others");
  await h.asks(1);
  assert.deepEqual(h.runs, []);
  h.dialogs[0].press("yes"); await h.rest();
  assert.deepEqual(h.ends(), ["tab.select keep", "tab.close a", "tab.close c"]);
  // Without an anchor the nearest one that stays; not when another tab, or another space, is shown.
  for (const [show, first] of [["b", "tab.select c"], ["d", "tab.close b"]]) {
    const n = herdr([["a", "b", "c", "d"].map(shell)]);
    n.show(show);
    W.shared[SAFE] = { items: ["a", "b"].map((id) => ({ kind: "pane", paneId: `${id}-0` })), at: 1 };
    await n.rest();
    assert.equal(n.ends()[0], first === "tab.close b" ? "pane.close a-0" : first, show);
    assert.deepEqual(n.tabs, ["c", "d"]);
  }
  const one = herdr([["a", "b", "c"].map(shell)]);
  await one.key("close-tab"); await one.rest();
  assert.deepEqual(one.ends(), ["tab.close a"]);
});

test("TC14: a second question waits until the first is answered, and the first answer still goes through", async () => {
  for (const button of ["yes", "no"]) {
    const h = herdr([[agent("a", "busy"), agent("b", "busy"), shell("c")]]);
    await h.key("close-tab");
    await h.asks(1);
    W.shared[SAFE] = { kind: "tab", tabId: "b", at: 1 };
    for (let i = 0; i < 40; i++) { h.view.drainSharedSafeClose(h.cx); await new Promise((r) => setTimeout(r, 1)); }
    assert.equal(W.overlays.length, 1, "no dialog over a dialog");
    assert.match(h.dialogs[0].ask.title, /关闭标签页「a」/);
    h.dialogs[0].press(button);
    await h.asks(2);
    assert.match(h.dialogs[1].ask.title, /「b」/);
    h.dialogs[1].press("yes"); await h.rest();
    assert.deepEqual(h.tabs, button === "yes" ? ["c"] : ["a", "c"]);
  }
});

test("TC15: unsaved files are asked about, and the question says which come back; a pane beside the editor is none of its business", async () => {
  for (const [entry, yes, no] of [[{ count: 2, lost: 0 }, /2 个文件有没保存的改动，草稿会保留.*重新打开 Files 时恢复/, /丢失|Agent/], [{ count: 1, lost: 1 }, /1 个文件有没保存的改动，草稿无法恢复，关闭后会丢失/, /会保留|Agent/]]) {
    const h = herdr([[shell("a"), { id: "files", name: "Files", panes: ["file-editor"] }]]);
    W.shared[UNSAVED] = { files: entry };
    h.menu("files").choose("Close"); // it is behind, so Herdr does not list its pane
    await h.asks(1);
    const { title, detail, button } = h.dialogs[0].ask;
    assert.equal(title, "关闭标签页「Files」？");
    assert.match(detail, yes);
    assert.doesNotMatch(detail, no);
    assert.equal(button, "关闭");
    h.dialogs[0].press("yes"); await h.rest();
    assert.deepEqual(h.tabs, ["a"]);
  }
  for (const [panes, asks] of [[["file-editor", "zsh"], 0], [["zsh", "file-editor"], 1]]) {
    const h = herdr([[{ id: "files", panes }, shell("a")]]);
    W.shared[UNSAVED] = { files: { count: 1, lost: 0 } };
    await h.key("close-pane");
    if (asks) await h.asks(1); else await h.rest();
    assert.deepEqual([h.dialogs.length, h.ends().length], [asks, 1 - asks], panes.join());
  }
});

test("TC16: a close that Herdr did not carry out can be asked for again", async () => {
  const h = herdr([[agent("a"), agent("b")]]);
  h.stuck = true;
  await h.key("close-tab"); await h.rest();
  h.stuck = false;
  await h.key("close-tab"); await h.rest();
  assert.deepEqual(h.ends(), ["tab.close a", "tab.close a"]);
  assert.deepEqual(h.tabs, ["b"]);
});

test("TC17: Cmd+W in a web page closes the pane of that page, also in a split and wherever Herdr's keyboard is", async () => {
  const h = herdr([[{ id: "a", panes: ["web-viewer", "web-viewer"] }, shell("b")]]);
  await h.until("it listens", () => W.waiting.length > 0);
  const title = W.waiting.splice(0), views = ["a-0", "a-1"].map((pane) => { W.D.props = { pane }; const v = new WebViewer(); v.init({}, makeCx()); return v; });
  const send = async () => { await new Promise((r) => setTimeout(r, 2)); for (const go of W.waiting.splice(0)) go("close"); await new Promise((r) => setTimeout(r, 2)); };
  await send();
  assert.equal(shared(SAFE), null, "no page is on the screen");
  W.shared["web.panelLive"] = { host: "file-editor", tabId: "fe-wv-s1-1", at: Date.now() };
  await send();
  assert.equal(shared(SAFE), null, "a page of Files is not theirs");
  W.shared["web.panelLive"] = { host: "web-viewer", tabId: views[0].tabId, at: Date.now() };
  enterOverlay("o9", shared, setShared); await send();
  assert.equal(shared(SAFE), null, "a dialog is open");
  leaveOverlay("o9", shared, setShared); await send();
  assert.deepEqual([shared(SAFE)?.kind, shared(SAFE)?.paneId], ["pane", "a-0"]); // Herdr's keyboard is in a-1
  W.waiting.push(...title);
  await h.rest();
  assert.deepEqual(h.ends(), ["pane.close a-0"]);
  for (const v of views) v.disposed = true;
});
