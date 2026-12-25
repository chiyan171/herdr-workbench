// Real repositories in a throwaway folder, and git-diff/turns.mjs asked as the app asks it. For the tests of the turns.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";

const ENGINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/git-diff/turns.mjs");
export const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-turns-")));
after(() => { execFileSync("chmod", ["-R", "u+rwX", tmp]); fs.rmSync(tmp, { recursive: true, force: true }); });
export const posix = { skip: process.platform === "win32" && "needs POSIX names and modes" };
export const env = { ...process.env, LC_ALL: "C", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" };

export const sha = (b) => createHash("sha1").update(b).digest("hex");
export const run = (root, args, input) => execFileSync("git", args, { cwd: root, env: { ...env, BY_TEST: "1" }, input: input && Buffer.from(input), stdio: ["pipe", "pipe", "pipe"] }).toString("utf8").trim();

let count = 0;
export function repo(files = {}, { commit = true, dir } = {}) {
  const root = dir ?? path.join(tmp, `r${++count}`);
  fs.mkdirSync(root, { recursive: true });
  const r = {
    root,
    git: (...args) => run(root, args),
    at: (name) => path.join(root, name),
    put: (name, text, mode) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); if (mode) fs.chmodSync(path.join(root, name), mode); },
    text: (name) => { try { return fs.readFileSync(path.join(root, name), "utf8"); } catch { return null; } },
    store: () => path.resolve(root, run(root, ["rev-parse", "--absolute-git-dir"]), "herdr-turns"),
  };
  if (!dir) r.git("init", "-q", "-b", "main");
  for (const [name, text] of Object.entries(files)) r.put(name, text);
  if (commit && !dir) { r.git("add", "-A"); r.git("commit", "-q", "--allow-empty", "-m", "base"); }
  return r;
}

// Windows is played by a node that says it is on Windows.
const AS_WINDOWS = `data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" });')}`;
// One whose clock is `ms` ahead, and one on another computer: the number of its program means nothing here.
export const ahead = (ms) => `data:text/javascript,${encodeURIComponent(`const now = Date.now; Date.now = () => now() + ${ms};`)}`;
export const computer = (name) => `data:text/javascript,${encodeURIComponent(`import os from "node:os"; os.hostname = () => ${JSON.stringify(name)}; const pid = process.pid + 5000000; Object.defineProperty(process, "pid", { value: pid });`)}`;
export const DAY = 86400000;
export const tell = (command, data, { windows, more, load = [], cwd, child: started } = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, [...[...(windows ? [AS_WINDOWS] : []), ...load].flatMap((code) => ["--import", code]), ENGINE, command, JSON.stringify(data)], { cwd, env: { ...env, ...more } });
  started?.(child);
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  child.on("close", () => { try { resolve(JSON.parse(out)); } catch { resolve({ error: `${out}${err}` }); } });
});
export const ask = async (...a) => { const r = await tell(...a); assert.ok(!r.error, r.error); return r; };

export const begin = async (r, o = {}) => (await ask("start", { cwd: r.root, terminal: "t7", agent: "Claude Code", title: "a task", ...o.data }, o)).id;
export const finish = (r, id, o) => ask("end", { root: r.root, id }, o);
export const plan = (r, id, agents = [], o) => ask("plan", { root: r.root, id, agents }, o);
export const kept = async (r, o) => (await ask("list", { cwd: r.root }, o)).turns;
// The rows of the list that have a button, by the rule of git-diff/turns.js.
export const offered = async (r) => (await kept(r)).filter((t) => t.kind !== "damaged" && !t.begun && (!t.undone || t.news));
// Presses it and says yes, also when some files stay as they are.
export const press = async (r, id, o) => { const p = await plan(r, id, [], o); assert.equal(p.stop, false, JSON.stringify([p.refused, p.blocked])); return ask("back", { root: r.root, id, agents: [], sure: p.sure }, o); };
export async function takeBack(r, id, o) {
  const p = await plan(r, id, [], o);
  assert.deepEqual([p.refused, p.blocked], [null, []]);
  const done = await ask("back", { root: r.root, id, agents: [], sure: p.sure }, o);
  assert.deepEqual([done.left, done.files], [[], p.files.length], "every file was taken back");
  return { ...done, plan: p };
}
export async function turn(r, work, o) {
  const id = await begin(r, o);
  await work();
  return { id, ...await finish(r, id, o) };
}

// Every file of the checkout: its kind, who may read it and its bytes.
export function files(r) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(Buffer.from(dir), { withFileTypes: true, encoding: "buffer" })) {
      const full = Buffer.concat([Buffer.from(`${dir}/`), e.name]), key = full.toString("latin1").slice(r.root.length + 1);
      if (key === ".git") continue;
      if (e.isDirectory()) walk(full.toString());
      else if (e.isSymbolicLink()) out[key] = `link ${fs.readlinkSync(full)}`;
      else { const mode = fs.lstatSync(full).mode & 0o777; out[key] = `${mode.toString(8)} ${(mode & 0o400) ? sha(fs.readFileSync(full)) : "closed"}`; }
    }
  };
  walk(r.root);
  return out;
}

// Everything in `dir` was written `ms` ago.
export function age(dir, ms) {
  const at = new Date(Date.now() - ms);
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) age(path.join(dir, e.name), ms); else fs.utimesSync(path.join(dir, e.name), at, at);
}

// What the person has in Git: the index byte for byte, HEAD, branches, stashes, the status, and every file in .git but the snapshots.
export function theirs(r) {
  const dir = path.dirname(r.store()), all = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const full = path.join(d, e.name); if (e.name.startsWith("herdr-turns")) continue; if (e.isDirectory()) walk(full); else all[path.relative(dir, full)] = sha(fs.readFileSync(full)); } };
  walk(dir);
  return { all, status: run(r.root, ["--no-optional-locks", "status", "--porcelain=v2", "-z", "--ignored", "-uall", "--branch"]), stash: r.git("stash", "list"), refs: r.git("for-each-ref"), log: r.git("log", "--all", "--oneline") };
}
