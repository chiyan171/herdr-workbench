// Names a folder: a new one (optionally around a space), or one being renamed. Opened as a dialog
// with props { naming: { title, value?, folder? (rename it), around? (a space to put in the new one),
// kids?, keys?, on? (the new one's machine; around a space, that space's) } }. Enter saves, Esc cancels. Drawn like Herdr's own prompt.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, theme, shared, setShared } from "herdr";
import * as model from "./model.js";
import { PREFS_KEY, normalizePrefs, renameMachineGroup, setMachineCustomGroup } from "./machine-view-core.js";
import { SWITCH_SESSION_KEY } from "./machine-isolation-core.js";
import { validateSessionName } from "./session-name.js";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";

export default class Naming {
  init(cx) {
    const p = props();
    this.overlay = p?.overlay ?? null;
    if (this.overlay) enterOverlay(this.overlay, shared, setShared);
    const n = p?.naming ?? {};
    this.text = n.value ?? "";
    this.error = null;
    const candidates = Array.isArray(n.candidates) ? n.candidates : [];
    this.selectedCarry = new Set(candidates.filter((c) => c?.checked).map((c) => c.address));
    this.input = InputState.new({ value: this.text, placeholder: n.placeholder || "Folder name" });
    if (this.text) this.input.set_selected_range({ start: 0, end: this.text.length });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); this.error = null; cx.notify(); });
    this.input.on("submit", (_e, cx) => { this.submit(); cx.notify(); });
    this.inputFocused = true;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  close() {
    if (this.overlay) leaveOverlay(this.overlay, shared, setShared);
  }

  submit(resetToDefault = false) {
    const p = props();
    const n = p.naming ?? {};
    if (n.switchSession) {
      const candidates = Array.isArray(n.candidates) ? n.candidates : [];
      const carryOver = candidates.filter((c) => this.selectedCarry?.has(c.address));
      if (resetToDefault) {
        setShared(SWITCH_SESSION_KEY, { machine: n.machine, session: null, carryOver, at: Date.now() });
        closeOverlay(p.overlay);
        return;
      }
      const res = validateSessionName(this.text);
      if (!res.ok) {
        this.error = res.reason;
        return;
      }
      setShared(SWITCH_SESSION_KEY, { machine: n.machine, session: res.session, carryOver, at: Date.now() });
      closeOverlay(p.overlay);
      return;
    }
    const name = model.clean(this.text);
    if (!name) return;
    if (n.renameGroup) {
      const next = renameMachineGroup(normalizePrefs(shared(PREFS_KEY)), n.renameGroup, name);
      setShared(PREFS_KEY, next);
      closeOverlay(p.overlay);
      return;
    }
    if (n.assignGroup && n.machineKey) {
      const gid = `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const next = setMachineCustomGroup(normalizePrefs(shared(PREFS_KEY)), n.machineKey, { groupId: gid, name });
      setShared(PREFS_KEY, next);
      closeOverlay(p.overlay);
      return;
    }
    const m = model.load();
    if (n.folder) model.renameFolder(m, n.folder, name);
    else {
      // Around a space: the folder appears where that space was.
      const from = n.around ? model.folderOf(m, n.around) : null;
      const on = n.around ? model.machineOf(n.around) : n.on ?? null;
      const id = model.addFolder(m, name, !n.around ? { start: true } : from ? { after: from.id } : { before: n.around }, on);
      if (n.around) model.file(m, n.around, { folder: id }, { kids: n.kids ?? [], keys: n.keys ?? {} });
    }
    model.save(m);
    closeOverlay(p.overlay);
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const n = p.naming ?? {};
    const isSessionMode = Boolean(n.switchSession);
    const sessionCheck = isSessionMode ? validateSessionName(this.text) : null;
    const ok = isSessionMode ? Boolean(sessionCheck?.ok) : Boolean(model.clean(this.text));
    const validationErr = isSessionMode ? (this.error || (this.text.trim() && !sessionCheck.ok ? sessionCheck.reason : null)) : null;
    const hasIsolatedSession = Boolean(isSessionMode && n.machine?.session);
    const candidates = isSessionMode && Array.isArray(n.candidates) ? n.candidates : [];
    const selectedCount = candidates.reduce((acc, c) => acc + (this.selectedCarry?.has(c.address) ? 1 : 0), 0);
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .when(primary && !ok, (el) => el.opacity(0.5))
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    return v_flex().id("naming").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(p.overlay); cx.stop_propagation(); } })
      .w_full().min_h(0).p(18).rounded(10).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().child(n.title ?? "Folder"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .when(Boolean(n.subtitle), (el) => el.child(div().pt(8).text_size(11.5).text_color(t.muted).line_height("16px").child(n.subtitle)))
      .child(div().pt(n.subtitle ? 12 : 16).pb(7).text_size(11.5).text_color(t.dim).child(isSessionMode ? "Session 名称" : "Name"))
      .child(Input.new(this.input).h(36).px(10).rounded(9).border_1().border_color(validationErr ? (t.blocked ?? t.ansi1 ?? t.accent) : this.inputFocused ? t.accent : t.input).bg(t.background).text_size(12.8).text_color(t.foreground))
      .when(Boolean(validationErr), (el) => el.child(div().pt(6).text_size(11).text_color(t.blocked ?? t.ansi1 ?? t.muted).child(validationErr)))
      .when(isSessionMode && candidates.length > 0, (el) => el
        .child(h_flex().pt(12).pb(6).gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child("随迁自有活会话到新 Session（勾选你的会话，他人进程零触碰）"))
          .child(div().id("nm-carry-all").flex_none().text_size(11).text_color(t.accent).cursor_pointer().hover((s) => s.opacity(0.8))
            .on_click((_e, cx) => {
              this.selectedCarry = new Set(candidates.map((c) => c.address));
              cx.notify();
            }).child("全选"))
          .child(div().id("nm-carry-none").flex_none().text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => {
              this.selectedCarry = new Set();
              cx.notify();
            }).child("清空"))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`已选 ${selectedCount}/${candidates.length}`)))
        .child(v_flex().id("nm-carry-list").max_h(210).overflow_y_scroll().gap(3).p(4).rounded(8).bg(t.background).border_1().border_color(t.border)
          .children(candidates.map((c, idx) => {
            const checked = Boolean(this.selectedCarry?.has(c.address));
            const sub = [c.spaceName, c.cwd].filter(Boolean).join(" · ");
            const running = c.status === "working" || c.status === "blocked";
            return h_flex()
              .id(`nm-carry-${idx}`)
              .px(8).py(5).gap(8).items_center().rounded(6).cursor_pointer()
              .when(checked, (r) => r.bg(t.selected))
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                if (this.selectedCarry.has(c.address)) this.selectedCarry.delete(c.address);
                else this.selectedCarry.add(c.address);
                cx.notify();
              })
              .child(h_flex().size(14).flex_none().items_center().justify_center().rounded(3).border_1()
                .border_color(checked ? t.accent : t.input).bg(checked ? t.accent : t.raised)
                .text_size(10).font_semibold().text_color(t.solid_foreground ?? t.background)
                .child(checked ? "✓" : ""))
              .child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised).text_size(10).font_medium()
                .text_color(c.agentKind === "shell" ? t.dim : t.accent).child(c.agentKind))
              .child(v_flex().flex_1().min_w(0).gap(1)
                .child(div().truncate().text_size(12).text_color(t.foreground).child(c.title))
                .when(Boolean(sub), (s) => s.child(div().truncate().text_size(10.5).text_color(t.dim).child(sub))))
              .child(h_flex().flex_none().gap(5).items_center()
                .when(running, (r) => r.child(h_flex().gap(3).items_center().text_size(10)
                  .text_color(c.status === "blocked" ? t.blocked : t.working)
                  .child(div().size(5).rounded(3).bg(c.status === "blocked" ? t.blocked : t.working))
                  .child("运行中")))
                .child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10)
                  .text_color(c.canResume ? (t.ansi2 ?? t.accent) : t.dim)
                  .child(c.canResume ? "可恢复" : "仅目录")));
          }))))
      .child(h_flex().pt(validationErr ? 14 : 18).gap(8).items_center().justify_end()
        .when(hasIsolatedSession, (el) => el
          .child(div().id("nm-reset-default").text_size(12).text_color(t.muted).hover((s) => s.text_color(t.foreground)).cursor_pointer()
            .on_click(() => this.submit(true)).child("切回共享 default"))
          .child(div().flex_1()))
        .child(button("nm-cancel", "Cancel", false, () => closeOverlay(p.overlay)))
        .child(button("nm-save", isSessionMode ? "切换 Session" : "Save", true, (_e, cx) => { this.submit(); cx.notify(); })));
  }
}
