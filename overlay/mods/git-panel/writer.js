// The agent and model that write commit messages and descriptions.
import { MODEL_PATH } from "./models.js";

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
export const RUN_WRITER_CMD = `${MODEL_PATH}; exec "$@"`;
