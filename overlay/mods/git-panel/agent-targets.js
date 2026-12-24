// Which agent a text goes to. The same file is in git-diff and git-panel (scripts/sync-shared.mjs).

// Rank live Agent terminals for direct review dispatch. Never a shell: it would run the text.
// active space/tab > same machine > cwd prefix match > idle/done > working > blocked.
export function rankAgentTargets(terminalsList = [], ctx = {}) {
  const { spaceId = null, tabId = null, cwd = "", on = null } = ctx;
  const normCwd = String(cwd || "").replace(/\/+$/, "");
  const out = [];
  for (const t of terminalsList ?? []) {
    if (!t?.program?.agent || t.state === "exited") continue;
    const addr = String(t.address ?? t.id ?? "").trim();
    if (!addr) continue;
    const mach = t.machine ?? (addr.includes("/") ? addr.split("/")[0] : null);
    const sameMachine = (mach ?? null) === (on ?? null);
    const tCwd = String(t.cwd || "").replace(/\/+$/, "");
    const cwdMatch = Boolean(normCwd && tCwd && (tCwd === normCwd || tCwd.startsWith(normCwd + "/") || normCwd.startsWith(tCwd + "/")));
    const status = String(t.status || "").toLowerCase();
    const ready = status === "idle" || status === "done" || status === "";
    const blocked = status === "blocked";
    let score = 0;
    if (sameMachine) score += 60;
    if (tabId && t.tab === tabId) score += 45;
    if (spaceId && t.space === spaceId) score += 35;
    if (cwdMatch) score += 25;
    if (ready) score += 20;
    else if (blocked) score -= 30;
    else score += 5;
    out.push({
      address: addr,
      pane: t.pane ?? null,
      tab: t.tab ?? null,
      space: t.space ?? null,
      machine: mach ?? null,
      status: status || "idle",
      title: t.title || t.program.name || addr,
      cwd: tCwd,
      ready,
      blocked,
      score,
    });
  }
  out.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  return out;
}
