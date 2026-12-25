// Differential oracle & invariant property tests for git-panel/git.js against real git check-ref-format.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  READ,
  ago,
  hash,
  initials,
  logArgs,
  nameError,
  parseLog,
  parseNameStatus,
  parseNumstat,
  parseRefs,
  parseStashes,
  parseStatus,
  stashArgs,
} from "../overlay/mods/git-panel/git.js";

function gitRefValid(name) {
  // Use full refname check (`refs/heads/<name>`) plus `--branch` for `-` leading dash;
  // `--branch @` expands `@` to current HEAD in git, while `refs/heads/@` rejects bare `@`.
  const r1 = spawnSync("git", ["check-ref-format", `refs/heads/${name}`], { encoding: "utf8" });
  if (r1.status !== 0) return false;
  if (name === "@") return false;
  const r2 = spawnSync("git", ["check-ref-format", "--branch", name], { encoding: "utf8" });
  return r2.status === 0;
}

// GR1 [CE-15]: nameError agrees with real `git check-ref-format --branch` across valid & adversarial ref names
test("GR1 [CE-15]: nameError rejects all invalid git branch names including @, /.hidden, .lock/ and accepts valid ones", () => {
  const invalid = [
    "@",
    "foo/.bar",
    ".hidden",
    "foo.lock",
    "foo.lock/bar",
    "a..b",
    "a@{b}",
    "-leading-dash",
    "/leading-slash",
    "trailing-slash/",
    "double//slash",
    "trailing.",
    "has space",
    "has\ttab",
    "bad~1",
    "bad^2",
    "bad:ref",
    "bad?ref",
    "bad*ref",
    "bad[ref",
    "bad\\ref",
  ];
  for (const name of invalid) {
    assert.equal(gitRefValid(name), false, `git oracle should reject ${JSON.stringify(name)}`);
    const err = nameError(name);
    assert.ok(typeof err === "string" && err.length > 0, `nameError must reject ${JSON.stringify(name)}`);
  }

  const valid = [
    "main",
    "feat/docview-v2",
    "fix/123-tie-break",
    "release/v1.2.3",
    "user/feature_branch",
    "a/b/c/d",
    "at@sign",
    "lock.not-suffix",
  ];
  for (const name of valid) {
    assert.equal(gitRefValid(name), true, `git oracle should accept ${JSON.stringify(name)}`);
    assert.equal(nameError(name), null, `nameError must accept ${JSON.stringify(name)}`);
  }
  assert.equal(nameError(""), "");
});

test("GR1b: the person's own Git settings change nothing in the commits that are read", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gr1b-")), env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(dir, "none"), GIT_CONFIG_NOSYSTEM: "1" };
  const git = (args, input) => execFileSync("git", args, { cwd: dir, env, input, stdio: ["pipe", "pipe", "ignore"] });
  try {
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.name", "a"]); git(["config", "user.email", "a@b"]);
    fs.writeFileSync(path.join(dir, "f"), "1"); git(["add", "."]); git(["commit", "-qm", "première 提交"]);
    fs.writeFileSync(path.join(dir, "f"), "2"); git(["stash", "push", "-qm", "贮藏 é"]);
    // A commit with a signature: Git calls the program to check it, and shows what that says.
    const raw = git(["cat-file", "commit", "HEAD"]).toString().replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n");
    git(["update-ref", "refs/heads/main", git(["hash-object", "-t", "commit", "-w", "--stdin"], raw).toString().trim()]);
    const read = () => [parseLog(git([...READ, ...logArgs(10)]).toString()).map((c) => c.subject), parseStashes(git([...READ, ...stashArgs]).toString()).map((s) => s.subject)];
    const plain = read();
    assert.deepEqual(plain, [["première 提交"], ["On main: 贮藏 é"]]);
    for (const [name, value] of [["log.showSignature", "true"], ["i18n.logOutputEncoding", "GBK"], ["color.ui", "always"], ["log.decorate", "full"], ["log.date", "iso"], ["format.pretty", "oneline"]]) git(["config", name, value]);
    assert.deepEqual(read(), plain);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// GR2: parseStatus, parseLog, parseRefs, parseStashes, parseNumstat, parseNameStatus round-trip invariants
test("GR2: git parsers handle spaces, conflicts, detached HEAD, typechanges, and binary numstats cleanly", () => {
  const statusText = [
    "# branch.oid abcdef123456",
    "# branch.head feat/my-branch",
    "# branch.upstream origin/feat/my-branch",
    "# branch.ab +3 -2",
    "1 M. N... 100644 100644 100644 aaa bbb src/staged file.js",
    "1 .M N... 100644 100644 100644 aaa bbb src/unstaged file.js",
    "1 AT N... 100644 100644 120000 aaa bbb src/both.js",
    "u UU N... 100644 100644 100644 100644 aaa bbb ccc src/conflict file.js",
    "? docs/new report.md",
  ].join("\0") + "\0";
  const st = parseStatus(statusText);
  assert.equal(st.branch, "feat/my-branch");
  assert.equal(st.ahead, 3);
  assert.equal(st.behind, 2);
  assert.deepEqual(st.staged, [
    { path: "src/staged file.js", mark: "M" },
    { path: "src/both.js", mark: "A" },
  ]);
  assert.deepEqual(st.unstaged, [
    { path: "src/unstaged file.js", mark: "M" },
    { path: "src/both.js", mark: "M" },
    { path: "src/conflict file.js", mark: "!" },
    { path: "docs/new report.md", mark: "U" },
  ]);

  const logText = "sha1\x1fp1 p2\x1fAlice\x1f1700000000\x1fMerge PR\x1e\nsha2\x1f\x1fBob\x1f1699999000\x1fInitial\x1e";
  const logs = parseLog(logText);
  assert.equal(logs.length, 2);
  assert.deepEqual(logs[0].parents, ["p1", "p2"]);
  assert.deepEqual(logs[1].parents, []);

  const refsText = [
    "refs/heads/main\x1fsha1\x1f\x1forigin/main\x1f[ahead 2, behind 1]\x1f1700000000\x1forigin\x1frefs/heads/main\x1fY\x1fInit\x1e",
    "refs/remotes/team/origin/dev\x1fsha2\x1f\x1f\x1f\x1f1700000001\x1f\x1f\x1f\x1fDev\x1e",
    "refs/remotes/origin/HEAD\x1fsha1\x1f\x1f\x1f\x1f1700000001\x1f\x1f\x1f\x1fHEAD\x1e",
    "refs/tags/v1.0\x1ftagobj\x1fsha1\x1f\x1f\x1f1700000002\x1f\x1f\x1f\x1fRelease\x1e",
  ].join("\n");
  const refs = parseRefs(refsText, ["team/origin", "origin"]);
  assert.equal(refs.heads[0].ahead, 2);
  assert.equal(refs.heads[0].behind, 1);
  assert.equal(refs.heads[0].checkedOut, true);
  assert.equal(refs.remotes.length, 1);
  assert.equal(refs.remotes[0].remote, "team/origin");
  assert.equal(refs.remotes[0].branch, "dev");
  assert.equal(refs.tags[0].sha, "sha1");

  const stashes = parseStashes("stash@{0}\x1fsha9\x1f1700000000\x1fWIP on main\x1e");
  assert.equal(stashes[0].index, 0);

  const num = parseNumstat("12\t4\tsrc/a.js\0-\t-\timg/logo.png\0");
  assert.deepEqual(num["src/a.js"], { add: 12, del: 4, binary: false });
  assert.deepEqual(num["img/logo.png"], { add: 0, del: 0, binary: true });

  const ns = parseNameStatus("T\0link.txt\0A\0new.txt\0");
  assert.deepEqual(ns, [{ mark: "M", path: "link.txt" }, { mark: "A", path: "new.txt" }]);

  assert.equal(initials("Ada Lovelace"), "AL");
  assert.equal(initials("dependabot[bot]"), "DE");
  assert.equal(ago(1000, 1030), "now");
  assert.notEqual(hash("abc"), hash("abd"));
});
