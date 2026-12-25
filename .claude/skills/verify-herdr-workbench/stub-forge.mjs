#!/usr/bin/env node
// Stands in for gh and glab: a GitHub (o/r, and any other that --repo names) and a GitLab (g/p) of one repository, without a network.
// usage: node stub-forge.mjs <folder> <gh | glab> <arguments of gh or glab>
// <folder>/forge.json is what they know, <folder>/forge.log gets a line for each call: the program, the token it was given,
// what was asked.
//   { "me": "me", "public": false, "members": ["bob"], "mode": "" | "net" | "auth" | "limit", "log": "what a failed job printed",
//     "old": false (a gh that does not know the field autoMergeRequest),
//     "runs": [{ "databaseId": 11, "headSha": "<sha>", "status": "completed", "conclusion": "failure", "workflowName": "CI", "url": "https://github.com/o/r/actions/runs/11" }],
//     "prs": { "7": { "state": "open" | "merged" | "closed", "conflict": false, "sha": "a1",
//       "checks": [{ "name": "test", "id": 1, "state": "running" | "pass" | "fail", "required": false, "may": false (GitLab: it may fail) }],
//       "comments": [{ "id": 1, "by": "bob", "as": "NONE", "at": "2026-01-01T00:00:00Z", "body": "text",
//                      "system": false (GitLab's own, as for an approval), "review": "APPROVED", "lines": [{ "path": "a.js", "line": 3, "body": "text" }] }] } } }  a review, when it has these
// The sidebar asks for many branches at once, in many repositories: a pull request has "head": "f7" (its branch), "from": "o/r",
// "draft": false, "shas": [its older commits], and "repos": { "acme/app": { "7": { … } } } gives a repository its own ones.
import fs from "node:fs";
import path from "node:path";

const [base, name, ...args] = process.argv.slice(2);
const world = { me: "me", public: false, members: [], mode: "", log: "it broke", prs: {}, ...JSON.parse(fs.readFileSync(path.join(base, "forge.json"), "utf8")) };
const query = args.find((a) => a.startsWith("query=")) ?? "";
const batch = [...query.matchAll(/(r\d+): (?:repository\(owner: "(.*?)", name: "(.*?)"\)|project\(fullPath: "(.*?)"\))|(h\d*): \w+\((?:headRefName|sourceBranches): (\[.*?\]|".*?"), first: (\d+)|(n\d*): \w+\((?:number|iids): (\[.*?\]|\d+)/g)]
  .reduce((repos, [, r, owner, name, full, h, heads, first, n, numbers]) => {
    if (r) repos.push({ r, at: full ?? `${owner}/${name}`, asks: [] });
    else repos.at(-1).asks.push(h ? { as: h, heads: [JSON.parse(heads)].flat(), first: Number(first) } : { as: n, numbers: [JSON.parse(numbers)].flat().map(String) });
    return repos;
  }, []);
const said = args.map((a) => (a.startsWith("query=") ? ["query", ...batch.map((b) => `${b.at}(${b.asks.flatMap((x) => x.heads ?? x.numbers)})`)].join(" ") : a)).join(" ");
fs.appendFileSync(path.join(base, "forge.log"), `${name} ${process.env.GH_TOKEN || process.env.GITLAB_TOKEN || "-"} ${said}\n`);

const line = (text) => `${typeof text === "string" ? text : JSON.stringify(text)}\n`;
const quit = (text, code = 0) => { (code ? process.stderr : process.stdout).write(line(text)); process.exitCode = code; };
const of = (n) => ({ state: "open", conflict: false, sha: "a1", checks: [], comments: [], ...world.prs[n] });
const field = (key) => args.find((a) => a.startsWith(`${key}=`))?.slice(key.length + 1);
const repo = args.includes("--repo") ? args[args.indexOf("--repo") + 1] : "o/r";
const DAY = "2026-01-01T00:00:00Z";
const updated = (p) => p.comments.map((c) => c.at).sort().at(-1) ?? DAY;

const run = (c) => ({ name: c.name, status: c.state === "running" ? "IN_PROGRESS" : "COMPLETED", conclusion: { pass: "SUCCESS", fail: "FAILURE" }[c.state] ?? null,
  databaseId: c.id, detailsUrl: `https://github.com/${repo}/actions/runs/11/job/${c.id}`, isRequired: Boolean(c.required), checkSuite: { workflowRun: { workflow: { name: "CI" } } } });
const github = (n) => {
  const p = of(n);
  return {
    number: Number(n), title: `Change ${n}`, body: "Body", state: p.state.toUpperCase(), isDraft: false, mergeable: p.conflict ? "CONFLICTING" : "MERGEABLE", updatedAt: updated(p),
    headRefName: `f${n}`, baseRefName: "main", headRefOid: p.sha, author: { login: "alice" }, url: `https://github.com/${repo}/pull/${n}`,
    comments: p.comments.filter((c) => !c.review).map((c) => ({ id: `C${c.id}`, body: c.body, createdAt: c.at, authorAssociation: c.as ?? "NONE", author: { login: c.by } })),
    reviews: p.comments.filter((c) => c.review).map((c) => ({ id: `R${c.id}`, body: c.body, submittedAt: c.at, state: c.review, authorAssociation: c.as ?? "NONE", author: { login: c.by }, comments: { nodes: c.lines ?? [] } })),
    files: [], commits: [], statusCheckRollup: p.checks.map(run),
  };
};
const pipeline = (checks) => {
  const all = checks.map((c) => (c.may && c.state === "fail" ? "warn" : c.state)), status = all.includes("running") ? "running" : all.includes("fail") ? "failed" : "success";
  return { status, group: status === "success" && all.includes("warn") ? "success-with-warnings" : status };
};
const gitlab = (n) => {
  const p = of(n), { status, group } = pipeline(p.checks);
  return {
    iid: Number(n), title: `Change ${n}`, description: "Body", state: p.state === "open" ? "opened" : p.state, has_conflicts: p.conflict, merge_status: p.conflict ? "cannot_be_merged" : "can_be_merged",
    sha: p.sha, source_branch: `f${n}`, target_branch: "main", author: { username: "alice" }, web_url: `https://gitlab.com/g/p/-/merge_requests/${n}`, updated_at: updated(p),
    user_notes_count: p.comments.length, head_pipeline: p.checks.length ? { id: 11, project_id: 1, status, detailed_status: { group }, web_url: "https://gitlab.com/g/p/-/pipelines/11" } : null,
  };
};
// What the sidebar's request gets: every repository under its own name in the request, null for one nobody told us of.
function many() {
  const known = (at) => (world.repos ? world.repos[at] : world.prs);
  const pull = (at, n, p) => {
    const its = { state: "open", sha: "a1", checks: [], head: `f${n}`, from: at, draft: false, at: DAY, ...p }, all = its.checks.map((c) => c.state);
    return name === "glab"
      ? { iid: n, webUrl: `https://gitlab.com/${at}/-/merge_requests/${n}`, state: its.state === "open" ? "opened" : its.state, draft: its.draft, updatedAt: its.at, sourceBranch: its.head, diffHeadSha: its.sha, sourceProject: { fullPath: its.from },
        headPipeline: all.length ? { status: pipeline(its.checks).status.toUpperCase(), detailedStatus: { group: pipeline(its.checks).group } } : null }
      : { number: Number(n), url: `https://github.com/${at}/pull/${n}`, state: its.state.toUpperCase(), isDraft: its.draft, updatedAt: its.at, headRefName: its.head, headRefOid: its.sha, headRepository: { nameWithOwner: its.from },
        last: { nodes: [{ commit: { statusCheckRollup: all.length ? { state: all.includes("fail") ? "FAILURE" : all.includes("running") ? "PENDING" : "SUCCESS" } : null } }] }, commits: { nodes: [...its.shas ?? [], its.sha].map((oid) => ({ commit: { oid } })) } };
  };
  return { ...name === "gh" && { rateLimit: { remaining: world.remaining ?? 4990, resetAt: world.resetAt ?? DAY } }, ...Object.fromEntries(batch.map(({ r, at, asks }) => {
    const prs = known(at) && Object.entries(known(at)).map(([n, p]) => [n, pull(at, n, p)]);
    return [r, prs ? Object.fromEntries(asks.map(({ as, heads, numbers, first }) => {
      const hits = prs.filter(([n, p]) => (heads ? heads.includes(p.headRefName ?? p.sourceBranch) : numbers.includes(n))).map(([, p]) => p).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
      return [as, numbers && name === "gh" ? hits[0] ?? null : { nodes: hits.slice(0, first) }];
    })) : null];
  })) };
}
const ID = (login) => [...login].reduce((sum, c) => sum * 31 + c.charCodeAt(0), 7) % 100000;

function api() {
  const at = args.at(-1), mr = /merge_requests\/(\d+)/.exec(at)?.[1];
  if (at === "user") return { login: world.me, username: world.me };
  const seen = /repos\/\S+\/pulls\/(\d+)(?: --jq \.head\.sha|(\/reviews) )/.exec(said); // an approval, and the look before it
  if (seen) return seen[2] ? { id: 1 } : of(seen[1]).sha;
  if (batch.length) {
    const data = many();
    if (Object.values(data).includes(null)) quit("gh: Could not resolve to a Repository", 1); // and the rest is answered
    return { data };
  }
  if (args.includes("graphql")) {
    const pr = github(field("number")), nodes = (list) => ({ nodes: list }), from = Number(field("after") ?? 0), to = from + 100;
    const contexts = { pageInfo: { hasNextPage: pr.statusCheckRollup.length > to, endCursor: String(to) }, ...nodes(pr.statusCheckRollup.slice(from, to)) };
    if (field("sha")) return { data: { repository: { object: field("sha") === pr.headRefOid ? { statusCheckRollup: { contexts } } : null } } };
    return { data: { viewer: { login: world.me }, rateLimit: { remaining: world.remaining ?? 4990, resetAt: world.resetAt ?? DAY }, repository: { isPrivate: !world.public, pullRequest: {
      ...pr, comments: nodes(pr.comments), reviews: nodes(pr.reviews), commits: nodes([{ commit: { statusCheckRollup: { contexts } } }]) } } } };
  }
  if (mr && at.includes("/notes")) return of(mr).comments.map((c) => ({ id: c.id, body: c.body, created_at: c.at, system: Boolean(c.system), author: { id: ID(c.by), username: c.by } })).reverse();
  if (mr) return gitlab(mr);
  if (at.includes("/members/all")) return world.members.map((login) => ({ id: ID(login), username: login, access_level: 30 })).filter((m) => at.includes(`=${m.id}`));
  if (at.includes("/pipelines/")) return Object.values(world.prs).flatMap((p) => p.checks ?? []).filter((c) => c.state === "fail").map((c) => ({ id: c.id, stage: "test", name: c.name, web_url: `https://gitlab.com/g/p/-/jobs/${c.id}` }));
  if (at.endsWith("/trace")) return world.log;
  return { visibility: world.public ? "public" : "private" };
}

const open = Object.keys(world.prs).filter((n) => of(n).state === "open"), one = name === "glab" ? gitlab : github;
if (world.mode === "net") quit("dial tcp: lookup api.github.com: no such host", 1);
else if (world.mode === "auth") quit("To get started with GitHub CLI, please run: gh auth login", 4);
else if (world.mode === "limit") quit("gh: API rate limit exceeded for user ID 1. (HTTP 403)", 1);
else if (args[0] === "api") process.stdout.write(line(api()));
else if (args[0] === "run" && args[1] === "view") quit(world.log);
else if (args[0] === "repo" && args[1] === "view") quit({ nameWithOwner: repo, url: `https://github.com/${repo}` });
else if (world.old && args.join(" ").includes("autoMergeRequest")) quit('Unknown JSON field: "autoMergeRequest"\nAvailable fields:\n  author\n  url', 1);
else if (/^[pm]r$/.test(args[0]) && args[1] === "list") quit(open.map(one));
else if (/^[pm]r$/.test(args[0]) && args[1] === "view") quit(one(args[2]));
else quit(args[0] === "run" ? world.runs ?? [] : []);
