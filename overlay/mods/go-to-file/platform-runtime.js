// The platform, Node and quoting for PowerShell, the same on macOS, Windows and Linux. A copy per mod: scripts/sync-shared.mjs.
import * as fsp from "fs/promises";

export const isWinPlatform = (platform) => platform === "windows" || platform === "win32";
export const psQuote = (s) => `'${String(s ?? "").replace(/['‘’‚‛]/g, "$&$&")}'`;

export async function fileExists(p) {
  if (!p) return false;
  try {
    if (typeof fsp.exists === "function") return await fsp.exists(p);
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function readRuntimeEnv(appHomeDir) {
  const cacheKey = Symbol.for("herdr.runtimeEnv.v1");
  const cur = globalThis[cacheKey];
  if (cur && cur.dir === appHomeDir && Date.now() - cur.at < 30000) return cur.data;
  let data = null;
  if (appHomeDir) {
    try {
      const raw = await fsp.readFile(`${appHomeDir}/data/herdr-workbench/runtime-env.json`, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") data = parsed;
    } catch {}
  }
  globalThis[cacheKey] = { dir: appHomeDir, at: Date.now(), data };
  return data;
}

function winNodeCandidates(homeDir) {
  const h = String(homeDir ?? "").replace(/[\\/]+$/, "");
  return [
    `${h ? `${h}\\AppData\\Local` : ""}\\Programs\\nodejs\\node.exe`,
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Program Files (x86)\\nodejs\\node.exe",
    `${h}\\.volta\\bin\\node.exe`,
    `${h}\\scoop\\shims\\node.exe`,
  ];
}

export async function findNodeBin({ exec, home = "", appHome = "", platform = "" } = {}) {
  const cacheKey = Symbol.for("herdr.nodeBin.v1");
  const cached = globalThis[cacheKey];
  if (cached) return cached;

  const rt = await readRuntimeEnv(appHome);
  if (typeof rt?.node === "string" && rt.node && await fileExists(rt.node)) {
    globalThis[cacheKey] = rt.node;
    return rt.node;
  }

  if (isWinPlatform(platform)) {
    for (const cand of winNodeCandidates(home)) {
      if (await fileExists(cand)) {
        globalThis[cacheKey] = cand;
        return cand;
      }
    }
    if (typeof exec === "function") {
      const direct = await exec("node.exe", ["-p", "process.execPath"], { timeout: 3000 }).catch(() => null);
      if (direct?.code === 0 && direct.stdout?.trim()) {
        const p = direct.stdout.trim();
        globalThis[cacheKey] = p;
        return p;
      }
      const regPs = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $env:Path=([Environment]::GetEnvironmentVariable('Path','User'))+';'+([Environment]::GetEnvironmentVariable('Path','Machine')); $c=Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; if($c){ [Console]::Write($c.Source) }";
      const ps = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", regPs], { timeout: 4000 }).catch(() => null);
      if (ps?.code === 0 && ps.stdout?.trim()) {
        const p = ps.stdout.trim();
        globalThis[cacheKey] = p;
        return p;
      }
    }
    return null;
  }

  if (typeof exec === "function") {
    const r = await exec(
      "sh",
      ["-c", 'for p in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$1/.volta/bin/node" "$1/.fnm/aliases/default/bin/node" $(ls -d "$1"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1); do [ -x "$p" ] && { printf %s "$p"; exit 0; }; done; exit 1', "rt-node", home],
      { timeout: 3000 },
    ).catch(() => null);
    if (r?.code === 0 && r.stdout?.trim()) {
      const p = r.stdout.trim();
      globalThis[cacheKey] = p;
      return p;
    }
  }
  return null;
}
