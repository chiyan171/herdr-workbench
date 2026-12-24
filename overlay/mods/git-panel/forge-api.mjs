// How the helpers of the Git panel (review-cli.mjs, pr-cli.mjs) talk to one server: `gh api` or `glab api`, with the account
// of the panel. What is sent goes through stdin.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildForgeEnvPairs, normalizeForgeConfig, repoMatchesConfiguredHost } from "./forge-core.js";
import { splitRepo } from "./review-core.js";

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };

// kind: "refused" and "offline" were certainly not done. "unknown": nobody can tell.
export class Trouble extends Error {
  constructor(kind, message, more) { super(message); this.kind = kind; Object.assign(this, more); }
}

function account(dir, provider, repo) {
  const config = normalizeForgeConfig(readJson(path.join(dir, "..", "forge-config.json")) ?? {})[provider];
  // The token of one server never goes to another.
  const pairs = buildForgeEnvPairs(provider, repoMatchesConfiguredHost(repo, config.host, provider) ? config : { ...config, host: "", token: "" });
  return { ...process.env, ...Object.fromEntries(pairs.map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)])) };
}

const words = (v) => (v == null ? "" : typeof v === "string" ? v : Array.isArray(v) ? v.map(words).join("; ") : typeof v === "object" ? (v.message ? words(v.message) : Object.entries(v).map(([k, x]) => `${k} ${words(x)}`).join("; ")) : String(v));

/** The server of `repo` (as forge-core.js names it). `dir`: the job's folder in the panel's data. `bin`: gh or glab. */
export function connect({ dir, bin, provider, repo }) {
  const gitlab = provider === "gitlab", NAME = gitlab ? "GitLab" : "GitHub", at = splitRepo(provider, repo), env = account(dir, provider, repo);
  /** Where the API has a repository of this server, by its path there. */
  const project = (where) => (gitlab ? `projects/${encodeURIComponent(where)}` : `repos/${where.split("/").map(encodeURIComponent).join("/")}`);

  function api(method, where, body) {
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
        if (status >= 400 && status < 500 || (!status && said?.errors)) return fail(new Trouble("refused", `${NAME} 拒绝了：${reason}`, { status: status || 200 }));
        if (/dial tcp|no such host|connection refused|network is unreachable/i.test(stderr)) return fail(new Trouble("offline", `连不上 ${at.host}：${reason}`));
        fail(new Trouble("unknown", `${NAME} 没有正常回应：${reason}`, { status }));
      });
      child.stdin.on("error", () => { /* it ended without reading: its exit says why */ });
      child.stdin.end(body ? JSON.stringify(body) : "");
    });
  }
  async function graphql(query, variables) {
    const said = await api("POST", "graphql", { query, variables });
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
