// The end of a pull request: merged now, or by the server when it may, and taken back. See forge-harness.mjs for what is real here.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { mulberry32 } from "./fuzz-rng.mjs";
import { gitEnv, hurry, posix, ROOT, settle, tmp, W, world } from "./forge-harness.mjs";

const { saveForgeConfig } = await import("../overlay/mods/git-panel/forge-cli.js");
const both = (name, fn) => { for (const provider of ["github", "gitlab"]) test(`${provider}: ${name}`, posix, () => fn(provider)); };
const RUNNING = [{ name: "CI", id: 5001, state: "running" }], FAILED = [{ name: "CI", id: 5001, state: "fail" }];

// Number 7 is there, and the panel shows it. `rules`: of its repository. `pull`: of the pull request.
async function landing(provider, { checks = [], rules = {}, pull = {}, ...more } = {}) {
  const w = await world(provider, { ...more, more: { "o/r": rules, ...more.more } });
  w.git("push", "-q", pull.from ? "mine" : "origin", "feat");
  w.change({ pulls: [{ repo: "o/r", number: 7, from: "o/r", branch: "feat", base: "main", title: "Two and three", body: "Why.", draft: false, state: "open", author: "me", reviewers: [], checks, ...pull }] });
  const key = `${provider === "gitlab" ? "gl-gitlab.com/" : "gh-"}o/r-7`;
  Object.assign(w, {
    key, main: w.server("o/r", "main"), head: w.git("rev-parse", "HEAD"),
    pull: () => w.read().pulls.find((p) => p.number === 7),
    show: async () => { w.draw().render(); await settle(); w.draw().render(); await settle(); },
    reload: async () => { await w.press(`fg-${provider}-ref`); await w.show(); },
    push: (name) => { w.commit(name, { [`${name}.txt`]: "x\n" }); w.git("push", "-q", "origin", "feat"); },
    open: () => w.press(`fg-mg-${key}`),
    note: () => { const n = W.notes.at(-1); return `${n?.title} | ${n?.body ?? ""}`; },
    said: () => W.notes.map((n) => `${n.title} | ${n.body ?? ""}`).join("\n"),
    puts: () => w.read().log.filter((l) => /^PUT/.test(l.name)).length,
  });
  await w.show();
  assert.equal(w.view.detail?.headSha, w.head, "the page knows which commit it shows");
  W.notes.length = 0;
  return w;
}

both("a pull request merges itself when its checks pass, and is not called merged before", async (provider) => {
  const w = await landing(provider, { checks: RUNNING });
  await w.open();
  assert.match(w.says(), new RegExp(`o/r：feat → main，到提交 ${w.head.slice(0, 7)} 为止`));
  assert.match(w.says(), /自动合并：main 的要求都满足后，(GitHub|GitLab) 会合并/);
  assert.equal(w.has("fg-mm-ok"), false, "it cannot be merged now");
  assert.deepEqual(w.sent(), [], "nothing is sent before the last step");
  await w.press("fg-mm-auto");
  assert.match(w.note(), /已打开自动合并，o\/r [#!]7 还没有合并/);
  assert.doesNotMatch(w.said(), /已合并/);
  assert.deepEqual([w.pull().state, w.server("o/r", "main")], ["open", w.main]);
  assert.match(w.says(), /状态: open.*已打开自动合并（@me）：还没有合并/);
  w.change({ pulls: [{ ...w.pull(), checks: [{ ...RUNNING[0], state: "pass" }] }] });
  await w.reload();
  assert.equal(w.pull().state, "merged");
  assert.notEqual(w.server("o/r", "main"), w.main);
});

both("the automatic merge can be taken back", async (provider) => {
  const w = await landing(provider, { checks: RUNNING, pull: { auto: { how: "merge", by: "bob" } } });
  assert.match(w.says(), /已打开自动合并（@bob）/);
  await w.open();
  assert.equal(w.has("fg-mm-auto"), false, "it is on already");
  await w.press(`fg-am-off-${w.key}`);
  assert.match(w.note(), /o\/r [#!]7 不会自动合并了/);
  assert.equal(w.pull().auto, null);
  assert.equal(w.has(`fg-am-off-${w.key}`), false);
});

test("a gh that does not know automatic merging shows the page all the same, and can still turn it on", posix, async () => {
  const w = await landing("github", { checks: RUNNING, rules: { oldGh: true } });
  assert.match(w.says(), /Two and three/);
  await w.open(); await w.press("fg-mm-auto");
  assert.match(w.note(), /已打开自动合并/);
  assert.equal(w.pull().auto.by, "me");
});

test("an older GitLab has another call for it, and one that does nothing is not believed", posix, async () => {
  const pull = { auto: { how: "merge", by: "me" } };
  const old = await landing("gitlab", { checks: RUNNING, pull, rules: { off: ["cancel_auto_merge"] } });
  await old.press(`fg-am-off-${old.key}`);
  assert.equal(old.pull().auto, null);
  assert.match(old.note(), /不会自动合并了/);
  const deaf = await landing("gitlab", { checks: RUNNING, pull, rules: { off: ["cancel_auto_merge", "cancel_merge_when_pipeline_succeeds"] } });
  await deaf.press(`fg-am-off-${deaf.key}`);
  assert.match(deaf.note(), /取消自动合并 失败 \| GitLab 没有取消自动合并/);
  assert.equal(deaf.has(`fg-am-off-${deaf.key}`), true);
});

both("it is merged at once, as picked, and its branch goes when that was asked for", async (provider) => {
  const w = await landing(provider);
  await w.open();
  assert.match(w.says(), /立即合并：现在就把它合进 main（Merge commit）/);
  await w.press("fg-mm-squash"); await w.press("fg-mm-d");
  await w.press("fg-mm-ok");
  assert.match(w.note(), /^已合并 o\/r [#!]7/);
  assert.deepEqual([w.pull().state, w.pull().how, w.server("o/r", "feat")], ["merged", "squash", null]);
  assert.equal(w.puts(), 1);
});

both("only the commit that was on screen is merged", async (provider) => {
  const w = await landing(provider);
  w.push("later");
  await w.open();
  assert.match(w.says(), new RegExp(`你看过的是 ${w.head.slice(0, 7)}，现在是 .*有新的提交`));
  assert.deepEqual([w.has("fg-mm-ok"), w.has("fg-mm-auto")], [false, false]);
  await w.press("fg-mm-read"); await w.show();
  assert.equal(w.view.detail.headSha, w.git("rev-parse", "HEAD"), "it is shown now");
  // And when the push comes between the card and the click.
  await w.open(); w.push("last");
  await w.press("fg-mm-ok");
  assert.match(w.note(), /合并 失败 \| .*有新的提交，没有合并/);
  assert.deepEqual([w.pull().state, w.server("o/r", "main")], ["open", w.main]);
  // The same for the automatic one.
  w.change({ pulls: [{ ...w.pull(), checks: RUNNING }] });
  await w.show(); await w.open(); w.push("really last");
  await w.press("fg-mm-auto");
  assert.match(w.note(), /有新的提交，没有合并/);
  assert.equal(w.pull().auto ?? null, null);
});

both("a push between the last look and the merge does not get in: the request names the commit", async (provider) => {
  for (const later of [false, true]) {
    const w = await landing(provider, { checks: later ? RUNNING : [] });
    await w.open();
    // The new commit is on the server, and the branch gets it right after the helper has looked.
    w.commit("late", { "late.txt": "x\n" }); w.git("push", "-q", "origin", "HEAD:refs/heads/aside");
    w.change({ then: { match: provider === "gitlab" ? "^GET projects/o%2Fr$" : "graphql Queue$", bare: w.state.repos["o/r"].bare, branch: "feat", sha: w.git("rev-parse", "HEAD") } });
    await w.press(later ? "fg-mm-auto" : "fg-mm-ok");
    assert.match(w.note(), /有新的提交，没有合并/);
    assert.equal(w.read().then, null, "the push came");
    assert.deepEqual([w.pull().state, w.pull().auto ?? null, w.server("o/r", "main")], ["open", null, w.main]);
  }
});

test("GitHub has nothing to wait for any more when the button is pressed: it is said, and not merged", posix, async () => {
  for (const [state, needs] of [["pass", true], ["fail", false]]) {
    const w = await landing("github", { checks: RUNNING });
    await w.open();
    w.change({ pulls: [{ ...w.pull(), checks: [{ ...RUNNING[0], state }] }], repos: { "o/r": { ...w.state.repos["o/r"], needs } } });
    await w.press("fg-mm-auto");
    assert.match(w.note(), /自动合并 失败 \| 现在没有什么要等的.*可以直接合并/);
    assert.equal(w.pull().state, "open");
  }
});

test("a merge queue takes it, and nobody says merged", posix, async () => {
  const w = await landing("github", { rules: { queue: true } });
  await w.open();
  assert.equal(w.has("fg-mm-ok"), false);
  assert.match(w.says(), /加入合并队列：现在不会合并/);
  await w.press("fg-mm-auto");
  assert.match(w.note(), /o\/r #7 在合并队列里，还没有合并/);
  assert.doesNotMatch(w.said(), /已合并/);
  assert.deepEqual([w.pull().state, w.pull().queued], ["open", true]);
  await w.open();
  assert.match(w.says(), /它已经在合并队列里/);
  assert.equal(w.has("fg-mm-auto"), false);
});

test("what the server does not allow is said before the click", posix, async () => {
  const card = async (provider, options) => { const w = await landing(provider, options); await w.open(); return [w.says().match(/(合并 [#!]7：.*)$/s)[1], w.has("fg-mm-ok"), w.has("fg-mm-auto")]; };
  let [says, now, later] = await card("github", { checks: RUNNING, rules: { auto: false } });
  assert.match(says, /main 要求的检查或评审还没有完成.*没有打开自动合并.*Settings → General → Allow auto-merge/s); assert.deepEqual([now, later], [false, false]);
  [says, now, later] = await card("github", { rules: { may: "READ" } });
  assert.match(says, /对 o\/r 没有写权限/); assert.deepEqual([now, later], [false, false]);
  [says, now, later] = await card("github", { pull: { draft: true } });
  assert.match(says, /还是 Draft/); assert.deepEqual([now, later], [false, false]);
  [says, now, later] = await card("github", { checks: FAILED, rules: { needs: false } });
  assert.match(says, /main 不要求它们通过，所以 GitHub 不会等/); assert.deepEqual([now, later], [true, false]);
  [says, now, later] = await card("gitlab", { rules: { may: "READ" } });
  assert.match(says, /没有权限合并到 main/); assert.deepEqual([now, later], [false, false]);
  [says, now, later] = await card("gitlab", { checks: RUNNING, rules: { needs: false } });
  assert.deepEqual([now, later], [true, true], "GitLab can wait for a pipeline that nobody requires");
  // Only what the repository allows can be picked.
  for (const [provider, methods, there] of [["github", ["squash", "rebase"], [false, true, true]], ["gitlab", ["merge"], [false, false, false]]]) {
    const w = await landing(provider, { rules: { methods } });
    await w.open();
    assert.deepEqual(["merge", "squash", "rebase"].map((m) => w.has(`fg-mm-${m}`)), there);
    await w.press("fg-mm-ok");
    assert.equal(w.pull().how, methods[0]);
  }
});

both("a conflict is said, and a server that says no after the click is heard", async (provider) => {
  const w = await landing(provider);
  w.at(w.root, "checkout", "-q", "main"); w.commit("other", { "a.txt": "another\n" }); w.at(w.root, "push", "-q", "origin", "main"); w.at(w.root, "checkout", "-q", "feat");
  await w.open();
  assert.match(w.says(), /和 main 有冲突，先解决/);
  assert.deepEqual([w.has("fg-mm-ok"), w.has("fg-mm-auto")], [false, false]);
  const no = await landing(provider);
  await no.open();
  no.change({ faults: [{ match: "^PUT ", times: 1, how: 403 }] });
  await no.press("fg-mm-ok");
  assert.match(no.note(), /合并 失败 \| (GitHub|GitLab) 拒绝了：Forbidden/);
  assert.equal(no.pull().state, "open");
});

both("an answer that got lost is looked up: merged when it was, and never when it was not", async (provider) => {
  const w = await landing(provider);
  await w.open();
  w.change({ faults: [{ match: "^PUT ", times: 1, how: "lost" }] });
  await w.press("fg-mm-ok");
  assert.match(w.note(), /^已合并 o\/r/);
  assert.equal(w.puts(), 1);
  const down = await landing(provider);
  await down.open();
  down.change({ faults: [{ match: "^PUT ", times: 1, how: "down" }] });
  await down.press("fg-mm-ok");
  assert.match(down.note(), /合并 失败 \| 没有收到 .* 的回应，最后一次查到的是还没有合并/);
  assert.doesNotMatch(down.said(), /已合并/);
  assert.deepEqual([down.pull().state, down.puts()], ["open", 1], "it is not sent twice");
});

test("a branch with something new on it, or in a fork, stays", posix, async () => {
  const w = await landing("github");
  await w.open(); await w.press("fg-mm-d");
  w.commit("extra", { "extra.txt": "x\n" }); w.git("push", "-q", "origin", "HEAD:refs/heads/aside");
  const extra = w.git("rev-parse", "HEAD");
  w.change({ then: { match: "^PUT ", bare: w.state.repos["o/r"].bare, branch: "feat", sha: extra } });
  await w.press("fg-mm-ok");
  assert.match(w.note(), /已合并 o\/r #7 \| 源分支 feat 上又有新的提交，没有删/);
  assert.equal(w.server("o/r", "feat"), extra);
  const fork = await landing("github", { repos: ["o/r", "me/r"], remotes: { origin: "o/r", mine: "me/r" }, more: { "me/r": { parent: "o/r" } }, pull: { from: "me/r" } });
  await fork.open();
  assert.deepEqual([fork.has("fg-mm-ok"), fork.has("fg-mm-d")], [true, false]);
});

both("a merged one is taken back by a new pull request, once, and its target stays as it is", async (provider) => {
  const w = await landing(provider);
  await w.open(); await w.press("fg-mm-ok");
  const main = w.server("o/r", "main");
  await w.press(`fg-${provider}-st-merged`); await w.show();
  await w.press(`fg-rv-${w.key}`);
  assert.match(w.says(), /在 o\/r 建一个新的 (PR|MR)，内容是把 [#!]7 的改动从 main 里去掉.*main 现在不会变/s);
  assert.equal(w.read().pulls.length, 1);
  await w.press("fg-rv-ok");
  assert.match(w.note(), /已建好 [#!]12，合并它才会撤回 o\/r [#!]7/);
  const made = w.read().pulls.at(-1);
  assert.deepEqual([made.title, made.base, made.state, w.server("o/r", "main")], ['Revert "Two and three"', "main", "open", main]);
  await w.show();
  assert.equal(w.view.detail?.number, 12, "it is shown");
  await w.press(`fg-${provider}-st-merged`); await w.show();
  await w.press(`fg-rv-${w.key}`); await w.press("fg-rv-ok");
  assert.match(w.note(), /已经有撤回 o\/r [#!]7 的/);
  assert.equal(w.read().pulls.length, 2);
});

both("a lost answer never makes a second one that takes it back", async (provider) => {
  const calls = provider === "github" ? ["graphql Revert$"] : ["^POST .*/repository/branches", "/revert$", "/merge_requests$"];
  for (const match of calls) {
    const w = await landing(provider);
    await w.open(); await w.press("fg-mm-ok");
    await w.press(`fg-${provider}-st-merged`); await w.show(); await w.press(`fg-rv-${w.key}`);
    w.change({ faults: [{ match, times: 1, how: "lost" }] });
    await w.press("fg-rv-ok");
    assert.match(w.note(), /已建好 [#!]12/, match);
    assert.equal(w.read().pulls.length, 2, match);
    assert.equal(w.git("ls-remote", "origin", "refs/heads/revert-*").split("\n").length, 1, match);
  }
});

test("GitLab: a target whose last commit is a revert itself does not pass for the one that is asked for", posix, async () => {
  const w = await landing("gitlab");
  await w.open(); await w.press("fg-mm-ok");
  w.at(w.root, "fetch", "-q", "origin"); w.at(w.root, "checkout", "-q", "-B", "main", "origin/main"); w.commit('Revert "something else"', { "z.txt": "z\n" }); w.at(w.root, "push", "-q", "origin", "main");
  await w.press("fg-gitlab-st-merged"); await w.show(); await w.press(`fg-rv-${w.key}`);
  // Also when the first try broke off with the branch made and nothing on it.
  w.change({ faults: [{ match: "/revert$", times: 1, how: "down", blind: true }] });
  await w.press("fg-rv-ok");
  assert.equal(w.read().pulls.length, 1);
  w.change({ faults: [], blind: false }); await w.press(`fg-rv-${w.key}`); await w.press("fg-rv-ok");
  assert.match(w.note(), /已建好 !12/);
  w.at(w.root, "fetch", "-q", "origin");
  const branch = w.read().pulls.at(-1).branch;
  assert.notEqual(w.at(w.root, "diff", "--stat", `origin/main...origin/${branch}`), "", "it takes something back");
});

test("GitHub gives up waiting for its own work: what became of it is looked up, not called refused", posix, async () => {
  const w = await landing("github", { checks: RUNNING });
  await w.open();
  w.change({ faults: [{ match: "graphql Enable$", times: 1, how: "timeout" }] });
  await w.press("fg-mm-auto");
  assert.equal(w.pull().auto.by, "me");
  assert.doesNotMatch(w.note(), /失败|拒绝/);
});

test("a GitLab that cannot take it back says so, and leaves no branch behind", posix, async () => {
  for (const [rules, moved, why] of [[{ off: ["revert"] }, false, /这个 GitLab 没有撤回的接口/], [{}, true, /不能自动撤回：main 后来改过同样的地方/]]) {
    const w = await landing("gitlab", { rules });
    await w.open(); await w.press("fg-mm-ok");
    if (moved) { w.at(w.root, "fetch", "-q", "origin"); w.at(w.root, "checkout", "-q", "-B", "main", "origin/main"); w.commit("other", { "a.txt": "another\n" }); w.at(w.root, "push", "-q", "origin", "main"); }
    await w.press("fg-gitlab-st-merged"); await w.show(); await w.press(`fg-rv-${w.key}`); await w.press("fg-rv-ok");
    assert.match(w.note(), why);
    assert.deepEqual([w.read().pulls.length, w.git("ls-remote", "origin", "refs/heads/revert-*")], [1, ""]);
  }
});

test("failed checks run again: the last run of each, and what cannot is said", posix, async () => {
  const w = await landing("github", { checks: [...FAILED, { name: "lint", id: 5002, state: "pass" }, { name: "old", id: 5003, state: "fail", old: true }] });
  await w.press("fg-sub-ci"); await w.press(`fg-rr-${w.key}`);
  assert.match(w.note(), /已重跑：CI \| old：GitHub 拒绝了：Unable to retry/);
  assert.deepEqual(w.sent().map((l) => l.name), ["POST repos/o/r/actions/runs/5003/rerun-failed-jobs", "POST repos/o/r/actions/runs/5001/rerun-failed-jobs"].sort());
  assert.deepEqual(w.pull().checks.map((c) => c.state), ["running", "pass", "fail"]);
  const other = await landing("github", { checks: [{ ...FAILED[0], app: "other" }] });
  await other.press("fg-sub-ci"); await other.press(`fg-rr-${other.key}`);
  assert.match(other.note(), /重跑检查 失败 \| 没有能重跑的：失败的检查不是 GitHub Actions 跑的/);
  const lab = await landing("gitlab", { checks: FAILED });
  await lab.press("fg-sub-ci"); await lab.press(`fg-rr-${lab.key}`);
  assert.match(lab.note(), /已重跑：流水线 #5001/);
  assert.equal(lab.pull().checks[0].state, "running");
});

both("all of it is done as the account fixed to the repository", async (provider) => {
  const host = provider === "gitlab" ? "gitlab.com" : "github.com", proxy = "http://127.0.0.1:9";
  await saveForgeConfig({ [provider]: { activeProfileId: "me", profiles: [{ id: "me", host, token: "tok-me", proxy }, { id: "work", host, token: "tok-work", proxy }], bindings: { [`${host}/o`]: "work" } } });
  try {
    const w = await landing(provider, { checks: RUNNING });
    await w.open(); await w.press("fg-mm-auto"); await w.press(`fg-am-off-${w.key}`);
    w.change({ pulls: [{ ...w.pull(), checks: FAILED }] }); await w.reload();
    await w.press("fg-sub-ci"); await w.press(`fg-rr-${w.key}`);
    w.change({ pulls: [{ ...w.pull(), checks: [] }] }); await w.show(); await w.open(); await w.press("fg-mm-ok");
    await w.press(`fg-${provider}-st-merged`); await w.show(); await w.press(`fg-rv-${w.key}`); await w.press("fg-rv-ok");
    assert.equal(w.read().pulls.length, 2);
    assert.deepEqual(w.read().log.filter((l) => l.token !== "tok-work").map((l) => l.name), []);
  } finally { await saveForgeConfig({}); }
});

// ---- pr-cli.mjs by itself, many at once: each case has a server of its own

// The pull request 7 on a server that all cases below share: each has a copy, and no git runs to make that. `grow` makes the
// commits of many branches with one git: [name, from, [[message, { file: text }, the other parent of a merge]]].
let shared = null, made = 0;
const headOf = (bare, name) => fs.readFileSync(path.join(bare, "refs/heads", name), "utf8").trim();
function grow(bare, branches) {
  const data = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  execFileSync("git", ["--git-dir", bare, "fast-import", "--quiet"], { env: gitEnv, input: branches.map(([name, from, commits]) => commits.map(([message, files, other], k) =>
    `commit refs/heads/${name}\ncommitter a <a@example.com> 1 +0000\n${data(message)}${k || !from ? "" : `from ${from}\n`}${other ? `merge ${other}\n` : ""}${Object.entries(files).map(([file, text]) => `M 100644 inline ${file}\n${data(text)}`).join("")}`).join("\n")).join("\n") });
}
function server() {
  if (shared) return shared;
  const bare = path.join(tmp, "land.git"), pull = { repo: "o/r", number: 7, from: "o/r", branch: "feat", base: "main", title: "Two", body: "", draft: false, state: "open", author: "me", reviewers: [], checks: [] };
  execFileSync("git", ["init", "-q", "--bare", "--template=", "-b", "main", bare], { env: gitEnv });
  grow(bare, [["main", null, [["base", { "a.txt": "one\n" }]]]]);
  grow(bare, [["feat", headOf(bare, "main"), [["two", { "a.txt": "one\ntwo\n" }], ["three", { "b.txt": "three\n" }]]]]);
  grow(bare, [["late", headOf(bare, "feat"), [["late", { "late.txt": "x\n" }]]]]);
  return shared = { bare, sha: headOf(bare, "feat"), late: headOf(bare, "late"), state: { me: "me", repo: "-", number: 0, log: [], faults: [], next: 12, pulls: [pull], repos: { "o/r": { id: 70, bare, parent: null, default: "main", people: ["me", "bob"] } } } };
}
// A copy of `from`: { bare, state }. run(op, more): what the program says.
function alone(provider, from, set = () => {}) {
  const dir = path.join(tmp, `x${++made}`), bare = path.join(dir, "r.git"), file = path.join(dir, "state.json"), state = structuredClone(from.state);
  fs.mkdirSync(path.join(dir, "data/pr-review"), { recursive: true });
  fs.writeFileSync(path.join(dir, "data/forge-config.json"), "{}");
  fs.cpSync(from.bare, bare, { recursive: true });
  state.repos["o/r"].bare = bare;
  set(state, (name, sha) => fs.writeFileSync(path.join(bare, "refs/heads", name), `${sha}\n`));
  fs.writeFileSync(file, JSON.stringify(state));
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  return { bare, read, change: (more) => fs.writeFileSync(file, JSON.stringify({ ...read(), ...more })), run: (op, more = {}) => new Promise((done) => {
    const job = path.join(dir, `job-${op}.json`);
    fs.writeFileSync(job, JSON.stringify({ op, dir: path.join(dir, "data/pr-review"), bin: path.join(tmp, "bin", provider === "gitlab" ? "glab" : "gh"), pr: { provider, repo: provider === "gitlab" ? "gitlab.com/o/r" : "o/r", number: 7 }, ...more }));
    execFile(process.execPath, [...hurry, path.join(ROOT, "overlay/mods/git-panel/pr-cli.mjs"), job], { env: { ...gitEnv, FORGE_STATE: file }, encoding: "utf8" }, (_e, stdout) => done(JSON.parse(stdout)));
  }) };
}

both("whatever the server does and whoever pushes, only the commit that was seen is merged, and merged is said only of what is merged", async (provider) => {
  const all = server(), gitlab = provider === "gitlab", { sha } = all;
  // Each way it can go comes once or twice; the rest is by chance.
  await Promise.all([["between"], ["between"], ["before"], [null, "lost"], [null, "lost"], [null, "timeout"], [null, "timeout"], [null], [null], [null]].map(async ([push, trouble = null], i) => {
    const rand = mulberry32((i + 1) * 9973), of = (list) => list[Math.floor(rand() * list.length)], waits = trouble === "timeout"; // only what GitHub does itself later ends like that
    const checks = waits ? of([RUNNING, FAILED]) : of([[], [], RUNNING, FAILED]), rules = { needs: waits || rand() < 0.7, queue: !gitlab && !waits && rand() < 0.2 }, later = checks.length > 0 && (rules.needs || rand() < 0.5) || rules.queue, how = of(["merge", "squash"]);
    const fault = trouble === "timeout" && gitlab ? "lost" : trouble, merge = later && !gitlab ? "graphql Enable$" : "^PUT ";
    const x = alone(provider, all, (S, put) => {
      Object.assign(S.repos["o/r"], rules); Object.assign(S.pulls[0], { checks });
      if (push === "before") put("feat", all.late);
      if (push === "between") S.then = { match: gitlab ? "^GET projects/o%2Fr$" : "graphql Queue$", bare: S.repos["o/r"].bare, branch: "feat", sha: all.late };
      if (fault) S.faults = [{ match: merge, times: 1, how: fault }];
    });
    const said = await x.run("merge", { sha, later, method: how, deleteBranch: rand() < 0.3 }), now = x.read(), p = now.pulls[0];
    const about = `seed ${i + 1}: ${JSON.stringify({ checks: checks[0]?.state, ...rules, later, how, push, fault })}: ${JSON.stringify(said)}`;
    assert.equal(p.state === "merged" || Boolean(p.auto) || Boolean(p.queued), said.ok && said.outcome !== "open", about);
    if (said.ok) assert.equal(said.outcome === "merged", p.state === "merged", about);
    if (push) assert.deepEqual([p.state, p.auto ?? null, said.error?.kind], ["open", null, "moved"], `${about}: a commit that nobody looked at`);
    // An answer that got lost is looked for: the server is there, so nobody is left in doubt.
    else if (p.state === "merged" || p.auto || p.queued) assert.equal(said.ok, true, about);
    else assert.ok(!fault || said.error?.kind === "refused" || said.outcome === "open", about);
    assert.equal(now.log.filter((l) => new RegExp(merge).test(typeof l.body === "string" ? `${l.name} ${l.body}` : l.name)).length <= 1, true, `${about}: asked once`);
  }));
});

both("what takes a merged one back takes back all of it and nothing else, whatever is on the target and wherever the first try broke off", async (provider) => {
  const all = server(), gitlab = provider === "gitlab", rand = mulberry32(65537), of = (list) => list[Math.floor(rand() * list.length)];
  // What the server leaves of a merge, each way. What came on main after it is on a branch of its own for each case.
  const files = { "a.txt": "one\ntwo\n", "b.txt": "three\n" }, main = headOf(all.bare, "main"), { bare } = alone(provider, all);
  grow(bare, [["merge", main, [["Merge pull request #7", files, all.sha]]], ["squash", main, [["Two (#7)", files]]]]);
  const own = 'Revert "something else"', faults = [null, { how: "down", blind: true }, { how: "lost" }, gitlab ? { how: "lost", blind: true } : { how: "timeout" }];
  const cases = faults.map((fault, i) => ({ i, how: i % 2 ? "merge" : "squash", fault, after: [...Array.from({ length: Math.floor(rand() * 3) }, () => "Another one"), ...(i === 1 || rand() < 0.5 ? [i === 1 ? own : of([own, "Revert it"])] : [])],
    match: !gitlab ? "graphql Revert$" : i === 1 ? "/revert$" : of(["/revert$", "^POST .*/repository/branches"]) }));
  grow(bare, cases.filter((c) => c.after.length).map(({ i, how, after }) => [`after${i}`, headOf(bare, how), after.map((message, k) => [message, { [`after${k}.txt`]: `${k}\n` }])]));
  await Promise.all(cases.map(async ({ i, how, fault, after, match }) => {
    const main = headOf(bare, after.length ? `after${i}` : how), about = `case ${i}: ${how}, then ${JSON.stringify(after)}, ${fault ? `${match} ${JSON.stringify(fault)}` : "no fault"}`;
    const x = alone(provider, { bare, state: all.state }, (S, put) => { put("main", main); Object.assign(S.pulls[0], { state: "merged", how, sha: all.sha, merged: headOf(bare, how) }); if (fault) S.faults = [{ match, times: 1, ...fault }]; });
    let said = await x.run("revert");
    // Nobody answered any more: the person asks again later.
    if (fault?.blind) { assert.equal(said.ok, false, about); x.change({ faults: [], blind: false }); said = await x.run("revert"); }
    const { pulls } = x.read(), p = pulls.at(-1);
    assert.equal(said.ok, true, `${about}: ${said.error?.message}`);
    assert.deepEqual([pulls.length, p.state, p.base, headOf(x.bare, "main")], [2, "open", "main", main], about);
    // What main has more than before the merge, once this is in too, is what came after it.
    const diff = execFileSync("git", ["--git-dir", x.bare, "diff", "--name-only", `${pulls[0].merged}^1`, p.branch], { env: gitEnv, encoding: "utf8" });
    assert.deepEqual(diff.split("\n").filter(Boolean), after.map((_, k) => `after${k}.txt`), about);
  }));
});
