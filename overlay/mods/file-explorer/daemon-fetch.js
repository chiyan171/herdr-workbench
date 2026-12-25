// How a mod asks one of our daemons on this computer.
import * as fsp from "fs/promises";
import { findNodeBin, isWinPlatform } from "./platform-runtime.js";

export const daemonBaseUrl = (st) => {
  const h = String(st?.host || "127.0.0.1");
  return `http://${h.includes(":") && !h.startsWith("[") ? `[${h}]` : h}:${st?.port}`;
};

export async function daemonFetch(st, ep, init = {}, { timeoutMs = 5000, sleepFn = null, exec = null, home = "", appHome = "", platform = "" } = {}) {
  const clean = {};
  if (init?.method) clean.method = String(init.method);
  if (init?.headers && typeof init.headers === "object") {
    const h = {};
    for (const [k, v] of Object.entries(init.headers)) if (v !== undefined && v !== null) h[String(k)] = String(v);
    clean.headers = h;
  }
  if (init?.body !== undefined) clean.body = typeof init.body === "string" ? init.body : String(init.body);
  const sleeper = typeof sleepFn === "function" ? sleepFn : sleepFn?.sleep?.bind(sleepFn);
  const runFetch = (path, opts, ms) => {
    const req = fetch(`${daemonBaseUrl(st)}${path}`, opts);
    if (!sleeper || !(ms > 0)) return req;
    req.catch(() => {});
    return Promise.race([req, sleeper(ms).then(() => { throw new Error(`fetch timeout (${ms}ms)`); })]);
  };
  const spare = isWinPlatform(platform) && typeof exec === "function" && Boolean(appHome);
  // A request that changes something goes out once, as a failed one may have arrived: a harmless one first finds the way that works.
  const ask = spare && !/^(?:GET|HEAD)$/i.test(clean.method || "GET");
  try {
    const answer = await (ask ? runFetch("/health", clean.headers ? { headers: clean.headers } : {}, Math.min(timeoutMs, 1500)) : runFetch(ep, clean, timeoutMs));
    if (!ask) return answer;
  } catch (fetchErr) {
    if (!spare) throw fetchErr;
    const node = await findNodeBin({ exec, home, appHome, platform });
    if (!node) throw fetchErr;
    const spec = JSON.stringify({
      host: st?.host || "127.0.0.1",
      port: st?.port,
      method: clean.method || "GET",
      path: ep,
      headers: clean.headers || {},
      body: clean.body ?? null,
      timeoutMs,
    });
    let arg = spec;
    if (spec.length > 20000) {
      const dir = `${appHome}/data/file-editor-preview`;
      await fsp.mkdir(dir, { recursive: true }).catch(() => {});
      const tmp = `${dir}/rpc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}.json`;
      await fsp.writeFile(tmp, spec, "utf8");
      arg = `@${tmp}`;
    }
    const r = await exec(node, [`${appHome}/mods/file-editor/win-loopback-rpc.mjs`, arg], { timeout: Math.max(timeoutMs + 2000, 8000) }).catch(() => null);
    if (!r || r.code !== 0 || !r.stdout) throw fetchErr;
    let parsed;
    try { parsed = JSON.parse(r.stdout); } catch { throw fetchErr; }
    const bodyText = String(parsed.text ?? "");
    return {
      ok: Boolean(parsed.ok),
      status: Number(parsed.status) || 0,
      text: async () => bodyText,
      json: async () => { try { return JSON.parse(bodyText); } catch (e) { throw e; } },
    };
  }
  return runFetch(ep, clean, timeoutMs);
}
