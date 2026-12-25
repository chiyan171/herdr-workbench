// Pure, zero-dependency scheduling & single-session CLI command engine.
// Supports non-contiguous time windows + step, multi-time lists, non-contiguous weekdays/month-days,
// fixed intervals, one-shot timers, and standard 5-field cron (including multi-line unions).

export const AGENT_OPTIONS = [
  { id: "claude", label: "Claude", badge: "Claude", colorKey: "ansi3" },
  { id: "antigravity", label: "Antigravity", badge: "AGY", colorKey: "ansi4" },
  { id: "codex", label: "Codex", badge: "Codex", colorKey: "ansi2" },
  { id: "opencode", label: "OpenCode", badge: "OC", colorKey: "ansi6" },
  { id: "pi", label: "Pi", badge: "Pi", colorKey: "ansi5" },
  { id: "shell", label: "Shell", badge: "Shell", colorKey: "muted" },
];

export const SESSION_MODES = [
  { id: "single-session", label: "单一持久会话" },
  { id: "live-terminal", label: "复用实时终端" },
  { id: "ephemeral", label: "无痕/不留会话" },
];

export const REASONING_LEVELS = [
  { id: "", label: "默认" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "max", label: "Max" },
];

// How a run can end. The person is told about the bad ones.
export const RUN_STATUS = {
  ok: { label: "成功", color: "ansi2" },
  sent: { label: "已送达", color: "muted" },
  error: { label: "失败", color: "ansi1", bad: true },
  timeout: { label: "超时", color: "ansi1", bad: true },
  blocked: { label: "等你确认", color: "blocked", bad: true },
  denied: { label: "权限不足", color: "ansi1", bad: true },
  interrupted: { label: "中断", color: "blocked", bad: true },
  skipped_precheck: { label: "预检跳过", color: "muted" },
  skipped_overlap: { label: "重叠跳过", color: "blocked" },
  missed: { label: "已错过", color: "ansi1", bad: true },
};

export const WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"];

export const SCHEDULE_PRESETS = [
  {
    id: "workday-dual",
    label: "工作日双时段",
    schedule: {
      mode: "windows",
      daysOfWeek: [1, 2, 3, 4, 5],
      windows: [{ start: "09:00", end: "11:30" }, { start: "13:30", end: "18:00" }],
      everyMinutes: 30,
      extraTimes: [],
    },
  },
  {
    id: "daily-morning",
    label: "每日晨报",
    schedule: { mode: "times", daysOfWeek: [0, 1, 2, 3, 4, 5, 6], daysOfMonth: [], times: ["09:00"] },
  },
  {
    id: "mwf",
    label: "周一三五",
    schedule: { mode: "times", daysOfWeek: [1, 3, 5], daysOfMonth: [], times: ["09:30", "17:30"] },
  },
  {
    id: "every-30m",
    label: "每30分钟",
    schedule: { mode: "interval", everyMinutes: 30, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] },
  },
  {
    id: "multi-times",
    label: "多时刻",
    schedule: { mode: "times", daysOfWeek: [1, 2, 3, 4, 5], daysOfMonth: [], times: ["09:15", "11:30", "14:00", "17:45", "21:00"] },
  },
  {
    id: "once",
    label: "一次性",
    schedule: { mode: "once", at: "" },
  },
  {
    id: "cron",
    label: "Cron",
    schedule: { mode: "cron", expr: "0,30 9-11,14-18 * * 1,3,5" },
  },
];

export function agentInfo(id) {
  return AGENT_OPTIONS.find((a) => a.id === id) ?? { id: id || "claude", label: id || "CLI", badge: (id || "CLI").slice(0, 6), colorKey: "muted" };
}

export function parseTimeHM(raw) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function formatHM(totalMin) {
  const h = Math.floor(totalMin / 60), m = totalMin % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function parseTimesText(text) {
  const seen = new Set(), out = [];
  for (const tok of String(text ?? "").split(/[,，;\s]+/)) {
    const mins = parseTimeHM(tok);
    if (mins === null) continue;
    const norm = formatHM(mins);
    if (!seen.has(norm)) { seen.add(norm); out.push(norm); }
  }
  out.sort();
  return out;
}

export function parseWindowsText(text) {
  const out = [];
  for (const seg of String(text ?? "").split(/[,，;\n]+/)) {
    const clean = seg.trim();
    if (!clean) continue;
    const m = /^(\d{1,2}:\d{2})\s*[-–~至]\s*(\d{1,2}:\d{2})$/.exec(clean);
    if (!m) continue;
    const s = parseTimeHM(m[1]), e = parseTimeHM(m[2]);
    if (s === null || e === null || s > e) continue;
    out.push({ start: formatHM(s), end: formatHM(e) });
  }
  return out;
}

export function parseDaysOfMonthText(text) {
  const set = new Set();
  for (const tok of String(text ?? "").split(/[,，;\s]+/)) {
    const n = Number(tok.trim());
    if (Number.isInteger(n) && n >= 1 && n <= 31) set.add(n);
  }
  return [...set].sort((a, b) => a - b);
}

// Parse a single cron field (`*`, `*/15`, `9-11,14-18`, `1,3,5`, `0-30/10`)
export function parseCronField(field, min, max, { mapSevenToZero = false } = {}) {
  const set = new Set();
  const raw = String(field ?? "").trim();
  if (!raw) return null;
  for (const part of raw.split(",")) {
    const p = part.trim();
    if (!p) return null;
    const slashParts = p.split("/");
    if (slashParts.length > 2) return null;
    const [rangeStr, stepStr] = slashParts;
    if (stepStr !== undefined && !/^\d+$/.test(stepStr)) return null;
    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step < 1) return null;
    let lo, hi;
    if (rangeStr === "*") {
      lo = min; hi = max;
    } else if (rangeStr.includes("-")) {
      const bounds = rangeStr.split("-");
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) return null;
      lo = Number(bounds[0]); hi = Number(bounds[1]);
    } else {
      if (!/^\d+$/.test(rangeStr)) return null;
      const n = Number(rangeStr);
      lo = n; hi = stepStr === undefined ? n : max;
    }
    const maxBound = mapSevenToZero ? Math.max(max, 7) : max;
    if (lo < min || hi > maxBound || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) {
      set.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }
  return set.size > 0 ? set : null;
}

export function parseCronExpr(expr) {
  const lines = String(expr ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (!lines.length) return null;
  const parsed = [];
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length !== 5) return null;
    const min = parseCronField(parts[0], 0, 59);
    const hour = parseCronField(parts[1], 0, 23);
    const dom = parseCronField(parts[2], 1, 31);
    const mon = parseCronField(parts[3], 1, 12);
    const dow = parseCronField(parts[4], 0, 6, { mapSevenToZero: true });
    if (!min || !hour || !dom || !mon || !dow) return null;
    parsed.push({
      min, hour, dom, mon, dow,
      beat: parts[0].startsWith("*") || parts[1].startsWith("*"), // every so often, not at a time of day
      domStar: parts[2] === "*",
      dowStar: parts[4] === "*",
    });
  }
  return parsed;
}

export function parseOnceTimestamp(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return NaN;
  // Date-only "YYYY-MM-DD" or local "YYYY-MM-DD HH:mm" / "YYYY-MM-DDTHH:mm" -> parse in LOCAL timezone
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const h = m[4] !== undefined ? Number(m[4]) : 0;
    const mi = m[5] !== undefined ? Number(m[5]) : 0;
    const sec = m[6] !== undefined ? Number(m[6]) : 0;
    const dt = new Date(y, mo - 1, d, h, mi, sec, 0);
    if (dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d && h <= 23 && mi <= 59 && sec <= 59) {
      return dt.getTime();
    }
    return NaN;
  }
  return Date.parse(s);
}

const show = (v) => typeof v === "string" ? v : JSON.stringify(v) ?? "";
/** What is wrong with a list in a schedule, or null. One that is left out is empty. */
function badList(list, what, example, fits) {
  if (!Array.isArray(list ?? [])) return `${what}要写成列表，如 ${example}`;
  const at = (list ?? []).findIndex((x) => !fits(x));
  return at < 0 ? null : `无效${what}：${JSON.stringify(list[at])}，要写成 ${example} 这样`;
}
const badTimes = (list, what) => badList(list, what, '["09:00"]', (t) => typeof t === "string" && parseTimeHM(t) !== null);
const badWeekdays = (list) => badList(list, "星期", "[1, 3, 5]（0 到 6，0 是周日）", (d) => Number.isInteger(d) && d >= 0 && d <= 6);
const badStep = (step, max) => !(Number.isInteger(typeof step === "string" ? Number(step) : step) && Number(step) >= 1 && Number(step) <= max);

export function validateSchedule(schedule) {
  if (!schedule) return "调度规则不能为空";
  if (typeof schedule !== "object" || Array.isArray(schedule)) return "调度规则要写成一个对象，如 {\"mode\": \"times\", …}";
  const { mode, daysOfWeek, daysOfMonth, windows, extraTimes, times, everyMinutes } = schedule;
  if (mode === "windows") {
    const wrong = badWeekdays(daysOfWeek) || badTimes(extraTimes, "时间点")
      || badList(windows, "时间段", '[{"start": "09:00", "end": "11:30"}]', (w) => w !== null && typeof w === "object");
    if (wrong) return wrong;
    if (!daysOfWeek?.length) return "至少选择一个星期";
    if (!windows?.length && !extraTimes?.length) return "至少配置一个时间段或时间点";
    for (const { start, end } of windows ?? []) {
      const s = typeof start === "string" ? parseTimeHM(start) : null, e = typeof end === "string" ? parseTimeHM(end) : null;
      if (s === null || e === null || s > e) return `无效时间段：${show(start)}-${show(end)}`;
    }
    if ((windows?.length || everyMinutes != null) && badStep(everyMinutes, 720)) return "步长须为 1–720 分钟";
    return null;
  }
  if (mode === "times") {
    const wrong = badTimes(times, "时刻") || badWeekdays(daysOfWeek)
      || badList(daysOfMonth, "日期", "[1, 15]（1 到 31）", (d) => Number.isInteger(d) && d >= 1 && d <= 31);
    if (wrong) return wrong;
    if (!times?.length) return "至少添加一个触发时刻（如 09:00）";
    if (!daysOfWeek?.length && !daysOfMonth?.length) return "至少选择星期或每月日期";
    return null;
  }
  if (mode === "interval") {
    if (badStep(everyMinutes, 1440)) return "间隔须为 1–1440 分钟";
    return badWeekdays(daysOfWeek) || (daysOfWeek?.length ? null : "至少选择一个星期");
  }
  if (mode === "once") {
    if (typeof schedule.at !== "string" || !/^\s*\d{4}-\d{2}-\d{2}/.test(schedule.at) || !Number.isFinite(parseOnceTimestamp(schedule.at))) return "请填写有效的一次性日期时间（YYYY-MM-DD HH:mm）";
    return null;
  }
  if (mode === "cron") {
    if (typeof schedule.expr !== "string" || !parseCronExpr(schedule.expr)) return "Cron 须为标准 5 字段（分 时 日 月 周），支持多行并集";
    return null;
  }
  return `不支持的调度模式：${show(mode)}`;
}

/** What the clock on the wall shows, `later` minutes on if it runs on as it does now. */
function wallClock(date, later = 0) {
  const d = new Date(date.getTime() + (later - date.getTimezoneOffset()) * 60000);
  return { dow: d.getUTCDay(), dom: d.getUTCDate(), mon: d.getUTCMonth() + 1, min: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

/** What the clock never showed because it was put forward to this minute. It is only ever put forward to a full quarter. */
function jumpedOver(date) {
  if (date.getMinutes() % 15) return [];
  const before = new Date(date.getTime() - 60000), jump = before.getTimezoneOffset() - date.getTimezoneOffset();
  return Array.from({ length: Math.max(0, jump) }, (_, i) => wallClock(before, i + 1));
}

/** Put back, the clock shows some minutes twice. Is this the first time? */
const firstShown = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes()).getTime() > date.getTime() - 60000;

const anyRule = (rules, now) => rules.some((r) => {
  if (!r.min.has(now.min % 60) || !r.hour.has(Math.floor(now.min / 60)) || !r.mon.has(now.mon)) return false;
  return r.domStar && r.dowStar ? true
    : r.domStar ? r.dow.has(now.dow)
    : r.dowStar ? r.dom.has(now.dom)
    : (r.dom.has(now.dom) || r.dow.has(now.dow));
});
const list = (v) => Array.isArray(v) ? v : [];

/** Does a schedule that goes by a beat, every so many minutes, run at this minute? */
function onBeat({ mode, daysOfWeek, windows, everyMinutes }, now, cron) {
  if (mode === "cron") return anyRule(cron.filter((r) => r.beat), now);
  if (mode !== "windows" && mode !== "interval") return false;
  if (!(mode === "interval" && !Array.isArray(daysOfWeek)) && !list(daysOfWeek).includes(now.dow)) return false;
  const step = Math.max(1, Number(everyMinutes) || 30);
  if (mode === "interval") return now.min % step === 0;
  return list(windows).some((w) => {
    const s = parseTimeHM(w?.start), e = parseTimeHM(w?.end);
    return s !== null && e !== null && now.min >= s && now.min <= e && (now.min - s) % step === 0;
  });
}

/** Does it name this minute as a time of day? */
function atTime({ mode, daysOfWeek, daysOfMonth, times, extraTimes }, now, cron) {
  if (mode === "cron") return anyRule(cron.filter((r) => !r.beat), now);
  if (mode === "windows") return list(daysOfWeek).includes(now.dow) && list(extraTimes).some((x) => parseTimeHM(x) === now.min);
  if (mode !== "times") return false;
  // When daysOfMonth is explicitly specified, match those month-days (matching UI: "留空则按上方星期")
  if (list(daysOfMonth).length ? !daysOfMonth.includes(now.dom) : list(daysOfWeek).length > 0 && !daysOfWeek.includes(now.dow)) return false;
  return list(times).some((x) => parseTimeHM(x) === now.min);
}

/** Is it due at this minute? What has a time of day runs once a day, also when the clock is put forward over that time or back before it. */
export function matchesSchedule(schedule, date, cron = null) {
  if (!schedule || !(date instanceof Date) || !Number.isFinite(date.getTime())) return false;
  if (schedule.mode === "once") {
    const target = parseOnceTimestamp(schedule.at ?? "");
    return Number.isFinite(target) && Math.floor(date.getTime() / 60000) === Math.floor(target / 60000);
  }
  if (schedule.mode === "cron" && !(cron ??= parseCronExpr(schedule.expr))) return false;
  const now = { dow: date.getDay(), dom: date.getDate(), mon: date.getMonth() + 1, min: date.getHours() * 60 + date.getMinutes() };
  return onBeat(schedule, now, cron) || (atTime(schedule, now, cron) && firstShown(date))
    || jumpedOver(date).some((then) => atTime(schedule, then, cron));
}

/** The hours of a day in which a schedule without cron can run. */
function hoursOf({ mode, times, extraTimes, windows, everyMinutes }) {
  const step = Math.max(1, Number(everyMinutes) || 30), at = ((mode === "times" ? times : mode === "windows" && extraTimes) || []).map(parseTimeHM);
  for (const { start, end } of mode === "windows" ? windows ?? [] : mode === "interval" ? [{ start: "00:00", end: "23:59" }] : []) {
    for (let m = parseTimeHM(start); m !== null && m <= parseTimeHM(end); m += step) at.push(m);
  }
  return new Set(at.filter((m) => m !== null).map((m) => Math.floor(m / 60)));
}

// Compute the next `count` trigger timestamps strictly after `fromMs` (bounded to 366 days).
// Pre-parses Cron ONCE and fast-skips unmatched months/days/hours so even impossible crons finish in <0.5ms!
export function computeNextRuns(schedule, fromMs = Date.now(), count = 5) {
  if (validateSchedule(schedule) !== null) return [];
  if (!Number.isFinite(fromMs)) return [];
  const lim = Number.isFinite(count) ? Math.min(500, Math.floor(count)) : (count === Infinity ? 500 : 0);
  if (lim <= 0) return [];
  if (schedule.mode === "once") {
    const t = parseOnceTimestamp(schedule.at);
    if (!Number.isFinite(t) || t <= fromMs) return [];
    const floored = Math.floor(t / 60000) * 60000;
    return [floored > fromMs ? floored : t];
  }
  const out = [];
  const startMin = Math.floor(fromMs / 60000) + 1;
  const maxSteps = 366 * 24 * 60;
  const endMin = startMin + maxSteps;

  if (schedule.mode === "cron") {
    const rules = parseCronExpr(schedule.expr);
    if (!rules) return [];
    const allowedMonths = new Set();
    const allowedHours = new Set();
    for (const r of rules) {
      for (const mo of r.mon) allowedMonths.add(mo);
      for (const hr of r.hour) allowedHours.add(hr);
    }
    let curMin = startMin, shift = null;
    while (curMin < endMin && out.length < lim) {
      const d = new Date(curMin * 60000);
      if (shift !== (shift = d.getTimezoneOffset()) && matchesSchedule(schedule, d, rules)) { out.push(curMin++ * 60000); continue; } // the clock was changed
      const mon = d.getMonth() + 1;
      if (!allowedMonths.has(mon)) {
        const nextMon = new Date(d.getFullYear(), d.getMonth() + 1, 1, 0, 0, 0, 0);
        curMin = Math.max(curMin + 1, Math.floor(nextMon.getTime() / 60000));
        continue;
      }
      const dom = d.getDate(), dow = d.getDay();
      let anyDayMatch = false;
      for (let i = 0; i < rules.length; i++) {
        const r = rules[i];
        if (!r.mon.has(mon)) continue;
        const ok = r.domStar && r.dowStar ? true
          : r.domStar ? r.dow.has(dow)
          : r.dowStar ? r.dom.has(dom)
          : (r.dom.has(dom) || r.dow.has(dow));
        if (ok) { anyDayMatch = true; break; }
      }
      if (!anyDayMatch) {
        const nextDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
        curMin = Math.max(curMin + 1, Math.floor(nextDay.getTime() / 60000));
        continue;
      }
      if (!allowedHours.has(d.getHours())) {
        const nextHr = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1, 0, 0, 0);
        curMin = Math.max(curMin + 1, Math.floor(nextHr.getTime() / 60000));
        continue;
      }
      if (matchesSchedule(schedule, d, rules)) out.push(curMin * 60000);
      curMin++;
    }
    return out;
  }

  // Fast day-skipping when daysOfWeek or daysOfMonth excludes an entire day
  const doms = schedule.mode === "times" && Array.isArray(schedule.daysOfMonth) && schedule.daysOfMonth.length
    ? new Set(schedule.daysOfMonth) : null;
  const dows = (!doms && (schedule.mode === "windows" || schedule.mode === "interval" || schedule.mode === "times") && Array.isArray(schedule.daysOfWeek) && schedule.daysOfWeek.length)
    ? new Set(schedule.daysOfWeek) : null;

  const hours = hoursOf(schedule);

  let curMin = startMin, shift = null;
  while (curMin < endMin && out.length < lim) {
    const d = new Date(curMin * 60000);
    if (shift !== (shift = d.getTimezoneOffset()) && matchesSchedule(schedule, d)) { out.push(curMin++ * 60000); continue; } // the clock was changed
    if ((dows && !dows.has(d.getDay())) || (doms && !doms.has(d.getDate()))) {
      const nextDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
      curMin = Math.max(curMin + 1, Math.floor(nextDay.getTime() / 60000));
      continue;
    }
    if (!hours.has(d.getHours())) {
      curMin += 60 - d.getMinutes();
      continue;
    }
    if (matchesSchedule(schedule, d)) {
      out.push(curMin * 60000);
    }
    curMin++;
  }
  return out;
}

function describeDays(days) {
  const sorted = [...new Set(days ?? [])].sort((a, b) => a - b);
  if (sorted.length === 7) return "每天";
  if (sorted.join(",") === "1,2,3,4,5") return "工作日";
  if (sorted.join(",") === "0,6") return "周末";
  return "周" + sorted.map((d) => WEEKDAY_LABELS[d] ?? "").join("、");
}

export function describeSchedule(schedule) {
  if (!schedule) return "未配置";
  const wrong = validateSchedule(schedule);
  if (wrong) return `时间写得不对：${wrong}`;
  if (schedule.mode === "windows") {
    const days = describeDays(schedule.daysOfWeek);
    const wins = (schedule.windows ?? []).map((w) => `${w.start}–${w.end}`).join(", ");
    const step = schedule.everyMinutes ? `每${schedule.everyMinutes}分` : "";
    const extra = (schedule.extraTimes ?? []).length ? ` + ${schedule.extraTimes.join(",")}` : "";
    return `${days} ${wins}${wins && step ? " " + step : ""}${extra}`.trim();
  }
  if (schedule.mode === "times") {
    const dom = (schedule.daysOfMonth ?? []).length ? `每月${schedule.daysOfMonth.join(",")}日` : "";
    const dow = (schedule.daysOfWeek ?? []).length ? describeDays(schedule.daysOfWeek) : "";
    const prefix = [dom, dom && dow === "每天" ? "" : dow].filter(Boolean).join(" ");
    return `${prefix} ${(schedule.times ?? []).join(", ")}`.trim();
  }
  if (schedule.mode === "interval") {
    return `${describeDays(schedule.daysOfWeek)} 每 ${schedule.everyMinutes} 分钟`;
  }
  if (schedule.mode === "once") {
    return `一次性 ${String(schedule.at ?? "").replace("T", " ")}`;
  }
  if (schedule.mode === "cron") {
    const lines = String(schedule.expr ?? "").split(/\r?\n/).filter((l) => l.trim());
    return lines.length > 1 ? `Cron (${lines.length} 条规则)` : `Cron ${lines[0] ?? ""}`;
  }
  return String(schedule.mode);
}

export function formatRunTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} (周${WEEKDAY_LABELS[d.getDay()]}) ${hh}:${mi}`;
}

export function formatCountdown(targetMs, nowMs = Date.now()) {
  if (!Number.isFinite(targetMs) || targetMs <= 0) return "无后续计划";
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
  if (diffSec < 60) return `${diffSec}秒后`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}分钟后`;
  const hrs = Math.floor(mins / 60), remM = mins % 60;
  if (hrs < 24) return remM ? `${hrs}小时${remM}分后` : `${hrs}小时后`;
  const days = Math.floor(hrs / 24);
  return `${days}天后`;
}

// ---- Single-Session CLI Command Builder ------------------------------------------------

export function shellQuote(a) {
  const s = String(a ?? "");
  if (!s) return "''";
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The command of a run. `input`: the prompt where the CLI reads it from there. As an argument it may be taken for an option ("- check …") or a command ("review"). */
export function buildRunSpec(job) {
  const agent = String(job.agent || "claude").toLowerCase();
  const mode = job.sessionMode || "single-session";
  const yolo = job.yolo !== false;
  const prompt = String(job.prompt || "").trim();
  const sid = job.sessionId || null;
  const model = String(job.model || "").trim();
  const effort = String(job.reasoningEffort || "").trim().toLowerCase();
  const reuse = mode === "single-session" && Boolean(sid);
  const tagName = `[定时] ${job.name || "Task"}`;

  if (agent === "shell") {
    const isWin = typeof process !== "undefined" && process.platform === "win32";
    return isWin
      ? { bin: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${prompt}`], captureSession: false }
      : { bin: "sh", args: ["-c", prompt], captureSession: false };
  }
  if (agent === "claude") {
    const args = ["-p"];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    args.push("--output-format", "json"); // only there it says what it was not allowed to do
    if (mode === "ephemeral") args.push("--no-session-persistence");
    else if (reuse && job.sessionInitialized) args.push("--resume", sid);
    else if (sid) args.push("--session-id", sid);
    if (yolo) args.push("--dangerously-skip-permissions");
    return { bin: "claude", args, input: prompt, captureSession: mode === "single-session" };
  }
  if (agent === "antigravity") {
    const args = ["--output-format", "json"];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (yolo) args.push("--dangerously-skip-permissions");
    if (reuse) args.push("--conversation", sid);
    args.push(`-p=${prompt}`); // it reads no input, and a word after "-p" is the prompt, whatever it looks like
    return { bin: "agy", args, captureSession: mode === "single-session" };
  }
  if (agent === "codex") {
    const codexEffort = effort === "max" ? "xhigh" : effort;
    const modelFlags = [
      ...(model ? ["--model", model] : []),
      ...(codexEffort ? ["-c", `model_reasoning_effort="${codexEffort}"`] : []),
    ];
    if (reuse) {
      const args = ["exec", ...modelFlags, "resume", "--json", "--skip-git-repo-check"];
      if (yolo) args.push("--dangerously-bypass-approvals-and-sandbox");
      args.push(sid, "-");
      return { bin: "codex", args, input: prompt, captureSession: true };
    }
    const args = ["exec", ...modelFlags, "--json", "--skip-git-repo-check"];
    if (mode === "ephemeral") args.push("--ephemeral");
    if (yolo) args.push("--dangerously-bypass-approvals-and-sandbox");
    args.push("-");
    return { bin: "codex", args, input: prompt, captureSession: mode === "single-session" };
  }
  if (agent === "opencode") {
    const args = ["run", "--format", "json"];
    if (model) args.push("--model", effort && !model.includes("#") ? `${model}#${effort}` : model);
    if (yolo) args.push("--auto");
    if (mode === "ephemeral") args.push("--archived");
    if (reuse) args.push("--session", sid);
    else args.push("--title", tagName);
    return { bin: "opencode", args, input: prompt, captureSession: mode === "single-session" };
  }
  if (agent === "pi") {
    const args = ["-p"];
    if (model) args.push("--model", model);
    if (effort) args.push("--thinking", effort);
    if (mode === "ephemeral") args.push("--no-session");
    else if (sid) args.push("--session-id", sid, "--name", tagName);
    args.push(/^[-@]/.test(prompt) ? ` ${prompt}` : prompt); // no option and no file to attach
    return { bin: "pi", args, captureSession: mode === "single-session" };
  }
  return { bin: agent, args: ["-p", prompt], captureSession: false };
}

/** What the permission setting means for a run nobody watches. `on` is null where there is nothing to set. */
export function permissionNote({ agent, sessionMode, yolo }) {
  if (agent === "shell") return { on: null, text: "命令直接执行，没有权限开关。" };
  if (sessionMode === "live-terminal") return { on: null, text: "按终端里 Agent 自己的权限设置。它停下来问你时，这次记为「等你确认」并通知你。" };
  if (agent === "pi") return { on: null, text: "Pi 没有权限开关，改文件、跑命令都不会先问你。" };
  if (yolo) return { on: true, text: "Agent 不会先问你，可以改任何文件、跑任何命令。" };
  if (agent === "codex") return { on: false, text: "没人在场时，Codex 默认只能读，不能改文件。要改文件，请在 Codex 的设置里放行，或打开自动放行。" };
  return { on: false, text: "没人在场时，要你确认的操作会被直接拒绝，这次记为「权限不足」并通知你。常用的操作可以在 Agent 自己的设置里放行。" };
}

/**
 * What an agent CLI says of its run besides the exit code. With nobody there to ask, Claude, Antigravity and OpenCode
 * refuse what needs a permission, go on without it and exit with 0.
 */
export function readVerdict(agent, stdout, stderr = "") {
  const denied = new Set();
  let failed = false;
  for (const line of `${stdout ?? ""}\n${stderr ?? ""}`.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/)) {
    if (agent === "claude" && line.startsWith("{")) {
      try {
        const res = JSON.parse(line);
        if (res.type !== "result") continue;
        failed = res.is_error === true;
        for (const d of res.permission_denials ?? []) denied.add(String(d.tool_name));
      } catch {}
    } else if (!line.startsWith("{")) { // in the JSON lines are the agent's own words
      const m = agent === "opencode" ? /permission requested: (.+?); auto-rejecting/.exec(line)
        : agent === "antigravity" ? /(?:\bthe )?([\w, -]{1,200}?)(?: tool\(s\))? required .*headless mode cannot prompt for/.exec(line) : null;
      if (m) denied.add(m[1].trim());
    }
  }
  return { failed, denied: [...denied] };
}

export function extractSessionIdFromOutput(agent, stdout, stderr = "") {
  const raw = `${stdout ?? ""}\n${stderr ?? ""}`;
  // 1. Try single JSON or NDJSON lines
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{") || !t.endsWith("}")) continue;
    try {
      const obj = JSON.parse(t);
      const id = obj.session_id || obj.sessionId || obj.sessionID || obj.conversation_id || obj.conversationId || obj.thread_id || obj.threadId || obj.part?.sessionID;
      if (typeof id === "string" && id.length >= 6) return id;
    } catch {}
  }
  // 2. Regex fallback for CLI banners
  const patterns = [
    /"(?:session_id|sessionId|sessionID|conversation_id|thread_id)"\s*:\s*"([A-Za-z0-9_-]{6,})"/,
    /\b(?:--resume|--conversation|--session)\s+([A-Za-z0-9_-]{6,})\b/,
    /\bcodex\s+(?:--no-daemon\s+)?resume\s+([A-Za-z0-9_-]{6,})\b/,
  ];
  for (const re of patterns) {
    const m = raw.match(re);
    if (m?.[1]) return m[1];
  }
  return null;
}

export function buildInteractiveResumeArgv(job, { platform = "" } = {}) {
  const agent = String(job?.agent || "").toLowerCase();
  const sid = job?.sessionId;
  if (!sid || agent === "shell") return [];
  const yolo = job?.yolo !== false;
  const model = String(job?.model || "").trim();
  const effort = String(job?.reasoningEffort || "").trim().toLowerCase();
  let argv = [];
  if (agent === "claude") {
    argv = ["claude", ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), ...(yolo ? ["--dangerously-skip-permissions"] : []), "--resume", sid];
  } else if (agent === "antigravity") {
    argv = ["agy", ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), ...(yolo ? ["--dangerously-skip-permissions"] : []), "--conversation", sid];
  } else if (agent === "codex") {
    const codexEffort = effort === "max" ? "xhigh" : effort;
    argv = ["codex", "--no-daemon", ...(model ? ["--model", model] : []), ...(codexEffort ? ["-c", `model_reasoning_effort="${codexEffort}"`] : []), ...(yolo ? ["--dangerously-bypass-approvals-and-sandbox"] : []), "resume", sid];
  } else if (agent === "opencode") {
    argv = ["opencode", ...(model ? ["--model", effort && !model.includes("#") ? `${model}#${effort}` : model] : []), ...(job.cwd ? [job.cwd] : []), "--session", sid];
  } else if (agent === "pi") {
    argv = ["pi", ...(model ? ["--model", model] : []), ...(effort ? ["--thinking", effort] : []), "--session", sid];
  }
  if (!argv.length) return [];
  if (platform === "windows" || platform === "win32") {
    const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const psCmd = `& ${argv.map(psQuote).join(" ")}`;
    return ["powershell.exe", "-NoExit", "-Command", psCmd];
  }
  const line = argv.map(shellQuote).join(" ");
  return ["/bin/zsh", "-ilc", `${line}; exec /bin/zsh -il`];
}

const oneOf = (options) => [(v) => options.includes(v), `只能是 ${options.filter(Boolean).join(", ")}`];
const between = (min, max) => [(v) => typeof v === "number" && v >= min && v <= max, `要在 ${min} 到 ${max} 之间`];
const TEXT = [(v) => typeof v === "string", "要写成文字"];
const TASK_FIELDS = {
  id: TEXT, name: TEXT, prompt: TEXT, agent: oneOf(AGENT_OPTIONS.map((a) => a.id)),
  model: [(v) => typeof v === "string" && !v.trim().startsWith("-"), "要写成模型名"], // the CLI could take it for an option
  reasoningEffort: oneOf(REASONING_LEVELS.map((l) => l.id)), cwd: TEXT, schedule: [(v) => !validateSchedule(v), ""],
  sessionMode: oneOf(SESSION_MODES.map((m) => m.id)), maxTurnsPerSession: between(0, 100000), precheck: TEXT, timeoutSec: between(30, 86400),
  overlapPolicy: oneOf(["skip", "queue"]), missedRunGraceMinutes: between(0, 1440), enabled: [(v) => typeof v === "boolean", "要写成 true 或 false"],
  yolo: [(v) => v === false, "只能是 false：自动放行权限只能由用户在「定时任务」面板里打开"],
};
/** What is wrong with a task an agent wrote, or null. normalizeJob puts something usual in the place of what it does not know; that may be more than the user agreed to. */
export function taskError(task) {
  if (!task || typeof task !== "object" || Array.isArray(task)) return "任务要写成一个 JSON 对象";
  const unknown = Object.keys(task).filter((k) => !Object.hasOwn(TASK_FIELDS, k));
  if (unknown.length) return `不认识的字段：${unknown.join(", ")}。可用：${Object.keys(TASK_FIELDS).join(", ")}`;
  const bad = Object.keys(task).find((k) => !TASK_FIELDS[k][0](task[k]));
  return !bad ? null : bad === "schedule" ? validateSchedule(task.schedule) : `${bad} ${TASK_FIELDS[bad][1]}`;
}

export function normalizeJob(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const rawEffort = String(r.reasoningEffort || "").trim().toLowerCase();
  return {
    id: String(r.id || `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`),
    name: String(r.name || "未命名定时任务").trim(),
    enabled: r.enabled !== false,
    cwd: String(r.cwd || "").trim(),
    agent: AGENT_OPTIONS.some((a) => a.id === r.agent) ? r.agent : "claude",
    model: String(r.model || "").trim(),
    reasoningEffort: ["", "low", "medium", "high", "max"].includes(rawEffort) ? rawEffort : "",
    prompt: String(r.prompt || "").trim(),
    schedule: r.schedule || SCHEDULE_PRESETS[0].schedule,
    sessionMode: SESSION_MODES.some((m) => m.id === r.sessionMode) ? r.sessionMode : "single-session",
    sessionBindMode: r.sessionBindMode === "existing" ? "existing" : "new",
    sessionId: typeof r.sessionId === "string" && r.sessionId ? r.sessionId : null,
    sessionInitialized: Boolean(r.sessionInitialized),
    liveTerminal: typeof r.liveTerminal === "string" && r.liveTerminal ? r.liveTerminal : null,
    turnsInSession: Number(r.turnsInSession) || 0,
    maxTurnsPerSession: Math.max(0, Number(r.maxTurnsPerSession) || 0),
    yolo: r.yolo === undefined || r.yolo === true, // a stored task without it is from when it was always on
    precheck: String(r.precheck || "").trim(),
    needsOk: Boolean(r.needsOk), // an agent made it, and it runs things without asking: the person switches it on
    timeoutSec: Math.max(30, Math.min(86400, Number(r.timeoutSec) || 600)),
    missedRunGraceMinutes: Math.max(0, Math.min(1440, Number(r.missedRunGraceMinutes ?? 15))),
    overlapPolicy: r.overlapPolicy === "queue" ? "queue" : "skip",
    lastTriggeredSlot: Number(r.lastTriggeredSlot) || 0,
    lastRunAt: Number(r.lastRunAt) || 0,
    lastStatus: r.lastStatus || null,
    lastSummary: String(r.lastSummary || ""),
    lastDurationMs: Number(r.lastDurationMs) || 0,
    noticedAt: Number(r.noticedAt) || 0,
    runCount: Number(r.runCount) || 0,
    createdAt: Number(r.createdAt) || Date.now(),
    // Since when the task counts: a time before it is not caught up. One in the future is left from a clock that was wrong.
    updatedAt: Math.min(Number(r.updatedAt) || Infinity, Date.now()),
  };
}
