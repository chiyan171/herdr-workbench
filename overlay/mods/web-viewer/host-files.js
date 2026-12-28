// What the tab of a web page tells its host again and again goes through files. For a fetch of a mod, Herdr reads every
// certificate of the keychain: 0.4 s each time, most of it on a core.

import { readFile, unlink, writeFile } from "fs/promises";

const WAITS = [2, 3, 3, 4, 4, 4, 5, 5, 5, 5, 10, 20, 40, 80, 160, 300];
let asked = 0;

/** The host's answer to /state, /sync or /backdrop, or null when none comes: then ask it over HTTP. */
export async function askHost(dataRoot, port, ep, body, sleep) {
  const tab = String(body.tabId ?? "");
  if (!port || !sleep || !/^[\w-]{1,120}$/.test(tab)) return null;
  const dir = `${dataRoot}/files-${port}`, place = ep === "/backdrop" ? `${tab}.picture` : tab, n = `${Date.now()}-${(asked += 1)}`, ask = `${dir}/ask/${tab}.${n}`;
  try {
    await writeFile(ask, JSON.stringify({ ep, body }));
    for (const ms of WAITS) {
      await sleep(ms);
      const said = await readFile(`${dir}/answer/${place}`, "utf8").then(JSON.parse).catch(() => null);
      if (said?.n === n) return said.a;
    }
    // Read late, it would undo what the tab says over HTTP from here on.
    await unlink(ask);
  } catch {}
  return null;
}

/** Fire-and-forget file ask for view teardown (`/close`): writes the ask file immediately (<1 ms, zero sleep/HTTP) so closing a tab hides NSPanel even if Herdr cancels the view's async tasks. */
export async function tellHost(dataRoot, port, ep, body) {
  const tab = String(body?.tabId ?? "");
  if (!port || !/^[\w-]{1,120}$/.test(tab)) return false;
  const dir = `${dataRoot}/files-${port}`, n = `${Date.now()}-${(asked += 1)}`, ask = `${dir}/ask/${tab}.${n}`;
  try {
    await writeFile(ask, JSON.stringify({ ep, body }));
    return true;
  } catch {
    return false;
  }
}

// The starts of the web view host by all mods, kept in shared("web.starts"). One that macOS refuses, or that a page ends
// at once, is started five times. After that only the person starts another. One that ran for a minute counts no more.
export const HOST_GAVE_UP = "网页引擎试了几次都没能启动，已停止自动重试。点「重试」再试；还不行就用外部浏览器打开，并重新安装 Workbench。";
export function countHostStart(starts, now = Date.now()) {
  const at = starts?.up && now - starts.at.at(-1) > 60000 ? [] : starts?.at ?? [];
  if (at.length >= 5) throw new Error(HOST_GAVE_UP);
  return { at: [...at, now] };
}

// The widths of a page, as the host names them.
export const WIDTH_NAMES = { "": "全宽", phone: "手机", tablet: "平板", desktop: "桌面" };
