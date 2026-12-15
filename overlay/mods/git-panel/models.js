// Pure, zero-I/O dynamic AI model discovery & session-agent prioritization for Git commit messages.

export const AGENT_LABELS = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
  gemini: "Gemini CLI",
};

const TOOL_ORDER = ["claude", "codex", "agy", "pi", "opencode", "gemini"];

function matchAgentName(text) {
  const s = String(text ?? "").toLowerCase();
  if (!s) return null;
  if (/(^|[\s/\\])(claude|claude-code)($|[\s:])/.test(s) || s === "claude") return "claude";
  if (/(^|[\s/\\])codex($|[\s:])/.test(s) || s === "codex") return "codex";
  if (/(^|[\s/\\])(agy|antigravity)($|[\s:-])/.test(s) || s.includes("antigravity")) return "agy";
  if (/(^|[\s/\\])opencode($|[\s:])/.test(s) || s === "opencode") return "opencode";
  if (/(^|[\s/\\])pi($|[\s:])/.test(s) || s === "pi") return "pi";
  if (/(^|[\s/\\])gemini($|[\s:-])/.test(s) || s === "gemini") return "gemini";
  return null;
}

function paneAgent(pane) {
  if (!pane) return null;
  const checks = [
    pane.program?.key,
    pane.program?.name,
    Array.isArray(pane.foreground?.argv) ? pane.foreground.argv[0] : "",
    Array.isArray(pane.argv) ? pane.argv[0] : "",
    pane.title,
  ];
  for (const c of checks) {
    const hit = matchAgentName(c);
    if (hit) return hit;
  }
  return null;
}

// Detect which Agent CLI is active in the current space (focused pane -> active tab -> active space).
export function detectSessionAgent(space, allPanes, focus) {
  const panesArr = Array.isArray(allPanes) ? allPanes : [];
  if (focus?.pane) {
    const fp = panesArr.find((p) => p.pane === focus.pane);
    const a = paneAgent(fp);
    if (a) return a;
  }
  const activeTabId = (space?.tabs ?? []).find((t) => t.active)?.id ?? focus?.tab ?? null;
  if (activeTabId) {
    for (const p of panesArr) {
      if (p.tab === activeTabId) {
        const a = paneAgent(p);
        if (a) return a;
      }
    }
  }
  const spaceTabs = new Set((space?.tabs ?? []).map((t) => t.id));
  for (const p of panesArr) {
    if (spaceTabs.has(p.tab)) {
      const a = paneAgent(p);
      if (a) return a;
    }
  }
  return null;
}

const shortModelLabel = (prefix, slug, displayName = "") => {
  const clean = String(displayName || "").trim();
  if (clean) return `${prefix} · ${clean}`;
  const tail = String(slug || "").trim();
  return tail ? `${prefix} · ${tail}` : `${prefix} · Default`;
};

function dedupeByModel(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

export function parseClaudeModels(settingsObj) {
  const out = [];
  const env = settingsObj?.env && typeof settingsObj.env === "object" ? settingsObj.env : {};
  const add = (slug, hint = "") => {
    const s = String(slug ?? "").trim();
    if (!s) return;
    out.push({
      id: `claude:${s}`,
      tool: "claude",
      model: s,
      label: hint ? `Claude · ${hint} (${s})` : shortModelLabel("Claude", s),
    });
  };
  if (settingsObj?.model) add(settingsObj.model, "默认");
  if (env.ANTHROPIC_SMALL_FAST_MODEL) add(env.ANTHROPIC_SMALL_FAST_MODEL, "Fast");
  if (env.ANTHROPIC_DEFAULT_HAIKU_MODEL) add(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "Haiku");
  if (env.ANTHROPIC_DEFAULT_SONNET_MODEL) add(env.ANTHROPIC_DEFAULT_SONNET_MODEL, "Sonnet");
  if (env.ANTHROPIC_DEFAULT_OPUS_MODEL) add(env.ANTHROPIC_DEFAULT_OPUS_MODEL, "Opus");
  const deduped = dedupeByModel(out);
  if (deduped.length) return deduped;
  return [
    { id: "claude:haiku", tool: "claude", model: "haiku", label: "Claude · Haiku" },
    { id: "claude:sonnet", tool: "claude", model: "sonnet", label: "Claude · Sonnet" },
    { id: "claude:opus", tool: "claude", model: "opus", label: "Claude · Opus" },
  ];
}

export function extractCodexCatalogPath(tomlText) {
  const m = /^\s*model_catalog_json\s*=\s*"([^"]+)"/m.exec(String(tomlText ?? ""));
  return m ? m[1] : null;
}

export function parseCodexModels(tomlText, catalogObj) {
  const out = [];
  const raw = String(tomlText ?? "");
  const activeMatch = /^\s*model\s*=\s*"([^"]+)"/m.exec(raw);
  const catalogList = Array.isArray(catalogObj?.models) ? catalogObj.models : [];
  const nameBySlug = new Map();
  for (const m of catalogList) {
    const slug = String(m?.slug ?? m?.id ?? "").trim();
    if (slug) nameBySlug.set(slug, String(m.display_name || m.name || "").trim());
  }
  if (activeMatch?.[1]) {
    const slug = activeMatch[1].trim();
    out.push({ id: `codex:${slug}`, tool: "codex", model: slug, label: shortModelLabel("Codex", slug, nameBySlug.get(slug)) });
  }
  for (const m of catalogList.slice(0, 16)) {
    const slug = String(m?.slug ?? m?.id ?? "").trim();
    if (!slug) continue;
    out.push({ id: `codex:${slug}`, tool: "codex", model: slug, label: shortModelLabel("Codex", slug, m.display_name || m.name) });
  }
  const deduped = dedupeByModel(out);
  if (deduped.length) return deduped;
  return [
    { id: "codex:gpt-5.4-mini", tool: "codex", model: "gpt-5.4-mini", label: "Codex · GPT-5.4 Mini" },
    { id: "codex:gpt-5.4", tool: "codex", model: "gpt-5.4", label: "Codex · GPT-5.4" },
  ];
}

export function parseAgyModels(settingsObj) {
  const out = [];
  const active = String(settingsObj?.model ?? "").trim();
  out.push({
    id: "agy:default",
    tool: "agy",
    model: "",
    label: active ? `Antigravity · ${active}` : "Antigravity · Default",
  });
  const orch = settingsObj?.orchestrator;
  if (orch && typeof orch === "object") {
    for (const k of ["executorModel", "plannerModel"]) {
      const m = String(orch[k] ?? "").trim();
      if (m && !/\s/.test(m) && m !== active) {
        out.push({ id: `agy:${m}`, tool: "agy", model: m, label: shortModelLabel("Antigravity", m) });
      }
    }
  }
  return dedupeByModel(out);
}

export function parsePiModels(settingsObj, modelsObj) {
  const out = [];
  const defModel = String(settingsObj?.defaultModel ?? "").trim();
  const defProv = String(settingsObj?.defaultProvider ?? "").trim();
  if (defModel) {
    const full = defProv && !defModel.includes("/") ? `${defProv}/${defModel}` : defModel;
    out.push({ id: `pi:${full}`, tool: "pi", model: full, label: shortModelLabel("Pi", full) });
  }
  const providers = modelsObj?.providers && typeof modelsObj.providers === "object" ? modelsObj.providers : {};
  for (const [prov, cfg] of Object.entries(providers)) {
    const list = Array.isArray(cfg?.models) ? cfg.models : [];
    for (const m of list.slice(0, 10)) {
      const mid = String(typeof m === "string" ? m : m?.id ?? m?.name ?? "").trim();
      if (!mid) continue;
      const full = mid.includes("/") ? mid : `${prov}/${mid}`;
      const name = typeof m === "object" ? String(m.name || "").trim() : "";
      out.push({ id: `pi:${full}`, tool: "pi", model: full, label: shortModelLabel("Pi", full, name) });
    }
  }
  const deduped = dedupeByModel(out).slice(0, 12);
  if (deduped.length) return deduped;
  return [{ id: "pi:default", tool: "pi", model: "", label: "Pi · Default" }];
}

export function parseOpenCodeModels(configObj, recentObj) {
  const out = [];
  if (typeof configObj?.model === "string" && configObj.model.trim()) {
    const m = configObj.model.trim();
    out.push({ id: `opencode:${m}`, tool: "opencode", model: m, label: shortModelLabel("OpenCode", m) });
  }
  const providers = configObj?.provider && typeof configObj.provider === "object" ? configObj.provider : {};
  for (const [prov, cfg] of Object.entries(providers)) {
    const models = cfg?.models && typeof cfg.models === "object" ? cfg.models : {};
    for (const [k, v] of Object.entries(models).slice(0, 8)) {
      const full = k.includes("/") ? k : `${prov}/${k}`;
      out.push({ id: `opencode:${full}`, tool: "opencode", model: full, label: shortModelLabel("OpenCode", full, v?.name) });
    }
  }
  const recent = Array.isArray(recentObj?.recent) ? recentObj.recent : [];
  for (const r of recent.slice(0, 6)) {
    const full = r?.providerID && r?.modelID ? `${r.providerID}/${r.modelID}` : String(r?.model ?? "").trim();
    if (full) out.push({ id: `opencode:${full}`, tool: "opencode", model: full, label: shortModelLabel("OpenCode", full) });
  }
  const deduped = dedupeByModel(out).slice(0, 12);
  if (deduped.length) return deduped;
  return [{ id: "opencode:default", tool: "opencode", model: "", label: "OpenCode · Default" }];
}

export function parseGeminiModels(settingsObj) {
  const m = String(settingsObj?.model ?? "").trim();
  if (m) return [{ id: `gemini:${m}`, tool: "gemini", model: m, label: shortModelLabel("Gemini", m) }];
  return [{ id: "gemini:default", tool: "gemini", model: "", label: "Gemini · Default" }];
}

// Build ordered, deduplicated model catalog strictly from installed CLIs, prioritizing current session agent first.
export function buildModelCatalog({ installedTools = [], sessionAgent = null, configs = {} } = {}) {
  const installed = new Set(installedTools);
  const byTool = new Map();
  const parsers = {
    claude: () => parseClaudeModels(configs.claudeSettings),
    codex: () => parseCodexModels(configs.codexToml, configs.codexCatalog),
    agy: () => parseAgyModels(configs.agySettings),
    pi: () => parsePiModels(configs.piSettings, configs.piModels),
    opencode: () => parseOpenCodeModels(configs.opencodeConfig, configs.opencodeRecent),
    gemini: () => parseGeminiModels(configs.geminiSettings),
  };
  for (const tool of TOOL_ORDER) {
    if (!installed.has(tool)) continue;
    byTool.set(tool, parsers[tool]());
  }
  const activeAgent = sessionAgent && byTool.has(sessionAgent) ? sessionAgent : null;
  const currentWriters = activeAgent
    ? byTool.get(activeAgent).map((w) => ({ ...w, group: "current" }))
    : [];
  const otherWriters = [];
  for (const tool of TOOL_ORDER) {
    if (!byTool.has(tool) || tool === activeAgent) continue;
    for (const w of byTool.get(tool)) otherWriters.push({ ...w, group: "other" });
  }
  const writers = dedupeByModel([...currentWriters, ...otherWriters]);
  return {
    sessionAgent: activeAgent,
    sessionLabel: activeAgent ? AGENT_LABELS[activeAgent] : null,
    writers,
    currentWriters,
    otherWriters,
  };
}

export function resolveDefaultWriter(writers, savedId, sessionAgent) {
  const list = Array.isArray(writers) ? writers : [];
  if (savedId) {
    const exact = list.find((w) => w.id === savedId);
    if (exact) return exact;
  }
  if (sessionAgent) {
    const match = list.find((w) => w.tool === sessionAgent);
    if (match) return match;
  }
  return list[0] ?? { id: "claude:haiku", tool: "claude", model: "haiku", label: "Claude · Haiku" };
}

export function buildWriterArgv(who, text) {
  const tool = who?.tool || "claude";
  const model = String(who?.model || "").trim();
  if (tool === "codex") {
    return ["codex", ["exec", ...(model ? ["--model", model] : []), "-c", 'model_reasoning_effort="low"', "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--color", "never", text]];
  }
  if (tool === "agy") {
    return ["agy", ["-p", text, ...(model ? ["--model", model] : []), "--output-format", "text"]];
  }
  if (tool === "pi") {
    return ["pi", ["-p", "--no-mcp", ...(model ? ["--model", model] : []), text]];
  }
  if (tool === "opencode") {
    return ["opencode", ["run", ...(model ? ["--model", model] : []), text]];
  }
  if (tool === "gemini") {
    return ["gemini", ["-p", text, ...(model ? ["--model", model] : [])]];
  }
  return ["claude", ["-p", text, ...(model ? ["--model", model] : []), "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--output-format", "text"]];
}

// Discovery and execution must see the same inherited PATH (including active NVM bins).
// Finder launches lack shell initialization. Read pinned NVM versions without sourcing profiles.
const MODEL_PATH = `
nvm_root="\${NVM_DIR:-$HOME/.nvm}"
if [ -f "$nvm_root/alias/default" ]; then
  IFS= read -r version < "$nvm_root/alias/default"
  version=\${version#v}
  case "$version" in
    ''|*[!0-9.]*) ;;
    *) bin="$nvm_root/versions/node/v$version/bin"
       if [ -x "$bin/node" ]; then PATH="\${PATH:+$PATH:}$bin"; fi ;;
  esac
fi
export PATH="\${PATH:+$PATH:}$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"`;
export const PROBE_TOOLS_CMD = `${MODEL_PATH}; for c in claude codex agy pi opencode gemini; do command -v "$c" >/dev/null 2>&1 && echo "$c"; done; true`;
export const RUN_WRITER_CMD = `${MODEL_PATH}; exec "$@"`;

export function schedulerAgentToTool(agent) {
  const s = String(agent ?? "").trim().toLowerCase();
  if (s === "antigravity") return "agy";
  if (s === "claude-code") return "claude";
  return s;
}

export function toolToSchedulerAgent(tool) {
  const s = String(tool ?? "").trim().toLowerCase();
  if (s === "agy") return "antigravity";
  return s;
}

let cachedLocalEnv = { homeDir: "", at: 0, installedTools: null, configs: null };

export async function probeLocalModelEnv({
  homeDir = "",
  exec,
  readFile,
  ttlMs = 60000,
  now = Date.now(),
  force = false,
} = {}) {
  if (!force && cachedLocalEnv.installedTools && cachedLocalEnv.homeDir === homeDir && now - cachedLocalEnv.at < ttlMs) {
    return { installedTools: cachedLocalEnv.installedTools, configs: cachedLocalEnv.configs };
  }
  const readTextSafe = async (p) => {
    if (!p || typeof readFile !== "function") return null;
    try { return await readFile(p, "utf8"); } catch { return null; }
  };
  const readJsonSafe = async (p) => {
    const txt = await readTextSafe(p);
    if (!txt) return null;
    try { return JSON.parse(txt); } catch { return null; }
  };
  const isWin = /^[a-zA-Z]:[\\/]/.test(String(homeDir ?? ""));
  const probeTools = async () => {
    if (typeof exec !== "function") return { code: 1, stdout: "" };
    if (isWin) {
      const found = [];
      await Promise.all(["claude", "codex", "agy", "pi", "opencode", "gemini"].map(async (c) => {
        const r = await exec("where.exe", [c], { timeout: 2000 }).catch(() => null);
        if (r?.code === 0 && r.stdout?.trim()) found.push(c);
      }));
      return { code: 0, stdout: found.join("\n") };
    }
    return exec("sh", ["-c", PROBE_TOOLS_CMD], { cwd: homeDir, timeout: 3000 }).catch(() => ({ code: 1, stdout: "" }));
  };
  const [whichRes, claudeSettings, codexToml, agySettings, piSettings, piModels, opencodeConfig, opencodeRecent, geminiSettings] = await Promise.all([
    probeTools(),
    readJsonSafe(`${homeDir}/.claude/settings.json`),
    readTextSafe(`${homeDir}/.codex/config.toml`),
    readJsonSafe(`${homeDir}/.gemini/antigravity-cli/settings.json`),
    readJsonSafe(`${homeDir}/.pi/agent/settings.json`),
    readJsonSafe(`${homeDir}/.pi/agent/models.json`),
    readJsonSafe(`${homeDir}/.config/opencode/opencode.json`),
    readJsonSafe(`${homeDir}/.local/share/opencode/model.json`),
    readJsonSafe(`${homeDir}/.gemini/settings.json`),
  ]);
  const codexCatPath = extractCodexCatalogPath(codexToml);
  const codexCatalog = codexCatPath ? await readJsonSafe(codexCatPath) : null;
  const installed = String(whichRes?.stdout ?? "").split(/\s+/).map((s) => s.trim()).filter(Boolean);
  const installedTools = installed.length ? installed : ["claude", "codex"];
  const configs = {
    claudeSettings,
    codexToml,
    codexCatalog,
    agySettings,
    piSettings,
    piModels,
    opencodeConfig,
    opencodeRecent,
    geminiSettings,
  };
  cachedLocalEnv = { homeDir, at: now, installedTools, configs };
  return { installedTools, configs };
}

export function findMatchingWriter(writers, { tool = "", model = "", id = "" } = {}) {
  const list = Array.isArray(writers) ? writers : [];
  const normTool = schedulerAgentToTool(tool);
  const normModel = String(model ?? "").trim();
  const normId = String(id ?? "").trim();
  if (normId) {
    const byId = list.find((w) => w && w.id === normId && (!normTool || w.tool === normTool));
    if (byId) return byId;
  }
  if (!normTool) return null;
  return list.find((w) => w && w.tool === normTool && String(w.model ?? "").trim() === normModel) ?? null;
}

export function buildModelMenuRows({
  currentWriters = [],
  otherWriters = [],
  writers = [],
  sectionTitle = null,
  sessionLabel = null,
  selectedId = null,
} = {}) {
  const out = [];
  const toRow = (w) => ({
    id: w.id,
    tool: w.tool,
    model: String(w.model ?? ""),
    label: w.label,
    selected: Boolean(selectedId && w.id === selectedId),
  });
  if (Array.isArray(currentWriters) && currentWriters.length) {
    out.push({ section: sectionTitle || `当前会话支持 (${sessionLabel || "当前 CLI"})` });
    for (const w of currentWriters) out.push(toRow(w));
    if (Array.isArray(otherWriters) && otherWriters.length) {
      out.push({ section: "其他本机可用 CLI 模型", rule: true });
      for (const w of otherWriters) out.push(toRow(w));
    }
  } else {
    out.push({ section: "本机可用 AI 模型" });
    for (const w of writers ?? []) out.push(toRow(w));
  }
  return out;
}
