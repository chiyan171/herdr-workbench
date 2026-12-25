// Where a session is, and the text that points another agent to it.

function normalizeMachineName(machine) {
  const s = String(machine ?? "").trim();
  return s === "local" || s === "null" || s === "undefined" ? "" : s;
}

export function formatHerdrLocation({ address = "", machine = "", pane = "", tab = "", space = "" } = {}) {
  const addr = String(address ?? "").trim();
  const m = normalizeMachineName(machine);
  const terminalRef = addr ? (m ? (addr.startsWith(`${m}:`) ? addr : `${m}:${addr}`) : addr) : "";
  const parts = [];
  if (terminalRef) parts.push(`terminal=${terminalRef}`);
  if (pane) parts.push(`pane=${String(pane).trim()}`);
  if (tab) parts.push(`tab=${String(tab).trim()}`);
  if (space) parts.push(`space=${String(space).trim()}`);
  return {
    terminalRef,
    fullLocation: parts.join(" "),
  };
}

export function cleanRefTitle(raw) {
  return String(raw ?? "")
    .replace(/^(?:π\s*-\s*|OC\s*\|\s*|✳\s*|\[ [!.] \] )/, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildSessionReference({
  title = "",
  agent = "",
  sessionId = "",
  address = "",
  machine = "",
  pane = "",
  tab = "",
  space = "",
  cwd = "",
} = {}) {
  const label = cleanRefTitle(title);
  const agentName = String(agent ?? "").trim();
  const headerParts = [];
  if (agentName) headerParts.push(agentName);
  if (label && label.toLowerCase() !== agentName.toLowerCase()) headerParts.push(label);
  const header = headerParts.length ? `[${headerParts.join(" · ")}]` : "[Session]";

  const { terminalRef } = formatHerdrLocation({ address, machine, pane, tab, space });
  const sid = String(sessionId ?? "").trim();
  const fields = [];
  if (terminalRef) fields.push(`herdr=${terminalRef}`);
  if (sid) fields.push(`session=${sid}`);
  if (pane) fields.push(`pane=${String(pane).trim()}`);
  if (!terminalRef && cwd) fields.push(`cwd=${String(cwd).trim()}`);

  const body = fields.length ? `${header} ${fields.join(" ")}` : header;
  return terminalRef ? `${body} (hc read ${terminalRef})` : body;
}
