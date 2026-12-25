// The small programs and rules under the Files panel: how they are started, asked, and given up.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mulberry32 } from "./fuzz-rng.mjs";
import * as remote from "../overlay/mods/file-explorer/remote-batch.js";
import { scanDocuments } from "../overlay/mods/file-explorer/docs.js";
import { countHostStart } from "../overlay/mods/file-editor/link-router.js";
import { daemonFetch } from "../overlay/mods/file-editor/platform-runtime.js";

const mods = fileURLToPath(new URL("../overlay/mods", import.meta.url));
const rnd = (seed) => { const r = mulberry32(seed), int = (n) => Math.floor(r() * n); return { r, int, pick: (list) => list[int(list.length)] }; };

test("FH1: a program does the same through any links to it, as in a home whose ~/.config is one", { skip: process.platform === "win32" && "POSIX links" }, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "files-helpers-")));
  try {
    const run = (file) => { const r = spawnSync(process.execPath, [file], { encoding: "utf8", cwd: tmp }); return { code: r.status, said: r.stderr.split("\n").find((l) => /Error|Unknown/.test(l)) ?? "" }; };
    for (const [n, program] of ["docview/ooxml.mjs", "file-explorer/doc-index.mjs", "file-explorer/fs-ops.mjs", "go-to-file/list-files.mjs", "project-search/search-files.mjs"].entries()) {
      // Asked for nothing it complains; a program that takes itself for a library says nothing and ends well.
      const want = run(path.join(mods, program)); assert.notEqual(want.code, 0, program);
      for (let seed = n * 10 + 1; seed <= n * 10 + 3; seed++) {
        const g = rnd(seed), rest = program.split("/"); let at = mods; const cut = g.int(3); for (let i = 0; i < cut; i++) at = path.join(at, rest.shift());
        for (let i = 0, links = 1 + g.int(3); i < links; i++) { const to = path.join(tmp, `${seed} ${i} ${g.pick(["é", "it's", "#x", "100%"])}${rest.length ? "" : ".mjs"}`); fs.symlinkSync(at, to); at = to; }
        const file = path.join(at, ...rest); assert.deepEqual(run(g.int(2) ? file : path.relative(tmp, file)), want, `seed ${seed}: ${file}`);
      }
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("FH2: on Windows a request that changes something arrives once at most, and arrives when any way is open", async () => {
  const real = globalThis.fetch, app = fs.mkdtempSync(path.join(os.tmpdir(), "files-helpers-")); let answered = 0;
  try {
    for (let seed = 1; seed <= 400; seed++) {
      const g = rnd(seed), method = g.pick(["POST", "POST", "GET"]), blocked = g.int(3) === 0, body = method === "POST" ? JSON.stringify({ seed, more: "x".repeat(g.pick([0, 10, 25000])) }) : undefined; let arrived = 0;
      const arrive = (at, how, sent) => { if (at === "/health") return { ok: true, status: 200, text: "{}" }; arrived++; assert.equal(how, method, `seed ${seed}`); if (method === "POST") assert.equal(sent, body, `seed ${seed}`); return { ok: true, status: 200, text: `{"n":${seed}}` }; };
      globalThis.fetch = async (u, o = {}) => {
        const at = new URL(u).pathname; if (blocked) throw new Error("blocked");
        const when = g.pick(["never", "never", "before", "after"]); if (when === "before") throw new Error("reset");
        const a = arrive(at, o.method ?? "GET", o.body); if (when === "after") throw new Error("reset after it arrived");
        return { ok: a.ok, status: a.status, json: async () => JSON.parse(a.text), text: async () => a.text };
      };
      const exec = async (_cmd, args) => {
        if (!String(args[0]).endsWith("win-loopback-rpc.mjs")) return { code: 0, stdout: "C:\\node.exe", stderr: "" };
        const spec = JSON.parse(args[1].startsWith("@") ? fs.readFileSync(args[1].slice(1), "utf8") : args[1]), a = arrive(spec.path, spec.method, spec.body);
        return { code: 0, stdout: JSON.stringify(a), stderr: "" };
      };
      let got = null; try { got = await (await daemonFetch({ port: 1, host: "127.0.0.1" }, "/change", { method, body }, { exec, home: app, appHome: app, platform: "windows" })).json(); } catch {}
      const say = `seed ${seed}, ${method}, ${blocked ? "blocked" : "open"}: arrived ${arrived} times, ${JSON.stringify(got)}`;
      if (method === "POST") assert.ok(arrived <= 1, say);
      if (blocked) { assert.equal(got?.n, seed, say); assert.equal(arrived, 1, say); answered++; }
      if (got) assert.ok(arrived >= 1, say);
    }
    assert.ok(answered > 50);
  } finally { globalThis.fetch = real; fs.rmSync(app, { recursive: true, force: true }); }
});

test("FH3: the web host that never comes up is started five times, and again only once a person asks or it has run for a minute", () => {
  for (let seed = 1; seed <= 300; seed++) {
    const g = rnd(seed); let now = 1e6, starts = null, bad = 0;
    for (let step = 0; step < 40; step++) {
      now += g.pick([10, 900, 30000, 3600000]); if (g.int(12) === 0) { starts = null; bad = 0; }
      let ok = true; try { starts = countHostStart(starts, now); } catch { ok = false; }
      assert.equal(ok, bad < 5, `seed ${seed}, step ${step}: start ${bad + 1}`); if (!ok) continue;
      bad++;
      if (g.int(4) === 0) { starts = { ...starts, up: true }; if (g.int(2)) { now += 60001 + g.int(1e6); bad = 0; } else { now += g.int(200); /* it ends at once: the next start is one more */ const next = 5 - bad; assert.ok(next >= 0); starts = { at: starts.at }; } }
    }
  }
});

test("FH4: a machine that stops answering at any call ends the call, and a sync left behind does not hold up the next", async () => {
  const calls = {
    list: (e, o) => remote.batchListDirsRemote("/r", ["", "a"], "box", e, o), more: (e, o) => remote.batchPrefetchChildren("/r", ["a", "b"], "box", e, o), sync: (e, o) => remote.batchSyncRemote("/r", ["a"], "box", e, o),
    git: (e, o) => remote.batchGitStatusRemote("/r", "box", e, o), refresh: (e, o) => remote.batchRefreshRemote("/r", ["a"], "box", e, o), docs: (e, o) => scanDocuments("/r", "box", e, 100, o),
  };
  await Promise.all(Array.from({ length: 60 }, async (_, i) => {
    const seed = i + 1, g = rnd(seed), name = g.pick(Object.keys(calls)), good = g.int(3), timeoutMs = 1000 + g.int(20000); let asked = 0, longest = 0;
    const exec = () => (asked++ < good ? Promise.resolve(g.pick([{ code: 127, stdout: "", stderr: "no sh" }, { code: 0, stdout: "junk", stderr: "" }])) : new Promise(() => {}));
    const ended = await Promise.race([calls[name](exec, { sleepFn: (ms) => { longest = Math.max(longest, ms); return new Promise((r) => setTimeout(r, 5)); }, timeoutMs }).then(() => "answer", () => "error"), new Promise((r) => setTimeout(() => r("nothing"), 1200))]);
    assert.notEqual(ended, "nothing", `seed ${seed}: ${name} waits for ever after ${good} answers`); assert.ok(longest <= 60000, `seed ${seed}: ${name} waits ${longest} ms`);
  }));
  for (let seed = 1; seed <= 300; seed++) {
    const g = rnd(seed), now = 1e9, most = 5000 + g.int(40000), all = Array.from({ length: g.int(8) }, (_, i) => { const age = g.int(90000), left = g.int(60000) - 30000; return [`k${i}`, g.pick([Promise.resolve(), { startedAt: now - age, deadlineAt: now + left }, { startedAt: now - age }, { promise: null }]), age, left]; });
    const map = new Map(all.map(([k, v]) => [k, v])); remote.pruneStaleInFlightMap(map, now, most);
    for (const [k, v, age, left] of all) assert.equal(map.has(k), Boolean(v.startedAt && v.deadlineAt && left > 0 && age < most), `seed ${seed}, ${k}: ${JSON.stringify(v)}, begun ${age} ms ago, ${left} ms left of ${most}`);
  }
});
