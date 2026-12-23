// Whether an agent's input box holds text nobody sent. Shared by every mod that can close, stop or type into one.

export function stripAnsiCodes(text) {
  return String(text ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r/g, "");
}

/**
 * Conservative heuristic for detecting unsent user draft text in known CLI TUI input boxes.
 * NOTE: Herdr Core does not expose a native `draft` field in `hc get`, so this reads the drawn input box.
 * shortcut: an agent that draws no `›`, `❯` or `>` before its input reads as empty, ask Herdr once it reports drafts.
 */
export const PLACEHOLDER_INPUT_RE = /^(?:ask\s+codex|ask\s+anything|ask\s+claude|type\s+a\s+message|send\s+a\s+message|try\s+"|enter\s+a\s+prompt|write\s+a\s+message|message\s+|what\s+would\s+you\s+like|\?\s+for\s+shortcuts|for\s+agents|\/\s+for\s+commands|press\s+|(?:auto|plan|normal|accept[- ]edits?)\s+mode:)|\(shift\+tab\s+to\s+cycle\)$/i;

export function detectUnsentDraftHeuristic(agent, screenText = "") {
  const clean = stripAnsiCodes(screenText || "");
  if (!clean) return { hasDraft: false, sample: "" };
  const lines = clean.split("\n").slice(-60);
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    // Match the bottom-most active CLI prompt line (`›`, `❯`, `>`).
    // If that active input box is empty (or placeholder), STOP immediately so we never
    // walk upward into historical sent messages (e.g. `> /compact`) in scrollback!
    const m = /^(?:›|❯|>)(?:\s*(.*))?$/.exec(raw);
    if (!m) continue;
    let body = (m[1] || "").trim();
    // Strip trailing right-aligned UI hints if any
    body = body.replace(/\s{4,}(?:tab|esc|enter|ctrl|shift|\?).*$/i, "").trim();
    // Ignore shell prompts (`user@host ... >`)
    if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+/.test(body)) continue;
    if (body.length < 2 && !/[\p{L}\p{N}]/u.test(body)) return { hasDraft: false, sample: "" };
    if (PLACEHOLDER_INPUT_RE.test(body)) return { hasDraft: false, sample: "" };
    return { hasDraft: true, sample: body.slice(0, 60) };
  }
  return { hasDraft: false, sample: "" };
}

// Why an agent must not be stopped without asking: "draft", "unread" (its screen could not be read, so nobody
// knows), or "" when its input box is empty. `hc` is Herdr's own, `sleep` the view's.
export async function draftState(hc, address, sleep) {
  const r = await Promise.race([
    hc(["read", address]).catch(() => null),
    sleep(String(address).includes("/") ? 10000 : 4000).then(() => null),
  ]);
  const screen = r?.code === 0 ? String(r.stdout ?? "") : "";
  if (!screen.trim()) return "unread";
  return detectUnsentDraftHeuristic("", screen).hasDraft ? "draft" : "";
}
