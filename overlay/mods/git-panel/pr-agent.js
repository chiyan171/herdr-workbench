// Gives a pull request to an agent that works in its repository.
import { home, panes, spaces } from "herdr";
import { rankAgentTargets, withPlaces } from "./agent-targets.js";
import { candidates } from "./checkout.js";
import { failedChecks } from "./ci-logs.js";
import { accountExec, findBin, readRemotes, runCli } from "./forge-cli.js";
import { buildForgeAgentPrompt, resolveVerifiedRemote } from "./forge-core.js";
import { readLog } from "./hub.js";
import { sendToAgent } from "./send-to-agent.js";

// The agents in a checkout of `repo` (its worktrees and clones too) on machine `on`, the best first.
export async function agentsFor(provider, repo, { cwd = "", on = null } = {}) {
  const agents = candidates(on).filter(({ p }) => p.program?.agent);
  const here = new Set();
  await Promise.all([...new Set(agents.map(({ p }) => p.cwd))].map(async (dir) => {
    if (repo && resolveVerifiedRemote(await readRemotes(dir, on, { force: true }), provider, repo)) here.add(dir);
  }));
  const active = (spaces() ?? []).find((s) => s.active);
  return withPlaces(rankAgentTargets(
    agents.filter(({ p }) => here.has(p.cwd)).map(({ space, p }) => ({ ...p, address: p.terminal, space: space.id, machine: space.machine ?? null })),
    { spaceId: active?.id, tabId: active?.tabs?.find((t) => t.active)?.id, cwd, on },
  ), spaces(), panes());
}

async function failedOn(item, repo) {
  const bin = await findBin(item.provider === "gitlab" ? "glab" : "gh", null), run = await accountExec(item.provider, { repo });
  return failedChecks(item, {
    cli: (args) => runCli(item.provider, args, { cwd: home(), repo }),
    log: (args) => readLog([bin, ...args], { cwd: home(), on: null, timeout: 60000 }, run),
  });
}

// Sends `item` to `target` (from agentsFor). Says whether a CI log went with it.
export async function sendItemToAgent(item, target, { intent = "review", repoPath = "" } = {}) {
  const failed = intent === "fix-ci" ? await failedOn(item, repoPath) : [];
  // A shell would run the text, which others wrote. The list of panes can be a second old, so agent-send.mjs looks again.
  const prompt = buildForgeAgentPrompt(item, { intent, failed, repoPath });
  const { ok, said } = await sendToAgent("git-panel", target.address, prompt, { states: "idle,done,working", ms: 10000 });
  if (!ok) throw new Error(said);
  return { hasLog: failed.some((c) => c.log) };
}
