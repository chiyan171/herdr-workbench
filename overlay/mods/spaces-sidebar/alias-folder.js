// The name of a sidebar folder under "hide names".
import { hash, norm } from "./alias.js";

const FOLDERS = [
  "Clients", "Tools", "Lab", "Personal", "Infra", "Archive", "Sites", "Experiments", "Libraries", "Services",
  "Sandbox", "Work", "Studio", "Ops", "Research", "Design", "Docs", "Apps", "Backends", "Frontends",
  "Data", "Scripts", "Playground", "Learning", "Plugins", "Templates", "Mobile", "Games", "Hardware", "Notes",
  "Ideas", "Forks", "Demos", "Prototypes", "Utilities", "Websites", "Themes", "Integrations", "Internal", "Later",
];

// A sidebar folder's name. `taken`: names already given to other folders, to avoid: the next free
// one in a stable order, else a number.
export function folder(name, taken) {
  const s = norm(name);
  if (s === "") return "";
  const start = hash(s, 0x7f01) % FOLDERS.length;
  for (let i = 0; i < FOLDERS.length; i++) {
    const f = FOLDERS[(start + i) % FOLDERS.length];
    if (!taken || !taken.has(f)) return f;
  }
  for (let n = 2; ; n++) {
    const f = `${FOLDERS[start]} ${n}`;
    if (!taken.has(f)) return f;
  }
}
