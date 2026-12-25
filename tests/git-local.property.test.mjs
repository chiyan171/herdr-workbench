// What the Git panel shows is what Git says, whatever happened in the repository, in whichever order, and on
// whichever machine. The real panel on real repositories, against what plain `git` answers.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { breaks, cx, dice, git, go, lines, panel, posix, read, repo, settle, shown, spaces, tmp, truth, W } from "./git-local-harness.mjs";

const { batchGitSnapshot, runPinnedGitLog } = await import("../overlay/mods/git-panel/remote-batch.js");

// Every program the panel runs, with what it answered.
function listen(t) {
  const real = W.exec, seen = [];
  W.exec = async (cmd, args, o) => { const r = await real(cmd, args, o); seen.push({ args, r, on: o?.on ?? null }); return r; };
  t.after(() => { W.exec = real; });
  return seen;
}
// What a person or an agent does to a repository. Each says whether it moves the history.
const DEEDS = {
  edit: (r, d) => { r.put("base.txt", `${d.next()}\n`); },
  untracked: (r, d) => { r.put(`new ${d.n(3)}/deep/${d.n(9)}.txt`, "x\n"); r.put(`new ${d.n(3)}/${d.n(9)}.txt`, "x\n"); },
  rename: (r, d) => { const name = lines(r.git("ls-files"))[0]; r.git("mv", "-f", name, `moved ${d.n(1e6)}.txt`); },
  clean: (r) => { r.git("reset", "-q", "--hard"); r.git("clean", "-fdq"); },
  commit: (r, d) => { r.git("add", "-A"); r.commit(`c${d.n(1e6)}`); return true; },
  branch: (r, d) => { r.git("branch", `b${d.n(1e6)}`, "HEAD~1"); return true; },
  tags: (r, d) => { const n = d.n(1e6); r.git("tag", `t${n}`); r.git("tag", "-a", "-m", "x", `a${n}`, "HEAD~1"); return true; },
  detach: (r) => { r.git("checkout", "-q", "--detach"); return true; },
  back: (r) => { r.git("stash", "-u", "-q"); r.git("checkout", "-q", "main"); return true; },
  stash: (r, d) => { r.put("base.txt", `${d.next()}\n`); r.git("stash", "-q"); },
  worktree: (r, d) => { r.git("worktree", "add", "-q", "--detach", path.join(tmp, `wt${d.n(1e9)}`)); },
  fetched: (r, d) => { r.git("update-ref", `refs/remotes/origin/${d.one(["main", "x", "y"])}`, d.one(["HEAD", "HEAD~1"])); return true; },
  tracks: (r) => { r.git("update-ref", "refs/remotes/origin/main", "main"); r.git("config", "branch.main.remote", "origin"); r.git("config", "branch.main.merge", "refs/heads/main"); return true; },
};

test("GL1: after anything that happened in it, in any order, a repository is shown as Git says it is, here and over SSH, and its history is only read when it moved", posix, async (t) => {
  const ran = listen(t), seed = 1, d = dice(seed), repos = [repo(4), repo(4), repo(0)], said = [];
  for (const r of repos) r.git("remote", "add", "origin", "https://example.invalid/o/r.git");
  // More tags than any list shows at once.
  fs.mkdirSync(path.join(repos[0].root, ".git/refs/tags"), { recursive: true });
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(repos[0].root, ".git/refs/tags", `many${i}`), `${repos[0].git("rev-parse", "HEAD")}\n`);
  // Each repository in a space of this computer and in one of another.
  spaces(...[null, "box"].flatMap((on) => repos.map((r) => [r.root, on])), [path.join(repos[0].root, "in"), "box"]);
  const p = await panel(), last = new Map(), read1 = new Set(), left = ["nothing", ...Object.keys(DEEDS)];
  while (left.length) {
    const [deed] = left.splice(d.n(left.length), 1), i = deed === "nothing" ? 2 : ["edit", "untracked"].includes(deed) ? d.n(3) : d.n(2), r = repos[i]; // 2: has no commit yet
    said.push(`${deed} in ${i}`);
    if (DEEDS[deed]?.(r, d)) for (const on of [0, 3]) read1.delete(on + i);
    const now = await truth(r);
    for (const space of [i, i + 3].sort(() => d.next() - 0.5)) {
      const where = `seed ${seed}: ${said.join("; ")}, seen ${space > 2 ? "over SSH" : "here"}`;
      go(space);
      ran.length = 0;
      p.stale = true; p.refresh(cx);
      if (last.get(space)) assert.deepEqual(shown(p), last.get(space), `${where}: until it is read, as it was when last seen`);
      await settle();
      assert.deepEqual([p.error, p.note], [null, null], where);
      assert.deepEqual(shown(p), now, where);
      const logs = ran.filter(({ args, r }) => args.includes("git-pinned-log") || /\nHERDR_GIT_\w+:LOG\n/.test(r.stdout)).length;
      if (read1.has(space)) assert.equal(logs, 0, `${where}: its history was read again with nothing new in it`);
      read1.add(space); last.set(space, shown(p));
      // Another folder of a repository that is known over there.
      if (space !== 3 || last.has(6)) continue;
      last.set(6);
      ran.length = 0;
      go(6); p.refresh(cx); await settle();
      assert.deepEqual(shown(p), now, `${where}, from a folder in it`);
      assert.ok(!ran.some(({ r }) => /\nHERDR_GIT_\w+:LOG\n/.test(r.stdout)), `${where}, from a folder in it: its history was read again`);
    }
  }
  // Drawn, the panel also looks for the accounts of the remotes, and is as before.
  for (const space of [0, 1]) {
    go(space); p.stale = true; p.refresh(cx); await settle();
    assert.doesNotThrow(() => p.render(cx)); await settle();
    let now;
    assert.doesNotThrow(() => { now = shown(p); }, "what it has is of another kind");
    assert.deepEqual(now, last.get(space), `seed ${seed}: ${said.join("; ")}, seen here and drawn`);
  }
  p.close();
});

test("GL2: whichever Git command fails, the panel never mixes two repositories nor says there is none, and the next read shows what is so", posix, async () => {
  const seed = 3, d = dice(seed), one = repo(3), other = repo(3), tree = { ...one, root: `${one.root}-tree` };
  one.git("worktree", "add", "-q", "--detach", tree.root);
  // One folder, that leads to another checkout now and then: the space stays the same.
  const link = path.join(tmp, "link"), checkouts = [one, other, tree], shas = async (r) => new Set(lines(r.git("rev-list", "--all")));
  const lead = (r) => { fs.rmSync(link, { force: true }); fs.symlinkSync(r.root, link); return r; };
  for (const on of [null, "box"]) {
    lead(one); spaces([link, on]);
    const p = await panel();
    await read(p);
    let at = one;
    for (const [what, stays] of [["log", true], ["log"], ["status"], ["--show-toplevel"], [d.one(["for-each-ref", "stash", "worktree", "remote"])]]) {
      const r = at = stays ? at : lead(d.one(checkouts.filter((x) => x !== at))), where = `seed ${seed}, ${on ?? "here"}: git ${what} fails in ${checkouts.indexOf(r)}`;
      const moved = stays || (r !== tree && d.chance(0.6));
      if (moved) { r.commit("more"); r.put("base.txt", where); }
      const mend = breaks(what);
      try { await read(p); } finally { mend(); }
      assert.notEqual(p.error, "Not a git repository", where);
      const of = checkouts.find((x) => x.root === p.root), all = of && await shas(of);
      if (of) assert.deepEqual(p.baseCommits.filter((c) => !all.has(c.sha)), [], `${where}: commits of another repository`);
      else assert.deepEqual([p.root, p.commits], [null, []], where);
      await read(p);
      assert.deepEqual([p.error, shown(p)], [null, await truth({ ...r, git: undefined })], `${where}, then no more`);
      p.note = null;
    }
    p.close();
  }
});

test("GL3: the graph is always the newest commits of one history, however that moves while it or more of it is read, and gets no shorter", posix, async () => {
  const seed = 5, d = dice(seed);
  for (const on of [null, "box"]) {
    const r = repo(1100), other = repo(210), shallow = path.join(r.root, ".git/shallow"), all = lines(r.git("rev-list", "main")), said = [on ?? "here"], moved = path.join(tmp, "moved");
    spaces([r.root, on], [other.root, on]);
    const p = await panel(), now = () => lines(r.git("rev-list", "--date-order", "HEAD", "--branches"));
    const back = () => `update-ref refs/heads/main main~${1 + d.n(40)}`;
    const moves = { commit: () => r.commit("more"), rewritten: () => { r.git(...back().split(" ")); }, "less deep": () => { r.git("reset", "-q", "--soft", all[50]); fs.writeFileSync(shallow, `${all[100 + d.n(60)]}\n`); }, deepened: () => { fs.rmSync(shallow, { force: true }); }, "not at all": () => {} };
    await read(p);
    let was = now();
    for (const [move, how] of [["not at all", "more, and gone to another space"], ["not at all", "more"], ["rewritten", "more"], ["commit", "more, and read at once"], ["less deep", "read"], ["deepened", "read"], ["commit", "read"], ["rewritten", "read as it moves"], ["not at all", "read"]]) {
      const before = p.baseCommits.length;
      said.push(`${move}: ${how}`);
      const then = [was];
      let mend;
      if (how === "read as it moves") { moves.commit(); then.push(now()); fs.rmSync(moved, { force: true }); mend = breaks("log", `[ -e '${moved}' ] || { : > '${moved}'; '${git}' -C '${r.root}' ${back()}; }; exec '${git}' "$@"`); } else moves[move]();
      then.push(now());
      if (how.includes("another space")) {
        // The page comes when the other one is on the screen.
        const run = W.exec;
        let come;
        W.exec = async (cmd, args, o) => { if (args.includes("git-pinned-log") && args[4] !== "0") await new Promise((ok) => { come = ok; }); return run(cmd, args, o); };
        W.loops++; p.loadMore(cx); go(1); p.refresh(cx); await settle();
        W.exec = run; W.loops--; come(); await settle();
        assert.deepEqual(shown(p), await truth(other), said.join("; "));
        go(0); p.refresh(cx);
      } else if (how.startsWith("more")) p.loadMore(cx);
      if (how.includes("at once") || how.startsWith("read")) await read(p);
      await settle(); mend?.();
      if (mend) then.push(now());
      const got = p.baseCommits.map((c) => c.sha), where = `seed ${seed}, ${said.join("; ")}`, whole = then.find((h) => got.every((sha, i) => h[i] === sha));
      assert.ok(whole, `${where}: these are the newest commits of no history it had`);
      assert.ok(got.length >= Math.min(before, whole.length), `${where}: ${got.length} of ${whole.length} commits, and it had shown ${before}`);
      assert.deepEqual(p.heads.filter((h) => !got.includes(h.sha)), [], `${where}: a branch that is on none of its commits`);
      if (how === "read") assert.ok(got.length >= Math.min(200, then.at(-1).length) && got.every((sha, i) => then.at(-1)[i] === sha), `${where}: not what is so now`);
      was = now();
    }
    p.close();
  }
});

test("GL4: a repository with thousands of branches and tags is read whole, and no program is given more words than a system takes", posix, async () => {
  const seed = 6, d = dice(seed), r = repo(4000), tips = lines(r.git("rev-list", "main"));
  spaces([r.root, "box"]);
  for (const count of [1 + d.n(1400), 1500 + d.n(3), 3000 + d.n(1000)]) {
    const some = tips.filter(() => d.chance(count / tips.length)), limit = 100 + d.n(4000), skip = d.n(100);
    let most = 0;
    const got = await runPinnedGitLog({ root: r.root, on: "box", tips: some, skip, limit, execFn: (cmd, args, o) => { most = Math.max(most, args.reduce((n, a) => n + Buffer.byteLength(a) + 1, 0)); return W.exec(cmd, args, o); } });
    const where = `seed ${seed}: ${some.length} tips, ${limit} commits after ${skip}`;
    assert.equal(got.code, 0, `${where}: ${got.stderr}`);
    assert.ok(most < 100000, `${where}: ${most} bytes on one command line`);
    assert.deepEqual(lines(got.stdout).map((l) => l.replace(/^\x1e/, "").slice(0, 40)).filter((l) => /^[0-9a-f]{40}$/.test(l)), tips.slice(tips.indexOf(some[0])).slice(skip, skip + limit), where);
  }
});

test("GL5: a repository of any size is kept on the disk in 180 KB, and what had to be left out is there again after the next read", posix, async () => {
  const seed = 7, d = dice(seed), long = () => "长 name ".repeat(3 + d.n(12)).trim();
  for (const big of ["files", "tags", "messages"]) {
    const r = repo(big === "messages" ? 260 : 3, () => (big === "messages" ? long().repeat(8) : "c")), head = r.git("rev-parse", "HEAD");
    if (big === "files") { const names = [1, 2, 3].map(long); for (let i = 0; i < 1500; i++) r.put(`${d.one(names)}/${"n".repeat(90 + d.n(40))}${i}.txt`, "x"); }
    if (big === "tags") fs.writeFileSync(path.join(r.root, ".git/packed-refs"), `# pack-refs with: peeled fully-peeled sorted\n${Array.from({ length: 1500 }, (_, i) => `${head} refs/tags/t${String(i).padStart(5, "0")}-${"x".repeat(90 + d.n(40))}\n`).join("")}`);
    r.put("aside.txt", "x"); if (big !== "files") r.git("stash", "-u", "-q");
    spaces([r.root, "box"]);
    const cache = path.join(W.home, "data/git-panel/snap-cache"), where = `seed ${seed}: many ${big}`;
    fs.rmSync(cache, { recursive: true, force: true });
    let p = await panel();
    await read(p);
    const now = await truth(r);
    assert.deepEqual(shown(p), now, where);
    // It is written without anybody waiting for it.
    const whole = () => { try { return fs.readdirSync(cache).every((name) => JSON.parse(fs.readFileSync(path.join(cache, name), "utf8"))) && fs.readdirSync(cache).length === 1; } catch { return false; } };
    for (let i = 0; i < 400 && !whole(); i++) await new Promise((ok) => setTimeout(ok, 5));
    assert.ok(whole(), where);
    for (const name of fs.readdirSync(cache)) assert.ok(fs.statSync(path.join(cache, name)).size <= 180 * 1024, `${where}: ${fs.statSync(path.join(cache, name)).size} bytes`);
    p.close();
    // Herdr is started again: only the disk is left.
    for (const key of ["git-panel.repoSnap.v1", "git-panel.repoRootSnap.v1"]) globalThis[Symbol.for(key)].clear();
    p = await panel();
    await read(p);
    assert.deepEqual(shown(p), now, `${where}, after a restart`);
    p.close();
  }
});

test("GL6: an answer from another machine that was cut off, anywhere, is never taken for one", posix, async () => {
  const r = repo(3);
  spaces([r.root, "box"]);
  r.put("new.txt", "x"); r.git("stash", "-u", "-q"); r.git("tag", "v1"); r.put("other.txt", "x");
  let said = "";
  const whole = await batchGitSnapshot(r.root, "box", { execFn: async (...a) => { const x = await W.exec(...a); said = x.stdout; return x; } });
  assert.equal(whole.ok, true);
  for (let i = 0; i < said.trimEnd().length; i++) {
    const got = await batchGitSnapshot(r.root, "box", { execFn: async (_cmd, args) => ({ code: 0, stdout: said.slice(0, i).replaceAll(/HERDR_GIT_\w{32}/g, args[3]), stderr: "" }) }).catch(() => ({ ok: false }));
    assert.equal(got.ok, false, `cut after ${i} of ${said.length} bytes, at ${JSON.stringify(said.slice(Math.max(0, i - 30), i))}`);
  }
});
