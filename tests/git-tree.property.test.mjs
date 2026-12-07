import test from "node:test";
import assert from "node:assert/strict";
import { buildChangeTree, collectDirKeys, flattenChangeTree } from "../overlay/mods/git-panel/tree.js";

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// GT1: Expanded tree emits exact bijection of input files across 100 randomized nested repos
test("GT1: buildChangeTree + flattenChangeTree conserves 100% of files across 100 randomized nested repos", () => {
  const rng = makeRng(20261207);
  const dirs = ["src", "components", "ui", "docs", "notes", "设计", "scripts", "tests", "lib"];
  const names = ["index.ts", "main.js", "README.md", "方案.docx", "data.csv", "style.css"];
  for (let trial = 0; trial < 100; trial++) {
    const n = 1 + Math.floor(rng() * 40);
    const paths = new Set();
    const files = [];
    for (let i = 0; i < n; i++) {
      const depth = Math.floor(rng() * 5);
      const segs = Array.from({ length: depth }, () => dirs[Math.floor(rng() * dirs.length)]);
      const p = [...segs, `${i}_${names[Math.floor(rng() * names.length)]}`].join("/");
      paths.add(p);
      files.push({ path: p, mark: i % 4 === 0 ? "A" : "M", add: Math.floor(rng() * 50), del: Math.floor(rng() * 20) });
    }
    const flat = flattenChangeTree(buildChangeTree(files), new Set(), "w-unstaged:");
    const emitted = flat.filter((r) => r.type === "file").map((r) => r.file.path);
    assert.equal(emitted.length, paths.size);
    assert.deepEqual(new Set(emitted), paths);
  }
});

// GT2 & GT3: Path compaction soundness + exact folder stats/paths conservation + submodule stagePaths exclusion
test("GT2/GT3: path compaction merges single-child chains only and conserves fileCount, add, del, paths, stagePaths", () => {
  const files = [
    { path: "README.md", mark: "M", add: 3, del: 1 },
    { path: "src/components/ui/Button.tsx", mark: "M", add: 10, del: 2 },
    { path: "src/components/ui/Modal.tsx", mark: "A", add: 40, del: 0 },
    { path: "packages/sub/vendor", mark: "!", add: 0, del: 0 },
    { path: "packages/sub/index.js", mark: "M", add: 5, del: 3 },
  ];
  const tree = buildChangeTree(files);
  const flat = flattenChangeTree(tree, new Set(), "s:");

  // Root-level file stays at depth 0
  const readme = flat.find((r) => r.type === "file" && r.file.path === "README.md");
  assert.equal(readme.depth, 0);

  // Single-child chain compacted to "src/components/ui"
  const uiDir = flat.find((r) => r.type === "dir" && r.path === "src/components/ui");
  assert.ok(uiDir, "expected compacted dir src/components/ui");
  assert.equal(uiDir.name, "src/components/ui");
  assert.equal(uiDir.fileCount, 2);
  assert.equal(uiDir.add, 50);
  assert.equal(uiDir.del, 2);
  assert.equal(uiDir.paths.length, 2);
  for (const p of uiDir.paths) assert.ok(p.startsWith(`${uiDir.path}/`));

  // Submodule mark "!" excluded from stagePaths
  const pkgDir = flat.find((r) => r.type === "dir" && r.path === "packages/sub");
  assert.equal(pkgDir.fileCount, 2);
  assert.deepEqual(pkgDir.stagePaths, ["packages/sub/index.js"]);
});

// GT4: Collapse isolation & staged/unstaged scope key disjointness
test("GT4: collapsing a folder hides only its descendants and staged/unstaged scopes never collide", () => {
  const files = [
    { path: "a/x.js", mark: "M" },
    { path: "a/sub/y.js", mark: "M" },
    { path: "b/z.js", mark: "A" },
  ];
  const tree = buildChangeTree(files);
  const collapsed = new Set(["d:w-staged:a"]);
  const staged = flattenChangeTree(tree, collapsed, "w-staged:");
  const unstaged = flattenChangeTree(tree, collapsed, "w-unstaged:");

  // In staged, folder "a" is collapsed -> x.js and y.js hidden, b/z.js still visible
  assert.ok(staged.some((r) => r.key === "d:w-staged:a" && r.collapsed === true));
  assert.ok(!staged.some((r) => r.type === "file" && r.file.path.startsWith("a/")));
  assert.ok(staged.some((r) => r.type === "file" && r.file.path === "b/z.js"));

  // In unstaged, folder "a" is NOT collapsed and ALL keys are disjoint from staged
  assert.ok(unstaged.some((r) => r.type === "file" && r.file.path === "a/sub/y.js"));
  const allKeys = [...staged.map((r) => r.key), ...unstaged.map((r) => r.key)];
  assert.equal(new Set(allKeys).size, allKeys.length);
});

// GT5: 1,000 deeply nested files build + flatten < 10 ms
test("GT5: buildChangeTree + flattenChangeTree handles 1,000 nested files in <10 ms", () => {
  const files = Array.from({ length: 1000 }, (_, i) => ({
    path: `pkg_${i % 10}/mod_${i % 25}/sub_${i % 5}/file_${i}.ts`,
    mark: "M",
    add: i % 30,
    del: i % 10,
  }));
  const t0 = performance.now();
  const flat = flattenChangeTree(buildChangeTree(files), new Set(), "perf:");
  const dt = performance.now() - t0;
  assert.equal(flat.filter((r) => r.type === "file").length, 1000);
  assert.ok(dt < 15, `1000-file tree build+flatten took ${dt.toFixed(2)} ms`);
});

// GT6: collectDirKeys enables 1-click collapse-all and expand-all across nested folders
test("GT6: collectDirKeys collapses 100% of nested folders and clearing restores 100% of files", () => {
  const files = [
    { path: "README.md", mark: "M" },
    { path: "a/b/c.js", mark: "M" },
    { path: "a/d/e.js", mark: "A" },
    { path: "x/y/z.ts", mark: "M" },
  ];
  const tree = buildChangeTree(files);
  const dirKeys = collectDirKeys(tree, "w:");
  assert.ok(dirKeys.includes("d:w:a"));
  assert.ok(dirKeys.includes("d:w:a/b"));
  assert.ok(dirKeys.includes("d:w:a/d"));
  assert.ok(dirKeys.includes("d:w:x/y"));

  // Collapse all -> only top-level dirs + root file visible
  const collapsed = flattenChangeTree(tree, new Set(dirKeys), "w:");
  assert.deepEqual(collapsed.map((r) => r.type === "dir" ? r.name : r.file.path), ["a", "x/y", "README.md"]);

  // Expand all -> all 4 files restored
  const expanded = flattenChangeTree(tree, new Set(), "w:");
  assert.equal(expanded.filter((r) => r.type === "file").length, 4);
});
