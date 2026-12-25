// Pure Agent Launch Profile data model, validation, and argv builder.
// Zero Herdr/GPUI dependencies — 100% testable under Node.

export const DEFAULT_PROFILES = [
  { id: "claude-default", name: "Claude Code", command: "claude", args: [], env: {}, badge: "Claude", builtin: true },
  { id: "claude-opus", name: "Claude · Opus", command: "claude", args: ["--model", "opus"], env: {}, badge: "Claude", builtin: true },
  { id: "claude-sonnet", name: "Claude · Sonnet", command: "claude", args: ["--model", "sonnet"], env: {}, badge: "Claude", builtin: true },
  { id: "codex-default", name: "Codex CLI", command: "codex", args: [], env: {}, badge: "Codex", builtin: true },
  { id: "agy-default", name: "Antigravity (agy)", command: "agy", args: [], env: {}, badge: "AGY", builtin: true },
  { id: "opencode-default", name: "OpenCode", command: "opencode", args: [], env: {}, badge: "OpenCode", builtin: true },
];

/** `win`: a backslash is part of a path there (C:\\tools, \\\\box\\share) and only keeps a quote from being one. */
export function splitArgs(raw, win = /(^|[\s"'=])([A-Za-z]:\\|\\\\[\w.-]+\\)/.test(raw)) {
  const s = String(raw ?? "").trim();
  if (!s) return [];
  const out = [];
  let cur = "", quote = null, esc = false, quoted = false; // '' is an argument too
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === "\\" && quote !== "'" && (!win || /["']/.test(s[i + 1]))) { esc = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; quoted = true; continue; }
    if (/\s/.test(ch)) {
      if (cur || quoted) { out.push(cur); cur = ""; quoted = false; }
      continue;
    }
    cur += ch;
  }
  if (cur || quoted) out.push(cur);
  return out;
}

export function shellQuote(arg) {
  const s = String(arg ?? "");
  if (!s) return "''";
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The text that splitArgs() turns back into the same arguments. */
export const joinArgs = (args) => (args ?? []).map(shellQuote).join(" ");

export function parseEnvText(raw) {
  const out = {};
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    out[key] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

export function formatEnvText(env) {
  if (!env || typeof env !== "object") return "";
  return Object.entries(env)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `${k}=${String(v ?? "")}`)
    .join("\n");
}

export function normalizeProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const command = String(raw.command ?? "").trim();
  if (!command || /[\0\r\n]/.test(command)) return null;
  const id = String(raw.id ?? "").trim() || `prof-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const name = String(raw.name ?? command).trim() || command;
  const args = Array.isArray(raw.args)
    ? raw.args.map((a) => String(a)).filter((a) => !/[\0]/.test(a))
    : splitArgs(raw.args);
  const env = {};
  if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) {
    for (const [k, v] of Object.entries(raw.env)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !/[\0]/.test(String(v ?? ""))) {
        env[k] = String(v ?? "");
      }
    }
  }
  const badge = String(raw.badge ?? "").trim() || command.split("/").pop().slice(0, 12);
  return { id, name, command, args, env, badge, builtin: Boolean(raw.builtin) };
}

/** False for a file that loadProfilesStore() would load only a part of, or nothing. */
export function isWholeProfilesStore(data) {
  return Array.isArray(data?.profiles) && data.profiles.every(normalizeProfile) && new Set(data.profiles.map((p) => p.id || p)).size === data.profiles.length;
}

export function loadProfilesStore(rawText) {
  let parsed = null;
  if (typeof rawText === "string" && rawText.trim()) {
    try { parsed = JSON.parse(rawText); } catch { parsed = null; }
  } else if (rawText && typeof rawText === "object") {
    parsed = rawText;
  }
  const list = Array.isArray(parsed?.profiles) ? parsed.profiles.map(normalizeProfile).filter(Boolean) : [];
  if (!list.length) {
    return {
      v: 1,
      defaultId: DEFAULT_PROFILES[0].id,
      profiles: DEFAULT_PROFILES.map((p) => ({ ...p, args: [...p.args], env: { ...p.env } })),
    };
  }
  const seen = new Set();
  const dedup = [];
  for (const p of list) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    dedup.push(p);
  }
  const defaultId = seen.has(parsed?.defaultId) ? parsed.defaultId : dedup[0].id;
  return { v: 1, defaultId, profiles: dedup };
}

export function upsertProfile(store, rawProfile) {
  const norm = normalizeProfile(rawProfile);
  if (!norm) return { ok: false, error: "Invalid profile: command is required.", store };
  const next = (store?.profiles ?? []).slice();
  const idx = next.findIndex((p) => p.id === norm.id);
  if (idx >= 0) next[idx] = norm;
  else next.push(norm);
  const defaultId = store?.defaultId && next.some((p) => p.id === store.defaultId) ? store.defaultId : norm.id;
  return { ok: true, profile: norm, store: { v: 1, defaultId, profiles: next } };
}

export function deleteProfile(store, id) {
  const next = (store?.profiles ?? []).filter((p) => p.id !== id);
  const profiles = next.length ? next : DEFAULT_PROFILES.map((p) => ({ ...p, args: [...p.args], env: { ...p.env } }));
  const defaultId = profiles.some((p) => p.id === store?.defaultId) ? store.defaultId : profiles[0].id;
  return { v: 1, defaultId, profiles };
}

/** Takes one `deleteProfile` back. `heir` is the profile that became the default by it, `last` when it was the only one. */
export function putBackProfile(store, { profile, at, heir = null, last = false }) {
  // Deleting the only one brought the built-in ones, and undo takes them away again.
  const profiles = store.profiles.filter((p) => p.id !== profile.id && !(last && p.builtin));
  profiles.splice(at, 0, profile);
  return { v: 1, defaultId: heir && (last || store.defaultId === heir) ? profile.id : store.defaultId, profiles };
}

export function resolveTargetPlatform({ on = null, folder = "", appPlatform = "" } = {}) {
  const remote = typeof on === "string" && on.trim().length > 0;
  if (!remote) return String(appPlatform ?? "");
  const f = String(folder ?? "").trim();
  if (/^[A-Za-z]:[\\/]/.test(f) || /^\\\\/.test(f)) return "windows";
  return "posix";
}

export function resolvePickerProfiles(store, selectedId = "") {
  const raw = Array.isArray(store?.profiles) ? store.profiles.filter(Boolean) : [];
  if (!raw.length) {
    return { items: [], defaultId: "", activeId: "", activeProfile: null };
  }
  const defaultId = raw.some((p) => p.id === store?.defaultId) ? store.defaultId : raw[0].id;
  // Pin default first, then user custom profiles, then remaining built-ins so newly added custom
  // presets and the active default are always immediately visible without jumping on pill click.
  const defItem = raw.find((p) => p.id === defaultId);
  const custom = raw.filter((p) => p.id !== defaultId && !p.builtin);
  const builtins = raw.filter((p) => p.id !== defaultId && Boolean(p.builtin));
  const items = defItem ? [defItem, ...custom, ...builtins] : [...custom, ...builtins];
  const activeProfile = items.find((p) => p.id === selectedId) ?? defItem ?? items[0] ?? null;
  return {
    items,
    defaultId,
    activeId: activeProfile?.id ?? "",
    activeProfile,
  };
}

export function buildLaunchArgv(profile, { platform = "" } = {}) {
  const norm = normalizeProfile(profile);
  if (!norm) return null;
  const envEntries = Object.entries(norm.env);
  if (envEntries.length > 0) {
    if (platform === "windows" || platform === "win32") {
      const psQ = (s) => `'${String(s ?? "").replace(/['‘’‚‛]/g, "$&$&")}'`;
      const assigns = envEntries.map(([k, v]) => `$env:${k}=${psQ(v)}`);
      // Windows PowerShell hands a program its quotes without an escape, so half of the argument is lost.
      const cmd = `& ${[psQ(norm.command), ...norm.args.map((a) => psQ(a.replace(/(\\*)"/g, '$1$1\\"')))].join(" ")}`;
      return ["powershell.exe", "-NoProfile", "-Command", `${assigns.join("; ")}; ${cmd}`];
    }
    return ["/usr/bin/env", ...envEntries.map(([k, v]) => `${k}=${v}`), norm.command, ...norm.args];
  }
  return [norm.command, ...norm.args];
}
