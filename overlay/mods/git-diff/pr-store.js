// What the diff pane and the Git panel share about the review of a pull request ({ provider, repo, number }).
// The same file is in git-diff and git-panel (scripts/sync-shared.mjs).
import { mkdir, readFile, writeFile } from "fs/promises";
import { findNodeBin } from "./platform-runtime.js";
import { findToolBin } from "./tool-bin.js";

export const prId = (pr) => encodeURIComponent(`${pr.provider}/${pr.repo}/${pr.number}`.toLowerCase());
// Shared state, which Herdr keeps on disk: { checkpoint, viewed, notes (for an agent), drafts (for the pull request),
// body, event, sendId, replies: { <thread>: text } }. A draft: { id, body, path, anchor, start, at, why }, see review.js.
export const reviewKey = (pr) => `git-diff.review.${prId(pr)}`;
// Set when what is on disk is newer than what a pane read.
export const READ_AGAIN = "git-diff.pr-read-again";

const folder = (appHome) => `${appHome}/data/git-panel/pr-review`;

/** What was last read of it (review-cli.mjs `load`), or null. */
export async function savedReview(appHome, pr) {
  try { return JSON.parse(await readFile(`${folder(appHome)}/${prId(pr)}.json`, "utf8")); } catch { return null; }
}

/** Runs an `op` of review-cli.mjs. `at`: { exec, home, appHome, platform }. Rejects with { kind, refused, sent }. */
export const askReview = (op, pr, more, at) => askHelper("review-cli.mjs", op, pr, more, at);

/** The same for any helper of the Git panel that takes a job file and prints { ok, … }. */
export async function askHelper(helper, op, pr, more, at) {
  const node = await findNodeBin(at);
  if (!node) throw new Error("没有找到 Node.js，不能连接 GitHub 或 GitLab");
  const bin = pr.provider === "gitlab" ? "glab" : "gh", dir = folder(at.appHome);
  const job = { ...more, op, dir, id: prId(pr), pr: { provider: pr.provider, repo: pr.repo, number: pr.number }, bin: (await findToolBin(bin, { ...at, noSubprocess: true })) || bin };
  await mkdir(dir, { recursive: true }).catch(() => {});
  const file = `${dir}/job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.json`;
  await writeFile(file, JSON.stringify(job), "utf8");
  const r = await at.exec(node, [`${at.appHome}/mods/git-panel/${helper}`, file], { cwd: at.home, timeout: 300000 });
  let said;
  try { said = JSON.parse(r.stdout); } catch { throw new Error((r.stderr || r.stdout || "连接 GitHub 或 GitLab 的程序没有回应").trim().split("\n").at(-1)); }
  if (!said.ok) throw Object.assign(new Error(said.error.message), said.error);
  return said;
}

/** `state` without the drafts that went out, whichever window sent them. `sent`: their ids. */
export function withoutSent(state, sent) {
  const gone = new Set(sent ?? []), drafts = (state?.drafts ?? []).filter((d) => !gone.has(d.id));
  const bodyWent = Boolean(state?.sendId && gone.has(state.sendId));
  if (!bodyWent && drafts.length === (state?.drafts ?? []).length) return state;
  return { ...state, drafts, ...(bodyWent && { body: "", event: null, sendId: null }) };
}
