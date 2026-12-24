// The accounts of the Git panel for a program that runs without it (node only; the panel itself has forge-cli.js).
//   const env = { ...process.env, ...accountEnv(await readForgeConfig(file), provider, repo) };
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { accountFor, withFound } from "./forge-account.js";
import { buildForgeEnvPairs, extractLocalForgeDefaults, normalizeForgeConfig } from "./forge-core.js";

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
