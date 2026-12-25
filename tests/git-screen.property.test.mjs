// The Git panel and the diff on the screen, at any size, in any theme and with any number of files: what a draw costs, and what a click does.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { all, cx, dice, find, GitDiff, GitPanel, lines, panel, posix, read, repo, says, settle, sorted, spaces, tmp, W } from "./git-local-harness.mjs";

const tree = await import("../overlay/mods/git-panel/tree.js");
const diff = await import("../overlay/mods/git-diff/diff.js");
const { default: Menu } = await import("../overlay/mods/git-panel/menu.js");

// What a draw adds to lists. Herdr stops one after 50 ms: some 20000 rows there. Counted, not timed: a busy machine is slower.
function work(draw) {
  const { push } = Array.prototype;
  let n = 0;
  Array.prototype.push = function (...items) { n += items.length; return push.apply(this, items); };
  try { draw(); } finally { Array.prototype.push = push; }
  return n;
}
const names = (d, count) => [...new Set(Array.from({ length: count }, (_, i) => `${Array.from({ length: d.n(4) }, () => d.one(["src", "Lib", "lib", "工 作", "a", "B"])).join("/")}/${d.one(["x", "X", "é", "Read", "read"])}${d.n(count)}.${d.one(["js", "JS"])}`.replace(/^\//, "")))];
// A panel on a repository without changes, given `count` files as if Git had named them.
const give = (p, d, count) => {
  const files = names(d, count).map((path) => ({ path, mark: d.one(["M", "A", "D", "U", "!"]) })), cut = d.chance(0.3) ? 0 : d.n(files.length);
  p.status = { ...p.status, staged: files.slice(0, cut).map((f) => ({ ...f, mark: f.mark === "!" ? "M" : f.mark })), unstaged: files.slice(cut) }; p.statusRev++; p.relist();
  p.stagedSet = new Set(p.status.staged.map((f) => f.path)); p.unstagedSet = new Set(p.status.unstaged.map((f) => f.path));
};
const pressed = (n, ...a) => n.click(...(a.length ? a : [{}]), cx);

test("GS1: no draw builds the rows of a list, whatever changed it, and a list too long to build says so", posix, async () => {
  const r = repo(4), seed = 1, d = dice(seed);
  r.put("base.txt", "y"); r.git("stash", "-q");
  spaces([r.root]); W.rows = 40;
  const p = await panel(), said = [];
  p.size = { width: 1600, height: 900 };
  give(p, d, 3000); p.render(cx);
  // The files of a commit, a stash and a comparison are asked of Git when one is chosen.
  const many = (sha) => { p.details.set(sha, { files: names(d, 2500).map((path) => ({ path, mark: "M", add: 1, del: 0 })), body: "" }); };
  const commits = p.baseCommits.map((c) => c.sha), pair = `${commits[2]}..${commits[0]}`;
  for (const sha of [...commits, pair, p.stashes[0].sha]) many(sha);
  const DO = {
    status: () => give(p, d, 3000), filter: () => p.workFilterInput.type(d.one(["", "x", "src/", "é", "none"])), view: () => p.setFileView(d.one(["tree", "flat"])),
    pick: () => p.pick(d.one([{ kind: "work" }, { kind: "commit", sha: d.one(commits) }, { kind: "stash", sha: p.stashes[0].sha }, { kind: "commit", sha: commits[2], other: commits[0] }])),
    fold: () => { const list = find(p, d.one(["git-work-vlist", "git-changed-vlist"])); if (list?.keys?.length) list.pick(d.one(list.keys.slice(0, 60)), cx); },
    all: () => { const b = find(p, d.one(["git-w-view-collapse", "git-w-view-expand", "git-c-view-collapse", "git-c-view-expand"])); if (b) pressed(b); }, width: () => { p.size = { width: d.one([360, 900, 1600]), height: 900 }; },
    stats: () => { p.stats = { staged: {}, unstaged: Object.fromEntries(p.status.unstaged.map((f) => [f.path, { add: d.n(9), del: 1 }])) }; p.statsRev++; p.relist(); },
  };
  for (let step = 0; step < 60; step++) {
    const name = d.one(Object.keys(DO));
    said.push(name); DO[name]();
    // A pull request is asked for on another page: never here.
    const n = work(() => p.render(cx));
    assert.ok(n < 2000, `seed ${seed}: ${said.join(", ")}: the draw made ${n} rows`);
  }
  p.setFileView("flat"); p.workFilterInput.type(""); p.size = { width: 1600, height: 900 }; p.workFolded.clear(); p.detailClosed = false;
  for (const count of [29999, 30000, 30001, 30001 + d.n(30000)]) {
    const files = Array.from({ length: count }, (_, i) => ({ path: `f${i}`, mark: "M" })), sha = commits[1], over = count > 30000;
    p.status = { ...p.status, staged: [], unstaged: files }; p.statusRev++;
    p.details.set(sha, { files }); p.sel = { kind: "commit", sha }; p.treeFoldRev++;
    assert.ok(work(() => p.relist()) < 200000, `${count} files: more than an event has time for`);
    for (const id of ["git-work-vlist", "git-changed-vlist"]) assert.equal(find(p, id)?.keys.filter((k) => k.startsWith("f:")).length ?? 0, over ? 0 : count, `${count} files in ${id}`);
    assert.equal((says(p).match(/超过 30000 个文件/g) ?? []).length, over ? 2 : 0, `${count} files`);
    if (over) { p.workFilterInput.type("f1234"); assert.equal(find(p, "git-work-vlist").keys.filter((k) => k.startsWith("f:")).length, files.filter((f) => f.path.includes("f1234")).length, "the filter still finds them"); p.workFilterInput.type(""); }
  }
  await settle(); p.close();
});

test("GS2: a list of files is in order of name whatever the case, folders first, made in time that grows with its length, and holds nothing that holds it", () => {
  const lower = String.prototype.toLowerCase;
  for (let seed = 1; seed <= 40; seed++) {
    const d = dice(seed), files = names(d, 1 + d.n(900)).sort(() => d.next() - 0.5).map((path) => ({ path, mark: "M", add: 1, del: 2 }));
    let asked = 0, built, rows;
    String.prototype.toLowerCase = function () { asked++; return lower.call(this); };
    try { built = tree.buildChangeTree(files); rows = tree.flattenChangeTree(built, null, "w:"); } finally { String.prototype.toLowerCase = lower; }
    assert.ok(asked <= files.length * 5, `seed ${seed}: ${asked} names were put in lower case for ${files.length} files`); // at most four folders over each
    const key = (name) => `${name.toLowerCase()}\0${name}`, own = new Set();
    (function walk(nodes, where) {
      const kinds = nodes.map((n) => n.type);
      assert.ok(kinds.lastIndexOf("dir") < (kinds.indexOf("file") + 1 || Infinity), `seed ${seed}: a folder below a file in ${where}`);
      for (const type of ["dir", "file"]) { const list = nodes.filter((n) => n.type === type).map((n) => key(n.name)); assert.deepEqual(list, sorted(list), `seed ${seed}, in ${where}`); }
      for (const n of nodes) if (n.type === "dir") walk([...n.dirs, ...n.files], n.path);
    })(built, "the top");
    // A function made for a row holds the row, and that one the function: Herdr's engine frees such a circle only now and then.
    for (const row of rows) for (const [name, at] of Object.entries(Object.getOwnPropertyDescriptors(row))) for (const f of [at.get, at.value]) if (typeof f === "function") own.add(`${name} ${[...own].length}`) && (own[name] ??= f, assert.equal(own[name], f, `seed ${seed}: each row has its own ${name}`));
    // A copy of a row reads none of what is made when it is asked for.
    for (const row of rows) if (row.type === "dir") { assert.ok(!("paths" in { ...row }) && !("stagePaths" in { ...row }), `seed ${seed}`); assert.deepEqual(sorted(row.paths), sorted(files.filter((f) => f.path.startsWith(`${row.path}/`)).map((f) => f.path)), `seed ${seed}: ${row.path}`); }
  }
});

test("GS3: a click on a file shows its uncommitted changes, one on its + or − stages it, and a right click on a folder stages the folder, whatever is chosen beside it", posix, async () => {
  const r = repo(3), seed = 3, d = dice(seed);
  spaces([r.root]);
  const p = await panel(), said = [], asked = [], commits = p.baseCommits.map((c) => c.sha);
  p.ask = (q, c) => { assert.ok(c?.spawn, "asked with something else than the context, so nothing is done"); asked.push(q); };
  give(p, d, 60);
  p.pane = (_mod, o) => { asked.push(o); };
  for (let step = 0; step < 120; step++) {
    const zoom = d.one([0.8, 1, 1.25, 2]), width = 300 + d.n(300), sel = d.one([{ kind: "work" }, { kind: "work" }, { kind: "commit", sha: d.one(commits) }, null]);
    W.settings = { zoom }; p.size = { width: 1600 * zoom, height: 900 * zoom }; if (sel) p.pick(sel); else p.sel = null; p.detailClosed = false; p.setFileView(d.one(["tree", "tree", "flat"]));
    if (d.chance(0.1)) give(p, d, 60);
    const work = d.chance(0.5) || sel?.kind !== "work", list = find(p, work ? "git-work-vlist" : "git-changed-vlist");
    // The work that is chosen stays chosen: only when nothing is, the newest commit is shown.
    assert.deepEqual(p.sel, sel ?? { kind: "commit", sha: commits[0] }, `seed ${seed}, step ${step}`);
    const plan = p.getWorkFilePlan().rows, row = d.one(plan), over = all(p.render(cx)).find((n) => n.set?.on_mouse_down && all(n).includes(all(n).find((x) => x.id === list.id)) && !all(n).some((x) => x.id === "git-commit")), staged = row.group === "staged";
    const x = d.chance(0.5) ? width - d.n(28 * zoom) : d.n(width - 28 * zoom - 1), hit = width - x <= 28 * zoom, where = `seed ${seed}, step ${step}: ${JSON.stringify(sel)}, ${row.type} ${row.key} at ${x} of ${width}, zoom ${zoom}`;
    asked.length = 0;
    const down = all(p.render(cx)).filter((n) => n.set?.on_mouse_down?.[0] === "left" && all(n).some((m) => m.id === list.id));
    assert.ok(over || down.length, where);
    const stageable = row.type === "dir" ? sorted((staged ? p.status.staged : p.status.unstaged).filter((f) => f.path.startsWith(`${row.path}/`) && f.mark !== "!").map((f) => f.path)) : [row.file?.path];
    const request = { op: staged ? "unstage" : "stage", paths: stageable };
    if (d.chance(0.35)) {
      find(p, list.id).pickRight(row.key);
      if (row.type === "dir") assert.deepEqual(asked.map((q) => ({ op: q.op, paths: sorted(q.paths ?? []) })), stageable.length ? [request] : [], `${where}: right click`);
      continue;
    }
    down.at(-1).set.on_mouse_down[1]({ bounds: { width }, local_position: { x } }, cx);
    find(p, list.id).pick(row.key, cx);
    if (row.type === "section" || (row.type === "dir" && !hit)) assert.deepEqual(asked, [], where);
    else if (hit) assert.deepEqual(asked.map((q) => ({ op: q.op, paths: sorted(q.paths ?? []) })), stageable.length ? [request] : [], where);
    else assert.deepEqual(asked.map((o) => [o.source.kind, o.path, o.group]), [["work", row.file.path, row.group]], where);
    if (row.type !== "file") { p.workFolded.clear(); p.treeFolded.clear(); p.treeFoldRev++; p.relist(); }
    said.push(row.type);
  }
  await settle(); p.close();
});

test("GS4: at any size and zoom and in any theme each color is one, no two marks are the same element, and the way to the other place of the panel is there", posix, async () => {
  const r = repo(4), d = dice(4);
  r.git("branch", "same", "HEAD~1"); r.git("tag", "same", "HEAD~1"); r.git("update-ref", "refs/remotes/origin/same", "HEAD~1"); r.git("remote", "add", "origin", r.root);
  r.put("base.txt", "new\n");
  const hex = (n) => `#${Array.from({ length: n }, () => "0123456789abcdefABCDEF"[d.n(22)]).join("")}`;
  let p;
  for (let i = 0; i < 60; i++) {
    const standalone = i % 30 > 14, colors = new Map(), long = d.one([6, 8]), zoom = d.one([1, 1.5, 0.75]), width = d.one([240, 300, 340, 360, 700, 900, 1300, 2000]);
    if (i % 15 === 0) spaces([r.root, i < 30 ? null : "box"]);
    W.theme = new Proxy({}, { get: (_t, k) => { if (!colors.has(k)) colors.set(k, hex(d.chance(0.8) ? long : 14 - long)); return colors.get(k); } });
    W.settings = { zoom }; W.props = standalone ? { standalone, root: r.root, on: W.spaces[0].machine } : {};
    if (i % 15 === 0) { p?.close(); p = await panel(); await read(p); }
    p.size = { width: width * zoom, height: 800 };
    p.view = d.one(["graph", "refs"]); p.mainTab = "git"; if (d.chance(0.4)) p.pick({ kind: "work" });
    const drawn = all(p.render(cx)), ids = drawn.filter((n) => !n.keys).map((n) => n.id).filter(Boolean), where = `round ${i}: ${standalone ? "a tab" : "the sidebar"}, ${width} wide, zoom ${zoom}, ${p.view}`;
    for (const n of drawn) for (const [name, [value]] of Object.entries(n.set ?? {})) if (/^(bg|text_color|border_color)$/.test(name) && typeof value === "string") assert.match(value, /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i, `${where}: ${name} of ${n.id ?? "an element"}`);
    assert.deepEqual(ids.filter((id, k) => ids.indexOf(id) !== k), [], `${where}: two elements of one name`);
    assert.deepEqual([ids.includes("git-open-tab"), ids.some((id) => id.startsWith("gp-dock-sidebar"))], [!standalone, standalone], where);
  }
  await settle(); p.close();
});

test("GS5: the first draw is as wide as the panel was last, whatever it is told, and it is only drawn again when something is another", posix, async (t) => {
  const r = repo(3), d = dice(5), { notify } = cx;
  t.after(() => { cx.notify = notify; });
  let drawn = 0;
  cx.notify = () => { drawn++; };
  const ids = (p) => all(p.render(cx)).map((n) => n.id).filter(Boolean), last = new Map();
  for (let i = 0; i < 20; i++) {
    const standalone = d.chance(0.5), zoom = d.one([1, 2, 1.25, 0, -1, NaN, Infinity, "x", undefined]), z = Number.isFinite(Number(zoom)) && Number(zoom) > 0 ? Number(zoom) : 1;
    spaces([r.root]); W.settings = { zoom }; W.props = standalone ? { standalone, root: r.root, on: null } : {};
    const p = await panel(), where = `round ${i}: ${standalone ? "a tab" : "the sidebar"}, zoom ${zoom}`;
    const first = ids(p), size = (width, height) => { drawn = 0; all(p.render(cx)).find((n) => n.id === "git-panel").size({ width, height }, cx); return drawn; };
    assert.ok(p._renderedWide > 0 && Number.isFinite(p._renderedWide), `${where}: ${p._renderedWide} wide`);
    if (last.has(standalone)) {
      const wide = last.get(standalone);
      assert.equal(size(wide * z, 800 * z) > 0 && p._renderedTall === 800, false, `${where}: drawn twice for the size it had`);
      assert.deepEqual(ids(p), first, `${where}: another view on the second draw`);
    }
    let wide = 250 + d.n(1500), tall = 500 + d.n(500);
    size(wide * z, tall * z); p.render(cx);
    for (let k = 0; k < 6; k++) {
      const by = d.one([0, 0.3, -0.6, 0.9, 1, 5, -40]), down = d.one([0, 0, 0.4, 3]), again = size((wide + by) * z, (tall + down) * z), much = Math.abs(by) >= 1 || down >= 1;
      assert.equal(again > 0, much, `${where}: ${by} wider, ${down} taller than ${wide} x ${tall}`);
      if (much) p.render(cx); 
      wide = p._renderedWide; tall = p._renderedTall; size(wide * z, tall * z);
      if (z === (Number(zoom) || 1)) last.set(standalone, wide); // no width is kept of a zoom that is none
      for (const odd of [NaN, Infinity, -5, 0]) assert.equal(size(odd, tall * z), 0, `${where}: a width of ${odd}`), size(wide * z, tall * z);
    }
    // What is on already is not turned on again.
    p.size = { width: 1600, height: 900 };
    for (let k = 0; k < 8; k++) {
      const tabs = all(p.render(cx)).filter((n) => /^git-(view|mtab|sbtab|sbf)-/.test(n.id ?? "") && n.click && !/github|gitlab|forge|prs|gh$|gl$/.test(n.id)), tab = d.one(tabs), state = () => JSON.stringify([p.view, p.mainTab, p.sidebarTab, p.refScope]);
      if (!tab) break;
      const was = state(); drawn = 0; tab.click({}, cx);
      assert.ok(state() !== was || drawn === 0, `${where}: ${tab.id} was on, and it was drawn again`);
      drawn = 0; find(p, tab.id)?.click({}, cx);
      assert.equal(drawn, 0, `${where}: ${tab.id} twice`);
    }
    await settle(); p.close();
  }
});

test("GS6: the rows of the branches are kept for the last twelve ways they were looked at, and none after a branch moved", posix, async () => {
  const r = repo(3), d = dice(6);
  for (const name of ["a/x", "a/y", "b"]) r.git("branch", name);
  spaces([r.root]);
  const p = await panel(), had = new Map(); // the last used one last
  for (let i = 0; i < 400; i++) {
    if (d.chance(0.02)) { r.git("branch", `n${i}`); await read(p); had.clear(); }
    p.refQuery = d.one(["", "a", "b", "x", "main", "n", "zz"]); p.refScope = d.one(["all", "branches"]); p.refGrouped = d.chance(0.5);
    const key = `${p.refQuery} ${p.refScope} ${p.refGrouped}`, plan = p.getRefPlan(), was = had.get(key);
    assert.equal(plan === was, Boolean(was), `round ${i}: ${key}, one of the last ${had.size}`);
    had.delete(key); had.set(key, plan);
    if (had.size > 12) had.delete(had.keys().next().value);
  }
  await settle(); p.close();
});

test("GS7: every field with something in it can be emptied, also before it was heard of, and the keyboard stays in it", posix, async () => {
  const r = repo(3), d = dice(7);
  r.put("new.txt", "x"); spaces([r.root]);
  const p = await panel(), at = [["graphInput", "git-graph-q-clear", "graphQuery"], ["refInput", "git-ref-q-clear", "refQuery"], ["workFilterInput", "git-wf-clear", "workFileQuery"]];
  p.size = { width: 1600, height: 900 };
  for (let i = 0; i < 60; i++) {
    const [field, button, query] = d.one(at), input = p[field], text = d.one(["x", " ", "new", "工作", "no such"]), heard = d.chance(0.5), where = `round ${i}: "${text}" in ${field}${heard ? "" : ", not heard of yet"}`;
    if (field === "refInput") p.setSidebarTab("branches");
    let focused = false; input.focus = () => { focused = true; };
    if (heard) input.type(text); else input.text = text;
    const b = find(p, button);
    assert.ok(b?.click, `${where}: no way to empty it`);
    let stopped = false;
    b.click({}, { ...cx, stop_propagation() { stopped = true; }, notify() {} });
    assert.deepEqual([input.value(), p[query], focused, stopped], ["", "", true, true], where);
    assert.equal(find(p, button), undefined, where);
  }
  await settle(); p.close();
});

test("GS8: a file is only read as far as it is shown, and styled only where it is drawn", posix, async () => {
  const d = dice(8);
  // A text that counts how much of it is looked at.
  for (let i = 0; i < 12; i++) {
    const length = d.n(60e6); let looked = 0;
    const odd = { length, charCodeAt: () => { looked++; return 7; } };
    diff.hash(odd);
    assert.ok(looked <= diff.MAX_PARSE_BYTES, `${looked} of ${length} letters`);
  }
  const r = repo(1); spaces([r.root]);
  for (let i = 0; i < 4; i++) {
    const count = 200 + d.n(3000), rows = 10 + d.n(50);
    r.put("base.txt", Array.from({ length: count }, (_, k) => `const v${k} = ${d.n(1e6)};\n`).join(""));
    W.rows = rows;
    const v = new GitDiff(); v.init({}, cx);
    v.take({ root: r.root, on: null, source: { kind: "work" }, path: "base.txt", group: "unstaged" }, cx); await settle();
    assert.equal(v.doc.styles.size, 0, `${count} lines: styled before it is drawn`);
    v.render(cx);
    assert.ok(v.doc.styles.size > 0 && v.doc.styles.size <= rows * 2, `${count} lines, ${rows} drawn: ${v.doc.styles.size} styled`);
    v.close();
  }
});

test("GS9: a panel that lost its props over a restart is still the one in its tab", posix, async () => {
  const r = repo(2), d = dice(9);
  for (let i = 0; i < 8; i++) {
    const inTab = i % 2 > 0, other = d.chance(0.5);
    spaces([r.root]); W.props = {}; const [{ tabs }] = W.spaces;
    if (other) tabs.push({ id: "s0u", active: false });
    W.panes = [{ pane: "p9", tab: inTab ? "s0t" : "s0u", mod: "git-panel" }, { pane: "p8", tab: "s0t", terminal: "t8", cwd: r.root }].filter((x) => tabs.some((tab) => tab.id === x.tab));
    const p = await panel(), ids = all(p.render(cx)).map((n) => n.id);
    assert.equal(ids.some((id) => id?.startsWith("gp-dock-sidebar")), inTab, `round ${i}`);
    assert.equal(ids.includes("git-open-tab"), !inTab, `round ${i}`);
    await settle(); p.close();
  }
});

test("GS10: a right click on whatever is in the panel opens a menu that knows what it is on, and every item in it does something", posix, async () => {
  const idle = [], kinds = new Set();
  for (const seed of [10, 11]) {
    const r = repo(5), d = dice(seed), far = path.join(tmp, `far${seed}`), names = ["a/x", "b", "工/é", "main2", "a/y"];
    r.git("clone", "-q", "--bare", r.root, far); r.git("remote", "add", "origin", far); r.git("remote", "add", "up/stream", far);
    const sha = () => lines(r.git("rev-list", "main"))[d.n(5)];
    for (const name of names) { if (d.chance(0.5)) r.git("branch", name, sha()); for (const at of ["origin", "up/stream"]) if (d.chance(0.7)) r.git("update-ref", `refs/remotes/${at}/${name}`, sha()); }
    r.git("tag", "v1", sha()); r.put("base.txt", "z"); r.git("stash", "-q"); r.git("worktree", "add", "-q", "--detach", `${r.root}-w`);
    r.put("base.txt", "y"); r.put("new/工 1.txt", "x"); r.put("in/side.txt", "s"); r.git("add", "in");
    spaces([r.root]);
    const p = await panel(), heads = lines(r.git("for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads")), over = lines(r.git("for-each-ref", "--format=%(refname:lstrip=2)", "refs/remotes")), seen = [];
    p.size = { width: 1600, height: 900 };
    for (const tab of ["work", "branches", "tags-stashes", "graph"]) {
      p.setSidebarTab(tab); p.pick({ kind: "commit", sha: p.baseCommits[1].sha });
      for (const list of all(p.render(cx)).filter((n) => n.pickRight && n.keys)) for (const key of list.keys) {
        W.overlays = []; W.shared = {};
        list.pickRight(key);
        const m = W.overlays.at(-1)?.props.menu, where = `seed ${seed}, ${key} in ${tab}`;
        if (!m) continue;
        kinds.add(m.kind);
        if (m.kind === "remote") {
          seen.push(m.name);
          const short = m.name.replace(/^(origin|up\/stream)\//, "");
          assert.deepEqual([m.short, m.local], [short, heads.includes(short)], where);
        }
        W.props = { menu: m, overlay: "o" };
        const menu = new Menu(); menu.init(cx);
        for (const [i, item] of menu.render(cx).node.kids.map((k) => k.node.kids.at(-1).node).entries()) {
          if (!item?.click) continue;
          W.shared = {}; W.overlays = [];
          try { item.click({}, cx); } catch (e) { idle.push(`${where}, item ${i}: ${e.message}`); continue; }
          if (!Object.keys(W.shared).length && !W.overlays.length) idle.push(`${where}, item ${i}`);
        }
      }
    }
    assert.deepEqual(sorted(new Set(seen)), sorted(over), `seed ${seed}: branches of remotes`);
    W.props = {}; await settle(); p.close();
  }
  assert.deepEqual(idle, []);
  assert.deepEqual(sorted(kinds), ["branch", "commit", "file", "remote", "stash", "tag", "work", "worktree"]);
});
