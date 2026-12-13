#!/usr/bin/env node
// Measure the actual DocView protocol against user-supplied fixtures and isolated caches.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const on = process.env.HERDR_BENCH_ON || null;
const files = process.argv.slice(2).map((file) => {
  if (on) assert.ok(path.isAbsolute(file), "HERDR_BENCH_ON requires absolute remote paths");
  return path.resolve(file);
});
assert.ok(files.length, "Usage: node scripts/bench-doc-open.mjs <file>…");
const target = process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config/herdr-app");
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-bench-doc-open-"));
const stateFile = path.join(temp, "daemon.json");
const daemonFile = fileURLToPath(new URL("../overlay/mods/docview/docview-daemon.mjs", import.meta.url));
let worker, closed;
let state;
try {
  for (const bin of ["herdr-docrender", "herdr-loconvert"]) {
    const installed = path.join(target, "data/docview", bin);
    const copy = path.join(temp, bin);
    const st = await fs.stat(installed).catch((error) => { if (error.code !== "ENOENT") throw error; });
    if (st) {
      await fs.copyFile(installed, copy);
      await fs.utimes(copy, st.atime, st.mtime);
    }
  }
  const startup = performance.now();
  worker = spawn(process.execPath, [daemonFile, stateFile, temp], { stdio: ["ignore", "ignore", "inherit"] });
  closed = once(worker, "exit");
  for (let i = 0; i < 500; i++) {
    if (worker.exitCode !== null) throw new Error(`DocView exited with code ${worker.exitCode}`);
    const raw = await fs.readFile(stateFile, "utf8").catch((error) => { if (error.code !== "ENOENT") throw error; });
    if (raw) { state = JSON.parse(raw); break; }
    await delay(10);
  }
  assert.equal(state?.pid, worker.pid, "DocView failed to publish daemon state");
  const serverMs = performance.now() - startup;
  const request = async (endpoint, data) => {
    const start = performance.now();
    const res = await fetch(`http://127.0.0.1:${state.port}/${endpoint}`, {
      method: data === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "x-docview-token": state.token },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(120000),
    });
    const result = await res.json();
    assert.ok(res.ok, result.error);
    return { ms: Number((performance.now() - start).toFixed(1)), result };
  };
  const verify = async ({ kind, state, width, height, path: image, text, loaded, sheet }) => {
    assert.equal(state, "ready");
    if (kind === "pages" || kind === "image") {
      assert.ok(width > 0 && height > 0 && (await fs.stat(image)).size > 0);
    } else if (kind === "markdown") {
      assert.ok(text.length);
    } else if (kind === "sheet") {
      assert.ok(loaded[sheet]);
    } else {
      assert.fail(`Unexpected preview kind ${kind}`);
    }
  };
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, serverMs: +serverMs.toFixed(1), capabilities: (await request("health")).result }));
  for (const file of files) {
    const base = { path: file, on };
    const openStarted = performance.now();
    const fast = /\.(docx?|docm|odt|pptx?|pptm|ppsx|odp|rtf)$/i.test(file) ? await request("fast", base) : null;
    if (fast?.result.state === "ready") await verify(fast.result);
    const opened = fast?.result.kind === "pages" ? fast : await request("open", base);
    const completeMs = Number((performance.now() - openStarted).toFixed(1));
    await verify(opened.result);
    const repeats = [];
    for (let i = 0; i < 10; i++) {
      const warm = await request(fast ? "fast" : "open", base);
      await verify(warm.result);
      assert.equal(warm.result.key, opened.result.key);
      assert.equal(warm.result.kind, opened.result.kind);
      repeats.push(warm.ms);
    }
    repeats.sort((a, b) => a - b);
    const { kind, key, pdf, pages } = opened.result;
    let pageMs;
    if (kind === "pages" && pages > 1) {
      const next = await request("page", { key, pdf, page: 2 });
      assert.equal(next.result.page, 2);
      assert.ok((await fs.stat(next.result.path)).size > 0);
      pageMs = next.ms;
    }
    console.log(JSON.stringify({ format: path.extname(file), bytes: opened.result.size, fastKind: fast?.result.kind, fastMs: fast?.ms, firstMs: fast?.result.state === "ready" ? fast.ms : completeMs, completeMs, warmP50: repeats[4], warmP95: repeats[9], pageMs, pages, lokConverts: (await request("health")).result.lokConverts }));
  }
} finally {
  if (worker?.exitCode === null) worker.kill("SIGTERM");
  await closed;
  await fs.rm(temp, { recursive: true, force: true });
}
