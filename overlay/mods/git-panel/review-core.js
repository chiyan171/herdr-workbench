// A review of a pull request in one shape for GitHub and GitLab. Runs in the app and under node.
//
// A thread: { id, path (null: about no file), side ("old" | "new" | null: the whole file), line, startLine,
//   resolved, outdated, canResolve, canReply, replyTo, comments: [{ id, author, body, at, url, mine, pending }] }
// Where a comment goes (`at`, from git-diff/review.js): { tip, path, oldPath, line, start }. `line` and `start`
//   (null: one line) are { kind: "+" | "-" | " ", old, new }, the line's number in both files as a diff counts them.

// The host and the path of a repository as forge-core.js names it: three parts or more begin with the host.
export function splitRepo(provider, repo) {
  const parts = String(repo ?? "").split("/").filter(Boolean);
  if (parts.length < 2) throw new Error(`没有这个仓库：${repo}`);
  const host = parts.length > 2 ? parts.shift() : provider === "gitlab" ? "gitlab.com" : "github.com";
  return { host, path: parts.join("/") };
}

export const sameText = (a, b) => [a, b].map((s) => String(s ?? "").replace(/\r\n?/g, "\n").trim()).every((s, _i, all) => s === all[0]);

export function githubThread(t) {
  return {
    id: t.id, path: t.path, side: t.subjectType === "FILE" ? null : t.diffSide === "LEFT" ? "old" : "new",
    line: t.line ?? t.originalLine ?? null, startLine: (t.line ? t.startLine : t.originalStartLine) ?? null,
    resolved: t.isResolved, outdated: t.isOutdated,
    canResolve: t.isResolved ? t.viewerCanUnresolve : t.viewerCanResolve, canReply: t.viewerCanReply,
    replyTo: t.comments.nodes[0]?.databaseId ?? null,
    comments: t.comments.nodes.map((c) => ({
      id: String(c.databaseId), author: c.author?.login ?? "ghost", body: c.body, at: c.createdAt, url: c.url, mine: c.viewerDidAuthor, pending: c.state === "PENDING",
    })),
  };
}

// Null for what is no thread: a comment by itself, or what GitLab says of a push or a label.
export function gitlabThread(d, { head, me, url }) {
  const notes = (d.notes ?? []).filter((n) => !n.system), p = notes[0]?.position;
  if (d.individual_note || !notes.length) return null;
  const side = p?.position_type !== "text" ? null : p.new_line != null ? "new" : "old", of = (at) => at?.[`${side}_line`] ?? null;
  const open = notes.filter((n) => n.resolvable), start = of(p?.line_range?.start);
  return {
    id: d.id, path: p ? p.new_path ?? p.old_path : null, side, line: side && of(p), startLine: start !== (side && of(p)) ? start : null,
    resolved: open.length > 0 && open.every((n) => n.resolved),
    // GitLab moves the position to each new version, and leaves it at the old one when the line is gone.
    outdated: Boolean(p) && p.head_sha !== head,
    canResolve: open.length > 0, canReply: true, replyTo: null,
    comments: notes.map((n) => ({ id: String(n.id), author: n.author?.username ?? "ghost", body: n.body, at: n.created_at, url: `${url}#note_${n.id}`, mine: n.author?.username === me, pending: false })),
  };
}

const spot = (l) => (l.kind === "-" ? { side: "LEFT", n: l.old } : { side: "RIGHT", n: l.new });

export function githubComment({ body, at }) {
  const end = spot(at.line), start = at.start && spot(at.start);
  return { path: at.path, body, line: end.n, side: end.side, ...(start && { start_line: start.n, start_side: start.side }) };
}

// `refs`: the merge request's diff_refs. `sha1`: of a text, as hex.
export function gitlabPosition(at, refs, sha1) {
  const numbers = (l) => ({ ...(l.kind !== "+" && { old_line: l.old }), ...(l.kind !== "-" && { new_line: l.new }) });
  const end = (l) => ({ line_code: `${sha1(at.path)}_${l.old}_${l.new}`, ...(l.kind !== " " && { type: l.kind === "+" ? "new" : "old" }), ...numbers(l) });
  return {
    position_type: "text", base_sha: refs.base_sha, start_sha: refs.start_sha, head_sha: refs.head_sha,
    old_path: at.oldPath ?? at.path, new_path: at.path, ...numbers(at.line),
    ...(at.start && { line_range: { start: end(at.start), end: end(at.line) } }),
  };
}

// The lines a patch from GitHub has: "LEFT12", "RIGHT14".
export function patchLines(patch) {
  const out = new Set();
  let left = 0, right = 0;
  for (const line of String(patch ?? "").split("\n")) {
    const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (at) { left = Number(at[1]); right = Number(at[2]); continue; }
    if (line[0] === "+") out.add(`RIGHT${right++}`);
    else if (line[0] === "-") out.add(`LEFT${left++}`);
    else if (line[0] === " ") { out.add(`LEFT${left++}`); out.add(`RIGHT${right++}`); }
  }
  return out;
}

const STATES = { comment: "COMMENTED", approve: "APPROVED", request_changes: "CHANGES_REQUESTED" };

// Whether a review that GitHub has ({ state, body, comments: { totalCount, nodes: [{ path, body }] } }) is what was
// sent: { event, body, comments: [{ path, body }] }. A push can have dismissed a verdict since.
export function isSameReview(there, sent) {
  if ((there.state !== STATES[sent.event] && (there.state !== "DISMISSED" || sent.event === "comment")) || !sameText(there.body, sent.body) || there.comments.totalCount !== sent.comments.length) return false;
  const left = [...sent.comments];
  return there.comments.nodes.every((c) => {
    const at = left.findIndex((s) => s.path === c.path && sameText(s.body, c.body));
    return at >= 0 && left.splice(at, 1);
  });
}
