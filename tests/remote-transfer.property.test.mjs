// Property & contract tests for SSH remote file transfer (Files panel download/upload).
// Guards the root cause of "Couldn't move it: '/Users/<me>/Downloads' is outside every granted write root":
// remote-batch.js must NEVER call fs/promises.mkdir/write outside the mod data root; local POSIX
// destinations are created by the same local shell path as move/copy, and errors are attributed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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
  // Minimal fake hc: maps absolute remote paths under /remote to a local mirror directory.
  // Handles `cat -- PATH` (download) and `sh -c SCRIPT ARG0 DEST` (upload) with stdin preserved.
  fs.writeFileSync(hc, `#!/bin/sh
[ -n "$FAKE_HC_FAIL" ] && { echo "fake hc failed" >&2; exit "$FAKE_HC_FAIL"; }
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
[ "$1" = "--" ] && shift
if [ "$1" = "cat" ] && [ "$2" = "--" ]; then
  cat -- "$FAKE_REMOTE_ROOT$3"
  exit $?
fi
if [ "$1" = "sh" ] && [ "$2" = "-c" ]; then
  script=$3; arg0=$4; dest=$5
  exec sh -c "$script" "$arg0" "$FAKE_REMOTE_ROOT$dest"
fi
echo "unsupported fake hc args: $*" >&2
exit 64
`, { mode: 0o755 });
  const remoteRoot = path.join(tmp, "remote-mirror");
  const localExec = async (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      timeout: opts.timeout || 30000,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH || ""}`,
        FAKE_REMOTE_ROOT: remoteRoot,
        ...extraEnv,
      },
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? String(r.error.message) : "") };
  };
  return { remoteRoot, localExec, bin };
}

// RT1: root-cause invariant — no QuickJS fs/promises path checks for local downloads; explicit error titles.
test("RT1: remote-batch uses local-shell file ops (never fs/promises mkdir) and maps transfer error titles", () => {
  const batch = fs.readFileSync(path.join(REPO, "overlay/mods/file-explorer/remote-batch.js"), "utf8");
  assert.equal(/from\s+["']fs\/promises["']/.test(batch), false, "remote-batch must not import fs/promises (Herdr fs grants exclude ~/Downloads)");
  assert.equal(/\bmkdir\s*\(/.test(batch), false, "remote-batch must not call fs mkdir on user paths");
  assert.ok(batch.includes('mkdir -p "$d" || exit 1'), "download shell must create destination parent");
  assert.ok(batch.includes('.herdr-dl.$$'), "download temp path must be unique per process and cleaned on failure");
  assert.ok(batch.includes('.herdr-up.$$'), "upload remote temp path must be unique per process and cleaned on failure");
  assert.ok(batch.includes('rm -f "$tmp"; exit 1'), "failed download/upload must remove temporary files");

  const hcStream = fs.readFileSync(path.join(REPO, "overlay/mods/file-editor/hc-stream.mjs"), "utf8");
  assert.ok(hcStream.includes('.herdr-up.$$'), "Windows hc-stream upload temp must also be unique and cleanup on failure");
  assert.ok(hcStream.includes('rm -f "$tmp"; exit 1'), "Windows hc-stream upload must remove failed temp file");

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
