// What a person set for Git at the terminal changes nothing in what the Git views read, show and stage.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cx, dice, GitDiff, gitEnv, panel, posix, read, repo, settle, shown, spaces, tmp, W } from "./git-local-harness.mjs";

const SETTINGS = {
  "diff.suppressBlankEmpty": ["true"], "diff.interHunkContext": ["1", "4", "20"], "diff.indentHeuristic": ["false"], "diff.submodule": ["log", "diff"], "diff.context": ["0", "1", "12"],
  "diff.noprefix": ["true"], "diff.mnemonicPrefix": ["true"], "diff.renames": ["copies", "false"], "diff.colorMoved": ["zebra"], "diff.wordRegex": ["."], "diff.relative": ["true"], "diff.statNameWidth": ["3"],
  "color.ui": ["always"], "color.diff": ["always"], "color.status": ["always"], "color.branch": ["always"], "log.showSignature": ["true"], "log.date": ["iso", "relative"], "log.decorate": ["full"], "log.abbrevCommit": ["true"],
  "log.showRoot": ["false"], "log.follow": ["true"], "format.pretty": ["oneline", "fuller"], "i18n.logOutputEncoding": ["GBK", "latin1"], "core.quotePath": ["true"], "core.abbrev": ["4"], "core.pager": ["false"],
  "status.short": ["true"], "status.branch": ["true"], "status.showStash": ["true"], "status.renames": ["copies"], "status.relativePaths": ["false"], "status.showUntrackedFiles": ["no", "normal"], "status.submoduleSummary": ["true"],
  "column.ui": ["always"], "stash.showPatch": ["true"], "stash.showIncludeUntracked": ["true"], "tag.sort": ["-refname"], "branch.sort": ["-committerdate"], "advice.statusHints": ["false"],
};

test("GC1: whatever a person set for Git, every commit, file, line and hunk is the same", posix, async () => {
  const blocks = (n, of = "f") => Array.from({ length: n }, (_, i) => `def ${of}${i}\n  body ${i}\n\n  more ${i}\nend\n\n`).join(""), r = repo(3, () => "提交 é");
  const files = { "blank 工作.rb": blocks(9), "near.txt": Array.from({ length: 40 }, (_, i) => `${i % 5 ? i : ""}\n`).join(""), "moved.txt": blocks(5, "g"), "gone.txt": "1\n2\n" };
  for (const [name, text] of Object.entries(files)) r.put(name, text);
  fs.mkdirSync(path.join(r.root, "lib"));
  const lib = (...args) => execFileSync("git", args, { cwd: path.join(r.root, "lib"), env: gitEnv, stdio: "pipe" });
  lib("init", "-q"); lib("commit", "-q", "--allow-empty", "-m", "one");
  r.git("add", "-A"); r.commit("签名 ü");
  // A commit with a signature: Git calls a program to check it, and shows what that says.
  const signed = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: r.root, env: gitEnv, encoding: "utf8", input: `${r.git("cat-file", "commit", "HEAD")}\n`.replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n") }).trim();
  r.git("reset", "-q", "--soft", signed);
  r.put("gone.txt", "stashed é\n"); r.git("stash", "push", "-q", "-m", "贮藏 é");
  lib("commit", "-q", "--allow-empty", "-m", "two");
  r.git("mv", "moved.txt", "in/moved here.txt"); r.put("new/deep file.txt", "\nx\n\n");
  r.put("blank 工作.rb", files["blank 工作.rb"].replace("def f4", "def f4\n  body new\n\n  more new\nend\n\ndef f4").replace("body 7", "body seven")); r.put("near.txt", files["near.txt"].replace("\n11\n", "\neleven\n").replace("\n19\n", "\nnineteen\n").replace("\n31\n", "\n"));
  const config = path.join(tmp, "their config"), index = r.git("write-tree"), gpg = path.join(tmp, "gpg");
  fs.writeFileSync(gpg, "#!/bin/sh\necho 'gpg: Signature made é' >&2\nexit 1\n", { mode: 0o755 });
  // Everything the views have, as they have it.
  const look = async (on, d) => {
    const p = await panel(), out = { panel: shown(p), docs: {} };
    await read(p);
    out.commits = p.baseCommits.map((c) => [c.sha, c.subject, c.author, c.at ?? c.time, c.parents]); out.stashes = p.stashes.map((s) => [s.sha, s.subject]); out.files = [p.status.staged, p.status.unstaged];
    for (const sel of [{ kind: "commit", sha: p.baseCommits[0].sha }, { kind: "stash", sha: p.stashes[0].sha }]) { p.pick(sel); p.render(cx); await settle(); out[sel.kind] = p.details.get(sel.sha); }
    p.close();
    const v = new GitDiff(); v.init({}, cx);
    v.take({ root: r.root, on, source: { kind: "work" }, path: "near.txt", group: "unstaged" }, cx); await settle();
    out.list = v.groups.map((g) => [g.id, g.files]);
    for (const [group, list] of out.list) for (const f of list) {
      v.take({ root: r.root, on, source: { kind: "work" }, path: f.path, group }, cx); await settle();
      out.docs[`${group} ${f.path}`] = [v.doc.hunks, v.doc.note, v.doc.binary, v.doc.stage?.patches];
    }
    // A hunk is staged, whichever.
    const hunk = d.n(3);
    v.take({ root: r.root, on, source: { kind: "work" }, path: "near.txt", group: "unstaged" }, cx); await settle();
    v.stageHunk(v.doc, hunk, cx); await settle();
    out.staged = [v.actionError, r.git("show", ":near.txt")];
    r.git("read-tree", index);
    v.close();
    return out;
  };
  const was = gitEnv.GIT_CONFIG_GLOBAL;
  let here = null;
  try {
    for (const on of [null, "box"]) {
      spaces([r.root, on]);
      const plain = await look(on, dice(1));
      assert.deepEqual(plain, here ??= plain, "over SSH it is what it is here");
      assert.deepEqual([plain.commits.length, plain.files[1].map((f) => f.path), plain.docs["unstaged near.txt"][0].length, plain.staged[0]], [4, ["blank 工作.rb", "lib", "near.txt", "new/deep file.txt"], 3, null], on);
      for (let seed = 1; seed <= 2; seed++) {
        const d = dice(seed + (on ? 100 : 0)), set = Object.entries(SETTINGS).filter(() => d.chance(0.6)).map(([name, values]) => [name, d.one(values)]);
        fs.writeFileSync(config, `[gpg]\n\tprogram = ${gpg}\n${set.map(([name, value]) => { const [head, key] = name.split("."); return `[${head}]\n\t${key} = ${value}\n`; }).join("")}`);
        gitEnv.GIT_CONFIG_GLOBAL = config;
        spaces([r.root, on]);
        const got = await look(on, dice(1)), where = `seed ${seed}, ${on ?? "here"}: ${set.map((s) => s.join("=")).join(" ")}`;
        for (const [name, value] of Object.entries(plain)) assert.deepEqual(got[name], value, `${where}: ${name}`);
        gitEnv.GIT_CONFIG_GLOBAL = was;
      }
    }
  } finally { gitEnv.GIT_CONFIG_GLOBAL = was; }
});
