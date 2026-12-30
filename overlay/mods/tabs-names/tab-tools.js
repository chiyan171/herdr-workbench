// Pure, zero-dependency toolbar tool-tab state machine & O(P) pane indexing for tabs-names.

export const TOOL_SPEC = {
  editor: { name: "Files", mod: "file-editor" },
  git: { name: "Git", mod: "git-panel" },
  sessions: { name: "Sessions", mod: "session-manager" },
  prompts: { name: "Prompts", mod: "prompt-manager" },
  scheduler: { name: "Scheduler", mod: "scheduler" },
  browser: { name: "Browser", mod: "browser-annotator" },
};
// A palette command for a dock module ("tell-git-fetch"): Herdr delivers a mod's commands only
// while it is on screen, so the title bar takes them and shows the module first.
export function parseTell(command) {
  const [, kind, rest] = /^tell-(git|sessions|scheduler|browser)-(.+)$/.exec(command) ?? [];
  return kind ? { kind, command: `${TOOL_SPEC[kind].mod}.${rest}` } : null;
}
// Unified 5-module + browser mutex mapping: EVERY top-right module (Files, 会话, Prompt, 定时, Git)
// shares the exact same wide-tab <-> right-sidebar toggle and strict mutual-exclusion state machine.
export const PANEL_TO_WIDE_KIND = {
  files: "editor",
  sessions: "sessions",
  prompts: "prompts",
  scheduler: "scheduler",
  changes: "git",
  git: "git",
  browser: "browser",
};
export const WIDE_KIND_TO_PANEL = {
  editor: "files",
  sessions: "sessions",
  prompts: "prompts",
  scheduler: "scheduler",
  git: "changes",
  browser: "browser",
};
export const PENDING_CREATE_MS = 1200;
export const PENDING_CLAIM_MS = 10000;
export const SAFE_CLOSE_KEY = "tabs-names.safeClose";

const IDLE_SHELL_NAMES = new Set([
  "zsh", "bash", "sh", "fish", "dash", "csh", "tcsh", "ksh", "nu",
  "pwsh", "powershell", "cmd", "login",
]);
const WIN_SHELL_NAMES = new Set(["powershell", "pwsh", "cmd"]);

export function indexPanesByTab(allPanes) {
  const map = new Map();
  if (!Array.isArray(allPanes)) return map;
  for (let i = 0; i < allPanes.length; i++) {
    const p = allPanes[i];
    if (!p?.tab) continue;
    let list = map.get(p.tab);
    if (!list) { list = []; map.set(p.tab, list); }
    list.push(p);
  }
  return map;
}

export function resolveSpaceFolder(space, allPanes, focus) {
  const panesArr = Array.isArray(allPanes) ? allPanes : [];
  const pane = focus?.pane ? panesArr.find((p) => p.pane === focus.pane) : null;
  const on = focus?.pane === null
    ? (focus.terminal?.includes("/") ? focus.terminal.split("/")[0] : null)
    : (space?.machine ?? null);
  let cwd = (!pane?.mod && pane?.cwd) || focus?.cwd || null;
  if (!cwd) {
    const tabId = pane?.tab ?? focus?.tab ?? null;
    const spaceTabs = new Set((space?.tabs ?? []).map((t) => t.id));
    const term = panesArr.find((p) => p.terminal && p.cwd && p.tab === tabId)
      ?? panesArr.find((p) => p.terminal && p.cwd && spaceTabs.has(p.tab));
    cwd = term?.cwd ?? space?.folder ?? null;
  }
  return { cwd, on: on ?? null };
}

export function findToolTab(kind, space, panesByTab, fileTabs, toolTabs) {
  const spec = TOOL_SPEC[kind];
  if (!spec || !space || !Array.isArray(space.tabs) || space.tabs.length === 0) return null;
  const tabSet = new Set(space.tabs.map((t) => t.id));
  const fileTabIds = new Set(Object.values(fileTabs ?? {}));
  const key = `${space.id}\n${kind}`;
  const tracked = toolTabs?.[key];
  if (tracked && tabSet.has(tracked)) {
    const tp = panesByTab?.get(tracked) ?? [];
    if (tp.length === 0 || tp.some((p) => p.mod === spec.mod)) return tracked;
  }
  for (let i = 0; i < space.tabs.length; i++) {
    const tab = space.tabs[i];
    const tid = tab.id;
    if (kind === "editor" && fileTabIds.has(tid)) continue;
    const tp = panesByTab?.get(tid);
    if (tp && tp.some((p) => p.mod === spec.mod)) return tid;
  }
  // Fallback: match inactive mod tab by its exact spec.name when it has no terminal panes
  for (let i = 0; i < space.tabs.length; i++) {
    const tab = space.tabs[i];
    const tid = tab.id;
    if (kind === "editor" && fileTabIds.has(tid)) continue;
    const tp = panesByTab?.get(tid) ?? [];
    const hasTerminal = tp.some((p) => Boolean(p.terminal)) || (Array.isArray(tab.terminals) && tab.terminals.length > 0);
    if (!hasTerminal && tab.name === spec.name) return tid;
  }
  return null;
}

export function decideToolAction({
  kind, space, selectedTabId, panesByTab, allPanes, focus, fileTabs, toolTabs,
  lastReturnTab = null, command = "toggle", now = Date.now(), pendingCreate = null,
}) {
  const spec = TOOL_SPEC[kind];
  if (!spec || !space || !Array.isArray(space.tabs)) return { action: "noop" };
  const existing = findToolTab(kind, space, panesByTab, fileTabs, toolTabs);
  if (existing) {
    if (existing !== selectedTabId) return { action: "select", tabId: existing };
    if (command === "open") return { action: "focus", tabId: existing };
    const back = (lastReturnTab && lastReturnTab !== existing && space.tabs.some((t) => t.id === lastReturnTab))
      ? lastReturnTab
      : (space.tabs.find((t) => t.id !== existing)?.id ?? null);
    return { action: "close-wide", tabId: existing, backTabId: back };
  }
  if (pendingCreate && pendingCreate.space === space.id && pendingCreate.kind === kind && now - (pendingCreate.at ?? 0) < PENDING_CREATE_MS) {
    return { action: "noop" };
  }
  // Keys in alphabetical order: Herdr saves props so, and the tab's localStorage goes by them as written.
  let props;
  if (kind === "editor") {
    props = { workspace: space.id };
  } else if (kind === "sessions" || kind === "prompts" || kind === "scheduler" || kind === "browser") {
    const { cwd, on } = resolveSpaceFolder(space, allPanes, focus);
    props = { bare: true, ...(on ? { on } : {}), ...(typeof cwd === "string" && cwd ? { root: cwd } : {}), space: space.id, standalone: true };
  } else {
    const { cwd, on } = resolveSpaceFolder(space, allPanes, focus);
    props = { bare: true, on, ...(typeof cwd === "string" && cwd ? { root: cwd } : {}), space: space.id, standalone: true };
  }
  return {
    action: "create",
    key: `${space.id}\n${kind}`,
    name: spec.name,
    mod: spec.mod,
    props,
    before: space.tabs.map((t) => t.id),
  };
}

export function claimPendingTab(pending, allSpaces, space, currentMap, now = Date.now()) {
  if (!pending) return { claimed: false, expired: false, nextMap: null, tabId: null };
  if (now - (pending.at ?? 0) > PENDING_CLAIM_MS) return { claimed: false, expired: true, nextMap: null, tabId: null };
  if (!space || pending.space !== space.id) return { claimed: false, expired: false, nextMap: null, tabId: null };
  const shown = space.tabs ?? [];
  const before = new Set(pending.before ?? []);
  // By name only: another new tab is someone else's, a second module opened right after this one, say.
  const created = shown.find((t) => !before.has(t.id) && t.name === pending.name);
  if (!created) return { claimed: false, expired: false, nextMap: null, tabId: null };
  const valid = new Set((allSpaces ?? []).flatMap((s) => (s.tabs ?? []).map((t) => t.id)));
  const nextMap = {};
  for (const [k, tid] of Object.entries(currentMap ?? {})) if (valid.has(tid)) nextMap[k] = tid;
  nextMap[pending.key] = created.id;
  return { claimed: true, expired: false, nextMap, tabId: created.id };
}

export function isAnyToolTab(tabId, space, panesByTab, fileTabs, toolTabs) {
  if (!tabId || !space) return false;
  for (const kind of Object.keys(TOOL_SPEC)) {
    if (findToolTab(kind, space, panesByTab, fileTabs, toolTabs) === tabId) return true;
  }
  return false;
}

export function findActiveWideKind(space, selectedTabId, panesByTab, fileTabs, toolTabs) {
  if (!space || !selectedTabId) return null;
  for (const kind of Object.keys(WIDE_KIND_TO_PANEL)) {
    if (findToolTab(kind, space, panesByTab, fileTabs, toolTabs) === selectedTabId) {
      return { kind, tabId: selectedTabId, panelSlot: WIDE_KIND_TO_PANEL[kind] };
    }
  }
  return null;
}

/** The tab to go back to from a module's tab: the last one that is no module's, else the first such one, else null. */
export function findWorkingTab({ space, excludeId, lastReturnTab = null, panesByTab, fileTabs, toolTabs }) {
  const tabs = (space?.tabs ?? []).filter((t) => t.id !== excludeId);
  return (tabs.find((t) => t.id === lastReturnTab) ?? tabs.find((t) => !isAnyToolTab(t.id, space, panesByTab, fileTabs, toolTabs)))?.id ?? null;
}

export function decidePanelAction({
  panelId, activePanel, space, selectedTabId, panesByTab, fileTabs, toolTabs, lastReturnTab = null,
}) {
  const slot = panelId === "git" ? "changes" : panelId;
  const wideKind = PANEL_TO_WIDE_KIND[slot] ?? null;
  const activeWide = space ? findActiveWideKind(space, selectedTabId, panesByTab, fileTabs, toolTabs) : null;
  const workingTab = (excludeId) => findWorkingTab({ space, excludeId, lastReturnTab, panesByTab, fileTabs, toolTabs });

  if (wideKind && space) {
    const wideTabId = findToolTab(wideKind, space, panesByTab, fileTabs, toolTabs);
    if (wideTabId) {
      const closePanel = Boolean(activePanel);
      if (wideTabId === selectedTabId) {
        return { action: "close-wide", tabId: wideTabId, backTabId: workingTab(wideTabId) ?? space.tabs.find((t) => t.id !== wideTabId)?.id ?? null, closePanel, hideWideFiles: true };
      }
      return { action: "select", tabId: wideTabId, closePanel, hideWideFiles: wideKind !== "editor" };
    }
  }
  // 3A Strict 5-module mutex: clicking module B while module A is open in wide mode exits wide mode
  // cleanly back to the working terminal and shows module B's right sidebar (zero dual-panel clutter).
  if (activeWide && activeWide.kind !== wideKind) {
    const backTabId = workingTab(activeWide.tabId);
    return {
      action: "leave-wide-and-show-panel",
      leaveTabId: activeWide.tabId,
      leaveKind: activeWide.kind,
      backTabId,
      panelId: slot,
      hideWideFiles: true,
    };
  }
  if (activePanel === slot || (slot === "files" && activePanel === "search")) return { action: "hide-panel" };
  if (slot === "search") return { action: "search" };
  return { action: "show-panel", panelId: slot, hideWideFiles: true };
}

export function shouldAutoHidePanelOnTab({ activePanel, space, selectedTabId, panesByTab, fileTabs, toolTabs }) {
  if (!activePanel || !space || !selectedTabId) return false;
  return Boolean(findActiveWideKind(space, selectedTabId, panesByTab, fileTabs, toolTabs));
}

export function shouldShowWideFilesPanel({ wideTreeMap, space, selectedTabId, panesByTab, fileTabs, toolTabs }) {
  if (!space || !selectedTabId || !wideTreeMap || typeof wideTreeMap !== "object") return false;
  if (!wideTreeMap[space.id]) return false;
  return findToolTab("editor", space, panesByTab, fileTabs, toolTabs) === selectedTabId;
}

// D1 (Codex-style): workspace-scoped inspectors (Files, Git) stay at top-right as pure icons;
// global tools (sessions, prompts, scheduler) live at the top of the left sidebar and only
// fall back to top-right while the left sidebar is hidden so they are never unreachable.
export function resolveTopRightTools({
  enabled = [],
  git = false,
  hasSessions = false,
  hasPrompts = false,
  hasScheduler = false,
  sidebarHidden = false,
} = {}) {
  const list = Array.isArray(enabled) ? enabled : [];
  const tools = [];
  if (sidebarHidden) {
    if (hasSessions) tools.push("sessions");
    if (hasPrompts) tools.push("prompts");
    if (hasScheduler) tools.push("scheduler");
  }
  if (list.includes("files")) tools.push("files");
  if (list.includes("changes")) tools.push(git ? "git" : "changes");
  return tools;
}

export function isIdleShellPlaceholder(tab, tabPanes, terminalsList) {
  if (!tab || tab.named) return false;
  if (!Array.isArray(tabPanes) || tabPanes.length !== 1) return false;
  const pane = tabPanes[0];
  if (!pane || pane.mod || !pane.terminal || pane.program?.agent) return false;
  const terms = Array.isArray(terminalsList) ? terminalsList : [];
  const term = terms.find((t) => t && (t.address === pane.terminal || t.id === pane.terminal));
  if (!term || term.state !== "live" || term.status || term.program?.agent) return false;
  const fg = term.foreground;
  const name = String(fg?.name || "")
    .split(/[\\/]/)
    .pop()
    .replace(/^-/, "")
    .replace(/\.exe$/i, "")
    .toLowerCase();
  if (!IDLE_SHELL_NAMES.has(name)) return false;
  const args = Array.isArray(fg?.argv) ? fg.argv.slice(1).map(String) : [];
  if (WIN_SHELL_NAMES.has(name)) {
    const sameRootShell = Boolean(fg?.pid && term?.pid && fg.pid === term.pid);
    if (!sameRootShell && !args.every((arg) => /^-(?:noexit|nologo|noprofile|sta|mta)$/i.test(arg))) return false;
  } else {
    if (!args.every((arg) => /^(?:-[ilf]+|--(?:login|interactive))$/.test(arg))) return false;
  }
  return true;
}

// panes() can leave out a mod's pane that is not drawn, such as one behind a zoom: the tab's own count and its zoom tell too.
const isSplit = (tab, tabPanes) => Boolean(tab?.zoomed) || tab?.panes > 1 || tabPanes.length > 1;

/** What Cmd+W closes: in a split tab the pane with the keyboard, else the tab. Null when nobody can tell which pane that is. */
export function closeTarget(spacesList, panesList, focus) {
  const tab = (spacesList ?? []).find((s) => s?.active)?.tabs?.find((t) => t?.active);
  const tabId = tab?.id ?? focus?.tab ?? "";
  if (!tabId) return null;
  const tabPanes = (panesList ?? []).filter((p) => p?.tab === tabId);
  if (!isSplit(tab, tabPanes)) return { kind: "tab", tabId };
  const paneId = (focus?.tab === tabId && focus.pane) || tabPanes.find((p) => p.focused)?.pane;
  return paneId ? { kind: "pane", paneId } : null;
}

export function decideSafeClose({
  kind = "tab",
  tabId = "",
  paneId = "",
  spacesList = [],
  panesList = [],
  terminalsList = [],
} = {}) {
  const sList = Array.isArray(spacesList) ? spacesList : [];
  const pList = Array.isArray(panesList) ? panesList : [];
  const tList = Array.isArray(terminalsList) ? terminalsList : [];
  const mode = kind === "pane" ? "pane" : "tab";
  const pane = mode === "pane" && paneId ? (pList.find((p) => p?.pane === paneId) ?? null) : null;
  if (mode === "pane" && !pane) return { action: "noop" };
  const resolvedTabId = mode === "pane" ? (pane?.tab || tabId || "") : (tabId || "");
  if (!resolvedTabId) return { action: "noop" };
  const space = sList.find((s) => Array.isArray(s?.tabs) && s.tabs.some((t) => t?.id === resolvedTabId)) ?? null;
  if (!space) return { action: "noop" };
  const spTabs = space.tabs ?? [];
  const tab = spTabs.find((t) => t?.id === resolvedTabId) ?? null;
  if (!tab) return { action: "noop" };
  const tabPanes = pList.filter((p) => p?.tab === resolvedTabId);
  const split = isSplit(tab, tabPanes);
  if (mode === "pane" && split) {
    return { action: "close-direct", kind: "pane", paneId: pane.pane, tabId: resolvedTabId, spaceId: space.id };
  }
  if (spTabs.length > 1) {
    return { action: "close-direct", kind: mode, paneId: mode === "pane" ? pane.pane : paneId, tabId: resolvedTabId, spaceId: space.id };
  }
  if (!split && isIdleShellPlaceholder(tab, tabPanes, tList)) {
    return {
      action: "keep-placeholder",
      spaceId: space.id,
      spaceName: space.name || "",
      tabId: resolvedTabId,
      paneId: mode === "pane" ? pane.pane : paneId,
    };
  }
  return {
    action: "replace-and-close",
    kind: mode,
    spaceId: space.id,
    tabId: resolvedTabId,
    paneId: mode === "pane" ? pane.pane : paneId,
  };
}

/** Names one thing to close. What was agreed to (`force`) is another thing than what was only asked for. */
export const closeKey = ({ kind, tabId, paneId, force }) => `${force ? "!" : ""}${kind === "pane" ? `pane:${paneId}` : `tab:${tabId}`}`;

// Which tab to show before several close, when the one shown is among them: the anchor, else the nearest that stays.
function tabToShow(decs, anchorTabId, spacesList, panesList) {
  const tabs = spacesList.find((s) => s?.active)?.tabs ?? [], at = tabs.findIndex((t) => t?.active);
  const goes = (t) => {
    const mine = decs.filter((d) => d?.tabId === t.id);
    return mine.some((d) => d.kind !== "pane") || (mine.length > 0 && mine.length >= Math.max(t.panes ?? 0, panesList.filter((p) => p?.tab === t.id).length));
  };
  if (at < 0 || !goes(tabs[at])) return "";
  const stay = tabs.map((t, i) => ({ id: t.id, far: Math.abs(i - at), before: i < at, goes: goes(t) })).filter((t) => !t.goes);
  return (stay.find((t) => t.id === anchorTabId) ?? stay.sort((a, b) => a.far - b.far || a.before - b.before)[0])?.id ?? "";
}

// Closes what each request names: `{ items: [{ kind, tabId, paneId, force }], anchorTabId }`, or one such item by itself.
// `protect(decs)` says for each why it must not close unasked, or null. With one of them `ask` puts one question about the
// whole request, and nothing closes: the answer is a request of its own. `onDone` comes once a request is no longer under way.
export async function processSafeCloseQueue(queue, {
  getSpaces,
  getPanes,
  getTerminals,
  runAction,
  sleep,
  onKeepPlaceholder = null,
  onBeforeClose = null,
  onAfterReplace = null,
  onDone = null,
  protect = null,
  ask = null,
  asking = null,
  decide = decideSafeClose,
  pollAttempts = 18,
  pollIntervalMs = 60,
  replaceAttempts = 80,
} = {}) {
  const spacesNow = () => getSpaces?.() ?? [], panesNow = () => getPanes?.() ?? [];
  const look = ({ kind, tabId, paneId }) => decide({
    kind, tabId, paneId, spacesList: spacesNow(), panesList: panesNow(), terminalsList: getTerminals?.() ?? [],
  });
  const until = async (done, attempts) => {
    for (let i = 0; i < attempts && !done(); i++) await sleep(pollIntervalMs);
    return done();
  };
  const tabNow = (id) => spacesNow().flatMap((s) => s?.tabs ?? []).find((t) => t?.id === id);

  const close = async (dec) => {
    const pane = dec.kind === "pane";
    if (!pane || !isSplit(tabNow(dec.tabId), panesNow().filter((p) => p?.tab === dec.tabId))) onBeforeClose?.(dec);
    runAction(pane ? "pane.close" : "tab.close", pane ? { pane: dec.paneId } : { id: dec.tabId });
    await until(() => (pane ? !panesNow().some((p) => p?.pane === dec.paneId) : !tabNow(dec.tabId)), pollAttempts);
  };

  // True: put back into the queue, to wait until the question that is open is answered.
  const serve = async (request, items) => {
    const left = items.map((item) => ({ item, dec: look(item) })).filter((x) => x.dec && x.dec.action !== "noop");
    const checked = left.filter((x) => !x.item.force && x.dec.action !== "keep-placeholder");
    const why = protect && checked.length ? await protect(checked.map((x) => x.dec)) : [];
    const held = checked.map((x, i) => ({ ...x, why: why[i] })).filter((x) => x.why);
    const { anchorTabId } = request;
    if (held.length > 0) {
      if (asking?.()) {
        queue.push({ items, anchorTabId, waits: true });
        return true;
      }
      const told = new Set(held.map((x) => x.item));
      await ask({
        decs: left.map((x) => x.dec),
        held,
        // Only what the person is told about is agreed to: another one can get busy while the question is open.
        request: { items: items.map((item) => (told.has(item) ? { ...item, force: true } : item)), anchorTabId },
        rest: { items: left.map((x) => x.item).filter((item) => !told.has(item) && !item.force), anchorTabId },
      });
      return false;
    }
    // Decided again from here on: tabs can come and go while the screens are read, and with each one that closes.
    if (anchorTabId || items.length > 1) {
      const show = tabToShow(left.map((x) => look(x.item)), anchorTabId, spacesNow(), panesNow());
      if (show) runAction("tab.select", { id: show });
    }
    for (const x of left) {
      const dec = look(x.item);
      if (!dec || dec.action === "noop") continue;
      if (dec.action === "keep-placeholder") {
        onKeepPlaceholder?.(dec);
        continue;
      }
      if (!x.item.force && !checked.includes(x)) continue; // it was the empty terminal that stays: nobody looked into it
      if (dec.action !== "replace-and-close") {
        await close(dec);
        continue;
      }
      runAction("tab.new", { space: dec.spaceId });
      const made = () => spacesNow().find((s) => s?.id === dec.spaceId)?.tabs?.find((t) => t?.id && t.id !== dec.tabId);
      if (!await until(made, replaceAttempts)) continue; // the space would go with its last tab
      await close(dec);
      onAfterReplace?.(dec);
      // While its shell starts the new terminal does not count as an empty one, and a Cmd+W that waits here would replace it too.
      await until(() => !made() || look({ kind: "tab", tabId: made().id }).action !== "replace-and-close", pollAttempts);
    }
    return false;
  };

  let failure = null;
  while (queue.length > 0) {
    const request = queue.shift();
    if (!request || typeof request !== "object") continue;
    if (request.waits && asking?.()) {
      queue.push(request);
      if (queue.every((r) => r?.waits)) await sleep(pollIntervalMs);
      continue;
    }
    const items = (Array.isArray(request.items) ? request.items : [request]).filter((x) => x && typeof x === "object");
    let back = false;
    try {
      back = await serve(request, items);
    } catch (e) {
      failure ??= e; // the others still get their turn, not at some later close
    }
    if (!back) onDone?.(items);
  }
  if (failure) throw failure;
}
