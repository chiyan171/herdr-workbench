// The browser tab over random days. The tab is the real mod; Herdr, its host and the time are faked here.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { openOverlayAfterWebViewHide } from "../overlay/mods/tabs-names/overlay-gate.js";
import { enterOverlay, leaveOverlay } from "../overlay/mods/web-viewer/overlay-guard.js";
import { mulberry32 } from "./fuzz-rng.mjs";

const W = globalThis.__webTab = {};
/** An element: what is called on it goes to the view that draws, if a handler or a text matters here. */
W.el = new Proxy(function () {}, { get: (_t, k) => (typeof k === "symbol" || k === "then" ? undefined : (...a) => {
  if (k === "when" && a[0]) a[1](W.el);
  if (k === "id") W.last = a[0];
  if (k === "on_click") W.drawing.press[W.last] = a[0];
  if (/^on_(size_change|window_mouse_move)$/.test(k)) W.drawing.on[k] = a[0];
  if (k === "child" && typeof a[0] === "string") W.drawing.words.push(a[0]);
  return W.el;
}), apply: () => W.el });
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(`const W = globalThis.__webTab, el = W.el, no = () => null; ${code}`)}`, shortCircuit: true });
const FAKES = {
  "gpui-kit": "export class View {} export { el as div, el as svg, el as image };",
  "gpui-base": "export { el as v_flex, el as h_flex, el as Input }; export const InputState = { new: (o) => ({ text: o.value ?? '', heard: {}, on(e, f) { this.heard[e] = f; }, value() { return this.text; }, set_value(t) { this.text = t; }, release() {} }) };",
  herdr: `export const appHome = () => "/app", home = () => "/home/me", checking = () => false, settings = () => ({ zoom: W.zoom }), layout = () => W.layout(), props = () => W.props, theme = () => ({});
    export const spaces = () => W.spaces(), panes = () => W.panes(), focused = () => ({ cwd: "/work" }), window = () => ({ platform: "macos", visible: W.visible }), terminals = () => [], machines = terminals;
    export const shared = (k) => W.shared.get(k) ?? null, setShared = (k, v) => W.share(k, v), notify = (n) => { W.notes.push(n); }, nextCommand = () => new Promise(() => {}), run = no, hc = no, exec = (...a) => W.exec(...a);`,
  "fs/promises": "export const readFile = (f) => W.readFile(f), writeFile = (f, t) => W.writeFile(f, t), unlink = (f) => W.unlink(f), stat = no, readdir = no;",
};
registerHooks({ resolve: (spec, ctx, next) => (FAKES[spec] ? url(FAKES[spec]) : next(spec, ctx)) });
const realNow = Date.now, realFetch = globalThis.fetch;
after(() => { Date.now = realNow; globalThis.fetch = realFetch; delete globalThis.window; });

let run = 0;
/** A Herdr with its host, at one time. Nothing in it waits for the real clock. */
async function world(rnd) {
  const timers = [], tick = () => new Promise((r) => setImmediate(r));
  Object.assign(W, { now: 1.8e12, shared: new Map(), files: new Map(), notes: [], visible: true, zoom: 1, vp: { width: 1400, height: 900 }, appearance: "light", side: true, margin: false, errors: [], tabs: [], space: "s1", asked: [], starts: 0 });
  Date.now = () => W.now;
  const at = W.at = (ms, go) => { timers.push({ at: W.now + ms, go, n: timers.length ? timers.at(-1).n + 1 : 0 }); };
  const sleep = (ms) => new Promise((r) => { at(ms, r); });
  W.pass = async (ms) => {
    for (const end = W.now + ms; ;) {
      timers.sort((a, b) => a.at - b.at || a.n - b.n);
      if (!timers.length || timers[0].at > end) { W.now = end; return; }
      const t = timers.shift();
      W.now = t.at; t.go(); await tick();
    }
  };
  W.shared.read = (k) => W.shared.get(k) ?? null;
  W.share = (k, v) => { if (v == null) W.shared.delete(k); else W.shared.set(k, v); at(1, W.draw); }; // Herdr draws a view again when a value it read has changed

  // The host, as native/herdr-webview.swift answers. One request after the other.
  const host = W.host = { up: false, port: 4000, cost: 3, free: 0, boot: 150, slowAt: 0 };
  const state = (tab) => { const s = host.slots.get(tab); return { ok: true, exists: Boolean(s), tabId: tab, ...(s && { url: s.url, title: s.url, loading: false, error: s.bad ?? "", failed: Boolean(s.bad) }), activeTabId: host.active, desiredVisible: host.desired, panelVisible: host.panel }; };
  const answer = (ep, b) => {
    if (b.appearance) host.appearance = b.appearance;
    if (b.visible !== false && b.rect) host.rect = b.rect;
    const s = host.slots.get(b.tabId), show = (tab) => { host.active = tab; host.desired = host.panel = true; };
    if (ep === "/open") {
      const slot = s ?? { url: "", did: [] }, to = b.url || `file://${b.file}`;
      host.slots.set(b.tabId, slot);
      if (b.force || to !== slot.url) slot.url = to;
      if (b.visible !== false) show(b.tabId); else if (host.active === b.tabId) host.desired = host.panel = false;
      return state(b.tabId);
    }
    if (ep === "/sync") {
      if (b.activeTabId && !host.slots.has(b.activeTabId)) return state(b.activeTabId);
      if (b.activeTabId) host.active = b.activeTabId;
      if (b.visible || b.tabId === host.active) host.desired = host.panel = b.visible;
      return state(b.tabId || host.active);
    }
    if (ep === "/state") { if (b.tabId === host.active && host.desired) host.panel = true; return state(b.tabId); }
    if (ep === "/close") { host.slots.delete(b.tabId); if (host.active === b.tabId) host.desired = host.panel = false; return {}; }
    if (ep === "/backdrop") return b.action === "capture" ? { backdropRel: `cache/${W.now}.tiff` } : {};
    if (ep === "/health") return {};
    if (!s) return null;
    s.did.push(b.action ?? b.mode);
    if (b.mode || /find|focus/.test(b.action)) show(b.tabId);
    return state(b.tabId);
  };
  const handle = (ep, body, done) => {
    const { life } = host, job = {};
    W.asked.push([ep, W.now, done.http]);
    host.free = Math.max(host.free, W.now) + host.cost;
    at(host.free - W.now, () => { if (host.up && host.life === life && !job.gone) done.with(answer(ep, body)); });
    return job;
  };
  W.start = () => { Object.assign(host, { up: true, life: {}, port: host.port + 1, slots: new Map(), active: "", desired: false, panel: false, rect: null, free: 0 }); W.files.set("/app/data/web-viewer/daemon.json", JSON.stringify({ v: W.VERSION, port: host.port, token: "t" })); };
  W.exec = async (_c, args) => { if (args[2] === "wv-boot") { W.starts++; if (!host.up) at(host.boot, W.start); } return { code: 0, stdout: "", stderr: "" }; };
  globalThis.fetch = (to, init = {}) => new Promise((yes, no) => {
    const u = new URL(to), body = init.body ? JSON.parse(init.body) : { tabId: u.searchParams.get("tabId") };
    if (Number(u.port) !== host.port && host.hung) return; // it never answers
    if (!host.up || Number(u.port) !== host.port) return at(1, () => no(new Error("fetch failed")));
    handle(u.pathname, body, { http: true, with: (a) => yes({ ok: a !== null, status: a ? 200 : 404, json: async () => a ?? { error: "Tab not found" } }) });
  });
  const asks = new Map();
  W.writeFile = async (f, text) => {
    if (!f.startsWith(`/app/data/web-viewer/files-${host.port}/ask/`) || !host.up) throw new Error("ENOENT");
    const { ep, body } = JSON.parse(text), n = f.slice(f.lastIndexOf(".") + 1);
    asks.set(f, handle(ep, body, { http: false, with: (a) => W.files.set(`/app/data/web-viewer/files-${host.port}/answer/${body.tabId}${ep === "/backdrop" ? ".picture" : ""}`, JSON.stringify({ n, a })) }));
  };
  W.unlink = async (f) => { const job = asks.get(f); if (job) job.gone = true; W.files.delete(f); };
  W.readFile = async (f) => { if (!W.files.has(f)) throw new Error("ENOENT"); return W.files.get(f); };

  // Herdr's window. The page's place: right of the sidebar, under the tabs and the bar of the tab, over the status row.
  W.layout = () => ({ id: "root", children: [{ id: "sidebar", hidden: !W.side, size: { px: 260 } }, { id: "sheet-left-margin", hidden: !W.margin, size: { px: 8 } }, { id: "status-row", size: { px: 28 } }] });
  W.stage = () => { const z = W.zoom, x = ((W.side ? 260 : 0) + (W.margin ? 8 : 0) + 1) * z, y = 70 * z; return { x, y, width: W.vp.width - x, height: W.vp.height - y - 28 * z }; };
  W.spaces = () => ["s1", "s2"].map((id) => ({ id, active: W.space === id, tabs: [{ id: `${id}-shell`, active: W.front[id] === `${id}-shell` }, ...W.tabs.filter((t) => t.space === id).map((t) => ({ id: t.id, active: W.front[id] === t.id }))] }));
  W.panes = () => W.tabs.filter((t) => t.placed).map((t) => ({ pane: `pane-${t.id}`, tab: t.id, mod: "web-viewer", focused: W.space === t.space && W.front[t.space] === t.id }));
  W.front = { s1: "s1-shell", s2: "s2-shell" };
  W.shown = () => W.tabs.find((t) => t.space === W.space && W.front[t.space] === t.id) ?? null;
  globalThis.window = { viewport_size: () => W.vp, appearance: () => W.appearance, mouse_position: () => ({ x: 5, y: 5 }) };
  const cx = W.cx = { sleep, notify: () => at(1, W.draw), focus_handle: () => ({ focus() {} }), spawn: (fn) => { fn(cx)?.catch?.(() => {}); }, timer: { every: (ms, fn) => { let on = true; const again = () => at(ms, () => { if (on) { fn(cx); again(); } }); again(); return { cancel() { on = false; } }; } } };
  W.draw = () => {
    const t = W.shown();
    if (!t || !W.visible) return;
    Object.assign(t, { on: {}, press: {}, words: [] });
    W.drawing = t;
    t.view.render(cx);
    if (t.view.error && W.now - host.slowAt > 8000) W.errors.push(t.view.error);
    const { width, height } = W.stage();
    t.on.on_size_change({ width, height }, cx);
  };
  const { default: WebViewer } = await import(`../overlay/mods/web-viewer/main.js?world=${run += 1}`);
  W.VERSION = Number(/DAEMON_VERSION = (\d+)/.exec((await import("node:fs")).readFileSync(new URL("../overlay/mods/web-viewer/native/herdr-webview.swift", import.meta.url), "utf8"))[1]);
  W.open = (space, to) => {
    W.props = { url: to };
    const t = { id: `t${W.tabs.length + 1}`, space, view: new WebViewer(), want: to, pressed: 0 };
    W.tabs.push(t); W.front[space] = t.id; W.space = space;
    t.view.init(null, cx);
    at(2, () => { t.placed = true; }); // Herdr lists the pane a moment after it made the view
    return t;
  };
  W.start();
  return W;
}

test("whatever happens to Herdr, the page and the host: in the end the page on the screen is that of the tab the person looks at, where that tab is, and it is quiet", async () => {
  // Each of the last ones is a day that a rare fault needs.
  for (const seed of [...Array(45).keys(), 85, 124, 258, 263, 287, 1758, 1881]) {
    const rnd = mulberry32(seed), pick = (all) => all[Math.floor(rnd() * all.length)], did = [];
    const w = await world(rnd), { host } = w;
    let n = 0, menu = 0, slow = 0;
    const address = () => `http://127.0.0.1:${pick([3000, 5173])}/p${n += 1}`, web = () => w.tabs.filter((t) => !t.closed);
    const EVENTS = {
      "a new tab": () => { if (web().length < 3) w.open(pick(["s1", "s2"]), address()); },
      "another tab": () => { const s = w.space; w.front[s] = pick([`${s}-shell`, ...web().filter((t) => t.space === s).map((t) => t.id)]); },
      "another space": () => { w.space = pick(["s1", "s2"]); },
      "hide or show Herdr": () => { w.visible = !w.visible; },
      "a new window size": () => { w.vp = { width: 1000 + Math.floor(rnd() * 900), height: 600 + Math.floor(rnd() * 500) }; },
      "the sidebar": () => { w.side = !w.side; if (rnd() < 0.3) w.margin = !w.margin; },
      "the mouse over the page": () => { const t = w.shown(); if (t?.on && w.visible) t.on.on_window_mouse_move({ bounds: w.stage() }, w.cx); },
      "dark or light": () => { w.appearance = pick(["dark", "light"]); },
      "a menu": () => {
        if (menu) { menu = false; leaveOverlay("menu", w.shared.read, w.share); return; }
        const from = w.now, quick = host.up && host.cost === 3 && host.free <= w.now && w.visible && host.desired && host.active === w.shown()?.view.tabId && !w.shown().view.syncInFlight;
        menu = true;
        openOverlayAfterWebViewHide({ mod: "menu", kind: "dialog" }, { cx: w.cx, shared: w.shared.read, setShared: w.share, openOverlay: () => {
          if (menu) enterOverlay("menu", w.shared.read, w.share);
          assert.ok(w.now - from <= 65, `seed ${seed}: ${did.join(", ")}: it opens after ${w.now - from} ms`);
          assert.ok(!quick || !host.desired, `seed ${seed}: ${did.join(", ")}: it opens over a page that has left`);
        } });
      },
      "an address": () => { const t = w.shown(); if (t && w.visible) { t.led = false; t.view.urlInput.set_value(t.want = address()); t.view.navigateFromInput(w.cx); } },
      "a menu, and an address before the page has left": () => { if (!menu) EVENTS["a menu"](); w.at(pick([2, 20, 90]), EVENTS["an address"]); },
      "a link in the page": () => { const t = w.shown(), s = t && host.slots.get(t.view.tabId); if (host.up && host.panel && s && !t.view.syncInFlight && host.active === t.view.tabId && s.url === t.want) { t.led = true; s.url = t.want = address(); } },
      "a new host": () => { ends(); lost(); host.hung = rnd() < 0.5; w.start(); },
      "the host ends": () => { ends(); lost(); host.up = host.desired = host.panel = false; host.slots.clear(); host.boot = pick([150, 1200]); w.files.delete("/app/data/web-viewer/daemon.json"); },
      "a busy Mac": () => { host.cost = pick([80, 300, 900]); slow = 4; },
      "a button": () => { const t = w.shown(); if (t && w.visible && !menu) { t.pressed++; if (rnd() < 0.3) t.view.toggleAnnotate(w.cx); else t.view.sendAction(pick(["back", "zoom-in", "find"]), w.cx); } },
      "bigger or smaller letters": () => { w.zoom = pick([1, 1.25, 1.5]); },
      "the Mac slept": () => { host.panel = false; },
      "the host drops a page": () => { lost(); const id = pick([...host.slots.keys()]); host.slots.delete(id); if (host.active === id) host.desired = host.panel = false; },
      "a page of the editor came and went": () => { host.active = "wvp_editor"; host.desired = host.panel = false; },
      "a closed tab": () => { const t = w.shown(); if (t && rnd() < 0.3) { t.closed = true; t.view.close(w.cx); w.front[t.space] = `${t.space}-shell`; w.tabs = w.tabs.filter((x) => x !== t); } },
    };
    // Two hosts lost one after the other, and a tab may say so.
    let ended = 0;
    const ends = () => { if (w.now - ended < 8000) host.slowAt = w.now; ended = w.now; };
    // Where a link led is gone with the host when the tab had not heard of it yet.
    const lost = () => { for (const t of w.tabs) if (t.led && t.view.targetUrl) t.want = t.view.targetUrl; };
    w.open("s1", address());
    for (let step = 0; step < 14; step++) {
      const what = pick(Object.keys(EVENTS));
      did.push(what); EVENTS[what](); w.draw();
      if (slow && !(slow -= 1)) host.cost = 3;
      await w.pass(pick([5, 40, 100, 700, 2500]));
      if (host.cost > 3) host.slowAt = w.now;
    }
    // Then nothing more happens.
    host.cost = 3;
    await w.pass(15000);
    const at = `seed ${seed}: ${did.join(", ")}`, t = w.visible && !menu ? w.shown() : null, stands = () => {
      assert.deepEqual([host.desired, host.panel], [Boolean(t), Boolean(t)], `${at}: a page on the screen`);
      if (!t) return;
      const s = w.stage(), r = host.rect;
      assert.equal(host.active, t.view.tabId, `${at}: the page of this tab`);
      assert.equal(host.slots.get(t.view.tabId).url, t.want, `${at}: the address it was given`);
      assert.equal(host.appearance, w.appearance, `${at}: dark or light`);
      assert.ok([r.x - s.x, r.y - s.y, r.w - s.width, r.h - s.height].every((d) => Math.abs(d) <= 2), `${at}: its place ${JSON.stringify(r)}, the tab's ${JSON.stringify(s)}`);
      assert.equal(t.view.error, "", at);
      assert.equal(t.view.backdropRel, null, `${at}: no picture in the place of the page`);
      assert.ok(host.slots.get(t.view.tabId).did.length <= t.pressed, `${at}: pressed ${t.pressed} times, done ${host.slots.get(t.view.tabId).did.length} times`);
    };
    stands();
    assert.deepEqual(w.errors, [], `${at}: it says that something failed only when the Mac was busy`);
    assert.deepEqual([...host.slots.keys()].filter((id) => !w.tabs.some((x) => x.view.tabId === id)), [], `${at}: no page of a closed tab`);
    for (const x of w.tabs) if (!x.led) assert.equal(x.view.targetUrl, x.want, `${at}: the address of ${x.id}`);
    // One last change, while the host takes longer than the tab waits between two looks.
    host.cost = 100;
    w.vp = { width: 1234, height: 777 }; w.draw();
    await w.pass(3000);
    stands();
    const from = w.asked.length;
    await w.pass(5000);
    const quiet = w.asked.slice(from);
    assert.ok(quiet.length <= 5 && quiet.every(([ep, , http]) => ep === "/state" && !http), `${at}: it asks only how the page is, by file: ${JSON.stringify(quiet)}`);
    // A button works, also when the host dropped the page a moment ago.
    if (t) {
      const drop = rnd() < 0.5, had = drop ? 0 : host.slots.get(t.view.tabId).did.length;
      if (drop) host.slots.delete(t.view.tabId);
      t.view.sendAction("reload", w.cx);
      await w.pass(3000);
      assert.equal(host.slots.get(t.view.tabId)?.did.length, had + 1, `${at}: a button acts once${drop ? ", the page was dropped" : ""}`);
    }
    for (const x of w.tabs) x.view.disposed = true;
  }
});

test("a host that does not come up is started a few times for all tabs together, and again when the person asks", async () => {
  for (let seed = 1; seed <= 6; seed++) {
    const rnd = mulberry32(seed), w = await world(), at = `seed ${seed}`;
    w.host.up = false; w.host.boot = Infinity; w.files.clear();
    for (let n = 1 + Math.floor(rnd() * 3); n > 0; n--) { w.open(rnd() < 0.5 ? "s1" : "s2", `http://localhost/${n}`); await w.pass(rnd() * 4000); }
    await w.pass(120000);
    const { starts } = w;
    await w.pass(600000);
    w.draw();
    const t = w.shown();
    assert.ok(starts >= 2 && starts <= 5 && w.starts === starts, `${at}: started ${starts} times in two minutes, ${w.starts} in twelve`);
    assert.ok(t.view.error && t.words.some((x) => x.includes(t.view.error)), `${at}: the tab says so: ${JSON.stringify(t.words)}`);
    w.host.boot = 150;
    t.press["wv-err-retry"](null, w.cx);
    await w.pass(5000);
    assert.deepEqual([w.host.panel, w.host.active, t.view.error], [true, t.view.tabId, ""], `${at}: 重试 brings the page`);
    for (const x of w.tabs) x.view.disposed = true;
  }
});

test("a page that failed shows its reason with both buttons and is not asked for again and again; once it comes, nothing of that is left", async () => {
  const w = await world(mulberry32(1)), { host } = w, t = w.open("s1", "https://lan.test:4290/"), why = "这台 Mac 不信任网站的证书";
  await w.pass(3000);
  // As the host does it: the page is away while it has none, whatever the tab asks for.
  const slot = host.slots.get(t.view.tabId);
  let panel = host.panel;
  Object.defineProperty(host, "panel", { configurable: true, get: () => panel && !host.slots.get(host.active)?.bad, set: (v) => { panel = v; } });
  slot.bad = why;
  await w.pass(3000);
  w.draw();
  assert.ok(t.words.some((x) => x.includes(why)), JSON.stringify(t.words));
  assert.ok(t.press["wv-err-retry"] && t.press["wv-err-ext"]);
  assert.equal(w.shared.read("web.panelLive")?.tabId ?? null, null, "no page is there for a menu to wait for");
  const from = w.asked.length;
  await w.pass(10000);
  assert.ok(w.asked.slice(from).every(([ep]) => ep === "/state"), `it is left alone: ${JSON.stringify(w.asked.slice(from))}`);

  // Another tab over it, and back: the reason is there at once and belongs to this one only.
  const other = w.open("s1", "http://other.test/");
  await w.pass(3000);
  assert.deepEqual([other.view.error, t.view.error, host.panel], ["", why, true]);
  w.front.s1 = t.id; w.draw();
  await w.pass(3000);
  assert.deepEqual([t.view.error, host.panel, host.active], [why, false, t.view.tabId]);

  w.draw();
  t.press["wv-err-retry"](null, w.cx);
  delete slot.bad;
  await w.pass(3000);
  w.draw();
  assert.deepEqual([t.view.error, host.panel, t.words.some((x) => x.includes(why))], ["", true, false]);
  for (const x of w.tabs) x.view.disposed = true;
});
