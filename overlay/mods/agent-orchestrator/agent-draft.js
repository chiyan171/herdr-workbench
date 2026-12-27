// Whether an agent's input box holds text nobody sent. Shared by every mod that can close, stop or type into one.

export function stripAnsiCodes(text) {
  return String(text ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r/g, "");
}

/**
 * What agents write into an empty box themselves. The whole of it: a person's text can begin like that.
 * Who can look at the colours (typed-screen.mjs) needs no list.
 */
export const PLACEHOLDER_INPUT_RE = /^(?:ask codex to do anything|ask (?:codex|claude|anything)|(?:type|send|write|enter) (?:a|your) (?:message|prompt)(?: or @path\/to\/file)?|what would you like to (?:do|build|work on)(?: today| next)?|try "[^"]*"|\? for shortcuts|for agents|\/ for commands|(?:auto|plan|normal|accept[- ]edits?) mode:.*\(shift\+tab to cycle\))(?:\.{3}|…|\?)?(?: (?:"[^"]*"|\([^)]*\)))?$/i;

const EDGE = /^\s*[╭╰┌└]?[─━═▀▄]{3}/;

/**
 * The text in the input box at the bottom of a screen, null when it shows no box. Never what was sent before (`> /compact`).
 * NOTE: Herdr Core does not expose a native `draft` field in `hc get`, so this reads the drawn input box.
 * shortcut: an agent that draws no `›`, `❯` or `>` before its input has no box here, ask Herdr once it reports drafts.
 */
export function boxText(screen) {
  const lines = stripAnsiCodes(screen).split("\n").slice(-60).map((line) => line.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/^[›❯>]/.test(lines[i])) continue;
    // Without right-aligned hints, and without the cursor an agent draws.
    const first = lines[i].slice(1).replace(/\s{4,}(?:tab|esc|enter|ctrl|shift|\?).*$/i, "").replace(/[█▉▊▋▌▍▎▏▐▮▯]/g, "").trim();
    if (/^[\w.-]+@[\w.-]+.*[>$#%]$/.test(first)) continue; // a shell's prompt (`user@host ... >`)
    // The person may have begun with an empty line, or with one that reads like a hint. A box with no edges ends at the next
    // empty line, and hints can follow.
    const edged = EDGE.test(lines[i - 1] ?? ""), rest = lines.slice(i + 1), end = rest.findIndex((line) => (edged ? EDGE.test(line) : !line || EDGE.test(line)));
    if (first && (!edged || end < 0)) return first;
    return [first, ...rest.slice(0, end < 0 ? rest.length : end)].join("\n").trim();
  }
  return null;
}

export function detectUnsentDraftHeuristic(_agent, screenText = "") {
  const text = boxText(screenText), hasDraft = Boolean(text) && !PLACEHOLDER_INPUT_RE.test(text);
  return { hasDraft, sample: hasDraft ? text.slice(0, 60) : "" };
}

// Why an agent must not be stopped without asking: "draft", "unread" (its screen could not be read, so nobody
// knows), or "" when its input box is empty. `hc` is Herdr's own, `sleep` the view's. When `typed` runtime is
// supplied, a suspected draft is verified against `typed-screen.mjs` so grey prompt suggestions never false-positive.
export async function draftState(hc, address, sleep, holds = (screen) => detectUnsentDraftHeuristic("", screen).hasDraft, typed = null) {
  const isRemote = String(address).includes("/");
  const timeoutMs = isRemote ? 10000 : 4000;
  const readOnce = async () => {
    const r = await Promise.race([
      hc(["read", address]).catch(() => null),
      sleep(timeoutMs).then(() => null),
    ]);
    return r?.code === 0 ? String(r.stdout ?? "") : "";
  };
  let screen = await readOnce();
  if (!screen.trim() && isRemote) {
    await sleep(250);
    screen = await readOnce();
  }
  if (!screen.trim()) return "unread";
  if (!holds(screen)) return "";
  if (typed?.exec) {
    const at = { exec: typed.exec, home: typed.home, appHome: typed.appHome, platform: typed.platform };
    const [nodeBin, hcBin] = await Promise.all([
      typed.findNodeBin ? typed.findNodeBin(at).then((b) => b || "node") : "node",
      typed.findToolBin ? typed.findToolBin("hc", at).then((b) => b || "hc") : "hc",
    ]);
    const script = typed.script || `${typed.appHome}/mods/session-manager/typed-screen.mjs`;
    const r = await typed.exec(nodeBin, [script, hcBin, address], { timeout: isRemote ? 12000 : 5000 }).catch(() => null);
    if (r?.code === 0 && boxText(r.stdout) === "") return "";
  }
  return "draft";
}
