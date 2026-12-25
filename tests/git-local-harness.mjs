// Real repositories, the real Git views on them, and what plain `git` says of the same. For git-local and git-view.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after } from "node:test";
import { cx, GitPanel, gitEnv, settle, tmp, W } from "./forge-harness.mjs";
import { mulberry32 } from "./fuzz-rng.mjs";
export * from "./forge-harness.mjs";

// The program itself, not the one in front of it that looks for it: half the time on a Mac.
gitEnv.PATH = `${execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim()}${path.delimiter}${gitEnv.PATH}`;

after(() => { W.over = true; }); // a view that a failed test left open would keep the process alive

globalThis.window = { paint_path: () => W.el() }; // the lines of the graph

export const dice = (seed) => { const next = mulberry32(seed), n = (most) => Math.floor(next() * most); return { next, n, one: (list) => list[n(list.length)], chance: (p) => next() < p }; };
let made = 0;
// A repository with `commits` commits in it, made without a checkout: fast, and each second has one commit.
export function repo(commits = 3, say = () => "c") {
  const root = path.join(tmp, `local${++made}`);
  const ask = (...args) => execFileSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], input: "", maxBuffer: 1 << 26 }).trimEnd();
  fs.mkdirSync(root);
  ask("init", "-q", "-b", "main");
  let at = 1700000000;
  const stream = Array.from({ length: commits }, (_, i) => `commit refs/heads/main\ncommitter a <a@b> ${at++} +0000\ndata <<.\n${say(i)} ${i}\n.\nM 100644 inline base.txt\ndata <<.\n${root} ${i}\n.\n${i ? "" : "M 100644 inline in/side.txt\ndata 2\n1\n"}\n`).join("");
  if (commits) { execFileSync("git", ["fast-import", "--quiet"], { cwd: root, env: gitEnv, input: stream }); ask("reset", "-q", "--hard"); }
  const put = (name, text) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); };
  const commit = (message) => execFileSync("git", ["commit", "-q", "--allow-empty", "-m", message], { cwd: root, env: { ...gitEnv, GIT_AUTHOR_DATE: `${at} +0000`, GIT_COMMITTER_DATE: `${at++} +0000` } });
  return { root, git: ask, put, commit };
}
// Spaces of Herdr, each on a folder of a machine; the first is shown.
export function spaces(...places) {
  W.reset(); W.programs = ["sh", "env"];
  W.spaces = places.map(([folder, machine = null], i) => ({ id: `s${i}`, folder, machine, active: i === 0, tabs: [{ id: `s${i}t`, active: true }] }));
}
export const go = (i) => { for (const [k, s] of W.spaces.entries()) s.active = k === i; };
export async function panel() {
  const p = new GitPanel();
  p.init({}, cx); await settle();
  return p;
}
export const read = async (p) => { p.stale = true; p.refresh(cx); await settle(); };
export const lines = (text) => text.split(/[\n\0]/).filter(Boolean);
export const sorted = (list) => [...list].sort();
// What Git says of a repository, and what a panel shows of it, in the same words.
export async function truth(r, most = 200) {
  const ask = (...args) => new Promise((ok, no) => execFile("git", args, { cwd: r.root, env: gitEnv, maxBuffer: 1 << 26 }, (e, out) => (e ? no(e) : ok(out))));
  const [refs, head, status, log, stashes, trees] = await Promise.all([
    ask("for-each-ref", "--format=%(refname:lstrip=1) %(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end) %(upstream:lstrip=1) %(upstream:track)", "refs/heads", "refs/remotes", "refs/tags"),
    ask("rev-parse", "HEAD", "--abbrev-ref", "HEAD").catch(() => ""), ask("status", "--porcelain=v1", "-z", "-uall", "--no-renames"),
    ask("rev-list", "--date-order", `-n${most}`, "HEAD", "--branches", "--tags", "--remotes").catch(() => ""), ask("stash", "list", "--format=%H"), ask("worktree", "list", "--porcelain"),
  ]);
  const of = { heads: [], remotes: [], tags: [] }, pills = [], [sha, branch = "main"] = lines(head), all = lines(refs).map((l) => l.split(" "));
  // A branch and the branch of a remote that it follows are one mark when they are at the same commit.
  const one = new Set(all.filter(([, , up, track]) => up && !track).map(([, , up]) => up));
  for (const [ref, at, up, track] of all) {
    const [kind, ...rest] = ref.split("/"), name = rest.join("/");
    of[kind].push(`${name} ${at}`);
    if (!one.has(ref)) pills.push(`${{ heads: "head", remotes: "remote", tags: "tag" }[kind]} ${name} ${at}${up && !track ? " synced" : ""}`);
  }
  if (branch === "HEAD") pills.push(`detached HEAD ${sha}`);
  const files = lines(status), staged = files.filter((l) => /^[^ ?]/.test(l)), unstaged = files.filter((l) => /^(.[^ ]|\?)/.test(l));
  return {
    root: r.root, branch: branch === "HEAD" ? null : branch, staged: sorted(staged.map((l) => l.slice(3))), unstaged: sorted(unstaged.map((l) => l.slice(3))),
    commits: [...(files.length && sha ? ["WORK"] : []), ...lines(log)], heads: sorted(of.heads), remotes: sorted(of.remotes), tags: sorted(of.tags), rows: sorted(of.tags), pills: sorted(pills),
    stashes: lines(stashes), worktrees: sorted(lines(trees).filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9))), current: [r.root],
  };
}
export function shown(p) {
  const refs = (list) => sorted(list.map((x) => `${x.name} ${x.sha}`)), pills = [];
  for (const [sha, list] of p.pills) for (const x of list) pills.push(`${x.kind} ${x.name} ${sha}${x.synced ? " synced" : ""}`);
  return {
    root: p.root, branch: p.status.branch || null, staged: sorted(p.stagedSet), unstaged: sorted(p.unstagedSet), commits: p.commits.map((c) => c.sha),
    heads: refs(p.heads), remotes: refs(p.remotes), tags: refs(p.tags), rows: refs(p.getRefPlan().rows.filter((x) => x.type === "tag").map((x) => x.item)), pills: sorted(pills),
    stashes: p.stashes.map((s) => s.sha), worktrees: sorted(p.worktrees.map((w) => w.path)), current: p.worktrees.filter((w) => w.isCurrent).map((w) => w.path),
  };
}

// Git with one command that fails, as on a full or broken disk, or that does something else first.
export const git = path.join(gitEnv.PATH.split(path.delimiter)[0], "git"), broken = path.join(tmp, "broken");
export function breaks(what, how = `echo "fatal: detected dubious ownership" >&2; exit 128`) {
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(broken, "git"), `#!/bin/sh\ncase " $* " in *" ${what} "*) ${how};; esac\nexec '${git}' "$@"\n`, { mode: 0o755 });
  const was = gitEnv.PATH;
  gitEnv.PATH = `${broken}${path.delimiter}${was}`;
  return () => { gitEnv.PATH = was; };
}
