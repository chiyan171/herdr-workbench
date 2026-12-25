// Which account of the Git panel a repository uses: the one bound to it, else the one bound to its owner (on GitLab the
// nearest group), else the active one. This is the only place for that rule: the panel (forge-cli.js) and the programs that
// work without it (account-env.mjs) both ask here. A binding is { "<server>/<path>": "<id of a profile>" }.
import { normalizeForgeConfig, repoMatchesConfiguredHost } from "./forge-core.js";

/** What `repo` can be bound by, the most exact first: itself, then its owner or each group above it. */
export function bindPlaces(provider, repo) {
  const parts = String(repo ?? "").trim().replace(/^https?:\/\//i, "").replace(/\.git\/?$/i, "").toLowerCase().split("/").filter(Boolean);
  if (parts.length < 2) return [];
  if (parts.length === 2) parts.unshift(provider === "gitlab" ? "gitlab.com" : "github.com");
  return parts.slice(1).map((_, i) => parts.slice(0, parts.length - i).join("/"));
}

/** The server that a call about `repo` goes to, "" when it names none. */
export const serverOf = (provider, repo) => bindPlaces(provider, repo)[0]?.split("/")[0] ?? "";

/** The account of `repo`. `config`: one provider's part of the config. `boundBy`: the place that chose it, null when it is just the active one. */
export function accountOf(config, provider, repo) {
  for (const place of bindPlaces(provider, repo)) {
    const profile = config.profiles.find((p) => p.id === config.bindings[place]);
    if (profile && repoMatchesConfiguredHost(repo, profile.host, provider)) return { ...config, ...profile, host: place.split("/")[0], boundBy: place };
  }
  return { ...config, ...config.profiles.find((p) => p.id === config.activeProfileId), boundBy: null };
}

/** The same, without server and token when they are not for the server of `repo`: the token of one server never goes to another. */
export function accountFor(config, provider, repo) {
  const account = accountOf(config, provider, repo);
  return repoMatchesConfiguredHost(repo, account.host, provider) ? account : { ...account, host: "", token: "" };
}

/** `config` with `place` bound to the profile `id`, or no longer bound. */
export function bindAccount(config, place, id) {
  const { [place]: _was, ...others } = config.bindings;
  return { ...config, bindings: id ? { ...others, [place]: id } : others };
}

/** The whole config, with the server that glab or Magpie knows (extractLocalForgeDefaults) where the active account names none. A token
 * without a server is for the public one, as the form says: it never goes to a server that somebody else named. */
export function withFound(config, found) {
  const fill = (mine, its) => (mine.host || mine.token || !its.host ? mine : { ...mine, profiles: mine.profiles.map((p) => (p.id === mine.activeProfileId ? { ...p, host: its.host, token: p.token || its.token } : p)) });
  return normalizeForgeConfig({ github: fill(config.github, found.github), gitlab: fill(config.gitlab, found.gitlab) });
}

/** The servers of all accounts, to tell what a remote is (parseRemoteUrl). */
export const accountHosts = (config) => ({ github: config.github.profiles.map((p) => p.host), gitlab: config.gitlab.profiles.map((p) => p.host) });
