// Property & contract tests for SSH remote file transfer (Files panel download/upload).
// Guards the root cause of "Couldn't move it: '/Users/<me>/Downloads' is outside every granted write root":
// remote-batch.js must NEVER call fs/promises.mkdir/write outside the mod data root; local POSIX
// destinations are created by the same local shell path as move/copy, and errors are attributed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { mulberry32 } from "./fuzz-rng.mjs";

import {
  downloadRemoteFile,
  downloadRemoteToDownloads,
  uploadLocalFile,
} from "../overlay/mods/file-explorer/remote-batch.js";

const REPO = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function makeFakeHc(tmp, extraEnv = {}) {
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const hc = path.join(bin, "hc");
  // Fake `hc exec`: runs the command here, with paths under /remote moved to a mirror folder, and has the real one's
  // limits (measured on hc 0.1.23): output over 8 MB is cut and exits 0, input over 8 MB is refused. FAKE_HC_LIMIT: another limit.
  // FAKE_HC_CUT=N: the line is lost on call N and stays lost. FAKE_HC_STEP=N + FAKE_HC_DO: runs DO before call N.
  fs.writeFileSync(hc, `#!/bin/sh
[ -n "$FAKE_HC_FAIL" ] && { echo "fake hc failed" >&2; exit "$FAKE_HC_FAIL"; }
io=$FAKE_HC_DIR; echo x >> "$io/calls"; call=$(($(wc -l < "$io/calls")))
[ "$FAKE_HC_STEP" = "$call" ] && eval "$FAKE_HC_DO"
in=/dev/null
while [ "$1" != "--" ]; do
  [ "$1" = "--stdin" ] && { in=$io/in; cat > "$in"; }
  shift
done
shift
[ "$(($(wc -c < "$in")))" -gt "\${FAKE_HC_LIMIT:-8388608}" ] && { echo '{"error":{"kind":"invalid_params","message":"at most 8 MB piped in"}}' >&2; exit 6; }
[ "$call" -ge "\${FAKE_HC_CUT:-999}" ] && { echo '{"error":{"kind":"unavailable","message":"lost the line to box during the call"}}' >&2; exit 5; }
for a do
  shift
  case $a in /remote/*) a=$FAKE_REMOTE_ROOT$a;; esac
  set -- "$@" "$a"
done
"$@" < "$in" > "$io/out"; code=$?
head -c "\${FAKE_HC_LIMIT:-8388608}" "$io/out"
exit $code
`, { mode: 0o755 });
  const remoteRoot = path.join(tmp, "remote-mirror");
  const localExec = async (cmd, args, opts = {}) => {
    fs.rmSync(path.join(tmp, "calls"), { force: true });
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      timeout: opts.timeout || 30000,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH || ""}`,
        HERDR_HC_BIN: hc,
        FAKE_HC_DIR: tmp,
        FAKE_REMOTE_ROOT: remoteRoot,
        ...extraEnv,
      },
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? String(r.error.message) : "") };
  };
  return { remoteRoot, localExec, bin };
}

// A Mac or Linux moves the bytes with sh, Windows with hc-stream.mjs; the test runs both programs here.
const platforms = (tmp) => [
  { platform: "macos", home: path.join(tmp, "home"), appHome: path.join(tmp, "app") },
  { platform: "windows", home: path.join(tmp, "home"), appHome: path.join(REPO, "overlay"), node: process.execPath },
];

// RT1: root-cause invariant — no QuickJS fs/promises path checks for local downloads; explicit error titles.
test("RT1: remote-batch uses local-shell file ops (never fs/promises mkdir) and maps transfer error titles", () => {
  const batch = fs.readFileSync(path.join(REPO, "overlay/mods/file-explorer/remote-batch.js"), "utf8");
  assert.equal(/from\s+["']fs\/promises["']/.test(batch), false, "remote-batch must not import fs/promises (Herdr fs grants exclude ~/Downloads)");
  assert.equal(/\bmkdir\s*\(/.test(batch), false, "remote-batch must not call fs mkdir on user paths");
  assert.ok(batch.includes('mkdir -p "$d" || exit 1'), "download shell must create destination parent");
  assert.ok(batch.includes('.herdr-dl.$$'), "download temp path must be unique per process and cleaned on failure");
  assert.ok(batch.includes('.herdr-up.$$'), "upload remote temp path must be unique per process and cleaned on failure");

  const main = fs.readFileSync(path.join(REPO, "overlay/mods/file-explorer/main.js"), "utf8");
  assert.ok(main.includes('if (r.op === "download") return "Couldn\'t download it"'));
  assert.ok(main.includes('if (r.op === "open-local") return "Couldn\'t open it locally"'));
  assert.ok(main.includes('if (r.op === "upload") return "Couldn\'t upload it"'));
  assert.ok(main.includes('const isUpload = Boolean(r.on)'), "upload success/failure wording must be distinguished from local copy");
  assert.ok(main.includes('const errVerb = isUpload ? "upload" : "copy"'));
});

// RT2: real local shell download creates missing parent dirs and preserves arbitrary bytes/filenames.
test("RT2: downloadRemoteFile creates missing parent and preserves binary bytes with CJK/space names", { skip: process.platform === "win32" && "POSIX shell path" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rt2-"));
  try {
    const { remoteRoot, localExec } = makeFakeHc(tmp);
    const remoteDir = path.join(remoteRoot, "remote", "Downloads");
    fs.mkdirSync(remoteDir, { recursive: true });
    const remotePath = "/remote/Downloads/报告 final (1).pdf";
    const bytes = Buffer.from([0, 1, 2, 255, 254, 10, 13, 0x7f, ...Buffer.from("中文内容")]);
    fs.writeFileSync(path.join(remoteDir, "报告 final (1).pdf"), bytes);

    const localDest = path.join(tmp, "home", "Downloads", "nested", "报告 final (1).pdf");
    assert.equal(fs.existsSync(path.dirname(localDest)), false, "precondition: parent must not exist");
    const opts = { platform: "macos", home: path.join(tmp, "home"), appHome: path.join(tmp, "app") };
    assert.equal(await downloadRemoteFile("box", remotePath, localDest, localExec, opts), localDest);
    assert.deepEqual(fs.readFileSync(localDest), bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(localDest)), ["报告 final (1).pdf"], "no leaked temp files after success");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RT3: Downloads allocation never overwrites existing local files and creates unique candidate names.
test("RT3: downloadRemoteToDownloads allocates collision-free names and writes exact content", { skip: process.platform === "win32" && "POSIX shell path" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rt3-"));
  try {
    const { remoteRoot, localExec } = makeFakeHc(tmp);
    const remoteDir = path.join(remoteRoot, "remote", "docs");
    fs.mkdirSync(remoteDir, { recursive: true });
    const remotePath = "/remote/docs/report.pdf";
    fs.writeFileSync(path.join(remoteDir, "report.pdf"), "remote-v1");
    const home = path.join(tmp, "home");
    fs.mkdirSync(path.join(home, "Downloads"), { recursive: true });
    fs.writeFileSync(path.join(home, "Downloads", "report.pdf"), "local-existing");
    const opts = { platform: "macos", home, appHome: path.join(tmp, "app") };

    const p1 = await downloadRemoteToDownloads("box", remotePath, localExec, home, opts);
    assert.equal(path.basename(p1), "report (1).pdf");
    assert.equal(fs.readFileSync(path.join(home, "Downloads", "report.pdf"), "utf8"), "local-existing");
    assert.equal(fs.readFileSync(p1, "utf8"), "remote-v1");

    const p2 = await downloadRemoteToDownloads("box", remotePath, localExec, home, opts);
    assert.equal(path.basename(p2), "report (2).pdf");
    assert.equal(fs.readFileSync(p2, "utf8"), "remote-v1");
    assert.equal(fs.readFileSync(p1, "utf8"), "remote-v1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RT4: upload streams exact bytes, preserves filenames, and refuses to clobber existing remote file.
test("RT4: uploadLocalFile preserves bytes/names and rejects existing remote file without leftovers", { skip: process.platform === "win32" && "POSIX shell path" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rt4-"));
  try {
    const { remoteRoot, localExec } = makeFakeHc(tmp);
    const remoteDir = "/remote/inbox";
    fs.mkdirSync(path.join(remoteRoot, remoteDir), { recursive: true });
    const localPath = path.join(tmp, "本地 source (1).bin");
    const bytes = Buffer.concat([Buffer.from("上传内容", "utf8"), Buffer.from([0, 1, 2, 10])]);
    fs.writeFileSync(localPath, bytes);
    const opts = { platform: "macos", home: path.join(tmp, "home"), appHome: path.join(tmp, "app") };

    const up = await uploadLocalFile(localPath, "box", remoteDir, localExec, opts);
    assert.equal(up.name, "本地 source (1).bin");
    assert.equal(up.path, "/remote/inbox/本地 source (1).bin");
    const remoteFile = path.join(remoteRoot, remoteDir, "本地 source (1).bin");
    assert.deepEqual(fs.readFileSync(remoteFile), bytes);
    assert.equal(fs.readdirSync(path.join(remoteRoot, remoteDir)).some((n) => n.includes(".herdr-up")), false);

    // Existing target: second upload refuses (exit 17) and leaves original intact.
    fs.writeFileSync(remoteFile, "keep-me");
    await assert.rejects(
      () => uploadLocalFile(localPath, "box", remoteDir, localExec, opts),
      /already exists on box/,
    );
    assert.equal(fs.readFileSync(remoteFile, "utf8"), "keep-me");
    assert.equal(fs.readdirSync(path.join(remoteRoot, remoteDir)).some((n) => n.includes(".herdr-up")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RT5: failed downloads leave no partial/temp files and preserve remote stderr.
test("RT5: failed download cleans temp/partial files and reports remote error", { skip: process.platform === "win32" && "POSIX shell path" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rt5-"));
  try {
    const { localExec } = makeFakeHc(tmp, { FAKE_HC_FAIL: "42" });
    const localDest = path.join(tmp, "Downloads", "fail.bin");
    const opts = { platform: "macos", home: path.join(tmp, "home"), appHome: path.join(tmp, "app") };
    await assert.rejects(() => downloadRemoteFile("box", "/remote/x.bin", localDest, localExec, opts), /fake hc failed/);
    assert.equal(fs.existsSync(localDest), false, "failed download must not create destination");
    const leftovers = fs.existsSync(path.dirname(localDest)) ? fs.readdirSync(path.dirname(localDest)).filter((n) => n.includes(".herdr-dl")) : [];
    assert.deepEqual(leftovers, [], "failed download must remove temporary file");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RT6: hc carries 8 MB per call, so a bigger file goes in pieces and must arrive whole, under any name.
test("RT6: files over hc's 8 MB limit arrive whole in both directions", { skip: process.platform === "win32" && "POSIX fake hc", timeout: 120000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rt6-"));
  try {
    const { remoteRoot, localExec } = makeFakeHc(tmp);
    const remoteDir = path.join(remoteRoot, "remote", "big"), here = path.join(tmp, "here");
    fs.mkdirSync(remoteDir, { recursive: true });
    fs.mkdirSync(here);
    const limit = 8 * 1024 * 1024, bytes = randomBytes(limit + 4321);
    const sizes = { "-rf $(x) 'a' \"b\" 报告 🙂.bin": bytes.length, "at the limit": limit, "empty": 0 };
    for (const opts of platforms(tmp)) {
      for (const [name, size] of Object.entries(sizes)) {
        const want = bytes.subarray(0, size);
        fs.writeFileSync(path.join(remoteDir, name), want);
        const dst = path.join(here, name);
        await downloadRemoteFile("box", `/remote/big/${name}`, dst, localExec, opts);
        assert.ok(want.equals(fs.readFileSync(dst)), `${opts.platform}: ${name} arrives whole here`);

        fs.rmSync(path.join(remoteDir, name));
        await uploadLocalFile(dst, "box", "/remote/big", localExec, opts);
        assert.ok(want.equals(fs.readFileSync(path.join(remoteDir, name))), `${opts.platform}: ${name} arrives whole there`);
        fs.rmSync(dst);
        fs.rmSync(path.join(remoteDir, name));
        assert.deepEqual([...fs.readdirSync(here), ...fs.readdirSync(remoteDir)], [], "no temp files stay");
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RT7: a line lost between two pieces is an error, and nothing under the file's own name.
test("RT7: a line lost in the middle fails and leaves no cut file", { skip: process.platform === "win32" && "POSIX fake hc", timeout: 120000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rt7-"));
  try {
    const remoteDir = path.join(tmp, "remote-mirror", "remote"), here = path.join(tmp, "here");
    fs.mkdirSync(remoteDir, { recursive: true });
    fs.mkdirSync(here);
    const big = randomBytes(9 * 1024 * 1024);
    fs.writeFileSync(path.join(remoteDir, "down.bin"), big);
    fs.writeFileSync(path.join(tmp, "up.bin"), big);
    for (const opts of platforms(tmp)) {
      const down = makeFakeHc(tmp, { FAKE_HC_CUT: "3" }).localExec;
      await assert.rejects(() => downloadRemoteFile("box", "/remote/down.bin", path.join(here, "down.bin"), down, opts), /lost the line/, opts.platform);
      assert.deepEqual(fs.readdirSync(here), [], `${opts.platform}: nothing of it stays here`);

      const up = makeFakeHc(tmp, { FAKE_HC_CUT: "2" }).localExec;
      await assert.rejects(() => uploadLocalFile(path.join(tmp, "up.bin"), "box", "/remote", up, opts), /lost the line/, opts.platform);
      assert.equal(fs.existsSync(path.join(remoteDir, "up.bin")), false, `${opts.platform}: no cut file has the name there`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RT8: the file is read in pieces, so it can change on the way: never a mix of two versions, never over another file.
test("RT8: a file that changes on the way fails, a growing log arrives as it was, a name taken meanwhile is kept", { skip: process.platform === "win32" && "POSIX fake hc", timeout: 120000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rt8-"));
  try {
    const remoteDir = path.join(tmp, "remote-mirror", "remote"), here = path.join(tmp, "here");
    fs.mkdirSync(remoteDir, { recursive: true });
    fs.mkdirSync(here);
    const v1 = randomBytes(5 * 1024 * 1024), src = path.join(remoteDir, "a.log"), dst = path.join(here, "a.log");
    for (const opts of platforms(tmp)) {
      const get = (step, run) => downloadRemoteFile("box", "/remote/a.log", dst, makeFakeHc(tmp, { FAKE_HC_STEP: step, FAKE_HC_DO: run }).localExec, opts);

      fs.writeFileSync(src, v1);
      await assert.rejects(() => get("3", 'head -c 5242880 /dev/zero > "$FAKE_REMOTE_ROOT/remote/a.log"'), /changed/, opts.platform);
      assert.deepEqual(fs.readdirSync(here), [], `${opts.platform}: a mix of two versions is not kept`);

      fs.writeFileSync(src, v1);
      await get("3", 'echo "one more line" >> "$FAKE_REMOTE_ROOT/remote/a.log"');
      assert.ok(v1.equals(fs.readFileSync(dst)), `${opts.platform}: a log that grew arrives as it was at the start`);
      fs.rmSync(dst);

      fs.writeFileSync(src, v1);
      await assert.rejects(() => get("2", 'echo mine > "$FAKE_HC_DIR/here/a.log"'), /already exists/, opts.platform);
      assert.equal(fs.readFileSync(dst, "utf8"), "mine\n", `${opts.platform}: the file that took the name is kept`);
      fs.rmSync(dst);

      fs.writeFileSync(path.join(tmp, "up.bin"), v1);
      const up = makeFakeHc(tmp, { FAKE_HC_STEP: "1", FAKE_HC_DO: 'head -c 5242880 /dev/zero > "$FAKE_HC_DIR/up.bin"' }).localExec;
      await assert.rejects(() => uploadLocalFile(path.join(tmp, "up.bin"), "box", "/remote", up, opts), /changed/, opts.platform);
      assert.deepEqual(fs.readdirSync(remoteDir), ["a.log"], `${opts.platform}: a mix of two versions is not kept there`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RT9: Herdr kills an `exec` after 10 minutes, without a chance to clean up, so a slow transfer ends itself before that.
test("RT9: a transfer too slow for one exec says so and removes its temp file", { skip: process.platform === "win32" && "POSIX fake hc", timeout: 120000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rt9-"));
  try {
    const remoteDir = path.join(tmp, "remote-mirror", "remote"), here = path.join(tmp, "here");
    fs.mkdirSync(remoteDir, { recursive: true });
    fs.mkdirSync(here);
    fs.writeFileSync(path.join(remoteDir, "down.bin"), randomBytes(5 * 1024 * 1024));
    fs.copyFileSync(path.join(remoteDir, "down.bin"), path.join(tmp, "up.bin"));
    // Both clocks move 400 s each time they are read.
    const { localExec, bin } = makeFakeHc(tmp, { NODE_OPTIONS: "--import=data:text/javascript,let%20t=0;Date.now=()=>(t+=400000)" });
    fs.writeFileSync(path.join(bin, "date"), '#!/bin/sh\necho x >> "$FAKE_HC_DIR/ticks"; echo $(($(wc -l < "$FAKE_HC_DIR/ticks") * 400))\n', { mode: 0o755 });
    for (const opts of platforms(tmp)) {
      for (const run of [
        () => downloadRemoteFile("box", "/remote/down.bin", path.join(here, "down.bin"), localExec, opts),
        () => uploadLocalFile(path.join(tmp, "up.bin"), "box", "/remote", localExec, opts),
      ]) {
        fs.rmSync(path.join(tmp, "ticks"), { force: true });
        await assert.rejects(run, /10 minutes/, opts.platform);
        assert.deepEqual([...fs.readdirSync(here), ...fs.readdirSync(remoteDir)], ["down.bin"], `${opts.platform}: no temp files stay`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// RT10: sizes on both sides of what one call carries, any names, a line lost at any call, and files of the person beside it.
// All is smaller than it is, so that it is quick: a call carries 256 KB, and the two programs send 128 KB at a time.
test("RT10: a transfer of any size and name brings the whole file or none, and touches no other file", { skip: process.platform === "win32" && "POSIX fake hc", timeout: 120000 }, async () => {
  // Herdr lets a mod write with `fs/promises` only in its own data folder.
  const refuse = async (p) => { throw new Error(`'${p}' is outside every granted write root`); }, real = { ...fs.promises };
  for (const k of ["mkdir", "writeFile", "appendFile", "rename", "copyFile", "open"]) fs.promises[k] = refuse;
  syncBuiltinESMExports();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-rt10-")), limit = 8 * 1024 * 1024 / 32, noise = randomBytes(limit + 1e5), small = path.join(tmp, "small.mjs");
  fs.writeFileSync(small, `import { registerHooks } from "node:module";
    registerHooks({ load(url, ctx, next) { const r = next(url, ctx); return url.endsWith("/hc-stream.mjs") ? { ...r, source: String(r.source).replace("const PIECE = 2 * 1024 * 1024;", "const PIECE = 131072;") } : r; } });`);
  try {
    let lost = 0, whole = 0;
    for (let seed = 1; seed <= 16; seed++) {
      const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)], opts = platforms(tmp)[(seed >> 3) & 1];
      const up = seed % 2 === 0, size = [() => int(4000), () => limit + 1 + int(1e5 - 1), () => limit - int(3), () => limit + 1 + int(1e5 - 1)][(seed >> 1) % 4](), bytes = noise.subarray(0, size);
      const name = `${pick(["a", "-n", "报告", "it's $(x)", "b c", ...(opts.platform === "macos" ? ["p\\q"] : [])])}${seed}${pick(["", ".tar.gz", ".log"])}`, cut = seed % 5 ? 999 : 1 + int(4);
      const say = `seed ${seed}, ${opts.platform}, ${up ? "to" : "from"} the machine, ${size} bytes, ${JSON.stringify(name)}, cut at call ${cut}`;
      const there = path.join(tmp, `remote-mirror/remote/${seed}`), home = path.join(tmp, "home"), here = path.join(home, "Downloads"), out = path.join(tmp, "mine", String(seed));
      for (const d of [there, out]) fs.mkdirSync(d, { recursive: true });
      // A folder that is not there yet is made; what lies in it already is the person's.
      fs.rmSync(home, { recursive: true, force: true }); fs.mkdirSync(home);
      const [from, to] = up ? [out, there] : [there, here], beside = {};
      if (up || seed % 7 !== 3) { fs.mkdirSync(to, { recursive: true }); for (const end of [".tmp", ".herdr-up", ".herdr-dl", ".part", ...(up || seed % 3 ? [] : [""])]) { beside[name + end] = `mine ${end}`; fs.writeFileSync(path.join(to, name + end), beside[name + end]); } }
      fs.writeFileSync(path.join(from, name), bytes);
      const { localExec: exec } = makeFakeHc(tmp, { FAKE_HC_CUT: String(cut), FAKE_HC_LIMIT: String(limit), NODE_OPTIONS: `--import=${small}` }); let got = null, error = null;
      const localExec = (cmd, args, o) => exec(cmd, args.map((a) => a.replaceAll("2097152", "131072")), o);
      try { got = up ? path.join(to, (await uploadLocalFile(path.join(from, name), "box", `/remote/${seed}`, localExec, opts)).name) : await downloadRemoteToDownloads("box", `/remote/${seed}/${name}`, localExec, home, opts); } catch (e) { error = e.message; }
      const now = Object.fromEntries((fs.existsSync(to) ? fs.readdirSync(to) : []).map((n) => [n, n in beside ? fs.readFileSync(path.join(to, n), "utf8") : "new"]));
      if (got) { whole++; assert.ok(fs.readFileSync(got).equals(bytes), `whole, ${say}`); assert.deepEqual(now, { ...beside, [path.basename(got)]: "new" }, say); if (up || !(name in beside)) assert.equal(path.basename(got), name, say); }
      else { lost++; assert.match(error, /lost the line/, say); assert.ok(cut < 999, say); for (const [n, text] of Object.entries(beside)) assert.equal(now[n], text, say); assert.ok(!(name in now) || name in beside, `a cut file, ${say}`); if (!up) assert.deepEqual(now, beside, say); }
      assert.ok(fs.readFileSync(path.join(from, name)).equals(bytes), say);
    }
    assert.ok(lost > 0 && whole > 7, `${whole} whole, ${lost} lost`);
  } finally {
    Object.assign(fs.promises, real); syncBuiltinESMExports();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
