#!/usr/bin/env node
// Makes a pull request and brings it home, through gh or glab and the account the Git panel has for the repository.
// usage: node pr-cli.mjs <job.json>, which it deletes: { op, dir, bin, pr: { provider, repo, number }, … }
//   look    { head: { branch, upstream }, to, base }   what a pull request from `pr.repo` can be, and the one there already is
//   create  { head: { repo, branch }, base, title, body, draft, reviewers }   in `pr.repo`
//   state   what can be done with it now: see state()
//   merge   { sha, later, method, deleteBranch }   only the commit `sha`; `later`: the server does it when it is allowed
//   stop    no automatic merge any more
//   revert  a pull request that takes a merged one back
//   rerun   { sha }   its failed checks
// Prints { ok: true, … } or { ok: false, error: { kind, message } }. An answer that got lost is looked for before
// anybody hears of it: nothing here is done twice.
import fs from "node:fs";
import { connect, readJson, sleep, Trouble } from "./forge-api.mjs";
import { isOwnPlace } from "./git.js";
import { splitRepo } from "./review-core.js";

const job = readJson(process.argv[2]);
fs.rmSync(process.argv[2], { force: true });
const { provider, repo } = job.pr;
const { gitlab, NAME, at, project, api, graphql } = connect({ dir: job.dir, bin: job.bin, provider, repo });
const KIND = gitlab ? "MR" : "PR", q = encodeURIComponent;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

// A repository of this server, named as forge-core.js does.
const spec = (path) => (path.split("/").length === 2 && at.host === (gitlab ? "gitlab.com" : "github.com") ? path : `${at.host}/${path}`);
const here = (name) => {
  const other = splitRepo(provider, name);
  if (other.host !== at.host) throw new Trouble("refused", `${name} 不在 ${at.host} 上，不能跨服务器建 ${KIND}`);
  return other.path;
};

// ---- a new pull request

const REPOSITORY = `query Repository($owner: String!, $name: String!) {
  viewer { login }
  repository(owner: $owner, name: $name) { nameWithOwner parent { nameWithOwner } defaultBranchRef { name } assignableUsers(first: 100) { nodes { login } } }
}`;
// { path, parent, defaultBranch, id, people }: `people` can be asked for a review. Null: the server did not say who.
async function repository(path) {
  const about = spec(path), get = (where) => api("GET", where, null, about);
  if (gitlab) {
    const [p, me, people] = await Promise.all([get(project(path)), get("user"),
      get(`${project(path)}/members/all?per_page=100`).then((all) => all.filter((m) => m.state === "active").map((m) => m.username), () => null)]);
    return { path: p.path_with_namespace, parent: p.forked_from_project?.path_with_namespace ?? null, defaultBranch: p.default_branch, id: p.id, people: people?.filter((name) => name !== me.username) ?? null };
  }
  const [owner, name] = path.split("/"), { viewer, repository: r } = await graphql(REPOSITORY, { owner, name }, about);
  return { path: r.nameWithOwner, parent: r.parent?.nameWithOwner ?? null, defaultBranch: r.defaultBranchRef?.name ?? "", people: r.assignableUsers.nodes.map((u) => u.login).filter((login) => login !== viewer.login) };
}

const shown = (p, path) => ({ number: p.iid ?? p.number, url: p.web_url ?? p.html_url, title: p.title, repo: spec(path) });

// The open one from `branch` of the repository `from` into `base` of `to`, or null.
async function openOne({ from, branch, to, base }) {
  const about = spec(to);
  if (gitlab) {
    const list = await api("GET", `${project(to)}/merge_requests?state=opened&source_branch=${q(branch)}&target_branch=${q(base)}&per_page=100`, null, about);
    if (!list.length) return null;
    const source = same(from, to) ? null : (await api("GET", project(from), null, spec(from))).id;
    return list.find((m) => m.source_project_id === (source ?? m.target_project_id)) ?? null;
  }
  // The filter knows the owner of the branch, and not which of the owner's repositories it is in.
  const list = await api("GET", `${project(to)}/pulls?state=open&head=${q(`${from.split("/")[0]}:${branch}`)}&base=${q(base)}&per_page=100`, null, about);
  return list.find((p) => same(p.head.repo?.full_name ?? "", from)) ?? null;
}

async function look() {
  const from = await repository(at.path), target = job.to ? here(job.to) : from.parent ?? from.path;
  const to = same(target, from.path) ? from : await repository(target);
  const base = job.base || to.defaultBranch, { branch, upstream } = job.head;
  if (base !== to.defaultBranch) {
    await api("GET", `${project(to.path)}/${gitlab ? "repository/" : ""}branches/${q(base)}`, null, spec(to.path)).catch((e) => { throw e.status === 404 ? new Trouble("refused", `${spec(to.path)} 没有分支 ${base}，改一下目标分支`) : e; });
  }
  const goes = upstream && upstream !== base && upstream !== from.defaultBranch && isOwnPlace(branch, upstream) ? upstream : branch;
  const there = await openOne({ from: from.path, branch: goes, to: to.path, base });
  return { head: spec(from.path), parent: from.parent && spec(from.parent), to: spec(to.path), base, defaultBranch: to.defaultBranch, branch: goes, people: to.people, existing: there && shown(there, to.path) };
}

async function create() {
  const from = here(job.head.repo), to = at.path, branch = job.head.branch, base = job.base;
  if (same(from, to) && branch === base) throw new Trouble("refused", `源分支和目标分支都是 ${base}，不能建 ${KIND}`);
  const find = () => openOne({ from, branch, to, base });
  const before = await find();
  if (before) return { ...shown(before, to), existed: true };
  const title = gitlab && job.draft && !/^\s*[[(]?draft/i.test(job.title) ? `Draft: ${job.title}` : job.title;
  const reviewers = job.reviewers ?? [];
  let made;
  try {
    if (gitlab) {
      const people = await Promise.all(reviewers.map((name) => api("GET", `users?username=${q(name)}`).then((found) => found[0]?.id, () => null)));
      made = await api("POST", `${project(from)}/merge_requests`, {
        source_branch: branch, target_branch: base, title, description: job.body,
        ...(!same(from, to) && { target_project_id: (await repository(to)).id }), ...(people.some(Boolean) && { reviewer_ids: people.filter(Boolean) }),
      });
    } else {
      const [owner, name] = from.split("/"), other = !same(from, to);
      made = await api("POST", `${project(to)}/pulls`, {
        title, body: job.body, base, draft: Boolean(job.draft), head: other ? `${owner}:${branch}` : branch,
        // Two repositories of one owner: its name alone does not say which.
        ...(other && same(owner, to.split("/")[0]) && { head_repo: name }),
      });
    }
  } catch (e) {
    // No answer, or "there is one already": then it is there.
    for (const wait of e.kind === "unknown" ? [1500, 3000] : [409, 422].includes(e.status) ? [0] : []) {
      await sleep(wait);
      made = await find().catch(() => null);
      if (made) break;
    }
    if (!made && e.kind === "unknown") throw new Trouble("unknown", `没有收到 ${NAME} 的回应，还不知道有没有建好。再点一次会先查，不会建出第二个`);
    if (!made) throw e;
    if (e.kind !== "unknown" || made.title !== title) return { ...shown(made, to), existed: true };
  }
  return { ...shown(made, to), existed: false, warning: reviewers.length ? await asked(made, reviewers) : null };
}

// The pull request is there: whoever could not be asked for a review is only said.
async function asked(made, reviewers) {
  let has = (made.reviewers ?? []).map((r) => r.username), why = "对方可能不是成员，免费版的 GitLab 也只留一个评审人";
  if (!gitlab) {
    try { has = (await api("POST", `${project(at.path)}/pulls/${made.number}/requested_reviewers`, { reviewers })).requested_reviewers.map((r) => r.login); why = "对方可能不能看这个仓库"; }
    catch (e) { has = []; why = e.message; }
  }
  const missing = reviewers.filter((name) => !has.some((x) => same(x, name)));
  return missing.length ? `没能请到 ${missing.map((m) => `@${m}`).join("、")}：${why}` : null;
}

// ---- one that is there: merging it

const number = Number(job.pr.number), pull = `${project(at.path)}/${gitlab ? "merge_requests" : "pulls"}/${number}`;
const short = (sha) => String(sha).slice(0, 7);
const IDS = "$owner: String!, $name: String!, $number: Int!";
const LANDING = `query Landing(${IDS}) {
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed viewerPermission viewerDefaultMergeMethod defaultBranchRef { name }
    pullRequest(number: $number) {
      id state title isDraft headRefOid headRefName baseRefName isCrossRepository mergeable mergeStateStatus viewerCanEnableAutoMerge autoMergeRequest { enabledBy { login } }
    }
  }
}`;
const QUEUE = `query Queue(${IDS}) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { isMergeQueueEnabled isInMergeQueue } } }`;

async function githubState() {
  const [owner, name] = at.path.split("/"), which = { owner, name, number };
  // An older server has no queue, and does not know the question.
  const [{ repository: r }, line] = await Promise.all([graphql(LANDING, which), graphql(QUEUE, which).then((d) => d.repository.pullRequest, () => null)]);
  const p = r.pullRequest, to = p.baseRefName, how = p.mergeStateStatus, may = ["ADMIN", "MAINTAIN", "WRITE"].includes(r.viewerPermission);
  const conflict = p.mergeable === "CONFLICTING" || how === "DIRTY", fit = p.state === "OPEN" && may && !p.isDraft && !conflict, waits = ["BLOCKED", "BEHIND"].includes(how);
  const queue = Boolean(line?.isMergeQueueEnabled), queued = Boolean(line?.isInMergeQueue);
  return {
    id: p.id, state: p.state.toLowerCase(), title: p.title, head: p.headRefOid, from: p.headRefName, to, checking: how === "UNKNOWN" || p.mergeable === "UNKNOWN",
    methods: [r.mergeCommitAllowed && { id: "merge", label: "Merge commit" }, r.squashMergeAllowed && { id: "squash", label: "Squash" }, r.rebaseMergeAllowed && { id: "rebase", label: "Rebase" }].filter(Boolean),
    method: r.viewerDefaultMergeMethod?.toLowerCase() ?? "", deletable: !p.isCrossRepository && p.headRefName !== r.defaultBranchRef?.name,
    queue, queued, by: p.autoMergeRequest ? p.autoMergeRequest.enabledBy?.login ?? "" : null,
    now: fit && !queue && ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(how), later: fit && !queued && (queue || (waits && r.autoMergeAllowed && p.viewerCanEnableAutoMerge)),
    why: [
      !may && `这个账号对 ${spec(at.path)} 没有写权限，不能合并`,
      p.isDraft && "还是 Draft：先点「标为 Ready」",
      conflict && `和 ${to} 有冲突，先解决`,
      how === "BEHIND" && `落后于 ${to}：先点「更新分支」，自动合并不会替你更新`,
      how === "BLOCKED" && !p.isDraft && `${to} 要求的检查或评审还没有完成`,
      how === "UNSTABLE" && `有检查没通过或还在跑。${to} 不要求它们通过，所以 GitHub 不会等：合并就是现在合并`,
      waits && !queue && !r.autoMergeAllowed && "这个仓库没有打开自动合并。管理员可以打开：Settings → General → Allow auto-merge",
      waits && !queue && r.autoMergeAllowed && may && !p.viewerCanEnableAutoMerge && "GitHub 现在不让这个账号打开自动合并",
    ],
  };
}

const ACTIVE = ["created", "waiting_for_resource", "preparing", "pending", "running", "scheduled"];
const GITLAB_WHY = {
  ci_still_running: () => "流水线还在跑", ci_must_pass: () => "流水线要先通过", not_approved: () => "还没有足够的批准", discussions_not_resolved: () => "还有没解决的讨论",
  requested_changes: () => "有人要求修改", draft_status: () => "还是 Draft：先点「标为 Ready」", conflict: (to) => `和 ${to} 有冲突，先解决`, need_rebase: (to) => `落后于 ${to}：先点「Rebase」`,
  merge_request_blocked: () => "被另一个 MR 挡着，先合并那一个",
};
async function gitlabState() {
  const [m, p] = await Promise.all([api("GET", pull), api("GET", project(at.path))]), to = m.target_branch;
  // Before 15.6 there was only merge_status.
  const how = m.detailed_merge_status ?? { can_be_merged: "mergeable", cannot_be_merged: "conflict" }[m.merge_status] ?? "checking";
  const may = m.user?.can_merge !== false, checking = ["checking", "unchecked", "preparing", "approvals_syncing"].includes(how), fit = m.state === "opened" && may;
  const label = { merge: "Merge commit", rebase_merge: "Merge commit（半线性）", ff: "Fast-forward" }[p.merge_method] ?? "Merge";
  return {
    state: m.state === "opened" ? "open" : m.state, title: m.title, head: m.sha, from: m.source_branch, to, checking,
    methods: [p.squash_option !== "always" && { id: "merge", label }, p.squash_option !== "never" && { id: "squash", label: "Squash" }].filter(Boolean),
    method: m.squash ? "squash" : "merge", deletable: m.source_project_id === m.target_project_id && m.source_branch !== p.default_branch,
    queue: false, queued: false, by: m.merge_when_pipeline_succeeds ? m.merge_user?.username ?? "" : null,
    now: fit && how === "mergeable",
    later: fit && ((how === "mergeable" && ACTIVE.includes(m.head_pipeline?.status)) || ["ci_still_running", "ci_must_pass", "not_approved", "discussions_not_resolved", "requested_changes"].includes(how)),
    why: [!may && `这个账号没有权限合并到 ${to}`, m.state === "opened" && how !== "mergeable" && !checking && (GITLAB_WHY[how]?.(to) ?? `GitLab 还不让合并（${how}），网页上有原因`)],
    merged: m.merge_commit_sha ?? m.squash_commit_sha, pipeline: m.head_pipeline,
  };
}
const stateNow = async () => { const s = await (gitlab ? gitlabState() : githubState()); return { ...s, why: s.why.filter(Boolean) }; };

// { state, head, from, to, methods, now, later, why, … }. `now`: it can be merged at once. `later`: the server can be told to
// merge it when it may. `by`: who told it so already, null for nobody. `why`: what stands in the way, in words.
async function state() {
  for (let left = 3; ; left--) {
    const s = await stateNow();
    // The server begins to work this out when it is asked.
    if (!s.checking || s.state !== "open") return s;
    if (!left) return { ...s, now: false, later: false, why: [...s.why, `${NAME} 还在算能不能合并，过几秒再查一次`] };
    await sleep(1500);
  }
}

const ENABLE = `mutation Enable($id: ID!, $sha: GitObjectID!, $method: PullRequestMergeMethod) {
  enablePullRequestAutoMerge(input: { pullRequestId: $id, expectedHeadOid: $sha, mergeMethod: $method }) { clientMutationId }
}`;
const moved = (sha, now) => new Trouble("moved", `你看过的是 ${short(sha)}${now ? `，现在是 ${short(now)}` : ""}：有新的提交，没有合并。刷新看过再合并`);
const outcome = (s) => (s.state === "merged" ? "merged" : s.queued ? "queued" : s.by !== null ? "auto" : "open");

// { outcome: "merged" | "queued" | "auto" | "open", warning }: what became of it, as the server tells it.
async function merge() {
  const { sha, later, method } = job, before = await stateNow();
  if (before.state === "merged") return { outcome: "merged", already: true };
  if (before.head !== sha) throw moved(sha, before.head);
  const remove = Boolean(job.deleteBranch && before.deletable);
  let said = null, lost = null;
  try {
    if (gitlab) {
      said = await api("PUT", `${pull}/merge`, { sha, squash: method === "squash", should_remove_source_branch: remove,
        // The second name is for servers before 17.11.
        ...(later && { auto_merge: true, merge_when_pipeline_succeeds: true }) });
    } else if (later) await graphql(ENABLE, { id: before.id, sha, method: before.queue ? null : method.toUpperCase() });
    else said = await api("PUT", `${pull}/merge`, { sha, merge_method: method });
  } catch (e) {
    if (e.status === 409 || /expected head sha/i.test(e.message)) throw moved(sha);
    if (gitlab && e.status === 401) throw new Trouble("refused", `这个账号没有权限合并到 ${before.to}`);
    if (/(clean|unstable) status/i.test(e.message)) throw new Trouble("refused", "现在没有什么要等的，GitHub 不接受自动合并。再点一次 Merge…，可以直接合并");
    if (gitlab && e.status === 405) throw new Trouble("refused", later ? `GitLab 没有答应自动合并：现在没有它能等的流水线，或这个版本不支持。${before.why.join("；")}` : `GitLab 说现在不能合并。${before.why.join("；")}`);
    if (e.kind !== "unknown") throw e;
    lost = e;
  }
  let what = said?.merged === true || said?.state === "merged" ? "merged" : "open", now = before;
  for (const wait of what === "merged" ? [] : [0, 1500, 3000]) {
    await sleep(wait);
    now = await stateNow().catch(() => null) ?? now;
    what = outcome(now);
    if (what !== "open") break;
  }
  if (what === "open" && lost) throw new Trouble("unknown", `没有收到 ${NAME} 的回应，最后一次查到的是还没有合并。先刷新，再决定要不要再点`);
  return { outcome: what, warning: what === "merged" && remove && !gitlab ? await dropBranch(before.from, sha) : what === "open" ? now.why.join("；") || null : null };
}

// Only while it is what was merged: a later push stays.
async function dropBranch(name, sha) {
  const ref = `heads/${name.split("/").map(q).join("/")}`;
  try {
    const there = await api("GET", `${project(at.path)}/git/ref/${ref}`);
    if (there.object.sha !== sha) return `源分支 ${name} 上又有新的提交，没有删`;
    await api("DELETE", `${project(at.path)}/git/refs/${ref}`);
    return null;
  } catch (e) { return e.status === 404 || /does not exist/i.test(e.message) ? null : `没有删掉源分支 ${name}：${e.message}`; }
}

async function stop() {
  const before = await stateNow();
  let trouble = null;
  if (before.by !== null) {
    try {
      if (!gitlab) await graphql("mutation Disable($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }", { id: before.id });
      // The first is new in 19.5. The second answers 201 also when it did nothing.
      else await api("POST", `${pull}/cancel_auto_merge`).catch((e) => { if (e.status !== 404) throw e; return api("POST", `${pull}/cancel_merge_when_pipeline_succeeds`); });
    } catch (e) { trouble = e; }
  }
  const now = await stateNow();
  if (now.by !== null && now.state === "open") throw trouble ?? new Trouble("refused", `${NAME} 没有取消自动合并`);
  return { outcome: outcome(now) };
}

// ---- taking a merged one back: always a new pull request, never a push to its target

async function revert() {
  const s = await stateNow(), here = at.path;
  if (s.state !== "merged") throw new Trouble("refused", `这个 ${KIND} 还没有合并，没有什么可以撤回`);
  if (gitlab) return revertGitlab(s);
  const find = () => openOne({ from: here, branch: `revert-${number}-${s.from}`, to: here, base: s.to }), before = await find();
  if (before) return { ...shown(before, here), existed: true };
  try {
    const made = (await graphql("mutation Revert($id: ID!) { revertPullRequest(input: { pullRequestId: $id }) { revertPullRequest { number url title } } }", { id: s.id })).revertPullRequest.revertPullRequest;
    return { number: made.number, url: made.url, title: made.title, repo: spec(here), existed: false };
  } catch (e) {
    if (e.kind !== "unknown") throw new Trouble(e.kind, `没有建成撤回的 PR：${e.message}`);
    return { ...await lookAgain(find, "撤回的 PR"), existed: false };
  }
}

async function lookAgain(find, what) {
  for (const wait of [1500, 3000]) {
    await sleep(wait);
    const made = await find().catch(() => null);
    if (made) return shown(made, at.path);
  }
  throw new Trouble("unknown", `没有收到 ${NAME} 的回应，还不知道有没有建好${what}。再点一次会先查，不会建出第二个`);
}

// GitLab has no single call for it: a branch from the target, the revert on it, a merge request.
async function revertGitlab(s) {
  let sha = s.merged;
  if (!sha) {
    const commits = await api("GET", `${pull}/commits?per_page=2`);
    if (commits.length !== 1) throw new Trouble("refused", "这个 MR 是快进合并的，有好几个提交，GitLab 没有能一次撤回的提交。在本地用 git revert 撤回");
    sha = s.head;
  }
  const here = at.path, branch = `revert-${number}-${sha.slice(0, 8)}`, at_ = `${project(here)}/repository`, name = q(branch);
  const find = () => openOne({ from: here, branch, to: here, base: s.to }), before = await find();
  if (before) return { ...shown(before, here), existed: true };
  const tip = () => api("GET", `${at_}/branches/${name}`).catch((e) => { if (e.status === 404) return null; throw e; });
  // Whether the branch has anything that its target has not. What its last commit is called says nothing: the target can end in a revert too.
  const done = async () => (await api("GET", `${at_}/compare?from=${q(s.to)}&to=${name}`)).commits.length > 0;
  // A try that broke off can have left it.
  const left = await tip();
  if (!left) await api("POST", `${at_}/branches?branch=${name}&ref=${q(s.to)}`).catch(async (e) => (e.kind === "unknown" && await tip()) || Promise.reject(e));
  if (!left || !await done()) {
    try { await api("POST", `${at_}/commits/${sha}/revert`, { branch }); } catch (e) {
      if (e.kind !== "unknown" || !await done()) {
        if (e.kind !== "unknown") await api("DELETE", `${at_}/branches/${name}`).catch(() => {});
        if (e.status === 404) throw new Trouble("refused", "这个 GitLab 没有撤回的接口。去网页上撤回，或在本地用 git revert");
        if (e.kind === "refused" && ![401, 403].includes(e.status)) throw new Trouble("refused", `不能自动撤回：${s.to} 后来改过同样的地方，或已经撤回过了。（${e.message}）`);
        throw e;
      }
    }
  }
  try {
    const made = await api("POST", `${project(here)}/merge_requests`, { source_branch: branch, target_branch: s.to, title: `Revert "${s.title}"`, description: `This reverts merge request !${number}`, remove_source_branch: true });
    return { ...shown(made, here), existed: false };
  } catch (e) {
    if (e.kind !== "unknown") throw new Trouble(e.kind, `撤回的分支 ${branch} 建好了，但没有建成 MR：${e.message}`);
    return { ...await lookAgain(find, "撤回的 MR"), existed: false };
  }
}

// ---- its failed checks

// { again: [name], left: [why] }
async function rerun() {
  if (gitlab) {
    const { pipeline: p } = await stateNow();
    if (!p) throw new Trouble("refused", "这个 MR 没有流水线");
    if (!["failed", "canceled"].includes(p.status)) throw new Trouble("refused", `流水线 #${p.id} 现在是 ${p.status}，没有失败的任务可以重跑`);
    await api("POST", `projects/${p.project_id ?? q(at.path)}/pipelines/${p.id}/retry`);
    return { again: [`流水线 #${p.id}`], left: [] };
  }
  const { workflow_runs: runs } = await api("GET", `${project(at.path)}/actions/runs?head_sha=${q(job.sha)}&per_page=100`), last = new Map();
  for (const r of runs) { const key = `${r.workflow_id} ${r.event}`; if (!(last.get(key)?.id > r.id)) last.set(key, r); }
  const failed = [...last.values()].filter((r) => ["failure", "timed_out", "cancelled"].includes(r.conclusion)), again = [], left = [];
  if (!failed.length) throw new Trouble("refused", "没有能重跑的：失败的检查不是 GitHub Actions 跑的，或已经在重跑。去它自己的页面重跑");
  for (const r of failed) {
    try { await api("POST", `${project(at.path)}/actions/runs/${r.id}/rerun-failed-jobs`); again.push(r.name); } catch (e) { left.push(`${r.name}：${e.message}`); }
  }
  if (!again.length) throw new Trouble("refused", left.join("；"));
  return { again, left };
}

const ops = { look, create, state, merge, stop, revert, rerun };
let out;
try { out = { ok: true, ...await ops[job.op]() }; } catch (e) { out = { ok: false, error: { kind: e.kind ?? "broken", message: e.message } }; }
process.stdout.write(JSON.stringify(out));
