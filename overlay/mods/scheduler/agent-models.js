// The agents and models a schedule can use.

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
