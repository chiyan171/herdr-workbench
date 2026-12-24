#!/usr/bin/env node
// Reads and writes the review of one pull request, through gh or glab and the account of the Git panel.
// usage: node review-cli.mjs <job.json>, which it deletes: { op, dir, id, pr: { provider, repo, number }, bin, … }
//   load     reads the pull request, all of its threads, and on GitHub which files the person has viewed
//   viewed   { nodeId, path, on } marks a file on GitHub
//   reply    { thread, body } and resolve { thread, on }: at once
//   submit   { sendId, event, head, body, comments: [{ id, body, at }] }: all of it, or nothing
// Prints { ok: true, … } or { ok: false, error: { kind, message, refused } }. What it read is left in <dir>/<id>.json for the
// panes. <dir>/<id>.sent.json is written before anything is sent: it outlives a reply that got lost, and this program.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildForgeEnvPairs, normalizeForgeConfig, repoMatchesConfiguredHost } from "./forge-core.js";
import { githubComment, githubThread, gitlabPosition, gitlabThread, isSameReview, patchLines, sameText, splitRepo } from "./review-core.js";

const read = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const job = read(process.argv[2]);
fs.rmSync(process.argv[2], { force: true });
const { provider, repo } = job.pr, number = Number(job.pr.number), gitlab = provider === "gitlab";
const NAME = gitlab ? "GitLab" : "GitHub";
const at = splitRepo(provider, repo);
const project = gitlab ? `projects/${encodeURIComponent(at.path)}` : `repos/${at.path.split("/").map(encodeURIComponent).join("/")}`;
const base = `${project}/${gitlab ? "merge_requests" : "pulls"}/${number}`;
const files = { state: path.join(job.dir, `${job.id}.json`), sent: path.join(job.dir, `${job.id}.sent.json`), lock: path.join(job.dir, `${job.id}.lock`) };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// kind: "refused" and "offline" were certainly not done. "unknown": nobody can tell.
class Trouble extends Error {
  constructor(kind, message, more) { super(message); this.kind = kind; Object.assign(this, more); }
}

async function write(file, value) {
  const temp = `${file}.${process.pid}`, fd = fs.openSync(temp, "w", 0o600);
  fs.writeSync(fd, JSON.stringify(value));
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  for (let i = 0; ; i++) {
    try { return fs.renameSync(temp, file); }
    // Windows refuses while a pane reads the file.
    catch (e) { if (i > 20 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) throw e; await sleep(50); }
  }
}

function account() {
  const config = normalizeForgeConfig(read(path.join(job.dir, "..", "forge-config.json")) ?? {})[provider];
  // The token of one server never goes to another.
  const pairs = buildForgeEnvPairs(provider, repoMatchesConfiguredHost(repo, config.host, provider) ? config : { ...config, host: "", token: "" });
  return { ...process.env, ...Object.fromEntries(pairs.map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)])) };
}
const env = account();

const words = (v) => (v == null ? "" : typeof v === "string" ? v : Array.isArray(v) ? v.map(words).join("; ") : typeof v === "object" ? (v.message ? words(v.message) : Object.entries(v).map(([k, x]) => `${k} ${words(x)}`).join("; ")) : String(v));

function api(method, where, body) {
  const args = ["api", "--hostname", at.host, "--method", method, ...(body ? ["--header", "Content-Type: application/json", "--input", "-"] : []), where];
  return new Promise((done, fail) => {
    const child = execFile(job.bin, args, { env, cwd: os.homedir(), timeout: 45000, maxBuffer: 1 << 27, windowsHide: true, encoding: "utf8" }, (error, stdout, stderr) => {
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

// ---- reading

const COMMENTS = "pageInfo { hasNextPage endCursor } nodes { databaseId body createdAt url state viewerDidAuthor author { login } }";
const LOAD = `query Load($owner: String!, $name: String!, $number: Int!, $after: String) {
  viewer { login }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    id title url state isDraft headRefOid baseRefOid headRefName baseRefName author { login }
    pending: reviews(first: 1, states: [PENDING]) { totalCount }
    reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes {
      id path line startLine originalLine originalStartLine diffSide subjectType isResolved isOutdated viewerCanReply viewerCanResolve viewerCanUnresolve
      comments(first: 50) { ${COMMENTS} }
    } }
  } }
}`;
const FILES = `query Files($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { files(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { path viewerViewedState } } } }
}`;
const MORE = `query More($id: ID!, $after: String) { node(id: $id) { ... on PullRequestReviewThread { comments(first: 100, after: $after) { ${COMMENTS} } } } }`;
const [owner, name] = at.path.split("/");

async function viewedFiles() {
  const out = {};
  for (let after = null; ;) {
    const { pageInfo, nodes } = (await graphql(FILES, { owner, name, number, after })).repository.pullRequest.files;
    for (const f of nodes) if (f.viewerViewedState !== "UNVIEWED") out[f.path] = f.viewerViewedState;
    if (!pageInfo.hasNextPage) return out;
    after = pageInfo.endCursor;
  }
}

async function loadGithub() {
  const threads = [], viewed = viewedFiles();
  viewed.catch(() => { /* said below, unless the threads fail first */ });
  let pr, me, after = null;
  do {
    const got = await graphql(LOAD, { owner, name, number, after });
    pr = got.repository.pullRequest; me = got.viewer.login;
    for (const t of pr.reviewThreads.nodes) {
      for (let page = t.comments.pageInfo; page.hasNextPage;) {
        const more = (await graphql(MORE, { id: t.id, after: page.endCursor })).node.comments;
        t.comments.nodes.push(...more.nodes);
        page = more.pageInfo;
      }
      threads.push(githubThread(t));
    }
    after = pr.reviewThreads.pageInfo.hasNextPage ? pr.reviewThreads.pageInfo.endCursor : null;
  } while (after);
  return {
    nodeId: pr.id, viewed: await viewed, title: pr.title, url: pr.url, state: pr.state.toLowerCase(), draft: pr.isDraft, author: pr.author?.login ?? "ghost", me,
    head: pr.headRefOid, base: pr.baseRefOid, headRef: pr.headRefName, baseRef: pr.baseRefName, threads, draftsOnWeb: pr.pending.totalCount,
  };
}

async function loadGitlab() {
  const [mr, me, discussions, drafts] = await Promise.all([api("GET", base), api("GET", "user"), pages(`${base}/discussions`), webDrafts()]);
  const refs = mr.diff_refs ?? {}, head = refs.head_sha;
  if (!head || !refs.base_sha) throw new Trouble("refused", "GitLab 还没有算好这个 MR 的差异，请稍后刷新");
  return {
    title: mr.title, url: mr.web_url, state: mr.state === "opened" ? "open" : mr.state, draft: Boolean(mr.draft), author: mr.author?.username ?? "ghost", me: me.username,
    head, base: refs.base_sha, headRef: mr.source_branch, baseRef: mr.target_branch,
    threads: discussions.map((d) => gitlabThread(d, { head, me: me.username, url: mr.web_url })).filter(Boolean),
    draftsOnWeb: drafts?.length ?? 0,
  };
}

async function load() {
  const got = await (gitlab ? loadGitlab() : loadGithub()), sent = journal();
  const state = { ...got, provider, repo, number, at: Date.now(), sent: Object.keys(sent.sent), unsure: Boolean(sent.pending || sent.trying) };
  await write(files.state, state);
  return state;
}

// ---- what is sent at once

async function reply() {
  const t = job.thread, known = new Set(t.comments.map((c) => c.id));
  try {
    if (gitlab) await api("POST", `${base}/discussions/${encodeURIComponent(t.id)}/notes`, { body: job.body });
    else await api("POST", `${base}/comments/${t.replyTo}/replies`, { body: job.body });
  } catch (e) {
    if (e.kind !== "unknown") throw e;
    await sleep(1500);
    const now = (await load().catch(() => { throw new Trouble("unknown", "不知道有没有发出：没有收到回应，也读不到这条讨论。请先刷新再决定要不要重发"); })).threads.find((x) => x.id === t.id);
    if (!now?.comments.some((c) => c.mine && !known.has(c.id) && sameText(c.body, job.body))) throw e;
  }
}

const resolve = () => (gitlab
  ? api("PUT", `${base}/discussions/${encodeURIComponent(job.thread.id)}?resolved=${Boolean(job.on)}`)
  : graphql(`mutation Resolve($id: ID!) { ${job.on ? "resolveReviewThread" : "unresolveReviewThread"}(input: { threadId: $id }) { thread { isResolved } } }`, { id: job.thread.id }));

async function viewed() {
  await graphql(`mutation Viewed($id: ID!, $path: String!) { ${job.on ? "markFileAsViewed" : "unmarkFileAsViewed"}(input: { pullRequestId: $id, path: $path }) { clientMutationId } }`, { id: job.nodeId, path: job.path });
  const state = read(files.state);
  if (state) await write(files.state, { ...state, viewed: { ...state.viewed, [job.path]: job.on ? "VIEWED" : "UNVIEWED" } });
}

// ---- a review

// { sent: { <comment id>: time }, pending } with `pending` what was begun and has no end yet.
const journal = () => { const j = read(files.sent); return { ...j, sent: j?.sent ?? {} }; };

// One review of a pull request at a time, whatever window it is sent from.
async function locked(run) {
  const mine = String(process.pid);
  for (let i = 0; ; i++) {
    try { fs.writeFileSync(files.lock, mine, { flag: "wx" }); break; }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      const other = Number(read(files.lock));
      let alive = false;
      try { process.kill(other, 0); alive = other > 0; } catch (gone) { alive = gone.code === "EPERM"; }
      // No send takes ten minutes: by then the number is another program's.
      if ((alive && Date.now() - fs.statSync(files.lock).mtimeMs < 600000) || i) throw new Trouble("refused", "另一个窗口正在提交这个 PR 的评审，请等它结束");
      fs.rmSync(files.lock, { force: true });
    }
  }
  try { return await run(); } finally { fs.rmSync(files.lock, { force: true }); }
}

const MOVED = () => new Trouble("moved", "没有发送：有新的提交。请在差异里点“刷新”，草稿会重新对上行号");
const LOST = `没有收到 ${NAME} 的回应，还不知道这次有没有发出。草稿都在，再点一次会先核对，不会重复发送`;

const RECENT = `query Recent($owner: String!, $name: String!, $number: Int!, $me: String!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    headRefOid
    reviews(last: 30, author: $me) { nodes { databaseId state body url comments(first: 100) { totalCount nodes { path body } } } }
  } }
}`;

async function submitGithub() {
  const j = journal(), me = job.me;
  const recent = async () => (await graphql(RECENT, { owner, name, number, me })).repository.pullRequest;
  const found = (now, p) => now.reviews.nodes.find((r) => !p.before.includes(r.databaseId) && isSameReview(r, p));
  const done = async (ids, url) => {
    for (const id of ids) j.sent[id] = Date.now();
    delete j.pending;
    await write(files.sent, j);
    return { sent: ids, url };
  };
  let now;
  try { now = await recent(); }
  catch (e) { throw j.pending && e.kind !== "refused" ? new Trouble("unknown", LOST) : e; }
  if (j.pending) {
    const there = found(now, j.pending);
    if (there) return { ...await done(j.pending.ids, there.url), before: true };
  }
  if (now.headRefOid !== job.head) throw MOVED();
  const todo = job.comments.filter((c) => !j.sent[c.id]), comments = todo.map(githubComment);
  j.pending = { ids: [...todo.map((c) => c.id), job.sendId], event: job.event, body: job.body, comments: comments.map(({ path, body }) => ({ path, body })), before: now.reviews.nodes.map((r) => r.databaseId) };
  await write(files.sent, j);
  try {
    const event = { comment: "COMMENT", approve: "APPROVE", request_changes: "REQUEST_CHANGES" }[job.event];
    const review = await api("POST", `${base}/reviews`, { commit_id: job.head, event, ...(job.body && { body: job.body }), comments });
    return await done(j.pending.ids, review?.html_url);
  } catch (e) {
    if (e.kind === "unknown") {
      await sleep(2000);
      const there = await recent().then((r) => found(r, j.pending), () => null);
      if (there) return done(j.pending.ids, there.url);
      throw new Trouble("unknown", LOST);
    }
    delete j.pending;
    await write(files.sent, j);
    if (e.status === 422 && comments.length) e.refused = await badLines(todo).catch(() => ({}));
    throw e;
  }
}

// GitHub refuses a review as a whole and does not say which comment is wrong: the ones that are on no line of its diff.
async function badLines(todo) {
  const there = new Map((await pages(`${base}/files`)).map((f) => [f.filename, f.patch ? patchLines(f.patch) : null])), out = {};
  for (const c of todo) {
    const lines = there.get(c.at.path), { line, side, start_line: start } = githubComment(c);
    if (!lines) out[c.id] = lines === null ? "GitHub 不显示这个文件的差异，不能逐行评论" : "GitHub 的差异里没有这个文件";
    else if (!lines.has(side + line) || (start && !lines.has(side + start))) out[c.id] = "GitHub 的差异里没有这一行";
  }
  return out;
}

// The person's drafts on the server, null when it is too old to have any.
const webDrafts = () => pages(`${base}/draft_notes`).catch((e) => { if (e.status === 404) return null; throw e; });

// GitLab takes a review as drafts on the server, which nobody else sees, and then makes them public. What a send left
// there is taken back before the next one begins, so a comment never goes out twice, and never in an older wording.
async function submitGitlab() {
  const j = journal(), mr = await api("GET", base), refs = mr.diff_refs ?? {}, sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");
  const keep = () => write(files.sent, j), over = async () => { delete j.pending; await keep(); };
  const payload = (c) => ({ note: c.body, ...(c.at && { position: gitlabPosition(c.at, refs, sha1) }) });
  let there = await webDrafts();
  if (j.pending) {
    const before = j.pending, notes = there && !before.going && Object.keys(before.made).length ? await myNotes() : [];
    for (const [id, { draft, want }] of Object.entries(before.made)) {
      const now = there?.find((d) => (draft ? d.id === draft : isSameNote(d, want)));
      if (now) await api("DELETE", `${base}/draft_notes/${now.id}`).catch((e) => { if (e.status !== 404) throw e; });
      // It is gone: made public by the last send, or by the person on the web.
      else if (before.going || notes.some((n) => isSameNote(n, want))) j.sent[id] = Date.now();
      delete before.made[id];
      await keep();
    }
    there = await webDrafts();
  }
  const all = [...job.comments, ...(job.body ? [{ id: job.sendId, body: job.body }] : [])], todo = all.filter((c) => !j.sent[c.id]);
  const nothing = async (trouble) => { await over(); throw trouble; };
  if (refs.head_sha !== job.head) await nothing(MOVED());
  const refused = {};
  if (job.event === "request_changes" && (!there || there.length)) {
    await nothing(new Trouble("refused", there
      ? `没有发送：你在网页上还有 ${there.length} 条没发的草稿，“要求修改”会把它们一起发出。请先在网页处理，或改用“评论”`
      : "没有发送：这个 GitLab 版本没有“要求修改”，请改用“评论”"));
  }
  if (!there) await oneByOne(j, todo, payload, refused, keep);
  else if (todo.length) await asDrafts(j, todo, payload, refused, keep, nothing);
  await over();
  return { sent: all.map((c) => c.id).filter((id) => j.sent[id]), refused, url: mr.web_url, verdict: await verdict(), before: !todo.length && all.length > 0 };
}

const isSameNote = (n, want) => sameText(n.note ?? n.body, want.note) && ["new_path", "new_line", "old_line"].every((k) => (n.position?.[k] ?? null) === (want.position?.[k] ?? null));
const myNotes = async () => (await pages(`${base}/discussions`)).flatMap((d) => d.notes).filter((n) => n.author?.username === job.me);
// About this one comment, and not about the person's rights or how much they sent.
const aboutIt = (e) => e.kind === "refused" && ![401, 403, 404, 429].includes(e.status);

async function asDrafts(j, todo, payload, refused, keep, nothing) {
  const p = j.pending = { made: {} };
  const takeBack = async () => {
    for (const [id, { draft }] of Object.entries(p.made)) {
      if (draft && await api("DELETE", `${base}/draft_notes/${draft}`).then(() => true, (e) => e.status === 404)) delete p.made[id];
    }
    await keep();
    return !Object.keys(p.made).length;
  };
  for (const c of todo) {
    p.made[c.id] = { want: payload(c) };
    await keep();
    try { p.made[c.id].draft = (await api("POST", `${base}/draft_notes`, p.made[c.id].want)).id; }
    catch (e) {
      if (e.kind !== "unknown") delete p.made[c.id];
      if (aboutIt(e)) { refused[c.id] = e.message; continue; }
      const trouble = e.kind === "unknown" ? new Trouble("offline", `没有发送：${e.message}`) : e;
      if (await takeBack()) await nothing(trouble);
      throw trouble;
    }
  }
  if (Object.keys(refused).length) {
    const trouble = new Trouble("refused", Object.values(refused)[0], { refused });
    if (await takeBack()) await nothing(trouble);
    throw trouble;
  }
  p.going = true;
  await keep();
  const mine = todo.map((c) => p.made[c.id].draft);
  const publish = async () => { for (const id of mine) await api("PUT", `${base}/draft_notes/${id}/publish`); };
  let lost = null, left;
  try {
    // Drafts that the person began on the web are not part of what was confirmed here.
    if ((await webDrafts()).some((d) => !mine.includes(d.id))) await publish();
    else await api("POST", `${base}/draft_notes/bulk_publish`, job.event === "request_changes" ? { reviewer_state: "requested_changes" } : {}).catch((e) => { if (e.status !== 404) throw e; return publish(); });
  } catch (e) { lost = e; await sleep(1500); }
  try { left = (await webDrafts()).map((d) => d.id); } catch { throw new Trouble("unknown", LOST); }
  for (const [id, { draft }] of Object.entries(p.made)) if (!left.includes(draft)) { j.sent[id] = Date.now(); delete p.made[id]; }
  await keep();
  if (Object.keys(p.made).length) throw new Trouble(lost?.kind ?? "unknown", lost?.message ?? LOST);
}

// A server without drafts: each comment is public at once, so each is noted at once.
async function oneByOne(j, todo, payload, refused, keep) {
  for (const c of todo) {
    const want = payload(c), tried = j.trying?.id === c.id ? j.trying.before : null;
    const arrived = async (before) => (await myNotes()).some((n) => !before.includes(n.id) && isSameNote(n, want));
    const sent = async () => { j.sent[c.id] = Date.now(); delete j.trying; await keep(); };
    if (tried && await arrived(tried).catch(() => { throw new Trouble("unknown", LOST); })) { await sent(); continue; }
    j.trying = { id: c.id, before: (await myNotes()).map((n) => n.id) };
    await keep();
    try { await api("POST", `${base}/discussions`, { body: want.note, position: want.position }); await sent(); }
    catch (e) {
      if (e.kind !== "unknown") { delete j.trying; await keep(); }
      if (aboutIt(e)) { refused[c.id] = e.message; continue; }
      if (e.kind === "unknown") {
        await sleep(1500);
        if (await arrived(j.trying.before).catch(() => false)) { await sent(); continue; }
      }
      throw new Trouble(e.kind, e.kind === "unknown" ? LOST : e.message);
    }
  }
}

// What GitLab says of a verdict that did not go through with the comments. Null: it did, or there was none.
async function verdict() {
  try {
    if (job.event === "approve") {
      await api("POST", `${base}/approve`, { sha: job.head }).catch(async (e) => { if (!(await api("GET", `${base}/approvals`))?.user_has_approved) throw e; });
    } else if (job.event === "request_changes") {
      const mine = (await api("GET", `${base}/reviewers`)).find((r) => r.user?.username === job.me);
      if (mine?.state !== "requested_changes") return "GitLab 没有记下“要求修改”：你不是这个 MR 的评审人，或它的版本不支持";
    }
    return null;
  } catch (e) { return `${job.event === "approve" ? "批准" : "要求修改"}没有成功：${e.message}`; }
}

const ops = {
  load, viewed,
  reply: async () => { await reply(); return { state: Boolean(await load().catch(() => null)) }; },
  resolve: async () => { await resolve(); return { state: Boolean(await load().catch(() => null)) }; },
  submit: () => locked(async () => {
    const said = await (gitlab ? submitGitlab() : submitGithub());
    return { ...said, state: Boolean(await load().catch(() => null)) };
  }),
};

let out;
try {
  const said = await ops[job.op]();
  out = { ok: true, ...(job.op !== "load" && said) };
} catch (e) { out = { ok: false, error: { kind: e.kind ?? "broken", message: e.message, refused: e.refused, sent: Object.keys(journal().sent) } }; }
process.stdout.write(JSON.stringify(out));
