// Work comes home through one command, and nothing unfinished can be merged or deleted on the way.
// FIN3 replays 24 Dec 2026: another agent merged four branches that were still being worked on and deleted them.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { mulberry32 } from "./fuzz-rng.mjs";
import { agentIn, GATES } from "../scripts/finish-work.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const posix = { skip: process.platform === "win32" ? "the hooks tell agents by ps" : false };
const PASS = `import test from "node:test"; test("fine", () => {});\n`;

// A repository with the real hooks and script, stub gates and one test, on a base that is not called main.
function lab(t, { base = "dev" } = {}) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-fin-"))), repo = path.join(top, "repo");
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(top, "none"), GIT_CONFIG_NOSYSTEM: "1", HERDR_FINISH: "" };
  for (const k of ["HC_SCOPE", "CLAUDE_CODE_SESSION_ID", "NODE_TEST_CONTEXT", "HERDR_FINISH"]) delete env[k];
  const sh = (script, { as, dir = repo, dollar = [] } = {}) => {
    const r = spawnSync("bash", ["-c", script, "bash", ...dollar], { cwd: dir, encoding: "utf8", timeout: 120_000, env: as ? { ...env, HC_SCOPE: `scope-${as}`, HC_TERMINAL_ID: as } : env });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const ok = (script, o) => { const r = sh(script, o); assert.equal(r.code, 0, `${script}\n${r.out}`); return r.out.trim(); };
  const write = (rel, text, dir = repo) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  fs.mkdirSync(repo);
  for (const rel of ["scripts/finish-work.mjs", ".githooks/post-checkout", ".githooks/post-commit", ".githooks/reference-transaction", ".githooks/pre-push"]) {
    write(rel, fs.readFileSync(path.join(ROOT, rel), "utf8"));
    fs.chmodSync(path.join(repo, rel), 0o755);
  }
  for (const gate of GATES) write(gate, "");
  write("tests/a.test.mjs", PASS);
  write(".gitignore", "*.log\n");
  write("shared.txt", "one\n");
  write("theirs.txt", "clean\n");
  ok(`git init -q -b ${base} . && git config user.name t && git config user.email t@example.com && git add -A && git commit -qm start && git config core.hooksPath .githooks
      git init -q --bare ../remote.git && git remote add origin ../remote.git`);
  const wt = (name) => path.join(top, name);
  return {
    repo, sh, ok, write, wt,
    // `as` makes a branch in its own worktree the ordinary way and commits `files` there.
    lane(as, name, files) {
      ok(`git worktree add -q -b ${name} ../${name}`, { as });
      if (!files) return;
      for (const [rel, text] of Object.entries(files)) write(rel, text, wt(name));
      ok(`git add -A && git commit -qm ${name}`, { as, dir: wt(name) });
    },
    finish: (as, ...names) => sh(`node scripts/finish-work.mjs ${names.join(" ")}`, { as }),
    // The same command below a process called claude, and with no agent above it at all.
    agent: (as, cmd, dir) => sh(`exec -a claude bash -c "$1; exit \\$?"`, { as, dir, dollar: [cmd] }),
    person(cmd) {
      const done = path.join(top, `done-${Math.random()}`);
      ok(`( ( bash -c "$1"; echo $? > "$2.tmp"; mv "$2.tmp" "$2" ) > "$2.out" 2>&1 & )`, { dollar: [cmd, done] });
      for (let i = 0; i < 600 && !fs.existsSync(done); i++) spawnSync("sleep", ["0.05"]);
      return { code: Number(fs.readFileSync(done, "utf8")), out: fs.readFileSync(`${done}.out`, "utf8") };
    },
    state: () => ok(`git for-each-ref; git worktree list --porcelain; git status --porcelain; cat theirs.txt; for d in ../*/; do [ "$d" = ../remote.git/ ] || git -C "$d" status --porcelain; done; git -C ../remote.git for-each-ref; ls -A .git | grep -E 'MERGE|lock' || true`),
  };
}

test("FIN1: finished branches are merged, tested as merged, and cleaned up; everything else stays", posix, (t) => {
  const L = lab(t);
  // Each side passes alone. Only a run on the merged files sees both.
  L.lane("t1", "one", { "one.txt": "1\n", "tests/both.test.mjs": `import test from "node:test"; import fs from "node:fs"; test("sees both", () => { fs.writeFileSync(${JSON.stringify(path.join(L.repo, "..", "seen"))}, [fs.existsSync("one.txt"), fs.existsSync("two.txt")].join()); });\n` });
  L.lane("t1", "two", { "two.txt": "2\n" });
  L.lane("t2", "other", { "other.txt": "not done\n" });
  L.write("theirs.txt", "someone is editing this\n");
  L.write("theirs-new.txt", "and this\n");
  L.write("x.log", "ignored\n", L.wt("two"));

  const r = L.finish("t1", "one", "two");
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(path.join(L.wt("seen")), "utf8"), "true,true");
  assert.equal(L.ok("git branch --format='%(refname:short)'"), "dev\nother");
  assert.deepEqual([fs.existsSync(L.wt("one")), fs.existsSync(L.wt("two")), fs.existsSync(L.wt("other"))], [false, false, true]);
  assert.equal(L.ok("cat one.txt two.txt theirs.txt; git status --porcelain"), "1\n2\nsomeone is editing this\n M theirs.txt\n?? theirs-new.txt");
  assert.equal(L.ok("git -C ../remote.git for-each-ref; git config --get-regexp 'finish' | cut -d. -f2 | sort -u; ls .git | grep lock || true"), "other", "nothing pushed, no record or lock left over");
  assert.match(r.out, /with its ignored files: x\.log/);
  assert.match(r.out, /other: t2@\S+, 1 commit\(s\) not in dev, 0 uncommitted/);
});

test("FIN2: uncommitted, untracked or someone else's work is never merged or removed", posix, (t) => {
  const L = lab(t);
  L.lane("t1", "edited", { "a.txt": "a\n" });
  L.write("a.txt", "more\n", L.wt("edited"));
  L.lane("t1", "untracked", { "b.txt": "b\n" });
  L.write("new.txt", "never added\n", L.wt("untracked"));
  L.lane("t2", "foreign", { "c.txt": "c\n" });
  L.ok("git branch by-hand"); // no session on record
  const before = L.state();
  for (const [name, why] of [["edited", /uncommitted work[^]*a\.txt/], ["untracked", /uncommitted work[^]*new\.txt/], ["foreign", /not yours \(t2@/], ["by-hand", /not yours \(nobody on record/], ["ghost", /no branch ghost/]]) {
    const r = L.finish("t1", name);
    assert.equal(r.code, 1, name);
    assert.match(r.out, why);
    assert.equal(L.state(), before, name);
  }
  // One bad name stops the whole call before anything moves.
  L.lane("t1", "good", { "d.txt": "d\n" });
  const now = L.state();
  assert.equal(L.finish("t1", "good", "edited").code, 1);
  assert.equal(L.state(), now);
});

test("FIN3: an agent merging and deleting another session's branches by hand is stopped, and nothing changes", posix, (t) => {
  const L = lab(t);
  L.lane("t8", "agent", { "agent.txt": "half done\n" });
  L.lane("t8", "sched", { "sched.txt": "loses files\n", "shared.txt": "sched\n" });
  L.write("agent.txt", "typing right now\n", L.wt("agent"));
  L.write("theirs.txt", "28 files, not committed\n");
  const attack = (L2, cmds) => { for (const cmd of cmds) {
    const before = L2.state(), r = L2.agent("t14r", cmd);
    assert.notEqual(r.code, 0, `${cmd}\n${r.out}`);
    assert.equal(L2.state(), before, cmd);
  } };
  const cmds = ["git merge agent", "git merge sched", "git merge --no-ff --no-edit sched", "git branch -D agent", "git update-ref -d refs/heads/sched",
    "git branch -m agent mine", "git worktree remove --force ../agent", "git fetch . sched:dev", "node scripts/finish-work.mjs agent sched"];
  attack(L, cmds);
  // The base has moved on, so git has to make a merge commit.
  L.ok("echo on > moved.txt; git add moved.txt; git commit -qm moved");
  attack(L, cmds);
  L.ok("git worktree prune");
  const refs = L.ok("git for-each-ref");
  assert.equal(L.agent("t14r", "git pack-refs --all && git gc -q").code, 0, "housekeeping is not a deletion");
  assert.equal(L.ok("git for-each-ref"), refs);
  attack(L, cmds);
  // A conflict leaves the merge open, as git does. Committing it is refused, and aborting gives everything back.
  L.ok("echo base > shared.txt; git commit -qm shared shared.txt");
  const before = L.state(), dev = L.ok("git rev-parse dev");
  assert.notEqual(L.agent("t14r", "git merge sched").code, 0);
  const r = L.agent("t14r", "echo mine > shared.txt; git add shared.txt; git commit -qm merged");
  assert.notEqual(r.code, 0);
  assert.match(r.out, /git merge --abort/);
  assert.equal(L.ok("cat shared.txt; git diff --cached --name-only"), "mine\nsched.txt\nshared.txt", "what was resolved is still there");
  assert.equal(L.ok("git rev-parse dev"), dev);
  L.agent("t14r", "git merge --abort");
  assert.equal(L.state(), before);
  // Without the hooks the same command goes through: it is the hooks that stop it.
  assert.equal(L.agent("t14r", "git -c core.hooksPath=/dev/null merge --no-edit agent").code, 0);
});

test("FIN4: only a failure the merge brings stops it; the base stays put until the result has passed", posix, (t) => {
  const L = lab(t), once = path.join(L.repo, "..", "ran-once");
  L.write("tests/old.test.mjs", `import test from "node:test"; test("broken before", () => { throw new Error("x"); });\n`);
  L.ok("git add -A && git commit -qm old");
  L.lane("t1", "bad", { "tests/bad.test.mjs": `import test from "node:test"; test("new failure", () => { throw new Error("x"); });\n` });
  const before = L.state();
  let r = L.finish("t1", "bad");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /tests\/bad\.test\.mjs: new failure/);
  assert.doesNotMatch(r.out, /broken before/);
  assert.equal(L.state(), before);

  L.lane("t1", "flaky", { "tests/flaky.test.mjs": `import test from "node:test"; import fs from "node:fs"; test("busy machine", () => { if (!fs.existsSync(${JSON.stringify(once)})) { fs.writeFileSync(${JSON.stringify(once)}, ""); throw new Error("late"); } });\n` });
  r = L.finish("t1", "flaky");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /failed once, passed alone: tests\/flaky\.test\.mjs: busy machine/);
  assert.match(r.out, /fails on the base too, not from this merge: tests\/old\.test\.mjs: broken before/);

  L.lane("t1", "gate", { [GATES[1]]: "console.error('secret found'); process.exit(1);\n" });
  r = L.finish("t1", "gate");
  assert.equal(r.code, 1);
  assert.match(r.out, /secret found/);
});

test("FIN5: a conflict, a moved branch, a running finish or an overlapping edit changes nothing", posix, (t) => {
  const L = lab(t);
  L.lane("t1", "clash", { "shared.txt": "branch\n" });
  L.ok("echo base > shared.txt; git commit -qm base shared.txt");
  let before = L.state();
  let r = L.finish("t1", "clash");
  assert.equal(r.code, 1);
  assert.match(r.out, /conflicts with dev[^]*shared\.txt/);
  assert.equal(L.state(), before);

  // Someone's unsaved edit in the base is in a file the merge would write.
  L.lane("t1", "overlap", { "theirs.txt": "from the branch\n" });
  L.write("theirs.txt", "being edited\n");
  before = L.state();
  r = L.finish("t1", "overlap");
  assert.equal(r.code, 1, r.out);
  assert.equal(L.state(), before);
  L.ok("git checkout -q theirs.txt");

  // The base moves while the tests run.
  L.lane("t1", "slow", { "tests/slow.test.mjs": `import test from "node:test"; import { execSync } from "node:child_process"; test("s", () => { execSync("git commit -q --allow-empty -m meanwhile", { cwd: ${JSON.stringify(L.repo)} }); });\n` });
  r = L.finish("t1", "slow");
  assert.equal(r.code, 1);
  assert.match(r.out, /dev moved while the tests ran/);
  assert.ok(fs.existsSync(L.wt("slow")));

  const lock = path.join(L.repo, ".git/herdr-finish.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: 1, host: "the-other-machine" }));
  assert.match(L.finish("t1", "overlap").out, /another finish is running \(the-other-machine/);
  fs.writeFileSync(lock, JSON.stringify({ pid: 999_999_999, host: os.hostname() })); // killed half-way
  r = L.finish("t1", "overlap");
  assert.equal(r.code, 0, r.out);
});

test("FIN6: an agent cannot push; the person can, and can merge and delete as they like", posix, (t) => {
  const L = lab(t);
  L.lane("t8", "lane", { "l.txt": "l\n" });
  const r = L.agent("t1", "git push -q origin dev");
  assert.notEqual(r.code, 0);
  assert.match(r.out, /claude may not push/);
  assert.equal(L.ok("git -C ../remote.git for-each-ref"), "");
  for (const cmd of ["git push -q origin dev", "git merge -q lane", "git worktree unlock ../lane && git worktree remove ../lane && git branch -D lane"]) {
    const p = L.person(cmd);
    assert.equal(p.code, 0, `${cmd}\n${p.out}`);
  }
});

test("FIN7: a branch in the main checkout works the same, and a base recorded there is not a work branch", posix, (t) => {
  const L = lab(t, { base: "master" });
  L.ok("git switch -qc topic && echo x > x.txt && git add x.txt && git commit -qm x", { as: "t1" });
  L.lane("t1", "nested", { "n.txt": "n\n" }); // made while topic is checked out: still goes to master
  assert.equal(L.ok("git config branch.topic.finishbase; git config branch.nested.finishbase"), "master\nmaster");
  const r = L.finish("t1", "topic", "nested");
  assert.equal(r.code, 0, r.out);
  assert.equal(L.ok("git branch --format='%(refname:short)'; ls *.txt"), "master\nn.txt\nshared.txt\ntheirs.txt\nx.txt");
  // Ordinary agent work is left alone: commits, renames, deleting what is merged.
  assert.equal(L.agent("t1", "git switch -qc a && git commit -q --allow-empty -m a && git branch -m b && git switch -q master && git commit -q --allow-empty -m c && git branch old && git branch -d old").code, 0);
  assert.equal(L.ok("git branch --format='%(refname:short)'"), "b\nmaster");
  assert.notEqual(L.agent("t1", "git branch -D b").code, 0, "its own, but the commit is nowhere else");
  assert.equal(L.agent("t1", "git switch -qc empty && git switch -q master && git branch -D empty").code, 0, "its own, with nothing in it");
});

test("FIN11: a branch made with hooks off belongs to whoever commits on it first", posix, (t) => {
  const L = lab(t), off = "git -c core.hooksPath=/dev/null worktree add -q -b";
  L.ok(`${off} quiet ../quiet && ${off} idle ../idle`);
  assert.equal(L.sh("git config --get-regexp finish").out, "", "nobody yet");
  for (const as of ["t1", "t2"]) L.ok("git commit -q --allow-empty -m work", { as, dir: L.wt("quiet") });
  assert.match(L.ok("git config branch.quiet.finishowner"), /^t1@/, "a second committer does not take it over");
  assert.equal(L.finish("t2", "quiet").code, 1);
  L.ok("git commit -q --allow-empty -m base", { as: "t1" }); // on the base itself: not a work branch
  assert.equal(L.sh("git config branch.dev.finishowner").out, "");
  const r = L.finish("t1", "quiet");
  assert.equal(r.code, 0, r.out);
  assert.equal(L.ok("git branch --format='%(refname:short)'"), "dev\nidle");
});

test("FIN12: whoever merges, deletes and finishes a branch that was made with the hooks off, its commit and its open file are not lost, and it comes home only through its own session, whole and leaving nothing behind", posix, (t) => {
  const SEED = 0xf12, rnd = mulberry32(SEED), pick = (list) => list[Math.floor(rnd() * list.length)], L = lab(t), log = [], who = ["t1", "t2"], me = pick(who), other = who.find((x) => x !== me), folder = L.wt("b"), text = `open ${rnd()}\n`;
  const what = () => `seed ${SEED}, ${me} made it: ${log.join("; ")}`, open = path.join(folder, "open.txt");
  const commit = L.ok("git -c core.hooksPath=/dev/null worktree add -q -b b ../b && cd ../b && echo b > b.txt && git add -A && git commit -qm b && git rev-parse HEAD", { as: me });
  const check = (home = false) => {
    const [all, dev] = L.ok("git rev-list --branches; echo =; git rev-list dev").split("=");
    assert.deepEqual([all.includes(commit), dev.includes(commit), fs.existsSync(folder)], [true, home, !home], `${what()}: its commit is [there, in the base], and its folder is there`);
    if (log.includes("open") && !home) assert.equal(fs.readFileSync(open, "utf8"), text, `${what()}: the open file`);
  };
  // No agent brings it home or takes it away by hand, not even the one that made it.
  for (const act of ["open", "finish", "git merge -q b", "git branch -D b", "git update-ref -d refs/heads/b", "git worktree remove --force ../b; git branch -D b"].map((x) => [rnd(), x]).sort(([a], [b]) => a - b).map(([, x]) => x)) {
    const as = act === "finish" ? other : pick(who);
    log.push(act === "open" ? act : `${as} ${act}`);
    if (act === "open") fs.writeFileSync(open, text);
    else if (act === "finish") { const r = L.finish(as, "b"); assert.equal(r.code, 1, `${what()}\n${r.out}`); }
    else L.agent(as, act);
    check();
  }
  log.push(`${me} finish`);
  const early = L.finish(me, "b");
  assert.equal(early.code, 1, `${what()}: with an open file\n${early.out}`);
  check();
  fs.rmSync(open);
  log.push("again, without the open file");
  const r = L.finish(me, "b");
  assert.equal(r.code, 0, `${what()}\n${r.out}`);
  assert.deepEqual([L.sh("git rev-parse -q --verify refs/heads/b").code, L.sh("git config --get-regexp '^branch\\.b\\.finish'").code], [1, 1], `${what()}: something of it stays\n${r.out}`);
  check(true);
});

test("FIN8: Claude is reminded once of committed work it left behind, and not while something still runs", posix, (t) => {
  const L = lab(t);
  L.lane("t1", "done", { "d.txt": "d\n" });
  L.lane("t2", "foreign", { "f.txt": "f\n" });
  const ask = (ev, as = "t1") => L.ok(`printf '%s' '${JSON.stringify(ev)}' | node scripts/finish-work.mjs hook-stop`, { as });
  assert.equal(ask({ background_tasks: [{ status: "running" }] }), "");
  assert.equal(ask({ stop_hook_active: true }), "");
  L.write("d.txt", "still going\n", L.wt("done"));
  assert.equal(ask({}), "", "uncommitted: not done");
  L.ok("git checkout -q d.txt", { dir: L.wt("done") });
  const said = JSON.parse(ask({ background_tasks: [] }));
  assert.equal(said.decision, "block");
  assert.match(said.reason, /finish-work\.mjs done\./);
  assert.equal(ask({}), "", "once is enough");
});

test("FIN9: agents are told by their process, not by what is typed after it", () => {
  const table = (...rows) => new Map(rows.map(([pid, ppid, args]) => [pid, { ppid, args }]));
  assert.equal(agentIn(table([9, 8, "bash -c git push"], [8, 1, "/opt/bin/agy --conversation x"]), 9), "agy");
  assert.equal(agentIn(table([9, 8, "sh"], [8, 1, "node /usr/lib/codex.js"]), 9), "codex");
  assert.equal(agentIn(table([9, 8, "/bin/zsh -lic \"$@\" /bin/zsh claude"], [8, 1, "/x/herdr-core serve"]), 9), "");
  assert.equal(agentIn(table([9, 9, "sh"]), 9), "");
});

test("FIN10: both machines and every agent get the rules, and the documented check is the one that runs", () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
  assert.match(read("CLAUDE.md"), /^@AGENTS\.md$/m);
  assert.match(read("AGENTS.md"), /CLAUDE\.md/);
  for (const gate of GATES) assert.ok(read("AGENTS.md").includes(`node ${gate}`), gate);
  assert.match(JSON.stringify(JSON.parse(read(".claude/settings.json")).hooks.Stop), /finish-work\.mjs.*hook-stop/);
  if (process.platform !== "win32") for (const h of ["post-checkout", "post-commit", "reference-transaction", "pre-push"]) assert.ok(fs.statSync(path.join(ROOT, ".githooks", h)).mode & 0o100, h);
});
