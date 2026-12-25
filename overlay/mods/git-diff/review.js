// Branch review uses only full ref names and immutable commit IDs. All git reads are
// supplied by the pane, which knows the repository and machine that opened it.
import { prId, reviewKey } from "./pr-store.js";

export const branchName = (ref) => ref.replace(/^refs\/(heads|remotes)\//, "");
export const storeKey = (req) => (req.source.kind === "pr" ? reviewKey(req.source) : "git-diff.review." + JSON.stringify([req.on ?? null, req.root, req.source.branch, req.source.base]));
export const oid = (s) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s || "");
// What tells one source from another: in a viewed mark, and when a request for what is shown
// comes again. A comparison of two commits is named by both: by the newer one alone it would
// share the marks of that commit against its parent.
export const sourceKey = (s) => (s.kind === "work" ? "work" : s.kind === "compare" ? `${s.from}..${s.to}` : s.kind === "pr" ? prId(s) : s.sha);
// The two revisions a commit, a stash or a comparison is read between: [older, newer]. The
// older one is null for a first commit. A comparison takes commit IDs only: a request comes
// from shared state, and what it names is an argument of git.
export function sourceEnds(s) {
  if (s.kind !== "compare") return [s.kind === "stash" ? `${s.sha}^1` : s.parent ?? null, s.sha];
  if (!oid(s.from) || !oid(s.to) || s.from === s.to) throw new Error("Choose two commits to compare.");
  return [s.from, s.to];
}
export const patchArgs = (path, ...range) => ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "-U3", ...range, "--", path];

// The diff of a pull request as its server makes it: a comment on a line that is not in that one is refused.
export const pullPatchArgs = (f, ...range) => ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "--diff-algorithm=myers", "-U3",
  ...range, "--", ...(f.from ? [f.from] : []), f.path];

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
  return sinceReview(git, { tip, fork: forkResult.stdout.trim() }, checkpoint, scope, {
    fork: "The common ancestor changed. Showing the whole branch.", same: "This revision was marked reviewed.",
    gone: "The reviewed commit is outside this history. Showing the whole branch.",
  });
}

// The range from the revision that was marked reviewed (`checkpoint`), or the whole one, and why (`say`).
async function sinceReview(git, { tip, fork }, checkpoint, scope, say) {
  let notice = "", since = false;
  if (checkpoint) {
    if (checkpoint.fork !== fork) notice = say.fork;
    else if (checkpoint.tip === tip) notice = say.same;
    else if (oid(checkpoint.tip) && (await git(["merge-base", "--is-ancestor", checkpoint.tip, tip])).code === 0) since = true;
    else notice = say.gone;
  }
  const incremental = since && scope !== "full";
  return { tip, fork, checkpoint, since, incremental, from: incremental ? checkpoint.tip : fork, notice };
}

export const SEEN = "这一版已标记看过，没有新的提交";
// The range of a pull request, as range() gives it. The commits that are not here yet come from `source.remote`
// (checked by the Git panel). Of the refs only a private one is made, and it goes again. `pull`: see savedReview.
export async function pullRange(git, source, pull, checkpoint = null, scope = "auto") {
  const { head: tip, base } = pull, name = source.provider === "gitlab" ? "MR" : "PR";
  if (!oid(tip) || !oid(base)) throw new Error(`没有读到这个 ${name} 的提交`);
  const here = async () => (await Promise.all([tip, base].map((id) => git(["cat-file", "-e", id + "^{commit}"])))).every((r) => r.code === 0);
  if (!await here()) {
    const from = source.provider === "gitlab" ? `refs/merge-requests/${Number(source.number)}/head` : `refs/pull/${Number(source.number)}/head`;
    const to = `refs/herdr-tmp/pr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const got = await git(["fetch", "--no-tags", "--no-recurse-submodules", "--", source.remote, `+${from}:${to}`, base], { timeout: 300000 });
    await git(["update-ref", "-d", to]);
    if (got.code) throw new Error(`没有取到这个 ${name} 的提交：${got.stderr.trim().split("\n").at(-1)}`);
    if (!await here()) throw new Error(`这个 ${name} 刚有了新的提交，请点“刷新”`);
  }
  const fork = source.provider === "gitlab" ? base : (await git(["merge-base", base, tip])).stdout.trim();
  if (!oid(fork)) throw new Error("本地的历史不完整，找不到两个分支的共同起点。请运行 git fetch --unshallow，再点“刷新”");
  return sinceReview(git, { tip, fork }, checkpoint, scope, {
    fork: "分支变基过，或合并了目标分支，不能只看新提交。下面是全部改动", same: SEEN,
    gone: "分支强制推送过，你看过的提交已不在里面，不能只看新提交。下面是全部改动",
  });
}

// --raw --no-abbrev -z: modes and both blob IDs change whenever that
// file's diff changes, including mode-only changes, binary files, and long lines.
// A renamed file has two names, and `from` is the old one.
export function rawFiles(text) {
  const fields = text.split("\0"), out = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i];
    if (!meta.startsWith(":")) continue;
    const [oldMode, newMode, oldId, newId, mark] = meta.slice(1).split(" ");
    const before = oldMode + ":" + oldId, after = newMode + ":" + newId, from = mark[0] === "R" ? fields[++i] : null;
    out.set(fields[i + 1], { before, after, signature: before + " " + after, mark: from ? "R" : mark, ...(from && { from }) });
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

// Only changed lines can receive feedback, and unchanged ones too with `context`. Keep their original text (tabs
// included) and the nearest unchanged or changed lines on the same side within this hunk. `old` and `new` are the
// line's number in both files as a diff counts them, `hunk` and `at` its place.
export function anchors(patch, context = false) {
  const lines = new Map(), equal = new Map();
  patch.hunks.forEach((hunk, h) => {
    let old = hunk.old, next = hunk.next;
    const all = hunk.lines.map(({ kind, original }, at) => ({ kind, original, at, old: kind === "+" ? old : old++, new: kind === "-" ? next : next++ }));
    for (const side of ["old", "new"]) {
      const take = side === "new" ? "+" : "-";
      const list = all.filter((l) => l.kind === take || l.kind === " ");
      list.forEach((l, i) => {
        if ((l.kind !== take && !(context && side === "new")) || l.original == null) return;
        const at = { side, line: l[side], text: l.original, before: list[i - 1]?.original ?? null, after: list[i + 1]?.original ?? null };
        // Which one of how many equal lines this is: relocate() reads it.
        const key = JSON.stringify([side, at.before, at.text, at.after]), twins = equal.get(key) ?? { of: 0 };
        equal.set(key, twins);
        at.nth = twins.of++; at.twins = twins;
        lines.set(side + at.line, context ? { ...at, kind: l.kind, old: l.old, new: l.new, hunk: h, at: l.at } : at);
      });
    }
  });
  return lines;
}

const MOST_LINES = 60; // of one comment

// The lines over `line` in its hunk, the nearest first: a comment can begin at one of them. `lines`: anchors(…, true).
export const linesOver = (line, lines) => [...lines.values()].filter((l) => l.hunk === line.hunk && l.at < line.at && l.at > line.at - MOST_LINES).sort((a, b) => b.at - a.at);

const number = ({ kind, old, new: next }) => ({ kind, old, new: next });
// A comment for the pull request, not sent yet. `start`: its first line when it has several.
export const draftAt = (range, f, line, start) => ({
  path: f.path, anchor: line, start: start ?? null, why: null,
  at: { tip: range.tip, fork: range.fork, path: f.path, oldPath: f.from ?? f.path, line: number(line), start: start ? number(start) : null },
});

const MOST_AROUND = 200;
// Where line `n` of the text `was` is in the text `now`: { line }, or { many } when that can't be told. The lines over it are read up to
// where they are there only once, and so are those under it: both must lead to the same line. Equal blocks lead to two.
export function follow(n, was, now) {
  if (was == null || now == null) return {};
  if (was === now) return { line: n };
  const a = was.split("\n"), b = now.split("\n"), at = n - 1;
  const lead = (step) => {
    let old = [...a.keys()], here = [...b.keys()], k = 0;
    const same = (list) => (i) => list[i + k * step] === a[at + k * step];
    do { old = old.filter(same(a)); here = here.filter(same(b)); k++; } while ((k < 2 || old.length > 1) && k < MOST_AROUND);
    return { here, near: k === 2, once: old.length === 1 };
  };
  const over = lead(-1), under = lead(1), all = [...new Set([...over.here, ...under.here])];
  // An edit beside the line leaves it the other neighbour, which must be enough to know it.
  const sure = all.length === 1 && [over, under].every((x, i, both) => x.once && (x.here.length || both[1 - i].near));
  return sure ? { line: all[0] + 1 } : { many: all.length > 0 };
}

// The draft on the same lines of a newer version, or with `why` it has none there. `f`: its file now. `lines`: anchors(…, true).
// `text(commit, path)`: a whole file, or null.
export async function moveDraft(draft, range, f, lines, text) {
  const was = draft.at ?? draft.was ?? {}, lost = (why) => ({ ...draft, at: null, was, why });
  if (!f) return lost("这个文件已经不在差异里");
  const read = (at, side) => (side === "old" ? text(at.fork, at.oldPath) : text(at.tip, at.path)), to = { ...range, path: f.path, oldPath: f.from ?? f.path };
  let many = false;
  const find = async ({ side, line }) => {
    const found = follow(line, await read(was, side), await read(to, side));
    many ||= Boolean(found.many);
    return lines.get(side + found.line);
  };
  const line = await find(draft.anchor), start = draft.start && await find(draft.start);
  if (line && (!draft.start || (start?.hunk === line.hunk && start.at < line.at))) return { ...draft, ...draftAt(range, f, line, start) };
  return lost(many ? "新的提交里不止一处有这段代码，分不清是哪一处" : "这一行在新的提交里变了，找不到原来的位置");
}

// Where the line of a note is among `lines` now (from anchors), or null when that can't be told.
export function relocate(anchor, lines) {
  const same = [...lines.values()].filter((l) => l.side === anchor.side && l.text === anchor.text);
  const both = same.filter((l) => ["before", "after"].every((k) => anchor[k] === null || anchor[k] === l[k]));
  // An edit beside the line leaves it one of its neighbours.
  const found = both.length ? both : same.filter((l) => ["before", "after"].some((k) => anchor[k] !== null && anchor[k] === l[k]));
  // With more or fewer equal ones than there were, nobody knows which it is.
  if (found.length === (anchor.twins?.of ?? 1)) return found[anchor.nth ?? 0];
  // A removed line keeps its number, whatever a diff without whitespace said is beside it.
  return anchor.side === "old" ? same.find((l) => l.line === anchor.line) ?? null : null;
}

export function feedback(source, tip, notes) {
  return [`Review of ${branchName(source.branch)} against ${branchName(source.base)} at ${tip}`, ...notes.map(({ note, line }) =>
    `${JSON.stringify(note.path)}:${line} (${note.anchor.side} side, originally ${note.revision.slice(0, 12)})\n> ${note.anchor.text}\n${note.body}`)].join("\n\n");
}

// Universal notes store key across ALL diff modes (branch reuses legacy storeKey for 100% compatibility).
export function notesStoreKey(req) {
  if (!req?.source) return null;
  if (req.source.kind === "branch" || req.source.kind === "pr") return storeKey(req);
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

// Mode-agnostic review prompt formatter for direct Agent dispatch / clipboard. It is typed into a terminal: nothing in the
// code, a name or a note can steer that.
export const formatReviewPrompt = (...args) => reviewPrompt(...args).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
function reviewPrompt(source, tip, notes, opts = {}) {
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
        : source.kind === "pr"
          ? `[Code Review · ${source.provider === "gitlab" ? "GitLab MR !" : "GitHub PR #"}${Number(source.number)} (${source.repo}) @ ${String(tip || "").slice(0, 12)}]`
        : source.turn
          ? `[Code Review · 一轮改动：${source.title}，${source.turn.agent}（${source.turn.terminal}）。改动在工作区里，没有对应的提交]`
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

// `lines`: the changed lines that are shown (from anchors).
export function countNotesByLine(notes, path, lines) {
  const map = new Map();
  for (const n of notes ?? []) {
    const at = n?.path === path && n.anchor && relocate(n.anchor, lines);
    if (!at) continue;
    const k = `${at.side}${at.line}`;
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
