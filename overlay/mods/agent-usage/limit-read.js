// What the agents keep about their usage limits, read: the statusline's cache for Claude, the session files for Codex.

const WEEK_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;
// Lines of a Codex session file this close in time are a copy of another thread's history (collect.mjs's CODEX_BURST_MS).
const BURST_MS = 50;

// The statusline's cache: the highest of its 7-day reading, the week's peak and its samples, when
// they are of the same window; the peak alone when the statusline keeps each session's last
// reading (`week.seen`): then the peak is what it believes, and the 7-day reading may be an idle
// session's. collect.mjs's rule without a state folder (claudeStep(null)): the widget's fallback
// when node can't run the collector's limits step.
export function fromCache(text) {
  let c;
  try { c = JSON.parse(text); } catch { return null; }
  if (!c || typeof c !== "object" || typeof c.sevenDay !== "number") return null;
  const ms = (x) => { if (x === null || x === undefined) return null; const t = typeof x === "number" ? x : Date.parse(x); return Number.isFinite(t) ? t : null; };
  const resets = ms(c.sevenDayResets);
  let pct = c.sevenDay;
  const w = c.week && typeof c.week === "object" ? c.week : null;
  const samples = w && Array.isArray(w.samples) && ms(w.resets) === resets ? w.samples.filter((s) => Array.isArray(s) && Number.isFinite(s[1])) : [];
  const judged = w && ms(w.resets) === resets && typeof w.peak === "number" && w.seen && typeof w.seen === "object";
  if (judged) pct = w.peak;
  else {
    if (w && ms(w.resets) === resets && typeof w.peak === "number") pct = Math.max(pct, w.peak);
    for (const s of samples) pct = Math.max(pct, s[1]);
  }
  const fiveHour = typeof c.fiveHour === "number" ? { pct: c.fiveHour, resets: ms(c.fiveHourResets) } : null;
  return { pct, resets, samples, fiveHour };
}

// The newest Codex session file of the last two day folders (<year>/<month>/<day>), and the last
// lines of its tail with a reading (codexLast picks the newest that is no copy). The folder is the
// script's argument, never part of its text.
export const CODEX_READ = `cd "$1" 2>/dev/null || exit 0
set --
for d in $(ls -d [0-9]*/[0-9]*/[0-9]* 2>/dev/null | sort | tail -n 2); do
  for f in "$d"/*.jsonl; do [ -f "$f" ] && set -- "$@" "$f"; done
done
[ $# -gt 0 ] || exit 0
f=$(ls -1t "$@" | head -n 1)
tail -c 524288 "$f" | grep '"rate_limits":{' | tail -n 8`;

// A rate_limits line of a Codex session file: { at, week, short } (each { pct, resets, windowMs }),
// with `own` when it is a model's own limit (Spark's), not the account's.
export function codexLine(line) {
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  const rl = o?.payload?.rate_limits;
  if (!rl || typeof rl !== "object") return null;
  const at = Date.parse(o.timestamp);
  const ws = [rl.primary, rl.secondary].filter((x) => x && typeof x.used_percent === "number" && typeof x.resets_at === "number" && x.window_minutes > 0)
    .map((x) => ({ pct: x.used_percent, resets: x.resets_at * 1000, windowMs: x.window_minutes * 60_000 }));
  const own = (typeof rl.limit_name === "string" && rl.limit_name !== "") || (typeof rl.limit_id === "string" && rl.limit_id !== "codex");
  return { at: Number.isFinite(at) ? at : null, week: ws.find((x) => x.windowMs === WEEK_MS) ?? null, short: ws.find((x) => x.windowMs < DAY_MS) ?? null, own };
}

// The newest reading of a session file's last rate_limits lines, copies of another thread's
// history and a model's own limits left out, as the collector leaves them out. → codexLine's, or null
export function codexLast(text) {
  const xs = String(text ?? "").split("\n").map((x) => (x.trim() ? codexLine(x) : null)).filter(Boolean);
  const near = (i, j) => j >= 0 && j < xs.length && xs[i].at !== null && xs[j].at !== null && Math.abs(xs[i].at - xs[j].at) <= BURST_MS;
  for (let i = xs.length - 1; i >= 0; i--) if (!xs[i].own && !near(i, i - 1) && !near(i, i + 1)) return xs[i];
  return null;
}
