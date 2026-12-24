// Universal review notes & direct Agent dispatch overlay for git-diff.
// Supports ALL diff modes (work, branch, commit, compare, stash):
// - Click any changed line to add a note, save, or save & send directly to an Agent
// - Batch view/filter notes, select target Agent, and either direct-send (`hc send --json`)
//   or zero-Enter paste into the Agent input (`terminal.paste`) or copy to clipboard.
// - Other mods open it with a text of their own for an Agent: { ask: { title, detail, prompt, picture? }, root, on }.
//   The person adds a line and picks the Agent. `picture` is a file here that `prompt` names.
// - A line of a pull request ({ pull: { places, range, file } }) can have a comment for the pull request too: a draft, which
//   git-panel/pr-review.js sends. The person picks which of the two it is.
import { div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, Textarea, TextareaState } from "gpui-base";
import { appHome, closeOverlay, exec, home, keys, notify, panes, run, setShared, shared, spaces, terminals, theme, window as app } from "herdr";
import * as diff from "./diff.js";
import * as review from "./review.js";
import { rankAgentTargets, withPlaces } from "./agent-targets.js";
import { findNodeBin, findToolBin } from "./platform-runtime.js";
import { bindEscape, keepDraft, leaveForm, leaveKey, leaveQuestion, openKept } from "./leave-guard.js";
import { scrollLane } from "./scroll-lane.js";

const DRAFTS = "git-diff.note-drafts"; // notes that were being written when their dialog closed (leave-guard.js)
const ASK_DRAFTS = "git-diff.ask-drafts";
const ASK_LEAVE = { title: "还没有发送", detail: "现在离开，刚才输入的内容会丢失。", keys: "Enter / Esc 继续编辑", drop: "放弃", save: "发送", stay: "继续编辑" };

const read = (key) => shared(key) ?? {};
const notesOf = (key) => read(key).notes ?? [];
const button = (id, label, t, action, enabled = true, accent = false) => div().id(id).flex_none().px(9).py(5).rounded(6).text_size(12)
  .text_color(!enabled ? t.dim : accent ? t.solid_foreground : t.foreground)
  .when(enabled && accent, (e) => e.bg(t.solid).font_medium().cursor_pointer().on_click(action))
  .when(enabled && !accent, (e) => e.bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(action))
  .when(!enabled, (e) => e.bg(t.surface))
  .child(label);

export default class ReviewNotes {
  init(p, git, cx) {
    this.id = p.overlay;
    this.info = p.reviewNotes;
    this.git = git;
    this.excluded = new Set();
    this.dropped = []; // the notes deleted while this is open, with where each one was
    this.checked = new Map();
    this.inflight = new Set();
    this.sending = false;
    this.feedback = null;
    this.copied = false;
    this.selectedTarget = null;
    this.handle = cx.focus_handle();
    if (this.info.ask) {
      this.input = InputState.new({ placeholder: "想让 Agent 做什么？可以不写（Enter 发送）" });
      this.input.on("change", (_e, cx) => cx.notify());
      this.input.on("submit", (_e, cx) => this.saveForm(cx));
      this.input.focus();
      this.field = this.input;
      bindEscape("git-diff", keys(), cx);
      openKept(this, ASK_DRAFTS, cx, (text) => this.input.set_value(text));
    } else if (this.info.choices?.length || this.info.pull?.places.length) {
      this.choose(this.info.pull?.places.length ? "pull" : "agent");
      this.input = TextareaState.new({ placeholder: this.info.pull ? "写下对这一行的意见（Cmd+Enter 保存）…" : "输入针对该行的评审批注（Cmd+Enter 保存）…" });
      this.input.on("change", (_e, cx) => cx.notify());
      this.input.on("submit", (e, cx) => { if (e.secondary) this.save(cx, false); });
      this.input.focus();
      this.field = this.input;
      bindEscape("git-diff", keys(), cx);
      openKept(this, DRAFTS, cx, (text) => this.input.set_value(text));
    } else {
      this.handle.focus();
      this.checkNew(notesOf(this.info.key), cx);
    }
  }

  close() {
    if (this.unsaved()) keepDraft(this.info.ask ? ASK_DRAFTS : DRAFTS, this.input.value());
    this.input?.release?.();
  }

  // Who the text is for: the pull request ("pull") or an "agent".
  choose(to) {
    this.to = to;
    this.over = 0; // how many lines over the one clicked the comment is about, too
    this.anchor = (to === "pull" ? this.info.pull.places : this.info.choices).at(-1);
  }

  saveDraft() {
    const { range, file } = this.info.pull, { over, ...line } = this.anchor, state = read(this.info.key);
    const draft = { id: Date.now().toString(36) + Math.random().toString(36).slice(2), body: this.input.value().trim(), ...review.draftAt(range, file, line, over[this.over - 1]) };
    setShared(this.info.key, { ...state, drafts: [...(state.drafts ?? []), draft] });
    this.saved = draft.body;
    closeOverlay(this.id);
  }

  // leave-guard.js asks these before the note goes.
  unsaved() { const text = this.input?.value().trim(); return Boolean(text) && text !== this.saved; }
  saveForm(cx) {
    if (!this.info.ask) { this.save(cx, false); return; }
    const said = this.input.value().trim();
    // With no Agent left the row of targets says so, and nothing is copied over the person's clipboard.
    if (this.rankedTargets().length) this.dispatchPrompt([this.info.ask.prompt, said].filter(Boolean).join("\n\n"), "send", cx, true);
  }
  endForm() { this.input?.set_value(""); }
  leave(cx) { leaveForm(this, cx, () => closeOverlay(this.id)); }

  rankedTargets() {
    const activeSpace = (spaces() ?? []).find((s) => s.active);
    const activeTab = activeSpace?.tabs?.find((tb) => tb.active);
    return withPlaces(rankAgentTargets(terminals() ?? [], {
      spaceId: activeSpace?.id ?? null,
      tabId: this.info.tab ?? activeTab?.id ?? null,
      cwd: this.info.root ?? "",
      on: this.info.on ?? null,
    }), spaces(), panes());
  }

  resolveTarget(targets) {
    if (this.selectedTarget) {
      const hit = targets.find((x) => x.address === this.selectedTarget);
      if (hit) return hit;
    }
    return targets[0] ?? null;
  }

  checkNew(notes, cx) {
    const pending = notes.filter((n) => !this.checked.has(n.id) && !this.inflight.has(n.id));
    if (!pending.length) return;
    const kind = this.info.source?.kind;
    // A commit, a comparison and a stash never change.
    if (kind !== "branch" && kind !== "pr" && kind !== "work") {
      for (const n of pending) this.checked.set(n.id, { line: n.anchor?.line ?? 1 });
      return;
    }
    for (const n of pending) this.inflight.add(n.id);
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      await (kind === "work" ? this.locate(pending) : this.verify(pending));
      for (const n of pending) this.inflight.delete(n.id);
      cx.notify();
    });
  }

  save(cx, sendNow = false) {
    const i = this.info, body = this.input.value().trim();
    if (!body) return;
    if (this.to === "pull") { this.saveDraft(); return; }
    const state = read(i.key);
    const note = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2),
      body,
      anchor: this.anchor,
      path: i.path,
      signature: i.signature ?? null,
      revision: i.tip ?? "HEAD",
      fork: i.fork ?? null,
      from: i.from ?? null,
    };
    setShared(i.key, { ...state, notes: [...(state.notes ?? []), note] });
    this.saved = body;
    if (!sendNow) {
      closeOverlay(this.id);
      return;
    }
    const prompt = review.formatReviewPrompt(i.source, i.tip, [{ note, line: note.anchor.line }], { root: i.root, structured: true });
    this.dispatchPrompt(prompt, "send", cx, true);
  }

  dispatchPrompt(prompt, mode, cx, closeOnOk = false) {
    if (!prompt || this.sending) return;
    const targets = this.rankedTargets();
    const target = this.resolveTarget(targets);
    if (!target) {
      cx.write_to_clipboard(prompt);
      this.feedback = { ok: false, text: "未找到运行中的 Agent 终端，已复制到剪贴板。" };
      notify({ title: "已复制到剪贴板", body: "当前无可用 Agent 终端", level: "warning", timeout: 2400 });
      cx.notify();
      return;
    }

    if (mode === "paste") {
      cx.write_to_clipboard(prompt);
      const paneInfo = target.pane ? { pane: target.pane, tab: target.tab }
        : (panes() ?? []).find((p) => p.terminal === target.address);
      // Close dialog overlay FIRST so it cannot steal focus from the target terminal during terminal.paste.
      closeOverlay(this.id);
      cx.spawn(async (cx) => {
        try {
          await cx.sleep(60);
          if (paneInfo?.tab) {
            run("tab.select", { id: paneInfo.tab });
            await cx.sleep(70);
          }
          if (paneInfo?.pane) {
            run("pane.focus", { pane: paneInfo.pane });
            await cx.sleep(50);
          }
          run("terminal.paste");
          notify({ title: "已填入 Agent 输入框", body: `${target.title}（未自动回车）`, level: "success", timeout: 2400 });
        } catch (e) {
          notify({ title: "填入失败", body: String(e?.message ?? e), level: "error", timeout: 2600 });
        }
      });
      return;
    }

    if (target.blocked) {
      const instead = this.input ? "请先处理它，或改选其他 Agent" : "可改选其他 Agent，或用「填入输入框」";
      this.feedback = { ok: false, text: `没有发送。${target.title} 正在等你确认，${instead}。` };
      notify({ title: "没有发送，Agent 在等你确认", body: instead, level: "warning", timeout: 2800 });
      cx.notify();
      return;
    }

    this.sending = true;
    this.feedback = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        // The list of terminals can be a second old, and a shell would run the text: agent-send.mjs looks again.
        const at = { exec, home: home(), appHome: appHome(), platform: app()?.platform };
        const hc = (await findToolBin("hc", at)) || "hc", picture = this.info.ask?.picture;
        let text = prompt;
        if (picture && target.machine) {
          const put = await exec(hc, ["put", "--json", target.address, picture], { timeout: 60000 });
          if (put.code !== 0) throw new Error(`没有发送。图片传不到 ${target.machine}：${String(put.stderr || put.stdout).trim()}`);
          text = text.replace(picture, () => JSON.parse(put.stdout).path);
        }
        // An escape sequence in the file or the document would end the paste, and the rest would be keys.
        text = text.replace(/\r\n?/g, "\n").replace(/[\0-\x08\x0b-\x1f\x7f-\x9f]/g, "");
        const res = await exec((await findNodeBin(at)) || "node", [`${appHome()}/mods/git-diff/agent-send.mjs`, hc, "10000", "idle,done,working", target.address, text], { timeout: 20000 });
        const said = String(res.stderr || res.stdout || `hc send exit ${res.code}`).trim();
        if (res.code !== 0) throw new Error(said.includes("status_mismatch") ? "Agent 已退出或在等确认，请先看它" : said.includes("agent_left") ? "Agent 在发送时退出了，请先看它有没有收到" : said);
        notify({ title: this.info.ask ? "已发给 Agent" : "已直发批注给 Agent", body: target.title, level: "success", timeout: 2400 });
        if (this.info.ask) this.saved = this.input.value().trim();
        if (closeOnOk) closeOverlay(this.id);
        else this.feedback = { ok: true, text: `已直发给 ${target.title}` };
      } catch (e) {
        const msg = String(e?.message ?? e);
        this.feedback = { ok: false, text: `直发失败：${msg}` };
        notify({ title: "直发 Agent 失败", body: msg, level: "error", timeout: 3000 });
      } finally {
        this.sending = false;
        cx.notify();
      }
    });
  }

  // Where the lines of notes on uncommitted changes are now: the files go on changing. Each is looked for in what
  // changed since the commit it was written on, so it is found too when its change was staged or committed.
  async locate(notes) {
    const reads = new Map();
    const linesOf = async (from, path) => {
      const patch = await this.git(review.patchArgs(path, from));
      if (patch.code) throw new Error(patch.stderr.trim() || "The diff could not be read.");
      return review.anchors(diff.parse(patch.stdout, true));
    };
    await Promise.all(notes.map(async (n) => {
      // A repository without a commit has only the index to compare.
      const from = review.oid(n.revision) ? n.revision : "--cached", key = JSON.stringify([from, n.path]);
      if (!reads.has(key)) reads.set(key, linesOf(from, n.path));
      try {
        const at = review.relocate(n.anchor, await reads.get(key));
        this.checked.set(n.id, at ? { line: at.line } : { stale: true });
      } catch (e) {
        this.checked.set(n.id, { error: String(e?.message ?? e) });
      }
    }));
  }

  // Parallelized branch-mode verification with deduplicated ancestor/file promises.
  async verify(notes) {
    const i = this.info, filePromises = new Map(), ancestorPromises = new Map();
    const checkAncestor = (rev) => {
      if (!ancestorPromises.has(rev)) {
        ancestorPromises.set(rev, this.git(["merge-base", "--is-ancestor", rev, i.tip]).then((result) => {
          if (result.code !== 0 && result.code !== 1) throw new Error("The original revision could not be read.");
          return result.code === 0;
        }));
      }
      return ancestorPromises.get(rev);
    };
    const loadFileState = (fromRef, path) => {
      const key = JSON.stringify([fromRef, path]);
      if (!filePromises.has(key)) {
        filePromises.set(key, (async () => {
          const raw = await this.git(["diff", "--raw", "--no-renames", "--no-abbrev", "-z", fromRef, i.tip, "--", path]);
          if (raw.code) throw new Error(raw.stderr.trim() || "The file could not be compared.");
          return { signature: review.rawFiles(raw.stdout).get(path)?.signature, anchorsPromise: null };
        })());
      }
      return filePromises.get(key);
    };
    await Promise.all(notes.map(async (n) => {
      if (n.revision === i.tip && n.fork === i.fork) { this.checked.set(n.id, { line: n.anchor.line }); return; }
      if (n.fork !== i.fork) { this.checked.set(n.id, { stale: true }); return; }
      try {
        const isAnc = await checkAncestor(n.revision);
        if (!isAnc) { this.checked.set(n.id, { stale: true }); return; }
        const file = await loadFileState(n.from, n.path);
        if (file.signature === n.signature) { this.checked.set(n.id, { line: n.anchor.line }); return; }
        if (!file.signature) { this.checked.set(n.id, { stale: true }); return; }
        if (!file.anchorsPromise) {
          file.anchorsPromise = this.git(review.patchArgs(n.path, n.from, i.tip)).then((patch) => {
            if (patch.code) throw new Error(patch.stderr.trim() || "The diff could not be read.");
            const parsed = diff.parse(patch.stdout, true);
            return parsed.cut ? new Map() : review.anchors(parsed);
          });
        }
        const anchors = await file.anchorsPromise;
        const line = review.relocate(n.anchor, anchors);
        this.checked.set(n.id, line ? { line: line.line } : { stale: true });
      } catch (e) {
        this.checked.set(n.id, { error: String(e?.message ?? e) });
      }
    }));
  }

  drop(id, cx) {
    const key = this.info.key, notes = [...notesOf(key)], at = notes.findIndex((n) => n.id === id);
    this.copied = false;
    this.dropped.push({ at, note: notes.splice(at, 1)[0] });
    setShared(key, { ...read(key), notes });
    cx.notify();
  }

  undrop(cx) {
    const key = this.info.key, notes = [...notesOf(key)], { at, note } = this.dropped.pop();
    notes.splice(at, 0, note);
    setShared(key, { ...read(key), notes });
    cx.notify();
  }

  targetBar(t, targets, active) {
    return h_flex().flex_none().gap(5).items_center().flex_wrap()
      .child(div().text_size(11).text_color(t.dim).child("目标 Agent:"))
      .when(!targets.length, (e) => e.child(div().text_size(11).text_color(t.muted).child(this.info.ask ? "没有正在运行的 Agent，请先打开一个" : "无运行中 Agent（仅可复制）")))
      .children(targets.slice(0, 5).map((tg) => {
        const on = active?.address === tg.address;
        const dotColor = tg.blocked ? t.ansi1 : tg.ready ? t.ansi2 : t.blocked;
        return h_flex().id("gd-ag-" + tg.address.replace(/[^a-zA-Z0-9_-]/g, "_")).flex_none().h(22).px(7).gap(5).items_center().rounded(5).cursor_pointer()
          .text_size(11).bg(on ? t.selected : t.raised).text_color(on ? t.foreground : t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.selectedTarget = tg.address; this.feedback = null; cx.notify(); })
          .child(div().w(6).h(6).rounded(3).flex_none().bg(dotColor))
          .child(div().max_w(130).truncate().child(tg.title))
          .when(targets.some((x) => x !== tg && x.title === tg.title), (e) => e.child(div().max_w(170).truncate().text_color(t.dim).child(tg.place)));
      }));
  }

  render(cx) {
    const t = theme(), i = this.info;
    const targets = this.rankedTargets();
    const activeTarget = this.resolveTarget(targets);
    const panel = v_flex().id("review-notes").track_focus(this.handle).relative().w_full().h_full().min_h(0).p(14).gap(9)
      .bg(t.popover).text_color(t.foreground).text_size(12.5)
      .key_context("LeaveForm").on_action("git-diff.leave-form", (_e, cx) => this.leave(cx))
      .on_key_down((e, cx) => { if (!leaveKey(this, e, cx) && e.key === "escape") { this.leave(cx); cx.stop_propagation(); } });
    const title = (s) => div().font_semibold().text_size(15).truncate().child(s);

    const said = (e) => e.child(div().text_size(11).text_color(this.feedback.ok ? t.ansi2 : t.ansi1).child(this.feedback.text));
    if (i.ask) {
      return panel.child(title(i.ask.title))
        .child(div().flex_1().min_h(0).overflow_hidden().text_size(11.5).text_color(t.dim).child(i.ask.detail))
        .child(Input.new(this.input).h(32).flex_none().px(8).border_1().border_color(t.input).rounded(6).bg(t.background))
        .child(this.targetBar(t, targets, activeTarget))
        .when(Boolean(this.feedback), said)
        .child(h_flex().gap(6).justify_end()
          .child(button("cancel", "取消", t, (_e, cx) => this.leave(cx)))
          .child(button("ask-send", this.sending ? "发送中…" : "发送", t, (_e, cx) => this.saveForm(cx), Boolean(activeTarget) && !this.sending, true)))
        .when(Boolean(this.leaving), (e) => e.child(leaveQuestion(this, t, ASK_LEAVE)));
    }

    if (this.input) {
      const a = this.anchor;
      const hasBody = Boolean(this.input.value().trim());
      if (i.pull) {
        const name = `${i.source.provider === "gitlab" ? "MR !" : "PR #"}${i.source.number}`, places = i.pull.places, mine = this.to === "pull", first = a.over?.[this.over - 1];
        const to = (id, label, can) => button("to-" + id, (this.to === id ? "✓ " : "") + label, t, (_e, cx) => { this.choose(id); this.input.focus(); cx.notify(); }, can);
        panel.child(h_flex().flex_none().gap(6).items_center()
          .child(to("pull", `评论 ${name}`, places.length > 0)).child(to("agent", "批注给 Agent", Boolean(i.choices?.length)))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(mine ? `先存为草稿，提交评审时才发到 ${i.source.repo}` : `只留在本机，不会发到 ${name}`)));
        if (mine) {
          const range = first ? `L${first.line}–L${a.line}` : `L${a.line}`;
          return panel
            .child(h_flex().flex_none().gap(6).items_center().child(div().flex_1().min_w(0).truncate().child(i.path || i.pull.file.path))
              .children(places.length > 1 ? places.map((at) => button("side-" + at.side, (a === at ? "✓ " : "") + (at.side === "old" ? "旧 L" : "新 L") + at.line, t,
                (_e, cx) => { this.anchor = at; this.over = 0; this.input.focus(); cx.notify(); })) : [])
              .child(button("fewer", "−", t, (_e, cx) => { this.over--; cx.notify(); }, this.over > 0).tooltip("少选一行"))
              .child(div().flex_none().text_color(t.muted).child(range))
              .child(button("more", "＋", t, (_e, cx) => { this.over++; cx.notify(); }, this.over < a.over.length).tooltip("把上面一行也选进来")))
            .child(v_flex().flex_none().text_color(t.dim)
              .when(Boolean(first), (e) => e.child(div().truncate().child(first.text || "(empty line)")).when(this.over > 1, (x) => x.child(div().child("…"))))
              .child(div().truncate().child(a.text || "(empty line)")))
            .child(Textarea.new(this.input).flex_1().min_h(44).px(8).py(6).border_1().border_color(t.input).rounded(6).bg(t.background))
            .child(h_flex().gap(6).justify_end()
              .child(button("cancel", "取消", t, (_e, cx) => this.leave(cx)))
              .child(button("save", `存为 ${name} 的草稿`, t, (_e, cx) => this.save(cx), hasBody, true)))
            .when(Boolean(this.leaving), (e) => e.child(leaveQuestion(this, t)));
        }
      }
      return panel.child(title("添加代码批注"))
        .child(h_flex().gap(6).items_center().child(div().flex_1().min_w(0).truncate().child(i.path))
          .children(i.choices.map((at) => button("side-" + at.side, (a === at ? "✓ " : "") + at.side + " L" + at.line, t,
            (_e, cx) => { this.anchor = at; this.input.focus(); cx.notify(); }))))
        .child(div().truncate().text_color(t.dim).child(a.text || "(empty line)"))
        .child(Textarea.new(this.input).flex_1().min_h(44).px(8).py(6).border_1().border_color(t.input).rounded(6).bg(t.background))
        .child(this.targetBar(t, targets, activeTarget))
        .when(Boolean(this.feedback), said)
        .child(h_flex().gap(6).justify_end()
          .child(button("cancel", "取消", t, (_e, cx) => this.leave(cx)))
          .child(button("save", "保存批注", t, (_e, cx) => this.save(cx, false), hasBody && !this.sending))
          .child(button("save-send", this.sending ? "发送中…" : "⚡ 保存并直发 Agent", t, (_e, cx) => this.save(cx, true), hasBody && Boolean(activeTarget) && !this.sending, true)))
        .when(Boolean(this.leaving), (e) => e.child(leaveQuestion(this, t)));
    }

    const notes = notesOf(i.key), chosen = notes.filter((n) => this.checked.get(n.id)?.line && !this.excluded.has(n.id));
    this.checkNew(notes, cx);
    const readyToAct = chosen.length > 0 && notes.every((n) => this.checked.has(n.id)) && !this.sending;
    const headerTitle = i.source?.kind === "branch"
      ? `代码批注 · ${review.branchName(i.source.branch)}`
      : i.source?.kind === "work"
        ? "代码批注 · 未提交变更"
        : i.source?.kind === "pr" ? `给 Agent 的批注 · ${i.source.provider === "gitlab" ? "MR !" : "PR #"}${i.source.number}`
        : `代码批注 · ${String(i.tip || i.source?.sha || "").slice(0, 8)}`;

    const buildPrompt = (structured) => review.formatReviewPrompt(
      i.source,
      i.tip,
      chosen.map((note) => ({ note, line: this.checked.get(note.id).line })),
      { root: i.root, structured },
    );

    return panel.child(title(headerTitle))
      .child(this.targetBar(t, targets, activeTarget))
      .child(div().flex_1().min_h(0).relative().child(v_flex().id("review-note-list").absolute().inset_0().overflow_y_scroll().gap(8)
        .when(!notes.length, (e) => e.child(div().text_color(t.dim).child("点击 Diff 中任意变更行（+ / -）即可添加行级批注。")))
        .children(notes.map((n) => {
          const c = this.checked.get(n.id), loc = c?.line || n.anchor.line;
          const status = c?.stale ? "已过期" : c?.error ? "校验失败" : c?.line ? "" : "校验中…";
          return v_flex().flex_none().p(7).gap(4).rounded(5).bg(t.surface)
            .child(h_flex().items_center().gap(5)
              .child(button("pick-" + n.id, this.excluded.has(n.id) || !c?.line ? "□" : "✓", t, (_e, cx) => {
                if (this.excluded.has(n.id)) this.excluded.delete(n.id); else this.excluded.add(n.id);
                this.copied = false; cx.notify();
              }, Boolean(c?.line)))
              .child(div().flex_1().min_w(0).truncate().child(n.path + ":" + loc + " (" + n.anchor.side + ")"))
              .when(Boolean(status), (e) => e.child(div().text_color(t.blocked).tooltip(c?.error || status).child(status)))
              .child(button("remove-" + n.id, "删除", t, (_e, cx) => this.drop(n.id, cx))))
            .child(div().text_color(t.dim).truncate().child(n.anchor.text || "(empty line)"))
            .child(div().child(n.body));
        }))).child(scrollLane("review-note-list")))
      .when(this.dropped.length > 0, (e) => e.child(h_flex().flex_none().gap(8).items_center().text_size(11.5)
        .child(div().min_w(0).truncate().text_color(t.muted).child(`已删除「${this.dropped.at(-1).note.body}」`))
        .child(button("undo-remove", "↩ 撤销", t, (_e, cx) => this.undrop(cx)))))
      .when(Boolean(this.feedback), said)
      .child(h_flex().justify_end().gap(5).flex_wrap()
        .child(button("close", "关闭", t, () => closeOverlay(this.id)))
        .child(button("copy", this.copied ? "已复制" : `复制 (${chosen.length})`, t, (_e, cx) => {
          cx.write_to_clipboard(buildPrompt(i.source?.kind !== "branch"));
          this.copied = true; cx.notify();
        }, readyToAct))
        .child(button("paste-agent", "📋 填入输入框", t, (_e, cx) => {
          this.dispatchPrompt(buildPrompt(true), "paste", cx, false);
        }, readyToAct && Boolean(activeTarget)))
        .child(button("send-agent", this.sending ? "发送中…" : `⚡ 直发 Agent (${chosen.length})`, t, (_e, cx) => {
          this.dispatchPrompt(buildPrompt(true), "send", cx, false);
        }, readyToAct && Boolean(activeTarget), true)));
  }
}
