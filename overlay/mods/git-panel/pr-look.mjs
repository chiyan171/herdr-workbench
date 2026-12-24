#!/usr/bin/env node
// Looks at a pull request for the scheduler, which wakes an agent when something happens on it (scheduler/pr-watch.mjs).
// usage: node pr-look.mjs <app home>, with a job on stdin. Prints { ok: true, … } or { ok: false, kind, message }.
//   { op: "who", provider, repo, machine }        logins: the accounts the person and the agent on `machine` write with
//   { op: "look", provider, repo, number, own, seen, mark }
//        item (as in forge-core.js), failing: [{ id, name, url }], conflict (null: not known), passed, quota,
//        talk: [{ id, author, kind, at, text, trusted }] by others than `own`, newest: when the last comment came.
//        GitLab: talk is null when nothing moved since the look that gave `mark`, and whom to trust is asked for new ones only.
//   { op: "text", item, repo, news }              text: what to tell the agent, with the logs of news.failing
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { failedChecks, logEnd } from "./ci-logs.js";
import {
  buildForgeEnvPairs, buildWatchPrompt, classifyForgeError, extractLocalForgeDefaults,
  normalizeForgeConfig, normalizeGithubPr, normalizeGitlabMr, repoMatchesConfiguredHost,
} from "./forge-core.js";
import { findToolBin } from "./platform-runtime.js";

const json = (s) => { try { return JSON.parse(s); } catch { return null; } };
const HOME = os.homedir(), APP_HOME = process.argv[2];
const job = json(await text(process.stdin)) ?? {};
const { provider, repo } = job, gitlab = provider === "gitlab";
const parts = String(repo).split("/");
const host = parts.length > 2 ? parts.shift() : gitlab ? "gitlab.com" : "github.com", repoPath = parts.join("/");
const MOST_TEXT = 2000; // of a comment

const file = (...names) => { try { return fs.readFileSync(path.join(...names), "utf8"); } catch { return ""; } };

const config = normalizeForgeConfig(json(file(APP_HOME, "data/git-panel/forge-config.json")))[provider];
/** The account the Git panel uses for this repository. It goes into the environment only, where no list of processes shows it. */
function account() {
  let { host: at, token } = config;
  if (!at) {
    const found = extractLocalForgeDefaults({
      magpieLibrary: json(file(HOME, ".config/magpie/library.json")),
      glabConfigYml: file(HOME, "Library/Application Support/glab-cli/config.yml") || file(HOME, ".config/glab-cli/config.yml") || file(HOME, "AppData/Roaming/glab-cli/config.yml"),
    })[provider];
    at = found.host;
    token ||= found.token;
  }
  // The token of one server never goes to another.
  const cfg = repoMatchesConfiguredHost(repo, at, provider) ? { ...config, host: at, token } : { ...config, host: "", token: "" };
  return Object.fromEntries(buildForgeEnvPairs(provider, cfg).map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]));
}
const env = { ...process.env, ...account() };
const bin = (await findToolBin(gitlab ? "glab" : "gh", { home: HOME, appHome: APP_HOME, platform: process.platform, noSubprocess: true })) || (gitlab ? "glab" : "gh");

function run(program, args, { env: as = env, timeout = 25000 } = {}) {
  return new Promise((resolve) => {
    execFile(program, args, { env: as, cwd: HOME, timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "utf8" }, (error, stdout, stderr) => {
      resolve({ code: error ? (Number.isInteger(error.code) ? error.code : error.code === "ENOENT" ? 127 : 1) : 0, stdout, stderr: stderr || (error?.killed ? "timed out" : error?.message ?? "") });
    });
  });
}
async function cli(args, opts) {
  const r = await run(bin, args, opts);
  if (r.code !== 0) throw Object.assign(new Error(), classifyForgeError(r.stderr || r.stdout, r.code, provider));
  return r.stdout;
}
const api = async (...args) => {
  const said = json(await cli(["api", "--hostname", host, ...args]));
  if (!said) throw Object.assign(new Error(`${bin} 的回应看不懂`), { kind: "error" });
  return said;
};

async function who() {
  const ask = ["api", "--hostname", host, "user"];
  const login = (r) => { const u = json(r.stdout); return u?.login ?? u?.username; };
  const all = await Promise.all([
    run(bin, ask),
    run(bin, ask, { env: process.env }), // the agent types `gh` itself, without the account of the panel
    job.machine && run("hc", ["exec", "--on", job.machine, "--", gitlab ? "glab" : "gh", ...ask]),
  ]);
  return { logins: [...new Set([...all.filter(Boolean).map(login), ...config.profiles.map((p) => p.username)].filter(Boolean).map((l) => l.toLowerCase()))] };
}

const QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  rateLimit { remaining resetAt }
  repository(owner: $owner, name: $name) { isPrivate pullRequest(number: $number) {
    number title url state isDraft mergeable headRefName baseRefName headRefOid updatedAt author { login }
    comments(last: 50) { nodes { id body createdAt authorAssociation author { login } } }
    reviews(last: 20) { nodes { id body state submittedAt authorAssociation author { login } comments(first: 20) { nodes { path line body } } } }
    commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
      ... on CheckRun { databaseId name status conclusion detailsUrl isRequired(pullRequestNumber: $number) checkSuite { workflowRun { workflow { name } } } }
      ... on StatusContext { context state targetUrl createdAt isRequired(pullRequestNumber: $number) }
    } } } } } }
  } }
}`;
const FAILED = /^(FAILURE|ERROR|TIMED_OUT|STARTUP_FAILURE)$/; // not one that was cancelled, or waits for a person's approval
const MAY_WRITE = ["OWNER", "MEMBER", "COLLABORATOR"];

async function lookGithub() {
  const [owner, name] = parts;
  const { data } = await api("graphql", "-f", `query=${QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${job.number}`);
  const pr = data?.repository?.pullRequest;
  if (!pr) throw Object.assign(new Error("GitHub 上没有找到这个 PR"), { kind: "error" });
  // shortcut: only the first 100 checks are seen; read the rest of the pages when a repository has more.
  const contexts = pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
  const item = normalizeGithubPr({ ...pr, comments: null, reviews: null, statusCheckRollup: contexts.map((c) => ({ ...c, workflowName: c.checkSuite?.workflowRun?.workflow?.name })) });
  const needed = item.checks.filter((_c, i) => contexts[i].isRequired), count = needed.length ? needed : item.checks;
  const own = new Set([...job.own, data.viewer.login.toLowerCase()]), trusts = (c) => data.repository.isPrivate || MAY_WRITE.includes(c.authorAssociation);
  const said = (c, kind, at, body) => ({ id: c.id, author: c.author?.login ?? "ghost", kind, at: Date.parse(at), text: body.slice(0, MOST_TEXT), trusted: trusts(c) });
  const talk = [
    ...pr.comments.nodes.map((c) => said(c, "评论", c.createdAt, c.body)),
    ...pr.reviews.nodes.filter((r) => r.state !== "PENDING").map((r) => {
      const lines = r.comments.nodes.map((c) => `${c.path}${c.line ? `:${c.line}` : ""}: ${c.body}`);
      return said(r, { APPROVED: "评审：批准", CHANGES_REQUESTED: "评审：要求修改" }[r.state] ?? "评审", r.submittedAt, [r.body, ...lines].filter(Boolean).join("\n"));
    }),
  ].sort((a, b) => a.at - b.at);
  return {
    item, sha: pr.headRefOid,
    failing: item.checks.flatMap((c, i) => (FAILED.test(contexts[i].conclusion || contexts[i].state) ? [{ id: c.id ?? `${c.name} ${contexts[i].createdAt}`, name: c.name, url: c.url }] : [])),
    passed: count.some((c) => c.state === "pass") && count.every((c) => c.state === "pass" || c.state === "neutral"),
    conflict: { CONFLICTING: true, MERGEABLE: false }[pr.mergeable] ?? null,
    talk: talk.filter((c) => !own.has(c.author.toLowerCase())), newest: talk.at(-1)?.at ?? 0,
    quota: data.rateLimit && { remaining: data.rateLimit.remaining, resetAt: Date.parse(data.rateLimit.resetAt) },
  };
}

const WRITES = 30; // GitLab's number for a developer

async function lookGitlab() {
  const project = `projects/${encodeURIComponent(repoPath)}`, at = `${project}/merge_requests/${job.number}`;
  const mr = await api(at), item = normalizeGitlabMr(mr), pipeline = mr.head_pipeline ?? mr.pipeline;
  const mark = `${mr.updated_at} ${mr.user_notes_count}`;
  let talk = null, newest = 0;
  if (mark !== job.mark) {
    const notes = (await api(`${at}/notes?sort=desc&order_by=created_at&per_page=50`)).filter((n) => !n.system);
    const others = notes.filter((n) => !job.own.includes(String(n.author?.username).toLowerCase()));
    const fresh = job.seen ? others.filter((n) => !job.seen.includes(String(n.id))) : [];
    let members = null;
    if (fresh.length && (await api(project)).visibility === "public") {
      const ids = [...new Set(fresh.map((n) => n.author?.id).filter(Boolean))];
      members = (await api(`${project}/members/all?per_page=100&${ids.map((id) => `user_ids%5B%5D=${id}`).join("&")}`)).filter((m) => m.access_level >= WRITES).map((m) => m.id);
    }
    newest = Math.max(0, ...notes.map((n) => Date.parse(n.created_at)));
    talk = others.reverse().map((n) => ({
      id: String(n.id), author: n.author?.username ?? "ghost", kind: n.type === "DiffNote" ? "评审" : "评论", at: Date.parse(n.created_at),
      text: `${n.position?.new_path ? `${n.position.new_path}${n.position.new_line ? `:${n.position.new_line}` : ""}: ` : ""}${n.body}`.slice(0, MOST_TEXT),
      trusted: !members || members.includes(n.author?.id),
    }));
  }
  return {
    item, sha: mr.sha, mark, talk, newest, quota: null,
    failing: pipeline?.status === "failed" ? item.checks.map(({ id, name, url }) => ({ id, name, url })) : [],
    passed: pipeline?.status === "success",
    conflict: /^(unchecked|checking|cannot_be_merged_re)/.test(mr.merge_status) ? null : Boolean(mr.has_conflicts),
  };
}

async function tell() {
  const { failing, ...news } = job.news;
  const log = async (args) => {
    const r = await run(bin, args, { timeout: 60000 });
    if (r.code !== 0) throw new Error();
    return logEnd(r.stdout.slice(-32768), r.stdout.length <= 32768);
  };
  const failed = failing.length ? await failedChecks({ ...job.item, checks: failing.map((c) => ({ ...c, state: "fail" })) }, { cli, log }) : [];
  return { text: buildWatchPrompt(job.item, { ...news, failed }, repo) };
}

let out;
try { out = { ok: true, ...await { who, look: gitlab ? lookGitlab : lookGithub, text: tell }[job.op]() }; }
catch (e) { out = { ok: false, kind: e.kind ?? "error", message: e.message || String(e) }; }
process.stdout.write(JSON.stringify(out));
