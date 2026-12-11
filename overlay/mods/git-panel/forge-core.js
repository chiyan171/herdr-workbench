// Zero-dependency GitHub PR & GitLab MR pure domain engine for git-panel.
// - Parses SSH/HTTPS/SCP remote URLs (GitHub, GHE, GitLab.com, self-hosted GitLab nested subgroups)
// - Normalizes gh & glab JSON payloads into a single unified model
// - O(N) role/state/search filtering & structured Agent prompt builder

const normHost = (h) => String(h ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").replace(/:\d+$/, "").toLowerCase();

export function parseRemoteUrl(rawUrl, configuredHosts = {}) {
  const s = String(rawUrl ?? "").trim().replace(/\.git\/?$/i, "").replace(/\/+$/, "");
  if (!s) return null;

  let host = "", repoPath = "";
  // HTTPS / HTTP / SSH scheme: https://host[:port]/group/sub/repo or ssh://git@host[:port]/group/repo
  const urlMatch = /^(?:https?|ssh):\/\/(?:[^/@]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(s);
  if (urlMatch) {
    host = urlMatch[1].toLowerCase();
    repoPath = urlMatch[2].replace(/^\/+|\/+$/g, "");
  } else {
    // SCP-like SSH: git@host:group/sub/repo
    const scpMatch = /^(?:[^/@]+@)?([^:/\s]+):(.+)$/.exec(s);
    if (!scpMatch) return null;
    host = scpMatch[1].toLowerCase();
    repoPath = scpMatch[2].replace(/^\/+|\/+$/g, "");
  }

  if (!host || !repoPath || !repoPath.includes("/")) return null;
  const ghHost = normHost(configuredHosts?.github);
  const glHost = normHost(configuredHosts?.gitlab);
  let provider = null;
  if (host === "github.com" || host.includes("github") || (ghHost && host === ghHost)) provider = "github";
  else if (
    host === "gitlab.com"
    || host.includes("gitlab")
    || (glHost && (host === glHost || host === `gitlab-shell.${glHost.replace(/^gitlab\./, "")}`))
  ) provider = "gitlab";
  else return null;

  // GitLab SSH hosts sometimes use gitlab-shell.<domain> while API/web is gitlab.<domain>
  const webHost = provider === "gitlab" ? host.replace(/^gitlab-shell\./, "gitlab.") : host;
  return {
    provider,
    host: webHost,
    repoPath,
    spec: webHost === "github.com" || webHost === "gitlab.com" ? repoPath : `${webHost}/${repoPath}`,
    webUrl: `https://${webHost}/${repoPath}`,
  };
}

export function detectRemotes(remoteVerboseText, configuredHosts = {}) {
  const seen = new Set();
  const list = [];
  for (const line of String(remoteVerboseText ?? "").split(/\r?\n/)) {
    const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
    if (!m) continue;
    const [, name, url] = m;
    const parsed = parseRemoteUrl(url, configuredHosts);
    if (!parsed) continue;
    const key = `${name}\0${parsed.provider}\0${parsed.host}\0${parsed.repoPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ remote: name, ...parsed });
  }
  const pick = (provider) => {
    const matches = list.filter((r) => r.provider === provider);
    if (!matches.length) return null;
    return matches.find((r) => r.remote === "origin")
      ?? matches.find((r) => r.remote === "upstream")
      ?? matches[0];
  };
  return { all: list, github: pick("github"), gitlab: pick("gitlab") };
}

const CI_ORDER = ["fail", "running", "pass"];
const worseCi = (a, b) => (!a ? b : !b ? a : CI_ORDER.indexOf(a) <= CI_ORDER.indexOf(b) ? a : b);

function mapCheckState(status, conclusion) {
  const s = String(status ?? "").toLowerCase();
  const c = String(conclusion ?? "").toLowerCase();
  if (["failure", "failed", "error", "timed_out", "cancelled", "canceled", "action_required", "startup_failure"].includes(c || s)) return "fail";
  if (["in_progress", "queued", "pending", "waiting", "running", "created", "preparing", "requested", "expected"].includes(s) && !c) return "running";
  if (["success", "passed"].includes(c || s)) return "pass";
  return null;
}

export function normalizeGithubPr(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  let ciState = null;
  const checks = [];
  for (const c of p.statusCheckRollup ?? []) {
    const st = mapCheckState(c.status ?? c.state, c.conclusion);
    ciState = worseCi(ciState, st);
    checks.push({
      name: c.workflowName ? `${c.workflowName} / ${c.name || c.context || "job"}` : (c.name || c.context || "Check"),
      state: st || "neutral",
      url: c.detailsUrl || c.targetUrl || "",
      id: c.databaseId ? String(c.databaseId) : null,
    });
  }
  const dec = String(p.reviewDecision ?? "").toUpperCase();
  const reviewState = dec === "APPROVED" ? "approved" : dec === "CHANGES_REQUESTED" ? "changes_requested" : dec === "REVIEW_REQUIRED" ? "pending" : "none";
  const stRaw = String(p.state ?? "OPEN").toUpperCase();
  const state = stRaw === "MERGED" ? "merged" : stRaw === "CLOSED" ? "closed" : "open";
  const reviewers = (p.reviewRequests ?? []).map((r) => r.login || r.name || r.slug).filter(Boolean);
  const assignees = (p.assignees ?? []).map((a) => a.login || a.name).filter(Boolean);
  const labels = (p.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)).filter(Boolean);
  const commentsCount = Array.isArray(p.comments) ? p.comments.length : (Number(p.comments?.totalCount ?? p.commentsCount) || 0);
  const discussions = Array.isArray(p.comments)
    ? p.comments.map((cm) => ({
      id: String(cm.id ?? cm.url ?? ""),
      author: cm.author?.login || "unknown",
      body: String(cm.body ?? ""),
      createdAt: cm.createdAt || "",
      kind: "comment",
    }))
    : [];
  if (Array.isArray(p.reviews)) {
    for (const rv of p.reviews) {
      if (!rv.body && (!rv.state || rv.state === "COMMENTED")) continue;
      discussions.push({
        id: String(rv.id ?? rv.submittedAt ?? ""),
        author: rv.author?.login || "reviewer",
        body: String(rv.body || `[${rv.state}]`),
        createdAt: rv.submittedAt || "",
        kind: "review",
        reviewState: rv.state,
      });
    }
  }
  discussions.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

  const files = Array.isArray(p.files)
    ? p.files.map((f) => ({
      path: f.path,
      add: Number(f.additions) || 0,
      del: Number(f.deletions) || 0,
      mark: f.additions && !f.deletions ? "A" : !f.additions && f.deletions ? "D" : "M",
    }))
    : [];
  const commits = Array.isArray(p.commits)
    ? p.commits.map((c) => ({
      sha: c.oid || "",
      subject: c.messageHeadline || String(c.messageBody || "").split("\n")[0] || "",
      author: c.authors?.[0]?.login || c.authors?.[0]?.name || "",
      time: c.committedDate || "",
    }))
    : [];

  const urlStr = String(p.url ?? "");
  const repoFromUrl = (() => {
    const m = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/i.exec(urlStr);
    return m ? m[1] : "";
  })();
  const repo = String(p.repository?.nameWithOwner || p.repository?.name || repoFromUrl || "");

  return {
    provider: "github",
    number: Number(p.number) || 0,
    key: repo ? `gh-${repo}-${p.number}` : (urlStr ? `gh-${urlStr}` : `gh-${p.number}`),
    repo,
    refLabel: `#${p.number}`,
    title: String(p.title ?? ""),
    body: String(p.body ?? ""),
    state,
    draft: Boolean(p.isDraft),
    sourceBranch: String(p.headRefName ?? ""),
    targetBranch: String(p.baseRefName ?? ""),
    author: p.author?.login || p.author?.name || "unknown",
    updatedAt: p.updatedAt || p.createdAt || "",
    url: urlStr,
    ciState,
    reviewState,
    commentsCount,
    additions: Number(p.additions) || 0,
    deletions: Number(p.deletions) || 0,
    changedFiles: Number(p.changedFiles) || files.length,
    hasConflicts: String(p.mergeable ?? "").toUpperCase() === "CONFLICTING",
    labels,
    reviewers,
    assignees,
    checks,
    discussions,
    files,
    commits,
  };
}

export function normalizeGitlabMr(raw) {
  const m = raw && typeof raw === "object" ? raw : {};
  const stRaw = String(m.state ?? "opened").toLowerCase();
  const state = stRaw === "merged" ? "merged" : stRaw === "closed" ? "closed" : "open";
  const pipeStatus = m.head_pipeline?.status || m.pipeline?.status || "";
  const ciState = mapCheckState(pipeStatus, pipeStatus);
  const checks = [];
  if (m.head_pipeline || m.pipeline) {
    const hp = m.head_pipeline || m.pipeline;
    checks.push({
      name: `Pipeline #${hp.id ?? ""}`,
      state: ciState || "neutral",
      url: hp.web_url || "",
      id: hp.id ? String(hp.id) : null,
    });
  }
  const reviewers = (m.reviewers ?? []).map((r) => r.username || r.name).filter(Boolean);
  const assignees = (m.assignees ?? (m.assignee ? [m.assignee] : [])).map((a) => a.username || a.name).filter(Boolean);
  const labels = Array.isArray(m.labels) ? m.labels.map((l) => (typeof l === "string" ? l : l.name)).filter(Boolean) : [];
  const discussions = Array.isArray(m.notes)
    ? m.notes.filter((n) => !n.system).map((n) => ({
      id: String(n.id ?? ""),
      author: n.author?.username || n.author?.name || "unknown",
      body: String(n.body ?? ""),
      createdAt: n.created_at || "",
      kind: n.type === "DiffNote" ? "review" : "comment",
      resolved: Boolean(n.resolved),
    }))
    : [];
  const files = Array.isArray(m.changes)
    ? m.changes.map((c) => ({
      path: c.new_path || c.old_path || "",
      add: 0,
      del: 0,
      mark: c.new_file ? "A" : c.deleted_file ? "D" : c.renamed_file ? "R" : "M",
      diff: c.diff || "",
    }))
    : [];
  const commits = Array.isArray(m.commits)
    ? m.commits.map((c) => ({
      sha: c.id || c.short_id || "",
      subject: c.title || "",
      author: c.author_name || "",
      time: c.committed_date || c.created_at || "",
    }))
    : [];

  const reviewState = m.approved ? "approved" : (reviewers.length ? "pending" : "none");
  const webUrl = String(m.web_url ?? "");
  const repoFromRef = typeof m.references?.full === "string" && m.references.full.includes("!")
    ? m.references.full.split("!")[0]
    : "";
  const repoFromUrl = (() => {
    const mm = /^https?:\/\/([^/]+)\/(.+?)\/-\/merge_requests\/\d+/i.exec(webUrl);
    return mm ? `${mm[1]}/${mm[2]}` : "";
  })();
  const repo = repoFromUrl || repoFromRef || "";
  return {
    provider: "gitlab",
    number: Number(m.iid) || 0,
    key: repo ? `gl-${repo}-${m.iid}` : (m.id ? `gl-id-${m.id}` : `gl-${m.iid}`),
    repo,
    refLabel: `!${m.iid}`,
    title: String(m.title ?? ""),
    body: String(m.description ?? ""),
    state,
    draft: Boolean(m.draft || m.work_in_progress || /^(?:Draft:|WIP:)/i.test(String(m.title ?? ""))),
    sourceBranch: String(m.source_branch ?? ""),
    targetBranch: String(m.target_branch ?? ""),
    author: m.author?.username || m.author?.name || "unknown",
    updatedAt: m.updated_at || m.created_at || "",
    url: webUrl,
    ciState,
    reviewState,
    commentsCount: Number(m.user_notes_count) || discussions.length,
    additions: 0,
    deletions: 0,
    changedFiles: Number(m.changes_count) || files.length,
    hasConflicts: Boolean(m.has_conflicts),
    labels,
    reviewers,
    assignees,
    checks,
    discussions,
    files,
    commits,
  };
}

export function filterForgeItems(items, { role = "all", query = "", me = "" } = {}) {
  const list = Array.isArray(items) ? items : [];
  const q = String(query ?? "").trim().toLowerCase();
  const u = String(me ?? "").trim().toLowerCase();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (!it || typeof it !== "object") continue;
    if (role === "draft" && !it.draft) continue;
    if (role === "authored" && u && String(it.author).toLowerCase() !== u) continue;
    if (role === "review" && u && !(it.reviewers ?? []).some((r) => String(r).toLowerCase() === u)) continue;
    if (role === "assigned" && u && !(it.assignees ?? []).some((a) => String(a).toLowerCase() === u)) continue;
    if (q) {
      const hay = `${it.refLabel} ${it.number} ${it.title} ${it.author} ${it.sourceBranch} ${it.targetBranch} ${(it.labels ?? []).join(" ")}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out.push(it);
  }
  return out;
}

export function classifyForgeError(stderr, code, provider) {
  const s = String(stderr ?? "").trim();
  const low = s.toLowerCase();
  const bin = provider === "gitlab" ? "glab" : "gh";
  if (code === 127 || low.includes("command not found") || low.includes("enoent")) {
    return { kind: "not-installed", message: `未安装 ${bin} CLI，请先安装：brew install ${bin}` };
  }
  if (low.includes("not logged") || low.includes("401") || low.includes("authentication") || low.includes("auth login") || low.includes("could not authenticate") || low.includes("invalid token")) {
    return { kind: "not-authenticated", message: `${bin} 未认证或 Token 失效，请在终端运行 \`${bin} auth login\`` };
  }
  if (low.includes("eof") || low.includes("no such host") || low.includes("connection refused") || low.includes("timed out") || low.includes("dial tcp") || low.includes("tls")) {
    return { kind: "network-unreachable", message: `无法连接远端服务（${s.split("\n")[0].slice(0, 120)}），请检查 VPN / 代理后重试` };
  }
  if (low.includes("not a git repository") || low.includes("no git remotes") || low.includes("could not resolve to a repository") || low.includes("404")) {
    return { kind: "not-configured", message: `当前仓库未匹配到 ${provider === "gitlab" ? "GitLab" : "GitHub"} 项目，可在上方手动输入仓库路径` };
  }
  return { kind: "error", message: s.split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 220) || `${bin} 执行失败 (exit ${code})` };
}

export function buildForgeAgentPrompt(item, { intent = "review", failedLog = "", repoPath = "" } = {}) {
  if (!item) return "";
  const kind = item.provider === "gitlab" ? "GitLab MR" : "GitHub PR";
  const header = [
    `请处理以下 ${kind}：`,
    `- 编号: ${item.refLabel} (${item.title})`,
    repoPath ? `- 仓库: ${repoPath}` : null,
    item.url ? `- 链接: ${item.url}` : null,
    `- 分支: ${item.sourceBranch} -> ${item.targetBranch}`,
    `- 作者: ${item.author} | 状态: ${item.state}${item.draft ? " (Draft)" : ""}${item.hasConflicts ? " | 存在合并冲突" : ""}`,
  ].filter(Boolean);

  if (intent === "fix-ci") {
    header.push("", "## 任务目标", "定位并修复此 PR/MR 失败的 CI/Pipeline 检查，跑通本地对应测试后说明根因与修改。");
    if (failedLog) header.push("", "## 失败日志摘要", "```", String(failedLog).slice(0, 3000), "```");
  } else if (intent === "address-comments") {
    header.push("", "## 任务目标", "逐条核查并解决以下评审意见，给出每条的修改说明。");
    const comments = (item.discussions ?? []).slice(-10).map((d, i) => `${i + 1}. @${d.author}: ${d.body.slice(0, 300)}`);
    if (comments.length) header.push("", "## 近期讨论/评审意见", ...comments);
  } else {
    header.push("", "## 任务目标", "对该 PR/MR 进行全面 Code Review：检查正确性、边界条件、性能、安全隐患与回归风险，并按严重级别列出可执行修改建议。");
    if (item.files?.length) {
      header.push("", `## 变更文件 (${item.files.length})`, ...item.files.slice(0, 25).map((f) => `- [${f.mark}] ${f.path} (+${f.add}/-${f.del})`));
    }
  }
  return header.join("\n");
}

export function normalizeForgeConfig(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const cleanEntry = (e, defHost) => {
    const o = e && typeof e === "object" ? e : {};
    return {
      host: String(o.host ?? defHost).trim().replace(/^https?:\/\//i, "").replace(/\/+$/, ""),
      repo: String(o.repo ?? "").trim(),
      token: String(o.token ?? "").trim(),
      proxy: String(o.proxy ?? "").trim(),
      defaultBase: String(o.defaultBase ?? "").trim(),
      defaultMergeMethod: ["merge", "squash", "rebase"].includes(o.defaultMergeMethod) ? o.defaultMergeMethod : "merge",
    };
  };
  return {
    v: 1,
    github: cleanEntry(r.github, "github.com"),
    gitlab: cleanEntry(r.gitlab, ""),
  };
}

export function buildForgeEnvPairs(provider, cfg) {
  const c = cfg && typeof cfg === "object" ? cfg : {};
  const cleanVal = (v) => String(v ?? "").replace(/[\0\r\n]+/g, "").trim();
  const host = cleanVal(c.host);
  const token = cleanVal(c.token);
  const proxy = cleanVal(c.proxy);
  const pairs = [];
  if (provider === "github") {
    pairs.push("GH_NO_UPDATE_NOTIFIER=1");
    if (host && host !== "github.com") pairs.push(`GH_HOST=${host}`);
    if (token) pairs.push(`GH_TOKEN=${token}`);
  } else if (provider === "gitlab") {
    pairs.push("GLAB_CHECK_UPDATE=0", "GLAB_SEND_TELEMETRY=false");
    if (host) pairs.push(`GITLAB_HOST=${host}`);
    if (token) pairs.push(`GITLAB_TOKEN=${token}`);
  }
  if (proxy) {
    pairs.push(`HTTPS_PROXY=${proxy}`, `HTTP_PROXY=${proxy}`, `ALL_PROXY=${proxy}`);
  }
  return pairs;
}

export function extractForgeImportSources({ magpieLibrary = null, glabConfigYml = "", ghHostsYml = "" } = {}) {
  const cleanHost = (raw) => String(raw ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
  const magpieInstalled = Boolean(magpieLibrary && typeof magpieLibrary === "object");
  const sources = {
    github: {
      cli: { available: false, host: "", token: "", source: "gh-cli" },
      magpie: { available: false, installed: magpieInstalled, host: "", token: "", source: "magpie-mcp" },
    },
    gitlab: {
      cli: { available: false, host: "", token: "", source: "glab-cli" },
      magpie: { available: false, installed: magpieInstalled, host: "", token: "", source: "magpie-mcp" },
    },
  };
  const mcps = Array.isArray(magpieLibrary?.mcp) ? magpieLibrary.mcp : [];
  for (const m of mcps) {
    const name = String(m?.name ?? "").toLowerCase();
    const env = m?.env && typeof m.env === "object" ? m.env : {};
    if (name.includes("github")) {
      const tok = String(env.GITHUB_PERSONAL_ACCESS_TOKEN || env.GITHUB_TOKEN || "").trim();
      const h = cleanHost(env.GITHUB_HOST || env.GH_HOST || (tok ? "github.com" : ""));
      if (h && !sources.github.magpie.host) sources.github.magpie.host = h;
      if (tok && !sources.github.magpie.token) sources.github.magpie.token = tok;
    }
    if (name.includes("gitlab")) {
      const tok = String(env.GITLAB_PERSONAL_ACCESS_TOKEN || env.GITLAB_TOKEN || "").trim();
      const h = cleanHost(env.GITLAB_HOST || env.GITLAB_API_URL || "");
      if (h && !sources.gitlab.magpie.host) sources.gitlab.magpie.host = h;
      if (tok && !sources.gitlab.magpie.token) sources.gitlab.magpie.token = tok;
    }
  }
  sources.github.magpie.available = Boolean(sources.github.magpie.token);
  sources.gitlab.magpie.available = Boolean(sources.gitlab.magpie.token);

  const glRaw = String(glabConfigYml ?? "");
  if (glRaw) {
    const lines = glRaw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*host:\s*([^\s#]+)/.exec(lines[i]);
      if (m?.[1]) { sources.gitlab.cli.host = cleanHost(m[1]); break; }
    }
    const wantHost = sources.gitlab.cli.host;
    if (wantHost) {
      let inHost = false;
      let hostIndent = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim() || /^\s*#/.test(line)) continue;
        const indent = line.length - line.trimStart().length;
        if (inHost) {
          if (indent <= hostIndent) { inHost = false; }
          else {
            const tm = /^\s+token:\s*([^\s#]+)/.exec(line);
            if (tm?.[1] && tm[1] !== '""' && tm[1] !== "''") {
              sources.gitlab.cli.token = tm[1].replace(/^['"]|['"]$/g, "");
              break;
            }
          }
        }
        if (!inHost && indent >= 2) {
          const hm = /^\s{2,}([^:\s#]+):\s*(?:#.*)?$/.exec(line);
          if (hm?.[1] && cleanHost(hm[1]) === wantHost) {
            inHost = true;
            hostIndent = indent;
          }
        }
      }
    }
  }
  sources.gitlab.cli.available = Boolean(sources.gitlab.cli.host || sources.gitlab.cli.token);

  const ghRaw = String(ghHostsYml ?? "");
  if (ghRaw) {
    const hm = /^([a-z0-9.-]+\.[a-z]{2,}):\s*$/m.exec(ghRaw);
    if (hm?.[1]) sources.github.cli.host = cleanHost(hm[1]);
  }
  sources.github.cli.available = Boolean(sources.github.cli.host || sources.github.cli.token);
  return sources;
}

export function extractLocalForgeDefaults({ magpieLibrary = null, glabConfigYml = "", ghHostsYml = "" } = {}) {
  const s = extractForgeImportSources({ magpieLibrary, glabConfigYml, ghHostsYml });
  const pick = (p, fallbackHost = "") => {
    const host = (p.magpie.available ? p.magpie.host : "") || p.cli.host || p.magpie.host || fallbackHost;
    const token = p.magpie.token || p.cli.token || "";
    const source = p.magpie.available ? p.magpie.source : ((p.cli.host || p.cli.token) ? p.cli.source : "");
    return { host, token, source };
  };
  return { github: pick(s.github, "github.com"), gitlab: pick(s.gitlab, "") };
}

export function formatShortAge(iso) {
  const ts = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(ts)) return "";
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 2592000) return `${Math.floor(diff / 86400)}d`;
  return `${Math.floor(diff / 2592000)}mo`;
}

export function shortRepoName(repo) {
  const s = String(repo ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!s) return "";
  const parts = s.split("/").filter(Boolean);
  if (parts.length >= 3 && parts[0].includes(".")) return parts.slice(1).join("/");
  return parts.join("/");
}

export function resolveSelectedItem(items, selectedKey, detail = null) {
  if (!selectedKey) return null;
  if (detail && detail.key === selectedKey) return detail;
  if (!Array.isArray(items)) return null;
  for (let i = 0; i < items.length; i++) {
    if (items[i]?.key === selectedKey) return items[i];
  }
  return null;
}

export function normalizeGithubRepo(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const fullName = String(r.full_name || r.nameWithOwner || r.name || "").trim();
  const name = String(r.name || fullName.split("/").pop() || "").trim();
  return {
    key: `gh-repo-${fullName}`,
    provider: "github",
    spec: fullName,
    fullName,
    name,
    visibility: (r.private || r.isPrivate) ? "private" : "public",
    defaultBranch: String(r.default_branch || r.defaultBranchRef?.name || "main"),
    updatedAt: String(r.pushed_at || r.pushedAt || r.updated_at || r.updatedAt || ""),
    url: String(r.html_url || r.url || ""),
    archived: Boolean(r.archived || r.isArchived),
  };
}

export function normalizeGitlabRepo(raw, host = "") {
  const r = raw && typeof raw === "object" ? raw : {};
  const fullName = String(r.path_with_namespace || r.pathWithNamespace || r.name || "").trim();
  const webUrl = String(r.web_url || r.url || "");
  let h = String(host ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
  if (!h && webUrl) {
    const m = /^https?:\/\/([^/]+)/i.exec(webUrl);
    if (m?.[1]) h = m[1].toLowerCase();
  }
  const spec = (!h || h === "gitlab.com") ? fullName : `${h}/${fullName}`;
  return {
    key: `gl-repo-${spec}`,
    provider: "gitlab",
    spec,
    fullName,
    name: String(r.name || fullName.split("/").pop() || "").trim(),
    visibility: String(r.visibility || "private"),
    defaultBranch: String(r.default_branch || "main"),
    updatedAt: String(r.last_activity_at || r.updated_at || ""),
    url: webUrl,
    archived: Boolean(r.archived),
  };
}

export function resolveForgeRepoTarget({ repoMode = "current", selectedRepo = "", currentRemoteSpec = "", cfgRepo = "", explicitCurrent = false } = {}) {
  const cur = String(currentRemoteSpec ?? "").trim();
  const sel = String(selectedRepo ?? "").trim();
  const cfg = String(cfgRepo ?? "").trim();
  const hasCur = Boolean(cur || cfg);
  if (repoMode === "repo" && sel) {
    return { mode: "repo", repo: sel, label: shortRepoName(sel), hasCurrentRemote: hasCur, isCrossRepo: false, missingCurrent: false };
  }
  if (repoMode === "all") {
    return { mode: "all", repo: "", label: "全部仓库", hasCurrentRemote: hasCur, isCrossRepo: true, missingCurrent: false };
  }
  if (cur) {
    return { mode: "current", repo: cur, label: shortRepoName(cur), hasCurrentRemote: true, isCrossRepo: false, missingCurrent: false };
  }
  if (cfg) {
    return { mode: "current", repo: cfg, label: shortRepoName(cfg), hasCurrentRemote: true, isCrossRepo: false, missingCurrent: false };
  }
  if (explicitCurrent) {
    return { mode: "current", repo: "", label: "未检测到当前仓库", hasCurrentRemote: false, isCrossRepo: false, missingCurrent: true };
  }
  return { mode: "all", repo: "", label: "全部仓库", hasCurrentRemote: false, isCrossRepo: true, missingCurrent: false };
}

export function filterForgeRepos(repos, query = "") {
  const list = Array.isArray(repos) ? repos : [];
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return list;
  const tokens = q.split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    const hay = `${r.fullName ?? ""} ${r.spec ?? ""} ${r.defaultBranch ?? ""}`.toLowerCase();
    let ok = true;
    for (let j = 0; j < tokens.length; j++) {
      if (!hay.includes(tokens[j])) { ok = false; break; }
    }
    if (ok) out.push(r);
  }
  return out;
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "tif", "tiff", "heic", "avif"]);
const DOC_EXTS = new Set(["pdf", "doc", "docx", "docm", "dotx", "rtf", "odt", "xls", "xlsx", "xlsm", "xlsb", "ods", "ppt", "pptx", "pptm", "ppsx", "odp", "csv", "tsv", "hwp", "hwpx"]);
const HTML_EXTS = new Set(["html", "htm"]);
const TEXT_EXTS = new Set(["md", "markdown", "txt", "json", "yaml", "yml", "xml", "log", "diff", "patch", "sql", "sh", "bash", "zsh", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rs", "go", "java", "c", "cc", "cpp", "h", "hpp", "css", "scss", "toml", "ini", "conf", "env"]);
const MEDIA_EXTS = new Set(["mp4", "mov", "webm", "m4v", "mp3", "wav", "m4a", "ogg"]);
const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "7z", "rar"]);

function extractAttrValue(tag, attrName) {
  const low = tag.toLowerCase();
  const needle = attrName.toLowerCase() + "=";
  let pos = 0;
  while (pos < low.length) {
    const idx = low.indexOf(needle, pos);
    if (idx < 0) return "";
    if (idx > 0 && /[a-z0-9_-]/.test(low[idx - 1])) { pos = idx + needle.length; continue; }
    let vStart = idx + needle.length;
    while (vStart < tag.length && (tag[vStart] === " " || tag[vStart] === "\t")) vStart++;
    const quote = tag[vStart];
    if (quote === '"' || quote === "'") {
      const vEnd = tag.indexOf(quote, vStart + 1);
      return vEnd > vStart ? tag.slice(vStart + 1, vEnd) : "";
    }
    let vEnd = vStart;
    while (vEnd < tag.length && !/[\s>]/.test(tag[vEnd])) vEnd++;
    return tag.slice(vStart, vEnd);
  }
  return "";
}

function stripHtmlTagsLinear(input) {
  const s = String(input ?? "");
  let out = "";
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt < 0) { out += s.slice(i); break; }
    out += s.slice(i, lt);
    const gt = s.indexOf(">", lt + 1);
    if (gt < 0 || gt - lt > 512) { out += "<"; i = lt + 1; }
    else i = gt + 1;
  }
  return out;
}

// Strict linear O(N) HTML-to-Markdown normalizer (zero dotall/backtracking regexes; monotonic close-tag cursors).
export function normalizeForgeMarkdown(text) {
  const s = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!s.trim()) return "";
  const low = s.toLowerCase();
  const n = s.length;
  const parts = [];
  let i = 0;
  let nextCloseA = low.indexOf("</a>");
  let nextCloseSum = low.indexOf("</summary>");
  while (i < n) {
    const lt = s.indexOf("<", i);
    if (lt < 0) { parts.push(s.slice(i)); break; }
    if (lt > i) parts.push(s.slice(i, lt));
    const gt = s.indexOf(">", lt + 1);
    if (gt < 0 || gt - lt > 1024) { parts.push("<"); i = lt + 1; continue; }
    const tag = s.slice(lt, gt + 1);
    const tagLow = low.slice(lt + 1, gt).trim();
    if (tagLow.startsWith("img") && (tagLow.length === 3 || /\s|\//.test(tagLow[3]))) {
      const src = extractAttrValue(tag, "src");
      const alt = extractAttrValue(tag, "alt");
      if (src) parts.push(`![${alt || "image"}](${src})`);
      i = gt + 1;
      continue;
    }
    if (tagLow.startsWith("a") && (tagLow.length === 1 || /\s/.test(tagLow[1]))) {
      const href = extractAttrValue(tag, "href");
      if (href && nextCloseA >= 0) {
        if (nextCloseA < gt + 1) nextCloseA = low.indexOf("</a>", gt + 1);
        if (nextCloseA >= 0 && nextCloseA - gt <= 1024) {
          const inner = stripHtmlTagsLinear(s.slice(gt + 1, nextCloseA)).trim() || href;
          parts.push(`[${inner}](${href})`);
          i = nextCloseA + 4;
          continue;
        }
      }
    }
    if (tagLow === "br" || tagLow === "br/" || tagLow === "br /") {
      parts.push("\n");
      i = gt + 1;
      continue;
    }
    if (tagLow.startsWith("summary") && (tagLow.length === 7 || /\s/.test(tagLow[7]))) {
      if (nextCloseSum >= 0) {
        if (nextCloseSum < gt + 1) nextCloseSum = low.indexOf("</summary>", gt + 1);
        if (nextCloseSum >= 0 && nextCloseSum - gt <= 1024) {
          const inner = stripHtmlTagsLinear(s.slice(gt + 1, nextCloseSum)).trim();
          parts.push(`\n**${inner}**\n`);
          i = nextCloseSum + 10;
          continue;
        }
      }
    }
    if (tagLow.startsWith("details") || tagLow === "/details") {
      parts.push("\n");
      i = gt + 1;
      continue;
    }
    parts.push(tag);
    i = gt + 1;
  }
  return parts.join("").replace(/\n{3,}/g, "\n\n").trim();
}

function classifyAttachmentExt(ext, isImgSyntax, url) {
  if (IMAGE_EXTS.has(ext)) return "image";
  if (DOC_EXTS.has(ext)) return "doc";
  if (HTML_EXTS.has(ext)) return "html";
  if (TEXT_EXTS.has(ext)) return "text";
  if (MEDIA_EXTS.has(ext)) return "media";
  if (ARCHIVE_EXTS.has(ext)) return "archive";
  if (isImgSyntax || /user-attachments\/assets\//i.test(url)) return "image";
  return "";
}

function resolveAttachmentUrl(rawUrl, { provider = "", host = "", repo = "", webUrl = "" } = {}) {
  const u = String(rawUrl ?? "").trim().replace(/^<|>$/g, "");
  if (!u || /^(?:mailto:|javascript:|data:|#)/i.test(u)) return "";
  if (/^https?:\/\//i.test(u)) return u;
  // Derive origin and repo path from webUrl or host/repo
  let origin = "";
  let repoPath = String(repo ?? "").trim().replace(/^\/+|\/+$/g, "");
  const wm = /^(https?:\/\/[^/]+)/i.exec(String(webUrl ?? ""));
  if (wm) origin = wm[1];
  else if (host) origin = `https://${String(host).replace(/^https?:\/\//i, "").replace(/\/.*$/, "")}`;
  else if (provider === "github") origin = "https://github.com";
  else if (provider === "gitlab") origin = "https://gitlab.com";
  if (!origin) return "";
  const hostBare = origin.replace(/^https?:\/\//i, "");
  if (repoPath.startsWith(`${hostBare}/`)) repoPath = repoPath.slice(hostBare.length + 1);
  if (u.startsWith("//")) return `https:${u}`;
  if (u.startsWith("/uploads/")) {
    return repoPath ? `${origin}/${repoPath}${u}` : `${origin}${u}`;
  }
  if (u.startsWith("/")) return `${origin}${u}`;
  return repoPath ? `${origin}/${repoPath}/${u}` : `${origin}/${u}`;
}

export function extractForgeAttachments(markdown, ctx = {}) {
  const s = String(markdown ?? "");
  if (!s) return [];
  const found = [];
  const seen = new Set();
  const add = (rawUrl, label, isImgSyntax) => {
    const url = resolveAttachmentUrl(rawUrl, ctx);
    if (!url || seen.has(url)) return;
    const cleanPath = url.split(/[?#]/)[0];
    const base = (() => { try { return decodeURIComponent(cleanPath.split("/").filter(Boolean).pop() || ""); } catch { return cleanPath.split("/").filter(Boolean).pop() || ""; } })();
    const dot = base.lastIndexOf(".");
    const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
    const kind = classifyAttachmentExt(ext, isImgSyntax, url);
    const isForgeUpload = /\/uploads\/|user-attachments\/files\/|user-attachments\/assets\//i.test(url);
    if (!kind && !isForgeUpload) return;
    seen.add(url);
    const name = (label && !/^https?:\/\//i.test(label) && label.length <= 80 ? label : base) || "attachment";
    found.push({
      url,
      rawUrl: String(rawUrl ?? ""),
      name,
      ext: ext || (kind === "image" ? "png" : ""),
      kind: kind || "doc",
      isImage: (kind || "") === "image",
    });
  };
  const n = s.length;
  const low = s.toLowerCase();
  // 1 & 3. Strict O(N) scan for Markdown ![alt](url) and [label](url) with monotonic close-bracket cursor
  let i = 0;
  let nextRb = s.indexOf("]");
  while (i < n && nextRb >= 0) {
    const lb = s.indexOf("[", i);
    if (lb < 0) break;
    if (nextRb <= lb) {
      nextRb = s.indexOf("]", lb + 1);
      if (nextRb < 0) break;
    }
    if (nextRb - lb > 512) { i = lb + 1; continue; }
    const isImg = lb > 0 && s.charCodeAt(lb - 1) === 33; // '!'
    if (nextRb + 1 < n && s.charCodeAt(nextRb + 1) === 40) { // '('
      const closeP = s.indexOf(")", nextRb + 2);
      if (closeP > nextRb + 2 && closeP - nextRb <= 1024) {
        const innerUrl = s.slice(nextRb + 2, closeP).trim();
        let urlEnd = 0;
        while (urlEnd < innerUrl.length && !/\s/.test(innerUrl[urlEnd])) urlEnd++;
        const rawUrl = innerUrl.slice(0, urlEnd);
        const label = s.slice(lb + 1, nextRb);
        if (rawUrl && (isImg || label.length > 0)) add(rawUrl, label, isImg);
        i = closeP + 1;
        continue;
      }
    }
    i = lb + 1;
  }
  // 2 & 4. Strict O(N) scan for HTML <img src=...> and <a href=...>label</a>
  i = 0;
  let nextCloseA = low.indexOf("</a>");
  while (i < n) {
    const lt = s.indexOf("<", i);
    if (lt < 0) break;
    const gt = s.indexOf(">", lt + 1);
    if (gt < 0 || gt - lt > 1024) { i = lt + 1; continue; }
    const tag = s.slice(lt, gt + 1);
    const tagLow = low.slice(lt + 1, gt).trim();
    if (tagLow.startsWith("img") && (tagLow.length === 3 || /\s|\//.test(tagLow[3]))) {
      const src = extractAttrValue(tag, "src");
      const alt = extractAttrValue(tag, "alt");
      if (src) add(src, alt, true);
      i = gt + 1;
      continue;
    }
    if (tagLow.startsWith("a") && (tagLow.length === 1 || /\s/.test(tagLow[1]))) {
      const href = extractAttrValue(tag, "href");
      if (href && nextCloseA >= 0) {
        if (nextCloseA < gt + 1) nextCloseA = low.indexOf("</a>", gt + 1);
        if (nextCloseA >= 0 && nextCloseA - gt <= 1024) {
          add(href, stripHtmlTagsLinear(s.slice(gt + 1, nextCloseA)).trim(), false);
          i = nextCloseA + 4;
          continue;
        }
      }
    }
    i = gt + 1;
  }
  // 5. Linear scan for bare http:// / https:// URLs
  i = 0;
  while (i < n) {
    const idx = low.indexOf("http", i);
    if (idx < 0) break;
    const isHttps = low.startsWith("https://", idx);
    const isHttp = !isHttps && low.startsWith("http://", idx);
    if (!isHttps && !isHttp) { i = idx + 4; continue; }
    const prev = idx > 0 ? s[idx - 1] : "";
    if (prev === "(" || prev === '"' || prev === "'" || prev === "=") { i = idx + 7; continue; }
    let end = idx + (isHttps ? 8 : 7);
    while (end < n && !/[\s<>)"']/.test(s[end])) end++;
    if (end > idx + 8) add(s.slice(idx, end), "", false);
    i = end;
  }
  return found;
}
