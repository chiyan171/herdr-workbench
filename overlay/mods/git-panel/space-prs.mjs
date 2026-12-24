#!/usr/bin/env node
// The pull requests of the branches that the sidebar shows (spaces-sidebar/space-prs.js), without the panel.
// All repositories of one server and account go into one request.
// usage: node space-prs.mjs <app home> <job>
//   job:    { places: [{ id, on: SSH machine or null, cwd, branches: ["feat"] }], wait: { "<server and account>": <time> } }
//   prints: { places: { id: { feat: { ref: "#12", state: "open" | "merged" | "closed", draft, ci: "pass" | "fail" | "pending" | "", url } } },
//             wait: whom not to ask before when, failed: whether somebody else did not answer }
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { accountEnv, readForgeConfig } from "./account-env.mjs";
import { accountHosts, accountOf } from "./forge-account.js";
import { classifyForgeError, detectRemotes, parseRemoteUrl, repoMatchesConfiguredHost } from "./forge-core.js";
import { findToolBin } from "./platform-runtime.js";

const HOME = os.homedir(), MIN = 60000;
const MOST = 40;            // branches in one request
const KEEP = 500;           // requests of an hour that stay for the person
const json = (s) => { try { return JSON.parse(s); } catch { return null; } };
const tool = async (name) => (await findToolBin(name, { home: HOME, appHome: process.argv[2], platform: process.platform, noSubprocess: true })) || name;
const run = (program, args, { cwd = HOME, env = process.env, timeout = 15000 } = {}) => new Promise((resolve) => {
  execFile(program, args, { cwd, env, timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true, encoding: "utf8" }, (e, stdout, stderr) =>
    resolve({ code: e ? (Number.isInteger(e.code) ? e.code : e.code === "ENOENT" ? 127 : 1) : 0, stdout, stderr: stderr || (e?.killed ? "timed out" : e?.message ?? "") }));
});
async function some(list, atOnce, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: atOnce }, async () => { while (next < list.length) await fn(list[next++]); }));
}

const REFS = "--format=%(refname)%09%(objectname)%09%(push:remotename)%09%(push)";
const ASK = [["remote", "-v"], ["config", "--get-regexp", "^branch\\..*\\.(remote|merge)$"], ["for-each-ref", REFS]];
const THERE = `B=$1; shift; git remote -v; printf '\\n%s\\n' "$B"; git config --get-regexp '${ASK[1][2]}'; printf '\\n%s\\n' "$B"; git for-each-ref '${REFS}' "$@"`;

/** What git says about a place, or null. */
async function gitOf({ on, cwd, branches }, hosts) {
  const refs = branches.map((b) => `refs/heads/${b}`);
  let said;
  if (on) {
    const mark = randomUUID();
    const r = await run(await tool("hc"), ["exec", "--on", on, "--cwd", cwd, "--timeout", "15", "--", "sh", "-c", THERE, "sh", mark, ...refs], { timeout: 20000 });
    said = r.stdout.split(`\n${mark}\n`);
  } else {
    const [remotes, config, tips] = await Promise.all(ASK.map((args, i) => run("git", i === 2 ? [...args, ...refs] : args, { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } })));
    said = remotes.code || tips.code ? [] : [remotes.stdout, config.stdout, tips.stdout];
  }
  if (said.length !== 3) return null;
  const at = {};
  for (const line of said[1].split("\n")) {
    const [, branch, key, value] = /^branch\.(.+)\.(remote|merge) (.*?)\r?$/.exec(line) ?? [];
    if (branch) (at[branch] ??= {})[key] = value;
  }
  for (const line of said[2].split("\n")) {
    const [ref, tip, pushRemote, pushRef] = line.trimEnd().split("\t");
    if (tip) Object.assign(at[ref.slice(11)] ??= {}, { tip, pushRemote, pushRef });
  }
  const { byName, all } = detectRemotes(said[0], hosts);
  return { all, byName, at };
}

/** Where the pull request of `branch` can be: [{ in: a repository, number }] or [{ in, head, from: the repositories it can come from }]. */
function wantsOf(branch, { all, byName, at }, hosts) {
  const { merge = "", remote = "origin", pushRemote = "", pushRef = "" } = at[branch] ?? {};
  const repo = (name) => byName[name]?.fetch.find((r) => r.provider) ?? parseRemoteUrl(name, hosts);
  // `gh pr checkout` of a fork follows the pull request itself. The names are those of worktree-core.js (buildPrRefspec).
  const [, followed] = /^refs\/(?:pull|merge-requests)\/(\d+)\/head$/.exec(merge) ?? [];
  const [, kind, number = followed, from = remote] = /^(pr|mr)-(\d+)(?:-(.+))?$/.exec(branch) ?? [];
  const its = number && repo(followed ? remote : from);
  if (its && (!kind || followed || (kind === "mr") === (its.provider === "gitlab"))) return [{ in: its, number: Number(number) }];
  // Where git would push it. A branch made from origin/main follows that, and main's pull request is not its own.
  const pushed = pushRemote && repo(pushRemote), there = `refs/remotes/${pushRemote}/`, head = pushRef.startsWith(there) ? pushRef.slice(there.length) : branch;
  const repos = [...new Map(all.map((r) => [r.spec.toLowerCase(), r])).values()];
  return repos.map((r) => ({ in: r, head, from: (pushed ? [pushed] : repos).filter((x) => x.instanceKey === r.instanceKey).map((x) => x.repoPath.toLowerCase()) }))
    .filter((want) => want.from.length);
}

// Nobody chose to ask these servers: a repository names them. A token of the surroundings that gh or glab would send to any
// server goes only to the one that is named with it. (gh keeps GH_TOKEN for github.com by itself.)
const LOOSE = {
  github: { tokens: ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"], server: process.env.GH_HOST },
  gitlab: { tokens: ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"], server: process.env.GITLAB_HOST || process.env.GITLAB_URI || process.env.GL_HOST },
};
function envFor(config, provider, repo) {
  const env = { ...process.env }, { tokens, server } = LOOSE[provider];
  if (!repoMatchesConfiguredHost(repo, server, provider)) for (const name of tokens) delete env[name];
  return Object.assign(env, accountEnv(config, provider, repo));
}

const q = JSON.stringify; // a string of GraphQL is one of JSON
const PR = `fragment pr on PullRequest { number url state isDraft updatedAt headRefName headRefOid headRepository { nameWithOwner }
  last: commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } commits(last: 10) { nodes { commit { oid } } } }`;
const MR = "fragment mr on MergeRequest { iid webUrl state draft updatedAt sourceBranch diffHeadSha sourceProject { fullPath } headPipeline { status } }";
const FORGE = {
  github: {
    cli: "gh",
    query: (repos) => `query { rateLimit { remaining resetAt } ${repos.map(({ path: at, heads, numbers }, i) => {
      const cut = at.indexOf("/");
      return `r${i}: repository(owner: ${q(at.slice(0, cut))}, name: ${q(at.slice(cut + 1))}) { ${[
        ...heads.map((h, n) => `h${n}: pullRequests(headRefName: ${q(h)}, first: 3, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ...pr } }`),
        ...numbers.map((n) => `n${n}: pullRequest(number: ${n}) { ...pr }`),
      ].join(" ")} }`;
    }).join(" ")} } ${PR}`,
    all: (repo) => Object.values(repo ?? {}).flatMap((x) => x?.nodes ?? x ?? []).map((p) => ({
      ref: `#${p.number}`, number: p.number, url: p.url, state: p.state.toLowerCase(), draft: p.isDraft, at: p.updatedAt, head: p.headRefName, from: p.headRepository?.nameWithOwner,
      commits: [p.headRefOid, ...p.commits.nodes.map((c) => c.commit.oid)],
      ci: { SUCCESS: "pass", FAILURE: "fail", ERROR: "fail", PENDING: "pending", EXPECTED: "pending" }[p.last.nodes[0]?.commit.statusCheckRollup?.state] ?? "",
    })),
  },
  gitlab: {
    cli: "glab",
    query: (repos) => `query { ${repos.map(({ path: at, heads, numbers }, i) => `r${i}: project(fullPath: ${q(at)}) { ${[
      heads.length && `h: mergeRequests(sourceBranches: ${q(heads)}, first: 50, sort: UPDATED_DESC) { nodes { ...mr } }`,
      numbers.length && `n: mergeRequests(iids: ${q(numbers.map(String))}) { nodes { ...mr } }`,
    ].filter(Boolean).join(" ")} }`).join(" ")} } ${MR}`,
    all: (repo) => Object.values(repo ?? {}).flatMap((x) => x?.nodes ?? []).map((p) => ({
      ref: `!${p.iid}`, number: Number(p.iid), url: p.webUrl, state: { merged: "merged", closed: "closed" }[p.state] ?? "open", draft: p.draft, at: p.updatedAt, head: p.sourceBranch, from: p.sourceProject?.fullPath,
      commits: [p.diffHeadSha],
      ci: { SUCCESS: "pass", FAILED: "fail", CANCELED: "", CANCELING: "", SKIPPED: "", MANUAL: "" }[p.headPipeline?.status] ?? (p.headPipeline ? "pending" : ""),
    })),
  },
};

/** The one of these that belongs to the branch now: a merged or closed one only while the branch is still at its commits, as names are used again. */
const choose = (prs) => prs.sort((a, b) => (b.state === "open") - (a.state === "open") || (a.at < b.at ? 1 : -1))[0];

async function main(appHome, { places, wait = {} }) {
  const config = await readForgeConfig(path.join(appHome, "data/git-panel/forge-config.json"), HOME), hosts = accountHosts(config);
  const wants = []; // { id, branch, tip, in, number | head, from }
  await some(places, 4, async (place) => {
    const git = await gitOf(place, hosts);
    if (git) for (const branch of place.branches) for (const want of wantsOf(branch, git, hosts)) wants.push({ ...want, id: place.id, branch, tip: git.at[branch]?.tip });
  });

  const asks = new Map(); // server and account -> repository -> its wants
  for (const want of wants) {
    const { provider, hostPort, spec } = want.in, whom = `${provider}:${hostPort}:${accountOf(config[provider], provider, spec).id}`;
    if (wait[whom] > Date.now()) continue;
    if (!asks.has(whom)) asks.set(whom, new Map());
    const repos = asks.get(whom), key = want.in.repoPath.toLowerCase();
    if (!repos.has(key)) repos.set(key, { path: want.in.repoPath, spec, wants: [] });
    repos.get(key).wants.push(want);
  }
  const requests = [];
  for (const [whom, repos] of asks) {
    let last = null;
    for (const repo of repos.values()) {
      for (let i = 0; i < repo.wants.length; i += MOST) {
        const part = repo.wants.slice(i, i + MOST);
        if (!last || last.size + part.length > MOST) requests.push(last = { whom, ...repo.wants[0].in, size: 0, repos: [] });
        last.size += part.length;
        last.repos.push({ ...repo, wants: part, heads: [...new Set(part.filter((w) => w.head).map((w) => w.head))], numbers: [...new Set(part.filter((w) => w.number).map((w) => w.number))] });
      }
    }
  }

  const later = Object.fromEntries(Object.entries(wait).filter(([, until]) => until > Date.now())), found = new Map();
  let failed = false;
  await some(requests, 4, async ({ whom, provider, hostPort, repos }) => {
    const forge = FORGE[provider];
    const r = await run(await tool(forge.cli), ["api", "graphql", "--hostname", hostPort, "-f", `query=${forge.query(repos)}`], { env: envFor(config, provider, repos[0].spec), timeout: 25000 });
    // One repository that this account can't see makes it end with an error, and the others are there.
    const data = json(r.stdout)?.data;
    if (!data) {
      const { kind } = classifyForgeError(r.stderr || r.stdout, r.code, provider);
      if (kind === "rate-limited") later[whom] = Date.now() + 30 * MIN;
      else if (kind === "not-installed" || kind === "not-authenticated") later[whom] = Date.now() + 15 * MIN;
      else failed = true;
      return;
    }
    if (data.rateLimit?.remaining < KEEP) later[whom] = Date.parse(data.rateLimit.resetAt) || Date.now() + 30 * MIN;
    repos.forEach((repo, i) => {
      const all = forge.all(data[`r${i}`]);
      for (const want of repo.wants) {
        const key = `${want.id}\0${want.branch}`;
        const its = all.filter((p) => (want.number ? p.number === want.number
          : p.head === want.head && want.from.includes(p.from?.toLowerCase()) && (p.state === "open" || p.commits.includes(want.tip))));
        found.set(key, [...found.get(key) ?? [], ...its]);
      }
    });
  });

  const out = {};
  for (const [key, prs] of found) {
    const [id, branch] = key.split("\0"), pr = choose(prs);
    if (pr) (out[id] ??= {})[branch] = { ref: pr.ref, state: pr.state, draft: pr.draft, ci: pr.ci, url: pr.url };
  }
  return { places: out, wait: later, failed };
}

process.stdout.write(JSON.stringify(await main(process.argv[2], json(process.argv[3]))));
