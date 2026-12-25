// The folder path of a pane header under "hide names".
import { norm, project } from "./alias.js";

// A folder path, for a pane header: home is `~`; else `~/<fake project>`, named after the segment
// that is the space's real name when there is one (then `/…` when the folder is deeper), else after
// the last segment. No real segment is ever shown.
export function path(cwd, home, spaceName) {
  if (!cwd) return "";
  const trim = (p) => String(p ?? "").replace(/\/+$/, "");
  const c = trim(cwd), h = trim(home);
  if (c === "" || c === h || c === "~") return "~";
  const segs = c.split("/").filter(Boolean);
  if (!segs.length) return "~";
  const want = norm(spaceName);
  let at = -1;
  if (want && want !== "~") for (let i = segs.length - 1; i >= 0; i--) if (norm(segs[i]) === want) { at = i; break; }
  if (at >= 0) return `~/${project(segs[at])}${at < segs.length - 1 ? "/…" : ""}`;
  return `~/${project(segs[segs.length - 1])}`;
}
