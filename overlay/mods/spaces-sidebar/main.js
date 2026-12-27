// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Agent state lives in the agents list, not here. Click to
// switch, right-click for its menu, drag to reorder.
//
// Modified from Herdr's `spaces` mod (version 0.1.16, Apache-2.0): see NOTICE at the repository root.
// A clone of Herdr's `spaces` with folders: one level of named, foldable groups of spaces
// (model.js). Drag a space onto a folder or out of it, drag a folder to reorder it, or use the
// right-click menus (menu.js) and the naming and confirm dialogs (naming.js, confirm.js): this mod opens itself for them.
// The real space order follows the sidebar, so space.next and space.select:N do too.
// Keys can run `spaces-sidebar.new-folder`, `spaces-sidebar.fold-all` and `spaces-sidebar.unfold-all`.
// A space's menu also opens its local project (the repo's top folder, else where it is) in a desktop app.
// A space whose project has DDEV projects or Docker Compose stacks shows their state at the row's
// end, a button that starts or stops them (stacks.js); its menu does it one stack at a time. The
// avatar carries how many agent sessions the space has, in the color of the most urgent one (an idle
// one marked unread in mark-agents-unread counts as done).
// Under a space, folded only by its row's arrow: its agents, then its sessions that aren't open (space-sessions.js). Click one to go to its tab
// or to resume it; an agent's × ends the session and keeps the tab. Sessions of a folder's project whose space
// isn't known are in the folder's last group. Agents started by another agent aren't listed.
// Drawn as Herdr 0.1.19's sheet-side spaces list: its heading (not its "Search or run" field, which only
// opened the palette: Cmd+Shift+P and the status bar do that),
// and the layout's Space marks option (a color dot, or the lettered square; letters without it).

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, InputState, Input } from "gpui-base";
import { visibleAgents } from "./agent-state.js";
import {
  AGENT_FOLD_KEY, AGENT_VISIBLE_LIMIT, agentLabel, isSpaceAgentsFolded, resolveSpaceRowClick,
  setAgentFold, setAllAgentFold, sortSpaceAgents, spaceRowsView, helperAddresses, shortAge, unfiledId, CLOSED_PAGE,
} from "./space-agents.js";
import { SpaceSessions, CLOSE_KEY, DELETE_KEY, OPEN_KEY } from "./space-sessions.js";
import { SpacePrs } from "./space-prs.js";
import {
  BATCH_CLOSE_KEY, BATCH_DELETE_KEY, BATCH_OPEN_KEY,
  closedSelId, groupSelectionState, liveSelId, pruneSelection, selectRange, summarizeSelection,
  toggleGroupSelection, toggleSelectOne,
} from "./space-batch.js";
import { spaces, machines, panes, agents, terminals, run, openOverlay, exec, hc, theme, shared, setShared, watchFolder, window, layout, props, home, nextCommand, notify, checking } from "herdr";
import * as model from "./model.js";
import * as opening from "./open.js";
import * as external from "./external-apps.js";
import * as stacks from "./stacks.js";
import { endOf, openTunnels } from "./port-tunnel.js";
import { openPort } from "./open-port.js";
import Menu, { naming, openMenu } from "./menu.js";
import Naming from "./naming.js";
import Confirm from "./confirm.js";
import TargetPicker, { openTargetDialog } from "./target.js";
import * as names from "./names.js";
import * as alias from "./alias.js";
import { folder as aliasFolder } from "./alias-folder.js";
import { PALETTE, DEFAULT_COLOR, lettersOn, markFill } from "./colors.js";
import { computeGlobalNavMode, resolveGlobalNavItems, resolveGlobalNavCommand } from "./global-nav.js";
import { resolveCreateRequest } from "./create-target-core.js";
import {
  PREFS_KEY, allGroupsFolded, buildMachineView, canonPrefs, isMachineRowFolded, maxUrgencyStatus, migrateMachineIdentity,
  normalizePrefs, reconcilePrefsWithMachines, resolveCreationMachine, resolveEscapeAction,
  resolveFocusSyncOnSpaceChange, setAllGroupFold, setFocusedMachine, stableMachineKey, toggleFoldGroup, togglePinMachine,
} from "./machine-view-core.js";
import {
  MACHINE_META_KEY, OPEN_ISOLATION_KEY, classifySharedDefaultRisk, isSharedDefaultSession, normalizeMachineMetaMap,
} from "./machine-meta.js";
import { MUTED_AGENTS_KEY, isAgentMuted, isMachineMuted, normalizeMutedStore } from "./muted-agents.js";
import {
  PEER_PROBE_RETRY_MS, PEER_PROBE_TTL_MS, SHARED_DISMISSED_KEY, SWITCH_SESSION_KEY, buildRemoteCarryOverShellArgv,
  buildSwitchSessionPlan, collectCarryOverCandidates, groupCarryOverBySpace, parseDefaultPeersJson,
} from "./machine-isolation-core.js";
import { defaultIsolatedSessionName } from "./session-name.js";
import { scrollLane } from "./scroll-lane.js";

const MOD = "spaces-sidebar";
const FOLD_CMD_KEY = "spaces-sidebar.foldCmd";
const tint = (c, aa) => {
  const s = String(c ?? "");
  return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s;
};
const treeRail = (x, t, alpha = "80") => div().absolute().left(x).top(0).bottom(0).w(1).bg(tint(t.border, alpha));
const machineOf = model.machineOf;
// The machine new folders/spaces go on when nothing else says: Focus > active space > This computer.
const here = () => resolveCreationMachine({
  focusedMachine: normalizePrefs(shared(PREFS_KEY)).focusedMachine,
  activeSpaceMachine: spaces().find((s) => s.active)?.machine ?? null,
});
// A closed space leaves the folders once its machine's layout has been readable this long:
// while a layout loads, its spaces aren't gone, only not listed yet.
const QUIET = 5000;
// Indent of a folder's rows, and the top of a folder's header that means "before it" to a dragged space.
const INDENT = 14;
const BEFORE_ZONE = 8;

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const sidebarWidth = () => find(layout(), "sidebar")?.size?.px ?? Infinity;
const narrow = () => sidebarWidth() < 160;

// A repo's name from its git folder: the folder holding .git, a bare repo's own
// name, or the folder holding a hidden bare repo (<project>/.bare).
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};

// Where each space is now: its first terminal's live folder (the first in pane order with one), else
// where it was made. One pass over the panes for all the spaces (sheet-side's `spaceLocations`), not
// one per space. `sp`, `ps`: spaces() and panes(), read once by the caller (each read copies the list).
// `locations`: space id -> { cwd, key }, the key `JSON [machine, cwd]` naming the place (git and stacks
// are kept by it); `spaceByTab`: tab id -> its space's id.
function spaceLocations(sp, ps) {
  const spaceByTab = new Map();
  for (const s of sp) for (const tab of s.tabs ?? []) spaceByTab.set(tab.id, s.id);
  const cwdBySpace = new Map();
  for (const p of ps) {
    const id = spaceByTab.get(p.tab);
    if (id !== undefined && p.cwd && !cwdBySpace.has(id)) cwdBySpace.set(id, p.cwd);
  }
  const locations = new Map();
  for (const s of sp) {
    const cwd = cwdBySpace.get(s.id) || s.folder;
    locations.set(s.id, { cwd, key: JSON.stringify([s.machine ?? null, cwd]) });
  }
  return { spaceByTab, locations };
}
// Keep the whole leading emoji in the avatar (same rule in spaces and picker).
// Newer pictographs such as 🖥 may be drawn as emoji without VS16. A trailing
// selector, modifier or joiner can signal that we matched only part of a glyph.
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;
function spaceAvatar(name) {
  return EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?");
}

const rowHeight = ({ tree }) => (tree ? 28 : 30);
const RAIL_CELL = 32;
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;
// Containers: each machine's stack lists and a project folder's stack files are polled at separate
// intervals while Herdr is in front (stacks.js).
const STACK_POLL = 15000;
const STACK_FIND = 300000;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

// A mark set on another, with a 1 px ring in the row's color around it (the selected row's color is
// translucent: it goes over the sidebar's, so the ring hides what is under it).
function cutout(el, selected, t, radius) {
  const ring = div().rounded(radius).p(2).child(el);
  return div().rounded(radius).bg(t.chrome).child(selected ? ring.bg(t.selected) : ring);
}

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

// The spaces of `want` that a write from order `from` moves: not those that keep their order, and
// not new spaces at the end, since Herdr opens a new space last. Those stay only when the real
// order `have` ends with them in the sidebar's order: two spaces opened together can be drawn the
// other way round (the later one a worktree of the last repo). With no `from` (start), all.
function moving(from, want, have) {
  if (!from) return new Set(want);
  const kept = keptInOrder(from.filter((id) => want.includes(id)), want);
  const old = new Set(from);
  let end = want.length;
  while (end > 0 && !old.has(want[end - 1])) end--;
  const tail = want.slice(end);
  if (!tail.every((id, i) => id === have[have.length - tail.length + i])) end = want.length;
  return new Set(want.filter((id, k) => k < end && !kept.has(id)));
}

// The ids of `a` that keep their order in `b`: a longest common subsequence of the two.
function keptInOrder(a, b) {
  const len = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    len[i][j] = a[i] === b[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
  const kept = new Set();
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j]) { kept.add(a[i]); i++; j++; }
    else if (len[i + 1][j] >= len[i][j + 1]) i++;
    else j++;
  }
  return kept;
}

export default class Spaces extends View {
  init(_props, cx) {
    // Opened by itself as a popup or a dialog: the menu, the naming prompt.
    const p = props();
    const Other = p?.menu ? Menu : p?.naming ? Naming : p?.confirm ? Confirm : p?.createTarget ? TargetPicker : null;
    if (Other) {
      this.other = new Other();
      this.other.init(cx);
      return;
    }
    this.git = {}; // a place's key (spaceLocations) -> { name, branch, ahead, behind, repo, top, linked }, null: not a repo
    this.checked = {}; // a place's key -> when it was last looked at
    this.unsure = new Set(); // places' keys git couldn't answer for (a machine away)
    this.pending = new Set(); // places' keys to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its place's key at the last look
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.drag = null; // what's pressed: { kind: "space" | "folder", id, fixed?, kids? }
    this.over = null; // where it would land: { on: "space" | "folder" | "end", id?, folder?, pos? }
    this.keys = {}; // space -> what its place is remembered by (projectKey)
    this.lastKey = {}; // space -> its key the last time its git was known
    this.readySince = {}; // machine -> since when its layout has been readable
    this.unplaced = false; // a space is waiting for its git before it's put in the folders
    this.targets = new Map(); // machine ("" here) -> JSON of its space ids as last settled in the sidebar
    this.syncing = new Map(); // machine ("" here) -> { at, from }: a real-order write tried at `at`, from order `from`
    this.scroll = ScrollHandle.new(); // the list's position: the active space is brought into view through it
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.machines = [];
    this.machinesLoaded = false; // `hc machine ls` has answered once
    this.peerProbes = {}; // machineName -> { ok, peerCount, peers, at }
    this._peerProbing = new Set();
    try {
      const rawDismissed = JSON.parse(localStorage.getItem(SHARED_DISMISSED_KEY) ?? "[]");
      this.dismissedSharedHosts = new Set(Array.isArray(rawDismissed) ? rawDismissed.filter((x) => typeof x === "string" && x.trim()) : []);
    } catch { this.dismissedSharedHosts = new Set(); }
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    this.stackLists = {}; // machine ("" here) -> { ddev, compose, containers }: what runs there
    this.listAt = {}; // machine -> when they were last asked
    this.listing = new Set(); // machines being asked now
    this.stackFiles = {}; // the key of a project folder -> { at, found }
    this.finding = new Set(); // those being looked in now
    this.stackMap = {}; // space -> its stacks, as last drawn
    this.acting = {}; // stack id -> "starting" | "stopping", while that runs
    this.hot = null; // "<space>:<stack|dev>": the stack button the pointer is on
    this.scrollHoldUntil = 0; // local fold/expand changes keep the scroll anchor instead of re-revealing active
    this.foldMachineNames = []; // every machine row currently in the Spaces tree (null = local)
    this.foldGroupIds = []; // host/custom group ids visible in the current machine view
    this.hotAgent = null; // address of the agent row under the mouse (shows its ×)
    this.hotMachine = null; // stable key of hovered machine row (shows quick Focus/Pin/+)
    this.searchOpen = false;
    this.searchQuery = "";
    this.searchAllMachines = false;
    this.searchSelectedSpace = false;
    this.searchInput = InputState.new({ value: "", placeholder: "筛选设备、Space 或分支…" });
    this.searchInput.on("change", (_e, cx) => {
      const next = this.searchInput.value();
      if (next !== this.searchQuery) {
        this.searchQuery = next;
        cx.notify();
      }
    });
    this.sessions = new SpaceSessions();
    this.prs = new SpacePrs(); // the pull request of each space's branch
    this.batchMode = false;
    this.selected = new Set();
    this.selectionAnchor = null;
    this._visibleEntries = [];
    this._batchEntryById = new Map();
    this.sessions.onBatchDone = ({ doneKeys = [], doneAddresses = [], delKeys = null } = {}) => {
      const drop = new Set();
      for (const k of doneKeys) drop.add(closedSelId(k));
      for (const a of doneAddresses) drop.add(liveSelId(a));
      if (delKeys) {
        for (const k of delKeys) drop.add(closedSelId(k));
        for (const [selId, entry] of this._batchEntryById.entries()) {
          if (entry.key && delKeys.has(entry.key)) drop.add(selId);
        }
      }
      if (drop.size) {
        const next = new Set(this.selected);
        for (const id of drop) next.delete(id);
        this.selected = next;
      }
    };
    this.handle = cx.focus_handle();
    this._lastActiveSpaceId = spaces().find((s) => s.active)?.id ?? null;
    this._mouseDownGuard = false;
    this._frozenPlan = null;
    this._reconcileScheduled = false;
    this._focusSyncScheduled = false;
    this._foldCmdScheduled = false;
    this._switchSessionScheduled = false;
    this._openIsolationScheduled = false;
    this._pendingMigration = null;
    // Background work: not in a check, which would run `hc` for real and leave the host calls,
    // timers and loop stranded. What the first draw needs is set above.
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        try { this.command(cmd); } catch (e) { console.log(`spaces-sidebar command error: ${e?.message ?? e}`); }
        cx.notify();
      }
    });
    this.sessions.start(cx);
    this.refreshMachines(cx);
    // Only while the window shows (as sheet-side): a hidden window has nothing to draw.
    cx.timer.every(15000, cx => { if (window()?.visible) this.refreshMachines(cx); });
    this.pollStacks(cx, true);
    cx.timer.every(2000, (cx) => this.pollStacks(cx));
    cx.timer.every(2000, (cx) => { if (window()?.visible) this.watchTunnels(cx); });
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, (cx) => { if (window()?.visible) this.checkNew(cx); });
    cx.timer.every(5000, (cx) => { if (!narrow()) this.prs.look(cx, Object.values(this.git), this.folded); });
  }

  // Says so when a tunnel to a machine's port drops (a lost connection, a sleep). One the person closed ends without a word.
  watchTunnels(cx) {
    const open = openTunnels();
    for (const t of this.tunnels ?? []) {
      if (open.some((o) => o.address === t.address)) continue;
      cx.spawn(async (cx) => {
        await cx.sleep(1500); // one that never came up is told by who opened it
        const why = await endOf(t.address);
        if (why) notify({ title: `到 ${t.on}:${t.port} 的隧道断了`, body: `${why} 再打开一次这个端口就会重连。`, level: "error" });
      });
    }
    this.tunnels = open;
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now) || this.unplaced) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const { spaceByTab, locations } = spaceLocations(sp, ps);
    const at = {};
    const keys = new Set();
    for (const s of sp) {
      const loc = locations.get(s.id);
      at[s.id] = loc.key;
      if (loc.cwd) keys.add(loc.key);
    }
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const busy = {};
    for (const p of ps) {
      const space = spaceByTab.get(p.tab);
      if (!p.terminal || space === undefined) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[space], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    const keyHost = (k) => { try { return JSON.parse(k)?.[0]; } catch { return undefined; } };
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (keyHost(k) === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window()?.active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(keyHost(k)) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  // A space's project folder: its repo's top, else where it is. `loc`: its spaceLocations() entry.
  projectFolder(loc) {
    return this.git[loc.key]?.top ?? loc.cwd;
  }

  // Asks each shown machine what runs there, and looks in project folders not looked in lately.
  // Only while Herdr is in front, unless `force` (at start, after a start or a stop).
  pollStacks(cx, force = false) {
    if (!force && !window()?.active) return;
    const now = Date.now(), sp = spaces(), on = new Set();
    const { locations } = spaceLocations(sp, panes());
    for (const s of sp) {
      const m = s.machine ?? null;
      if (!this.shown.has(s.id) || this.folded.has(m)) continue;
      on.add(m);
      const folder = this.projectFolder(locations.get(s.id));
      if (!folder || stacks.tooWide(folder, m ? "/home" : home())) continue;
      const k = JSON.stringify([m, folder]);
      if (this.finding.has(k) || now - (this.stackFiles[k]?.at ?? 0) < STACK_FIND) continue;
      if (this.finding.size >= 3) continue;
      this.finding.add(k);
      cx.spawn(async (cx) => {
        try {
          const found = await stacks.found(folder, m);
          // Always stamp `at` (even on null/offline SSH) so unreachable hosts back off for STACK_FIND instead of hammering every 2s.
          this.stackFiles[k] = found ? { at: Date.now(), found } : { at: Date.now(), found: this.stackFiles[k]?.found ?? null };
        } finally {
          this.finding.delete(k);
          cx.notify();
        }
      });
    }
    for (const m of on) {
      const k = m ?? "";
      if (this.listing.has(k) || (!force && now - (this.listAt[k] ?? 0) < STACK_POLL)) continue;
      this.listing.add(k);
      this.listAt[k] = now;
      cx.spawn(async (cx) => {
        this.stackLists[k] = await stacks.lists(m, (summary) => {
          this.stackLists[k] = summary;
          cx.notify();
        });
        this.listAt[k] = Date.now();
        this.listing.delete(k);
        cx.notify();
      });
    }
  }

  // A space's stacks, from what its machine and its folder said.
  stacksOf(w, folder) {
    const m = w.machine ?? null;
    if (!folder) return [];
    const files = this.stackFiles[JSON.stringify([m, folder])]?.found;
    return stacks.stacksFor(folder, m ? "/home" : home(), this.stackLists[m ?? ""], files);
  }

  // Starts or stops stacks on a machine, one after another, and asks again what runs when done.
  runStacks(op, list, on, cx) {
    const todo = list.filter((s) => !this.acting[s.id]);
    if (!todo.length) return;
    for (const s of todo) this.acting[s.id] = op === "start" ? "starting" : "stopping";
    cx.notify();
    cx.spawn(async (cx) => {
      for (const s of todo) {
        const done = await stacks.act(op, s, on);
        delete this.acting[s.id];
        if (done.error) notify({ title: `Couldn't ${op} ${names.stack(s)}`, body: done.error, level: "error" });
        this.listAt[on ?? ""] = 0;
        // Brought up for the first time: its compose stack has a name now.
        if (s.kind === "compose" && !s.project) for (const k of Object.keys(this.stackFiles)) {
          let kHost;
          try { kHost = JSON.parse(k)?.[0]; } catch { kHost = undefined; }
          if (kHost === on) this.stackFiles[k].at = 0;
        }
        this.pollStacks(cx, true);
        cx.notify();
      }
    });
  }

  // A local space's project, for the app actions offered by its menu.
  project(w, g) {
    const folder = g?.top ?? spaceLocations([w], panes()).locations.get(w.id).cwd;
    return folder && !w.machine ? { path: folder, dir: true, on: null } : null;
  }

  close() {
    this.other?.close?.();
    for (const pending of this.watching?.values?.() ?? []) pending?.cancel?.();
    this.watching?.clear?.();
    this.scroll?.release?.();
    this.searchInput?.release?.();
  }

  prefs() {
    return normalizePrefs(shared(PREFS_KEY));
  }

  savePrefs(next) {
    const clean = normalizePrefs(next);
    if (canonPrefs(clean) === canonPrefs(this.prefs())) return false;
    setShared(PREFS_KEY, clean);
    return true;
  }

  openSearch(cx) {
    if (this.searchOpen) {
      this.closeSearch(cx);
      return;
    }
    this.searchOpen = true;
    this.searchSelectedSpace = false;
    this.searchAllMachines = false;
    cx.notify();
    this.searchInput?.focus?.();
  }

  closeSearch(cx, { keepScroll = false } = {}) {
    if (!this.searchOpen && !this.searchQuery) return;
    this.searchOpen = false;
    this.searchQuery = "";
    this.searchAllMachines = false;
    try { this.searchInput?.set_value?.(""); } catch {}
    if (!keepScroll && !this.searchSelectedSpace && this.activeAt >= 0) {
      this.scroll?.scroll_to_item?.(this.activeAt);
    }
    this.searchSelectedSpace = false;
    cx.notify();
  }

  applyFoldCmd(req) {
    if (!req?.op) return;
    const allKnown = [null, ...new Set([
      ...spaces().map((s) => s.machine).filter(Boolean),
      ...this.machines.map((m) => m.name).filter(Boolean),
    ])];
    if (req.op === "all") {
      this.folded = new Set(allKnown);
    } else if (req.op === "none") {
      this.folded = new Set();
    } else if (req.op === "only") {
      const target = req.machine ?? null;
      this.folded = new Set(allKnown.filter((m) => m !== target));
    } else if (req.op === "fold-members") {
      for (const m of req.members ?? []) this.folded.add(m);
    } else if (req.op === "unfold-members") {
      for (const m of req.members ?? []) this.folded.delete(m);
      if (req.groupId) {
        const pr = this.prefs();
        if (pr.foldedGroupIds.includes(req.groupId)) {
          this.savePrefs({ ...pr, foldedGroupIds: pr.foldedGroupIds.filter((id) => id !== req.groupId) });
        }
      }
    }
    localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
  }

  publishMachineMeta() {
    const enriched = this.machines.map((m) => {
      const probe = this.peerProbes[m.name];
      return probe
        ? { ...m, peerProbeOk: Boolean(probe.ok), peerCount: probe.peerCount, peers: probe.peers }
        : m;
    });
    setShared(MACHINE_META_KEY, normalizeMachineMetaMap(enriched));
  }

  probeSharedPeers(cx) {
    if (checking()) return;
    const now = Date.now();
    const due = this.machines.filter((m) => {
      if (!m || m.state !== "connected" || !isSharedDefaultSession(m)) return false;
      if (this._peerProbing.has(m.name)) return false;
      const prev = this.peerProbes[m.name];
      if (!prev) return true;
      const ttl = prev.ok ? PEER_PROBE_TTL_MS : PEER_PROBE_RETRY_MS;
      return now - prev.at >= ttl;
    });
    if (!due.length) return;
    for (const m of due) this._peerProbing.add(m.name);
    cx.spawn(async (cx) => {
      let idx = 0;
      const workers = Math.min(2, due.length);
      try {
        await Promise.all(Array.from({ length: workers }, async () => {
          while (idx < due.length) {
            const m = due[idx++];
            try {
              const r = await exec(
                "sh",
                ["-c", 'cat "${XDG_STATE_HOME:-$HOME/.local/state}/herdr-core/default/peers.json" 2>/dev/null || true'],
                { on: m.name, timeout: 6000 },
              ).catch(() => null);
              const parsed = parseDefaultPeersJson(r?.stdout ?? "");
              this.peerProbes[m.name] = { ...parsed, at: Date.now() };
            } catch {
              this.peerProbes[m.name] = { ok: false, peerCount: 0, peers: [], at: Date.now() };
            } finally {
              this._peerProbing.delete(m.name);
            }
          }
        }));
      } finally {
        for (const m of due) this._peerProbing.delete(m.name);
        this.publishMachineMeta();
        cx.notify();
      }
    });
  }

  refreshMachines(cx) {
    if (this._machinesBusy) return;
    this._machinesBusy = true;
    cx.spawn(async cx => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) {
          this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary);
          this.machinesLoaded = true;
          this.publishMachineMeta();
          this.probeSharedPeers(cx);
          // Connected again (another copy or Herdr's own sidebar may have re-paired it): its
          // reconnect record has served, unless a reconnect of this copy's is still running.
          let repaired = false;
          for (const machine of this.machines) {
            if (machine.state !== "connected" || !Object.hasOwn(this.reconnecting, machine.name)) continue;
            if (this.reconnecting[machine.name].busy) continue;
            delete this.reconnecting[machine.name];
            repaired = true;
          }
          if (repaired) localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
          // Reconcile stable machine IDs (renames, recycled names, removed focused machine) & explicit reconnect migration.
          let pr = this.prefs();
          if (this._pendingMigration) {
            const mig = this._pendingMigration;
            const liveNew = this.machines.find((m) => m.name === mig.name && m.id && m.id !== mig.oldId);
            if (liveNew) {
              pr = migrateMachineIdentity(pr, mig.oldId, liveNew.id, mig.name);
              this._pendingMigration = null;
            }
          }
          const rec = reconcilePrefsWithMachines(pr, this.machines, spaces().map((s) => s.machine), { machinesLoaded: true });
          if (rec.changed || pr !== this.prefs()) this.savePrefs(rec.prefs);
        }
      } catch {}
      finally {
        this._machinesBusy = false;
        cx.notify();
      }
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    if (machine?.id) this._pendingMigration = { name, oldId: machine.id };
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  openIsolationDialog(machineName) {
    const name = String(machineName ?? "").trim();
    if (!name) return;
    const metaMap = normalizeMachineMetaMap(shared(MACHINE_META_KEY));
    const machineObj = this.machines.find((m) => m.name === name)
      ?? metaMap[name]
      ?? null;
    if (!machineObj?.target) {
      notify({
        title: "暂无法读取远端连接信息",
        body: `请先在 Machines 设置中确认 ${names.machine(name)} 的连接状态。`,
        level: "warning",
        timeout: 2800,
      });
      return;
    }
    const currentSession = String(machineObj.session ?? "").trim();
    const displayName = names.machine(name);
    const meta = metaMap[name] ?? null;
    const peerProbe = this.peerProbes[name]
      ?? (meta?.peerProbeOk ? { ok: true, peerCount: meta.peerCount, peers: meta.peers } : null);
    const peerRisk = classifySharedDefaultRisk(machineObj, peerProbe);
    const candidates = collectCarryOverCandidates(
      name,
      {
        terminals: terminals(),
        agents: agents(),
        panes: panes(),
        spaces: spaces(),
        catalogLinks: this.sessions?.catalog?.links ?? null,
      },
      { defaultChecked: !peerRisk.isMultiPeer },
    );
    const subtitle = peerRisk.isMultiPeer
      ? `检测到 ${peerRisk.peerCount} 人共享 default（${peerRisk.peers.join("、")}）。切换仅新建你的独立实例，绝不触碰原 default 中的他人进程。`
      : "切换后将在远端启用独立 herdr-core 实例，彻底隔离他人的活终端与标签页，绝不触碰原 default 中正在运行的进程。";
    naming({
      title: `隔离远端 Session · ${displayName}`,
      subtitle,
      placeholder: "输入专属 Session 名（如个人英文名）",
      value: currentSession || defaultIsolatedSessionName(home()),
      switchSession: true,
      candidates,
      peerRisk,
      dialogWidth: candidates.length ? 496 : 440,
      dialogHeight: candidates.length ? Math.min(540, 316 + Math.min(candidates.length, 5) * 42) : 276,
      machine: {
        name: machineObj.name,
        id: machineObj.id || null,
        target: machineObj.target,
        via: Boolean(machineObj.via),
        temporary: Boolean(machineObj.temporary),
        session: currentSession || null,
      },
    });
  }

  async restoreCarriedSessions(name, carryOver, cx) {
    const items = Array.isArray(carryOver) ? carryOver : [];
    if (!items.length) return { restoredCount: 0, failedCount: 0 };
    let ready = false;
    for (let i = 0; i < 48; i++) {
      if ((machines() ?? []).some((m) => m.name === name && m.layout === "ready")) {
        ready = true;
        break;
      }
      await cx.sleep(250);
    }
    if (!ready) return { restoredCount: 0, failedCount: items.length };

    const groups = groupCarryOverBySpace(items);
    let restoredCount = 0;
    let failedCount = 0;
    for (const group of groups) {
      const existing = group.cwd
        ? (spaces() ?? []).find((s) => s.machine === name && s.folder === group.cwd)
        : null;
      let spaceId = existing?.id ?? null;
      let startIdx = 0;
      if (!spaceId) {
        const first = group.items[0];
        const argv = first ? buildRemoteCarryOverShellArgv(first.resumeArgv, first.cwd) : null;
        const beforeIds = new Set((spaces() ?? []).filter((s) => s.machine === name).map((s) => s.id));
        try {
          run("space.new", {
            machine: name,
            ...(group.cwd ? { folder: group.cwd } : {}),
            ...(group.spaceName ? { name: group.spaceName } : {}),
            ...(argv ? { argv, tab: String(first.title || "").slice(0, 44) } : {}),
            focus: false,
          });
        } catch {
          failedCount += group.items.length;
          continue;
        }
        for (let w = 0; w < 34; w++) {
          await cx.sleep(120);
          const created = (spaces() ?? []).find((s) => s.machine === name && !beforeIds.has(s.id));
          if (created?.id) {
            spaceId = created.id;
            break;
          }
        }
        if (!spaceId) {
          failedCount += group.items.length;
          continue;
        }
        restoredCount += 1;
        startIdx = 1;
      }
      for (let j = startIdx; j < group.items.length; j++) {
        const item = group.items[j];
        const argv = buildRemoteCarryOverShellArgv(item.resumeArgv, item.cwd);
        try {
          run("tab.new", {
            space: spaceId,
            ...(item.cwd ? { folder: item.cwd } : {}),
            ...(argv ? { argv } : {}),
            ...(item.title ? { name: String(item.title).slice(0, 44) } : {}),
            focus: false,
          });
          restoredCount += 1;
        } catch {
          failedCount += 1;
        }
        if (j + 1 < group.items.length) await cx.sleep(120);
      }
    }
    return { restoredCount, failedCount };
  }

  switchMachineSession(machine, sessionName, cx, carryOver = []) {
    const plan = buildSwitchSessionPlan(machine, sessionName);
    if (plan.noop) {
      notify({ title: "Session 未变更", body: plan.reason, level: "info", timeout: 2400 });
      return;
    }
    const name = plan.name;
    if (this.reconnecting[name]?.busy) {
      notify({ title: "设备正在重连中", body: `${names.machine(name)} 正在执行连接操作，请稍候。`, level: "warning", timeout: 2400 });
      return;
    }
    if (machine?.id) this._pendingMigration = { name, oldId: machine.id };
    const nextMachine = { ...machine, session: plan.targetSession || undefined };
    const state = this.reconnecting[name] = { machine: nextMachine, removed: false, busy: true, error: null };
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const ask = async (args) => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't switch session.");
          }
        };
        await ask(plan.rmArgs);
        state.removed = true;
        localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        await ask(plan.addArgs);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
        delete this.peerProbes[name];
        if (this.dismissedSharedHosts.delete(name)) {
          try { localStorage.setItem(SHARED_DISMISSED_KEY, JSON.stringify([...this.dismissedSharedHosts])); } catch {}
        }
        const selectedCarry = Array.isArray(carryOver) ? carryOver : [];
        if (selectedCarry.length > 0) {
          const { restoredCount, failedCount } = await this.restoreCarriedSessions(name, selectedCarry, cx);
          const sessLabel = plan.targetSession ? `@${plan.targetSession}` : "default";
          notify({
            title: plan.targetSession ? `已切换到专属 Session @${plan.targetSession}` : "已切回共享 default",
            body: failedCount > 0
              ? `已切换到 ${sessLabel}，已自动随迁恢复 ${restoredCount} 个自有会话（${failedCount} 个待手动打开，原 default 他人进程未受影响）`
              : `已切换到专属 Session ${sessLabel}，已自动随迁恢复 ${restoredCount} 个自有会话（原 default 他人进程未受影响）`,
            level: "info",
            timeout: 4200,
          });
        } else {
          notify({
            title: plan.targetSession ? `已切换到专属 Session @${plan.targetSession}` : "已切回共享 default",
            body: `${names.machine(name)} 已重新连接，置顶与分组已自动保留。`,
            level: "info",
            timeout: 3200,
          });
        }
      } catch (e) {
        state.error = String(e?.message ?? e);
        state.busy = false;
        notify({
          title: "切换远端 Session 失败",
          body: `${names.machine(name)}: ${state.error}`,
          level: "error",
          timeout: 4500,
        });
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    let parsedKey = null;
    try { parsedKey = JSON.parse(key); } catch { return; }
    if (!Array.isArray(parsedKey) || parsedKey.length < 2) return;
    const [on, cwd] = parsedKey;
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      // Two reads: a folder name may itself contain a newline.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on, timeout: 15000 }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on, timeout: 15000 }),
      );
      if (r.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on, timeout: 15000 }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on, timeout: 15000 }),
      );
      const name = repoName(repo);
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), top, linked: repo !== `${top}/.git` };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  // The menus are this mod again, as a popup (menu.js). A popup is as tall as its items; height is only the most.
  menu(kind, target = {}) {
    openMenu(kind, target, this.keys);
  }

  // Key commands, e.g. "cmd-shift-n": "spaces-sidebar.new-folder" in keys.json.
  command(name) {
    if (name === "new-folder") openTargetDialog({ kind: "folder", machine: here() });
    else if (name === "new-space") openTargetDialog({ kind: "space", machine: here() });
    else if (name === "layout-locked") notify({ title: "Layout locked", message: "Herdr stays on the Power Tools layout.", level: "info" });
    else if (name === "dev-servers") {
      const s = spaces().find((s) => s.active);
      if (s) this.menu("ports", { id: s.id, on: s.machine ?? null });
    }
    else if (name === "fold-all" || name === "unfold-all") this.change((m) => model.folders(m).forEach((f) => model.setFolded(m, f.id, name === "fold-all")));
  }

  change(fn) {
    const m = model.load();
    fn(m);
    model.save(m);
  }

  // What a space's place in the folders is remembered by: its repo, else its folder; nothing at home.
  // `loc`: its spaceLocations() entry.
  projectKey(w, loc) {
    const k = loc.key;
    const g = this.git[k];
    if (g) return `repo:${g.repo}`;
    const dir = (loc.cwd ?? "").replace(/\/+$/, "");
    if (!dir || (!w.named && w.name === "~") || (!w.machine && dir === home().replace(/\/+$/, ""))) return null;
    return `dir:${k}`;
  }

  orderingDue(now) {
    if (!this.syncing) return false;
    for (const [mk, { at }] of this.syncing) {
      if (now - at >= 1000 && machines().some((m) => (m.name ?? "") === mk && m.layout === "ready")) return true;
    }
    return false;
  }

  // The sidebar top to bottom, from the folders' model: [{ r, kids }] for a space and the worktree
  // spaces under it, [{ f, members }] for a folder. Brings the model up to date with the spaces there
  // are, and the real space order in line with it.
  arrange() {
    const sp = spaces(), now = Date.now();
    const { locations } = spaceLocations(sp, panes());
    const loc = (w) => locations.get(w.id);
    const ready = (w) => this.shown.has(w.id) || loc(w).key in this.git || now - (this.born[w.id] ??= now) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[loc(w).key] ?? null }));
    const byId = new Map(list.map((r) => [r.w.id, r]));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => Boolean(r.g?.linked && mains.has(r.g.repo));
    const keys = {};
    for (const r of list) keys[r.w.id] = this.projectKey(r.w, loc(r.w));
    this.keys = keys;
    this.stackMap = {};
    for (const r of list) this.stackMap[r.w.id] = this.stacksOf(r.w, r.g?.top ?? loc(r.w).cwd);

    const m = model.load();
    // New spaces, once their git is known (or isn't coming): next to their repo's space, else where
    // their project was filed, else last.
    this.unplaced = false;
    for (const r of list) {
      if (model.has(m, r.w.id)) continue;
      if (!(loc(r.w).key in this.git) && now - (this.born[r.w.id] ??= now) <= 1500) {
        this.unplaced = true;
        continue;
      }
      const main = nested(r) ? list.find((o) => o.g && !o.g.linked && o.g.repo === r.g.repo && model.has(m, o.w.id)) : null;
      if (!main || !model.moveSpace(m, r.w.id, { folder: model.folderOf(m, main.w.id)?.id ?? null, after: main.w.id })) model.admit(m, r.w.id, keys[r.w.id]);
    }
    // A loose space that went into a filed project (a cd) joins that project's folder. Only a change
    // seen while this runs counts: after a restart, spaces stay where they were left.
    const last = {};
    for (const r of list) {
      const id = r.w.id, known = loc(r.w).key in this.git, before = this.lastKey[id];
      last[id] = known ? keys[id] : before;
      if (!known || before === undefined || !keys[id] || keys[id] === before) continue;
      const f = model.folder(m, m.projects[keys[id]]);
      if (f && m.root.includes(id) && !nested(r)) model.moveSpace(m, id, { folder: f.id });
    }
    this.lastKey = last;
    // A filed space keeps its project remembered there, also when what names the project changes
    // (its folder becomes a repo).
    for (const f of model.folders(m)) for (const id of f.spaces) {
      const r = byId.get(id);
      if (r && keys[id] && loc(r.w).key in this.git) m.projects[keys[id]] ??= f.id;
    }
    // Closed spaces leave, once it's sure they're closed and not just unlisted while a layout loads.
    for (const k of machines()) {
      if (k.layout === "ready") this.readySince[k.name ?? ""] ??= now;
      else delete this.readySince[k.name ?? ""];
    }
    const live = new Set(sp.map((w) => w.id));
    const listed = new Set(sp.map((w) => w.machine ?? ""));
    model.prune(m, (id) => {
      const on = machineOf(id) ?? "";
      return !live.has(id) && listed.has(on) && now - (this.readySince[on] ?? Infinity) > QUIET;
    });
    model.save(m);

    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    const node = (id) => {
      const r = byId.get(id);
      if (!r || nested(r)) return null;
      let kids = [];
      if (r.g && !r.g.linked && !placed.has(r.g.repo)) {
        placed.add(r.g.repo);
        kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      }
      return { r, kids };
    };
    const top = [];
    for (const e of m.root) {
      if (typeof e === "string") {
        const n = node(e);
        if (n) top.push(n);
      } else top.push({ f: e, members: e.spaces.map(node).filter(Boolean) });
    }
    // Still waiting for their git: last meanwhile.
    for (const r of list) {
      const n = model.has(m, r.w.id) ? null : node(r.w.id);
      if (n) top.push(n);
    }

    // The real order: the sidebar's, within each machine's block. Write a machine's order only when
    // this screen's own order for it changes, never because the real order changed (e.g. another
    // screen writing): each screen keeps its own "space.folders", so reacting to real-order changes
    // would loop. And write only what changed in this sidebar: the spaces that moved between its
    // last order and the new one (a new space placed before older ones, a cd under a repo or into a
    // folder, a drag) go right after the space above them, and the rest of the real order stays. A
    // closed space or a new one at the end (Herdr opens it last) moves nothing. With one screen the real
    // order is its last order, so this gives the sidebar's order exactly; with two, a change on one
    // screen no longer rewrites the other's whole arrangement (and one another screen wrote before it
    // quit stays until this screen starts again). On start there is no last order, so
    // the whole block is written. A move refused because that machine's layout was not ready is
    // retried once after 1 s; a write that later loses a sync conflict is not retried (the other
    // screen's layout wins).
    const flat = [];
    for (const e of top) for (const n of e.f ? e.members : [e]) flat.push(n.r, ...n.kids);
    const emitted = new Set(flat.map((r) => r.w.id));
    for (const r of list) if (!emitted.has(r.w.id)) flat.push(r);
    this.targets ??= new Map();
    this.syncing ??= new Map();
    const readySet = new Set(machines().filter((m) => m.layout === "ready").map((m) => m.name ?? ""));
    const blocks = [...new Set(sp.map((w) => w.machine ?? null))];
    const blockSet = new Set(blocks.map((on) => on ?? ""));
    for (const mk of this.syncing.keys()) if (!blockSet.has(mk) && readySet.has(mk)) this.syncing.delete(mk);
    const runFrom = new Map(); // machine -> the order the write is from (null: write the whole block)
    for (const on of blocks) {
      const mk = on ?? "";
      const own = list.filter((r) => (r.w.machine ?? null) === on);
      const have = own.map((r) => r.w.id);
      const want = flat.filter((r) => (r.w.machine ?? null) === on).map((r) => r.w.id);
      const settled = readySet.has(mk) && own.every((r) => model.has(m, r.w.id) && (!loc(r.w).cwd || loc(r.w).key in this.git));
      const last = this.targets.get(mk);
      let changed = false;
      if (settled) {
        const wantKey = JSON.stringify(want);
        if (wantKey !== last) {
          this.targets.set(mk, wantKey);
          changed = true;
        }
      }
      // A write has landed when what it moves sits right after the space above it here (the block's
      // start for the first): the rest may differ, written by another screen.
      const landed = (from) => {
        const moved = moving(from, want, have);
        return want.every((id, k) => !moved.has(id) || have.indexOf(id) === (k > 0 ? have.indexOf(want[k - 1]) + 1 : 0));
      };
      const pending = this.syncing.get(mk);
      if (changed) {
        let from = null;
        if (last) { try { from = JSON.parse(last); } catch { from = null; } }
        if (!landed(from)) {
          this.syncing.set(mk, { at: now, from });
          runFrom.set(on, from);
        } else this.syncing.delete(mk);
      } else if (pending && landed(pending.from)) {
        this.syncing.delete(mk);
      } else if (settled && pending && now - pending.at >= 1000) {
        this.syncing.delete(mk);
        runFrom.set(on, pending.from);
      }
    }
    // Simulate the batch so later indexes include earlier moves.
    const order = sp.map((w) => w.id);
    for (const [on, from] of runFrom) {
      const want = flat.filter((r) => (r.w.machine ?? null) === on).map((r) => r.w.id);
      const moved = moving(from, want, order.filter((x) => (byId.get(x).w.machine ?? null) === on));
      for (let k = 0; k < want.length; k++) {
        const id = want[k];
        if (!moved.has(id)) continue;
        const was = order.indexOf(id);
        order.splice(was, 1);
        const at = k > 0 ? order.indexOf(want[k - 1]) + 1 : order.findIndex((x) => (byId.get(x).w.machine ?? null) === on);
        order.splice(at < 0 ? was : at, 0, id);
        if (at >= 0 && at !== was) run("space.move", { id, index: at + 1 });
      }
    }
    return top;
  }

  // One machine's part of the sidebar (`only`; all of it when there is one machine): its loose
  // spaces, and its own folders. With one machine, that is this computer's folders.
  // `matchSet`: null (show all) or Set<spaceId> (search filter; temporarily unfolds matching folders in display only).
  // Returns [{ el, reveal }]: `reveal` marks what to bring into view for the active space.
  section(top, t, collapsed, only, matchSet = null, extraIndent = 0, machineRailX = null) {
    const mine = (n) => {
      if (!this.shown.has(n.r.w.id)) return false;
      if (only !== undefined && (n.r.w.machine ?? null) !== only) return false;
      if (!matchSet) return true;
      return matchSet.has(n.r.w.id) || n.kids.some((k) => matchSet.has(k.w.id));
    };
    const out = [];
    const block = (n, f, closes) => {
      const kids = n.kids.filter((k) => this.shown.has(k.w.id) && (!matchSet || matchSet.has(k.w.id) || matchSet.has(n.r.w.id)));
      const rows = [{ ...n.r, tree: null }, ...kids.map((k, j) => ({ ...k, tree: j === kids.length - 1 ? "└─" : "├─" }))];
      rows.forEach((r, j) => {
        const last = j === rows.length - 1;
        const at = { node: n.r.w.id, kids: n.kids.map((k) => k.w.id), folder: f?.id ?? null, first: j === 0, last, closes: closes && last, extraIndent, machineRailX };
        out.push({ el: collapsed ? this.compact(r, t) : this.row(r, t, at), reveal: r.w.active });
        if (!collapsed) {
          for (const el of this.agentRows(r.w, t, at)) out.push({ el, reveal: false });
        }
      });
    };
    for (const e of top) {
      if (!e.f) {
        if (mine(e)) block(e, null, false);
        continue;
      }
      if (e.f.on !== (only ?? null)) continue;
      const members = e.members.filter(mine);
      if (matchSet && members.length === 0) continue;
      const inside = members.flatMap((n) => [n.r.w, ...n.kids.map((k) => k.w)]);
      const displayFolded = matchSet ? false : e.f.folded;
      out.push({
        el: this.folderRow({ ...e.f, folded: displayFolded, _realFolded: e.f.folded }, inside, t, collapsed, extraIndent, machineRailX),
        reveal: displayFolded && inside.some((w) => w.active),
      });
      if (displayFolded) continue;
      if (!members.length) {
        if (!collapsed) out.push({ el: this.emptyRow(e.f, t, extraIndent, machineRailX), reveal: false });
        continue;
      }
      members.forEach((n, j) => block(n, e.f, j === members.length - 1));
      if (!collapsed && !matchSet) for (const el of this.unfiledRows(e.f, inside, t, extraIndent, machineRailX)) out.push({ el, reveal: false });
    }
    return out;
  }

  // Distinct urgency mark for machine & host-group headers (never confused with green connection dot).
  machineUrgencyMark(t, status) {
    if (!status || status === "idle") return null;
    if (status === "blocked") {
      return h_flex().h(16).px(4).flex_none().items_center().justify_center().rounded(4)
        .bg(tint(t.blocked, "26")).text_size(10).font_semibold().text_color(t.blocked).child("!");
    }
    if (status === "working") {
      return svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900);
    }
    if (status === "done") {
      return div().size(6).flex_none().rounded_full().bg(t.done);
    }
    return null;
  }

  // Render one machine block (header + optional guidance + spaces/loading/empty).
  renderMachineBlock(rec, { top, t, collapsed, inGroup, extraIndent, isFirst = false, searching, loadingFn, loadingRowFn, prefs }) {
    const m = rec.name;
    const repair = this.reconnecting[m];
    const machine = rec._rawMachine;
    const connected = rec.connected;
    const rebuilt = rec.rebuilt;
    const login = rec.needsLogin ? `hc machine login ${m}` : null;
    const shownM = rec.displayName;
    const shownLogin = login && `hc machine login ${shownM}`;
    const isFocused = Boolean(prefs.focusedMachine && prefs.focusedMachine.key === rec.key);
    const folded = isMachineRowFolded({ folded: this.folded.has(m), searching, isFocused });
    const machineChildIndent = collapsed ? 0 : extraIndent + 12;
    const machineRailX = collapsed ? null : (8 + extraIndent + 5);
    const mine = this.section(top, t, collapsed, m, rec.matchedSpaceIds, machineChildIndent, machineRailX);
    const isHot = !collapsed && !this.drag && this.hotMachine === rec.key;
    const iconSvg = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
    // Connection indicator stays docked on the machine icon (distinct from Agent urgency on the right).
    const connBadge = div().absolute().right(-2).bottom(-2).size(5).rounded(4).border_1().border_color(t.chrome)
      .bg(connected ? t.ansi2 : rec.isException ? t.blocked : t.dim);
    const iconWithConn = div().relative().flex_none().child(iconSvg).when(Boolean(m), (el) => el.child(connBadge));
    const urgMark = this.machineUrgencyMark(t, rec.urgentStatus);
    const isolatedSession = String(machine?.session ?? "").trim();
    const sharedDefault = isSharedDefaultSession(machine);
    const peerRisk = classifySharedDefaultRisk(machine, m ? (this.peerProbes[m] ?? null) : null);
    const machineMuted = Boolean(m && isMachineMuted(shared(MUTED_AGENTS_KEY), m));
    const rowTooltip = !m ? null
      : isolatedSession ? `${shownM} · 专属 Session @${isolatedSession}（已与共享 default 隔离）`
      : peerRisk.isMultiPeer ? `${shownM} · 共享 default（${peerRisk.peerCount}人：${peerRisk.peers.join(", ")}）· 点击隔离或右键静音`
      : peerRisk.kind === "solo-default" ? `${shownM} · default（当前仅 1 人接入）`
      : sharedDefault ? `${shownM} · default（右键可切换专属 Session 隔离）`
      : null;
    const divider = !collapsed && !inGroup && !isFirst
      ? [div().id(`machine-divider-${m ?? "local"}`).mx(8).mt(8).mb(4).h(1).flex_none().bg(tint(t.border, "70"))]
      : [];

    const head = h_flex()
      .id(`machine-${m ?? "local"}`)
      .on_mouse_down("right", () => this.menu("machine", {
        machine: m,
        key: rec.key,
        displayName: shownM,
        inGroup,
        machineObj: machine,
      }))
      .h(28)
      .flex_none()
      .when(!collapsed && !inGroup && isFirst, (el) => el.mt(2))
      .pl(collapsed ? 0 : 8 + extraIndent)
      .pr(collapsed ? 0 : 6)
      .gap(6)
      .items_center()
      .rounded(8)
      .text_size(12)
      .font_semibold()
      .text_color(rec.hasActiveSpace || isFocused || !folded || connected ? t.foreground : t.muted)
      .when(!collapsed && Boolean(rowTooltip), (el) => el.tooltip(rowTooltip))
      .when(collapsed, (el) => el.mt(4).w(RAIL_CELL).justify_center().rounded(6)
        .tooltip(login ? `${shownM} needs a login: run ${shownLogin}. Click for Copy.` : m ? `${shownM} · ${connected ? "connected" : (rec.state || "asleep").replace(/_/g, " ")}${isolatedSession ? ` · @${isolatedSession}` : ""}${rec.spaceCount ? ` · ${rec.spaceCount} spaces` : ""}` : "This computer"))
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_hover((hovered, cx) => {
        const next = hovered ? rec.key : this.hotMachine === rec.key ? null : this.hotMachine;
        if (next !== this.hotMachine) { this.hotMachine = next; cx.notify(); }
      })
      .on_mouse_down("left", () => { this._mouseDownGuard = true; })
      .on_mouse_up("left", () => { this._mouseDownGuard = false; })
      .on_click((_e, cx) => {
        this._mouseDownGuard = false;
        if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
        if (searching || isFocused) return;
        folded ? this.folded.delete(m) : this.folded.add(m);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        cx.notify();
      })
      .when(!collapsed && !searching && !isFocused, (el) => el.child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim)))
      .when(rec.logoutWarning, (el) => el.child(div().id(`machine-logout-${m}`)
        .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
        .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add-isolated", kind: "dialog", width: 560 }); }).child("⚠")))
      .child(iconWithConn)
      .when(!collapsed, (el) => el
        .child(div().flex_1().min_w(0).truncate().child(shownM))
        .when(Boolean(isolatedSession) && !isHot, (el) => el.child(div().flex_none().max_w(72).truncate().text_size(11).font_normal().text_color(t.dim).child(`@${isolatedSession}`)))
        .when(peerRisk.isMultiPeer && connected && !machineMuted && !isHot, (el) => el.child(h_flex()
          .id(`machine-shared-${m}`).h(16).px(6).flex_none().items_center().rounded(4).cursor_pointer()
          .bg(tint(t.working, "1F")).text_color(t.working).text_size(10).font_medium()
          .hover((s) => s.bg(tint(t.working, "33")))
          .tooltip(`${peerRisk.peers.join(", ")} · 点击立即切换专属 Session 隔离`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.openIsolationDialog(m); })
          .child(`共享·${peerRisk.peerCount}人`)))
        .when(machineMuted && !isHot, (el) => el.child(div().flex_none().text_size(11).font_normal().text_color(t.dim).child("静音")))
        .when(rec.pinned && !isHot, (el) => el.child(svg("mods/workspace-chrome/pin.svg").size(10.5).flex_none().text_color(t.dim)))
        .when(!connected && !rebuilt && !login, (el) => el.child(div().flex_none().text_size(11).font_normal().text_color(t.blocked).child((rec.state || "asleep").replace(/_/g, " "))))
        .when(rebuilt, (el) => el.child(h_flex().flex_none().gap(4).items_center().font_normal()
          .child(div().max_w(110).truncate().child(repair?.error || "rebuilt ·"))
          .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
            .hover((s) => s.text_color(t.foreground))
            .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
            .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
            .child(repair?.busy ? "Connecting…" : "Connect"))))
        .when(isHot && !rebuilt, (el) => el
          .child(h_flex().id(`machine-focus-${m ?? "local"}`).size(18).flex_none().rounded(4).items_center().justify_center()
            .text_color(isFocused ? t.accent : t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground))
            .tooltip(isFocused ? "退出单机聚焦" : `仅看 ${shownM}`)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.savePrefs(setFocusedMachine(this.prefs(), isFocused ? null : { key: rec.key, name: m }));
              cx.notify();
            })
            .child(svg("mods/workspace-chrome/layers.svg").size(11.5)))
          .when(!rec.isLocal, (x) => x.child(h_flex().id(`machine-pin-${m}`).size(18).flex_none().rounded(4).items_center().justify_center()
            .text_color(rec.pinned ? t.accent : t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground))
            .tooltip(rec.pinned ? "取消置顶" : "置顶此机")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.savePrefs(togglePinMachine(this.prefs(), rec.key));
              cx.notify();
            })
            .child(svg(`mods/workspace-chrome/${rec.pinned ? "pin-off" : "pin"}.svg`).size(11.5))))
          .when(connected, (x) => x.child(h_flex().id(`machine-add-${m ?? "local"}`).size(18).flex_none().rounded(4).items_center().justify_center()
            .text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground))
            .tooltip(`在 ${shownM} 新建 Space`)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); })
            .child(svg("mods/workspace-chrome/plus.svg").size(11.5)))))
        .when(rec.spaceCount > 0, (el) => el.child(h_flex().h(16).px(6).flex_none().items_center().justify_center().rounded(8).bg(t.raised).text_size(11).font_normal().text_color(t.dim).child(String(rec.spaceCount))))
        .when(Boolean(urgMark), (el) => el.child(urgMark)));

    const empty = h_flex().relative().id(`machine-new-${m ?? "local"}`).h(28).flex_none()
      .pl(collapsed ? 0 : 8 + machineChildIndent).pr(collapsed ? 0 : 8).gap(8).items_center().rounded(8)
      .text_size(12).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(() => run("space.new", { machine: m ?? "" }))
      .when(!collapsed && machineRailX != null, (el) => el.child(treeRail(machineRailX, t)))
      .when(collapsed, (el) => el.w(RAIL_CELL).rounded(6).justify_center().tooltip(`New space on ${shownM}`)
        .child(h_flex().size(18).rounded(6).border_1().border_color(t.dim).items_center().justify_center()
          .child(svg("mods/workspace-chrome/plus.svg").size(10))))
      .when(!collapsed, (el) => el.child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there"));

    if (!collapsed && rebuilt) return { items: [...divider, head], activeOffset: -1 };
    const cell = collapsed ? railCell : (el) => el;
    const guidance = !collapsed && login ? [v_flex().relative().pl(8 + machineChildIndent).pr(8).pb(6).gap(4).flex_none()
      .when(machineRailX != null, (el) => el.child(treeRail(machineRailX, t)))
      .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().tooltip(shownLogin).text_size(11).text_color(t.muted).child(shownLogin))
        .child(div().id(`machine-login-copy-${m}`).flex_none().px(6).py(2).rounded(4)
          .text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
          .child(this.copiedLogin === login ? "Copied" : "Copy")))] : [];
    const body = folded ? [] : (mine.length ? mine.map((p) => p.el) : (searching ? [] : [loadingFn(m) ? loadingRowFn(m, machineChildIndent, machineRailX) : cell(empty)]));
    const items = [...divider, cell(head), ...guidance, ...body];
    const first = folded ? -1 : mine.findIndex((p) => p.reveal);
    const activeOffset = first >= 0 ? divider.length + 1 + guidance.length + first : (folded && rec.hasActiveSpace ? divider.length : -1);
    return { items, activeOffset };
  }

  // Render a Host/Custom Group entry (collapsed shows total spaces + urgent mark + account count; expanded shows active + local idle drawer).
  renderHostGroupBlock(group, ctx) {
    const { t, collapsed, searching, isFirst = false } = ctx;
    if (collapsed) {
      // Narrow rail stays clean: render member machines directly as compact rail icons.
      const items = [];
      let activeOffset = -1;
      for (const m of [...group.activeMembers, ...group.idleMembers]) {
        const sub = this.renderMachineBlock(m, { ...ctx, inGroup: true, extraIndent: 0, isFirst: false });
        if (activeOffset < 0 && sub.activeOffset >= 0) activeOffset = items.length + sub.activeOffset;
        items.push(...sub.items);
      }
      return { items, activeOffset };
    }
    const urgMark = this.machineUrgencyMark(t, group.urgentStatus);
    const allMembers = [...group.activeMembers, ...group.idleMembers];
    const divider = !isFirst
      ? [div().id(`host-group-divider-${group.id}`).mx(8).mt(8).mb(4).h(1).flex_none().bg(tint(t.border, "70"))]
      : [];
    const head = h_flex()
      .id(`host-group-${group.id}`)
      .mt(isFirst ? 2 : 0)
      .h(28)
      .flex_none()
      .pl(8)
      .pr(6)
      .gap(6)
      .items_center()
      .rounded(8)
      .text_size(12)
      .font_semibold()
      .text_color(group.hasActiveSpace || !group.folded || group.activeMembers.length > 0 ? t.foreground : t.muted)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("right", () => this.menu("host-group", {
        groupId: group.id,
        rawLabel: group.rawLabel,
        displayLabel: group.displayLabel,
        groupKind: group.groupKind,
        memberNames: allMembers.map((m) => m.name).filter(Boolean),
      }))
      .on_click((_e, cx) => {
        if (searching) return;
        this.savePrefs(toggleFoldGroup(this.prefs(), group.id));
        cx.notify();
      })
      .child(svg(`mods/workspace-chrome/chevron-${group.folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
      .child(svg("mods/workspace-chrome/server.svg").size(13).flex_none().text_color(group.hasException ? t.blocked : t.dim))
      .child(div().flex_1().min_w(0).truncate().child(group.displayLabel))
      .when(group.pinned, (el) => el.child(svg("mods/workspace-chrome/pin.svg").size(10.5).flex_none().text_color(t.dim)))
      .child(h_flex().h(16).px(6).flex_none().items_center().justify_center().rounded(8).bg(t.raised).text_size(11).font_normal().text_color(t.dim).child(group.totalSpaces > 0 ? `${group.totalCount} 台 · ${group.totalSpaces}` : `${group.totalCount} 台`))
      .when(group.hasException && !urgMark, (el) => el.child(div().flex_none().text_size(11).text_color(t.blocked).child("⚠")))
      .when(Boolean(urgMark), (el) => el.child(urgMark));

    if (group.folded) {
      return { items: [...divider, head], activeOffset: group.hasActiveSpace ? divider.length : -1 };
    }
    const items = [...divider, head];
    let activeOffset = -1;
    for (const m of group.activeMembers) {
      const sub = this.renderMachineBlock(m, { ...ctx, inGroup: true, extraIndent: 12, isFirst: false });
      if (activeOffset < 0 && sub.activeOffset >= 0) activeOffset = items.length + sub.activeOffset;
      items.push(...sub.items);
    }
    if (group.idleMembers.length > 0) {
      const idleOpen = group.idleOpen;
      const drawerHead = h_flex()
        .id(`group-idle-${group.id}`)
        .h(24)
        .flex_none()
        .pl(20)
        .pr(6)
        .gap(6)
        .items_center()
        .rounded(6)
        .text_size(11)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.muted))
        .on_click((_e, cx) => {
          const pr = this.prefs();
          this.savePrefs({ ...pr, groupIdleOpen: { ...pr.groupIdleOpen, [group.id]: !idleOpen } });
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${idleOpen ? "down" : "right"}.svg`).size(10.5).flex_none())
        .child(div().flex_1().truncate().child(`其他账号 (${group.idleMembers.length})`));
      items.push(drawerHead);
      if (idleOpen) {
        for (const m of group.idleMembers) {
          const sub = this.renderMachineBlock(m, { ...ctx, inGroup: true, extraIndent: 12, isFirst: false });
          if (activeOffset < 0 && sub.activeOffset >= 0) activeOffset = items.length + sub.activeOffset;
          items.push(...sub.items);
        }
      }
    }
    return { items, activeOffset };
  }

  // The rows, under a smart grouped/focusable presentation layer once any remote machine is known.
  // Layer 1: `arrange()` ALWAYS runs on full unfiltered spaces (never perturbed by search/focus/folding!).
  grouped(t, collapsed) {
    const top = this.arrange();
    // Hide names: the folders' made-up names, distinct among them (names.js).
    this.fakeFolders = names.hidden() ? names.folderNames(top.filter((e) => e.f).map((e) => e.f)) : null;
    this.activeAt = -1;
    this._visibleEntries = [];
    this._batchEntryById = this.buildBatchEntryMap(top);
    if (this.selected.size) this.selected = pruneSelection(this.selected, this._batchEntryById);

    const sp = spaces();
    const ms = machines();
    const prefs = this.prefs();
    const remote = [...new Set([
      ...sp.filter((s) => this.shown.has(s.id)).map((s) => s.machine).filter(Boolean),
      ...this.machines.map((m) => m.name).filter(Boolean),
      ...Object.keys(this.reconnecting),
    ])].sort();

    const loadingFn = (m) => {
      const mLayout = ms.find((k) => k.name === m)?.layout;
      return mLayout === "loading"
        || (!mLayout && this.machines.some((k) => k.name === m && k.state === "connected"))
        || sp.some((s) => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRowFn = (m, indent = 0, railX = null) => h_flex().relative().id(`machine-loading-${m ?? "local"}`).h(28).flex_none()
      .pl(collapsed ? 0 : 8 + indent).pr(collapsed ? 0 : 8).items_center().when(collapsed, (el) => el.justify_center())
      .when(!collapsed && railX != null, (el) => el.child(treeRail(railX, t)))
      .text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");

    if (!remote.length) {
      const q = String(this.searchQuery || "").trim().toLowerCase();
      let matchSet = null;
      if (q) {
        matchSet = new Set();
        const { locations } = spaceLocations(sp, panes());
        for (const s of sp) {
          const g = this.git[locations.get(s.id)?.key];
          const text = [names.space(s.name), g ? names.repo(g.name) : "", g?.branch ? names.branch(g.branch) : ""].join(" ").toLowerCase();
          if (text.includes(q)) matchSet.add(s.id);
        }
      }
      this.foldMachineNames = [];
      this.foldGroupIds = [];
      const all = this.section(top, t, collapsed, undefined, matchSet, 0);
      if (loadingFn(null) && !all.length) return { items: [loadingRowFn(null)], view: null };
      this.activeAt = all.findIndex((p) => p.reveal);
      return { items: all.map((p) => p.el), view: null };
    }

    // Build normalized machine records for Layer 2 (`buildMachineView`).
    const { locations } = spaceLocations(sp, panes());
    const unread = shared("agents.unread") ?? {};
    const mutedStore = normalizeMutedStore(shared(MUTED_AGENTS_KEY));
    const agentsByMachine = new Map();
    for (const a of this.visibleAgents ?? []) {
      if (isAgentMuted(mutedStore, a)) continue;
      const am = a.address?.includes("/") ? a.address.split("/")[0] : null;
      if (!agentsByMachine.has(am)) agentsByMachine.set(am, []);
      const effStatus = a.status === "idle" && unread[a.address] ? "done" : a.status;
      agentsByMachine.get(am).push(effStatus);
    }

    const folderNameBySpace = new Map();
    for (const e of top) {
      if (!e.f) continue;
      const fn = this.fakeFolders?.get(e.f.id) ?? e.f.name;
      for (const n of e.members) {
        folderNameBySpace.set(n.r.w.id, fn);
        for (const k of n.kids) folderNameBySpace.set(k.w.id, fn);
      }
    }

    const machineNames = [null, ...remote];
    const records = machineNames.map((m) => {
      const repair = this.reconnecting[m];
      const coreM = this.machines.find((k) => k.name === m) ?? repair?.machine ?? null;
      const layoutInfo = ms.find((k) => k.name === m);
      const mySpaces = sp.filter((s) => this.shown.has(s.id) && (s.machine ?? null) === m);
      const stList = agentsByMachine.get(m) ?? [];
      const urgentStatus = maxUrgencyStatus(stList);
      const urgentCount = stList.filter((s) => s === "blocked" || s === "done").length;
      const key = stableMachineKey(m, coreM, prefs.nameToId);
      const searchableSpaces = mySpaces.map((s) => {
        const g = this.git[locations.get(s.id)?.key];
        const parts = [
          names.space(s.name),
          folderNameBySpace.get(s.id) || "",
          g ? names.repo(g.name) : "",
          g?.branch ? names.branch(g.branch) : "",
        ];
        return { id: s.id, text: parts.filter(Boolean).join(" ") };
      });
      return {
        name: m,
        key,
        displayName: m ? names.machine(m) : "This computer",
        host: String(coreM?.host ?? "").trim().toLowerCase(),
        connected: !m || coreM?.state === "connected",
        layoutReady: !m || layoutInfo?.layout === "ready",
        loading: loadingFn(m),
        rebuilt: this.rebuilt(coreM) || Boolean(repair),
        reconnecting: Boolean(repair),
        needsLogin: coreM?.state === "needs_login",
        logoutWarning: coreM?.keeps_running_after_logout === false,
        state: coreM?.state || (m ? "asleep" : "connected"),
        spaceCount: mySpaces.length,
        hasActiveSpace: mySpaces.some((s) => s.active),
        urgentStatus,
        urgentCount,
        searchableSpaces,
        _rawMachine: coreM,
      };
    });

    const aliasGroupLabel = names.hidden()
      ? (rawLabel) => names.machine(rawLabel)
      : null;

    // Anti-misclick freeze: while dragging or pressing a row, keep prior structural grouping stable.
    let view;
    if ((this.drag || this._mouseDownGuard) && this._frozenPlan) {
      view = this._frozenPlan;
    } else {
      view = buildMachineView({
        records,
        prefs,
        machinesLoaded: this.machinesLoaded,
        searchQuery: this.searchOpen ? this.searchQuery : "",
        searchAllMachines: this.searchAllMachines,
        aliasGroupLabel,
      });
      this._frozenPlan = view;
    }

    this.foldMachineNames = machineNames;
    this.foldGroupIds = [...view.activeEntries, ...view.globalIdleEntries]
      .filter((entry) => entry.kind === "group")
      .map((entry) => entry.id);
    const ctx = { top, t, collapsed, searching: view.searching, loadingFn, loadingRowFn, prefs };
    const items = [];
    const appendEntry = (entry, isFirst = false) => {
      const res = entry.kind === "group"
        ? this.renderHostGroupBlock(entry, { ...ctx, isFirst })
        : this.renderMachineBlock(entry.machine, { ...ctx, inGroup: false, extraIndent: 0, isFirst });
      if (this.activeAt < 0 && res.activeOffset >= 0) this.activeAt = items.length + res.activeOffset;
      items.push(...res.items);
    };

    view.activeEntries.forEach((entry, idx) => appendEntry(entry, idx === 0));

    if (view.globalIdleEntries.length > 0 && !collapsed) {
      const open = view.idleDrawerOpen;
      const drawerHead = h_flex()
        .id("machines-idle-drawer")
        .mt(4)
        .h(28)
        .flex_none()
        .px(8)
        .gap(6)
        .items_center()
        .rounded(8)
        .text_size(12)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.muted))
        .on_click((_e, cx) => {
          const pr = this.prefs();
          this.savePrefs({ ...pr, idleDrawerOpen: !open });
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .child(div().flex_1().truncate().child(`其他设备 (${view.globalIdleMachineCount})`));
      items.push(drawerHead);
      if (open) {
        view.globalIdleEntries.forEach((entry, idx) => appendEntry(entry, idx === 0));
      }
    } else if (view.globalIdleEntries.length > 0 && collapsed) {
      // Narrow rail keeps compact icon access to idle machines too.
      for (const entry of view.globalIdleEntries) appendEntry(entry, false);
    }

    if (view.searching && items.length === 0 && !collapsed) {
      items.push(div().px(12).py(8).text_size(12).text_color(t.dim).child("没有匹配的设备或 Space"));
    }

    return { items, view };
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one. When the row is full, it
  // and the name both start from their text's width and give way in proportion.
  // Its tooltip (as sheet-side's) says it all: the repo, the branch and how far ahead and behind.
  // `pr`: beside a pull request it has no least width, so that the buttons stay on the row.
  gitTail(g, tree, name, t, id, pr) {
    const raw = g.branch ?? "detached";
    const fullName = name.toLowerCase();
    const emoji = EMOJI.exec(name)?.[0];
    const label = emoji ? name.slice(emoji.length).trim().toLowerCase() : fullName;
    const same = (a) => {
      const text = a.toLowerCase();
      return text === fullName || text === label;
    };
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    // Hide names: decided on the real names, drawn made up.
    const where = [repo && names.repo(repo), branch && names.branch(branch)].filter(Boolean).join(" \u00b7 ");
    const counts = [g.ahead > 0 ? `\u2191${g.ahead}` : "", g.behind > 0 ? `\u2193${g.behind}` : ""].filter(Boolean).join(" ");
    const full = [`${names.repo(g.name)} \u00b7 ${names.branch(raw)}`, counts].filter(Boolean).join(" ");
    return h_flex()
      .flex_auto()
      .min_w(where && !pr ? SIDE_MIN : 0)
      .when(pr, (el) => el.flex_shrink(100))
      .justify_end()
      .items_center()
      .text_size(12)
      .text_color(t.dim)
      // Only what is drawn carries the tooltip, not the empty room before it.
      .when(Boolean(where || counts), (el) => el.child(h_flex()
        .id(`git-${id}`)
        .min_w(0)
        .gap(6)
        .items_center()
        .tooltip(full)
        .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)))
        .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`\u2191${g.ahead}`)))
        .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`\u2193${g.behind}`)))));
  }

  // Where a drop would land: a line on a row's top or bottom edge.
  line(t, edge, inset) {
    const el = div().absolute().left(inset).right(0).h(2).rounded(4).bg(t.accent);
    return edge === "top" ? el.top(0) : el.bottom(0);
  }

  aim(next, cx) {
    if (JSON.stringify(next) === JSON.stringify(this.over)) return;
    this.over = next;
    cx.notify();
  }

  // The button went up on a row: a drop where the drag was aimed, else a click on what was pressed.
  release(cx, click) {
    const d = this.drag, o = this.over;
    this.drag = null;
    this.over = null;
    if (d && o) this.drop(d, o);
    else if (d && click) click(d);
    cx.notify();
  }

  drop(d, o) {
    this.change((m) => {
      if (d.kind === "folder") model.moveFolder(m, d.id, o.on === "end" ? {} : { [o.pos]: o.id });
      else {
        const dest = o.on === "end" ? { folder: null }
          : o.on === "space" ? { folder: o.folder, [o.pos]: o.id }
          : o.pos === "into" ? { folder: o.id, start: true }
          : { folder: null, [o.pos]: o.id };
        model.file(m, d.id, dest, { kids: d.kids, keys: this.keys });
      }
    });
  }

  // Creates a space on the chosen machine (home folder) and files it into the chosen folder.
  // Through `herdr-app do`, which says the new space's id (`run()` says nothing), so the space filed is
  // the one made here, not whichever new space shows up next. The target machine and folder unfold so it is seen.
  newSpaceTarget({ machine = null, folderId = null }, cx) {
    const on = machine ?? null;
    this.folded.delete(on);
    localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
    if (folderId) this.change((m) => model.setFolded(m, folderId, false));
    cx.spawn(async (cx) => {
      try {
        const dir = on
          ? (await exec("sh", ["-c", 'printf %s "$HOME"'], { on, timeout: 15000 })).stdout.trim()
          : home();
        if (!dir) throw new Error(`no home folder on ${on}`);
        const r = await exec("herdr-app", ["do", "space.new", "--folder", dir, "--machine", on ?? ""], { timeout: 30000 });
        let said = null;
        try { said = JSON.parse(r.stdout); } catch {}
        if (!said?.space) throw new Error(said?.error || r.stderr.trim() || "no space was made");
        // A space on another machine is known by "<machine>/<id>" here.
        const id = on && model.machineOf(said.space) === null ? `${on}/${said.space}` : said.space;
        if (folderId) this.change((m) => model.moveSpace(m, id, { folder: folderId }));
      } catch (e) {
        notify({ title: "New space failed", body: String(e?.message ?? e), level: "error" });
      }
      cx.notify();
    });
  }
  newSpaceIn(f, cx) {
    this.newSpaceTarget({ machine: f.on ?? null, folderId: f.id }, cx);
  }

  // A folder's header: click folds, drag reorders it, a space dropped on it goes in (on its top
  // edge: before it). Folded, it speaks for its spaces: how many, and a dot when one needs you.
  // Hovered (and nothing dragged), a + makes a new space in it.
  folderRow(f, inside, t, collapsed, extraIndent = 0, machineRailX = null) {
    const d = this.drag, o = this.over;
    const aimed = o?.on === "folder" && o.id === f.id;
    const into = aimed && o.pos === "into";
    const urgent = f.folded ? ["blocked", "done"].find((s) => inside.some((w) => w.status === s)) : null;
    const active = f.folded && inside.some((w) => w.active);
    const toggle = () => this.change((m) => model.setFolded(m, f.id, !(f._realFolded ?? f.folded)));
    const open = () => this.menu("folder", { id: f.id });
    const label = this.fakeFolders?.get(f.id) ?? f.name; // hide names
    if (collapsed)
      return railCell(h_flex()
        .id(`folder-${f.id}`)
        .relative()
        .w(RAIL_CELL)
        .h(28)
        .rounded(6)
        .justify_center()
        .items_center()
        .tooltip(f.folded && inside.length ? `${label} · ${inside.length}` : label)
        .when(active, (el) => el.bg(t.selected))
        .when(!active, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click(toggle)
        .on_mouse_down("right", open)
        .child(svg("mods/workspace-chrome/folder.svg").size(13).flex_none().text_color(f.folded ? t.muted : t.dim))
        .when(Boolean(urgent), (el) => el.child(div().absolute().right(5).text_color(tone(t, urgent)).child(glyph(urgent)))));
    return h_flex()
      .relative()
      .id(`folder-${f.id}`)
      .h(28)
      .flex_none()
      .pl(8 + extraIndent)
      .pr(8)
      .gap(8)
      .items_center()
      .rounded(8)
      .text_color(active ? t.foreground : t.muted)
      .when(into, (el) => el.bg(t.selected))
      .when(!into, (el) => el.hover((s) => s.bg(t.hover)))
      .when(Boolean(o) && d?.kind === "folder" && d.id === f.id, (el) => el.opacity(0.5))
      .when(aimed && o.pos === "before", (el) => el.child(this.line(t, "top", 0)))
      .when(aimed && o.pos === "after" && f.folded, (el) => el.child(this.line(t, "bottom", 0)))
      .when(machineRailX != null, (el) => el.child(treeRail(machineRailX, t)))
      .on_mouse_down("left", () => {
        this.drag = { kind: "folder", id: f.id, on: f.on };
        this.over = null;
      })
      .on_mouse_move((e, cx) => {
        const d = this.drag;
        if (!d) return;
        const y = e.local_position?.y ?? 0, h = e.bounds?.height ?? 0;
        let next = null;
        // Only among one machine's folders, and only that machine's spaces go in.
        if (d.on !== f.on) next = null;
        else if (d.kind === "folder") {
          if (d.id !== f.id) next = { on: "folder", id: f.id, pos: y < h / 2 ? "before" : "after" };
        } else if (!d.fixed) next = { on: "folder", id: f.id, pos: y < BEFORE_ZONE ? "before" : "into" };
        this.aim(next, cx);
      })
      .on_mouse_up("left", (_e, cx) => this.release(cx, (d) => { if (d.kind === "folder" && d.id === f.id) toggle(); }))
      .on_mouse_down("right", open)
      .child(h_flex().size(18).flex_none().items_center().justify_center()
        .child(svg("mods/workspace-chrome/folder.svg").size(14).flex_none().text_color(active ? t.muted : t.dim)))
      .child(div().flex_1().min_w(0).truncate().font_medium().child(label))
      .when(Boolean(urgent), (el) => el.child(div().flex_none().text_color(tone(t, urgent)).child(glyph(urgent))))
      .when(f.folded && inside.length > 0, (el) => el.child(div().flex_none().text_size(12).text_color(t.dim).child(String(inside.length))))
      .child(h_flex()
        .id(`folder-new-${f.id}`)
        .size(18)
        .mx(-3)
        .flex_none()
        .rounded(4)
        .items_center()
        .justify_center()
        .text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(f.on ? `New space in ${label}, on ${names.machine(f.on)}` : `New space in ${label}`)
        // Its own press: the row's would begin a drag, and the release would fold the folder.
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.newSpaceIn(f, cx); })
        .child(svg("mods/workspace-chrome/plus.svg").size(12)))
      .child(svg(`mods/workspace-chrome/chevron-${f.folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim));
  }

  // An open folder with nothing in it: somewhere to drop the first space.
  emptyRow(f, t, extraIndent = 0, machineRailX = null) {
    const o = this.over;
    const aimed = o?.on === "folder" && o.id === f.id;
    return h_flex()
      .relative()
      .id(`folder-empty-${f.id}`)
      .h(24)
      .flex_none()
      .pl(8 + extraIndent + INDENT + 27)
      .pr(8)
      .items_center()
      .rounded(8)
      .text_size(12)
      .text_color(t.dim)
      .when(aimed && o.pos === "into", (el) => el.bg(t.selected))
      .when(aimed && o.pos === "after", (el) => el.child(this.line(t, "bottom", 0)))
      .when(machineRailX != null, (el) => el.child(treeRail(machineRailX, t)))
      .on_mouse_move((_e, cx) => {
        const d = this.drag;
        if (!d) return;
        if (d.on !== f.on) this.aim(null, cx);
        else if (d.kind === "folder") this.aim(d.id === f.id ? null : { on: "folder", id: f.id, pos: "after" }, cx);
        else this.aim(d.fixed ? null : { on: "folder", id: f.id, pos: "into" }, cx);
      })
      .on_mouse_up("left", (_e, cx) => this.release(cx))
      .on_mouse_down("right", () => this.menu("folder", { id: f.id }))
      .child("No spaces");
  }

  // The room under the list: a drop there goes last, out of every folder. Right-click: new folder.
  tail(t) {
    return div()
      .relative()
      .id("spaces-tail")
      .flex_1()
      .min_h(18)
      .when(this.over?.on === "end", (el) => el.child(this.line(t, "top", 0)))
      .on_mouse_move((_e, cx) => {
        const d = this.drag;
        if (d) this.aim(d.fixed ? null : { on: "end" }, cx);
      })
      .on_mouse_up("left", (_e, cx) => this.release(cx))
      .on_mouse_down("right", () => this.menu("root"));
  }

  // Agents of a space under its row: priority order blocked > done > working > idle.
  // Folded groups default to active spaces open and all-idle spaces folded; long groups cap at 5 rows.
  agentRows(w, t, at) {
    const mine = this.agentsBySpace?.get(w.id) ?? [];
    const closed = this.sessions.closed(w.id);
    const total = mine.length + closed.length;
    if (!total) return [];
    const inset = (at.extraIndent || 0) + (at.folder ? INDENT : 0);
    const machineRailX = at.machineRailX ?? null;
    const spaceRailX = 8 + inset + 6;
    const store = shared(AGENT_FOLD_KEY);
    const pages = this.sessions.pages.get(w.id) ?? 1;
    const view = spaceRowsView(store, w.id, mine, closed, pages);
    if (view.folded) return [];
    const rows = view.live.map((a) => {
      const label = agentLabel(a);
      const shown = names.hidden() ? alias.label(label, a.program?.name) : label;
      const idle = a.status === "idle";
      const platform = String(a.program?.name ?? a.program?.key ?? "").trim();
      const selId = liveSelId(a.address);
      const isSelected = this.batchMode && this.selected.has(selId);
      const entry = this._batchEntryById.get(selId);
      if (entry) this._visibleEntries.push(entry);
      return h_flex()
        .relative()
        .id(`space-agent-${a.address}`)
        .h(24)
        .flex_none()
        .pl(8 + inset + 27)
        .pr(8)
        .gap(8)
        .items_center()
        .rounded(6)
        .when(machineRailX != null, (el) => el.child(treeRail(machineRailX, t)))
        .child(treeRail(spaceRailX, t, "65"))
        .when(isSelected, (el) => el.bg(tint(t.accent, "1f")))
        .when(!isSelected && a.focused, (el) => el.bg(t.selected))
        .when(!isSelected && !a.focused, (el) => el.hover((s) => s.bg(t.hover)))
        .cursor_pointer()
        .tooltip([names.space(w.name), shown, platform].filter(Boolean).join(" · "))
        .on_hover((hovered, cx) => {
          const next = hovered ? a.address : this.hotAgent === a.address ? null : this.hotAgent;
          if (next !== this.hotAgent) { this.hotAgent = next; cx.notify(); }
        })
        .on_click((e, cx) => {
          if (this.handleSessionSelectClick(e, selId, cx)) return;
          run("pane.focus", { pane: a.pane });
        })
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          openOverlay({ mod: "mark-agents-unread", kind: "popup", width: 248, props: { menu: { address: a.address } } });
        })
        .when(this.batchMode, (el) => el.child(this.batchCheckbox(isSelected ? "all" : "none", t, { id: `sel-${selId}`, tooltip: isSelected ? "取消勾选" : "勾选会话" })))
        .child(this.agentMark(t, a))
        .child(this.agentPlatform(a, t))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(idle ? t.muted : t.foreground).child(shown))
        .when(!this.batchMode, (el) => el.child(this.closeButton(a, label, t)));
    });
    for (const s of view.closed) {
      rows.push(this.closedRow(s, t, 8 + inset + 27, names.space(w.name), (cx) => this.sessions.open(s, w.id, cx), () => this.chooseSpace(s, w.id), { machineRailX, spaceRailX }));
    }
    const more = (id, icon, label, tip, act) => h_flex()
      .relative()
      .id(id)
      .h(24)
      .flex_none()
      .pl(8 + inset + 27)
      .pr(8)
      .gap(6)
      .items_center()
      .rounded(6)
      .when(machineRailX != null, (el) => el.child(treeRail(machineRailX, t)))
      .child(treeRail(spaceRailX, t, "65"))
      .cursor_pointer()
      .text_size(12)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => {
        this.scrollHoldUntil = Date.now() + 250;
        act();
        cx.notify();
      })
      .child(svg(`mods/workspace-chrome/chevron-${icon}.svg`).size(10).flex_none())
      .child(label);
    const showAll = (on) => setShared(AGENT_FOLD_KEY, setAgentFold(shared(AGENT_FOLD_KEY), w.id, { showAll: on }));
    if (view.hidden > 0) {
      const step = view.showAll ? Math.min(view.hidden, CLOSED_PAGE) : view.hidden;
      rows.push(more(`space-agent-more-${w.id}`, "down", `Show ${step} more`, `Show more of the ${total} sessions in ${names.space(w.name)}`, () => {
        if (view.showAll) this.sessions.pages.set(w.id, pages + 1);
        else showAll(true);
      }));
    }
    if (view.showAll && total > AGENT_VISIBLE_LIMIT) {
      rows.push(more(`space-agent-less-${w.id}`, "right", "Show less", `Show fewer sessions in ${names.space(w.name)}`, () => {
        this.sessions.pages.delete(w.id);
        showAll(false);
      }));
    }
    return rows;
  }

  // Multi-select & batch session helpers (Spaces sidebar).
  buildBatchEntryMap(top) {
    const map = new Map();
    for (const [spaceId, list] of (this.agentsBySpace ?? new Map()).entries()) {
      for (const a of list ?? []) {
        const selId = liveSelId(a.address);
        const label = agentLabel(a);
        map.set(selId, {
          selId,
          kind: "live",
          groupId: spaceId,
          spaceId,
          address: a.address,
          pane: a.pane ?? "",
          tab: a.tab ?? "",
          status: a.status ?? "idle",
          title: label,
          machine: model.machineOf(String(a.address ?? "")) ?? "",
          key: this.sessions.catalog.links[a.address] ?? "",
          agent: a.program?.key ?? "",
        });
      }
    }
    for (const [spaceId, list] of Object.entries(this.sessions.catalog.bySpace ?? {})) {
      for (const s of this.sessions.closed(spaceId) ?? list ?? []) {
        const selId = closedSelId(s.key);
        if (map.has(selId)) continue;
        map.set(selId, {
          selId,
          kind: "closed",
          groupId: spaceId,
          spaceId,
          item: s,
          machine: s.machine ?? "",
          title: s.title || s.id,
          key: s.key,
          agent: s.agent,
          id: s.id,
        });
      }
    }
    for (const e of top ?? []) {
      if (!e?.f) continue;
      const inside = (e.members ?? []).flatMap((n) => [n.r.w, ...(n.kids ?? []).map((k) => k.w)]);
      const groupId = unfiledId(e.f.id);
      for (const s of this.sessions.unfiled(e.f.id)) {
        const selId = closedSelId(s.key);
        if (map.has(selId)) continue;
        const candidates = inside.filter((w) => (w.machine ?? "") === (s.machine ?? "")).map((w) => w.id);
        map.set(selId, {
          selId,
          kind: "closed",
          groupId,
          spaceId: "",
          folderId: e.f.id,
          candidateSpaceIds: candidates,
          item: s,
          machine: s.machine ?? "",
          title: s.title || s.id,
          key: s.key,
          agent: s.agent,
          id: s.id,
        });
      }
    }
    return map;
  }

  visibleIdsForSpace(spaceId) {
    const mine = this.agentsBySpace?.get(spaceId) ?? [];
    const closed = this.sessions.closed(spaceId);
    if (!mine.length && !closed.length) return [];
    const store = shared(AGENT_FOLD_KEY);
    const pages = this.sessions.pages.get(spaceId) ?? 1;
    const view = spaceRowsView(store, spaceId, mine, closed, pages);
    if (view.folded) return [];
    return [...view.live.map((a) => liveSelId(a.address)), ...view.closed.map((s) => closedSelId(s.key))];
  }

  toggleBatchMode(cx) {
    if (this.batchMode) this.exitBatchMode(cx);
    else {
      this.batchMode = true;
      this.handle.focus();
      cx.notify();
    }
  }

  exitBatchMode(cx) {
    this.batchMode = false;
    this.selected = new Set();
    this.selectionAnchor = null;
    cx.notify();
  }

  toggleGroupSelect(visibleIds, cx) {
    this.scrollHoldUntil = Date.now() + 250;
    this.selected = toggleGroupSelection(this.selected, visibleIds);
    this.selectionAnchor = visibleIds[visibleIds.length - 1] ?? null;
    cx.notify();
  }

  handleSessionSelectClick(e, selId, cx) {
    const modKey = window()?.platform === "macos" ? Boolean(e?.modifiers?.platform) : Boolean(e?.modifiers?.control);
    const shiftKey = Boolean(e?.modifiers?.shift);
    if (!this.batchMode) {
      if (!modKey) return false;
      this.batchMode = true;
      this.selected = toggleSelectOne(this.selected, selId);
      this.selectionAnchor = selId;
      this.handle.focus();
      cx.notify();
      return true;
    }
    this.scrollHoldUntil = Date.now() + 250;
    if (shiftKey && this.selectionAnchor) {
      this.selected = selectRange(this.selected, this._visibleEntries, this.selectionAnchor, selId);
    } else {
      this.selected = toggleSelectOne(this.selected, selId);
      this.selectionAnchor = selId;
    }
    cx.notify();
    return true;
  }

  batchCheckbox(state, t, { id, tooltip = "", onClick = null } = {}) {
    const checked = state === "all";
    const partial = state === "partial";
    let box = h_flex()
      .id(id)
      .size(14)
      .flex_none()
      .rounded(4)
      .border_1()
      .items_center()
      .justify_center()
      .when(checked, (el) => el.bg(t.accent).border_color(t.accent))
      .when(partial, (el) => el.bg(tint(t.accent, "24")).border_color(t.accent))
      .when(!checked && !partial, (el) => el.bg(t.background).border_color(t.dim).hover((s) => s.border_color(t.accent)))
      .when(checked, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(9).flex_none().text_color(t.accent_foreground ?? t.solid_foreground)))
      .when(partial, (el) => el.child(svg("mods/workspace-chrome/minus.svg").size(9).flex_none().text_color(t.accent)));
    if (tooltip) box = box.tooltip(tooltip);
    if (onClick) {
      box = box
        .cursor_pointer()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); });
    }
    return box;
  }

  batchBar(t) {
    const sum = summarizeSelection(this.selected, this._batchEntryById);
    const busy = this.sessions.batchBusy;
    const danger = t.blocked ?? t.ansi1 ?? t.foreground;
    const actionBtn = (id, label, iconPath, enabled, spinning, opts, onAct) => {
      const active = enabled && !busy;
      return h_flex()
        .id(id)
        .flex_1()
        .min_w(0)
        .h(24)
        .px(6)
        .gap(4)
        .rounded(6)
        .border_1()
        .items_center()
        .justify_center()
        .text_size(11)
        .font_medium()
        .when(opts?.danger && active, (el) => el.bg(tint(danger, "1a")).border_color(tint(danger, "44")).text_color(danger).hover((s) => s.bg(tint(danger, "2a"))))
        .when(!opts?.danger && active, (el) => el.bg(t.background).border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)))
        .when(!active, (el) => el.bg(t.background).border_color(t.border).text_color(t.dim).opacity(0.45))
        .when(active, (el) => el.cursor_pointer().on_click((_e, cx) => { cx.stop_propagation(); onAct(cx); }))
        .child(spinning
          ? svg("mods/workspace-chrome/spinner.svg").size(10.5).flex_none().text_color(opts?.danger ? danger : t.working).spin(900)
          : svg(iconPath).size(10.5).flex_none())
        .child(div().truncate().child(label));
    };
    const breakdown = sum.total > 0
      ? [sum.liveCount ? `运行 ${sum.liveCount}` : "", sum.closedCount ? `历史 ${sum.closedCount}` : ""].filter(Boolean).join(" · ")
      : "勾选会话或组标题";
    return v_flex()
      .id("spaces-batch-bar")
      .flex_none()
      .mx(8)
      .mb(3)
      .px(8)
      .py(4)
      .gap(6)
      .rounded(8)
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .child(h_flex()
        .items_center()
        .gap(6)
        .text_size(11)
        .child(div().flex_none().font_semibold().text_color(t.foreground).child(`已选 ${sum.total}`))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(breakdown))
        .when(sum.total > 0 && !busy, (el) => el.child(div()
          .id("spaces-batch-clear")
          .flex_none()
          .px(4)
          .py(2)
          .rounded(4)
          .cursor_pointer()
          .text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.selected = new Set(); this.selectionAnchor = null; cx.notify(); })
          .child("清空")))
        .child(div()
          .id("spaces-batch-done")
          .flex_none()
          .px(6)
          .py(2)
          .rounded(4)
          .cursor_pointer()
          .font_medium()
          .text_color(t.accent)
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.exitBatchMode(cx))
          .child("完成")))
      .child(h_flex()
        .gap(6)
        .items_center()
        .child(actionBtn(
          "spaces-batch-open",
          sum.closedCount ? `启动(${sum.closedCount})` : "启动",
          "mods/spaces-sidebar/play.svg",
          sum.closedCount > 0,
          busy === "open",
          {},
          (cx) => this.sessions.batchOpen(sum.closedItems, cx, { onDone: this.sessions.onBatchDone }),
        ))
        .child(actionBtn(
          "spaces-batch-close",
          sum.liveCount ? `关闭(${sum.liveCount})` : "关闭",
          "mods/workspace-chrome/x.svg",
          sum.liveCount > 0,
          busy === "close",
          {},
          (cx) => this.sessions.batchClose(sum.liveItems, cx, { onDone: this.sessions.onBatchDone }),
        ))
        .child(actionBtn(
          "spaces-batch-delete",
          sum.total ? `删除(${sum.total})` : "删除",
          "mods/file-explorer/trash.svg",
          sum.total > 0,
          busy === "delete",
          { danger: true },
          (cx) => this.sessions.batchDelete([...sum.liveItems, ...sum.closedItems], cx, { onDone: this.sessions.onBatchDone }),
        )));
  }

  // What a space lists: its agents and its sessions that aren't open.
  rowsOf(spaceId) {
    return [...(this.agentsBySpace?.get(spaceId) ?? []), ...this.sessions.closed(spaceId)];
  }

  // Ends the session and closes its pane/tab (protecting the last tab of a Space). Always keeps a stable
  // clickable node mounted (toggling opacity only) so periodic redraws or hover jitter never drop a click.
  closeButton(a, title, t) {
    const slot = h_flex().size(18).flex_none().rounded(4).items_center().justify_center();
    if (this.sessions.closing.has(a.address) || this.sessions.deleting.has(a.address)) return slot.child(svg("mods/workspace-chrome/spinner.svg").size(10).flex_none().text_color(t.dim).spin(900));
    const shown = Boolean(a.focused || this.hotAgent === a.address);
    return slot
      .id(`space-agent-close-${a.address}`)
      .text_color(t.dim)
      .opacity(shown ? 1 : 0)
      .hover((s) => s.opacity(1).bg(t.hover).text_color(t.foreground))
      .tooltip("关闭会话")
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.hotAgent = a.address; })
      .on_click((_e, cx) => { cx.stop_propagation(); this.sessions.close(a, title, cx); })
      .child(svg("mods/workspace-chrome/x.svg").size(10));
  }

  // A session that isn't open: dimmed, with how long ago it was used where an open one has its ×.
  // Right-click: its menu, to resume it here or in another space (its space from then on).
  closedRow(s, t, indent, where, open, choose, { machineRailX = null, spaceRailX = null } = {}) {
    const program = this.sessions.programs[s.agent] ?? { name: s.agent };
    const shown = names.hidden() ? alias.label(s.title, program.name) : s.title;
    const opening = this.sessions.opening.has(s.key);
    const deleting = this.sessions.deleting.has(s.key);
    const busy = opening || deleting;
    const selId = closedSelId(s.key);
    const isSelected = this.batchMode && this.selected.has(selId);
    const entry = this._batchEntryById.get(selId);
    if (entry) this._visibleEntries.push(entry);
    return h_flex()
      .relative()
      .id(`space-session-${s.key}`)
      .h(24)
      .flex_none()
      .pl(indent)
      .pr(8)
      .gap(8)
      .items_center()
      .rounded(6)
      .when(machineRailX != null, (el) => el.child(treeRail(machineRailX, t)))
      .when(spaceRailX != null, (el) => el.child(treeRail(spaceRailX, t, "65")))
      .when(isSelected, (el) => el.bg(tint(t.accent, "1f")))
      .when(busy, (el) => el.opacity(0.65))
      .cursor_pointer()
      .when(!isSelected, (el) => el.hover((el) => el.bg(t.hover)))
      .tooltip([where, shown, program.name, deleting ? "正在彻底删除…" : opening ? "正在恢复…" : s.running ? "正在别处运行，先在那边退出才能恢复" : ""].filter(Boolean).join(" · "))
      .on_click((e, cx) => {
        if (this.handleSessionSelectClick(e, selId, cx)) return;
        if (!busy) open(cx);
      })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); if (!busy) choose(); })
      .when(this.batchMode, (el) => el.child(this.batchCheckbox(isSelected ? "all" : "none", t, { id: `sel-${selId}`, tooltip: isSelected ? "取消勾选" : "勾选会话" })))
      .child(h_flex().w(14).flex_none().items_center().justify_center()
        .when(busy, (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(deleting ? (t.blocked ?? t.ansi1 ?? t.working) : t.working).spin(900))))
      .child(div().flex_none().opacity(0.55).child(this.agentPlatform({ program }, t)))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(shown))
      .child(div().flex_none().text_size(11).text_color(s.running ? t.ansi2 : t.dim).child(s.running ? "运行中" : shortAge(s.ts)));
  }

  // Every space on the session's machine: `near` (its own space, or its folder's) first, then the rest.
  chooseSpace(s, home, near = home ? [home] : []) {
    const ids = spaces().filter((w) => (w.machine ?? "") === s.machine).map((w) => w.id);
    const folder = home && model.folderOf(model.load(), home);
    const first = new Set([...near, ...(folder?.spaces ?? [])]);
    this.menu("session", { item: s, home, spaces: [...[...first].filter((id) => ids.includes(id)), ...ids.filter((id) => !first.has(id))] });
  }

  // A folder's sessions whose space isn't known, folded until opened: its spaces share the project. Resuming
  // one asks for the space, and it is that space's from then on.
  unfiledRows(f, inside, t, extraIndent, machineRailX = null) {
    const list = this.sessions.unfiled(f.id);
    if (!list.length) return [];
    const id = unfiledId(f.id);
    const store = shared(AGENT_FOLD_KEY);
    const folded = store?.[id]?.folded !== false;
    const left = 8 + extraIndent + INDENT;
    const pages = this.sessions.pages.get(id) ?? 1;
    const visibleUnfiled = folded ? [] : list.slice(0, pages * CLOSED_PAGE);
    const visibleUnfiledIds = visibleUnfiled.map((s) => closedSelId(s.key));
    const unfiledSelState = this.batchMode && visibleUnfiledIds.length ? groupSelectionState(this.selected, visibleUnfiledIds) : "none";
    const rows = [h_flex()
      .relative()
      .id(`folder-${id}`)
      .h(28)
      .flex_none()
      .pl(left)
      .pr(8)
      .gap(8)
      .items_center()
      .rounded(8)
      .when(machineRailX != null, (el) => el.child(treeRail(machineRailX, t)))
      .cursor_pointer()
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip("这个项目的旧会话，没有记录属于哪个 Space。点开后可以选一个 Space 继续")
      .on_click((_e, cx) => {
        this.scrollHoldUntil = Date.now() + 250;
        this.sessions.pages.delete(id);
        setShared(AGENT_FOLD_KEY, setAgentFold(shared(AGENT_FOLD_KEY), id, { folded: !folded }));
        cx.notify();
      })
      .child(h_flex().w(18).flex_none().items_center().justify_center().child(svg("mods/workspace-chrome/clock.svg").size(12).flex_none()))
      .child(div().flex_1().min_w(0).truncate().text_size(12).child("未归类会话"))
      .when(this.batchMode && visibleUnfiledIds.length > 0, (el) => el.child(this.batchCheckbox(unfiledSelState, t, {
        id: `group-sel-${id}`,
        tooltip: unfiledSelState === "all" ? `取消勾选当前可见 ${visibleUnfiledIds.length} 条` : `勾选当前可见 ${visibleUnfiledIds.length} 条`,
        onClick: (cx) => this.toggleGroupSelect(visibleUnfiledIds, cx),
      })))
      .child(div().flex_none().text_size(12).child(String(list.length)))
      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none())];
    if (folded) return rows;
    const targets = (s) => inside.filter((w) => (w.machine ?? "") === s.machine);
    for (const s of visibleUnfiled) {
      rows.push(this.closedRow(s, t, left + 27, names.hidden() ? aliasFolder(f.name) : f.name, (cx) => {
        const to = targets(s);
        if (to.length === 1) this.sessions.open(s, to[0].id, cx);
        else this.chooseSpace(s, null, to.map((w) => w.id));
      }, () => this.chooseSpace(s, null, targets(s).map((w) => w.id)), { machineRailX }));
    }
    const hidden = list.length - pages * CLOSED_PAGE;
    if (hidden > 0) rows.push(h_flex()
      .relative()
      .id(`folder-more-${id}`)
      .h(24)
      .flex_none()
      .pl(left + 27)
      .pr(8)
      .gap(6)
      .items_center()
      .rounded(6)
      .when(machineRailX != null, (el) => el.child(treeRail(machineRailX, t)))
      .cursor_pointer()
      .text_size(12)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        this.scrollHoldUntil = Date.now() + 250;
        this.sessions.pages.set(id, pages + 1);
        cx.notify();
      })
      .child(svg("mods/workspace-chrome/chevron-down.svg").size(10).flex_none())
      .child(`Show ${Math.min(hidden, CLOSED_PAGE)} more`));
    return rows;
  }

  // Platform icon beside each agent row, with the program name in the tooltip (and a letter fallback).
  agentPlatform(a, t) {
    const p = a?.program;
    const name = String(p?.name ?? p?.key ?? "").trim();
    if (!p?.icon && !name) return div().w(12).flex_none();
    const glyph = p?.icon
      ? (p.tint ? svg(p.icon).size(12).flex_none().text_color(t.muted) : image(p.icon).w(12).h(16).flex_none())
      : div().text_size(10).font_semibold().text_color(t.dim).child(name.slice(0, 1).toUpperCase());
    return h_flex().size(14).flex_none().items_center().justify_center()
      .when(Boolean(name), (el) => el.tooltip(name))
      .child(glyph);
  }

  spaceJumpButton(w, t, label) {
    return h_flex()
      .id(`space-jump-${w.id}`)
      .size(18)
      .mx(-2)
      .flex_none()
      .rounded(4)
      .items_center()
      .justify_center()
      .cursor_pointer()
      .text_color(w.active ? t.accent : t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(`切换到「${label}」`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (this.searchOpen) this.searchSelectedSpace = true;
        run("space.select", { id: w.id });
      })
      .child(svg("mods/spaces-sidebar/open.svg").size(11.5).flex_none());
  }

  agentMark(t, a) {
    if (a.status === "blocked") return h_flex().h(16).px(4).flex_none().items_center().justify_center().rounded(4)
      .bg(tint(t.blocked, "26")).text_size(10).font_semibold().text_color(t.blocked).child("!");
    const slot = h_flex().w(14).flex_none().items_center().justify_center();
    if (a.status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900));
    const dot = div().size(6).rounded_full();
    if (a.status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
    return slot.child(dot.bg(t.done));
  }

  // `at`: the row's place. { node: the space it's drawn under (itself, or its repo's for a worktree
  // row), kids: the worktree spaces under that one, folder, first/last: of its node's rows,
  // closes: the last row of its folder }.
  row({ w, i, g, tree }, t, at) {
    const on = w.active;
    const d = this.drag, o = this.over;
    const aimed = o?.on === "space" && o.id === at.node;
    const inset = (at.extraIndent || 0) + (at.folder ? INDENT : 0);
    const letters = lettersOn();
    const fill = markFill(t, (shared("space.colors") ?? {})[w.id], letters);
    const own = this.stackMap[w.id] ?? [];
    const mine = this.agentsBySpace?.get(w.id) ?? [];
    const sessions = mine.length;
    // An idle agent marked unread was already turned into done by sortSpaceAgents.
    const urgent = ["blocked", "done", "working"].find((st) => mine.some((a) => a.status === st)) ?? "idle";
    const store = shared(AGENT_FOLD_KEY);
    const listed = this.rowsOf(w.id);
    const agentsFolded = isSpaceAgentsFolded(store, w.id, listed);
    const childFocused = !agentsFolded && mine.some((a) => a.focused);
    const label = names.space(w.name); // hide names
    // With dots, a leading emoji is the mark and leaves the name (as sheet-side).
    const emoji = !letters && !tree ? EMOJI.exec(label)?.[0] : null;
    const text = emoji ? label.slice(emoji.length).trimStart() : label;
    const pr = this.prs.badge(g, t, w.id);
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .pl(8 + inset)
      .pr(8)
      .h(rowHeight({ tree }))
      .flex_none()
      .justify_center()
      .rounded(8)
      // The focused child row owns the strong selection; its parent space only gets a quiet active tint.
      .when(on && !childFocused, (el) => el.bg(t.selected))
      .when(on && childFocused, (el) => el.bg(t.raised))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(Boolean(o) && d?.kind === "space" && d.id === at.node, (el) => el.opacity(0.5))
      .when(aimed && o.pos === "before" && at.first, (el) => el.child(this.line(t, "top", inset)))
      .when(aimed && o.pos === "after" && at.last, (el) => el.child(this.line(t, "bottom", inset)))
      .when(o?.on === "folder" && o.pos === "after" && at.closes && o.id === at.folder, (el) => el.child(this.line(t, "bottom", 0)))
      .when(at.machineRailX != null, (el) => el.child(treeRail(at.machineRailX, t)))
      .on_mouse_down("left", () => {
        // A worktree row stays under its repo's space: it's clicked, never dragged.
        this.drag = { kind: "space", id: at.node, kids: at.kids, fixed: Boolean(tree), row: w.id, on: w.machine ?? null };
        this.over = null;
      })
      .on_mouse_move((e, cx) => {
        const d = this.drag;
        if (!d) return;
        const upper = (e.local_position?.y ?? 0) < (e.bounds?.height ?? 0) / 2;
        const pos = at.first && upper ? "before" : "after";
        let next = null;
        // Only within the machine's own part of the sidebar.
        if (d.on !== (w.machine ?? null)) next = null;
        else if (d.kind === "folder") {
          // Over a loose space: beside it. Over another folder's spaces: after that folder.
          if (!at.folder) next = { on: "space", id: at.node, folder: null, pos };
          else if (at.folder !== d.id) next = { on: "folder", id: at.folder, pos: "after" };
        } else if (!d.fixed && d.id !== at.node) next = { on: "space", id: at.node, folder: at.folder, pos };
        this.aim(next, cx);
      })
      .on_mouse_up("left", (_e, cx) => this.release(cx, (d) => {
        if (d.row === w.id) {
          if (resolveSpaceRowClick({ hasSessions: listed.length > 0 }) === "toggle") {
            this.toggleAgentFold(w.id, cx);
          } else {
            if (this.searchOpen) this.searchSelectedSpace = true;
            run("space.select", { id: w.id });
          }
        }
      }))
      .on_mouse_down("right", () => this.menu("space", { id: w.id, git: g ? (g.linked ? "linked" : "main") : null, folder: g?.top || w.folder || null, branch: g?.branch || null, nested: Boolean(tree), kids: tree ? [] : at.kids, open: this.project(w, g), stacks: own.map((s) => ({ ...s, acting: this.acting[s.id] ?? null })), on: w.machine ?? null, local: !w.machine }))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .when(Boolean(tree), (el) => el.pl(20))
          .child(h_flex()
            .w(12)
            .flex_none()
            .items_center()
            .justify_center()
            .when(listed.length > 0, (el) => el
              .id(`space-fold-${w.id}`)
              .tooltip(agentsFolded ? `Expand sessions in ${label}` : `Collapse sessions in ${label}`)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.toggleAgentFold(w.id, cx); })
              .child(svg(`mods/workspace-chrome/chevron-${agentsFolded ? "right" : "down"}.svg`).size(10.5).flex_none().text_color(t.dim))))
          .when(Boolean(tree), (el) => el.child(svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim)))
          .when(!tree && letters, el => el.child(div().relative().size(18).flex_none()
            .child(this.letterMark(label, fill))
            .when(sessions > 0, el => el.child(this.sessionBadge(sessions, urgent, on, t)))))
          .when(!tree && !letters, el => el.child(this.dotMark(emoji, fill, sessions > 0 ? this.sessionBadge(sessions, urgent, on, t, "dot") : null)))
          .when(Boolean(tree) && sessions > 0, el => el.child(this.sessionBadge(sessions, urgent, on, t, "inline")))
          .child(div().flex_initial().min_w(SIDE_MIN).truncate().when(pr.length > 0, (el) => el.flex_shrink(100)).when(on || !agentsFolded, (el) => el.font_medium()).text_color(on ? t.foreground : t.muted).child(text))
          .child(g ? this.gitTail(g, tree, w.name, t, w.id, pr.length > 0) : div().flex_1())
          .children(pr)
          // A dev container's stacks have a button of their own, after the project's.
          .when(own.some((s) => !s.dev), el => el.child(this.stackButton(w, own.filter((s) => !s.dev), t, "stack")))
          .when(own.some((s) => s.dev), el => el.child(this.stackButton(w, own.filter((s) => s.dev), t, "dev")))
          .when(this.batchMode && !agentsFolded, (el) => {
            const visIds = this.visibleIdsForSpace(w.id);
            if (!visIds.length) return el;
            const st = groupSelectionState(this.selected, visIds);
            return el.child(this.batchCheckbox(st, t, {
              id: `group-sel-${w.id}`,
              tooltip: st === "all" ? `取消勾选「${label}」当前可见 ${visIds.length} 条` : `勾选「${label}」当前可见 ${visIds.length} 条`,
              onClick: (cx) => this.toggleGroupSelect(visIds, cx),
            }));
          })
          .when(!this.batchMode, (el) => el
            .child(h_flex()
              .id(`space-new-agent-${w.id}`)
              .size(18)
              .mx(-3)
              .flex_none()
              .rounded(4)
              .items_center()
              .justify_center()
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip(`New agent in ${label}`)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                openOverlay({ mod: "workbench-new-menu", kind: "popup", width: 250, props: { space: w.id } });
              })
              .child(svg("mods/workspace-chrome/plus.svg").size(12)))
            .child(this.spaceJumpButton(w, t, label))),
      );
  }

  // Space marks "letter": the colored square with the space's first letter, or its leading emoji.
  letterMark(label, fill) {
    return h_flex().size_full().rounded(6).bg(fill).items_center().justify_center().text_size(11).font_bold().text_color(theme().solid_foreground).child(spaceAvatar(label));
  }

  // Space marks "color": a 12 px dot (sheet-side draws 9; the owner wanted it bigger) in a 15 px slot, or the leading emoji in its place.
  // `badge`: the agent count, set beside the dot's top right (see sessionBadge).
  dotMark(emoji, fill, badge) {
    return h_flex().relative().w(15).h(20).flex_none().items_center().justify_center()
      .child(emoji ? div().text_size(13).child(emoji) : div().size(12).rounded(4).bg(fill))
      .when(Boolean(badge), (el) => el.child(badge));
  }

  // How many agent sessions a space has. `at`: undefined on the letter's corner, "dot" beside the
  // dot's top right, "inline" beside a worktree row's branch icon. The color is the space's most
  // urgent agent's; idle is quiet. Top right, where a count goes. Its ring is cut out of the row's
  // own color, so where it overlaps the mark it reads as set on it.
  sessionBadge(n, status, selected, t, at) {
    const loud = status === "blocked" || status === "done" || status === "working";
    // On the avatar's corner only, clear of its letter and of the name 9 px to the right.
    const badge = h_flex().h(11).min_w(11).px(n > 9 ? 2 : 0).rounded(6)
      .when(loud, (el) => el.bg(tone(t, status)))
      .when(!loud, (el) => el.border_1().border_color(t.dim))
      .items_center().justify_center()
      .text_size(10).font_semibold().text_color(loud ? t.chrome : t.foreground)
      .child(String(n));
    // On the dot: its ring 2 px over the dot's right edge and raised above its top, so the dot
    // stays whole enough to read and a single digit keeps clear of the name.
    return div().when(!at, (el) => el.absolute().top(-5).right(-6))
      .when(at === "dot", (el) => el.absolute().top(-4).left(9))
      .when(at === "inline", (el) => el.ml(-6))
      .flex_none().child(cutout(badge, selected, t, 7));
  }

  // The row's stacks button. The glyph says what they are (a browser window for a DDEV site, the whale
  // for Docker, a square of code for a dev container), the dot how they are: green running, amber in
  // part, none stopped (the machine header's dot means live the same way). A spinner while one starts
  // or stops; on hover, what a click does (start, or stop what runs). `key`: "stack" or "dev".
  stackButton(w, own, t, key) {
    const state = stacks.overall(own, this.acting);
    const up = own.filter((s) => s.state !== "stopped");
    const op = up.length ? "stop" : "start";
    const me = `${w.id}:${key}`;
    const hot = this.hot === me && state !== "busy";
    const dot = { running: t.ansi2, partial: t.ansi3 }[state];
    const glyph = key === "dev" ? `mods/${MOD}/devcontainer.svg` : own.every((s) => s.kind === "ddev") ? `mods/${MOD}/site.svg` : "icons/docker.svg";
    const says = own.map((s) => `${names.stack(s)}: ${this.acting[s.id] ?? (s.state === "partial" ? "partly running" : s.state)}`).join(", ");
    const icon = state === "busy" ? svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.working).spin(900)
      : hot ? svg(`mods/${MOD}/${op === "stop" ? "stop" : "play"}.svg`).size(12)
      : div().relative().size(14)
        .child(svg(glyph).size(14).text_color(dot ? t.muted : t.dim))
        .when(Boolean(dot), (el) => el.child(div().absolute().bottom(-3).right(-2)
          .child(cutout(div().size(6).rounded(4).bg(dot), w.active, t, 4))));
    return h_flex()
      .id(`${key}-${w.id}`)
      .size(20)
      .ml(-4)
      .mr(-4)
      .flex_none()
      .rounded(6)
      .items_center()
      .justify_center()
      .text_color(t.foreground)
      .when(hot, (el) => el.bg(t.raised))
      .tooltip(state === "busy" ? says : `${says}. Click to ${op}.`)
      .on_hover((hovered, cx) => {
        const next = hovered ? me : this.hot === me ? null : this.hot;
        if (next !== this.hot) { this.hot = next; cx.notify(); }
      })
      // Its own press: the row's would begin a drag. The row's release then finds no drag, and does nothing.
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (state !== "busy") this.runStacks(op, op === "stop" ? up : own, w.machine ?? null, cx);
      })
      .child(icon);
  }

  // A space on the rail: the same mark as the open list (the color dot a size up), so a folded
  // space is still recognised, and its name in a tooltip (as sheet-side).
  compact({ w }, t) {
    const label = names.space(w.name); // hide names
    const letters = lettersOn();
    const fill = markFill(t, (shared("space.colors") ?? {})[w.id], letters);
    const emoji = letters ? null : EMOJI.exec(label)?.[0];
    return railCell(h_flex()
      .id(`space-${w.id}`)
      .relative()
      .w(RAIL_CELL)
      .h(28)
      .rounded(6)
      .justify_center()
      .items_center()
      .when(w.active, (el) => el.bg(t.selected))
      .when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => run("space.select", { id: w.id }))
      .tooltip(label)
      .child(letters ? div().size(18).flex_none().child(this.letterMark(label, fill))
        : emoji ? div().text_size(15).child(emoji)
        : div().size(14).rounded(6).bg(fill).opacity(w.active ? 1 : 0.75))
      .child(div().absolute().right(2).text_size(10).text_color(tone(t, w.status)).child(glyph(w.status))));
  }

  // A color for each space that has none, the least used first. A space no longer listed loses its
  // color only once every machine is known and connected and its layout readable: before that, a
  // space may only be unlisted while its layout loads (as sheet-side).
  assignColors(sp) {
    const ms = machines();
    const colors = { ...(shared("space.colors") ?? {}) };
    let changed = false;
    if (sp.length && this.machinesLoaded && ms.length && ms.every(m => m.layout === "ready")
      && this.machines.every(m => m.state === "connected" && ms.some(slot => slot.name === m.name))) {
      const ids = new Set(sp.map(p => p.id));
      for (const id of Object.keys(colors)) {
        if (ids.has(id)) continue;
        delete colors[id];
        changed = true;
      }
    }
    const counts = new Map(PALETTE.map(([token]) => [token, 0]));
    for (const color of Object.values(colors)) if (counts.has(color)) counts.set(color, counts.get(color) + 1);
    for (const p of sp) {
      // A space with a color keeps it, the one its menu's Color row chose too.
      if (colors[p.id] || p.name === "~") continue;
      let color = DEFAULT_COLOR;
      for (const [token, count] of counts) if (count < counts.get(color)) color = token;
      colors[p.id] = color;
      counts.set(color, counts.get(color) + 1);
      changed = true;
    }
    if (changed) setShared("space.colors", colors);
  }

  // A heading button, as sheet-side draws them.
  button(t, id, glyph, label, action) {
    const path = glyph.includes("/") ? glyph : `mods/workspace-chrome/${glyph}.svg`;
    return h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(8)
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action)
      .child(svg(path).size(15).flex_none());
  }

  allCollapsed() {
    const folders = model.folders(model.load());
    const groups = spaces().map((s) => [s.id, this.rowsOf(s.id)]).filter(([, list]) => list.length);
    const machineNames = this.foldMachineNames ?? [];
    const groupIds = this.foldGroupIds ?? [];
    if (!folders.length && !groups.length && !machineNames.length && !groupIds.length) return false;
    const store = shared(AGENT_FOLD_KEY);
    return folders.every((f) => f.folded)
      && groups.every(([id, list]) => isSpaceAgentsFolded(store, id, list))
      && machineNames.every((m) => this.folded.has(m))
      && allGroupsFolded(this.prefs(), groupIds);
  }

  toggleAgentFold(spaceId, cx) {
    const store = shared(AGENT_FOLD_KEY);
    const folded = isSpaceAgentsFolded(store, spaceId, this.rowsOf(spaceId));
    this.scrollHoldUntil = Date.now() + 250;
    setShared(AGENT_FOLD_KEY, setAgentFold(store, spaceId, { folded: !folded }));
    cx.notify();
  }

  toggleAllFolded(cx) {
    const collapse = !this.allCollapsed();
    this.scrollHoldUntil = Date.now() + 250;
    this.change((m) => model.folders(m).forEach((f) => model.setFolded(m, f.id, collapse)));
    const ids = [...new Set([...spaces().map((s) => s.id), ...(this.agentsBySpace?.keys?.() ?? [])])];
    // Opening everything leaves the unfiled groups as they are: they can be long.
    if (collapse) ids.push(...model.folders(model.load()).map((f) => unfiledId(f.id)));
    setShared(AGENT_FOLD_KEY, setAllAgentFold(shared(AGENT_FOLD_KEY), ids, collapse));
    // SSH side: host/custom groups, idle drawers and individual machine rows fold with the same button.
    for (const m of this.foldMachineNames ?? []) {
      if (collapse) this.folded.add(m);
      else this.folded.delete(m);
    }
    localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
    this.savePrefs(setAllGroupFold(this.prefs(), this.foldGroupIds ?? [], collapse));
    cx.notify();
  }

  // Global nav strip (会话 / Prompt / 定时) anchored at top of left sidebar (Codex-style):
  // - expanded (>=220px): crisp single-row 3-pill strip (~34px tall)
  // - compact (160..219px): single-row centered icon pills
  // - rail (<160px): stacked centered rail cells matching Spaces icons
  globalNav(t, width, root, sp) {
    const activeSpace = sp.find((p) => p.active) ?? null;
    const items = resolveGlobalNavItems({
      root,
      activeSpace,
      allPanes: panes(),
      toolTabs: shared("herdr.toolTabs"),
    });
    if (items.length === 0) return null;
    const mode = computeGlobalNavMode(width);
    const stop = (_e, cx) => cx.stop_propagation();
    const activate = (item, btn) => {
      const cmd = resolveGlobalNavCommand(item, btn);
      if (cmd) run(cmd);
    };

    if (mode === "rail") {
      return v_flex().id("sidebar-global-nav").flex_none().items_center().gap(2).pt(2).pb(4).mb(2)
        .children(items.map((item) => railCell(h_flex().id(`global-nav-${item.id}`).relative()
          .w(RAIL_CELL).h(28).rounded(6).justify_center().items_center().cursor_pointer()
          .when(item.active, (el) => el.bg(t.selected))
          .text_color(item.wideActive ? t.accent : item.active ? t.foreground : t.muted)
          .hover((s) => s.bg(t.hover).text_color(item.wideActive ? t.accent : t.foreground))
          .accessibility_label(item.label).tooltip(item.tip)
          .on_mouse_down("left", stop).on_click(() => activate(item, "left"))
          .on_mouse_down("right", (e, cx) => { cx.stop_propagation(); activate(item, "right"); })
          .child(svg(item.icon).size(14).flex_none())
          .when(item.bgOpen, (el) => el.child(div().absolute().top(3).right(3).size(4).rounded(4).bg(t.accent))))))
        .child(div().mt(3).w(20).h(1).bg(t.border));
    }

    const showLabel = mode === "expanded";
    return div().id("sidebar-global-nav").flex_none().px(8).pt(2).pb(6).mb(2).border_b(1).border_color(t.border)
      .child(h_flex().w_full().gap(4).items_center()
        .children(items.map((item) => h_flex().id(`global-nav-${item.id}`).relative()
          .h(28).flex_1().min_w(0).px(showLabel ? 4 : 0).gap(4).rounded(8)
          .justify_center().items_center().cursor_pointer().text_size(12)
          .when(item.active, (el) => el.bg(t.selected).font_medium())
          .text_color(item.active ? t.foreground : t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .accessibility_label(item.label).tooltip(item.tip)
          .on_mouse_down("left", stop).on_click(() => activate(item, "left"))
          .on_mouse_down("right", (e, cx) => { cx.stop_propagation(); activate(item, "right"); })
          .child(svg(item.icon).size(13.5).flex_none()
            .when(item.wideActive, (el) => el.text_color(t.accent)))
          .when(showLabel, (el) => el.child(div().min_w(0).truncate().line_height("14px").child(item.label)))
          .when(item.bgOpen, (el) => el.child(div().size(4).rounded(4).flex_none().bg(t.accent))))));
  }

  render(cx) {
    if (this.other) return this.other.render();
    const terms = terminals();
    const helpers = helperAddresses(terms);
    this.visibleAgents = visibleAgents(agents(), terms).filter((a) => !helpers.has(a.address));
    this.sessions.beforeDraw(this.visibleAgents, terms);
    const unreadAgents = shared("agents.unread") ?? {};
    const agentsBySpace = new Map();
    for (const a of sortSpaceAgents(this.visibleAgents, unreadAgents)) {
      if (!a?.space) continue;
      const list = agentsBySpace.get(a.space);
      if (list) list.push(a); else agentsBySpace.set(a.space, [a]);
    }
    this.agentsBySpace = agentsBySpace;
    // The tasks begun here first wait `cx.sleep(0)`: out of the draw, and still this sidebar. Not
    // `await null`: that continuation waits in the job queue every mod shares and can run under
    // another mod, which would then own what it makes (a localStorage write, a task).
    if (shared(model.CREATE) && !this._createScheduled) {
      this._createScheduled = true;
      cx.spawn(async cx => {
        await cx.sleep(0);
        this._createScheduled = false;
        const request = shared(model.CREATE);
        if (!request) return;
        setShared(model.CREATE, null);
        const target = resolveCreateRequest(request, model.folders(model.load()));
        if (target && Date.now() - request.at < 10000) this.newSpaceTarget(target, cx);
      });
    }
    // A menu or the confirm dialog asked to resume, close, delete, or run a batch session action.
    if ((shared(OPEN_KEY) || shared(CLOSE_KEY) || shared(DELETE_KEY) || shared(BATCH_OPEN_KEY) || shared(BATCH_CLOSE_KEY) || shared(BATCH_DELETE_KEY)) && !this._sessionScheduled) {
      this._sessionScheduled = true;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        this._sessionScheduled = false;
        this.sessions.takeRequest(cx);
      });
    }
    // The menu left a project to open. Taken in a task: only one copy gets it.
    if (opening.waiting() && !this._openScheduled) {
      this._openScheduled = true;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        this._openScheduled = false;
        const r = opening.take();
        if (!r) return;
        const done = await external.open(r.app, r);
        if (done.error) notify({ title: done.title, body: done.error, level: "error" });
      });
    }
    // The menu left a start or a stop, or a site to open.
    if (stacks.waiting() && !this._stacksScheduled) {
      this._stacksScheduled = true;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        this._stacksScheduled = false;
        const r = stacks.take();
        if (!r) return;
        if (r.op === "site") {
          if (!r.on && stacks.webUrl(r.url)) cx.open_url(r.url);
          return;
        }
        if (r.op === "port") {
          await openPort({ ...r, space: spaces().find((s) => s.id === r.space) ?? null })
            .catch((e) => notify({ title: `打不开 ${r.on ?? r.host}:${r.port}`, body: e.message, level: "error" }));
          return;
        }
        this.runStacks(r.op, r.stacks, r.on ?? null, cx);
      });
    }
    // Deferred one-shot fold command from right-click menu.
    if (shared(FOLD_CMD_KEY) && !this._foldCmdScheduled) {
      this._foldCmdScheduled = true;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        this._foldCmdScheduled = false;
        const req = shared(FOLD_CMD_KEY);
        if (!req) return;
        setShared(FOLD_CMD_KEY, null);
        if (Date.now() - (req.at || 0) < 10000) this.applyFoldCmd(req);
        cx.notify();
      });
    }
    // Deferred one-shot remote session isolation switch from naming dialog.
    if (shared(SWITCH_SESSION_KEY) && !this._switchSessionScheduled) {
      this._switchSessionScheduled = true;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        this._switchSessionScheduled = false;
        const req = shared(SWITCH_SESSION_KEY);
        if (!req) return;
        setShared(SWITCH_SESSION_KEY, null);
        if (Date.now() - (req.at || 0) < 10000 && req.machine) {
          this.switchMachineSession(req.machine, req.session ?? null, cx, Array.isArray(req.carryOver) ? req.carryOver : []);
        }
        cx.notify();
      });
    }
    // Deferred one-shot request from `mark-agents-unread` to open Session isolation dialog for a remote host.
    if (shared(OPEN_ISOLATION_KEY) && !this._openIsolationScheduled) {
      this._openIsolationScheduled = true;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        this._openIsolationScheduled = false;
        const req = shared(OPEN_ISOLATION_KEY);
        if (!req) return;
        setShared(OPEN_ISOLATION_KEY, null);
        if (Date.now() - (req.at || 0) < 10000 && req.machine) {
          this.openIsolationDialog(req.machine);
        }
        cx.notify();
      });
    }
    const t = theme();
    const root = layout();
    const sbWidth = find(root, "sidebar")?.size?.px ?? Infinity;
    const collapsed = sbWidth < 160;
    const sp = spaces();
    this.assignColors(sp);

    // Cross-machine active-space jump: automatically clear Focus so user sees the newly focused target machine.
    const activeSpaceObj = sp.find((p) => p.active) ?? null;
    const focusSync = resolveFocusSyncOnSpaceChange({
      focusedMachine: this.prefs().focusedMachine,
      activeSpace: activeSpaceObj,
      lastActiveSpaceId: this._lastActiveSpaceId,
    });
    this._lastActiveSpaceId = activeSpaceObj?.id ?? null;
    if (focusSync && !this._focusSyncScheduled) {
      this._focusSyncScheduled = true;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        this._focusSyncScheduled = false;
        this.savePrefs(setFocusedMachine(this.prefs(), null));
        cx.notify();
      });
    }

    const navStrip = this.globalNav(t, sbWidth, root, sp);
    const { items: list, view } = this.grouped(t, collapsed);
    // Bring the active space into view when it, or its place in the list, changes; a row already in view stays put.
    // Local fold/expand/overflow toggles change row indexes without changing where the user is looking.
    const active = activeSpaceObj?.id;
    const holdScroll = Date.now() < this.scrollHoldUntil;
    if (this.scrollHoldUntil && !holdScroll) this.scrollHoldUntil = 0;
    if (active !== this.revealed || (this.activeAt !== this.revealedAt && !holdScroll)) {
      this.revealed = active;
      this.revealedAt = this.activeAt;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    } else if (this.activeAt !== this.revealedAt) {
      this.revealedAt = this.activeAt;
    }

    const targetMachine = here();
    const focusedView = !collapsed ? view?.focused : null;
    const otherUrg = view?.otherMachinesUrgentCount ?? 0;
    const otherUrgTone = view?.otherMachinesUrgentStatus === "blocked" ? t.blocked : t.done;
    const mutedStoreBanner = normalizeMutedStore(shared(MUTED_AGENTS_KEY));
    const multiPeerHosts = collapsed ? [] : this.machines
      .filter((m) => m.state === "connected" && !isMachineMuted(mutedStoreBanner, m.name) && !this.dismissedSharedHosts.has(m.name))
      .map((m) => ({ machine: m, risk: classifySharedDefaultRisk(m, this.peerProbes[m.name] ?? null) }))
      .filter((x) => x.risk.isMultiPeer);

    // Sheet-side's heading: "Spaces", plus ONLY 1 new permanent button (🔍 Search), then New folder, then New space.
    return v_flex().size_full().min_h(0).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        if (this.batchMode) {
          cx.stop_propagation();
          this.exitBatchMode(cx);
          return;
        }
        const act = resolveEscapeAction({ searchOpen: this.searchOpen, focusedMachine: this.prefs().focusedMachine });
        if (act === "close-search") {
          cx.stop_propagation();
          this.closeSearch(cx);
        } else if (act === "exit-focus") {
          cx.stop_propagation();
          this.savePrefs(setFocusedMachine(this.prefs(), null));
          cx.notify();
        }
      })
      .when(Boolean(navStrip), (el) => el.child(navStrip))
      .child(h_flex().id("spaces-head").h(32).flex_none().mt(1).mx(collapsed ? 0 : 8).px(collapsed ? 0 : 8).items_center().justify_between()
        .text_size(12).font_medium().text_color(t.dim)
        .on_mouse_down("right", () => this.menu("root"))
        .when(collapsed, (el) => el.justify_center())
        .when(!collapsed, (el) => el
          .child(div().flex_1().child("Spaces"))
          .child(this.button(t, "spaces-batch-toggle", "circle-check", this.batchMode ? "退出批量选择 (Esc)" : "批量选择会话（⌘/Ctrl+点击会话也可快速进入）", (_e, cx) => this.toggleBatchMode(cx))
            .when(this.batchMode, (b) => b.bg(t.selected).text_color(t.accent)))
          .child(this.button(t, "spaces-fold-toggle", this.allCollapsed() ? "mods/spaces-sidebar/expand-all.svg" : "mods/spaces-sidebar/collapse-all.svg", this.allCollapsed() ? "展开全部设备、文件夹与 Space" : "折叠全部设备、文件夹与 Space", (_e, cx) => this.toggleAllFolded(cx)))
          .child(this.button(t, "spaces-search-toggle", "search", this.searchOpen ? "关闭搜索 (Esc)" : "搜索设备、Space 或分支", (_e, cx) => this.openSearch(cx))
            .when(this.searchOpen, (b) => b.bg(t.selected).text_color(t.foreground)))
          .child(this.button(t, "folder-new", "folder-plus", "New folder…", () => openTargetDialog({ kind: "folder", machine: targetMachine }))))
        .child(this.button(t, "space-new", "plus", "New space…", () => openTargetDialog({ kind: "space", machine: targetMachine }))))
      .when(!collapsed && this.batchMode, (el) => el.child(this.batchBar(t)))
      .when(Boolean(focusedView), (el) => el.child(
        h_flex().id("spaces-focus-bar").h(28).flex_none().mx(8).mb(2).px(8).gap(6).items_center().rounded(8)
          .bg(t.raised).border_1().border_color(t.border).text_size(11)
          .child(h_flex().id("spaces-focus-back").gap(4).flex_none().items_center().cursor_pointer()
            .text_color(t.muted).hover((s) => s.text_color(t.foreground)).tooltip("返回全部设备 (Esc)")
            .on_click((_e, cx) => { this.savePrefs(setFocusedMachine(this.prefs(), null)); cx.notify(); })
            .child(svg("mods/workspace-chrome/chevron-left.svg").size(12).flex_none())
            .child("全部"))
          .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.foreground).child(focusedView.displayName))
          .when(otherUrg > 0, (x) => x.child(
            h_flex().id("spaces-focus-other-urg").h(16).px(6).flex_none().items_center().rounded(4).cursor_pointer()
              .bg(tint(otherUrgTone, "24")).text_size(10).font_semibold().text_color(otherUrgTone)
              .tooltip("其他设备有待处理 Agent，点击查看全部设备")
              .on_click((_e, cx) => { this.savePrefs(setFocusedMachine(this.prefs(), null)); cx.notify(); })
              .child(`其他 ${otherUrg}!`),
          )),
      ))
      .when(multiPeerHosts.length > 0, (el) => {
        const first = multiPeerHosts[0];
        const shownFirst = names.machine(first.machine.name);
        const bannerText = multiPeerHosts.length > 1
          ? `${shownFirst} 等 ${multiPeerHosts.length} 台共享 default`
          : `${shownFirst} 共享 default（${first.risk.peerCount}人）`;
        const bannerTip = multiPeerHosts
          .map((x) => `${names.machine(x.machine.name)} (${x.risk.peerCount}人: ${x.risk.peers.join(", ")})`)
          .join(" · ");
        return el.child(
          h_flex().id("spaces-shared-banner").h(28).flex_none().mx(8).mb(3).px(8).gap(6).items_center().rounded(8)
            .bg(tint(t.working, "18")).border_1().border_color(tint(t.working, "40")).text_size(11)
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).tooltip(bannerTip).child(bannerText))
            .child(div().id("spaces-shared-isolate").flex_none().px(6).py(2).rounded(6).cursor_pointer()
              .bg(t.working).text_color(t.solid_foreground ?? t.background).text_size(11).font_semibold()
              .hover((s) => s.opacity(0.88))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.openIsolationDialog(first.machine.name); })
              .child("一键隔离"))
            .child(h_flex().id("spaces-shared-dismiss").size(16).flex_none().items_center().justify_center().rounded(4)
              .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip("暂不提示")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                for (const item of multiPeerHosts) this.dismissedSharedHosts.add(item.machine.name);
                try { localStorage.setItem(SHARED_DISMISSED_KEY, JSON.stringify([...this.dismissedSharedHosts])); } catch {}
                cx.notify();
              })
              .child("×")),
        );
      })
      .when(!collapsed && this.searchOpen, (el) => el.child(
        h_flex().id("spaces-search-row").h(28).flex_none().mx(8).mb(3).px(6).gap(4).items_center().rounded(8)
          .bg(t.background).border_1().border_color(t.input)
          .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(t.dim))
          .child(Input.new(this.searchInput).flex_1().min_w(0).h(24).text_size(12).text_color(t.foreground))
          .when(Boolean(focusedView), (x) => x.child(
            div().id("spaces-search-scope").flex_none().px(6).py(2).rounded(4).cursor_pointer().text_size(11)
              .when(this.searchAllMachines, (b) => b.bg(t.selected).text_color(t.foreground))
              .when(!this.searchAllMachines, (b) => b.bg(t.raised).text_color(t.muted).hover((s) => s.text_color(t.foreground)))
              .tooltip(this.searchAllMachines ? "当前搜索全部设备，点击切回仅当前聚焦设备" : "点击扩展到搜索全部设备")
              .on_click((_e, cx) => { this.searchAllMachines = !this.searchAllMachines; cx.notify(); })
              .child(this.searchAllMachines ? "全部" : "本机"),
          ))
          .child(h_flex().id("spaces-search-clear").size(18).flex_none().items_center().justify_center().rounded(4)
            .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip("关闭搜索 (Esc)")
            .on_click((_e, cx) => this.closeSearch(cx))
            .child(svg("mods/workspace-chrome/x.svg").size(11))),
      ))
      .child(v_flex().relative().w_full().flex_1().min_h(0).child(v_flex().id("spaces-list").flex_1().min_h(0).px(collapsed ? 0 : 8).pb(4).overflow_y_scroll().track_scroll(this.scroll)
        // A block above (another mod's) growing, or the window resizing, shrinks this list and can push the active space out.
        .on_size_change((size, cx) => {
          if (this._listSize?.width === size.width && this._listSize?.height === size.height) return;
          this._listSize = size;
          if (Date.now() >= this.scrollHoldUntil) {
            if (this.activeAt >= 0) { this.scroll.scroll_to_item(this.activeAt); cx.notify(); }
          }
        })
        // A drag ends where the button goes up, or when the pointer leaves the list: a release
        // elsewhere never reaches it, and must not turn the next one here into a drop.
        .on_hover((hovered, cx) => { if (!hovered && (this.drag || this._mouseDownGuard)) { this.drag = null; this.over = null; this._mouseDownGuard = false; cx.notify(); } })
        .on_mouse_up("left", (_e, cx) => { this.drag = null; this.over = null; this._mouseDownGuard = false; cx.notify(); })
        .children([...list, this.tail(t)]))
        .child(scrollLane("spaces-list")));
  }
}
