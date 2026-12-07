// Pure, zero-dependency project folder tree builder & flattener for git-panel Changes.

const cmpName = (a, b) => {
  const al = a.toLowerCase(), bl = b.toLowerCase();
  return al < bl ? -1 : al > bl ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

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
    return {
      type: "dir",
      name: `${node.name}/${only.name}`,
      path: only.path,
      dirs: only.dirs,
      files: only.files,
      fileCount: only.fileCount,
      add: only.add,
      del: only.del,
      paths: only.paths,
      stagePaths: only.stagePaths,
    };
  }

  let fileCount = files.length, add = 0, del = 0;
  const paths = [], stagePaths = [];
  for (const d of dirs) {
    fileCount += d.fileCount;
    add += d.add;
    del += d.del;
    for (const p of d.paths) paths.push(p);
    for (const p of d.stagePaths) stagePaths.push(p);
  }
  for (const f of files) {
    add += f.file.add > 0 ? f.file.add : 0;
    del += f.file.del > 0 ? f.file.del : 0;
    paths.push(f.file.path);
    if (f.file.mark !== "!") stagePaths.push(f.file.path);
  }
  return { type: "dir", name: node.name, path: node.path, dirs, files, fileCount, add, del, paths, stagePaths };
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
        out.push({
          type: "dir",
          key,
          path: n.path,
          name: n.name,
          depth,
          collapsed,
          fileCount: n.fileCount,
          add: n.add,
          del: n.del,
          paths: n.paths,
          stagePaths: n.stagePaths,
        });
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
