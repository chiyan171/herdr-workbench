// Text someone typed into a form is never dropped without a word: leaving the form asks first, and a
// form that goes without being asked (its tab, its dialog, the app) leaves the text for the next one.
// The same file in every mod with a form: edit prompt-manager's, then run scripts/sync-shared.mjs --sync.
//
// The view has `handle` (its root's focus), `unsaved()`, `saveForm(cx)` and `endForm()`. `leaving` is
// what the person had clicked, for as long as the question shows; `field` the text field they were in.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { notify, setShared, shared } from "herdr";

const ZH = {
  title: "有未保存的修改", detail: "现在离开，刚才输入的内容会丢失。", keys: "Enter / Esc 继续编辑", drop: "放弃修改", save: "保存", stay: "继续编辑",
  kept: "未保存的内容已保留", keptDetail: "下次打开时可以继续编辑。", back: "已恢复未保存的内容", backDetail: "上次关闭时还没有保存，可以继续编辑。",
};
export const EN = {
  title: "You have unsaved changes", detail: "What you typed is lost if you leave now.", keys: "Enter / Esc keeps editing", drop: "Discard", save: "Save", stay: "Keep editing",
  kept: "Your unsaved text is kept", keptDetail: "It opens again the next time you come back.", back: "Your unsaved text is back", backDetail: "It was not saved when the form closed.",
};

/** Ends the form and runs `go`, or asks first when something typed would be lost. */
export function leaveForm(view, cx, go) {
  if (view.unsaved()) {
    if (view.leaving) stay(view); // Esc again, as the action below
    else {
      view.leaving = go;
      view.handle.focus(); // Enter and Esc answer the question instead of going to the text field
    }
  } else {
    view.endForm();
    go(cx);
  }
  cx.notify();
}

/** The form is saved: carries on with what was clicked, when that was why it was saved. */
export function formSaved(view, cx) {
  const go = view.leaving;
  view.leaving = null;
  go?.(cx);
}

function stay(view) {
  view.leaving = null;
  view.field?.focus();
}

/** True when the question shows, and the key was for it: Enter and Esc both keep editing. */
export function leaveKey(view, e, cx) {
  if (!view.leaving) return false;
  if ((e.key === "enter" || e.key === "escape") && !e.is_held) stay(view);
  cx.stop_propagation();
  cx.notify();
  return true;
}

let bound = null;

/**
 * Herdr takes Esc in a dialog and closes it. Under a root with key_context("LeaveForm") this makes it the
 * action `<mod>.leave-form`, which that root handles. Not from render(). `keys` is herdr's keys().
 */
export function bindEscape(mod, keys, cx) {
  const now = JSON.stringify(keys ?? []); // Herdr drops the keys of mods when keys.json changes
  if (now === bound) return;
  cx.bind_keys(["LeaveForm", "LeaveForm > Input"].map((at) => ({ keystroke: "escape", action: `${mod}.leave-form`, context: `mod == ${mod} > ${at}` })));
  bound = now;
}

/** The question, over the whole panel. */
export function leaveQuestion(view, t, words = ZH) {
  const hold = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_mouse_up("left", (_e, cx) => cx.stop_propagation());
  const button = (id, bg, fg, act) => hold(h_flex().id(`leave-${id}`)).h(26).px(11).flex_none().items_center().rounded(6).cursor_pointer()
    .bg(bg).text_size(11.5).font_medium().text_color(fg).hover((s) => s.opacity(0.88))
    .on_click((_e, cx) => { cx.stop_propagation(); act(cx); cx.notify(); }).child(words[id]);
  return hold(div().id("leave-form")).absolute().inset_0().flex().items_center().justify_center().bg("#00000038")
    .child(hold(v_flex().id("leave-card")).w(340).p(16).gap(10).rounded(10).bg(t.popover).border_1().border_color(t.border).shadow_md()
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child(words.title))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(words.keys)))
      .child(div().text_size(11.5).text_color(t.muted).child(words.detail))
      .child(h_flex().pt(4).gap(8).justify_end()
        .child(button("drop", t.raised, t.ansi1, (cx) => { const go = view.leaving; view.leaving = null; view.endForm(); go?.(cx); }))
        // A save that was refused leaves the form open; one that takes a while (`saving`) goes on by itself.
        .child(button("save", t.raised, t.foreground, (cx) => { view.saveForm(cx); if (!view.saving) view.leaving = null; }))
        .child(button("stay", t.solid, t.solid_foreground, () => stay(view)))));
}

/** The form goes and nobody could be asked: its text waits in shared state, which outlives the window. */
export function keepDraft(key, draft, words = ZH) {
  setShared(key, [...(shared(key) ?? []), draft]);
  notify({ title: words.kept, body: words.keptDetail, level: "info", timeout: 4000 });
}

/** Called while drawing without a form: the newest text that waits goes to `open`, once. */
export function openKept(view, key, cx, open, words = ZH) {
  if (view.takingDraft || !shared(key)?.length) return;
  view.takingDraft = true;
  cx.spawn(async (cx) => {
    await cx.sleep(0);
    view.takingDraft = false;
    const kept = shared(key) ?? [];
    if (!kept.length) return;
    setShared(key, kept.slice(0, -1));
    open(kept.at(-1), cx);
    notify({ title: words.back, body: words.backDetail, level: "info", timeout: 4000 });
    cx.notify();
  });
}
