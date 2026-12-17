// Pure linear O(N) ANSI first-paint extractor for TUI internal selections
// (currently Antigravity CLI's white-on-Google-Blue #4285F4 input-box selection).
// Zero regex backtracking; safe for QuickJS and Node.js.

const AGY_SEL_BG = "66;133;244";
const AGY_SEL_FG = "255;255;255";

function applySgrParams(paramsStr, state) {
  if (!paramsStr) {
    state.fg = null;
    state.bg = null;
    return;
  }
  const parts = paramsStr.split(";");
  for (let i = 0; i < parts.length; i++) {
    const code = Number(parts[i] || "0");
    if (code === 0) {
      state.fg = null;
      state.bg = null;
    } else if (code === 39) {
      state.fg = null;
    } else if (code === 49) {
      state.bg = null;
    } else if (code === 38 && parts[i + 1] === "2" && i + 4 < parts.length) {
      state.fg = `${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`;
      i += 4;
    } else if (code === 48 && parts[i + 1] === "2" && i + 4 < parts.length) {
      state.bg = `${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`;
      i += 4;
    } else if ((code === 38 || code === 48) && parts[i + 1] === "5" && i + 2 < parts.length) {
      if (code === 38) state.fg = `256:${parts[i + 2]}`;
      else state.bg = `256:${parts[i + 2]}`;
      i += 2;
    } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
      state.fg = `ansi:${code}`;
    } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
      state.bg = `ansi:${code}`;
    }
  }
}

export function extractTuiSelectionFromAnsi(raw) {
  if (typeof raw !== "string" || !raw || !raw.includes(AGY_SEL_BG)) return "";
  // herdr-core emits the full screen first-paint sequentially, followed by
  // live diff frames wrapped in synchronized output (?2026h). Ignore live diffs
  // once first-paint bytes have already been emitted so spinner updates never duplicate text.
  const liveSyncIdx = raw.indexOf("\x1b[?2026h");
  const slice = liveSyncIdx > 120 ? raw.slice(0, liveSyncIdx) : raw;

  const state = { fg: null, bg: null };
  const rows = [];
  let curRow = "";
  let sawAnyOnRow = false;
  const flushRow = () => {
    if (sawAnyOnRow && curRow.length > 0) rows.push(curRow);
    curRow = "";
    sawAnyOnRow = false;
  };

  let i = 0;
  const n = slice.length;
  while (i < n) {
    const ch = slice[i];
    if (ch === "\x1b") {
      if (i + 1 >= n) break;
      const next = slice[i + 1];
      if (next === "[") {
        // CSI sequence: ESC [ <params/intermediates> <final 0x40..0x7E>
        let j = i + 2;
        while (j < n) {
          const code = slice.charCodeAt(j);
          if (code >= 0x40 && code <= 0x7e) break;
          j++;
        }
        if (j >= n) break;
        const body = slice.slice(i + 2, j);
        const fin = slice[j];
        if (fin === "m") {
          applySgrParams(body, state);
        } else if (fin === "H" || fin === "f" || fin === "A" || fin === "B" || fin === "E" || fin === "F") {
          flushRow();
        }
        i = j + 1;
        continue;
      }
      if (next === "]" || next === "P" || next === "_" || next === "^") {
        // OSC / DCS / APC / PM terminated by BEL (\x07) or ST (ESC \)
        let j = i + 2;
        while (j < n) {
          if (slice[j] === "\x07") { j++; break; }
          if (slice[j] === "\x1b" && j + 1 < n && slice[j + 1] === "\\") { j += 2; break; }
          j++;
        }
        i = j;
        continue;
      }
      // 2-byte ESC sequence (e.g. ESC ( B or ESC M)
      i += (next === "(" || next === ")" || next === "*" || next === "+") ? 3 : 2;
      continue;
    }
    if (ch === "\n") {
      flushRow();
      i++;
      continue;
    }
    if (ch === "\r") {
      i++;
      continue;
    }
    if (state.bg === AGY_SEL_BG && (state.fg === AGY_SEL_FG || state.fg === null)) {
      curRow += ch;
      sawAnyOnRow = true;
    }
    i++;
  }
  flushRow();
  return rows.join("\n");
}
