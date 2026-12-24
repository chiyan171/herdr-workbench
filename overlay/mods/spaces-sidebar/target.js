// Explicit creation target dialog: choose the device for a new folder (plus its name),
// or the device and folder for a new space. Opened with props { createTarget: { kind, machine?, folderId? } }.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { closeOverlay, openOverlay, props, machines, spaces, shared, setShared, theme } from "herdr";
import * as model from "./model.js";
import * as names from "./names.js";
import { PREFS_KEY, normalizePrefs } from "./machine-view-core.js";
import {
  creationDevices, foldersForDevice, liveFolderSpaceCount, normalizeTargetSelection, targetListHeight,
} from "./create-target-core.js";
import { scrollLane } from "./scroll-lane.js";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";

const MOD = "spaces-sidebar";
const FOLD_CMD_KEY = "spaces-sidebar.foldCmd";
const icon = (name) => `mods/workspace-chrome/${name}.svg`;

export function openTargetDialog({ kind = "space", machine = undefined, folderId = undefined } = {}) {
  const isSpace = kind === "space";
  openOverlay({
    mod: MOD,
    kind: "dialog",
    width: 460,
    props: { createTarget: { kind: isSpace ? "space" : "folder", machine, folderId } },
  });
}

export default class TargetPicker {
  init(cx) {
    this.overlay = props()?.overlay ?? null;
    if (this.overlay) enterOverlay(this.overlay, shared, setShared);
    const cfg = props()?.createTarget ?? {};
    this.kind = cfg.kind === "space" ? "space" : "folder";
    const prefs = normalizePrefs(shared(PREFS_KEY));
    const allFolders = model.folders(model.load());
    const currentMachines = machines();
    const currentSpaces = spaces();
    const knownNames = Object.keys(prefs.nameToId ?? {});
    const devices = creationDevices({ machines: currentMachines, spaces: currentSpaces, knownNames });
    const selection = normalizeTargetSelection(
      { machine: cfg.machine, folderId: cfg.folderId },
      { machines: currentMachines, spaces: currentSpaces, knownNames, folders: allFolders },
    );
    this.machine = selection.machine;
    this.folderId = this.kind === "space" ? selection.folderId : null;
    this.machineScroll = ScrollHandle.new();
    this.folderScroll = ScrollHandle.new();
    const selectedDevice = devices.findIndex((m) => m === this.machine);
    if (selectedDevice >= 0) cx.timer.after(50, () => this.machineScroll?.scroll_to_item(selectedDevice));
    this.handle = cx.focus_handle();
    this.text = "";
    this.inputFocused = false;
    if (this.kind === "folder") {
      this.input = InputState.new({ value: "", placeholder: "Folder name" });
      this.input.on("change", (_e, cx) => { this.text = this.input.value(); cx.notify(); });
      this.input.on("submit", () => this.submit());
      this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
      this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
      this.input.focus();
      cx.timer.after(600, () => this.input.focus());
    } else {
      this.input = null;
    }
  }

  close() {
    if (this.overlay) leaveOverlay(this.overlay, shared, setShared);
    closeOverlay(this.overlay ?? props()?.overlay);
  }

  chooseMachine(machine, cx) {
    this.machine = machine;
    if (this.kind === "space") {
      const folders = foldersForDevice(model.folders(model.load()), machine);
      if (!folders.some((f) => f.id === this.folderId)) this.folderId = null;
    }
    cx.notify();
  }

  chooseFolder(folderId, cx) {
    this.folderId = folderId;
    cx.notify();
  }

  submit() {
    const p = props();
    const folders = model.folders(model.load());
    const selection = normalizeTargetSelection(
      { machine: this.machine, folderId: this.folderId },
      { machines: machines(), spaces: spaces(), knownNames: Object.keys(normalizePrefs(shared(PREFS_KEY)).nameToId ?? {}), folders },
    );
    if (this.kind === "folder") {
      const name = model.clean(this.text);
      if (!name) return;
      const m = model.load();
      model.addFolder(m, name, { start: true }, selection.machine);
      model.save(m);
      // The sidebar unfolds the chosen machine row so the new folder is visible.
      setShared(FOLD_CMD_KEY, { op: "unfold-members", members: [selection.machine], at: Date.now() });
    } else {
      setShared(model.CREATE, { machine: selection.machine, folder: selection.folderId, at: Date.now() });
    }
    this.close();
  }

  row(id, selected, iconName, label, hint, onClick) {
    const t = theme();
    return h_flex().id(id).h(31).flex_none().px(8).gap(9).rounded(7).items_center()
      .text_color(t.foreground).cursor_pointer()
      .when(selected, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click(onClick)
      .child(svg(icon(iconName)).size(14).flex_none().text_color(selected ? t.accent : t.muted))
      .child(div().flex_1().min_w(0).truncate().text_size(12.8).child(label))
      .when(Boolean(hint), (el) => el.child(div().max_w(150).truncate().text_size(11).text_color(t.dim).child(hint)))
      .when(selected, (el) => el.child(svg(icon("check")).size(12).flex_none().text_color(t.accent)));
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const cfg = p.createTarget ?? {};
    const isSpace = this.kind === "space";
    const currentMachines = machines();
    const currentSpaces = spaces();
    const prefs = normalizePrefs(shared(PREFS_KEY));
    const knownNames = Object.keys(prefs.nameToId ?? {});
    const allFolders = model.folders(model.load());
    const devices = creationDevices({ machines: currentMachines, spaces: currentSpaces, knownNames });
    const selection = normalizeTargetSelection(
      { machine: this.machine, folderId: this.folderId },
      { machines: currentMachines, spaces: currentSpaces, knownNames, folders: allFolders },
    );
    this.machine = selection.machine;
    this.folderId = isSpace ? selection.folderId : null;
    const folders = isSpace ? foldersForDevice(allFolders, this.machine) : [];
    const activeFolderId = isSpace && folders.some((f) => f.id === this.folderId) ? this.folderId : null;
    const fake = names.hidden() ? names.folderNames(allFolders) : null;
    const machineLabel = (m) => (m ? (names.machine(m) ?? m) : "This computer");
    const machineHint = (m) => {
      const n = foldersForDevice(allFolders, m).length;
      return n ? `${n} folder${n === 1 ? "" : "s"}` : "";
    };
    const folderLabel = (f) => fake?.get(f.id) ?? f.name;
    const folderHint = (f) => {
      const n = liveFolderSpaceCount(f, currentSpaces);
      return n ? String(n) : "";
    };
    const folderRows = 1 + folders.length + (folders.length === 0 ? 1 : 0);
    const ok = isSpace || Boolean(model.clean(this.text));
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .when(primary && !ok, (el) => el.opacity(0.5))
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    return v_flex().id("target-picker").track_focus(this.handle).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "escape") { this.close(); cx.stop_propagation(); }
        else if (!isSpace) return;
        else if (e.key === "enter") { this.submit(); cx.stop_propagation(); }
      })
      .w_full().min_h(0).p(18).rounded(10).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().child(isSpace ? "New space" : "New folder"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().pt(14).pb(6).text_size(11.5).font_medium().text_color(t.dim).child("Device"))
      .child(v_flex().relative().w_full().flex_none().child(v_flex().id("tp-machines").flex_none().min_h(0).h(targetListHeight(devices.length)).track_scroll(this.machineScroll).overflow_y_scroll()
        .children(devices.map((m, i) => this.row(
          `tp-machine-${m === null ? "local" : i}`,
          this.machine === m,
          m === null ? "monitor" : "server",
          machineLabel(m),
          machineHint(m),
          (_e, cx) => this.chooseMachine(m, cx),
        )))).child(scrollLane("tp-machines")))
      .when(isSpace, (el) => el
        .child(div().pt(14).pb(6).text_size(11.5).font_medium().text_color(t.dim).child("Folder"))
        .child(v_flex().relative().w_full().flex_none().child(v_flex().id("tp-folders").flex_none().min_h(0).h(targetListHeight(folderRows)).track_scroll(this.folderScroll).overflow_y_scroll()
          .child(this.row("tp-folder-none", activeFolderId === null, "folder", "No folder", "device root",
            (_e, cx) => this.chooseFolder(null, cx)))
          .when(folders.length === 0, (x) => x.child(h_flex().h(31).flex_none().px(9).items_center().text_size(11.5).text_color(t.dim).child("No folders on this device yet")))
          .children(folders.map((f, i) => this.row(
            `tp-folder-${i}`,
            activeFolderId === f.id,
            "folder",
            folderLabel(f),
            folderHint(f),
            (_e, cx) => this.chooseFolder(f.id, cx),
          )))).child(scrollLane("tp-folders"))))
      .when(!isSpace, (el) => el
        .child(div().pt(14).pb(6).text_size(11.5).font_medium().text_color(t.dim).child("Name"))
        .child(Input.new(this.input).h(36).px(10).rounded(9).border_1()
          .border_color(this.inputFocused ? t.accent : t.input).bg(t.background)
          .text_size(12.8).text_color(t.foreground)))
      .child(h_flex().pt(16).gap(8).justify_end()
        .child(button("tp-cancel", "Cancel", false, () => this.close()))
        .child(button(isSpace ? "tp-create" : "tp-save", isSpace ? "Create space" : "Save", true, () => this.submit())));
  }
}
