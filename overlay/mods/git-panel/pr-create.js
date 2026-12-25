// The form of a new pull request: what is not pushed yet, where it goes, its text, and the last step before anything is sent.
import { div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, Textarea, TextareaState } from "gpui-base";
import { exec, shared, setShared } from "herdr";
import { resolveVerifiedRemoteEntry, shortRepoName } from "./forge-core.js";
import * as forge from "./forge-cli.js";
import { isShared, READ } from "./git.js";
import { perform, remoteTip } from "./ops.js";
import { card } from "./pr-card.js";
import * as write from "./write.js";

// What was typed and picked, by checkout and branch. Herdr keeps it on disk.
const FORMS = "git-panel.prForms";
const PEOPLE = 12;
const sameRepo = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// The remotes that push to one repository of this server, and to nothing else.
function pushRemotes(remotes, provider) {
  return Object.values(remotes?.byName ?? {}).filter(({ push }) => push.length && push.every((e) => e.provider === provider && sameRepo(e.spec, push[0].spec)))
    .map(({ remote, push }) => ({ remote, spec: push[0].spec }));
}

export class CreateForm {
  constructor(provider) {
    this.provider = provider;
    this.kind = provider === "gitlab" ? "MR" : "PR";
    this.title = InputState.new({ placeholder: `${this.kind} 标题…` });
    this.base = InputState.new({ placeholder: "目标分支（留空使用默认分支）" });
    this.body = TextareaState.new({ placeholder: "描述本次改动背景、方案与验证结果…", rows: 5 });
    this.who = InputState.new({ placeholder: "筛选，或输入用户名后回车" });
    for (const field of [this.title, this.base, this.body]) field.on("change", () => this.save());
    this.who.on("change", (_e, cx) => cx.notify());
    this.who.on("submit", (_e, cx) => { this.toggle(this.who.value().trim().replace(/^@/, "")); this.who.set_value(""); cx.notify(); });
    this.key = "";
    this.at = null; // what read() found out about the branch
    this.step = null; // the last step: what will be done, as it was confirmed
    this.trouble = null;
    this.jobs = new Map(); // by key: the program that writes the text
    this.offers = new Map(); // what it wrote when there was already a text
    this.wrote = new Map(); // what it wrote that was put in
  }

  release() { for (const f of [this.title, this.base, this.body, this.who]) f.release(); }

  now() { return { title: this.title.value(), body: this.body.value(), base: this.base.value(), ...this.pick }; }

  save() {
    if (!this.pick) return; // show() is filling the fields in
    const { [this.key]: _was, ...others } = shared(FORMS) ?? {}, now = this.now();
    setShared(FORMS, JSON.stringify(now) === JSON.stringify(this.start) ? others : { ...others, [this.key]: now });
  }

  // The draw calls it: whatever changed the branch, a button never finds the text of another one.
  show(ctx, base = "") {
    const key = JSON.stringify([ctx.on ?? "", ctx.root, this.provider, ctx.branch ?? ""]);
    if (key === this.key) return;
    this.key = key; this.at = null; this.step = null; this.trouble = null; this.reading = null;
    this.start = { title: ctx.branch ?? "", body: "", base, draft: false, reviewers: [], remote: "", to: "" };
    const { title, body, base: into, ...pick } = { ...this.start, ...shared(FORMS)?.[key] };
    this.pick = null;
    this.title.set_value(title || this.start.title); this.body.set_value(body); this.base.set_value(into); this.who.set_value("");
    this.pick = pick;
  }

  // Opened by its button. The account's own base branch can have come in since.
  open(ctx, base) {
    this.show(ctx, base);
    const was = this.start.base;
    this.start.base = base;
    if (this.base.value() === was) this.base.set_value(base);
    if (!this.title.value().trim()) this.title.set_value(this.start.title);
    this.at = null;
    this.reading = null;
  }

  // What was sent is no draft any more, unless something else was written meanwhile.
  sent(key, was) {
    const { [key]: now, ...others } = shared(FORMS) ?? {};
    if (now && JSON.stringify(now) !== JSON.stringify(was)) return;
    setShared(FORMS, others);
    if (key === this.key) this.key = "";
  }

  toggle(name) {
    if (!name) return;
    const has = this.pick.reviewers.some((r) => sameRepo(r, name));
    this.pick.reviewers = has ? this.pick.reviewers.filter((r) => !sameRepo(r, name)) : [...this.pick.reviewers, name];
    this.save();
  }

  // ---- the branch, and where it goes

  async git(ctx, args) { return exec("git", [...READ, ...args], { cwd: ctx.root, on: ctx.on }); }

  // Reads all of it again: { sha, remote, spec, remotes, to, base, branch, people, existing, push: null | { fresh, count }, … }.
  async read(ctx, scope) {
    const { root, on, branch } = ctx;
    if (!branch) throw new Error(`现在不在任何分支上。先建一个分支，再来建 ${this.kind}`);
    const live = await forge.readRemotes(root, on, { force: true }), remotes = pushRemotes(live, this.provider);
    if (!remotes.length) throw new Error(`这个仓库没有推送到 ${this.provider === "gitlab" ? "GitLab" : "GitHub"} 的 remote，先添加一个`);
    const ref = await this.git(ctx, ["for-each-ref", "--format=%(objectname)%1f%(upstream:remotename)%1f%(upstream:remoteref)%1f%(upstream:track)", `refs/heads/${branch}`]);
    const [sha, upRemote, upRef = "", track = ""] = ref.stdout.trim().split("\x1f");
    if (!sha) throw new Error(ref.stderr.trim() || `${branch} 上还没有提交`);
    const by = (name) => remotes.find((r) => r.remote === name);
    const { remote, spec } = by(this.pick.remote) ?? by(upRemote) ?? by("origin") ?? remotes[0];
    const upstream = upRemote === remote && !track.includes("gone") ? upRef.replace(/^refs\/heads\//, "") : "";
    // The list may show another repository. It is where this goes only when this checkout knows it.
    const listed = scope && !sameRepo(scope, spec) && resolveVerifiedRemoteEntry(live, this.provider, scope) ? scope : "";
    const look = await forge.lookForCreate(this.provider, spec, { head: { branch, upstream }, to: this.pick.to || listed, base: this.base.value().trim() });
    const tip = await remoteTip({ root, on, remote, branch: look.branch });
    if (tip.error) throw new Error(`读不到 ${remote}：${tip.error}`);
    const others = Object.values(live.byName).flatMap((r) => r.fetch).filter((e) => e.provider === this.provider).map((e) => e.spec);
    const targets = [look.head, look.parent, ...others].filter(Boolean).filter((a, i, all) => all.findIndex((b) => sameRepo(a, b)) === i);
    const at = { ...look, sha, remote, spec, remotes, targets, track: upstream !== look.branch, push: null, ahead: false };
    if (tip.sha !== sha) {
      if (tip.sha && (await this.git(ctx, ["merge-base", "--is-ancestor", tip.sha, sha])).code !== 0) at.ahead = true;
      else at.push = { fresh: !tip.sha, count: tip.sha ? Number((await this.git(ctx, ["rev-list", "--count", `${tip.sha}..${sha}`])).stdout) : null };
    }
    const from = await this.baseHere(ctx, live, at);
    at.commits = from && Number((await this.git(ctx, ["rev-list", "--count", `${from}..${sha}`])).stdout);
    return at;
  }

  // The commit this checkout knows as the target branch, or null.
  async baseHere(ctx, live, { to, remote, base }) {
    const target = resolveVerifiedRemoteEntry(live, this.provider, to)?.remote;
    for (const ref of [target && `refs/remotes/${target}/${base}`, `refs/remotes/${remote}/${base}`, `refs/heads/${base}`].filter(Boolean)) {
      const r = await this.git(ctx, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]);
      if (r.code === 0) return r.stdout.trim();
    }
    return null;
  }

  // `why`: what went wrong just now, which stays.
  refresh(view, ctx, cx, why = null) {
    const key = this.key, turn = this.reading = {};
    this.trouble = why;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      let at = null, trouble = why;
      try { at = await this.read(ctx, view.effectiveRepo(ctx)); } catch (e) { trouble ??= e.message; }
      if (this.key !== key || this.reading !== turn) return;
      this.at = at; this.trouble = trouble;
      cx.notify();
    });
  }

  // ---- the last step

  ask(view, ctx, cx) {
    const key = this.key, sent = this.now();
    if (!sent.title.trim()) { this.trouble = "先写标题"; return; }
    view.runAction(ctx, "核对", async () => {
      this.trouble = null;
      this.reading = {};
      let at;
      try { at = await this.read(ctx, view.effectiveRepo(ctx)); } catch (e) { if (this.key === key) this.trouble = e.message; return { notice: null }; }
      if (this.key !== key) return { notice: null };
      this.at = at;
      if (at.ahead || at.existing) return { notice: null }; // the form says so
      if (sameRepo(at.head, at.to) && at.branch === at.base) this.trouble = `源分支和目标分支都是 ${at.base}。先建一个新分支，再来建 ${this.kind}`;
      else if (at.commits === 0) this.trouble = `${ctx.branch} 没有 ${at.base} 之外的提交，没有东西可以建 ${this.kind}`;
      else this.step = { at, sent };
      return { notice: null };
    }, cx);
  }

  go(view, ctx, cx) {
    const { at, sent } = this.step, key = this.key;
    this.step = null;
    view.runAction(ctx, `创建 ${this.kind}`, async (cx) => {
      let pushed = false;
      try {
        if (at.push) {
          const r = await perform({ op: "push", root: ctx.root, on: ctx.on, branch: ctx.branch, remote: at.remote, remoteBranch: at.branch, track: at.track, expect: { refs: [[`refs/heads/${ctx.branch}`, at.sha]] } });
          if (r.error) throw new Error(`没有推送成功，所以没有建 ${this.kind}：${r.error}`);
          pushed = true;
          ctx.onGitChanged?.(cx);
        }
        const made = await forge.createItem(this.provider, { title: sent.title, body: sent.body, base: at.base, draft: sent.draft, reviewers: sent.reviewers, branch: at.branch, to: at.to }, { cwd: ctx.root, on: ctx.on, repo: at.spec });
        if (!made.existed) this.sent(key, sent);
        view.showMade(ctx, made, cx);
        const name = `${shortRepoName(made.repo)} ${this.kind === "MR" ? "!" : "#"}${made.number}`;
        if (made.existed) return { notice: { title: `已经有 ${name}，没有再建一个`, body: "你写的内容还在表单里", level: "warning" } };
        return { notice: { title: `已创建 ${name}`, body: made.warning ?? made.title, level: made.warning ? "warning" : "info" } };
      } catch (e) {
        if (this.key === key) this.refresh(view, ctx, cx, pushed ? `已推送 ${at.branch}，但没有建成 ${this.kind}：${e.message}` : e.message);
        throw e;
      }
    }, cx);
  }

  // ---- the text

  // A second press while it runs drops the answer.
  generate(view, ctx, cx) {
    const key = this.key;
    if (this.jobs.has(key)) { this.jobs.delete(key); return; }
    const job = {}, who = ctx.writer();
    this.jobs.set(key, job); this.offers.delete(key); this.trouble = null;
    cx.spawn(async (cx) => {
      let done;
      try {
        const at = this.at ?? await this.read(ctx, view.effectiveRepo(ctx)), base = this.base.value().trim() || at.base;
        const from = await this.baseHere(ctx, ctx.remotes, { ...at, base });
        if (!from) done = { error: `本地没有 ${base}，AI 看不到改了什么。先在 Git 标签页点 Fetch` };
        else {
          const facts = await write.gatherPr({ root: ctx.root, on: ctx.on, base: from, head: at.sha });
          done = facts.error ? facts : await write.write(who, write.promptPr({ ...facts, branch: ctx.branch, base }), write.cleanPr);
        }
      } catch (e) { done = { error: String(e?.message ?? e) }; }
      if (this.jobs.get(key) !== job) return;
      this.jobs.delete(key);
      if (done.error) { if (this.key === key) this.trouble = `AI 没有写成：${done.error}`; }
      else if (this.key === key && this.untouched()) this.fill(done.message);
      else this.offers.set(key, done.message);
      cx.notify();
    });
  }

  // Nobody typed here: it is empty, or as the form or the program filled it in.
  untouched() {
    const title = this.title.value(), body = this.body.value(), wrote = this.wrote.get(this.key);
    return (!title.trim() || title === this.start.title || title === wrote?.title) && (!body.trim() || body === wrote?.body);
  }

  // As typing would put it in: undo brings back what was there.
  fill(text) {
    this.offers.delete(this.key);
    this.wrote.set(this.key, text);
    for (const [field, value] of [[this.title, text.title], [this.body, text.body]]) {
      field.set_selected_range({ start: 0, end: field.value().length });
      field.replace(value);
    }
    this.save();
  }

  // ---- drawing

  // What the person has to know about the branch before anything is sent.
  state(t, view, ctx, { actBtn }) {
    const at = this.at, line = (color, text) => div().flex_1().min_w(0).text_size(11.5).text_color(color).child(text);
    const row = (...kids) => h_flex().flex_none().gap(8).items_center().children(kids);
    const retry = () => actBtn(`fg-cr-read-${this.provider}`, "再查一次", (cx) => this.refresh(view, ctx, cx));
    if (!at) return row(line(t.dim, this.trouble ? "还不知道这个分支推送了没有" : "正在查这个分支推送了没有…"), ...(this.trouble ? [retry()] : []));
    const place = `${at.remote}（${shortRepoName(at.spec)}）的 ${at.branch}`;
    if (at.ahead) return row(line(t.blocked, `${place} 有这里没有的提交，不能直接推送，这里也从不强制推送。先在 Git 标签页拉取，再回来`), retry());
    if (!at.push) return row(line(t.muted, `已推送到 ${place}`));
    const then = at.existing ? `不在 ${place} 里` : `创建时会先推送到 ${place}`;
    return row(line(t.foreground, at.push.fresh ? `${ctx.branch} 还没有推送。${then}` : `有 ${at.push.count} 个提交还没有推送。${then}`));
  }

  render(t, view, ctx, cx, { pill, actBtn }) {
    const p = this.provider, at = this.at, pick = this.pick, job = this.jobs.get(this.key), offer = this.offers.get(this.key), sign = this.kind === "MR" ? "!" : "#";
    if (!at && !this.reading) this.refresh(view, ctx, cx);
    const label = (text) => div().flex_none().text_size(11).text_color(t.muted).child(text);
    const field = (state) => h_flex().h(28).px(8).items_center().rounded(6).bg(t.raised).border_1().border_color(t.border).child(Input.new(state).flex_1().min_w(0).text_size(12).text_color(t.foreground));
    const again = (change) => (cx) => { change(); this.save(); this.at = null; this.refresh(view, ctx, cx); };
    const chosen = pick.reviewers, want = this.who.value().trim().toLowerCase();
    const people = (at?.people ?? []).filter((n) => n.toLowerCase().includes(want) && !chosen.some((r) => sameRepo(r, n)));
    return v_flex().flex_none().gap(10)
      .child(h_flex().flex_none().gap(8).items_center()
        .child(div().flex_none().font_semibold().text_size(13.5).child(`新建 ${p === "gitlab" ? "GitLab MR" : "GitHub PR"}`))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(ctx.branch ? `源分支: ${ctx.branch}` : ""))
        .child(actBtn(`fg-cr-cancel-${p}`, "取消", () => { view.creating = false; }))
        .child(actBtn(`fg-cr-submit-${p}`, view.busy || `提交 ${this.kind}…`, (cx) => this.ask(view, ctx, cx), { accent: true })))
      .child(this.state(t, view, ctx, { actBtn }))
      .when(Boolean(this.trouble), (e) => e.child(div().id(`fg-cr-why-${p}`).flex_none().p(8).rounded(6).bg(t.raised).text_size(11.5).text_color(t.ansi1).child(this.trouble)))
      .when(Boolean(at?.existing), (e) => e.child(h_flex().flex_none().gap(8).items_center().p(8).rounded(6).bg(t.raised)
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.blocked).child(`${at.branch} → ${at.base} 已经有 ${sign}${at.existing.number}「${at.existing.title}」，不会再建一个`))
        .child(actBtn(`fg-cr-there-${p}`, "打开它", (cx) => view.showMade(ctx, at.existing, cx)))))
      .when((at?.remotes.length ?? 0) > 1, (e) => e.child(h_flex().flex_none().gap(4).items_center().flex_wrap().child(label("推送到"))
        .children(at.remotes.map((r) => pill(`fg-cr-rm-${r.remote}`, `${r.remote} · ${shortRepoName(r.spec)}`, r.remote === at.remote, again(() => { pick.remote = r.remote; }))))))
      .when((at?.targets.length ?? 0) > 1, (e) => e.child(h_flex().flex_none().gap(4).items_center().flex_wrap().child(label("建在"))
        .children(at.targets.map((r, i) => pill(`fg-cr-to-${i}`, `${shortRepoName(r)}${at.parent && sameRepo(r, at.parent) ? "（上游）" : ""}`, sameRepo(r, at.to), again(() => { pick.to = r; }))))))
      .child(h_flex().flex_none().gap(6).items_center()
        .child(label("标题")).child(div().flex_1())
        .child(actBtn(`fg-cr-ai-${p}`, job ? "AI 正在写…（点击取消）" : `✨ AI 写 · ${ctx.writer().label}`, (cx) => this.generate(view, ctx, cx))
          .tooltip("用这个分支的提交和 diff 写标题和描述。未提交的改动和 .env 的内容不会发给模型。你写过的内容不会被直接替换")))
      .child(field(this.title))
      .when(Boolean(offer), (e) => e.child(v_flex().flex_none().p(8).gap(6).rounded(6).bg(t.raised).border_1().border_color(t.accent)
        .child(div().text_size(11).text_color(t.muted).child("AI 写好了。要用它换掉现在的标题和描述吗？"))
        .child(div().text_size(12).font_medium().text_color(t.foreground).child(offer.title))
        .child(div().text_size(11.5).text_color(t.foreground).child(offer.body.length > 1200 ? `${offer.body.slice(0, 1200)}…` : offer.body))
        .child(h_flex().gap(6).child(actBtn(`fg-cr-use-${p}`, "换成 AI 写的", () => this.fill(offer), { accent: true })).child(actBtn(`fg-cr-keep-${p}`, "保留我写的", () => { this.offers.delete(this.key); })))))
      .child(label("描述 (Markdown)"))
      .child(Textarea.new(this.body).w_full().h(160).p(8).rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(12).text_color(t.foreground))
      .child(label(`目标分支（留空用 ${at?.defaultBranch || "默认分支"}）`))
      .child(h_flex().flex_none().gap(8).items_center()
        .child(field(this.base).flex_1().min_w(0))
        .child(pill(`fg-cr-draft-${p}`, pick.draft ? "Draft: 开" : "Draft: 关", pick.draft, () => { pick.draft = !pick.draft; this.save(); })))
      .child(label(chosen.length ? `评审人（${chosen.length}）` : "评审人（可不选）"))
      .child(field(this.who))
      .child(h_flex().flex_none().gap(4).flex_wrap()
        .children(chosen.map((n) => pill(`fg-cr-out-${n}`, `@${n} ✕`, true, () => this.toggle(n))))
        .children(people.slice(0, PEOPLE).map((n) => pill(`fg-cr-in-${n}`, `@${n}`, false, () => this.toggle(n))))
        .when(people.length > PEOPLE, (e) => e.child(div().text_size(10.5).text_color(t.dim).child(`还有 ${people.length - PEOPLE} 人，输入名字来筛选`)))
        .when(Boolean(at) && !at.people, (e) => e.child(div().text_size(10.5).text_color(t.dim).child("读不到成员列表，可以输入用户名后回车"))));
  }

  // Drawn over the form.
  lastStep(t, view, ctx, { actBtn }) {
    const { at, sent } = this.step, line = (text) => div().text_color(t.foreground).child(text), owner = sameRepo(at.head, at.to) ? "" : `${shortRepoName(at.head)}:`;
    const steps = [
      at.push && `推送 ${ctx.branch}（${at.push.fresh ? "新分支" : `${at.push.count} 个提交`}）到 ${at.remote}：${at.spec} 的 ${at.branch}。不会强制推送${isShared(at.branch) ? "。这是大家共用的分支，别人马上会拿到这些提交" : ""}`,
      `在 ${at.to} 建一个${sent.draft ? " Draft " : " "}${this.kind}：${owner}${at.branch} → ${at.base}${at.commits ? `，${at.commits} 个提交` : ""}`,
      sent.reviewers.length && `请 ${sent.reviewers.map((r) => `@${r}`).join("、")} 评审`,
    ].filter(Boolean);
    const close = () => { this.step = null; };
    return card(t, `fg-cr-last-${this.provider}`, close).over((body) => body
      .child(div().text_size(12.5).font_semibold().child(`最后一步：${sent.title}`))
      .children(steps.map((s, i) => line(steps.length > 1 ? `${i + 1}. ${s}` : s)))
      .child(h_flex().gap(8).justify_end()
        .child(actBtn(`fg-cr-no-${this.provider}`, "取消", close))
        .child(actBtn(`fg-cr-yes-${this.provider}`, at.push ? `推送并创建 ${this.kind}` : `创建 ${this.kind}`, (cx) => this.go(view, ctx, cx), { accent: true }))));
  }
}
