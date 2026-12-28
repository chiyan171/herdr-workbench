// CR1-CR2: what the workers ask the core: a text or a key arrives once or not at all, whatever becomes of the answer, and
// under nobody's name.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createFastHcRunner } from "../overlay/mods/session-manager/hc-rpc.mjs";
import { dice } from "./fuzz-rng.mjs";

const posix = { skip: process.platform === "win32" };
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-core-"));
process.on("exit", () => fs.rmSync(DIR, { recursive: true, force: true }));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
/**
 * The core as it is: it answers the requests of one connection in turn, and a send that it holds back is dropped when its
 * connection closes. `fate(text)`: what becomes of a request. Beside it an `hc` that types what it is told.
 */
const SHARED_HC = path.join(DIR, "hc");
fs.writeFileSync(SHARED_HC, `#!/bin/sh\nfor last; do :; done\nprintf '%s|%s\\n' "$HC_TERMINAL_ID$HC_SCOPE$HC_TERMINAL_SOCKET" "$last" >> "$HC_LOG"\n`, { mode: 0o755 });
async function core(fate) {
  const sock = path.join(DIR, `c${++n}.sock`), log = path.join(DIR, `hc${n}.log`), typed = [], conns = new Set();
  fs.writeFileSync(log, "");
  const server = net.createServer((conn) => {
    conns.add(conn);
    let line = Promise.resolve(), buf = "", open = true;
    conn.on("close", () => { open = false; }).on("error", () => {}).on("data", (chunk) => {
      buf += chunk;
      for (let at; (at = buf.indexOf("\n")) >= 0; buf = buf.slice(at + 1)) {
        const msg = JSON.parse(buf.slice(0, at));
        line = line.then(async () => {
          const text = msg.params.text ?? msg.params.keys?.join(" "), f = text === undefined ? { ms: 0 } : fate(text);
          const say = (o) => { if (open) conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...o })}\n`); };
          if (f.how === "breaks") return conn.destroy();
          if (f.how === "refuses") return say({ error: { code: -32000, message: "no such terminal" } });
          if (f.how === "holds") await wait(f.ms);
          if (!open) return;
          if (text !== undefined) typed.push(text);
          if (f.how !== "holds") await wait(f.ms);
          say({ result: text === undefined ? { address: "t1", state: "live" } : {} });
        });
      }
    });
  });
  await new Promise((r) => server.listen(sock, r));
  const runner = createFastHcRunner({ hcBin: SHARED_HC, socketPath: sock, env: { PATH: process.env.PATH, HC_LOG: log, HC_TERMINAL_ID: "t7", HC_SCOPE: "space", HC_TERMINAL_SOCKET: "/x" } });
  return { runner, typed, byHc: () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => l.split("|")), close: () => { runner.close(); for (const c of conns) c.destroy(); server.close(); } };
}

test("CR1: a text or key is typed once, or it failed and is never typed later", posix, async () => {
  await Promise.all(Array.from({ length: 24 }, async (_, i) => {
    const seed = 20274800 + i, d = dice(seed), fates = new Map(), c = await core((text) => fates.get(text));
    try {
      const jobs = Array.from({ length: 1 + d.int(5) }, (_, k) => {
        const key = d.chance(0.3), text = key ? `f${k + 1}` : `text ${k}`, how = d.pick(["answers", "answers", "late", ...(key ? [] : ["holds"]), "refuses", "breaks"]);
        fates.set(text, { how, ms: how === "answers" ? d.int(60) : 1800 });
        return { text, how, args: key ? ["keys", "t1", text] : ["send", ...(d.chance(0.5) ? ["--force"] : []), "t1", text] };
      });
      // Keys share the connection of the questions: one at a time, as the workers do.
      const said = [], one = async (j) => { said[jobs.indexOf(j)] = (await c.runner.hcExec(j.args, 1000)).code; };
      await Promise.all(jobs.filter((j) => j.args[0] === "send").map(one));
      for (const j of jobs.filter((j) => j.args[0] === "keys")) { await one(j); if (j.how === "late") await wait(900); }
      await wait(1900);
      const hc = c.byHc();
      for (const [k, { text, how }] of jobs.entries()) {
        const told = `seed ${seed}: "${text}" of ${jobs.length}, the core ${how}`, times = c.typed.filter((x) => x === text).length + hc.filter(([, x]) => x === text).length;
        assert.equal(times, how === "holds" || how === "refuses" ? 0 : 1, told);
        assert.equal(said[k] === 0, how === "answers" || how === "breaks", told);
      }
      assert.deepEqual(hc.filter(([who]) => who), [], `seed ${seed}: sent under the name of the terminal it was started from`);
    } finally { c.close(); }
  }));
});

test("CR2: many texts at once wait for none of the others, and a question asked meanwhile is answered at once", posix, async () => {
  await Promise.all(Array.from({ length: 6 }, async (_, i) => {
    const seed = 20274900 + i, d = dice(seed), many = 4 + d.int(6), c = await core(() => ({ how: "answers", ms: 600 }));
    try {
      const sends = Array.from({ length: many }, (_, k) => c.runner.hcExec(["send", "t1", `text ${k}`], 1700)), at = Date.now();
      assert.equal((await c.runner.hcGet("t1"))?.state, "live", `seed ${seed}`);
      assert.ok(Date.now() - at < 500, `seed ${seed}: the question waited ${Date.now() - at} ms`);
      assert.deepEqual((await Promise.all(sends)).map((r) => r.code), Array(many).fill(0), `seed ${seed}: ${many} at once`);
      assert.equal(c.typed.length, many, `seed ${seed}`);
    } finally { c.close(); }
  }));
});
