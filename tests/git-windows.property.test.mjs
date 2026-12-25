// On Windows there is no sh, env, head or stat: the Git views ask git alone, and get and do the same as on a Mac. The disk and git are those of
// this computer; that it is Windows is only said. What only a real Windows shows is not here.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cx, dice, lines, panel, posix, read, repo, settle, spaces, W } from "./git-local-harness.mjs";

test("GP5: with any number of branches and tags, on Windows too, the graph has the newest commits of all of them", posix, async () => {
  const d = dice(9), r = repo(3000), all = lines(r.git("rev-list", "main")), head = all[1500];
  r.git("update-ref", "refs/heads/main", head); r.git("reset", "-q", "--hard");
  for (const count of [d.n(300), 401 + d.n(200), 1200]) {
    // Tags on commits that the branch does not have.
    const some = all.slice(0, 1499).filter(() => d.chance(count / 1499));
    fs.writeFileSync(path.join(r.root, ".git/packed-refs"), `# pack-refs with: peeled fully-peeled sorted\n${some.map((sha, i) => `${sha} refs/tags/t${String(i).padStart(5, "0")}\n`).join("")}`);
    r.git("reset", "-q", "--soft", head);
    spaces([r.root]); W.platform = "windows"; W.programs = [];
    try {
      const p = await panel(), truth = lines(r.git("rev-list", "--date-order", "HEAD", "--branches", "--tags")), where = `seed 9: ${some.length} tags`;
      await read(p);
      for (let i = 0; i < 3; i++) {
        const got = p.baseCommits.map((c) => c.sha);
        assert.deepEqual(got, truth.slice(0, got.length), `${where}, page ${i}`);
        assert.ok(got.length >= Math.min(truth.length, 200 * (i + 1)), `${where}: ${got.length}`);
        assert.ok(Math.max(...W.ran.map(([, args]) => args.reduce((n, a) => n + a.length + 3, 0))) < 32767, `${where}: more than Windows starts`);
        p.loadMore(cx); await settle();
      }
      p.close();
    } finally { W.platform = "macos"; }
  }
});
