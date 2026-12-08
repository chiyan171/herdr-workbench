// Names a new branch or tag. Opened as a dialog with props { naming: { root, on, what:
// "branch" | "tag", at, go } }: `at` is the commit it starts at, and `go` switches to the new
// branch once it is made.
// Enter makes it, Esc cancels. Drawn like Herdr's own prompt. The change itself is the panel's
// (ops.js): this only asks for it.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, theme } from "herdr";
import * as ops from "./ops.js";
import { nameError } from "./git.js";

function suggestWorktreePath(root, branch) {
  const cleanRoot = String(root ?? "").replace(/\/+$/, "");
  const slash = cleanRoot.lastIndexOf("/");
  const parent = slash > 0 ? cleanRoot.slice(0, slash) : cleanRoot;
  const repo = slash >= 0 ? cleanRoot.slice(slash + 1) : "repo";
  const slug = String(branch ?? "").trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "wt";
  return `${parent}/${repo}-wt-${slug}`;
}

export default class Naming {
  init(cx) {
    const n = props()?.naming ?? {}, what = n.what;
    this.isWtAdd = what === "worktree-add";
    this.isWtMove = what === "worktree-move";
    this.isWtLock = what === "worktree-lock";
    this.wtCreateNew = n.newBranch !== false;
    const initVal = what === "rename"
      ? String(n.oldName ?? "")
      : this.isWtMove
        ? String(n.from ?? "")
        : this.isWtAdd
          ? String(n.branch ?? "")
          : "";
    this.text = initVal;
    this.pathText = this.isWtAdd ? suggestWorktreePath(n.root, initVal) : "";
    this.pathEdited = false;
    const placeholder = what === "stash"
      ? "Stash message (optional)"
      : this.isWtAdd
        ? (this.wtCreateNew ? "新分支名（例如 feat/worktree-demo）" : "已有分支名或提交 SHA")
        : this.isWtMove
          ? "新的 Worktree 目录绝对路径"
          : this.isWtLock
            ? "锁定原因（可选，例如：挂在移动硬盘）"
            : "Name";
    this.input = InputState.new({ value: initVal, placeholder });
    this.input.on("change", (_e, cx) => {
      this.text = this.input.value();
      if (this.isWtAdd && !this.pathEdited) {
        this.pathText = suggestWorktreePath(n.root, this.text);
        this.pathInput?.set_value(this.pathText);
      }
      cx.notify();
    });
    this.input.on("submit", () => this.submit());
    this.inputFocused = true;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    if (this.isWtAdd) {
      this.pathInput = InputState.new({ value: this.pathText, placeholder: "Worktree 目录路径（自动生成，可修改）" });
      this.pathInput.on("change", (_e, cx) => {
        this.pathText = this.pathInput.value();
        this.pathEdited = true;
        cx.notify();
      });
      this.pathInput.on("submit", () => this.submit());
    }
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  submit() {
    const p = props(), n = p.naming ?? {};
    const name = this.text.trim();
    if (this.isWtAdd) {
      const wtPath = this.pathText.trim();
      if (!wtPath) return;
      if (this.wtCreateNew && nameError(name) !== null) return;
      if (!this.wtCreateNew && !name && !n.at) return;
      ops.request({
        op: "worktree-add",
        root: n.root,
        on: n.on,
        path: wtPath,
        newBranch: this.wtCreateNew ? name : "",
        ref: this.wtCreateNew ? (n.at || "") : (name || n.at || ""),
        detach: !this.wtCreateNew && !name && Boolean(n.at),
      });
      closeOverlay(p.overlay);
      return;
    }
    if (this.isWtMove) {
      if (!name || name === n.from) { closeOverlay(p.overlay); return; }
      ops.request({ op: "worktree-move", root: n.root, on: n.on, from: n.from, to: name });
      closeOverlay(p.overlay);
      return;
    }
    if (this.isWtLock) {
      ops.request({ op: "worktree-lock", root: n.root, on: n.on, path: n.path, ...(name ? { reason: name } : {}) });
      closeOverlay(p.overlay);
      return;
    }
    if (n.what !== "stash" && nameError(name) !== null) return;
    if (n.what === "stash") ops.request({ op: "stash", root: n.root, on: n.on, ...(name ? { message: name } : {}), expect: { branch: n.branch ?? null } });
    else if (n.what === "rename") {
      if (name === n.oldName) { closeOverlay(p.overlay); return; }
      ops.request({ op: "branch-rename", root: n.root, on: n.on, oldName: n.oldName, name, expect: n.expect });
    } else if (n.what === "stash-branch") ops.request({ op: "stash-branch", root: n.root, on: n.on, name, ref: n.ref, expect: n.expect });
    else if (n.what === "tag") ops.request({ op: "tag", root: n.root, on: n.on, name, at: n.at });
    // Switching to it is only right while HEAD is still the commit it starts at.
    else ops.request({ op: "branch", root: n.root, on: n.on, name, at: n.at, go: Boolean(n.go), ...(n.go ? { expect: { refs: [["HEAD", n.at]] } } : {}) });
    closeOverlay(p.overlay);
  }

  render() {
    const t = theme();
    const p = props() ?? {}, n = p.naming ?? {};
    const at = String(n.at ?? "").slice(0, 7);
    const isStash = n.what === "stash", isRename = n.what === "rename", isStashBranch = n.what === "stash-branch";
    const title = this.isWtAdd
      ? (at ? `新建 Worktree (基于 ${at})` : "新建 Worktree")
      : this.isWtMove
        ? "移动 Worktree 路径"
        : this.isWtLock
          ? "锁定 Worktree"
          : isStash ? "New stash" : isRename ? `Rename branch “${n.oldName ?? ""}”` : isStashBranch ? `New branch from ${n.ref ?? "stash"}` : n.what === "tag" ? `New tag at ${at}` : n.go ? "New branch" : `New branch at ${at}`;
    const error = (isStash || this.isWtLock || this.isWtMove)
      ? (this.isWtMove && !this.text.trim() ? "请输入目标路径" : null)
      : this.isWtAdd
        ? (!this.pathText.trim() ? "请输入 Worktree 目录路径" : this.wtCreateNew ? nameError(this.text.trim()) : (!this.text.trim() && !n.at ? "请输入已有分支名或提交" : null))
        : nameError(this.text.trim());
    const ok = error === null;
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .when(primary && !ok, (el) => el.opacity(0.5))
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    return v_flex().id("naming").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(p.overlay); cx.stop_propagation(); } })
      .w_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().gap(8).child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().child(title))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc")))
      .when(this.isWtAdd, (el) => el.child(h_flex().pt(10).gap(6).items_center()
        .child(h_flex().id("wt-mode-new").h(22).px(8).items_center().rounded(6).cursor_pointer().text_size(11)
          .when(this.wtCreateNew, (s) => s.bg(t.selected).text_color(t.foreground).font_medium())
          .when(!this.wtCreateNew, (s) => s.bg(t.raised).text_color(t.muted))
          .on_click((_e, cx) => { this.wtCreateNew = true; cx.notify(); }).child("新建分支 (-b)"))
        .child(h_flex().id("wt-mode-exist").h(22).px(8).items_center().rounded(6).cursor_pointer().text_size(11)
          .when(!this.wtCreateNew, (s) => s.bg(t.selected).text_color(t.foreground).font_medium())
          .when(this.wtCreateNew, (s) => s.bg(t.raised).text_color(t.muted))
          .on_click((_e, cx) => { this.wtCreateNew = false; cx.notify(); }).child("检出已有分支 / 提交"))))
      .child(div().pt(this.isWtAdd ? 10 : 16).pb(7).text_size(11.5).text_color(t.dim).child(
        this.isWtAdd ? (this.wtCreateNew ? "新分支名" : "已有分支名或提交 SHA")
          : this.isWtMove ? "目标目录绝对路径"
            : this.isWtLock ? "锁定原因（可选）"
              : isStash ? "Message (optional)" : isRename ? "New branch name" : n.what === "branch" && n.go ? "Name (it is switched to)" : "Name"))
      .child(Input.new(this.input).h(34).px(10).rounded(9).border_1().border_color(error ? t.blocked : this.inputFocused ? t.accent : t.input).bg(t.background).text_size(12.5).text_color(t.foreground))
      .when(this.isWtAdd && Boolean(this.pathInput), (el) => el
        .child(div().pt(10).pb(6).text_size(11.5).text_color(t.dim).child("Worktree 目录路径"))
        .child(Input.new(this.pathInput).h(34).px(10).rounded(9).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground)))
      .child(div().h(18).pt(5).text_size(11).text_color(t.blocked).child(error ?? ""))
      .child(h_flex().pt(10).gap(8).justify_end()
        .child(button("nm-cancel", "Cancel", false, () => closeOverlay(p.overlay)))
        .child(button("nm-save", this.isWtAdd ? "创建 Worktree" : this.isWtMove ? "移动" : this.isWtLock ? "锁定" : isStash ? "Stash" : isRename ? "Rename" : "Create", true, () => this.submit())));
  }
}
