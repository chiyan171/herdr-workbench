// The last step of a pull request: merging it now or when its checks pass, taking a merged one back, its failed checks again.
// The card names the repository, the pull request and what will happen. What became of it is what the server says.
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { shortRepoName } from "./forge-core.js";
import * as forge from "./forge-cli.js";
import { card } from "./pr-card.js";

const short = (sha) => sha.slice(0, 7);

export class Landing {
  constructor(provider) {
    this.provider = provider;
    this.gitlab = provider === "gitlab";
    this.kind = this.gitlab ? "MR" : "PR";
    this.server = this.gitlab ? "GitLab" : "GitHub";
    this.step = null; // { what, it, repo, at: what the server says of it, trouble, method }
    this.deleteBranch = false;
  }

  close() { this.step = null; }

  // `method`: how the person merges when nothing else was picked.
  merge(it, repo, method, cx) {
    const step = this.step = { what: "merge", it, repo, at: null, trouble: null, method };
    cx.spawn(async (cx) => {
      try {
        const at = await forge.landing(this.provider, it.number, { repo });
        const allowed = at.methods.map((m) => m.id);
        // "Rebase" of the panel's settings is how the project merges on GitLab, and nothing to pick there.
        step.method = [step.method, at.method, allowed[0]].find((m) => allowed.includes(m)) ?? "merge";
        step.at = at;
      } catch (e) { step.trouble = e.message; }
      cx.notify();
    });
  }

  revert(it, repo) { this.step = { what: "revert", it, repo }; }

  name({ it, repo }) { return `${shortRepoName(repo)} ${it.refLabel}`; }

  // Shows the pull request as the server has it now.
  again(view, ctx, cx) { this.close(); view.loadDetail(ctx, view.selectedKey, cx, { force: true }); }

  go(view, ctx, later, cx) {
    const step = this.step, { it, repo, at, method } = step, name = this.name(step);
    this.close();
    view.runAction(ctx, later ? "自动合并" : "合并", async (cx) => {
      let done;
      try { done = await forge.mergeItem(this.provider, it.number, { repo, sha: it.headSha, later, method, deleteBranch: this.deleteBranch }); }
      catch (e) { if ((e.kind === "moved" || e.kind === "unknown") && view.selectedKey === it.key) view.loadDetail(ctx, it.key, cx, { force: true }); throw e; }
      if (done.outcome === "merged") view.landed(it.key);
      const said = {
        merged: { title: done.already ? `${name} 已经合并过了` : `已合并 ${name}`, body: done.warning ?? it.title, level: done.warning ? "warning" : "info" },
        queued: { title: `${name} 在合并队列里，还没有合并`, body: `轮到它并且检查通过后，${this.server} 会合并`, level: "info" },
        auto: { title: `已打开自动合并，${name} 还没有合并`, body: `${at.to} 的要求都满足后，${this.server} 会合并`, level: "info" },
        open: { title: `${name} 还没有合并`, body: done.warning ?? `${this.server} 收下了，但没有说合并了。过一会儿刷新`, level: "warning" },
      };
      return { notice: said[done.outcome], stays: done.outcome !== "merged" };
    }, cx, { reloadList: true, refreshGit: true });
  }

  stop(view, ctx, it, repo, cx) {
    view.runAction(ctx, "取消自动合并", async () => {
      const { outcome } = await forge.stopAutoMerge(this.provider, it.number, { repo }), name = this.name({ it, repo });
      if (outcome === "merged") view.landed(it.key);
      return { notice: outcome === "merged" ? { title: `晚了一步：${name} 已经合并`, level: "warning" }
        : outcome === "queued" ? { title: `${name} 已经在合并队列里`, body: "去网页上把它移出队列", level: "warning" } : { title: `${name} 不会自动合并了`, level: "info" } };
    }, cx, { reloadDetail: true });
  }

  takeBack(view, ctx, cx) {
    const { it, repo } = this.step, name = this.name(this.step);
    this.close();
    view.runAction(ctx, "撤回", async (cx) => {
      const made = await forge.revertItem(this.provider, it.number, { repo });
      view.showMade(ctx, made, cx);
      const sign = this.gitlab ? "!" : "#";
      return { notice: { title: made.existed ? `已经有撤回 ${name} 的 ${this.kind}：${sign}${made.number}` : `已建好 ${sign}${made.number}，合并它才会撤回 ${name}`, level: "info" } };
    }, cx);
  }

  rerun(view, ctx, it, repo, cx) {
    view.runAction(ctx, "重跑检查", async () => {
      const { again, left } = await forge.rerunChecks(this.provider, it.number, { repo, sha: it.headSha });
      return { notice: { title: `已重跑：${again.join("、")}`, body: left.join("；"), level: left.length ? "warning" : "info" } };
    }, cx, { reloadDetail: true });
  }

  // ---- drawing

  // Under the title, while the server is told to merge it by itself.
  line(t, view, ctx, it, repo, { actBtn }) {
    if (!it.autoMerge || it.state !== "open") return null;
    return h_flex().gap(8).items_center()
      .child(div().text_size(11).text_color(t.accent).child(`已打开自动合并${it.autoMerge.by ? `（@${it.autoMerge.by}）` : ""}：还没有合并，满足要求后 ${this.server} 会合并`))
      .child(actBtn(`fg-am-off-${it.key}`, "取消自动合并", (cx) => this.stop(view, ctx, it, repo, cx)));
  }

  // Drawn over the pull request.
  card(t, view, ctx, tools) {
    const { it, repo, what } = this.step, title = div().text_size(12.5).font_semibold().child(`${what === "merge" ? "合并" : "撤回"} ${it.refLabel}：${it.title}`);
    return card(t, `fg-mg-card-${this.provider}`, () => this.close()).over((body) => (what === "merge" ? this.mergeCard : this.revertCard).call(this, body.child(title), t, view, ctx, tools, shortRepoName(repo)));
  }

  revertCard(body, t, view, ctx, { actBtn }, repo) {
    const { it } = this.step;
    return body
      .child(div().child(`在 ${repo} 建一个新的 ${this.kind}，内容是把 ${it.refLabel} 的改动从 ${it.targetBranch} 里去掉。`))
      .child(div().text_color(t.muted).child(`${it.targetBranch} 现在不会变，合并那个新的 ${this.kind} 才会。`))
      .child(h_flex().gap(8).justify_end().child(actBtn("fg-rv-no", "取消", () => this.close())).child(actBtn("fg-rv-ok", `建撤回的 ${this.kind}`, (cx) => this.takeBack(view, ctx, cx), { accent: true })));
  }

  mergeCard(body, t, view, ctx, { pill, actBtn }, repo) {
    const step = this.step, { it, at } = step, text = (color, s) => div().text_color(color).child(s), end = h_flex().gap(8).justify_end().flex_wrap().child(actBtn("fg-mm-no", "取消", () => this.close()));
    const again = (label) => actBtn("fg-mm-read", label, (cx) => this.again(view, ctx, cx), { accent: true });
    if (step.trouble) return body.child(text(t.ansi1, step.trouble)).child(end);
    if (!at) return body.child(text(t.dim, `正在问 ${this.server} 能不能合并…`)).child(end);
    if (at.state !== "open") return body.child(text(t.foreground, at.state === "merged" ? "它已经合并了" : "它已经关闭了")).child(end.child(again("刷新")));
    if (at.head !== it.headSha) {
      return body.child(text(t.blocked, it.headSha ? `你看过的是 ${short(it.headSha)}，现在是 ${short(at.head)}：有新的提交。先看过再合并` : "还没有读到它的提交。先刷新")).child(end.child(again("刷新来看")));
    }
    const picked = at.methods.find((m) => m.id === step.method)?.label ?? step.method, by = at.queue ? "" : `（${picked}）`;
    const later = at.later && at.by === null;
    return body
      .child(text(t.foreground, `${repo}：${at.from} → ${at.to}，到提交 ${short(at.head)} 为止`))
      .children(at.why.map((w) => text(t.blocked, w)))
      .when(at.queued, (e) => e.child(text(t.foreground, "它已经在合并队列里。要移出来，去网页上")))
      .when(at.by !== null, (e) => e.child(text(t.foreground, `已经打开了自动合并${at.by ? `（@${at.by}）` : ""}`)))
      .when((at.now || later) && !at.queue && at.methods.length > 1, (e) => e.child(h_flex().gap(6).items_center().flex_wrap()
        .children(at.methods.map((m) => pill(`fg-mm-${m.id}`, m.label, m.id === step.method, () => { view.mergeMethod = step.method = m.id; })))))
      .when((at.now || (later && this.gitlab)) && at.deletable, (e) => e.child(h_flex().child(pill("fg-mm-d", this.deleteBranch ? `合并后删掉 ${at.from}：是` : `合并后删掉 ${at.from}：否`, this.deleteBranch, () => { this.deleteBranch = !this.deleteBranch; }))))
      .when(at.now, (e) => e.child(text(t.muted, `立即合并：现在就把它合进 ${at.to}${by}。`)))
      .when(later && at.queue, (e) => e.child(text(t.muted, `加入合并队列：现在不会合并。${at.to} 的要求都满足、轮到它时，GitHub 会合并。`)))
      .when(later && !at.queue, (e) => e.child(text(t.muted, `自动合并：${at.to} 的要求都满足后，${this.server} 会合并${by}；如果已经满足，马上就合并。${this.gitlab ? "有新提交推上来，GitLab 会取消它。" : "之后推上来的新提交也会一起合并。"}`)))
      .child(end
        .when(later, (e) => e.child(actBtn("fg-mm-auto", at.queue ? "加入合并队列" : "通过后自动合并", (cx) => this.go(view, ctx, true, cx), { accent: !at.now })))
        .when(at.now, (e) => e.child(actBtn("fg-mm-ok", "立即合并", (cx) => this.go(view, ctx, false, cx), { accent: true }))));
  }
}
