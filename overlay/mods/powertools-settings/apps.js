import { config, defaultPresetIds, presets } from "./app-config.js";

export const presetIds = Object.keys(presets);
export const defaultEnabledIds = [...defaultPresetIds];
export const defaultDisabledIds = presetIds.filter((id) => !defaultPresetIds.includes(id));
export const appId = entry => typeof entry === "string" ? entry : entry.id;
export const appLabel = entry => typeof entry === "string" ? (presets[entry]?.label ?? entry) : entry.label;

export function readApps(text) {
  let doc;
  if (text == null) doc = { apps: [...defaultEnabledIds], disabledApps: [...defaultDisabledIds] };
  else {
    try { doc = JSON.parse(text); } catch (e) { throw new Error(`Invalid JSON in external-apps.json: ${e?.message ?? e}`); }
  }
  // Keep the authored entries. The launcher expands them into platform-specific plans for execution.
  if (!Array.isArray(doc?.apps) || (doc.disabledApps !== undefined && !Array.isArray(doc.disabledApps))) {
    throw new Error("Expected an apps list and an optional disabledApps list.");
  }
  const seen = new Set();
  const cleanList = (list) => {
    const out = [];
    let droppedRetired = false;
    for (const item of list) {
      if (typeof item === "string" && !Object.hasOwn(presets, item)) {
        droppedRetired = true;
        continue;
      }
      const id = typeof item === "string" ? item : item?.id;
      if (typeof id === "string" && seen.has(id)) continue;
      if (typeof id === "string") seen.add(id);
      out.push(item);
    }
    return { out, droppedRetired };
  };
  const cleanApps = cleanList(doc.apps);
  const cleanDisabled = cleanList(doc.disabledApps ?? []);
  let nextApps = cleanApps.out;
  let nextDisabled = cleanDisabled.out;
  if (nextApps.length === 0 && cleanApps.droppedRetired) {
    nextApps = [...defaultEnabledIds];
    const enabledSet = new Set(nextApps);
    nextDisabled = nextDisabled.filter((item) => !enabledSet.has(appId(item)));
  }
  const cleaned = { ...doc, apps: nextApps, ...(doc.disabledApps !== undefined ? { disabledApps: nextDisabled } : {}) };
  config(JSON.stringify({ apps: [...cleaned.apps, ...(cleaned.disabledApps ?? [])] }));
  return cleaned;
}

export function inactive(doc, platform = null) {
  const disabled = doc.disabledApps ?? [];
  const ids = new Set([...doc.apps, ...disabled].map(appId));
  const combined = [...disabled, ...presetIds.filter(id => !ids.has(id))];
  if (!platform) return combined;
  return combined.filter((entry) => {
    if (typeof entry !== "string") return true;
    const preset = presets[entry];
    return !preset || Boolean(preset.launch?.[platform]);
  });
}

export function toggle(doc, entry, on) {
  const without = list => list.filter(item => appId(item) !== appId(entry));
  return { ...doc, apps: on ? [...doc.apps, entry] : without(doc.apps),
    disabledApps: on ? without(doc.disabledApps ?? []) : [...(doc.disabledApps ?? []), entry] };
}

export function move(doc, index, step) {
  const apps = [...doc.apps];
  if (index < 0 || index >= apps.length || index + step < 0 || index + step >= apps.length) return doc;
  apps.splice(index + step, 0, apps.splice(index, 1)[0]);
  return { ...doc, apps };
}

export function saveLauncher(doc, original, entry) {
  if (!original) return { ...doc, apps: [...doc.apps, entry] };
  const replace = list => list.map(item => appId(item) === appId(original) ? entry : item);
  return { ...doc, apps: replace(doc.apps), disabledApps: replace(doc.disabledApps ?? []) };
}

export function launcher(original, platform, fields) {
  const entry = { ...original, id: fields.id.trim(), label: fields.label.trim(),
    targets: ["file", "folder"].filter(t => fields[t]), launch: { ...original?.launch } };
  const extensions = fields.extensions.split(",").map(s => s.trim()).filter(Boolean);
  if (extensions.length) entry.extensions = extensions;
  else delete entry.extensions;
  const lines = value => value.split(/\r?\n/).filter(s => s.length);
  const program = fields.program.trim();
  if (fields.bundle) entry.launch[platform] = { bundle: program };
  else {
    const at = lines(fields.at);
    entry.launch[platform] = { command: program, args: lines(fields.args), ...(at.length ? { at } : {}) };
  }
  return entry;
}

export function slugifyAppId(name, existingIds = new Set()) {
  const taken = existingIds instanceof Set ? existingIds : new Set(existingIds);
  let base = String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!base || base === "default" || base === "reveal") {
    let h = 2166136261;
    const s = String(name ?? "app");
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    base = `app-${(h >>> 0).toString(16).slice(0, 6)}`;
  }
  let cand = base, n = 2;
  while (taken.has(cand) || cand === "default" || cand === "reveal") { cand = `${base}-${n++}`; }
  return cand;
}

export function parseInstalledAppsOutput(stdout) {
  const seen = new Set();
  const out = [];
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [rawName = "", rawBundle = "", rawPath = ""] = line.split("\t");
    const name = rawName.trim();
    const bundle = rawBundle.trim();
    const appPath = rawPath.trim();
    if (!name || !bundle) continue;
    const key = bundle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, bundle, path: appPath });
  }
  out.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return out;
}

function entryBundles(entry) {
  if (typeof entry === "string") {
    const p = presets[entry];
    return (p?.launch?.macos ?? []).map((s) => s?.bundle).filter(Boolean).map((s) => s.toLowerCase());
  }
  const b = entry?.launch?.macos?.bundle;
  return b ? [String(b).toLowerCase()] : [];
}

export function addInstalledApp(doc, installed) {
  const bundleLow = String(installed?.bundle ?? "").trim().toLowerCase();
  const name = String(installed?.name ?? "").trim();
  if (!bundleLow || !name) return doc;
  // Already enabled? No-op
  if (doc.apps.some((e) => entryBundles(e).includes(bundleLow))) return doc;
  // In disabledApps? Enable it
  const inDisabled = (doc.disabledApps ?? []).find((e) => entryBundles(e).includes(bundleLow));
  if (inDisabled) return toggle(doc, inDisabled, true);
  // Matches a built-in preset? Enable that preset ID
  const presetMatch = presetIds.find((id) => entryBundles(id).includes(bundleLow));
  if (presetMatch) return toggle(doc, presetMatch, true);
  const allIds = new Set([...doc.apps, ...(doc.disabledApps ?? []), ...presetIds].map(appId));
  const id = slugifyAppId(name, allIds);
  const entry = {
    id,
    label: name,
    targets: ["file", "folder"],
    launch: { macos: { bundle: installed.bundle.trim(), name } },
  };
  return { ...doc, apps: [...doc.apps, entry] };
}
