// A cell of a workbook shows what Excel shows for its number format, read from a real .xlsx by the real parser.
import assert from "node:assert/strict";
import { test } from "node:test";
import zlib from "node:zlib";
import { sheetsFromHtml } from "../overlay/mods/docview/office-html.js";
import { columnName } from "../overlay/mods/file-editor/docview-view.js";
import { colIndex, extractEntry, MAX_ENTRY_BYTES, parseXlsxBuffer, readZipIndex } from "../overlay/mods/docview/ooxml.mjs";
import { mulberry32 } from "./fuzz-rng.mjs";

function zip(files) {
  const parts = [], list = []; let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name), raw = Buffer.from(text), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt32LE(zlib.crc32(raw), 14); h.writeUInt32LE(raw.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); h.copy(c, 16, 14, 28); c.writeUInt32LE(at, 42);
    parts.push(h, n, raw); list.push(c, n); at += 30 + n.length + raw.length;
  }
  const dir = Buffer.concat(list), end = Buffer.alloc(22), count = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, dir, end]);
}
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
// One column of cells. `format` is a format code, or the number of a built-in one; a string value is a text cell.
function cells(list, { date1904 = false } = {}) {
  const codes = [...new Set(list.map(([format]) => format))], own = codes.filter((c) => typeof c === "string"), id = (c) => (typeof c === "string" ? 164 + own.indexOf(c) : c);
  const cell = ([format, value], i) => (typeof value === "string" ? `<c r="A${i + 1}" s="${codes.indexOf(format)}" t="inlineStr"><is><t>${esc(value)}</t></is></c>` : `<c r="A${i + 1}" s="${codes.indexOf(format)}"><v>${value}</v></c>`);
  return parseXlsxBuffer(zip({
    "xl/workbook.xml": `<workbook xmlns:r="r"><workbookPr${date1904 ? ' date1904="1"' : ""}/><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/styles.xml": `<styleSheet><numFmts>${own.map((c) => `<numFmt numFmtId="${id(c)}" formatCode="${esc(c)}"/>`).join("")}</numFmts><cellXfs>${codes.map((c) => `<xf numFmtId="${id(c)}"/>`).join("")}</cellXfs></styleSheet>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${list.map((c, i) => `<row r="${i + 1}">${cell(c, i)}</row>`).join("")}</sheetData></worksheet>`,
  })).active.rows.map((row) => row[0]);
}
const check = (list, opts) => { const got = cells(list, opts); assert.deepEqual(list.map(([format, value], i) => [format, value, got[i]?.text ?? ""]), list); };

const ACCOUNT = '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)';
test("XV1: numbers, percent, currency, negatives and text", () => check([
  // No format: 11 characters at most, and never the noise of a float.
  [0, 0.1 + 0.2, "0.3"], [0, 1234.5, "1234.5"], [0, -7, "-7"], [0, 0, "0"], [0, 1 / 3, "0.333333333"], [0, 1234567.891234, "1234567.891"],
  [0, 12345678901, "12345678901"], [0, 123456789012, "1.23457E+11"], [0, 1e-10, "1E-10"], [0, 1e20, "1E+20"], ["General", 100 * 1.1, "110"], ["General\\ \"kg\"", 5, "5 kg"],
  [1, 2.5, "3"], [1, -2.5, "-3"], [2, 0.1 + 0.2, "0.30"], [2, 1.005, "1.01"], [3, 1234567.5, "1,234,568"], [4, 1234.5, "1,234.50"], [4, 999.999, "1,000.00"], [4, -1234.5, "-1,234.50"],
  [9, 0.125, "13%"], [10, 0.125, "12.50%"], [10, 0.285, "28.50%"], ["0.0%", -0.0525, "-5.3%"], [11, 12345, "1.23E+04"], [11, 0.00012, "1.20E-04"], [48, 12345, "12.3E+3"],
  [7, 1234.5, "$1,234.50"], [7, -1234.5, "($1,234.50)"], [44, 1234.5, "$1,234.50"], [44, 0, "$-"], [ACCOUNT, -1234.5, "$(1,234.50)"], [41, -5, "(5)"],
  ['"¥"#,##0.00', 1234.5, "¥1,234.50"], ["[$€-407]\\ #,##0.00", 9.5, "€ 9.50"], ["[$¥-804]#,##0;[Red]-[$¥-804]#,##0", -1200, "-¥1,200"], ["#,##0\\ [$€-1]", 1200, "1,200 €"],
  [38, -1200, "(1,200)"], [40, -1200.5, "(1,200.50)"], ["0.00_ ;[Red]\\-0.00\\ ", -3.456, "-3.46"], ['0;-0;"zero";@', 0, "zero"], ["0;;", -5, ""], ["#,##0;(#,##0)", 0, "0"],
  ["[<1000]0;[<1000000]0.0,\"K\";0.0,,\"M\"", 999, "999"], ["[<1000]0;[<1000000]0.0,\"K\";0.0,,\"M\"", 12345, "12.3K"], ["[<1000]0;[<1000000]0.0,\"K\";0.0,,\"M\"", 12345678, "12.3M"], ["[>100]\"big\";0", 101, "big"], ["[>100]\"big\";0", 7, "7"],
  ["00000", 42, "00042"], ["000-00-0000", 123456789, "123-45-6789"], ["(000) 000-0000", 2065550100, "(206) 555-0100"], ["0.##", 1, "1."], ["#.##", 0.5, ".5"], ["0.0#", 1.25, "1.25"], ["#", 0, ""], ["0\" pcs\"", 3, "3 pcs"], ["\\#0", 3, "#3"],
  [49, 12.5, "12.5"], [49, "007", "007"], ['"Mr. "@', "Wu", "Mr. Wu"], ['0;-0;0;"<"@">"', "a", "<a>"], [10, "n/a", "n/a"],
]));

test("XV2: dates, times and elapsed time", () => check([
  [14, 45306, "2024-01-15"], [22, 45306.385416667, "2024-01-15 09:15"], [20, 0.385416667, "9:15"], [21, 0.385416667, "9:15:00"], [18, 0.75, "6:00 PM"], [19, 0.0000116, "12:00:01 AM"], [15, 45306, "15-Jan-24"], [17, 45306, "Jan-24"],
  [46, 1.5, "36:00:00"], ["[h]:mm", 1.5, "36:00"], ["[hh]:mm", 0.25, "06:00"], ["[mm]:ss", 0.0625, "90:00"], ["[s]", 0.001, "86"], [45, 0.0125, "18:00"], [47, 0.00001, "00:00.9"], ["[h]:mm", 100.25, "2406:00"],
  ["yyyy-mm-dd hh:mm:ss.000", 45306.5, "2024-01-15 12:00:00.000"], ["yyyy-mm-dd hh:mm:ss.000", 45306.500005787, "2024-01-15 12:00:00.500"], ["hh:mm:ss", 0.999999, "00:00:00"], ["h:mm", 0.41666, "9:59"],
  ['yyyy"年"m"月"d"日"', 45306, "2024年1月15日"], ["yyyy/m/d;@", 45306, "2024/1/15"], ["[$-804]yyyy\\-mm\\-dd aaaa", 45306, "2024-01-15 星期一"], [31, 45306, "2024年1月15日"], [57, 45306, "2024年1月"], ["dddd, mmmm d, yyyy", 45306, "Monday, January 15, 2024"], ["ddd d mmm yy", 45306, "Mon 15 Jan 24"],
  ["d/m/yyyy h:mm AM/PM", 45306.5, "15/1/2024 12:00 PM"], ["h:mm A/P", 0.25, "6:00 A"], ["上午/下午h:mm", 0.75, "下午6:00"], ["mm:ss", 0.0125, "18:00"], ["m/d h\"时\"mm\"分\"", 45306.3854167, "1/15 9时15分"],
  // Excel counts a 29 February 1900 that never was.
  ["yyyy-mm-dd", 1, "1900-01-01"], ["yyyy-mm-dd", 59, "1900-02-28"], ["yyyy-mm-dd", 60, "1900-02-29"], ["yyyy-mm-dd", 61, "1900-03-01"],
]));

test("XV3: the 1904 date system", () => check([
  [14, 1, "1904-01-02"], ["yyyy-mm-dd hh:mm", 43844.5, "2024-01-15 12:00"], ["dddd", 43844, "Monday"], ["[h]:mm", 1.5, "36:00"], [21, 0.385416667, "9:15:00"],
], { date1904: true }));

test("XV4: a format that is not known shows the plain value, and a damaged one never breaks the sheet", () => {
  check([["# ?/?", 0.5, "0.5"], ["[DBNum1]General", 12, "12"], ["ggge\"年\"m\"月\"", 45306, "2024-01-15"], ["yyyy-mm-dd", -5, "-5"], ["yyyy-mm-dd", 1e9, "1000000000"]]);
  for (const code of ["\"open", "[", "[h", "0;0;0;0;0;0", "\\", "_", "*", "E+", "0E+", "%%", "0,,,,,,,,", ".", ";;;", "[$", "0.0.0", "AM/PM", "@@", "[<]0;0"]) for (const value of [0, -1.5, 45306.5, 1e300, 1e-300, "text"]) assert.equal(typeof (cells([[code, value]])[0]?.text ?? ""), "string", code);
});

test("XV5: numbers stay on the right, dates and text on the left", () => {
  assert.deepEqual(cells([[10, 0.5], [ACCOUNT, 5], [0, 1e20], [14, 45306], [0, "5"]]).map((c) => c.align), ["right", "right", "right", undefined, undefined]);
});

// ---- Over generated values
const rnd = (seed) => { const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)]; return { r, int, pick, some: (n, f) => Array.from({ length: n }, (_, i) => f(i)) }; };
// n / 10^k with `places` decimals, half up, by whole numbers only.
const exact = (n, k, places, group) => {
  let v = BigInt(Math.abs(n)) * 10n ** BigInt(places); const cut = 10n ** BigInt(k);
  const s = String((v + cut / 2n) / cut).padStart(places + 1, "0"), whole = s.slice(0, s.length - places);
  return (group ? whole.replace(/\B(?=(\d{3})+$)/g, ",") : whole) + (places ? `.${s.slice(-places)}` : "");
};

test("XV6: any number shows with the decimals, the thousands, the sign, the percent and the currency its format asks for, and without one as it was typed", () => {
  for (let seed = 1; seed <= 25; seed++) {
    const g = rnd(seed), list = g.some(60, () => {
      const k = g.int(5), n = (g.int(2) ? 1 : -1) * g.int(g.pick([100, 1e5, 1e9])), places = g.int(5), zeros = places ? `.${"0".repeat(places)}` : "", group = g.int(2), whole = group ? "#,##0" : "0", neg = n < 0 ? "-" : "";
      // As a computed sheet holds it: 0.1 + 0.2.
      const value = g.int(3) ? n / 10 ** k : (n / 10 ** k / 3) * 3, text = exact(n, k, places, group);
      return g.pick([
        () => [`${whole}${zeros}`, value, neg + text],
        () => [`${whole}${zeros}%`, value, `${neg}${exact(n * 100, k, places, group)}%`],
        () => { const money = g.pick(["¥", "€", "US$ "]); return [`"${money}"${whole}${zeros}`, value, `${neg}${money}${text}`]; },
        () => { const money = g.pick(["£", "¥", "kr"]); return [`[$${money}-409]${whole}${zeros};\\([$${money}-409]${whole}${zeros}\\)`, value, neg ? `(${money}${text})` : money + text]; },
        () => (Math.abs(n) < 1e5 ? [0, value, String(n / 10 ** k)] : [0, n, String(n)]),
      ])();
    });
    const got = cells(list);
    list.forEach(([format, value, want], i) => assert.equal((got[i]?.text ?? "").trim(), want, `seed ${seed}, row ${i + 1}: ${value} as ${format}`));
  }
});

test("XV7: any moment shows as its date, time or elapsed time, to the thousandth of a second, in both date systems", () => {
  for (let seed = 1; seed <= 25; seed++) {
    const g = rnd(seed), date1904 = seed % 2 === 0, zero = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30), two = (n) => String(n).padStart(2, "0");
    const list = g.some(60, () => {
      const day = 61 + g.int(80000), second = g.int(86400), ms = g.pick([0, 0, g.int(1000)]), value = day + (second * 1000 + ms) / 86400000;
      const iso = new Date(zero + day * 86400000 + second * 1000 + ms).toISOString(), [ymd, hms] = [iso.slice(0, 10), iso.slice(11, 19)], h = Math.floor(second / 3600), min = two(Math.floor(second / 60) % 60);
      return g.pick([
        () => ["yyyy-mm-dd hh:mm:ss.000", value, `${ymd} ${iso.slice(11, 23)}`], () => ["yyyy-mm-dd", value, ymd], () => [14, day, ymd], () => [20, (second + 0.01) / 86400, `${h}:${min}`], () => [21, second / 86400, `${h}:${hms.slice(3)}`],
        () => ["[h]:mm:ss", day % 50 + second / 86400, `${(day % 50) * 24 + h}:${hms.slice(3)}`], () => ['yyyy"年"m"月"d"日"', value, `${+ymd.slice(0, 4)}年${+ymd.slice(5, 7)}月${+ymd.slice(8)}日`], () => ["h:mm AM/PM", second / 86400 + 1e-7, `${h % 12 || 12}:${min} ${h < 12 ? "AM" : "PM"}`],
      ])();
    });
    const got = cells(list, { date1904 });
    list.forEach(([format, value, want], i) => assert.equal(got[i]?.text, want, `seed ${seed}, row ${i + 1}, ${date1904 ? 1904 : 1900}: ${value} as ${format}`));
  }
});

test("XV8: no format, however damaged, keeps a sheet from opening", () => {
  const BIT = ['"', "\\", "[", "]", "[h", "[$", "[<", "[>=1]", ";", "0", "#", "?", ",", ".", "%", "/", "E+", "E-", "*", "_", "@", "m", "s", "h", "yyyy", "General", "AM/PM", "A/", "中", " ", "00", "[DBNum1]", "g", "\u{1f600}"];
  for (let seed = 1; seed <= 150; seed++) {
    const g = rnd(seed), list = g.some(6, () => [g.some(1 + g.int(9), () => g.pick(BIT)).join(""), g.pick([0, -1.5, 45306.5, 1e300, -1e-300, 2958465.99, "text"]), null]);
    let got; assert.doesNotThrow(() => { got = cells(list); }, `seed ${seed}: ${JSON.stringify(list)}`);
    for (const c of got) assert.equal(typeof (c?.text ?? ""), "string", `seed ${seed}`);
  }
});

test("XV9: a sheet of an old workbook opens with any character written as a number, also one that does not exist", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const g = rnd(seed), list = g.some(8, () => { const n = g.pick([g.int(0xd800), 0x10000 + g.int(0x10000), 0x110000 + g.int(1e9), Number.MAX_SAFE_INTEGER]), raw = g.int(2) ? `&#${n};` : `&#x${n.toString(16)};`; return [raw, n > 0x10ffff ? raw : String.fromCodePoint(n)]; });
    const page = (f) => f(list.map((e) => e[0]).join("a")), want = list.map((e) => e[1]).join("a").trim();
    let got; assert.doesNotThrow(() => { got = sheetsFromHtml(page((t) => `<h1><em>${t}</em></h1><table><tr><td>${t}</td></tr></table>`)); }, `seed ${seed}`);
    assert.deepEqual([got[0].name, got[0].rows[0][0]?.text ?? ""], [want || "Sheet1", want], `seed ${seed}`);
  }
});

test("XV10: a part of a document that would fill the memory is refused, and one that fits is read whole", () => {
  // One MiB of letters, packed so that any number of them make one stream.
  const mb = zlib.deflateRawSync(Buffer.alloc(1 << 20, 65), { finishFlush: zlib.constants.Z_FULL_FLUSH }), end = zlib.deflateRawSync(Buffer.from("end"));
  const pack = (n) => {
    const data = Buffer.concat([...Array(n).fill(mb), end]), z = zip({ x: "" }), at = z.indexOf(Buffer.from([0x50, 0x4b, 1, 2])), out = Buffer.concat([z.subarray(0, at), data, z.subarray(at)]), dir = at + data.length;
    out.writeUInt16LE(8, 8); out.writeUInt16LE(8, dir + 10); out.writeUInt32LE(data.length, dir + 20); out.writeUInt32LE(dir, out.length - 6);
    return out;
  };
  const most = MAX_ENTRY_BYTES / (1 << 20);
  for (let seed = 1; seed <= 8; seed++) {
    const g = rnd(seed), n = seed % 2 ? 1 + g.int(most - 1) : most + g.int(100), buf = pack(n), read = () => extractEntry(buf, readZipIndex(buf), "x");
    if (n < most) assert.equal(read().length, n * (1 << 20) + 3, `seed ${seed}: ${n} MiB`);
    else assert.throws(read, `seed ${seed}: ${buf.length} bytes that hold ${n} MiB`);
  }
});

test("XV11: every column has the name Excel gives it, and what names no column counts as the first", () => {
  for (let n = 0, name = "A"; n < 16384; n++) {
    assert.deepEqual([columnName(n), colIndex(`${name}7`)], [name, n]);
    const at = name.search(/Z*$/), z = name.length - at;
    name = at ? name.slice(0, at - 1) + String.fromCharCode(name.charCodeAt(at - 1) + 1) + "A".repeat(z) : "A".repeat(z + 1);
  }
  for (let seed = 1; seed <= 200; seed++) {
    const bad = rnd(seed).pick([null, undefined, seed, {}, "", "7", `$${seed}`]);
    assert.equal(colIndex(bad), 0, `seed ${seed}: ${JSON.stringify(bad)}`);
  }
});
