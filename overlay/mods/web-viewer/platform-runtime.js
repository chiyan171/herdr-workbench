// Cross-platform runtime binary discovery, safe path helpers, and Windows zero-sh helpers.
// Canonical SSOT synced byte-identically across mods via `node scripts/sync-shared.mjs --sync`.
import * as fsp from "fs/promises";

export const isWinPlatform = (platform) => platform === "windows" || platform === "win32";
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
export const psQuote = (s) => `'${String(s ?? "").replace(/['‘’‚‛]/g, "$&$&")}'`;
export const normSlash = (p) => String(p ?? "").replace(/\\/g, "/");
export const isAbsPath = (p) => /^(?:[/~]|[a-zA-Z]:[\\/])/.test(String(p ?? ""));

// With / between folders and none at the end. Only in a path of Windows is a backslash not a letter of a name.
export const slashed = (p) => (/^(?:[a-z]:|\\\\)/i.test(String(p ?? "")) ? normSlash(p) : String(p ?? "")).replace(/\/+$/, "");
export function pathBase(p) {
  const s = slashed(p);
  const i = s.lastIndexOf("/");
  return i >= 0 ? s.slice(i + 1) : s;
}

export function pathParent(p) {
  const s = slashed(p);
  const i = s.lastIndexOf("/");
  if (i < 0) return "";
  if (i === 0) return "/";
  const out = s.slice(0, i);
  return /^[a-zA-Z]:$/.test(out) ? `${out}/` : out;
}

export function pathUnder(root, rel) {
  const r = String(root ?? "");
  if (!rel) return r;
  if (!r) return rel;
  const sep = r.includes("\\") && !r.includes("/") ? "\\" : "/";
  const cleanRel = sep === "\\" ? String(rel).replace(/\//g, "\\") : String(rel);
  return r.endsWith("/") || r.endsWith("\\") ? `${r}${cleanRel}` : `${r}${sep}${cleanRel}`;
}

export async function fileExists(p) {
  if (!p) return false;
  try {
    if (typeof fsp.exists === "function") return await fsp.exists(p);
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function readRuntimeEnv(appHomeDir) {
  const cacheKey = Symbol.for("herdr.runtimeEnv.v1");
  const cur = globalThis[cacheKey];
  if (cur && cur.dir === appHomeDir && Date.now() - cur.at < 30000) return cur.data;
  let data = null;
  if (appHomeDir) {
    try {
      const raw = await fsp.readFile(`${appHomeDir}/data/herdr-workbench/runtime-env.json`, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") data = parsed;
    } catch {}
  }
  globalThis[cacheKey] = { dir: appHomeDir, at: Date.now(), data };
  return data;
}

function winToolCandidates(name, homeDir) {
  const h = String(homeDir ?? "").replace(/[\\/]+$/, "");
  const localApp = h ? `${h}\\AppData\\Local` : "";
  const exe = /\.[a-z0-9]+$/i.test(name) ? name : `${name}.exe`;
  const byName = {
    node: [
      `${localApp}\\Programs\\nodejs\\node.exe`,
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Program Files (x86)\\nodejs\\node.exe",
      `${h}\\.volta\\bin\\node.exe`,
      `${h}\\scoop\\shims\\node.exe`,
    ],
    rg: [
      `${localApp}\\Programs\\ripgrep\\rg.exe`,
      `${h}\\scoop\\shims\\rg.exe`,
      `${h}\\.cargo\\bin\\rg.exe`,
      "C:\\Program Files\\ripgrep\\rg.exe",
    ],
    hc: [
      `${localApp}\\Programs\\herdr-core\\hc.exe`,
      `${h}\\.local\\bin\\hc.exe`,
    ],
    gh: [
      `${localApp}\\Programs\\gh\\bin\\gh.exe`,
      "C:\\Program Files\\GitHub CLI\\gh.exe",
      `${h}\\scoop\\shims\\gh.exe`,
    ],
    glab: [
      `${localApp}\\Programs\\glab\\bin\\glab.exe`,
      `${h}\\scoop\\shims\\glab.exe`,
    ],
    hb: [
      `${h}\\.cargo\\bin\\hb.exe`,
      `${h}\\.local\\bin\\hb.exe`,
      `${h}\\scoop\\shims\\hb.exe`,
    ],
    pdftoppm: [
      `${localApp}\\Programs\\poppler\\Library\\bin\\pdftoppm.exe`,
      `${localApp}\\Programs\\poppler\\bin\\pdftoppm.exe`,
      `${h}\\scoop\\shims\\pdftoppm.exe`,
    ],
    pdfinfo: [
      `${localApp}\\Programs\\poppler\\Library\\bin\\pdfinfo.exe`,
      `${localApp}\\Programs\\poppler\\bin\\pdfinfo.exe`,
      `${h}\\scoop\\shims\\pdfinfo.exe`,
    ],
    pdftotext: [
      `${localApp}\\Programs\\poppler\\Library\\bin\\pdftotext.exe`,
      `${localApp}\\Programs\\poppler\\bin\\pdftotext.exe`,
      `${h}\\scoop\\shims\\pdftotext.exe`,
    ],
    soffice: [
      `${localApp}\\Programs\\LibreOffice\\program\\soffice.exe`,
      "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
      "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
    ],
  };
  return (byName[name] ?? [`${localApp}\\Programs\\${name}\\${exe}`, `${h}\\scoop\\shims\\${exe}`, `${h}\\.local\\bin\\${exe}`]).filter(Boolean);
}

export async function findNodeBin({ exec, home = "", appHome = "", platform = "" } = {}) {
  const cacheKey = Symbol.for("herdr.nodeBin.v1");
  const cached = globalThis[cacheKey];
  if (cached) return cached;

  const rt = await readRuntimeEnv(appHome);
  if (typeof rt?.node === "string" && rt.node && await fileExists(rt.node)) {
    globalThis[cacheKey] = rt.node;
    return rt.node;
  }

  if (isWinPlatform(platform)) {
    for (const cand of winToolCandidates("node", home)) {
      if (await fileExists(cand)) {
        globalThis[cacheKey] = cand;
        return cand;
      }
    }
    if (typeof exec === "function") {
      const direct = await exec("node.exe", ["-p", "process.execPath"], { timeout: 3000 }).catch(() => null);
      if (direct?.code === 0 && direct.stdout?.trim()) {
        const p = direct.stdout.trim();
        globalThis[cacheKey] = p;
        return p;
      }
      const regPs = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $env:Path=([Environment]::GetEnvironmentVariable('Path','User'))+';'+([Environment]::GetEnvironmentVariable('Path','Machine')); $c=Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; if($c){ [Console]::Write($c.Source) }";
      const ps = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", regPs], { timeout: 4000 }).catch(() => null);
      if (ps?.code === 0 && ps.stdout?.trim()) {
        const p = ps.stdout.trim();
        globalThis[cacheKey] = p;
        return p;
      }
    }
    return null;
  }

  if (typeof exec === "function") {
    const r = await exec(
      "sh",
      ["-c", 'for p in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$1/.volta/bin/node" "$1/.fnm/aliases/default/bin/node" $(ls -d "$1"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1); do [ -x "$p" ] && { printf %s "$p"; exit 0; }; done; exit 1', "rt-node", home],
      { timeout: 3000 },
    ).catch(() => null);
    if (r?.code === 0 && r.stdout?.trim()) {
      const p = r.stdout.trim();
      globalThis[cacheKey] = p;
      return p;
    }
  }
  return null;
}

export async function findToolBin(name, { exec, home = "", appHome = "", platform = "", noSubprocess = false } = {}) {
  const cacheMap = (globalThis[Symbol.for("herdr.toolBins.v1")] ??= new Map());
  if (cacheMap.has(name)) return cacheMap.get(name);

  const rt = await readRuntimeEnv(appHome);
  if (typeof rt?.[name] === "string" && rt[name] && await fileExists(rt[name])) {
    cacheMap.set(name, rt[name]);
    return rt[name];
  }

  const win = isWinPlatform(platform) || /^[a-zA-Z]:[\\/]/.test(String(home || appHome || ""));
  if (win) {
    for (const cand of winToolCandidates(name, home)) {
      if (await fileExists(cand)) {
        cacheMap.set(name, cand);
        return cand;
      }
    }
    if (!noSubprocess && typeof exec === "function") {
      const r = await exec("where.exe", [name], { timeout: 2500 }).catch(() => null);
      const first = r?.code === 0 ? r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) : null;
      if (first) {
        cacheMap.set(name, first);
        return first;
      }
    }
    return null;
  }

  if (noSubprocess && globalThis.process?.env?.PATH) {
    const sep = process.platform === "win32" ? ";" : ":";
    for (const dir of String(globalThis.process.env.PATH).split(sep).filter(Boolean)) {
      const p = `${dir.replace(/\/+$/, "")}/${name}`;
      if (await fileExists(p)) {
        cacheMap.set(name, p);
        return p;
      }
    }
  }
  for (const p of [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, `${home}/.local/bin/${name}`, `${home}/.cargo/bin/${name}`]) {
    if (await fileExists(p)) {
      cacheMap.set(name, p);
      return p;
    }
  }
  if (!noSubprocess && typeof exec === "function") {
    const r = await exec("sh", ["-c", 'command -v -- "$1" 2>/dev/null || true', "rt-tool", name], { timeout: 2000 }).catch(() => null);
    const hit = r?.code === 0 ? r.stdout.trim() : "";
    if (hit) {
      cacheMap.set(name, hit);
      return hit;
    }
  }
  return null;
}

export function saveFileToDownloadsWin(srcPath, name, { exec, home = "" } = {}) {
  const ps = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $dir=Join-Path ${psQuote(home)} 'Downloads'; New-Item -ItemType Directory -Force -Path $dir | Out-Null; $base=[IO.Path]::GetFileNameWithoutExtension(${psQuote(name)}); $ext=[IO.Path]::GetExtension(${psQuote(name)}); $dst=Join-Path $dir ${psQuote(name)}; $n=1; while(Test-Path -LiteralPath $dst){ $dst=Join-Path $dir "$base ($n)$ext"; $n++ }; Copy-Item -LiteralPath ${psQuote(srcPath)} -Destination $dst -Force; [Console]::Write($dst)`;
  return exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 15000 });
}

export function openExternalTarget(target, { exec, platform = "macos", browserCfg = null } = {}) {
  const t = String(target ?? "").trim();
  if (!t || typeof exec !== "function") return Promise.resolve(null);
  if (isWinPlatform(platform)) {
    if (browserCfg && typeof browserCfg === "object" && browserCfg.id !== "system" && browserCfg.command) {
      return exec(String(browserCfg.command), [t], { timeout: 5000 }).catch(() => null);
    }
    return exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Start-Process -FilePath ${psQuote(t)}`], { timeout: 5000 }).catch(() => null);
  }
  if (platform === "macos" && browserCfg?.bundle && browserCfg.id !== "system") {
    return exec("sh", ["-c", 'open -b "$1" "$2" 2>/dev/null || open "$2"', "ext-open", String(browserCfg.bundle), t], { timeout: 5000 }).catch(() => null);
  }
  if (browserCfg?.command && browserCfg.id !== "system") {
    const fb = platform === "linux" ? 'xdg-open "$2"' : 'open "$2"';
    return exec("sh", ["-c", `"$1" "$2" 2>/dev/null || ${fb}`, "ext-open", String(browserCfg.command), t], { timeout: 5000 }).catch(() => null);
  }
  return exec(platform === "linux" ? "xdg-open" : "open", [t], { timeout: 5000 }).catch(() => null);
}
