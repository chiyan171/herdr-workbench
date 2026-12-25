// Which page or HTML file the selected tab shows, for the page notes.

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
