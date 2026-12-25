// What the document view of the Files tabs needs beside docview-core.js: zoom, cell names, errors and CSV.
import { MAX_COLS, MAX_ROWS, displayWidth } from "./docview-core.js";

export const MAX_ZOOM = 32;
export const columnName = (n) => { let s = ""; for (n += 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
export const address = (r, c) => `${columnName(c)}${r + 1}`;
export const shouldApplyExactUpgrade = (alive, sameFile, preferFast) => Boolean(alive && sameFile && !preferFast);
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

export const shouldRetryDaemonError = (err) => {
  const msg = String(err?.message ?? err ?? "");
  if (/host task limit/i.test(msg)) return false;
  const st = err?.httpStatus;
  return typeof st !== "number" || st === 401 || st === 403 || st === 502 || st === 503 || st === 504;
};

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
