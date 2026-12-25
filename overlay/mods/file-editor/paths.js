// Paths of either kind, `/` or `\`.

export const normSlash = (p) => String(p ?? "").replace(/\\/g, "/");

// With / between folders and none at the end. Only in a path of Windows is a backslash not a letter of a name.
export const slashed = (p) => (/^(?:[a-z]:|\\\\)/i.test(String(p ?? "")) ? normSlash(p) : String(p ?? "")).replace(/\/+$/, "");

export function pathBase(p) {
  const s = slashed(p);
  const i = s.lastIndexOf("/");
  return i >= 0 ? s.slice(i + 1) : s;
}

export function pathParent(p) {
  const s = slashed(p);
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
