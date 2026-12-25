// Which engine shows a web page: Herdr's own web view, terminal-browser, or the person's browser.
import { resolveExternalOpenCommand } from "./open-command.js";

export const WEB_OPEN_POLICIES = ["builtin", "split", "external"];

export function isLocalOrLanUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return false;
  if (s.startsWith("/") || s.startsWith("~/") || s.startsWith("file://") || /^[a-zA-Z]:[\\/]/.test(s)) return true;
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
    const h = u.hostname.toLowerCase();
    return h === "localhost"
      || h === "127.0.0.1"
      || h === "::1"
      || h === "[::1]"
      || h === "0.0.0.0"
      || h.endsWith(".local")
      || /^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)
      || /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
      || /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(h);
  } catch {
    return false;
  }
}

export function resolveWebOpenRoute({ kind = "web", target = "", policy = "builtin" } = {}) {
  const p = WEB_OPEN_POLICIES.includes(policy) ? policy : "builtin";
  if (p === "external") return "external";
  if (p === "split") {
    if (kind === "html") return "builtin";
    return isLocalOrLanUrl(target) ? "builtin" : "external";
  }
  return "builtin";
}

export const TERMINAL_BROWSER_PROBE_SH = 'for p in "$(command -v terminal-browser 2>/dev/null)" /opt/homebrew/bin/terminal-browser /usr/local/bin/terminal-browser; do [ -x "$p" ] && printf "%s" "$p" && exit 0; done; exit 1';

let cachedTbBin;
export async function findTerminalBrowser(execFn, platform = "macos") {
  if (platform === "windows" || platform === "win32") return null;
  if (cachedTbBin !== undefined) return cachedTbBin;
  const r = await execFn("sh", ["-c", TERMINAL_BROWSER_PROBE_SH], { timeout: 2000 }).catch(() => null);
  cachedTbBin = r?.code === 0 && r.stdout?.trim() ? r.stdout.trim() : null;
  return cachedTbBin;
}

export const WEB_ENGINES = ["auto", "native", "terminal-browser", "external"];

export function normalizeWebEngine(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  return WEB_ENGINES.includes(s) ? s : "auto";
}

export function resolveBuiltinWebEngine({
  platform = "macos",
  enginePref = "auto",
  hasNativeWebView = false,
  hasTerminalBrowser = false,
} = {}) {
  const pref = normalizeWebEngine(enginePref);
  if (pref === "external") return "external";
  if (pref === "terminal-browser") return hasTerminalBrowser ? "terminal-browser" : "external";
  if (platform === "macos" && hasNativeWebView) return "web-viewer";
  if (hasTerminalBrowser) return "terminal-browser";
  return "external";
}

let cachedNativeWv;
export async function findNativeWebView(execFn, appHomePath = "") {
  if (cachedNativeWv !== undefined) return cachedNativeWv;
  if (!appHomePath) { cachedNativeWv = null; return null; }
  const bin = `${String(appHomePath).replace(/\/+$/, "")}/data/web-viewer/herdr-webview`;
  const src = `${String(appHomePath).replace(/\/+$/, "")}/mods/web-viewer/native/herdr-webview.swift`;
  const r = await execFn(
    "sh",
    ["-c", 'if [ -x "$1" ]; then printf "%s" "$1"; exit 0; fi; if [ -f "$2" ] && (command -v swiftc >/dev/null 2>&1 || [ -x /usr/bin/swiftc ]); then printf "%s" "$1"; exit 0; fi; exit 1', "wv-probe", bin, src],
    { timeout: 2000 },
  ).catch(() => null);
  cachedNativeWv = r?.code === 0 && r.stdout?.trim() ? r.stdout.trim() : null;
  return cachedNativeWv;
}

export async function openBuiltinWebOrHtml({
  kind = "web",
  target = "",
  name = "",
  space = null,
  key = "",
  exec,
  run,
  setShared,
  shared,
  appHome = "",
  platform = "macos",
  props: more = {},
} = {}) {
  const openExt = async () => {
    const cmd = resolveExternalOpenCommand(target, shared("web.externalBrowser"), platform);
    const r = await exec(cmd.command, cmd.args, { timeout: 5000 }).catch(() => null);
    return r?.code === 0 ? "external" : "failed";
  };
  if (resolveWebOpenRoute({ kind, target, policy: shared("web.openPolicy") }) === "external") {
    return openExt();
  }
  const mapKey = kind === "web" ? "herdr.webTabs" : "herdr.fileTabs";
  const pendingKey = kind === "web" ? "herdr.pendingWebTab" : "herdr.pendingHtmlTab";
  const existing = key ? shared(mapKey)?.[key] : null;
  if (existing && space?.tabs?.some((t) => t.id === existing)) {
    run("tab.select", { id: existing });
    return "reused";
  }
  const enginePref = normalizeWebEngine(shared("web.engine"));
  let nativeBin = null;
  let tbBin = null;
  if (platform === "macos" && (enginePref === "auto" || enginePref === "native")) {
    nativeBin = await findNativeWebView(exec, appHome);
  }
  if (!nativeBin && (enginePref === "terminal-browser" || enginePref === "auto" || enginePref === "native")) {
    tbBin = await findTerminalBrowser(exec, platform);
  }
  const chosen = resolveBuiltinWebEngine({
    platform,
    enginePref,
    hasNativeWebView: Boolean(nativeBin),
    hasTerminalBrowser: Boolean(tbBin),
  });
  if (chosen === "external") return openExt();
  const before = (space?.tabs ?? []).map((t) => t.id);
  const pendingPayload = kind === "web"
    ? { space: space?.id, key, name, url: target, before, at: Date.now() }
    : { space: space?.id, key, name, path: target, before, at: Date.now() };
  if (key) setShared(pendingKey, pendingPayload);
  if (chosen === "web-viewer") {
    const props = { ...more, ...(kind === "web" ? { url: target } : { file: target }) };
    // Speculative 0ms preload before tab.new spawns the new QuickJS VM (uses warm shared daemon if available)
    const wd = shared("web.daemon");
    if (wd?.port && wd?.token && typeof fetch === "function") {
      const req = fetch(`http://127.0.0.1:${wd.port}/preload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webview-token": String(wd.token) },
        body: JSON.stringify(props),
      });
      req.catch(() => {});
      Promise.race([req, Promise.resolve()]).catch(() => {});
    }
    run("tab.new", { name, space: space?.id, mod: "web-viewer", props });
    return "web-viewer";
  }
  run("tab.new", {
    name,
    space: space?.id,
    argv: ["/usr/bin/env", "TERMINAL_BROWSER_NO_TELEMETRY=1", tbBin, "open", target],
  });
  return "terminal-browser";
}
