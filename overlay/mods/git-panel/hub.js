// What GitHub knows about a repository: its open pull requests, its workflow runs and its
// releases, read as the account of the panel that the repository uses (forge-account.js). The
// panel shows them as marks beside what git shows. Nothing here changes anything on GitHub.
//
// A repository that is not on GitHub, or a machine without `gh` or not logged in to it, has
// no marks, and nothing says so: the panel is about git first.

import { exec, home, window as app } from "herdr";
import { failedCheck, failedLogArgs, logEnd, plainLog } from "./ci-logs.js";
import { accountFor } from "./forge-account.js";
import { accountExec, findBin, loadForgeConfig, readRemotes } from "./forge-cli.js";
import { isWinPlatform } from "./platform-runtime.js";
export { runRepo } from "./ci-logs.js";

const TIMEOUT = 20000;
const MOST = 60;
const remoteGhAvail = globalThis[Symbol.for("git-panel.remoteGhAvail.v1")] instanceof Map
  ? globalThis[Symbol.for("git-panel.remoteGhAvail.v1")]
  : (globalThis[Symbol.for("git-panel.remoteGhAvail.v1")] = new Map());
// The worse of two states, for a commit or a pull request with several checks.
const ORDER = ["fail", "running", "pass"];
const worse = (a, b) => (!a ? b : !b ? a : ORDER.indexOf(a) <= ORDER.indexOf(b) ? a : b);

// One check as "fail", "running", "pass" or null (it doesn't count: skipped, neutral).
function state(status, conclusion) {
  const s = String(status ?? "").toLowerCase(), c = String(conclusion ?? "").toLowerCase();
  if (["failure", "error", "timed_out", "cancelled", "action_required", "startup_failure"].includes(c || s)) return "fail";
  if (["in_progress", "queued", "pending", "waiting", "requested", "expected"].includes(s) && !c) return "running";
  if (c === "success" || s === "success") return "pass";
  return null;
}

function parseJsonSafe(raw) {
  try { return JSON.parse(raw || "null"); }
  catch { throw new Error("Invalid gh JSON response"); }
}

// Does this computer ask GitHub about a repository on `on`? It does when that machine has no `gh`, or when the panel has
// a token for the repository, which stays here.
const fromHere = async (on, repo) => remoteGhAvail.get(on) === false || Boolean(accountFor((await loadForgeConfig()).github, "github", repo).token);
// On a server that no account is for, `gh` answers with its own login.
const account = (repo) => accountExec("github", repo ? { repo } : { cfg: {} });

async function here(args, cwd, repo) {
  const r = await (await account(repo))(await findBin("gh", null), args, { cwd, on: null, timeout: TIMEOUT });
  if (r.code !== 0) throw new Error(r.stderr.trim() || "gh failed");
  return parseJsonSafe(r.stdout);
}

// `repo`: as forge-core.js names it, "" when it is not known yet.
async function json(args, cwd, on, repo) {
  if (!on) return here(args, cwd, repo);
  const instead = () => here([...args, "--repo", repo], home(), repo);
  if (repo && await fromHere(on, repo)) return instead();
  const r = await exec("gh", args, { cwd, on, timeout: TIMEOUT }).catch((e) => ({ code: 127, stdout: "", stderr: String(e?.message ?? e) }));
  if (r.code === 0) {
    remoteGhAvail.set(on, true);
    return parseJsonSafe(r.stdout);
  }
  if (r.code === 127 || /not found|cannot start/i.test(r.stderr || "")) remoteGhAvail.set(on, false);
  if (repo) return instead();
  throw new Error(r.stderr.trim() || "gh failed");
}

// The repository as GitHub names it: { name: "owner/repo", url, spec }, or null when it is not there
// (or `gh` is not, or is not logged in). `spec`: as forge-core.js names it, for read().
export async function repo(cwd, on) {
  const remote = (await readRemotes(cwd, on)).github;
  const known = on && remote ? { name: remote.repoPath, url: remote.webUrl, spec: remote.spec } : null;
  if (known && await fromHere(on, known.spec)) return known;
  try {
    const r = await json(["repo", "view", "--json", "nameWithOwner,url"], cwd, on, on ? "" : remote?.spec ?? "");
    return r?.url ? { name: r.nameWithOwner, url: r.url, spec: r.url.replace(/^https?:\/\//, "") } : null;
  } catch {
    return known;
  }
}

export async function failedJobs(run, cwd, on, repo) {
  const data = await json(["run", "view", String(run.id), "--repo", repo, "--json", "jobs"], cwd, on, repo);
  return (data?.jobs ?? []).filter((job) => job.databaseId && state(job.status, job.conclusion) === "fail")
    .map((job) => ({ id: String(job.databaseId), name: job.name, conclusion: job.conclusion,
      steps: (job.steps ?? []).filter((s) => state(s.status, s.conclusion) === "fail").map((s) => s.name) }));
}

// Bound the stream BEFORE it goes over a remote connection or enters the JS engine.
// The last line carries the command's exit status: tail's alone would report success even for
// an expired log. Losing the leading marker means the byte limit was reached.
const LOG = `{
  printf 'BEGIN_LOG\\n'
  "$@" 2>&1
  printf '\\n%s\\n' "$?"
} | tail -c 32768`;

// The end of the log that `command` prints. `run` is exec, or what adds an account to it.
export async function readLog(command, opts, run = exec) {
  let raw, code, whole = true;
  if (!opts.on && isWinPlatform(app()?.platform)) {
    const r = await run(command[0], command.slice(1), opts).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
    raw = `${r.stdout || ""}${r.stderr || ""}`;
    code = r.code;
  } else {
    const r = await run("sh", ["-c", LOG, "job-log", ...command], opts).catch(() => ({ code: 127, stdout: "", stderr: "" }));
    const body = r.stdout || "", end = /\n(\d+)\n?$/.exec(body);
    if (r.code !== 0 || !end) throw new Error(r.stderr?.trim() || "Could not read the job log.");
    whole = body.startsWith("BEGIN_LOG\n");
    raw = body.slice(whole ? 10 : 0, end.index);
    code = Number(end[1]);
  }
  if (code !== 0) throw new Error(plainLog(raw).slice(-700).trim() || "The job log could not be read.");
  return logEnd(raw, whole);
}

export async function failedLog(id, cwd, on, repo) {
  const local = async (cwd) => readLog([await findBin("gh", null), ...failedLogArgs(id, repo)], { cwd, on: null, timeout: 60000 }, await account(repo));
  if (!on) return local(cwd);
  if (await fromHere(on, repo)) return local(home());
  return readLog(["gh", ...failedLogArgs(id, repo)], { cwd, on, timeout: 60000 }).catch(() => local(home()));
}

// { prs: [{ branch, oid, cross, number, title, url, draft, checks, failure }], runs: { sha: { state, url, name, id } },
// releases: { tag: { latest, pre, draft } }, running }. A part that could not be read is empty.
// `running`: a workflow is under way, so it is worth looking again soon.
export async function read(cwd, on, repo) {
  const quiet = (p) => p.catch(() => []);
  const [prs, runs, releases] = await Promise.all([
    quiet(json(["pr", "list", "--state", "open", "--limit", String(MOST), "--json", "number,title,headRefName,headRefOid,isDraft,isCrossRepository,url,statusCheckRollup"], cwd, on, repo)),
    quiet(json(["run", "list", "--limit", String(MOST), "--json", "databaseId,headSha,status,conclusion,workflowName,url"], cwd, on, repo)),
    quiet(json(["release", "list", "--limit", String(MOST), "--json", "tagName,isLatest,isPrerelease,isDraft"], cwd, on, repo)),
  ]);
  const out = { prs: [], runs: {}, releases: {}, running: false };
  for (const p of prs ?? []) {
    let checks = null, failure = null;
    for (const c of p.statusCheckRollup ?? []) {
      const result = state(c.status ?? c.state, c.conclusion);
      checks = worse(checks, result);
      if (result === "fail" && !failure?.id) {
        const check = failedCheck(c);
        if (check.id || !failure) failure = check;
      }
    }
    // `cross`: from a fork. Its branch has the name of one here only by chance, unless it is
    // of the same commit (main.js looks).
    out.prs.push({ branch: p.headRefName, oid: p.headRefOid, cross: Boolean(p.isCrossRepository), number: p.number, title: p.title, url: p.url, draft: Boolean(p.isDraft), checks, failure });
  }
  for (const r of runs ?? []) {
    const s = state(r.status, r.conclusion);
    if (!s) continue;
    if (s === "running") out.running = true;
    const was = out.runs[r.headSha];
    // The worst run of a commit is the one worth opening.
    if (!was || worse(was.state, s) !== was.state) out.runs[r.headSha] = { state: s, url: r.url, name: r.workflowName, id: r.databaseId };
  }
  for (const r of releases ?? []) out.releases[r.tagName] = { latest: Boolean(r.isLatest), pre: Boolean(r.isPrerelease), draft: Boolean(r.isDraft) };
  return out;
}
