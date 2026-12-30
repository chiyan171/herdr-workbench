// Modified from Herdr's `sheet-tabs` mod (version 0.1.19, Apache-2.0): see NOTICE at the repository root.
// Changes marked "names:" include tab aliases, the Power Tools toolbar controls and the tab drag's feedback.

import { View, div, svg, image } from "gpui-kit";
import { Button, h_flex, ScrollHandle } from "gpui-base";
// names: appHome, readTextFile, focused, nextCommand and notify serve the Editor button and the key commands.
import { appHome, exec, focused, hc, home, nextCommand, notify, spaces, panes, terminals, checking, run, openOverlay, theme, window, shared, setShared, layout, settings } from "herdr";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "./sidebar.js";
// names: made-up tab names while shared `names.hidden` is on.
import { draftState } from "./agent-draft.js";
import { findNodeBin } from "./platform-runtime.js";
import { findToolBin } from "./tool-bin.js";
import { isConfirmedShell } from "./agent-state.js";
import * as alias from "./alias.js";
import * as tabTools from "./tab-tools.js";
import { scrollLane } from "./scroll-lane.js";
import { openOverlayAfterWebViewHide, prewarmWebViewBackdrop } from "./overlay-gate.js";
import { OPEN_OVERLAYS_KEY } from "./overlay-guard.js";
import { activeOverlayIds, hasOpenDialog } from "./web-panel-guard.js";
import * as dock from "./dock-core.js";


// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^(?:π\s*-\s*|\[ [!.] \] )/, "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const TAB_HEIGHT = 35;

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// Black or white text, whichever reads better on a program's background.
function inkOn(hex) {
  const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map(i => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map(i => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

function shownPanel(panel, body) {
  return panel && !panel.hidden ? body?.active ?? null : null;
}

// Why a tab or pane is asked about before it closes with its agent.
const CLOSE_WHY = {
  busy: "正在执行任务或等你回复，关闭会中断它，没发送的内容也会丢失",
  draft: "的输入框里还有没发送的内容，关闭后会丢失",
  unread: "的屏幕没能读到，无法确认输入框里有没有没发送的内容",
};
// The same in a list of tabs, a line for each.
const CLOSE_WHY_SHORT = { busy: "Agent 正在执行任务或等你回复", draft: "输入框里有没发送的内容", unread: "Agent 的屏幕没能读到" };
const CLOSE_NAMES = 6;

// names: icon-only top-right workspace inspector slot width (28px button + 3px gap).
const TOOL_ICON_WIDTH = 31;
// names: how far (px at zoom 1) the pointer moves with a tab held before it is a drag, so a plain
// click draws nothing new; and how a dragged tab and the place it would land look.
const DRAG_FROM = 4;
const DRAG_DIM = 0.4;

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    // names: the tab held, for the drag's feedback: { id, x, y } where it was pressed (window px);
    // `moving` once the pointer left that spot; `gap`, where it would land (0: before the first
    // tab, the tab count: after the last; null: nowhere, a release there moves nothing); `pane`,
    // the pane that had the keyboard, given it back at the end. `keys` holds the keyboard while it
    // moves, for Escape: the row itself never does, or a click on it would take it from the pane.
    this.drag = null;
    this.keys = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    this.dock = null;
    this._dockPersistToken = null;
    this.lastReturnTab = new Map();
    this.pendingTools = new Map();
    this._safeCloseQueue = [];
    this._safeCloseKeys = new Set(); // what is asked for and not done yet (closeKey), so that it is not asked for twice
    this._closeConfirm = null; // the overlay of the last question
    this._safeClosing = false;
    this._lastPlaceholderToastAt = 0;
    this._safeCloseDrainScheduled = false;
    // names: Hide Names can also be installed without File Editor.
    if (!checking()) {
      cx.timer.every(120, (cx) => this.drainSharedSafeClose(cx));
      cx.spawn(async cx => {
        for (;;) {
          const command = await nextCommand();
          try {
            if (command === "close-tab") {
              const target = hasOpenDialog(shared(OPEN_OVERLAYS_KEY)) ? null : tabTools.closeTarget(spaces(), panes(), focused());
              if (target) this.enqueueSafeClose(target, cx);
            } else if (command === "close-pane") {
              const paneId = focused()?.pane ?? "";
              if (paneId && !hasOpenDialog(shared(OPEN_OVERLAYS_KEY))) this.enqueueSafeClose({ kind: "pane", paneId }, cx);
            } else if (command === "toggle-dock") {
              this.toggleRightDock(cx);
            } else if (command === "toggle-files") {
              this.togglePanel("files", cx);
            } else if (command === "toggle-git") {
              this.togglePanel("git", cx);
            } else if (command === "toggle-git-tab" || command === "open-git-tab") {
              this.openToolTab("git", command === "open-git-tab" ? "open" : "toggle", cx);
            } else if (command === "toggle-sessions") {
              this.togglePanel("sessions", cx);
            } else if (command === "toggle-sidebar-sessions") {
              this.toggleSidebarPanel("sessions", cx);
            } else if (command === "toggle-sessions-tab" || command === "open-sessions-tab") {
              this.openToolTab("sessions", command === "open-sessions-tab" ? "open" : "toggle", cx);
            } else if (command === "toggle-prompts") {
              this.togglePanel("prompts", cx);
            } else if (command === "toggle-sidebar-prompts") {
              this.toggleSidebarPanel("prompts", cx);
            } else if (command === "toggle-prompts-tab" || command === "open-prompts-tab") {
              this.openToolTab("prompts", command === "open-prompts-tab" ? "open" : "toggle", cx);
            } else if (command === "toggle-scheduler") {
              this.togglePanel("scheduler", cx);
            } else if (command === "toggle-sidebar-scheduler") {
              this.toggleSidebarPanel("scheduler", cx);
            } else if (command === "toggle-scheduler-tab" || command === "open-scheduler-tab") {
              this.openToolTab("scheduler", command === "open-scheduler-tab" ? "open" : "toggle", cx);
            } else if (command === "toggle-browser") {
              this.togglePanel("browser", cx);
            } else if (command === "toggle-browser-tab" || command === "open-browser-tab") {
              this.openToolTab("browser", command === "open-browser-tab" ? "open" : "toggle", cx);
            } else if (command === "dock-git" || command === "dock-sessions" || command === "dock-prompts" || command === "dock-scheduler" || command === "dock-browser") {
              this.dockToolToSidebar(command.slice(5), cx);
            } else if (command === "show-search") {
              const root = layout(), panel = findNode(root, "panel"), body = findNode(panel, "panel-body");
              if (shownPanel(panel, body) !== "search") this.togglePanel("search", cx, true);
            } else if (command === "show-files") {
              this.openDockPanel("files", cx);
            } else if (command === "dock-files") {
              this.dockToolToSidebar("editor", cx);
            } else if (command === "open-files-wide") {
              const sp = spaces().find(p => p.active);
              if (sp) {
                const curW = shared("file-editor.wideTree");
                setShared("file-editor.wideTree", { ...(curW && typeof curW === "object" ? curW : {}), [sp.id]: true });
                const root = layout(), panel = findNode(root, "panel"), body = findNode(panel, "panel-body");
                if (shownPanel(panel, body)) this.hidePanelForWide(cx);
                if (findNode(root, "wide-files-panel")) {
                  run("layout.select", { stack: "wide-files-body", child: "wide-files" });
                  run("layout.show", { id: "wide-files-panel" });
                }
              }
              this.openToolTab("editor", "open", cx);
            } else if (command === "toggle-editor" || command === "open-editor") {
              this.openToolTab("editor", command === "open-editor" ? "open" : "toggle", cx);
            } else {
              const tell = tabTools.parseTell(command);
              if (tell) this.tellPanel(tell, cx);
            }
          } catch {}
        }
      });
    }
  }

  drainSharedSafeClose(cx) {
    const req = shared(tabTools.SAFE_CLOSE_KEY);
    if (!req || typeof req !== "object") return;
    setShared(tabTools.SAFE_CLOSE_KEY, null);
    this.enqueueSafeClose(req, cx);
  }

  // One request to close: `{ items: [{ kind, tabId, paneId, force }], anchorTabId }`, or one such item by itself.
  enqueueSafeClose(req, cx) {
    const items = [];
    for (const item of Array.isArray(req.items) ? req.items : [req]) {
      if (!item || typeof item !== "object") continue;
      const kind = item.kind === "pane" ? "pane" : "tab";
      const tabId = typeof item.tabId === "string" ? item.tabId : "";
      const paneId = typeof item.paneId === "string" ? item.paneId : "";
      if (kind === "pane" ? !paneId : !tabId) continue;
      const it = { kind, tabId, paneId, force: item.force === true }, key = tabTools.closeKey(it);
      if (this._safeCloseKeys.has(key)) continue;
      this._safeCloseKeys.add(key);
      items.push(it);
    }
    if (!items.length) return;
    this._safeCloseQueue.push({ items, anchorTabId: typeof req.anchorTabId === "string" ? req.anchorTabId : "" });
    if (!this._safeClosing) cx.spawn((cx2) => this.drainSafeCloseQueue(cx2));
  }

  // For each of these why it must not close unasked, or null: an agent in it is busy or holds unsent text, or the editor in it has unsaved files.
  protect(decs, cx) {
    const typed = { exec, home: home(), appHome: appHome(), platform: window()?.platform, findNodeBin, findToolBin };
    return Promise.all(decs.map(async (dec) => {
      const inIt = panes().filter((p) => (dec.kind === "pane" ? p.pane === dec.paneId : p.tab === dec.tabId));
      const held = inIt.filter((p) => p.terminal && (p.status || p.program?.agent)
        && !isConfirmedShell(terminals().find((t) => t.address === p.terminal)));
      const why = await Promise.all(held.map((p) => (p.status === "working" || p.status === "blocked"
        ? "busy" : draftState(hc, p.terminal, (ms) => cx.sleep(ms), undefined, typed))));
      const said = Object.keys(CLOSE_WHY).filter((k) => why.includes(k));
      // By the tab: a mod's pane that is not drawn may be missing in panes().
      const files = dec.kind !== "pane" || inIt[0]?.mod === "file-editor" ? shared("file-editor.unsaved")?.[dec.tabId] : null;
      return said.length || files?.count > 0 ? { held, why, said, lead: held[why.indexOf(said[0])] ?? inIt[0], lost: files?.lost ?? 0, kept: (files?.count ?? 0) - (files?.lost ?? 0) } : null;
    }));
  }

  // Is our question still open? Known by its overlay, so that another one of the same mod does not count.
  asking() {
    return this._closeConfirm !== null && activeOverlayIds(shared(OPEN_OVERLAYS_KEY)).includes(String(this._closeConfirm));
  }

  async askClose({ decs, held, request, rest }, cx) {
    const nameOf = ({ dec, why }) => {
      const tab = spaces().flatMap((s) => s.tabs ?? []).find((x) => x.id === dec.tabId) ?? { name: "" }, name = label(tab, why.lead);
      return shared("names.hidden") === true ? alias.label(name, why.lead?.program?.name) : name;
    };
    let confirm, height;
    if (decs.length === 1) {
      const [{ dec, why }] = held;
      const files = [
        why.kept && `${why.kept} 个文件有没保存的改动，草稿会保留，在这个 Space 重新打开 Files 时恢复`,
        why.lost && `${why.lost} 个文件有没保存的改动，草稿无法恢复，关闭后会丢失`,
      ].filter(Boolean);
      confirm = {
        title: `关闭${dec.kind === "pane" ? "窗格" : "标签页"}「${nameOf(held[0])}」？`,
        detail: (why.said.length ? `${why.said.map((k) => `${why.held.length > 1 ? `${why.why.filter((w) => w === k).length} 个 ` : ""}Agent ${CLOSE_WHY[k]}`).join("；")}。对话之后可从历史恢复。` : "")
          + files.map((x) => `${x}。`).join(""),
        button: "关闭",
      };
      height = 170 + 24 * (why.said.length + files.length);
    } else {
      const what = decs.every((d) => d.kind === "pane") ? "窗格" : "标签页";
      const lines = [
        `其中 ${held.length} 个关闭后会中断任务或丢下没保存的内容：`,
        ...held.slice(0, CLOSE_NAMES).map((x) => {
          const name = nameOf(x), { said, kept, lost } = x.why;
          return `「${[...name].length > 24 ? `${[...name].slice(0, 24).join("")}…` : name}」${[...said.map((k) => CLOSE_WHY_SHORT[k]), kept && `${kept} 个文件没保存，草稿会保留`, lost && `${lost} 个文件没保存，关闭后会丢失`].filter(Boolean).join("；")}`;
        }),
        held.length > CLOSE_NAMES && `还有 ${held.length - CLOSE_NAMES} 个`,
        held.some((x) => x.why.said.length) && "Agent 的对话之后可从历史恢复。",
        held.some((x) => x.why.kept) && "保留的草稿在这个 Space 重新打开 Files 时恢复。",
      ].filter(Boolean);
      confirm = {
        title: `关闭 ${decs.length} 个${what}？`,
        detail: lines.join("\n"),
        button: "全部关闭",
        ...(rest.items.length ? { altButton: `只关闭其余 ${rest.items.length} 个`, altRequest: rest } : {}),
      };
      height = 130 + 22 * lines.reduce((n, line) => n + Math.ceil(line.length / 30), 0); // 30 wide letters fit into a line
    }
    const show = openOverlay;
    this._closeConfirm = null;
    openOverlayAfterWebViewHide({ mod: "spaces-sidebar", kind: "dialog", width: 440, height, props: { confirm: { key: tabTools.SAFE_CLOSE_KEY, danger: true, request, ...confirm } } },
      { cx, shared, setShared, openOverlay: (spec) => (this._closeConfirm = show(spec) ?? null), uiZoom: Number(settings()?.zoom) || 1 });
    for (let i = 0; i < 20 && !this.asking(); i++) await cx.sleep(30); // until then a key would ask for the same again
  }

  async drainSafeCloseQueue(cx) {
    if (this._safeClosing) return;
    this._safeClosing = true;
    try {
      await tabTools.processSafeCloseQueue(this._safeCloseQueue, {
        getSpaces: () => spaces(),
        getPanes: () => panes(),
        getTerminals: () => terminals(),
        runAction: (cmd, args) => run(cmd, args),
        sleep: (ms) => cx.sleep(ms),
        decide: tabTools.decideSafeClose,
        protect: (decs) => this.protect(decs, cx),
        ask: (question) => this.askClose(question, cx),
        asking: () => this.asking(),
        onDone: (items) => { for (const item of items) this._safeCloseKeys.delete(tabTools.closeKey(item)); },
        onKeepPlaceholder: (dec) => {
          const now = Date.now();
          if (now - this._lastPlaceholderToastAt > 2500) {
            this._lastPlaceholderToastAt = now;
            notify({
              title: "已保留占位终端以维持 Space",
              body: dec.spaceName
                ? `如需移除「${dec.spaceName}」，请在左侧 Space 右键选择 Close`
                : "如需移除 Space，请在左侧 Space 右键选择 Close",
              level: "info",
              timeout: 3000,
            });
          }
        },
        onBeforeClose: (dec) => this.forgetTab(dec.tabId),
        onAfterReplace: () => {
          cx.notify();
        },
      });
    } finally {
      this._safeClosing = false;
      if (this._safeCloseQueue.length > 0) cx.spawn((cx2) => this.drainSafeCloseQueue(cx2)); // came as the last one ended
    }
  }

  // A tab closes: no module is said to be in it any more, and the tree beside it goes with it, but not the one beside another tab.
  forgetTab(tabId) {
    const map = shared("herdr.toolTabs");
    if (map && typeof map === "object" && Object.values(map).includes(tabId)) {
      setShared("herdr.toolTabs", Object.fromEntries(Object.entries(map).filter(([, id]) => id !== tabId)));
    }
    const isShown = spaces().find((s) => s.active)?.tabs?.find((x) => x.active)?.id === tabId;
    if (isShown && findNode(layout(), "wide-files-panel")) run("layout.hide", { id: "wide-files-panel" });
  }

  openToolTab(kind, command, cx) {
    const space = spaces().find(p => p.active);
    if (!space) return;
    const allPanes = panes(), panesByTab = tabTools.indexPanesByTab(allPanes);
    const selectedTabId = (space.tabs ?? []).find(t => t.active)?.id ?? focused()?.tab ?? null;
    const pendingKey = `${space.id}\n${kind}`;
    const dec = tabTools.decideToolAction({
      kind, space, selectedTabId, panesByTab, allPanes, focus: focused(),
      fileTabs: shared("herdr.fileTabs"), toolTabs: shared("herdr.toolTabs"),
      lastReturnTab: this.lastReturnTab.get(space.id) ?? null,
      command, now: Date.now(), pendingCreate: this.pendingTools.get(pendingKey) ?? null,
    });
    if (dec.action === "select" || dec.action === "create" || dec.action === "focus") {
      const root = layout(), panel = findNode(root, "panel"), body = findNode(panel, "panel-body");
      // Wide workspace takes the whole sheet: hide the dock for now without changing its
      // persistent open/active state, so returning to a terminal restores the same sidebar.
      if (shownPanel(panel, body)) this.hidePanelForWide(cx);
      if (kind !== "editor" && findNode(root, "wide-files-panel")) {
        run("layout.hide", { id: "wide-files-panel" });
      }
    }
    if (dec.action === "select" || dec.action === "return") run("tab.select", { id: dec.tabId });
    else if (dec.action === "close-wide") {
      this.closeWideTab(space, dec.tabId, dec.backTabId ?? null, cx);
    } else if (dec.action === "focus") {
      const pane = (panesByTab.get(dec.tabId) ?? []).find(p => p.mod === tabTools.TOOL_SPEC[kind].mod);
      if (pane) run("pane.focus", { pane: pane.pane });
      else run("tab.select", { id: dec.tabId });
    } else if (dec.action === "create") {
      if (kind === "editor") { // said to all that open a file, and heard from them: one Files tab a space
        const pending = `herdr.pendingFilesWorkspace.${space.id}`;
        if (Date.now() - (shared(pending) ?? 0) < 1500) return;
        setShared(pending, Date.now());
      }
      this.pendingTools.set(pendingKey, { space: space.id, kind, key: dec.key, name: dec.name, before: dec.before, at: Date.now() });
      run("tab.new", { name: dec.name, space: space.id, mod: dec.mod, props: dec.props });
    }
  }

  closeWideTab(space, wideTabId, backTabId, cx) {
    if (!space || !wideTabId) return;
    this.forgetTab(wideTabId);
    if (backTabId && (space.tabs ?? []).length > 1) {
      run("tab.select", { id: backTabId });
      run("tab.close", { id: wideTabId });
      return;
    }
    if ((space.tabs ?? []).length <= 1) {
      if (!this._closingWideTabs) this._closingWideTabs = new Set();
      if (this._closingWideTabs.has(wideTabId)) return;
      this._closingWideTabs.add(wideTabId);
      cx.spawn(async (cx2) => {
        try {
          await this.closeAfterNew(space, wideTabId, cx2);
          cx2.notify();
        } finally {
          this._closingWideTabs.delete(wideTabId);
        }
      });
      return;
    }
    run("tab.close", { id: wideTabId });
  }

  // Closes a tab once a new terminal is there: a space goes with its last tab. Without one the tab stays.
  async closeAfterNew(space, tabId, cx) {
    const before = new Set(space.tabs.map(t => t.id));
    run("tab.new", { space: space.id });
    for (let i = 0; i < 80; i++) {
      await cx.sleep(60);
      if (!spaces().find(p => p.id === space.id)?.tabs?.some(t => !before.has(t.id))) continue;
      run("tab.close", { id: tabId });
      return;
    }
  }

  dockToolToSidebar(kind, cx) {
    const panelSlot = tabTools.WIDE_KIND_TO_PANEL[kind];
    const space = spaces().find(p => p.active);
    if (!panelSlot || !space) return;
    if (kind === "editor") {
      const curW = shared("file-editor.wideTree");
      setShared("file-editor.wideTree", { ...(curW && typeof curW === "object" ? curW : {}), [space.id]: false });
      if (findNode(layout(), "wide-files-panel")) run("layout.hide", { id: "wide-files-panel" });
    }
    const allPanes = panes(), panesByTab = tabTools.indexPanesByTab(allPanes);
    const selectedTabId = (space.tabs ?? []).find(t => t.active)?.id ?? focused()?.tab ?? null;
    const wideTabId = tabTools.findToolTab(kind, space, panesByTab, shared("herdr.fileTabs"), shared("herdr.toolTabs"));
    this._dockingUntil = Date.now() + 800;
    if (wideTabId) {
      const back = tabTools.findWorkingTab({ space, excludeId: wideTabId, lastReturnTab: this.lastReturnTab.get(space.id), panesByTab, fileTabs: shared("herdr.fileTabs"), toolTabs: shared("herdr.toolTabs") });
      // The dock can't show beside another module's tab either.
      if (!back) {
        cx.spawn(async (cx) => {
          await this.closeAfterNew(space, wideTabId, cx);
          this.openDockPanel(panelSlot, cx);
          cx.notify();
        });
        return;
      }
      if (selectedTabId === wideTabId) run("tab.select", { id: back });
      run("tab.close", { id: wideTabId });
    }
    this.openDockPanel(panelSlot, cx);
  }

  // Sidebar-first entry points (global nav 会话 / Prompt / 定时): open the persistent right dock.
  // If that module exists as a wide tab, dock it back instead of leaving two copies visible; a
  // second click on the active dock module closes the dock explicitly.
  toggleSidebarPanel(kind, cx) {
    const panelSlot = tabTools.WIDE_KIND_TO_PANEL[kind];
    const space = spaces().find(p => p.active);
    if (!panelSlot || !space) return;
    const root = layout(), panel = findNode(root, "panel"), body = findNode(panel, "panel-body");
    if (!body) return;
    if (shownPanel(panel, body) === panelSlot) {
      this.closeDockPanel(panelSlot, cx);
      return;
    }
    const panesByTab = tabTools.indexPanesByTab(panes());
    const fileTabs = shared("herdr.fileTabs"), toolTabs = shared("herdr.toolTabs");
    const wideTabId = tabTools.findToolTab(kind, space, panesByTab, fileTabs, toolTabs);
    if (wideTabId) {
      this.dockToolToSidebar(kind, cx);
      return;
    }
    // No wide copy for this tool: use the same shared sidebar state machine as toolbar buttons,
    // including leaving another active wide module cleanly before showing this dock.
    this.togglePanel(panelSlot, cx);
  }

  // names: the title-bar dock button and ⌘⌥B. Shown → hide it, keeping its module. Hidden (closed,
  // or covered by a wide tool tab) → show the module last hidden, by the same sidebar-first path
  // as 会话 / Prompt / 定时: a wide copy of that module docks back, another wide tab is left.
  toggleRightDock(cx) {
    const root = layout(), panel = findNode(root, "panel"), body = findNode(panel, "panel-body");
    if (!body) return;
    const shown = shownPanel(panel, body);
    if (shown) { this.closeDockPanel(shown, cx); return; }
    const next = dock.toggleDockVisibility(this.dock ?? shared(dock.DOCK_KEY), { visible: false, enabled: dock.layoutSlots(body) });
    if (!next.open || !next.active) return;
    const kind = tabTools.PANEL_TO_WIDE_KIND[next.active];
    if (kind) this.toggleSidebarPanel(kind, cx);
    else this.togglePanel(next.active, cx);
  }

  // names: see `tabTools.parseTell`.
  tellPanel({ kind, command }, cx) {
    const root = layout(), panel = findNode(root, "panel"), body = findNode(panel, "panel-body");
    const space = spaces().find(p => p.active);
    const selected = (space?.tabs ?? []).find(t => t.active)?.id ?? null;
    const wide = tabTools.findActiveWideKind(space, selected, tabTools.indexPanesByTab(panes()), shared("herdr.fileTabs"), shared("herdr.toolTabs"));
    if (wide?.kind !== kind && shownPanel(panel, body) !== tabTools.WIDE_KIND_TO_PANEL[kind]) this.togglePanel(kind, cx);
    run(command);
  }

  // names: the toolbar and the Git shortcut use the same panel switch. Search opens
  // through `project-search`, which takes the keyboard (`asked`: it is the one asking); Git is
  // the Changes slot's `git-panel`.
  togglePanel(id, cx, asked = false) {
    const root = layout(), panel = findNode(root, "panel"), body = findNode(panel, "panel-body");
    if (!body) return;
    if (id === "git") {
      if (findNode(body, "changes")?.content?.mod !== "git-panel") return;
      id = "changes";
    }
    const slot = dock.normalizeSlot(id);
    if (!slot) return;
    const activePanel = shownPanel(panel, body);
    // Explicit close wins for the visible dock module: never jump to a stale/background wide
    // copy just because the same module still has one open elsewhere in this Space.
    if (activePanel === slot) {
      this.closeDockPanel(slot, cx);
      return;
    }
    const space = spaces().find(p => p.active);
    const allPanes = panes(), panesByTab = tabTools.indexPanesByTab(allPanes);
    const selectedTabId = (space?.tabs ?? []).find(t => t.active)?.id ?? focused()?.tab ?? null;
    const dec = tabTools.decidePanelAction({
      panelId: slot === "changes" && id === "git" ? "git" : slot,
      activePanel,
      space,
      selectedTabId,
      panesByTab,
      fileTabs: shared("herdr.fileTabs"),
      toolTabs: shared("herdr.toolTabs"),
      lastReturnTab: space ? (this.lastReturnTab.get(space.id) ?? null) : null,
    });
    if (dec.hideWideFiles && findNode(root, "wide-files-panel")) {
      run("layout.hide", { id: "wide-files-panel" });
    }
    if (dec.closePanel) this.hidePanelForWide(cx);
    if (dec.action === "select" || dec.action === "return") {
      run("tab.select", { id: dec.tabId });
    } else if (dec.action === "close-wide") {
      this.closeWideTab(space, dec.tabId, dec.backTabId ?? null, cx);
    } else if (dec.action === "leave-wide-and-show-panel") {
      // 3A Strict 5-module mutex: exit the active wide module cleanly back to working terminal, then open target sidebar.
      this._dockingUntil = Date.now() + 800;
      if (dec.backTabId) run("tab.select", { id: dec.backTabId });
      else run("tab.new", { space: space.id }); // only modules have a tab here, and those cover the dock
      this.openDockPanel(dec.panelId, cx);
      if (dec.panelId === "search" && !asked) run("project-search.open");
    } else if (dec.action === "focus") {
      const pane = (panesByTab.get(dec.tabId) ?? [])[0];
      if (pane) run("pane.focus", { pane: pane.pane });
    } else if (dec.action === "hide-panel") {
      this.closeDockPanel(slot, cx);
    } else if (dec.action === "search") {
      this.openDockPanel("search", cx);
      if (!asked) run("project-search.open");
    } else if (dec.action === "show-panel") {
      this.openDockPanel(dec.panelId, cx);
    }
  }

  // --- Persistent right dock state (shared across scopes, tabs and devices) ---------------

  ensureDock(panel, body, enabled, cx) {
    let st = this.dock;
    if (!st) {
      const raw = shared(dock.DOCK_KEY);
      if (raw && typeof raw === "object" && raw.v === dock.DOCK_SCHEMA_VERSION) {
        st = dock.normalizeDockState(raw, { width: panel?.size?.px || dock.DOCK_DEFAULT_WIDTH });
      } else {
        st = dock.initialDockState({
          visibleSlot: shownPanel(panel, body),
          width: panel?.size?.px || dock.DOCK_DEFAULT_WIDTH,
          enabled,
        });
        this.dock = st;
        this.persistDock(st, cx);
      }
      this.dock = st;
    }
    if (st.active && !enabled.includes(st.active)) {
      st = dock.normalizeDockState({ ...st, open: false, active: null });
      this.dock = st;
      this.persistDock(st, cx);
    }
    return st;
  }

  persistDock(st, cx) {
    if (checking()) return;
    const token = JSON.stringify(st);
    this._dockPersistToken = token;
    const write = () => {
      if (this._dockPersistToken !== token) return;
      setShared(dock.DOCK_KEY, st);
    };
    if (cx?.spawn) cx.spawn(async (cx2) => { await cx2.sleep(0); write(); });
    else write();
  }

  updateDock(patch, cx) {
    const base = this.dock ?? dock.normalizeDockState(shared(dock.DOCK_KEY));
    const next = dock.normalizeDockState({ ...base, ...patch });
    if (JSON.stringify(next) === JSON.stringify(base)) { this.dock = next; return next; }
    this.dock = next;
    this.persistDock(next, cx);
    return next;
  }

  captureDockWidth(panel, cx) {
    if (!panel || panel.hidden || !this.dock?.open) return;
    const px = panel.size?.px;
    if (!Number.isFinite(px) || px <= 0) return;
    const next = dock.rememberDockWidth(this.dock, px);
    if (next.width !== this.dock.width) this.updateDock({ width: next.width }, cx);
  }

  hidePanelForWide(cx) {
    const curPanel = findNode(layout(), "panel");
    if (!curPanel) return;
    this.captureDockWidth(curPanel, cx);
    if (!curPanel.hidden && !checking()) run("layout.hide", { id: "panel" });
  }

  showDockImmediately(slot, cx) {
    if (checking()) return;
    const panel = findNode(layout(), "panel"), body = findNode(panel, "panel-body");
    if (!body || !findNode(body, slot)) return;
    const curWidth = panel?.size?.px ?? 0;
    const savedWidth = this.dock?.width ?? 0;
    if (panel?.hidden && savedWidth > 0 && Math.abs(curWidth - savedWidth) > 1) {
      run("layout.resize", { id: "panel", px: savedWidth });
    }
    if (body.active !== slot) run("layout.select", { stack: "panel-body", child: slot });
    const curPanel = panel;
    if (!curPanel || curPanel.hidden) run("layout.show", { id: "panel" });
    cx?.notify?.();
  }

  dockCoveredByWide() {
    const space = spaces().find(p => p.active);
    if (!space) return false;
    const selected = (space.tabs ?? []).find(t => t.active)?.id ?? focused()?.tab ?? null;
    if (!selected) return false;
    const panesByTab = tabTools.indexPanesByTab(panes());
    return Boolean(tabTools.findActiveWideKind(space, selected, panesByTab, shared("herdr.fileTabs"), shared("herdr.toolTabs")));
  }

  openDockPanel(slot, cx) {
    const target = dock.normalizeSlot(slot);
    if (!target) return;
    this.updateDock({ open: true, active: target }, cx);
    if (!this.dockCoveredByWide()) this.showDockImmediately(target, cx);
    cx?.notify?.();
  }

  closeDockPanel(slot, cx) {
    const panel = findNode(layout(), "panel");
    this.captureDockWidth(panel, cx);
    this.updateDock({ open: false, ...(dock.normalizeSlot(slot) ? { active: dock.normalizeSlot(slot) } : {}) }, cx);
    if (panel && !panel.hidden && !checking()) run("layout.hide", { id: "panel" });
    cx?.notify?.();
  }

  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    // Only on a switch from rail, or while hidden: a visible sidebar being dragged narrow is the user's.
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  // names: the drag's feedback, from here to release(). A press on a tab only arms a drag; it
  // starts once the pointer has moved DRAG_FROM px with the button held (stir()), and only then
  // is anything drawn differently. It ends with a release over a tab (release()), and with no
  // move on a release anywhere else (ended()), Escape, a press elsewhere, or a move with the
  // button no longer held (a release outside the window, never seen).
  stir(e, cx) {
    const d = this.drag;
    if (!d || d.moving) return;
    const zoom = Number(settings()?.zoom) || 1;
    if (Math.hypot(e.position.x - d.x, e.position.y - d.y) <= DRAG_FROM * zoom) return;
    d.moving = true;
    d.pane = focused()?.pane ?? null;
    this.keys.focus();
    cx.notify();
  }

  aim(gap, cx) {
    const d = this.drag;
    if (!d?.moving || d.gap === gap) return;
    d.gap = gap;
    cx.notify();
  }

  // The pointer is over the tab at `i`: the gap on the side of its middle it is on, unless the
  // dragged tab would stay where it is.
  over(e, i, shown, cx) {
    const d = this.drag;
    if (!d?.moving) return;
    d.hit = true;
    const from = shown.findIndex(tab => tab.id === d.id);
    let gap = i + (e.local_position.x >= e.bounds.width / 2 ? 1 : 0);
    if (from < 0 || gap === from || gap === from + 1) gap = null;
    this.aim(gap, cx);
  }

  // Ends the drag with no move, and gives the keyboard back to the pane that had it.
  still(cx) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    if (!d.moving) return;
    if (this.keys.is_focused() && d.pane) {
      run("pane.focus", { pane: d.pane });
      if (panes().some(p => p.pane === d.pane && p.mod === "file-editor")) run("file-editor.focus");
    }
    cx.notify();
  }

  // A release over a tab: a drag lands at its gap ("1 = first" for tab.move: the gap counts the
  // tab itself while it is still before it). Without a drag it is a click, which selects the tab
  // pressed (or this one, when no tab was), as before.
  release(c, shown, cx) {
    const from = this.pressed; this.pressed = null;
    const d = this.drag;
    if (d?.moving) {
      const at = shown.findIndex(tab => tab.id === d.id);
      this.still(cx);
      if (at >= 0 && d.gap !== null) run("tab.move", { id: d.id, index: d.gap > at ? d.gap : d.gap + 1 });
      return;
    }
    this.drag = null;
    if (!from || from === c.id) {
      // Synchronously hide any conflicting right sidebar in the same event tick BEFORE tab.select
      // so wide module tabs never paint squeezed beside the sidebar for 1 frame before auto-hiding.
      const sp = spaces().find(p => p.active);
      if (sp) {
        const root = layout(), panel = findNode(root, "panel"), body = findNode(panel, "panel-body");
        const activePanelNow = shownPanel(panel, body);
        const panesByTabNow = tabTools.indexPanesByTab(panes());
        const fileTabsNow = shared("herdr.fileTabs"), toolTabsNow = shared("herdr.toolTabs");
        const wideFilesNodeNow = findNode(root, "wide-files-panel");
        const wantWideNext = tabTools.shouldShowWideFilesPanel({
          wideTreeMap: shared("file-editor.wideTree"),
          space: sp,
          selectedTabId: c.id,
          panesByTab: panesByTabNow,
          fileTabs: fileTabsNow,
          toolTabs: toolTabsNow,
        });
        if (wideFilesNodeNow && !wideFilesNodeNow.hidden && !wantWideNext) {
          run("layout.hide", { id: "wide-files-panel" });
        }
        if (activePanelNow && tabTools.shouldAutoHidePanelOnTab({
          activePanel: activePanelNow,
          space: sp,
          selectedTabId: c.id,
          panesByTab: panesByTabNow,
          fileTabs: fileTabsNow,
          toolTabs: toolTabsNow,
        })) {
          this.hidePanelForWide(cx);
        }
      }
      run("tab.select", { id: c.id });
    }
  }

  // The left button went up anywhere in the window. Herdr's window observers run before the
  // bubble handlers of the same release, so this ends the drag a step later, once a tab's
  // release() has had it (as file-explorer's ended()).
  ended(cx) {
    const d = this.drag;
    if (d) cx.timer.after(0, cx => { if (this.drag === d) { this.pressed = null; this.still(cx); } });
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // Persistent dock reconciliation: visibility derives from (dock.open, dock.active, wideActive)
  // only; scope/space changes never open, close, switch or resize the dock. Modules resolve their
  // own content context from the active scope/focus/device each render.
  syncPanel(space, panel, body, enabled, cx, selectedTabId = null, panesByTab = null, fileTabs = null, toolTabs = null) {
    if (!space || !panel) return;
    const st = this.ensureDock(panel, body, enabled, cx);
    if (!st.active || !enabled.includes(st.active)) {
      this.captureDockWidth(panel, cx);
      if (!panel.hidden && !checking()) run("layout.hide", { id: "panel" });
      return;
    }
    const wideActive = Boolean(selectedTabId && tabTools.findActiveWideKind(space, selectedTabId, panesByTab ?? tabTools.indexPanesByTab(panes()), fileTabs ?? shared("herdr.fileTabs"), toolTabs ?? shared("herdr.toolTabs")));
    const wantVisible = dock.dockVisible(st, wideActive);
    if (wantVisible) {
      if (panel.hidden) {
        if (st.width > 0 && Math.abs((panel.size?.px ?? 0) - st.width) > 1) run("layout.resize", { id: "panel", px: st.width });
      }
      if (body?.active !== st.active) run("layout.select", { stack: "panel-body", child: st.active });
      if (panel.hidden) run("layout.show", { id: "panel" });
      else this.captureDockWidth(panel, cx);
    } else {
      this.captureDockWidth(panel, cx);
      if (!panel.hidden && !checking()) run("layout.hide", { id: "panel" });
    }
  }

  render(cx) {
    const t = theme();
    const allSpaces = spaces();
    const space = allSpaces.find(p => p.active);
    const shown = space?.tabs ?? [];
    const now = Date.now();
    const deferredShared = [];
    let fileTabs = shared("herdr.fileTabs");
    const htmlClaim = tabTools.claimPendingTab(shared("herdr.pendingHtmlTab"), allSpaces, space, fileTabs, now);
    if (htmlClaim.claimed) { fileTabs = htmlClaim.nextMap; deferredShared.push(["herdr.fileTabs", fileTabs], ["herdr.pendingHtmlTab", null]); }
    else if (htmlClaim.expired) deferredShared.push(["herdr.pendingHtmlTab", null]);
    let webTabs = shared("herdr.webTabs");
    const webClaim = tabTools.claimPendingTab(shared("herdr.pendingWebTab"), allSpaces, space, webTabs, now);
    if (webClaim.claimed) { webTabs = webClaim.nextMap; deferredShared.push(["herdr.webTabs", webTabs], ["herdr.pendingWebTab", null]); }
    else if (webClaim.expired) deferredShared.push(["herdr.pendingWebTab", null]);
    let toolTabs = shared("herdr.toolTabs");
    if (this.pendingTools.size > 0) {
      for (const [pk, pend] of [...this.pendingTools.entries()]) {
        const toolClaim = tabTools.claimPendingTab(pend, allSpaces, space, toolTabs, now);
        if (toolClaim.claimed) { toolTabs = toolClaim.nextMap; deferredShared.push(["herdr.toolTabs", toolTabs]); this.pendingTools.delete(pk); }
        else if (toolClaim.expired) this.pendingTools.delete(pk);
      }
    }
    if (deferredShared.length && !this._deferScheduled) {
      this._deferScheduled = true;
      const batch = deferredShared;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        this._deferScheduled = false;
        for (const [k, v] of batch) setShared(k, v);
      });
    }
    if (!checking() && shared(tabTools.SAFE_CLOSE_KEY) && !this._safeCloseDrainScheduled) {
      this._safeCloseDrainScheduled = true;
      cx.spawn(async (cx2) => {
        await cx2.sleep(0);
        this._safeCloseDrainScheduled = false;
        this.drainSharedSafeClose(cx2);
      });
    }
    const hidden = shared("names.hidden") === true; // names:
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    const allPanes = panes();
    const panesByTab = tabTools.indexPanesByTab(allPanes);
    const selectedPanes = selected ? (panesByTab.get(selected) ?? []) : [];
    if (space && selected && !tabTools.isAnyToolTab(selected, space, panesByTab, fileTabs, toolTabs)) {
      this.lastReturnTab.set(space.id, selected);
      if (selectedPanes.some((p) => p.terminal && !p.mod)) {
        const termKey = `${space.id}\0${selected}`;
        if (this._lastTermSharedKey !== termKey) {
          this._lastTermSharedKey = termKey;
          const spId = space.id, tbId = selected;
          cx.spawn(async (cx) => { await cx.sleep(0); setShared("tabs-names.lastTerminalTab", { space: spId, tab: tbId }); });
        }
      }
    }
    const root = layout(), sidebar = findNode(root, SIDEBAR.id), w = window();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    // With the sidebar gone the sheet would touch the window's edge: give it the same margin as on the right.
    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden))
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    const enabled = dock.layoutSlots(body);
    // names: the Power Tools panel has a Search child and Git in the Changes slot,
    // and Editor (with File Editor installed and a tab selected) toggles a pane left of Files.
    const hasSessions = findNode(body, "sessions")?.content?.mod === "session-manager";
    const hasPrompts = findNode(body, "prompts")?.content?.mod === "prompt-manager";
    const hasScheduler = findNode(body, "scheduler")?.content?.mod === "scheduler";
    const git = findNode(body, "changes")?.content?.mod === "git-panel";
    const tools = tabTools.resolveTopRightTools({
      enabled,
      git,
      hasSessions,
      hasPrompts,
      hasScheduler,
      sidebarHidden: Boolean(sidebar?.hidden),
    });
    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    const fullDivider = w?.buttons && tools.length > 0 ? 17 : 0;
    const fullCaptions = w?.buttons ? 3 * (windows ? 34 : 22) + 2 * (windows ? 2 : 8) + fullDivider : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    // names: the right-dock toggle stays even when the window is too narrow for the module icons.
    const dockToggle = enabled.length > 0;
    const dockRoom = dockToggle ? 28 + 9 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - fullCaptions - restore - dockRoom - 28 < 90;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 + (tools.length > 0 ? 9 : 0) : fullCaptions;
    const tabRoom = rowWidth - left - right - restore - dockRoom - captionWidth - 28;
    // Keep room for the active tab before giving any of it to the right-side inspector icons.
    const iconWidths = tools.length * TOOL_ICON_WIDTH;
    const panelIcons = tabRoom >= 110 + iconWidths;
    const tabWidth = tabRoom - (panelIcons ? iconWidths : 0);
    const narrowTab = tabWidth < 145;

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, icon, label, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, el => el.bg(t.raised)).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(action).child(icon);
    // A full-screen program that paints its own background (black, say) fills the sheet under the
    // active tab: the tab takes that color too, so it still reads as part of the sheet.
    const onSheet = selectedPanes;
    const sheetColor = (onSheet.find(p => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const foot = side => svg(`mods/tabs-names/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetColor ?? t.background);
    // names: the drag's feedback (see stir()).
    const moving = Boolean(this.drag?.moving);
    const dragged = moving ? this.drag.id : null;
    const landing = moving ? this.drag.gap : null;
    const marker = () => div().absolute().top(6).w(2).h(TAB_HEIGHT - 12).rounded(4).bg(t.accent);
    const item = (c, i) => {
      // As high as menu-names draws it: its padding and one line, three rows, and one for each way to close other tabs there are.
      const menuHeight = 12 + 9 + 32 * (3 + (shown.length > 1) + (i > 0) + (i < shown.length - 1));
      const tabPanes = panesByTab.get(c.id) ?? [];
      const lead = tabPanes.find(p => p.program?.agent) ?? tabPanes[0];
      const program = lead?.program;
      // names: a tab's number and a bare program's name stay; the rest is made up.
      const name = hidden ? alias.label(label(c, lead), program?.name) : label(c, lead);
      const programSheet = c.active && sheetColor;
      const ink = c.active ? sheetInk ?? t.foreground : t.muted;
      const squeeze = c.active && narrowTab;
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(8).items_center().flex_none().text_size(13)
        .when(c.active, el => el.bg(sheetColor ?? t.background).font_medium()
          .when(Number.isFinite(tabWidth), tab => tab.max_w(Math.max(0, tabWidth - (compact ? 0 : 18))).tooltip(name)))
        .when(!programSheet, el => el.hover(s => s.bg(t.hover)))
        // names: a dragged tab that isn't the sheet's keeps a slab under it, so it reads as held.
        .when(!c.active && dragged === c.id, el => el.bg(t.selected))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation(); this.pressed = c.id;
          // names: arms the drag (stir() starts it); a drag left behind ends first.
          this.still(cx);
          this.drag = { id: c.id, x: e.position.x, y: e.position.y, moving: false, gap: null, hit: false, pane: null };
          if (e.click_count === 2) run("tab.rename", { id: c.id });
        })
        // names: the drop lands at the gap drawn (release()), not on the tab released over.
        .on_mouse_up("left", (_e, cx) => this.release(c, shown, cx))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlayAfterWebViewHide({ mod: "menu-names", kind: "popup", width: 200, cutoutHeight: menuHeight, props: { tab: "tab", target: { id: c.id, space: space.id } } }, { cx, shared, setShared, openOverlay, uiZoom: Number(settings()?.zoom) || 1 }); })
        .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(c.active ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(!squeeze && Boolean(c.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(!squeeze && (c.status === "blocked" || c.status === "done"), el => el.child(div().size(6).rounded(4).bg(t[c.status])))
        .when(c.active && !squeeze, el => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover(s => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); this.enqueueSafeClose({ kind: "tab", tabId: c.id }, cx); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(c.active && !compact, el => el.px(8))
        // names: the dragged tab fades, feet and all, as if lifted out of the row; the gap it
        // would land in is an accent line. over() finds the gap from the pointer.
        .when(moving, el => el.opacity(dragged === c.id ? DRAG_DIM : 1).transition("opacity", { duration: 120, easing: "ease-out" }).on_mouse_move((e, cx) => this.over(e, i, shown, cx)))
        .when(landing === i, el => el.child(marker().left(i === 0 ? 0 : -1)))
        .when(landing === shown.length && i === shown.length - 1, el => el.child(marker().right(0)))
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((size) => {
          this.tabWidths ??= new Map();
          const prev = this.tabWidths.get(c.id);
          if (prev !== undefined && Math.abs(prev - size.width) < 1) return;
          this.tabWidths.set(c.id, size.width);
          this.scroll.scroll_to_item(active);
        }))
        .child(tab)
        .when(c.active && !compact, el => el.child(foot("left").left(0)))
        .when(c.active && !compact, el => el.child(foot("right").right(0)));
    };
    this.syncPanel(space, panel, body, enabled, cx, selected, panesByTab, fileTabs, toolTabs);
    const wideFilesNode = findNode(root, "wide-files-panel");
    const wantWideFiles = tabTools.shouldShowWideFilesPanel({
      wideTreeMap: shared("file-editor.wideTree"),
      space,
      selectedTabId: selected,
      panesByTab,
      fileTabs,
      toolTabs,
    });
    if (!checking() && wideFilesNode && Boolean(wideFilesNode.hidden) === wantWideFiles) {
      run(wantWideFiles ? "layout.show" : "layout.hide", { id: "wide-files-panel" });
    }
    // names: Codex-style top-right pure icons (Files, Git; plus hidden-sidebar fallback for global tools).
    const toolButton = (id, label, icon, on, click, tip, wideActive = false) => h_flex().id(id).size(28).flex_none()
      .items_center().justify_center().rounded(6).cursor_pointer()
      .accessibility_label(label).tooltip(tip ?? label)
      .when(on, el => el.bg(t.selected)).text_color(wideActive ? t.accent : on ? t.foreground : t.muted)
      .hover(s => s.bg(t.hover).text_color(wideActive ? t.accent : t.foreground)).on_mouse_down("left", stop)
      .on_click(click).child(svg(icon).size(15));
    const panelButton = (id, label, icon) => {
      const wideKind = tabTools.PANEL_TO_WIDE_KIND[id] ?? null;
      const wideTabId = wideKind && space ? tabTools.findToolTab(wideKind, space, panesByTab, fileTabs, toolTabs) : null;
      const wideActive = Boolean(wideTabId && wideTabId === selected);
      const panelOn = Boolean(panel && !panel.hidden && (body?.active === id || (id === "files" && body?.active === "search")));
      const on = panelOn || wideActive;
      const tip = wideActive
        ? `${label} · 宽屏打开中（再次点击关闭）`
        : wideTabId
          ? `${label} · 切换至已打开的宽屏标签`
          : label;
      return toolButton(`panel-${id}`, label, icon, on, (_e, cx) => this.togglePanel(id, cx), tip, wideActive);
    };
    const windowIcon = name => svg(`mods/tabs-names/win-${name}.svg`).size(windows && !compact ? 15 : 14);
    const captionBtn = (id, icon, label, action, danger = false) => {
      const el = div().id(id).flex_none().flex().items_center().justify_center().cursor_pointer()
        .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(action).child(icon);
      if (windows) {
        return el.w(compact ? 20 : 34).h(compact ? 20 : 28).rounded(6).text_color(t.muted)
          .hover(s => danger ? s.bg("#c42b1c").text_color("#ffffff") : s.bg(t.hover).text_color(t.foreground));
      }
      const size = compact ? 20 : 22;
      return el.size(size).rounded(size / 2).bg(t.raised).text_color(t.muted)
        .hover(s => s.bg(t.hover).text_color(t.foreground));
    };
    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_hover((hovered) => { if (hovered) prewarmWebViewBackdrop({ shared, setShared }); })
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      // names: the move also starts the drag (stir()), and outside the row nothing is aimed at;
      // without the button held, the drag ends with no move.
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") { this.pressed = null; this.still(cx); return; }
        this.stir(e, cx);
        const l = e.local_position, b = e.bounds;
        if (l.x < 0 || l.y < 0 || l.x >= b.width || l.y >= b.height) this.aim(null, cx);
      })
      // names: over the row but not over a tab (the + button, the toolbar, empty space): nowhere.
      .when(moving, el => el.on_mouse_move((_e, cx) => { const d = this.drag; if (!d?.moving) return; if (!d.hit) this.aim(null, cx); d.hit = false; }))
      // names: a release in the row that no tab took, and any press that didn't start the drag,
      // end it with no move; a release elsewhere in the window too, a step later (ended()).
      .on_mouse_up("left", (_e, cx) => { this.pressed = null; this.still(cx); })
      .on_window_mouse_up("left", (_e, cx) => this.ended(cx))
      .on_mouse_down("left", (_e, cx) => this.still(cx))
      .on_mouse_down_out((_e, cx) => this.still(cx))
      .when(moving, el => el.cursor_grabbing())
      // names: holds the keyboard while a tab is dragged, for Escape. Not under the pointer, so a
      // click never focuses it.
      .child(div().id("tab-drag-keys").absolute().size(0).track_focus(this.keys).on_key_down((e, cx) => {
        if (e.key !== "escape" || !this.drag?.moving) return;
        cx.stop_propagation();
        this.pressed = null;
        this.still(cx);
      }))
      .on_scroll_wheel(e => this.wheel(e))
      .when(Boolean(sidebar?.hidden), el => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .child(div().relative().flex_initial().min_w(0).h_full()
        .child(h_flex().id("tab-scroll").h_full().items_end().overflow_x_scroll().track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
          .children(shown.map(item)))
        .when(shown.length > 0, el => el.child(scrollLane("tab-scroll", "horizontal", { top: 6 }))))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .on_hover((hovered) => { if (hovered) prewarmWebViewBackdrop({ shared, setShared }); })
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", (_e, cx) => {
          const cached = shared("new-menu.agents")?.[space?.machine || ""];
          const n = Array.isArray(cached) ? cached.filter(a => a?.installed).length + Math.min(2, cached.filter(a => a && !a.installed).length) : 1;
          const cutoutHeight = Math.min(203 + 8 * 31, 203 + Math.max(1, n) * 31);
          openOverlayAfterWebViewHide({ mod: "workbench-new-menu", kind: "popup", width: 250, cutoutHeight }, { cx, shared, setShared, openOverlay, uiZoom: Number(settings()?.zoom) || 1 });
        })))
      .child(div().flex_1().min_w(compact ? 4 : 16))
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        // D1: workspace inspectors (Files, Git) stay at top-right as crisp pure icons;
        // global tools (会话, Prompt, 定时) live in left sidebar and fall back here only when sidebar is hidden.
        .when(panelIcons && tools.length > 0, el => el.child(h_flex().gap(4).items_center()
          .when(tools.includes("sessions"), g => g.child(panelButton("sessions", "会话", "mods/session-manager/sessions.svg")))
          .when(tools.includes("prompts"), g => g.child(panelButton("prompts", "Prompt", "mods/prompt-manager/prompts.svg")))
          .when(tools.includes("scheduler"), g => g.child(panelButton("scheduler", "定时", "mods/scheduler/scheduler.svg")))
          .when(tools.includes("files"), g => g.child(panelButton("files", "Files · 文件树与预览", "mods/files/file.svg")))
          .when(tools.includes("git") || tools.includes("changes"), g => g.child(panelButton("changes", git ? "Git · 变更与提交" : "Changes", "mods/changes/changes.svg")))))
        // names: one switch for the whole right dock, mirroring the left sidebar's (Codex / VS Code).
        .when(dockToggle, el => {
          const dockShown = Boolean(shownPanel(panel, body));
          const keys = windows ? "Ctrl+Alt+Shift+B" : "⌘⌥B";
          return el
            .when(panelIcons && tools.length > 0, x => x.child(div().id("dock-toggle-divider").mx(4).w(1).h(16).flex_none().bg(t.border)))
            .child(toolButton("dock-toggle", dockShown ? "隐藏右侧边栏" : "显示右侧边栏",
              dockShown ? "mods/tabs-names/dock-right-on.svg" : "mods/tabs-names/dock-right.svg",
              dockShown, (_e, cx) => this.toggleRightDock(cx), `${dockShown ? "隐藏右侧边栏" : "显示右侧边栏"} (${keys})`));
        })
        .when(w?.buttons && panelIcons && tools.length > 0, el => el.child(div().id("titlebar-caption-divider").mx(compact ? 4 : 8).w(1).h(16).flex_none().bg(t.border)))
        .when(w?.buttons, el => el.child(h_flex().gap(compact ? 4 : windows ? 2 : 8).flex_none().items_center()
          .child(captionBtn("minimize", windowIcon("min"), "Minimize", () => run("window.minimize")))
          .child(captionBtn("maximize", windowIcon(w.maximized ? "restore" : "max"), w.maximized ? "Restore" : "Maximize", () => run("window.maximize")))
          .child(captionBtn("close-window", windowIcon("close"), "Close window", () => run("window.close"), true)))));
  }
}
