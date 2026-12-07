// Cmd-click (Ctrl-click) on a file path in a terminal: the file opens in its tab's editor
// (`file-editor`), at the line and column the path ends with: `src/app.ts:42`, `src/app.ts:42:7`,
// `src/app.ts(42,7)`, or the first line of a range or an anchor: `src/app.ts:5-12`,
// `src/app.ts#L42`, `src/app.ts#L5-L12`. Herdr works the line and column out itself
// (`link.line`, `link.column`) for every form but `(42,7)`; this mod's own reading is what's left.
//
// What the editor can't show goes on ("pass") to the next link handler, then to Herdr's own
// opener: archives and unsupported binaries by their name, folders, missing files, and a
// terminal outside any tab. A path in a terminal on another machine opens in the editor there.
//
// The editor is asked as the Search panel asks it (`project-search`'s `open()`): the request in
// shared `file-editor.open`, then the tab's editor pane focused, or one split in beside the pane
// that was clicked.
import { panes, setShared, shared, spaces, run, exec } from "herdr";

const EDITOR = "file-editor";
const DOCVIEW = "docview";
const DOCVIEW_EXT = /\.(docx?|docm|dotx?|rtf|odt|xlsx?|xlsm|xlsb|ods|pptx?|pptm|ppsx?|odp|hwp|hwpx|hml|csv|tsv|pdf|png|jpe?g|gif|webp|svg|bmp|ico|icns|hei[cf]|avif|tiff?)$/i;
const BINARY = /\.(psd|sketch|fig|zip|gz|tgz|bz2|xz|zst|7z|rar|dmg|pkg|iso|exe|dll|so|dylib|a|o|class|jar|wasm|pyc|woff2?|ttf|otf|eot|mp3|mp4|m4a|mov|avi|mkv|webm|wav|flac|ogg|sqlite3?|db)$/i;
// Where a file ends and its place begins, after a period that ends the sentence is taken off, in
// the order Herdr tries them (`without_suffix()` in its `src/links.rs`): an anchor, `#L42`,
// `#L5-12`, `#L5-L12`; a range, `:5-12`, `:5-L12`; then `:12`, `:12:5`, `(12)`, `(12,5)`, a colon
// after. A range or an anchor gives its first line.
const ANCHOR = /#L(\d+)(?:-L?\d+)?$/;
const RANGE = /:(\d+)-L?\d+$/;
const PLACE = /(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s*(\d+))?\)):?$/;
const CHECK_FOR = 5000;

const count = (n) => (Number(n) > 0 ? Number(n) : null);

// The line and column the clicked text ends with (1-based), or nulls, and the text without them.
function place(raw) {
  let text = raw ?? "";
  if (text.endsWith(".")) text = text.slice(0, -1);
  const lines = ANCHOR.exec(text) ?? RANGE.exec(text);
  if (lines) return { line: count(lines[1]), col: null, rest: text.slice(0, lines.index) };
  const m = PLACE.exec(text);
  if (!m) return { line: null, col: null, rest: text };
  return { line: count(m[1] ?? m[3]), col: count(m[2] ?? m[4]), rest: text.slice(0, m.index) };
}

// The file's path on its machine. Herdr resolves a local one (`link.path`); one on another
// machine is worked out here, from the text and the terminal's folder there.
function where(link, source, rest) {
  if (link.path) return link.path;
  if (!source.machine) return null;
  let p = rest;
  if (p.startsWith("file://")) {
    try { p = decodeURIComponent(new URL(p).pathname); } catch { return null; }
  }
  if (p.startsWith("/")) return p;
  if (p.startsWith("~")) return null; // the remote home isn't known here: Herdr's own opener
  if (!source.cwd) return null;
  return `${source.cwd.replace(/\/+$/, "")}/${p.replace(/^\.\//, "")}`;
}

export async function handleLink({ link, source }) {
  if (link.kind !== "file" || !source?.tab) return "pass";
  // Herdr's line and column when it found one (never for a `file:` URI), else the mod's own.
  const own = place(link.raw);
  const line = link.line ?? own.line, col = link.line ? link.column ?? null : own.col;
  const path = where(link, source, own.rest);
  if (!path || BINARY.test(path)) return "pass";
  const on = source.machine ?? null;
  // Only a regular file (not a folder, not a missing one): the editor would show an error.
  try {
    const r = await exec("test", ["-f", path], { on, timeout: CHECK_FOR });
    if (r.code !== 0) return "pass";
  } catch {
    return "pass";
  }
  const targetMod = !line && DOCVIEW_EXT.test(path) ? DOCVIEW : EDITOR;
  const at = col ? col - 1 : 0;
  const select = targetMod === EDITOR && line ? { line, start: at, end: at } : null;
  const sp = spaces().find((s) => s.active);
  if (targetMod === EDITOR && !select && /\.html?$/i.test(path) && !on && !sp?.machine) {
    const hkey = `${sp?.id ?? ""}\nhtml-browser\n${path}`, hexist = shared("herdr.fileTabs")?.[hkey];
    if (hexist && sp?.tabs?.some((t) => t.id === hexist)) { run("tab.select", { id: hexist }); return "handled"; }
    const hname = path.split("/").filter(Boolean).pop() || path;
    setShared("herdr.pendingHtmlTab", { space: sp?.id, key: hkey, name: hname, path, before: (sp?.tabs ?? []).map((t) => t.id), at: Date.now() });
    run("tab.new", { name: hname, space: sp?.id, argv: ["/usr/bin/env", "TERMINAL_BROWSER_NO_TELEMETRY=1", "/opt/homebrew/bin/terminal-browser", "open", path] });
    return "handled";
  }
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
