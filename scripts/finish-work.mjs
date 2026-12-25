#!/usr/bin/env node
// Brings finished branches home: merge, test, clean up. The same file backs the git hooks in .githooks, which keep
// an agent from doing that by hand, above all to a branch another session still works on. The rules are in CLAUDE.md.
//
//   node scripts/finish-work.mjs                 list the branches, whose they are and what is left in them
//   node scripts/finish-work.mjs <branch...>     merge your finished branches into their base, test, clean up
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const CMD = "node scripts/finish-work.mjs";
export const GATES = ["scripts/lint-invariants.mjs", "scripts/check-privacy.mjs"];
const AGENTS = new Set(["claude", "codex", "agy", "antigravity", "antigravity-cli", "gemini", "opencode", "pi", "cursor-agent", "kiro", "kiro-cli", "grok", "copilot", "amp", "droid", "goose", "qwen", "kimi", "aider", "openbot"]);

class Stop extends Error {}
const stop = (msg) => { throw new Stop(msg); };

// A hook gets GIT_DIR and friends from git; they would point every `git -C elsewhere` back at this repository.
// NODE_TEST_CONTEXT would turn a nested `node --test` into a no-op.
const cleanEnv = (extra) => {
  const env = { ...process.env, ...extra };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_REFLOG_ACTION", "NODE_TEST_CONTEXT"]) delete env[k];
  return env;
};

let root = process.cwd();
function git(args, { dir = root, env } = {}) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: 300_000, maxBuffer: 1 << 28, env: cleanEnv(env) });
  return { ok: r.status === 0, out: String(r.stdout || "").trimEnd(), err: String(r.stderr || r.error?.message || "").trim() };
}
const must = (args, opts) => { const r = git(args, opts); return r.ok ? r.out : stop(`git ${args[0]} failed: ${r.err || r.out}`); };
const tipOf = (name) => git(["rev-parse", "--verify", "-q", `refs/heads/${name}`]).out;
const contains = (outer, inner) => git(["merge-base", "--is-ancestor", inner, outer]).ok;
const leftovers = (dir) => must(["status", "--porcelain"], { dir });

function worktrees() {
  return must(["worktree", "list", "--porcelain"]).split("\n\n").filter(Boolean).map((block) => ({
    path: path.resolve(block.match(/^worktree (.*)$/m)[1]),
    branch: block.match(/^branch refs\/heads\/(.*)$/m)?.[1] || "",
  }));
}

// Who made a branch and where it goes back to. Kept in .git/config, so it syncs with the repository and goes away
// with the branch. owner = "<terminal>@<machine> <ids...>"; one shared id is enough, a resumed session keeps its own.
function records() {
  const all = new Map();
  for (const item of git(["config", "-z", "--get-regexp", "^branch\\..*\\.finish(owner|base|asked)$"]).out.split("\0").filter(Boolean)) {
    const [key, value = ""] = item.split("\n");
    const dot = key.lastIndexOf("."), name = key.slice("branch.".length, dot);
    all.set(name, { ...all.get(name), [key.slice(dot + "finish".length + 1)]: value });
  }
  return all;
}
const myIds = () => [process.env.HC_SCOPE, process.env.CLAUDE_CODE_SESSION_ID, process.env.CODEX_THREAD_ID, process.env.ANTIGRAVITY_CONVERSATION_ID, process.env.CURSOR_AGENT].filter(Boolean);
const isMine = (rec) => !!rec?.owner && rec.owner.split(" ").slice(1).some((id) => myIds().includes(id));
const ownerName = (rec) => rec?.owner?.split(" ")[0] || "nobody on record";

// Is an agent running us? Environment variables would also be there in a Herdr window an agent once started, and
// then the person's own push would be refused. The chain of parents tells the two apart.
export function agentIn(table, pid) {
  const base = (s = "") => s.split(/[\\/]/).pop().replace(/\.(js|mjs|cjs|exe|py)$/i, "").toLowerCase();
  const matchCmd = (cmd) => {
    const t = cmd.trim();
    if (!t) return "";
    if (/\/claude\/versions\/[\w.-]+(?:\s|$)/i.test(t)) return "claude";
    // Handle executable paths with spaces (e.g. ~/Library/Application Support/OpenBot/.../antigravity)
    const spaceHit = t.match(/^(?:\/.+?\/)?(antigravity(?:-cli)?|opencode|claude|codex|cursor-agent|kiro(?:-cli)?|gemini|openbot)(?:\.(?:js|mjs|cjs|exe))?(?=\s|$)/i);
    if (spaceHit && AGENTS.has(spaceHit[1].toLowerCase())) return spaceHit[1].toLowerCase();
    const words = t.split(/\s+/);
    let idx = 0;
    const wrappers = new Set(["env", "node", "bun", "deno", "python", "python3"]);
    if (wrappers.has(base(words[idx]))) {
      idx++;
      while (idx < words.length && (words[idx].startsWith("-") || /^[A-Za-z_]\w*=/.test(words[idx]))) idx++;
    }
    const cand = base(words[idx] || "");
    if (AGENTS.has(cand)) return cand;
    // Last-resort check for known sub-runtime binaries anywhere in an absolute path argument
    const embedded = t.match(/\/(?:bin|MacOS)\/(antigravity(?:-cli)?|opencode|claude|codex|openbot)(?=\s|$)/i);
    return embedded ? embedded[1].toLowerCase() : "";
  };
  for (let i = 0; i < 64 && table.has(pid); i++) {
    const { ppid, args } = table.get(pid);
    const hit = matchCmd(args || "");
    if (hit) return hit;
    pid = ppid;
  }
  return "";
}
// The agent above this hook, and the git command the hook runs for (its shell's parent).
function caller() {
  const r = spawnSync("ps", ["-axo", "pid=,ppid=,args="], { encoding: "utf8", timeout: 10_000, maxBuffer: 1 << 28 });
  if (r.status !== 0) return { agent: process.env.AI_AGENT || process.env.CLAUDECODE || "", command: "" }; // Windows: no ps
  const table = new Map();
  for (const line of r.stdout.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), args: m[3] });
  }
  return { agent: agentIn(table, process.ppid), command: table.get(table.get(process.ppid)?.ppid)?.args || "" };
}

// ---- git hooks ----

// post-checkout and post-commit: a branch belongs to the session that just made it, or else makes the first commit on
// it (Claude's own worktrees are made with hooks off, Herdr's by a click). Its owner and base go on record, and its
// worktree is locked, so that neither `git worktree prune` on the other machine nor `remove --force` can take it.
function hookOwner(moment) {
  const name = git(["symbolic-ref", "--short", "-q", "HEAD"]).out;
  if (!name || !myIds().length || records().get(name)?.owner) return;
  const log = git(["reflog", "show", "--date=unix", "--format=%gd %gs", name, "--"]).out.split("\n");
  const born = log.length === (moment === "commit" ? 2 : 1) && log.at(-1).match(/@\{(\d+)\} branch: Created from/);
  if (!born || (moment !== "commit" && Date.now() / 1000 - Number(born[1]) > 60)) return;
  const [main] = worktrees(), linked = main.path !== path.resolve(root);
  const from = linked ? main.branch : git(["rev-parse", "--abbrev-ref", "@{-1}"]).out;
  const base = records().get(from)?.base || from;
  if (!base || base === name || !tipOf(base)) return;
  const who = `${process.env.HC_TERMINAL_ID || "session"}@${os.hostname().split(".")[0]}`;
  git(["config", `branch.${name}.finishbase`, base]);
  git(["config", `branch.${name}.finishowner`, [who, ...myIds()].join(" ")]);
  if (linked) git(["worktree", "lock", "--reason", `${who} works here; ${CMD} ${name} cleans it up`, root]);
}

// reference-transaction: an agent may not move a base onto a recorded branch, nor delete a branch with work in it.
function guardRefs(input) {
  if (process.env.HERDR_FINISH) return;
  const { agent, command } = caller(), recs = records();
  if (!agent) return;
  // git reports these as deletions too: packing refs drops the loose copies, a rename drops the old name.
  const packing = !command || /\s(pack-refs|gc|maintenance)(\s|$)/.test(command);
  const renaming = /\sbranch\s(.*\s)?(-m|-M|--move)(\s|$)/.test(command);
  for (const [, next, ref] of input.split("\n").map((l) => l.split(" ")).filter((p) => p[2]?.startsWith("refs/heads/"))) {
    const name = ref.slice("refs/heads/".length), now = tipOf(name);
    if (/^0+$/.test(next)) {
      if (!now || packing || (renaming && (!recs.get(name)?.owner || isMine(recs.get(name))))) continue;
      if (recs.get(name)?.owner && !isMine(recs.get(name))) stop(`${name} belongs to ${ownerName(recs.get(name))}. Its own session cleans it up with: ${CMD} ${name}`);
      const elsewhere = must(["for-each-ref", "--format=%(refname)", "--contains", now, "refs/heads", "refs/remotes"]).split("\n").some((r) => r && r !== ref);
      if (!elsewhere) stop(`${name} has commits that are on no other branch. Finish it with ${CMD} ${name}, or leave it and name it in your report.`);
      continue;
    }
    for (const [branch, rec] of recs) {
      const tip = rec.base === name && tipOf(branch);
      if (!tip || (now && contains(now, tip)) || !contains(next, tip)) continue;
      // git has already put the merged files in place; take them back out and keep every other change that was there.
      // Not where conflicts were resolved and are now being committed: that work would be lost.
      const inTree = git(["symbolic-ref", "-q", "HEAD"]).out === ref;
      const resolved = git(["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok && !/^(merge|pull)/.test(process.env.GIT_REFLOG_ACTION || "");
      const undone = inTree && !resolved && git(["read-tree", "-m", "-u", next, now]).ok && (git(["merge", "--quit"]), true);
      stop(`${branch} goes into ${name} only through: ${CMD} ${branch}\n${isMine(rec) ? "It tests the merged result first, then merges and cleans up." : `It belongs to ${ownerName(rec)}, which has not finished it. Leave it, and name it in your report.`}${inTree && !undone ? "\nThis merge is still open here: git merge --abort" : ""}`);
    }
  }
}

function guardPush() {
  const { agent } = caller();
  if (agent) stop(`${agent} may not push. The user pushes by hand, from the host. Commit locally and say so in your report.`);
}

// Claude Code, end of a turn: committed work that was not brought home is pointed out once per state of the branch.
function hookStop(input) {
  let ev;
  try { ev = JSON.parse(input); } catch { return; }
  if (ev.stop_hook_active || ev.background_tasks?.some((t) => t.status === "running")) return;
  const wts = worktrees(), open = [];
  for (const [name, rec] of records()) {
    const tip = tipOf(name), wt = wts.find((w) => w.branch === name);
    if (!tip || !isMine(rec) || rec.asked === tip || contains(rec.base, tip) || (wt && (!fs.existsSync(wt.path) || leftovers(wt.path)))) continue;
    git(["config", `branch.${name}.finishasked`, tip]);
    open.push(name);
  }
  if (open.length) console.log(JSON.stringify({ decision: "block", reason: `You made ${open.join(", ")} and committed there, but did not bring it home. If the work is done, run in the background: ${CMD} ${open.join(" ")}. If it is not, say in your reply what is missing. Do not ask the user whether to merge or clean up.` }));
}

// ---- finish ----

// `node --test` loads this file as a reporter: one line for each failed test, for comparing runs.
export default async function* failures(events) {
  for await (const { type, data } of events) if (type === "test:fail") yield `${JSON.stringify([data.file || "", data.name])}\n`;
}

function runTests(dir, files, concurrency, log) {
  const out = path.join(path.dirname(dir), "failed.txt");
  fs.writeFileSync(out, "");
  const r = spawnSync(process.execPath, ["--test", `--test-concurrency=${concurrency}`, "--test-reporter=spec", "--test-reporter-destination=stdout",
    `--test-reporter=${pathToFileURL(SELF).href}`, `--test-reporter-destination=${out}`, ...files], { cwd: dir, env: cleanEnv(), stdio: ["ignore", log, log], timeout: 5_400_000 });
  const failed = new Map();
  for (const line of fs.readFileSync(out, "utf8").split("\n").filter(Boolean)) {
    const [file, name] = JSON.parse(line), rel = path.relative(dir, file).split(path.sep).join("/");
    failed.set(`${rel}: ${name.replaceAll(dir + path.sep, "")}`, rel);
  }
  if (r.status !== 0 && !failed.size) stop(`the test run did not finish (${r.error?.message || r.signal || `exit ${r.status}`})`);
  return failed;
}

// Tests `sha` in the clone. A failure counts if it is still there when its file runs alone and the base does not have it.
function check(clone, sha, baseTip, log) {
  for (const gate of GATES) {
    const r = spawnSync(process.execPath, [gate], { cwd: clone, encoding: "utf8", timeout: 300_000, env: cleanEnv() });
    if (r.status !== 0) stop(`${gate} fails on the merged result:\n${r.stdout}${r.stderr}`);
  }
  const files = fs.readdirSync(path.join(clone, "tests")).filter((f) => f.endsWith(".test.mjs")).map((f) => `tests/${f}`);
  const first = runTests(clone, files, 4, log);
  if (!first.size) return [`${files.length} test files passed`];
  const again = runTests(clone, [...new Set(first.values())], 1, log);
  const notes = [...first.keys()].filter((k) => !again.has(k)).map((k) => `failed once, passed alone: ${k}`);
  if (again.size) {
    must(["checkout", "-q", "--detach", baseTip], { dir: clone });
    const before = runTests(clone, [...new Set(again.values())].filter((f) => fs.existsSync(path.join(clone, f))), 1, log);
    const fresh = [...again.keys()].filter((k) => !before.has(k));
    if (fresh.length) stop(`the merged result fails ${fresh.length} test(s) that pass on the base:\n  ${fresh.join("\n  ")}`);
    notes.push(...[...again.keys()].map((k) => `fails on the base too, not from this merge: ${k}`));
  }
  return [`${files.length} test files run, nothing new fails`, ...notes];
}

// One finish at a time, on both machines: .git syncs, and so does this file.
function takeLock() {
  const file = path.resolve(root, must(["rev-parse", "--git-common-dir"]), "herdr-finish.lock"), host = os.hostname();
  for (let i = 0; i < 2; i++) {
    try { fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host }), { flag: "wx" }); return () => fs.rmSync(file, { force: true }); }
    catch (e) { if (e.code !== "EEXIST") throw e; }
    let held = {}, alive = true;
    try { held = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* being written */ }
    if (held.host === host) try { process.kill(held.pid, 0); } catch (e) { alive = e.code === "EPERM"; }
    if (alive) stop(`another finish is running (${held.host || "?"}, pid ${held.pid || "?"}). Try again when it is through. Its lock: ${file}`);
    fs.rmSync(file, { force: true });
  }
  stop("could not take the finish lock");
}

function finish(names) {
  const main = worktrees()[0].path;
  process.chdir(root = main); // the worktree we were called from may be about to go
  const hooksPath = git(["config", "core.hooksPath"]).out;
  const resolvedHooks = hooksPath ? path.resolve(main, hooksPath) : "";
  const hooksOk = !!resolvedHooks && fs.existsSync(resolvedHooks) && fs.statSync(resolvedHooks).isDirectory() && fs.existsSync(path.join(resolvedHooks, "pre-push"));
  if (!hooksOk && fs.existsSync(path.join(main, ".githooks"))) must(["config", "core.hooksPath", ".githooks"]);
  const recs = records(), wts = worktrees();
  const jobs = [...new Set(names)].map((name) => {
    const tip = tipOf(name) || stop(`there is no branch ${name}`), rec = recs.get(name), wt = wts.find((w) => w.branch === name);
    if (!isMine(rec)) stop(`${name} is not yours (${ownerName(rec)}). Leave it, and name it in your report.`);
    if (wt && !fs.existsSync(wt.path)) stop(`the worktree of ${name} is on the other machine: finish it there`);
    return { name, tip, base: rec.base, wt };
  });
  const ready = () => { for (const { name, tip, wt } of jobs) {
    if (tipOf(name) !== tip) stop(`${name} got new commits meanwhile. Run this again.`);
    const left = wt && leftovers(wt.path);
    if (left) stop(`${name} has uncommitted work in ${wt.path}:\n${left}\nCommit it, then run this again.`);
  } };
  const base = jobs[0].base;
  if (jobs.some((j) => j.base !== base)) stop(`these branches go to different bases: ${jobs.map((j) => `${j.name} -> ${j.base}`).join(", ")}`);
  ready();

  const unlock = takeLock(), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-finish-")));
  const logFile = path.join(os.tmpdir(), `${path.basename(tmp)}.log`), env = { HERDR_FINISH: "1" };
  try {
    // Merge and test in a clone. The base moves only once the exact commit it will get has passed.
    const clone = path.join(tmp, "merged"), baseTip = tipOf(base) || stop(`the base ${base} is gone`);
    must(["clone", "-q", "--no-checkout", main, clone]);
    for (const key of ["user.name", "user.email"]) { const v = git(["config", key]).out; if (v) must(["config", key, v], { dir: clone }); }
    must(["checkout", "-q", "--no-track", "-b", "finish-merged", baseTip], { dir: clone });
    for (const { name, tip } of jobs) {
      const r = git(["merge", "--no-edit", "-m", `Merge branch '${name}'`, tip], { dir: clone });
      if (!r.ok) stop(`${name} conflicts with ${base}. Nothing was changed. In its worktree: git merge ${base}, resolve, commit, run this again.\n${git(["diff", "--name-only", "--diff-filter=U"], { dir: clone }).out || r.err}`);
    }
    const sha = must(["rev-parse", "HEAD"], { dir: clone });
    let notes = ["already merged, nothing to test"];
    if (sha !== baseTip) {
      console.log(`Testing ${jobs.map((j) => j.name).join(", ")} merged into ${base} (${sha.slice(0, 7)}). Log: ${logFile}`);
      const log = fs.openSync(logFile, "a");
      try { notes = check(clone, sha, baseTip, log); } finally { fs.closeSync(log); }
      ready();
      if (tipOf(base) !== baseTip) stop(`${base} moved while the tests ran. Nothing was changed. Run this again.`);
      if (!worktrees().some((w) => w.branch === base) && jobs.some((j) => j.wt?.path === main)) must(["switch", "-q", base], { env });
      const at = worktrees().find((w) => w.branch === base)?.path;
      must(["fetch", "-q", clone, at ? "finish-merged" : `finish-merged:refs/heads/${base}`], { env });
      if (at) must(["merge", "-q", "--ff-only", sha], { dir: at, env });
      if (tipOf(base) !== sha) stop(`${base} did not reach the tested commit ${sha}`);
    }
    console.log(`Merged into ${base}: ${jobs.map((j) => j.name).join(", ")} (${sha.slice(0, 7)})\n  ${notes.join("\n  ")}`);

    const home = worktrees().find((w) => w.branch === base)?.path || main;
    for (const { name, tip, wt } of jobs) {
      const linked = wt && wt.path !== main;
      const ignored = linked ? must(["status", "--porcelain", "--ignored"], { dir: wt.path }).split("\n").filter((l) => l.startsWith("!! ")).map((l) => l.slice(3)) : [];
      if (linked) git(["worktree", "unlock", wt.path]);
      const gone = !linked || git(["worktree", "remove", wt.path]); // never --force
      if (gone !== true && !gone.ok) { console.log(`Kept ${name}: ${gone.err}`); continue; }
      git(["branch", "--unset-upstream", name]); // or -d would compare with the remote, which is never up to date here
      const del = contains(base, tip) ? git(["branch", "-d", name], { dir: home, env }) : { err: "not in the base" };
      console.log(del.ok ? `Removed ${name}${linked ? ` and ${wt.path}` : ""}${ignored.length ? `, with its ignored files: ${ignored.slice(0, 8).join(", ")}` : ""}` : `Kept ${name}: ${del.err}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    unlock();
  }
  list();
  console.log("Not pushed: the user does that on the host. Windows: waiting for the host's check.");
}

function list() {
  const recs = records(), wts = worktrees(), main = wts[0];
  const rows = must(["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n").filter((n) => n && !(n === main.branch && !recs.has(n))).map((name) => {
    const rec = recs.get(name), wt = wts.find((w) => w.branch === name), base = rec?.base || main.branch;
    const ahead = base && tipOf(base) ? git(["rev-list", "--count", `${base}..${name}`]).out : "?";
    const dirty = wt && fs.existsSync(wt.path) ? leftovers(wt.path).split("\n").filter(Boolean).length : 0;
    return `  ${name}: ${isMine(rec) ? "yours" : ownerName(rec)}, ${ahead} commit(s) not in ${base}, ${dirty} uncommitted file(s)${wt ? `, ${wt.path}` : ""}`;
  });
  console.log(rows.length ? `Still there:\n${rows.join("\n")}` : "No other branches.");
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF)) {
  const [cmd, ...rest] = process.argv.slice(2), stdin = () => fs.readFileSync(0, "utf8");
  try {
    root = git(["rev-parse", "--show-toplevel"]).out || stop("not in a git repository");
    if (cmd === "hook-owner") hookOwner(rest[0]);
    else if (cmd === "hook-refs") guardRefs(stdin());
    else if (cmd === "hook-push") guardPush();
    else if (cmd === "hook-stop") hookStop(stdin());
    else if (cmd) finish([cmd, ...rest]);
    else list();
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    console.error(`[finish-work] ${e.message}`);
    process.exitCode = 1;
  }
}
