// The sidebar's right-click menus, opened as a popup with props { menu, target, keys }:
//   "space":  Herdr's own space items (its Color row, too: sheet-side's six swatches, through Left,
//             Right and Enter as well), opening its project in an editor, starting and stopping its
//             containers, and moving it between folders. target { id, git, nested, kids,
//             open: { path, dir, on } | null, stacks: [stack + { acting }], on, local }
//             Its last part is the ports its programs listen on, which open in the browser.
//   "ports":  that part alone, for the key command. target { id, on }
//   "folder": new space here, rename, remove. target { id }
//   "session": resuming a session that isn't open, here or in another space. target { item, home: its space | null, spaces: [id] }
//   "root":   new folder, new space, on target { machine? } (else the shown space's machine).
// Folders are per machine: a space moves only among its own machine's folders.
// ↑/↓ move, Enter runs, Esc closes. Drawn like Herdr's own menu.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { run, props, closeOverlay, openOverlay, theme, keys, spaces, shared, setShared, window } from "herdr";
import { formatShortcut } from "./shortcut.js";
import { PALETTE, DEFAULT_COLOR, lettersOn, markFill } from "./colors.js";
import * as model from "./model.js";
import * as opening from "./open.js";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";
import * as external from "./external-apps.js";
import * as stacks from "./stacks.js";
import { listPorts } from "./ports.js";
import { openTunnels } from "./port-tunnel.js";
import * as names from "./names.js";
import { openTargetDialog } from "./target.js";
import { DELETE_KEY, OPEN_KEY } from "./space-sessions.js";
import { BATCH_OPEN_KEY } from "./space-batch.js";
import {
  PREFS_KEY, UNGROUPED_SENTINEL, normalizePrefs, resolveCreationMachine,
  setFocusedMachine, setMachineCustomGroup, togglePinMachine,
} from "./machine-view-core.js";
import { MACHINE_META_KEY, OPEN_ISOLATION_KEY, classifySharedDefaultRisk, normalizeMachineMetaMap } from "./machine-meta.js";
import { MUTED_AGENTS_KEY, isMachineMuted, normalizeMutedStore, toggleMutedMachine } from "./muted-agents.js";
import { scrollLane } from "./scroll-lane.js";

const FOLD_CMD_KEY = "spaces-sidebar.foldCmd";

const MOD = "spaces-sidebar";
// Herdr's icons, and this mod's one own.
const OWN = new Set(["open", "play", "stop", "globe"]);
const icon = (name) => (name === "copy" || name === "trash" ? `mods/file-explorer/${name}.svg` : OWN.has(name) ? `mods/${MOD}/${name}.svg` : `mods/workspace-chrome/${name}.svg`);
const ROW = 31;
// The Color row's swatches, under it while open (as sheet-side's).
const SWATCHES = 33;
const MAX_HEIGHT = 560;
// More folders than this to move to, and their list scrolls.
const MANY = 7;

// Module memory is shared by the sidebar and its popups. The sidebar starts the lookup, and
// the popup captures that promise in init. A later right-click gets its own lookup.
let lastMenu = 0;
let adminerLookup, portLookup;
export function openMenu(kind, target, keys) {
  const menuId = ++lastMenu;
  const projects = target.local ? (target.stacks ?? []).filter(s => s.kind === "ddev" && s.state === "running") : [];
  adminerLookup = projects.length ? Promise.all(projects.map(async s => [s.id, await stacks.adminerUrl(s)])) : null;
  portLookup = kind === "space" || kind === "ports" ? listPorts(target.id, target.on ?? null) : null;
  openOverlay({ mod: MOD, kind: "popup", width: 236, height: MAX_HEIGHT, props: { menu: kind, menuId, target, keys } });
}

export function naming(p) {
  const count = Array.isArray(p?.candidates) ? p.candidates.length : 0;
  const width = p?.dialogWidth ?? (p?.switchSession ? (count ? 496 : 440) : 440);
  const height = p?.dialogHeight ?? (p?.switchSession ? (count ? Math.min(540, 316 + Math.min(count, 5) * 42) : 276) : 196);
  openOverlay({ mod: MOD, kind: "dialog", width, height, props: { naming: p } });
}

// The key bound to a command (or to it for this space, `name:id`), for the hint on the right,
// written as Herdr's menus write it.
function shortcut(name, id) {
  const bound = keys().find((b) => b.section === "global" && (b.action === name || (id && b.action === `${name}:${id}`)))?.keys;
  return formatShortcut(bound, window()?.platform === "macos");
}

function change(fn) {
  const m = model.load();
  fn(m);
  model.save(m);
}

function changePrefs(fn) {
  const cur = normalizePrefs(shared(PREFS_KEY));
  const next = fn(cur);
  if (next) setShared(PREFS_KEY, next);
}

function sendFoldCmd(op, extra = {}) {
  setShared(FOLD_CMD_KEY, { op, ...extra, at: Date.now() });
}

// The servers in the space's terminals, and the tunnels to its machine. Last in the menu, as they come a moment after the rest.
function portRows(tg, ports) {
  const on = tg.on ?? null;
  const none = !ports ? "…" : ports.error ? `: ${ports.error}` : ports.length ? "" : ": none listening";
  return [
    { section: `Dev servers${none}`, rule: true },
    ...(ports?.length ? ports : []).map(({ port, host, program }) => ({
      key: `port-${port}`, label: `Open ${host}:${port}`, icon: "globe", hint: program, act: () => stacks.request({ op: "port", space: tg.id, on, host, port }),
    })),
    ...openTunnels().filter((t) => t.on === on).flatMap((t) => [
      { key: `show-${t.address}`, label: `Show tunnel :${t.port}`, icon: "open", act: () => run("terminal.peek", { terminal: t.address }) },
      { key: `end-${t.address}`, label: `Close tunnel :${t.port}`, icon: "stop", act: () => run("terminal.kill", { terminal: t.address }) },
    ]),
  ];
}

// Rows: { label, icon, act, hint?, rule? (a line above), many? (one of a list that may be long),
// colors? (the Color row: it opens its swatches, and the menu stays) }
// and { section } (a heading, not a choice).
function rows(p, apps, adminer, ports) {
  const tg = p.target ?? {};
  const m = model.load();
  const worktree = (action, size) => () => openOverlay({ mod: "worktree", kind: "dialog", ...size, props: { space: tg.id, action } });
  const openOrchestrator = (mode, extra = {}) => () => setShared("agent-orchestrator.open", {
    mode, space: tg.id, folder: tg.folder || tg.open?.path || null, on: tg.on ?? null, branch: tg.branch || "", ...extra, at: Date.now(),
  });
  const small = { width: 440, height: 260 };
  // Hide names: what the rows say; their acts use the real ones.
  const fake = names.hidden() ? names.folderNames(model.folders(m)) : null;
  if (p.menu === "space") {
    const at = model.folderOf(m, tg.id);
    const opts = { kids: tg.kids ?? [], keys: p.keys ?? {} };
    const move = (dest) => () => change((m) => model.file(m, tg.id, dest, opts));
    const actions = tg.open ? external.choices(apps, tg.open, { reveal: false }) : [];
    return [
      { label: "Rename", icon: "square-pen", hint: shortcut("space.rename", tg.id), act: () => run("space.rename", { id: tg.id }) },
      ...(tg.git ? [
        { label: "New worktree (+ Agent)…", icon: "git-branch", act: openOrchestrator("worktree-create") },
        { label: "Open worktree", icon: "git-branch", act: worktree("open", { width: 560, height: 480 }) },
      ] : []),
      ...(tg.git === "linked" ? [{ label: "Remove worktree…", icon: "git-branch", act: openOrchestrator("worktree-close") }] : []),
      // Opens the swatches under it (the menu's own state); the menu stays open.
      { key: "color", label: "Color", icon: "circle-check", colors: true, act: () => {} },
      ...actions.map(({ id, label }, i) => ({
        label, icon: "open", rule: i === 0, act: () => opening.request({ app: id, ...tg.open }),
      })),
      // Keep browser links beside the particular project whose URLs they open.
      ...(tg.stacks ?? []).flatMap((s, i) => {
        const up = s.state !== "stopped";
        const name = names.stack(s);
        const act = (op) => () => stacks.request({ op, on: tg.on ?? null, stacks: [s] });
        const links = [];
        if (tg.local && s.kind === "ddev" && up) {
          links.push(["Open site", s.url]);
          if (s.state === "running") links.push(["Open Mailpit", s.mailpit], ["Open Adminer", adminer?.get(s.id)]);
        }
        return [
          { key: s.id, label: `${up ? "Stop" : "Start"} ${name}`, icon: up ? "stop" : "play", rule: i === 0, hint: s.acting ?? "", act: s.acting ? () => {} : act(up ? "stop" : "start") },
          ...links.filter(([, url]) => stacks.webUrl(url)).map(([label, url]) => ({
            key: `${s.id}/${label}`, label, icon: "globe", hint: label === "Open site" && !names.hidden() ? url.replace(/^https?:\/\//i, "") : "",
            act: () => stacks.request({ op: "site", on: tg.on ?? null, url }),
          })),
        ];
      }),
      // A worktree space drawn under its repo's goes where that one goes.
      ...(tg.nested ? [] : [
        { section: "Move to", rule: true },
        ...model.foldersOn(m, model.machineOf(tg.id)).filter((f) => f.id !== at?.id).map((f) => ({ key: f.id, label: fake?.get(f.id) ?? f.name, icon: "folder", many: true, act: move({ folder: f.id }) })),
        ...(at ? [{ label: "Out of folder", icon: "minus", act: move({ folder: null, after: at.id }) }] : []),
        { label: "New folder…", icon: "folder-plus", act: () => naming({ title: "New folder", around: tg.id, ...opts }) },
      ]),
      { label: tg.git === "linked" ? "Close / Cleanup worktree…" : "Close", icon: "x", rule: true, hint: shortcut("space.close", tg.id), act: tg.git === "linked" ? openOrchestrator("worktree-close") : () => run("space.close", { id: tg.id }) },
      ...(apps?.settingsInstalled ? [{ label: "Configure external apps…", icon: "settings", rule: true,
        act: () => run("mod.open", { name: "powertools-settings" }) }] : []),
      ...portRows(tg, ports),
    ];
  }
  if (p.menu === "ports") return portRows(tg, ports).map((r) => ({ ...r, rule: false }));
  if (p.menu === "folder") {
    const f = model.folder(m, tg.id);
    if (!f) return [];
    return [
      { label: "New space here", icon: "plus", act: () => setShared(model.CREATE, { folder: f.id, at: Date.now() }) },
      { label: "Rename", icon: "square-pen", act: () => naming({ title: "Rename folder", folder: f.id, value: f.name }) },
      f.spaces.length
        ? { label: "Remove folder…", icon: "x", rule: true, hint: "spaces stay", act: () => openOverlay({ mod: MOD, kind: "dialog", width: 420, height: 180, props: { confirm: {
          folder: f.id, danger: true, title: `移除文件夹「${fake?.get(f.id) ?? f.name}」？`, button: "移除文件夹",
          detail: `里面的 ${f.spaces.length} 个 Space 会保留，但不再分组。移除后不能撤销。`,
        } } }) }
        : { label: "Remove folder", icon: "x", rule: true, act: () => change((m) => model.removeFolder(m, f.id)) },
    ];
  }
  if (p.menu === "session") {
    const all = new Map(spaces().map((s) => [s.id, s]));
    const resume = (id) => () => setShared(OPEN_KEY, { item: tg.item, space: id, at: Date.now() });
    const home = all.has(tg.home) ? tg.home : null;
    const others = (tg.spaces ?? []).filter((id) => all.has(id) && id !== home);
    const copy = { label: "复制会话 ID", icon: "copy", rule: !home && others.length > 0, act: (cx) => cx.write_to_clipboard(tg.item.id) };
    const purge = {
      label: "彻底删除会话…",
      icon: "trash",
      hint: "不可恢复",
      rule: true,
      danger: true,
      act: () => setShared(DELETE_KEY, { item: tg.item, at: Date.now() }),
    };
    return [
      ...(home ? [{ label: "恢复会话", icon: "play", act: resume(home) }, copy] : []),
      ...(others.length ? [{ section: home ? "在其他 Space 恢复" : "恢复到哪个 Space", rule: Boolean(home) }] : []),
      ...others.map((id) => ({
        key: id, label: names.space(all.get(id).name), icon: "layers", many: true,
        hint: ((f) => (f ? fake?.get(f.id) ?? f.name : ""))(model.folderOf(m, id)),
        act: resume(id),
      })),
      ...(home ? [] : [copy]),
      purge,
    ];
  }
  if (p.menu === "batch-target") {
    const all = new Map(spaces().map((s) => [s.id, s]));
    const ids = (tg.spaces ?? []).filter((id) => all.has(id));
    return [
      { section: `将 ${tg.unfiledCount ?? 0} 条未归类会话启动到…` },
      ...ids.map((id) => ({
        key: id,
        label: names.space(all.get(id).name),
        icon: "layers",
        many: true,
        hint: ((f) => (f ? fake?.get(f.id) ?? f.name : ""))(model.folderOf(m, id)),
        act: () => setShared(BATCH_OPEN_KEY, {
          items: tg.items ?? [],
          targetSpaceId: id,
          confirmed: Boolean(tg.confirmed),
          at: Date.now(),
        }),
      })),
    ];
  }
  if (p.menu === "machine") {
    const prefs = normalizePrefs(shared(PREFS_KEY));
    const mName = tg.machine ?? null;
    const mKey = tg.key || (mName ? `name:${mName}` : "local");
    const isLocal = mName === null;
    const isFocused = Boolean(prefs.focusedMachine && prefs.focusedMachine.key === mKey);
    const isPinned = !isLocal && prefs.pinnedIds.includes(mKey);
    const cg = prefs.customGroups[mKey];
    const existingCustomGroups = [];
    const seenCg = new Set();
    for (const v of Object.values(prefs.customGroups)) {
      if (v && typeof v === "object" && v.groupId && !seenCg.has(v.groupId)) {
        seenCg.add(v.groupId);
        existingCustomGroups.push({
          groupId: v.groupId,
          label: prefs.groupLabels[`custom:${v.groupId}`] || v.name || v.groupId,
        });
      }
    }
    const items = [
      {
        label: isFocused ? "退出单机聚焦" : "仅看此机 (Focus)",
        icon: "layers",
        act: () => changePrefs((pr) => setFocusedMachine(pr, isFocused ? null : { key: mKey, name: mName })),
      },
      ...(!isLocal ? [{
        label: isPinned ? "取消置顶" : "置顶此机",
        icon: isPinned ? "pin-off" : "pin",
        act: () => changePrefs((pr) => togglePinMachine(pr, mKey)),
      }] : []),
      {
        label: "仅展开此机（折叠其他）",
        icon: "chevron-down",
        act: () => sendFoldCmd("only", { machine: mName }),
      },
      { label: "新建 Space…", icon: "plus", rule: true, act: () => openTargetDialog({ kind: "space", machine: mName }) },
      {
        label: "新建 Folder…",
        icon: "folder-plus",
        act: () => openTargetDialog({ kind: "folder", machine: mName }),
      },
    ];
    if (!isLocal) {
      items.push({ section: "分组管理", rule: true });
      for (const g of existingCustomGroups) {
        if (cg && typeof cg === "object" && cg.groupId === g.groupId) continue;
        items.push({
          key: `move-cg-${g.groupId}`,
          label: `移入「${names.hidden() ? names.machine(g.label) : g.label}」`,
          icon: "folder",
          many: true,
          act: () => changePrefs((pr) => setMachineCustomGroup(pr, mKey, { groupId: g.groupId, name: g.label })),
        });
      }
      items.push({
        label: "移入新分组…",
        icon: "folder-plus",
        act: () => naming({ title: "新建设备分组", placeholder: "分组名称", assignGroup: true, machineKey: mKey }),
      });
      if (tg.inGroup || (cg && typeof cg === "object")) {
        items.push({
          label: "从分组独立显示",
          icon: "minus",
          act: () => changePrefs((pr) => setMachineCustomGroup(pr, mKey, UNGROUPED_SENTINEL)),
        });
      }
      if (cg) {
        items.push({
          label: "恢复自动宿主分组",
          icon: "server",
          act: () => changePrefs((pr) => setMachineCustomGroup(pr, mKey, null)),
        });
      }
      const machineObj = tg.machineObj ?? null;
      const currentSession = String(machineObj?.session ?? "").trim();
      const machineMeta = mName ? (normalizeMachineMetaMap(shared(MACHINE_META_KEY))[mName] ?? null) : null;
      const peerRisk = classifySharedDefaultRisk(
        machineMeta ?? machineObj,
        machineMeta?.peerProbeOk ? { ok: true, peerCount: machineMeta.peerCount, peers: machineMeta.peers } : null,
      );
      const mutedStore = normalizeMutedStore(shared(MUTED_AGENTS_KEY));
      const isMuted = Boolean(mName && isMachineMuted(mutedStore, mName));
      if (machineObj?.target) {
        items.push({
          label: "专属 Session 隔离…",
          icon: "layers",
          hint: currentSession ? `@${currentSession}` : (peerRisk.isMultiPeer ? `共享·${peerRisk.peerCount}人` : "default"),
          rule: true,
          act: () => setShared(OPEN_ISOLATION_KEY, { machine: machineObj.name, at: Date.now() }),
        });
      }
      if (mName) {
        items.push({
          label: isMuted ? "在 Agents 中取消静音此机" : "在 Agents 中静音此机",
          icon: isMuted ? "check" : "minus",
          rule: !machineObj?.target,
          act: () => {
            const next = toggleMutedMachine(normalizeMutedStore(shared(MUTED_AGENTS_KEY)), mName);
            setShared(MUTED_AGENTS_KEY, next);
          },
        });
      }
    }
    items.push({ label: "管理 Machines…", icon: "settings", rule: true, act: () => run("app.settings", { section: "machines" }) });
    return items;
  }
  if (p.menu === "host-group") {
    const prefs = normalizePrefs(shared(PREFS_KEY));
    const flat = prefs.groupMode === "flat";
    return [
      {
        label: "重命名分组…",
        icon: "square-pen",
        act: () => naming({ title: "重命名设备分组", placeholder: "分组名称", renameGroup: tg.groupId, value: tg.rawLabel || "" }),
      },
      {
        label: "展开组内全部机器",
        icon: "chevron-down",
        act: () => sendFoldCmd("unfold-members", { members: tg.memberNames ?? [], groupId: tg.groupId }),
      },
      {
        label: "折叠组内全部机器",
        icon: "chevron-right",
        act: () => sendFoldCmd("fold-members", { members: tg.memberNames ?? [], groupId: tg.groupId }),
      },
      {
        label: flat ? "恢复按宿主机自动分组" : "切换为平铺列表",
        icon: "layers",
        rule: true,
        act: () => changePrefs((pr) => ({ ...pr, groupMode: flat ? "auto" : "flat" })),
      },
      { label: "管理 Machines…", icon: "settings", rule: true, act: () => run("app.settings", { section: "machines" }) },
    ];
  }
  const prefs = normalizePrefs(shared(PREFS_KEY));
  const activeMachine = spaces().find((s) => s.active)?.machine ?? null;
  const on = resolveCreationMachine({
    explicitMachine: tg.machine !== undefined ? tg.machine : undefined,
    focusedMachine: prefs.focusedMachine,
    activeSpaceMachine: activeMachine,
  });
  const flat = prefs.groupMode === "flat";
  return [
    { label: "New folder…", icon: "folder-plus", hint: on ? (names.machine(on) ?? "") : "This computer", act: () => openTargetDialog({ kind: "folder", machine: on }) },
    { label: "New space…", icon: "plus", hint: shortcut("space.new"), act: () => openTargetDialog({ kind: "space", machine: on }) },
    ...(prefs.focusedMachine ? [{
      label: "退出单机聚焦",
      icon: "layers",
      rule: true,
      act: () => changePrefs((pr) => setFocusedMachine(pr, null)),
    }] : []),
    {
      label: flat ? "按宿主机自动分组" : "切换为平铺显示",
      icon: "layers",
      rule: !prefs.focusedMachine,
      act: () => changePrefs((pr) => ({ ...pr, groupMode: flat ? "auto" : "flat" })),
    },
    { label: "折叠全部设备", icon: "chevron-right", act: () => sendFoldCmd("all") },
    { label: "展开全部设备", icon: "chevron-down", act: () => sendFoldCmd("none") },
    { label: "Add machine…", icon: "server", rule: true, act: () => run("mod.open", { name: "machine-add-isolated" }) },
    { label: "Manage machines…", icon: "settings", act: () => run("app.settings", { section: "machines" }) },
  ];
}

export default class Menu {
  init(cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.scroll = ScrollHandle.new();
    const p = props();
    // Kept from here: a later props() may answer for another copy.
    this.space = p?.target?.id;
    this.overlay = p?.overlay;
    if (this.overlay) enterOverlay(this.overlay, shared, setShared);
    const lookup = p?.menuId === lastMenu && adminerLookup;
    if (lookup) cx.spawn(async cx => {
      this.adminer = new Map(await lookup);
      cx.notify();
    });
    const asked = p?.menuId === lastMenu && portLookup;
    if (asked) cx.spawn(async (cx) => {
      this.ports = await asked;
      cx.notify();
    });
    if (p?.menu === "space" && p.target?.open && !p.target.on) cx.spawn(async (cx) => {
      this.apps = await external.load(p.target.on);
      cx.notify();
    });
  }

  close() {
    if (this.overlay) leaveOverlay(this.overlay, shared, setShared);
  }

  // The space's new color, in shared `space.colors` (the key sheet-side reads too); the sidebar
  // draws it at once, and keeps it when it hands out colors.
  chooseColor(token) {
    const id = this.space;
    if (spaces().some((s) => s.id === id)) setShared("space.colors", { ...(shared("space.colors") ?? {}), [id]: token });
    closeOverlay(this.overlay);
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const list = rows(p, this.apps, this.adminer, this.ports);
    const choices = list.filter((r) => r.act);
    const at = Math.max(0, choices.findIndex(r => (r.key ?? r.label) === this.selected));
    const open = this.colors === true && list.some((r) => r.colors);
    const swatch = open ? this.swatch ?? -1 : -1; // the swatch chosen with Left and Right, -1: none
    const choose = (r, cx) => {
      if (r.colors) {
        // Opens or closes the swatches, and keeps the menu.
        this.selected = r.key;
        this.colors = !open;
        this.swatch = -1;
        return;
      }
      closeOverlay(p.overlay);
      r.act(cx);
    };
    // Sheet-side's swatches: a 16 px square of each color, the space's own checked.
    const swatches = () => {
      const current = (shared("space.colors") ?? {})[p.target?.id] ?? DEFAULT_COLOR;
      const letters = lettersOn();
      return h_flex().h(SWATCHES).flex_none().px(6).gap(3).items_center().children(PALETTE.map(([token, name], j) =>
        h_flex().id(`swatch-${token}`).size(28).flex_none().items_center().justify_center().rounded(5)
          .tooltip(name).cursor_pointer().hover((s) => s.bg(t.hover))
          .when(j === swatch, (el) => el.bg(t.selected))
          .on_click(() => this.chooseColor(token))
          .child(h_flex().size(16).items_center().justify_center().rounded(4).bg(markFill(t, token, letters))
            .when(token === current, (el) => el.child(svg(icon("check")).size(11).text_color(t.chrome))))));
    };
    const draw = (r, i) =>
      v_flex()
        .flex_none()
        .when(Boolean(r.rule), (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
        .child(r.section
          ? div().px(8).pt(3).pb(4).text_size(11).text_color(t.dim).child(r.section)
          : h_flex()
            .id(`mi-${i}`)
            .h(ROW)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .justify_between()
            .text_color(r.danger ? (t.blocked ?? t.ansi1 ?? t.foreground) : t.foreground)
            .when(choices[at] === r, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { choose(r, cx); if (r.colors) cx.notify(); })
            .child(svg(icon(r.icon)).size(14).flex_none().text_color(r.danger ? (t.blocked ?? t.ansi1 ?? t.muted) : t.muted))
            .child(div().flex_1().min_w(0).truncate().child(r.label))
            .when(!r.colors, (el) => el.child(div().max_w(112).truncate().text_size(11).text_color(t.dim).child(r.hint ?? "")))
            .when(Boolean(r.colors), (el) => el.child(svg(icon(`chevron-${open ? "down" : "right"}`)).size(11).flex_none().text_color(t.dim))))
        .when(Boolean(r.colors) && open, (el) => el.child(swatches()));
    // Keep the root content-sized. Usually only the folder list needs to scroll. Several
    // projects with services can fill the menu on their own, so scroll all rows together then.
    const first = list.findIndex((r) => r.many);
    const many = list.filter((r) => r.many);
    const tall = list.reduce((h, r) => h + (r.rule ? 9 : 0) + (r.section ? 24 : ROW) + (r.colors && open ? SWATCHES : 0), 10);
    const long = tall - Math.max(0, many.length - MANY) * ROW > MAX_HEIGHT;
    let parts;
    if (long) {
      parts = [v_flex().relative().w_full().child(v_flex().id("mi-scroll").h(MAX_HEIGHT - 10).track_scroll(this.scroll).overflow_y_scroll().children(list.map(draw))).child(scrollLane("mi-scroll"))];
    } else if (many.length > MANY) {
      parts = [
        ...list.slice(0, first).map(draw),
        v_flex().relative().w_full().flex_none().child(v_flex().id("mi-scroll").flex_none().h(MANY * ROW).track_scroll(this.scroll).overflow_y_scroll().children(many.map((r, j) => draw(r, first + j)))).child(scrollLane("mi-scroll")),
        ...list.slice(first + many.length).map((r, j) => draw(r, first + many.length + j)),
      ];
    } else {
      parts = list.map(draw);
    }
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .rounded(10)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if ((e.key === "down" || e.key === "up") && choices.length > 0) {
          const next = choices[(at + (e.key === "down" ? 1 : -1) + choices.length) % choices.length];
          this.selected = next?.key ?? next?.label;
          this.swatch = -1;
          if (long) this.scroll.scroll_to_item(list.indexOf(next));
          else if (next?.many && many.length > MANY) this.scroll.scroll_to_item(many.indexOf(next));
        } else if (open && (e.key === "left" || e.key === "right")) {
          // Through the swatches, from either end (as sheet-side).
          const n = PALETTE.length, right = e.key === "right";
          this.swatch = swatch < 0 ? (right ? 0 : n - 1) : (swatch + (right ? 1 : n - 1)) % n;
        } else if (e.key === "enter") {
          if (swatch >= 0) this.chooseColor(PALETTE[swatch][0]);
          else if (choices[at]) choose(choices[at], cx);
        } else if (e.key === "escape") {
          // The swatches close first, then the menu.
          if (open) { this.colors = false; this.swatch = -1; }
          else closeOverlay(p.overlay);
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(parts);
  }
}
