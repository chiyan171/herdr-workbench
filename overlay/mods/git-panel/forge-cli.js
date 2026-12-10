// Unified GitHub (gh) & GitLab (glab) CLI bridge with 30s SWR cache, dedupe, and hc agent dispatch.
import { appHome, exec, hc, home, spaces, panes } from "herdr";
import { mkdir, readFile, writeFile } from "fs/promises";
import {
  buildForgeAgentPrompt, buildForgeEnvPairs, classifyForgeError, detectRemotes,
  extractForgeImportSources,
  normalizeForgeConfig, normalizeGithubPr, normalizeGithubRepo,
  normalizeGitlabMr, normalizeGitlabRepo,
} from "./forge-core.js";
import { buildPureGitCheckoutSpec, stripLocalProxyEnv } from "./remote-batch.js";

const TTL_MS = 180000;        // 3 min fresh SWR cache
const REPOS_TTL_MS = 300000;  // 5 min cached repo list
const ME_TTL_MS = 600000;     // 10 min cached username
const STALE_MAX_MS = 1800000; // 30 min stale-usable for <1ms instant paint
const TIMEOUT = 25000;

const cache = globalThis[Symbol.for("git-panel.forgeCache.v1")] ??= new Map();
const inFlight = new Map();
const binCache = globalThis[Symbol.for("git-panel.forgeBins.v1")] ??= { gh: null, glab: null };
let forgeCfgCache = null;
let diskHydrated = Boolean(globalThis[Symbol.for("git-panel.forgeDiskLoaded.v1")]);
let diskSaving = false;
let lastDiskSaveAt = 0;

const cfgPath = () => `${appHome()}/data/git-panel/forge-config.json`;
const cachePath = () => `${appHome()}/data/git-panel/forge-cache.json`;

async function hydrateDiskCache() {
  if (diskHydrated) return;
  diskHydrated = true;
  globalThis[Symbol.for("git-panel.forgeDiskLoaded.v1")] = true;
  try {
    const raw = await readFile(cachePath(), "utf8").catch(() => null);
    if (!raw) return;
    const obj = JSON.parse(raw);
    const now = Date.now();
    for (const [k, entry] of Object.entries(obj || {})) {
      if (!entry || typeof entry.at !== "number" || now - entry.at > STALE_MAX_MS) continue;
      if (!cache.has(k)) cache.set(k, entry);
    }
  } catch {}
}

function scheduleDiskCacheSave() {
  const now = Date.now();
  if (diskSaving || now - lastDiskSaveAt < 1500) return;
  diskSaving = true;
  lastDiskSaveAt = now;
  (async () => {
    try {
      const out = {};
      const ts = Date.now();
      let count = 0;
      for (const [k, entry] of cache.entries()) {
        if (count >= 80) break;
        if (!entry || ts - entry.at > STALE_MAX_MS) continue;
        if (k.startsWith("list:") || k.startsWith("me:") || k.startsWith("repos:")) { out[k] = entry; count++; }
      }
      await mkdir(`${appHome()}/data/git-panel`, { recursive: true }).catch(() => {});
      await writeFile(cachePath(), JSON.stringify(out), "utf8");
    } catch {} finally {
      diskSaving = false;
    }
  })();
}

export function listCacheKey(provider, { on, repo = "", state = "open" } = {}) {
  return `list:${provider}:${on ?? ""}:${repo || "__GLOBAL__"}:${state}`;
}

export function reposCacheKey(provider, { on } = {}) {
  return `repos:${provider}:${on ?? ""}`;
}

export function viewCacheKey(provider, number, { cwd, on, repo = "" } = {}) {
  return `view:${provider}:${on ?? ""}:${repo || cwd}:${number}`;
}

export function peekCached(key) {
  const hit = cache.get(key);
  if (!hit || Date.now() - hit.at > STALE_MAX_MS) return null;
  return hit.val;
}

const IMPORT_SOURCES_TTL_MS = 30000;
const importSourcesCache = new Map();

export async function detectForgeImportSources(provider = "github", { force = false } = {}) {
  const key = provider === "gitlab" ? "gitlab" : "github";
  const hit = importSourcesCache.get(key);
  if (!force && hit && Date.now() - hit.at < IMPORT_SOURCES_TTL_MS) return hit.val;
  const h = home();
  const [magRaw, glabMac, glabXdg, ghRaw] = await Promise.all([
    readFile(`${h}/.config/magpie/library.json`, "utf8").catch(() => null),
    readFile(`${h}/Library/Application Support/glab-cli/config.yml`, "utf8").catch(() => null),
    readFile(`${h}/.config/glab-cli/config.yml`, "utf8").catch(() => null),
    readFile(`${h}/.config/gh/hosts.yml`, "utf8").catch(() => null),
  ]);
  let magpieLibrary = null;
  if (magRaw) { try { magpieLibrary = JSON.parse(magRaw); } catch {} }
  const all = extractForgeImportSources({
    magpieLibrary,
    glabConfigYml: glabMac || glabXdg || "",
    ghHostsYml: ghRaw || "",
  });
  const entry = all[key];
  if (key === "gitlab") {
    if (entry.cli.host && !entry.cli.token) {
      const glBin = await findBin("glab", null);
      const r = await exec("env", ["GLAB_CHECK_UPDATE=0", "GLAB_SEND_TELEMETRY=false", glBin, "auth", "status", "--hostname", entry.cli.host, "--show-token"], { cwd: h, timeout: 5000 }).catch(() => null);
      const comb = `${r?.stdout ?? ""}\n${r?.stderr ?? ""}`;
      const m = /keyring:\s*(\S+)/i.exec(comb) || /Token[^\n:]*:\s*(\S+)/i.exec(comb);
      if (m?.[1]) { entry.cli.token = m[1].trim(); entry.cli.source = "glab-keyring"; entry.cli.available = true; }
    }
  } else if (!entry.cli.token) {
    const ghBin = await findBin("gh", null);
    const r = await exec(ghBin, ["auth", "token"], { cwd: h, timeout: 4000 }).catch(() => null);
    if (r?.code === 0 && r.stdout?.trim()) {
      entry.cli.token = r.stdout.trim();
      entry.cli.source = entry.cli.source || "gh-keyring";
      entry.cli.available = true;
    }
  }
  importSourcesCache.set(key, { val: entry, at: Date.now() });
  return entry;
}

export async function detectLocalForgeDefaults() {
  const [gh, gl] = await Promise.all([
    detectForgeImportSources("github"),
    detectForgeImportSources("gitlab"),
  ]);
  const pick = (p, fallbackHost = "") => {
    const host = (p.magpie.available ? p.magpie.host : "") || p.cli.host || p.magpie.host || fallbackHost;
    const token = p.magpie.token || p.cli.token || "";
    const source = p.magpie.available ? p.magpie.source : ((p.cli.host || p.cli.token) ? p.cli.source : "");
    return { host, token, source };
  };
  return { github: pick(gh, "github.com"), gitlab: pick(gl, "") };
}

export async function loadForgeConfig(force = false) {
  if (!force && forgeCfgCache) return forgeCfgCache;
  let parsed = {};
  try {
    const raw = await readFile(cfgPath(), "utf8").catch(() => null);
    parsed = raw ? JSON.parse(raw) : {};
  } catch { parsed = {}; }
  const norm = normalizeForgeConfig(parsed);
  if (!norm.gitlab.host || !norm.github.host) {
    const detected = await detectLocalForgeDefaults().catch(() => null);
    if (detected) {
      if (!norm.gitlab.host && detected.gitlab.host) norm.gitlab.host = detected.gitlab.host;
      if (!norm.gitlab.token && detected.gitlab.token) norm.gitlab.token = detected.gitlab.token;
      if (!norm.github.host && detected.github.host) norm.github.host = detected.github.host;
      if (!norm.github.token && detected.github.token) norm.github.token = detected.github.token;
    }
  }
  forgeCfgCache = norm;
  return forgeCfgCache;
}

export async function saveForgeConfig(next) {
  const norm = normalizeForgeConfig(next);
  await mkdir(`${appHome()}/data/git-panel`, { recursive: true }).catch(() => {});
  await writeFile(cfgPath(), JSON.stringify(norm, null, 2) + "\n", "utf8");
  await exec("chmod", ["600", cfgPath()], { timeout: 2000 }).catch(() => {});
  forgeCfgCache = norm;
  clearForgeCache();
  return norm;
}

async function findBin(name, on) {
  if (!on && binCache[name]) return binCache[name];
  if (on) return name;
  for (const p of [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`]) {
    const r = await exec("test", ["-x", p], { timeout: 1500 }).catch(() => null);
    if (r?.code === 0) { binCache[name] = p; return p; }
  }
  binCache[name] = name;
  return name;
}

async function runCli(provider, args, { cwd, on, timeout = TIMEOUT, cfg = null, localOnly = true } = {}) {
  const runOn = localOnly ? null : on;
  const runCwd = localOnly && on ? home() : cwd;
  const bin = await findBin(provider === "gitlab" ? "glab" : "gh", runOn);
  const fullCfg = cfg ?? (await loadForgeConfig())[provider];
  const envPairs = stripLocalProxyEnv(buildForgeEnvPairs(provider, fullCfg), Boolean(runOn));
  const r = await (envPairs.length
    ? exec("env", [...envPairs, bin, ...args], { cwd: runCwd, on: runOn, timeout })
    : exec(bin, args, { cwd: runCwd, on: runOn, timeout })
  ).catch((e) => ({ code: 127, stdout: "", stderr: String(e?.message ?? e) }));
  if (r.code !== 0) {
    const err = classifyForgeError(r.stderr || r.stdout, r.code, provider);
    throw Object.assign(new Error(err.message), { kind: err.kind, code: r.code });
  }
  return r.stdout || "";
}

export async function testForgeConnection(provider, cfg, { cwd, on } = {}) {
  try {
    if (cfg?.token && !cfg.proxy) {
      try {
        if (provider === "github") {
          const u = await fetchJson(`${githubApiBase(cfg.host)}/user`, githubHeaders(cfg.token));
          const login = String(u?.login || "ok");
          return { ok: true, user: login, detail: `已连接 GitHub (${cfg.host || "github.com"}) · 账号 @${login}` };
        }
        if (cfg.host) {
          const u = await fetchJson(`https://${cfg.host}/api/v4/user`, { "PRIVATE-TOKEN": cfg.token });
          const user = String(u?.username || u?.name || "ok");
          return { ok: true, user, detail: `已连接 GitLab (${cfg.host}) · 账号 @${user}` };
        }
      } catch {}
    }
    if (provider === "github") {
      const login = (await runCli("github", ["api", "user", "--jq", ".login"], { cwd, on, timeout: 10000, cfg })).trim();
      return { ok: true, user: login, detail: `已连接 GitHub (${cfg?.host || "github.com"}) · 账号 @${login}` };
    }
    const raw = await runCli("gitlab", ["api", "user"], { cwd, on, timeout: 10000, cfg });
    const u = JSON.parse(raw || "{}");
    const user = String(u.username || u.name || "ok");
    return { ok: true, user, detail: `已连接 GitLab (${cfg?.host || "default"}) · 账号 @${user}` };
  } catch (e) {
    return { ok: false, user: "", detail: String(e?.message ?? e) };
  }
}

function cached(key, fn, force = false, ttl = TTL_MS) {
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.val);
  if (inFlight.has(key)) return inFlight.get(key);
  const p = fn().then((val) => {
    cache.set(key, { val, at: Date.now() });
    if (cache.size > 160) cache.delete(cache.keys().next().value);
    if (key.startsWith("list:") || key.startsWith("me:") || key.startsWith("repos:")) scheduleDiskCacheSave();
    return val;
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

export function clearForgeCache(prefix = "") {
  for (const k of cache.keys()) if (!prefix || k.startsWith(prefix)) cache.delete(k);
}

export async function readRemotes(cwd, on) {
  if (!cwd) return { all: [], github: null, gitlab: null };
  return cached(`rem:${on ?? ""}:${cwd}`, async () => {
    const [r, cfg] = await Promise.all([
      exec("git", ["remote", "-v"], { cwd, on, timeout: 6000 }).catch(() => ({ code: 1, stdout: "" })),
      loadForgeConfig(false).catch(() => null),
    ]);
    return detectRemotes(r.code === 0 ? r.stdout : "", {
      github: cfg?.github?.host,
      gitlab: cfg?.gitlab?.host,
    });
  });
}

const githubApiBase = (host) => (!host || host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`);
const githubHeaders = (token, accept = "application/vnd.github+json") => ({
  Authorization: `Bearer ${token}`,
  Accept: accept,
  "User-Agent": "herdr-git-panel",
});
const stripHostPrefix = (repo, host) => {
  const s = String(repo ?? "").trim();
  const h = String(host ?? "").trim();
  if (h && s.startsWith(`${h}/`)) return s.slice(h.length + 1);
  return s;
};

function fetchWithTimeout(url, headers = {}, ms = 15000, sleepFn = null) {
  const cleanHeaders = {};
  if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) if (v !== undefined && v !== null) cleanHeaders[String(k)] = String(v);
  }
  const req = fetch(url, { headers: cleanHeaders });
  const sleeper = typeof sleepFn === "function" ? sleepFn : sleepFn?.sleep?.bind(sleepFn);
  if (!sleeper || !(ms > 0)) return req;
  req.catch(() => {});
  return Promise.race([req, sleeper(ms).then(() => { throw new Error(`fetch timeout (${ms}ms)`); })]);
}

async function fetchJson(url, headers = {}, sleepFn = null) {
  const r = await fetchWithTimeout(url, headers, 15000, sleepFn);
  if (!r.ok) {
    const txt = await r.text().catch(() => "");
    throw Object.assign(new Error(`HTTP ${r.status}${txt ? `: ${txt.slice(0, 160)}` : ""}`), { httpStatus: r.status });
  }
  return r.json();
}

async function fetchText(url, headers = {}, sleepFn = null) {
  const r = await fetchWithTimeout(url, headers, 15000, sleepFn);
  if (!r.ok) {
    const txt = await r.text().catch(() => "");
    throw Object.assign(new Error(`HTTP ${r.status}${txt ? `: ${txt.slice(0, 160)}` : ""}`), { httpStatus: r.status });
  }
  return r.text();
}

function mapGithubRestPr(p) {
  const st = p?.merged_at ? "MERGED" : String(p?.state ?? "open").toUpperCase();
  return normalizeGithubPr({
    number: p.number,
    title: p.title,
    body: p.body || "",
    state: st,
    isDraft: Boolean(p.draft),
    headRefName: p.head?.ref || "",
    baseRefName: p.base?.ref || "",
    author: { login: p.user?.login || "unknown" },
    updatedAt: p.updated_at || p.created_at || "",
    url: p.html_url || "",
    labels: (p.labels || []).map((l) => (typeof l === "string" ? l : l.name)),
    assignees: (p.assignees || []).map((a) => ({ login: a.login })),
    reviewRequests: (p.requested_reviewers || []).map((r) => ({ login: r.login })),
    commentsCount: Number(p.comments || 0) + Number(p.review_comments || 0),
    additions: Number(p.additions) || 0,
    deletions: Number(p.deletions) || 0,
    changedFiles: Number(p.changed_files) || 0,
    repository: p.base?.repo?.full_name ? { nameWithOwner: p.base.repo.full_name } : undefined,
  });
}

export async function readMe(provider, { cwd, on } = {}) {
  await hydrateDiskCache();
  const key = `me:${provider}:${on ?? ""}`;
  const hit = cache.get(key);
  if (hit && hit.val && Date.now() - hit.at < ME_TTL_MS) return hit.val;
  if (inFlight.has(key)) return inFlight.get(key);
  const p = (async () => {
    try {
      const fullCfg = (await loadForgeConfig())[provider];
      let user = "";
      if (fullCfg?.token && !fullCfg.proxy) {
        try {
          if (provider === "github") {
            const apiHost = !fullCfg.host || fullCfg.host === "github.com" ? "https://api.github.com" : `https://${fullCfg.host}/api/v3`;
            const u = await fetchJson(`${apiHost}/user`, { Authorization: `Bearer ${fullCfg.token}`, Accept: "application/vnd.github+json", "User-Agent": "herdr-git-panel" });
            user = String(u?.login || "");
          } else if (fullCfg.host) {
            const u = await fetchJson(`https://${fullCfg.host}/api/v4/user`, { "PRIVATE-TOKEN": fullCfg.token });
            user = String(u?.username || u?.name || "");
          }
        } catch {}
      }
      if (!user) {
        if (provider === "github") {
          user = (await runCli("github", ["api", "user", "--jq", ".login"], { cwd, on, timeout: 8000 })).trim();
        } else {
          const out = await runCli("gitlab", ["api", "user"], { cwd, on, timeout: 8000 });
          const u = JSON.parse(out || "{}");
          user = String(u.username || u.name || "");
        }
      }
      if (user) {
        cache.set(key, { val: user, at: Date.now() });
        scheduleDiskCacheSave();
      }
      return user;
    } catch { return ""; }
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

export async function listItems(provider, { cwd, on, repo = "", state = "open", force = false } = {}) {
  await hydrateDiskCache();
  const key = listCacheKey(provider, { on, repo, state });
  return cached(key, async () => {
    const fullCfg = (await loadForgeConfig())[provider];
    // Direct HTTPS fetch fast path (zero subprocess spawn, zero macOS Keychain IPC!)
    if (fullCfg?.token && !fullCfg.proxy) {
      try {
        if (provider === "gitlab" && fullCfg.host) {
          const glState = state === "merged" ? "merged" : state === "closed" ? "closed" : state === "all" ? "all" : "opened";
          let url;
          if (repo) {
            const hostPref = `${fullCfg.host}/`;
            const proj = repo.startsWith(hostPref) ? repo.slice(hostPref.length) : repo;
            url = `https://${fullCfg.host}/api/v4/projects/${encodeURIComponent(proj)}/merge_requests?state=${glState}&per_page=25`;
          } else {
            url = `https://${fullCfg.host}/api/v4/merge_requests?scope=all&state=${glState}&per_page=25`;
          }
          const raw = await fetchJson(url, { "PRIVATE-TOKEN": fullCfg.token });
          return (Array.isArray(raw) ? raw : []).map(normalizeGitlabMr);
        }
        if (provider === "github") {
          const apiHost = githubApiBase(fullCfg.host);
          const hdrs = githubHeaders(fullCfg.token);
          if (repo) {
            const ghState = state === "all" ? "all" : state === "open" ? "open" : "closed";
            const raw = await fetchJson(`${apiHost}/repos/${stripHostPrefix(repo, fullCfg.host)}/pulls?state=${ghState}&per_page=30`, hdrs);
            let list = (Array.isArray(raw) ? raw : []).map(mapGithubRestPr);
            if (state === "merged") list = list.filter((x) => x.state === "merged");
            else if (state === "closed") list = list.filter((x) => x.state === "closed");
            return list;
          }
          const me = await readMe("github", { cwd, on }).catch(() => "");
          if (me) {
            const stQ = state === "merged" ? "is:merged" : state === "closed" ? "is:closed is:unmerged" : state === "all" ? "" : "is:open";
            const q = `is:pr involves:${me}${stQ ? ` ${stQ}` : ""}`;
            const res = await fetchJson(`${apiHost}/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=30`, hdrs);
            const items = Array.isArray(res?.items) ? res.items : [];
            return items.map((it) => {
              const repoName = String(it.repository_url || "").replace(/^https?:\/\/[^/]+\/repos\//i, "");
              return normalizeGithubPr({
                number: it.number,
                title: it.title,
                body: it.body || "",
                state: it.pull_request?.merged_at ? "MERGED" : String(it.state || "open").toUpperCase(),
                isDraft: Boolean(it.draft),
                author: { login: it.user?.login || "unknown" },
                updatedAt: it.updated_at || it.created_at || "",
                url: it.html_url || "",
                labels: (it.labels || []).map((l) => (typeof l === "string" ? l : l.name)),
                assignees: (it.assignees || []).map((a) => ({ login: a.login })),
                commentsCount: Number(it.comments) || 0,
                repository: repoName ? { nameWithOwner: repoName } : undefined,
              });
            });
          }
        }
      } catch {}
    }
    if (provider === "github") {
      if (repo) {
        const fields = "number,title,state,isDraft,headRefName,baseRefName,author,updatedAt,url,reviewDecision,reviewRequests,assignees,labels,comments,additions,deletions,changedFiles,mergeable,statusCheckRollup";
        const args = ["pr", "list", "--state", state, "--limit", "30", "--json", fields, "--repo", repo];
        let raw = [];
        try { raw = JSON.parse((await runCli("github", args, { cwd, on })) || "[]"); } catch { raw = []; }
        return (Array.isArray(raw) ? raw : []).map(normalizeGithubPr);
      }
      const args = ["search", "prs", "--involves", "@me", "--limit", "30", "--json", "number,title,state,isDraft,author,updatedAt,url,repository,labels,commentsCount"];
      if (state === "open" || state === "closed") args.push("--state", state);
      else if (state === "merged") args.push("--merged");
      let raw = [];
      try { raw = JSON.parse((await runCli("github", args, { cwd, on })) || "[]"); } catch { raw = []; }
      return (Array.isArray(raw) ? raw : []).map(normalizeGithubPr);
    }
    if (repo) {
      const args = ["mr", "list", "-F", "json", "--per-page", "25", "-R", repo];
      if (state === "merged") args.push("--merged");
      else if (state === "closed") args.push("--closed");
      else if (state === "all") args.push("--all");
      let raw = [];
      try { raw = JSON.parse((await runCli("gitlab", args, { cwd, on })) || "[]"); } catch { raw = []; }
      return (Array.isArray(raw) ? raw : []).map(normalizeGitlabMr);
    }
    const glState = state === "merged" ? "merged" : state === "closed" ? "closed" : state === "all" ? "all" : "opened";
    let raw = [];
    try { raw = JSON.parse((await runCli("gitlab", ["api", `merge_requests?scope=all&state=${glState}&per_page=25`], { cwd, on })) || "[]"); } catch { raw = []; }
    return (Array.isArray(raw) ? raw : []).map(normalizeGitlabMr);
  }, force);
}

export async function listRepos(provider, { cwd, on, force = false } = {}) {
  await hydrateDiskCache();
  const key = reposCacheKey(provider, { on });
  return cached(key, async () => {
    const fullCfg = (await loadForgeConfig())[provider];
    const dedupe = (arr) => {
      const seen = new Set(), out = [];
      for (const r of arr) {
        if (!r?.spec || seen.has(r.spec)) continue;
        seen.add(r.spec);
        out.push(r);
      }
      return out;
    };
    if (fullCfg?.token && !fullCfg.proxy) {
      try {
        if (provider === "github") {
          const apiHost = githubApiBase(fullCfg.host);
          const hdrs = githubHeaders(fullCfg.token);
          const p1 = await fetchJson(`${apiHost}/user/repos?sort=pushed&direction=desc&per_page=100&affiliation=owner,collaborator,organization_member&page=1`, hdrs);
          let raw = Array.isArray(p1) ? p1 : [];
          if (raw.length === 100) {
            const p2 = await fetchJson(`${apiHost}/user/repos?sort=pushed&direction=desc&per_page=100&affiliation=owner,collaborator,organization_member&page=2`, hdrs).catch(() => []);
            if (Array.isArray(p2)) raw = raw.concat(p2);
          }
          return dedupe(raw.map(normalizeGithubRepo));
        }
        if (provider === "gitlab" && fullCfg.host) {
          const hdrs = { "PRIVATE-TOKEN": fullCfg.token };
          const p1 = await fetchJson(`https://${fullCfg.host}/api/v4/projects?membership=true&simple=true&order_by=last_activity_at&sort=desc&per_page=100&page=1`, hdrs);
          let raw = Array.isArray(p1) ? p1 : [];
          if (raw.length === 100) {
            const p2 = await fetchJson(`https://${fullCfg.host}/api/v4/projects?membership=true&simple=true&order_by=last_activity_at&sort=desc&per_page=100&page=2`, hdrs).catch(() => []);
            if (Array.isArray(p2)) raw = raw.concat(p2);
          }
          return dedupe(raw.map((p) => normalizeGitlabRepo(p, fullCfg.host)));
        }
      } catch {}
    }
    if (provider === "github") {
      let raw = [];
      try { raw = JSON.parse((await runCli("github", ["repo", "list", "--limit", "100", "--json", "nameWithOwner,name,defaultBranchRef,isPrivate,pushedAt,url,isArchived"], { cwd, on })) || "[]"); } catch { raw = []; }
      return dedupe((Array.isArray(raw) ? raw : []).map(normalizeGithubRepo));
    }
    let raw = [];
    try { raw = JSON.parse((await runCli("gitlab", ["api", "projects?membership=true&simple=true&order_by=last_activity_at&sort=desc&per_page=100"], { cwd, on })) || "[]"); } catch { raw = []; }
    return dedupe((Array.isArray(raw) ? raw : []).map((p) => normalizeGitlabRepo(p, fullCfg?.host || "")));
  }, force, REPOS_TTL_MS);
}

export function prewarmForge(cwd, on, remotes) {
  if (!cwd) return;
  hydrateDiskCache().then(() => {
    const ghRepo = remotes?.github?.spec || "";
    const glRepo = remotes?.gitlab?.spec || "";
    listItems("github", { cwd, on, repo: ghRepo, state: "open" }).catch(() => {});
    listItems("gitlab", { cwd, on, repo: glRepo, state: "open" }).catch(() => {});
    listRepos("github", { cwd, on }).catch(() => {});
    listRepos("gitlab", { cwd, on }).catch(() => {});
  }).catch(() => {});
}

export async function viewItem(provider, number, { cwd, on, repo = "", force = false } = {}) {
  const key = viewCacheKey(provider, number, { cwd, on, repo });
  return cached(key, async () => {
    const fullCfg = (await loadForgeConfig())[provider];
    // Direct HTTPS parallel fast path (5-10x faster than CLI spawn, zero macOS Keychain IPC)
    if (fullCfg?.token && !fullCfg.proxy && repo) {
      try {
        if (provider === "github") {
          const apiHost = githubApiBase(fullCfg.host);
          const hdrs = githubHeaders(fullCfg.token);
          const rPath = stripHostPrefix(repo, fullCfg.host);
          const [pr, files, comments, reviews, commits] = await Promise.all([
            fetchJson(`${apiHost}/repos/${rPath}/pulls/${number}`, hdrs),
            fetchJson(`${apiHost}/repos/${rPath}/pulls/${number}/files?per_page=100`, hdrs).catch(() => []),
            fetchJson(`${apiHost}/repos/${rPath}/issues/${number}/comments?per_page=100`, hdrs).catch(() => []),
            fetchJson(`${apiHost}/repos/${rPath}/pulls/${number}/reviews?per_page=100`, hdrs).catch(() => []),
            fetchJson(`${apiHost}/repos/${rPath}/pulls/${number}/commits?per_page=100`, hdrs).catch(() => []),
          ]);
          const checksRes = pr?.head?.sha
            ? await fetchJson(`${apiHost}/repos/${rPath}/commits/${pr.head.sha}/check-runs?per_page=50`, hdrs).catch(() => null)
            : null;
          const st = pr?.merged_at ? "MERGED" : String(pr?.state ?? "open").toUpperCase();
          return normalizeGithubPr({
            number: pr.number,
            title: pr.title,
            body: pr.body || "",
            state: st,
            isDraft: Boolean(pr.draft),
            headRefName: pr.head?.ref || "",
            baseRefName: pr.base?.ref || "",
            author: { login: pr.user?.login || "unknown" },
            updatedAt: pr.updated_at || pr.created_at || "",
            url: pr.html_url || "",
            labels: (pr.labels || []).map((l) => (typeof l === "string" ? l : l.name)),
            assignees: (pr.assignees || []).map((a) => ({ login: a.login })),
            reviewRequests: (pr.requested_reviewers || []).map((r) => ({ login: r.login })),
            comments: (Array.isArray(comments) ? comments : []).map((cm) => ({
              id: cm.id, author: { login: cm.user?.login || "unknown" }, body: cm.body || "", createdAt: cm.created_at || "",
            })),
            reviews: (Array.isArray(reviews) ? reviews : []).map((rv) => ({
              id: rv.id, author: { login: rv.user?.login || "reviewer" }, body: rv.body || "", state: rv.state, submittedAt: rv.submitted_at || "",
            })),
            files: (Array.isArray(files) ? files : []).map((f) => ({
              path: f.filename, additions: f.additions, deletions: f.deletions,
            })),
            commits: (Array.isArray(commits) ? commits : []).map((c) => ({
              oid: c.sha, messageHeadline: String(c.commit?.message || "").split("\n")[0],
              authors: [{ login: c.author?.login || c.commit?.author?.name || "" }],
              committedDate: c.commit?.committer?.date || "",
            })),
            statusCheckRollup: (Array.isArray(checksRes?.check_runs) ? checksRes.check_runs : []).map((cr) => ({
              name: cr.name, status: cr.status, conclusion: cr.conclusion, detailsUrl: cr.html_url || cr.details_url || "", databaseId: cr.id,
            })),
            additions: Number(pr.additions) || 0,
            deletions: Number(pr.deletions) || 0,
            changedFiles: Number(pr.changed_files) || (Array.isArray(files) ? files.length : 0),
            mergeable: pr.mergeable === false ? "CONFLICTING" : "MERGEABLE",
            repository: { nameWithOwner: rPath },
          });
        }
        if (provider === "gitlab" && fullCfg.host) {
          const hdrs = { "PRIVATE-TOKEN": fullCfg.token };
          const proj = encodeURIComponent(stripHostPrefix(repo, fullCfg.host));
          const base = `https://${fullCfg.host}/api/v4/projects/${proj}/merge_requests/${number}`;
          const [mr, ch, notes, commits, pipes] = await Promise.all([
            fetchJson(base, hdrs),
            fetchJson(`${base}/changes`, hdrs).catch(() => null),
            fetchJson(`${base}/notes?per_page=100`, hdrs).catch(() => []),
            fetchJson(`${base}/commits?per_page=100`, hdrs).catch(() => []),
            fetchJson(`${base}/pipelines?per_page=10`, hdrs).catch(() => []),
          ]);
          return normalizeGitlabMr({
            ...mr,
            changes: Array.isArray(ch?.changes) ? ch.changes : mr.changes,
            notes: Array.isArray(notes) ? notes : mr.notes,
            commits: Array.isArray(commits) ? commits : mr.commits,
            head_pipeline: mr.head_pipeline || (Array.isArray(pipes) ? pipes[0] : null),
          });
        }
      } catch {}
    }
    if (provider === "github") {
      const fields = "number,title,body,state,isDraft,headRefName,baseRefName,author,updatedAt,url,reviewDecision,reviewRequests,assignees,labels,comments,reviews,files,commits,additions,deletions,changedFiles,mergeable,statusCheckRollup";
      const args = ["pr", "view", String(number), "--json", fields];
      if (repo) args.push("--repo", repo);
      let raw = {};
      try { raw = JSON.parse((await runCli("github", args, { cwd, on })) || "{}"); } catch { raw = {}; }
      return normalizeGithubPr(raw);
    }
    const args = ["mr", "view", String(number), "--comments", "-F", "json"];
    if (repo) args.push("-R", repo);
    let raw = {};
    try { raw = JSON.parse((await runCli("gitlab", args, { cwd, on })) || "{}"); } catch { raw = {}; }
    return normalizeGitlabMr(raw);
  }, force);
}

export async function readItemDiff(provider, number, { cwd, on, repo = "" } = {}) {
  const fullCfg = (await loadForgeConfig())[provider];
  if (fullCfg?.token && !fullCfg.proxy && repo) {
    try {
      if (provider === "github") {
        const apiHost = githubApiBase(fullCfg.host);
        return await fetchText(`${apiHost}/repos/${stripHostPrefix(repo, fullCfg.host)}/pulls/${number}`, githubHeaders(fullCfg.token, "application/vnd.github.v3.diff"));
      }
      if (provider === "gitlab" && fullCfg.host) {
        const proj = encodeURIComponent(stripHostPrefix(repo, fullCfg.host));
        const ch = await fetchJson(`https://${fullCfg.host}/api/v4/projects/${proj}/merge_requests/${number}/changes`, { "PRIVATE-TOKEN": fullCfg.token });
        if (Array.isArray(ch?.changes)) {
          return ch.changes.map((c) => `--- a/${c.old_path || c.new_path}\n+++ b/${c.new_path || c.old_path}\n${c.diff || ""}`).join("\n");
        }
      }
    } catch {}
  }
  if (provider === "github") {
    const args = ["pr", "diff", String(number), "--color=never"];
    if (repo) args.push("--repo", repo);
    return runCli("github", args, { cwd, on, timeout: 30000 });
  }
  const args = ["mr", "diff", String(number), "--color=never"];
  if (repo) args.push("-R", repo);
  return runCli("gitlab", args, { cwd, on, timeout: 30000 });
}

export async function checkoutItem(provider, number, { cwd, on, repo = "", remoteName = "origin" } = {}) {
  const tryCli = async () => {
    if (provider === "github") {
      const args = ["pr", "checkout", String(number)];
      if (repo) args.push("--repo", repo);
      return runCli("github", args, { cwd, on, timeout: 45000, localOnly: false });
    }
    const args = ["mr", "checkout", String(number)];
    if (repo) args.push("-R", repo);
    return runCli("gitlab", args, { cwd, on, timeout: 45000, localOnly: false });
  };
  try {
    return await tryCli();
  } catch (err) {
    if (!on) throw err;
    // Pure-Git fallback on remote hosts without gh/glab installed!
    const spec = buildPureGitCheckoutSpec(provider, number, remoteName);
    if (!spec) throw err;
    const f = await exec("env", ["GIT_TERMINAL_PROMPT=0", "git", "fetch", spec.remote, spec.refspec], { cwd, on, timeout: 45000 });
    if (f.code !== 0) throw new Error(f.stderr?.trim() || err.message);
    const sw = await exec("git", ["switch", spec.branch], { cwd, on, timeout: 15000 });
    if (sw.code !== 0) throw new Error(sw.stderr?.trim() || "git switch failed");
    return `Switched to branch ${spec.branch}`;
  }
}

export async function commentItem(provider, number, body, { cwd, on, repo = "" } = {}) {
  const text = String(body ?? "").trim();
  if (!text) throw new Error("评论内容不能为空");
  if (provider === "github") {
    const args = ["pr", "comment", String(number), "--body", text];
    if (repo) args.push("--repo", repo);
    const out = await runCli("github", args, { cwd, on });
    clearForgeCache(`view:github:`);
    return out;
  }
  const args = ["mr", "note", String(number), "-m", text];
  if (repo) args.push("-R", repo);
  const out = await runCli("gitlab", args, { cwd, on });
  clearForgeCache(`view:gitlab:`);
  return out;
}

export async function reviewItem(provider, number, { action = "approve", body = "" } = {}, { cwd, on, repo = "" } = {}) {
  if (provider === "github") {
    const args = ["pr", "review", String(number)];
    if (action === "approve") args.push("--approve");
    else if (action === "request-changes") args.push("--request-changes");
    else args.push("--comment");
    if (body.trim()) args.push("--body", body.trim());
    if (repo) args.push("--repo", repo);
    const out = await runCli("github", args, { cwd, on });
    clearForgeCache("list:github:"); clearForgeCache("view:github:");
    return out;
  }
  const sub = action === "revoke" ? "revoke" : "approve";
  const args = ["mr", sub, String(number)];
  if (repo) args.push("-R", repo);
  const out = await runCli("gitlab", args, { cwd, on });
  if (body.trim()) await commentItem("gitlab", number, body.trim(), { cwd, on, repo });
  clearForgeCache("list:gitlab:"); clearForgeCache("view:gitlab:");
  return out;
}

export async function mergeItem(provider, number, { method = "merge", deleteBranch = false } = {}, { cwd, on, repo = "" } = {}) {
  if (provider === "github") {
    const args = ["pr", "merge", String(number), method === "squash" ? "--squash" : method === "rebase" ? "--rebase" : "--merge"];
    if (deleteBranch) args.push("--delete-branch");
    if (repo) args.push("--repo", repo);
    const out = await runCli("github", args, { cwd, on, timeout: 45000 });
    clearForgeCache("list:github:"); clearForgeCache("view:github:");
    return out;
  }
  const args = ["mr", "merge", String(number), "--yes"];
  if (method === "squash") args.push("--squash");
  else if (method === "rebase") args.push("--rebase");
  if (deleteBranch) args.push("--remove-source-branch");
  if (repo) args.push("-R", repo);
  const out = await runCli("gitlab", args, { cwd, on, timeout: 45000 });
  clearForgeCache("list:gitlab:"); clearForgeCache("view:gitlab:");
  return out;
}

export async function updateBranch(provider, number, { cwd, on, repo = "" } = {}) {
  if (provider === "github") {
    const args = ["pr", "update-branch", String(number)];
    if (repo) args.push("--repo", repo);
    return runCli("github", args, { cwd, on, timeout: 45000 });
  }
  const args = ["mr", "rebase", String(number)];
  if (repo) args.push("-R", repo);
  return runCli("gitlab", args, { cwd, on, timeout: 45000 });
}

export async function setDraftState(provider, number, makeDraft, { cwd, on, repo = "" } = {}) {
  if (provider === "github") {
    const args = ["pr", "ready", String(number)];
    if (makeDraft) args.push("--undo");
    if (repo) args.push("--repo", repo);
    const out = await runCli("github", args, { cwd, on });
    clearForgeCache("list:github:"); clearForgeCache("view:github:");
    return out;
  }
  const args = ["mr", "update", String(number), makeDraft ? "--draft" : "--ready"];
  if (repo) args.push("-R", repo);
  const out = await runCli("gitlab", args, { cwd, on });
  clearForgeCache("list:gitlab:"); clearForgeCache("view:gitlab:");
  return out;
}

export async function setCloseState(provider, number, close, { cwd, on, repo = "" } = {}) {
  const args = [provider === "gitlab" ? "mr" : "pr", close ? "close" : "reopen", String(number)];
  if (repo) args.push(provider === "gitlab" ? "-R" : "--repo", repo);
  const out = await runCli(provider, args, { cwd, on });
  clearForgeCache(`list:${provider}:`); clearForgeCache(`view:${provider}:`);
  return out;
}

export async function createItem(provider, { title, body = "", base = "", draft = false } = {}, { cwd, on, repo = "" } = {}) {
  if (!String(title ?? "").trim()) throw new Error("标题不能为空");
  const runRemote = async () => {
    if (provider === "github") {
      const args = ["pr", "create", "--title", title.trim(), "--body", body.trim()];
      if (base.trim()) args.push("--base", base.trim());
      if (draft) args.push("--draft");
      if (repo) args.push("--repo", repo);
      return await runCli("github", args, { cwd, on, timeout: 45000, localOnly: false });
    }
    const args = ["mr", "create", "--title", title.trim(), "--description", body.trim(), "--yes"];
    if (base.trim()) args.push("--target-branch", base.trim());
    if (draft) args.push("--draft");
    if (repo) args.push("-R", repo);
    return await runCli("gitlab", args, { cwd, on, timeout: 45000, localOnly: false });
  };
  try {
    const out = await runRemote();
    clearForgeCache(`list:${provider}:`);
    return out.trim();
  } catch (err) {
    if (!on || !repo) throw err;
    // Remote lacks gh/glab: push current branch remotely, then create PR/MR via local CLI with --repo!
    const brRes = await exec("git", ["symbolic-ref", "--short", "HEAD"], { cwd, on, timeout: 10000 });
    const headBranch = brRes.code === 0 ? brRes.stdout.trim() : "";
    if (!headBranch) throw err;
    const pushRes = await exec("env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "-u", "origin", headBranch], { cwd, on, timeout: 45000 });
    if (pushRes.code !== 0) throw new Error(pushRes.stderr?.trim() || err.message);
    if (provider === "github") {
      const args = ["pr", "create", "--repo", repo, "--head", headBranch, "--title", title.trim(), "--body", body.trim()];
      if (base.trim()) args.push("--base", base.trim());
      if (draft) args.push("--draft");
      const out = await runCli("github", args, { cwd, on, timeout: 45000, localOnly: true });
      clearForgeCache("list:github:");
      return out.trim();
    }
    const args = ["mr", "create", "-R", repo, "--source-branch", headBranch, "--title", title.trim(), "--description", body.trim(), "--yes"];
    if (base.trim()) args.push("--target-branch", base.trim());
    if (draft) args.push("--draft");
    const out = await runCli("gitlab", args, { cwd, on, timeout: 45000, localOnly: true });
    clearForgeCache("list:gitlab:");
    return out.trim();
  }
}

export async function sendItemToActiveAgent(item, { intent = "review", failedLog = "", repoPath = "" } = {}) {
  const sp = (spaces() ?? []).find((s) => s.active);
  const tabIds = new Set((sp?.tabs ?? []).map((t) => t.id));
  const allPanes = panes() ?? [];
  const target = allPanes.find((p) => p.terminal && tabIds.has(p.tab) && p.program?.agent)
    ?? allPanes.find((p) => p.terminal && tabIds.has(p.tab))
    ?? allPanes.find((p) => p.terminal && p.program?.agent)
    ?? allPanes.find((p) => p.terminal);
  if (!target?.terminal) throw new Error("当前工作区未找到可用的 Agent 终端，请先打开一个 Agent 标签页");
  const prompt = buildForgeAgentPrompt(item, { intent, failedLog, repoPath });
  const r = await exec("env", [
    "-u", "HC_TERMINAL_ID", "-u", "HC_SCOPE", "-u", "HC_TERMINAL_SOCKET",
    "sh", "-c", 'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" exec hc "$@"',
    "hc-send", "send", String(target.terminal), prompt,
  ], { timeout: 10000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || "hc send 失败").trim());
  return target;
}

function hashShort(str) {
  let h = 2166136261;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function safeAttachName(name, ext) {
  let base = String(name ?? "file").replace(/[\\/:*?"<>|\r\n]+/g, "_").replace(/^\.+/, "").slice(0, 64) || "file";
  if (ext && !base.toLowerCase().endsWith(`.${ext.toLowerCase()}`)) base = `${base}.${ext}`;
  return base;
}

export async function downloadForgeAttachment(provider, attachment, { cwd, on } = {}) {
  const url = String(attachment?.url ?? "").trim();
  if (!/^https?:\/\//i.test(url)) throw new Error("无效的附件地址");
  const fullCfg = (await loadForgeConfig())[provider] ?? {};
  const dir = `${appHome()}/data/git-panel/attachments`;
  const fileName = `${hashShort(url)}-${safeAttachName(attachment.name, attachment.ext)}`;
  const localPath = `${dir}/${fileName}`;
  const relPath = `data/git-panel/attachments/${fileName}`;
  const exists = await exec("test", ["-s", localPath], { timeout: 1500 }).catch(() => null);
  if (exists?.code === 0) return { localPath, relPath };

  await mkdir(dir, { recursive: true }).catch(() => {});
  const urlHost = (/^https?:\/\/([^/:]+)/i.exec(url)?.[1] ?? "").toLowerCase();
  const cfgHost = String(fullCfg.host || (provider === "github" ? "github.com" : "")).toLowerCase();
  const sameHost = Boolean(urlHost && cfgHost && (urlHost === cfgHost || (provider === "github" && (urlHost === "github.com" || urlHost === "api.github.com" || urlHost === "raw.githubusercontent.com"))));
  const args = ["-fsSL", "--max-time", "30", "-o", `${localPath}.tmp`];
  if (sameHost && fullCfg.token) {
    if (provider === "gitlab") args.push("-H", `PRIVATE-TOKEN: ${fullCfg.token}`);
    else args.push("-H", `Authorization: Bearer ${fullCfg.token}`);
  }
  if (fullCfg.proxy) args.push("--proxy", fullCfg.proxy);
  args.push(url);
  const r = await exec("curl", args, { cwd: home(), timeout: 35000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
  if (r.code !== 0) {
    await exec("rm", ["-f", `${localPath}.tmp`], { timeout: 1500 }).catch(() => {});
    throw new Error((r.stderr || `下载附件失败 (exit ${r.code})`).trim().slice(0, 180));
  }
  await exec("mv", ["-f", `${localPath}.tmp`, localPath], { timeout: 2000 });
  return { localPath, relPath };
}
