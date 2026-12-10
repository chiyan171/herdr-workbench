// Unified terminal link handler: Cmd-click (Ctrl-click) on URLs or file paths in any terminal.
// - Supported Files documents -> docview (Office/PDF/CSV/image), terminal-browser (local HTML), or file-editor (Markdown/code/text with :line:col / #L jump).
// - Web URLs (http/https) -> deduplicated Herdr terminal-browser live tab (fallback "pass" if remote or unavailable).
// - Unsupported document/binary formats & non-http(s) URI schemes -> external OS default app.
import { setShared, shared, spaces, run, exec, home, window as app } from "herdr";
import { classifyTarget, parseLinkPlace, resolveExternalOpenCommand, resolveWebOpenRoute } from "./link-router.js";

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
const DOCVIEW = "docview";
const TERMINAL_BROWSER = "/opt/homebrew/bin/terminal-browser";
const CHECK_FOR = 5000;

let hasTerminalBrowser = null;
async function checkTerminalBrowser() {
  if (hasTerminalBrowser !== null) return hasTerminalBrowser;
  try {
    const r = await exec("test", ["-x", TERMINAL_BROWSER], { timeout: 2000 });
    hasTerminalBrowser = r.code === 0;
  } catch {
    hasTerminalBrowser = false;
  }
  return hasTerminalBrowser;
}

function webTabName(url) {
  try {
    const u = new URL(url);
    const tail = u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "").slice(0, 24) : "";
    return `🌐 ${u.host}${tail}`;
  } catch {
    return `🌐 ${String(url).replace(/^https?:\/\//i, "").slice(0, 32)}`;
  }
}

async function openInExternalBrowser(target) {
  const cmd = resolveExternalOpenCommand(target, shared("web.externalBrowser"), app()?.platform ?? "macos");
  const r = await exec(cmd.command, cmd.args, { timeout: CHECK_FOR }).catch(() => null);
  return r?.code === 0 ? "handled" : "pass";
}

async function openWebInHerdr(url, sp) {
  if (resolveWebOpenRoute({ kind: "web", target: url, policy: shared("web.openPolicy") }) === "external") {
    return openInExternalBrowser(url);
  }
  if (!(await checkTerminalBrowser())) return "pass";
  const wkey = `${sp?.id ?? ""}\nweb-browser\n${url}`;
  const existing = shared("herdr.webTabs")?.[wkey];
  if (existing && sp?.tabs?.some((t) => t.id === existing)) {
    run("tab.select", { id: existing });
    return "handled";
  }
  const name = webTabName(url);
  setShared("herdr.pendingWebTab", {
    space: sp?.id,
    key: wkey,
    name,
    url,
    before: (sp?.tabs ?? []).map((t) => t.id),
    at: Date.now(),
  });
  run("tab.new", {
    name,
    space: sp?.id,
    argv: ["/usr/bin/env", "TERMINAL_BROWSER_NO_TELEMETRY=1", TERMINAL_BROWSER, "open", url],
  });
  return "handled";
}

async function openFileTarget(target, on, sp) {
  const path = target.path;
  if (!path) return "pass";
  // Only a regular file (not a folder, not a missing one): folders & missing files fall through.
  try {
    const r = await exec("test", ["-f", path], { on, timeout: CHECK_FOR });
    if (r.code !== 0) return "pass";
  } catch {
    return "pass";
  }
  if (target.kind === "external-file") {
    if (!on) {
      const opener = app()?.platform === "macos" ? "open" : "xdg-open";
      const r = await exec(opener, [path], { timeout: CHECK_FOR }).catch(() => null);
      return r?.code === 0 ? "handled" : "pass";
    }
    return "pass";
  }
  if (target.kind === "html" && !on && !sp?.machine) {
    if (resolveWebOpenRoute({ kind: "html", target: path, policy: shared("web.openPolicy") }) === "external") {
      return openInExternalBrowser(path);
    }
    if (!(await checkTerminalBrowser())) return "pass";
    const hkey = `${sp?.id ?? ""}\nhtml-browser\n${path}`;
    const hexist = shared("herdr.fileTabs")?.[hkey];
    if (hexist && sp?.tabs?.some((t) => t.id === hexist)) {
      run("tab.select", { id: hexist });
      return "handled";
    }
    const hname = path.split("/").filter(Boolean).pop() || path;
    setShared("herdr.pendingHtmlTab", {
      space: sp?.id,
      key: hkey,
      name: hname,
      path,
      before: (sp?.tabs ?? []).map((t) => t.id),
      at: Date.now(),
    });
    run("tab.new", {
      name: hname,
      space: sp?.id,
      argv: ["/usr/bin/env", "TERMINAL_BROWSER_NO_TELEMETRY=1", TERMINAL_BROWSER, "open", path],
    });
    return "handled";
  }
  const targetMod = target.kind === "docview" ? DOCVIEW : EDITOR;
  const at = target.col ? target.col - 1 : 0;
  const select = targetMod === EDITOR && target.line ? { line: target.line, start: at, end: at } : null;
  const key = `${sp?.id ?? ""}\n${targetMod}\n${on ?? ""}\n${path}`;
  const existing = shared("herdr.fileTabs")?.[key];
  if (existing && sp?.tabs?.some((t) => t.id === existing)) {
    if (select) setShared(`${EDITOR}.open`, { tab: existing, path, on, at: Date.now(), select });
    run("tab.select", { id: existing });
    return "handled";
  }
  const name = path.split("/").filter(Boolean).pop() || path;
  run("tab.new", { name, space: sp?.id, mod: targetMod, props: { file: path, on, ...(select ? { select } : {}) } });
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
      return "pass";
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
