// How the helpers of the Git panel (review-cli.mjs, pr-cli.mjs) talk to one server: `gh api` or `glab api`, with the account
// the panel has for the repository. What is sent goes through stdin.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { envFor, readForgeConfig } from "./account-env.mjs";
import { splitRepo } from "./review-core.js";

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };

// kind: "refused" and "offline" were certainly not done. "unknown": nobody can tell.
export class Trouble extends Error {
  constructor(kind, message, more) { super(message); this.kind = kind; Object.assign(this, more); }
}

const words = (v) => (v == null ? "" : typeof v === "string" ? v : Array.isArray(v) ? v.map(words).join("; ") : typeof v === "object" ? (v.message ? words(v.message) : Object.entries(v).map(([k, x]) => `${k} ${words(x)}`).join("; ")) : String(v));

/**
 * The server of `repo` (as forge-core.js names it). `dir`: the job's folder in the panel's data. `bin`: gh or glab.
 * A call goes out as the account of `repo`, or of the repository `about` when it is about another one.
 */
export function connect({ dir, bin, provider, repo }) {
  const gitlab = provider === "gitlab", NAME = gitlab ? "GitLab" : "GitHub", at = splitRepo(provider, repo);
  let accounts = null;
  const envOf = async (about) => {
    accounts ??= readForgeConfig(path.join(dir, "..", "forge-config.json")).catch(() => { throw new Trouble("refused", "读不到 Git 面板的账号，什么也没有发出"); });
    return envFor(await accounts, provider, about);
  };
  /** Where the API has a repository of this server, by its path there. */
  const project = (where) => (gitlab ? `projects/${encodeURIComponent(where)}` : `repos/${where.split("/").map(encodeURIComponent).join("/")}`);

  async function api(method, where, body, about = repo) {
    const env = await envOf(about);
    const args = ["api", "--hostname", at.host, "--method", method, ...(body ? ["--header", "Content-Type: application/json", "--input", "-"] : []), where];
    return new Promise((done, fail) => {
      const child = execFile(bin, args, { env, cwd: os.homedir(), timeout: 45000, maxBuffer: 1 << 27, windowsHide: true, encoding: "utf8" }, (error, stdout, stderr) => {
        let said = null;
        try { said = JSON.parse(stdout); } catch { /* an empty answer, or none */ }
        if (!error && (said || !stdout.trim())) return done(said);
        if (error?.code === "ENOENT") return fail(new Trouble("offline", `没有安装 ${gitlab ? "glab" : "gh"}`));
        const status = Number(/HTTP (\d{3})/.exec(stderr)?.[1]) || 0;
        const reason = [words(said?.message ?? said?.error), words(said?.errors)].filter(Boolean).join("：") || stderr.trim().split("\n").at(-1) || `没有回应${error?.killed ? "（超时）" : ""}`;
        if (status === 401 || /auth login|not logged in/i.test(stderr)) return fail(new Trouble("refused", `${gitlab ? "glab" : "gh"} 没有登录，或登录已失效：在终端运行 ${gitlab ? "glab" : "gh"} auth login`, { status }));
        // GitHub answers so when it gave up waiting for its own work, which may well be done.
        const gaveUp = !status && /something went wrong|timeout|timed out/i.test(reason);
        if (status >= 400 && status < 500 || (!status && said?.errors && !gaveUp)) return fail(new Trouble("refused", `${NAME} 拒绝了：${reason}`, { status: status || 200 }));
        if (/dial tcp|no such host|connection refused|network is unreachable/i.test(stderr)) return fail(new Trouble("offline", `连不上 ${at.host}：${reason}`));
        fail(new Trouble("unknown", `${NAME} 没有正常回应：${reason}`, { status }));
      });
      child.stdin.on("error", () => { /* it ended without reading: its exit says why */ });
      child.stdin.end(body ? JSON.stringify(body) : "");
    });
  }
  async function graphql(query, variables, about) {
    const said = await api("POST", "graphql", { query, variables }, about);
    if (!said?.data) throw new Trouble("unknown", `${NAME} 没有正常回应`);
    return said.data;
  }
  async function pages(where) {
    const all = [];
    for (let page = 1; ; page++) {
      const list = await api("GET", `${where}${where.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      all.push(...list);
      if (list.length < 100) return all;
    }
  }
  return { gitlab, NAME, at, project, api, graphql, pages };
}
