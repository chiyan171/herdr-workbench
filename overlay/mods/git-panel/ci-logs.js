// The checks of a pull request that failed, and the end of their logs. Runs in the app and under node.

// gh accepts HOST/OWNER/REPO, also on Enterprise. Pin it to the selected run's
// address: a remote or the focused folder can change while the window stays open.
export function runRepo(run, repoUrl) {
  const parts = /^https:\/\/([\w.:-]+)\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(run?.url || "");
  const host = /^https:\/\/([^/]+)/.exec(repoUrl || "")?.[1];
  if (!parts || host?.toLowerCase() !== parts[1].toLowerCase() || parts[4] !== String(run.id)) return null;
  return parts.slice(1, 4).join("/");
}

export const failedLogArgs = (id, repo) => ["run", "view", "--job", String(id), "--repo", repo, "--log-failed"];

// A failing PR check can belong to an external provider. Keep its link in that case.
export function failedCheck(check) {
  const url = check.detailsUrl || check.targetUrl || "";
  const run = /^https:\/\/[^/]+\/[^/]+\/[^/]+\/actions\/runs\/(\d+)(?:\/job\/(\d+))?(?:[/?#]|$)/.exec(url);
  return { state: "fail", url, name: check.workflowName || check.name || check.context || "Check",
    id: run?.[1] ?? null, job: run?.[2] ?? null };
}

export const plainLog = (raw) => raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trimEnd();

// The last lines of a log. `whole`: nothing was cut off before it.
export function logEnd(raw, whole = true) {
  const lines = plainLog(raw).split(/\r?\n/);
  return (!whole || lines.length > 160 ? "… earlier output omitted …\n" : "") + lines.slice(-160).join("\n");
}

const MOST_LOGS = 3;

// The jobs that made a GitLab pipeline fail, none when they can't be read: [{ name, url, command }], `command` what
// has glab print the log.
async function failedGitlabJobs(check, item, cli) {
  const at = /^https?:\/\/([^/]+)\/(.+?)\/-\/pipelines\/(\d+)(?:[/?#]|$)/.exec(check.url || "");
  if (!at || at[1] !== /^https?:\/\/([^/]+)/.exec(item.url || "")?.[1]) return [];
  const project = `projects/${encodeURIComponent(at[2])}`;
  try {
    const jobs = JSON.parse(await cli(["api", "--hostname", at[1], `${project}/pipelines/${at[3]}/jobs?scope%5B%5D=failed&per_page=50`]));
    return jobs.filter((j) => Number.isInteger(j.id) && !j.allow_failure)
      .map((j) => ({ name: `${j.stage} / ${j.name}`, url: String(j.web_url ?? ""), command: ["api", "--hostname", at[1], `${project}/jobs/${j.id}/trace`] }));
  } catch { return []; }
}

// What failed on a pull request: [{ name, url, log }]. A check without a `log` is from another service, could not
// be read, or came after the first few. `cli(args)` gives what gh or glab prints, `log(args)` the end of it (logEnd).
export async function failedChecks(item, { cli, log }) {
  const failed = [];
  for (const c of (item.checks ?? []).filter((c) => c.state === "fail")) {
    if (item.provider === "gitlab") {
      const jobs = await failedGitlabJobs(c, item, cli);
      failed.push(...(jobs.length ? jobs : [c]));
      continue;
    }
    const { id, job } = failedCheck({ detailsUrl: c.url }), from = job && runRepo({ id, url: c.url }, item.url);
    failed.push({ ...c, command: from ? failedLogArgs(job, from) : null });
  }
  await Promise.all(failed.filter((c) => c.command).slice(0, MOST_LOGS).map(async (c) => {
    c.log = await log(c.command).catch(() => "");
  }));
  return failed.map(({ name, url, log }) => ({ name, url, log }));
}
