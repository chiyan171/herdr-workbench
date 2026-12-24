// Pure, zero-dependency project folder tree builder & flattener for git-panel Changes.

// By name, whatever its case. Herdr's engine sorts plain strings some ten times faster than with a
// comparator, and this one runs over every changed file.
function byName(nodes) {
  const at = new Map();
  for (const n of nodes) at.set(`${n.name.toLowerCase()}\0${n.name}`, n);
  return [...at.keys()].sort().map((key) => at.get(key));
}

export function collectNodePaths(node, stageableOnly = false) {
  if (!node) return [];
  const cacheField = stageableOnly ? "_stagePaths" : "_paths";
  if (node[cacheField]) return node[cacheField];
  const out = [];
  const stack = [node];
  while (stack.length) {
    const cur = stack.pop();
    if (cur.files) {
      for (let i = 0; i < cur.files.length; i++) {
        const f = cur.files[i].file;
        if (!stageableOnly || f.mark !== "!") out.push(f.path);
      }
    }
    if (cur.dirs) {
      for (let i = cur.dirs.length - 1; i >= 0; i--) stack.push(cur.dirs[i]);
    }
  }
  node[cacheField] = out;
  return out;
}

// For a folder and for its row. They may not hold what holds them, as a getter made for each would:
// Herdr's engine frees at once what nothing refers to, but what is in a circle stays, and seven lists
// of 50000 files fill its memory.
const LAZY_PATHS = {
  paths: { enumerable: false, get() { return collectNodePaths(this, false); } },
  stagePaths: { enumerable: false, get() { return collectNodePaths(this, true); } },
};
const attachLazyPaths = (obj) => Object.defineProperties(obj, LAZY_PATHS);

function sortAndCompact(node) {
  const dirs = byName([...node.dirs.values()].map(sortAndCompact));
  const files = byName(node.files);

  // Compact single-child empty directory chains (e.g. src/components/ui)
  if (node.path && files.length === 0 && dirs.length === 1) {
    const only = dirs[0];
    return attachLazyPaths({
      type: "dir",
      name: `${node.name}/${only.name}`,
      path: only.path,
      dirs: only.dirs,
      files: only.files,
      fileCount: only.fileCount,
      stageableCount: only.stageableCount,
      add: only.add,
      del: only.del,
    });
  }

  let fileCount = files.length, stageableCount = 0, add = 0, del = 0;
  for (let i = 0; i < dirs.length; i++) {
    const d = dirs[i];
    fileCount += d.fileCount;
    stageableCount += d.stageableCount;
    add += d.add;
    del += d.del;
  }
  for (let i = 0; i < files.length; i++) {
    const ff = files[i].file;
    if (ff.add > 0) add += ff.add;
    if (ff.del > 0) del += ff.del;
    if (ff.mark !== "!") stageableCount++;
  }
  return attachLazyPaths({ type: "dir", name: node.name, path: node.path, dirs, files, fileCount, stageableCount, add, del });
}

export function buildChangeTree(files) {
  if (!Array.isArray(files) || files.length === 0) return [];
  const root = { type: "dir", name: "", path: "", dirs: new Map(), files: [] };
  const folder = (path) => {
    let cur = root;
    let acc = "";
    for (const seg of path.split("/")) {
      if (!seg) continue;
      acc = acc ? `${acc}/${seg}` : seg;
      let next = cur.dirs.get(seg);
      if (!next) {
        next = { type: "dir", name: seg, path: acc, dirs: new Map(), files: [] };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    return cur;
  };
  const seen = new Set(), folders = new Map();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!f?.path || seen.has(f.path)) continue;
    seen.add(f.path);
    const end = f.path.endsWith("/") ? f.path.length - 1 : f.path.length; // a repository in this one
    const cut = f.path.lastIndexOf("/", end - 1) + 1;
    if (cut >= end) continue;
    const dir = f.path.slice(0, cut);
    if (!folders.has(dir)) folders.set(dir, folder(dir));
    folders.get(dir).files.push({ type: "file", name: f.path.slice(cut, end), file: f });
  }
  const built = sortAndCompact(root);
  return [...built.dirs, ...built.files];
}

// This and the next call themselves, not a function inside them: that one would hold itself, and so
// the rows (see LAZY_PATHS).
export function flattenChangeTree(nodes, collapsedSet = null, scopePrefix = "", depth = 0, out = []) {
  for (const n of Array.isArray(nodes) ? nodes : []) {
    if (n.type !== "dir") {
      out.push({
        type: "file",
        key: `f:${scopePrefix}${n.file.path}`,
        file: n.file,
        name: n.name,
        depth,
      });
      continue;
    }
    const key = `d:${scopePrefix}${n.path}`;
    const collapsed = Boolean(collapsedSet?.has(key));
    out.push(attachLazyPaths({
      type: "dir",
      key,
      path: n.path,
      name: n.name,
      depth,
      collapsed,
      fileCount: n.fileCount,
      stageableCount: n.stageableCount ?? n.fileCount,
      add: n.add,
      del: n.del,
      dirs: n.dirs,
      files: n.files,
    }));
    if (collapsed) continue;
    flattenChangeTree(n.dirs, collapsedSet, scopePrefix, depth + 1, out);
    flattenChangeTree(n.files, collapsedSet, scopePrefix, depth + 1, out);
  }
  return out;
}

export function collectDirKeys(nodes, scopePrefix = "", keys = []) {
  for (const n of Array.isArray(nodes) ? nodes : []) {
    if (n.type !== "dir") continue;
    keys.push(`d:${scopePrefix}${n.path}`);
    collectDirKeys(n.dirs, scopePrefix, keys);
  }
  return keys;
}
