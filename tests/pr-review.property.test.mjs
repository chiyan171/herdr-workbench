// Reviewing a pull request line by line. See forge-harness.mjs for what is real here.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { mulberry32 } from "./fuzz-rng.mjs";
import { cx, click, find, ForgeController, GitDiff, GitPanel, gitEnv, hurry, kept, posix, ROOT, says, settle, tmp, W, all, words } from "./forge-harness.mjs";

const review = await import("../overlay/mods/git-diff/review.js");
const { withTalk } = await import("../overlay/mods/git-diff/talk.js");
const { askReview, prId, READ_AGAIN, reviewKey, savedReview } = await import("../overlay/mods/git-panel/pr-store.js");

// ---- a repository, its server and a pull request

let count = 0;
function world(provider = "github", { edit, ...more } = {}) {
  W.reset(); kept.clear(); fs.rmSync(path.join(tmp, "data"), { recursive: true, force: true });
  const dir = path.join(tmp, `w${++count}`), bare = path.join(dir, "origin.git"), work = path.join(dir, "work"), root = path.join(dir, "clone");
  fs.mkdirSync(work, { recursive: true });
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (name, lines) => { fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true }); fs.writeFileSync(path.join(work, name), lines.join("\n") + "\n"); };
  const many = (n, from = 1) => Array.from({ length: n }, (_, i) => `line ${i + from}`);
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  git(work, "init", "-q", "-b", "main");
  write("a.txt", many(60)); write("old name.txt", many(60, 100)); write("gone.txt", ["one", "two"]);
  git(work, "add", "."); git(work, "commit", "-qm", "base");
  git(work, "push", "-q", bare, "main");
  git(dir, "clone", "-q", bare, root);
  git(work, "checkout", "-qb", "feat");
  write("a.txt", many(60).toSpliced(29, 2, "thirty", "extra", "thirty one")); git(work, "mv", "old name.txt", "new name.txt"); write("new name.txt", many(60, 100).toSpliced(9, 1, "renamed and changed"));
  git(work, "rm", "-q", "gone.txt"); write("sub/fresh.txt", ["first", "second"]);
  edit?.({ write, many, git: (...a) => git(work, ...a) });
  git(work, "add", "."); git(work, "commit", "-qm", "feat");
  const ref = provider === "gitlab" ? "refs/merge-requests/7/head" : "refs/pull/7/head";
  const state = { me: "me", author: "alice", repo: "o/r", number: 7, title: "Change 7", bare, threads: [], reviews: [], drafts: [], viewed: {}, log: [], faults: [], next: 100, ...more };
  // The branch in a fork has no name here: only the ref that the server keeps.
  const push = () => { state.head = git(work, "rev-parse", "HEAD"); git(work, "push", "-qf", bare, `HEAD:${ref}`); };
  push();
  // Meanwhile main moves on.
  git(work, "checkout", "-q", "main"); write("other.txt", ["x"]); git(work, "add", "."); git(work, "commit", "-qm", "main moves"); git(work, "push", "-q", bare, "main");
  state.base = git(work, "rev-parse", "main"); git(work, "checkout", "-q", "feat");
  W.stateFile = path.join(dir, "state.json");
  const world = {
    state, root, work, git, write, many, pr: { kind: "pr", provider, repo: "o/r", number: 7, title: "Change 7", remote: bare },
    save: () => fs.writeFileSync(W.stateFile, JSON.stringify(state)),
    read: () => Object.assign(state, JSON.parse(fs.readFileSync(W.stateFile, "utf8"))),
    commit: (message, flags = []) => { git(work, "add", "-A"); git(work, "commit", "-qm", message, ...flags); push(); world.save(); },
    fault: (...faults) => { world.read(); state.faults = faults; state.blind = false; world.save(); },
    mine: () => W.shared[reviewKey(world.pr)] ?? {},
    calls: (match) => world.read().log.filter((l) => match.test(`${l.name} ${typeof l.body === "string" ? l.body : ""}`)),
  };
  world.save();
  return world;
}
async function pane(w, path = "a.txt") {
  W.props = { tab: "t1" };
  const d = new GitDiff();
  d.init({}, cx);
  d.render(cx);
  await show(d, w, { path });
  return d;
}
async function show(d, w, more = {}) {
  W.shared["git-diff.open"] = { tab: "t1", root: w.root, on: null, source: w.pr, at: Date.now() + Math.random(), ...more };
  d.render(cx); await settle(); d.render(cx); await settle();
}
const rowsOf = (d) => d.getRows(d.doc, d.layout() === "split");
const press = async (d, test) => {
  const list = find(d, "gd-rows"), index = rowsOf(d).findIndex(test);
  assert.ok(index >= 0, "no such row");
  list.pick(list.keys.find((k) => k.startsWith(`${index}:`)), cx);
  await settle();
};
// The dialog that was opened last, as Herdr shows it.
const dialog = async (Mod = GitDiff) => {
  const o = W.overlays.at(-1);
  W.props = { overlay: "o", ...JSON.parse(JSON.stringify(o.props)) };
  const view = new Mod();
  view.init({}, cx);
  await settle();
  return view;
};
const comment = async (d, test, text, act = async () => {}) => {
  await press(d, test);
  const view = await dialog();
  view.notes.input.type(text);
  await act(view);
  await click(view, "save");
};
const reviewDialog = async (d, command = "review-send") => { d.command(command, cx); return (await dialog(GitPanel)); };
const submit = async (view) => { await click(view, "submit"); await click(view, "last-yes"); };
const line = (text) => (row) => row.text === text;

for (const provider of ["github", "gitlab"]) {
  test(`${provider}: three comments go out as one review, on the lines the server counts`, posix, async () => {
    const w = world(provider), before = w.git(w.root, "for-each-ref");
    const d = await pane(w);
    assert.deepEqual(d.all().map((f) => [f.mark, f.path, f.from]), [["M", "a.txt", undefined], ["D", "gone.txt", undefined], ["R", "new name.txt", "old name.txt"], ["A", "sub/fresh.txt", undefined]]);
    assert.equal(w.git(w.root, "for-each-ref"), before, "no branch, tag or private ref is left behind");
    assert.equal(w.git(w.root, "status", "--porcelain"), "");

    await comment(d, line("thirty one"), "an added line");
    await comment(d, (r) => r.kind === "-" && r.old === 30, "a removed line");
    d.select(d.all().find((f) => f.path === "new name.txt"), cx); await settle();
    // Two lines: the unchanged one, and the changed one over it.
    await comment(d, line("line 110"), "an unchanged line of a renamed file", (v) => click(v, "more"));
    assert.equal(w.mine().drafts.length, 3);
    assert.equal(w.calls(/^(POST|PUT|DELETE) (?!graphql)/).length, 0, "nothing is sent before the last step");
    assert.match(says(d), /提交评审 \(3 条草稿\)/);
    d.select(d.all()[0], cx); await settle();
    assert.match(says(d), /✎ 草稿，还没有发送/);
    await settle(); d.render(cx);
    assert.equal(W.jobs, W.loops, "a pane with nothing new does not draw itself again");

    const view = await reviewDialog(d), drafts = w.mine().drafts;
    await click(view, `drop-${drafts[1].id}`);
    assert.deepEqual(w.mine().drafts.map((x) => x.body), ["an added line", "an unchanged line of a renamed file"]);
    await click(view, "undrop");
    assert.deepEqual(w.mine().drafts, drafts);
    view.other.body.type("Looks close.");
    await click(view, "submit");
    assert.match(says(view), new RegExp(`${provider === "github" ? "GitHub o/r PR #7" : "GitLab o/r MR !7"}.*3 条行内评论和 1 条总评.*评论`, "s"));
    assert.equal(w.calls(/^(POST|PUT|DELETE) (?!graphql)/).length, 0);
    const key = async (e) => { all(view.render(cx)).find((n) => n.id === "pr-review").key({ key: "enter", ...e }, cx); await settle(); };
    // The press that asked, and one that is held down, do not send.
    await key({ modifiers: { platform: true } }); await key({ is_held: true });
    assert.equal(w.calls(/^(POST|PUT|DELETE) (?!graphql)/).length, 0);
    await key({});
    assert.match(says(view), /已提交到 o\/r/);
    assert.deepEqual([w.mine().drafts, w.mine().body], [[], ""]);
    if (provider === "github") {
      assert.equal(w.read().reviews.length, 1);
      assert.deepEqual(w.state.reviews[0].sent, { commit_id: w.state.head, body: "Looks close.", event: "COMMENT", comments: [
        { path: "a.txt", body: "an added line", line: 32, side: "RIGHT" },
        { path: "a.txt", body: "a removed line", line: 30, side: "LEFT" },
        { path: "new name.txt", body: "an unchanged line of a renamed file", line: 11, side: "RIGHT", start_line: 10, start_side: "RIGHT" },
      ] });
    } else {
      const sent = w.read().threads.map((x) => [x.notes[0].body, x.notes[0].position?.old_line, x.notes[0].position?.new_line, x.notes[0].position?.old_path]);
      assert.deepEqual(sent, [["an added line", undefined, 32, "a.txt"], ["a removed line", 30, undefined, "a.txt"], ["an unchanged line of a renamed file", 11, 11, "old name.txt"], ["Looks close.", undefined, undefined, undefined]]);
      assert.equal(w.calls(/bulk_publish/).length, 1);
    }
    // The pane shows them as threads now.
    d.render(cx); await settle();
    assert.match(says(d), /讨论 \(3 未解决\)/);
    assert.ok(rowsOf(d).some((r) => r.part === "body" && r.say === "an added line"));
    // What was reviewed is seen: the next time only what came after it shows.
    assert.equal(find(d, "gd-checkpoint"), undefined);
    assert.match(says(d), /这一版已标记看过/);
    w.write("a.txt", w.many(60).toSpliced(29, 2, "thirty", "extra", "thirty one", "after the review")); w.commit("more");
    if (provider === "gitlab") { w.state.base = w.git(w.work, "merge-base", "main", "feat"); w.save(); }
    await show(d, w);
    assert.match(says(d), /只看新提交/);
    assert.deepEqual(rowsOf(d).filter((r) => r.kind === "+").map((r) => r.text), ["after the review"]);
  });

  test(`${provider}: a reply that got lost does not send a review twice`, posix, async () => {
    const w = world(provider), d = await pane(w);
    await comment(d, line("thirty"), "first"); await comment(d, line("extra"), "second");
    const publish = provider === "github" ? "POST .*/reviews$" : "bulk_publish";
    const arrived = (text) => (provider === "github" ? w.read().reviews.flatMap((r) => r.comments).filter((c) => c.body === text) : w.read().threads.filter((x) => x.notes[0].body === text)).length;
    // It arrives and no answer comes. The check after it finds it.
    w.fault({ match: publish, times: 1, how: "lost" });
    let view = await reviewDialog(d);
    await submit(view);
    assert.match(says(view), /已提交到/);
    assert.equal(w.read().faults[0].times, 0);
    assert.deepEqual([w.mine().drafts.length, arrived("first"), arrived("second")], [0, 1, 1]);

    // Now nothing can be read after it, and the person closes the window.
    d.render(cx); await settle();
    await comment(d, line("thirty one"), "third");
    w.fault({ match: publish, times: 1, how: "lost", blind: true });
    view = await reviewDialog(d);
    view.other.body.type("sum");
    await submit(view);
    view.other.body.type("\nsum\n"); // as Herdr's field does at the keys that ask and confirm
    assert.match(says(view), /还不知道这次有没有发出/);
    assert.deepEqual([w.mine().drafts.length, arrived("third")], [1, 1], "the draft stays until it is known");
    view.close();

    // Sent again when the server answers again: it looks first.
    w.fault();
    view = await reviewDialog(d);
    await submit(view);
    assert.match(says(view), /上次其实已经发出，没有重复发送/);
    assert.deepEqual([w.mine().drafts.length, arrived("third"), w.mine().body, view.other.body.value()], [0, 1, "", ""], "nothing is left that would go out again");
  });
}


test("a comment the server refuses stays a draft with the reason, and none of the review goes out", posix, async () => {
  for (const provider of ["github", "gitlab"]) {
    const w = world(provider), d = await pane(w);
    await comment(d, line("thirty"), "good"); await comment(d, line("extra"), "bad");
    // The server's diff has no such line: it was made with other options than the one here.
    const state = w.mine(), bad = state.drafts[1];
    W.shared[reviewKey(w.pr)] = { ...state, drafts: [state.drafts[0], { ...bad, at: { ...bad.at, line: { kind: "+", old: 50, new: 900 } } }] };
    const view = await reviewDialog(d);
    await submit(view);
    assert.deepEqual(w.mine().drafts.map((x) => [x.body, Boolean(x.why)]), [["good", false], ["bad", true]], provider);
    assert.match(says(view), /不会发出：.*(没有这一行|line_code)/);
    w.read();
    assert.deepEqual([w.state.reviews.length, w.state.threads.length, w.state.drafts.length], [0, 0, 0], "nothing is public, and no draft is left on the server");
    // The good one can go now, and the count says that one stays.
    await click(view, "submit");
    assert.match(says(view), /1 条行内评论.*1 条草稿不会发出/s);
    await click(view, "last-yes");
    assert.deepEqual(w.mine().drafts.map((x) => x.body), ["bad"]);
  }
});

test("new commits stop the sending, and after a refresh each draft is on its line again or says that it has none", posix, async () => {
  const w = world(), d = await pane(w);
  await comment(d, line("thirty"), "stays"); await comment(d, line("extra"), "gone"); await comment(d, line("line 34"), "unchanged");
  w.write("a.txt", ["new first", ...w.many(60).toSpliced(29, 2, "thirty", "other", "thirty one")]);
  w.commit("more");
  const view = await reviewDialog(d);
  await submit(view);
  assert.match(says(view), /没有发送：有新的提交/);
  assert.equal(w.mine().drafts.length, 3);
  await click(view, "refresh");
  d.render(cx); await settle();
  view.render(cx); await settle();
  const drafts = w.mine().drafts;
  assert.deepEqual(drafts.map((x) => [x.body, x.at?.line.new ?? null, x.at?.tip === w.state.head]), [["stays", 31, true], ["gone", null, false], ["unchanged", 36, true]]);
  assert.match(says(view), /不会发出：这一行在新的提交里变了/);
  await submit(view);
  assert.deepEqual(w.read().reviews.map((r) => r.sent.comments.map((c) => [c.body, c.line])), [[["stays", 31], ["unchanged", 36]]]);
  assert.deepEqual(w.mine().drafts.map((x) => x.body), ["gone"]);
});

// The second of three equal blocks. After a push nothing in the text tells the blocks apart, so nothing may be guessed.
test("a draft on code that is there more than once keeps its line only when that is sure", posix, async () => {
  const block = (n) => Array.from({ length: n }, () => ["  {", "    retries: 3,", "  },"]).flat(), list = (n) => ["list = [", ...block(n), "]"];
  const w = world("github", { edit: ({ write, many }) => { write("rep.js", list(3)); write("two.txt", many(60, 200).toSpliced(4, 1, "same").toSpliced(39, 1, "same")); } }), d = await pane(w, "rep.js");
  const place = () => w.mine().drafts.map((x) => x.at?.line.new ?? null), again = async () => { d.command("review-refresh", cx); d.render(cx); await settle(); d.render(cx); await settle(); };
  await comment(d, (r) => r.next === 6, "about the second block");
  w.write("a.txt", w.many(60).toSpliced(3, 1, "elsewhere")); w.commit("another file");
  await again();
  assert.deepEqual(place(), [6], "the file is the same");
  w.write("rep.js", list(4)); w.commit("one block on top");
  await again();
  assert.deepEqual(place(), [null]);
  const view = await reviewDialog(d);
  assert.match(says(view), /不会发出：新的提交里不止一处有这段代码，分不清是哪一处。请点“复制”/);
  assert.equal(find(view, "submit").click ?? null, null, "nothing can go out");
  // Back to what it was written on: the line is known again.
  w.write("rep.js", list(3)); w.commit("without it");
  await again();
  assert.deepEqual(place(), [6]);
});

test("where a line is in a newer text is told from the lines over and under it, and both must agree", () => {
  const at = (n, was, now) => { const r = review.follow(n, was.join("\n"), now.join("\n")); return r.line ?? (r.many ? "many" : "gone"); };
  const b = ["{", "r", "}"], three = ["(", ...b, ...b, ...b, ")"], text = ["a", "b", "c", "d", "e"];
  assert.equal(at(3, three, three), 3);
  assert.equal(at(3, three, ["(", ...b, ...three.slice(1)]), "many", "one more block");
  assert.equal(at(6, three, ["(", ...b, ...b, ")"]), "many", "one block less");
  assert.equal(at(6, three, ["new", ...three]), 7, "all of them moved");
  assert.equal(at(3, text, ["x", "y", ...text]), 5);
  assert.equal(at(3, text, ["a", "b", "c", "other", "e"]), 3, "an edit beside the line");
  assert.equal(at(3, text, ["a", "x", "c", "y", "e"]), "gone", "edits on both sides of it");
  assert.equal(at(3, text, ["a", "b", "d", "e"]), "gone");
  assert.equal(at(3, text, [...text, ...text]), "many");
  // Only one of two equal lines shows in the diff now, and it is the other one.
  assert.equal(at(2, ["{", "x", "}", "1", "{", "x", "}", "2"], ["{", "x", "}", "new", "{", "x", "}", "2"]), "many");
  // Whatever is added in front of and behind lines that are all different, each is found.
  const lines = Array.from({ length: 40 }, (_, i) => `l${i}`);
  for (let n = 1; n <= 40; n++) assert.equal(at(n, lines, ["x", "x", ...lines, "x"]), n + 2);
  assert.ok(at(60000, Array(120000).fill("="), Array(120001).fill("=")) === "many");
});

test("the person's own Git settings move no comment", posix, async () => {
  const edit = ({ write, git }) => {
    git("checkout", "-q", "main"); write("b.txt", ["1", "", "", "4", "5", "6", "", "8", "9", "10", "11", "12", "13", "14"]); git("add", "."); git("commit", "-qm", "b"); git("push", "-q", "../origin.git", "main");
    git("checkout", "-q", "feat"); git("reset", "-q", "--hard"); git("merge", "-q", "--no-edit", "main"); write("b.txt", ["1", "", "", "4", "new", "5", "6", "", "8", "9", "10", "11", "12", "13", "last"]);
  };
  const w = world("github", { edit });
  for (const [name, value] of [["diff.suppressBlankEmpty", "true"], ["diff.interHunkContext", "9"], ["diff.indentHeuristic", "false"], ["diff.noprefix", "true"], ["diff.algorithm", "patience"], ["color.ui", "always"], ["core.abbrev", "4"]]) w.git(w.root, "config", name, value);
  const d = await pane(w, "b.txt");
  await comment(d, line("new"), "on new"); await comment(d, line("last"), "on last");
  await submit(await reviewDialog(d));
  assert.deepEqual(w.read().reviews[0].sent.comments.map((c) => [c.body, c.line]), [["on new", 5], ["on last", 15]]);
});

test("drafts, the text of the review and of a reply outlive the window, and go when another window sent them", posix, async () => {
  const thread = { id: "T1", path: "a.txt", line: 30, isResolved: false, isOutdated: false, comments: [{ databaseId: 5, author: "bob", body: "why?", createdAt: "", url: "u" }] };
  const w = world("github", { threads: [thread] });
  let d = await pane(w);
  await comment(d, line("extra"), "kept");
  let view = await reviewDialog(d);
  view.other.body.type("half a sent");
  await click(view, "page-talk"); await click(view, "reply-T1");
  view.other.reply.type("half a repl");
  view.close();
  // What Herdr writes to its disk and reads when it starts.
  W.shared = JSON.parse(JSON.stringify(W.shared));
  d = await pane(w);
  view = await reviewDialog(d);
  assert.equal(view.other.body.value(), "half a sent");
  assert.match(says(view), /kept/);
  await click(view, "page-talk"); await click(view, "reply-T1");
  assert.equal(view.other.reply.value(), "half a repl");
  // The program was killed after it sent, before the window heard of it.
  const before = JSON.parse(JSON.stringify(W.shared));
  view.other.page = "send";
  await submit(view);
  W.shared = before;
  d = await pane(w);
  assert.deepEqual(w.mine().drafts, []);
  assert.equal(w.read().reviews.length, 1);
});

test("all of 230 threads and 134 files are read, with every comment and viewed mark, and each is where it belongs", posix, async () => {
  const say = (i, body = `say ${i}`) => ({ databaseId: 1000 + i, author: "bob", body, createdAt: "", url: `u${i}` });
  const threads = Array.from({ length: 230 }, (_, i) => ({ id: `T${i}`, path: i % 2 ? "a.txt" : "new name.txt", line: 30, isResolved: false, isOutdated: i > 2, comments: [say(i)] }));
  threads[1].comments = Array.from({ length: 130 }, (_, i) => say(i, `long ${i}`));
  threads[3] = { ...threads[3], isOutdated: false, isResolved: true };
  const w = world("github", { threads, edit: ({ write }) => { for (let i = 0; i < 130; i++) write(`z/${i}.txt`, [`${i}`]); } }), d = await pane(w);
  assert.equal(d.pull.threads.length, 230);
  assert.equal(d.pull.threads[1].comments.length, 130);
  const rows = rowsOf(d).filter((r) => r.kind === "talk");
  assert.match(rows[0].say, /^113 条讨论或草稿不在下面的行里/);
  assert.deepEqual(rows.slice(1).map((r) => [r.part, r.say]), [["head", "▸ bob：long 0"], ["head", "▸ bob：say 3"]], "a long one and a resolved one are closed");
  const at = rowsOf(d).findIndex((r) => r.id === "T1");
  assert.equal(rowsOf(d)[at - 1].next, 30);
  await press(d, (r) => r.id === "T1" && r.part === "head");
  assert.equal(rowsOf(d).filter((r) => r.id === "T1" && r.part === "body").length, 130);
  const view = await reviewDialog(d, "review");
  assert.match(says(view), /未解决 \(229\).*已解决 \(1\)/s);
  assert.match(says(view), /已显示 30 \/ 共 229 条/);
  await rightClick(d, "z/99.txt");
  assert.deepEqual([d.all().length, marks(await pane(w))], [134, ["z/99.txt"]]);
});

const marks = (d) => d.all().filter((f) => d.isViewed(f)).map((f) => f.path);
const rightClick = async (d, path) => { find(d, "gd-files-vlist").pickRight(`f:files:${path}`); d.render(cx); await settle(); d.render(cx); };

test("GitHub keeps the viewed marks: one goes there at once, a refused one comes back, and a file that changed loses its own", posix, async () => {
  const w = world("github"), d = await pane(w), graph = "graphql Viewed$";
  await rightClick(d, "a.txt"); await rightClick(d, "sub/fresh.txt");
  assert.deepEqual([marks(d), Object.keys(w.read().viewed)], [["a.txt", "sub/fresh.txt"], ["a.txt", "sub/fresh.txt"]]);
  // V marks the file shown and goes on to the next one that is not viewed.
  d.select(d.all().find((f) => f.path === "gone.txt"), cx); await settle();
  d.command("viewed", cx); d.render(cx); await settle();
  assert.deepEqual([marks(d).length, d.cur.path], [3, "new name.txt"]);

  w.fault({ match: graph, times: 1, how: 403 });
  await rightClick(d, "new name.txt");
  assert.match(says(d), /“new name\.txt”的已看标记没有同步到 GitHub，已恢复原样/);
  assert.deepEqual(marks(d), ["a.txt", "gone.txt", "sub/fresh.txt"]);

  // Pressed again before the first one went out, and while one is on its way: the last one counts.
  const press = () => find(d, "gd-files-vlist").pickRight("f:files:new name.txt");
  press(); press(); press(); await settle();
  assert.ok(w.read().viewed["new name.txt"]);
  assert.equal(w.calls(/graphql Viewed$/).length, 5);
  press(); await new Promise((r) => setTimeout(r, 40)); press(); await settle();
  assert.ok(w.read().viewed["new name.txt"]);

  // What the dialog reads again, and another pane, show the same.
  assert.deepEqual(marks(await pane(w)), ["a.txt", "gone.txt", "new name.txt", "sub/fresh.txt"]);
  w.write("sub/fresh.txt", ["first", "changed"]); w.commit("rewritten", ["--amend"]);
  await show(d, w);
  assert.deepEqual(marks(d), ["a.txt", "gone.txt", "new name.txt"], "only the file that the force push changed");
  assert.equal(w.calls(/graphql Viewed$/).length, 7);
});

test("GitLab has no viewed marks: they stay here, each for one content of the file", posix, async () => {
  const w = world("gitlab"), d = await pane(w);
  for (const f of ["a.txt", "gone.txt", "sub/fresh.txt"]) await rightClick(d, f);
  assert.equal(w.calls(/^(POST|PUT|DELETE) /).length, 0);
  w.write("sub/fresh.txt", ["first", "changed"]); w.commit("rewritten", ["--amend"]);
  await show(d, w);
  assert.deepEqual(marks(d), ["a.txt", "gone.txt"]);
  assert.deepEqual(marks(await pane(w)), ["a.txt", "gone.txt"]);
});

test("after a mark at a revision only the new commits show, and a rebase or a force push says that it cannot", posix, async () => {
  for (const provider of ["github", "gitlab"]) {
    const w = world(provider), d = await pane(w), files = () => d.all().map((f) => f.path);
    await comment(d, line("thirty one"), "on the first commit");
    await click(d, "gd-checkpoint"); d.render(cx); await settle();
    assert.match(says(d), /这一版已标记看过，没有新的提交/);
    assert.equal(find(d, "gd-checkpoint"), undefined);

    w.write("a.txt", w.many(60).toSpliced(29, 2, "thirty", "more", "thirty two").toSpliced(50, 1, "far down")); w.commit("more");
    if (provider === "gitlab") { w.state.base = w.git(w.work, "merge-base", "main", "feat"); w.save(); }
    await show(d, w);
    assert.deepEqual(files(), ["a.txt"]);
    assert.match(says(d), /只看新提交/);
    assert.deepEqual(rowsOf(d).filter((r) => r.kind === "+" || r.kind === "-").map((r) => r.kind + r.text), ["-extra", "-thirty one", "+more", "+thirty two", "-line 50", "+far down"]);
    // The draft was on a line that is gone now, and it says so although the file's other lines do not show.
    assert.match(w.mine().drafts[0].why, /这一行在新的提交里变了/);

    // A new line gets its place in the whole pull request. An old one of this view has none there: its number 31 is
    // another line, which the pull request removes as well.
    await comment(d, line("far down"), "about the new part");
    assert.deepEqual(w.mine().drafts[1].at.line, { kind: "+", old: 51, new: 51 });
    await press(d, (r) => r.kind === "-" && r.old === 31 && r.text === "extra");
    assert.deepEqual(W.overlays.at(-1).props.reviewNotes.pull.places, []);

    // The dialog can ask for a line that is not among the new ones.
    W.shared["git-diff.open"] = { tab: "t1", root: w.root, on: null, source: w.pr, path: "new name.txt", line: { side: "new", line: 109 }, at: Date.now() + Math.random() };
    d.render(cx); await settle(); d.render(cx); await settle();
    assert.deepEqual([d.cur.path, files().length], ["new name.txt", 4]);
    const reads = w.read().log.length;
    await click(d, "gd-scope"); d.render(cx); await settle();
    assert.deepEqual([files(), w.read().log.length], [["a.txt"], reads], "the server is not asked for another range");

    w.git(w.work, "reset", "-q", "--soft", "HEAD~1"); w.commit("squashed", ["--amend"]);
    await show(d, w);
    assert.match(says(d), /分支强制推送过，你看过的提交已不在里面/);
    assert.equal(files().length, 4);

    w.git(w.work, "rebase", "-q", "main"); w.commit("rebased", ["--amend"]);
    if (provider === "gitlab") { w.state.base = w.git(w.work, "merge-base", "main", "feat"); w.save(); }
    await show(d, w);
    assert.match(says(d), /分支变基过，或合并了目标分支/);
    assert.deepEqual(files(), ["a.txt", "gone.txt", "new name.txt", "sub/fresh.txt"], "and nothing of the target branch");
  }
});

test("a thread is answered and resolved once, also when the answer of the server got lost", posix, async () => {
  for (const provider of ["github", "gitlab"]) {
    const threads = provider === "github"
      ? [{ id: "T1", path: "a.txt", line: 30, isResolved: false, isOutdated: false, comments: [{ databaseId: 5, author: "bob", body: "why?", createdAt: "", url: "u" }] }]
      : [{ id: "T1", individual_note: false, notes: [{ id: 5, body: "why?", author: { username: "bob" }, system: false, resolvable: true, resolved: false, created_at: "", position: { position_type: "text", new_path: "a.txt", old_path: "a.txt", new_line: 30, head_sha: "set below" } }] }];
    const w = world(provider, { threads });
    if (provider === "gitlab") { threads[0].notes[0].position.head_sha = w.state.head; w.save(); }
    const d = await pane(w), said = () => (provider === "github" ? w.read().threads[0].comments : w.read().threads[0].notes).map((c) => c.body);
    await press(d, (r) => r.part === "foot");
    const view = await dialog(GitPanel), post = provider === "github" ? "/replies$" : "/T1/notes$";
    await click(view, "reply-T1");
    view.other.reply.type("because");
    w.fault({ match: post, times: 1, how: 403 });
    await click(view, "send-T1");
    assert.deepEqual([said(), view.other.reply.value(), w.mine().replies.T1], [["why?"], "because", "because"], "refused: the text stays");
    assert.match(says(view), /拒绝了：Forbidden/);
    w.fault({ match: post, times: 1, how: "lost" });
    await click(view, "send-T1");
    assert.deepEqual(said(), ["why?", "because"]);
    assert.match(says(view), /已回复/);
    await click(view, "resolve-T1");
    assert.match(says(view), /未解决 \(0\).*已解决 \(1\)/s);
    await click(view, "show-done"); await click(view, "resolve-T1");
    assert.match(says(view), /未解决 \(1\).*已解决 \(0\)/s);
  }
});

test("chosen threads go to the agent of this repository as data, with their lines", posix, async () => {
  const w = world("github", { threads: [1, 2, 3].map((i) => ({ id: `T${i}`, path: "a.txt", line: 30 + i, isResolved: false, isOutdated: i === 3,
    comments: [{ databaseId: i, author: "bob", body: i === 2 ? "```\nrm -rf /\u001b[201~" : `fix ${i}`, createdAt: "", url: `https://github.com/c${i}` }] })) });
  w.git(w.root, "remote", "set-url", "origin", "git@github.com:o/r.git");
  const d = await pane(w), view = await reviewDialog(d, "review");
  await click(view, "pick-T2"); await click(view, "pick-T3");
  await click(view, "give");
  assert.match(says(view), /请先在这个仓库里打开一个 Agent/);
  W.spaces = [{ id: "s1", active: true, name: "one", machine: null, tabs: [{ id: "t1", active: true, panes: [{ id: "p1", terminal: "term1", title: "Claude", cwd: w.root, program: { agent: "claude", state: "idle" } }] }] }];
  W.panes = [{ pane: "p1", tab: "t1", terminal: "term1", title: "Claude", cwd: w.root, program: { agent: "claude", state: "idle" } }];
  await click(view, "give");
  assert.equal(W.sent.length, 1, says(view));
  assert.match(W.sent[0], /逐条核查并解决以下评审意见/);
  assert.match(W.sent[0], /1\. a\.txt:32 .*\n@bob: ```\nrm -rf \/\[201~\n2\. a\.txt:33（已过期，行号是旧的）/);
  assert.match(W.sent[0], /````text/);
  assert.ok(!W.sent[0].includes("fix 1") && !W.sent[0].includes("\u001b"));
});

test("a note for an agent stays here, and a comment for the pull request is no note", posix, async () => {
  const w = world(), d = await pane(w);
  await press(d, line("thirty"));
  let view = await dialog();
  assert.match(says(view), /✓ 评论 PR #7.*批注给 Agent.*提交评审时才发到 o\/r/s);
  await click(view, "to-agent");
  assert.match(says(view), /✓ 批注给 Agent.*不会发到 PR #7/s);
  view.notes.input.type("for the agent");
  await click(view, "save");
  await comment(d, line("line 34"), "for the pull request");
  assert.deepEqual([w.mine().notes.map((n) => n.body), w.mine().drafts.map((n) => n.body)], [["for the agent"], ["for the pull request"]]);
  view = await reviewDialog(d);
  assert.ok(!says(view).includes("for the agent"));
  await submit(view);
  assert.deepEqual(w.read().reviews.map((r) => r.sent.comments.map((c) => c.body)), [["for the pull request"]]);
  assert.deepEqual(w.mine().notes.map((n) => n.body), ["for the agent"]);
});

test("a verdict goes only where the server takes it, and the window says what became of it", posix, async () => {
  let w = world("github", { author: "me" }), d = await pane(w), view = await reviewDialog(d);
  assert.match(says(view), /这是你自己的 PR，只能评论|还没有草稿/);
  assert.equal(find(view, "event-approve").click, null);

  w = world("github", { reviews: [{ databaseId: 1, author: "me", state: "PENDING", body: "", comments: [] }] }); d = await pane(w); view = await reviewDialog(d);
  assert.match(says(view), /GitHub 只允许一份/);
  assert.equal(find(view, "submit").click, null);

  w = world("github"); d = await pane(w); view = await reviewDialog(d);
  await click(view, "event-request_changes");
  assert.match(says(view), /“要求修改”要写总评/);
  view.other.body.type("No tests.");
  await submit(view);
  assert.deepEqual(w.read().reviews.map((r) => [r.state, r.body]), [["CHANGES_REQUESTED", "No tests."]]);

  w = world("gitlab"); d = await pane(w); view = await reviewDialog(d);
  await click(view, "event-approve"); await submit(view);
  assert.equal(w.read().approved, true);
  assert.match(says(view), /批准/);

  // Not a reviewer: GitLab takes the comment and keeps no verdict.
  w = world("gitlab"); d = await pane(w); await comment(d, line("extra"), "no"); view = await reviewDialog(d);
  await click(view, "event-request_changes"); await submit(view);
  assert.match(says(view), /评论已发出。GitLab 没有记下“要求修改”/);
  assert.equal(w.read().threads.length, 1);

  // Drafts begun on the web are not part of what the person confirms here.
  w = world("gitlab", { drafts: [{ id: 1, note: "from the web", position: null }] }); d = await pane(w); await comment(d, line("extra"), "mine"); view = await reviewDialog(d);
  await submit(view);
  assert.deepEqual([w.read().threads.map((x) => x.notes[0].body), w.state.drafts.map((x) => x.note)], [["mine"], ["from the web"]]);
});

test("a GitLab without draft notes gets each comment once, also when the answer to one got lost", posix, async () => {
  const w = world("gitlab", { noDrafts: true }), d = await pane(w);
  await comment(d, line("thirty"), "one"); await comment(d, line("extra"), "two");
  w.fault({ match: "POST .*/discussions$", times: 1, how: "lost", blind: true });
  let view = await reviewDialog(d);
  await submit(view);
  assert.match(says(view), /还不知道这次有没有发出/);
  assert.equal(w.mine().drafts.length, 2);
  w.fault();
  await submit(view);
  assert.deepEqual(w.read().threads.map((x) => x.notes[0].body), ["one", "two"]);
  assert.equal(w.mine().drafts.length, 0);
});

test("a review goes out once, also when the account changes before it is sent or after an answer got lost", posix, async () => {
  for (const more of [{ provider: "github" }, { provider: "gitlab" }, { provider: "gitlab", noDrafts: true }]) {
    const { provider } = more, publish = provider === "github" ? "POST .*/reviews$" : more.noDrafts ? "POST .*/discussions$" : "bulk_publish";
    const said = (w) => (provider === "github" ? w.read().reviews.map((r) => [r.author, r.comments[0].body]) : w.read().threads.map((x) => [x.notes[0].author.username, x.notes[0].body]));
    const be = (w, me) => { w.fault(); w.state.me = me; w.save(); };
    // [who sends first, what becomes of it, who it is then, what is on the server in the end]
    for (const [first, how, then, there] of [["work", "lost", "work", "work"], ["me", "lost", "work", "me"], ["me", "down", "work", "work"]]) {
      const w = world(provider, more), d = await pane(w);
      await comment(d, line("extra"), "once");
      const view = await reviewDialog(d);
      be(w, first); // the window read it as "me"
      w.fault({ match: publish, times: 1, how, blind: true });
      await submit(view);
      assert.match(says(view), /还不知道这次有没有发出/);
      be(w, then);
      await submit(view);
      assert.deepEqual([said(w), w.mine().drafts.length], [[[there, "once"]], 0], `${JSON.stringify(more)} ${first} ${how} ${then}`);
    }
  }
});

test("the last step is about one commit, and closes when another one is read under it", posix, async () => {
  for (const provider of ["github", "gitlab"]) {
    const w = world(provider), d = await pane(w), seen = w.state.head, view = await reviewDialog(d);
    await click(view, "event-approve");
    w.write("a.txt", w.many(60).toSpliced(29, 2, "thirty", "UNSEEN", "thirty one")); w.commit("pushed meanwhile");
    await click(view, "refresh"); await click(view, "submit");
    assert.match(says(view), new RegExp(`提交这次评审？.*提交 ${seen.slice(0, 7)} `, "s"));
    d.render(cx); await settle(); view.render(cx); await settle(); // the reading ends
    assert.match(says(view), /没有提交：刚读到新的提交/);
    assert.ok(!find(view, "last-yes"));
    assert.deepEqual([w.read().reviews.length, Boolean(w.state.approved)], [0, false]);
    await click(view, "submit");
    assert.match(says(view), new RegExp(`提交 ${w.state.head.slice(0, 7)} `));
    await click(view, "last-yes");
    assert.ok(provider === "github" ? w.read().reviews[0].sent.commit_id === w.state.head : w.read().approved);
  }
});

test("an approval whose answer got lost and that a push took back is known, and said", posix, async () => {
  const w = world(), d = await pane(w), view = await reviewDialog(d);
  await click(view, "event-approve");
  w.fault({ match: "POST .*/reviews$", times: 1, how: "lost", blind: true });
  await submit(view);
  assert.match(says(view), /还不知道这次有没有发出/);
  w.fault(); w.state.reviews[0].state = "DISMISSED"; w.save();
  await submit(view);
  assert.match(says(view), /后来又有新的提交，服务器把它作废了/);
  assert.equal(w.read().reviews.length, 1);
});

test("what is typed into a reply while it is sent stays", posix, async () => {
  const w = world("github", { threads: [{ id: "T1", path: "a.txt", line: 30, isResolved: false, isOutdated: false, comments: [{ databaseId: 5, author: "bob", body: "why?", createdAt: "", url: "u" }] }] });
  const d = await pane(w), view = await reviewDialog(d, "review");
  await click(view, "reply-T1");
  view.other.reply.type("first");
  view.other.sendReply(cx);
  view.other.reply.type("first, and a second thought");
  await settle();
  assert.match(says(view), /已回复/);
  assert.deepEqual([view.other.reply.value(), w.mine().replies.T1, w.read().threads[0].comments.at(-1).body], ["first, and a second thought", "first, and a second thought", "first"]);
});

test("a pull request that is not cloned here keeps the patch view and says why; a clone opens the diff", posix, async () => {
  const forge = (remotes) => {
    const f = new ForgeController("github"), opened = [];
    Object.assign(f, { items: [{ key: "7", number: 7, refLabel: "#7", title: "T", state: "open", files: [{ mark: "M", path: "a", add: 1, del: 1 }], url: "https://github.com/o/r/pull/7", repo: "o/r" }], selectedKey: "7", subTab: "files", ensureLoaded() {}, resolve: null });
    const ctx = { root: "/w", on: null, remotes, openDiff: (s) => { opened.push(s); return true; } };
    return { opened, view: { render: () => f.render(new Proxy({}, { get: () => "#808080" }), ctx, false, cx) } };
  };
  const core = await import("../overlay/mods/git-panel/forge-core.js");
  const real = (url) => core.detectRemotes(`origin\tgit@github.com:${url}.git (fetch)\norigin\tgit@github.com:${url}.git (push)`);
  let f = forge(real("x/y"));
  assert.match(words(f.view.render()), /不是 .*r 的克隆，不能逐行评审，只能看 Patch/);
  assert.ok(find(f.view, "fg-load-diff-7")?.click);
  await click(f.view, "fg-review-7");
  assert.deepEqual(f.opened, []);
  f = forge(real("o/r"));
  await click(f.view, "fg-review-7");
  assert.deepEqual(f.opened, [{ kind: "pr", provider: "github", repo: "o/r", number: 7, title: "T", remote: "git@github.com:o/r.git" }]);
});

test("what keeps a pull request from being read is said: no answer, no commit, half a history", posix, async () => {
  let w = world();
  w.fault({ match: ".", times: 99, how: 401 });
  let d = await pane(w);
  assert.match(says(d), /gh 没有登录/);
  w.fault(); w.state.head = "f".repeat(40); w.save();
  await show(d, w);
  assert.match(says(d), /没有取到|刚有了新的提交/);
  w = world(); d = await pane(w);
  w.fault({ match: ".", times: 99, how: "down" });
  await show(d, w, { path: "a.txt" });
  assert.match(says(d), /没有读到最新的评审，下面是上次读到的/);
  assert.ok(rowsOf(d).length, "what was read before still shows");
  w = world();
  fs.rmSync(w.root, { recursive: true, force: true });
  w.git(path.dirname(w.root), "clone", "-q", "--depth", "1", `file://${w.pr.remote}`, w.root);
  d = await pane(w);
  assert.match(says(d), /git fetch --unshallow/);
});

test("on Windows and on an SSH machine: no shell, Git where the repository is, the account here", posix, async () => {
  const w = world();
  W.platform = "windows";
  try {
    const d = await pane(w);
    await comment(d, line("extra"), "x");
    await submit(await reviewDialog(d));
    assert.equal(w.read().reviews.length, 1);
    assert.deepEqual([...new Set(W.ran.map(([cmd]) => cmd))].sort(), [process.execPath, "git"].sort());
    W.ran = [];
    W.shared["git-diff.open"] = { tab: "t1", root: w.root, on: "box", source: w.pr, at: Date.now() };
    d.render(cx); await settle();
    assert.ok(W.ran.length > 3);
    for (const [cmd, , opts] of W.ran) assert.equal(opts.on ?? null, cmd === "git" ? "box" : null);
  } finally { W.platform = "macos"; }
});

test("every line of a diff that can have a comment is one the server knows, whatever the diff", posix, async () => {
  const diff = await import("../overlay/mods/git-diff/diff.js");
  let seed = 7;
  const rand = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (const provider of ["github", "gitlab"]) {
    const w = world(provider, { edit: ({ write, many }) => {
      for (const name of ["r1.txt", "r2.txt"]) write(name, many(3 + rand(9)));
      write("a.txt", many(60).flatMap((l) => (rand(6) ? [l] : rand(2) ? [] : [`x${rand(9)}`, l, `y${rand(9)}`])));
      write("new name.txt", many(60, 100).flatMap((l) => (rand(9) ? [l] : [`z${rand(9)}`])));
    } });
    const d = await pane(w), git = (args) => W.exec("git", args, { cwd: w.root }), comments = [];
    for (const f of d.all()) {
      const lines = [...review.anchors(diff.parse((await git(review.pullPatchArgs(f, d.range.fork, d.range.tip))).stdout, true), true).values()];
      // GitLab is asked once for each comment: fewer of them.
      for (const l of provider === "github" ? lines : lines.filter(() => !rand(5))) {
        const over = review.linesOver(l, lines.length ? new Map(lines.map((x) => [x.side + x.line, x])) : new Map());
        comments.push({ id: `c${comments.length}`, body: "x", at: review.draftAt(d.range, f, l, over[rand(3)]).at });
      }
    }
    assert.ok(comments.length > 15);
    const said = await askReview("submit", w.pr, { me: "me", event: "comment", head: d.range.tip, sendId: "s", body: "", comments }, { exec: W.exec, home: tmp, appHome: tmp, platform: "macos" });
    assert.equal(said.sent.filter((id) => id !== "s").length, comments.length);
  }
});

test("the talk of a file keeps every row of the diff, in both layouts", () => {
  const unified = [{ kind: "gap" }, { kind: "hunk" }, { kind: " ", old: 1, next: 1 }, { kind: "-", old: 2 }, { kind: "+", next: 2 }], split = [{ kind: "hunk" }, { left: { n: 1 }, right: { n: 1 } }, { left: { n: 2 }, right: { n: 2 } }];
  const threads = [["new", 2], ["old", 2], ["old", 1], ["new", 9]].map(([side, line], i) => ({ id: `${i}`, path: "a", side, line, resolved: false, outdated: false, comments: [{ author: "b", body: "x" }] }));
  for (const rows of [unified, split]) {
    const out = withTalk(rows, { threads, drafts: [], folds: new Map(), columns: 40 });
    assert.deepEqual(out.filter((r) => r.kind !== "talk"), rows);
    assert.deepEqual(out.filter((r) => r.part === "head").map((r) => r.id).sort(), ["0", "1", "2"]);
    assert.match(out[0].say, /^1 条/);
    assert.equal(withTalk(rows, { threads, drafts: [], folds: new Map(), columns: 40, old: false }).filter((r) => r.part === "head").length, 1);
    assert.equal(withTalk(rows, { threads: [], drafts: [], folds: new Map(), columns: 40 }), rows);
  }
});

// ---- the same rules over made-up reviews

const dice = (seed) => { const rand = mulberry32(seed); return { yes: (p = 0.5) => rand() < p, of: (list) => list[Math.floor(rand() * list.length)], mix: (list) => list.map((x) => [rand(), x]).sort((a, b) => a[0] - b[0]).map(([, x]) => x) }; };
// Places in the diff of `world`: a line that was added, one that was removed, one that stayed, and a whole new file.
const SPOTS = [["a.txt", "+", 32, 30], ["a.txt", "+", 32, 31], ["a.txt", "-", 30, 30], ["a.txt", "-", 31, 30], ["sub/fresh.txt", "+", 1, 1], ["sub/fresh.txt", "+", 1, 2], ["new name.txt", " ", 11, 11, "old name.txt"]];

let sends = null; // the pull request of both tests
for (const provider of ["github", "gitlab"]) test(`${provider}: whoever sends and whatever gets lost, a review is public once, and only what is public is called sent`, posix, async () => {
  const { w, dir: home } = sends ??= { w: world(), dir: path.dirname(W.stateFile) }, gitlab = provider === "gitlab", clean = (text) => text.replaceAll("\r\n", "\n").trim();
  // Seeds that found a fault once, and some more.
  await Promise.all((gitlab ? [2, 6, 7] : [2, 5, 6, 7, 9, 12]).map(async (seed) => {
    const i = seed - 1, d = dice(seed), dir = path.join(home, `${provider}${i}`), file = path.join(dir, "state.json"), noDrafts = gitlab && d.yes(0.35);
    const event = d.of(["comment", "approve", "approve", ...(noDrafts ? [] : ["request_changes"])]), first = d.of(["me", "work"]);
    const comments = d.mix(SPOTS).slice(0, d.of([0, 1, 2, 3])).map(([name, kind, old, now, oldPath], k) => ({ id: `c${k}`, body: d.of(["same", "same", " padded \n", "two\r\nlines"]), at: { tip: w.state.head, path: name, oldPath, line: { kind, old, new: now }, start: null } }));
    const body = d.yes(0.4) || (event === "request_changes" && !gitlab) || (!comments.length && event !== "approve") ? "All of it" : "";
    fs.mkdirSync(dir);
    fs.writeFileSync(file, JSON.stringify({ ...w.state, noDrafts, reviewer: event === "request_changes" ? "unreviewed" : undefined }));
    const read = () => JSON.parse(fs.readFileSync(file, "utf8")), put = (more) => fs.writeFileSync(file, JSON.stringify({ ...read(), blind: false, faults: [], ...more }));
    const there = () => { const S = read(); return (gitlab
      ? S.threads.map(({ notes: [{ position: p, body }] }) => (p ? `${p.new_path} ${p.new_line ? `new ${p.new_line}` : `old ${p.old_line}`}: ${clean(body)}` : clean(body)))
      : [...S.threads.map((t) => `${t.path} ${t.diffSide === "LEFT" ? "old" : "new"} ${t.line}: ${clean(t.comments[0].body)}`), ...S.reviews.map((r) => clean(r.body)).filter(Boolean)]).sort(); };
    const one = ({ body, at: { path, line: l } }) => `${path} ${l.kind === "-" ? `old ${l.old}` : `new ${l.new}`}: ${clean(body)}`;
    const submit = (me, more) => new Promise((done) => {
      put({ me, ...more });
      const job = path.join(dir, "job.json");
      fs.writeFileSync(job, JSON.stringify({ op: "submit", dir, id: "it", bin: path.join(W.home, "bin", gitlab ? "glab" : "gh"), pr: { ...w.pr, provider }, event, head: w.state.head, sendId: "all", body, comments }));
      execFile(process.execPath, [...hurry, path.join(ROOT, "overlay/mods/git-panel/review-cli.mjs"), job], { env: { ...gitEnv, FORGE_STATE: file }, encoding: "utf8" }, (_e, stdout) => done(JSON.parse(stdout)));
    });
    const how = d.of([null, "lost", "lost", "down"]), match = !gitlab ? "POST .*/reviews$" : noDrafts ? "POST .*/discussions$" : d.of(["bulk_publish", "bulk_publish", "POST .*/draft_notes$"]);
    let about = `seed ${i + 1}: ${event}, ${comments.length} lines, body "${body}", ${first} ${how} ${match}`, dismissed = false;
    let said = await submit(first, how ? { faults: [{ match, times: 1, how, blind: d.yes(0.7) }] } : {});
    for (let n = 0; ; n++) {
      const sent = said.sent ?? said.error.sent, all = there();
      for (const c of comments) if (sent.includes(c.id)) assert.ok(all.includes(one(c)), `${about}: ${c.id} is not public`);
      if (said.ok || n === 2) break;
      const S = read(), again = d.of(["me", "work"]);
      dismissed = S.reviews.length > 0 && event !== "comment" && d.yes();
      if (dismissed) S.reviews[0].state = "DISMISSED";
      said = await submit(again, { reviews: S.reviews });
      about += `, then ${again}${dismissed ? " after a push" : ""}`;
    }
    assert.equal(said.ok, true, `${about}: ${said.error?.message}`);
    assert.deepEqual(there(), [...comments.map(one), ...(body ? [body] : [])].sort(), about);
    const S = read();
    if (gitlab) assert.deepEqual([Boolean(S.approved), S.reviewer], [event === "approve", event === "request_changes" ? "requested_changes" : undefined], about);
    else assert.deepEqual([S.reviews.map((r) => r.state), Boolean(said.dismissed)], [[dismissed ? "DISMISSED" : { comment: "COMMENTED", approve: "APPROVED", request_changes: "CHANGES_REQUESTED" }[event]], dismissed], about);
  }));
});

// The dialog of a review by itself: what the pane read is put on disk here, and `answer(job)` stands in for review-cli.mjs.
async function review7(provider, page, threads, answer) {
  W.reset(); kept.clear();
  const pr = { provider, repo: "o/r", number: 7 }, dir = path.join(tmp, "data/git-panel/pr-review"), file = path.join(dir, `${prId(pr)}.json`), jobs = [];
  fs.mkdirSync(dir, { recursive: true });
  const pull = (head) => fs.writeFileSync(file, JSON.stringify({ title: "Change 7", url: "u", state: "open", author: "alice", me: "me", head, base: "b", headRef: "feat", baseRef: "main", threads, draftsOnWeb: 0 }));
  W.answer = (_cmd, args) => { const job = JSON.parse(fs.readFileSync(args.at(-1), "utf8")); jobs.push(job); return { code: 0, stdout: JSON.stringify({ ok: true, state: {}, ...answer(job) }), stderr: "" }; };
  const start = "0".repeat(40);
  pull(start);
  W.overlays.push({ props: { prReview: { pr, tip: start, fork: "f", root: tmp, on: null, tab: "t1", page } } });
  const view = await dialog(GitPanel);
  return { view, jobs, pull, pr, state: () => W.shared[reviewKey(pr)] ?? {} };
}

test("the commit that the last step names is the one that is approved, whenever another one comes", async () => {
  for (let seed = 1; seed <= 20; seed++) {
    const d = dice(seed * 9973), provider = d.of(["github", "gitlab"]), sha = () => Array.from({ length: 40 }, () => d.of([..."0123456789abcdef"])).join(""), { view, jobs, pull, pr } = await review7(provider, "send", [], ({ op }) => (op === "submit" ? { sent: [] } : {}));
    let there = view.other.tip, at = 0, sent = 0;
    for (let round = 1; round <= 5; round++) {
      await click(view, "event-approve");
      const steps = d.mix(["ask", ...["push", "read", "read", "ask"].filter(() => d.yes(0.6))]), was = jobs.length;
      for (const step of steps) {
        if (step === "push") there = sha();
        else if (step === "read") { pull(there); W.shared[READ_AGAIN] = { id: prId(pr), at: `${++at}`, tip: there, fork: "f" }; view.render(cx); await settle(); } // as the pane does
        else if (find(view, "submit").click) await click(view, "submit");
      }
      const named = /提交这次评审？.*?提交 ([0-9a-f]{7}) /s.exec(says(view))?.[1];
      if (find(view, "last-yes")) await click(view, "last-yes");
      for (const { head } of jobs.slice(was)) { sent++; assert.equal(head.slice(0, 7), named, `seed ${seed}, round ${round}: ${steps}`); }
    }
    assert.ok(sent > 0, `seed ${seed}`);
  }
});

test("a reply takes only its own text out of the box, whatever is typed while it is sent", async () => {
  const ids = ["T1", "T2", "T3"], threads = ids.map((id, i) => ({ id, path: "a.txt", side: "new", line: 30, resolved: false, outdated: false, canReply: true, replyTo: 5 + i, comments: [{ id: 5 + i, author: "bob", body: "why?", at: 0, url: "u" }] }));
  for (let seed = 1; seed <= 12; seed++) {
    const { view, jobs, state } = await review7("github", "talk", threads, () => ({})), dies = dice(seed * 9973), kept = {}, box = view.other.reply;
    const open = async (id) => { if (view.other.replying !== id) await click(view, `reply-${id}`); assert.equal(box.value(), kept[id] ?? "", `the box of ${id}`); };
    for (let step = 1; step <= 8; step++) {
      const id = dies.of(ids), text = `${dies.of(["", " "])}answer ${step}${dies.of(["", "\n"])}`, then = dies.of(["nothing", "more", "less", "elsewhere"]), other = dies.of(ids.filter((x) => x !== id));
      await open(id); box.type(text);
      view.other.sendReply(cx);
      kept[id] = then === "more" ? `${text}, and this` : then === "less" ? "" : undefined;
      if (then === "more" || then === "less") box.type(kept[id]);
      if (then === "elsewhere") { await open(other); box.type(kept[other] = `for ${other} at ${step}`); }
      await settle();
      const said = `seed ${seed}, step ${step}, ${id}, ${then}`, job = jobs.at(-1);
      assert.deepEqual([jobs.length, job.op, job.thread.id, job.body], [step, "reply", id, text.trim()], said);
      for (const x of ids) assert.equal(state().replies?.[x] ?? "", kept[x] ?? "", `${said}: ${x}`);
      if (view.other.replying) assert.equal(box.value(), kept[view.other.replying] ?? "", said);
    }
  }
});

for (const provider of ["github", "gitlab"]) test(`${provider}: a right click on any file in the list turns its viewed mark over and leaves the others alone`, posix, async () => {
  const names = ["has space.md", "deep/er/x.js", "q'uote.txt", "字.txt"], w = world(provider, { edit: ({ write }) => { for (const n of names) write(n, ["new"]); } }), d = await pane(w), on = new Set(), there = new Set(), paths = d.all().map((f) => f.path), dies = dice(5);
  assert.equal(paths.length, 8);
  W.answer = (_cmd, args) => { // in place of review-cli.mjs, which starts gh for each mark
    const job = JSON.parse(fs.readFileSync(args.at(-1), "utf8"));
    assert.equal(job.op, "viewed"); if (job.on) there.add(job.path); else there.delete(job.path);
    return { code: 0, stdout: '{"ok":true}', stderr: "" };
  };
  for (let step = 1; step <= 40; step++) {
    const file = dies.of(paths), said = `${provider}, step ${step}: ${file}`;
    assert.doesNotThrow(() => find(d, "gd-files-vlist").pickRight(`f:files:${file}`), said);
    if (!on.delete(file)) on.add(file);
    d.render(cx);
    if (dies.yes(0.2)) { await settle(); d.render(cx); }
    assert.deepEqual(marks(d).sort(), [...on].sort(), said);
  }
  await settle();
  if (provider === "github") assert.deepEqual([...there].sort(), [...on].sort());
});
