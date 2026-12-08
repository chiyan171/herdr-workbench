// Pure, zero-dependency project folder tree builder & flattener for git-panel Changes.

const cmpName = (a, b) => {
  const al = a.toLowerCase(), bl = b.toLowerCase();
  return al < bl ? -1 : al > bl ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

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

function attachLazyPaths(obj, node) {
  Object.defineProperties(obj, {
    paths: { enumerable: false, get() { return collectNodePaths(node, false); } },
    stagePaths: { enumerable: false, get() { return collectNodePaths(node, true); } },
  });
  return obj;
}

function sortAndCompact(node) {
  const dirs = [];
  for (const child of node.dirs.values()) {
    dirs.push(sortAndCompact(child));
  }
  dirs.sort((a, b) => cmpName(a.name, b.name));
  const files = node.files.slice().sort((a, b) => cmpName(a.name, b.name));

  // Compact single-child empty directory chains (e.g. src/components/ui)
  if (node.path && files.length === 0 && dirs.length === 1) {
    const only = dirs[0];
    const compacted = {
      type: "dir",
      name: `${node.name}/${only.name}`,
      path: only.path,
      dirs: only.dirs,
      files: only.files,
      fileCount: only.fileCount,
      stageableCount: only.stageableCount,
      add: only.add,
      del: only.del,
    };
    return attachLazyPaths(compacted, compacted);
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
  const built = { type: "dir", name: node.name, path: node.path, dirs, files, fileCount, stageableCount, add, del };
  return attachLazyPaths(built, built);
}

export function buildChangeTree(files) {
  if (!Array.isArray(files) || files.length === 0) return [];
  const root = { type: "dir", name: "", path: "", dirs: new Map(), files: [] };
  const seen = new Set();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!f?.path || seen.has(f.path)) continue;
    seen.add(f.path);
    const parts = f.path.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    let cur = root;
    let acc = "";
    for (let j = 0; j < parts.length - 1; j++) {
      const seg = parts[j];
      acc = acc ? `${acc}/${seg}` : seg;
      let next = cur.dirs.get(seg);
      if (!next) {
        next = { type: "dir", name: seg, path: acc, dirs: new Map(), files: [] };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    cur.files.push({ type: "file", name: parts[parts.length - 1], file: f });
  }
  const built = sortAndCompact(root);
  return [...built.dirs, ...built.files];
}

export function flattenChangeTree(nodes, collapsedSet = null, scopePrefix = "") {
  const out = [];
  if (!Array.isArray(nodes) || nodes.length === 0) return out;
  const walk = (list, depth) => {
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (n.type === "dir") {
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
        }, n));
        if (!collapsed) {
          if (n.dirs.length) walk(n.dirs, depth + 1);
          if (n.files.length) walk(n.files, depth + 1);
        }
      } else {
        out.push({
          type: "file",
          key: `f:${scopePrefix}${n.file.path}`,
          file: n.file,
          name: n.name,
          depth,
        });
      }
    }
  };
  walk(nodes, 0);
  return out;
}

export function collectDirKeys(nodes, scopePrefix = "") {
  const keys = [];
  if (!Array.isArray(nodes) || nodes.length === 0) return keys;
  const walk = (list) => {
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (n.type !== "dir") continue;
      keys.push(`d:${scopePrefix}${n.path}`);
      if (n.dirs.length) walk(n.dirs);
    }
  };
  walk(nodes);
  return keys;
}
