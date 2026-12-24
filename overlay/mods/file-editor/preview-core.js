// Zero-dep pure preview core shared by file-editor (QuickJS), html-daemon.mjs, and Node property tests.
export const MAX_BYTES = 50 * 1024 * 1024, HTML_WIDTH = 1440, HTML_MIN_H = 900, HTML_MAX_H = 7200, CSV_ROWS = 50, CSV_COLS = 24;
const RASTER = /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|hei[cf]|avif)$/i;
export const format = (p) => RASTER.test(p) ? "image" : /\.pdf$/i.test(p) ? "pdf" : /\.svg$/i.test(p) ? "svg" : /\.html?$/i.test(p) ? "html" : /\.csv$/i.test(p) ? "csv" : /\.(md|markdown|mdx)$/i.test(p) ? "markdown" : null;
export const binary = (k) => k === "image" || k === "pdf";
export const clampHtmlHeight = (h) => { const n = Number(h); return Number.isFinite(n) && n > 0 ? Math.max(HTML_MIN_H, Math.min(HTML_MAX_H, Math.ceil(n))) : 1440; };
export const buildHtmlCsp = (s) => (s ? "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; object-src 'none'" : null);
export function resolveProjectPath(rootPosix, rel) {
  const root = String(rootPosix ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!root || !rel || rel.includes("\0") || rel.includes("\\") || rel.startsWith("/")) return null;
  const segs = rel.split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) return null;
  const full = `${root}/${segs.join("/")}`;
  return full.startsWith(`${root}/`) ? full : null;
}
export const htmlPreviewPlan = ({ kind, dirty, readonly, hasState, largeHtml }) => kind === "html"
  ? { canPreview: true, useDraft: Boolean(dirty && !readonly && hasState && !largeHtml), showReadonlyBanner: false }
  : { canPreview: Boolean(hasState && !readonly), useDraft: true, showReadonlyBanner: Boolean(readonly) };
export function isSafeDiscardDir(dir, root) {
  const r = String(root ?? "").replace(/\/+$/, ""), d = String(dir ?? "").replace(/\/+$/, "");
  if (!r || !d || !d.startsWith(`${r}/`)) return false;
  const n = d.slice(r.length + 1);
  return /^preview\.[^/\\]+$/.test(n) && !n.includes("..");
}
export const htmlCacheKey = (hashFn, { path, on, stampKey, draftHash, width = HTML_WIDTH }) => hashFn(`${on ?? ""}\0${path}\0${stampKey ?? ""}\0${draftHash ?? ""}\0${width}@2x`).slice(0, 32);
export function pngSizeFromBytes(b) {
  if (!b || b.length < 24 || b[0] !== 0x89 || b[1] !== 0x50 || b[2] !== 0x4e || b[3] !== 0x47 || b[4] !== 0x0d || b[5] !== 0x0a || b[6] !== 0x1a || b[7] !== 0x0a || b[12] !== 0x49 || b[13] !== 0x48 || b[14] !== 0x44 || b[15] !== 0x52) return null;
  const u32 = (i) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
  const width = u32(16), height = u32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}
export function imageSizeFromBytes(b, ext = "") {
  if (!b || b.length < 10) return null;
  const e = String(ext || "").toLowerCase().replace(/^\./, "");
  if (e === "png" || (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)) return pngSizeFromBytes(b);
  if ((e === "gif" || (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46)) && b.length >= 10) {
    const w = b[6] | (b[7] << 8), h = b[8] | (b[9] << 8);
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  }
  if ((e === "jpg" || e === "jpeg" || (b[0] === 0xff && b[1] === 0xd8)) && b.length >= 4) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      while (i < b.length && b[i] === 0xff) i++;
      if (i >= b.length) break;
      const m = b[i++];
      if (m === 0xd8 || m === 0xd9 || (m >= 0xd0 && m <= 0xd7)) continue;
      if (i + 2 > b.length) break;
      const len = (b[i] << 8) | b[i + 1];
      if (len < 2 || i + len > b.length) break;
      if ((m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf)) {
        const h = (b[i + 3] << 8) | b[i + 4], w = (b[i + 5] << 8) | b[i + 6];
        return w > 0 && h > 0 ? { width: w, height: h } : null;
      }
      i += len;
    }
    return null;
  }
  if ((e === "webp" || (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46)) && b.length >= 30 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    const c0 = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (c0 === "VP8X") {
      const w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    if (c0 === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      const w = (b[26] | (b[27] << 8)) & 0x3fff, h = (b[28] | (b[29] << 8)) & 0x3fff;
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    if (c0 === "VP8L" && b[20] === 0x2f) {
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
      const w = (bits & 0x3fff) + 1, h = ((bits >> 14) & 0x3fff) + 1;
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
  }
  return null;
}
export function svgDimensions(text) {
  const root = /<svg\b([^>]*?)>/i.exec(text)?.[1]; if (!root) return null;
  const len = (n) => { const v = new RegExp(`(?:^|\\s)${n}\\s*=\\s*(["'])([^"']+)\\1`, "i").exec(root)?.[2]; return /^\d*\.?\d+(?:px)?$/i.test(v ?? "") ? parseFloat(v) : null; };
  const w = len("width"), h = len("height"); if (w && h) return { width: w, height: h };
  const box = /(?:^|\s)viewBox\s*=\s*(["'])([^"']+)\1/i.exec(root)?.[2].trim().split(/[\s,]+/).map(Number);
  return box?.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0 ? { width: box[2], height: box[3], viewBox: true } : null;
}
export const textInfo = (text) => { const e = text.match(/\r\n|\n|\r/g) ?? [], k = new Set(e); return { lines: e.length + 1, chars: text.length - (text.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g)?.length ?? 0), eol: k.size > 1 ? "Mixed line endings" : ({ "\r\n": "CRLF", "\n": "LF", "\r": "CR" })[e[0]] }; };
export const fileSize = (size) => { if (size < 1024) return `${size} B`; const u = ["KiB", "MiB", "GiB", "TiB", "PiB"]; let v = size / 1024, i = 0; while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; } return `${Number(v.toFixed(v < 10 ? 1 : 0))} ${u[i]}`; };
export const csvValue = (raw) => { if (!raw.startsWith('"')) return raw; let c = false; return raw.slice(1).replace(/""|"/g, (m) => (c ? m : m === '""' ? '"' : (c = true, ""))); };
export function csvEdit(text, row, cell, column, separator, value) {
  const raw = cell ? text.slice(cell.start, cell.end) : ""; if (value === csvValue(raw)) return null;
  const q = !value || raw.startsWith('"') || /[,;\t"\r\n]/.test(value);
  return { range: { start: cell?.start ?? row.end, end: cell?.end ?? row.end }, insert: (cell ? "" : separator.repeat(column + 1 - row.columns)) + (q ? `"${value.replace(/"/g, '""')}"` : value) };
}
export function csv(...args) { const run = csvSteps(...args); for (;;) { const { done, value } = run.next(); if (done) return value; } }
// Herdr stops a script that runs for about half a second. Between two of these steps a long text can let go.
const STEP = 200000;
export function* csvSteps(text, page, columnPage = 0) {
  const bom = text.charCodeAt(0) === 0xfeff ? 1 : 0, rows = [], start = page * CSV_ROWS, fc = columnPage * CSV_COLS;
  let q = false; const cnt = new Map([[",", 0], [";", 0], ["\t", 0]]);
  for (let i = bom; i < text.length; i++) { if (i % STEP === STEP - 1) yield; const ch = text[i]; if (ch === '"') q = !q; if (q) continue; if (ch === "\n" || ch === "\r") break; if (cnt.has(ch)) cnt.set(ch, cnt.get(ch) + 1); }
  const sep = [...cnt].sort((a, b) => b[1] - a[1])[0][0];
  let cells = [], rc = 0, cols = 0, col = 0, from = bom, clipped = false, open = false; q = false;
  const vis = () => rc >= start && rc < start + CSV_ROWS;
  const endCell = (end) => { if (vis() && col >= fc && col < fc + CSV_COLS) { const s = csvValue(text.slice(from, Math.min(end, from + 1004))); if (s.length > 500) clipped = true; cells.push({ start: from, end, display: s.slice(0, 500).replace(/[\uD800-\uDBFF]$/, "") }); } col++; };
  const endRow = (end) => { endCell(end); if (vis()) rows.push({ cells, end, columns: col }); cols = Math.max(cols, col); rc++; col = 0; cells = []; open = false; };
  const special = new RegExp(`["\\r\\n${sep}]`, "g");
  for (let i = bom, rest = STEP; i < text.length; i++) {
    if (i >= rest) { rest = i + STEP; yield; }
    special.lastIndex = i;
    const at = special.exec(text)?.index ?? text.length;
    if (at > i) { if (!q) open = true; i = at; if (at === text.length) break; }
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') i++; else q = false; } }
    else if (ch === '"' && i === from) { q = true; open = true; }
    else if (ch === sep) { endCell(i); from = i + 1; open = true; }
    else if (ch === "\n" || ch === "\r") { endRow(i); if (ch === "\r" && text[i + 1] === "\n") i++; from = i + 1; }
    else open = true;
  }
  if (open) endRow(text.length);
  return { rows, rowCount: rc, columns: cols, clipped, unclosed: q, separator: sep };
}