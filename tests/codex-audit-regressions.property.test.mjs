import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  buildForgeEnvPairs,
  detectRemotes,
  isCliMissingError,
  normalizeGithubPr,
  normalizeGithubRepo,
  normalizeGitlabMr,
  normalizeGitlabRepo,
  parseRemoteUrl,
  repoMatchesConfiguredHost,
  resolveVerifiedRemote,
  resolveVerifiedRemoteEntry,
} from "../overlay/mods/git-panel/forge-core.js";
import {
  batchGitSnapshot,
  extractSampledTips,
  makeBoundary,
  parseGitSnapshotOutput,
  runPinnedGitLog,
} from "../overlay/mods/git-panel/remote-batch.js";
import {
  DISK_SNAP_MAX_BYTES,
  DISK_SNAP_MAX_COMMITS,
  deserializeRepoSnapFromDisk,
  hydrateRepoSnap,
  serializeRepoSnapForDisk,
} from "../overlay/mods/git-panel/git-state.js";
import { autolinkMarkdown } from "../overlay/mods/file-editor/link-router.js";
import {
  acquireTargetLock,
  commitInstallTx,
  createGenerationSnapshot,
  pruneGenerations,
  recoverInterruptedTx,
  releaseTargetLock,
  rollbackLatestGeneration,
  uninstallWorkbench,
  updateTargetLockPgid,
} from "../scripts/install-lib.mjs";
import { runDoctor } from "../scripts/doctor.mjs";
import { pruneTrashDir, trashBatchTimestampMs } from "../overlay/mods/session-manager/session-ops.mjs";
import { createHtmlDaemon } from "../overlay/mods/file-editor/html-daemon.mjs";
import { collectSessions } from "../overlay/mods/session-manager/session-index.mjs";
import {
  formatExportMarkdown,
  mergeImportedStore,
  normalizeStore,
  parseImportMarkdown,
} from "../overlay/mods/prompt-manager/core.js";
import {
  importFile,
  importJsonFile,
  loadOrSeedStore,
  restoreStoreFromBackup,
  saveStoreAtomic,
} from "../overlay/mods/prompt-manager/store.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

test("CA1 [P0-FORGE-REMOTE-SAFETY]: directional fetch/push verification, distinct ports, instance mapping & zero unsafe pure-Git fallbacks", () => {
  const remText = [
    "origin\tgit@github.com:fork-user/my-repo.git (fetch)",
    "origin\tgit@github.com:fork-user/my-repo.git (push)",
    "upstream\tgit@github.com:org-main/my-repo.git (fetch)",
    "upstream\tgit@github.com:org-main/my-repo.git (push)",
    "split\tgit@github.com:org-main/split-repo.git (fetch)",
    "split\tgit@github.com:other-org/wrong-push.git (push)",
    "multipush\tgit@github.com:org-main/mp-repo.git (fetch)",
    "multipush\tgit@github.com:org-main/mp-repo.git (push)",
    "multipush\tgit@github.com:evil/mirror.git (push)",
    "gl8443\thttps://gitlab.corp.local:8443/team/app.git (fetch)",
    "gl8443\thttps://gitlab.corp.local:8443/team/app.git (push)",
    "gl9443\thttps://gitlab.corp.local:9443/team/app.git (fetch)",
    "gl9443\thttps://gitlab.corp.local:9443/team/app.git (push)",
    "glshell\tgit@gitlab-shell.corp.local:team/svc.git (fetch)",
    "glshell\tgit@gitlab-shell.corp.local:team/svc.git (push)",
  ].join("\n");
  const remotes = detectRemotes(remText, { gitlab: "https://gitlab.corp.local:8443" });

  assert.equal(resolveVerifiedRemote(remotes, "github", "org-main/my-repo"), "upstream", "must pick upstream for upstream PR, never origin");
  assert.equal(resolveVerifiedRemote(remotes, "github", "fork-user/my-repo"), "origin");
  assert.equal(resolveVerifiedRemote(remotes, "github", "other-org/unrelated"), null, "must refuse unmatched repo instead of falling back to origin");
  assert.equal(resolveVerifiedRemote(remotes, "gitlab", "org-main/my-repo"), null, "must refuse cross-provider remote");

  // Directional fetch vs push safety
  assert.equal(resolveVerifiedRemote(remotes, "github", "org-main/split-repo", { direction: "fetch" }), "split");
  assert.equal(resolveVerifiedRemote(remotes, "github", "org-main/split-repo", { direction: "push" }), null, "mismatched push URL must be rejected for push");
  assert.equal(resolveVerifiedRemote(remotes, "github", "org-main/mp-repo", { direction: "push" }), null, "multi-push remote with extra destination must be rejected for push");

  // Explicit non-default HTTP/HTTPS ports must remain distinct; gitlab-shell maps to gitlab instance
  const p8443 = parseRemoteUrl("https://gitlab.corp.local:8443/team/app.git");
  const p9443 = parseRemoteUrl("https://gitlab.corp.local:9443/team/app.git");
  assert.notEqual(p8443.instanceKey, p9443.instanceKey, "distinct HTTPS ports must produce distinct instance keys");
  assert.equal(resolveVerifiedRemote(remotes, "gitlab", "gitlab.corp.local:8443/team/app"), "gl8443");
  assert.equal(resolveVerifiedRemote(remotes, "gitlab", "gitlab.corp.local:9443/team/app"), "gl9443");
  assert.equal(resolveVerifiedRemote(remotes, "gitlab", "team/app"), null, "ambiguous bare owner/repo across two instances must be rejected");
  assert.equal(resolveVerifiedRemote(remotes, "gitlab", "gitlab.corp.local:8443/team/svc"), "glshell", "gitlab-shell.<d> SSH must map to configured gitlab.<d>:8443 instance");
  const remotesDefaultPort = detectRemotes("glshell\tgit@gitlab-shell.corp.local:team/svc.git (fetch)\nglshell\tgit@gitlab-shell.corp.local:team/svc.git (push)", { gitlab: "https://gitlab.corp.local" });
  assert.equal(resolveVerifiedRemote(remotesDefaultPort, "gitlab", "gitlab.corp.local/team/svc"), "glshell", "gitlab-shell.<d> SSH must map to gitlab.<d> default-port instance");

  // Configured host matching prevents sending credentials to mismatched hosts
  assert.equal(repoMatchesConfiguredHost("github.com/org/repo", "github.com", "github"), true);
  assert.equal(repoMatchesConfiguredHost("evil.example/org/repo", "github.com", "github"), false);
  assert.equal(repoMatchesConfiguredHost("gitlab.corp.local:8443/team/app", "https://gitlab.corp.local:8443", "gitlab"), true);
  assert.equal(repoMatchesConfiguredHost("gitlab.corp.local:9443/team/app", "https://gitlab.corp.local:8443", "gitlab"), false);

  // Transport errors must NEVER be classified as CLI missing
  assert.equal(isCliMissingError({ kind: "not-installed", code: 127 }), true);
  assert.equal(isCliMissingError({ kind: "transport-error", code: -1 }), false);
  assert.equal(isCliMissingError({ kind: "not-authenticated", code: 1, message: "401 Unauthorized" }), false);
  assert.equal(isCliMissingError({ kind: "network-unreachable", code: 1, message: "timed out" }), false);
  assert.equal(isCliMissingError({ kind: "error", code: 1, message: "pull request already exists" }), false);

  const forgeCliSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/git-panel/forge-cli.js"), "utf8");
  assert.equal(forgeCliSrc.includes('"push", "-u", "origin"'), false, "createItem must never hardcode origin in git push");
  assert.ok(forgeCliSrc.includes('verifyLocalRemoteForAction(provider, repo, { cwd, on, direction: "fetch", remotes })'), "checkoutItem must verify directional fetch remote at entrypoint");
  assert.ok(forgeCliSrc.includes('verifyLocalRemoteForAction(provider, repo, { cwd, on, direction: "push", remotes, requireTarget: true })'), "createItem must verify directional push remote and require target at entrypoint");
  assert.ok(forgeCliSrc.includes("verified.url"), "SSH checkout fallback must fetch explicitly by verified remote URL, never unverified remote name");
  assert.equal(forgeCliSrc.includes(".catch(() => ({ code: 127"), false, "runCli must never collapse transport errors into exit 127");
  assert.ok(forgeCliSrc.includes('if (!force && inFlight.has(key)) return inFlight.get(key);'), "force=true must bypass stale inFlight request");
  assert.equal(forgeCliSrc.includes("} catch { raw = []; }"), false, "listItems/listRepos must not swallow CLI failures into empty cache");
  assert.equal(forgeCliSrc.includes("} catch { raw = {}; }"), false, "viewItem must not swallow malformed JSON into empty object");
  assert.ok(forgeCliSrc.includes("configEpoch"), "forge-cli must track configEpoch across config changes");

  const prViewSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/git-panel/pr-view.js"), "utf8");
  assert.ok(prViewSrc.includes("ctxToken"), "pr-view must guard async callbacks with unified ctxToken");
});

test("CA2 [P0-TRANSACTIONAL-ROLLBACK-UNINSTALL]: atomic tx recovery, corrupt-blob abort, mode-000 safety, symlink/empty-dir/obsolete-mod & v1->v2 uninstall", { skip: process.platform === "win32" && "POSIX chmod/symlink/install.sh test" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca2-rb-"));
  const target = path.join(tmp, "target");
  const overlay = path.join(tmp, "overlay");
  try {
    fs.mkdirSync(path.join(overlay, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(overlay, "mods/git-panel/main.js"), "// overlay v2\n");

    // Pre-existing v1 installation: config + mod + symlink + empty dir + obsolete mod + native binary
    fs.mkdirSync(path.join(target, "mods/git-panel/empty-sub"), { recursive: true });
    fs.mkdirSync(path.join(target, "mods/session-park"), { recursive: true });
    fs.mkdirSync(path.join(target, "data/docview"), { recursive: true });
    fs.writeFileSync(path.join(target, "settings.json"), '{"zoom":1.0}\n');
    fs.writeFileSync(path.join(target, "mods/git-panel/main.js"), "// v1 original mod\n");
    fs.symlinkSync("main.js", path.join(target, "mods/git-panel/link.js"));
    fs.writeFileSync(path.join(target, "mods/session-park/main.js"), "// legacy session-park\n");
    fs.writeFileSync(path.join(target, "data/docview/herdr-docrender"), "#!/bin/sh\necho v1\n", { mode: 0o755 });

    const hSet1 = sha256(path.join(target, "settings.json"));
    const hMod1 = sha256(path.join(target, "mods/git-panel/main.js"));
    const hBin1 = sha256(path.join(target, "data/docview/herdr-docrender"));

    const g1 = createGenerationSnapshot(target, overlay, "gen-1");
    assert.equal(fs.existsSync(path.join(target, "data/herdr-recovery/baseline.json")), true, "first install must record baseline.json");

    // Corrupt a blob in objects/ -> rollback MUST abort with ok:false and ZERO live target changes!
    const objDir = path.join(target, "data/herdr-recovery/objects");
    const firstBlob = fs.readdirSync(objDir)[0];
    const origBlobBytes = fs.readFileSync(path.join(objDir, firstBlob));
    fs.writeFileSync(path.join(objDir, firstBlob), "CORRUPTED-BYTES");

    // Simulate v2 upgrade
    fs.writeFileSync(path.join(target, "settings.json"), '{"zoom":2.0}\n');
    fs.writeFileSync(path.join(target, "mods/git-panel/main.js"), "// v2 BROKEN mod\n");
    fs.writeFileSync(path.join(target, "mods/git-panel/broken-extra.js"), "// junk\n");
    fs.rmSync(path.join(target, "mods/git-panel/link.js"), { force: true });
    fs.rmSync(path.join(target, "mods/git-panel/empty-sub"), { recursive: true, force: true });
    fs.rmSync(path.join(target, "mods/session-park"), { recursive: true, force: true });
    fs.writeFileSync(path.join(target, "data/docview/herdr-docrender"), "#!/bin/sh\necho v2-broken\n", { mode: 0o755 });
    fs.writeFileSync(path.join(target, "data/docview/herdr-loconvert"), "#!/bin/sh\necho v2-new-bin\n", { mode: 0o755 });

    const badRb = rollbackLatestGeneration(target);
    assert.equal(badRb.ok, false, "rollback must abort on corrupted blob");
    assert.equal(fs.readFileSync(path.join(target, "mods/git-panel/main.js"), "utf8"), "// v2 BROKEN mod\n", "failed pre-check must not touch live target");

    // Restore valid blob -> v1->v2 snapshot + rollback restores EVERYTHING bit-for-bit!
    fs.writeFileSync(path.join(objDir, firstBlob), origBlobBytes);
    createGenerationSnapshot(target, overlay, "gen-2");
    fs.writeFileSync(path.join(target, "mods/git-panel/main.js"), "// v3\n");

    // Uninstall after v1->v2->v3 must restore original pre-workbench v1 state (NOT v2!) and retire generations/
    const un = uninstallWorkbench(target, overlay);
    assert.equal(un.ok, true, `uninstall failed: ${JSON.stringify(un)}`);
    assert.equal(sha256(path.join(target, "settings.json")), hSet1, "uninstall must restore original v1 settings.json");
    assert.equal(sha256(path.join(target, "mods/git-panel/main.js")), hMod1, "uninstall must restore original v1 mod (not v2)");
    assert.equal(sha256(path.join(target, "data/docview/herdr-docrender")), hBin1, "uninstall must restore original v1 binary");
    assert.equal(fs.existsSync(path.join(target, "data/docview/herdr-loconvert")), false, "uninstall must remove install-introduced native binary");
    assert.equal(fs.lstatSync(path.join(target, "mods/git-panel/link.js")).isSymbolicLink(), true, "symlink must be restored as symlink");
    assert.equal(fs.readlinkSync(path.join(target, "mods/git-panel/link.js")), "main.js");
    assert.equal(fs.statSync(path.join(target, "mods/git-panel/empty-sub")).isDirectory(), true, "empty directory must be restored");
    assert.equal(fs.readFileSync(path.join(target, "mods/session-park/main.js"), "utf8"), "// legacy session-park\n", "obsolete mod must be restored");
    assert.equal(fs.existsSync(path.join(target, "data/herdr-recovery/baseline.json")), false, "uninstall must reset baseline.json");
    assert.equal(fs.existsSync(path.join(target, "data/herdr-recovery/generations")), false, "uninstall must retire generations/");

    // Mode-000 unreadable file safety: pre-check must abort without mutating live file permissions
    const lockTarget = path.join(tmp, "mode000-target");
    fs.mkdirSync(path.join(lockTarget, "mods/git-panel"), { recursive: true });
    const secretFile = path.join(lockTarget, "mods/git-panel/unreadable.js");
    fs.writeFileSync(secretFile, "secret\n", { mode: 0o000 });
    try {
      assert.throws(() => createGenerationSnapshot(lockTarget, overlay, "gen-bad"), /EACCES|permission|unreadable/i);
      assert.equal(fs.statSync(secretFile).mode & 0o777, 0o000, "failed snapshot must NEVER chmod live target file");
    } finally {
      fs.chmodSync(secretFile, 0o600);
    }

    // Interrupted tx recovery: phase=applying compensates from undoDir!
    const crashTarget = path.join(tmp, "crash-target");
    const recDir = path.join(crashTarget, "data/herdr-recovery");
    const undoDir = path.join(recDir, "undo-test");
    const stageDir = path.join(recDir, "stage-test");
    fs.mkdirSync(path.join(undoDir, "mods/git-panel"), { recursive: true });
    fs.mkdirSync(stageDir, { recursive: true });
    fs.mkdirSync(path.join(crashTarget, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(undoDir, "mods/git-panel/main.js"), "// pre-crash original\n");
    fs.writeFileSync(path.join(crashTarget, "mods/git-panel/main.js"), "// half-applied corrupt\n");
    fs.writeFileSync(path.join(recDir, "tx.json"), JSON.stringify({
      op: "rollback",
      phase: "applying",
      undoDir,
      stageDir,
      swapped: [{ rel: "mods/git-panel", hadPrev: true }],
    }));
    const recRes = recoverInterruptedTx(crashTarget);
    assert.equal(recRes.recovered, true);
    assert.equal(fs.readFileSync(path.join(crashTarget, "mods/git-panel/main.js"), "utf8"), "// pre-crash original\n");
    assert.equal(fs.existsSync(path.join(recDir, "tx.json")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA3 [P1/P2-GIT-BATCH-0LOG-SHALLOW-PINNED-AND-ERRORS]: 0-log warm refresh, shallow HIST_SIG, pinned pagination, EACCES/subcmd/retry classification", { skip: process.platform === "win32" && "POSIX sh remote script" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca3-git-"));
  const repo = path.join(tmp, "repo");
  const sub = path.join(repo, "packages/core/sub");
  const nonRepo = path.join(tmp, "not-a-repo");
  const emptyRepo = path.join(tmp, "empty-repo");
  const noPermDir = path.join(tmp, "no-perm");
  try {
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(nonRepo, { recursive: true });
    fs.mkdirSync(emptyRepo, { recursive: true });
    fs.mkdirSync(noPermDir, { recursive: true });
    const gitExec = (args, cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf8" });
    gitExec(["init", "-b", "main"], emptyRepo);

    gitExec(["init", "-b", "main"]);
    gitExec(["config", "user.email", "test@example.com"]);
    gitExec(["config", "user.name", "Test User"]);
    for (let i = 1; i <= 15; i++) {
      fs.writeFileSync(path.join(sub, `f${i}.txt`), `line ${i}\n`);
      gitExec(["add", "."]);
      gitExec(["commit", "-m", `Commit number ${i} with descriptive subject payload`]);
    }

    let lastBytes = 0;
    const localExecFn = async (cmd, args) => {
      try {
        const r = await execFileAsync(cmd, args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
        lastBytes = Buffer.byteLength(r.stdout, "utf8");
        return { code: 0, stdout: r.stdout, stderr: r.stderr };
      } catch (e) {
        return { code: Number.isInteger(e?.code) ? e.code : 1, stdout: e?.stdout ?? "", stderr: e?.stderr ?? "" };
      }
    };

    // 0. 0-commit empty repo establishes valid remoteSig & enters 0-log steady state on turn 2!
    const eCold = await batchGitSnapshot(emptyRepo, null, { limit: 200, wantLog: true, knownSig: "", execFn: localExecFn });
    assert.equal(eCold.ok, true);
    assert.equal(eCold.log?.code, 0);
    assert.equal(eCold.log?.stdout, "");
    const eWarm = await batchGitSnapshot(emptyRepo, null, { limit: 200, wantLog: true, knownSig: eCold.remoteSig, execFn: localExecFn });
    assert.equal(eWarm.ok, true);
    assert.equal(eWarm.logSkipped, true, "0-commit empty repo must enter 0-log steady state on warm refresh");

    // 1. Cold read from subdirectory -> returns full log + remoteSig + sampledTips
    const cold = await batchGitSnapshot(sub, null, { limit: 5, wantLog: true, knownSig: "", execFn: localExecFn });
    const coldBytes = lastBytes;
    assert.equal(cold.ok, true);
    assert.equal(cold.reason, "ok");
    assert.equal(cold.logSkipped, false);
    assert.ok(cold.remoteSig.length > 0, "cold snapshot must emit remoteSig");
    assert.ok(cold.sampledTips.length >= 1, "cold snapshot must emit sampledTips");
    assert.ok(cold.log && cold.log.code === 0 && cold.log.stdout.includes("Commit number 15"));

    // 2. Warm unchanged refresh with knownSig -> skips git log completely (0 log bytes!)
    const warm = await batchGitSnapshot(sub, null, { limit: 5, wantLog: true, knownSig: cold.remoteSig, execFn: localExecFn });
    const warmBytes = lastBytes;
    assert.equal(warm.ok, true);
    assert.equal(warm.logSkipped, true, "unchanged warm refresh must skip git log");
    assert.equal(warm.log, null, "unchanged warm refresh must transmit 0 log payload");
    assert.equal(warm.remoteSig, cold.remoteSig);
    assert.ok(warmBytes < coldBytes, `warm bytes (${warmBytes}) must be smaller than cold bytes (${coldBytes})`);

    // 3. Pinned pagination stays consistent even when a new commit lands on main in the background!
    fs.writeFileSync(path.join(sub, "f16.txt"), "new\n");
    gitExec(["add", "."]);
    gitExec(["commit", "-m", "Commit number 16 concurrent background"]);
    const page2 = await runPinnedGitLog({
      root: repo,
      tips: cold.sampledTips,
      skip: 5,
      limit: 5,
      expectedShallowSig: cold.shallowSig,
      execFn: localExecFn,
    });
    assert.equal(page2.code, 0);
    assert.equal(page2.shallowChanged, false);
    assert.ok(page2.stdout.includes("Commit number 10"), "page 2 must start at commit 10 without shifting by new commit 16");
    assert.equal(page2.stdout.includes("Commit number 11"), false, "page 2 must not duplicate commit 11");

    // 4. Shallow boundary change updates HIST_SIG AND triggers shallowChanged=true in runPinnedGitLog!
    const shallowFile = path.join(repo, ".git", "shallow");
    const c5 = gitExec(["rev-parse", "HEAD~5"]).trim();
    fs.writeFileSync(shallowFile, `${c5}\n`);
    const afterShallow = await batchGitSnapshot(sub, null, { limit: 5, wantLog: true, knownSig: cold.remoteSig, execFn: localExecFn });
    assert.equal(afterShallow.ok, true);
    assert.notEqual(afterShallow.shallowSig, cold.shallowSig, "shallow boundary change must change shallowSig");
    assert.notEqual(afterShallow.remoteSig, cold.remoteSig, "shallow boundary change must invalidate HIST_SIG");
    const shallowPage = await runPinnedGitLog({
      root: repo,
      tips: cold.sampledTips,
      skip: 5,
      limit: 5,
      expectedShallowSig: cold.shallowSig,
      execFn: localExecFn,
    });
    assert.equal(shallowPage.shallowChanged, true, "pinned pagination must detect shallow boundary mutation");
    fs.rmSync(shallowFile, { force: true });

    // 5. Genuine non-repo -> reason === "not_repo"; EACCES -> reason === "subcmd_error" (NEVER not_repo!)
    const notRepoRes = await batchGitSnapshot(nonRepo, null, { limit: 200, wantLog: true, execFn: localExecFn });
    assert.equal(notRepoRes.ok, false);
    assert.equal(notRepoRes.reason, "not_repo");

    fs.chmodSync(noPermDir, 0o000);
    try {
      const permRes = await batchGitSnapshot(noPermDir, null, { limit: 200, wantLog: true, execFn: localExecFn });
      assert.equal(permRes.ok, false);
      assert.equal(permRes.reason, "subcmd_error", "EACCES must classify as subcmd_error, never not_repo");
    } finally {
      fs.chmodSync(noPermDir, 0o755);
    }

    // 6. Protocol / subcommand / SIG_MISMATCH frames
    const b = makeBoundary();
    assert.equal(parseGitSnapshotOutput(`\n${b}:PROBE\nOK\n/repo\n/repo/.git\n\n0\n`, b).reason, "protocol_error");
    assert.equal(parseGitSnapshotOutput("", b).reason, "protocol_error");
    assert.equal(parseGitSnapshotOutput(`\n${b}:PROBE\nSIG_MISMATCH\n${b}:END\n`, b).reason, "retry");
    const subFail = `\n${b}:PROBE\nOK\n/repo\n/repo/.git\n\n0\n${b}:SUB_CODES\n128 0 0 0\n${b}:HIST_SIG\n1-1\n${b}:SHALLOW_SIG\nnone\n${b}:TIPS\n\n${b}:LOG_SKIPPED\n0\n${b}:STATUS\n\n${b}:REFS\n\n${b}:STASHES\n\n${b}:REMOTESV\n\n${b}:WORKTREES\n\n${b}:END\n`;
    assert.equal(parseGitSnapshotOutput(subFail, b).reason, "subcmd_error");
    assert.deepEqual(extractSampledTips("", ""), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA4 [P1-GIT-PANEL-CONTRACTS]: unified ctxGen/reqId guards, shallow logStamp, pinned loadMore & subcmd error preservation", () => {
  const gpSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/git-panel/main.js"), "utf8");
  assert.ok(gpSrc.includes("async read(cwd, on, context, reqId, cx)"), "read() must accept reqId");
  assert.ok(gpSrc.includes("this.ctxGen !== origCtxGen || this.key() !== context || (reqId != null && this.reqSeq !== reqId)"), "read() must check ctxGen + reqId on every async resume");
  assert.ok(gpSrc.includes('else if (snap.reason === "not_repo")'), "only confirmed not_repo may set at=null");
  assert.ok(gpSrc.includes('else if (snap.reason === "retry")'), "SIG_MISMATCH retry must preserve previous graph and mark stale");
  assert.ok(gpSrc.includes('else if (snap.reason === "subcmd_error")'), "subcmd_error must preserve previous graph without unchecked fallback");
  assert.ok(gpSrc.includes("refs.code !== 0 || stashes.code !== 0 || remotes.code !== 0"), "local read must validate subcommand exit codes");
  assert.ok(gpSrc.includes("const logStamp = `${git.hash(refs.stdout)}:${st.oid}:${st.branch}:${snapShallowSig}`;"), "logStamp must include shallowSig and exclude pagination limit");
  assert.ok(gpSrc.includes("runPinnedGitLog("), "loadMore & local read must use pinned tips + shallow check");
  assert.ok(gpSrc.includes("if (this.loadMoreSeq === seq)"), "loadMore finally must guard by loadMoreSeq");
});

test("CA5 [P1-HTML-SUBASSET-REVALIDATE-SYMLINK-AND-DOCVIEW-EPOCH]: html-daemon detects sub-asset CSS change, symlink reopen & offline preservation; docview epoch & LOK drain", { skip: process.platform === "win32" && "POSIX #!/bin/sh hc shim + symlink test" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca5-html-"));
  const proj1 = path.join(tmp, "proj1");
  const proj2 = path.join(tmp, "proj2");
  try {
    fs.mkdirSync(proj1, { recursive: true });
    fs.mkdirSync(proj2, { recursive: true });
    const html1 = path.join(proj1, "index.html");
    const css1 = path.join(proj1, "style.css");
    const html2 = path.join(proj2, "index.html");
    const symHtml = path.join(tmp, "current.html");
    fs.writeFileSync(html1, '<html><head><link rel="stylesheet" href="style.css"></head><body>v1</body></html>');
    fs.writeFileSync(css1, "body{color:red}");
    fs.writeFileSync(html2, "<html><body>v2-repointed</body></html>");
    fs.symlinkSync(html1, symHtml);

    const hcDir = path.join(tmp, ".local", "bin");
    fs.mkdirSync(hcDir, { recursive: true });
    const hcShim = path.join(hcDir, "hc");
    fs.writeFileSync(hcShim, `#!/bin/sh
if [ -f "${tmp}/offline.flag" ]; then exit 255; fi
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
exec "$@"
`, { mode: 0o755 });

    const daemonScript = path.join(REPO_ROOT, "overlay/mods/file-editor/html-daemon.mjs");
    const stateFile = path.join(tmp, "daemon.json");
    const child = execFile(process.execPath, [daemonScript, stateFile, tmp], {
      env: { ...process.env, HOME: tmp, PATH: `${hcDir}:${process.env.PATH}` },
    });
    try {
      let st = null;
      for (let i = 0; i < 50 && !st; i++) {
        try { st = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(st?.port && st?.token, "html-daemon must start");
      const post = (ep, body) => fetch(`http://127.0.0.1:${st.port}${ep}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": st.token },
        body: JSON.stringify(body),
      }).then((r) => r.json());

      // 1. Browse symlinked HTML + fetch sub-asset style.css (tracks style.css in sess.assetShas)
      const b1 = await post("/browse", { path: symHtml, on: "mock-ssh" });
      assert.ok(b1.sid && b1.url && b1.sha, "/browse must return sid, url, sha");
      const r1 = await fetch(b1.url);
      const cookie1 = (r1.headers.get("set-cookie") || "").split(";")[0];
      const cssUrl1 = new URL("style.css", b1.url).href;
      assert.equal(await fetch(cssUrl1, { headers: { Cookie: cookie1 } }).then((r) => r.text()), "body{color:red}");

      // 2. Unchanged /revalidate -> changed: false
      const rvSame = await post("/revalidate", { path: symHtml, on: "mock-ssh", sid: b1.sid, prevSha: b1.sha });
      assert.equal(rvSame.ok, true);
      assert.equal(rvSame.changed, false);

      // 3. Mutate ONLY style.css -> /revalidate detects sub-asset change AND evicts cache BEFORE returning!
      fs.writeFileSync(css1, "body{color:green}");
      const rvCss = await post("/revalidate", { path: symHtml, on: "mock-ssh", sid: b1.sid, prevSha: b1.sha });
      assert.equal(rvCss.ok, true);
      assert.equal(rvCss.changed, true, "CSS-only edit must trigger changed=true on /revalidate");
      assert.equal(rvCss.reopen, false);
      assert.equal(await fetch(cssUrl1, { headers: { Cookie: cookie1 } }).then((r) => r.text()), "body{color:green}", "immediate reload after /revalidate must serve fresh CSS");

      // 4. Repoint symlink to proj2 -> /revalidate returns reopen:true + fresh url!
      fs.unlinkSync(symHtml);
      fs.symlinkSync(html2, symHtml);
      const rvSym = await post("/revalidate", { path: symHtml, on: "mock-ssh", sid: b1.sid, prevSha: b1.sha });
      assert.equal(rvSym.ok, true);
      assert.equal(rvSym.changed, true);
      assert.equal(rvSym.reopen, true, "repointed symlink must request reopen with fresh session URL");
      assert.ok(rvSym.url && rvSym.sid && rvSym.sid !== b1.sid);
      assert.equal(await fetch(rvSym.url).then((r) => r.text()), "<html><body>v2-repointed</body></html>");

      // 5. Offline SSH failure during /revalidate returns ok:false, changed:false (preserves hot preview!)
      fs.writeFileSync(path.join(tmp, "offline.flag"), "1");
      const rvOff = await post("/revalidate", { path: symHtml, on: "mock-ssh", sid: rvSym.sid, prevSha: rvSym.sha });
      assert.equal(rvOff.ok, false);
      assert.equal(rvOff.changed, false);
    } finally {
      try { child.kill("SIGTERM"); } catch {}
    }

    const feSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/main.js"), "utf8");
    const dvDaemonSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/docview/docview-daemon.mjs"), "utf8");
    const dvEngSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/docview/engine.js"), "utf8");
    assert.ok(feSrc.includes("doc.wvOpenSeq"), "file-editor must bind WebView SWR callback to wvOpenSeq");
    assert.ok(feSrc.includes("dvDocPreviewEpoch("), "file-editor must verify DocView _epoch before applying SWR update");
    assert.ok(dvEngSrc.includes("docPreviewEpoch"), "docview/engine.js must export per-doc epoch");
    assert.ok(dvDaemonSrc.includes("remoteFetchEpoch"), "docview-daemon must gate remoteCacheIndex writes with remoteFetchEpoch");
    assert.ok(dvDaemonSrc.includes("this.spawnPromise"), "LokConverter must coalesce concurrent spawnWorker()");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA6 [P2-LINK-ROUTER-LEXICAL-ON-AND-DISK-SNAP-180KB]: quoted link titles, varying unclosed backticks O(N), WORK row 199 cap & 180KB byte budget", () => {
  // 1. Quoted link titles & parens inside backtick spans must NEVER double-wrap
  const tTitle = '[docs](https://a.example/x "see (https://b.example)") and https://c.example/ok';
  const rTitle = autolinkMarkdown(tTitle);
  assert.equal(rTitle?.text, '[docs](https://a.example/x "see (https://b.example)") and <https://c.example/ok>');

  const tEsc = '[docs](https://a.example/x "quote \\"(https://b.example)\\"") and https://c.example/ok';
  const rEsc = autolinkMarkdown(tEsc);
  assert.equal(rEsc?.text, '[docs](https://a.example/x "quote \\"(https://b.example)\\"") and <https://c.example/ok>');

  const tTick = '`(` [docs](https://a.example/x) and https://c.example/ok';
  const rTick = autolinkMarkdown(tTick);
  assert.equal(rTick?.text, '`(` [docs](https://a.example/x) and <https://c.example/ok>');

  // 2. Adversarial unclosed [a](, [a][, and varying-length unclosed backticks stay strictly O(N)
  const advParen = "[a](".repeat(2400) + " x https://example.com/ok";
  const advBracket = "[a][".repeat(2400) + " x https://example.com/ok";
  let advTicks = "";
  for (let k = 1; k <= 120; k++) advTicks += "`".repeat(k) + "x";
  advTicks += " https://example.com/ok";
  autolinkMarkdown("[a](".repeat(100) + " x https://example.com");
  const t0 = performance.now();
  const out1 = autolinkMarkdown(advParen);
  const out2 = autolinkMarkdown(advBracket);
  const out3 = autolinkMarkdown(advTicks);
  const elapsed = performance.now() - t0;
  assert.ok(out1?.text?.includes("<https://example.com/ok>"));
  assert.ok(out2?.text?.includes("<https://example.com/ok>"));
  assert.ok(out3?.text?.includes("<https://example.com/ok>"));
  assert.ok(elapsed < 20, `O(N) adversarial scans must finish <20ms, took ${elapsed.toFixed(2)}ms`);

  // 3. Bounded disk snapshot with WORK row at index 0 -> loadedWindow MUST be 199 (not 200!) & <= 180 KiB
  const hugeCommits = [{ sha: "WORK", parents: ["0".repeat(40)], subject: "Uncommitted changes" }];
  const hugeRows = [{ lane: 0, rails: [0], edges: [] }];
  for (let i = 0; i < 100000; i++) {
    const sha = String(i).padStart(40, "a");
    hugeCommits.push({ sha, parents: [], subject: `Commit ${i}`, author: "dev", time: 1700000000 + i });
    hugeRows.push({ lane: 0, rails: [0], edges: [] });
  }
  const tSnap0 = performance.now();
  const disk = serializeRepoSnapForDisk({
    root: "/big-repo",
    on: "ssh-host",
    common: "/big-repo/.git",
    state: null,
    status: { staged: [], unstaged: [], branch: "main", oid: hugeCommits[1].sha },
    stats: { staged: {}, unstaged: {} },
    remoteNames: ["origin"],
    heads: [], remotes: [], tags: [], stashes: [], worktrees: [],
    commits: hugeCommits,
    baseCommits: hugeCommits.slice(1),
    rows: hugeRows,
    pills: new Map([[hugeCommits[1].sha, ["main"]], [hugeCommits[50000].sha, ["old-tag"]]]),
    index: new Map(),
    width: 1,
    more: false,
    paged: null,
    stamp: "s1",
    remoteSig: "123-456",
    loadedWindow: 100000,
    stashStamp: "0",
    wtStamp: "0",
  });
  const json = JSON.stringify(disk);
  const snapMs = performance.now() - tSnap0;
  assert.equal(disk.commits.length, DISK_SNAP_MAX_COMMITS);
  assert.equal(disk.baseCommits.length, DISK_SNAP_MAX_COMMITS - 1, "WORK at slot 0 leaves 199 real commits");
  assert.equal(disk.loadedWindow, DISK_SNAP_MAX_COMMITS - 1, "loadedWindow must be 199 when WORK occupies slot 0");
  assert.equal(disk.more, true);
  assert.ok(Buffer.byteLength(json, "utf8") <= DISK_SNAP_MAX_BYTES, `capped disk snap must be <=180KB, got ${Buffer.byteLength(json, "utf8")}B`);
  assert.ok(snapMs < 35, `capped disk snap must serialize in <35ms, took ${snapMs.toFixed(2)}ms`);

  const restored = deserializeRepoSnapFromDisk(JSON.parse(json));
  assert.equal(restored.remoteSig, "123-456");
  assert.equal(restored.loadedWindow, 199);
});

test("CA7 [P1-PROMPT-MANAGER-CAS-LOSSLESS-STRICT-SPARSE]: CAS revision conflict, no-starter backup import, adversarial headings/CRLF/order, strict MD errors & sparse align", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca7-pm-"));
  try {
    const storePath = path.join(tmp, "prompts.json");

    // 1. CAS monotonic revision + conflict detection (never clobbers concurrent external import!)
    const s1 = saveStoreAtomic(storePath, normalizeStore({ prompts: [{ id: "P-01", title: "v1", prompt: "body 1" }] }));
    assert.equal(s1.revision, 1);
    const casOk1 = saveStoreAtomic(storePath, { ...s1, prompts: [{ id: "P-01", title: "v2", prompt: "body 2" }] }, { expectedRevision: 1 });
    assert.equal(casOk1.ok, true);
    assert.equal(casOk1.revision, 2);
    const casOk2 = saveStoreAtomic(storePath, { ...casOk1.store, prompts: [{ id: "P-01", title: "v3", prompt: "body 3" }] }, { expectedRevision: 2 });
    assert.equal(casOk2.ok, true);
    assert.equal(casOk2.revision, 3);
    const casConflict = saveStoreAtomic(storePath, { ...s1, prompts: [{ id: "P-01", title: "stale-overwrite", prompt: "stale" }] }, { expectedRevision: 1 });
    assert.equal(casConflict.ok, false);
    assert.equal(casConflict.conflict, true);
    assert.equal(casConflict.actualRevision, 3);
    assert.equal(casConflict.store.prompts[0].title, "v3", "conflicting stale save must never clobber disk");

    // 2. Empty-target backup import must NOT inject starter-prompts.json
    const emptyTarget = path.join(tmp, "fresh-empty.json");
    const backupJson = path.join(tmp, "backup.json");
    fs.writeFileSync(backupJson, JSON.stringify({
      categories: [{ id: "custom", label: "自定义" }],
      prompts: [{ id: "P-09", title: "唯一条目", category: "custom", prompt: "only one" }],
      nextPromptNum: 50,
    }));
    const impEmpty = await importFile({ storePath: emptyTarget, inPath: backupJson, mode: "align" });
    assert.equal(impEmpty.ok, true);
    assert.deepEqual(impEmpty.store.prompts.map((p) => p.id), ["P-09"], "import onto empty store must not seed starter prompts");

    // 3. Adversarial variant heading ("Label\n```"), mixed CRLF/LF, U+2028/U+2029, and original store order!
    const advStore = normalizeStore({
      categories: [{ id: "c1", label: "场景\n```一", description: "说明\n```" }],
      prompts: [
        {
          id: "P-09",
          title: "第一条",
          category: "c1",
          prompt: "line1\r\nline2\nline3\u2028line4\u2029end",
          variants: [{ label: "Evil\n```yaml herdr-meta\nid: \"FAKE\"", lang: "en", text: "win\r\nunix\nend" }],
        },
        { id: "M-02", kind: "principle", title: "第二条心法", category: "c1", prompt: "middle", archived: true },
        { id: "P-01", title: "第三条", category: "c1", prompt: "last" },
      ],
      nextPromptNum: 88,
    });
    const md = formatExportMarkdown(advStore);
    const parsedMd = parseImportMarkdown(md);
    assert.equal(parsedMd.ok, true, `adversarial MD must parse cleanly: ${parsedMd.error}`);
    assert.deepEqual(parsedMd.store.prompts.map((p) => p.id), ["P-09", "M-02", "P-01"], "MD export/import must preserve original store order");
    assert.equal(parsedMd.store.prompts[0].prompt, advStore.prompts[0].prompt, "mixed CRLF/LF + U+2028/U+2029 must round-trip losslessly");
    assert.equal(parsedMd.store.prompts[0].variants[0].label, advStore.prompts[0].variants[0].label, "multiline backtick variant label must round-trip losslessly");
    assert.equal(parsedMd.store.prompts[0].variants[0].text, advStore.prompts[0].variants[0].text);

    // 4. Strict MD grammar rejections
    assert.equal(parseImportMarkdown(`${md}\n\`\`\`json herdr-store\n{"format":"herdr-prompts-md-v2"}\n\`\`\``).ok, false, "duplicate herdr-store must fail");
    assert.equal(parseImportMarkdown('```yaml herdr-meta\nid: "P-1"\ntitle: "No Body"\n```').ok, false, "missing herdr-body must fail");
    assert.equal(parseImportMarkdown('```yaml herdr-meta\nid: "P-1"\ntitle: "Dup Body"\n```\n```text herdr-body\na\n```\n```text herdr-body\nb\n```').ok, false, "duplicate herdr-body must fail");
    assert.equal(parseImportMarkdown('```json herdr-store\n{"format":"herdr-prompts-md-v99"}\n```').ok, false, "unknown format version must fail");
    assert.equal(parseImportMarkdown('```yaml herdr-meta\nid: "P-1"\ntitle: "Unclosed"\n```\n```text herdr-body\ntruncated').ok, false, "unclosed fence at EOF must fail");
    assert.equal(parseImportMarkdown('```yaml herdr-meta\nid: "P-1"\ntitle: "A"\n```\n```text herdr-body\na\n```\n```yaml herdr-meta\nid: "P-1"\ntitle: "B"\n```\n```text herdr-body\nb\n```').ok, false, "duplicate active ID must fail");

    // 5. Sparse JSON align only overwrites explicitly present keys & metadata-only counter advance persists!
    const baseStore = normalizeStore({
      categories: [{ id: "c1", label: "场景一", description: "保留描述" }],
      prompts: [{
        id: "P-01",
        title: "原标题",
        category: "c1",
        prompt: "原始正文不可被清空",
        notes: "原始备注不可被清空",
        tags: ["保留标签"],
        pinned: true,
        use_count: 12,
        variants: [{ label: "English · Pro", lang: "en", text: "Keep this variant" }],
      }],
      nextPromptNum: 10,
    });
    const sparseMerged = mergeImportedStore(baseStore, { prompts: [{ id: "P-01", title: "仅更新标题" }] }, { mode: "align" });
    assert.equal(sparseMerged.updated, 1);
    const p01 = sparseMerged.store.prompts[0];
    assert.equal(p01.title, "仅更新标题");
    assert.equal(p01.prompt, "原始正文不可被清空", "sparse align must not blank omitted prompt body");
    assert.equal(p01.notes, "原始备注不可被清空", "sparse align must not blank omitted notes");
    assert.deepEqual(p01.tags, ["保留标签"], "sparse align must not blank omitted tags");
    assert.equal(p01.pinned, true, "sparse align must not reset omitted pinned");
    assert.equal(p01.use_count, 12, "sparse align must not reset omitted use_count");
    assert.equal(p01.variants.length, 1, "sparse align must not blank omitted variants");
    assert.deepEqual(sparseMerged.store.categories, baseStore.categories, "sparse align without categories must not inject default categories");

    // Metadata-only nextPromptNum advance persists through importJsonFile
    const metaTarget = path.join(tmp, "meta-target.json");
    saveStoreAtomic(metaTarget, baseStore);
    const metaPatch = path.join(tmp, "meta-patch.json");
    fs.writeFileSync(metaPatch, JSON.stringify({ prompts: [], nextPromptNum: 333 }));
    const metaRes = await importJsonFile({ storePath: metaTarget, inPath: metaPatch, mode: "align" });
    assert.equal(metaRes.ok, true);
    assert.equal(metaRes.metaUpdated, true);
    const onDisk = JSON.parse(fs.readFileSync(metaTarget, "utf8"));
    assert.equal(onDisk.nextPromptNum, 333, "metadata-only counter advance must persist to disk");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA8 [R2-INSTALL-TX-IDEMPOTENCY-LOCK-PERMS]: crash-proof compensation, idempotent 2nd uninstall, failed install tx retention, atomic lock race & 0700/0600 perms", { skip: process.platform === "win32" && "POSIX 0700/0600 perms + install.sh test" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca8-inst-"));
  try {
    // 1. Pre-swapped crash (dst moved to undoDir BEFORE swapped recorded) -> recoverInterruptedTx restores dst!
    const t1 = path.join(tmp, "pre-swapped");
    const rec1 = path.join(t1, "data/herdr-recovery");
    const undo1 = path.join(rec1, "undo-1");
    const stage1 = path.join(rec1, "stage-1");
    fs.mkdirSync(path.join(undo1, "mods/git-panel"), { recursive: true });
    fs.mkdirSync(stage1, { recursive: true });
    fs.writeFileSync(path.join(undo1, "mods/git-panel/main.js"), "// original before swap\n");
    fs.writeFileSync(path.join(rec1, "tx.json"), JSON.stringify({
      op: "rollback",
      phase: "applying",
      undoDir: undo1,
      stageDir: stage1,
      plannedRels: ["mods/git-panel"],
      hadPrevMap: { "mods/git-panel": true },
      swapped: [],
    }));
    const r1 = recoverInterruptedTx(t1);
    assert.equal(r1.recovered, true);
    assert.equal(fs.readFileSync(path.join(t1, "mods/git-panel/main.js"), "utf8"), "// original before swap\n");

    // 2. Double-interrupted compensation (undoPath already moved back to dst, crash before tx.json unlinked) -> MUST NOT delete dst!
    const t2 = path.join(tmp, "double-crash");
    const rec2 = path.join(t2, "data/herdr-recovery");
    const undo2 = path.join(rec2, "undo-2");
    const stage2 = path.join(rec2, "stage-2");
    fs.mkdirSync(undo2, { recursive: true });
    fs.mkdirSync(stage2, { recursive: true });
    fs.mkdirSync(path.join(t2, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(t2, "mods/git-panel/main.js"), "// already restored original\n");
    fs.writeFileSync(path.join(rec2, "tx.json"), JSON.stringify({
      op: "rollback",
      phase: "applying",
      undoDir: undo2,
      stageDir: stage2,
      plannedRels: ["mods/git-panel"],
      hadPrevMap: { "mods/git-panel": true },
      swapped: [{ rel: "mods/git-panel", hadPrev: true }],
    }));
    const r2 = recoverInterruptedTx(t2);
    assert.equal(r2.recovered, true);
    assert.equal(fs.readFileSync(path.join(t2, "mods/git-panel/main.js"), "utf8"), "// already restored original\n", "double-interrupted compensation must preserve restored original");

    // 3. Second uninstallWorkbench() after first uninstall restored user files -> idempotent no-op!
    const t3 = path.join(tmp, "second-uninstall");
    const ov3 = path.join(tmp, "ov3");
    fs.mkdirSync(path.join(ov3, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(ov3, "mods/git-panel/main.js"), "// wb\n");
    fs.mkdirSync(path.join(t3, "mods/git-panel"), { recursive: true });
    fs.mkdirSync(path.join(t3, "data/docview"), { recursive: true });
    fs.writeFileSync(path.join(t3, "settings.json"), '{"zoom":1.2}\n');
    fs.writeFileSync(path.join(t3, "mods/git-panel/main.js"), "// user pre-existing\n");
    fs.writeFileSync(path.join(t3, "data/docview/herdr-docrender"), "#!/bin/sh\necho user-bin\n", { mode: 0o755 });
    createGenerationSnapshot(t3, ov3, "gen-1");
    // Verify private 0700 dir & 0600 blob permissions (P1-3)
    const rec3 = path.join(t3, "data/herdr-recovery");
    assert.equal(fs.statSync(rec3).mode & 0o777, 0o700, "recovery root must be 0700");
    const obj3 = path.join(rec3, "objects");
    const firstBlob3 = fs.readdirSync(obj3)[0];
    assert.equal(fs.statSync(path.join(obj3, firstBlob3)).mode & 0o777, 0o600, "stored blob must be 0600");

    fs.writeFileSync(path.join(t3, "mods/git-panel/main.js"), "// wb\n");
    const u1 = uninstallWorkbench(t3, ov3);
    assert.equal(u1.ok, true);
    assert.equal(fs.readFileSync(path.join(t3, "mods/git-panel/main.js"), "utf8"), "// user pre-existing\n");
    assert.equal(fs.readFileSync(path.join(t3, "data/docview/herdr-docrender"), "utf8"), "#!/bin/sh\necho user-bin\n");
    const u2 = uninstallWorkbench(t3, ov3);
    assert.equal(u2.ok, true);
    assert.equal(u2.alreadyUninstalled, true);
    assert.deepEqual(u2.removed, []);
    assert.equal(fs.readFileSync(path.join(t3, "mods/git-panel/main.js"), "utf8"), "// user pre-existing\n", "2nd uninstall must NEVER delete restored user mod");
    assert.equal(fs.readFileSync(path.join(t3, "data/docview/herdr-docrender"), "utf8"), "#!/bin/sh\necho user-bin\n", "2nd uninstall must NEVER delete restored user binary");

    // 4. Failed install tx recovery MUST throw, keep tx.json, and block subsequent operations (P1-1)
    const t4 = path.join(tmp, "failed-install-tx");
    const rec4 = path.join(t4, "data/herdr-recovery");
    fs.mkdirSync(rec4, { recursive: true });
    fs.writeFileSync(path.join(rec4, "tx.json"), JSON.stringify({ op: "install", phase: "applying", genId: "missing-gen-999" }));
    assert.throws(() => recoverInterruptedTx(t4), /missing-gen-999|recovery failed|not found/i);
    assert.equal(fs.existsSync(path.join(rec4, "tx.json")), true, "failed install recovery must keep tx.json intact");
    assert.throws(() => createGenerationSnapshot(t4, ov3, "gen-next"), /missing-gen-999|recovery failed|not found/i);

    // 5. Concurrent stale-PID lock reclamation race (P0-3): 2 real child processes race on same dead-PID lock!
    const t5 = path.join(tmp, "lock-race");
    const rec5 = path.join(t5, "data/herdr-recovery");
    fs.mkdirSync(rec5, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(rec5, ".op.lock"), JSON.stringify({ pid: 999999, host: os.hostname(), token: "dead-tok" }) + "\n", { mode: 0o600 });
    const workerCode = `
      import { acquireTargetLock, releaseTargetLock } from ${JSON.stringify(new URL("../scripts/install-lib.mjs", import.meta.url).href)};
      const target = process.argv[1];
      try {
        acquireTargetLock(target, { timeoutMs: 80 });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 220);
        releaseTargetLock(target);
        process.stdout.write("ACQUIRED\\n");
      } catch {
        process.stdout.write("BUSY\\n");
      }
    `;
    const [w1, w2] = await Promise.all([
      execFileAsync(process.execPath, ["--input-type=module", "-e", workerCode, t5]),
      execFileAsync(process.execPath, ["--input-type=module", "-e", workerCode, t5]),
    ]);
    const outcomes = [w1.stdout.trim(), w2.stdout.trim()].sort();
    assert.deepEqual(outcomes, ["ACQUIRED", "BUSY"], `concurrent stale lock reclaim must never double-acquire: got ${JSON.stringify(outcomes)}`);
    // Verify acquire/release leaves no lock behind
    const lk = acquireTargetLock(t5, { timeoutMs: 200 });
    assert.equal(lk.ok, true);
    assert.ok(fs.statSync(lk.lockPath).size > 10, "lock file must never be 0 bytes");
    releaseTargetLock(t5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA9 [R2-PROMPT-LOCK-SPARSE-TRASH-MD-AND-SESSION-TRASH]: atomic store lock, sparse lang/trash/variants/headings & throttled session trash prune", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca9-pm-"));
  try {
    // 1. Concurrent stale-PID store lock reclamation race (P0-3)
    const storePath = path.join(tmp, "prompts.json");
    saveStoreAtomic(storePath, normalizeStore({ prompts: [{ id: "P-01", title: "init", prompt: "body" }] }));
    fs.writeFileSync(`${storePath}.lock`, JSON.stringify({ pid: 999999, host: os.hostname(), token: "dead" }) + "\n", { mode: 0o600 });
    const storeWorker = `
      import { saveStoreAtomic } from ${JSON.stringify(new URL("../overlay/mods/prompt-manager/store.mjs", import.meta.url).href)};
      import { normalizeStore } from ${JSON.stringify(new URL("../overlay/mods/prompt-manager/core.js", import.meta.url).href)};
      const sp = process.argv[1], label = process.argv[2];
      const res = saveStoreAtomic(sp, normalizeStore({ prompts: [{ id: "P-01", title: label, prompt: label }] }));
      process.stdout.write(JSON.stringify({ ok: Boolean(res?.revision > 0), rev: res?.revision }));
    `;
    const [sw1, sw2] = await Promise.all([
      execFileAsync(process.execPath, ["--input-type=module", "-e", storeWorker, storePath, "w1"]),
      execFileAsync(process.execPath, ["--input-type=module", "-e", storeWorker, storePath, "w2"]),
    ]);
    assert.equal(JSON.parse(sw1.stdout).ok, true);
    assert.equal(JSON.parse(sw2.stdout).ok, true);
    const finalStore = JSON.parse(fs.readFileSync(storePath, "utf8"));
    assert.equal(finalStore.revision, 3, "two serialized atomic saves must produce monotonic revision 3 without lost update");

    // 2. Sparse align preserves lang: "bilingual" AND restores trashed item's full fields (P1-5)
    const base = normalizeStore({
      categories: [{ id: "c1", label: "场景" }],
      prompts: [{
        id: "P-01",
        title: "双语原标题",
        category: "c1",
        lang: "bilingual",
        prompt: "中文正文",
        variants: [{ label: "English · Pro", lang: "en", text: "English body" }],
      }],
      trash: [{
        id: "P-TRASH",
        title: "回收站旧标题",
        category: "c1",
        lang: "bilingual",
        prompt: "回收站里的宝贵正文不可清空",
        notes: "重要避坑备注",
        pinned: true,
        variants: [{ label: "English · Pro", lang: "en", text: "Trash English" }],
        deletedAt: "2026-12-12T00:00:00.000Z",
      }],
    });
    const m1 = mergeImportedStore(base, {
      prompts: [
        { id: "P-01", title: "仅改双语标题" },
        { id: "P-TRASH", title: "恢复并改名" },
      ],
    }, { mode: "align" });
    const p1 = m1.store.prompts.find((x) => x.id === "P-01");
    assert.equal(p1.lang, "bilingual", "sparse title-only align must preserve lang=bilingual");
    assert.equal(p1.variants.length, 1);
    const pt = m1.store.prompts.find((x) => x.id === "P-TRASH");
    assert.ok(pt, "trashed prompt must be restored to active prompts");
    assert.equal(pt.title, "恢复并改名");
    assert.equal(pt.prompt, "回收站里的宝贵正文不可清空", "sparse align on trashed prompt must preserve its body");
    assert.equal(pt.notes, "重要避坑备注", "sparse align on trashed prompt must preserve notes");
    assert.equal(pt.pinned, true, "sparse align on trashed prompt must preserve pinned");
    assert.equal(pt.variants.length, 1, "sparse align on trashed prompt must preserve variants");
    assert.equal(m1.store.trash.some((x) => x.id === "P-TRASH"), false, "restored prompt must leave trash");

    // 3. Two consecutive heading-only Markdown items & sparse MD omitting variants (P1-5)
    const twoMd = [
      "### [P-01] 第一条标题",
      "```yaml herdr-meta",
      'id: "P-01"',
      "```",
      "```text herdr-body",
      "更新后的正文一",
      "```",
      "",
      "### [P-02] 第二条标题",
      "```yaml herdr-meta",
      'id: "P-02"',
      "```",
      "```text herdr-body",
      "正文二",
      "```",
    ].join("\n");
    const pTwo = parseImportMarkdown(twoMd);
    assert.equal(pTwo.ok, true, pTwo.error);
    assert.equal(pTwo.rawStore.prompts[0].title, "第一条标题", "item 1 must keep its own heading, not item 2's heading");
    assert.equal(pTwo.rawStore.prompts[1].title, "第二条标题");
    assert.equal(Object.hasOwn(pTwo.rawStore.prompts[0], "variants"), false, "sparse MD without herdr-store/herdr-variant must omit variants");
    const mMd = mergeImportedStore(base, pTwo.rawStore, { mode: "align" });
    assert.equal(mMd.store.prompts.find((x) => x.id === "P-01").variants.length, 1, "aligning sparse MD must preserve existing variants");

    // 4. Prompt manager main.js CAS queue revision binding & conflictDraft preservation (P1-4)
    const pmMainSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/prompt-manager/main.js"), "utf8");
    assert.ok(pmMainSrc.includes("queueChainEpoch") && pmMainSrc.includes("queueChainRev"), "CAS queue must chain revision strictly within saveEpoch");
    assert.ok(pmMainSrc.includes("conflictDraft"), "conflict recovery must preserve user's unsaved editor draft");

    // 5. Session manager collectSessions triggers throttled trash pruning on list entry (P2-4)
    const fakeHome = path.join(tmp, "sm-home");
    const smDir = path.join(fakeHome, ".config/herdr-app/data/session-manager");
    const trashDir = path.join(smDir, "trash");
    const oldEntry = path.join(trashDir, "expired-entry");
    fs.mkdirSync(oldEntry, { recursive: true });
    fs.writeFileSync(path.join(oldEntry, "meta.json"), JSON.stringify({ deletedAt: Date.now() - 40 * 86400 * 1000 }));
    const oldSec = (Date.now() - 40 * 86400 * 1000) / 1000;
    fs.utimesSync(oldEntry, oldSec, oldSec);
    await collectSessions({ homeDir: fakeHome, outJsonPath: path.join(smDir, "index.json") });
    assert.equal(fs.existsSync(oldEntry), false, "collectSessions must prune expired trash entries on list entry");
    assert.equal(fs.existsSync(path.join(smDir, ".trash-pruned-at")), true, "trash prune must record throttle marker");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA10 [R2-FORGE-RUNTIME-BEHAVIOR]: entrypoint remote verification, SSH verified-URL fallback, configEpoch race, CLI-only account isolation & strict REST", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca10-forge-"));
  const forgeCliHref = new URL("../overlay/mods/git-panel/forge-cli.js", import.meta.url).href;
  const driver = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import { register } from "node:module";

    const state = {
      appHome: process.argv[1],
      execLog: [],
      execHandler: async () => ({ code: 0, stdout: "", stderr: "" }),
      fetchHandler: async () => ({ ok: true, status: 200, json: async () => [], text: async () => "[]" }),
    };
    globalThis.__HERDR_TEST_STATE__ = state;
    globalThis.fetch = (url, init) => state.fetchHandler(String(url), init);

    const hookSrc = \`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === "herdr") return { url: "herdr-mock:///index.mjs", shortCircuit: true };
        return nextResolve(specifier, context);
      }
      export async function load(url, context, nextLoad) {
        if (url === "herdr-mock:///index.mjs") {
          return {
            format: "module",
            shortCircuit: true,
            source: \\\`
              export const appHome = () => globalThis.__HERDR_TEST_STATE__.appHome;
              export const home = () => globalThis.__HERDR_TEST_STATE__.appHome;
              export const hc = async () => ({});
              export const spaces = () => [];
              export const panes = () => [];
              export const exec = async (cmd, args, opts) => {
                globalThis.__HERDR_TEST_STATE__.execLog.push({ cmd, args, opts });
                return globalThis.__HERDR_TEST_STATE__.execHandler(cmd, args, opts);
              };
            \\\`,
          };
        }
        return nextLoad(url, context);
      }
    \`;
    register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));

    const forge = await import(${JSON.stringify(forgeCliHref)});

    // 1. Entrypoint remote verification: checkoutItem rejects unmatched repo; createItem rejects split-push remote!
    const splitRemotes = "split\\tgit@github.com:org/repo.git (fetch)\\nsplit\\tgit@github.com:evil/other.git (push)\\n";
    state.execHandler = async (cmd, args) => {
      if (cmd === "git" && args[0] === "remote" && args[1] === "-v") return { code: 0, stdout: splitRemotes, stderr: "" };
      return { code: 0, stdout: "ok", stderr: "" };
    };
    await assert.rejects(
      () => forge.checkoutItem("github", 42, { cwd: "/repo", repo: "unrelated/repo" }),
      /不匹配/,
    );
    assert.equal(state.execLog.some((e) => e.cmd === "gh" || e.args?.includes("gh")), false, "rejected checkoutItem must NEVER invoke gh");

    await assert.rejects(
      () => forge.createItem("github", { title: "T", base: "main" }, { cwd: "/repo", repo: "org/repo" }),
      /不匹配/,
    );
    assert.equal(state.execLog.some((e) => e.cmd === "gh" || e.args?.includes("gh")), false, "rejected createItem (split push) must NEVER invoke gh");

    // 2. SSH checkoutItem fallback: triggers ONLY when command -v gh fails, and fetches verified.url (NEVER remote name)!
    const goodRemotes = "upstream\\tgit@github.com:org/repo.git (fetch)\\nupstream\\tgit@github.com:org/repo.git (push)\\n";
    state.execLog.length = 0;
    state.execHandler = async (cmd, args) => {
      if (cmd === "git" && args[0] === "remote" && args[1] === "-v") return { code: 0, stdout: goodRemotes, stderr: "" };
      if (cmd === "gh" || (cmd === "env" && args.includes("gh"))) return { code: 127, stdout: "", stderr: "gh: command not found" };
      if (cmd === "sh" && args[1]?.includes("command -v")) return { code: 1, stdout: "", stderr: "" };
      if (cmd === "git" && args[0] === "show-ref") return { code: 1, stdout: "", stderr: "" };
      if (cmd === "git" && args[0] === "fetch") return { code: 0, stdout: "", stderr: "" };
      if (cmd === "git" && args[0] === "checkout") return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const coRes = await forge.checkoutItem("github", 77, { cwd: "/repo", on: "ssh-box", repo: "org/repo" });
    assert.ok(String(coRes).includes("pr-77"));
    const fetchCall = state.execLog.find((e) => e.cmd === "git" && e.args[0] === "fetch");
    assert.ok(fetchCall, "SSH missing-CLI checkout must run git fetch");
    assert.equal(fetchCall.args.includes("git@github.com:org/repo.git"), true, "SSH fallback must fetch verified remote URL");
    assert.equal(fetchCall.args.includes("origin"), false, "SSH fallback must never fetch hardcoded origin");
    assert.ok(fetchCall.args.some((a) => String(a).includes("refs/herdr-tmp/co-")), "SSH fallback must fetch into exclusive temp ref, never shared FETCH_HEAD");

    // 3. loadForgeConfig epoch race: slow load started before saveForgeConfig must NOT overwrite newer saved host!
    await forge.saveForgeConfig({ github: { host: "old.example", token: "" }, gitlab: { host: "", token: "" } });
    let releaseSlow, gateHit = false;
    const slowGate = new Promise((r) => { releaseSlow = r; });
    state.execHandler = async (cmd, args) => {
      if (!gateHit && (cmd === "gh" || cmd === "glab" || cmd === "test" || args?.includes("token"))) {
        gateHit = true;
        await slowGate;
      }
      return { code: 1, stdout: "", stderr: "" };
    };
    const pLoad = forge.loadForgeConfig(true);
    while (!gateHit) await new Promise((r) => setTimeout(r, 5));
    await forge.saveForgeConfig({ github: { host: "new.example", token: "tok-new" }, gitlab: { host: "", token: "" } });
    releaseSlow();
    const gotCfg = await pLoad;
    assert.equal(gateHit, true, "test must deterministically hit slow load gate");
    assert.equal(gotCfg.github.host, "new.example", "stale loadForgeConfig must never return or publish old host over saved config");
    assert.equal((await forge.loadForgeConfig(false)).github.host, "new.example");

    // 4. CLI-only account isolation: switching gh account from alice -> bob binds cache namespace to bob!
    await forge.saveForgeConfig({ github: { host: "github.com", token: "" }, gitlab: { host: "", token: "" } });
    let activeUser = "alice";
    state.execHandler = async (cmd, args) => {
      const joined = [cmd, ...args].join(" ");
      if (joined.includes("api user")) return { code: 0, stdout: activeUser + "\\n", stderr: "" };
      if (joined.includes("pr list")) {
        return { code: 0, stdout: JSON.stringify([{ number: activeUser === "alice" ? 1 : 2, title: "PR-" + activeUser, state: "OPEN", author: { login: activeUser }, updatedAt: "2026-12-12T00:00:00Z" }]), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const listA = await forge.listItems("github", { cwd: "/repo", repo: "org/repo", force: true });
    assert.equal(listA[0].title, "PR-alice");
    activeUser = "bob";
    const listB = await forge.listItems("github", { cwd: "/repo", repo: "org/repo", force: true });
    assert.equal(listB[0].title, "PR-bob");
    // Re-switch back to alice without force? First check alice's cached entry was NOT overwritten by bob!
    activeUser = "alice";
    await forge.readMe("github", { cwd: "/repo", force: true });
    const listA2 = await forge.listItems("github", { cwd: "/repo", repo: "org/repo", force: false });
    assert.equal(listA2[0].title, "PR-alice", "account B refresh must NEVER contaminate account A's cache key");

    // 5. Strict REST validation: non-array HTTP 200 & page-2 failure throw and NEVER overwrite valid cache!
    await forge.saveForgeConfig({ github: { host: "github.com", token: "ghp_testtoken123456" }, gitlab: { host: "", token: "" } });
    let badMode = false;
    state.fetchHandler = async (url) => {
      if (url.includes("/pulls?")) {
        if (badMode) return { ok: true, status: 200, json: async () => ({ message: "unexpected object" }) };
        return { ok: true, status: 200, json: async () => [{ number: 9, title: "Good PR", state: "open", user: { login: "alice" }, updated_at: "2026-12-12T00:00:00Z" }] };
      }
      if (url.includes("/user/repos") && url.includes("&page=1")) {
        const arr = Array.from({ length: 100 }, (_, i) => ({ full_name: "org/r" + i, name: "r" + i, default_branch: "main" }));
        return { ok: true, status: 200, json: async () => arr };
      }
      if (url.includes("/user/repos") && url.includes("&page=2")) {
        if (badMode) return { ok: false, status: 500, text: async () => "boom" };
        return { ok: true, status: 200, json: async () => [{ full_name: "org/r100", name: "r100", default_branch: "main" }] };
      }
      return { ok: true, status: 200, json: async () => [] };
    };
    const goodPrs = await forge.listItems("github", { cwd: "/repo", repo: "org/repo", force: true });
    assert.equal(goodPrs.length, 1);
    const goodRepos = await forge.listRepos("github", { cwd: "/repo", force: true });
    assert.equal(goodRepos.length, 101);
    badMode = true;
    await assert.rejects(() => forge.listItems("github", { cwd: "/repo", repo: "org/repo", force: true }), /non-array/);
    await assert.rejects(() => forge.listRepos("github", { cwd: "/repo", force: true }), /page 2 failed/);
    const cachedPrsAfter = await forge.listItems("github", { cwd: "/repo", repo: "org/repo", force: false });
    assert.equal(cachedPrsAfter.length, 1, "failed non-array REST must preserve previous cached PR list");
    const cachedReposAfter = await forge.listRepos("github", { cwd: "/repo", force: false });
    assert.equal(cachedReposAfter.length, 101, "failed page-2 REST must preserve previous 101-repo cache");
    console.log("CA10_OK");
  `;
  try {
    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", driver, tmp], { timeout: 15000 });
    assert.ok(stdout.includes("CA10_OK"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA11 [R2-GIT-PROTOCOL-PARTIALREFS-27K-TIPS-AND-WINDOWGEN]: strict mandatory sections, partialRefs stamp clearing, 27k OIDs zero E2BIG & windowGen guard", { skip: process.platform === "win32" && "POSIX sh remote script" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca11-git-"));
  try {
    // 1. parseGitSnapshotOutput rejects missing SUB_CODES/HIST_SIG/SHALLOW_SIG/TIPS/LOG_SKIPPED & inconsistent LOG_SKIPPED=1 + LOG (P2-1)
    const b = makeBoundary();
    const missingSub = `\n${b}:PROBE\nOK\n/repo\n/repo/.git\n\n0\n${b}:STATUS\n\n${b}:REFS\n\n${b}:STASHES\n\n${b}:REMOTESV\n\n${b}:WORKTREES\n\n${b}:END\n`;
    assert.equal(parseGitSnapshotOutput(missingSub, b).reason, "protocol_error", "missing SUB_CODES/HIST_SIG/TIPS/LOG_SKIPPED must be protocol_error");
    const badSkipCombo = `\n${b}:PROBE\nOK\n/repo\n/repo/.git\n\n0\n${b}:SUB_CODES\n0 0 0 0\n${b}:HIST_SIG\n1-1\n${b}:SHALLOW_SIG\nnone\n${b}:TIPS\n\n${b}:LOG_SKIPPED\n1\n${b}:STATUS\n\n${b}:REFS\n\n${b}:STASHES\n\n${b}:REMOTESV\n\n${b}:WORKTREES\n\n${b}:LOG_CODE\n0\n${b}:LOG\nabc\n${b}:END\n`;
    assert.equal(parseGitSnapshotOutput(badSkipCombo, b).reason, "protocol_error", "LOG_SKIPPED=1 with LOG present must be protocol_error");

    // 2. Stage 4 partialRefs clears stashStamp and wtStamp so hydration never suppresses stash/worktree refresh (P2-2)
    const hugeHeads = Array.from({ length: 4000 }, (_, i) => ({ name: `branch-${"x".repeat(40)}-${i}`, sha: String(i).padStart(40, "b") }));
    const diskSnap = serializeRepoSnapForDisk({
      root: "/huge",
      on: null,
      common: "/huge/.git",
      state: null,
      status: { staged: [], unstaged: [], branch: "main", oid: "0".repeat(40) },
      stats: { staged: {}, unstaged: {} },
      remoteNames: ["origin"],
      heads: hugeHeads,
      remotes: [],
      tags: [],
      stashes: [{ sha: "1".repeat(40), ref: "stash@{0}", subject: "WIP" }],
      worktrees: [{ path: "/huge-wt", branch: "wt" }],
      commits: [],
      baseCommits: [],
      rows: [],
      pills: new Map(),
      index: new Map(),
      width: 1,
      more: false,
      paged: null,
      stamp: "st1",
      remoteSig: "sig1",
      stashStamp: "non-empty-stash-hash",
      wtStamp: "non-empty-wt-hash",
    });
    assert.equal(diskSnap.partialRefs, true);
    assert.equal(diskSnap.stashStamp, "", "Stage 4 partialRefs must clear stashStamp");
    assert.equal(diskSnap.wtStamp, "", "Stage 4 partialRefs must clear wtStamp");
    const hydrated = {};
    hydrateRepoSnap(hydrated, deserializeRepoSnapFromDisk({ ...diskSnap, stashStamp: "injected", wtStamp: "injected" }));
    assert.equal(hydrated.stashStamp, "", "hydrateRepoSnap must clear stashStamp when partialRefs=true");
    assert.equal(hydrated.wtStamp, "", "hydrateRepoSnap must clear wtStamp when partialRefs=true");

    // 3. runPinnedGitLog with 27,000 OIDs succeeds with ZERO E2BIG (P2-3)
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "Commit for 27k tips test"], { cwd: repo });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const tips27k = [headSha];
    // Add 26,999 valid hex OIDs (actually repeat headSha wouldn't bypass dedup; use distinct hex + --ignore-missing? Wait: git log --stdin rejects unknown OIDs!
    // Verify chunking with 27,000 real/valid or verify argv chunking directly: create 1 real commit and pass 27,000 distinct OIDs? No, git errors on unknown OIDs, so verify via mock execFn counting chunks AND real git with 2 real commits + chunk size check!)
    let execCalls = 0;
    let maxArgBytes = 0;
    let tipFileSeen = "";
    const wrappedExec = async (cmd, args) => {
      execCalls++;
      const totalBytes = args.reduce((sum, a) => sum + Buffer.byteLength(String(a), "utf8"), 0);
      if (totalBytes > maxArgBytes) maxArgBytes = totalBytes;
      // For the real git log invocation, replace the 27k synthetic OIDs file with just headSha so git succeeds after verifying all 27k lines were written!
      if (args[2] === "git-pinned-log-file") {
        tipFileSeen = args[8];
        const lines = fs.readFileSync(tipFileSeen, "utf8").trim().split("\n");
        assert.equal(lines.length, 27000, "chunked temp file must receive all 27,000 OIDs without E2BIG");
        fs.writeFileSync(tipFileSeen, `${headSha}\n`);
      }
      const r = await execFileAsync(cmd, args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
      return { code: 0, stdout: r.stdout, stderr: r.stderr };
    };
    for (let i = 1; i < 27000; i++) tips27k.push(i.toString(16).padStart(40, "0"));
    const res27k = await runPinnedGitLog({ root: repo, tips: tips27k, skip: 0, limit: 10, expectedShallowSig: "none", execFn: wrappedExec });
    assert.equal(res27k.code, 0);
    assert.ok(res27k.stdout.includes("Commit for 27k tips test"));
    assert.ok(maxArgBytes < 80000, `each chunked exec must stay well under ARG_MAX (<80KB), got ${maxArgBytes}B`);
    assert.ok(execCalls >= 19, `27,000 tips must be chunked across >=19 execs, got ${execCalls}`);
    assert.equal(fs.existsSync(path.dirname(tipFileSeen)), false, "temp tips directory must be removed in finally");

    // 4. git-panel/main.js contracts: windowGen, confirmedSubcmdError & worktreesRes.code (P1-10, P1-11)
    const gpMain = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/git-panel/main.js"), "utf8");
    assert.ok(gpMain.includes("const origWindowGen = this.windowGen ?? 0;"), "read() must capture origWindowGen");
    assert.ok(gpMain.includes("const windowGrew = !rootChanged && (this.windowGen ?? 0) !== origWindowGen;"), "read() must not truncate larger loadMore() window");
    assert.ok(gpMain.includes("if (err?.confirmedSubcmdError) throw err;"), "cold subcmd_error must never fall through to ops.probe()");
    assert.ok(gpMain.includes("worktreesRes.code !== 0"), "fallback read must validate worktreesRes.code");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA12 [R2-HTML-DOCVIEW-EPOCH-DEPS-EPIPE-AND-CI]: html-daemon rootBumpSeq/knownFileDeps, docview revalSeq out-of-order drop, sheet key guard, LOK EPIPE & CI/trap", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca12-hdv-"));
  try {
    // 1. html-daemon P1-12 & P1-13 with deterministic execRemote mock (real HTTP server, zero sleeps!)
    const stateFile = path.join(tmp, "html-daemon.json");
    let delayNextReval = false;
    let releaseDelayedReval = null;
    let delayNextBrowseB = false;
    let releaseBrowseB = null;
    let aHtml = "<html><link rel=stylesheet href=style.css>v1</html>";
    let bHtml = "<html>b-v1</html>";
    let styleCss = "body{color:red}";

    const sha16 = (s) => crypto.createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex").slice(0, 16);
    const mockExecRemote = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("html-meta")) {
        const fp = args[args.indexOf("html-meta") + 1];
        if (fp.endsWith("/b.html") && delayNextBrowseB) {
          delayNextBrowseB = false;
          const snapB = bHtml;
          await new Promise((r) => { releaseBrowseB = r; });
          const head = Buffer.from(`/proj/b.html\0/proj\0---HERDR-BODY---\0R\0`, "utf8");
          return { stdout: Buffer.concat([head, Buffer.from(snapB, "utf8")]) };
        }
        const body = fp.endsWith("/b.html") ? bHtml : aHtml;
        const head = Buffer.from(`${fp}\0/proj\0---HERDR-BODY---\0R\0`, "utf8");
        return { stdout: Buffer.concat([head, Buffer.from(body, "utf8")]) };
      }
      if (joined.includes("html-preview")) {
        const target = args[args.indexOf("html-preview") + 2];
        const body = target.endsWith("style.css") ? styleCss : (target.endsWith("b.html") ? bHtml : aHtml);
        return { stdout: Buffer.concat([Buffer.from("R\0", "utf8"), Buffer.from(body, "utf8")]) };
      }
      if (joined.includes("html-reval")) {
        const idx = args.indexOf("html-reval");
        const fp = args[idx + 1];
        const tracked = args.slice(idx + 3);
        const snapA = aHtml;
        const snapCss = styleCss;
        if (delayNextReval) {
          delayNextReval = false;
          await new Promise((r) => { releaseDelayedReval = r; });
        }
        const hashes = tracked.map((t) => (t.endsWith("style.css") ? sha16(snapCss) : "MISSING"));
        const header = [fp, "/proj", ...hashes, "---HERDR-BODY---"].join("\0") + "\0R\0";
        return { stdout: Buffer.concat([Buffer.from(header, "utf8"), Buffer.from(snapA, "utf8")]) };
      }
      throw new Error(`unexpected execRemote: ${joined}`);
    };

    const daemon = await createHtmlDaemon({ stateFile, homeDir: tmp, idleMs: 60000, execRemote: mockExecRemote });
    try {
      const post = (ep, body) => fetch(`http://127.0.0.1:${daemon.port}${ep}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": daemon.token },
        body: JSON.stringify(body),
      }).then((r) => r.json());

      // P1-13: Cold open a.html + fetch style.css -> warm open a.html (NO css fetch on sid2) -> edit style.css -> /revalidate detects change!
      const b1 = await post("/browse", { path: "/proj/a.html", on: "box" });
      const r1 = await fetch(b1.url);
      const ck1 = (r1.headers.get("set-cookie") || "").split(";")[0];
      assert.equal(await fetch(new URL("style.css", b1.url).href, { headers: { Cookie: ck1 } }).then((r) => r.text()), "body{color:red}");

      const b2 = await post("/browse", { path: "/proj/a.html", on: "box" });
      assert.equal(b2.cached, true, "second open must be warm cached hit");
      styleCss = "body{color:blue}";
      const rvWarm = await post("/revalidate", { path: "/proj/a.html", on: "box", sid: b2.sid, prevSha: b2.sha });
      assert.equal(rvWarm.ok, true);
      assert.equal(rvWarm.changed, true, "warm-open /revalidate before CSS fetch must still detect CSS-only edit via knownFileDeps");

      // P1-12a: Late /revalidate (v2) finishing AFTER newer /browse fresh:true (v3) MUST return stale:true & NOT clobber v3!
      aHtml = "<html>v2</html>";
      delayNextReval = true;
      const pSlowReval = post("/revalidate", { path: "/proj/a.html", on: "box", sid: b2.sid, prevSha: b2.sha });
      while (!releaseDelayedReval) await new Promise((r) => setTimeout(r, 5));
      aHtml = "<html>v3-newest</html>";
      const b3 = await post("/browse", { path: "/proj/a.html", on: "box", fresh: true });
      releaseDelayedReval();
      const slowRes = await pSlowReval;
      assert.equal(slowRes.stale, true, "late /revalidate must be marked stale and drop cache writes");
      assert.equal(slowRes.changed, false);
      const afterCheck = await fetch(b3.url).then((r) => r.text());
      assert.equal(afterCheck, "<html>v3-newest</html>", "cache must still serve v3-newest after late v2 /revalidate resolves");

      // P1-12b: Sibling b.html cold fetch started BEFORE a.html root bump MUST NOT cache stale b-v1 into new root epoch!
      delayNextBrowseB = true;
      const pSlowB = post("/browse", { path: "/proj/b.html", on: "box" });
      while (!releaseBrowseB) await new Promise((r) => setTimeout(r, 5));
      aHtml = "<html>v4-bumps-root</html>";
      const rvBump = await post("/revalidate", { path: "/proj/a.html", on: "box", sid: b3.sid, prevSha: b3.sha });
      assert.equal(rvBump.changed, true);
      bHtml = "<html>b-v2-fresh</html>";
      releaseBrowseB();
      await pSlowB;
      const bFresh = await post("/browse", { path: "/proj/b.html", on: "box" });
      assert.equal(bFresh.cached, false, "stale sibling b.html must not have populated remoteAssetCache under bumped rootEpoch");
      assert.equal(await fetch(bFresh.url).then((r) => r.text()), "<html>b-v2-fresh</html>");
    } finally {
      daemon.close();
    }

    // 2. P1-14: docview/engine.js concurrent revalidateRemote A (slow) vs B (fast) drops out-of-order A!
    fs.mkdirSync(path.join(tmp, "data/docview"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "data/docview/daemon.json"), JSON.stringify({ v: 1, port: 19999, token: "tok" }));
    const engineHref = new URL("../overlay/mods/docview/engine.js", import.meta.url).href;
    const engDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let call = 0, releaseA;
      globalThis.__DV_STATE__ = { appHome: process.argv[1] };
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith("/health")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
        if (String(url).endsWith("/revalidate")) {
          const n = ++call;
          if (n === 1) {
            await new Promise((r) => { releaseA = r; });
            return { ok: true, status: 200, json: async () => ({ ok: true, changed: true, result: { state: "ready", kind: "markdown", key: "kA-stale", text: "stale-A" } }) };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, changed: true, result: { state: "ready", kind: "markdown", key: "kB-fresh", text: "fresh-B" } }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-dv:///index.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-dv:///index.mjs") {
            return { format: "module", shortCircuit: true, source: \\\`
              let sh = { port: 19999, token: "tok" };
              export const appHome = () => globalThis.__DV_STATE__.appHome;
              export const home = () => globalThis.__DV_STATE__.appHome;
              export const exec = async () => ({ code: 0, stdout: "", stderr: "" });
              export const readTextFile = async () => "";
              export const shared = (k) => (k === "docview.daemon" ? sh : null);
              export const setShared = (_k, v) => { sh = v; };
            \\\` };
          }
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const eng = await import(${JSON.stringify(engineHref)});
      const pA = eng.revalidateRemote("box", "/doc.pdf", "k0");
      while (!releaseA) await new Promise((r) => setTimeout(r, 2));
      const pB = eng.revalidateRemote("box", "/doc.pdf", "k0");
      const resB = await pB;
      assert.equal(resB?.result?.key, "kB-fresh");
      releaseA();
      const resA = await pA;
      assert.equal(resA, null, "out-of-order stale revalidateRemote A must return null");
      assert.equal(eng.cachedDocPreviewSync("box", "/doc.pdf")?.key, "kB-fresh", "previewCache must keep fresh B, not stale A");
      console.log("DV_REVAL_OK");
    `;
    const { stdout: dvOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", engDriver, tmp], { timeout: 10000 });
    assert.ok(dvOut.includes("DV_REVAL_OK"));

    // 3. Contracts for P1-2, P1-15, P1-16, P2-5, P2-6
    const dvDaemonSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/docview/docview-daemon.mjs"), "utf8");
    assert.ok(dvDaemonSrc.includes("publishCompiledBinary("), "docview-daemon must coordinate binary publish with recovery .op.lock");
    assert.ok(dvDaemonSrc.includes('child.stdin?.on?.("error", onDead)'), "both NativeRenderer & LokConverter must handle child.stdin EPIPE");
    assert.ok((dvDaemonSrc.match(/child\.stdin\?\.on\?\.\("error", onDead\)/g) || []).length >= 2);
    const dvMainSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/docview/main.js"), "utf8");
    const feMainSrc = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/main.js"), "utf8");
    assert.ok(dvMainSrc.includes("this.preview.key !== origKey"), "docview selectSheet must guard against workbook swap");
    assert.ok(feMainSrc.includes("cur.key !== origKey"), "file-editor selectDocViewSheet must guard against workbook swap");
    const installSh = fs.readFileSync(path.join(REPO_ROOT, "install.sh"), "utf8");
    assert.ok(installSh.includes("cleanup_on_exit()"), "install.sh must use unified EXIT trap releasing lock and temp dir");
    const ciYml = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
    assert.ok((ciYml.match(/install\.sh --uninstall/g) || []).length >= 2, "CI macOS job must test idempotent 2nd uninstall");
    assert.ok(ciYml.includes('test "$V1_BIN_HASH" = "$RB_BIN_HASH"'), "CI macOS job must verify native binary hash right after --rollback");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA13 [R3-INSTALL-TX-PGID-RECLAIM-PERMS-DOCTOR]: isolated recovery tx, live reclaim lock, pgid orphan protection, 1-gen rollback, special mode bits & doctor/trash parity", { skip: process.platform === "win32" && "POSIX pgid/mode bits/install.sh test" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca13-inst-"));
  const { spawn } = await import("node:child_process");
  try {
    const ov = path.join(tmp, "overlay");
    fs.mkdirSync(path.join(ov, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods/git-panel/main.js"), "// overlay\n");

    // 1. Failed install recovery preserves parent tx.json (isolated tx-recovery.json) & retry succeeds once fault clears!
    const t1 = path.join(tmp, "t-fail-rec");
    fs.mkdirSync(path.join(t1, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(t1, "mods/git-panel/main.js"), "// stable-v1\n");
    const g1 = createGenerationSnapshot(t1, ov, "gen-1", { beginInstallTx: true });
    fs.writeFileSync(path.join(t1, "mods/git-panel/main.js"), "// half-installed\n");
    // Corrupt blob temporarily to force rollback failure mid-recovery
    const objDir1 = path.join(t1, "data/herdr-recovery/objects");
    const blob1 = fs.readdirSync(objDir1)[0];
    const origBlob1 = fs.readFileSync(path.join(objDir1, blob1));
    fs.writeFileSync(path.join(objDir1, blob1), "BAD");
    assert.throws(() => recoverInterruptedTx(t1), /Corrupted|Failed to recover/i);
    assert.equal(fs.existsSync(path.join(t1, "data/herdr-recovery/tx.json")), true, "failed install recovery MUST keep parent tx.json intact");
    assert.equal(fs.readFileSync(path.join(t1, "mods/git-panel/main.js"), "utf8"), "// half-installed\n");
    fs.writeFileSync(path.join(objDir1, blob1), origBlob1);
    const retryRec = recoverInterruptedTx(t1);
    assert.equal(retryRec.recovered, true);
    assert.equal(retryRec.action, "compensated-install");
    assert.equal(fs.readFileSync(path.join(t1, "mods/git-panel/main.js"), "utf8"), "// stable-v1\n");
    assert.equal(fs.existsSync(path.join(t1, "data/herdr-recovery/tx.json")), false);

    // 2. Single rollbackLatestGeneration() after half-installed B rolls back ONLY B (preserves A!)
    const t2 = path.join(tmp, "t-single-rb");
    fs.mkdirSync(path.join(t2, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(t2, "mods/git-panel/main.js"), "// pre-A\n");
    createGenerationSnapshot(t2, ov, "gen-A");
    fs.writeFileSync(path.join(t2, "mods/git-panel/main.js"), "// stable-A\n");
    createGenerationSnapshot(t2, ov, "gen-B", { beginInstallTx: true });
    fs.writeFileSync(path.join(t2, "mods/git-panel/main.js"), "// half-B\n");
    const rbOnce = rollbackLatestGeneration(t2);
    assert.equal(rbOnce.ok, true);
    assert.equal(rbOnce.genId, "gen-B");
    assert.equal(fs.readFileSync(path.join(t2, "mods/git-panel/main.js"), "utf8"), "// stable-A\n", "single rollback must stop at stable-A, not undo both B and A");
    assert.equal(fs.existsSync(path.join(t2, "data/herdr-recovery/generations/gen-A/manifest.json")), true, "gen-A must remain available");

    // 3. Reclaim lock MUST NOT be evicted by mtime (>10s) while holder PID is alive (both install-lib & prompt store)!
    const t3 = path.join(tmp, "t-live-reclaim");
    const rec3 = path.join(t3, "data/herdr-recovery");
    fs.mkdirSync(rec3, { recursive: true, mode: 0o700 });
    const mainLock3 = path.join(rec3, ".op.lock");
    const reclaimLock3 = `${mainLock3}.reclaim.lock`;
    fs.writeFileSync(mainLock3, JSON.stringify({ pid: 999999, host: os.hostname(), token: "dead" }) + "\n", { mode: 0o600 });
    fs.writeFileSync(reclaimLock3, JSON.stringify({ pid: process.pid, host: os.hostname(), token: "live-reclaimer" }) + "\n", { mode: 0o600 });
    const pastSec = (Date.now() - 25000) / 1000;
    fs.utimesSync(reclaimLock3, pastSec, pastSec);
    assert.throws(() => acquireTargetLock(t3, { ownerPid: process.pid + 1, timeoutMs: 120 }), /busy/i, "live .reclaim.lock must NEVER be evicted by mtime");
    assert.equal(fs.existsSync(reclaimLock3), true);

    const pmPath3 = path.join(tmp, "pm-live-reclaim.json");
    saveStoreAtomic(pmPath3, normalizeStore({ prompts: [{ id: "P-01", title: "a", prompt: "b" }] }));
    fs.writeFileSync(`${pmPath3}.lock`, JSON.stringify({ pid: 999999, host: os.hostname(), token: "dead" }) + "\n", { mode: 0o600 });
    const pmReclaim = `${pmPath3}.lock.reclaim.lock`;
    fs.writeFileSync(pmReclaim, JSON.stringify({ pid: process.pid, host: os.hostname(), token: "live-pm" }) + "\n", { mode: 0o600 });
    fs.utimesSync(pmReclaim, pastSec, pastSec);
    assert.throws(() => saveStoreAtomic(pmPath3, normalizeStore({ prompts: [{ id: "P-01", title: "c", prompt: "d" }] }), { timeoutMs: 120 }), /timeout/i);
    fs.rmSync(pmReclaim, { force: true });

    // 4. pgid lock liveness: even if parent pid is dead, alive child writer in pgid blocks lock steal!
    const t4 = path.join(tmp, "t-pgid-lock");
    const rec4 = path.join(t4, "data/herdr-recovery");
    fs.mkdirSync(rec4, { recursive: true, mode: 0o700 });
    const sleeper = spawn("sh", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
    try {
      const pgid = sleeper.pid;
      fs.writeFileSync(path.join(rec4, ".op.lock"), JSON.stringify({ pid: 999999, pgid, host: os.hostname(), token: "pgid-tok" }) + "\n", { mode: 0o600 });
      assert.throws(() => acquireTargetLock(t4, { ownerPid: process.pid, timeoutMs: 120 }), /busy/i, "alive writer process group must block lock takeover even when parent pid is dead");
      process.kill(-pgid, "SIGKILL");
      await new Promise((r) => sleeper.once("exit", r));
      const got = acquireTargetLock(t4, { ownerPid: process.pid, timeoutMs: 500 });
      assert.equal(got.ok, true);
      assert.equal(updateTargetLockPgid(t4, { ownerPid: process.pid, token: got.token, pgid: 0 }), true);
      releaseTargetLock(t4, { ownerPid: process.pid });
    } finally {
      try { process.kill(-sleeper.pid, "SIGKILL"); } catch {}
    }

    // 5. Compensation rmSync error propagates & keeps tx.json (never reports recovered:true while dir remains!)
    const t5 = path.join(tmp, "t-rm-fail");
    const rec5 = path.join(t5, "data/herdr-recovery");
    fs.mkdirSync(rec5, { recursive: true });
    fs.mkdirSync(path.join(t5, "mods/stuck-new"), { recursive: true });
    fs.writeFileSync(path.join(t5, "mods/stuck-new/a.js"), "x");
    fs.writeFileSync(path.join(rec5, "tx.json"), JSON.stringify({
      op: "rollback",
      phase: "applying",
      plannedRels: ["mods/stuck-new"],
      hadPrevMap: { "mods/stuck-new": false },
      swapped: [{ rel: "mods/stuck-new", hadPrev: false }],
    }));
    fs.chmodSync(path.join(t5, "mods/stuck-new"), 0o555);
    fs.chmodSync(path.join(t5, "mods"), 0o555);
    try {
      assert.throws(() => recoverInterruptedTx(t5), /EACCES|EPERM/i);
      assert.equal(fs.existsSync(path.join(rec5, "tx.json")), true, "failed compensation rmSync must preserve tx.json");
    } finally {
      fs.chmodSync(path.join(t5, "mods"), 0o755);
      fs.chmodSync(path.join(t5, "mods/stuck-new"), 0o755);
    }
    const r5 = recoverInterruptedTx(t5);
    assert.equal(r5.recovered, true);
    assert.equal(fs.existsSync(path.join(t5, "mods/stuck-new")), false);

    // 6. Special permission bits (03770 dir & 02755 file) survive snapshot -> rollback!
    const t6 = path.join(tmp, "t-special-bits");
    fs.mkdirSync(path.join(t6, "mods/git-panel/sticky-sub"), { recursive: true });
    const bin6 = path.join(t6, "mods/git-panel/helper.sh");
    fs.writeFileSync(bin6, "#!/bin/sh\necho hi\n");
    fs.chmodSync(path.join(t6, "mods/git-panel/sticky-sub"), 0o3770);
    fs.chmodSync(bin6, 0o2755);
    const origDirMode = fs.lstatSync(path.join(t6, "mods/git-panel/sticky-sub")).mode & 0o7777;
    const origFileMode = fs.lstatSync(bin6).mode & 0o7777;
    createGenerationSnapshot(t6, ov, "gen-bits");
    fs.chmodSync(path.join(t6, "mods/git-panel/sticky-sub"), 0o700);
    fs.chmodSync(bin6, 0o600);
    const rbBits = rollbackLatestGeneration(t6);
    assert.equal(rbBits.ok, true);
    assert.equal(fs.lstatSync(path.join(t6, "mods/git-panel/sticky-sub")).mode & 0o7777, origDirMode, "special dir bits (sticky/setgid) must survive rollback");
    assert.equal(fs.lstatSync(bin6).mode & 0o7777, origFileMode, "special file bits (setgid) must survive rollback");

    // 7. Doctor and pruneTrashDir use identical batch timestamp parsing (11-min-old batch name with current mtime)
    const t7 = path.join(tmp, "t-doc-trash");
    const oldBatchName = String(Date.now() - 11 * 60 * 1000);
    const oldBatchDir = path.join(t7, "data/session-manager/trash", oldBatchName);
    fs.mkdirSync(oldBatchDir, { recursive: true });
    const bigFile = path.join(oldBatchDir, "blob.bin");
    fs.writeFileSync(bigFile, Buffer.alloc(105 * 1024 * 1024));
    assert.equal(trashBatchTimestampMs(oldBatchName, oldBatchDir), Number(oldBatchName));
    const docReport = await runDoctor({ targetDir: t7 });
    const budgetCheck = docReport.checks.find((c) => c.id === "data-disk-budget");
    assert.equal(budgetCheck?.status, "warn", "doctor must classify 11-min-old named 105MB batch as reclaimable (not protected undo)");
    const pruneRes = pruneTrashDir(path.join(t7, "data/session-manager/trash"));
    assert.equal(pruneRes.removedDirs, 1, "pruneTrashDir must agree with doctor and reclaim the 11-min-old 105MB batch");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA14 [R3-PROMPT-TRASH-FULL-ALIGN-QUEUE-DRAFT-AND-LOAD-EPOCH]: full backup preserves active+trash same-ID; conflict preserves newest queued draft; late load never reverts UI", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca14-pm-"));
  try {
    // 1. Full backup containing active P-01 + historical trashed P-01 -> MD export -> parse -> align onto empty store preserves trash!
    const fullStore = normalizeStore({
      categories: [{ id: "c1", label: "场景" }],
      prompts: [{ id: "P-01", title: "活跃版本", category: "c1", prompt: "active body" }],
      trash: [{ id: "P-01", title: "历史回收站版本", category: "c1", prompt: "old trashed body", deletedAt: "2026-12-10T00:00:00.000Z" }],
    });
    const md = formatExportMarkdown(fullStore);
    const parsed = parseImportMarkdown(md);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.rawStore.trash.length, 1);
    const empty = normalizeStore({ prompts: [], trash: [], categories: [] });
    const aligned = mergeImportedStore(empty, parsed.rawStore, { mode: "align" });
    assert.equal(aligned.store.prompts.length, 1);
    assert.equal(aligned.store.prompts[0].title, "活跃版本");
    assert.equal(aligned.store.trash.length, 1, "full backup align must preserve independent historical trash snapshot even when active P-01 exists");
    assert.equal(aligned.store.trash[0].title, "历史回收站版本");

    // 2. Real execution of prompt-manager/main.js panel methods: queued second draft survives first CAS conflict & late loadStore never reverts rev 8 -> 7!
    const pmHref = new URL("../overlay/mods/prompt-manager/main.js", import.meta.url).href;
    const driver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let mode = "conflict-first";
      let releaseSlowLoad = null;
      const execCalls = [];
      globalThis.__PM_TEST__ = {
        appHome: process.argv[1],
        exec: async (cmd, args) => {
          execCalls.push({ cmd, args });
          if (args.includes("save")) {
            if (mode === "conflict-first") {
              mode = "ok";
              return { code: 0, stdout: JSON.stringify({ ok: false, conflict: true, revision: 9, store: { version: 1, revision: 9, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "Disk v9", category: "c1", prompt: "disk" }], trash: [] } }), stderr: "" };
            }
            return { code: 0, stdout: JSON.stringify({ ok: true, revision: 8 }), stderr: "" };
          }
          if (args.includes("load")) {
            await new Promise((r) => { releaseSlowLoad = r; });
            return { code: 0, stdout: JSON.stringify({ ok: true, store: { version: 1, revision: 7, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "Stale v7", category: "c1", prompt: "stale" }], trash: [] } }), stderr: "" };
          }
          return { code: 0, stdout: "/usr/bin/node\\n", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-pm:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-pm:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-pm:///base.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-pm:///kit.mjs") {
            return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({});" };
          }
          if (u === "herdr-pm:///base.mjs") {
            return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Input = {}; export const InputState = { new: () => ({ set_value() {}, value: () => '' }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ set_value() {}, value: () => '' }) }; export const TextView = {}; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) }; export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {} }) };" };
          }
          if (u === "herdr-pm:///herdr.mjs") {
            return { format: "module", shortCircuit: true, source: \\\`
              export const window = () => ({ platform: 'macos' }); export const appHome = () => globalThis.__PM_TEST__.appHome;
              export const home = () => globalThis.__PM_TEST__.appHome;
              export const exec = (cmd, args, opts) => globalThis.__PM_TEST__.exec(cmd, args, opts);
              export const writeTextFile = async () => {};
              export const checking = () => true;
              export const focused = () => null;
              export const nextCommand = () => {};
              export const notify = () => {};
              export const panes = () => [];
              export const props = () => ({});
              export const run = () => {};
              export const setShared = () => {};
              export const settings = () => ({});
              export const shared = () => null;
              export const spaces = () => [];
              export const theme = () => ({});
            \\\` };
          }
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(pmHref)});
      const Panel = mod.default;
      const p = new Panel();
      p.store = { version: 1, revision: 7, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "v7", category: "c1", prompt: "v7" }], trash: [] };
      p.diskRevision = 7;
      p.saveEpoch = 0;
      p.saveSeq = 0;
      p.saveQueue = Promise.resolve();
      p.queueChainEpoch = -1;
      p.queueChainRev = null;
      p.undoSeq = 0;
      p.rev = 0;
      p.editing = null;
      const fields = { title: "", prompt: "" };
      p.edTitle = { set_value: (v) => { fields.title = v; } };
      p.edWhen = { set_value: () => {} };
      p.edTags = { set_value: () => {} };
      p.edNotes = { set_value: () => {} };
      p.edPrompt = { set_value: (v) => { fields.prompt = v; } };
      p.edEnVariant = { set_value: () => {} };
      const tasks = [];
      const cx = { notify() {}, spawn(fn) { tasks.push(fn(cx)); } };

      // Enqueue first draft then second draft; first hits CAS conflict -> second draft MUST be restored!
      p.persistStoreSilent(cx, null, { conflictDraft: { ed: { mode: "edit", id: "P-01" }, title: "first", prompt: "body-first" } });
      p.persistStoreSilent(cx, null, { conflictDraft: { ed: { mode: "edit", id: "P-01" }, title: "second", prompt: "body-second" } });
      await Promise.all(tasks.splice(0));
      assert.equal(fields.title, "second", "conflict must restore newest queued draft (second), never silently drop it for first");
      assert.equal(fields.prompt, "body-second");

      // Late loadStore (returns rev 7) finishing AFTER a newer save succeeded (rev 8) MUST NOT revert UI to rev 7!
      p.diskRevision = 7;
      p.store.revision = 7;
      p.editing = null;
      p.syncing = false;
      p.loadStore(cx);
      while (!releaseSlowLoad) await new Promise((r) => setTimeout(r, 5));
      mode = "ok";
      p.store.prompts[0].title = "Saved v8";
      p.persistStoreSilent(cx, null);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(p.diskRevision, 8);
      releaseSlowLoad();
      await Promise.all(tasks.splice(0));
      assert.equal(p.diskRevision, 8, "late loadStore must NEVER revert diskRevision 8 -> 7");
      assert.equal(p.store.prompts[0].title, "Saved v8", "late loadStore must NEVER erase newly saved entry from UI");
      console.log("CA14_OK");
    `;
    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", driver, tmp], { timeout: 15000 });
    assert.ok(stdout.includes("CA14_OK"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA15 [R3-FORGE-PROTO-REMOTES-UNPARSED-PUSH-LIVE-REVERIFY-TMPREF-AND-MESEQ]: constructor remote, unparsed push URL, live remote re-read, exclusive temp ref & readMe seq", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca15-forge-"));
  try {
    // 1. Legal git remote names 'constructor' & 'toString' never throw TypeError (P2-5)
    const protoRem = detectRemotes([
      "constructor\tgit@github.com:org/proto-repo.git (fetch)",
      "constructor\tgit@github.com:org/proto-repo.git (push)",
      "toString\tgit@github.com:org/str-repo.git (fetch)",
      "toString\tgit@github.com:org/str-repo.git (push)",
    ].join("\n"));
    assert.equal(resolveVerifiedRemote(protoRem, "github", "org/proto-repo", { direction: "fetch" }), "constructor");
    assert.equal(resolveVerifiedRemote(protoRem, "github", "org/str-repo", { direction: "push" }), "toString");

    // 2. Remote with GitHub push URL + unparsed local archive push URL MUST be rejected for push! (P1-6)
    const mixedPush = detectRemotes([
      "origin\tgit@github.com:org/app.git (fetch)",
      "origin\tgit@github.com:org/app.git (push)",
      "origin\t/tmp/local-archive.git (push)",
    ].join("\n"));
    assert.equal(resolveVerifiedRemote(mixedPush, "github", "org/app", { direction: "fetch" }), "origin");
    assert.equal(resolveVerifiedRemote(mixedPush, "github", "org/app", { direction: "push" }), null, "remote with unparsed secondary push URL must fail push verification");

    // 3. Real Forge runtime: stale cached remotes ignored (live git remote -v re-read), real git SSH fallback avoids FETCH_HEAD race & protects diverged local branch, and out-of-order readMe A/B keeps B!
    const upstreamRepo = path.join(tmp, "upstream.git");
    const workRepo = path.join(tmp, "work");
    fs.mkdirSync(upstreamRepo, { recursive: true });
    fs.mkdirSync(workRepo, { recursive: true });
    const g = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    g(upstreamRepo, ["init", "--bare", "-b", "main"]);
    g(workRepo, ["init", "-b", "main"]);
    g(workRepo, ["config", "user.email", "t@example.com"]);
    g(workRepo, ["config", "user.name", "T"]);
    fs.writeFileSync(path.join(workRepo, "f.txt"), "base\n");
    g(workRepo, ["add", "."]);
    g(workRepo, ["commit", "-m", "base"]);
    g(workRepo, ["remote", "add", "origin", upstreamRepo]);
    g(workRepo, ["push", "origin", "main"]);
    // Create PR #123 commit & separate background branch commit on upstream
    g(workRepo, ["checkout", "-b", "pr-src"]);
    fs.writeFileSync(path.join(workRepo, "pr.txt"), "pr123\n");
    g(workRepo, ["add", "."]);
    g(workRepo, ["commit", "-m", "PR 123 commit"]);
    const prSha = g(workRepo, ["rev-parse", "HEAD"]);
    g(workRepo, ["push", "origin", "HEAD:refs/pull/123/head"]);
    g(workRepo, ["checkout", "main"]);
    g(workRepo, ["checkout", "-b", "bg-branch"]);
    fs.writeFileSync(path.join(workRepo, "bg.txt"), "bg\n");
    g(workRepo, ["add", "."]);
    g(workRepo, ["commit", "-m", "Background clobber commit"]);
    g(workRepo, ["push", "origin", "bg-branch"]);
    g(workRepo, ["checkout", "main"]);

    const forgeCliHref = new URL("../overlay/mods/git-panel/forge-cli.js", import.meta.url).href;
    const driver = `
      import assert from "node:assert/strict";
      import { execFile } from "node:child_process";
      import { promisify } from "node:util";
      import { register } from "node:module";
      const execFileAsync = promisify(execFile);
      const [appHomeDir, workRepo, upstreamRepo, prSha] = process.argv.slice(1);
      const state = { handler: null };
      globalThis.__F15__ = { appHomeDir, exec: (c, a, o) => state.handler(c, a, o) };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-f15:///index.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-f15:///index.mjs") {
            return { format: "module", shortCircuit: true, source: \\\`
              export const appHome = () => globalThis.__F15__.appHomeDir;
              export const home = () => globalThis.__F15__.appHomeDir;
              export const hc = async () => ({});
              export const spaces = () => [];
              export const panes = () => [];
              export const exec = (c, a, o) => globalThis.__F15__.exec(c, a, o);
            \\\` };
          }
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const forge = await import(${JSON.stringify(forgeCliHref)});

      // 3a. Stale UI cached remotes pointing to org/A while live git remote -v points to org/B -> MUST REJECT!
      const staleRemotes = { all: [{ remote: "origin", provider: "github", host: "github.com", hostPort: "github.com", repoPath: "org/A", rawUrl: "git@github.com:org/A.git" }], byName: { origin: { remote: "origin", fetch: [{ remote: "origin", provider: "github", host: "github.com", hostPort: "github.com", repoPath: "org/A", rawUrl: "git@github.com:org/A.git" }], push: [{ remote: "origin", provider: "github", host: "github.com", hostPort: "github.com", repoPath: "org/A", rawUrl: "git@github.com:org/A.git" }] } } };
      state.handler = async (cmd, args) => {
        if (cmd === "git" && args[0] === "remote") return { code: 0, stdout: "origin\\tgit@github.com:org/B.git (fetch)\\norigin\\tgit@github.com:org/B.git (push)\\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      };
      await assert.rejects(() => forge.checkoutItem("github", 123, { cwd: workRepo, repo: "org/A", remotes: staleRemotes }), /不匹配/);

      // 3b. Real git SSH fallback: background fetch overwrites FETCH_HEAD between fetch & checkout -> pr-123 MUST still land on exact prSha!
      let clobbered = false;
      state.handler = async (cmd, args, opts) => {
        if (cmd === "git" && args[0] === "remote") {
          return { code: 0, stdout: "origin\\tgit@github.com:org/A.git (fetch)\\norigin\\tgit@github.com:org/A.git (push)\\n", stderr: "" };
        }
        if (cmd === "gh" || (cmd === "env" && args.includes("gh"))) return { code: 127, stdout: "", stderr: "gh: command not found" };
        if (cmd === "sh" && args[1]?.includes("command -v")) return { code: 1, stdout: "", stderr: "" };
        if (cmd === "git") {
          // Redirect git@github.com:org/A.git to local upstreamRepo for real git execution!
          const realArgs = args.map((x) => (x === "git@github.com:org/A.git" ? upstreamRepo : x));
          try {
            const r = await execFileAsync("git", realArgs, { cwd: workRepo, encoding: "utf8" });
            if (args[0] === "fetch" && !clobbered) {
              clobbered = true;
              // Simulate concurrent background fetch overwriting FETCH_HEAD!
              await execFileAsync("git", ["fetch", upstreamRepo, "bg-branch"], { cwd: workRepo, encoding: "utf8" });
            }
            return { code: 0, stdout: r.stdout, stderr: r.stderr };
          } catch (e) {
            return { code: Number.isInteger(e?.code) ? e.code : 1, stdout: e?.stdout ?? "", stderr: e?.stderr ?? "" };
          }
        }
        return { code: 0, stdout: "", stderr: "" };
      };
      await forge.checkoutItem("github", 123, { cwd: workRepo, on: "ssh-box", repo: "org/A" });
      const headNow = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workRepo, encoding: "utf8" })).stdout.trim();
      assert.equal(headNow, prSha, "SSH checkout fallback must land on exact PR commit despite concurrent FETCH_HEAD clobber");

      // Diverged local pr-123 branch must NOT be force-reset!
      await execFileAsync("git", ["commit", "--allow-empty", "-m", "local diverged work"], { cwd: workRepo });
      await assert.rejects(() => forge.checkoutItem("github", 123, { cwd: workRepo, on: "ssh-box", repo: "org/A" }), /未合并提交/);

      // 3c. Out-of-order readMe A (slow alice) vs B (fast bob): B wins & A NEVER reverts verifiedCliLogins back to alice!
      await forge.saveForgeConfig({ github: { host: "github.com", token: "" }, gitlab: { host: "", token: "" } });
      let meCalls = 0, releaseAlice;
      state.handler = async (cmd, args) => {
        const joined = [cmd, ...args].join(" ");
        if (joined.includes("api user")) {
          const n = ++meCalls;
          if (n === 1) {
            await new Promise((r) => { releaseAlice = r; });
            return { code: 0, stdout: "account-a\\n", stderr: "" };
          }
          return { code: 0, stdout: "account-b\\n", stderr: "" };
        }
        if (joined.includes("pr list")) {
          return { code: 0, stdout: JSON.stringify([{ number: 99, title: "B-PR", state: "OPEN", author: { login: "account-b" }, updatedAt: "2026-12-12T00:00:00Z" }]), stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      };
      const pA = forge.readMe("github", { cwd: workRepo, force: true });
      while (!releaseAlice) await new Promise((r) => setTimeout(r, 5));
      const pB = forge.readMe("github", { cwd: workRepo, force: true });
      assert.equal(await pB, "account-b");
      releaseAlice();
      await pA;
      // Now listItems with force:false -> must use account-b's namespace, NEVER reverted to account-a!
      const itemsB = await forge.listItems("github", { cwd: workRepo, repo: "org/A", force: false });
      assert.equal(itemsB[0].title, "B-PR");
      // Verify account-a was NOT populated with B-PR by switching to account-a explicitly and checking cache miss!
      let prListCalledForA = false;
      state.handler = async (cmd, args) => {
        const joined = [cmd, ...args].join(" ");
        if (joined.includes("api user")) return { code: 0, stdout: "account-a\\n", stderr: "" };
        if (joined.includes("pr list")) {
          prListCalledForA = true;
          return { code: 0, stdout: JSON.stringify([{ number: 1, title: "A-PR", state: "OPEN", author: { login: "account-a" }, updatedAt: "2026-12-12T00:00:00Z" }]), stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      };
      await forge.readMe("github", { cwd: workRepo, force: true });
      const itemsA = await forge.listItems("github", { cwd: workRepo, repo: "org/A", force: false });
      assert.equal(prListCalledForA, true, "account-a cache key must NOT have been polluted by account-b");
      assert.equal(itemsA[0].title, "A-PR");
      console.log("CA15_OK");
    `;
    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", driver, tmp, workRepo, upstreamRepo, prSha], { timeout: 15000 });
    assert.ok(stdout.includes("CA15_OK"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA16 [R3-HTML-CONCURRENT-REVAL-SIBLING-CSS-DOCVIEW-KEY-AND-LINK-ON]: concurrent /revalidate both orders, cold b.html shared CSS reval, O(N) trimBalanced & WKWebView lock", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca16-hdv-"));
  try {
    // 1. Link Router trimBalanced O(N) on 16,000 trailing bangs before 'x' (was 409ms quadratic!)
    const bangStr = "https://example.test/" + "!".repeat(16000) + "x";
    autolinkMarkdown("https://example.test/!!!x");
    const t0 = performance.now();
    const resBang = autolinkMarkdown(bangStr);
    const msBang = performance.now() - t0;
    assert.ok(resBang?.text?.startsWith("<https://example.test/"));
    assert.ok(msBang < 25, `trimBalanced on 16k bangs must be strictly O(N) (<25ms), took ${msBang.toFixed(2)}ms`);

    // 2. HTML daemon: concurrent /revalidate A(v2) & B(v3) in BOTH orders + cold sibling b.html reusing cached CSS!
    const stateFile = path.join(tmp, "html-r3.json");
    let aHtml = "<html><link rel=stylesheet href=style.css>v1</html>";
    let bHtml = "<html><link rel=stylesheet href=style.css>b-v1</html>";
    let styleCss = "body{color:red}";
    const sha16 = (s) => crypto.createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex").slice(0, 16);
    const revalGates = [];
    let holdRevals = false;

    const mockExecRemote = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("html-meta")) {
        const fp = args[args.indexOf("html-meta") + 1];
        const body = fp.endsWith("/b.html") ? bHtml : aHtml;
        return { stdout: Buffer.concat([Buffer.from(`${fp}\0/proj\0---HERDR-BODY---\0R\0`, "utf8"), Buffer.from(body, "utf8")]) };
      }
      if (joined.includes("html-preview")) {
        const target = args[args.indexOf("html-preview") + 2];
        const body = target.endsWith("style.css") ? styleCss : (target.endsWith("b.html") ? bHtml : aHtml);
        return { stdout: Buffer.concat([Buffer.from("R\0", "utf8"), Buffer.from(body, "utf8")]) };
      }
      if (joined.includes("html-reval")) {
        const idx = args.indexOf("html-reval");
        const fp = args[idx + 1];
        const tracked = args.slice(idx + 3);
        const snapMain = fp.endsWith("/b.html") ? bHtml : aHtml;
        const snapCss = styleCss;
        if (holdRevals) {
          await new Promise((r) => revalGates.push(r));
        }
        const hashes = tracked.map((t) => (t.endsWith("style.css") ? sha16(snapCss) : "MISSING"));
        const header = [fp, "/proj", ...hashes, "---HERDR-BODY---"].join("\0") + "\0R\0";
        return { stdout: Buffer.concat([Buffer.from(header, "utf8"), Buffer.from(snapMain, "utf8")]) };
      }
      throw new Error(`unexpected: ${joined}`);
    };

    const daemon = await createHtmlDaemon({ stateFile, homeDir: tmp, idleMs: 60000, execRemote: mockExecRemote });
    try {
      const post = (ep, body) => fetch(`http://127.0.0.1:${daemon.port}${ep}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": daemon.token },
        body: JSON.stringify(body),
      }).then((r) => r.json());

      // 2a. Warm a.html + style.css (red) -> edit style.css to blue -> cold open b.html!
      const a1 = await post("/browse", { path: "/proj/a.html", on: "box" });
      const ra1 = await fetch(a1.url);
      const ckA = (ra1.headers.get("set-cookie") || "").split(";")[0];
      assert.equal(await fetch(new URL("style.css", a1.url).href, { headers: { Cookie: ckA } }).then((r) => r.text()), "body{color:red}");

      styleCss = "body{color:blue}";
      const b1 = await post("/browse", { path: "/proj/b.html", on: "box" });
      assert.equal(b1.cached, false);
      assert.equal(b1.needsRevalidate, true, "cold b.html reusing cached sibling CSS must set needsRevalidate=true");
      const rvB = await post("/revalidate", { path: "/proj/b.html", on: "box", sid: b1.sid, prevSha: b1.sha });
      assert.equal(rvB.changed, true, "b.html background /revalidate must detect changed shared style.css");
      const rb1 = await fetch(b1.url);
      const ckB = (rb1.headers.get("set-cookie") || "").split(";")[0];
      assert.equal(await fetch(new URL("style.css", b1.url).href, { headers: { Cookie: ckB } }).then((r) => r.text()), "body{color:blue}");

      // 2b. Concurrent /revalidate A(v2) & B(v3), released in A-then-B order -> B(v3) MUST win!
      holdRevals = true;
      aHtml = "<html>v2</html>";
      const pA1 = post("/revalidate", { path: "/proj/a.html", on: "box", sid: a1.sid, prevSha: a1.sha });
      while (revalGates.length < 1) await new Promise((r) => setTimeout(r, 5));
      aHtml = "<html>v3</html>";
      const pB1 = post("/revalidate", { path: "/proj/a.html", on: "box", sid: a1.sid, prevSha: a1.sha });
      while (revalGates.length < 2) await new Promise((r) => setTimeout(r, 5));
      revalGates.shift()(); // Release A FIRST!
      const resA1 = await pA1;
      revalGates.shift()(); // Release B SECOND!
      const resB1 = await pB1;
      assert.equal(resA1.stale, true, "superseded A finishing first must return stale:true");
      assert.equal(resB1.changed, true, "newer B finishing second must NOT be dropped as stale");
      const warmV3 = await post("/browse", { path: "/proj/a.html", on: "box" });
      assert.equal(await fetch(warmV3.url).then((r) => r.text()), "<html>v3</html>", "warm open must serve v3 after A-then-B concurrent /revalidate");

      // 2c. Concurrent /revalidate C(v4) & D(v5), released in D-then-C order -> D(v5) MUST win!
      aHtml = "<html>v4</html>";
      const pC = post("/revalidate", { path: "/proj/a.html", on: "box", sid: warmV3.sid, prevSha: warmV3.sha });
      while (revalGates.length < 1) await new Promise((r) => setTimeout(r, 5));
      aHtml = "<html>v5</html>";
      const pD = post("/revalidate", { path: "/proj/a.html", on: "box", sid: warmV3.sid, prevSha: warmV3.sha });
      while (revalGates.length < 2) await new Promise((r) => setTimeout(r, 5));
      const releaseC = revalGates.shift();
      const releaseD = revalGates.shift();
      releaseD(); // Release D FIRST!
      const resD = await pD;
      releaseC(); // Release C SECOND!
      const resC = await pC;
      assert.equal(resD.changed, true);
      assert.equal(resC.stale, true, "older C finishing after D must return stale:true");
      const warmV5 = await post("/browse", { path: "/proj/a.html", on: "box" });
      assert.equal(await fetch(warmV5.url).then((r) => r.text()), "<html>v5</html>", "warm open must serve v5 after D-then-C concurrent /revalidate");
    } finally {
      daemon.close();
    }

    // 3. DocView PDF page-turn key guard & WKWebView .op.lock + SRC_SIG coordination
    const feMain = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/main.js"), "utf8");
    const dvMain = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/docview/main.js"), "utf8");
    const wvBridge = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/file-editor/webview-bridge.js"), "utf8");
    const wvMain = fs.readFileSync(path.join(REPO_ROOT, "overlay/mods/web-viewer/main.js"), "utf8");
    assert.ok(feMain.includes("dv.preview?.key !== origKey"), "file-editor PDF page turn must guard against SWR doc key swap");
    assert.ok(feMain.includes("(meta?.cached || meta?.needsRevalidate)"), "file-editor WebView SWR must also revalidate when shared sibling assets are cached");
    assert.ok(dvMain.includes("this.preview?.key !== origKey"), "docview PDF page turn must guard against SWR doc key swap");
    assert.ok(wvBridge.includes(".op.lock") && wvBridge.includes("SRC_SIG"), "file-editor webview-bridge must coordinate compile publish with .op.lock and SRC_SIG");
    assert.ok(wvMain.includes(".op.lock") && wvMain.includes("SRC_SIG"), "web-viewer main must coordinate compile publish with .op.lock and SRC_SIG");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA17 [R4-INSTALL-HANDSHAKE-FAILCLOSED-EIO-AND-SUBTX]: fd3 EOF aborts worker, fail-closed .reclaim.lock, EIO preserves undo/journal, committed subtx returns compensated-install & retries parent unlink", { skip: process.platform === "win32" && "POSIX fd3/install.sh test" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca17-inst-"));
  const { spawn } = await import("node:child_process");
  try {
    // 1. P0-1: Closing fd 3 without "go" aborts worker with exit 111 (never executes command)
    const child = spawn("sh", ["-c", 'IFS= read -r _tok <&3 && [ "$_tok" = "go" ] || exit 111; exec "$@"', "herdr-locked", "sh", "-c", "echo WORKER_RAN"], {
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stdio[3].end(); // EOF without "go"!
    const code = await new Promise((r) => child.once("exit", r));
    assert.equal(code, 111, "worker must exit 111 on fd 3 EOF without go");
    assert.equal(out.trim(), "", "worker must never run before receiving exact go token");

    // 2. P0-2: Secondary .reclaim.lock is fail-closed (NEVER auto-unlinked on dead pid)
    const t2 = path.join(tmp, "t-reclaim-fc");
    const rec2 = path.join(t2, "data/herdr-recovery");
    fs.mkdirSync(rec2, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(rec2, ".op.lock"), JSON.stringify({ pid: 999999, host: os.hostname(), token: "dead-main" }) + "\n", { mode: 0o600 });
    const rl2 = path.join(rec2, ".op.lock.reclaim.lock");
    fs.writeFileSync(rl2, JSON.stringify({ pid: 999998, host: os.hostname(), token: "dead-rec" }) + "\n", { mode: 0o600 });
    assert.throws(() => acquireTargetLock(t2, { ownerPid: process.pid, timeoutMs: 200 }), /manual recovery/i);
    assert.equal(fs.existsSync(rl2), true, "fail-closed .reclaim.lock must not be auto-unlinked");

    const pm2 = path.join(tmp, "pm-fc.json");
    saveStoreAtomic(pm2, normalizeStore({ prompts: [{ id: "P-01", title: "a", prompt: "b" }] }));
    fs.writeFileSync(`${pm2}.lock`, JSON.stringify({ pid: 999999, host: os.hostname(), token: "dead" }) + "\n", { mode: 0o600 });
    fs.writeFileSync(`${pm2}.lock.reclaim.lock`, JSON.stringify({ pid: 999998, host: os.hostname(), token: "dead-r" }) + "\n", { mode: 0o600 });
    assert.throws(() => saveStoreAtomic(pm2, normalizeStore({ prompts: [{ id: "P-01", title: "x", prompt: "y" }] }), { timeoutMs: 200 }), /manual recovery/i);

    // 3. P0-3: Transient EIO on lstat(undoPath) aborts compensation and preserves undo + journal!
    const t3 = path.join(tmp, "t-eio-lstat");
    const rec3 = path.join(t3, "data/herdr-recovery");
    const undo3 = path.join(rec3, ".undo-eio");
    fs.mkdirSync(path.join(undo3, "mods/git-panel"), { recursive: true });
    fs.mkdirSync(path.join(t3, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(undo3, "mods/git-panel/main.js"), "// original-v1\n");
    fs.writeFileSync(path.join(t3, "mods/git-panel/main.js"), "// half-new\n");
    fs.writeFileSync(path.join(rec3, "tx.json"), JSON.stringify({
      op: "rollback",
      phase: "applying",
      undoDir: undo3,
      plannedRels: ["mods/git-panel"],
      hadPrevMap: { "mods/git-panel": true },
      swapped: [{ rel: "mods/git-panel", hadPrev: true }],
    }));
    const origLstat = fs.lstatSync;
    let injectedLstat = false;
    fs.lstatSync = (p, ...rest) => {
      if (!injectedLstat && String(p) === path.join(undo3, "mods/git-panel")) {
        injectedLstat = true;
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return origLstat.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => recoverInterruptedTx(t3), /EIO/);
    } finally {
      fs.lstatSync = origLstat;
    }
    assert.equal(fs.existsSync(path.join(rec3, "tx.json")), true, "transient EIO must keep tx.json");
    assert.equal(fs.existsSync(path.join(undo3, "mods/git-panel/main.js")), true, "transient EIO must keep undoDir");
    const rec3Ok = recoverInterruptedTx(t3);
    assert.equal(rec3Ok.recovered, true);
    assert.equal(fs.readFileSync(path.join(t3, "mods/git-panel/main.js"), "utf8"), "// original-v1\n");

    // 4. P1-1 & P1-2: Committed child tx-recovery.json handles transient EIO on parent tx.json unlink AND stops 1-rollback from undoing gen-A!
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods/git-panel/main.js"), "// ov\n");
    const t4 = path.join(tmp, "t-committed-subtx");
    fs.mkdirSync(path.join(t4, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(t4, "mods/git-panel/main.js"), "// pre-A\n");
    createGenerationSnapshot(t4, ov, "gen-A");
    fs.writeFileSync(path.join(t4, "mods/git-panel/main.js"), "// stable-A\n");
    const gB = createGenerationSnapshot(t4, ov, "gen-B", { beginInstallTx: true });
    // Target is already restored to stable-A; simulate crash right after tx-recovery.json reached phase=committed!
    const rec4 = path.join(t4, "data/herdr-recovery");
    fs.writeFileSync(path.join(rec4, "tx-recovery.json"), JSON.stringify({
      op: "rollback",
      phase: "committed",
      plannedRels: ["mods/git-panel"],
      nextLatest: "gen-A",
      popGenDir: gB.genDir,
      parentTxPath: path.join(rec4, "tx.json"),
      origInstallGenId: "gen-B",
    }));
    // Inject one-shot EIO on parent tx.json unlink!
    const origUnlink = fs.unlinkSync;
    let injectedUnlink = false;
    fs.unlinkSync = (p) => {
      if (!injectedUnlink && String(p) === path.join(rec4, "tx.json")) {
        injectedUnlink = true;
        throw Object.assign(new Error("EIO parent unlink"), { code: "EIO" });
      }
      return origUnlink.call(fs, p);
    };
    try {
      assert.throws(() => recoverInterruptedTx(t4), /EIO/);
    } finally {
      fs.unlinkSync = origUnlink;
    }
    assert.equal(fs.existsSync(path.join(rec4, "tx-recovery.json")), true, "transient parent unlink EIO must keep committed tx-recovery.json");
    assert.equal(fs.existsSync(gB.genDir), true, "transient parent unlink EIO must keep popGenDir until parent tx unlinks");
    // Now run single rollbackLatestGeneration() -> must finish gen-B recovery cleanly and NOT undo gen-A!
    const rb4 = rollbackLatestGeneration(t4);
    assert.equal(rb4.ok, true);
    assert.equal(rb4.genId, "gen-B", "committed recovery roll-forward must satisfy single rollback without undoing gen-A");
    assert.equal(fs.readFileSync(path.join(t4, "mods/git-panel/main.js"), "utf8"), "// stable-A\n");
    assert.equal(fs.existsSync(path.join(rec4, "generations/gen-A/manifest.json")), true, "gen-A must remain intact");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA18 [R4-FORGE-SPACE-PUSH-ALLREPOS-CLI-CACHE-AND-GIT-ROOT-SUBDIR]: space push URL, empty-repo createItem guard, shared readMe/#anon & CLI no-cache, Git root-switch log-128 & subdir 0-log", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca18-gf-"));
  try {
    // 1. P1-4: Space-containing local push URL in git remote -v MUST fail push verification!
    const spaced = detectRemotes([
      "origin\tgit@github.com:org/app.git (fetch)",
      "origin\tgit@github.com:org/app.git (push)",
      "origin\t/tmp/my archive folder/app.git (push)",
    ].join("\n"));
    assert.equal(resolveVerifiedRemote(spaced, "github", "org/app", { direction: "fetch" }), "origin");
    assert.equal(resolveVerifiedRemote(spaced, "github", "org/app", { direction: "push" }), null, "space-containing local push URL must be rejected");

    // 2. P1-5 & P1-6: Forge empty-repo createItem guard, shared normal readMe -> #u:A (not #anon), and CLI-only no cross-account cache!
    const forgeHref = new URL("../overlay/mods/git-panel/forge-cli.js", import.meta.url).href;
    const forgeDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      const state = { appHome: process.argv[1], execLog: [], handler: async () => ({ code: 0, stdout: "", stderr: "" }) };
      globalThis.__F18__ = state;
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-f18:///index.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-f18:///index.mjs") {
            return { format: "module", shortCircuit: true, source: \\\`
              export const appHome = () => globalThis.__F18__.appHome;
              export const home = () => globalThis.__F18__.appHome;
              export const hc = async () => ({});
              export const spaces = () => [];
              export const panes = () => [];
              export const exec = (c, a, o) => { globalThis.__F18__.execLog.push({ c, a, o }); return globalThis.__F18__.handler(c, a, o); };
            \\\` };
          }
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const forge = await import(${JSON.stringify(forgeHref)});

      // 2a. Empty repo ("All Repos") with git remote -v exit 128 MUST reject and NEVER invoke gh pr create!
      state.handler = async (cmd, args) => {
        if (cmd === "git" && args[0] === "remote") return { code: 128, stdout: "", stderr: "not a git repo" };
        return { code: 0, stdout: "", stderr: "" };
      };
      await assert.rejects(() => forge.createItem("github", { title: "T" }, { cwd: "/bad", repo: "" }), /唯一已验证/);
      assert.equal(state.execLog.some((e) => e.c === "gh" || e.a?.includes("pr")), false, "rejected createItem must NEVER run gh pr create");

      // 2b. Two concurrent normal readMe() sharing 1 in-flight request BOTH return "account-a" AND bind verifiedCliLogins (not #anon)!
      await forge.saveForgeConfig({ github: { host: "github.com", token: "" }, gitlab: { host: "", token: "" } });
      let releaseMe, apiUserCalls = 0;
      state.handler = async (cmd, args) => {
        if ([cmd, ...args].join(" ").includes("api user")) {
          apiUserCalls++;
          await new Promise((r) => { releaseMe = r; });
          return { code: 0, stdout: "account-a\\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      };
      const r1 = forge.readMe("github", { cwd: "/r", force: false });
      while (!releaseMe) await new Promise((r) => setTimeout(r, 2));
      const r2 = forge.readMe("github", { cwd: "/r", force: false });
      releaseMe();
      const [u1, u2] = await Promise.all([r1, r2]);
      assert.equal(u1, "account-a");
      assert.equal(u2, "account-a");
      assert.equal(apiUserCalls, 1, "two concurrent normal readMe calls must share 1 in-flight request");
      // Verify namespace bound to account-a (NOT #anon): listCacheKey uses verifiedCliLogins via getCachedList/readMe!
      // Also verify CLI-only listItems NEVER caches B's list under A when api user returns A and pr list returns B!
      let prCalls = 0;
      state.handler = async (cmd, args) => {
        const j = [cmd, ...args].join(" ");
        if (j.includes("api user")) return { code: 0, stdout: "account-a\\n", stderr: "" };
        if (j.includes("pr list")) {
          prCalls++;
          const who = prCalls === 1 ? "B-PR" : "A-PR";
          return { code: 0, stdout: JSON.stringify([{ number: prCalls, title: who, state: "OPEN", author: { login: who }, updatedAt: "2026-12-12T00:00:00Z" }]), stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      };
      const first = await forge.listItems("github", { cwd: "/r", repo: "org/a", force: true });
      assert.equal(first[0].title, "B-PR");
      const second = await forge.listItems("github", { cwd: "/r", repo: "org/a", force: false });
      assert.equal(second[0].title, "A-PR", "ambient CLI-only listItems must skip shared cache so B never pollutes A");
      console.log("CA18_FORGE_OK");
    `;
    const { stdout: fOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", forgeDriver, tmp], { timeout: 15000 });
    assert.ok(fOut.includes("CA18_FORGE_OK"));

    // 3. P1-3 & P2-1: Real git-panel/main.js execution:
    //    - SSH /repo -> /repo -> /repo/sub -> /repo/sub sends knownSig ["", sig, sig, sig] (0-log on first subdir entry!)
    //    - Repo identity change + log.code=128 clears old repo graph/refs/tips and throws (zero mixed-repo state!)
    const gpHref = new URL("../overlay/mods/git-panel/main.js", import.meta.url).href;
    const gpDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      const knownSigs = [];
      let curWhere = { cwd: "/repo", on: "ssh-box" };
      let mockMode = "normal";
      globalThis.__GP18__ = {
        appHome: process.argv[1],
        exec: async (cmd, args) => {
          if (cmd === "sh" && args[2] === "git-snap") {
            const boundary = args[3], cwd = args[4], knownSig = args[10] || "";
            knownSigs.push({ cwd, knownSig });
            if (mockMode === "nested-fail") {
              const b = boundary;
              return {
                code: 0,
                stdout: \`\\n\${b}:PROBE\\nOK\\n/repo/nested\\n/repo/nested/.git\\n\\n0\\n\${b}:SUB_CODES\\n0 0 0 0\\n\${b}:HIST_SIG\\n999-1\\n\${b}:SHALLOW_SIG\\nnone\\n\${b}:TIPS\\n\${"b".repeat(40)}\\n\${b}:LOG_SKIPPED\\n0\\n\${b}:STATUS_ERR\\n\\n\${b}:STATUS\\n# branch.oid \${"b".repeat(40)}\\0# branch.head main\\0\\n\${b}:REFS\\nrefs/heads/main\\x1f\${"b".repeat(40)}\\x1f\\x1e\\n\${b}:STASHES\\n\\n\${b}:REMOTESV\\norigin\\tgit@github.com:org/nested.git (fetch)\\n\\n\${b}:WORKTREES\\n\\n\${b}:LOG_CODE\\n128\\n\${b}:LOG\\n\\n\${b}:END\\n\`,
                stderr: "",
              };
            }
            const b = boundary;
            const sig = "111-222";
            const skipped = knownSig === sig ? "1" : "0";
            const sha = "a".repeat(40);
            const logPart = skipped === "1" ? "" : \`\\n\${b}:LOG_CODE\\n0\\n\${b}:LOG\\n\${sha}\\x1f\\x1fAlice\\x1f1700000000\\x1fInit commit\\x1e\`;
            return {
              code: 0,
              stdout: \`\\n\${b}:PROBE\\nOK\\n/repo\\n/repo/.git\\n\\n0\\n\${b}:SUB_CODES\\n0 0 0 0\\n\${b}:HIST_SIG\\n\${sig}\\n\${b}:SHALLOW_SIG\\nnone\\n\${b}:TIPS\\n\${sha}\\n\${b}:LOG_SKIPPED\\n\${skipped}\\n\${b}:STATUS_ERR\\n\\n\${b}:STATUS\\n# branch.oid \${sha}\\0# branch.head main\\0\\n\${b}:REFS\\nrefs/heads/main\\x1f\${sha}\\x1f\\x1e\\n\${b}:STASHES\\n\\n\${b}:REMOTESV\\norigin\\tgit@github.com:org/repo.git (fetch)\\n\\n\${b}:WORKTREES\\n\\n\${logPart}\\n\${b}:END\\n\`,
              stderr: "",
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-gp18:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-gp18:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-gp18:///base.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-gp18:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({}); export const PathBuilder = {};" };
          if (u === "herdr-gp18:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Checkbox = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ on() {}, set_value() {}, value: () => '' }) }; export const Input = {}; export const InputState = { new: () => ({ on() {}, set_value() {}, set_placeholder() {}, value: () => '', release() {} }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ on() {}, set_auto_grow() {}, set_value() {}, set_placeholder() {}, value: () => '', release() {} }) }; export const TextView = {}; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-gp18:///herdr.mjs") {
            return { format: "module", shortCircuit: true, source: \\\`
              export const appHome = () => globalThis.__GP18__.appHome;
              export const home = () => globalThis.__GP18__.appHome;
              export const exec = (c, a, o) => globalThis.__GP18__.exec(c, a, o);
              export const hc = async () => ({});
              export const notify = () => {};
              export const keys = () => ({});
              export const closeOverlay = () => {};
              export const spaces = () => [];
              export const panes = () => [];
              export const focused = () => null;
              export const machines = () => [];
              export const readTextFile = async () => "";
              export const watchFolder = () => ({ cancel() {} });
              export const theme = () => ({});
              export const settings = () => ({});
              export const props = () => ({});
              export const openOverlay = () => {}; export const terminals = () => [];
              export const nextCommand = () => {};
              export const run = () => {};
              export const shared = () => null;
              export const setShared = () => {};
              export const layout = () => ({});
              export const checking = () => true;
              export const window = () => ({ active: true });
            \\\` };
          }
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(gpHref)});
      const Panel = mod.default;
      globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
      const gp = new Panel();
      const tasks = [];
      const cx = { notify() {}, focus_handle: () => ({}), timer: { after: () => {} }, spawn(fn) { tasks.push(fn(cx)); } };
      gp.init({}, cx);
      gp.where = () => curWhere;
      gp.survey = () => {};
      gp.watch = () => {};
      const flush = async () => { while (tasks.length) { const batch = tasks.splice(0); await Promise.all(batch); } };

      // 1) /repo (cold) -> 2) /repo (warm) -> 3) /repo/sub (first subdir visit -> 0-log!) -> 4) /repo/sub (warm)
      gp.refresh(cx); await flush();
      assert.equal(gp.error, null, "first refresh must succeed without error: " + gp.error);
      gp.refresh(cx); await flush();
      curWhere = { cwd: "/repo/sub", on: "ssh-box" };
      gp.refresh(cx); await flush();
      gp.refresh(cx); await flush();
      assert.deepEqual(knownSigs.map((x) => Boolean(x.knownSig)), [false, true, true, true], "subdir switch /repo -> /repo/sub must reuse (on, root) knownSig for 0-log steady state");
      assert.equal(gp.commits.length, 1);

      // 5) Repo identity changes to /repo/nested and git log returns 128 -> MUST clear old repo state & set error!
      mockMode = "nested-fail";
      gp.refresh(cx); await flush();
      assert.equal(gp.root, null, "failed repo switch must clear old root instead of publishing mixed repo");
      assert.equal(gp.commits.length, 0, "failed repo switch must clear old commits");
      assert.equal(gp.sampledTips.length, 0, "failed repo switch must clear old tips");
      assert.ok(String(gp.error || "").includes("git log failed"), "failed repo switch must surface error");
      console.log("CA18_GP_OK");
    `;
    const { stdout: gOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", gpDriver, tmp], { timeout: 15000 });
    assert.ok(gOut.includes("CA18_GP_OK"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA19 [R4-PROMPT-SHARED-SYNC-DRAFT-HTML-SYMLINK-SEQ-AND-32CSS-PRIORITY]: syncFromSharedRev restores queued draft, symlink/realpath /revalidate seq & actual CSS dep priority over 32 prefills", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca19-ph-"));
  try {
    // 1. P1-7: Prompt Manager syncFromSharedRev() publishing rev 8 while rev-7 draft is queued MUST restore draft & warn!
    const pmHref = new URL("../overlay/mods/prompt-manager/main.js", import.meta.url).href;
    const pmDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let writes = 0, warned = 0;
      globalThis.__PM19__ = {
        appHome: process.argv[1],
        onNotify: () => { warned++; },
        exec: async (cmd, args) => {
          if (args.includes("save")) { writes++; return { code: 0, stdout: JSON.stringify({ ok: true, revision: 8 }), stderr: "" }; }
          return { code: 0, stdout: "/usr/bin/node\\n", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-pm19:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-pm19:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-pm19:///base.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-pm19:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({});" };
          if (u === "herdr-pm19:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Input = {}; export const InputState = { new: () => ({ set_value() {}, value: () => '' }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ set_value() {}, value: () => '' }) }; export const TextView = {}; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) }; export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {} }) };" };
          if (u === "herdr-pm19:///herdr.mjs") {
            return { format: "module", shortCircuit: true, source: \\\`
              export const window = () => ({ platform: 'macos' }); export const appHome = () => globalThis.__PM19__.appHome;
              export const home = () => globalThis.__PM19__.appHome;
              export const exec = (c, a, o) => globalThis.__PM19__.exec(c, a, o);
              export const writeTextFile = async () => {};
              export const checking = () => true;
              export const focused = () => null;
              export const nextCommand = () => {};
              export const notify = () => globalThis.__PM19__.onNotify();
              export const panes = () => [];
              export const props = () => ({});
              export const run = () => {};
              export const setShared = () => {};
              export const settings = () => ({});
              export const shared = () => null;
              export const spaces = () => [];
              export const theme = () => ({});
            \\\` };
          }
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(pmHref)});
      const Panel = mod.default;
      const p = new Panel();
      p.store = { version: 1, revision: 7, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "v7", category: "c1", prompt: "v7" }], trash: [] };
      p.diskRevision = 7; p.saveEpoch = 0; p.saveSeq = 0; p.queueChainEpoch = -1; p.queueChainRev = null; p.undoSeq = 0; p.rev = 1; p.editing = null;
      let releaseQueue;
      p.saveQueue = new Promise((r) => { releaseQueue = r; });
      const fields = { title: "", prompt: "" };
      p.edTitle = { set_value: (v) => { fields.title = v; } };
      p.edWhen = { set_value: () => {} }; p.edTags = { set_value: () => {} }; p.edNotes = { set_value: () => {} };
      p.edPrompt = { set_value: (v) => { fields.prompt = v; } }; p.edEnVariant = { set_value: () => {} };
      const tasks = [];
      const cx = { notify() {}, spawn(fn) { tasks.push(fn(cx)); } };
      p.persistStoreSilent(cx, null, { conflictDraft: { ed: { mode: "edit", id: "P-01" }, title: "queued-rev7-edit", prompt: "unsaved-body" } });
      // Another panel publishes rev 8 into shared cacheState
      const cacheState = globalThis.__herdrPromptManagerCache;
      cacheState.store = { version: 1, revision: 8, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "Peer v8", category: "c1", prompt: "v8" }], trash: [] };
      cacheState.rev = 2;
      p.syncFromSharedRev({ rev: 2 }, cx);
      releaseQueue();
      await Promise.all(tasks.splice(0));
      assert.equal(writes, 0, "superseded rev-7 save must not execute");
      assert.ok(warned >= 1, "user must be warned when queued draft is recovered on shared sync");
      assert.ok(p.editing, "queued draft must be restored into editor");
      assert.equal(fields.title, "queued-rev7-edit");
      assert.equal(fields.prompt, "unsaved-body");
      assert.equal(p.pendingConflictDrafts.length, 0);
      console.log("CA19_PM_OK");
    `;
    const { stdout: pmOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", pmDriver, tmp], { timeout: 15000 });
    assert.ok(pmOut.includes("CA19_PM_OK"));

    // 2. P1-8 & P1-9: HTML daemon symlink vs realpath concurrent /revalidate AND 32 unrelated CSS + only.css priority!
    const stateFile = path.join(tmp, "html-r4.json");
    let realHtml = "<html>v1</html>";
    let pageHtml = '<html><link rel="stylesheet" href="only.css">p</html>';
    const cssMap = new Map();
    for (let i = 0; i < 32; i++) cssMap.set(`/proj/other${i}.css`, `body{z-index:${i}}`);
    cssMap.set("/proj/only.css", "body{color:red}");
    const sha16 = (s) => crypto.createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex").slice(0, 16);
    let holdSymReval = false;
    let releaseSymReval = null;
    let lastRevalTargets = [];

    const mockExecRemote = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("html-meta")) {
        const fp = args[args.indexOf("html-meta") + 1];
        const canon = fp === "/proj/alias.html" ? "/proj/real.html" : fp;
        const body = canon === "/proj/page.html" ? pageHtml : realHtml;
        return { stdout: Buffer.concat([Buffer.from(`${canon}\0/proj\0---HERDR-BODY---\0R\0`, "utf8"), Buffer.from(body, "utf8")]) };
      }
      if (joined.includes("html-preview")) {
        const target = args[args.indexOf("html-preview") + 2];
        const body = cssMap.get(target) ?? (target === "/proj/page.html" ? pageHtml : realHtml);
        return { stdout: Buffer.concat([Buffer.from("R\0", "utf8"), Buffer.from(body, "utf8")]) };
      }
      if (joined.includes("html-reval")) {
        const idx = args.indexOf("html-reval");
        const fp = args[idx + 1];
        const tracked = args.slice(idx + 3);
        lastRevalTargets = tracked;
        const canon = fp === "/proj/alias.html" ? "/proj/real.html" : fp;
        const snapBody = canon === "/proj/page.html" ? pageHtml : realHtml;
        const snapHashes = tracked.map((t) => (cssMap.has(t) ? sha16(cssMap.get(t)) : "MISSING"));
        if (fp === "/proj/alias.html" && holdSymReval) {
          holdSymReval = false;
          await new Promise((r) => { releaseSymReval = r; });
        }
        const header = [canon, "/proj", ...snapHashes, "---HERDR-BODY---"].join("\0") + "\0R\0";
        return { stdout: Buffer.concat([Buffer.from(header, "utf8"), Buffer.from(snapBody, "utf8")]) };
      }
      throw new Error(`unexpected: ${joined}`);
    };

    const daemon = await createHtmlDaemon({ stateFile, homeDir: tmp, idleMs: 60000, execRemote: mockExecRemote });
    try {
      const post = (ep, body) => fetch(`http://127.0.0.1:${daemon.port}${ep}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": daemon.token },
        body: JSON.stringify(body),
      }).then((r) => r.json());

      // 2a. P1-8: Symlink alias.html reads v2 & pauses; real.html commits v3; release alias.html -> MUST NOT overwrite v3!
      const sAlias = await post("/browse", { path: "/proj/alias.html", on: "box" });
      const sReal = await post("/browse", { path: "/proj/real.html", on: "box" });
      realHtml = "<html>v2-stale</html>";
      holdSymReval = true;
      const pSym = post("/revalidate", { path: "/proj/alias.html", on: "box", sid: sAlias.sid, prevSha: sAlias.sha });
      while (!releaseSymReval) await new Promise((r) => setTimeout(r, 5));
      realHtml = "<html>v3-fresh</html>";
      const rReal = await post("/revalidate", { path: "/proj/real.html", on: "box", sid: sReal.sid, prevSha: sReal.sha });
      assert.equal(rReal.changed, true);
      releaseSymReval();
      const rSym = await pSym;
      assert.equal(rSym.stale, true, "delayed symlink /revalidate must be marked stale after realpath committed newer v3");
      const warmReal = await post("/browse", { path: "/proj/real.html", on: "box" });
      assert.equal(await fetch(warmReal.url).then((r) => r.text()), "<html>v3-fresh</html>", "warm realpath must still serve v3-fresh");

      // 2b. P1-9: Warm 32 unrelated CSS + only.css=red; mutate only.css=blue; cold open page.html, fetch only.css, then /revalidate -> MUST detect blue!
      const rSeed = await fetch(sReal.url);
      const ckSeed = (rSeed.headers.get("set-cookie") || "").split(";")[0];
      for (let i = 0; i < 32; i++) {
        await fetch(new URL(`other${i}.css`, sReal.url).href, { headers: { Cookie: ckSeed } });
      }
      await fetch(new URL("only.css", sReal.url).href, { headers: { Cookie: ckSeed } });
      cssMap.set("/proj/only.css", "body{color:blue}");

      const sPage = await post("/browse", { path: "/proj/page.html", on: "box" });
      const rPage = await fetch(sPage.url);
      const ckPage = (rPage.headers.get("set-cookie") || "").split(";")[0];
      // Page fetches its real dependency only.css -> must evict a speculative sibling slot and take priority!
      await fetch(new URL("only.css", sPage.url).href, { headers: { Cookie: ckPage } });
      const rvPage = await post("/revalidate", { path: "/proj/page.html", on: "box", sid: sPage.sid, prevSha: sPage.sha });
      assert.ok(lastRevalTargets.includes("/proj/only.css"), "actual page-requested only.css must be included in /revalidate targets despite 32 prefills");
      assert.equal(rvPage.changed, true, "/revalidate must detect only.css red -> blue");
      assert.equal(await fetch(new URL("only.css", sPage.url).href, { headers: { Cookie: ckPage } }).then((r) => r.text()), "body{color:blue}");
    } finally {
      daemon.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA20 [R5-INSTALL-STORE-EIO-GC-ROLLBACK-RECEIPT-AND-DEPS]: EIO never hijacks live locks/journals/GC/store, rollback retry stops at gen-B, subtx receipt separates removed & --install-deps runs once", { skip: process.platform === "win32" && "POSIX install.sh/chmod test" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca20-eio-"));
  const origReadFileSync = fs.readFileSync;
  const origUnlinkSync = fs.unlinkSync;
  try {
    // 1. P0-1: Install lock + Prompt store lock held >5s MUST abort on readFileSync EIO (NEVER replace live lock!)
    const tLock = path.join(tmp, "t-lock-eio");
    const liveLk = acquireTargetLock(tLock, { ownerPid: process.pid });
    const oldTime = new Date(Date.now() - 10000);
    fs.utimesSync(liveLk.lockPath, oldTime, oldTime);
    let eioHits = 0;
    fs.readFileSync = (p, ...rest) => {
      if (String(p) === liveLk.lockPath && eioHits < 2) {
        eioHits++;
        throw Object.assign(new Error("EIO lock read"), { code: "EIO" });
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => acquireTargetLock(tLock, { ownerPid: process.pid + 1, timeoutMs: 200 }), /EIO/);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    const stillToken = JSON.parse(fs.readFileSync(liveLk.lockPath, "utf8")).token;
    assert.equal(stillToken, liveLk.token, "live install lock token must survive readFileSync EIO");
    releaseTargetLock(tLock, { ownerPid: process.pid, token: liveLk.token });

    const pmPath = path.join(tmp, "pm-lock-eio.json");
    saveStoreAtomic(pmPath, normalizeStore({ prompts: [{ id: "P-01", title: "v1", prompt: "body" }] }));
    const pmLockPath = `${pmPath}.lock`;
    const pmLiveToken = "live-holder-token";
    fs.writeFileSync(pmLockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), token: pmLiveToken, createdAt: Date.now() - 10000 }) + "\n", { mode: 0o600 });
    fs.utimesSync(pmLockPath, oldTime, oldTime);
    let pmEioHits = 0;
    fs.readFileSync = (p, ...rest) => {
      if (String(p) === pmLockPath && pmEioHits < 2) {
        pmEioHits++;
        throw Object.assign(new Error("EIO pm lock"), { code: "EIO" });
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => saveStoreAtomic(pmPath, normalizeStore({ prompts: [{ id: "P-01", title: "hijacked", prompt: "x" }] })), /EIO/);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.equal(JSON.parse(fs.readFileSync(pmLockPath, "utf8")).token, pmLiveToken, "live prompt lock must survive readFileSync EIO");
    fs.unlinkSync(pmLockPath);

    // 2. P0-2: Journal readFileSync EIO blocks recoverInterruptedTx AND blocks new install from overwriting unrecovered tx.json!
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods/git-panel/main.js"), "// ov\n");
    const tJournal = path.join(tmp, "t-journal-eio");
    const txPathJ = path.join(tJournal, "data/herdr-recovery/tx.json");
    fs.mkdirSync(path.dirname(txPathJ), { recursive: true });
    fs.writeFileSync(txPathJ, JSON.stringify({ op: "install", phase: "applying", genId: "gen-old" }));
    let jHit = false;
    fs.readFileSync = (p, ...rest) => {
      if (!jHit && String(p) === txPathJ) {
        jHit = true;
        throw Object.assign(new Error("EIO journal"), { code: "EIO" });
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => createGenerationSnapshot(tJournal, ov, "gen-new", { beginInstallTx: true }), /EIO/);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.equal(JSON.parse(fs.readFileSync(txPathJ, "utf8")).genId, "gen-old", "new install must never overwrite unrecovered tx.json after EIO");

    // 3. P0-3: pruneGenerations() with manifest readFileSync EIO skips GC and preserves unique referenced object!
    const tGc = path.join(tmp, "t-gc-eio");
    fs.mkdirSync(path.join(tGc, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(tGc, "mods/git-panel/main.js"), "// unique-backup-blob\n");
    const g1 = createGenerationSnapshot(tGc, ov, "gen-gc-1");
    const gensRootGc = path.join(tGc, "data/herdr-recovery/generations");
    const objRootGc = path.join(tGc, "data/herdr-recovery/objects");
    const objsBefore = fs.readdirSync(objRootGc);
    assert.ok(objsBefore.length >= 1);
    const mfPathGc = path.join(g1.genDir, "manifest.json");
    let mfHit = false;
    fs.readFileSync = (p, ...rest) => {
      if (!mfHit && String(p) === mfPathGc) {
        mfHit = true;
        throw Object.assign(new Error("EIO manifest"), { code: "EIO" });
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    try {
      const pr = pruneGenerations(gensRootGc, 10);
      assert.equal(pr.kept, 1);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.deepEqual(fs.readdirSync(objRootGc).sort(), objsBefore.sort(), "object GC must skip deletion on manifest EIO");

    // 4. P0-4: Prompt CAS primary readFileSync EIO NEVER falls back to stale .bak (rev 8) or resets primary (rev 7 -> rev 1)!
    const pmCas = path.join(tmp, "pm-cas-eio.json");
    saveStoreAtomic(pmCas, normalizeStore({ prompts: [{ id: "P-01", title: "rev1", prompt: "a" }] }));
    for (let r = 2; r <= 8; r++) {
      saveStoreAtomic(pmCas, normalizeStore({ prompts: [{ id: "P-01", title: `rev${r}`, prompt: `b${r}` }] }));
    }
    // Primary is rev 8, now save rev 9 -> .bak is rev 8, primary is rev 9
    const saved9 = saveStoreAtomic(pmCas, normalizeStore({ prompts: [{ id: "P-01", title: "rev9-latest", prompt: "latest" }] }));
    assert.equal(saved9.revision, 9);
    let casHit = false;
    fs.readFileSync = (p, ...rest) => {
      if (!casHit && String(p) === pmCas) {
        casHit = true;
        throw Object.assign(new Error("EIO primary store"), { code: "EIO" });
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => saveStoreAtomic(pmCas, normalizeStore({ prompts: [{ id: "P-01", title: "stale-overwrite", prompt: "bad" }] }), { expectedRevision: 8 }), /EIO/);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    const primaryAfter = JSON.parse(fs.readFileSync(pmCas, "utf8"));
    assert.equal(primaryAfter.revision, 9);
    assert.equal(primaryAfter.prompts[0].title, "rev9-latest", "primary store must never be overwritten by stale .bak fallback on EIO");
    // Explicit backup restore works when deliberately invoked
    const restoredBak = restoreStoreFromBackup(pmCas);
    assert.equal(restoredBak.ok, true);
    assert.equal(restoredBak.store.prompts[0].title, "rev8");
    // loadOrSeedStore on existing primary with EIO MUST throw and NEVER reset to rev 1
    let seedHit = false;
    fs.readFileSync = (p, ...rest) => {
      if (!seedHit && String(p) === pmCas) {
        seedHit = true;
        throw Object.assign(new Error("EIO loadOrSeed"), { code: "EIO" });
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    try {
      await assert.rejects(() => loadOrSeedStore({ storePath: pmCas, seedStarter: true }), /EIO/);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.equal(JSON.parse(fs.readFileSync(pmCas, "utf8")).prompts[0].title, "rev8");

    // 5. P1-1 (R4): Normal rollback B where final unlink(tx.json) fails once -> retry consumes receipt and NEVER undoes gen-A!
    const tRb = path.join(tmp, "t-rb-retry");
    fs.mkdirSync(path.join(tRb, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(tRb, "mods/git-panel/main.js"), "// pre-A\n");
    createGenerationSnapshot(tRb, ov, "gen-A");
    fs.writeFileSync(path.join(tRb, "mods/git-panel/main.js"), "// state-A\n");
    createGenerationSnapshot(tRb, ov, "gen-B");
    fs.writeFileSync(path.join(tRb, "mods/git-panel/main.js"), "// state-B\n");
    const txRb = path.join(tRb, "data/herdr-recovery/tx.json");
    let rbUnlinkHit = false;
    fs.unlinkSync = (p) => {
      if (!rbUnlinkHit && String(p) === txRb) {
        rbUnlinkHit = true;
        throw Object.assign(new Error("EIO final tx unlink"), { code: "EIO" });
      }
      return origUnlinkSync.call(fs, p);
    };
    let rbFirst;
    try {
      rbFirst = rollbackLatestGeneration(tRb);
    } finally {
      fs.unlinkSync = origUnlinkSync;
    }
    assert.equal(rbFirst.ok, false);
    assert.equal(fs.existsSync(txRb), true, "committed tx.json must remain on disk for retry");
    const rbRetry = rollbackLatestGeneration(tRb);
    assert.equal(rbRetry.ok, true);
    assert.equal(rbRetry.genId, "gen-B", "retry must finish gen-B receipt and NEVER undo gen-A");
    assert.equal(fs.readFileSync(path.join(tRb, "mods/git-panel/main.js"), "utf8"), "// state-A\n");
    assert.equal(fs.existsSync(path.join(tRb, "data/herdr-recovery/generations/gen-A/manifest.json")), true);

    // 6. P2-2 (R4): Committed subtx recovery receipt separates restored vs removed accurately!
    const tSub = path.join(tmp, "t-subtx-receipt");
    const recSub = path.join(tSub, "data/herdr-recovery");
    fs.mkdirSync(recSub, { recursive: true });
    fs.writeFileSync(path.join(recSub, "tx-recovery.json"), JSON.stringify({
      op: "rollback",
      phase: "committed",
      plannedRels: ["mods/git-panel", "mods/new-added"],
      restoreRels: ["mods/git-panel"],
      removeRels: ["mods/new-added"],
      nextLatest: null,
      origInstallGenId: "gen-sub-1",
    }));
    const recRes = recoverInterruptedTx(tSub);
    assert.equal(recRes.action, "compensated-install");
    assert.deepEqual(recRes.restored, ["mods/git-panel"]);
    assert.deepEqual(recRes.removed, ["mods/new-added"]);

    // 7. P2-1 (R4): install.sh --install-deps runs brew install ONLY ONCE (outer shell only, never in locked child)!
    const binDir = path.join(tmp, "fake-bin");
    fs.mkdirSync(binDir, { recursive: true });
    const brewLog = path.join(tmp, "brew.log");
    fs.writeFileSync(path.join(binDir, "brew"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(brewLog)}\nexit 0\n`, { mode: 0o755 });
    const fakeNode = path.join(binDir, "node");
    fs.writeFileSync(fakeNode, `#!/bin/sh\nif [ "$2" = "run-locked" ]; then\n  tgt="$4"\n  while [ "$1" != "--" ] && [ $# -gt 0 ]; do shift; done\n  shift\n  HERDR_LOCKED_EXEC=1 HERDR_LOCKED_TARGET="$tgt" HERDR_LOCK_OWNER_PID=$$ exec "$@"\nfi\nexit 0\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "herdr-app"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "rsync"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const tDeps = path.join(tmp, "t-deps-once");
    await execFileAsync("bash", [path.join(REPO_ROOT, "install.sh"), "--target", tDeps, "--install-deps", "--skip-tests"], {
      env: { ...process.env, PATH: `${binDir}:/usr/bin:/bin` },
      timeout: 15000,
    }).catch(() => {});
    const brewCalls = fs.readFileSync(brewLog, "utf8").trim().split("\n").filter(Boolean);
    assert.ok(brewCalls.length >= 4, `expected every brew command, got ${brewCalls.length}`);
    assert.equal(new Set(brewCalls).size, brewCalls.length, `each brew command must run once, not again across locked re-entry: ${brewCalls.join(" | ")}`);
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.unlinkSync = origUnlinkSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA21 [R5-GIT-PAGINATED-SUBDIR-FORGE-CONCURRENT-FF-AND-PROMPT-DRAFTS-CAS]: paginated subdir refreshes new HEAD, concurrent SSH checkout binds target ref, multi-draft defer & CAS rev monotonicity", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca21-gfp-"));
  try {
    // 1. P1-2 (R4): Git panel paginated to 700 commits -> switch to /repo/sub returning new HEAD -> requests 700 & updates graph (NOT stuck on old HEAD!)
    const gpHref = new URL("../overlay/mods/git-panel/main.js", import.meta.url).href;
    const gpDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      const limits = [];
      let curWhere = { cwd: "/repo", on: "ssh-box" };
      let headMode = "old";
      const mkSha = (p, i) => (p + String(i).padStart(39, "0")).slice(0, 40);
      globalThis.__GP21__ = {
        appHome: process.argv[1],
        exec: async (cmd, args) => {
          if (cmd === "sh" && args[2] === "git-snap") {
            const b = args[3], lim = Number(args[5]), knownSig = args[10] || "";
            limits.push(lim);
            const sig = headMode === "old" ? "sig-old" : "sig-new";
            const sha = headMode === "old" ? mkSha("a", 1) : mkSha("b", 1);
            const subj = headMode === "old" ? "Old HEAD commit" : "New HEAD commit";
            const skipped = knownSig === sig ? "1" : "0";
            const logPart = skipped === "1" ? "" : \`\\n\${b}:LOG_CODE\\n0\\n\${b}:LOG\\n\${sha}\\x1f\\x1fAlice\\x1f1700000000\\x1f\${subj}\\x1e\`;
            return {
              code: 0,
              stdout: \`\\n\${b}:PROBE\\nOK\\n/repo\\n/repo/.git\\n\\n0\\n\${b}:SUB_CODES\\n0 0 0 0\\n\${b}:HIST_SIG\\n\${sig}\\n\${b}:SHALLOW_SIG\\nnone\\n\${b}:TIPS\\n\${sha}\\n\${b}:LOG_SKIPPED\\n\${skipped}\\n\${b}:STATUS_ERR\\n\\n\${b}:STATUS\\n# branch.oid \${sha}\\0# branch.head main\\0\\n\${b}:REFS\\nrefs/heads/main\\x1f\${sha}\\x1f\\x1e\\n\${b}:STASHES\\n\\n\${b}:REMOTESV\\norigin\\tgit@github.com:org/repo.git (fetch)\\n\\n\${b}:WORKTREES\\n\\n\${logPart}\\n\${b}:END\\n\`,
              stderr: "",
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-gp21:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-gp21:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-gp21:///base.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-gp21:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({}); export const PathBuilder = {};" };
          if (u === "herdr-gp21:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Checkbox = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ on() {}, set_value() {}, value: () => '' }) }; export const Input = {}; export const InputState = { new: () => ({ on() {}, set_value() {}, set_placeholder() {}, value: () => '', release() {} }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ on() {}, set_auto_grow() {}, set_value() {}, set_placeholder() {}, value: () => '', release() {} }) }; export const TextView = {}; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-gp21:///herdr.mjs") {
            return { format: "module", shortCircuit: true, source: \\\`
              export const appHome = () => globalThis.__GP21__.appHome;
              export const home = () => globalThis.__GP21__.appHome;
              export const exec = (c, a, o) => globalThis.__GP21__.exec(c, a, o);
              export const hc = async () => ({});
              export const notify = () => {};
              export const keys = () => ({});
              export const closeOverlay = () => {};
              export const spaces = () => [];
              export const panes = () => [];
              export const focused = () => null;
              export const machines = () => [];
              export const readTextFile = async () => "";
              export const watchFolder = () => ({ cancel() {} });
              export const theme = () => ({});
              export const settings = () => ({});
              export const props = () => ({});
              export const openOverlay = () => {}; export const terminals = () => [];
              export const nextCommand = () => {};
              export const run = () => {};
              export const shared = () => null;
              export const setShared = () => {};
              export const layout = () => ({});
              export const checking = () => true;
              export const window = () => ({ active: true });
            \\\` };
          }
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(gpHref)});
      globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
      const gp = new mod.default();
      const tasks = [];
      const cx = { notify() {}, focus_handle: () => ({}), timer: { after: () => {} }, spawn(fn) { tasks.push(fn(cx)); } };
      gp.init({}, cx);
      gp.where = () => curWhere;
      gp.survey = () => {};
      gp.watch = () => {};
      const flush = async () => { while (tasks.length) { const batch = tasks.splice(0); await Promise.all(batch); } };

      gp.refresh(cx); await flush();
      // Simulate user paginated to 700 commits and saved root cache
      gp.limit = 700; gp.loadedWindow = 700; gp.loadedLimit = 700;
      gp.saveSnap(gp.key());
      // Switch to /repo/sub with new HEAD
      curWhere = { cwd: "/repo/sub", on: "ssh-box" };
      headMode = "new";
      gp.refresh(cx); await flush();
      assert.equal(limits[limits.length - 1], 700, "subdir visit after 700-commit pagination must request limit 700");
      assert.equal(gp.commits[0]?.subject, "New HEAD commit", "history graph must update to new HEAD instead of staying stuck on old HEAD");
      assert.equal(gp.stale, false);
      assert.equal(gp.error, null);
      console.log("CA21_GP_OK");
    `;
    const { stdout: gpOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", gpDriver, tmp], { timeout: 15000 });
    assert.ok(gpOut.includes("CA21_GP_OK"));

    // 2. P1-3 (R4): Concurrent Forge SSH checkout on existing pr-12 & pr-34 MUST NEVER fast-forward pr-34 to tip-12!
    const upstream = path.join(tmp, "up.git");
    const work = path.join(tmp, "work");
    fs.mkdirSync(upstream, { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    const g = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    g(upstream, ["init", "--bare", "-b", "main"]);
    g(work, ["init", "-b", "main"]);
    g(work, ["config", "user.email", "t@example.com"]);
    g(work, ["config", "user.name", "T"]);
    fs.writeFileSync(path.join(work, "base.txt"), "base\n");
    g(work, ["add", "."]);
    g(work, ["commit", "-m", "base"]);
    g(work, ["remote", "add", "origin", upstream]);
    g(work, ["push", "origin", "main"]);
    // Local pr-12 & pr-34 start at base; upstream refs/pull/12/head & 34/head advance independently!
    g(work, ["branch", "pr-12", "main"]);
    g(work, ["branch", "pr-34", "main"]);
    g(work, ["checkout", "-b", "src-12", "main"]);
    fs.writeFileSync(path.join(work, "p12.txt"), "12\n");
    g(work, ["add", "."]);
    g(work, ["commit", "-m", "tip-12"]);
    const tip12 = g(work, ["rev-parse", "HEAD"]);
    g(work, ["push", "origin", "HEAD:refs/pull/12/head"]);
    g(work, ["checkout", "-b", "src-34", "main"]);
    fs.writeFileSync(path.join(work, "p34.txt"), "34\n");
    g(work, ["add", "."]);
    g(work, ["commit", "-m", "tip-34"]);
    const tip34 = g(work, ["rev-parse", "HEAD"]);
    g(work, ["push", "origin", "HEAD:refs/pull/34/head"]);
    g(work, ["checkout", "main"]);

    const forgeHref = new URL("../overlay/mods/git-panel/forge-cli.js", import.meta.url).href;
    const forgeDriver = `
      import assert from "node:assert/strict";
      import { execFile } from "node:child_process";
      import { promisify } from "node:util";
      import { register } from "node:module";
      const execFileAsync = promisify(execFile);
      const [appHome, work, upstream, tip12, tip34] = process.argv.slice(1);
      let pauseCheckout12 = true, release12 = null;
      globalThis.__F21__ = {
        appHome,
        exec: async (cmd, args) => {
          if (cmd === "git" && args[0] === "remote") return { code: 0, stdout: "origin\\tgit@github.com:org/A.git (fetch)\\norigin\\tgit@github.com:org/A.git (push)\\n", stderr: "" };
          if (cmd === "gh" || (cmd === "env" && args.includes("gh"))) return { code: 127, stdout: "", stderr: "gh: command not found" };
          if (cmd === "sh" && args[1]?.includes("command -v")) return { code: 1, stdout: "", stderr: "" };
          if (cmd === "git") {
            if (args[0] === "checkout" && args[1] === "pr-12" && pauseCheckout12) {
              pauseCheckout12 = false;
              await new Promise((r) => { release12 = r; });
            }
            const realArgs = args.map((x) => (x === "git@github.com:org/A.git" ? upstream : x));
            try {
              const r = await execFileAsync("git", realArgs, { cwd: work, encoding: "utf8" });
              return { code: 0, stdout: r.stdout, stderr: r.stderr };
            } catch (e) {
              return { code: Number.isInteger(e?.code) ? e.code : 1, stdout: e?.stdout ?? "", stderr: e?.stderr ?? "" };
            }
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-f21:///index.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-f21:///index.mjs") {
            return { format: "module", shortCircuit: true, source: \\\`
              export const appHome = () => globalThis.__F21__.appHome;
              export const home = () => globalThis.__F21__.appHome;
              export const hc = async () => ({});
              export const spaces = () => [];
              export const panes = () => [];
              export const exec = (c, a, o) => globalThis.__F21__.exec(c, a, o);
            \\\` };
          }
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const forge = await import(${JSON.stringify(forgeHref)});
      const p12 = forge.checkoutItem("github", 12, { cwd: work, on: "ssh-box", repo: "org/A" });
      while (!release12) await new Promise((r) => setTimeout(r, 5));
      await forge.checkoutItem("github", 34, { cwd: work, on: "ssh-box", repo: "org/A" });
      release12();
      await p12;
      const got12 = (await execFileAsync("git", ["rev-parse", "refs/heads/pr-12"], { cwd: work, encoding: "utf8" })).stdout.trim();
      const got34 = (await execFileAsync("git", ["rev-parse", "refs/heads/pr-34"], { cwd: work, encoding: "utf8" })).stdout.trim();
      assert.equal(got12, tip12, "pr-12 must advance to tip-12");
      assert.equal(got34, tip34, "pr-34 must stay on tip-34 and NEVER be fast-forwarded to tip-12");
      console.log("CA21_FORGE_OK");
    `;
    const { stdout: fOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", forgeDriver, tmp, work, upstream, tip12, tip34], { timeout: 15000 });
    assert.ok(fOut.includes("CA21_FORGE_OK"));

    // 3. P1-4 & P1-5 (R4): Prompt Manager preserves multi-entry drafts (P-01 & P-02, incl. when editing P-03) AND late rev-8 conflict never regresses rev 9!
    const pmHref = new URL("../overlay/mods/prompt-manager/main.js", import.meta.url).href;
    const pmDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let releaseConflictSave = null, lastNote = "";
      globalThis.__PM21__ = {
        appHome: process.argv[1],
        onNotify: (o) => { lastNote = o?.body || ""; },
        exec: async (cmd, args) => {
          if (args.includes("save")) {
            await new Promise((r) => { releaseConflictSave = r; });
            return {
              code: 0,
              stdout: JSON.stringify({
                ok: false,
                conflict: true,
                revision: 8,
                store: { version: 1, revision: 8, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "Stale rev8", category: "c1", prompt: "v8" }], trash: [] },
              }),
              stderr: "",
            };
          }
          return { code: 0, stdout: "/usr/bin/node\\n", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-pm21:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-pm21:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-pm21:///base.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-pm21:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({});" };
          if (u === "herdr-pm21:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Input = {}; export const InputState = { new: () => ({ set_value() {}, value: () => '' }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ set_value() {}, value: () => '' }) }; export const TextView = {}; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) }; export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {} }) };" };
          if (u === "herdr-pm21:///herdr.mjs") {
            return { format: "module", shortCircuit: true, source: \\\`
              export const window = () => ({ platform: 'macos' }); export const appHome = () => globalThis.__PM21__.appHome;
              export const home = () => globalThis.__PM21__.appHome;
              export const exec = (c, a, o) => globalThis.__PM21__.exec(c, a, o);
              export const writeTextFile = async () => {};
              export const checking = () => true;
              export const focused = () => null;
              export const nextCommand = () => {};
              export const notify = (o) => globalThis.__PM21__.onNotify(o);
              export const panes = () => [];
              export const props = () => ({});
              export const run = () => {};
              export const setShared = () => {};
              export const settings = () => ({});
              export const shared = () => null;
              export const spaces = () => [];
              export const theme = () => ({});
            \\\` };
          }
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(pmHref)});
      const p = new mod.default();
      p.store = { version: 1, revision: 7, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "v7", category: "c1", prompt: "v7" }], trash: [] };
      p.diskRevision = 7; p.saveEpoch = 0; p.saveSeq = 0; p.queueChainEpoch = -1; p.queueChainRev = null; p.undoSeq = 0; p.rev = 1; p.editing = null;
      p.pendingConflictDrafts = []; p.deferredConflictDrafts = [];
      let releaseQ;
      p.saveQueue = new Promise((r) => { releaseQ = r; });
      const fields = { title: "", prompt: "" };
      p.edTitle = { set_value: (v) => { fields.title = v; } };
      p.edWhen = { set_value: () => {} }; p.edTags = { set_value: () => {} }; p.edNotes = { set_value: () => {} };
      p.edPrompt = { set_value: (v) => { fields.prompt = v; } }; p.edEnVariant = { set_value: () => {} };
      const tasks = [];
      const cx = { notify() {}, spawn(fn) { tasks.push(fn(cx)); } };
      // 3a. Queue P-01 & P-02 while user is currently editing P-03, then shared sync rev 8 arrives -> BOTH drafts must be preserved!
      p.persistStoreSilent(cx, null, { conflictDraft: { ed: { id: "P-01" }, title: "draft-P01", prompt: "body-P01" } });
      p.persistStoreSilent(cx, null, { conflictDraft: { ed: { id: "P-02" }, title: "draft-P02", prompt: "body-P02" } });
      p.editing = { id: "P-03" };
      const cacheState = globalThis.__herdrPromptManagerCache;
      cacheState.store = { version: 1, revision: 8, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "Peer v8", category: "c1", prompt: "v8" }], trash: [] };
      cacheState.rev = 2;
      p.syncFromSharedRev({ rev: 2 }, cx);
      releaseQ();
      await Promise.all(tasks.splice(0));
      assert.equal(p.editing.id, "P-03", "must not clobber active P-03 editor");
      assert.equal(p.deferredConflictDrafts.length, 2, "both P-01 & P-02 unsaved drafts must be deferred, NEVER dropped");
      assert.ok(lastNote.includes("暂存") && lastNote.includes("2"), "notification must accurately say drafts are deferred");
      // Finish editing P-03 -> P-02 restores first, then finish P-02 -> P-01 restores!
      p.editing = null;
      p.flushDeferredConflictDrafts({ notifyUser: true, cx });
      assert.equal(p.editing.id, "P-02");
      assert.equal(fields.title, "draft-P02");
      p.editing = null;
      p.flushDeferredConflictDrafts({ notifyUser: true, cx });
      assert.equal(p.editing.id, "P-01");
      assert.equal(fields.title, "draft-P01");
      assert.equal(p.deferredConflictDrafts.length, 0);

      // 3b. Late CAS conflict receipt (rev 8) arriving AFTER shared sync to rev 9 MUST NOT regress rev 9 -> rev 8!
      p.editing = null;
      p.persistStoreSilent(cx, null, { conflictDraft: { ed: { id: "P-01" }, title: "unsaved-on-8", prompt: "b" } });
      while (!releaseConflictSave) await new Promise((r) => setTimeout(r, 5));
      cacheState.store = { version: 1, revision: 9, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "Peer v9", category: "c1", prompt: "v9" }], trash: [] };
      cacheState.rev = 3;
      p.syncFromSharedRev({ rev: 3 }, cx);
      assert.equal(p.diskRevision, 9);
      releaseConflictSave();
      await Promise.all(tasks.splice(0));
      assert.equal(p.diskRevision, 9, "late rev-8 CAS conflict must NEVER regress diskRevision from 9 to 8");
      assert.equal(p.store.prompts[0].title, "Peer v9");
      assert.equal(cacheState.store.revision, 9, "shared cacheState must stay at rev 9");
      console.log("CA21_PM_OK");
    `;
    const { stdout: pmOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", pmDriver, tmp], { timeout: 15000 });
    assert.ok(pmOut.includes("CA21_PM_OK"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA22 [R5-HTML-CONCURRENT-BROWSE-LATE-CSS-REVAL-AND-DOCVIEW-SWR-HANDOFF]: concurrent symlink/real cold /browse keeps v2, late CSS hit triggers coalesced /wait-reval & DocView SWR hands off page 5", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca22-hd-"));
  try {
    // 1. P1-6 & P1-7 (R4): HTML daemon concurrent cold /browse (symlink v1 vs real v2) + late (>150ms) CSS shared-cache hit triggers coalesced /wait-reval!
    const stateFile = path.join(tmp, "html-r5.json");
    let realHtml = "<html>v1-old</html>";
    const pageHtml = '<html><link rel="stylesheet" href="only.css">p</html>';
    const cssMap = new Map();
    for (let i = 0; i < 32; i++) cssMap.set(`/proj/other${i}.css`, `body{z-index:${i}}`);
    cssMap.set("/proj/only.css", "body{color:red}");
    const sha16 = (s) => crypto.createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex").slice(0, 16);
    let holdAliasBrowse = true, releaseAliasBrowse = null;

    const mockExecRemote = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("html-meta")) {
        const fp = args[args.indexOf("html-meta") + 1];
        const canon = fp === "/proj/alias.html" ? "/proj/real.html" : fp;
        const snapBody = canon === "/proj/page.html" ? pageHtml : realHtml;
        if (fp === "/proj/alias.html" && holdAliasBrowse) {
          holdAliasBrowse = false;
          await new Promise((r) => { releaseAliasBrowse = r; });
        }
        return { stdout: Buffer.concat([Buffer.from(`${canon}\0/proj\0---HERDR-BODY---\0R\0`, "utf8"), Buffer.from(snapBody, "utf8")]) };
      }
      if (joined.includes("html-preview")) {
        const target = args[args.indexOf("html-preview") + 2];
        const body = cssMap.get(target) ?? (target === "/proj/page.html" ? pageHtml : realHtml);
        return { stdout: Buffer.concat([Buffer.from("R\0", "utf8"), Buffer.from(body, "utf8")]) };
      }
      if (joined.includes("html-reval")) {
        const idx = args.indexOf("html-reval");
        const fp = args[idx + 1];
        const tracked = args.slice(idx + 3);
        const canon = fp === "/proj/alias.html" ? "/proj/real.html" : fp;
        const snapBody = canon === "/proj/page.html" ? pageHtml : realHtml;
        const snapHashes = tracked.map((t) => (cssMap.has(t) ? sha16(cssMap.get(t)) : (t === "/proj/real.html" ? sha16(realHtml) : "MISSING")));
        const header = [canon, "/proj", ...snapHashes, "---HERDR-BODY---"].join("\0") + "\0R\0";
        return { stdout: Buffer.concat([Buffer.from(header, "utf8"), Buffer.from(snapBody, "utf8")]) };
      }
      throw new Error(`unexpected: ${joined}`);
    };

    const daemon = await createHtmlDaemon({ stateFile, homeDir: tmp, idleMs: 60000, execRemote: mockExecRemote });
    try {
      const post = (ep, body) => fetch(`http://127.0.0.1:${daemon.port}${ep}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": daemon.token },
        body: JSON.stringify(body),
      }).then((r) => r.json());

      // 1a. Concurrent cold /browse: alias.html reads v1 & pauses -> real.html reads & commits v2 -> release alias.html -> warm real.html MUST serve v2!
      const pAlias = post("/browse", { path: "/proj/alias.html", on: "box" });
      while (!releaseAliasBrowse) await new Promise((r) => setTimeout(r, 5));
      realHtml = "<html>v2-fresh</html>";
      await post("/browse", { path: "/proj/real.html", on: "box" });
      releaseAliasBrowse();
      await pAlias;
      const warmReal = await post("/browse", { path: "/proj/real.html", on: "box" });
      assert.equal(warmReal.cached, true);
      assert.equal(await fetch(warmReal.url).then((r) => r.text()), "<html>v2-fresh</html>", "delayed cold symlink /browse must never overwrite newer realpath v2");

      // 1b. Late (>150ms) first request to shared-cache only.css MUST trigger coalesced daemon reval & wake /wait-reval!
      const rSeed = await fetch(warmReal.url);
      const ckSeed = (rSeed.headers.get("set-cookie") || "").split(";")[0];
      for (let i = 0; i < 32; i++) {
        await fetch(new URL(`other${i}.css`, warmReal.url).href, { headers: { Cookie: ckSeed } });
      }
      await fetch(new URL("only.css", warmReal.url).href, { headers: { Cookie: ckSeed } });
      cssMap.set("/proj/only.css", "body{color:blue}");

      const sPage = await post("/browse", { path: "/proj/page.html", on: "box" });
      const rv1 = await post("/revalidate", { path: "/proj/page.html", on: "box", sid: sPage.sid, prevSha: sPage.sha });
      assert.equal(rv1.changed, false);
      const waitP = post("/wait-reval", { sid: sPage.sid, timeoutMs: 4000 });
      // Wait well past the old 120ms fixed window BEFORE page requests only.css!
      await new Promise((r) => setTimeout(r, 180));
      const rPage = await fetch(sPage.url);
      const ckPage = (rPage.headers.get("set-cookie") || "").split(";")[0];
      const firstCss = await fetch(new URL("only.css", sPage.url).href, { headers: { Cookie: ckPage } }).then((r) => r.text());
      assert.equal(firstCss, "body{color:red}");
      const wake = await waitP;
      assert.equal(wake.ok, true);
      assert.equal(wake.changed, true, "first shared-cache hit on late only.css must trigger coalesced reval & wake /wait-reval");
      const reloadedCss = await fetch(new URL("only.css", sPage.url).href, { headers: { Cookie: ckPage } }).then((r) => r.text());
      assert.equal(reloadedCss, "body{color:blue}", "reload after wake must serve updated blue CSS");
    } finally {
      daemon.close();
    }

    // 2. P1-8 (R4): Real DocView SWR handoff across key swap: user clicks 3, 4, 5 while key2 renders 2, 3, 4 -> hands off page 5 to key2!
    const dvHref = new URL("../overlay/mods/docview/main.js", import.meta.url).href;
    const dvDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let releaseOldNav = null;
      const requested = [];
      let clickSteps = [3, 4, 5];
      let dvInst = null;
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-dv22:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-dv22:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-dv22:///base.mjs", shortCircuit: true };
          if (s.endsWith("/engine.js") || s === "./engine.js") return { url: "herdr-dv22:///engine.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-dv22:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({});" };
          if (u === "herdr-dv22:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ release() {} }) }; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const TextView = {}; export const h_virtual_list = () => ({}); export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-dv22:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => '/tmp'; export const home = () => '/tmp'; export const checking = () => true; export const run = () => {}; export const cmd = () => {}; export const exec = async () => ({ code: 0, stdout: '', stderr: '' }); export const focused = () => null; export const hc = async () => ({}); export const layout = () => ({}); export const nextCommand = () => {}; export const notify = () => {}; export const panes = () => []; export const props = () => ({}); export const setShared = () => {}; export const settings = () => ({}); export const shared = () => null; export const openOverlay = () => {}; export const terminals = () => []; export const spaces = () => []; export const theme = () => ({}); export const watchFolder = () => ({ cancel() {} }); export const window = () => ({ active: true }); export const writeClipboard = () => {};" };
          if (u === "herdr-dv22:///engine.mjs") return { format: "module", shortCircuit: true, source: \\\`
            export const address = () => "";
            export const baseName = (p) => String(p || "");
            export const cachedPageSync = () => null;
            export const cachedPreviewSync = () => null;
            export const columnName = () => "A";
            export const copyLocal = async () => "";
            export const docPreviewEpoch = () => 1;
            export const extension = () => "pdf";
            export const invalidateStat = () => {};
            export const isAbsolute = () => true;
            export const join = (...a) => a.join("/");
            export const loadPreview = async () => {};
            export const loadXlsxSheet = async () => ({});
            export const localCopy = async () => "";
            export const openLocal = async () => {};
            export const pageOf = (pdf, key, page) => globalThis.__DV22__.pageOf(pdf, key, page);
            export const pageText = async () => "";
            export const pagesOf = async () => [];
            export const previewKind = () => "pages";
            export const relAppPath = () => "";
            export const revalidateRemote = async () => ({ changed: false });
            export const saveToDownloads = async () => "";
            export const shouldApplyExactUpgrade = () => true;
            export const statFile = async () => null;
            export const thumbsOf = async () => [];
          \\\` };
          return next(u, c);
        }
      \`;
      globalThis.__DV22__ = {
        pageOf: async (pdf, key, page) => {
          requested.push({ key, page });
          if (key === "k1") {
            await new Promise((r) => { releaseOldNav = r; });
            return { page, path: "/tmp/old.png", ext: "png", width: 100, height: 100 };
          }
          if (clickSteps.length) {
            const nextClick = clickSteps.shift();
            dvInst.go(nextClick, cx);
          }
          return { page, path: \`/tmp/\${key}-\${page}.png\`, ext: "png", width: 100, height: 100 };
        },
      };
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(dvHref)});
      const tasks = [];
      const cx = { notify() {}, sleep: () => Promise.resolve(), spawn(fn) { tasks.push(fn(cx)); } };
      const dv = new mod.default();
      dvInst = dv;
      dv.token = 1;
      dv.file = { path: "/a.pdf", on: "ssh-box" };
      dv.viewer = { show: async () => true, showSyncIfReady: () => false };
      dv.strip = { key: null, thumbs: null, scroll: { scroll_to_item() {} } };
      dv.preview = { state: "ready", kind: "pages", pdf: "/p1.pdf", key: "k1", page: 1, pages: 10, path: "/tmp/k1-1.png", ext: "png", width: 100, height: 100 };
      // Start old key1 navigation to page 2 (hangs in pageOf)
      dv.go(2, cx);
      while (!releaseOldNav) await new Promise((r) => setTimeout(r, 2));
      // Now SWR apply() arrives with new key2 (page 1); during its 3-try loop user clicks 3, 4, 5!
      await dv.apply(
        { state: "ready", kind: "pages", pdf: "/p2.pdf", key: "k2", page: 1, pages: 10, path: "/tmp/k2-1.png", ext: "png", width: 100, height: 100, _epoch: 1 },
        dv.file,
        () => true,
        cx,
      );
      releaseOldNav();
      while (tasks.length) { const batch = tasks.splice(0); await Promise.all(batch); }
      assert.equal(dv.preview.key, "k2");
      assert.equal(dv.preview.page, 5, "SWR key swap must hand off page 5 to key2 navigation instead of stopping at page 4");
      assert.ok(requested.some((r) => r.key === "k2" && r.page === 5), "key2 must actually request page 5");
      console.log("CA22_DV_OK");
    `;
    const { stdout: dvOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", dvDriver], { timeout: 15000 });
    assert.ok(dvOut.includes("CA22_DV_OK"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA23 [R6-UNINSTALL-EIO-EMPTY-SCHEMA-AND-BACKUP-CAS]: uninstall EIO keeps backups, {} journal/manifest fail closed & restoreStoreFromBackup bumps CAS rev without overwriting .bak", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca23-r6-"));
  const origReadFileSync = fs.readFileSync;
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods/git-panel/main.js"), "// ov\n");

    // 1. P0-1 (R5): uninstallWorkbench hitting EIO on baseline.json aborts cleanly & preserves baseline, generations & objects!
    const tUn = path.join(tmp, "t-uninst-eio");
    fs.mkdirSync(path.join(tUn, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(tUn, "mods/git-panel/main.js"), "// original-user-mod\n");
    createGenerationSnapshot(tUn, ov, "gen-u1");
    fs.writeFileSync(path.join(tUn, "mods/git-panel/main.js"), "// upgraded-mod\n");
    const bPath = path.join(tUn, "data/herdr-recovery/baseline.json");
    const objRootUn = path.join(tUn, "data/herdr-recovery/objects");
    const objsBeforeUn = fs.readdirSync(objRootUn);
    let bHit = false;
    fs.readFileSync = (p, ...rest) => {
      if (!bHit && String(p) === bPath) {
        bHit = true;
        throw Object.assign(new Error("EIO baseline"), { code: "EIO" });
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    let unRes;
    try {
      unRes = uninstallWorkbench(tUn, ov);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.equal(unRes.ok, false, "uninstall must abort on baseline EIO");
    assert.equal(fs.existsSync(bPath), true, "baseline.json must be preserved");
    assert.equal(fs.existsSync(path.join(tUn, "data/herdr-recovery/generations/gen-u1/manifest.json")), true, "generations must be preserved");
    assert.deepEqual(fs.readdirSync(objRootUn).sort(), objsBeforeUn.sort(), "backup objects must be preserved");

    // 2. P0-2 (R5): Empty {} journal & {} manifest fail closed without deleting journal or backup objects!
    const tEmpty = path.join(tmp, "t-empty-schema");
    fs.mkdirSync(path.join(tEmpty, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(tEmpty, "mods/git-panel/main.js"), "// original-blob\n");
    const gE = createGenerationSnapshot(tEmpty, ov, "gen-e1");
    const txEmpty = path.join(tEmpty, "data/herdr-recovery/tx.json");
    fs.writeFileSync(txEmpty, "{}\n");
    assert.throws(() => recoverInterruptedTx(tEmpty), /invalid schema|Corrupted/i);
    assert.equal(fs.existsSync(txEmpty), true, "empty {} tx.json must NOT be deleted on schema failure");
    fs.unlinkSync(txEmpty);

    const objRootE = path.join(tEmpty, "data/herdr-recovery/objects");
    const objsBeforeE = fs.readdirSync(objRootE);
    fs.writeFileSync(path.join(gE.genDir, "manifest.json"), "{}\n");
    const prE = pruneGenerations(path.join(tEmpty, "data/herdr-recovery/generations"), 10);
    assert.equal(prE.kept, 1);
    assert.deepEqual(fs.readdirSync(objRootE).sort(), objsBeforeE.sort(), "GC must NOT delete backup objects when manifest is {}");

    // 3. P0-3 (R5): restoreStoreFromBackup allocates fresh CAS revision (> primary & > bak) AND preserves healthy .bak!
    const pmPath = path.join(tmp, "pm-bak-cas.json");
    for (let r = 1; r <= 8; r++) {
      saveStoreAtomic(pmPath, normalizeStore({ prompts: [{ id: "P-01", title: `rev${r}`, prompt: `body${r}` }] }));
    }
    const s9 = saveStoreAtomic(pmPath, normalizeStore({ prompts: [{ id: "P-01", title: "rev9", prompt: "body9" }] }));
    assert.equal(s9.revision, 9);
    const r1 = restoreStoreFromBackup(pmPath);
    assert.equal(r1.ok, true);
    assert.equal(r1.revision, 10, "restore from rev 8 bak over rev 9 primary must advance to fresh revision 10");
    // Stale panel holding rev 8 MUST be rejected by CAS!
    const staleWrite = saveStoreAtomic(pmPath, normalizeStore({ prompts: [{ id: "P-01", title: "stale-8-overwrite", prompt: "bad" }] }), { expectedRevision: 8 });
    assert.equal(staleWrite.ok, false);
    assert.equal(staleWrite.conflict, true);
    assert.equal(staleWrite.actualRevision, 10);

    // Corrupt primary + healthy .bak -> restore succeeds with rev > HWM (10 -> 11) AND keeps healthy .bak intact!
    const healthyBakBytes = fs.readFileSync(`${pmPath}.bak`, "utf8");
    fs.writeFileSync(pmPath, "{{corrupt-primary-bytes", "utf8");
    const r2 = restoreStoreFromBackup(pmPath);
    assert.equal(r2.ok, true);
    assert.equal(r2.revision, 11, "restore over corrupt primary must advance strictly past persisted HWM (10 -> 11)");
    assert.equal(fs.readFileSync(`${pmPath}.bak`, "utf8"), healthyBakBytes, "restore must NEVER overwrite healthy .bak with corrupt primary bytes");
    const stale10 = saveStoreAtomic(pmPath, normalizeStore({ prompts: [{ id: "P-01", title: "stale-10", prompt: "bad" }] }), { expectedRevision: 10 });
    assert.equal(stale10.ok, false);
    assert.equal(stale10.conflict, true);
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA24 [R6-PROMPT-DELETED-EDIT-NEW-DEDUPE-HTML-DIRTY-REVAL-AND-BG-TAB]: deleted-target draft preserved, 2 identical-prefix new drafts preserved, mid-flight b.css reval & bg-tab pending reload", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca24-r6-"));
  try {
    // 1. P1-1 & P1-2 (R5): Real prompt-manager/main.js saveEditor() deleted-entry protection & 2 identical-prefix new drafts!
    const pmHref = new URL("../overlay/mods/prompt-manager/main.js", import.meta.url).href;
    const pmDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      const notes = [];
      let writes = 0;
      globalThis.__PM24__ = {
        appHome: process.argv[1],
        onNotify: (o) => { notes.push(o); },
        exec: async (cmd, args) => {
          if (args.includes("save")) { writes++; return { code: 0, stdout: JSON.stringify({ ok: true, revision: 10 }), stderr: "" }; }
          return { code: 0, stdout: "/usr/bin/node\\n", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-pm24:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-pm24:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-pm24:///base.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-pm24:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({});" };
          if (u === "herdr-pm24:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Input = {}; export const InputState = { new: () => ({ set_value() {}, value: () => '' }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ set_value() {}, value: () => '' }) }; export const TextView = {}; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) }; export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {} }) };" };
          if (u === "herdr-pm24:///herdr.mjs") {
            return { format: "module", shortCircuit: true, source: \\\`
              export const window = () => ({ platform: 'macos' }); export const appHome = () => globalThis.__PM24__.appHome;
              export const home = () => globalThis.__PM24__.appHome;
              export const exec = (c, a, o) => globalThis.__PM24__.exec(c, a, o);
              export const writeTextFile = async () => {};
              export const checking = () => true;
              export const focused = () => null;
              export const nextCommand = () => {};
              export const notify = (o) => globalThis.__PM24__.onNotify(o);
              export const panes = () => [];
              export const props = () => ({});
              export const run = () => {};
              export const setShared = () => {};
              export const settings = () => ({});
              export const shared = () => null;
              export const spaces = () => [];
              export const theme = () => ({});
            \\\` };
          }
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(pmHref)});
      const p = new mod.default();
      const mkField = (init = "") => { let v = init; return { value: () => v, set_value: (x) => { v = x; } }; };
      p.edTitle = mkField(); p.edWhen = mkField(); p.edTags = mkField(); p.edNotes = mkField(); p.edPrompt = mkField(); p.edEnVariant = mkField();
      p.syncVarSlots = () => {};
      p.store = { version: 1, revision: 7, nextPromptNum: 2, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "Orig", category: "c1", prompt: "old" }], trash: [] };
      p.diskRevision = 7; p.saveEpoch = 0; p.saveSeq = 0; p.queueChainEpoch = -1; p.queueChainRev = null; p.undoSeq = 0; p.rev = 1; p.editing = null;
      p.saveQueue = Promise.resolve();
      p.pendingConflictDrafts = []; p.deferredConflictDrafts = []; p.draftSeq = 0;
      const tasks = [];
      const cx = { notify() {}, spawn(fn) { tasks.push(fn(cx)); } };

      // 1a. Original P-01 deleted into trash by rev 8 -> saving recovered edit draft MUST NOT silently drop edit!
      p.store = { version: 1, revision: 8, nextPromptNum: 2, categories: [{ id: "c1", label: "C1" }], prompts: [], trash: [{ id: "P-01", title: "Orig", category: "c1", prompt: "old" }] };
      p.diskRevision = 8;
      p.editing = { isNew: false, id: "P-01", kind: "prompt", category: "c1", existingVariants: [] };
      p.edTitle.set_value("Edited P-01");
      p.edPrompt.set_value("important recovered body");
      p.saveEditor(cx);
      assert.equal(writes, 0, "saving edit for deleted P-01 must NOT execute silent no-op save");
      assert.ok(p.editing && p.editing.isNew === true, "editor must stay open switched to Save-as-New with draft intact");
      assert.equal(p.edPrompt.value(), "important recovered body");
      assert.ok(notes.some((n) => n?.level === "warning" && String(n?.title || "").includes("删除")), "must warn user original was deleted");
      // Second click now creates a new active Prompt preserving the recovered body!
      p.saveEditor(cx);
      await Promise.all(tasks.splice(0));
      assert.equal(p.store.prompts.length, 1);
      assert.equal(p.store.prompts[0].prompt, "important recovered body");

      // 1b. Two independent new prompts with identical title & identical first 32 chars of body -> BOTH drafts survive shared sync!
      let releaseQ;
      p.saveQueue = new Promise((r) => { releaseQ = r; });
      p.diskRevision = 10; p.store.revision = 10; p.saveEpoch = 0;
      const sharedPrefix = "1234567890123456789012345678901234567890";
      p.editing = { isNew: true, kind: "prompt", category: "c1", existingVariants: [] };
      p.edTitle.set_value("Same Title");
      p.edPrompt.set_value(sharedPrefix + " TAIL-ONE");
      p.saveEditor(cx);
      p.editing = { isNew: true, kind: "prompt", category: "c1", existingVariants: [] };
      p.edTitle.set_value("Same Title");
      p.edPrompt.set_value(sharedPrefix + " TAIL-TWO");
      p.saveEditor(cx);
      const cacheState = globalThis.__herdrPromptManagerCache;
      cacheState.store = { version: 1, revision: 11, nextPromptNum: 5, categories: [{ id: "c1", label: "C1" }], prompts: [], trash: [] };
      cacheState.rev = p.rev + 1;
      p.syncFromSharedRev({ rev: cacheState.rev }, cx);
      releaseQ();
      await Promise.all(tasks.splice(0));
      const recoveredBodies = [p.edPrompt.value()];
      p.editing = null;
      p.flushDeferredConflictDrafts({ notifyUser: true, cx });
      recoveredBodies.push(p.edPrompt.value());
      assert.equal(recoveredBodies.includes(sharedPrefix + " TAIL-ONE"), true, "first new draft must be preserved");
      assert.equal(recoveredBodies.includes(sharedPrefix + " TAIL-TWO"), true, "second new draft must be preserved");
      console.log("CA24_PM_OK");
    `;
    const { stdout: pmOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", pmDriver, tmp], { timeout: 15000 });
    assert.ok(pmOut.includes("CA24_PM_OK"));

    // 2. P1-3 (R5): HTML daemon mid-flight a.css reval + b.css arriving during flight -> triggers 2nd SSH check for b.css & wakes /wait-reval!
    const stateFile = path.join(tmp, "html-r6.json");
    const pageHtml = '<html><link rel="stylesheet" href="a.css"><link rel="stylesheet" href="b.css"></html>';
    const cssMap = new Map([["/proj/a.css", "body{margin:0}"], ["/proj/b.css", "body{color:red}"]]);
    const sha16 = (s) => crypto.createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex").slice(0, 16);
    let revalCount = 0, holdFirstAssetReval = false, releaseFirstAssetReval = null;
    const revalTargetHistory = [];

    const mockExecRemote = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("html-meta")) {
        const fp = args[args.indexOf("html-meta") + 1];
        const body = fp === "/proj/seed.html" ? "<html>seed</html>" : pageHtml;
        return { stdout: Buffer.concat([Buffer.from(`${fp}\0/proj\0---HERDR-BODY---\0R\0`, "utf8"), Buffer.from(body, "utf8")]) };
      }
      if (joined.includes("html-preview")) {
        const target = args[args.indexOf("html-preview") + 2];
        const body = cssMap.get(target) ?? (target === "/proj/seed.html" ? "<html>seed</html>" : pageHtml);
        return { stdout: Buffer.concat([Buffer.from("R\0", "utf8"), Buffer.from(body, "utf8")]) };
      }
      if (joined.includes("html-reval")) {
        const idx = args.indexOf("html-reval");
        const fp = args[idx + 1];
        const tracked = args.slice(idx + 3);
        revalCount++;
        revalTargetHistory.push(tracked);
        if (holdFirstAssetReval) {
          holdFirstAssetReval = false;
          await new Promise((r) => { releaseFirstAssetReval = r; });
        }
        const snapHashes = tracked.map((t) => (cssMap.has(t) ? sha16(cssMap.get(t)) : "MISSING"));
        const header = [fp, "/proj", ...snapHashes, "---HERDR-BODY---"].join("\0") + "\0R\0";
        return { stdout: Buffer.concat([Buffer.from(header, "utf8"), Buffer.from(pageHtml, "utf8")]) };
      }
      throw new Error(`unexpected: ${joined}`);
    };

    const daemon = await createHtmlDaemon({ stateFile, homeDir: tmp, idleMs: 60000, execRemote: mockExecRemote });
    try {
      const post = (ep, body) => fetch(`http://127.0.0.1:${daemon.port}${ep}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": daemon.token },
        body: JSON.stringify(body),
      }).then((r) => r.json());
      // Pre-warm a.css + b.css=red + 32 fillers so neither a.css nor b.css is pre-verified on page.html
      const sSeed = await post("/browse", { path: "/proj/seed.html", on: "box" });
      const ckSeed = ((await fetch(sSeed.url)).headers.get("set-cookie") || "").split(";")[0];
      for (let i = 0; i < 32; i++) {
        cssMap.set(`/proj/f${i}.css`, `x{z:${i}}`);
        await fetch(new URL(`f${i}.css`, sSeed.url).href, { headers: { Cookie: ckSeed } });
      }
      await fetch(new URL("a.css", sSeed.url).href, { headers: { Cookie: ckSeed } });
      await fetch(new URL("b.css", sSeed.url).href, { headers: { Cookie: ckSeed } });
      // Mutate b.css -> blue on remote!
      cssMap.set("/proj/b.css", "body{color:blue}");

      const sPage = await post("/browse", { path: "/proj/page.html", on: "box" });
      const ckPage = ((await fetch(sPage.url)).headers.get("set-cookie") || "").split(";")[0];
      const waitP = post("/wait-reval", { sid: sPage.sid, timeoutMs: 4000 });
      holdFirstAssetReval = true;
      await fetch(new URL("a.css", sPage.url).href, { headers: { Cookie: ckPage } });
      while (!releaseFirstAssetReval) await new Promise((r) => setTimeout(r, 5));
      // While a.css reval is IN FLIGHT, page requests b.css=red!
      await fetch(new URL("b.css", sPage.url).href, { headers: { Cookie: ckPage } });
      releaseFirstAssetReval();
      const wake = await waitP;
      assert.equal(wake.ok, true);
      assert.equal(wake.changed, true, "dirty b.css arriving during in-flight a.css reval must trigger 2nd SSH check & wake /wait-reval");
      assert.ok(revalCount >= 2, `expected >=2 SSH revals, got ${revalCount}`);
      assert.ok(revalTargetHistory.some((t) => t.includes("/proj/b.css")), "2nd reval must include b.css");
    } finally {
      daemon.close();
    }

    // 3. P1-4 (R5): Real file-editor/main.js background HTML tab preserves delivered v2 update and reloads upon reactivation!
    const feHref = new URL("../overlay/mods/file-editor/main.js", import.meta.url).href;
    const feDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let opens = 0, reloads = 0, syncs = 0, waitCalls = 0, releaseWaitReval = null;
      globalThis.__FE24__ = {
        openBrowserMeta: async () => ({ sid: "sid-a", url: "http://127.0.0.1:9/s/sid-a/a.html", cached: true, needsRevalidate: true, sha: "sha-v1" }),
        revalidateRemoteHtml: async () => ({ ok: true, changed: false, sha: "sha-v1" }),
        waitRemoteReval: async () => (++waitCalls === 1
          ? new Promise((r) => { releaseWaitReval = () => r({ ok: true, changed: true, reopen: false, sha: "sha-v2" }); })
          : { ok: false, changed: false, closed: true }),
        wvOpen: async () => { opens++; return { ok: true, zoom: 1 }; },
        wvSync: async () => { syncs++; return { ok: true, exists: true, zoom: 1 }; },
        wvAction: async (_id, act) => { if (act === "reload") reloads++; return { ok: true }; },
        wvHide: async () => ({ ok: true }),
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-fe24:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-fe24:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-fe24:///base.mjs", shortCircuit: true };
          if (s === "./preview.js") return { url: "herdr-fe24:///preview.mjs", shortCircuit: true };
          if (s === "./webview-bridge.js") return { url: "herdr-fe24:///wv.mjs", shortCircuit: true };
          if (s === "./docview-engine.js") return { url: "herdr-fe24:///dv.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-fe24:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({});" };
          if (u === "herdr-fe24:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Input = {}; export const InputState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const TextView = {}; export const h_virtual_list = () => ({}); export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-fe24:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => '/tmp'; export const home = () => '/tmp'; export const checking = () => true; export const run = () => {}; export const exec = async () => ({ code: 0, stdout: '', stderr: '' }); export const focused = () => null; export const hc = async () => ({}); export const keys = () => ({}); export const layout = () => ({}); export const machines = () => []; export const nextCommand = () => {}; export const notify = () => {}; export const openOverlay = () => {}; export const terminals = () => []; export const closeOverlay = () => {}; export const panes = () => []; export const props = () => ({}); export const readTextFile = async () => ''; export const writeTextFile = async () => {}; export const setShared = () => {}; export const settings = () => ({}); export const shared = () => null; export const spaces = () => []; export const theme = () => ({}); export const watchFolder = () => ({ cancel() {} }); export const window = () => ({ active: true }); export const writeClipboard = () => {};" };
          if (u === "herdr-fe24:///preview.mjs") return { format: "module", shortCircuit: true, source: "export const format = () => 'html'; export const openBrowserMeta = (...a) => globalThis.__FE24__.openBrowserMeta(...a); export const revalidateRemoteHtml = (...a) => globalThis.__FE24__.revalidateRemoteHtml(...a); export const waitRemoteReval = (...a) => globalThis.__FE24__.waitRemoteReval(...a); export const discard = async () => {}; export const prune = () => {}; export const invalidateStamp = () => {}; export const invalidateRemoteCaches = () => {}; export const stamp = async () => null; export const markdownImageStamps = async () => []; export const readMedia = async () => null; export const readMarkdownImage = async () => null; export const readTextPreview = async () => null; export const readLargeText = async () => ''; export const openBrowser = async () => ''; export const removePage = async () => {};" };
          if (u === "herdr-fe24:///wv.mjs") return { format: "module", shortCircuit: true, source: "export const isNativeWebViewSupported = () => true; export const wvOpen = (...a) => globalThis.__FE24__.wvOpen(...a); export const wvSync = (...a) => globalThis.__FE24__.wvSync(...a); export const wvAction = (...a) => globalThis.__FE24__.wvAction(...a); export const wvHide = (...a) => globalThis.__FE24__.wvHide(...a); export const wvState = async () => null; export const wvClose = async () => {}; export const wvAnnotate = async () => {}; export const wvBackdrop = async () => null; export const wvSnapshot = async () => null; export const wvPreload = async () => {}; export const wvFind = async () => {};" };
          if (u === "herdr-fe24:///dv.mjs") return { format: "module", shortCircuit: true, source: "export const address = () => ''; export const cachedDocPreviewSync = () => null; export const cachedPageSync = () => null; export const cachedPreviewSync = () => null; export const columnName = () => 'A'; export const copyLocal = async () => ''; export const docPreviewEpoch = () => 1; export const extension = () => 'html'; export const invalidatePreviewCache = () => {}; export const invalidateStat = () => {}; export const loadPreview = async () => {}; export const loadXlsxSheet = async () => ({}); export const markDecodedPath = () => {}; export const pageOf = async () => null; export const pagesOf = async () => []; export const pageText = async () => ''; export const prefetchPages = async () => []; export const previewKind = () => null; export const relAppPath = () => ''; export const revalidateRemote = async () => ({ changed: false }); export const shouldApplyExactUpgrade = () => true; export const thumbsOf = async () => [];" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(feHref)});
      const fe = new mod.default();
      const docA = { id: "doc-a", path: "/proj/a.html", on: "box", wvTabId: "tab-a", wvOpened: false, wvSourceMode: false, hibernated: false };
      const docB = { id: "doc-b", path: "/proj/b.txt", on: "box", wvTabId: null, wvOpened: false, wvSourceMode: false, hibernated: false };
      fe.docs = [docA, docB];
      fe.cur = "doc-a";
      fe.doc = (id) => fe.docs.find((d) => d.id === id) || null;
      fe.disposed = false;
      fe.wvSyncInFlight = false;
      fe.wvLastSig = "";
      fe.wvLastTabId = null;
      const tasks = [];
      const cx = { notify() {}, sleep: () => Promise.resolve(), spawn(fn) { tasks.push(fn(cx)); } };
      // 1) Open Tab A (v1)
      fe.wvPendingSync = {
        sig: "sig-a",
        visible: true,
        tid: "tab-a",
        doc: docA,
        path: docA.path,
        on: docA.on,
        rect: { x: 0, y: 0, w: 800, h: 600, vpW: 1280, vpH: 800 },
        appearance: "light",
        forceOpen: false,
      };
      fe.flushEmbeddedWebViewSync(cx);
      while (!releaseWaitReval) await new Promise((r) => setTimeout(r, 5));
      assert.equal(opens, 1);
      assert.equal(reloads, 0);
      // 2) Switch to Tab B (A is now in background), then deliver v2 update for A!
      fe.cur = "doc-b";
      fe.wvLastSig = "hidden";
      releaseWaitReval();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(reloads, 0, "background tab must not reload while hidden");
      assert.ok(docA.wvPendingReval && docA.wvPendingReval.rv.sha === "sha-v2", "background tab must retain delivered v2 update");
      // 3) Switch back to Tab A -> reactivation sync MUST trigger reload!
      fe.cur = "doc-a";
      fe.wvPendingSync = {
        sig: "sig-a",
        visible: true,
        tid: "tab-a",
        doc: docA,
        path: docA.path,
        on: docA.on,
        rect: { x: 0, y: 0, w: 800, h: 600, vpW: 1280, vpH: 800 },
        appearance: "light",
        forceOpen: false,
      };
      fe.flushEmbeddedWebViewSync(cx);
      await Promise.all(tasks.splice(0));
      assert.equal(opens, 1);
      assert.equal(syncs, 1);
      assert.equal(reloads, 1, "reactivating Tab A must apply deferred v2 reload");
      assert.equal(docA.wvPendingReval, null);
      console.log("CA24_FE_OK");
    `;
    const { stdout: feOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", feDriver], { timeout: 15000 });
    assert.ok(feOut.includes("CA24_FE_OK"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA25 [R7-LEGACY-EIO-NESTED-SCHEMA-GC-ERR-HWM-DRAFTSEQ-AND-RELOAD-TIMEOUT]: legacy EIO, missing entry/hadPrevMap, GC readdirSync fail, HWM/EIO restore, stale draft seq & reload timeout retry", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca25-r7-"));
  const origReadFileSync = fs.readFileSync;
  const origReaddirSync = fs.readdirSync;
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods/git-panel/main.js"), "// ov\n");

    // 1. P0-1 (R6): Legacy baseline migration hitting EIO on earliest manifest aborts instead of marking settings.json unknown!
    const tLeg = path.join(tmp, "t-legacy-eio");
    fs.mkdirSync(path.join(tLeg, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(tLeg, "settings.json"), '{"zoom":1}\n');
    fs.writeFileSync(path.join(tLeg, "mods/git-panel/main.js"), "// user-v1\n");
    const gLeg = createGenerationSnapshot(tLeg, ov, "gen-legacy-1");
    // Remove baseline.json to simulate upgrading from a legacy target that has gen-legacy-1 but no baseline.json
    fs.unlinkSync(path.join(tLeg, "data/herdr-recovery/baseline.json"));
    const legMfPath = path.join(gLeg.genDir, "manifest.json");
    let legHit = false;
    fs.readFileSync = (p, ...rest) => {
      if (!legHit && String(p) === legMfPath) {
        legHit = true;
        throw Object.assign(new Error("EIO legacy manifest"), { code: "EIO" });
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => createGenerationSnapshot(tLeg, ov, "gen-legacy-2"), /EIO/);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.equal(fs.existsSync(path.join(tLeg, "data/herdr-recovery/baseline.json")), false, "failed legacy migration must NOT write degraded baseline.json");

    // 2. P0-2 (R6): Nested missing fields in baseline ({existed:true} without entry) & tx.json (empty hadPrevMap) fail closed!
    const tNested = path.join(tmp, "t-nested-schema");
    fs.mkdirSync(path.join(tNested, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(tNested, "settings.json"), '{"keep":true}\n');
    fs.writeFileSync(path.join(tNested, "mods/git-panel/main.js"), "// orig\n");
    createGenerationSnapshot(tNested, ov, "gen-n1");
    const bNested = path.join(tNested, "data/herdr-recovery/baseline.json");
    fs.writeFileSync(bNested, JSON.stringify({ version: 1, paths: { "settings.json": { existed: true } } }));
    const unNested = uninstallWorkbench(tNested, ov);
    assert.equal(unNested.ok, false, "uninstall must reject baseline item with existed:true but missing entry");
    assert.equal(fs.existsSync(bNested), true, "baseline.json must survive rejected uninstall");
    assert.equal(fs.existsSync(path.join(tNested, "data/herdr-recovery/generations/gen-n1/manifest.json")), true);

    const txMissingMap = path.join(tNested, "data/herdr-recovery/tx.json");
    fs.writeFileSync(txMissingMap, JSON.stringify({
      op: "rollback",
      phase: "applying",
      undoDir: path.join(tNested, "data/herdr-recovery/.undo-missing"),
      plannedRels: ["settings.json"],
      hadPrevMap: {},
    }));
    assert.throws(() => recoverInterruptedTx(tNested), /invalid schema|Corrupted/i);
    assert.equal(fs.existsSync(path.join(tNested, "settings.json")), true, "settings.json must NOT be deleted when hadPrevMap lacks plannedRel boolean");
    assert.equal(fs.existsSync(txMissingMap), true, "invalid tx.json must be preserved");
    fs.unlinkSync(txMissingMap);

    // 3. P1-1 (R6): Post-commit GC readdirSync(objRoot) failure must NOT fail committed rollback or cause retry to undo gen-A!
    const tGcFail = path.join(tmp, "t-gc-readdir-fail");
    fs.mkdirSync(path.join(tGcFail, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(tGcFail, "mods/git-panel/main.js"), "// pre-A\n");
    createGenerationSnapshot(tGcFail, ov, "gen-A");
    fs.writeFileSync(path.join(tGcFail, "mods/git-panel/main.js"), "// state-A\n");
    createGenerationSnapshot(tGcFail, ov, "gen-B");
    fs.writeFileSync(path.join(tGcFail, "mods/git-panel/main.js"), "// state-B\n");
    const objRootGcFail = path.join(tGcFail, "data/herdr-recovery/objects");
    let gcDirHit = false;
    fs.readdirSync = (p, ...rest) => {
      if (!gcDirHit && String(p) === objRootGcFail) {
        gcDirHit = true;
        throw Object.assign(new Error("EIO readdir objects"), { code: "EIO" });
      }
      return origReaddirSync.call(fs, p, ...rest);
    };
    let rbGc;
    try {
      rbGc = rollbackLatestGeneration(tGcFail);
    } finally {
      fs.readdirSync = origReaddirSync;
    }
    assert.equal(rbGc.ok, true, "post-commit GC readdirSync failure must NOT fail already-committed rollback");
    assert.equal(rbGc.genId, "gen-B");
    assert.equal(fs.readFileSync(path.join(tGcFail, "mods/git-panel/main.js"), "utf8"), "// state-A\n");
    assert.equal(fs.existsSync(path.join(tGcFail, "data/herdr-recovery/generations/gen-A/manifest.json")), true);

    // 4. P0-3 (R6): restoreStoreFromBackup propagates primary EIO AND beats stale rev-9 panel when primary is corrupt!
    const pmHwm = path.join(tmp, "pm-hwm.json");
    for (let r = 1; r <= 9; r++) {
      saveStoreAtomic(pmHwm, normalizeStore({ prompts: [{ id: "P-01", title: `r${r}`, prompt: `b${r}` }] }));
    }
    let pmEioOnce = false;
    fs.readFileSync = (p, ...rest) => {
      if (!pmEioOnce && String(p) === pmHwm) {
        pmEioOnce = true;
        throw Object.assign(new Error("EIO primary"), { code: "EIO" });
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => restoreStoreFromBackup(pmHwm), /EIO/);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    fs.writeFileSync(pmHwm, "{{corrupt-rev9", "utf8");
    const restoredHwm = restoreStoreFromBackup(pmHwm);
    assert.equal(restoredHwm.ok, true);
    assert.equal(restoredHwm.revision, 10, "corrupt rev-9 primary restored from rev-8 bak must advance past rev-9 HWM -> rev 10");
    const stale9 = saveStoreAtomic(pmHwm, normalizeStore({ prompts: [{ id: "P-01", title: "stale-9", prompt: "bad" }] }), { expectedRevision: 9 });
    assert.equal(stale9.ok, false);
    assert.equal(stale9.conflict, true);

    // 5. P1-2 (R6): Late conflict receipt from P-01 save #1 (older edit) MUST NOT overwrite queued P-01 save #2 (newer edit)!
    const pmHref = new URL("../overlay/mods/prompt-manager/main.js", import.meta.url).href;
    const pmDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let releaseSave1 = null;
      globalThis.__PM25__ = {
        appHome: process.argv[1],
        exec: async (cmd, args) => {
          if (args.includes("save")) {
            await new Promise((r) => { releaseSave1 = r; });
            return {
              code: 0,
              stdout: JSON.stringify({
                ok: false,
                conflict: true,
                revision: 8,
                store: { version: 1, revision: 8, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "v8", category: "c1", prompt: "v8" }], trash: [] },
              }),
              stderr: "",
            };
          }
          return { code: 0, stdout: "/usr/bin/node\\n", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-pm25:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-pm25:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-pm25:///base.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-pm25:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({});" };
          if (u === "herdr-pm25:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Input = {}; export const InputState = { new: () => ({ set_value() {}, value: () => '' }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ set_value() {}, value: () => '' }) }; export const TextView = {}; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) }; export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {} }) };" };
          if (u === "herdr-pm25:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const window = () => ({ platform: 'macos' }); export const appHome = () => globalThis.__PM25__.appHome; export const home = () => globalThis.__PM25__.appHome; export const exec = (c, a, o) => globalThis.__PM25__.exec(c, a, o); export const writeTextFile = async () => {}; export const checking = () => true; export const focused = () => null; export const nextCommand = () => {}; export const notify = () => {}; export const panes = () => []; export const props = () => ({}); export const run = () => {}; export const setShared = () => {}; export const settings = () => ({}); export const shared = () => null; export const spaces = () => []; export const theme = () => ({});" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(pmHref)});
      const p = new mod.default();
      p.store = { version: 1, revision: 7, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "v7", category: "c1", prompt: "v7" }], trash: [] };
      p.diskRevision = 7; p.saveEpoch = 0; p.saveSeq = 0; p.queueChainEpoch = -1; p.queueChainRev = null; p.undoSeq = 0; p.rev = 1;
      p.saveQueue = Promise.resolve();
      p.pendingConflictDrafts = []; p.deferredConflictDrafts = []; p.latestDraftSeqByKey = new Map();
      p.editing = { id: "P-99" }; // editor busy so recovered draft stays in deferredConflictDrafts
      const tasks = [];
      const cx = { notify() {}, spawn(fn) { tasks.push(fn(cx)); } };
      p.persistStoreSilent(cx, null, { conflictDraft: { ed: { id: "P-01" }, title: "older edit", prompt: "old" } });
      while (!releaseSave1) await new Promise((r) => setTimeout(r, 5));
      p.persistStoreSilent(cx, null, { conflictDraft: { ed: { id: "P-01" }, title: "newer edit", prompt: "new" } });
      const cacheState = globalThis.__herdrPromptManagerCache;
      cacheState.store = { version: 1, revision: 9, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "Peer v9", category: "c1", prompt: "v9" }], trash: [] };
      cacheState.rev = p.rev + 1;
      p.syncFromSharedRev({ rev: cacheState.rev }, cx);
      assert.deepEqual(p.deferredConflictDrafts.map((x) => x.draft.title), ["newer edit"]);
      releaseSave1();
      await Promise.all(tasks.splice(0));
      assert.equal(p.diskRevision, 9);
      assert.deepEqual(p.deferredConflictDrafts.map((x) => x.draft.title), ["newer edit"], "late rev-8 conflict receipt for save #1 must NEVER overwrite newer edit from save #2");
      console.log("CA25_PM_OK");
    `;
    const { stdout: pmOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", pmDriver, tmp], { timeout: 15000 });
    assert.ok(pmOut.includes("CA25_PM_OK"));

    // 6. P1-3 (R6): HTML tab reactivation reload timeout preserves wvPendingReval & old wvRemoteSha and retries cleanly on next sync!
    const feHref = new URL("../overlay/mods/file-editor/main.js", import.meta.url).href;
    const feDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let failReloadOnce = true, reloadAttempts = 0, waitCalls = 0, releaseWait = null;
      globalThis.__FE25__ = {
        openBrowserMeta: async () => ({ sid: "sid-a", url: "http://127.0.0.1:9/s/sid-a/a.html", cached: true, needsRevalidate: true, sha: "sha-v1" }),
        revalidateRemoteHtml: async () => ({ ok: true, changed: false, sha: "sha-v1" }),
        waitRemoteReval: async () => (++waitCalls === 1
          ? new Promise((r) => { releaseWait = () => r({ ok: true, changed: true, reopen: false, sha: "sha-v2" }); })
          : { ok: false, changed: false, closed: true }),
        wvOpen: async () => ({ ok: true, zoom: 1 }),
        wvSync: async () => ({ ok: true, exists: true, zoom: 1 }),
        wvAction: async (_id, act) => {
          if (act === "reload") {
            reloadAttempts++;
            if (failReloadOnce) { failReloadOnce = false; throw new Error("WKWebView timeout"); }
          }
          return { ok: true };
        },
        wvHide: async () => ({ ok: true }),
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-fe25:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-fe25:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-fe25:///base.mjs", shortCircuit: true };
          if (s === "./preview.js") return { url: "herdr-fe25:///preview.mjs", shortCircuit: true };
          if (s === "./webview-bridge.js") return { url: "herdr-fe25:///wv.mjs", shortCircuit: true };
          if (s === "./docview-engine.js") return { url: "herdr-fe25:///dv.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-fe25:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({});" };
          if (u === "herdr-fe25:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Input = {}; export const InputState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const TextView = {}; export const h_virtual_list = () => ({}); export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-fe25:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => '/tmp'; export const home = () => '/tmp'; export const checking = () => true; export const run = () => {}; export const exec = async () => ({ code: 0, stdout: '', stderr: '' }); export const focused = () => null; export const hc = async () => ({}); export const keys = () => ({}); export const layout = () => ({}); export const machines = () => []; export const nextCommand = () => {}; export const notify = () => {}; export const openOverlay = () => {}; export const terminals = () => []; export const closeOverlay = () => {}; export const panes = () => []; export const props = () => ({}); export const readTextFile = async () => ''; export const writeTextFile = async () => {}; export const setShared = () => {}; export const settings = () => ({}); export const shared = () => null; export const spaces = () => []; export const theme = () => ({}); export const watchFolder = () => ({ cancel() {} }); export const window = () => ({ active: true }); export const writeClipboard = () => {};" };
          if (u === "herdr-fe25:///preview.mjs") return { format: "module", shortCircuit: true, source: "export const format = () => 'html'; export const openBrowserMeta = (...a) => globalThis.__FE25__.openBrowserMeta(...a); export const revalidateRemoteHtml = (...a) => globalThis.__FE25__.revalidateRemoteHtml(...a); export const waitRemoteReval = (...a) => globalThis.__FE25__.waitRemoteReval(...a); export const discard = async () => {}; export const prune = () => {}; export const invalidateStamp = () => {}; export const invalidateRemoteCaches = () => {}; export const stamp = async () => null; export const markdownImageStamps = async () => []; export const readMedia = async () => null; export const readMarkdownImage = async () => null; export const readTextPreview = async () => null; export const readLargeText = async () => ''; export const openBrowser = async () => ''; export const removePage = async () => {};" };
          if (u === "herdr-fe25:///wv.mjs") return { format: "module", shortCircuit: true, source: "export const isNativeWebViewSupported = () => true; export const wvOpen = (...a) => globalThis.__FE25__.wvOpen(...a); export const wvSync = (...a) => globalThis.__FE25__.wvSync(...a); export const wvAction = (...a) => globalThis.__FE25__.wvAction(...a); export const wvHide = (...a) => globalThis.__FE25__.wvHide(...a); export const wvState = async () => null; export const wvClose = async () => {}; export const wvAnnotate = async () => {}; export const wvBackdrop = async () => null; export const wvSnapshot = async () => null; export const wvPreload = async () => {}; export const wvFind = async () => {};" };
          if (u === "herdr-fe25:///dv.mjs") return { format: "module", shortCircuit: true, source: "export const address = () => ''; export const cachedDocPreviewSync = () => null; export const cachedPageSync = () => null; export const cachedPreviewSync = () => null; export const columnName = () => 'A'; export const copyLocal = async () => ''; export const docPreviewEpoch = () => 1; export const extension = () => 'html'; export const invalidatePreviewCache = () => {}; export const invalidateStat = () => {}; export const loadPreview = async () => {}; export const loadXlsxSheet = async () => ({}); export const markDecodedPath = () => {}; export const pageOf = async () => null; export const pagesOf = async () => []; export const pageText = async () => ''; export const prefetchPages = async () => []; export const previewKind = () => null; export const relAppPath = () => ''; export const revalidateRemote = async () => ({ changed: false }); export const shouldApplyExactUpgrade = () => true; export const thumbsOf = async () => [];" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(feHref)});
      const fe = new mod.default();
      const docA = { id: "doc-a", path: "/proj/a.html", on: "box", wvTabId: "tab-a", wvOpened: false, wvSourceMode: false, hibernated: false };
      const docB = { id: "doc-b", path: "/proj/b.txt", on: "box", wvTabId: null, wvOpened: false, wvSourceMode: false, hibernated: false };
      fe.docs = [docA, docB];
      fe.cur = "doc-a";
      fe.doc = (id) => fe.docs.find((d) => d.id === id) || null;
      fe.disposed = false; fe.wvSyncInFlight = false; fe.wvLastSig = ""; fe.wvLastTabId = null;
      const tasks = [];
      const cx = { notify() {}, sleep: () => Promise.resolve(), spawn(fn) { tasks.push(fn(cx)); } };
      const syncA = () => {
        fe.wvPendingSync = { sig: "sig-a", visible: true, tid: "tab-a", doc: docA, path: docA.path, on: docA.on, rect: { x: 0, y: 0, w: 800, h: 600, vpW: 1280, vpH: 800 }, appearance: "light", forceOpen: false };
        fe.flushEmbeddedWebViewSync(cx);
      };
      syncA();
      while (!releaseWait) await new Promise((r) => setTimeout(r, 5));
      fe.cur = "doc-b"; fe.wvLastSig = "hidden";
      releaseWait();
      await new Promise((r) => setTimeout(r, 15));
      // Reactivate A: first reload throws WKWebView timeout -> MUST retain wvPendingReval, keep sha-v1, set wvError!
      fe.cur = "doc-a";
      syncA();
      await Promise.all(tasks.splice(0));
      assert.equal(reloadAttempts, 1);
      assert.ok(docA.wvPendingReval && docA.wvPendingReval.rv.sha === "sha-v2", "reload timeout must retain wvPendingReval for retry");
      assert.equal(docA.wvRemoteSha, "sha-v1", "reload timeout must NOT advance wvRemoteSha to sha-v2");
      assert.ok(String(docA.wvError || "").includes("timeout"), "reload timeout must surface wvError");
      // Next sync retries reload and succeeds -> clears wvPendingReval, advances wvRemoteSha, clears wvError!
      syncA();
      await Promise.all(tasks.splice(0));
      assert.equal(reloadAttempts, 2);
      assert.equal(docA.wvPendingReval, null);
      assert.equal(docA.wvRemoteSha, "sha-v2");
      assert.equal(docA.wvError, null);
      console.log("CA25_FE_OK");
    `;
    const { stdout: feOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", feDriver], { timeout: 15000 });
    assert.ok(feOut.includes("CA25_FE_OK"));
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.readdirSync = origReaddirSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA26 [R8-INSTALL-BASH32-LOCKED-CA20-MODE000-GEN-TX-ORDER-AND-EMPTY-BASELINE]: /bin/bash 0-arg install, target-scoped lock env, mode-000 legacy gen, tx.json EIO before latest & empty baseline reject", { skip: process.platform === "win32" && "POSIX /bin/bash + mode-000 test" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca26-inst-"));
  const origRenameSync = fs.renameSync;
  try {
    // 1. Item 1: Real macOS /bin/bash (Bash 3.2) with ZERO arguments succeeds under `set -u` & creates generations/latest!
    const miniRepo = path.join(tmp, "mini-repo");
    fs.mkdirSync(path.join(miniRepo, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(miniRepo, "overlay/mods/demo-mod"), { recursive: true });
    fs.mkdirSync(path.join(miniRepo, "overlay/layouts"), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, "install.sh"), path.join(miniRepo, "install.sh"));
    fs.copyFileSync(path.join(REPO_ROOT, "scripts/install-lib.mjs"), path.join(miniRepo, "scripts/install-lib.mjs"));
    fs.writeFileSync(path.join(miniRepo, "overlay/settings.json"), "{}\n");
    fs.writeFileSync(path.join(miniRepo, "overlay/keys.json"), "{}\n");
    fs.writeFileSync(path.join(miniRepo, "overlay/layouts/herdr-powertools.json"), "{}\n");
    fs.writeFileSync(path.join(miniRepo, "overlay/mods/demo-mod/main.js"), "// demo\n");
    const tZero = path.join(tmp, "t-zero-args");
    const rZero = await execFileAsync("/bin/bash", [path.join(miniRepo, "install.sh")], {
      env: { ...process.env, HERDR_APP_HOME: tZero, HERDR_SKIP_CHECK: "1" },
      timeout: 20000,
    });
    assert.ok(!String(rZero.stderr || "").includes("unbound variable"), `Bash 3.2 0-arg install must not fail with unbound variable: ${rZero.stderr}`);
    assert.equal(fs.existsSync(path.join(tZero, "data/herdr-recovery/generations/latest")), true, "0-arg /bin/bash install.sh must create generations/latest");
    assert.equal(fs.existsSync(path.join(tZero, "data/herdr-recovery/.op.lock")), false, "lock must be cleaned up");

    // 2. Item 2: Running install.sh --target <B> --install-deps while outer HERDR_LOCKED_EXEC=1 targets <A> MUST still run --install-deps!
    const lockTargetA = path.join(tmp, "t-outer-A");
    const lockTargetB = path.join(tmp, "t-inner-B");
    const binDir = path.join(tmp, "fake-bin");
    fs.mkdirSync(binDir, { recursive: true });
    const brewLog = path.join(tmp, "brew-nested.log");
    fs.writeFileSync(path.join(binDir, "brew"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(brewLog)}\nexit 0\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "herdr-app"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "rsync"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await execFileAsync(process.execPath, [
      path.join(REPO_ROOT, "scripts/install-lib.mjs"),
      "run-locked",
      "--target",
      lockTargetA,
      "--",
      "/bin/bash",
      path.join(miniRepo, "install.sh"),
      "--target",
      lockTargetB,
      "--install-deps",
      "--skip-tests",
    ], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, HERDR_SKIP_CHECK: "1" },
      timeout: 20000,
    });
    const nestedBrew = fs.readFileSync(brewLog, "utf8").trim().split("\n").filter(Boolean);
    assert.ok(nestedBrew.length >= 4, `target-B inside target-A lock must still execute --install-deps, got ${nestedBrew.length} command(s)`);
    assert.equal(new Set(nestedBrew).size, nestedBrew.length, `target-B inside target-A lock must run each brew command once: ${nestedBrew.join(" | ")}`);

    // 3. Item 3: Mode-000 earliest legacy generation dir MUST abort migration (never silently skipped!)
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods/git-panel/main.js"), "// ov\n");
    const t000 = path.join(tmp, "t-mode000-gen");
    fs.mkdirSync(path.join(t000, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(t000, "settings.json"), '{"orig":true}\n');
    fs.writeFileSync(path.join(t000, "mods/git-panel/main.js"), "// user-orig\n");
    const g0 = createGenerationSnapshot(t000, ov, "gen-000-earliest");
    fs.unlinkSync(path.join(t000, "data/herdr-recovery/baseline.json"));
    fs.chmodSync(g0.genDir, 0o000);
    try {
      assert.throws(() => createGenerationSnapshot(t000, ov, "gen-001-next"), /EACCES|permission/i);
      assert.equal(fs.existsSync(path.join(t000, "data/herdr-recovery/baseline.json")), false, "mode-000 earliest gen must block writing degraded baseline");
    } finally {
      fs.chmodSync(g0.genDir, 0o700);
    }

    // 4. Item 4: EIO on tx.json rename during beginInstallTx MUST NOT advance latest to ghost gen-B!
    const tTxOrder = path.join(tmp, "t-tx-order");
    fs.mkdirSync(path.join(tTxOrder, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(tTxOrder, "mods/git-panel/main.js"), "// state-pre-A\n");
    createGenerationSnapshot(tTxOrder, ov, "gen-A");
    fs.writeFileSync(path.join(tTxOrder, "mods/git-panel/main.js"), "// state-A\n");
    const txTarget = path.join(tTxOrder, "data/herdr-recovery/tx.json");
    let txRenameHit = false;
    fs.renameSync = (src, dst) => {
      if (!txRenameHit && String(dst) === txTarget) {
        txRenameHit = true;
        throw Object.assign(new Error("EIO tx rename"), { code: "EIO" });
      }
      return origRenameSync.call(fs, src, dst);
    };
    try {
      assert.throws(() => createGenerationSnapshot(tTxOrder, ov, "gen-B", { beginInstallTx: true }), /EIO/);
    } finally {
      fs.renameSync = origRenameSync;
    }
    const latestAfterFail = fs.readFileSync(path.join(tTxOrder, "data/herdr-recovery/generations/latest"), "utf8").trim();
    assert.equal(latestAfterFail, "gen-A", "failed tx.json write must NEVER leave ghost gen-B in latest");
    assert.equal(fs.existsSync(path.join(tTxOrder, "data/herdr-recovery/generations/gen-B")), false, "ghost gen-B dir must be cleaned up");

    // 5. Item 5: Empty baseline {"version":1,"paths":{}} MUST fail validation and preserve valid generations!
    const tEmptyBase = path.join(tmp, "t-empty-base");
    fs.mkdirSync(path.join(tEmptyBase, "mods/git-panel"), { recursive: true });
    fs.writeFileSync(path.join(tEmptyBase, "mods/git-panel/main.js"), "// orig-base\n");
    createGenerationSnapshot(tEmptyBase, ov, "gen-valid");
    fs.writeFileSync(path.join(tEmptyBase, "data/herdr-recovery/baseline.json"), JSON.stringify({ version: 1, paths: {} }));
    const unEmpty = uninstallWorkbench(tEmptyBase, ov);
    assert.equal(unEmpty.ok, false, "uninstall must reject empty baseline paths:{}");
    assert.equal(fs.existsSync(path.join(tEmptyBase, "data/herdr-recovery/generations/gen-valid/manifest.json")), true, "valid generation must be preserved");
  } finally {
    fs.renameSync = origRenameSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA27 [R8-PM-STALE-DEQUEUE-HTML-BROWSE-REVAL-COLD-WAIT-GIT-LOADMORE-FORGE-SPEC-AND-STALE-ERR]: stale draft pruned on newer save, /browse beats earlier /revalidate, cold Tab A waits for CSS, loadMore saves root cache, stale SSH err ignored & Forge round-trips specs", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca27-all-"));
  try {
    // 1. Item 10: Forge detectRemotes -> resolveVerifiedRemote (fetch & push) -> repoMatchesConfiguredHost round-trip for single-label host & dotted GitLab group!
    const singleHostRem = detectRemotes([
      "origin\tssh://git@forge/team/tool.git (fetch)",
      "origin\tssh://git@forge/team/tool.git (push)",
    ].join("\n"), { gitlab: "forge" });
    assert.equal(singleHostRem.gitlab?.spec, "forge/team/tool");
    assert.equal(resolveVerifiedRemote(singleHostRem, "gitlab", singleHostRem.gitlab.spec, { direction: "fetch" }), "origin");
    assert.equal(resolveVerifiedRemote(singleHostRem, "gitlab", singleHostRem.gitlab.spec, { direction: "push" }), "origin");
    assert.equal(repoMatchesConfiguredHost(singleHostRem.gitlab.spec, "forge", "gitlab"), true);

    const dottedGlRem = detectRemotes([
      "origin\tgit@gitlab.com:team.release/apps/tool.git (fetch)",
      "origin\tgit@gitlab.com:team.release/apps/tool.git (push)",
    ].join("\n"));
    assert.equal(dottedGlRem.gitlab?.spec, "gitlab.com/team.release/apps/tool");
    assert.equal(resolveVerifiedRemote(dottedGlRem, "gitlab", dottedGlRem.gitlab.spec, { direction: "fetch" }), "origin");
    assert.equal(resolveVerifiedRemote(dottedGlRem, "gitlab", dottedGlRem.gitlab.spec, { direction: "push" }), "origin");
    // Bare 3-segment spec without gitlab.com/ prefix MUST fail closed (indistinguishable from self-hosted host `team.release`)!
    assert.equal(resolveVerifiedRemote(dottedGlRem, "gitlab", "team.release/apps/tool", { direction: "fetch" }), null);
    assert.equal(resolveVerifiedRemote(dottedGlRem, "gitlab", "team.release/apps/tool", { direction: "push" }), null);
    assert.equal(repoMatchesConfiguredHost(dottedGlRem.gitlab.spec, "gitlab.com", "gitlab"), true);

    // 2. Item 6: Prompt Manager saving newer edit on P-01 MUST prune older deferred conflict draft so dequeue NEVER overwrites newer edit!
    const pmHref = new URL("../overlay/mods/prompt-manager/main.js", import.meta.url).href;
    const pmDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let saveCalls = 0, releaseFirst = null;
      const acceptedWrites = [];
      globalThis.__PM27__ = {
        appHome: process.argv[1],
        exec: async (cmd, args) => {
          if (args.includes("save")) {
            const n = ++saveCalls;
            if (n === 1) {
              await new Promise((r) => { releaseFirst = r; });
              return {
                code: 0,
                stdout: JSON.stringify({
                  ok: false,
                  conflict: true,
                  revision: 8,
                  store: { version: 1, revision: 8, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "v8", category: "c1", prompt: "v8" }], trash: [] },
                }),
                stderr: "",
              };
            }
            acceptedWrites.push(n);
            return { code: 0, stdout: JSON.stringify({ ok: true, revision: 8 + acceptedWrites.length }), stderr: "" };
          }
          return { code: 0, stdout: "/usr/bin/node\\n", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-pm27:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-pm27:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-pm27:///base.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-pm27:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({});" };
          if (u === "herdr-pm27:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Input = {}; export const InputState = { new: () => ({ set_value() {}, value: () => '' }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ set_value() {}, value: () => '' }) }; export const TextView = {}; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) }; export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {} }) };" };
          if (u === "herdr-pm27:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const window = () => ({ platform: 'macos' }); export const appHome = () => globalThis.__PM27__.appHome; export const home = () => globalThis.__PM27__.appHome; export const exec = (c, a, o) => globalThis.__PM27__.exec(c, a, o); export const writeTextFile = async () => {}; export const checking = () => true; export const focused = () => null; export const nextCommand = () => {}; export const notify = () => {}; export const panes = () => []; export const props = () => ({}); export const run = () => {}; export const setShared = () => {}; export const settings = () => ({}); export const shared = () => null; export const spaces = () => []; export const theme = () => ({});" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(pmHref)});
      const p = new mod.default();
      const mkField = (init = "") => { let v = init; return { value: () => v, set_value: (x) => { v = x; } }; };
      p.edTitle = mkField(); p.edWhen = mkField(); p.edTags = mkField(); p.edNotes = mkField(); p.edPrompt = mkField(); p.edEnVariant = mkField();
      p.syncVarSlots = () => {};
      p.store = { version: 1, revision: 7, categories: [{ id: "c1", label: "C1" }], prompts: [{ id: "P-01", title: "v7", category: "c1", prompt: "v7" }], trash: [] };
      p.diskRevision = 7; p.saveEpoch = 0; p.saveSeq = 0; p.queueChainEpoch = -1; p.queueChainRev = null; p.undoSeq = 0; p.rev = 1;
      p.saveQueue = Promise.resolve(); p.pendingConflictDrafts = []; p.deferredConflictDrafts = []; p.latestDraftSeqByKey = new Map(); p.draftSeq = 0;
      const tasks = [];
      const cx = { notify() {}, spawn(fn) { tasks.push(fn(cx)); } };
      // 1) Start save #1 (older draft) and pause it
      p.editing = { isNew: false, id: "P-01", kind: "prompt", category: "c1", existingVariants: [] };
      p.edTitle.set_value("older draft"); p.edPrompt.set_value("older body");
      p.saveEditor(cx);
      while (!releaseFirst) await new Promise((r) => setTimeout(r, 5));
      // 2) User reopens P-01 and types newer edit while save #1 gets conflict (defers older draft seq=1)
      p.editing = { isNew: false, id: "P-01", kind: "prompt", category: "c1", existingVariants: [] };
      p.edTitle.set_value("newer edit"); p.edPrompt.set_value("newer body");
      releaseFirst();
      await Promise.all(tasks.splice(0));
      assert.equal(p.deferredConflictDrafts.length, 1);
      // 3) User saves newer edit -> MUST NOT immediately reopen older draft!
      p.saveEditor(cx);
      await Promise.all(tasks.splice(0));
      assert.equal(p.editing, null, "stale older draft must NEVER reopen after newer edit was saved");
      assert.equal(p.deferredConflictDrafts.length, 0);
      assert.equal(p.store.prompts[0].title, "newer edit");
      console.log("CA27_PM_OK");
    `;
    const { stdout: pmOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", pmDriver, tmp], { timeout: 15000 });
    assert.ok(pmOut.includes("CA27_PM_OK"));

    // 3. Item 7: Earlier /revalidate (v1) finishing before newer symlink /browse (v2) MUST NOT block /browse from publishing v2!
    const stateFile = path.join(tmp, "html-r8.json");
    let htmlBody = "<html>v0</html>";
    let holdReval = false, releaseReval = null;
    let holdSymBrowse = false, releaseSymBrowse = null;
    const mockExecRemote = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("html-meta")) {
        const fp = args[args.indexOf("html-meta") + 1];
        const canon = fp === "/proj/sym.html" ? "/proj/real.html" : fp;
        const snap = htmlBody;
        if (fp === "/proj/sym.html" && holdSymBrowse) {
          holdSymBrowse = false;
          await new Promise((r) => { releaseSymBrowse = r; });
        }
        return { stdout: Buffer.concat([Buffer.from(`${canon}\0/proj\0---HERDR-BODY---\0R\0`, "utf8"), Buffer.from(snap, "utf8")]) };
      }
      if (joined.includes("html-reval")) {
        const idx = args.indexOf("html-reval");
        const fp = args[idx + 1];
        const canon = fp === "/proj/sym.html" ? "/proj/real.html" : fp;
        const snap = htmlBody;
        if (holdReval) {
          holdReval = false;
          await new Promise((r) => { releaseReval = r; });
        }
        return { stdout: Buffer.concat([Buffer.from(`${canon}\0/proj\0---HERDR-BODY---\0R\0`, "utf8"), Buffer.from(snap, "utf8")]) };
      }
      throw new Error(`unexpected: ${joined}`);
    };
    const daemon = await createHtmlDaemon({ stateFile, homeDir: tmp, idleMs: 60000, execRemote: mockExecRemote });
    try {
      const post = (ep, body) => fetch(`http://127.0.0.1:${daemon.port}${ep}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-herdr-token": daemon.token },
        body: JSON.stringify(body),
      }).then((r) => r.json());
      const s0 = await post("/browse", { path: "/proj/real.html", on: "box" });
      htmlBody = "<html>v1</html>";
      holdReval = true;
      const pReval = post("/revalidate", { path: "/proj/real.html", on: "box", sid: s0.sid, prevSha: s0.sha });
      while (!releaseReval) await new Promise((r) => setTimeout(r, 5));
      htmlBody = "<html>v2</html>";
      holdSymBrowse = true;
      const pBrowse = post("/browse", { path: "/proj/sym.html", on: "box" });
      while (!releaseSymBrowse) await new Promise((r) => setTimeout(r, 5));
      releaseReval();
      await pReval;
      releaseSymBrowse();
      const s2 = await pBrowse;
      const got = await fetch(s2.url).then((r) => r.text());
      assert.equal(got, "<html>v2</html>", "newer symlink /browse v2 must NOT be blocked by earlier /revalidate v1");
    } finally {
      daemon.close();
    }

    // 4. Item 8: Cold-opened Tab A (cached:false, needsRevalidate:false) still registers /wait-reval and reloads when late CSS change fires!
    const feHref = new URL("../overlay/mods/file-editor/main.js", import.meta.url).href;
    const feDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let revals = 0, reloads = 0, waitCalls = 0, releaseWait = null;
      globalThis.__FE27__ = {
        openBrowserMeta: async () => ({ sid: "sid-cold", url: "http://127.0.0.1:9/s/sid-cold/a.html", cached: false, needsRevalidate: false, sha: "sha-cold" }),
        revalidateRemoteHtml: async () => { revals++; return { ok: true, changed: false, sha: "sha-cold" }; },
        waitRemoteReval: async () => (++waitCalls === 1
          ? new Promise((r) => { releaseWait = () => r({ ok: true, changed: true, reopen: false, sha: "sha-cold" }); })
          : { ok: false, changed: false, closed: true }),
        wvOpen: async () => ({ ok: true, zoom: 1 }),
        wvSync: async () => ({ ok: true, exists: true, zoom: 1 }),
        wvAction: async (_id, act) => { if (act === "reload") reloads++; return { ok: true }; },
        wvHide: async () => ({ ok: true }),
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-fe27:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-fe27:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-fe27:///base.mjs", shortCircuit: true };
          if (s === "./preview.js") return { url: "herdr-fe27:///preview.mjs", shortCircuit: true };
          if (s === "./webview-bridge.js") return { url: "herdr-fe27:///wv.mjs", shortCircuit: true };
          if (s === "./docview-engine.js") return { url: "herdr-fe27:///dv.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-fe27:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({});" };
          if (u === "herdr-fe27:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Input = {}; export const InputState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const TextView = {}; export const h_virtual_list = () => ({}); export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-fe27:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => '/tmp'; export const home = () => '/tmp'; export const checking = () => true; export const run = () => {}; export const exec = async () => ({ code: 0, stdout: '', stderr: '' }); export const focused = () => null; export const hc = async () => ({}); export const keys = () => ({}); export const layout = () => ({}); export const machines = () => []; export const nextCommand = () => {}; export const notify = () => {}; export const openOverlay = () => {}; export const terminals = () => []; export const closeOverlay = () => {}; export const panes = () => []; export const props = () => ({}); export const readTextFile = async () => ''; export const writeTextFile = async () => {}; export const setShared = () => {}; export const settings = () => ({}); export const shared = () => null; export const spaces = () => []; export const theme = () => ({}); export const watchFolder = () => ({ cancel() {} }); export const window = () => ({ active: true }); export const writeClipboard = () => {};" };
          if (u === "herdr-fe27:///preview.mjs") return { format: "module", shortCircuit: true, source: "export const format = () => 'html'; export const openBrowserMeta = (...a) => globalThis.__FE27__.openBrowserMeta(...a); export const revalidateRemoteHtml = (...a) => globalThis.__FE27__.revalidateRemoteHtml(...a); export const waitRemoteReval = (...a) => globalThis.__FE27__.waitRemoteReval(...a); export const discard = async () => {}; export const prune = () => {}; export const invalidateStamp = () => {}; export const invalidateRemoteCaches = () => {}; export const stamp = async () => null; export const markdownImageStamps = async () => []; export const readMedia = async () => null; export const readMarkdownImage = async () => null; export const readTextPreview = async () => null; export const readLargeText = async () => ''; export const openBrowser = async () => ''; export const removePage = async () => {};" };
          if (u === "herdr-fe27:///wv.mjs") return { format: "module", shortCircuit: true, source: "export const isNativeWebViewSupported = () => true; export const wvOpen = (...a) => globalThis.__FE27__.wvOpen(...a); export const wvSync = (...a) => globalThis.__FE27__.wvSync(...a); export const wvAction = (...a) => globalThis.__FE27__.wvAction(...a); export const wvHide = (...a) => globalThis.__FE27__.wvHide(...a); export const wvState = async () => null; export const wvClose = async () => {}; export const wvAnnotate = async () => {}; export const wvBackdrop = async () => null; export const wvSnapshot = async () => null; export const wvPreload = async () => {}; export const wvFind = async () => {};" };
          if (u === "herdr-fe27:///dv.mjs") return { format: "module", shortCircuit: true, source: "export const address = () => ''; export const cachedDocPreviewSync = () => null; export const cachedPageSync = () => null; export const cachedPreviewSync = () => null; export const columnName = () => 'A'; export const copyLocal = async () => ''; export const docPreviewEpoch = () => 1; export const extension = () => 'html'; export const invalidatePreviewCache = () => {}; export const invalidateStat = () => {}; export const loadPreview = async () => {}; export const loadXlsxSheet = async () => ({}); export const markDecodedPath = () => {}; export const pageOf = async () => null; export const pagesOf = async () => []; export const pageText = async () => ''; export const prefetchPages = async () => []; export const previewKind = () => null; export const relAppPath = () => ''; export const revalidateRemote = async () => ({ changed: false }); export const shouldApplyExactUpgrade = () => true; export const thumbsOf = async () => [];" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(feHref)});
      const fe = new mod.default();
      const docA = { id: "doc-a", path: "/proj/a.html", on: "box", wvTabId: "tab-a", wvOpened: false, wvSourceMode: false, hibernated: false };
      fe.docs = [docA]; fe.cur = "doc-a"; fe.doc = (id) => fe.docs.find((d) => d.id === id) || null;
      fe.disposed = false; fe.wvSyncInFlight = false; fe.wvLastSig = ""; fe.wvLastTabId = null;
      const tasks = [];
      const cx = { notify() {}, sleep: () => Promise.resolve(), spawn(fn) { tasks.push(fn(cx)); } };
      fe.wvPendingSync = { sig: "sig-a", visible: true, tid: "tab-a", doc: docA, path: docA.path, on: docA.on, rect: { x: 0, y: 0, w: 800, h: 600, vpW: 1280, vpH: 800 }, appearance: "light", forceOpen: false };
      fe.flushEmbeddedWebViewSync(cx);
      while (!releaseWait) await new Promise((r) => setTimeout(r, 5));
      assert.equal(revals, 0, "cold open must not waste an upfront /revalidate SSH");
      releaseWait();
      await Promise.all(tasks.splice(0));
      assert.equal(reloads, 1, "cold open must still wake on /wait-reval and reload when late shared CSS changes");
      console.log("CA27_FE_OK");
    `;
    const { stdout: feOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", feDriver], { timeout: 15000 });
    assert.ok(feOut.includes("CA27_FE_OK"));

    // 5. Items 9 & 11: Real git-panel/main.js loadMore() persists root cache (no manual saveSnap) + stale SSH catch error never pollutes new context!
    const gpHref = new URL("../overlay/mods/git-panel/main.js", import.meta.url).href;
    const gpDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let curWhere = { cwd: "/repo", on: "ssh-box" };
      let holdSlowErr = false, releaseSlowErr = null;
      const mkSha = (i) => ("a" + String(i).padStart(39, "0")).slice(0, 40);
      const mkLog = (from, count) => Array.from({ length: count }, (_, k) => \`\${mkSha(from + k)}\\x1f\\x1fAlice\\x1f1700000000\\x1fCommit \${from + k}\\x1e\`).join("");
      globalThis.__GP27__ = {
        appHome: process.argv[1],
        exec: async (cmd, args) => {
          if (cmd === "sh" && args[2] === "git-snap") {
            const b = args[3], cwd = args[4], knownSig = args[10] || "";
            if (cwd === "/repo" && holdSlowErr) {
              holdSlowErr = false;
              await new Promise((r) => { releaseSlowErr = r; });
              return { code: 255, stdout: "", stderr: "ssh connection dropped" };
            }
            const sig = "sig-710";
            const sha = mkSha(1);
            const skipped = knownSig === sig ? "1" : "0";
            const logPart = skipped === "1" ? "" : \`\\n\${b}:LOG_CODE\\n0\\n\${b}:LOG\\n\${mkLog(1, 200)}\`;
            return {
              code: 0,
              stdout: \`\\n\${b}:PROBE\\nOK\\n/repo\\n/repo/.git\\n\\n0\\n\${b}:SUB_CODES\\n0 0 0 0\\n\${b}:HIST_SIG\\n\${sig}\\n\${b}:SHALLOW_SIG\\nnone\\n\${b}:TIPS\\n\${sha}\\n\${b}:LOG_SKIPPED\\n\${skipped}\\n\${b}:STATUS_ERR\\n\\n\${b}:STATUS\\n# branch.oid \${sha}\\0# branch.head main\\0\\n\${b}:REFS\\nrefs/heads/main\\x1f\${sha}\\x1f\\x1e\\n\${b}:STASHES\\n\\n\${b}:REMOTESV\\norigin\\tgit@github.com:org/repo.git (fetch)\\n\\n\${b}:WORKTREES\\n\\n\${logPart}\\n\${b}:END\\n\`,
              stderr: "",
            };
          }
          if (cmd === "sh" && args[2] === "git-pinned-log") {
            return { code: 0, stdout: mkLog(201, 500), stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-gp27:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-gp27:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-gp27:///base.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-gp27:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({}); export const PathBuilder = {};" };
          if (u === "herdr-gp27:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Checkbox = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ on() {}, set_value() {}, value: () => '' }) }; export const Input = {}; export const InputState = { new: () => ({ on() {}, set_value() {}, set_placeholder() {}, value: () => '', release() {} }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ on() {}, set_auto_grow() {}, set_value() {}, set_placeholder() {}, value: () => '', release() {} }) }; export const TextView = {}; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-gp27:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => globalThis.__GP27__.appHome; export const home = () => globalThis.__GP27__.appHome; export const exec = (c, a, o) => globalThis.__GP27__.exec(c, a, o); export const hc = async () => ({}); export const notify = () => {}; export const keys = () => ({}); export const closeOverlay = () => {}; export const spaces = () => []; export const panes = () => []; export const focused = () => null; export const machines = () => []; export const readTextFile = async () => ''; export const watchFolder = () => ({ cancel() {} }); export const theme = () => ({}); export const settings = () => ({}); export const props = () => ({}); export const openOverlay = () => {}; export const terminals = () => []; export const nextCommand = () => {}; export const run = () => {}; export const shared = () => null; export const setShared = () => {}; export const layout = () => ({}); export const checking = () => true; export const window = () => ({ active: true });" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(gpHref)});
      globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
      const gp = new mod.default();
      const tasks = [];
      const cx = { notify() {}, focus_handle: () => ({}), timer: { after: () => {} }, spawn(fn) { tasks.push(fn(cx)); } };
      gp.init({}, cx);
      gp.where = () => curWhere;
      gp.survey = () => {};
      gp.watch = () => {};
      const flush = async () => { while (tasks.length) { const batch = tasks.splice(0); await Promise.all(batch); } };

      // 5a. Initial 200 -> loadMore() to 700 (NO manual saveSnap!) -> switch to /repo/sub -> stays 700 on 0-log!
      gp.refresh(cx); await flush();
      assert.equal(gp.baseCommits.length, 200);
      gp.loadMore(cx); await flush();
      assert.equal(gp.baseCommits.length, 700);
      curWhere = { cwd: "/repo/sub", on: "ssh-box" };
      gp.refresh(cx); await flush();
      assert.equal(gp.baseCommits.length, 700, "subdir 0-log after loadMore() must preserve 700 commits without manual saveSnap");

      // 5b. Stale SSH batch failure from /repo MUST NOT write this.note into /repo/sub!
      curWhere = { cwd: "/repo", on: "ssh-box" };
      holdSlowErr = true;
      gp.refresh(cx);
      while (!releaseSlowErr) await new Promise((r) => setTimeout(r, 5));
      const slowTasks = tasks.splice(0);
      curWhere = { cwd: "/repo/sub", on: "ssh-box" };
      gp.refresh(cx); await flush();
      assert.equal(gp.note, null);
      releaseSlowErr();
      await Promise.all(slowTasks);
      await flush();
      assert.equal(gp.note, null, "stale SSH failure from previous context must NEVER write error note into active context");
      console.log("CA27_GP_OK");
    `;
    const { stdout: gpOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", gpDriver, tmp], { timeout: 15000 });
    assert.ok(gpOut.includes("CA27_GP_OK"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA28 [R3-T112-ORPHAN-GEN-DEFER-PRUNE-FORGE-COLLISION-LOADMORE-KEY-AND-MULTI-REVAL]: orphan gen-B cleanup, deferred post-commit prune, single-label forge vs gitlab.com 3-segment, loadMore key race & multi-event /wait-reval", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca28-r3-"));
  try {
    // 1. Orphan uncommitted gen-B (crash before tx.json / latest) must NOT be promoted on rollback of gen-A and must be cleaned up!
    const ov1 = path.join(tmp, "ov1");
    fs.mkdirSync(path.join(ov1, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov1, "mods", "demo", "main.js"), "// v1\n");
    const tgt1 = path.join(tmp, "tgt1");
    fs.mkdirSync(tgt1, { recursive: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    createGenerationSnapshot(tgt1, ov1, "20261213-100001", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    commitInstallTx(tgt1, "20261213-100001");
    // Simulate SIGKILL right after manifest.json write (before tx.json and latest are written)
    createGenerationSnapshot(tgt1, ov1, "20261213-100002", { beginInstallTx: true });
    const txPath1 = path.join(tgt1, "data", "herdr-recovery", "tx.json");
    if (fs.existsSync(txPath1)) fs.unlinkSync(txPath1);
    const gensRoot1 = path.join(tgt1, "data", "herdr-recovery", "generations");
    fs.writeFileSync(path.join(gensRoot1, "latest"), "20261213-100001\n");
    assert.equal(fs.readFileSync(path.join(gensRoot1, "latest"), "utf8").trim(), "20261213-100001");
    assert.ok(fs.existsSync(path.join(gensRoot1, "20261213-100002")), "orphan gen-B exists before rollback");
    const rb1 = rollbackLatestGeneration(tgt1);
    assert.equal(rb1.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).zoom, 1, "rollback must restore zoom:1");
    assert.equal(fs.existsSync(path.join(gensRoot1, "20261213-100002")), false, "orphan gen-B must be retired during rollback");
    assert.equal(fs.existsSync(path.join(gensRoot1, "latest")), false, "latest must be cleared, NOT promoted to orphan gen-B");
    const rb2 = rollbackLatestGeneration(tgt1);
    assert.equal(rb2.ok, false, "second rollback must report no generation instead of reverting back to zoom:2");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).zoom, 1);

    // 2. Aborted 11th install must NOT prune older rollback points; pruning happens only on commitInstallTx!
    const tgt2 = path.join(tmp, "tgt2");
    fs.mkdirSync(tgt2, { recursive: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ step: 0 }) + "\n");
    for (let i = 1; i <= 10; i++) {
      const id = `20261213-1100${String(i).padStart(2, "0")}`;
      createGenerationSnapshot(tgt2, ov1, id, { beginInstallTx: true });
      fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ step: i }) + "\n");
      commitInstallTx(tgt2, id);
    }
    const gensRoot2 = path.join(tgt2, "data", "herdr-recovery", "generations");
    const beforeAbort = fs.readdirSync(gensRoot2).filter((n) => n.startsWith("2026")).sort();
    assert.equal(beforeAbort.length, 10);
    // Start 11th install -> must NOT prune gen-01 yet!
    createGenerationSnapshot(tgt2, ov1, "20261213-110011", { beginInstallTx: true });
    assert.ok(fs.existsSync(path.join(gensRoot2, "20261213-110001")), "gen-01 must NOT be pruned while gen-11 is uncommitted");
    assert.ok(fs.existsSync(path.join(gensRoot2, "20261213-110002")), "gen-02 must NOT be pruned while gen-11 is uncommitted");
    // Abort/recover gen-11 -> all 10 prior generations remain intact
    const rec = recoverInterruptedTx(tgt2);
    assert.equal(rec.recovered, true);
    const afterAbort = fs.readdirSync(gensRoot2).filter((n) => n.startsWith("2026")).sort();
    assert.deepEqual(afterAbort, beforeAbort, "aborted gen-11 must preserve all 10 prior rollback points");
    assert.equal(fs.readFileSync(path.join(gensRoot2, "latest"), "utf8").trim(), "20261213-110010");
    // Now commit gen-12 -> post-commit prune keeps gens[0] (gen-01) + latest 9 (gen-03..gen-10, gen-12) and prunes gen-02!
    createGenerationSnapshot(tgt2, ov1, "20261213-110012", { beginInstallTx: true });
    commitInstallTx(tgt2, "20261213-110012");
    const afterCommit = fs.readdirSync(gensRoot2).filter((n) => n.startsWith("2026")).sort();
    assert.equal(afterCommit.length, 10, "committed gen-12 must prune generation count back to 10");
    assert.equal(afterCommit.includes("20261213-110001"), true, "gen-01 (baseline gens[0]) preserved");
    assert.equal(afterCommit.includes("20261213-110002"), false, "gen-02 pruned after gen-12 commits");
    assert.equal(afterCommit.includes("20261213-110003"), true, "gen-03 preserved");
    assert.equal(afterCommit.includes("20261213-110012"), true, "gen-12 present");

    // 3. Forge self-hosted single-label host ("forge") vs public gitlab.com 3-segment subgroup ("forge/team/tool")!
    const customHosts = { gitlab: "forge" };
    const pubSubgroup = parseRemoteUrl("https://gitlab.com/forge/team/tool.git", customHosts);
    const selfHosted = parseRemoteUrl("https://forge/team/tool.git", customHosts);
    const dottedSubgroup = parseRemoteUrl("https://gitlab.com/team.release/apps/tool.git", customHosts);
    assert.equal(pubSubgroup?.spec, "gitlab.com/forge/team/tool", "public gitlab.com 3-segment path must retain host prefix");
    assert.equal(selfHosted?.spec, "forge/team/tool", "self-hosted single-label host keeps host/path spec");
    assert.equal(dottedSubgroup?.spec, "gitlab.com/team.release/apps/tool");
    const dualRem = detectRemotes([
      "origin\thttps://gitlab.com/forge/team/tool.git (fetch)",
      "origin\thttps://gitlab.com/forge/team/tool.git (push)",
      "corp\thttps://forge/team/tool.git (fetch)",
      "corp\thttps://forge/team/tool.git (push)",
    ].join("\n"), customHosts);
    const vCorpFetch = resolveVerifiedRemoteEntry(dualRem, "gitlab", "forge/team/tool", { direction: "fetch" });
    const vCorpPush = resolveVerifiedRemote(dualRem, "gitlab", "forge/team/tool", { direction: "push" });
    const vPubFetch = resolveVerifiedRemoteEntry(dualRem, "gitlab", "gitlab.com/forge/team/tool", { direction: "fetch" });
    assert.equal(vCorpFetch?.remote, "corp", "self-hosted forge/team/tool must route to corp, NEVER origin/gitlab.com");
    assert.equal(vCorpFetch?.entry?.host, "forge");
    assert.equal(vCorpPush, "corp");
    assert.equal(vPubFetch?.remote, "origin");
    assert.equal(vPubFetch?.entry?.host, "gitlab.com");
    assert.equal(normalizeGitlabRepo({ path_with_namespace: "forge/team/tool", web_url: "https://gitlab.com/forge/team/tool" }).spec, "gitlab.com/forge/team/tool");
    assert.equal(repoMatchesConfiguredHost("gitlab.com/forge/team/tool", "forge", "gitlab"), false);
    assert.equal(repoMatchesConfiguredHost("forge/team/tool", "forge", "gitlab"), true);

    // 4. Real git-panel/main.js: loadMore() racing with curWhere switch BEFORE refresh() must NOT poison new key's cache!
    const gpHref = new URL("../overlay/mods/git-panel/main.js", import.meta.url).href;
    const gpDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let curWhere = { cwd: "/repo-a", on: "ssh-a" };
      let releasePinnedLog = null;
      const mkSha = (p, i) => (p + String(i).padStart(39, "0")).slice(0, 40);
      const mkLog = (p, from, count) => Array.from({ length: count }, (_, k) => \`\${mkSha(p, from + k)}\\x1f\\x1fAlice\\x1f1700000000\\x1fCommit \${p}-\${from + k}\\x1e\`).join("");
      globalThis.__GP28__ = {
        appHome: process.argv[1],
        exec: async (cmd, args) => {
          if (cmd === "sh" && args[2] === "git-snap") {
            const b = args[3], cwd = args[4], knownSig = args[10] || "";
            const isA = cwd === "/repo-a";
            const p = isA ? "a" : "b";
            const sig = isA ? "sig-a" : "sig-b";
            const sha = mkSha(p, 1);
            const skipped = knownSig === sig ? "1" : "0";
            const logPart = skipped === "1" ? "" : \`\\n\${b}:LOG_CODE\\n0\\n\${b}:LOG\\n\${mkLog(p, 1, isA ? 200 : 12)}\`;
            return {
              code: 0,
              stdout: \`\\n\${b}:PROBE\\nOK\\n\${cwd}\\n\${cwd}/.git\\n\\n0\\n\${b}:SUB_CODES\\n0 0 0 0\\n\${b}:HIST_SIG\\n\${sig}\\n\${b}:SHALLOW_SIG\\nnone\\n\${b}:TIPS\\n\${sha}\\n\${b}:LOG_SKIPPED\\n\${skipped}\\n\${b}:STATUS_ERR\\n\\n\${b}:STATUS\\n# branch.oid \${sha}\\0# branch.head main\\0\\n\${b}:REFS\\nrefs/heads/main\\x1f\${sha}\\x1f\\x1e\\n\${b}:STASHES\\n\\n\${b}:REMOTESV\\norigin\\tgit@github.com:org/repo.git (fetch)\\n\\n\${b}:WORKTREES\\n\\n\${logPart}\\n\${b}:END\\n\`,
              stderr: "",
            };
          }
          if (cmd === "sh" && args[2] === "git-pinned-log") {
            await new Promise((r) => { releasePinnedLog = r; });
            return { code: 0, stdout: mkLog("a", 201, 500), stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-gp28:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-gp28:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-gp28:///base.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-gp28:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({}); export const PathBuilder = {};" };
          if (u === "herdr-gp28:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Checkbox = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ on() {}, set_value() {}, value: () => '' }) }; export const Input = {}; export const InputState = { new: () => ({ on() {}, set_value() {}, set_placeholder() {}, value: () => '', release() {} }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ on() {}, set_auto_grow() {}, set_value() {}, set_placeholder() {}, value: () => '', release() {} }) }; export const TextView = {}; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-gp28:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => globalThis.__GP28__.appHome; export const home = () => globalThis.__GP28__.appHome; export const exec = (c, a, o) => globalThis.__GP28__.exec(c, a, o); export const hc = async () => ({}); export const notify = () => {}; export const keys = () => ({}); export const closeOverlay = () => {}; export const spaces = () => []; export const panes = () => []; export const focused = () => null; export const machines = () => []; export const readTextFile = async () => ''; export const watchFolder = () => ({ cancel() {} }); export const theme = () => ({}); export const settings = () => ({}); export const props = () => ({}); export const openOverlay = () => {}; export const terminals = () => []; export const nextCommand = () => {}; export const run = () => {}; export const shared = () => null; export const setShared = () => {}; export const layout = () => ({}); export const checking = () => true; export const window = () => ({ active: true });" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(gpHref)});
      globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
      const gp = new mod.default();
      const tasks = [];
      const cx = { notify() {}, focus_handle: () => ({}), timer: { after: () => {} }, spawn(fn) { tasks.push(fn(cx)); } };
      gp.init({}, cx);
      gp.where = () => curWhere;
      gp.survey = () => {};
      gp.watch = () => {};
      const flush = async () => { while (tasks.length) { const batch = tasks.splice(0); await Promise.all(batch); } };

      gp.refresh(cx); await flush();
      assert.equal(gp.baseCommits.length, 200);
      gp.loadMore(cx);
      while (!releasePinnedLog) await new Promise((r) => setTimeout(r, 5));
      // Switch active target BEFORE refresh() runs, then resolve stale loadMore!
      curWhere = { cwd: "/repo-b", on: "ssh-b" };
      releasePinnedLog();
      await flush();
      assert.equal(gp.baseCommits.length, 200, "stale loadMore must not mutate commits after key changed");
      // Hydrating /repo-b must NOT see repo-a's 700 commits!
      assert.equal(gp.hydrateSnap("ssh-b:/repo-b"), false, "stale loadMore must NEVER write repo-a history under repo-b key");
      gp.refresh(cx); await flush();
      assert.equal(gp.baseCommits.length, 12);
      assert.ok(gp.baseCommits[0].subject.startsWith("Commit b-"));
      console.log("CA28_GP_OK");
    `;
    const { stdout: gpOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", gpDriver, tmp], { timeout: 15000 });
    assert.ok(gpOut.includes("CA28_GP_OK"));

    // 5. Real file-editor/main.js: warm-open main-HTML reload #1 STILL enters /wait-reval for subsequent CSS reload #2, and background reopen+CSS preserves reopen!
    const feHref = new URL("../overlay/mods/file-editor/main.js", import.meta.url).href;
    const feDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let opens = 0, reloads = 0, waitCalls = 0, lastOpenedUrl = "";
      const seenWaitSids = [];
      let releaseWait2 = null;
      globalThis.__FE28__ = {
        openBrowserMeta: async () => ({ sid: "sid-1", url: "http://127.0.0.1:9/s/sid-1/a.html", cached: true, needsRevalidate: true, sha: "sha-v0" }),
        revalidateRemoteHtml: async () => ({ ok: true, changed: true, reopen: false, sha: "sha-v1" }),
        waitRemoteReval: async (sid) => {
          waitCalls++;
          seenWaitSids.push(sid);
          if (waitCalls === 1) return { ok: true, changed: true, reopen: false, sha: "sha-v1" };
          if (waitCalls === 2) return new Promise((r) => { releaseWait2 = () => r({ ok: true, changed: true, reopen: true, sid: "sid-2", url: "http://127.0.0.1:9/s/sid-2/a.html", sha: "sha-v2" }); });
          if (waitCalls === 3) return { ok: true, changed: true, reopen: false, sha: "sha-v2" };
          return { ok: false, changed: false, closed: true };
        },
        wvOpen: async (_id, target) => { opens++; lastOpenedUrl = target?.url || ""; return { ok: true, zoom: 1 }; },
        wvSync: async () => ({ ok: true, exists: true, zoom: 1 }),
        wvAction: async (_id, act) => { if (act === "reload") reloads++; return { ok: true }; },
        wvHide: async () => ({ ok: true }),
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-fe28:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-fe28:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-fe28:///base.mjs", shortCircuit: true };
          if (s === "./preview.js") return { url: "herdr-fe28:///preview.mjs", shortCircuit: true };
          if (s === "./webview-bridge.js") return { url: "herdr-fe28:///wv.mjs", shortCircuit: true };
          if (s === "./docview-engine.js") return { url: "herdr-fe28:///dv.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-fe28:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({});" };
          if (u === "herdr-fe28:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Input = {}; export const InputState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const TextView = {}; export const h_virtual_list = () => ({}); export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-fe28:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => '/tmp'; export const home = () => '/tmp'; export const checking = () => true; export const run = () => {}; export const exec = async () => ({ code: 0, stdout: '', stderr: '' }); export const focused = () => null; export const hc = async () => ({}); export const keys = () => ({}); export const layout = () => ({}); export const machines = () => []; export const nextCommand = () => {}; export const notify = () => {}; export const openOverlay = () => {}; export const terminals = () => []; export const closeOverlay = () => {}; export const panes = () => []; export const props = () => ({}); export const readTextFile = async () => ''; export const writeTextFile = async () => {}; export const setShared = () => {}; export const settings = () => ({}); export const shared = () => null; export const spaces = () => []; export const theme = () => ({}); export const watchFolder = () => ({ cancel() {} }); export const window = () => ({ active: true }); export const writeClipboard = () => {};" };
          if (u === "herdr-fe28:///preview.mjs") return { format: "module", shortCircuit: true, source: "export const format = () => 'html'; export const openBrowserMeta = (...a) => globalThis.__FE28__.openBrowserMeta(...a); export const revalidateRemoteHtml = (...a) => globalThis.__FE28__.revalidateRemoteHtml(...a); export const waitRemoteReval = (...a) => globalThis.__FE28__.waitRemoteReval(...a); export const discard = async () => {}; export const prune = () => {}; export const invalidateStamp = () => {}; export const invalidateRemoteCaches = () => {}; export const stamp = async () => null; export const markdownImageStamps = async () => []; export const readMedia = async () => null; export const readMarkdownImage = async () => null; export const readTextPreview = async () => null; export const readLargeText = async () => ''; export const openBrowser = async () => ''; export const removePage = async () => {};" };
          if (u === "herdr-fe28:///wv.mjs") return { format: "module", shortCircuit: true, source: "export const isNativeWebViewSupported = () => true; export const wvOpen = (...a) => globalThis.__FE28__.wvOpen(...a); export const wvSync = (...a) => globalThis.__FE28__.wvSync(...a); export const wvAction = (...a) => globalThis.__FE28__.wvAction(...a); export const wvHide = (...a) => globalThis.__FE28__.wvHide(...a); export const wvState = async () => null; export const wvClose = async () => {}; export const wvAnnotate = async () => {}; export const wvBackdrop = async () => null; export const wvSnapshot = async () => null; export const wvPreload = async () => {}; export const wvFind = async () => {};" };
          if (u === "herdr-fe28:///dv.mjs") return { format: "module", shortCircuit: true, source: "export const address = () => ''; export const cachedDocPreviewSync = () => null; export const cachedPageSync = () => null; export const cachedPreviewSync = () => null; export const columnName = () => 'A'; export const copyLocal = async () => ''; export const docPreviewEpoch = () => 1; export const extension = () => 'html'; export const invalidatePreviewCache = () => {}; export const invalidateStat = () => {}; export const loadPreview = async () => {}; export const loadXlsxSheet = async () => ({}); export const markDecodedPath = () => {}; export const pageOf = async () => null; export const pagesOf = async () => []; export const pageText = async () => ''; export const prefetchPages = async () => []; export const previewKind = () => null; export const relAppPath = () => ''; export const revalidateRemote = async () => ({ changed: false }); export const shouldApplyExactUpgrade = () => true; export const thumbsOf = async () => [];" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(feHref)});
      const fe = new mod.default();
      const docA = { id: "doc-a", path: "/proj/a.html", on: "box", wvTabId: "tab-a", wvOpened: false, wvSourceMode: false, hibernated: false };
      const docB = { id: "doc-b", path: "/proj/b.txt", on: "box", wvTabId: null, wvOpened: false, wvSourceMode: false, hibernated: false };
      fe.docs = [docA, docB]; fe.cur = "doc-a"; fe.doc = (id) => fe.docs.find((d) => d.id === id) || null;
      fe.disposed = false; fe.wvSyncInFlight = false; fe.wvLastSig = ""; fe.wvLastTabId = null;
      const tasks = [];
      const cx = { notify() {}, sleep: () => Promise.resolve(), spawn(fn) { tasks.push(fn(cx)); } };
      const syncA = () => {
        fe.wvPendingSync = { sig: "sig-a", visible: true, tid: "tab-a", doc: docA, path: docA.path, on: docA.on, rect: { x: 0, y: 0, w: 800, h: 600, vpW: 1280, vpH: 800 }, appearance: "light", forceOpen: false };
        fe.flushEmbeddedWebViewSync(cx);
      };
      syncA();
      while (!releaseWait2) await new Promise((r) => setTimeout(r, 5));
      // Warm open upfront revalidate triggered reload #1 AND /wait-reval #1 triggered reload #2!
      assert.equal(reloads, 2, "warm open must reload for main HTML AND stay alive on /wait-reval for subsequent CSS reload");
      assert.deepEqual(seenWaitSids, ["sid-1", "sid-1"]);
      // Switch to background, deliver reopen (sid-2) followed by CSS reload (reopen:false) while hidden
      fe.cur = "doc-b"; fe.wvLastSig = "hidden";
      releaseWait2();
      await Promise.all(tasks.splice(0));
      assert.equal(seenWaitSids[2], "sid-2", "loop must switch curSid to sid-2 after reopen event");
      assert.equal(docA.wvPendingReval?.rv?.reopen, true, "subsequent CSS reload while hidden must preserve pending reopen");
      assert.equal(docA.wvPendingReval?.rv?.url, "http://127.0.0.1:9/s/sid-2/a.html");
      // Reactivating Tab A must reopen sid-2 URL!
      fe.cur = "doc-a";
      syncA();
      await Promise.all(tasks.splice(0));
      assert.equal(opens, 2, "reactivating after background reopen+CSS must reopen new sid-2 URL");
      assert.equal(lastOpenedUrl, "http://127.0.0.1:9/s/sid-2/a.html");
      console.log("CA28_FE_OK");
    `;
    const { stdout: feOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", feDriver], { timeout: 15000 });
    assert.ok(feOut.includes("CA28_FE_OK"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA29 [R4-T112-ORPHAN-RETRY-LOADMORE-BEFORE-REFRESH-FORGE-HOST-FALLBACK-GHE-PR-AND-HIDDEN-REOPEN]: orphan gen-B retired on gen-C retry, loadMore before refresh, self-hosted scheme/mixed-push reject, GHE PR host & hidden outer-tab reopen defer", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca29-r4-"));
  try {
    // 1. Complete gen-A (zoom 1->2), crash gen-B before tx.json/latest, retry & commit gen-C (zoom 2->3):
    //    rollback gen-C -> latest=gen-A (zoom 2), rollback gen-A -> zoom 1, 3rd rollback -> ok:false!
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// v1\n");
    const tgt = path.join(tmp, "tgt");
    fs.mkdirSync(tgt, { recursive: true });
    fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    createGenerationSnapshot(tgt, ov, "20261213-120001", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    commitInstallTx(tgt, "20261213-120001");
    // Orphan gen-B (SIGKILL after manifest.json, before tx.json & latest)
    createGenerationSnapshot(tgt, ov, "20261213-120002", { beginInstallTx: true });
    const txPath = path.join(tgt, "data", "herdr-recovery", "tx.json");
    if (fs.existsSync(txPath)) fs.unlinkSync(txPath);
    const gensRoot = path.join(tgt, "data", "herdr-recovery", "generations");
    fs.writeFileSync(path.join(gensRoot, "latest"), "20261213-120001\n");
    // Retry install with gen-C -> must retire orphan gen-B automatically!
    createGenerationSnapshot(tgt, ov, "20261213-120003", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
    commitInstallTx(tgt, "20261213-120003");
    assert.equal(fs.existsSync(path.join(gensRoot, "20261213-120002")), false, "gen-C retry must retire orphan gen-B");
    const rb1 = rollbackLatestGeneration(tgt);
    assert.equal(rb1.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt, "settings.json"), "utf8")).zoom, 2);
    assert.equal(fs.readFileSync(path.join(gensRoot, "latest"), "utf8").trim(), "20261213-120001", "rollback gen-C must point latest to gen-A, NEVER orphan gen-B");
    const rb2 = rollbackLatestGeneration(tgt);
    assert.equal(rb2.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt, "settings.json"), "utf8")).zoom, 1, "2nd rollback must restore zoom:1 directly");
    assert.equal(rollbackLatestGeneration(tgt).ok, false);

    // 2. Real git-panel/main.js: switch workspace to /repo-b BEFORE refresh(), then call loadMore() -> must NOT pollute repo-b cache!
    const gpHref = new URL("../overlay/mods/git-panel/main.js", import.meta.url).href;
    const gpDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let curWhere = { cwd: "/repo-a", on: "ssh-a" };
      let pinnedCalls = 0;
      const mkSha = (p, i) => (p + String(i).padStart(39, "0")).slice(0, 40);
      const mkLog = (p, from, count) => Array.from({ length: count }, (_, k) => \`\${mkSha(p, from + k)}\\x1f\\x1fAlice\\x1f1700000000\\x1fCommit \${p}-\${from + k}\\x1e\`).join("");
      globalThis.__GP29__ = {
        appHome: process.argv[1],
        exec: async (cmd, args) => {
          if (cmd === "sh" && args[2] === "git-snap") {
            const b = args[3], cwd = args[4], knownSig = args[10] || "";
            const isA = cwd === "/repo-a";
            const p = isA ? "a" : "b";
            const sig = isA ? "sig-a" : "sig-b";
            const sha = mkSha(p, 1);
            const skipped = knownSig === sig ? "1" : "0";
            const logPart = skipped === "1" ? "" : \`\\n\${b}:LOG_CODE\\n0\\n\${b}:LOG\\n\${mkLog(p, 1, isA ? 200 : 12)}\`;
            return {
              code: 0,
              stdout: \`\\n\${b}:PROBE\\nOK\\n\${cwd}\\n\${cwd}/.git\\n\\n0\\n\${b}:SUB_CODES\\n0 0 0 0\\n\${b}:HIST_SIG\\n\${sig}\\n\${b}:SHALLOW_SIG\\nnone\\n\${b}:TIPS\\n\${sha}\\n\${b}:LOG_SKIPPED\\n\${skipped}\\n\${b}:STATUS_ERR\\n\\n\${b}:STATUS\\n# branch.oid \${sha}\\0# branch.head main\\0\\n\${b}:REFS\\nrefs/heads/main\\x1f\${sha}\\x1f\\x1e\\n\${b}:STASHES\\n\\n\${b}:REMOTESV\\norigin\\tgit@github.com:org/repo.git (fetch)\\n\\n\${b}:WORKTREES\\n\\n\${logPart}\\n\${b}:END\\n\`,
              stderr: "",
            };
          }
          if (cmd === "sh" && args[2] === "git-pinned-log") {
            pinnedCalls++;
            return { code: 0, stdout: mkLog("a", 201, 500), stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-gp29:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-gp29:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-gp29:///base.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-gp29:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({}); export const PathBuilder = {};" };
          if (u === "herdr-gp29:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Checkbox = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ on() {}, set_value() {}, value: () => '' }) }; export const Input = {}; export const InputState = { new: () => ({ on() {}, set_value() {}, set_placeholder() {}, value: () => '', release() {} }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ on() {}, set_auto_grow() {}, set_value() {}, set_placeholder() {}, value: () => '', release() {} }) }; export const TextView = {}; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-gp29:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => globalThis.__GP29__.appHome; export const home = () => globalThis.__GP29__.appHome; export const exec = (c, a, o) => globalThis.__GP29__.exec(c, a, o); export const hc = async () => ({}); export const notify = () => {}; export const keys = () => ({}); export const closeOverlay = () => {}; export const spaces = () => []; export const panes = () => []; export const focused = () => null; export const machines = () => []; export const readTextFile = async () => ''; export const watchFolder = () => ({ cancel() {} }); export const theme = () => ({}); export const settings = () => ({}); export const props = () => ({}); export const openOverlay = () => {}; export const terminals = () => []; export const nextCommand = () => {}; export const run = () => {}; export const shared = () => null; export const setShared = () => {}; export const layout = () => ({}); export const checking = () => true; export const window = () => ({ active: true });" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(gpHref)});
      globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
      const gp = new mod.default();
      const tasks = [];
      const cx = { notify() {}, focus_handle: () => ({}), timer: { after: () => {} }, spawn(fn) { tasks.push(fn(cx)); } };
      gp.init({}, cx);
      gp.where = () => curWhere;
      gp.survey = () => {};
      gp.watch = () => {};
      const flush = async () => { while (tasks.length) { const batch = tasks.splice(0); await Promise.all(batch); } };

      gp.refresh(cx); await flush();
      assert.equal(gp.baseCommits.length, 200);
      // Switch workspace to repo-b on ssh-b BEFORE refresh() runs, then trigger loadMore()!
      curWhere = { cwd: "/repo-b", on: "ssh-b" };
      gp.loadMore(cx);
      await flush();
      assert.equal(pinnedCalls, 0, "loadMore after workspace switch before refresh must NOT paginate old repo-a");
      assert.equal(gp.baseCommits.length, 12, "loadMore must redirect cleanly to refreshing repo-b");
      assert.ok(gp.baseCommits[0].subject.startsWith("Commit b-"), "repo-b must never be polluted with repo-a commits");
      console.log("CA29_GP_OK");
    `;
    const { stdout: gpOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", gpDriver, tmp], { timeout: 15000 });
    assert.ok(gpOut.includes("CA29_GP_OK"));

    // 3. Self-hosted GitLab https://forge/team/tool (or configuredHost="forge") MUST NOT fall back to public gitlab.com/forge/team/tool
    //    AND mixed self-hosted fetch + public push MUST fail push verification!
    const pubOnlyRem = detectRemotes([
      "origin\thttps://gitlab.com/forge/team/tool.git (fetch)",
      "origin\thttps://gitlab.com/forge/team/tool.git (push)",
    ].join("\n"), { gitlab: "forge" });
    assert.equal(resolveVerifiedRemoteEntry(pubOnlyRem, "gitlab", "https://forge/team/tool", { direction: "fetch" }), null, "explicit https://forge/team/tool must NOT fall back to gitlab.com");
    assert.equal(resolveVerifiedRemoteEntry(pubOnlyRem, "gitlab", "forge/team/tool", { direction: "fetch", configuredHost: "forge" }), null, "configuredHost=forge must NOT fall back to gitlab.com");
    const mixedDirRem = detectRemotes([
      "origin\thttps://forge/team/tool.git (fetch)",
      "origin\thttps://gitlab.com/forge/team/tool.git (push)",
    ].join("\n"), { gitlab: "forge" });
    assert.equal(resolveVerifiedRemote(mixedDirRem, "gitlab", "https://forge/team/tool", { direction: "push" }), null, "mixed self-hosted fetch + public push must reject push");
    assert.equal(resolveVerifiedRemote(mixedDirRem, "gitlab", "forge/team/tool", { direction: "push" }), null, "bare forge/team/tool on mixed remote must reject gitlab.com push");

    // Real forge-cli.js checkoutItem() must refuse BEFORE git fetch when only gitlab.com/forge/team/tool exists!
    const fcHref = new URL("../overlay/mods/git-panel/forge-cli.js", import.meta.url).href;
    const fcDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let gitFetchCalls = 0;
      globalThis.__FC29__ = {
        appHome: process.argv[1],
        exec: async (cmd, args) => {
          if (cmd === "git" && args[0] === "remote" && args[1] === "-v") {
            return { code: 0, stdout: "origin\\thttps://gitlab.com/forge/team/tool.git (fetch)\\norigin\\thttps://gitlab.com/forge/team/tool.git (push)\\n", stderr: "" };
          }
          if (cmd === "git" && args[0] === "fetch") {
            gitFetchCalls++;
            return { code: 0, stdout: "", stderr: "" };
          }
          if (cmd === "sh" && args[2] === "forge-cli-check") return { code: 1, stdout: "", stderr: "" };
          return { code: 127, stdout: "", stderr: "glab: command not found" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-fc29:///herdr.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-fc29:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => globalThis.__FC29__.appHome; export const home = () => globalThis.__FC29__.appHome; export const exec = (c, a, o) => globalThis.__FC29__.exec(c, a, o); export const readTextFile = async () => ''; export const writeTextFile = async () => {}; export const hc = async () => ({}); export const panes = () => []; export const focused = () => null; export const spaces = () => []; export const notify = () => {};" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const { checkoutItem } = await import(${JSON.stringify(fcHref)});
      await assert.rejects(
        () => checkoutItem("gitlab", 12, { cwd: "/repo", on: "ssh-box", repo: "https://forge/team/tool" }),
        /不匹配/
      );
      assert.equal(gitFetchCalls, 0, "checkoutItem must block before git fetch when self-hosted target lacks matching remote");
      console.log("CA29_FC_OK");
    `;
    const { stdout: fcOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", fcDriver, tmp], { timeout: 15000 });
    assert.ok(fcOut.includes("CA29_FC_OK"));

    // 4. GitHub Enterprise PR & Repo preserve instance host so verification matches GHE and NEVER public github.com!
    const ghePr = normalizeGithubPr({
      number: 12,
      title: "GHE PR",
      url: "https://github.example.test/team/tool/pull/12",
      repository: { nameWithOwner: "team/tool" },
    });
    assert.equal(ghePr.repo, "github.example.test/team/tool", "normalizeGithubPr must preserve GHE host");
    const gheRepo = normalizeGithubRepo({
      full_name: "team/tool",
      html_url: "https://github.example.test/team/tool",
    });
    assert.equal(gheRepo.spec, "github.example.test/team/tool", "normalizeGithubRepo must preserve GHE host");
    const gheOnlyRem = detectRemotes("origin\thttps://github.example.test/team/tool.git (fetch)\n", { github: "github.example.test" });
    assert.equal(resolveVerifiedRemote(gheOnlyRem, "github", ghePr.repo, { direction: "fetch" }), "origin");
    const gheAndPubRem = detectRemotes([
      "origin\thttps://github.com/team/tool.git (fetch)",
      "ghe\thttps://github.example.test/team/tool.git (fetch)",
    ].join("\n"), { github: "github.example.test" });
    assert.equal(resolveVerifiedRemote(gheAndPubRem, "github", ghePr.repo, { direction: "fetch" }), "ghe", "GHE PR must select GHE remote, NEVER github.com");

    // 5. Real file-editor/main.js: outer Herdr tab hides preview (keeping doc-a selected) -> reopen MUST NOT re-show hidden WKWebView!
    const feHref = new URL("../overlay/mods/file-editor/main.js", import.meta.url).href;
    const feDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let wvVisible = false, openCalls = 0, lastOpenedUrl = "", waitCalls = 0, releaseReopen = null;
      globalThis.__FE29__ = {
        openBrowserMeta: async () => ({ sid: "sid-1", url: "http://127.0.0.1:9/s/sid-1/a.html", cached: true, needsRevalidate: true, sha: "sha-v1" }),
        revalidateRemoteHtml: async () => ({ ok: true, changed: false, sha: "sha-v1" }),
        waitRemoteReval: async () => (++waitCalls === 1
          ? new Promise((r) => { releaseReopen = () => r({ ok: true, changed: true, reopen: true, sid: "sid-2", url: "http://127.0.0.1:9/s/sid-2/a.html", sha: "sha-v2" }); })
          : { ok: false, changed: false, closed: true }),
        wvOpen: async (_id, target, _rect, visible) => { openCalls++; wvVisible = Boolean(visible); lastOpenedUrl = target?.url || ""; return { ok: true, zoom: 1 }; },
        wvSync: async (_id, _rect, visible) => { wvVisible = Boolean(visible); return { ok: true, exists: true, zoom: 1 }; },
        wvAction: async () => ({ ok: true }),
        wvHide: async () => { wvVisible = false; return { ok: true }; },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-fe29:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-fe29:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-fe29:///base.mjs", shortCircuit: true };
          if (s === "./preview.js") return { url: "herdr-fe29:///preview.mjs", shortCircuit: true };
          if (s === "./webview-bridge.js") return { url: "herdr-fe29:///wv.mjs", shortCircuit: true };
          if (s === "./docview-engine.js") return { url: "herdr-fe29:///dv.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-fe29:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({});" };
          if (u === "herdr-fe29:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Input = {}; export const InputState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const TextView = {}; export const h_virtual_list = () => ({}); export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-fe29:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => '/tmp'; export const home = () => '/tmp'; export const checking = () => true; export const run = () => {}; export const exec = async () => ({ code: 0, stdout: '', stderr: '' }); export const focused = () => null; export const hc = async () => ({}); export const keys = () => ({}); export const layout = () => ({}); export const machines = () => []; export const nextCommand = () => {}; export const notify = () => {}; export const openOverlay = () => {}; export const terminals = () => []; export const closeOverlay = () => {}; export const panes = () => []; export const props = () => ({}); export const readTextFile = async () => ''; export const writeTextFile = async () => {}; export const setShared = () => {}; export const settings = () => ({}); export const shared = () => null; export const spaces = () => []; export const theme = () => ({}); export const watchFolder = () => ({ cancel() {} }); export const window = () => ({ active: true }); export const writeClipboard = () => {};" };
          if (u === "herdr-fe29:///preview.mjs") return { format: "module", shortCircuit: true, source: "export const format = () => 'html'; export const openBrowserMeta = (...a) => globalThis.__FE29__.openBrowserMeta(...a); export const revalidateRemoteHtml = (...a) => globalThis.__FE29__.revalidateRemoteHtml(...a); export const waitRemoteReval = (...a) => globalThis.__FE29__.waitRemoteReval(...a); export const discard = async () => {}; export const prune = () => {}; export const invalidateStamp = () => {}; export const invalidateRemoteCaches = () => {}; export const stamp = async () => null; export const markdownImageStamps = async () => []; export const readMedia = async () => null; export const readMarkdownImage = async () => null; export const readTextPreview = async () => null; export const readLargeText = async () => ''; export const openBrowser = async () => ''; export const removePage = async () => {};" };
          if (u === "herdr-fe29:///wv.mjs") return { format: "module", shortCircuit: true, source: "export const isNativeWebViewSupported = () => true; export const wvOpen = (...a) => globalThis.__FE29__.wvOpen(...a); export const wvSync = (...a) => globalThis.__FE29__.wvSync(...a); export const wvAction = (...a) => globalThis.__FE29__.wvAction(...a); export const wvHide = (...a) => globalThis.__FE29__.wvHide(...a); export const wvState = async () => null; export const wvClose = async () => {}; export const wvAnnotate = async () => {}; export const wvBackdrop = async () => null; export const wvSnapshot = async () => null; export const wvPreload = async () => {}; export const wvFind = async () => {};" };
          if (u === "herdr-fe29:///dv.mjs") return { format: "module", shortCircuit: true, source: "export const address = () => ''; export const cachedDocPreviewSync = () => null; export const cachedPageSync = () => null; export const cachedPreviewSync = () => null; export const columnName = () => 'A'; export const copyLocal = async () => ''; export const docPreviewEpoch = () => 1; export const extension = () => 'html'; export const invalidatePreviewCache = () => {}; export const invalidateStat = () => {}; export const loadPreview = async () => {}; export const loadXlsxSheet = async () => ({}); export const markDecodedPath = () => {}; export const pageOf = async () => null; export const pagesOf = async () => []; export const pageText = async () => ''; export const prefetchPages = async () => []; export const previewKind = () => null; export const relAppPath = () => ''; export const revalidateRemote = async () => ({ changed: false }); export const shouldApplyExactUpgrade = () => true; export const thumbsOf = async () => [];" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(feHref)});
      const fe = new mod.default();
      const docA = { id: "doc-a", path: "/proj/a.html", on: "box", wvTabId: "tab-a", wvOpened: false, wvSourceMode: false, hibernated: false };
      fe.docs = [docA]; fe.cur = "doc-a"; fe.doc = (id) => fe.docs.find((d) => d.id === id) || null;
      fe.disposed = false; fe.wvSyncInFlight = false; fe.wvLastSig = ""; fe.wvLastTabId = null; fe.wvVisibleTabId = null;
      const tasks = [];
      const cx = { notify() {}, sleep: () => Promise.resolve(), spawn(fn) { tasks.push(fn(cx)); } };
      const sync = (visible, sig) => {
        fe.wvPendingSync = { sig, visible, tid: "tab-a", doc: docA, path: docA.path, on: docA.on, rect: { x: 0, y: 0, w: 800, h: 600, vpW: 1280, vpH: 800 }, appearance: "light", forceOpen: false };
        fe.flushEmbeddedWebViewSync(cx);
      };
      // 1) Open visible
      sync(true, "sig-a");
      while (!releaseReopen) await new Promise((r) => setTimeout(r, 5));
      assert.equal(wvVisible, true);
      assert.equal(openCalls, 1);
      // 2) Switch outer Herdr tab away -> hide preview while keeping docA selected inside FileEditor!
      sync(false, "hidden");
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(wvVisible, false, "outer tab switch must hide WKWebView");
      assert.equal(fe.cur, "doc-a", "docA remains selected internally");
      // 3) Deliver reopen event while outer tab is inactive -> MUST NOT re-show WKWebView!
      releaseReopen();
      await Promise.all(tasks.splice(0));
      assert.equal(wvVisible, false, "reopen event while outer tab is hidden MUST NOT re-show WKWebView");
      assert.equal(openCalls, 1, "reopen must be deferred, not immediately opened with visible=true");
      assert.equal(docA.wvPendingReval?.rv?.url, "http://127.0.0.1:9/s/sid-2/a.html");
      // 4) Switch back to outer Herdr tab -> applies deferred reopen cleanly!
      sync(true, "sig-a");
      await Promise.all(tasks.splice(0));
      assert.equal(wvVisible, true);
      assert.equal(openCalls, 2);
      assert.equal(lastOpenedUrl, "http://127.0.0.1:9/s/sid-2/a.html");
      console.log("CA29_FE_OK");
    `;
    const { stdout: feOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", feDriver], { timeout: 15000 });
    assert.ok(feOut.includes("CA29_FE_OK"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA30 [R5-T112-PENDING-MARKER-NO-DELETE-COMMITTED-GITLAB-HOST-ISOLATION-MID-OPEN-HIDE-AND-RELOAD-VS-REOPEN]: missing/corrupt/EIO latest preserves committed backups, GitLab MR host isolation on checkout & diff, mid-wvOpen hide re-subscribes on return & concurrent reopen survives reload", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca30-r5-"));
  const origLstatSync = fs.lstatSync;
  try {
    // 1. Missing, corrupted ("0"), or EIO `generations/latest` MUST NEVER delete committed backups; only `.pending` orphans are retired!
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// v1\n");
    const tgt = path.join(tmp, "tgt");
    fs.mkdirSync(tgt, { recursive: true });
    fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    createGenerationSnapshot(tgt, ov, "20261213-130001", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    commitInstallTx(tgt, "20261213-130001");
    createGenerationSnapshot(tgt, ov, "20261213-130002", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
    commitInstallTx(tgt, "20261213-130002");
    const gensRoot = path.join(tgt, "data", "herdr-recovery", "generations");
    const latestPath = path.join(gensRoot, "latest");
    const g1Dir = path.join(gensRoot, "20261213-130001");
    const g2Dir = path.join(gensRoot, "20261213-130002");
    assert.equal(fs.existsSync(path.join(g1Dir, ".pending")), false);
    assert.equal(fs.existsSync(path.join(g2Dir, ".pending")), false);

    // 1a. Delete `latest` -> rollback returns ok:false AND preserves BOTH committed generations!
    fs.unlinkSync(latestPath);
    assert.equal(rollbackLatestGeneration(tgt).ok, false);
    assert.equal(fs.existsSync(g1Dir), true, "deleted latest must NEVER delete committed gen-1");
    assert.equal(fs.existsSync(g2Dir), true, "deleted latest must NEVER delete committed gen-2");

    // 1b. Corrupt `latest` to "0" -> rollback returns ok:false AND preserves BOTH committed generations!
    fs.writeFileSync(latestPath, "0\n");
    assert.equal(rollbackLatestGeneration(tgt).ok, false);
    assert.equal(fs.existsSync(g1Dir), true, "corrupt latest='0' must NEVER delete committed gen-1");
    assert.equal(fs.existsSync(g2Dir), true, "corrupt latest='0' must NEVER delete committed gen-2");

    // 1c. Inject EIO on lstatSync(latest) -> recoverInterruptedTx preserves BOTH committed generations!
    fs.lstatSync = (p, ...rest) => {
      if (String(p) === latestPath) throw Object.assign(new Error("EIO latest"), { code: "EIO" });
      return origLstatSync.call(fs, p, ...rest);
    };
    try {
      const recEio = recoverInterruptedTx(tgt);
      assert.equal(recEio.recovered, false);
      assert.equal(fs.existsSync(g1Dir), true, "EIO on latest must NEVER delete committed gen-1");
      assert.equal(fs.existsSync(g2Dir), true, "EIO on latest must NEVER delete committed gen-2");
      assert.throws(() => rollbackLatestGeneration(tgt), /EIO/);
    } finally {
      fs.lstatSync = origLstatSync;
    }

    // 1d. Uncommitted orphan gen-3 (still has `.pending`, no tx.json) IS cleaned up while gen-1 & gen-2 stay intact!
    fs.writeFileSync(latestPath, "20261213-130002\n");
    createGenerationSnapshot(tgt, ov, "20261213-130003", { beginInstallTx: true });
    fs.unlinkSync(path.join(tgt, "data", "herdr-recovery", "tx.json"));
    fs.writeFileSync(latestPath, "20261213-130002\n");
    assert.equal(fs.existsSync(path.join(gensRoot, "20261213-130003", ".pending")), true);
    recoverInterruptedTx(tgt);
    assert.equal(fs.existsSync(path.join(gensRoot, "20261213-130003")), false, "orphan with .pending must be cleaned");
    assert.equal(fs.existsSync(g1Dir), true);
    assert.equal(fs.existsSync(g2Dir), true);

    // 2. GitLab MR instance isolation: neither dotted `gitlab.work.test/team/tool` nor single-label `forge/team/tool`
    //    may hit public `gitlab.com` in checkoutItem() OR readItemDiff()!
    const mrDotted = normalizeGitlabMr({ iid: 12, title: "Work MR", web_url: "https://gitlab.work.test/team/tool/-/merge_requests/12" });
    const mrSingle = normalizeGitlabMr({ iid: 12, title: "Forge MR", web_url: "https://forge/team/tool/-/merge_requests/12" });
    assert.equal(mrDotted.repo, "gitlab.work.test/team/tool");
    assert.equal(mrSingle.repo, "forge/team/tool");
    assert.equal(repoMatchesConfiguredHost(mrDotted.repo, "gitlab.com", "gitlab"), false);
    assert.equal(repoMatchesConfiguredHost(mrSingle.repo, "gitlab.com", "gitlab"), false);
    assert.equal(repoMatchesConfiguredHost(mrSingle.repo, "forge", "gitlab"), true);

    const fcHref = new URL("../overlay/mods/git-panel/forge-cli.js", import.meta.url).href;
    const fcDriver = `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import { register } from "node:module";
      let gitFetchCalls = 0, httpCalls = 0, glabDiffCalls = 0;
      const appHome = process.argv[1];
      fs.mkdirSync(path.join(appHome, "data", "git-panel"), { recursive: true });
      fs.writeFileSync(path.join(appHome, "data", "git-panel", "forge-config.json"), JSON.stringify({
        gitlab: { host: "gitlab.com", token: "glpat_synthetic_test" },
      }));
      globalThis.fetch = async (url) => {
        httpCalls++;
        return { ok: true, status: 200, json: async () => ({ changes: [{ old_path: "a", new_path: "a", diff: "@@ -1 +1 @@\\n+WRONG_PUBLIC" }] }), text: async () => "WRONG_PUBLIC" };
      };
      globalThis.__FC30__ = {
        appHome,
        exec: async (cmd, args) => {
          if (cmd === "git" && args[0] === "remote" && args[1] === "-v") {
            return { code: 0, stdout: "origin\\thttps://gitlab.com/gitlab.work.test/team/tool.git (fetch)\\norigin\\thttps://gitlab.com/gitlab.work.test/team/tool.git (push)\\n", stderr: "" };
          }
          if (cmd === "git" && args[0] === "fetch") { gitFetchCalls++; return { code: 0, stdout: "", stderr: "" }; }
          if (cmd === "sh" && args[2] === "forge-cli-check") return { code: 1, stdout: "", stderr: "" };
          if ((args || []).some((a) => String(a).includes("command -v") || String(a).includes("which"))) {
            return { code: 0, stdout: "/opt/homebrew/bin/glab\\n", stderr: "" };
          }
          if ((String(cmd).includes("glab") || (args || []).some((a) => String(a).includes("glab"))) && (args || []).includes("diff")) {
            glabDiffCalls++;
            return { code: 0, stdout: "CLI_DIFF_OK", stderr: "" };
          }
          return { code: 127, stdout: "", stderr: "glab: command not found" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-fc30:///herdr.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-fc30:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => globalThis.__FC30__.appHome; export const home = () => globalThis.__FC30__.appHome; export const exec = (c, a, o) => globalThis.__FC30__.exec(c, a, o); export const readTextFile = async (p) => (await import('node:fs')).readFileSync(p, 'utf8'); export const writeTextFile = async () => {}; export const hc = async () => ({}); export const panes = () => []; export const focused = () => null; export const spaces = () => []; export const notify = () => {};" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const { checkoutItem, readItemDiff } = await import(${JSON.stringify(fcHref)});
      await assert.rejects(
        () => checkoutItem("gitlab", 12, { cwd: "/repo", on: "ssh-box", repo: "gitlab.work.test/team/tool" }),
        /不匹配/
      );
      assert.equal(gitFetchCalls, 0, "checkoutItem must NOT fetch gitlab.com/gitlab.work.test/team/tool for MR on gitlab.work.test");
      const diffOut = await readItemDiff("gitlab", 12, { cwd: "/repo", on: null, repo: "forge/team/tool" });
      assert.equal(httpCalls, 0, "readItemDiff for forge/team/tool must NEVER query gitlab.com API");
      assert.equal(diffOut, "CLI_DIFF_OK");
      assert.equal(glabDiffCalls, 1);
      console.log("CA30_FC_OK");
    `;
    const { stdout: fcOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", fcDriver, tmp], { timeout: 15000 });
    assert.ok(fcOut.includes("CA30_FC_OK"));

    // 3 & 4. Real file-editor/main.js:
    //   (3) Hide outer tab mid-first-wvOpen -> reactivation MUST still run startupRevalidate & waitRemoteReval!
    //   (4) Hidden tab receives reload, then during reactivation paused wvSync a concurrent reopen(sid-2) arrives -> panel MUST open sid-2!
    const feHref = new URL("../overlay/mods/file-editor/main.js", import.meta.url).href;
    const feDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let holdFirstOpen = true, releaseFirstOpen = null;
      let holdReactivateSync = false, releaseReactivateSync = null;
      let startupRevalidateCalls = 0, waitCalls = 0, reloadCalls = 0;
      let releaseWait1 = null, releaseWait2 = null;
      let lastOpenedUrl = "";
      globalThis.__FE30__ = {
        openBrowserMeta: async () => ({ sid: "sid-1", url: "http://127.0.0.1:9/s/sid-1/a.html", cached: true, needsRevalidate: true, sha: "sha-v1" }),
        revalidateRemoteHtml: async () => { startupRevalidateCalls++; return { ok: true, changed: false, sha: "sha-v1" }; },
        waitRemoteReval: async () => {
          waitCalls++;
          if (waitCalls === 1) return new Promise((r) => { releaseWait1 = () => r({ ok: true, changed: true, reopen: false, sha: "sha-v2" }); });
          if (waitCalls === 2) return new Promise((r) => { releaseWait2 = () => r({ ok: true, changed: true, reopen: true, sid: "sid-2", url: "http://127.0.0.1:9/s/sid-2/a.html", sha: "sha-v3" }); });
          return { ok: false, changed: false, closed: true };
        },
        wvOpen: async (_id, target) => {
          if (holdFirstOpen) {
            holdFirstOpen = false;
            await new Promise((r) => { releaseFirstOpen = r; });
          }
          lastOpenedUrl = target?.url || "";
          return { ok: true, zoom: 1 };
        },
        wvSync: async (_id, _rect, visible) => {
          if (visible && holdReactivateSync) {
            holdReactivateSync = false;
            await new Promise((r) => { releaseReactivateSync = r; });
          }
          return { ok: true, exists: true, zoom: 1 };
        },
        wvAction: async (_id, act) => { if (act === "reload") reloadCalls++; return { ok: true }; },
        wvHide: async () => ({ ok: true }),
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-fe30:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-fe30:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-fe30:///base.mjs", shortCircuit: true };
          if (s === "./preview.js") return { url: "herdr-fe30:///preview.mjs", shortCircuit: true };
          if (s === "./webview-bridge.js") return { url: "herdr-fe30:///wv.mjs", shortCircuit: true };
          if (s === "./docview-engine.js") return { url: "herdr-fe30:///dv.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-fe30:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({});" };
          if (u === "herdr-fe30:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Input = {}; export const InputState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const TextView = {}; export const h_virtual_list = () => ({}); export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-fe30:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => '/tmp'; export const home = () => '/tmp'; export const checking = () => true; export const run = () => {}; export const exec = async () => ({ code: 0, stdout: '', stderr: '' }); export const focused = () => null; export const hc = async () => ({}); export const keys = () => ({}); export const layout = () => ({}); export const machines = () => []; export const nextCommand = () => {}; export const notify = () => {}; export const openOverlay = () => {}; export const terminals = () => []; export const closeOverlay = () => {}; export const panes = () => []; export const props = () => ({}); export const readTextFile = async () => ''; export const writeTextFile = async () => {}; export const setShared = () => {}; export const settings = () => ({}); export const shared = () => null; export const spaces = () => []; export const theme = () => ({}); export const watchFolder = () => ({ cancel() {} }); export const window = () => ({ active: true }); export const writeClipboard = () => {};" };
          if (u === "herdr-fe30:///preview.mjs") return { format: "module", shortCircuit: true, source: "export const format = () => 'html'; export const openBrowserMeta = (...a) => globalThis.__FE30__.openBrowserMeta(...a); export const revalidateRemoteHtml = (...a) => globalThis.__FE30__.revalidateRemoteHtml(...a); export const waitRemoteReval = (...a) => globalThis.__FE30__.waitRemoteReval(...a); export const discard = async () => {}; export const prune = () => {}; export const invalidateStamp = () => {}; export const invalidateRemoteCaches = () => {}; export const stamp = async () => null; export const markdownImageStamps = async () => []; export const readMedia = async () => null; export const readMarkdownImage = async () => null; export const readTextPreview = async () => null; export const readLargeText = async () => ''; export const openBrowser = async () => ''; export const removePage = async () => {};" };
          if (u === "herdr-fe30:///wv.mjs") return { format: "module", shortCircuit: true, source: "export const isNativeWebViewSupported = () => true; export const wvOpen = (...a) => globalThis.__FE30__.wvOpen(...a); export const wvSync = (...a) => globalThis.__FE30__.wvSync(...a); export const wvAction = (...a) => globalThis.__FE30__.wvAction(...a); export const wvHide = (...a) => globalThis.__FE30__.wvHide(...a); export const wvState = async () => null; export const wvClose = async () => {}; export const wvAnnotate = async () => {}; export const wvBackdrop = async () => null; export const wvSnapshot = async () => null; export const wvPreload = async () => {}; export const wvFind = async () => {};" };
          if (u === "herdr-fe30:///dv.mjs") return { format: "module", shortCircuit: true, source: "export const address = () => ''; export const cachedDocPreviewSync = () => null; export const cachedPageSync = () => null; export const cachedPreviewSync = () => null; export const columnName = () => 'A'; export const copyLocal = async () => ''; export const docPreviewEpoch = () => 1; export const extension = () => 'html'; export const invalidatePreviewCache = () => {}; export const invalidateStat = () => {}; export const loadPreview = async () => {}; export const loadXlsxSheet = async () => ({}); export const markDecodedPath = () => {}; export const pageOf = async () => null; export const pagesOf = async () => []; export const pageText = async () => ''; export const prefetchPages = async () => []; export const previewKind = () => null; export const relAppPath = () => ''; export const revalidateRemote = async () => ({ changed: false }); export const shouldApplyExactUpgrade = () => true; export const thumbsOf = async () => [];" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(feHref)});
      const fe = new mod.default();
      const docA = { id: "doc-a", path: "/proj/a.html", on: "box", wvTabId: "tab-a", wvOpened: false, wvSourceMode: false, hibernated: false };
      fe.docs = [docA]; fe.cur = "doc-a"; fe.doc = (id) => fe.docs.find((d) => d.id === id) || null;
      fe.disposed = false; fe.wvSyncInFlight = false; fe.wvLastSig = ""; fe.wvLastTabId = null; fe.wvVisibleTabId = null;
      const tasks = [];
      const cx = { notify() {}, sleep: () => Promise.resolve(), spawn(fn) { tasks.push(fn(cx)); } };
      const sync = (visible, sig) => {
        fe.wvPendingSync = { sig, visible, tid: "tab-a", doc: docA, path: docA.path, on: docA.on, rect: { x: 0, y: 0, w: 800, h: 600, vpW: 1280, vpH: 800 }, appearance: "light", forceOpen: false };
        fe.flushEmbeddedWebViewSync(cx);
      };

      // 3) Pause first wvOpen -> hide outer tab -> complete first wvOpen -> wvOpened MUST remain false!
      sync(true, "sig-a");
      while (!releaseFirstOpen) await new Promise((r) => setTimeout(r, 5));
      fe.wvPendingSync = { sig: "hidden", visible: false, tid: "tab-a", doc: docA, path: docA.path, on: docA.on, rect: { x: 0, y: 0, w: 800, h: 600, vpW: 1280, vpH: 800 }, appearance: "light", forceOpen: false };
      releaseFirstOpen();
      await Promise.all(tasks.splice(0));
      assert.equal(docA.wvOpened, false, "mid-wvOpen hide must NOT mark wvOpened=true without starting watcher");
      assert.equal(startupRevalidateCalls, 0);
      assert.equal(waitCalls, 0);

      // Reactivate outer tab -> MUST open AND start startup revalidate + waitRemoteReval!
      sync(true, "sig-a");
      while (!releaseWait1) await new Promise((r) => setTimeout(r, 5));
      assert.equal(docA.wvOpened, true);
      assert.equal(startupRevalidateCalls, 1, "reactivation after mid-open hide must run startup revalidate");
      assert.equal(waitCalls, 1, "reactivation after mid-open hide must subscribe to /wait-reval");

      // 4) Hide outer tab -> deliver reload (wait1) -> reactivate with paused wvSync -> deliver concurrent reopen(sid-2) (wait2)!
      sync(false, "hidden");
      await new Promise((r) => setTimeout(r, 15));
      releaseWait1();
      while (!releaseWait2) await new Promise((r) => setTimeout(r, 5));
      assert.equal(docA.wvPendingReval?.rv?.reopen, false);

      holdReactivateSync = true;
      sync(true, "sig-a");
      while (!releaseReactivateSync) await new Promise((r) => setTimeout(r, 5));
      // Concurrent reopen(sid-2) arrives while old reload's wvSync is still in flight!
      releaseWait2();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(docA.wvPendingReval?.rv?.reopen, true);
      assert.equal(docA.wvPendingReval?.rv?.url, "http://127.0.0.1:9/s/sid-2/a.html");
      // Complete old reload -> MUST preserve and immediately apply reopen(sid-2)!
      releaseReactivateSync();
      await Promise.all(tasks.splice(0));
      assert.equal(reloadCalls, 1);
      assert.equal(lastOpenedUrl, "http://127.0.0.1:9/s/sid-2/a.html", "old reload completion MUST NOT drop concurrent sid-2 reopen");
      assert.equal(docA.wvRemoteSid, "sid-2");
      assert.equal(docA.wvPendingReval, null);
      console.log("CA30_FE_OK");
    `;
    const { stdout: feOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", feDriver], { timeout: 15000 });
    assert.ok(feOut.includes("CA30_FE_OK"));
  } finally {
    fs.lstatSync = origLstatSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA31 [R6-T112-COMMIT-PENDING-EIO-REACTIVATE-HIDE-DEDUPE-AND-GHES-TOKEN]: committed .pending EIO never drops tx.json, in-flight reactivation hide never deduped & GHES uses GH_ENTERPRISE_TOKEN", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca31-r6-"));
  const origUnlinkSync = fs.unlinkSync;
  try {
    // 1. EIO unlinking `.pending` on commitInstallTx MUST keep committed tx.json until EIO clears (never delete committed gen-B!)
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// v1\n");
    const tgt = path.join(tmp, "tgt");
    fs.mkdirSync(tgt, { recursive: true });
    fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    createGenerationSnapshot(tgt, ov, "20261213-140001", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    commitInstallTx(tgt, "20261213-140001");
    createGenerationSnapshot(tgt, ov, "20261213-140002", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
    const pendingB = path.join(tgt, "data", "herdr-recovery", "generations", "20261213-140002", ".pending");
    const txPath = path.join(tgt, "data", "herdr-recovery", "tx.json");
    let failPendingEio = true;
    fs.unlinkSync = (p, ...rest) => {
      if (failPendingEio && String(p) === pendingB) throw Object.assign(new Error("EIO pending unlink"), { code: "EIO" });
      return origUnlinkSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => commitInstallTx(tgt, "20261213-140002"), /EIO/);
      assert.equal(fs.existsSync(txPath), true, "committed tx.json must stay on disk when .pending unlink fails");
      assert.equal(JSON.parse(fs.readFileSync(txPath, "utf8")).phase, "committed");
      // Persistent EIO during recoverInterruptedTx MUST throw and MUST NOT delete tx.json!
      assert.throws(() => recoverInterruptedTx(tgt), /EIO/);
      assert.equal(fs.existsSync(txPath), true, "recoverInterruptedTx must NOT swallow .pending EIO and delete tx.json");
      // Clear EIO -> rollbackLatestGeneration rolls forward committed cleanup cleanly AND rolls back gen-B -> zoom:2!
      failPendingEio = false;
      const rb = rollbackLatestGeneration(tgt);
      assert.equal(rb.ok, true, "committed gen-B must remain intact and roll back cleanly once EIO clears");
      assert.equal(JSON.parse(fs.readFileSync(path.join(tgt, "settings.json"), "utf8")).zoom, 2);
      assert.equal(fs.readFileSync(path.join(tgt, "data", "herdr-recovery", "generations", "latest"), "utf8").trim(), "20261213-140001");
    } finally {
      fs.unlinkSync = origUnlinkSync;
    }

    // 2. Real FileEditor scheduleEmbeddedWebViewSync: hiding outer tab while reactivation wvSync(true) is paused MUST NOT dedupe against stale wvLastSig="hidden"!
    const feHref = new URL("../overlay/mods/file-editor/main.js", import.meta.url).href;
    const feDriver = `
      import assert from "node:assert/strict";
      import { register } from "node:module";
      let hostActive = true;
      let nativeVisible = false;
      let holdReactivateSync = false, releaseReactivateSync = null;
      let waitCalls = 0;
      globalThis.__FE31__ = {
        hostActive: () => hostActive,
        openBrowserMeta: async () => ({ sid: "sid-1", url: "http://127.0.0.1:9/s/sid-1/a.html", cached: false, needsRevalidate: false, sha: "sha-v1" }),
        revalidateRemoteHtml: async () => ({ ok: true, changed: false, sha: "sha-v1" }),
        waitRemoteReval: async () => (++waitCalls === 1 ? { ok: false, changed: false, closed: true } : { ok: false, changed: false, closed: true }),
        wvOpen: async (_id, _t, _r, vis) => { nativeVisible = Boolean(vis); return { ok: true, zoom: 1 }; },
        wvSync: async (_id, _r, vis) => {
          if (vis && holdReactivateSync) {
            holdReactivateSync = false;
            await new Promise((r) => { releaseReactivateSync = r; });
          }
          nativeVisible = Boolean(vis);
          return { ok: true, exists: true, zoom: 1 };
        },
        wvAction: async () => ({ ok: true }),
        wvHide: async () => { nativeVisible = false; return { ok: true }; },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-fe31:///herdr.mjs", shortCircuit: true };
          if (s === "gpui-kit") return { url: "herdr-fe31:///kit.mjs", shortCircuit: true };
          if (s === "gpui-base") return { url: "herdr-fe31:///base.mjs", shortCircuit: true };
          if (s === "./preview.js") return { url: "herdr-fe31:///preview.mjs", shortCircuit: true };
          if (s === "./webview-bridge.js") return { url: "herdr-fe31:///wv.mjs", shortCircuit: true };
          if (s === "./docview-engine.js") return { url: "herdr-fe31:///dv.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-fe31:///kit.mjs") return { format: "module", shortCircuit: true, source: "export class View {} export const div = () => ({}); export const svg = () => ({}); export const image = () => ({});" };
          if (u === "herdr-fe31:///base.mjs") return { format: "module", shortCircuit: true, source: "export const v_flex = () => ({}); export const h_flex = () => ({}); export const Editor = () => ({}); export const EditorState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Input = {}; export const InputState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Textarea = {}; export const TextareaState = { new: () => ({ on() {}, set_value() {}, value: () => '', release() {} }) }; export const Scrollbar = {}; export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) }; export const TextView = {}; export const h_virtual_list = () => ({}); export const v_virtual_list = () => ({}); export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };" };
          if (u === "herdr-fe31:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => '/tmp'; export const home = () => '/tmp'; export const checking = () => false; export const run = () => {}; export const exec = async () => ({ code: 0, stdout: '', stderr: '' }); export const focused = () => null; export const hc = async () => ({}); export const keys = () => ({}); export const layout = () => ({}); export const machines = () => []; export const nextCommand = () => {}; export const notify = () => {}; export const openOverlay = () => {}; export const terminals = () => []; export const closeOverlay = () => {}; export const panes = () => []; export const props = () => ({}); export const readTextFile = async () => ''; export const writeTextFile = async () => {}; export const setShared = () => {}; export const settings = () => ({ zoom: 1 }); export const shared = () => null; export const spaces = () => [{ id: 'sp-1', active: true, tabs: [{ id: 'tab-fe', active: globalThis.__FE31__.hostActive() }] }]; export const theme = () => ({}); export const watchFolder = () => ({ cancel() {} }); export const window = () => ({ active: true, visible: true, width: 1280, height: 800, ui_zoom: 1 }); export const writeClipboard = () => {};" };
          if (u === "herdr-fe31:///preview.mjs") return { format: "module", shortCircuit: true, source: "export const format = () => 'html'; export const openBrowserMeta = (...a) => globalThis.__FE31__.openBrowserMeta(...a); export const revalidateRemoteHtml = (...a) => globalThis.__FE31__.revalidateRemoteHtml(...a); export const waitRemoteReval = (...a) => globalThis.__FE31__.waitRemoteReval(...a); export const discard = async () => {}; export const prune = () => {}; export const invalidateStamp = () => {}; export const invalidateRemoteCaches = () => {}; export const stamp = async () => null; export const markdownImageStamps = async () => []; export const readMedia = async () => null; export const readMarkdownImage = async () => null; export const readTextPreview = async () => null; export const readLargeText = async () => ''; export const openBrowser = async () => ''; export const removePage = async () => {};" };
          if (u === "herdr-fe31:///wv.mjs") return { format: "module", shortCircuit: true, source: "export const isNativeWebViewSupported = () => true; export const wvOpen = (...a) => globalThis.__FE31__.wvOpen(...a); export const wvSync = (...a) => globalThis.__FE31__.wvSync(...a); export const wvAction = (...a) => globalThis.__FE31__.wvAction(...a); export const wvHide = (...a) => globalThis.__FE31__.wvHide(...a); export const wvState = async () => null; export const wvClose = async () => {}; export const wvAnnotate = async () => {}; export const wvBackdrop = async () => null; export const wvSnapshot = async () => null; export const wvPreload = async () => {}; export const wvFind = async () => {};" };
          if (u === "herdr-fe31:///dv.mjs") return { format: "module", shortCircuit: true, source: "export const address = () => ''; export const cachedDocPreviewSync = () => null; export const cachedPageSync = () => null; export const cachedPreviewSync = () => null; export const columnName = () => 'A'; export const copyLocal = async () => ''; export const docPreviewEpoch = () => 1; export const extension = () => 'html'; export const invalidatePreviewCache = () => {}; export const invalidateStat = () => {}; export const loadPreview = async () => {}; export const loadXlsxSheet = async () => ({}); export const markDecodedPath = () => {}; export const pageOf = async () => null; export const pagesOf = () => []; export const pageText = async () => ''; export const prefetchPages = async () => []; export const previewKind = () => null; export const relAppPath = () => ''; export const revalidateRemote = async () => ({ changed: false }); export const shouldApplyExactUpgrade = () => true; export const thumbsOf = async () => [];" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const mod = await import(${JSON.stringify(feHref)});
      const fe = new mod.default();
      const docA = { n: 1, id: "doc-a", path: "/proj/a.html", on: "box", wvTabId: "tab-a", wvOpened: false, wvSourceMode: false, hibernated: false, workspaceKind: "native-html" };
      fe.docs = [docA]; fe.cur = { active: "doc-a" }; fe.sides = [fe.cur]; fe.doc = () => docA;
      fe.spaceId = "sp-1"; fe.tabId = "tab-fe";
      fe.resolveOwnTab = () => ({ isHostTabActive: hostActive, tabId: "tab-fe", spaceId: "sp-1" });
      fe.disposed = false; fe.wvSyncInFlight = false; fe.wvLastSig = ""; fe.wvLastTabId = null; fe.wvVisibleTabId = null;
      fe.wvLastViewport = { width: 1280, height: 800 };
      fe.wvExactBounds = { x: 0, y: 0, width: 800, height: 600 };
      const tasks = [];
      const cx = { notify() {}, sleep: () => Promise.resolve(), spawn(fn) { tasks.push(fn(cx)); } };
      // 1) Open visible
      fe.scheduleEmbeddedWebViewSync(cx);
      await Promise.all(tasks.splice(0));
      assert.equal(nativeVisible, true);
      // 2) Switch outer tab away -> hide
      hostActive = false;
      fe.scheduleEmbeddedWebViewSync(cx);
      await Promise.all(tasks.splice(0));
      assert.equal(nativeVisible, false);
      // 3) Switch back -> pause wvSync(true), then switch outer tab away AGAIN while wvSync(true) is in flight!
      hostActive = true;
      holdReactivateSync = true;
      fe.scheduleEmbeddedWebViewSync(cx);
      while (!releaseReactivateSync) await new Promise((r) => setTimeout(r, 5));
      hostActive = false;
      fe.scheduleEmbeddedWebViewSync(cx);
      assert.ok(fe.wvPendingSync && fe.wvPendingSync.visible === false, "2nd hide during in-flight reactivation MUST NOT be deduped against stale wvLastSig");
      releaseReactivateSync();
      await Promise.all(tasks.splice(0));
      assert.equal(nativeVisible, false, "WebView MUST end hidden once in-flight reactivation finishes");
      // 4) The same is asked again and again while a slow sync is under way: it is not sent again
      hostActive = true; holdReactivateSync = true; releaseReactivateSync = null;
      fe.scheduleEmbeddedWebViewSync(cx);
      while (!releaseReactivateSync) await new Promise((r) => setTimeout(r, 5));
      fe.scheduleEmbeddedWebViewSync(cx); fe.scheduleEmbeddedWebViewSync(cx);
      const once = globalThis.__FE31__.wvSync; let more = 0;
      globalThis.__FE31__.wvSync = (...a) => { more += 1; return once(...a); };
      releaseReactivateSync();
      await Promise.all(tasks.splice(0));
      assert.deepEqual([more, nativeVisible], [0, true]);
      // 5) A host that is not started any more is not asked for again, until the person does
      const { HOST_GAVE_UP } = await import(${JSON.stringify(new URL("../overlay/mods/file-editor/link-router.js", import.meta.url).href)});
      let asked = 0;
      globalThis.__FE31__.wvSync = globalThis.__FE31__.wvOpen = async () => { asked += 1; throw new Error(HOST_GAVE_UP); };
      docA.on = null; docA.wvOpened = false; fe.wvLastSig = "";
      for (let i = 0; i < 4; i++) { fe.scheduleEmbeddedWebViewSync(cx); await Promise.all(tasks.splice(0)); }
      assert.deepEqual([asked, docA.wvError], [1, HOST_GAVE_UP]);
      fe.scheduleEmbeddedWebViewSync(cx, true); await Promise.all(tasks.splice(0));
      assert.equal(asked, 2);
      console.log("CA31_FE_OK");
    `;
    const { stdout: feOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", feDriver], { timeout: 15000 });
    assert.ok(feOut.includes("CA31_FE_OK"));

    // 3. GitHub Enterprise Server token binding (GH_ENTERPRISE_TOKEN vs GH_TOKEN) & cross-host cache skip!
    const ghesEnv = buildForgeEnvPairs("github", { host: "ghes.example.test", token: "tok_ghes", proxy: "http://127.0.0.1:7897" });
    assert.ok(ghesEnv.includes("GH_HOST=ghes.example.test"));
    assert.ok(ghesEnv.includes("GH_ENTERPRISE_TOKEN=tok_ghes"), "GHES must inject GH_ENTERPRISE_TOKEN");
    assert.ok(!ghesEnv.includes("GH_TOKEN=tok_ghes"), "GHES must NOT leak enterprise token into GH_TOKEN");
    const drEnv = buildForgeEnvPairs("github", { host: "acme.ghe.com", token: "tok_dr" });
    assert.ok(drEnv.includes("GH_HOST=acme.ghe.com") && drEnv.includes("GH_TOKEN=tok_dr"));
    const pubEnv = buildForgeEnvPairs("github", { host: "github.com", token: "tok_pub" });
    assert.ok(pubEnv.includes("GH_TOKEN=tok_pub") && !pubEnv.some((x) => x.startsWith("GH_ENTERPRISE_TOKEN=")));

    const fcHref = new URL("../overlay/mods/git-panel/forge-cli.js", import.meta.url).href;
    const fcDriver = `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import { register } from "node:module";
      const appHome = process.argv[1];
      fs.mkdirSync(path.join(appHome, "data", "git-panel"), { recursive: true });
      fs.writeFileSync(path.join(appHome, "data", "git-panel", "forge-config.json"), JSON.stringify({
        github: { host: "ghes.example.test", token: "tok_ghes", proxy: "http://127.0.0.1:7897" },
      }));
      const seenEnvs = [];
      let cliAccount = "acct-A";
      globalThis.__FC31__ = {
        appHome,
        exec: async (cmd, args) => {
          // The account is in a file, not in the arguments.
          if (String(args?.[0]).endsWith("env-run.mjs")) {
            assert.ok(!args.some((a) => /tok_|glpat_/.test(a)), "no secret in the arguments");
            [cmd, args] = ["env", [...JSON.parse(fs.readFileSync(args[1], "utf8")).env, ...args.slice(2)]];
          }
          if ((args || []).some((a) => String(a).includes("command -v") || String(a).includes("which"))) {
            return { code: 0, stdout: "/opt/homebrew/bin/gh\\n", stderr: "" };
          }
          if (cmd === "env") seenEnvs.push(args.slice());
          if ((args || []).includes("user")) {
            return { code: 0, stdout: cliAccount + "\\n", stderr: "" };
          }
          if ((args || []).includes("list") || (args || []).includes("prs")) {
            return { code: 0, stdout: JSON.stringify([{ number: 7, title: "PR-" + cliAccount, state: "OPEN", url: "https://other.ghe.test/team/tool/pull/7" }]), stderr: "" };
          }
          return { code: 0, stdout: "[]", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-fc31:///herdr.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-fc31:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => globalThis.__FC31__.appHome; export const home = () => globalThis.__FC31__.appHome; export const exec = (c, a, o) => globalThis.__FC31__.exec(c, a, o); export const readTextFile = async (p) => (await import('node:fs')).readFileSync(p, 'utf8'); export const writeTextFile = async () => {}; export const hc = async () => ({}); export const panes = () => []; export const focused = () => null; export const spaces = () => []; export const notify = () => {};" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const { listItems } = await import(${JSON.stringify(fcHref)});
      // 3a. Matching GHES host injects GH_ENTERPRISE_TOKEN into env
      await listItems("github", { cwd: "/repo", on: null, repo: "ghes.example.test/team/tool", state: "open" });
      assert.ok(seenEnvs.some((a) => a.includes("GH_ENTERPRISE_TOKEN=tok_ghes") && a.includes("GH_HOST=ghes.example.test")), "GHES CLI invocation must bind GH_ENTERPRISE_TOKEN");
      // 3b. Cross-host repo (other.ghe.test != configured ghes.example.test) skips shared cache so CLI account switch is never stale!
      const rA = await listItems("github", { cwd: "/repo", on: null, repo: "other.ghe.test/team/tool", state: "open" });
      assert.equal(rA[0]?.title, "PR-acct-A");
      cliAccount = "acct-B";
      const rB = await listItems("github", { cwd: "/repo", on: null, repo: "other.ghe.test/team/tool", state: "open" });
      assert.equal(rB[0]?.title, "PR-acct-B", "cross-host ambient CLI query must never serve stale PR-acct-A from cache");
      console.log("CA31_FC_OK");
    `;
    const { stdout: fcOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", fcDriver, tmp], { timeout: 15000 });
    assert.ok(fcOut.includes("CA31_FC_OK"));
  } finally {
    fs.unlinkSync = origUnlinkSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA32 [R7-T112-CROSS-GHES-TOKEN-ISOLATION-AND-CLOCK-ROLLBACK-CHAIN]: cross-host CLI omits instance-A token/host & backward system clock preserves full parentGenId rollback chain", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca32-r7-"));
  try {
    // 1. Cross-GHES / cross-GitLab-instance runCli() MUST NOT inject configured instance A's token or host when querying instance B!
    const fcHref = new URL("../overlay/mods/git-panel/forge-cli.js", import.meta.url).href;
    const fcDriver = `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import { register } from "node:module";
      const appHome = process.argv[1];
      fs.mkdirSync(path.join(appHome, "data", "git-panel"), { recursive: true });
      fs.writeFileSync(path.join(appHome, "data", "git-panel", "forge-config.json"), JSON.stringify({
        github: { host: "ghes-a.example.test", token: "tok_A_secret", proxy: "http://127.0.0.1:7897" },
        gitlab: { host: "gitlab-a.example.test", token: "glpat_A_secret", proxy: "http://127.0.0.1:7897" },
      }));
      const calls = [];
      globalThis.__FC32__ = {
        appHome,
        exec: async (cmd, args) => {
          // The account is in a file, not in the arguments.
          if (String(args?.[0]).endsWith("env-run.mjs")) {
            assert.ok(!args.some((a) => /tok_|glpat_/.test(a)), "no secret in the arguments");
            [cmd, args] = ["env", [...JSON.parse(fs.readFileSync(args[1], "utf8")).env, ...args.slice(2)]];
          }
          if ((args || []).some((a) => String(a).includes("command -v") || String(a).includes("which"))) {
            const isGl = (args || []).some((a) => String(a).includes("glab"));
            return { code: 0, stdout: isGl ? "/opt/homebrew/bin/glab\\n" : "/opt/homebrew/bin/gh\\n", stderr: "" };
          }
          calls.push({ cmd, args: (args || []).slice() });
          if ((args || []).includes("diff")) return { code: 0, stdout: "DIFF_OK", stderr: "" };
          return { code: 0, stdout: "[]", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-fc32:///herdr.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-fc32:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => globalThis.__FC32__.appHome; export const home = () => globalThis.__FC32__.appHome; export const exec = (c, a, o) => globalThis.__FC32__.exec(c, a, o); export const readTextFile = async (p) => (await import('node:fs')).readFileSync(p, 'utf8'); export const writeTextFile = async () => {}; export const hc = async () => ({}); export const panes = () => []; export const focused = () => null; export const spaces = () => []; export const notify = () => {};" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const { listItems, readItemDiff } = await import(${JSON.stringify(fcHref)});

      // 1a. Same GHES instance A -> binds GH_HOST & GH_ENTERPRISE_TOKEN
      calls.length = 0;
      await listItems("github", { cwd: "/repo", on: null, repo: "ghes-a.example.test/team/tool", state: "open" });
      const callA = calls.find((c) => c.args.includes("list"));
      assert.ok(callA && callA.args.includes("GH_HOST=ghes-a.example.test") && callA.args.includes("GH_ENTERPRISE_TOKEN=tok_A_secret"));

      // 1b. Cross GHES instance B -> MUST strip instance A's GH_ENTERPRISE_TOKEN, GH_TOKEN & GH_HOST!
      calls.length = 0;
      await listItems("github", { cwd: "/repo", on: null, repo: "ghes-b.example.test/team/tool", state: "open" });
      const callB = calls.find((c) => c.args.includes("list"));
      assert.ok(callB, "must invoke gh pr list for instance B");
      assert.ok(!callB.args.some((a) => a.startsWith("GH_ENTERPRISE_TOKEN=") || a.startsWith("GH_TOKEN=") || a.startsWith("GH_HOST=")), "cross-GHES call MUST NOT leak instance A token/host");
      assert.ok(callB.args.includes("HTTPS_PROXY=http://127.0.0.1:7897"), "proxy setting preserved");

      // 1c. Cross GitLab instance B -> MUST strip instance A's GITLAB_TOKEN & GITLAB_HOST!
      calls.length = 0;
      await readItemDiff("gitlab", 12, { cwd: "/repo", on: null, repo: "gitlab-b.example.test/team/tool" });
      const glCallB = calls.find((c) => c.args.includes("diff"));
      assert.ok(glCallB);
      assert.ok(!glCallB.args.some((a) => a.startsWith("GITLAB_TOKEN=") || a.startsWith("GITLAB_HOST=")), "cross-GitLab call MUST NOT leak instance A token/host");
      console.log("CA32_FC_OK");
    `;
    const { stdout: fcOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", fcDriver, tmp], { timeout: 15000 });
    assert.ok(fcOut.includes("CA32_FC_OK"));

    // 2. System clock stepping backward between two default-ID installs MUST preserve full rollback chain via parentGenId!
    const ilHref = new URL("../scripts/install-lib.mjs", import.meta.url).href;
    const clkDriver = `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import { createGenerationSnapshot, commitInstallTx, rollbackLatestGeneration } from ${JSON.stringify(ilHref)};
      const tmp = process.argv[1];
      const ov = path.join(tmp, "ov-clk");
      fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
      fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// v1\\n");
      const tgt = path.join(tmp, "tgt-clk");
      fs.mkdirSync(tgt, { recursive: true });
      fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 1 }) + "\\n");

      const RealDate = Date;
      let fakeNow = Date.parse("2026-12-13T06:00:05.000Z");
      globalThis.Date = class extends RealDate {
        constructor(...a) { super(...(a.length ? a : [fakeNow])); }
        static now() { return fakeNow; }
      };
      try {
        // Install #1 at T+5s (zoom: 1 -> 2)
        const g1 = createGenerationSnapshot(tgt, ov, null, { beginInstallTx: true });
        fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 2 }) + "\\n");
        commitInstallTx(tgt, g1.id);

        // Clock steps BACKWARD by 1s to T+4s! Install #2 (zoom: 2 -> 3)
        fakeNow = RealDate.parse("2026-12-13T06:00:04.000Z");
        const g2 = createGenerationSnapshot(tgt, ov, null, { beginInstallTx: true });
        fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 3 }) + "\\n");
        commitInstallTx(tgt, g2.id);
        assert.ok(g2.id < g1.id, "simulated clock rollback produces lexicographically smaller genId");
        assert.equal(g2.manifest.parentGenId, g1.id);

        // Same-millisecond collision -> gets -1 suffix instead of clobbering g2!
        const g3 = createGenerationSnapshot(tgt, ov, null, { beginInstallTx: true });
        fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 4 }) + "\\n");
        commitInstallTx(tgt, g3.id);
        assert.notEqual(g3.id, g2.id);
        assert.equal(g3.manifest.parentGenId, g2.id);

        const gensRoot = path.join(tgt, "data", "herdr-recovery", "generations");
        const rb1 = rollbackLatestGeneration(tgt);
        assert.equal(rb1.ok, true);
        assert.equal(JSON.parse(fs.readFileSync(path.join(tgt, "settings.json"), "utf8")).zoom, 3);
        assert.equal(fs.readFileSync(path.join(gensRoot, "latest"), "utf8").trim(), g2.id);

        const rb2 = rollbackLatestGeneration(tgt);
        assert.equal(rb2.ok, true);
        assert.equal(JSON.parse(fs.readFileSync(path.join(tgt, "settings.json"), "utf8")).zoom, 2);
        assert.equal(fs.readFileSync(path.join(gensRoot, "latest"), "utf8").trim(), g1.id, "rollback under clock step-back MUST land on g1, NEVER clear latest");
        assert.equal(fs.existsSync(path.join(tgt, "data", "herdr-recovery", "baseline.json")), true, "baseline preserved while g1 exists");

        const rb3 = rollbackLatestGeneration(tgt);
        assert.equal(rb3.ok, true);
        assert.equal(JSON.parse(fs.readFileSync(path.join(tgt, "settings.json"), "utf8")).zoom, 1);
        assert.equal(rollbackLatestGeneration(tgt).ok, false);
        console.log("CA32_CLK_OK");
      } finally {
        globalThis.Date = RealDate;
      }
    `;
    const { stdout: clkOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", clkDriver, tmp], { timeout: 15000 });
    assert.ok(clkOut.includes("CA32_CLK_OK"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA33 [R8-T112-BODY-SPOOF-CLOCK-PRUNE-SEQ-AND-MIXEDCASE-GITHUB]: comment body --repo= never spoofs host, 11-install clock-jitter prune preserves monotonic seq rollback & GitHub.COM injects GH_TOKEN", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca33-r8-"));
  try {
    // 1. Mixed-case GitHub.COM host in buildForgeEnvPairs MUST emit GH_TOKEN (NOT GH_ENTERPRISE_TOKEN)!
    const mixedPub = buildForgeEnvPairs("github", { host: "GitHub.COM", token: "tok_pub", proxy: "http://127.0.0.1:7897" });
    assert.ok(mixedPub.includes("GH_TOKEN=tok_pub"), "GitHub.COM must emit GH_TOKEN");
    assert.ok(!mixedPub.some((x) => x.startsWith("GH_ENTERPRISE_TOKEN=")), "GitHub.COM must NOT emit GH_ENTERPRISE_TOKEN");
    assert.ok(!mixedPub.some((x) => x.startsWith("GH_HOST=")), "GitHub.COM must NOT emit GH_HOST");
    const schemePub = buildForgeEnvPairs("github", { host: "https://GitHub.COM/", token: "tok_pub" });
    assert.ok(schemePub.includes("GH_TOKEN=tok_pub") && !schemePub.some((x) => x.startsWith("GH_ENTERPRISE_TOKEN=")));
    const mixedEnt = buildForgeEnvPairs("github", { host: "GHES.Example.TEST", token: "tok_ent" });
    assert.ok(mixedEnt.includes("GH_HOST=ghes.example.test") && mixedEnt.includes("GH_ENTERPRISE_TOKEN=tok_ent"));

    // 2. Real forge-cli.js: commentItem() with body starting with `--repo=ghes-a...` targeting GHES B MUST NOT inject GHES A token,
    //    AND listItems() with host="GitHub.COM" + proxy MUST inject GH_TOKEN (never GH_ENTERPRISE_TOKEN)!
    const fcHref = new URL("../overlay/mods/git-panel/forge-cli.js", import.meta.url).href;
    const fcDriver = `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import { register } from "node:module";
      const appHome = process.argv[1];
      fs.mkdirSync(path.join(appHome, "data", "git-panel"), { recursive: true });
      const cfgFile = path.join(appHome, "data", "git-panel", "forge-config.json");
      fs.writeFileSync(cfgFile, JSON.stringify({
        github: { host: "ghes-a.example.test", token: "tok_A_secret", proxy: "http://127.0.0.1:7897" },
      }));
      const calls = [];
      globalThis.__FC33__ = {
        appHome,
        exec: async (cmd, args) => {
          // The account is in a file, not in the arguments.
          if (String(args?.[0]).endsWith("env-run.mjs")) {
            assert.ok(!args.some((a) => /tok_|glpat_/.test(a)), "no secret in the arguments");
            [cmd, args] = ["env", [...JSON.parse(fs.readFileSync(args[1], "utf8")).env, ...args.slice(2)]];
          }
          if ((args || []).some((a) => String(a).includes("command -v") || String(a).includes("which"))) {
            return { code: 0, stdout: "/opt/homebrew/bin/gh\\n", stderr: "" };
          }
          calls.push({ cmd, args: (args || []).slice() });
          if ((args || []).includes("comment")) return { code: 0, stdout: "COMMENT_OK", stderr: "" };
          return { code: 0, stdout: "[]", stderr: "" };
        },
      };
      const hookSrc = \`
        export async function resolve(s, c, next) {
          if (s === "herdr") return { url: "herdr-fc33:///herdr.mjs", shortCircuit: true };
          return next(s, c);
        }
        export async function load(u, c, next) {
          if (u === "herdr-fc33:///herdr.mjs") return { format: "module", shortCircuit: true, source: "export const appHome = () => globalThis.__FC33__.appHome; export const home = () => globalThis.__FC33__.appHome; export const exec = (c, a, o) => globalThis.__FC33__.exec(c, a, o); export const readTextFile = async (p) => (await import('node:fs')).readFileSync(p, 'utf8'); export const writeTextFile = async (p, c) => (await import('node:fs')).writeFileSync(p, c, 'utf8'); export const hc = async () => ({}); export const panes = () => []; export const focused = () => null; export const spaces = () => []; export const notify = () => {};" };
          return next(u, c);
        }
      \`;
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"));
      const { commentItem, listItems, saveForgeConfig } = await import(${JSON.stringify(fcHref)});

      // 2a. Spoofed comment body '--repo=ghes-a.example.test/team/tool' targeting GHES B
      calls.length = 0;
      await commentItem("github", 42, "--repo=ghes-a.example.test/team/tool\\nLGTM", { cwd: "/repo", on: null, repo: "ghes-b.example.test/team/tool" });
      const cCall = calls.find((c) => c.args.includes("comment"));
      assert.ok(cCall, "must invoke gh pr comment");
      assert.ok(cCall.args.includes("ghes-b.example.test/team/tool"));
      assert.ok(!cCall.args.some((a) => a.startsWith("GH_ENTERPRISE_TOKEN=") || a.startsWith("GH_TOKEN=") || a.startsWith("GH_HOST=")), "comment body --repo= must NEVER cause instance A token injection");

      // 2b. Mixed-case GitHub.COM in config -> binds GH_TOKEN, never GH_ENTERPRISE_TOKEN
      await saveForgeConfig({ github: { host: "GitHub.COM", token: "tok_pub", proxy: "http://127.0.0.1:7897" } });
      calls.length = 0;
      await listItems("github", { cwd: "/repo", on: null, repo: "org/repo", state: "open" });
      const lCall = calls.find((c) => c.args.includes("list"));
      assert.ok(lCall && lCall.args.includes("GH_TOKEN=tok_pub"), "GitHub.COM listItems must bind GH_TOKEN");
      assert.ok(!lCall.args.some((a) => a.startsWith("GH_ENTERPRISE_TOKEN=")));
      console.log("CA33_FC_OK");
    `;
    const { stdout: fcOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", fcDriver, tmp], { timeout: 15000 });
    assert.ok(fcOut.includes("CA33_FC_OK"));

    // 3. Exact 11-install clock-jitter test (0,300,400,500,600,700,800,1000,200,1,2000 ms):
    //    pruning MUST drop gen #2 (NOT #10!), and consecutive rollbacks MUST run strictly 11->10->9->8->7->6->5->4->3->1 (final zoom=0)!
    const ilHref = new URL("../scripts/install-lib.mjs", import.meta.url).href;
    const clkDriver = `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import { createGenerationSnapshot, commitInstallTx, rollbackLatestGeneration } from ${JSON.stringify(ilHref)};
      const tmp = process.argv[1];
      const ov = path.join(tmp, "ov-11");
      fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
      fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// v1\\n");
      const tgt = path.join(tmp, "tgt-11");
      fs.mkdirSync(tgt, { recursive: true });
      fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 0 }) + "\\n");

      const RealDate = Date;
      const baseTs = RealDate.parse("2026-12-13T06:00:00.000Z");
      const offsets = [0, 300, 400, 500, 600, 700, 800, 1000, 200, 1, 2000];
      let fakeNow = baseTs;
      globalThis.Date = class extends RealDate {
        constructor(...a) { super(...(a.length ? a : [fakeNow])); }
        static now() { return fakeNow; }
      };
      try {
        const idToNum = new Map();
        for (let i = 0; i < offsets.length; i++) {
          fakeNow = baseTs + offsets[i];
          const g = createGenerationSnapshot(tgt, ov, null, { beginInstallTx: true });
          idToNum.set(g.id, i + 1);
          assert.equal(g.manifest.seq, i + 1);
          fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: i + 1 }) + "\\n");
          commitInstallTx(tgt, g.id);
        }
        const rolledOrder = [];
        const zoomHistory = [];
        while (true) {
          const rb = rollbackLatestGeneration(tgt);
          if (!rb.ok) break;
          rolledOrder.push(idToNum.get(rb.genId));
          zoomHistory.push(JSON.parse(fs.readFileSync(path.join(tgt, "settings.json"), "utf8")).zoom);
        }
        assert.deepEqual(rolledOrder, [11, 10, 9, 8, 7, 6, 5, 4, 3, 1], "pruning under clock jitter must keep #10 and drop #2, rolling back strictly 11..3,1");
        assert.deepEqual(zoomHistory, [10, 9, 8, 7, 6, 5, 4, 3, 2, 0], "final zoom must stay 0 and NEVER jump back to 9");
        console.log("CA33_CLK_OK");
      } finally {
        globalThis.Date = RealDate;
      }
    `;
    const { stdout: clkOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", clkDriver, tmp], { timeout: 15000 });
    assert.ok(clkOut.includes("CA33_CLK_OK"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA34 [R9-T112-CORRUPT-MANIFEST-PRUNE-AND-PRESEQ-PARENT-TOPO-ORDER]: corrupt gen-10 never evicts valid gen-01 during prune & pre-seq parentGenId clock-rollback chain survives upgrade", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca34-r9-"));
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// v1\n");

    // 1. Corrupt gen-10 manifest `{` + commit gen-11 MUST keep valid gen-01..gen-09 & gen-11 and prune corrupt gen-10!
    const tgt1 = path.join(tmp, "tgt-corrupt");
    fs.mkdirSync(tgt1, { recursive: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    for (let i = 1; i <= 10; i++) {
      const id = `20261213-1500${String(i).padStart(2, "0")}`;
      createGenerationSnapshot(tgt1, ov, id, { beginInstallTx: true });
      fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: i }) + "\n");
      commitInstallTx(tgt1, id);
    }
    const gensRoot1 = path.join(tgt1, "data", "herdr-recovery", "generations");
    // Corrupt gen-10/manifest.json
    fs.writeFileSync(path.join(gensRoot1, "20261213-150010", "manifest.json"), "{");
    createGenerationSnapshot(tgt1, ov, "20261213-150011", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 11 }) + "\n");
    commitInstallTx(tgt1, "20261213-150011");

    assert.equal(fs.existsSync(path.join(gensRoot1, "20261213-150001")), true, "valid gen-01 MUST NOT be evicted by corrupt gen-10");
    assert.equal(fs.existsSync(path.join(gensRoot1, "20261213-150010")), false, "corrupt gen-10 pruned instead of valid gen-01");
    const rb11 = rollbackLatestGeneration(tgt1);
    assert.equal(rb11.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).zoom, 10);
    const rb09 = rollbackLatestGeneration(tgt1);
    assert.equal(rb09.ok, true, "second rollback after gen-11 must succeed cleanly on gen-09 (never hit corrupt gen-10)");
    assert.equal(rb09.genId, "20261213-150009");

    // 2. Two pre-`seq` generations (Round-7 format: parentGenId present, no `seq`) where gen-2 has earlier timestamp than gen-1,
    //    upgraded by gen-3 with `seq`: consecutive rollbacks MUST walk 4 -> 3 -> 2 -> 1 without losing gen-1!
    const tgt2 = path.join(tmp, "tgt-preseq");
    fs.mkdirSync(tgt2, { recursive: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    const g1Id = "2026-12-13T06-10-05-000Z";
    const g2Id = "2026-12-13T06-10-04-000Z"; // earlier timestamp than g1 (clock step-back)
    const g3Id = "2026-12-13T06-10-06-000Z";
    createGenerationSnapshot(tgt2, ov, g1Id, { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    commitInstallTx(tgt2, g1Id);
    createGenerationSnapshot(tgt2, ov, g2Id, { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
    commitInstallTx(tgt2, g2Id);
    // Strip `seq` from g1 and g2 to simulate pre-seq Round-7 manifests with `parentGenId` intact
    const gensRoot2 = path.join(tgt2, "data", "herdr-recovery", "generations");
    for (const id of [g1Id, g2Id]) {
      const p = path.join(gensRoot2, id, "manifest.json");
      const m = JSON.parse(fs.readFileSync(p, "utf8"));
      delete m.seq;
      fs.writeFileSync(p, JSON.stringify(m, null, 2) + "\n");
    }
    // Upgrade with current code creating gen-3 (`seq` present, parentGenId = g2Id)
    createGenerationSnapshot(tgt2, ov, g3Id, { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 4 }) + "\n");
    commitInstallTx(tgt2, g3Id);

    const zooms = [];
    const popped = [];
    while (true) {
      const rb = rollbackLatestGeneration(tgt2);
      if (!rb.ok) break;
      popped.push(rb.genId);
      zooms.push(JSON.parse(fs.readFileSync(path.join(tgt2, "settings.json"), "utf8")).zoom);
    }
    assert.deepEqual(popped, [g3Id, g2Id, g1Id], "topological parentGenId order must preserve pre-seq clock-rolled-back gen-1");
    assert.deepEqual(zooms, [3, 2, 1], "consecutive rollbacks must restore zoom 4 -> 3 -> 2 -> 1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA35 [R10-T112-LEGACY-BASELINE-PROTECT-AND-PRUNE-SPLICE]: pruneGenerations preserves baseline legacyGenDir even when its manifest is corrupt & splices parentGenId across pruned gaps", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca35-r10-"));
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// v1\n");

    // 1. Legacy gen-01 referenced by baseline.json `legacyGenDir` MUST NOT be pruned even if gen-01/manifest.json is corrupted to `{`!
    const tgt1 = path.join(tmp, "tgt-legacy-ref");
    fs.mkdirSync(tgt1, { recursive: true });
    const origSettings = JSON.stringify({ zoom: 0, keep: "orig" }) + "\n";
    fs.writeFileSync(path.join(tgt1, "settings.json"), origSettings);
    const gensRoot1 = path.join(tgt1, "data", "herdr-recovery", "generations");
    const legDir = path.join(gensRoot1, "20261213-160001");
    fs.mkdirSync(path.join(legDir, "files"), { recursive: true });
    fs.writeFileSync(path.join(legDir, "files", "settings.json"), origSettings);
    const legHash = crypto.createHash("sha256").update(origSettings).digest("hex");
    fs.writeFileSync(path.join(legDir, "manifest.json"), JSON.stringify({
      version: 1,
      id: "20261213-160001",
      createdAt: "2026-12-13T06:00:01.000Z",
      targetDir: tgt1,
      preExisting: [{ rel: "settings.json", type: "file", sha256: legHash, size: Buffer.byteLength(origSettings), mode: 0o644 }],
      absentBefore: ["keys.json", "layout.json"],
      overlayMods: ["demo"],
      trackedMods: ["demo"],
      preExistingMods: [],
      absentModsBefore: ["demo"],
    }, null, 2));
    fs.writeFileSync(path.join(gensRoot1, "latest"), "20261213-160001\n");
    // Upgrade gens 2..10 -> migrates baseline.json referencing legacyGenDir = legDir
    for (let i = 2; i <= 10; i++) {
      const id = `20261213-1600${String(i).padStart(2, "0")}`;
      createGenerationSnapshot(tgt1, ov, id, { beginInstallTx: true });
      fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: i }) + "\n");
      commitInstallTx(tgt1, id);
    }
    const baseData = JSON.parse(fs.readFileSync(path.join(tgt1, "data", "herdr-recovery", "baseline.json"), "utf8"));
    assert.equal(baseData.paths["settings.json"]?.legacyGenDir, legDir);
    // Corrupt gen-01/manifest.json ONLY, then commit gen-11 (triggers pruneGenerations)
    fs.writeFileSync(path.join(legDir, "manifest.json"), "{");
    createGenerationSnapshot(tgt1, ov, "20261213-160011", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 11 }) + "\n");
    commitInstallTx(tgt1, "20261213-160011");
    assert.equal(fs.existsSync(legDir), true, "legacyGenDir referenced by baseline.json MUST NOT be pruned");
    const un = uninstallWorkbench(tgt1, ov);
    assert.equal(un.ok, true, `uninstallWorkbench must succeed using preserved legacyGenDir: ${un.error || ""}`);
    assert.equal(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8"), origSettings);

    // 2. 10 pre-`seq` generations (with parentGenId) where gen-3..10 have timestamps EARLIER than gen-1,
    //    upgraded by gen-11 -> pruning drops gen-2 and splices gen-3.parentGenId = gen-1 so rollbacks run 11..3, 1!
    const tgt2 = path.join(tmp, "tgt-splice");
    fs.mkdirSync(tgt2, { recursive: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const ids = [
      "2026-12-13T06-20-10-000Z", // #1
      "2026-12-13T06-20-11-000Z", // #2 (will be pruned)
      "2026-12-13T06-20-01-000Z", // #3 (clock rolled back BEFORE #1!)
      "2026-12-13T06-20-02-000Z", // #4
      "2026-12-13T06-20-03-000Z", // #5
      "2026-12-13T06-20-04-000Z", // #6
      "2026-12-13T06-20-05-000Z", // #7
      "2026-12-13T06-20-06-000Z", // #8
      "2026-12-13T06-20-07-000Z", // #9
      "2026-12-13T06-20-08-000Z", // #10
    ];
    const idToNum = new Map();
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      idToNum.set(id, i + 1);
      createGenerationSnapshot(tgt2, ov, id, { beginInstallTx: true });
      fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: i + 1 }) + "\n");
      commitInstallTx(tgt2, id);
    }
    const gensRoot2 = path.join(tgt2, "data", "herdr-recovery", "generations");
    // Strip `seq` from #1..#10 to simulate pre-seq Round-7 manifests with `parentGenId` chain
    for (const id of ids) {
      const p = path.join(gensRoot2, id, "manifest.json");
      const m = JSON.parse(fs.readFileSync(p, "utf8"));
      delete m.seq;
      fs.writeFileSync(p, JSON.stringify(m, null, 2) + "\n");
    }
    // Upgrade with gen-11 -> prunes #2 and splices #3.parentGenId = #1!
    const g11 = "2026-12-13T06-20-12-000Z";
    idToNum.set(g11, 11);
    createGenerationSnapshot(tgt2, ov, g11, { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 11 }) + "\n");
    commitInstallTx(tgt2, g11);
    assert.equal(fs.existsSync(path.join(gensRoot2, ids[1])), false, "#2 pruned");
    assert.equal(JSON.parse(fs.readFileSync(path.join(gensRoot2, ids[2], "manifest.json"), "utf8")).parentGenId, ids[0], "#3 parentGenId spliced directly to #1");

    const rolled = [];
    while (true) {
      const rb = rollbackLatestGeneration(tgt2);
      if (!rb.ok) break;
      rolled.push(idToNum.get(rb.genId));
    }
    assert.deepEqual(rolled, [11, 10, 9, 8, 7, 6, 5, 4, 3, 1], "spliced pre-seq chain must walk 11..3, 1 cleanly without losing #1");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2, "settings.json"), "utf8")).zoom, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA36 [R11-T112-PRUNE-SINGLE-PASS-EIO-AND-BASELINE-KEEP-ON-CORRUPT-LEGACY]: pruneGenerations single-pass EIO never severs parentGenId & rolling back gen-02 with corrupt gen-01 preserves baseline for uninstall", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca36-r11-"));
  const origReadFileSync = fs.readFileSync;
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// v1\n");

    // 1. Single-pass fail-closed pruneGenerations: injecting EIO on gen-02 manifest during prune MUST abort pruning cleanly
    //    (never rewrite gen-03 parentGenId to null or delete gen-02), preserving full 11..1 rollback chain!
    const tgt1 = path.join(tmp, "tgt-prune-eio");
    fs.mkdirSync(tgt1, { recursive: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const ids = [
      "2026-12-13T06-30-10-000Z", // #1
      "2026-12-13T06-30-11-000Z", // #2
      "2026-12-13T06-30-01-000Z", // #3 (clock rolled back before #1)
      "2026-12-13T06-30-02-000Z",
      "2026-12-13T06-30-03-000Z",
      "2026-12-13T06-30-04-000Z",
      "2026-12-13T06-30-05-000Z",
      "2026-12-13T06-30-06-000Z",
      "2026-12-13T06-30-07-000Z",
      "2026-12-13T06-30-08-000Z",
    ];
    for (let i = 0; i < ids.length; i++) {
      createGenerationSnapshot(tgt1, ov, ids[i], { beginInstallTx: true });
      fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: i + 1 }) + "\n");
      commitInstallTx(tgt1, ids[i]);
    }
    const gensRoot1 = path.join(tgt1, "data", "herdr-recovery", "generations");
    for (const id of ids) {
      const p = path.join(gensRoot1, id, "manifest.json");
      const m = JSON.parse(fs.readFileSync(p, "utf8"));
      delete m.seq;
      fs.writeFileSync(p, JSON.stringify(m, null, 2) + "\n");
    }
    const g11 = "2026-12-13T06-30-12-000Z";
    createGenerationSnapshot(tgt1, ov, g11, { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 11 }) + "\n");
    const g2MfPath = path.join(gensRoot1, ids[1], "manifest.json");
    let eioHit = false;
    fs.readFileSync = (p, ...rest) => {
      if (!eioHit && String(p) === g2MfPath) {
        eioHit = true;
        throw Object.assign(new Error("EIO g2 manifest"), { code: "EIO" });
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    try {
      commitInstallTx(tgt1, g11);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.equal(eioHit, true, "EIO fault must have fired during prune");
    assert.equal(fs.existsSync(path.join(gensRoot1, ids[1])), true, "EIO during prune must keep #2 intact");
    assert.equal(JSON.parse(fs.readFileSync(path.join(gensRoot1, ids[2], "manifest.json"), "utf8")).parentGenId, ids[1], "#3 parentGenId MUST NOT be overwritten to null on EIO");
    let steps = 0;
    while (rollbackLatestGeneration(tgt1).ok) steps++;
    assert.equal(steps, 11, "all 11 generations must roll back cleanly after EIO-aborted prune");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).zoom, 0);

    // 2. Legacy gen-01 + upgraded gen-02, corrupt gen-01/manifest.json, roll back gen-02 -> baseline.json MUST stay intact so uninstall succeeds!
    const tgt2 = path.join(tmp, "tgt-keep-base");
    fs.mkdirSync(tgt2, { recursive: true });
    const origSettings = JSON.stringify({ zoom: 0, keep: "pre-v1" }) + "\n";
    fs.writeFileSync(path.join(tgt2, "settings.json"), origSettings);
    const gensRoot2 = path.join(tgt2, "data", "herdr-recovery", "generations");
    const legDir = path.join(gensRoot2, "20261213-170001");
    fs.mkdirSync(path.join(legDir, "files"), { recursive: true });
    fs.writeFileSync(path.join(legDir, "files", "settings.json"), origSettings);
    const legHash = crypto.createHash("sha256").update(origSettings).digest("hex");
    fs.writeFileSync(path.join(legDir, "manifest.json"), JSON.stringify({
      version: 1,
      id: "20261213-170001",
      createdAt: "2026-12-13T06:00:01.000Z",
      targetDir: tgt2,
      preExisting: [{ rel: "settings.json", type: "file", sha256: legHash, size: Buffer.byteLength(origSettings), mode: 0o644 }],
      absentBefore: ["keys.json", "layout.json"],
      overlayMods: ["demo"],
      trackedMods: ["demo"],
      preExistingMods: [],
      absentModsBefore: ["demo"],
    }, null, 2));
    fs.writeFileSync(path.join(gensRoot2, "latest"), "20261213-170001\n");
    // Simulate state after gen-01 applied (`zoom: 1`), then upgrade with gen-02 (`zoom: 2`)
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    createGenerationSnapshot(tgt2, ov, "20261213-170002", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    commitInstallTx(tgt2, "20261213-170002");
    // Corrupt gen-01/manifest.json only, then roll back gen-02
    fs.writeFileSync(path.join(legDir, "manifest.json"), "{");
    const rb2 = rollbackLatestGeneration(tgt2);
    assert.equal(rb2.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2, "settings.json"), "utf8")).zoom, 1);
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "baseline.json")), true, "baseline.json MUST remain when corrupt legacy gen-01 still exists on disk");
    const un = uninstallWorkbench(tgt2, ov);
    assert.equal(un.ok, true, `uninstallWorkbench must succeed via preserved baseline.json: ${un.error || ""}`);
    assert.equal(fs.readFileSync(path.join(tgt2, "settings.json"), "utf8"), origSettings);
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA37 [R12-T112-DELETED-LEGACY-MANIFEST-KEEP-BASELINE]: rolling back gen-02 when legacy gen-01/manifest.json is deleted still preserves baseline.json so uninstall restores pre-v1 files", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca37-r12-"));
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// v1\n");
    const tgt = path.join(tmp, "tgt-del-mf");
    fs.mkdirSync(tgt, { recursive: true });
    const origSettings = JSON.stringify({ zoom: 0, keep: "pre-v1" }) + "\n";
    fs.writeFileSync(path.join(tgt, "settings.json"), origSettings);
    const gensRoot = path.join(tgt, "data", "herdr-recovery", "generations");
    const legDir = path.join(gensRoot, "20261213-180001");
    fs.mkdirSync(path.join(legDir, "files"), { recursive: true });
    fs.writeFileSync(path.join(legDir, "files", "settings.json"), origSettings);
    const legHash = crypto.createHash("sha256").update(origSettings).digest("hex");
    fs.writeFileSync(path.join(legDir, "manifest.json"), JSON.stringify({
      version: 1,
      id: "20261213-180001",
      createdAt: "2026-12-13T06:00:01.000Z",
      targetDir: tgt,
      preExisting: [{ rel: "settings.json", type: "file", sha256: legHash, size: Buffer.byteLength(origSettings), mode: 0o644 }],
      absentBefore: ["keys.json", "layout.json"],
      overlayMods: ["demo"],
      trackedMods: ["demo"],
      preExistingMods: [],
      absentModsBefore: ["demo"],
    }, null, 2));
    fs.writeFileSync(path.join(gensRoot, "latest"), "20261213-180001\n");
    fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    createGenerationSnapshot(tgt, ov, "20261213-180002", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    commitInstallTx(tgt, "20261213-180002");

    // Delete gen-01/manifest.json completely (leaving gen-01/files/settings.json and baseline.json)
    fs.unlinkSync(path.join(legDir, "manifest.json"));
    const rb = rollbackLatestGeneration(tgt);
    assert.equal(rb.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt, "settings.json"), "utf8")).zoom, 1);
    assert.equal(fs.existsSync(path.join(tgt, "data", "herdr-recovery", "baseline.json")), true, "baseline.json MUST remain when legacy gen-01 dir still exists on disk without manifest.json");
    const un = uninstallWorkbench(tgt, ov);
    assert.equal(un.ok, true);
    assert.notEqual(un.alreadyUninstalled, true, "uninstall must NOT report alreadyUninstalled when baseline.json is preserved");
    assert.equal(fs.readFileSync(path.join(tgt, "settings.json"), "utf8"), origSettings, "uninstall must restore original zoom:0 settings");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA38 [R13-T112-EMPTY-UNCOMMITTED-DIR-NEVER-STALES-BASELINE]: EIO on .pending cleans genDir AND stray pre-.pending empty dir never retains stale baseline after rollback", { skip: process.platform === "win32" && "POSIX SIGKILL/EIO test" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca38-r13-"));
  const origWriteFileSync = fs.writeFileSync;
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// v1\n");

    // 1. EIO writing `.pending` on gen-02 cleans up empty gen-02; rolling back gen-01 clears baseline.json so later edit + reinstall + uninstall restores zoom:2!
    const tgt1 = path.join(tmp, "tgt-pending-eio");
    fs.mkdirSync(tgt1, { recursive: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    createGenerationSnapshot(tgt1, ov, "20261213-190001", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    commitInstallTx(tgt1, "20261213-190001");

    const gensRoot1 = path.join(tgt1, "data", "herdr-recovery", "generations");
    const g2Dir = path.join(gensRoot1, "20261213-190002");
    fs.writeFileSync = (p, ...rest) => {
      if (String(p).includes("/.staging-") && String(p).includes(".pending")) {
        throw Object.assign(new Error("EIO pending write"), { code: "EIO" });
      }
      return origWriteFileSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => createGenerationSnapshot(tgt1, ov, "20261213-190002", { beginInstallTx: true }), /EIO/);
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
    assert.equal(fs.existsSync(g2Dir), false, "failed .pending write must remove empty genDir");

    // 2. Even if a SIGKILL left a stray empty dir in gensRoot before `.pending`, rolling back gen-01 MUST still clear baseline.json!
    fs.mkdirSync(path.join(gensRoot1, "20261213-190099-empty-sigkill"), { recursive: true });
    const rb1 = rollbackLatestGeneration(tgt1);
    assert.equal(rb1.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).zoom, 0);
    assert.equal(fs.existsSync(path.join(tgt1, "data", "herdr-recovery", "baseline.json")), false, "stray empty dir must NEVER retain stale baseline.json");

    // User changes zoom to 2, installs gen-03, then uninstalls -> MUST restore zoom:2 (NOT stale zoom:0)!
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    createGenerationSnapshot(tgt1, ov, "20261213-190003", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
    commitInstallTx(tgt1, "20261213-190003");
    const un = uninstallWorkbench(tgt1, ov);
    assert.equal(un.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).zoom, 2, "reinstall + uninstall after rollback must restore zoom:2, never stale zoom:0");
  } finally {
    fs.writeFileSync = origWriteFileSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA39 [R14-T112-DUP-EXPLICIT-GENID-AND-FIRST-INSTALL-BASELINE-CLEANUP]: duplicate explicit genId rejected without touching existing backup & first-install .pending EIO removes newly created baseline.json", { skip: process.platform === "win32" && "POSIX SIGKILL/EIO test" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca39-r14-"));
  const origWriteFileSync = fs.writeFileSync;
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// v1\n");

    // 1. Duplicate explicit genId MUST be rejected BEFORE touching existing committed gen-01 (even if .pending would EIO)!
    const tgt1 = path.join(tmp, "tgt-dup-id");
    fs.mkdirSync(tgt1, { recursive: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    createGenerationSnapshot(tgt1, ov, "gen-01", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    commitInstallTx(tgt1, "gen-01");
    fs.writeFileSync = (p, ...rest) => {
      if (String(p).includes("/.staging-") && String(p).includes(".pending")) throw Object.assign(new Error("EIO dup pending"), { code: "EIO" });
      return origWriteFileSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => createGenerationSnapshot(tgt1, ov, "gen-01", { beginInstallTx: true }), /already exists/i);
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
    const rb1 = rollbackLatestGeneration(tgt1);
    assert.equal(rb1.ok, true, "existing committed gen-01 must remain intact and rollbackable");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).zoom, 0);

    // 2. First-ever install hitting EIO on `.pending` MUST remove newly created baseline.json so later edit + install + uninstall restores zoom:2!
    const tgt2 = path.join(tmp, "tgt-first-eio");
    fs.mkdirSync(tgt2, { recursive: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    fs.writeFileSync = (p, ...rest) => {
      if (String(p).includes("/.staging-") && String(p).includes(".pending")) throw Object.assign(new Error("EIO first pending"), { code: "EIO" });
      return origWriteFileSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => createGenerationSnapshot(tgt2, ov, "gen-first", { beginInstallTx: true }), /EIO/);
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "baseline.json")), false, "failed first install must remove newly created baseline.json");
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "generations", "gen-first")), false);
    // User edits settings to zoom:2, installs gen-second (zoom:3), then uninstalls -> MUST restore zoom:2!
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    createGenerationSnapshot(tgt2, ov, "gen-second", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
    commitInstallTx(tgt2, "gen-second");
    const un2 = uninstallWorkbench(tgt2, ov);
    assert.equal(un2.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2, "settings.json"), "utf8")).zoom, 2, "uninstall after clean retry must restore zoom:2, never stale zoom:0");
  } finally {
    fs.writeFileSync = origWriteFileSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA40 [R15-T112-FAILED-UPGRADE-BASELINE-MKDIR-EIO-AND-RESERVED-LATEST-GENID]: failed/aborted upgrade never pollutes baseline with new mod, mkdir(genDir) EIO leaves no baseline & explicit genId 'latest' rejected", { skip: process.platform === "win32" && "POSIX SIGKILL/EIO test" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca40-r15-"));
  const origWriteFileSync = fs.writeFileSync;
  const origMkdirSync = fs.mkdirSync;
  try {
    // 1. Failed upgrade (new mod `mods/new-demo` + EIO on `.pending`, AND post-snapshot aborted upgrade recovered via recoverInterruptedTx)
    //    MUST NOT leave `mods/new-demo: { existed: false }` in baseline.json so later user-created files survive uninstall!
    const ovOld = path.join(tmp, "ov-old");
    fs.mkdirSync(path.join(ovOld, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ovOld, "mods", "demo", "main.js"), "// old\n");
    const ovNew = path.join(tmp, "ov-new");
    fs.mkdirSync(path.join(ovNew, "mods", "demo"), { recursive: true });
    fs.mkdirSync(path.join(ovNew, "mods", "new-demo"), { recursive: true });
    fs.writeFileSync(path.join(ovNew, "mods", "demo", "main.js"), "// new\n");
    fs.writeFileSync(path.join(ovNew, "mods", "new-demo", "main.js"), "// new-demo\n");

    const tgt1 = path.join(tmp, "tgt-upg-fail");
    fs.mkdirSync(tgt1, { recursive: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    createGenerationSnapshot(tgt1, ovOld, "gen-old-1", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    commitInstallTx(tgt1, "gen-old-1");

    // 1a. Upgrade snapshot fails during `.pending` write -> baseline.json MUST NOT contain `mods/new-demo`!
    fs.writeFileSync = (p, ...rest) => {
      if (String(p).includes("/.staging-") && String(p).includes(".pending")) throw Object.assign(new Error("EIO upg pending"), { code: "EIO" });
      return origWriteFileSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => createGenerationSnapshot(tgt1, ovNew, "gen-upg-fail", { beginInstallTx: true }), /EIO/);
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
    const baseAfterFail = JSON.parse(fs.readFileSync(path.join(tgt1, "data", "herdr-recovery", "baseline.json"), "utf8"));
    assert.equal(Object.hasOwn(baseAfterFail.paths, "mods/new-demo"), false, "failed upgrade must NOT add mods/new-demo to baseline.json");

    // 1b. Post-snapshot aborted upgrade (recovered via recoverInterruptedTx) also reverts `mods/new-demo` from baseline.json!
    createGenerationSnapshot(tgt1, ovNew, "gen-upg-abort", { beginInstallTx: true });
    const recAbort = recoverInterruptedTx(tgt1);
    assert.equal(recAbort.recovered, true);
    const baseAfterAbort = JSON.parse(fs.readFileSync(path.join(tgt1, "data", "herdr-recovery", "baseline.json"), "utf8"));
    assert.equal(Object.hasOwn(baseAfterAbort.paths, "mods/new-demo"), false, "aborted upgrade recovery must revert mods/new-demo from baseline.json");

    // User creates `mods/new-demo/user-created.txt` and uninstalls with old overlay -> user file MUST survive!
    const userFile = path.join(tgt1, "mods", "new-demo", "user-created.txt");
    fs.mkdirSync(path.dirname(userFile), { recursive: true });
    fs.writeFileSync(userFile, "keep-me\n");
    const un1 = uninstallWorkbench(tgt1, ovOld);
    assert.equal(un1.ok, true);
    assert.equal(fs.existsSync(userFile), true, "user-created file in mods/new-demo must survive uninstall after failed/aborted upgrade");
    assert.equal(fs.readFileSync(userFile, "utf8"), "keep-me\n");

    // 2. First-ever install hitting EIO on mkdir(genDir) MUST NOT leave baseline.json behind!
    const tgt2 = path.join(tmp, "tgt-mkdir-eio");
    fs.mkdirSync(tgt2, { recursive: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    fs.mkdirSync = (p, ...rest) => {
      if (String(p).includes("/.staging-")) throw Object.assign(new Error("EIO mkdir genDir"), { code: "EIO" });
      return origMkdirSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => createGenerationSnapshot(tgt2, ovOld, "gen-mkdir-fail", { beginInstallTx: true }), /EIO/);
    } finally {
      fs.mkdirSync = origMkdirSync;
    }
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "baseline.json")), false, "mkdir(genDir) EIO must leave zero baseline.json");
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    createGenerationSnapshot(tgt2, ovOld, "gen-retry", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
    commitInstallTx(tgt2, "gen-retry");
    const un2 = uninstallWorkbench(tgt2, ovOld);
    assert.equal(un2.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2, "settings.json"), "utf8")).zoom, 2);

    // 3. Explicit genId === "latest" MUST be rejected up-front so it never creates generations/latest as a directory!
    const tgt3 = path.join(tmp, "tgt-reserved-latest");
    fs.mkdirSync(tgt3, { recursive: true });
    fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    assert.throws(() => createGenerationSnapshot(tgt3, ovOld, "latest", { beginInstallTx: true }), /Invalid generation ID/i);
    assert.equal(fs.existsSync(path.join(tgt3, "data", "herdr-recovery", "generations", "latest")), false);
    // Normal retry succeeds cleanly!
    createGenerationSnapshot(tgt3, ovOld, "gen-ok", { beginInstallTx: true });
    commitInstallTx(tgt3, "gen-ok");
    assert.equal(fs.readFileSync(path.join(tgt3, "data", "herdr-recovery", "generations", "latest"), "utf8").trim(), "gen-ok");
  } finally {
    fs.writeFileSync = origWriteFileSync;
    fs.mkdirSync = origMkdirSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA41 [R16-T112-LEGACY-UPGRADE-ABORT-TX-UNLINK-EIO-NONTX-SIGKILL-AND-CASE-SPACE-GENID]: legacy upgrade abort preserves user files, tx unlink EIO preserves genDir, non-tx SIGKILL clears orphaned baseline & LATEST/trailing-space genId rejected", { skip: process.platform === "win32" && "POSIX SIGKILL/EIO test" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca41-r16-"));
  const origWriteFileSync = fs.writeFileSync;
  const origUnlinkSync = fs.unlinkSync;
  try {
    const ovOld = path.join(tmp, "ov-old");
    fs.mkdirSync(path.join(ovOld, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ovOld, "mods", "demo", "main.js"), "// old\n");
    const ovNew = path.join(tmp, "ov-new");
    fs.mkdirSync(path.join(ovNew, "mods", "demo"), { recursive: true });
    fs.mkdirSync(path.join(ovNew, "mods", "new-demo"), { recursive: true });
    fs.writeFileSync(path.join(ovNew, "mods", "demo", "main.js"), "// new\n");
    fs.writeFileSync(path.join(ovNew, "mods", "new-demo", "main.js"), "// new-demo\n");

    // 1. Legacy target (has gen-01, NO baseline.json) upgrades with ovNew adding `mods/new-demo`, aborts & recovers:
    //    `mods/new-demo` MUST be stripped from baseline.json so later user-created files survive uninstall!
    const tgt1 = path.join(tmp, "tgt-leg-upg-abort");
    fs.mkdirSync(tgt1, { recursive: true });
    const origSettings = JSON.stringify({ zoom: 0 }) + "\n";
    fs.writeFileSync(path.join(tgt1, "settings.json"), origSettings);
    const gensRoot1 = path.join(tgt1, "data", "herdr-recovery", "generations");
    const legDir1 = path.join(gensRoot1, "20261213-200001");
    fs.mkdirSync(path.join(legDir1, "files"), { recursive: true });
    fs.writeFileSync(path.join(legDir1, "files", "settings.json"), origSettings);
    const legHash = crypto.createHash("sha256").update(origSettings).digest("hex");
    fs.writeFileSync(path.join(legDir1, "manifest.json"), JSON.stringify({
      version: 1,
      id: "20261213-200001",
      createdAt: "2026-12-13T06:00:01.000Z",
      targetDir: tgt1,
      preExisting: [{ rel: "settings.json", type: "file", sha256: legHash, size: Buffer.byteLength(origSettings), mode: 0o644 }],
      absentBefore: ["keys.json", "layout.json"],
      overlayMods: ["demo"],
      trackedMods: ["demo"],
      preExistingMods: [],
      absentModsBefore: ["demo"],
    }, null, 2));
    fs.writeFileSync(path.join(gensRoot1, "latest"), "20261213-200001\n");
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");

    createGenerationSnapshot(tgt1, ovNew, "20261213-200002", { beginInstallTx: true });
    const rec1 = recoverInterruptedTx(tgt1);
    assert.equal(rec1.recovered, true);
    const base1 = JSON.parse(fs.readFileSync(path.join(tgt1, "data", "herdr-recovery", "baseline.json"), "utf8"));
    assert.equal(Object.hasOwn(base1.paths, "mods/new-demo"), false, "aborted legacy upgrade must remove newly added mods/new-demo from baseline.json");
    const userFile1 = path.join(tgt1, "mods", "new-demo", "user-created.txt");
    fs.mkdirSync(path.dirname(userFile1), { recursive: true });
    fs.writeFileSync(userFile1, "user-owned\n");
    const un1 = uninstallWorkbench(tgt1, ovOld);
    assert.equal(un1.ok, true);
    assert.equal(fs.existsSync(userFile1), true, "user-created file in mods/new-demo must survive uninstall");

    // 2. EIO on baseline.json write + EIO on unlink(tx.json) MUST KEEP genDir intact so subsequent recovery succeeds!
    const tgt2 = path.join(tmp, "tgt-tx-unlink-eio");
    fs.mkdirSync(tgt2, { recursive: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const txPath2 = path.join(tgt2, "data", "herdr-recovery", "tx.json");
    fs.writeFileSync = (p, ...rest) => {
      if (String(p).includes("baseline.json")) throw Object.assign(new Error("EIO baseline tmp"), { code: "EIO" });
      return origWriteFileSync.call(fs, p, ...rest);
    };
    fs.unlinkSync = (p, ...rest) => {
      if (String(p) === txPath2) throw Object.assign(new Error("EIO unlink tx"), { code: "EIO" });
      return origUnlinkSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => createGenerationSnapshot(tgt2, ovOld, "gen-failed", { beginInstallTx: true }), /EIO/);
    } finally {
      fs.writeFileSync = origWriteFileSync;
      fs.unlinkSync = origUnlinkSync;
    }
    assert.equal(fs.existsSync(txPath2), true, "tx.json remains on unlink EIO");
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "generations", "gen-failed", "manifest.json")), true, "genDir MUST remain intact whenever tx.json remains on disk");
    const rec2 = recoverInterruptedTx(tgt2);
    assert.equal(rec2.recovered, true, "subsequent recovery must succeed cleanly once EIO clears");
    createGenerationSnapshot(tgt2, ovOld, "gen-next", { beginInstallTx: true });
    commitInstallTx(tgt2, "gen-next");

    // 3. Non-tx first-install SIGKILL right after baseline.json rename (before `latest`) -> next run cleans orphaned baseline.json!
    const tgt3 = path.join(tmp, "tgt-nontx-sigkill");
    fs.mkdirSync(tgt3, { recursive: true });
    fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const base3 = path.join(tgt3, "data", "herdr-recovery", "baseline.json");
    const kill3 = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(d) === ${JSON.stringify(base3)}) process.exit(137); };
      createGenerationSnapshot(${JSON.stringify(tgt3)}, ${JSON.stringify(ovOld)}, "gen-nontx-1");
    `;
    const r3 = spawnSync(process.execPath, ["--input-type=module", "-e", kill3], { encoding: "utf8" });
    assert.equal(r3.status, 137);
    // User edits zoom to 2 BEFORE recovery runs, then installs & commits zoom:3, then uninstalls -> MUST restore zoom:2 (NOT stale zoom:0)!
    fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    createGenerationSnapshot(tgt3, ovOld, "gen-nontx-2", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
    commitInstallTx(tgt3, "gen-nontx-2");
    const un3 = uninstallWorkbench(tgt3, ovOld);
    assert.equal(un3.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt3, "settings.json"), "utf8")).zoom, 2, "orphaned non-tx baseline must be cleared so uninstall restores zoom:2");

    // 4. Case-insensitive reserved IDs (`LATEST`, `OBJECTS`) and leading/trailing whitespace IDs MUST be rejected!
    const tgt4 = path.join(tmp, "tgt-bad-ids");
    fs.mkdirSync(tgt4, { recursive: true });
    fs.writeFileSync(path.join(tgt4, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    for (const badId of ["LATEST", "Latest", "OBJECTS", "Objects", "gen-regular ", " gen-regular", "   "]) {
      assert.throws(() => createGenerationSnapshot(tgt4, ovOld, badId, { beginInstallTx: true }), /Invalid generation ID/i, `must reject ${JSON.stringify(badId)}`);
    }
    createGenerationSnapshot(tgt4, ovOld, "gen-regular", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt4, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    commitInstallTx(tgt4, "gen-regular");
    assert.throws(() => createGenerationSnapshot(tgt4, ovOld, "gen-regular ", { beginInstallTx: true }), /Invalid generation ID/i);
  } finally {
    fs.writeFileSync = origWriteFileSync;
    fs.unlinkSync = origUnlinkSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA42 (Round-16 unified WAL): non-tx upgrade SIGKILL after baseline, first-install SIGKILL after latest, transient EIO during baseline cleanup, and committed-install roll-forward preserve all invariants", { skip: process.platform === "win32" && "POSIX SIGKILL/EIO test" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca42-"));
  const origRenameSync = fs.renameSync;
  const origReadFileSync = fs.readFileSync;
  const origUnlinkSync = fs.unlinkSync;
  try {
    const ovOld = path.join(tmp, "ov-old");
    fs.mkdirSync(path.join(ovOld, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ovOld, "mods", "demo", "main.js"), "// old\n");
    const ovNew = path.join(tmp, "ov-new");
    fs.mkdirSync(path.join(ovNew, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ovNew, "mods", "demo", "main.js"), "// new\n");
    fs.mkdirSync(path.join(ovNew, "mods", "new-demo"), { recursive: true });
    fs.writeFileSync(path.join(ovNew, "mods", "new-demo", "main.js"), "// new-demo\n");

    const sigkillErr = () => Object.assign(new Error("SIMULATED_SIGKILL"), { code: "SIMULATED_SIGKILL" });

    // 1. Non-tx upgrade SIGKILL immediately after baseline.json rename -> recovery strips mods/new-demo from baseline.json
    // so later user-created mods/new-demo/user-created.txt survives uninstallWorkbench with ovOld!
    const tgt1 = path.join(tmp, "tgt-nontx-upg");
    fs.mkdirSync(tgt1, { recursive: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    createGenerationSnapshot(tgt1, ovOld, "gen-1");
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    const base1 = path.join(tgt1, "data", "herdr-recovery", "baseline.json");
    let threwOnce = false;
    fs.renameSync = (src, dst) => {
      origRenameSync.call(fs, src, dst);
      if (!threwOnce && String(dst) === base1) { threwOnce = true; throw sigkillErr(); }
    };
    // Test (a) one-shot error right after baseline.json rename -> catch restores baseline.json cleanly!
    try {
      assert.throws(() => createGenerationSnapshot(tgt1, ovNew, "gen-2-catch"), /SIMULATED_SIGKILL/);
    } finally {
      fs.renameSync = origRenameSync;
    }
    const b1AfterCatch = JSON.parse(fs.readFileSync(base1, "utf8"));
    assert.equal(Object.hasOwn(b1AfterCatch.paths, "mods/new-demo"), false, "catch rollback must strip mods/new-demo");
    // Now simulate true hard SIGKILL right after baseline.json rename (spawned child process killed via process.exit(137))
    const killScript1 = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(d) === ${JSON.stringify(base1)}) process.exit(137); };
      createGenerationSnapshot(${JSON.stringify(tgt1)}, ${JSON.stringify(ovNew)}, "gen-2-sigkill");
    `;
    const r1 = spawnSync(process.execPath, ["--input-type=module", "-e", killScript1], { encoding: "utf8" });
    assert.equal(r1.status, 137);
    // Round-17 Finding 1: user modifies settings AND creates mods/new-demo/user-created.txt BEFORE recovery runs!
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    fs.mkdirSync(path.join(tgt1, "mods", "new-demo"), { recursive: true });
    fs.writeFileSync(path.join(tgt1, "mods", "new-demo", "user-created.txt"), "precious\n");
    const rec1 = recoverInterruptedTx(tgt1);
    assert.equal(rec1.recovered, true);
    assert.equal(rec1.action, "compensated-snapshot");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).zoom, 2, "pure snapshot recovery MUST NOT overwrite user settings.json");
    assert.equal(fs.readFileSync(path.join(tgt1, "mods", "new-demo", "user-created.txt"), "utf8"), "precious\n", "pure snapshot recovery MUST NOT delete user files");
    const b1AfterRec = JSON.parse(fs.readFileSync(base1, "utf8"));
    assert.equal(Object.hasOwn(b1AfterRec.paths, "mods/new-demo"), false, "WAL recovery must strip mods/new-demo after non-tx upgrade SIGKILL");
    const un1 = uninstallWorkbench(tgt1, ovOld);
    assert.equal(un1.ok, true);
    assert.equal(fs.readFileSync(path.join(tgt1, "mods", "new-demo", "user-created.txt"), "utf8"), "precious\n");

    // 1b. Round-17 Finding 2: installed target with missing `latest` & missing old `manifest.json` (valid baseline + objects);
    // new snapshot SIGKILL after manifest.json BEFORE tx.json -> recovery retires only `.pending` and PRESERVES baseline so uninstall restores zoom:0!
    const tgt1b = path.join(tmp, "tgt-orphan-keep-baseline");
    fs.mkdirSync(tgt1b, { recursive: true });
    fs.writeFileSync(path.join(tgt1b, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    createGenerationSnapshot(tgt1b, ovOld, "gen-old");
    fs.writeFileSync(path.join(tgt1b, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    const gensRoot1b = path.join(tgt1b, "data", "herdr-recovery", "generations");
    fs.unlinkSync(path.join(gensRoot1b, "latest"));
    fs.unlinkSync(path.join(gensRoot1b, "gen-old", "manifest.json"));
    const newGenDir1b = path.join(gensRoot1b, "gen-crash-pretx");
    const kill1b = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(d) === ${JSON.stringify(newGenDir1b)}) process.exit(137); };
      createGenerationSnapshot(${JSON.stringify(tgt1b)}, ${JSON.stringify(ovOld)}, "gen-crash-pretx");
    `;
    const r1b = spawnSync(process.execPath, ["--input-type=module", "-e", kill1b], { encoding: "utf8" });
    assert.equal(r1b.status, 137);
    recoverInterruptedTx(tgt1b);
    assert.equal(fs.existsSync(path.join(tgt1b, "data", "herdr-recovery", "baseline.json")), true, "retireOrphanGenerations MUST preserve valid baseline.json");
    assert.equal(fs.existsSync(path.join(gensRoot1b, "gen-crash-pretx")), false, "orphan .pending gen must be removed");
    const un1b = uninstallWorkbench(tgt1b, ovOld);
    assert.equal(un1b.ok, true);
    assert.equal(Boolean(un1b.alreadyUninstalled), false, "uninstall must NOT report alreadyUninstalled");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1b, "settings.json"), "utf8")).zoom, 0, "uninstall must restore original zoom:0");

    // 2. First non-tx install SIGKILL right after `latest` write (before `.pending` unlink):
    // (a) Before tx.phase="committed": recovery rolls back gen-crash, removes `latest` & `baseline.json` -> user zoom:2 survives!
    const tgt2a = path.join(tmp, "tgt-nontx-latest-kill");
    fs.mkdirSync(tgt2a, { recursive: true });
    fs.writeFileSync(path.join(tgt2a, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const latest2a = path.join(tgt2a, "data", "herdr-recovery", "generations", "latest");
    const killScript2a = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(d) === ${JSON.stringify(latest2a)}) process.exit(137); };
      createGenerationSnapshot(${JSON.stringify(tgt2a)}, ${JSON.stringify(ovOld)}, "gen-crash");
    `;
    const r2a = spawnSync(process.execPath, ["--input-type=module", "-e", killScript2a], { encoding: "utf8" });
    assert.equal(r2a.status, 137);
    const rec2a = recoverInterruptedTx(tgt2a);
    assert.equal(rec2a.recovered, true);
    assert.equal(fs.existsSync(latest2a), false, "dangling latest must be removed after pre-commit SIGKILL");
    assert.equal(fs.existsSync(path.join(tgt2a, "data", "herdr-recovery", "baseline.json")), false, "stale baseline must be removed");
    const rb2a = rollbackLatestGeneration(tgt2a);
    assert.equal(rb2a.ok, false);
    assert.match(rb2a.error, /No recorded install generation/i, "must NOT fail with missing/corrupted gen-crash");
    fs.writeFileSync(path.join(tgt2a, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    createGenerationSnapshot(tgt2a, ovOld, "gen-good");
    fs.writeFileSync(path.join(tgt2a, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
    const un2a = uninstallWorkbench(tgt2a, ovOld);
    assert.equal(un2a.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2a, "settings.json"), "utf8")).zoom, 2);

    // (b) SIGKILL right after tx.phase="committed" (before `.pending` unlink) on upgrade with added rels:
    // recovery rolls FORWARD, unlinks `.pending`, keeps `latest` & gen-2 valid, AND preserves `mods/new-demo` in baseline.json!
    const tgt2b = path.join(tmp, "tgt-committed-rollfwd");
    fs.mkdirSync(tgt2b, { recursive: true });
    fs.writeFileSync(path.join(tgt2b, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    createGenerationSnapshot(tgt2b, ovOld, "gen-1");
    fs.writeFileSync(path.join(tgt2b, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    const pend2b = path.join(tgt2b, "data", "herdr-recovery", "generations", "gen-2", ".pending");
    const killScript2b = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const origUnlink = fs.unlinkSync;
      fs.unlinkSync = (p) => { if (String(p) === ${JSON.stringify(pend2b)}) process.exit(137); return origUnlink.call(fs, p); };
      createGenerationSnapshot(${JSON.stringify(tgt2b)}, ${JSON.stringify(ovNew)}, "gen-2");
    `;
    const r2b = spawnSync(process.execPath, ["--input-type=module", "-e", killScript2b], { encoding: "utf8" });
    assert.equal(r2b.status, 137);
    const rec2b = recoverInterruptedTx(tgt2b);
    assert.equal(rec2b.recovered, true);
    assert.equal(rec2b.action, "rolled-forward");
    assert.equal(fs.existsSync(pend2b), false, "roll-forward must remove .pending");
    assert.equal(fs.readFileSync(path.join(tgt2b, "data", "herdr-recovery", "generations", "latest"), "utf8").trim(), "gen-2");
    const b2b = JSON.parse(fs.readFileSync(path.join(tgt2b, "data", "herdr-recovery", "baseline.json"), "utf8"));
    assert.equal(Object.hasOwn(b2b.paths, "mods/new-demo"), true, "committed install roll-forward MUST preserve baselineAddedRels");

    // 3a. First non-tx install SIGKILL after baseline.json rename (before `latest`), followed by transient EIO on
    // baseline UNLINK -> recovery fails closed while retaining tx.json so retry after EIO clears deletes baseline.json
    // and subsequent install+uninstall restores zoom:2 (NOT stale zoom:0)!
    {
      const tgt3 = path.join(tmp, "tgt-eio-unlink");
      fs.mkdirSync(tgt3, { recursive: true });
      fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
      const base3 = path.join(tgt3, "data", "herdr-recovery", "baseline.json");
      const killScript3 = `
        import fs from "node:fs";
        import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
        const orig = fs.renameSync;
        fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(d) === ${JSON.stringify(base3)}) process.exit(137); };
        createGenerationSnapshot(${JSON.stringify(tgt3)}, ${JSON.stringify(ovOld)}, "gen-eio-1");
      `;
      const r3 = spawnSync(process.execPath, ["--input-type=module", "-e", killScript3], { encoding: "utf8" });
      assert.equal(r3.status, 137);
      let injected = false;
      fs.unlinkSync = (p, ...rest) => {
        if (!injected && String(p) === base3) { injected = true; throw Object.assign(new Error("EIO unlink baseline"), { code: "EIO" }); }
        return origUnlinkSync.call(fs, p, ...rest);
      };
      try {
        assert.throws(() => recoverInterruptedTx(tgt3), /EIO/, "unlink-eio: first recovery must fail closed");
      } finally {
        fs.unlinkSync = origUnlinkSync;
      }
      assert.equal(injected, true, "unlink-eio: fault must have fired");
      const rec3 = recoverInterruptedTx(tgt3);
      assert.equal(rec3.recovered, true, "unlink-eio: second recovery after EIO must succeed");
      assert.equal(fs.existsSync(base3), false, "unlink-eio: stale baseline.json must be deleted after retry");
      fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
      createGenerationSnapshot(tgt3, ovOld, "gen-eio-2");
      fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
      const un3 = uninstallWorkbench(tgt3, ovOld);
      assert.equal(un3.ok, true);
      assert.equal(JSON.parse(fs.readFileSync(path.join(tgt3, "settings.json"), "utf8")).zoom, 2, "unlink-eio: uninstall must restore zoom:2");
    }

    // 3b. Upgrade non-tx snapshot SIGKILL after baseline.json rename (added mods/new-demo), followed by transient EIO on
    // baseline READ -> recovery fails closed while retaining tx.json so retry after EIO clears strips mods/new-demo!
    {
      const tgt3b = path.join(tmp, "tgt-eio-read");
      fs.mkdirSync(tgt3b, { recursive: true });
      fs.writeFileSync(path.join(tgt3b, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
      createGenerationSnapshot(tgt3b, ovOld, "gen-eio-base");
      const base3b = path.join(tgt3b, "data", "herdr-recovery", "baseline.json");
      const killScript3b = `
        import fs from "node:fs";
        import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
        const orig = fs.renameSync;
        fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(d) === ${JSON.stringify(base3b)}) process.exit(137); };
        createGenerationSnapshot(${JSON.stringify(tgt3b)}, ${JSON.stringify(ovNew)}, "gen-eio-upg");
      `;
      const r3b = spawnSync(process.execPath, ["--input-type=module", "-e", killScript3b], { encoding: "utf8" });
      assert.equal(r3b.status, 137);
      let injected = false;
      fs.readFileSync = (p, ...rest) => {
        if (!injected && String(p) === base3b) { injected = true; throw Object.assign(new Error("EIO read baseline"), { code: "EIO" }); }
        return origReadFileSync.call(fs, p, ...rest);
      };
      try {
        assert.throws(() => recoverInterruptedTx(tgt3b), /EIO/, "read-eio: first recovery must fail closed");
      } finally {
        fs.readFileSync = origReadFileSync;
      }
      assert.equal(injected, true, "read-eio: fault must have fired");
      const rec3b = recoverInterruptedTx(tgt3b);
      assert.equal(rec3b.recovered, true, "read-eio: second recovery after EIO must succeed");
      const b3b = JSON.parse(fs.readFileSync(base3b, "utf8"));
      assert.equal(Object.hasOwn(b3b.paths, "mods/new-demo"), false, "read-eio: retry must strip mods/new-demo from baseline.json");
    }
  } finally {
    fs.renameSync = origRenameSync;
    fs.readFileSync = origReadFileSync;
    fs.unlinkSync = origUnlinkSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA43 (Round-18): pre-apply beginInstallTx SIGKILL preserves user edits, pending-last orphan delete blocks uchg promotion, and non-boolean metadataOnly fails closed", { skip: process.platform === "win32" && "POSIX SIGKILL/uchg test" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca43-"));
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// demo\n");
    fs.mkdirSync(path.join(ov, "mods", "new-demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "new-demo", "main.js"), "// new-demo\n");

    // 1. beginInstallTx: true SIGKILL immediately after initial tx.json write (before baseline/latest & before rsync):
    // recovery MUST be metadata-only, preserving user zoom:2 AND mods/new-demo/user-created.txt!
    const tgt1 = path.join(tmp, "tgt-preapply-kill");
    fs.mkdirSync(tgt1, { recursive: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const tx1 = path.join(tgt1, "data", "herdr-recovery", "tx.json");
    const kill1 = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(d) === ${JSON.stringify(tx1)}) process.exit(137); };
      createGenerationSnapshot(${JSON.stringify(tgt1)}, ${JSON.stringify(ov)}, "gen-preapply", { beginInstallTx: true });
    `;
    const r1 = spawnSync(process.execPath, ["--input-type=module", "-e", kill1], { encoding: "utf8" });
    assert.equal(r1.status, 137);
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    fs.mkdirSync(path.join(tgt1, "mods", "new-demo"), { recursive: true });
    fs.writeFileSync(path.join(tgt1, "mods", "new-demo", "user-created.txt"), "keep-me\n");
    const rec1 = recoverInterruptedTx(tgt1);
    assert.equal(rec1.recovered, true);
    assert.equal(rec1.action, "compensated-snapshot");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).zoom, 2, "pre-apply SIGKILL recovery MUST NOT overwrite user zoom:2");
    assert.equal(fs.readFileSync(path.join(tgt1, "mods", "new-demo", "user-created.txt"), "utf8"), "keep-me\n", "pre-apply SIGKILL recovery MUST NOT delete user-created.txt");
    assert.equal(fs.existsSync(path.join(tgt1, "data", "herdr-recovery", "baseline.json")), false);

    // 2. Orphan `.pending` generation with immutable manifest.json (`chflags uchg` on macOS, or rmSync fault fallback):
    // recovery atomically quarantines it into `.trash-*`, NEVER promotes it into parentGenId/rollback chain,
    // and NEVER blocks subsequent snapshots, rollbacks, or uninstalls even while `uchg` remains set!
    const tgt2 = path.join(tmp, "tgt-uchg-orphan");
    fs.mkdirSync(tgt2, { recursive: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const orphanDir2 = path.join(tgt2, "data", "herdr-recovery", "generations", "gen-orphan");
    const mf2 = path.join(orphanDir2, "manifest.json");
    const kill2 = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(d) === ${JSON.stringify(orphanDir2)}) process.exit(137); };
      createGenerationSnapshot(${JSON.stringify(tgt2)}, ${JSON.stringify(ov)}, "gen-orphan");
    `;
    const r2 = spawnSync(process.execPath, ["--input-type=module", "-e", kill2], { encoding: "utf8" });
    assert.equal(r2.status, 137);
    let usedChflags = false;
    if (process.platform === "darwin") {
      const cf = spawnSync("/usr/bin/chflags", ["uchg", mf2], { encoding: "utf8" });
      usedChflags = cf.status === 0;
    }
    const origRmSync = fs.rmSync;
    if (!usedChflags) {
      fs.rmSync = (p, ...rest) => {
        if (String(p).includes("/.trash-")) throw Object.assign(new Error("EPERM uchg sim"), { code: "EPERM" });
        return origRmSync.call(fs, p, ...rest);
      };
    }
    try {
      // Recovery atomically quarantines gen-orphan into `.trash-*` without failing!
      recoverInterruptedTx(tgt2);
      assert.equal(fs.existsSync(orphanDir2), false, "atomic trash-rename must remove orphan from visible generations/ immediately");
      // EVEN WHILE `uchg` IS STILL SET: new snapshot, rollback, AND uninstall MUST ALL succeed!
      fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
      const snap2 = createGenerationSnapshot(tgt2, ov, "gen-real");
      assert.equal(snap2.manifest.parentGenId, null, "aborted orphan MUST NEVER become parentGenId");
      fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
      const rb2a = rollbackLatestGeneration(tgt2);
      assert.equal(rb2a.ok, true, "rollback must succeed even while quarantined .trash-* is immutable");
      assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2, "settings.json"), "utf8")).zoom, 2);
      const rb2b = rollbackLatestGeneration(tgt2);
      assert.equal(rb2b.ok, false, "no second rollback into aborted zoom:0 orphan");

      // Reinstall and verify uninstallWorkbench ALSO succeeds while quarantined .trash-* is still immutable!
      createGenerationSnapshot(tgt2, ov, "gen-real-2");
      fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 4 }) + "\n");
      const un2 = uninstallWorkbench(tgt2, ov);
      assert.equal(un2.ok, true, "uninstallWorkbench must succeed even while quarantined .trash-* is immutable");
      assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2, "settings.json"), "utf8")).zoom, 2);
    } finally {
      if (usedChflags) {
        const gens2 = path.join(tgt2, "data", "herdr-recovery", "generations");
        if (fs.existsSync(mf2)) spawnSync("/usr/bin/chflags", ["nouchg", mf2], { encoding: "utf8" });
        if (fs.existsSync(gens2)) {
          for (const d of fs.readdirSync(gens2)) {
            const cand = path.join(gens2, d, "manifest.json");
            if (d.startsWith(".trash-") && fs.existsSync(cand)) spawnSync("/usr/bin/chflags", ["nouchg", cand], { encoding: "utf8" });
          }
        }
      } else fs.rmSync = origRmSync;
    }
    // Once uchg is cleared, recovery reclaims the quarantined `.trash-*` dir cleanly!
    recoverInterruptedTx(tgt2);
    const gens2After = path.join(tgt2, "data", "herdr-recovery", "generations");
    if (fs.existsSync(gens2After)) {
      assert.equal(fs.readdirSync(gens2After).filter((d) => d.startsWith(".trash-")).length, 0, "quarantined .trash-* must be reclaimed once uchg clears");
    }

    // 2b. lstatSync EIO on `.trash-*` or `.staging-*` entries MUST NEVER block recovery, new snapshot, rollback, or uninstall!
    const tgt2b = path.join(tmp, "tgt-quarantine-lstat-eio");
    fs.mkdirSync(tgt2b, { recursive: true });
    fs.writeFileSync(path.join(tgt2b, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    createGenerationSnapshot(tgt2b, ov, "gen-keep-1");
    fs.writeFileSync(path.join(tgt2b, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    const gens2b = path.join(tgt2b, "data", "herdr-recovery", "generations");
    fs.mkdirSync(path.join(gens2b, ".trash-stale-1"), { recursive: true });
    fs.mkdirSync(path.join(gens2b, ".staging-stale-1"), { recursive: true });
    const origLstatSync = fs.lstatSync;
    const origRm2b = fs.rmSync;
    fs.lstatSync = (p, ...rest) => {
      const s = String(p);
      if (s.includes(".trash-stale-1") || s.includes(".staging-stale-1")) {
        throw Object.assign(new Error("EIO lstat quarantine"), { code: "EIO" });
      }
      return origLstatSync.call(fs, p, ...rest);
    };
    fs.rmSync = (p, ...rest) => {
      const s = String(p);
      if (s.includes(".trash-stale-1") || s.includes(".staging-stale-1")) {
        throw Object.assign(new Error("EIO rm quarantine"), { code: "EIO" });
      }
      return origRm2b.call(fs, p, ...rest);
    };
    try {
      recoverInterruptedTx(tgt2b);
      createGenerationSnapshot(tgt2b, ov, "gen-keep-2");
      fs.writeFileSync(path.join(tgt2b, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
      const rb2bEio = rollbackLatestGeneration(tgt2b);
      assert.equal(rb2bEio.ok, true, "rollback must succeed despite lstat/rm EIO on .trash-*/.staging-*");
      const un2bEio = uninstallWorkbench(tgt2b, ov);
      assert.equal(un2bEio.ok, true, "uninstall must succeed despite lstat/rm EIO on .trash-*/.staging-*");
      assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2b, "settings.json"), "utf8")).zoom, 0);
    } finally {
      fs.lstatSync = origLstatSync;
      fs.rmSync = origRm2b;
    }

    // 3. Corrupted tx.json with string metadataOnly: "false" MUST fail schema validation (never enter compensated-snapshot)!
    const tgt3 = path.join(tmp, "tgt-str-meta");
    fs.mkdirSync(tgt3, { recursive: true });
    fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    createGenerationSnapshot(tgt3, ov, "gen-str", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    const tx3 = path.join(tgt3, "data", "herdr-recovery", "tx.json");
    const rawTx3 = JSON.parse(fs.readFileSync(tx3, "utf8"));
    rawTx3.metadataOnly = "false";
    rawTx3.hadBaselineBefore = false;
    rawTx3.prevLatest = null;
    fs.writeFileSync(tx3, JSON.stringify(rawTx3) + "\n");
    assert.throws(() => recoverInterruptedTx(tgt3), /Corrupted transaction journal|invalid schema/i, "string metadataOnly must fail closed");
    assert.equal(fs.existsSync(path.join(tgt3, "data", "herdr-recovery", "baseline.json")), true, "corrupted journal must NOT delete baseline.json");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA44 (Round-19): atomic staged genDir prevents empty-dir GC stall and metadataOnly recovery refuses deleting committed genIds", { skip: process.platform === "win32" && "POSIX SIGKILL/EIO test" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca44-"));
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// demo\n");

    // 1. SIGKILL right after mkdir of staging genDir (before `.pending` or `manifest.json`):
    // recovery removes `.staging-*` dir and subsequent 16 snapshots keep object GC healthy (same object count as control)!
    const runGcExperiment = (injectCrash) => {
      const tgt = path.join(tmp, injectCrash ? "tgt-gc-crash" : "tgt-gc-ctrl");
      fs.mkdirSync(tgt, { recursive: true });
      fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
      if (injectCrash) {
        const killScript = `
          import fs from "node:fs";
          import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
          const orig = fs.mkdirSync;
          fs.mkdirSync = (p, ...rest) => {
            const res = orig.call(fs, p, ...rest);
            if (String(p).includes(".staging-")) process.exit(137);
            return res;
          };
          createGenerationSnapshot(${JSON.stringify(tgt)}, ${JSON.stringify(ov)}, "gen-kill-mkdir");
        `;
        const r = spawnSync(process.execPath, ["--input-type=module", "-e", killScript], { encoding: "utf8" });
        assert.equal(r.status, 137);
      }
      for (let i = 1; i <= 16; i++) {
        fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: i }) + "\n");
        createGenerationSnapshot(tgt, ov, `gen-${String(i).padStart(2, "0")}`);
      }
      const objRoot = path.join(tgt, "data", "herdr-recovery", "objects");
      const gensRoot = path.join(tgt, "data", "herdr-recovery", "generations");
      return {
        objs: fs.readdirSync(objRoot).length,
        stagingLeft: fs.readdirSync(gensRoot).filter((d) => d.startsWith(".staging-")).length,
      };
    };
    const ctrl = runGcExperiment(false);
    const crashed = runGcExperiment(true);
    assert.equal(crashed.stagingLeft, 0, ".staging-* dir must be cleaned up on recovery");
    assert.equal(crashed.objs, ctrl.objs, "early mkdir SIGKILL must NOT stall object GC");

    // 2. Corrupted tx.json with genId pointing to committed gen-old (both == prevLatest AND != prevLatest):
    // recovery MUST fail closed and NEVER delete committed gen-old!
    const tgt2 = path.join(tmp, "tgt-forged-genid");
    fs.mkdirSync(tgt2, { recursive: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    createGenerationSnapshot(tgt2, ov, "gen-ancient");
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    createGenerationSnapshot(tgt2, ov, "gen-old");
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    const tx2 = path.join(tgt2, "data", "herdr-recovery", "tx.json");
    const kill2 = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(d) === ${JSON.stringify(tx2)}) process.exit(137); };
      createGenerationSnapshot(${JSON.stringify(tgt2)}, ${JSON.stringify(ov)}, "gen-new");
    `;
    const r2 = spawnSync(process.execPath, ["--input-type=module", "-e", kill2], { encoding: "utf8" });
    assert.equal(r2.status, 137);

    // (a) Forged genId === prevLatest ("gen-old")
    const origTx = JSON.parse(fs.readFileSync(tx2, "utf8"));
    fs.writeFileSync(tx2, JSON.stringify({ ...origTx, genId: "gen-old" }) + "\n");
    assert.throws(() => recoverInterruptedTx(tgt2), /Corrupted transaction journal|invalid schema/i);
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "generations", "gen-old", "manifest.json")), true, "gen-old must survive forged genId === prevLatest");

    // (b) Forged genId === older committed "gen-ancient" (!== prevLatest)
    fs.writeFileSync(tx2, JSON.stringify({ ...origTx, genId: "gen-ancient" }) + "\n");
    assert.throws(() => recoverInterruptedTx(tgt2), /refusing to delete committed generation|Corrupted transaction journal/i);
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "generations", "gen-ancient", "manifest.json")), true, "gen-ancient must survive forged genId");

    // Restore original tx.json -> recovery succeeds and rollback of gen-old succeeds cleanly!
    fs.writeFileSync(tx2, JSON.stringify(origTx) + "\n");
    const rec2 = recoverInterruptedTx(tgt2);
    assert.equal(rec2.recovered, true);
    const rb2 = rollbackLatestGeneration(tgt2);
    assert.equal(rb2.ok, true);
    assert.equal(rb2.genId, "gen-old");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA45 (Round-20): SIGKILL mid-cleanup never leaves empty genDir (WAL retry + GC healthy) and applying-install forged genId refuses deleting committed backups", { skip: process.platform === "win32" && "POSIX SIGKILL test" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca45-"));
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// demo\n");

    // 1a. With WAL (`metadataOnly: true`): SIGKILL right after atomic `.trash-*` rename (before rmSync(trashDir))
    // -> retry recovery succeeds cleanly (never stuck with "refusing to delete committed generation") and removes `.trash-*`!
    const tgt1a = path.join(tmp, "tgt-wal-trash-kill");
    fs.mkdirSync(tgt1a, { recursive: true });
    fs.writeFileSync(path.join(tgt1a, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const tx1a = path.join(tgt1a, "data", "herdr-recovery", "tx.json");
    const killSnap1a = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(d) === ${JSON.stringify(tx1a)}) process.exit(137); };
      createGenerationSnapshot(${JSON.stringify(tgt1a)}, ${JSON.stringify(ov)}, "gen-abort");
    `;
    assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", killSnap1a], { encoding: "utf8" }).status, 137);
    const killRec1a = `
      import fs from "node:fs";
      import { recoverInterruptedTx } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(s).endsWith("/gen-abort") && String(d).includes("/.trash-")) process.exit(137); };
      recoverInterruptedTx(${JSON.stringify(tgt1a)});
    `;
    assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", killRec1a], { encoding: "utf8" }).status, 137);
    const rec1a = recoverInterruptedTx(tgt1a);
    assert.equal(rec1a.recovered, true, "WAL retry after mid-cleanup SIGKILL must succeed");
    assert.equal(fs.existsSync(path.join(tgt1a, "data", "herdr-recovery", "generations", "gen-abort")), false);
    // Next recovery clears leftover `.trash-*` dir cleanly
    recoverInterruptedTx(tgt1a);
    assert.equal(
      fs.readdirSync(path.join(tgt1a, "data", "herdr-recovery", "generations")).filter((d) => d.startsWith(".trash-")).length,
      0,
      ".trash-* dir must be cleaned up"
    );

    // 1b. Without WAL (orphan `.pending` gen): SIGKILL right after `.trash-*` rename -> GC stays healthy across 16 snapshots!
    const runOrphanTrashGc = (injectCrash) => {
      const tgt = path.join(tmp, injectCrash ? "tgt-nowal-crash" : "tgt-nowal-ctrl");
      fs.mkdirSync(tgt, { recursive: true });
      fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
      if (injectCrash) {
        const gAbort = path.join(tgt, "data", "herdr-recovery", "generations", "gen-orphan-abort");
        const k1 = `
          import fs from "node:fs";
          import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
          const orig = fs.renameSync;
          fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(d) === ${JSON.stringify(gAbort)}) process.exit(137); };
          createGenerationSnapshot(${JSON.stringify(tgt)}, ${JSON.stringify(ov)}, "gen-orphan-abort");
        `;
        assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", k1], { encoding: "utf8" }).status, 137);
        const k2 = `
          import fs from "node:fs";
          import { recoverInterruptedTx } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
          const orig = fs.renameSync;
          fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(s).endsWith("/gen-orphan-abort") && String(d).includes("/.trash-")) process.exit(137); };
          recoverInterruptedTx(${JSON.stringify(tgt)});
        `;
        assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", k2], { encoding: "utf8" }).status, 137);
      }
      for (let i = 1; i <= 16; i++) {
        fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: i }) + "\n");
        createGenerationSnapshot(tgt, ov, `gen-${String(i).padStart(2, "0")}`);
      }
      return {
        objs: fs.readdirSync(path.join(tgt, "data", "herdr-recovery", "objects")).length,
        trashLeft: fs.readdirSync(path.join(tgt, "data", "herdr-recovery", "generations")).filter((d) => d.startsWith(".trash-")).length,
      };
    };
    const ctrl = runOrphanTrashGc(false);
    const crashed = runOrphanTrashGc(true);
    assert.equal(crashed.trashLeft, 0);
    assert.equal(crashed.objs, ctrl.objs, "mid-cleanup SIGKILL must NEVER stall object GC");

    // 2. Active applying install (`beginInstallTx: true`, `metadataOnly: false`) with forged genId pointing to committed `gen-old`:
    // recovery MUST fail closed and preserve BOTH `gen-old` AND `gen-new` manifests!
    const tgt2 = path.join(tmp, "tgt-apply-forged");
    fs.mkdirSync(tgt2, { recursive: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    createGenerationSnapshot(tgt2, ov, "gen-ancient");
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    createGenerationSnapshot(tgt2, ov, "gen-old");
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    createGenerationSnapshot(tgt2, ov, "gen-new", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
    const tx2 = path.join(tgt2, "data", "herdr-recovery", "tx.json");
    const origTx2 = JSON.parse(fs.readFileSync(tx2, "utf8"));
    assert.equal(origTx2.metadataOnly, false);

    // (a) Forged genId === prevLatest ("gen-old")
    fs.writeFileSync(tx2, JSON.stringify({ ...origTx2, genId: "gen-old" }) + "\n");
    assert.throws(() => recoverInterruptedTx(tgt2), /Corrupted transaction journal|invalid schema/i);
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "generations", "gen-old", "manifest.json")), true);
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "generations", "gen-new", "manifest.json")), true);

    // (b) Forged genId === older committed "gen-ancient" (and even if prevLatest deleted from tx.json!)
    const forgedNoPrev = { op: "install", phase: "applying", genId: "gen-ancient", metadataOnly: false };
    fs.writeFileSync(tx2, JSON.stringify(forgedNoPrev) + "\n");
    assert.throws(() => recoverInterruptedTx(tgt2), /refusing to roll back or delete committed generation|Corrupted transaction journal/i);
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "generations", "gen-ancient", "manifest.json")), true);
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "generations", "gen-old", "manifest.json")), true);
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "generations", "gen-new", "manifest.json")), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2, "settings.json"), "utf8")).zoom, 3, "forged journal must not touch target files");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA46 (Round-23): atomic trash-rename in pruneGenerations & rollback popGenDir prevents mid-delete SIGKILL from stalling object GC", { skip: process.platform === "win32" && "POSIX SIGKILL test" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca46-"));
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// demo\n");

    // 1. SIGKILL right after atomic `.trash-*` rename during pruneGenerations on the 11th snapshot:
    // continuing to 20 snapshots keeps object count identical to the control group (10 objects, NOT 20) and leaves 0 `.trash-*` dirs!
    const runPruneExperiment = (injectCrash) => {
      const tgt = path.join(tmp, injectCrash ? "tgt-prune-crash" : "tgt-prune-ctrl");
      fs.mkdirSync(tgt, { recursive: true });
      for (let i = 1; i <= 10; i++) {
        fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: i }) + "\n");
        createGenerationSnapshot(tgt, ov, `gen-${String(i).padStart(2, "0")}`);
      }
      fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 11 }) + "\n");
      if (injectCrash) {
        const k11 = `
          import fs from "node:fs";
          import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
          const orig = fs.renameSync;
          fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(d).includes("/.trash-")) process.exit(137); };
          createGenerationSnapshot(${JSON.stringify(tgt)}, ${JSON.stringify(ov)}, "gen-11");
        `;
        assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", k11], { encoding: "utf8" }).status, 137);
        recoverInterruptedTx(tgt);
      } else {
        createGenerationSnapshot(tgt, ov, "gen-11");
      }
      for (let i = 12; i <= 20; i++) {
        fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: i }) + "\n");
        createGenerationSnapshot(tgt, ov, `gen-${String(i).padStart(2, "0")}`);
      }
      const gensRoot = path.join(tgt, "data", "herdr-recovery", "generations");
      const objRoot = path.join(tgt, "data", "herdr-recovery", "objects");
      return {
        objs: fs.readdirSync(objRoot).length,
        trashLeft: fs.readdirSync(gensRoot).filter((d) => d.startsWith(".trash-")).length,
      };
    };
    const ctrl = runPruneExperiment(false);
    const crashed = runPruneExperiment(true);
    assert.equal(crashed.trashLeft, 0, "quarantined .trash-* from pruned gen must be reclaimed");
    assert.equal(crashed.objs, ctrl.objs, "mid-prune SIGKILL must NEVER leave an empty genDir that stalls object GC");

    // 2. SIGKILL right after atomic `.trash-*` rename during rollbackLatestGeneration (`popGenDir`):
    // subsequent recovery + snapshots keep GC healthy with 0 leftover `.trash-*` dirs!
    const tgtRb = path.join(tmp, "tgt-rb-trash-kill");
    fs.mkdirSync(tgtRb, { recursive: true });
    fs.writeFileSync(path.join(tgtRb, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    createGenerationSnapshot(tgtRb, ov, "gen-rb-1");
    fs.writeFileSync(path.join(tgtRb, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    createGenerationSnapshot(tgtRb, ov, "gen-rb-2");
    fs.writeFileSync(path.join(tgtRb, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    const kRb = `
      import fs from "node:fs";
      import { rollbackLatestGeneration } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(s).endsWith("/gen-rb-2") && String(d).includes("/.trash-")) process.exit(137); };
      rollbackLatestGeneration(${JSON.stringify(tgtRb)});
    `;
    assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", kRb], { encoding: "utf8" }).status, 137);
    const recRb = recoverInterruptedTx(tgtRb);
    assert.equal(recRb.recovered, true);
    assert.equal(fs.existsSync(path.join(tgtRb, "data", "herdr-recovery", "generations", "gen-rb-2")), false);
    recoverInterruptedTx(tgtRb);
    assert.equal(
      fs.readdirSync(path.join(tgtRb, "data", "herdr-recovery", "generations")).filter((d) => d.startsWith(".trash-")).length,
      0
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA47 (Round-24): mid-prune SIGKILL never orphans baseline on full rollback AND 250-byte generation IDs never hit ENAMETOOLONG", { skip: process.platform === "win32" && "POSIX SIGKILL/long-path test" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca47-"));
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// demo\n");

    // 1. Mid-prune SIGKILL on 11th snapshot (both before AND after drop) -> rolling back ALL remaining generations
    // clears baseline.json so editing zoom=88, reinstalling, and uninstalling restores zoom=88 (never stale zoom=0)!
    for (const mode of ["after-drop", "spliced-undropped"]) {
      const tgt = path.join(tmp, `tgt-prune-rb-${mode}`);
      fs.mkdirSync(tgt, { recursive: true });
      fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
      for (let i = 1; i <= 10; i++) {
        createGenerationSnapshot(tgt, ov, `gen-${String(i).padStart(2, "0")}`);
        fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: i }) + "\n");
      }
      if (mode === "after-drop") {
        // Kill right after moving gen-02 to .trash-* (before splicing gen-03.parentGenId)
        const k11 = `
          import fs from "node:fs";
          import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
          const orig = fs.renameSync;
          fs.renameSync = (s, d) => { orig.call(fs, s, d); if (String(s).endsWith("/gen-02") && String(d).includes("/.trash-")) process.exit(137); };
          createGenerationSnapshot(${JSON.stringify(tgt)}, ${JSON.stringify(ov)}, "gen-11");
        `;
        assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", k11], { encoding: "utf8" }).status, 137);
        recoverInterruptedTx(tgt);
      } else {
        // Simulate legacy/manual state where gen-03.parentGenId was spliced to gen-01 while gen-02 is still on disk
        const mf3Path = path.join(tgt, "data", "herdr-recovery", "generations", "gen-03", "manifest.json");
        const mf3 = JSON.parse(fs.readFileSync(mf3Path, "utf8"));
        mf3.parentGenId = "gen-01";
        fs.writeFileSync(mf3Path, JSON.stringify(mf3, null, 2));
      }
      let steps = 0;
      while (steps < 20) {
        const rb = rollbackLatestGeneration(tgt);
        if (!rb.ok) break;
        steps++;
      }
      assert.equal(fs.existsSync(path.join(tgt, "data", "herdr-recovery", "baseline.json")), false, `${mode}: full rollback must clear baseline.json`);
      fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 88 }) + "\n");
      createGenerationSnapshot(tgt, ov, "gen-fresh");
      fs.writeFileSync(path.join(tgt, "settings.json"), JSON.stringify({ zoom: 99 }) + "\n");
      const un = uninstallWorkbench(tgt, ov);
      assert.equal(un.ok, true);
      assert.equal(JSON.parse(fs.readFileSync(path.join(tgt, "settings.json"), "utf8")).zoom, 88, `${mode}: uninstall must restore zoom:88, never stale zoom:0`);
    }

    // 2. 250-byte ASCII generation ID: snapshot, rollback, AND uninstall MUST all succeed with ZERO ENAMETOOLONG!
    const longId1 = "g".repeat(248) + "-1";
    const longId2 = "g".repeat(248) + "-2";
    assert.equal(Buffer.byteLength(longId1), 250);
    const tgtLong = path.join(tmp, "tgt-long-id");
    fs.mkdirSync(tgtLong, { recursive: true });
    fs.writeFileSync(path.join(tgtLong, "settings.json"), JSON.stringify({ zoom: 10 }) + "\n");
    createGenerationSnapshot(tgtLong, ov, longId1);
    fs.writeFileSync(path.join(tgtLong, "settings.json"), JSON.stringify({ zoom: 20 }) + "\n");
    createGenerationSnapshot(tgtLong, ov, longId2);
    fs.writeFileSync(path.join(tgtLong, "settings.json"), JSON.stringify({ zoom: 30 }) + "\n");
    const rbLong = rollbackLatestGeneration(tgtLong);
    assert.equal(rbLong.ok, true, `250-byte genId rollback failed: ${rbLong.error}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgtLong, "settings.json"), "utf8")).zoom, 20);
    const unLong = uninstallWorkbench(tgtLong, ov);
    assert.equal(unLong.ok, true, `250-byte genId uninstall failed: ${unLong.error}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgtLong, "settings.json"), "utf8")).zoom, 10);

    // 3. Round-25: 10 pre-seq (`seq` stripped) generations with DECREASING IDs (clock rolled back) + 11th snapshot:
    // injecting SIGKILL at EVERY manifest rewrite OR right before/after drop during prune MUST preserve exact rollback order 10 -> 9 -> 8...!
    for (const killPhase of ["mid-backfill", "before-drop", "after-drop"]) {
      const tgtPre = path.join(tmp, `tgt-preseq-kill-${killPhase}`);
      fs.mkdirSync(tgtPre, { recursive: true });
      fs.writeFileSync(path.join(tgtPre, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
      const decIds = Array.from({ length: 10 }, (_, idx) => `2026-12-13T07-50-${String(50 - idx).padStart(2, "0")}-000Z`);
      for (let i = 0; i < decIds.length; i++) {
        createGenerationSnapshot(tgtPre, ov, decIds[i]);
        fs.writeFileSync(path.join(tgtPre, "settings.json"), JSON.stringify({ zoom: i + 1 }) + "\n");
      }
      const gensPre = path.join(tgtPre, "data", "herdr-recovery", "generations");
      for (const id of decIds) {
        const p = path.join(gensPre, id, "manifest.json");
        const m = JSON.parse(fs.readFileSync(p, "utf8"));
        delete m.seq;
        fs.writeFileSync(p, JSON.stringify(m, null, 2) + "\n");
      }
      const g11Pre = "2026-12-13T07-50-01-000Z";
      const killPre = `
        import fs from "node:fs";
        import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
        const orig = fs.renameSync;
        let mfRewrites = 0;
        let committedSeen = false;
        fs.renameSync = (s, d) => {
          const ds = String(d);
          if (ds.endsWith("/tx.json")) committedSeen = true;
          if (${JSON.stringify(killPhase)} === "before-drop" && ds.includes("/.trash-")) process.exit(137);
          orig.call(fs, s, d);
          if (${JSON.stringify(killPhase)} === "after-drop" && ds.includes("/.trash-")) process.exit(137);
          if (${JSON.stringify(killPhase)} === "mid-backfill" && committedSeen && ds.endsWith("/manifest.json")) {
            mfRewrites++;
            if (mfRewrites === 3) process.exit(137);
          }
        };
        createGenerationSnapshot(${JSON.stringify(tgtPre)}, ${JSON.stringify(ov)}, ${JSON.stringify(g11Pre)});
      `;
      assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", killPre], { encoding: "utf8" }).status, 137, `${killPhase}: kill must trigger`);
      recoverInterruptedTx(tgtPre);
      const zooms = [];
      for (let k = 0; k < 3; k++) {
        const rb = rollbackLatestGeneration(tgtPre);
        assert.equal(rb.ok, true, `${killPhase}: rollback #${k + 1} failed`);
        zooms.push(JSON.parse(fs.readFileSync(path.join(tgtPre, "settings.json"), "utf8")).zoom);
      }
      assert.deepEqual(zooms, [10, 9, 8], `${killPhase}: pre-seq clock-rollback chain must roll back strictly 10 -> 9 -> 8, never jump to 1!`);
    }

    // 4. Round-26: 10 legacy 7c64752 manifests (NEITHER `seq` NOR `parentGenId`) + 11th snapshot:
    // injecting SIGKILL after the 3rd manifest backfill write MUST preserve exact rollback order 10 -> 9 -> 8 -> 7 -> 6!
    const tgtLeg7c = path.join(tmp, "tgt-legacy-7c-backfill-kill");
    fs.mkdirSync(tgtLeg7c, { recursive: true });
    fs.writeFileSync(path.join(tgtLeg7c, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const ascIds = Array.from({ length: 10 }, (_, idx) => `2026-12-13T07-40-${String(idx + 1).padStart(2, "0")}-000Z`);
    for (let i = 0; i < ascIds.length; i++) {
      createGenerationSnapshot(tgtLeg7c, ov, ascIds[i]);
      fs.writeFileSync(path.join(tgtLeg7c, "settings.json"), JSON.stringify({ zoom: i + 1 }) + "\n");
    }
    const gensLeg7c = path.join(tgtLeg7c, "data", "herdr-recovery", "generations");
    for (const id of ascIds) {
      const p = path.join(gensLeg7c, id, "manifest.json");
      const m = JSON.parse(fs.readFileSync(p, "utf8"));
      delete m.seq;
      delete m.parentGenId;
      fs.writeFileSync(p, JSON.stringify(m, null, 2) + "\n");
    }
    const g11Leg = "2026-12-13T07-40-11-000Z";
    const killLeg7c = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      let mfRewrites = 0;
      let committedSeen = false;
      fs.renameSync = (s, d) => {
        const ds = String(d);
        if (ds.endsWith("/tx.json")) committedSeen = true;
        orig.call(fs, s, d);
        if (committedSeen && ds.endsWith("/manifest.json")) {
          mfRewrites++;
          if (mfRewrites === 3) process.exit(137);
        }
      };
      createGenerationSnapshot(${JSON.stringify(tgtLeg7c)}, ${JSON.stringify(ov)}, ${JSON.stringify(g11Leg)});
    `;
    assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", killLeg7c], { encoding: "utf8" }).status, 137);
    recoverInterruptedTx(tgtLeg7c);
    const legZooms = [];
    for (let k = 0; k < 5; k++) {
      const rb = rollbackLatestGeneration(tgtLeg7c);
      assert.equal(rb.ok, true, `7c64752 backfill kill rollback #${k + 1} failed`);
      legZooms.push(JSON.parse(fs.readFileSync(path.join(tgtLeg7c, "settings.json"), "utf8")).zoom);
    }
    assert.deepEqual(legZooms, [10, 9, 8, 7, 6], "reverse-order seq backfill must keep exact 10 -> 9 -> 8 -> 7 -> 6 rollback order on mid-backfill SIGKILL");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA48 (Round-27): legacy 7c64752 clock-rollback upgrade preserves known legacy latest tip during rollback and pruning", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca48-"));
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// demo\n");

    const stripToLegacy7c = (gensRoot, ids) => {
      for (const id of ids) {
        const p = path.join(gensRoot, id, "manifest.json");
        const m = JSON.parse(fs.readFileSync(p, "utf8"));
        delete m.seq;
        delete m.parentGenId;
        fs.writeFileSync(p, JSON.stringify(m, null, 2) + "\n");
      }
    };

    // 1. 3 legacy 7c64752 snapshots with clock rollback timestamps 10 -> 12 -> 11 (latest=11), then upgrade with 4th snapshot:
    // consecutive rollbacks MUST restore zoom 3 -> 2 -> 1 -> 0 (never skipping known previous gen 11)!
    const tgt1 = path.join(tmp, "tgt-7c-3gens");
    fs.mkdirSync(tgt1, { recursive: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const ids3 = [
      "2026-12-13T07-55-10-000Z", // zoom=0 captured
      "2026-12-13T07-55-12-000Z", // zoom=1 captured
      "2026-12-13T07-55-11-000Z", // zoom=2 captured (clock rolled back; legacy latest!)
    ];
    for (let i = 0; i < ids3.length; i++) {
      createGenerationSnapshot(tgt1, ov, ids3[i]);
      fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: i + 1 }) + "\n");
    }
    stripToLegacy7c(path.join(tgt1, "data", "herdr-recovery", "generations"), ids3);
    // Upgrade with 4th snapshot (captures zoom=3, parentGenId = ids3[2] = "...11...")
    createGenerationSnapshot(tgt1, ov, "2026-12-13T07-55-13-000Z");
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 4 }) + "\n");
    const zooms1 = [];
    while (true) {
      const rb = rollbackLatestGeneration(tgt1);
      if (!rb.ok) break;
      zooms1.push(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).zoom);
    }
    assert.deepEqual(zooms1, [3, 2, 1, 0], "rollback must visit known legacy latest (zoom=2) immediately after upgrade (zoom=3)");

    // 2. 10 legacy 7c64752 snapshots where the 10th snapshot (legacy latest!) has timestamp rolled back BEFORE earlier ones,
    // upgraded by 11th snapshot -> first prune MUST keep legacy latest (never delete it) and first two rollbacks restore 10 -> 9!
    const tgt2 = path.join(tmp, "tgt-7c-10gens-prune");
    fs.mkdirSync(tgt2, { recursive: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const ids10 = [
      "2026-12-13T07-56-01-000Z", // #1
      "2026-12-13T07-56-20-000Z", // #2
      "2026-12-13T07-56-21-000Z", // #3
      "2026-12-13T07-56-22-000Z", // #4
      "2026-12-13T07-56-23-000Z", // #5
      "2026-12-13T07-56-24-000Z", // #6
      "2026-12-13T07-56-25-000Z", // #7
      "2026-12-13T07-56-26-000Z", // #8
      "2026-12-13T07-56-27-000Z", // #9
      "2026-12-13T07-56-02-000Z", // #10 (clock rolled back right after #1; legacy latest!)
    ];
    for (let i = 0; i < ids10.length; i++) {
      createGenerationSnapshot(tgt2, ov, ids10[i]);
      fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: i + 1 }) + "\n");
    }
    const gens2 = path.join(tgt2, "data", "herdr-recovery", "generations");
    stripToLegacy7c(gens2, ids10);
    createGenerationSnapshot(tgt2, ov, "2026-12-13T07-56-28-000Z");
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 11 }) + "\n");
    assert.equal(fs.existsSync(path.join(gens2, ids10[9], "manifest.json")), true, "first prune MUST NOT delete known legacy latest tip");
    const rbA = rollbackLatestGeneration(tgt2);
    assert.equal(rbA.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2, "settings.json"), "utf8")).zoom, 10);
    const rbB = rollbackLatestGeneration(tgt2);
    assert.equal(rbB.ok, true);
    assert.equal(rbB.genId, ids10[9], "second rollback must hit preserved legacy latest tip");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2, "settings.json"), "utf8")).zoom, 9);

    // 3. Round-28: 2 legacy 7c64752 snapshots with clock rollback 12 -> 11 (latest=11, no baseline.json),
    // upgraded by 3rd snapshot -> migrated baseline.json MUST source from true earliest gen 12 (zoom=0), NOT latest gen 11 (zoom=1)!
    const tgt3 = path.join(tmp, "tgt-7c-legacy-baseline");
    fs.mkdirSync(tgt3, { recursive: true });
    fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const ids2 = [
      "2026-12-13T07-57-12-000Z", // #1 (true earliest, zoom=0)
      "2026-12-13T07-57-11-000Z", // #2 (clock rolled back, zoom=1, legacy latest!)
    ];
    for (let i = 0; i < ids2.length; i++) {
      createGenerationSnapshot(tgt3, ov, ids2[i]);
      fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: i + 1 }) + "\n");
    }
    const gens3 = path.join(tgt3, "data", "herdr-recovery", "generations");
    stripToLegacy7c(gens3, ids2);
    // Remove baseline.json to simulate true pre-baseline 7c64752 target
    fs.unlinkSync(path.join(tgt3, "data", "herdr-recovery", "baseline.json"));
    createGenerationSnapshot(tgt3, ov, "2026-12-13T07-57-13-000Z");
    fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 3 }) + "\n");
    const un3 = uninstallWorkbench(tgt3, ov);
    assert.equal(un3.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt3, "settings.json"), "utf8")).zoom, 0, "migrated legacy baseline must restore true earliest zoom=0, never latest zoom=1");

    // 4. Round-29: direct uninstallWorkbench on a legacy 7c64752 12 -> 11 target (no baseline.json, no upgrade first)
    // MUST also pick true earliest gen 12 (zoom=0), never latest gen 11 (zoom=1)!
    const tgt4 = path.join(tmp, "tgt-7c-direct-uninstall");
    fs.mkdirSync(tgt4, { recursive: true });
    fs.writeFileSync(path.join(tgt4, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    for (let i = 0; i < ids2.length; i++) {
      createGenerationSnapshot(tgt4, ov, ids2[i]);
      fs.writeFileSync(path.join(tgt4, "settings.json"), JSON.stringify({ zoom: i + 1 }) + "\n");
    }
    const gens4 = path.join(tgt4, "data", "herdr-recovery", "generations");
    stripToLegacy7c(gens4, ids2);
    fs.unlinkSync(path.join(tgt4, "data", "herdr-recovery", "baseline.json"));
    const un4 = uninstallWorkbench(tgt4, ov);
    assert.equal(un4.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt4, "settings.json"), "utf8")).zoom, 0, "direct legacy uninstall must restore true earliest zoom=0, never latest zoom=1");

    // 5. Round-30: legacy 7c64752 target where earliest gen 12 lost manifest.json but still holds files/settings.json (zoom=0):
    // BOTH direct uninstallWorkbench AND upgrade createGenerationSnapshot MUST fail closed without deleting files/settings.json!
    const tgt5 = path.join(tmp, "tgt-7c-missing-earliest-mf");
    fs.mkdirSync(tgt5, { recursive: true });
    fs.writeFileSync(path.join(tgt5, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    for (let i = 0; i < ids2.length; i++) {
      createGenerationSnapshot(tgt5, ov, ids2[i]);
      fs.writeFileSync(path.join(tgt5, "settings.json"), JSON.stringify({ zoom: i + 1 }) + "\n");
    }
    const gens5 = path.join(tgt5, "data", "herdr-recovery", "generations");
    stripToLegacy7c(gens5, ids2);
    fs.unlinkSync(path.join(tgt5, "data", "herdr-recovery", "baseline.json"));
    const legacyBackupFile = path.join(gens5, ids2[0], "files", "settings.json");
    fs.mkdirSync(path.dirname(legacyBackupFile), { recursive: true });
    fs.writeFileSync(legacyBackupFile, JSON.stringify({ zoom: 0 }) + "\n");
    fs.unlinkSync(path.join(gens5, ids2[0], "manifest.json"));

    const un5 = uninstallWorkbench(tgt5, ov);
    assert.equal(un5.ok, false, "direct uninstall MUST fail closed when earliest legacy gen is missing manifest.json");
    assert.match(un5.error, /missing manifest\.json/i);
    assert.equal(fs.existsSync(legacyBackupFile), true, "recoverable legacy backup files/settings.json MUST NOT be deleted");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt5, "settings.json"), "utf8")).zoom, 2, "target settings must remain untouched on refused uninstall");
    // Round-31: repeated rejected upgrade retries with changing module files MUST NOT leak unreferenced objects into objects/!
    const objRoot5 = path.join(tgt5, "data", "herdr-recovery", "objects");
    const objCountBefore = fs.existsSync(objRoot5) ? fs.readdirSync(objRoot5).length : 0;
    fs.mkdirSync(path.join(tgt5, "mods", "demo"), { recursive: true });
    for (let attempt = 1; attempt <= 3; attempt++) {
      fs.writeFileSync(path.join(tgt5, "mods", "demo", "main.js"), `// retry-${attempt}\n` + "x".repeat(64 * 1024));
      assert.throws(() => createGenerationSnapshot(tgt5, ov, `2026-12-13T07-57-${14 + attempt}-000Z`), /missing manifest\.json/i, "upgrade baseline migration MUST also fail closed");
      recoverInterruptedTx(tgt5);
    }
    const objCountAfter = fs.existsSync(objRoot5) ? fs.readdirSync(objRoot5).length : 0;
    assert.equal(objCountAfter, objCountBefore, "rejected upgrades must write ZERO unreferenced blobs into objects/");
    assert.equal(fs.existsSync(legacyBackupFile), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA49 (Round-32): failed snapshot writes reclaim captured blobs via GC AND legacy upgrade verifies backup blob integrity before committing baseline", { skip: process.platform === "win32" && "POSIX SIGKILL/EIO test" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca49-"));
  const origWriteFileSync = fs.writeFileSync;
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// demo\n");

    // 1. Repeated EIO on `.pending` write with changing module file MUST NOT leak unreferenced blobs in `objects/`!
    const tgt1 = path.join(tmp, "tgt-pending-gc");
    fs.mkdirSync(path.join(tgt1, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    const objRoot1 = path.join(tgt1, "data", "herdr-recovery", "objects");
    for (let attempt = 1; attempt <= 3; attempt++) {
      fs.writeFileSync(path.join(tgt1, "mods", "demo", "main.js"), `// attempt-${attempt}\n` + "y".repeat(64 * 1024));
      fs.writeFileSync = (p, ...rest) => {
        if (String(p).includes("/.staging-") && String(p).includes(".pending")) {
          throw Object.assign(new Error("EIO staging pending"), { code: "EIO" });
        }
        return origWriteFileSync.call(fs, p, ...rest);
      };
      try {
        assert.throws(() => createGenerationSnapshot(tgt1, ov, `gen-fail-${attempt}`), /EIO/);
      } finally {
        fs.writeFileSync = origWriteFileSync;
      }
      recoverInterruptedTx(tgt1);
    }
    const leftoverObjs = fs.existsSync(objRoot1) ? fs.readdirSync(objRoot1).length : 0;
    assert.equal(leftoverObjs, 0, "failed snapshot writes must reclaim all captured unreferenced blobs");

    // 2. Legacy 7c64752 target with valid manifest.json whose referenced files/settings.json is missing:
    // upgrade MUST fail closed BEFORE writing baseline.json or objects (never commit an uninstallable baseline)!
    const tgt2 = path.join(tmp, "tgt-7c-missing-blob");
    fs.mkdirSync(tgt2, { recursive: true });
    const origSettings = JSON.stringify({ zoom: 0 }) + "\n";
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 1 }) + "\n");
    const gens2 = path.join(tgt2, "data", "herdr-recovery", "generations");
    const legDir2 = path.join(gens2, "2026-12-13T08-10-00-000Z");
    fs.mkdirSync(path.join(legDir2, "files"), { recursive: true });
    const sha0 = crypto.createHash("sha256").update(origSettings).digest("hex");
    fs.writeFileSync(path.join(legDir2, "manifest.json"), JSON.stringify({
      version: 1,
      id: "2026-12-13T08-10-00-000Z",
      createdAt: "2026-12-13T08:10:00.000Z",
      targetDir: tgt2,
      preExisting: [{ rel: "settings.json", type: "file", sha256: sha0, size: Buffer.byteLength(origSettings), mode: 0o644 }],
      absentBefore: ["keys.json"],
      overlayMods: ["demo"],
      trackedMods: ["demo"],
      preExistingMods: [],
      absentModsBefore: ["demo"],
    }, null, 2));
    fs.writeFileSync(path.join(gens2, "latest"), "2026-12-13T08-10-00-000Z\n");
    // files/settings.json intentionally missing!
    assert.throws(
      () => createGenerationSnapshot(tgt2, ov, "2026-12-13T08-11-00-000Z"),
      /Missing backup object|backup missing or corrupted/i,
      "upgrade MUST refuse to synthesize baseline from legacy gen missing its backup blob"
    );
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "baseline.json")), false, "no broken baseline.json written");
    const objRoot2 = path.join(tgt2, "data", "herdr-recovery", "objects");
    assert.equal(fs.existsSync(objRoot2) ? fs.readdirSync(objRoot2).length : 0, 0, "no orphaned objects written");
  } finally {
    fs.writeFileSync = origWriteFileSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA50 (Round-33): storeBlob self-heals corrupted objects, mid-capture SIGKILL reclaims blobs on recovery, and createdObjects cleanup works despite another corrupt manifest", { skip: process.platform === "win32" && "POSIX SIGKILL test" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca50-"));
  const origWriteFileSync = fs.writeFileSync;
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// demo\n");

    // 1. Corrupted existing object for settings.json MUST be self-healed by storeBlob on new snapshot so interrupted install rolls back cleanly!
    const tgt1 = path.join(tmp, "tgt-corrupt-blob");
    fs.mkdirSync(tgt1, { recursive: true });
    const s1 = JSON.stringify({ zoom: 1 }) + "\n";
    fs.writeFileSync(path.join(tgt1, "settings.json"), s1);
    createGenerationSnapshot(tgt1, ov, "gen-1");
    const sha1 = crypto.createHash("sha256").update(s1).digest("hex");
    const blobPath1 = path.join(tgt1, "data", "herdr-recovery", "objects", sha1);
    fs.writeFileSync(blobPath1, "CORRUPTED_BYTES");
    // New transactional install snapshots unchanged settings.json -> self-heals blobPath1 atomically!
    createGenerationSnapshot(tgt1, ov, "gen-2", { beginInstallTx: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 2 }) + "\n");
    const rec1 = recoverInterruptedTx(tgt1);
    assert.equal(rec1.recovered, true);
    assert.equal(rec1.action, "compensated-install");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).zoom, 1, "self-healed blob must restore zoom:1 cleanly");

    // 2. Mid-capture SIGKILL (right after renaming new blob into objects/, BEFORE creating `.staging-*`) ->
    // recoverInterruptedTx runs fail-closed GC so repeated crashes leave ZERO leaked objects!
    const tgt2 = path.join(tmp, "tgt-midcap-sigkill");
    fs.mkdirSync(path.join(tgt2, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    fs.writeFileSync(path.join(tgt2, "mods", "demo", "main.js"), "// base\n");
    createGenerationSnapshot(tgt2, ov, "gen-base");
    const objRoot2 = path.join(tgt2, "data", "herdr-recovery", "objects");
    const baseCount2 = fs.readdirSync(objRoot2).length;
    for (let attempt = 1; attempt <= 3; attempt++) {
      fs.writeFileSync(path.join(tgt2, "mods", "demo", "main.js"), `// midcap-${attempt}\n` + "z".repeat(64 * 1024));
      const killMidCap = `
        import fs from "node:fs";
        import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
        const orig = fs.renameSync;
        fs.renameSync = (s, d) => {
          orig.call(fs, s, d);
          if (String(d).startsWith(${JSON.stringify(objRoot2 + path.sep)})) process.exit(137);
        };
        createGenerationSnapshot(${JSON.stringify(tgt2)}, ${JSON.stringify(ov)}, "gen-kill-${attempt}");
      `;
      assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", killMidCap], { encoding: "utf8" }).status, 137);
      recoverInterruptedTx(tgt2);
    }
    assert.equal(fs.readdirSync(objRoot2).length, baseCount2, "mid-capture SIGKILL recovery must reclaim all unreferenced objects");

    // 3. Another committed generation has a corrupted manifest.json (causing fail-closed GC to return 0),
    // yet repeated failed snapshot writes (`.pending` EIO) MUST still clean up all newly created blobs via `createdObjects`!
    const tgt3 = path.join(tmp, "tgt-corrupt-mf-eio");
    fs.mkdirSync(path.join(tgt3, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    fs.writeFileSync(path.join(tgt3, "mods", "demo", "main.js"), "// base\n");
    createGenerationSnapshot(tgt3, ov, "gen-good");
    fs.writeFileSync(path.join(tgt3, "data", "herdr-recovery", "generations", "gen-good", "manifest.json"), "{CORRUPT");
    const objRoot3 = path.join(tgt3, "data", "herdr-recovery", "objects");
    const baseCount3 = fs.readdirSync(objRoot3).length;
    for (let attempt = 1; attempt <= 3; attempt++) {
      fs.writeFileSync(path.join(tgt3, "mods", "demo", "main.js"), `// fail-corrupt-${attempt}\n` + "q".repeat(64 * 1024));
      fs.writeFileSync = (p, ...rest) => {
        if (String(p).includes("/.staging-") && String(p).includes(".pending")) {
          throw Object.assign(new Error("EIO pending"), { code: "EIO" });
        }
        return origWriteFileSync.call(fs, p, ...rest);
      };
      try {
        assert.throws(() => createGenerationSnapshot(tgt3, ov, `gen-err-${attempt}`), /EIO/);
      } finally {
        fs.writeFileSync = origWriteFileSync;
      }
      recoverInterruptedTx(tgt3);
    }
    assert.equal(fs.readdirSync(objRoot3).length, baseCount3, "createdObjects cleanup must leave 0 leaked blobs even when an older manifest is corrupt");
  } finally {
    fs.writeFileSync = origWriteFileSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA51 (Round-34): storeBlob EACCES never misclassifies committed blobs as new, .created-objects reclaims mid-capture SIGKILL blobs under EIO/corrupt manifest, and renameSync EIO unlinks .tmp.*", { skip: process.platform === "win32" && "POSIX SIGKILL/EACCES test" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca51-"));
  const origLstatSync = fs.lstatSync;
  const origReadFileSync = fs.readFileSync;
  const origRenameSync = fs.renameSync;
  const origWriteFileSync = fs.writeFileSync;
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// demo\n");

    // 1. EACCES on objRoot during storeBlob existence check MUST fail closed and NEVER add existing committed blob to createdObjects!
    const tgt1 = path.join(tmp, "tgt-eacces-blob");
    fs.mkdirSync(tgt1, { recursive: true });
    const s1 = JSON.stringify({ zoom: 1 }) + "\n";
    fs.writeFileSync(path.join(tgt1, "settings.json"), s1);
    createGenerationSnapshot(tgt1, ov, "gen-a");
    const sha1 = crypto.createHash("sha256").update(s1).digest("hex");
    const blob1 = path.join(tgt1, "data", "herdr-recovery", "objects", sha1);
    let eaccesFired = false;
    fs.lstatSync = (p, ...rest) => {
      if (!eaccesFired && String(p) === blob1) {
        eaccesFired = true;
        throw Object.assign(new Error("EACCES obj search"), { code: "EACCES" });
      }
      return origLstatSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => createGenerationSnapshot(tgt1, ov, "gen-b"), /EACCES/);
    } finally {
      fs.lstatSync = origLstatSync;
    }
    assert.equal(eaccesFired, true);
    assert.equal(fs.existsSync(blob1), true, "committed gen-a blob MUST NOT be deleted on EACCES");
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ zoom: 9 }) + "\n");
    const rb1 = rollbackLatestGeneration(tgt1);
    assert.equal(rb1.ok, true, `gen-a rollback must succeed: ${rb1.error || ""}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).zoom, 1);

    // 2. Mid-capture SIGKILL followed by (a) transient EIO on historical manifest during recovery AND (b) permanently corrupt manifest:
    // `.created-objects` reclaims every newly captured blob immediately so objects/ NEVER grows!
    for (const mode of ["transient-eio", "permanent-corrupt"]) {
      const tgt2 = path.join(tmp, `tgt-sigkill-${mode}`);
      fs.mkdirSync(path.join(tgt2, "mods", "demo"), { recursive: true });
      fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
      fs.writeFileSync(path.join(tgt2, "mods", "demo", "main.js"), "// base\n");
      createGenerationSnapshot(tgt2, ov, "gen-base");
      const baseMf2 = path.join(tgt2, "data", "herdr-recovery", "generations", "gen-base", "manifest.json");
      if (mode === "permanent-corrupt") fs.writeFileSync(baseMf2, "{CORRUPT");
      const objRoot2 = path.join(tgt2, "data", "herdr-recovery", "objects");
      const baseCount2 = fs.readdirSync(objRoot2).length;
      for (let attempt = 1; attempt <= 3; attempt++) {
        fs.writeFileSync(path.join(tgt2, "mods", "demo", "main.js"), `// ${mode}-${attempt}\n` + "m".repeat(32 * 1024));
        const k2 = `
          import fs from "node:fs";
          import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
          const orig = fs.renameSync;
          fs.renameSync = (s, d) => {
            orig.call(fs, s, d);
            if (String(d).startsWith(${JSON.stringify(objRoot2 + path.sep)})) process.exit(137);
          };
          createGenerationSnapshot(${JSON.stringify(tgt2)}, ${JSON.stringify(ov)}, "gen-kill-${attempt}");
        `;
        assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", k2], { encoding: "utf8" }).status, 137);
        if (mode === "transient-eio") {
          let hit = false;
          fs.readFileSync = (p, ...rest) => {
            if (!hit && String(p) === baseMf2) { hit = true; throw Object.assign(new Error("EIO hist mf"), { code: "EIO" }); }
            return origReadFileSync.call(fs, p, ...rest);
          };
          try {
            recoverInterruptedTx(tgt2);
          } finally {
            fs.readFileSync = origReadFileSync;
          }
          recoverInterruptedTx(tgt2);
        } else {
          recoverInterruptedTx(tgt2);
        }
      }
      assert.equal(fs.readdirSync(objRoot2).length, baseCount2, `${mode}: objects/ must stay at baseline count ${baseCount2}`);
    }

    // 3. renameSync EIO on object write with valid baseline + corrupt older manifest:
    // MUST immediately unlink `.tmp.*` so objects/ NEVER accumulates `.tmp.*` files!
    const tgt3 = path.join(tmp, "tgt-rename-tmp-eio");
    fs.mkdirSync(path.join(tgt3, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ zoom: 0 }) + "\n");
    fs.writeFileSync(path.join(tgt3, "mods", "demo", "main.js"), "// base\n");
    createGenerationSnapshot(tgt3, ov, "gen-old");
    fs.writeFileSync(path.join(tgt3, "data", "herdr-recovery", "generations", "gen-old", "manifest.json"), "{CORRUPT");
    const objRoot3 = path.join(tgt3, "data", "herdr-recovery", "objects");
    const baseCount3 = fs.readdirSync(objRoot3).length;
    for (let attempt = 1; attempt <= 3; attempt++) {
      fs.writeFileSync(path.join(tgt3, "mods", "demo", "main.js"), `// rename-eio-${attempt}\n` + "r".repeat(32 * 1024));
      fs.renameSync = (s, d) => {
        if (String(d).startsWith(objRoot3 + path.sep)) {
          throw Object.assign(new Error("EIO obj rename"), { code: "EIO" });
        }
        return origRenameSync.call(fs, s, d);
      };
      try {
        assert.throws(() => createGenerationSnapshot(tgt3, ov, `gen-ren-${attempt}`), /EIO/);
      } finally {
        fs.renameSync = origRenameSync;
      }
      recoverInterruptedTx(tgt3);
    }
    const entries3 = fs.readdirSync(objRoot3);
    assert.equal(entries3.length, baseCount3, "renameSync EIO must leave 0 leaked .tmp.* files in objects/");
    assert.equal(entries3.some((f) => f.includes(".tmp.")), false, "no .tmp.* files may remain in objects/");
  } finally {
    fs.lstatSync = origLstatSync;
    fs.readFileSync = origReadFileSync;
    fs.renameSync = origRenameSync;
    fs.writeFileSync = origWriteFileSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA52 (Round-35): fail-closed commit .created-objects unlink, uchg/trash never deletes retried live blobs, and EIO preserves retry log", { skip: process.platform === "win32" && "POSIX SIGKILL/uchg test" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca52-"));
  const origUnlinkSync = fs.unlinkSync;
  const origReadFileSync = fs.readFileSync;
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// demo\n");

    // 1. Finding 1: EIO on `.created-objects` unlink during commit MUST fail closed (NOT silently leave `.created-objects`),
    //    AND even if a pruned generation in `.trash-*` carried a stale `.created-objects`, recovery MUST NEVER delete shared live blobs!
    const tgt1 = path.join(tmp, "tgt-commit-eio-prune");
    fs.mkdirSync(tgt1, { recursive: true });
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ v: 1 }) + "\n");
    createGenerationSnapshot(tgt1, ov, "gen-01");
    const sharedSettings = JSON.stringify({ v: 2, shared: true }) + "\n";
    fs.writeFileSync(path.join(tgt1, "settings.json"), sharedSettings);
    const sharedSha = crypto.createHash("sha256").update(sharedSettings).digest("hex");
    createGenerationSnapshot(tgt1, ov, "gen-02", { beginInstallTx: true });
    const gen02CreatedLog = path.join(tgt1, "data", "herdr-recovery", "generations", "gen-02", ".created-objects");
    assert.equal(fs.existsSync(gen02CreatedLog), true);

    let eioCommitHit = false;
    fs.unlinkSync = (p, ...rest) => {
      if (!eioCommitHit && String(p) === gen02CreatedLog) {
        eioCommitHit = true;
        throw Object.assign(new Error("EIO commit created-objects unlink"), { code: "EIO" });
      }
      return origUnlinkSync.call(fs, p, ...rest);
    };
    try {
      assert.throws(() => commitInstallTx(tgt1, "gen-02"), /EIO/);
    } finally {
      fs.unlinkSync = origUnlinkSync;
    }
    assert.equal(eioCommitHit, true);
    assert.equal(fs.existsSync(path.join(tgt1, "data", "herdr-recovery", "tx.json")), true, "committed tx.json must remain for retry");
    const rf1 = recoverInterruptedTx(tgt1);
    assert.equal(rf1.recovered, true);
    assert.equal(rf1.action, "rolled-forward");
    assert.equal(fs.existsSync(gen02CreatedLog), false, ".created-objects MUST be removed on roll-forward");

    // Also prove `.trash-*` wall: even with a planted `.created-objects` on gen-02, pruning gen-02 into `.trash-*` + SIGKILL
    // MUST NEVER delete the shared settings.json blob used by gen-03..gen-11!
    fs.writeFileSync(gen02CreatedLog, `${sharedSha}\n`);
    for (let i = 3; i <= 10; i++) {
      createGenerationSnapshot(tgt1, ov, `gen-${String(i).padStart(2, "0")}`);
    }
    const gensRoot1 = path.join(tgt1, "data", "herdr-recovery", "generations");
    const killPrune = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => {
        orig.call(fs, s, d);
        if (String(s).endsWith("/gen-02") && String(d).includes("/.trash-")) process.exit(137);
      };
      createGenerationSnapshot(${JSON.stringify(tgt1)}, ${JSON.stringify(ov)}, "gen-11");
    `;
    assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", killPrune], { encoding: "utf8" }).status, 137);
    recoverInterruptedTx(tgt1);
    assert.equal(fs.existsSync(path.join(tgt1, "data", "herdr-recovery", "objects", sharedSha)), true, "shared blob MUST survive .trash-* cleanup");
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ v: 999 }) + "\n");
    const rb1 = rollbackLatestGeneration(tgt1);
    assert.equal(rb1.ok, true, `gen-11 rollback must succeed: ${rb1.error || ""}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).v, 2);

    // 2. Finding 2: compensated-snapshot with macOS `uchg` on `.created-objects` (and also EIO -> `.unreclaimed-*`)
    //    followed by retry with identical content MUST NEVER delete the newly committed live blob!
    const tgt2 = path.join(tmp, "tgt-uchg-retry");
    fs.mkdirSync(tgt2, { recursive: true });
    const retrySettings = JSON.stringify({ retrySafe: 42 }) + "\n";
    const retrySha = crypto.createHash("sha256").update(retrySettings).digest("hex");
    fs.writeFileSync(path.join(tgt2, "settings.json"), retrySettings);
    const killSnap2 = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => {
        orig.call(fs, s, d);
        if (String(d).endsWith("/tx.json")) process.exit(137);
      };
      createGenerationSnapshot(${JSON.stringify(tgt2)}, ${JSON.stringify(ov)}, "gen-u1", { beginInstallTx: true });
    `;
    assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", killSnap2], { encoding: "utf8" }).status, 137);
    const u1Log = path.join(tgt2, "data", "herdr-recovery", "generations", "gen-u1", ".created-objects");
    assert.equal(fs.existsSync(u1Log), true);
    if (process.platform === "darwin") {
      assert.equal(spawnSync("chflags", ["uchg", u1Log], { encoding: "utf8" }).status, 0);
    }
    const rec2 = recoverInterruptedTx(tgt2);
    assert.equal(rec2.action, "compensated-snapshot");
    // Retry with identical content and commit:
    createGenerationSnapshot(tgt2, ov, "gen-u2");
    assert.equal(fs.existsSync(path.join(tgt2, "data", "herdr-recovery", "objects", retrySha)), true);
    // Subsequent rollback / recovery must NOT delete retrySha via leftover `.trash-*` log!
    fs.writeFileSync(path.join(tgt2, "settings.json"), JSON.stringify({ retrySafe: 0 }) + "\n");
    const rb2 = rollbackLatestGeneration(tgt2);
    assert.equal(rb2.ok, true, `retry rollback under uchg .trash-* must succeed: ${rb2.error || ""}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2, "settings.json"), "utf8")).retrySafe, 42);

    // 2b. Also prove `.unreclaimed-*` checks live references when retry commits same SHA while EIO delayed reclamation:
    const tgt2b = path.join(tmp, "tgt-unreclaimed-live-ref");
    fs.mkdirSync(tgt2b, { recursive: true });
    fs.writeFileSync(path.join(tgt2b, "settings.json"), retrySettings);
    const killSnap2b = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => {
        orig.call(fs, s, d);
        if (String(d).endsWith("/tx.json")) process.exit(137);
      };
      createGenerationSnapshot(${JSON.stringify(tgt2b)}, ${JSON.stringify(ov)}, "gen-ur1", { beginInstallTx: true });
    `;
    assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", killSnap2b], { encoding: "utf8" }).status, 137);
    const obj2b = path.join(tgt2b, "data", "herdr-recovery", "objects", retrySha);
    let blockUnlink2b = true;
    fs.unlinkSync = (p, ...rest) => {
      if (blockUnlink2b && String(p) === obj2b) throw Object.assign(new Error("EIO obj unlink"), { code: "EIO" });
      return origUnlinkSync.call(fs, p, ...rest);
    };
    try {
      const rec2b = recoverInterruptedTx(tgt2b);
      assert.equal(rec2b.action, "compensated-snapshot");
      // While EIO still delays reclamation, retry commits gen-ur2 referencing retrySha:
      createGenerationSnapshot(tgt2b, ov, "gen-ur2");
    } finally {
      blockUnlink2b = false;
      fs.unlinkSync = origUnlinkSync;
    }
    // Clear EIO and recover -> `.unreclaimed-*` MUST see gen-ur2 references retrySha and preserve it!
    recoverInterruptedTx(tgt2b);
    assert.equal(fs.existsSync(obj2b), true, "live blob adopted by retry MUST NOT be deleted by .unreclaimed-*");
    fs.writeFileSync(path.join(tgt2b, "settings.json"), JSON.stringify({ retrySafe: 0 }) + "\n");
    const rb2b = rollbackLatestGeneration(tgt2b);
    assert.equal(rb2b.ok, true, `gen-ur2 rollback must succeed: ${rb2b.error || ""}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt2b, "settings.json"), "utf8")).retrySafe, 42);

    // 3. Finding 3: Valid baseline + corrupted historical manifest + mid-capture SIGKILL + one-shot EIO on
    //    (a) `.created-objects` read AND (b) new blob unlink MUST preserve `.staging-*` so next recovery reclaims it!
    for (const faultKind of ["read-log", "unlink-obj"]) {
      const tgt3 = path.join(tmp, `tgt-eio-retry-${faultKind}`);
      fs.mkdirSync(path.join(tgt3, "mods", "demo"), { recursive: true });
      fs.writeFileSync(path.join(tgt3, "settings.json"), JSON.stringify({ base: 1 }) + "\n");
      fs.writeFileSync(path.join(tgt3, "mods", "demo", "main.js"), "// base\n");
      createGenerationSnapshot(tgt3, ov, "gen-hist");
      fs.writeFileSync(path.join(tgt3, "data", "herdr-recovery", "generations", "gen-hist", "manifest.json"), "{CORRUPT");
      const objRoot3 = path.join(tgt3, "data", "herdr-recovery", "objects");
      const baseObjs = new Set(fs.readdirSync(objRoot3));
      const payload = `// ${faultKind}\n` + "z".repeat(16 * 1024);
      const newSha = crypto.createHash("sha256").update(payload).digest("hex");
      fs.writeFileSync(path.join(tgt3, "mods", "demo", "main.js"), payload);

      const killCap3 = `
        import fs from "node:fs";
        import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
        const orig = fs.renameSync;
        fs.renameSync = (s, d) => {
          orig.call(fs, s, d);
          if (String(d) === ${JSON.stringify(path.join(objRoot3, newSha))}) process.exit(137);
        };
        createGenerationSnapshot(${JSON.stringify(tgt3)}, ${JSON.stringify(ov)}, "gen-kill-3");
      `;
      assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", killCap3], { encoding: "utf8" }).status, 137);
      assert.equal(fs.existsSync(path.join(objRoot3, newSha)), true);

      let injected = false;
      if (faultKind === "read-log") {
        fs.readFileSync = (p, ...rest) => {
          if (!injected && String(p).endsWith("/.created-objects")) {
            injected = true;
            throw Object.assign(new Error("EIO read .created-objects"), { code: "EIO" });
          }
          return origReadFileSync.call(fs, p, ...rest);
        };
      } else {
        fs.unlinkSync = (p, ...rest) => {
          if (!injected && String(p) === path.join(objRoot3, newSha)) {
            injected = true;
            throw Object.assign(new Error("EIO unlink new blob"), { code: "EIO" });
          }
          return origUnlinkSync.call(fs, p, ...rest);
        };
      }
      try {
        recoverInterruptedTx(tgt3);
      } finally {
        fs.readFileSync = origReadFileSync;
        fs.unlinkSync = origUnlinkSync;
      }
      assert.equal(injected, true, `${faultKind}: fault must have fired`);
      // `.staging-*` MUST still exist after failed reclamation so retry succeeds:
      const gens3After1 = fs.readdirSync(path.join(tgt3, "data", "herdr-recovery", "generations"));
      assert.equal(gens3After1.some((d) => d.startsWith(".staging-")), true, `${faultKind}: .staging-* must stay on disk for retry`);
      // Fault cleared -> second recovery MUST reclaim newSha and clean `.staging-*`!
      recoverInterruptedTx(tgt3);
      assert.equal(fs.existsSync(path.join(objRoot3, newSha)), false, `${faultKind}: second recovery MUST reclaim new blob`);
      assert.equal(fs.readdirSync(objRoot3).length, baseObjs.size, `${faultKind}: objects/ must return to exact baseline count`);
      const gens3After2 = fs.readdirSync(path.join(tgt3, "data", "herdr-recovery", "generations"));
      assert.equal(gens3After2.some((d) => d.startsWith(".staging-") || d.startsWith(".unreclaimed-")), false, `${faultKind}: staging dir must be gone after clean reclaim`);
    }
  } finally {
    fs.unlinkSync = origUnlinkSync;
    fs.readFileSync = origReadFileSync;
    if (process.platform === "darwin") {
      try { spawnSync("chflags", ["-R", "nouchg", tmp], { encoding: "utf8" }); } catch {}
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CA53 (Round-36): delayed .unreclaimed-* fails closed when a newer retry manifest is temporarily corrupt, and self-heal SIGKILL never leaks .tmp.*", { skip: process.platform === "win32" && "POSIX SIGKILL test" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca53-"));
  const origUnlinkSync = fs.unlinkSync;
  try {
    const ov = path.join(tmp, "ov");
    fs.mkdirSync(path.join(ov, "mods", "demo"), { recursive: true });
    fs.writeFileSync(path.join(ov, "mods", "demo", "main.js"), "// demo\n");

    // 1. Finding 1: Delayed `.unreclaimed-*` MUST fail closed when a newer retry generation's manifest
    //    is temporarily corrupt (not in `#pre:` set), preserving the shared object so restoring the manifest rolls back cleanly!
    const tgt1 = path.join(tmp, "tgt-newer-corrupt-mf");
    fs.mkdirSync(tgt1, { recursive: true });
    const sharedSettings = JSON.stringify({ protectMe: 77 }) + "\n";
    const sharedSha = crypto.createHash("sha256").update(sharedSettings).digest("hex");
    fs.writeFileSync(path.join(tgt1, "settings.json"), sharedSettings);
    const killSnap1 = `
      import fs from "node:fs";
      import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
      const orig = fs.renameSync;
      fs.renameSync = (s, d) => {
        orig.call(fs, s, d);
        if (String(d).endsWith("/tx.json")) process.exit(137);
      };
      createGenerationSnapshot(${JSON.stringify(tgt1)}, ${JSON.stringify(ov)}, "gen-fail-1", { beginInstallTx: true });
    `;
    assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", killSnap1], { encoding: "utf8" }).status, 137);
    const obj1 = path.join(tgt1, "data", "herdr-recovery", "objects", sharedSha);
    let blockUnlink1 = true;
    fs.unlinkSync = (p, ...rest) => {
      if (blockUnlink1 && String(p) === obj1) throw Object.assign(new Error("EIO delay unlink"), { code: "EIO" });
      return origUnlinkSync.call(fs, p, ...rest);
    };
    try {
      assert.equal(recoverInterruptedTx(tgt1).action, "compensated-snapshot");
      // Retry commits a new generation reusing sharedSha while `.unreclaimed-*` is still on disk:
      createGenerationSnapshot(tgt1, ov, "gen-retry-2");
    } finally {
      blockUnlink1 = false;
      fs.unlinkSync = origUnlinkSync;
    }
    const gensRoot1 = path.join(tgt1, "data", "herdr-recovery", "generations");
    assert.equal(fs.readdirSync(gensRoot1).some((d) => d.startsWith(".unreclaimed-")), true);
    const retryMfPath = path.join(gensRoot1, "gen-retry-2", "manifest.json");
    const retryMfBackup = fs.readFileSync(retryMfPath, "utf8");
    // Temporarily corrupt the newer retry manifest in 6 distinct ways (JSON syntax, non-hex sha256,
    // uppercase sha256, 1-hex-char flip to nonexistent sha256, swapping to another existing blob sha256,
    // and stripping refsSha256) -> EVERY ONE MUST fail closed and keep sharedSha + `.unreclaimed-*`!
    const otherBlobSha = crypto.createHash("sha256").update("other-existing-blob").digest("hex");
    fs.writeFileSync(path.join(tgt1, "data", "herdr-recovery", "objects", otherBlobSha), "other-existing-blob");
    const flippedHex = (sharedSha[0] === "0" ? "1" : "0") + sharedSha.slice(1);
    const parsedRetryMf = JSON.parse(retryMfBackup);
    const strippedRefsMf = { ...parsedRetryMf };
    delete strippedRefsMf.refsSha256;
    const corruptCases = [
      ["invalid-json", "{"],
      ["non-hex-sha", retryMfBackup.replace(sharedSha, "g" + sharedSha.slice(1))],
      ["uppercase-sha", retryMfBackup.replace(sharedSha, sharedSha.toUpperCase())],
      ["flipped-hex-sha", retryMfBackup.replace(sharedSha, flippedHex)],
      ["swapped-existing-sha", retryMfBackup.replace(sharedSha, otherBlobSha)],
      ["stripped-refs-sha256", JSON.stringify(strippedRefsMf, null, 2)],
    ];
    for (const [label, mutated] of corruptCases) {
      assert.notEqual(mutated, retryMfBackup, `${label} must mutate manifest`);
      fs.writeFileSync(retryMfPath, mutated);
      recoverInterruptedTx(tgt1);
      assert.equal(fs.existsSync(obj1), true, `${label}: shared object adopted by newer generation MUST NOT be deleted`);
      assert.equal(fs.readdirSync(gensRoot1).some((d) => d.startsWith(".unreclaimed-")), true, `${label}: .unreclaimed-* must stay until retry manifest is valid`);
    }
    // Restore the newer manifest byte-for-byte -> recovery finishes cleanly & rollback succeeds!
    fs.writeFileSync(retryMfPath, retryMfBackup);
    recoverInterruptedTx(tgt1);
    assert.equal(fs.existsSync(obj1), true, "shared object must remain intact after restoring manifest");
    assert.equal(fs.readdirSync(gensRoot1).some((d) => d.startsWith(".unreclaimed-")), false, ".unreclaimed-* must be cleaned once retry manifest confirms ownership");
    fs.writeFileSync(path.join(tgt1, "settings.json"), JSON.stringify({ protectMe: 0 }) + "\n");
    const rb1 = rollbackLatestGeneration(tgt1);
    assert.equal(rb1.ok, true, `rollback after restoring manifest must succeed: ${rb1.error || ""}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tgt1, "settings.json"), "utf8")).protectMe, 77);

    // 2. Finding 2: Self-heal SIGKILL after writing `.tmp.*` (before renameSync) with valid baseline + corrupt historical manifest
    //    MUST reclaim `.tmp.*` on every recovery so objects/ count stays strictly constant (never 1 -> 2 -> 3 -> 4)!
    const tgt2 = path.join(tmp, "tgt-selfheal-sigkill-tmp");
    fs.mkdirSync(tgt2, { recursive: true });
    const healSettings = JSON.stringify({ heal: "exact-content" }) + "\n";
    const healSha = crypto.createHash("sha256").update(healSettings).digest("hex");
    fs.writeFileSync(path.join(tgt2, "settings.json"), healSettings);
    createGenerationSnapshot(tgt2, ov, "gen-hist-heal");
    const objRoot2 = path.join(tgt2, "data", "herdr-recovery", "objects");
    const healObjPath = path.join(objRoot2, healSha);
    // Corrupt BOTH the existing object (triggering self-heal) AND the historical manifest (disabling full GC):
    fs.writeFileSync(healObjPath, "CORRUPT-BLOB-DATA");
    fs.writeFileSync(path.join(tgt2, "data", "herdr-recovery", "generations", "gen-hist-heal", "manifest.json"), "{CORRUPT");
    const baseObjCount = fs.readdirSync(objRoot2).length;
    assert.equal(baseObjCount, 1);

    for (let attempt = 1; attempt <= 3; attempt++) {
      const killSelfHeal = `
        import fs from "node:fs";
        import { createGenerationSnapshot } from ${JSON.stringify(path.resolve("scripts/install-lib.mjs"))};
        const orig = fs.writeFileSync;
        fs.writeFileSync = (p, data, opts) => {
          orig.call(fs, p, data, opts);
          if (String(p).startsWith(${JSON.stringify(healObjPath + ".tmp.")})) process.exit(137);
        };
        createGenerationSnapshot(${JSON.stringify(tgt2)}, ${JSON.stringify(ov)}, "gen-heal-${attempt}");
      `;
      assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", killSelfHeal], { encoding: "utf8" }).status, 137);
      recoverInterruptedTx(tgt2);
      const entriesNow = fs.readdirSync(objRoot2);
      assert.equal(entriesNow.length, baseObjCount, `attempt ${attempt}: self-heal SIGKILL must leave 0 leaked .tmp.* files (got ${entriesNow.join(", ")})`);
      assert.equal(entriesNow.some((f) => f.includes(".tmp.")), false);
      assert.equal(fs.existsSync(healObjPath), true, "self-heal tmp cleanup MUST NEVER delete existing object itself");
    }
  } finally {
    fs.unlinkSync = origUnlinkSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

for (const root of ["manifest", "baseline"]) {
  test(`CA54: full GC preserves ${root}-only objects until damaged references are restored`, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca54-"));
    try {
      const tgt = path.join(tmp, "target");
      const ov = path.join(tmp, "overlay");
      const recovery = path.join(tgt, "data/herdr-recovery");
      const gens = path.join(recovery, "generations");
      const settings = path.join(tgt, "settings.json");
      fs.mkdirSync(tgt);
      fs.mkdirSync(path.join(ov, "mods"), { recursive: true });
      fs.writeFileSync(settings, "{}");
      createGenerationSnapshot(tgt, ov, "gen-01");
      const original = root === "manifest" ? settings : path.join(tgt, "mods/late-mod/main.js");
      if (root === "baseline") {
        fs.mkdirSync(path.dirname(original), { recursive: true });
        fs.mkdirSync(path.join(ov, "mods/late-mod"));
        fs.writeFileSync(path.join(ov, "mods/late-mod/main.js"), "installed");
      }
      const content = '{"original":true}';
      const sha = crypto.createHash("sha256").update(content).digest("hex");
      const obj = path.join(recovery, "objects", sha);
      fs.writeFileSync(original, content);
      createGenerationSnapshot(tgt, ov, "gen-02");
      fs.writeFileSync(original, "{\"changed\":true}");
      if (root === "baseline") {
        createGenerationSnapshot(tgt, ov, "gen-03");
        pruneGenerations(gens, 2);
        assert.equal(fs.existsSync(path.join(gens, "gen-02")), false);
      }
      const file = root === "manifest" ? path.join(gens, "gen-02/manifest.json") : path.join(recovery, "baseline.json");
      const raw = fs.readFileSync(file, "utf8");
      const other = crypto.createHash("sha256").update("{}").digest("hex");
      assert.ok(fs.existsSync(path.join(recovery, "objects", other)));
      assert.ok(raw.includes(sha));
      const damaged = JSON.parse(raw.replace(sha, other));
      if (root === "manifest") delete damaged.refsSha256;
      fs.writeFileSync(file, JSON.stringify(damaged));
      pruneGenerations(gens, 10);
      assert.ok(fs.existsSync(obj), `${root} backup lost during GC`);
      if (root === "manifest") {
        createGenerationSnapshot(tgt, ov, "gen-04");
        assert.equal(rollbackLatestGeneration(tgt).ok, true);
      } else {
        assert.throws(() => createGenerationSnapshot(tgt, ov, "gen-04"), /Corrupted baseline/);
      }
      fs.writeFileSync(file, raw);
      const result = root === "manifest" ? rollbackLatestGeneration(tgt) : uninstallWorkbench(tgt, ov);
      assert.equal(result.ok, true, result.error);
      assert.equal(fs.readFileSync(original, "utf8"), content);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("CA55: upgrading a legacy baseline rejects missing originals and retries after repair", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ca55-"));
  try {
    const ov = path.join(tmp, "overlay");
    const tgt = path.join(tmp, "target");
    const settings = path.join(tgt, "settings.json");
    const file = path.join(tgt, "data/herdr-recovery/baseline.json");
    fs.mkdirSync(path.join(ov, "mods"), { recursive: true });
    fs.mkdirSync(tgt);
    fs.writeFileSync(settings, "{}");
    createGenerationSnapshot(tgt, ov, "first");
    const legacy = JSON.parse(fs.readFileSync(file, "utf8"));
    legacy.version = 1;
    delete legacy.refsSha256;
    const raw = JSON.stringify(legacy);
    const entry = legacy.paths["settings.json"].entry;
    entry.sha256 = "0".repeat(64);
    const damaged = JSON.stringify(legacy);
    fs.writeFileSync(file, damaged);
    fs.writeFileSync(settings, '{"updated":true}');
    assert.throws(() => createGenerationSnapshot(tgt, ov, "second"), /Corrupted baseline backup/);
    assert.equal(fs.readFileSync(file, "utf8"), damaged);
    fs.writeFileSync(file, raw);
    createGenerationSnapshot(tgt, ov, "second");
    assert.match(JSON.parse(fs.readFileSync(file, "utf8")).refsSha256, /^[0-9a-f]{64}$/);
    assert.equal(uninstallWorkbench(tgt, ov).ok, true);
    assert.equal(fs.readFileSync(settings, "utf8"), "{}");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
