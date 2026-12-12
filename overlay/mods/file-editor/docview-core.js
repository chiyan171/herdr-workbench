// Pure zero-dependency docview core (runs identically in Herdr QuickJS and Node property tests).
export const MAX_ROWS = 50000, MAX_COLS = 200, MAX_ZOOM = 32, MAC_FONTS_TAG = "docview-fonts-v2";
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe6f\uff00-\uffef\uac00-\ud7af]/;
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function createPool(limit) {
  let active = 0; const waiting = [];
  const drain = () => {
    while (active < limit && waiting.length) {
      const n = waiting.pop();
      if (n.alive && !n.alive()) { const e = new Error("Cancelled"); e.code = "cancelled"; n.reject(e); continue; }
      active++; Promise.resolve().then(() => n.work()).then(n.resolve, n.reject).finally(() => { active--; drain(); });
    }
  };
  return { run: (work, alive = null) => new Promise((resolve, reject) => { waiting.push({ work, alive, resolve, reject }); drain(); }) };
}

export function createDedupe() {
  const jobs = new Map();
  return (key, existsFn, work) => {
    if (!jobs.has(key)) {
      const job = (async () => (await existsFn() ? key : work()))();
      jobs.set(key, job);
      const clr = () => { if (jobs.get(key) === job) jobs.delete(key); };
      job.then(clr, clr);
    }
    return jobs.get(key);
  };
}

export const columnName = (n) => { let s = ""; for (n += 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
export const address = (r, c) => `${columnName(c)}${r + 1}`;
export const displayWidth = (s) => { let w = 0; for (const ch of String(s ?? "")) w += CJK.test(ch) ? 2 : 1; return w; };
export const needsRegistryWrite = (c) => !String(c ?? "").includes("<value>zh-CN</value>");
export const normalizeThumbNames = (files) => files.map((f) => { const m = /^p-0*(\d+)\.png$/.exec(f); return m ? { from: f, to: `p${Number(m[1])}.png`, page: Number(m[1]) } : null; }).filter(Boolean).sort((a, b) => a.page - b.page);
export const defaultPreview = (kind, isBinary, explicit, hasSelect) => (!kind || isBinary ? false : explicit !== undefined ? Boolean(explicit) : !hasSelect);
export const shouldConsumeOpen = (tab, lastAt, req) => Boolean(tab && req?.path && req.tab === tab && req.at > lastAt);
export const shouldApplyExactUpgrade = (alive, sameFile, preferFast) => Boolean(alive && sameFile && !preferFast);
export const resolveTargetMachine = (propOn, spaceMachine) => (propOn !== undefined ? propOn : (spaceMachine ?? null));
export const DOCVIEW_EXT = /\.(docx?|docm|dotx?|rtf|odt|xlsx?|xlsm|xlsb|ods|pptx?|pptm|ppsx?|odp|hwp|hwpx|hml|csv|tsv|pdf|png|jpe?g|gif|webp|svg|bmp|ico|icns|hei[cf]|avif|tiff?)$/i;
export const FAST_SHEETS = new Set(["xlsx", "xlsm"]), LEGACY_SHEETS = new Set(["xls", "xlsb", "ods"]);
export const DELIMITED = new Set(["csv", "tsv"]), FAST_DOCS = new Set(["docx", "docm", "pptx", "pptm"]);
export const LEGACY_OFFICE = new Set(["doc", "dot", "dotx", "rtf", "odt", "ppt", "pps", "ppsx", "odp", "hwp", "hwpx", "hml"]);
export const NATIVE_IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"]);
export const CONVERT_IMAGES = new Set(["ico", "icns", "heic", "heif", "avif", "tif", "tiff"]);
export const IMAGES = new Set([...NATIVE_IMAGES, ...CONVERT_IMAGES]);
export const MARKDOWN = new Set(["md", "markdown", "mdx"]);

export function sizeFromBytes(b, ext) {
  if (!b || b.length < 10) return null;
  const u16 = (i) => b[i] | (b[i + 1] << 8), u16be = (i) => (b[i] << 8) | b[i + 1];
  const u32be = (i) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
  const u32 = (i) => b[i] + (b[i + 1] << 8) + (b[i + 2] << 16) + ((b[i + 3] << 24) >>> 0);
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50) return { width: u32be(16), height: u32be(20) };
  if (b[0] === 0x47 && b[1] === 0x49) return { width: u16(6), height: u16(8) };
  if (b.length >= 26 && b[0] === 0x42 && b[1] === 0x4d) return { width: u32(18), height: Math.abs(u32(22) | 0) };
  if (b.length >= 30 && b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) {
    const k = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (k === "VP8 ") return { width: u16(26) & 0x3fff, height: u16(28) & 0x3fff };
    if (k === "VP8L") { const v = u32(21); return { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 }; }
    if (k === "VP8X") return { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) { if (b[i] !== 0xff) { i++; continue; } const mk = b[i + 1]; if (mk >= 0xc0 && mk <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mk)) return { width: u16be(i + 7), height: u16be(i + 5) }; i += 2 + u16be(i + 2); }
  }
  if (ext === "svg") {
    const t = String.fromCharCode(...b.subarray(0, Math.min(b.length, 4096)));
    const vb = t.match(/viewBox=["'][\d.\-]+[ ,]+[\d.\-]+[ ,]+([\d.]+)[ ,]+([\d.]+)["']/) || [];
    const w = Number((t.match(/<svg[^>]*\swidth=["']([\d.]+)/) || [])[1]) || Number(vb[1]) || 1024;
    const h = Number((t.match(/<svg[^>]*\sheight=["']([\d.]+)/) || [])[1]) || Number(vb[2]) || 1024;
    const k = 2048 / Math.max(w, h);
    return k > 1 ? { width: Math.round(w * k), height: Math.round(h * k) } : { width: w, height: h };
  }
  return null;
}
export function extractErrorLine(stderr, stdout, fallback = "Operation failed") {
  const lines = `${stderr ?? ""}\n${stdout ?? ""}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const errLine = lines.find((l) => /^(?:[A-Z]\w*Error|Error):/i.test(l));
  if (errLine) return errLine;
  const meaningful = lines.find((l) => !/^file:\/\/\//.test(l) && !/^at\s+/.test(l) && !/^Node\.js\s+v/i.test(l) && !/^\^+$/.test(l) && !/^throw\s+new\s+/i.test(l));
  return meaningful || lines[0] || fallback;
}

export function clampView(v, box, layer) {
  if (!box || !layer || !(box.width > 0) || !(box.height > 0) || !(layer.width > 0) || !(layer.height > 0)) return null;
  const s = Number.isFinite(v?.s) && v.s > 0 ? Math.min(MAX_ZOOM, v.s) : 1;
  const x0 = Number.isFinite(v?.x) ? v.x : 0, y0 = Number.isFinite(v?.y) ? v.y : 0;
  const w = layer.width * s, h = layer.height * s;
  return {
    s,
    x: w <= box.width ? (box.width - w) / 2 : Math.min(0, Math.max(box.width - w, x0)),
    y: h <= box.height ? (box.height - h) / 2 : Math.min(0, Math.max(box.height - h, y0)),
  };
}
export const logicalBox = (sz, zoom = 1) => { const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1, w = Math.round((sz?.width ?? 0) / z), h = Math.round((sz?.height ?? 0) / z); return w >= 2 && h >= 2 ? { width: w, height: h } : null; };

const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export function macFonts(dir, soffice, assetDirs = []) {
  const own = soffice.replace(/\/MacOS\/soffice$/, "/Resources/fonts/truetype");
  const groups = [
    [["Microsoft YaHei", "微软雅黑", "Microsoft YaHei UI", "DengXian", "等线", "PingFang SC", "苹方-简", "Hiragino Sans GB", "冬青黑体简体中文"], ["PingFang SC", "Hiragino Sans GB", "Heiti SC"]],
    [["SimSun", "宋体", "NSimSun", "新宋体", "Songti SC", "STSong"], ["Songti SC", "SimSong", "STSong"]],
    [["SimHei", "黑体", "Heiti SC", "STHeiti", "STXihei"], ["Heiti SC", "STHeiti", "PingFang SC"]],
    [["KaiTi", "楷体", "楷体_GB2312", "Kaiti SC", "STKaiti"], ["Kaiti SC", "STKaiti", "Songti SC"]],
    [["FangSong", "仿宋", "仿宋_GB2312", "STFangsong"], ["STFangsong", "Songti SC"]],
    [["Microsoft JhengHei", "微軟正黑體", "PingFang TC"], ["PingFang TC", "Heiti TC", "PingFang SC"]],
    [["PMingLiU", "新細明體", "MingLiU", "細明體", "Songti TC"], ["Songti TC", "Songti SC"]],
    [["DFKai-SB", "標楷體"], ["BiauKaiTC", "Kaiti TC", "Kaiti SC"]],
    [["Calibri", "Aptos"], ["Carlito", "Helvetica Neue"]],
    [["Cambria"], ["Caladea", "Times New Roman"]],
    [["Malgun Gothic", "맑은 고딕", "Gulim", "굴림", "Dotum", "돋움", "NanumGothic", "나눔고딕"], ["Apple SD Gothic Neo"]],
    [["Batang", "바탕", "Gungsuh", "궁서"], ["AppleMyungjo"]],
  ];
  const rules = groups.flatMap(([fs, ts]) => fs.map((f) => `  <alias binding="same"><family>${xmlEsc(f)}</family><prefer>${ts.map((t) => `<family>${xmlEsc(t)}</family>`).join("")}</prefer></alias>`)).join("\n");
  return `<?xml version="1.0"?>\n<!-- ${MAC_FONTS_TAG} -->\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n<fontconfig>\n  <dir>/System/Library/Fonts</dir>\n  <dir>/System/Library/Fonts/Supplemental</dir>\n  <dir>/Library/Fonts</dir>\n  <dir>~/Library/Fonts</dir>\n${assetDirs.map((d) => `  <dir>${xmlEsc(d)}</dir>`).join("\n")}\n  <dir>${xmlEsc(own)}</dir>\n  <cachedir>${xmlEsc(dir)}/fontcache</cachedir>\n  <include ignore_missing="yes">${xmlEsc(own)}/fc_local.conf</include>\n${rules}\n  <alias><family>sans-serif</family><prefer><family>Helvetica Neue</family><family>PingFang SC</family><family>Hiragino Sans GB</family><family>Apple SD Gothic Neo</family></prefer></alias>\n  <alias><family>serif</family><prefer><family>Times New Roman</family><family>Songti SC</family><family>SimSong</family><family>AppleMyungjo</family></prefer></alias>\n  <alias><family>monospace</family><prefer><family>Menlo</family><family>PingFang SC</family><family>Apple SD Gothic Neo</family></prefer></alias>\n  <match target="pattern"><test name="lang" compare="contains"><string>zh-tw</string></test><edit name="family" mode="append"><string>PingFang TC</string></edit></match>\n  <match target="pattern"><test name="lang" compare="contains"><string>zh</string></test><edit name="family" mode="append"><string>PingFang SC</string></edit></match>\n  <match target="pattern"><test name="lang" compare="contains"><string>ko</string></test><edit name="family" mode="append"><string>Apple SD Gothic Neo</string></edit></match>\n</fontconfig>\n`;
}

export const shouldRetryDaemonError = (err) => {
  const msg = String(err?.message ?? err ?? "");
  if (/host task limit/i.test(msg)) return false;
  const st = err?.httpStatus;
  return typeof st !== "number" || st === 401 || st === 403 || st === 502 || st === 503 || st === 504;
};
const decodeHtml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] !== "#") return ENT[e.toLowerCase()] ?? m;
  const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
});
export function sheetsFromHtml(html) {
  const sheets = [], marks = [...html.matchAll(/<h1[^>]*>\s*(?:<a[^>]*>\s*<\/a>\s*)?(?:[^<]*?[:：]\s*)?<em>([\s\S]*?)<\/em>[\s\S]*?<\/h1>/gi)];
  const parseTbl = (tbl) => {
    const rows = [], taken = []; let cols = 0;
    const trs = tbl.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? [];
    for (let r = 0; r < trs.length && r < MAX_ROWS; r++) {
      const row = rows[r] ?? (rows[r] = []); let c = 0;
      for (const m of trs[r].matchAll(/<t([dh])\b([^>]*)>([\s\S]*?)<\/t\1>/gi)) {
        while (taken[r]?.[c]) { if (c < MAX_COLS) row[c] = { cover: taken[r][c] }; c++; }
        const cs = Number(/colspan="?(\d+)/i.exec(m[2])?.[1]) || 1, rs = Number(/rowspan="?(\d+)/i.exec(m[2])?.[1]) || 1;
        const text = decodeHtml(m[3].replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")).trim();
        if (c < MAX_COLS && text) row[c] = { text, ...(cs > 1 || rs > 1 ? { span: [rs, cs] } : {}) };
        for (let dr = 0; dr < rs; dr++) for (let dc = 0; dc < cs; dc++) if (dr || dc) (taken[r + dr] ??= [])[c + dc] = dr ? "row" : "col";
        c += cs; cols = Math.max(cols, Math.min(c, MAX_COLS));
      }
    }
    const widths = Array.from({ length: Math.max(cols, 1) }, (_, c) => { let l = 4; for (let r = 0; r < Math.min(rows.length, 60); r++) if (rows[r]?.[c]?.text) l = Math.max(l, Math.min(40, displayWidth(rows[r][c].text))); return Math.max(40, Math.min(360, l * 8 + 18)); });
    return { rows, widths };
  };
  for (let i = 0; i < marks.length; i++) sheets.push({ name: decodeHtml(marks[i][1].replace(/<[^>]+>/g, "")).trim() || `Sheet${i + 1}`, ...parseTbl(html.slice(marks[i].index, marks[i + 1]?.index ?? html.length).match(/<table\b[\s\S]*?<\/table>/i)?.[0] ?? "") });
  if (!sheets.length) { const tbl = html.match(/<table\b[\s\S]*?<\/table>/i)?.[0]; if (tbl) sheets.push({ name: "Sheet1", ...parseTbl(tbl) }); }
  return sheets;
}

export function parseDelimited(text, name, sep) {
  const rows = []; let row = [], cell = "", q = false, cols = 0;
  const push = () => { if (row.length < MAX_COLS) row.push(cell ? { text: cell, align: /^-?[\d,.]+%?$/.test(cell.trim()) ? "right" : undefined } : null); cell = ""; };
  for (let i = 0; i < text.length && rows.length < MAX_ROWS; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; }
    else if (ch === '"' && !cell) q = true; else if (ch === sep) push();
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; push(); rows.push(row); cols = Math.max(cols, row.length); row = []; }
    else cell += ch;
  }
  if (cell || row.length) { push(); rows.push(row); cols = Math.max(cols, row.length); }
  const widths = Array.from({ length: Math.max(cols, 1) }, (_, c) => { let l = 4; for (let r = 0; r < Math.min(rows.length, 200); r++) l = Math.max(l, Math.min(40, displayWidth(rows[r]?.[c]?.text ?? ""))); return Math.max(40, Math.min(360, l * 8 + 16)); });
  return { name, rows, widths };
}
