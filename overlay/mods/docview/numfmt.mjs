// What Excel shows for a number and its number format (ECMA-376 part 1, 18.8.30 and 18.8.31), in English month names.
// Not done, the plain value is shown instead: fractions (# ?/?), [DBNum] Chinese numerals, Japanese eras and Buddhist years.
// Not shown: colours, and `*` that fills a cell with a character.
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ACCOUNT = (sign, digits, zero) => `_(${sign}* ${digits}_);_(${sign}* \\(${digits}\\);_(${sign}* "-"${zero}_);_(@_)`;
const YM = 'yyyy"年"m"月"', MD = 'm"月"d"日"', HM = 'h"时"mm"分"', APM = '上午/下午h"时"mm"分"';
// The formats a file names by number only. 14 and 22 follow the computer's own date style: here always year first.
// 27 to 58 depend on the language of Excel: these are the Chinese ones.
const BUILT_IN = {
  0: "General", 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 5: '"$"#,##0_);\\("$"#,##0\\)', 6: '"$"#,##0_);\\("$"#,##0\\)', 7: '"$"#,##0.00_);\\("$"#,##0.00\\)', 8: '"$"#,##0.00_);\\("$"#,##0.00\\)',
  9: "0%", 10: "0.00%", 11: "0.00E+00", 14: "yyyy-mm-dd", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss", 22: "yyyy-mm-dd hh:mm",
  27: YM, 28: MD, 29: MD, 30: "m-d-yy", 31: `${YM}d"日"`, 32: HM, 33: `${HM}ss"秒"`, 34: APM, 35: `${APM}ss"秒"`, 36: YM,
  37: "#,##0_);\\(#,##0\\)", 38: "#,##0_);\\(#,##0\\)", 39: "#,##0.00_);\\(#,##0.00\\)", 40: "#,##0.00_);\\(#,##0.00\\)",
  41: ACCOUNT("", "#,##0", ""), 42: ACCOUNT('"$"', "#,##0", ""), 43: ACCOUNT("", "#,##0.00", "??"), 44: ACCOUNT('"$"', "#,##0.00", "??"),
  45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss.0", 48: "##0.0E+0", 49: "@", 50: YM, 51: MD, 52: YM, 53: MD, 54: MD, 55: APM, 56: `${APM}ss"秒"`, 57: YM, 58: MD,
};

// One piece of a format code: text in quotes or after \, _x (a space as wide as x), *x, [..], General, AM/PM, .000 of a second, a run of date letters, E+, or one character.
const PIECE = /"([^"]*)(?:"|$)|\\([\s\S]?)|_([\s\S]?)|\*[\s\S]?|\[([^\]]*)(?:\]|$)|(General)|(AM\/PM|A\/P|上午\/下午)|(yyyy|yy|y|mmmmm|mmmm|mmm|mm|m|dddd|ddd|dd|d|hh|h|ss|s|aaaa|aaa)|(E[+-])|([\s\S])/giu;
const compiled = new Map();

// { date, days, test, items } for each part between `;`. `test` tells when a part with [<100] applies.
function compile(code) {
  const parts = [{ items: [] }];
  for (const [, quoted, escaped, space, bracket, general, half, letters, exp, ch] of code.matchAll(PIECE)) {
    const part = parts.at(-1), last = part.items.at(-1);
    const text = quoted ?? escaped ?? (space === undefined ? undefined : " ");
    if (text !== undefined) part.items.push({ text });
    else if (bracket !== undefined) {
      const cond = /^(<=|>=|<>|<|>|=)\s*(-?[\d.]+)$/.exec(bracket), money = /^\$([^-]*)/.exec(bracket);
      if (cond) part.test = { op: cond[1], n: Number(cond[2]) };
      else if (money) part.items.push({ text: money[1] });
      else if (/^(h+|m+|s+)$/i.test(bracket)) { part.items.push({ elapsed: bracket[0].toLowerCase(), size: bracket.length }); part.date = true; }
      else if (/^DBNum/i.test(bracket)) part.unknown = true;
    } else if (general) part.items.push({ general: true });
    else if (half) { part.items.push({ half }); part.date = part.twelve = true; }
    else if (letters) { part.items.push({ date: letters.toLowerCase() }); part.date = true; }
    else if (exp) part.items.push({ exp: exp[1] });
    else if (ch === undefined) continue; // *x
    else if (ch === ";") parts.push({ items: [] });
    else if (ch === "@") part.items.push({ value: true });
    else if (/[0#?.,%]/.test(ch)) {
      if (last?.digits) last.digits += ch; else part.items.push({ digits: ch });
    } else if (ch === "/" && last?.digits && !part.date) part.unknown = true;
    else if (/[bge]/i.test(ch)) part.unknown = part.date = true;
    else part.items.push({ text: ch });
  }
  for (const part of parts) if (part.date) dateItems(part); else numberItems(part);
  return parts;
}

// In a date, m next to hours or seconds is minutes, and zeros after a dot are parts of a second.
function dateItems(part) {
  const { items } = part, time = items.filter((i) => i.date || i.elapsed);
  time.forEach((item, i) => {
    if ((item.date === "m" || item.date === "mm") && (/^h/.test(time[i - 1]?.date ?? time[i - 1]?.elapsed ?? "") || /^s/.test(time[i + 1]?.date ?? time[i + 1]?.elapsed ?? ""))) item.date = item.date.replace(/m/g, "n");
  });
  part.places = 0;
  for (const item of items) if (item.digits) {
    const second = /^\.(0+)$/.exec(item.digits);
    if (second) { item.fraction = second[1].length; part.places = Math.min(3, Math.max(part.places, item.fraction)); }
    else item.text = item.digits;
    delete item.digits;
  }
}

// In a number: the text before the first placeholder, the whole part, the decimals and the text after them.
// `before` alone means there are no placeholders.
function numberItems(part) {
  const { items } = part, isSlot = (i) => i.digits && /[0#?.]/.test(i.digits), from = items.findIndex(isSlot);
  if (from < 0) { part.before = items; return; }
  const expAt = items.findIndex((i, n) => i.exp && n > from), end = expAt < 0 ? items.findLastIndex(isSlot) + 1 : expAt;
  Object.assign(part, { before: items.slice(0, from), whole: [], rest: [], after: items.slice(end), shift: 0, group: false, dot: false });
  for (const item of items) part.shift += 2 * (item.digits?.match(/%/g)?.length ?? 0);
  for (const item of items.slice(from, end)) for (const [n, ch] of item.digits ? [...item.digits].entries() : [[0, null]]) {
    const side = part.dot ? part.rest : part.whole;
    if (ch === null) side.push(item);
    else if (ch === ".") part.dot = true;
    else if (ch === "%") side.push({ text: "%" });
    else if (ch !== ",") side.push({ digits: ch });
    else if (!part.dot && /[0#?]/.test(item.digits.slice(n))) part.group = true;
    else part.shift -= 3;
  }
  part.rest.length = Math.min(part.rest.length, 30);
  if (expAt < 0) return;
  const size = items[expAt + 1]?.digits?.replace(/[^0#?]/g, "").length ?? 1;
  part.exp = { sign: items[expAt].exp === "+" ? "+" : "", size, step: part.whole.filter((i) => i.digits).length || 1 };
  part.after = items.slice(expAt + 2);
}

// `v` (0 or more) times 10^shift with `places` decimals, half up, from the 15 digits Excel keeps: [before the dot, after it].
function round(v, places, shift = 0) {
  const [digits, exp] = v.toExponential(14).split("e"), by = Number(exp) - 14 + shift + places;
  let n = BigInt(digits.replace(".", ""));
  if (by >= 0) n *= 10n ** BigInt(by);
  else { const cut = 10n ** BigInt(-by); n = (n + cut / 2n) / cut; }
  const s = n.toString().padStart(places + 1, "0");
  return [s.slice(0, s.length - places), s.slice(s.length - places)];
}

// A number without a format: at most 11 characters.
function general(v) {
  if (!v) return "0";
  const a = Math.abs(v), sign = v < 0 ? "-" : "", short = (s) => (s.includes(".") ? s.replace(/\.?0+$/, "") : s), size = Math.floor(Math.log10(a));
  if (size >= -9 && size <= 10) {
    const s = short(round(a, Math.max(0, size < 0 ? 9 : 9 - size)).join(".").replace(/\.$/, ""));
    if (size >= -4 || Number(s) === Number(a.toPrecision(15))) return sign + s;
  }
  const [m, e] = a.toExponential(5).split("e");
  return `${sign}${short(m)}E${e[0]}${e.slice(1).padStart(2, "0")}`;
}

// Puts the digits of `s` into the placeholders of `items`, from the right for whole numbers, and the text between them where it is.
function fill(items, s, group) {
  let out = "", left = items.filter((i) => i.digits).length, at = s.length, placed = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const { digits: slot, text = "" } = items[i];
    if (!slot) { out = text + out; continue; }
    left--;
    do {
      const digit = at > 0 ? s[--at] : slot === "0" ? "0" : "";
      if (digit) out = digit + (group && placed && placed % 3 === 0 ? "," : "") + out;
      else if (slot === "?") out = ` ${out}`;
      if (digit) placed++;
    } while (!left && at > 0);
  }
  return out;
}

// `items` without placeholders, for a number that shows as `v`.
const plain = (items, v) => items.map((i) => i.text ?? i.digits?.replace(/,/g, "") ?? (i.general || i.value ? general(v) : "")).join("");

function number(v, { before, whole, rest, after, shift, group, dot, exp }, sign) {
  if (!whole) return sign + plain(before, v);
  const places = rest.filter((i) => i.digits).length;
  let by = shift, tail = plain(after, v);
  if (exp) {
    let e = v ? Math.floor(Number(v.toExponential(14).split("e")[1]) / exp.step) * exp.step : 0;
    if (round(v, places, -e)[0].length > exp.step) e += exp.step;
    by = -e;
    tail = `E${e < 0 ? "-" : exp.sign}${String(Math.abs(e)).padStart(exp.size, "0")}${tail}`;
  }
  const [a, b] = round(v, places, by), last = b.replace(/0+$/, "").length;
  let n = 0;
  // A zero at the end shows for 0, not for #, and keeps its place for ?.
  const decimals = rest.map((i) => { if (!i.digits) return i.text ?? ""; const d = b[n++]; return n <= last || i.digits === "0" ? d : i.digits === "?" ? " " : ""; });
  // The minus comes before the currency too: -$5.
  return sign + plain(before, v).trimStart() + fill(whole, a === "0" ? "" : a, group) + (dot ? "." : "") + decimals.join("") + tail;
}

function date(v, part, is1904) {
  const pad = (n, size) => String(n).padStart(size, "0"), unit = 10 ** part.places;
  // Time is cut, not rounded, except for the last part of a second that is shown.
  const ticks = Math.round(Number((v * 86400).toPrecision(15)) * unit), seconds = Math.floor(ticks / unit), day = Math.floor(seconds / 86400), s = seconds % 60, h = Math.floor(seconds / 3600) % 24, n = Math.floor(seconds / 60) % 60;
  let y, m, d, week;
  if (!is1904 && (day === 0 || day === 60)) [y, m, d, week] = day ? [1900, 2, 29, 3] : [1900, 1, 0, 6];
  else {
    const at = new Date((is1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, day < 60 ? 31 : 30)) + day * 86400000);
    [y, m, d, week] = [at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate(), is1904 ? at.getUTCDay() : (day + 6) % 7];
  }
  const hour = part.twelve ? h % 12 || 12 : h;
  const show = {
    yyyy: y, yy: pad(y % 100, 2), y: pad(y % 100, 2), m, mm: pad(m, 2), mmm: MONTHS[m - 1].slice(0, 3), mmmm: MONTHS[m - 1], mmmmm: MONTHS[m - 1][0],
    d, dd: pad(d, 2), ddd: DAYS[week].slice(0, 3), dddd: DAYS[week], aaa: "日一二三四五六"[week], aaaa: `星期${"日一二三四五六"[week]}`,
    h: hour, hh: pad(hour, 2), n, nn: pad(n, 2), s, ss: pad(s, 2),
  };
  return part.items.map((i) => i.text ?? (i.date ? show[i.date]
    : i.elapsed ? pad(Math.floor(seconds / { h: 3600, m: 60, s: 1 }[i.elapsed]), i.size)
    : i.fraction ? `.${pad(ticks % unit, part.places).padEnd(i.fraction, "0").slice(0, i.fraction)}`
    : i.half ? i.half.split("/")[h < 12 ? 0 : 1] : "")).join("");
}

const holds = ({ op, n }, v) => (op === "<" ? v < n : op === "<=" ? v <= n : op === ">" ? v > n : op === ">=" ? v >= n : op === "=" ? v === n : v !== n);
// Whether a part can hold negative numbers only: its own text then says so, and no minus is put before the number.
const negativeOnly = ({ op, n }) => (op === "<" ? n <= 0 : (op === "<=" || op === "=") && n < 0);

// `format` is a format code, or the number of a built-in one. A string value is the text of a cell.
export function formatCell(value, format, is1904 = false) {
  const code = typeof format === "number" ? BUILT_IN[format] ?? "General" : format;
  if (!compiled.has(code)) compiled.set(code, compile(code));
  const parts = compiled.get(code);
  if (typeof value === "string") {
    const part = parts[3] ?? (parts.at(-1).items.some((i) => i.value) ? parts.at(-1) : null);
    return part ? part.items.map((i) => i.text ?? (i.value || i.general ? value : "")).join("") : value;
  }
  // Without conditions the parts are for positive, negative, zero and text.
  const tests = parts.slice(0, 3).map((part, i, all) => part.test ?? (i === all.length - 1 ? null : i === 0 ? { op: all.length > 2 ? ">" : ">=", n: 0 } : { op: "<", n: 0 }));
  const at = tests.findIndex((test) => !test || holds(test, value)), part = parts[Math.max(0, at)], used = tests[Math.max(0, at)];
  const own = (used && negativeOnly(used)) || (!used && at === 1 && !parts[0].test);
  if (part.date) {
    const elapsed = part.items.some((i) => i.elapsed);
    if ((value < 0 && !elapsed) || Math.abs(value) >= 2958466) return general(value);
    if (part.unknown) return date(value, compile(value % 1 ? BUILT_IN[22] : BUILT_IN[14])[0], is1904);
    return (value < 0 ? "-" : "") + date(Math.abs(value), part, is1904).trim();
  }
  if (part.unknown) return general(value);
  return number(Math.abs(value), part, value < 0 && !own ? "-" : "").trim();
}
export const isDateFormat = (format) => {
  const code = typeof format === "number" ? BUILT_IN[format] ?? "General" : format;
  if (!compiled.has(code)) compiled.set(code, compile(code));
  return Boolean(compiled.get(code)[0].date);
};
