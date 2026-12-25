// The accounts of the Git panel for a program that runs without it (node only; the panel itself has forge-cli.js).
//   const env = envFor(await readForgeConfig(file), provider, repo);
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { accountFor, serverOf, withFound } from "./forge-account.js";
import { buildForgeEnvPairs, extractLocalForgeDefaults, normalizeForgeConfig, repoMatchesConfiguredHost } from "./forge-core.js";

const read = (...names) => { try { return fs.readFileSync(path.join(...names), "utf8"); } catch { return null; } };
const json = (s) => { try { return JSON.parse(s); } catch { return undefined; } };

export async function readForgeConfig(file, home = os.homedir()) {
  let saved = json(read(file));
  // The panel may be writing it. Going on without it would act as somebody else.
  for (let left = 20; saved === undefined; saved = json(read(file))) {
    if (!left--) throw new Error(`the accounts in ${file} cannot be read`);
    await sleep(50);
  }
  return withFound(normalizeForgeConfig(saved), extractLocalForgeDefaults({
    magpieLibrary: json(read(home, ".config/magpie/library.json")),
    glabConfigYml: read(home, "Library/Application Support/glab-cli/config.yml") || read(home, ".config/glab-cli/config.yml") || read(home, "AppData/Roaming/glab-cli/config.yml") || "",
  }));
}

/** The variables for calls about `repo`, and only for those: { GH_TOKEN, … }. */
export const accountEnv = (config, provider, repo) => Object.fromEntries(
  buildForgeEnvPairs(provider, accountFor(config[provider], provider, repo)).map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]));

// A token of the surroundings that gh or glab sends to whatever server a repository names, and the variables that say whose it is.
// (GH_TOKEN and GITHUB_TOKEN are not here: gh itself keeps them for github.com and *.ghe.com.)
const LOOSE = {
  github: { tokens: ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"], server: ["GH_HOST"] },
  gitlab: { tokens: ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"], server: ["GITLAB_HOST", "GITLAB_URI", "GL_HOST"] },
};
/** The surroundings of this program, without a token that is not for `server` (of the repository a call is about, "" when nobody knows). */
export function surroundings(provider, server) {
  const env = { ...process.env }, { tokens, server: names } = LOOSE[provider], its = names.map((n) => env[n]).find(Boolean);
  if (server && !repoMatchesConfiguredHost(`${server}/-/-`, its, provider)) for (const name of tokens) delete env[name];
  return env;
}

/** Everything that a call about `repo` runs with. */
export const envFor = (config, provider, repo) => ({ ...surroundings(provider, serverOf(provider, repo)), ...accountEnv(config, provider, repo) });
