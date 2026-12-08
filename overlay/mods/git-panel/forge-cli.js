// Unified GitHub (gh) & GitLab (glab) CLI bridge with 30s SWR cache, dedupe, and hc agent dispatch.
import { appHome, exec, hc, home, spaces, panes, readTextFile, writeTextFile } from "herdr";
import { mkdir } from "fs/promises";
import {
  buildForgeAgentPrompt, buildForgeEnvPairs, classifyForgeError, detectRemotes,
  extractLocalForgeDefaults, normalizeForgeConfig, normalizeGithubPr, normalizeGitlabMr,
} from "./forge-core.js";

const TTL_MS = 180000;        // 3 min fresh SWR cache
const ME_TTL_MS = 600000;     // 10 min cached username
const STALE_MAX_MS = 1800000; // 30 min stale-usable for <1ms instant paint
const TIMEOUT = 25000;

const cache = globalThis[Symbol.for("git-panel.forgeCache.v1")] ??= new Map();
const inFlight = globalThis[Symbol.for("git-panel.forgeInFlight.v1")] ??= new Map();
const binCache = globalThis[Symbol.for("git-panel.forgeBins.v1")] ??= { gh: null, glab: null };
let forgeCfgCache = null;
let diskHydrated = Boolean(globalThis[Symbol.for("git-panel.forgeDiskLoaded.v1")]);
let diskSaveTimer = null;

const cfgPath = () => `${appHome()}/data/git-panel/forge-config.json`;
const cachePath = () => `${appHome()}/data/git-panel/forge-cache.json`;

async function hydrateDiskCache() {
  if (diskHydrated) return;
  diskHydrated = true;
  globalThis[Symbol.for("git-panel.forgeDiskLoaded.v1")] = true;
  try {
    const raw = await readTextFile(cachePath());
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
  if (diskSaveTimer) return;
  diskSaveTimer = setTimeout(async () => {
    diskSaveTimer = null;
    try {
      const out = {};
      const now = Date.now();
      let count = 0;
      for (const [k, entry] of cache.entries()) {
        if (count >= 40) break;
        if (!entry || now - entry.at > STALE_MAX_MS) continue;
        if (k.startsWith("list:") || k.startsWith("me:")) { out[k] = entry; count++; }
      }
      await mkdir(`${appHome()}/data/git-panel`, { recursive: true }).catch(() => {});
      await writeTextFile(cachePath(), JSON.stringify(out), null);
    } catch {}
  }, 500);
}

export function listCacheKey(provider, { on, repo = "", state = "open" } = {}) {
  return `list:${provider}:${on ?? ""}:${repo || "__GLOBAL__"}:${state}`;
}

export function viewCacheKey(provider, number, { cwd, on, repo = "" } = {}) {
  return `view:${provider}:${on ?? ""}:${repo || cwd}:${number}`;
}

export function peekCached(key) {
  const hit = cache.get(key);
  if (!hit || Date.now() - hit.at > STALE_MAX_MS) return null;
  return hit.val;
}

export async function detectLocalForgeDefaults() {
  const h = home();
  const [magRaw, glabMac, glabXdg, ghRaw] = await Promise.all([
    readTextFile(`${h}/.config/magpie/library.json`).catch(() => null),
    readTextFile(`${h}/Library/Application Support/glab-cli/config.yml`).catch(() => null),
    readTextFile(`${h}/.config/glab-cli/config.yml`).catch(() => null),
    readTextFile(`${h}/.config/gh/hosts.yml`).catch(() => null),
  ]);
  let magpieLibrary = null;
  if (magRaw) { try { magpieLibrary = JSON.parse(magRaw); } catch {} }
  return extractLocalForgeDefaults({
    magpieLibrary,
    glabConfigYml: glabMac || glabXdg || "",
    ghHostsYml: ghRaw || "",
  });
}

export async function loadForgeConfig(force = false) {
  if (!force && forgeCfgCache) return forgeCfgCache;
  let parsed = {};
  try {
    const raw = await readTextFile(cfgPath());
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
  await writeTextFile(cfgPath(), JSON.stringify(norm, null, 2) + "\n", null);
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

async function runCli(provider, args, { cwd, on, timeout = TIMEOUT, cfg = null } = {}) {
  const bin = await findBin(provider === "gitlab" ? "glab" : "gh", on);
  const fullCfg = cfg ?? (await loadForgeConfig())[provider];
  const envPairs = buildForgeEnvPairs(provider, fullCfg);
  const r = (envPairs.length
    ? await exec("/usr/bin/env", [...envPairs, bin, ...args], { cwd, on, timeout })
    : await exec(bin, args, { cwd, on, timeout })
  ).catch((e) => ({ code: 127, stdout: "", stderr: String(e?.message ?? e) }));
  if (r.code !== 0) {
    const err = classifyForgeError(r.stderr || r.stdout, r.code, provider);
    throw Object.assign(new Error(err.message), { kind: err.kind, code: r.code });
  }
  return r.stdout || "";
}

export async function testForgeConnection(provider, cfg, { cwd, on } = {}) {
  try {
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
    if (cache.size > 120) cache.delete(cache.keys().next().value);
    if (key.startsWith("list:") || key.startsWith("me:")) scheduleDiskCacheSave();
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
    const r = await exec("git", ["remote", "-v"], { cwd, on, timeout: 6000 }).catch(() => ({ code: 1, stdout: "" }));
    return detectRemotes(r.code === 0 ? r.stdout : "");
  });
}

export async function readMe(provider, { cwd, on } = {}) {
  await hydrateDiskCache();
  return cached(`me:${provider}:${on ?? ""}`, async () => {
    try {
      if (provider === "github") {
        const out = await runCli("github", ["api", "user", "--jq", ".login"], { cwd, on, timeout: 8000 });
        return out.trim();
      }
      const out = await runCli("gitlab", ["api", "user"], { cwd, on, timeout: 8000 });
      const u = JSON.parse(out || "{}");
      return String(u.username || u.name || "");
    } catch { return ""; }
  }, false, ME_TTL_MS);
}

export async function listItems(provider, { cwd, on, repo = "", state = "open", force = false } = {}) {
  await hydrateDiskCache();
  const key = listCacheKey(provider, { on, repo, state });
  return cached(key, async () => {
    if (provider === "github") {
      if (repo) {
        const fields = "number,title,state,isDraft,headRefName,baseRefName,author,updatedAt,url,reviewDecision,reviewRequests,assignees,labels,comments,additions,deletions,changedFiles,mergeable,statusCheckRollup";
        const args = ["pr", "list", "--state", state, "--limit", "30", "--json", fields, "--repo", repo];
        const raw = JSON.parse((await runCli("github", args, { cwd, on })) || "[]");
        return (Array.isArray(raw) ? raw : []).map(normalizeGithubPr);
      }
      const args = ["search", "prs", "--involves", "@me", "--limit", "30", "--json", "number,title,state,isDraft,author,updatedAt,url,repository,labels,commentsCount"];
      if (state === "open" || state === "closed") args.push("--state", state);
      else if (state === "merged") args.push("--merged");
      const raw = JSON.parse((await runCli("github", args, { cwd, on })) || "[]");
      return (Array.isArray(raw) ? raw : []).map(normalizeGithubPr);
    }
    if (repo) {
      const args = ["mr", "list", "-F", "json", "--per-page", "25", "-R", repo];
      if (state === "merged") args.push("--merged");
      else if (state === "closed") args.push("--closed");
      else if (state === "all") args.push("--all");
      const raw = JSON.parse((await runCli("gitlab", args, { cwd, on })) || "[]");
      return (Array.isArray(raw) ? raw : []).map(normalizeGitlabMr);
    }
    const glState = state === "merged" ? "merged" : state === "closed" ? "closed" : state === "all" ? "all" : "opened";
    const raw = JSON.parse((await runCli("gitlab", ["api", `merge_requests?scope=all&state=${glState}&per_page=25`], { cwd, on })) || "[]");
    return (Array.isArray(raw) ? raw : []).map(normalizeGitlabMr);
  }, force);
}

export function prewarmForge(cwd, on, remotes) {
  if (!cwd) return;
  hydrateDiskCache().then(() => {
    const ghRepo = remotes?.github?.spec || "";
    const glRepo = remotes?.gitlab?.spec || "";
    listItems("github", { cwd, on, repo: ghRepo, state: "open" }).catch(() => {});
    listItems("gitlab", { cwd, on, repo: glRepo, state: "open" }).catch(() => {});
  }).catch(() => {});
}

export async function viewItem(provider, number, { cwd, on, repo = "", force = false } = {}) {
  const key = viewCacheKey(provider, number, { cwd, on, repo });
  return cached(key, async () => {
    if (provider === "github") {
      const fields = "number,title,body,state,isDraft,headRefName,baseRefName,author,updatedAt,url,reviewDecision,reviewRequests,assignees,labels,comments,reviews,files,commits,additions,deletions,changedFiles,mergeable,statusCheckRollup";
      const args = ["pr", "view", String(number), "--json", fields];
      if (repo) args.push("--repo", repo);
      const raw = JSON.parse((await runCli("github", args, { cwd, on })) || "{}");
      return normalizeGithubPr(raw);
    }
    const args = ["mr", "view", String(number), "--comments", "-F", "json"];
    if (repo) args.push("-R", repo);
    const raw = JSON.parse((await runCli("gitlab", args, { cwd, on })) || "{}");
    return normalizeGitlabMr(raw);
  }, force);
}

export async function readItemDiff(provider, number, { cwd, on, repo = "" } = {}) {
  if (provider === "github") {
    const args = ["pr", "diff", String(number), "--color=never"];
    if (repo) args.push("--repo", repo);
    return runCli("github", args, { cwd, on, timeout: 30000 });
  }
  const args = ["mr", "diff", String(number), "--color=never"];
  if (repo) args.push("-R", repo);
  return runCli("gitlab", args, { cwd, on, timeout: 30000 });
}

export async function checkoutItem(provider, number, { cwd, on, repo = "" } = {}) {
  if (provider === "github") {
    const args = ["pr", "checkout", String(number)];
    if (repo) args.push("--repo", repo);
    return runCli("github", args, { cwd, on, timeout: 45000 });
  }
  const args = ["mr", "checkout", String(number)];
  if (repo) args.push("-R", repo);
  return runCli("gitlab", args, { cwd, on, timeout: 45000 });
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
  if (provider === "github") {
    const args = ["pr", "create", "--title", title.trim(), "--body", body.trim()];
    if (base.trim()) args.push("--base", base.trim());
    if (draft) args.push("--draft");
    if (repo) args.push("--repo", repo);
    const out = await runCli("github", args, { cwd, on, timeout: 45000 });
    clearForgeCache("list:github:");
    return out.trim();
  }
  const args = ["mr", "create", "--title", title.trim(), "--description", body.trim(), "--yes"];
  if (base.trim()) args.push("--target-branch", base.trim());
  if (draft) args.push("--draft");
  if (repo) args.push("-R", repo);
  const out = await runCli("gitlab", args, { cwd, on, timeout: 45000 });
  clearForgeCache("list:gitlab:");
  return out.trim();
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
  const r = await hc(["send", String(target.terminal), prompt]);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || "hc send 失败").trim());
  return target;
}
