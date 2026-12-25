// The review of a pull request, beside its diff: its threads (reply, resolve, give to an agent), and the drafts with the
// last step before they go out. Opened by the diff pane with props { prReview: { pr, tip, fork, root, on, tab, shown, … } }: `tip`
// is the commit that shows there, `fork` where its branch began, `shown` the file. `thread`, `draft`, `path` or `page` say what to show first.
// What is typed is kept in the shared state of the pull request at each key (pr-store.js), so closing loses nothing.

import { div } from "gpui-kit";
import { h_flex, v_flex, Textarea, TextareaState } from "gpui-base";
import { appHome, closeOverlay, exec, home, props, setShared, shared, theme, window as app } from "herdr";
import { agentsFor, sendItemToAgent } from "./pr-agent.js";
import { askReview, prId, READ_AGAIN, reviewKey, savedReview, withoutSent } from "./pr-store.js";
import { pathBase } from "./platform-runtime.js";
import { scrollLane } from "./scroll-lane.js";

const STEP = 30, MOST_TO_AGENT = 40;
const EVENTS = [["comment", "评论"], ["approve", "批准"], ["request_changes", "要求修改"]];
const UNREAD = "。但没有读到最新的讨论，请点“刷新”";
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2);
const isLong = (text) => text.length > 900 || text.split("\n").length > 14;
const cut = (text) => text.split("\n").slice(0, 10).join("\n").slice(0, 600) + "…";

const button = (id, label, t, action, { can = true, strong = false } = {}) => div().id(id).flex_none().px(9).py(4).rounded(6).text_size(11.5)
  .text_color(!can ? t.dim : strong ? t.solid_foreground : t.foreground).bg(!can ? t.surface : strong ? t.solid : t.raised)
  .when(can, (e) => e.cursor_pointer().hover((s) => s.opacity(0.85)).on_click((_e, cx) => { cx.stop_propagation(); action(cx); cx.notify(); }))
  .child(label);

export default class PullReview {
  init(cx) {
    const p = props();
    this.id = p.overlay;
    this.info = p.prReview;
    this.pr = this.info.pr;
    this.tip = this.info.tip; this.fork = this.info.fork;
    this.key = reviewKey(this.pr);
    this.gitlab = this.pr.provider === "gitlab";
    this.name = `${this.gitlab ? "MR !" : "PR #"}${this.pr.number}`;
    this.page = this.info.page ?? (this.info.draft ? "send" : "talk");
    this.only = this.info.thread || this.info.path ? { thread: this.info.thread, path: this.info.path } : null;
    this.resolved = false; // which threads show
    this.limit = STEP;
    this.chosen = new Set();
    this.unfolded = new Set();
    this.readAt = shared(READ_AGAIN)?.at;
    this.pull = null; this.busy = null; this.said = null; this.asking = null; this.agents = null; // `asking`: the commit that the last step is about
    this.replying = null; this.editing = null;
    this.handle = cx.focus_handle();
    const field = (placeholder, keep, submit) => {
      const input = TextareaState.new({ placeholder });
      input.on("change", (_e, cx) => { keep(input.value()); cx.notify(); });
      input.on("submit", (e, cx) => { if (e.secondary) { submit(cx); cx.notify(); } });
      return input;
    };
    this.reply = field("回复…（Cmd+Enter 发出）", (text) => { if (this.replying) this.change((s) => ({ replies: { ...s.replies, [this.replying]: text } })); }, (cx) => this.sendReply(cx));
    this.body = field("总评，可以不写", (text) => this.change((s) => ({ body: text, sendId: text.trim() === (s.body ?? "").trim() ? s.sendId : null })), () => this.ask());
    this.text = field("", (text) => this.edit(text), () => { this.editing = null; });
    this.body.set_value(this.state().body ?? "");
    if (this.page === "send") this.body.focus(); else this.handle.focus();
    if (this.info.draft) this.startEdit(this.info.draft);
    cx.spawn(async (cx) => { await this.read(); cx.notify(); });
  }

  close() { for (const input of [this.reply, this.body, this.text]) input.release(); }

  state() { return shared(this.key) ?? {}; }
  change(fn) { const state = this.state(); setShared(this.key, { ...state, ...fn(state) }); }
  drafts() { return this.state().drafts ?? []; }
  runtime() { return { exec, home: home(), appHome: appHome(), platform: app()?.platform }; }

  async read() {
    this.pull = await savedReview(appHome(), this.pr) ?? this.pull;
    // What is resolved shows when it was asked for.
    if (this.only?.thread) this.resolved = Boolean(this.pull?.threads.find((x) => x.id === this.only.thread)?.resolved);
  }

  // The pane read the pull request again.
  readAgain(cx) {
    const o = shared(READ_AGAIN);
    if (!o || o.at === this.readAt || o.id !== prId(this.pr)) return;
    this.readAt = o.at;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (o.tip) { this.tip = o.tip; this.fork = o.fork; }
      await this.read();
      if (this.refreshing) { this.refreshing = false; this.said = o.error ? { text: `没有读到：${o.error}` } : null; }
      if (this.asking && this.asking !== this.tip) { this.asking = null; this.said = { text: "没有提交：刚读到新的提交。先看过它，再提交" }; }
      cx.notify();
    });
  }

  // The pane has the repository: it reads the commits too, and moves the drafts to their lines.
  refresh() {
    this.refreshing = true;
    this.said = { ok: true, text: "正在重新读取…" };
    setShared("git-diff.open", { tab: this.info.tab, root: this.info.root, on: this.info.on ?? null, source: this.pr, path: this.info.shown, at: Date.now() });
  }

  jump(path, line) {
    setShared("git-diff.open", { tab: this.info.tab, root: this.info.root, on: this.info.on ?? null, source: this.pr, path, line, at: Date.now() });
    closeOverlay(this.id);
  }

  run(label, fn, cx) {
    if (this.busy) return;
    this.busy = label; this.said = null;
    cx.spawn(async (cx) => {
      try { this.said = await fn(cx); }
      catch (e) { this.said = { text: e.message }; }
      this.busy = null;
      cx.notify();
    });
  }

  // Asks the server for something, and shows what it says after it. Gives what is to be said.
  async tell(op, more, done) {
    const r = await askReview(op, this.pr, more, this.runtime());
    await this.read();
    setShared(READ_AGAIN, { id: prId(this.pr), at: this.readAt = Date.now() });
    return { ok: r.state, text: done + (r.state ? "" : UNREAD) };
  }

  sendReply(cx) {
    const thread = this.pull?.threads.find((x) => x.id === this.replying), body = this.reply.value().trim();
    if (!thread || !body) return;
    this.run("正在回复…", async () => {
      const said = await this.tell("reply", { thread, body }, "已回复");
      // What was typed meanwhile is another reply.
      if (this.state().replies?.[thread.id]?.trim() === body) {
        this.change((s) => ({ replies: { ...s.replies, [thread.id]: undefined } }));
        if (this.replying === thread.id) { this.replying = null; this.reply.set_value(""); }
      }
      return said;
    }, cx);
  }

  resolve(thread, on, cx) { this.run(on ? "正在解决…" : "正在重新打开…", () => this.tell("resolve", { thread: { id: thread.id }, on }, on ? "已解决" : "已重新打开"), cx); }

  giveToAgent(cx, target = null) {
    const threads = (this.pull?.threads ?? []).filter((x) => this.chosen.has(x.id));
    if (threads.length > MOST_TO_AGENT) { this.said = { text: `一次最多交 ${MOST_TO_AGENT} 条，现在选了 ${threads.length} 条` }; return; }
    this.run("正在交给 Agent…", async () => {
      const agents = target ? [target] : await agentsFor(this.pr.provider, this.pr.repo, { cwd: this.info.root, on: this.info.on ?? null });
      if (!agents.length) throw new Error("没有发送。请先在这个仓库里打开一个 Agent");
      if (agents.length > 1) { this.agents = agents; return null; }
      this.agents = null;
      const p = this.pull;
      await sendItemToAgent({ provider: this.pr.provider, refLabel: `${this.gitlab ? "!" : "#"}${this.pr.number}`, title: p.title, url: p.url, sourceBranch: p.headRef, targetBranch: p.baseRef,
        author: p.author, state: p.state, draft: p.draft, threads }, agents[0], { intent: "address-comments", repoPath: this.pr.repo });
      this.chosen.clear();
      return { ok: true, text: `已把 ${threads.length} 条讨论交给 ${[agents[0].title, agents[0].place].filter(Boolean).join(" · ")}` };
    }, cx);
  }

  // ---- the drafts

  startEdit(id) {
    const d = this.drafts().find((x) => x.id === id);
    if (!d) return;
    this.editing = id;
    this.text.set_value(d.body);
    this.text.focus();
  }

  // Another text is another comment: one that went out without an answer must not take this one with it.
  edit(text) {
    const id = this.editing, old = this.drafts().find((d) => d.id === id);
    if (!old || old.body === text) return;
    this.editing = newId();
    this.change((s) => ({ drafts: s.drafts.map((d) => (d.id === id ? { ...d, id: this.editing, body: text, why: d.at ? null : d.why } : d)) }));
  }

  drop(draft) {
    const drafts = this.drafts();
    this.dropped = { draft, at: drafts.findIndex((d) => d.id === draft.id) };
    if (this.editing === draft.id) this.editing = null;
    this.change(() => ({ drafts: drafts.filter((d) => d.id !== draft.id) }));
  }

  undrop() {
    const drafts = [...this.drafts()], { draft, at } = this.dropped;
    drafts.splice(at, 0, draft);
    this.dropped = null;
    this.change(() => ({ drafts }));
  }

  // What goes out, and why nothing can now.
  plan() {
    const { event = "comment", body = "" } = this.state(), p = this.pull, own = !this.gitlab && p?.me === p?.author;
    const ready = this.drafts().filter((d) => d.at?.tip === this.tip && !d.why && d.body.trim()), text = body.trim();
    const verdict = own ? "comment" : event ?? "comment";
    const why = !p ? "正在读取…"
      : p.head !== this.tip ? "有新的提交。请先点“刷新”，看过再提交"
        : !this.gitlab && p.draftsOnWeb ? "你在 GitHub 网页上有一份没提交的评审，GitHub 只允许一份。请先在网页提交或放弃它，再点“刷新”"
          : verdict === "request_changes" && !this.gitlab && !text ? "“要求修改”要写总评，说明要改什么"
            : verdict !== "approve" && !ready.length && !text ? "还没有草稿，也没有总评"
              : null;
    return { ready, text, verdict, why, own, left: this.drafts().length - ready.length };
  }

  ask() {
    const { why } = this.plan();
    if (why) { this.said = { text: why }; return; }
    this.said = null; this.asking = this.tip; this.editing = null;
    this.handle.focus();
  }

  count({ ready, text }) { return [ready.length && `${ready.length} 条行内评论`, text && "1 条总评"].filter(Boolean).join("和 ") || "没有评论"; }

  submit(cx) {
    const plan = this.plan();
    this.asking = null;
    if (plan.why) { this.said = { text: plan.why }; return; }
    const sendId = this.state().sendId ?? newId(), { tip, fork } = this;
    this.change(() => ({ sendId })); // the same one when it is sent again
    this.run("正在提交…", async () => {
      const over = (sent, refused = {}) => {
        const state = withoutSent(this.state(), sent);
        setShared(this.key, { ...state, drafts: (state.drafts ?? []).map((d) => (refused[d.id] ? { ...d, why: refused[d.id] } : d)) });
        this.body.set_value(this.state().body ?? "");
      };
      let r;
      try {
        r = await askReview("submit", this.pr, { event: plan.verdict, head: tip, sendId, body: plan.text, comments: plan.ready.map(({ id, body, at }) => ({ id, body, at })) }, this.runtime());
      } catch (e) {
        over(e.sent, e.refused);
        throw e;
      }
      over(r.sent, r.refused);
      // An earlier send that arrived can have been of an older version.
      if (!r.verdict) this.change(() => ({ event: null, sendId: null, ...(!r.before && fork && { checkpoint: { tip, fork } }) }));
      await this.read();
      setShared(READ_AGAIN, { id: prId(this.pr), at: this.readAt = Date.now() });
      this.sentUrl = r.url;
      const refused = Object.keys(r.refused ?? {}).length, unread = r.state ? "" : UNREAD;
      if (r.verdict) return { text: `评论已发出。${r.verdict}` };
      if (r.dismissed) return { text: "上次其实已经提交，后来又有新的提交，服务器把它作废了。先看过新的提交，再提交一次" };
      if (r.before) return { ok: true, text: `上次其实已经发出，没有重复发送${this.drafts().length ? `。还有 ${this.drafts().length} 条草稿没有发` : ""}${unread}` };
      if (refused) return { text: `有 ${refused} 条没有发出，原因写在草稿上。其余的已发到 ${this.pr.repo} ${this.name}` };
      return { ok: true, text: `已提交到 ${this.pr.repo} ${this.name}：${EVENTS.find(([id]) => id === plan.verdict)[1]}，${this.count(plan)}${unread}` };
    }, cx);
  }

  // ---- drawing

  thread(x, t) {
    const long = x.comments.some((c) => isLong(c.body)) || x.comments.length > 4, open = !long || this.unfolded.has(x.id);
    const comments = open ? x.comments : x.comments.slice(-2), on = this.chosen.has(x.id), kept = this.state().replies?.[x.id];
    const where = !x.path ? "整体讨论" : x.line == null ? x.path : `${x.path}:${x.startLine ? `${x.startLine}-` : ""}${x.line}${x.side === "old" ? "（旧）" : ""}`;
    return v_flex().flex_none().p(9).gap(6).rounded(7).bg(t.surface).border_1().border_color(this.only?.thread === x.id ? t.accent : t.border)
      .child(h_flex().gap(6).items_center()
        .child(button(`pick-${x.id}`, on ? "✓" : "□", t, () => { if (on) this.chosen.delete(x.id); else this.chosen.add(x.id); this.agents = null; }).tooltip("选中，交给 Agent"))
        .child(div().flex_1().min_w(0).truncate().font_medium().child(where))
        .when(x.outdated, (e) => e.child(div().flex_none().text_size(11).text_color(t.blocked).child("已过期")))
        .when(Boolean(x.path && x.line != null && !x.outdated), (e) => e.child(button(`jump-${x.id}`, "看代码", t, () => this.jump(x.path, { side: x.side ?? "new", line: x.line }))))
        .child(button(`web-${x.id}`, "网页", t, (cx) => cx.open_url(x.comments[0].url))))
      .children(comments.map((c) => v_flex().flex_none().gap(2)
        .child(h_flex().gap(6).child(div().text_size(11).font_semibold().text_color(t.muted).child(`@${c.author}`)).when(c.pending, (e) => e.child(div().text_size(11).text_color(t.blocked).child("只有你能看到，网页上还没有提交"))))
        .child(div().child(open || !isLong(c.body) ? c.body : cut(c.body)))))
      .when(long, (e) => e.child(h_flex().child(button(`fold-${x.id}`, open ? "收起" : `展开全部（${x.comments.length} 条）`, t, () => { if (open) this.unfolded.delete(x.id); else this.unfolded.add(x.id); }))))
      .when(this.replying === x.id, (e) => e.child(Textarea.new(this.reply).h(66).px(8).py(6).border_1().border_color(t.input).rounded(6).bg(t.background)))
      .child(h_flex().gap(6)
        .when(x.canReply && this.replying !== x.id, (e) => e.child(button(`reply-${x.id}`, kept ? "继续写回复" : "回复", t, () => { this.replying = null; this.reply.set_value(kept ?? ""); this.replying = x.id; this.reply.focus(); })))
        .when(this.replying === x.id, (e) => e.child(button(`send-${x.id}`, "发出回复", t, (cx) => this.sendReply(cx), { can: !this.busy && Boolean(this.reply.value().trim()), strong: true }))
          .child(button(`later-${x.id}`, "先放着", t, () => { this.replying = null; })))
        .when(x.canResolve, (e) => e.child(button(`resolve-${x.id}`, x.resolved ? "重新打开" : "解决", t, (cx) => this.resolve(x, !x.resolved, cx), { can: !this.busy }))));
  }

  talkPage(t) {
    const all = this.pull?.threads ?? [], of = (x) => (this.only.thread ? x.id === this.only.thread : x.path === this.only.path);
    const pool = this.only ? all.filter(of) : all, listed = pool.filter((x) => x.resolved === this.resolved);
    // By file and line, the outdated ones after the others.
    const list = [...listed].sort((a, b) => a.outdated - b.outdated || String(a.path ?? "").localeCompare(b.path ?? "") || (a.line ?? 0) - (b.line ?? 0));
    const pick = (id, label, on, action) => button(id, (on ? "✓ " : "") + label, t, action);
    const every = list.length > 0 && list.every((x) => this.chosen.has(x.id)), n = this.chosen.size;
    return [
      h_flex().flex_none().gap(6).items_center()
        .child(pick("show-open", `未解决 (${pool.filter((x) => !x.resolved).length})`, !this.resolved, () => { this.resolved = false; this.limit = STEP; }))
        .child(pick("show-done", `已解决 (${pool.filter((x) => x.resolved).length})`, this.resolved, () => { this.resolved = true; this.limit = STEP; }))
        .when(Boolean(this.only), (e) => e.child(button("show-all", `看全部 ${all.length} 条`, t, () => { this.only = null; })))
        .child(div().flex_1())
        .when(list.length > 1, (e) => e.child(button("pick-all", every ? "全不选" : `全选 ${list.length} 条`, t, () => { for (const x of list) if (every) this.chosen.delete(x.id); else this.chosen.add(x.id); this.agents = null; }))),
      div().flex_1().min_h(0).relative().child(v_flex().id("pr-threads").absolute().inset_0().overflow_y_scroll().pr(10).gap(8)
        .when(!list.length, (e) => e.child(div().text_color(t.dim).child(!this.pull ? "正在读取…" : this.resolved ? "没有已解决的讨论" : "没有未解决的讨论")))
        .children(list.slice(0, this.limit).map((x) => this.thread(x, t)))
        .when(list.length > this.limit, (e) => e.child(h_flex().child(button("more", `已显示 ${this.limit} / 共 ${list.length} 条，再显示一些`, t, () => { this.limit += STEP; })))))
        .child(scrollLane("pr-threads")),
      h_flex().flex_none().gap(6).items_center().flex_wrap()
        .when(Boolean(this.agents), (e) => e.child(div().text_color(t.muted).child("交给哪个 Agent？")).children(this.agents.slice(0, 8).map((a, i) =>
          button(`agent-${i}`, [a.title, a.place, pathBase(a.cwd), a.blocked ? "等确认" : a.ready ? "空闲" : "工作中"].filter(Boolean).join(" · "), t, (cx) => this.giveToAgent(cx, a), { can: !this.busy })))
          .child(button("agent-no", "取消", t, () => { this.agents = null; })))
        .child(div().flex_1())
        .when(!this.agents, (e) => e.child(button("give", n ? `交给 Agent 处理 (${n})` : "选中讨论后可交给 Agent", t, (cx) => this.giveToAgent(cx), { can: n > 0 && !this.busy }))),
    ];
  }

  draft(d, t) {
    const at = d.at, side = d.anchor.side, line = at ? at.line[side === "old" ? "old" : "new"] : d.anchor.line, stale = d.why ?? (at?.tip === this.tip ? null : "写在旧的提交上，请先点“刷新”");
    const start = at?.start && (at.start.kind === "-" ? at.start.old : at.start.new);
    return v_flex().flex_none().p(9).gap(5).rounded(7).bg(t.surface).border_1().border_color(stale ? t.blocked : t.border)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().font_medium().child(`${d.path}:${start ? `${start}-` : ""}${line}${side === "old" ? "（旧）" : ""}`))
        .when(Boolean(at), (e) => e.child(button(`see-${d.id}`, "看代码", t, () => this.jump(d.path, { side, line }))))
        .child(button(`copy-${d.id}`, "复制", t, (cx) => { cx.write_to_clipboard(d.body); this.said = { ok: true, text: "已复制草稿的文字" }; }))
        .child(this.editing === d.id ? button("edit-end", "写好了", t, () => { this.editing = null; }) : button(`edit-${d.id}`, "修改", t, () => this.startEdit(d.id)))
        .child(button(`drop-${d.id}`, "删除", t, () => this.drop(d))))
      .child(div().truncate().text_size(11.5).text_color(t.dim).child(d.anchor.text || "(empty line)"))
      .when(Boolean(stale), (e) => e.child(div().text_size(11.5).text_color(t.blocked).child(`不会发出：${stale}${at ? "" : "。请点“复制”，在差异里点对的那一行再写一次"}`)))
      .child(this.editing === d.id ? Textarea.new(this.text).h(66).px(8).py(6).border_1().border_color(t.input).rounded(6).bg(t.background) : div().child(d.body));
  }

  sendPage(t) {
    const plan = this.plan(), drafts = this.drafts();
    return [
      div().flex_1().min_h(0).relative().child(v_flex().id("pr-drafts").absolute().inset_0().overflow_y_scroll().pr(10).gap(8)
        .when(!drafts.length, (e) => e.child(div().text_color(t.dim).child("还没有草稿。在差异里点一行，就能写一条")))
        .children(drafts.map((d) => this.draft(d, t)))).child(scrollLane("pr-drafts")),
      h_flex().flex_none().items_center().gap(8).when(Boolean(this.dropped), (e) => e
        .child(div().min_w(0).truncate().text_color(t.muted).child(`已删除「${this.dropped.draft.body}」`)).child(button("undrop", "↩ 撤销", t, () => this.undrop()))),
      Textarea.new(this.body).h(74).flex_none().px(8).py(6).border_1().border_color(t.input).rounded(6).bg(t.background),
      h_flex().flex_none().gap(6).items_center().flex_wrap()
        .children(EVENTS.map(([id, label]) => button(`event-${id}`, (plan.verdict === id ? "✓ " : "") + label, t, () => this.change(() => ({ event: id })), { can: id === "comment" || !plan.own })))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(plan.why ? t.blocked : t.dim).child(plan.why ?? (plan.own ? "这是你自己的 PR，只能评论" : plan.left ? `${plan.left} 条草稿不会发出，原因写在草稿上` : "")))
        .child(button("submit", this.busy ?? "提交评审…", t, () => this.ask(), { can: !plan.why && !this.busy, strong: true })),
    ];
  }

  // The last step: how many go out, and to where.
  lastStep(t) {
    const plan = this.plan(), hold = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_mouse_up("left", (_e, cx) => cx.stop_propagation());
    const line = (what, value) => h_flex().gap(8).child(div().w(44).flex_none().text_color(t.muted).child(what)).child(div().flex_1().min_w(0).child(value));
    return hold(div().id("pr-last-step")).absolute().inset_0().flex().items_center().justify_center().bg("#00000038")
      .child(hold(v_flex().id("pr-last-card")).w(420).p(16).gap(8).rounded(10).bg(t.popover).border_1().border_color(t.border).shadow_md()
        .child(div().text_size(14).font_semibold().child("提交这次评审？"))
        .child(line("发到", `${this.gitlab ? "GitLab" : "GitHub"} ${this.pr.repo} ${this.name}`))
        .child(line("提交", this.asking.slice(0, 7)))
        .child(line("内容", this.count(plan)))
        .child(line("结论", EVENTS.find(([id]) => id === plan.verdict)[1]))
        .when(plan.left > 0, (e) => e.child(line("留下", `${plan.left} 条草稿不会发出`)))
        .child(div().text_size(11.5).text_color(t.muted).child("提交后，别人马上就能看到。"))
        .child(h_flex().pt(4).gap(8).justify_end()
          .child(button("last-no", "取消", t, () => { this.asking = null; }))
          .child(button("last-yes", "确认提交（Enter）", t, (cx) => this.submit(cx), { strong: true }))));
  }

  render(cx) {
    this.readAgain(cx);
    const t = theme(), p = this.pull, drafts = this.drafts().length;
    const tab = (id, label) => button(`page-${id}`, (this.page === id ? "✓ " : "") + label, t, () => { this.page = id; this.said = null; });
    return v_flex().id("pr-review").track_focus(this.handle).relative().w_full().h_full().min_h(0).p(14).gap(9).bg(t.popover).text_color(t.foreground).text_size(12.5)
      .on_key_down((e, cx) => {
        const command = e.modifiers?.platform || e.modifiers?.control;
        if (e.key === "escape") closeOverlay(this.id);
        else if (e.key === "enter" && command && this.page === "send" && !this.asking) this.ask();
        // Not the press that asked, nor one that is held down.
        else if (e.key === "enter" && !command && this.asking && !e.is_held) this.submit(cx);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().flex_none().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().child(`${this.name} ${p?.title ?? this.pr.title ?? ""}`))
        .child(div().flex_none().max_w(220).truncate().text_size(11).text_color(t.dim).child(this.pr.repo)))
      .child(h_flex().flex_none().gap(6).items_center().child(tab("talk", "讨论")).child(tab("send", drafts ? `草稿与提交 (${drafts})` : "草稿与提交"))
        .child(div().flex_1()).child(button("refresh", "刷新", t, () => this.refresh(), { can: !this.busy })))
      .children(this.page === "send" ? this.sendPage(t) : this.talkPage(t))
      .when(Boolean(this.said || this.busy), (e) => e.child(h_flex().flex_none().gap(8).items_center()
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(this.busy ? t.muted : this.said.ok ? t.ansi2 : t.ansi1).child(this.busy ?? this.said.text))
        .when(Boolean(this.said?.ok && this.sentUrl), (x) => x.child(button("sent-web", "在网页查看", t, (cx) => cx.open_url(this.sentUrl))))))
      .when(Boolean(this.asking), (e) => e.child(this.lastStep(t)));
  }
}
