// What the panel runs: the search itself, a replace and its undo, and a result opened in an app.
// And how its menu and its dialog ask for something.
//
// A menu or a dialog is a short-lived copy of this mod: it is gone before a program it started
// could answer. So it leaves a request in shared state, and the panel, which stays, takes it.
// Each request carries its issuing panel, result revision, root and machine. It names a result by its file (`path`, under the folder searched) and its match (`id`):
//   { op: "open",        path, id? }      in the tab's editor
//   { op: "app",         app, root, on, path, id? }
//   { op: "dismiss",     path, id? }      out of the list, until the next search
//   { op: "replace",     path, id? }      one match, or every match listed in the file
//   { op: "replace-all" }                 every match listed

import { appHome, exec, home, shared, setShared, readTextFile, writeTextFile, window as app } from "herdr";
import * as search from "./search.js";
import * as remote from "./remote.js";
import { findNodeBin, isWinPlatform } from "./platform-runtime.js";
import { normSlash, pathBase, pathParent, pathUnder } from "./paths.js";

const KEY = "project-search.request";
// A request older than this was left by a window that closed before taking it.
const FRESH = 10000;
// How long a search may take, and the most it may say, in bytes.
const TIMEOUT = 20000, BYTES = 3000000;

export const base = (path) => pathBase(path);
export const parent = (path) => {
  const s = normSlash(path);
  return s.includes("/") ? pathParent(s) : "";
};

export function request(r) {
  const now = Date.now(), pending = {};
  for (const [panel, entry] of Object.entries(shared(KEY) ?? {})) {
    if (entry?.panel === panel && now - entry.at < FRESH) pending[panel] = entry;
  }
  pending[r.panel] = { ...r, at: now };
  setShared(KEY, pending);
}

export const waiting = (panel) => Boolean(shared(KEY)?.[panel]);

// An overlay's request belongs to one panel. Another panel may have its own pending action.
export function take(panel) {
  const pending = shared(KEY), request = pending?.[panel];
  if (!request) return null;
  const rest = { ...pending };
  delete rest[panel];
  setShared(KEY, Object.keys(rest).length ? rest : null);
  return Date.now() - request.at < FRESH ? request : null;
}

// ripgrep, cut short. Only what search.parse() reads is kept (KEEP): the match records, at
// most $1 of them, and the summary, which ends a whole answer. The other records were most of
// an answer, and moving them into the mod took time. Then at most $2 bytes. Taking no more
// ends ripgrep: it has nowhere to write. 127: there is no ripgrep.
// While it runs, its shell's number is in a file named after $3, the search's token, for
// stop(). The awk program is $4. The rest of the arguments are ripgrep's own (search.js): a
// query or a filter is never part of this text.
const PID_FILE = 'f="${TMPDIR:-/tmp}/herdr-project-search.$t"';
// Python 3 streaming fallback emitting 100% rg --json compatible match + summary lines when rg is absent on remote hosts.
const PY_FALLBACK = `import fnmatch, json, os, re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
limit = int(sys.argv[1])
args = sys.argv[2:]
ignore_case = False; fixed = False; word = False; hidden = False; crlf = False; globs = []; pat = None
i = 0
while i < len(args):
    a = args[i]
    if a in ("--json", "--no-config", "--color=never", "--no-messages", "--no-ignore"): pass
    elif a in ("--max-count", "--replace") and i + 1 < len(args): i += 1
    elif a in ("-i", "--ignore-case"): ignore_case = True
    elif a in ("-s", "--case-sensitive"): ignore_case = False
    elif a in ("-F", "--fixed-strings"): fixed = True
    elif a in ("-w", "--word-regexp"): word = True
    elif a == "--hidden": hidden = True
    elif a == "--crlf": crlf = True
    elif a in ("-g", "--glob") and i + 1 < len(args): i += 1; globs.append(args[i])
    elif a in ("-e", "--regexp") and i + 1 < len(args): i += 1; pat = args[i]
    elif a == "--":
        if pat is None and i + 1 < len(args): pat = args[i + 1]
        break
    i += 1
if not pat:
    sys.exit(0)
expr = re.escape(pat) if fixed else pat
if word: expr = r"\\b(?:" + expr + r")\\b"
try: rx = re.compile(expr, re.IGNORECASE if ignore_case else 0)
except re.error as e:
    sys.stderr.write("regex parse error: " + str(e) + "\\n"); sys.exit(2)
inc = [g for g in globs if not g.startswith("!")]
exc = [g[1:] for g in globs if g.startswith("!")]
def glob_match(p, g):
    g = g.lstrip("/")
    g2 = g[3:] if g.startswith("**/") else g
    if g2.endswith("/"): return p.startswith(g2) or ("/" + g2) in ("/" + p)
    return fnmatch.fnmatch(p, g) or fnmatch.fnmatch(p, g2) or fnmatch.fnmatch(os.path.basename(p), g2)
def allow(p):
    for g in exc:
        if glob_match(p, g): return False
    if inc and not any(glob_match(p, g) for g in inc): return False
    return True
files = []
try:
    # Without -z git puts a name with other than plain letters in quotes, escaped.
    out = subprocess.check_output(["git", "ls-files", "-z", "-co", "--exclude-standard"], stderr=subprocess.DEVNULL)
    files = [x.decode("utf-8", "replace") for x in out.split(b"\\0") if x]
except Exception:
    skip = {".git", "node_modules", ".venv", "venv", "target", "dist", "build", ".cache"}
    for r, ds, fs in os.walk("."):
        ds[:] = [d for d in ds if d not in skip and (hidden or not d.startswith("."))]
        for fn in fs:
            if not hidden and fn.startswith("."): continue
            p = os.path.join(r, fn)[2:]
            files.append(p)
files.sort()
# As ripgrep: never through a link, nor through a folder that is one, though git may still list its files.
links = {"": False}
def linked(p):
    if p not in links: links[p] = linked(os.path.dirname(p)) or os.path.islink(p)
    return links[p]
def read(p):
    try:
        st = os.stat(p)
        if st.st_size == 0 or st.st_size > 4 * 1024 * 1024: return None
        with open(p, "rb") as f: raw = f.read()
        return None if b"\\x00" in raw[:8192] else raw.decode("utf-8", "replace")
    except OSError: return None
# Many at once: where a virus scanner looks at each file as it is opened, one after another took 10 times as long.
def texts():
    want = [p for p in files if allow(p) and not linked(p)]
    with ThreadPoolExecutor(32) as pool:
        for k in range(0, len(want), 256):
            for pair in zip(want[k:k + 256], pool.map(read, want[k:k + 256])): yield pair
count = 0
for rel, txt in texts():
    if txt is None: continue
    # As ripgrep: a line ends at a line feed only, and what ends it is never matched.
    for lno, line in enumerate(txt.split("\\n"), 1):
        subs = []
        for m in rx.finditer(line[:-1] if crlf and line.endswith("\\r") else line):
            sb = len(line[:m.start()].encode("utf-8"))
            eb = len(line[:m.end()].encode("utf-8"))
            subs.append({"match": {"text": m.group(0)}, "start": sb, "end": eb})
        if subs:
            count += 1
            if count > limit: sys.exit(0)
            sys.stdout.write(json.dumps({"type": "match", "data": {"path": {"text": "./" + rel}, "lines": {"text": line}, "line_number": lno, "submatches": subs}}, ensure_ascii=False, separators=(",", ":")) + "\\n")
sys.stdout.write(json.dumps({"data": {"elapsed_total": {"secs": 0, "nanos": 0}, "stats": {"matched_lines": count}}, "type": "summary"}, separators=(",", ":")) + "\\n")`;

const FIND = `PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
n=$1; c=$2; t=$3; p=$4; py=$5; shift 5; ${PID_FILE}; echo $$ > "$f"
if command -v rg >/dev/null 2>&1; then
  rg "$@" | LC_ALL=C awk -v n="$n" "$p" | head -c "$c"
elif command -v python3 >/dev/null 2>&1; then
  PYTHONUTF8=1 python3 -c "$py" "$n" "$@" | head -c "$c"
else
  rm -f "$f"; exit 127
fi
s=$?; rm -f "$f"; exit $s`;
export { PY_FALLBACK };
const KEEP = 'index($0, "{\\"type\\":\\"match\\"") == 1 { if (++k > n) exit; print; next } index($0, "{\\"data\\":") == 1 { print }';
// Ends the search whose token is $1: ripgrep and the rest of its pipeline, its shell's
// children. A search already over has no file, and nothing happens.
const STOP = `t=$1; ${PID_FILE}; [ -f "$f" ] || exit 0; p=$(cat "$f"); rm -f "$f"; [ -n "$p" ] && pkill -TERM -P "$p"; exit 0`;

// A token naming one search, for stop(): letters and digits only.
export const token = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

// Stops the search `id` (its token) on the machine `on`, if it is still running. Herdr can't
// cancel an exec, and a search of a big project can take seconds, which the next one would
// wait for. Never rejects. Without pkill there, the search runs to its end, as before.
export async function stop(id, on) {
  if (!on && isWinPlatform(app()?.platform)) return;
  await exec("sh", ["-c", STOP, "project-search", id], { on, timeout: 5000 }).catch(() => null);
}

// Searches the folder `root` on the machine `on` for `o` (search.js). `id`: the search's token
// (token()), for stop(). Resolves with what search.parse() gives, or with { error }. When
// `stale()` says the answer is no longer wanted once ripgrep is done, it is not read (reading
// is most of a search's time): { stale: true }.
export async function find(root, on, o, stale, id) {
  let done;
  try {
    if (!on && isWinPlatform(app()?.platform)) {
      const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });
      if (!node) return { error: "Node.js not found for project search" };
      done = await exec(node, [`${appHome()}/mods/project-search/search-files.mjs`, root, String(search.MOST), String(BYTES), ...search.args(o)], { cwd: root, timeout: TIMEOUT });
    } else {
      done = await exec("sh", ["-c", FIND, "project-search", String(search.MOST), String(BYTES), id, KEEP, PY_FALLBACK, ...search.args(o)], { cwd: root, on, timeout: TIMEOUT });
    }
  }
  catch (e) {
    const said = String(e?.message ?? e), late = /tim(ed|e) ?out/i.test(said);
    // Herdr ends only the shell: ripgrep would go on.
    if (late) await stop(id, on);
    return { error: late ? "The search took too long: narrow it with a filter" : said };
  }
  if (stale?.()) return { stale: true };
  if (done.code === 127) return { error: `ripgrep (rg) is not installed on ${on ?? "this computer"}`, missing: true };
  let found;
  try { found = search.parse(done.stdout, search.plain(o)); }
  catch (e) { return { error: `ripgrep's answer could not be read: ${e?.message ?? e}` }; }
  if (!found.count && done.stderr.trim()) return { error: search.reason(done.stderr), pattern: /regex parse error|error parsing/i.test(done.stderr) };
  return found;
}

// Why a file's text can't be replaced in, or null.
function unfit(text) {
  if (text === null) return "is no longer there";
  if (text.includes("\0") || text.includes("�")) return "is not plain UTF-8 text";
  return null;
}

// A path under an absolute folder: a root of `/` would give `//x` (Herdr's Files, 0.1.19).
// The root keeps the terminal's spelling; only the one slash between is added.
export const under = (root, path) => pathUnder(root, path);

// What went wrong, in words: Herdr puts the name of its function before them, and `hc` answers in JSON.
const said = (e) => {
  const text = String(e?.message ?? e).replace(/^`[^`]*`: /, "");
  try { return JSON.parse(text).error.message; } catch { return text; }
};

// Writes `to` over a file that still holds `from`. Resolves with null once it holds `to`, else with
// { why, now, unsure }. A line lost after a write loses only its answer, so after an error the file
// itself is read: `now`, undefined when it can't be. `unsure`: it may hold `to`, or the start of it.
async function put(path, on, from, to, changed) {
  try { await (on ? remote.write(path, on, to, from) : writeTextFile(path, to, from)); return null; }
  catch (e) {
    const stale = e instanceof remote.Stale;
    const now = await readTextFile(path, { on }).catch(() => undefined);
    if (now === to) return null;
    const unsure = Boolean(on) && !stale && now !== from && now !== null;
    const why = now === null ? "is no longer there" : unsure ? `gave no clear answer: ${said(e)}`
      : stale || (now !== undefined && now !== from) ? changed : `can't be written: ${said(e)}`;
    return { why, now, unsure };
  }
}

// Replaces matches in files of the folder `root`. `plan`: [{ path, edits }], the matches as
// search.parse() gave them. A file is read, changed here and written back only if it is still
// the text that was read; one that is no longer what was searched is left alone. `tick(n)` is
// called before the nth file. Resolves with { changed: [{ path, abs, before, after, count }],
// unsure: the same with `why`, for files that may have been changed, missed: [{ path, why }] }.
export async function replace(root, on, plan, tick) {
  const changed = [], unsure = [], missed = [];
  const CONC = on ? 4 : 1;
  let nextIdx = 0, doneCount = 0;
  const worker = async () => {
    while (nextIdx < plan.length) {
      const i = nextIdx++;
      const { path, edits } = plan[i], abs = under(root, path);
      tick?.(++doneCount);
      let text;
      try { text = await readTextFile(abs, { on }); }
      catch (e) { missed.push({ path, why: `can't be read: ${said(e)}` }); continue; }
      const why = unfit(text);
      if (why) { missed.push({ path, why }); continue; }
      const out = search.apply(text, edits);
      if (out.stale) { missed.push({ path, why: "changed since the search" }); continue; }
      if (out.text === text) continue;
      const failed = await put(abs, on, text, out.text, "changed while it was replaced");
      const file = { path, abs, before: text, after: out.text, count: out.count };
      if (!failed) changed.push(file);
      else if (failed.unsure) unsure.push({ ...file, unsure: true, why: failed.why });
      else missed.push({ path, why: failed.why });
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONC, Math.max(1, plan.length)) }, () => worker()));
  return { changed, unsure, missed };
}

// Takes a replace back: each file gets the text it had, if it is still the text the replace
// left. Resolves with { restored, missed: [{ path, why }], unsure: the same, for files that may be
// back, left }: `left`, the files that can still be put back later.
export async function restore(on, files, tick) {
  let restored = 0;
  const missed = [], unsure = [], left = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    tick?.(i + 1);
    let failed = await put(f.abs, on, f.after, f.before, "changed since the replace");
    // A write cut off halfway left only the start of a text.
    if (failed && f.unsure && typeof failed.now === "string" && [f.after, f.before].some((text) => text.startsWith(failed.now))) {
      failed = await put(f.abs, on, failed.now, f.before, "changed since the replace");
    }
    if (!failed) { restored++; continue; }
    (failed.unsure ? unsure : missed).push({ path: f.path, why: failed.why });
    if (failed.unsure || failed.now === undefined || failed.now === f.after) left.push({ ...f, unsure: f.unsure || failed.unsure });
  }
  return { restored, missed, unsure, left };
}
