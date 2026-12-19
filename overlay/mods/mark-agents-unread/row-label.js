// What an Agents row says first: the session's title. Agents often end a title with
// " - <folder>" or " | <space>" ("修复故障 - records"); the row already says its space
// (muted, after the title) or sits under its space's header, so that tail only repeats it.

const norm = (s) => String(s ?? "").trim().toLowerCase();

// The last folder of a path, "/" or "\" separated, trailing separators ignored.
export function base(path) {
  const s = String(path ?? "").replace(/[\\/]+$/, "");
  return s.slice(Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\")) + 1);
}

// Drops trailing " - x" / " | x" / " · x" / " — x" / " – x" while x is one of `repeats`
// (case and outer spaces ignored). The separator needs a space on both sides, so
// "git-herdr" stays whole; the head is never empty, so a title never disappears.
export function tidyTitle(title, repeats = []) {
  let out = String(title ?? "").trim();
  const known = new Set(repeats.map(norm).filter(Boolean));
  if (!known.size) return out;
  for (;;) {
    const m = /^(.*\S)\s+[-|·—–]\s+(.*\S)$/u.exec(out);
    if (!m || !known.has(norm(m[2]))) return out;
    out = m[1];
  }
}
