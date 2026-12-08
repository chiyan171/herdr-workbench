import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildForgeAgentPrompt,
  buildForgeEnvPairs,
  classifyForgeError,
  detectRemotes,
  filterForgeItems,
  normalizeForgeConfig,
  normalizeGithubPr,
  normalizeGitlabMr,
  parseRemoteUrl,
} from "../overlay/mods/git-panel/forge-core.js";

test("GF1: parseRemoteUrl & detectRemotes parse GitHub, GHE, GitLab.com, and nested subgroup self-hosted GitLab", () => {
  const ghSsh = parseRemoteUrl("git@github.com:org/repo.git");
  assert.equal(ghSsh.provider, "github");
  assert.equal(ghSsh.host, "github.com");
  assert.equal(ghSsh.repoPath, "org/repo");
  assert.equal(ghSsh.spec, "org/repo");

  const glNested = parseRemoteUrl("https://gitlab.example.org/dept/sub-team/mobile/app.git");
  assert.equal(glNested.provider, "gitlab");
  assert.equal(glNested.host, "gitlab.example.org");
  assert.equal(glNested.repoPath, "dept/sub-team/mobile/app");
  assert.equal(glNested.spec, "gitlab.example.org/dept/sub-team/mobile/app");

  const glShell = parseRemoteUrl("git@gitlab-shell.example.org:team/sdk.git");
  assert.equal(glShell.provider, "gitlab");
  assert.equal(glShell.host, "gitlab.example.org");
  assert.equal(glShell.webUrl, "https://gitlab.example.org/team/sdk");

  const dual = detectRemotes([
    "origin\tgit@github.com:acme/proj.git (fetch)",
    "origin\tgit@github.com:acme/proj.git (push)",
    "corp\thttps://gitlab.example.com/group/sub/proj.git (fetch)",
    "corp\thttps://gitlab.example.com/group/sub/proj.git (push)",
  ].join("\n"));
  assert.equal(dual.github.repoPath, "acme/proj");
  assert.equal(dual.gitlab.repoPath, "group/sub/proj");
  assert.equal(dual.all.length, 2);
});

test("GF2: normalizeGithubPr & normalizeGitlabMr unify PR/MR models and filterForgeItems filters accurately", () => {
  const gh = normalizeGithubPr({
    number: 42,
    title: "feat: fast parser",
    state: "OPEN",
    isDraft: false,
    headRefName: "feat/parser",
    baseRefName: "main",
    author: { login: "alice" },
    reviewDecision: "APPROVED",
    reviewRequests: [{ login: "bob" }],
    assignees: [{ login: "alice" }],
    labels: [{ name: "perf" }],
    mergeable: "CONFLICTING",
    statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }],
    comments: [{ id: "1", author: { login: "bob" }, body: "LGTM", createdAt: "2026-12-07T00:00:00Z" }],
  });
  assert.equal(gh.refLabel, "#42");
  assert.equal(gh.ciState, "fail");
  assert.equal(gh.reviewState, "approved");
  assert.equal(gh.hasConflicts, true);

  const gl = normalizeGitlabMr({
    iid: 108,
    title: "Draft: fix memory leak",
    state: "opened",
    draft: true,
    source_branch: "fix/leak",
    target_branch: "develop",
    author: { username: "bob" },
    reviewers: [{ username: "alice" }],
    head_pipeline: { id: 99, status: "success", web_url: "https://gitlab.example.com/p/99" },
    user_notes_count: 3,
  });
  assert.equal(gl.refLabel, "!108");
  assert.equal(gl.draft, true);
  assert.equal(gl.ciState, "pass");

  const items = [gh, gl];
  assert.equal(filterForgeItems(items, { role: "authored", me: "alice" }).length, 1);
  assert.equal(filterForgeItems(items, { role: "review", me: "alice" }).length, 1);
  assert.equal(filterForgeItems(items, { role: "draft" }).length, 1);
  assert.equal(filterForgeItems(items, { query: "!108" }).length, 1);
  assert.equal(filterForgeItems(items, { query: "perf" }).length, 1);
});

test("GF3: classifyForgeError & buildForgeAgentPrompt produce actionable diagnostics and prompts", () => {
  assert.equal(classifyForgeError("glab: command not found", 127, "gitlab").kind, "not-installed");
  assert.equal(classifyForgeError("HTTP 401 authentication required", 1, "github").kind, "not-authenticated");
  assert.equal(classifyForgeError('Get "https://gitlab.example.com/api/v4/user": EOF', 1, "gitlab").kind, "network-unreachable");

  const item = normalizeGithubPr({ number: 7, title: "fix ci", headRefName: "fix/ci", baseRefName: "main", author: { login: "dev" }, url: "https://github.com/a/b/pull/7" });
  const pCi = buildForgeAgentPrompt(item, { intent: "fix-ci", failedLog: "AssertionError: boom" });
  assert.ok(pCi.includes("#7"));
  assert.ok(pCi.includes("AssertionError: boom"));
  const pRev = buildForgeAgentPrompt(item, { intent: "review" });
  assert.ok(pRev.includes("Code Review"));
});

test("GF4: git-panel preserves AI commit message generation (write.js 6 models + main.js visible picker + Forge config)", () => {
  const gpDir = path.resolve("overlay/mods/git-panel");
  const mainJs = fs.readFileSync(path.join(gpDir, "main.js"), "utf8");
  const writeJs = fs.readFileSync(path.join(gpDir, "write.js"), "utf8");
  const prViewJs = fs.readFileSync(path.join(gpDir, "pr-view.js"), "utf8");
  assert.match(writeJs, /export\s+(?:function|const)\s+writer\b/, "write.js must export writer()");
  assert.ok(writeJs.includes("antigravity:default") && writeJs.includes("opencode:default"), "write.js must support Claude/Codex/AGY/OpenCode");
  assert.ok(mainJs.includes('import * as write from "./write.js"'), "main.js must import write.js");
  assert.ok(mainJs.includes("git-write") && mainJs.includes("git-choose-writer") && mainJs.includes("git-open-commit"), "AI commit writer & Commit switch must stay intact");
  assert.ok(mainJs.includes("this.generate(") && mainJs.includes("this.useGenerated("), "AI commit generation handlers must stay intact");
  assert.ok(prViewJs.includes("⚙ 配置") && prViewJs.includes("测试连接"), "pr-view must include Forge config & connection test UI");

  const cfg = normalizeForgeConfig({ gitlab: { host: "https://gitlab.example.com/", token: "tok_x", proxy: "http://127.0.0.1:7897", defaultMergeMethod: "squash" } });
  assert.equal(cfg.gitlab.host, "gitlab.example.com");
  assert.equal(cfg.gitlab.defaultMergeMethod, "squash");
  const envPairs = buildForgeEnvPairs("gitlab", cfg.gitlab);
  assert.ok(envPairs.includes("GITLAB_HOST=gitlab.example.com"));
  assert.ok(envPairs.includes("GITLAB_TOKEN=tok_x"));
  assert.ok(envPairs.includes("HTTPS_PROXY=http://127.0.0.1:7897"));
});
