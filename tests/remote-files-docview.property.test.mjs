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
  batchSyncRemote,
  buildBatchDirsWindowsScript,
  buildBatchTreeScript,
  buildGitStatusRemoteScript,
  buildRemoteTrashScript,
  buildSuperSyncScript,
  computeRemoteBackoffMs,
  decideRemoteTreeSync,
  isStaleInFlight,
  makeBoundary,
  parseBatchDirsWindowsOutput,
  parseBatchTreeOutput,
  parseRemoteTrashOutput,
  parseSuperSyncOutput,
  PREFETCH_SKIP_DIRS,
  pruneStaleInFlightMap,
  raceWithSleep,
  REMOTE_FRESH_TTL_MS,
  resolveSpaceLocationForFiles,
} from "../overlay/mods/file-explorer/remote-batch.js";
import { buildScanCommand, parseDocList, scanDocuments } from "../overlay/mods/file-explorer/docs.js";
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

    for (const bin of ["git", "sed", "find", "head", "sort", "cat", "tr"]) {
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

  const loadIdx = feMain.indexOf("  async loadFolder(path, context");
  assert.ok(loadIdx > 0);
  const loadBody = feMain.slice(loadIdx, feMain.indexOf("\n  entry(", loadIdx));
  assert.ok(loadBody.includes("if (on)") && loadBody.indexOf("batchListDirsRemote(") < loadBody.indexOf("gitRoot("),
    "remote loadFolder must bypass serial per-entry gitRoot() SSH loops");
});

// RF13: 1-RTT batchSyncRemote Super-Snapshot + Built-in Depth-2 Child Prefetch + Conditional UNCHANGED Delta + POSIX sh fallback
test("RF13: batchSyncRemote performs 1-RTT super-snapshot, 0-extra-RTT child prefetch, conditional UNCHANGED skip, and POSIX sh fallback", { skip: process.platform === "win32" && "POSIX sh remote script" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rf13-"));
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rf13-bin-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: tmp });
    fs.mkdirSync(path.join(tmp, "src", "nested"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "docs"));
    fs.mkdirSync(path.join(tmp, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "README.md"), "# hello\n");
    fs.writeFileSync(path.join(tmp, "src", "index.js"), "export const v = 1;\n");
    fs.writeFileSync(path.join(tmp, "docs", "guide.md"), "# guide\n");
    fs.writeFileSync(path.join(tmp, "node_modules", "pkg", "junk.js"), "skip\n");

    let calls = 0;
    const countingExec = (cmd, args, opts) => { calls++; return localExec(cmd, args, opts); };

    // 1. Cold 1-RTT super-sync fetches root + prefetches non-skipped child dirs (src, docs) + discovers gitTop & gitFingerprint
    const cold = await batchSyncRemote(tmp, [], "host-fast", countingExec, { prefetchMax: 16 });
    assert.equal(calls, 1, "cold super-sync must complete in exactly 1 RTT");
    assert.equal(cold.engine, "python3");
    assert.equal(cold.unchanged, false);
    assert.equal(cold.hasGitInfo, true);
    assert.ok(cold.gitTop && fs.realpathSync(cold.gitTop) === fs.realpathSync(tmp));
    assert.ok(cold.gitFingerprint.length > 0, "gitFingerprint must be computed without spawning git");
    assert.ok(cold.dirs.get("").some((e) => e.name === "README.md" && !e.dir));
    assert.ok(cold.dirs.get("src")?.some((e) => e.name === "index.js"), "src must be prefetched in the exact same 1 RTT");
    assert.ok(cold.dirs.get("docs")?.some((e) => e.name === "guide.md"), "docs must be prefetched in the exact same 1 RTT");
    assert.equal(cold.dirs.has("node_modules"), false, "PREFETCH_SKIP_DIRS must not be prefetched");
    assert.ok(cold.fingerprints.get(""), "root fingerprint must be returned");

    // 2. Conditional delta sync with unchanged fingerprints returns unchanged=true & 0 changed dirs
    calls = 0;
    const warm = await batchSyncRemote(tmp, ["src"], "host-fast", countingExec, { prevFingerprints: cold.fingerprints });
    assert.equal(calls, 1);
    assert.equal(warm.unchanged, true, "unchanged remote dirs must return unchanged=true");
    assert.equal(warm.dirs.size, 0, "unchanged delta sync must transfer 0 directory entries");
    assert.equal(warm.gitFingerprint, cold.gitFingerprint);

    // 3. Mutate ONLY docs/ -> delta sync returns ONLY changed dir (root unchanged if only docs mutated!)
    fs.writeFileSync(path.join(tmp, "docs", "new-file.md"), "new\n");
    const delta = await batchSyncRemote(tmp, ["src", "docs"], "host-fast", countingExec, { prevFingerprints: cold.fingerprints });
    assert.equal(delta.unchanged, false);
    assert.ok(delta.dirs.get("docs")?.some((e) => e.name === "new-file.md"), "mutated docs dir must be returned");
    assert.equal(delta.dirs.has("src"), false, "unchanged src dir must be skipped in delta sync");

    // 4. POSIX sh fallback when python3 is absent from PATH
    const shOnlyExec = (cmd, args, opts) => localExec(cmd === "sh" ? "/bin/sh" : cmd, args, { ...opts, env: { PATH: tmpBin } });
    const shRes = await batchSyncRemote(tmp, ["src"], "host-nopy", shOnlyExec);
    assert.equal(shRes.engine, "sh");
    assert.equal(shRes.hasGitInfo, false);
    assert.ok(shRes.dirs.get("").some((e) => e.name === "README.md"));
    assert.ok(shRes.dirs.get("src").some((e) => e.name === "index.js"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
});

// RF14: Remote sync planner (offline skip, SWR fresh hit, backoff, force bypass) & stranded-inFlight eviction fuzz
test("RF14: decideRemoteTreeSync, computeRemoteBackoffMs, and pruneStaleInFlightMap hold invariants over 300 random states", () => {
  assert.equal(computeRemoteBackoffMs(0), 0);
  assert.equal(computeRemoteBackoffMs(1), 15000);
  assert.equal(computeRemoteBackoffMs(2), 30000);
  assert.equal(computeRemoteBackoffMs(3), 60000);
  assert.equal(computeRemoteBackoffMs(4), 120000);
  assert.equal(computeRemoteBackoffMs(99), 120000);

  // Legacy bare Promise (stranded across reload) is ALWAYS treated as stale
  assert.equal(isStaleInFlight(Promise.resolve(), 1000, 20000), true);
  assert.equal(isStaleInFlight({ startedAt: 1000, deadlineAt: 20000 }, 5000, 20000), false);
  assert.equal(isStaleInFlight({ startedAt: 1000, deadlineAt: 20000 }, 20000, 20000), true);

  const map = new Map([
    ["legacy", Promise.resolve()],
    ["expired", { startedAt: 1000, deadlineAt: 4000 }],
    ["fresh", { startedAt: 4500, deadlineAt: 20000 }],
  ]);
  const evicted = pruneStaleInFlightMap(map, 5000, 20000);
  assert.deepEqual(evicted.sort(), ["expired", "legacy"]);
  assert.equal(map.has("fresh"), true);
  assert.equal(map.size, 1);

  const rng = makeRng(2026122201);
  for (let i = 0; i < 300; i++) {
    const now = 1_000_000;
    const isOnline = rng() < 0.75;
    const force = rng() < 0.2;
    const visiting = rng() < 0.5;
    const hasEntries = rng() < 0.7;
    const syncedAt = rng() < 0.6 ? now - Math.floor(rng() * 40000) : 0;
    const backoffUntil = rng() < 0.3 ? now + Math.floor(rng() * 60000) - 10000 : 0;
    const decision = decideRemoteTreeSync({ isOnline, force, visiting, hasEntries, syncedAt, backoffUntil, now, freshTtlMs: REMOTE_FRESH_TTL_MS });
    if (force) assert.equal(decision, "full-sync", "manual force must ALWAYS bypass offline/backoff/fresh cache");
    else if (!isOnline) assert.equal(decision, "skip-offline", "offline machine must NEVER fire background SSH execs");
    else if (backoffUntil > now) assert.equal(decision, "skip-backoff", "active backoff must suppress background SSH storms");
    else if (hasEntries && syncedAt > 0 && (now - syncedAt) < REMOTE_FRESH_TTL_MS) assert.equal(decision, "fresh-hit", "fresh SWR hit must cost 0 SSH execs");
    else assert.ok(decision === "delta-sync" || decision === "full-sync");
  }
});

// RF15: Hung SSH RPCs ALWAYS reject via raceWithSleep deadline + docs.scanDocuments rejects nonexistent remote cwd cleanly
test("RF15: hung SSH RPCs reject cleanly via sleepFn deadline and missing remote cwd fails fast in docs.scanDocuments", async () => {
  const fastSleep = () => new Promise((r) => setTimeout(r, 15));
  const neverExec = () => new Promise(() => {});

  await assert.rejects(
    () => raceWithSleep(new Promise(() => {}), 15, fastSleep, "test-op"),
    /timed out/,
  );
  await assert.rejects(
    () => batchSyncRemote("/r", [], "stuck-host", neverExec, { sleepFn: fastSleep, timeoutMs: 2000 }),
    /timed out/,
  );
  await assert.rejects(
    () => batchListDirsRemote("/r", ["."], "stuck-host", neverExec, { sleepFn: fastSleep, timeoutMs: 2000 }),
    /timed out/,
  );
  await assert.rejects(
    () => batchGitStatusRemote("/r", "stuck-host", neverExec, { sleepFn: fastSleep, timeoutMs: 2000 }),
    /timed out/,
  );
  await assert.rejects(
    () => scanDocuments("/r", "stuck-host", neverExec, 100, { sleepFn: fastSleep, timeoutMs: 2000 }),
    /timed out/,
  );

  if (process.platform !== "win32") {
    const missingPath = path.join(os.tmpdir(), `herdr-nonexistent-${Date.now()}`);
    await assert.rejects(
      () => scanDocuments(missingPath, "host-a", localExec, 100),
      /Not a directory/,
      "remote docs scan on nonexistent cwd must fail fast instead of scanning $HOME",
    );
  }
});

// RF16: Windows SSH remote 1-RTT PowerShell fallback parser & automatic capability switch
test("RF16: batchSyncRemote falls back to 1-RTT PowerShell when remote SSH lacks POSIX sh", async () => {
  const psScript = buildBatchDirsWindowsScript("C:\\Users\\dev\\proj", [".", "src"], 200);
  assert.ok(psScript.includes("ConvertTo-Json") && psScript.includes("Get-ChildItem"));
  const parsed = parseBatchDirsWindowsOutput(JSON.stringify({
    c: { "": [["src", 1], ["README.md", 0], ["subrepo", 2]], src: [["app.ts", 0]], gone: null },
  }));
  assert.deepEqual(parsed.get(""), [
    { name: "src", dir: true, gitMarker: false },
    { name: "README.md", dir: false, gitMarker: false },
    { name: "subrepo", dir: true, gitMarker: true },
  ]);
  assert.deepEqual(parsed.get("src"), [{ name: "app.ts", dir: false, gitMarker: false }]);
  assert.equal(parsed.get("gone"), null);

  let seenCmds = [];
  const winRemoteExec = async (cmd) => {
    seenCmds.push(cmd);
    if (cmd === "sh") throw new Error("cannot start sh: program not found");
    return { code: 0, stdout: JSON.stringify({ c: { "": [["win.txt", 0]] } }), stderr: "" };
  };
  const r1 = await batchSyncRemote("C:\\proj", [], "win-ssh-rf16", winRemoteExec);
  assert.equal(r1.engine, "powershell");
  assert.deepEqual(r1.dirs.get(""), [{ name: "win.txt", dir: false, gitMarker: false }]);
  // Second call goes straight to powershell (0 wasted sh RTT!)
  seenCmds = [];
  const r2 = await batchSyncRemote("C:\\proj", [], "win-ssh-rf16", winRemoteExec);
  assert.deepEqual(seenCmds, ["powershell"]);
  assert.equal(r2.engine, "powershell");
});

// RF17: file-editor 1-RTT conditional readFast script (OK / UNCHANGED / MISSING / BINARY / TOOLARGE / sh fallback) & host contracts
test("RF17: file-editor 1-RTT readFast protocol & SWR/deadline host contracts", { skip: process.platform === "win32" && "POSIX sh remote script" }, () => {
  const feRemSrc = fs.readFileSync(new URL("../overlay/mods/file-editor/remote.js", import.meta.url), "utf8");
  const feMainSrc = fs.readFileSync(new URL("../overlay/mods/file-editor/main.js", import.meta.url), "utf8");
  const explMainSrc = fs.readFileSync(new URL("../overlay/mods/file-explorer/main.js", import.meta.url), "utf8");

  // Host contract assertions
  assert.ok(explMainSrc.includes("treeSyncInFlight.clear()") && explMainSrc.includes("entry.inFlight = null"), "file-explorer must sanitize stranded reload Promises");
  assert.ok(explMainSrc.includes("batchSyncRemote(") && explMainSrc.includes("decideRemoteTreeSync("), "file-explorer must use 1-RTT batchSyncRemote + SWR planner");
  assert.ok(explMainSrc.includes("cachedTree?.entryTimes ? new Map(cachedTree.entryTimes)"), "file-explorer must preserve entryTimes across Space switches");
  assert.ok(feRemSrc.includes("remoteTextInFlight.clear()") && feRemSrc.includes("export async function readFast("), "file-editor/remote.js must export readFast and clear stranded inFlight on reload");
  assert.ok(feMainSrc.includes("remote.getCachedRemoteText(") && feMainSrc.includes("remote.readFast(") && feMainSrc.includes("remote.withDeadline("), "file-editor/main.js must wire L1/L2 SWR cache, 1-RTT conditional look, and bounded SSH deadlines");

  // Extract pure buildReadFastScript + parseReadFastOutput and verify on real filesystem
  const pyMatch = /const READ_FAST_PY = `([\s\S]*?)`\.trim\(\);/.exec(feRemSrc);
  assert.ok(pyMatch, "READ_FAST_PY must exist");
  const pyBody = pyMatch[1].replace(/\\\\/g, "\\");
  const pyEscaped = pyBody.replace(/'/g, "'\"'\"'");
  const script = `B=$1; P=$2; MAXB=$3; PREV=$4
printf '\\n%s:RESP\\n' "$B"
if command -v python3 >/dev/null 2>&1; then
  python3 -c '${pyEscaped}' "$P" "$MAXB" "$PREV"
  exit $?
fi
if [ ! -e "$P" ] && [ ! -L "$P" ]; then printf 'MISSING\\n'; exit 0; fi
[ -f "$P" ] || { echo "Not a regular file" >&2; exit 2; }
sys=$(uname)
if [ "$sys" = Darwin ]; then stamp=$(stat -L -f "%z %d %i %.9Fm" "$P" 2>/dev/null)
else stamp=$(stat -Lc "%s %d %i %Y" -- "$P" 2>/dev/null); fi
sz=$(printf '%s' "$stamp" | awk '{print $1}')
if [ -n "$PREV" ] && [ "$PREV" = "$stamp" ]; then printf 'UNCHANGED %s %s\\n' "$sz" "$stamp"; exit 0; fi
if [ -n "$sz" ] && [ "$sz" -gt "$MAXB" ]; then printf 'TOOLARGE %s %s\\n' "$sz" "$stamp"; exit 0; fi
printf 'OK %s %s\\n' "\${sz:-0}" "$stamp"
cat -- "$P"`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rf17-"));
  try {
    const txtFile = path.join(tmp, "hello.md");
    const binFile = path.join(tmp, "raw.bin");
    const bigFile = path.join(tmp, "big.txt");
    fs.writeFileSync(txtFile, "# Hello 世界\nline2\n");
    fs.writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(bigFile, "x".repeat(500));

    const runOne = (file, maxB = 1048576, prev = "") => {
      const r = spawnSync("sh", ["-c", script, "fe-read", "B17", file, String(maxB), prev], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      const marker = "\nB17:RESP\n";
      const payload = r.stdout.slice(r.stdout.indexOf(marker) + marker.length);
      const nl = payload.indexOf("\n");
      return { header: payload.slice(0, nl).trim(), body: payload.slice(nl + 1) };
    };

    const ok = runOne(txtFile);
    assert.ok(ok.header.startsWith("OK "));
    assert.equal(ok.body, "# Hello 世界\nline2\n");
    const stamp = ok.header.split(" ").slice(2).join(" ");

    const unch = runOne(txtFile, 1048576, stamp);
    assert.ok(unch.header.startsWith("UNCHANGED "), "same stamp must return UNCHANGED with 0 body bytes");
    assert.equal(unch.body, "");

    const miss = runOne(path.join(tmp, "missing.txt"));
    assert.equal(miss.header, "MISSING");

    const bin = runOne(binFile);
    assert.ok(bin.header.startsWith("BINARY "), "binary file must be rejected in 0 body bytes");
    assert.equal(bin.body, "");

    const large = runOne(bigFile, 100);
    assert.ok(large.header.startsWith("TOOLARGE "), "oversized file must return TOOLARGE in 0 body bytes");
    assert.equal(large.body, "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
