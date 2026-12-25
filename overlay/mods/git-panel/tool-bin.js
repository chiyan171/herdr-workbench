// Where a command-line tool is on this computer.
import { fileExists, isWinPlatform, readRuntimeEnv } from "./platform-runtime.js";

function winToolCandidates(name, homeDir) {
  const h = String(homeDir ?? "").replace(/[\\/]+$/, "");
  const localApp = h ? `${h}\\AppData\\Local` : "";
  const exe = /\.[a-z0-9]+$/i.test(name) ? name : `${name}.exe`;
  const byName = {
    rg: [
      `${localApp}\\Programs\\ripgrep\\rg.exe`,
      `${h}\\scoop\\shims\\rg.exe`,
      `${h}\\.cargo\\bin\\rg.exe`,
      "C:\\Program Files\\ripgrep\\rg.exe",
    ],
    hc: [
      `${localApp}\\Programs\\herdr-core\\hc.exe`,
      `${h}\\.local\\bin\\hc.exe`,
    ],
    gh: [
      `${localApp}\\Programs\\gh\\bin\\gh.exe`,
      "C:\\Program Files\\GitHub CLI\\gh.exe",
      `${h}\\scoop\\shims\\gh.exe`,
    ],
    glab: [
      `${localApp}\\Programs\\glab\\bin\\glab.exe`,
      `${h}\\scoop\\shims\\glab.exe`,
    ],
    hb: [
      `${h}\\.cargo\\bin\\hb.exe`,
      `${h}\\.local\\bin\\hb.exe`,
      `${h}\\scoop\\shims\\hb.exe`,
    ],
    pdftoppm: [
      `${localApp}\\Programs\\poppler\\Library\\bin\\pdftoppm.exe`,
      `${localApp}\\Programs\\poppler\\bin\\pdftoppm.exe`,
      `${h}\\scoop\\shims\\pdftoppm.exe`,
    ],
    pdfinfo: [
      `${localApp}\\Programs\\poppler\\Library\\bin\\pdfinfo.exe`,
      `${localApp}\\Programs\\poppler\\bin\\pdfinfo.exe`,
      `${h}\\scoop\\shims\\pdfinfo.exe`,
    ],
    pdftotext: [
      `${localApp}\\Programs\\poppler\\Library\\bin\\pdftotext.exe`,
      `${localApp}\\Programs\\poppler\\bin\\pdftotext.exe`,
      `${h}\\scoop\\shims\\pdftotext.exe`,
    ],
    soffice: [
      `${localApp}\\Programs\\LibreOffice\\program\\soffice.exe`,
      "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
      "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
    ],
  };
  return (byName[name] ?? [`${localApp}\\Programs\\${name}\\${exe}`, `${h}\\scoop\\shims\\${exe}`, `${h}\\.local\\bin\\${exe}`]).filter(Boolean);
}

export async function findToolBin(name, { exec, home = "", appHome = "", platform = "", noSubprocess = false } = {}) {
  const cacheMap = (globalThis[Symbol.for("herdr.toolBins.v1")] ??= new Map());
  if (cacheMap.has(name)) return cacheMap.get(name);

  const rt = await readRuntimeEnv(appHome);
  if (typeof rt?.[name] === "string" && rt[name] && await fileExists(rt[name])) {
    cacheMap.set(name, rt[name]);
    return rt[name];
  }

  const win = isWinPlatform(platform) || /^[a-zA-Z]:[\\/]/.test(String(home || appHome || ""));
  if (win) {
    for (const cand of winToolCandidates(name, home)) {
      if (await fileExists(cand)) {
        cacheMap.set(name, cand);
        return cand;
      }
    }
    if (!noSubprocess && typeof exec === "function") {
      const r = await exec("where.exe", [name], { timeout: 2500 }).catch(() => null);
      const first = r?.code === 0 ? r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) : null;
      if (first) {
        cacheMap.set(name, first);
        return first;
      }
    }
    return null;
  }

  if (noSubprocess && globalThis.process?.env?.PATH) {
    const sep = process.platform === "win32" ? ";" : ":";
    for (const dir of String(globalThis.process.env.PATH).split(sep).filter(Boolean)) {
      const p = `${dir.replace(/\/+$/, "")}/${name}`;
      if (await fileExists(p)) {
        cacheMap.set(name, p);
        return p;
      }
    }
  }
  for (const p of [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, `${home}/.local/bin/${name}`, `${home}/.cargo/bin/${name}`]) {
    if (await fileExists(p)) {
      cacheMap.set(name, p);
      return p;
    }
  }
  if (!noSubprocess && typeof exec === "function") {
    const r = await exec("sh", ["-c", 'command -v -- "$1" 2>/dev/null || true', "rt-tool", name], { timeout: 2000 }).catch(() => null);
    const hit = r?.code === 0 ? r.stdout.trim() : "";
    if (hit) {
      cacheMap.set(name, hit);
      return hit;
    }
  }
  return null;
}
