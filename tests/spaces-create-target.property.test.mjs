import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { mergeInstallConfigs } from "../scripts/install-lib.mjs";
import {
  creationDevices,
  foldersForDevice,
  normalizeTargetSelection,
  resolveCreateRequest,
  targetListHeight,
  liveFolderSpaceCount,
} from "../overlay/mods/spaces-sidebar/create-target-core.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("CT1: creation device list is local-first, deduplicated, sorted, and rejects cross-device folders", () => {
  const devices = creationDevices({
    machines: [{ name: "m2" }, { name: "" }, { name: "m1" }, { name: "m2" }],
    spaces: [{ machine: "m3" }, { machine: null }, { machine: "m1" }],
    knownNames: ["m0"],
  });
  assert.deepEqual(devices, [null, "m0", "m1", "m2", "m3"]);

  const folders = [
    { id: "f-local", name: "Local", on: null, spaces: [] },
    { id: "f-m1", name: "M1", on: "m1", spaces: [] },
    { id: "f-m2", name: "M2", on: "m2", spaces: [] },
  ];
  assert.deepEqual(foldersForDevice(folders, null).map((f) => f.id), ["f-local"]);
  assert.deepEqual(foldersForDevice(folders, "m1").map((f) => f.id), ["f-m1"]);

  const ok = normalizeTargetSelection(
    { machine: "m1", folderId: "f-m1" },
    { machines: [{ name: "m1" }, { name: "m2" }], folders },
  );
  assert.equal(ok.machine, "m1");
  assert.equal(ok.folderId, "f-m1");
  assert.equal(ok.folder.id, "f-m1");

  const cross = normalizeTargetSelection(
    { machine: "m2", folderId: "f-m1" },
    { machines: [{ name: "m1" }, { name: "m2" }], folders },
  );
  assert.equal(cross.machine, "m2");
  assert.equal(cross.folderId, null);
  assert.equal(cross.folder, null);

  const unknown = normalizeTargetSelection(
    { machine: "ghost", folderId: "f-m1" },
    { machines: [{ name: "m1" }], folders },
  );
  assert.equal(unknown.machine, null);
  assert.equal(unknown.folderId, null);
});

test("CT2: create requests resolve explicit folder-machine pairs and root targets", () => {
  const folders = [
    { id: "f-local", name: "Local", on: null, spaces: [] },
    { id: "f-r1", name: "Remote", on: "r1", spaces: [] },
  ];
  // Existing folder-row + handler shape: { folder: id } -> owner machine wins.
  assert.deepEqual(resolveCreateRequest({ folder: "f-local" }, folders), { machine: null, folderId: "f-local" });
  assert.deepEqual(resolveCreateRequest({ folder: "f-r1" }, folders), { machine: "r1", folderId: "f-r1" });
  assert.equal(resolveCreateRequest({ folder: "missing" }, folders), null);
  // New explicit target shape: { machine, folder: null } -> device root.
  assert.deepEqual(resolveCreateRequest({ machine: null, folder: null }, folders), { machine: null, folderId: null });
  assert.deepEqual(resolveCreateRequest({ machine: "r1", folder: null }, folders), { machine: "r1", folderId: null });
  assert.equal(resolveCreateRequest({ machine: 123, folder: null }, folders), null);
  assert.equal(resolveCreateRequest({ at: 1 }, folders), null);
  assert.equal(resolveCreateRequest(null, folders), null);
});

test("CT3: source wiring keeps header creation explicit and files new spaces into the chosen target", () => {
  const mainSrc = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/main.js"), "utf8");
  const menuSrc = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/menu.js"), "utf8");
  const targetSrc = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/target.js"), "utf8");
  assert.match(mainSrc, /import TargetPicker, \{ openTargetDialog \} from "\.\/target\.js"/);
  assert.match(mainSrc, /p\?\.createTarget \? TargetPicker/);
  assert.match(mainSrc, /"folder-new", "folder-plus", "New folder…", \(\) => openTargetDialog\(\{ kind: "folder", machine: targetMachine \}\)/);
  assert.match(mainSrc, /"space-new", "plus", "New space…", \(\) => openTargetDialog\(\{ kind: "space", machine: targetMachine \}\)/);
  assert.match(mainSrc, /resolveCreateRequest\(request, model\.folders\(model\.load\(\)\)\)/);
  assert.match(mainSrc, /newSpaceTarget\(\{ machine = null, folderId = null \}, cx\)/);
  assert.match(mainSrc, /model\.moveSpace\(m, id, \{ folder: folderId \}\)/);
  assert.match(mainSrc, /openTargetDialog\(\{ kind: "folder", machine: here\(\) \}\)/);
  assert.match(menuSrc, /openTargetDialog\(\{ kind: "folder", machine: on \}\)/);
  assert.match(menuSrc, /openTargetDialog\(\{ kind: "space", machine: on \}\)/);
  assert.match(menuSrc, /openTargetDialog\(\{ kind: "space", machine: mName \}\)/);
  assert.match(targetSrc, /tp-machines/);
  assert.match(targetSrc, /tp-folders/);
  assert.match(targetSrc, /"Device"/);
  assert.match(targetSrc, /"Folder"/);
  assert.match(targetSrc, /model\.addFolder\(m, name, \{ start: true \}, selection\.machine\)/);
  assert.match(targetSrc, /setShared\(model\.CREATE, \{ machine: selection\.machine, folder: selection\.folderId, at: Date\.now\(\) \}\)/);
});

test("CT4: Power Tools layout and explicit-create shortcuts are locked in the installer", () => {
  const keys = JSON.parse(fs.readFileSync(path.join(REPO, "overlay/keys.json"), "utf8"));
  assert.equal(keys.global["cmd-shift-l"], "spaces-sidebar.layout-locked");
  assert.equal(keys.global["cmd-n"], "spaces-sidebar.new-space");
  const layout = JSON.parse(fs.readFileSync(path.join(REPO, "overlay/layouts/herdr-powertools.json"), "utf8"));
  assert.equal(layout.id, "root");
  assert.equal(layout.title, "Power Tools");
  const mod = JSON.parse(fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/mod.json"), "utf8"));
  assert.equal(mod.palette.some((item) => item.command === "spaces-sidebar.new-space"), true);
  const mainSrc = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/main.js"), "utf8");
  assert.match(mainSrc, /name === "new-space"\) openTargetDialog\(\{ kind: "space", machine: here\(\) \}\)/);
  assert.match(mainSrc, /name === "layout-locked"\) notify/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-layout-lock-"));
  try {
    fs.writeFileSync(path.join(dir, "shared.json"), JSON.stringify({ layout: "main", keep: { nested: 1 } }));
    const first = mergeInstallConfigs({ targetDir: dir, overlayDir: path.join(REPO, "overlay") });
    assert.equal(first.layoutChanged, true);
    const shared = JSON.parse(fs.readFileSync(path.join(dir, "shared.json"), "utf8"));
    assert.equal(shared.layout, "herdr-powertools");
    assert.deepEqual(shared.keep, { nested: 1 });
    const installedKeys = JSON.parse(fs.readFileSync(path.join(dir, "keys.json"), "utf8"));
    assert.equal(installedKeys.global["cmd-shift-l"], "spaces-sidebar.layout-locked");
    assert.equal(installedKeys.global["cmd-n"], "spaces-sidebar.new-space");
    const second = mergeInstallConfigs({ targetDir: dir, overlayDir: path.join(REPO, "overlay") });
    assert.equal(second.layoutChanged, false);
    assert.equal(second.keysChanged, false);

    // Custom user bindings are never overwritten.
    fs.writeFileSync(path.join(dir, "keys.json"), JSON.stringify({ global: { "cmd-n": "my.custom", "cmd-shift-l": "layout.switch" } }));
    mergeInstallConfigs({ targetDir: dir, overlayDir: path.join(REPO, "overlay") });
    const customKeys = JSON.parse(fs.readFileSync(path.join(dir, "keys.json"), "utf8"));
    assert.equal(customKeys.global["cmd-n"], "my.custom");
    assert.equal(customKeys.global["cmd-shift-l"], "spaces-sidebar.layout-locked");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CT5: target dialog uses menu typography and space agent rows open the Agents context menu", () => {
  const targetSrc = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/target.js"), "utf8");
  const mainSrc = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/main.js"), "utf8");
  assert.match(targetSrc, /id\("target-picker"\)\.track_focus\(this\.handle\)\.text_size\(12\.8\)/);
  assert.match(targetSrc, /\.truncate\(\)\.text_size\(12\.8\)\.child\(label\)/);
  assert.match(mainSrc, /\.on_mouse_down\("right", \(_e, cx\) => \{\s*cx\.stop_propagation\(\);\s*openOverlay\(\{ mod: "mark-agents-unread", kind: "popup", width: 248, props: \{ menu: \{ address: a\.address \} \} \}\);/);
});

test("CT6: target dialog sizes lists by live row counts, scrolls at the cap, and reads fresh sidebar data", () => {
  assert.equal(targetListHeight(0), 0);
  assert.equal(targetListHeight(1), 31);
  assert.equal(targetListHeight(5), 155);
  assert.equal(targetListHeight(8), 248);
  assert.equal(targetListHeight(9), 248);
  assert.equal(targetListHeight(100), 248);
  assert.equal(targetListHeight(3, 2), 62);
  assert.equal(targetListHeight(3, 2, 20), 40);

  assert.equal(liveFolderSpaceCount({ spaces: ["a", "b", "gone"] }, [{ id: "a" }, { id: "b" }, { id: "c" }]), 2);
  assert.equal(liveFolderSpaceCount({ spaces: [] }, []), 0);
  assert.equal(liveFolderSpaceCount(null, [{ id: "a" }]), 0);

  const targetSrc = fs.readFileSync(path.join(REPO, "overlay/mods/spaces-sidebar/target.js"), "utf8");
  assert.doesNotMatch(targetSrc, /openOverlay\(\{[\s\S]*?\bheight:\s*isSpace/);
  assert.match(targetSrc, /const currentMachines = machines\(\);\s*const currentSpaces = spaces\(\);\s*const prefs = normalizePrefs\(shared\(PREFS_KEY\)\);/);
  assert.match(targetSrc, /const allFolders = model\.folders\(model\.load\(\)\);/);
  assert.match(targetSrc, /liveFolderSpaceCount\(f, currentSpaces\)/);
  assert.match(targetSrc, /\.h\(targetListHeight\(devices\.length\)\)/);
  assert.match(targetSrc, /\.h\(targetListHeight\(folderRows\)\)/);
  assert.match(targetSrc, /\.overflow_y_scrollbar\(\)/);
  assert.match(targetSrc, /this\.machineScroll\?\.scroll_to_item\(selectedDevice\)/);
});
