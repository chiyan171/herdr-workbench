// A document preview shows what is in the file now: the real editor pane and the real docview daemon on real files.
// The box is this machine through a fake `hc` that cuts output at 8 MB and still exits 0, as the real one does.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { mulberry32 } from "./fuzz-rng.mjs";

const rnd = (seed) => { const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)]; return { r, int, pick, some: (n, f) => Array.from({ length: n }, (_, i) => f(i)) }; };
const posix = { skip: process.platform === "win32" && "POSIX fake hc" };
const mods = new URL("../overlay/mods/", import.meta.url);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "docs-now-")));
const root = `${tmp}/app/data/docview`, hc = `${tmp}/home/.local/bin/hc`, down = `${tmp}/line-is-down`;
const W = globalThis.__docsNow = { app: `${tmp}/app`, home: `${tmp}/home`, window: { active: false, visible: true, platform: "macos" }, front: "t2", shared: {} };

W.el = new Proxy(() => W.el, {
  get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : k === "when" ? (yes, then) => (yes ? then(W.el) : W.el) : W.el),
  apply: () => W.el,
});
W.Text = class { static new() { return new W.Text(); } on() { return this; } value() { return ""; } selected_range() { return { start: 0, end: 0 }; } set_selected_range() {} focus() {} release() {} set_tab_size() {} set_soft_wrap() {} };
// No real `hc` can be reached from here: the fake one is first everywhere the mods look.
const env = { ...process.env, HOME: W.home, USERPROFILE: W.home, HERDR_HC_BIN: hc, PATH: `${path.dirname(hc)}${path.delimiter}${process.env.PATH}` };
W.exec = (cmd, args, { on } = {}) => new Promise((done) => execFile(on ? hc : cmd, on ? ["exec", "--on", on, "--", cmd, ...args] : args, { env }, (e, stdout, stderr) => done({ code: e ? (typeof e.code === "number" ? e.code : 127) : 0, stdout, stderr })));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const cx = {
  notify() {}, focus_handle: () => W.el, sleep: (ms) => new Promise((done) => { setTimeout(done, ms).unref(); }),
  timer: { every: () => W.el, after: (_ms, fn) => { setTimeout(() => fn(cx), 0); return W.el; } },
  spawn: (fn) => { Promise.resolve().then(() => fn(cx)); },
};
const head = "const W = globalThis.__docsNow, no = () => null, none = () => [], el = W.el;";
const kit = `${head}
  export class View {}
  export { el as div, el as svg, el as image, el as v_flex, el as h_flex, el as v_virtual_list, el as PathBuilder, el as Input, el as Textarea, el as Editor,
    el as TextView, el as Checkbox, el as Scrollbar, el as VirtualListScrollHandle, el as ScrollHandle };
  export const InputState = W.Text, TextareaState = W.Text, EditorState = W.Text;`;
const herdr = `${head}
  export const props = () => ({ workspace: "s1" }), exec = (...a) => W.exec(...a), run = no, shared = (k) => W.shared[k] ?? null, setShared = (k, v) => { W.shared[k] = v; };
  export const spaces = () => [{ id: "s1", active: true, folder: "/w", tabs: ["t1", "t2"].map((id) => ({ id, name: id === "t2" ? "Files" : "zsh", active: id === W.front })) }];
  export const panes = () => [{ pane: "p1", tab: "t1", terminal: "x1", cwd: "/w" }, { pane: "p2", tab: "t2", mod: "file-editor" }], focused = () => ({ space: "s1", tab: W.front });
  export const layout = () => ({}), settings = layout, keys = none, terminals = none, machines = none, theme = () => new Proxy({}, { get: () => "#808080" });
  export const checking = () => false, home = () => W.home, appHome = () => W.app, window = () => W.window;
  export const readTextFile = no, writeTextFile = no, nextCommand = () => new Promise(() => {}), watchFolder = nextCommand, openOverlay = no, closeOverlay = no, notify = no, hc = no;`;
// Herdr's writeFile takes 8 MiB at most.
const files = `export * from "node:fs/promises"; import * as fsp from "node:fs/promises";
  export const writeFile = async (path, data, how) => { if (Buffer.byteLength(data) > 8388608) throw new Error("over the 8388608-byte fs.writeFile limit"); return fsp.writeFile(path, data, how); };`;
const url = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({ resolve: (spec, ctx, next) => (spec === "gpui-kit" || spec === "gpui-base" ? url(kit) : spec === "herdr" ? url(herdr) : spec === "fs/promises" ? url(files) : next(spec, ctx)) });
globalThis.localStorage = { length: 0, key: () => null, getItem: () => null, setItem() {}, removeItem() {} };
const { default: FileEditor } = await import(new URL("file-editor/main.js", mods).href);
const previews = await import(new URL("file-editor/preview.js", mods).href);

let daemon;
before(async () => {
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.dirname(hc), { recursive: true });
  fs.writeFileSync(`${tmp}/calls`, "");
  fs.symlinkSync(fileURLToPath(mods), `${tmp}/app/mods`, "junction");
  fs.writeFileSync(hc, `#!/bin/sh
echo x >> "${tmp}/calls"
[ -e "${down}" ] && { echo "lost the line" >&2; exit 5; }
while [ "$1" != "--" ]; do shift; done; shift
"$@" | head -c 8388608
`, { mode: 0o755 });
  daemon = spawn(process.execPath, [fileURLToPath(new URL("docview/docview-daemon.mjs", mods)), `${root}/daemon.json`, root], { stdio: "ignore", env: { ...env, DOCVIEW_NO_NATIVE: "1" } });
  for (let i = 0; i < 200 && !fs.existsSync(`${root}/daemon.json`); i++) await sleep(50);
});
after(() => { daemon.kill("SIGKILL"); fs.rmSync(tmp, { recursive: true, force: true }); });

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
// A workbook: { sheet name: text of its cell A1 }.
const book = (sheets) => zip({
  "xl/workbook.xml": `<workbook xmlns:r="r"><sheets>${Object.keys(sheets).map((name, i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships>${Object.keys(sheets).map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
  ...Object.fromEntries(Object.values(sheets).map((text, i) => [`xl/worksheets/sheet${i + 1}.xml`, `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${text}</t></is></c></row></sheetData></worksheet>`])),
});

const panes = [];
afterEach(() => { for (const e of panes.splice(0)) e.close(); });
async function open(file, on = null) {
  W.front = "t2"; W.window.visible = true;
  const e = new FileEditor();
  panes.push(e);
  e.init({}, cx); e.render(cx);
  e.load({ path: file, on }, cx);
  return { e, d: e.doc() };
}
const shown = (d) => { const p = d.dv?.preview; return p?.state === "error" ? p.message : p?.loaded?.[p.sheet]?.rows[0][0].text; };
// Ticks as Herdr does, four times as fast, until the pane shows `want`.
async function until(e, want, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) { e.poll(cx); if (want instanceof RegExp ? want.test(shown(e.doc()) ?? "") : shown(e.doc()) === want) return; }
  assert.fail(`the preview shows ${JSON.stringify(shown(e.doc()))}, not ${want}`);
}

const ask = async (ep, body, at = root) => {
  const { port, token } = JSON.parse(fs.readFileSync(`${at}/daemon.json`, "utf8"));
  const r = await fetch(`http://127.0.0.1:${port}${ep}`, { method: "POST", headers: { "Content-Type": "application/json", "x-docview-token": token }, body: JSON.stringify(body) });
  return { ok: r.ok, ...(await r.json()) };
};
const calls = () => fs.readFileSync(`${tmp}/calls`, "utf8").split("\n").length - 1;

for (const on of [null, "box"]) {
  const where = on ? "over SSH" : "here";
  test(`DN1: a document changed, deleted and put back ${where} shows as it is now, on the same sheet and scroll`, on ? posix : {}, async () => {
    const file = `${tmp}/${on ?? "here"}.xlsx`;
    fs.writeFileSync(file, book({ One: "one", Two: "two" }));
    const { e, d } = await open(file, on);
    await until(e, "one");
    e.selectDocViewSheet(d, 1, cx);
    await until(e, "two");
    let tops = 0;
    d.dv.sheet.top = () => { tops++; };

    fs.writeFileSync(file, book({ One: "one", Two: "two, new" }));
    await until(e, "two, new");
    fs.writeFileSync(`${file}.tmp`, book({ Zero: "zero", One: "one", Two: "two, saved by a rename" }));
    fs.renameSync(`${file}.tmp`, file);
    await until(e, "two, saved by a rename");
    assert.equal(d.docSheet, 2, "the sheet is found by its name");
    fs.writeFileSync(file, book({ Zero: "zero", One: "one", Two: "two, again" }));
    tops = 0;
    await until(e, "two, again");
    assert.equal(tops, 0, "the place in the sheet stays");

    fs.rmSync(file);
    await until(e, /已被删除/);
    fs.writeFileSync(file, book({ Zero: "zero", One: "one", Two: "back" }));
    await until(e, "back");
  });
}

test("DN2: a preview nobody can see does not look at its file, and one that is seen again does", async () => {
  const file = `${tmp}/hidden.xlsx`;
  fs.writeFileSync(file, book({ One: "old" }));
  const { e } = await open(file);
  await until(e, "old");
  for (const hide of [() => { W.window.visible = false; }, () => { W.front = "t1"; }]) {
    const was = shown(e.doc());
    while (e.doc().dv.checking) await sleep(20);
    hide();
    fs.writeFileSync(file, book({ One: `${was}, more` }));
    await assert.rejects(until(e, `${was}, more`, 1500), /the preview shows/);
    W.window.visible = true; W.front = "t2";
    await until(e, `${was}, more`);
  }
});

test("DN3: a lost line keeps what is shown, and the change shows when it is back", posix, async () => {
  const file = `${tmp}/line.xlsx`;
  fs.writeFileSync(file, book({ One: "old" }));
  const { e, d } = await open(file, "box");
  await until(e, "old");
  while (d.dv.checking) await sleep(20);
  fs.writeFileSync(down, "");
  fs.writeFileSync(file, book({ One: "new" }));
  await assert.rejects(until(e, "new", 2000), /the preview shows "old"/);
  fs.rmSync(down);
  await until(e, "new", 12000);
});

test("DN4: a file away for the moment of a save does not flash an error, and one that is really broken says so", async () => {
  const file = `${tmp}/away.xlsx`, broken = `${tmp}/broken.pdf`;
  fs.writeFileSync(file, book({ One: "whole" }));
  const { e, d } = await open(file);
  await until(e, "whole");
  while (d.dv.checking) await sleep(20);
  fs.rmSync(file);
  for (let i = 0; i < 100 && !d.dv.bad; i++) { e.poll(cx); await sleep(20); }
  assert.ok(d.dv.bad, "the pane looked at the file");
  assert.equal(shown(d), "whole");
  fs.writeFileSync(file, book({ One: "next" }));
  await until(e, "next");

  fs.writeFileSync(broken, "not a PDF");
  e.load({ path: broken, on: null }, cx);
  await until(e, /./);
  assert.equal(e.doc().dv.preview.state, "error");
});

// `hc exec` cuts at 8 MB and says nothing, so what does not fit in one call comes in checked pieces.
test("DN5: a document over 8 MB on the box opens whole, and one that fits a call still costs one call", posix, async () => {
  const noise = randomBytes(9e6), line = "一行,1234567890,some text\n", limit = 8 * 1024 * 1024;
  const files = {
    "noise.docx": [noise, false], "noise -rf $(x) 'a'.pdf": [noise, false], "text.csv": [Buffer.from(line.repeat(4e5)), true],
    "small.csv": [Buffer.from(line), true], "at the limit.docx": [Buffer.concat([noise], limit), false], "just under.pdf": [noise.subarray(0, 8e6), true],
  };
  for (const [name, [bytes, one]] of Object.entries(files)) {
    const file = `${tmp}/${name}`;
    fs.writeFileSync(file, bytes);
    const from = calls(), got = await ask("/fetch", { path: file, on: "box", fresh: true });
    assert.ok(got.ok, `${name}: ${got.error}`);
    assert.ok(fs.readFileSync(got.local).equals(bytes), `${name} arrives whole`);
    assert.equal(calls() - from === 1, one, `${name}: ${calls() - from} calls`);
    const again = calls();
    assert.equal((await ask("/fetch", { path: file, on: "box", fresh: true })).local, got.local);
    assert.equal(calls() - again, 1, `${name}: not sent again when it did not change`);
  }
  assert.deepEqual(fs.readdirSync(`${root}/cache`).filter((f) => f.includes(".tmp.")), [], "no temp files stay");
});

test("DN6: a big document whose line is lost says so and leaves nothing half", posix, async () => {
  const file = `${tmp}/lost.docx`, have = fs.readdirSync(`${root}/cache`).length;
  fs.writeFileSync(file, randomBytes(9e6));
  let over = false;
  const from = calls(), got = ask("/fetch", { path: file, on: "box", fresh: true }).finally(() => { over = true; });
  while (calls() < from + 3 && !over) await sleep(5);
  fs.writeFileSync(down, "");
  const { ok, error } = await got;
  fs.rmSync(down);
  assert.equal(ok, false);
  assert.match(error, /lost the line/);
  assert.equal(fs.readdirSync(`${root}/cache`).length, have);
  const big = `${tmp}/over.pdf`;
  fs.closeSync(fs.openSync(big, "w")); fs.truncateSync(big, 300e6 + 1);
  assert.match((await ask("/fetch", { path: big, on: "box" })).error, /300 MB/);
});

// A PNG of `side` x `side` with its pixels as they are, so it is about 3 * side * side bytes.
function png(side) {
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]), size = Buffer.alloc(4), sum = Buffer.alloc(4); size.writeUInt32BE(data.length); sum.writeUInt32BE(zlib.crc32(body)); return Buffer.concat([size, body, sum]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(side, 0); head.writeUInt32BE(side, 4); head[8] = 8; head[9] = 2;
  const rows = Buffer.concat(Array.from({ length: side }, () => Buffer.concat([Buffer.of(0), randomBytes(side * 3)])));
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(rows, { level: 0 })), chunk("IEND", Buffer.alloc(0))]);
}

test("DN7: a picture and a text over 8 MB on the box come whole into the editor's own previews", posix, async () => {
  const pic = `${tmp}/big.png`, text = `${tmp}/big.csv`, over = `${tmp}/over.png`, words = "一行,1234567890\n".repeat(6e5);
  fs.writeFileSync(pic, png(1800));
  fs.writeFileSync(text, words);
  assert.ok(fs.statSync(pic).size > 9e6 && fs.statSync(text).size > 9e6);
  const shown = await previews.readMedia(pic, "box", "image", await previews.stamp(pic, "box"), null, 1);
  assert.deepEqual([shown.width, shown.height], [1800, 1800]);
  assert.ok(fs.readFileSync(`${W.app}/${shown.asset}`).equals(fs.readFileSync(pic)));
  const from = calls();
  assert.equal((await previews.readMedia(pic, "box", "image", await previews.stamp(pic, "box"), null, 1)).asset, shown.asset);
  assert.ok(calls() - from <= 1, "it is not sent again");
  assert.ok(await previews.readLargeText(text, "box") === words, "the text is whole");
  assert.equal((await previews.readLargeText(text, "box", 9e6)).length, Buffer.from(words).subarray(0, 9e6).toString().length, "and stops at its limit");

  fs.closeSync(fs.openSync(over, "w")); fs.truncateSync(over, 50 * 1024 * 1024 + 1);
  await assert.rejects(async () => previews.readMedia(over, "box", "image", await previews.stamp(over, "box"), null, 1), /50 MiB preview limit/);
  fs.writeFileSync(down, "");
  try { await assert.rejects(previews.readLargeText(text, "box"), /lost the line/); } finally { fs.rmSync(down); }
});

// Herdr stops a script that runs for about half a second, and a long CSV takes longer than that to read.
test("DN8: a CSV of 11 MB on the box shows its rows, read in slices, and turns its pages", posix, async () => {
  const file = `${tmp}/long.csv`, rows = 4e5;
  fs.writeFileSync(file, `Name,Number\n${Array.from({ length: rows }, (_, i) => `"row, ${i + 1}",${i * 7919}`).join("\n")}\n`);
  const { e } = await open(file, "box"), d = e.doc(), slept = cx.sleep;
  let pauses = 0;
  cx.sleep = (ms) => { if (ms === 0) pauses++; return slept(ms); };
  try {
    const ready = async (page) => { for (const end = Date.now() + 30000; d.csv?.page !== page && Date.now() < end;) await sleep(20); assert.equal(d.csv?.page, page, d.error ?? "still loading"); };
    await ready(0);
    assert.deepEqual([d.csv.rowCount, d.csv.columns, d.csv.rows[1].cells[0].display], [rows + 1, 2, "row, 1"]);
    assert.ok(pauses >= d.csv.text.length / 250000, `${pauses} pauses`);
    e.previewPage(d, 1, cx);
    await ready(1);
    assert.equal(d.csv.rows[0].cells[0].display, "row, 50");
  } finally { cx.sleep = slept; }
});

test("DN9: an RTF shows its accents, its Chinese and its paragraphs", async () => {
  const rtf = async (code) => { const file = `${tmp}/${randomBytes(4).toString("hex")}.rtf`; fs.writeFileSync(file, code, "latin1"); return (await ask("/fast", { path: file })).text.split("\n\n"); };
  const fonts = String.raw`{\fonttbl{\f0\fnil\fcharset0 Arial;}{\f1\fnil\fcharset134 \'cb\'ce\'cc\'e5;}{\f2\fcharset204 Arial;}{\f3\fcharset128 MS Mincho;}}`;
  // Bytes in the code page of their font, or of the file when the font names none.
  assert.deepEqual(await rtf(String.raw`{\rtf1\ansi\ansicpg936\deff0${fonts}\uc1\pard\f1 \'d6\'d0\'ce\'c4\'b1\'ea\'cc\'e2\f0  caf\'e9 na\'efve \'80\par\f2\'cf\'f0\'e8\'e2\'e5\'f2\par\f3\'93\'fa\'96\'7b \'83\\\par{\f0 x}\plain\'e9\par}`), ["中文标题 café naïve €", "Привет", "日本 ソ", "xé"]);
  assert.deepEqual(await rtf(String.raw`{\rtf1\ansi\ansicpg936{\fonttbl{\f0 SimSun;}}\f0\'d6\'d0}`), ["中"]);
  // \u, with as many stand-ins after it as \uc says, in this group only.
  assert.deepEqual(await rtf(String.raw`{\rtf1\ansi${fonts}\f0 {\uc2 \u20013\'d6\'d0\u25991\'ce\'c4}\u-10179?\u-8704?{\uc0\u233}t\'e9 \u20013{x}\par}`), ["中文😀été 中x"]);
  // macOS ends a line with \ and a new line, and keeps the fonts in one group.
  assert.deepEqual(await rtf("{\\rtf1\\ansi\\ansicpg1252{\\fonttbl\\f0\\fcharset0 Helvetica;\\f1\\fcharset134 PingFang;}\n\\f0 First\\\nsecond \\f1\\'b6\\'fe\\\r\n\\\r\nthird, in\n one line\\line fourth}"), ["First", "second 二", "third, in one line", "fourth"]);
  assert.deepEqual(await rtf(String.raw`{\rtf1\trowd a\cell b\cell\row It\rquote s \ldblquote so\rdblquote  \endash  C:\\x \{y\}\par}`), ["a\tb", "It’s “so” – C:\\\\x {y}"]);
  // Nothing in the text is a Markdown mark, and links stay whole.
  assert.deepEqual(await rtf(String.raw`{\rtf1 a*b*c <tag> _x_ 5~10\par\tab # 1\par http://h.test/a_b/~me?a=1&b=2}`), ["a\\*b\\*c \\<tag\\> \\_x\\_ 5\\~10", "\\# 1", "http://h.test/a_b/~me?a=1&b=2"]);
  // Headers and pictures are not text, whatever their bytes are.
  assert.deepEqual(await rtf(String.raw`{\rtf1 Top\par{\pict\bin5 }{}\\}{\headerr Right}{\footer\par Foot}{\field{\*\fldinst HYPERLINK "x"}{\fldrslt link}} end}`), ["Top", "link end"]);
  for (const odd of [String.raw`{\rtf1 a\u-70000 b}`, String.raw`{\rtf1 a\bin-5 b}`, String.raw`{\rtf1\uc-1 a\u20013 b}`, "}}{\\rtf1 a", "{\\rtf1 a\\", "{\\rtf1 a\\'z"]) assert.match((await rtf(odd))[0], /^a/, odd);
});

test("DN10: an RTF of any mix of code pages, stand-ins, line ends and hidden groups shows its text and nothing else", async () => {
  // The letters of each code page and the bytes they are written with.
  const PAGES = [[0, "windows-1252"], [204, "windows-1251"], [238, "windows-1250"], [161, "windows-1253"], [134, "gbk"], [128, "shift_jis"], [136, "big5"], [129, "euc-kr"]].map(([charset, name]) => {
    const list = [], known = new TextDecoder(name, { fatal: true });
    for (let a = 0x80; a < 0x100; a++) for (const bytes of ["windows"].some((w) => name.startsWith(w)) ? [[a]] : Array.from({ length: 0xbf }, (_, i) => [a, 0x40 + i])) try { const c = known.decode(Uint8Array.from(bytes)); if (/^\p{L}$/u.test(c)) list.push([c, bytes]); } catch {}
    return { charset, list };
  });
  const hex = (b) => `\\'${b.toString(16).padStart(2, "0")}`;
  for (let seed = 1; seed <= 60; seed++) {
    const g = rnd(seed), eol = () => g.pick(["", "", "", "\n", "\r\n"]), want = [];
    let code = `{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl${PAGES.map((p, i) => `{\\f${i}\\fnil\\fcharset${p.charset} Font${i};}`).join(eol())}}${eol()}`;
    for (let n = 2 + g.int(6); n; n--) {
      let line = "";
      const run = g.some(1 + g.int(7), () => g.pick([
        () => { const i = g.int(PAGES.length), cs = g.some(1 + g.int(6), () => g.pick(PAGES[i].list)); line += cs.map((c) => c[0]).join(""); return `\\f${i} ${cs.map(([, bytes]) => (bytes.some((b) => b < 0x80) || g.int(3) ? bytes.map(hex).join("") : String.fromCharCode(...bytes))).join("")}${eol()}`; },
        () => { const w = g.pick(["plain", "Words", "x9"]); line += w; return `\\b0 ${w}${eol()}`; },
        () => { const uc = g.int(4), c = g.pick(["中", "é", "😀", "ż", "한"]); line += c; return `{\\uc${uc}${[...Array(c.length).keys()].map((i) => { const u = c.charCodeAt(i); return `\\u${g.int(2) || u < 32768 ? u : u - 65536}${uc ? g.some(uc, () => g.pick([hex(0xd6), "?"])).join("").replace(/^(?=\?)/, "") : " "}`; }).join("")}}`; },
        () => { line += "{x}"; return "\\{x\\}"; },
        () => g.pick(["{\\pict\\pngblip 89504e47}", "{\\*\\generator Riched20 10.0;}", "{\\header Top\\par}", "{\\footer {\\b 7}}", "{\\info{\\author Me}}", `{\\pict\\bin5 }{\\'}}`]),
      ])()).join("");
      if (!line) continue;
      want.push(line); code += run + g.pick(["\\par ", "\\par\n", "\\line ", "\\\n", "\\\r\n", "\\par\\par\\pard "]);
    }
    const file = `${tmp}/r${seed}.rtf`;
    fs.writeFileSync(file, `${code}}`, "latin1");
    assert.deepEqual((await ask("/fast", { path: file })).text.split("\n\n"), want.length ? want : ["(Empty RTF document)"], `seed ${seed}`);
  }
});

test("DN11: a long RTF takes time that grows with its length only", async () => {
  for (let seed = 1; seed <= 3; seed++) {
    const g = rnd(seed), piece = g.some(40, () => g.pick(["\\b ", "\\b0 word ", "\\par\n", "\\'e9", "\\u233?", "{\\i x}"])).join(""), file = `${tmp}/long${seed}.rtf`;
    fs.writeFileSync(file, `{\\rtf1 ${piece.repeat(Math.ceil(4e6 / piece.length))}}`, "latin1");
    const r = await Promise.race([ask("/fast", { path: file }).catch(() => null), sleep(6000)]);
    assert.ok(r, `seed ${seed}: 4 MB take over 6 s`);
    assert.ok(r.text.length > 1000, `seed ${seed}`);
  }
});

test("find in a web page the editor shows opens the page's own find bar", posix, async () => {
  const asked = [], file = `${tmp}/page.html`, dir = `${tmp}/app/data/web-viewer`;
  const v = Number(/DAEMON_VERSION = (\d+)/.exec(fs.readFileSync(new URL("../overlay/mods/web-viewer/native/herdr-webview.swift", import.meta.url), "utf8"))[1]);
  const host = http.createServer(async (req, res) => {
    let body = ""; for await (const part of req) body += part;
    if (req.url === "/action") asked.push(JSON.parse(body));
    res.end(JSON.stringify({ ok: true, exists: true, v }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => host.once("listening", r));
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/daemon.json`, JSON.stringify({ v, port: host.address().port, token: "t" }));
    fs.writeFileSync(file, "<h1>Pear</h1>");
    const { e, d } = await open(file);
    for (let i = 0; i < 80 && !(d.workspaceKind === "native-html"); i++) await sleep(25);
    d.wvTabId ??= "wv_page";
    e.command("find", cx);
    for (let i = 0; i < 80 && !asked.length; i++) await sleep(25);
    assert.deepEqual(asked, [{ tabId: d.wvTabId, action: "find" }]);
  } finally { host.close(); host.closeAllConnections(); }
});

test("DN12: whatever happens to the files, here and on the box, the pane soon shows what is in the one in front, on the sheet it was on", posix, async () => {
  for (let seed = 1; seed <= 3; seed++) {
    const g = rnd(seed), did = [], now = {}, say = () => `seed ${seed}: ${did.join("; ")}`;
    const docs = [["here", null], ["box", "box"], ["here too", null]].map(([n, on]) => ({ file: `${tmp}/walk ${seed} ${n}.xlsx`, on }));
    // What a file holds: its sheets by name, in any order, or nothing when it is gone.
    const write = (d) => { const names = ["Main", ...["A", "B"].filter(() => g.int(2))].sort(() => g.r() - 0.5); now[d.file] = Object.fromEntries(names.map((n) => [n, `${n} ${did.length} ${g.int(1e6)}`])); };
    const save = (d) => { const bytes = book(now[d.file]); if (g.int(2)) { fs.writeFileSync(`${d.file}.tmp`, bytes); fs.renameSync(`${d.file}.tmp`, d.file); return "saved by a rename"; } fs.writeFileSync(d.file, bytes); return "saved"; };
    for (const d of docs) { write(d); save(d); }
    let front = docs[0];
    const { e } = await open(front.file, front.on);
    const wants = () => (now[front.file] ? now[front.file].Main : null);
    const settled = async () => {
      let got;
      for (const end = Date.now() + 6000; Date.now() < end; await sleep(15)) {
        const p = e.doc().dv?.preview; got = p?.state === "error" ? null : shown(e.doc());
        if (p?.state === "ready" && wants() && !String(got).startsWith("Main")) { const at = p.sheets.findIndex((s) => s.name === "Main"); if (at >= 0 && did.length < 2) e.selectDocViewSheet(e.doc(), at, cx); }
        if (p?.state !== "loading" && got === wants()) return;
        e.poll(cx);
      }
      assert.fail(`shows ${JSON.stringify(got)}, not ${JSON.stringify(wants())}, ${say()}`);
    };
    did.push("open"); await settled();
    e.selectDocViewSheet(e.doc(), e.doc().dv.preview.sheets.findIndex((s) => s.name === "Main"), cx);
    for (let step = 0; step < 9; step++) {
      const d = g.pick(docs), was = front, there = now[front.file];
      did.push(g.pick([
        () => { write(d); return `${path.basename(d.file)} ${save(d)}`; },
        () => { write(front); return `the front one ${save(front)}`; },
        () => { now[front.file] = null; fs.rmSync(front.file, { force: true }); return "the front one removed"; },
        () => { front = d; e.load({ path: d.file, on: d.on }, cx); return `to ${path.basename(d.file)}`; },
      ])());
      // A file opened anew, or back after it was gone, may begin at its first sheet: the test goes to Main itself. After a mere change the pane stays on Main.
      if (front !== was || !there) for (const end = Date.now() + 6000; Date.now() < end; await sleep(15)) { e.poll(cx); const p = e.doc().dv?.preview; if (p?.state === "ready" && wants() && p.sheets[p.sheet]?.name !== "Main" && Object.values(now[front.file]).includes(shown(e.doc()))) e.selectDocViewSheet(e.doc(), p.sheets.findIndex((s) => s.name === "Main"), cx); if ((p?.state === "error" ? null : shown(e.doc())) === wants() && p?.state !== "loading") break; }
      await settled();
    }
    panes.splice(panes.indexOf(e), 1); await e.close();
  }
});

test("DN13: a document, a picture and a text of any size come whole from the box, and one that fits a call costs one call", posix, async () => {
  // All is 32 times smaller than it is, so that it is quick: the limit of a call, and what the programs take for it. DN5 to DN8 have the real sizes.
  const limit = 8 * 1024 * 1024 / 32, less = `${tmp}/less`, hc2 = `${less}/.local/bin/hc`, real = W.exec; fs.mkdirSync(path.dirname(hc2), { recursive: true });
  fs.writeFileSync(hc2, fs.readFileSync(hc, "utf8").replace("head -c 8388608", `head -c ${limit}`), { mode: 0o755 });
  fs.writeFileSync(`${less}/small.mjs`, `import { registerHooks } from "node:module";
    registerHooks({ load(url, ctx, next) { const r = next(url, ctx); return /\\/(hc-stream|docview-daemon)\\.mjs$/.test(url) ? { ...r, source: String(r.source).replace("const PIECE = 2 * 1024 * 1024;", "const PIECE = 131072;").replace(/800000(?=[01]\\b)/g, "25000") } : r; } });`);
  const env2 = { ...env, HOME: less, USERPROFILE: less, HERDR_HC_BIN: hc2, PATH: `${path.dirname(hc2)}${path.delimiter}${process.env.PATH}`, NODE_OPTIONS: `--import=${less}/small.mjs`, DOCVIEW_NO_NATIVE: "1" };
  W.exec = (cmd, args, { on } = {}) => new Promise((done) => execFile(on ? hc2 : cmd, on ? ["exec", "--on", on, "--", cmd, ...args] : args, { env: env2 }, (e, stdout, stderr) => done({ code: e ? (typeof e.code === "number" ? e.code : 127) : 0, stdout, stderr })));
  const daemon2 = spawn(process.execPath, [fileURLToPath(new URL("docview/docview-daemon.mjs", mods)), `${less}/daemon.json`, less], { stdio: "ignore", env: env2 });
  try {
    for (let i = 0; i < 200 && !fs.existsSync(`${less}/daemon.json`); i++) await sleep(50);
    for (let seed = 1; seed <= 3; seed++) {
      const g = rnd(seed), size = [g.int(5000), limit + 1 + g.int(3), limit + g.int(1e5)][seed % 3], name = `${tmp}/${g.pick(["a b", "中文", "it's $(x)", "-n"])} ${seed}`;
      const bytes = randomBytes(size), doc = `${name}.${g.pick(["docx", "pdf"])}`; fs.writeFileSync(doc, bytes);
      const from = calls(), got = await ask("/fetch", { path: doc, on: "box", fresh: true }, less);
      assert.ok(got.ok && fs.readFileSync(got.local).equals(bytes), `seed ${seed}, a document of ${size} bytes: ${got.error ?? `${fs.statSync(got.local).size} came`}`);
      if (size < 2.4e5) assert.equal(calls() - from, 1, `seed ${seed}: calls for ${size} bytes`);
      const line = `${g.pick(["一行", "x", "😀"])},${g.int(1e9)}\n`, words = line.repeat(Math.ceil((size + 1) / Buffer.byteLength(line))), text = `${name}.csv`; fs.writeFileSync(text, words);
      const read = await previews.readLargeText(text, "box");
      assert.ok(read === words, `seed ${seed}: ${read.length} of ${words.length} letters came`);
      const side = 1 + Math.floor(Math.sqrt(size / 3)), pic = `${name}.png`; fs.writeFileSync(pic, png(side));
      const media = await previews.readMedia(pic, "box", "image", await previews.stamp(pic, "box"), null, 1);
      assert.deepEqual([media.width, media.height], [side, side], `seed ${seed}`);
    }
  } finally { W.exec = real; daemon2.kill("SIGKILL"); }
});

test("DN20: a picture of a page or a diagram whose size was cut in the writing is made again, and one that is whole is not", posix, async () => {
  const state = `${W.app}/data/file-editor-preview/html-daemon.json`; let made = [], damaged = 0;
  const maker = http.createServer(async (req, res) => {
    let body = ""; for await (const part of req) body += part;
    if (req.url === "/health") return res.end("{}");
    const { outPath, code } = JSON.parse(body), key = outPath ?? code; made.push(key);
    const side = key.length, size = { width: side * 2, height: side + 900, displayWidth: side, displayHeight: side + 450 }, file = outPath ?? `${W.app}/data/file-editor-preview/mermaid-cache/${createHash("sha256").update(`v1\0${0}\0${code}`).digest("hex").slice(0, 32)}.png`;
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "picture");
    if (code) fs.writeFileSync(file.replace(/png$/, "json"), JSON.stringify(size));
    res.end(JSON.stringify({ ok: true, ...(code ? { file } : {}), ...size }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => maker.once("listening", r));
  fs.mkdirSync(path.dirname(state), { recursive: true }); fs.writeFileSync(state, JSON.stringify({ v: 3, host: "127.0.0.1", port: maker.address().port, token: "x" }));
  try {
    for (let seed = 1; seed <= 60; seed++) {
      const g = rnd(seed), page = seed % 2 === 0, file = `${tmp}/page ${seed}.html`; fs.writeFileSync(file, "<p>x".repeat(1 + g.int(50)));
      const show = async () => { const { cached, ...p } = page ? await previews.readTextPreview("html", file, null, "") : await previews.renderMermaidDiagram(`graph TD; a${seed}-->b`); return p; };
      made = []; const first = await show(); assert.equal(made.length, 1, `seed ${seed}`); assert.ok(first.width > 0 && first.height > 0);
      assert.deepEqual(await show(), first, `seed ${seed}`); assert.equal(made.length, 1, `made again for nothing, seed ${seed}`);
      const meta = `${W.app}/${first.asset}`.replace(/\.\w+$/, ".json"), text = fs.readFileSync(meta, "utf8"), cut = g.int(text.length); fs.writeFileSync(meta, text.slice(0, cut)); damaged++;
      assert.deepEqual(await show(), first, `seed ${seed}, a ${page ? "page" : "diagram"}, cut at ${cut}`); assert.equal(made.length, 2, `seed ${seed}`);
    }
  } finally { maker.close(); maker.closeAllConnections(); }
  assert.equal(damaged, 60);
});

test("DN14: a long CSV of any shape is read in short stretches, and each page shows the rows of the file", posix, async () => {
  for (let seed = 1; seed <= 2; seed++) {
    const g = rnd(seed), sep = g.pick([",", ";", "\t"]), eol = g.pick(["\n", "\r\n"]), columns = 1 + g.int(6), rows = 20000 + g.int(20000);
    const cell = () => g.pick(["x", "中文", "1.5", `a${sep}b`, 'say "hi"', "two\nlines", "", "a long cell ".repeat(8)]), table = g.some(rows, () => g.some(columns + 1, cell));
    const quote = (v) => (new RegExp(`[${sep}"\\n]`).test(v) || g.int(9) === 0 ? `"${v.replaceAll('"', '""')}"` : v);
    const file = `${tmp}/shape${seed}.csv`; fs.writeFileSync(file, table.map((r) => r.map(quote).join(sep)).join(eol));
    const { e } = await open(file, "box"), d = e.doc(), slept = cx.sleep; let pauses = 0;
    cx.sleep = (ms) => { if (ms === 0) pauses++; return slept(ms); };
    try {
      const loaded = async (page) => { for (const end = Date.now() + 20000; d.csv?.page !== page && Date.now() < end;) await sleep(5); assert.equal(d.csv?.page, page, `seed ${seed}: ${d.error ?? "still loading"}`); };
      await loaded(0);
      const length = fs.readFileSync(file, "utf8").length;
      assert.ok(pauses >= length / 250000 - 1, `seed ${seed}: ${pauses} pauses in ${length} letters`);
      assert.deepEqual([d.csv.rowCount, d.csv.columns], [rows, columns + 1], `seed ${seed}`);
      const page = 1 + g.int(4); for (let i = 1; i <= page; i++) { e.previewPage(d, 1, cx); await loaded(i); }
      const at = page * previews.CSV_ROWS; assert.deepEqual(d.csv.rows.slice(0, 5).map((r) => r.cells.map((c) => c.display.replace(/\s+/g, " ").slice(0, 20))), table.slice(at, at + 5).map((r) => r.map((v) => v.replace(/\s+/g, " ").slice(0, 20))), `seed ${seed}, page ${page}`);
    } finally { cx.sleep = slept; }
  }
});

test("DN15: a request in any pieces, whole or damaged, gets its answer, and the daemon goes on", async () => {
  const st = JSON.parse(fs.readFileSync(`${root}/daemon.json`, "utf8")), file = `${tmp}/名字 é😀.xlsx`; fs.writeFileSync(file, book({ One: "one" }));
  const send = (parts) => new Promise((done) => {
    const req = http.request({ host: "127.0.0.1", port: st.port, path: "/open", method: "POST", headers: { "Content-Type": "application/json", "x-docview-token": st.token } }, async (res) => { let t = ""; res.setEncoding("utf8"); for await (const c of res) t += c; done({ status: res.statusCode, ...JSON.parse(t) }); });
    req.on("error", (e) => done({ status: 0, error: e.code }));
    (async () => { for (const p of parts) { if (!req.destroyed) req.write(p); await sleep(0); } req.end(); })();
  });
  for (let seed = 1; seed <= 40; seed++) {
    const g = rnd(seed), good = Buffer.from(JSON.stringify({ path: file, sheetIdx: 0 })), kind = g.pick(["whole", "whole", "cut", "noise", "list"]);
    const body = kind === "whole" ? good : kind === "cut" ? good.subarray(0, 1 + g.int(good.length - 1)) : kind === "noise" ? randomBytes(1 + g.int(300)) : Buffer.from("[1]");
    const parts = []; for (let at = 0; at < body.length;) { const n = 1 + g.int(g.pick([2, 40])); parts.push(body.subarray(at, at + n)); at += n; }
    const got = await send(parts);
    if (kind === "whole") assert.deepEqual([got.status, got.loaded?.[0]?.rows[0][0].text], [200, "one"], `seed ${seed}: ${got.error}`);
    else assert.equal(got.status, 400, `seed ${seed}, ${kind}: ${got.error}`);
  }
  assert.equal(JSON.parse(fs.readFileSync(`${root}/daemon.json`, "utf8")).port, st.port);
  assert.ok((await ask("/open", { path: file, sheetIdx: 0 })).ok);
});

test("DN16: pictures that need a conversion, asked for by several at once, are each shown whole", { skip: process.platform !== "darwin" && "sips" }, async () => {
  for (let seed = 1; seed <= 3; seed++) {
    const g = rnd(seed), pics = g.some(3, (i) => ({ file: `${tmp}/shot${seed}-${i}.tiff`, side: 20 + g.int(300) }));
    for (const p of pics) { fs.writeFileSync(`${p.file}.png`, png(p.side)); await new Promise((done, fail) => execFile("sips", ["-s", "format", "tiff", `${p.file}.png`, "--out", p.file], (e) => (e ? fail(e) : done()))); }
    const asks = g.some(9, () => g.pick(pics));
    for (const [i, got] of (await Promise.all(asks.map((a) => ask("/open", { path: a.file, page: 1 + g.int(3), sheetIdx: g.int(3) })))).entries()) {
      assert.ok(got.ok && !got.error, `seed ${seed}: ${got.error}`);
      assert.deepEqual([got.width, got.height, fs.readFileSync(got.path).subarray(1, 4).toString()], [asks[i].side, asks[i].side, "PNG"], `seed ${seed}`);
    }
    assert.deepEqual(fs.readdirSync(`${root}/cache`).filter((f) => f.includes(".tmp.")), [], `seed ${seed}`);
  }
});

test("DN17: waiting for the document daemon starts no program for the time that passes", posix, async () => {
  const state = JSON.parse(fs.readFileSync(`${root}/daemon.json`, "utf8")), real = W.exec, app = W.app, file = `${tmp}/slow start.xlsx`, seen = [];
  fs.writeFileSync(file, book({ One: "one" }));
  try {
    for (let seed = 1; seed <= 4; seed++) {
      const g = rnd(seed), wait = [0, 5, 20, 45][seed - 1] + g.int(5); let naps = 0, started = 0;
      W.app = `${tmp}/app ${seed}`; W.shared = {}; fs.mkdirSync(`${W.app}/data/docview`, { recursive: true });
      const at = `${W.app}/data/docview/daemon.json`;
      // The daemon is up after `wait` pauses: it is the one of these tests.
      W.exec = async (cmd, args, o) => { started++; const line = [cmd, ...args].join(" "); if (line.includes("boot.lock")) return { code: 0, stdout: "", stderr: "" }; return real(cmd, args, o); };
      const nap = async (ms) => { if (ms <= 100 && ++naps >= wait && !fs.existsSync(at)) fs.writeFileSync(at, JSON.stringify(state)); await new Promise((r) => { const t = setTimeout(r, ms > 100 ? ms : 0); if (ms > 100) t.unref(); }); }; // a limit nobody reached must not hold the process
      const engine = await import(`${new URL("file-editor/docview-engine.js", mods).href}?start=${seed}`);
      let got = null; await engine.loadPreview({ path: file, on: null }, { alive: () => true, fresh: true, sleep: nap, update: (next) => { got = next; } });
      assert.equal(got?.loaded?.[0]?.rows[0][0].text, "one", `seed ${seed}: ${got?.message}`);
      seen.push([wait, started]);
    }
  } finally { W.exec = real; W.app = app; W.shared = {}; }
  assert.ok(Math.max(...seen.map((s) => s[1])) - Math.min(...seen.map((s) => s[1])) <= 4, `pauses and programs: ${JSON.stringify(seen)}`);
});

test("DN18: whatever the office converter does — answer, refuse, die, or close its ear — each old workbook is shown, the daemon lives, and the converter is neither started for ever nor kept for ever", { skip: process.platform === "win32" && "POSIX programs" }, async () => {
  // One converter that works, over more workbooks than one may convert; others that fail more and more often.
  await Promise.all([["fine", 100], ["mixed", 24], ["dies", 24]].map(async ([kind, count], seed) => {
    const g = rnd(seed + 1), base = `${tmp}/office ${kind}`, home = `${base}/data/docview`, log = `${base}/log`, lib = `${base}/lib`;
    for (const d of [home, lib, `${base}/data/herdr-workbench`]) fs.mkdirSync(d, { recursive: true });
    const program = (at, text) => fs.writeFileSync(at, `#!${process.execPath}\nconst fs = require("fs"), path = require("path"), page = (f) => "<html><body><table><tr><td>" + fs.readFileSync(f, "utf8").split(" ")[0] + "</td></tr></table></body></html>", log = (s) => fs.appendFileSync(${JSON.stringify(log)}, s + "\\n");\n${text}`, { mode: 0o755 });
    program(`${lib}/soffice`, `const a = process.argv.slice(2), out = a[a.indexOf("--outdir") + 1], f = a.at(-1); log("slow"); fs.writeFileSync(path.join(out, path.basename(f).replace(/\\.\\w+$/, "") + "." + a[a.indexOf("--convert-to") + 1].split(":")[0]), page(f));`);
    program(`${home}/herdr-loconvert`, `log("start " + process.pid); process.on("exit", () => log("end " + process.pid)); process.stdout.write('{"ready":true}\\n'); let buf = "";
process.stdin.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (m.op === "quit") process.exit(0);
  const text = fs.readFileSync(m.input, "utf8"), say = (ok) => process.stdout.write(JSON.stringify({ id: m.id, ok }) + "\\n");
  if (/dies$/.test(text)) process.exit(1); if (/refuses$/.test(text)) { say(false); continue; }
  fs.writeFileSync(m.out, m.format === "html" ? page(m.input) : "x"); log("made " + process.pid); say(true);
  if (/deaf$/.test(text)) { process.stdin.destroy(); fs.closeSync(0); setTimeout(() => process.exit(1), 300); } } });
process.stdin.on("end", () => process.exit(0));`);
    fs.writeFileSync(`${lib}/libsofficeapp.so`, ""); fs.writeFileSync(`${base}/data/herdr-workbench/runtime-env.json`, JSON.stringify({ soffice: `${lib}/soffice` }));
    const p = spawn(process.execPath, [fileURLToPath(new URL("docview/docview-daemon.mjs", mods)), `${home}/daemon.json`, home], { stdio: "ignore", env: { ...env, DOCVIEW_NO_NATIVE: "1" } });
    try {
      for (let i = 0; i < 200 && !fs.existsSync(`${home}/daemon.json`); i++) await sleep(25);
      const { port, token } = JSON.parse(fs.readFileSync(`${home}/daemon.json`, "utf8")), did = [];
      const get = (file) => fetch(`http://127.0.0.1:${port}/open`, { method: "POST", headers: { "Content-Type": "application/json", "x-docview-token": token }, body: JSON.stringify({ path: file }) }).then((r) => r.json(), (e) => ({ error: `no answer: ${e.cause?.code ?? e.message}` }));
      for (let i = 0; i < count;) {
        const some = Array.from({ length: Math.min(count - i, 1 + g.int(3)) }, () => { const how = kind === "fine" ? "fine" : g.pick(kind === "dies" ? ["dies", "dies", "deaf"] : ["fine", "fine", "refuses", "dies", "deaf"]), file = `${base}/book ${i}.xls`; fs.writeFileSync(file, `words${i++} ${how}`); did.push(how); return { file, text: `words${i - 1}` }; });
        for (const [n, got] of (await Promise.all(some.map((s) => get(s.file)))).entries()) assert.equal(got.loaded?.[0]?.rows[0][0].text, some[n].text, `seed ${seed + 1}, ${kind}: ${got.error}, after ${did.join(" ")}`);
        if (g.int(4) === 0) await sleep(15);
      }
      const lines = fs.readFileSync(log, "utf8").trim().split("\n"), starts = lines.filter((l) => l.startsWith("start")), made = Object.groupBy(lines.filter((l) => l.startsWith("made")), (l) => l);
      assert.equal(p.exitCode, null, `${kind}: the daemon ended`);
      if (kind === "fine") {
        assert.ok(starts.length >= 2, "a new converter takes over");
        const turns = lines.filter((l) => /^(start|end) /.test(l)); turns.forEach((l, i) => assert.equal(l, i % 2 ? turns[i - 1].replace("start", "end") : l.replace("end", "start"), `two converters at once: ${turns.join(", ")}`)); assert.ok(lines.filter((l) => l === "slow").length < 20, "most go the fast way"); }
      else assert.ok(starts.length <= 3, `${kind}: started ${starts.length} times for ${did.join(" ")}`);
      for (const l of Object.values(made)) assert.ok(l.length <= 90, `${kind}: one converter made ${l.length}`);
    } finally { p.kill("SIGKILL"); }
  }));
});

test("DN19: what is kept of a document is never taken for another version of it, nor believed when a crash cut it", async () => {
  let cut = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const g = rnd(seed), file = `${tmp}/kept ${seed}.xlsx`, sec = 1700000000 + g.int(1e6), word = () => String(1000 + g.int(9000)), did = []; let now;
    // Each version has the same size, and is written within the same second.
    const write = (ms) => { now = [word(), word(), word()]; fs.writeFileSync(file, book({ One: now[0], Two: now[1], Three: now[2] })); fs.utimesSync(file, sec, sec + ms / 1000); did.push(`version ${now} at ${ms} ms`); };
    let ms = g.int(100); write(ms);
    for (let step = 0; step < 6; step++) {
      const what = g.pick(["write", "cut", "look", "look"]);
      if (what === "write") write(ms += 1 + g.int(150));
      if (what === "cut") { await sleep(30); for (const f of fs.readdirSync(`${root}/cache`).filter((f) => f.endsWith(".json") && g.int(3))) { const at = `${root}/cache/${f}`, text = fs.readFileSync(at); fs.writeFileSync(at, text.subarray(0, g.int(text.length))); cut++; } did.push("cut"); }
      const i = g.int(3), got = await ask("/open", { path: file, sheetIdx: i }); did.push(`sheet ${i}`);
      assert.equal(got.loaded?.[i]?.rows[0][0].text, now[i], `seed ${seed}: ${got.error}, after ${did.join(", ")}`);
    }
  }
  assert.ok(cut > 10, `${cut} cut`);
});
