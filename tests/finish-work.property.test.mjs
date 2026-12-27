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
import { agentIn, GATES, ID_ENV_VARS, planReruns } from "../scripts/finish-work.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const posix = { skip: process.platform === "win32" ? "the hooks tell agents by ps" : false };
const PASS = `import test from "node:test"; test("fine", () => {});\n`;

// A repository with the real hooks and script, stub gates and one test, on a base that is not called main.
function lab(t, { base = "dev" } = {}) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-fin-"))), repo = path.join(top, "repo");
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(top, "none"), GIT_CONFIG_NOSYSTEM: "1", HERDR_FINISH: "" };
  for (const k of [...ID_ENV_VARS, "NODE_TEST_CONTEXT", "HERDR_FINISH"]) delete env[k];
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

test("FIN13: reruns stay sound against order/init deps, skip/todo/0-hit, shards, missing files, and outer agent IDs", posix, (t) => {
  // planReruns unit guarantees: regex escaping, nested->parent collapse, empty path, crash & newline fallback.
  const planned = planReruns([
    { rel: "tests/a.test.mjs", name: "a (special) [1+2]?", nesting: 0, key: "tests/a.test.mjs: a (special) [1+2]?" },
    { rel: "tests/a.test.mjs", name: "child fail", nesting: 1, key: "tests/a.test.mjs: child fail" },
    { rel: "tests/a.test.mjs", name: "parent test", nesting: 0, key: "tests/a.test.mjs: parent test" },
    { rel: "tests/crash.test.mjs", name: "crash.test.mjs", nesting: 0, key: "tests/crash.test.mjs: crash.test.mjs" },
    { rel: "tests/orphan.test.mjs", name: "sub only", nesting: 1, key: "tests/orphan.test.mjs: sub only" },
    { rel: "tests/nl.test.mjs", name: "line1\nline2", nesting: 0, key: "tests/nl.test.mjs: line1\nline2" },
    { rel: "", name: "no file", nesting: 0, key: ": no file" },
  ]);
  const byRel = Object.fromEntries(planned.map((p) => [p.rel, p]));
  assert.equal(byRel["tests/a.test.mjs"].pattern, "^(?:a \\(special\\) \\[1\\+2\\]\\?|parent test)$");
  assert.deepEqual(byRel["tests/a.test.mjs"].names, ["a (special) [1+2]?", "parent test"]);
  assert.equal(byRel["tests/crash.test.mjs"].pattern, "");
  assert.equal(byRel["tests/orphan.test.mjs"].pattern, "");
  assert.equal(byRel["tests/nl.test.mjs"].pattern, "");
  assert.equal(byRel["tests/nl.test.mjs"].nameCounts.get("line1\nline2"), 1, "newline fallback keeps verification target");
  assert.equal(byRel["tests/nl.test.mjs"].targetCounts.size, 1, "newline fallback keeps targetCounts");
  assert.equal(byRel[""].pattern, "");
  const hugeTitle = "h".repeat(4200);
  const [hugePlan] = planReruns([{ rel: "tests/huge.test.mjs", name: hugeTitle, nesting: 0, key: `tests/huge.test.mjs: ${hugeTitle}` }]);
  assert.equal(hugePlan.pattern, "");
  assert.equal(hugePlan.nameCounts.get(hugeTitle), 1, "oversized fallback keeps verification target");
  assert.equal(hugePlan.targetCounts.size, 1, "oversized fallback keeps targetCounts");

  const prevAgy = process.env.ANTIGRAVITY_CONVERSATION_ID;
  process.env.ANTIGRAVITY_CONVERSATION_ID = "outer-session-must-not-leak";
  try {
    const L = lab(t);
    const hits = path.join(L.repo, "..", "unrelated-hits");
    L.write("tests/old.test.mjs", `
      import test from "node:test";
      import fs from "node:fs";
      test("unrelated ok", () => { fs.appendFileSync(${JSON.stringify(hits)}, "x\\n"); });
      test("broken (before) [1+2]?", () => { throw new Error("old"); });
    `);
    L.ok("git add -A && git commit -qm old");
    L.lane("t1", "ok", { "note.txt": "ok\n" });
    L.lane("t2", "foreign", { "f.txt": "f\n" });
    assert.equal(L.finish("t1", "foreign").code, 1, "outer ANTIGRAVITY_CONVERSATION_ID must not leak into lab");

    // Pre-existing failure: R2 stays targeted (skips unrelated ok); R3 escalates full file on base before excusing.
    const r = L.finish("t1", "ok");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Round 1: .* -> 1 fail/);
    assert.match(r.out, /Round 2: .* \(1 targeted, 0 full file\(s\)\) -> 1 fail/);
    assert.match(r.out, /Round 3: .* \(0 targeted, 1 full file\(s\) on base\) -> 1 fail/);
    assert.equal(fs.readFileSync(hits, "utf8").trim().split("\n").length, 2, "unrelated ok runs in R1 and R3 full base check, not R2");

    // Real brand-new regression in an existing clean file: R2 stays targeted; R3 escalates full file because the target exists & passed alone on base (guards against base-only order deps).
    const cleanHits = path.join(L.repo, "..", "clean-hits");
    L.write("tests/clean.test.mjs", `
      import test from "node:test";
      import fs from "node:fs";
      test("clean unrelated", () => { fs.appendFileSync(${JSON.stringify(cleanHits)}, "x\\n"); });
      test("clean target", () => {});
    `);
    L.ok("git add -A && git commit -qm clean");
    L.lane("t1", "cleanreg", { "tests/clean.test.mjs": fs.readFileSync(path.join(L.repo, "tests/clean.test.mjs"), "utf8").replace("test(\"clean target\", () => {});", "test(\"clean target\", () => { throw new Error(\"reg\"); });") });
    const cr = L.finish("t1", "cleanreg");
    assert.equal(cr.code, 1, cr.out);
    assert.match(cr.out, /clean target/);
    assert.match(cr.out, /Round 2: .* \(2 targeted, 0 full file\(s\)\) -> 2 fail/);
    assert.match(cr.out, /Round 3: .* \(0 targeted, 2 full file\(s\) on base\) -> 1 fail/);
    assert.equal(fs.readFileSync(cleanHits, "utf8").trim().split("\n").length, 2, "R3 confirms existing target in full file on base");

    // Counterexample 1 (Kit): A mutates state causing B to fail only in full file; R2 disappearing target must escalate and STOP.
    L.lane("t1", "orderbug", { "tests/order.test.mjs": `
      import test from "node:test";
      let polluted = false;
      test("A mutates", () => { polluted = true; });
      test("B checks", () => { if (polluted) throw new Error("order leak"); });
    ` });
    const ord = L.finish("t1", "orderbug");
    assert.equal(ord.code, 1, `order-dependent failure must NOT pass alone:\n${ord.out}`);
    assert.match(ord.out, /B checks/);
    assert.match(ord.out, /Round 2: .* 1 full file\(s\)/);

    // Counterexample 2 (Kit): base B depends on A's init; merged B regresses; R3 would excuse B targeted, so full-file base check catches it.
    L.write("tests/init.test.mjs", `
      import test from "node:test";
      let ready = false;
      test("A initializes", () => { ready = true; });
      test("B needs init", () => { if (!ready) throw new Error("missing init"); });
    `);
    L.ok("git add -A && git commit -qm init");
    L.lane("t1", "initreg", { "tests/init.test.mjs": `
      import test from "node:test";
      let ready = false;
      test("A initializes", () => { ready = true; });
      test("B needs init", () => { throw new Error("real regression"); });
    ` });
    const ini = L.finish("t1", "initreg");
    assert.equal(ini.code, 1, `base init dependency must NOT mask regression:\n${ini.out}`);
    assert.match(ini.out, /B needs init/);
    assert.match(ini.out, /Round 3: .* 2 full file\(s\) on base/);

    // R2 0-hit / skip after fallback must STOP (never treat skipped/missing target as passed).
    const dyna = path.join(L.repo, "..", "dyna-seen");
    L.lane("t1", "skipfail", { "tests/skip.test.mjs": `
      import test from "node:test";
      import fs from "node:fs";
      const first = !fs.existsSync(${JSON.stringify(dyna)});
      if (first) {
        fs.writeFileSync(${JSON.stringify(dyna)}, "1");
        test("vanishing failure", () => { throw new Error("once"); });
      } else {
        test("vanishing failure", { skip: true }, () => {});
      }
    ` });
    const sk = L.finish("t1", "skipfail");
    assert.equal(sk.code, 1, `skipped/missing rerun target must fail closed:\n${sk.out}`);
    assert.match(sk.out, /did not execute original failing test/);

    // Brand-new failing test in existing file still fails closed on R3 clean 0-hit (must not merge).
    L.lane("t1", "newfail", { "tests/old.test.mjs": fs.readFileSync(path.join(L.repo, "tests/old.test.mjs"), "utf8") + `\ntest("brand new regression", () => { throw new Error("boom"); });\n` });
    const bad = L.finish("t1", "newfail");
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /brand new regression/);

    // Module-level crash falls back to full file and fails closed.
    L.lane("t1", "crash", { "tests/crash.test.mjs": `throw new Error("module boom");\n` });
    const c = L.finish("t1", "crash");
    assert.equal(c.code, 1, c.out);
    assert.match(c.out, /crash\.test\.mjs/);
    assert.match(c.out, /1 full file\(s\)/);

    // Sharded entrypoint (entryFile): helper imports fail only when SHARD=2 -> R2 reruns shard2, not helper.
    L.write("tests/shared-helper.mjs", `
      import test from "node:test";
      if (process.env.SHARD === "2") test("shard2 boom", () => { throw new Error("s2"); });
      else test("shard1 ok", () => {});
    `);
    L.write("tests/shard2.test.mjs", `process.env.SHARD = "2"; await import("./shared-helper.mjs");\n`);
    L.ok("git add -A && git commit -qm shard");
    L.lane("t1", "shardfix", { "shard.txt": "x\n" });
    const shRes = L.finish("t1", "shardfix");
    assert.equal(shRes.code, 0, `sharded pre-existing failure should target shard2 entrypoint:\n${shRes.out}`);
    assert.match(shRes.out, /tests\/shard2\.test\.mjs: shard2 boom/);

    // Kit R2->R3 regression fix: same order-dependent failure on BOTH merged and base must PASS (R3 runs full file directly).
    L.write("tests/orderboth.test.mjs", `
      import test from "node:test";
      let polluted = false;
      test("A mutates both", () => { polluted = true; });
      test("B fails full both", () => { if (polluted) throw new Error("same order failure"); });
    `);
    L.ok("git add -A && git commit -qm orderboth");
    L.lane("t1", "orderbothfix", { "ob.txt": "ok\n" });
    const ob = L.finish("t1", "orderbothfix");
    assert.equal(ob.code, 0, `pre-existing order-dependent failure must NOT false-positive:\n${ob.out}`);
    assert.match(ob.out, /fails on the base too, not from this merge: tests\/orderboth\.test\.mjs: B fails full both/);

    // Clean 0-hit (isolated lab with NO pre-existing failing tests): brand-new failing test stops without R3 full rerun.
    const L0 = lab(t);
    L0.lane("t1", "purezero", { "tests/a.test.mjs": PASS + `\ntest("brand new pure", () => { throw new Error("pure"); });\n` });
    const pz = L0.finish("t1", "purezero");
    assert.equal(pz.code, 1, pz.out);
    assert.match(pz.out, /brand new pure/);
    assert.match(pz.out, /Round 3: .* \(1 targeted, 0 full file\(s\) on base\) -> 0 fail/);

    // Counterexamples (Kit round 2): todo-fail, empty-string skip, R3 timeout cancel, newline/oversized skip, nested child skip, dup skip/drop/swap.
    const L2 = lab(t);
    L2.write("tests/todo-base.test.mjs", `import test from "node:test"; test.todo("B todo", () => { throw new Error("ignored"); });\n`);
    L2.ok("git add -A && git commit -qm todobase");
    L2.lane("t1", "todoreg", { "tests/todo-base.test.mjs": `import test from "node:test"; test("B todo", () => { throw new Error("real"); });\n` });
    const td = L2.finish("t1", "todoreg");
    assert.equal(td.code, 1, `base test.todo failure must NOT excuse merged failure:\n${td.out}`);
    assert.match(td.out, /B todo/);

    const tsSeen = path.join(L2.repo, "..", "tskip-seen");
    L2.lane("t1", "tskipempty", { "tests/tskip.test.mjs": `
      import test from "node:test"; import fs from "node:fs";
      test("empty skip target", (t) => {
        if (!fs.existsSync(${JSON.stringify(tsSeen)})) { fs.writeFileSync(${JSON.stringify(tsSeen)}, "1"); throw new Error("once"); }
        t.skip("");
      });
    ` });
    const tse = L2.finish("t1", "tskipempty");
    assert.equal(tse.code, 1, `t.skip("") must NOT count as executed:\n${tse.out}`);
    assert.match(tse.out, /did not execute original failing test/);

    const nlSeen = path.join(L2.repo, "..", "nl-seen");
    L2.lane("t1", "nlskip", { "tests/nl.test.mjs": `
      import test from "node:test"; import fs from "node:fs";
      const first = !fs.existsSync(${JSON.stringify(nlSeen)});
      if (first) { fs.writeFileSync(${JSON.stringify(nlSeen)}, "1"); test("line1\\nline2", () => { throw new Error("once"); }); }
      else { test("line1\\nline2", { skip: true }, () => {}); }
    ` });
    const nls = L2.finish("t1", "nlskip");
    assert.equal(nls.code, 1, `newline-title skip must still be caught:\n${nls.out}`);
    assert.match(nls.out, /did not execute original failing test/);

    const hugeName = "h".repeat(4200);
    const hgSeen = path.join(L2.repo, "..", "hg-seen");
    L2.lane("t1", "hgskip", { "tests/hg.test.mjs": `
      import test from "node:test"; import fs from "node:fs";
      const first = !fs.existsSync(${JSON.stringify(hgSeen)});
      if (first) { fs.writeFileSync(${JSON.stringify(hgSeen)}, "1"); test(${JSON.stringify(hugeName)}, () => { throw new Error("once"); }); }
      else { test(${JSON.stringify(hugeName)}, { skip: true }, () => {}); }
    ` });
    const hgs = L2.finish("t1", "hgskip");
    assert.equal(hgs.code, 1, `oversized-title skip must still be caught:\n${hgs.out}`);
    assert.match(hgs.out, /did not execute original failing test/);

    const subSeen = path.join(L2.repo, "..", "sub-seen");
    L2.lane("t1", "subskip", { "tests/sub.test.mjs": `
      import test from "node:test"; import fs from "node:fs";
      test("parent", async (t) => {
        await t.test("child ok", () => {});
        await t.test("child skip", (st) => {
          if (!fs.existsSync(${JSON.stringify(subSeen)})) { fs.writeFileSync(${JSON.stringify(subSeen)}, "1"); throw new Error("once"); }
          st.skip("skip child");
        });
      });
    ` });
    const subs = L2.finish("t1", "subskip");
    assert.equal(subs.code, 1, `skipped nested subtest must NOT pass:\n${subs.out}`);
    assert.match(subs.out, /did not execute original failing test.*child skip/);

    const dupSeen = path.join(L2.repo, "..", "dup-seen");
    L2.lane("t1", "dupskip", { "tests/dupskip.test.mjs": `
      import test from "node:test"; import fs from "node:fs";
      const first = !fs.existsSync(${JSON.stringify(dupSeen)});
      if (first) { fs.writeFileSync(${JSON.stringify(dupSeen)}, "1"); test("dup", () => { throw new Error("once"); }); }
      else { test("dup", { skip: true }, () => {}); }
      test("dup", () => {});
    ` });
    const ds = L2.finish("t1", "dupskip");
    assert.equal(ds.code, 1, `duplicate same-name 1-pass-1-skip must NOT pass:\n${ds.out}`);
    assert.match(ds.out, /did not execute original failing test/);

    const dropSeen = path.join(L2.repo, "..", "drop-seen");
    L2.lane("t1", "dupdrop", { "tests/dupdrop.test.mjs": `
      import test from "node:test"; import fs from "node:fs";
      const first = !fs.existsSync(${JSON.stringify(dropSeen)});
      if (first) { fs.writeFileSync(${JSON.stringify(dropSeen)}, "1"); test("dup", () => { throw new Error("once"); }); }
      test("dup", () => {});
    ` });
    const dd = L2.finish("t1", "dupdrop");
    assert.equal(dd.code, 1, `duplicate same-name dropped registration must NOT pass:\n${dd.out}`);
    assert.match(dd.out, /did not execute original failing test.*duplicate count/);

    // Same-name failure swap between base (#1 fails) and merged (#2 fails) must STOP.
    L2.write("tests/dupswap.test.mjs", `
      import test from "node:test";
      test("dup", () => { throw new Error("base first"); });
      test("dup", () => {});
    `);
    L2.ok("git add -A && git commit -qm dupswap");
    L2.lane("t1", "dupswapreg", { "tests/dupswap.test.mjs": `
      import test from "node:test";
      test("dup", () => {});
      test("dup", () => { throw new Error("merged second"); });
    ` });
    const dsw = L2.finish("t1", "dupswapreg");
    assert.equal(dsw.code, 1, `swapped duplicate same-name failure must NOT be excused:\n${dsw.out}`);
    assert.match(dsw.out, /dup \(#2\)/);

    // Identical duplicate same-name failure on both base and merged passes cleanly.
    L2.lane("t1", "dupswapok", { "okdup.txt": "ok\n" });
    const dsok = L2.finish("t1", "dupswapok");
    assert.equal(dsok.code, 0, `identical duplicate same-name failure should pass:\n${dsok.out}`);

    // R3 timeout cancel on base must abort instead of excusing merged failure (kept last in L2).
    L2.write("tests/cancel-base.test.mjs", `import test from "node:test"; test("slow base", { timeout: 20 }, async () => { await new Promise((r) => setTimeout(r, 200)); });\n`);
    L2.ok("git add -A && git commit -qm cancelbase");
    L2.lane("t1", "cancelreg", { "tests/cancel-base.test.mjs": `import test from "node:test"; test("slow base", () => { throw new Error("real fail"); });\n` });
    const cb = L2.finish("t1", "cancelreg");
    assert.equal(cb.code, 1, `R3 cancelled timeout must abort:\n${cb.out}`);
    assert.match(cb.out, /cancelled/);

    // Counterexamples (Kit round 3): top-level after() recovery + dup coexistence, base-only order dep,
    // test titled like filename skipped, and file wrap/hook cannot excuse body failure with same name.
    const L3 = lab(t);
    const afSeen = path.join(L3.repo, "..", "after-seen");
    L3.lane("t1", "afterflaky", { "tests/afterflaky.test.mjs": `
      import test, { after } from "node:test"; import fs from "node:fs";
      test("dup", () => {});
      test("dup", () => {});
      after(() => { if (!fs.existsSync(${JSON.stringify(afSeen)})) { fs.writeFileSync(${JSON.stringify(afSeen)}, "1"); throw new Error("after once"); } });
    ` });
    const af = L3.finish("t1", "afterflaky");
    assert.equal(af.code, 0, `top-level after() recovery must NOT fail as missing target:\n${af.out}`);
    assert.match(af.out, /\[file hook\]/);

    // Pre-existing dup failure + flaky top-level after() hook in same file: after() missing testId must not poison dup idOk.
    const afDupSeen = path.join(L3.repo, "..", "afterdup-seen");
    L3.write("tests/afterdup.test.mjs", `
      import test from "node:test";
      test("dup", () => { throw new Error("old dup"); });
      test("dup", () => {});
    `);
    L3.ok("git add -A && git commit -qm afterdup");
    L3.lane("t1", "afterdupok", { "tests/afterdup.test.mjs": `
      import test, { after } from "node:test"; import fs from "node:fs";
      test("dup", () => { throw new Error("old dup"); });
      test("dup", () => {});
      after(() => { if (!fs.existsSync(${JSON.stringify(afDupSeen)})) { fs.writeFileSync(${JSON.stringify(afDupSeen)}, "1"); throw new Error("after once"); } });
    ` });
    const afd = L3.finish("t1", "afterdupok");
    assert.equal(afd.code, 0, `filehook without testId must NOT poison duplicate test idOk:\n${afd.out}`);

    // Both fail full file; merged fails alone, ONLY base depends on A -> R3 must confirm full file and PASS.
    L3.write("tests/baseorder.test.mjs", `
      import test from "node:test";
      let polluted = false;
      test("A mutates base", () => { polluted = true; });
      test("B fails", () => { if (polluted) throw new Error("base order fail"); });
    `);
    L3.ok("git add -A && git commit -qm baseorder");
    L3.lane("t1", "baseorderok", { "tests/baseorder.test.mjs": `
      import test from "node:test";
      test("A mutates base", () => {});
      test("B fails", () => { throw new Error("merged standalone fail"); });
    ` });
    const bo = L3.finish("t1", "baseorderok");
    assert.equal(bo.code, 0, `base-only order-dependent failure must NOT false-positive:\n${bo.out}`);
    assert.match(bo.out, /tests\/baseorder\.test\.mjs: B fails/);

    // Real body test titled identical to filename: skipping it in R2 must STOP.
    const sameSeen = path.join(L3.repo, "..", "same-seen");
    L3.lane("t1", "sameskip", { "tests/same.test.mjs": `
      import test from "node:test"; import fs from "node:fs";
      const first = !fs.existsSync(${JSON.stringify(sameSeen)});
      if (first) { fs.writeFileSync(${JSON.stringify(sameSeen)}, "1"); test("same.test.mjs", () => { throw new Error("once"); }); }
      else { test("same.test.mjs", { skip: true }, () => {}); }
      test("other ok", () => {});
    ` });
    const ss = L3.finish("t1", "sameskip");
    assert.equal(ss.code, 1, `test titled like filename skipped in R2 must STOP:\n${ss.out}`);
    assert.match(ss.out, /did not execute original failing test.*same\.test\.mjs/);

    // Base before() hook failure on test titled like filename must NOT excuse merged body failure of same name.
    L3.write("tests/hookbody.test.mjs", `
      import test, { before } from "node:test";
      before(() => { throw new Error("base before hook"); });
      test("hookbody.test.mjs", () => {});
    `);
    L3.ok("git add -A && git commit -qm hookbody");
    L3.lane("t1", "hookbodyreg", { "tests/hookbody.test.mjs": `
      import test from "node:test";
      test("hookbody.test.mjs", () => { throw new Error("merged body fail"); });
    ` });
    const hb = L3.finish("t1", "hookbodyreg");
    assert.equal(hb.code, 1, `base hook failure must NOT excuse merged body failure:\n${hb.out}`);
    assert.match(hb.out, /hookbody\.test\.mjs/);

    // Base module crash (wrap) must NOT excuse merged body failure of same name.
    L3.write("tests/wrapbody.test.mjs", `throw new Error("base module crash");\n`);
    L3.ok("git add -A && git commit -qm wrapbody");
    L3.lane("t1", "wrapbodyreg", { "tests/wrapbody.test.mjs": `
      import test from "node:test";
      test("wrapbody.test.mjs", () => { throw new Error("merged body fail"); });
    ` });
    const wb = L3.finish("t1", "wrapbodyreg");
    assert.equal(wb.code, 1, `base module crash must NOT excuse merged body failure:\n${wb.out}`);
    assert.match(wb.out, /wrapbody\.test\.mjs/);

    // Counterexamples (Kit round 4):
    // 1) R2 targeted run skipping A adds extra after()/subtest failure -> bidirectional R1/R2 diff must escalate full file.
    const L4 = lab(t);
    L4.write("tests/r2extra.test.mjs", `
      import test, { after } from "node:test";
      let ready = false;
      test("A init", () => { ready = true; });
      test("B always fail", () => { throw new Error("always"); });
      after(() => { if (!ready) throw new Error("after needs A"); });
    `);
    L4.ok("git add -A && git commit -qm r2extra");
    L4.lane("t1", "r2extraok", { "r2extra.txt": "ok\n" });
    const re = L4.finish("t1", "r2extraok");
    assert.equal(re.code, 0, `extra R2 after() failure from skipping A must escalate and PASS:\n${re.out}`);
    assert.match(re.out, /Round 2: .* 1 full file\(s\)/);
    assert.match(re.out, /fails on the base too, not from this merge: tests\/r2extra\.test\.mjs: B always fail/);

    const L4s = lab(t);
    L4s.write("tests/r2extrasub.test.mjs", `
      import test from "node:test";
      let ready = false;
      test("A init", () => { ready = true; });
      test("B parent", async (t) => {
        await t.test("c1 always", () => { throw new Error("c1"); });
        await t.test("c2 needs A", () => { if (!ready) throw new Error("c2 needs A"); });
      });
    `);
    L4s.ok("git add -A && git commit -qm r2extrasub");
    L4s.lane("t1", "r2extrasubok", { "r2extrasub.txt": "ok\n" });
    const resSub = L4s.finish("t1", "r2extrasubok");
    assert.equal(resSub.code, 0, `extra R2 subtest failure from skipping A must escalate and PASS:\n${resSub.out}`);
    assert.match(resSub.out, /Round 2: .* 1 full file\(s\)/);

    // 2) All tests skipped + identical top-level after() filehook failure reproduced in R2 must NOT report missing target.
    const L4a = lab(t);
    L4a.write("tests/allskipafter.test.mjs", `
      import test, { after } from "node:test";
      test("skipped", { skip: true }, () => {});
      after(() => { throw new Error("after always"); });
    `);
    L4a.ok("git add -A && git commit -qm allskipafter");
    L4a.lane("t1", "allskipafterok", { "asa.txt": "ok\n" });
    const asa = L4a.finish("t1", "allskipafterok");
    assert.equal(asa.code, 0, `all-skip file with reproduced filehook failure must PASS:\n${asa.out}`);
    assert.match(asa.out, /\[file hook\]/);

    // 3) R1 body failure followed by R2/R3 before() hook failure must STOP (hook must not prove body executed).
    const L4b = lab(t);
    const bfSeen = path.join(L4b.repo, "..", "bf-seen");
    L4b.write("tests/befbase.test.mjs", `
      import test, { before } from "node:test";
      before(() => { throw new Error("base before"); });
      test("target body", () => {});
    `);
    L4b.ok("git add -A && git commit -qm befbase");
    L4b.lane("t1", "befreg", { "tests/befbase.test.mjs": `
      import test, { before } from "node:test";
      import fs from "node:fs";
      const seen = ${JSON.stringify(bfSeen)};
      const first = !fs.existsSync(seen);
      before(() => { if (!first) throw new Error("merged before"); });
      test("target body", () => { if (first) { fs.writeFileSync(seen, "1"); throw new Error("body fail"); } });
    ` });
    const bf = L4b.finish("t1", "befreg");
    assert.equal(bf.code, 1, `R2/R3 before() failure must NOT mark R1 body failure as executed:\n${bf.out}`);
    assert.match(bf.out, /did not execute original failing test.*target body/);
    assert.doesNotMatch(bf.out, /passed alone/);

    // Flaky before() hook recovering to a passing test body on R2 must still pass alone.
    const brSeen = path.join(L4b.repo, "..", "br-seen");
    L4b.lane("t1", "befrecover", { "tests/befrec.test.mjs": `
      import test, { before } from "node:test";
      import fs from "node:fs";
      before(() => { if (!fs.existsSync(${JSON.stringify(brSeen)})) { fs.writeFileSync(${JSON.stringify(brSeen)}, "1"); throw new Error("hook once"); } });
      test("target rec", () => {});
    ` });
    const br = L4b.finish("t1", "befrecover");
    assert.equal(br.code, 0, `flaky before() recovery should pass alone:\n${br.out}`);
    assert.match(br.out, /failed once, passed alone: tests\/befrec\.test\.mjs: target rec \[hook\]/);

    // Counterexample (Kit round 5): base B returns t.skip() when A did not run, else fails; merged starts ready=true
    // so R2 stays targeted (1 targeted, 0 full) and ONLY hitTarget causes R3 to escalate full file and PASS.
    const L5 = lab(t);
    const r3SkipSrc = `
      import test from "node:test";
      let ready = false;
      test("A sets ready", () => { ready = true; });
      test("B skips if unready", (t) => {
        if (!ready) return t.skip("not ready");
        throw new Error("fails when ready");
      });
    `;
    L5.write("tests/r3skipinit.test.mjs", r3SkipSrc);
    L5.ok("git add -A && git commit -qm r3skipinit");
    L5.lane("t1", "r3skipinitok", { "tests/r3skipinit.test.mjs": r3SkipSrc.replace("let ready = false;", "let ready = true;") });
    const rsi = L5.finish("t1", "r3skipinitok");
    assert.equal(rsi.code, 0, `base target skipping when unready must escalate R3 to full file:\n${rsi.out}`);
    assert.match(rsi.out, /Round 2: .* \(1 targeted, 0 full file\(s\)\) -> 1 fail/);
    assert.match(rsi.out, /Round 3: .* \(0 targeted, 1 full file\(s\) on base\) -> 1 fail/);
    assert.match(rsi.out, /fails on the base too, not from this merge: tests\/r3skipinit\.test\.mjs: B skips if unready/);
  } finally {
    if (prevAgy === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevAgy;
  }
});
