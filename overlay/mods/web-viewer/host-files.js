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
