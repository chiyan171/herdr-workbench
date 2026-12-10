// Branch review uses only full ref names and immutable commit IDs. All git reads are
// supplied by the pane, which knows the repository and machine that opened it.
export const branchName = (ref) => ref.replace(/^refs\/(heads|remotes)\//, "");
export const storeKey = (req) => "git-diff.review." + JSON.stringify([req.on ?? null, req.root, req.source.branch, req.source.base]);
export const oid = (s) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s || "");
// What tells one source from another: in a viewed mark, and when a request for what is shown
// comes again. A comparison of two commits is named by both: by the newer one alone it would
// share the marks of that commit against its parent.
export const sourceKey = (s) => (s.kind === "work" ? "work" : s.kind === "compare" ? `${s.from}..${s.to}` : s.sha);
// The two revisions a commit, a stash or a comparison is read between: [older, newer]. The
// older one is null for a first commit. A comparison takes commit IDs only: a request comes
// from shared state, and what it names is an argument of git.
export function sourceEnds(s) {
  if (s.kind !== "compare") return [s.kind === "stash" ? `${s.sha}^1` : s.parent ?? null, s.sha];
  if (!oid(s.from) || !oid(s.to) || s.from === s.to) throw new Error("Choose two commits to compare.");
  return [s.from, s.to];
}
export const patchArgs = (from, tip, path) => ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "-U3", from, tip, "--", path];

export async function range(git, source, checkpoint, scope = "auto") {
  const resolve = async (ref) => {
    if (!/^refs\/(heads|remotes)\//.test(ref)) throw new Error("Choose a local or remote branch.");
    const result = await git(["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]);
    if (result.code || !oid(result.stdout.trim())) throw new Error("Branch is unavailable: " + branchName(ref));
    return result.stdout.trim();
  };
  const [tip, base] = await Promise.all([resolve(source.branch), resolve(source.base)]);
  const forkResult = await git(["merge-base", base, tip]);
  if (forkResult.code || !oid(forkResult.stdout.trim())) throw new Error("These branches have no readable common ancestor.");
  const fork = forkResult.stdout.trim();
  let notice = "", since = false;
  if (checkpoint) {
    if (checkpoint.fork !== fork) notice = "The common ancestor changed. Showing the whole branch.";
    else if (checkpoint.tip === tip) notice = "This revision was marked reviewed.";
    else if (oid(checkpoint.tip) && (await git(["merge-base", "--is-ancestor", checkpoint.tip, tip])).code === 0) since = true;
    else notice = "The reviewed commit is outside this history. Showing the whole branch.";
  }
  const incremental = since && scope !== "full";
  return { tip, fork, checkpoint, since, incremental, from: incremental ? checkpoint.tip : fork, notice };
}

// --raw --no-abbrev --no-renames -z: modes and both blob IDs change whenever that
// file's diff changes, including mode-only changes, binary files, and long lines.
export function rawFiles(text) {
  const fields = text.split("\0"), out = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i];
    if (!meta.startsWith(":")) continue;
    const [oldMode, newMode, oldId, newId, mark] = meta.slice(1).split(" ");
    const before = oldMode + ":" + oldId, after = newMode + ":" + newId;
    out.set(fields[i + 1], { before, after, signature: before + " " + after, mark });
  }
  return out;
}

// Seeing an incremental diff completes the full diff only when the file was unchanged
// at the checkpoint, or the reader had already marked its earlier full diff viewed.
export function markSince(viewed, file, fullKey) {
  const full = file.full;
  if (full && (full.before === file.before || viewed[fullKey] === full.before + " " + file.before))
    viewed[fullKey] = full.signature;
}

// Only changed lines can receive feedback. Keep their original text (tabs included)
// and the nearest unchanged or changed lines on the same side within this hunk.
export function anchors(patch) {
  const lines = new Map();
  for (const hunk of patch.hunks) {
    for (const side of ["old", "new"]) {
      const take = side === "new" ? "+" : "-";
      const list = hunk.lines.filter((l) => l.kind === take || l.kind === " ");
      const start = side === "new" ? hunk.next : hunk.old;
      for (let i = 0; i < list.length; i++) {
        if (list[i].kind !== take || list[i].original == null) continue;
        const at = { side, line: start + i, text: list[i].original,
          before: list[i - 1]?.original ?? null, after: list[i + 1]?.original ?? null };
        lines.set(side + at.line, at);
      }
    }
  }
  return lines;
}

export function relocate(anchor, candidates) {
  let match = null;
  for (const line of candidates.values()) {
    if (line.side !== anchor.side || line.text !== anchor.text) continue;
    if (anchor.before !== null && anchor.before !== line.before) continue;
    if (anchor.after !== null && anchor.after !== line.after) continue;
    if (match) return null;
    match = line;
  }
  return match;
}

export function feedback(source, tip, notes) {
  return [`Review of ${branchName(source.branch)} against ${branchName(source.base)} at ${tip}`, ...notes.map(({ note, line }) =>
    `${JSON.stringify(note.path)}:${line} (${note.anchor.side} side, originally ${note.revision.slice(0, 12)})\n> ${note.anchor.text}\n${note.body}`)].join("\n\n");
}

// Universal notes store key across ALL diff modes (branch reuses legacy storeKey for 100% compatibility).
export function notesStoreKey(req) {
  if (!req?.source) return null;
  if (req.source.kind === "branch") return storeKey(req);
  return "git-diff.notes." + JSON.stringify([req.on ?? null, req.root ?? "", sourceKey(req.source)]);
}

// HEAD-aware viewed key: in work mode, bind to current HEAD OID so switching branches/commits
// never falsely matches stale viewed marks when add/del counts coincide.
export function viewedKey(req, file, headOid = "") {
  const on = req?.on ?? "";
  const root = req?.root ?? "";
  const src = req?.source;
  const scope = src?.kind === "work" ? `work:${headOid || "no-head"}` : sourceKey(src ?? { kind: "work" });
  return `${on}|${root}|${scope}|${file?.group ?? ""}|${file?.path ?? ""}`;
}

// Rank live Agent terminals for direct review dispatch:
// active space/tab > same machine > cwd prefix match > idle/done > working > blocked.
export function rankAgentTargets(terminalsList = [], ctx = {}) {
  const { spaceId = null, tabId = null, cwd = "", on = null } = ctx;
  const normCwd = String(cwd || "").replace(/\/+$/, "");
  const out = [];
  for (const t of terminalsList ?? []) {
    if (!t || t.state === "exited") continue;
    const addr = String(t.address ?? t.id ?? "").trim();
    if (!addr) continue;
    const mach = t.machine ?? (addr.includes("/") ? addr.split("/")[0] : null);
    const sameMachine = (mach ?? null) === (on ?? null);
    const tCwd = String(t.cwd || "").replace(/\/+$/, "");
    const cwdMatch = Boolean(normCwd && tCwd && (tCwd === normCwd || tCwd.startsWith(normCwd + "/") || normCwd.startsWith(tCwd + "/")));
    const isAgent = Boolean(t.agent);
    const status = String(t.status || "").toLowerCase();
    const ready = status === "idle" || status === "done" || status === "";
    const blocked = status === "blocked";
    let score = 0;
    if (isAgent) score += 100;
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
      agent: t.agent || "",
      status: status || "idle",
      title: t.title || t.agent || addr,
      cwd: tCwd,
      isAgent,
      ready,
      blocked,
      score,
    });
  }
  out.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  return out;
}

// Mode-agnostic review prompt formatter for direct Agent dispatch / clipboard.
export function formatReviewPrompt(source, tip, notes, opts = {}) {
  if (source?.kind === "branch" && !opts.structured) {
    return feedback(source, tip || "HEAD", notes);
  }
  const rootName = opts.root ? String(opts.root).split("/").filter(Boolean).pop() : "";
  const header = !source
    ? "[Code Review Notes]"
    : source.kind === "branch"
      ? `[Code Review · ${branchName(source.branch)} vs ${branchName(source.base)} @ ${String(tip || "").slice(0, 12)}]`
      : source.kind === "work"
        ? `[Code Review · Uncommitted changes${rootName ? ` (${rootName})` : ""}${tip ? ` @ ${String(tip).slice(0, 12)}` : ""}]`
        : source.kind === "compare"
          ? `[Code Review · Compare ${String(source.from || "").slice(0, 7)}..${String(source.to || "").slice(0, 7)}]`
          : `[Code Review · ${source.kind === "stash" ? "Stash" : "Commit"} ${String(source.sha || tip || "").slice(0, 12)}]`;
  const items = (notes ?? []).map(({ note, line }, idx) => {
    const loc = `${note.path}:${line ?? note.anchor?.line ?? 1}`;
    const side = note.anchor?.side === "old" ? "deleted/old" : "added/new";
    const snippet = String(note.anchor?.text ?? "").trim();
    return `${idx + 1}. \`${loc}\` (${side})\n> ${snippet || "(empty line)"}\n${note.body}`;
  });
  return [header, ...items, "请根据以上批注逐条检查代码并直接修复，完成后简要汇报改动点。"].join("\n\n");
}

// Filter sidebar file groups by Viewed status, dropping groups that become empty.
export function filterFilesForSidebar(groups, isViewedFn, hideViewed) {
  if (!hideViewed) return groups ?? [];
  const out = [];
  for (const g of groups ?? []) {
    const files = (g.files ?? []).filter((f) => !isViewedFn({ ...f, group: g.id }));
    if (files.length) out.push({ ...g, files });
  }
  return out;
}

export function countNotesByFile(notes) {
  const map = new Map();
  for (const n of notes ?? []) {
    if (!n?.path) continue;
    map.set(n.path, (map.get(n.path) ?? 0) + 1);
  }
  return map;
}

export function countNotesByLine(notes, path) {
  const map = new Map();
  if (!path) return map;
  for (const n of notes ?? []) {
    if (n?.path !== path || !n.anchor) continue;
    const k = `${n.anchor.side}${n.anchor.line}`;
    map.set(k, (map.get(k) ?? 0) + 1);
  }
  return map;
}

const hardSpaces = (text) => (text.includes(" ") ? text.replace(/ /g, "\u00a0") : text);

// Lazy O(1) per-visible-row styling with pre-baked non-breaking spaces.
// Replaces eager whole-file styleRows() (>200x faster open on large diffs).
export function ensureLineStyle(doc, line, diffMod, syntaxMod, wordsBudget = 6000000) {
  if (!doc || !line || typeof line.text !== "string") return null;
  const key = line.pair == null ? line.text : `${line.text}\0${line.pair}`;
  let entry = doc.styles.get(key);
  if (entry) return entry;
  let marks = null, colors = [];
  if (line.pair != null) {
    doc.wordsSpent = (doc.wordsSpent ?? 0) + Math.min(line.text.length, 600) * Math.min(line.pair.length, 600);
    if (doc.wordsSpent <= wordsBudget) marks = diffMod.words(line.text, line.pair);
  }
  if (doc.grammar && line.text.length <= 400 && line.text.length <= (doc.colorLeft ?? 0)) {
    doc.colorLeft -= line.text.length;
    colors = syntaxMod.spans(line.text, doc.grammar);
  }
  const pieces = syntaxMod.colorPieces(line.text, marks, colors);
  entry = pieces
    ? { pieces, hardPieces: pieces.map((p) => ({ ...p, hardText: hardSpaces(p.text) })), hardText: null }
    : { pieces: null, hardPieces: null, hardText: hardSpaces(line.text) || "\u00a0" };
  doc.styles.set(key, entry);
  return entry;
}
