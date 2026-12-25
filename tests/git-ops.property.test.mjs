// What the Git panel does to a repository: nobody's work goes without being named first, and an operation that is
// under way is only ended by the person. The real requests on real repositories.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cx, dice, GitDiff, gitEnv, lines, posix, repo, settle, sorted, spaces, W } from "./git-local-harness.mjs";

const { perform } = await import("../overlay/mods/git-panel/ops.js");
const say = (cwd, ...args) => new Promise((ok) => execFile("git", args, { cwd, env: gitEnv }, (e, out, err) => ok(e ? `! ${out}${err}` : out.trimEnd())));

// What each side made of a file: both changed a line, both changed a picture, one deleted it, or only one had it.
const KINDS = {
  text: ["one\ntwo\nthree\n", "one\nSIDE\nthree\n", "one\nMAIN\nthree\n"], wide: ["1\n", "2\n", "3\n"], picture: ["\0b", "\0s", "\0m"],
  deleted: ["x\n", null, "y\n"], "deleted here": ["x\n", "y\n", null], added: [null, "new\n", null],
};
const STARTS = { Merge: [["merge", "side"]], "Cherry-pick": [["cherry-pick", "side"]], Rebase: [["switch", "-q", "side"], ["rebase", "main"]], Revert: [["revert", "--no-edit", "HEAD~1"]], stash: [["stash", "pop"]] };

test("GO1: from the first conflict to the last, what is not resolved is never staged unasked, what is can be, and only Continue and Abort end the operation", posix, async () => {
  spaces(["/", null]);
  await Promise.all([...Object.keys(STARTS), ...Object.keys(STARTS)].map(async (state, n) => {
    const seed = 20 + n, d = dice(seed), r = repo(0), said = [], operation = state !== "stash";
    const files = Object.fromEntries(Object.keys(KINDS).map((kind, i) => [`${d.one(["a b", "[x]*", ":x", "工作", "in/deep"])} ${i}.${kind === "picture" ? "png" : "txt"}`, kind])), names = Object.keys(files);
    const put = (side) => { for (const [name, kind] of Object.entries(files)) { const text = KINDS[kind][side]; if (text === null) fs.rmSync(path.join(r.root, name), { force: true }); else r.put(name, text); } };
    const save = (side, message) => { put(side); r.git("add", "-A"); r.commit(message); };
    r.put(".gitattributes", "*3.txt conflict-marker-size=12\n"); r.put("own.txt", "a\nb\n");
    const [base, side, main] = [0, 1, 2];
    if (d.chance(0.5)) r.git("config", d.one(["color.grep", "color.ui"]), "always");
    if (state === "Revert") { save(side, "side"); save(base, "taken back"); save(main, "main"); }
    else if (state === "stash") { save(base, "base"); put(side); r.git("add", "-A"); r.git("stash"); save(main, "main"); }
    else { save(base, "base"); r.git("switch", "-qc", "side"); save(side, "side"); r.git("switch", "-q", "main"); save(main, "main"); }
    for (const args of STARTS[state]) await say(r.root, ...args);
    r.put("own.txt", "a\nB\n");

    const at = { root: r.root, on: null }, ask = (o) => perform({ ...at, ...o });
    const open = async () => new Set(lines(await say(r.root, "ls-files", "--unmerged", "-z")).map((l) => l.slice(l.indexOf("\t") + 1)));
    const own = async () => (await say(r.root, "diff", "--name-only")).includes("own.txt"); // it is not staged
    const now = async () => JSON.stringify([await say(r.root, "rev-parse", "HEAD"), await say(r.root, "ls-files", "-s"), names.map((name) => { try { return fs.readFileSync(path.join(r.root, name), "utf8"); } catch { return null; } }), fs.readdirSync(path.join(r.root, ".git")).filter((f) => /_HEAD$|^rebase/.test(f) && !/^(ORIG|FETCH)/.test(f))]);
    const conflicts = await open(), fixed = new Set();
    assert.equal(conflicts.size, 5, `${state}: ${[...conflicts]}`);
    const sure = (name) => fixed.has(name) && ["text", "wide"].includes(files[name]);
    // Whether `answer` is a no that names one of `why`, with everything as it was.
    const no = async (answer, before, why, where) => {
      assert.ok(answer.error && [...why].some((x) => answer.error.includes(x)), `${where}: ${JSON.stringify(answer)}, for ${[...why]}`);
      assert.equal(await now(), before, where);
    };
    const blamed = (a, held, where) => assert.deepEqual([...held].filter((x) => sure(x) && a.error.includes(x)), [], `${where}: resolved, and it says that it is not`);
    const DO = {
      async fix() { const name = d.one(names); if ((await open()).has(name) && files[name] !== "picture") { r.put(name, `kept ${name}\n`); fixed.add(name); } },
      async stage(where) {
        const some = names.filter(() => d.chance(0.35)), held = await open(), before = await now(), bad = some.filter((x) => held.has(x) && !sure(x)), a = await ask({ op: "stage", paths: some.length ? some : [names[0]] });
        if (!some.length) return;
        if (!bad.length) assert.equal(a.error, undefined, where);
        else {
          await no(a, before, bad, where); blamed(a, held, where);
          if (d.chance(0.6)) return;
          assert.equal((await perform({ ...at, ...a.confirm.request })).error, undefined, `${where}, and yes`);
        }
        const left = await open();
        assert.deepEqual(some.filter((x) => left.has(x)), [], `${where}: still in conflict`);
      },
      async "stage all"(where) {
        const held = await open(), bad = [...held].filter((x) => !sure(x)), before = await now(), a = await ask({ op: "stage" });
        if (bad.length) { blamed(a, held, where); return no(a, before, bad, where); }
        assert.deepEqual([a.error, (await open()).size], [undefined, 0], where);
      },
      async unstage(where) {
        const name = d.one(names), a = await ask({ op: "unstage", paths: [name] });
        assert.equal(a.error, undefined, where);
        if (operation && conflicts.has(name)) assert.ok((await open()).has(name), `${where}: ${name} is not in conflict any more, and Continue would leave the other side out`);
      },
      async "unstage all"(where) { if (operation) await no(await ask({ op: "unstage" }), await now(), ["Continue"], where); },
      async continue(where) { const left = await open(), why = left.size ? left : state === "Rebase" && await own() ? ["own.txt"] : null; if (operation && why) await no(await ask({ op: "state-continue", state }), await now(), why, where); },
      async commit(where) {
        const all = d.chance(0.5), left = await open(), bad = all ? [...left].filter((x) => !sure(x)) : [...left], before = await now();
        if (operation) await no(await ask({ op: "commit", message: "m", all }), before, ["Continue", ...left], where);
        else if (bad.length) { const a = await ask({ op: "commit", message: "m", all }); await no(a, before, bad, where); if (all) blamed(a, left, where); }
      },
      async other(where) {
        const o = d.one([{ op: "switch", branch: "main" }, { op: "pull" }, { op: "reset-soft", sha: "HEAD~1" }, { op: "reset-mixed", sha: "HEAD" }, { op: "stash" }, { op: "discard", path: names[0] }, { op: "discard-all" }, { op: "merge", ref: "HEAD~1" }, { op: "rebase", ref: "HEAD~1" }]);
        if (operation) await no(await ask(o), await now(), ["Continue"], `${where} (${o.op})`);
      },
    };
    const step = async (what) => { said.push(what); await DO[what](`seed ${seed}, ${state}: ${said.join(", ")}`); };
    for (const what of [...Object.keys(DO), ...Array.from({ length: 8 }, () => d.one([...Object.keys(DO), "fix", "stage", "unstage"]))].sort(() => d.next() - 0.5)) await step(what);

    // A hunk of a file that has nothing to do with it.
    const where = `seed ${seed}, ${state}, after ${said.join(", ")}`;
    if (n < 5 && await own()) {
      const v = new GitDiff();
      v.init({}, cx);
      v.take({ ...at, source: { kind: "work" }, path: "own.txt", group: "unstaged" }, cx); await settle();
      v.stageHunk(v.doc, 0, cx); await settle();
      assert.deepEqual([v.actionError ?? null, await say(r.root, "show", ":own.txt")], [null, "a\nB"], where);
      v.close();
    }
    // All of it resolved: it is finished, with the changes of both sides.
    for (const name of names) if (conflicts.has(name)) { r.put(name, `kept ${name}\n`); fixed.add(name); }
    let a = await ask({ op: "stage", paths: names });
    if (a.confirm) blamed(a, conflicts, where);
    if (a.confirm) a = await perform({ ...at, ...a.confirm.request });
    assert.equal(a.error, undefined, where);
    if (state === "Rebase") {
      // Git ends no rebase with a change that is not staged, and calls that a conflict.
      if (await own()) await no(await ask({ op: "state-continue", state }), await now(), ["own.txt"], where);
      r.git("add", "own.txt");
    }
    a = await ask(operation ? { op: "state-continue", state } : { op: "commit", message: "m" });
    assert.equal(a.error, undefined, where);
    assert.ok(!fs.readdirSync(path.join(r.root, ".git")).some((f) => /^(MERGE|REVERT|CHERRY_PICK)_HEAD$|^rebase/.test(f)), where);
    for (const name of names) assert.equal(await say(r.root, "show", `HEAD:${name}`), conflicts.has(name) ? `kept ${name}` : "new", `${where}: ${name}`);
  }));
});

test("GO2: a worktree only goes after everything that goes with it was named, and then it does go; what Git can't say is no", posix, async () => {
  spaces(["/", null]);
  const lib = repo(1), file = ["-c", "protocol.file.allow=always"];
  lib.put(".gitignore", "*.key\n"); lib.git("add", "-A"); lib.commit("lib");
  const run = W.exec, deaf = new Map(); // a folder, and the Git command that fails there
  W.exec = (cmd, args, o = {}) => {
    if (deaf.has(o.cwd) && args.includes(deaf.get(o.cwd))) return Promise.resolve({ code: 128, stdout: "", stderr: "fatal: unable to read" });
    return run(cmd, args, o);
  };
  try {
    await Promise.all(Array.from({ length: 16 }, async (_, n) => {
      const seed = 60 + n, d = dice(seed), r = repo(1), at = { root: r.root, on: null }, to = path.join(path.dirname(r.root), `${path.basename(r.root)} 工作`), where = [`seed ${seed}`];
      const withSub = n % 4 === 0, put = (name, text = "x") => { fs.mkdirSync(path.dirname(path.join(to, name)), { recursive: true }); fs.writeFileSync(path.join(to, name), text); };
      r.put(".gitignore", ".env*\n*.db\nnode_modules/\ndist/\n");
      if (withSub) await say(r.root, ...file, "submodule", "add", "-q", lib.root, "my lib");
      r.git("add", "-A"); r.commit("more");
      if (d.chance(0.3)) r.git("config", "status.showUntrackedFiles", "no");
      const detach = d.chance(0.6);
      assert.equal((await perform({ ...at, op: "worktree-add", path: to, ...(detach ? { detach } : { newBranch: "w" }) })).error, undefined);
      const lost = [], said = (loss) => Object.values(loss ?? {}).flat().filter((x) => typeof x === "string");
      const ADD = {
        ignored: () => { const name = d.one([".env", ".env.local", "数据/本地 1.db", "node_modules/a/index.js", "dist/deep/app.js"]); put(name); lost.push(name); },
        commit: async () => { const m = `only here ${lost.length}`; await say(to, "commit", "-q", "--allow-empty", "-m", m); if (detach) lost.push(m); },
        change: () => { const name = d.one(["base.txt", "new file.txt", "in/new.txt"]); put(name, `mine ${lost.length}`); lost.push(name); },
        ...(withSub && { sub: async () => {
          const inside = path.join(to, "my lib"), m = `not pushed ${lost.length}`, name = d.one(["base.txt", "in/x.key", "new.txt"]);
          put(`my lib/${name}`, m); lost.push(`my lib/${name}`);
          if (d.chance(0.6)) { await say(inside, "commit", "-q", "--allow-empty", "-m", m); lost.push(m); }
        } }),
      };
      if (withSub) await say(to, ...file, "submodule", "update", "-q", "--init");
      const kinds = Object.keys(ADD);
      for (const kind of kinds.filter(() => d.chance(0.45))) { where.push(kind); await ADD[kind](); }
      const reason = d.chance(0.3) ? `an agent works here (pid ${n})` : null;
      if (reason) { await say(r.root, "worktree", "lock", "--reason", reason, to); where.push("locked"); }
      const there = () => fs.existsSync(to), named = (loss) => { const list = said(loss); return lost.filter((x) => !list.some((l) => l === x || l.endsWith(` ${x}`) || l.endsWith(`\t${x}`) || (l.endsWith("/") && x.startsWith(l)) || (/^my lib\t\w+ /.test(l) && l.endsWith(x)))); };
      const ask = async (o) => { const a = await perform({ ...at, op: "worktree-remove", path: to, ...o }); return a; };

      // Git can't say what is in it.
      deaf.set(to, "status");
      let a = await ask({ force: true });
      assert.ok(a.error && !a.confirm && there(), `${where}: Git said nothing: ${JSON.stringify(a)}`);
      deaf.delete(to);

      const forced = Boolean(reason || withSub || where.includes("change"));
      a = await ask({});
      assert.ok(there(), `${where}: gone without a question`);
      assert.equal(Boolean(a.confirm), !forced, `${where}: ${a.error}`);
      if (reason && !where.includes("change")) assert.ok(a.error.includes(reason), `${where}: ${a.error}`);
      a = await ask({ force: forced });
      for (let more = 0; more < 2; more++) {
        assert.ok(a.confirm && there(), `${where}: ${JSON.stringify(a)}`);
        assert.deepEqual(named(a.confirm.loss), [], `${where}: not named, of ${said(a.confirm.loss)}`);
        assert.equal(Boolean(a.confirm.loss), lost.length > 0, `${where}: ${said(a.confirm.loss)}`);
        if (reason) assert.ok(a.confirm.detail.includes(reason), `${where}: ${a.confirm.detail}`);
        // More to lose by the time of the yes.
        const asked = a.confirm.loss;
        if (!more && d.chance(0.6)) { const kind = d.one(["ignored", "commit"]); where.push(`then ${kind}`); await ADD[kind](); }
        const again = named(asked).length;
        a = await perform({ ...at, ...a.confirm.request });
        if (!again) break;
      }
      assert.deepEqual([a.error, there()], [undefined, false], `${where}: ${JSON.stringify(a).slice(0, 300)}`);
    }));
    const slow = W.ran.filter(([, args]) => args.includes("worktree") && (args.includes("add") || args.includes("remove")));
    assert.ok(slow.length >= 32 && slow.every(([, , o]) => o.timeout >= 600000), "a folder that is cut off after two minutes is left half");
  } finally { W.exec = run; }
});

test("GO3: cleaning up worktrees whose folder is gone names each commit that only they have, and refuses when Git can't say which are gone", posix, async () => {
  spaces(["/", null]);
  const run = W.exec, old = new Set();
  // Git before 2.31 does not mark them.
  W.exec = async (cmd, args, o = {}) => { const x = await run(cmd, args, o); return old.has(o.cwd) ? { ...x, stdout: x.stdout.replace(/^prunable.*\n/gm, "") } : x; };
  try {
    await Promise.all(Array.from({ length: 10 }, async (_, n) => {
      const seed = 90 + n, d = dice(seed), r = repo(1), only = [], trees = [], where = [`seed ${seed}`];
      for (let i = 0; i < 1 + d.n(3); i++) {
        const to = `${r.root}-w${i}`, detach = d.chance(0.7), commits = d.n(3), gone = d.chance(0.7);
        await say(r.root, "worktree", "add", "-q", ...(detach ? ["--detach"] : ["-b", `b${i}`]), to);
        for (let k = 0; k < commits; k++) await say(to, "commit", "-q", "--allow-empty", "-m", `c${i}.${k}`);
        const kept = d.chance(0.25);
        if (kept) await say(to, "tag", `t${i}`);
        if (gone) fs.rmSync(to, { recursive: true });
        if (gone && detach && !kept) for (let k = 0; k < commits; k++) only.push(`c${i}.${k}`);
        trees.push({ to, gone, detach });
        where.push(`${detach ? "detached" : "branch"}${kept ? ", tagged" : ""}${gone ? ", gone" : ""}, ${commits} commits`);
      }
      const listed = async () => lines(await say(r.root, "worktree", "list", "--porcelain")).filter((l) => l.startsWith("worktree ")).length - 1, ask = (o = {}) => perform({ root: r.root, on: null, op: "worktree-prune", ...o });
      if (trees.some((t) => t.gone) && trees.some((t) => t.detach)) {
        old.add(r.root);
        const a = await ask();
        assert.ok(a.error && !a.confirm && await listed() === trees.length, `${where}, an old Git: ${JSON.stringify(a)}`);
        old.delete(r.root);
      }
      let a = await ask();
      if (only.length) {
        assert.equal(await listed(), trees.length, `${where}: gone without a question`);
        assert.deepEqual(sorted(a.confirm.loss.commits.map((c) => c.slice(c.indexOf(" ") + 1))), sorted(only), where.join("; "));
        a = await perform({ root: r.root, on: null, ...a.confirm.request });
      }
      assert.deepEqual([a.error, await listed()], [undefined, trees.filter((t) => !t.gone).length], where.join("; "));
    }));
  } finally { W.exec = run; }
});
