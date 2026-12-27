// Single parser for user-facing Git errors (especially remote push/fetch/ls-remote stderr).
// Strips terminal hints, blank `remote:` banner lines, and decorative separators so toasts show the real cause.

const isBlankRemoteBanner = (l) => /^remote:\s*(?:[=\-*_~#]{4,})?\s*$/.test(l);

export function formatGitError(r, fallback = "git command failed") {
  const lines = `${r?.stderr ?? ""}\n${r?.stdout ?? ""}`.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("hint:"));
  if (lines.some((l) => l.includes("would be overwritten"))) return "Uncommitted changes would be overwritten: commit or stash them first";
  const why = lines.filter((l) => !/^(error: failed to push some refs|fatal: Could not read from remote repository|To )/.test(l) && !isBlankRemoteBanner(l));
  const rejected = why.find((l) => l.includes("rejected]"));
  const remote = why.filter((l) => /^remote: *\S/.test(l)).map((l) => l.replace(/^remote: */, ""));
  const nonBlank = lines.find((l) => !isBlankRemoteBanner(l));
  const said = why.find((l) => /^(fatal|error):/.test(l))
    ?? (rejected ? [rejected.replace(/^! */, ""), ...remote.slice(0, 3)].join(" · ") : (remote.length ? remote.slice(0, 3).join(" · ") : why[0] ?? nonBlank));
  return said ? said.replace(/^(fatal|error): /, "") : fallback;
}
