// The commands that open a target in the person's browser, or show a file in Finder or Explorer.
import { psQuote } from "./platform-runtime.js";

export function formatExternalBrowserLabel(browserCfg) {
  if (!browserCfg || browserCfg === "system" || browserCfg?.id === "system") return "系统默认浏览器";
  const name = typeof browserCfg === "object" ? String(browserCfg.name ?? "").trim() : "";
  return name || "系统默认浏览器";
}

// Not explorer.exe itself: it ends with 1 also when all went well.
const startProcess = (what) => ({ command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", `Start-Process -FilePath ${what}`] });

export function resolveExternalOpenCommand(target, browserCfg = null, platform = "macos") {
  const t = String(target ?? "").trim();
  const sysCmd = platform === "linux" ? "xdg-open" : platform === "windows" ? "cmd" : "open";
  const cfg = browserCfg && typeof browserCfg === "object" && browserCfg.id !== "system" ? browserCfg : null;
  if (cfg?.bundle && platform === "macos") {
    return {
      command: "sh",
      args: ["-c", 'open -b "$1" "$2" 2>/dev/null || open "$2"', "ext-open", String(cfg.bundle), t],
      configured: true,
      label: formatExternalBrowserLabel(cfg),
    };
  }
  if (cfg?.command) {
    if (platform === "windows") {
      return {
        command: String(cfg.command),
        args: [t],
        configured: true,
        label: formatExternalBrowserLabel(cfg),
      };
    }
    const fallback = platform === "linux" ? 'xdg-open "$2"' : 'open "$2"';
    return {
      command: "sh",
      args: ["-c", '"$1" "$2" 2>/dev/null || ' + fallback, "ext-open", String(cfg.command), t],
      configured: true,
      label: formatExternalBrowserLabel(cfg),
    };
  }
  if (platform === "windows") {
    return { ...startProcess(psQuote(t)), configured: false, label: "系统默认浏览器" };
  }
  return { command: sysCmd, args: [t], configured: false, label: "系统默认浏览器" };
}

export function revealInFinderLabel(platform = "macos") {
  if (platform === "windows") return "Show in File Explorer";
  if (platform === "linux") return "Show in File Manager";
  return "Reveal in Finder";
}

export function resolveRevealInFinderCommand(filePath, platform = "macos") {
  let raw = typeof filePath === "string" ? filePath.trim() : "";
  if (!raw || /[\0\r\n]/.test(raw)) return null;
  if (/^file:\/\//i.test(raw)) {
    const stripped = raw.replace(/^file:\/\/(?:localhost)?/i, "");
    try { raw = decodeURIComponent(stripped); } catch { raw = stripped; }
    raw = raw.trim();
    if (!raw || /[\0\r\n]/.test(raw)) return null;
  }
  if (raw.startsWith("-")) return null;
  if (platform === "windows") {
    const winPath = raw.replace(/\//g, "\\");
    if (/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+\\?)$/i.test(winPath)) {
      return startProcess(psQuote(winPath));
    }
    return startProcess(`'explorer.exe' -ArgumentList ${psQuote(`/select,"${winPath}"`)}`);
  }
  if (platform === "linux") {
    const clean = raw.replace(/\/+$/, "");
    const slash = clean.lastIndexOf("/");
    const dir = slash > 0 ? clean.slice(0, slash) : "/";
    return { command: "xdg-open", args: [dir] };
  }
  return { command: "open", args: ["-R", raw] };
}
