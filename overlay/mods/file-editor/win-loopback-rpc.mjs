#!/usr/bin/env node
// Resilient Windows loopback HTTP client using explicit non-ephemeral localPort (18000..27000).
// Only invoked as a fallback on Windows when native fetch() fails due to OS ephemeral port exhaustion (49152..65535).
import http from "node:http";
import fs from "node:fs";

let rawArg = process.argv[2] || "";
let tempFile = "";
if (rawArg.startsWith("@")) {
  tempFile = rawArg.slice(1);
  try { rawArg = fs.readFileSync(tempFile, "utf8"); } catch (e) {
    process.stderr.write(`read payload failed: ${e?.message ?? e}\n`);
    process.exit(2);
  }
}
let reqSpec;
try { reqSpec = JSON.parse(rawArg); } catch (e) {
  process.stderr.write(`invalid json payload: ${e?.message ?? e}\n`);
  process.exit(2);
} finally {
  if (tempFile) try { fs.unlinkSync(tempFile); } catch {}
}

const host = String(reqSpec.host || "127.0.0.1").replace(/^\[|\]$/g, "");
const port = Number(reqSpec.port) || 0;
const method = String(reqSpec.method || "GET").toUpperCase();
const ep = String(reqSpec.path || "/");
const timeoutMs = Math.max(500, Math.min(180000, Number(reqSpec.timeoutMs) || 10000));
const bodyBuf = reqSpec.body !== undefined && reqSpec.body !== null ? Buffer.from(String(reqSpec.body), "utf8") : null;
const headers = { ...(reqSpec.headers && typeof reqSpec.headers === "object" ? reqSpec.headers : {}) };
if (bodyBuf !== null && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
  headers["Content-Length"] = String(bodyBuf.length);
}

let lastErr = null;
for (let attempt = 0; attempt < 10; attempt++) {
  const localPort = 18000 + Math.floor(Math.random() * 9000);
  try {
    const out = await new Promise((resolve, reject) => {
      const req = http.request({ host, port, method, path: ep, localPort, headers, timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode || 0, text });
        });
      });
      req.on("error", reject);
      req.on("timeout", () => req.destroy(new Error(`timeout (${timeoutMs}ms)`)));
      if (bodyBuf !== null) req.write(bodyBuf);
      req.end();
    });
    // exit() drops what a pipe has not taken yet: a long answer would end after 64 KB.
    await new Promise((done) => process.stdout.write(JSON.stringify(out), done));
    process.exit(0);
  } catch (e) {
    lastErr = e;
    if (e?.code === "EADDRINUSE" && attempt < 9) continue;
    break;
  }
}
process.stderr.write(`${lastErr?.code || "ERR"}: ${lastErr?.message || lastErr}\n`);
process.exit(1);
