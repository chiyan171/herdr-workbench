#!/usr/bin/env node
// Persistent Herdr Browser Annotator Daemon:
// - Discovers live terminal-browser CDP tabs via node:sqlite (readOnly)
// - Injects Shadow-DOM Element Picker + Screenshot Canvas Annotator via CDP Runtime.addBinding (the page keeps its CSP)
// - Captures HiDPI PNGs, prunes old captures (>100), and dispatches structured fix prompts to Herdr Agents via hc send/put

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildFixPrompt, discoverDbRoots, normalizeAnnotation, normalizeWebPrefs, parseAgentTerminals, pasteSafe, screenshotInPrompt,
} from "./annotator-core.js";
import { CHILD_FRAME_PICKER_SCRIPT, COMPONENT_NAME_SCRIPT, OVERLAY_SCRIPT, OVERLAY_VERSION } from "./annotator-overlay.js";

const HOME = os.homedir();
const MAX_BODY_BYTES = 64 * 1024 * 1024; // a full-screen Retina picture can pass 16 MB as base64
const DAEMON_VERSION = 2; // whoever asks this daemon replaces one that says another number; 2 has /resend
const MAX_CAPTURES = 100;
const MAX_HISTORY = 100;
const LAUNCHAGENT_LABEL = "dev.herdr.workbench.annotator";
const LAUNCHAGENT_PLIST = path.join(HOME, "Library/LaunchAgents", `${LAUNCHAGENT_LABEL}.plist`);

// Self-contained, idempotent CDP compat patch for terminal-browser offscreen Electron:
// 1) Hides duplicate ::picker-icon injected by terminal-browser's `appearance: base-select !important`
//    on <select> elements that already draw custom arrows (while keeping base-select dropdown functional).
// 2) Applies optional reflowing zoom preset (110% / 125%) on main frame only (never double-zooming iframes).
export function buildCompatPatchScript(prefs = {}) {
  const clean = normalizeWebPrefs(prefs);
  return `(() => {
    const cfg = ${JSON.stringify(clean)};
    const ATTR = "data-herdr-custom-select";
    function markCustomSelects(enabled) {
      const list = document.getElementsByTagName ? document.getElementsByTagName("select") : document.querySelectorAll("select");
      if (!list || !list.length) return;
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (!enabled) { el.removeAttribute(ATTR); continue; }
        let custom = false;
        try {
          const cs = getComputedStyle(el);
          const bg = String(cs.backgroundImage || "");
          const pr = parseFloat(cs.paddingRight) || 0;
          if ((bg && bg !== "none") || pr >= 24) custom = true;
        } catch {}
        if (custom) el.setAttribute(ATTR, "1");
        else el.removeAttribute(ATTR);
      }
    }
    function apply(nextCfg) {
      const c = nextCfg || cfg;
      window.__herdrTbCompatPrefs = c;
      const isTop = window === window.top;
      const zoomVal = isTop ? (c.viewportPreset === "zoom-110" ? "1.1" : c.viewportPreset === "zoom-125" ? "1.25" : "") : "";
      let css = "";
      if (c.layoutFix !== false) {
        css += "select[" + ATTR + '="1"]::picker-icon { display: none !important; content: "" !important; width: 0 !important; margin: 0 !important; padding: 0 !important; }\\n';
      }
      if (zoomVal) {
        css += "html { zoom: " + zoomVal + "; }\\n";
      }
      // Not a <style>: a page's CSP blocks those.
      let sheet = window.__herdrTbCompatSheet;
      if (!sheet) {
        sheet = window.__herdrTbCompatSheet = new CSSStyleSheet();
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      }
      sheet.replaceSync(css);
      markCustomSelects(c.layoutFix !== false);
    }
    window.__herdrTbCompatApply = apply;
    if (!window.__herdrLazyKeyBound) {
      window.__herdrLazyKeyBound = true;
      document.addEventListener("keydown", (ev) => {
        if (!ev.isTrusted || !ev.altKey || ev.ctrlKey || ev.metaKey || ev.code !== "KeyA") return;
        if (window.__herdrAnnotatorSetVisibility) return;
        ev.preventDefault();
        try { window.__herdrAnnotatorBridge?.(JSON.stringify({ reqId: "lazy", action: "lazy_expand", payload: {} })); } catch {}
      }, true);
    }
    if (!window.__herdrTbCompatObserver && typeof MutationObserver === "function") {
      let tm = null;
      const obs = new MutationObserver((muts) => {
        if (tm) return;
        const cur = window.__herdrTbCompatPrefs;
        if (!cur || cur.layoutFix === false) return;
        let hasSelect = false;
        for (let i = 0; i < muts.length && !hasSelect; i++) {
          const added = muts[i]?.addedNodes;
          if (!added) continue;
          for (let j = 0; j < added.length; j++) {
            const n = added[j];
            if (n?.nodeType === 1 && (n.tagName === "SELECT" || n.querySelector?.("select"))) { hasSelect = true; break; }
          }
        }
        if (!hasSelect) return;
        tm = setTimeout(() => { tm = null; markCustomSelects(true); }, 80);
      });
      const startObs = () => {
        if (document.documentElement) obs.observe(document.documentElement, { childList: true, subtree: true });
      };
      if (document.documentElement) startObs();
      else document.addEventListener("DOMContentLoaded", startObs, { once: true });
      window.__herdrTbCompatObserver = obs;
    }
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => apply(window.__herdrTbCompatPrefs || cfg), { once: true });
    }
    apply(cfg);
  })();`;
}

// Whatever sits in the page's own world, the page can call. The bridge and our scripts get a world of their own.
const WORLD = "herdr-annotator";
async function evaluateInWorld(send, frameId, expression, opts = {}) {
  const { executionContextId } = await send("Page.createIsolatedWorld", { frameId, worldName: WORLD });
  return send("Runtime.evaluate", { contextId: executionContextId, expression, ...opts });
}

const LOCAL_APP = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
const EXTRA_PATH = (process.platform === "win32" ? [
  path.join(LOCAL_APP, "Programs", "herdr-core"),
  path.join(LOCAL_APP, "Programs", "herdr-app"),
  path.join(LOCAL_APP, "Programs", "nodejs"),
  path.join(HOME, ".local", "bin"),
  path.dirname(process.execPath),
] : [
  path.join(HOME, ".local/bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  path.dirname(process.execPath),
]).filter(Boolean);
const CHILD_ENV = { ...process.env, PATH: [...EXTRA_PATH, process.env.PATH || ""].filter(Boolean).join(path.delimiter) };
delete CHILD_ENV.HC_TERMINAL_ID;
delete CHILD_ENV.HC_SCOPE;
delete CHILD_ENV.HC_TERMINAL_SOCKET;

function findDbFiles(homeDir = HOME) {
  const out = [];
  for (const root of discoverDbRoots(homeDir)) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.startsWith("terminal-browser")) continue;
      const db = path.join(root, ent.name, "terminal-browser.db");
      if (fs.existsSync(db)) out.push(db);
    }
  }
  return out;
}

const dbPortsCache = new Map(); // dbFile -> { sig, rows: [{ pid, port }] }
let sqliteModCache = undefined;

async function discoverCdpPorts(homeDir = HOME, { fresh = false } = {}) {
  const ports = new Set();
  if (sqliteModCache === undefined) {
    try { sqliteModCache = await import("node:sqlite"); } catch { sqliteModCache = null; }
  }
  if (!sqliteModCache) return [];
  for (const dbFile of findDbFiles(homeDir)) {
    let sig = "";
    try {
      const st = fs.statSync(dbFile);
      let walMt = 0;
      try { walMt = fs.statSync(`${dbFile}-wal`).mtimeMs; } catch {}
      sig = `${st.mtimeMs}:${st.size}:${walMt}`;
    } catch { continue; }
    let cached = !fresh ? dbPortsCache.get(dbFile) : null;
    if (!cached || cached.sig !== sig) {
      let db = null;
      const rows = [];
      try {
        db = new sqliteModCache.DatabaseSync(dbFile, { readOnly: true });
        for (const r of db.prepare("SELECT pid, cdp_port FROM instances WHERE cdp_port IS NOT NULL").all()) {
          const pid = Number(r.pid), port = Number(r.cdp_port);
          if (port >= 1024 && port <= 65535 && Number.isInteger(pid) && pid > 0) rows.push({ pid, port });
        }
      } catch {} finally {
        try { db?.close(); } catch {}
      }
      cached = { sig, rows };
      dbPortsCache.set(dbFile, cached);
    }
    for (const r of cached.rows) {
      try { process.kill(r.pid, 0); ports.add(r.port); } catch {}
    }
  }
  return [...ports];
}

async function listCdpTargets(homeDir = HOME, { fresh = false } = {}) {
  const ports = await discoverCdpPorts(homeDir, { fresh });
  const targets = [];
  await Promise.all(ports.map(async (port) => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
      if (!r.ok) return;
      const arr = await r.json();
      for (const t of Array.isArray(arr) ? arr : []) {
        if ((t.type !== "page" && t.type !== "iframe") || !t.webSocketDebuggerUrl) continue;
        const uStr = String(t.url || "");
        if (uStr.startsWith("devtools://") || uStr === "about:blank") continue;
        targets.push({
          id: String(t.id),
          type: String(t.type),
          cdpPort: port,
          title: String(t.title || uStr || "Untitled"),
          url: uStr,
          wsUrl: String(t.webSocketDebuggerUrl),
        });
      }
    } catch {}
  }));
  return targets;
}

function listLiveAgents() {
  const r = spawnSync("herdr-app", ["ls"], { encoding: "utf8", env: CHILD_ENV, timeout: 4000 });
  if (r.status === 0 && r.stdout) {
    try { return parseAgentTerminals(JSON.parse(r.stdout)).filter((a) => a.isAgent); } catch {}
  }
  return [];
}

function saveBase64Png(capturesDir, base64OrDataUrl) {
  const raw = String(base64OrDataUrl ?? "").replace(/^data:image\/\w+;base64,/, "").trim();
  if (!raw) return "";
  fs.mkdirSync(capturesDir, { recursive: true });
  const file = path.join(capturesDir, `annot-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.png`);
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, Buffer.from(raw, "base64"));
  fs.renameSync(tmp, file);
  // Prune old captures beyond MAX_CAPTURES
  try {
    const files = fs.readdirSync(capturesDir)
      .filter((f) => f.endsWith(".png"))
      .map((f) => ({ f, mt: fs.statSync(path.join(capturesDir, f)).mtimeMs }))
      .sort((a, b) => b.mt - a.mt);
    for (const old of files.slice(MAX_CAPTURES)) {
      try { fs.unlinkSync(path.join(capturesDir, old.f)); } catch {}
    }
  } catch {}
  return file;
}

// Not spawnSync: a send can take 10 s, and whoever asks after this daemon meanwhile would take it for dead and replace it.
const runTool = (file, args, timeout) => new Promise((resolve) => {
  execFile(file, args, { encoding: "utf8", env: CHILD_ENV, timeout, windowsHide: true }, (error, stdout, stderr) => {
    resolve({ ok: !error, stdout, said: (stderr || stdout).trim() || `${path.basename(file)} ${error?.signal ?? error?.code}` });
  });
});

async function dispatchToAgent(terminal, prompt, screenshotPath) {
  const tm = String(terminal ?? "").trim();
  if (!tm) throw new Error("未选择目标 Agent 终端");
  let finalScreenshot = screenshotPath;
  if (tm.includes("/") && screenshotPath && fs.existsSync(screenshotPath)) {
    const put = await runTool("hc", ["put", tm, screenshotPath], 15000);
    finalScreenshot = put.stdout.trim().split(/\r?\n/).pop().trim();
    if (!put.ok || !finalScreenshot) throw new Error(`没有发送。截图传不到 ${tm} 所在的机器，请检查连接后重试：${put.said}`);
  }
  const finalPrompt = finalScreenshot && finalScreenshot !== screenshotPath
    ? prompt.replace(screenshotPath, () => finalScreenshot)
    : prompt;
  // A shell would run the prompt line by line, page text included. agent-send.mjs looks who is there: `herdr-app ls` still
  // calls a terminal by the name of an agent that has quit. It takes the text from a file: page text has no limit, a command line has.
  const file = path.join(os.tmpdir(), `herdr-annot-${crypto.randomUUID()}.txt`);
  fs.writeFileSync(file, finalPrompt, { mode: 0o600, flag: "wx" });
  const r = await runTool(process.execPath, [fileURLToPath(new URL("agent-send.mjs", import.meta.url)), "hc", "10000", "idle,done,working", tm, "--file", file], 25000);
  fs.rmSync(file, { force: true });
  if (r.ok) return { terminal: tm, screenshotPath: finalScreenshot };
  let error;
  try { ({ error } = JSON.parse(r.said)); } catch {}
  throw new Error(`终端 ${tm}：${error?.said ?? `发送出错，不确定 Agent 有没有收到，请先看它（${r.said}）`}`);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, done = false;
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) { done = true; req.destroy(); reject(Object.assign(new Error("Payload too large"), { statusCode: 413 })); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const s = Buffer.concat(chunks).toString("utf8");
      try { resolve(s ? JSON.parse(s) : {}); }
      catch { reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 })); }
    });
    req.on("error", (e) => { if (!done) { done = true; reject(e); } });
  });
}

function fallbackWorkbenchHtml(token) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><title>Herdr Browser Annotator</title>
<style>body{font-family:-apple-system,sans-serif;margin:0;padding:20px;background:#f8fafc;color:#0f172a}
.card{max-width:780px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:18px}
textarea,input,select{width:100%;padding:8px;border:1px solid #cbd5e1;border-radius:6px;margin:6px 0 12px;font-size:13px}
button{padding:8px 14px;border-radius:7px;border:none;background:#0f172a;color:#fff;cursor:pointer;font-size:13px}</style></head>
<body><div class="card"><h2>Herdr 独立网页标注工作台 (Fallback)</h2>
<p>当前未检测到运行中的 terminal-browser，可直接粘贴 URL/本地 HTML 路径与修改说明发给 Herdr Agent。</p>
<label>页面 URL / 文件路径</label><input id="u" placeholder="http://localhost:3000 或 /path/to/index.html"/>
<label>目标 Agent 终端</label><select id="ag"></select>
<label>修改说明</label><textarea id="note" rows="5" placeholder="描述需要修复的 UI 或功能问题…"></textarea>
<button id="go">提交给 Agent 修复</button><div id="st" style="margin-top:10px;font-size:12px;color:#2563eb"></div>
</div><script>
const tok=${JSON.stringify(token)};
fetch('/agents',{headers:{'x-annotator-token':tok}}).then(r=>r.json()).then(d=>{
  document.getElementById('ag').innerHTML=(d.agents||[]).map(a=>'<option value="'+a.terminal+'">'+a.label+'</option>').join('');
});
document.getElementById('go').onclick=async()=>{
  const r=await fetch('/submit',{method:'POST',headers:{'Content-Type':'application/json','x-annotator-token':tok},
    body:JSON.stringify({terminal:document.getElementById('ag').value,url:document.getElementById('u').value,globalNote:document.getElementById('note').value,annotations:[]})});
  const d=await r.json();document.getElementById('st').textContent=r.ok?'已发送: '+d.terminal:'失败: '+d.error;
};</script></body></html>`;
}

export async function createAnnotatorDaemon({
  stateFile,
  dataRoot,
  homeDir = HOME,
  disableAutoAttach = false,
  autoAttachMs = 1500,
} = {}) {
  const capturesDir = path.join(dataRoot, "captures");
  const historyFile = path.join(dataRoot, "history.jsonl");
  const webPrefsFile = path.join(dataRoot, "web-prefs.json");
  fs.mkdirSync(capturesDir, { recursive: true });

  function getWebPrefs() {
    try {
      return normalizeWebPrefs(JSON.parse(fs.readFileSync(webPrefsFile, "utf8")));
    } catch {
      return normalizeWebPrefs({});
    }
  }

  function saveWebPrefs(patch) {
    const next = normalizeWebPrefs({ ...getWebPrefs(), ...(patch && typeof patch === "object" ? patch : {}) });
    const tmp = `${webPrefsFile}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, webPrefsFile);
    return next;
  }

  async function broadcastCompatPrefs(prefs) {
    const script = buildCompatPatchScript(prefs);
    let applied = 0;
    const all = [...attached.values(), ...attachedFrames.values()];
    await Promise.all(all.map(async (sess) => {
      if (sess?.ws?.readyState !== 1) return;
      await sess.run(script).catch(() => {});
      applied++;
    }));
    return applied;
  }

  const token = crypto.randomBytes(24).toString("hex");
  const attached = new Map(); // page targetId -> { ws, send, close }
  const attachedFrames = new Map(); // iframe targetId -> { ws, send, close }
  const hiddenTargets = new Set();
  let scanning = false;

  function appendHistory(rec) {
    let lines = [];
    try { lines = fs.readFileSync(historyFile, "utf8").split("\n").filter(Boolean); } catch {}
    lines.push(JSON.stringify(rec));
    if (lines.length > MAX_HISTORY) lines = lines.slice(-MAX_HISTORY);
    const tmp = `${historyFile}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
    fs.writeFileSync(tmp, lines.join("\n") + "\n", "utf8");
    fs.renameSync(tmp, historyFile);
  }

  function readHistory(limit = 30) {
    try {
      return fs.readFileSync(historyFile, "utf8").split("\n").filter(Boolean).slice(-limit).reverse().map((l) => JSON.parse(l));
    } catch { return []; }
  }

  function remember(rec) {
    const saved = { ...rec, id: `ann_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`, ts: Date.now() };
    appendHistory(saved);
    return saved;
  }

  let sending = Promise.resolve();
  // One at a time: two texts pasted into one terminal at once would mix.
  function sendToAgent(terminal, prompt, screenshotPath) {
    const sent = sending.then(() => dispatchToAgent(terminal, prompt, screenshotPath));
    sending = sent.catch(() => {});
    return sent;
  }

  async function handleSubmit(body, { skipDispatch = false } = {}) {
    const annotations = (Array.isArray(body.annotations) ? body.annotations : []).map((a, i) => normalizeAnnotation(a, i));
    const screenshotPath = body.screenshotBase64 ? saveBase64Png(capturesDir, body.screenshotBase64) : String(body.screenshotPath || "");
    let localPath = String(body.localPath || "");
    if (String(body.url || "").startsWith("file://")) {
      localPath = String(body.url).slice(7);
      try { localPath = decodeURIComponent(localPath); } catch {} // a bare % in a name
    }
    const prompt = buildFixPrompt({
      url: String(body.url || ""),
      localPath,
      title: String(body.title || ""),
      viewport: body.viewport || null,
      screenshotPath,
      annotations,
      globalNote: String(body.globalNote || ""),
    });
    const dispatched = skipDispatch ? null : await sendToAgent(body.terminal, prompt, screenshotPath);
    return remember({
      url: String(body.url || ""),
      title: String(body.title || ""),
      screenshotPath: dispatched?.screenshotPath || screenshotPath,
      count: annotations.length,
      terminal: dispatched?.terminal || String(body.terminal || ""),
      globalNote: String(body.globalNote || ""),
      prompt,
    });
  }

  // Every record, however old, holds the whole text as it was sent. Only old ones may still hold control characters.
  async function resend({ id, terminal }) {
    const found = readHistory(MAX_HISTORY).find((x) => x.id === id);
    if (!found) throw Object.assign(new Error("未找到该历史标注记录"), { statusCode: 404 });
    const prompt = pasteSafe(found.prompt);
    return remember({ ...found, prompt, ...await sendToAgent(terminal || found.terminal, prompt, screenshotInPrompt(prompt)) });
  }

  async function attachTarget(target, { expand = false, mountOverlay = expand } = {}) {
    const prev = attached.get(target.id);
    if (prev && prev.ws.readyState === 1) {
      if (mountOverlay) {
        prev.overlayMounted = true;
        const check = await prev.run(`(window.__herdrAnnotatorMountedVersion || 0) >= ${OVERLAY_VERSION}`, { returnByValue: true }).catch(() => null);
        if (!check?.result?.value) {
          await prev.run(OVERLAY_SCRIPT).catch(() => {});
        }
      }
      if (expand) await prev.run("window.__herdrAnnotatorSetVisibility?.('expand')").catch(() => {});
      return { attached: true, targetId: target.id, overlayMounted: Boolean(prev.overlayMounted) };
    }
    const ws = new WebSocket(target.wsUrl);
    await new Promise((res, rej) => {
      const tm = setTimeout(() => rej(new Error("CDP connect timeout")), 6000);
      ws.addEventListener("open", () => { clearTimeout(tm); res(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(tm); rej(new Error("CDP WebSocket error")); }, { once: true });
    });
    let mid = 0;
    const pend = new Map();
    const send = (method, params = {}) => new Promise((res, rej) => {
      const id = ++mid;
      pend.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
    let mainFrameId = null;
    const ownContexts = new Set();
    const run = (expression, opts) => evaluateInWorld(send, mainFrameId, expression, opts);
    const sessRecord = { ws, send, run, overlayMounted: Boolean(mountOverlay), close: () => { try { ws.close(); } catch {} } };
    ws.addEventListener("message", async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pend.has(msg.id)) {
        const p = pend.get(msg.id); pend.delete(msg.id);
        msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result);
        return;
      }
      if (msg.method === "Runtime.executionContextCreated") {
        const ctx = msg.params?.context;
        const fid = ctx?.auxData?.frameId;
        if (ctx?.name === WORLD) ownContexts.add(ctx.id);
        if (fid && ctx?.auxData?.isDefault && mainFrameId && fid !== mainFrameId) {
          evaluateInWorld(send, fid, buildCompatPatchScript(getWebPrefs())).catch(() => {});
          if (sessRecord.overlayMounted) {
            evaluateInWorld(send, fid, CHILD_FRAME_PICKER_SCRIPT).catch(() => {});
          }
        }
        return;
      }
      if (msg.method === "Page.frameNavigated") {
        if (!msg.params?.frame?.parentId) {
          mainFrameId = msg.params?.frame?.id || mainFrameId;
          setTimeout(() => {
            if (ws.readyState === 1) {
              run(buildCompatPatchScript(getWebPrefs())).catch(() => {});
              if (sessRecord.overlayMounted && !hiddenTargets.has(target.id)) {
                run(OVERLAY_SCRIPT).catch(() => {});
              }
            }
          }, 120);
        } else if (sessRecord.overlayMounted) {
          setTimeout(() => {
            if (ws.readyState === 1) run("window.__herdrAnnotatorScanIframes?.()").catch(() => {});
          }, 120);
        }
        return;
      }
      if (msg.method === "Runtime.bindingCalled" && msg.params?.name === "__herdrAnnotatorBridge") {
        // Chrome also reports calls to a bridge that an earlier version left in the page's own world.
        if (!ownContexts.has(msg.params.executionContextId)) return;
        let req;
        try { req = JSON.parse(msg.params.payload); } catch { return; }
        const reply = (data, error = null) =>
          run(`window.__herdrAnnotatorReply?.(${JSON.stringify(JSON.stringify({ reqId: req.reqId, data, error }))})`).catch(() => {});
        try {
          if (req.action === "lazy_expand") {
            hiddenTargets.delete(target.id);
            sessRecord.overlayMounted = true;
            const frames = (await listCdpTargets(homeDir, { fresh: true })).filter((t) => t.type === "iframe");
            for (const f of frames) await attachChildFrameTarget(f, { mountOverlay: true }).catch(() => {});
            await run(OVERLAY_SCRIPT).catch(() => {});
            await run("window.__herdrAnnotatorSetVisibility?.('expand')").catch(() => {});
            await reply({ ok: true });
          } else if (req.action === "list_agents") {
            await reply(listLiveAgents());
          } else if (req.action === "capture_viewport") {
            const cap = await send("Page.captureScreenshot", { format: "png" });
            await reply({ dataUrl: `data:image/png;base64,${cap.data}` });
          } else if (req.action === "submit_to_agent") {
            await reply(await handleSubmit(req.payload || {}));
          } else if (req.action === "list_history") {
            await reply(readHistory(Number(req.payload?.limit) || 15));
          } else if (req.action === "resend_history") {
            await reply(await resend(req.payload || {}));
          } else {
            await reply(null, `Unknown action: ${req.action}`);
          }
        } catch (e) {
          await reply(null, String(e?.message ?? e));
        }
      }
    });
    ws.addEventListener("close", () => { attached.delete(target.id); hiddenTargets.delete(target.id); });

    await send("Runtime.enable");
    await send("Page.enable");
    const tree = await send("Page.getFrameTree").catch(() => null);
    mainFrameId = tree?.frameTree?.frame?.id || null;
    await send("Runtime.addBinding", { name: "__herdrAnnotatorBridge", executionContextName: WORLD });
    await send("Page.addScriptToEvaluateOnNewDocument", { source: COMPONENT_NAME_SCRIPT });
    await send("Runtime.evaluate", { expression: COMPONENT_NAME_SCRIPT });
    const compatScript = buildCompatPatchScript(getWebPrefs());
    await send("Page.addScriptToEvaluateOnNewDocument", { source: compatScript, worldName: WORLD });
    await run(compatScript);
    if (mountOverlay) {
      await run(OVERLAY_SCRIPT);
      if (expand) await run("window.__herdrAnnotatorSetVisibility?.('expand')").catch(() => {});
    }

    attached.set(target.id, sessRecord);
    return { attached: true, targetId: target.id, overlayMounted: Boolean(mountOverlay) };
  }

  async function attachChildFrameTarget(target, { mountOverlay = false } = {}) {
    const prev = attachedFrames.get(target.id);
    if (prev && prev.ws.readyState === 1) {
      if (mountOverlay) {
        prev.overlayMounted = true;
        const check = await prev.run(`(window.__herdrChildPickerVersion || 0) >= ${OVERLAY_VERSION}`, { returnByValue: true }).catch(() => null);
        if (!check?.result?.value) {
          await prev.run(CHILD_FRAME_PICKER_SCRIPT).catch(() => {});
        }
      }
      return { attached: true, targetId: target.id, type: "iframe", overlayMounted: Boolean(prev.overlayMounted) };
    }
    const ws = new WebSocket(target.wsUrl);
    await new Promise((res, rej) => {
      const tm = setTimeout(() => rej(new Error("CDP iframe connect timeout")), 6000);
      ws.addEventListener("open", () => { clearTimeout(tm); res(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(tm); rej(new Error("CDP iframe WebSocket error")); }, { once: true });
    });
    let mid = 0;
    const pend = new Map();
    const send = (method, params = {}) => new Promise((res, rej) => {
      const id = ++mid;
      pend.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const run = (expression, opts) => evaluateInWorld(send, target.id, expression, opts);
    const frameRecord = { ws, send, run, overlayMounted: Boolean(mountOverlay), close: () => { try { ws.close(); } catch {} } };
    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pend.has(msg.id)) {
        const p = pend.get(msg.id); pend.delete(msg.id);
        msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result);
        return;
      }
      if (msg.method === "Page.frameNavigated") {
        setTimeout(() => {
          if (ws.readyState === 1) {
            run(buildCompatPatchScript(getWebPrefs())).catch(() => {});
            if (frameRecord.overlayMounted) {
              run(CHILD_FRAME_PICKER_SCRIPT).catch(() => {});
            }
          }
        }, 120);
      }
    });
    ws.addEventListener("close", () => { attachedFrames.delete(target.id); });

    await send("Runtime.enable");
    await send("Page.enable");
    const compatScript = buildCompatPatchScript(getWebPrefs());
    await send("Page.addScriptToEvaluateOnNewDocument", { source: compatScript, worldName: WORLD });
    await run(compatScript);
    if (mountOverlay) {
      await run(CHILD_FRAME_PICKER_SCRIPT);
    }

    attachedFrames.set(target.id, frameRecord);
    return { attached: true, targetId: target.id, type: "iframe", overlayMounted: Boolean(mountOverlay) };
  }

  async function autoAttachPass() {
    if (scanning) return;
    scanning = true;
    try {
      const targets = await listCdpTargets(homeDir);
      for (const t of targets) {
        if (t.type === "iframe") {
          if (!attachedFrames.has(t.id)) await attachChildFrameTarget(t, { mountOverlay: false }).catch(() => {});
          continue;
        }
        if (hiddenTargets.has(t.id) || attached.has(t.id)) continue;
        await attachTarget(t, { expand: false, mountOverlay: false }).catch(() => {});
      }
    } catch {} finally { scanning = false; }
  }

  const server = http.createServer(async (req, res) => {
    const sendJson = (code, obj) => {
      if (res.writableEnded) return;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/workbench") {
      if (u.searchParams.get("tok") !== token) { res.writeHead(401); return res.end("Unauthorized"); }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(fallbackWorkbenchHtml(token));
    }
    if (req.headers["x-annotator-token"] !== token) return sendJson(401, { error: "Unauthorized" });
    try {
      if (req.method === "GET" && u.pathname === "/health") {
        return sendJson(200, { ok: true, pid: process.pid, version: OVERLAY_VERSION, attached: attached.size, attachedFrames: attachedFrames.size });
      }
      if (req.method === "GET" && u.pathname === "/tabs") {
        const tabs = (await listCdpTargets(homeDir, { fresh: true })).filter((t) => t.type === "page").map((t) => ({ ...t, attached: attached.has(t.id) }));
        return sendJson(200, { ok: true, tabs });
      }
      if (req.method === "GET" && u.pathname === "/agents") {
        return sendJson(200, { ok: true, agents: listLiveAgents() });
      }
      if (req.method === "GET" && u.pathname === "/history") {
        return sendJson(200, { ok: true, history: readHistory(Number(u.searchParams.get("limit")) || 30) });
      }
      if (req.method === "GET" && u.pathname === "/compat") {
        return sendJson(200, { ok: true, prefs: getWebPrefs() });
      }
      const body = req.method === "POST" ? await readJsonBody(req) : {};
      if (req.method === "POST" && u.pathname === "/compat") {
        const next = saveWebPrefs(body);
        const applied = await broadcastCompatPrefs(next);
        return sendJson(200, { ok: true, prefs: next, applied });
      }
      if (req.method === "POST" && u.pathname === "/attach") {
        const allTargets = await listCdpTargets(homeDir, { fresh: true });
        const tabs = allTargets.filter((t) => t.type === "page");
        const frames = allTargets.filter((t) => t.type === "iframe");
        const matchUrl = String(body.urlMatch || "");
        const matchTitle = String(body.titleMatch || "");
        const target = tabs.find((t) => t.id === body.targetId)
          ?? (matchUrl ? tabs.find((t) => String(t.url || "").includes(matchUrl)) : null)
          ?? (matchTitle ? tabs.find((t) => String(t.title || "").includes(matchTitle)) : null)
          ?? tabs[0];
        if (!target) return sendJson(404, { error: "未找到运行中的浏览器标签页，请先打开网页或 HTML" });
        hiddenTargets.delete(target.id);
        for (const f of frames) await attachChildFrameTarget(f, { mountOverlay: true }).catch(() => {});
        const out = await attachTarget(target, { expand: body.expand !== false, mountOverlay: true });
        return sendJson(200, { ok: true, ...out, url: target.url, title: target.title });
      }
      if (req.method === "POST" && u.pathname === "/visibility") {
        const mode = String(body.mode || "toggle");
        if (!["expand", "collapse", "hide", "toggle"].includes(mode)) {
          return sendJson(400, { error: `Invalid visibility mode: ${mode}` });
        }
        const allTargets = await listCdpTargets(homeDir, { fresh: true });
        const tabs = allTargets.filter((t) => t.type === "page");
        const frames = allTargets.filter((t) => t.type === "iframe");
        const matchText = String(body.urlMatch || "");
        const titleText = String(body.titleMatch || "");
        const decodedMatch = (() => { try { return decodeURIComponent(matchText); } catch { return matchText; } })();
        const hasHint = Boolean(body.targetId || matchText || titleText);
        const target = tabs.find((t) => t.id === body.targetId)
          ?? (matchText ? tabs.find((t) => {
            const uStr = String(t.url || "");
            const dUrl = (() => { try { return decodeURIComponent(uStr); } catch { return uStr; } })();
            return uStr.includes(matchText) || dUrl.includes(decodedMatch) || String(t.title || "").includes(decodedMatch);
          }) : null)
          ?? (titleText ? tabs.find((t) => {
            const tt = String(t.title || "");
            return tt && (tt.includes(titleText) || titleText.includes(tt));
          }) : null)
          ?? (hasHint ? null : tabs[0]);
        if (!target) return sendJson(404, { error: "未找到运行中的浏览器标签页，请先打开网页或 HTML" });
        if (mode === "hide") {
          hiddenTargets.add(target.id);
          const sess = attached.get(target.id);
          if (sess && sess.ws.readyState === 1) {
            await sess.run('window.__herdrAnnotatorSetVisibility?.("hide")').catch(() => {});
          }
          return sendJson(200, { ok: true, mode, targetId: target.id, hidden: true, url: target.url, title: target.title });
        }
        hiddenTargets.delete(target.id);
        for (const f of frames) await attachChildFrameTarget(f, { mountOverlay: true }).catch(() => {});
        await attachTarget(target, { expand: mode === "expand", mountOverlay: true });
        const sess = attached.get(target.id);
        if (sess && sess.ws.readyState === 1) {
          await sess.run(`window.__herdrAnnotatorSetVisibility?.(${JSON.stringify(mode)})`).catch(() => {});
        }
        return sendJson(200, { ok: true, mode, targetId: target.id, hidden: false, url: target.url, title: target.title });
      }
      if (req.method === "POST" && u.pathname === "/capture") {
        const tabs = (await listCdpTargets(homeDir, { fresh: true })).filter((t) => t.type === "page");
        const target = tabs.find((t) => t.id === body.targetId) ?? tabs[0];
        if (!target) return sendJson(404, { error: "未找到可截图的浏览器标签页" });
        await attachTarget(target, { mountOverlay: false });
        const sess = attached.get(target.id);
        const cap = await sess.send("Page.captureScreenshot", { format: "png" });
        const screenshotPath = saveBase64Png(capturesDir, cap.data);
        return sendJson(200, { ok: true, screenshotPath, url: target.url, title: target.title });
      }
      if (req.method === "POST" && u.pathname === "/submit") {
        const rec = await handleSubmit(body, { skipDispatch: Boolean(body.dryRun) });
        return sendJson(200, { ok: true, record: rec });
      }
      if (req.method === "POST" && u.pathname === "/resend") {
        return sendJson(200, { ok: true, record: await resend(body) });
      }
      if (req.method === "POST" && u.pathname === "/shutdown") {
        sendJson(200, { ok: true });
        setTimeout(() => close(true), 10);
        return;
      }
      sendJson(404, { error: "Not found" });
    } catch (e) {
      sendJson(Number.isInteger(e?.statusCode) ? e.statusCode : 500, { error: String(e?.message ?? e) });
    }
  });

  const tryBind = (srv, p, h) => new Promise((resolve) => {
    const onErr = () => { srv.removeListener("listening", onOk); resolve(false); };
    const onOk = () => { srv.removeListener("error", onErr); resolve(true); };
    srv.once("error", onErr);
    srv.once("listening", onOk);
    srv.listen(p, h);
  });
  let port = 0, bindHost = "127.0.0.1", compatSrv = null;
  if (process.platform === "win32") {
    for (let i = 0; i < 24 && !port; i++) {
      const cand = 28000 + Math.floor(Math.random() * 19000);
      if (await tryBind(server, cand, "::1")) { port = server.address().port; bindHost = "[::1]"; }
    }
    if (!port) {
      for (let i = 0; i < 24 && !port; i++) {
        const cand = 28000 + Math.floor(Math.random() * 19000);
        if (await tryBind(server, cand, "127.0.0.1")) { port = server.address().port; bindHost = "127.0.0.1"; }
      }
    }
    if (port && bindHost === "[::1]") {
      const reqFn = server.listeners("request")[0];
      if (reqFn) {
        const s4 = http.createServer(reqFn);
        if (await tryBind(s4, port, "127.0.0.1")) compatSrv = s4;
      }
    }
  }
  if (!port) {
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
  }
  if (stateFile) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify({ v: DAEMON_VERSION, pid: process.pid, port, host: bindHost, token }), { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  }

  const watchTimer = disableAutoAttach ? null : setInterval(() => { autoAttachPass().catch(() => {}); }, autoAttachMs);
  watchTimer?.unref?.();
  if (!disableAutoAttach) autoAttachPass().catch(() => {});

  const close = (exitProc = false) => {
    if (watchTimer) clearInterval(watchTimer);
    for (const s of attached.values()) s.close();
    attached.clear();
    try { server.close(); } catch {}
    try { compatSrv?.close(); } catch {}
    if (stateFile) try {
      const cur = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (cur?.pid === process.pid) fs.unlinkSync(stateFile);
    } catch {}
    if (exitProc) process.exit(0);
  };

  return { port, token, host: `${bindHost}:${port}`, autoAttachPass, close };
}

function installLaunchAgent({ stateFile, dataRoot, daemonScript }) {
  if (process.platform !== "darwin") return { supported: false };
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const logOut = path.join(dataRoot, "daemon.log");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LAUNCHAGENT_LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${esc(process.execPath)}</string>
    <string>${esc(daemonScript)}</string>
    <string>${esc(stateFile)}</string>
    <string>${esc(dataRoot)}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${esc(logOut)}</string>
  <key>StandardErrorPath</key><string>${esc(logOut)}</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${esc(CHILD_ENV.PATH)}</string>
    <key>HOME</key><string>${esc(HOME)}</string>
  </dict>
</dict></plist>\n`;
  fs.mkdirSync(path.dirname(LAUNCHAGENT_PLIST), { recursive: true });
  fs.writeFileSync(LAUNCHAGENT_PLIST, xml, "utf8");
  const uid = process.getuid?.() ?? 501;
  spawnSync("launchctl", ["bootout", `gui/${uid}/${LAUNCHAGENT_LABEL}`], { timeout: 4000 });
  spawnSync("launchctl", ["bootstrap", `gui/${uid}`, LAUNCHAGENT_PLIST], { timeout: 4000 });
  return { supported: true, installed: true, plist: LAUNCHAGENT_PLIST };
}

// Only those of this data folder: another Herdr of the same user has a daemon of its own.
function terminatePreviousDaemons(stateFile, dataRoot) {
  let pids = [];
  if (process.platform === "win32") {
    try { pids = [Number(JSON.parse(fs.readFileSync(stateFile, "utf8")).pid)]; } catch {}
  } else {
    const mine = `${stateFile} ${dataRoot}`.replace(/[.[\]{}()*+?^$|\\]/g, "\\$&");
    pids = spawnSync("pgrep", ["-f", `annotator-daemon\\.mjs ${mine}$`], { encoding: "utf8", timeout: 2000 }).stdout?.split("\n").map(Number) ?? [];
  }
  for (const pid of pids) if (pid && pid !== process.pid) try { process.kill(pid, "SIGTERM"); } catch {}
}

function acquireBootLock(stateFile) {
  const lockFile = `${stateFile}.boot.lock`;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(lockFile); } catch {} };
    } catch (e) {
      if (e?.code !== "EEXIST") return null;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > 8000) fs.unlinkSync(lockFile);
        else return null;
      } catch { return null; }
    }
  }
  return null;
}

async function hasLiveAnnotatorSibling(stateFile) {
  try {
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (st?.v !== DAEMON_VERSION || !st.pid || !st.port || !st.token || st.pid === process.pid) return false;
    process.kill(st.pid, 0);
    const hostStr = String(st.host || "127.0.0.1").replace(/^\[|\]$/g, "");
    for (let i = 0; i < (process.platform === "win32" ? 4 : 1); i++) {
      const opts = {
        host: hostStr, port: st.port, path: "/health", method: "GET",
        headers: { "x-annotator-token": st.token }, timeout: 900,
        ...(process.platform === "win32" ? { localPort: 18000 + Math.floor(Math.random() * 9000) } : {}),
      };
      const ok = await new Promise((resolve) => {
        const req = http.request(opts, (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300); });
        req.on("error", () => resolve(false));
        req.on("timeout", () => { req.destroy(); resolve(false); });
        req.end();
      });
      if (ok) return true;
    }
  } catch {}
  return false;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const rawArgs = process.argv.slice(2);
  const wantDetach = rawArgs.includes("--detach");
  const posArgs = rawArgs.filter((a) => a !== "--detach");
  const [arg1, arg2] = posArgs;
  if (arg1 === "--install-launchagent" && arg2 && posArgs[2]) {
    console.log(JSON.stringify(installLaunchAgent({ stateFile: arg2, dataRoot: posArgs[2], daemonScript: fileURLToPath(import.meta.url) }), null, 2));
    process.exit(0);
  }
  const stateFile = arg1, dataRoot = arg2;
  if (!stateFile || !dataRoot) process.exit(2);
  if (wantDetach) {
    const child = spawn(process.execPath, [process.argv[1], stateFile, dataRoot], {
      detached: true, windowsHide: true, stdio: "ignore",
    });
    child.once("spawn", () => { child.unref(); process.exit(0); });
    child.once("error", () => process.exit(1));
  } else {
    const releaseLock = acquireBootLock(stateFile);
    if (!releaseLock) process.exit(0);
    if (await hasLiveAnnotatorSibling(stateFile)) { releaseLock(); process.exit(0); }
    try {
      terminatePreviousDaemons(stateFile, dataRoot);
      const d = await createAnnotatorDaemon({ stateFile, dataRoot });
      releaseLock();
      process.on("SIGTERM", () => d.close(true));
      process.on("SIGINT", () => d.close(true));
    } catch (e) {
      releaseLock();
      throw e;
    }
  }
}
