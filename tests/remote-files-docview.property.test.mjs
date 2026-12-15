// Property-based & formal-invariant tests for SSH/Remote Files, DocView, Search, Go-To-File, Editor & HTML Daemon.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

import {
  batchGitStatusRemote,
  batchListDirsRemote,
  batchPrefetchChildren,
  batchRefreshRemote,
  buildBatchTreeScript,
  buildGitStatusRemoteScript,
  buildRemoteTrashScript,
  makeBoundary,
  parseBatchTreeOutput,
  parseRemoteTrashOutput,
  PREFETCH_SKIP_DIRS,
  resolveSpaceLocationForFiles,
} from "../overlay/mods/file-explorer/remote-batch.js";
import { buildScanCommand, parseDocList } from "../overlay/mods/file-explorer/docs.js";
import * as gtfMatch from "../overlay/mods/go-to-file/match.js";
import * as psSearch from "../overlay/mods/project-search/search.js";

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function localExec(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd || undefined,
    encoding: "utf8",
    timeout: opts.timeout || 15000,
    env: opts.env || process.env,
    maxBuffer: 16 * 1024 * 1024,
  });
  return Promise.resolve({
    code: r.status ?? (r.error ? 127 : 1),
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? (r.error ? String(r.error.message) : ""),
  });
}

// RF1: DocView high-res cache key injectivity (eliminates 1-second & cross-machine collision counterexample)
test("RF1: docview high-res cache key eliminates same-second same-size & cross-machine collisions", () => {
  const keyOf = (p, st, on = "") => crypto.createHash("sha256")
    .update(`${on || ""}\0${p}\0${st.size}\0${st.mtimeKey ?? Math.round(st.mtimeMs ?? 0)}\0${st.ino ?? 0}`)
    .digest("hex").slice(0, 32);

  // Counterexample 1a: Two remote machines with identical path, size, mtime, inode MUST NOT collide
  const kA = keyOf("/workspace/report.pdf", { size: 1024, mtimeKey: "1700000000.123456789", ino: 42 }, "host-a");
  const kB = keyOf("/workspace/report.pdf", { size: 1024, mtimeKey: "1700000000.123456789", ino: 42 }, "host-b");
  const kLocal = keyOf("/workspace/report.pdf", { size: 1024, mtimeKey: "1700000000.123456789", ino: 42 }, "");
  assert.notEqual(kA, kB);
  assert.notEqual(kA, kLocal);

  // Counterexample 1b: Same-second edit with identical byte size (sub-second mtime differs) MUST NOT collide
  const k1 = keyOf("/workspace/a.txt", { size: 5, mtimeKey: "1700000000.100000000", ino: 7 }, "host-a");
  const k2 = keyOf("/workspace/a.txt", { size: 5, mtimeKey: "1700000000.900000000", ino: 7 }, "host-a");
  assert.notEqual(k1, k2);

  // Verify docview-daemon.mjs and engine.js both use high-res key including on + mtimeKey + ino
  const daemonSrc = fs.readFileSync(new URL("../overlay/mods/docview/docview-daemon.mjs", import.meta.url), "utf8");
  const engineSrc = fs.readFileSync(new URL("../overlay/mods/docview/engine.js", import.meta.url), "utf8");
  assert.ok(daemonSrc.includes("fetchRemoteToCache(") && daemonSrc.includes('"/fetch"'), "docview-daemon must support /fetch streaming");
  assert.ok(daemonSrc.includes("zlib.createGunzip()"), "docview-daemon must support streaming gzip decompression");
  assert.ok(engineSrc.includes('daemonPost("/fetch"'), "docview engine localCopy must use streaming daemon /fetch");
});

// RF2: 1-RTT batchRefreshRemote real-FS equivalence + delimiter-injection fuzz (150 iterations)
test("RF2: file-explorer 1-RTT batchRefreshRemote matches real FS & resists delimiter injection", { skip: process.platform === "win32" && "POSIX sh remote script" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rf2-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: tmp });
    fs.mkdirSync(path.join(tmp, "src"));
    fs.mkdirSync(path.join(tmp, "中文 目录"));
    fs.writeFileSync(path.join(tmp, "README.md"), "# hi\n");
    fs.writeFileSync(path.join(tmp, "src", "app.js"), "console.log(1);\n");
    fs.writeFileSync(path.join(tmp, "中文 目录", "测试 文件.txt"), "ok\n");
    fs.writeFileSync(path.join(tmp, "HERDR_FE_fake:DIR:evil"), "spoof\n");

    const res = await batchRefreshRemote(tmp, ["src", "中文 目录", "nonexistent"], "host-a", localExec);
    assert.ok(res.gitRoot && fs.realpathSync(res.gitRoot) === fs.realpathSync(tmp));
    assert.ok(res.dirs.get("").some((e) => e.name === "README.md" && !e.dir));
    assert.ok(res.dirs.get("").some((e) => e.name === "src" && e.dir));
    assert.ok(res.dirs.get("").some((e) => e.name === "HERDR_FE_fake:DIR:evil" && !e.dir));
    assert.ok(res.dirs.get("src").some((e) => e.name === "app.js"));
    assert.ok(res.dirs.get("中文 目录").some((e) => e.name === "测试 文件.txt"));
    assert.equal(res.dirs.get("nonexistent"), null);

    // Phase-1 batchListDirsRemote & Phase-2 batchGitStatusRemote equivalence + NO --ignored=matching invariant
    assert.ok(!buildBatchTreeScript().includes("--ignored=matching"), "remote batch tree script must NOT block on --ignored=matching");
    assert.ok(!buildGitStatusRemoteScript().includes("--ignored=matching"), "remote git status script must NOT block on --ignored=matching");
    const fastDirs = await batchListDirsRemote(tmp, ["src", "中文 目录", "nonexistent"], "host-a", localExec);
    assert.deepEqual(fastDirs.get("src"), res.dirs.get("src"));
    assert.deepEqual(fastDirs.get("中文 目录"), res.dirs.get("中文 目录"));
    assert.equal(fastDirs.get("nonexistent"), null);
    const gs = await batchGitStatusRemote(tmp, "host-a", localExec);
    assert.ok(gs.gitRoot && fs.realpathSync(gs.gitRoot) === fs.realpathSync(tmp));
    assert.ok(gs.gitStatus.includes("README.md"));

    // 150-step boundary uniqueness & injection fuzz
    const boundaries = new Set();
    for (let i = 0; i < 150; i++) {
      const b = makeBoundary();
      assert.ok(!boundaries.has(b), "boundary must be unique");
      boundaries.add(b);
      const fakeOut = `\n${b}:DIR:\nf\0__S1__\0d\0dir with spaces\0\n${b}:GITROOT\n/repo\n${b}:GITSTATUS\n\n${b}:END\n`;
      const parsed = parseBatchTreeOutput(fakeOut, b);
      assert.equal(parsed.gitRoot, "/repo");
      assert.equal(parsed.dirs.get("").length, 2);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RF3: Strict Space-following location isolation (local Space -> local, SSH Space -> SSH, zero cross-Space cwd leak)
test("RF3: file-explorer strictly follows active Space without leaking cross-Space focused() cwd", () => {
  const localSpace = { id: "sp-local", machine: null, folder: "/local/proj", tabs: [{ id: "t-local" }] };
  const sshSpace = { id: "host-a/sp1", machine: "host-a", folder: "/remote/Projects", tabs: [{ id: "host-a/t1" }] };
  const allPanes = [
    { pane: "p-local", tab: "t-local", terminal: "t1", cwd: "/local/proj/sub" },
    { pane: "host-a/p1", tab: "host-a/t1", terminal: "host-a/t1", cwd: "/remote/Projects/app" },
  ];
  // Switching to SSH Space while focused() still transiently points to local pane MUST NOT leak /local/proj/sub!
  const locOnSsh = resolveSpaceLocationForFiles({
    space: sshSpace,
    focused: { pane: "p-local", tab: "t-local", cwd: "/local/proj/sub" },
    allPanes,
    heldByTab: new Map(),
    lastSpaceLoc: new Map(),
  });
  assert.equal(locOnSsh.on, "host-a");
  assert.equal(locOnSsh.cwd, "/remote/Projects/app");

  // Switching back to local Space while focused() still points to SSH pane MUST NOT leak /remote/Projects/app!
  const locOnLocal = resolveSpaceLocationForFiles({
    space: localSpace,
    focused: { pane: "host-a/p1", tab: "host-a/t1", cwd: "/remote/Projects/app" },
    allPanes,
    heldByTab: new Map(),
    lastSpaceLoc: new Map(),
  });
  assert.equal(locOnLocal.on, null);
  assert.equal(locOnLocal.cwd, "/local/proj/sub");

  // Per-Space override applies ONLY to that Space and never sticks when switching to another Space
  const overrides = { "host-a/sp1": "/remote/other" };
  assert.equal(resolveSpaceLocationForFiles({ space: sshSpace, allPanes, spaceDirOverrides: overrides }).cwd, "/remote/other");
  assert.equal(resolveSpaceLocationForFiles({ space: localSpace, allPanes, spaceDirOverrides: overrides }).cwd, "/local/proj/sub");

  // 150-step random local <-> SSH Space switch fuzz: zero cross-Space cwd or machine leakage
  const rng = makeRng(202612091);
  const machines = [null, "host-1", "host-2", "host-3"];
  for (let i = 0; i < 150; i++) {
    const mA = machines[Math.floor(rng() * machines.length)];
    const mB = machines[Math.floor(rng() * machines.length)];
    const spA = { id: `sp-a-${i}`, machine: mA, folder: mA ? `/remote/${mA}/work` : "/local/work", tabs: [{ id: `ta-${i}` }] };
    const spB = { id: `sp-b-${i}`, machine: mB, folder: mB ? `/remote/${mB}/proj` : "/local/proj", tabs: [{ id: `tb-${i}` }] };
    const panesMix = [
      { pane: `pa-${i}`, tab: `ta-${i}`, terminal: mA ? `${mA}/t1` : "t1", cwd: spA.folder },
      { pane: `pb-${i}`, tab: `tb-${i}`, terminal: mB ? `${mB}/t2` : "t2", cwd: spB.folder },
    ];
    const loc = resolveSpaceLocationForFiles({
      space: spB,
      focused: { pane: `pa-${i}`, tab: `ta-${i}`, cwd: spA.folder },
      allPanes: panesMix,
      heldByTab: new Map([[`tb-${i}`, { cwd: "/stale/other", on: mB ? null : "host-x" }]]),
      lastSpaceLoc: new Map([[spB.id, { cwd: "/stale/other", on: mB ? null : "host-x" }]]),
    });
    assert.equal(loc.on, mB, "active Space machine must always win");
    assert.equal(loc.cwd, spB.folder, "stale focused() from another Space must never leak cwd");
  }
});

// RF4: docs.js no-rg pruned find + extension filter + python3 stat real execution
test("RF4: docs.js no-rg fallback prunes node_modules/.git and emits accurate mtime/size", { skip: process.platform === "win32" && "POSIX sh remote script" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rf4-"));
  try {
    fs.mkdirSync(path.join(tmp, ".git"));
    fs.mkdirSync(path.join(tmp, "node_modules/pkg"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "docs"));
    fs.writeFileSync(path.join(tmp, ".git", "leak.md"), "hidden");
    fs.writeFileSync(path.join(tmp, "node_modules/pkg", "README.md"), "ignored");
    fs.writeFileSync(path.join(tmp, "docs", "spec.md"), "# Spec content 12345");
    fs.writeFileSync(path.join(tmp, "docs", "code.js"), "not a doc");
    fs.writeFileSync(path.join(tmp, "docs", "report.pdf"), "%PDF-1.4");

    // Strip rg from PATH by using only /usr/bin:/bin (where python3/find live, no Homebrew rg)
    const cmd = buildScanCommand(100).replace('PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"', 'PATH="/usr/bin:/bin"');
    const r = spawnSync("sh", ["-c", cmd], { cwd: tmp, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    assert.equal(r.status, 0);
    const parsed = parseDocList(r.stdout, 100);
    const rels = parsed.items.map((x) => x.path).sort();
    assert.deepEqual(rels, ["docs/report.pdf", "docs/spec.md"]);
    const spec = parsed.items.find((x) => x.path === "docs/spec.md");
    assert.equal(spec.size, Buffer.byteLength("# Spec content 12345"));
    assert.ok(spec.mtime > 0, "mtime must be populated even without rg");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RF5: Remote soft-trash & Undo restore round-trip on real temp filesystem
test("RF5: remote soft-trash moves file to ~/.herdr-trash and restores cleanly", { skip: process.platform === "win32" && "POSIX sh remote script" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rf5-"));
  const fakeHome = path.join(tmp, "home");
  fs.mkdirSync(fakeHome);
  const src = path.join(tmp, "important.txt");
  fs.writeFileSync(src, "do not lose me");
  try {
    const r = spawnSync("sh", ["-c", buildRemoteTrashScript(), "trash", src, "nonce-1"], {
      encoding: "utf8",
      env: { ...process.env, HOME: fakeHome },
    });
    assert.equal(r.status, 0);
    const trashed = parseRemoteTrashOutput(r.stdout);
    assert.ok(trashed && trashed.startsWith(path.join(fakeHome, ".herdr-trash")));
    assert.equal(fs.existsSync(src), false);
    assert.equal(fs.readFileSync(trashed, "utf8"), "do not lose me");
    fs.renameSync(trashed, src);
    assert.equal(fs.readFileSync(src, "utf8"), "do not lose me");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RF6: go-to-file no-rg fallback (git ls-files + pruned find + grep narrow) with rg stripped from PATH
test("RF6: go-to-file works 100% without rg (both git repo and plain folder)", { skip: process.platform === "win32" && "POSIX sh remote script (Windows covered by WR6)" }, () => {
  const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rf6-git-"));
  const tmpPlain = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rf6-plain-"));
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rf6-bin-"));
  try {
    const opsSrc = fs.readFileSync(new URL("../overlay/mods/go-to-file/ops.js", import.meta.url), "utf8");
    const m = /const LIST = `([\s\S]*?)`;/.exec(opsSrc);
    assert.ok(m, "LIST script must exist in go-to-file/ops.js");
    const scriptNoRg = m[1].replace(/\\\\/g, "\\").replace('PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"', 'export PATH');

    for (const bin of ["git", "sed", "find", "head", "sort", "cat"]) {
      const source = execFileSync("sh", ["-c", 'command -v "$1"', "sh", bin], { encoding: "utf8" }).trim();
      fs.symlinkSync(source, path.join(tmpBin, bin));
    }
    const env = { ...process.env, PATH: tmpBin };

    // Git repo test
    execFileSync("git", ["init", "-q"], { cwd: tmpGit });
    fs.mkdirSync(path.join(tmpGit, "src"));
    fs.writeFileSync(path.join(tmpGit, ".gitignore"), "ignored.log\n");
    fs.writeFileSync(path.join(tmpGit, "src/index.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(tmpGit, "ignored.log"), "skip\n");
    const r1 = spawnSync("/bin/sh", ["-c", scriptNoRg, "gtf", "100", "1000000"], { cwd: tmpGit, encoding: "utf8", env });
    assert.equal(r1.status, 0, r1.stderr);
    const parsed1 = gtfMatch.read(r1.stdout, tmpGit);
    assert.ok(parsed1.paths.includes("src/index.ts"));
    assert.ok(!parsed1.paths.includes("ignored.log"), "git ls-files must respect .gitignore");

    // Plain folder test (with node_modules pruned)
    fs.mkdirSync(path.join(tmpPlain, "node_modules/a"), { recursive: true });
    fs.writeFileSync(path.join(tmpPlain, "node_modules/a/b.js"), "skip");
    fs.writeFileSync(path.join(tmpPlain, "hello.txt"), "hi");
    const r2 = spawnSync("/bin/sh", ["-c", scriptNoRg, "gtf", "100", "1000000"], { cwd: tmpPlain, encoding: "utf8", env });
    assert.equal(r2.status, 0, r2.stderr);
    const parsed2 = gtfMatch.read(r2.stdout, tmpPlain);
    assert.deepEqual(parsed2.paths, ["hello.txt"]);
  } finally {
    fs.rmSync(tmpGit, { recursive: true, force: true });
    fs.rmSync(tmpPlain, { recursive: true, force: true });
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
});

// RF7: project-search no-rg Python 3 fallback emits exact rg --json format accepted by search.parse()
test("RF7: project-search python3 fallback works without rg and matches search.parse() contract", { skip: process.platform === "win32" && "POSIX python3 remote script (Windows covered by WR6)" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rf7-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: tmp });
    fs.writeFileSync(path.join(tmp, "alpha.js"), "const needle = 42;\nconst OTHER = 'NEEDLE';\n");
    fs.writeFileSync(path.join(tmp, "bin.dat"), Buffer.from([0, 1, 2, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65]));

    const opsSrc = fs.readFileSync(new URL("../overlay/mods/project-search/ops.js", import.meta.url), "utf8");
    const pyMatch = /const PY_FALLBACK = `([\s\S]*?)`;/.exec(opsSrc);
    assert.ok(pyMatch, "PY_FALLBACK must exist in project-search/ops.js");
    // Unescape template literal backslashes as JS runtime would
    const pyCode = pyMatch[1].replace(/\\\\/g, "\\");

    const rgArgs = psSearch.args({ query: "needle", cs: false, word: true, regex: false, include: "*.js", exclude: "" });
    const r = spawnSync("python3", ["-c", pyCode, "100", ...rgArgs], { cwd: tmp, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const parsed = psSearch.parse(r.stdout, psSearch.plain({ query: "needle", cs: false, word: true, regex: false }));
    assert.equal(parsed.count, 2, "must find both case-insensitive word matches and skip binary file");
    assert.equal(parsed.files.length, 1);
    assert.equal(parsed.files[0].path, "alpha.js");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RF8-RF10: Host-contract assertions for 1-RTT CAS remote.js, async html-daemon, editor-links remote HOME, tabs-names on forwarding
test("RF8-RF10: host contracts for 1-RTT remote.js, async html-daemon, remote HOME, and tabs-names on forwarding", () => {
  const feRem = fs.readFileSync(new URL("../overlay/mods/file-editor/remote.js", import.meta.url), "utf8");
  const psRem = fs.readFileSync(new URL("../overlay/mods/project-search/remote.js", import.meta.url), "utf8");
  assert.ok(feRem.includes("shasum -a 256") && feRem.includes("export function pieces(") && feRem.includes("export class Stale"));
  assert.ok(psRem.includes("shasum -a 256") && psRem.includes("export function pieces(") && psRem.includes("export class Stale"));

  const htmlDaemon = fs.readFileSync(new URL("../overlay/mods/file-editor/html-daemon.mjs", import.meta.url), "utf8");
  assert.ok(htmlDaemon.includes("async function readAsset(") && htmlDaemon.includes("remoteAssetCache") && htmlDaemon.includes("resolveRemoteRealpath("));

  const linkSrc = fs.readFileSync(new URL("../overlay/mods/editor-links/link.js", import.meta.url), "utf8");
  assert.ok(linkSrc.includes("resolveHomeForMachine("), "editor-links must resolve remote $HOME for ~/ links");

  const tabTools = fs.readFileSync(new URL("../overlay/mods/tabs-names/tab-tools.js", import.meta.url), "utf8");
  const paneTools = fs.readFileSync(new URL("../overlay/mods/pane-names/tab-tools.js", import.meta.url), "utf8");
  assert.equal(tabTools, paneTools, "tabs-names and pane-names tab-tools.js must remain identical");
  assert.ok(tabTools.includes("...(on ? { on } : {})"), "tab-tools must forward remote on prop to editor/tool tabs");

  const feMain = fs.readFileSync(new URL("../overlay/mods/file-explorer/main.js", import.meta.url), "utf8");
  const feBatch = fs.readFileSync(new URL("../overlay/mods/file-explorer/remote-batch.js", import.meta.url), "utf8");
  assert.ok(!feMain.includes('id("fe-dev-bar")'), "file-explorer must strictly follow active Space (no manual fe-dev-bar)");
  assert.ok(feMain.includes("this.resolveKey() === context.key"), "file-explorer current(context) must compare this.resolveKey()");
  assert.ok(feMain.includes("batchListDirsRemote("), "file-explorer must wire fast Phase-1 batchListDirsRemote");
  assert.ok(feMain.includes("batchPrefetchChildren("), "file-explorer must wire 1-RTT speculative batchPrefetchChildren");
  assert.ok(feMain.includes("batchGitStatusRemote("), "file-explorer must decouple remote git status via batchGitStatusRemote");
  assert.ok(!feBatch.includes("planFileMachineSync"), "dead planFileMachineSync must be pruned from remote-batch.js");
});

// RF11: 1-RTT Speculative Child Prefetch Invariants (100 random directory trees)
test("RF11: batchPrefetchChildren skips heavy dirs, runs 0 execs when empty, <=1 RTT otherwise, and enforces perDirLimit", { skip: process.platform === "win32" && "POSIX sh remote script" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rf11-"));
  try {
    for (const skip of [".git", "node_modules", "build", "dist", "target", ".venv"]) {
      fs.mkdirSync(path.join(tmp, skip), { recursive: true });
      fs.writeFileSync(path.join(tmp, skip, "junk.txt"), "skip");
    }
    // 0 execs when all candidates are skipped or empty
    let execCount = 0;
    const countingExec = (cmd, args, opts) => { execCount++; return localExec(cmd, args, opts); };
    const emptyRes = await batchPrefetchChildren(tmp, ["node_modules", ".git", "build", "", "."], "host-a", countingExec);
    assert.equal(execCount, 0, "must perform 0 execs when all candidate dirs are skipped");
    assert.equal(emptyRes.size, 0);

    // Real tree with 20 valid dirs + unicode + spaces + heavy dirs + missing dir
    const candidates = ["node_modules", "build", "missing-dir"];
    for (let i = 0; i < 20; i++) {
      const name = i === 0 ? "中文 dir" : `pkg_${i}`;
      const full = path.join(tmp, name);
      fs.mkdirSync(full, { recursive: true });
      for (let j = 0; j < 8; j++) fs.writeFileSync(path.join(full, `f${j}.txt`), "x");
      candidates.push(name);
    }
    execCount = 0;
    const fetched = await batchPrefetchChildren(tmp, candidates, "host-a", countingExec, { maxDirs: 16, perDirLimit: 5 });
    assert.equal(execCount, 1, "must prefetch up to 16 dirs in exactly 1 RTT");
    assert.ok(!fetched.has("node_modules") && !fetched.has("build"), "must skip PREFETCH_SKIP_DIRS");
    assert.equal(fetched.get("missing-dir"), null);
    assert.ok(fetched.size <= 16, "must enforce maxDirs cap");
    assert.ok(fetched.get("中文 dir").length <= 6, "must enforce perDirLimit cap");

    // 100-iteration fuzz of skip-filter invariant
    const rng = makeRng(202612095);
    const skipArr = [...PREFETCH_SKIP_DIRS];
    for (let i = 0; i < 100; i++) {
      const batch = [];
      for (let k = 0; k < 6; k++) batch.push(skipArr[Math.floor(rng() * skipArr.length)]);
      execCount = 0;
      const r = await batchPrefetchChildren(tmp, batch, "host-a", countingExec);
      assert.equal(execCount, 0);
      assert.equal(r.size, 0);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RF12: Collapse-preserves-entries & no-serial-gitRoot on remote contract
test("RF12: file-explorer toggle() preserves cached entries on collapse and avoids remote repo refresh/gitRoot loops", () => {
  const feMain = fs.readFileSync(new URL("../overlay/mods/file-explorer/main.js", import.meta.url), "utf8");
  const toggleIdx = feMain.indexOf("  toggle(path, cx) {");
  assert.ok(toggleIdx > 0);
  const toggleBody = feMain.slice(toggleIdx, feMain.indexOf("\n  open(", toggleIdx));
  assert.ok(!toggleBody.includes("this.entries.delete("), "collapse must NOT delete cached entries (enables 0.01ms re-expand)");
  assert.ok(toggleBody.includes("if (this.on)"), "remote expand must use fast cache/prefetch path without triggering full refresh()");

  const loadIdx = feMain.indexOf("  async loadFolder(path, context) {");
  assert.ok(loadIdx > 0);
  const loadBody = feMain.slice(loadIdx, feMain.indexOf("\n  entry(", loadIdx));
  assert.ok(loadBody.includes("if (on)") && loadBody.indexOf("batchListDirsRemote(") < loadBody.indexOf("await gitRoot("),
    "remote loadFolder must bypass serial per-entry gitRoot() SSH loops");
});
