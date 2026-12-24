#!/usr/bin/env node
// Makes a pull request, through gh or glab and the account the Git panel has for the repository.
// usage: node pr-cli.mjs <job.json>, which it deletes: { op, dir, bin, pr: { provider, repo, number }, … }
//   look    { head: { branch, upstream }, to, base }   what a pull request from `pr.repo` can be, and the one there already is
//   create  { head: { repo, branch }, base, title, body, draft, reviewers }   in `pr.repo`
// Prints { ok: true, … } or { ok: false, error: { kind, message } }. An answer that got lost is looked for before
// anybody hears of it: nothing here is done twice.
import fs from "node:fs";
import { connect, readJson, sleep, Trouble } from "./forge-api.mjs";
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
  // A branch that was made from origin/main follows it. That is where it began, not where it goes.
  const goes = upstream && upstream !== base && upstream !== from.defaultBranch ? upstream : branch;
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

const ops = { look, create };
let out;
try { out = { ok: true, ...await ops[job.op]() }; } catch (e) { out = { ok: false, error: { kind: e.kind ?? "broken", message: e.message } }; }
process.stdout.write(JSON.stringify(out));
