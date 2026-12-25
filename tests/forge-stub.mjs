#!/usr/bin/env node
// A `gh api` and a `glab api` for tests and for the verify harness, on a real bare repository and a file of state. It is
// strict: what the real API refuses (an unknown field, a line that is not in the diff, an old commit) is refused here.
//   FORGE_STATE=<state.json> node forge-stub.mjs gh|glab api …
// State: { me, repo, number, bare, base, head, title, author, threads, reviews, drafts, viewed, log, faults }. A fault is
// { match, times, how }: `how` "lost" does what was asked and gives no answer, "down" does nothing and gives none, a number
// is that HTTP status. With `blind` no call is answered after it, until a test clears it. With `repos` and `pulls` it also
// knows other pull requests than that one, takes new ones, and answers `pr list` and `pr view`: see forge-land.mjs.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { land } from "./forge-land.mjs";

const [, , program, ...argv] = process.argv, FILE = process.env.FORGE_STATE;
// One call at a time: they share the file.
for (;;) { try { fs.mkdirSync(`${FILE}.lock`); break; } catch (e) { if (e.code !== "EEXIST") throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } }
process.on("exit", () => fs.rmdirSync(`${FILE}.lock`));
const S = JSON.parse(fs.readFileSync(FILE, "utf8"));
const save = () => fs.writeFileSync(FILE, JSON.stringify(S));
const git = (...args) => execFileSync("git", ["--git-dir", S.bare, ...args], { encoding: "utf8", maxBuffer: 1 << 28, timeout: 60000 });
const gitlab = program === "glab";

class Refused extends Error { constructor(status, body) { super(String(status)); this.status = status; this.body = body; } }
const refuse = (status, message, errors) => { throw new Refused(status, { message, ...(errors && { errors }) }); };
const only = (o, keys, status = 422) => { for (const k of Object.keys(o)) if (!keys.includes(k)) refuse(status, `unknown field ${k}`); };
const L = S.repos ? land({ S, refuse, only }) : null;

// ---- the diff, as the server makes it

const fork = () => git("merge-base", S.base, S.head).trim();
let diffs;
function diffOf(name) {
  if (!diffs) {
    diffs = new Map();
    let f = null, left = 0, right = 0, hunk = 0;
    for (const line of git("-c", "core.quotepath=false", "diff", "--find-renames", "-U3", fork(), S.head).split("\n")) {
      if (line.startsWith("diff --git ")) { f = { lines: [], old: null, new: null }; hunk = 0; continue; }
      const path = /^(---|\+\+\+|rename from|rename to) (?:[ab]\/)?(.*?)\t?$/.exec(line);
      if (path && !hunk && path[2] !== "/dev/null") {
        const old = path[1] === "---" || path[1] === "rename from";
        f[old ? "old" : "new"] = path[2];
        if (!old || line.startsWith("---")) diffs.set(path[2], f);
        continue;
      }
      const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      if (at) { left = Number(at[1]); right = Number(at[2]); hunk++; f.lines.push({ mark: "@", text: line, hunk }); continue; }
      if (!hunk || !/^[ +-]/.test(line)) continue;
      f.lines.push({ mark: line[0], text: line, hunk, code: `${left}_${right}`, old: line[0] === "+" ? null : left, new: line[0] === "-" ? null : right });
      if (line[0] !== "+") left++;
      if (line[0] !== "-") right++;
    }
    for (const x of diffs.values()) { x.new ??= x.old; x.old ??= x.new; }
  }
  return diffs.get(name);
}

// ---- GraphQL: enough to refuse a field, an argument or a variable that does not exist

const T = {
  Query: { viewer: "User", repository: "Repository", node: "Node" },
  Mutation: { enablePullRequestAutoMerge: "PullPayload", disablePullRequestAutoMerge: "PullPayload", revertPullRequest: "RevertPayload", resolveReviewThread: "ThreadPayload", unresolveReviewThread: "ThreadPayload", markFileAsViewed: "FilePayload", unmarkFileAsViewed: "FilePayload" },
  User: { login: 1 }, Users: { nodes: "User", totalCount: 1 }, Ref: { name: 1 }, Repository: { nameWithOwner: 1, parent: "Repository", defaultBranchRef: "Ref", assignableUsers: "Users", pullRequest: "PullRequest",
    mergeCommitAllowed: 1, squashMergeAllowed: 1, rebaseMergeAllowed: 1, autoMergeAllowed: 1, viewerPermission: 1, viewerDefaultMergeMethod: 1 }, PageInfo: { hasNextPage: 1, endCursor: 1 },
  PullRequest: { id: 1, title: 1, url: 1, state: 1, isDraft: 1, headRefOid: 1, baseRefOid: 1, headRefName: 1, baseRefName: 1, author: "User", reviews: "Reviews", reviewThreads: "Threads", files: "Files",
    number: 1, isCrossRepository: 1, mergeable: 1, mergeStateStatus: 1, viewerCanEnableAutoMerge: 1, autoMergeRequest: "AutoMerge", isInMergeQueue: 1, isMergeQueueEnabled: 1 },
  AutoMerge: { mergeMethod: 1, enabledBy: "User" }, PullPayload: { clientMutationId: 1, pullRequest: "PullRequest" }, RevertPayload: { clientMutationId: 1, pullRequest: "PullRequest", revertPullRequest: "PullRequest" },
  Reviews: { totalCount: 1, nodes: "Review" }, Review: { databaseId: 1, state: 1, body: 1, url: 1, comments: "Comments" },
  Threads: { pageInfo: "PageInfo", totalCount: 1, nodes: "Thread" },
  Thread: { id: 1, path: 1, line: 1, startLine: 1, originalLine: 1, originalStartLine: 1, diffSide: 1, subjectType: 1, isResolved: 1, isOutdated: 1, viewerCanReply: 1, viewerCanResolve: 1, viewerCanUnresolve: 1, comments: "Comments" },
  Comments: { totalCount: 1, pageInfo: "PageInfo", nodes: "Comment" }, Comment: { databaseId: 1, body: 1, createdAt: 1, url: 1, state: 1, viewerDidAuthor: 1, author: "User", path: 1 },
  Files: { totalCount: 1, pageInfo: "PageInfo", nodes: "File" }, File: { path: 1, viewerViewedState: 1 },
  ThreadPayload: { thread: "Thread", clientMutationId: 1 }, FilePayload: { clientMutationId: 1, pullRequest: "PullRequest" },
};
function parse(text) {
  const tokens = text.match(/\.\.\.|[A-Za-z_]\w*|\$\w+|\d+|"[^"]*"|[{}()[\]:!@,=]/g).filter((x) => x !== ",");
  let i = 0;
  const next = () => tokens[i++], want = (x) => { if (next() !== x) refuse(200, "syntax error", [{ message: `Expected ${x} at ${tokens.slice(i - 3, i + 2).join(" ")}` }]); };
  const value = () => {
    const x = next();
    if (x === "{") { const o = {}; while (tokens[i] !== "}") { const k = next(); want(":"); o[k] = value(); } i++; return o; }
    if (x === "[") { const o = []; while (tokens[i] !== "]") o.push(value()); i++; return o; }
    return x[0] === "$" ? { $: x.slice(1) } : /^\d/.test(x) ? Number(x) : x;
  };
  const args = () => { const o = {}; if (tokens[i] !== "(") return o; i++; while (tokens[i] !== ")") { const k = next(); want(":"); o[k] = value(); } i++; return o; };
  const set = () => {
    const out = [];
    want("{");
    while (tokens[i] !== "}") {
      if (tokens[i] === "...") { i++; want("on"); const on = next(); out.push({ on, set: set() }); continue; }
      let name = next(), alias = name;
      if (tokens[i] === ":") { i++; name = next(); }
      const f = { name, alias, args: args() };
      while (tokens[i] === "@") { i++; const d = next(); f[d] = args().if; }
      if (tokens[i] === "{") f.set = set();
      out.push(f);
    }
    i++;
    return out;
  };
  const kind = next(), vars = {};
  next();
  if (tokens[i] === "(") { i++; while (tokens[i] !== ")") { const k = next().slice(1); want(":"); let type = ""; while (/^[\w![\]]+$/.test(tokens[i]) && tokens[i] !== ")") type += next(); vars[k] = type; } i++; }
  return { kind, vars, set: set() };
}
const fail = (message, type) => { throw new Refused(200, { data: null, errors: [{ message, ...(type && { type }) }] }); };
const page = (list, { first, last, after }) => {
  if (!first && !last || (first ?? last) > 100) fail("Requesting more than 100 records, or no `first` or `last`");
  if (last) return { totalCount: list.length, nodes: list.slice(-last), pageInfo: { hasNextPage: false, endCursor: null } };
  const from = after ? Number(after) : 0, to = from + first;
  return { totalCount: list.length, nodes: list.slice(from, to), pageInfo: { hasNextPage: to < list.length, endCursor: String(to) } };
};
function graphql({ query, variables, ...rest }) {
  if (Object.keys(rest).length) fail("unknown field in the request");
  const q = parse(query);
  for (const [k, type] of Object.entries(q.vars)) {
    const v = variables[k];
    if (v == null ? type.endsWith("!") : typeof v !== { String: "string", ID: "string", GitObjectID: "string", PullRequestMergeMethod: "string", Int: "number", Boolean: "boolean" }[type.replace("!", "")]) fail(`Variable $${k} of type ${type} was provided invalid value`);
  }
  for (const k of Object.keys(variables)) if (!q.vars[k]) fail(`Variable $${k} is not defined`);
  const fill = (v) => (v?.$ ? (v.$ in q.vars ? variables[v.$] : fail(`Variable $${v.$} is not declared`)) : Array.isArray(v) ? v.map(fill) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v);
  const comment = (c) => ({ state: "SUBMITTED", ...c, author: { login: c.author }, viewerDidAuthor: c.author === S.me });
  const thread = (x) => ({ originalLine: x.line, originalStartLine: null, startLine: null, diffSide: "RIGHT", subjectType: "LINE", viewerCanReply: true, ...x, line: x.isOutdated ? null : x.line,
    viewerCanResolve: !x.isResolved, viewerCanUnresolve: x.isResolved, comments: (a) => page(x.comments.map(comment), a) });
  const data = {
    ...L?.mutations(fail),
    viewer: () => ({ login: S.me }),
    node: ({ id }) => thread(S.threads.find((x) => x.id === id) ?? fail("Could not resolve to a node", "NOT_FOUND")),
    repository: ({ owner, name }) => {
      if (L?.repository(`${owner}/${name}`)) return L.repository(`${owner}/${name}`, fail);
      if (`${owner}/${name}` !== S.repo) fail(`Could not resolve to a Repository with the name '${owner}/${name}'.`, "NOT_FOUND");
      return { pullRequest: ({ number }) => (number !== S.number ? fail("Could not resolve to a PullRequest", "NOT_FOUND") : {
        id: "PR_1", title: S.title, url: `https://github.com/${S.repo}/pull/${number}`, state: S.state ?? "OPEN", isDraft: false, headRefOid: S.head, baseRefOid: S.base, headRefName: "feat", baseRefName: "main", author: { login: S.author },
        reviews: ({ states, author, ...a }) => page(S.reviews.filter((r) => (!author || r.author === author) && (!states || states.includes(r.state)))
          .map((r) => ({ ...r, url: `https://github.com/${S.repo}/pull/${number}#pullrequestreview-${r.databaseId}`, comments: (b) => page(r.comments, b) })), a),
        reviewThreads: (a) => page(S.threads.map(thread), a),
        files: (a) => page(paths().map((path) => ({ path, viewerViewedState: !S.viewed[path] ? "UNVIEWED" : S.viewed[path] === content(path) ? "VIEWED" : "DISMISSED" })), a),
      }) };
    },
    resolveReviewThread: ({ input }) => { const x = S.threads.find((y) => y.id === input.threadId) ?? fail("Could not resolve to a node"); x.isResolved = true; return { thread: thread(x) }; },
    unresolveReviewThread: ({ input }) => { const x = S.threads.find((y) => y.id === input.threadId) ?? fail("Could not resolve to a node"); x.isResolved = false; return { thread: thread(x) }; },
    markFileAsViewed: ({ input }) => view(input, true), unmarkFileAsViewed: ({ input }) => view(input, false),
  };
  // A mark is for one content of the file: another one dismisses it.
  const content = (path) => git("diff", "--find-renames", "--raw", "--no-abbrev", fork(), S.head, "--", path);
  const view = ({ pullRequestId, path }, on) => { if (pullRequestId !== "PR_1" || !paths().includes(path)) fail("Could not resolve to a file"); if (on) S.viewed[path] = content(path); else delete S.viewed[path]; return { clientMutationId: null }; };
  const known = () => { try { git("cat-file", "-e", S.head); return true; } catch { return false; } };
  const paths = () => (!known() ? [] : [...new Set(git("diff", "--find-renames", "--name-only", "-z", fork(), S.head).split("\0").filter(Boolean))]);
  const read = (object, type, set) => {
    const out = {};
    for (const f of set) {
      if (f.on) { Object.assign(out, read(object, "Thread", f.set)); continue; }
      const of = T[type][f.name];
      if (!of) fail(`Field '${f.name}' doesn't exist on type '${type}'`);
      if (of === 1 ? f.set : !f.set) fail(`Field '${f.name}' has wrong selections`);
      if (f.include !== undefined && !fill(f.include)) continue;
      const v = typeof object[f.name] === "function" ? object[f.name](fill(f.args)) : object[f.name];
      out[f.alias] = of === 1 || v == null ? v ?? null : Array.isArray(v) ? v.map((x) => read(x, of, f.set)) : read(v, of, f.set);
    }
    return out;
  };
  return { data: read(data, q.kind === "mutation" ? "Mutation" : "Query", q.set) };
}

// ---- GitHub, REST

function github(method, where, body) {
  if (where === "graphql" && method === "POST") return graphql(body);
  const [path, query] = where.split("?"), base = `repos/${S.repo}/pulls/${S.number}`, made = L?.github(method, path, new URLSearchParams(query), body);
  if (made !== undefined) return made;
  if (method === "GET" && path === `${base}/files`) {
    const q = new URLSearchParams(query), per = Number(q.get("per_page") ?? 30), n = Number(q.get("page") ?? 1);
    fork(); diffOf("");
    return [...new Set(diffs.values())].map((f) => ({ filename: f.new, ...(f.lines.length && { patch: f.lines.map((l) => l.text).join("\n") }) })).slice((n - 1) * per, n * per);
  }
  const reply = new RegExp(`^${base}/comments/(\\d+)/replies$`).exec(path);
  if (method === "POST" && reply) {
    only(body, ["body"]);
    if (!body.body?.trim()) refuse(422, "Validation Failed", ["body can't be blank"]);
    const t = S.threads.find((x) => x.comments[0].databaseId === Number(reply[1]));
    if (!t) refuse(404, "Not Found");
    t.comments.push({ databaseId: S.next++, author: S.me, body: body.body, createdAt: "2026-01-02T00:00:00Z", url: "https://github.com/c" });
    return t.comments.at(-1);
  }
  if (method === "POST" && path === `${base}/reviews`) {
    only(body, ["commit_id", "body", "event", "comments"]);
    if (!["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(body.event)) refuse(422, "Validation Failed", ["event is invalid"]);
    if (body.commit_id !== S.head && !git("rev-list", `${S.base}..${S.head}`).includes(body.commit_id)) refuse(422, "Validation Failed", ["commit_id is not part of the pull request"]);
    if (S.reviews.some((r) => r.author === S.me && r.state === "PENDING")) refuse(422, "Unprocessable Entity", ["User can only have one pending review per pull request"]);
    if (S.author === S.me && body.event !== "COMMENT") refuse(422, "Unprocessable Entity", [`Can not ${body.event === "APPROVE" ? "approve" : "request changes on"} your own pull request`]);
    // As documented: "Required when using REQUEST_CHANGES or COMMENT". Tools send "" when there are only comments on lines.
    if (body.event !== "APPROVE" && typeof body.body !== "string") refuse(422, "Validation Failed", ["body is required"]);
    if (body.event === "REQUEST_CHANGES" && !body.body?.trim()) refuse(422, "Validation Failed", ["body can't be blank"]);
    if (body.event === "COMMENT" && !body.body?.trim() && !body.comments?.length) refuse(422, "Validation Failed", ["body can't be blank"]);
    for (const c of body.comments ?? []) {
      only(c, ["path", "body", "line", "side", "start_line", "start_side"]);
      if (typeof c.path !== "string" || typeof c.body !== "string" || !c.body.trim() || !Number.isInteger(c.line) || !["LEFT", "RIGHT"].includes(c.side)) refuse(422, "Invalid request.", ["comment is malformed"]);
      const f = diffOf(c.path), on = (side, n) => f.lines.find((l) => l[side === "LEFT" ? "old" : "new"] === n);
      if (f?.new !== c.path) refuse(422, "Unprocessable Entity", ["Path could not be resolved"]);
      const end = on(c.side, c.line), start = c.start_line === undefined ? null : on(c.start_side, c.start_line);
      if (!end) refuse(422, "Unprocessable Entity", ["Line could not be resolved"]);
      if (c.start_line !== undefined && (!start || start.hunk !== end.hunk || f.lines.indexOf(start) >= f.lines.indexOf(end))) refuse(422, "Unprocessable Entity", ["Start line could not be resolved"]);
    }
    const id = S.next++;
    S.reviews.push({ databaseId: id, author: S.me, state: { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" }[body.event], body: body.body ?? "", comments: (body.comments ?? []).map(({ path, body }) => ({ path, body })), sent: body });
    for (const c of body.comments ?? []) S.threads.push({ id: `T_${S.next}`, path: c.path, line: c.line, startLine: c.start_line ?? null, diffSide: c.side, isResolved: false, isOutdated: false,
      comments: [{ databaseId: S.next++, author: S.me, body: c.body, createdAt: "2026-01-02T00:00:00Z", url: "https://github.com/c" }] });
    return { id, html_url: `https://github.com/${S.repo}/pull/${S.number}#pullrequestreview-${id}` };
  }
  return refuse(404, "Not Found");
}

// ---- GitLab

function position(p) {
  only(p, ["position_type", "base_sha", "start_sha", "head_sha", "old_path", "new_path", "old_line", "new_line", "line_range"], 400);
  const bad = () => refuse(400, '400 Bad request - Note {:line_code=>["can\'t be blank", "must be a valid line code"]}');
  if (p.position_type !== "text" || p.base_sha !== fork() || p.start_sha !== S.base || p.head_sha !== S.head) refuse(400, "400 Bad request - Note {:position=>[\"is incomplete\"]}");
  const f = diffOf(p.new_path);
  if (!f || f.new !== p.new_path || f.old !== p.old_path) bad();
  const find = (l) => f.lines.find((x) => x.mark !== "@" && x.old === (l.old_line ?? null) && x.new === (l.new_line ?? null)), end = find(p);
  if (!end) bad();
  if (p.line_range) {
    const sha = crypto.createHash("sha1").update(p.new_path).digest("hex");
    for (const at of [p.line_range.start, p.line_range.end]) {
      only(at, ["line_code", "type", "old_line", "new_line"], 400);
      const l = find(at);
      if (!l || at.line_code !== `${sha}_${l.code}` || (at.type ?? null) !== ({ "+": "new", "-": "old" }[l.mark] ?? null)) bad();
    }
    if (find(p.line_range.end) !== end || f.lines.indexOf(find(p.line_range.start)) >= f.lines.indexOf(end)) bad();
  }
}
function gitlabApi(method, where, body) {
  const [path, query] = where.split("?"), base = `projects/${encodeURIComponent(S.repo)}/merge_requests/${S.number}`, q = new URLSearchParams(query);
  const list = (all) => { const per = Number(q.get("per_page") ?? 20), n = Number(q.get("page") ?? 1); return all.slice((n - 1) * per, n * per); };
  const note = (d) => ({ id: S.next++, type: d.position ? "DiffNote" : null, body: d.note, author: { username: S.me }, system: false, resolvable: true, resolved: false, created_at: "2026-01-02T00:00:00Z", position: d.position ?? null });
  const publish = (d) => { S.drafts = S.drafts.filter((x) => x !== d); S.threads.push({ id: `d${S.next}`, individual_note: !d.position, notes: [note(d)] }); };
  if (method === "GET" && path === "user") return { username: S.me };
  const made = L?.gitlab(method, path, q, body);
  if (made !== undefined) return made;
  if (!path.startsWith(base)) refuse(404, "404 Project Not Found");
  const rest = path.slice(base.length);
  if (rest === "" && method === "GET") return { iid: S.number, title: S.title, web_url: `https://gitlab.com/${S.repo}/-/merge_requests/${S.number}`, state: "opened", draft: false, author: { username: S.author }, source_branch: "feat", target_branch: "main", sha: S.head, diff_refs: { base_sha: fork(), start_sha: S.base, head_sha: S.head } };
  if (rest === "/discussions" && method === "GET") return list(S.threads);
  if (rest === "/discussions" && method === "POST") {
    only(body, ["body", "position"], 400);
    if (!body.body?.trim()) refuse(400, "400 (Bad request) \"Note {:note=>[can't be blank]}\"");
    if (body.position) position(body.position);
    publish({ note: body.body, position: body.position });
    return S.threads.at(-1);
  }
  const on = /^\/discussions\/([^/]+)(\/notes)?$/.exec(rest);
  if (on) {
    const t = S.threads.find((x) => x.id === on[1]) ?? refuse(404, "404 Discussion Not Found");
    if (method === "POST" && on[2]) { only(body, ["body"], 400); t.notes.push(note({ note: body.body, position: t.notes[0].position })); return t.notes.at(-1); }
    if (method === "PUT" && !on[2] && ["true", "false"].includes(q.get("resolved"))) { for (const n of t.notes) n.resolved = q.get("resolved") === "true"; return t; }
  }
  if (rest.startsWith("/draft_notes")) {
    if (S.noDrafts) refuse(404, "404 Not Found");
    const mine = S.drafts.filter((d) => (d.by ?? S.me) === S.me); // nobody sees the drafts of another account
    if (rest === "/draft_notes" && method === "GET") return list(mine);
    if (rest === "/draft_notes" && method === "POST") {
      only(body, ["note", "position", "in_reply_to_discussion_id", "resolve_discussion"], 400);
      if (!body.note?.trim()) refuse(400, "400 (Bad request) \"Note {:note=>[can't be blank]}\"");
      if (body.position) position(body.position);
      S.drafts.push({ id: S.next++, by: S.me, note: body.note, position: body.position ?? null });
      return S.drafts.at(-1);
    }
    if (rest === "/draft_notes/bulk_publish" && method === "POST") {
      only(body, ["note", "internal", "reviewer_state", "ids"], 400);
      if (body.reviewer_state && !["requested_changes", "reviewed"].includes(body.reviewer_state)) refuse(400, "reviewer_state does not have a valid value");
      for (const d of mine) publish(d);
      if (body.reviewer_state && S.reviewer) S.reviewer = body.reviewer_state;
      return null;
    }
    const one = /^\/draft_notes\/(\d+)(\/publish)?$/.exec(rest), d = one && mine.find((x) => x.id === Number(one[1]));
    if (!d) refuse(404, "404 Draft Note Not Found");
    if (method === "PUT" && one[2]) { publish(d); return null; }
    if (method === "DELETE" && !one[2]) { S.drafts = S.drafts.filter((x) => x !== d); return null; }
  }
  if (rest === "/reviewers") return S.reviewer ? [{ user: { username: S.me }, state: S.reviewer }] : [];
  if (rest === "/approvals") return { user_has_approved: Boolean(S.approved) };
  if (rest === "/approve" && method === "POST") { only(body, ["sha"], 400); if (body.sha !== S.head) refuse(409, "SHA does not match HEAD of source branch"); if (S.approved) refuse(401, "401 Unauthorized"); S.approved = true; return {}; }
  return refuse(404, "404 Not Found");
}

// ---- the command line

const dies = (text, code = 1) => { process.stderr.write(`${text}\n`); process.exit(code); };
if (L && /^[pm]r$/.test(argv[0]) && ["list", "view"].includes(argv[1])) { save(); let said; try { said = L.listed(argv); } catch (e) { dies(e.message); } process.stdout.write(JSON.stringify(said)); process.exit(0); }
if (argv[0] !== "api") dies(`unknown command ${argv[0]}`);
if (argv.slice(1).join(" ") === "user --jq .login") { process.stdout.write(`${S.me}\n`); process.exit(0); } // the list of pull requests asks this
let method = "GET", input = null, where = null, host = null, json = false;
for (let i = 1; i < argv.length; i++) {
  if (argv[i] === "--hostname") host = argv[++i];
  else if (argv[i] === "--method") method = argv[++i];
  else if (argv[i] === "--header") json = argv[++i] === "Content-Type: application/json";
  else if (argv[i] === "--input" && argv[++i] === "-") input = fs.readFileSync(0, "utf8");
  else if (argv[i].startsWith("-") || where) dies(`unknown flag: ${argv[i]}`);
  else where = argv[i];
}
if (host !== (gitlab ? "gitlab.com" : "github.com")) dies(`none of the known hosts: ${host}`);
if (input !== null && !json) dies("HTTP 415");
const name = `${method} ${where}`, what = input && JSON.parse(input);
const token = process.env[gitlab ? "GITLAB_TOKEN" : "GH_TOKEN"];
S.log.push({ name, body: what?.query ? /^\s*\w+ (\w+)/.exec(what.query)[1] : what, ...(what?.variables?.owner && { of: `${what.variables.owner}/${what.variables.name}` }), ...(token && { token }) });
const fault = S.faults?.find((f) => f.times > 0 && new RegExp(f.match).test(typeof S.log.at(-1).body === "string" ? `${name} ${S.log.at(-1).body}` : name));
if (S.blind) { save(); dies(`Post "https://api.${host}/": EOF`); }
if (fault) { fault.times--; S.blind = Boolean(fault.blind); }
if (fault?.how === "down") { save(); dies(`Post "https://api.${host}/": EOF`); }
if (typeof fault?.how === "number") { save(); process.stdout.write('{"message":"Forbidden"}'); dies(`${program}: Forbidden (HTTP ${fault.how})`); }
try {
  const said = gitlab ? gitlabApi(method, where, what) : github(method, where, what);
  save();
  if (fault?.how === "timeout") { process.stdout.write(JSON.stringify({ data: null, errors: [{ message: "Something went wrong while executing your query. This may be the result of a timeout, or it could be a GitHub bug." }] })); dies("gh: Something went wrong while executing your query."); }
  if (fault?.how === "lost") dies(`Post "https://api.${host}/": EOF`);
  if (said !== null) process.stdout.write(JSON.stringify(said));
  // Somebody pushes right after this call: { match, bare, branch, sha }.
  if (S.then && new RegExp(S.then.match).test(typeof S.log.at(-1).body === "string" ? `${name} ${S.log.at(-1).body}` : name)) { execFileSync("git", ["--git-dir", S.then.bare, "update-ref", `refs/heads/${S.then.branch}`, S.then.sha]); S.then = null; save(); }
} catch (e) {
  if (!(e instanceof Refused)) throw e;
  save();
  process.stdout.write(JSON.stringify(e.body));
  dies(`${program}: ${e.body.errors?.map((x) => x.message ?? x).join("; ") || e.body.message}${e.status === 200 ? "" : ` (HTTP ${e.status})`}`);
}
