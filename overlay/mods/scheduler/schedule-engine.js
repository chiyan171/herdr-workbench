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

export const DEFAULT_MODELS_BY_AGENT = {
  claude: ["opus", "sonnet", "haiku"],
  antigravity: ["gemini-3.1-pro", "gemini-3-flash", "claude-opus-4-6", "claude-sonnet-4-6"],
  codex: ["gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex", "o3"],
  opencode: ["anthropic/claude-sonnet-4-6", "openai/gpt-5.4"],
  pi: ["claude-sonnet-4-6", "gpt-5.4"],
  shell: [],
};

export function discoverModelsFromConfigs({
  claudeSettingsJson = "",
  codexConfigToml = "",
  agyConfigJson = "",
  opencodeConfigJson = "",
  piConfigJson = "",
} = {}) {
  const uniq = (first, fallback) => {
    const seen = new Set();
    const out = [];
    for (const m of [...first, ...fallback]) {
      const s = String(m ?? "").trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    return out;
  };
  const tryJson = (raw) => { try { return raw ? JSON.parse(raw) : null; } catch { return null; } };

  const claudeExtra = [];
  const clObj = tryJson(claudeSettingsJson);
  if (typeof clObj?.model === "string") claudeExtra.push(clObj.model);
  if (Array.isArray(clObj?.availableModels)) claudeExtra.push(...clObj.availableModels);

  const codexExtra = [];
  const cxRaw = String(codexConfigToml ?? "");
  for (const m of cxRaw.matchAll(/^\s*model\s*=\s*["']([^"']+)["']/gm)) codexExtra.push(m[1]);

  const agyExtra = [];
  const agObj = tryJson(agyConfigJson);
  if (typeof agObj?.model === "string") agyExtra.push(agObj.model);
  if (typeof agObj?.defaultModel === "string") agyExtra.push(agObj.defaultModel);
  if (Array.isArray(agObj?.models)) agyExtra.push(...agObj.models.map((x) => (typeof x === "string" ? x : x?.id || x?.name)));

  const ocExtra = [];
  const ocObj = tryJson(opencodeConfigJson);
  if (typeof ocObj?.model === "string") ocExtra.push(ocObj.model);
  if (typeof ocObj?.small_model === "string") ocExtra.push(ocObj.small_model);

  const piExtra = [];
  const piObj = tryJson(piConfigJson);
  if (typeof piObj?.defaultModel === "string") piExtra.push(piObj.defaultModel);
  if (typeof piObj?.model === "string") piExtra.push(piObj.model);

  return {
    claude: uniq(claudeExtra, DEFAULT_MODELS_BY_AGENT.claude),
    antigravity: uniq(agyExtra, DEFAULT_MODELS_BY_AGENT.antigravity),
    codex: uniq(codexExtra, DEFAULT_MODELS_BY_AGENT.codex),
    opencode: uniq(ocExtra, DEFAULT_MODELS_BY_AGENT.opencode),
    pi: uniq(piExtra, DEFAULT_MODELS_BY_AGENT.pi),
    shell: [],
  };
}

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
    const [rangeStr, stepStr] = p.split("/");
    if (p.split("/").length > 2) return null;
    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step < 1) return null;
    let lo, hi;
    if (rangeStr === "*") {
      lo = min; hi = max;
    } else if (rangeStr.includes("-")) {
      const [a, b] = rangeStr.split("-").map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
      lo = a; hi = b;
    } else {
      const n = Number(rangeStr);
      if (!Number.isInteger(n)) return null;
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
      domStar: parts[2] === "*",
      dowStar: parts[4] === "*",
    });
  }
  return parsed;
}

export function validateSchedule(schedule) {
  if (!schedule || typeof schedule !== "object") return "调度规则不能为空";
  const mode = schedule.mode;
  if (mode === "windows") {
    const days = Array.isArray(schedule.daysOfWeek) ? schedule.daysOfWeek : [];
    if (!days.length) return "至少选择一个星期";
    const wins = Array.isArray(schedule.windows) ? schedule.windows : [];
    const extras = Array.isArray(schedule.extraTimes) ? schedule.extraTimes : [];
    if (!wins.length && !extras.length) return "至少配置一个时间段或时间点";
    for (const w of wins) {
      const s = parseTimeHM(w?.start), e = parseTimeHM(w?.end);
      if (s === null || e === null || s > e) return `无效时间段：${w?.start ?? ""}-${w?.end ?? ""}`;
    }
    const step = Number(schedule.everyMinutes);
    if (wins.length && (!Number.isInteger(step) || step < 1 || step > 720)) return "步长须为 1–720 分钟";
    return null;
  }
  if (mode === "times") {
    const times = Array.isArray(schedule.times) ? schedule.times : [];
    if (!times.length) return "至少添加一个触发时刻（如 09:00）";
    for (const t of times) if (parseTimeHM(t) === null) return `无效时刻：${t}`;
    const dow = Array.isArray(schedule.daysOfWeek) ? schedule.daysOfWeek : [];
    const dom = Array.isArray(schedule.daysOfMonth) ? schedule.daysOfMonth : [];
    if (!dow.length && !dom.length) return "至少选择星期或每月日期";
    return null;
  }
  if (mode === "interval") {
    const step = Number(schedule.everyMinutes);
    if (!Number.isInteger(step) || step < 1 || step > 1440) return "间隔须为 1–1440 分钟";
    const days = Array.isArray(schedule.daysOfWeek) ? schedule.daysOfWeek : [];
    if (!days.length) return "至少选择一个星期";
    return null;
  }
  if (mode === "once") {
    const ms = Date.parse(schedule.at ?? "");
    if (!Number.isFinite(ms)) return "请填写有效的一次性日期时间（YYYY-MM-DDTHH:MM）";
    return null;
  }
  if (mode === "cron") {
    if (!parseCronExpr(schedule.expr)) return "Cron 须为标准 5 字段（分 时 日 月 周），支持多行并集";
    return null;
  }
  return `不支持的调度模式：${mode}`;
}

export function matchesSchedule(schedule, date) {
  if (!schedule || !(date instanceof Date) || !Number.isFinite(date.getTime())) return false;
  const dow = date.getDay(), dom = date.getDate(), mon = date.getMonth() + 1;
  const h = date.getHours(), m = date.getMinutes(), curMin = h * 60 + m;
  const mode = schedule.mode;

  if (mode === "windows") {
    const days = Array.isArray(schedule.daysOfWeek) ? schedule.daysOfWeek : [];
    if (!days.includes(dow)) return false;
    const extras = Array.isArray(schedule.extraTimes) ? schedule.extraTimes : [];
    for (let i = 0; i < extras.length; i++) {
      if (parseTimeHM(extras[i]) === curMin) return true;
    }
    const step = Math.max(1, Number(schedule.everyMinutes) || 30);
    const wins = Array.isArray(schedule.windows) ? schedule.windows : [];
    for (let i = 0; i < wins.length; i++) {
      const s = parseTimeHM(wins[i]?.start), e = parseTimeHM(wins[i]?.end);
      if (s === null || e === null || s > e) continue;
      if (curMin >= s && curMin <= e && (curMin - s) % step === 0) return true;
    }
    return false;
  }

  if (mode === "times") {
    const dows = Array.isArray(schedule.daysOfWeek) ? schedule.daysOfWeek : [];
    const doms = Array.isArray(schedule.daysOfMonth) ? schedule.daysOfMonth : [];
    if (doms.length > 0 && !doms.includes(dom)) return false;
    if (dows.length > 0 && !dows.includes(dow)) return false;
    const times = Array.isArray(schedule.times) ? schedule.times : [];
    for (let i = 0; i < times.length; i++) {
      if (parseTimeHM(times[i]) === curMin) return true;
    }
    return false;
  }

  if (mode === "interval") {
    const days = Array.isArray(schedule.daysOfWeek) ? schedule.daysOfWeek : [0, 1, 2, 3, 4, 5, 6];
    if (!days.includes(dow)) return false;
    const step = Math.max(1, Number(schedule.everyMinutes) || 30);
    return curMin % step === 0;
  }

  if (mode === "once") {
    const target = Date.parse(schedule.at ?? "");
    if (!Number.isFinite(target)) return false;
    return Math.floor(date.getTime() / 60000) === Math.floor(target / 60000);
  }

  if (mode === "cron") {
    const rules = parseCronExpr(schedule.expr);
    if (!rules) return false;
    for (const r of rules) {
      if (!r.min.has(m) || !r.hour.has(h) || !r.mon.has(mon)) continue;
      const dayMatch = r.domStar && r.dowStar ? true
        : r.domStar ? r.dow.has(dow)
        : r.dowStar ? r.dom.has(dom)
        : (r.dom.has(dom) || r.dow.has(dow));
      if (dayMatch) return true;
    }
    return false;
  }
  return false;
}

// Compute the next `count` trigger timestamps strictly after `fromMs` (bounded to 366 days).
export function computeNextRuns(schedule, fromMs = Date.now(), count = 5) {
  if (validateSchedule(schedule) !== null) return [];
  if (schedule.mode === "once") {
    const t = Date.parse(schedule.at);
    return Number.isFinite(t) && t > fromMs ? [Math.floor(t / 60000) * 60000] : [];
  }
  const out = [];
  const startMin = Math.floor(fromMs / 60000) + 1;
  const maxSteps = 366 * 24 * 60;
  // Fast day-skipping when daysOfWeek or daysOfMonth excludes an entire day
  const dows = (schedule.mode === "windows" || schedule.mode === "interval" || schedule.mode === "times") && Array.isArray(schedule.daysOfWeek) && schedule.daysOfWeek.length
    ? new Set(schedule.daysOfWeek) : null;
  const doms = schedule.mode === "times" && Array.isArray(schedule.daysOfMonth) && schedule.daysOfMonth.length
    ? new Set(schedule.daysOfMonth) : null;

  let curMin = startMin;
  const endMin = startMin + maxSteps;
  while (curMin < endMin && out.length < count) {
    const d = new Date(curMin * 60000);
    if ((dows && !dows.has(d.getDay())) || (doms && !doms.has(d.getDate()))) {
      // Jump to 00:00 of next day
      const nextDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
      curMin = Math.max(curMin + 1, Math.floor(nextDay.getTime() / 60000));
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
    return { bin: "sh", args: ["-c", prompt], captureSession: false };
  }
  if (agent === "claude") {
    const args = ["-p"];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (mode === "ephemeral") {
      args.push("--no-session-persistence");
    } else {
      args.push("--output-format", "json");
      if (reuse && job.sessionInitialized) args.push("--resume", sid);
      else if (sid) args.push("--session-id", sid);
    }
    if (yolo) args.push("--dangerously-skip-permissions");
    args.push(prompt);
    return { bin: "claude", args, captureSession: mode === "single-session" };
  }
  if (agent === "antigravity") {
    const args = ["-p", "--output-format", "json"];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (yolo) args.push("--dangerously-skip-permissions");
    if (reuse) args.push("--conversation", sid);
    args.push(prompt);
    return { bin: "agy", args, captureSession: mode === "single-session" };
  }
  if (agent === "codex") {
    const codexEffort = effort === "max" ? "xhigh" : effort;
    const modelFlags = [
      ...(model ? ["--model", model] : []),
      ...(codexEffort ? ["-c", `model_reasoning_effort="${codexEffort}"`] : []),
    ];
    if (reuse) {
      const args = ["exec", ...modelFlags, "resume", "--json"];
      if (yolo) args.push("--dangerously-bypass-approvals-and-sandbox");
      args.push(sid, prompt);
      return { bin: "codex", args, captureSession: true };
    }
    const args = ["exec", ...modelFlags, "--json"];
    if (yolo) args.push("--dangerously-bypass-approvals-and-sandbox");
    args.push(prompt);
    return { bin: "codex", args, captureSession: mode === "single-session" };
  }
  if (agent === "opencode") {
    const args = ["run", "--format", "json"];
    if (model) args.push("--model", effort && !model.includes("#") ? `${model}#${effort}` : model);
    if (yolo) args.push("--auto");
    if (mode === "ephemeral") args.push("--archived");
    if (reuse) args.push("--session", sid);
    else args.push("--title", tagName);
    args.push(prompt);
    return { bin: "opencode", args, captureSession: mode === "single-session" };
  }
  if (agent === "pi") {
    const args = ["-p"];
    if (model) args.push("--model", model);
    if (effort) args.push("--thinking", effort);
    if (mode === "ephemeral") args.push("--no-session");
    else if (sid) args.push("--session-id", sid, "--name", tagName);
    args.push(prompt);
    return { bin: "pi", args, captureSession: mode === "single-session" };
  }
  return { bin: agent, args: ["-p", prompt], captureSession: false };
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

export function buildInteractiveResumeArgv(job) {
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
    argv = ["agy", ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), "--conversation", sid];
  } else if (agent === "codex") {
    const codexEffort = effort === "max" ? "xhigh" : effort;
    argv = ["codex", "--no-daemon", ...(model ? ["--model", model] : []), ...(codexEffort ? ["-c", `model_reasoning_effort="${codexEffort}"`] : []), ...(yolo ? ["--dangerously-bypass-approvals-and-sandbox"] : []), "resume", sid];
  } else if (agent === "opencode") {
    argv = ["opencode", ...(model ? ["--model", effort && !model.includes("#") ? `${model}#${effort}` : model] : []), ...(job.cwd ? [job.cwd] : []), "--session", sid];
  } else if (agent === "pi") {
    argv = ["pi", ...(model ? ["--model", model] : []), ...(effort ? ["--thinking", effort] : []), "--session", sid];
  }
  if (!argv.length) return [];
  const line = argv.map(shellQuote).join(" ");
  return ["/bin/zsh", "-ilc", `${line}; exec /bin/zsh -il`];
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
    yolo: r.yolo !== false,
    precheck: String(r.precheck || "").trim(),
    timeoutSec: Math.max(30, Math.min(3600, Number(r.timeoutSec) || 600)),
    missedRunGraceMinutes: Math.max(0, Math.min(1440, Number(r.missedRunGraceMinutes ?? 15))),
    overlapPolicy: r.overlapPolicy === "queue" ? "queue" : "skip",
    lastTriggeredSlot: Number(r.lastTriggeredSlot) || 0,
    lastRunAt: Number(r.lastRunAt) || 0,
    lastStatus: r.lastStatus || null,
    lastSummary: String(r.lastSummary || ""),
    lastDurationMs: Number(r.lastDurationMs) || 0,
    runCount: Number(r.runCount) || 0,
    createdAt: Number(r.createdAt) || Date.now(),
    updatedAt: Date.now(),
  };
}
