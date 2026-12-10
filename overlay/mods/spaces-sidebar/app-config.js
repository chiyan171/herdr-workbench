// External app presets and validation, shared by the settings dialog and the three menus.
const DEFAULT = "default", REVEAL = "reveal";
export const labels = { macos: "Reveal in Finder", windows: "Show in File Explorer", linux: "Show in File Manager" };
const code = { command: "code", args: ["{repo}", "{path}"], at: ["{repo}", "--goto", "{path}:{line}:{column}"] };
export const presets = {
  vscode: { id: "vscode", label: "VS Code", targets: ["file", "folder"], launch: {
    macos: [code, { bundle: "com.microsoft.VSCode", name: "Visual Studio Code", repo: true }], linux: [code], windows: [code],
  } },
  obsidian: { id: "obsidian", label: "Obsidian", targets: ["file", "folder"], launch: {
    macos: [{ bundle: "md.obsidian", name: "Obsidian" }], linux: [{ protocol: "obsidian" }], windows: [{ protocol: "obsidian" }],
  } },
  textedit: { id: "textedit", label: "TextEdit", targets: ["file"], launch: {
    macos: [{ bundle: "com.apple.TextEdit", name: "TextEdit" }],
  } },
};
export const defaultPresetIds = ["vscode"];
export const defaults = defaultPresetIds.map((id) => presets[id]);

const words = (list) => Array.isArray(list) && list.every((s) => typeof s === "string" && s.length > 0);

export function config(text) {
  if (text === null) return defaults;
  let parsed;
  try { parsed = JSON.parse(text); } catch (e) { throw new Error(`Invalid JSON: ${e?.message ?? e}`); }
  const { apps } = parsed ?? {};
  if (!Array.isArray(apps)) throw new Error('Expected an "apps" array');
  const ids = new Set([DEFAULT, REVEAL]);
  const out = [];
  let skippedRetired = false;
  for (let i = 0; i < apps.length; i++) {
    const entry = apps[i];
    if (typeof entry === "string" && !Object.hasOwn(presets, entry)) {
      skippedRetired = true;
      continue;
    }
    const preset = typeof entry === "string" ? presets[entry] : null;
    const { id, label, targets, launch, extensions } = preset ?? entry ?? {};
    if (typeof id !== "string" || !/^[\w-]+$/.test(id) || ids.has(id)) throw new Error(`Entry ${i + 1} needs a unique app ID or a preset name`);
    ids.add(id);
    if (preset) { out.push(preset); continue; }
    if (typeof label !== "string" || !label.trim() || !words(targets) || !targets.length || targets.some((t) => t !== "file" && t !== "folder")) {
      throw new Error(`${id} needs a label and at least one target, file or folder`);
    }
    if (extensions !== undefined && (!words(extensions) || extensions.some((s) => !s.startsWith(".")))) throw new Error(`${id} needs extensions starting with a dot`);
    if (!launch || typeof launch !== "object" || !Object.keys(launch).length) throw new Error(`${id} needs a launch entry for at least one OS`);
    const plans = Object.entries(launch).map(([os, spec]) => {
      if (!Object.hasOwn(labels, os) || !spec) throw new Error(`${id} has an invalid launch platform`);
      if (os === "macos" && typeof spec.bundle === "string" && spec.bundle && !spec.command) {
        return [os, [{ bundle: spec.bundle, ...(typeof spec.name === "string" && spec.name.trim() ? { name: spec.name.trim() } : {}) }]];
      }
      if (typeof spec.command !== "string" || !spec.command.trim() || !words(spec.args) || (spec.at !== undefined && !words(spec.at))) throw new Error(`${id} needs a command and an arguments array for ${os}`);
      return [os, [{ command: spec.command, args: spec.args, at: spec.at }]];
    });
    out.push({ id, label: label.trim(), targets, extensions: extensions?.map((s) => s.toLowerCase()), launch: Object.fromEntries(plans) });
  }
  return out.length === 0 && skippedRetired ? defaults : out;
}
