// On Windows there is no sh, env, head or stat: the Git views ask git alone, and get and do the same as on a Mac. The disk and git are those of
// this computer; that it is Windows is only said. What only a real Windows shows is not here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cx, dice, GitDiff, gitEnv, lines, panel, posix, read, repo, settle, sorted, spaces, tmp, W } from "./git-local-harness.mjs";

const { around, below, perform } = await import("../overlay/mods/git-panel/ops.js");
const { guard, probe } = await import("../overlay/mods/git-panel/git-guard.js");
const { find } = await import("../overlay/mods/git-panel/checkout.js");
const { parseWorktrees } = await import("../overlay/mods/git-panel/git.js");

// The answer to `ask` on both. On Windows no other program than git and Node.js is there.
async function both(ask, where) {
  const out = [];
  for (const platform of ["macos", "windows"]) {
    W.platform = platform; W.programs = platform === "windows" ? [] : ["sh", "env", "head", "stat"]; W.ran = [];
    try { out.push(await ask(platform)); } catch (e) { if (e.code !== "ERR_ASSERTION") assert.fail(`${where}: on ${platform}: ${e.message}`); throw e; } finally { W.platform = "macos"; }
    if (platform === "windows") assert.deepEqual(W.ran.map(([cmd]) => cmd).filter((cmd) => cmd !== "git" && cmd !== process.execPath), [], `${where}: asked of a program that is not there`);
  }
  assert.deepEqual(out[1], out[0], where);
  return out[0];
}
const said = (r) => [r.git("status", "--porcelain", "-uall"), r.git("for-each-ref", "--format=%(refname) %(objectname:short) %(subject)", "refs/heads", "refs/tags", "refs/remotes"), r.git("log", "-3", "--format=%s %P"), r.git("stash", "list", "--format=%s"), r.git("ls-files", "-s")].map((x) => x.replace(/\b[0-9a-f]{7,40}\b/g, "sha"));

test("GP1: on Windows every question about a repository has the answer it has on a Mac, and every action the same end, without a shell", posix, async () => {
  for (let seed = 1; seed <= 3; seed++) {
    const d = dice(seed), outer = path.join(tmp, `outer ${seed}`), r = repo(3), at = (...names) => path.join(outer, ...names);
    fs.mkdirSync(outer);
    // Repositories at any depth, in each other, and where nobody looks.
    const spots = Array.from({ length: 7 }, () => at(...Array.from({ length: 1 + d.n(4) }, () => d.one(["a", "b c", "工作", ".hid", "node_modules", "x"]))));
    for (const spot of spots) if (d.chance(0.6)) { fs.mkdirSync(spot, { recursive: true }); execFileSync("git", ["init", "-q"], { cwd: spot, env: gitEnv }); }
    spaces([outer]);
    // It looks less far than a Mac does: four folders deep, in no hidden one, and in no repository that it has.
    const there = spots.filter((s) => fs.existsSync(path.join(s, ".git"))), names = (s) => path.relative(outer, s).split("/");
    W.platform = "windows"; W.programs = [];
    assert.deepEqual(await below(outer, null, 1 + seed), sorted(new Set(there.filter((s) => names(s).length <= Math.min(1 + seed, 4) && !names(s).some((n) => /^(\.hid|node_modules)$/.test(n)) && !there.some((o) => s.startsWith(`${o}/`))))), `seed ${seed}: repositories in ${spots}`);
    for (const spot of spots.filter((s) => fs.existsSync(s))) await both(() => around(spot, null), `seed ${seed}: around ${spot}`);
    // A repository in any state, asked from any folder.
    r.git("branch", "side", "HEAD~1"); r.git("worktree", "add", "-q", `${r.root} side`, "side");
    const side = { ...repo(0), root: `${r.root} side` }, say = (...args) => { try { execFileSync("git", args, { cwd: side.root, env: gitEnv, stdio: "ignore" }); } catch { /* a conflict */ } };
    fs.writeFileSync(path.join(side.root, "base.txt"), "side\n"); say("commit", "-qam", "side");
    const state = d.one([["merge", "main"], ["rebase", "main"], ["cherry-pick", "main"], ["bisect", "start"], []]);
    if (state.length) say(...state);
    for (const dir of [r.root, path.join(r.root, "in"), side.root, path.join(r.root, ".git"), outer, path.join(outer, "gone")]) await both(() => probe(dir, null), `seed ${seed}: ${state} in ${dir}`);
    // The spaces that are on a branch.
    W.spaces = [r.root, side.root, path.join(r.root, "in"), outer].map((folder, i) => ({ id: `s${i}`, name: `n${i}`, index: i, folder, machine: null, tabs: [{ id: `t${i}`, active: d.chance(0.5) }, { id: `u${i}`, active: false }] }));
    W.panes = W.spaces.flatMap((s, i) => ["t", "u"].filter(() => d.chance(0.7)).map((tab) => ({ pane: `p${tab}${i}`, tab: `${tab}${i}`, terminal: `x${tab}${i}`, cwd: s.folder, focused: d.chance(0.3), status: d.chance(0.3) ? "idle" : null })));
    for (const branch of ["main", "side", "none"]) await both(() => find({ root: r.root, on: null, branch }), `seed ${seed}: who is on ${branch}`);
  }
});

test("GP2: on Windows what is done to a repository ends as on a Mac", posix, async () => {
  const seed = 4, d = dice(seed), first = repo(4), bare = path.join(tmp, "bare.git");
  first.git("clone", "-q", "--bare", first.root, bare); first.git("remote", "add", "origin", bare); first.git("fetch", "-q"); first.git("branch", "-q", "-u", "origin/main");
  first.git("switch", "-qc", "side", "HEAD~1"); first.put("base.txt", "side\n"); first.git("commit", "-qam", "side"); first.git("switch", "-q", "main");
  let nth = 0;
  // Each action on two copies of one repository, one after another.
  for (const platform of ["macos", "windows"]) {
    first[platform] = { ...first, root: `${first.root}-${platform}` };
    execFileSync("cp", ["-R", first.root, first[platform].root]);
    execFileSync("cp", ["-R", bare, `${bare}-${platform}`]);
    first[platform].git = (...args) => execFileSync("git", args, { cwd: first[platform].root, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    first[platform].git("remote", "set-url", "origin", `${bare}-${platform}`);
  }
  const put = (name, text) => (r) => fs.writeFileSync(path.join(r.root, name), text), ACTS = [
    [{ op: "stage" }, () => put("base.txt", `${d.next()}\n`)], [{ op: "stage", paths: ["new 工.txt"] }, () => put("new 工.txt", `${d.next()}\n`)], [{ op: "unstage" }], [{ op: "commit", message: "one\n\ntwo \"x\" $y", all: true }, () => put("in/side.txt", `${d.next()}\n`)],
    [{ op: "fetch" }], [{ op: "push" }], [{ op: "pull" }], [{ op: "stash", message: "s" }, () => put("base.txt", `${d.next()}\n`)], [{ op: "stash-pop", ref: "stash@{0}" }], [{ op: "tag", name: "v0", at: "HEAD" }],
    [{ op: "merge", ref: "side" }], [{ op: "state-continue", state: "Merge" }, () => (r) => { put("base.txt", "both\n")(r); r.git("add", "-A"); }], [{ op: "rebase", ref: "side" }], [{ op: "state-abort", state: "Rebase" }],
  ];
  spaces([first.root]);
  for (const [request, before] of [...ACTS, ...Array.from({ length: 14 }, () => d.one(ACTS))]) {
    const ready = before?.(), o = request.op === "tag" ? { ...request, name: `v${nth}` } : request;
    await both(async (platform) => { const r = first[platform]; ready?.(r); const a = await perform({ root: r.root, on: null, ...o }); return [Boolean(a.error), said(r)]; }, `seed ${seed}, action ${++nth}: ${JSON.stringify(o)}`);
  }
});

test("GP3: on Windows the diff shows and stages what it does on a Mac: new files, hunks and the lines between them", posix, async () => {
  W.text = async (file) => fs.readFileSync(file, "utf8");
  try {
    for (let seed = 5; seed <= 7; seed++) {
      const d = dice(seed), r = repo(1), end = d.one(["\n", "\r\n"]), text = Array.from({ length: 120 }, (_, i) => `l${i} ${"工".repeat(d.n(4))}${end}`);
      r.git("config", "core.autocrlf", "false"); r.put("a b.txt", text.join("")); r.git("add", "-A"); r.commit("text");
      for (const i of [10, 50 + d.n(10), 100]) text[i] = `changed ${i}${end}`;
      r.put("a b.txt", text.join("")); r.put("new.txt", text.slice(0, d.n(50)).join("")); r.put("binary.bin", "a\0b");
      const index = r.git("write-tree"), hunk = d.n(3), gap = d.n(3);
      spaces([r.root]);
      await both(async () => {
        const v = new GitDiff(), out = [];
        v.init({}, cx);
        for (const [file, group] of [["new.txt", "untracked"], ["binary.bin", "untracked"], ["a b.txt", "unstaged"]]) {
          const g = (await (async () => { v.take({ root: r.root, on: null, source: { kind: "work" }, path: file, group }, cx); await settle(); return v.doc; })());
          out.push([file, g.hunks, g.note, g.binary]);
        }
        for (let i = 0; i < 3; i++) { const row = v.getRows(v.doc, false).filter((x) => x.kind === "gap" && x.action !== "hide")[gap % 2]; if (row) v.expand(v.doc, row, cx); await settle(); out.push([...v.doc.expanded], v.actionError); }
        v.stageHunk(v.doc, hunk, cx); await settle();
        out.push(v.actionError, r.git("diff", "--cached"));
        r.git("read-tree", index);
        v.close();
        return out;
      }, `seed ${seed}`);
    }
  } finally { W.text = null; }
});

test("GP4: a path of Windows is the same one whatever its slashes and the case of its letters, and another one is another", async () => {
  spaces(["/", null]);
  const d = dice(8), spell = (p) => { const s = d.chance(0.5) ? p.replaceAll("/", "\\") : p; return (d.chance(0.5) ? s[0].toLowerCase() + s.slice(1) : d.chance(0.5) ? s.toUpperCase() : s) + d.one(["", "", "/", "\\"]); }, inGit = (p) => (d.chance(0.5) ? p[0].toLowerCase() + p.slice(1) : p);
  W.platform = "windows"; W.programs = [];
  try {
    for (let i = 0; i < 200; i++) {
      const roots = [...new Set(Array.from({ length: 3 }, () => `${d.one(["C", "D"])}:/${Array.from({ length: 1 + d.n(3) }, () => d.one(["work", "My App", "工作", "x"])).join("/")}`))], root = roots[0], other = roots[1] ?? "E:/else", where = `round ${i}: ${roots}`;
      const trees = parseWorktrees(roots.map((p) => `worktree ${inGit(p)}\nHEAD ${"a".repeat(40)}\nbranch refs/heads/m\n`).join("\n"), spell(root));
      assert.deepEqual(trees.map((w) => w.isCurrent), roots.map((p) => p === root), where);
      const there = d.chance(0.5) ? root : other;
      W.answer = (cmd, args) => (cmd === "git" && args.includes("--show-toplevel") ? { code: 0, stdout: `${inGit(there)}\r\n${inGit(there)}/.git\r\n.git\r\n`, stderr: "" } : null);
      assert.equal(await guard(spell(root), null, null, null) === null, there === root, `${where}: ${there}`);
      // Three terminals, each in a checkout of one of them.
      W.spaces = roots.map((p, k) => ({ id: `s${k}`, name: `n${k}`, index: k, folder: p, machine: null, tabs: [{ id: `t${k}`, active: true }] }));
      const own = roots.map(() => d.chance(0.5)), cwds = roots.map(spell);
      W.panes = roots.map((p, k) => ({ pane: `p${k}`, tab: `t${k}`, terminal: `x${k}`, cwd: cwds[k] }));
      W.answer = (cmd, args) => { const k = cwds.indexOf(args[1]); return cmd !== "git" ? null : args[0] === "-C" ? { code: 0, stdout: `refs/heads/m\r\ntrue\r\n${spell(own[k] ? `${root}/.git` : `${other}/.git`)}\r\n`, stderr: "" } : { code: 0, stdout: `${spell(`${root}/.git`)}\r\n`, stderr: "" }; };
      assert.deepEqual((await find({ root, on: null, branch: "m" })).map((s) => s.space), roots.flatMap((_, k) => (own[k] || cwds.indexOf(cwds[k]) !== k ? [`s${k}`] : [])), where);
    }
  } finally { W.platform = "macos"; W.answer = null; }
});

test("GP5: with any number of branches and tags, on Windows too, the graph has the newest commits of all of them", posix, async () => {
  const d = dice(9), r = repo(3000), all = lines(r.git("rev-list", "main")), head = all[1500];
  r.git("update-ref", "refs/heads/main", head); r.git("reset", "-q", "--hard");
  for (const count of [d.n(300), 401 + d.n(200), 1200]) {
    // Tags on commits that the branch does not have.
    const some = all.slice(0, 1499).filter(() => d.chance(count / 1499));
    fs.writeFileSync(path.join(r.root, ".git/packed-refs"), `# pack-refs with: peeled fully-peeled sorted\n${some.map((sha, i) => `${sha} refs/tags/t${String(i).padStart(5, "0")}\n`).join("")}`);
    r.git("reset", "-q", "--soft", head);
    spaces([r.root]); W.platform = "windows"; W.programs = [];
    try {
      const p = await panel(), truth = lines(r.git("rev-list", "--date-order", "HEAD", "--branches", "--tags")), where = `seed 9: ${some.length} tags`;
      await read(p);
      for (let i = 0; i < 3; i++) {
        const got = p.baseCommits.map((c) => c.sha);
        assert.deepEqual(got, truth.slice(0, got.length), `${where}, page ${i}`);
        assert.ok(got.length >= Math.min(truth.length, 200 * (i + 1)), `${where}: ${got.length}`);
        assert.ok(Math.max(...W.ran.map(([, args]) => args.reduce((n, a) => n + a.length + 3, 0))) < 32767, `${where}: more than Windows starts`);
        p.loadMore(cx); await settle();
      }
      p.close();
    } finally { W.platform = "macos"; }
  }
});
