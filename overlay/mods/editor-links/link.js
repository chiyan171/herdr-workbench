// Unified terminal link handler: Cmd-click (Ctrl-click) on URLs or file paths in any terminal.
// - Supported Files documents -> docview (Office/PDF/CSV/image), terminal-browser (local HTML), or file-editor (Markdown/code/text with :line:col / #L jump).
// - Web URLs (http/https) -> deduplicated Herdr terminal-browser live tab (fallback "pass" if remote or unavailable).
//   localhost in a terminal of an SSH machine is that machine's -> through a tunnel.
// - Unsupported document/binary formats & non-http(s) URI schemes -> external OS default app.
import { appHome, notify, panes, setShared, shared, spaces, run, exec, home, window as app } from "herdr";
import { classifyTarget, parseLinkPlace } from "./link-target.js";
import { openBuiltinWebOrHtml } from "./link-router.js";
import { openPort } from "./open-port.js";
import { fileExists, isWinPlatform } from "./platform-runtime.js";
import { openExternalTarget } from "./open-external.js";

const pendingOpens = new Map();
function isDuplicateOpen(key) {
  const now = Date.now();
  const prev = pendingOpens.get(key) || 0;
  if (now - prev < 600) return true;
  pendingOpens.set(key, now);
  if (pendingOpens.size > 64) {
    for (const [k, ts] of pendingOpens) if (now - ts > 5000) pendingOpens.delete(k);
  }
  return false;
}

const EDITOR = "file-editor";
const CHECK_FOR = 5000;

function webTabName(url) {
  try {
    const u = new URL(url);
    const tail = u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "").slice(0, 24) : "";
    return `🌐 ${u.host}${tail}`;
  } catch {
    return `🌐 ${String(url).replace(/^https?:\/\//i, "").slice(0, 32)}`;
  }
}

async function openWebInHerdr(url, sp) {
  const res = await openBuiltinWebOrHtml({
    kind: "web",
    target: url,
    name: webTabName(url),
    space: sp,
    key: `${sp?.id ?? ""}\nweb-browser\n${url}`,
    exec, run, setShared, shared,
    appHome: appHome(),
    platform: app()?.platform ?? "macos",
  });
  return res === "failed" ? "pass" : "handled";
}

// By the host as a URL parser writes it: 127.1 is 127.0.0.1, and ::ffff:127.0.0.1 is ::ffff:7f00:1.
const LOOPBACK = /^(?:(?:.+\.)?localhost\.?|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\]|\[::ffff:(?:7f[\da-f]{2}:[\da-f]{1,4}|0:0)\])$/;

/** The port and the rest of a page that says it is on the machine itself, else null. A name and password in it are left out: the page asks for them. */
export function loopbackPort(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const scheme = /^(https?):$/.exec(u.protocol)?.[1];
  if (!scheme || !LOOPBACK.test(u.hostname)) return null;
  return { scheme, port: Number(u.port || (scheme === "https" ? 443 : 80)), path: u.pathname + u.search + u.hash };
}

async function openFileTarget(target, on, sp) {
  const path = target.path;
  if (!path) return "pass";
  // Only a regular file (not a folder, not a missing one): folders & missing files fall through.
  const localWin = !on && isWinPlatform(app()?.platform);
  try {
    if (localWin) {
      if (!(await fileExists(path))) return "pass";
    } else {
      const r = await exec("test", ["-f", path], { on, timeout: CHECK_FOR });
      if (r.code !== 0) return "pass";
    }
  } catch {
    return "pass";
  }
  if (target.kind === "external-file") {
    if (!on) {
      const r = await openExternalTarget(path, { exec, platform: app()?.platform ?? "macos" });
      return r?.code === 0 ? "handled" : "pass";
    }
    return "pass";
  }
  if (target.kind === "html" && !on && !sp?.machine && (shared("web.openPolicy") === "external" || shared("web.engine") === "external")) {
    const r = await openExternalTarget(path, { exec, platform: app()?.platform ?? "macos", browserCfg: shared("web.externalBrowser") });
    return r?.code === 0 ? "handled" : "pass";
  }
  const at = target.col ? target.col - 1 : 0;
  const select = target.line ? { line: target.line, start: at, end: at } : null;
  const forceEditor = Boolean(select);
  const now = Date.now();
  const tabIds = new Set((sp?.tabs ?? []).map((t) => t.id));
  const tracked = sp?.id ? shared("herdr.toolTabs")?.[`${sp.id}\neditor`] : null;
  const existing = (tracked && tabIds.has(tracked) ? tracked : null)
    ?? panes().find((p) => p.mod === EDITOR && tabIds.has(p.tab))?.tab
    ?? (sp?.tabs ?? []).find((t) => t.name === "Files" && !(Array.isArray(t.terminals) && t.terminals.length > 0))?.id
    ?? null;
  if (existing) {
    setShared(`${EDITOR}.open`, { space: sp?.id ?? null, tab: existing, path, on, select, forceEditor, at: now });
    run("tab.select", { id: existing });
    return "handled";
  }
  const curQ = Array.isArray(shared("herdr.fileOpenQueue")) ? shared("herdr.fileOpenQueue") : [];
  setShared("herdr.fileOpenQueue", [...curQ, { space: sp?.id ?? null, path, on, select, forceEditor, at: now }]);
  const pend = shared("herdr.pendingFilesWorkspace");
  if (sp?.id && pend && pend.space === sp.id && now - (pend.at || 0) < 1500) return "handled";
  if (sp?.id) setShared("herdr.pendingFilesWorkspace", { space: sp.id, at: now });
  run("tab.new", { name: "Files", space: sp?.id, mod: EDITOR, props: { workspace: sp?.id ?? null } });
  return "handled";
}

const remoteHomeCache = globalThis[Symbol.for("editor-links.remoteHomes.v1")] ??= new Map();
async function resolveHomeForMachine(on) {
  if (!on) return home();
  const sharedHomes = shared("herdr.remoteHomes");
  if (sharedHomes && typeof sharedHomes[on] === "string" && sharedHomes[on]) {
    remoteHomeCache.set(on, sharedHomes[on]);
    return sharedHomes[on];
  }
  if (remoteHomeCache.has(on)) return remoteHomeCache.get(on);
  const r = await exec("sh", ["-c", 'printf %s "$HOME"'], { on, timeout: 4000 }).catch(() => null);
  const dir = r?.code === 0 ? r.stdout.trim() : "";
  if (dir.startsWith("/")) {
    remoteHomeCache.set(on, dir);
    return dir;
  }
  return "";
}

export async function handleLink({ link, source }) {
  if (!source?.tab) return "pass";
  const on = source.machine ?? null;
  const sp = spaces().find((s) => s.active);
  const h = on ? await resolveHomeForMachine(on) : home();

  if (link.kind === "url") {
    const rawUrl = link.url || link.raw;
    if (isDuplicateOpen(`url:${on ?? ""}:${rawUrl}`)) return "handled";
    const target = classifyTarget(rawUrl, { cwd: source.cwd ?? "", home: h, machine: on });
    if (target.kind === "web") {
      if (!on && !sp?.machine) return openWebInHerdr(target.url, sp);
      const port = on && loopbackPort(target.url);
      if (!port) return "pass";
      await openPort({ ...port, on, space: sp }).catch((e) => notify({ title: `打不开 ${on}:${port.port}`, body: e.message, level: "error" }));
      return "handled";
    }
    if (target.kind === "docview" || target.kind === "html" || target.kind === "editor" || target.kind === "external-file") {
      return openFileTarget(target, on, sp);
    }
    return "pass";
  }

  if (link.kind !== "file") return "pass";
  const own = parseLinkPlace(link.raw);
  const line = link.line ?? own.line;
  const col = link.line ? (link.column ?? null) : own.col;
  const baseRaw = link.path ? `${link.path}${line ? `:${line}${col ? `:${col}` : ""}` : ""}` : link.raw;
  if (isDuplicateOpen(`file:${on ?? ""}:${source.cwd ?? ""}:${baseRaw}`)) return "handled";
  const target = classifyTarget(baseRaw, { cwd: source.cwd ?? "", home: h, machine: on });
  if (target.kind === "docview" || target.kind === "html" || target.kind === "editor" || target.kind === "external-file") {
    if (target.kind === "editor") {
      target.line = line ?? target.line;
      target.col = col ?? target.col;
    }
    return openFileTarget(target, on, sp);
  }
  return "pass";
}
