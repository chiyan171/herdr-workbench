// Gives a pull request to an agent that works in its repository.
import { appHome, exec, home, spaces, window as app } from "herdr";
import { rankAgentTargets } from "./agent-targets.js";
import { candidates } from "./checkout.js";
import { accountExec, findBin, readRemotes, runCli } from "./forge-cli.js";
import { buildForgeAgentPrompt, resolveVerifiedRemote } from "./forge-core.js";
import { failedCheck, failedLogArgs, readLog, runRepo } from "./hub.js";
import { findNodeBin, findToolBin } from "./platform-runtime.js";

// The agents in a checkout of `repo` (its worktrees and clones too) on machine `on`, the best first.
export async function agentsFor(provider, repo, { cwd = "", on = null } = {}) {
  const agents = candidates(on).filter(({ p }) => p.program?.agent);
  const here = new Set();
  await Promise.all([...new Set(agents.map(({ p }) => p.cwd))].map(async (dir) => {
    if (repo && resolveVerifiedRemote(await readRemotes(dir, on, { force: true }), provider, repo)) here.add(dir);
  }));
  const active = (spaces() ?? []).find((s) => s.active);
  const names = new Map(agents.map(({ space, p }) => [p.terminal, space.name]));
  return rankAgentTargets(
    agents.filter(({ p }) => here.has(p.cwd)).map(({ space, p }) => ({ ...p, address: p.terminal, space: space.id, machine: space.machine ?? null })),
    { spaceId: active?.id, tabId: active?.tabs?.find((t) => t.active)?.id, cwd, on },
  ).map((a) => ({ ...a, spaceName: names.get(a.address) ?? "" }));
}

const MOST_LOGS = 3;

// The jobs that made a GitLab pipeline fail, none when they can't be read: [{ name, url, command }], `command` what
// has glab print the log.
async function failedGitlabJobs(check, item, repo) {
  const at = /^https?:\/\/([^/]+)\/(.+?)\/-\/pipelines\/(\d+)(?:[/?#]|$)/.exec(check.url || "");
  if (!at || at[1] !== /^https?:\/\/([^/]+)/.exec(item.url || "")?.[1]) return [];
  const project = `projects/${encodeURIComponent(at[2])}`;
  try {
    const jobs = JSON.parse(await runCli("gitlab", ["api", "--hostname", at[1], `${project}/pipelines/${at[3]}/jobs?scope%5B%5D=failed&per_page=50`], { cwd: home(), repo }));
    return jobs.filter((j) => Number.isInteger(j.id) && !j.allow_failure)
      .map((j) => ({ name: `${j.stage} / ${j.name}`, url: String(j.web_url ?? ""), command: ["api", "--hostname", at[1], `${project}/jobs/${j.id}/trace`] }));
  } catch { return []; }
}

// What failed on a pull request: [{ name, url, log }]. A check without a `log` is from another service, could not
// be read, or came after the first few.
async function failedChecks(item, repo) {
  const gitlab = item.provider === "gitlab";
  const failed = [];
  for (const c of (item.checks ?? []).filter((c) => c.state === "fail")) {
    if (gitlab) {
      const jobs = await failedGitlabJobs(c, item, repo);
      failed.push(...(jobs.length ? jobs : [c]));
      continue;
    }
    const { id, job } = failedCheck({ detailsUrl: c.url }), from = job && runRepo({ id, url: c.url }, item.url);
    failed.push({ ...c, command: from ? failedLogArgs(job, from) : null });
  }
  const bin = await findBin(gitlab ? "glab" : "gh", null), run = await accountExec(item.provider, { repo });
  await Promise.all(failed.filter((c) => c.command).slice(0, MOST_LOGS).map(async (c) => {
    c.log = await readLog([bin, ...c.command], { cwd: home(), on: null, timeout: 60000 }, run).catch(() => "");
  }));
  return failed.map(({ name, url, log }) => ({ name, url, log }));
}

// Sends `item` to `target` (from agentsFor). Says whether a CI log went with it.
export async function sendItemToAgent(item, target, { intent = "review", repoPath = "" } = {}) {
  const failed = intent === "fix-ci" ? await failedChecks(item, repoPath) : [];
  // A shell would run the text, which others wrote. The list of panes can be a second old, so agent-send.mjs looks again.
  const prompt = buildForgeAgentPrompt(item, { intent, failed, repoPath });
  const at = { exec, home: home(), appHome: appHome(), platform: app()?.platform };
  const r = await exec((await findNodeBin(at)) || "node", [`${appHome()}/mods/git-panel/agent-send.mjs`, (await findToolBin("hc", at)) || "hc", "10000", "idle,done,working", target.address, prompt], { timeout: 20000 });
  const said = String(r.stderr || r.stdout || "hc send 失败").trim();
  if (r.code !== 0 && said.includes("status_mismatch")) throw new Error("没有发送。Agent 已退出或在等确认，请先看它");
  if (r.code !== 0 && said.includes("agent_left")) throw new Error("Agent 在发送时退出了，请先看它有没有收到");
  if (r.code !== 0) throw new Error(said);
  return { hasLog: failed.some((c) => c.log) };
}
