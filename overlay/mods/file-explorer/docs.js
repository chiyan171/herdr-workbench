// Pure document manager engine: classification, NUL-safe rg+perl metadata scan, sort, favorites, recents, and virtual row builder.

export const MAX_DOCS = 10000, REMOTE_MAX_DOCS = 3000, REMOTE_MAX_DEPTH = 5, RECENT_FALLBACK_LIMIT = 30, MAX_FAVS = 200, MAX_RECENTS = 50, MAX_PROJECTS = 40;
export const MIN_DIRTY_COOLDOWN_MS = 15000, STALE_TTL_MS = 120000;
const SCAN_TIMEOUT_MS = 10000;
export const CAT_IDS = ["md", "office", "sheet", "html", "pdf", "image"];
export const CAT_LABELS = ["Markdown", "Word / PPT", "Excel / CSV", "HTML 网页", "PDF", "图片"];
const CAT_TO_CI = Object.fromEntries(CAT_IDS.map((id, i) => [id, i]));
export const EMPTY_INDEX = Object.freeze({
  v: 2, ts: 0, truncated: false,
  counts: Object.freeze({ all: 0, md: 0, office: 0, sheet: 0, html: 0, pdf: 0, image: 0 }),
  items: Object.freeze([]), byName: Object.freeze([]), bySize: Object.freeze([]),
});

export const DOC_CATEGORIES = [
  { id: "all", label: "全部", groupLabel: "全部文档", exts: null },
  { id: "md", label: "MD", groupLabel: "Markdown", exts: ["md", "markdown", "mdx"] },
  { id: "office", label: "Office", groupLabel: "Word / PPT", exts: ["doc", "docx", "docm", "dot", "dotx", "rtf", "odt", "ppt", "pptx", "pptm", "pps", "ppsx", "odp", "hwp", "hwpx", "hml"] },
  { id: "sheet", label: "表格", groupLabel: "Excel / CSV", exts: ["xls", "xlsx", "xlsm", "xlsb", "ods", "csv", "tsv"] },
  { id: "html", label: "HTML", groupLabel: "HTML 网页", exts: ["html", "htm"] },
  { id: "pdf", label: "PDF", groupLabel: "PDF", exts: ["pdf"] },
  { id: "image", label: "图片", groupLabel: "图片", exts: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "icns", "heic", "heif", "avif", "tif", "tiff"] },
];

export const DOCVIEW_EXT = /\.(docx?|docm|dotx?|rtf|odt|xlsx?|xlsm|xlsb|ods|pptx?|pptm|ppsx?|odp|hwp|hwpx|hml|csv|tsv|pdf|png|jpe?g|gif|webp|svg|bmp|ico|icns|hei[cf]|avif|tiff?)$/i;
export const SOURCE_EDITABLE_EXT = /\.(html?|csv|tsv|svg)$/i;
export const EXTERNAL_ONLY_EXT = /\.(psd|sketch|fig|ai|xd|indd|blend|key|pages|numbers|epub|zip|tar|gz|tgz|bz2|xz|zst|7z|rar|dmg|pkg|iso|exe|dll|so|dylib|apk|ipa|a|o|class|jar|wasm|pyc|woff2?|ttf|otf|eot|mp3|mp4|m4a|mov|avi|mkv|webm|wav|flac|ogg|sqlite3?|db)$/i;
export const isDocViewFile = (p) => DOCVIEW_EXT.test(String(p ?? ""));
// Windows has no Swift document renderer. Use the registered app for local documents.
export function windowsDocumentPath(file, platform, machine) {
  if (platform !== "windows" || machine || !/^[a-z]:[\\/]/i.test(file)) return null;
  if (!isDocViewFile(file) && !/\.html?$/i.test(file)) return null;
  return file.replaceAll("/", "\\");
}
export const isExternalOnlyFile = (p) => EXTERNAL_ONLY_EXT.test(String(p ?? ""));

export const IGNORE_DIRS = [
  ".git", "node_modules", ".venv", "venv", "target", "dist", "build", ".next", "__pycache__", ".cache", ".Trash", ".obsidian",
  "Library", "Applications", "third_party", "Pods", "DerivedData", "vendor",
  ".nvm", ".cargo", ".npm", ".gradle", ".local", ".vscode", ".cursor", ".gemini", ".rustup", ".pyenv", ".conda",
  "site-packages", "bower_components", "Pictures", "Movies", "Music", "Public", ".idea", "out",
];

const EXT_TO_CAT = new Map(), ALL_DOC_EXTS = [];
for (const c of DOC_CATEGORIES) if (c.exts) for (const e of c.exts) { EXT_TO_CAT.set(e, c.id); ALL_DOC_EXTS.push(e); }

export function docCategory(relPath) {
  if (typeof relPath !== "string" || !relPath) return null;
  const clean = relPath.replace(/\\/g, "/").replace(/\/+$/, ""), slash = clean.lastIndexOf("/"), base = slash >= 0 ? clean.slice(slash + 1) : clean;
  if (!base || base.startsWith("~$")) return null;
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1 ? (EXT_TO_CAT.get(base.slice(dot + 1).toLowerCase()) ?? null) : null;
}

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const cmpNamePath = (a, b) => cmpStr(a.nameLower, b.nameLower) || cmpStr(a.pathLower, b.pathLower);
const finiteNonNeg = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 0; };

export function sortComparator(sortBy = "mtime", sortDir = "desc") {
  const mul = sortDir === "asc" ? 1 : -1;
  if (sortBy === "name") return (a, b) => mul * cmpStr(a.nameLower, b.nameLower) || cmpStr(a.pathLower, b.pathLower);
  if (sortBy === "size") return (a, b) => (a.size !== b.size ? (a.size < b.size ? -mul : mul) : cmpNamePath(a, b));
  return (a, b) => (a.mtime !== b.mtime ? (a.mtime < b.mtime ? -mul : mul) : cmpNamePath(a, b));
}

export function parseDocList(stdout, maxDocs = MAX_DOCS) {
  const seen = new Set(), items = [];
  let truncated = false;
  if (typeof stdout === "string" && stdout.length > 0) {
    const records = stdout.includes("\0") ? stdout.split("\0") : stdout.split(/\r?\n/);
    for (let i = 0; i < records.length; i++) {
      let rec = records[i];
      if (!rec) continue;
      if (!stdout.includes("\0")) rec = rec.replace(/\r$/, "");
      let mtime = 0, size = 0, p = rec;
      const t1 = rec.indexOf("\t"), t2 = t1 >= 0 ? rec.indexOf("\t", t1 + 1) : -1;
      if (t1 > 0 && t2 > t1 + 1 && /^\d+$/.test(rec.slice(0, t1)) && /^\d+$/.test(rec.slice(t1 + 1, t2))) {
        mtime = finiteNonNeg(rec.slice(0, t1));
        size = finiteNonNeg(rec.slice(t1 + 1, t2));
        p = rec.slice(t2 + 1);
      }
      while (p.startsWith("./")) p = p.slice(2);
      if (!p || seen.has(p)) continue;
      const cat = docCategory(p);
      if (!cat) continue;
      if (items.length >= maxDocs) { truncated = true; break; }
      seen.add(p);
      const slash = p.lastIndexOf("/"), name = slash >= 0 ? p.slice(slash + 1) : p, dir = slash >= 0 ? p.slice(0, slash) : "";
      const dot = name.lastIndexOf("."), ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
      items.push({ path: p, name, dir, ext, cat, mtime, size, nameLower: name.toLowerCase(), pathLower: p.toLowerCase() });
    }
  }
  items.sort(cmpNamePath);
  return { items, truncated };
}

export function countByCategory(items, { favSet = null, recentList = null } = {}) {
  const counts = { all: 0, fav: 0, recent: 0, md: 0, office: 0, sheet: 0, html: 0, pdf: 0, image: 0 };
  if (!Array.isArray(items) || items.length === 0) return counts;
  const existing = new Set();
  for (let i = 0; i < items.length; i++) {
    const it = items[i], c = it?.cat;
    if (!c || c === "all" || !Object.prototype.hasOwnProperty.call(counts, c)) continue;
    counts[c]++; counts.all++; existing.add(it.path);
    if (favSet?.has(it.path)) counts.fav++;
  }
  if (Array.isArray(recentList) && recentList.length) {
    const seen = new Set();
    for (const r of recentList) if (r?.path && existing.has(r.path) && !seen.has(r.path)) { seen.add(r.path); counts.recent++; }
  }
  if (counts.recent === 0 && counts.all > 0) counts.recent = Math.min(counts.all, RECENT_FALLBACK_LIMIT);
  return counts;
}

export function filterAndScoreDocs(items, { category = "all", query = "", sortBy = "mtime", sortDir = "desc", favSet = null, recentList = null } = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const q = String(query ?? "").trim().toLowerCase(), terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const cmp = sortComparator(sortBy, sortDir);
  let pool = items, openedAt = null;
  if (category === "fav") {
    pool = favSet?.size ? items.filter((it) => favSet.has(it.path)) : [];
  } else if (category === "recent") {
    openedAt = new Map();
    if (Array.isArray(recentList)) for (const r of recentList) if (r?.path && !openedAt.has(r.path)) openedAt.set(r.path, finiteNonNeg(r.at));
    const opened = openedAt.size ? items.filter((it) => openedAt.has(it.path)) : [];
    pool = opened.length ? opened : items.slice().sort(sortComparator("mtime", "desc")).slice(0, RECENT_FALLBACK_LIMIT);
    if (!opened.length) openedAt = null;
  } else if (category !== "all") {
    pool = items.filter((it) => it.cat === category);
  }
  const order = openedAt ? (a, b) => (openedAt.get(b.path) - openedAt.get(a.path)) || cmp(a, b) : cmp;
  if (terms.length === 0) return pool.slice().sort(order);
  const scored = [];
  for (let i = 0; i < pool.length; i++) {
    const it = pool[i];
    let ok = true, allInName = true, anyInName = false;
    for (let j = 0; j < terms.length; j++) {
      if (!it.pathLower.includes(terms[j])) { ok = false; break; }
      if (it.nameLower.includes(terms[j])) anyInName = true; else allInName = false;
    }
    if (!ok) continue;
    const score = it.nameLower === q ? 0 : it.nameLower.startsWith(q) ? 1 : allInName ? 2 : anyInName ? 3 : 4;
    scored.push({ it, score });
  }
  scored.sort((a, b) => a.score - b.score || order(a.it, b.it));
  return scored.map((e) => e.it);
}

export function buildDocRows(items, opts = {}) {
  const { category = "all", query = "", collapsed = null } = opts;
  const matched = filterAndScoreDocs(items, opts);
  if (matched.length === 0) return [];
  if (category !== "all") return matched.map((item) => ({ key: `f:${item.path}`, type: "file", item }));
  const hasQuery = String(query ?? "").trim().length > 0;
  const buckets = new Map();
  for (const c of DOC_CATEGORIES) if (c.id !== "all") buckets.set(c.id, []);
  for (let i = 0; i < matched.length; i++) buckets.get(matched[i].cat)?.push(matched[i]);
  const rows = [];
  for (const c of DOC_CATEGORIES) {
    if (c.id === "all") continue;
    const list = buckets.get(c.id);
    if (!list?.length) continue;
    const isCollapsed = hasQuery ? false : Boolean(collapsed?.has(c.id));
    rows.push({ key: `g:${c.id}`, type: "group", id: c.id, label: c.groupLabel, count: list.length, collapsed: isCollapsed });
    if (!isCollapsed) for (let i = 0; i < list.length; i++) rows.push({ key: `f:${list[i].path}`, type: "file", item: list[i] });
  }
  return rows;
}

export const formatSize = (b) => {
  const n = finiteNonNeg(b);
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB"];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
};

export function formatRelativeTime(mtimeSec, nowMs = Date.now()) {
  const s = finiteNonNeg(mtimeSec);
  if (!(s > 0)) return "";
  const diff = Math.max(0, Math.floor(nowMs / 1000) - s);
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}天前`;
  const d = new Date(s * 1000), now = new Date(nowMs);
  const mm = String(d.getMonth() + 1).padStart(2, "0"), dd = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() === now.getFullYear() ? `${mm}-${dd}` : `${d.getFullYear()}-${mm}-${dd}`;
}

export const remapPath = (p, from, to) => (p === from ? to : p.startsWith(`${from}/`) ? `${to}${p.slice(from.length)}` : p);
export const prunePath = (p, target) => p === target || p.startsWith(`${target}/`);
export const toggleFav = (list, path, max = MAX_FAVS) => {
  const cur = Array.isArray(list) ? list.filter((x) => typeof x === "string") : [];
  return cur.includes(path) ? cur.filter((x) => x !== path) : [path, ...cur].slice(0, max);
};
export const recordRecent = (list, path, at = Date.now(), max = MAX_RECENTS) => {
  const cur = Array.isArray(list) ? list.filter((x) => x && typeof x.path === "string" && x.path !== path) : [];
  return [{ path, at: finiteNonNeg(at) }, ...cur].slice(0, max);
};
export const remapFavs = (list, from, to) => [...new Set((list ?? []).map((p) => remapPath(p, from, to)))];
export const pruneFavs = (list, target) => (list ?? []).filter((p) => !prunePath(p, target));
export const remapRecents = (list, from, to) => {
  const seen = new Set(), out = [];
  for (const r of list ?? []) { const p = remapPath(r.path, from, to); if (!seen.has(p)) { seen.add(p); out.push({ ...r, path: p }); } }
  return out;
};
export const pruneRecents = (list, target) => (list ?? []).filter((r) => !prunePath(r.path, target));
export function trimProjectStore(obj, maxProjects = MAX_PROJECTS) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const keys = Object.keys(obj);
  if (keys.length <= maxProjects) return obj;
  const out = {};
  for (const k of keys.slice(keys.length - maxProjects)) out[k] = obj[k];
  return out;
}

export function buildScanCommand(maxDocs = MAX_DOCS, { remote = false, maxDepth = REMOTE_MAX_DEPTH } = {}) {
  const limit = Math.max(1, Number(maxDocs) || MAX_DOCS) + 1;
  const depth = Math.max(1, Number(maxDepth) || REMOTE_MAX_DEPTH);
  const rgEx = IGNORE_DIRS.map((d) => `--glob '!${d}'`).join(" ");
  const rgExt = ALL_DOC_EXTS.map((e) => `--iglob '*.${e}'`).join(" ");
  const findPrune = IGNORE_DIRS.map((d) => `-name '${d}'`).join(" -o ");
  const findExt = ALL_DOC_EXTS.map((e) => `-iname '*.${e}'`).join(" -o ");
  const perl = `perl -0ne 'my @s=stat($_); if(@s){ print "$s[9]\\t$s[7]\\t$_\\0"; last if ++$n >= ${limit}; }'`;
  const pyBfs = `python3 -c 'import os,sys\nfrom collections import deque\nexts=set(${JSON.stringify(ALL_DOC_EXTS)})\nskip=set(${JSON.stringify(IGNORE_DIRS)})\nlim=${limit}; maxd=${depth}; out=[]; q=deque([(".",0,"")])\nwhile q and len(out)<lim:\n  d,dp,rel=q.popleft()\n  try: it=os.scandir(d)\n  except OSError: continue\n  with it:\n    for e in it:\n      n=e.name\n      if n.startswith("~$"): continue\n      try:\n        if e.is_dir(follow_symlinks=False):\n          if dp<maxd and n not in skip and not (dp==0 and n.startswith(".")):\n            q.append((e.path,dp+1,rel+"/"+n if rel else n))\n        elif e.is_file(follow_symlinks=False):\n          dot=n.rfind(".")\n          if dot>0 and n[dot+1:].lower() in exts:\n            s=e.stat(follow_symlinks=False)\n            p=rel+"/"+n if rel else n\n            out.append(f"{int(s.st_mtime)}\\t{s.st_size}\\t./{p}")\n            if len(out)>=lim: break\n      except OSError: pass\nsys.stdout.buffer.write(("\\0".join(out)+("\\0" if out else "")).encode("utf-8","replace"))'`;
  if (remote) {
    return [
      'PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"',
      "if command -v python3 >/dev/null 2>&1; then",
      `  ${pyBfs}`,
      "elif command -v rg >/dev/null 2>&1; then",
      `  if command -v perl >/dev/null 2>&1; then rg --files --max-depth ${depth} -0 ${rgEx} --glob '!~$*' ${rgExt} . 2>/dev/null | ${perl}`,
      `  else rg --files --max-depth ${depth} ${rgEx} --glob '!~$*' ${rgExt} . 2>/dev/null | head -n ${limit}; fi`,
      "else",
      `  if command -v perl >/dev/null 2>&1; then find . -maxdepth ${depth} \\( ${findPrune} \\) -prune -o -type f ! -name '~$*' \\( ${findExt} \\) -print0 2>/dev/null | ${perl}`,
      `  else find . -maxdepth ${depth} \\( ${findPrune} \\) -prune -o -type f ! -name '~$*' \\( ${findExt} \\) -print 2>/dev/null | head -n ${limit}; fi`,
      "fi",
    ].join("\n");
  }
  return [
    'PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"',
    "if command -v rg >/dev/null 2>&1; then",
    `  if command -v perl >/dev/null 2>&1; then rg --files --hidden --no-ignore -0 ${rgEx} --glob '!~$*' ${rgExt} . 2>/dev/null | ${perl}`,
    `  else rg --files --hidden --no-ignore ${rgEx} --glob '!~$*' ${rgExt} . 2>/dev/null | head -n ${limit}; fi`,
    "else",
    `  if command -v perl >/dev/null 2>&1; then find . \\( ${findPrune} \\) -prune -o -type f ! -name '~$*' \\( ${findExt} \\) -print0 2>/dev/null | ${perl}`,
    `  elif command -v python3 >/dev/null 2>&1; then ${pyBfs}`,
    `  else find . \\( ${findPrune} \\) -prune -o -type f ! -name '~$*' \\( ${findExt} \\) -print 2>/dev/null | head -n ${limit}; fi`,
    "fi",
  ].join("\n");
}

export async function scanDocuments(root, on, execFn, maxDocs = MAX_DOCS, { sleepFn = null, timeoutMs = SCAN_TIMEOUT_MS } = {}) {
  if (!root) return { items: [], truncated: false };
  const isRemote = Boolean(on);
  const effMax = isRemote ? Math.min(Math.max(1, Number(maxDocs) || REMOTE_MAX_DOCS), REMOTE_MAX_DOCS) : maxDocs;
  const effTimeout = Math.max(2000, Number(timeoutMs) || SCAN_TIMEOUT_MS);
  const cmd = isRemote
    ? `cd "$1" 2>/dev/null || { echo "Not a directory: $1" >&2; exit 2; }\n${buildScanCommand(effMax, { remote: true })}`
    : buildScanCommand(effMax, { remote: false });
  const args = isRemote ? ["-c", cmd, "file-explorer-docs", root] : ["-c", cmd, "file-explorer-docs"];
  const runPromise = execFn("sh", args, { cwd: isRemote ? undefined : root, on: on ?? null, timeout: effTimeout });
  let res;
  if (typeof sleepFn === "function") {
    runPromise.catch(() => {});
    res = await Promise.race([
      runPromise,
      Promise.resolve(sleepFn(effTimeout + 2000)).then(() => { throw new Error(`Document scan timed out (${effTimeout}ms)`); }),
    ]);
  } else {
    res = await runPromise;
  }
  const code = res?.code ?? 0, stdout = String(res?.stdout ?? ""), stderr = String(res?.stderr ?? "").trim();
  if (code !== 0 && !(code === 1 && !stderr) && !(code === 141 && stdout.length > 0)) {
    throw new Error(stderr || `Document scan failed (exit ${code})`);
  }
  return parseDocList(stdout, effMax);
}

// --- v2 Compact Pre-Indexed Layer (Zero-Sort Int32Array Projection + O(fav+recent) Counts + SWR) ---

export function normalizeIndex(raw) {
  if (!raw || raw.v !== 2 || !Array.isArray(raw.items)) return EMPTY_INDEX;
  const n = raw.items.length;
  const byName = Array.isArray(raw.byName) && raw.byName.length === n ? raw.byName : Array.from({ length: n }, (_, i) => i);
  const bySize = Array.isArray(raw.bySize) && raw.bySize.length === n ? raw.bySize : Array.from({ length: n }, (_, i) => i);
  const c = raw.counts ?? {};
  return {
    v: 2,
    ts: finiteNonNeg(raw.ts),
    truncated: Boolean(raw.truncated),
    counts: {
      all: finiteNonNeg(c.all ?? n), md: finiteNonNeg(c.md), office: finiteNonNeg(c.office),
      sheet: finiteNonNeg(c.sheet), html: finiteNonNeg(c.html), pdf: finiteNonNeg(c.pdf), image: finiteNonNeg(c.image),
    },
    items: raw.items,
    byName,
    bySize,
  };
}

export function buildIndexFromItems(items, truncated = false) {
  if (!Array.isArray(items) || items.length === 0) return EMPTY_INDEX;
  const sorted = items.slice().sort(sortComparator("mtime", "desc"));
  const counts = { all: sorted.length, md: 0, office: 0, sheet: 0, html: 0, pdf: 0, image: 0 };
  const compact = new Array(sorted.length);
  for (let i = 0; i < sorted.length; i++) {
    const it = sorted[i], ci = CAT_TO_CI[it.cat] ?? 0;
    counts[CAT_IDS[ci]]++;
    compact[i] = [it.path, ci, finiteNonNeg(it.mtime), finiteNonNeg(it.size)];
  }
  const idxs = sorted.map((_, i) => i);
  const byName = idxs.slice().sort((i, j) => cmpNamePath(sorted[i], sorted[j]));
  const bySize = idxs.slice().sort((i, j) => (sorted[i].size !== sorted[j].size ? (sorted[i].size < sorted[j].size ? 1 : -1) : cmpNamePath(sorted[i], sorted[j])));
  return { v: 2, ts: Date.now(), truncated: Boolean(truncated), counts, items: compact, byName, bySize };
}

function getPathToIdx(index) {
  if (index._p2i) return index._p2i;
  const m = new Map(), arr = index.items;
  for (let i = 0; i < arr.length; i++) m.set(arr[i][0], i);
  if (!Object.isFrozen(index)) index._p2i = m;
  return m;
}

function ensureLowerCache(index) {
  if (index._pl && index._nl) return index;
  const arr = index.items, n = arr.length, pl = new Array(n), nl = new Array(n);
  for (let i = 0; i < n; i++) {
    const p = arr[i][0], sl = p.lastIndexOf("/");
    pl[i] = p.toLowerCase();
    nl[i] = (sl >= 0 ? p.slice(sl + 1) : p).toLowerCase();
  }
  if (!Object.isFrozen(index)) { index._pl = pl; index._nl = nl; }
  return { _pl: pl, _nl: nl };
}

export function computeViewCounts(index, { favList = null, recentList = null } = {}) {
  const base = index?.counts ?? EMPTY_INDEX.counts;
  if (!index?.items?.length) return { ...EMPTY_INDEX.counts, fav: 0, recent: 0 };
  const p2i = getPathToIdx(index);
  let fav = 0, recent = 0;
  if (Array.isArray(favList) && favList.length) {
    const seen = new Set();
    for (let i = 0; i < favList.length; i++) { const p = favList[i]; if (p && !seen.has(p) && p2i.has(p)) { seen.add(p); fav++; } }
  }
  if (Array.isArray(recentList) && recentList.length) {
    const seen = new Set();
    for (let i = 0; i < recentList.length; i++) { const p = recentList[i]?.path; if (p && !seen.has(p) && p2i.has(p)) { seen.add(p); recent++; } }
  }
  if (recent === 0 && base.all > 0) recent = Math.min(base.all, RECENT_FALLBACK_LIMIT);
  return { ...base, fav, recent };
}

function reverseTieRuns(seq, sameKey) {
  const n = seq.length;
  let i = 0;
  while (i < n) {
    let j = i + 1;
    while (j < n && sameKey(seq[i], seq[j])) j++;
    if (j - i > 1) {
      let l = i, r = j - 1;
      while (l < r) { const t = seq[l]; seq[l] = seq[r]; seq[r] = t; l++; r--; }
    }
    i = j;
  }
}

export function buildDocRowPlan(index, { category = "all", query = "", sortBy = "mtime", sortDir = "desc", collapsed = null, favList = null, recentList = null } = {}) {
  const groupCounts = new Int32Array(6);
  const items = index?.items;
  if (!items || items.length === 0) return { codes: new Int32Array(0), groupCounts, totalMatches: 0, recentFallback: false };
  const n = items.length;
  const q = String(query ?? "").trim().toLowerCase(), terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const asc = sortDir === "asc";

  // Helper to compare two item indices identically to sortComparator(sortBy, sortDir)
  const makeIdxCmp = () => {
    const { _pl: pl, _nl: nl } = ensureLowerCache(index);
    const mul = asc ? 1 : -1;
    if (sortBy === "name") return (a, b) => mul * cmpStr(nl[a], nl[b]) || cmpStr(pl[a], pl[b]);
    if (sortBy === "size") return (a, b) => (items[a][3] !== items[b][3] ? (items[a][3] < items[b][3] ? -mul : mul) : cmpStr(nl[a], nl[b]) || cmpStr(pl[a], pl[b]));
    return (a, b) => (items[a][2] !== items[b][2] ? (items[a][2] < items[b][2] ? -mul : mul) : cmpStr(nl[a], nl[b]) || cmpStr(pl[a], pl[b]));
  };

  // Helper to iterate base pre-sorted index sequence in O(N) with ZERO Array.sort() and exact tie-breaking!
  const getBaseOrder = () => {
    const seq = new Int32Array(n);
    if (sortBy === "name") {
      const src = index.byName;
      if (asc) for (let i = 0; i < n; i++) seq[i] = src[i];
      else {
        for (let i = 0; i < n; i++) seq[i] = src[n - 1 - i];
        const { _nl: nl } = ensureLowerCache(index);
        reverseTieRuns(seq, (a, b) => nl[a] === nl[b]);
      }
    } else if (sortBy === "size") {
      const src = index.bySize;
      if (!asc) for (let i = 0; i < n; i++) seq[i] = src[i];
      else {
        for (let i = 0; i < n; i++) seq[i] = src[n - 1 - i];
        reverseTieRuns(seq, (a, b) => items[a][3] === items[b][3]);
      }
    } else {
      if (!asc) for (let i = 0; i < n; i++) seq[i] = i;
      else {
        for (let i = 0; i < n; i++) seq[i] = n - 1 - i;
        reverseTieRuns(seq, (a, b) => items[a][2] === items[b][2]);
      }
    }
    return seq;
  };

  let candidates = null, recentFallback = false;
  if (category === "fav") {
    const p2i = getPathToIdx(index), seen = new Set(), out = [];
    if (Array.isArray(favList)) {
      for (let i = 0; i < favList.length; i++) {
        const idx = p2i.get(favList[i]);
        if (idx !== undefined && !seen.has(idx)) { seen.add(idx); out.push(idx); }
      }
    }
    if (out.length === 0) return { codes: new Int32Array(0), groupCounts, totalMatches: 0, recentFallback: false };
    out.sort(makeIdxCmp());
    candidates = Int32Array.from(out);
  } else if (category === "recent") {
    const p2i = getPathToIdx(index), seen = new Set(), entries = [];
    if (Array.isArray(recentList)) {
      for (let i = 0; i < recentList.length; i++) {
        const r = recentList[i], idx = p2i.get(r?.path);
        if (idx !== undefined && !seen.has(idx)) { seen.add(idx); entries.push({ idx, at: finiteNonNeg(r.at) }); }
      }
    }
    const cmp = makeIdxCmp();
    if (entries.length === 0) {
      recentFallback = true;
      const take = Math.min(n, RECENT_FALLBACK_LIMIT), out = new Array(take);
      for (let i = 0; i < take; i++) out[i] = i; // top N by mtime DESC
      if (!(sortBy === "mtime" && !asc)) out.sort(cmp);
      candidates = Int32Array.from(out);
    } else {
      entries.sort((a, b) => (b.at - a.at) || cmp(a.idx, b.idx));
      candidates = Int32Array.from(entries, (e) => e.idx);
    }
  } else if (category !== "all") {
    const targetCi = CAT_TO_CI[category];
    if (targetCi === undefined) return { codes: new Int32Array(0), groupCounts, totalMatches: 0, recentFallback: false };
    const base = getBaseOrder(), out = [];
    for (let i = 0; i < n; i++) { const idx = base[i]; if (items[idx][1] === targetCi) out.push(idx); }
    candidates = Int32Array.from(out);
  } else {
    candidates = getBaseOrder();
  }

  // Filter by query using 5-bucket counting sort (ZERO Array.sort(), preserves base order!)
  if (terms.length > 0) {
    const { _pl: pl, _nl: nl } = ensureLowerCache(index);
    const s0 = [], s1 = [], s2 = [], s3 = [], s4 = [];
    for (let i = 0; i < candidates.length; i++) {
      const idx = candidates[i], p = pl[idx], nm = nl[idx];
      let ok = true, allInName = true, anyInName = false;
      for (let j = 0; j < terms.length; j++) {
        if (!p.includes(terms[j])) { ok = false; break; }
        if (nm.includes(terms[j])) anyInName = true; else allInName = false;
      }
      if (!ok) continue;
      if (nm === q) s0.push(idx);
      else if (nm.startsWith(q)) s1.push(idx);
      else if (allInName) s2.push(idx);
      else if (anyInName) s3.push(idx);
      else s4.push(idx);
    }
    const total = s0.length + s1.length + s2.length + s3.length + s4.length;
    const next = new Int32Array(total);
    let k = 0;
    for (const b of [s0, s1, s2, s3, s4]) for (let i = 0; i < b.length; i++) next[k++] = b[i];
    candidates = next;
  }

  const totalMatches = candidates.length;
  if (totalMatches === 0 || category !== "all") {
    return { codes: candidates, groupCounts, totalMatches, recentFallback };
  }

  // Group into 6 disjoint buckets in a single O(N) pass
  const buckets = [[], [], [], [], [], []];
  for (let i = 0; i < candidates.length; i++) {
    const idx = candidates[i], ci = items[idx][1];
    if (ci >= 0 && ci < 6) buckets[ci].push(idx);
  }
  const hasQuery = terms.length > 0;
  let rowLen = 0;
  for (let ci = 0; ci < 6; ci++) {
    const len = buckets[ci].length;
    groupCounts[ci] = len;
    if (!len) continue;
    rowLen++; // group header
    if (hasQuery || !collapsed?.has(CAT_IDS[ci])) rowLen += len;
  }
  const codes = new Int32Array(rowLen);
  let k = 0;
  for (let ci = 0; ci < 6; ci++) {
    const b = buckets[ci];
    if (!b.length) continue;
    codes[k++] = -(ci + 1);
    if (hasQuery || !collapsed?.has(CAT_IDS[ci])) {
      for (let i = 0; i < b.length; i++) codes[k++] = b[i];
    }
  }
  return { codes, groupCounts, totalMatches, recentFallback };
}

export const rowKey = (index, code) => (code < 0 ? `g:${CAT_IDS[-code - 1]}` : `f:${index.items[code][0]}`);
export function rowMeta(index, code) {
  if (code < 0) { const ci = -code - 1; return { type: "group", ci, id: CAT_IDS[ci], label: CAT_LABELS[ci] }; }
  const it = index.items[code], path = it[0], sl = path.lastIndexOf("/");
  return { type: "file", path, name: sl >= 0 ? path.slice(sl + 1) : path, dir: sl >= 0 ? path.slice(0, sl) : "", ci: it[1], mtime: it[2], size: it[3] };
}

export function shouldRefreshIndex(entry, now = Date.now(), { force = false, dirty = false } = {}) {
  if (entry?.inFlight) return false;
  if (force) return true;
  const ts = entry?.scannedAt || entry?.index?.ts || 0;
  if (!(ts > 0)) return true;
  const age = Math.max(0, now - ts);
  return dirty ? age >= MIN_DIRTY_COOLDOWN_MS : age >= STALE_TTL_MS;
}

export function computeRelativePath(filePath, rootPath) {
  const fNorm = String(filePath ?? "").trim().replace(/\\/g, "/");
  const rNorm = String(rootPath ?? "").trim().replace(/\\/g, "/");
  const f = fNorm.replace(/\/+$/, "") || (fNorm.startsWith("/") ? "/" : "");
  const r = rNorm.replace(/\/+$/, "") || (rNorm.startsWith("/") ? "/" : "");
  if (!f || !r) return null;
  if (f === r) return "";
  if (r === "/") return f.startsWith("/") ? f.slice(1) : null;
  const prefix = `${r}/`;
  if (f.startsWith(prefix)) return f.slice(prefix.length);
  if (/^[a-zA-Z]:/.test(f) && /^[a-zA-Z]:/.test(r) && f.toLowerCase().startsWith(`${r.toLowerCase()}/`)) {
    return f.slice(prefix.length);
  }
  return null;
}

export function ancestorDirs(relPath) {
  const clean = String(relPath ?? "").replace(/^\/+|\/+$/g, "");
  if (!clean) return [];
  const out = [];
  for (let i = clean.indexOf("/"); i >= 0; i = clean.indexOf("/", i + 1)) {
    out.push(clean.slice(0, i));
  }
  return out;
}

export function resolveActiveFileEntry({ tabId, root, on = null, editorShown = null, docviewShown = null, fileTabs = null, tabPanes = null } = {}) {
  if (!tabId || !root) return null;
  const panesArr = Array.isArray(tabPanes) ? tabPanes : [];
  const wantOn = on ?? null;
  const ed = editorShown?.[tabId];
  if (typeof ed?.path === "string" && (ed.on ?? null) === wantOn && panesArr.some((p) => p.tab === tabId && p.mod === "file-editor")) {
    const rel = computeRelativePath(ed.path, root);
    if (rel !== null) return { absPath: ed.path, relPath: rel, on: wantOn };
  }
  const dv = docviewShown?.[tabId];
  if (typeof dv?.path === "string" && (dv.on ?? null) === wantOn && panesArr.some((p) => p.tab === tabId && p.mod === "docview")) {
    const rel = computeRelativePath(dv.path, root);
    if (rel !== null) return { absPath: dv.path, relPath: rel, on: wantOn };
  }
  if (wantOn === null && fileTabs && typeof fileTabs === "object") {
    for (const [k, tid] of Object.entries(fileTabs)) {
      if (tid !== tabId) continue;
      const parts = k.split("\n");
      if (parts.length === 3 && parts[1] === "html-browser" && parts[2]) {
        const rel = computeRelativePath(parts[2], root);
        if (rel !== null) return { absPath: parts[2], relPath: rel, on: null };
      }
    }
  }
  return null;
}
