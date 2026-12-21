// The panel's right-click menu, opened as a popup with props { menu: { root, on, path, dir,
// project, repo, tab, diff } }. `path` (under root) is the file or folder clicked, null for the header or
// the room under the list. `project` is the repo's top folder, else the panel's own; `repo` only the former.
// `diff` names a changed file by its own checkout root and Git-relative path.
// ↑/↓ move, Enter runs, Esc closes. Drawn like Herdr's own menu.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { appHome, props, closeOverlay, openOverlay, notify, readTextFile, theme, setShared, run } from "herdr";
import * as ops from "./ops.js";
import * as external from "./external-apps.js";
import { DOCVIEW_EXT, SOURCE_EDITABLE_EXT } from "./docs.js";
import { scrollLane } from "./scroll-lane.js";

const MOD = "file-explorer";
const DIFF = "git-diff";
const DOCVIEW = "docview";
// The Search panel: what it reads in shared state, and the command that shows it (its header).
const SEARCH = "project-search";
const ROW = 31;
const ICON = {
  settings: "mods/workspace-chrome/settings.svg",
  open: `mods/${MOD}/open.svg`, trash: `mods/${MOD}/trash.svg`, copy: `mods/${MOD}/copy.svg`, paste: `mods/${MOD}/clipboard.svg`,
  file: `mods/${MOD}/file-plus.svg`, folder: "mods/workspace-chrome/folder-plus.svg",
  rename: "mods/workspace-chrome/square-pen.svg", duplicate: "mods/workspace-chrome/layers.svg", reveal: "mods/workspace-chrome/folder.svg",
  find: "mods/workspace-chrome/search.svg", add: "mods/workspace-chrome/files.svg", diff: "mods/workspace-chrome/git-compare.svg",
  enter: "mods/workspace-chrome/folder.svg",
  pin: "mods/workspace-chrome/pin.svg", unpin: "mods/workspace-chrome/pin-off.svg",
};

// Rows: { label, icon, act, rule? (a line above) } and { section, rule? } (a heading, not a choice).
function rows(m, apps, diffInstalled, docviewInstalled) {
  const out = [];
  const opening = (target) => external.choices(apps, target).map(({ id, label }) => ({
    label, icon: external.isReveal(id) ? "reveal" : "open",
    act: () => ops.request({ op: "open", app: id, repo: m.repo, on: m.on, ...target }),
  }));
  // `to`: the folder, under root, that takes what is on the clipboard ("": root itself).
  const paste = (to, rule) => ({ label: `Paste in “${ops.base(to || m.root)}”`, icon: "paste", rule, act: () => ops.request({ op: "paste", root: m.root, on: m.on, to }) });
  // The same, for files picked in the system's file picker, which the panel opens: this copy is
  // gone before the person has picked anything.
  const add = (to) => ({ label: "Add Files…", icon: "add", act: () => ops.request({ op: "pick", root: m.root, on: m.on, to }) });
  const naming = (n) => openOverlay({ mod: MOD, kind: "dialog", width: 440, height: 214, props: { naming: { root: m.root, on: m.on, ...n } } });
  // `into`: the folder, under root, the new file or folder is made in ("": root itself).
  const create = (into, rule) => [
    { label: "New File…", icon: "file", rule, act: () => naming({ into, make: "file" }) },
    { label: "New Folder…", icon: "folder", act: () => naming({ into, make: "folder" }) },
  ];
  // `folder`: the one, under root, the Search panel is asked to search ("": root itself).
  const find = (folder) => ({ label: "Find in Folder…", icon: "find", act: () => {
    setShared(`${SEARCH}.ask`, { folder: folder ? ops.under(m.root, folder) : m.root, on: m.on ?? null, at: Date.now() });
    run(`${SEARCH}.open`);
  } });
  const share = ops.canShare(m.on);
  if (m.path) {
    const name = ops.base(m.path), abs = ops.under(m.root, m.path);
    const actions = opening({ path: abs, dir: m.dir });
    if (!m.dir && m.tab && m.diff && diffInstalled) actions.unshift({
      label: "Open Diff", icon: "diff",
      act: () => ops.openPane(DIFF, m.tab, { ...m.diff, on: m.on ?? null, source: { kind: "work" } }),
    });
    if (!m.dir && m.tab && docviewInstalled && DOCVIEW_EXT.test(m.path)) actions.unshift({
      label: "在 Files 工作台预览", icon: "open",
      act: () => ops.openWorkspaceFile({ path: abs, on: m.on ?? null }),
    });
    if (!m.dir && SOURCE_EDITABLE_EXT.test(m.path)) actions.unshift({
      label: "在 Files 工作台编辑源码", icon: "open",
      act: () => ops.openWorkspaceFile({ path: abs, on: m.on ?? null, forceEditor: true }),
    });
    if (!m.dir && m.isDoc) actions.unshift({
      label: m.fav ? "取消收藏" : "收藏文档", icon: m.fav ? "unpin" : "pin",
      act: () => ops.request({ op: "fav", root: m.root, on: m.on, path: m.path }),
    });
    out.push({ section: name });
    // A folder can become the panel's top folder: the same as 跳转 to its path.
    if (m.dir) out.push({ label: "进入此目录", icon: "enter", act: () => ops.request({ op: "enter", root: m.root, on: m.on, path: m.path }) });
    out.push(...actions);
    // In the folder clicked, or next to the file clicked.
    out.push(...create(m.dir ? m.path : ops.parent(m.path), actions.length > 0 || m.dir));
    if (m.dir) out.push(find(m.path));
    out.push({ label: "Rename…", icon: "rename", rule: true, act: () => naming({ path: m.path }) });
    out.push({ label: "Duplicate", icon: "duplicate", act: () => ops.request({ op: "copy", root: m.root, on: m.on, from: m.path, dir: m.dir }) });
    out.push({
      label: "复制绝对路径", icon: "copy", rule: true,
      act: (cx) => { cx?.write_to_clipboard?.(abs); notify({ title: "已复制绝对路径", body: abs, level: "info", timeout: 1800 }); },
    });
    out.push({
      label: "复制相对路径", icon: "copy",
      act: (cx) => { cx?.write_to_clipboard?.(m.path); notify({ title: "已复制相对路径", body: m.path, level: "info", timeout: 1800 }); },
    });
    if (share) {
      out.push({ label: "Copy", icon: "copy", rule: true, act: () => ops.request({ op: "clip", root: m.root, on: m.on, from: m.path }) });
      // Into the folder clicked, or next to the file clicked.
      out.push(paste(m.dir ? m.path : ops.parent(m.path)), add(m.dir ? m.path : ops.parent(m.path)));
    } else if (m.on) {
      if (!m.dir) {
        out.push({ label: "用本机默认软件打开", icon: "open", rule: true, act: () => ops.request({ op: "open-local", root: m.root, on: m.on, from: m.path }) });
        out.push({ label: "下载到本机 Downloads", icon: "copy", act: () => ops.request({ op: "download", root: m.root, on: m.on, from: m.path }) });
      }
      out.push({ label: "上传本地文件到此目录…", icon: "add", rule: m.dir, act: () => ops.request({ op: "pick", root: m.root, on: m.on, to: m.dir ? m.path : ops.parent(m.path) }) });
    }
    if (ops.canTrash(m.on)) out.push({
      label: "Move to Trash…", icon: "trash", rule: true,
      act: () => openOverlay({ mod: MOD, kind: "dialog", width: 440, height: 176, props: { confirm: {
        title: `Move “${name}” to the Trash?`,
        detail: m.dir ? "The folder and everything in it go to the Trash. You can put them back from there." : "You can put it back from the Trash.",
        button: "Move to Trash",
        request: { op: "trash", root: m.root, on: m.on, from: m.path },
      } } }),
    });
  }
  const project = m.project ? opening({ path: m.project, dir: true }) : [];
  if (project.length) out.push({ section: `Project · ${ops.base(m.project)}`, rule: Boolean(m.path) }, ...project);
  // Nothing clicked (the header, the room under the list): the folder shown takes what is new,
  // and the paste.
  if (!m.path && m.root) {
    out.push({ section: ops.base(m.root), rule: out.length > 0 }, ...create(""), find(""));
    out.push({
      label: "复制项目路径", icon: "copy", rule: true,
      act: (cx) => { cx?.write_to_clipboard?.(m.root); notify({ title: "已复制项目路径", body: m.root, level: "info", timeout: 1800 }); },
    });
    if (share) out.push(paste(""), add(""));
    else if (m.on) out.push({ label: "上传本地文件到此目录…", icon: "add", rule: true, act: () => ops.request({ op: "pick", root: m.root, on: m.on, to: "" }) });
  }
  if (apps?.settingsInstalled) out.push({ label: "Configure external apps…", icon: "settings", rule: true,
    act: () => run("mod.open", { name: "powertools-settings" }) });
  return out;
}

// Whether there is anything to offer: a menu of nothing isn't opened.
export const any = (m) => rows(m).some((r) => r.act);

export default class Menu {
  init(cx) {
    this.at = 0;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.handle.focus();
    const p = props() ?? {};
    this.overlay = p.overlay;
    const menu = p.menu;
    const preserve = (fn) => {
      const prevChoices = rows(menu ?? {}, this.apps, this.diffInstalled, this.docviewInstalled).filter((r) => r.act);
      const curLabel = prevChoices[this.at]?.label;
      fn();
      const nextChoices = rows(menu ?? {}, this.apps, this.diffInstalled, this.docviewInstalled).filter((r) => r.act);
      const idx = curLabel ? nextChoices.findIndex((r) => r.label === curLabel) : -1;
      this.at = idx >= 0 ? idx : Math.min(this.at, Math.max(0, nextChoices.length - 1));
    };
    if (menu?.tab && menu.diff) cx.spawn(async (cx) => {
      const ok = await readTextFile(`${appHome()}/mods/${DIFF}/mod.json`).then(text => text != null, () => false);
      preserve(() => { this.diffInstalled = ok; });
      cx.notify();
    });
    if (menu?.tab && !menu.dir && menu.path && DOCVIEW_EXT.test(menu.path)) cx.spawn(async (cx) => {
      const ok = await readTextFile(`${appHome()}/mods/${DOCVIEW}/mod.json`).then(text => text != null, () => false);
      preserve(() => { this.docviewInstalled = ok; });
      cx.notify();
    });
    if (menu && !menu.on) cx.spawn(async (cx) => {
      const apps = await external.load(menu.on);
      preserve(() => { this.apps = apps; });
      cx.notify();
    });
  }

  close() {
    this.scroll = null;
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const list = rows(p.menu ?? {}, this.apps, this.diffInstalled, this.docviewInstalled);
    const choices = list.filter((r) => r.act);
    const choose = (r, cx) => {
      closeOverlay(p.overlay);
      r.act(cx);
    };
    const draw = (r, i) =>
      v_flex()
        .flex_none()
        .when(Boolean(r.rule), (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
        .child(r.section
          ? div().px(8).pt(3).pb(4).text_size(11).text_color(t.dim).truncate().child(r.section)
          : h_flex()
            .id(`mi-${i}`)
            .h(ROW)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .cursor_pointer()
            .text_color(t.foreground)
            .when(choices[this.at] === r, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => choose(r, cx))
            .child(svg(ICON[r.icon]).size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().min_w(0).truncate().child(r.label)));
    const long = list.reduce((h, r) => h + (r.rule ? 9 : 0) + (r.section ? 24 : ROW), 10) > 620;
    const items = list.map(draw);
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % choices.length;
        else if (e.key === "up") this.at = (this.at + choices.length - 1) % choices.length;
        else if (e.key === "enter") { if (choices[this.at]) choose(choices[this.at], cx); }
        else if (e.key === "escape") closeOverlay(p.overlay);
        else return;
        if (long && (e.key === "up" || e.key === "down")) this.scroll.scroll_to_item(list.indexOf(choices[this.at]));
        cx.notify();
      })
      .children(long ? [v_flex().relative().w_full().child(v_flex().id("menu-rows").h(610).overflow_y_scroll().track_scroll(this.scroll).children(items)).child(scrollLane("menu-rows"))] : items);
  }
}
