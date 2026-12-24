// Search, replace and undo in the project, on real files with the real programs: ripgrep where
// this machine has it, the Python search used without ripgrep, and the Node one used on Windows.
// Each has to find the same, so a machine without ripgrep never changes other files than one with it.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const W = globalThis.__searchReplace = {};
const herdr = `const W = globalThis.__searchReplace, no = () => null;
  export const exec = (...a) => W.exec(...a), readTextFile = (...a) => W.read(...a), writeTextFile = (...a) => W.write(...a);
  export const home = () => W.tmp, appHome = () => W.tmp + "/app", window = () => ({ platform: "macos" }), shared = no, setShared = no;`;
registerHooks({ resolve: (spec, ctx, next) => (spec === "herdr" ? { url: `data:text/javascript,${encodeURIComponent(herdr)}`, shortCircuit: true } : next(spec, ctx)) });

const mods = "../overlay/mods";
const ops = await import(`${mods}/project-search/ops.js`);
const search = await import(`${mods}/project-search/search.js`);
const { runSearch } = await import(`${mods}/project-search/search-files.mjs`);

const posix = { skip: process.platform === "win32" && "POSIX sh scripts" };
W.tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-search-")));
after(() => fs.rmSync(W.tmp, { recursive: true, force: true }));

// The programs a machine without ripgrep has, and nothing else.
const bin = path.join(W.tmp, "bin");
fs.mkdirSync(bin);
const which = (name) => spawnSync("sh", ["-c", 'command -v "$1"', "sh", name], { encoding: "utf8" }).stdout.trim();
if (!posix.skip) for (const name of ["sh", "git", "python3", "awk", "cat", "head", "rm", "sed", "grep", "sort", "find", "mkdir", "shasum", "sha256sum", "cksum", "stat", "uname", "tr"]) {
  if (which(name)) fs.symlinkSync(which(name), path.join(bin, name));
}
const rg = which("rg");
const PATHS = { python: bin, ripgrep: rg.startsWith("/") ? `${bin}:${path.dirname(rg)}` : null };
W.exec = async (cmd, args = [], { cwd } = {}) => {
  const own = args.map((a) => a.replace('PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"', ""));
  const r = spawnSync(cmd, own, { cwd, encoding: "utf8", env: { PATH: W.path, HOME: W.tmp, TMPDIR: W.tmp, LANG: "en_US.UTF-8" }, maxBuffer: 64 << 20 });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};
W.read = async (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
W.write = async (file, text, expected) => {
  if (await W.read(file) !== expected) throw new Error("stale snapshot");
  fs.writeFileSync(file, text);
};

const O = { query: "", cs: false, word: false, regex: false, ignored: false, include: "", exclude: "", replacing: false, to: "" };
const engines = {
  python: (root, o) => { W.path = PATHS.python; return ops.find(root, null, o, null, ops.token()); },
  node: async (root, o) => {
    const PATH = process.env.PATH;
    process.env.PATH = bin;
    try { return search.parse(runSearch(root, search.MOST, 3000000, search.args(o)).stdout, search.plain(o)); }
    finally { process.env.PATH = PATH; }
  },
  ...(PATHS.ripgrep && { ripgrep: (root, o) => { W.path = PATHS.ripgrep; return ops.find(root, null, o, null, ops.token()); } }),
};
const each = (name, run) => { for (const [engine, find] of Object.entries(engines)) test(`${name} (${engine})`, posix, () => run((root, o) => find(root, { ...O, ...o }))); };
const plan = (found) => found.files.map((f) => ({ path: f.path, edits: f.matches }));
const paths = (found) => found.files.map((f) => f.path);

// A folder of its own with these files; `git: false`: not a repository.
let made = 0;
function project(files, { git = true } = {}) {
  const root = path.join(W.tmp, `p${++made}`, "project");
  fs.mkdirSync(root, { recursive: true });
  if (git) execFileSync("git", ["init", "-q"], { cwd: root });
  put(root, files);
  return root;
}
function put(root, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
}
const bytes = (file) => fs.readFileSync(file).toString("latin1");

for (const git of [true, false]) {
  each(`SR1: a replace never goes through a link out of the project, ${git ? "a repository" : "a plain folder"}`, async (find) => {
    const root = project({ "a.txt": "needle\n", "real/b.txt": "needle\n", "conf/c.txt": "needle\n" }, { git });
    const out = path.join(root, "../outside");
    put(out, { "file.txt": "needle\n", "dir/c.txt": "needle\n" });
    // `conf` is in git as a folder, and is a link to another one now: git still lists conf/c.txt.
    if (git) execFileSync("git", ["add", "-A"], { cwd: root });
    fs.rmSync(path.join(root, "conf"), { recursive: true });
    for (const [name, to] of [["conf", "../outside/dir"], ["out-dir", "../outside/dir"], ["out.txt", "../outside/file.txt"], ["in-dir", "real"], ["in.txt", "a.txt"], ["gone.txt", "nowhere"]]) {
      fs.symlinkSync(to, path.join(root, name));
    }

    const found = await find(root, { query: "needle", replacing: true, to: "PIN" });
    assert.deepEqual(paths(found), ["a.txt", "real/b.txt"], "each file once, by its own name");
    const done = await ops.replace(root, null, plan(found));
    assert.deepEqual(done.missed, []);
    assert.deepEqual(["a.txt", "real/b.txt"].map((f) => bytes(path.join(root, f))), ["PIN\n", "PIN\n"]);
    assert.deepEqual(["file.txt", "dir/c.txt"].map((f) => bytes(path.join(out, f))), ["needle\n", "needle\n"], "outside the project nothing changed");
    assert.equal(fs.readlinkSync(path.join(root, "in.txt")), "a.txt");
  });
}
