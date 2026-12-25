// Zero-dep O(N) Markdown table & HTML normalizer for GPUI TextView.markdown (strict markdown-rs 1.0).
// Pure & idempotent: never touches fenced code blocks or HTML-like tokens inside inline backticks.
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decodeHtml = (s) => String(s ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] !== "#") return ENT[e.toLowerCase()] ?? m;
  const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
});

function mapOutsideBackticks(line, fn) {
  let out = "", i = 0, plainStart = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      let ticks = 1;
      while (line[i + ticks] === "`") ticks++;
      const close = line.indexOf("`".repeat(ticks), i + ticks);
      if (close >= 0) {
        if (i > plainStart) out += fn(line.slice(plainStart, i), false);
        out += fn(line.slice(i, close + ticks), true);
        i = close + ticks;
        plainStart = i;
        continue;
      }
      i += ticks;
    } else i++;
  }
  if (plainStart < line.length) out += fn(line.slice(plainStart), false);
  return out;
}

function cleanCellHtml(text) {
  return mapOutsideBackticks(text, (seg, inCode) => {
    if (inCode) return seg.replace(/(?<!\\)\|/g, "\\|");
    return seg
      .replace(/<br\s*\/?>/gi, " · ")
      .replace(/<(?:strong|b)(?:\s[^>]*)?>([\s\S]*?)<\/(?:strong|b)>/gi, "**$1**")
      .replace(/<(?:em|i)(?:\s[^>]*)?>([\s\S]*?)<\/(?:em|i)>/gi, "*$1*")
      .replace(/<code(?:\s[^>]*)?>([\s\S]*?)<\/code>/gi, "`$1`")
      .replace(/<(?:del|s|strike)(?:\s[^>]*)?>([\s\S]*?)<\/(?:del|s|strike)>/gi, "~~$1~~")
      .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
        const clean = label.replace(/<img\b[^>]*alt=["']([^"']+)["'][^>]*>/gi, "$1").replace(/<[^>]+>/g, "").trim();
        return clean ? `[${clean}](${href})` : href;
      })
      .replace(/<img\b[^>]*alt=["']([^"']+)["'][^>]*>/gi, "$1")
      .replace(/<\/?(?:span|font|p|div|mark|sup|sub|small|u|center)\b[^>]*>/gi, "");
  });
}

function htmlTableToGfm(html) {
  const rows = [];
  for (const tr of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [];
    for (const td of tr[1].matchAll(/<t([hd])\b([^>]*)>([\s\S]*?)<\/t\1>/gi)) {
      const span = Math.max(1, Math.min(20, Number(/colspan\s*=\s*["']?(\d+)/i.exec(td[2])?.[1]) || 1));
      const body = decodeHtml(cleanCellHtml(td[3].replace(/\r?\n/g, " "))).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim().replace(/(?<!\\)\|/g, "\\|");
      cells.push(body);
      for (let k = 1; k < span; k++) cells.push("");
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return html;
  const cols = Math.max(...rows.map((r) => r.length));
  const fmt = (r) => `| ${Array.from({ length: cols }, (_, i) => r[i] ?? "").join(" | ")} |`;
  return [fmt(rows[0]), `| ${Array(cols).fill("---").join(" | ")} |`, ...rows.slice(1).map(fmt)].join("\n");
}

function splitTableCells(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "", i = 0, ticks = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length && !ticks) { cur += ch + s[i + 1]; i += 2; continue; }
    if (ch === "`") {
      let n = 1; while (s[i + n] === "`") n++;
      if (!ticks) ticks = n; else if (ticks === n) ticks = 0;
      cur += s.slice(i, i + n); i += n; continue;
    }
    if (ch === "|" && !ticks) { cells.push(cur.trim()); cur = ""; i++; continue; }
    cur += ch; i++;
  }
  cells.push(cur.trim());
  return cells;
}

const DELIM_CELL = /^:?\s*[-—–]{1,}\s*:?$/;
function parseDelimRow(line) {
  if (!line.includes("|") && !/[-—–]{3,}/.test(line)) return null;
  const cells = splitTableCells(line);
  if (cells.length < 1 || !cells.every((c) => DELIM_CELL.test(c))) return null;
  return cells.map((c) => {
    const t = c.replace(/\s+/g, "");
    const left = t.startsWith(":"), right = t.endsWith(":");
    return left && right ? ":---:" : left ? ":---" : right ? "---:" : "---";
  });
}

export function normalizeMarkdownForPreview(input) {
  const src = String(input ?? "");
  if (!src || (!src.includes("|") && !/<table\b/i.test(src))) return src;
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let fence = null;

  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    const fm = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    // A line like ```npm i``` is code in a line, not the start of a block.
    if (fm && (fence || fm[1][0] === "~" || !line.includes("`", fm[0].length))) {
      const mark = fm[1];
      if (!fence) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length && !line.slice(fm[0].length).trim()) fence = null;
      out.push(line); i++; continue;
    }
    if (fence) { out.push(line); i++; continue; }

    // 1. HTML <table>...</table> block outside code fences
    if (/^ {0,3}<table\b/i.test(line)) {
      let end = i, buf = line;
      while (end + 1 < lines.length && !/<\/table>/i.test(buf)) { end++; buf += "\n" + lines[end]; }
      if (/<\/table>/i.test(buf)) {
        if (out.length && out[out.length - 1].trim() !== "") out.push("");
        out.push(htmlTableToGfm(buf));
        if (end + 1 < lines.length && lines[end + 1].trim() !== "") out.push("");
        i = end + 1; continue;
      }
    }

    // 2. GFM table block: header line with '|' followed by delimiter row
    if (i + 1 < lines.length && line.includes("|")) {
      const delims = parseDelimRow(lines[i + 1]);
      if (delims) {
        const hdr = splitTableCells(line).map((c) => cleanCellHtml(c).trim());
        // Reconcile header vs delimiter column count
        const cols = Math.max(hdr.length, delims.length);
        const normDelim = Array.from({ length: cols }, (_, k) => delims[k] ?? "---");
        const fmt = (cells) => `| ${Array.from({ length: cols }, (_, k) => cells[k] ?? "").join(" | ")} |`;
        if (out.length && out[out.length - 1].trim() !== "") out.push("");
        out.push(fmt(hdr));
        out.push(`| ${normDelim.join(" | ")} |`);
        i += 2;
        while (i < lines.length) {
          const r = lines[i];
          if (!r.trim() || /^ {0,3}(?:`{3,}|~{3,}|#{1,6}\s|[-*_]{3,}\s*$)/.test(r) || !r.includes("|")) break;
          out.push(fmt(splitTableCells(r).map((c) => cleanCellHtml(c).trim())));
          i++;
        }
        continue;
      }
    }

    out.push(line);
    i++;
  }
  return out.join("\n");
}
