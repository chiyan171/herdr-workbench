#!/usr/bin/env node
// Fast zero-sh local file operations for file-explorer on Windows.
// Exit codes mirror POSIX scripts in ops.js:
//   17 = target already exists, 18 = source missing, 19 = no free copy name,
//   20 = target parent missing, 21 = copy failed, 22 = folder copied into itself.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

function existsAny(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

function isDirOnly(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function sameFile(a, b) {
  try {
    const sa = fs.lstatSync(a), sb = fs.lstatSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino && sa.ino !== 0;
  } catch { return false; }
}

function moveSafe(from, to, mode) {
  if (!existsAny(from)) process.exit(18);
  const samePathCase = mode === "case" && path.resolve(from).toLowerCase() === path.resolve(to).toLowerCase();
  if (existsAny(to) && !(samePathCase || (mode === "case" && sameFile(from, to)))) process.exit(17);
  if (samePathCase) {
    const tmp = `${from}.herdr-case.${process.pid}.${Date.now().toString(36)}`;
    fs.renameSync(from, tmp);
    try { fs.renameSync(tmp, to); } catch (e) { try { fs.renameSync(tmp, from); } catch {} throw e; }
    return;
  }
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if (e?.code !== "EXDEV") throw e;
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

function makeSafe(target, parentDir, kind) {
  if (existsAny(target)) process.exit(17);
  if (!isDirOnly(parentDir)) process.exit(20);
  if (kind === "dir") {
    fs.mkdirSync(target);
  } else {
    const fd = fs.openSync(target, "wx");
    fs.closeSync(fd);
  }
}

function copySafe(src, dir, stem, ext, nStart) {
  if (!existsAny(src)) process.exit(18);
  if (!isDirOnly(dir)) process.exit(20);
  const st = fs.lstatSync(src);
  const isFolder = st.isDirectory() && !st.isSymbolicLink();
  if (isFolder) {
    const a = fs.realpathSync(src).toLowerCase();
    const b = fs.realpathSync(dir).toLowerCase();
    const aPref = a.endsWith(path.sep) ? a : `${a}${path.sep}`;
    if (b === a || b.startsWith(aPref)) process.exit(22);
  }
  let n = Number(nStart) || 0;
  let chosen = "";
  let target = "";
  while (true) {
    chosen = n === 0 ? `${stem}${ext}` : n === 1 ? `${stem} copy${ext}` : `${stem} copy ${n}${ext}`;
    target = path.join(dir, chosen);
    if (!existsAny(target)) break;
    if (n === 0) process.exit(17);
    n++;
    if (n > 999) process.exit(19);
  }
  try {
    if (isFolder) fs.cpSync(src, target, { recursive: true, preserveTimestamps: true });
    else fs.copyFileSync(src, target, fs.constants.COPYFILE_EXCL);
  } catch {
    try { fs.rmSync(target, { recursive: true, force: true }); } catch {}
    process.exit(21);
  }
  process.stdout.write(chosen);
}

function trashSafe(src, homeDir) {
  if (!existsAny(src)) process.exit(18);
  const root = path.join(homeDir || os.homedir(), ".herdr-trash");
  fs.mkdirSync(root, { recursive: true });
  const base = path.basename(src);
  const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const dst = path.join(root, `${nonce}-${base}`);
  moveSafe(src, dst, "move");
  process.stdout.write(dst);
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , op, ...args] = process.argv;
  try {
    if (op === "move") moveSafe(args[0], args[1], args[2] || "move");
    else if (op === "make") makeSafe(args[0], args[1], args[2] || "file");
    else if (op === "copy") copySafe(args[0], args[1], args[2], args[3] || "", args[4] || "1");
    else if (op === "trash") trashSafe(args[0], args[1]);
    else if (op === "restore") moveSafe(args[0], args[1], "move");
    else { process.stderr.write(`Unknown op: ${op}\n`); process.exit(2); }
  } catch (e) {
    process.stderr.write(`${e?.message ?? e}\n`);
    process.exit(1);
  }
}
