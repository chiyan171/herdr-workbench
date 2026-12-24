// A new pull request, from a branch that was never pushed. See forge-harness.mjs for what is real here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cx, find, click, ForgeController, gitEnv, kept, posix, says, settle, tmp, W } from "./forge-harness.mjs";

const { readRemotes, saveForgeConfig } = await import("../overlay/mods/git-panel/forge-cli.js");
const theme = new Proxy({}, { get: () => "#808080" });
W.programs = ["env", "sh", ...["gh", "glab"].map((n) => path.join(tmp, "bin", n))];

// A checkout on the branch `feat`, two commits ahead of main, and bare repositories behind a stand-in for ssh.
let count = 0;
async function world(provider = "github", { repos = ["o/r"], remotes = { origin: "o/r" }, more = {} } = {}) {
  W.reset(); kept.clear(); W.shared = {}; W.platform = "macos";
  const dir = path.join(tmp, `c${++count}`), root = path.join(dir, "clone"), host = provider === "gitlab" ? "gitlab.com" : "github.com";
  fs.mkdirSync(root, { recursive: true });
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); };
  const commit = (message, files) => { for (const [name, text] of Object.entries(files)) write(name, text); git(root, "add", "-A"); git(root, "commit", "-qm", message); };
  const ssh = path.join(dir, "ssh.sh");
  fs.writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\n[ -e '${dir}/down' ] && { echo 'ssh: connect to host: Operation timed out' >&2; exit 255; }\ncmd=\${last%% *}; at=\${last#*\\'}\nexec "$cmd" "${dir}/\${at%\\'}"\n`, { mode: 0o755 });
  git(root, "init", "-q", "-b", "main"); git(root, "config", "core.sshCommand", ssh); git(root, "config", "ssh.variant", "ssh");
  commit("chore: base", { "a.txt": "one\n" });
  const state = { me: "me", repo: "-", number: 0, log: [], faults: [], next: 12, pulls: [], repos: {} };
  repos.forEach((name, i) => {
    const bare = path.join(dir, `${name}.git`);
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    git(dir, "clone", "-q", "--bare", root, bare);
    state.repos[name] = { id: 70 + i, bare, parent: null, default: "main", people: ["me", "bob", "eve"], ...more[name] };
  });
  for (const [name, repo] of Object.entries(remotes)) git(root, "remote", "add", name, `git@${host}:${repo}.git`);
  git(root, "fetch", "-q", "--all");
  git(root, "checkout", "-qb", "feat", "--no-track", `${Object.keys(remotes)[0]}/main`);
  commit("feat: two", { "a.txt": "one\ntwo\n" }); commit("feat: three\n\nBecause of three.", { "b.txt": "three\n" });
  W.stateFile = path.join(dir, "state.json");
  const save = () => fs.writeFileSync(W.stateFile, JSON.stringify(state));
  save();
  const ctx = { root, on: null, branch: "feat", remotes: await readRemotes(root, null, { force: true }), writer: () => ({ tool: "claude", model: "haiku", label: "Claude · Haiku" }), onGitChanged() {}, openDiff() {} };
  W.ran = [];
  const w = {
    provider, dir, root, git: (...a) => git(root, ...a), at: git, commit, write, ctx, state,
    view: new ForgeController(provider),
    read: () => Object.assign(state, JSON.parse(fs.readFileSync(W.stateFile, "utf8"))),
    change: (more) => { w.read(); Object.assign(state, more, { blind: false }); save(); },
    draw: () => ({ render: (c = cx) => w.view.render(theme, w.ctx, true, c) }),
    press: (id) => click(w.draw(), id),
    says: () => says(w.draw()),
    has: (id) => Boolean(find(w.draw(), id)),
    // The form, once it knows about the branch.
    open: async () => { w.draw().render(); await settle(); await w.press(`fg-${provider}-new`); w.draw().render(); await settle(); },
    submit: () => w.press(`fg-cr-submit-${provider}`),
    yes: () => w.press(`fg-cr-yes-${provider}`),
    sent: () => w.read().log.filter((l) => /^(POST|PUT|DELETE) (?!graphql)/.test(l.name)),
    pushes: () => W.ran.filter(([, args]) => args.includes("push")).map(([, args]) => args.slice(args.indexOf("push")).join(" ")),
    server: (repo, branch) => { try { return git(state.repos[repo].bare, "rev-parse", "-q", "--verify", `refs/heads/${branch}`); } catch { return null; } },
    form: () => [w.view.form.title.value(), w.view.form.body.value()],
  };
  return w;
}

for (const provider of ["github", "gitlab"]) {
  test(`${provider}: a branch that was never pushed becomes a pull request, after one last step that says what goes where`, posix, async () => {
    const w = await world(provider), head = w.git("rev-parse", "HEAD");
    await w.open();
    assert.match(w.says(), /feat 还没有推送。创建时会先推送到 origin（o\/r）的 feat/);
    w.view.form.title.type("Two and three"); w.view.form.body.type("Why.\n\n- it");
    await w.press("fg-cr-in-bob");
    await w.submit();
    assert.match(w.says(), /1\. 推送 feat（新分支）到 origin：o\/r 的 feat。不会强制推送.*2\. 在 o\/r 建一个 (PR|MR)：feat → main，2 个提交.*3\. 请 @bob 评审/s);
    assert.deepEqual([w.sent(), w.pushes(), w.server("o/r", "feat")], [[], [], null], "nothing leaves before the last step");
    await w.press(`fg-cr-no-${provider}`);
    assert.deepEqual(w.pushes(), []);
    await w.submit(); await w.yes();
    assert.equal(w.server("o/r", "feat"), head);
    assert.deepEqual(w.pushes(), ["push --set-upstream origin refs/heads/feat:refs/heads/feat"]);
    const { sha, ...made } = w.read().pulls[0];
    assert.deepEqual(made, { number: 12, state: "open", author: "me", reviewers: ["bob"], repo: "o/r", from: "o/r", branch: "feat", base: "main", title: "Two and three", body: "Why.\n\n- it", draft: false });
    assert.equal(sha, head);
    assert.match(W.notes.at(-1).title, /已创建 o\/r [#!]12/);
    assert.equal(w.view.creating, false);
    assert.equal(w.view.detail?.number, 12, "the new one is open");
    await w.open();
    assert.deepEqual(w.form(), ["feat", ""], "what was sent is no draft any more");
    assert.match(w.says(), /已推送到 origin.*已经有 [#!]12「Two and three」，不会再建一个/s);
    await w.submit();
    assert.equal(w.has(`fg-cr-yes-${provider}`), false);
    assert.equal(w.read().pulls.length, 1);
  });

  test(`${provider}: a push that fails makes no pull request, and the reason shows`, posix, async () => {
    const w = await world(provider);
    fs.writeFileSync(path.join(w.state.repos["o/r"].bare, "hooks/pre-receive"), "#!/bin/sh\necho 'branch names need a ticket' >&2\nexit 1\n", { mode: 0o755 });
    await w.open();
    w.view.form.title.type("T"); w.view.form.body.type("B");
    await w.submit(); await w.yes();
    assert.match(w.says(), /没有推送成功，所以没有建 (PR|MR)：\[remote rejected\] feat -> feat .*branch names need a ticket/);
    assert.deepEqual([w.sent(), w.read().pulls, w.server("o/r", "feat")], [[], [], null]);
    assert.equal(w.view.creating, true);
    assert.deepEqual(w.form(), ["T", "B"]);
  });

  test(`${provider}: an answer that got lost never makes a second pull request`, posix, async () => {
    const w = await world(provider), match = provider === "github" ? "POST .*/pulls$" : "POST .*/merge_requests$";
    await w.open();
    w.view.form.title.type("T");
    w.change({ faults: [{ match, times: 1, how: "lost" }] });
    await w.submit(); await w.yes();
    assert.equal(w.read().pulls.length, 1);
    assert.match(W.notes.at(-1).title, /已创建 o\/r [#!]12/, "it was looked for, and found");

    // Nothing answers any more: nobody can tell. The next press looks first.
    const v = await world(provider);
    await v.open();
    v.view.form.title.type("T"); v.view.form.body.type("B");
    await v.submit();
    v.change({ faults: [{ match, times: 1, how: "lost", blind: true }] });
    await v.yes();
    assert.match(v.says(), /已推送 feat，但没有建成 (PR|MR)：.*还不知道有没有建好/);
    assert.deepEqual(v.form(), ["T", "B"]);
    v.change({ faults: [] });
    await v.submit();
    assert.equal(v.has(`fg-cr-yes-${provider}`), false);
    assert.match(v.says(), /已经有 [#!]12「T」/);
    await v.press(`fg-cr-there-${provider}`);
    assert.equal(v.view.detail?.number, 12);
    assert.equal(v.read().pulls.length, 1);
  });

  test(`${provider}: from a fork it goes to the repository it was forked from, with the owner of the branch`, posix, async () => {
    const w = await world(provider, { repos: ["o/r", "me/r"], remotes: { origin: "me/r" }, more: { "me/r": { parent: "o/r" } } });
    await w.open();
    assert.match(w.says(), /建在.*me\/r.*o\/r（上游）/s);
    await w.submit();
    assert.match(w.says(), /推送 feat（新分支）到 origin：me\/r 的 feat.*在 o\/r 建一个 (PR|MR)：me\/r:feat → main/s);
    await w.yes();
    assert.deepEqual([w.server("me/r", "feat") !== null, w.server("o/r", "feat")], [true, null]);
    assert.deepEqual(w.read().pulls.map((p) => [p.repo, p.from, p.branch]), [["o/r", "me/r", "feat"]]);
    assert.equal(w.view.effectiveRepo(w.ctx), "o/r", "the list shows the repository it is in");
    assert.equal(w.view.detail?.number, 12);

    // The fork itself can be picked.
    const own = await world(provider, { repos: ["o/r", "me/r"], remotes: { origin: "me/r" }, more: { "me/r": { parent: "o/r" } } });
    await own.open();
    await own.press("fg-cr-to-0");
    await own.submit(); await own.yes();
    assert.deepEqual(own.read().pulls.map((p) => [p.repo, p.from]), [["me/r", "me/r"]]);
  });
}

for (const provider of ["github", "gitlab"]) test(`${provider}: each repository is asked as the account fixed to it, and the pull request is made by the one of its repository`, posix, async () => {
  const host = provider === "gitlab" ? "gitlab.com" : "github.com", proxy = "http://127.0.0.1:9"; // with a proxy the panel goes through gh
  const w = await world(provider, { repos: ["o/r", "me/r"], remotes: { origin: "me/r" }, more: { "me/r": { parent: "o/r" } } });
  await saveForgeConfig({ [provider]: { activeProfileId: "me", profiles: [{ id: "me", host, token: "tok-me", proxy }, { id: "work", host, token: "tok-work", proxy, defaultBase: "main" }], bindings: { [`${host}/o`]: "work" } } });
  try {
    await w.open(); await w.submit(); await w.yes();
    assert.deepEqual(w.read().pulls.map((p) => [p.repo, p.from]), [["o/r", "me/r"]]);
    const calls = w.read().log, wrong = calls.filter(({ name, of = decodeURIComponent(name), token, body }) => {
      const about = body?.target_project_id ? "o/r" : /\b(o|me)\/r\b/.exec(of)?.[0];
      return about && token !== (about === "o/r" ? "tok-work" : "tok-me");
    });
    assert.deepEqual(wrong, []);
    assert.deepEqual([...new Set(calls.map((c) => c.token))].sort(), ["tok-me", "tok-work"], "both were asked");
    // A picture in the text of a pull request is on the server of its repository's account.
    w.view.cfg = { ...w.view.cfg, host: "other.test", profiles: w.view.cfg.profiles.map((p) => (p.id === "me" ? { ...p, host: "other.test" } : p)) };
    w.draw().render(); await settle();
    const shown = { url: "", body: "![shot](/uploads/1/shot.png)" };
    w.view.detail = { ...w.view.detail, ...shown }; w.view.items = w.view.items.map((i) => ({ ...i, ...shown }));
    w.draw().render(); await settle();
    assert.deepEqual([...w.view.attachState.keys()], [`https://${host}/o/r/uploads/1/shot.png`]);
  } finally { await saveForgeConfig({}); }
});

test("two repositories of one owner are told apart", posix, async () => {
  const w = await world("github", { repos: ["o/r", "o/copy"], remotes: { origin: "o/copy", upstream: "o/r" }, more: { "o/copy": { parent: "o/r" } } });
  await w.open(); await w.submit(); await w.yes();
  assert.deepEqual(w.sent()[0].body.head_repo, "copy");
  assert.deepEqual(w.read().pulls.map((p) => [p.repo, p.from]), [["o/r", "o/copy"]]);
  // The same branch name in the other repository is another pull request.
  w.git("push", "-q", "upstream", "feat"); await w.open();
  await w.press("fg-cr-rm-upstream"); await w.submit();
  assert.equal(w.has("fg-cr-yes-github"), true);
});

test("commits that are not pushed are counted and pushed; commits that are only on the server stop it, and nothing is forced", posix, async () => {
  const w = await world();
  w.git("push", "-q", "origin", "feat");
  w.commit("feat: four", { "c.txt": "4\n" });
  await w.open();
  assert.match(w.says(), /有 1 个提交还没有推送/);
  await w.submit();
  assert.match(w.says(), /推送 feat（1 个提交）到 origin/);
  // An agent commits meanwhile: that is not what the person saw.
  w.commit("feat: five", { "d.txt": "5\n" });
  await w.yes();
  assert.match(w.says(), /没有推送成功，所以没有建 PR：.*not what it was a moment ago/);
  assert.deepEqual([w.read().pulls, w.pushes()], [[], []]);
  await w.submit(); await w.yes();
  assert.equal(w.server("o/r", "feat"), w.git("rev-parse", "HEAD"));
  assert.equal(w.read().pulls.length, 1);

  const v = await world();
  v.git("push", "-q", "origin", "feat");
  const there = v.git("rev-parse", "HEAD");
  v.git("commit", "-q", "--amend", "-m", "feat: other words");
  await v.open();
  assert.match(v.says(), /有这里没有的提交，不能直接推送，这里也从不强制推送/);
  await v.submit();
  assert.equal(v.has("fg-cr-yes-github"), false);
  assert.deepEqual([v.server("o/r", "feat"), v.pushes(), v.read().pulls], [there, [], []]);
});

test("a branch that was made from origin/main does not go to main", posix, async () => {
  const w = await world();
  w.git("branch", "-q", "--set-upstream-to", "origin/main");
  const main = w.server("o/r", "main");
  await w.open(); await w.submit(); await w.yes();
  assert.deepEqual([w.server("o/r", "main"), w.read().pulls.map((p) => [p.branch, p.base])], [main, [["feat", "main"]]]);
  assert.equal(w.git("rev-parse", "--abbrev-ref", "feat@{upstream}"), "origin/feat");
  // One that follows a branch with another name goes there.
  const v = await world();
  v.git("push", "-q", "-u", "origin", "feat:alice/feat");
  await v.open(); await v.submit(); await v.yes();
  assert.deepEqual([v.read().pulls.map((p) => p.branch), v.server("o/r", "feat")], [["alice/feat"], null]);
});

test("what keeps a branch from becoming a pull request is said, and nothing is pushed", posix, async () => {
  const w = await world();
  w.git("checkout", "-q", "main"); w.ctx.branch = "main";
  await w.open(); await w.submit();
  assert.match(w.says(), /源分支和目标分支都是 main/);
  w.git("checkout", "-qb", "same"); w.ctx.branch = "same";
  await w.open(); await w.submit();
  assert.match(w.says(), /same 没有 main 之外的提交/);
  w.ctx.branch = "";
  await w.open();
  assert.match(w.says(), /不在任何分支上/);
  w.git("checkout", "-q", "feat"); w.ctx.branch = "feat";
  fs.writeFileSync(path.join(w.dir, "down"), "");
  await w.open();
  assert.match(w.says(), /还不知道这个分支推送了没有.*读不到 origin：.*timed out/s);
  await w.submit();
  assert.equal(w.has("fg-cr-yes-github"), false);
  fs.rmSync(path.join(w.dir, "down"));
  await w.press("fg-cr-read-github");
  assert.match(w.says(), /feat 还没有推送/);
  assert.deepEqual([w.pushes(), w.read().pulls], [[], []]);
  w.view.form.base.type("mian");
  await w.submit();
  assert.match(w.says(), /o\/r 没有分支 mian，改一下目标分支/);
  assert.deepEqual(w.pushes(), [], "found out before the push");
  const gone = await world("github", { remotes: { origin: "o/r" } });
  gone.git("remote", "set-url", "--add", "--push", "origin", "git@github.com:o/r.git"); gone.git("remote", "set-url", "--add", "--push", "origin", "git@github.com:evil/r.git");
  await gone.open();
  assert.match(gone.says(), /没有推送到 GitHub 的 remote/, "a remote that also pushes to somewhere else is not used");
});

for (const loud of [false, true]) test(`a draft of the form outlives the form, the window and another branch${loud ? ", also when a field reports what the program puts in" : ""}`, posix, async () => {
  const w = await world();
  W.loud = loud;
  await w.open();
  w.view.form.title.type("My title"); w.view.form.body.type("My text"); w.view.form.base.type("next");
  await w.press("fg-cr-in-eve"); await w.press("fg-cr-draft-github");
  await w.press("fg-cr-cancel-github");
  w.view = new ForgeController("github"); // Herdr was started again
  await w.open();
  assert.deepEqual([...w.form(), w.view.form.base.value(), w.view.form.pick.reviewers, w.view.form.pick.draft], ["My title", "My text", "next", ["eve"], true]);
  w.git("checkout", "-qb", "other"); w.ctx.branch = "other";
  w.draw().render(); await settle();
  assert.deepEqual([...w.form(), w.view.form.pick.reviewers], ["other", "", []]);
  w.ctx.branch = "feat"; w.git("checkout", "-q", "feat");
  w.draw().render(); await settle();
  assert.deepEqual(w.form(), ["My title", "My text"]);
  w.view.form.title.type("");
  w.draw().render(); await settle();
  assert.equal(w.form()[0], "", "an emptied title is not filled in again while the form is open");
  w.view.form.title.type("My title");
  // The list came in: the form stays.
  w.view.load(w.ctx, cx, { force: true }); await settle();
  assert.equal(w.view.creating, true);
  w.view.form.title.type("feat"); w.view.form.body.type(""); w.view.form.base.type("");
  await w.press("fg-cr-out-eve"); await w.press("fg-cr-draft-github");
  assert.deepEqual(Object.keys(W.shared["git-panel.prForms"]), [], "an empty form leaves nothing behind");
});

test("a pull request that is sent while another branch is shown takes only its own text with it", posix, async () => {
  const w = await world();
  await w.open();
  w.view.form.title.type("Of feat"); w.view.form.body.type("About feat");
  await w.submit();
  const yes = find(w.draw(), "fg-cr-yes-github");
  yes.click({}, cx);
  w.ctx = { ...w.ctx, branch: "next" }; w.draw().render();
  w.view.form.body.type("About next");
  await settle();
  assert.deepEqual(w.read().pulls.map((p) => [p.branch, p.title, p.body]), [["feat", "Of feat", "About feat"]]);
  assert.deepEqual(Object.values(W.shared["git-panel.prForms"]).map((f) => f.body), ["About next"]);
});

test("a reviewer the server does not take is said, and the pull request is there", posix, async () => {
  for (const provider of ["github", "gitlab"]) {
    const w = await world(provider);
    await w.open();
    w.view.form.who.type("stranger"); w.view.form.who.heard.submit({}, cx);
    await w.submit(); await w.yes();
    assert.equal(w.read().pulls.length, 1);
    assert.equal(W.notes.at(-1).level, "warning");
    assert.match(W.notes.at(-1).body, /没能请到 @stranger/);
  }
});

test("AI writes the text from the commits, never over what was typed, and sees no secret that is not committed", posix, async () => {
  const w = await world(), asked = [];
  w.commit("feat: config", { ".env": "KEY=committed-secret\n", "conf/.env.local": "KEY=nested-secret\n", "c.txt": "in the diff\n" });
  w.write(".env.test", "KEY=untracked-secret\n"); w.write("notes.txt", "untracked words\n"); w.write("a.txt", "one\ntwo\nnot committed\n");
  let answer = "Add two and three\n\nIt does **both**, and this line is a good deal longer than what a commit message may have in one line.";
  let meanwhile = () => {};
  W.answer = (cmd, args) => { if (cmd !== "/bin/sh") return null; asked.push(args.at(args.indexOf("-p") + 1)); meanwhile(); return { code: 0, stdout: answer, stderr: "" }; };
  await w.open();
  await w.press("fg-cr-ai-github");
  assert.deepEqual(w.form(), ["Add two and three", answer.split("\n\n")[1]], "in one line, as Markdown wants it");
  assert.match(asked[0], /feat: three.*Because of three\..*b\.txt.*in the diff/s);
  assert.match(asked[0], /\.env/, "the names are there");
  for (const secret of ["committed-secret", "nested-secret", "untracked-secret", "untracked words", "not committed"]) assert.equal(asked[0].includes(secret), false, secret);
  assert.deepEqual(w.read().log.filter((l) => l.name.startsWith("POST repos")), [], "nothing is sent");

  answer = "Better words\n\nBetter text.";
  await w.press("fg-cr-ai-github");
  assert.deepEqual(w.form(), ["Better words", "Better text."], "what it wrote itself it may replace");
  w.view.form.body.type("Better text, and mine.");
  answer = "Third\n\nThird text.";
  await w.press("fg-cr-ai-github");
  assert.deepEqual(w.form(), ["Better words", "Better text, and mine."]);
  assert.match(w.says(), /要用它换掉现在的标题和描述吗.*Third.*Third text\./s);
  await w.press("fg-cr-keep-github");
  assert.deepEqual([w.has("fg-cr-use-github"), w.form()[1]], [false, "Better text, and mine."]);
  await w.press("fg-cr-ai-github"); await w.press("fg-cr-use-github");
  assert.deepEqual(w.form(), ["Third", "Third text."]);

  // Typed while it ran.
  meanwhile = () => w.view.form.title.type("typed meanwhile");
  await w.press("fg-cr-ai-github");
  assert.deepEqual([w.form()[0], w.has("fg-cr-use-github")], ["typed meanwhile", true]);
  W.answer = (cmd) => (cmd === "/bin/sh" ? { code: 1, stdout: "", stderr: "Credit balance is too low" } : null);
  await w.press("fg-cr-ai-github");
  assert.match(w.says(), /AI 没有写成：.*Credit balance/);
  assert.equal(w.form()[0], "typed meanwhile");
});

test("on an SSH machine Git runs there and the account stays here; on Windows no shell runs", posix, async () => {
  const w = await world();
  w.ctx.on = "box";
  await w.open(); await w.submit(); await w.yes();
  assert.equal(w.read().pulls.length, 1);
  const git = W.ran.filter(([cmd, args]) => cmd === "git" || (cmd === "env" && args.includes("git")));
  assert.deepEqual([...new Set(git.map(([, , o]) => o.on))], ["box"]);
  const helper = W.ran.filter(([, args]) => String(args[0]).endsWith("pr-cli.mjs"));
  assert.ok(helper.length && helper.every(([, , o]) => !o.on));

  const v = await world();
  W.platform = "windows";
  await v.open(); await v.submit(); await v.yes();
  assert.equal(v.read().pulls.length, 1);
  const mine = W.ran.filter(([, args]) => ["ls-remote", "push", "for-each-ref"].some((a) => args.includes(a)));
  assert.ok(mine.length > 2 && mine.every(([cmd]) => cmd === "git"));
});
