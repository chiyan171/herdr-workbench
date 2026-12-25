#!/usr/bin/env node
// Cross-platform GitLab / GitHub repository sync worker for git-panel.
// Supports "default" (current/default branch) and "full" (all remote branches as local tracking branches).
// Security: credentials are injected only via ephemeral GIT_CONFIG_COUNT env vars, never in URLs, .git/config, or argv.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tokenGoesTo } from "./forge-core.js";

const DEFAULT_GIT_TIMEOUT_MS = 180000;
const SHORT_GIT_TIMEOUT_MS = 20000;

export function expandHomePath(rawPath) {
  const s = String(rawPath ?? "").trim();
  if (!s) return "";
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

export function sanitizeSecret(text, secret) {
  let s = String(text ?? "");
  const tok = String(secret ?? "").trim();
  if (tok && tok.length >= 4) {
    s = s.split(tok).join("••••••");
    try {
      const b64 = Buffer.from(`oauth2:${tok}`, "utf8").toString("base64");
      if (b64) s = s.split(b64).join("••••••");
    } catch {}
    try {
      const b64Gh = Buffer.from(`x-access-token:${tok}`, "utf8").toString("base64");
      if (b64Gh) s = s.split(b64Gh).join("••••••");
    } catch {}
  }
  return s;
}

export function buildGitAuthEnv({ provider = "gitlab", host = "", token = "", proxy = "", cloneUrl = "" } = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  const cleanTok = String(token ?? "").replace(/[\0\r\n]+/g, "").trim();
  const cleanProxy = String(proxy ?? "").replace(/[\0\r\n]+/g, "").trim();
  // The account's server is asked over https, also when that server calls itself http.
  const address = String(cloneUrl ?? "").trim().replace(/^http:/i, "https:");
  if (cleanTok && tokenGoesTo(address, provider, host)) {
    const { origin } = new URL(address);
    // Not a header: git sends that on to a server it is redirected to. Nobody else's helper is asked, nor keeps the token.
    const config = [
      [`credential.${origin}.helper`, ""],
      [`credential.${origin}.helper`, `!printf 'username=${provider === "github" ? "x-access-token" : "oauth2"}\\npassword=%s\\n' "$HERDR_FORGE_TOKEN"; :`],
      [`url.${origin}/.insteadOf`, `${origin.replace("https:", "http:")}/`],
    ];
    env.HERDR_FORGE_TOKEN = cleanTok;
    env.GIT_CONFIG_COUNT = String(config.length);
    config.forEach(([key, value], i) => { env[`GIT_CONFIG_KEY_${i}`] = key; env[`GIT_CONFIG_VALUE_${i}`] = value; });
  }
  if (cleanProxy) {
    env.HTTPS_PROXY = cleanProxy;
    env.HTTP_PROXY = cleanProxy;
    env.ALL_PROXY = cleanProxy;
  }
  return env;
}

function runGit(args, { cwd, env, timeout = DEFAULT_GIT_TIMEOUT_MS, secret = "" } = {}) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      const out = sanitizeSecret(stdout, secret);
      const errOut = sanitizeSecret(stderr || (err && !stderr ? err.message : ""), secret);
      resolve({ code, stdout: out, stderr: errOut });
    });
  });
}

export async function inspectSyncTarget(parentDir, folderName) {
  const parent = path.resolve(expandHomePath(parentDir || ""));
  const safeName = String(folderName ?? "").trim().replace(/[\\/]+/g, "-").replace(/^\.+$/, "");
  if (!parent || !safeName) {
    return { status: "invalid", targetDir: "", message: "请先指定有效的本地目录和文件夹名称" };
  }
  const targetDir = path.join(parent, safeName);
  if (!fs.existsSync(targetDir)) {
    return { status: "new", targetDir, parentDir: parent, exists: false, isGit: false, message: "将新建目录并克隆仓库" };
  }
  let stat;
  try { stat = fs.statSync(targetDir); } catch {
    return { status: "invalid", targetDir, message: "无法读取目标路径状态" };
  }
  if (!stat.isDirectory()) {
    return { status: "conflict", targetDir, exists: true, isGit: false, message: "目标路径已存在同名文件" };
  }
  let entries = [];
  try { entries = fs.readdirSync(targetDir); } catch {}
  if (entries.length === 0) {
    return { status: "new", targetDir, parentDir: parent, exists: true, isGit: false, message: "目标为空目录，将直接克隆仓库" };
  }
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const probe = await runGit(["rev-parse", "--is-inside-work-tree"], { cwd: targetDir, env, timeout: SHORT_GIT_TIMEOUT_MS });
  if (probe.code !== 0 || probe.stdout.trim() !== "true") {
    return { status: "conflict", targetDir, exists: true, isGit: false, message: "目标目录非空且不是 Git 仓库，请更换名称或目录" };
  }
  const [brRes, stRes, remRes] = await Promise.all([
    runGit(["symbolic-ref", "--short", "HEAD"], { cwd: targetDir, env, timeout: SHORT_GIT_TIMEOUT_MS }),
    runGit(["status", "--porcelain"], { cwd: targetDir, env, timeout: SHORT_GIT_TIMEOUT_MS }),
    runGit(["remote", "get-url", "origin"], { cwd: targetDir, env, timeout: SHORT_GIT_TIMEOUT_MS }),
  ]);
  const currentBranch = brRes.code === 0 ? brRes.stdout.trim() : "";
  const dirtyCount = stRes.code === 0 ? stRes.stdout.split(/\r?\n/).filter(Boolean).length : 0;
  const originUrl = remRes.code === 0 ? remRes.stdout.trim() : "";
  return {
    status: "existing-git",
    targetDir,
    parentDir: parent,
    exists: true,
    isGit: true,
    currentBranch,
    dirtyCount,
    originUrl,
    message: dirtyCount > 0
      ? `已存在 Git 仓 (${currentBranch || "detached"} · ${dirtyCount} 项未提交改动)，将安全增量拉取`
      : `已存在 Git 仓 (${currentBranch || "detached"})，将增量同步`,
  };
}

async function listLocalBranches(cwd, env) {
  const r = await runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads"], { cwd, env, timeout: SHORT_GIT_TIMEOUT_MS });
  if (r.code !== 0) return new Set();
  return new Set(r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
}

async function listRemoteOriginBranches(cwd, env) {
  const r = await runGit(["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"], { cwd, env, timeout: SHORT_GIT_TIMEOUT_MS });
  if (r.code !== 0) return [];
  const out = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s === "origin" || s === "origin/HEAD") continue;
    if (s.startsWith("origin/")) out.push(s.slice("origin/".length));
  }
  return out;
}

async function syncSingleLocalBranch(cwd, env, branch, { currentBranch, dirty, localBranches, secret = "" }) {
  const remoteRef = `refs/remotes/origin/${branch}`;
  const localRef = `refs/heads/${branch}`;
  const remCheck = await runGit(["rev-parse", "--verify", "--quiet", remoteRef], { cwd, env, timeout: SHORT_GIT_TIMEOUT_MS, secret });
  if (remCheck.code !== 0) return { branch, state: "missing-remote" };
  const remOid = remCheck.stdout.trim();

  if (!localBranches.has(branch)) {
    const mk = await runGit(["branch", "--track", branch, `origin/${branch}`], { cwd, env, timeout: SHORT_GIT_TIMEOUT_MS, secret });
    if (mk.code === 0) {
      localBranches.add(branch);
      return { branch, state: "created" };
    }
    return { branch, state: "skipped", reason: mk.stderr.trim() || "branch-create-failed" };
  }

  const locCheck = await runGit(["rev-parse", "--verify", "--quiet", localRef], { cwd, env, timeout: SHORT_GIT_TIMEOUT_MS, secret });
  const locOid = locCheck.code === 0 ? locCheck.stdout.trim() : "";
  if (locOid && locOid === remOid) {
    return { branch, state: "up-to-date" };
  }

  const anc = await runGit(["merge-base", "--is-ancestor", localRef, remoteRef], { cwd, env, timeout: SHORT_GIT_TIMEOUT_MS, secret });
  if (anc.code !== 0) {
    return { branch, state: "skipped", reason: "diverged" };
  }

  if (branch === currentBranch) {
    if (dirty) {
      return { branch, state: "skipped", reason: "dirty-worktree" };
    }
    const mg = await runGit(["merge", "--ff-only", `origin/${branch}`], { cwd, env, timeout: SHORT_GIT_TIMEOUT_MS, secret });
    if (mg.code === 0) return { branch, state: "fast-forwarded" };
    return { branch, state: "skipped", reason: mg.stderr.trim() || "ff-failed" };
  }

  const up = await runGit(["update-ref", localRef, remOid, locOid], { cwd, env, timeout: SHORT_GIT_TIMEOUT_MS, secret });
  if (up.code === 0) return { branch, state: "fast-forwarded" };
  return { branch, state: "skipped", reason: up.stderr.trim() || "update-ref-failed" };
}

export async function executeRepoSync(job) {
  const startedAt = Date.now();
  const provider = job?.provider === "github" ? "github" : "gitlab";
  const mode = job?.mode === "full" ? "full" : "default";
  const cloneUrl = String(job?.cloneUrl ?? "").trim();
  const host = String(job?.host ?? "").trim();
  const token = String(job?.token ?? "").trim();
  const proxy = String(job?.proxy ?? "").trim();
  const wantBranch = String(job?.branch ?? "").trim();
  const parentDir = path.resolve(expandHomePath(job?.parentDir || ""));
  const folderName = String(job?.folderName ?? "").trim().replace(/[\\/]+/g, "-").replace(/^\.+$/, "");

  if (!cloneUrl) return { ok: false, error: "缺少仓库克隆地址 (cloneUrl)" };
  if (!parentDir || !folderName) return { ok: false, error: "请选择有效的本地目录和文件夹名" };

  fs.mkdirSync(parentDir, { recursive: true });
  const targetDir = path.join(parentDir, folderName);
  const env = buildGitAuthEnv({ provider, host, token, proxy, cloneUrl });

  const info = await inspectSyncTarget(parentDir, folderName);
  if (info.status === "conflict" || info.status === "invalid") {
    return { ok: false, targetDir, error: info.message };
  }

  const createdBranches = [];
  const updatedBranches = [];
  const skippedBranches = [];
  let action = info.status === "existing-git" ? "update" : "clone";

  if (action === "clone") {
    const cloneArgs = ["clone", "-c", "fetch.parallel=0"];
    if (mode === "default") {
      if (wantBranch) cloneArgs.push("--branch", wantBranch);
      cloneArgs.push("--single-branch");
    } else if (wantBranch) {
      cloneArgs.push("--branch", wantBranch);
    }
    cloneArgs.push("--", cloneUrl, targetDir);

    let res = await runGit(cloneArgs, { cwd: parentDir, env, timeout: DEFAULT_GIT_TIMEOUT_MS, secret: token });
    if (res.code !== 0 && wantBranch && /Remote branch .* not found|not found in upstream/i.test(res.stderr)) {
      // Fallback to remote default branch if requested branch does not exist on remote
      const fallbackArgs = mode === "default"
        ? ["clone", "-c", "fetch.parallel=0", "--single-branch", "--", cloneUrl, targetDir]
        : ["clone", "-c", "fetch.parallel=0", "--", cloneUrl, targetDir];
      res = await runGit(fallbackArgs, { cwd: parentDir, env, timeout: DEFAULT_GIT_TIMEOUT_MS, secret: token });
    }
    if (res.code !== 0) {
      return { ok: false, action, targetDir, error: res.stderr.trim() || `git clone 失败 (exit ${res.code})`, durationMs: Date.now() - startedAt };
    }
  } else {
    // Existing git repo: widen refspec if upgrading from --single-branch to full sync
    if (mode === "full") {
      await runGit(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], { cwd: targetDir, env, timeout: SHORT_GIT_TIMEOUT_MS, secret: token });
      const fetchRes = await runGit(["-c", "fetch.parallel=0", "fetch", "--all", "--prune", "--tags"], { cwd: targetDir, env, timeout: DEFAULT_GIT_TIMEOUT_MS, secret: token });
      if (fetchRes.code !== 0) {
        return { ok: false, action, targetDir, error: fetchRes.stderr.trim() || `git fetch 失败 (exit ${fetchRes.code})`, durationMs: Date.now() - startedAt };
      }
    } else {
      const targetBr = wantBranch || info.currentBranch || "";
      const fetchArgs = targetBr
        ? ["-c", "fetch.parallel=0", "fetch", "--prune", "origin", `+refs/heads/${targetBr}:refs/remotes/origin/${targetBr}`]
        : ["-c", "fetch.parallel=0", "fetch", "--prune", "origin"];
      let fetchRes = await runGit(fetchArgs, { cwd: targetDir, env, timeout: DEFAULT_GIT_TIMEOUT_MS, secret: token });
      if (fetchRes.code !== 0 && targetBr) {
        fetchRes = await runGit(["-c", "fetch.parallel=0", "fetch", "--prune", "origin"], { cwd: targetDir, env, timeout: DEFAULT_GIT_TIMEOUT_MS, secret: token });
      }
      if (fetchRes.code !== 0) {
        return { ok: false, action, targetDir, error: fetchRes.stderr.trim() || `git fetch 失败 (exit ${fetchRes.code})`, durationMs: Date.now() - startedAt };
      }
    }
  }

  // Re-read current branch & clean status
  const [brRes, stRes, localBranches] = await Promise.all([
    runGit(["symbolic-ref", "--short", "HEAD"], { cwd: targetDir, env, timeout: SHORT_GIT_TIMEOUT_MS, secret: token }),
    runGit(["status", "--porcelain"], { cwd: targetDir, env, timeout: SHORT_GIT_TIMEOUT_MS, secret: token }),
    listLocalBranches(targetDir, env),
  ]);
  const currentBranch = brRes.code === 0 ? brRes.stdout.trim() : "";
  const dirty = stRes.code === 0 && stRes.stdout.trim().length > 0;

  if (mode === "full") {
    const remoteBranches = await listRemoteOriginBranches(targetDir, env);
    for (const b of remoteBranches) {
      const r = await syncSingleLocalBranch(targetDir, env, b, { currentBranch, dirty, localBranches, secret: token });
      if (r.state === "created") createdBranches.push(b);
      else if (r.state === "fast-forwarded") updatedBranches.push(b);
      else if (r.state === "skipped") skippedBranches.push({ branch: b, reason: r.reason });
    }
  } else {
    const targetBr = wantBranch || currentBranch || "";
    if (targetBr && action === "update") {
      const r = await syncSingleLocalBranch(targetDir, env, targetBr, { currentBranch, dirty, localBranches, secret: token });
      if (r.state === "created") createdBranches.push(targetBr);
      else if (r.state === "fast-forwarded") updatedBranches.push(targetBr);
      else if (r.state === "skipped") skippedBranches.push({ branch: targetBr, reason: r.reason });
    }
  }

  const finalLocal = await listLocalBranches(targetDir, env);
  return {
    ok: true,
    action,
    mode,
    targetDir,
    currentBranch: currentBranch || wantBranch || "",
    localBranchCount: finalLocal.size,
    createdBranches,
    updatedBranches,
    skippedBranches,
    dirty,
    durationMs: Date.now() - startedAt,
  };
}

// CLI entry point
const isMain = process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    const args = process.argv.slice(2);
    if (args[0] === "--inspect") {
      const res = await inspectSyncTarget(args[1] || "", args[2] || "");
      process.stdout.write(JSON.stringify(res));
      return;
    }
    const jobIdx = args.indexOf("--job");
    if (jobIdx >= 0 && args[jobIdx + 1]) {
      const jobPath = args[jobIdx + 1];
      let job = null;
      try {
        job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
      } finally {
        try { fs.unlinkSync(jobPath); } catch {}
      }
      const res = await executeRepoSync(job);
      process.stdout.write(JSON.stringify(res));
      process.exitCode = res.ok ? 0 : 1;
      return;
    }
    process.stdout.write(JSON.stringify({ ok: false, error: "Usage: repo-sync.mjs --job <file> | --inspect <parentDir> <folderName>" }));
    process.exitCode = 1;
  })().catch((err) => {
    process.stdout.write(JSON.stringify({ ok: false, error: String(err?.message ?? err) }));
    process.exitCode = 1;
  });
}
