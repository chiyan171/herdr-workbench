// The settings of the tools and the usage panel, run whole on elements that only keep their texts and what a click on them does.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mulberry32 } from "./fuzz-rng.mjs";
import { presetIds, defaultEnabledIds } from "../overlay/mods/powertools-settings/apps.js";
import { presets } from "../overlay/mods/powertools-settings/app-config.js";
import { OPEN_OVERLAYS_KEY } from "../overlay/mods/web-viewer/overlay-guard.js";
import { activeOverlayIds } from "../overlay/mods/web-viewer/web-panel-guard.js";
import { prepare, rangeView, RANGES } from "../overlay/mods/agent-usage/reduce.js";

const S = globalThis.__su = {};
const kit = `
  const S = globalThis.__su;
  const el = () => new Proxy({ kids: [], on: {}, name: "" }, { get: (o, k, me) => k in o ? o[k] : typeof k === "symbol" || k === "then" ? undefined : (...a) => {
    if (k === "when") return a[0] ? a[1](me) : me;
    if (k === "id") o.name = a[0]; else if (k === "child") o.kids.push(a[0]); else if (k === "children") o.kids.push(...a[0]); else if (k.startsWith("on_")) o.on[k] = a.at(-1);
    return me;
  } });
  class Field { constructor(o) { this.text = o?.value ?? ""; this.heard = {}; } value() { return this.text; } set_value(v) { this.text = String(v); this.heard.change?.({}, S.cx); } on(e, fn) { this.heard[e] = fn; } focus() {} release() {} }
  class Scroll { at = 0; scroll_to_item(n) { this.at = n; } offset() { return { x: 0, y: 0 }; } release() {} }
  export class View {}
  export const div = el, svg = el, image = el, v_flex = el, h_flex = el, Input = { new: (f) => { const e = el(); e.kids.push(f.value()); return e; } }, Textarea = Input, PathBuilder = { new: el }, Background = { new: el }, Scrollbar = { vertical: el };
  export const InputState = { new: (o) => new Field(o) }, TextareaState = InputState, ScrollHandle = { new: () => new Scroll() };`;
const herdr = `
  const S = globalThis.__su, list = () => [];
  export const appHome = () => "/app", home = () => "/home/me", checking = () => false, settings = () => ({}), keys = list, props = () => S.props, theme = () => new Proxy({}, { get: () => "#112233" });
  export const window = () => ({ platform: S.platform, active: true, visible: true }), machines = list, spaces = list, panes = list, agents = list, layout = () => S.layout ?? null, run = () => {}, notify = () => {}, pickFolder = async () => null, openOverlay = () => {};
  export const shared = (k) => S.shared[k] ?? null, setShared = (k, v) => { S.sharedFails?.(k); if (v == null) delete S.shared[k]; else S.shared[k] = v; }, closeOverlay = (id) => { S.closed.push(id); };
  export const nextCommand = () => new Promise((r) => { S.command = r; }), exec = (...a) => S.exec(...a);
  export const readTextFile = async (p) => S.files[p] ?? null, writeTextFile = async (p, text) => { if (S.full) throw new Error("disk full"); S.files[p] = text; };`;
const code = (js) => ({ url: `data:text/javascript,${encodeURIComponent(js)}`, shortCircuit: true });
const hooks = registerHooks({ resolve: (spec, ctx, next) => spec.startsWith("gpui-") ? code(kit) : spec === "herdr" ? code(herdr) : next(spec, ctx) }), realFetch = globalThis.fetch;
after(() => { hooks.deregister(); globalThis.fetch = realFetch; });

const chance = (seed) => { const rnd = mulberry32(seed), int = (n) => Math.floor(rnd() * n), pick = (list) => list[int(list.length)]; return { rnd, int, pick, some: (list, p = 0.5) => list.filter(() => rnd() < p) }; };
const mix = (list, rnd) => list.map((x) => [rnd(), x]).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
const fresh = (more = {}) => Object.assign(S, { props: {}, platform: "macos", shared: {}, files: {}, closed: [], draws: 0, full: false, sharedFails: null, layout: null, exec: async () => ({ code: 1, stdout: "", stderr: "" }) }, more);
/** Opens a mod. `busy` is the work it has begun; `sleep` passes at once. */
async function open(mod, props = {}) {
  const { default: Mod } = await import(`../overlay/mods/${mod}/main.js`), view = new Mod(), busy = new Set(), timers = [];
  S.props = props;
  const cx = S.cx = { notify() { S.draws++; }, stop_propagation() {}, bind_keys() {}, sleep: async () => {}, focus_handle: () => ({ focus() {} }), timer: { after() {}, every: (_ms, fn) => { timers.push(fn); return { cancel() {} }; } }, spawn(fn) { const p = fn(cx).finally(() => busy.delete(p)); busy.add(p); } };
  view.init(props, cx);
  const draw = () => {
    const texts = [], ids = new Map(), root = view.render(cx);
    (function walk(n) { if (typeof n === "string") texts.push(n); if (!n?.kids) return; if (n.name) ids.set(n.name, n); n.kids.forEach(walk); })(root);
    return { root, texts, ids };
  };
  const calm = async (left = 0) => { for (let i = 0; i < 200 && busy.size > left; i++) await new Promise((r) => { setImmediate(r); }); return busy.size; };
  return { view, cx, draw, calm, timers, click: (id) => { const n = draw().ids.get(id); n?.on.on_click?.({}, cx); return Boolean(n?.on.on_click); } };
}

const own = (id) => ({ id, label: `App ${id}`, targets: ["file"], launch: { macos: { command: id, args: ["{path}"] } } });
const appsFile = "/app/external-apps.json";
/** A list of apps as a person has it: some presets on, some off, some not named, and own ones. */
function anyApps({ rnd, some, int }) {
  const mine = Array.from({ length: int(3) }, (_, i) => own(`mine${i}`)), all = mix([...some(presetIds, 0.7), ...mine], rnd), on = some(all);
  return { apps: on, disabledApps: all.filter((x) => !on.includes(x)) };
}

test("SU1: whatever is done in the settings, Esc closes the topmost thing only, what is shown is what is saved, and typed text goes only when the person says so", async () => {
  const SEED = 0x5001, seen = {};
  globalThis.fetch = () => new Promise(() => {}); // the browser's program never answers
  for (let round = 0; round < 60; round++) {
    const c = chance(SEED + round), { rnd, pick, int } = c, log = [];
    fresh({ files: { [appsFile]: JSON.stringify(anyApps(c)), "/app/data/browser-annotator/daemon.json": JSON.stringify({ port: 1, token: "t" }) } });
    let p = await open("powertools-settings", { overlay: "o" }), typed = null;
    await p.calm();
    const has = (id) => p.draw().ids.has(id), what = () => `seed ${SEED + round}: ${log.join(", ")}`;
    // The field a text was typed into, or the note of it that waits for the next form.
    const kept = () => p.view.form?.program.value() === typed || JSON.stringify(S.shared["powertools-settings.drafts"] ?? "").includes(typed) || (S.files[appsFile] ?? "").includes(typed);
    for (let step = 0; step < 14; step++) {
      S.full = rnd() < 0.25;
      const act = pick(["escape", "escape", "section", "toggle", "move", "new", "new", "type", "type", "save", "cancel", "reset", "reset", "restore", "reopen", "web"]), asks = has("leave-form"), reset = has("settings-reset-modal"), closed = S.closed.length;
      let said = false; // the person let go of the text, or it is saved
      log.push(S.full ? `${act} (disk full)` : act);
      if (asks && act !== "escape") {
        const answer = pick(["drop", "save", "stay"]);
        log.push(answer); if (answer === "drop") typed = null;
        p.click(`leave-${answer}`); await p.calm();
      } else if (act === "escape") {
        p.draw().root.on.on_key_down({ key: "escape" }, p.cx);
        if (asks) assert.deepEqual([has("leave-form"), S.closed.length], [false, closed], `${what()}: only the question goes`);
        else if (reset) assert.deepEqual([has("settings-reset-modal"), S.closed.length], [false, closed], `${what()}: only that question goes`);
        else if (typed === null) assert.equal(S.closed.length, closed + 1, `${what()}: the settings close`);
        else assert.deepEqual([has("leave-form"), S.closed.length], [true, closed], `${what()}: it asks first`);
      } else if (act === "section") {
        p.view.bodyScroll.at = 7;
        p.click(`section-${pick(["apps", "web", "quick", "usage"])}`);
        assert.equal(p.view.bodyScroll.at, 0, `${what()}: another page begins at its top`);
      } else if (act === "toggle" || act === "move") {
        const ids = [...p.draw().ids].filter(([id, n]) => n.on.on_click && (act === "toggle" ? /-toggle$/ : /-(up|down)$/).test(id)).map(([id]) => id);
        if (ids.length && typed === null) p.click(pick(ids));
      } else if (act === "new") { p.click("section-apps"); p.click("add-launcher"); }
      else if (act === "type" && p.view.form) { typed = `/opt/tool${int(1e6)}`; p.view.form.program.set_value(typed); if (rnd() < 0.6) { const id = `t${int(1e6)}`; p.view.form.id.set_value(id); p.view.form.label.set_value(id); } }
      else if (act === "save") p.click("save-launcher");
      else if (act === "cancel") p.click("cancel-launcher");
      else if (act === "reset" || act === "restore") { if (typed === null) { p.click("section-apps"); p.click("restore-defaults"); if (act === "restore") p.click("reset-confirm"); } }
      else if (act === "web") { p.click("section-web"); p.click(pick(["web-eng-tb", "web-z-110", "web-pol-split"])); }
      else if (act === "reopen") { p.view.close(); p = await open("powertools-settings", { overlay: "o" }); }
      seen[act] = (seen[act] ?? 0) + 1;
      assert.equal(await p.calm(), 0, `${what()}: work that never ends`);
      if (typed !== null) { assert.ok(kept(), `${what()}: "${typed}" is lost`); if (!p.view.form && (S.files[appsFile] ?? "").includes(typed)) typed = null; }
      if (!p.view.form && !p.view.picker && p.view.doc) {
        const doc = JSON.parse(S.files[appsFile]), id = (x) => x.id ?? x;
        assert.deepEqual([p.view.doc.apps.map(id), (p.view.doc.disabledApps ?? []).map(id)], [doc.apps.map(id), (doc.disabledApps ?? []).map(id)], `${what()}: the list and the file`);
      }
    }
    p.view.close();
  }
  for (const [k, n] of Object.entries(seen)) assert.ok(n > 5, `${k}: ${n}`);
});

test("SU2: on every system the apps that are offered can be started there, and the question before a reset names what it brings back", async () => {
  const SEED = 0x5002;
  for (let i = 0; i < 90; i++) {
    const c = chance(SEED + i), platform = ["macos", "windows", "linux"][i % 3], doc = anyApps(c), what = `seed ${SEED + i}, ${platform}: ${JSON.stringify(doc)}`;
    fresh({ platform, files: { [appsFile]: JSON.stringify(doc) } });
    const p = await open("powertools-settings", { overlay: "o" });
    await p.calm();
    const { ids, texts } = p.draw(), named = new Set([...doc.apps, ...doc.disabledApps].map((x) => x.id ?? x));
    for (const id of presetIds) {
      const on = doc.apps.includes(id);
      assert.equal(ids.has(`${id}-toggle`), on || Boolean(presets[id].launch[platform]), `${what}: ${id}`);
    }
    for (const x of named) if (/^mine/.test(x)) assert.ok(texts.includes(`App ${x}`), `${what}: ${x} is the person's own and stays`);
    p.click("restore-defaults");
    const before = p.draw().texts.filter((x) => !texts.includes(x)).join(" ");
    p.click("reset-confirm"); await p.calm();
    const now = JSON.parse(S.files[appsFile]).apps;
    assert.deepEqual(now, defaultEnabledIds, what);
    for (const id of presetIds) assert.equal(before.includes(presets[id].label), now.includes(id), `${what}: "${before}" names ${id}`);
    p.view.close();
  }
});

test("SU3: whatever is in external-apps.json, the settings open: with the apps that are in it, or with what is wrong and where", async () => {
  const SEED = 0x5003, seen = { good: 0, bad: 0 };
  for (let i = 0; i < 300; i++) {
    const c = chance(SEED + i), { rnd, int, pick } = c, doc = anyApps(c), old = Array.from({ length: int(4) }, () => pick(["codebuddy-cn", "ego-lite", "sublime", "zed"]));
    // Names of presets that an older version had, anywhere, also as all there is.
    const lists = { apps: mix([...(rnd() < 0.3 ? [] : doc.apps), ...old], rnd), disabledApps: mix([...doc.disabledApps, ...c.some(old)], rnd) };
    let text = JSON.stringify(lists), bad = false;
    if (rnd() < 0.4) { bad = true; text = pick([text.slice(0, 1 + int(text.length - 1)), "", "{,}", `${text}x`, "[]", "null", "7", JSON.stringify({ apps: "vscode" }), JSON.stringify({ apps: [{ id: "x" }] })]); }
    const what = `seed ${SEED + i}: ${text}`;
    fresh({ files: { [appsFile]: text } });
    const p = await open("powertools-settings", { overlay: "o" });
    await p.calm();
    const { texts } = p.draw();
    seen[bad ? "bad" : "good"]++;
    if (bad) {
      assert.ok(p.view.error && !/undefined|null|not iterable|is not a function/.test(p.view.error.replace(/Unexpected.*|JSON.*input.*/, "")), `${what}: "${p.view.error}"`);
      let json = true; try { JSON.parse(text); } catch { json = false; }
      if (!json) assert.match(p.view.error, /external-apps\.json/, `${what}: it names the file`);
      assert.ok(texts.includes(p.view.error), what);
    } else {
      assert.equal(p.view.error, "", what);
      const mine = lists.apps.map((x) => x.id ?? x).filter((x) => /^mine/.test(x) || presetIds.includes(x));
      assert.deepEqual(p.view.doc.apps.map((x) => x.id ?? x), mine.length || !lists.apps.length ? mine : defaultEnabledIds, `${what}: the apps`);
      const { ids } = p.draw(), t = [...ids.keys()].find((x) => x.endsWith("-toggle"));
      if (t) { p.click(t); await p.calm(); assert.equal(p.view.error, "", `${what}: and it can be changed`); }
    }
    p.view.close();
  }
  assert.ok(seen.good > 50 && seen.bad > 50);
});

test("SU4: while the settings or the usage panel is open, in whatever order they come and go, no web page lies over it, and afterwards nothing hides one", async () => {
  const SEED = 0x5004, { rnd, pick } = chance(SEED);
  fresh();
  const there = new Map();
  for (let i = 0; i < 200; i++) {
    if (there.size && rnd() < 0.5) { const id = pick([...there.keys()]); there.get(id).view.close(); there.delete(id); }
    else { const id = `overlay-${i}`; there.set(id, await open(pick(["powertools-settings", "agent-usage"]), { overlay: id })); }
    assert.deepEqual(activeOverlayIds(S.shared[OPEN_OVERLAYS_KEY]).sort(), [...there.keys()].sort(), `seed ${SEED}, step ${i}`);
  }
  for (const { view } of there.values()) view.close();
  assert.deepEqual(activeOverlayIds(S.shared[OPEN_OVERLAYS_KEY]), []);
});

/** What the collector says of a computer with some projects. */
function anyUsage({ int, pick, rnd }, now) {
  const day = (back) => { const d = new Date(now - back * 86400000), two = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
  const row = () => ({ d: day(int(40)), h: int(24), agent: pick(["claude", "codex"]), project: `/w/p${int(4)}`, model: pick(["m1", "m2"]), n: 1 + int(5), in: int(1e5), out: int(1e4), cw: 0, cr: int(1e6), cost: int(9) });
  return { tz: "UTC", older: null, limits: { claude: { at: now, week: { pct: int(100), resets: now + 86400000 * (1 + int(5)), samples: [] } } }, rows: Array.from({ length: 30 + int(60) }, row), sessions: [], top: [], recent: rnd() < 0.5 ? [] : undefined };
}

test("SU5: the usage panel always has figures to show, whatever is chosen how fast, and comes to rest at those that were chosen", async () => {
  const SEED = 0x5005, now = Date.now();
  for (let round = 0; round < 25; round++) {
    const c = chance(SEED + round), { rnd, int, pick } = c, log = [], node = pick(["/home/me/.nvm/versions/node/v22.1.0/bin/node", "/home/me/.volta/bin/node", "/opt/homebrew/bin/node"]);
    let doc = anyUsage(c, now);
    // Herdr has the PATH of the desktop: `node` alone is not found, only where the shell script finds it.
    delete globalThis[Symbol.for("herdr.nodeBin.v1")];
    fresh({ exec: async (bin, args) => bin === "sh" ? { code: 0, stdout: node, stderr: "" } : bin === node && args[0].endsWith("collect.mjs") ? { code: 0, stdout: JSON.stringify(doc), stderr: "" } : { code: 127, stdout: "", stderr: `${bin}: not found` } });
    const p = await open("agent-usage", { overlay: "u" }), projects = ["/w/p0", "/w/p1", "/w/p2", "/w/p3"].map((x) => `\n${x}`);
    await p.calm(1);
    assert.ok(p.view.snap, `seed ${SEED + round}: it has read them: ${p.view.failed}`);
    for (let i = 0; i < 30; i++) {
      const act = pick(["range", "range", "project", "project", "wait", "again"]);
      if (act === "range") { p.view.range = pick(RANGES).id; log.push(p.view.range); }
      if (act === "project") { const k = pick([null, ...projects]); p.view.toggle(k, p.cx); log.push(`only ${p.view.filter}`); }
      if (act === "wait") { await p.calm(1); log.push("wait"); }
      if (act === "again") { doc = anyUsage(c, now); p.view.collect(p.cx); log.push("read again"); if (rnd() < 0.5) await p.calm(1); }
      const rv = p.view.ensure(p.cx), what = `seed ${SEED + round}: ${log.join(", ")}`;
      assert.ok(rv?.bars, `${what}: nothing to show`);
    }
    await p.calm(1); p.view.ensure(p.cx); await p.calm(1);
    const { range, filter, data, snap } = p.view;
    assert.deepEqual(p.view.ensure(p.cx), rangeView(data, range, filter, data.now, snap.claims), `seed ${SEED + round}: ${log.join(", ")}: at rest`);
    p.view.close();
  }
});

test("SU6: a command that goes wrong is one command: the usage panel hears the next ones", async () => {
  const SEED = 0x5006, { rnd, pick } = chance(SEED);
  fresh();
  const p = await open("agent-usage", { overlay: "u" }), log = [], logged = console.log;
  await p.calm(1);
  console.log = () => {};
  try {
    for (let i = 0; i < 60; i++) {
      const c = pick(["names", "names", "refresh", "claude", "codex", ...RANGES.map((r) => r.id)]);
      S.sharedFails = rnd() < 0.5 ? () => { throw new Error("no shared state now"); } : null;
      log.push(S.sharedFails ? `${c} (fails)` : c);
      S.command(c);
      await p.calm(1); await new Promise((r) => { setImmediate(r); });
      const what = `seed ${SEED}: ${log.slice(-6).join(", ")}`;
      if (RANGES.some((r) => r.id === c)) assert.equal(p.view.range, c, what);
      if (c === "claude" || c === "codex") assert.equal(p.view.focus, c, what);
    }
  } finally { console.log = logged; }
  S.sharedFails = null;
  p.view.close();
});

test("SU7: a look at the limits draws the sidebar once when they are different, and not when they are the same", async (t) => {
  const SEED = 0x5007, { rnd, int, pick } = chance(SEED), now = Date.now(), seen = { same: 0, other: 0 };
  t.mock.timers.enable({ apis: ["Date"], now });
  const week = () => ({ at: now, week: { pct: int(100), resets: now + 86400000 * (1 + int(5)), samples: [] } }), codex = () => ({ week: { pct: int(100), resets: now + 86400000 * 3, windowMs: 7 * 86400000, samples: [] }, short: null, at: now });
  let claude = week();
  fresh({ exec: async (_b, args) => args.includes?.("--limits") ? { code: 0, stdout: JSON.stringify({ limits: { claude } }), stderr: "" } : { code: 1, stdout: "", stderr: "" } });
  const p = await open("agent-usage", { role: "side" });
  await p.calm();
  for (let i = 0; i < 200; i++) {
    const kind = pick(["same", "claude", "dashboard", "both", "late"]), pressed = rnd() < 0.3, before = JSON.stringify(p.view.glance.shown), what = `seed ${SEED}, look ${i}: ${kind}${pressed ? ", pressed" : ""}`;
    const said = () => { S.shared["agent-usage.limits"] = { at: now + i + 1, claude: { at: now + i, ...claude.week, fiveHour: null }, codex: codex() }; };
    if (kind === "claude" || kind === "both") claude = week();
    if (kind === "dashboard" || kind === "both") said();
    S.draws = 0;
    if (pressed) assert.ok(p.click("usage-refresh")); else p.timers.forEach((fn) => fn(p.cx));
    if (kind === "late") said(); // while it looks
    await p.calm();
    const other = JSON.stringify(p.view.glance.shown) !== before;
    seen[other ? "other" : "same"]++;
    if (pressed) assert.equal(S.draws, 2, `${what}: drawn when it begins and when it ends`);
    else if (!other) assert.equal(S.draws, 0, `${what}: drawn for nothing`);
    else assert.ok(S.draws >= 1 && S.draws <= (kind === "both" ? 2 : 1), `${what}: drawn ${S.draws} times`);
  }
  assert.ok(seen.same > 20 && seen.other > 20, JSON.stringify(seen));
});
