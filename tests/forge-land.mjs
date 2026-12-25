// The part of forge-stub.mjs that knows repositories and the pull requests made in them. State:
//   repos: { "o/r": { id, bare, parent, default, people, may, auto, queue, methods, needs, off } }
//   pulls: [{ repo, number, from, branch, base, title, body, draft, state, author, reviewers, checks }]
// `people` may be asked for a review. A pull request's commit is what its branch has in the bare repository. What the
// repository allows: `may` (GitHub's viewerPermission), `auto`, `queue`, `methods`. `needs`: checks have to pass first.
// checks: { name, state: "running" | "pass" | "fail", id, app }. `off`: calls that this server does not have. Once a pull
// request with automatic merge has all it needs, the next call finds it merged, as on the real ones.
import { execFileSync } from "node:child_process";

/** `S`: the state. `refuse`, `only`: as in forge-stub.mjs. Each function returns undefined for what is not its own. */
export function land({ S, refuse, only }) {
  S.pulls ??= [];
  const objects = () => Object.values(S.repos).map((r) => `${r.bare}/objects`).join(":"), who = { GIT_AUTHOR_NAME: "s", GIT_AUTHOR_EMAIL: "s@example.com", GIT_COMMITTER_NAME: "s", GIT_COMMITTER_EMAIL: "s@example.com" };
  const git = (repo, ...args) => { try { return execFileSync("git", ["--git-dir", S.repos[repo].bare, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60000, env: { ...process.env, ...who, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects() } }).trim(); } catch { return ""; } };
  const tip = (repo, branch) => git(repo, "rev-parse", "-q", "--verify", `refs/heads/${branch}`);
  const root = (repo) => S.repos[repo].parent ?? repo;
  const news = (p) => { const all = [p.repo, p.from].map((r) => S.repos[r].bare); return execFileSync("git", ["--git-dir", all[1], "rev-list", tip(p.from, p.branch), `^${tip(p.repo, p.base)}`], { encoding: "utf8", env: { ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: `${all[0]}/objects` } }).trim(); };
  const open = (p) => S.pulls.find((x) => x.state === "open" && x.repo === p.repo && x.from === p.from && x.branch === p.branch && x.base === p.base);
  const add = (p) => { const made = { number: S.next++, state: "open", author: S.me, reviewers: [], ...p, sha: tip(p.from, p.branch) }; S.pulls.push(made); return made; };
  const DAY = "2026-01-02T00:00:00Z";

  // ---- merging, for both

  const checksOf = (p) => p.checks ?? [], rules = (p) => ({ may: "WRITE", auto: true, queue: false, methods: ["merge", "squash", "rebase"], needs: true, off: [], ...S.repos[p.repo] });
  const clash = (p) => !git(p.repo, "merge-tree", "--write-tree", tip(p.repo, p.base), p.sha);
  const waits = (p) => rules(p).needs && checksOf(p).some((c) => c.state !== "pass");
  function done(p, how) {
    const into = tip(p.repo, p.base), tree = git(p.repo, "merge-tree", "--write-tree", into, p.sha).split("\n")[0];
    const message = how === "merge" ? `Merge pull request #${p.number}` : `${p.title} (#${p.number})`;
    p.merged = git(p.repo, "commit-tree", tree, "-p", into, ...(how === "merge" ? ["-p", p.sha] : []), "-m", message);
    git(p.repo, "update-ref", `refs/heads/${p.base}`, p.merged);
    Object.assign(p, { state: "merged", how, auto: null, queued: false });
    if (p.drop) git(p.from, "update-ref", "-d", `refs/heads/${p.branch}`);
  }
  // The branch as it is now, and what the server did by itself meanwhile.
  for (const p of S.pulls.filter((x) => x.state === "open")) {
    p.sha = tip(p.from, p.branch) || p.sha;
    if (p.auto && !p.draft && !waits(p) && !clash(p)) { if (rules(p).queue) Object.assign(p, { auto: null, queued: true }); else done(p, p.auto.how); }
  }
  const taken = (p, branch, title) => { // a branch that takes it back
    const on = tip(p.repo, branch) || tip(p.repo, p.base), tree = git(p.repo, "merge-tree", "--write-tree", `--merge-base=${p.merged}`, on, `${p.merged}^1`);
    if (!tree) return ""; // the same lines were changed since
    const back = git(p.repo, "commit-tree", tree, "-p", on, "-m", `Revert "${p.title}"\n\nThis reverts commit ${p.merged}.`);
    git(p.repo, "update-ref", `refs/heads/${branch}`, back);
    return back;
  };

  // ---- GitHub

  const url = (p) => `https://github.com/${p.repo}/pull/${p.number}`;
  const rest = (p) => ({ number: p.number, html_url: url(p), title: p.title, body: p.body, state: p.state === "open" ? "open" : "closed", draft: p.draft, user: { login: p.author },
    head: { ref: p.branch, sha: p.sha, repo: { full_name: p.from } }, base: { ref: p.base, repo: { full_name: p.repo } }, requested_reviewers: p.reviewers.map((login) => ({ login })) });
  const status = (p) => (p.draft ? "DRAFT" : clash(p) ? "DIRTY" : waits(p) ? "BLOCKED" : checksOf(p).some((c) => c.state !== "pass") ? "UNSTABLE" : "CLEAN");
  const pull = (p) => ({
    id: `PR_${p.number}`, number: p.number, state: p.state.toUpperCase(), title: p.title, url: url(p), isDraft: p.draft, headRefOid: p.sha, headRefName: p.branch, baseRefName: p.base, isCrossRepository: p.repo !== p.from,
    mergeable: clash(p) ? "CONFLICTING" : "MERGEABLE", mergeStateStatus: status(p), viewerCanEnableAutoMerge: rules(p).auto && status(p) === "BLOCKED", autoMergeRequest: p.auto ? { mergeMethod: p.auto.how.toUpperCase(), enabledBy: { login: p.auto.by } } : null,
    isInMergeQueue: Boolean(p.queued), isMergeQueueEnabled: rules(p).queue,
  });
  const mutations = (fail) => {
    const of = (input, keys) => {
      for (const k of Object.keys(input)) if (!keys.includes(k)) fail(`InputObject doesn't accept argument '${k}'`);
      const p = S.pulls.find((x) => `PR_${x.number}` === input.pullRequestId) ?? fail("Could not resolve to a node", "NOT_FOUND");
      if (!["WRITE", "MAINTAIN", "ADMIN"].includes(rules(p).may)) fail("Resource not accessible by personal access token", "FORBIDDEN");
      return p;
    };
    return {
      enablePullRequestAutoMerge: ({ input }) => {
        const p = of(input, ["pullRequestId", "mergeMethod", "expectedHeadOid"]), r = rules(p);
        if (input.expectedHeadOid && p.sha !== input.expectedHeadOid) fail("Head sha didn't match expected head sha", "UNPROCESSABLE");
        if (!r.queue && !r.auto) fail("Pull request Auto merge is not allowed for this repository", "UNPROCESSABLE");
        if (!r.queue && status(p) !== "BLOCKED") fail(`Pull request is in ${status(p).toLowerCase()} status`, "UNPROCESSABLE");
        if (!r.queue && !r.methods.includes((input.mergeMethod ?? "MERGE").toLowerCase())) fail("Merge method is not allowed on this repository", "UNPROCESSABLE");
        if (r.queue && !waits(p)) p.queued = true; else p.auto = { how: (input.mergeMethod ?? "MERGE").toLowerCase(), by: S.me };
        return { pullRequest: pull(p) };
      },
      disablePullRequestAutoMerge: ({ input }) => { const p = of(input, ["pullRequestId"]); if (!p.auto) fail("Can't disable auto-merge for this pull request."); p.auto = null; return { pullRequest: pull(p) }; },
      revertPullRequest: ({ input }) => {
        const p = of(input, ["pullRequestId", "title", "body", "draft"]), branch = `revert-${p.number}-${p.branch}`;
        if (p.state !== "merged") fail("Pull request is not merged");
        if (!taken(p, branch)) fail("Failed to revert pull request.", "UNPROCESSABLE");
        return { pullRequest: pull(p), revertPullRequest: pull(add({ repo: p.repo, from: p.repo, branch, base: p.base, title: `Revert "${p.title}"`, body: `Reverts ${p.repo}#${p.number}`, draft: false })) };
      },
    };
  };
  const repository = (path, fail) => S.repos[path] && {
    ...(({ may, auto, methods }) => ({ viewerPermission: may, autoMergeAllowed: auto, mergeCommitAllowed: methods.includes("merge"), squashMergeAllowed: methods.includes("squash"), rebaseMergeAllowed: methods.includes("rebase"), viewerDefaultMergeMethod: methods[0].toUpperCase() }))(rules({ repo: path })),
    pullRequest: ({ number }) => { const p = S.pulls.find((x) => x.repo === path && x.number === number); return p ? pull(p) : fail("Could not resolve to a PullRequest", "NOT_FOUND"); },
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
    const at = /^pulls\/(\d+)\/merge$/.exec(m[2]), one = at && S.pulls.find((x) => x.repo === repo && x.number === Number(at[1]));
    if (one && method === "PUT") {
      only(body, ["sha", "merge_method", "commit_title", "commit_message"]);
      if (!["WRITE", "MAINTAIN", "ADMIN"].includes(rules(one).may)) refuse(403, "Resource not accessible by personal access token");
      if (one.state !== "open" || !["CLEAN", "UNSTABLE"].includes(status(one)) || rules(one).queue) refuse(405, "Pull Request is not mergeable");
      // It may be left out, and then whatever is there is merged. The same on GitLab.
      if (body.sha && body.sha !== one.sha) refuse(409, "Head branch was modified. Review and try the merge again.");
      if (!rules(one).methods.includes(body.merge_method ?? "merge")) refuse(405, "Merge commits are not allowed on this repository.");
      done(one, body.merge_method ?? "merge");
      return { sha: one.merged, merged: true, message: "Pull Request successfully merged" };
    }
    const ref = /^git\/(refs?)\/heads\/(.+)$/.exec(m[2]), name = ref && decodeURIComponent(ref[2]);
    if (ref && method === "GET" && ref[1] === "ref") return tip(repo, name) ? { ref: `refs/heads/${name}`, object: { type: "commit", sha: tip(repo, name) } } : refuse(404, "Not Found");
    if (ref && method === "DELETE" && ref[1] === "refs") { if (!tip(repo, name)) refuse(422, "Reference does not exist"); git(repo, "update-ref", "-d", `refs/heads/${name}`); return null; }
    if (m[2] === "actions/runs" && method === "GET") {
      const of = S.pulls.filter((p) => p.repo === repo && p.sha === query.get("head_sha")).flatMap((p) => checksOf(p).filter((c) => c.app !== "other"));
      // The runs before the last one of the same workflow are listed too.
      const runs = of.flatMap((c) => [{ id: c.id, state: c.state }, { id: c.id - 1000, state: "fail" }].map((r) => ({ id: r.id, workflow_id: c.id % 1000, name: c.name, event: "pull_request", status: r.state === "running" ? "in_progress" : "completed", conclusion: { pass: "success", fail: "failure" }[r.state] ?? null })));
      return { total_count: runs.length, workflow_runs: runs };
    }
    const run = /^actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(m[2]), check = run && S.pulls.flatMap(checksOf).find((c) => c.id === Number(run[1]));
    if (run && method === "POST") { if (check?.state !== "fail" || check.old) refuse(403, check?.old ? "Unable to retry this workflow run because it was created over a month ago" : "This workflow run cannot be retried"); check.state = "running"; return {}; }
    return undefined;
  }

  // ---- GitLab

  const id = (name) => [...name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 99991, 7);
  const web = (p) => `https://gitlab.com/${p.repo}/-/merge_requests/${p.number}`;
  const mr = (p) => ({ iid: p.number, web_url: web(p), title: p.title, description: p.body, state: p.state === "open" ? "opened" : p.state, draft: /^draft:/i.test(p.title), author: { username: p.author }, updated_at: DAY,
    ...lab(p), source_branch: p.branch, target_branch: p.base, sha: p.sha, source_project_id: S.repos[p.from].id, target_project_id: S.repos[p.repo].id, reviewers: p.reviewers.map((username) => ({ id: id(username), username })) });
  // The pipeline is all of the checks.
  const pipe = (p) => { const all = checksOf(p); return !all.length ? null : { id: all[0].id, project_id: S.repos[p.from].id, status: all.some((c) => c.state === "running") ? "running" : all.some((c) => c.state === "fail") ? "failed" : "success", web_url: `${web(p)}/pipelines` }; };
  const lab = (p) => ({
    detailed_merge_status: p.state !== "open" ? "not_open" : clash(p) ? "conflict" : /^draft:/i.test(p.title) ? "draft_status" : waits(p) ? (pipe(p).status === "running" ? "ci_still_running" : "ci_must_pass") : "mergeable",
    head_pipeline: pipe(p), merge_when_pipeline_succeeds: Boolean(p.auto), merge_user: p.auto ? { username: p.auto.by } : null, user: { can_merge: ["WRITE", "MAINTAIN", "ADMIN"].includes(rules(p).may) }, squash: false,
    merge_commit_sha: p.how === "merge" ? p.merged : null, squash_commit_sha: p.how === "squash" ? p.merged : null,
  });
  function gitlab(method, path, query, body) {
    if (path === "users") return [...new Set(Object.values(S.repos).flatMap((r) => r.people))].filter((n) => n === query.get("username")).map((username) => ({ id: id(username), username }));
    const m = /^projects\/([^/]+)(?:\/(.+))?$/.exec(path), name = m && decodeURIComponent(m[1]), repo = m && Object.keys(S.repos).find((r) => r === name || String(S.repos[r].id) === name);
    if (!repo) return undefined;
    const r = S.repos[repo];
    if (!m[2] && method === "GET") return { id: r.id, path_with_namespace: repo, default_branch: r.default, merge_method: "merge", squash_option: rules({ repo }).methods.includes("squash") ? (rules({ repo }).methods.includes("merge") ? "default_off" : "always") : "never", ...(r.parent && { forked_from_project: { id: S.repos[r.parent].id, path_with_namespace: r.parent } }) };
    const branch = /^repository\/branches\/([^/]+)$/.exec(m[2]);
    if (branch && method === "GET") return tip(repo, decodeURIComponent(branch[1])) ? { name: decodeURIComponent(branch[1]), commit: { id: tip(repo, decodeURIComponent(branch[1])), message: git(repo, "log", "-1", "--format=%B", `refs/heads/${decodeURIComponent(branch[1])}`) } } : refuse(404, "404 Branch Not Found");
    if (m[2] === "members/all" && method === "GET") return [...r.people, "gone"].map((username) => ({ id: id(username), username, state: username === "gone" ? "blocked" : "active", access_level: 30 }));
    if (m[2] === "merge_requests" && method === "GET") {
      return S.pulls.filter((p) => p.repo === repo && (!query.get("state") || (query.get("state") === "opened" ? "open" : query.get("state")) === p.state)
        && (!query.get("source_branch") || p.branch === query.get("source_branch")) && (!query.get("target_branch") || p.base === query.get("target_branch"))).map(mr);
    }
    if (m[2] === "merge_requests" && method === "POST") {
      only(body, ["source_branch", "target_branch", "title", "description", "target_project_id", "reviewer_ids", "remove_source_branch"], 400);
      const to = body.target_project_id ? Object.keys(S.repos).find((x) => S.repos[x].id === body.target_project_id) : repo;
      if (!to || root(to) !== root(repo)) refuse(404, "404 Project Not Found");
      const p = { repo: to, from: repo, branch: body.source_branch, base: body.target_branch, title: body.title, body: body.description ?? "", draft: /^draft:/i.test(body.title) };
      if (!tip(repo, p.branch)) refuse(400, { source_branch: ["does not exist"] });
      if (open(p)) refuse(409, [`Another open merge request already exists for this source branch: !${open(p).number}`]);
      // The free version keeps one.
      return mr(add({ ...p, reviewers: S.repos[to].people.filter((n) => (body.reviewer_ids ?? []).includes(id(n))).slice(0, 1) }));
    }
    const one = /^merge_requests\/(\d+)(?:\/(.+))?$/.exec(m[2]), p = one && S.pulls.find((x) => x.repo === repo && x.number === Number(one[1])), off = rules({ repo }).off;
    if (p && !one[2] && method === "GET") return mr(p);
    if (p && one[2] === "commits" && method === "GET") return news(p).split("\n").filter(Boolean).map((id) => ({ id }));
    if (p && one[2] === "merge" && method === "PUT") {
      only(body, ["sha", "squash", "should_remove_source_branch", "auto_merge", "merge_when_pipeline_succeeds", "merge_commit_message", "squash_commit_message"], 400);
      if (!mr(p).user.can_merge) refuse(401, "401 Unauthorized");
      if (body.sha && body.sha !== p.sha) refuse(409, "SHA does not match HEAD of source branch");
      const how = body.squash ? "squash" : "merge", now = mr(p).detailed_merge_status === "mergeable", active = pipe(p)?.status === "running";
      if ((body.auto_merge || body.merge_when_pipeline_succeeds) && active && !clash(p)) { Object.assign(p, { auto: { how, by: S.me }, drop: body.should_remove_source_branch }); return mr(p); }
      if (!now) refuse(405, "405 Method Not Allowed");
      p.drop = body.should_remove_source_branch; done(p, how);
      return mr(p);
    }
    if (p && one[2] === "cancel_auto_merge" && method === "POST" && !off.includes(one[2])) { if (!p.auto) refuse(409, "409 Conflict"); p.auto = null; return mr(p); }
    // The old one says 201 whatever happened.
    if (p && one[2] === "cancel_merge_when_pipeline_succeeds" && method === "POST") { if (!p.auto || off.includes(one[2])) return { status: "error", message: "Can't cancel the automatic merge" }; p.auto = null; return { status: "success" }; }
    if (m[2] === "repository/branches" && method === "POST") {
      const name = query.get("branch"), from = tip(repo, query.get("ref"));
      if (!from || tip(repo, name)) refuse(400, "Branch already exists");
      git(repo, "update-ref", `refs/heads/${name}`, from);
      return { name, commit: { id: from, message: git(repo, "log", "-1", "--format=%B", from) } };
    }
    if (m[2] === "repository/compare" && method === "GET") {
      const list = git(repo, "rev-list", `${tip(repo, query.get("from")) ?? refuse(404, "404 Not Found")}..${tip(repo, query.get("to")) ?? refuse(404, "404 Not Found")}`).split("\n").filter(Boolean);
      return { commits: list.map((id) => ({ id })) };
    }
    if (branch && method === "DELETE") { git(repo, "update-ref", "-d", `refs/heads/${decodeURIComponent(branch[1])}`); return null; }
    const back = /^repository\/commits\/(\w+)\/revert$/.exec(m[2]);
    if (back && method === "POST" && !off.includes("revert")) {
      only(body, ["branch", "dry_run"], 400);
      const of = S.pulls.find((x) => x.merged === back[1]) ?? refuse(404, "404 Commit Not Found");
      if (!taken(of, body.branch)) refuse(400, "Sorry, we cannot revert this commit automatically.");
      return { id: tip(repo, body.branch) };
    }
    const retry = /^pipelines\/(\d+)\/retry$/.exec(m[2]);
    if (retry && method === "POST") { for (const x of S.pulls) if (checksOf(x)[0]?.id === Number(retry[1])) for (const c of x.checks) if (c.state === "fail") c.state = "running"; return { id: Number(retry[1]), status: "running" }; }
    if (off.length) refuse(404, "404 Not Found");
    return undefined;
  }

  // ---- what `gh pr` and `glab mr` print

  const card = (p) => ({ number: p.number, title: p.title, body: p.body, state: p.state.toUpperCase(), isDraft: p.draft, headRefName: p.branch, baseRefName: p.base, headRefOid: p.sha, author: { login: p.author }, updatedAt: DAY, url: url(p),
    reviewDecision: "", reviewRequests: p.reviewers.map((login) => ({ login })), assignees: [], labels: [], comments: [], reviews: [], files: [], commits: [], additions: 1, deletions: 0, changedFiles: 1, mergeable: "MERGEABLE",
    autoMergeRequest: p.auto ? { mergeMethod: p.auto.how.toUpperCase(), enabledBy: { login: p.auto.by } } : null,
    statusCheckRollup: checksOf(p).map((c) => ({ name: c.name, status: c.state === "running" ? "IN_PROGRESS" : "COMPLETED", conclusion: { pass: "SUCCESS", fail: "FAILURE" }[c.state] ?? "", detailsUrl: "https://ci.example/1" })) });
  function listed(argv) {
    const after = (...names) => argv[argv.findIndex((a) => names.includes(a)) + 1], repo = after("--repo", "-R")?.replace(/^gitlab\.com\//, ""), hub = argv[0] === "pr";
    const state = hub ? after("--state") : argv.includes("--merged") ? "merged" : argv.includes("--closed") ? "closed" : argv.includes("--all") ? "all" : "open";
    const pick = (p) => { if (!hub) return mr(p); const c = card(p); if (S.repos[repo].oldGh) delete c.autoMergeRequest; return Object.fromEntries(after("--json").split(",").map((k) => { if (!(k in c)) throw new Error(`Unknown JSON field: "${k}"\nAvailable fields:\n  ${Object.keys(c).sort().join("\n  ")}`); return [k, c[k]]; })); };
    const mine = S.pulls.filter((p) => p.repo === repo).toReversed();
    return argv[1] === "list" ? mine.filter((p) => state === "all" || p.state === state).map(pick) : pick(mine.find((p) => p.number === Number(argv[2])));
  }
  return { github, gitlab, repository, mutations, listed };
}
