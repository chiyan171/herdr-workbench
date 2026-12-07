// Zero-dep pure preview core shared by file-editor (QuickJS), html-daemon.mjs, and Node property tests.
export const MAX_BYTES = 50 * 1024 * 1024, HTML_WIDTH = 1440, HTML_MIN_H = 900, HTML_MAX_H = 7200, CSV_ROWS = 50, CSV_COLS = 24;
const RASTER = /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|hei[cf]|avif)$/i;
export const format = (p) => RASTER.test(p) ? "image" : /\.pdf$/i.test(p) ? "pdf" : /\.svg$/i.test(p) ? "svg" : /\.html?$/i.test(p) ? "html" : /\.csv$/i.test(p) ? "csv" : /\.(md|markdown|mdx)$/i.test(p) ? "markdown" : null;
export const binary = (k) => k === "image" || k === "pdf";
export const clampHtmlHeight = (h) => { const n = Number(h); return Number.isFinite(n) && n > 0 ? Math.max(HTML_MIN_H, Math.min(HTML_MAX_H, Math.ceil(n))) : 1440; };
export const buildHtmlCsp = (s) => (s ? "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; object-src 'none'" : null);
export function resolveProjectPath(rootPosix, rel) {
  const root = String(rootPosix ?? "").replace(/\/+$/, "");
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
export function csv(text, page, columnPage = 0) {
  const bom = text.charCodeAt(0) === 0xfeff ? 1 : 0, rows = [], start = page * CSV_ROWS, fc = columnPage * CSV_COLS;
  let q = false; const cnt = new Map([[",", 0], [";", 0], ["\t", 0]]);
  for (let i = bom; i < text.length; i++) { const ch = text[i]; if (ch === '"') q = !q; if (q) continue; if (ch === "\n" || ch === "\r") break; if (cnt.has(ch)) cnt.set(ch, cnt.get(ch) + 1); }
  const sep = [...cnt].sort((a, b) => b[1] - a[1])[0][0];
  let cells = [], rc = 0, cols = 0, col = 0, from = bom, clipped = false, open = false; q = false;
  const vis = () => rc >= start && rc < start + CSV_ROWS;
  const endCell = (end) => { if (vis() && col >= fc && col < fc + CSV_COLS) { const s = csvValue(text.slice(from, Math.min(end, from + 1004))); if (s.length > 500) clipped = true; cells.push({ start: from, end, display: s.slice(0, 500).replace(/[\uD800-\uDBFF]$/, "") }); } col++; };
  const endRow = (end) => { endCell(end); if (vis()) rows.push({ cells, end, columns: col }); cols = Math.max(cols, col); rc++; col = 0; cells = []; open = false; };
  for (let i = bom; i < text.length; i++) {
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