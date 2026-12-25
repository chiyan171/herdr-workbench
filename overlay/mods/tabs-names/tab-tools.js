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

export const isHtml = (p) => /\.html?$/i.test(String(p ?? ""));

export function activeHtmlForTab(fileTabs, tabId) {
  if (!tabId || !fileTabs || typeof fileTabs !== "object") return null;
  for (const [k, tid] of Object.entries(fileTabs)) {
    if (tid !== tabId) continue;
    const parts = k.split("\n");
    if (parts.length === 3 && parts[1] === "html-browser" && parts[2]) return { path: parts[2], on: null };
    if (parts.length >= 4 && parts[1] === "file-editor") {
      const path = parts.slice(3).join("\n");
      if (isHtml(path)) return { path, on: parts[2] || null };
    }
  }
  return null;
}

const WEB_URL_RE = /(?:https?:\/\/|localhost:\d+|127\.0\.0\.1(?::\d+)?|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|www\.[a-z0-9-]+\.[a-z]{2,})/i;
const FULL_HTTP_RE = /https?:\/\/[^\s"'<>]+/i;

export function activeWebUrlForTab(webTabs, tabId, selectedPanes = [], selectedTab = null) {
  if (!tabId) return null;
  if (webTabs && typeof webTabs === "object") {
    for (const [k, tid] of Object.entries(webTabs)) {
      if (tid !== tabId) continue;
      const parts = k.split("\n");
      if (parts.length >= 3 && parts[1] === "web-browser") {
        const u = parts.slice(2).join("\n").trim();
        if (u) return u;
      }
    }
  }
  if (Array.isArray(selectedPanes)) {
    for (let i = 0; i < selectedPanes.length; i++) {
      const p = selectedPanes[i];
      if (!p) continue;
      if (typeof p.url === "string" && /^https?:\/\//i.test(p.url.trim())) return p.url.trim();
      const argStr = [
        ...(Array.isArray(p.argv) ? p.argv : []),
        ...(Array.isArray(p.foreground?.argv) ? p.foreground.argv : []),
      ].join(" ");
      const m = FULL_HTTP_RE.exec(argStr);
      if (m) return m[0];
    }
  }
  if (typeof selectedTab?.name === "string") {
    const m = FULL_HTTP_RE.exec(selectedTab.name);
    if (m) return m[0];
  }
  return null;
}

export function isWebTab(selectedTabId, selectedPanes, fileTabs, selectedTab = null, webTabs = null) {
  if (!selectedTabId) return false;
  if (activeHtmlForTab(fileTabs, selectedTabId)) return true;
  if (activeWebUrlForTab(webTabs, selectedTabId, selectedPanes, selectedTab)) return true;
  if (selectedTab && typeof selectedTab.name === "string" && (selectedTab.name.startsWith("🌐 ") || WEB_URL_RE.test(selectedTab.name))) return true;
  if (!Array.isArray(selectedPanes)) return false;
  for (let i = 0; i < selectedPanes.length; i++) {
    const p = selectedPanes[i];
    if (!p) continue;
    const key = String(p.program?.key ?? "").toLowerCase();
    const name = String(p.program?.name ?? "").toLowerCase();
    const mod = String(p.mod ?? "").toLowerCase();
    if (key.includes("terminal-browser") || name.includes("terminal-browser") || key === "browser" || mod === "browser" || mod === "webview") return true;
    if (typeof p.url === "string" && p.url.trim()) return true;
    const argv = Array.isArray(p.argv) ? p.argv.join(" ") : "";
    const fgArgv = Array.isArray(p.foreground?.argv) ? p.foreground.argv.join(" ") : "";
    if (argv.includes("terminal-browser") || fgArgv.includes("terminal-browser")) return true;
    if (typeof p.title === "string" && (p.title.startsWith("🌐 ") || WEB_URL_RE.test(p.title))) return true;
  }
  return false;
}

export function extractWebMatchHint(activeHtml, selectedPanes, selectedTab = null, activeWebUrl = null) {
  let urlMatch = activeHtml?.path ? activeHtml.path.split(/[/\\]/).pop() : (typeof activeWebUrl === "string" && activeWebUrl.trim() ? activeWebUrl.trim() : "");
  let titleMatch = "";
  if (Array.isArray(selectedPanes)) {
    for (let i = 0; i < selectedPanes.length; i++) {
      const p = selectedPanes[i];
      if (!p) continue;
      if (!urlMatch && typeof p.url === "string" && p.url.trim()) urlMatch = p.url.trim();
      const argStr = [
        ...(Array.isArray(p.argv) ? p.argv : []),
        ...(Array.isArray(p.foreground?.argv) ? p.foreground.argv : []),
      ].join(" ");
      if (!urlMatch) {
        const m = WEB_URL_RE.exec(argStr);
        if (m) urlMatch = m[0];
      }
      if (!titleMatch && typeof p.title === "string" && p.title.trim()) {
        titleMatch = p.title.replace(/^🌐\s*/, "").trim();
      }
    }
  }
  if (!titleMatch && typeof selectedTab?.name === "string" && selectedTab.name.trim()) {
    titleMatch = selectedTab.name.replace(/^🌐\s*/, "").trim();
  }
  return { urlMatch, titleMatch };
}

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

export function isStandaloneGitVisible(standalone, activeSpace, allPanes, ownTabId = null) {
  if (!standalone) return null;
  if (!activeSpace) return false;
  const activeTab = activeSpace.tabs?.find((t) => t.active)?.id;
  if (!activeTab) return false;
  if (ownTabId) return activeTab === ownTabId;
  return Array.isArray(allPanes) && allPanes.some((p) => p.tab === activeTab && p.mod === "git-panel");
}

export function computeRelativePath(filePath, rootPath) {
  const fNorm = String(filePath ?? "").trim().replace(/\\/g, "/");
  const rNorm = String(rootPath ?? "").trim().replace(/\\/g, "/");
  const f = fNorm.replace(/\/+$/, "") || (fNorm.startsWith("/") ? "/" : "");
  const r = rNorm.replace(/\/+$/, "") || (rNorm.startsWith("/") ? "/" : "");
  if (!f || !r) return null;
  if (f === r) return "";
  if (r === "/") return f.startsWith("/") ? f.slice(1) : null;
  if (f.startsWith(`${r}/`)) return f.slice(r.length + 1);
  if (/^[a-zA-Z]:/.test(f) && /^[a-zA-Z]:/.test(r) && f.toLowerCase().startsWith(`${r.toLowerCase()}/`)) {
    return f.slice(r.length + 1);
  }
  return null;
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
  if (mode === "pane" && tabPanes.length > 1) {
    return { action: "close-direct", kind: "pane", paneId: pane.pane, tabId: resolvedTabId, spaceId: space.id };
  }
  if (spTabs.length > 1) {
    return { action: "close-direct", kind: mode, paneId: mode === "pane" ? pane.pane : paneId, tabId: resolvedTabId, spaceId: space.id };
  }
  if (isIdleShellPlaceholder(tab, tabPanes, tList)) {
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

export async function processSafeCloseQueue(queue, {
  getSpaces,
  getPanes,
  getTerminals,
  runAction,
  sleep,
  onKeepPlaceholder = null,
  onBeforeReplace = null,
  onAfterReplace = null,
  mayClose = null,
  decide = decideSafeClose,
  pollAttempts = 18,
  pollIntervalMs = 60,
  settleMs = 30,
} = {}) {
  while (queue.length > 0) {
    const item = queue.shift();
    if (!item || typeof item !== "object") continue;
    const dec = decide({
      kind: item.kind,
      tabId: item.tabId,
      paneId: item.paneId,
      spacesList: getSpaces?.() ?? [],
      panesList: getPanes?.() ?? [],
      terminalsList: getTerminals?.() ?? [],
    });
    if (!dec || dec.action === "noop") continue;
    if (dec.action !== "keep-placeholder" && !item.force && mayClose) {
      // Decided again afterwards: tabs can come and go while the screen is read.
      if (await mayClose(dec)) queue.unshift({ ...item, force: true });
      continue;
    }
    if (dec.action === "close-direct") {
      runAction(
        dec.kind === "pane" ? "pane.close" : "tab.close",
        dec.kind === "pane" ? { pane: dec.paneId } : { id: dec.tabId },
      );
      if (settleMs > 0) await sleep(settleMs);
      continue;
    }
    if (dec.action === "keep-placeholder") {
      onKeepPlaceholder?.(dec);
      continue;
    }
    if (dec.action === "replace-and-close") {
      onBeforeReplace?.(dec);
      runAction("tab.new", { space: dec.spaceId });
      let replaced = false;
      for (let i = 0; i < pollAttempts; i++) {
        await sleep(pollIntervalMs);
        const spNow = (getSpaces?.() ?? []).find((s) => s?.id === dec.spaceId);
        if ((spNow?.tabs ?? []).some((t) => t?.id && t.id !== dec.tabId)) {
          replaced = true;
          break;
        }
      }
      if (replaced) {
        runAction(
          dec.kind === "pane" ? "pane.close" : "tab.close",
          dec.kind === "pane" ? { pane: dec.paneId } : { id: dec.tabId },
        );
        onAfterReplace?.(dec);
        if (queue.length > 0 && settleMs > 0) await sleep(settleMs);
      }
    }
  }
}
