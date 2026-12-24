// The part of forge-stub.mjs that knows repositories and the pull requests made in them. State:
//   repos: { "o/r": { id, bare, parent, default, people } }
//   pulls: [{ repo, number, from, branch, base, title, body, draft, state, author, reviewers }]
// `people` may be asked for a review. A pull request's commit is what its branch has in the bare repository.
import { execFileSync } from "node:child_process";

/** `S`: the state. `refuse`, `only`: as in forge-stub.mjs. Each function returns undefined for what is not its own. */
export function land({ S, refuse, only }) {
  S.pulls ??= [];
  const git = (repo, ...args) => { try { return execFileSync("git", ["--git-dir", S.repos[repo].bare, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60000 }).trim(); } catch { return ""; } };
  const tip = (repo, branch) => git(repo, "rev-parse", "-q", "--verify", `refs/heads/${branch}`);
  const root = (repo) => S.repos[repo].parent ?? repo;
  const news = (p) => { const all = [p.repo, p.from].map((r) => S.repos[r].bare); return execFileSync("git", ["--git-dir", all[1], "rev-list", tip(p.from, p.branch), `^${tip(p.repo, p.base)}`], { encoding: "utf8", env: { ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: `${all[0]}/objects` } }).trim(); };
  const open = (p) => S.pulls.find((x) => x.state === "open" && x.repo === p.repo && x.from === p.from && x.branch === p.branch && x.base === p.base);
  const add = (p) => { const made = { number: S.next++, state: "open", author: S.me, reviewers: [], ...p, sha: tip(p.from, p.branch) }; S.pulls.push(made); return made; };
  const DAY = "2026-01-02T00:00:00Z";

  // ---- GitHub

  const url = (p) => `https://github.com/${p.repo}/pull/${p.number}`;
  const rest = (p) => ({ number: p.number, html_url: url(p), title: p.title, body: p.body, state: p.state === "open" ? "open" : "closed", draft: p.draft, user: { login: p.author },
    head: { ref: p.branch, sha: p.sha, repo: { full_name: p.from } }, base: { ref: p.base, repo: { full_name: p.repo } }, requested_reviewers: p.reviewers.map((login) => ({ login })) });
  const repository = (path) => S.repos[path] && {
    nameWithOwner: path, parent: S.repos[path].parent ? repository(S.repos[path].parent) : null, defaultBranchRef: { name: S.repos[path].default }, assignableUsers: { nodes: S.repos[path].people.map((login) => ({ login })) },
  };
  function github(method, path, query, body) {
    const m = /^repos\/([^/]+\/[^/]+)\/(.+)$/.exec(path), repo = m && S.repos[m[1]] ? m[1] : null;
    if (!repo) return undefined;
    const branch = /^branches\/([^/]+)$/.exec(m[2]);
    if (branch && method === "GET") return tip(repo, decodeURIComponent(branch[1])) ? { name: decodeURIComponent(branch[1]) } : refuse(404, "Branch not found");
    if (m[2] === "pulls" && method === "GET") {
      const [user, ...ref] = (query.get("head") ?? "").split(":"), branch = ref.join(":");
      return S.pulls.filter((p) => p.repo === repo && (query.get("state") === "all" || p.state === (query.get("state") ?? "open")) && (!query.get("base") || p.base === query.get("base"))
        // Without a user in it the filter is ignored.
        && (!branch || (p.from.split("/")[0] === user && p.branch === branch))).map(rest);
    }
    if (m[2] === "pulls" && method === "POST") {
      only(body, ["title", "body", "head", "head_repo", "base", "draft", "maintainer_can_modify"]);
      const bad = (field) => refuse(422, "Validation Failed", [{ resource: "PullRequest", field, code: "invalid" }]);
      if (!body.title?.trim()) refuse(422, "Validation Failed", [{ resource: "PullRequest", field: "title", code: "missing_field" }]);
      const [, owner, branch] = /^(?:([^:]+):)?(.+)$/.exec(body.head), near = Object.keys(S.repos).filter((r) => root(r) === root(repo) && (owner ? r.split("/")[0] === owner : r === repo));
      const from = near.length > 1 ? near.find((r) => r.split("/")[1] === body.head_repo) : near[0];
      if (!from || !tip(from, branch)) bad("head");
      if (!tip(repo, body.base)) bad("base");
      const p = { repo, from, branch, base: body.base, title: body.title, body: body.body ?? "", draft: Boolean(body.draft) };
      if (open(p)) refuse(422, "Validation Failed", [{ resource: "PullRequest", code: "custom", message: `A pull request already exists for ${from.split("/")[0]}:${branch}.` }]);
      if (!news(p)) refuse(422, "Validation Failed", [{ resource: "PullRequest", code: "custom", message: `No commits between ${body.base} and ${branch}` }]);
      return rest(add(p));
    }
    const ask = /^pulls\/(\d+)\/requested_reviewers$/.exec(m[2]), p = ask && S.pulls.find((x) => x.repo === repo && x.number === Number(ask[1]));
    if (p && method === "POST") {
      only(body, ["reviewers", "team_reviewers"]);
      if (body.reviewers.includes(p.author)) refuse(422, "Review cannot be requested from pull request author.");
      if (!body.reviewers.every((r) => S.repos[repo].people.includes(r))) refuse(422, `Reviews may only be requested from collaborators. One or more of the users or teams you specified is not a collaborator of the ${repo} repository.`);
      p.reviewers = [...new Set([...p.reviewers, ...body.reviewers])];
      return rest(p);
    }
    return undefined;
  }

  // ---- GitLab

  const id = (name) => [...name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 99991, 7);
  const web = (p) => `https://gitlab.com/${p.repo}/-/merge_requests/${p.number}`;
  const mr = (p) => ({ iid: p.number, web_url: web(p), title: p.title, description: p.body, state: p.state === "open" ? "opened" : p.state, draft: /^draft:/i.test(p.title), author: { username: p.author }, updated_at: DAY,
    source_branch: p.branch, target_branch: p.base, sha: p.sha, source_project_id: S.repos[p.from].id, target_project_id: S.repos[p.repo].id, reviewers: p.reviewers.map((username) => ({ id: id(username), username })) });
  function gitlab(method, path, query, body) {
    if (path === "users") return [...new Set(Object.values(S.repos).flatMap((r) => r.people))].filter((n) => n === query.get("username")).map((username) => ({ id: id(username), username }));
    const m = /^projects\/([^/]+)(?:\/(.+))?$/.exec(path), name = m && decodeURIComponent(m[1]), repo = m && Object.keys(S.repos).find((r) => r === name || String(S.repos[r].id) === name);
    if (!repo) return undefined;
    const r = S.repos[repo];
    if (!m[2] && method === "GET") return { id: r.id, path_with_namespace: repo, default_branch: r.default, ...(r.parent && { forked_from_project: { id: S.repos[r.parent].id, path_with_namespace: r.parent } }) };
    const branch = /^repository\/branches\/([^/]+)$/.exec(m[2]);
    if (branch && method === "GET") return tip(repo, decodeURIComponent(branch[1])) ? { name: decodeURIComponent(branch[1]) } : refuse(404, "404 Branch Not Found");
    if (m[2] === "members/all" && method === "GET") return [...r.people, "gone"].map((username) => ({ id: id(username), username, state: username === "gone" ? "blocked" : "active", access_level: 30 }));
    if (m[2] === "merge_requests" && method === "GET") {
      return S.pulls.filter((p) => p.repo === repo && (!query.get("state") || (query.get("state") === "opened" ? "open" : query.get("state")) === p.state)
        && (!query.get("source_branch") || p.branch === query.get("source_branch")) && (!query.get("target_branch") || p.base === query.get("target_branch"))).map(mr);
    }
    if (m[2] === "merge_requests" && method === "POST") {
      only(body, ["source_branch", "target_branch", "title", "description", "target_project_id", "reviewer_ids"], 400);
      const to = body.target_project_id ? Object.keys(S.repos).find((x) => S.repos[x].id === body.target_project_id) : repo;
      if (!to || root(to) !== root(repo)) refuse(404, "404 Project Not Found");
      const p = { repo: to, from: repo, branch: body.source_branch, base: body.target_branch, title: body.title, body: body.description ?? "", draft: /^draft:/i.test(body.title) };
      if (!tip(repo, p.branch)) refuse(400, { source_branch: ["does not exist"] });
      if (open(p)) refuse(409, [`Another open merge request already exists for this source branch: !${open(p).number}`]);
      // The free version keeps one.
      return mr(add({ ...p, reviewers: S.repos[to].people.filter((n) => (body.reviewer_ids ?? []).includes(id(n))).slice(0, 1) }));
    }
    return undefined;
  }

  // ---- what `gh pr` and `glab mr` print

  const card = (p) => ({ number: p.number, title: p.title, body: p.body, state: p.state.toUpperCase(), isDraft: p.draft, headRefName: p.branch, baseRefName: p.base, headRefOid: p.sha, author: { login: p.author }, updatedAt: DAY, url: url(p),
    reviewDecision: "", reviewRequests: p.reviewers.map((login) => ({ login })), assignees: [], labels: [], comments: [], reviews: [], files: [], commits: [], additions: 1, deletions: 0, changedFiles: 1, mergeable: "MERGEABLE", statusCheckRollup: [] });
  function listed(argv) {
    const after = (...names) => argv[argv.findIndex((a) => names.includes(a)) + 1], repo = after("--repo", "-R")?.replace(/^gitlab\.com\//, ""), hub = argv[0] === "pr";
    const state = hub ? after("--state") : argv.includes("--merged") ? "merged" : argv.includes("--closed") ? "closed" : argv.includes("--all") ? "all" : "open";
    const pick = (p) => { if (!hub) return mr(p); const c = card(p); return Object.fromEntries(after("--json").split(",").map((k) => { if (!(k in c)) throw new Error(`Unknown JSON field: "${k}"`); return [k, c[k]]; })); };
    const mine = S.pulls.filter((p) => p.repo === repo).toReversed();
    return argv[1] === "list" ? mine.filter((p) => state === "all" || p.state === state).map(pick) : pick(mine.find((p) => p.number === Number(argv[2])));
  }
  return { github, gitlab, repository, listed };
}
