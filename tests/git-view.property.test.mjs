// What a view of Git does while the person moves between spaces, machines, panes and menus: it shows the space that is
// looked at, acts there, and is quiet when there is nothing new.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cx, dice, GitDiff, GitPanel, go, panel, posix, read, repo, settle, shown, spaces, tmp, truth, W } from "./git-local-harness.mjs";

const { stripLocalProxyEnv } = await import("../overlay/mods/git-panel/remote-batch.js");
const { default: BranchPicker } = await import("../overlay/mods/git-panel/review-base.js");
const { default: FilePicker } = await import("../overlay/mods/git-diff/file-picker.js");

test("GV1: the panel shows the space that is looked at and no other, however late an answer comes, and starts to read that one at once", posix, async (t) => {
  const seed = 8, d = dice(seed), repos = [repo(2), repo(2)], real = W.exec, held = [];
  t.after(() => { W.exec = real; });
  spaces(...[null, "box"].flatMap((on) => repos.map((r) => [r.root, on])));
  const p = await panel();
  await read(p);
  // Each program answers when the test lets it.
  W.exec = (cmd, args, o = {}) => new Promise((ok) => { held.push({ on: o.on ?? null, words: `${o.cwd} ${args.join(" ")}`, go: async () => ok(await real(cmd, args, o)) }); });
  const beat = (ms = 2) => new Promise((ok) => setTimeout(ok, ms));
  let at = 0;
  const right = (where) => {
    const on = at > 1 ? "box" : null, { root } = repos[at % 2];
    if (p.root === null) return assert.deepEqual(p.commits, [], where);
    assert.deepEqual([p.root, p.on], [root, on], where);
    assert.deepEqual(p.heads.map((h) => h.sha), p.commits.slice(0, 1).map((c) => c.sha), where);
  };
  for (let step = 0; step < 60; step++) {
    const where = `seed ${seed}, step ${step}, in space ${at}`;
    if (d.chance(0.25)) {
      at = (at + 1 + d.n(3)) % 4; go(at);
      const before = held.length, on = at > 1 ? "box" : null;
      p.cost = 1e9; // the repository that was shown takes long to read
      p.tick(cx);
      for (let i = 0; i < 100 && held.length === before; i++) await beat();
      assert.ok(held.slice(before).some((h) => h.on === on && h.words.includes(repos[at % 2].root)), `${where}: space ${at} is not read`);
    } else if (held.length) { await held.splice(d.n(held.length), 1)[0].go(); await beat(); }
    right(where);
  }
  for (let calm = 0; calm < 5; calm++) { await beat(5); while (held.length) { calm = 0; await held.shift().go(); } }
  right(`seed ${seed}, at the end`);
  W.exec = real;
  await read(p);
  assert.deepEqual(shown(p), await truth(repos[at % 2]));
  p.close();
});

test("GV2: wherever the keyboard is, a view of Git is in the folder of a terminal of the space that is shown, the one last used, and on its machine", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const d = dice(seed), machines = [null, "box", "far"], tag = (on) => `/${on ?? "here"}`;
    W.reset();
    W.shared["herdr.remoteHomes"] = { box: "/box/home", far: "/far/home" };
    const panes = [], all = Array.from({ length: 3 }, (_, i) => {
      const machine = d.one(machines), tabs = Array.from({ length: 1 + d.n(3) }, (_, k) => ({ id: `${seed}s${i}t${k}` }));
      for (const tab of tabs) for (let n = 0; n < 1 + d.n(2); n++) {
        const pane = `${tab.id}p${n}`;
        panes.push(d.chance(0.5) ? { pane, tab: tab.id, mod: "git-panel", cwd: null } : { pane, tab: tab.id, terminal: `x${pane}`, cwd: `${tag(machine)}/${pane}` });
      }
      return { id: `${seed}s${i}`, machine, folder: d.chance(0.6) ? `${tag(machine)}/folder${i}` : null, tabs };
    });
    W.spaces = all; W.panes = panes;
    W.props = { standalone: true, root: `${tag(d.one(machines))}/first`, on: null };
    W.props.on = machines.find((m) => tag(m) === W.props.root.slice(0, -6));
    const p = new GitPanel();
    p.init({}, cx);
    const tabLast = new Map(), spaceLast = new Map();
    let left = "";
    for (let step = 0; step < 25; step++) {
      const space = d.one(all), mine = panes.filter((x) => space.tabs.some((tab) => tab.id === x.tab));
      for (const s of all) s.active = s === space;
      // Now and then the keyboard is still where it was, in another space. A pane without a folder can be said to be in the last one.
      const elsewhere = d.chance(0.2), at = elsewhere ? d.one(panes) : d.one(mine), here = mine.includes(at);
      W.focused = { pane: at.pane, tab: at.tab, cwd: at.cwd ?? (d.chance(0.5) ? left : null) };
      left = at.cwd ?? left;
      const { cwd, on } = p.where(), terminals = mine.filter((x) => x.terminal), where = `seed ${seed}, step ${step}: in ${at.pane} of ${space.id}`;
      assert.equal(on, space.machine, where);
      assert.ok(cwd === null || cwd.startsWith(`${tag(on)}/`), `${where}: ${cwd} on ${on}`);
      if (here && at.terminal) { tabLast.set(at.tab, at.cwd); spaceLast.set(space.id, at.cwd); assert.equal(cwd, at.cwd, where); }
      else if (here) assert.equal(cwd, tabLast.get(at.tab) ?? spaceLast.get(space.id) ?? (terminals.find((x) => x.tab === at.tab) ?? terminals[0])?.cwd ?? cwd, where);
      else if (terminals.length) assert.ok(terminals.some((x) => x.cwd === cwd), `${where}: ${cwd}`);
    }
    p.close();
  }
});

test("GV3: a worktree is opened in its own folder on its own machine, and nothing of another machine is looked for on this one", posix, async (t) => {
  const real = W.exec, d = dice(9);
  t.after(() => { W.exec = real; });
  for (let i = 0; i < 60; i++) {
    const on = d.one([null, "box"]), at = `/${on ?? "here"}/a b ${i}/工作 "x"`;
    spaces([`/${on ?? "here"}/repo`, on]);
    const p = new GitPanel(), did = [], ran = [];
    p.init({}, cx);
    W.run = (...a) => { did.push(a); };
    W.exec = async (cmd, args) => { ran.push([cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; };
    p.root = `/${on ?? "here"}/repo`; p.on = on;
    const op = ["worktree-open-tab", "worktree-open-space", "worktree-reveal", "reveal-finder", "reveal-file"][i % 5], where = `${op} of ${at} on ${on}`;
    await p.act({ op, path: op.startsWith("worktree") ? at : `in ${i}/f.txt` }, cx);
    if (op === "worktree-open-tab") assert.deepEqual(did.map(([name, o]) => [name, o.folder, o.space]), [["tab.new", at, "s0"]], where);
    else if (op === "worktree-open-space") assert.deepEqual(did.map(([name, o]) => [name, o.folder, o.machine ?? null]), [["space.new", at, on]], where);
    else {
      const full = op === "worktree-reveal" ? at : `/${on ?? "here"}/repo/in ${i}/f.txt`, told = W.shared["file-explorer.reveal"];
      if (on) assert.deepEqual(ran, [], `${where}: a program here got a path of there`);
      if (on || op === "reveal-file") assert.deepEqual([told.path, told.on], [full, on], where);
      else assert.ok(ran.some((words) => words.some((w) => w.includes(full))), `${where}: ${JSON.stringify(ran)}`);
    }
    p.close();
  }
  W.run = null;
});

test("GV4: another machine never gets a proxy that is an address of this one, and loses nothing else", () => {
  const d = dice(10), names = ["HTTPS_PROXY", "http_proxy", "ALL_PROXY", "NO_COLOR", "GH_TOKEN", "HTTP_Proxy"];
  for (let i = 0; i < 300; i++) {
    const pairs = Array.from({ length: d.n(7) }, () => {
      const here = d.chance(0.5), host = here ? d.one(["127.0.0.1", "localhost", "LOCALHOST", "[::1]"]) : d.one(["proxy.corp", "192.0.2.7", "[fe80::2]"]), name = d.one(names);
      return { text: `${name}=${d.one(["http://", "socks5://u:p@", ""])}${host}:${1000 + d.n(9000)}`, off: here && /proxy/i.test(name) };
    });
    const all = pairs.map((x) => x.text);
    assert.deepEqual(stripLocalProxyEnv(all, true), pairs.filter((x) => !x.off).map((x) => x.text), `round ${i}`);
    assert.deepEqual(stripLocalProxyEnv(all, false), all, `round ${i}`);
  }
});

test("GV5: once it has read, a view does nothing more, however often it is drawn, and something new is read once", posix, async (t) => {
  const real = W.exec, r = repo(3), plain = path.join(tmp, "plain");
  fs.mkdirSync(plain);
  const did = [], spawned = cx.spawn;
  t.after(() => { W.exec = real; cx.spawn = spawned; });
  // No agent of whoever runs the tests is looked for.
  W.exec = (cmd, args, o) => {
    // Once for each repository, GitHub and GitLab are asked in the background, whenever that comes.
    if (!/env-/.test(args.join(" "))) did.push(cmd === "sh" ? args[2] ?? args[1] : `${cmd} ${args.join(" ")}`);
    return /git/.test(`${cmd} ${args.join(" ")}`) || cmd === "find" ? real(cmd, args, o) : Promise.resolve({ code: 1, stdout: "", stderr: "" });
  };
  cx.spawn = (fn) => { did.push("a task"); return spawned(fn); };
  for (const [what, folder, on, more] of [["no folder", null, null], ["no folder on another machine", null, "box"], ["no repository", plain, null], ["no repository on another machine", plain, "box"], ["a repository", r.root, null], ["a repository on another machine", r.root, "box"],
    ["a request of another view", r.root, null, { "git-panel.request": { root: "/other", on: null, op: "fetch" } }], ["a folder that is gone", path.join(tmp, "gone"), null]]) {
    spaces([folder, on]);
    const p = new GitPanel(), draw = () => { if (more) for (const [k, v] of Object.entries(more)) W.shared[k] ??= { ...v, at: Date.now() }; p.render(cx); p.tick(cx); };
    p.init({}, cx);
    // Many frames can be drawn before the first task has its turn.
    did.length = 0;
    p.render(cx);
    const once = [...did];
    for (let i = 0; i < 6; i++) p.render(cx);
    assert.deepEqual(did, once, `${what}: drawn before the first read`);
    await settle();
    assert.ok(!on || did.filter((x) => /git-snap|git-probe/.test(x)).length === (folder ? 1 : 0), `${what}: asked more than once\n${did.join("\n")}`);
    const reads = () => did.filter((x) => /git-snap|git-probe/.test(x)).length;
    assert.ok(reads() <= 2, `${what}: ${reads()} reads at once\n${did.join("\n")}`);
    for (let i = 0; i < 4; i++) { draw(); await settle(); }
    did.length = 0;
    for (let i = 0; i < 12; i++) { draw(); if (i % 3 === 0) await settle(); }
    await settle();
    assert.deepEqual(did, [], `${what}: drawn again`);
    assert.equal(p.error ?? null, folder === null ? "No folder" : folder === r.root ? null : "Not a git repository", what);
    if (folder === r.root) {
      r.put("base.txt", `${what}\n`); p.stale = true; p.cost = 0; // as the watch of the folder says it
      p.render(cx);
      const asked = [...did];
      for (let i = 0; i < 6; i++) p.render(cx);
      assert.deepEqual(did, asked, `${what}: drawn before it is read again`);
      await settle();
      assert.deepEqual(shown(p), await truth(r), `${what}: changed`);
      assert.ok(reads() === 1, `${what}: read ${reads()} times`);
      r.git("checkout", "-q", "."); 
    }
    p.close();
  }
});

test("GV6: a view that is closed holds nothing: each watch is over and each thing it made is given back", posix, async () => {
  const d = dice(11), repos = [repo(2), repo(2)];
  for (let round = 0; round < 4; round++) {
    spaces([repos[0].root], [repos[1].root], [repos[0].root, "box"]);
    let watching = 0;
    W.watch = () => { let end; watching++; W.loops++; const w = new Promise((ok) => { end = ok; }); w.cancel = () => { if (!end) return; end(); end = null; watching--; W.loops--; }; return w; };
    const p = await panel();
    for (let i = 0; i < 1 + d.n(4); i++) { go(d.n(3)); await read(p); }
    const given = new Set(), made = Object.entries(p).filter(([, x]) => typeof x?.release === "function");
    for (const [name, x] of made) x.release = () => { given.add(name); };
    p.close();
    await settle();
    assert.equal(watching, 0, `round ${round}`);
    assert.deepEqual([...given].sort(), made.map(([name]) => name).sort(), `round ${round}`);
  }
  W.watch = null;
});

test("GV7: a command acts on the repository that is shown when it comes, also in a view just shown, and one that fails does not stop those after it", posix, async (t) => {
  const real = W.exec, seed = 12, d = dice(seed), repos = [repo(2), repo(2), repo(2)], ran = [], { sleep } = cx;
  t.after(() => { W.exec = real; cx.sleep = sleep; });
  cx.sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)); // the command waits for the read
  for (const r of repos) { r.git("remote", "add", "origin", r.root); r.git("fetch", "-q", "origin"); r.git("branch", "-q", "-u", "origin/main"); }
  W.exec = (cmd, args, o) => { const words = [cmd, ...args].join(" "); ran.push({ words, cwd: o?.cwd }); return real(cmd, args, o); };
  spaces(...repos.map((r) => [r.root]));
  const p = await panel();
  let at = 0;
  for (let i = 0; i < 12; i++) {
    const c = d.one(["fetch", "pull", "branches", "refresh"]), fails = c === "branches" && d.chance(0.5);
    if (d.chance(0.7)) { at = d.n(3); go(at); }
    ran.length = 0; W.overlays = fails ? { push() { throw new Error("no room for a dialog"); } } : [];
    const where = `seed ${seed}, ${i}: ${c} in ${at}${fails ? ", which fails" : ""}`;
    assert.ok(W.command, `${where}: nobody waits for it`);
    W.command(c); await assert.doesNotReject(settle(), `${where}: it stops listening`);
    if (c === "branches" && !fails) assert.deepEqual(W.overlays.map((o) => o.props.branchPicker?.root), [repos[at].root], where);
    if (["fetch", "pull"].includes(c)) assert.deepEqual(ran.filter((x) => x.words.includes(` ${c} --`)).map((x) => x.cwd), [repos[at].root], where);
    if (c === "refresh") assert.equal(p.root, repos[at].root, where);
  }
  p.close();
});

test("GV8: whichever command fails, the diff and the two lists to pick from still do the next one", posix, async () => {
  const d = dice(13), r = repo(2);
  r.put("base.txt", "new\n");
  spaces([r.root]);
  const diff = new GitDiff();
  diff.init({}, cx);
  diff.take({ root: r.root, on: null, source: { kind: "work" }, path: "base.txt", group: "unstaged" }, cx); await settle();
  const refs = ["a", "b", "c", "d"].map((name) => ({ name, ref: `refs/heads/${name}` }));
  const branches = new BranchPicker(), files = new FilePicker();
  W.props = { overlay: "o", branchPicker: { refs, branch: "a" } };
  const views = [];
  for (const [what, make] of [["diff", () => {}], ["branches", () => branches.init(cx)], ["files", () => files.init({ overlay: "o", filePicker: { files: refs.map(({ name }) => ({ path: name, group: "unstaged" })) } }, cx)]]) {
    if (what !== "diff") { make(); await settle(); }
    views.push([what, W.command]);
  }
  for (const [what, first] of views) {
    let command = first, want = what === "diff" ? diff.wrap : 0;
    const list = what === "branches" ? branches : files, scroll = list.scroll.scroll_to_item;
    W.command = null;
    for (let i = 0; i < 12; i++) {
      const fails = d.chance(0.4), back = d.chance(0.5), where = `seed 13, ${what}, ${i}${fails ? ", which fails" : ""}`;
      assert.ok(command, `${where}: nobody waits for a command any more`);
      if (what === "diff") {
        command(fails ? "turn-back" : "wrap"); if (!fails) want = !want; // no turn is shown: that one throws
      } else {
        list.scroll.scroll_to_item = fails ? () => { throw new Error("the list is gone"); } : scroll;
        command(back ? "picker-prev" : "picker-next");
        want = (want + (back ? 3 : 1)) % 4;
      }
      await assert.doesNotReject(settle(), `${where}: it stops listening`);
      command = W.command; W.command = null;
      assert.equal(what === "diff" ? diff.wrap : list.at, want, where);
    }
  }
});
