// Opens a port of this computer or of an SSH machine in the browser.
import { appHome, exec, run, setShared, shared } from "herdr";
import { openBuiltinWebOrHtml } from "./link-router.js";
import { labelOf, openTunnel, platform } from "./port-tunnel.js";

/** Opens a page of a port. `on` is null for this computer. Throws with a reason for the person. */
export async function openPort({ on = null, host = "localhost", port, scheme = "http", path = "/", space = null }) {
  const to = on ? { on, host, port } : null;
  const where = to ? `127.0.0.1:${await openTunnel(to)}` : `${host}:${port}`;
  const target = `${scheme}://${where}${path}`;
  const done = await openBuiltinWebOrHtml({
    kind: "web", target, space, exec, run, setShared, shared, appHome: appHome(), platform: platform(),
    name: `🌐 ${to ? labelOf(to) : where}`, key: `${space?.id ?? ""}\nweb-browser\n${target}`, props: to ? { tunnel: to } : {},
  });
  if (done === "failed") throw new Error(`浏览器没有打开：${target}`);
}
