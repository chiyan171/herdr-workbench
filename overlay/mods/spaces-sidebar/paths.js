// Paths of either kind, `/` or `\`.

export const normSlash = (p) => String(p ?? "").replace(/\\/g, "/");
export const isAbsPath = (p) => /^(?:[/~]|[a-zA-Z]:[\\/])/.test(String(p ?? ""));

export function pathBase(p) {
  const s = normSlash(p).replace(/\/+$/, "");
  const i = s.lastIndexOf("/");
  return i >= 0 ? s.slice(i + 1) : s;
}

export function pathParent(p) {
  const s = normSlash(p).replace(/\/+$/, "");
  const i = s.lastIndexOf("/");
  if (i < 0) return "";
  if (i === 0) return "/";
  const out = s.slice(0, i);
  return /^[a-zA-Z]:$/.test(out) ? `${out}/` : out;
}

export function pathUnder(root, rel) {
  const r = String(root ?? "");
  if (!rel) return r;
  if (!r) return rel;
  const sep = r.includes("\\") && !r.includes("/") ? "\\" : "/";
  const cleanRel = sep === "\\" ? String(rel).replace(/\//g, "\\") : String(rel);
  return r.endsWith("/") || r.endsWith("\\") ? `${r}${cleanRel}` : `${r}${sep}${cleanRel}`;
}
