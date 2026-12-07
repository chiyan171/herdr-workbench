// Zero-dep pure core for live HTML browser tabs and top-right Open in Browser resolution.
export const BROWSER_BIN = "/opt/homebrew/bin/terminal-browser";
export const isHtmlFile = (filePath) => /\.html?$/i.test(String(filePath ?? ""));

export function shouldOpenLiveHtml({ path, on = null, spaceMachine = null, select = null, hasBrowser = false }) {
  return isHtmlFile(path) && !on && !spaceMachine && !select && Boolean(hasBrowser);
}

export function htmlBrowserTabKey(spaceId, filePath) {
  return `${spaceId ?? ""}\nhtml-browser\n${filePath ?? ""}`;
}

export function buildLiveHtmlArgv(filePath, browserBin = BROWSER_BIN) {
  return ["/usr/bin/env", "TERMINAL_BROWSER_NO_TELEMETRY=1", browserBin, "open", String(filePath ?? "")];
}

export function parseFileTabKey(key) {
  const parts = String(key ?? "").split("\n");
  if (parts.length === 3 && parts[1] === "html-browser" && parts[2]) {
    return { spaceId: parts[0], mode: "html-browser", on: null, path: parts[2] };
  }
  if (parts.length >= 4 && parts[1] === "file-editor") {
    const path = parts.slice(3).join("\n");
    if (path) return { spaceId: parts[0], mode: "file-editor", on: parts[2] || null, path };
  }
  return null;
}

export function claimPendingHtmlTab(pending, space, now = Date.now()) {
  if (!pending || !space || pending.space !== space.id || !pending.key) return null;
  if (now - (pending.at ?? 0) > 10000) return null;
  const before = new Set(Array.isArray(pending.before) ? pending.before : []);
  const tabs = Array.isArray(space.tabs) ? space.tabs : [];
  const created = tabs.find((t) => !before.has(t.id) && t.name === pending.name) ?? tabs.find((t) => !before.has(t.id));
  return created ? { key: pending.key, tabId: created.id } : null;
}

export function activeHtmlForTab(fileTabs, tabId) {
  if (!tabId || !fileTabs || typeof fileTabs !== "object") return null;
  for (const [key, tid] of Object.entries(fileTabs)) {
    if (tid !== tabId) continue;
    const parsed = parseFileTabKey(key);
    if (parsed && (parsed.mode === "html-browser" || isHtmlFile(parsed.path))) {
      return { path: parsed.path, on: parsed.on, mode: parsed.mode };
    }
  }
  return null;
}

export function pruneFileTabs(fileTabs, validTabIds) {
  if (!fileTabs || typeof fileTabs !== "object") return {};
  const valid = validTabIds instanceof Set ? validTabIds : new Set(validTabIds ?? []);
  const out = {};
  for (const [k, tid] of Object.entries(fileTabs)) {
    if (typeof tid === "string" && valid.has(tid)) out[k] = tid;
  }
  return out;
}
