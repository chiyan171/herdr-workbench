#!/usr/bin/env node
// Measure real WKWebView navigation with a CSS and JS content check against temporary fixtures.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const bin = process.argv[2] || path.join(process.env.HERDR_APP_HOME || path.join(homedir(), ".config/herdr-app"), "data/web-viewer/herdr-webview");
const dir = await mkdtemp(path.join(tmpdir(), "herdr-web-open-"));
const stateFile = path.join(dir, "daemon.json");
const css = "button { color: rgb(12, 34, 56) }";
const js = `window.addEventListener("load", () => {
  const button = document.querySelector("button");
  button.onclick = () => { button.textContent = "Clicked"; };
  button.click();
  if (getComputedStyle(button).color === "rgb(12, 34, 56)" && button.textContent === "Clicked") {
    document.title = document.body.dataset.ready;
  }
});`;
const page = (marker, heavy) => `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="style.css"><script src="app.js" defer></script></head>
<body data-ready="${marker}"><button>Run</button>${heavy ? "<article>Report row</article>".repeat(4000) : ""}</body></html>`;
const server = createServer((req, res) => {
  if (req.url === "/style.css") res.writeHead(200, { "content-type": "text/css" }).end(css);
  else if (req.url === "/app.js") res.writeHead(200, { "content-type": "text/javascript" }).end(js);
  else if (/^\/http-\d\.html$/.test(req.url)) {
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(page(req.url.slice(1, -5), false));
  } else res.writeHead(404).end();
});

async function until(check, description) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const state = await check();
    if (state) return state;
    await sleep(5);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

let child;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await Promise.all([writeFile(path.join(dir, "style.css"), css), writeFile(path.join(dir, "app.js"), js)]);
  const start = performance.now();
  child = spawn(bin, [stateFile, dir], { stdio: "ignore", env: { ...process.env, CFFIXED_USER_HOME: dir } });
  await once(child, "spawn");
  const st = await until(async () => {
    const raw = await readFile(stateFile, "utf8").catch((err) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    return raw && JSON.parse(raw);
  }, "daemon state");
  async function request(endpoint, body) {
    const headers = { "x-webview-token": st.token };
    const init = { headers, signal: AbortSignal.timeout(5000) };
    if (body) Object.assign(init, { method: "POST", body: JSON.stringify(body), headers: { ...headers, "content-type": "application/json" } });
    const res = await fetch(`http://127.0.0.1:${st.port}${endpoint}`, init);
    const data = await res.json();
    assert.ok(res.ok && data.ok, data.error || endpoint);
    return data;
  }
  await request("/health");
  console.log(`daemon spawn → health ${Math.round(performance.now() - start)} ms`);
  const localFile = async (id, marker = id) => {
    const file = path.join(dir, `${id}.html`);
    await writeFile(file, page(marker, true));
    return { file, readRoot: dir };
  };
  const open = (tabId, target) => request("/open", { ...target, tabId, visible: false });
  const loaded = (id, marker = id) => until(async () => {
    const s = await request(`/state?tabId=${id}`);
    assert.equal(s.error, "", `${id} failed navigation`);
    return !s.loading && s.title === marker;
  }, `${id} finished navigation with CSS and JS marker ${marker}`);
  const stats = (label, samples, budget) => {
    const sorted = samples.toSorted((a, b) => a - b);
    const max = sorted.at(-1);
    console.log(`${label}: n=${samples.length} median=${sorted[Math.floor(samples.length / 2)].toFixed(1)} ms max=${max.toFixed(1)} ms raw=[${samples.map((ms) => ms.toFixed(1)).join(", ")}]`);
    if (max > budget) process.exitCode = 1;
  };

  const cold = await localFile("cold");
  let t = performance.now();
  await open("cold", cold);
  await loaded("cold");
  stats("HTML report on new daemon (open → ready)", [performance.now() - t], 1000);
  for (const kind of ["html-report", "http"]) {
    const fresh = [], reopen = [], restore = [];
    for (let i = 0; i < 5; i++) {
      const id = `${kind}-${i}`;
      const target = kind === "http" ? { url: `http://127.0.0.1:${server.address().port}/${id}.html` } : await localFile(id);
      t = performance.now();
      await open(id, target);
      await loaded(id);
      fresh.push(performance.now() - t);
      for (const tabId of ["cold", id]) {
        t = performance.now();
        const s = await request("/sync", { activeTabId: tabId, visible: false });
        assert.equal(s.title, tabId);
        assert.equal(s.loading, false);
        restore.push(performance.now() - t);
      }
      await request("/close", { tabId: id });
      t = performance.now();
      await open(id, target);
      await loaded(id);
      reopen.push(performance.now() - t);
      await request("/close", { tabId: id });
    }
    stats(`${kind} fresh navigation`, fresh, 1000);
    stats(`${kind} closed → reopened and ready`, reopen, 1000);
    stats(`${kind} tab switch with loaded content`, restore, 100);
  }
  await localFile("cold", "updated");
  t = performance.now();
  await open("cold", { ...cold, force: true });
  await loaded("cold", "updated");
  stats("HTML source update → ready", [performance.now() - t], 1000);

  const changing = await localFile("changing");
  assert.equal((await request("/preload", { ...changing, visible: false })).preloaded, true);
  const replacement = await localFile("replacement");
  await rename(replacement.file, changing.file);
  assert.equal((await open("changing", changing)).adoptedPreload, false, "Replaced HTML must skip the old preload");
  await loaded("changing", "replacement");

  const stable = await localFile("stable");
  assert.equal((await request("/preload", { ...stable, visible: false })).preloaded, true);
  t = performance.now();
  assert.equal((await open("stable", stable)).adoptedPreload, true, "Unchanged HTML must retain preload adoption");
  stats("Unchanged HTML preload adoption (open → slot)", [performance.now() - t], 100);
  await loaded("stable");
} finally {
  server.close();
  child?.kill();
  await rm(dir, { recursive: true, force: true });
}
