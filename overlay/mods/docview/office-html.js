// LibreOffice: its settings, its fonts, the sheets in the HTML it writes, and the sizes of pictures in a file.
import { MAX_COLS, MAX_ROWS, displayWidth } from "./core.js";

export const MAC_FONTS_TAG = "docview-fonts-v2";
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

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

export const needsRegistryWrite = (c) => !String(c ?? "").includes("<value>zh-CN</value>");
