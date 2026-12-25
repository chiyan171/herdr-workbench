// Opens a file or an address in the app the system or the settings name.
import { isWinPlatform, psQuote } from "./platform-runtime.js";

export function openExternalTarget(target, { exec, platform = "macos", browserCfg = null } = {}) {
  const t = String(target ?? "").trim();
  if (!t || typeof exec !== "function") return Promise.resolve(null);
  if (isWinPlatform(platform)) {
    if (browserCfg && typeof browserCfg === "object" && browserCfg.id !== "system" && browserCfg.command) {
      return exec(String(browserCfg.command), [t], { timeout: 5000 }).catch(() => null);
    }
    return exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Start-Process -FilePath ${psQuote(t)}`], { timeout: 5000 }).catch(() => null);
  }
  if (platform === "macos" && browserCfg?.bundle && browserCfg.id !== "system") {
    return exec("sh", ["-c", 'open -b "$1" "$2" 2>/dev/null || open "$2"', "ext-open", String(browserCfg.bundle), t], { timeout: 5000 }).catch(() => null);
  }
  if (browserCfg?.command && browserCfg.id !== "system") {
    const fb = platform === "linux" ? 'xdg-open "$2"' : 'open "$2"';
    return exec("sh", ["-c", `"$1" "$2" 2>/dev/null || ${fb}`, "ext-open", String(browserCfg.command), t], { timeout: 5000 }).catch(() => null);
  }
  return exec(platform === "linux" ? "xdg-open" : "open", [t], { timeout: 5000 }).catch(() => null);
}
