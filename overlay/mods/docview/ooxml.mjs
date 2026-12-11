// Zero-dep pure-Node OOXML + streaming CSV/TSV engine: namespace-agnostic XLSX/DOCX/PPTX, ZIP64, UTF-8/GB18030 CSV.
import { readFileSync, writeFileSync } from "fs";
import { inflateRawSync } from "zlib";
import { pathToFileURL } from "url";

export const MAX_ROWS = 50000, MAX_COLS = 200, MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe6f\uff00-\uffef\uac00-\ud7af]/;
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const DATE_FMTS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
const NS = "(?:[A-Za-z_][\\w.-]*:)?";

export const decodeXml = (s) => String(s ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] !== "#") return ENT[e.toLowerCase()] ?? m;
  const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
});
export const displayWidth = (s) => { let w = 0; for (const ch of String(s ?? "")) w += CJK.test(ch) ? 2 : 1; return w; };
export const columnName = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return "";
  let cur = Math.floor(v) + 1;
  let s = "";
  while (cur > 0) {
    s = String.fromCharCode(65 + ((cur - 1) % 26)) + s;
    cur = Math.floor((cur - 1) / 26);
  }
  return s;
};
export const colIndex = (ref) => {
  const str = typeof ref === "string" ? ref : "";
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 65 && c <= 90) n = n * 26 + (c - 64);
    else if (c >= 97 && c <= 122) n = n * 26 + (c - 96);
    else break;
  }
  return Math.max(0, n - 1);
};
export function resolveZipPath(basePart, target) {
  const t = String(target ?? "").replace(/\\/g, "/");
  const raw = t.startsWith("/") ? t.slice(1) : `${String(basePart ?? "").replace(/[^/]*$/, "")}${t}`;
  const parts = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop(); else parts.push(seg);
  }
  return parts.join("/");
}
const normZipKey = (n) => String(n ?? "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();

function readU64LE(buf, off) {
  return buf.readUInt32LE(off) + buf.readUInt32LE(off + 4) * 4294967296;
}
export function readZipIndex(buf) {
  let eocd = buf.length - 22;
  const min = Math.max(0, buf.length - 65557);
  while (eocd >= min && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0 || buf.readUInt32LE(eocd) !== 0x06054b50) throw new Error("Not a valid ZIP archive");
  let count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  if ((count === 0xffff || cdOff === 0xffffffff) && eocd >= 20 && buf.readUInt32LE(eocd - 20) === 0x07064b50) {
    const z64Off = readU64LE(buf, eocd - 12);
    if (z64Off >= 0 && z64Off + 56 <= buf.length && buf.readUInt32LE(z64Off) === 0x06064b50) {
      if (count === 0xffff) count = readU64LE(buf, z64Off + 32);
      if (cdOff === 0xffffffff) cdOff = readU64LE(buf, z64Off + 48);
    }
  }
  const map = new Map(), lower = new Map();
  for (let i = 0, off = cdOff; i < count && off + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    let compSize = buf.readUInt32LE(off + 20), uncompSize = buf.readUInt32LE(off + 24);
    const nLen = buf.readUInt16LE(off + 28), xLen = buf.readUInt16LE(off + 30), cLen = buf.readUInt16LE(off + 32);
    let localOff = buf.readUInt32LE(off + 42);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff) {
      for (let x = off + 46 + nLen, xEnd = Math.min(buf.length, x + xLen); x + 4 <= xEnd;) {
        const id = buf.readUInt16LE(x), sz = buf.readUInt16LE(x + 2); x += 4;
        if (id === 0x0001) {
          let p = x;
          if (uncompSize === 0xffffffff && p + 8 <= x + sz) { uncompSize = readU64LE(buf, p); p += 8; }
          if (compSize === 0xffffffff && p + 8 <= x + sz) { compSize = readU64LE(buf, p); p += 8; }
          if (localOff === 0xffffffff && p + 8 <= x + sz) { localOff = readU64LE(buf, p); p += 8; }
          break;
        }
        x += sz;
      }
    }
    const name = buf.subarray(off + 46, off + 46 + nLen).toString("utf8");
    const entry = { method, compSize, localOff };
    map.set(name, entry);
    lower.set(normZipKey(name), entry);
    off += 46 + nLen + xLen + cLen;
  }
  map._lower = lower;
  return map;
}
export function extractEntry(buf, map, name) {
  const e = map.get(name) ?? map._lower?.get(normZipKey(name));
  if (!e || e.localOff + 30 > buf.length) return null;
  if (e.method !== 0 && e.method !== 8) throw new Error(`Unsupported ZIP compression method ${e.method}`);
  const start = e.localOff + 30 + buf.readUInt16LE(e.localOff + 26) + buf.readUInt16LE(e.localOff + 28);
  if (start + e.compSize > buf.length) return null;
  if (e.method === 0 && e.compSize > MAX_ENTRY_BYTES) throw new Error("ZIP entry exceeds size limit");
  const slice = buf.subarray(start, start + e.compSize);
  return (e.method === 8 ? inflateRawSync(slice, { maxOutputLength: MAX_ENTRY_BYTES }) : slice).toString("utf8");
}

const attrExact = (tag, name) => {
  const m = tag.match(new RegExp(`(?:^|\\s)${name.replace(":", ":")}=(?:"([^"]*)"|'([^']*)')`, "i"));
  return m ? decodeXml(m[1] ?? m[2]) : null;
};
const attr = (tag, name) => attrExact(tag, name) ?? (() => {
  const m = tag.match(new RegExp(`(?:^|[\\s:])${name}=(?:"([^"]*)"|'([^']*)')`, "i"));
  return m ? decodeXml(m[1] ?? m[2]) : null;
})();
const relIdAttr = (tag) => attrExact(tag, "r:id") ?? attr(tag, "id");

const RE_REL = new RegExp(`<${NS}Relationship\\b[^>]*>`, "gi");
const RE_SHEET = new RegExp(`<${NS}sheet\\b[^>]*>`, "gi");
const RE_WBPR = new RegExp(`<${NS}workbookPr\\b[^>]*>`, "i");
const RE_NUMFMT = new RegExp(`<${NS}numFmt\\b[^>]*>`, "gi");
const RE_CELLXFS = new RegExp(`<${NS}cellXfs\\b[\\s\\S]*?<\\/${NS}cellXfs>`, "i");
const RE_XF = new RegExp(`<${NS}xf\\b[^>]*>`, "gi");
const RE_SI = new RegExp(`<${NS}si\\b[^>]*>([\\s\\S]*?)<\\/${NS}si>`, "gi");
const RE_RPH = new RegExp(`<${NS}rPh\\b[\\s\\S]*?<\\/${NS}rPh>`, "gi");
const RE_T = new RegExp(`<${NS}t(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${NS}t>`, "gi");
const RE_ROW = new RegExp(`<${NS}row\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${NS}row>)`, "gi");
const RE_CELL = new RegExp(`<${NS}c\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${NS}c>)`, "gi");
const RE_F = new RegExp(`<${NS}f(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${NS}f>`, "i");
const RE_V = new RegExp(`<${NS}v(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${NS}v>`, "i");
const RE_MERGE = new RegExp(`<${NS}mergeCell\\b[^>]*ref="([^"]+)"[^>]*\\/?>`, "gi");

const parseRels = (xml) => {
  const m = new Map();
  for (const r of (xml ?? "").matchAll(RE_REL)) { const id = attrExact(r[0], "Id") ?? attr(r[0], "Id"), t = attrExact(r[0], "Target") ?? attr(r[0], "Target"); if (id && t) m.set(id, t); }
  return m;
};
function formatExcelDate(serial, is1904 = false) {
  const n = Number(serial);
  if (!Number.isFinite(n) || n < 0 || n > 2958465) return String(serial);
  const base = is1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const days = Math.floor(n), frac = n - days, iso = new Date(base + days * 86400000 + Math.round(frac * 86400000)).toISOString();
  return frac > 1e-5 ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
}
function parseDateStyles(xml) {
  const out = new Set(), custom = new Set();
  for (const m of (xml ?? "").matchAll(RE_NUMFMT)) {
    const id = Number(attr(m[0], "numFmtId")), code = (attr(m[0], "formatCode") ?? "").replace(/"[^"]*"|\[[^\]]*\]/g, "");
    if (Number.isFinite(id) && /[ymdhs]/i.test(code) && !/[#0]/.test(code)) custom.add(id);
  }
  let idx = 0;
  for (const m of ((xml ?? "").match(RE_CELLXFS)?.[0] ?? "").matchAll(RE_XF)) {
    const id = Number(attr(m[0], "numFmtId")); if (DATE_FMTS.has(id) || custom.has(id)) out.add(idx); idx++;
  }
  return out;
}
function parseSharedStrings(xml) {
  if (!xml) return [];
  const out = [];
  for (const m of xml.matchAll(RE_SI)) {
    const clean = m[1].includes("rPh") ? m[1].replace(RE_RPH, "") : m[1];
    let text = "";
    for (const t of clean.matchAll(RE_T)) text += decodeXml(t[1]);
    out.push(text);
  }
  return out;
}
const parseCellRef = (ref) => { const m = /^([A-Za-z]+)(\d+)$/.exec(String(ref ?? "").trim()); return m ? { r: Number(m[2]) - 1, c: colIndex(m[1]) } : null; };

export function openXlsxWorkbook(buf) {
  const map = readZipIndex(buf), wbXml = extractEntry(buf, map, "xl/workbook.xml");
  if (!wbXml) throw new Error("Missing xl/workbook.xml");
  const is1904 = /^(?:1|true)$/i.test(attr(wbXml.match(RE_WBPR)?.[0] ?? "", "date1904") ?? "");
  const rels = parseRels(extractEntry(buf, map, "xl/_rels/workbook.xml.rels")), meta = [];
  for (const m of wbXml.matchAll(RE_SHEET)) {
    const name = attrExact(m[0], "name") || `Sheet${meta.length + 1}`, rid = relIdAttr(m[0]);
    meta.push({ name, index: meta.length, target: rid && rels.has(rid) ? resolveZipPath("xl/workbook.xml", rels.get(rid)) : `xl/worksheets/sheet${meta.length + 1}.xml` });
  }
  if (!meta.length) throw new Error("No sheets in workbook");
  const shared = parseSharedStrings(extractEntry(buf, map, "xl/sharedStrings.xml"));
  const dateStyles = parseDateStyles(extractEntry(buf, map, "xl/styles.xml"));
  const sheets = meta.map(({ name, index }) => ({ name, index }));

  function parseSheet(sheetIdx = 0) {
    const idx = Math.max(0, Math.min(sheetIdx, meta.length - 1));
    const wsXml = extractEntry(buf, map, meta[idx].target) ?? "", rows = [];
    let maxCols = 0;
    for (const rm of wsXml.matchAll(RE_ROW)) {
      const rAttr = Number(attrExact(rm[1], "r")), rIdx = rAttr > 0 ? rAttr - 1 : rows.length;
      if (rIdx >= MAX_ROWS) break;
      while (rows.length <= rIdx) rows.push([]);
      if (!rm[2]) continue;
      const row = rows[rIdx];
      for (const cm of rm[2].matchAll(RE_CELL)) {
        const ref = attrExact(cm[1], "r"), cIdx = ref ? colIndex(ref) : row.length;
        if (cIdx >= MAX_COLS) continue;
        while (row.length <= cIdx) row.push(null);
        const t = attrExact(cm[1], "t") ?? "", s = Number(attrExact(cm[1], "s")), body = cm[2] ?? "";
        const fM = body ? body.match(RE_F) : null, vM = body ? body.match(RE_V) : null;
        const formula = fM && fM[1].trim() ? `=${decodeXml(fM[1].trim())}` : undefined;
        let text = "";
        if (t === "inlineStr") {
          const clean = body.includes("rPh") ? body.replace(RE_RPH, "") : body;
          for (const tm of clean.matchAll(RE_T)) text += decodeXml(tm[1]);
        } else if (vM) {
          const raw = decodeXml(vM[1]);
          text = t === "s" ? (shared[Number(raw)] ?? "")
            : t === "b" ? (raw === "1" ? "TRUE" : "FALSE")
            : (t === "str" || t === "e") ? raw
            : ((!t || t === "n") && dateStyles.has(s) ? formatExcelDate(raw, is1904) : raw);
        }
        const num = (!t || t === "n") && !dateStyles.has(s) && text !== "" && /^-?[\d,.]+%?$/.test(text.trim());
        if (text || formula) row[cIdx] = { text, ...(num ? { align: "right" } : {}), ...(formula ? { formula } : {}) };
        maxCols = Math.max(maxCols, cIdx + 1);
      }
    }
    for (const mm of wsXml.matchAll(RE_MERGE)) {
      const parts = mm[1].split(":").map(parseCellRef);
      const a = parts[0], b = parts[1] ?? a;
      if (!a || !b || a.r >= MAX_ROWS || a.c >= MAX_COLS) continue;
      const r2 = Math.min(b.r, MAX_ROWS - 1), c2 = Math.min(b.c, MAX_COLS - 1);
      while (rows.length <= r2) rows.push([]);
      for (let r = a.r; r <= r2; r++) {
        while (rows[r].length <= c2) rows[r].push(null);
        for (let c = a.c; c <= c2; c++) {
          rows[r][c] = r === a.r && c === a.c ? { ...(rows[r][c] ?? { text: "" }), span: [r2 - a.r + 1, c2 - a.c + 1] } : { cover: r > a.r ? "row" : "col" };
        }
      }
      maxCols = Math.max(maxCols, c2 + 1);
    }
    const widths = Array.from({ length: Math.max(maxCols, 1) }, (_, c) => {
      let l = 4;
      for (let r = 0; r < Math.min(rows.length, 100); r++) {
        const cell = rows[r]?.[c];
        if (cell && !cell.cover && (cell.span?.[1] ?? 1) === 1) l = Math.max(l, Math.min(40, displayWidth(cell.text)));
      }
      return Math.max(40, Math.min(360, l * 8 + 18));
    });
    return { sheets, sheet: idx, active: { name: meta[idx].name, rows, widths } };
  }

  return { sheets, sheetCount: meta.length, parseSheet };
}

export function parseXlsxBuffer(buf, sheetIdx = 0) {
  return openXlsxWorkbook(buf).parseSheet(sheetIdx);
}

function decodeTextBuffer(buf) {
  if (!buf?.length) return "";
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString("utf8");
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf.subarray(2));
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); }
  catch { try { return new TextDecoder("gb18030").decode(buf); } catch { return buf.toString("utf8"); } }
}
function detectDelimiter(text) {
  let q = false;
  const cnt = new Map([[",", 0], ["\t", 0], [";", 0]]);
  for (let i = 0; i < Math.min(text.length, 8192); i++) {
    const ch = text[i];
    if (ch === '"') q = !q;
    if (q) continue;
    if (ch === "\n" || ch === "\r") { if ([...cnt.values()].some((v) => v > 0)) break; continue; }
    if (cnt.has(ch)) cnt.set(ch, cnt.get(ch) + 1);
  }
  const best = [...cnt].sort((a, b) => b[1] - a[1])[0];
  return best[1] > 0 ? best[0] : ",";
}
export function parseDelimitedBuffer(buf, name = "Sheet1", forcedSep = null) {
  const text = decodeTextBuffer(buf), sep = forcedSep || detectDelimiter(text);
  const rows = []; let row = [], cell = "", q = false, cols = 0, truncated = false;
  const push = () => {
    if (row.length < MAX_COLS) row.push(cell ? { text: cell, ...( /^-?[\d,.]+%?$/.test(cell.trim()) ? { align: "right" } : {}) } : null);
    cell = "";
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"' && !cell) q = true;
    else if (ch === sep) push();
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      push();
      if (rows.length >= MAX_ROWS) { truncated = true; break; }
      rows.push(row); cols = Math.max(cols, row.length); row = [];
    } else cell += ch;
  }
  if (!truncated && (cell || row.length)) {
    push();
    if (rows.length < MAX_ROWS) { rows.push(row); cols = Math.max(cols, row.length); }
    else truncated = true;
  }
  const widths = Array.from({ length: Math.max(cols, 1) }, (_, c) => {
    let l = 4;
    for (let r = 0; r < Math.min(rows.length, 200); r++) l = Math.max(l, Math.min(40, displayWidth(rows[r]?.[c]?.text ?? "")));
    return Math.max(40, Math.min(360, l * 8 + 18));
  });
  return { sheets: [{ name, index: 0 }], sheet: 0, active: { name, rows, widths, truncated } };
}

const RE_DOCX_RUN = new RegExp(`<${NS}(t|tab|br)\\b[^>]*?(?:\\/>|>([\\s\\S]*?)<\\/${NS}\\1>)`, "gi");
const RE_DOCX_BODY = new RegExp(`<${NS}body\\b[^>]*>([\\s\\S]*)<\\/${NS}body>`, "i");
const RE_DOCX_BLK = new RegExp(`<${NS}tbl\\b[\\s\\S]*?<\\/${NS}tbl>|<${NS}p\\b[\\s\\S]*?<\\/${NS}p>`, "gi");
const RE_DOCX_TR = new RegExp(`<${NS}tr\\b[\\s\\S]*?<\\/${NS}tr>`, "gi");
const RE_DOCX_TC = new RegExp(`<${NS}tc\\b[\\s\\S]*?<\\/${NS}tc>`, "gi");
const RE_DOCX_PSTYLE = new RegExp(`<${NS}pStyle\\b[^>]*val="([^"]+)"`, "i");
const RE_DOCX_NUMPR = new RegExp(`<${NS}numPr\\b`, "i");

const docxText = (xml) => {
  let out = "";
  for (const m of xml.matchAll(RE_DOCX_RUN)) out += m[1].toLowerCase() === "tab" ? "  " : m[1].toLowerCase() === "br" ? "\n" : decodeXml(m[2]);
  return out.trim();
};
const mdTableFromRows = (trs) => {
  if (!trs.length) return "";
  const cols = Math.max(...trs.map((r) => r.length));
  const pad = (r) => `| ${Array.from({ length: cols }, (_, i) => (r[i] ?? "").replace(/\n+/g, " · ").replace(/\|/g, "\\|")).join(" | ")} |`;
  return [pad(trs[0]), `| ${Array(cols).fill("---").join(" | ")} |`, ...trs.slice(1).map(pad)].join("\n");
};
export function parseDocxBuffer(buf) {
  const map = readZipIndex(buf), xml = extractEntry(buf, map, "word/document.xml");
  if (!xml) throw new Error("Missing word/document.xml");
  const body = xml.match(RE_DOCX_BODY)?.[1] ?? xml, blocks = [];
  for (const m of body.matchAll(RE_DOCX_BLK)) {
    const ch = m[0];
    if (/^<(?:[\w.-]+:)?tbl\b/i.test(ch)) {
      const trs = [...ch.matchAll(RE_DOCX_TR)].map((tr) => [...tr[0].matchAll(RE_DOCX_TC)].map((tc) => docxText(tc[0]))).filter((r) => r.length);
      if (trs.length) blocks.push(mdTableFromRows(trs));
    } else {
      const text = docxText(ch); if (!text) continue;
      const st = ch.match(RE_DOCX_PSTYLE)?.[1] ?? "", h = /^(?:Heading|标题)(\d)$/i.exec(st);
      blocks.push(/^Title$/i.test(st) ? `# ${text}` : h ? `${"#".repeat(Math.min(6, Number(h[1])))} ${text}` : RE_DOCX_NUMPR.test(ch) ? `- ${text}` : text);
    }
  }
  return blocks.join("\n\n") || "(Empty document)";
}

const RE_SLDID = new RegExp(`<${NS}sldId\\b[^>]*>`, "gi");
const RE_PPT_BLK = new RegExp(`<${NS}tbl\\b[\\s\\S]*?<\\/${NS}tbl>|<${NS}p\\b[\\s\\S]*?<\\/${NS}p>`, "gi");
const pptText = (xml) => { let l = ""; for (const t of xml.matchAll(RE_T)) l += decodeXml(t[1]); return l.trim(); };
export function parsePptxBuffer(buf) {
  const map = readZipIndex(buf), pres = extractEntry(buf, map, "ppt/presentation.xml"), rels = parseRels(extractEntry(buf, map, "ppt/_rels/presentation.xml.rels"));
  let slides = [];
  if (pres && rels.size) { for (const m of pres.matchAll(RE_SLDID)) { const r = relIdAttr(m[0]); if (r && rels.has(r)) slides.push(resolveZipPath("ppt/presentation.xml", rels.get(r))); } }
  if (!slides.length) slides = [...map.keys()].filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k)).sort((a, b) => Number(/(\d+)\.xml$/i.exec(a)?.[1] ?? 0) - Number(/(\d+)\.xml$/i.exec(b)?.[1] ?? 0));
  return slides.map((p, i) => {
    const xml = extractEntry(buf, map, p) ?? "", parts = [];
    let firstHeading = false;
    for (const m of xml.matchAll(RE_PPT_BLK)) {
      const ch = m[0];
      if (/^<(?:[\w.-]+:)?tbl\b/i.test(ch)) {
        const trs = [...ch.matchAll(RE_DOCX_TR)].map((tr) => [...tr[0].matchAll(RE_DOCX_TC)].map((tc) => pptText(tc[0]))).filter((r) => r.length);
        if (trs.length) parts.push("\n" + mdTableFromRows(trs) + "\n");
      } else {
        const l = pptText(ch); if (!l) continue;
        parts.push(!firstHeading ? ((firstHeading = true), `**${l}**`) : `- ${l}`);
      }
    }
    return `## Slide ${i + 1}\n\n${parts.length ? parts.join("\n") : "_(Visual slide)_"}`;
  }).join("\n\n---\n\n") || "(Empty presentation)";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , cmd, file, arg3, arg4, arg5] = process.argv, buf = readFileSync(file);
  const res = cmd === "xlsx" ? parseXlsxBuffer(buf, Number(arg3) || 0)
    : cmd === "delimited" ? parseDelimitedBuffer(buf, arg3 || "Sheet1", arg4 === "tsv" ? "\t" : arg4 === "csv" ? null : arg4 || null)
    : cmd === "docx" ? { markdown: parseDocxBuffer(buf) }
    : cmd === "pptx" ? { markdown: parsePptxBuffer(buf) }
    : (() => { throw new Error(`Unknown: ${cmd}`); })();
  const out = cmd === "xlsx" ? arg4 : cmd === "delimited" ? arg5 : arg3;
  const json = JSON.stringify(res);
  if (out) writeFileSync(out, json); else process.stdout.write(json);
}
