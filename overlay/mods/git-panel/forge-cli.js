// Unified GitHub (gh) & GitLab (glab) CLI bridge with 30s SWR cache and dedupe.
import * as herdr from "herdr";
import { appHome, exec, home } from "herdr";
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import { fileExists, findNodeBin, isWinPlatform, psQuote } from "./platform-runtime.js";
import { findToolBin } from "./tool-bin.js";
import { askHelper } from "./pr-store.js";
import { splitRepo } from "./review-core.js";
const app = () => herdr.window?.();
import { accountFor, accountHosts, accountOf, bindAccount, serverOf, withFound } from "./forge-account.js";
import {
  buildForgeEnvPairs, classifyForgeError, detectRemotes,
  hostTrouble,
  extractForgeImportSources, isCliMissingError,
  normalizeForgeConfig, normalizeGithubPr, normalizeGithubRepo,
  normalizeGitlabMr, normalizeGitlabRepo, recordSyncDirectory,
  repoMatchesConfiguredHost, resolveRepoCloneUrl, resolveVerifiedRemoteEntry,
  selectForgeProfile, tokenGoesTo,
} from "./forge-core.js";
import { buildPureGitCheckoutSpec, stripLocalProxyEnv } from "./remote-batch.js";

const TTL_MS = 180000;        // 3 min fresh SWR cache
const REPOS_TTL_MS = 300000;  // 5 min cached repo list
const ME_TTL_MS = 600000;     // 10 min cached username
const STALE_MAX_MS = 1800000; // 30 min stale-usable for <1ms instant paint
const TIMEOUT = 25000;

const cache = globalThis[Symbol.for("git-panel.forgeCache.v2")] ??= new Map();
const inFlight = new Map();
const binCache = globalThis[Symbol.for("git-panel.forgeBins.v1")] ??= { gh: null, glab: null };
const verifiedCliLogins = new Map();
let forgeCfgCache = null;
let configEpoch = 1;
let diskHydrated = Boolean(globalThis[Symbol.for("git-panel.forgeDiskLoaded.v2")]);
let diskSaving = false;
let lastDiskSaveAt = 0;

export function getConfigEpoch() { return configEpoch; }

function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function accountNamespace(provider, cfg, on = null) {
  const host = String(cfg?.host || (provider === "gitlab" ? "gitlab.com" : "github.com")).trim().toLowerCase();
  const tok = String(cfg?.token || "").trim();
  if (tok) {
    // Non-sensitive deterministic namespace distinguishing accounts/tokens without writing any secret to disk
    return `${host}#t:${fnv1aHex(`${provider}\0${host}\0${tok.length}\0${tok}`)}`;
  }
  const login = verifiedCliLogins.get(`${provider}\0${on ?? ""}\0${host}`) || "";
  return login ? `${host}#u:${login.toLowerCase()}` : `${host}#anon`;
}

function isDiskCacheEligible(key) {
  if (!(key.startsWith("list:") || key.startsWith("me:") || key.startsWith("repos:"))) return false;
  return !key.includes("#anon:");
}

const cfgPath = () => `${appHome()}/data/git-panel/forge-config.json`;
const cachePath = () => `${appHome()}/data/git-panel/forge-cache.json`;

async function hydrateDiskCache() {
  if (diskHydrated) return;
  diskHydrated = true;
  globalThis[Symbol.for("git-panel.forgeDiskLoaded.v2")] = true;
  try {
    const raw = await readFile(cachePath(), "utf8").catch(() => null);
    if (!raw) return;
    const obj = JSON.parse(raw);
    const now = Date.now();
    for (const [k, entry] of Object.entries(obj || {})) {
      if (!entry || typeof entry.at !== "number" || now - entry.at > STALE_MAX_MS) continue;
      if (!isDiskCacheEligible(k)) continue;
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
        if (isDiskCacheEligible(k)) { out[k] = entry; count++; }
      }
      await mkdir(`${appHome()}/data/git-panel`, { recursive: true }).catch(() => {});
      await writeFile(cachePath(), JSON.stringify(out), "utf8");
    } catch {} finally {
      diskSaving = false;
    }
  })();
}

function currentNsSync(provider, on = null, repo = "") {
  return accountNamespace(provider, forgeCfgCache && accountOf(forgeCfgCache[provider], provider, repo), on);
}

export function listCacheKey(provider, { on, repo = "", state = "open", ns = null } = {}) {
  const acct = ns ?? currentNsSync(provider, on, repo);
  return `list:${provider}:${acct}:${on ?? ""}:${repo || "__GLOBAL__"}:${state}`;
}

export function reposCacheKey(provider, { on, ns = null } = {}) {
  const acct = ns ?? currentNsSync(provider, on);
  return `repos:${provider}:${acct}:${on ?? ""}`;
}

export function viewCacheKey(provider, number, { cwd, on, repo = "", ns = null } = {}) {
  const acct = ns ?? currentNsSync(provider, on, repo);
  return `view:${provider}:${acct}:${on ?? ""}:${repo || cwd}:${number}`;
}

export function meCacheKey(provider, { on, repo = "", ns = null } = {}) {
  const acct = ns ?? currentNsSync(provider, on, repo);
  return `me:${provider}:${acct}:${on ?? ""}`;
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
  const [magRaw, glabMac, glabXdg, glabWin, ghRaw, ghWin] = await Promise.all([
    readFile(`${h}/.config/magpie/library.json`, "utf8").catch(() => null),
    readFile(`${h}/Library/Application Support/glab-cli/config.yml`, "utf8").catch(() => null),
    readFile(`${h}/.config/glab-cli/config.yml`, "utf8").catch(() => null),
    readFile(`${h}/AppData/Roaming/glab-cli/config.yml`, "utf8").catch(() => null),
    readFile(`${h}/.config/gh/hosts.yml`, "utf8").catch(() => null),
    readFile(`${h}/AppData/Roaming/GitHub CLI/hosts.yml`, "utf8").catch(() => null),
  ]);
  let magpieLibrary = null;
  if (magRaw) { try { magpieLibrary = JSON.parse(magRaw); } catch {} }
  const all = extractForgeImportSources({
    magpieLibrary,
    glabConfigYml: glabMac || glabXdg || glabWin || "",
    ghHostsYml: ghRaw || ghWin || "",
  });
  const entry = all[key];
  if (key === "gitlab") {
    if (entry.cli.host && !entry.cli.token) {
      const glBin = await findBin("glab", null);
      const r = await runSecretEnvExec({ env: ["GLAB_CHECK_UPDATE=0", "GLAB_SEND_TELEMETRY=false"], provider: "gitlab", server: entry.cli.host },
        glBin, ["auth", "status", "--hostname", entry.cli.host, "--show-token"], { cwd: h, timeout: 5000 }).catch(() => null);
      const comb = `${r?.stdout ?? ""}\n${r?.stderr ?? ""}`;
      const m = /keyring:\s*(\S+)/i.exec(comb) || /Token[^\n:]*:\s*(\S+)/i.exec(comb);
      if (m?.[1]) { entry.cli.token = m[1].trim(); entry.cli.source = "glab-keyring"; entry.cli.available = true; }
    }
  } else if (!entry.cli.token) {
    const ghBin = await findBin("gh", null);
    const r = await exec(ghBin, ["auth", "token", "--hostname", entry.cli.host || "github.com"], { cwd: h, timeout: 4000 }).catch(() => null);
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
  const startEpoch = configEpoch;
  let parsed = {};
  try {
    const raw = await readFile(cfgPath(), "utf8").catch(() => null);
    parsed = raw ? JSON.parse(raw) : {};
  } catch { parsed = {}; }
  let norm = normalizeForgeConfig(parsed);
  if (!norm.gitlab.host || !norm.github.host) {
    const detected = await detectLocalForgeDefaults().catch(() => null);
    if (detected) norm = withFound(norm, detected);
  }
  // Never publish or return a stale config snapshot if saveForgeConfig() advanced configEpoch while reading!
  if (configEpoch !== startEpoch) {
    return forgeCfgCache ?? loadForgeConfig(true);
  }
  forgeCfgCache = norm;
  return forgeCfgCache;
}

// A file with a token in it: for the person alone before its text is there.
async function writePrivate(path, text) {
  await mkdir(`${appHome()}/data/git-panel`, { recursive: true }).catch(() => {});
  if (!isWinPlatform(app()?.platform)) {
    if (!await fileExists(path)) await writeFile(path, "", "utf8");
    await exec("chmod", ["600", path], { timeout: 2000 }).catch(() => {});
  }
  await writeFile(path, text, "utf8");
}
const privateFile = (name) => `${appHome()}/data/git-panel/${name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

export async function saveForgeConfig(next, { preserveCache = false } = {}) {
  const norm = normalizeForgeConfig(next);
  configEpoch++;
  importSourcesCache.clear();
  await writePrivate(cfgPath(), JSON.stringify(norm, null, 2) + "\n");
  forgeCfgCache = norm;
  herdr.setShared?.("git-panel.accounts", Date.now()); // the sidebar asks again (space-prs.js)
  configEpoch++;
  verifiedCliLogins.clear();
  if (!preserveCache) {
    clearForgeCache();
  } else {
    clearForgeCache("rem:");
  }
  return norm;
}

export async function switchForgeProfile(provider, profileId) {
  const full = await loadForgeConfig(false);
  const defHost = provider === "github" ? "github.com" : "";
  const updatedProvider = selectForgeProfile(full[provider], profileId, { defHost });
  return saveForgeConfig({ ...full, [provider]: updatedProvider }, { preserveCache: true });
}

/** Binds `place` (one of bindPlaces) to a saved account, or frees it. */
export async function bindForgeAccount(provider, place, profileId) {
  const full = await loadForgeConfig(false);
  return saveForgeConfig({ ...full, [provider]: bindAccount(full[provider], place, profileId) }, { preserveCache: true });
}

export async function findBin(name, on) {
  if (!on && binCache[name]) return binCache[name];
  if (on) return name;
  const hit = await findToolBin(name, { exec, home: home(), appHome: appHome(), platform: app()?.platform, noSubprocess: true });
  binCache[name] = hit || name;
  return binCache[name];
}

// Through env-run.mjs: `job` is what its file says besides how to run it.
async function runSecretEnvExec(job, bin, args, { cwd, on, timeout }) {
  const at = { exec, home: home(), appHome: appHome(), platform: app()?.platform };
  const [node, hc] = await Promise.all([findNodeBin(at), on && findToolBin("hc", at)]);
  const file = privateFile("env");
  try {
    await writePrivate(file, JSON.stringify({ ...job, ms: timeout - 500, on, cwd: cwd ?? "", hc: hc || "hc" }));
    return await exec(node || "node", [`${appHome()}/mods/git-panel/env-run.mjs`, file, bin, ...args], { cwd: on ? home() : cwd, timeout });
  } finally {
    await unlink(file).catch(() => {});
  }
}

// exec, with the account of `provider` for `repo` in the environment. `cfg`: an account that is not saved yet.
export async function accountExec(provider, { on = null, cfg = null, repo = "" } = {}) {
  // Never leak configured instance A's host/token into CLI calls targeting a different instance B!
  // Uses explicit structured `repo` parameter (never argv parsing) so `--body "--repo=..."` can never spoof host matching.
  const account = cfg ?? accountFor((await loadForgeConfig())[provider], provider, repo);
  const env = stripLocalProxyEnv(buildForgeEnvPairs(provider, account), Boolean(on)), server = serverOf(provider, repo) || account.host || "";
  // The shortest way, for a call with no secret in `env` and to github.com: gh gives that server no token of another one.
  const plain = !account.token && !account.proxy && (on || !isWinPlatform(app()?.platform) && provider === "github" && /^(github\.com)?$/i.test(server));
  return plain ? (bin, args, opts) => exec("env", [...env, bin, ...args], opts)
    : (bin, args, opts) => runSecretEnvExec({ env, provider, server }, bin, args, { ...opts, on });
}

export async function runCli(provider, args, { cwd, on, timeout = TIMEOUT, cfg = null, localOnly = true, repo = "" } = {}) {
  const runOn = localOnly ? null : on;
  const runCwd = localOnly && on ? home() : cwd;
  const bin = await findBin(provider === "gitlab" ? "glab" : "gh", runOn);
  const run = await accountExec(provider, { on: runOn, cfg, repo });
  let r;
  try {
    r = await run(bin, args, { cwd: runCwd, on: runOn, timeout });
  } catch (e) {
    throw Object.assign(new Error(String(e?.message ?? e)), { kind: "transport-error", code: -1, cliMissing: false });
  }
  if (r.code !== 0) {
    const err = classifyForgeError(r.stderr || r.stdout, r.code, provider), server = serverOf(provider, repo);
    // Its projects can't be told from groups in groups.
    if (err.kind === "not-configured" && provider === "gitlab" && server && server !== "gitlab.com" && repo.split("/").length > 3) err.message += `。如果 ${server} 的 GitLab 装在子路径下，面板还不支持它，请在网页上操作`;
    throw Object.assign(new Error(err.message), { kind: err.kind, code: r.code, cliMissing: Boolean(err.cliMissing) });
  }
  return r.stdout || "";
}

export async function testForgeConnection(provider, cfg, { cwd, on } = {}) {
  if (hostTrouble(cfg?.host)) return { ok: false, user: "", detail: hostTrouble(cfg.host) };
  try {
    if (cfg?.token && !cfg.proxy) {
      try {
        if (provider === "github") {
          const u = await fetchJson(`${githubApiBase(cfg.host)}/user`, githubHeaders(cfg.token));
          const login = String(u?.login || "ok");
          return { ok: true, user: login, detail: `已连接 GitHub (${cfg.host || "github.com"}) · 账号 @${login}` };
        }
        if (cfg.host) {
          const u = await fetchJson(`https://${cfg.host}/api/v4/user`, gitlabHeaders(cfg.token));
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
    return { ok: true, user, detail: `已连接 GitLab (${cfg?.host || (cfg?.token ? "gitlab.com" : "default")}) · 账号 @${user}` };
  } catch (e) {
    return { ok: false, user: "", detail: String(e?.message ?? e) };
  }
}

function parseCliJson(text, expect = "array") {
  const s = String(text ?? "").trim();
  if (!s) throw new Error("CLI 返回空响应");
  let val;
  try {
    val = JSON.parse(s);
  } catch (e) {
    throw new Error(`CLI 返回无效 JSON：${e?.message ?? e}`);
  }
  if (expect === "array") {
    if (!Array.isArray(val)) throw new Error("CLI 返回的 JSON 不是数组");
    return val;
  }
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    throw new Error("CLI 返回的 JSON 不是对象");
  }
  return val;
}

const inFlightSeq = new Map();

function cached(key, fn, force = false, ttl = TTL_MS) {
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.val);
  if (!force && inFlight.has(key)) return inFlight.get(key);
  const seq = (inFlightSeq.get(key) ?? 0) + 1;
  inFlightSeq.set(key, seq);
  const startEpoch = configEpoch;
  const p = fn().then((val) => {
    if (inFlightSeq.get(key) === seq && configEpoch === startEpoch) {
      cache.set(key, { val, at: Date.now() });
      if (cache.size > 160) cache.delete(cache.keys().next().value);
      if (isDiskCacheEligible(key)) scheduleDiskCacheSave();
    }
    return val;
  }).finally(() => {
    if (inFlight.get(key) === p) inFlight.delete(key);
  });
  inFlight.set(key, p);
  return p;
}

export function clearForgeCache(prefix = "") {
  if (!prefix) {
    configEpoch++;
    verifiedCliLogins.clear();
  }
  for (const k of [...cache.keys()]) {
    if (!prefix || k.startsWith(prefix)) cache.delete(k);
  }
  for (const k of [...inFlight.keys()]) {
    if (!prefix || k.startsWith(prefix)) {
      inFlight.delete(k);
      inFlightSeq.set(k, (inFlightSeq.get(k) ?? 0) + 1);
    }
  }
}

export async function readRemotes(cwd, on, { force = false } = {}) {
  if (!cwd) return { all: [], byName: {}, github: null, gitlab: null };
  return cached(`rem:${on ?? ""}:${cwd}`, async () => {
    const r = await exec("git", ["remote", "-v"], { cwd, on, timeout: 6000 }).catch(() => ({ code: 1, stdout: "" }));
    const rawOut = r.code === 0 ? String(r.stdout || "") : "";
    if (!rawOut.trim()) return detectRemotes("");
    let cfg = forgeCfgCache;
    if (!cfg) {
      let saved = null;
      try {
        const rawCfg = await readFile(cfgPath(), "utf8").catch(() => null);
        if (rawCfg) saved = normalizeForgeConfig(JSON.parse(rawCfg));
      } catch {}
      const hasCustomHost = rawOut.split(/\r?\n/).some((line) => {
        const m = /\t\s*(?:https?:\/\/(?:[^@/\s]+@)?|ssh:\/\/(?:[^@/\s]+@)?|[^@\s]+@)([a-z0-9.-]+)/i.exec(line);
        const h = (m?.[1] || "").toLowerCase();
        return Boolean(h && h !== "github.com" && h !== "gitlab.com");
      });
      cfg = hasCustomHost ? await loadForgeConfig(false).catch(() => saved) : saved;
    }
    return detectRemotes(rawOut, cfg ? accountHosts(cfg) : {});
  }, force);
}

const githubApiBase = (host) => (!host || host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`);
const githubHeaders = (token, accept = "application/vnd.github+json") => ({
  Authorization: `Bearer ${token}`,
  Accept: accept,
  "User-Agent": "herdr-git-panel",
});
// Not PRIVATE-TOKEN: only this header is dropped when a server sends the request on to another one.
const gitlabHeaders = (token) => ({ Authorization: `Bearer ${token}` });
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

const meSeq = new Map();

// Who the account of `repo` is, or without one the active account.
export async function readMe(provider, { cwd, on, repo = "", force = false } = {}) {
  await hydrateDiskCache();
  const startCfgEpoch = configEpoch;
  const fullCfg = accountOf((await loadForgeConfig())[provider], provider, repo);
  const host = String(fullCfg?.host || (provider === "gitlab" ? "gitlab.com" : "github.com")).trim().toLowerCase();
  const lk = `${provider}\0${on ?? ""}\0${host}`;
  const ns = accountNamespace(provider, fullCfg, on);
  const key = meCacheKey(provider, { on, ns });
  return cached(key, async () => {
    // Advance identity sequence ONLY inside the actual executing fetcher so shared in-flight waiters never invalidate it!
    const reqSeq = (meSeq.get(lk) || 0) + 1;
    meSeq.set(lk, reqSeq);
    let user = "";
    if (fullCfg?.token && !fullCfg.proxy) {
      try {
        if (provider === "github") {
          const apiHost = !fullCfg.host || fullCfg.host === "github.com" ? "https://api.github.com" : `https://${fullCfg.host}/api/v3`;
          const u = await fetchJson(`${apiHost}/user`, { Authorization: `Bearer ${fullCfg.token}`, Accept: "application/vnd.github+json", "User-Agent": "herdr-git-panel" });
          user = String(u?.login || "");
        } else if (fullCfg.host) {
          const u = await fetchJson(`https://${fullCfg.host}/api/v4/user`, gitlabHeaders(fullCfg.token));
          user = String(u?.username || u?.name || "");
        }
      } catch {}
    }
    if (!user) {
      if (provider === "github") {
        user = (await runCli("github", ["api", "user", "--jq", ".login"], { cwd, on, timeout: 8000, repo: fullCfg.boundBy ? repo : "" })).trim();
      } else {
        const u = parseCliJson(await runCli("gitlab", ["api", "user"], { cwd, on, timeout: 8000, repo: fullCfg.boundBy ? repo : "" }), "object");
        user = String(u.username || u.name || "");
      }
    }
    if (!user) throw new Error("未获取到账号身份");
    if (!fullCfg?.token && configEpoch === startCfgEpoch && meSeq.get(lk) === reqSeq) {
      verifiedCliLogins.set(lk, user);
    }
    return user;
  }, force, ME_TTL_MS).catch(() => "");
}

function restStrictError(msg) {
  const err = new Error(msg);
  err.noCliFallback = true;
  return err;
}

async function resolveBoundNamespace(provider, fullCfg, { cwd, on, repo = "", force = false } = {}) {
  const host = String(fullCfg?.host || (provider === "gitlab" ? "gitlab.com" : "github.com")).trim().toLowerCase();
  const tok = String(fullCfg?.token || "").trim();
  if (!tok) {
    const lk = `${provider}\0${on ?? ""}\0${host}`;
    if (force || !verifiedCliLogins.has(lk)) {
      if (force) verifiedCliLogins.delete(lk);
      await readMe(provider, { cwd, on, repo, force }).catch(() => "");
    }
  }
  return accountNamespace(provider, fullCfg, on);
}

export async function listItems(provider, { cwd, on, repo = "", state = "open", force = false } = {}) {
  await hydrateDiskCache();
  const fullCfg = accountOf((await loadForgeConfig())[provider], provider, repo);
  const hasBoundToken = Boolean(String(fullCfg?.token || "").trim())
    && (!repo || repoMatchesConfiguredHost(repo, fullCfg?.host, provider));
  const ns = hasBoundToken ? accountNamespace(provider, fullCfg, on) : await resolveBoundNamespace(provider, fullCfg, { cwd, on, repo, force });
  const key = listCacheKey(provider, { on, repo, state, ns });
  const runFetch = async () => {
    const restHostOk = repoMatchesConfiguredHost(repo, fullCfg?.host, provider);
    // Direct HTTPS fetch fast path (only when target repo host matches configured Forge host!)
    if (fullCfg?.token && !fullCfg.proxy && restHostOk) {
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
          const raw = await fetchJson(url, gitlabHeaders(fullCfg.token));
          if (!Array.isArray(raw)) throw restStrictError("GitLab REST returned non-array MR list");
          return raw.map(normalizeGitlabMr);
        }
        if (provider === "github") {
          const apiHost = githubApiBase(fullCfg.host);
          const hdrs = githubHeaders(fullCfg.token);
          if (repo) {
            const ghState = state === "all" ? "all" : state === "open" ? "open" : "closed";
            const raw = await fetchJson(`${apiHost}/repos/${stripHostPrefix(repo, fullCfg.host)}/pulls?state=${ghState}&per_page=30`, hdrs);
            if (!Array.isArray(raw)) throw restStrictError("GitHub REST returned non-array PR list");
            let list = raw.map(mapGithubRestPr);
            if (state === "merged") list = list.filter((x) => x.state === "merged");
            else if (state === "closed") list = list.filter((x) => x.state === "closed");
            return list;
          }
          const me = await readMe("github", { cwd, on }).catch(() => "");
          if (me) {
            const stQ = state === "merged" ? "is:merged" : state === "closed" ? "is:closed is:unmerged" : state === "all" ? "" : "is:open";
            const q = `is:pr involves:${me}${stQ ? ` ${stQ}` : ""}`;
            const res = await fetchJson(`${apiHost}/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=30`, hdrs);
            if (!Array.isArray(res?.items)) throw restStrictError("GitHub Search REST returned invalid payload");
            return res.items.map((it) => {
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
      } catch (err) {
        if (err?.noCliFallback) throw err;
      }
    }
    if (provider === "github") {
      if (repo) {
        const fields = "number,title,state,isDraft,headRefName,baseRefName,author,updatedAt,url,reviewDecision,reviewRequests,assignees,labels,comments,additions,deletions,changedFiles,mergeable,statusCheckRollup";
        const args = ["pr", "list", "--state", state, "--limit", "30", "--json", fields, "--repo", repo];
        const raw = parseCliJson(await runCli("github", args, { cwd, on, repo }));
        return raw.map(normalizeGithubPr);
      }
      const args = ["search", "prs", "--involves", "@me", "--limit", "30", "--json", "number,title,state,isDraft,author,updatedAt,url,repository,labels,commentsCount"];
      if (state === "open" || state === "closed") args.push("--state", state);
      else if (state === "merged") args.push("--merged");
      const raw = parseCliJson(await runCli("github", args, { cwd, on }));
      return raw.map(normalizeGithubPr);
    }
    if (repo) {
      const args = ["mr", "list", "-F", "json", "--per-page", "25", "-R", repo];
      if (state === "merged") args.push("--merged");
      else if (state === "closed") args.push("--closed");
      else if (state === "all") args.push("--all");
      const raw = parseCliJson(await runCli("gitlab", args, { cwd, on, repo }));
      return raw.map(normalizeGitlabMr);
    }
    const glState = state === "merged" ? "merged" : state === "closed" ? "closed" : state === "all" ? "all" : "opened";
    const raw = parseCliJson(await runCli("gitlab", ["api", `merge_requests?scope=all&state=${glState}&per_page=25`], { cwd, on }));
    return raw.map(normalizeGitlabMr);
  };
  // Ambient CLI-only mode cannot atomically bind credentials between `api user` and list commands: skip shared cache.
  return hasBoundToken ? cached(key, runFetch, force) : runFetch();
}

export async function listRepos(provider, { cwd, on, force = false } = {}) {
  await hydrateDiskCache();
  const fullCfg = (await loadForgeConfig())[provider];
  const hasBoundToken = Boolean(String(fullCfg?.token || "").trim());
  const ns = hasBoundToken ? accountNamespace(provider, fullCfg, on) : await resolveBoundNamespace(provider, fullCfg, { cwd, on, force });
  const key = reposCacheKey(provider, { on, ns });
  const runFetch = async () => {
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
          if (!Array.isArray(p1)) throw restStrictError("GitHub REST repos page 1 non-array");
          let raw = p1;
          if (raw.length === 100) {
            let p2;
            try {
              p2 = await fetchJson(`${apiHost}/user/repos?sort=pushed&direction=desc&per_page=100&affiliation=owner,collaborator,organization_member&page=2`, hdrs);
            } catch (e) {
              throw restStrictError(`GitHub REST repos page 2 failed: ${e?.message ?? e}`);
            }
            if (!Array.isArray(p2)) throw restStrictError("GitHub REST repos page 2 non-array");
            raw = raw.concat(p2);
          }
          return dedupe(raw.map(normalizeGithubRepo));
        }
        if (provider === "gitlab" && fullCfg.host) {
          const hdrs = gitlabHeaders(fullCfg.token);
          const p1 = await fetchJson(`https://${fullCfg.host}/api/v4/projects?membership=true&simple=true&order_by=last_activity_at&sort=desc&per_page=100&page=1`, hdrs);
          if (!Array.isArray(p1)) throw restStrictError("GitLab REST projects page 1 non-array");
          let raw = p1;
          if (raw.length === 100) {
            let p2;
            try {
              p2 = await fetchJson(`https://${fullCfg.host}/api/v4/projects?membership=true&simple=true&order_by=last_activity_at&sort=desc&per_page=100&page=2`, hdrs);
            } catch (e) {
              throw restStrictError(`GitLab REST projects page 2 failed: ${e?.message ?? e}`);
            }
            if (!Array.isArray(p2)) throw restStrictError("GitLab REST projects page 2 non-array");
            raw = raw.concat(p2);
          }
          return dedupe(raw.map((p) => normalizeGitlabRepo(p, fullCfg.host)));
        }
      } catch (err) {
        if (err?.noCliFallback) throw err;
      }
    }
    if (provider === "github") {
      const raw = parseCliJson(await runCli("github", ["repo", "list", "--limit", "100", "--json", "nameWithOwner,name,defaultBranchRef,isPrivate,pushedAt,url,isArchived"], { cwd, on }));
      return dedupe(raw.map(normalizeGithubRepo));
    }
    const raw = parseCliJson(await runCli("gitlab", ["api", "projects?membership=true&simple=true&order_by=last_activity_at&sort=desc&per_page=100"], { cwd, on }));
    return dedupe(raw.map((p) => normalizeGitlabRepo(p, fullCfg?.host || "")));
  };
  return hasBoundToken ? cached(key, runFetch, force, REPOS_TTL_MS) : runFetch();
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
  const fullCfg = accountOf((await loadForgeConfig())[provider], provider, repo);
  const hasBoundToken = Boolean(String(fullCfg?.token || "").trim())
    && (!repo || repoMatchesConfiguredHost(repo, fullCfg?.host, provider));
  const ns = hasBoundToken ? accountNamespace(provider, fullCfg, on) : await resolveBoundNamespace(provider, fullCfg, { cwd, on, repo, force });
  const key = viewCacheKey(provider, number, { cwd, on, repo, ns });
  const prevCached = hasBoundToken ? (cache.get(key)?.val ?? null) : null;
  const runFetch = async () => {
    const restHostOk = repoMatchesConfiguredHost(repo, fullCfg?.host, provider);
    // Direct HTTPS parallel fast path (only when target repo host matches configured Forge host!)
    if (fullCfg?.token && !fullCfg.proxy && repo && restHostOk) {
      try {
        if (provider === "github") {
          const apiHost = githubApiBase(fullCfg.host);
          const hdrs = githubHeaders(fullCfg.token);
          const rPath = stripHostPrefix(repo, fullCfg.host);
          const [pr, files, comments, reviews, commits] = await Promise.all([
            fetchJson(`${apiHost}/repos/${rPath}/pulls/${number}`, hdrs),
            fetchJson(`${apiHost}/repos/${rPath}/pulls/${number}/files?per_page=100`, hdrs).catch(() => null),
            fetchJson(`${apiHost}/repos/${rPath}/issues/${number}/comments?per_page=100`, hdrs).catch(() => null),
            fetchJson(`${apiHost}/repos/${rPath}/pulls/${number}/reviews?per_page=100`, hdrs).catch(() => null),
            fetchJson(`${apiHost}/repos/${rPath}/pulls/${number}/commits?per_page=100`, hdrs).catch(() => null),
          ]);
          if (!pr || !Number.isFinite(Number(pr.number))) throw new Error("Invalid GitHub PR payload");
          const checksRes = pr?.head?.sha
            ? await fetchJson(`${apiHost}/repos/${rPath}/commits/${pr.head.sha}/check-runs?per_page=50`, hdrs).catch(() => null)
            : null;
          const st = pr?.merged_at ? "MERGED" : String(pr?.state ?? "open").toUpperCase();
          const norm = normalizeGithubPr({
            number: pr.number,
            title: pr.title,
            body: pr.body || "",
            state: st,
            isDraft: Boolean(pr.draft),
            headRefName: pr.head?.ref || "",
            baseRefName: pr.base?.ref || "",
            headRefOid: pr.head?.sha,
            autoMergeRequest: pr.auto_merge && { enabledBy: pr.auto_merge.enabled_by },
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
          // Preserve prior valid secondary fields if an optional endpoint transiently failed
          if (prevCached) {
            if (files === null && prevCached.files?.length) norm.files = prevCached.files;
            if ((comments === null || reviews === null) && prevCached.discussions?.length) norm.discussions = prevCached.discussions;
            if (commits === null && prevCached.commits?.length) norm.commits = prevCached.commits;
            if (checksRes === null && prevCached.checks?.length) norm.checks = prevCached.checks;
          }
          return norm;
        }
        if (provider === "gitlab" && fullCfg.host) {
          const hdrs = gitlabHeaders(fullCfg.token);
          const proj = encodeURIComponent(stripHostPrefix(repo, fullCfg.host));
          const base = `https://${fullCfg.host}/api/v4/projects/${proj}/merge_requests/${number}`;
          const [mr, ch, notes, commits, pipes] = await Promise.all([
            fetchJson(base, hdrs),
            fetchJson(`${base}/changes`, hdrs).catch(() => null),
            fetchJson(`${base}/notes?per_page=100`, hdrs).catch(() => null),
            fetchJson(`${base}/commits?per_page=100`, hdrs).catch(() => null),
            fetchJson(`${base}/pipelines?per_page=10`, hdrs).catch(() => null),
          ]);
          if (!mr || !Number.isFinite(Number(mr.iid))) throw new Error("Invalid GitLab MR payload");
          const norm = normalizeGitlabMr({
            ...mr,
            changes: Array.isArray(ch?.changes) ? ch.changes : mr.changes,
            notes: Array.isArray(notes) ? notes : mr.notes,
            commits: Array.isArray(commits) ? commits : mr.commits,
            head_pipeline: mr.head_pipeline || (Array.isArray(pipes) ? pipes[0] : null),
          });
          if (prevCached) {
            if (ch === null && prevCached.files?.length) norm.files = prevCached.files;
            if (notes === null && prevCached.discussions?.length) norm.discussions = prevCached.discussions;
            if (commits === null && prevCached.commits?.length) norm.commits = prevCached.commits;
            if (pipes === null && prevCached.checks?.length) norm.checks = prevCached.checks;
          }
          return norm;
        }
      } catch {}
    }
    if (provider === "github") {
      const fields = "number,title,body,state,isDraft,headRefName,baseRefName,author,updatedAt,url,reviewDecision,reviewRequests,assignees,labels,comments,reviews,files,commits,additions,deletions,changedFiles,mergeable,statusCheckRollup,headRefOid";
      const view = (more) => runCli("github", ["pr", "view", String(number), "--json", fields + more, ...(repo ? ["--repo", repo] : [])], { cwd, on, repo });
      // An old gh does not know autoMergeRequest, and then says nothing of the rest either.
      const raw = parseCliJson(await view(",autoMergeRequest").catch((e) => { if (e.kind !== "old-cli") throw e; return view(""); }), "object");
      if (!Number.isFinite(Number(raw.number)) || Number(raw.number) <= 0) throw new Error("GitHub CLI 返回无效 PR 详情");
      return normalizeGithubPr(raw);
    }
    const args = ["mr", "view", String(number), "--comments", "-F", "json"];
    if (repo) args.push("-R", repo);
    const raw = parseCliJson(await runCli("gitlab", args, { cwd, on, repo }), "object");
    if (!Number.isFinite(Number(raw.iid ?? raw.number)) || Number(raw.iid ?? raw.number) <= 0) throw new Error("GitLab CLI 返回无效 MR 详情");
    return normalizeGitlabMr(raw);
  };
  return hasBoundToken ? cached(key, runFetch, force) : runFetch();
}

export async function readItemDiff(provider, number, { cwd, on, repo = "" } = {}) {
  const fullCfg = accountOf((await loadForgeConfig())[provider], provider, repo);
  if (fullCfg?.token && !fullCfg.proxy && repo && repoMatchesConfiguredHost(repo, fullCfg.host, provider)) {
    try {
      if (provider === "github") {
        const apiHost = githubApiBase(fullCfg.host);
        return await fetchText(`${apiHost}/repos/${stripHostPrefix(repo, fullCfg.host)}/pulls/${number}`, githubHeaders(fullCfg.token, "application/vnd.github.v3.diff"));
      }
      if (provider === "gitlab" && fullCfg.host) {
        const proj = encodeURIComponent(stripHostPrefix(repo, fullCfg.host));
        const ch = await fetchJson(`https://${fullCfg.host}/api/v4/projects/${proj}/merge_requests/${number}/changes`, gitlabHeaders(fullCfg.token));
        if (Array.isArray(ch?.changes)) {
          return ch.changes.map((c) => `--- a/${c.old_path || c.new_path}\n+++ b/${c.new_path || c.old_path}\n${c.diff || ""}`).join("\n");
        }
      }
    } catch {}
  }
  if (provider === "github") {
    const args = ["pr", "diff", String(number), "--color=never"];
    if (repo) args.push("--repo", repo);
    return runCli("github", args, { cwd, on, timeout: 30000, repo });
  }
  const args = ["mr", "diff", String(number), "--color=never"];
  if (repo) args.push("-R", repo);
  return runCli("gitlab", args, { cwd, on, timeout: 30000, repo });
}

async function verifyLocalRemoteForAction(provider, repo, { cwd, on, direction = "fetch", remotes = null, requireTarget = false } = {}) {
  // Always re-read live `git remote -v` when cwd is present so stale UI caches can NEVER bypass directional verification!
  const rem = cwd ? await readRemotes(cwd, on, { force: true }) : remotes;
  const trimmedRepo = String(repo ?? "").trim();
  if (trimmedRepo) {
    const verified = resolveVerifiedRemoteEntry(rem, provider, trimmedRepo, { direction });
    if (!verified) {
      throw new Error(`目标仓库与当前工作区 ${direction} 远端不匹配：${trimmedRepo}`);
    }
    return verified;
  }
  if (!requireTarget) return null;
  // Empty repo (e.g. "All Repos" mode): require a SINGLE unique verified remote in `direction`, never invoke CLI unverified!
  const byName = rem?.byName && typeof rem.byName === "object" ? rem.byName : {};
  const valid = [];
  const specs = new Set();
  for (const [rName, dirs] of Object.entries(byName)) {
    const allDir = Array.isArray(dirs?.[direction]) ? dirs[direction] : [];
    const provDir = allDir.filter((e) => e?.provider === provider);
    if (!provDir.length) continue;
    if (direction === "push" && allDir.length !== provDir.length) continue;
    const firstSpec = String(provDir[0]?.spec || "").trim();
    if (!firstSpec) continue;
    if (direction === "push" && !provDir.every((e) => e.spec === firstSpec)) continue;
    specs.add(firstSpec.toLowerCase());
    valid.push({ remote: rName, entry: provDir[0], url: provDir[0].rawUrl || "" });
  }
  if (specs.size !== 1 || valid.length === 0) {
    throw new Error("请先选择或配置唯一已验证的目标仓库，再执行创建操作");
  }
  return valid.find((v) => v.remote === "origin") ?? valid[0];
}

export async function checkoutItem(provider, number, { cwd, on, repo = "", remotes = null } = {}) {
  const verified = await verifyLocalRemoteForAction(provider, repo, { cwd, on, direction: "fetch", remotes });
  const args = provider === "github"
    ? ["pr", "checkout", String(number), ...(repo ? ["--repo", repo] : [])]
    : ["mr", "checkout", String(number), ...(repo ? ["-R", repo] : [])];
  try {
    return await runCli(provider, args, { cwd, on, timeout: 45000, localOnly: false, repo });
  } catch (err) {
    // Only on SSH when CLI is explicitly confirmed missing on target host (`command -v` exit != 0),
    // fetch into an exclusive temporary ref (never shared FETCH_HEAD) and protect existing local branches.
    if (!on || !isCliMissingError(err) || !verified?.url) throw err;
    const binName = provider === "gitlab" ? "glab" : "gh";
    const probe = await exec("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "forge-cli-check", binName], { cwd, on, timeout: 5000 }).catch(() => null);
    if (!probe || probe.code === 0) throw err;
    const spec = buildPureGitCheckoutSpec(provider, number, verified.remote);
    if (!spec) throw err;
    const tmpRef = `refs/herdr-tmp/co-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const srcRef = spec.refspec.split(":")[0];
    const fetchRes = await exec("git", ["fetch", "--no-tags", "--", verified.url, `+${srcRef}:${tmpRef}`], { cwd, on, timeout: 45000 });
    if (fetchRes.code !== 0) throw new Error((fetchRes.stderr || fetchRes.stdout || "git fetch checkout failed").trim());
    try {
      const existsRes = await exec("git", ["show-ref", "--verify", "--quiet", `refs/heads/${spec.branch}`], { cwd, on, timeout: 5000 }).catch(() => ({ code: 1 }));
      let coRes;
      if (existsRes.code === 0) {
        const oldRefRes = await exec("git", ["rev-parse", "--verify", `refs/heads/${spec.branch}`], { cwd, on, timeout: 5000 }).catch(() => ({ code: 1, stdout: "" }));
        const newRefRes = await exec("git", ["rev-parse", "--verify", tmpRef], { cwd, on, timeout: 5000 }).catch(() => ({ code: 1, stdout: "" }));
        const oldOid = String(oldRefRes.stdout || "").trim();
        const newOid = String(newRefRes.stdout || "").trim();
        if (oldRefRes.code !== 0 || !oldOid || newRefRes.code !== 0 || !newOid) {
          throw new Error(`无法解析分支 ${spec.branch} 或目标提交 OID`);
        }
        const ffCheck = await exec("git", ["merge-base", "--is-ancestor", oldOid, newOid], { cwd, on, timeout: 5000 }).catch(() => ({ code: 1 }));
        if (ffCheck.code !== 0) {
          throw new Error(`本地分支 ${spec.branch} 已存在且包含未合并提交，请先处理后再检出`);
        }
        if (oldOid !== newOid) {
          // Bind fast-forward strictly to refs/heads/<branch> (NEVER ambient HEAD!) via local non-force fetch:
          // atomically enforces fast-forward-only AND refuses updating any currently checked-out branch/worktree.
          const ffRefRes = await exec("git", ["fetch", "--no-tags", "--", ".", `${tmpRef}:refs/heads/${spec.branch}`], { cwd, on, timeout: 15000 });
          if (ffRefRes.code !== 0) {
            throw new Error((ffRefRes.stderr || ffRefRes.stdout || `无法安全快进本地分支 ${spec.branch}（可能已检出或并发变更）`).trim());
          }
        }
        coRes = await exec("git", ["checkout", spec.branch], { cwd, on, timeout: 15000 });
      } else {
        coRes = await exec("git", ["checkout", "-b", spec.branch, tmpRef], { cwd, on, timeout: 15000 });
      }
      if (coRes.code !== 0) throw new Error((coRes.stderr || coRes.stdout || "git checkout failed").trim());
      return coRes.stdout || `Checked out ${spec.branch}`;
    } finally {
      await exec("git", ["update-ref", "-d", tmpRef], { cwd, on, timeout: 5000 }).catch(() => {});
    }
  }
}

export async function commentItem(provider, number, body, { cwd, on, repo = "" } = {}) {
  const text = String(body ?? "").trim();
  if (!text) throw new Error("评论内容不能为空");
  if (provider === "github") {
    const args = ["pr", "comment", String(number), "--body", text];
    if (repo) args.push("--repo", repo);
    const out = await runCli("github", args, { cwd, on, repo });
    clearForgeCache(`view:github:`);
    return out;
  }
  const args = ["mr", "note", String(number), "-m", text];
  if (repo) args.push("-R", repo);
  const out = await runCli("gitlab", args, { cwd, on, repo });
  clearForgeCache(`view:gitlab:`);
  return out;
}

// `sha`: the commit the person saw, which is what gets the verdict. { noteError } when the review is in and its text is not.
export async function reviewItem(provider, number, { action = "approve", body = "", sha } = {}, { cwd, on, repo }) {
  if (!sha) throw new Error("还没有读到它的提交。先刷新，看过再评审");
  const moved = (now) => new Error(`没有提交：你看过的是 ${sha.slice(0, 7)}${now ? `，现在是 ${now.slice(0, 7)}` : ""}，有新的提交。刷新看过再评审`);
  try {
    if (provider === "github") {
      // `gh pr review` takes whatever commit is the newest and has no way to name one.
      const at = splitRepo(provider, repo), api = (...args) => runCli("github", ["api", "--hostname", at.host, ...args], { cwd, on, repo }), item = `repos/${at.path}/pulls/${number}`;
      const now = (await api(item, "--jq", ".head.sha")).trim();
      if (now !== sha) throw moved(now);
      await api("--method", "POST", `${item}/reviews`, "-f", `event=${action === "approve" ? "APPROVE" : "REQUEST_CHANGES"}`, "-f", `commit_id=${sha}`, "-f", `body=${body.trim()}`);
      return null;
    }
    await runCli("gitlab", ["mr", "approve", String(number), "--sha", sha, "-R", repo], { cwd, on, repo }).catch((e) => { throw /\b409\b|does not match/i.test(e.message) ? moved() : e; });
  } finally { clearForgeCache(`list:${provider}:`); clearForgeCache(`view:${provider}:`); }
  if (!body.trim()) return null;
  // glab approves without a text, so the text goes as a comment. By now the approval is through, whatever happens to it.
  return commentItem("gitlab", number, body, { cwd, on, repo }).then(() => null, (e) => ({ noteError: String(e?.message ?? e) }));
}

export async function updateBranch(provider, number, { cwd, on, repo = "" } = {}) {
  if (provider === "github") {
    const args = ["pr", "update-branch", String(number)];
    if (repo) args.push("--repo", repo);
    return runCli("github", args, { cwd, on, timeout: 45000, repo });
  }
  const args = ["mr", "rebase", String(number)];
  if (repo) args.push("-R", repo);
  return runCli("gitlab", args, { cwd, on, timeout: 45000, repo });
}

export async function setDraftState(provider, number, makeDraft, { cwd, on, repo = "" } = {}) {
  if (provider === "github") {
    const args = ["pr", "ready", String(number)];
    if (makeDraft) args.push("--undo");
    if (repo) args.push("--repo", repo);
    const out = await runCli("github", args, { cwd, on, repo });
    clearForgeCache("list:github:"); clearForgeCache("view:github:");
    return out;
  }
  const args = ["mr", "update", String(number), makeDraft ? "--draft" : "--ready"];
  if (repo) args.push("-R", repo);
  const out = await runCli("gitlab", args, { cwd, on, repo });
  clearForgeCache("list:gitlab:"); clearForgeCache("view:gitlab:");
  return out;
}

export async function setCloseState(provider, number, close, { cwd, on, repo = "" } = {}) {
  const args = [provider === "gitlab" ? "mr" : "pr", close ? "close" : "reopen", String(number)];
  if (repo) args.push(provider === "gitlab" ? "-R" : "--repo", repo);
  const out = await runCli(provider, args, { cwd, on, repo });
  clearForgeCache(`list:${provider}:`); clearForgeCache(`view:${provider}:`);
  return out;
}

// What pr-cli.mjs does: with the account here, wherever the repository is.
const askForge = (op, provider, repo, more, number = 0) => askHelper("pr-cli.mjs", op, { provider, repo, number }, more, { exec, home: home(), appHome: appHome(), platform: app()?.platform });

export const lookForCreate = (provider, repo, more) => askForge("look", provider, repo, more);

// `repo`: where `branch` is. This checkout must push there, and to nothing else. `to`: where the pull request goes.
export async function createItem(provider, { title, body = "", base = "", draft = false, reviewers = [], branch = "", to = "" } = {}, { cwd, on, repo = "", remotes = null } = {}) {
  if (!String(title ?? "").trim()) throw new Error("标题不能为空");
  const verified = await verifyLocalRemoteForAction(provider, repo, { cwd, on, direction: "push", remotes, requireTarget: true });
  const from = repo || verified.entry.spec;
  try { return await askForge("create", provider, to || from, { head: { repo: from, branch }, base, title: title.trim(), body: body.trim(), draft, reviewers }); }
  finally { clearForgeCache(`list:${provider}:`); }
}

// Each is about one pull request, and answers what the server says became of it: see pr-cli.mjs.
export const landing = (provider, number, { repo }) => askForge("state", provider, repo, {}, number);
const act = (op) => async (provider, number, { repo, ...more }) => {
  try { return await askForge(op, provider, repo, more, number); } finally { clearForgeCache(`list:${provider}:`); clearForgeCache(`view:${provider}:`); }
};
/** `sha`: the commit the person saw. `later`: the server merges it when it may. */
export const mergeItem = act("merge");
export const stopAutoMerge = act("stop");
export const revertItem = act("revert");
export const rerunChecks = act("rerun");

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

export async function downloadForgeAttachment(provider, attachment, { repo = "" } = {}) {
  let url;
  // curl gets the address as it was read here: the two may not agree on whose it is.
  try { url = new URL(String(attachment?.url ?? "").trim()).href; } catch { url = ""; }
  if (!/^https?:\/\//i.test(url)) throw new Error("无效的附件地址");
  const fullCfg = accountOf((await loadForgeConfig())[provider], provider, repo);
  const dir = `${appHome()}/data/git-panel/attachments`;
  const fileName = `${hashShort(url)}-${safeAttachName(attachment.name, attachment.ext)}`;
  const localPath = `${dir}/${fileName}`;
  const relPath = `data/git-panel/attachments/${fileName}`;
  const exists = isWinPlatform(app()?.platform)
    ? await fileExists(localPath)
    : await exec("test", ["-s", localPath], { timeout: 1500 }).then((x) => x?.code === 0, () => false);
  if (exists) return { localPath, relPath };

  await mkdir(dir, { recursive: true }).catch(() => {});
  const args = ["-fsSL", "--globoff", "--max-time", "30", "-o", `${localPath}.tmp`];
  // Both servers take this header, and it is the one that curl drops when it is sent on to another server.
  const secrets = [fullCfg.token && tokenGoesTo(url, provider, fullCfg.host) && `header = ${JSON.stringify(`Authorization: Bearer ${fullCfg.token}`)}`, fullCfg.proxy && `proxy = ${JSON.stringify(fullCfg.proxy)}`].filter(Boolean);
  const secretFile = secrets.length ? privateFile("curl") : "";
  if (secretFile) {
    await writePrivate(secretFile, secrets.join("\n"));
    args.push("-K", secretFile);
  }
  args.push(url);
  const curlBin = isWinPlatform(app()?.platform) ? "curl.exe" : "curl";
  const r = await exec(curlBin, args, { cwd: home(), timeout: 35000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
  if (secretFile) await unlink(secretFile).catch(() => {});
  if (r.code !== 0) {
    await unlink(`${localPath}.tmp`).catch(() => {});
    throw new Error((r.stderr || `下载附件失败 (exit ${r.code})`).trim().slice(0, 180));
  }
  if (isWinPlatform(app()?.platform)) {
    const buf = await readFile(`${localPath}.tmp`);
    await writeFile(localPath, buf);
    await unlink(`${localPath}.tmp`).catch(() => {});
  } else {
    await exec("mv", ["-f", `${localPath}.tmp`, localPath], { timeout: 2000 });
  }
  return { localPath, relPath };
}

function repoSyncScriptPath() {
  return `${appHome()}/mods/git-panel/repo-sync.mjs`;
}

export async function pickLocalDirectory({ title = "选择本地同步目录", initialDir = "" } = {}) {
  const plat = app()?.platform;
  const cleanTitle = String(title || "选择本地同步目录").replace(/["`\r\n]/g, " ");
  const cleanInit = String(initialDir || "").replace(/^~(?=$|[\\/])/, home()).trim();
  if (isWinPlatform(plat)) {
    const ps = [
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
      "Add-Type -AssemblyName System.Windows.Forms",
      "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
      `$d.Description = ${psQuote(cleanTitle)}`,
      "$d.UseDescriptionForTitle = $true",
      "$d.ShowNewFolderButton = $true",
      cleanInit ? `if (Test-Path -LiteralPath ${psQuote(cleanInit)}) { $d.SelectedPath = ${psQuote(cleanInit)} }` : "",
      "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }",
    ].filter(Boolean).join("; ");
    const r = await exec("powershell.exe", ["-NoProfile", "-STA", "-Command", ps], { cwd: home(), timeout: 120000 }).catch(() => null);
    const picked = String(r?.stdout ?? "").trim().split(/\r?\n/).pop()?.trim() || "";
    return picked || null;
  }
  if (plat === "linux") {
    const z = await exec("zenity", ["--file-selection", "--directory", `--title=${cleanTitle}`, ...(cleanInit ? [`--filename=${cleanInit}/`] : [])], { cwd: home(), timeout: 120000 }).catch(() => null);
    if (z?.code === 0 && z.stdout?.trim()) return z.stdout.trim();
    const k = await exec("kdialog", ["--getexistingdirectory", cleanInit || home(), "--title", cleanTitle], { cwd: home(), timeout: 120000 }).catch(() => null);
    if (k?.code === 0 && k.stdout?.trim()) return k.stdout.trim();
    return null;
  }
  // macOS native Finder folder chooser
  const safeInit = cleanInit.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const script = cleanInit
    ? `try\nset defLoc to POSIX file "${safeInit}"\nPOSIX path of (choose folder with prompt "${cleanTitle}" default location defLoc)\non error\nPOSIX path of (choose folder with prompt "${cleanTitle}")\nend try`
    : `POSIX path of (choose folder with prompt "${cleanTitle}")`;
  const r = await exec("osascript", ["-e", script], { cwd: home(), timeout: 120000 }).catch(() => null);
  if (r?.code !== 0) return null;
  const picked = String(r?.stdout ?? "").trim().replace(/\/+$/, "");
  return picked || null;
}

export async function inspectSyncTarget(parentDir, folderName) {
  const nodeBin = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });
  if (!nodeBin) return { status: "invalid", targetDir: "", message: "未找到 Node.js 运行时" };
  const r = await exec(nodeBin, [repoSyncScriptPath(), "--inspect", String(parentDir || ""), String(folderName || "")], { cwd: home(), timeout: 15000 }).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
  try {
    return JSON.parse(String(r?.stdout ?? "").trim() || "{}");
  } catch {
    return { status: "invalid", targetDir: "", message: (r?.stderr || "无法检测目标目录").trim().slice(0, 160) };
  }
}

export async function syncRepoToLocal({ provider = "gitlab", repo, parentDir, folderName, mode = "default", branch = "", protocol = "", profile = null } = {}) {
  const full = await loadForgeConfig(false);
  const own = accountOf(full[provider], provider, repo?.spec), chosen = own.boundBy ? own : profile || full[provider];
  // The clone goes to the server of the repository, so the token of another one stays here.
  const prof = repoMatchesConfiguredHost(repo?.spec, chosen.host, provider) ? chosen : { ...chosen, host: "", token: "" };
  const cloneUrl = resolveRepoCloneUrl(repo, prof, protocol);
  if (!cloneUrl) return { ok: false, error: "无法解析该仓库的克隆地址" };
  const nodeBin = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });
  if (!nodeBin) return { ok: false, error: "未找到 Node.js 运行时，无法执行同步" };

  const jobFile = privateFile("sync-job");
  const payload = {
    provider,
    cloneUrl,
    host: prof.host || "",
    token: prof.token || "",
    proxy: prof.proxy || "",
    parentDir: String(parentDir || "").trim(),
    folderName: String(folderName || repo?.name || "").trim(),
    mode: mode === "full" ? "full" : "default",
    branch: String(branch || "").trim(),
  };
  await writePrivate(jobFile, JSON.stringify(payload));

  let result = null;
  try {
    const r = await exec(nodeBin, [repoSyncScriptPath(), "--job", jobFile], { cwd: home(), timeout: 200000 });
    try {
      result = JSON.parse(String(r?.stdout ?? "").trim() || "{}");
    } catch {
      result = { ok: false, error: (r?.stderr || r?.stdout || `同步失败 (exit ${r?.code ?? 1})`).trim().slice(0, 260) };
    }
  } catch (e) {
    result = { ok: false, error: String(e?.message ?? e) };
  } finally {
    await unlink(jobFile).catch(() => {});
  }

  if (result?.ok && payload.parentDir) {
    try {
      const latest = await loadForgeConfig(false);
      const defHost = provider === "github" ? "github.com" : "";
      const nextProv = recordSyncDirectory(latest[provider], payload.parentDir, { defHost });
      await saveForgeConfig({ ...latest, [provider]: nextProv }, { preserveCache: true });
    } catch {}
  }
  return result;
}
