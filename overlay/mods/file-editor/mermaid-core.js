// Pure, zero-dependency Mermaid diagram domain helpers (QuickJS + Node test compatible).

export const MERMAID_MAX_BLOCKS = 24;
export const MERMAID_RENDER_VERSION = "v3";

export function isMermaidFenceInfo(infoString) {
  const token = String(infoString ?? "").trim().split(/\s+/, 1)[0];
  return token.toLowerCase() === "mermaid";
}

// Fast deterministic 64-bit (dual FNV-1a 32-bit) hex hash; works in QuickJS with zero Node crypto dep.
export function hashMermaidDiagram(code, { dark = false, theme = "" } = {}) {
  const normalized = String(code ?? "").replace(/\r\n?/g, "\n");
  const input = `${MERMAID_RENDER_VERSION}\0${dark ? "1" : "0"}\0${String(theme ?? "")}\0${normalized}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (ch + ((i & 0xff) << 1)) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    h2 ^= h2 >>> 13;
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

// Compute crisp CSS display size for a 2x Retina Mermaid PNG:
// - Uses natural CSS logical displayWidth/displayHeight (never upscales blurry past 1.0x).
// - Scales down cleanly to availWidth and maxHeight preserving exact aspect ratio.
export function computeMermaidDisplaySize(media, availWidth, { maxHeight = 1400 } = {}) {
  const dw = Number(media?.displayWidth) > 0 ? Number(media.displayWidth) : Number(media?.width);
  const dh = Number(media?.displayHeight) > 0 ? Number(media.displayHeight) : Number(media?.height);
  if (!(dw > 0) || !(dh > 0)) {
    return { width: 1, height: 1, scale: 1, clamped: false };
  }
  const avail = Number(availWidth) > 40 ? Number(availWidth) : dw;
  let scale = Math.min(1, avail / dw);
  if (Number(maxHeight) > 0 && dh * scale > Number(maxHeight)) {
    scale = Math.min(scale, Number(maxHeight) / dh);
  }
  scale = Math.max(0.05, scale);
  const width = Math.max(1, Math.round(dw * scale));
  const height = Math.max(1, Math.round(dh * scale));
  return { width, height, scale, clamped: scale < 0.999 };
}

// Detect dark theme from hex background color (with fallback to window appearance string).
export function isDarkThemeColor(hex, fallbackAppearance = "") {
  const m = /^#([0-9a-f]{6})/i.exec(String(hex ?? "").trim());
  if (m) {
    const n = parseInt(m[1], 16);
    const r = (n >> 16) & 0xff;
    const g = (n >> 8) & 0xff;
    const b = n & 0xff;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return luma < 128;
  }
  return /dark/i.test(String(fallbackAppearance ?? ""));
}

// Map raw daemon/parser errors to concise, user-friendly diagnostics.
export function classifyMermaidError(err) {
  const isSyntax = Boolean(err && typeof err === "object" && err.syntaxError);
  const raw = String(err?.error ?? err?.message ?? err ?? "").trim();
  if (!raw) return "Mermaid 图表渲染失败";
  if (/Install (?:Chrome|Chromium|Microsoft Edge)|chrome.*not found|browser.*not found/i.test(raw)) {
    return "未检测到本机 Chrome / Edge / Chromium（离线渲染 Mermaid 需要无头浏览器）";
  }
  if (/mermaid\.min\.js|vendor.*missing/i.test(raw)) {
    return "缺少离线 Mermaid 渲染资源（vendor/mermaid.min.js.gz）";
  }
  if (/timed?\s*out|timeout/i.test(raw)) {
    return "Mermaid 图表渲染超时，请点击重试";
  }
  const compact = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^at\s+/.test(l))
    .slice(0, 2)
    .join(" · ")
    .slice(0, 220);
  if (isSyntax || /syntax error|parse error|lexical error|expecting|no diagram type detected/i.test(raw)) {
    return `Mermaid 语法错误：${compact}`;
  }
  return compact || "Mermaid 图表渲染失败";
}
