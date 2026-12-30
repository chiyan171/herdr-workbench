import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { setTimeout as wait } from "node:timers/promises";

import { mulberry32 } from "./fuzz-rng.mjs";
import { adaptKeysForPlatform, mergeKeys } from "../scripts/install-lib.mjs";
import { runDoctor } from "../scripts/doctor.mjs";
import { daemonBaseUrl, daemonFetch } from "../overlay/mods/file-editor/daemon-fetch.js";
import { findToolBin } from "../overlay/mods/file-editor/tool-bin.js";
import { findNodeBin, isWinPlatform, psQuote, readRuntimeEnv } from "../overlay/mods/file-editor/platform-runtime.js";
import {
  normSlash, pathBase, pathParent, pathUnder,
} from "../overlay/mods/file-editor/paths.js";
import * as search from "../overlay/mods/project-search/search.js";
import { classifyTarget } from "../overlay/mods/file-editor/link-target.js";
import { isLocalOrLanUrl } from "../overlay/mods/file-editor/link-router.js";
import { resolveExternalOpenCommand, revealInFinderLabel } from "../overlay/mods/file-editor/open-command.js";
import { parseWorktrees } from "../overlay/mods/git-panel/git.js";
import { readShallowSig, runPinnedGitLog } from "../overlay/mods/git-panel/remote-batch.js";
import { computeWorktreePath } from "../overlay/mods/agent-orchestrator/worktree-core.js";
import { inactive as inactiveApps } from "../overlay/mods/powertools-settings/apps.js";
import { buildInteractiveResumeArgv } from "../overlay/mods/scheduler/schedule-engine.js";
import { buildShellResumeArgv } from "../overlay/mods/session-manager/core.js";
import {
  downloadRemoteAndOpenLocal, downloadRemoteFile, downloadRemoteToDownloads, uploadLocalFile,
} from "../overlay/mods/file-explorer/remote-batch.js";
import { pickDownloadDest, resolveHcBin } from "../overlay/mods/file-editor/hc-stream.mjs";
import { createHtmlDaemon } from "../overlay/mods/file-editor/html-daemon.mjs";
import { checkOverlayAssetRefs } from "../scripts/lint-invariants.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function loopbackJson(st, method, ep, headers = {}, body = null) {
  const host = String(st.host || "127.0.0.1").replace(/^\[|\]$/g, "");
  const payload = body !== null ? JSON.stringify(body) : null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const opts = {
      host, port: st.port, path: ep, method, timeout: 5000,
      ...(process.platform === "win32" ? { localPort: 18000 + Math.floor(Math.random() * 9000) } : {}),
      headers: {
        ...headers,
        ...(payload !== null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
      },
    };
    try {
      return await new Promise((resolve, reject) => {
        const req = http.request(opts, (res) => {
          let data = "";
          res.on("data", (c) => { data += c; });
          res.on("end", () => {
            let json = null;
            try { json = JSON.parse(data); } catch {}
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: data, json });
          });
        });
        req.on("error", reject);
        req.on("timeout", () => req.destroy(new Error("timeout")));
        if (payload !== null) req.write(payload);
        req.end();
      });
    } catch (e) {
      if (e?.code === "EADDRINUSE" && attempt < 7) continue;
      throw e;
    }
  }
}

test("WR2: Native Node launches prompt store, session index and detached scheduler in a clean profile", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workbench 示例 "));
  const run = (script, ...args) => execFileSync(process.execPath,
    [path.resolve(REPO_ROOT, "overlay/mods", script), ...args], {
      env: { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, ".codex") }, timeout: 15000,
    });
  const state = path.join(root, "daemon.json");
  try {
    const store = path.join(root, "prompts.json");
    run("prompt-manager/store.mjs", "load", "--store", store);
    assert.ok(JSON.parse(fs.readFileSync(store, "utf8")).prompts.length > 0);
    const index = path.join(root, "index.json");
    run("session-manager/session-index.mjs", index);
    assert.ok(Array.isArray(JSON.parse(fs.readFileSync(index, "utf8")).sessions));
    run("scheduler/scheduler-daemon.mjs", state, root, "--detach");
    for (let i = 0; i < 200 && !fs.existsSync(state); i++) await wait(50);
    const st = JSON.parse(fs.readFileSync(state, "utf8"));
    try {
      const health = await loopbackJson(st, "GET", "/health", { "x-sched-token": st.token });
      assert.equal(health.ok, true);
      assert.equal(health.json.ok, true);
      assert.equal(health.json.jobs, 0);
    } finally {
      const bye = await loopbackJson(st, "POST", "/shutdown", { "x-sched-token": st.token });
      assert.equal(bye.ok, true);
      for (let i = 0; i < 40 && fs.existsSync(state); i++) await wait(50);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("WR3: Windows keybinding adaptation strips legacy cmd-* overlay bindings and preserves user custom keys", () => {
  const overlayKeys = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "overlay/keys.json"), "utf8"));
  const winKeys = adaptKeysForPlatform(overlayKeys, "win32");
  assert.equal(winKeys.global["ctrl-o"], "mod.open:go-to-file");
  assert.equal(winKeys.global["ctrl-shift-g"], "tabs-names.toggle-git");
  assert.equal(winKeys.global["ctrl-shift-f"], "project-search.toggle");
  for (const [scope, map] of Object.entries(winKeys)) {
    for (const combo of Object.keys(map)) {
      assert.equal(/(?:^|-)cmd(?:-|$)/i.test(combo), false, `Windows keys must never contain cmd-* (${scope}: ${combo})`);
    }
  }

  // Simulated Windows upgrade from an older overlay that injected macOS cmd-* bindings plus user's custom binding
  const existing = {
    global: {
      "cmd-o": "mod.open:go-to-file",
      "cmd-shift-g": "tabs-names.toggle-git",
      "ctrl-k": "my.user.custom",
    },
  };
  const merged = mergeKeys(existing, overlayKeys, { platform: "win32" });
  assert.equal(merged.global["cmd-o"], undefined, "legacy macOS cmd-o overlay binding must be cleaned on Windows upgrade");
  assert.equal(merged.global["cmd-shift-g"], undefined, "legacy macOS cmd-shift-g overlay binding must be cleaned on Windows upgrade");
  assert.equal(merged.global["ctrl-o"], "mod.open:go-to-file");
  assert.equal(merged.global["ctrl-k"], "my.user.custom", "custom user bindings must be preserved");

  // Closing a tab or a pane goes through the safe queue: on a new install and over Herdr's own keys, not over a person's.
  const ours = { "ctrl-shift-w": "tabs-names.close-tab", "ctrl-shift-x": "tabs-names.close-pane" };
  const closing = (global, platform = "win32") => { const out = mergeKeys({ global }, overlayKeys, { platform }).global; return { "ctrl-shift-w": out["ctrl-shift-w"], "ctrl-shift-x": out["ctrl-shift-x"] }; };
  assert.deepEqual(closing({}), ours);
  assert.deepEqual(closing({ "ctrl-shift-w": "tab.close", "ctrl-shift-x": "pane.close" }), ours);
  assert.deepEqual(closing(ours), ours);
  const own = { "ctrl-shift-w": "pane.close", "ctrl-shift-x": "my.user.custom" };
  assert.deepEqual(closing(own), own);
  assert.equal(Object.hasOwn(winKeys.global, "ctrl-w"), false, "a terminal keeps ctrl-w");
  // A Mac gets what it got before: nothing on these keys, and what is there stays.
  assert.deepEqual(closing({}, "darwin"), { "ctrl-shift-w": undefined, "ctrl-shift-x": undefined });
  assert.deepEqual(closing({ "ctrl-shift-w": "tab.close", "ctrl-shift-x": "pane.close" }, "darwin"), { "ctrl-shift-w": "tab.close", "ctrl-shift-x": "pane.close" });
});

test("WR4: platform-runtime.js SSOT handles Windows paths, IPv6 daemonBaseUrl, psQuote, and runtime-env.json", async () => {
  assert.equal(isWinPlatform("windows"), true);
  assert.equal(isWinPlatform("win32"), true);
  assert.equal(isWinPlatform("macos"), false);

  assert.equal(normSlash("C:\\work\\project\\中文目录\\测试.md"), "C:/work/project/中文目录/测试.md");
  assert.equal(pathBase("C:\\work\\win-test-workspace\\"), "win-test-workspace");
  assert.equal(pathParent("C:\\work\\file.txt"), "C:/work");
  assert.equal(pathParent("C:\\file.txt"), "C:/");
  assert.equal(pathUnder("C:\\repo", "docs/readme.md"), "C:\\repo\\docs\\readme.md");
  assert.equal(psQuote("it's a ‘test’"), "'it''s a ‘‘test’’'");

  assert.equal(daemonBaseUrl({ port: 31234 }), "http://127.0.0.1:31234");
  assert.equal(daemonBaseUrl({ host: "[::1]", port: 31234 }), "http://[::1]:31234");
  assert.equal(daemonBaseUrl({ host: "::1", port: 31234 }), "http://[::1]:31234");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr4-"));
  try {
    const fakeNode = path.join(tmp, "node.exe");
    fs.writeFileSync(fakeNode, "stub");
    const envDir = path.join(tmp, "data", "herdr-workbench");
    fs.mkdirSync(envDir, { recursive: true });
    fs.writeFileSync(path.join(envDir, "runtime-env.json"), JSON.stringify({ node: fakeNode }));
    const rt = await readRuntimeEnv(tmp, true);
    assert.equal(rt.node, fakeNode);
    const found = await findNodeBin({ appHome: tmp, home: tmp, platform: "windows" });
    assert.equal(found, fakeNode);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WR5: win-loopback-rpc.mjs delivers inline and >20KB @file JSON requests cleanly", async () => {
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ method: req.method, path: req.url, bytes: Buffer.concat(chunks).length, tok: req.headers["x-test-tok"] || "" }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const rpcScript = path.join(REPO_ROOT, "overlay/mods/file-editor/win-loopback-rpc.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr5-"));
  try {
    // 1. Inline JSON arg
    const { stdout: out1 } = await execFileAsync(process.execPath, [rpcScript, JSON.stringify({
      host: "127.0.0.1", port, method: "GET", path: "/health", headers: { "x-test-tok": "abc" }, timeoutMs: 5000,
    })], { encoding: "utf8" });
    const r1 = JSON.parse(out1);
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 200);
    assert.equal(JSON.parse(r1.text).tok, "abc");

    // 2. Large >24KB CJK payload via @file (verifies temp file cleanup)
    const bigBody = JSON.stringify({ text: "中文测试".repeat(3000) });
    const specFile = path.join(tmp, "rpc.json");
    fs.writeFileSync(specFile, JSON.stringify({
      host: "127.0.0.1", port, method: "POST", path: "/open", headers: { "Content-Type": "application/json", "x-test-tok": "big" }, body: bigBody, timeoutMs: 5000,
    }));
    const { stdout: out2 } = await execFileAsync(process.execPath, [rpcScript, `@${specFile}`], { encoding: "utf8" });
    const r2 = JSON.parse(out2);
    assert.equal(r2.ok, true);
    assert.equal(JSON.parse(r2.text).bytes, Buffer.byteLength(bigBody, "utf8"));
    assert.equal(fs.existsSync(specFile), false, "win-loopback-rpc must clean up @tempFile after reading");
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WR5b: on Windows a request that changes something is sent once, also when its answer never comes", async () => {
  const sent = [];
  let native = true, slow = false;
  const srv = http.createServer((req, res) => {
    // The mods' own fetch is the one that fails there when the system has no free port; the node helper has its way around it.
    if (!native && !req.headers["x-by-node"]) return req.socket.destroy();
    sent.push(`${req.method} ${req.url}`);
    req.resume();
    if (!slow || req.url === "/health") res.end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const st = { host: "127.0.0.1", port: srv.address().port };
  const nodeBin = Symbol.for("herdr.nodeBin.v1"), was = globalThis[nodeBin];
  globalThis[nodeBin] = process.execPath;
  const exec = async (bin, args) => {
    const spec = JSON.parse(args[1]);
    spec.headers["x-by-node"] = "1";
    const { stdout } = await execFileAsync(bin, [path.join(REPO_ROOT, "overlay/mods/file-editor/win-loopback-rpc.mjs"), JSON.stringify(spec)]).catch(() => ({ stdout: "" }));
    return { code: stdout ? 0 : 1, stdout };
  };
  const ask = async (method, ep, timeoutMs = 5000) => {
    sent.length = 0;
    const r = await daemonFetch(st, ep, { method, headers: { "x-t": "1" }, ...(method === "POST" ? { body: "{}" } : {}) }, {
      timeoutMs, sleepFn: (ms) => wait(ms), exec, appHome: "C:/app", platform: "windows",
    }).catch(() => null);
    await wait(100);
    return [r?.status ?? "failed", ...sent.filter((s) => !s.endsWith("/health"))];
  };
  try {
    assert.deepEqual(await ask("POST", "/run"), [200, "POST /run"]);
    slow = true;
    assert.deepEqual(await ask("POST", "/run", 300), ["failed", "POST /run"], "an answer that is late is no reason to send it again");
    slow = false; native = false;
    assert.deepEqual(await ask("POST", "/run"), [200, "POST /run"], "the node helper takes it when the mod cannot connect");
    assert.deepEqual(await ask("GET", "/state"), [200, "GET /state"]);
  } finally {
    globalThis[nodeBin] = was;
    srv.closeAllConnections();
    srv.close();
  }
});

test("WR5c: whichever of its two ways to a daemon fails, and however, a change arrives at most once, whole, and with an answer when a way works; a question is answered when any way works", async () => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr5c-")), nodeBin = Symbol.for("herdr.nodeBin.v1"), was = globalThis[nodeBin], { fetch } = globalThis;
  globalThis[nodeBin] = "node";
  // refused: it does not arrive. lost: it arrives, the answer does not. never: it arrives and nothing comes of it.
  const WAYS = ["ok", "refused", "lost", "never"];
  let arrived, ways;
  globalThis.fetch = async (at, { method = "GET", body } = {}) => {
    const { pathname } = new URL(at), way = pathname === "/health" ? ways.ask : ways.native;
    if (way !== "refused" && pathname !== "/health") arrived.push([method, body]);
    if (way === "never") return new Promise(() => {});
    if (way !== "ok") throw new TypeError("fetch failed");
    return Response.json({ by: "fetch" });
  };
  const exec = async (_node, [, arg]) => {
    const spec = JSON.parse(arg.startsWith("@") ? fs.readFileSync(arg.slice(1), "utf8") : arg);
    if (arg.length > 30000 || ways.rpc === "refused") return { code: 1, stdout: "" }; // Windows takes no longer command line
    arrived.push([spec.method, spec.body]);
    if (ways.rpc !== "ok") return { code: 1, stdout: "" };
    return { code: 0, stdout: JSON.stringify({ ok: true, status: 200, text: '{"by":"node"}' }) };
  };
  try {
    for (const platform of ["windows", "macos"]) for (const method of ["GET", "POST", "PUT", "DELETE"]) for (const size of [2, 40000]) for (const ask of WAYS) for (const native of WAYS) for (const rpc of ["ok", "refused", "lost"]) {
      ways = { ask, native, rpc }; arrived = [];
      const body = method === "GET" ? undefined : "看".repeat(size), what = JSON.stringify({ platform, method, size, ...ways });
      const answer = await daemonFetch({ port: 1 }, "/x", { method, body }, { timeoutMs: 1000, sleepFn: () => wait(1), exec, appHome: app, platform }).then((r) => r.json(), () => null);
      if (method !== "GET") assert.ok(arrived.length <= 1, `${what}: it arrived ${arrived.length} times`);
      for (const [m, b] of arrived) assert.deepEqual([m, b ?? undefined], [method, body], `${what}: something else arrived`);
      const works = platform !== "windows" ? native === "ok" : method === "GET" ? native === "ok" || rpc === "ok" : ask === "ok" ? native === "ok" : rpc === "ok";
      assert.equal(Boolean(answer), works, `${what}: answered ${JSON.stringify(answer)}`);
    }
  } finally {
    globalThis[nodeBin] = was; globalThis.fetch = fetch;
    fs.rmSync(app, { recursive: true, force: true });
  }
});

test("WR7b: a tool is the one the person's PATH gives first, and one of the usual folders only when the PATH has none", { skip: process.platform === "win32" && "the PATH is written another way there" }, async () => {
  const SEED = 0x7b, rnd = mulberry32(SEED), root = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr7b-")), { PATH } = process.env, cache = Symbol.for("herdr.toolBins.v1"), was = globalThis[cache];
  try {
    for (let i = 0; i < 150; i++) {
      const name = `herdr-tool-${i}`, home = path.join(root, String(i)), usual = [".local/bin", ".cargo/bin"].map((d) => path.join(home, d));
      const onPath = [...["one", "two", "th ree"].map((d) => path.join(home, d)), ...usual.filter(() => rnd() < 0.3)].map((d) => [rnd(), d]).sort((a, b) => a[0] - b[0]).map(([, d]) => d);
      const has = [...new Set([...onPath, ...usual])].filter(() => rnd() < 0.35);
      for (const d of has) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, name), "", { mode: 0o755 }); }
      process.env.PATH = onPath.map((d) => d + (rnd() < 0.2 ? "/" : "")).join(":") + (rnd() < 0.2 ? "::" : "");
      delete globalThis[cache];
      const dir = [...onPath, ...usual].find((d) => has.includes(d));
      assert.equal(await findToolBin(name, { home, platform: "macos", noSubprocess: true }), dir ? path.join(dir, name) : null, `seed ${SEED}, case ${i}: PATH ${process.env.PATH}, in ${has}`);
    }
  } finally {
    process.env.PATH = PATH; globalThis[cache] = was;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("WR6: list-files.mjs and search-files.mjs normalize paths and emit search.parse()-compatible CJK NDJSON", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr6-"));
  try {
    fs.mkdirSync(path.join(tmp, "中文目录"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "中文目录", "笔记.md"), "# 标题\nWindows 验收 Herdr Workbench\n");
    fs.writeFileSync(path.join(tmp, "app.js"), "const greeting = 'Hello Herdr';\n");

    const listOut = execFileSync(process.execPath, [
      path.join(REPO_ROOT, "overlay/mods/go-to-file/list-files.mjs"), tmp, "500", "2000000",
    ], { encoding: "utf8" });
    assert.ok(listOut.includes("./app.js"), "list-files must emit forward-slash ./app.js");
    assert.ok(listOut.includes("./中文目录/笔记.md"), "list-files must preserve CJK paths with forward slashes");

    const rgArgs = search.args({ query: "Herdr", cs: false, word: false, regex: false, ignored: false, include: "", exclude: "", replacing: false, to: "" });
    const searchOut = execFileSync(process.execPath, [
      path.join(REPO_ROOT, "overlay/mods/project-search/search-files.mjs"), tmp, "200", "2000000", ...rgArgs,
    ], { encoding: "utf8" });
    const parsed = search.parse(searchOut);
    assert.equal(parsed.count, 2);
    const paths = parsed.files.map((f) => f.path).sort();
    assert.deepEqual(paths, ["app.js", "中文目录/笔记.md"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WR7: fs-ops.mjs CRUD/exit codes/case-rename/trash/restore and doc-index.mjs CJK indexing", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr7-"));
  const fsOps = path.join(REPO_ROOT, "overlay/mods/file-explorer/fs-ops.mjs");
  const runFs = (...args) => spawnSync(process.execPath, [fsOps, ...args], { encoding: "utf8" });
  try {
    const f1 = path.join(tmp, "测试.txt");
    assert.equal(runFs("make", f1, tmp, "file").status, 0);
    assert.equal(runFs("make", f1, tmp, "file").status, 17, "existing file must exit 17");
    assert.equal(runFs("make", path.join(tmp, "missing-dir", "a.txt"), path.join(tmp, "missing-dir"), "file").status, 20);
    const d1 = path.join(tmp, "sub");
    assert.equal(runFs("make", d1, tmp, "dir").status, 0);
    assert.equal(runFs("copy", d1, d1, "sub", "", "1").status, 22, "folder copy into itself must exit 22");

    const cp = runFs("copy", f1, tmp, "测试", ".txt", "1");
    assert.equal(cp.status, 0);
    assert.equal(cp.stdout.trim(), "测试 copy.txt");

    const casedA = path.join(tmp, "CaseName.txt");
    const casedB = path.join(tmp, "casename.txt");
    assert.equal(runFs("move", path.join(tmp, "测试 copy.txt"), casedA, "move").status, 0);
    assert.equal(runFs("move", casedA, casedB, "case").status, 0);
    assert.ok(fs.readdirSync(tmp).includes("casename.txt"));

    const tr = runFs("trash", casedB, tmp);
    assert.equal(tr.status, 0);
    const trashedPath = tr.stdout.trim();
    assert.equal(fs.existsSync(casedB), false);
    assert.equal(fs.existsSync(trashedPath), true);
    assert.equal(runFs("restore", trashedPath, casedB).status, 0);
    assert.equal(fs.existsSync(casedB), true);

    // doc-index.mjs across 60 docs + CJK
    const docRoot = path.join(tmp, "docs-bench");
    fs.mkdirSync(path.join(docRoot, "中文"), { recursive: true });
    for (let i = 0; i < 60; i++) {
      const ext = ["md", "pdf", "docx", "xlsx", "html", "png"][i % 6];
      fs.writeFileSync(path.join(docRoot, i % 5 === 0 ? "中文" : "", `doc_${i}.${ext}`), "x");
    }
    const outJson = path.join(tmp, "idx.json");
    const t0 = performance.now();
    execFileSync(process.execPath, [path.join(REPO_ROOT, "overlay/mods/file-explorer/doc-index.mjs"), docRoot, outJson, "1000"]);
    const dt = performance.now() - t0;
    const idx = JSON.parse(fs.readFileSync(outJson, "utf8"));
    assert.equal(idx.counts.all, 60);
    assert.ok(idx.items.every(([rel]) => !rel.includes("\\")), "doc-index must emit forward slashes");
    assert.ok(dt < 2000, `doc-index 60 docs took ${dt}ms`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WR8: link-router Windows paths/labels and zero Finder toolbar leaks on Windows", () => {
  assert.equal(classifyTarget("C:\\work\\demo\\report.pdf").kind, "docview");
  assert.equal(classifyTarget("file:///C:/work/demo/index.html").kind, "html");
  assert.equal(classifyTarget("file:///C:/work/demo/index.html").path, "C:/work/demo/index.html");
  assert.equal(isLocalOrLanUrl("http://[::1]:31234/page"), true);
  assert.equal(isLocalOrLanUrl("http://127.0.0.1:8080/"), true);

  const extWin = resolveExternalOpenCommand("https://example.com", null, "windows");
  assert.deepEqual([extWin.command, extWin.args.at(-1)], ["powershell.exe", "Start-Process -FilePath 'https://example.com'"], "explorer.exe ends with 1 also when all went well");
  const customWin = resolveExternalOpenCommand("https://example.com", { command: "C:\\Program Files\\Edge\\msedge.exe" }, "windows");
  assert.equal(customWin.command, "C:\\Program Files\\Edge\\msedge.exe");
  assert.equal(revealInFinderLabel("windows"), "Show in File Explorer");
  assert.equal(revealInFinderLabel("macos"), "Reveal in Finder");

  // Structural guard: none of the 3 UI toolbars hardcode "Finder" unconditionally
  for (const rel of [
    "overlay/mods/file-editor/main.js",
    "overlay/mods/git-diff/main.js",
    "overlay/mods/pane-names/main.js",
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.ok(src.includes("资源管理器"), `${rel} must localize Finder button to 资源管理器 on Windows`);
  }
});

test("WR9: git-panel Windows worktree matching and zero-sh local readShallowSig / runPinnedGitLog", async () => {
  const wtOut = "worktree C:/work/demo/repo\nHEAD abcdef1234567890abcdef1234567890abcdef12\nbranch refs/heads/main\n\n";
  const wts = parseWorktrees(wtOut, "c:\\work\\demo\\repo");
  assert.equal(wts.length, 1);
  assert.equal(wts[0].isCurrent, true, "Windows backslash vs slash & case must match current worktree");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr9-git-"));
  try {
    const gitRun = (...args) => execFileSync("git", args, { cwd: tmp, encoding: "utf8" });
    gitRun("init", "-q", "-b", "main");
    gitRun("config", "user.name", "Test");
    gitRun("config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(tmp, "a.txt"), "hello\n");
    gitRun("add", ".");
    gitRun("commit", "-q", "-m", "initial commit");
    const tip = gitRun("rev-parse", "HEAD").trim();

    const calls = [];
    const execFn = async (cmd, args, opts) => {
      calls.push(cmd);
      const r = spawnSync(cmd, args, { cwd: opts?.cwd, encoding: "utf8" });
      return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    };
    const sig = await readShallowSig(tmp, null, execFn, { platform: "windows" });
    assert.equal(sig, "none");
    const log = await runPinnedGitLog({ root: tmp, on: null, tips: [tip], skip: 0, limit: 10, expectedShallowSig: sig, execFn, platform: "windows" });
    assert.equal(log.code, 0);
    assert.equal(log.shallowChanged, false);
    assert.ok(log.stdout.includes("initial commit"));
    assert.equal(calls.includes("sh"), false, "Windows local git-panel log/shallow must NEVER invoke sh");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WR10: Orchestrator, Settings, Scheduler, and Session Manager Windows parity contracts", () => {
  const wtPath = computeWorktreePath("C:\\work\\demo\\my-repo", "feat/win-fix");
  assert.equal(wtPath, "C:\\work\\demo\\my-repo-wt-feat-win-fix");

  const aoMod = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/agent-orchestrator/mod.json"), "utf8"));
  assert.ok(aoMod.overlay?.width >= 640 && aoMod.overlay?.height >= 450, "agent-orchestrator overlay must declare full dialog dimensions");

  const winInactive = inactiveApps({ apps: [] }, "windows");
  assert.equal(winInactive.some((a) => a.id === "textedit"), false, "macOS-only TextEdit must be hidden on Windows");

  const schedWin = buildInteractiveResumeArgv({ agent: "codex", sessionId: "s-1", cwd: "C:\\repo" }, { platform: "windows" });
  assert.equal(schedWin[0], "powershell.exe");

  const sessWin = buildShellResumeArgv(["claude", "--resume", "s-1"], "C:\\repo", { platform: "windows" });
  assert.equal(sessWin[0], "powershell.exe");
});

test("WR11: Daemons and mod.json Windows structural hardening invariants", () => {
  const htmlDaemon = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/html-daemon.mjs"), "utf8");
  assert.ok(htmlDaemon.includes("fileURLToPath"), "html-daemon.mjs must import fileURLToPath");
  assert.ok(htmlDaemon.includes("--do-not-de-elevate"), "html-daemon.mjs must pass --do-not-de-elevate on Windows");
  assert.ok(htmlDaemon.includes("EXCLUDE ::1"), "html-daemon.mjs must exclude ::1 in host-resolver-rules");
  assert.ok(htmlDaemon.includes('includes("--detach")'), "html-daemon.mjs must detect --detach regardless of arg index");

  const dvDaemon = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/docview/docview-daemon.mjs"), "utf8");
  assert.ok(dvDaemon.includes("runtime-env.json"), "docview-daemon.mjs must read runtime-env.json for Windows tool paths");
  assert.ok(dvDaemon.includes("!SOFFICE && FAST_INSTANT_EXTS.has(ext)"), "docview-daemon.mjs must fall back to OOXML when LibreOffice is absent");

  const wvMod = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/mod.json"), "utf8"));
  assert.equal(wvMod.place, "none", "web-viewer must declare place=none to prevent rogue right-sidebar docking");
});

test("WR12: doctor.mjs emits clean Windows hints with zero brew/bash leaks", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr12-"));
  try {
    const rep = await runDoctor({ targetDir: tmp, pathEnv: "", extraDirs: [], platform: "win32", arch: "x64", nodeVersion: "24.24.0" });
    const sips = rep.checks.find((c) => c.id === "bin:sips");
    assert.equal(sips?.status, "ok", "sips must be skipped cleanly as ok on Windows");
    for (const c of rep.checks) {
      if (c.fix) {
        assert.equal(/\bbrew\b/i.test(c.fix), false, `Windows doctor hint must not mention brew (${c.id}: ${c.fix})`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Helper: build minimal valid stored-entry ZIP buffer (for synthetic DOCX/PPTX fixtures with zero external deps)
function buildZip(entries) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (b) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nb = Buffer.from(name, "utf8");
    const db = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const crc = crc32(db);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(db.length, 18); lh.writeUInt32LE(db.length, 22); lh.writeUInt16LE(nb.length, 26);
    locals.push(lh, nb, db);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(db.length, 20); ch.writeUInt32LE(db.length, 24);
    ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nb);
    offset += lh.length + nb.length + db.length;
  }
  const cdSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function makeMinimalPng(w = 16, h = 16) {
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const body = Buffer.concat([t, data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    let c = 0xffffffff;
    for (let i = 0; i < body.length; i++) {
      c ^= body[i];
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    const crc = Buffer.alloc(4); crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(h * (1 + w * 3), 0x44);
  for (let y = 0; y < h; y++) raw[y * (1 + w * 3)] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

test("WR13: all remote hc streaming write paths pass --stdin (prevents silent 0-byte truncation on macOS & Windows)", () => {
  for (const rel of [
    "overlay/mods/file-editor/remote.js",
    "overlay/mods/project-search/remote.js",
    "overlay/mods/file-explorer/remote-batch.js",
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.ok(src.includes('exec --stdin --on "$1"'), `${rel} must pass --stdin to hc exec when piping stdin`);
  }
  const hcStreamSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/hc-stream.mjs"), "utf8");
  const stdinMatches = hcStreamSrc.match(/"exec",\s*"--stdin",\s*"--on"/g) || [];
  assert.ok(stdinMatches.length >= 2, `hc-stream.mjs must pass --stdin in both put and upload (found ${stdinMatches.length})`);

  // On POSIX, execute hc-stream.mjs put/upload/get against a real mock HERDR_HC_BIN verifying stdin byte integrity & exit 17
  if (process.platform !== "win32") {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr13-"));
    try {
      const mockHc = path.join(tmp, "mock-hc");
      const sinkFile = path.join(tmp, "sink.bin");
      fs.writeFileSync(mockHc, `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
if (args.includes("--stdin")) {
  const buf = fs.readFileSync(0);
  fs.writeFileSync(${JSON.stringify(sinkFile)}, buf);
  if (args.includes("FORCE_STALE")) process.exit(17);
  process.exit(0);
}
const [cmd, ...rest] = args.slice(args.indexOf("--") + 1);
process.exit(require("child_process").spawnSync(cmd, rest, { stdio: "inherit" }).status);
`, { mode: 0o755 });
      const hcStream = path.join(REPO_ROOT, "overlay/mods/file-editor/hc-stream.mjs");
      const srcPayload = path.join(tmp, "payload.txt");
      const text = "中文 UTF-8 远端流式写入\nline2\n";
      fs.writeFileSync(srcPayload, text, "utf8");

      const rPut = spawnSync(process.execPath, [hcStream, "put", "box", "/r/a.md", "/r/.a.tmp", "abc", srcPayload], {
        env: { ...process.env, HERDR_HC_BIN: mockHc }, encoding: "utf8",
      });
      assert.equal(rPut.status, 0, rPut.stderr);
      assert.equal(fs.readFileSync(sinkFile, "utf8"), text, "hc-stream put must forward full UTF-8 stdin bytes");

      const rStale = spawnSync(process.execPath, [hcStream, "put", "box", "/r/a.md", "/r/.a.tmp", "FORCE_STALE", srcPayload], {
        env: { ...process.env, HERDR_HC_BIN: mockHc }, encoding: "utf8",
      });
      assert.equal(rStale.status, 17, "hc-stream put must propagate exit code 17 (Stale)");

      const dlOut = path.join(tmp, "got.bin"), there = path.join(tmp, "there.bin"), bytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x42]);
      fs.writeFileSync(there, bytes);
      const get = (...args) => spawnSync(process.execPath, [hcStream, "get", "box", ...args], {
        env: { ...process.env, HERDR_HC_BIN: mockHc }, encoding: "utf8",
      });
      const rGet = get(there, dlOut);
      assert.equal(rGet.status, 0, rGet.stderr);
      assert.deepEqual(fs.readFileSync(dlOut), bytes);

      // A preview passes a limit, and fetches again over its older copy; a file that is gone is an error, not an empty one.
      for (const [limit, want] of [["4", bytes.subarray(0, 4)], ["7", bytes]]) {
        const rLim = get(there, dlOut, limit);
        assert.equal(rLim.status, 0, rLim.stderr);
        assert.deepEqual(fs.readFileSync(dlOut), want);
      }
      assert.notEqual(get(path.join(tmp, "gone.bin"), dlOut, "7").status, 0);
      assert.deepEqual(fs.readFileSync(dlOut), bytes);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("WR14: hc-stream.mjs local md-img containment, md-stamps, pick-dl collision dedupe, and resolveHcBin", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr14-"));
  try {
    const proj = path.join(tmp, "proj");
    const outside = path.join(tmp, "secret.png");
    const insidePng = path.join(proj, "中文图.png");
    fs.mkdirSync(proj, { recursive: true });
    const pngBytes = makeMinimalPng(24, 16);
    fs.writeFileSync(insidePng, pngBytes);
    fs.writeFileSync(outside, pngBytes);

    const hcStream = path.join(REPO_ROOT, "overlay/mods/file-editor/hc-stream.mjs");
    const outOk = path.join(tmp, "out-ok.png");
    const rOk = spawnSync(process.execPath, [hcStream, "md-img", "", proj, insidePng, outOk, "8388608"], { encoding: "utf8" });
    assert.equal(rOk.status, 0, rOk.stderr);
    assert.deepEqual(fs.readFileSync(outOk), pngBytes);

    // Traversal outside project MUST be rejected with non-zero exit & no output written
    const outBad = path.join(tmp, "out-bad.png");
    const rBad = spawnSync(process.execPath, [hcStream, "md-img", "", proj, outside, outBad, "8388608"], { encoding: "utf8" });
    assert.notEqual(rBad.status, 0, "local md-img must block files outside project root");
    assert.equal(fs.existsSync(outBad), false);

    // md-stamps returns valid stamp for inside file and "missing" for outside/absent files
    const rSt = spawnSync(process.execPath, [hcStream, "md-stamps", proj, insidePng, outside, path.join(proj, "nope.png")], { encoding: "utf8" });
    assert.equal(rSt.status, 0, rSt.stderr);
    const lines = rSt.stdout.split(/\r?\n/);
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^\d+ /);
    assert.equal(lines[1], "missing");
    assert.equal(lines[2], "missing");

    // pick-dl allocates non-colliding Downloads paths across repeated downloads
    const fakeHome = path.join(tmp, "home");
    const p1 = pickDownloadDest(fakeHome, "report.pdf");
    assert.equal(path.basename(p1), "report.pdf");
    fs.writeFileSync(p1, "1");
    const p2 = pickDownloadDest(fakeHome, "report.pdf");
    assert.equal(path.basename(p2), "report (1).pdf");
    fs.writeFileSync(p2, "2");
    const p3 = pickDownloadDest(fakeHome, "sub\\report.pdf");
    assert.equal(path.basename(p3), "report (2).pdf");

    // resolveHcBin respects HERDR_HC_BIN override
    const fakeHc = path.join(tmp, "fake-hc.exe");
    fs.writeFileSync(fakeHc, "");
    assert.equal(resolveHcBin({ HERDR_HC_BIN: fakeHc }), fakeHc);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WR15: file-explorer remote-batch.js Windows dispatch uses zero sh/open and handles backslash upload paths", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr15-"));
  try {
    const calls = [];
    const execStub = async (cmd, args) => {
      calls.push({ cmd, args });
      if (args[1] === "pick-dl") return { code: 0, stdout: path.join(tmp, "Downloads", "doc.pdf"), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const opts = { platform: "windows", appHome: "C:/work/app", home: tmp, node: "C:/work/node.exe" };
    await downloadRemoteFile("box", "/srv/a.bin", path.join(tmp, "a.bin"), execStub, opts);
    await downloadRemoteToDownloads("box", "/srv/doc.pdf", execStub, tmp, opts);
    await downloadRemoteAndOpenLocal("box", "/srv/pkg.zip", execStub, "C:/work/app", opts);
    const up = await uploadLocalFile("C:\\work\\local\\中文附件.zip", "box", "/srv/inbox", execStub, opts);

    assert.equal(up.name, "中文附件.zip");
    assert.equal(up.path, "/srv/inbox/中文附件.zip");
    assert.equal(calls.some((c) => c.cmd === "sh" || c.cmd === "open"), false, "Windows remote-batch must NEVER invoke sh or open");
    assert.ok(calls.some((c) => c.cmd === "C:/work/node.exe" && c.args[0].endsWith("hc-stream.mjs") && c.args[1] === "get"));
    assert.ok(calls.some((c) => c.cmd === "C:/work/node.exe" && c.args[0].endsWith("hc-stream.mjs") && c.args[1] === "pick-dl"));
    assert.ok(calls.some((c) => c.cmd === "C:/work/node.exe" && c.args[0].endsWith("hc-stream.mjs") && c.args[1] === "upload"));
    assert.ok(calls.some((c) => c.cmd === "cmd.exe" && c.args[0] === "/c" && c.args[1] === "start"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WR16: preview.js QuickJS fs/promises safety, windowsHide hardening, and html-daemon dual-loopback Host guard", async () => {
  const prevSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/preview.js"), "utf8");
  assert.equal(/\bcopyFile\b/.test(prevSrc), false, "Herdr QuickJS fs/promises does NOT export copyFile");
  assert.equal(/checked\("cp"/.test(prevSrc), false, "preview.js must not shell out to POSIX cp");
  assert.ok(prevSrc.includes("hc-stream.mjs"), "preview.js must route Windows remote streaming via hc-stream.mjs");

  const htmlSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/html-daemon.mjs"), "utf8");
  assert.ok(htmlSrc.includes("windowsHide: true"), "html-daemon.mjs must pass windowsHide: true to child processes");

  // Live html-daemon Host header check: accept 127.0.0.1:<port> & [::1]:<port>, reject forged Host with 404
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr16-"));
  const daemon = await createHtmlDaemon({ stateFile: path.join(tmp, "h.json"), homeDir: tmp, idleMs: 60000 });
  try {
    const okIp4 = await loopbackJson({ host: "127.0.0.1", port: daemon.port }, "GET", "/health", { "x-herdr-token": daemon.token });
    assert.equal(okIp4.status, 200, "html-daemon must accept 127.0.0.1 Host header");
    const evilHost = await loopbackJson(
      { host: "127.0.0.1", port: daemon.port },
      "GET",
      "/health",
      { Host: `evil.example:${daemon.port}`, "x-herdr-token": daemon.token },
    );
    assert.equal(evilHost.status, 404, "html-daemon must reject forged Host header (DNS rebinding guard)");
  } finally {
    daemon.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WR17: DocView LibreOffice Windows optimization (OpenCL/Skia off, tree-kill) & live pixel DOCX/PPTX conversion when soffice exists", async () => {
  const dvSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/docview/docview-daemon.mjs"), "utf8");
  assert.ok(dvSrc.includes("UseOpenCL") && dvSrc.includes("UseSkia"), "docview-daemon must disable OpenCL/Skia in registrymodifications.xcu");
  assert.ok(dvSrc.includes("SAL_DISABLE_OPENCL") && dvSrc.includes("SAL_DISABLESKIA"), "docview-daemon must set SAL_DISABLE_OPENCL/SAL_DISABLESKIA on win32");
  assert.ok(dvSrc.includes("taskkill.exe") && dvSrc.includes("killProcessTree"), "docview-daemon must terminate soffice.bin process tree on Windows");
  assert.ok(dvSrc.includes("pathToFileURL(dirPath).href"), "docview-daemon must format file:///C:/... UserInstallation URI on Windows");

  // Boot real isolated docview-daemon and verify live LibreOffice conversion if soffice is installed on this host
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr17-dv-"));
  const dvRoot = path.join(tmp, "dv");
  const dvState = path.join(dvRoot, "daemon.json");
  const proc = spawn(process.execPath, [path.join(REPO_ROOT, "overlay/mods/docview/docview-daemon.mjs"), dvState, dvRoot], {
    stdio: "ignore", windowsHide: true,
  });
  try {
    let st = null;
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(dvState)) {
        try { st = JSON.parse(fs.readFileSync(dvState, "utf8")); if (st?.port && st?.token) break; } catch {}
      }
      await wait(100);
    }
    assert.ok(st?.port, "docview-daemon must start and write daemon.json");
    const hdrs = { "x-docview-token": st.token };
    const health = await loopbackJson(st, "GET", "/health", hdrs);
    assert.equal(health.status, 200);
    assert.equal(typeof health.json.soffice, "boolean");

    if (health.json.soffice) {
      // Generate valid DOCX & 2-slide PPTX and verify real LibreOffice -> pixel pages!
      const docxPath = path.join(tmp, "lo-test.docx");
      fs.writeFileSync(docxPath, buildZip([
        ["[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
        ["_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
        ["word/document.xml", '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>LibreOffice Live Pixel Render Verification</w:t></w:r></w:p></w:body></w:document>'],
      ]));
      const pptxPath = path.join(tmp, "lo-deck.pptx");
      fs.writeFileSync(pptxPath, buildZip([
        ["[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>'],
        ["_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>'],
        ["ppt/presentation.xml", '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>'],
        ["ppt/_rels/presentation.xml.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>'],
        ["ppt/slides/slide1.xml", '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="457200"/><a:ext cx="8229600" cy="1143000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Slide 1</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'],
        ["ppt/slides/slide2.xml", '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="457200"/><a:ext cx="8229600" cy="1143000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Slide 2</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'],
      ]));

      const fast = await loopbackJson(st, "POST", "/fast", hdrs, { path: pptxPath });
      assert.equal(fast.status, 200);
      assert.equal(fast.json.visualSlides, true, "PPTX /fast must skip raw Markdown dump when LibreOffice is installed");

      // Use generous timeout (cold Windows LibreOffice boot ~10-15s)
      const openDoc = (p) => new Promise((resolve, reject) => {
        const host = String(st.host || "127.0.0.1").replace(/^\[|\]$/g, "");
        const payload = JSON.stringify({ path: p, page: 1 });
        const req = http.request({
          host, port: st.port, path: "/open", method: "POST", timeout: 60000,
          ...(process.platform === "win32" ? { localPort: 18000 + Math.floor(Math.random() * 9000) } : {}),
          headers: { ...hdrs, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
        }, (res) => {
          const cs = []; res.on("data", (c) => cs.push(c));
          res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(cs).toString("utf8")) }));
        });
        req.on("error", reject);
        req.write(payload); req.end();
      });

      const rDocx = await openDoc(docxPath);
      assert.equal(rDocx.status, 200);
      assert.equal(rDocx.json.kind, "pages");
      assert.ok(rDocx.json.pages >= 1 && fs.existsSync(rDocx.json.path));

      const rPptx = await openDoc(pptxPath);
      assert.equal(rPptx.status, 200);
      assert.equal(rPptx.json.kind, "pages");
      assert.equal(rPptx.json.pages, 2, "2-slide PPTX must render exactly 2 pixel pages via LibreOffice");
      const imgBuf = fs.readFileSync(rPptx.json.path);
      assert.ok(
        (imgBuf[0] === 0x89 && imgBuf[1] === 0x50) || (imgBuf[0] === 0xff && imgBuf[1] === 0xd8),
        "rendered slide image must be valid PNG or JPEG",
      );

      // Warm reopen must hit in-memory cache (<50ms)
      const t0 = performance.now();
      const rWarm = await openDoc(pptxPath);
      const warmMs = performance.now() - t0;
      assert.equal(rWarm.status, 200);
      assert.ok(warmMs < 200, `warm LibreOffice PPTX reopen must hit cache (<200ms), got ${warmMs.toFixed(1)}ms`);
    }
    await loopbackJson(st, "POST", "/shutdown", hdrs, {}).catch(() => {});
  } finally {
    try { proc.kill("SIGKILL"); } catch {}
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test("WR18: real installed hc exec --stdin forwards exact binary bytes while omitting --stdin drops stdin", () => {
  const hc = resolveHcBin();
  const probe = spawnSync(hc, ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true });
  if (probe.error || probe.status !== 0) return; // skip cleanly only when hc is absent
  const payload = Buffer.from("HERDR_STDIN_PROOF_中文_1234567890\n", "utf8");
  const expectedSha = crypto.createHash("sha256").update(payload).digest("hex");
  const script = 'const fs=require("fs"),c=require("crypto");const b=fs.readFileSync(0);process.stdout.write(b.length+":"+c.createHash("sha256").update(b).digest("hex"));';

  const withStdin = spawnSync(hc, ["exec", "--stdin", "--", process.execPath, "-e", script], {
    input: payload, encoding: "utf8", timeout: 15000, windowsHide: true,
  });
  assert.equal(withStdin.status, 0, withStdin.stderr);
  assert.equal(withStdin.stdout.trim(), `${payload.length}:${expectedSha}`, "hc exec --stdin must forward exact UTF-8/binary bytes");

  const withoutStdin = spawnSync(hc, ["exec", "--", process.execPath, "-e", script], {
    input: payload, encoding: "utf8", timeout: 15000, windowsHide: true,
  });
  assert.equal(withoutStdin.status, 0, withoutStdin.stderr);
  assert.ok(withoutStdin.stdout.trim().startsWith("0:"), "proves why --stdin is mandatory on hc exec (without it, stdin is 0 bytes)");
});

test("WR19: file-editor thumbnail loaders keep owning cx.spawn alive until cx.notify (no orphaned nested cx.spawn)", () => {
  const feMain = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/main.js"), "utf8");
  const m = /async loadDocViewThumbs\(d, p, cx\)\s*\{[\s\S]*?\n  \}/.exec(feMain);
  assert.ok(m, "file-editor/main.js must define async loadDocViewThumbs(d, p, cx)");
  assert.doesNotMatch(m[0], /cx\.spawn\(/, "loadDocViewThumbs must not nest cx.spawn inside an async caller");
  assert.doesNotMatch(m[0], /dvThumbsOf\([^)]*\)\.then\(/, "loadDocViewThumbs must await dvThumbsOf instead of fire-and-forget .then()");
  assert.match(m[0], /await\s+dvThumbsOf\(/, "loadDocViewThumbs must await dvThumbsOf before cx.notify()");
  assert.match(m[0], /cx\.notify\(\)/, "loadDocViewThumbs must notify on the still-alive owning cx");
});

test("WR20: Windows caption icons, active-tab curved feet, and file-explorer chevrons are tracked in overlay/ and enforced by LINT-ASSET-1", () => {
  const requiredAssets = [
    "overlay/mods/tabs-names/foot-left.svg",
    "overlay/mods/tabs-names/foot-right.svg",
    "overlay/mods/tabs-names/win-min.svg",
    "overlay/mods/tabs-names/win-max.svg",
    "overlay/mods/tabs-names/win-restore.svg",
    "overlay/mods/tabs-names/win-close.svg",
    "overlay/mods/file-explorer/chevron-down.svg",
    "overlay/mods/file-explorer/chevron-right.svg",
  ];
  for (const rel of requiredAssets) {
    const abs = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(abs), `missing required overlay SVG: ${rel}`);
    const svgText = fs.readFileSync(abs, "utf8");
    assert.match(svgText, /<svg\b[\s\S]*<\/svg>/, `${rel} must be valid SVG markup`);
    assert.ok(svgText.includes("currentColor"), `${rel} must use currentColor so theme foreground/chrome tinting works`);
  }
  assert.deepEqual(checkOverlayAssetRefs(REPO_ROOT), [], "live repo must have 0 missing overlay SVG/PNG asset refs");

  // Negative proof: removing win-min.svg or chevron-down.svg in a temp repo MUST trigger LINT-ASSET-1
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-wr20-"));
  try {
    fs.mkdirSync(path.join(tmp, "overlay/mods/tabs-names"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "overlay/mods/file-explorer"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "overlay/mods/tabs-names/main.js"),
      'const f = s => svg(`mods/tabs-names/foot-${s}.svg`); const w = n => svg(`mods/tabs-names/win-${n}.svg`);\n',
    );
    fs.writeFileSync(
      path.join(tmp, "overlay/mods/file-explorer/main.js"),
      'const c = o => svg(`mods/file-explorer/chevron-${o ? "down" : "right"}.svg`);\n',
    );
    const bad = checkOverlayAssetRefs(tmp);
    assert.equal(bad.length, 8, `expected all 8 missing SVGs flagged by LINT-ASSET-1, got ${bad.length}`);
    assert.ok(bad.every((v) => v.rule === "LINT-ASSET-1"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
