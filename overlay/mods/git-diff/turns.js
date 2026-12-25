// The turns of the agents in one worktree: when each was, whose, how much changed. One opens in the diff pane of the tab,
// and one can be taken back, after a page that says what that does. Opened as a dialog with props
// { turns: { root, on, tab, id } }, `id` for the page of one turn. What it lists is made by turns.mjs, and when a
// snapshot is taken is up to agent-orchestrator/turn-watch.js.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { appHome, closeOverlay, exec, home, panes, run, setShared, shared, terminals, theme, window as app } from "herdr";
import { askTurns, TURNS, TURNS_OFF } from "./turn-ask.js";
import { findToolBin } from "./platform-runtime.js";
import { scrollLane } from "./scroll-lane.js";

const LEFT = { repo: "是另一个仓库", special: "不是普通文件", big: "超过 10 MB", closed: "没有读取权限", ignored: "中途开始被忽略", before: "开始时没有记录到它", flag: "Git 被设成不看它的改动", hidden: "被忽略，这一轮里改过或删掉了", case: "只是名字换了大小写或写法" };
const two = (n) => String(n).padStart(2, "0");
const clock = (at) => { const d = new Date(at); return `${two(d.getHours())}:${two(d.getMinutes())}`; };
const when = (at) => { const d = new Date(at); return d.toDateString() === new Date().toDateString() ? clock(at) : `${d.getMonth() + 1}月${d.getDate()}日 ${clock(at)}`; };
const some = (list, n = 3, all = list.length) => list.slice(0, n).join("、") + (all > n ? ` 等 ${all} 个` : "");
const about = (turn) => [`${turn.agent}（${turn.terminal}）`, turn.title !== turn.agent && turn.title].filter(Boolean).join(" · ");
// What the button of a turn does. A taking back and its undoing are both undone by a button in their own row, the newest one on top.
export const verbOf = (turn) => (turn.kind === "back" && !turn.undo ? "恢复" : "撤回");
const titleOf = (turn) => (turn.kind === "back" ? `${turn.undo ? "恢复了" : "撤回了"} ${when(turn.about)} 的改动` : when(turn.at));

// What a turn shown in the pane has to say beside its files.
export function turnSaid(turn) {
  const left = turn.left.filter((l) => l.why !== "sub" && l.changed !== false);
  return {
    note: turn.kind === "back" ? `这是${turn.undo ? "恢复" : "撤回"}时改动的内容。再${verbOf(turn)}，文件回到那之前的样子`
      : `${clock(turn.at)}–${clock(turn.to)}，${turn.agent}（${turn.terminal}）。这段时间里你自己改的内容分不出来，也算在内`,
    warn: [
      turn.beside?.length && `同一时间 ${turn.beside.join("、")} 也在这个文件夹里工作，它的改动也算在内`,
      turn.took && `开始时的记录用了 ${Math.round(turn.took / 1000)} 秒，这几秒里的改动可能没有算在内，也不会被撤回`,
      turn.late && (turn.kind === "back" ? "有文件被收起来以后，打开着它的程序又写过，那些内容也在这里" : "这一轮结束时没能马上记录，之后的改动可能也算在内"),
      left.length && `没有记录：${some(left.map((l) => `${l.path}（${LEFT[l.why]}）`), 3, turn.leftAll)}`,
      turn.left.some((l) => l.why === "sub") && "子模块里面的改动没有记录",
    ].filter(Boolean),
  };
}

// What a taking back did, file by file where it matters.
export function backSaid(turn, { files, left, late = [], empty = [], beside = [] }) {
  const verb = verbOf(turn), why = some(left.map((l) => `${l.path}（${l.why}）`));
  if (!files) return { text: left.length ? `一个文件都没有${verb}：${why}。处理好后再试` : "文件已经是那时的样子，没有要改的" };
  const more = [beside.length && `那时的内容放在旁边的 ${some(beside)}。`, late.length && `${some(late)} 在这时候又被保存过，那一份在最上面那条里。`, empty.length && `空文件夹 ${some(empty)} 留着，它可能本来就在。`].filter(Boolean).join("");
  const next = `想反悔，点最上面那条的“${verb === "恢复" ? "撤回" : "恢复"}…”`;
  return left.length ? { text: `${verb}了 ${files} 个文件，${left.length} 个没有做成：${why}。${more}处理好后再点一次“${verb}…”会接着做；${next}` } : { ok: true, text: `已${verb} ${files} 个文件。${more}${next}` };
}

export default class Turns {
  init(p, cx) {
    this.overlay = p.overlay;
    this.target = p.turns;
    this.list = null; // what turns.mjs answered
    this.page = null; // the turn to take back: { id, plan }
    this.busy = false;
    this.said = null; // { ok, text }
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      await this.load(cx);
      if (this.target.id && this.list) await this.look(this.target.id, cx);
    });
  }

  close() {}

  ask(command, data) { return askTurns(command, data, this.target.on, { exec, home: home(), appHome: appHome(), platform: app()?.platform }); }

  async load(cx) {
    try { this.list = await this.ask("list", { cwd: this.target.root }); }
    catch (e) { this.list = null; this.said = { text: `没有读到每轮改动：${e.message}` }; } // the last one may no longer be true
    cx.notify();
  }

  // Every agent on that machine: turns.mjs finds out which of them are in this worktree.
  agents() {
    const on = this.target.on ?? null;
    return terminals().filter((t) => t.program?.agent && t.state !== "exited").flatMap((t) => {
      const address = String(t.address ?? t.id), cut = address.lastIndexOf("/");
      return (cut < 0 ? null : address.slice(0, cut)) !== on ? [] : [{ address: address.slice(cut + 1), born: t.created_ms, name: t.program.name ?? t.program.agent, cwd: t.foreground?.cwd ?? t.cwd ?? "", busy: ["working", "blocked"].includes(String(t.status?.state ?? t.status ?? "").toLowerCase()) }];
    });
  }

  async look(id, cx) {
    this.page = { id, plan: null };
    this.said = null;
    cx.notify();
    try { this.page.plan = await this.ask("plan", { root: this.list.root, id, agents: this.agents() }); }
    catch (e) { this.page = null; this.said = { text: e.message }; }
    cx.notify();
  }

  async back(cx) {
    const { id, plan } = this.page;
    if (this.busy) return;
    this.busy = true;
    this.said = null;
    cx.notify();
    try {
      const { on } = this.target, hc = on ? "hc" : await findToolBin("hc", { exec, home: home(), appHome: appHome(), platform: app()?.platform });
      const done = await this.ask("back", { root: this.list.root, id, agents: this.agents(), sure: plan.sure, hc });
      if (done.again) {
        this.page.plan = done.again;
        this.said = { text: "文件或 agent 刚刚又变了，什么都没有改。请再看一遍" };
      } else {
        setShared("git-panel.index-changed", { root: this.list.root, on: on ?? null, at: Date.now() });
        this.page = null;
        const said = this.said = backSaid(plan.turn, done);
        await this.load(cx);
        if (!this.list) this.said = { text: `${said.text}。${this.said.text}` };
      }
    } catch (e) {
      const verb = verbOf(plan.turn);
      if (e.lost) { this.page = null; await this.load(cx); } // it can have stopped in the middle: the list knows, and puts a file back that hung between
      this.said = { text: e.lost ? `${verb}中途断了（${e.message}）。${this.list ? "做到哪里，看下面的列表" : "做到哪里还不知道，列表也没有读到：过一会儿再打开这一页"}` : `没有${verb}：${e.message}` };
    }
    this.busy = false;
    cx.notify();
  }

  show(turn) {
    const { tab, on } = this.target, here = panes().filter((p) => p.tab === tab), diff = here.find((p) => p.mod === "git-diff"), beside = here.find((p) => p.focused) ?? here[0];
    if (!beside) { this.said = { text: "这个标签页已经关了，没有地方显示改动" }; return; }
    const { undone, about: _, of, title, start, end, files, add, del, ...rest } = turn;
    setShared("git-diff.open", { tab, on: on ?? null, root: this.list.root, at: Date.now(), source: { kind: "compare", from: start, to: end, title: titleOf(turn), sub: about(turn), turn: { ...rest, store: this.list.store } } });
    closeOverlay(this.overlay);
    if (diff) run("pane.focus", { pane: diff.pane });
    else run("pane.split", { pane: beside.pane, direction: "right", mod: "git-diff", props: { tab } });
  }

  // ---- drawing

  button(t, id, label, action, { main = false, off = false } = {}) {
    return div().id(id).flex_none().px(10).py(5).rounded(6).text_size(12).child(label)
      .text_color(off ? t.dim : main ? t.solid_foreground : t.foreground).bg(off ? t.surface : main ? t.solid : t.raised)
      .when(!off, (e) => e.cursor_pointer().hover((s) => (main ? s.opacity(0.88) : s.bg(t.hover))).on_click((_e, cx) => { cx.stop_propagation(); action(cx); cx.notify(); }));
  }

  counts(t, { add, del, binary }) {
    return h_flex().flex_none().gap(5).text_size(11.5)
      .when(Boolean(binary), (e) => e.child(div().text_color(t.dim).child("二进制")))
      .when(add > 0, (e) => e.child(div().text_color(t.ansi2).child(`+${add}`)))
      .when(del > 0, (e) => e.child(div().text_color(t.ansi1).child(`−${del}`)));
  }

  row(t, turn) {
    const back = turn.kind === "back", verb = verbOf(turn), broken = turn.kind === "damaged";
    if (broken) return div().id(`turn-${turn.id}`).flex_none().px(10).py(7).text_size(12).text_color(t.muted).child(`${when(turn.at)} 的记录坏了，读不出来，可能是断过电。别的记录不受影响`);
    const state = turn.begun ? "正在进行" : turn.stuck ? "没有整理好" : turn.undone ? `已${verb}${turn.news ? "，之后又有新内容" : ""}` : turn.part ? `${verb}了一部分` : back && turn.late ? "收起后又有新内容" : null;
    const left = turn.stuck ? `${turn.stuck} · ` : turn.partly ? `${turn.partlyAll ?? turn.partly.length} 个没有做成：${some(turn.partly.map((l) => `${l.path}（${l.why}）`), 2, turn.partlyAll)} · ` : "";
    return h_flex().id(`turn-${turn.id}`).flex_none().px(10).py(7).gap(10).items_center().rounded(7).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("在差异面板里查看")
      .on_click((_e, cx) => { this.show(turn); cx.notify(); })
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_none().font_medium().child(titleOf(turn)))
          .child(div().flex_none().text_size(11.5).text_color(t.muted).child(`${turn.files} 个文件`))
          .when(!turn.stuck, (e) => e.child(this.counts(t, turn)))
          .when(Boolean(state), (e) => e.child(div().flex_none().px(5).rounded(4).bg(t.raised).text_size(11).text_color(t.muted).child(state))))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child((back ? `${when(turn.at)} · ` : "") + left + about(turn))))
      .when(!turn.begun && (!turn.undone || turn.news), (e) => e.child(this.button(t, `back-${turn.id}`, `${verb}…`, (cx) => cx.spawn(async (cx) => { await cx.sleep(0); await this.look(turn.id, cx); }))));
  }

  turns(t) {
    const { list } = this, off = Boolean(shared(TURNS_OFF)), all = list?.turns ?? [];
    const under = (cwd) => cwd === list.root || cwd.startsWith(`${list.root.replace(/[\\/]+$/, "")}/`) || cwd === this.target.root;
    const trouble = !list || list.none ? null : Object.values(shared(TURNS)?.trouble ?? {}).find(({ on, cwd }) => (on ?? null) === (this.target.on ?? null) && under(cwd));
    const empty = !list ? (this.said ? "" : "正在读取…") : list.none ? "这个文件夹不在 Git 仓库里，没有每轮改动。" : off ? "还没有记录，而且记录已关闭。" : "还没有记录。Agent 下一轮改了文件后，会出现在这里。";
    return [
      trouble && div().flex_none().text_size(12).text_color(t.blocked).child(`${when(trouble.at)} 有一轮没有记录下来：${trouble.error}${trouble.slow ? "。十分钟内不再尝试" : ""}`),
      all.length ? div().flex_1().min_h(0).relative()
        .child(v_flex().id("turn-list").absolute().inset_0().overflow_y_scroll().pr(10).gap(2).children(all.map((turn) => this.row(t, turn))))
        .child(scrollLane("turn-list"))
        : div().flex_1().text_color(t.dim).child(empty),
      h_flex().flex_none().gap(10).items_center()
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).child((off && all.length ? "已停止记录，新的轮次不会出现。" : "") + "只列出改了文件的轮次，保留 7 天、最近 50 轮，过期后一两天内从磁盘上删掉。没有提交、也没有被忽略的文件（例如 .env）也会存一份，放在这个仓库的 .git 里，不会被推送。仓库改名或搬走后，要等 agent 在那里再工作才会清理。"))
        .child(this.button(t, "turns-switch", off ? "开始记录" : "停止记录", () => setShared(TURNS_OFF, !off))),
    ];
  }

  plan(t) {
    const { plan } = this.page;
    if (!plan) return [div().flex_1().text_color(t.dim).child("正在核对现在的文件…")];
    const { turn, refused, blocked, stop, files, unsure = [], linked = [] } = plan, back = turn.kind === "back", verb = verbOf(turn), said = turnSaid(turn).warn;
    const no = refused ?? (stop ? `有 ${blocked.length} 个文件不能${verb}，所以一个文件都不会动。可以在差异面板里对照着手动改` : files.length ? null : !turn.files ? "这一轮没有能撤回的内容" : `${turn.left.length ? "有记录的" : ""}文件已经是那时的样子，没有要改的`);
    const lost = files.filter((f) => f.mark === "D").length, found = files.filter((f) => f.mark === "A").length;
    const says = no ? [no, ...(refused || stop ? [] : said)] : [
      !back && "这段时间里你自己改的内容分不出来，会一起撤回。之后改的内容会保留。",
      turn.moved && !back && "这一轮里的提交不会动，撤回的内容会变成没有提交的改动。",
      lost && `有 ${lost} 个文件会删除。`,
      found && !back && `找回的 ${found} 个文件是新做的，原来的特殊权限和标签不会回来。`,
      blocked.length && `${blocked.length} 个文件不动：${some(blocked.map((b) => `${b.path}（${b.why}）`))}。`,
      unsure.length && `${some(unsure)} 的换行符按 Git 的设置写，可能和原来不同。`,
      linked.length && `${some(linked)} 有硬链接，换成新文件后和另外那些不再是同一个文件。`,
      `现在的文件会原样收起来，${verb}后还能在列表里反悔。`,
      ...said.map((text) => `${text}${/^(没有记录|子模块)/.test(text) ? "，也不会动" : ""}。`),
    ].filter(Boolean);
    const line = (id, mark, color, path, more) => h_flex().id(id).flex_none().gap(8).py(2).items_center().child(div().flex_none().w(30).text_size(11).text_color(color).child(mark)).child(div().flex_1().min_w(0).truncate().child(path)).child(more);
    return [
      v_flex().flex_none().gap(3).text_size(no ? 13 : 12).text_color(no ? t.blocked : t.muted).children(says.map((text) => div().child(text))),
      div().flex_1().min_h(0).relative()
        .child(v_flex().id("turn-files").absolute().inset_0().overflow_y_scroll().pr(10).children(no && blocked.length && !refused
          ? blocked.map((b, i) => line(`turn-blocked-${i}`, "不能", t.blocked, b.path, div().flex_none().text_size(11.5).text_color(t.dim).child(b.why)))
          : files.map((f, i) => line(`turn-file-${i}`, { A: "找回", D: "删除", M: "修改" }[f.mark], f.mark === "D" ? t.ansi1 : f.mark === "A" ? t.ansi2 : t.muted, f.path, this.counts(t, f)))))
        .child(scrollLane("turn-files")),
      h_flex().flex_none().gap(8).justify_end()
        .child(this.button(t, "turn-no", "返回列表", () => { this.page = null; this.said = null; }))
        .when(!no, (e) => e.child(this.button(t, "turn-yes", this.busy ? `正在${verb}…` : `${verb} ${files.length} 个文件`, (cx) => cx.spawn(async (cx) => { await cx.sleep(0); await this.back(cx); }), { main: true, off: this.busy }))),
    ];
  }

  render() {
    const t = theme(), turn = this.page?.plan?.turn, back = turn?.kind === "back";
    return v_flex().id("git-diff-turns").track_focus(this.handle).size_full().min_h(0).p(16).gap(10).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(h_flex().flex_none().gap(8).items_center()
        .child(div().flex_none().text_size(15).font_semibold().child(!this.page ? "每轮改动" : !back ? "撤回这一轮" : turn.undo ? "撤回这次恢复" : "恢复撤回的改动"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(turn ? `${titleOf(turn)} · ${turn.agent}（${turn.terminal}）` : this.list?.root ?? this.target.root)))
      .when(Boolean(this.said), (e) => e.child(div().id("turn-said").flex_none().text_size(12).text_color(this.said.ok ? t.ansi2 : t.blocked).child(this.said.text)))
      .children((this.page ? this.plan(t) : this.turns(t)).filter(Boolean));
  }
}
