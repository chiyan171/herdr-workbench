// Search, replace, undo and Go to File in the project, on real files with the real programs: ripgrep where
// this machine has it, the Python search used without ripgrep, and the Node one used on Windows.
// Each has to find the same, so a machine without ripgrep never changes other files than one with it.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { dice } from "./fuzz-rng.mjs";

import { mulberry32 } from "./fuzz-rng.mjs";

const W = globalThis.__searchReplace = {};
// Every element and handle: any call on it gives itself back.
W.el = new Proxy(() => W.el, {
  get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : k === "when" ? (yes, then) => (yes ? then(W.el) : W.el) : W.el),
  apply: () => W.el,
});
W.Text = class {
  static new(o) { return Object.assign(new W.Text(), { text: o.value ?? "" }); }
  value() { return this.text; } set_value(text) { this.text = text; }
  on() {} focus() {} release() {} set_selected_range() {}
};
const head = "const W = globalThis.__searchReplace, no = () => null, el = W.el;";
const herdr = `${head}
  export const exec = (...a) => W.exec(...a), readTextFile = (...a) => W.read(...a), writeTextFile = (...a) => W.write(...a), notify = (n) => { W.said.push(n); };
  export const home = () => W.tmp, appHome = () => W.tmp + "/app", window = () => ({ platform: "macos" }), shared = (k) => W.app?.shared[k] ?? null, setShared = (k, v) => { if (W.app) W.app.shared[k] = v; }, props = () => W.props;
  export const spaces = () => W.app?.spaces ?? [], panes = () => W.app?.panes ?? [], terminals = () => [], keys = terminals, focused = () => W.app?.focused() ?? null, checking = () => false, layout = () => W.app?.layout ?? {}, settings = () => ({ zoom: 1 });
  export const theme = () => new Proxy({}, { get: () => "#808080" }), run = (...a) => W.app?.run(...a), openOverlay = no, closeOverlay = no, layoutOptions = () => ({}), nextCommand = () => W.app?.next() ?? new Promise(() => {}), hc = no;`;
const kit = `${head}
  export class View {}
  export { el as div, el as svg, el as image, el as v_flex, el as h_flex, el as v_virtual_list, el as Input, el as Scrollbar, el as VirtualListScrollHandle, el as ScrollHandle, el as Button };
  export const InputState = W.Text;`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve: (spec, ctx, next) => (spec === "herdr" ? url(herdr) : spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : next(spec, ctx)) });
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {} } });

const mods = "../overlay/mods";
const ops = await import(`${mods}/project-search/ops.js`);
const search = await import(`${mods}/project-search/search.js`);
const { default: ProjectSearch } = await import(`${mods}/project-search/main.js`);
const { default: Tabs } = await import(`${mods}/tabs-names/main.js`);
const { runSearch } = await import(`${mods}/project-search/search-files.mjs`);
const goTo = await import(`${mods}/go-to-file/ops.js`);
const match = await import(`${mods}/go-to-file/match.js`);
const { listProjectFiles } = await import(`${mods}/go-to-file/list-files.mjs`);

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
// Herdr's own `hc exec` to the machine "box", which is this one. While W.line is "bad", what happens
// goes by the file's name: "lost" ones are written but the answer never comes, "never" ones are not
// written, and of "half" ones only the start is.
fs.writeFileSync(path.join(bin, "hc"), `#!/bin/sh
while [ "$1" != -- ]; do shift; done; shift
gone() { echo '{"error":{"hint":"it may have happened there; check, then retry","kind":"unavailable","message":"lost the line to box during the call"}}' >&2; exit 5; }
[ "$LINE" = away ] && { echo 'box is unreachable' >&2; exit 5; }
case $LINE$5 in bad*never*) gone;; bad*half*) head -c 4 > "$5"; gone;; esac
"$@"; code=$?
case $LINE$5 in bad*lost*) gone;; esac
exit $code
`, { mode: 0o755 });
const rg = which("rg");
const PATHS = { python: bin, ripgrep: rg.startsWith("/") ? `${bin}:${path.dirname(rg)}` : null };
W.exec = async (cmd, args = [], { cwd } = {}) => {
  const own = args.map((a) => a.replace('PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"', ""));
  const r = spawnSync(cmd, own, { cwd, encoding: "utf8", env: { PATH: W.path, HOME: W.tmp, TMPDIR: W.tmp, LANG: W.lang ?? "en_US.UTF-8", LINE: W.line ?? "" }, maxBuffer: 64 << 20 });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};
W.read = async (file, { on } = {}) => {
  if (on && (W.line === "away" || W.down?.(path.basename(file)))) throw new Error("`herdr.readTextFile`: box is unreachable: cannot reach box");
  if (!fs.existsSync(file)) return null;
  if (fs.statSync(file).size > 1 << 20) throw new Error("`herdr.readTextFile`: Text file exceeds 1 MiB");
  return fs.readFileSync(file, "utf8");
};
W.write = async (file, text, expected) => {
  assert.ok(file.startsWith(W.tmp + path.sep), `${file} is not in the test's own folder`);
  if (await W.read(file) !== expected) throw new Error("stale snapshot");
  fs.writeFileSync(file, text);
};

const O = { query: "", cs: false, word: false, regex: false, ignored: false, include: "", exclude: "", replacing: false, to: "" };
const engines = {
  python: (root, o) => { W.path = PATHS.python; return ops.find(root, null, o, null, ops.token()); },
  node: async (root, o) => {
    const PATH = process.env.PATH;
    process.env.PATH = bin;
    try { return search.parse((await runSearch(root, search.MOST, 3000000, search.args(o))).stdout, search.plain(o)); }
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

const cx = {
  notify() {}, focus_handle: () => W.el, sleep: (ms) => new Promise((done) => { setTimeout(done, ms); }),
  timer: { after: (_ms, fn) => { setTimeout(() => fn(cx), 0); } }, spawn: (fn) => { Promise.resolve().then(() => fn(cx)); },
};
const until = async (done) => { for (let i = 0; i < 2000 && !done(); i++) await cx.sleep(5); assert.ok(done(), "in time"); };
// The panel over `root`, with `query` searched and `to` in the replace field.
async function panel(root, on, query, to) {
  W.path = PATHS.python; W.props = { root, on }; W.line = W.down = null;
  const p = new ProjectSearch();
  p.init({}, cx);
  p.opt.replacing = true; p.query.set_value(query); p.to.set_value(to);
  p.go(cx);
  await until(() => p.fresh());
  return p;
}
const act = async (p, what) => { W.said = []; what(); await until(() => !p.busy && p.fresh()); return W.said.map((n) => `${n.title} | ${n.body}`); };

test("SR2: over SSH, a file whose answer was lost is never called untouched, and Undo puts back all that was written", posix, async () => {
  const names = ["a.txt", "half.txt", "lost-1.txt", "lost-2.txt", "never-1.txt", "never-2.txt", "z.txt"];
  const root = project({ ...Object.fromEntries(names.map((n) => [n, `needle ${n}\r\nend`])), "other.txt": "nothing\r\n\0" });
  const all = () => Object.fromEntries([...names, "other.txt"].map((n) => [n, bytes(path.join(root, n))]));
  const before = all(), reads = {};
  const p = await panel(root, "box", "needle", "PIN");
  // The line is back in time to look at "-1" files after the write, and not for the others.
  W.line = "bad";
  W.down = (name) => { reads[name] = (reads[name] ?? 0) + 1; return reads[name] > 1 && /half|-2/.test(name); };
  const said = await act(p, () => p.replace(null, null, cx));

  assert.deepEqual(all(), { ...before, "a.txt": "PIN a.txt\r\nend", "half.txt": "PIN ", "lost-1.txt": "PIN lost-1.txt\r\nend", "lost-2.txt": "PIN lost-2.txt\r\nend", "z.txt": "PIN z.txt\r\nend" });
  assert.equal(said.length, 3, said.join("\n"));
  assert.match(said[0], /^Replaced 3 matches \| in 3 files$/, "read back, the first lost one is known to be written");
  assert.match(said[1], /^3 files may have been changed \| Undo replace puts back what was written · .*lost the line to box during the call/);
  assert.match(said[2], /^“never-1.txt” was left as it was \| It can't be written: lost the line to box during the call$/);

  // Undone while the machine is away: nothing is lost, it can be undone again.
  W.line = "away";
  const away = await act(p, () => p.command("undo", cx));
  assert.match(away.join("\n"), /^6 files may not be back \| Undo replace tries again · .*box is unreachable/);
  W.line = W.down = null;
  assert.deepEqual(await act(p, () => p.command("undo", cx)), ["Put 6 files back | as before the replace"]);
  assert.deepEqual(all(), before);
});

for (const on of [null, "box"]) {
  test(`SR3: one file that can't be written stops neither the others nor their undo, ${on ? "SSH" : "here"}`, { skip: posix.skip || process.getuid?.() === 0 && "root writes everywhere" }, async () => {
    const root = project({ "a.txt": "needle\n", "b.txt": "needle\n", "c.txt": "needle\n", "same.txt": "nothing\r\n" });
    const p = await panel(root, on, "needle", "PIN");
    fs.chmodSync(path.join(root, "b.txt"), 0o444);
    const said = await act(p, () => p.replace(null, null, cx));
    assert.equal(said.length, 2);
    assert.match(said[0], /^Replaced 2 matches \| in 2 files$/);
    assert.match(said[1], /^“b.txt” was left as it was \| It can't be written: .*denied/i);
    assert.deepEqual(["a.txt", "b.txt", "c.txt", "same.txt"].map((f) => bytes(path.join(root, f))), ["PIN\n", "needle\n", "PIN\n", "nothing\r\n"]);
    // Someone changed one of them since: it is theirs.
    fs.writeFileSync(path.join(root, "c.txt"), "PIN\nmore\n");
    assert.deepEqual(await act(p, () => p.command("undo", cx)), ["Put 1 file back | as before the replace", "“c.txt” was not put back | It changed since the replace"]);
    assert.deepEqual(["a.txt", "b.txt", "c.txt", "same.txt"].map((f) => bytes(path.join(root, f))), ["needle\n", "needle\n", "PIN\nmore\n", "nothing\r\n"]);
  });
}

test("SR4: over SSH, a file the replace made longer than Herdr reads is put back too", posix, async () => {
  const text = "needle\n".repeat(100) + "x".repeat((1 << 20) - 750) + "\n", root = project({ "big.txt": text });
  const p = await panel(root, "box", "needle", "PIN".repeat(20));
  await act(p, () => p.replace(null, null, cx));
  assert.ok(fs.statSync(path.join(root, "big.txt")).size > 1 << 20);
  assert.deepEqual(await act(p, () => p.command("undo", cx)), ["Put 1 file back | as before the replace"]);
  assert.equal(fs.readFileSync(path.join(root, "big.txt"), "utf8"), text);
});

const LINES = { "lf.txt": "one  \ntwo\t\n\nend ", "crlf.txt": "one  \r\ntwo\r\n\r\nend ", "other.txt": "a\fb  \nc\u2028d\n", "clean.txt": "x\r\ny\n\0" };
for (const [query, to, want] of [
  ["\\s+$", "", { "lf.txt": "one\ntwo\n\nend", "crlf.txt": "one\r\ntwo\r\n\r\nend", "other.txt": "a\fb\nc\u2028d\n" }],
  ["\\s", "_", { "lf.txt": "one__\ntwo_\n\nend_", "crlf.txt": "one__\r\ntwo\r\n\r\nend_", "other.txt": "a_b__\nc_d\n" }],
  ["^[oc]", "<", { "lf.txt": "<ne  \ntwo\t\n\nend ", "crlf.txt": "<ne  \r\ntwo\r\n\r\nend ", "other.txt": "a\fb  \n<\u2028d\n" }],
  ["[od]$", ">", { "crlf.txt": "one  \r\ntw>\r\n\r\nend ", "other.txt": "a\fb  \nc\u2028>\n" }],
  ["^two\\s*$", "2", { "lf.txt": "one  \n2\n\nend ", "crlf.txt": "one  \r\n2\r\n\r\nend " }],
  ["^.+$", "L", { "lf.txt": "L\nL\n\nL", "crlf.txt": "L\r\nL\r\n\r\nL", "other.txt": "L\nL\n" }],
  // Whoever names \r means it.
  ["\\r$", "", { "crlf.txt": "one  \ntwo\n\nend " }],
  ["^", "> ", {}], ["$", ";", {}], ["^\\s*$", "", {}],
]) {
  each(`SR5: a replace of ${query} works line by line and keeps every line end`, async (find) => {
    const root = project(LINES);
    await ops.replace(root, null, plan(await find(root, { query, regex: true, replacing: true, to })));
    assert.deepEqual(Object.fromEntries(Object.keys(LINES).map((f) => [f, fs.readFileSync(path.join(root, f), "utf8")])), { ...LINES, ...want });
  });
}

// Decomposed letters, as Finder writes them, too.
const SEEDS = [1, 2, 3, 4];
const rnd = (seed) => { const r = mulberry32(seed); const int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)]; return { r, int, pick, some: (n, f) => Array.from({ length: n }, (_, i) => f(i)) }; };
// What a name can be made of: letters git escapes, signs that mean something to a shell, a pattern or a filter, and line ends.
const LETTERS = ["a", "B", "z", "7", "中", "说", "é", "e\u0301", "😀", " ", "-", "_", ".", "'", '"', "\t", "\n", "\\", "$", "`", "[", "]", "*", "?", "{", "}", "(", ")", "+", "|", "^", "&", ";", ":", ",", "%", "#", "@", "!", "~", "="];
const oddName = ({ int, pick, some }) => { for (;;) { const n = some(1 + int(7), () => pick(LETTERS)).join(""); if (!/^\.*$/.test(n)) return n; } };
// The Mac's disk takes "É" and "e\u0301" for one name, in small or capital letters.
const fold = (p) => p.normalize("NFD").toLowerCase();
function oddTree(g, count, text) {
  const files = {}, taken = new Set(), dirs = ["", ...g.some(2, () => `${oddName(g)}d/`), `${oddName(g)}e/${oddName(g)}f/`];
  while (Object.keys(files).length < count) {
    const name = `${g.pick(dirs)}${oddName(g)}`;
    if (taken.has(fold(name))) continue;
    taken.add(fold(name)); files[name] = text(name);
  }
  return files;
}
const readAll = (root, files) => Object.fromEntries(Object.keys(files).map((f) => [f, fs.readFileSync(path.join(root, f), "utf8")]));

// Lines as people and programs write them; only these end a line: a line feed, with or without a CR before it.
const BITS = ["a", "b", "two", " ", "  ", "\t", "中", "é", "\f", "\v", "\u2028", "\u2029", "x1", "$", ";"];
const QUERIES = ["\\s+$", "\\s", "\\s+", "^\\s+", "^[ab]", "[ab1]$", "^.+$", ".", "two\\s*", "^two\\s*$", "(a|中)+", "\\S+\\s*$"];
for (const git of [true, false]) {
  each(`SR8: over random trees, a replace changes each line of the project's own files by itself, and nothing outside or twice, ${git ? "a repository" : "a plain folder"}`, async (find) => {
    for (const seed of SEEDS) {
      const g = rnd(seed * 2 + git), eol = () => g.pick(["\n", "\r\n"]);
      const text = () => g.some(g.int(6), () => g.some(g.int(5), () => g.pick(BITS)).join("") + eol()).join("") + g.pick(["", "end ", "a"]);
      const files = oddTree(g, 7, text), root = project({ ...files, "was/a folder.txt": "a b \n" }, { git });
      const out = path.join(root, "../outside"), outside = { "file.txt": "a two b \n", "deep/a folder.txt": "a two b \n" };
      put(out, outside);
      if (git) execFileSync("git", ["add", "-A"], { cwd: root });
      // A folder that git still lists files of is a link by now; and links to files and folders in and out of the project.
      fs.rmSync(path.join(root, "was"), { recursive: true });
      fs.symlinkSync("../outside/deep", path.join(root, "was"));
      const inside = Object.keys(files);
      for (const [i, target] of [g.pick(inside), path.dirname(g.pick(inside)), "../outside", "../outside/file.txt", "nowhere"].entries()) fs.symlinkSync(target === "." ? inside[0] : target, path.join(root, `link ${i}`));

      // Every query in turn, on the same files.
      for (const query of QUERIES.filter((_q, i) => i % SEEDS.length === seed - 1).slice(0, git ? 3 : 1)) {
        const rx = new RegExp(query, "gis"), to = g.pick(["", "_", "<中>"]);
        const want = Object.fromEntries(Object.entries(files).map(([f, t]) => [f, t.split("\n").map((line) => {
          const cr = line.endsWith("\r") ? "\r" : "";
          return line.slice(0, line.length - cr.length).replace(rx, (hit) => (hit ? to : hit)) + cr;
        }).join("\n")]));
        const at = `seed ${seed}, ${JSON.stringify(query)} -> ${JSON.stringify(to)}`;
        // The machine's language is not always set to UTF-8.
        W.lang = g.pick(["C", "en_US.ISO8859-1", "zh_CN.GB2312", "en_US.UTF-8"]);
        const found = await find(root, { query, regex: true, replacing: true, to }).finally(() => { W.lang = null; });
        assert.equal(found.error, undefined, at);
        assert.equal(new Set(paths(found).map(fold)).size, found.files.length, `${at}: a file is listed twice`);
        const done = await ops.replace(root, null, plan(found));
        assert.deepEqual(done.missed, [], at);
        assert.deepEqual(readAll(out, outside), outside, `${at}: a file outside the project changed`);
        assert.deepEqual(readAll(root, files), want, at);
        assert.deepEqual(paths(found).map(fold).sort(), inside.filter((f) => want[f] !== files[f]).map(fold).sort(), `${at}: the files found`);
        assert.equal((await ops.restore(null, done.changed)).restored, done.changed.length, at);
        assert.deepEqual(readAll(root, files), files, `${at}: put back`);
      }
    }
  });
}

test("SR9: over a line that drops at random, a file is only called untouched when it is, and Undo brings every byte back, however often it is cut off", posix, async () => {
  for (const seed of [1, 2]) {
    const g = rnd(seed), files = {};
    // What becomes of a write goes by the name (see `hc` above).
    const count = 4, FATES = ["ok", "lost", "never", "half"];
    for (let i = 0; i < count; i++) files[`${i < 3 ? FATES[i + 1] : g.pick(FATES)}-${i} ${oddName(g).replaceAll("\u0301", "")}.txt`] = `needle ${g.pick(BITS)}\r\nend ${i}`;
    const root = project(files), now = () => readAll(root, files);
    const found = await engines.python(root, { ...O, query: "needle", replacing: true, to: "PIN" });
    assert.equal(found.files.length, count, `seed ${seed}`);
    const reads = {};
    W.line = "bad";
    // Some can be read again after the write, and some can't.
    const blind = new Set(Object.keys(files).filter(() => g.int(2)));
    W.down = (name) => { reads[name] = (reads[name] ?? 0) + 1; return reads[name] > 1 && blind.has(name); };
    try {
      const done = await ops.replace(root, "box", plan(found)), disk = now();
      const told = { changed: done.changed.map((f) => f.path), unsure: done.unsure.map((f) => f.path), missed: done.missed.map((f) => f.path) };
      const at = `seed ${seed}: ${JSON.stringify(told)}`;
      assert.deepEqual(Object.values(told).flat().sort(), Object.keys(files).sort(), `${at}: each file is told of once`);
      for (const f of told.missed) assert.equal(disk[f], files[f], `${at}: ${f} was called untouched`);
      for (const f of told.changed) assert.equal(disk[f], files[f].replace("needle", "PIN"), `${at}: ${f} was called replaced`);
      for (const f of Object.keys(files)) if (disk[f] !== files[f]) assert.ok(!told.missed.includes(f), `${at}: ${f} was written`);

      // The undo is cut off as well, twice; what may not be back stays in what can be undone.
      let left = [...done.changed, ...done.unsure];
      const why = [...done.unsure, ...done.missed];
      for (const line of ["bad", "away"]) {
        W.line = line; for (const k of Object.keys(reads)) delete reads[k];
        const undo = await ops.restore("box", left);
        why.push(...undo.unsure, ...undo.missed);
        ({ left } = undo);
        const kept = now();
        for (const f of Object.keys(files)) if (kept[f] !== files[f]) assert.ok(left.some((x) => x.path === f), `${at}: ${f} is not back and can't be undone any more`);
      }
      for (const w of why) assert.doesNotMatch(w.why, /[{}]|"error"/, `seed ${seed}: the reason is raw JSON`);
      W.line = W.down = null;
      const undo = await ops.restore("box", left);
      assert.deepEqual([undo.missed, undo.unsure, undo.left], [[], [], []], at);
      assert.deepEqual(now(), files, `seed ${seed}: undone`);
    } finally { W.line = W.down = null; }
  }
});

test("SR10: over SSH, undo puts a file back whatever length the replace gave it", posix, async () => {
  for (const seed of [1, 2, 3]) {
    const g = rnd(seed), hits = 20 + g.int(200), to = "P".repeat(200 + g.int(3000));
    // Read whole before, more than Herdr reads in one go after (1 MiB).
    const grown = hits * (to.length - 6), size = Math.max(hits * 8, (1 << 20) - g.int(grown) - 1), text = `${"needle\n".repeat(hits)}${"x".repeat(size - hits * 7)}`;
    const root = project({ "big.txt": text }), at = `seed ${seed}: ${size} bytes, ${hits} times ${to.length} letters`;
    const done = await ops.replace(root, "box", plan(await engines.python(root, { ...O, query: "needle", replacing: true, to })));
    assert.equal(done.changed.length, 1, at);
    assert.ok(fs.statSync(path.join(root, "big.txt")).size > 1 << 20, at);
    const undo = await ops.restore("box", done.changed);
    assert.deepEqual([undo.restored, undo.missed], [1, []], at);
    assert.equal(fs.readFileSync(path.join(root, "big.txt"), "utf8") === text, true, at);
  }
});

test("SR11: the Node search names each file as ripgrep does, and only on Windows is a backslash a folder", posix, async () => {
  // A ripgrep that says what it is told to.
  const dir = path.join(W.tmp, "says"), said = path.join(dir, "said.ndjson"), was = [process.env.PATH, process.platform];
  fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, "rg"), `#!/bin/sh\n/bin/cat "${said}"\n`, { mode: 0o755 }); fs.symlinkSync("rg", path.join(dir, "rg.exe"));
  try {
    process.env.PATH = `${dir}:${was[0]}`;
    for (let seed = 1; seed <= 12; seed++) {
      const g = rnd(seed), win = seed % 3 === 0, sep = win ? "\\" : "/";
      // Windows allows none of these in a name.
      const part = () => { for (;;) { const n = oddName(g); if (!win || !/[\\*?":|<>\t\n]/.test(n)) return n; } };
      const names = [...new Set(g.some(6, () => g.some(1 + g.int(3), part).join("/")).concat(win ? [] : ["a\\b.txt"]))];
      fs.writeFileSync(said, `${names.map((n) => JSON.stringify({ type: "match", data: { path: { text: `.${sep}${n.split("/").join(sep)}` }, lines: { text: "needle\\ \n" }, line_number: 1, absolute_offset: 0, submatches: [{ match: { text: "needle" }, start: 0, end: 6 }] } })).join("\n")}\n{"data":{},"type":"summary"}\n`);
      Object.defineProperty(process, "platform", { value: win ? "win32" : was[1] });
      const got = search.parse((await runSearch(W.tmp, search.MOST, 3000000, search.args({ ...O, query: "needle" }))).stdout);
      assert.deepEqual(paths(got).sort(), names.sort(), `seed ${seed}, ${win ? "Windows" : "POSIX"}`);
      assert.ok(got.files.every((f) => f.matches[0].full === "needle\\ "), `seed ${seed}: the text of a line stays`);
    }
  } finally { process.env.PATH = was[0]; Object.defineProperty(process, "platform", { value: was[1] }); }
});

const NAMES = ["中文 说明.txt", "深/文件夹/笔记.md", 'say "hi".txt', "it's.txt", "tab\there.txt", "new\nline.txt", "back\\slash.txt", "-dash.txt", "--help", " lead.txt", "cafe\u0301.txt", "😀.txt", "$HOME `x`.txt", "[id]/*.txt"];
for (const git of [true, false]) {
  each(`SR6: a file is found, replaced in and put back whatever its name is, ${git ? "a repository" : "a plain folder"}`, async (find) => {
    const root = project(Object.fromEntries(NAMES.map((n) => [n, "needle 针\n"])), { git });
    // Half of them in git, half new.
    if (git) execFileSync("git", ["add", "--", ...NAMES.filter((_n, i) => i % 2)], { cwd: root });
    put(root, { "其他.txt": "nothing\n" });
    const now = () => Object.fromEntries([...NAMES, "其他.txt"].map((n) => [n, fs.readFileSync(path.join(root, n), "utf8")]));
    const before = now();

    const found = await find(root, { query: "needle", replacing: true, to: "PIN" });
    assert.deepEqual(paths(found).map((p) => p.normalize("NFD")).sort(), NAMES.map((n) => n.normalize("NFD")).sort());
    assert.equal(found.capped, false);
    for (const on of [null, "box"]) {
      const done = await ops.replace(root, on, plan(found));
      assert.deepEqual([done.missed, done.unsure], [[], []]);
      assert.deepEqual(now(), { ...Object.fromEntries(NAMES.map((n) => [n, "PIN 针\n"])), "其他.txt": "nothing\n" });
      assert.equal((await ops.restore(on, done.changed)).restored, NAMES.length);
      assert.deepEqual(now(), before);
    }
  });
}
test("SR7: Chinese names and text are found on a machine that is not set to UTF-8", posix, async () => {
  const root = project({ "中文.txt": "针 needle\n" });
  for (const LANG of ["C", "en_US.ISO8859-1", "zh_CN.GB2312"]) {
    W.lang = LANG;
    try { for (const query of ["needle", "针"]) assert.deepEqual(paths(await engines.python(root, { ...O, query })), ["中文.txt"], `${query}, ${LANG}`); }
    finally { W.lang = null; }
  }
});

const listers = { "no ripgrep": PATHS.python, ...(PATHS.ripgrep && { ripgrep: PATHS.ripgrep }) };
const same = (list) => list.map((p) => p.normalize("NFD")).sort();
for (const [lister, PATH] of Object.entries(listers)) for (const git of [true, false]) {
  test(`GF1: Go to File lists a file by its name, whatever that is, ${git ? "a repository" : "a plain folder"} (${lister})`, posix, async () => {
    const root = project({ ...Object.fromEntries(NAMES.map((n) => [n, "x"])), "sub/a.txt": "x", "z.txt": "x" }, { git });
    if (git) execFileSync("git", ["add", "--", ...NAMES.filter((_n, i) => i % 2)], { cwd: root });
    W.path = PATH;
    for (const cwd of git ? [root, path.join(root, "sub"), path.join(root, "深/文件夹")] : [root]) {
      const got = await goTo.list(cwd, null);
      assert.equal(got.root, root);
      assert.deepEqual(same(got.paths), same([...NAMES, "sub/a.txt", "z.txt"]));
      for (const p of got.paths) assert.ok(fs.existsSync(path.join(got.root, p)), JSON.stringify(p));
    }
    const got = await goTo.list(root, null), top = (typed) => got.paths[match.rank(match.index(got.paths), match.parse(typed).terms).rows[0]];
    assert.equal(top("中文"), "中文 说明.txt");
    assert.equal(top("笔记"), "深/文件夹/笔记.md");
    assert.equal(top('"hi"'), 'say "hi".txt');
  });
}
// In a project with more files than are listed, its machine looks for what is typed.
const TYPED = { "中文": ["中文 说明.txt"], "深/笔": ["深/文件夹/笔记.md"], 'y "h': ['say "hi".txt'], "k\\s": ["back\\slash.txt"], "[id]/*.t": ["[id]/*.txt"], "$home `x`": ["$HOME `x`.txt"], "a(b)|c+d?{2}^.txt": ["a(b)|c+d?{2}^.txt"], "a_b-c~d#e@f!g&h=i;j,k%l<m>n'o": ["a_b-c~d#e@f!g&h=i;j,k%l<m>n'o"], "z.t": ["z.txt"] };
for (const lister of [...Object.keys(listers), "node"]) {
  test(`GF2: Go to File finds what is typed in a project too big to list (${lister})`, posix, async () => {
    const root = project(Object.fromEntries([...NAMES, ...Object.values(TYPED).flat()].map((n) => [n, "x"])));
    W.path = listers[lister];
    for (const [typed, want] of Object.entries(TYPED)) {
      // ripgrep's answer has its backslashes turned there, as on Windows.
      if (lister === "node" && typed.includes("\\")) continue;
      const terms = match.parse(typed).terms, patterns = terms.map(match.pattern);
      const got = lister === "node" ? match.read(listProjectFiles(root, 100, 1e6, patterns), root) : await goTo.list(root, null, patterns);
      assert.deepEqual(got.paths, want, typed);
    }
  });
}

for (const lister of [...Object.keys(listers), "node"]) {
  test(`GF3: over random trees, Go to File lists each file once by its own name, and finds it by any of its letters in order (${lister})`, posix, async () => {
    for (const seed of SEEDS) {
      const g = rnd(seed), git = seed % 2 === 1, files = oddTree(g, 12, () => "x"), root = project(files, { git }), names = Object.keys(files);
      if (git) execFileSync("git", ["add", "--", ...names.filter((_n, i) => i % 2)], { cwd: root });
      W.path = listers[lister];
      // The Node program is asked on Windows, where no name has a line feed or a backslash.
      const fits = (p) => lister !== "node" || !/[\n\\]/.test(p);
      const run = async (patterns) => (lister === "node" ? match.read(listProjectFiles(root, 100, 1e6, patterns), root) : goTo.list(root, null, patterns));
      const got = await run([]);
      if (names.every(fits)) assert.deepEqual(same(got.paths), same(names), `seed ${seed}`);
      else for (const n of names.filter(fits)) assert.ok(same(got.paths).includes(n.normalize("NFD")), `seed ${seed}: ${JSON.stringify(n)}`);
      if (lister !== "node") for (const p of got.paths) assert.ok(fs.existsSync(path.join(root, p)), `seed ${seed}: ${JSON.stringify(p)} is not there`);
      for (let i = 0; i < 5; i++) {
        // Some letters of a name as typed: none of them a space, which parts two words.
        const goal = g.pick(got.paths.filter(fits)), typed = [...goal.toLowerCase()].filter((c) => /[^\s:]/.test(c) && g.int(2)).slice(0, 8).join("") || "a";
        const terms = match.parse(typed).terms;
        const has = (p) => terms.every((t) => { let at = 0; const s = `./${p}`.toLowerCase(); return [...t].every((c) => { const k = s.indexOf(c, at); at = k + c.length; return k >= 0; }); });
        const hits = (await run(terms.map(match.pattern))).paths;
        assert.deepEqual(same(hits), same(got.paths.filter(has)), `seed ${seed}: typed ${JSON.stringify(typed)}`);
      }
    }
  });
}

// The app's own layout, with the real tab bar, which owns the right dock, and the real copy of
// Search that takes its commands. A command runs to its end, then the tab bar draws.
const LAYOUT = new URL("../overlay/layouts/herdr-powertools.json", import.meta.url);
function appWith(tabs, active) {
  const find = (node, id) => (node?.id === id ? node : (node?.children ?? []).map((c) => find(c, id)).find(Boolean));
  const app = W.app = { shared: {}, waiting: {}, queue: [], ran: 0, layout: JSON.parse(fs.readFileSync(LAYOUT, "utf8")) };
  app.panes = tabs.map(([tab, mod]) => ({ pane: `p-${tab}`, tab, mod, terminal: mod ? null : `t-${tab}`, cwd: "/w" }));
  app.spaces = [{ id: "s1", name: "s", active: true, machine: null, folder: "/w", tabs: tabs.map(([id]) => ({ id, name: id, active: id === active })) }];
  app.tab = () => app.spaces[0].tabs.find((t) => t.active).id;
  app.focused = () => ({ space: "s1", tab: app.tab(), pane: `p-${app.tab()}`, cwd: "/w" });
  app.run = (name, args) => { app.queue.push([name, args]); };
  app.next = () => new Promise((resolve) => { app.waiting[app.mod] = resolve; });
  const cx = { notify() {}, focus_handle: () => W.el, listener: (f) => f, spawn: (f) => { f(cx); }, sleep: (ms) => new Promise((r) => setTimeout(r, ms ? 5 : 0)), timer: { after() {}, every() {} } };
  const start = (mod, view, props) => { app.mod = mod; W.props = props; view.init(props, cx); return view; };
  const bar = start("tabs-names", new Tabs(), {});
  start("project-search", new ProjectSearch(), find(app.layout, "search-keys").content.props);
  app.dock = () => { const panel = find(app.layout, "panel"); return panel.hidden ? null : find(panel, "panel-body").active; };
  app.wide = () => { const panel = find(app.layout, "wide-files-panel"); return panel.hidden ? null : find(panel, "wide-files-body").active; };
  app.act = async (name) => {
    app.run(name);
    for (let quiet = 0; quiet < 3; quiet++) {
      bar.render(cx);
      while (app.queue.length) {
        quiet = 0;
        assert.ok(++app.ran < 200, "the commands go round in circles");
        const [cmd, args] = app.queue.shift();
        if (cmd === "layout.select") find(app.layout, args.stack).active = args.child;
        else if (cmd === "layout.show" || cmd === "layout.hide") find(app.layout, args.id).hidden = cmd === "layout.hide";
        else if (cmd === "tab.select") for (const t of app.spaces[0].tabs) t.active = t.id === args.id;
        else { const [mod, command] = cmd.split("."); app.mod = mod; app.waiting[mod]?.(command); }
        await cx.sleep(1);
        bar.render(cx);
      }
      await cx.sleep(1);
    }
    return app.dock();
  };
  return app;
}
for (const command of ["project-search.toggle", "project-search.open"]) {
  test(`SD1: ${command} shows Search in the right dock and it stays`, async () => {
    let app = appWith([["term", null]], "term");
    try {
      assert.equal(app.dock(), null);
      assert.equal(await app.act(command), "search", "with the dock closed");
      assert.ok(app.shared["project-search.ask"], "it takes the keyboard");

      app = appWith([["term", null]], "term");
      assert.equal(await app.act("tabs-names.toggle-files"), "files");
      assert.equal(await app.act(command), "search", "with Files in the dock");
      assert.equal(await app.act("tabs-names.toggle-dock"), null);
      assert.equal(await app.act("tabs-names.toggle-dock"), "search", "hidden and shown again, the dock still has it");
      assert.equal(await app.act("tabs-names.toggle-git"), "changes");
      assert.equal(await app.act(command), "search", "with Git in the dock");
      assert.equal(await app.act("tabs-names.toggle-files"), null, "the Files button closes the panel that Search shares with it");
    } finally { W.app = null; }
  });
}
test("SD2: the key goes back to Files, and Search leaves a wide tab that covers the dock", async () => {
  let app = appWith([["term", null]], "term");
  try {
    await app.act("project-search.toggle");
    assert.equal(await app.act("project-search.toggle"), "files");
    assert.equal(await app.act("project-search.toggle"), "search");

    app = appWith([["term", null], ["git", "git-panel"]], "git");
    assert.equal(await app.act("project-search.toggle"), "search");
    assert.equal(app.tab(), "term");

    app = appWith([["git", "git-panel"]], "git");
    await app.act("project-search.open");

    // The wide Files tab has a Search of its own.
    app = appWith([["term", null], ["files", "file-editor"]], "files");
    app.shared["file-editor.wideTree"] = { s1: true };
    assert.deepEqual([await app.act("project-search.toggle"), app.wide(), app.tab()], [null, "wide-search", "files"]);
    assert.deepEqual([await app.act("project-search.toggle"), app.wide(), app.tab()], [null, "wide-files", "files"]);
  } finally { W.app = null; }
});

test("SD3: whatever was opened, hidden and shown before, Search asked for is Search shown, beside a terminal or in the wide Files tab", async () => {
  const STEPS = ["tabs-names.toggle-files", "tabs-names.toggle-dock", "tabs-names.toggle-git", "project-search.toggle", "project-search.open"];
  try {
    for (const [seed, wide] of [null, "git-panel", "session-manager", "prompt-manager", "scheduler", "file-editor"].entries()) {
      const g = rnd(seed);
      const app = appWith([["term", null], ...(wide ? [["wide", wide]] : [])], wide ? "wide" : "term"), did = [];
      if (wide === "file-editor") app.shared["file-editor.wideTree"] = { s1: true };
      const shown = () => (app.tab() === "wide" && wide === "file-editor" ? app.wide() === "wide-search" : app.dock() === "search" && app.tab() === "term");
      for (let i = 0; i < 4; i++) {
        const step = i === 1 ? "project-search.open" : i === 2 ? "project-search.toggle" : g.pick(STEPS), before = shown();
        did.push(step); await app.act(step);
        const at = `seed ${seed}, a ${wide ?? "terminal"} tab, ${did.join(", ")}: dock ${app.dock()}, tab ${app.tab()}, wide ${app.wide()}`;
        if (step === "project-search.open") assert.ok(shown(), `${at}: Search is not shown`);
        if (step === "project-search.toggle") assert.equal(shown(), !before, at);
        if (step.startsWith("project-search.") && !shown()) assert.equal(app.tab() === "wide" && wide === "file-editor" ? app.wide() : app.dock(), app.tab() === "wide" && wide === "file-editor" ? "wide-files" : "files", `${at}: it goes back to Files`);
        // Hidden and shown again, the dock has what it had.
        const had = app.dock();
        if (i > 1 && app.tab() === "term" && had) {
          await app.act("tabs-names.toggle-dock"); await app.act("tabs-names.toggle-dock");
          assert.equal(app.dock(), had, `${at}: hidden and shown again`);
        }
      }
    }
  } finally { W.app = null; }
});

// What a script prints to a reader that begins late, so the pipe is full by then.
async function readLate(script, args) {
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "../overlay/mods", script), ...args], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((r) => setTimeout(r, 700));
  let out = "";
  for await (const piece of child.stdout.setEncoding("utf8")) out += piece;
  return out;
}

test("SR-PIPE: an answer longer than a pipe holds arrives whole, whatever its length", async () => {
  const d = dice(20270901), sizes = Array.from({ length: 6 }, () => 300000 + d.int(900000)); // more than the pipe and the reader hold, so that it still writes when the reading begins
  const root = project(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${i}.txt`, `needle ${"x".repeat(1000 + d.int(1500))}\n`])));
  const found = search.parse(await readLate("project-search/search-files.mjs", [root, "2000", "3000000", ...search.args({ ...O, query: "needle" })]), true);
  assert.equal(found.count, 300);
  const text = (i) => "é".repeat(sizes[i] >> 1), server = http.createServer((q, res) => res.end(text(Number(q.url.slice(1))))).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const got = await Promise.all(sizes.map((_, i) => readLate("file-editor/win-loopback-rpc.mjs", [JSON.stringify({ port: server.address().port, path: `/${i}` })])));
    for (const [i, out] of got.entries()) assert.ok(out.endsWith("}") && JSON.parse(out).text === text(i), `seed 20270901: ${sizes[i]} bytes came as ${out.length}`);
  } finally { server.close(); }
});

test("SR-SLOW: where opening a file takes long, many are opened at once, never too many, and the answer is the same", posix, async () => {
  const real = fs.promises.readFile;
  for (let seed = 20270910; seed < 20270916; seed++) {
    const d = dice(seed), n = 40 + d.int(80), root = project(Object.fromEntries(Array.from({ length: n }, (_, i) => [`d${d.int(3)}/f${i}.txt`, d.chance(0.7) ? `needle ${i}\n` : "hay\n"])), { git: d.chance(0.5) });
    const quick = await engines.node(root, { ...O, query: "needle" });
    let open = 0, most = 0;
    fs.promises.readFile = async (...a) => { most = Math.max(most, ++open); await new Promise((r) => setTimeout(r, d.int(12))); try { return await real(...a); } finally { open--; } };
    try { assert.deepEqual(await engines.node(root, { ...O, query: "needle" }), quick, `seed ${seed}`); } finally { fs.promises.readFile = real; }
    assert.ok(most >= 16 && most <= 64, `seed ${seed}: ${most} of ${n} files open at once`);
  }
});
